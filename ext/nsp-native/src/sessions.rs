//! Fast native Pi session metadata scanner, renaming, and safe deletion for explicitly
//! added workspace projects.
//!
//! Matches Pi's storage layout (`~/.pi/agent/sessions/--<encoded-cwd>--/<ts>_<id>.jsonl`)
//! as well as `PI_CODING_AGENT_SESSION_DIR` and `PI_CODING_AGENT_DIR` overrides,
//! without ever auto-discovering unadded directories from disk.

use std::collections::{HashMap, HashSet};
use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};

use nsh_core::prelude::*;
use serde_json::Value;

use crate::packages::resolve_agent_dir;
use crate::workspace::{expand_tilde, home_dir, validate_directory_inner};

/// Compact metadata summary of one persisted Pi `.jsonl` session file.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct SessionSummary {
    /// Session UUID from the header line.
    pub id: String,
    /// Canonical absolute path to the `.jsonl` session file.
    pub path: String,
    /// Project working directory recorded in the session header.
    pub cwd: String,
    /// User-assigned display name from the latest `session_info` entry, if set.
    pub name: Option<String>,
    /// First user prompt text (whitespace-collapsed, bounded), empty if none.
    pub first_message: String,
    /// Parent session file path when created via `/fork` or `/clone`.
    pub parent_session_path: Option<String>,
    /// Session creation timestamp in Unix milliseconds.
    pub created_ms: f64,
    /// Latest message/activity timestamp in Unix milliseconds.
    pub modified_ms: f64,
    /// Count of user and assistant messages in the session.
    pub message_count: u32,
}

/// An explicitly added workspace project together with its sorted Pi sessions.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct ProjectGroup {
    /// Canonical absolute directory path.
    pub path: String,
    /// Display basename of the directory.
    pub name: String,
    /// Whether this directory (or an ancestor) is a Git repository.
    pub is_git: bool,
    /// Active Git branch or short commit hash, when available.
    pub git_branch: Option<String>,
    /// Latest session activity timestamp across this project's sessions (0 if none).
    pub last_activity_ms: f64,
    /// Total persisted session count for this project.
    pub session_count: u32,
    /// Whether `sessions` has been populated for this project (`false` for lazy collapsed projects).
    pub sessions_loaded: bool,
    /// Sessions sorted newest-first (`modified_ms` descending).
    pub sessions: Vec<SessionSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct CacheKey {
    path: PathBuf,
    len: u64,
    mtime_nanos: u128,
}

static SESSION_CACHE: OnceLock<Mutex<HashMap<CacheKey, SessionSummary>>> = OnceLock::new();

fn session_cache() -> &'static Mutex<HashMap<CacheKey, SessionSummary>> {
    SESSION_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Native Pi session store scanner and file utilities.
#[module]
pub struct Sessions;

#[module]
impl Sessions {
    /// Returns the resolved root directory where Pi stores sessions.
    pub fn sessions_root() -> String {
        resolve_sessions_root()
            .to_string_lossy()
            .into_owned()
    }

    /// Loads session metadata strictly for the explicitly added `project_paths` on a background
    /// thread, preserving their input order. Never discovers unadded Pi working directories.
    ///
    /// When `load_all_sessions` is `false`, only projects listed in `eager_session_paths`
    /// have their `.jsonl` files parsed immediately; collapsed projects report accurate
    /// `session_count` and `last_activity_ms` with near-zero I/O and load on expand.
    pub async fn scan_projects(
        project_paths: Vec<String>,
        eager_session_paths: Vec<String>,
        load_all_sessions: bool,
    ) -> Vec<ProjectGroup> {
        let (tx, rx) = async_channel::bounded::<Vec<ProjectGroup>>(1);
        thread::spawn(move || {
            let root = resolve_sessions_root();
            let result = scan_projects_in_root(
                &project_paths,
                &eager_session_paths,
                load_all_sessions,
                &root,
            );
            let _ = tx.send_blocking(result);
        });
        rx.recv().await.unwrap_or_default()
    }

    /// Scans sessions for one project directory on a background thread.
    pub async fn list_for_project(cwd: String) -> Vec<SessionSummary> {
        let (tx, rx) = async_channel::bounded::<Vec<SessionSummary>>(1);
        thread::spawn(move || {
            let root = resolve_sessions_root();
            let result = list_sessions_for_cwd_in_root(&cwd, &root);
            let _ = tx.send_blocking(result);
        });
        rx.recv().await.unwrap_or_default()
    }

    /// Appends a Pi-compatible `session_info` entry to rename an inactive session file on disk.
    pub fn rename_session(session_path: String, name: String) -> Result<(), String> {
        rename_session_inner(&session_path, &name)
    }

    /// Permanently removes a `.jsonl` session file strictly within Pi's sessions directory.
    pub fn delete_session(session_path: String) -> Result<(), String> {
        delete_session_inner(&session_path)
    }

    /// Synchronizes the user's explicitly added NSP project paths to `<agent-dir>/nsp/projects.json`
    /// so running Pi sessions and the Always-On Bot always see the live project list without restart.
    pub fn sync_known_projects(project_paths: Vec<String>) -> Result<(), String> {
        let agent_dir = resolve_agent_dir();
        sync_known_projects_in(&agent_dir, &project_paths)
    }
}

pub(crate) fn sync_known_projects_in(
    agent_dir: &Path,
    project_paths: &[String],
) -> Result<(), String> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut normalized: Vec<String> = Vec::with_capacity(project_paths.len());
    for raw in project_paths {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let canon = validate_directory_inner(trimmed)
            .map(|d| d.path)
            .unwrap_or_else(|_| trimmed.to_owned());
        if seen.insert(canon.clone()) {
            normalized.push(canon);
        }
    }

    let nsp_dir = agent_dir.join("nsp");
    fs::create_dir_all(&nsp_dir)
        .map_err(|e| format!("Failed creating NSP directory: {e}"))?;
    let target = nsp_dir.join("projects.json");
    let payload = serde_json::json!({ "projects": normalized });
    let serialized = format!(
        "{}\n",
        serde_json::to_string_pretty(&payload)
            .map_err(|e| format!("Failed serializing known projects: {e}"))?
    );
    if fs::read_to_string(&target).ok().as_deref() == Some(serialized.as_str()) {
        return Ok(());
    }
    let tmp = target.with_extension(format!("tmp.{}", std::process::id()));
    fs::write(&tmp, &serialized)
        .map_err(|e| format!("Failed writing known projects file: {e}"))?;
    fs::rename(&tmp, &target)
        .map_err(|e| format!("Failed replacing known projects file: {e}"))?;
    Ok(())
}

/// Resolves Pi's sessions root directory following Pi's environment variable precedence:
/// `PI_CODING_AGENT_SESSION_DIR` > `$PI_CODING_AGENT_DIR/sessions` > `~/.pi/agent/sessions`.
pub(crate) fn resolve_sessions_root() -> PathBuf {
    if let Ok(custom) = env::var("PI_CODING_AGENT_SESSION_DIR") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return expand_tilde(trimmed);
        }
    }
    if let Ok(agent_dir) = env::var("PI_CODING_AGENT_DIR") {
        let trimmed = agent_dir.trim();
        if !trimmed.is_empty() {
            return expand_tilde(trimmed).join("sessions");
        }
    }
    home_dir()
        .unwrap_or_else(|| PathBuf::from("/"))
        .join(".pi")
        .join("agent")
        .join("sessions")
}

/// Encodes a workspace path into Pi's session subdirectory name (`--<safe-path>--`).
pub(crate) fn encode_cwd_dir_name(cwd: &str) -> String {
    let trimmed = cwd.trim_start_matches(['/', '\\']);
    let mut safe = String::with_capacity(trimmed.len() + 4);
    safe.push_str("--");
    for ch in trimmed.chars() {
        match ch {
            '/' | '\\' | ':' => safe.push('-'),
            _ => safe.push(ch),
        }
    }
    safe.push_str("--");
    safe
}

fn scan_projects_in_root(
    project_paths: &[String],
    eager_session_paths: &[String],
    load_all_sessions: bool,
    root: &Path,
) -> Vec<ProjectGroup> {
    if project_paths.is_empty() {
        return Vec::new();
    }

    let mut eager_canonical: HashSet<String> = HashSet::new();
    for raw in eager_session_paths {
        if let Ok(info) = validate_directory_inner(raw) {
            eager_canonical.insert(info.path);
        }
    }

    // Collect flat `.jsonl` files directly under `root` once (when PI_CODING_AGENT_SESSION_DIR is flat).
    let flat_files = collect_flat_jsonl_files(root);

    let mut seen: HashSet<String> = HashSet::new();
    let mut groups: Vec<ProjectGroup> = Vec::with_capacity(project_paths.len());

    for raw in project_paths {
        let Ok(info) = validate_directory_inner(raw) else {
            continue;
        };
        if !seen.insert(info.path.clone()) {
            continue;
        }

        let files = collect_files_for_project(&info.path, root, &flat_files);
        let should_load = load_all_sessions || eager_canonical.contains(&info.path);

        if files.is_empty() {
            groups.push(ProjectGroup {
                path: info.path,
                name: info.name,
                is_git: info.is_git,
                git_branch: info.git_branch,
                last_activity_ms: 0.0,
                session_count: 0,
                sessions_loaded: true,
                sessions: Vec::new(),
            });
            continue;
        }

        if should_load {
            let mut sessions = parse_file_list(&files, &info.path);
            sessions.sort_by(|a, b| {
                b.modified_ms
                    .partial_cmp(&a.modified_ms)
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then_with(|| b.path.cmp(&a.path))
            });
            sessions.dedup_by(|a, b| a.path == b.path);
            let newest_mtime = files.iter().map(|(_, m)| *m).fold(0.0_f64, f64::max);
            let last_activity_ms = sessions
                .first()
                .map(|s| s.modified_ms)
                .unwrap_or(newest_mtime);
            let session_count = sessions.len() as u32;
            groups.push(ProjectGroup {
                path: info.path,
                name: info.name,
                is_git: info.is_git,
                git_branch: info.git_branch,
                last_activity_ms,
                session_count,
                sessions_loaded: true,
                sessions,
            });
        } else {
            let newest_mtime = files.iter().map(|(_, m)| *m).fold(0.0_f64, f64::max);
            groups.push(ProjectGroup {
                path: info.path,
                name: info.name,
                is_git: info.is_git,
                git_branch: info.git_branch,
                last_activity_ms: newest_mtime,
                session_count: files.len() as u32,
                sessions_loaded: false,
                sessions: Vec::new(),
            });
        }
    }

    groups
}

fn list_sessions_for_cwd_in_root(raw_cwd: &str, root: &Path) -> Vec<SessionSummary> {
    let target_cwd = validate_directory_inner(raw_cwd)
        .map(|d| d.path)
        .unwrap_or_else(|_| raw_cwd.trim().to_owned());

    if !root.is_dir() {
        return Vec::new();
    }

    let flat_files = collect_flat_jsonl_files(root);
    let candidate_files = collect_files_for_project(&target_cwd, root, &flat_files);

    let mut sessions = parse_file_list(&candidate_files, &target_cwd);
    sessions.sort_by(|a, b| {
        b.modified_ms
            .partial_cmp(&a.modified_ms)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.path.cmp(&a.path))
    });
    sessions.dedup_by(|a, b| a.path == b.path);
    sessions
}

fn collect_flat_jsonl_files(root: &Path) -> Vec<(PathBuf, String, f64)> {
    let mut out = Vec::new();
    let Ok(entries) = fs::read_dir(root) else {
        return out;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_file() && p.extension().and_then(|e| e.to_str()) == Some("jsonl") {
            if let Some(raw_cwd) = read_session_header_cwd(&p) {
                let canonical = validate_directory_inner(&raw_cwd)
                    .map(|d| d.path)
                    .unwrap_or(raw_cwd);
                out.push((p.clone(), canonical, file_mtime_ms(&p)));
            }
        }
    }
    out
}

fn collect_files_for_project(
    canonical_cwd: &str,
    root: &Path,
    flat_files: &[(PathBuf, String, f64)],
) -> Vec<(PathBuf, f64)> {
    let mut files = Vec::new();

    // 1. Direct lookup of this project's encoded subdirectory under Pi's sessions root.
    let encoded_dir = root.join(encode_cwd_dir_name(canonical_cwd));
    if encoded_dir.is_dir() {
        if let Ok(entries) = fs::read_dir(&encoded_dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_file() && p.extension().and_then(|e| e.to_str()) == Some("jsonl") {
                    files.push((p.clone(), file_mtime_ms(&p)));
                }
            }
        }
    }

    // 2. Include any flat `.jsonl` files in `root` whose header `cwd` matches this project.
    for (p, cwd, mtime) in flat_files {
        if cwd == canonical_cwd {
            files.push((p.clone(), *mtime));
        }
    }

    files
}

fn parse_file_list(files: &[(PathBuf, f64)], canonical_cwd: &str) -> Vec<SessionSummary> {
    let mut out = Vec::with_capacity(files.len());
    for (p, _) in files {
        if let Some(mut s) = parse_session_file_cached(p) {
            s.cwd = canonical_cwd.to_owned();
            out.push(s);
        }
    }
    out
}

fn file_mtime_ms(path: &Path) -> f64 {
    fs::metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

fn read_session_header_cwd(path: &Path) -> Option<String> {
    let file = File::open(path).ok()?;
    let mut reader = BufReader::with_capacity(4096, file);
    let mut line = String::new();
    for _ in 0..4 {
        line.clear();
        if reader.read_line(&mut line).ok()? == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let val: Value = serde_json::from_str(trimmed).ok()?;
        if val.get("type").and_then(Value::as_str) != Some("session") {
            return None;
        }
        return val.get("cwd").and_then(Value::as_str).map(str::to_owned);
    }
    None
}

fn parse_session_file_cached(path: &Path) -> Option<SessionSummary> {
    let meta = fs::metadata(path).ok()?;
    if meta.len() == 0 {
        return None;
    }
    let mtime_nanos = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let key = CacheKey {
        path: path.to_path_buf(),
        len: meta.len(),
        mtime_nanos,
    };

    if let Ok(guard) = session_cache().lock() {
        if let Some(cached) = guard.get(&key) {
            return Some(cached.clone());
        }
    }

    let parsed = parse_session_file(path)?;
    if let Ok(mut guard) = session_cache().lock() {
        guard.insert(key, parsed.clone());
    }
    Some(parsed)
}

/// High-speed line-by-line parser extracting header, `session_info`, `first_message`,
/// and user/assistant message counts without JSON-parsing giant assistant/toolResult payloads.
pub(crate) fn parse_session_file(path: &Path) -> Option<SessionSummary> {
    let meta = fs::metadata(path).ok()?;
    if meta.len() == 0 {
        return None;
    }
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0);

    let file = File::open(path).ok()?;
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut buf = Vec::with_capacity(8192);

    let mut header_id: Option<String> = None;
    let mut header_cwd = String::new();
    let mut header_parent: Option<String> = None;
    let mut created_ms: Option<f64> = None;

    let mut name: Option<String> = None;
    let mut first_message = String::new();
    let mut message_count: u32 = 0;
    let mut last_activity_ms: f64 = 0.0;

    loop {
        buf.clear();
        match reader.read_until(b'\n', &mut buf) {
            Ok(0) => break,
            Ok(_) => {}
            Err(_) => break,
        }

        let slice = trim_ascii_bytes(&buf);
        if slice.is_empty() {
            continue;
        }

        // First non-empty line must be the session header.
        if header_id.is_none() {
            let val: Value = serde_json::from_slice(slice).ok()?;
            if val.get("type").and_then(Value::as_str) != Some("session") {
                return None;
            }
            header_id = val
                .get("id")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .or_else(|| path.file_stem().map(|s| s.to_string_lossy().into_owned()));
            header_cwd = val
                .get("cwd")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            header_parent = val
                .get("parentSession")
                .and_then(Value::as_str)
                .map(str::to_owned);
            created_ms = val
                .get("timestamp")
                .and_then(Value::as_str)
                .and_then(parse_iso8601_ms);
            continue;
        }

        // Inspect only the leading prefix of each JSONL line (`{"type":"...", ...}`) to classify fast!
        let prefix_len = slice.len().min(256);
        let prefix = &slice[..prefix_len];

        if contains_subslice(prefix, b"\"type\":\"session_info\"")
            || contains_subslice(prefix, b"\"type\": \"session_info\"")
        {
            if let Ok(val) = serde_json::from_slice::<Value>(slice) {
                if val.get("type").and_then(Value::as_str) == Some("session_info") {
                    name = val
                        .get("name")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned);
                }
            }
            continue;
        }

        if !contains_subslice(prefix, b"\"type\":\"message\"")
            && !contains_subslice(prefix, b"\"type\": \"message\"")
        {
            continue;
        }

        let is_user = contains_subslice(prefix, b"\"role\":\"user\"")
            || contains_subslice(prefix, b"\"role\": \"user\"");
        let is_assistant = !is_user
            && (contains_subslice(prefix, b"\"role\":\"assistant\"")
                || contains_subslice(prefix, b"\"role\": \"assistant\""));

        if !is_user && !is_assistant {
            continue;
        }

        message_count = message_count.saturating_add(1);

        if let Some(ts_ms) = extract_prefix_iso_timestamp(prefix) {
            if ts_ms > last_activity_ms {
                last_activity_ms = ts_ms;
            }
        }

        if first_message.is_empty() && is_user {
            if let Ok(val) = serde_json::from_slice::<Value>(slice) {
                if let Some(msg) = val.get("message") {
                    if let Some(t) = msg.get("timestamp").and_then(Value::as_f64) {
                        if t > last_activity_ms {
                            last_activity_ms = t;
                        }
                    }
                    if let Some(text) = extract_message_text(msg.get("content")) {
                        let preview = collapse_preview(&text, 160);
                        if !preview.is_empty() {
                            first_message = preview;
                        }
                    }
                }
            }
        }
    }

    let id = header_id?;
    let canonical = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let created = created_ms.unwrap_or(mtime_ms);
    let modified = if last_activity_ms > 0.0 {
        last_activity_ms
    } else if created > 0.0 {
        created
    } else {
        mtime_ms
    };

    Some(SessionSummary {
        id,
        path: canonical.to_string_lossy().into_owned(),
        cwd: header_cwd,
        name,
        first_message,
        parent_session_path: header_parent,
        created_ms: created,
        modified_ms: modified,
        message_count,
    })
}

fn trim_ascii_bytes(mut bytes: &[u8]) -> &[u8] {
    while let Some((first, rest)) = bytes.split_first() {
        if first.is_ascii_whitespace() {
            bytes = rest;
        } else {
            break;
        }
    }
    while let Some((last, rest)) = bytes.split_last() {
        if last.is_ascii_whitespace() {
            bytes = rest;
        } else {
            break;
        }
    }
    bytes
}

fn contains_subslice(haystack: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() || needle.len() > haystack.len() {
        return false;
    }
    haystack.windows(needle.len()).any(|w| w == needle)
}

fn extract_prefix_iso_timestamp(prefix: &[u8]) -> Option<f64> {
    let needle = b"\"timestamp\":\"";
    let pos = prefix.windows(needle.len()).position(|w| w == needle)?;
    let start = pos + needle.len();
    let rest = prefix.get(start..)?;
    let end = rest.iter().position(|&b| b == b'"')?;
    let ts_str = std::str::from_utf8(rest.get(..end)?).ok()?;
    parse_iso8601_ms(ts_str)
}

fn rename_session_inner(raw_path: &str, new_name: &str) -> Result<(), String> {
    let root = resolve_sessions_root();
    rename_session_in_root(raw_path, new_name, &root)
}

fn rename_session_in_root(raw_path: &str, new_name: &str, root: &Path) -> Result<(), String> {
    let target = validate_session_file_in_root(raw_path, root)?;

    let mut last_id: Option<String> = None;
    {
        let file = File::open(&target)
            .map_err(|e| format!("Could not open session file: {e}"))?;
        let reader = BufReader::new(file);
        for line in reader.lines().map_while(Result::ok) {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
                if let Some(id) = val.get("id").and_then(Value::as_str) {
                    if val.get("type").and_then(Value::as_str) != Some("session") {
                        last_id = Some(id.to_owned());
                    }
                }
            }
        }
    }

    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let entry_id = format!("{:08x}", (now_ms as u64 ^ 0x5a5a_c3c3) & 0xffff_ffff);
    let timestamp = format_unix_ms_iso8601(now_ms as u64);

    let trimmed_name = new_name.trim();
    let entry = serde_json::json!({
        "type": "session_info",
        "id": entry_id,
        "parentId": last_id,
        "timestamp": timestamp,
        "name": trimmed_name,
    });

    let encoded = serde_json::to_string(&entry)
        .map_err(|e| format!("Failed to encode session_info entry: {e}"))?;

    let mut file = OpenOptions::new()
        .append(true)
        .open(&target)
        .map_err(|e| format!("Could not open session file for update: {e}"))?;
    file.write_all(encoded.as_bytes())
        .and_then(|_| file.write_all(b"\n"))
        .and_then(|_| file.flush())
        .map_err(|e| format!("Failed writing session name: {e}"))?;

    Ok(())
}

fn delete_session_inner(raw_path: &str) -> Result<(), String> {
    let root = resolve_sessions_root();
    delete_session_in_root(raw_path, &root)
}

fn delete_session_in_root(raw_path: &str, root: &Path) -> Result<(), String> {
    let target = validate_session_file_in_root(raw_path, root)?;
    fs::remove_file(&target).map_err(|e| format!("Failed to delete session file: {e}"))
}

/// Ensures `raw_path` is an existing `.jsonl` file inside Pi's sessions directory.
fn validate_session_file_in_root(raw_path: &str, root: &Path) -> Result<PathBuf, String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err("Session path cannot be empty.".to_owned());
    }
    let candidate = PathBuf::from(trimmed);
    if candidate.extension().and_then(|e| e.to_str()) != Some("jsonl") {
        return Err("Refusing to modify non-JSONL file.".to_owned());
    }
    let canonical = fs::canonicalize(&candidate)
        .map_err(|e| format!("Session file not found: {e}"))?;
    let canonical_root = fs::canonicalize(root)
        .map_err(|e| format!("Sessions directory unavailable: {e}"))?;
    if !canonical.starts_with(&canonical_root) {
        return Err("Session file is outside Pi's sessions directory.".to_owned());
    }
    Ok(canonical)
}

fn extract_message_text(content: Option<&Value>) -> Option<String> {
    let val = content?;
    if let Some(s) = val.as_str() {
        return Some(s.to_owned());
    }
    if let Some(arr) = val.as_array() {
        let mut parts = Vec::new();
        for block in arr {
            if block.get("type").and_then(Value::as_str) == Some("text") {
                if let Some(t) = block.get("text").and_then(Value::as_str) {
                    if !t.trim().is_empty() {
                        parts.push(t);
                    }
                }
            }
        }
        if !parts.is_empty() {
            return Some(parts.join(" "));
        }
    }
    None
}

fn collapse_preview(raw: &str, max_chars: usize) -> String {
    let mut out = String::new();
    let mut prev_ws = false;
    let mut count = 0usize;
    for ch in raw.trim().chars() {
        if ch.is_whitespace() {
            if !prev_ws {
                out.push(' ');
                count += 1;
                prev_ws = true;
            }
        } else {
            out.push(ch);
            count += 1;
            prev_ws = false;
        }
        if count >= max_chars {
            out.push('…');
            break;
        }
    }
    out
}

/// Parses an ISO-8601 / RFC3339 UTC timestamp (`YYYY-MM-DDTHH:MM:SS(.fff)?Z`) to Unix milliseconds.
pub(crate) fn parse_iso8601_ms(s: &str) -> Option<f64> {
    let b = s.as_bytes();
    if b.len() < 19 {
        return None;
    }
    let year: i64 = s.get(0..4)?.parse().ok()?;
    let month: u32 = s.get(5..7)?.parse().ok()?;
    let day: u32 = s.get(8..10)?.parse().ok()?;
    let hour: u32 = s.get(11..13)?.parse().ok()?;
    let min: u32 = s.get(14..16)?.parse().ok()?;
    let sec: u32 = s.get(17..19)?.parse().ok()?;

    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || min > 59 || sec > 60 {
        return None;
    }

    let mut ms: u32 = 0;
    let rest = s.get(19..).unwrap_or("");
    if let Some(after_dot) = rest.strip_prefix('.') {
        let digits: String = after_dot.chars().take_while(|c| c.is_ascii_digit()).collect();
        if !digits.is_empty() {
            let padded = format!("{digits:0<3}");
            ms = padded[..3].parse().unwrap_or(0);
        }
    }

    let days = days_from_civil(year, month, day);
    let total_secs = days * 86_400 + (hour as i64) * 3600 + (min as i64) * 60 + (sec as i64);
    Some((total_secs as f64) * 1000.0 + (ms as f64))
}

fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = month as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + (day as u64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

fn format_unix_ms_iso8601(unix_ms: u64) -> String {
    let secs = (unix_ms / 1000) as i64;
    let ms = unix_ms % 1000;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let hour = rem / 3600;
    let min = (rem % 3600) / 60;
    let sec = rem % 60;
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{min:02}:{sec:02}.{ms:03}Z")
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    (year, m as u32, d as u32)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_cwd_like_pi() {
        assert_eq!(
            encode_cwd_dir_name("/Users/spike/github-repos/nsp"),
            "--Users-spike-github-repos-nsp--"
        );
        assert_eq!(
            encode_cwd_dir_name("C:\\work\\nsp"),
            "--C--work-nsp--"
        );
    }

    #[test]
    fn parses_iso8601_and_roundtrips() {
        let ms = parse_iso8601_ms("2026-12-18T11:52:31.916Z").expect("valid timestamp");
        assert_eq!(format_unix_ms_iso8601(ms as u64), "2026-12-18T11:52:31.916Z");
    }

    #[test]
    fn scans_only_explicitly_added_projects() {
        let base = env::temp_dir().join(format!("nsp-explicit-only-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let root = base.join("sessions");
        let added_proj = base.join("proj-added");
        let unadded_proj = base.join("proj-unadded");
        fs::create_dir_all(&added_proj).unwrap();
        fs::create_dir_all(&unadded_proj).unwrap();

        let added_canon = fs::canonicalize(&added_proj).unwrap();
        let unadded_canon = fs::canonicalize(&unadded_proj).unwrap();

        // Write sessions for both projects under `root`.
        let added_dir = root.join(encode_cwd_dir_name(&added_canon.to_string_lossy()));
        let unadded_dir = root.join(encode_cwd_dir_name(&unadded_canon.to_string_lossy()));
        fs::create_dir_all(&added_dir).unwrap();
        fs::create_dir_all(&unadded_dir).unwrap();

        fs::write(
            added_dir.join("2026-12-18T10-00-00-000Z_s1.jsonl"),
            format!(
                "{{\"type\":\"session\",\"version\":3,\"id\":\"s1\",\"timestamp\":\"2026-12-18T10:00:00.000Z\",\"cwd\":\"{}\"}}\n\
                 {{\"type\":\"message\",\"id\":\"m1\",\"parentId\":null,\"timestamp\":\"2026-12-18T10:00:01.000Z\",\"message\":{{\"role\":\"user\",\"content\":\"Hello added\",\"timestamp\":1797588001000}}}}\n",
                added_canon.display()
            ),
        )
        .unwrap();
        fs::write(
            unadded_dir.join("2026-12-18T10-00-00-000Z_s2.jsonl"),
            format!(
                "{{\"type\":\"session\",\"version\":3,\"id\":\"s2\",\"timestamp\":\"2026-12-18T10:00:00.000Z\",\"cwd\":\"{}\"}}\n",
                unadded_canon.display()
            ),
        )
        .unwrap();

        // Empty list returns zero projects.
        assert!(scan_projects_in_root(&[], &[], false, &root).is_empty());

        // Passing only `added_proj` ignores `unadded_proj`.
        let groups = scan_projects_in_root(
            &[added_canon.to_string_lossy().into_owned()],
            &[added_canon.to_string_lossy().into_owned()],
            false,
            &root,
        );
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].name, "proj-added");
        assert_eq!(groups[0].sessions.len(), 1);
        assert_eq!(groups[0].sessions[0].first_message, "Hello added");

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn parses_session_metadata_and_latest_name() {
        let dir = env::temp_dir().join(format!("nsp-session-test-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let file_path = dir.join("2026-12-18T10-00-00-000Z_abc-123.jsonl");
        let content = [
            r#"{"type":"session","version":3,"id":"abc-123","timestamp":"2026-12-18T10:00:00.000Z","cwd":"/tmp"}"#,
            r#"{"type":"message","id":"m0","parentId":null,"timestamp":"2026-12-18T10:00:01.000Z","message":{"role":"system","content":"sys","timestamp":1797588001000}}"#,
            r#"{"type":"message","id":"m1","parentId":"m0","timestamp":"2026-12-18T10:00:02.000Z","message":{"role":"user","content":[{"type":"text","text":"Fix   sidebar\nlayout"}],"timestamp":1797588002000}}"#,
            r#"{"type":"message","id":"m2","parentId":"m1","timestamp":"2026-12-18T10:00:05.000Z","message":{"role":"assistant","content":[{"type":"text","text":"Done!"}],"timestamp":1797588005000}}"#,
            r#"{"type":"session_info","id":"s1","parentId":"m2","timestamp":"2026-12-18T10:00:06.000Z","name":"Sidebar redesign"}"#,
        ]
        .join("\n");
        fs::write(&file_path, format!("{content}\n")).expect("write fixture");

        let parsed = parse_session_file(&file_path).expect("parsed summary");
        assert_eq!(parsed.id, "abc-123");
        assert_eq!(parsed.cwd, "/tmp");
        assert_eq!(parsed.name.as_deref(), Some("Sidebar redesign"));
        assert_eq!(parsed.first_message, "Fix sidebar layout");
        assert_eq!(parsed.message_count, 2);
        assert_eq!(parsed.modified_ms, 1797588005000.0);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn renames_and_deletes_session_confined_to_root() {
        let root = env::temp_dir().join(format!("nsp-sessions-root-{}", std::process::id()));
        let sub = root.join("--tmp--");
        let _ = fs::create_dir_all(&sub);
        let file_path = sub.join("2026-12-18T11-00-00-000Z_def-456.jsonl");
        let initial = [
            r#"{"type":"session","version":3,"id":"def-456","timestamp":"2026-12-18T11:00:00.000Z","cwd":"/tmp"}"#,
            r#"{"type":"message","id":"u1","parentId":null,"timestamp":"2026-12-18T11:00:01.000Z","message":{"role":"user","content":"Hello","timestamp":1797591601000}}"#,
        ]
        .join("\n");
        fs::write(&file_path, format!("{initial}\n")).expect("write fixture");

        rename_session_in_root(&file_path.to_string_lossy(), "Renamed thread", &root)
            .expect("rename inside root");
        let updated = parse_session_file(&file_path).expect("re-parse");
        assert_eq!(updated.name.as_deref(), Some("Renamed thread"));

        let outside = env::temp_dir().join(format!("nsp-outside-{}.jsonl", std::process::id()));
        fs::write(&outside, "{}\n").expect("write outside");
        let err = delete_session_in_root(&outside.to_string_lossy(), &root).unwrap_err();
        assert!(err.contains("outside Pi's sessions directory"));
        let _ = fs::remove_file(&outside);

        delete_session_in_root(&file_path.to_string_lossy(), &root).expect("delete inside root");
        assert!(!file_path.exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn refuses_deleting_outside_sessions_root() {
        let err = delete_session_inner("/tmp/not-a-pi-session.txt").unwrap_err();
        assert!(err.contains("non-JSONL"));
    }

    #[test]
    fn syncs_known_projects_registry_atomically_and_deduplicates() {
        let base = env::temp_dir().join(format!("nsp-known-projects-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let proj_a = base.join("alpha");
        let proj_b = base.join("beta");
        fs::create_dir_all(&proj_a).unwrap();
        fs::create_dir_all(&proj_b).unwrap();

        let agent = base.join("agent");
        let a_str = proj_a.to_string_lossy().into_owned();
        let b_str = proj_b.to_string_lossy().into_owned();
        sync_known_projects_in(&agent, &[a_str.clone(), b_str.clone(), a_str]).unwrap();

        let raw = fs::read_to_string(agent.join("nsp").join("projects.json")).unwrap();
        let parsed: Value = serde_json::from_str(&raw).unwrap();
        let arr = parsed.get("projects").and_then(Value::as_array).unwrap();
        assert_eq!(arr.len(), 2);

        let _ = fs::remove_dir_all(&base);
    }
}
