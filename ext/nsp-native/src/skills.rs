//! Agent Skills management and built-in skills bundling for NSP Desktop.
//!
//! Built-in skills are compiled into `nsp-native` via `include_str!`, materialized under
//! `<agent-dir>/nsp/skills/<skill-name>/SKILL.md`, and passed to every Pi process via `--skill`.
//!
//! External skills follow Pi 1.10.0's official Agent Skills discovery & `settings.json` contract:
//! - `~/.agents/skills/` (cross-agent global standard — primary external location)
//! - `~/.pi/agent/skills/` (Pi global skills directory)
//! - `<project>/.agents/skills/` and `<project>/.pi/skills/` (project-scoped skills)
//! - Custom paths listed in `~/.pi/agent/settings.json` or `<project>/.pi/settings.json` `"skills": [...]`
//! - Non-destructive enable/disable toggles using Pi's exact `-<path>` exclusion entries in `settings.json`

use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::packages::resolve_agent_dir;
use crate::workspace::{enriched_child_path, expand_tilde, home_dir, validate_directory_inner};

struct BuiltinSkillSpec {
    name: &'static str,
    description: &'static str,
    content: &'static str,
}

const BUILTIN_SKILLS: &[BuiltinSkillSpec] = &[
    BuiltinSkillSpec {
        name: "nsp-mcp",
        description: "Configure, add, inspect, authenticate, hot-reload, or remove MCP servers in NSP Desktop and Pi.",
        content: include_str!("../skills/nsp-mcp/SKILL.md"),
    },
    BuiltinSkillSpec {
        name: "nsp-sessions",
        description: "Search and inspect past conversation history across all NSP Desktop projects, or dispatch new persistent background sessions into any project.",
        content: include_str!("../skills/nsp-sessions/SKILL.md"),
    },
];

const MANIFEST_FILENAME: &str = ".nsp-manifest.json";
const MAX_NAME_LENGTH: usize = 64;
const MAX_DESCRIPTION_LENGTH: usize = 1024;
const MAX_COMPANION_FILES: usize = 30;

#[derive(Debug, Default, Serialize, Deserialize)]
struct BuiltinSkillsManifest {
    #[serde(default)]
    managed: Vec<String>,
}

/// Metadata describing one built-in skill bundled with NSP Desktop.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct BuiltinSkillInfo {
    pub name: String,
    pub description: String,
    pub file_path: String,
}

/// One custom mounted skill path from `settings.json`'s `"skills"` array.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct CustomSkillMount {
    pub entry: String,
    pub resolved_path: String,
    /// `"global"` | `"project"`.
    pub scope: String,
    pub exists: bool,
}

/// Resolved skill storage directories surfaced to the UI.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct SkillLocations {
    pub agents_global_dir: String,
    pub pi_global_dir: String,
    pub agents_project_dir: Option<String>,
    pub pi_project_dir: Option<String>,
    pub builtin_dir: String,
    pub custom_mounts: Vec<CustomSkillMount>,
}

/// One discovered Agent Skill across built-in, `.agents/skills`, `.pi/skills`, or custom mounts.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct SkillRecord {
    pub id: String,
    pub name: String,
    pub description: String,
    /// `"agents-global"` | `"pi-global"` | `"agents-project"` | `"pi-project"` | `"custom"` | `"builtin"`.
    pub source: String,
    /// `"global"` | `"project"` | `"builtin"`.
    pub scope: String,
    pub enabled: bool,
    pub disable_model_invocation: bool,
    pub file_path: String,
    pub base_dir: String,
    pub editable: bool,
    pub removable: bool,
    pub is_symlink: bool,
    pub mount_entry: Option<String>,
    pub companion_files: Vec<String>,
    pub warnings: Vec<String>,
}

/// Full readable/editable content of one skill.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct SkillDetail {
    pub record: SkillRecord,
    pub content: String,
}

/// Complete snapshot returned by `Skills.scan`.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct SkillsSnapshot {
    pub skills: Vec<SkillRecord>,
    pub locations: SkillLocations,
}

/// Outcome of any mutating skill operation (enable/disable, create, save, import, remove).
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct SkillActionResult {
    pub ok: bool,
    pub message: String,
    pub skill: Option<SkillRecord>,
    pub imported_count: u32,
    pub error: Option<String>,
}

/// Resolves `<agent-dir>/nsp/skills`.
pub(crate) fn resolve_builtin_skills_root() -> PathBuf {
    resolve_builtin_skills_root_in(&resolve_agent_dir())
}

pub(crate) fn resolve_builtin_skills_root_in(agent_dir: &Path) -> PathBuf {
    agent_dir.join("nsp").join("skills")
}

/// Resolves `~/.agents/skills` (honoring `NSP_AGENTS_SKILLS_DIR` override for isolated tests).
pub(crate) fn resolve_agents_global_skills_dir() -> PathBuf {
    if let Ok(custom) = env::var("NSP_AGENTS_SKILLS_DIR") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return expand_tilde(trimmed);
        }
    }
    home_dir()
        .unwrap_or_else(|| PathBuf::from("/"))
        .join(".agents")
        .join("skills")
}

/// Ensures all bundled NSP skills are synchronized under `<agent-dir>/nsp/skills`
/// and returns that root directory for passing to Pi via `--skill`.
pub(crate) fn ensure_builtin_skills() -> Result<PathBuf, String> {
    let agent_dir = resolve_agent_dir();
    ensure_builtin_skills_in(&agent_dir)
}

pub(crate) fn ensure_builtin_skills_in(agent_dir: &Path) -> Result<PathBuf, String> {
    let root = resolve_builtin_skills_root_in(agent_dir);
    fs::create_dir_all(&root)
        .map_err(|e| format!("Failed creating NSP built-in skills directory: {e}"))?;

    let manifest_path = root.join(MANIFEST_FILENAME);
    let previous_managed: Vec<String> = fs::read_to_string(&manifest_path)
        .ok()
        .and_then(|raw| serde_json::from_str::<BuiltinSkillsManifest>(&raw).ok())
        .map(|m| m.managed)
        .unwrap_or_default();

    let current_names: HashSet<&str> = BUILTIN_SKILLS.iter().map(|s| s.name).collect();

    for spec in BUILTIN_SKILLS {
        let skill_dir = root.join(spec.name);
        fs::create_dir_all(&skill_dir)
            .map_err(|e| format!("Failed creating built-in skill dir `{}`: {e}", spec.name))?;
        let skill_file = skill_dir.join("SKILL.md");
        let needs_write = match fs::read_to_string(&skill_file) {
            Ok(existing) => existing != spec.content,
            Err(_) => true,
        };
        if needs_write {
            atomic_write(&skill_file, spec.content)?;
        }
    }

    for old_name in &previous_managed {
        if current_names.contains(old_name.as_str()) {
            continue;
        }
        if !is_safe_skill_name(old_name) {
            continue;
        }
        let old_dir = root.join(old_name);
        if old_dir.is_dir() {
            let _ = fs::remove_dir_all(&old_dir);
        }
    }

    let next_managed: Vec<String> = BUILTIN_SKILLS.iter().map(|s| s.name.to_owned()).collect();
    if next_managed != previous_managed || !manifest_path.exists() {
        let serialized = serde_json::to_string_pretty(&BuiltinSkillsManifest {
            managed: next_managed,
        })
        .map_err(|e| format!("Failed serializing built-in skills manifest: {e}"))?;
        atomic_write(&manifest_path, &format!("{serialized}\n"))?;
    }

    Ok(root)
}

fn is_safe_skill_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_NAME_LENGTH
        && !name.starts_with('-')
        && !name.ends_with('-')
        && !name.contains("--")
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn to_posix(p: &Path) -> String {
    p.to_string_lossy().replace('\\', "/")
}

fn atomic_write(path: &Path, content: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed creating directory {}: {e}", parent.display()))?;
    }
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = path.with_extension(format!("tmp.{}.{unique}", std::process::id()));
    fs::write(&tmp, content)
        .map_err(|e| format!("Failed writing temporary skill file {}: {e}", tmp.display()))?;
    fs::rename(&tmp, path)
        .map_err(|e| format!("Failed replacing skill file {}: {e}", path.display()))?;
    Ok(())
}

/// Native Skills manager exposed to TSX (`import { Skills } from "nsp-native"`).
#[module]
pub struct Skills;

#[module]
impl Skills {
    /// Ensures built-in skills are deployed and returns their metadata.
    pub fn list_builtin() -> Vec<BuiltinSkillInfo> {
        let root = ensure_builtin_skills().unwrap_or_else(|_| resolve_builtin_skills_root());
        BUILTIN_SKILLS
            .iter()
            .map(|spec| BuiltinSkillInfo {
                name: spec.name.to_owned(),
                description: spec.description.to_owned(),
                file_path: root
                    .join(spec.name)
                    .join("SKILL.md")
                    .to_string_lossy()
                    .into_owned(),
            })
            .collect()
    }

    /// Returns the resolved `<agent-dir>/nsp/skills` directory path.
    pub fn skills_root() -> String {
        resolve_builtin_skills_root().to_string_lossy().into_owned()
    }

    /// Scans all Agent Skills across `~/.agents/skills`, `~/.pi/agent/skills`, project `.agents/skills`
    /// & `.pi/skills`, custom `settings.json` mounts, and NSP built-in skills.
    pub async fn scan(cwd: Option<String>) -> SkillsSnapshot {
        let (tx, rx) = async_channel::bounded::<SkillsSnapshot>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let agents_global = resolve_agents_global_skills_dir();
            let snap = scan_skills_in(&agent_dir, &agents_global, cwd.as_deref());
            let _ = tx.send_blocking(snap);
        });
        rx.recv().await.unwrap_or_else(|_| SkillsSnapshot {
            skills: Vec::new(),
            locations: SkillLocations {
                agents_global_dir: resolve_agents_global_skills_dir()
                    .to_string_lossy()
                    .into_owned(),
                pi_global_dir: resolve_agent_dir()
                    .join("skills")
                    .to_string_lossy()
                    .into_owned(),
                agents_project_dir: None,
                pi_project_dir: None,
                builtin_dir: resolve_builtin_skills_root()
                    .to_string_lossy()
                    .into_owned(),
                custom_mounts: Vec::new(),
            },
        })
    }

    /// Reads the full raw `SKILL.md` content for a discovered skill.
    pub async fn read(file_path: String, cwd: Option<String>) -> Result<SkillDetail, String> {
        let (tx, rx) = async_channel::bounded::<Result<SkillDetail, String>>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let agents_global = resolve_agents_global_skills_dir();
            let res = read_skill_in(&agent_dir, &agents_global, &file_path, cwd.as_deref());
            let _ = tx.send_blocking(res);
        });
        rx.recv()
            .await
            .unwrap_or_else(|_| Err("Skills reader terminated unexpectedly.".to_owned()))
    }

    /// Enables or disables a skill non-destructively using Pi's native `settings.json`
    /// `skills` `-<path>` exclusion rules.
    pub async fn set_enabled(
        file_path: String,
        scope: String,
        enabled: bool,
        cwd: Option<String>,
    ) -> SkillActionResult {
        let (tx, rx) = async_channel::bounded::<SkillActionResult>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let agents_global = resolve_agents_global_skills_dir();
            let res = set_skill_enabled_in(
                &agent_dir,
                &agents_global,
                &file_path,
                &scope,
                enabled,
                cwd.as_deref(),
            );
            let _ = tx.send_blocking(res);
        });
        rx.recv().await.unwrap_or_else(|_| action_err("Skill worker terminated unexpectedly."))
    }

    /// Saves edited `SKILL.md` content for a non-builtin skill.
    pub async fn save_content(
        file_path: String,
        content: String,
        cwd: Option<String>,
    ) -> SkillActionResult {
        let (tx, rx) = async_channel::bounded::<SkillActionResult>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let agents_global = resolve_agents_global_skills_dir();
            let res = save_skill_content_in(
                &agent_dir,
                &agents_global,
                &file_path,
                &content,
                cwd.as_deref(),
            );
            let _ = tx.send_blocking(res);
        });
        rx.recv().await.unwrap_or_else(|_| action_err("Skill worker terminated unexpectedly."))
    }

    /// Creates a new valid Agent Skill directory + `SKILL.md` under the chosen target directory
    /// (`"agents-global"` default `~/.agents/skills`, `"pi-global"`, `"agents-project"`, `"pi-project"`).
    pub async fn create_skill(
        name: String,
        description: String,
        body: String,
        target: String,
        cwd: Option<String>,
    ) -> SkillActionResult {
        let (tx, rx) = async_channel::bounded::<SkillActionResult>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let agents_global = resolve_agents_global_skills_dir();
            let res = create_skill_in(
                &agent_dir,
                &agents_global,
                &name,
                &description,
                &body,
                &target,
                cwd.as_deref(),
            );
            let _ = tx.send_blocking(res);
        });
        rx.recv().await.unwrap_or_else(|_| action_err("Skill worker terminated unexpectedly."))
    }

    /// Imports an external local folder either by copying discovered skill directories into a
    /// managed skills folder (`mode = "copy"`) or mounting the path directly in `settings.json`
    /// (`mode = "link"`).
    pub async fn import_local(
        source_path: String,
        mode: String,
        target: String,
        cwd: Option<String>,
    ) -> SkillActionResult {
        let (tx, rx) = async_channel::bounded::<SkillActionResult>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let agents_global = resolve_agents_global_skills_dir();
            let res = import_local_in(
                &agent_dir,
                &agents_global,
                &source_path,
                &mode,
                &target,
                cwd.as_deref(),
            );
            let _ = tx.send_blocking(res);
        });
        rx.recv().await.unwrap_or_else(|_| action_err("Skill worker terminated unexpectedly."))
    }

    /// Shallow-clones a Git/GitHub repository (`owner/repo`, `https://github.com/owner/repo`,
    /// or `/tree/<branch>/<subpath>`) and imports all discovered `SKILL.md` directories into `target`.
    pub async fn import_git(
        repo_url: String,
        target: String,
        cwd: Option<String>,
    ) -> SkillActionResult {
        let (tx, rx) = async_channel::bounded::<SkillActionResult>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let agents_global = resolve_agents_global_skills_dir();
            let res = import_git_in(
                &agent_dir,
                &agents_global,
                &repo_url,
                &target,
                cwd.as_deref(),
            );
            let _ = tx.send_blocking(res);
        });
        rx.recv().await.unwrap_or_else(|_| action_err("Skill worker terminated unexpectedly."))
    }

    /// Removes a user/project skill (unlinking symlinks without touching external targets)
    /// or unmounts a custom `settings.json` mount entry without deleting files on disk.
    pub async fn remove_skill(
        file_path: String,
        source: String,
        mount_entry: Option<String>,
        cwd: Option<String>,
    ) -> SkillActionResult {
        let (tx, rx) = async_channel::bounded::<SkillActionResult>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let agents_global = resolve_agents_global_skills_dir();
            let res = remove_skill_in(
                &agent_dir,
                &agents_global,
                &file_path,
                &source,
                mount_entry.as_deref(),
                cwd.as_deref(),
            );
            let _ = tx.send_blocking(res);
        });
        rx.recv().await.unwrap_or_else(|_| action_err("Skill worker terminated unexpectedly."))
    }
}

fn action_err(msg: impl Into<String>) -> SkillActionResult {
    let err = msg.into();
    SkillActionResult {
        ok: false,
        message: String::new(),
        skill: None,
        imported_count: 0,
        error: Some(err),
    }
}

fn action_ok(
    message: impl Into<String>,
    skill: Option<SkillRecord>,
    imported_count: u32,
) -> SkillActionResult {
    SkillActionResult {
        ok: true,
        message: message.into(),
        skill,
        imported_count,
        error: None,
    }
}

// ---------------------------------------------------------------------------
// Settings JSON helpers (strictly preserving all unrelated fields)
// ---------------------------------------------------------------------------

fn read_settings_skill_entries(settings_path: &Path) -> Vec<String> {
    let Ok(raw) = fs::read_to_string(settings_path) else {
        return Vec::new();
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    val.get("skills")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned))
                .collect()
        })
        .unwrap_or_default()
}

fn mutate_settings_skills<F>(settings_path: &Path, mutator: F) -> Result<(), String>
where
    F: FnOnce(&mut Vec<String>),
{
    let mut root: Map<String, Value> = match fs::read_to_string(settings_path) {
        Ok(raw) if !raw.trim().is_empty() => serde_json::from_str::<Value>(&raw)
            .ok()
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default(),
        _ => Map::new(),
    };

    let mut entries: Vec<String> = root
        .get("skills")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();

    mutator(&mut entries);

    if entries.is_empty() {
        root.remove("skills");
    } else {
        root.insert(
            "skills".to_owned(),
            Value::Array(entries.into_iter().map(Value::String).collect()),
        );
    }

    let serialized = serde_json::to_string_pretty(&Value::Object(root))
        .map_err(|e| format!("Failed serializing settings.json: {e}"))?;
    atomic_write(settings_path, &(serialized + "\n"))
}

fn resolve_settings_entry_path(raw: &str, base_dir: &Path) -> PathBuf {
    let trimmed = raw.trim();
    let expanded = expand_tilde(trimmed);
    if expanded.is_absolute() {
        expanded
    } else {
        base_dir.join(expanded)
    }
}

fn normalize_exact_pattern(raw: &str) -> String {
    let stripped = raw
        .trim()
        .strip_prefix("./")
        .or_else(|| raw.trim().strip_prefix(".\\"))
        .unwrap_or(raw.trim());
    let expanded = expand_tilde(stripped);
    to_posix(&expanded)
}

fn path_matches_exact(file_path: &Path, pattern: &str, base_dir: &Path) -> bool {
    let norm_pat = normalize_exact_pattern(pattern);
    let file_posix = to_posix(file_path);
    let rel_file = file_path
        .strip_prefix(base_dir)
        .ok()
        .map(to_posix)
        .unwrap_or_default();
    if norm_pat == file_posix || (!rel_file.is_empty() && norm_pat == rel_file) {
        return true;
    }
    if file_path.file_name().and_then(|n| n.to_str()) == Some("SKILL.md") {
        if let Some(parent) = file_path.parent() {
            let parent_posix = to_posix(parent);
            let rel_parent = parent
                .strip_prefix(base_dir)
                .ok()
                .map(to_posix)
                .unwrap_or_default();
            if norm_pat == parent_posix || (!rel_parent.is_empty() && norm_pat == rel_parent) {
                return true;
            }
        }
    }
    false
}

/// Evaluates Pi 1.10.0's `isEnabledByOverrides` rules for one skill file path.
fn is_enabled_by_overrides(file_path: &Path, patterns: &[String], base_dir: &Path) -> bool {
    let mut enabled = true;
    let file_name = file_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("");
    let parent_name = file_path
        .parent()
        .and_then(|p| p.file_name())
        .and_then(|n| n.to_str())
        .unwrap_or("");

    // 1. `!pattern` excludes
    for pat in patterns {
        if let Some(excl) = pat.strip_prefix('!') {
            if path_matches_exact(file_path, excl, base_dir)
                || excl == file_name
                || (file_name == "SKILL.md" && excl == parent_name)
                || glob_simple_match(excl, &to_posix(file_path))
            {
                enabled = false;
            }
        }
    }
    // 2. `+path` force-includes
    for pat in patterns {
        if let Some(inc) = pat.strip_prefix('+') {
            if path_matches_exact(file_path, inc, base_dir) {
                enabled = true;
            }
        }
    }
    // 3. `-path` force-excludes (highest precedence)
    for pat in patterns {
        if let Some(excl) = pat.strip_prefix('-') {
            if path_matches_exact(file_path, excl, base_dir) {
                enabled = false;
            }
        }
    }
    enabled
}

fn glob_simple_match(pattern: &str, text: &str) -> bool {
    if !pattern.contains('*') {
        return false;
    }
    let parts: Vec<&str> = pattern.split('*').collect();
    let mut pos = 0usize;
    for (idx, part) in parts.iter().enumerate() {
        if part.is_empty() {
            continue;
        }
        if idx == 0 && !pattern.starts_with('*') {
            if !text.starts_with(part) {
                return false;
            }
            pos = part.len();
        } else if idx == parts.len() - 1 && !pattern.ends_with('*') {
            if !text[pos..].ends_with(part) {
                return false;
            }
            pos = text.len();
        } else if let Some(found) = text[pos..].find(part) {
            pos += found + part.len();
        } else {
            return false;
        }
    }
    true
}

// ---------------------------------------------------------------------------
// Frontmatter parsing & validation (matching Pi 1.10.0 Agent Skills spec)
// ---------------------------------------------------------------------------

struct ParsedSkillFrontmatter {
    name: Option<String>,
    description: String,
    disable_model_invocation: bool,
}

fn parse_skill_frontmatter(raw: &str) -> ParsedSkillFrontmatter {
    let normalized = raw.replace("\r\n", "\n");
    let stripped = normalized.strip_prefix('\u{feff}').unwrap_or(&normalized);
    if !stripped.starts_with("---\n") {
        return ParsedSkillFrontmatter {
            name: None,
            description: String::new(),
            disable_model_invocation: false,
        };
    }
    let rest = &stripped[4..];
    let end_idx = rest
        .find("\n---\n")
        .or_else(|| if rest.ends_with("\n---") { Some(rest.len() - 4) } else { None });
    let Some(end) = end_idx else {
        return ParsedSkillFrontmatter {
            name: None,
            description: String::new(),
            disable_model_invocation: false,
        };
    };

    let block = &rest[..end];
    let mut name: Option<String> = None;
    let mut description = String::new();
    let mut disable_model_invocation = false;

    let lines: Vec<&str> = block.lines().collect();
    let mut i = 0usize;
    while i < lines.len() {
        let line = lines[i];
        if let Some(colon) = line.find(':') {
            let key = line[..colon].trim().to_ascii_lowercase();
            let raw_val = line[colon + 1..].trim();
            // Handle YAML block scalar (`>` or `|`) for multi-line descriptions
            let val = if raw_val == ">" || raw_val == "|" || raw_val == ">-" || raw_val == "|-" {
                let mut collected = Vec::new();
                i += 1;
                while i < lines.len()
                    && (lines[i].starts_with(' ') || lines[i].starts_with('\t') || lines[i].trim().is_empty())
                {
                    let trimmed = lines[i].trim();
                    if !trimmed.is_empty() {
                        collected.push(trimmed);
                    }
                    i += 1;
                }
                i = i.saturating_sub(1);
                collected.join(" ")
            } else {
                unquote_yaml_value(raw_val)
            };

            match key.as_str() {
                "name" if !val.is_empty() => name = Some(val),
                "description" => description = val,
                "disable-model-invocation" => {
                    disable_model_invocation = val.eq_ignore_ascii_case("true");
                }
                _ => {}
            }
        }
        i += 1;
    }

    ParsedSkillFrontmatter {
        name,
        description,
        disable_model_invocation,
    }
}

fn unquote_yaml_value(raw: &str) -> String {
    let t = raw.trim();
    if (t.starts_with('"') && t.ends_with('"') && t.len() >= 2)
        || (t.starts_with('\'') && t.ends_with('\'') && t.len() >= 2)
    {
        t[1..t.len() - 1].replace("\\\"", "\"").trim().to_owned()
    } else {
        t.to_owned()
    }
}

fn validate_skill_fields(name: &str, description: &str) -> Vec<String> {
    let mut warnings = Vec::new();
    if name.len() > MAX_NAME_LENGTH {
        warnings.push(format!("name exceeds {MAX_NAME_LENGTH} characters ({})", name.len()));
    }
    if !name
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        warnings.push("name must use lowercase a-z, 0-9, and hyphens only".to_owned());
    }
    if name.starts_with('-') || name.ends_with('-') {
        warnings.push("name must not start or end with a hyphen".to_owned());
    }
    if name.contains("--") {
        warnings.push("name must not contain consecutive hyphens".to_owned());
    }
    if description.trim().is_empty() {
        warnings.push("description is required for Pi to load this skill".to_owned());
    } else if description.len() > MAX_DESCRIPTION_LENGTH {
        warnings.push(format!(
            "description exceeds {MAX_DESCRIPTION_LENGTH} characters ({})",
            description.len()
        ));
    }
    warnings
}

fn list_companion_files(skill_dir: &Path) -> Vec<String> {
    let mut out = Vec::new();
    collect_companion_files_rec(skill_dir, skill_dir, &mut out, 0);
    out.sort();
    out
}

fn collect_companion_files_rec(root: &Path, dir: &Path, out: &mut Vec<String>, depth: usize) {
    if depth > 4 || out.len() >= MAX_COMPANION_FILES {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut list: Vec<_> = entries.flatten().collect();
    list.sort_by_key(|e| e.file_name());
    for entry in list {
        if out.len() >= MAX_COMPANION_FILES {
            break;
        }
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str.starts_with('.') || name_str == "node_modules" {
            continue;
        }
        let path = entry.path();
        if let Ok(meta) = fs::metadata(&path) {
            if meta.is_dir() {
                collect_companion_files_rec(root, &path, out, depth + 1);
            } else if meta.is_file() {
                if depth == 0 && name_str == "SKILL.md" {
                    continue;
                }
                if let Ok(rel) = path.strip_prefix(root) {
                    out.push(to_posix(rel));
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Directory discovery & unified scan
// ---------------------------------------------------------------------------

struct DiscoveredSkillFile {
    file_path: PathBuf,
    is_symlink: bool,
}

fn discover_skill_files_in_dir(root: &Path, include_root_md: bool) -> Vec<DiscoveredSkillFile> {
    let mut out = Vec::new();
    let mut visited_dirs = HashSet::new();
    discover_skill_files_rec(root, include_root_md, &mut visited_dirs, &mut out, 0);
    out
}

fn discover_skill_files_rec(
    dir: &Path,
    include_root_md: bool,
    visited_dirs: &mut HashSet<PathBuf>,
    out: &mut Vec<DiscoveredSkillFile>,
    depth: usize,
) {
    if depth > 6 || !dir.exists() {
        return;
    }
    let canon_dir = fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    if !visited_dirs.insert(canon_dir) {
        return;
    }
    let dir_is_symlink = fs::symlink_metadata(dir)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false);

    // Rule 1: If this directory contains SKILL.md, treat it as a skill root and stop recursing.
    let declared = dir.join("SKILL.md");
    if declared.is_file() {
        let file_is_symlink = dir_is_symlink
            || fs::symlink_metadata(&declared)
                .map(|m| m.file_type().is_symlink())
                .unwrap_or(false);
        out.push(DiscoveredSkillFile {
            file_path: declared,
            is_symlink: file_is_symlink,
        });
        return;
    }

    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut sorted: Vec<_> = entries.flatten().collect();
    sorted.sort_by_key(|e| e.file_name());

    for entry in sorted {
        let fname = entry.file_name();
        let fname_str = fname.to_string_lossy();
        if fname_str.starts_with('.') || fname_str == "node_modules" {
            continue;
        }
        let full = entry.path();
        let Ok(meta) = fs::metadata(&full) else {
            continue;
        };
        if meta.is_dir() {
            discover_skill_files_rec(&full, false, visited_dirs, out, depth + 1);
        } else if meta.is_file() && include_root_md && fname_str.ends_with(".md") {
            let is_sym = dir_is_symlink
                || fs::symlink_metadata(&full)
                    .map(|m| m.file_type().is_symlink())
                    .unwrap_or(false);
            out.push(DiscoveredSkillFile {
                file_path: full,
                is_symlink: is_sym,
            });
        }
    }
}

fn build_skill_record(
    discovered: &DiscoveredSkillFile,
    source: &str,
    scope: &str,
    enabled: bool,
    mount_entry: Option<String>,
) -> Option<SkillRecord> {
    let raw = fs::read_to_string(&discovered.file_path).ok()?;
    let is_declared = discovered
        .file_path
        .file_name()
        .and_then(|n| n.to_str())
        == Some("SKILL.md");
    let fm = parse_skill_frontmatter(&raw);
    if !is_declared && fm.description.trim().is_empty() {
        return None;
    }

    let base_dir = discovered
        .file_path
        .parent()
        .unwrap_or_else(|| Path::new("/"));
    let parent_name = base_dir
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("skill")
        .to_owned();
    let name = fm.name.unwrap_or(parent_name);
    let warnings = validate_skill_fields(&name, &fm.description);
    let companion_files = if is_declared {
        list_companion_files(base_dir)
    } else {
        Vec::new()
    };

    let editable = source != "builtin";
    let removable = source != "builtin";

    Some(SkillRecord {
        id: discovered.file_path.to_string_lossy().into_owned(),
        name,
        description: fm.description,
        source: source.to_owned(),
        scope: scope.to_owned(),
        enabled,
        disable_model_invocation: fm.disable_model_invocation,
        file_path: discovered.file_path.to_string_lossy().into_owned(),
        base_dir: base_dir.to_string_lossy().into_owned(),
        editable,
        removable,
        is_symlink: discovered.is_symlink,
        mount_entry,
        companion_files,
        warnings,
    })
}

pub(crate) fn scan_skills_in(
    agent_dir: &Path,
    agents_global_dir: &Path,
    cwd: Option<&str>,
) -> SkillsSnapshot {
    let builtin_dir = ensure_builtin_skills_in(agent_dir)
        .unwrap_or_else(|_| resolve_builtin_skills_root_in(agent_dir));
    let pi_global_dir = agent_dir.join("skills");

    let canonical_cwd = cwd
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|p| validate_directory_inner(p).ok().map(|d| PathBuf::from(d.path)));

    let agents_project_dir = canonical_cwd.as_ref().map(|c| c.join(".agents").join("skills"));
    let pi_project_dir = canonical_cwd.as_ref().map(|c| c.join(".pi").join("skills"));

    let user_settings_path = agent_dir.join("settings.json");
    let user_patterns = read_settings_skill_entries(&user_settings_path);

    let project_pi_dir = canonical_cwd.as_ref().map(|c| c.join(".pi"));
    let project_patterns = project_pi_dir
        .as_ref()
        .map(|d| read_settings_skill_entries(&d.join("settings.json")))
        .unwrap_or_default();

    let mut custom_mounts = Vec::new();
    for entry in &user_patterns {
        if entry.starts_with('!') || entry.starts_with('+') || entry.starts_with('-') {
            continue;
        }
        let resolved = resolve_settings_entry_path(entry, agent_dir);
        custom_mounts.push(CustomSkillMount {
            entry: entry.clone(),
            resolved_path: resolved.to_string_lossy().into_owned(),
            scope: "global".to_owned(),
            exists: resolved.exists(),
        });
    }
    if let Some(ref pdir) = project_pi_dir {
        for entry in &project_patterns {
            if entry.starts_with('!') || entry.starts_with('+') || entry.starts_with('-') {
                continue;
            }
            let resolved = resolve_settings_entry_path(entry, pdir);
            custom_mounts.push(CustomSkillMount {
                entry: entry.clone(),
                resolved_path: resolved.to_string_lossy().into_owned(),
                scope: "project".to_owned(),
                exists: resolved.exists(),
            });
        }
    }

    let mut skills: Vec<SkillRecord> = Vec::new();
    let mut seen_real_paths: HashSet<PathBuf> = HashSet::new();
    let mut winner_by_name: HashMap<String, String> = HashMap::new();

    let mut ingest = |discovered: DiscoveredSkillFile,
                      source: &str,
                      scope: &str,
                      enabled: bool,
                      mount_entry: Option<String>| {
        let real = fs::canonicalize(&discovered.file_path)
            .unwrap_or_else(|_| discovered.file_path.clone());
        if !seen_real_paths.insert(real) {
            return;
        }
        let Some(mut rec) = build_skill_record(&discovered, source, scope, enabled, mount_entry)
        else {
            return;
        };
        if rec.enabled {
            if let Some(winner) = winner_by_name.get(&rec.name) {
                rec.warnings
                    .push(format!("name collision: shadowed by `{winner}`"));
            } else {
                winner_by_name.insert(rec.name.clone(), rec.source.clone());
            }
        }
        skills.push(rec);
    };

    // 1. Project skills (`.pi/skills` & `.agents/skills`)
    if let (Some(pi_proj), Some(pdir)) = (&pi_project_dir, &project_pi_dir) {
        for item in discover_skill_files_in_dir(pi_proj, true) {
            let enabled = is_enabled_by_overrides(&item.file_path, &project_patterns, pdir);
            ingest(item, "pi-project", "project", enabled, None);
        }
    }
    if let Some(ref ag_proj) = agents_project_dir {
        let ag_base = ag_proj.parent().unwrap_or(ag_proj);
        for item in discover_skill_files_in_dir(ag_proj, true) {
            let enabled = is_enabled_by_overrides(&item.file_path, &project_patterns, ag_base);
            ingest(item, "agents-project", "project", enabled, None);
        }
    }

    // 2. Global external `.agents/skills` (first-class cross-agent location) & `~/.pi/agent/skills`
    let ag_global_base = agents_global_dir.parent().unwrap_or(agents_global_dir);
    for item in discover_skill_files_in_dir(agents_global_dir, true) {
        let enabled = is_enabled_by_overrides(&item.file_path, &user_patterns, ag_global_base);
        ingest(item, "agents-global", "global", enabled, None);
    }
    for item in discover_skill_files_in_dir(&pi_global_dir, true) {
        let enabled = is_enabled_by_overrides(&item.file_path, &user_patterns, agent_dir);
        ingest(item, "pi-global", "global", enabled, None);
    }

    // 3. Custom mounted paths from settings.json `skills[]`
    for mount in &custom_mounts {
        if !mount.exists {
            continue;
        }
        let target_path = PathBuf::from(&mount.resolved_path);
        let (patterns, base_dir) = if mount.scope == "project" {
            (
                project_patterns.as_slice(),
                project_pi_dir.as_deref().unwrap_or(agent_dir),
            )
        } else {
            (user_patterns.as_slice(), agent_dir)
        };
        if target_path.is_file() {
            let enabled = is_enabled_by_overrides(&target_path, patterns, base_dir);
            let is_sym = fs::symlink_metadata(&target_path)
                .map(|m| m.file_type().is_symlink())
                .unwrap_or(false);
            ingest(
                DiscoveredSkillFile {
                    file_path: target_path,
                    is_symlink: is_sym,
                },
                "custom",
                &mount.scope,
                enabled,
                Some(mount.entry.clone()),
            );
        } else if target_path.is_dir() {
            for item in discover_skill_files_in_dir(&target_path, true) {
                let enabled = is_enabled_by_overrides(&item.file_path, patterns, base_dir);
                ingest(
                    item,
                    "custom",
                    &mount.scope,
                    enabled,
                    Some(mount.entry.clone()),
                );
            }
        }
    }

    // 4. NSP Built-in skills (`<agent-dir>/nsp/skills`)
    for item in discover_skill_files_in_dir(&builtin_dir, false) {
        ingest(item, "builtin", "builtin", true, None);
    }

    SkillsSnapshot {
        skills,
        locations: SkillLocations {
            agents_global_dir: agents_global_dir.to_string_lossy().into_owned(),
            pi_global_dir: pi_global_dir.to_string_lossy().into_owned(),
            agents_project_dir: agents_project_dir.map(|p| p.to_string_lossy().into_owned()),
            pi_project_dir: pi_project_dir.map(|p| p.to_string_lossy().into_owned()),
            builtin_dir: builtin_dir.to_string_lossy().into_owned(),
            custom_mounts,
        },
    }
}

fn read_skill_in(
    agent_dir: &Path,
    agents_global_dir: &Path,
    file_path: &str,
    cwd: Option<&str>,
) -> Result<SkillDetail, String> {
    let snap = scan_skills_in(agent_dir, agents_global_dir, cwd);
    let target_canon = fs::canonicalize(file_path).ok();
    let rec = snap
        .skills
        .into_iter()
        .find(|s| {
            s.file_path == file_path
                || target_canon
                    .as_ref()
                    .and_then(|tc| fs::canonicalize(&s.file_path).ok().map(|sc| sc == *tc))
                    .unwrap_or(false)
        })
        .ok_or_else(|| format!("Skill not found: {file_path}"))?;

    let content = fs::read_to_string(&rec.file_path)
        .map_err(|e| format!("Failed reading skill file: {e}"))?;
    Ok(SkillDetail {
        record: rec,
        content,
    })
}

fn resolve_settings_for_scope(
    agent_dir: &Path,
    scope: &str,
    cwd: Option<&str>,
) -> Result<(PathBuf, PathBuf), String> {
    if scope == "project" {
        let project = cwd
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "Open a project workspace first to modify project skills.".to_owned())?;
        let canon = validate_directory_inner(project)?;
        let pi_dir = PathBuf::from(canon.path).join(".pi");
        Ok((pi_dir.join("settings.json"), pi_dir))
    } else {
        Ok((agent_dir.join("settings.json"), agent_dir.to_path_buf()))
    }
}

pub(crate) fn set_skill_enabled_in(
    agent_dir: &Path,
    agents_global_dir: &Path,
    file_path: &str,
    scope: &str,
    enabled: bool,
    cwd: Option<&str>,
) -> SkillActionResult {
    if scope == "builtin" {
        return action_err("Built-in NSP skills stay enabled so desktop capabilities work reliably.");
    }
    let target = PathBuf::from(file_path);
    let Ok((settings_path, base_dir)) = resolve_settings_for_scope(agent_dir, scope, cwd) else {
        return action_err("Could not resolve settings.json for skill scope.");
    };

    let posix_file = to_posix(&target);
    let ag_base = if scope == "project" {
        cwd.and_then(|c| validate_directory_inner(c).ok())
            .map(|d| PathBuf::from(d.path).join(".agents"))
            .unwrap_or_else(|| base_dir.clone())
    } else {
        agents_global_dir
            .parent()
            .unwrap_or(agents_global_dir)
            .to_path_buf()
    };

    if let Err(err) = mutate_settings_skills(&settings_path, |entries| {
        entries.retain(|item| {
            if let Some(p) = item.strip_prefix('-').or_else(|| item.strip_prefix('+')) {
                !(path_matches_exact(&target, p, &base_dir)
                    || path_matches_exact(&target, p, &ag_base))
            } else {
                true
            }
        });
        if !enabled {
            entries.push(format!("-{posix_file}"));
        }
    }) {
        return action_err(err);
    }

    let snap = scan_skills_in(agent_dir, agents_global_dir, cwd);
    let updated = snap.skills.into_iter().find(|s| s.file_path == file_path);
    let label = updated
        .as_ref()
        .map(|s| s.name.as_str())
        .unwrap_or("skill");
    action_ok(
        if enabled {
            format!("Enabled skill \"{label}\".")
        } else {
            format!("Disabled skill \"{label}\" (files kept on disk).")
        },
        updated,
        0,
    )
}

pub(crate) fn save_skill_content_in(
    agent_dir: &Path,
    agents_global_dir: &Path,
    file_path: &str,
    content: &str,
    cwd: Option<&str>,
) -> SkillActionResult {
    let detail = match read_skill_in(agent_dir, agents_global_dir, file_path, cwd) {
        Ok(d) => d,
        Err(e) => return action_err(e),
    };
    if !detail.record.editable {
        return action_err("Built-in NSP skills are read-only.");
    }
    let normalized = content.replace("\r\n", "\n");
    let final_text = if normalized.ends_with('\n') {
        normalized
    } else {
        format!("{normalized}\n")
    };
    if let Err(err) = atomic_write(Path::new(&detail.record.file_path), &final_text) {
        return action_err(err);
    }
    let updated = read_skill_in(agent_dir, agents_global_dir, &detail.record.file_path, cwd)
        .ok()
        .map(|d| d.record);
    let label = updated
        .as_ref()
        .map(|s| s.name.as_str())
        .unwrap_or(&detail.record.name);
    action_ok(format!("Saved skill \"{label}\"."), updated, 0)
}

fn resolve_target_skills_dir(
    agent_dir: &Path,
    agents_global_dir: &Path,
    target: &str,
    cwd: Option<&str>,
) -> Result<(PathBuf, &'static str), String> {
    match target {
        "" | "agents-global" => Ok((agents_global_dir.to_path_buf(), "global")),
        "pi-global" => Ok((agent_dir.join("skills"), "global")),
        "agents-project" => {
            let p = cwd
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Open a project workspace first to create a project skill.".to_owned())?;
            let canon = validate_directory_inner(p)?;
            Ok((PathBuf::from(canon.path).join(".agents").join("skills"), "project"))
        }
        "pi-project" => {
            let p = cwd
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Open a project workspace first to create a project skill.".to_owned())?;
            let canon = validate_directory_inner(p)?;
            Ok((PathBuf::from(canon.path).join(".pi").join("skills"), "project"))
        }
        other => Err(format!("Unsupported target skills directory: {other}")),
    }
}

pub(crate) fn create_skill_in(
    agent_dir: &Path,
    agents_global_dir: &Path,
    raw_name: &str,
    raw_description: &str,
    raw_body: &str,
    target: &str,
    cwd: Option<&str>,
) -> SkillActionResult {
    let name = raw_name.trim().to_ascii_lowercase();
    if !is_safe_skill_name(&name) {
        return action_err(
            "Skill name must be lowercase letters, digits, and single hyphens (e.g. `code-review`, max 64 chars).",
        );
    }
    let description = raw_description.trim();
    if description.is_empty() {
        return action_err("Description is required so Pi knows when to invoke this skill.");
    }
    if description.len() > MAX_DESCRIPTION_LENGTH {
        return action_err(format!(
            "Description exceeds {MAX_DESCRIPTION_LENGTH} characters."
        ));
    }

    let (target_dir, _scope) = match resolve_target_skills_dir(agent_dir, agents_global_dir, target, cwd) {
        Ok(v) => v,
        Err(e) => return action_err(e),
    };

    let skill_dir = target_dir.join(&name);
    let skill_file = skill_dir.join("SKILL.md");
    if skill_file.exists() {
        return action_err(format!(
            "Skill \"{name}\" already exists at {}.",
            skill_file.display()
        ));
    }

    let safe_desc = description.replace('\n', " ");
    let body = raw_body.replace("\r\n", "\n").trim().to_owned();
    let final_body = if body.is_empty() {
        format!("# {name}\n\nDescribe the workflow, constraints, and examples here.")
    } else {
        body
    };
    let content = format!(
        "---\nname: {name}\ndescription: {safe_desc}\n---\n\n{final_body}\n"
    );

    if let Err(e) = atomic_write(&skill_file, &content) {
        return action_err(e);
    }

    let created = read_skill_in(
        agent_dir,
        agents_global_dir,
        &skill_file.to_string_lossy(),
        cwd,
    )
    .ok()
    .map(|d| d.record);
    action_ok(
        format!("Created skill \"{name}\" in {}.", target_dir.display()),
        created,
        1,
    )
}

fn copy_dir_filtered(src: &Path, dst: &Path, depth: usize) -> Result<(), String> {
    if depth > 8 {
        return Err("Skill directory nesting is too deep.".to_owned());
    }
    fs::create_dir_all(dst)
        .map_err(|e| format!("Failed creating directory {}: {e}", dst.display()))?;
    let entries = fs::read_dir(src)
        .map_err(|e| format!("Failed reading directory {}: {e}", src.display()))?;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str == ".git" || name_str == "node_modules" || name_str == ".DS_Store" {
            continue;
        }
        let src_path = entry.path();
        let dst_path = dst.join(&name);
        let meta = fs::metadata(&src_path)
            .map_err(|e| format!("Failed reading metadata for {}: {e}", src_path.display()))?;
        if meta.is_dir() {
            copy_dir_filtered(&src_path, &dst_path, depth + 1)?;
        } else if meta.is_file() {
            fs::copy(&src_path, &dst_path)
                .map_err(|e| format!("Failed copying {}: {e}", src_path.display()))?;
        }
    }
    Ok(())
}

fn sanitize_skill_folder_name(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_hyphen = true;
    for ch in raw.trim().to_ascii_lowercase().chars() {
        if ch.is_ascii_lowercase() || ch.is_ascii_digit() {
            out.push(ch);
            prev_hyphen = false;
        } else if !prev_hyphen {
            out.push('-');
            prev_hyphen = true;
        }
        if out.len() >= MAX_NAME_LENGTH {
            break;
        }
    }
    out.trim_matches('-').to_owned()
}

fn copy_discovered_skills_into(
    source_root: &Path,
    target_dir: &Path,
) -> Result<(u32, Option<PathBuf>), String> {
    let discovered = discover_skill_files_in_dir(source_root, false);
    if discovered.is_empty() {
        return Err(format!(
            "No SKILL.md directories found under {}.",
            source_root.display()
        ));
    }

    fs::create_dir_all(target_dir)
        .map_err(|e| format!("Failed creating target skills dir {}: {e}", target_dir.display()))?;

    let mut count = 0u32;
    let mut first_installed: Option<PathBuf> = None;
    for item in discovered {
        let Some(skill_src_dir) = item.file_path.parent() else {
            continue;
        };
        let raw_content = fs::read_to_string(&item.file_path).unwrap_or_default();
        let fm = parse_skill_frontmatter(&raw_content);
        let fallback_name = skill_src_dir
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("skill");
        let folder_name = sanitize_skill_folder_name(fm.name.as_deref().unwrap_or(fallback_name));
        if folder_name.is_empty() {
            continue;
        }
        let dest_dir = target_dir.join(&folder_name);
        // Prevent copying a directory onto itself or into its own child.
        if let (Ok(src_canon), Ok(dst_parent_canon)) =
            (fs::canonicalize(skill_src_dir), fs::canonicalize(target_dir))
        {
            let planned = dst_parent_canon.join(&folder_name);
            if planned == src_canon || planned.starts_with(&src_canon) {
                return Err(format!(
                    "Skill \"{folder_name}\" is already inside {}.",
                    target_dir.display()
                ));
            }
        }
        if dest_dir.exists() {
            let _ = fs::remove_dir_all(&dest_dir);
        }
        copy_dir_filtered(skill_src_dir, &dest_dir, 0)?;
        if first_installed.is_none() {
            first_installed = Some(dest_dir.join("SKILL.md"));
        }
        count += 1;
    }

    if count == 0 {
        return Err("No valid SKILL.md folders could be imported.".to_owned());
    }
    Ok((count, first_installed))
}

pub(crate) fn import_local_in(
    agent_dir: &Path,
    agents_global_dir: &Path,
    raw_source_path: &str,
    mode: &str,
    target: &str,
    cwd: Option<&str>,
) -> SkillActionResult {
    let trimmed = raw_source_path.trim();
    if trimmed.is_empty() {
        return action_err("Choose or enter a local skill folder path.");
    }
    let expanded = expand_tilde(trimmed);
    if !expanded.exists() {
        return action_err(format!("Path does not exist: {}", expanded.display()));
    }
    let canon_source = fs::canonicalize(&expanded).unwrap_or(expanded);

    if mode == "link" {
        let scope = if target.ends_with("project") {
            "project"
        } else {
            "global"
        };
        let (settings_path, _base_dir) = match resolve_settings_for_scope(agent_dir, scope, cwd) {
            Ok(v) => v,
            Err(e) => return action_err(e),
        };
        let discovered = if canon_source.is_dir() {
            discover_skill_files_in_dir(&canon_source, true)
        } else if canon_source.is_file()
            && canon_source.extension().and_then(|e| e.to_str()) == Some("md")
        {
            vec![DiscoveredSkillFile {
                file_path: canon_source.clone(),
                is_symlink: false,
            }]
        } else {
            Vec::new()
        };
        if discovered.is_empty() {
            return action_err(format!(
                "No SKILL.md found under {}.",
                canon_source.display()
            ));
        }

        let entry_str = to_posix(&canon_source);
        if let Err(e) = mutate_settings_skills(&settings_path, |entries| {
            if !entries.iter().any(|e| e == &entry_str) {
                entries.push(entry_str.clone());
            }
        }) {
            return action_err(e);
        }

        let snap = scan_skills_in(agent_dir, agents_global_dir, cwd);
        let first_skill = snap
            .skills
            .into_iter()
            .find(|s| s.mount_entry.as_deref() == Some(entry_str.as_str()));
        return action_ok(
            format!(
                "Linked {} ({} {}) via settings.json.",
                canon_source
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("skills"),
                discovered.len(),
                if discovered.len() == 1 { "skill" } else { "skills" }
            ),
            first_skill,
            discovered.len() as u32,
        );
    }

    // Default: copy mode into target managed skills directory
    let (target_dir, _) = match resolve_target_skills_dir(agent_dir, agents_global_dir, target, cwd) {
        Ok(v) => v,
        Err(e) => return action_err(e),
    };
    let (count, first_path) = match copy_discovered_skills_into(&canon_source, &target_dir) {
        Ok(v) => v,
        Err(e) => return action_err(e),
    };
    let first_skill = first_path.and_then(|p| {
        read_skill_in(agent_dir, agents_global_dir, &p.to_string_lossy(), cwd)
            .ok()
            .map(|d| d.record)
    });
    action_ok(
        format!(
            "Imported {} {} into {}.",
            count,
            if count == 1 { "skill" } else { "skills" },
            target_dir.display()
        ),
        first_skill,
        count,
    )
}

#[derive(Debug, PartialEq)]
struct ParsedGitSpec {
    clone_url: String,
    branch: Option<String>,
    subpath: Option<String>,
}

fn parse_git_skill_spec(raw: &str) -> Result<ParsedGitSpec, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("Enter a GitHub repo (e.g. `anthropics/skills`) or Git URL.".to_owned());
    }

    // Reject shell metacharacters or suspicious leading dashes that could be parsed as git flags.
    if trimmed.starts_with('-') {
        return Err("Invalid repository URL.".to_owned());
    }

    // Handle `https://github.com/owner/repo/tree/<branch>/<subpath...>`
    if let Some(rest) = trimmed
        .strip_prefix("https://github.com/")
        .or_else(|| trimmed.strip_prefix("http://github.com/"))
    {
        let parts: Vec<&str> = rest.split('/').filter(|s| !s.is_empty()).collect();
        if parts.len() >= 4 && parts[2] == "tree" {
            let repo = parts[1].trim_end_matches(".git");
            let branch = parts[3].to_owned();
            let subpath = if parts.len() > 4 {
                Some(parts[4..].join("/"))
            } else {
                None
            };
            return Ok(ParsedGitSpec {
                clone_url: format!("https://github.com/{}/{repo}.git", parts[0]),
                branch: Some(branch),
                subpath,
            });
        }
        if parts.len() == 2 {
            let repo = parts[1].trim_end_matches(".git");
            return Ok(ParsedGitSpec {
                clone_url: format!("https://github.com/{}/{repo}.git", parts[0]),
                branch: None,
                subpath: None,
            });
        }
    }

    // Handle shorthand `owner/repo` or `owner/repo/subpath`
    if !trimmed.contains("://")
        && !trimmed.starts_with("git@")
        && !trimmed.starts_with('/')
        && !trimmed.starts_with('.')
        && !trimmed.starts_with('~')
    {
        let parts: Vec<&str> = trimmed.split('/').filter(|s| !s.is_empty()).collect();
        if parts.len() >= 2
            && parts[0]
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.')
            && parts[1]
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.')
        {
            let repo = parts[1].trim_end_matches(".git");
            let subpath = if parts.len() > 2 {
                Some(parts[2..].join("/"))
            } else {
                None
            };
            return Ok(ParsedGitSpec {
                clone_url: format!("https://github.com/{}/{repo}.git", parts[0]),
                branch: None,
                subpath,
            });
        }
    }

    Ok(ParsedGitSpec {
        clone_url: trimmed.to_owned(),
        branch: None,
        subpath: None,
    })
}

fn validate_safe_subpath(subpath: &str) -> Result<PathBuf, String> {
    let p = PathBuf::from(subpath);
    for comp in p.components() {
        match comp {
            Component::Normal(_) => {}
            _ => return Err(format!("Unsafe repository subpath: {subpath}")),
        }
    }
    Ok(p)
}

pub(crate) fn import_git_in(
    agent_dir: &Path,
    agents_global_dir: &Path,
    repo_url: &str,
    target: &str,
    cwd: Option<&str>,
) -> SkillActionResult {
    let spec = match parse_git_skill_spec(repo_url) {
        Ok(s) => s,
        Err(e) => return action_err(e),
    };
    let (target_dir, _) = match resolve_target_skills_dir(agent_dir, agents_global_dir, target, cwd) {
        Ok(v) => v,
        Err(e) => return action_err(e),
    };

    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_clone = env::temp_dir().join(format!("nsp-skill-git-{}-{unique}", std::process::id()));

    let mut cmd = Command::new("git");
    cmd.arg("clone").arg("--depth").arg("1");
    if let Some(ref branch) = spec.branch {
        cmd.arg("--branch").arg(branch);
    }
    cmd.arg("--")
        .arg(&spec.clone_url)
        .arg(&tmp_clone)
        .env("PATH", enriched_child_path())
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let output = match cmd.output() {
        Ok(o) => o,
        Err(e) => {
            let _ = fs::remove_dir_all(&tmp_clone);
            return action_err(format!("Failed running `git clone`: {e}"));
        }
    };

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        let _ = fs::remove_dir_all(&tmp_clone);
        return action_err(if stderr.is_empty() {
            format!("git clone failed for {}", spec.clone_url)
        } else {
            stderr
        });
    }

    let scan_root = if let Some(ref sub) = spec.subpath {
        match validate_safe_subpath(sub) {
            Ok(rel) => tmp_clone.join(rel),
            Err(e) => {
                let _ = fs::remove_dir_all(&tmp_clone);
                return action_err(e);
            }
        }
    } else {
        tmp_clone.clone()
    };

    let copy_res = copy_discovered_skills_into(&scan_root, &target_dir);
    let _ = fs::remove_dir_all(&tmp_clone);

    let (count, first_path) = match copy_res {
        Ok(v) => v,
        Err(e) => return action_err(e),
    };

    let first_skill = first_path.and_then(|p| {
        read_skill_in(agent_dir, agents_global_dir, &p.to_string_lossy(), cwd)
            .ok()
            .map(|d| d.record)
    });
    action_ok(
        format!(
            "Imported {} {} from {} into {}.",
            count,
            if count == 1 { "skill" } else { "skills" },
            repo_url.trim(),
            target_dir.display()
        ),
        first_skill,
        count,
    )
}

pub(crate) fn remove_skill_in(
    agent_dir: &Path,
    agents_global_dir: &Path,
    file_path: &str,
    source: &str,
    mount_entry: Option<&str>,
    cwd: Option<&str>,
) -> SkillActionResult {
    if source == "builtin" {
        return action_err("Built-in NSP skills cannot be removed.");
    }

    if source == "custom" {
        let Some(entry) = mount_entry.map(str::trim).filter(|s| !s.is_empty()) else {
            return action_err("Missing mount path for linked skill.");
        };
        // Check both global and project settings.json to cleanly unmount wherever it lives.
        let mut removed = false;
        let user_settings = agent_dir.join("settings.json");
        let _ = mutate_settings_skills(&user_settings, |entries| {
            let before = entries.len();
            entries.retain(|e| e != entry);
            if entries.len() != before {
                removed = true;
            }
        });
        if !removed {
            if let Ok((proj_settings, _)) = resolve_settings_for_scope(agent_dir, "project", cwd) {
                let _ = mutate_settings_skills(&proj_settings, |entries| {
                    let before = entries.len();
                    entries.retain(|e| e != entry);
                    if entries.len() != before {
                        removed = true;
                    }
                });
            }
        }
        return if removed {
            action_ok(
                format!("Unmounted \"{entry}\" from settings.json (local files preserved)."),
                None,
                0,
            )
        } else {
            action_err(format!("Mount entry \"{entry}\" was not found in settings.json."))
        };
    }

    let (allowed_root, scope) = match resolve_target_skills_dir(agent_dir, agents_global_dir, source, cwd) {
        Ok(v) => v,
        Err(e) => return action_err(e),
    };

    let target_file = PathBuf::from(file_path);
    let is_declared = target_file.file_name().and_then(|n| n.to_str()) == Some("SKILL.md");
    let remove_target = if is_declared {
        target_file
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| target_file.clone())
    } else {
        target_file.clone()
    };

    // Confine removal strictly inside `allowed_root` without following symlinks at the target itself.
    let Ok(root_canon) = fs::canonicalize(&allowed_root) else {
        return action_err(format!("Skills root does not exist: {}", allowed_root.display()));
    };
    let parent_canon = remove_target
        .parent()
        .and_then(|p| fs::canonicalize(p).ok());
    let confined = parent_canon
        .as_ref()
        .map(|p| p == &root_canon || p.starts_with(&root_canon))
        .unwrap_or(false)
        && remove_target != allowed_root;
    if !confined {
        return action_err("Refusing to remove skill outside its managed skills directory.");
    }

    let meta = match fs::symlink_metadata(&remove_target) {
        Ok(m) => m,
        Err(e) => return action_err(format!("Skill path not found: {e}")),
    };

    let remove_res = if meta.file_type().is_symlink() || meta.is_file() {
        fs::remove_file(&remove_target)
    } else {
        fs::remove_dir_all(&remove_target)
    };
    if let Err(e) = remove_res {
        return action_err(format!("Failed removing skill: {e}"));
    }

    // Clean up any stale exclusion entry in settings.json.
    if let Ok((settings_path, base_dir)) = resolve_settings_for_scope(agent_dir, scope, cwd) {
        let ag_base = agents_global_dir
            .parent()
            .unwrap_or(agents_global_dir)
            .to_path_buf();
        let _ = mutate_settings_skills(&settings_path, |entries| {
            entries.retain(|item| {
                if let Some(p) = item.strip_prefix('-').or_else(|| item.strip_prefix('+')) {
                    !(path_matches_exact(&target_file, p, &base_dir)
                        || path_matches_exact(&target_file, p, &ag_base))
                } else {
                    true
                }
            });
        });
    }

    let label = remove_target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("skill");
    action_ok(
        if meta.file_type().is_symlink() {
            format!("Unlinked symlinked skill \"{label}\" (target folder untouched).")
        } else {
            format!("Removed skill \"{label}\".")
        },
        None,
        0,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = env::temp_dir().join(format!(
            "nsp-skills-test-{label}-{}-{unique}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn deploys_builtin_skills_idempotently_and_matches_agent_skills_spec() {
        let agent_dir = temp_dir("deploy");
        let root = ensure_builtin_skills_in(&agent_dir).expect("deploy built-in skills");

        assert!(root.ends_with(Path::new("nsp").join("skills")));
        assert!(root.join(MANIFEST_FILENAME).is_file());

        for spec in BUILTIN_SKILLS {
            assert!(
                is_safe_skill_name(spec.name),
                "invalid built-in skill name: {}",
                spec.name
            );
            let skill_file = root.join(spec.name).join("SKILL.md");
            let content = fs::read_to_string(&skill_file).expect("read deployed SKILL.md");
            assert_eq!(content, spec.content);
            assert!(content.starts_with("---\n"));
            assert!(content.contains(&format!("name: {}\n", spec.name)));
            assert!(content.contains("description: "));
        }

        let root2 = ensure_builtin_skills_in(&agent_dir).expect("re-sync built-in skills");
        assert_eq!(root, root2);

        let _ = fs::remove_dir_all(&agent_dir);
    }

    #[test]
    fn updates_outdated_builtin_skill_and_prunes_obsolete_managed_skills_only() {
        let agent_dir = temp_dir("upgrade");
        let root = resolve_builtin_skills_root_in(&agent_dir);

        fs::create_dir_all(root.join("nsp-mcp")).unwrap();
        fs::write(root.join("nsp-mcp").join("SKILL.md"), "stale content").unwrap();
        fs::create_dir_all(root.join("nsp-obsolete")).unwrap();
        fs::write(root.join("nsp-obsolete").join("SKILL.md"), "old skill").unwrap();
        fs::create_dir_all(root.join("custom-unmanaged")).unwrap();
        fs::write(root.join("custom-unmanaged").join("SKILL.md"), "keep me").unwrap();
        fs::write(
            root.join(MANIFEST_FILENAME),
            r#"{"managed":["nsp-mcp","nsp-obsolete"]}"#,
        )
        .unwrap();

        ensure_builtin_skills_in(&agent_dir).expect("upgrade sync");

        let updated = fs::read_to_string(root.join("nsp-mcp").join("SKILL.md")).unwrap();
        assert_eq!(updated, BUILTIN_SKILLS[0].content);
        assert!(!root.join("nsp-obsolete").exists());
        assert!(root.join("custom-unmanaged").join("SKILL.md").is_file());

        let _ = fs::remove_dir_all(&agent_dir);
    }

    #[test]
    fn scans_agents_skills_toggles_enabled_and_preserves_other_settings() {
        let base = temp_dir("scan-toggle");
        let agent_dir = base.join("agent");
        let agents_global = base.join(".agents").join("skills");
        let project_dir = base.join("my-proj");
        fs::create_dir_all(&agent_dir).unwrap();
        fs::create_dir_all(&project_dir).unwrap();
        fs::write(
            agent_dir.join("settings.json"),
            r#"{"theme":"dark","defaultThinkingLevel":"high"}"#,
        )
        .unwrap();

        // Create a skill in ~/.agents/skills (default target) and one in project/.agents/skills.
        let created_global = create_skill_in(
            &agent_dir,
            &agents_global,
            "deploy-helper",
            "Guides zero-downtime releases.",
            "# Deploy Helper\nRun smoke checks first.",
            "agents-global",
            Some(&project_dir.to_string_lossy()),
        );
        assert!(created_global.ok, "{:?}", created_global.error);
        let global_rec = created_global.skill.unwrap();
        assert_eq!(global_rec.source, "agents-global");
        assert!(global_rec.enabled);

        let created_proj = create_skill_in(
            &agent_dir,
            &agents_global,
            "repo-lint",
            "Runs repository lint rules.",
            "# Repo Lint",
            "agents-project",
            Some(&project_dir.to_string_lossy()),
        );
        assert!(created_proj.ok, "{:?}", created_proj.error);
        assert_eq!(created_proj.skill.unwrap().source, "agents-project");

        // Disable the global .agents/skills entry via Pi's `-<path>` rule.
        let disabled = set_skill_enabled_in(
            &agent_dir,
            &agents_global,
            &global_rec.file_path,
            "global",
            false,
            Some(&project_dir.to_string_lossy()),
        );
        assert!(disabled.ok);
        assert!(!disabled.skill.unwrap().enabled);

        // Verify unrelated settings.json keys survived intact.
        let settings_raw = fs::read_to_string(agent_dir.join("settings.json")).unwrap();
        assert!(settings_raw.contains("\"theme\": \"dark\""));
        assert!(settings_raw.contains("\"defaultThinkingLevel\": \"high\""));

        // Re-enable cleanly.
        let enabled = set_skill_enabled_in(
            &agent_dir,
            &agents_global,
            &global_rec.file_path,
            "global",
            true,
            Some(&project_dir.to_string_lossy()),
        );
        assert!(enabled.ok);
        assert!(enabled.skill.unwrap().enabled);

        // Edit content and confirm round-trip.
        let saved = save_skill_content_in(
            &agent_dir,
            &agents_global,
            &global_rec.file_path,
            "---\nname: deploy-helper\ndescription: Updated release guide.\n---\n\nUpdated body.",
            Some(&project_dir.to_string_lossy()),
        );
        assert!(saved.ok);
        assert_eq!(saved.skill.unwrap().description, "Updated release guide.");

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn imports_local_copy_and_link_and_unlinks_symlink_safely() {
        let base = temp_dir("import-unlink");
        let agent_dir = base.join("agent");
        let agents_global = base.join(".agents").join("skills");
        let external_repo = base.join("external-skills");
        fs::create_dir_all(&agent_dir).unwrap();
        fs::create_dir_all(external_repo.join("sql-tune").join("references")).unwrap();
        fs::write(
            external_repo.join("sql-tune").join("SKILL.md"),
            "---\nname: sql-tune\ndescription: Tune Postgres queries.\n---\n\nCheck EXPLAIN ANALYZE.\n",
        )
        .unwrap();
        fs::write(
            external_repo
                .join("sql-tune")
                .join("references")
                .join("indexes.md"),
            "# Index tips\n",
        )
        .unwrap();

        // 1. Copy-import into ~/.agents/skills
        let copied = import_local_in(
            &agent_dir,
            &agents_global,
            &external_repo.to_string_lossy(),
            "copy",
            "agents-global",
            None,
        );
        assert!(copied.ok, "{:?}", copied.error);
        assert_eq!(copied.imported_count, 1);
        let rec = copied.skill.unwrap();
        assert_eq!(rec.name, "sql-tune");
        assert_eq!(rec.companion_files, vec!["references/indexes.md"]);

        // 2. Link-mount another external skill via settings.json and unmount without deleting files
        let linked_dir = base.join("linked-skill");
        fs::create_dir_all(&linked_dir).unwrap();
        fs::write(
            linked_dir.join("SKILL.md"),
            "---\nname: live-local\ndescription: Locally developed skill.\n---\n\nLive edits.\n",
        )
        .unwrap();
        let linked = import_local_in(
            &agent_dir,
            &agents_global,
            &linked_dir.to_string_lossy(),
            "link",
            "agents-global",
            None,
        );
        assert!(linked.ok, "{:?}", linked.error);
        let linked_rec = linked.skill.unwrap();
        assert_eq!(linked_rec.source, "custom");
        assert!(linked_rec.mount_entry.is_some());

        let unmounted = remove_skill_in(
            &agent_dir,
            &agents_global,
            &linked_rec.file_path,
            "custom",
            linked_rec.mount_entry.as_deref(),
            None,
        );
        assert!(unmounted.ok);
        assert!(
            linked_dir.join("SKILL.md").is_file(),
            "unmounting a linked skill must never delete local files"
        );

        // 3. Symlinked skill in ~/.agents/skills: removing unlinks symlink WITHOUT deleting target!
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let sym_target = base.join("symlink-origin");
            fs::create_dir_all(&sym_target).unwrap();
            fs::write(
                sym_target.join("SKILL.md"),
                "---\nname: sym-skill\ndescription: Symlinked skill.\n---\n\nKeep target.\n",
            )
            .unwrap();
            let sym_path = agents_global.join("sym-skill");
            symlink(&sym_target, &sym_path).unwrap();

            let removed = remove_skill_in(
                &agent_dir,
                &agents_global,
                &sym_path.join("SKILL.md").to_string_lossy(),
                "agents-global",
                None,
                None,
            );
            assert!(removed.ok, "{:?}", removed.error);
            assert!(!sym_path.exists());
            assert!(
                sym_target.join("SKILL.md").is_file(),
                "unlinking symlink must preserve external target directory"
            );
        }

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn parses_github_shorthand_and_tree_urls() {
        let short = parse_git_skill_spec("anthropics/skills").unwrap();
        assert_eq!(short.clone_url, "https://github.com/anthropics/skills.git");
        assert_eq!(short.branch, None);
        assert_eq!(short.subpath, None);

        let tree =
            parse_git_skill_spec("https://github.com/anthropics/skills/tree/main/skills/pdf")
                .unwrap();
        assert_eq!(tree.clone_url, "https://github.com/anthropics/skills.git");
        assert_eq!(tree.branch.as_deref(), Some("main"));
        assert_eq!(tree.subpath.as_deref(), Some("skills/pdf"));

        assert!(parse_git_skill_spec("--upload-pack=evil").is_err());
    }
}
