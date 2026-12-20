//! Workspace discovery, directory validation, Git branch reading, and Pi binary resolution.

use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use base64::Engine as _;
use nsh_core::prelude::*;

/// Image file loaded from disk (e.g. dropped or pasted `file://` URI) as base64 `ImageContent`.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct ReadImageResult {
    pub name: String,
    pub mime_type: String,
    pub base64: String,
    pub size_bytes: f64,
}

/// Metadata about a validated local workspace directory.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct DirectoryInfo {
    /// Canonical absolute directory path.
    pub path: String,
    /// Display basename of the directory.
    pub name: String,
    /// Whether this directory (or an ancestor) is a Git repository.
    pub is_git: bool,
    /// Active Git branch or short commit hash, when available.
    pub git_branch: Option<String>,
}

/// Resolution result for the local `pi` executable.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct PiBinaryInfo {
    /// Whether a runnable `pi` binary was located.
    pub found: bool,
    /// Resolved executable path when found.
    pub path: Option<String>,
}

/// Native workspace utilities: directory picker, validation, and Pi binary lookup.
#[module]
pub struct Workspace;

#[module]
impl Workspace {
    /// Returns the default starting workspace directory (current directory or home).
    pub fn default_cwd() -> String {
        let candidate = env::current_dir()
            .ok()
            .or_else(home_dir)
            .unwrap_or_else(|| PathBuf::from("/"));
        candidate.to_string_lossy().into_owned()
    }

    /// Validates a directory path (expanding leading `~`), returning its canonical path
    /// and Git repository metadata.
    pub fn validate_directory(path: String) -> Result<DirectoryInfo, String> {
        validate_directory_inner(&path)
    }

    /// Locates the local `pi` CLI binary across `PI_BIN`, `PATH`, and common install directories.
    pub fn resolve_pi_binary() -> PiBinaryInfo {
        match find_pi_binary(None) {
            Some(path) => PiBinaryInfo {
                found: true,
                path: Some(path.to_string_lossy().into_owned()),
            },
            None => PiBinaryInfo {
                found: false,
                path: None,
            },
        }
    }

    /// Returns the host operating system's primary UI language (`"zh"` or `"en"`).
    /// Honors `NSP_LOCALE_OVERRIDE` first, then macOS `AppleLanguages` (System Settings),
    /// then standard `LC_ALL` / `LC_MESSAGES` / `LANG` environment variables.
    pub fn system_locale() -> String {
        detect_system_locale().to_owned()
    }

    /// Opens the OS native directory chooser dialog and returns the selected directory,
    /// or `null` if cancelled.
    pub async fn pick_directory(
        initial_dir: Option<String>,
    ) -> Result<Option<DirectoryInfo>, String> {
        let start = initial_dir
            .as_deref()
            .map(expand_tilde)
            .filter(|p| p.is_dir());

        let mut dialog = nsh_core::file_dialog::OpenDialog::folders()
            .title("Select Workspace Folder")
            .button_label("Open");
        if let Some(dir) = start {
            dialog = dialog.directory(dir);
        }

        let picked = pick_paths(dialog).await?;
        let Some(path) = picked.and_then(|mut paths| paths.drain(..).next()) else {
            return Ok(None);
        };
        validate_directory_inner(&path.to_string_lossy()).map(Some)
    }

    /// Reads a local image file (or `file://` URI) into base64 for Pi multimodal prompts.
    /// Validates image magic bytes / extension and enforces `max_bytes` (default 12 MiB).
    pub fn read_image_file(
        raw_path: String,
        max_bytes: Option<f64>,
    ) -> Result<ReadImageResult, String> {
        let limit = max_bytes
            .filter(|v| v.is_finite() && *v > 0.0)
            .map(|v| v as usize)
            .unwrap_or(12 * 1024 * 1024);
        read_image_file_inner(&raw_path, limit)
    }
}

fn decode_file_uri(raw: &str) -> String {
    let trimmed = raw.trim();
    let Some(rest) = trimmed
        .strip_prefix("file://localhost")
        .or_else(|| trimmed.strip_prefix("file://"))
    else {
        return trimmed.to_owned();
    };
    let bytes = rest.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex_str) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex_str, 16) {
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

fn sniff_image_mime(bytes: &[u8], path: &Path) -> Option<&'static str> {
    if bytes.len() >= 8 && &bytes[0..8] == b"\x89PNG\r\n\x1a\n" {
        return Some("image/png");
    }
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        return Some("image/jpeg");
    }
    if bytes.len() >= 6 && (&bytes[0..6] == b"GIF87a" || &bytes[0..6] == b"GIF89a") {
        return Some("image/gif");
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => Some("image/png"),
        Some("jpg" | "jpeg") => Some("image/jpeg"),
        Some("gif") => Some("image/gif"),
        Some("webp") => Some("image/webp"),
        _ => None,
    }
}

fn read_image_file_inner(raw_path: &str, max_bytes: usize) -> Result<ReadImageResult, String> {
    let decoded = decode_file_uri(raw_path);
    let expanded = expand_tilde(&decoded);
    if !expanded.is_file() {
        return Err(format!("Image file not found: {}", expanded.display()));
    }
    let meta = fs::metadata(&expanded)
        .map_err(|e| format!("Failed to inspect image file: {e}"))?;
    if meta.len() as usize > max_bytes {
        return Err(format!(
            "Image exceeds size limit ({:.1} MB max).",
            max_bytes as f64 / (1024.0 * 1024.0)
        ));
    }
    let bytes = fs::read(&expanded)
        .map_err(|e| format!("Failed to read image file: {e}"))?;
    let mime = sniff_image_mime(&bytes, &expanded)
        .ok_or_else(|| "Unsupported image format (PNG, JPEG, GIF, or WebP required).".to_owned())?;
    let name = expanded
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| "image.png".to_owned());
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(ReadImageResult {
        name,
        mime_type: mime.to_owned(),
        base64: b64,
        size_bytes: bytes.len() as f64,
    })
}

pub(crate) fn validate_directory_inner(raw: &str) -> Result<DirectoryInfo, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Workspace path cannot be empty.".to_owned());
    }
    let expanded = expand_tilde(trimmed);
    if !expanded.exists() {
        return Err(format!("Directory does not exist: {}", expanded.display()));
    }
    if !expanded.is_dir() {
        return Err(format!("Path is not a directory: {}", expanded.display()));
    }
    let canonical = fs::canonicalize(&expanded).unwrap_or(expanded);
    let name = canonical
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| canonical.to_string_lossy().into_owned());
    let (is_git, git_branch) = detect_git_info(&canonical);

    Ok(DirectoryInfo {
        path: canonical.to_string_lossy().into_owned(),
        name,
        is_git,
        git_branch,
    })
}

pub(crate) fn home_dir() -> Option<PathBuf> {
    env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

pub(crate) fn expand_tilde(path: &str) -> PathBuf {
    if path == "~" {
        return home_dir().unwrap_or_else(|| PathBuf::from(path));
    }
    if let Some(rest) = path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\")) {
        if let Some(home) = home_dir() {
            return home.join(rest);
        }
    }
    PathBuf::from(path)
}

pub(crate) fn find_pi_binary(override_bin: Option<&str>) -> Option<PathBuf> {
    if let Some(custom) = override_bin.map(str::trim).filter(|s| !s.is_empty()) {
        let p = expand_tilde(custom);
        if p.is_file() {
            return Some(p);
        }
        if let Some(found) = search_in_path(custom) {
            return Some(found);
        }
    }

    let bin_name = if cfg!(windows) { "pi.cmd" } else { "pi" };

    // Allow isolated tests to disable host-level discovery so missing-Pi onboarding and
    // in-app installation can be exercised deterministically inside a temp agent directory.
    let discovery_disabled = env::var("NSP_DISABLE_PI_DISCOVERY")
        .ok()
        .map(|v| matches!(v.trim(), "1" | "true" | "TRUE" | "yes"))
        .unwrap_or(false);

    if let Ok(env_bin) = env::var("PI_BIN") {
        let trimmed = env_bin.trim();
        if !trimmed.is_empty() {
            let p = expand_tilde(trimmed);
            if p.is_file() {
                return Some(p);
            }
        }
    }

    if let Ok(agent_dir) = env::var("PI_CODING_AGENT_DIR") {
        let trimmed = agent_dir.trim();
        if !trimmed.is_empty() {
            let base = expand_tilde(trimmed).join("bin");
            for name in [bin_name, "pi"] {
                let candidate = base.join(name);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }

    if discovery_disabled {
        return None;
    }

    if let Some(found) = search_in_path(bin_name) {
        return Some(found);
    }
    if cfg!(windows) {
        if let Some(found) = search_in_path("pi.exe") {
            return Some(found);
        }
    }

    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(home) = home_dir() {
        candidates.push(home.join(".pi/agent/bin").join(bin_name));
        candidates.push(home.join(".pi/agent/bin/pi"));
        candidates.push(home.join(".npm-global/bin").join(bin_name));
        candidates.push(home.join(".bun/bin").join(bin_name));
        candidates.push(home.join(".local/bin").join(bin_name));
    }
    #[cfg(not(windows))]
    {
        candidates.push(PathBuf::from("/opt/homebrew/bin/pi"));
        candidates.push(PathBuf::from("/usr/local/bin/pi"));
    }

    candidates.into_iter().find(|p| p.is_file())
}

fn search_in_path(binary: &str) -> Option<PathBuf> {
    let path_var = env::var_os("PATH")?;
    for dir in env::split_paths(&path_var) {
        let candidate = dir.join(binary);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

/// Builds an enriched `PATH` string so GUI launches on macOS/Linux still find
/// Pi's managed Node runtime, Homebrew, Cargo, and user local binaries.
pub(crate) fn enriched_child_path() -> String {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(home) = home_dir() {
        let managed_node = env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".local/share"))
            .join("pi-node/current/bin");
        if managed_node.is_dir() {
            dirs.push(managed_node);
        }
        for rel in [".pi/agent/bin", ".cargo/bin", ".bun/bin", ".npm-global/bin", ".local/bin"] {
            let p = home.join(rel);
            if p.is_dir() {
                dirs.push(p);
            }
        }
    }
    #[cfg(not(windows))]
    {
        for sys in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"] {
            let p = PathBuf::from(sys);
            if p.is_dir() {
                dirs.push(p);
            }
        }
    }
    if let Some(existing) = env::var_os("PATH") {
        for p in env::split_paths(&existing) {
            if !dirs.contains(&p) {
                dirs.push(p);
            }
        }
    }
    env::join_paths(dirs)
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default()
}

fn detect_git_info(start: &Path) -> (bool, Option<String>) {
    let mut cur = Some(start);
    while let Some(dir) = cur {
        let dot_git = dir.join(".git");
        if dot_git.is_dir() {
            return (true, read_git_head(&dot_git.join("HEAD")));
        }
        if dot_git.is_file() {
            if let Ok(content) = fs::read_to_string(&dot_git) {
                if let Some(gitdir) = content.trim().strip_prefix("gitdir:") {
                    let resolved = dir.join(gitdir.trim());
                    return (true, read_git_head(&resolved.join("HEAD")));
                }
            }
            return (true, None);
        }
        cur = dir.parent();
    }
    (false, None)
}

fn read_git_head(head_path: &Path) -> Option<String> {
    let content = fs::read_to_string(head_path).ok()?;
    let trimmed = content.trim();
    if let Some(rest) = trimmed.strip_prefix("ref: refs/heads/") {
        return Some(rest.to_owned());
    }
    if let Some(rest) = trimmed.strip_prefix("ref: ") {
        return Some(rest.to_owned());
    }
    if trimmed.len() >= 7 {
        return Some(trimmed[..7].to_owned());
    }
    None
}

fn normalize_locale_tag(raw: &str) -> Option<&'static str> {
    let trimmed = raw
        .trim()
        .trim_matches(|c: char| c == '"' || c == '\'' || c == ',' || c == '(' || c == ')')
        .trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower == "c" || lower.starts_with("c.") || lower == "posix" || lower.starts_with("posix.") {
        return None;
    }
    if lower == "zh"
        || lower.starts_with("zh-")
        || lower.starts_with("zh_")
        || lower.starts_with("cmn")
        || lower.starts_with("yue")
    {
        return Some("zh");
    }
    if lower == "en" || lower.starts_with("en-") || lower.starts_with("en_") {
        return Some("en");
    }
    Some("en")
}

fn parse_apple_languages_output(output: &str) -> Option<&'static str> {
    for line in output.lines() {
        let t = line.trim();
        if t.is_empty() || t == "(" || t == ")" {
            continue;
        }
        if let Some(lang) = normalize_locale_tag(t) {
            return Some(lang);
        }
    }
    None
}

fn detect_system_locale() -> &'static str {
    if let Ok(override_val) = env::var("NSP_LOCALE_OVERRIDE") {
        if let Some(lang) = normalize_locale_tag(&override_val) {
            return lang;
        }
    }

    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = Command::new("defaults")
            .args(["read", "-g", "AppleLanguages"])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
        {
            if out.status.success() {
                let text = String::from_utf8_lossy(&out.stdout);
                if let Some(lang) = parse_apple_languages_output(&text) {
                    return lang;
                }
            }
        }
    }

    for var in ["LC_ALL", "LC_MESSAGES", "LANG"] {
        if let Ok(val) = env::var(var) {
            if let Some(lang) = normalize_locale_tag(&val) {
                return lang;
            }
        }
    }

    "en"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_existing_directory() {
        let tmp = env::temp_dir();
        let info = validate_directory_inner(&tmp.to_string_lossy()).expect("temp dir valid");
        assert!(!info.path.is_empty());
        assert!(!info.name.is_empty());
    }

    #[test]
    fn rejects_missing_directory() {
        let err = validate_directory_inner("/definitely/not/a/real/nsp/dir").unwrap_err();
        assert!(err.contains("does not exist"));
    }

    #[test]
    fn expands_tilde_prefix() {
        if let Some(home) = home_dir() {
            assert_eq!(expand_tilde("~"), home);
            assert_eq!(expand_tilde("~/projects"), home.join("projects"));
        }
    }

    #[test]
    fn parses_locale_tags_and_apple_languages() {
        assert_eq!(normalize_locale_tag("zh-Hans-CN"), Some("zh"));
        assert_eq!(normalize_locale_tag("zh_CN.UTF-8"), Some("zh"));
        assert_eq!(normalize_locale_tag("zh-Hant-TW"), Some("zh"));
        assert_eq!(normalize_locale_tag("en-US"), Some("en"));
        assert_eq!(normalize_locale_tag("en_GB.UTF-8"), Some("en"));
        assert_eq!(normalize_locale_tag("C.UTF-8"), None);
        assert_eq!(normalize_locale_tag("POSIX"), None);

        let mac_zh = "(\n    \"zh-Hans-CN\",\n    \"en-US\"\n)\n";
        assert_eq!(parse_apple_languages_output(mac_zh), Some("zh"));
        let mac_en = "(\n    \"en-US\",\n    \"zh-Hans-CN\"\n)\n";
        assert_eq!(parse_apple_languages_output(mac_en), Some("en"));
    }

    #[test]
    fn reads_png_image_from_file_uri_and_rejects_oversized() {
        let dir = env::temp_dir().join("nsp-img-test");
        let _ = fs::create_dir_all(&dir);
        let file_path = dir.join("test shot.png");
        let png_bytes: &[u8] = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR";
        fs::write(&file_path, png_bytes).unwrap();

        let uri = format!("file://{}", file_path.to_string_lossy().replace(' ', "%20"));
        let res = read_image_file_inner(&uri, 1024).expect("should read png");
        assert_eq!(res.name, "test shot.png");
        assert_eq!(res.mime_type, "image/png");
        assert_eq!(res.size_bytes as usize, png_bytes.len());
        assert!(!res.base64.is_empty());

        let too_big = read_image_file_inner(&uri, 4).unwrap_err();
        assert!(too_big.contains("size limit"));

        let _ = fs::remove_file(&file_path);
        let _ = fs::remove_dir(&dir);
    }
}
