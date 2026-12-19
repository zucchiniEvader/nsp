//! Read-only workspace file explorer, rich-media/code preview reader, and Git changes diff API.
//!
//! All file operations strictly confine paths inside the canonicalized active workspace root
//! (preventing `..` traversal and symlink escapes). Rich media files (HTML, SVG, PDF, images)
//! are served over NSP's shared token-authenticated `127.0.0.1` loopback server with HTTP Range
//! support so `<WebView>` renders native PDFs and images inline.

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;

use nsh_core::prelude::*;

use crate::artifacts::workspace_preview_urls;
use crate::workspace::expand_tilde;

const MAX_TEXT_PREVIEW_BYTES: u64 = 1024 * 1024; // 1 MB inline code preview cap
const MAX_DIFF_SIDE_BYTES: usize = 512 * 1024; // 512 KB per side for rich old/new DiffView
const MAX_SEARCH_WALK_FILES: usize = 5000;
const DEFAULT_SEARCH_LIMIT: usize = 80;

const SKIPPED_NAMES: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    ".nsh",
    ".next",
    ".nuxt",
    ".svelte-kit",
    "dist",
    "build",
    "__pycache__",
    ".venv",
    "venv",
    ".DS_Store",
    "Thumbs.db",
];

/// Single directory or file entry inside a workspace folder.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct FileTreeEntry {
    pub name: String,
    pub rel_path: String,
    pub abs_path: String,
    pub is_dir: bool,
    pub size_bytes: f64,
}

/// Read-only preview payload for a single workspace file.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct FilePreview {
    pub rel_path: String,
    pub abs_path: String,
    pub name: String,
    /// `"code" | "markdown" | "html" | "svg" | "pdf" | "image" | "binary" | "too_large"`
    pub kind: String,
    /// Language hint passed to `nsh/base`'s `Editor` syntax highlighter.
    pub language: Option<String>,
    pub size_bytes: f64,
    pub line_count: f64,
    pub text_content: Option<String>,
    pub preview_url: Option<String>,
    pub raw_url: Option<String>,
    pub truncated: bool,
}

/// Summary row for a modified, added, deleted, renamed, or untracked workspace file.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct GitChangeEntry {
    pub rel_path: String,
    pub old_path: Option<String>,
    pub abs_path: String,
    /// `"modified" | "added" | "deleted" | "renamed" | "untracked" | "copied" | "conflicted"`
    pub status: String,
    pub staged: bool,
    pub unstaged: bool,
    pub additions: f64,
    pub deletions: f64,
    pub is_binary: bool,
}

/// Snapshot of current Git working-tree changes inside a workspace.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct WorkspaceChangesSnapshot {
    pub is_git: bool,
    pub branch: Option<String>,
    pub files: Vec<GitChangeEntry>,
    pub total_additions: f64,
    pub total_deletions: f64,
}

/// Detailed read-only diff payload for a single changed file.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct FileDiffDetail {
    pub rel_path: String,
    pub old_path: Option<String>,
    pub abs_path: String,
    pub status: String,
    pub language: Option<String>,
    pub is_binary: bool,
    pub too_large: bool,
    pub old_content: Option<String>,
    pub new_content: Option<String>,
    pub patch: Option<String>,
    pub additions: f64,
    pub deletions: f64,
}

/// Read-only workspace files and Git diff utilities exposed to TSX (`WorkspaceFiles`).
#[module]
pub struct WorkspaceFiles;

#[module]
impl WorkspaceFiles {
    /// Lists direct children of `rel_dir` (or the workspace root when omitted), sorted folders-first.
    pub async fn list_dir(
        workspace_path: String,
        rel_dir: Option<String>,
    ) -> Result<Vec<FileTreeEntry>, String> {
        let (tx, rx) = async_channel::bounded(1);
        thread::spawn(move || {
            let res = list_dir_inner(&workspace_path, rel_dir.as_deref());
            let _ = tx.send_blocking(res);
        });
        rx.recv()
            .await
            .map_err(|_| "Worker channel closed while listing directory.".to_owned())?
    }

    /// Searches workspace files recursively by path/name substring (respecting `.gitignore` in Git repos).
    pub async fn search_files(
        workspace_path: String,
        query: String,
        limit: Option<u32>,
    ) -> Result<Vec<FileTreeEntry>, String> {
        let (tx, rx) = async_channel::bounded(1);
        let lim = limit.map(|n| n as usize).unwrap_or(DEFAULT_SEARCH_LIMIT);
        thread::spawn(move || {
            let res = search_files_inner(&workspace_path, &query, lim);
            let _ = tx.send_blocking(res);
        });
        rx.recv()
            .await
            .map_err(|_| "Worker channel closed while searching files.".to_owned())?
    }

    /// Reads a workspace file for read-only preview (code/markdown text or loopback URL for media).
    pub async fn read_preview(
        workspace_path: String,
        rel_path: String,
    ) -> Result<FilePreview, String> {
        let (tx, rx) = async_channel::bounded(1);
        thread::spawn(move || {
            let res = read_preview_inner(&workspace_path, &rel_path);
            let _ = tx.send_blocking(res);
        });
        rx.recv()
            .await
            .map_err(|_| "Worker channel closed while reading file preview.".to_owned())?
    }

    /// Lists Git working-tree changes (staged, unstaged, untracked) with per-file `+N / -M` counts.
    pub async fn list_changes(workspace_path: String) -> Result<WorkspaceChangesSnapshot, String> {
        let (tx, rx) = async_channel::bounded(1);
        thread::spawn(move || {
            let res = list_changes_inner(&workspace_path);
            let _ = tx.send_blocking(res);
        });
        rx.recv()
            .await
            .map_err(|_| "Worker channel closed while listing git changes.".to_owned())?
    }

    /// Loads read-only old/new contents and unified patch for a single changed file.
    pub async fn read_change_diff(
        workspace_path: String,
        rel_path: String,
        old_path: Option<String>,
        status: String,
    ) -> Result<FileDiffDetail, String> {
        let (tx, rx) = async_channel::bounded(1);
        thread::spawn(move || {
            let res = read_change_diff_inner(&workspace_path, &rel_path, old_path.as_deref(), &status);
            let _ = tx.send_blocking(res);
        });
        rx.recv()
            .await
            .map_err(|_| "Worker channel closed while reading change diff.".to_owned())?
    }
}

fn canonicalize_workspace(workspace_path: &str) -> Result<PathBuf, String> {
    let expanded = expand_tilde(workspace_path.trim());
    if !expanded.is_dir() {
        return Err(format!("Workspace directory not found: {}", expanded.display()));
    }
    fs::canonicalize(&expanded)
        .map_err(|err| format!("Failed to resolve workspace directory: {err}"))
}

fn normalize_relative_input(root: &Path, raw_rel: &str) -> Result<String, String> {
    let trimmed = raw_rel.trim();
    if trimmed.is_empty() || trimmed == "." {
        return Ok(String::new());
    }

    // Allow callers (such as tool-call cards) to pass an absolute path inside the workspace.
    let candidate = Path::new(trimmed);
    if candidate.is_absolute() {
        if let Ok(canon) = fs::canonicalize(candidate) {
            if let Ok(stripped) = canon.strip_prefix(root) {
                return Ok(path_to_posix(stripped));
            }
        }
        if let Ok(stripped) = candidate.strip_prefix(root) {
            return Ok(path_to_posix(stripped));
        }
        return Err("Path is outside the active workspace.".to_owned());
    }

    let cleaned = trimmed.replace('\\', "/");
    let mut parts: Vec<&str> = Vec::new();
    for comp in Path::new(&cleaned).components() {
        match comp {
            Component::Normal(os) => {
                let s = os.to_string_lossy();
                if s.is_empty() || s.contains('\0') {
                    return Err("Invalid path component.".to_owned());
                }
                parts.push(os.to_str().ok_or("Invalid UTF-8 in path.")?);
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err("Path traversal outside workspace is not allowed.".to_owned());
            }
        }
    }
    Ok(parts.join("/"))
}

fn resolve_confined_existing(root: &Path, raw_rel: &str) -> Result<(String, PathBuf), String> {
    let rel = normalize_relative_input(root, raw_rel)?;
    let joined = if rel.is_empty() {
        root.to_path_buf()
    } else {
        root.join(&rel)
    };
    let canon = fs::canonicalize(&joined)
        .map_err(|err| format!("Could not access '{}': {err}", if rel.is_empty() { "." } else { &rel }))?;
    if !canon.starts_with(root) {
        return Err("Path resolves outside the active workspace.".to_owned());
    }
    let final_rel = canon
        .strip_prefix(root)
        .map(path_to_posix)
        .unwrap_or(rel);
    Ok((final_rel, canon))
}

fn path_to_posix(path: &Path) -> String {
    path.components()
        .filter_map(|c| match c {
            Component::Normal(s) => Some(s.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

fn is_always_skipped(name: &str) -> bool {
    SKIPPED_NAMES.iter().any(|s| *s == name)
}

fn git_ignored_set(root: &Path, rel_paths: &[String]) -> HashSet<String> {
    let mut ignored = HashSet::new();
    if rel_paths.is_empty() {
        return ignored;
    }
    let Ok(mut child) = Command::new("git")
        .arg("-C")
        .arg(root)
        .args(["check-ignore", "--stdin", "-z"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    else {
        return ignored;
    };

    if let Some(mut stdin) = child.stdin.take() {
        let mut payload = Vec::new();
        for rel in rel_paths {
            payload.extend_from_slice(rel.as_bytes());
            payload.push(0);
        }
        let _ = stdin.write_all(&payload);
    }

    if let Ok(output) = child.wait_with_output() {
        // Exit code 0 = some ignored, 1 = none ignored, 128 = not a git repo.
        if output.status.code() == Some(0) {
            for slice in output.stdout.split(|b| *b == 0) {
                if !slice.is_empty() {
                    ignored.insert(String::from_utf8_lossy(slice).into_owned());
                }
            }
        }
    }
    ignored
}

fn list_dir_inner(
    workspace_path: &str,
    rel_dir: Option<&str>,
) -> Result<Vec<FileTreeEntry>, String> {
    let root = canonicalize_workspace(workspace_path)?;
    let (dir_rel, dir_abs) = resolve_confined_existing(&root, rel_dir.unwrap_or(""))?;
    if !dir_abs.is_dir() {
        return Err(format!("Not a directory: {}", dir_rel));
    }

    let read_dir = fs::read_dir(&dir_abs)
        .map_err(|err| format!("Failed to read directory '{}': {err}", dir_abs.display()))?;

    let mut raw_entries: Vec<FileTreeEntry> = Vec::new();
    for entry in read_dir.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.is_empty() || is_always_skipped(&name) {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = fs::metadata(&path) else {
            continue;
        };
        // Confine symlink targets inside workspace root so links can't escape.
        let Ok(canon) = fs::canonicalize(&path) else {
            continue;
        };
        if !canon.starts_with(&root) {
            continue;
        }
        let is_dir = meta.is_dir();
        let rel_path = if dir_rel.is_empty() {
            name.clone()
        } else {
            format!("{dir_rel}/{name}")
        };
        raw_entries.push(FileTreeEntry {
            name,
            rel_path,
            abs_path: path.to_string_lossy().into_owned(),
            is_dir,
            size_bytes: if is_dir { 0.0 } else { meta.len() as f64 },
        });
    }

    let check_paths: Vec<String> = raw_entries
        .iter()
        .map(|e| {
            if e.is_dir {
                format!("{}/", e.rel_path)
            } else {
                e.rel_path.clone()
            }
        })
        .collect();
    let ignored = git_ignored_set(&root, &check_paths);

    let mut entries: Vec<FileTreeEntry> = raw_entries
        .into_iter()
        .filter(|e| {
            !ignored.contains(&e.rel_path) && !ignored.contains(&format!("{}/", e.rel_path))
        })
        .collect();

    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
    });

    Ok(entries)
}

fn search_files_inner(
    workspace_path: &str,
    query: &str,
    limit: usize,
) -> Result<Vec<FileTreeEntry>, String> {
    let root = canonicalize_workspace(workspace_path)?;
    let q = query.trim().to_lowercase();
    if q.is_empty() {
        return list_dir_inner(workspace_path, None);
    }
    let cap = limit.clamp(1, 200);

    // Prefer fast git index + untracked file listing when inside a git work tree.
    let candidates: Vec<String> = list_git_files(&root).unwrap_or_else(|| walk_non_git_files(&root));

    let mut scored: Vec<(u8, usize, String)> = Vec::new();
    for rel in candidates {
        let lower = rel.to_lowercase();
        let base_lower = rel
            .rsplit('/')
            .next()
            .unwrap_or(&rel)
            .to_lowercase();
        let rank = if base_lower == q {
            0
        } else if base_lower.starts_with(&q) {
            1
        } else if base_lower.contains(&q) {
            2
        } else if lower.contains(&q) {
            3
        } else {
            continue;
        };
        scored.push((rank, rel.len(), rel));
    }

    scored.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)).then_with(|| a.2.cmp(&b.2)));
    scored.truncate(cap);

    let mut out = Vec::with_capacity(scored.len());
    for (_, _, rel) in scored {
        let abs = root.join(&rel);
        let Ok(meta) = fs::metadata(&abs) else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let name = abs
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| rel.clone());
        out.push(FileTreeEntry {
            name,
            rel_path: rel,
            abs_path: abs.to_string_lossy().into_owned(),
            is_dir: false,
            size_bytes: meta.len() as f64,
        });
    }
    Ok(out)
}

fn list_git_files(root: &Path) -> Option<Vec<String>> {
    let output = Command::new("git")
        .arg("-C")
        .arg(root)
        .args(["ls-files", "--cached", "--others", "--exclude-standard", "-z"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let mut files = Vec::new();
    for slice in output.stdout.split(|b| *b == 0) {
        if slice.is_empty() {
            continue;
        }
        let rel = String::from_utf8_lossy(slice).into_owned();
        if rel.split('/').any(is_always_skipped) {
            continue;
        }
        files.push(rel);
    }
    Some(files)
}

fn walk_non_git_files(root: &Path) -> Vec<String> {
    let mut files = Vec::new();
    let mut queue = VecDeque::new();
    queue.push_back((String::new(), root.to_path_buf()));

    while let Some((rel_prefix, dir_path)) = queue.pop_front() {
        if files.len() >= MAX_SEARCH_WALK_FILES {
            break;
        }
        let Ok(read_dir) = fs::read_dir(&dir_path) else {
            continue;
        };
        for entry in read_dir.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.is_empty() || is_always_skipped(&name) {
                continue;
            }
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            // Avoid cycles via symlinked directories during recursive walk.
            if ft.is_symlink() {
                continue;
            }
            let rel = if rel_prefix.is_empty() {
                name
            } else {
                format!("{rel_prefix}/{name}")
            };
            if ft.is_dir() {
                queue.push_back((rel, entry.path()));
            } else if ft.is_file() {
                files.push(rel);
                if files.len() >= MAX_SEARCH_WALK_FILES {
                    break;
                }
            }
        }
    }
    files
}

fn classify_preview_kind(filename: &str) -> &'static str {
    let ext = Path::new(filename)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "md" | "markdown" | "mdx" => "markdown",
        "html" | "htm" => "html",
        "svg" => "svg",
        "pdf" => "pdf",
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "ico" | "avif" => "image",
        _ => "code",
    }
}

fn language_hint_for_file(filename: &str) -> Option<String> {
    let lower = filename.to_ascii_lowercase();
    match lower.as_str() {
        "dockerfile" | "containerfile" => return Some("dockerfile".to_owned()),
        "makefile" | "gnumakefile" => return Some("makefile".to_owned()),
        "cargo.lock" | "cargo.toml" => return Some("toml".to_owned()),
        ".gitignore" | ".env" | ".env.example" | ".env.local" => return Some("shell".to_owned()),
        _ => {}
    }
    let ext = Path::new(filename)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())?;
    let mapped = match ext.as_str() {
        "ts" | "mts" | "cts" => "typescript",
        "tsx" => "tsx",
        "js" | "mjs" | "cjs" => "javascript",
        "jsx" => "jsx",
        "rs" => "rust",
        "py" | "pyi" => "python",
        "go" => "go",
        "rb" => "ruby",
        "java" => "java",
        "kt" | "kts" => "kotlin",
        "swift" => "swift",
        "c" | "h" => "c",
        "cc" | "cpp" | "cxx" | "hpp" | "hh" => "cpp",
        "cs" => "csharp",
        "json" | "jsonc" => "json",
        "jsonl" => "json",
        "toml" => "toml",
        "yaml" | "yml" => "yaml",
        "xml" | "plist" | "svg" => "xml",
        "html" | "htm" => "html",
        "css" => "css",
        "scss" => "scss",
        "sql" => "sql",
        "sh" | "bash" | "zsh" => "bash",
        "md" | "markdown" | "mdx" => "markdown",
        "graphql" | "gql" => "graphql",
        "zig" => "zig",
        "lua" => "lua",
        "php" => "php",
        "txt" | "log" => return None,
        other => other,
    };
    Some(mapped.to_owned())
}

fn looks_binary(bytes: &[u8]) -> bool {
    let check_len = bytes.len().min(8192);
    bytes[..check_len].contains(&0)
}

fn count_lines(text: &str) -> usize {
    if text.is_empty() {
        0
    } else {
        text.lines().count()
    }
}

fn read_preview_inner(workspace_path: &str, raw_rel: &str) -> Result<FilePreview, String> {
    let root = canonicalize_workspace(workspace_path)?;
    let (rel_path, abs_path) = resolve_confined_existing(&root, raw_rel)?;
    if !abs_path.is_file() {
        return Err(format!("Not a file: {rel_path}"));
    }

    let meta = fs::metadata(&abs_path)
        .map_err(|err| format!("Failed to read file metadata: {err}"))?;
    let size_bytes = meta.len();
    let name = abs_path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| rel_path.clone());
    let base_kind = classify_preview_kind(&name);
    let language = language_hint_for_file(&name);

    let (preview_url, raw_url) = match base_kind {
        "html" | "svg" | "pdf" | "image" => {
            let (p, r) = workspace_preview_urls(&root, &rel_path, base_kind)?;
            (Some(p), Some(r))
        }
        _ => (None, None),
    };

    if base_kind == "pdf" || base_kind == "image" {
        return Ok(FilePreview {
            rel_path,
            abs_path: abs_path.to_string_lossy().into_owned(),
            name,
            kind: base_kind.to_owned(),
            language: None,
            size_bytes: size_bytes as f64,
            line_count: 0.0,
            text_content: None,
            preview_url,
            raw_url,
            truncated: false,
        });
    }

    if size_bytes > MAX_TEXT_PREVIEW_BYTES {
        return Ok(FilePreview {
            rel_path,
            abs_path: abs_path.to_string_lossy().into_owned(),
            name,
            kind: if base_kind == "code" {
                "too_large".to_owned()
            } else {
                base_kind.to_owned()
            },
            language,
            size_bytes: size_bytes as f64,
            line_count: 0.0,
            text_content: None,
            preview_url,
            raw_url,
            truncated: true,
        });
    }

    let bytes =
        fs::read(&abs_path).map_err(|err| format!("Failed to read '{}': {err}", rel_path))?;
    if looks_binary(&bytes) {
        return Ok(FilePreview {
            rel_path,
            abs_path: abs_path.to_string_lossy().into_owned(),
            name,
            kind: "binary".to_owned(),
            language: None,
            size_bytes: size_bytes as f64,
            line_count: 0.0,
            text_content: None,
            preview_url: None,
            raw_url: None,
            truncated: false,
        });
    }

    let text = match String::from_utf8(bytes) {
        Ok(s) => s,
        Err(err) => {
            let lossy = String::from_utf8_lossy(err.as_bytes()).into_owned();
            // Reject obviously binary non-UTF8 files where replacement chars dominate.
            let bad = lossy.chars().take(2048).filter(|c| *c == '\u{FFFD}').count();
            if bad > 32 {
                return Ok(FilePreview {
                    rel_path,
                    abs_path: abs_path.to_string_lossy().into_owned(),
                    name,
                    kind: "binary".to_owned(),
                    language: None,
                    size_bytes: size_bytes as f64,
                    line_count: 0.0,
                    text_content: None,
                    preview_url: None,
                    raw_url: None,
                    truncated: false,
                });
            }
            lossy
        }
    };

    let lines = count_lines(&text) as f64;
    Ok(FilePreview {
        rel_path,
        abs_path: abs_path.to_string_lossy().into_owned(),
        name,
        kind: base_kind.to_owned(),
        language,
        size_bytes: size_bytes as f64,
        line_count: lines,
        text_content: Some(text),
        preview_url,
        raw_url,
        truncated: false,
    })
}

struct GitContext {
    repo_root: PathBuf,
    workspace_prefix: String,
    branch: Option<String>,
    has_head: bool,
}

fn detect_git_context(workspace_root: &Path) -> Option<GitContext> {
    let top_out = Command::new("git")
        .arg("-C")
        .arg(workspace_root)
        .args(["rev-parse", "--show-toplevel"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !top_out.status.success() {
        return None;
    }
    let repo_raw = String::from_utf8_lossy(&top_out.stdout).trim().to_owned();
    if repo_raw.is_empty() {
        return None;
    }
    let repo_root = fs::canonicalize(Path::new(&repo_raw)).unwrap_or_else(|_| PathBuf::from(&repo_raw));
    let workspace_prefix = workspace_root
        .strip_prefix(&repo_root)
        .map(path_to_posix)
        .unwrap_or_default();

    let branch = Command::new("git")
        .arg("-C")
        .arg(workspace_root)
        .args(["rev-parse", "--abbrev-ref", "HEAD"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned())
        .filter(|s| !s.is_empty());

    let has_head = Command::new("git")
        .arg("-C")
        .arg(workspace_root)
        .args(["rev-parse", "--verify", "HEAD"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false);

    Some(GitContext {
        repo_root,
        workspace_prefix,
        branch,
        has_head,
    })
}

fn repo_rel_to_workspace_rel(repo_rel: &str, workspace_prefix: &str) -> Option<String> {
    let norm = repo_rel.replace('\\', "/");
    if workspace_prefix.is_empty() {
        return Some(norm);
    }
    let prefix_slash = format!("{workspace_prefix}/");
    norm.strip_prefix(&prefix_slash).map(str::to_owned)
}

fn workspace_rel_to_repo_rel(ws_rel: &str, workspace_prefix: &str) -> String {
    if workspace_prefix.is_empty() {
        ws_rel.to_owned()
    } else if ws_rel.is_empty() {
        workspace_prefix.to_owned()
    } else {
        format!("{workspace_prefix}/{ws_rel}")
    }
}

fn parse_numstat_z(stdout: &[u8], workspace_prefix: &str) -> HashMap<String, (u64, u64, bool)> {
    let mut stats: HashMap<String, (u64, u64, bool)> = HashMap::new();
    let tokens: Vec<&[u8]> = stdout.split(|b| *b == 0).collect();
    let mut i = 0;
    while i < tokens.len() {
        let entry = tokens[i];
        i += 1;
        if entry.is_empty() {
            continue;
        }
        let line = String::from_utf8_lossy(entry);
        let mut cols = line.splitn(3, '\t');
        let Some(add_s) = cols.next() else {
            continue;
        };
        let Some(del_s) = cols.next() else {
            continue;
        };
        let Some(path_part) = cols.next() else {
            continue;
        };

        // For renames in `git diff --numstat -z`, path_part is empty and the next two
        // NUL-delimited tokens are old_path and new_path.
        let repo_path = if path_part.is_empty() {
            let _old = tokens.get(i).copied();
            let new_tok = tokens.get(i + 1).copied();
            i += 2;
            let Some(nt) = new_tok else {
                continue;
            };
            String::from_utf8_lossy(nt).into_owned()
        } else {
            path_part.to_owned()
        };

        let Some(ws_rel) = repo_rel_to_workspace_rel(&repo_path, workspace_prefix) else {
            continue;
        };

        let is_bin = add_s == "-" || del_s == "-";
        let adds = add_s.parse::<u64>().unwrap_or(0);
        let dels = del_s.parse::<u64>().unwrap_or(0);
        let acc = stats.entry(ws_rel).or_insert((0, 0, false));
        acc.0 += adds;
        acc.1 += dels;
        acc.2 |= is_bin;
    }
    stats
}

fn collect_numstats(ctx: &GitContext, workspace_root: &Path) -> HashMap<String, (u64, u64, bool)> {
    if ctx.has_head {
        if let Ok(out) = Command::new("git")
            .arg("-C")
            .arg(workspace_root)
            .args(["diff", "--numstat", "-z", "HEAD", "--", "."])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output()
        {
            if out.status.success() {
                return parse_numstat_z(&out.stdout, &ctx.workspace_prefix);
            }
        }
    }

    let mut combined: HashMap<String, (u64, u64, bool)> = HashMap::new();
    for args in [
        &["diff", "--cached", "--numstat", "-z", "--", "."][..],
        &["diff", "--numstat", "-z", "--", "."][..],
    ] {
        if let Ok(out) = Command::new("git")
            .arg("-C")
            .arg(workspace_root)
            .args(args)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output()
        {
            if out.status.success() {
                for (k, (a, d, b)) in parse_numstat_z(&out.stdout, &ctx.workspace_prefix) {
                    let e = combined.entry(k).or_insert((0, 0, false));
                    e.0 += a;
                    e.1 += d;
                    e.2 |= b;
                }
            }
        }
    }
    combined
}

fn count_untracked_file_lines(abs_path: &Path) -> (u64, bool) {
    let Ok(meta) = fs::metadata(abs_path) else {
        return (0, false);
    };
    if !meta.is_file() {
        return (0, false);
    }
    if meta.len() > MAX_TEXT_PREVIEW_BYTES {
        return (0, false);
    }
    let Ok(mut file) = fs::File::open(abs_path) else {
        return (0, false);
    };
    let mut bytes = Vec::new();
    if file.read_to_end(&mut bytes).is_err() {
        return (0, false);
    }
    if looks_binary(&bytes) {
        return (0, true);
    }
    let text = String::from_utf8_lossy(&bytes);
    (count_lines(&text) as u64, false)
}

fn classify_git_status(x: char, y: char) -> &'static str {
    if x == '?' && y == '?' {
        return "untracked";
    }
    if x == 'U' || y == 'U' || (x == 'A' && y == 'A') || (x == 'D' && y == 'D') {
        return "conflicted";
    }
    if x == 'R' || y == 'R' {
        return "renamed";
    }
    if x == 'C' || y == 'C' {
        return "copied";
    }
    if x == 'D' || y == 'D' {
        return "deleted";
    }
    if x == 'A' {
        return "added";
    }
    "modified"
}

fn list_changes_inner(workspace_path: &str) -> Result<WorkspaceChangesSnapshot, String> {
    let root = canonicalize_workspace(workspace_path)?;
    let Some(ctx) = detect_git_context(&root) else {
        return Ok(WorkspaceChangesSnapshot {
            is_git: false,
            branch: None,
            files: Vec::new(),
            total_additions: 0.0,
            total_deletions: 0.0,
        });
    };

    let status_out = Command::new("git")
        .arg("-C")
        .arg(&root)
        .args(["status", "--porcelain=v1", "-z", "-uall", "--", "."])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|err| format!("Failed to run git status: {err}"))?;

    if !status_out.status.success() {
        let stderr = String::from_utf8_lossy(&status_out.stderr).trim().to_owned();
        return Err(if stderr.is_empty() {
            "git status failed.".to_owned()
        } else {
            stderr
        });
    }

    let numstats = collect_numstats(&ctx, &root);
    let tokens: Vec<&[u8]> = status_out.stdout.split(|b| *b == 0).collect();
    let mut files: Vec<GitChangeEntry> = Vec::new();
    let mut total_add: u64 = 0;
    let mut total_del: u64 = 0;

    let mut i = 0;
    while i < tokens.len() {
        let rec = tokens[i];
        i += 1;
        if rec.len() < 4 {
            continue;
        }
        let x = rec[0] as char;
        let y = rec[1] as char;
        let repo_path = String::from_utf8_lossy(&rec[3..]).into_owned();

        // In porcelain v1 `-z`, rename/copy records are followed immediately by the source path.
        let repo_old_path = if x == 'R' || y == 'R' || x == 'C' || y == 'C' {
            let next = tokens.get(i).copied();
            i += 1;
            next.filter(|s| !s.is_empty())
                .map(|s| String::from_utf8_lossy(s).into_owned())
        } else {
            None
        };

        if x == '!' && y == '!' {
            continue;
        }

        let Some(ws_rel) = repo_rel_to_workspace_rel(&repo_path, &ctx.workspace_prefix) else {
            continue;
        };
        let ws_old = repo_old_path
            .as_deref()
            .and_then(|op| repo_rel_to_workspace_rel(op, &ctx.workspace_prefix));

        let status = classify_git_status(x, y);
        let staged = x != ' ' && x != '?';
        let unstaged = y != ' ' && y != '?';
        let abs_path = root.join(&ws_rel);

        let (adds, dels, is_binary) = if status == "untracked" {
            let (lines, bin) = count_untracked_file_lines(&abs_path);
            (lines, 0, bin)
        } else if let Some(&(a, d, b)) = numstats.get(&ws_rel) {
            (a, d, b)
        } else {
            (0, 0, false)
        };

        total_add += adds;
        total_del += dels;

        files.push(GitChangeEntry {
            rel_path: ws_rel,
            old_path: ws_old,
            abs_path: abs_path.to_string_lossy().into_owned(),
            status: status.to_owned(),
            staged,
            unstaged,
            additions: adds as f64,
            deletions: dels as f64,
            is_binary,
        });
    }

    files.sort_by(|a, b| a.rel_path.to_lowercase().cmp(&b.rel_path.to_lowercase()));

    Ok(WorkspaceChangesSnapshot {
        is_git: true,
        branch: ctx.branch,
        files,
        total_additions: total_add as f64,
        total_deletions: total_del as f64,
    })
}

fn git_show_head_bytes(repo_root: &Path, repo_rel: &str) -> Option<Vec<u8>> {
    let spec = format!("HEAD:{repo_rel}");
    let out = Command::new("git")
        .arg("-C")
        .arg(repo_root)
        .args(["show", &spec])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if out.status.success() {
        Some(out.stdout)
    } else {
        None
    }
}

fn synthesize_added_patch(rel_path: &str, content: &str) -> String {
    let lines: Vec<&str> = content.lines().collect();
    let count = lines.len();
    let mut out = format!("--- /dev/null\n+++ b/{rel_path}\n@@ -0,0 +1,{count} @@\n");
    for line in lines {
        out.push('+');
        out.push_str(line);
        out.push('\n');
    }
    out
}

fn read_change_diff_inner(
    workspace_path: &str,
    raw_rel: &str,
    raw_old_path: Option<&str>,
    status: &str,
) -> Result<FileDiffDetail, String> {
    let root = canonicalize_workspace(workspace_path)?;
    let rel_path = normalize_relative_input(&root, raw_rel)?;
    if rel_path.is_empty() {
        return Err("File path cannot be empty.".to_owned());
    }
    let old_path = match raw_old_path {
        Some(op) if !op.trim().is_empty() => Some(normalize_relative_input(&root, op)?),
        _ => None,
    };

    let abs_path = root.join(&rel_path);
    if abs_path.exists() {
        let canon = fs::canonicalize(&abs_path)
            .map_err(|err| format!("Failed to resolve '{rel_path}': {err}"))?;
        if !canon.starts_with(&root) {
            return Err("Path resolves outside workspace.".to_owned());
        }
    }

    let ctx = detect_git_context(&root).ok_or_else(|| "Workspace is not a Git repository.".to_owned())?;
    let repo_rel = workspace_rel_to_repo_rel(&rel_path, &ctx.workspace_prefix);
    let repo_old_rel = old_path
        .as_deref()
        .map(|op| workspace_rel_to_repo_rel(op, &ctx.workspace_prefix))
        .unwrap_or_else(|| repo_rel.clone());

    let filename = Path::new(&rel_path)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| rel_path.clone());
    let language = language_hint_for_file(&filename);

    let old_bytes: Vec<u8> = if status == "untracked" || !ctx.has_head {
        Vec::new()
    } else {
        git_show_head_bytes(&ctx.repo_root, &repo_old_rel).unwrap_or_default()
    };

    let new_bytes: Vec<u8> = if status == "deleted" || !abs_path.is_file() {
        Vec::new()
    } else {
        let meta = fs::metadata(&abs_path)
            .map_err(|err| format!("Failed to stat '{rel_path}': {err}"))?;
        if meta.len() > MAX_TEXT_PREVIEW_BYTES {
            return Ok(FileDiffDetail {
                rel_path,
                old_path,
                abs_path: abs_path.to_string_lossy().into_owned(),
                status: status.to_owned(),
                language,
                is_binary: false,
                too_large: true,
                old_content: None,
                new_content: None,
                patch: None,
                additions: 0.0,
                deletions: 0.0,
            });
        }
        fs::read(&abs_path).map_err(|err| format!("Failed to read '{rel_path}': {err}"))?
    };

    let is_binary = looks_binary(&old_bytes) || looks_binary(&new_bytes);
    if is_binary {
        return Ok(FileDiffDetail {
            rel_path,
            old_path,
            abs_path: abs_path.to_string_lossy().into_owned(),
            status: status.to_owned(),
            language: None,
            is_binary: true,
            too_large: false,
            old_content: None,
            new_content: None,
            patch: None,
            additions: 0.0,
            deletions: 0.0,
        });
    }

    let mut patch: Option<String> = None;
    let mut additions: u64 = 0;
    let mut deletions: u64 = 0;

    if status == "untracked" {
        let new_str = String::from_utf8_lossy(&new_bytes);
        additions = count_lines(&new_str) as u64;
        patch = Some(synthesize_added_patch(&rel_path, &new_str));
    } else {
        let mut cmd = Command::new("git");
        cmd.arg("-C").arg(&ctx.repo_root);
        if ctx.has_head {
            cmd.args(["diff", "--no-color", "HEAD", "--"]);
        } else {
            cmd.args(["diff", "--no-color", "--cached", "--"]);
        }
        if repo_old_rel != repo_rel {
            cmd.arg(&repo_old_rel);
        }
        cmd.arg(&repo_rel);
        if let Ok(out) = cmd.stdout(Stdio::piped()).stderr(Stdio::null()).output() {
            if out.status.success() {
                let text = String::from_utf8_lossy(&out.stdout).into_owned();
                for line in text.lines() {
                    if line.starts_with('+') && !line.starts_with("+++") {
                        additions += 1;
                    } else if line.starts_with('-') && !line.starts_with("---") {
                        deletions += 1;
                    }
                }
                if !text.trim().is_empty() {
                    patch = Some(text);
                }
            }
        }
    }

    let too_large = old_bytes.len() > MAX_DIFF_SIDE_BYTES || new_bytes.len() > MAX_DIFF_SIDE_BYTES;
    let (old_content, new_content) = if too_large {
        (None, None)
    } else {
        (
            Some(String::from_utf8_lossy(&old_bytes).into_owned()),
            Some(String::from_utf8_lossy(&new_bytes).into_owned()),
        )
    };

    Ok(FileDiffDetail {
        rel_path,
        old_path,
        abs_path: abs_path.to_string_lossy().into_owned(),
        status: status.to_owned(),
        language,
        is_binary: false,
        too_large,
        old_content,
        new_content,
        patch,
        additions: additions as f64,
        deletions: deletions as f64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpStream;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "nsp-files-test-{label}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn run_git(dir: &Path, args: &[&str]) {
        let status = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .expect("git must be installed for tests");
        assert!(status.success(), "git {:?} failed", args);
    }

    #[test]
    fn lists_searches_and_previews_workspace_files_safely() {
        let dir = make_temp_dir("preview");
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::create_dir_all(dir.join("node_modules/pkg")).unwrap();
        fs::write(dir.join("README.md"), "# Hello\nWorld\n").unwrap();
        fs::write(dir.join("src/app.ts"), "export const answer = 42;\n").unwrap();
        fs::write(dir.join("node_modules/pkg/index.js"), "ignored").unwrap();
        fs::write(dir.join("diagram.svg"), "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>").unwrap();
        fs::write(dir.join("blob.bin"), [0u8, 1, 2, 3, 0, 255]).unwrap();

        let ws = dir.to_string_lossy().into_owned();
        let root_items = list_dir_inner(&ws, None).unwrap();
        // Folders come first; node_modules is skipped.
        assert_eq!(root_items[0].name, "src");
        assert!(root_items[0].is_dir);
        assert!(!root_items.iter().any(|e| e.name == "node_modules"));

        // Path traversal is rejected.
        assert!(list_dir_inner(&ws, Some("../")).is_err());
        assert!(read_preview_inner(&ws, "../etc/passwd").is_err());

        // Recursive search finds nested file cleanly.
        let found = search_files_inner(&ws, "app.ts", 20).unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].rel_path, "src/app.ts");

        // Code preview returns text, line count, and language hint.
        let code = read_preview_inner(&ws, "src/app.ts").unwrap();
        assert_eq!(code.kind, "code");
        assert_eq!(code.language.as_deref(), Some("typescript"));
        assert_eq!(code.line_count, 1.0);
        assert!(code.text_content.as_deref().unwrap().contains("answer = 42"));

        // Markdown preview returns markdown kind.
        let md = read_preview_inner(&ws, "README.md").unwrap();
        assert_eq!(md.kind, "markdown");
        assert_eq!(md.line_count, 2.0);

        // SVG preview returns loopback preview_url & raw_url that serves live bytes.
        let svg = read_preview_inner(&ws, "diagram.svg").unwrap();
        assert_eq!(svg.kind, "svg");
        let raw_url = svg.raw_url.as_deref().unwrap();
        let host_port = raw_url
            .strip_prefix("http://")
            .unwrap()
            .split('/')
            .next()
            .unwrap();
        let req_path = &raw_url["http://".len() + host_port.len()..];
        let mut conn = TcpStream::connect(host_port).unwrap();
        write!(conn, "GET {req_path} HTTP/1.1\r\nHost: {host_port}\r\nConnection: close\r\n\r\n")
            .unwrap();
        let mut resp = String::new();
        conn.read_to_string(&mut resp).unwrap();
        assert!(resp.starts_with("HTTP/1.1 200 OK"));
        assert!(resp.contains("image/svg+xml"));
        assert!(resp.contains("<svg"));

        // Binary detection works cleanly.
        let bin = read_preview_inner(&ws, "blob.bin").unwrap();
        assert_eq!(bin.kind, "binary");
        assert!(bin.text_content.is_none());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn inspects_git_changes_and_reads_old_new_diffs() {
        let dir = make_temp_dir("git");
        run_git(&dir, &["init"]);
        run_git(&dir, &["config", "user.name", "Test"]);
        run_git(&dir, &["config", "user.email", "test@example.com"]);

        fs::create_dir_all(dir.join("src")).unwrap();
        fs::write(dir.join("src/main.rs"), "fn main() {\n    println!(\"v1\");\n}\n").unwrap();
        fs::write(dir.join("old.txt"), "rename me\n").unwrap();
        fs::write(dir.join("remove.txt"), "bye\n").unwrap();
        run_git(&dir, &["add", "."]);
        run_git(&dir, &["commit", "-m", "init"]);

        // Make modified, renamed, deleted, and untracked changes.
        fs::write(
            dir.join("src/main.rs"),
            "fn main() {\n    println!(\"v2\");\n    println!(\"extra\");\n}\n",
        )
        .unwrap();
        run_git(&dir, &["mv", "old.txt", "renamed.txt"]);
        fs::remove_file(dir.join("remove.txt")).unwrap();
        fs::write(dir.join("new_note.md"), "# New\nLine 2\n").unwrap();

        let ws = dir.to_string_lossy().into_owned();
        let snap = list_changes_inner(&ws).unwrap();
        assert!(snap.is_git);
        assert_eq!(snap.files.len(), 4);

        let main_entry = snap.files.iter().find(|f| f.rel_path == "src/main.rs").unwrap();
        assert_eq!(main_entry.status, "modified");
        assert!(main_entry.unstaged);
        assert_eq!(main_entry.additions, 2.0);
        assert_eq!(main_entry.deletions, 1.0);

        let renamed_entry = snap.files.iter().find(|f| f.rel_path == "renamed.txt").unwrap();
        assert_eq!(renamed_entry.status, "renamed");
        assert_eq!(renamed_entry.old_path.as_deref(), Some("old.txt"));
        assert!(renamed_entry.staged);

        let deleted_entry = snap.files.iter().find(|f| f.rel_path == "remove.txt").unwrap();
        assert_eq!(deleted_entry.status, "deleted");

        let untracked_entry = snap.files.iter().find(|f| f.rel_path == "new_note.md").unwrap();
        assert_eq!(untracked_entry.status, "untracked");
        assert_eq!(untracked_entry.additions, 2.0);

        let main_diff =
            read_change_diff_inner(&ws, "src/main.rs", None, "modified").unwrap();
        assert_eq!(main_diff.language.as_deref(), Some("rust"));
        assert!(main_diff.old_content.as_deref().unwrap().contains("v1"));
        assert!(main_diff.new_content.as_deref().unwrap().contains("extra"));
        assert!(main_diff.patch.as_deref().unwrap().contains("+    println!(\"extra\");"));

        let untracked_diff =
            read_change_diff_inner(&ws, "new_note.md", None, "untracked").unwrap();
        assert_eq!(untracked_diff.old_content.as_deref(), Some(""));
        assert!(untracked_diff.new_content.as_deref().unwrap().contains("# New"));
        assert!(untracked_diff.patch.as_deref().unwrap().contains("+++ b/new_note.md"));

        let deleted_diff =
            read_change_diff_inner(&ws, "remove.txt", None, "deleted").unwrap();
        assert!(deleted_diff.old_content.as_deref().unwrap().contains("bye"));
        assert_eq!(deleted_diff.new_content.as_deref(), Some(""));

        let _ = fs::remove_dir_all(&dir);
    }
}
