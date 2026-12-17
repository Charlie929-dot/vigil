use std::collections::HashSet;
use std::ffi::c_void;
use std::mem::size_of;
use std::path::Path;

use windows::core::PWSTR;
use windows::Win32::Foundation::{
    CloseHandle, GetLastError, BOOL, ERROR_INSUFFICIENT_BUFFER, FALSE, HANDLE, HWND, LPARAM, RECT,
    TRUE,
};
use windows::Win32::Graphics::Dwm::{
    DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
};
use windows::Win32::Graphics::Gdi::{
    GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
};
use windows::Win32::System::Threading::{
    AttachThreadInput, GetCurrentThreadId, OpenProcess, QueryFullProcessImageNameW,
    PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::HiDpi::{
    GetDpiForWindow, SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows::Win32::UI::WindowsAndMessaging::{
    BringWindowToTop, EnumChildWindows, EnumWindows, GetAncestor, GetClassNameW,
    GetForegroundWindow, GetWindow, GetWindowRect, GetWindowTextLengthW, GetWindowTextW,
    GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible, SetForegroundWindow,
    ShowWindowAsync, GA_ROOT, GW_OWNER, SW_MINIMIZE, SW_RESTORE,
};

use crate::protocol::{VisibleWindow, WindowRect};

const MAX_PROCESS_PATH_CHARS: usize = 32_768;
const MAX_WINDOW_TITLE_CHARS: usize = 2048;

const SYSTEM_SHELL_PROCS: &[&str] = &[
    "shellexperiencehost",
    "searchhost",
    "startmenuexperiencehost",
    "textinputhost",
    "lockapp",
    "applicationframehost",
    "dwm",
    "taskmgr",
    "systemsettings",
    "csrss",
    "winlogon",
    "consent",
    "vigilwinwatcher",
];

struct HandleGuard(HANDLE);

impl Drop for HandleGuard {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
}

struct ThreadInputAttachGuard {
    from_tid: u32,
    to_tid: u32,
    attached: bool,
}

impl ThreadInputAttachGuard {
    fn attach(from_tid: u32, to_tid: u32) -> Self {
        let attached = if from_tid != 0 && to_tid != 0 && from_tid != to_tid {
            unsafe { AttachThreadInput(from_tid, to_tid, true).as_bool() }
        } else {
            false
        };
        Self {
            from_tid,
            to_tid,
            attached,
        }
    }
}

impl Drop for ThreadInputAttachGuard {
    fn drop(&mut self) {
        if self.attached {
            unsafe {
                let _ = AttachThreadInput(self.from_tid, self.to_tid, false);
            }
        }
    }
}

pub fn init_dpi_awareness() {
    // Per-monitor V2: GetWindowRect fallback and UIA use physical screen pixels.
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
}

pub fn get_window_dpi(hwnd: HWND) -> u32 {
    let dpi = unsafe { GetDpiForWindow(hwnd) };
    if dpi == 0 {
        96
    } else {
        dpi
    }
}

pub fn hwnd_to_i64(hwnd: HWND) -> i64 {
    hwnd.0 as isize as i64
}

pub fn i64_to_hwnd(raw: i64) -> HWND {
    HWND(raw as isize as *mut c_void)
}

pub fn get_foreground_window() -> Option<HWND> {
    let hwnd = unsafe { GetForegroundWindow() };
    if hwnd.is_invalid() {
        None
    } else {
        Some(hwnd)
    }
}

pub fn get_window_pid(hwnd: HWND) -> u32 {
    let mut pid: u32 = 0;
    unsafe {
        let _ = GetWindowThreadProcessId(hwnd, Some(&mut pid));
    }
    pid
}

pub fn get_window_title(hwnd: HWND) -> String {
    let len = unsafe { GetWindowTextLengthW(hwnd) };
    if len <= 0 {
        return String::new();
    }
    let capped_len = (len as usize).min(MAX_WINDOW_TITLE_CHARS);
    let mut buf = vec![0u16; capped_len + 1];
    let copied = unsafe { GetWindowTextW(hwnd, &mut buf) };
    if copied <= 0 {
        return String::new();
    }
    let valid = (copied as usize).min(capped_len);
    String::from_utf16_lossy(&buf[..valid])
}

pub fn get_process_name(pid: u32) -> Option<String> {
    if pid == 0 {
        return None;
    }
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
    let _guard = HandleGuard(handle);

    let mut capacity: usize = 1024;
    loop {
        let mut buf = vec![0u16; capacity];
        let mut size = buf.len() as u32;
        let ok = unsafe {
            QueryFullProcessImageNameW(
                handle,
                PROCESS_NAME_WIN32,
                PWSTR(buf.as_mut_ptr()),
                &mut size,
            )
        };
        if ok.is_ok() {
            if size == 0 {
                return None;
            }
            let valid_len = (size as usize).min(buf.len());
            let full_path = String::from_utf16_lossy(&buf[..valid_len]);
            return extract_process_stem(&full_path);
        }

        let err = unsafe { GetLastError() };
        if err == ERROR_INSUFFICIENT_BUFFER && capacity < MAX_PROCESS_PATH_CHARS {
            capacity = (capacity * 2).min(MAX_PROCESS_PATH_CHARS);
            continue;
        }
        return None;
    }
}

pub fn extract_process_stem(full_path: &str) -> Option<String> {
    let trimmed = full_path.trim();
    if trimmed.is_empty() {
        return None;
    }
    let file_name = trimmed
        .rsplit(['\\', '/'])
        .next()
        .filter(|s| !s.is_empty())?;
    let stem = Path::new(file_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(file_name);
    let lowered = stem.to_ascii_lowercase();
    if lowered.is_empty() {
        None
    } else {
        Some(lowered)
    }
}

pub fn is_iconic(hwnd: HWND) -> bool {
    unsafe { IsIconic(hwnd).as_bool() }
}

pub fn rect_to_window_rect(rect: RECT) -> WindowRect {
    WindowRect {
        x: rect.left,
        y: rect.top,
        width: rect.right.saturating_sub(rect.left).max(0),
        height: rect.bottom.saturating_sub(rect.top).max(0),
    }
}

pub fn rect_covers_monitor(win: RECT, mon: RECT) -> bool {
    let mon_w = (mon.right as i64) - (mon.left as i64);
    let mon_h = (mon.bottom as i64) - (mon.top as i64);
    if mon_w <= 0 || mon_h <= 0 {
        return false;
    }
    const TOLERANCE: i64 = 2;
    (win.left as i64) <= (mon.left as i64) + TOLERANCE
        && (win.top as i64) <= (mon.top as i64) + TOLERANCE
        && (win.right as i64) >= (mon.right as i64) - TOLERANCE
        && (win.bottom as i64) >= (mon.bottom as i64) - TOLERANCE
}

pub fn is_window_fullscreen(hwnd: HWND) -> bool {
    unsafe {
        if !IsWindow(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
            return false;
        }
        let mut win_rect = RECT::default();
        if GetWindowRect(hwnd, &mut win_rect).is_err() {
            return false;
        }
        let hmon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        if hmon.is_invalid() {
            return false;
        }
        let mut mi = MONITORINFO {
            cbSize: size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if !GetMonitorInfoW(hmon, &mut mi).as_bool() {
            return false;
        }
        rect_covers_monitor(win_rect, mi.rcMonitor)
    }
}

fn is_valid_top_level_visible_window(hwnd: HWND) -> bool {
    unsafe {
        IsWindow(hwnd).as_bool()
            && IsWindowVisible(hwnd).as_bool()
            && GetAncestor(hwnd, GA_ROOT) == hwnd
    }
}

fn get_window_class_name(hwnd: HWND) -> String {
    let mut buf = [0u16; 128];
    let len = unsafe { GetClassNameW(hwnd, &mut buf) };
    if len <= 0 {
        return String::new();
    }
    let valid = (len as usize).min(buf.len());
    String::from_utf16_lossy(&buf[..valid])
}

struct UwpChildSearch {
    host_pid: u32,
    core_window_pid: Option<u32>,
    fallback_pid: Option<u32>,
}

unsafe extern "system" fn enum_uwp_child_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        if lparam.0 == 0 {
            return FALSE;
        }
        let state = &mut *(lparam.0 as *mut UwpChildSearch);
        let pid = get_window_pid(hwnd);
        if pid != 0 && pid != state.host_pid {
            let cls = get_window_class_name(hwnd);
            if cls.eq_ignore_ascii_case("Windows.UI.Core.CoreWindow") {
                state.core_window_pid = Some(pid);
                return FALSE;
            }
            if state.fallback_pid.is_none() {
                state.fallback_pid = Some(pid);
            }
        }
        TRUE
    }))
    .unwrap_or(FALSE)
}

/// Resolves the effective `(pid, process_name)` for a top-level window.
/// For UWP host frames (`applicationframehost`), walks child windows via
/// `EnumChildWindows` to resolve the real underlying UWP app process.
pub fn resolve_window_process(hwnd: HWND) -> (u32, Option<String>) {
    let host_pid = get_window_pid(hwnd);
    let host_proc = get_process_name(host_pid);
    if host_proc
        .as_deref()
        .is_some_and(|p| p.eq_ignore_ascii_case("applicationframehost"))
    {
        let mut search = UwpChildSearch {
            host_pid,
            core_window_pid: None,
            fallback_pid: None,
        };
        unsafe {
            let _ = EnumChildWindows(
                hwnd,
                Some(enum_uwp_child_proc),
                LPARAM((&mut search as *mut UwpChildSearch) as isize),
            );
        }
        if let Some(child_pid) = search.core_window_pid.or(search.fallback_pid) {
            if let Some(child_proc) = get_process_name(child_pid) {
                return (child_pid, Some(child_proc));
            }
        }
    }
    (host_pid, host_proc)
}

pub fn get_accurate_rect(hwnd: HWND) -> WindowRect {
    let mut rect = RECT::default();
    let dwm_ok = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            (&mut rect as *mut RECT).cast::<c_void>(),
            size_of::<RECT>() as u32,
        )
    }
    .is_ok();

    if !dwm_ok {
        let _ = unsafe { GetWindowRect(hwnd, &mut rect) };
    }

    rect_to_window_rect(rect)
}

pub fn minimize_window(raw_hwnd: i64) {
    if raw_hwnd == 0 {
        return;
    }
    let hwnd = i64_to_hwnd(raw_hwnd);
    if !is_valid_top_level_visible_window(hwnd) {
        return;
    }
    unsafe {
        let _ = ShowWindowAsync(hwnd, SW_MINIMIZE);
    }
}

pub fn focus_window(raw_hwnd: i64) {
    if raw_hwnd == 0 {
        return;
    }
    let hwnd = i64_to_hwnd(raw_hwnd);
    if !is_valid_top_level_visible_window(hwnd) {
        return;
    }
    unsafe {
        if IsIconic(hwnd).as_bool() {
            let _ = ShowWindowAsync(hwnd, SW_RESTORE);
        }
        if SetForegroundWindow(hwnd).as_bool() {
            return;
        }

        // Background helper process may not hold Windows' foreground lock; temporarily attach
        // input queues to the current foreground thread and target thread, then detach via RAII.
        let cur_tid = GetCurrentThreadId();
        let fg_hwnd = GetForegroundWindow();
        let fg_tid = if !fg_hwnd.is_invalid() {
            GetWindowThreadProcessId(fg_hwnd, None)
        } else {
            0
        };
        let target_tid = GetWindowThreadProcessId(hwnd, None);

        let _attach_fg = ThreadInputAttachGuard::attach(cur_tid, fg_tid);
        let _attach_target = if target_tid != fg_tid {
            Some(ThreadInputAttachGuard::attach(cur_tid, target_tid))
        } else {
            None
        };

        let _ = BringWindowToTop(hwnd);
        let _ = SetForegroundWindow(hwnd);
    }
}

pub fn is_system_shell_proc(proc_name: &str) -> bool {
    SYSTEM_SHELL_PROCS
        .iter()
        .any(|p| p.eq_ignore_ascii_case(proc_name))
}

struct EnumState {
    results: Vec<VisibleWindow>,
    seen_procs: HashSet<String>,
}

fn enum_windows_step(hwnd: HWND, state: &mut EnumState) {
    unsafe {
        if !IsWindowVisible(hwnd).as_bool() {
            return;
        }
        if let Ok(owner) = GetWindow(hwnd, GW_OWNER) {
            if !owner.is_invalid() {
                return;
            }
        }

        let mut cloaked: u32 = 0;
        let _ = DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            (&mut cloaked as *mut u32).cast::<c_void>(),
            size_of::<u32>() as u32,
        );
        if cloaked != 0 {
            return;
        }
    }

    let title = get_window_title(hwnd).trim().to_string();
    if title.is_empty() {
        return;
    }

    let (pid, proc_opt) = resolve_window_process(hwnd);
    let Some(proc_name) = proc_opt else {
        return;
    };
    if proc_name.is_empty() || is_system_shell_proc(&proc_name) {
        return;
    }

    let rect = get_accurate_rect(hwnd);
    if rect.width < 120 || rect.height < 80 {
        return;
    }

    if state.seen_procs.insert(proc_name.clone()) {
        state.results.push(VisibleWindow {
            hwnd: hwnd_to_i64(hwnd),
            pid,
            process: proc_name,
            title,
        });
    }
}

unsafe extern "system" fn enum_windows_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        if lparam.0 == 0 {
            return TRUE;
        }
        let state = &mut *(lparam.0 as *mut EnumState);
        enum_windows_step(hwnd, state);
        TRUE
    }))
    .unwrap_or(TRUE)
}

pub fn list_visible_windows() -> Vec<VisibleWindow> {
    let mut state = EnumState {
        results: Vec::new(),
        seen_procs: HashSet::new(),
    };
    unsafe {
        let _ = EnumWindows(
            Some(enum_windows_proc),
            LPARAM((&mut state as *mut EnumState) as isize),
        );
    }
    state.results
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_lowercase_process_stem() {
        assert_eq!(
            extract_process_stem(r"C:\Program Files\Mozilla Firefox\firefox.exe"),
            Some("firefox".to_string())
        );
        assert_eq!(
            extract_process_stem(r"C:\Users\HP\AppData\Local\Programs\Microsoft VS Code\Code.exe"),
            Some("code".to_string())
        );
        assert_eq!(
            extract_process_stem(r"C:\Apps\Code.Insiders.EXE"),
            Some("code.insiders".to_string())
        );
        assert_eq!(extract_process_stem(""), None);
    }

    #[test]
    fn filters_system_shell_processes_case_insensitively() {
        assert!(is_system_shell_proc("ShellExperienceHost"));
        assert!(is_system_shell_proc("dwm"));
        assert!(is_system_shell_proc("TaskMgr"));
        assert!(is_system_shell_proc("SystemSettings"));
        assert!(is_system_shell_proc("VigilWinWatcher"));
        assert!(!is_system_shell_proc("firefox"));
        assert!(!is_system_shell_proc("code"));
    }

    #[test]
    fn rect_to_window_rect_handles_extreme_coordinates_without_overflow() {
        let extreme = RECT {
            left: i32::MIN,
            top: i32::MIN,
            right: i32::MAX,
            bottom: i32::MAX,
        };
        let wr = rect_to_window_rect(extreme);
        assert_eq!(wr.width, i32::MAX);
        assert_eq!(wr.height, i32::MAX);

        let inverted = RECT {
            left: i32::MAX,
            top: 500,
            right: i32::MIN,
            bottom: 100,
        };
        let wr_inv = rect_to_window_rect(inverted);
        assert_eq!(wr_inv.width, 0);
        assert_eq!(wr_inv.height, 0);
    }

    #[test]
    fn rect_covers_monitor_detects_fullscreen_and_avoids_overflow() {
        let mon = RECT {
            left: 0,
            top: 0,
            right: 1920,
            bottom: 1080,
        };
        assert!(rect_covers_monitor(mon, mon));
        assert!(rect_covers_monitor(
            RECT {
                left: -1,
                top: 0,
                right: 1921,
                bottom: 1080,
            },
            mon
        ));
        // Maximized window leaves taskbar space at the bottom
        assert!(!rect_covers_monitor(
            RECT {
                left: 0,
                top: 0,
                right: 1920,
                bottom: 1040,
            },
            mon
        ));
        // Extreme i32 coordinates must never panic
        assert!(!rect_covers_monitor(
            RECT {
                left: i32::MAX,
                top: i32::MAX,
                right: i32::MIN,
                bottom: i32::MIN,
            },
            mon
        ));
        assert!(!rect_covers_monitor(
            mon,
            RECT {
                left: i32::MAX,
                top: 0,
                right: i32::MIN,
                bottom: 1080,
            }
        ));
    }
}
