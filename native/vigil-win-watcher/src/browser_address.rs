use std::collections::VecDeque;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, SyncSender, TryRecvError, TrySendError};
use std::thread;
use std::time::Instant;

use url::{Host, Url};
use windows::core::{Interface, VARIANT};
use windows::Win32::Foundation::{HWND, S_FALSE, S_OK};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, CUIAutomation8, IUIAutomation, IUIAutomation6, IUIAutomationElement,
    IUIAutomationValuePattern, TreeScope_Descendants, UIA_AutomationIdPropertyId,
    UIA_ComboBoxControlTypeId, UIA_DocumentControlTypeId, UIA_EditControlTypeId,
    UIA_ValuePatternId,
};

use crate::win32::{get_window_dpi, hwnd_to_i64, i64_to_hwnd, is_window_fullscreen};

const BROWSERS: &[&str] = &[
    // Mainstream browsers
    "firefox",
    "chrome",
    "msedge",
    "brave",
    "arc",
    "opera",
    "vivaldi",
    "chromium",
    "safari",
    // Gecko / Firefox forks
    "zen",
    "librewolf",
    "waterfox",
    "floorp",
    "mullvadbrowser",
    "tor",
    // Chromium forks & regional browsers
    "thorium",
    "ungoogled-chromium",
    "qqbrowser",
    "360chrome",
    "360chromex",
    "360se",
    "sogouexplorer",
    "quark",
    "ucbrowser",
    "yandex",
    "maxthon",
    "centbrowser",
    "sidekick",
    "comet",
    "dia",
];

const ADDRESS_KEYWORDS: &[&str] = &[
    "urlbar",
    "omnibox",
    "address",
    "search or enter",
    "地址栏",
    "地址和搜索",
    "输入网址",
    "網址列",
    "搜尋或輸入",
    "輸入網址",
];

const READ_THROTTLE_MS: u64 = 600;
const STALL_DISCARD_MS: u64 = 2000;
const WORKER_STALL_RESPAWN_MS: u64 = 6000;
const HOST_HOLD_MS: u64 = 6000;
const TYPING_GRACE_MS: u64 = 5000;
const MAX_CHROME_ANCESTOR_DEPTH: usize = 128;
const MAX_CHROME_WALK_DEPTH: usize = 24;
const MAX_CHROME_WALK_NODES: usize = 1024;
const UIA_CONNECTION_TIMEOUT_MS: u32 = 750;
const UIA_TRANSACTION_TIMEOUT_MS: u32 = 1000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadResult {
    pub host: Option<String>,
    pub typing: bool,
}

impl ReadResult {
    const fn empty() -> Self {
        Self {
            host: None,
            typing: false,
        }
    }
}

pub fn is_browser_process(process: &str) -> bool {
    BROWSERS.iter().any(|b| b.eq_ignore_ascii_case(process))
}

fn is_gecko_browser(process: &str) -> bool {
    matches!(
        process.to_ascii_lowercase().as_str(),
        "firefox" | "zen" | "librewolf" | "waterfox" | "floorp" | "mullvadbrowser"
    )
}

pub fn scale_dip(dip: i32, dpi: u32) -> i32 {
    let eff_dpi = if dpi == 0 { 96 } else { dpi.clamp(48, 960) };
    let scaled = ((dip as i64) * (eff_dpi as i64) + if dip >= 0 { 48 } else { -48 }) / 96;
    scaled.clamp(i32::MIN as i64, i32::MAX as i64) as i32
}

pub fn is_valid_address_bar_rect(
    root_top: i32,
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
    dpi: u32,
) -> bool {
    let width = right.saturating_sub(left);
    let height = bottom.saturating_sub(top);
    let min_width = scale_dip(80, dpi);
    let min_height = scale_dip(8, dpi);
    let top_slack = scale_dip(10, dpi);
    let max_offset = scale_dip(240, dpi);
    let rel_top = top.saturating_sub(root_top);

    width >= min_width && height >= min_height && rel_top >= -top_slack && rel_top <= max_offset
}

fn has_non_http_scheme_prefix(raw: &str) -> bool {
    let authority = raw.split(['/', '\\', '?', '#']).next().unwrap_or("");
    if authority.starts_with('[') {
        return false;
    }
    let Some((prefix, rest)) = authority.split_once(':') else {
        return false;
    };
    if prefix.is_empty() {
        return true;
    }
    // Accept host:port (where rest is purely ASCII digits), reject schemes like mailto:, about:, data:, javascript:.
    !(!rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()))
}

pub fn parse_host(text: &str) -> Option<String> {
    let raw = text.trim();
    if raw.is_empty() {
        return None;
    }

    let has_http_scheme = raw
        .as_bytes()
        .get(..8)
        .is_some_and(|p| p.eq_ignore_ascii_case(b"https://"))
        || raw
            .as_bytes()
            .get(..7)
            .is_some_and(|p| p.eq_ignore_ascii_case(b"http://"));

    let normalized = if has_http_scheme {
        raw.to_string()
    } else {
        if raw.contains("://")
            || raw.starts_with('/')
            || raw.starts_with('\\')
            || has_non_http_scheme_prefix(raw)
        {
            return None;
        }
        let authority = raw.split(['/', '\\', '?', '#']).next().unwrap_or("");
        if authority.is_empty() || authority.chars().any(char::is_whitespace) {
            return None;
        }
        format!("https://{raw}")
    };

    let parsed = Url::parse(&normalized).ok()?;
    let host_obj = parsed.host()?;

    // Reject bare single-integer WHATWG IPv4 shorthands like "12345" -> "0.0.48.57"
    // when no explicit http(s):// scheme was present.
    if !has_http_scheme {
        if let Host::Ipv4(_) = host_obj {
            let authority = normalized
                .split_once("://")
                .map(|(_, rest)| rest)
                .unwrap_or(&normalized)
                .split(['/', '\\', '?', '#'])
                .next()
                .unwrap_or("");
            let host_part = authority.rsplit('@').next().unwrap_or(authority);
            let host_no_port = host_part.split(':').next().unwrap_or(host_part);
            if !host_no_port.contains('.') {
                return None;
            }
        }
    }

    let host = parsed
        .host_str()?
        .trim_end_matches('.')
        .to_ascii_lowercase();

    if host.is_empty() {
        return None;
    }

    if matches!(host_obj, Host::Ipv6(_)) || host.contains('.') || host == "localhost" {
        Some(host)
    } else {
        None
    }
}

struct ReadRequest {
    job_id: u64,
    hwnd: i64,
    process: String,
}

struct ReadResponse {
    job_id: u64,
    result: ReadResult,
}

struct ComGuard {
    should_uninit: bool,
}

impl ComGuard {
    fn init_mta() -> Self {
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        Self {
            should_uninit: hr == S_OK || hr == S_FALSE,
        }
    }
}

impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.should_uninit {
            unsafe { CoUninitialize() };
        }
    }
}

fn create_uia() -> Option<IUIAutomation> {
    let uia: IUIAutomation = unsafe {
        CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)
            .or_else(|_| CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER))
    }
    .ok()?;
    if let Ok(uia6) = uia.cast::<IUIAutomation6>() {
        unsafe {
            let _ = uia6.SetConnectionTimeout(UIA_CONNECTION_TIMEOUT_MS);
            let _ = uia6.SetTransactionTimeout(UIA_TRANSACTION_TIMEOUT_MS);
        }
    }
    Some(uia)
}

fn in_browser_chrome(
    automation: &IUIAutomation,
    field: &IUIAutomationElement,
    root: &IUIAutomationElement,
) -> bool {
    let Ok(walker) = (unsafe { automation.RawViewWalker() }) else {
        return false;
    };

    let mut current = unsafe { walker.GetParentElement(field) };
    for _ in 0..MAX_CHROME_ANCESTOR_DEPTH {
        let Ok(node) = current else {
            return false;
        };
        if unsafe { automation.CompareElements(&node, root) }
            .map(|b| b.as_bool())
            .unwrap_or(false)
        {
            return true;
        }
        if unsafe { node.CurrentControlType() }.ok() == Some(UIA_DocumentControlTypeId) {
            return false;
        }
        current = unsafe { walker.GetParentElement(&node) };
    }
    false
}

fn try_read_value_pattern(el: &IUIAutomationElement) -> Option<Option<String>> {
    let pattern =
        unsafe { el.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) }.ok()?;
    let value = unsafe { pattern.CurrentValue() }.ok()?;
    Some(parse_host(&value.to_string()))
}

fn inspect_candidate_field(
    field: &IUIAutomationElement,
    root_top: i32,
    dpi: u32,
    allow_offscreen: bool,
) -> Option<ReadResult> {
    if !allow_offscreen {
        let is_offscreen = unsafe { field.CurrentIsOffscreen() }
            .map(|b| b.as_bool())
            .unwrap_or(true);
        if is_offscreen {
            return None;
        }
    }

    let bounds = unsafe { field.CurrentBoundingRectangle() }.ok()?;
    if !is_valid_address_bar_rect(
        root_top,
        bounds.left,
        bounds.top,
        bounds.right,
        bounds.bottom,
        dpi,
    ) {
        return None;
    }

    let class_name = unsafe { field.CurrentClassName() }
        .map(|b| b.to_string())
        .unwrap_or_default();
    let is_omnibox = class_name.eq_ignore_ascii_case("OmniboxViewViews");

    if !is_omnibox {
        let auto_id = unsafe { field.CurrentAutomationId() }
            .map(|b| b.to_string())
            .unwrap_or_default();
        let name = unsafe { field.CurrentName() }
            .map(|b| b.to_string())
            .unwrap_or_default();
        let label = format!("{auto_id} {class_name} {name}").to_lowercase();
        if !ADDRESS_KEYWORDS.iter().any(|kw| label.contains(kw)) {
            return None;
        }
    }

    let typing = unsafe { field.CurrentHasKeyboardFocus() }
        .map(|b| b.as_bool())
        .unwrap_or(false);

    if typing {
        // Still extract the current host even when focused so bounded typing grace
        // can expire and prevent Ctrl+L from permanently blinding domain extraction.
        let host = try_read_value_pattern(field).flatten();
        return Some(ReadResult { host, typing: true });
    }

    try_read_value_pattern(field).map(|host| ReadResult {
        host,
        typing: false,
    })
}

fn document_host(value: &str) -> Option<String> {
    if !value.starts_with("https://") && !value.starts_with("http://") {
        return None;
    }
    parse_host(value)
}

fn read_host_uia(automation: &IUIAutomation, hwnd: HWND, process: &str) -> ReadResult {
    let dpi = get_window_dpi(hwnd);
    let Ok(root) = (unsafe { automation.ElementFromHandle(hwnd) }) else {
        return ReadResult::empty();
    };
    let Ok(root_rect) = (unsafe { root.CurrentBoundingRectangle() }) else {
        return ReadResult::empty();
    };
    let root_top = root_rect.top;

    if is_gecko_browser(process) {
        // Native Gecko UIA exposes a ComboBox/Edit with AutomationId "urlbar-input".
        // IsOffscreen can be true even with an intact toolbar, so validate ancestry and DPI-scaled geometry.
        if let Ok(cond) = unsafe {
            automation.CreatePropertyCondition(
                UIA_AutomationIdPropertyId,
                &VARIANT::from("urlbar-input"),
            )
        } {
            if let Ok(bar) = unsafe { root.FindFirst(TreeScope_Descendants, &cond) } {
                // A hidden or collapsed toolbar must not prevent document lookup.
                if in_browser_chrome(automation, &bar, &root)
                    && unsafe { bar.CurrentBoundingRectangle() }.is_ok_and(|rect| {
                        is_valid_address_bar_rect(
                            root_top,
                            rect.left,
                            rect.top,
                            rect.right,
                            rect.bottom,
                            dpi,
                        )
                    })
                {
                    let typing = unsafe { bar.CurrentHasKeyboardFocus() }
                        .map(|b| b.as_bool())
                        .unwrap_or(false);
                    if typing {
                        let host = try_read_value_pattern(&bar).flatten();
                        return ReadResult { host, typing: true };
                    }
                    if let Some(host @ Some(_)) = try_read_value_pattern(&bar) {
                        return ReadResult {
                            host,
                            typing: false,
                        };
                    }
                }
            }
        }
    }

    // Walk only browser chrome via ControlViewWalker (fallback RawViewWalker), pruning
    // UIA_DocumentControlTypeId subtrees so complex web page DOMs are never traversed.
    let walker = unsafe { automation.ControlViewWalker() }
        .or_else(|_| unsafe { automation.RawViewWalker() });
    let Ok(walker) = walker else {
        return ReadResult::empty();
    };

    let mut queue: VecDeque<(IUIAutomationElement, usize)> = VecDeque::new();
    // Installed web apps can omit the address bar. Only consider a single visible
    // top-level document, never its title, child frames or page controls.
    let mut document = None;
    let mut ambiguous = false;
    queue.push_back((root, 0));
    let mut visited: usize = 0;

    while let Some((node, depth)) = queue.pop_front() {
        if visited >= MAX_CHROME_WALK_NODES {
            return ReadResult::empty();
        }
        visited += 1;

        if depth > 0 {
            let Ok(ctrl_type) = (unsafe { node.CurrentControlType() }) else {
                ambiguous = true;
                continue;
            };
            if ctrl_type == UIA_DocumentControlTypeId {
                if is_browser_process(process) {
                    match unsafe { node.CurrentIsOffscreen() } {
                        Ok(hidden) if hidden.as_bool() => {}
                        Ok(_) if document.is_none() => document = Some(node),
                        _ => ambiguous = true,
                    }
                }
                // Never descend into web page content.
                continue;
            }
            if ctrl_type == UIA_EditControlTypeId || ctrl_type == UIA_ComboBoxControlTypeId {
                if let Some(res) = inspect_candidate_field(&node, root_top, dpi, false) {
                    if res.typing || res.host.is_some() {
                        return res;
                    }
                }
            }
        }

        if depth >= MAX_CHROME_WALK_DEPTH {
            ambiguous = true;
            continue;
        }

        let mut child = unsafe { walker.GetFirstChildElement(&node) };
        while let Ok(el) = child {
            if visited + queue.len() >= MAX_CHROME_WALK_NODES {
                ambiguous = true;
                break;
            }
            let next = unsafe { walker.GetNextSiblingElement(&el) };
            queue.push_back((el, depth + 1));
            child = next;
        }
    }

    if let Some(doc) = document.filter(|_| !ambiguous) {
        if let Ok(pattern) =
            unsafe { doc.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) }
        {
            if let Ok(value) = unsafe { pattern.CurrentValue() } {
                return ReadResult {
                    host: document_host(&value.to_string()),
                    typing: false,
                };
            }
        }
    }
    ReadResult::empty()
}

/// Pure state machine for browser host sampling, anti-flicker holding,
/// bounded typing suppression, F11 fullscreen preservation, and single-flight throttling.
#[derive(Debug)]
struct SamplerState {
    in_flight: bool,
    in_flight_since_ms: u64,
    in_flight_hwnd: i64,
    current_job_id: u64,
    started_ms: u64,
    key: (i64, String),
    last_host: Option<String>,
    last_read_ms: u64,
    last_valid_at_ms: u64,
    typing_started_ms: u64,
    pre_typing_host: Option<String>,
    title_dirty: bool,
    title_changed_since_valid: bool,
    was_fullscreen: bool,
}

impl SamplerState {
    fn new() -> Self {
        Self {
            in_flight: false,
            in_flight_since_ms: 0,
            in_flight_hwnd: 0,
            current_job_id: 0,
            started_ms: 0,
            key: (0, String::new()),
            last_host: None,
            last_read_ms: 0,
            last_valid_at_ms: 0,
            typing_started_ms: 0,
            pre_typing_host: None,
            title_dirty: false,
            title_changed_since_valid: false,
            was_fullscreen: false,
        }
    }

    fn is_worker_stalled(&self, now_ms: u64) -> bool {
        self.in_flight
            && self.in_flight_since_ms > 0
            && now_ms.saturating_sub(self.in_flight_since_ms) >= WORKER_STALL_RESPAWN_MS
    }

    fn abandon_stalled_worker(&mut self, now_ms: u64, next_hwnd: i64) {
        let same_hwnd = self.in_flight_hwnd == next_hwnd;
        self.in_flight = false;
        self.in_flight_since_ms = 0;
        self.in_flight_hwnd = 0;
        self.started_ms = 0;
        self.current_job_id = self.current_job_id.wrapping_add(1);
        if same_hwnd {
            // Back off before retrying the same frozen browser window.
            self.last_read_ms = now_ms;
        } else {
            // Switching to another browser recovers immediately on the fresh worker.
            self.last_read_ms = 0;
        }
    }

    /// Advances state for the current tick. Returns `Some(job_id)` when a new
    /// single-flight UIA read should be dispatched, along with the current host.
    fn step(
        &mut self,
        now_ms: u64,
        hwnd: i64,
        process: &str,
        title: &str,
        fullscreen: bool,
        completed: Option<(u64, ReadResult)>,
    ) -> (Option<u64>, Option<String>) {
        let browser = is_browser_process(process);

        // Only wipe cached host and invalidate in-flight jobs when HWND changes or
        // the foreground app is no longer a browser (NOT on document.title mutations).
        if self.key.0 != hwnd || !browser {
            self.last_host = None;
            self.last_read_ms = 0;
            self.last_valid_at_ms = 0;
            self.typing_started_ms = 0;
            self.pre_typing_host = None;
            self.title_dirty = false;
            self.title_changed_since_valid = false;
            self.was_fullscreen = false;
            self.key = (hwnd, title.to_string());
            self.started_ms = 0;
            self.current_job_id = self.current_job_id.wrapping_add(1);
        }

        // Consume any completed UIA response for the same HWND BEFORE handling title changes,
        // so high-frequency document.title mutations can never discard valid UIA results.
        if let Some((job_id, res)) = completed {
            self.in_flight = false;
            self.in_flight_since_ms = 0;
            self.in_flight_hwnd = 0;
            if browser && job_id == self.current_job_id && self.started_ms > 0 {
                if now_ms.saturating_sub(self.started_ms) < STALL_DISCARD_MS {
                    if res.typing {
                        if self.typing_started_ms == 0 {
                            self.typing_started_ms = now_ms;
                            if self.last_host.is_some() {
                                self.pre_typing_host = self.last_host.clone();
                            }
                        }
                        if now_ms.saturating_sub(self.typing_started_ms) < TYPING_GRACE_MS {
                            // Suppress immediately during the initial typing grace window.
                            self.last_host = None;
                        } else if let Some(host) = res.host {
                            // Typing grace expired: Ctrl+L focus cannot permanently blind extraction.
                            self.last_host = Some(host);
                            self.last_valid_at_ms = now_ms;
                            self.title_changed_since_valid = false;
                        } else if !self.title_changed_since_valid && self.pre_typing_host.is_some()
                        {
                            // Grace expired with cleared address bar on unchanged page: restore known host.
                            self.last_host = self.pre_typing_host.clone();
                            self.last_valid_at_ms = now_ms;
                        } else if now_ms.saturating_sub(self.last_valid_at_ms) >= HOST_HOLD_MS {
                            self.last_host = None;
                        }
                    } else {
                        self.typing_started_ms = 0;
                        self.pre_typing_host = None;
                        if let Some(host) = res.host {
                            self.last_host = Some(host);
                            self.last_valid_at_ms = now_ms;
                            self.title_changed_since_valid = false;
                        } else {
                            let hold_fullscreen = fullscreen && !self.title_changed_since_valid;
                            if !hold_fullscreen
                                && now_ms.saturating_sub(self.last_valid_at_ms) >= HOST_HOLD_MS
                            {
                                self.last_host = None;
                            }
                        }
                    }
                    if !self.title_dirty {
                        self.last_read_ms = self.started_ms;
                    }
                } else {
                    // Apply throttle backoff after a stalled UIA read instead of hammering immediately.
                    self.last_read_ms = now_ms;
                }
            }
        }

        if !browser {
            self.was_fullscreen = false;
            return (None, None);
        }

        // On same-HWND title change, update key and allow a prompt re-read once not in-flight,
        // while continuing to hold last_host until the fresh UIA read completes or HOST_HOLD_MS expires.
        if self.key.1 != title {
            self.key.1 = title.to_string();
            self.last_read_ms = 0;
            self.title_dirty = true;
            self.title_changed_since_valid = true;
            self.pre_typing_host = None;
        }

        // Smooth transition out of F11 fullscreen: refresh hold window and prompt an immediate re-read.
        if !fullscreen
            && self.was_fullscreen
            && !self.title_changed_since_valid
            && self.last_host.is_some()
        {
            self.last_valid_at_ms = now_ms;
            self.last_read_ms = 0;
        }
        self.was_fullscreen = fullscreen;

        let mut dispatch_job = None;
        if !self.in_flight && now_ms.saturating_sub(self.last_read_ms) >= READ_THROTTLE_MS {
            self.current_job_id = self.current_job_id.wrapping_add(1);
            self.started_ms = now_ms;
            self.in_flight = true;
            self.in_flight_since_ms = now_ms;
            self.in_flight_hwnd = hwnd;
            self.title_dirty = false;
            dispatch_job = Some(self.current_job_id);
        }

        let hold_fullscreen = fullscreen && !self.title_changed_since_valid;
        let host = if self.last_host.is_some()
            && (hold_fullscreen || now_ms.saturating_sub(self.last_valid_at_ms) < HOST_HOLD_MS)
        {
            self.last_host.clone()
        } else {
            None
        };

        (dispatch_job, host)
    }
}

const MAX_LIVE_UIA_WORKERS: usize = 4;
static LIVE_UIA_WORKERS: AtomicUsize = AtomicUsize::new(0);

struct WorkerSlotGuard;
impl Drop for WorkerSlotGuard {
    fn drop(&mut self) {
        LIVE_UIA_WORKERS.fetch_sub(1, Ordering::Relaxed);
    }
}

fn try_acquire_worker_slot() -> Option<WorkerSlotGuard> {
    let mut current = LIVE_UIA_WORKERS.load(Ordering::Acquire);
    while current < MAX_LIVE_UIA_WORKERS {
        match LIVE_UIA_WORKERS.compare_exchange_weak(
            current,
            current + 1,
            Ordering::AcqRel,
            Ordering::Acquire,
        ) {
            Ok(_) => return Some(WorkerSlotGuard),
            Err(next) => current = next,
        }
    }
    None
}

fn spawn_uia_worker() -> Option<(SyncSender<ReadRequest>, Receiver<ReadResponse>)> {
    let slot_guard = try_acquire_worker_slot()?;
    let (req_tx, req_rx) = mpsc::sync_channel::<ReadRequest>(1);
    let (res_tx, res_rx) = mpsc::channel::<ReadResponse>();

    thread::Builder::new()
        .name("uia-browser-address".to_string())
        .spawn(move || {
            let _slot_guard = slot_guard;
            let _com = ComGuard::init_mta();
            let mut automation = create_uia();

            while let Ok(req) = req_rx.recv() {
                let mut uia_opt = automation.take();
                let (next_uia, result) =
                    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        if uia_opt.is_none() {
                            uia_opt = create_uia();
                        }
                        let res = if let Some(ref uia) = uia_opt {
                            read_host_uia(uia, i64_to_hwnd(req.hwnd), &req.process)
                        } else {
                            ReadResult::empty()
                        };
                        (uia_opt, res)
                    }))
                    .unwrap_or_else(|_| (None, ReadResult::empty()));
                automation = next_uia;

                if res_tx
                    .send(ReadResponse {
                        job_id: req.job_id,
                        result,
                    })
                    .is_err()
                {
                    break;
                }
            }
        })
        .ok()?;

    Some((req_tx, res_rx))
}

pub struct BrowserAddressSampler {
    origin: Instant,
    state: SamplerState,
    req_tx: Option<SyncSender<ReadRequest>>,
    res_rx: Option<Receiver<ReadResponse>>,
    last_respawn_ms: u64,
}

impl BrowserAddressSampler {
    pub fn new() -> Self {
        let (req_tx, res_rx) = match spawn_uia_worker() {
            Some((tx, rx)) => (Some(tx), Some(rx)),
            None => (None, None),
        };

        Self {
            origin: Instant::now(),
            state: SamplerState::new(),
            req_tx,
            res_rx,
            last_respawn_ms: 0,
        }
    }

    fn respawn_worker(&mut self, now_ms: u64) {
        self.req_tx = None;
        self.res_rx = None;
        if let Some((tx, rx)) = spawn_uia_worker() {
            self.req_tx = Some(tx);
            self.res_rx = Some(rx);
            self.last_respawn_ms = now_ms;
        }
    }

    fn now_ms(&self) -> u64 {
        // Offset by 10_000 ms so 0 is always a safe "never" sentinel,
        // matching Environment.TickCount64 behavior on first tick.
        10_000 + self.origin.elapsed().as_millis() as u64
    }

    pub fn sample(&mut self, hwnd: HWND, process: &str, title: &str) -> Option<String> {
        let now_ms = self.now_ms();
        let raw_hwnd = hwnd_to_i64(hwnd);
        let fullscreen = is_window_fullscreen(hwnd);

        // Drain any completed response (single-flight means at most 1).
        let mut completed = None;
        let mut worker_disconnected = false;
        if let Some(ref rx) = self.res_rx {
            loop {
                match rx.try_recv() {
                    Ok(resp) => completed = Some((resp.job_id, resp.result)),
                    Err(TryRecvError::Empty) => break,
                    Err(TryRecvError::Disconnected) => {
                        worker_disconnected = true;
                        break;
                    }
                }
            }
        }

        // Self-heal if the worker died unexpectedly or hung past WORKER_STALL_RESPAWN_MS.
        if completed.is_none() && (worker_disconnected || self.state.is_worker_stalled(now_ms)) {
            let can_respawn = worker_disconnected
                || self.last_respawn_ms == 0
                || self.state.in_flight_hwnd != raw_hwnd
                || now_ms.saturating_sub(self.last_respawn_ms) >= WORKER_STALL_RESPAWN_MS;
            if can_respawn {
                self.state.abandon_stalled_worker(now_ms, raw_hwnd);
                self.respawn_worker(now_ms);
            }
        }

        let (dispatch_job, host) =
            self.state
                .step(now_ms, raw_hwnd, process, title, fullscreen, completed);

        if let Some(job_id) = dispatch_job {
            if self.req_tx.is_none() {
                self.respawn_worker(now_ms);
            }
            let req = ReadRequest {
                job_id,
                hwnd: raw_hwnd,
                process: process.to_string(),
            };
            let send_res = self.req_tx.as_ref().map(|tx| tx.try_send(req));
            match send_res {
                Some(Ok(())) => {}
                Some(Err(TrySendError::Disconnected(req))) => {
                    self.respawn_worker(now_ms);
                    if !self
                        .req_tx
                        .as_ref()
                        .is_some_and(|tx| tx.try_send(req).is_ok())
                    {
                        self.state.in_flight = false;
                        self.state.in_flight_since_ms = 0;
                        self.state.in_flight_hwnd = 0;
                    }
                }
                Some(Err(TrySendError::Full(_))) | None => {
                    self.state.in_flight = false;
                    self.state.in_flight_since_ms = 0;
                    self.state.in_flight_hwnd = 0;
                }
            }
        }

        host
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_document_requires_web_url() {
        assert_eq!(
            document_host("https://muse.ai/app?q=x").as_deref(),
            Some("muse.ai")
        );
        assert_eq!(
            document_host("https://muse.ai@other.example/").as_deref(),
            Some("other.example")
        );
        for value in [
            "muse.ai",
            "chrome://settings",
            "about:blank",
            "file:///muse.ai",
            "",
        ] {
            assert_eq!(document_host(value), None);
        }
    }

    #[test]
    fn parse_host_handles_full_urls() {
        assert_eq!(
            parse_host("https://Example.COM/path?q=1#frag"),
            Some("example.com".to_string())
        );
        assert_eq!(
            parse_host("http://sub.domain.org:8080/foo"),
            Some("sub.domain.org".to_string())
        );
        assert_eq!(
            parse_host("HTTPS://DOCS.RUST-LANG.ORG/std/"),
            Some("docs.rust-lang.org".to_string())
        );
        assert_eq!(
            parse_host("https://example.com./trailing-dot"),
            Some("example.com".to_string())
        );
        assert_eq!(
            parse_host("https://user:pass@GitHub.com:443/org/repo"),
            Some("github.com".to_string())
        );
    }

    #[test]
    fn parse_host_handles_bare_domains_localhost_ipv4_ipv6_and_spaces_in_path_query() {
        assert_eq!(
            parse_host("  github.com/openai/codex  "),
            Some("github.com".to_string())
        );
        assert_eq!(
            parse_host("bilibili.com/search?q=hello world"),
            Some("bilibili.com".to_string())
        );
        assert_eq!(
            parse_host("en.wikipedia.org/wiki/C++ (programming)"),
            Some("en.wikipedia.org".to_string())
        );
        assert_eq!(parse_host("localhost:3000/api"), Some("localhost".to_string()));
        assert_eq!(parse_host("LOCALHOST"), Some("localhost".to_string()));
        assert_eq!(parse_host("127.0.0.1:8080/health"), Some("127.0.0.1".to_string()));
        assert_eq!(parse_host("192.168.1.1"), Some("192.168.1.1".to_string()));
        assert_eq!(parse_host("http://[::1]:8080/api"), Some("[::1]".to_string()));
        assert_eq!(parse_host("[::1]:3000/test"), Some("[::1]".to_string()));
        assert_eq!(
            parse_host("https://[2606:2800:220:1:248:1893:25c8:1946]/"),
            Some("[2606:2800:220:1:248:1893:25c8:1946]".to_string())
        );
        assert_eq!(parse_host("http://0x7f000001/"), Some("127.0.0.1".to_string()));
        assert_eq!(parse_host("http://2130706433/"), Some("127.0.0.1".to_string()));
    }

    #[test]
    fn parse_host_normalizes_idn_to_punycode() {
        assert_eq!(
            parse_host("https://bücher.example/path"),
            Some("xn--bcher-kva.example".to_string())
        );
        assert_eq!(
            parse_host("中文.中国/search"),
            Some("xn--fiq228c.xn--fiqs8s".to_string())
        );
        assert_eq!(
            parse_host("MÜNCHEN.DE"),
            Some("xn--mnchen-3ya.de".to_string())
        );
    }

    #[test]
    fn parse_host_rejects_non_hosts_schemes_and_search_queries() {
        assert_eq!(parse_host(""), None);
        assert_eq!(parse_host("   "), None);
        assert_eq!(parse_host("chrome://settings"), None);
        assert_eq!(parse_host("chrome:settings"), None);
        assert_eq!(parse_host("edge://newtab"), None);
        assert_eq!(parse_host("edge:newtab"), None);
        assert_eq!(parse_host("file:///C:/Users/test.html"), None);
        assert_eq!(parse_host("file:C:/Users/test.html"), None);
        assert_eq!(parse_host("about:blank"), None);
        assert_eq!(parse_host("mailto:user@example.com"), None);
        assert_eq!(parse_host("mailto:user@example.com:80"), None);
        assert_eq!(parse_host("data:text/html,example.com"), None);
        assert_eq!(parse_host("javascript:alert(1)"), None);
        assert_eq!(parse_host("javascript://example.com/%0aalert(1)"), None);
        assert_eq!(parse_host("blob:https://example.com/uuid"), None);
        assert_eq!(parse_host("ftp://example.com/file"), None);
        assert_eq!(parse_host("http:example.com"), None);
        assert_eq!(parse_host("view-source:https://example.com"), None);
        assert_eq!(parse_host("how to cook pasta"), None);
        assert_eq!(parse_host("/relative/path"), None);
        assert_eq!(parse_host(r"\unc\path"), None);
        assert_eq!(parse_host("intranet"), None);
        assert_eq!(parse_host("12345"), None);
        assert_eq!(parse_host(r"12345\foo.bar"), None);
        assert_eq!(parse_host("https://"), None);
        assert_eq!(parse_host("..."), None);
    }

    #[test]
    fn geometry_scales_for_hidpi_and_avoids_overflow() {
        assert_eq!(scale_dip(240, 96), 240);
        assert_eq!(scale_dip(240, 144), 360);
        assert_eq!(scale_dip(240, 192), 480);
        assert_eq!(scale_dip(240, 240), 600);
        assert_eq!(scale_dip(240, 0), 240);

        // At 100% DPI (96), offset 280px is rejected as outside toolbar.
        assert!(!is_valid_address_bar_rect(0, 100, 280, 900, 320, 96));
        // At 200% DPI (192), offset 280px is well inside 480px scaled toolbar budget.
        assert!(is_valid_address_bar_rect(0, 100, 280, 900, 320, 192));
        // At 250% DPI (240), offset 350px is accepted.
        assert!(is_valid_address_bar_rect(0, 100, 350, 900, 410, 240));
        // Extreme i32 coordinates must never panic or wrap to valid.
        assert!(!is_valid_address_bar_rect(100, 0, i32::MIN, 500, i32::MIN + 40, 96));
        assert!(!is_valid_address_bar_rect(i32::MAX, i32::MAX, 0, i32::MIN, 50, 96));
    }

    #[test]
    fn recognizes_extended_browser_list_and_gecko_forks() {
        for proc_name in [
            "firefox",
            "chrome",
            "msedge",
            "brave",
            "arc",
            "opera",
            "vivaldi",
            "chromium",
            "safari",
            "zen",
            "librewolf",
            "waterfox",
            "floorp",
            "thorium",
            "qqbrowser",
            "360chrome",
            "yandex",
            "maxthon",
        ] {
            assert!(is_browser_process(proc_name), "expected {proc_name} to be recognized");
            assert!(
                is_browser_process(&proc_name.to_ascii_uppercase()),
                "expected case-insensitive match for {proc_name}"
            );
        }
        assert!(is_gecko_browser("zen"));
        assert!(is_gecko_browser("LibreWolf"));
        assert!(!is_gecko_browser("chrome"));
        assert!(!is_browser_process("code"));
        assert!(!is_browser_process("notepad"));
    }

    #[test]
    fn sampler_holds_valid_host_across_transient_miss_up_to_6s() {
        let mut s = SamplerState::new();

        // Tick 1: dispatches initial UIA read
        let (job1, host) = s.step(10_000, 100, "firefox", "Tab A", false, None);
        assert!(job1.is_some());
        assert_eq!(host, None);

        // Tick 2: read completes with valid host
        let (job2, host) = s.step(
            10_100,
            100,
            "firefox",
            "Tab A",
            false,
            Some((
                job1.unwrap(),
                ReadResult {
                    host: Some("example.com".to_string()),
                    typing: false,
                },
            )),
        );
        assert_eq!(job2, None); // throttled until 10_600
        assert_eq!(host, Some("example.com".to_string()));

        // Tick 3: after 600ms, next read starts; transient UIA miss returns empty
        let (job3, host) = s.step(10_700, 100, "firefox", "Tab A", false, None);
        assert!(job3.is_some());
        assert_eq!(host, Some("example.com".to_string()));

        let (_, host) = s.step(
            10_800,
            100,
            "firefox",
            "Tab A",
            false,
            Some((job3.unwrap(), ReadResult::empty())),
        );
        // Still within 6s hold window -> kept!
        assert_eq!(host, Some("example.com".to_string()));

        // After 6s expires -> cleared
        let (_, host) = s.step(16_200, 100, "firefox", "Tab A", false, None);
        assert_eq!(host, None);
    }

    #[test]
    fn sampler_clears_host_immediately_when_typing() {
        let mut s = SamplerState::new();
        let (job1, _) = s.step(10_000, 100, "chrome", "Tab A", false, None);
        let (_, host) = s.step(
            10_100,
            100,
            "chrome",
            "Tab A",
            false,
            Some((
                job1.unwrap(),
                ReadResult {
                    host: Some("video.example".to_string()),
                    typing: false,
                },
            )),
        );
        assert_eq!(host, Some("video.example".to_string()));

        // Next poll sees user has keyboard focus in address bar
        let (job2, _) = s.step(10_700, 100, "chrome", "Tab A", false, None);
        let (_, host) = s.step(
            10_800,
            100,
            "chrome",
            "Tab A",
            false,
            Some((
                job2.unwrap(),
                ReadResult {
                    host: Some("video.example".to_string()),
                    typing: true,
                },
            )),
        );
        assert_eq!(host, None);
    }

    #[test]
    fn sampler_typing_grace_expires_preventing_permanent_ctrl_l_blindness() {
        let mut s = SamplerState::new();
        let (job1, _) = s.step(10_000, 100, "chrome", "Video Page", false, None);
        let (_, host) = s.step(
            10_100,
            100,
            "chrome",
            "Video Page",
            false,
            Some((
                job1.unwrap(),
                ReadResult {
                    host: Some("video.example".to_string()),
                    typing: false,
                },
            )),
        );
        assert_eq!(host, Some("video.example".to_string()));

        // User hits Ctrl+L and leaves focus in address bar while scrolling
        let (job2, _) = s.step(10_700, 100, "chrome", "Video Page", false, None);
        let (_, host) = s.step(
            10_800,
            100,
            "chrome",
            "Video Page",
            false,
            Some((
                job2.unwrap(),
                ReadResult {
                    host: Some("video.example".to_string()),
                    typing: true,
                },
            )),
        );
        // Suppressed during initial grace window (< 5s)
        assert_eq!(host, None);

        // Still suppressed at +3s
        let (job3, _) = s.step(13_700, 100, "chrome", "Video Page", false, None);
        let (_, host) = s.step(
            13_800,
            100,
            "chrome",
            "Video Page",
            false,
            Some((
                job3.unwrap(),
                ReadResult {
                    host: Some("video.example".to_string()),
                    typing: true,
                },
            )),
        );
        assert_eq!(host, None);

        // Once typing grace (5s) expires at 15_800, host extraction resumes even while focused!
        let (job4, _) = s.step(15_700, 100, "chrome", "Video Page", false, None);
        let (_, host) = s.step(
            15_800,
            100,
            "chrome",
            "Video Page",
            false,
            Some((
                job4.unwrap(),
                ReadResult {
                    host: Some("video.example".to_string()),
                    typing: true,
                },
            )),
        );
        assert_eq!(host, Some("video.example".to_string()));

        // Even if the user hit Ctrl+L + Backspace (empty value) on an unchanged page,
        // once grace expires the pre-typing host is restored.
        let (job5, _) = s.step(16_400, 100, "chrome", "Video Page", false, None);
        let (_, host) = s.step(
            16_500,
            100,
            "chrome",
            "Video Page",
            false,
            Some((
                job5.unwrap(),
                ReadResult {
                    host: None,
                    typing: true,
                },
            )),
        );
        assert_eq!(host, Some("video.example".to_string()));
    }

    #[test]
    fn sampler_captures_host_despite_high_frequency_title_changes() {
        let mut s = SamplerState::new();

        // Tick 1 (10_000): page starts mutating document.title every 300ms
        let (job1, host) = s.step(10_000, 100, "chrome", "00:01 - Live Stream", false, None);
        assert!(job1.is_some());
        assert_eq!(host, None);

        // Tick 2 (10_300): title changed BEFORE job1 completes — must NOT invalidate job1!
        let (job_busy, host) = s.step(10_300, 100, "chrome", "00:02 - Live Stream", false, None);
        assert_eq!(job_busy, None); // single-flight still waiting for job1
        assert_eq!(host, None);

        // Tick 3 (10_600): title changes AGAIN right as job1 completes -> job1 MUST be consumed!
        let (job2, host) = s.step(
            10_600,
            100,
            "chrome",
            "00:03 - Live Stream",
            false,
            Some((
                job1.unwrap(),
                ReadResult {
                    host: Some("distract.example".to_string()),
                    typing: false,
                },
            )),
        );
        assert_eq!(host, Some("distract.example".to_string()));
        assert!(job2.is_some()); // fresh read immediately scheduled for new title

        // Tick 4 (10_900): title mutates again while job2 is in flight -> host stays held!
        let (_, host) = s.step(10_900, 100, "chrome", "00:04 - Live Stream", false, None);
        assert_eq!(host, Some("distract.example".to_string()));
    }

    #[test]
    fn sampler_preserves_host_across_f11_fullscreen_while_title_unchanged() {
        let mut s = SamplerState::new();
        let (job1, _) = s.step(10_000, 100, "firefox", "Movie Night", false, None);
        let (_, host) = s.step(
            10_100,
            100,
            "firefox",
            "Movie Night",
            false,
            Some((
                job1.unwrap(),
                ReadResult {
                    host: Some("bilibili.com".to_string()),
                    typing: false,
                },
            )),
        );
        assert_eq!(host, Some("bilibili.com".to_string()));

        // Enter F11 fullscreen: address bar hidden so UIA returns empty, even 60s later
        let (job2, host) = s.step(11_000, 100, "firefox", "Movie Night", true, None);
        assert!(job2.is_some());
        assert_eq!(host, Some("bilibili.com".to_string()));

        let (_, host) = s.step(
            70_000,
            100,
            "firefox",
            "Movie Night",
            true,
            Some((job2.unwrap(), ReadResult::empty())),
        );
        assert_eq!(host, Some("bilibili.com".to_string()));

        // Exiting fullscreen does not blink to None while scheduling an immediate re-read
        let (job3, host) = s.step(70_300, 100, "firefox", "Movie Night", false, None);
        assert!(job3.is_some());
        assert_eq!(host, Some("bilibili.com".to_string()));
    }

    #[test]
    fn sampler_discards_stale_response_after_window_switch() {
        let mut s = SamplerState::new();
        let (job1, _) = s.step(10_000, 100, "firefox", "Old Window", false, None);

        // User switches to a different browser window before job1 completes
        let (job_while_busy, host) = s.step(10_100, 200, "chrome", "New Window", false, None);
        assert_eq!(job_while_busy, None); // single-flight still waiting
        assert_eq!(host, None);

        // Old job finishes -> must be discarded and new job dispatched immediately for HWND 200
        let (job2, host) = s.step(
            10_200,
            200,
            "chrome",
            "New Window",
            false,
            Some((
                job1.unwrap(),
                ReadResult {
                    host: Some("stale.example".to_string()),
                    typing: false,
                },
            )),
        );
        assert!(job2.is_some());
        assert_eq!(host, None);
    }

    #[test]
    fn sampler_detects_worker_stall_and_recovers_on_browser_switch() {
        let mut s = SamplerState::new();
        let (job1, _) = s.step(10_000, 100, "chrome", "Frozen Browser", false, None);
        assert!(job1.is_some());
        assert!(!s.is_worker_stalled(15_999));

        // Switch to a healthy second browser while the first worker is still hung
        let (job_blocked, _) = s.step(11_000, 200, "firefox", "Healthy Browser", false, None);
        assert_eq!(job_blocked, None);

        // At 6_000ms after dispatch, stall is detected even though hwnd changed
        assert!(s.is_worker_stalled(16_000));
        s.abandon_stalled_worker(16_000, 200);
        assert!(!s.is_worker_stalled(16_000));

        // Healthy browser immediately dispatches on the respawned worker
        let (job2, _) = s.step(16_000, 200, "firefox", "Healthy Browser", false, None);
        assert!(job2.is_some());
    }

    #[test]
    fn sampler_discards_stalled_read_over_2s_and_backs_off() {
        let mut s = SamplerState::new();
        let (job1, _) = s.step(10_000, 100, "msedge", "Tab A", false, None);

        // Completes 2500ms later -> discarded AND throttled (does not immediately hammer again)
        let (job_immediate, host) = s.step(
            12_500,
            100,
            "msedge",
            "Tab A",
            false,
            Some((
                job1.unwrap(),
                ReadResult {
                    host: Some("late.example".to_string()),
                    typing: false,
                },
            )),
        );
        assert_eq!(host, None);
        assert_eq!(job_immediate, None);

        // After READ_THROTTLE_MS (600ms), dispatches next read
        let (job_after_backoff, _) = s.step(13_100, 100, "msedge", "Tab A", false, None);
        assert!(job_after_backoff.is_some());
    }

    #[test]
    #[ignore = "live UIA check against currently open browser windows"]
    fn live_uia_reads_open_browser_windows() {
        crate::win32::init_dpi_awareness();
        let _com = ComGuard::init_mta();
        let uia = create_uia().expect("failed to initialize IUIAutomation");
        let windows = crate::win32::list_visible_windows();
        let browsers: Vec<_> = windows
            .into_iter()
            .filter(|w| is_browser_process(&w.process))
            .collect();
        println!("Found {} visible browser window(s)", browsers.len());
        for w in &browsers {
            let res = read_host_uia(&uia, i64_to_hwnd(w.hwnd), &w.process);
            println!(
                "  process={} hwnd={} title={:?} -> host={:?} typing={}",
                w.process, w.hwnd, w.title, res.host, res.typing
            );
        }
        assert!(
            !browsers.is_empty(),
            "expected at least one visible browser window for live UIA test"
        );
    }
}
