//! Strict JSONL framing and command serialization for `pi --mode rpc`.

use serde_json::{Map, Value};

/// Builds a single-line JSONL command record containing `"id"`, `"type"`,
/// and any fields from an optional JSON object `payload_json`.
pub fn build_command_json(
    id: &str,
    cmd_type: &str,
    payload_json: Option<&str>,
) -> Result<String, String> {
    let mut obj = match payload_json {
        Some(raw) if !raw.trim().is_empty() => match serde_json::from_str::<Value>(raw) {
            Ok(Value::Object(map)) => map,
            Ok(_) => return Err("RPC command payload must be a JSON object".to_owned()),
            Err(err) => return Err(format!("Invalid RPC payload JSON: {err}")),
        },
        _ => Map::new(),
    };

    if !id.is_empty() {
        obj.insert("id".to_owned(), Value::String(id.to_owned()));
    }
    obj.insert("type".to_owned(), Value::String(cmd_type.to_owned()));

    serde_json::to_string(&Value::Object(obj))
        .map_err(|err| format!("Failed to serialize RPC command: {err}"))
}

/// Strips a single trailing LF (`\n`) and optional preceding CR (`\r`) from a raw
/// JSONL record buffer without splitting on Unicode line/paragraph separators.
pub fn normalize_jsonl_line(raw: &[u8]) -> Option<String> {
    let mut slice = raw;
    if slice.ends_with(b"\n") {
        slice = &slice[..slice.len() - 1];
    }
    if slice.ends_with(b"\r") {
        slice = &slice[..slice.len() - 1];
    }
    if slice.is_empty() {
        return None;
    }
    Some(String::from_utf8_lossy(slice).into_owned())
}

/// Validates that a single JSONL line is well-formed JSON and does not contain
/// unescaped raw line feeds.
pub fn sanitize_raw_jsonl(line: &str) -> Result<String, String> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return Err("RPC command cannot be empty".to_owned());
    }
    let val: Value =
        serde_json::from_str(trimmed).map_err(|err| format!("Malformed RPC JSON: {err}"))?;
    serde_json::to_string(&val).map_err(|err| format!("Failed to serialize RPC JSON: {err}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_command_with_payload_and_id() {
        let out = build_command_json(
            "req-1",
            "prompt",
            Some(r#"{"message":"Hello\nworld","streamingBehavior":"steer"}"#),
        )
        .expect("should build command");
        assert!(!out.contains('\n'));
        let parsed: Value = serde_json::from_str(&out).expect("valid json");
        assert_eq!(parsed["id"], "req-1");
        assert_eq!(parsed["type"], "prompt");
        assert_eq!(parsed["message"], "Hello\nworld");
        assert_eq!(parsed["streamingBehavior"], "steer");
    }

    #[test]
    fn preserves_unicode_separators_inside_json_strings() {
        let input = "{\"type\":\"message_update\",\"delta\":\"a\u{2028}b\u{2029}c\"}\r\n";
        let line = normalize_jsonl_line(input.as_bytes()).expect("non-empty line");
        let parsed: Value = serde_json::from_str(&line).expect("valid json");
        assert_eq!(parsed["delta"], "a\u{2028}b\u{2029}c");
    }

    #[test]
    fn ignores_empty_lines() {
        assert_eq!(normalize_jsonl_line(b"\n"), None);
        assert_eq!(normalize_jsonl_line(b"\r\n"), None);
        assert_eq!(normalize_jsonl_line(b""), None);
    }

    #[test]
    fn rejects_non_object_payload() {
        let err = build_command_json("req-2", "prompt", Some("[1,2,3]")).unwrap_err();
        assert!(err.contains("JSON object"));
    }
}
