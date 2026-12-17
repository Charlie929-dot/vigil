mod browser_address;
mod protocol;
mod win32;

use std::io::{self, BufRead, BufReader, Write};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::browser_address::BrowserAddressSampler;
use crate::protocol::{
    parse_stdin_command, ForegroundEvent, StdinCommand, WindowsListEvent,
};

const SAMPLE_INTERVAL: Duration = Duration::from_millis(300);
const HEARTBEAT_INTERVAL_MS: u64 = 2000;

struct ShutdownSignal {
    stopped: Mutex<bool>,
    cvar: Condvar,
}

impl ShutdownSignal {
    fn new() -> Self {
        Self {
            stopped: Mutex::new(false),
            cvar: Condvar::new(),
        }
    }

    fn trigger(&self) {
        let mut guard = self.stopped.lock().unwrap_or_else(|e| e.into_inner());
        *guard = true;
        self.cvar.notify_all();
    }

    fn is_stopped(&self) -> bool {
        *self.stopped.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn wait_timeout(&self, duration: Duration) -> bool {
        let guard = self.stopped.lock().unwrap_or_else(|e| e.into_inner());
        if *guard {
            return true;
        }
        let (guard, _) = self
            .cvar
            .wait_timeout(guard, duration)
            .unwrap_or_else(|e| e.into_inner());
        *guard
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

    fn emit<T: Serialize>(&self, payload: &T) {
        let Ok(line) = serde_json::to_string(payload) else {
            return;
        };
        let mut out = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let _ = out.write_all(line.as_bytes());
        let _ = out.write_all(b"\n");
        let _ = out.flush();
    }
}

fn sample_foreground(browser_sampler: &mut BrowserAddressSampler) -> ForegroundEvent {
    let Some(hwnd) = win32::get_foreground_window() else {
        return ForegroundEvent::unknown();
    };

    let pid = win32::get_window_pid(hwnd);
    let process = win32::get_process_name(pid).unwrap_or_else(|| "unknown".to_string());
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

fn handle_command_line(line: &str, out: &JsonStdout) {
    let Some(cmd) = parse_stdin_command(line) else {
        return;
    };
    match cmd {
        StdinCommand::Minimize { hwnd } => win32::minimize_window(hwnd),
        StdinCommand::Focus { hwnd } => win32::focus_window(hwnd),
        StdinCommand::ListWindows => {
            let windows = win32::list_visible_windows();
            out.emit(&WindowsListEvent {
                event_type: "windows",
                windows,
            });
        }
    }
}

fn main() {
    win32::init_dpi_awareness();

    let out = Arc::new(JsonStdout::new());
    let shutdown = Arc::new(ShutdownSignal::new());

    let stdin_out = Arc::clone(&out);
    let stdin_shutdown = Arc::clone(&shutdown);
    let _stdin_thread = thread::Builder::new()
        .name("stdin-commands".to_string())
        .spawn(move || {
            let mut reader = BufReader::new(io::stdin());
            let mut line = String::new();
            while !stdin_shutdown.is_stopped() {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => {
                        stdin_shutdown.trigger();
                        break;
                    }
                    Ok(_) => {
                        if !line.trim().is_empty() {
                            handle_command_line(&line, &stdin_out);
                        }
                    }
                }
            }
        });

    let mut browser_sampler = BrowserAddressSampler::new();
    let origin = Instant::now();
    let mut last_event: Option<ForegroundEvent> = None;
    let mut last_emit_ms: u64 = 0;

    while !shutdown.is_stopped() {
        let sample = sample_foreground(&mut browser_sampler);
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
            out.emit(&sample);
            last_event = Some(sample);
            last_emit_ms = now_ms;
        }

        if shutdown.wait_timeout(SAMPLE_INTERVAL) {
            break;
        }
    }
}
