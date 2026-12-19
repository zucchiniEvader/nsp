//! Native bridge for managing Pi model providers via `~/.pi/agent/auth.json` (API keys)
//! and `~/.pi/agent/models.json` (optional Base URL overrides and custom OpenAI/Anthropic-compatible
//! endpoints). Always preserves existing OAuth entries and unrelated provider configurations.

use std::collections::{BTreeMap, HashSet};
use std::env;
use std::fs;
use std::path::Path;
use std::thread;

use nsh_core::prelude::*;
use serde_json::{Map, Value, json};

use crate::packages::resolve_agent_dir;

const MODELS_SCHEMA_URL: &str = "https://pi.dev/schemas/models.schema.json";

struct BuiltinProviderSpec {
    id: &'static str,
    name: &'static str,
    description: &'static str,
    category: &'static str,
    env_var: &'static str,
    key_placeholder: &'static str,
    docs_url: &'static str,
}

const BUILTIN_PROVIDERS: &[BuiltinProviderSpec] = &[
    BuiltinProviderSpec {
        id: "anthropic",
        name: "Anthropic",
        description: "Claude Opus, Sonnet & Haiku",
        category: "featured",
        env_var: "ANTHROPIC_API_KEY",
        key_placeholder: "sk-ant-...",
        docs_url: "https://console.anthropic.com/settings/keys",
    },
    BuiltinProviderSpec {
        id: "openai",
        name: "OpenAI",
        description: "GPT-5, o3 & Codex models",
        category: "featured",
        env_var: "OPENAI_API_KEY",
        key_placeholder: "sk-proj-...",
        docs_url: "https://platform.openai.com/api-keys",
    },
    BuiltinProviderSpec {
        id: "google",
        name: "Google Gemini",
        description: "Gemini 2.5 & 3 Pro / Flash",
        category: "featured",
        env_var: "GEMINI_API_KEY",
        key_placeholder: "AIza...",
        docs_url: "https://aistudio.google.com/apikey",
    },
    BuiltinProviderSpec {
        id: "deepseek",
        name: "DeepSeek",
        description: "DeepSeek Chat, Reasoner & Flash",
        category: "featured",
        env_var: "DEEPSEEK_API_KEY",
        key_placeholder: "sk-...",
        docs_url: "https://platform.deepseek.com/api_keys",
    },
    BuiltinProviderSpec {
        id: "openrouter",
        name: "OpenRouter",
        description: "Multi-provider model gateway",
        category: "featured",
        env_var: "OPENROUTER_API_KEY",
        key_placeholder: "sk-or-v1-...",
        docs_url: "https://openrouter.ai/keys",
    },
    BuiltinProviderSpec {
        id: "xai",
        name: "xAI",
        description: "Grok reasoning & coding models",
        category: "featured",
        env_var: "XAI_API_KEY",
        key_placeholder: "xai-...",
        docs_url: "https://console.x.ai/",
    },
    BuiltinProviderSpec {
        id: "kimi-coding",
        name: "Kimi For Coding",
        description: "Kimi coding plan endpoint",
        category: "more",
        env_var: "KIMI_API_KEY",
        key_placeholder: "sk-kimi-...",
        docs_url: "https://www.kimi.com/coding",
    },
    BuiltinProviderSpec {
        id: "zai-coding-cn",
        name: "Z.AI / GLM (China)",
        description: "Zhipu GLM Coding Plan (CN)",
        category: "more",
        env_var: "ZAI_CODING_CN_API_KEY",
        key_placeholder: "API key...",
        docs_url: "https://open.bigmodel.cn/",
    },
    BuiltinProviderSpec {
        id: "zai",
        name: "Z.AI / GLM (Global)",
        description: "Zhipu GLM Coding Plan (Global)",
        category: "more",
        env_var: "ZAI_API_KEY",
        key_placeholder: "API key...",
        docs_url: "https://z.ai/",
    },
    BuiltinProviderSpec {
        id: "minimax",
        name: "MiniMax",
        description: "MiniMax models (Global)",
        category: "more",
        env_var: "MINIMAX_API_KEY",
        key_placeholder: "API key...",
        docs_url: "https://platform.minimax.io/",
    },
    BuiltinProviderSpec {
        id: "minimax-cn",
        name: "MiniMax (China)",
        description: "MiniMax models (CN)",
        category: "more",
        env_var: "MINIMAX_CN_API_KEY",
        key_placeholder: "API key...",
        docs_url: "https://platform.minimaxi.com/",
    },
    BuiltinProviderSpec {
        id: "moonshotai",
        name: "Moonshot AI",
        description: "Kimi K2 & Moonshot models",
        category: "more",
        env_var: "MOONSHOT_API_KEY",
        key_placeholder: "sk-...",
        docs_url: "https://platform.moonshot.ai/",
    },
    BuiltinProviderSpec {
        id: "groq",
        name: "Groq",
        description: "Ultra-fast open-weight inference",
        category: "more",
        env_var: "GROQ_API_KEY",
        key_placeholder: "gsk_...",
        docs_url: "https://console.groq.com/keys",
    },
    BuiltinProviderSpec {
        id: "mistral",
        name: "Mistral AI",
        description: "Codestral & Mistral models",
        category: "more",
        env_var: "MISTRAL_API_KEY",
        key_placeholder: "API key...",
        docs_url: "https://console.mistral.ai/api-keys/",
    },
    BuiltinProviderSpec {
        id: "fireworks",
        name: "Fireworks AI",
        description: "Serverless open-weight models",
        category: "more",
        env_var: "FIREWORKS_API_KEY",
        key_placeholder: "fw_...",
        docs_url: "https://fireworks.ai/account/api-keys",
    },
    BuiltinProviderSpec {
        id: "together",
        name: "Together AI",
        description: "Open-source inference cloud",
        category: "more",
        env_var: "TOGETHER_API_KEY",
        key_placeholder: "API key...",
        docs_url: "https://api.together.xyz/settings/api-keys",
    },
];

/// Status and non-secret metadata for one model provider in Pi.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct ProviderRecord {
    /// Canonical Pi provider identifier (e.g. `"anthropic"`, `"deepseek"`, `"sub2api"`).
    pub id: String,
    /// Human-readable display name.
    pub name: String,
    /// Short description of models or endpoint.
    pub description: String,
    /// Catalog grouping: `"featured"`, `"more"`, or `"custom"`.
    pub category: String,
    /// Primary environment variable recognized by Pi, when built-in.
    pub env_var: Option<String>,
    /// URL to provider API key console, when known.
    pub docs_url: Option<String>,
    /// Whether this provider currently has usable credentials or a custom endpoint configured.
    pub configured: bool,
    /// Active credential source: `"api_key"`, `"env"`, `"api_key_and_env"`, `"oauth"`, `"models_json"`, or `"none"`.
    pub auth_source: String,
    /// Masked key preview (e.g. `"sk-a••••9f2e"`), never exposing the full raw secret.
    pub masked_key: Option<String>,
    /// Whether an API key is explicitly stored in `auth.json` or `models.json`.
    pub has_stored_key: bool,
    /// Whether the provider's stored `auth.json` entry is OAuth (preserved read-only here).
    pub is_oauth_only: bool,
    /// Optional Base URL override or custom endpoint URL from `models.json`.
    pub base_url: Option<String>,
    /// API protocol for custom endpoints (`"openai-completions"`, `"openai-responses"`, `"anthropic-messages"`).
    pub api: Option<String>,
    /// Registered custom model IDs in `models.json`, if any.
    pub custom_models: Vec<String>,
    /// Whether this provider is custom (outside the built-in curated catalog).
    pub is_custom: bool,
    /// Input placeholder hint for the API key field.
    pub key_placeholder: String,
}

/// Complete snapshot of configured and available Pi providers.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct ProviderOverview {
    /// Curated built-in providers plus any custom or existing `auth.json`/`models.json` providers.
    pub providers: Vec<ProviderRecord>,
    /// Number of providers currently configured and ready.
    pub configured_count: u32,
    /// Path to `~/.pi/agent/auth.json`.
    pub auth_path: String,
    /// Path to `~/.pi/agent/models.json`.
    pub models_path: String,
}

/// Input payload to save an API key (and optional Base URL override) for a built-in provider.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct SaveProviderInput {
    /// Canonical Pi provider identifier.
    pub id: String,
    /// New API key (literal, `$ENV`, or `!command`), or empty/`null` to keep the existing stored key.
    pub api_key: Option<String>,
    /// Optional Base URL override saved to `models.json`; empty string clears an existing override.
    pub base_url: Option<String>,
}

/// Input payload to add or edit a custom OpenAI/Anthropic-compatible provider in `models.json`.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct CustomProviderInput {
    /// Provider ID (`[a-z0-9][a-z0-9_-]*`).
    pub id: String,
    /// Display name shown in UI and Pi.
    pub name: String,
    /// Endpoint Base URL (e.g. `"https://api.example.com/v1"` or `"http://127.0.0.1:11434/v1"`).
    pub base_url: String,
    /// API protocol: `"openai-completions"`, `"openai-responses"`, or `"anthropic-messages"`.
    pub api: String,
    /// Optional API key; empty/`null` keeps an existing key on edit or omits auth for local endpoints.
    pub api_key: Option<String>,
    /// Model IDs registered under this custom provider.
    pub models: Vec<String>,
}

/// Result of a provider configuration mutation.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct ProviderActionResult {
    /// Whether the write succeeded.
    pub ok: bool,
    /// Human-readable confirmation summary.
    pub message: String,
    /// Error summary when `ok` is `false`.
    pub error: Option<String>,
}

/// Native Pi provider credential (`auth.json`) and custom endpoint (`models.json`) manager.
#[module]
pub struct Providers;

#[module]
impl Providers {
    /// Lists curated mainstream providers plus all custom or pre-existing entries in `auth.json`/`models.json`.
    pub async fn list() -> ProviderOverview {
        let (tx, rx) = async_channel::bounded::<ProviderOverview>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let _ = tx.send_blocking(list_providers_in(&agent_dir));
        });
        rx.recv().await.unwrap_or_else(|_| {
            let agent_dir = resolve_agent_dir();
            ProviderOverview {
                providers: Vec::new(),
                configured_count: 0,
                auth_path: agent_dir.join("auth.json").to_string_lossy().into_owned(),
                models_path: agent_dir.join("models.json").to_string_lossy().into_owned(),
            }
        })
    }

    /// Saves an API key for a provider into `~/.pi/agent/auth.json` (preserving OAuth & other keys)
    /// and optionally updates its `baseUrl` override in `~/.pi/agent/models.json`.
    pub async fn save_api_key(input: SaveProviderInput) -> ProviderActionResult {
        let (tx, rx) = async_channel::bounded::<ProviderActionResult>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let res = match save_api_key_in(&agent_dir, &input) {
                Ok(msg) => ProviderActionResult {
                    ok: true,
                    message: msg,
                    error: None,
                },
                Err(err) => ProviderActionResult {
                    ok: false,
                    message: String::new(),
                    error: Some(err),
                },
            };
            let _ = tx.send_blocking(res);
        });
        rx.recv().await.unwrap_or_else(|_| ProviderActionResult {
            ok: false,
            message: String::new(),
            error: Some("Provider save worker terminated unexpectedly.".to_owned()),
        })
    }

    /// Removes a stored API key from `~/.pi/agent/auth.json` (never removes OAuth credentials
    /// and leaves environment variables intact).
    pub async fn remove_api_key(provider_id: String) -> ProviderActionResult {
        let (tx, rx) = async_channel::bounded::<ProviderActionResult>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let res = match remove_api_key_in(&agent_dir, &provider_id) {
                Ok(msg) => ProviderActionResult {
                    ok: true,
                    message: msg,
                    error: None,
                },
                Err(err) => ProviderActionResult {
                    ok: false,
                    message: String::new(),
                    error: Some(err),
                },
            };
            let _ = tx.send_blocking(res);
        });
        rx.recv().await.unwrap_or_else(|_| ProviderActionResult {
            ok: false,
            message: String::new(),
            error: Some("Provider remove worker terminated unexpectedly.".to_owned()),
        })
    }

    /// Adds or updates a custom OpenAI/Anthropic-compatible endpoint in `~/.pi/agent/models.json`.
    pub async fn save_custom_provider(input: CustomProviderInput) -> ProviderActionResult {
        let (tx, rx) = async_channel::bounded::<ProviderActionResult>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let res = match save_custom_provider_in(&agent_dir, &input) {
                Ok(msg) => ProviderActionResult {
                    ok: true,
                    message: msg,
                    error: None,
                },
                Err(err) => ProviderActionResult {
                    ok: false,
                    message: String::new(),
                    error: Some(err),
                },
            };
            let _ = tx.send_blocking(res);
        });
        rx.recv().await.unwrap_or_else(|_| ProviderActionResult {
            ok: false,
            message: String::new(),
            error: Some("Custom provider save worker terminated unexpectedly.".to_owned()),
        })
    }

    /// Removes a custom provider entry from `~/.pi/agent/models.json` (and any matching `auth.json` API key).
    pub async fn remove_custom_provider(provider_id: String) -> ProviderActionResult {
        let (tx, rx) = async_channel::bounded::<ProviderActionResult>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let res = match remove_custom_provider_in(&agent_dir, &provider_id) {
                Ok(msg) => ProviderActionResult {
                    ok: true,
                    message: msg,
                    error: None,
                },
                Err(err) => ProviderActionResult {
                    ok: false,
                    message: String::new(),
                    error: Some(err),
                },
            };
            let _ = tx.send_blocking(res);
        });
        rx.recv().await.unwrap_or_else(|_| ProviderActionResult {
            ok: false,
            message: String::new(),
            error: Some("Custom provider remove worker terminated unexpectedly.".to_owned()),
        })
    }
}

fn read_json_object(path: &Path) -> Map<String, Value> {
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}

fn write_json_atomic(path: &Path, obj: &Map<String, Value>, secret_mode: bool) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|err| format!("Failed to create {}: {err}", parent.display()))?;
    }
    let serialized = serde_json::to_string_pretty(&Value::Object(obj.clone()))
        .map_err(|err| format!("Failed to serialize {}: {err}", path.display()))?;
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("config.json");
    let tmp = path.with_file_name(format!(".{file_name}.tmp.{}", std::process::id()));
    fs::write(&tmp, format!("{serialized}\n"))
        .map_err(|err| format!("Failed to write {}: {err}", path.display()))?;

    #[cfg(unix)]
    if secret_mode {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    let _ = secret_mode;

    fs::rename(&tmp, path).map_err(|err| {
        let _ = fs::remove_file(&tmp);
        format!("Failed to save {}: {err}", path.display())
    })?;
    Ok(())
}

pub(crate) fn mask_secret(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    // Preserve command references (`!security ...`) or `$ENV_VAR` pointers visibly.
    if trimmed.starts_with('!') || trimmed.starts_with('$') {
        if trimmed.chars().count() <= 32 {
            return trimmed.to_owned();
        }
        let prefix: String = trimmed.chars().take(29).collect();
        return format!("{prefix}…");
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 8 {
        return "••••••••".to_owned();
    }
    let head: String = chars.iter().take(4).collect();
    let tail: String = chars.iter().skip(chars.len() - 4).collect();
    format!("{head}••••{tail}")
}

fn env_var_is_set(var_name: &str) -> bool {
    env::var(var_name)
        .ok()
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false)
}

fn extract_models_provider_info(
    models_providers: &Map<String, Value>,
    id: &str,
) -> (Option<String>, Option<String>, Option<String>, Option<String>, Vec<String>) {
    let Some(entry) = models_providers.get(id).and_then(Value::as_object) else {
        return (None, None, None, None, Vec::new());
    };
    let name = entry
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let base_url = entry
        .get("baseUrl")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let api = entry
        .get("api")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let api_key = entry
        .get("apiKey")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let models = entry
        .get("models")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|m| m.get("id").and_then(Value::as_str))
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    (name, base_url, api, api_key, models)
}

pub(crate) fn list_providers_in(agent_dir: &Path) -> ProviderOverview {
    let auth_path = agent_dir.join("auth.json");
    let models_path = agent_dir.join("models.json");
    let auth_map = read_json_object(&auth_path);
    let models_root = read_json_object(&models_path);
    let models_providers = models_root
        .get("providers")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();

    let mut seen: HashSet<String> = HashSet::new();
    let mut records: Vec<ProviderRecord> = Vec::new();

    for spec in BUILTIN_PROVIDERS {
        seen.insert(spec.id.to_owned());
        let auth_entry = auth_map.get(spec.id).and_then(Value::as_object);
        let auth_type = auth_entry
            .and_then(|o| o.get("type"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let auth_key = if auth_type == "api_key" {
            auth_entry
                .and_then(|o| o.get("key"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        } else {
            None
        };
        let is_oauth = auth_type == "oauth";
        let env_present = env_var_is_set(spec.env_var);
        let (_, base_url, api, models_key, custom_models) =
            extract_models_provider_info(&models_providers, spec.id);

        let effective_key = auth_key.as_deref().or(models_key.as_deref());
        let has_stored_key = auth_key.is_some() || models_key.is_some();
        let (configured, auth_source) = if is_oauth {
            (true, "oauth".to_owned())
        } else if auth_key.is_some() && env_present {
            (true, "api_key_and_env".to_owned())
        } else if auth_key.is_some() {
            (true, "api_key".to_owned())
        } else if models_key.is_some() {
            (true, "models_json".to_owned())
        } else if env_present {
            (true, "env".to_owned())
        } else {
            (false, "none".to_owned())
        };

        records.push(ProviderRecord {
            id: spec.id.to_owned(),
            name: spec.name.to_owned(),
            description: spec.description.to_owned(),
            category: spec.category.to_owned(),
            env_var: Some(spec.env_var.to_owned()),
            docs_url: Some(spec.docs_url.to_owned()),
            configured,
            auth_source,
            masked_key: effective_key.map(mask_secret),
            has_stored_key,
            is_oauth_only: is_oauth,
            base_url,
            api,
            custom_models,
            is_custom: false,
            key_placeholder: spec.key_placeholder.to_owned(),
        });
    }

    // Surface any additional custom endpoints from `models.json` or extra entries from `auth.json`.
    let mut extras: BTreeMap<String, ()> = BTreeMap::new();
    for id in models_providers.keys() {
        if !seen.contains(id) {
            extras.insert(id.clone(), ());
        }
    }
    for id in auth_map.keys() {
        if !seen.contains(id) {
            extras.insert(id.clone(), ());
        }
    }

    for id in extras.keys() {
        let auth_entry = auth_map.get(id).and_then(Value::as_object);
        let auth_type = auth_entry
            .and_then(|o| o.get("type"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let auth_key = if auth_type == "api_key" {
            auth_entry
                .and_then(|o| o.get("key"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        } else {
            None
        };
        let is_oauth = auth_type == "oauth";
        let (models_name, base_url, api, models_key, custom_models) =
            extract_models_provider_info(&models_providers, id);
        let in_models_json = models_providers.contains_key(id);

        let effective_key = models_key.as_deref().or(auth_key.as_deref());
        let has_stored_key = effective_key.is_some();
        let (configured, auth_source) = if is_oauth {
            (true, "oauth".to_owned())
        } else if in_models_json {
            (true, "models_json".to_owned())
        } else if auth_key.is_some() {
            (true, "api_key".to_owned())
        } else {
            (false, "none".to_owned())
        };

        let description = if let Some(ref url) = base_url {
            if custom_models.is_empty() {
                url.clone()
            } else {
                format!(
                    "{} · {} {}",
                    url,
                    custom_models.len(),
                    if custom_models.len() == 1 { "model" } else { "models" }
                )
            }
        } else if is_oauth {
            "Authenticated via Pi CLI OAuth".to_owned()
        } else {
            "Configured in ~/.pi/agent/auth.json".to_owned()
        };

        records.push(ProviderRecord {
            id: id.clone(),
            name: models_name.unwrap_or_else(|| id.clone()),
            description,
            category: "custom".to_owned(),
            env_var: None,
            docs_url: None,
            configured,
            auth_source,
            masked_key: effective_key.map(mask_secret),
            has_stored_key,
            is_oauth_only: is_oauth,
            base_url,
            api,
            custom_models,
            is_custom: in_models_json || !is_oauth,
            key_placeholder: "sk-...".to_owned(),
        });
    }

    let configured_count = records.iter().filter(|r| r.configured).count() as u32;

    ProviderOverview {
        providers: records,
        configured_count,
        auth_path: auth_path.to_string_lossy().into_owned(),
        models_path: models_path.to_string_lossy().into_owned(),
    }
}

fn is_valid_provider_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id.chars().next().is_some_and(|c| c.is_ascii_alphanumeric())
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

pub(crate) fn save_api_key_in(
    agent_dir: &Path,
    input: &SaveProviderInput,
) -> Result<String, String> {
    let id = input.id.trim().to_lowercase();
    if !is_valid_provider_id(&id) {
        return Err("Provider ID must use letters, digits, '-' or '_'.".to_owned());
    }

    let new_key = input
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let base_url_opt = input.base_url.as_deref().map(str::trim);

    if let Some(url) = base_url_opt.filter(|u| !u.is_empty()) {
        if !url.starts_with("http://") && !url.starts_with("https://") {
            return Err("Base URL must start with http:// or https://.".to_owned());
        }
    }

    let auth_path = agent_dir.join("auth.json");
    let mut auth_map = read_json_object(&auth_path);

    let existing_has_key = auth_map
        .get(&id)
        .and_then(Value::as_object)
        .and_then(|o| o.get("type"))
        .and_then(Value::as_str)
        == Some("api_key");

    if new_key.is_none() && !existing_has_key && base_url_opt.is_none() {
        return Err("API key cannot be empty.".to_owned());
    }

    if let Some(key) = new_key {
        let mut entry = auth_map
            .get(&id)
            .and_then(Value::as_object)
            .filter(|o| o.get("type").and_then(Value::as_str) == Some("api_key"))
            .cloned()
            .unwrap_or_default();
        entry.insert("type".to_owned(), Value::String("api_key".to_owned()));
        entry.insert("key".to_owned(), Value::String(key.to_owned()));
        auth_map.insert(id.clone(), Value::Object(entry));
        write_json_atomic(&auth_path, &auth_map, true)?;
    }

    // Update optional Base URL override in `models.json` only when explicitly provided.
    if let Some(url) = base_url_opt {
        let models_path = agent_dir.join("models.json");
        let mut models_root = read_json_object(&models_path);
        let mut providers_map = models_root
            .get("providers")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();

        if url.is_empty() {
            let mut should_remove = false;
            if let Some(entry) = providers_map.get_mut(&id).and_then(Value::as_object_mut) {
                entry.remove("baseUrl");
                if entry.is_empty() {
                    should_remove = true;
                }
            }
            if should_remove {
                providers_map.remove(&id);
            }
            if models_path.exists() {
                models_root.insert("providers".to_owned(), Value::Object(providers_map));
                write_json_atomic(&models_path, &models_root, false)?;
            }
        } else {
            models_root
                .entry("$schema".to_owned())
                .or_insert_with(|| Value::String(MODELS_SCHEMA_URL.to_owned()));
            let mut entry = providers_map
                .get(&id)
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            entry.insert("baseUrl".to_owned(), Value::String(url.to_owned()));
            providers_map.insert(id.clone(), Value::Object(entry));
            models_root.insert("providers".to_owned(), Value::Object(providers_map));
            write_json_atomic(&models_path, &models_root, false)?;
        }
    }

    Ok(format!("Saved credentials for {id}."))
}

pub(crate) fn remove_api_key_in(agent_dir: &Path, provider_id: &str) -> Result<String, String> {
    let id = provider_id.trim();
    if id.is_empty() {
        return Err("Provider ID cannot be empty.".to_owned());
    }

    let auth_path = agent_dir.join("auth.json");
    let mut auth_map = read_json_object(&auth_path);
    let mut changed = false;

    if let Some(existing) = auth_map.get(id).and_then(Value::as_object) {
        if existing.get("type").and_then(Value::as_str) == Some("oauth") {
            return Err(format!(
                "{id} uses OAuth from Pi CLI. Run `pi auth logout {id}` in terminal to sign out."
            ));
        }
        auth_map.remove(id);
        changed = true;
        write_json_atomic(&auth_path, &auth_map, true)?;
    }

    // Also clear any inline `apiKey` on a built-in provider override in `models.json`.
    let models_path = agent_dir.join("models.json");
    if models_path.exists() {
        let mut models_root = read_json_object(&models_path);
        if let Some(providers_map) = models_root
            .get_mut("providers")
            .and_then(Value::as_object_mut)
        {
            if let Some(entry) = providers_map.get_mut(id).and_then(Value::as_object_mut) {
                if entry.remove("apiKey").is_some() {
                    changed = true;
                    if entry.is_empty() {
                        providers_map.remove(id);
                    }
                    write_json_atomic(&models_path, &models_root, false)?;
                }
            }
        }
    }

    if changed {
        Ok(format!("Removed stored API key for {id}."))
    } else {
        Ok(format!("No stored API key found for {id}."))
    }
}

pub(crate) fn save_custom_provider_in(
    agent_dir: &Path,
    input: &CustomProviderInput,
) -> Result<String, String> {
    let id = input.id.trim().to_lowercase();
    if !is_valid_provider_id(&id) {
        return Err("Provider ID must use lowercase letters, digits, '-' or '_'.".to_owned());
    }
    let base_url = input.base_url.trim();
    if !base_url.starts_with("http://") && !base_url.starts_with("https://") {
        return Err("Endpoint Base URL must start with http:// or https://.".to_owned());
    }
    let api = input.api.trim();
    if !matches!(
        api,
        "openai-completions" | "openai-responses" | "anthropic-messages" | "google-generative-ai"
    ) {
        return Err(format!("Unsupported API protocol: {api}"));
    }

    let clean_models: Vec<String> = input
        .models
        .iter()
        .map(|m| m.trim().to_owned())
        .filter(|m| !m.is_empty())
        .collect();
    if clean_models.is_empty() {
        return Err("Add at least one model ID for this custom endpoint.".to_owned());
    }

    let models_path = agent_dir.join("models.json");
    let mut models_root = read_json_object(&models_path);
    models_root
        .entry("$schema".to_owned())
        .or_insert_with(|| Value::String(MODELS_SCHEMA_URL.to_owned()));

    let mut providers_map = models_root
        .get("providers")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();

    let mut entry = providers_map
        .get(&id)
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();

    let display_name = if input.name.trim().is_empty() {
        id.clone()
    } else {
        input.name.trim().to_owned()
    };
    entry.insert("name".to_owned(), Value::String(display_name));
    entry.insert("baseUrl".to_owned(), Value::String(base_url.to_owned()));
    entry.insert("api".to_owned(), Value::String(api.to_owned()));

    if let Some(key) = input
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        entry.insert("apiKey".to_owned(), Value::String(key.to_owned()));
        if api != "anthropic-messages" {
            entry.insert("authHeader".to_owned(), Value::Bool(true));
        }
    }

    // Preserve existing model metadata (contextWindow, maxTokens, cost, etc.) when editing.
    let existing_models: BTreeMap<String, Value> = entry
        .get("models")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|m| {
                    m.get("id")
                        .and_then(Value::as_str)
                        .map(|mid| (mid.to_owned(), m.clone()))
                })
                .collect()
        })
        .unwrap_or_default();

    let mut seen_models: HashSet<String> = HashSet::new();
    let mut next_models: Vec<Value> = Vec::new();
    for mid in clean_models {
        if !seen_models.insert(mid.clone()) {
            continue;
        }
        if let Some(prev) = existing_models.get(&mid) {
            next_models.push(prev.clone());
        } else {
            next_models.push(json!({ "id": mid }));
        }
    }
    entry.insert("models".to_owned(), Value::Array(next_models));

    providers_map.insert(id.clone(), Value::Object(entry));
    models_root.insert("providers".to_owned(), Value::Object(providers_map));
    write_json_atomic(&models_path, &models_root, true)?;

    Ok(format!("Saved custom provider \"{id}\"."))
}

pub(crate) fn remove_custom_provider_in(
    agent_dir: &Path,
    provider_id: &str,
) -> Result<String, String> {
    let id = provider_id.trim();
    if id.is_empty() {
        return Err("Provider ID cannot be empty.".to_owned());
    }

    let models_path = agent_dir.join("models.json");
    if models_path.exists() {
        let mut models_root = read_json_object(&models_path);
        if let Some(providers_map) = models_root
            .get_mut("providers")
            .and_then(Value::as_object_mut)
        {
            if providers_map.remove(id).is_some() {
                write_json_atomic(&models_path, &models_root, false)?;
            }
        }
    }

    let auth_path = agent_dir.join("auth.json");
    if auth_path.exists() {
        let mut auth_map = read_json_object(&auth_path);
        let is_api_key = auth_map
            .get(id)
            .and_then(Value::as_object)
            .and_then(|o| o.get("type"))
            .and_then(Value::as_str)
            == Some("api_key");
        if is_api_key {
            auth_map.remove(id);
            write_json_atomic(&auth_path, &auth_map, true)?;
        }
    }

    Ok(format!("Removed provider \"{id}\"."))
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
        let dir = env::temp_dir().join(format!("nsp-providers-test-{tag}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn masks_api_keys_and_preserves_command_refs() {
        assert_eq!(mask_secret("sk-ant-api03-1234567890abcd"), "sk-a••••abcd");
        assert_eq!(mask_secret("short"), "••••••••");
        assert_eq!(
            mask_secret("!security find-generic-password"),
            "!security find-generic-password"
        );
        assert_eq!(mask_secret("$MY_SECRET_KEY"), "$MY_SECRET_KEY");
    }

    #[test]
    fn saves_and_removes_api_keys_without_clobbering_oauth() {
        let dir = unique_tmp_dir("auth");
        fs::write(
            dir.join("auth.json"),
            r#"{
  "openai-codex": {
    "type": "oauth",
    "access": "secret-access-token",
    "refresh": "secret-refresh-token",
    "expires": 9999999999
  }
}
"#,
        )
        .unwrap();

        save_api_key_in(
            &dir,
            &SaveProviderInput {
                id: "anthropic".to_owned(),
                api_key: Some("sk-ant-test-key-9988".to_owned()),
                base_url: Some("https://proxy.example.com/anthropic".to_owned()),
            },
        )
        .unwrap();

        let overview = list_providers_in(&dir);
        let anth = overview.providers.iter().find(|p| p.id == "anthropic").unwrap();
        assert!(anth.configured);
        assert!(anth.has_stored_key);
        assert_eq!(anth.masked_key.as_deref(), Some("sk-a••••9988"));
        assert_eq!(
            anth.base_url.as_deref(),
            Some("https://proxy.example.com/anthropic")
        );

        let codex = overview
            .providers
            .iter()
            .find(|p| p.id == "openai-codex")
            .unwrap();
        assert!(codex.configured);
        assert!(codex.is_oauth_only);
        assert_eq!(codex.auth_source, "oauth");

        // Removing OAuth provider via API-key removal is rejected cleanly.
        assert!(remove_api_key_in(&dir, "openai-codex").is_err());

        // Removing anthropic API key preserves OAuth entry intact.
        remove_api_key_in(&dir, "anthropic").unwrap();
        let raw_auth: Value =
            serde_json::from_str(&fs::read_to_string(dir.join("auth.json")).unwrap()).unwrap();
        assert!(raw_auth.get("anthropic").is_none());
        assert_eq!(raw_auth["openai-codex"]["type"], "oauth");
        assert_eq!(raw_auth["openai-codex"]["access"], "secret-access-token");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn custom_provider_roundtrip_preserves_rich_model_metadata() {
        let dir = unique_tmp_dir("custom");
        fs::write(
            dir.join("models.json"),
            r#"{
  "$schema": "https://pi.dev/schemas/models.schema.json",
  "providers": {
    "local-relay": {
      "name": "Local Relay",
      "baseUrl": "http://127.0.0.1:7080/v1",
      "api": "openai-completions",
      "apiKey": "sk-old-11112222",
      "authHeader": true,
      "models": [
        { "id": "deepseek-flash", "contextWindow": 1000000, "maxTokens": 65536 }
      ]
    }
  }
}
"#,
        )
        .unwrap();

        save_custom_provider_in(
            &dir,
            &CustomProviderInput {
                id: "local-relay".to_owned(),
                name: "Local Relay Pro".to_owned(),
                base_url: "http://127.0.0.1:7080/v1".to_owned(),
                api: "openai-completions".to_owned(),
                api_key: None, // keep existing key
                models: vec!["deepseek-flash".to_owned(), "qwen-coder".to_owned()],
            },
        )
        .unwrap();

        let raw: Value =
            serde_json::from_str(&fs::read_to_string(dir.join("models.json")).unwrap()).unwrap();
        let relay = &raw["providers"]["local-relay"];
        assert_eq!(relay["name"], "Local Relay Pro");
        assert_eq!(relay["apiKey"], "sk-old-11112222");
        assert_eq!(relay["models"][0]["id"], "deepseek-flash");
        assert_eq!(relay["models"][0]["contextWindow"], 1000000);
        assert_eq!(relay["models"][1]["id"], "qwen-coder");

        remove_custom_provider_in(&dir, "local-relay").unwrap();
        let after = list_providers_in(&dir);
        assert!(!after.providers.iter().any(|p| p.id == "local-relay"));

        let _ = fs::remove_dir_all(&dir);
    }
}
