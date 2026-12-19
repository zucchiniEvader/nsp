//! Built-in HTTP + WebSocket Sync Server for NSP Desktop ↔ Mobile (iOS / Android) real-time sync.
//!
//! Runs directly inside `nsp-native` on a single configurable port (default `7420`), serving:
//! - `GET /api/health`  (unauthenticated minimal health & protocol check)
//! - `GET /api/info`    (Bearer-authenticated host metadata)
//! - `GET /ws`          (Bearer-authenticated RFC 6455 WebSocket for bidirectional JSON sync)
//!
//! Also provides automatic Tailscale (`100.x.y.z` / MagicDNS) & LAN IP discovery, secure token
//! generation/rotation, and persistent `<agent-dir>/nsp/sync.json` + `projects.json` storage.

use std::cell::RefCell;
use std::collections::HashMap;
use std::fs;
use std::io::{ErrorKind, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Shutdown, TcpListener, TcpStream, UdpSocket};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use base64::Engine as _;
use nsh_core::prelude::*;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};
use tungstenite::protocol::{Role, WebSocketConfig};
use tungstenite::{Message, WebSocket};

use crate::memory::{atomic_write, now_ms};
use crate::packages::resolve_agent_dir;

const WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const SYNC_PROTOCOL_VERSION: u32 = 1;
const DEFAULT_SYNC_PORT: u16 = 7420;
const MAX_HTTP_HEADER_BYTES: usize = 16 * 1024;
const WS_READ_POLL_MS: u64 = 15;
const WS_PING_INTERVAL_SECS: u64 = 20;

/// Discovered host network endpoints for pairing Mobile clients over Tailscale or LAN.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsObject)]
#[serde(rename_all = "camelCase")]
pub struct SyncNetworkInfo {
    pub host_name: String,
    pub tailscale_running: bool,
    pub tailscale_ip: Option<String>,
    pub tailscale_dns: Option<String>,
    pub lan_ips: Vec<String>,
}

/// Persisted Desktop Sync Server settings (`<agent-dir>/nsp/sync.json`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsObject)]
#[serde(rename_all = "camelCase")]
pub struct SyncConfigRecord {
    pub enabled: bool,
    pub port: u16,
    /// `"all"` (`0.0.0.0`), `"tailscale"` (detected Tailscale IP), or `"localhost"` (`127.0.0.1`).
    pub bind_mode: String,
    pub token: String,
    /// Optional external HTTPS/WSS URL (e.g. Tailscale Serve `https://mac.tailxxxx.ts.net`).
    #[serde(default)]
    pub public_url: String,
    #[serde(default)]
    pub host_name: String,
}

/// Metadata about one currently connected mobile/remote WebSocket client.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsObject)]
#[serde(rename_all = "camelCase")]
pub struct SyncClientInfo {
    pub id: String,
    pub device_name: String,
    pub platform: String,
    pub remote_addr: String,
    pub connected_at_ms: f64,
}

/// One JSON request frame forwarded from a remote WebSocket client into Desktop TSX.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct SyncRequestEnvelope {
    pub client_id: String,
    pub request_json: String,
}

/// Live server lifecycle status reported to Desktop TSX.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct SyncServerStatus {
    pub running: bool,
    pub bind_addr: String,
    pub port: u16,
    pub error: Option<String>,
}

/// Native module for sync configuration persistence, network/Tailscale detection,
/// and cross-device added projects registry.
#[module]
pub struct Sync;

#[module]
impl Sync {
    /// Detects host name, Tailscale IP / MagicDNS hostname, and local LAN IPv4 addresses.
    pub async fn detect_network() -> SyncNetworkInfo {
        let (tx, rx) = async_channel::bounded::<SyncNetworkInfo>(1);
        thread::spawn(move || {
            let _ = tx.send_blocking(detect_network_inner());
        });
        rx.recv().await.unwrap_or_else(|_| SyncNetworkInfo {
            host_name: "NSP Host".to_owned(),
            tailscale_running: false,
            tailscale_ip: None,
            tailscale_dns: None,
            lan_ips: Vec::new(),
        })
    }

    /// Loads `<agent-dir>/nsp/sync.json`, initializing a secure token if missing.
    pub fn load_config() -> SyncConfigRecord {
        let path = sync_config_path();
        load_or_init_config_at(&path)
    }

    /// Validates and persists `<agent-dir>/nsp/sync.json` with restrictive permissions.
    pub fn save_config(config: SyncConfigRecord) -> Result<SyncConfigRecord, String> {
        let path = sync_config_path();
        save_config_at(&path, config)
    }

    /// Generates and persists a fresh cryptographically random pairing token.
    pub fn rotate_token() -> Result<SyncConfigRecord, String> {
        let path = sync_config_path();
        let mut cfg = load_or_init_config_at(&path);
        cfg.token = generate_secure_token();
        save_config_at(&path, cfg)
    }

    /// Loads Desktop's persisted opt-in project paths (`<agent-dir>/nsp/projects.json`).
    pub fn load_projects_registry() -> Vec<String> {
        let path = projects_registry_path();
        let Ok(raw) = fs::read_to_string(&path) else {
            return Vec::new();
        };
        serde_json::from_str::<Vec<String>>(&raw).unwrap_or_default()
    }

    /// Saves Desktop's opt-in project paths to `<agent-dir>/nsp/projects.json`.
    pub fn save_projects_registry(paths: Vec<String>) -> Result<(), String> {
        let path = projects_registry_path();
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("create sync dir: {e}"))?;
        }
        let body = serde_json::to_string_pretty(&paths).map_err(|e| e.to_string())?;
        atomic_write(&path, &body)
    }
}

fn sync_root() -> PathBuf {
    resolve_agent_dir().join("nsp")
}

fn sync_config_path() -> PathBuf {
    sync_root().join("sync.json")
}

fn projects_registry_path() -> PathBuf {
    sync_root().join("projects.json")
}

fn generate_secure_token() -> String {
    let mut bytes = [0u8; 24];
    rand::rng().fill_bytes(&mut bytes);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn normalize_bind_mode(mode: &str) -> String {
    match mode.trim().to_ascii_lowercase().as_str() {
        "tailscale" => "tailscale".to_owned(),
        "localhost" => "localhost".to_owned(),
        _ => "all".to_owned(),
    }
}

fn load_or_init_config_at(path: &Path) -> SyncConfigRecord {
    if let Ok(raw) = fs::read_to_string(path) {
        if let Ok(mut cfg) = serde_json::from_str::<SyncConfigRecord>(&raw) {
            let mut dirty = false;
            if cfg.token.trim().is_empty() {
                cfg.token = generate_secure_token();
                dirty = true;
            }
            if cfg.port == 0 {
                cfg.port = DEFAULT_SYNC_PORT;
                dirty = true;
            }
            let norm_mode = normalize_bind_mode(&cfg.bind_mode);
            if norm_mode != cfg.bind_mode {
                cfg.bind_mode = norm_mode;
                dirty = true;
            }
            if cfg.host_name.trim().is_empty() {
                cfg.host_name = detect_host_name();
                dirty = true;
            }
            if dirty {
                let _ = save_config_at(path, cfg.clone());
            }
            return cfg;
        }
    }

    let cfg = SyncConfigRecord {
        enabled: false,
        port: DEFAULT_SYNC_PORT,
        bind_mode: "all".to_owned(),
        token: generate_secure_token(),
        public_url: String::new(),
        host_name: detect_host_name(),
    };
    let _ = save_config_at(path, cfg.clone());
    cfg
}

fn save_config_at(path: &Path, mut cfg: SyncConfigRecord) -> Result<SyncConfigRecord, String> {
    if cfg.port < 1024 {
        return Err("Sync port must be between 1024 and 65535.".to_owned());
    }
    cfg.bind_mode = normalize_bind_mode(&cfg.bind_mode);
    cfg.token = cfg.token.trim().to_owned();
    if cfg.token.len() < 12 {
        cfg.token = generate_secure_token();
    }
    cfg.public_url = cfg.public_url.trim().trim_end_matches('/').to_owned();
    cfg.host_name = cfg.host_name.trim().to_owned();
    if cfg.host_name.is_empty() {
        cfg.host_name = detect_host_name();
    }

    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("create sync dir: {e}"))?;
    }
    let body = serde_json::to_string_pretty(&cfg).map_err(|e| e.to_string())?;
    atomic_write(path, &body)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    Ok(cfg)
}

fn detect_host_name() -> String {
    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = Command::new("scutil")
            .args(["--get", "ComputerName"])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
        {
            if out.status.success() {
                let s = String::from_utf8_lossy(&out.stdout).trim().to_owned();
                if !s.is_empty() {
                    return s;
                }
            }
        }
    }

    if let Ok(out) = Command::new("hostname")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
    {
        if out.status.success() {
            let s = String::from_utf8_lossy(&out.stdout)
                .trim()
                .trim_end_matches(".local")
                .to_owned();
            if !s.is_empty() {
                return s;
            }
        }
    }

    std::env::var("HOSTNAME")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "NSP Host".to_owned())
}

fn is_tailscale_cgnat(ip: Ipv4Addr) -> bool {
    let oct = ip.octets();
    oct[0] == 100 && (64..=127).contains(&oct[1])
}

fn is_usable_lan_ipv4(ip: Ipv4Addr) -> bool {
    if ip.is_loopback() || ip.is_link_local() || ip.is_unspecified() || ip.is_multicast() {
        return false;
    }
    if is_tailscale_cgnat(ip) {
        return false;
    }
    true
}

fn parse_tailscale_status_json(raw: &str) -> (bool, Option<String>, Option<String>, Option<String>) {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(raw) else {
        return (false, None, None, None);
    };
    let running = val
        .get("BackendState")
        .and_then(|v| v.as_str())
        .map(|s| s.eq_ignore_ascii_case("Running"))
        .unwrap_or(false);

    let mut ts_ip: Option<String> = None;
    if let Some(arr) = val.get("TailscaleIPs").and_then(|v| v.as_array()) {
        for entry in arr {
            if let Some(s) = entry.as_str() {
                if s.parse::<Ipv4Addr>().is_ok() {
                    ts_ip = Some(s.to_owned());
                    break;
                }
            }
        }
        if ts_ip.is_none() {
            ts_ip = arr
                .first()
                .and_then(|v| v.as_str())
                .map(|s| s.to_owned());
        }
    }

    let self_obj = val.get("Self");
    let ts_dns = self_obj
        .and_then(|o| o.get("DNSName"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().trim_end_matches('.').to_owned())
        .filter(|s| !s.is_empty());

    let ts_host = self_obj
        .and_then(|o| o.get("HostName"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());

    (running, ts_ip, ts_dns, ts_host)
}

fn detect_tailscale() -> (bool, Option<String>, Option<String>, Option<String>) {
    let candidates = [
        "tailscale",
        "/usr/local/bin/tailscale",
        "/opt/homebrew/bin/tailscale",
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
    ];
    for bin in candidates {
        let Ok(out) = Command::new(bin)
            .args(["status", "--json"])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
        else {
            continue;
        };
        if out.status.success() {
            let text = String::from_utf8_lossy(&out.stdout);
            let parsed = parse_tailscale_status_json(&text);
            if parsed.0 || parsed.1.is_some() {
                return parsed;
            }
        }
    }
    (false, None, None, None)
}

fn detect_lan_ips() -> Vec<String> {
    let mut ips: Vec<String> = Vec::new();
    let mut push_unique = |ip: Ipv4Addr| {
        if is_usable_lan_ipv4(ip) {
            let s = ip.to_string();
            if !ips.contains(&s) {
                ips.push(s);
            }
        }
    };

    // Fast route-table probe: doesn't transmit packets on UDP connect.
    if let Ok(sock) = UdpSocket::bind("0.0.0.0:0") {
        if sock.connect("8.8.8.8:80").is_ok() {
            if let Ok(local) = sock.local_addr() {
                if let IpAddr::V4(v4) = local.ip() {
                    push_unique(v4);
                }
            }
        }
    }

    // Enumerate interface addresses via `ifconfig` (macOS/BSD) or `ip` (Linux).
    #[cfg(any(target_os = "macos", target_os = "freebsd"))]
    {
        if let Ok(out) = Command::new("ifconfig")
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
        {
            if out.status.success() {
                let text = String::from_utf8_lossy(&out.stdout);
                for line in text.lines() {
                    let trimmed = line.trim();
                    if let Some(rest) = trimmed.strip_prefix("inet ") {
                        if let Some(token) = rest.split_whitespace().next() {
                            if let Ok(v4) = token.parse::<Ipv4Addr>() {
                                push_unique(v4);
                            }
                        }
                    }
                }
            }
        }
    }

    #[cfg(target_os = "linux")]
    {
        if let Ok(out) = Command::new("ip")
            .args(["-4", "-o", "addr", "show"])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
        {
            if out.status.success() {
                let text = String::from_utf8_lossy(&out.stdout);
                for line in text.lines() {
                    let parts: Vec<&str> = line.split_whitespace().collect();
                    if let Some(pos) = parts.iter().position(|p| *p == "inet") {
                        if let Some(cidr) = parts.get(pos + 1) {
                            if let Some(ip_str) = cidr.split('/').next() {
                                if let Ok(v4) = ip_str.parse::<Ipv4Addr>() {
                                    push_unique(v4);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    ips
}

fn detect_network_inner() -> SyncNetworkInfo {
    let (tailscale_running, tailscale_ip, tailscale_dns, ts_host) = detect_tailscale();
    let lan_ips = detect_lan_ips();
    let host_name = {
        let os_name = detect_host_name();
        if os_name == "NSP Host" {
            ts_host.unwrap_or(os_name)
        } else {
            os_name
        }
    };
    SyncNetworkInfo {
        host_name,
        tailscale_running,
        tailscale_ip,
        tailscale_dns,
        lan_ips,
    }
}

/// Constant-time token verification to prevent timing side-channel leaks.
fn constant_time_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() || ab.is_empty() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn compute_ws_accept_key(sec_websocket_key: &str) -> String {
    let mut hasher = Sha1::new();
    hasher.update(sec_websocket_key.trim().as_bytes());
    hasher.update(WS_GUID.as_bytes());
    let digest = hasher.finalize();
    base64::engine::general_purpose::STANDARD.encode(digest)
}

struct ParsedHttpRequest {
    method: String,
    path: String,
    query: HashMap<String, String>,
    headers: HashMap<String, String>,
}

fn percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
            if let Ok(val) = u8::from_str_radix(hex, 16) {
                out.push(val);
                i += 3;
                continue;
            }
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_query_params(qs: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for pair in qs.split('&') {
        if pair.is_empty() {
            continue;
        }
        if let Some((k, v)) = pair.split_once('=') {
            map.insert(percent_decode(k), percent_decode(v));
        } else {
            map.insert(percent_decode(pair), String::new());
        }
    }
    map
}

/// Reads an HTTP/1.1 header block byte-by-byte until `\r\n\r\n` so zero WebSocket frame bytes
/// are ever over-read before handing the `TcpStream` to `tungstenite::WebSocket::from_raw_socket`.
fn read_http_request_headers(stream: &mut TcpStream) -> Result<ParsedHttpRequest, String> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut buf = Vec::with_capacity(1024);
    let mut byte = [0u8; 1];
    loop {
        match stream.read(&mut byte) {
            Ok(0) => return Err("EOF before HTTP headers completed".to_owned()),
            Ok(_) => {
                buf.push(byte[0]);
                if buf.len() > MAX_HTTP_HEADER_BYTES {
                    return Err("HTTP header too large".to_owned());
                }
                if buf.ends_with(b"\r\n\r\n") {
                    break;
                }
            }
            Err(ref e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(e) => return Err(format!("read http header: {e}")),
        }
    }

    let text = String::from_utf8_lossy(&buf);
    let mut lines = text.split("\r\n");
    let request_line = lines.next().ok_or_else(|| "empty request".to_owned())?;
    let mut parts = request_line.split_whitespace();
    let method = parts
        .next()
        .ok_or_else(|| "missing method".to_owned())?
        .to_ascii_uppercase();
    let raw_target = parts.next().ok_or_else(|| "missing target".to_owned())?;

    let (path, query) = match raw_target.split_once('?') {
        Some((p, q)) => (p.to_owned(), parse_query_params(q)),
        None => (raw_target.to_owned(), HashMap::new()),
    };

    let mut headers = HashMap::new();
    for line in lines {
        if line.is_empty() {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_owned());
        }
    }

    Ok(ParsedHttpRequest {
        method,
        path,
        query,
        headers,
    })
}

fn extract_bearer_token(req: &ParsedHttpRequest) -> Option<String> {
    if let Some(auth) = req.headers.get("authorization") {
        let trimmed = auth.trim();
        if trimmed.len() > 7 && trimmed[..7].eq_ignore_ascii_case("bearer ") {
            let tok = trimmed[7..].trim();
            if !tok.is_empty() {
                return Some(tok.to_owned());
            }
        }
    }
    req.query
        .get("token")
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
}

fn write_http_json(stream: &mut TcpStream, status: u16, reason: &str, body: &str) {
    let resp = format!(
        "HTTP/1.1 {status} {reason}\r\n\
         Content-Type: application/json; charset=utf-8\r\n\
         Content-Length: {}\r\n\
         Access-Control-Allow-Origin: *\r\n\
         Access-Control-Allow-Headers: Authorization, Content-Type\r\n\
         Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n\
         Cache-Control: no-store\r\n\
         Connection: close\r\n\r\n\
         {body}",
        body.len()
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

fn write_http_cors_preflight(stream: &mut TcpStream) {
    let resp = "HTTP/1.1 204 No Content\r\n\
        Access-Control-Allow-Origin: *\r\n\
        Access-Control-Allow-Headers: Authorization, Content-Type\r\n\
        Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n\
        Access-Control-Max-Age: 600\r\n\
        Content-Length: 0\r\n\
        Connection: close\r\n\r\n";
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

enum ClientCmd {
    SendText(String),
    Disconnect,
}

struct ActiveClient {
    info: SyncClientInfo,
    tx: Sender<ClientCmd>,
}

struct ServerShared {
    token: Mutex<String>,
    host_name: Mutex<String>,
    clients: Mutex<HashMap<String, ActiveClient>>,
    next_client_id: AtomicU64,
    stopping: AtomicBool,
    event_tx: async_channel::Sender<GatewayEvent>,
}

impl ServerShared {
    fn snapshot_clients(&self) -> Vec<SyncClientInfo> {
        let guard = match self.clients.lock() {
            Ok(g) => g,
            Err(_) => return Vec::new(),
        };
        let mut list: Vec<SyncClientInfo> = guard.values().map(|c| c.info.clone()).collect();
        list.sort_by(|a, b| {
            a.connected_at_ms
                .partial_cmp(&b.connected_at_ms)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        list
    }

    fn emit_clients_changed(&self) {
        let _ = self
            .event_tx
            .send_blocking(GatewayEvent::ClientsChanged(self.snapshot_clients()));
    }

    fn update_client_hello(&self, client_id: &str, device_name: Option<String>, platform: Option<String>) {
        let mut changed = false;
        if let Ok(mut guard) = self.clients.lock() {
            if let Some(entry) = guard.get_mut(client_id) {
                if let Some(name) = device_name.filter(|s| !s.trim().is_empty()) {
                    if entry.info.device_name != name {
                        entry.info.device_name = name;
                        changed = true;
                    }
                }
                if let Some(plat) = platform.filter(|s| !s.trim().is_empty()) {
                    if entry.info.platform != plat {
                        entry.info.platform = plat;
                        changed = true;
                    }
                }
            }
        }
        if changed {
            self.emit_clients_changed();
        }
    }
}

enum GatewayEvent {
    Request(SyncRequestEnvelope),
    ClientsChanged(Vec<SyncClientInfo>),
    Status(SyncServerStatus),
}

fn handle_tcp_connection(mut stream: TcpStream, shared: Arc<ServerShared>) {
    // CRITICAL on macOS/BSD: `accept()` inherits `O_NONBLOCK` from our non-blocking
    // `TcpListener`. Reset the accepted client socket to blocking mode immediately so
    // `read_timeout` / `write_timeout` are respected and large WebSocket frames (>128 KiB
    // over Tailscale/LAN) never fail immediately with `WouldBlock`.
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_write_timeout(Some(Duration::from_secs(15)));

    let remote_addr = stream
        .peer_addr()
        .map(|a| a.to_string())
        .unwrap_or_else(|_| "unknown".to_owned());

    let req = match read_http_request_headers(&mut stream) {
        Ok(r) => r,
        Err(_) => {
            let _ = stream.shutdown(Shutdown::Both);
            return;
        }
    };

    if req.method == "OPTIONS" {
        write_http_cors_preflight(&mut stream);
        let _ = stream.shutdown(Shutdown::Both);
        return;
    }

    let host_name = shared
        .host_name
        .lock()
        .map(|g| g.clone())
        .unwrap_or_else(|_| "NSP Host".to_owned());

    // Public unauthenticated health probe (lets mobile distinguish unreachable vs wrong token).
    if req.method == "GET" && (req.path == "/api/health" || req.path == "/health") {
        let body = serde_json::json!({
            "ok": true,
            "name": host_name,
            "os": std::env::consts::OS,
            "version": env!("CARGO_PKG_VERSION"),
            "protocolVersion": SYNC_PROTOCOL_VERSION,
        })
        .to_string();
        write_http_json(&mut stream, 200, "OK", &body);
        let _ = stream.shutdown(Shutdown::Both);
        return;
    }

    // All remaining endpoints require valid Bearer token.
    let expected_token = shared
        .token
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    let provided = extract_bearer_token(&req).unwrap_or_default();
    if !constant_time_eq(&provided, &expected_token) {
        write_http_json(
            &mut stream,
            401,
            "Unauthorized",
            r#"{"ok":false,"error":"Invalid or missing pairing token"}"#,
        );
        let _ = stream.shutdown(Shutdown::Both);
        return;
    }

    if req.method == "GET" && req.path == "/api/info" {
        let client_count = shared
            .clients
            .lock()
            .map(|g| g.len())
            .unwrap_or(0);
        let body = serde_json::json!({
            "ok": true,
            "name": host_name,
            "os": std::env::consts::OS,
            "version": env!("CARGO_PKG_VERSION"),
            "protocolVersion": SYNC_PROTOCOL_VERSION,
            "connectedClients": client_count,
        })
        .to_string();
        write_http_json(&mut stream, 200, "OK", &body);
        let _ = stream.shutdown(Shutdown::Both);
        return;
    }

    // Authenticated WebSocket upgrade on `/ws` (or `/sync/ws`).
    let is_upgrade = req
        .headers
        .get("upgrade")
        .map(|v| v.eq_ignore_ascii_case("websocket"))
        .unwrap_or(false);
    if req.method == "GET" && (req.path == "/ws" || req.path == "/sync/ws") && is_upgrade {
        let Some(ws_key) = req.headers.get("sec-websocket-key") else {
            write_http_json(
                &mut stream,
                400,
                "Bad Request",
                r#"{"ok":false,"error":"Missing Sec-WebSocket-Key"}"#,
            );
            let _ = stream.shutdown(Shutdown::Both);
            return;
        };

        let accept = compute_ws_accept_key(ws_key);
        let upgrade_resp = format!(
            "HTTP/1.1 101 Switching Protocols\r\n\
             Upgrade: websocket\r\n\
             Connection: Upgrade\r\n\
             Sec-WebSocket-Accept: {accept}\r\n\r\n"
        );
        if stream.write_all(upgrade_resp.as_bytes()).is_err() || stream.flush().is_err() {
            let _ = stream.shutdown(Shutdown::Both);
            return;
        }

        let _ = stream.set_nonblocking(false);
        let _ = stream.set_nodelay(true);
        let _ = stream.set_read_timeout(Some(Duration::from_millis(WS_READ_POLL_MS)));
        let _ = stream.set_write_timeout(Some(Duration::from_secs(15)));

        let ws_cfg = WebSocketConfig::default()
            .write_buffer_size(256 * 1024)
            .max_message_size(Some(16 * 1024 * 1024))
            .max_frame_size(Some(16 * 1024 * 1024));
        let ws = WebSocket::from_raw_socket(stream, Role::Server, Some(ws_cfg));
        run_ws_client(ws, remote_addr, shared);
        return;
    }

    write_http_json(
        &mut stream,
        404,
        "Not Found",
        r#"{"ok":false,"error":"Not found"}"#,
    );
    let _ = stream.shutdown(Shutdown::Both);
}

/// Sends and flushes a WebSocket message reliably, retrying transient `WouldBlock`/`Interrupted`
/// up to 15 seconds so large snapshots over Tailscale/LAN/5G never drop the socket mid-frame.
fn ws_send_reliable(ws: &mut WebSocket<TcpStream>, msg: Message, stopping: &AtomicBool) -> bool {
    let deadline = Instant::now() + Duration::from_secs(15);
    match ws.write(msg) {
        Ok(()) => {}
        Err(tungstenite::Error::Io(ref e))
            if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted) =>
        {
            // Frame is buffered inside tungstenite's out_buffer; flush loop below will drain it.
        }
        Err(_) => return false,
    }
    loop {
        match ws.flush() {
            Ok(()) => return true,
            Err(tungstenite::Error::Io(ref e))
                if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted) =>
            {
                if stopping.load(Ordering::SeqCst) || Instant::now() >= deadline {
                    return false;
                }
                thread::sleep(Duration::from_millis(2));
            }
            Err(_) => return false,
        }
    }
}

fn run_ws_client(mut ws: WebSocket<TcpStream>, remote_addr: String, shared: Arc<ServerShared>) {
    let cid_num = shared.next_client_id.fetch_add(1, Ordering::SeqCst) + 1;
    let client_id = format!("client-{cid_num}");
    let (cmd_tx, cmd_rx) = mpsc::channel::<ClientCmd>();

    let info = SyncClientInfo {
        id: client_id.clone(),
        device_name: "Mobile Client".to_owned(),
        platform: "mobile".to_owned(),
        remote_addr,
        connected_at_ms: now_ms(),
    };

    if let Ok(mut guard) = shared.clients.lock() {
        guard.insert(client_id.clone(), ActiveClient { info, tx: cmd_tx });
    }
    shared.emit_clients_changed();

    let mut last_activity = Instant::now();
    let mut last_ping = Instant::now();

    loop {
        if shared.stopping.load(Ordering::SeqCst) {
            let _ = ws.close(None);
            break;
        }

        // Drain all queued outbound messages first for snappy streaming.
        let mut disconnect_requested = false;
        while let Ok(cmd) = cmd_rx.try_recv() {
            match cmd {
                ClientCmd::SendText(text) => {
                    if !ws_send_reliable(&mut ws, Message::Text(text.into()), &shared.stopping) {
                        disconnect_requested = true;
                        break;
                    }
                    last_activity = Instant::now();
                }
                ClientCmd::Disconnect => {
                    let _ = ws.close(None);
                    disconnect_requested = true;
                    break;
                }
            }
        }
        if disconnect_requested {
            break;
        }

        // Periodic WebSocket Ping keepalive for NAT/Tailscale idle traversal.
        if last_ping.elapsed() >= Duration::from_secs(WS_PING_INTERVAL_SECS) {
            if !ws_send_reliable(&mut ws, Message::Ping(Vec::new().into()), &shared.stopping) {
                break;
            }
            last_ping = Instant::now();
        }
        // Drop dead peers that stopped replying for > 75s.
        if last_activity.elapsed() >= Duration::from_secs(75) {
            let _ = ws.close(None);
            break;
        }

        match ws.read() {
            Ok(Message::Text(utf8)) => {
                last_activity = Instant::now();
                let raw = utf8.as_str();
                if let Ok(val) = serde_json::from_str::<serde_json::Value>(raw) {
                    if val.get("type").and_then(|v| v.as_str()) == Some("ping") {
                        let pong = r#"{"type":"event","event":"pong","revision":0,"data":{}}"#;
                        if !ws_send_reliable(&mut ws, Message::Text(pong.into()), &shared.stopping) {
                            break;
                        }
                        continue;
                    }
                    if val.get("method").and_then(|v| v.as_str()) == Some("sync.hello") {
                        if let Some(params) = val.get("params") {
                            let device_name = params
                                .get("deviceName")
                                .and_then(|v| v.as_str())
                                .map(|s| s.to_owned());
                            let platform = params
                                .get("platform")
                                .and_then(|v| v.as_str())
                                .map(|s| s.to_owned());
                            shared.update_client_hello(&client_id, device_name, platform);
                        }
                    }
                }
                let _ = shared
                    .event_tx
                    .send_blocking(GatewayEvent::Request(SyncRequestEnvelope {
                        client_id: client_id.clone(),
                        request_json: raw.to_owned(),
                    }));
            }
            Ok(Message::Binary(bin)) => {
                last_activity = Instant::now();
                if let Ok(text) = String::from_utf8(bin.to_vec()) {
                    let _ = shared
                        .event_tx
                        .send_blocking(GatewayEvent::Request(SyncRequestEnvelope {
                            client_id: client_id.clone(),
                            request_json: text,
                        }));
                }
            }
            Ok(Message::Ping(_)) | Ok(Message::Pong(_)) => {
                last_activity = Instant::now();
            }
            Ok(Message::Close(_)) => break,
            Ok(Message::Frame(_)) => {
                last_activity = Instant::now();
            }
            Err(tungstenite::Error::Io(ref e))
                if matches!(
                    e.kind(),
                    ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted
                ) =>
            {
                // Normal poll slice timeout or signal interrupt — loop back to drain outbound queue.
            }
            Err(_) => break,
        }
    }

    if let Ok(mut guard) = shared.clients.lock() {
        guard.remove(&client_id);
    }
    shared.emit_clients_changed();
}

type ListenerEntry<T> = (u64, Callback<T>);

#[derive(Default)]
struct GatewayListeners {
    next_id: u64,
    requests: Vec<ListenerEntry<SyncRequestEnvelope>>,
    clients: Vec<ListenerEntry<Vec<SyncClientInfo>>>,
    statuses: Vec<ListenerEntry<SyncServerStatus>>,
}

struct RunningGateway {
    shared: Arc<ServerShared>,
    bind_addr: String,
    port: u16,
}

impl RunningGateway {
    fn shutdown(self) {
        self.shared.stopping.store(true, Ordering::SeqCst);
        if let Ok(guard) = self.shared.clients.lock() {
            for client in guard.values() {
                let _ = client.tx.send(ClientCmd::Disconnect);
            }
        }
    }
}

/// Long-lived HTTP + WebSocket Sync Gateway bridging mobile clients to Desktop TSX stores.
#[class]
pub struct SyncGateway {
    running: Option<RunningGateway>,
    generation: Arc<AtomicU64>,
    listeners: Rc<RefCell<GatewayListeners>>,
}

impl Drop for SyncGateway {
    fn drop(&mut self) {
        if let Some(gw) = self.running.take() {
            gw.shutdown();
        }
    }
}

#[class]
impl SyncGateway {
    /// Creates an idle Sync Gateway instance. Call `start(...)` to begin listening.
    pub fn new() -> Self {
        Self {
            running: None,
            generation: Arc::new(AtomicU64::new(0)),
            listeners: Rc::new(RefCell::new(GatewayListeners::default())),
        }
    }

    /// Starts (or restarts) the single-port HTTP + WebSocket Sync Gateway.
    pub async fn start(
        this: Instance<Self>,
        bind_addr: String,
        port: u16,
        token: String,
        host_name: String,
    ) -> Result<SyncServerStatus, String> {
        let addr = if bind_addr.trim().is_empty() {
            "0.0.0.0".to_owned()
        } else {
            bind_addr.trim().to_owned()
        };

        // Stop any existing server first so re-binding the same port succeeds cleanly.
        let (listeners, gen_counter, prev_gw) = this.with_mut(|gw| {
            gw.generation.fetch_add(1, Ordering::SeqCst);
            let prev = gw.running.take();
            (Rc::clone(&gw.listeners), Arc::clone(&gw.generation), prev)
        });

        if let Some(prev) = prev_gw {
            prev.shutdown();
            // Brief pause on a background thread so the old listener socket releases cleanly.
            let (tx_wait, rx_wait) = async_channel::bounded::<()>(1);
            thread::spawn(move || {
                thread::sleep(Duration::from_millis(65));
                let _ = tx_wait.send_blocking(());
            });
            let _ = rx_wait.recv().await;
        }

        let listener = TcpListener::bind(format!("{addr}:{port}"))
            .map_err(|e| format!("Failed to bind sync server on {addr}:{port}: {e}"))?;
        let actual_port = listener.local_addr().map(|a| a.port()).unwrap_or(port);
        listener
            .set_nonblocking(true)
            .map_err(|e| format!("Failed to set nonblocking listener: {e}"))?;

        let (event_tx, event_rx) = async_channel::unbounded::<GatewayEvent>();
        let shared = Arc::new(ServerShared {
            token: Mutex::new(token),
            host_name: Mutex::new(host_name),
            clients: Mutex::new(HashMap::new()),
            next_client_id: AtomicU64::new(0),
            stopping: AtomicBool::new(false),
            event_tx: event_tx.clone(),
        });

        let accept_shared = Arc::clone(&shared);
        let status_addr = addr.clone();
        thread::spawn(move || {
            loop {
                if accept_shared.stopping.load(Ordering::SeqCst) {
                    break;
                }
                match listener.accept() {
                    Ok((stream, _peer)) => {
                        let client_shared = Arc::clone(&accept_shared);
                        thread::spawn(move || handle_tcp_connection(stream, client_shared));
                    }
                    Err(ref e) if e.kind() == ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(25));
                    }
                    Err(e) => {
                        if !accept_shared.stopping.load(Ordering::SeqCst) {
                            let _ = accept_shared.event_tx.send_blocking(GatewayEvent::Status(
                                SyncServerStatus {
                                    running: false,
                                    bind_addr: status_addr.clone(),
                                    port: actual_port,
                                    error: Some(format!("Accept error: {e}")),
                                },
                            ));
                        }
                        break;
                    }
                }
            }
        });

        let status = SyncServerStatus {
            running: true,
            bind_addr: addr.clone(),
            port: actual_port,
            error: None,
        };

        let run_gen = gen_counter.fetch_add(1, Ordering::SeqCst) + 1;
        this.with_mut(|gw| {
            gw.running = Some(RunningGateway {
                shared,
                bind_addr: addr,
                port: actual_port,
            });
        });

        emit_status_callbacks(&listeners, status.clone());

        let pump_listeners = Rc::clone(&listeners);
        let pump_gen = gen_counter;
        spawn(async move {
            while let Ok(evt) = event_rx.recv().await {
                if pump_gen.load(Ordering::SeqCst) != run_gen {
                    break;
                }
                match evt {
                    GatewayEvent::Request(req) => {
                        let cbs: Vec<Callback<SyncRequestEnvelope>> = pump_listeners
                            .borrow()
                            .requests
                            .iter()
                            .map(|(_, cb)| cb.clone())
                            .collect();
                        for cb in cbs {
                            cb.post(req.clone());
                        }
                    }
                    GatewayEvent::ClientsChanged(clients) => {
                        let cbs: Vec<Callback<Vec<SyncClientInfo>>> = pump_listeners
                            .borrow()
                            .clients
                            .iter()
                            .map(|(_, cb)| cb.clone())
                            .collect();
                        for cb in cbs {
                            cb.post(clients.clone());
                        }
                    }
                    GatewayEvent::Status(st) => {
                        emit_status_callbacks(&pump_listeners, st);
                    }
                }
            }
        });

        Ok(status)
    }

    /// Stops the Sync Gateway and disconnects all active mobile clients.
    pub fn stop(&mut self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        let mut prev_addr = String::new();
        let mut prev_port = 0u16;
        if let Some(gw) = self.running.take() {
            prev_addr = gw.bind_addr.clone();
            prev_port = gw.port;
            gw.shutdown();
        }
        let listeners = Rc::clone(&self.listeners);
        emit_status_callbacks(
            &listeners,
            SyncServerStatus {
                running: false,
                bind_addr: prev_addr,
                port: prev_port,
                error: None,
            },
        );
        let cbs: Vec<Callback<Vec<SyncClientInfo>>> = listeners
            .borrow()
            .clients
            .iter()
            .map(|(_, cb)| cb.clone())
            .collect();
        for cb in cbs {
            cb.post(Vec::new());
        }
    }

    /// Returns whether the Sync Gateway is currently listening.
    pub fn is_running(&self) -> bool {
        self.running.is_some()
    }

    /// Returns the list of currently connected mobile clients.
    pub fn clients(&self) -> Vec<SyncClientInfo> {
        self.running
            .as_ref()
            .map(|gw| gw.shared.snapshot_clients())
            .unwrap_or_default()
    }

    /// Sends one JSON string payload to a single connected client by `client_id`.
    pub fn send_to_client(&self, client_id: String, payload: String) -> bool {
        let Some(gw) = self.running.as_ref() else {
            return false;
        };
        let Ok(guard) = gw.shared.clients.lock() else {
            return false;
        };
        let Some(client) = guard.get(&client_id) else {
            return false;
        };
        client.tx.send(ClientCmd::SendText(payload)).is_ok()
    }

    /// Broadcasts one JSON string payload to all currently connected clients.
    pub fn broadcast(&self, payload: String) -> u32 {
        let Some(gw) = self.running.as_ref() else {
            return 0;
        };
        let Ok(guard) = gw.shared.clients.lock() else {
            return 0;
        };
        let mut sent = 0u32;
        for client in guard.values() {
            if client.tx.send(ClientCmd::SendText(payload.clone())).is_ok() {
                sent += 1;
            }
        }
        sent
    }

    /// Updates the active pairing token live; optionally disconnects existing clients.
    pub fn update_token(&self, token: String, disconnect_existing: bool) {
        let Some(gw) = self.running.as_ref() else {
            return;
        };
        if let Ok(mut guard) = gw.shared.token.lock() {
            *guard = token;
        }
        if disconnect_existing {
            if let Ok(guard) = gw.shared.clients.lock() {
                for client in guard.values() {
                    let _ = client.tx.send(ClientCmd::Disconnect);
                }
            }
        }
    }

    /// Disconnects a specific mobile client by `client_id`.
    pub fn disconnect_client(&self, client_id: String) -> bool {
        let Some(gw) = self.running.as_ref() else {
            return false;
        };
        let Ok(guard) = gw.shared.clients.lock() else {
            return false;
        };
        let Some(client) = guard.get(&client_id) else {
            return false;
        };
        client.tx.send(ClientCmd::Disconnect).is_ok()
    }

    /// Registers a listener for incoming WebSocket JSON requests from remote clients.
    pub fn on_request(&mut self, #[args(envelope)] callback: Callback<SyncRequestEnvelope>) -> Stop {
        let id = {
            let mut l = self.listeners.borrow_mut();
            l.next_id += 1;
            let id = l.next_id;
            l.requests.push((id, callback));
            id
        };
        let listeners = Rc::clone(&self.listeners);
        Stop::new(move || {
            listeners.borrow_mut().requests.retain(|(k, _)| *k != id);
        })
    }

    /// Registers a listener notified whenever the connected mobile client list changes.
    pub fn on_clients_changed(&mut self, #[args(clients)] callback: Callback<Vec<SyncClientInfo>>) -> Stop {
        let id = {
            let mut l = self.listeners.borrow_mut();
            l.next_id += 1;
            let id = l.next_id;
            l.clients.push((id, callback));
            id
        };
        let listeners = Rc::clone(&self.listeners);
        Stop::new(move || {
            listeners.borrow_mut().clients.retain(|(k, _)| *k != id);
        })
    }

    /// Registers a listener for server lifecycle updates.
    pub fn on_status(&mut self, #[args(status)] callback: Callback<SyncServerStatus>) -> Stop {
        let id = {
            let mut l = self.listeners.borrow_mut();
            l.next_id += 1;
            let id = l.next_id;
            l.statuses.push((id, callback));
            id
        };
        let listeners = Rc::clone(&self.listeners);
        Stop::new(move || {
            listeners.borrow_mut().statuses.retain(|(k, _)| *k != id);
        })
    }
}

fn emit_status_callbacks(listeners: &Rc<RefCell<GatewayListeners>>, status: SyncServerStatus) {
    let cbs: Vec<Callback<SyncServerStatus>> = listeners
        .borrow()
        .statuses
        .iter()
        .map(|(_, cb)| cb.clone())
        .collect();
    for cb in cbs {
        cb.post(status.clone());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_tailscale_status_json() {
        let sample = r#"{
            "BackendState": "Running",
            "TailscaleIPs": ["100.85.199.16", "fd7a:115c:a1e0::1"],
            "Self": {
                "HostName": "Spike-MacBook",
                "DNSName": "spike-macbook.tail1234.ts.net."
            }
        }"#;
        let (running, ip, dns, host) = parse_tailscale_status_json(sample);
        assert!(running);
        assert_eq!(ip.as_deref(), Some("100.85.199.16"));
        assert_eq!(dns.as_deref(), Some("spike-macbook.tail1234.ts.net"));
        assert_eq!(host.as_deref(), Some("Spike-MacBook"));
    }

    #[test]
    fn constant_time_eq_checks_exact_non_empty_match() {
        assert!(constant_time_eq("secret-token-123", "secret-token-123"));
        assert!(!constant_time_eq("secret-token-123", "secret-token-124"));
        assert!(!constant_time_eq("short", "longer-token"));
        assert!(!constant_time_eq("", ""));
    }

    #[test]
    fn computes_rfc6455_websocket_accept() {
        // Official RFC 6455 Section 1.3 test vector
        assert_eq!(
            compute_ws_accept_key("dGhlIHNhbXBsZSBub25jZQ=="),
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        );
    }

    #[test]
    fn config_roundtrip_and_token_generation() {
        let dir = std::env::temp_dir().join(format!("nsp-sync-cfg-{}", now_ms() as u64));
        let path = dir.join("sync.json");
        let init = load_or_init_config_at(&path);
        assert!(!init.enabled);
        assert_eq!(init.port, DEFAULT_SYNC_PORT);
        assert!(init.token.len() >= 24);

        let mut updated = init.clone();
        updated.enabled = true;
        updated.port = 8420;
        updated.bind_mode = "tailscale".to_owned();
        updated.public_url = "https://spike.tail1234.ts.net/".to_owned();
        let saved = save_config_at(&path, updated).expect("save config");
        assert_eq!(saved.public_url, "https://spike.tail1234.ts.net");

        let reloaded = load_or_init_config_at(&path);
        assert_eq!(reloaded, saved);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn http_health_auth_and_websocket_roundtrip() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
        let port = listener.local_addr().unwrap().port();
        listener.set_nonblocking(true).unwrap();

        let (event_tx, event_rx) = async_channel::unbounded::<GatewayEvent>();
        let shared = Arc::new(ServerShared {
            token: Mutex::new("test-token-123456".to_owned()),
            host_name: Mutex::new("UnitHost".to_owned()),
            clients: Mutex::new(HashMap::new()),
            next_client_id: AtomicU64::new(0),
            stopping: AtomicBool::new(false),
            event_tx,
        });

        let accept_shared = Arc::clone(&shared);
        thread::spawn(move || {
            while !accept_shared.stopping.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((s, _)) => {
                        let cs = Arc::clone(&accept_shared);
                        thread::spawn(move || handle_tcp_connection(s, cs));
                    }
                    Err(ref e) if e.kind() == ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
        });

        // 1. Public /api/health returns 200 OK JSON
        {
            let mut s = TcpStream::connect(format!("127.0.0.1:{port}")).unwrap();
            s.write_all(b"GET /api/health HTTP/1.1\r\nHost: localhost\r\n\r\n")
                .unwrap();
            let mut resp = String::new();
            s.read_to_string(&mut resp).unwrap();
            assert!(resp.starts_with("HTTP/1.1 200 OK"));
            assert!(resp.contains(r#""name":"UnitHost""#));
        }

        // 2. Unauthorized /api/info returns 401
        {
            let mut s = TcpStream::connect(format!("127.0.0.1:{port}")).unwrap();
            s.write_all(b"GET /api/info HTTP/1.1\r\nHost: localhost\r\n\r\n")
                .unwrap();
            let mut resp = String::new();
            s.read_to_string(&mut resp).unwrap();
            assert!(resp.starts_with("HTTP/1.1 401 Unauthorized"));
        }

        // 3. Authenticated WebSocket upgrade + sync.hello + server reply
        let mut client_stream = TcpStream::connect(format!("127.0.0.1:{port}")).unwrap();
        let ws_req = "GET /ws HTTP/1.1\r\n\
            Host: 127.0.0.1\r\n\
            Upgrade: websocket\r\n\
            Connection: Upgrade\r\n\
            Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
            Sec-WebSocket-Version: 13\r\n\
            Authorization: Bearer test-token-123456\r\n\r\n";
        client_stream.write_all(ws_req.as_bytes()).unwrap();
        let mut resp_buf = Vec::new();
        let mut b = [0u8; 1];
        while !resp_buf.ends_with(b"\r\n\r\n") {
            client_stream.read_exact(&mut b).unwrap();
            resp_buf.push(b[0]);
        }
        let resp_str = String::from_utf8_lossy(&resp_buf);
        assert!(resp_str.starts_with("HTTP/1.1 101 Switching Protocols"));
        assert!(resp_str.contains("s3pPLMBiTxaQ9kYGzzhZRbK+xOo="));

        let mut ws = WebSocket::from_raw_socket(client_stream, Role::Client, None);

        ws.send(Message::Text(
            r#"{"type":"req","id":"1","method":"sync.hello","params":{"deviceName":"iPhone 17","platform":"ios"}}"#
                .into(),
        ))
        .unwrap();

        // Wait until request arrives on event channel
        let mut got_req = None;
        for _ in 0..40 {
            if let Ok(evt) = event_rx.try_recv() {
                if let GatewayEvent::Request(env) = evt {
                    got_req = Some(env);
                    break;
                }
            }
            thread::sleep(Duration::from_millis(15));
        }
        let env = got_req.expect("received sync.hello request");
        assert!(env.request_json.contains("sync.hello"));

        // Verify device name was recorded on the active client
        let clients = shared.snapshot_clients();
        assert_eq!(clients.len(), 1);
        assert_eq!(clients[0].device_name, "iPhone 17");
        assert_eq!(clients[0].platform, "ios");

        // Reply back to client and confirm WS receives it
        {
            let guard = shared.clients.lock().unwrap();
            guard
                .get(&env.client_id)
                .unwrap()
                .tx
                .send(ClientCmd::SendText(
                    r#"{"type":"res","id":"1","ok":true,"data":{"hello":true}}"#.to_owned(),
                ))
                .unwrap();
        }
        let msg = ws.read().expect("read server response");
        assert_eq!(
            msg.into_text().unwrap().as_str(),
            r#"{"type":"res","id":"1","ok":true,"data":{"hello":true}}"#
        );

        // 4. Send a large 512 KiB payload (exceeds macOS 128 KiB SO_SNDBUF) and verify intact delivery + keepalive
        let large_payload = format!(
            r#"{{"type":"event","event":"snapshot.full","revision":2,"data":"{}"}}"#,
            "x".repeat(512 * 1024)
        );
        {
            let guard = shared.clients.lock().unwrap();
            guard
                .get(&env.client_id)
                .unwrap()
                .tx
                .send(ClientCmd::SendText(large_payload.clone()))
                .unwrap();
        }
        let big_msg = ws.read().expect("read 512 KiB server frame");
        assert_eq!(big_msg.into_text().unwrap().len(), large_payload.len());

        // Follow-up ping confirms the connection remained open after the large write
        ws.send(Message::Text(r#"{"type":"ping"}"#.into())).unwrap();
        let pong = ws.read().expect("read pong after large frame");
        assert!(pong.into_text().unwrap().contains(r#""event":"pong""#));

        let _ = ws.close(None);
        shared.stopping.store(true, Ordering::SeqCst);
    }
}
