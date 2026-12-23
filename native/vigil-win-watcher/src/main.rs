mod browser_address;
mod evidence;
mod masks;
mod visibility;
mod protocol;
mod win32;

use std::io::{self, BufRead, BufReader, Read, Write};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;
use windows::Win32::Foundation::{LPARAM, WPARAM};
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::WindowsAndMessaging::{PostThreadMessageW, WM_APP};

use crate::browser_address::BrowserAddressSampler;
use crate::masks::MaskManager;
use crate::protocol::{
    parse_stdin_command, ForegroundEvent, StdinCommand, WindowsListEvent,
};

const SAMPLE_INTERVAL: Duration = Duration::from_millis(300);
const HEARTBEAT_INTERVAL_MS: u64 = 2000;
const MAX_STDIN_LINE_BYTES: usize = 64 * 1024;

struct ShutdownSignal {
    stopped: Mutex<bool>,
}

impl ShutdownSignal {
    fn new() -> Self {
        Self {
            stopped: Mutex::new(false),
        }
    }

    fn trigger(&self) {
        let mut guard = self.stopped.lock().unwrap_or_else(|e| e.into_inner());
        *guard = true;
    }

    fn is_stopped(&self) -> bool {
        *self.stopped.lock().unwrap_or_else(|e| e.into_inner())
    }
}

struct JsonStdout {
    lock: Mutex<io::Stdout>,
}

impl JsonStdout {
    fn new() -> Self {
        Self {
            lock: Mutex::new(io::stdout()),
        }
    }

    fn emit<T: Serialize>(&self, payload: &T, shutdown: &ShutdownSignal) -> bool {
        let Ok(line) = serde_json::to_string(payload) else {
            return true;
        };
        let mut out = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let res = out
            .write_all(line.as_bytes())
            .and_then(|()| out.write_all(b"\n"))
            .and_then(|()| out.flush());
        if let Err(err) = res {
            shutdown.trigger();
            // BrokenPipe (parent closed stdout) and other fatal write errors both exit cleanly.
            let _ = err.kind() == io::ErrorKind::BrokenPipe;
            return false;
        }
        true
    }
}

/// Reads a single `\n`-delimited line into `buf`, capped at `max_bytes`.
/// Returns:
/// - `Ok(None)` on EOF
/// - `Ok(Some(true))` when a complete line within `max_bytes` was read
/// - `Ok(Some(false))` when a line exceeded `max_bytes` (drained through `\n` with O(1) memory)
fn read_bounded_line<R: BufRead>(
    reader: &mut R,
    buf: &mut Vec<u8>,
    max_bytes: usize,
) -> io::Result<Option<bool>> {
    buf.clear();
    let n = reader
        .by_ref()
        .take((max_bytes as u64).saturating_add(1))
        .read_until(b'\n', buf)?;
    if n == 0 {
        return Ok(None);
    }
    if buf.len() <= max_bytes {
        return Ok(Some(true));
    }
    let ended_with_nl = buf.last() == Some(&b'\n');
    buf.clear();
    if !ended_with_nl {
        loop {
            let available = reader.fill_buf()?;
            if available.is_empty() {
                break;
            }
            if let Some(pos) = available.iter().position(|&b| b == b'\n') {
                reader.consume(pos + 1);
                break;
            }
            let len = available.len();
            reader.consume(len);
        }
    }
    Ok(Some(false))
}

fn sample_foreground(browser_sampler: &mut BrowserAddressSampler) -> ForegroundEvent {
    let Some(hwnd) = win32::get_foreground_window() else {
        return ForegroundEvent::unknown();
    };

    let (pid, proc_opt) = win32::resolve_window_process(hwnd);
    let process = proc_opt.unwrap_or_else(|| "unknown".to_string());
    let title = win32::get_window_title(hwnd);
    let minimized = win32::is_iconic(hwnd);
    let rect = win32::get_accurate_rect(hwnd);
    let host = browser_sampler.sample(hwnd, &process, &title);

    ForegroundEvent {
        event_type: "foreground",
        hwnd: win32::hwnd_to_i64(hwnd),
        pid,
        process,
        title,
        rect,
        host,
        minimized,
    }
}

fn handle_command_line(
    line: &str,
    out: &JsonStdout,
    shutdown: &ShutdownSignal,
    desired_masks: &Arc<Mutex<Vec<i64>>>,
    main_tid: u32,
) {
    let Some(cmd) = parse_stdin_command(line) else {
        return;
    };
    match cmd {
        StdinCommand::Minimize { hwnd } => win32::minimize_window(hwnd),
        StdinCommand::Focus { hwnd } => win32::focus_window(hwnd),
        StdinCommand::ListWindows => {
            let windows = win32::list_visible_windows();
            let _ = out.emit(
                &WindowsListEvent {
                    event_type: "windows",
                    windows,
                },
                shutdown,
            );
        }
        StdinCommand::SetMasks { hwnds } => {
            let clean = masks::sanitize_targets(&hwnds);
            if let Ok(mut guard) = desired_masks.lock() {
                *guard = clean;
            }
            visibility::wake();
            unsafe {
                let _ = PostThreadMessageW(main_tid, WM_APP, WPARAM(0), LPARAM(0));
            }
        }
    }
}

fn main() {
    win32::init_dpi_awareness();
    if std::env::args().nth(1).as_deref() == Some("--guardian-window") {
        if evidence::capture_once().is_none() { std::process::exit(2); }
        return;
    }

    let out = Arc::new(JsonStdout::new());
    let shutdown = Arc::new(ShutdownSignal::new());
    let desired_masks = Arc::new(Mutex::new(Vec::<i64>::new()));
    let main_tid = unsafe { GetCurrentThreadId() };

    let stdin_out = Arc::clone(&out);
    let stdin_shutdown = Arc::clone(&shutdown);
    let stdin_masks = Arc::clone(&desired_masks);
    let spawn_res = thread::Builder::new()
        .name("stdin-commands".to_string())
        .spawn(move || {
            let mut reader = BufReader::new(io::stdin());
            let mut raw_buf = Vec::new();
            while !stdin_shutdown.is_stopped() {
                match read_bounded_line(&mut reader, &mut raw_buf, MAX_STDIN_LINE_BYTES) {
                    Ok(None) | Err(_) => {
                        stdin_shutdown.trigger();
                        break;
                    }
                    Ok(Some(false)) => {
                        // Oversized stdin line discarded safely.
                        continue;
                    }
                    Ok(Some(true)) => {
                        if let Ok(line) = std::str::from_utf8(&raw_buf) {
                            if !line.trim().is_empty() {
                                handle_command_line(
                                    line,
                                    &stdin_out,
                                    &stdin_shutdown,
                                    &stdin_masks,
                                    main_tid,
                                );
                            }
                        }
                    }
                }
            }
        });
    if spawn_res.is_err() {
        shutdown.trigger();
        std::process::exit(1);
    }

    let events = visibility::Events::new();
    let mut masks = MaskManager::new();
    let mut previous = Vec::new();
    let mut refreshed = Instant::now();
    let mut browser_sampler = BrowserAddressSampler::new();
    let origin = Instant::now();
    let mut last_event: Option<ForegroundEvent> = None;
    let mut last_emit_ms: u64 = 0;
    let mut identified = Instant::now();

    while !shutdown.is_stopped() {
        // Layout events must not turn dragging into high-rate process or UIA queries.
        let foreground = win32::get_foreground_window();
        let cached = last_event.as_ref().zip(foreground).filter(|(prev, hwnd)| {
            identified.elapsed() < SAMPLE_INTERVAL && prev.hwnd == win32::hwnd_to_i64(*hwnd)
                && prev.pid == win32::get_window_pid(*hwnd)
        });
        let sample = if let Some((prev, hwnd)) = cached {
            ForegroundEvent {
                rect: win32::get_accurate_rect(hwnd),
                minimized: win32::is_iconic(hwnd),
                ..prev.clone()
            }
        } else {
            identified = Instant::now();
            sample_foreground(&mut browser_sampler)
        };
        let now_ms = origin.elapsed().as_millis() as u64;

        let changed = match &last_event {
            None => true,
            Some(prev) => {
                prev.hwnd != sample.hwnd
                    || prev.process != sample.process
                    || prev.title != sample.title
                    || prev.host != sample.host
                    || prev.rect != sample.rect
                    || prev.minimized != sample.minimized
            }
        };

        if changed || now_ms.saturating_sub(last_emit_ms) >= HEARTBEAT_INTERVAL_MS {
            if !out.emit(&sample, &shutdown) {
                break;
            }
            last_event = Some(sample);
            last_emit_ms = now_ms;
        }

        // Avoid opening process handles for each drag event. Revalidate identities periodically.
        let windows = if refreshed.elapsed() >= Duration::from_secs(2) {
            refreshed = Instant::now();
            visibility::snapshot(&[])
        } else {
            visibility::snapshot(&previous)
        };
        if windows != previous || now_ms == last_emit_ms {
            if !out.emit(&serde_json::json!({"type":"layout","windows":windows}), &shutdown) {
                break;
            }
            previous = windows;
        }
        let desired = desired_masks
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default();
        masks.sync(&desired);
        events.wait(SAMPLE_INTERVAL);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn read_bounded_line_reads_normal_and_discards_oversized_lines() {
        let input = format!(
            "{}\n{}\n{}\n",
            r#"{"cmd":"list_windows"}"#,
            "x".repeat(128),
            r#"{"cmd":"focus","hwnd":42}"#
        );
        let mut cursor = Cursor::new(input.as_bytes());
        let mut buf = Vec::new();

        assert_eq!(read_bounded_line(&mut cursor, &mut buf, 64).unwrap(), Some(true));
        assert_eq!(
            std::str::from_utf8(&buf).unwrap().trim(),
            r#"{"cmd":"list_windows"}"#
        );

        // Oversized line (> 64 bytes) must be drained and discarded cleanly
        assert_eq!(read_bounded_line(&mut cursor, &mut buf, 64).unwrap(), Some(false));
        assert!(buf.is_empty());

        // Following line must still be read intact
        assert_eq!(read_bounded_line(&mut cursor, &mut buf, 64).unwrap(), Some(true));
        assert_eq!(
            std::str::from_utf8(&buf).unwrap().trim(),
            r#"{"cmd":"focus","hwnd":42}"#
        );

        // EOF
        assert_eq!(read_bounded_line(&mut cursor, &mut buf, 64).unwrap(), None);
    }
}
