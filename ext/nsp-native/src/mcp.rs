//! Native bridge for Pi's official built-in MCP configuration (`~/.pi/agent/mcp.json` and
//! `<cwd>/.pi/mcp.json`) and CLI helpers (`pi mcp list --json`, `login`, `logout`).
//!
//! Follows Pi 1.8's official `mcp.json` schema (`https://pi.dev/schemas/mcp.schema.json`),
//! including stdio + streamable-HTTP servers, project-level overrides, and exposure modes
//! (`codemode`, `deferred`, `direct`, `hidden`).

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::thread;

use nsh_core::prelude::*;
use serde_json::{Map, Value, json};

use crate::packages::{resolve_agent_dir, strip_ansi};
use crate::workspace::{enriched_child_path, expand_tilde, find_pi_binary};

const MCP_SCHEMA_URL: &str = "https://pi.dev/schemas/mcp.schema.json";

/// One configured MCP server resolved from global and/or project `mcp.json`.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct McpServerRecord {
    /// Server identifier (`[A-Za-z0-9_-]+`).
    pub name: String,
    /// Defining scope: `"global"` (`~/.pi/agent/mcp.json`) or `"project"` (`<cwd>/.pi/mcp.json`).
    pub scope: String,
    /// Path to the `mcp.json` file that defines (or overrides) this server.
    pub source_path: String,
    /// Transport type: `"stdio"` or `"http"`.
    pub transport: String,
    /// Executable command for stdio servers.
    pub command: Option<String>,
    /// Arguments passed to `command` for stdio servers.
    pub args: Vec<String>,
    /// Optional working directory for stdio servers.
    pub cwd: Option<String>,
    /// Streamable HTTP endpoint URL for remote servers.
    pub url: Option<String>,
    /// Serialized JSON object of `env` key-value pairs for editing, when non-empty.
    pub env_json: Option<String>,
    /// Serialized JSON object of HTTP `headers` key-value pairs for editing, when non-empty.
    pub headers_json: Option<String>,
    /// Whether this server is enabled (`enabled !== false`).
    pub enabled: bool,
    /// Tool exposure mode: `"codemode"`, `"deferred"`, `"direct"`, or `"hidden"`.
    pub exposure: String,
    /// Optional one-line description shown in Pi's system prompt and tool search.
    pub description: Option<String>,
    /// Whether this HTTP server authenticates via OAuth (no `Authorization` header or `auth.provider`).
    pub uses_oauth: bool,
    /// Whether a project entry is overriding only `enabled`/`exposure` of a global server.
    pub is_override: bool,
}

/// Payload used to add or update a server entry in global or project `mcp.json`.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct McpServerInput {
    /// Server identifier (`[A-Za-z0-9_-]+`).
    pub name: String,
    /// When `true`, writes to `<cwd>/.pi/mcp.json`; otherwise writes to `~/.pi/agent/mcp.json`.
    pub local: bool,
    /// Transport type: `"stdio"` or `"http"`.
    pub transport: String,
    /// Executable command for stdio servers.
    pub command: Option<String>,
    /// Arguments for stdio servers.
    pub args: Vec<String>,
    /// Optional working directory for stdio servers.
    pub cwd: Option<String>,
    /// Streamable HTTP endpoint URL for remote servers.
    pub url: Option<String>,
    /// Optional JSON object string of `env` variables (`{"KEY":"VALUE"}`).
    pub env_json: Option<String>,
    /// Optional JSON object string of HTTP `headers` (`{"Authorization":"Bearer ..."}`).
    pub headers_json: Option<String>,
    /// Whether the server is enabled.
    pub enabled: bool,
    /// Tool exposure mode: `"codemode"`, `"deferred"`, `"direct"`, or `"hidden"`.
    pub exposure: String,
    /// Optional one-line server description.
    pub description: Option<String>,
}

/// Live connection probe entry returned by `pi mcp list --json`.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct McpProbeEntry {
    /// Server name.
    pub name: String,
    /// Scope reported by Pi (`"global"` or `"project"`).
    pub scope: String,
    /// Connection state (`"connected"`, `"needs-auth"`, `"disabled"`, `"error"`, `"disconnected"`).
    pub state: String,
    /// Number of tools advertised by the connected server.
    pub tool_count: u32,
    /// Tool names advertised by the connected server.
    pub tools: Vec<String>,
    /// Connection or auth error message, when not connected.
    pub error: Option<String>,
}

/// Result of running `pi mcp list --json`.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct McpProbeResult {
    /// Whether the probe command produced a valid status report.
    pub ok: bool,
    /// Per-server connection reports.
    pub servers: Vec<McpProbeEntry>,
    /// Optional informational note (e.g. untrusted project `.pi/mcp.json`).
    pub note: Option<String>,
    /// Error summary when probing failed.
    pub error: Option<String>,
}

/// Result of an MCP config mutation or OAuth CLI command.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct McpActionResult {
    /// Whether the action succeeded.
    pub ok: bool,
    /// Human-readable status summary.
    pub message: String,
    /// Error detail when `ok` is `false`.
    pub error: Option<String>,
}

/// Native Pi MCP configuration manager (`~/.pi/agent/mcp.json`, `.pi/mcp.json`) and CLI bridge.
#[module]
pub struct Mcp;

#[module]
impl Mcp {
    /// Returns the absolute path to global (`~/.pi/agent/mcp.json`) or project (`<cwd>/.pi/mcp.json`).
    pub fn config_path(local: bool, cwd: Option<String>) -> String {
        let agent_dir = resolve_agent_dir();
        resolve_mcp_path(&agent_dir, local, cwd.as_deref())
            .to_string_lossy()
            .into_owned()
    }

    /// Reads configured MCP servers from global and (when `cwd` is given) project `mcp.json`.
    pub async fn list_servers(cwd: Option<String>) -> Vec<McpServerRecord> {
        let (tx, rx) = async_channel::bounded::<Vec<McpServerRecord>>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let list = list_servers_in(&agent_dir, cwd.as_deref());
            let _ = tx.send_blocking(list);
        });
        rx.recv().await.unwrap_or_default()
    }

    /// Adds or updates an MCP server entry in global or project `mcp.json`.
    pub async fn upsert_server(
        input: McpServerInput,
        cwd: Option<String>,
    ) -> McpActionResult {
        let (tx, rx) = async_channel::bounded::<McpActionResult>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let res = match upsert_server_in(&agent_dir, &input, cwd.as_deref()) {
                Ok(message) => McpActionResult {
                    ok: true,
                    message,
                    error: None,
                },
                Err(err) => McpActionResult {
                    ok: false,
                    message: String::new(),
                    error: Some(err),
                },
            };
            let _ = tx.send_blocking(res);
        });
        rx.recv().await.unwrap_or_else(|_| McpActionResult {
            ok: false,
            message: String::new(),
            error: Some("MCP worker terminated unexpectedly.".to_owned()),
        })
    }

    /// Enables or disables a configured MCP server in its defining `mcp.json`.
    pub async fn set_enabled(
        name: String,
        enabled: bool,
        local: bool,
        cwd: Option<String>,
    ) -> McpActionResult {
        let (tx, rx) = async_channel::bounded::<McpActionResult>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let res = match patch_server_field_in(
                &agent_dir,
                &name,
                local,
                cwd.as_deref(),
                "enabled",
                Value::Bool(enabled),
            ) {
                Ok(()) => McpActionResult {
                    ok: true,
                    message: format!(
                        "{} MCP server \"{}\".",
                        if enabled { "Enabled" } else { "Disabled" },
                        name.trim()
                    ),
                    error: None,
                },
                Err(err) => McpActionResult {
                    ok: false,
                    message: String::new(),
                    error: Some(err),
                },
            };
            let _ = tx.send_blocking(res);
        });
        rx.recv().await.unwrap_or_else(|_| McpActionResult {
            ok: false,
            message: String::new(),
            error: Some("MCP worker terminated unexpectedly.".to_owned()),
        })
    }

    /// Updates the tool `exposure` mode (`codemode`, `deferred`, `direct`, `hidden`) of a server.
    pub async fn set_exposure(
        name: String,
        exposure: String,
        local: bool,
        cwd: Option<String>,
    ) -> McpActionResult {
        let (tx, rx) = async_channel::bounded::<McpActionResult>(1);
        thread::spawn(move || {
            let normalized = match normalize_exposure(&exposure) {
                Ok(v) => v,
                Err(err) => {
                    let _ = tx.send_blocking(McpActionResult {
                        ok: false,
                        message: String::new(),
                        error: Some(err),
                    });
                    return;
                }
            };
            let agent_dir = resolve_agent_dir();
            let res = match patch_server_field_in(
                &agent_dir,
                &name,
                local,
                cwd.as_deref(),
                "exposure",
                Value::String(normalized.to_owned()),
            ) {
                Ok(()) => McpActionResult {
                    ok: true,
                    message: format!(
                        "Set \"{}\" tool exposure to {}.",
                        name.trim(),
                        normalized
                    ),
                    error: None,
                },
                Err(err) => McpActionResult {
                    ok: false,
                    message: String::new(),
                    error: Some(err),
                },
            };
            let _ = tx.send_blocking(res);
        });
        rx.recv().await.unwrap_or_else(|_| McpActionResult {
            ok: false,
            message: String::new(),
            error: Some("MCP worker terminated unexpectedly.".to_owned()),
        })
    }

    /// Removes a server entry from global or project `mcp.json`.
    pub async fn remove_server(
        name: String,
        local: bool,
        cwd: Option<String>,
    ) -> McpActionResult {
        let (tx, rx) = async_channel::bounded::<McpActionResult>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let res = match remove_server_in(&agent_dir, &name, local, cwd.as_deref()) {
                Ok(message) => McpActionResult {
                    ok: true,
                    message,
                    error: None,
                },
                Err(err) => McpActionResult {
                    ok: false,
                    message: String::new(),
                    error: Some(err),
                },
            };
            let _ = tx.send_blocking(res);
        });
        rx.recv().await.unwrap_or_else(|_| McpActionResult {
            ok: false,
            message: String::new(),
            error: Some("MCP worker terminated unexpectedly.".to_owned()),
        })
    }

    /// Imports one or more MCP servers from pasted JSON (`{"mcpServers": {...}}`,
    /// VS Code `{"servers": {...}}`, or a bare `{"name": {...}}` map).
    pub async fn import_json(
        raw_json: String,
        local: bool,
        cwd: Option<String>,
    ) -> McpActionResult {
        let (tx, rx) = async_channel::bounded::<McpActionResult>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let res = match import_json_in(&agent_dir, &raw_json, local, cwd.as_deref()) {
                Ok(message) => McpActionResult {
                    ok: true,
                    message,
                    error: None,
                },
                Err(err) => McpActionResult {
                    ok: false,
                    message: String::new(),
                    error: Some(err),
                },
            };
            let _ = tx.send_blocking(res);
        });
        rx.recv().await.unwrap_or_else(|_| McpActionResult {
            ok: false,
            message: String::new(),
            error: Some("MCP worker terminated unexpectedly.".to_owned()),
        })
    }

    /// Probes live connection states and advertised tool counts via `pi mcp list --json`.
    pub async fn probe_status(cwd: Option<String>) -> McpProbeResult {
        let (tx, rx) = async_channel::bounded::<McpProbeResult>(1);
        thread::spawn(move || {
            let res = run_probe_cli(cwd.as_deref());
            let _ = tx.send_blocking(res);
        });
        rx.recv().await.unwrap_or_else(|_| McpProbeResult {
            ok: false,
            servers: Vec::new(),
            note: None,
            error: Some("MCP status probe worker terminated unexpectedly.".to_owned()),
        })
    }

    /// Runs `pi mcp login <name> [-l]` to start OAuth sign-in in the default browser.
    pub async fn login(name: String, local: bool, cwd: Option<String>) -> McpActionResult {
        let (tx, rx) = async_channel::bounded::<McpActionResult>(1);
        thread::spawn(move || {
            let mut args = vec!["mcp".to_owned(), "login".to_owned(), name.trim().to_owned()];
            if local {
                args.push("-l".to_owned());
            }
            let res = run_mcp_cli_action(&args, cwd.as_deref());
            let _ = tx.send_blocking(res);
        });
        rx.recv().await.unwrap_or_else(|_| McpActionResult {
            ok: false,
            message: String::new(),
            error: Some("MCP login worker terminated unexpectedly.".to_owned()),
        })
    }

    /// Runs `pi mcp logout <name> [-l]` to clear stored OAuth credentials.
    pub async fn logout(name: String, local: bool, cwd: Option<String>) -> McpActionResult {
        let (tx, rx) = async_channel::bounded::<McpActionResult>(1);
        thread::spawn(move || {
            let mut args = vec!["mcp".to_owned(), "logout".to_owned(), name.trim().to_owned()];
            if local {
                args.push("-l".to_owned());
            }
            let res = run_mcp_cli_action(&args, cwd.as_deref());
            let _ = tx.send_blocking(res);
        });
        rx.recv().await.unwrap_or_else(|_| McpActionResult {
            ok: false,
            message: String::new(),
            error: Some("MCP logout worker terminated unexpectedly.".to_owned()),
        })
    }
}

fn resolve_mcp_path(agent_dir: &Path, local: bool, cwd: Option<&str>) -> PathBuf {
    if local {
        if let Some(dir) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
            return expand_tilde(dir).join(".pi").join("mcp.json");
        }
    }
    agent_dir.join("mcp.json")
}

fn normalize_server_key(name: &str) -> String {
    name.replace('-', "_")
}

fn validate_server_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("Server name cannot be empty.".to_owned());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err(
            "Server name may contain only ASCII letters, digits, '_' and '-'.".to_owned(),
        );
    }
    Ok(trimmed.to_owned())
}

fn normalize_exposure(raw: &str) -> Result<&'static str, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "" | "codemode" | "codemode-deferred" => Ok("codemode"),
        "deferred" => Ok("deferred"),
        "direct" => Ok("direct"),
        "hidden" => Ok("hidden"),
        other => Err(format!(
            "Invalid exposure \"{other}\". Expected codemode, deferred, direct, or hidden."
        )),
    }
}

fn read_mcp_root(path: &Path) -> Result<Map<String, Value>, String> {
    if !path.is_file() {
        return Ok(Map::new());
    }
    let raw = fs::read_to_string(path)
        .map_err(|e| format!("Could not read {}: {e}", path.display()))?;
    if raw.trim().is_empty() {
        return Ok(Map::new());
    }
    let val: Value = serde_json::from_str(&raw)
        .map_err(|e| format!("Invalid JSON in {}: {e}", path.display()))?;
    val.as_object()
        .cloned()
        .ok_or_else(|| format!("{} must contain a top-level JSON object.", path.display()))
}

fn write_mcp_root(path: &Path, mut root: Map<String, Value>) -> Result<(), String> {
    if !root.contains_key("$schema") {
        let mut ordered = Map::new();
        ordered.insert("$schema".to_owned(), Value::String(MCP_SCHEMA_URL.to_owned()));
        for (k, v) in root {
            ordered.insert(k, v);
        }
        root = ordered;
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Could not create {}: {e}", parent.display()))?;
    }
    let formatted = serde_json::to_string_pretty(&Value::Object(root))
        .map_err(|e| format!("Could not serialize JSON: {e}"))?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, format!("{formatted}\n"))
        .map_err(|e| format!("Could not write {}: {e}", path.display()))?;
    fs::rename(&tmp, path)
        .map_err(|e| format!("Could not save {}: {e}", path.display()))?;
    Ok(())
}

fn parse_string_map_json(raw: Option<&str>, label: &str) -> Result<Option<Map<String, Value>>, String> {
    let Some(text) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let val: Value = serde_json::from_str(text)
        .map_err(|e| format!("{label} must be valid JSON object (e.g. {{\"KEY\":\"VAL\"}}): {e}"))?;
    let Some(obj) = val.as_object() else {
        return Err(format!("{label} must be a JSON object of string key-value pairs."));
    };
    let mut out = Map::new();
    for (k, v) in obj {
        let key = k.trim();
        if key.is_empty() {
            continue;
        }
        let Some(s) = v.as_str() else {
            return Err(format!("{label} value for \"{key}\" must be a string."));
        };
        out.insert(key.to_owned(), Value::String(s.to_owned()));
    }
    if out.is_empty() {
        Ok(None)
    } else {
        Ok(Some(out))
    }
}

fn serialize_string_map(val: Option<&Value>) -> Option<String> {
    let obj = val?.as_object()?;
    if obj.is_empty() {
        return None;
    }
    serde_json::to_string(obj).ok()
}

fn is_override_entry(obj: &Map<String, Value>) -> bool {
    !obj.contains_key("command") && !obj.contains_key("url") && !obj.contains_key("type")
}

fn entry_uses_oauth(transport: &str, obj: &Map<String, Value>) -> bool {
    if transport != "http" {
        return false;
    }
    if obj
        .get("auth")
        .and_then(Value::as_object)
        .and_then(|a| a.get("provider"))
        .and_then(Value::as_str)
        .is_some()
    {
        return false;
    }
    if let Some(headers) = obj.get("headers").and_then(Value::as_object) {
        if headers
            .keys()
            .any(|k| k.eq_ignore_ascii_case("authorization"))
        {
            return false;
        }
    }
    true
}

fn parse_entry_to_record(
    name: &str,
    obj: &Map<String, Value>,
    scope: &str,
    source_path: &Path,
    is_override: bool,
) -> Option<McpServerRecord> {
    let raw_type = obj.get("type").and_then(Value::as_str).unwrap_or("");
    if raw_type.eq_ignore_ascii_case("sse") {
        return None;
    }
    let command = obj
        .get("command")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let url = obj
        .get("url")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    let transport = if url.is_some()
        || raw_type.eq_ignore_ascii_case("http")
        || raw_type.eq_ignore_ascii_case("streamable-http")
    {
        "http".to_owned()
    } else if command.is_some() || raw_type.eq_ignore_ascii_case("stdio") {
        "stdio".to_owned()
    } else {
        return None;
    };

    let args = obj
        .get("args")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    let cwd = obj
        .get("cwd")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    let enabled = obj.get("enabled").and_then(Value::as_bool).unwrap_or(true);
    let exposure = obj
        .get("exposure")
        .and_then(Value::as_str)
        .and_then(|s| normalize_exposure(s).ok())
        .unwrap_or("codemode")
        .to_owned();
    let description = obj
        .get("description")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    let uses_oauth = entry_uses_oauth(&transport, obj);

    Some(McpServerRecord {
        name: name.to_owned(),
        scope: scope.to_owned(),
        source_path: source_path.to_string_lossy().into_owned(),
        transport,
        command,
        args,
        cwd,
        url,
        env_json: serialize_string_map(obj.get("env")),
        headers_json: serialize_string_map(obj.get("headers")),
        enabled,
        exposure,
        description,
        uses_oauth,
        is_override,
    })
}

pub(crate) fn list_servers_in(agent_dir: &Path, cwd: Option<&str>) -> Vec<McpServerRecord> {
    let mut by_key: BTreeMap<String, McpServerRecord> = BTreeMap::new();

    let global_path = agent_dir.join("mcp.json");
    if let Ok(root) = read_mcp_root(&global_path) {
        if let Some(servers) = root.get("mcpServers").and_then(Value::as_object) {
            for (name, val) in servers {
                if let Some(obj) = val.as_object() {
                    if let Some(rec) = parse_entry_to_record(name, obj, "global", &global_path, false)
                    {
                        by_key.insert(normalize_server_key(name), rec);
                    }
                }
            }
        }
    }

    if let Some(dir) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
        let project_path = expand_tilde(dir).join(".pi").join("mcp.json");
        if let Ok(root) = read_mcp_root(&project_path) {
            if let Some(servers) = root.get("mcpServers").and_then(Value::as_object) {
                for (name, val) in servers {
                    let Some(obj) = val.as_object() else {
                        continue;
                    };
                    let key = normalize_server_key(name);
                    if is_override_entry(obj) {
                        if let Some(existing) = by_key.get_mut(&key) {
                            if let Some(en) = obj.get("enabled").and_then(Value::as_bool) {
                                existing.enabled = en;
                            }
                            if let Some(exp) = obj
                                .get("exposure")
                                .and_then(Value::as_str)
                                .and_then(|s| normalize_exposure(s).ok())
                            {
                                existing.exposure = exp.to_owned();
                            }
                            existing.scope = "project".to_owned();
                            existing.source_path = project_path.to_string_lossy().into_owned();
                            existing.is_override = true;
                        }
                    } else if let Some(rec) =
                        parse_entry_to_record(name, obj, "project", &project_path, false)
                    {
                        by_key.insert(key, rec);
                    }
                }
            }
        }
    }

    let mut out: Vec<McpServerRecord> = by_key.into_values().collect();
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    out
}

fn upsert_server_in(
    agent_dir: &Path,
    input: &McpServerInput,
    cwd: Option<&str>,
) -> Result<String, String> {
    if input.local && cwd.map(str::trim).filter(|s| !s.is_empty()).is_none() {
        return Err("Open a project folder first to configure project-level MCP servers.".to_owned());
    }
    let name = validate_server_name(&input.name)?;
    let exposure = normalize_exposure(&input.exposure)?;
    let transport = input.transport.trim().to_ascii_lowercase();

    let mut entry = Map::new();
    match transport.as_str() {
        "stdio" => {
            let cmd = input
                .command
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Command is required for a stdio MCP server.".to_owned())?;
            entry.insert("command".to_owned(), Value::String(cmd.to_owned()));
            let args: Vec<Value> = input
                .args
                .iter()
                .map(|a| a.trim())
                .filter(|a| !a.is_empty())
                .map(|a| Value::String(a.to_owned()))
                .collect();
            if !args.is_empty() {
                entry.insert("args".to_owned(), Value::Array(args));
            }
            if let Some(dir) = input.cwd.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                entry.insert("cwd".to_owned(), Value::String(dir.to_owned()));
            }
            if let Some(env_map) = parse_string_map_json(input.env_json.as_deref(), "Env")? {
                entry.insert("env".to_owned(), Value::Object(env_map));
            }
        }
        "http" | "streamable-http" => {
            let url = input
                .url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "URL is required for a streamable HTTP MCP server.".to_owned())?;
            if !(url.starts_with("http://") || url.starts_with("https://")) {
                return Err("Server URL must start with http:// or https://.".to_owned());
            }
            entry.insert("url".to_owned(), Value::String(url.to_owned()));
            if let Some(hdr_map) = parse_string_map_json(input.headers_json.as_deref(), "Headers")?
            {
                entry.insert("headers".to_owned(), Value::Object(hdr_map));
            }
        }
        "sse" => {
            return Err(
                "Legacy SSE transport is not supported by Pi. Use streamable HTTP (often at /mcp)."
                    .to_owned(),
            );
        }
        other => {
            return Err(format!(
                "Unsupported transport \"{other}\". Choose stdio or http."
            ));
        }
    }

    if !input.enabled {
        entry.insert("enabled".to_owned(), Value::Bool(false));
    }
    if exposure != "codemode" {
        entry.insert("exposure".to_owned(), Value::String(exposure.to_owned()));
    }
    if let Some(desc) = input
        .description
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        entry.insert("description".to_owned(), Value::String(desc.to_owned()));
    }

    let path = resolve_mcp_path(agent_dir, input.local, cwd);
    let mut root = read_mcp_root(&path)?;
    let servers = root
        .entry("mcpServers".to_owned())
        .or_insert_with(|| Value::Object(Map::new()));
    let servers_obj = servers
        .as_object_mut()
        .ok_or_else(|| format!("\"mcpServers\" in {} must be a JSON object.", path.display()))?;

    // Preserve extra fields (like oauth / toolExposure / timeout) when editing an existing server.
    let target_key = normalize_server_key(&name);
    let existing_key = servers_obj
        .keys()
        .find(|k| normalize_server_key(k) == target_key)
        .cloned();
    if let Some(old_key) = existing_key {
        if let Some(old_obj) = servers_obj.remove(&old_key).and_then(|v| v.as_object().cloned()) {
            for (k, v) in old_obj {
                if !matches!(
                    k.as_str(),
                    "command"
                        | "args"
                        | "cwd"
                        | "env"
                        | "url"
                        | "headers"
                        | "type"
                        | "enabled"
                        | "exposure"
                        | "description"
                ) {
                    entry.insert(k, v);
                }
            }
        }
    }

    servers_obj.insert(name.clone(), Value::Object(entry));
    write_mcp_root(&path, root)?;

    let scope = if input.local { "project" } else { "global" };
    Ok(format!("Saved {scope} MCP server \"{name}\"."))
}

fn patch_server_field_in(
    agent_dir: &Path,
    name: &str,
    local: bool,
    cwd: Option<&str>,
    field: &str,
    value: Value,
) -> Result<(), String> {
    let trimmed = validate_server_name(name)?;
    let path = resolve_mcp_path(agent_dir, local, cwd);
    let mut root = read_mcp_root(&path)?;
    let Some(servers_obj) = root.get_mut("mcpServers").and_then(Value::as_object_mut) else {
        return Err(format!("No MCP server named \"{trimmed}\" in {}.", path.display()));
    };
    let target_key = normalize_server_key(&trimmed);
    let actual_key = servers_obj
        .keys()
        .find(|k| normalize_server_key(k) == target_key)
        .cloned()
        .ok_or_else(|| format!("No MCP server named \"{trimmed}\" in {}.", path.display()))?;

    let entry_obj = servers_obj
        .get_mut(&actual_key)
        .and_then(Value::as_object_mut)
        .ok_or_else(|| format!("MCP server \"{actual_key}\" entry must be a JSON object."))?;

    let override_entry = is_override_entry(entry_obj);
    if !override_entry && field == "enabled" && value == Value::Bool(true) {
        entry_obj.remove("enabled");
    } else if !override_entry && field == "exposure" && value == json!("codemode") {
        entry_obj.remove("exposure");
    } else {
        entry_obj.insert(field.to_owned(), value);
    }

    write_mcp_root(&path, root)
}

fn remove_server_in(
    agent_dir: &Path,
    name: &str,
    local: bool,
    cwd: Option<&str>,
) -> Result<String, String> {
    let trimmed = validate_server_name(name)?;
    let path = resolve_mcp_path(agent_dir, local, cwd);
    let mut root = read_mcp_root(&path)?;
    let Some(servers_obj) = root.get_mut("mcpServers").and_then(Value::as_object_mut) else {
        return Err(format!("No MCP server named \"{trimmed}\" in {}.", path.display()));
    };
    let target_key = normalize_server_key(&trimmed);
    let actual_key = servers_obj
        .keys()
        .find(|k| normalize_server_key(k) == target_key)
        .cloned()
        .ok_or_else(|| format!("No MCP server named \"{trimmed}\" in {}.", path.display()))?;

    servers_obj.remove(&actual_key);
    write_mcp_root(&path, root)?;

    let scope = if local { "project" } else { "global" };
    Ok(format!("Removed {scope} MCP server \"{actual_key}\"."))
}

fn import_json_in(
    agent_dir: &Path,
    raw_json: &str,
    local: bool,
    cwd: Option<&str>,
) -> Result<String, String> {
    if local && cwd.map(str::trim).filter(|s| !s.is_empty()).is_none() {
        return Err("Open a project folder first to import into project .pi/mcp.json.".to_owned());
    }
    let parsed: Value = serde_json::from_str(raw_json.trim())
        .map_err(|e| format!("Invalid JSON: {e}"))?;
    let Some(top) = parsed.as_object() else {
        return Err("Paste a JSON object containing \"mcpServers\" or server entries.".to_owned());
    };

    let source_map = if let Some(m) = top.get("mcpServers").and_then(Value::as_object) {
        m
    } else if let Some(m) = top.get("servers").and_then(Value::as_object) {
        m
    } else {
        top
    };

    if source_map.is_empty() {
        return Err("No MCP servers found in the pasted JSON.".to_owned());
    }

    let mut validated: Vec<(String, Value)> = Vec::new();
    for (raw_name, val) in source_map {
        if raw_name == "$schema" || raw_name == "autoEnableCodemode" {
            continue;
        }
        let name = validate_server_name(raw_name)?;
        let Some(obj) = val.as_object() else {
            return Err(format!("Server \"{name}\" must be a JSON object."));
        };
        if let Some(t) = obj.get("type").and_then(Value::as_str) {
            if t.eq_ignore_ascii_case("sse") {
                return Err(format!(
                    "Server \"{name}\" uses legacy SSE transport, which Pi does not support. Use streamable HTTP."
                ));
            }
        }
        let has_cmd = obj
            .get("command")
            .and_then(Value::as_str)
            .map(str::trim)
            .is_some_and(|s| !s.is_empty());
        let has_url = obj
            .get("url")
            .and_then(Value::as_str)
            .map(str::trim)
            .is_some_and(|s| s.starts_with("http://") || s.starts_with("https://"));
        let override_only = is_override_entry(obj)
            && (obj.contains_key("enabled")
                || obj.contains_key("exposure")
                || obj.contains_key("toolExposure"));

        if !has_cmd && !has_url && !(local && override_only) {
            return Err(format!(
                "Server \"{name}\" must specify a stdio \"command\" or an HTTP/HTTPS \"url\"."
            ));
        }
        validated.push((name, val.clone()));
    }

    if validated.is_empty() {
        return Err("No valid MCP server entries found in the pasted JSON.".to_owned());
    }

    let path = resolve_mcp_path(agent_dir, local, cwd);
    let mut root = read_mcp_root(&path)?;
    let servers = root
        .entry("mcpServers".to_owned())
        .or_insert_with(|| Value::Object(Map::new()));
    let servers_obj = servers
        .as_object_mut()
        .ok_or_else(|| format!("\"mcpServers\" in {} must be a JSON object.", path.display()))?;

    let count = validated.len();
    for (name, val) in validated {
        let key = normalize_server_key(&name);
        if let Some(old_key) = servers_obj
            .keys()
            .find(|k| normalize_server_key(k) == key)
            .cloned()
        {
            if old_key != name {
                servers_obj.remove(&old_key);
            }
        }
        servers_obj.insert(name, val);
    }

    write_mcp_root(&path, root)?;
    let scope = if local { "project" } else { "global" };
    Ok(format!(
        "Imported {count} {scope} MCP {}.",
        if count == 1 { "server" } else { "servers" }
    ))
}

fn run_probe_cli(cwd: Option<&str>) -> McpProbeResult {
    let Some(binary) = find_pi_binary(None) else {
        return McpProbeResult {
            ok: false,
            servers: Vec::new(),
            note: None,
            error: Some(
                "Could not find the `pi` CLI. Install Pi from https://pi.dev/ or add it to PATH."
                    .to_owned(),
            ),
        };
    };

    let mut cmd = Command::new(&binary);
    cmd.args(["mcp", "list", "--json"])
        .env("PATH", enriched_child_path())
        .env("NO_COLOR", "1")
        .env("FORCE_COLOR", "0");
    if let Some(dir) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
        let p = expand_tilde(dir);
        if p.is_dir() {
            cmd.current_dir(p);
        }
    }

    match cmd.output() {
        Ok(output) => {
            let stdout = strip_ansi(&String::from_utf8_lossy(&output.stdout));
            let stderr = strip_ansi(&String::from_utf8_lossy(&output.stderr));
            if let Ok(parsed) = serde_json::from_str::<Value>(stdout.trim()) {
                let mut entries = Vec::new();
                if let Some(arr) = parsed.get("servers").and_then(Value::as_array) {
                    for item in arr {
                        let Some(obj) = item.as_object() else {
                            continue;
                        };
                        let name = obj
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_owned();
                        if name.is_empty() {
                            continue;
                        }
                        let scope = obj
                            .get("scope")
                            .and_then(Value::as_str)
                            .unwrap_or("global")
                            .to_owned();
                        let state = obj
                            .get("state")
                            .and_then(Value::as_str)
                            .unwrap_or("disconnected")
                            .to_owned();
                        let tools: Vec<String> = obj
                            .get("tools")
                            .and_then(Value::as_array)
                            .map(|t| {
                                t.iter()
                                    .filter_map(Value::as_str)
                                    .map(str::to_owned)
                                    .collect()
                            })
                            .unwrap_or_default();
                        let tool_count = tools.len() as u32;
                        let error = obj
                            .get("error")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned);
                        entries.push(McpProbeEntry {
                            name,
                            scope,
                            state,
                            tool_count,
                            tools,
                            error,
                        });
                    }
                }
                let note = parsed
                    .get("note")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                let errors_summary = parsed
                    .get("errors")
                    .and_then(Value::as_array)
                    .filter(|a| !a.is_empty())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|e| {
                                e.as_str()
                                    .map(str::to_owned)
                                    .or_else(|| e.get("message").and_then(Value::as_str).map(str::to_owned))
                            })
                            .collect::<Vec<_>>()
                            .join("; ")
                    })
                    .filter(|s| !s.is_empty());

                McpProbeResult {
                    ok: true,
                    servers: entries,
                    note,
                    error: errors_summary,
                }
            } else {
                let err = [stderr.trim(), stdout.trim()]
                    .into_iter()
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
                    .join("\n");
                McpProbeResult {
                    ok: false,
                    servers: Vec::new(),
                    note: None,
                    error: Some(if err.is_empty() {
                        "Failed to run `pi mcp list --json`.".to_owned()
                    } else {
                        err
                    }),
                }
            }
        }
        Err(err) => McpProbeResult {
            ok: false,
            servers: Vec::new(),
            note: None,
            error: Some(format!("Failed to execute `pi mcp list --json`: {err}")),
        },
    }
}

fn run_mcp_cli_action(args: &[String], cwd: Option<&str>) -> McpActionResult {
    let Some(binary) = find_pi_binary(None) else {
        return McpActionResult {
            ok: false,
            message: String::new(),
            error: Some(
                "Could not find the `pi` CLI. Install Pi from https://pi.dev/ or add it to PATH."
                    .to_owned(),
            ),
        };
    };

    let mut cmd = Command::new(&binary);
    cmd.args(args)
        .env("PATH", enriched_child_path())
        .env("NO_COLOR", "1")
        .env("FORCE_COLOR", "0");
    if let Some(dir) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
        let p = expand_tilde(dir);
        if p.is_dir() {
            cmd.current_dir(p);
        }
    }

    match cmd.output() {
        Ok(output) => {
            let stdout = strip_ansi(&String::from_utf8_lossy(&output.stdout));
            let stderr = strip_ansi(&String::from_utf8_lossy(&output.stderr));
            let combined = [stdout.trim(), stderr.trim()]
                .into_iter()
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join("\n");
            if output.status.success() {
                McpActionResult {
                    ok: true,
                    message: if combined.is_empty() {
                        "Completed MCP command.".to_owned()
                    } else {
                        combined
                    },
                    error: None,
                }
            } else {
                McpActionResult {
                    ok: false,
                    message: String::new(),
                    error: Some(if combined.is_empty() {
                        format!("Command exited with status {}.", output.status)
                    } else {
                        combined
                    }),
                }
            }
        }
        Err(err) => McpActionResult {
            ok: false,
            message: String::new(),
            error: Some(format!("Failed to execute `pi`: {err}")),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manages_global_and_project_mcp_servers_and_overrides() {
        let tmp = std::env::temp_dir().join(format!("nsp-mcp-test-{}", std::process::id()));
        let agent_dir = tmp.join("agent");
        let project_dir = tmp.join("project");
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&agent_dir).unwrap();
        fs::create_dir_all(&project_dir).unwrap();
        let proj_str = project_dir.to_string_lossy().into_owned();

        // Add global stdio server.
        let msg = upsert_server_in(
            &agent_dir,
            &McpServerInput {
                name: "filesystem".to_owned(),
                local: false,
                transport: "stdio".to_owned(),
                command: Some("npx".to_owned()),
                args: vec!["-y".to_owned(), "@modelcontextprotocol/server-filesystem".to_owned(), ".".to_owned()],
                cwd: None,
                url: None,
                env_json: Some(r#"{"DEBUG":"1"}"#.to_owned()),
                headers_json: None,
                enabled: true,
                exposure: "codemode".to_owned(),
                description: Some("Local filesystem tools".to_owned()),
            },
            Some(&proj_str),
        )
        .unwrap();
        assert!(msg.contains("filesystem"));

        // Add project HTTP server via import_json (also testing project override of global server).
        let imported = import_json_in(
            &agent_dir,
            r#"{
              "mcpServers": {
                "docs": {
                  "url": "https://example.com/mcp",
                  "exposure": "deferred",
                  "description": "Docs search"
                },
                "filesystem": {
                  "enabled": false
                }
              }
            }"#,
            true,
            Some(&proj_str),
        )
        .unwrap();
        assert!(imported.contains("2"));

        let list = list_servers_in(&agent_dir, Some(&proj_str));
        assert_eq!(list.len(), 2);

        let docs = list.iter().find(|s| s.name == "docs").unwrap();
        assert_eq!(docs.transport, "http");
        assert_eq!(docs.scope, "project");
        assert_eq!(docs.exposure, "deferred");
        assert!(docs.uses_oauth);
        assert!(docs.enabled);

        let fs_srv = list.iter().find(|s| s.name == "filesystem").unwrap();
        assert_eq!(fs_srv.transport, "stdio");
        assert_eq!(fs_srv.command.as_deref(), Some("npx"));
        assert!(!fs_srv.enabled);
        assert!(fs_srv.is_override);
        assert_eq!(fs_srv.scope, "project");

        // Update exposure on docs, then remove it.
        patch_server_field_in(
            &agent_dir,
            "docs",
            true,
            Some(&proj_str),
            "exposure",
            Value::String("direct".to_owned()),
        )
        .unwrap();
        let after_patch = list_servers_in(&agent_dir, Some(&proj_str));
        assert_eq!(
            after_patch.iter().find(|s| s.name == "docs").unwrap().exposure,
            "direct"
        );

        remove_server_in(&agent_dir, "docs", true, Some(&proj_str)).unwrap();
        let after_rm = list_servers_in(&agent_dir, Some(&proj_str));
        assert_eq!(after_rm.len(), 1);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn rejects_invalid_names_and_legacy_sse() {
        let tmp = std::env::temp_dir().join(format!("nsp-mcp-err-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        assert!(validate_server_name("bad name!").is_err());
        assert!(
            import_json_in(
                &tmp,
                r#"{"mcpServers":{"old":{"type":"sse","url":"https://example.com/sse"}}}"#,
                false,
                None
            )
            .is_err()
        );

        let _ = fs::remove_dir_all(&tmp);
    }
}
