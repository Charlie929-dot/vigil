use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct WindowRect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ForegroundEvent {
    #[serde(rename = "type")]
    pub event_type: &'static str,
    pub hwnd: i64,
    pub pid: u32,
    pub process: String,
    pub title: String,
    pub rect: WindowRect,
    pub host: Option<String>,
    pub minimized: bool,
}

impl ForegroundEvent {
    pub fn unknown() -> Self {
        Self {
            event_type: "foreground",
            hwnd: 0,
            pid: 0,
            process: "unknown".to_string(),
            title: String::new(),
            rect: WindowRect {
                x: 0,
                y: 0,
                width: 0,
                height: 0,
            },
            host: None,
            minimized: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct VisibleWindow {
    pub hwnd: i64,
    pub pid: u32,
    pub process: String,
    pub title: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct WindowsListEvent {
    #[serde(rename = "type")]
    pub event_type: &'static str,
    pub windows: Vec<VisibleWindow>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
pub enum StdinCommand {
    Minimize { hwnd: i64 },
    Focus { hwnd: i64 },
    ListWindows,
    SetMasks { hwnds: Vec<i64> },
}

pub fn parse_stdin_command(line: &str) -> Option<StdinCommand> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }
    serde_json::from_str::<StdinCommand>(trimmed).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn foreground_event_serializes_exact_protocol_shape() {
        let evt = ForegroundEvent {
            event_type: "foreground",
            hwnd: 123,
            pid: 456,
            process: "firefox".to_string(),
            title: "Example — Mozilla Firefox".to_string(),
            rect: WindowRect {
                x: 0,
                y: 0,
                width: 1920,
                height: 1080,
            },
            host: Some("example.com".to_string()),
            minimized: false,
        };
        let json = serde_json::to_string(&evt).unwrap();
        assert_eq!(
            json,
            r#"{"type":"foreground","hwnd":123,"pid":456,"process":"firefox","title":"Example — Mozilla Firefox","rect":{"x":0,"y":0,"width":1920,"height":1080},"host":"example.com","minimized":false}"#
        );
    }

    #[test]
    fn foreground_event_serializes_null_host_explicitly() {
        let evt = ForegroundEvent::unknown();
        let json = serde_json::to_string(&evt).unwrap();
        assert_eq!(
            json,
            r#"{"type":"foreground","hwnd":0,"pid":0,"process":"unknown","title":"","rect":{"x":0,"y":0,"width":0,"height":0},"host":null,"minimized":false}"#
        );
    }

    #[test]
    fn windows_list_serializes_exact_protocol_shape() {
        let evt = WindowsListEvent {
            event_type: "windows",
            windows: vec![VisibleWindow {
                hwnd: 123,
                pid: 456,
                process: "code".to_string(),
                title: "main.rs - Visual Studio Code".to_string(),
            }],
        };
        let json = serde_json::to_string(&evt).unwrap();
        assert_eq!(
            json,
            r#"{"type":"windows","windows":[{"hwnd":123,"pid":456,"process":"code","title":"main.rs - Visual Studio Code"}]}"#
        );
    }

    #[test]
    fn parses_all_stdin_commands_and_ignores_invalid() {
        assert_eq!(
            parse_stdin_command(r#"{"cmd":"minimize","hwnd":12345}"#),
            Some(StdinCommand::Minimize { hwnd: 12345 })
        );
        assert_eq!(
            parse_stdin_command(r#"{"cmd":"focus","hwnd":67890}"#),
            Some(StdinCommand::Focus { hwnd: 67890 })
        );
        assert_eq!(
            parse_stdin_command(r#"{"cmd":"list_windows"}"#),
            Some(StdinCommand::ListWindows)
        );
        assert_eq!(
            parse_stdin_command(r#"{"cmd":"set_masks","hwnds":[11,22]}"#),
            Some(StdinCommand::SetMasks { hwnds: vec![11, 22] })
        );
        assert_eq!(
            parse_stdin_command(r#"{"cmd":"set_masks","hwnds":[]}"#),
            Some(StdinCommand::SetMasks { hwnds: vec![] })
        );
        assert_eq!(parse_stdin_command(r#"{"cmd":"set_masks"}"#), None);
        assert_eq!(parse_stdin_command(""), None);
        assert_eq!(parse_stdin_command("not json"), None);
        assert_eq!(parse_stdin_command(r#"{"cmd":"unknown"}"#), None);
        assert_eq!(parse_stdin_command(r#"{"cmd":"minimize"}"#), None);
    }
}
