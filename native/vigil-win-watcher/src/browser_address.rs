use std::sync::mpsc::{self, Receiver, SyncSender};
use std::thread;
use std::time::Instant;

use url::{Host, Url};
use windows::core::VARIANT;
use windows::Win32::Foundation::{HWND, S_FALSE, S_OK};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationValuePattern,
    TreeScope_Descendants, UIA_AutomationIdPropertyId, UIA_ComboBoxControlTypeId,
    UIA_ControlTypePropertyId, UIA_DocumentControlTypeId, UIA_EditControlTypeId,
    UIA_ValuePatternId,
};

use crate::win32::{hwnd_to_i64, i64_to_hwnd};

const BROWSERS: &[&str] = &[
    "firefox", "chrome", "msedge", "brave", "arc", "opera", "vivaldi", "chromium", "safari",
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
const HOST_HOLD_MS: u64 = 6000;
const MAX_CHROME_ANCESTOR_DEPTH: usize = 128;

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
            || raw.chars().any(char::is_whitespace)
            || raw.starts_with('/')
        {
            return None;
        }
        format!("https://{raw}")
    };

    let parsed = Url::parse(&normalized).ok()?;
    let host_obj = parsed.host()?;

    // Reject single-integer WHATWG IPv4 shorthands like "12345" -> "0.0.48.57"
    // that did not actually contain a dotted address in the raw input.
    if let Host::Ipv4(_) = host_obj {
        let authority = normalized
            .split_once("://")
            .map(|(_, rest)| rest)
            .unwrap_or(&normalized)
            .split(['/', '?', '#'])
            .next()
            .unwrap_or("");
        let host_part = authority.rsplit('@').next().unwrap_or(authority);
        let host_no_port = host_part.split(':').next().unwrap_or(host_part);
        if !host_no_port.contains('.') {
            return None;
        }
    }

    let host = parsed
        .host_str()?
        .trim_end_matches('.')
        .to_ascii_lowercase();

    if host.is_empty() {
        return None;
    }

    if host.contains('.') || host == "localhost" {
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
    unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER) }.ok()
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

fn read_host_uia(automation: &IUIAutomation, hwnd: HWND, process: &str) -> ReadResult {
    let Ok(root) = (unsafe { automation.ElementFromHandle(hwnd) }) else {
        return ReadResult::empty();
    };
    let Ok(root_rect) = (unsafe { root.CurrentBoundingRectangle() }) else {
        return ReadResult::empty();
    };
    let top = root_rect.top;

    if process.eq_ignore_ascii_case("firefox") {
        // Native Firefox UIA exposes a ComboBox. IsOffscreen can be true even
        // with an intact toolbar, so validate its ancestry and geometry instead.
        if let Ok(cond) = unsafe {
            automation.CreatePropertyCondition(
                UIA_AutomationIdPropertyId,
                &VARIANT::from("urlbar-input"),
            )
        } {
            if let Ok(bar) = unsafe { root.FindFirst(TreeScope_Descendants, &cond) } {
                if in_browser_chrome(automation, &bar, &root) {
                    if unsafe { bar.CurrentHasKeyboardFocus() }
                        .map(|b| b.as_bool())
                        .unwrap_or(false)
                    {
                        return ReadResult {
                            host: None,
                            typing: true,
                        };
                    }
                    if let Ok(rect) = unsafe { bar.CurrentBoundingRectangle() } {
                        let width = rect.right - rect.left;
                        let height = rect.bottom - rect.top;
                        if width < 80
                            || height < 8
                            || rect.top < top - 10
                            || rect.top - top > 240
                        {
                            return ReadResult::empty();
                        }
                    } else {
                        return ReadResult::empty();
                    }
                    if let Some(host) = try_read_value_pattern(&bar) {
                        return ReadResult {
                            host,
                            typing: false,
                        };
                    }
                }
            }
        }
    }

    let Ok(edit_cond) = (unsafe {
        automation.CreatePropertyCondition(
            UIA_ControlTypePropertyId,
            &VARIANT::from(UIA_EditControlTypeId.0),
        )
    }) else {
        return ReadResult::empty();
    };
    let Ok(combo_cond) = (unsafe {
        automation.CreatePropertyCondition(
            UIA_ControlTypePropertyId,
            &VARIANT::from(UIA_ComboBoxControlTypeId.0),
        )
    }) else {
        return ReadResult::empty();
    };
    let Ok(or_cond) = (unsafe { automation.CreateOrCondition(&edit_cond, &combo_cond) }) else {
        return ReadResult::empty();
    };
    let Ok(fields) = (unsafe { root.FindAll(TreeScope_Descendants, &or_cond) }) else {
        return ReadResult::empty();
    };
    let Ok(count) = (unsafe { fields.Length() }) else {
        return ReadResult::empty();
    };

    for i in 0..count {
        let Ok(field) = (unsafe { fields.GetElement(i) }) else {
            continue;
        };
        let is_offscreen = unsafe { field.CurrentIsOffscreen() }
            .map(|b| b.as_bool())
            .unwrap_or(true);
        if is_offscreen {
            continue;
        }
        let Ok(bounds) = (unsafe { field.CurrentBoundingRectangle() }) else {
            continue;
        };
        let width = bounds.right - bounds.left;
        let height = bounds.bottom - bounds.top;
        if width < 80 || height < 8 || bounds.top < top - 10 || bounds.top - top > 240 {
            continue;
        }

        let auto_id = unsafe { field.CurrentAutomationId() }
            .map(|b| b.to_string())
            .unwrap_or_default();
        let class_name = unsafe { field.CurrentClassName() }
            .map(|b| b.to_string())
            .unwrap_or_default();
        let name = unsafe { field.CurrentName() }
            .map(|b| b.to_string())
            .unwrap_or_default();
        let label = format!("{auto_id} {class_name} {name}").to_lowercase();

        if !ADDRESS_KEYWORDS.iter().any(|kw| label.contains(kw)) {
            continue;
        }

        // An input inside the page is never a source of browser identity.
        if !in_browser_chrome(automation, &field, &root) {
            continue;
        }

        if unsafe { field.CurrentHasKeyboardFocus() }
            .map(|b| b.as_bool())
            .unwrap_or(false)
        {
            return ReadResult {
                host: None,
                typing: true,
            };
        }

        if let Some(host) = try_read_value_pattern(&field) {
            return ReadResult {
                host,
                typing: false,
            };
        }
    }

    ReadResult::empty()
}

/// Pure state machine for browser host sampling, anti-flicker holding,
/// focus-clear typing protection, and single-flight request throttling.
#[derive(Debug)]
struct SamplerState {
    in_flight: bool,
    current_job_id: u64,
    started_ms: u64,
    key: (i64, String),
    last_host: Option<String>,
    last_read_ms: u64,
    last_valid_at_ms: u64,
}

impl SamplerState {
    fn new() -> Self {
        Self {
            in_flight: false,
            current_job_id: 0,
            started_ms: 0,
            key: (0, String::new()),
            last_host: None,
            last_read_ms: 0,
            last_valid_at_ms: 0,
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
        completed: Option<(u64, ReadResult)>,
    ) -> (Option<u64>, Option<String>) {
        let browser = is_browser_process(process);
        if self.key.0 != hwnd || self.key.1 != title || !browser {
            self.last_host = None;
            self.last_read_ms = 0;
            self.last_valid_at_ms = 0;
            self.key = (hwnd, title.to_string());
            self.started_ms = 0;
            self.current_job_id = self.current_job_id.wrapping_add(1);
        }

        if let Some((job_id, res)) = completed {
            self.in_flight = false;
            if browser
                && job_id == self.current_job_id
                && self.started_ms > 0
                && now_ms.saturating_sub(self.started_ms) < STALL_DISCARD_MS
            {
                if let Some(host) = res.host {
                    self.last_host = Some(host);
                    self.last_valid_at_ms = now_ms;
                } else if res.typing || now_ms.saturating_sub(self.last_valid_at_ms) >= HOST_HOLD_MS
                {
                    // Clear immediately while the user types in the address bar;
                    // otherwise hold a recent valid host across transient UIA misses
                    // while the tab title is unchanged to prevent 1-tick shield blinks.
                    self.last_host = None;
                }
                self.last_read_ms = self.started_ms;
            }
        }

        if !browser {
            return (None, None);
        }

        let mut dispatch_job = None;
        if !self.in_flight && now_ms.saturating_sub(self.last_read_ms) >= READ_THROTTLE_MS {
            self.current_job_id = self.current_job_id.wrapping_add(1);
            self.started_ms = now_ms;
            self.in_flight = true;
            dispatch_job = Some(self.current_job_id);
        }

        let host = if self.last_host.is_some()
            && now_ms.saturating_sub(self.last_valid_at_ms) < HOST_HOLD_MS
        {
            self.last_host.clone()
        } else {
            None
        };

        (dispatch_job, host)
    }
}

pub struct BrowserAddressSampler {
    origin: Instant,
    state: SamplerState,
    req_tx: SyncSender<ReadRequest>,
    res_rx: Receiver<ReadResponse>,
}

impl BrowserAddressSampler {
    pub fn new() -> Self {
        let (req_tx, req_rx) = mpsc::sync_channel::<ReadRequest>(1);
        let (res_tx, res_rx) = mpsc::channel::<ReadResponse>();

        thread::Builder::new()
            .name("uia-browser-address".to_string())
            .spawn(move || {
                let _com = ComGuard::init_mta();
                let mut automation = create_uia();

                while let Ok(req) = req_rx.recv() {
                    if automation.is_none() {
                        automation = create_uia();
                    }
                    let result = if let Some(ref uia) = automation {
                        read_host_uia(uia, i64_to_hwnd(req.hwnd), &req.process)
                    } else {
                        ReadResult::empty()
                    };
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
            .expect("failed to spawn UIA worker thread");

        Self {
            origin: Instant::now(),
            state: SamplerState::new(),
            req_tx,
            res_rx,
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

        // Drain any completed response (single-flight means at most 1).
        let mut completed = None;
        while let Ok(resp) = self.res_rx.try_recv() {
            completed = Some((resp.job_id, resp.result));
        }

        let (dispatch_job, host) = self.state.step(now_ms, raw_hwnd, process, title, completed);

        if let Some(job_id) = dispatch_job {
            let req = ReadRequest {
                job_id,
                hwnd: raw_hwnd,
                process: process.to_string(),
            };
            if self.req_tx.try_send(req).is_err() {
                self.state.in_flight = false;
            }
        }

        host
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn parse_host_handles_bare_domains_localhost_and_ipv4() {
        assert_eq!(
            parse_host("  github.com/openai/codex  "),
            Some("github.com".to_string())
        );
        assert_eq!(parse_host("localhost:3000/api"), Some("localhost".to_string()));
        assert_eq!(parse_host("LOCALHOST"), Some("localhost".to_string()));
        assert_eq!(parse_host("127.0.0.1:8080/health"), Some("127.0.0.1".to_string()));
        assert_eq!(parse_host("192.168.1.1"), Some("192.168.1.1".to_string()));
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
        assert_eq!(parse_host("edge://newtab"), None);
        assert_eq!(parse_host("file:///C:/Users/test.html"), None);
        assert_eq!(parse_host("about:blank"), None);
        assert_eq!(parse_host("how to cook pasta"), None);
        assert_eq!(parse_host("/relative/path"), None);
        assert_eq!(parse_host("intranet"), None);
        assert_eq!(parse_host("12345"), None);
        assert_eq!(parse_host("https://"), None);
        assert_eq!(parse_host("..."), None);
    }

    #[test]
    fn sampler_holds_valid_host_across_transient_miss_up_to_6s() {
        let mut s = SamplerState::new();

        // Tick 1: dispatches initial UIA read
        let (job1, host) = s.step(10_000, 100, "firefox", "Tab A", None);
        assert!(job1.is_some());
        assert_eq!(host, None);

        // Tick 2: read completes with valid host
        let (job2, host) = s.step(
            10_100,
            100,
            "firefox",
            "Tab A",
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
        let (job3, host) = s.step(10_700, 100, "firefox", "Tab A", None);
        assert!(job3.is_some());
        assert_eq!(host, Some("example.com".to_string()));

        let (_, host) = s.step(
            10_800,
            100,
            "firefox",
            "Tab A",
            Some((job3.unwrap(), ReadResult::empty())),
        );
        // Still within 6s hold window -> kept!
        assert_eq!(host, Some("example.com".to_string()));

        // After 6s expires -> cleared
        let (_, host) = s.step(16_200, 100, "firefox", "Tab A", None);
        assert_eq!(host, None);
    }

    #[test]
    fn sampler_clears_host_immediately_when_typing() {
        let mut s = SamplerState::new();
        let (job1, _) = s.step(10_000, 100, "chrome", "Tab A", None);
        let (_, host) = s.step(
            10_100,
            100,
            "chrome",
            "Tab A",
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
        let (job2, _) = s.step(10_700, 100, "chrome", "Tab A", None);
        let (_, host) = s.step(
            10_800,
            100,
            "chrome",
            "Tab A",
            Some((
                job2.unwrap(),
                ReadResult {
                    host: None,
                    typing: true,
                },
            )),
        );
        assert_eq!(host, None);
    }

    #[test]
    fn sampler_discards_stale_response_after_tab_or_window_switch() {
        let mut s = SamplerState::new();
        let (job1, _) = s.step(10_000, 100, "firefox", "Old Tab", None);

        // User switches tab before job1 completes
        let (job_while_busy, host) = s.step(10_100, 100, "firefox", "New Tab", None);
        assert_eq!(job_while_busy, None); // single-flight still waiting
        assert_eq!(host, None);

        // Old job finishes -> must be discarded and new job dispatched immediately
        let (job2, host) = s.step(
            10_200,
            100,
            "firefox",
            "New Tab",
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
    fn sampler_discards_stalled_read_over_2s() {
        let mut s = SamplerState::new();
        let (job1, _) = s.step(10_000, 100, "msedge", "Tab A", None);

        // Completes 2500ms later -> discarded
        let (_, host) = s.step(
            12_500,
            100,
            "msedge",
            "Tab A",
            Some((
                job1.unwrap(),
                ReadResult {
                    host: Some("late.example".to_string()),
                    typing: false,
                },
            )),
        );
        assert_eq!(host, None);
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
