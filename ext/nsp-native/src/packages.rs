//! Native bridge for managing Pi packages (`pi install`, `pi remove`, `pi update`,
//! and fast local inspection of user/project `settings.json` package declarations).

use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::thread;

use nsh_core::prelude::*;
use serde_json::Value;

use crate::workspace::{enriched_child_path, expand_tilde, find_pi_binary, home_dir};

/// One configured Pi package entry discovered from user or project `settings.json`.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct InstalledPackage {
    /// Raw Pi package source string (e.g. `"npm:pi-mcp-adapter"`, `"git:github.com/..."`, `"./local"`).
    pub source: String,
    /// Normalized display / matching name (e.g. `"pi-mcp-adapter"`, `"@scope/pkg"`).
    pub name: String,
    /// Configuration scope: `"user"` (`~/.pi/agent/settings.json`) or `"project"` (`<cwd>/.pi/settings.json`).
    pub scope: String,
    /// Source kind: `"npm"`, `"git"`, or `"local"`.
    pub kind: String,
    /// Whether the settings entry uses object form with resource filters.
    pub filtered: bool,
    /// Installed package version read from local `package.json`, when available.
    pub installed_version: Option<String>,
    /// Installed package description read from local `package.json`, when available.
    pub description: Option<String>,
    /// Resolved local directory path on disk, when present.
    pub installed_path: Option<String>,
}

/// Result of running a Pi package CLI command (`install`, `remove`, `update`).
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct PackageActionResult {
    /// Whether the `pi` command exited with status 0.
    pub ok: bool,
    /// Cleaned stdout/stderr output lines from `pi`.
    pub output: String,
    /// Error summary when `ok` is `false`.
    pub error: Option<String>,
}

/// Native Pi package listing and CLI orchestration (`install`, `remove`, `update`).
#[module]
pub struct Packages;

#[module]
impl Packages {
    /// Lists installed Pi packages from `~/.pi/agent/settings.json` and, when `cwd` is given,
    /// `<cwd>/.pi/settings.json`.
    pub async fn list_installed(cwd: Option<String>) -> Vec<InstalledPackage> {
        let (tx, rx) = async_channel::bounded::<Vec<InstalledPackage>>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let result = list_installed_in(&agent_dir, cwd.as_deref());
            let _ = tx.send_blocking(result);
        });
        rx.recv().await.unwrap_or_default()
    }

    /// Runs `pi install <source>` (with `-l --approve` when `local` is true) on a background thread.
    pub async fn install(
        source: String,
        local: bool,
        cwd: Option<String>,
    ) -> PackageActionResult {
        let (tx, rx) = async_channel::bounded::<PackageActionResult>(1);
        thread::spawn(move || {
            let trimmed = source.trim().to_owned();
            if trimmed.is_empty() {
                let _ = tx.send_blocking(PackageActionResult {
                    ok: false,
                    output: String::new(),
                    error: Some("Package source cannot be empty.".to_owned()),
                });
                return;
            }
            let mut args = vec!["install".to_owned(), trimmed];
            if local {
                args.push("-l".to_owned());
                args.push("--approve".to_owned());
            }
            let res = run_pi_package_cli(&args, cwd.as_deref());
            let _ = tx.send_blocking(res);
        });
        rx.recv().await.unwrap_or_else(|_| PackageActionResult {
            ok: false,
            output: String::new(),
            error: Some("Package install worker terminated unexpectedly.".to_owned()),
        })
    }

    /// Runs `pi remove <source>` (with `-l --approve` when `local` is true) on a background thread.
    pub async fn remove(
        source: String,
        local: bool,
        cwd: Option<String>,
    ) -> PackageActionResult {
        let (tx, rx) = async_channel::bounded::<PackageActionResult>(1);
        thread::spawn(move || {
            let trimmed = source.trim().to_owned();
            if trimmed.is_empty() {
                let _ = tx.send_blocking(PackageActionResult {
                    ok: false,
                    output: String::new(),
                    error: Some("Package source cannot be empty.".to_owned()),
                });
                return;
            }
            let mut args = vec!["remove".to_owned(), trimmed];
            if local {
                args.push("-l".to_owned());
                args.push("--approve".to_owned());
            }
            let res = run_pi_package_cli(&args, cwd.as_deref());
            let _ = tx.send_blocking(res);
        });
        rx.recv().await.unwrap_or_else(|_| PackageActionResult {
            ok: false,
            output: String::new(),
            error: Some("Package remove worker terminated unexpectedly.".to_owned()),
        })
    }

    /// Runs `pi update --extension <source>` or `pi update --extensions` on a background thread.
    pub async fn update(
        source: Option<String>,
        cwd: Option<String>,
    ) -> PackageActionResult {
        let (tx, rx) = async_channel::bounded::<PackageActionResult>(1);
        thread::spawn(move || {
            let mut args = vec!["update".to_owned()];
            if let Some(src) = source.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                args.push("--extension".to_owned());
                args.push(src.to_owned());
            } else {
                args.push("--extensions".to_owned());
            }
            if cwd.is_some() {
                args.push("--approve".to_owned());
            }
            let res = run_pi_package_cli(&args, cwd.as_deref());
            let _ = tx.send_blocking(res);
        });
        rx.recv().await.unwrap_or_else(|_| PackageActionResult {
            ok: false,
            output: String::new(),
            error: Some("Package update worker terminated unexpectedly.".to_owned()),
        })
    }
}

pub(crate) fn resolve_agent_dir() -> PathBuf {
    if let Ok(custom) = env::var("PI_CODING_AGENT_DIR") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return expand_tilde(trimmed);
        }
    }
    home_dir()
        .unwrap_or_else(|| PathBuf::from("/"))
        .join(".pi")
        .join("agent")
}

fn run_pi_package_cli(args: &[String], cwd: Option<&str>) -> PackageActionResult {
    let Some(binary) = find_pi_binary(None) else {
        return PackageActionResult {
            ok: false,
            output: String::new(),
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
                PackageActionResult {
                    ok: true,
                    output: combined,
                    error: None,
                }
            } else {
                let err_msg = if !stderr.trim().is_empty() {
                    stderr.trim().to_owned()
                } else if !stdout.trim().is_empty() {
                    stdout.trim().to_owned()
                } else {
                    format!(
                        "`pi {}` failed with exit code {}.",
                        args.join(" "),
                        output.status.code().unwrap_or(-1)
                    )
                };
                PackageActionResult {
                    ok: false,
                    output: combined,
                    error: Some(err_msg),
                }
            }
        }
        Err(err) => PackageActionResult {
            ok: false,
            output: String::new(),
            error: Some(format!("Failed to execute `{}`: {err}", binary.display())),
        },
    }
}

fn list_installed_in(agent_dir: &Path, cwd: Option<&str>) -> Vec<InstalledPackage> {
    let mut out = Vec::new();

    // 1. Personal / user-scoped packages from `<agentDir>/settings.json`.
    let user_settings = agent_dir.join("settings.json");
    let user_npm_modules = agent_dir.join("npm").join("node_modules");
    read_packages_from_settings(&user_settings, "user", agent_dir, &user_npm_modules, &mut out);

    // 2. Project-scoped packages from `<cwd>/.pi/settings.json`.
    if let Some(raw_cwd) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
        let project_root = expand_tilde(raw_cwd);
        let pi_dir = project_root.join(".pi");
        let project_settings = pi_dir.join("settings.json");
        let project_npm_modules = pi_dir.join("npm").join("node_modules");
        read_packages_from_settings(
            &project_settings,
            "project",
            &pi_dir,
            &project_npm_modules,
            &mut out,
        );
    }

    out
}

fn read_packages_from_settings(
    settings_path: &Path,
    scope: &str,
    settings_dir: &Path,
    npm_modules_dir: &Path,
    out: &mut Vec<InstalledPackage>,
) {
    let Ok(raw) = fs::read_to_string(settings_path) else {
        return;
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return;
    };
    let Some(packages) = val.get("packages").and_then(Value::as_array) else {
        return;
    };

    for entry in packages {
        let (source, filtered) = if let Some(s) = entry.as_str() {
            (s.trim().to_owned(), false)
        } else if let Some(obj) = entry.as_object() {
            let Some(s) = obj.get("source").and_then(Value::as_str) else {
                continue;
            };
            let has_filter = obj.contains_key("extensions")
                || obj.contains_key("skills")
                || obj.contains_key("prompts")
                || obj.contains_key("themes");
            (s.trim().to_owned(), has_filter)
        } else {
            continue;
        };

        if source.is_empty() {
            continue;
        }

        let (kind, name) = parse_package_source(&source);
        let resolved_dir = resolve_installed_dir(&source, &kind, &name, settings_dir, npm_modules_dir);
        let (installed_version, description) = resolved_dir
            .as_deref()
            .map(read_local_package_meta)
            .unwrap_or((None, None));

        out.push(InstalledPackage {
            source,
            name,
            scope: scope.to_owned(),
            kind,
            filtered,
            installed_version,
            description,
            installed_path: resolved_dir.map(|p| p.to_string_lossy().into_owned()),
        });
    }
}

/// Classifies a Pi package source (`npm:`, `git:`, URL, or local path) and extracts
/// its normalized package name (stripping npm version specifiers and git refs).
pub(crate) fn parse_package_source(source: &str) -> (String, String) {
    let trimmed = source.trim();
    if let Some(rest) = trimmed.strip_prefix("npm:") {
        return ("npm".to_owned(), strip_npm_version(rest).to_owned());
    }
    if let Some(rest) = trimmed.strip_prefix("git:") {
        let without_ref = rest.split('@').next().unwrap_or(rest);
        let name = without_ref
            .trim_end_matches('/')
            .trim_end_matches(".git")
            .rsplit('/')
            .next()
            .filter(|s| !s.is_empty())
            .unwrap_or(without_ref);
        return ("git".to_owned(), name.to_owned());
    }
    if trimmed.starts_with("http://")
        || trimmed.starts_with("https://")
        || trimmed.starts_with("ssh://")
    {
        let without_ref = trimmed.split('#').next().unwrap_or(trimmed);
        let name = without_ref
            .trim_end_matches('/')
            .trim_end_matches(".git")
            .rsplit('/')
            .next()
            .filter(|s| !s.is_empty())
            .unwrap_or(without_ref);
        return ("git".to_owned(), name.to_owned());
    }
    let path = Path::new(trimmed);
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| trimmed.to_owned());
    ("local".to_owned(), name)
}

/// Strips trailing `@version` from an npm specifier while keeping scoped `@scope/name`.
pub(crate) fn strip_npm_version(spec: &str) -> &str {
    let s = spec.trim();
    if let Some(after_scope) = s.strip_prefix('@') {
        if let Some(slash_idx) = after_scope.find('/') {
            let pkg_part = &after_scope[slash_idx + 1..];
            if let Some(at_idx) = pkg_part.find('@') {
                return &s[..1 + slash_idx + 1 + at_idx];
            }
        }
        return s;
    }
    s.split('@').next().unwrap_or(s)
}

fn resolve_installed_dir(
    source: &str,
    kind: &str,
    name: &str,
    settings_dir: &Path,
    npm_modules_dir: &Path,
) -> Option<PathBuf> {
    match kind {
        "npm" => {
            let candidate = npm_modules_dir.join(name);
            if candidate.exists() {
                Some(candidate)
            } else {
                None
            }
        }
        "local" => {
            let expanded = expand_tilde(source);
            let candidate = if expanded.is_absolute() {
                expanded
            } else {
                settings_dir.join(expanded)
            };
            if candidate.exists() {
                Some(fs::canonicalize(&candidate).unwrap_or(candidate))
            } else {
                None
            }
        }
        _ => None,
    }
}

fn read_local_package_meta(dir: &Path) -> (Option<String>, Option<String>) {
    let pkg_json = if dir.is_dir() {
        dir.join("package.json")
    } else {
        return (None, None);
    };
    let Ok(raw) = fs::read_to_string(pkg_json) else {
        return (None, None);
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return (None, None);
    };
    let version = val
        .get("version")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let description = val
        .get("description")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    (version, description)
}

/// Strips ANSI CSI color sequences from CLI output so UI banners render cleanly.
pub(crate) fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' && chars.peek() == Some(&'[') {
            chars.next();
            for next in chars.by_ref() {
                if ('@'..='~').contains(&next) {
                    break;
                }
            }
        } else {
            out.push(ch);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_npm_git_and_local_sources() {
        assert_eq!(
            parse_package_source("npm:@scope/pi-tools@1.2.3"),
            ("npm".to_owned(), "@scope/pi-tools".to_owned())
        );
        assert_eq!(
            parse_package_source("npm:pi-mcp-adapter"),
            ("npm".to_owned(), "pi-mcp-adapter".to_owned())
        );
        assert_eq!(
            parse_package_source("git:github.com/example/pi-tools@v1"),
            ("git".to_owned(), "pi-tools".to_owned())
        );
        assert_eq!(
            parse_package_source("https://github.com/example/my-ext.git"),
            ("git".to_owned(), "my-ext".to_owned())
        );
        assert_eq!(
            parse_package_source("./local-pack"),
            ("local".to_owned(), "local-pack".to_owned())
        );
    }

    #[test]
    fn strips_ansi_escape_codes() {
        assert_eq!(
            strip_ansi("\x1b[32mInstalled npm:pi-mcp-adapter\x1b[39m"),
            "Installed npm:pi-mcp-adapter"
        );
    }

    #[test]
    fn reads_user_and_project_settings_packages() {
        let base = env::temp_dir().join(format!("nsp-pkg-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let agent_dir = base.join("agent");
        let proj_dir = base.join("project");
        let npm_pkg_dir = agent_dir.join("npm/node_modules/pi-demo");
        fs::create_dir_all(&npm_pkg_dir).unwrap();
        fs::create_dir_all(proj_dir.join(".pi")).unwrap();

        fs::write(
            npm_pkg_dir.join("package.json"),
            r#"{"name":"pi-demo","version":"1.4.0","description":"Demo Pi plugin"}"#,
        )
        .unwrap();
        fs::write(
            agent_dir.join("settings.json"),
            r#"{"packages":["npm:pi-demo"]}"#,
        )
        .unwrap();
        fs::write(
            proj_dir.join(".pi/settings.json"),
            r#"{"packages":[{"source":"npm:@acme/tools@2.0.0","skills":[]}]}"#,
        )
        .unwrap();

        let list = list_installed_in(&agent_dir, Some(&proj_dir.to_string_lossy()));
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].name, "pi-demo");
        assert_eq!(list[0].scope, "user");
        assert_eq!(list[0].installed_version.as_deref(), Some("1.4.0"));
        assert_eq!(list[0].description.as_deref(), Some("Demo Pi plugin"));
        assert!(!list[0].filtered);

        assert_eq!(list[1].name, "@acme/tools");
        assert_eq!(list[1].scope, "project");
        assert!(list[1].filtered);

        let _ = fs::remove_dir_all(&base);
    }
}
