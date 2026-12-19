//! Long-lived `pi --mode rpc` subprocess client bridged to TSX via NSH callbacks.

use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::rc::Rc;
use std::cell::RefCell;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use nsh_core::prelude::*;

use crate::artifacts::resolve_artifacts_root;
use crate::bot::resolve_bot_root;
use crate::memory::{ensure_bridge_extension, resolve_memory_root};
use crate::packages::resolve_agent_dir;
use crate::protocol::{build_command_json, normalize_jsonl_line, sanitize_raw_jsonl};
use crate::sessions::resolve_sessions_root;
use crate::skills::ensure_builtin_skills;
use crate::workspace::{DirectoryInfo, enriched_child_path, find_pi_binary, validate_directory_inner};

/// Lifecycle state notification emitted by [`PiClient`].
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct PiProcessStatus {
    /// One of `"starting"`, `"running"`, `"exited"`, `"error"`, `"stderr"`.
    pub kind: String,
    /// Human-readable message or diagnostic line.
    pub message: String,
    /// Exit status code when `kind` is `"exited"`.
    pub exit_code: Option<i32>,
}

enum StreamItem {
    Record(String),
    Stderr(String),
    Exited { code: Option<i32>, stderr_tail: String },
}

struct RunningProcess {
    stdin: Arc<Mutex<Option<ChildStdin>>>,
    child: Arc<Mutex<Option<Child>>>,
    stopping: Arc<AtomicBool>,
}

impl RunningProcess {
    fn shutdown(self) {
        self.stopping.store(true, Ordering::SeqCst);
        // Close stdin first to request Pi's orderly RPC shutdown.
        if let Ok(mut guard) = self.stdin.lock() {
            let _ = guard.take();
        }
        let child_arc = self.child;
        thread::spawn(move || {
            let mut guard = match child_arc.lock() {
                Ok(g) => g,
                Err(_) => return,
            };
            let Some(mut child) = guard.take() else {
                return;
            };
            // Wait up to 1.5s for orderly exit, then force terminate.
            for _ in 0..30 {
                match child.try_wait() {
                    Ok(Some(_)) => return,
                    Ok(None) => thread::sleep(Duration::from_millis(50)),
                    Err(_) => break,
                }
            }
            let _ = child.kill();
            let _ = child.wait();
        });
    }
}

type ListenerEntry<T> = (u64, Callback<T>);

#[derive(Default)]
struct Listeners {
    next_id: u64,
    records: Vec<ListenerEntry<String>>,
    statuses: Vec<ListenerEntry<PiProcessStatus>>,
}

/// Manages one `pi --mode rpc` subprocess, streaming JSONL records back to TSX.
#[class]
pub struct PiClient {
    process: Option<RunningProcess>,
    cwd: Option<String>,
    generation: Arc<AtomicU64>,
    listeners: Rc<RefCell<Listeners>>,
}

impl Drop for PiClient {
    fn drop(&mut self) {
        if let Some(proc) = self.process.take() {
            proc.shutdown();
        }
    }
}

#[class]
impl PiClient {
    /// Creates an idle Pi RPC client. Call `start(cwd)` to launch a session process.
    pub fn new() -> Self {
        Self {
            process: None,
            cwd: None,
            generation: Arc::new(AtomicU64::new(0)),
            listeners: Rc::new(RefCell::new(Listeners::default())),
        }
    }

    /// Starts (or restarts) a `pi --mode rpc` process rooted at `cwd`.
    pub async fn start(
        this: Instance<Self>,
        cwd: String,
        binary_override: Option<String>,
    ) -> Result<DirectoryInfo, String> {
        Self::start_inner(this, cwd, None, false, None, binary_override).await
    }

    /// Starts (or restarts) a dedicated Always-On Bot `pi --mode rpc` process with an isolated
    /// `--session-dir`, `NSP_IS_BOT=1`, and the user's known projects list.
    pub async fn start_bot(
        this: Instance<Self>,
        cwd: String,
        session_dir: String,
        known_projects: Vec<String>,
        binary_override: Option<String>,
    ) -> Result<DirectoryInfo, String> {
        Self::start_inner(
            this,
            cwd,
            Some(session_dir),
            true,
            Some(known_projects),
            binary_override,
        )
        .await
    }

    async fn start_inner(
        this: Instance<Self>,
        cwd: String,
        session_dir: Option<String>,
        is_bot: bool,
        known_projects: Option<Vec<String>>,
        binary_override: Option<String>,
    ) -> Result<DirectoryInfo, String> {
        let dir_info = validate_directory_inner(&cwd)?;
        let binary = find_pi_binary(binary_override.as_deref()).ok_or_else(|| {
            "Could not find the `pi` CLI. Install Pi from https://pi.dev/ or add it to PATH."
                .to_owned()
        })?;

        // Tear down any previous process cleanly before launching the new one.
        let (generation_num, listeners, gen_counter) = this.with_mut(|client| {
            if let Some(prev) = client.process.take() {
                prev.shutdown();
            }
            let next_gen = client.generation.fetch_add(1, Ordering::SeqCst) + 1;
            client.cwd = Some(dir_info.path.clone());
            (next_gen, Rc::clone(&client.listeners), Arc::clone(&client.generation))
        });

        emit_status(
            &listeners,
            PiProcessStatus {
                kind: "starting".to_owned(),
                message: format!("Starting pi in {}", dir_info.name),
                exit_code: None,
            },
        );

        let mut cmd = Command::new(&binary);
        cmd.arg("--mode").arg("rpc");

        if let Some(sdir) = session_dir.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            cmd.arg("--session-dir").arg(sdir);
        }

        // Automatically attach NSP's built-in bridge extension (MEMORY.md injection, memory_* /
        // timer_* / artifact_* / session_* / project_session_* tools, and MCP live hot-sync)
        // and bundled built-in skills so every project session and the Always-On Bot inherit
        // NSP's native capabilities out of the box.
        if let Ok(bridge_path) = ensure_bridge_extension() {
            cmd.arg("-e").arg(&bridge_path);
            cmd.env("NSP_BRIDGE_PATH", &bridge_path);
        }
        if let Ok(skills_root) = ensure_builtin_skills() {
            cmd.arg("--skill").arg(&skills_root);
            cmd.env("NSP_SKILLS_ROOT", &skills_root);
        }

        cmd.current_dir(&dir_info.path)
            .env("PATH", enriched_child_path())
            .env("NSP_AGENT_DIR", resolve_agent_dir())
            .env("NSP_MEMORY_ROOT", resolve_memory_root())
            .env("NSP_BOT_ROOT", resolve_bot_root())
            .env("NSP_ARTIFACTS_ROOT", resolve_artifacts_root())
            .env("NSP_SESSIONS_ROOT", resolve_sessions_root())
            .env("NSP_PI_BIN", &binary)
            .env("NSP_PROJECT_CWD", &dir_info.path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        if is_bot {
            cmd.env("NSP_IS_BOT", "1");
        }
        if let Some(projects) = known_projects {
            if let Ok(json) = serde_json::to_string(&projects) {
                cmd.env("NSP_KNOWN_PROJECTS", json);
            }
        }

        let mut child = cmd.spawn().map_err(|err| {
            let msg = format!("Failed to spawn `{}`: {err}", binary.display());
            emit_status(
                &listeners,
                PiProcessStatus {
                    kind: "error".to_owned(),
                    message: msg.clone(),
                    exit_code: None,
                },
            );
            msg
        })?;

        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "Failed to capture pi stdin pipe.".to_owned())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Failed to capture pi stdout pipe.".to_owned())?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| "Failed to capture pi stderr pipe.".to_owned())?;

        let child_arc = Arc::new(Mutex::new(Some(child)));
        let stdin_arc = Arc::new(Mutex::new(Some(stdin)));
        let stopping = Arc::new(AtomicBool::new(false));
        let stderr_buf: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));

        let (tx, rx) = async_channel::unbounded::<StreamItem>();

        // Stderr reader thread (diagnostics only — never parsed as RPC protocol).
        {
            let tx_err = tx.clone();
            let buf_err = Arc::clone(&stderr_buf);
            thread::spawn(move || {
                let mut reader = BufReader::new(stderr);
                let mut raw = Vec::new();
                loop {
                    raw.clear();
                    match reader.read_until(b'\n', &mut raw) {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {
                            if let Some(line) = normalize_jsonl_line(&raw) {
                                if let Ok(mut lines) = buf_err.lock() {
                                    lines.push(line.clone());
                                    if lines.len() > 20 {
                                        let drain = lines.len() - 20;
                                        lines.drain(0..drain);
                                    }
                                }
                                let _ = tx_err.send_blocking(StreamItem::Stderr(line));
                            }
                        }
                    }
                }
            });
        }

        // Stdout reader thread — strict LF framing per Pi RPC protocol spec.
        {
            let tx_out = tx.clone();
            let child_wait = Arc::clone(&child_arc);
            let buf_tail = Arc::clone(&stderr_buf);
            let stopping_out = Arc::clone(&stopping);
            thread::spawn(move || {
                let mut reader = BufReader::new(stdout);
                let mut raw = Vec::new();
                loop {
                    raw.clear();
                    match reader.read_until(b'\n', &mut raw) {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {
                            if let Some(line) = normalize_jsonl_line(&raw) {
                                if tx_out.send_blocking(StreamItem::Record(line)).is_err() {
                                    break;
                                }
                            }
                        }
                    }
                }

                let code = child_wait
                    .lock()
                    .ok()
                    .and_then(|mut g| g.as_mut().and_then(|c| c.wait().ok()))
                    .and_then(|s| s.code());

                if !stopping_out.load(Ordering::SeqCst) {
                    let tail = buf_tail
                        .lock()
                        .map(|lines| lines.join("\n"))
                        .unwrap_or_default();
                    let _ = tx_out.send_blocking(StreamItem::Exited {
                        code,
                        stderr_tail: tail,
                    });
                }
            });
        }

        this.with_mut(|client| {
            client.process = Some(RunningProcess {
                stdin: stdin_arc,
                child: child_arc,
                stopping,
            });
        });

        emit_status(
            &listeners,
            PiProcessStatus {
                kind: "running".to_owned(),
                message: format!("Connected to pi in {}", dir_info.name),
                exit_code: None,
            },
        );

        // Engine-thread async pump: wakes only when records arrive and posts to TSX callbacks.
        let pump_listeners = Rc::clone(&listeners);
        let pump_gen = gen_counter;
        spawn(async move {
            while let Ok(item) = rx.recv().await {
                if pump_gen.load(Ordering::SeqCst) != generation_num {
                    break;
                }
                match item {
                    StreamItem::Record(json) => {
                        let cbs: Vec<Callback<String>> = {
                            let guard = pump_listeners.borrow();
                            guard.records.iter().map(|(_, cb)| cb.clone()).collect()
                        };
                        for cb in cbs {
                            cb.post(json.clone());
                        }
                    }
                    StreamItem::Stderr(line) => {
                        emit_status(
                            &pump_listeners,
                            PiProcessStatus {
                                kind: "stderr".to_owned(),
                                message: line,
                                exit_code: None,
                            },
                        );
                    }
                    StreamItem::Exited { code, stderr_tail } => {
                        let detail = if stderr_tail.is_empty() {
                            match code {
                                Some(c) => format!("Pi process exited with code {c}."),
                                None => "Pi process exited unexpectedly.".to_owned(),
                            }
                        } else {
                            stderr_tail
                        };
                        emit_status(
                            &pump_listeners,
                            PiProcessStatus {
                                kind: "exited".to_owned(),
                                message: detail,
                                exit_code: code,
                            },
                        );
                        break;
                    }
                }
            }
        });

        Ok(dir_info)
    }

    /// Sends a structured Pi RPC command (`id`, `type`, plus optional JSON object fields).
    pub fn send_command(
        &mut self,
        id: String,
        cmd_type: String,
        payload_json: Option<String>,
    ) -> Result<(), String> {
        let encoded = build_command_json(&id, &cmd_type, payload_json.as_deref())?;
        self.write_line(&encoded)
    }

    /// Sends a raw JSON command object line to Pi's stdin.
    pub fn send_raw(&mut self, json_line: String) -> Result<(), String> {
        let encoded = sanitize_raw_jsonl(&json_line)?;
        self.write_line(&encoded)
    }

    /// Subscribes to raw JSONL records emitted on Pi's stdout.
    /// Returns a stop handle that automatically unsubscribes on cleanup.
    pub fn on_record(&mut self, #[args(json)] listener: Callback<String>) -> Stop {
        let id = {
            let mut guard = self.listeners.borrow_mut();
            guard.next_id += 1;
            let id = guard.next_id;
            guard.records.push((id, listener));
            id
        };
        let listeners = Rc::clone(&self.listeners);
        Stop::new(move || {
            listeners.borrow_mut().records.retain(|(entry_id, _)| *entry_id != id);
        })
    }

    /// Subscribes to Pi process lifecycle and stderr diagnostic events.
    pub fn on_status(&mut self, #[args(status)] listener: Callback<PiProcessStatus>) -> Stop {
        let id = {
            let mut guard = self.listeners.borrow_mut();
            guard.next_id += 1;
            let id = guard.next_id;
            guard.statuses.push((id, listener));
            id
        };
        let listeners = Rc::clone(&self.listeners);
        Stop::new(move || {
            listeners.borrow_mut().statuses.retain(|(entry_id, _)| *entry_id != id);
        })
    }

    /// Stops the active Pi subprocess gracefully by closing its stdin pipe.
    pub fn stop(&mut self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        if let Some(proc) = self.process.take() {
            proc.shutdown();
        }
    }

    /// Whether a Pi subprocess is currently attached.
    #[getter]
    pub fn running(&self) -> bool {
        self.process
            .as_ref()
            .and_then(|p| p.stdin.lock().ok().map(|g| g.is_some()))
            .unwrap_or(false)
    }

    /// The working directory of the active session, if started.
    #[getter]
    pub fn cwd(&self) -> Option<String> {
        self.cwd.clone()
    }
}

impl PiClient {
    fn write_line(&mut self, encoded: &str) -> Result<(), String> {
        let Some(proc) = self.process.as_ref() else {
            return Err("Pi session is not running.".to_owned());
        };
        let mut guard = proc
            .stdin
            .lock()
            .map_err(|_| "Pi stdin lock poisoned.".to_owned())?;
        let Some(stdin) = guard.as_mut() else {
            return Err("Pi stdin is closed.".to_owned());
        };
        stdin
            .write_all(encoded.as_bytes())
            .and_then(|_| stdin.write_all(b"\n"))
            .and_then(|_| stdin.flush())
            .map_err(|err| format!("Failed writing to pi stdin: {err}"))
    }
}

fn emit_status(listeners: &Rc<RefCell<Listeners>>, status: PiProcessStatus) {
    let cbs: Vec<Callback<PiProcessStatus>> = {
        let guard = listeners.borrow();
        guard.statuses.iter().map(|(_, cb)| cb.clone()).collect()
    };
    for cb in cbs {
        cb.post(status.clone());
    }
}
