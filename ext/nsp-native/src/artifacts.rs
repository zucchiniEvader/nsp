//! Native Artifacts store, version manager, and loopback HTTP preview server for NSP.
//!
//! Artifacts published by Pi (via `artifact_publish` in `nsp-bridge.mjs` or `Artifacts.publish`)
//! are stored cleanly under `<agent-dir>/nsp/artifacts/` so project repositories stay untouched.
//!
//! A lightweight, zero-dependency `127.0.0.1` HTTP server (ephemeral port + random per-process
//! path token + HTTP `Range` support) serves HTML, PDF, SVG, and image versions directly to
//! NSH's `<WebView>` so macOS WKWebView / Windows WebView2 render interactive HTML and native
//! PDF documents inline.

use std::collections::hash_map::RandomState;
use std::collections::HashMap;
use std::env;
use std::fs;
use std::hash::{BuildHasher, Hasher};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

use crate::packages::resolve_agent_dir;
use crate::workspace::expand_tilde;

const MAX_INLINE_TEXT_BYTES: usize = 512 * 1024;
const MAX_PUBLISH_FILE_BYTES: u64 = 50 * 1024 * 1024;

/// Metadata for a single immutable version of an artifact.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsObject)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactVersionInfo {
    /// 1-based monotonically increasing version number.
    pub version: u32,
    /// Filename stored inside `items/<id>/v<version>/`.
    pub filename: String,
    /// Content-Type served for this version (e.g. `"text/html; charset=utf-8"`, `"application/pdf"`).
    pub mime_type: String,
    /// Size of the snapshot file in bytes.
    pub size_bytes: f64,
    /// Creation timestamp (epoch milliseconds).
    pub created_ms: f64,
    /// Optional changelog / note for this revision.
    pub summary: Option<String>,
}

/// Summary metadata for a published artifact shown in the right-hand Artifacts panel.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsObject)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactSummary {
    /// Stable URL-safe identifier (e.g. `"q4-metrics-dashboard"`).
    pub id: String,
    /// Optional logical slug requested by Pi within a session (used to match revisions cleanly).
    #[serde(default)]
    pub slug: Option<String>,
    /// Human-readable display title.
    pub title: String,
    /// Canonical kind: `"html"`, `"pdf"`, `"svg"`, `"markdown"`, `"image"`, or `"code"`.
    pub kind: String,
    /// Optional one-line description.
    pub description: Option<String>,
    /// Canonical project path where this artifact was published, when scoped to a project.
    pub project_path: Option<String>,
    /// Optional Pi session ID associated with the artifact.
    pub session_id: Option<String>,
    /// Creation timestamp (epoch milliseconds).
    pub created_ms: f64,
    /// Latest revision timestamp (epoch milliseconds).
    pub updated_ms: f64,
    /// Highest version number currently published.
    pub latest_version: u32,
    /// Ordered revision history (oldest to newest).
    pub versions: Vec<ArtifactVersionInfo>,
}

/// Full detail for rendering one selected version of an artifact in the preview pane.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct ArtifactDetail {
    /// Parent artifact metadata.
    pub summary: ArtifactSummary,
    /// Active version number being viewed.
    pub active_version: u32,
    /// Filename of the active version.
    pub filename: String,
    /// MIME type of the active version.
    pub mime_type: String,
    /// Size in bytes of the active version.
    pub size_bytes: f64,
    /// Absolute path on disk to the version snapshot (for Reveal in Finder / Open externally).
    pub file_path: String,
    /// Loopback HTTP URL (`http://127.0.0.1:<port>/p/<token>/...`) for `<WebView>` preview.
    pub preview_url: String,
    /// Direct raw file URL on the loopback server (useful for opening HTML/PDF in external browser).
    pub raw_url: String,
    /// UTF-8 text content for text-backed kinds (`html`, `svg`, `markdown`, `code`), when <= 512 KB.
    pub text_content: Option<String>,
    /// Whether `text_content` was omitted because the file is binary or exceeds the inline cap.
    pub text_truncated: bool,
}

/// Payload to publish a new artifact or append a new revision to an existing artifact.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct PublishArtifactInput {
    /// Optional stable slug; if omitted, derived from `title`.
    pub id: Option<String>,
    /// Human-readable title.
    pub title: String,
    /// Optional kind (`"html"`, `"pdf"`, `"svg"`, `"markdown"`, `"image"`, `"code"`). Auto-detected when omitted.
    pub kind: Option<String>,
    /// Inline UTF-8 content (used when `file_path` is not set).
    pub content: Option<String>,
    /// Existing local file path to snapshot into the artifact store (ideal for PDFs, images, generated HTML).
    pub file_path: Option<String>,
    /// Optional preferred filename (e.g. `"report.pdf"`, `"dashboard.html"`).
    pub filename: Option<String>,
    /// Optional one-line description.
    pub description: Option<String>,
    /// Optional revision note.
    pub summary: Option<String>,
    /// Optional project path that owns this artifact.
    pub project_path: Option<String>,
    /// Optional Pi session ID.
    pub session_id: Option<String>,
}

/// Native Artifacts store and loopback preview server.
#[module]
pub struct Artifacts;

static INDEX_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static PREVIEW_SERVER: OnceLock<Result<PreviewServerHandle, String>> = OnceLock::new();
static WORKSPACE_ROOTS: OnceLock<Mutex<HashMap<String, PathBuf>>> = OnceLock::new();

#[derive(Debug, Clone)]
struct PreviewServerHandle {
    port: u16,
    token: String,
}

fn index_lock() -> &'static Mutex<()> {
    INDEX_LOCK.get_or_init(|| Mutex::new(()))
}

/// Returns `<agent-dir>/nsp/artifacts` (overridable via `NSP_ARTIFACTS_ROOT`).
pub(crate) fn resolve_artifacts_root() -> PathBuf {
    if let Ok(env_root) = env::var("NSP_ARTIFACTS_ROOT") {
        let trimmed = env_root.trim();
        if !trimmed.is_empty() {
            return expand_tilde(trimmed);
        }
    }
    resolve_agent_dir().join("nsp").join("artifacts")
}

#[module]
impl Artifacts {
    /// Returns the resolved root directory where NSP stores published artifacts.
    pub fn artifacts_root() -> String {
        resolve_artifacts_root().to_string_lossy().into_owned()
    }

    /// Lists published artifacts strictly belonging to `session_id` (newest updated first).
    /// Returns an empty list when `session_id` is empty so artifacts never leak across sessions.
    pub async fn list(session_id: String) -> Vec<ArtifactSummary> {
        let (tx, rx) = async_channel::bounded::<Vec<ArtifactSummary>>(1);
        thread::spawn(move || {
            let root = resolve_artifacts_root();
            let list = list_artifacts_in(&root, &session_id);
            let _ = tx.send_blocking(list);
        });
        rx.recv().await.unwrap_or_default()
    }

    /// Loads one artifact version together with its live loopback preview URL and optional source text.
    pub async fn get_version(id: String, version: Option<u32>) -> Result<ArtifactDetail, String> {
        let (tx, rx) = async_channel::bounded::<Result<ArtifactDetail, String>>(1);
        thread::spawn(move || {
            let root = resolve_artifacts_root();
            let res = get_artifact_version_in(&root, &id, version);
            let _ = tx.send_blocking(res);
        });
        rx.recv()
            .await
            .unwrap_or_else(|_| Err("Artifact loader worker terminated unexpectedly.".to_owned()))
    }

    /// Publishes a new artifact or appends a new immutable version to an existing artifact.
    pub async fn publish(input: PublishArtifactInput) -> Result<ArtifactSummary, String> {
        let (tx, rx) = async_channel::bounded::<Result<ArtifactSummary, String>>(1);
        thread::spawn(move || {
            let root = resolve_artifacts_root();
            let res = publish_artifact_in(&root, &input);
            let _ = tx.send_blocking(res);
        });
        rx.recv()
            .await
            .unwrap_or_else(|_| Err("Artifact publish worker terminated unexpectedly.".to_owned()))
    }

    /// Permanently removes an artifact and all of its stored version snapshots.
    pub async fn delete(id: String) -> Result<bool, String> {
        let (tx, rx) = async_channel::bounded::<Result<bool, String>>(1);
        thread::spawn(move || {
            let root = resolve_artifacts_root();
            let res = delete_artifact_in(&root, &id);
            let _ = tx.send_blocking(res);
        });
        rx.recv()
            .await
            .unwrap_or_else(|_| Err("Artifact delete worker terminated unexpectedly.".to_owned()))
    }
}

fn now_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as f64
}

fn canonical_path_str(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let expanded = expand_tilde(trimmed);
    fs::canonicalize(&expanded)
        .unwrap_or(expanded)
        .to_string_lossy()
        .into_owned()
}

pub(crate) fn sanitize_artifact_id(raw: &str) -> Option<String> {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.trim().to_lowercase().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch);
            prev_dash = false;
        } else if (ch == '-' || ch == '_' || ch.is_whitespace() || ch == '.') && !out.is_empty() && !prev_dash {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= 64 {
            break;
        }
    }
    let trimmed = out.trim_matches(['-', '_']).to_owned();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        None
    } else {
        Some(trimmed)
    }
}

fn sanitize_filename(raw: &str, default_ext: &str) -> String {
    let base = Path::new(raw)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .trim();
    let cleaned: String = base
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
        .take(96)
        .collect();
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." || cleaned.starts_with('.') {
        format!("artifact.{default_ext}")
    } else {
        cleaned
    }
}

fn infer_kind(explicit_kind: Option<&str>, filename: Option<&str>) -> String {
    if let Some(raw) = explicit_kind.map(str::trim).filter(|s| !s.is_empty()) {
        match raw.to_lowercase().as_str() {
            "html" | "htm" => return "html".to_owned(),
            "pdf" => return "pdf".to_owned(),
            "svg" => return "svg".to_owned(),
            "markdown" | "md" => return "markdown".to_owned(),
            "image" | "png" | "jpg" | "jpeg" | "webp" | "gif" => return "image".to_owned(),
            "code" | "text" | "json" | "csv" | "txt" => return "code".to_owned(),
            _ => {}
        }
    }
    let ext = filename
        .and_then(|f| Path::new(f).extension())
        .and_then(|e| e.to_str())
        .map(|s| s.to_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "html" | "htm" => "html".to_owned(),
        "pdf" => "pdf".to_owned(),
        "svg" => "svg".to_owned(),
        "md" | "markdown" => "markdown".to_owned(),
        "png" | "jpg" | "jpeg" | "webp" | "gif" | "avif" => "image".to_owned(),
        _ => "code".to_owned(),
    }
}

fn default_extension_for_kind(kind: &str) -> &'static str {
    match kind {
        "html" => "html",
        "pdf" => "pdf",
        "svg" => "svg",
        "markdown" => "md",
        "image" => "png",
        _ => "txt",
    }
}

fn mime_type_for(kind: &str, filename: &str) -> String {
    let ext = Path::new(filename)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8".to_owned(),
        "pdf" => "application/pdf".to_owned(),
        "svg" => "image/svg+xml".to_owned(),
        "md" | "markdown" => "text/markdown; charset=utf-8".to_owned(),
        "png" => "image/png".to_owned(),
        "jpg" | "jpeg" => "image/jpeg".to_owned(),
        "webp" => "image/webp".to_owned(),
        "gif" => "image/gif".to_owned(),
        "json" => "application/json; charset=utf-8".to_owned(),
        "csv" => "text/csv; charset=utf-8".to_owned(),
        "css" => "text/css; charset=utf-8".to_owned(),
        "js" | "mjs" => "text/javascript; charset=utf-8".to_owned(),
        _ => match kind {
            "html" => "text/html; charset=utf-8".to_owned(),
            "pdf" => "application/pdf".to_owned(),
            "svg" => "image/svg+xml".to_owned(),
            "markdown" => "text/markdown; charset=utf-8".to_owned(),
            "image" => "image/png".to_owned(),
            _ => "text/plain; charset=utf-8".to_owned(),
        },
    }
}

fn is_text_kind(kind: &str) -> bool {
    matches!(kind, "html" | "svg" | "markdown" | "code")
}

fn read_index(root: &Path) -> Vec<ArtifactSummary> {
    let path = root.join("index.json");
    let raw = match fs::read_to_string(&path) {
        Ok(s) => s,
        Err(_) => return Vec::new(),
    };
    serde_json::from_str::<Vec<ArtifactSummary>>(&raw).unwrap_or_default()
}

fn write_index_atomic(root: &Path, items: &[ArtifactSummary]) -> Result<(), String> {
    fs::create_dir_all(root)
        .map_err(|err| format!("Failed to create {}: {err}", root.display()))?;
    let path = root.join("index.json");
    let serialized = serde_json::to_string_pretty(items)
        .map_err(|err| format!("Failed to serialize artifacts index: {err}"))?;
    let tmp = root.join(format!(".index.json.tmp.{}", std::process::id()));
    fs::write(&tmp, format!("{serialized}\n"))
        .map_err(|err| format!("Failed to write artifacts index: {err}"))?;
    fs::rename(&tmp, &path).map_err(|err| {
        let _ = fs::remove_file(&tmp);
        format!("Failed to save {}: {err}", path.display())
    })?;
    Ok(())
}

fn session_short_tag(session_id: &str) -> String {
    let mut hash: u32 = 0x811c_9dc5;
    for b in session_id.as_bytes() {
        hash ^= *b as u32;
        hash = hash.wrapping_mul(0x0100_0193);
    }
    format!("{hash:08x}")
}

fn scoped_artifact_id(base_slug: &str, session_id: Option<&str>) -> String {
    let Some(sid) = session_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return format!("{base_slug}-{}", now_ms() as u64);
    };
    let prefix = base_slug.get(..55).unwrap_or(base_slug).trim_end_matches('-');
    let tag = session_short_tag(sid);
    if prefix.is_empty() {
        format!("artifact-{tag}")
    } else {
        format!("{prefix}-{tag}")
    }
}

pub(crate) fn list_artifacts_in(root: &Path, session_id: &str) -> Vec<ArtifactSummary> {
    let target = session_id.trim();
    if target.is_empty() {
        return Vec::new();
    }
    let mut list = read_index(root);
    list.retain(|item| item.session_id.as_deref().map(str::trim) == Some(target));
    list.sort_by(|a, b| {
        b.updated_ms
            .partial_cmp(&a.updated_ms)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    list
}

pub(crate) fn publish_artifact_in(
    root: &Path,
    input: &PublishArtifactInput,
) -> Result<ArtifactSummary, String> {
    let title = input.title.trim();
    if title.is_empty() {
        return Err("Artifact title cannot be empty.".to_owned());
    }

    let base_slug = input
        .id
        .as_deref()
        .and_then(sanitize_artifact_id)
        .or_else(|| sanitize_artifact_id(title))
        .unwrap_or_else(|| format!("artifact-{}", now_ms() as u64));

    let normalized_session = input
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    let source_path = input
        .file_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(expand_tilde);

    let inferred_name = input
        .filename
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            source_path
                .as_ref()
                .and_then(|p| p.file_name())
                .and_then(|n| n.to_str())
                .map(str::to_owned)
        });

    let kind = infer_kind(input.kind.as_deref(), inferred_name.as_deref());
    let default_ext = default_extension_for_kind(&kind);
    let default_file = if kind == "html" {
        "index.html".to_owned()
    } else {
        format!("{base_slug}.{default_ext}")
    };
    let filename = sanitize_filename(
        inferred_name.as_deref().unwrap_or(&default_file),
        default_ext,
    );
    let mime_type = mime_type_for(&kind, &filename);

    let bytes: Vec<u8> = if let Some(ref src) = source_path {
        let meta = fs::metadata(src)
            .map_err(|err| format!("Artifact source file not found ({}): {err}", src.display()))?;
        if !meta.is_file() {
            return Err(format!("Artifact source is not a file: {}", src.display()));
        }
        if meta.len() > MAX_PUBLISH_FILE_BYTES {
            return Err("Artifact file exceeds the 50 MB snapshot limit.".to_owned());
        }
        fs::read(src)
            .map_err(|err| format!("Failed to read artifact file {}: {err}", src.display()))?
    } else if let Some(ref content) = input.content {
        content.as_bytes().to_vec()
    } else {
        return Err("Provide either inline `content` or an existing `filePath`.".to_owned());
    };

    let _guard = index_lock()
        .lock()
        .map_err(|_| "Artifacts index lock poisoned.".to_owned())?;

    let mut items = read_index(root);
    let now = now_ms();

    let existing_idx = items.iter().position(|item| {
        let same_session = match (item.session_id.as_deref(), normalized_session.as_deref()) {
            (Some(a), Some(b)) => a.trim() == b,
            (None, None) => true,
            _ => false,
        };
        if !same_session {
            return false;
        }
        item.id == base_slug || item.slug.as_deref() == Some(base_slug.as_str())
    });

    let (id, next_version) = if let Some(idx) = existing_idx {
        (items[idx].id.clone(), items[idx].latest_version + 1)
    } else {
        let mut candidate = if items.iter().any(|item| item.id == base_slug) {
            scoped_artifact_id(&base_slug, normalized_session.as_deref())
        } else {
            base_slug.clone()
        };
        let mut suffix = 2u32;
        while items.iter().any(|item| item.id == candidate) {
            candidate = format!("{}-{suffix}", scoped_artifact_id(&base_slug, normalized_session.as_deref()));
            suffix += 1;
        }
        (candidate, 1)
    };

    let version_dir = root.join("items").join(&id).join(format!("v{next_version}"));
    fs::create_dir_all(&version_dir)
        .map_err(|err| format!("Failed to create {}: {err}", version_dir.display()))?;
    let dest_file = version_dir.join(&filename);
    fs::write(&dest_file, &bytes)
        .map_err(|err| format!("Failed to write artifact file {}: {err}", dest_file.display()))?;

    let version_info = ArtifactVersionInfo {
        version: next_version,
        filename,
        mime_type,
        size_bytes: bytes.len() as f64,
        created_ms: now,
        summary: input
            .summary
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
    };

    let normalized_project = input
        .project_path
        .as_deref()
        .map(canonical_path_str)
        .filter(|s| !s.is_empty());

    let updated = if let Some(idx) = existing_idx {
        let existing = &mut items[idx];
        existing.title = title.to_owned();
        existing.kind = kind;
        if existing.slug.is_none() {
            existing.slug = Some(base_slug);
        }
        if let Some(desc) = input
            .description
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            existing.description = Some(desc.to_owned());
        }
        if normalized_project.is_some() {
            existing.project_path = normalized_project;
        }
        if normalized_session.is_some() {
            existing.session_id = normalized_session;
        }
        existing.updated_ms = now;
        existing.latest_version = next_version;
        existing.versions.push(version_info);
        existing.clone()
    } else {
        let created = ArtifactSummary {
            id: id.clone(),
            slug: Some(base_slug),
            title: title.to_owned(),
            kind,
            description: input
                .description
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned),
            project_path: normalized_project,
            session_id: normalized_session,
            created_ms: now,
            updated_ms: now,
            latest_version: next_version,
            versions: vec![version_info],
        };
        items.insert(0, created.clone());
        created
    };

    write_index_atomic(root, &items)?;
    Ok(updated)
}

pub(crate) fn delete_artifact_in(root: &Path, id: &str) -> Result<bool, String> {
    let safe_id = sanitize_artifact_id(id).ok_or_else(|| "Invalid artifact ID.".to_owned())?;
    let _guard = index_lock()
        .lock()
        .map_err(|_| "Artifacts index lock poisoned.".to_owned())?;

    let mut items = read_index(root);
    let before = items.len();
    items.retain(|item| item.id != safe_id);
    if items.len() == before {
        return Ok(false);
    }

    let item_dir = root.join("items").join(&safe_id);
    if item_dir.exists() {
        let _ = fs::remove_dir_all(&item_dir);
    }
    write_index_atomic(root, &items)?;
    Ok(true)
}

pub(crate) fn get_artifact_version_in(
    root: &Path,
    id: &str,
    version: Option<u32>,
) -> Result<ArtifactDetail, String> {
    let safe_id = sanitize_artifact_id(id).ok_or_else(|| "Invalid artifact ID.".to_owned())?;
    let items = read_index(root);
    let summary = items
        .into_iter()
        .find(|item| item.id == safe_id)
        .ok_or_else(|| format!("Artifact \"{safe_id}\" not found."))?;

    let target_ver = version.unwrap_or(summary.latest_version);
    let ver_info = summary
        .versions
        .iter()
        .find(|v| v.version == target_ver)
        .or_else(|| summary.versions.last())
        .cloned()
        .ok_or_else(|| format!("Artifact \"{safe_id}\" has no published versions."))?;

    let file_path = root
        .join("items")
        .join(&safe_id)
        .join(format!("v{}", ver_info.version))
        .join(&ver_info.filename);
    if !file_path.is_file() {
        return Err(format!(
            "Artifact file is missing on disk: {}",
            file_path.display()
        ));
    }

    let (text_content, text_truncated) = if is_text_kind(&summary.kind) {
        let meta_len = fs::metadata(&file_path).map(|m| m.len() as usize).unwrap_or(0);
        if meta_len <= MAX_INLINE_TEXT_BYTES {
            match fs::read_to_string(&file_path) {
                Ok(text) => (Some(text), false),
                Err(_) => (None, false),
            }
        } else {
            (None, true)
        }
    } else {
        (None, false)
    };

    let server = ensure_preview_server()?;
    let encoded_name = percent_encode_segment(&ver_info.filename);
    let base_path = format!(
        "http://127.0.0.1:{}/p/{}/{}/v{}/{}",
        server.port, server.token, safe_id, ver_info.version, encoded_name
    );
    let preview_url = if summary.kind == "svg" || summary.kind == "image" {
        format!("{base_path}?wrap=1")
    } else {
        base_path.clone()
    };

    Ok(ArtifactDetail {
        summary,
        active_version: ver_info.version,
        filename: ver_info.filename,
        mime_type: ver_info.mime_type,
        size_bytes: ver_info.size_bytes,
        file_path: file_path.to_string_lossy().into_owned(),
        preview_url,
        raw_url: base_path,
        text_content,
        text_truncated,
    })
}

fn generate_session_token() -> String {
    let mut parts = String::with_capacity(32);
    for round in 0..4u64 {
        let mut h = RandomState::new().build_hasher();
        h.write_u64(round);
        h.write_u32(std::process::id());
        h.write_u128(
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos(),
        );
        parts.push_str(&format!("{:016x}", h.finish()));
    }
    parts.truncate(32);
    parts
}

fn ensure_preview_server() -> Result<PreviewServerHandle, String> {
    PREVIEW_SERVER
        .get_or_init(|| start_preview_server())
        .clone()
}

fn start_preview_server() -> Result<PreviewServerHandle, String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|err| format!("Failed to start local artifact preview server: {err}"))?;
    let port = listener
        .local_addr()
        .map_err(|err| format!("Failed to read preview server port: {err}"))?
        .port();
    let token = generate_session_token();
    let expected_token = token.clone();

    thread::spawn(move || {
        for incoming in listener.incoming() {
            let Ok(stream) = incoming else {
                continue;
            };
            let tok = expected_token.clone();
            thread::spawn(move || {
                let _ = handle_preview_connection(stream, &tok);
            });
        }
    });

    Ok(PreviewServerHandle { port, token })
}

fn handle_preview_connection(mut stream: TcpStream, expected_token: &str) -> std::io::Result<()> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(15)));

    let mut reader = BufReader::new(stream.try_clone()?);
    let mut request_line = String::new();
    if reader.read_line(&mut request_line)? == 0 {
        return Ok(());
    }

    let mut req_parts = request_line.split_whitespace();
    let method = req_parts.next().unwrap_or("");
    let raw_target = req_parts.next().unwrap_or("");

    let mut range_header: Option<String> = None;
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line)?;
        if n == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("range") {
                range_header = Some(v.trim().to_owned());
            }
        }
    }

    if method != "GET" && method != "HEAD" {
        return write_simple_response(&mut stream, "405 Method Not Allowed", "text/plain", b"Method Not Allowed");
    }

    let (path_only, query) = raw_target
        .split_once('?')
        .map(|(p, q)| (p, Some(q)))
        .unwrap_or((raw_target, None));
    let segments: Vec<&str> = path_only.trim_start_matches('/').split('/').collect();

    // Workspace read-only file route: /w/<token>/<root-key>/<rel-path...>
    if segments.len() >= 4 && segments[0] == "w" {
        if segments[1] != expected_token {
            return write_simple_response(&mut stream, "403 Forbidden", "text/plain", b"Forbidden");
        }
        return handle_workspace_preview_request(
            &mut stream,
            method,
            expected_token,
            segments[2],
            &segments[3..],
            query,
            range_header.as_deref(),
        );
    }

    // Artifact preview route: /p/<token>/<artifact-id>/v<N>/<filename>
    if segments.len() != 5 || segments[0] != "p" {
        return write_simple_response(&mut stream, "404 Not Found", "text/plain", b"Not Found");
    }
    if segments[1] != expected_token {
        return write_simple_response(&mut stream, "403 Forbidden", "text/plain", b"Forbidden");
    }

    let Some(safe_id) = sanitize_artifact_id(segments[2]) else {
        return write_simple_response(&mut stream, "400 Bad Request", "text/plain", b"Invalid artifact ID");
    };
    let Some(ver_num) = segments[3]
        .strip_prefix('v')
        .and_then(|v| v.parse::<u32>().ok())
        .filter(|&v| v > 0)
    else {
        return write_simple_response(&mut stream, "400 Bad Request", "text/plain", b"Invalid version");
    };
    let decoded_name = percent_decode(segments[4]);
    if decoded_name.is_empty()
        || decoded_name.contains('/')
        || decoded_name.contains('\\')
        || decoded_name.contains("..")
    {
        return write_simple_response(&mut stream, "400 Bad Request", "text/plain", b"Invalid filename");
    }

    let root = resolve_artifacts_root();
    let version_dir = root.join("items").join(&safe_id).join(format!("v{ver_num}"));
    let file_path = version_dir.join(&decoded_name);
    if !file_path.is_file() {
        return write_simple_response(&mut stream, "404 Not Found", "text/plain", b"Artifact not found");
    }

    let kind = infer_kind(None, Some(&decoded_name));
    let mime = mime_type_for(&kind, &decoded_name);

    // Optional clean centered canvas wrapper for SVG and raster images in WebView.
    let wrap_requested = query
        .map(|q| q.split('&').any(|pair| pair == "wrap=1"))
        .unwrap_or(false);
    if wrap_requested && (kind == "svg" || kind == "image") {
        let raw_path = format!(
            "/p/{}/{}/v{}/{}",
            expected_token,
            safe_id,
            ver_num,
            percent_encode_segment(&decoded_name)
        );
        let wrapper_html = build_media_wrapper_html(&raw_path, &decoded_name);
        let body = wrapper_html.into_bytes();
        let headers = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n",
            body.len()
        );
        stream.write_all(headers.as_bytes())?;
        if method == "GET" {
            stream.write_all(&body)?;
        }
        return stream.flush();
    }

    serve_file_with_ranges(
        &mut stream,
        method,
        &file_path,
        &decoded_name,
        &mime,
        range_header.as_deref(),
    )
}

fn handle_workspace_preview_request(
    stream: &mut TcpStream,
    method: &str,
    expected_token: &str,
    root_key: &str,
    rel_segments: &[&str],
    query: Option<&str>,
    range_header: Option<&str>,
) -> std::io::Result<()> {
    let root_dir = {
        let map = WORKSPACE_ROOTS
            .get_or_init(|| Mutex::new(HashMap::new()))
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.get(root_key).cloned()
    };
    let Some(root_dir) = root_dir else {
        return write_simple_response(
            stream,
            "404 Not Found",
            "text/plain",
            b"Workspace not registered",
        );
    };

    let mut target = root_dir.clone();
    let mut encoded_rel_parts = Vec::with_capacity(rel_segments.len());
    let mut filename = String::new();
    for raw_seg in rel_segments {
        let seg = percent_decode(raw_seg);
        if seg.is_empty()
            || seg == "."
            || seg == ".."
            || seg.contains('/')
            || seg.contains('\\')
            || seg.contains('\0')
        {
            return write_simple_response(
                stream,
                "400 Bad Request",
                "text/plain",
                b"Invalid path segment",
            );
        }
        encoded_rel_parts.push(percent_encode_segment(&seg));
        filename = seg.clone();
        target.push(seg);
    }

    let Ok(canon_file) = fs::canonicalize(&target) else {
        return write_simple_response(stream, "404 Not Found", "text/plain", b"File not found");
    };
    if !canon_file.starts_with(&root_dir) || !canon_file.is_file() {
        return write_simple_response(stream, "403 Forbidden", "text/plain", b"Forbidden");
    }

    let kind = infer_kind(None, Some(&filename));
    let mime = mime_type_for(&kind, &filename);

    let wrap_requested = query
        .map(|q| q.split('&').any(|pair| pair == "wrap=1"))
        .unwrap_or(false);
    if wrap_requested && (kind == "svg" || kind == "image") {
        let raw_path = format!(
            "/w/{}/{}/{}",
            expected_token,
            root_key,
            encoded_rel_parts.join("/")
        );
        let wrapper_html = build_media_wrapper_html(&raw_path, &filename);
        let body = wrapper_html.into_bytes();
        let headers = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n",
            body.len()
        );
        stream.write_all(headers.as_bytes())?;
        if method == "GET" {
            stream.write_all(&body)?;
        }
        return stream.flush();
    }

    serve_file_with_ranges(stream, method, &canon_file, &filename, &mime, range_header)
}

fn serve_file_with_ranges(
    stream: &mut TcpStream,
    method: &str,
    file_path: &Path,
    filename: &str,
    mime: &str,
    range_header: Option<&str>,
) -> std::io::Result<()> {
    let mut file = fs::File::open(file_path)?;
    let total_len = file.metadata()?.len();
    let safe_disp_name = filename.replace(['"', '\r', '\n'], "_");

    // Support HTTP Range requests so macOS WKWebView's native PDF viewer streams PDFs smoothly.
    if let Some(range_str) = range_header {
        if let Some((start, end)) = parse_byte_range(range_str, total_len) {
            let chunk_len = end - start + 1;
            let mut buf = vec![0u8; chunk_len as usize];
            if method == "GET" {
                use std::io::Seek;
                file.seek(std::io::SeekFrom::Start(start))?;
                file.read_exact(&mut buf)?;
            }
            let headers = format!(
                "HTTP/1.1 206 Partial Content\r\nContent-Type: {mime}\r\nContent-Length: {chunk_len}\r\nContent-Range: bytes {start}-{end}/{total_len}\r\nAccept-Ranges: bytes\r\nContent-Disposition: inline; filename=\"{safe_disp_name}\"\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n"
            );
            stream.write_all(headers.as_bytes())?;
            if method == "GET" {
                stream.write_all(&buf)?;
            }
            return stream.flush();
        }
    }

    let headers = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {total_len}\r\nAccept-Ranges: bytes\r\nContent-Disposition: inline; filename=\"{safe_disp_name}\"\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(headers.as_bytes())?;
    if method == "GET" {
        let mut buf = [0u8; 32 * 1024];
        loop {
            let n = file.read(&mut buf)?;
            if n == 0 {
                break;
            }
            stream.write_all(&buf[..n])?;
        }
    }
    stream.flush()
}

pub(crate) fn workspace_preview_urls(
    canonical_workspace_root: &Path,
    rel_path: &str,
    kind: &str,
) -> Result<(String, String), String> {
    let server = ensure_preview_server()?;
    let root_str = canonical_workspace_root.to_string_lossy();
    let mut hash: u32 = 0x811c9dc5;
    for byte in root_str.as_bytes() {
        hash ^= *byte as u32;
        hash = hash.wrapping_mul(0x01000193);
    }
    let root_key = format!("{hash:08x}");
    {
        let mut map = WORKSPACE_ROOTS
            .get_or_init(|| Mutex::new(HashMap::new()))
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        map.insert(root_key.clone(), canonical_workspace_root.to_path_buf());
    }

    let encoded_path = rel_path
        .split('/')
        .filter(|s| !s.is_empty())
        .map(percent_encode_segment)
        .collect::<Vec<_>>()
        .join("/");

    let raw_url = format!(
        "http://127.0.0.1:{}/w/{}/{}/{}",
        server.port, server.token, root_key, encoded_path
    );
    let preview_url = if kind == "svg" || kind == "image" {
        format!("{raw_url}?wrap=1")
    } else {
        raw_url.clone()
    };
    Ok((preview_url, raw_url))
}

fn write_simple_response(
    stream: &mut TcpStream,
    status: &str,
    content_type: &str,
    body: &[u8],
) -> std::io::Result<()> {
    let headers = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(headers.as_bytes())?;
    stream.write_all(body)?;
    stream.flush()
}

fn parse_byte_range(header: &str, total: u64) -> Option<(u64, u64)> {
    if total == 0 {
        return None;
    }
    let spec = header.strip_prefix("bytes=")?.split(',').next()?.trim();
    let (start_str, end_str) = spec.split_once('-')?;
    if start_str.is_empty() {
        let suffix = end_str.trim().parse::<u64>().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total.saturating_sub(suffix);
        return Some((start, total - 1));
    }
    let start = start_str.trim().parse::<u64>().ok()?;
    if start >= total {
        return None;
    }
    let end = if end_str.trim().is_empty() {
        total - 1
    } else {
        end_str.trim().parse::<u64>().ok()?.min(total - 1)
    };
    if end < start {
        return None;
    }
    Some((start, end))
}

fn build_media_wrapper_html(raw_path: &str, title: &str) -> String {
    let esc_src = raw_path
        .replace('&', "&amp;")
        .replace('"', "&quot;")
        .replace('<', "&lt;");
    let esc_title = title
        .replace('&', "&amp;")
        .replace('"', "&quot;")
        .replace('<', "&lt;");
    format!(
        r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>{esc_title}</title>
<style>
  :root {{ color-scheme: light dark; }}
  * {{ box-sizing: border-box; }}
  html, body {{
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    background: #f4f2ed;
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: auto;
  }}
  @media (prefers-color-scheme: dark) {{
    html, body {{ background: #171614; }}
  }}
  img {{
    max-width: calc(100vw - 32px);
    max-height: calc(100vh - 32px);
    object-fit: contain;
    display: block;
    background: transparent;
  }}
</style>
</head>
<body>
  <img src="{esc_src}" alt="{esc_title}">
</body>
</html>"#
    )
}

fn percent_encode_segment(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unique_tmp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir = env::temp_dir().join(format!("nsp-artifacts-test-{tag}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn publishes_versions_and_serves_html_and_pdf_with_range_support() {
        let root = unique_tmp_dir("publish");
        let project_a = root.join("proj-a");
        fs::create_dir_all(&project_a).unwrap();

        // Publish v1 HTML
        let v1 = publish_artifact_in(
            &root,
            &PublishArtifactInput {
                id: Some("metrics-board".to_owned()),
                title: "Metrics Dashboard".to_owned(),
                kind: Some("html".to_owned()),
                content: Some("<html><body><h1>v1</h1></body></html>".to_owned()),
                file_path: None,
                filename: Some("index.html".to_owned()),
                description: Some("Quarterly revenue report".to_owned()),
                summary: Some("Initial layout".to_owned()),
                project_path: Some(project_a.to_string_lossy().into_owned()),
                session_id: Some("sess-1".to_owned()),
            },
        )
        .unwrap();
        assert_eq!(v1.id, "metrics-board");
        assert_eq!(v1.latest_version, 1);

        // Publish v2 revision to same ID
        let v2 = publish_artifact_in(
            &root,
            &PublishArtifactInput {
                id: Some("metrics-board".to_owned()),
                title: "Metrics Dashboard".to_owned(),
                kind: Some("html".to_owned()),
                content: Some("<html><body><h1>v2 updated</h1></body></html>".to_owned()),
                file_path: None,
                filename: Some("index.html".to_owned()),
                description: None,
                summary: Some("Added chart".to_owned()),
                project_path: Some(project_a.to_string_lossy().into_owned()),
                session_id: Some("sess-1".to_owned()),
            },
        )
        .unwrap();
        assert_eq!(v2.latest_version, 2);
        assert_eq!(v2.versions.len(), 2);

        // Publish a PDF snapshot from disk in the same session
        let sample_pdf = root.join("sample.pdf");
        fs::write(&sample_pdf, b"%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n").unwrap();
        let pdf = publish_artifact_in(
            &root,
            &PublishArtifactInput {
                id: None,
                title: "Quarterly PDF Report".to_owned(),
                kind: None,
                content: None,
                file_path: Some(sample_pdf.to_string_lossy().into_owned()),
                filename: None,
                description: Some("Exported PDF".to_owned()),
                summary: None,
                project_path: Some(project_a.to_string_lossy().into_owned()),
                session_id: Some("sess-1".to_owned()),
            },
        )
        .unwrap();
        assert_eq!(pdf.kind, "pdf");
        assert_eq!(pdf.versions[0].mime_type, "application/pdf");

        // Publish an artifact with the SAME slug in a DIFFERENT session: must stay isolated!
        let other_v1 = publish_artifact_in(
            &root,
            &PublishArtifactInput {
                id: Some("metrics-board".to_owned()),
                title: "Session 2 Metrics".to_owned(),
                kind: Some("html".to_owned()),
                content: Some("<html><body><h1>sess-2 v1</h1></body></html>".to_owned()),
                file_path: None,
                filename: Some("index.html".to_owned()),
                description: None,
                summary: None,
                project_path: Some(project_a.to_string_lossy().into_owned()),
                session_id: Some("sess-2".to_owned()),
            },
        )
        .unwrap();
        assert_ne!(other_v1.id, "metrics-board");
        assert_eq!(other_v1.latest_version, 1);

        // Updating by the same logical slug inside sess-2 increments sess-2's artifact to v2.
        let other_v2 = publish_artifact_in(
            &root,
            &PublishArtifactInput {
                id: Some("metrics-board".to_owned()),
                title: "Session 2 Metrics".to_owned(),
                kind: Some("html".to_owned()),
                content: Some("<html><body><h1>sess-2 v2</h1></body></html>".to_owned()),
                file_path: None,
                filename: Some("index.html".to_owned()),
                description: None,
                summary: None,
                project_path: Some(project_a.to_string_lossy().into_owned()),
                session_id: Some("sess-2".to_owned()),
            },
        )
        .unwrap();
        assert_eq!(other_v2.id, other_v1.id);
        assert_eq!(other_v2.latest_version, 2);

        // Strict session scoping: each session sees only its own artifacts, empty session sees none.
        assert!(list_artifacts_in(&root, "").is_empty());
        let list_s1 = list_artifacts_in(&root, "sess-1");
        assert_eq!(list_s1.len(), 2);
        let list_s2 = list_artifacts_in(&root, "sess-2");
        assert_eq!(list_s2.len(), 1);
        assert_eq!(list_s2[0].id, other_v1.id);

        let detail_v1 = get_artifact_version_in(&root, "metrics-board", Some(1)).unwrap();
        assert_eq!(detail_v1.active_version, 1);
        assert!(detail_v1.text_content.unwrap().contains("v1"));
        assert!(detail_v1.preview_url.starts_with("http://127.0.0.1:"));

        // Verify Range parsing for native PDFKit streaming.
        assert_eq!(parse_byte_range("bytes=0-15", 100), Some((0, 15)));
        assert_eq!(parse_byte_range("bytes=90-", 100), Some((90, 99)));
        assert_eq!(parse_byte_range("bytes=-10", 100), Some((90, 99)));
        assert_eq!(parse_byte_range("bytes=120-130", 100), None);

        // Deleting sess-1's artifact must leave sess-2's artifact completely untouched.
        assert!(delete_artifact_in(&root, "metrics-board").unwrap());
        assert_eq!(list_artifacts_in(&root, "sess-1").len(), 1);
        assert_eq!(list_artifacts_in(&root, "sess-2").len(), 1);

        let _ = fs::remove_dir_all(&root);
    }
}
