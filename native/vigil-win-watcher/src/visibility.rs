use crate::{protocol::WindowRect, win32};
use std::{
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};
use windows::Win32::{
    Foundation::{BOOL, FALSE, HWND, LPARAM, TRUE},
    Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED},
    UI::{
        Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK},
        WindowsAndMessaging::*,
    },
};

static DIRTY: AtomicBool = AtomicBool::new(false);

pub fn wake() {
    DIRTY.store(true, Ordering::Relaxed);
}

unsafe extern "system" fn changed(
    _: HWINEVENTHOOK,
    _: u32,
    hwnd: HWND,
    object: i32,
    child: i32,
    _: u32,
    _: u32,
) {
    if object == 0 && child == 0 && !hwnd.is_invalid() {
        DIRTY.store(true, Ordering::Relaxed);
    }
}

pub struct Events(Vec<HWINEVENTHOOK>);
impl Events {
    pub fn new() -> Self {
        let mut hooks = Vec::new();
        for event in [
            EVENT_SYSTEM_FOREGROUND,
            EVENT_OBJECT_SHOW,
            EVENT_OBJECT_HIDE,
            EVENT_OBJECT_DESTROY,
            EVENT_OBJECT_REORDER,
            EVENT_OBJECT_LOCATIONCHANGE,
            EVENT_SYSTEM_MINIMIZESTART,
            EVENT_SYSTEM_MINIMIZEEND,
        ] {
            let hook = unsafe {
                SetWinEventHook(
                    event,
                    event,
                    None,
                    Some(changed),
                    0,
                    0,
                    WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
                )
            };
            if !hook.is_invalid() {
                hooks.push(hook);
            }
        }
        Self(hooks)
    }

    // Windows dispatches out-of-context notifications on the registering thread.
    // Coalesce bursts into one fresh snapshot; keep the periodic fallback.
    pub fn wait(&self, fallback: Duration) {
        let start = Instant::now();
        loop {
            let mut msg = MSG::default();
            for _ in 0..128 {
                if !unsafe { PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE) }.as_bool() {
                    break;
                }
                unsafe {
                    DispatchMessageW(&msg);
                }
            }
            let elapsed = start.elapsed();
            if elapsed >= fallback || DIRTY.swap(false, Ordering::Relaxed) {
                std::thread::sleep(Duration::from_millis(32).saturating_sub(elapsed));
                return;
            }
            unsafe {
                MsgWaitForMultipleObjects(
                    None,
                    false,
                    (fallback - elapsed).as_millis() as u32,
                    QS_ALLINPUT,
                );
            }
        }
    }
}
impl Drop for Events {
    fn drop(&mut self) {
        for h in self.0.drain(..) {
            unsafe {
                let _ = UnhookWinEvent(h);
            }
        }
    }
}

#[derive(serde::Serialize, PartialEq)]
pub struct Layer {
    hwnd: i64,
    pid: u32,
    process: String,
    rect: WindowRect,
}

struct Snapshot<'a> {
    previous: &'a [Layer],
    layers: Vec<Layer>,
}

unsafe extern "system" fn collect(hwnd: HWND, data: LPARAM) -> BOOL {
    std::panic::catch_unwind(|| {
        let snapshot = &mut *(data.0 as *mut Snapshot<'_>);
        let layers = &mut snapshot.layers;
        if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
            return TRUE;
        }
        let mut cloaked = 0u32;
        let _ = DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, (&mut cloaked as *mut u32).cast(), 4);
        if cloaked != 0 {
            return TRUE;
        }
        let rect = win32::get_accurate_rect(hwnd);
        if rect.width <= 0 || rect.height <= 0 {
            return TRUE;
        }
        let pid = win32::get_window_pid(hwnd);
        // Preserve every HWND in Z order, including unidentifiable occluders. No background titles.
        let process = layers
            .iter()
            .find(|w| w.pid == pid)
            .or_else(|| {
                snapshot
                    .previous
                    .iter()
                    .find(|w| w.pid == pid && w.hwnd == win32::hwnd_to_i64(hwnd))
            })
            .map(|w| w.process.clone())
            .or_else(|| win32::get_process_name(pid))
            .unwrap_or_default();
        layers.push(Layer {
            hwnd: win32::hwnd_to_i64(hwnd),
            pid,
            process,
            rect,
        });
        if layers.len() >= 128 {
            FALSE
        } else {
            TRUE
        }
    })
    .unwrap_or(FALSE)
}

pub fn snapshot(previous: &[Layer]) -> Vec<Layer> {
    let mut snapshot = Snapshot {
        previous,
        layers: Vec::new(),
    };
    unsafe {
        let _ = EnumWindows(
            Some(collect),
            LPARAM((&mut snapshot as *mut Snapshot<'_>) as isize),
        );
    }
    snapshot.layers
}
