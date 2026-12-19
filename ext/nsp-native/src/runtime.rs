//! Pi CLI runtime inspection, version & update management, one-click in-app installation,
//! and foundational `~/.pi/agent/settings.json` preferences.

use std::env;
use std::fs;
use std::path::Path;
use std::process::{Command, Stdio};
use std::thread;

use nsh_core::prelude::*;
use serde_json::{Map, Value, json};

use crate::packages::{resolve_agent_dir, strip_ansi};
use crate::workspace::{enriched_child_path, find_pi_binary};

const PI_RELEASES_LATEST_URL: &str = "https://pi.dev/api/installer/releases/latest";
const PI_INSTALL_SH_URL: &str = "https://pi.dev/install.sh";
const PI_INSTALL_PS1_URL: &str = "https://pi.dev/install.ps1";
const PI_NPM_PACKAGE: &str = "@earendil-works/pi-coding-agent";

/// Snapshot of the local Pi CLI runtime environment and config file paths.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct PiRuntimeStatus {
    /// Whether a runnable `pi` CLI binary was located.
    pub installed: bool,
    /// Resolved executable path when installed.
    pub binary_path: Option<String>,
    /// Reported semantic version (e.g. `"1.8.0"`), when installed.
    pub version: Option<String>,
    /// Installation mode: `"managed"`, `"npm"`, `"custom"`, or `"missing"`.
    pub install_kind: String,
    /// Detected Node.js version string (e.g. `"v22.21.0"`), when available.
    pub node_version: Option<String>,
    /// Whether `curl` is available on the system PATH.
    pub has_curl: bool,
    /// Whether `npm` is available on the system PATH.
    pub has_npm: bool,
    /// Resolved Pi agent configuration directory (`~/.pi/agent` or `PI_CODING_AGENT_DIR`).
    pub agent_dir: String,
    /// Path to `~/.pi/agent/auth.json`.
    pub auth_path: String,
    /// Path to `~/.pi/agent/models.json`.
    pub models_path: String,
    /// Path to `~/.pi/agent/settings.json`.
    pub settings_path: String,
}

/// Result of checking Pi's latest official release against the installed version.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct PiVersionCheckResult {
    /// Whether the remote release query succeeded.
    pub ok: bool,
    /// Installed local Pi version, if detected.
    pub current_version: Option<String>,
    /// Latest available official Pi version, if fetched.
    pub latest_version: Option<String>,
    /// ISO-8601 publish timestamp of the latest release, when available.
    pub published_at: Option<String>,
    /// Whether `latest_version` is strictly newer than `current_version`.
    pub update_available: bool,
    /// Error summary when the check failed.
    pub error: Option<String>,
}

/// Result of installing Pi, updating Pi, or persisting core runtime settings.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct RuntimeActionResult {
    /// Whether the operation succeeded.
    pub ok: bool,
    /// Detected Pi version after the operation, when installed.
    pub version: Option<String>,
    /// Resolved Pi binary path after the operation, when installed.
    pub binary_path: Option<String>,
    /// Cleaned stdout/stderr diagnostic output.
    pub output: String,
    /// Error summary when `ok` is `false`.
    pub error: Option<String>,
}

/// Foundational Pi runtime preferences stored in `~/.pi/agent/settings.json`.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct PiCoreSettings {
    /// Startup default provider ID (`defaultProvider`), if set.
    pub default_provider: Option<String>,
    /// Startup default model ID (`defaultModel`), if set.
    pub default_model: Option<String>,
    /// Startup default thinking level (`off` | `minimal` | `low` | `medium` | `high` | `xhigh` | `max`).
    pub default_thinking_level: String,
    /// Whether automatic context compaction (`compaction.enabled`) is active.
    pub compaction_enabled: bool,
    /// Optional HTTP/HTTPS proxy URL (`httpProxy`) used by Pi network clients.
    pub http_proxy: Option<String>,
    /// Whether Pi hides thinking blocks by default (`hideThinkingBlock`).
    pub hide_thinking_block: bool,
    /// Path to the active `settings.json` file.
    pub settings_path: String,
}

/// Input payload for updating foundational Pi preferences in `~/.pi/agent/settings.json`.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct PiCoreSettingsInput {
    /// Startup default provider ID, or empty/`null` to clear (automatic).
    pub default_provider: Option<String>,
    /// Startup default model ID, or empty/`null` to clear (automatic).
    pub default_model: Option<String>,
    /// Startup default thinking level (`off` .. `max`).
    pub default_thinking_level: String,
    /// Whether automatic context compaction is enabled.
    pub compaction_enabled: bool,
    /// Optional HTTP/HTTPS proxy URL, or empty/`null` to clear.
    pub http_proxy: Option<String>,
    /// Whether thinking blocks are hidden by default.
    pub hide_thinking_block: bool,
}

/// Native Pi CLI runtime manager: detection, version checks, one-click install/update, and core settings.
#[module]
pub struct Runtime;

#[module]
impl Runtime {
    /// Inspects the local Pi CLI binary, version, install mode, preflight tools, and config paths.
    pub async fn inspect(custom_bin: Option<String>) -> PiRuntimeStatus {
        let (tx, rx) = async_channel::bounded::<PiRuntimeStatus>(1);
        thread::spawn(move || {
            let status = inspect_inner(custom_bin.as_deref());
            let _ = tx.send_blocking(status);
        });
        rx.recv().await.unwrap_or_else(|_| {
            let agent_dir = resolve_agent_dir();
            PiRuntimeStatus {
                installed: false,
                binary_path: None,
                version: None,
                install_kind: "missing".to_owned(),
                node_version: None,
                has_curl: false,
                has_npm: false,
                auth_path: agent_dir.join("auth.json").to_string_lossy().into_owned(),
                models_path: agent_dir.join("models.json").to_string_lossy().into_owned(),
                settings_path: agent_dir.join("settings.json").to_string_lossy().into_owned(),
                agent_dir: agent_dir.to_string_lossy().into_owned(),
            }
        })
    }

    /// Queries Pi's official release metadata to determine whether an update is available.
    pub async fn check_latest_version(custom_bin: Option<String>) -> PiVersionCheckResult {
        let (tx, rx) = async_channel::bounded::<PiVersionCheckResult>(1);
        thread::spawn(move || {
            let res = check_latest_version_inner(custom_bin.as_deref());
            let _ = tx.send_blocking(res);
        });
        rx.recv().await.unwrap_or_else(|_| PiVersionCheckResult {
            ok: false,
            current_version: None,
            latest_version: None,
            published_at: None,
            update_available: false,
            error: Some("Version check worker terminated unexpectedly.".to_owned()),
        })
    }

    /// Installs the Pi CLI in-app using the official installer (`"official"`) or npm (`"npm"`).
    pub async fn install_pi(method: String) -> RuntimeActionResult {
        let (tx, rx) = async_channel::bounded::<RuntimeActionResult>(1);
        thread::spawn(move || {
            let res = install_pi_inner(&method);
            let _ = tx.send_blocking(res);
        });
        rx.recv().await.unwrap_or_else(|_| RuntimeActionResult {
            ok: false,
            version: None,
            binary_path: None,
            output: String::new(),
            error: Some("Pi installer worker terminated unexpectedly.".to_owned()),
        })
    }

    /// Updates Pi (`"self"`), Pi + all extensions (`"all"`), or model catalogs (`"models"`).
    pub async fn update_pi(
        target: String,
        custom_bin: Option<String>,
    ) -> RuntimeActionResult {
        let (tx, rx) = async_channel::bounded::<RuntimeActionResult>(1);
        thread::spawn(move || {
            let res = update_pi_inner(&target, custom_bin.as_deref());
            let _ = tx.send_blocking(res);
        });
        rx.recv().await.unwrap_or_else(|_| RuntimeActionResult {
            ok: false,
            version: None,
            binary_path: None,
            output: String::new(),
            error: Some("Pi update worker terminated unexpectedly.".to_owned()),
        })
    }

    /// Reads foundational Pi runtime preferences from `~/.pi/agent/settings.json`.
    pub async fn get_core_settings() -> PiCoreSettings {
        let (tx, rx) = async_channel::bounded::<PiCoreSettings>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let _ = tx.send_blocking(read_core_settings_in(&agent_dir));
        });
        rx.recv().await.unwrap_or_else(|_| {
            let agent_dir = resolve_agent_dir();
            PiCoreSettings {
                default_provider: None,
                default_model: None,
                default_thinking_level: "medium".to_owned(),
                compaction_enabled: true,
                http_proxy: None,
                hide_thinking_block: false,
                settings_path: agent_dir.join("settings.json").to_string_lossy().into_owned(),
            }
        })
    }

    /// Persists foundational Pi runtime preferences to `~/.pi/agent/settings.json` while preserving
    /// all unrelated keys (such as `packages`, `defaultTools`, `codemode`, and `theme`).
    pub async fn save_core_settings(input: PiCoreSettingsInput) -> RuntimeActionResult {
        let (tx, rx) = async_channel::bounded::<RuntimeActionResult>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let res = match write_core_settings_in(&agent_dir, &input) {
                Ok(()) => RuntimeActionResult {
                    ok: true,
                    version: None,
                    binary_path: None,
                    output: "Saved Pi preferences.".to_owned(),
                    error: None,
                },
                Err(err) => RuntimeActionResult {
                    ok: false,
                    version: None,
                    binary_path: None,
                    output: String::new(),
                    error: Some(err),
                },
            };
            let _ = tx.send_blocking(res);
        });
        rx.recv().await.unwrap_or_else(|_| RuntimeActionResult {
            ok: false,
            version: None,
            binary_path: None,
            output: String::new(),
            error: Some("Settings writer worker terminated unexpectedly.".to_owned()),
        })
    }
}

fn inspect_inner(custom_bin: Option<&str>) -> PiRuntimeStatus {
    let agent_dir = resolve_agent_dir();
    let binary = find_pi_binary(custom_bin);
    let version = binary.as_deref().and_then(read_pi_version);
    let install_kind = classify_install_kind(binary.as_deref(), custom_bin, &agent_dir);
    let node_version = probe_tool_version("node", &["--version"]);
    let has_curl = probe_tool_available("curl");
    let has_npm = probe_tool_available(if cfg!(windows) { "npm.cmd" } else { "npm" });

    PiRuntimeStatus {
        installed: binary.is_some(),
        binary_path: binary.map(|p| p.to_string_lossy().into_owned()),
        version,
        install_kind,
        node_version,
        has_curl,
        has_npm,
        auth_path: agent_dir.join("auth.json").to_string_lossy().into_owned(),
        models_path: agent_dir.join("models.json").to_string_lossy().into_owned(),
        settings_path: agent_dir.join("settings.json").to_string_lossy().into_owned(),
        agent_dir: agent_dir.to_string_lossy().into_owned(),
    }
}

fn classify_install_kind(
    binary: Option<&Path>,
    custom_bin: Option<&str>,
    agent_dir: &Path,
) -> String {
    let Some(bin_path) = binary else {
        return "missing".to_owned();
    };
    if custom_bin.map(str::trim).filter(|s| !s.is_empty()).is_some() {
        return "custom".to_owned();
    }
    let managed_marker = agent_dir.join("install").join("managed-install.json");
    if managed_marker.is_file() {
        let canonical_bin = fs::canonicalize(bin_path).unwrap_or_else(|_| bin_path.to_path_buf());
        let managed_bin = agent_dir.join("bin").join("pi");
        let canonical_managed = fs::canonicalize(&managed_bin).unwrap_or(managed_bin);
        if canonical_bin == canonical_managed || canonical_bin.starts_with(agent_dir) {
            return "managed".to_owned();
        }
    }
    let lower = bin_path.to_string_lossy().to_lowercase();
    if lower.contains("node_modules") || lower.contains("npm") || lower.contains("bun") {
        return "npm".to_owned();
    }
    "custom".to_owned()
}

fn read_pi_version(bin_path: &Path) -> Option<String> {
    let mut cmd = Command::new(bin_path);
    cmd.arg("--version")
        .env("PATH", enriched_child_path())
        .stdin(Stdio::null());
    if let Ok(output) = cmd.output() {
        if output.status.success() {
            let text = strip_ansi(&String::from_utf8_lossy(&output.stdout));
            if let Some(ver) = parse_semver_token(&text) {
                return Some(ver);
            }
        }
    }
    // Fallback to Pi's managed `current-version` marker if present next to the binary.
    if let Some(agent_dir) = bin_path.parent().and_then(|p| p.parent()) {
        let marker = agent_dir.join("install").join("current-version");
        if let Ok(raw) = fs::read_to_string(marker) {
            if let Some(ver) = parse_semver_token(&raw) {
                return Some(ver);
            }
        }
    }
    None
}

fn probe_tool_version(program: &str, args: &[&str]) -> Option<String> {
    let output = Command::new(program)
        .args(args)
        .env("PATH", enriched_child_path())
        .stdin(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let first = String::from_utf8_lossy(&output.stdout)
        .lines()
        .next()
        .unwrap_or("")
        .trim()
        .to_owned();
    if first.is_empty() { None } else { Some(first) }
}

fn probe_tool_available(program: &str) -> bool {
    Command::new(program)
        .arg("--version")
        .env("PATH", enriched_child_path())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

fn check_latest_version_inner(custom_bin: Option<&str>) -> PiVersionCheckResult {
    let current_version = find_pi_binary(custom_bin).as_deref().and_then(read_pi_version);

    if let Ok(override_ver) = env::var("PI_LATEST_VERSION_OVERRIDE") {
        let trimmed = override_ver.trim();
        if !trimmed.is_empty() {
            let latest = parse_semver_token(trimmed).unwrap_or_else(|| trimmed.to_owned());
            let update_available = match current_version.as_deref() {
                Some(cur) => is_version_newer(cur, &latest),
                None => true,
            };
            return PiVersionCheckResult {
                ok: true,
                current_version,
                latest_version: Some(latest),
                published_at: None,
                update_available,
                error: None,
            };
        }
    }

    let raw = match fetch_url_text(PI_RELEASES_LATEST_URL) {
        Ok(body) => body,
        Err(err) => {
            return PiVersionCheckResult {
                ok: false,
                current_version,
                latest_version: None,
                published_at: None,
                update_available: false,
                error: Some(err),
            };
        }
    };

    let parsed: Value = match serde_json::from_str(&raw) {
        Ok(val) => val,
        Err(err) => {
            return PiVersionCheckResult {
                ok: false,
                current_version,
                latest_version: None,
                published_at: None,
                update_available: false,
                error: Some(format!("Invalid release metadata JSON: {err}")),
            };
        }
    };

    let latest_version = parsed
        .get("version")
        .and_then(Value::as_str)
        .and_then(parse_semver_token);
    let published_at = parsed
        .get("publishedAt")
        .and_then(Value::as_str)
        .map(str::to_owned);

    let Some(latest) = latest_version else {
        return PiVersionCheckResult {
            ok: false,
            current_version,
            latest_version: None,
            published_at,
            update_available: false,
            error: Some("Release metadata did not include a version field.".to_owned()),
        };
    };

    let update_available = match current_version.as_deref() {
        Some(cur) => is_version_newer(cur, &latest),
        None => true,
    };

    PiVersionCheckResult {
        ok: true,
        current_version,
        latest_version: Some(latest),
        published_at,
        update_available,
        error: None,
    }
}

fn fetch_url_text(url: &str) -> Result<String, String> {
    let mut cmd = if cfg!(windows) {
        let mut c = Command::new("curl.exe");
        c.args(["-fsSL", "--max-time", "10", url]);
        c
    } else {
        let mut c = Command::new("curl");
        c.args(["-fsSL", "--max-time", "10", url]);
        c
    };
    cmd.env("PATH", enriched_child_path()).stdin(Stdio::null());

    // Respect `~/.pi/agent/settings.json` `httpProxy` when configured.
    let settings = read_core_settings_in(&resolve_agent_dir());
    if let Some(proxy) = settings.http_proxy.as_deref().filter(|s| !s.is_empty()) {
        cmd.env("HTTP_PROXY", proxy).env("HTTPS_PROXY", proxy);
    }

    let output = cmd
        .output()
        .map_err(|err| format!("Failed to query {url}: {err}"))?;
    if !output.status.success() {
        let stderr = strip_ansi(&String::from_utf8_lossy(&output.stderr))
            .trim()
            .to_owned();
        return Err(if stderr.is_empty() {
            format!("Release check exited with status {}", output.status)
        } else {
            stderr
        });
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

#[cfg(unix)]
fn detach_controlling_tty(cmd: &mut Command) {
    use std::os::unix::process::CommandExt;

    unsafe extern "C" {
        fn setsid() -> i32;
    }

    // SAFETY: `setsid` is async-signal-safe (POSIX.1-2001). Detaching the child
    // from any controlling terminal ensures `pi.dev/install.sh` skips interactive
    // `/dev/tty` prompts even when NSP is launched from a developer shell.
    unsafe {
        cmd.pre_exec(|| {
            let _ = setsid();
            Ok(())
        });
    }
}

#[cfg(not(unix))]
fn detach_controlling_tty(_cmd: &mut Command) {}

fn install_pi_inner(method: &str) -> RuntimeActionResult {
    let normalized = method.trim().to_lowercase();
    let settings = read_core_settings_in(&resolve_agent_dir());

    let mut cmd = if let Ok(mock_cmd) = env::var("NSP_MOCK_INSTALL_CMD") {
        let trimmed = mock_cmd.trim().to_owned();
        if !trimmed.is_empty() {
            let mut c = if cfg!(windows) {
                let mut w = Command::new("cmd");
                w.args(["/C", &trimmed]);
                w
            } else {
                let mut u = Command::new("sh");
                u.args(["-c", &trimmed]);
                u
            };
            c.env("NSP_INSTALL_METHOD", &normalized);
            c
        } else {
            build_real_install_command(&normalized)
        }
    } else {
        build_real_install_command(&normalized)
    };

    cmd.env("PATH", enriched_child_path())
        .env("NO_COLOR", "1")
        .stdin(Stdio::null());
    if let Some(proxy) = settings.http_proxy.as_deref().filter(|s| !s.is_empty()) {
        cmd.env("HTTP_PROXY", proxy).env("HTTPS_PROXY", proxy);
    }
    detach_controlling_tty(&mut cmd);

    let output = match cmd.output() {
        Ok(out) => out,
        Err(err) => {
            return RuntimeActionResult {
                ok: false,
                version: None,
                binary_path: None,
                output: String::new(),
                error: Some(format!("Failed to launch Pi installer: {err}")),
            };
        }
    };

    let combined = combine_cleaned_output(&output.stdout, &output.stderr);
    let resolved = find_pi_binary(None);
    let version = resolved.as_deref().and_then(read_pi_version);

    if output.status.success() && resolved.is_some() {
        RuntimeActionResult {
            ok: true,
            version,
            binary_path: resolved.map(|p| p.to_string_lossy().into_owned()),
            output: combined,
            error: None,
        }
    } else if output.status.success() {
        RuntimeActionResult {
            ok: false,
            version: None,
            binary_path: None,
            output: combined,
            error: Some(
                "Installer exited cleanly, but `pi` was not found on PATH or ~/.pi/agent/bin. Locate the binary manually or restart NSP."
                    .to_owned(),
            ),
        }
    } else {
        let first_err = combined
            .lines()
            .rev()
            .find(|l| !l.trim().is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("Installer exited with status {}", output.status));
        RuntimeActionResult {
            ok: false,
            version,
            binary_path: resolved.map(|p| p.to_string_lossy().into_owned()),
            output: combined,
            error: Some(first_err),
        }
    }
}

fn build_real_install_command(method: &str) -> Command {
    if method == "npm" {
        let mut c = Command::new(if cfg!(windows) { "npm.cmd" } else { "npm" });
        c.args(["install", "-g", "--ignore-scripts", PI_NPM_PACKAGE]);
        return c;
    }

    if cfg!(windows) {
        let mut c = Command::new("powershell");
        c.args([
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            &format!("irm {PI_INSTALL_PS1_URL} | iex"),
        ]);
        c
    } else {
        let mut c = Command::new("sh");
        c.args([
            "-c",
            &format!("curl -fsSL {PI_INSTALL_SH_URL} | sh"),
        ]);
        c
    }
}

fn update_pi_inner(target: &str, custom_bin: Option<&str>) -> RuntimeActionResult {
    let Some(bin_path) = find_pi_binary(custom_bin) else {
        return RuntimeActionResult {
            ok: false,
            version: None,
            binary_path: None,
            output: String::new(),
            error: Some("Pi CLI binary not found. Install Pi first.".to_owned()),
        };
    };

    let flag = match target.trim().to_lowercase().as_str() {
        "all" => "--all",
        "models" => "--models",
        _ => "--self",
    };

    let mut cmd = Command::new(&bin_path);
    cmd.args(["update", flag])
        .env("PATH", enriched_child_path())
        .env("NO_COLOR", "1")
        .stdin(Stdio::null());
    detach_controlling_tty(&mut cmd);

    let output = match cmd.output() {
        Ok(out) => out,
        Err(err) => {
            return RuntimeActionResult {
                ok: false,
                version: read_pi_version(&bin_path),
                binary_path: Some(bin_path.to_string_lossy().into_owned()),
                output: String::new(),
                error: Some(format!("Failed to run `pi update {flag}`: {err}")),
            };
        }
    };

    let combined = combine_cleaned_output(&output.stdout, &output.stderr);
    let resolved = find_pi_binary(custom_bin).unwrap_or(bin_path);
    let version = read_pi_version(&resolved);

    if output.status.success() {
        RuntimeActionResult {
            ok: true,
            version,
            binary_path: Some(resolved.to_string_lossy().into_owned()),
            output: combined,
            error: None,
        }
    } else {
        let err_line = combined
            .lines()
            .rev()
            .find(|l| !l.trim().is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("`pi update {flag}` exited with status {}", output.status));
        RuntimeActionResult {
            ok: false,
            version,
            binary_path: Some(resolved.to_string_lossy().into_owned()),
            output: combined,
            error: Some(err_line),
        }
    }
}

fn combine_cleaned_output(stdout: &[u8], stderr: &[u8]) -> String {
    let mut chunks: Vec<String> = Vec::new();
    let out = strip_ansi(&String::from_utf8_lossy(stdout)).trim().to_owned();
    let err = strip_ansi(&String::from_utf8_lossy(stderr)).trim().to_owned();
    if !out.is_empty() {
        chunks.push(out);
    }
    if !err.is_empty() {
        chunks.push(err);
    }
    chunks.join("\n")
}

pub(crate) fn read_core_settings_in(agent_dir: &Path) -> PiCoreSettings {
    let settings_path = agent_dir.join("settings.json");
    let parsed = fs::read_to_string(&settings_path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .unwrap_or(Value::Null);

    let default_provider = parsed
        .get("defaultProvider")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let default_model = parsed
        .get("defaultModel")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let default_thinking_level = parsed
        .get("defaultThinkingLevel")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| is_valid_thinking_level(s))
        .unwrap_or("medium")
        .to_owned();
    let compaction_enabled = parsed
        .get("compaction")
        .and_then(|c| c.get("enabled"))
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let http_proxy = parsed
        .get("httpProxy")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let hide_thinking_block = parsed
        .get("hideThinkingBlock")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    PiCoreSettings {
        default_provider,
        default_model,
        default_thinking_level,
        compaction_enabled,
        http_proxy,
        hide_thinking_block,
        settings_path: settings_path.to_string_lossy().into_owned(),
    }
}

pub(crate) fn write_core_settings_in(
    agent_dir: &Path,
    input: &PiCoreSettingsInput,
) -> Result<(), String> {
    let thinking = input.default_thinking_level.trim().to_lowercase();
    if !is_valid_thinking_level(&thinking) {
        return Err(format!("Unsupported thinking level: {thinking}"));
    }

    if let Some(proxy) = input.http_proxy.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if !proxy.starts_with("http://")
            && !proxy.starts_with("https://")
            && !proxy.starts_with("socks5://")
            && !proxy.starts_with("socks5h://")
        {
            return Err("HTTP proxy must start with http://, https://, or socks5://.".to_owned());
        }
    }

    let settings_path = agent_dir.join("settings.json");
    let mut root: Map<String, Value> = match fs::read_to_string(&settings_path) {
        Ok(raw) => serde_json::from_str::<Value>(&raw)
            .ok()
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default(),
        Err(_) => Map::new(),
    };

    match input
        .default_provider
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(p) => {
            root.insert("defaultProvider".to_owned(), Value::String(p.to_owned()));
        }
        None => {
            root.remove("defaultProvider");
        }
    }

    match input
        .default_model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(m) => {
            root.insert("defaultModel".to_owned(), Value::String(m.to_owned()));
        }
        None => {
            root.remove("defaultModel");
        }
    }

    root.insert("defaultThinkingLevel".to_owned(), Value::String(thinking));
    root.insert(
        "hideThinkingBlock".to_owned(),
        Value::Bool(input.hide_thinking_block),
    );

    let mut compaction_obj = root
        .get("compaction")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    compaction_obj.insert("enabled".to_owned(), Value::Bool(input.compaction_enabled));
    root.insert("compaction".to_owned(), Value::Object(compaction_obj));

    match input
        .http_proxy
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(proxy) => {
            root.insert("httpProxy".to_owned(), Value::String(proxy.to_owned()));
        }
        None => {
            root.remove("httpProxy");
        }
    }

    fs::create_dir_all(agent_dir)
        .map_err(|err| format!("Failed to create {}: {err}", agent_dir.display()))?;
    let serialized = serde_json::to_string_pretty(&Value::Object(root))
        .map_err(|err| format!("Failed to serialize settings.json: {err}"))?;
    let tmp = agent_dir.join(format!(".settings.json.tmp.{}", std::process::id()));
    fs::write(&tmp, format!("{serialized}\n"))
        .map_err(|err| format!("Failed to write settings.json: {err}"))?;
    fs::rename(&tmp, &settings_path).map_err(|err| {
        let _ = fs::remove_file(&tmp);
        format!("Failed to save {}: {err}", settings_path.display())
    })?;
    Ok(())
}

fn is_valid_thinking_level(level: &str) -> bool {
    matches!(
        level,
        "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
    )
}

pub(crate) fn parse_semver_token(raw: &str) -> Option<String> {
    for token in raw.split_whitespace() {
        let cleaned = token
            .trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '.' && c != '-' && c != '+')
            .trim_start_matches(['v', 'V']);
        let core = cleaned.split(['-', '+']).next().unwrap_or("");
        let mut parts = core.split('.');
        let (Some(a), Some(b), Some(c), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        if let (Ok(major), Ok(minor), Ok(patch)) =
            (a.parse::<u64>(), b.parse::<u64>(), c.parse::<u64>())
        {
            let suffix = &cleaned[core.len()..];
            return Some(format!("{major}.{minor}.{patch}{suffix}"));
        }
    }
    None
}

pub(crate) fn is_version_newer(current: &str, candidate: &str) -> bool {
    let parse = |v: &str| -> Option<(u64, u64, u64, bool)> {
        let cleaned = v.trim().trim_start_matches(['v', 'V']);
        let is_prerelease = cleaned.contains('-');
        let core = cleaned.split(['-', '+']).next().unwrap_or("");
        let mut parts = core.split('.');
        let major = parts.next()?.parse::<u64>().ok()?;
        let minor = parts.next()?.parse::<u64>().ok()?;
        let patch = parts.next()?.parse::<u64>().ok()?;
        Some((major, minor, patch, is_prerelease))
    };
    match (parse(current), parse(candidate)) {
        (Some((c_maj, c_min, c_pat, c_pre)), Some((l_maj, l_min, l_pat, l_pre))) => {
            if (l_maj, l_min, l_pat) != (c_maj, c_min, c_pat) {
                return (l_maj, l_min, l_pat) > (c_maj, c_min, c_pat);
            }
            // Stable release beats prerelease of the same X.Y.Z.
            c_pre && !l_pre
        }
        _ => false,
    }
}

// Keep unused json macro warning quiet if tests aren't compiled.
#[allow(dead_code)]
fn _ensure_json_import() -> Value {
    json!({})
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_tmp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir = env::temp_dir().join(format!("nsp-runtime-test-{tag}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn parses_and_compares_pi_semver_strings() {
        assert_eq!(parse_semver_token("1.8.0\n"), Some("1.8.0".to_owned()));
        assert_eq!(parse_semver_token("pi v1.10.2"), Some("1.10.2".to_owned()));
        assert_eq!(parse_semver_token("not-a-version"), None);

        assert!(is_version_newer("1.8.0", "1.10.0"));
        assert!(is_version_newer("1.10.0-beta.1", "1.10.0"));
        assert!(!is_version_newer("1.10.0", "1.10.0"));
        assert!(!is_version_newer("1.10.0", "1.8.0"));
    }

    #[test]
    fn core_settings_roundtrip_preserves_unrelated_fields() {
        let dir = unique_tmp_dir("settings");
        fs::write(
            dir.join("settings.json"),
            r#"{
  "theme": "light",
  "packages": ["npm:pi-goal-x"],
  "defaultTools": ["+codemode"],
  "compaction": { "enabled": true, "reserveTokens": 24000 }
}
"#,
        )
        .unwrap();

        let initial = read_core_settings_in(&dir);
        assert_eq!(initial.default_thinking_level, "medium");
        assert!(initial.compaction_enabled);
        assert_eq!(initial.http_proxy, None);

        write_core_settings_in(
            &dir,
            &PiCoreSettingsInput {
                default_provider: Some("anthropic".to_owned()),
                default_model: Some("claude-sonnet-4-5".to_owned()),
                default_thinking_level: "high".to_owned(),
                compaction_enabled: false,
                http_proxy: Some("http://127.0.0.1:7890".to_owned()),
                hide_thinking_block: true,
            },
        )
        .unwrap();

        let saved = read_core_settings_in(&dir);
        assert_eq!(saved.default_provider.as_deref(), Some("anthropic"));
        assert_eq!(saved.default_model.as_deref(), Some("claude-sonnet-4-5"));
        assert_eq!(saved.default_thinking_level, "high");
        assert!(!saved.compaction_enabled);
        assert_eq!(saved.http_proxy.as_deref(), Some("http://127.0.0.1:7890"));
        assert!(saved.hide_thinking_block);

        // Verify unrelated keys & nested compaction.reserveTokens survived untouched.
        let raw: Value =
            serde_json::from_str(&fs::read_to_string(dir.join("settings.json")).unwrap()).unwrap();
        assert_eq!(raw["theme"], "light");
        assert_eq!(raw["packages"][0], "npm:pi-goal-x");
        assert_eq!(raw["compaction"]["reserveTokens"], 24000);
        assert_eq!(raw["compaction"]["enabled"], false);

        // Reject invalid proxy URL.
        assert!(
            write_core_settings_in(
                &dir,
                &PiCoreSettingsInput {
                    default_provider: None,
                    default_model: None,
                    default_thinking_level: "medium".to_owned(),
                    compaction_enabled: true,
                    http_proxy: Some("invalid-proxy".to_owned()),
                    hide_thinking_block: false,
                },
            )
            .is_err()
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
