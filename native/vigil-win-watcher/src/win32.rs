use std::collections::HashSet;
use std::ffi::c_void;
use std::mem::size_of;
use std::path::Path;

use windows::core::PWSTR;
use windows::Win32::Foundation::{CloseHandle, BOOL, HANDLE, HWND, LPARAM, RECT, TRUE};
use windows::Win32::Graphics::Dwm::{
    DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
};
use windows::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::HiDpi::{
    SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetForegroundWindow, GetWindow, GetWindowRect, GetWindowTextLengthW,
    GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible,
    SetForegroundWindow, ShowWindowAsync, GW_OWNER, SW_MINIMIZE, SW_RESTORE,
};

use crate::protocol::{VisibleWindow, WindowRect};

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

pub fn init_dpi_awareness() {
    // Per-monitor V2: GetWindowRect fallback and UIA use physical screen pixels.
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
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
    let mut buf = vec![0u16; (len as usize) + 1];
    let copied = unsafe { GetWindowTextW(hwnd, &mut buf) };
    if copied <= 0 {
        return String::new();
    }
    String::from_utf16_lossy(&buf[..copied as usize])
}

pub fn get_process_name(pid: u32) -> Option<String> {
    if pid == 0 {
        return None;
    }
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
    let _guard = HandleGuard(handle);

    let mut buf = vec![0u16; 1024];
    let mut size = buf.len() as u32;
    let ok = unsafe {
        QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_WIN32,
            PWSTR(buf.as_mut_ptr()),
            &mut size,
        )
    };
    if ok.is_err() || size == 0 {
        return None;
    }

    let full_path = String::from_utf16_lossy(&buf[..size as usize]);
    extract_process_stem(&full_path)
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

    WindowRect {
        x: rect.left,
        y: rect.top,
        width: (rect.right - rect.left).max(0),
        height: (rect.bottom - rect.top).max(0),
    }
}

pub fn minimize_window(raw_hwnd: i64) {
    if raw_hwnd == 0 {
        return;
    }
    let hwnd = i64_to_hwnd(raw_hwnd);
    unsafe {
        if !IsWindow(hwnd).as_bool() {
            return;
        }
        let _ = ShowWindowAsync(hwnd, SW_MINIMIZE);
    }
}

pub fn focus_window(raw_hwnd: i64) {
    if raw_hwnd == 0 {
        return;
    }
    let hwnd = i64_to_hwnd(raw_hwnd);
    unsafe {
        if !IsWindow(hwnd).as_bool() {
            return;
        }
        if IsIconic(hwnd).as_bool() {
            let _ = ShowWindowAsync(hwnd, SW_RESTORE);
        }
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

unsafe extern "system" fn enum_windows_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let state = &mut *(lparam.0 as *mut EnumState);

    if !IsWindowVisible(hwnd).as_bool() {
        return TRUE;
    }
    if let Ok(owner) = GetWindow(hwnd, GW_OWNER) {
        if !owner.is_invalid() {
            return TRUE;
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
        return TRUE;
    }

    let title = get_window_title(hwnd).trim().to_string();
    if title.is_empty() {
        return TRUE;
    }

    let pid = get_window_pid(hwnd);
    let Some(proc_name) = get_process_name(pid) else {
        return TRUE;
    };
    if proc_name.is_empty() || is_system_shell_proc(&proc_name) {
        return TRUE;
    }

    let rect = get_accurate_rect(hwnd);
    if rect.width < 120 || rect.height < 80 {
        return TRUE;
    }

    if state.seen_procs.insert(proc_name.clone()) {
        state.results.push(VisibleWindow {
            hwnd: hwnd_to_i64(hwnd),
            pid,
            process: proc_name,
            title,
        });
    }

    TRUE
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
}
