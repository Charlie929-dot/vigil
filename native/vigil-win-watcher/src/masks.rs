use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use windows::core::PCWSTR;
use windows::Win32::Foundation::{COLORREF, HINSTANCE, HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{CreateSolidBrush, DeleteObject, HBRUSH, HGDIOBJ};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, GetAncestor, GetClientRect, GetParent,
    GetWindowLongPtrW, GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible, LoadCursorW,
    RegisterClassExW, SetParent, SetWindowLongPtrW, SetWindowPos, GA_ROOT, GWL_STYLE, HMENU,
    HTCLIENT, HWND_TOP, IDC_ARROW, MA_NOACTIVATEANDEAT, SWP_FRAMECHANGED, SWP_NOACTIVATE,
    SWP_SHOWWINDOW, WM_LBUTTONDOWN, WM_MOUSEACTIVATE, WM_NCHITTEST, WNDCLASSEXW, WINDOW_STYLE,
    WS_CHILD, WS_CLIPSIBLINGS, WS_EX_TOOLWINDOW, WS_POPUP,
};

use crate::{visibility, win32};

const MAX_MASKS: usize = 128;
const RETRY_DELAY: Duration = Duration::from_secs(2);
const MASK_CLASS: &str = "VigilWindowMask";
// #253832, matching the background shield surface.
const MASK_COLOR: u32 = 0x0032_3825;

struct MaskEntry {
    hwnd: HWND,
    width: i32,
    height: i32,
}

pub struct MaskManager {
    instance: HINSTANCE,
    brush: HBRUSH,
    active: HashMap<i64, MaskEntry>,
    failed: HashMap<i64, Instant>,
}

impl MaskManager {
    pub fn new() -> Self {
        let module = unsafe { GetModuleHandleW(None) }.ok();
        let instance = HINSTANCE(module.map_or(std::ptr::null_mut(), |m| m.0));
        let brush = unsafe { CreateSolidBrush(COLORREF(MASK_COLOR)) };
        let class_name = wide(MASK_CLASS);
        let cursor = unsafe { LoadCursorW(HINSTANCE(std::ptr::null_mut()), IDC_ARROW) }
            .unwrap_or_default();
        let class = WNDCLASSEXW {
            cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
            lpfnWndProc: Some(mask_wnd_proc),
            hInstance: instance,
            hCursor: cursor,
            hbrBackground: brush,
            lpszClassName: PCWSTR(class_name.as_ptr()),
            ..Default::default()
        };
        unsafe {
            RegisterClassExW(&class);
        }
        Self {
            instance,
            brush,
            active: HashMap::new(),
            failed: HashMap::new(),
        }
    }

    pub fn sync(&mut self, desired_raw: &[i64]) {
        let desired = sanitize_targets(desired_raw);
        let own_pid = std::process::id();
        let mut valid = Vec::new();
        for raw in &desired {
            let target = win32::i64_to_hwnd(*raw);
            let valid_target = unsafe {
                IsWindow(target).as_bool()
                    && IsWindowVisible(target).as_bool()
                    && !IsIconic(target).as_bool()
                    && GetAncestor(target, GA_ROOT) == target
            };
            if !valid_target {
                continue;
            }
            let mut pid = 0u32;
            unsafe {
                GetWindowThreadProcessId(target, Some(&mut pid));
            }
            if pid == 0 || pid == own_pid {
                continue;
            }
            valid.push((*raw, target));
        }

        let valid_raw: HashSet<i64> = valid.iter().map(|(raw, _)| *raw).collect();
        let stale: Vec<i64> = self
            .active
            .keys()
            .copied()
            .filter(|raw| !valid_raw.contains(raw))
            .collect();
        for raw in stale {
            if let Some(entry) = self.active.remove(&raw) {
                unsafe {
                    let _ = DestroyWindow(entry.hwnd);
                }
            }
        }
        self.failed.retain(|raw, at| {
            valid_raw.contains(raw) && at.elapsed() < RETRY_DELAY
        });

        for (raw, target) in valid {
            if self.active.contains_key(&raw) || self.failed.contains_key(&raw) {
                continue;
            }
            match self.attach(raw, target) {
                Some(entry) => {
                    self.active.insert(raw, entry);
                }
                None => {
                    self.failed.insert(raw, Instant::now());
                }
            }
        }

        for (raw, entry) in self.active.iter_mut() {
            let target = win32::i64_to_hwnd(*raw);
            let mut rect = RECT::default();
            if unsafe { GetClientRect(target, &mut rect) }.is_err() {
                continue;
            }
            let width = (rect.right - rect.left).max(0);
            let height = (rect.bottom - rect.top).max(0);
            if width <= 0 || height <= 0 {
                continue;
            }
            if entry.width == width && entry.height == height {
                continue;
            }
            if unsafe {
                SetWindowPos(
                    entry.hwnd,
                    HWND_TOP,
                    0,
                    0,
                    width,
                    height,
                    SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_FRAMECHANGED,
                )
            }
            .is_ok()
            {
                entry.width = width;
                entry.height = height;
            }
        }
    }

    fn attach(&self, _raw: i64, target: HWND) -> Option<MaskEntry> {
        let class_name = wide(MASK_CLASS);
        let title = wide("");
        let mask = unsafe {
            CreateWindowExW(
                WS_EX_TOOLWINDOW,
                PCWSTR(class_name.as_ptr()),
                PCWSTR(title.as_ptr()),
                WS_POPUP,
                0,
                0,
                1,
                1,
                HWND::default(),
                HMENU::default(),
                self.instance,
                None,
            )
        }
        .ok()?;

        let attached = (|| -> Option<(i32, i32)> {
            unsafe {
                SetParent(mask, target).ok()?;
            }
            let style = unsafe { GetWindowLongPtrW(mask, GWL_STYLE) } as u32;
            let child_style = WINDOW_STYLE((style & !WS_POPUP.0) | WS_CHILD.0 | WS_CLIPSIBLINGS.0);
            unsafe {
                SetWindowLongPtrW(mask, GWL_STYLE, child_style.0 as isize);
            }
            let parent = unsafe { GetParent(mask) }.ok()?;
            if parent != target {
                return None;
            }
            let mut rect = RECT::default();
            unsafe { GetClientRect(target, &mut rect) }.ok()?;
            let width = (rect.right - rect.left).max(1);
            let height = (rect.bottom - rect.top).max(1);
            unsafe {
                SetWindowPos(
                    mask,
                    HWND_TOP,
                    0,
                    0,
                    width,
                    height,
                    SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_FRAMECHANGED,
                )
            }
            .ok()?;
            Some((width, height))
        })();

        match attached {
            Some((width, height)) => Some(MaskEntry {
                hwnd: mask,
                width,
                height,
            }),
            None => {
                unsafe {
                    let _ = DestroyWindow(mask);
                }
                None
            }
        }
    }
}

impl Drop for MaskManager {
    fn drop(&mut self) {
        for (_, entry) in self.active.drain() {
            unsafe {
                let _ = DestroyWindow(entry.hwnd);
            }
        }
        unsafe {
            let _ = DeleteObject(HGDIOBJ(self.brush.0));
        }
    }
}

unsafe extern "system" fn mask_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_NCHITTEST => LRESULT(HTCLIENT as isize),
        // Explicitly activate the covered app. Returning from a cross-process child
        // WM_MOUSEACTIVATE alone does not reliably activate its parent window.
        WM_MOUSEACTIVATE => {
            focus_covered_window(hwnd);
            LRESULT(MA_NOACTIVATEANDEAT as isize)
        }
        WM_LBUTTONDOWN => {
            focus_covered_window(hwnd);
            LRESULT(0)
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

unsafe fn focus_covered_window(hwnd: HWND) {
    let root = GetAncestor(hwnd, GA_ROOT);
    if root.is_invalid() {
        return;
    }
    win32::focus_window(win32::hwnd_to_i64(root));
    visibility::wake();
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

pub fn sanitize_targets(hwnds: &[i64]) -> Vec<i64> {
    let mut seen = HashSet::new();
    let mut clean = Vec::new();
    for hwnd in hwnds.iter().copied().filter(|hwnd| *hwnd != 0).take(MAX_MASKS) {
        if seen.insert(hwnd) {
            clean.push(hwnd);
        }
    }
    clean
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_targets_dedupes_skips_zero_and_caps_count() {
        assert_eq!(sanitize_targets(&[0, 42, 42, -1]), vec![42, -1]);
        let many: Vec<i64> = (1..=200).collect();
        let clean = sanitize_targets(&many);
        assert_eq!(clean.len(), MAX_MASKS);
        assert_eq!(clean[0], 1);
        assert_eq!(clean[MAX_MASKS - 1], MAX_MASKS as i64);
    }
}
