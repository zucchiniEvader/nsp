//! Cross-session persistent Memory system (`MEMORY.md` index + topic notes + `AGENTS.md` rules)
//! and offline "Dreaming" consolidation runner, modeled after Anthropic's agent memory architecture.
//!
//! Layout under `<agent-dir>/nsp/`:
//! - `runtime/nsp-bridge.ts`: auto-synced Pi extension passed via `-e` to inject `MEMORY.md`
//!   and expose `memory_*` tools across all project sessions and the Bot.
//! - `memory/global/{MEMORY.md, notes/*.md, dream-log.json}`
//! - `memory/projects/--<encoded-cwd>--/{meta.json, MEMORY.md, notes/*.md, dream-log.json}`

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::packages::{resolve_agent_dir, strip_ansi};
use crate::sessions::{encode_cwd_dir_name, resolve_sessions_root};
use crate::skills::ensure_builtin_skills_in;
use crate::workspace::{enriched_child_path, find_pi_binary, validate_directory_inner};

/// Soft/hard context-injection ceiling for `MEMORY.md`, matching Claude Code's 200-line / 25 KB rule.
pub const MEMORY_MAX_LINES: u32 = 200;
pub const MEMORY_MAX_BYTES: u32 = 25 * 1024;

const NSP_BRIDGE_EXTENSION_SOURCE: &str = include_str!("nsp_bridge_extension.mjs");
const NSP_DISPATCH_RUNNER_SOURCE: &str = include_str!("nsp_dispatch_runner.mjs");
const VALID_CATEGORIES: &[&str] = &["user", "feedback", "project", "reference", "general"];

/// Lightweight summary of one topic note stored in `<scope>/notes/<slug>.md`.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct MemoryNoteSummary {
    pub slug: String,
    pub path: String,
    pub title: String,
    pub category: String,
    pub summary: String,
    pub updated_ms: f64,
    pub line_count: u32,
    pub byte_size: u32,
}

/// Full contents and metadata of one topic note.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct MemoryNoteDetail {
    pub slug: String,
    pub path: String,
    pub title: String,
    pub category: String,
    pub description: String,
    pub body: String,
    pub raw_content: String,
    pub updated_ms: f64,
    pub line_count: u32,
    pub byte_size: u32,
}

/// Human-authored static instruction file discovered by Pi (`AGENTS.md`, `AGENTS.override.md`, or `CLAUDE.md`).
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct InstructionFileInfo {
    pub kind: String,
    pub path: String,
    pub exists: bool,
    pub content: String,
    pub line_count: u32,
    pub byte_size: u32,
    pub updated_ms: f64,
}

/// Recorded metadata from the latest offline Dreaming pass for a scope.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsObject)]
pub struct DreamRecord {
    pub timestamp_ms: f64,
    pub scope: String,
    pub status: String,
    pub summary: String,
    pub sessions_scanned: u32,
    pub notes_before: u32,
    pub notes_after: u32,
    pub index_lines: u32,
    pub duration_ms: u32,
}

/// Complete snapshot of one memory scope (`"global"` or `"project"`).
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct MemoryScopeSnapshot {
    pub scope: String,
    pub project_path: Option<String>,
    pub project_name: Option<String>,
    pub dir_path: String,
    pub index_path: String,
    pub index_content: String,
    pub index_lines: u32,
    pub index_bytes: u32,
    pub max_lines: u32,
    pub max_bytes: u32,
    pub over_budget: bool,
    pub notes: Vec<MemoryNoteSummary>,
    pub instructions: InstructionFileInfo,
    pub last_dream: Option<DreamRecord>,
    pub recent_session_count: u32,
}

/// Per-project quick stats returned in [`MemoryOverview`].
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct ProjectMemoryStat {
    pub project_path: String,
    pub note_count: u32,
    pub index_lines: u32,
    pub over_budget: bool,
}

/// Fast global + per-project overview for the Sidebar badge and left scope rail.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct MemoryOverview {
    pub memory_root: String,
    pub bridge_extension_path: String,
    pub global_note_count: u32,
    pub global_index_lines: u32,
    pub global_over_budget: bool,
    pub total_notes: u32,
    pub over_budget_scopes: u32,
    pub projects: Vec<ProjectMemoryStat>,
}

/// Result of running a background Dream consolidation pass.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct DreamRunResult {
    pub ok: bool,
    pub record: Option<DreamRecord>,
    pub output: String,
    pub error: Option<String>,
}

/// Resolves `<agent-dir>/nsp/memory`.
pub(crate) fn resolve_memory_root() -> PathBuf {
    resolve_agent_dir().join("nsp").join("memory")
}

/// Ensures `<agent-dir>/nsp/runtime/nsp-bridge.ts` exists and matches the bundled extension source.
pub(crate) fn ensure_bridge_extension() -> Result<PathBuf, String> {
    let agent_dir = resolve_agent_dir();
    ensure_bridge_extension_in(&agent_dir)
}

fn ensure_bridge_extension_in(agent_dir: &Path) -> Result<PathBuf, String> {
    let runtime_dir = agent_dir.join("nsp").join("runtime");
    fs::create_dir_all(&runtime_dir)
        .map_err(|e| format!("Failed creating NSP runtime directory: {e}"))?;
    let bridge_path = runtime_dir.join("nsp-bridge.mjs");
    let needs_write = match fs::read_to_string(&bridge_path) {
        Ok(existing) => existing != NSP_BRIDGE_EXTENSION_SOURCE,
        Err(_) => true,
    };
    if needs_write {
        atomic_write(&bridge_path, NSP_BRIDGE_EXTENSION_SOURCE)?;
    }
    let runner_path = runtime_dir.join("nsp-dispatch-runner.mjs");
    let runner_needs_write = match fs::read_to_string(&runner_path) {
        Ok(existing) => existing != NSP_DISPATCH_RUNNER_SOURCE,
        Err(_) => true,
    };
    if runner_needs_write {
        atomic_write(&runner_path, NSP_DISPATCH_RUNNER_SOURCE)?;
    }
    Ok(bridge_path)
}

/// Native Memory manager exposed to TSX (`import { Memory } from "nsp-native"`).
#[module]
pub struct Memory;

#[module]
impl Memory {
    /// Returns the resolved memory root and ensures the Pi bridge extension is up to date.
    pub async fn overview(project_paths: Vec<String>) -> MemoryOverview {
        let (tx, rx) = async_channel::bounded::<MemoryOverview>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let result = build_overview_in(&agent_dir, &project_paths);
            let _ = tx.send_blocking(result);
        });
        rx.recv().await.unwrap_or_else(|_| MemoryOverview {
            memory_root: resolve_memory_root().to_string_lossy().into_owned(),
            bridge_extension_path: String::new(),
            global_note_count: 0,
            global_index_lines: 0,
            global_over_budget: false,
            total_notes: 0,
            over_budget_scopes: 0,
            projects: Vec::new(),
        })
    }

    /// Loads `MEMORY.md`, all topic notes, static `AGENTS.md` / `CLAUDE.md`, and last Dream record.
    pub async fn load_scope(
        scope: String,
        project_path: Option<String>,
    ) -> Result<MemoryScopeSnapshot, String> {
        let (tx, rx) = async_channel::bounded::<Result<MemoryScopeSnapshot, String>>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let sessions_root = resolve_sessions_root();
            let res = load_scope_in(&agent_dir, &sessions_root, &scope, project_path.as_deref());
            let _ = tx.send_blocking(res);
        });
        rx.recv()
            .await
            .unwrap_or_else(|_| Err("Memory worker terminated unexpectedly.".to_owned()))
    }

    /// Atomically saves `MEMORY.md` for the chosen scope and returns the refreshed snapshot.
    pub async fn save_index(
        scope: String,
        project_path: Option<String>,
        content: String,
    ) -> Result<MemoryScopeSnapshot, String> {
        let (tx, rx) = async_channel::bounded::<Result<MemoryScopeSnapshot, String>>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let sessions_root = resolve_sessions_root();
            let res = save_index_in(
                &agent_dir,
                &sessions_root,
                &scope,
                project_path.as_deref(),
                &content,
            );
            let _ = tx.send_blocking(res);
        });
        rx.recv()
            .await
            .unwrap_or_else(|_| Err("Memory worker terminated unexpectedly.".to_owned()))
    }

    /// Reads one topic note's full content and parsed metadata.
    pub async fn read_note(
        scope: String,
        project_path: Option<String>,
        slug: String,
    ) -> Result<MemoryNoteDetail, String> {
        let (tx, rx) = async_channel::bounded::<Result<MemoryNoteDetail, String>>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let res = read_note_in(&agent_dir, &scope, project_path.as_deref(), &slug);
            let _ = tx.send_blocking(res);
        });
        rx.recv()
            .await
            .unwrap_or_else(|_| Err("Memory worker terminated unexpectedly.".to_owned()))
    }

    /// Creates or updates a structured topic note (with YAML frontmatter).
    pub async fn save_note(
        scope: String,
        project_path: Option<String>,
        slug: String,
        title: String,
        category: String,
        description: String,
        body: String,
    ) -> Result<MemoryNoteDetail, String> {
        let (tx, rx) = async_channel::bounded::<Result<MemoryNoteDetail, String>>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let res = save_note_in(
                &agent_dir,
                &scope,
                project_path.as_deref(),
                &slug,
                &title,
                &category,
                &description,
                &body,
            );
            let _ = tx.send_blocking(res);
        });
        rx.recv()
            .await
            .unwrap_or_else(|_| Err("Memory worker terminated unexpectedly.".to_owned()))
    }

    /// Deletes a topic note from disk (confined strictly to `<scope>/notes/`).
    pub async fn delete_note(
        scope: String,
        project_path: Option<String>,
        slug: String,
    ) -> Result<bool, String> {
        let (tx, rx) = async_channel::bounded::<Result<bool, String>>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let res = delete_note_in(&agent_dir, &scope, project_path.as_deref(), &slug);
            let _ = tx.send_blocking(res);
        });
        rx.recv()
            .await
            .unwrap_or_else(|_| Err("Memory worker terminated unexpectedly.".to_owned()))
    }

    /// Saves the static human-authored instruction file (`AGENTS.md` / `CLAUDE.md`) for the scope.
    pub async fn save_instructions(
        scope: String,
        project_path: Option<String>,
        content: String,
    ) -> Result<InstructionFileInfo, String> {
        let (tx, rx) = async_channel::bounded::<Result<InstructionFileInfo, String>>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let res = save_instructions_in(&agent_dir, &scope, project_path.as_deref(), &content);
            let _ = tx.send_blocking(res);
        });
        rx.recv()
            .await
            .unwrap_or_else(|_| Err("Memory worker terminated unexpectedly.".to_owned()))
    }

    /// Runs an offline "Dreaming" consolidation pass via `pi --print --no-session -e <bridge>`.
    pub async fn run_dream(
        scope: String,
        project_path: Option<String>,
        project_paths: Vec<String>,
    ) -> DreamRunResult {
        let (tx, rx) = async_channel::bounded::<DreamRunResult>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let sessions_root = resolve_sessions_root();
            let res = run_dream_in(
                &agent_dir,
                &sessions_root,
                &scope,
                project_path.as_deref(),
                &project_paths,
            );
            let _ = tx.send_blocking(res);
        });
        rx.recv().await.unwrap_or_else(|_| DreamRunResult {
            ok: false,
            record: None,
            output: String::new(),
            error: Some("Dream worker terminated unexpectedly.".to_owned()),
        })
    }
}

struct ResolvedScope {
    scope: String,
    dir: PathBuf,
    project_path: Option<String>,
    project_name: Option<String>,
}

fn resolve_scope_in(
    agent_dir: &Path,
    scope: &str,
    project_path: Option<&str>,
) -> Result<ResolvedScope, String> {
    let root = agent_dir.join("nsp").join("memory");
    match scope.trim().to_ascii_lowercase().as_str() {
        "global" => Ok(ResolvedScope {
            scope: "global".to_owned(),
            dir: root.join("global"),
            project_path: None,
            project_name: None,
        }),
        "project" => {
            let raw = project_path
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Project path is required for project memory scope.".to_owned())?;
            let canonical = match validate_directory_inner(raw) {
                Ok(info) => (info.path, info.name),
                Err(_) => {
                    let p = PathBuf::from(raw);
                    let name = p
                        .file_name()
                        .and_then(|s| s.to_str())
                        .unwrap_or(raw)
                        .to_owned();
                    (raw.to_owned(), name)
                }
            };
            let slug = encode_cwd_dir_name(&canonical.0);
            Ok(ResolvedScope {
                scope: "project".to_owned(),
                dir: root.join("projects").join(slug),
                project_path: Some(canonical.0),
                project_name: Some(canonical.1),
            })
        }
        other => Err(format!(
            "Unsupported memory scope `{other}`. Expected `global` or `project`."
        )),
    }
}

fn sanitize_slug(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().to_ascii_lowercase();
    let without_ext = trimmed.strip_suffix(".md").unwrap_or(&trimmed);
    let mut out = String::with_capacity(without_ext.len());
    let mut prev_dash = false;
    for ch in without_ext.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            out.push(ch);
            prev_dash = false;
        } else if ch.is_whitespace() || ch == '-' || ch == '/' || ch == '\\' {
            if !prev_dash && !out.is_empty() {
                out.push('-');
                prev_dash = true;
            }
        }
    }
    let cleaned = out.trim_matches(|c| c == '-' || c == '_');
    let bounded: String = cleaned.chars().take(64).collect();
    if bounded.is_empty() || bounded == "." || bounded == ".." {
        return Err(
            "Invalid note slug. Use letters, numbers, hyphens, or underscores.".to_owned(),
        );
    }
    Ok(bounded)
}

fn normalize_category(raw: &str) -> String {
    let lower = raw.trim().to_ascii_lowercase();
    if VALID_CATEGORIES.contains(&lower.as_str()) {
        lower
    } else {
        "general".to_owned()
    }
}

fn measure_text(content: &str) -> (u32, u32) {
    let bytes = content.len() as u32;
    let lines = if content.trim().is_empty() {
        0
    } else {
        content.lines().count() as u32
    };
    (lines, bytes)
}

fn is_over_budget(lines: u32, bytes: u32) -> bool {
    lines > MEMORY_MAX_LINES || bytes > MEMORY_MAX_BYTES
}

fn file_mtime_ms(path: &Path) -> f64 {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

pub(crate) fn now_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

/// Formats today's UTC date as `YYYY-MM-DD` without pulling in an external datetime crate.
fn today_iso_date() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let days = secs.div_euclid(86_400);
    // Howard Hinnant's civil_from_days algorithm.
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!("{year:04}-{m:02}-{d:02}")
}

pub(crate) fn atomic_write(path: &Path, content: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed creating directory `{}`: {e}", parent.display()))?;
    }
    let tmp_name = format!(
        ".{}.tmp.{}.{}",
        path.file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("memory"),
        std::process::id(),
        now_ms() as u64
    );
    let tmp_path = path.with_file_name(tmp_name);
    fs::write(&tmp_path, content)
        .map_err(|e| format!("Failed writing `{}`: {e}", tmp_path.display()))?;
    fs::rename(&tmp_path, path)
        .map_err(|e| format!("Failed finalizing `{}`: {e}", path.display()))?;
    Ok(())
}

fn touch_project_meta(scope: &ResolvedScope) {
    let Some(project_path) = scope.project_path.as_deref() else {
        return;
    };
    let meta = serde_json::json!({
        "path": project_path,
        "name": scope.project_name.as_deref().unwrap_or(project_path),
        "updatedMs": now_ms(),
    });
    if let Ok(serialized) = serde_json::to_string_pretty(&meta) {
        let _ = atomic_write(&scope.dir.join("meta.json"), &(serialized + "\n"));
    }
}

fn parse_frontmatter(raw: &str) -> (HashMap<String, String>, String) {
    let normalized = raw.replace("\r\n", "\n");
    if !normalized.starts_with("---\n") {
        return (HashMap::new(), normalized);
    }
    let rest = &normalized[4..];
    let Some(end_offset) = rest
        .find("\n---\n")
        .or_else(|| rest.ends_with("\n---").then(|| rest.len() - 4))
    else {
        return (HashMap::new(), normalized);
    };

    let block = &rest[..end_offset];
    let after_fence = &rest[end_offset + 4..];
    let body = after_fence
        .strip_prefix('\n')
        .unwrap_or(after_fence)
        .trim_start_matches('\n')
        .to_owned();

    let mut map = HashMap::new();
    for line in block.lines() {
        let Some((k, v)) = line.split_once(':') else {
            continue;
        };
        let key = k.trim().to_ascii_lowercase();
        let mut val = v.trim().to_owned();
        if (val.starts_with('"') && val.ends_with('"') && val.len() >= 2)
            || (val.starts_with('\'') && val.ends_with('\'') && val.len() >= 2)
        {
            val = val[1..val.len() - 1].replace("\\\"", "\"");
        }
        if !key.is_empty() && !val.is_empty() {
            map.insert(key, val);
        }
    }
    (map, body)
}

fn format_note_markdown(title: &str, category: &str, description: &str, body: &str) -> String {
    let normalized_body = body.replace("\r\n", "\n").trim().to_owned();
    let safe_title = title.trim().replace('"', "\\\"");
    let safe_desc = description.trim().replace('"', "\\\"");
    let cat = normalize_category(category);

    let mut lines = vec![
        "---".to_owned(),
        format!("title: \"{safe_title}\""),
        format!("category: {cat}"),
    ];
    if !safe_desc.is_empty() {
        lines.push(format!("description: \"{safe_desc}\""));
    }
    lines.push(format!("updated: {}", today_iso_date()));
    lines.push("---".to_owned());
    lines.push(String::new());
    if !normalized_body.is_empty() {
        lines.push(normalized_body);
    }
    lines.push(String::new());
    lines.join("\n")
}

fn parse_note_file(path: &Path, slug: &str) -> Option<(MemoryNoteSummary, MemoryNoteDetail)> {
    let raw = fs::read_to_string(path).ok()?;
    let (meta, body) = parse_frontmatter(&raw);
    let (line_count, byte_size) = measure_text(&raw);
    let updated_ms = file_mtime_ms(path);

    let title = meta
        .get("title")
        .cloned()
        .filter(|s| !s.is_empty())
        .or_else(|| {
            body.lines()
                .find(|l| l.trim_start().starts_with("# "))
                .map(|l| l.trim().trim_start_matches('#').trim().to_owned())
        })
        .unwrap_or_else(|| slug.to_owned());

    let category = meta
        .get("category")
        .or_else(|| meta.get("type"))
        .map(|s| normalize_category(s))
        .unwrap_or_else(|| "general".to_owned());

    let description = meta.get("description").cloned().unwrap_or_default();
    let summary = if !description.is_empty() {
        description.clone()
    } else {
        body.lines()
            .map(str::trim)
            .find(|l| !l.is_empty() && !l.starts_with('#'))
            .map(|l| truncate_chars(l, 140))
            .unwrap_or_default()
    };

    let path_str = path.to_string_lossy().into_owned();
    let summary_obj = MemoryNoteSummary {
        slug: slug.to_owned(),
        path: path_str.clone(),
        title: title.clone(),
        category: category.clone(),
        summary,
        updated_ms,
        line_count,
        byte_size,
    };
    let detail_obj = MemoryNoteDetail {
        slug: slug.to_owned(),
        path: path_str,
        title,
        category,
        description,
        body,
        raw_content: raw,
        updated_ms,
        line_count,
        byte_size,
    };
    Some((summary_obj, detail_obj))
}

fn list_notes_in(scope_dir: &Path) -> Vec<MemoryNoteSummary> {
    let notes_dir = scope_dir.join("notes");
    let Ok(entries) = fs::read_dir(&notes_dir) else {
        return Vec::new();
    };
    let mut notes = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        let Some(slug) = name.strip_suffix(".md") else {
            continue;
        };
        if let Some((summary, _)) = parse_note_file(&path, slug) {
            notes.push(summary);
        }
    }
    notes.sort_by(|a, b| {
        b.updated_ms
            .partial_cmp(&a.updated_ms)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.slug.cmp(&b.slug))
    });
    notes
}

fn discover_instructions_in(agent_dir: &Path, scope: &ResolvedScope) -> InstructionFileInfo {
    let base_dir = match scope.project_path.as_deref() {
        Some(p) => PathBuf::from(p),
        None => agent_dir.to_path_buf(),
    };
    let candidates = [
        "AGENTS.override.md",
        "AGENTS.md",
        "AGENTS.MD",
        "CLAUDE.md",
        "CLAUDE.MD",
    ];
    for name in candidates {
        let candidate = base_dir.join(name);
        if candidate.is_file() {
            let content = fs::read_to_string(&candidate).unwrap_or_default();
            let (line_count, byte_size) = measure_text(&content);
            return InstructionFileInfo {
                kind: name.to_owned(),
                path: candidate.to_string_lossy().into_owned(),
                exists: true,
                content,
                line_count,
                byte_size,
                updated_ms: file_mtime_ms(&candidate),
            };
        }
    }
    let default_path = base_dir.join("AGENTS.md");
    InstructionFileInfo {
        kind: "AGENTS.md".to_owned(),
        path: default_path.to_string_lossy().into_owned(),
        exists: false,
        content: String::new(),
        line_count: 0,
        byte_size: 0,
        updated_ms: 0.0,
    }
}

fn read_dream_record(scope_dir: &Path) -> Option<DreamRecord> {
    let raw = fs::read_to_string(scope_dir.join("dream-log.json")).ok()?;
    serde_json::from_str::<DreamRecord>(&raw).ok()
}

fn write_dream_record(scope_dir: &Path, record: &DreamRecord) -> Result<(), String> {
    let serialized = serde_json::to_string_pretty(record)
        .map_err(|e| format!("Failed serializing dream record: {e}"))?;
    atomic_write(&scope_dir.join("dream-log.json"), &(serialized + "\n"))
}

fn collect_session_files_for_cwd(sessions_root: &Path, cwd: &str) -> Vec<(PathBuf, f64)> {
    let mut files = Vec::new();
    let sub = sessions_root.join(encode_cwd_dir_name(cwd));
    if sub.is_dir() {
        if let Ok(entries) = fs::read_dir(&sub) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_file() && p.extension().and_then(|e| e.to_str()) == Some("jsonl") {
                    files.push((p.clone(), file_mtime_ms(&p)));
                }
            }
        }
    }
    // Also check flat `.jsonl` files directly in `sessions_root` (e.g. `PI_CODING_AGENT_SESSION_DIR` override).
    if let Ok(entries) = fs::read_dir(sessions_root) {
        for entry in entries.flatten() {
            let p = entry.path();
            if !p.is_file() || p.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                continue;
            }
            if session_file_matches_cwd(&p, cwd) {
                files.push((p.clone(), file_mtime_ms(&p)));
            }
        }
    }
    files.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    files
}

fn collect_all_recent_session_files(
    sessions_root: &Path,
    project_paths: &[String],
) -> Vec<(PathBuf, f64)> {
    let mut files = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for raw in project_paths {
        let canonical = validate_directory_inner(raw)
            .map(|d| d.path)
            .unwrap_or_else(|_| raw.clone());
        for (p, mtime) in collect_session_files_for_cwd(sessions_root, &canonical) {
            if seen.insert(p.clone()) {
                files.push((p, mtime));
            }
        }
    }
    files.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    files
}

fn session_file_matches_cwd(path: &Path, cwd: &str) -> bool {
    let Ok(file) = File::open(path) else {
        return false;
    };
    let mut reader = BufReader::new(file);
    let mut first_line = String::new();
    if reader.read_line(&mut first_line).ok().unwrap_or(0) == 0 {
        return false;
    }
    let Ok(val) = serde_json::from_str::<Value>(&first_line) else {
        return false;
    };
    val.get("cwd")
        .and_then(Value::as_str)
        .map(|s| s == cwd)
        .unwrap_or(false)
}

fn count_recent_sessions_for_scope(
    sessions_root: &Path,
    scope: &ResolvedScope,
    since_ms: f64,
) -> u32 {
    if let Some(cwd) = scope.project_path.as_deref() {
        return collect_session_files_for_cwd(sessions_root, cwd)
            .into_iter()
            .filter(|(_, mtime)| *mtime > since_ms)
            .count() as u32;
    }
    // Global scope: scan subdirectories & flat files under `sessions_root` modified since `since_ms`.
    let mut count = 0u32;
    let Ok(entries) = fs::read_dir(sessions_root) else {
        return 0;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_file() && p.extension().and_then(|e| e.to_str()) == Some("jsonl") {
            if file_mtime_ms(&p) > since_ms {
                count += 1;
            }
        } else if p.is_dir() {
            if let Ok(sub) = fs::read_dir(&p) {
                for item in sub.flatten() {
                    let sp = item.path();
                    if sp.is_file()
                        && sp.extension().and_then(|e| e.to_str()) == Some("jsonl")
                        && file_mtime_ms(&sp) > since_ms
                    {
                        count += 1;
                    }
                }
            }
        }
    }
    count
}

fn build_overview_in(agent_dir: &Path, project_paths: &[String]) -> MemoryOverview {
    let bridge_path = ensure_bridge_extension_in(agent_dir)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    let memory_root = agent_dir.join("nsp").join("memory");

    let global_dir = memory_root.join("global");
    let global_notes = list_notes_in(&global_dir);
    let global_index_raw = fs::read_to_string(global_dir.join("MEMORY.md")).unwrap_or_default();
    let (global_index_lines, global_index_bytes) = measure_text(&global_index_raw);
    let global_over_budget = is_over_budget(global_index_lines, global_index_bytes);

    let mut total_notes = global_notes.len() as u32;
    let mut over_budget_scopes = if global_over_budget { 1 } else { 0 };
    let mut projects = Vec::with_capacity(project_paths.len());

    for raw in project_paths {
        let Ok(resolved) = resolve_scope_in(agent_dir, "project", Some(raw)) else {
            continue;
        };
        let notes = list_notes_in(&resolved.dir);
        let idx_raw = fs::read_to_string(resolved.dir.join("MEMORY.md")).unwrap_or_default();
        let (idx_lines, idx_bytes) = measure_text(&idx_raw);
        let over = is_over_budget(idx_lines, idx_bytes);
        let note_count = notes.len() as u32;
        total_notes += note_count;
        if over {
            over_budget_scopes += 1;
        }
        projects.push(ProjectMemoryStat {
            project_path: resolved.project_path.unwrap_or_else(|| raw.clone()),
            note_count,
            index_lines: idx_lines,
            over_budget: over,
        });
    }

    MemoryOverview {
        memory_root: memory_root.to_string_lossy().into_owned(),
        bridge_extension_path: bridge_path,
        global_note_count: global_notes.len() as u32,
        global_index_lines,
        global_over_budget,
        total_notes,
        over_budget_scopes,
        projects,
    }
}

fn load_scope_in(
    agent_dir: &Path,
    sessions_root: &Path,
    scope: &str,
    project_path: Option<&str>,
) -> Result<MemoryScopeSnapshot, String> {
    let resolved = resolve_scope_in(agent_dir, scope, project_path)?;
    let index_path = resolved.dir.join("MEMORY.md");
    let index_content = fs::read_to_string(&index_path).unwrap_or_default();
    let (index_lines, index_bytes) = measure_text(&index_content);
    let notes = list_notes_in(&resolved.dir);
    let instructions = discover_instructions_in(agent_dir, &resolved);
    let last_dream = read_dream_record(&resolved.dir);
    let since_ms = last_dream.as_ref().map(|d| d.timestamp_ms).unwrap_or(0.0);
    let recent_session_count = count_recent_sessions_for_scope(sessions_root, &resolved, since_ms);

    Ok(MemoryScopeSnapshot {
        scope: resolved.scope,
        project_path: resolved.project_path,
        project_name: resolved.project_name,
        dir_path: resolved.dir.to_string_lossy().into_owned(),
        index_path: index_path.to_string_lossy().into_owned(),
        index_content,
        index_lines,
        index_bytes,
        max_lines: MEMORY_MAX_LINES,
        max_bytes: MEMORY_MAX_BYTES,
        over_budget: is_over_budget(index_lines, index_bytes),
        notes,
        instructions,
        last_dream,
        recent_session_count,
    })
}

fn save_index_in(
    agent_dir: &Path,
    sessions_root: &Path,
    scope: &str,
    project_path: Option<&str>,
    content: &str,
) -> Result<MemoryScopeSnapshot, String> {
    let resolved = resolve_scope_in(agent_dir, scope, project_path)?;
    let normalized = content.replace("\r\n", "\n");
    let final_content = if normalized.trim().is_empty() {
        String::new()
    } else {
        format!("{}\n", normalized.trim_end())
    };
    atomic_write(&resolved.dir.join("MEMORY.md"), &final_content)?;
    touch_project_meta(&resolved);
    load_scope_in(agent_dir, sessions_root, scope, project_path)
}

fn read_note_in(
    agent_dir: &Path,
    scope: &str,
    project_path: Option<&str>,
    slug: &str,
) -> Result<MemoryNoteDetail, String> {
    let resolved = resolve_scope_in(agent_dir, scope, project_path)?;
    let clean_slug = sanitize_slug(slug)?;
    let note_path = resolved.dir.join("notes").join(format!("{clean_slug}.md"));
    let (_, detail) = parse_note_file(&note_path, &clean_slug)
        .ok_or_else(|| format!("Memory note `{clean_slug}` not found."))?;
    Ok(detail)
}

#[allow(clippy::too_many_arguments)]
fn save_note_in(
    agent_dir: &Path,
    scope: &str,
    project_path: Option<&str>,
    slug: &str,
    title: &str,
    category: &str,
    description: &str,
    body: &str,
) -> Result<MemoryNoteDetail, String> {
    let resolved = resolve_scope_in(agent_dir, scope, project_path)?;
    let slug_source = if slug.trim().is_empty() { title } else { slug };
    let clean_slug = sanitize_slug(slug_source)?;
    let final_title = if title.trim().is_empty() {
        clean_slug.as_str()
    } else {
        title.trim()
    };
    let formatted = format_note_markdown(final_title, category, description, body);
    let note_path = resolved.dir.join("notes").join(format!("{clean_slug}.md"));
    atomic_write(&note_path, &formatted)?;
    touch_project_meta(&resolved);
    let (_, detail) = parse_note_file(&note_path, &clean_slug)
        .ok_or_else(|| "Failed to read saved memory note.".to_owned())?;
    Ok(detail)
}

fn delete_note_in(
    agent_dir: &Path,
    scope: &str,
    project_path: Option<&str>,
    slug: &str,
) -> Result<bool, String> {
    let resolved = resolve_scope_in(agent_dir, scope, project_path)?;
    let clean_slug = sanitize_slug(slug)?;
    let notes_dir = resolved.dir.join("notes");
    let note_path = notes_dir.join(format!("{clean_slug}.md"));
    if !note_path.exists() {
        return Ok(false);
    }
    // Extra safety confinement check before removal.
    let canonical_dir = fs::canonicalize(&notes_dir)
        .map_err(|e| format!("Failed resolving notes directory: {e}"))?;
    let canonical_file = fs::canonicalize(&note_path)
        .map_err(|e| format!("Failed resolving note file: {e}"))?;
    if !canonical_file.starts_with(&canonical_dir) {
        return Err("Refusing to delete file outside memory notes directory.".to_owned());
    }
    fs::remove_file(&canonical_file)
        .map_err(|e| format!("Failed deleting memory note `{clean_slug}`: {e}"))?;
    Ok(true)
}

fn save_instructions_in(
    agent_dir: &Path,
    scope: &str,
    project_path: Option<&str>,
    content: &str,
) -> Result<InstructionFileInfo, String> {
    let resolved = resolve_scope_in(agent_dir, scope, project_path)?;
    let existing = discover_instructions_in(agent_dir, &resolved);
    let target_path = PathBuf::from(&existing.path);
    let normalized = content.replace("\r\n", "\n");
    let final_content = if normalized.trim().is_empty() {
        String::new()
    } else {
        format!("{}\n", normalized.trim_end())
    };
    atomic_write(&target_path, &final_content)?;
    Ok(discover_instructions_in(agent_dir, &resolved))
}

/// Extracts compact conversation signals (user prompts + assistant conclusions) from a `.jsonl` session.
fn extract_session_digest(path: &Path, max_chars: usize) -> Option<String> {
    let file = File::open(path).ok()?;
    let reader = BufReader::new(file);
    let mut header_cwd = String::new();
    let mut session_name = String::new();
    let mut exchanges: Vec<String> = Vec::new();

    for line in reader.lines().map_while(Result::ok) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let entry_type = val.get("type").and_then(Value::as_str).unwrap_or("");
        match entry_type {
            "session" => {
                if let Some(cwd) = val.get("cwd").and_then(Value::as_str) {
                    header_cwd = cwd.to_owned();
                }
            }
            "session_info" => {
                if let Some(name) = val.get("name").and_then(Value::as_str) {
                    session_name = name.trim().to_owned();
                }
            }
            "message" => {
                let Some(msg) = val.get("message") else {
                    continue;
                };
                let role = msg.get("role").and_then(Value::as_str).unwrap_or("");
                if role != "user" && role != "assistant" {
                    continue;
                }
                let text = extract_message_text(msg.get("content"));
                let collapsed = collapse_ws(&text);
                if collapsed.is_empty() {
                    continue;
                }
                let label = if role == "user" { "User" } else { "Assistant" };
                exchanges.push(format!("{label}: {}", truncate_chars(&collapsed, 360)));
            }
            _ => {}
        }
    }

    if exchanges.is_empty() {
        return None;
    }

    // Keep most recent exchanges (plus the opening user message for context) within `max_chars`.
    let title = if !session_name.is_empty() {
        session_name
    } else {
        path.file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("session")
            .to_owned()
    };
    let mut out = format!("### Session: {title} ({header_cwd})\n");
    for line in exchanges.iter().take(16) {
        if out.len() + line.len() + 2 > max_chars {
            break;
        }
        out.push_str(line);
        out.push('\n');
    }
    Some(out)
}

fn extract_message_text(content: Option<&Value>) -> String {
    let Some(val) = content else {
        return String::new();
    };
    if let Some(s) = val.as_str() {
        return s.to_owned();
    }
    let Some(arr) = val.as_array() else {
        return String::new();
    };
    let mut parts = Vec::new();
    for block in arr {
        if block.get("type").and_then(Value::as_str) == Some("text") {
            if let Some(t) = block.get("text").and_then(Value::as_str) {
                parts.push(t);
            }
        }
    }
    parts.join("\n")
}

fn collapse_ws(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for (idx, ch) in s.chars().enumerate() {
        if idx >= max_chars {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

pub(crate) fn run_dream_in(
    agent_dir: &Path,
    sessions_root: &Path,
    scope: &str,
    project_path: Option<&str>,
    project_paths: &[String],
) -> DreamRunResult {
    let started = Instant::now();
    let resolved = match resolve_scope_in(agent_dir, scope, project_path) {
        Ok(r) => r,
        Err(err) => {
            return DreamRunResult {
                ok: false,
                record: None,
                output: String::new(),
                error: Some(err),
            };
        }
    };

    let bridge_path = match ensure_bridge_extension_in(agent_dir) {
        Ok(p) => p,
        Err(err) => {
            return DreamRunResult {
                ok: false,
                record: None,
                output: String::new(),
                error: Some(err),
            };
        }
    };

    let Some(binary) = find_pi_binary(None) else {
        return DreamRunResult {
            ok: false,
            record: None,
            output: String::new(),
            error: Some(
                "Could not find the `pi` CLI. Install Pi from https://pi.dev/ or add it to PATH."
                    .to_owned(),
            ),
        };
    };

    let notes_before_list = list_notes_in(&resolved.dir);
    let notes_before = notes_before_list.len() as u32;
    let index_before = fs::read_to_string(resolved.dir.join("MEMORY.md")).unwrap_or_default();

    // Gather recent session signals for this scope (capped to keep Dream runs fast & bounded).
    let session_files = match resolved.project_path.as_deref() {
        Some(cwd) => collect_session_files_for_cwd(sessions_root, cwd),
        None => collect_all_recent_session_files(sessions_root, project_paths),
    };

    let mut digests = Vec::new();
    let mut digest_bytes = 0usize;
    const MAX_DIGEST_BYTES: usize = 20 * 1024;
    for (path, _) in session_files.iter().take(12) {
        if digest_bytes >= MAX_DIGEST_BYTES {
            break;
        }
        if let Some(d) = extract_session_digest(path, 2_200) {
            digest_bytes += d.len();
            digests.push(d);
        }
    }
    let sessions_scanned = digests.len() as u32;

    // Assemble the 4-phase Anthropic Dreaming context piped over stdin.
    let scope_label = match resolved.project_name.as_deref() {
        Some(name) => format!("project `{name}` ({})", resolved.project_path.as_deref().unwrap_or("")),
        None => "global (cross-project)".to_owned(),
    };

    let mut stdin_payload = String::new();
    stdin_payload.push_str(&format!(
        "# NSP Memory Consolidation (Dreaming)\nToday: {}\nTarget scope: {} (`scope: \"{}\"`)\n\n",
        today_iso_date(),
        scope_label,
        resolved.scope
    ));
    stdin_payload.push_str("## Current MEMORY.md\n");
    if index_before.trim().is_empty() {
        stdin_payload.push_str("(empty)\n\n");
    } else {
        stdin_payload.push_str(&index_before);
        stdin_payload.push_str("\n\n");
    }
    stdin_payload.push_str("## Existing Topic Notes\n");
    if notes_before_list.is_empty() {
        stdin_payload.push_str("(none)\n\n");
    } else {
        for note in &notes_before_list {
            stdin_payload.push_str(&format!(
                "- `{}` [{}]: {} — {}\n",
                note.slug, note.category, note.title, note.summary
            ));
        }
        stdin_payload.push('\n');
    }
    stdin_payload.push_str("## Recent Session Transcripts\n");
    if digests.is_empty() {
        stdin_payload.push_str("(no recent sessions found — focus on deduplicating, tightening, and pruning existing memory files)\n");
    } else {
        for d in &digests {
            stdin_payload.push_str(d);
            stdin_payload.push('\n');
        }
    }

    let dream_instruction = format!(
        "Perform an offline memory consolidation pass (Dreaming) for scope `{}` using the `memory_read`, `memory_write`, and `memory_delete` tools.\n\
         1. Orientation: review the current MEMORY.md and topic notes above.\n\
         2. Signal extraction: distill durable user preferences, recurring corrections/feedback, verified architectural decisions, and key references from the recent transcripts.\n\
         3. Consolidation: merge duplicates, resolve contradictions in favor of the newest verified information, convert relative dates (\"yesterday\", \"last week\") to absolute YYYY-MM-DD dates (today is {}), and delete obsolete or merged topic notes.\n\
         4. Index pruning: update MEMORY.md (`target: \"index\"`, `scope: \"{}\"`) so it remains a crisp pointer index strictly under 200 lines and 25 KB.\n\
         Finally, reply with a concise 2-3 sentence summary of what changed.",
        resolved.scope,
        today_iso_date(),
        resolved.scope
    );

    let mut cmd = Command::new(&binary);
    cmd.arg("--print")
        .arg("--no-session")
        .arg("-e")
        .arg(&bridge_path);
    if let Ok(skills_root) = ensure_builtin_skills_in(agent_dir) {
        cmd.arg("--skill").arg(&skills_root);
        cmd.env("NSP_SKILLS_ROOT", &skills_root);
    }
    cmd.arg("--")
        .arg(&dream_instruction)
        .env("PATH", enriched_child_path())
        .env("NO_COLOR", "1")
        .env("FORCE_COLOR", "0")
        .env("NSP_AGENT_DIR", agent_dir)
        .env("NSP_MEMORY_ROOT", agent_dir.join("nsp").join("memory"))
        .env("NSP_BOT_ROOT", agent_dir.join("nsp").join("bot"))
        .env("NSP_SESSIONS_ROOT", sessions_root)
        .env("NSP_BRIDGE_PATH", &bridge_path)
        .env("NSP_PI_BIN", &binary)
        .env("NSP_DREAM_SCOPE", &resolved.scope)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    if let Some(cwd) = resolved.project_path.as_deref() {
        cmd.env("NSP_PROJECT_CWD", cwd);
        let p = Path::new(cwd);
        if p.is_dir() {
            cmd.current_dir(p);
        }
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            return DreamRunResult {
                ok: false,
                record: None,
                output: String::new(),
                error: Some(format!("Failed to launch Pi for dreaming: {err}")),
            };
        }
    };

    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(stdin_payload.as_bytes());
        let _ = stdin.flush();
    }

    let output = match child.wait_with_output() {
        Ok(o) => o,
        Err(err) => {
            return DreamRunResult {
                ok: false,
                record: None,
                output: String::new(),
                error: Some(format!("Dream consolidation process failed: {err}")),
            };
        }
    };

    let duration_ms = started.elapsed().as_millis().min(u32::MAX as u128) as u32;
    let stdout = strip_ansi(&String::from_utf8_lossy(&output.stdout))
        .trim()
        .to_owned();
    let stderr = strip_ansi(&String::from_utf8_lossy(&output.stderr))
        .trim()
        .to_owned();

    let notes_after = list_notes_in(&resolved.dir).len() as u32;
    let index_after_raw = fs::read_to_string(resolved.dir.join("MEMORY.md")).unwrap_or_default();
    let (index_lines, _) = measure_text(&index_after_raw);

    if output.status.success() {
        let summary = if !stdout.is_empty() {
            truncate_chars(&collapse_ws(&stdout), 320)
        } else {
            format!(
                "Consolidated memory across {sessions_scanned} session(s) ({notes_before} → {notes_after} notes, {index_lines} index lines)."
            )
        };
        let record = DreamRecord {
            timestamp_ms: now_ms(),
            scope: resolved
                .project_path
                .clone()
                .unwrap_or_else(|| "global".to_owned()),
            status: "ok".to_owned(),
            summary,
            sessions_scanned,
            notes_before,
            notes_after,
            index_lines,
            duration_ms,
        };
        let _ = write_dream_record(&resolved.dir, &record);
        touch_project_meta(&resolved);
        DreamRunResult {
            ok: true,
            record: Some(record),
            output: stdout,
            error: None,
        }
    } else {
        let err_msg = if !stderr.is_empty() {
            stderr.clone()
        } else if !stdout.is_empty() {
            stdout.clone()
        } else {
            format!(
                "Dream consolidation exited with status {}.",
                output.status.code().unwrap_or(-1)
            )
        };
        let record = DreamRecord {
            timestamp_ms: now_ms(),
            scope: resolved
                .project_path
                .clone()
                .unwrap_or_else(|| "global".to_owned()),
            status: "error".to_owned(),
            summary: truncate_chars(&err_msg, 240),
            sessions_scanned,
            notes_before,
            notes_after,
            index_lines,
            duration_ms,
        };
        let _ = write_dream_record(&resolved.dir, &record);
        DreamRunResult {
            ok: false,
            record: Some(record),
            output: stdout,
            error: Some(err_msg),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "nsp-memory-test-{label}-{}-{}",
            std::process::id(),
            now_ms() as u64
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn memory_index_notes_and_instructions_round_trip() {
        let agent = temp_dir("agent");
        let sessions = agent.join("sessions");
        let project = temp_dir("proj");
        let project_str = project.to_string_lossy().into_owned();

        // Ensure bridge extension writes cleanly and idempotently.
        let bridge = ensure_bridge_extension_in(&agent).unwrap();
        assert!(bridge.is_file());
        assert!(fs::read_to_string(&bridge)
            .unwrap()
            .contains("memory_write"));

        // Save global index & topic note.
        let snap = save_index_in(
            &agent,
            &sessions,
            "global",
            None,
            "# Global Memory\n- Prefer concise Chinese responses.\n",
        )
        .unwrap();
        assert_eq!(snap.index_lines, 2);
        assert!(!snap.over_budget);

        let note = save_note_in(
            &agent,
            "global",
            None,
            "",
            "UI Preferences",
            "user",
            "Eta square design rules",
            "Use 0px corners and semantic theme tokens.",
        )
        .unwrap();
        assert_eq!(note.slug, "ui-preferences");
        assert_eq!(note.category, "user");
        assert_eq!(note.title, "UI Preferences");
        assert!(note.raw_content.contains("category: user"));

        // Project scope stays isolated and never writes into project repo except explicit AGENTS.md.
        let proj_note = save_note_in(
            &agent,
            "project",
            Some(&project_str),
            "build-commands",
            "Build Commands",
            "project",
            "How to build & test",
            "Run `nsh check && nsh build && nsh test`.",
        )
        .unwrap();
        assert_eq!(proj_note.slug, "build-commands");
        assert!(!project.join(".pi").exists());

        // Overview counts both scopes cleanly.
        let overview = build_overview_in(&agent, &[project_str.clone()]);
        assert_eq!(overview.global_note_count, 1);
        assert_eq!(overview.total_notes, 2);
        assert_eq!(overview.projects.len(), 1);
        assert_eq!(overview.projects[0].note_count, 1);

        // Save & reload static AGENTS.md rules.
        let instr = save_instructions_in(
            &agent,
            "project",
            Some(&project_str),
            "# Project Rules\nAlways run tests.\n",
        )
        .unwrap();
        assert!(instr.exists);
        assert_eq!(instr.kind, "AGENTS.md");
        assert!(project.join("AGENTS.md").is_file());

        // Delete note works and rejects path traversal.
        assert!(delete_note_in(&agent, "project", Some(&project_str), "build-commands").unwrap());
        assert!(!delete_note_in(&agent, "project", Some(&project_str), "build-commands").unwrap());
        assert!(sanitize_slug("../../etc/passwd").is_ok()); // sanitized safely into `etc-passwd`
        assert_eq!(sanitize_slug("../../etc/passwd").unwrap(), "etc-passwd");
        assert!(sanitize_slug("   ").is_err());

        let _ = fs::remove_dir_all(&agent);
        let _ = fs::remove_dir_all(&project);
    }

    #[test]
    fn memory_budget_detection_matches_200_line_limit() {
        let agent = temp_dir("budget");
        let sessions = agent.join("sessions");
        let big = (0..205)
            .map(|i| format!("- memory entry {i}"))
            .collect::<Vec<_>>()
            .join("\n");
        let snap = save_index_in(&agent, &sessions, "global", None, &big).unwrap();
        assert_eq!(snap.index_lines, 205);
        assert!(snap.over_budget);

        let overview = build_overview_in(&agent, &[]);
        assert!(overview.global_over_budget);
        assert_eq!(overview.over_budget_scopes, 1);

        let _ = fs::remove_dir_all(&agent);
    }

    #[test]
    fn extract_session_digest_reads_user_and_assistant_turns() {
        let dir = temp_dir("digest");
        let file = dir.join("2026-12-18_s1.jsonl");
        let sample = concat!(
            "{\"type\":\"session\",\"id\":\"s1\",\"cwd\":\"/tmp/demo\"}\n",
            "{\"type\":\"session_info\",\"name\":\"Auth refactor\"}\n",
            "{\"type\":\"message\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"Always use Bun instead of npm.\"}]}}\n",
            "{\"type\":\"message\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"Noted, switched scripts to Bun.\"}]}}\n"
        );
        fs::write(&file, sample).unwrap();
        let digest = extract_session_digest(&file, 1000).unwrap();
        assert!(digest.contains("Auth refactor"));
        assert!(digest.contains("Always use Bun instead of npm."));
        assert!(digest.contains("Noted, switched scripts to Bun."));
        let _ = fs::remove_dir_all(&dir);
    }
}
