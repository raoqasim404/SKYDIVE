use serde::{Deserialize, Serialize};
use std::fs::{create_dir_all, OpenOptions};
use std::io::Write;
use std::path::Path;
use std::sync::Mutex;
use tauri::{AppHandle, Manager};

static TRACE_WRITE_LOCK: Mutex<()> = Mutex::new(());
const MAX_EVENTS_PER_BATCH: usize = 512;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LocalTraceEvent {
    pub command_id: String,
    pub stage: String,
    /// Monotonic milliseconds since the command's speech-end boundary.
    pub ms: u64,
    /// Elapsed time spent in this stage, where the stage has a measurable span.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    pub tool: Option<String>,
    pub outcome: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub element_count: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nodes_visited: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
}

fn safe_token(value: &str, max_len: usize) -> bool {
    !value.is_empty()
        && value.len() <= max_len
        && value
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
}

fn validate_event(event: &LocalTraceEvent) -> Result<(), String> {
    if event.command_id.len() != 36
        || !event
            .command_id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() || b == b'-')
    {
        return Err("Trace command_id must be a UUID".into());
    }
    const STAGES: &[&str] = &[
        "speech_end",
        "tool_call_received",
        "safety_done",
        "ui_inspect",
        "action",
        "verification",
        "reply_audio_start",
    ];
    if !STAGES.contains(&event.stage.as_str()) {
        return Err("Unsupported trace stage".into());
    }
    if !safe_token(&event.outcome, 32) {
        return Err("Trace outcome must be a short token".into());
    }
    if event
        .tool
        .as_deref()
        .is_some_and(|tool| !safe_token(tool, 64))
    {
        return Err("Trace tool must be a short identifier".into());
    }
    Ok(())
}

pub fn append_events(path: &Path, events: &[LocalTraceEvent]) -> Result<(), String> {
    if events.is_empty() {
        return Ok(());
    }
    if events.len() > MAX_EVENTS_PER_BATCH {
        return Err("Trace batch exceeds event limit".into());
    }
    for event in events {
        validate_event(event)?;
    }
    let _guard = TRACE_WRITE_LOCK
        .lock()
        .map_err(|_| "Trace writer lock poisoned".to_string())?;
    if let Some(parent) = path.parent() {
        create_dir_all(parent).map_err(|e| format!("Could not create trace directory: {e}"))?;
    }
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|e| format!("Could not open local trace: {e}"))?;
    for event in events {
        serde_json::to_writer(&mut file, event).map_err(|e| format!("Could not encode trace: {e}"))?;
        file.write_all(b"\n")
            .map_err(|e| format!("Could not append local trace: {e}"))?;
    }
    file.flush()
        .map_err(|e| format!("Could not flush local trace: {e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn append_local_trace(
    app: AppHandle,
    events: Vec<LocalTraceEvent>,
) -> Result<(), String> {
    if events.is_empty() {
        return Ok(());
    }
    if events.len() > MAX_EVENTS_PER_BATCH {
        return Err("Trace batch exceeds event limit".into());
    }
    for event in &events {
        validate_event(event)?;
    }
    let path = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("Could not resolve local app-data directory: {e}"))?
        .join("trace.jsonl");
    tokio::task::spawn_blocking(move || append_events(&path, &events))
        .await
        .map_err(|e| format!("Trace writer task failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event() -> LocalTraceEvent {
        LocalTraceEvent {
            command_id: "123e4567-e89b-12d3-a456-426614174000".into(),
            stage: "action".into(),
            ms: 245,
            duration_ms: Some(11),
            tool: Some("click_element".into()),
            outcome: "success".into(),
            element_count: None,
            nodes_visited: None,
            truncated: None,
        }
    }

    #[test]
    fn trace_schema_rejects_transcript_and_screenshot_fields() {
        let raw = r#"{"command_id":"123e4567-e89b-12d3-a456-426614174000","stage":"action","ms":0,"tool":"click","outcome":"success","transcript":"private","screenshot":"base64"}"#;
        assert!(serde_json::from_str::<LocalTraceEvent>(raw).is_err());
    }

    #[test]
    fn trace_writer_appends_one_json_object_per_line() {
        let path = std::env::temp_dir().join(format!("skydive-trace-{}.jsonl", std::process::id()));
        let _ = std::fs::remove_file(&path);
        append_events(&path, &[event(), event()]).expect("append should succeed");
        let text = std::fs::read_to_string(&path).expect("trace should be readable");
        assert_eq!(text.lines().count(), 2);
        for line in text.lines() {
            let parsed: LocalTraceEvent = serde_json::from_str(line).expect("valid JSON event");
            assert_eq!(parsed.tool.as_deref(), Some("click_element"));
        }
        let _ = std::fs::remove_file(path);
    }
}
