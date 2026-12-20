//! Persisted Desktop background/menu-bar & notification/push preferences (`<agent-dir>/nsp/alerts.json`),
//! plus zero-dependency RFC 2104 HMAC-SHA256 signing for DingTalk webhook push channels.

use std::fs;
use std::path::PathBuf;

use base64::Engine as _;
use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

use crate::memory::atomic_write;
use crate::packages::resolve_agent_dir;

/// Persisted Desktop background tray, native notification, and external push configuration.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsObject)]
#[serde(rename_all = "camelCase")]
pub struct AlertsConfigRecord {
    /// Keep NSP running in the menu bar / system tray when closing the main window.
    #[serde(default = "default_true")]
    pub keep_running_in_tray: bool,
    /// Show OS native desktop notifications for high-signal events.
    #[serde(default = "default_true")]
    pub desktop_alerts_enabled: bool,
    /// Suppress OS desktop notifications while the NSP window is already focused.
    #[serde(default = "default_true")]
    pub only_when_unfocused: bool,
    /// Alert when Pi pauses on `ask_user_question`, `confirm`, `select`, or `input`.
    #[serde(default = "default_true")]
    pub notify_needs_input: bool,
    /// Alert when a long-running coding session finishes or fails.
    #[serde(default = "default_true")]
    pub notify_task_done: bool,
    /// Alert when Always-On Bot finishes a scheduled run, dream, or background dispatch.
    #[serde(default = "default_true")]
    pub notify_bot_reports: bool,
    /// Minimum session run duration in seconds before emitting a "Task completed" alert.
    #[serde(default = "default_min_task_sec")]
    pub min_task_duration_sec: u32,
    /// Enable external push channel (Bark / ntfy / DingTalk / generic webhook).
    #[serde(default)]
    pub push_enabled: bool,
    /// Channel kind: `"bark"`, `"ntfy"`, `"dingtalk"`, or `"webhook"`.
    #[serde(default = "default_push_kind")]
    pub push_kind: String,
    /// Endpoint URL (e.g. Bark server URL, ntfy topic URL, DingTalk robot webhook, or custom webhook).
    #[serde(default)]
    pub push_url: String,
    /// Optional secret or Bearer token (e.g. DingTalk `SEC...` signing secret or ntfy/webhook Bearer token).
    #[serde(default)]
    pub push_secret: String,
}

fn default_true() -> bool {
    true
}

fn default_min_task_sec() -> u32 {
    8
}

fn default_push_kind() -> String {
    "bark".to_owned()
}

impl Default for AlertsConfigRecord {
    fn default() -> Self {
        Self {
            keep_running_in_tray: true,
            desktop_alerts_enabled: true,
            only_when_unfocused: true,
            notify_needs_input: true,
            notify_task_done: true,
            notify_bot_reports: true,
            min_task_duration_sec: 8,
            push_enabled: false,
            push_kind: "bark".to_owned(),
            push_url: String::new(),
            push_secret: String::new(),
        }
    }
}

fn alerts_config_path() -> PathBuf {
    resolve_agent_dir().join("nsp").join("alerts.json")
}

fn normalize_config(mut cfg: AlertsConfigRecord) -> AlertsConfigRecord {
    let kind = cfg.push_kind.trim().to_ascii_lowercase();
    cfg.push_kind = match kind.as_str() {
        "bark" | "ntfy" | "dingtalk" | "webhook" => kind,
        _ => "bark".to_owned(),
    };
    cfg.push_url = cfg.push_url.trim().to_owned();
    cfg.push_secret = cfg.push_secret.trim().to_owned();
    cfg.min_task_duration_sec = cfg.min_task_duration_sec.min(3600);
    cfg
}

/// Native module managing persisted alerts/tray config and webhook HMAC signing.
#[module]
pub struct Alerts;

#[module]
impl Alerts {
    /// Loads persisted tray & alerts preferences from `<agent-dir>/nsp/alerts.json`.
    pub fn load_config() -> Result<AlertsConfigRecord, String> {
        let path = alerts_config_path();
        if !path.is_file() {
            return Ok(AlertsConfigRecord::default());
        }
        let raw = fs::read_to_string(&path)
            .map_err(|e| format!("Failed to read alerts config: {e}"))?;
        let parsed: AlertsConfigRecord = serde_json::from_str(&raw).unwrap_or_default();
        Ok(normalize_config(parsed))
    }

    /// Saves tray & alerts preferences atomically with owner-only permissions on Unix.
    pub fn save_config(config: AlertsConfigRecord) -> Result<AlertsConfigRecord, String> {
        let clean = normalize_config(config);
        let path = alerts_config_path();
        let json = serde_json::to_string_pretty(&clean)
            .map_err(|e| format!("Failed to serialize alerts config: {e}"))?;
        atomic_write(&path, &format!("{json}\n"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
        }
        Ok(clean)
    }

    /// Computes URL-encoded DingTalk robot webhook signature:
    /// `percent_encode(base64(HMAC-SHA256(secret, "{timestamp_ms}\n{secret}")))`.
    pub fn sign_dingtalk(secret: String, timestamp_ms: f64) -> String {
        let ts = timestamp_ms.trunc() as i64;
        let string_to_sign = format!("{ts}\n{secret}");
        let mac = hmac_sha256(secret.as_bytes(), string_to_sign.as_bytes());
        let b64 = base64::engine::general_purpose::STANDARD.encode(mac);
        percent_encode_component(&b64)
    }

    /// Fallback native macOS notification banner for unpackaged dev runs (`nsh run`) where
    /// `UNUserNotificationCenter` is unavailable without an `.app` bundle identifier.
    pub fn send_os_fallback_notification(title: String, body: String) -> bool {
        #[cfg(target_os = "macos")]
        {
            use std::process::{Command, Stdio};
            let esc = |s: &str| {
                s.replace('\\', "\\\\")
                    .replace('"', "\\\"")
                    .replace('\r', " ")
                    .replace('\n', " ")
            };
            let script = format!(
                r#"display notification "{}" with title "{}""#,
                esc(&body),
                esc(&title)
            );
            return Command::new("osascript")
                .args(["-e", &script])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .is_ok();
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (title, body);
            false
        }
    }
}

fn percent_encode_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 3);
    for &b in input.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

/// Pure-Rust FIPS 180-4 SHA-256 (avoids pulling extra crates into Cargo.lock).
fn sha256(data: &[u8]) -> [u8; 32] {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];

    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(((data.len() + 9 + 63) / 64) * 64);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    let mut w = [0u32; 64];
    for chunk in padded.chunks_exact(64) {
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[4 * i],
                chunk[4 * i + 1],
                chunk[4 * i + 2],
                chunk[4 * i + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut out = [0u8; 32];
    for (i, word) in h.iter().enumerate() {
        out[4 * i..4 * i + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

/// Pure-Rust RFC 2104 HMAC-SHA256.
fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    let mut block_key = [0u8; 64];
    if key.len() > 64 {
        let digest = sha256(key);
        block_key[..32].copy_from_slice(&digest);
    } else {
        block_key[..key.len()].copy_from_slice(key);
    }

    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for i in 0..64 {
        ipad[i] ^= block_key[i];
        opad[i] ^= block_key[i];
    }

    let mut inner = Vec::with_capacity(64 + message.len());
    inner.extend_from_slice(&ipad);
    inner.extend_from_slice(message);
    let inner_hash = sha256(&inner);

    let mut outer = Vec::with_capacity(64 + 32);
    outer.extend_from_slice(&opad);
    outer.extend_from_slice(&inner_hash);
    sha256(&outer)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn to_hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    #[test]
    fn sha256_and_hmac_match_rfc_4231_vectors() {
        // FIPS 180-4 SHA-256("abc")
        assert_eq!(
            to_hex(&sha256(b"abc")),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );

        // RFC 4231 Test Case 2: key = "Jefe", data = "what do ya want for nothing?"
        assert_eq!(
            to_hex(&hmac_sha256(b"Jefe", b"what do ya want for nothing?")),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
    }

    #[test]
    fn dingtalk_signature_is_url_encoded_base64() {
        let sig = Alerts::sign_dingtalk("SECtest123".to_owned(), 1700000000000.0);
        assert!(!sig.is_empty());
        assert!(!sig.contains('+'));
        assert!(!sig.contains('/'));
        assert!(!sig.contains('='));
    }

    #[test]
    fn normalize_config_clamps_and_validates() {
        let cfg = normalize_config(AlertsConfigRecord {
            push_kind: "  DINGTALK ".to_owned(),
            push_url: "  https://oapi.dingtalk.com/robot/send?access_token=abc  ".to_owned(),
            push_secret: "  SECxyz  ".to_owned(),
            min_task_duration_sec: 99999,
            ..AlertsConfigRecord::default()
        });
        assert_eq!(cfg.push_kind, "dingtalk");
        assert_eq!(
            cfg.push_url,
            "https://oapi.dingtalk.com/robot/send?access_token=abc"
        );
        assert_eq!(cfg.push_secret, "SECxyz");
        assert_eq!(cfg.min_task_duration_sec, 3600);
    }
}
