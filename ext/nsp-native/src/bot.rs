//! Single Always-On Bot runtime: persistent Timers, serialized Sleep-Run Event Inbox,
//! unified Timeline & Activity logs, and Outbox unread tracking.
//!
//! Layout under `<agent-dir>/nsp/bot/`:
//! - `workspace/`     Dedicated Pi working directory for the single Bot (with starter `AGENTS.md`)
//! - `sessions/`      Isolated Pi `.jsonl` session storage for interactive Bot turns
//! - `timers.json`    Shared timer registry editable by UI and by Pi via `timer_*` tools
//! - `timeline.jsonl` Unified durable Bot timeline (interactive turns + scheduled Run cards)
//! - `runs.jsonl`     Audit log of all Sleep-Run executions (Event Inbox / Activity)
//! - `state.json`     Outbox unread counter and Bot runtime state

use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::Instant;

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

use crate::artifacts::resolve_artifacts_root;
use crate::memory::{atomic_write, ensure_bridge_extension, now_ms, resolve_memory_root, run_dream_in};
use crate::packages::{resolve_agent_dir, strip_ansi};
use crate::sessions::resolve_sessions_root;
use crate::skills::ensure_builtin_skills_in;
use crate::workspace::{enriched_child_path, find_pi_binary, validate_directory_inner};

const BUILTIN_NIGHTLY_DREAM_ID: &str = "builtin-nightly-dream";
const DEFAULT_BOT_AGENTS_MD: &str = "# NSP Always-On Bot\n\n\
You are the user's single persistent cross-project assistant in NSP.\n\
- You share durable memory across all projects via `MEMORY.md` and `memory_*` tools.\n\
- You can schedule one-shot reminders, follow-ups, recurring routines, and memory dreaming via `timer_*` tools.\n\
- Keep responses concise, structured, and action-oriented.\n";

/// Serializes background Sleep-Run executions (Anthropic's single-worker Event Inbox pattern)
/// so overlapping timers never race on `timers.json`, `timeline.jsonl`, or memory files.
static RUN_SERIAL_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn run_lock() -> &'static Mutex<()> {
    RUN_SERIAL_LOCK.get_or_init(|| Mutex::new(()))
}

/// Persisted Timer / Routine specification shared with `nsp-bridge.mjs`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsObject)]
#[serde(rename_all = "camelCase")]
pub struct TimerRecord {
    pub id: String,
    pub name: String,
    /// `"prompt"` (run Pi prompt) or `"dream"` (offline Memory Dreaming consolidation).
    pub kind: String,
    pub prompt: String,
    /// `"once"` | `"interval"` | `"daily"` | `"weekly"`.
    pub schedule_kind: String,
    pub interval_minutes: Option<u32>,
    /// Local wall-clock time `"HH:MM"` for `"daily"` and `"weekly"` schedules.
    pub time_of_day: Option<String>,
    /// Days of week (`0` = Sun .. `6` = Sat) for `"weekly"` schedules.
    #[serde(default)]
    pub days_of_week: Vec<u32>,
    /// Minutes east of UTC (e.g. `+480` for UTC+8) used for local wall-clock scheduling.
    #[serde(default)]
    pub tz_offset_minutes: i32,
    /// Optional target repository directory; `None` runs in Bot's global workspace.
    pub project_path: Option<String>,
    /// `"isolated"` (default: background run → summary card in Timeline) or `"main"`.
    #[serde(default = "default_execution_mode")]
    pub execution_mode: String,
    pub enabled: bool,
    /// `"user"` | `"agent"` | `"builtin"`.
    #[serde(default = "default_created_by")]
    pub created_by: String,
    pub created_ms: f64,
    pub next_run_ms: Option<f64>,
    pub last_run_ms: Option<f64>,
    pub last_status: Option<String>,
    pub last_summary: Option<String>,
    #[serde(default)]
    pub run_count: u32,
}

fn default_execution_mode() -> String {
    "isolated".to_owned()
}

fn default_created_by() -> String {
    "user".to_owned()
}

/// Input payload from TSX when creating or updating a timer.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct TimerInput {
    pub id: Option<String>,
    pub name: String,
    pub kind: String,
    pub prompt: String,
    pub schedule_kind: String,
    pub delay_minutes: Option<u32>,
    pub run_at_ms: Option<f64>,
    pub interval_minutes: Option<u32>,
    pub time_of_day: Option<String>,
    pub days_of_week: Vec<u32>,
    pub tz_offset_minutes: i32,
    pub project_path: Option<String>,
    pub execution_mode: Option<String>,
    pub enabled: bool,
    pub created_by: Option<String>,
}

/// One persisted entry in the Bot's unified continuous timeline.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsObject)]
#[serde(rename_all = "camelCase")]
pub struct TimelineEntry {
    pub id: String,
    /// `"user"` | `"assistant"` | `"scheduled_run"` | `"dream_report"` | `"notice"`.
    pub kind: String,
    pub title: Option<String>,
    pub content: String,
    pub timestamp_ms: f64,
    pub status: Option<String>,
    pub timer_id: Option<String>,
    pub timer_name: Option<String>,
    pub project_path: Option<String>,
    pub duration_ms: Option<u32>,
    pub execution_mode: Option<String>,
}

/// Input payload for appending an entry into `timeline.jsonl`.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct TimelineEntryInput {
    pub kind: String,
    pub title: Option<String>,
    pub content: String,
    pub status: Option<String>,
    pub timer_id: Option<String>,
    pub timer_name: Option<String>,
    pub project_path: Option<String>,
    pub duration_ms: Option<u32>,
    pub execution_mode: Option<String>,
}

/// Audit record of a single background Sleep-Run execution (`runs.jsonl`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsObject)]
#[serde(rename_all = "camelCase")]
pub struct BotRunRecord {
    pub id: String,
    pub timer_id: Option<String>,
    pub timer_name: String,
    /// `"timer"` | `"manual"` | `"dream"`.
    pub trigger: String,
    pub kind: String,
    pub project_path: Option<String>,
    pub status: String,
    pub summary: String,
    pub started_ms: f64,
    pub duration_ms: u32,
}

/// Outcome of executing one Sleep-Run (`run_timer_now` or `poll_due_timers`).
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct BotRunResult {
    pub ok: bool,
    pub timer: Option<TimerRecord>,
    pub run: Option<BotRunRecord>,
    pub timeline_entry: Option<TimelineEntry>,
    pub error: Option<String>,
}

/// Background project session dispatched by the Always-On Bot (`dispatches.json`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsObject)]
#[serde(rename_all = "camelCase")]
pub struct SessionDispatchRecord {
    pub id: String,
    pub session_id: String,
    pub session_path: String,
    pub project_path: String,
    pub project_name: String,
    pub title: String,
    pub prompt: String,
    /// `"running"` | `"completed"` | `"error"`.
    pub status: String,
    #[serde(default)]
    pub pid: Option<u32>,
    pub started_ms: f64,
    #[serde(default)]
    pub finished_ms: Option<f64>,
    #[serde(default)]
    pub duration_ms: Option<u32>,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
}

/// Complete Bot state snapshot returned to TSX.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct BotSnapshot {
    pub bot_root: String,
    pub workspace_path: String,
    pub sessions_dir: String,
    pub unread_count: u32,
    pub armed_timer_count: u32,
    pub next_wake_ms: Option<f64>,
    pub timers: Vec<TimerRecord>,
    pub timeline: Vec<TimelineEntry>,
    pub runs: Vec<BotRunRecord>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BotPersistedState {
    #[serde(default)]
    unread_count: u32,
    #[serde(default)]
    last_active_ms: f64,
}

/// Resolves `<agent-dir>/nsp/bot`.
pub(crate) fn resolve_bot_root() -> PathBuf {
    resolve_agent_dir().join("nsp").join("bot")
}

/// Native Always-On Bot & Timers module exposed to TSX (`import { Bot } from "nsp-native"`).
#[module]
pub struct Bot;

#[module]
impl Bot {
    /// Ensures the Bot workspace & session directories exist and returns the workspace path.
    pub fn workspace_path() -> Result<String, String> {
        let agent_dir = resolve_agent_dir();
        let (ws, _) = ensure_bot_dirs(&agent_dir)?;
        Ok(ws.to_string_lossy().into_owned())
    }

    /// Returns the Bot's isolated Pi session directory path.
    pub fn sessions_dir() -> Result<String, String> {
        let agent_dir = resolve_agent_dir();
        let (_, sessions) = ensure_bot_dirs(&agent_dir)?;
        Ok(sessions.to_string_lossy().into_owned())
    }

    /// Loads timers, timeline entries, activity run logs, and Outbox unread count.
    pub async fn load_state(tz_offset_minutes: i32) -> Result<BotSnapshot, String> {
        let (tx, rx) = async_channel::bounded::<Result<BotSnapshot, String>>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let res = load_state_in(&agent_dir, tz_offset_minutes);
            let _ = tx.send_blocking(res);
        });
        rx.recv()
            .await
            .unwrap_or_else(|_| Err("Bot worker terminated unexpectedly.".to_owned()))
    }

    /// Lists all persisted timers (auto-seeding the disabled built-in nightly dream starter once).
    pub async fn list_timers(tz_offset_minutes: i32) -> Result<Vec<TimerRecord>, String> {
        let (tx, rx) = async_channel::bounded::<Result<Vec<TimerRecord>, String>>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let res = load_or_seed_timers(&agent_dir, tz_offset_minutes);
            let _ = tx.send_blocking(res);
        });
        rx.recv()
            .await
            .unwrap_or_else(|_| Err("Bot worker terminated unexpectedly.".to_owned()))
    }

    /// Creates or updates a timer specification atomically in `timers.json`.
    pub async fn upsert_timer(input: TimerInput) -> Result<TimerRecord, String> {
        let (tx, rx) = async_channel::bounded::<Result<TimerRecord, String>>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let res = upsert_timer_in(&agent_dir, input);
            let _ = tx.send_blocking(res);
        });
        rx.recv()
            .await
            .unwrap_or_else(|_| Err("Bot worker terminated unexpectedly.".to_owned()))
    }

    /// Enables or pauses an existing timer, recalculating its next wake timestamp when enabled.
    pub async fn toggle_timer(
        id: String,
        enabled: bool,
        tz_offset_minutes: i32,
    ) -> Result<TimerRecord, String> {
        let (tx, rx) = async_channel::bounded::<Result<TimerRecord, String>>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let res = toggle_timer_in(&agent_dir, &id, enabled, tz_offset_minutes);
            let _ = tx.send_blocking(res);
        });
        rx.recv()
            .await
            .unwrap_or_else(|_| Err("Bot worker terminated unexpectedly.".to_owned()))
    }

    /// Deletes a timer by ID from `timers.json`.
    pub async fn delete_timer(id: String) -> Result<bool, String> {
        let (tx, rx) = async_channel::bounded::<Result<bool, String>>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let res = delete_timer_in(&agent_dir, &id);
            let _ = tx.send_blocking(res);
        });
        rx.recv()
            .await
            .unwrap_or_else(|_| Err("Bot worker terminated unexpectedly.".to_owned()))
    }

    /// Appends a user/assistant/notice turn into the durable Bot timeline (`timeline.jsonl`).
    pub async fn append_timeline_entry(input: TimelineEntryInput) -> Result<TimelineEntry, String> {
        let (tx, rx) = async_channel::bounded::<Result<TimelineEntry, String>>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let res = append_timeline_entry_in(&agent_dir, input, false);
            let _ = tx.send_blocking(res);
        });
        rx.recv()
            .await
            .unwrap_or_else(|_| Err("Bot worker terminated unexpectedly.".to_owned()))
    }

    /// Resets the Outbox unread counter to zero when the user inspects the Bot view.
    pub async fn mark_read() -> Result<(), String> {
        let (tx, rx) = async_channel::bounded::<Result<(), String>>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let res = mark_read_in(&agent_dir);
            let _ = tx.send_blocking(res);
        });
        rx.recv()
            .await
            .unwrap_or_else(|_| Err("Bot worker terminated unexpectedly.".to_owned()))
    }

    /// Immediately executes one timer through the serialized Sleep-Run engine (`Run now`).
    pub async fn run_timer_now(
        id: String,
        project_paths: Vec<String>,
        tz_offset_minutes: i32,
    ) -> BotRunResult {
        let (tx, rx) = async_channel::bounded::<BotRunResult>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let sessions_root = resolve_sessions_root();
            let res = execute_timer_by_id(
                &agent_dir,
                &sessions_root,
                &id,
                "manual",
                &project_paths,
                tz_offset_minutes,
            );
            let _ = tx.send_blocking(res);
        });
        rx.recv().await.unwrap_or_else(|_| BotRunResult {
            ok: false,
            timer: None,
            run: None,
            timeline_entry: None,
            error: Some("Bot run worker terminated unexpectedly.".to_owned()),
        })
    }

    /// Polls `timers.json` for any enabled due timers (`nextRunMs <= now`) and runs them sequentially.
    pub async fn poll_due_timers(
        project_paths: Vec<String>,
        tz_offset_minutes: i32,
    ) -> Vec<BotRunResult> {
        let (tx, rx) = async_channel::bounded::<Vec<BotRunResult>>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let sessions_root = resolve_sessions_root();
            let res = poll_due_timers_in(&agent_dir, &sessions_root, &project_paths, tz_offset_minutes);
            let _ = tx.send_blocking(res);
        });
        rx.recv().await.unwrap_or_default()
    }
    /// Lists recent background project sessions dispatched by the Bot, reconciling any
    /// stale `"running"` records whose runner process has already exited.
    pub async fn list_dispatches() -> Vec<SessionDispatchRecord> {
        let (tx, rx) = async_channel::bounded::<Vec<SessionDispatchRecord>>(1);
        thread::spawn(move || {
            let agent_dir = resolve_agent_dir();
            let list = load_dispatches_in(&agent_dir);
            let _ = tx.send_blocking(list);
        });
        rx.recv().await.unwrap_or_default()
    }
}

fn dispatches_file_path(agent_dir: &Path) -> PathBuf {
    agent_dir.join("nsp").join("bot").join("dispatches.json")
}

fn is_process_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        Command::new("kill")
            .arg("-0")
            .arg(pid.to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        true
    }
}

pub(crate) fn load_dispatches_in(agent_dir: &Path) -> Vec<SessionDispatchRecord> {
    let path = dispatches_file_path(agent_dir);
    let Ok(raw) = fs::read_to_string(&path) else {
        return Vec::new();
    };
    let Ok(mut records) = serde_json::from_str::<Vec<SessionDispatchRecord>>(&raw) else {
        return Vec::new();
    };

    let now = now_ms();
    let mut dirty = false;
    for rec in &mut records {
        if rec.status == "running" {
            // Give a brand-new dispatch a 2s grace period while the detached runner records its PID.
            let elapsed = (now - rec.started_ms).max(0.0);
            let dead = match rec.pid {
                Some(pid) => !is_process_alive(pid),
                None => elapsed > 5_000.0,
            };
            if dead {
                rec.status = "completed".to_owned();
                rec.finished_ms = Some(now);
                rec.duration_ms = Some(elapsed as u32);
                dirty = true;
            }
        }
    }

    if dirty {
        if let Ok(serialized) = serde_json::to_string_pretty(&records) {
            let _ = atomic_write(&path, &(serialized + "\n"));
        }
    }

    records.sort_by(|a, b| {
        b.started_ms
            .partial_cmp(&a.started_ms)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    records
}

fn ensure_bot_dirs(agent_dir: &Path) -> Result<(PathBuf, PathBuf), String> {
    let bot_root = agent_dir.join("nsp").join("bot");
    let workspace = bot_root.join("workspace");
    let sessions = bot_root.join("sessions");
    fs::create_dir_all(&workspace)
        .map_err(|e| format!("Failed creating Bot workspace directory: {e}"))?;
    fs::create_dir_all(&sessions)
        .map_err(|e| format!("Failed creating Bot sessions directory: {e}"))?;
    let agents_md = workspace.join("AGENTS.md");
    if !agents_md.exists() {
        let _ = atomic_write(&agents_md, DEFAULT_BOT_AGENTS_MD);
    }
    Ok((workspace, sessions))
}

fn timers_file_path(agent_dir: &Path) -> PathBuf {
    agent_dir.join("nsp").join("bot").join("timers.json")
}

fn timeline_file_path(agent_dir: &Path) -> PathBuf {
    agent_dir.join("nsp").join("bot").join("timeline.jsonl")
}

fn runs_file_path(agent_dir: &Path) -> PathBuf {
    agent_dir.join("nsp").join("bot").join("runs.jsonl")
}

fn state_file_path(agent_dir: &Path) -> PathBuf {
    agent_dir.join("nsp").join("bot").join("state.json")
}

fn read_state(agent_dir: &Path) -> BotPersistedState {
    fs::read_to_string(state_file_path(agent_dir))
        .ok()
        .and_then(|s| serde_json::from_str::<BotPersistedState>(&s).ok())
        .unwrap_or_default()
}

fn write_state(agent_dir: &Path, state: &BotPersistedState) -> Result<(), String> {
    let raw = serde_json::to_string_pretty(state)
        .map_err(|e| format!("Failed serializing Bot state: {e}"))?;
    atomic_write(&state_file_path(agent_dir), &(raw + "\n"))
}

fn mark_read_in(agent_dir: &Path) -> Result<(), String> {
    let mut state = read_state(agent_dir);
    if state.unread_count != 0 {
        state.unread_count = 0;
        write_state(agent_dir, &state)?;
    }
    Ok(())
}

fn load_or_seed_timers(agent_dir: &Path, tz_offset_minutes: i32) -> Result<Vec<TimerRecord>, String> {
    let _ = ensure_bot_dirs(agent_dir)?;
    let path = timers_file_path(agent_dir);
    if !path.exists() {
        let seeded = vec![TimerRecord {
            id: BUILTIN_NIGHTLY_DREAM_ID.to_owned(),
            name: "Daily Memory Dreaming".to_owned(),
            kind: "dream".to_owned(),
            prompt: "Consolidate recent project transcripts, resolve contradictions, and tighten MEMORY.md."
                .to_owned(),
            schedule_kind: "daily".to_owned(),
            interval_minutes: None,
            time_of_day: Some("23:30".to_owned()),
            days_of_week: Vec::new(),
            tz_offset_minutes,
            project_path: None,
            execution_mode: "isolated".to_owned(),
            enabled: false,
            created_by: "builtin".to_owned(),
            created_ms: now_ms(),
            next_run_ms: None,
            last_run_ms: None,
            last_status: None,
            last_summary: None,
            run_count: 0,
        }];
        save_timers(agent_dir, &seeded)?;
        return Ok(seeded);
    }

    let raw = fs::read_to_string(&path)
        .map_err(|e| format!("Failed reading `{}`: {e}", path.display()))?;
    if raw.trim().is_empty() {
        return Ok(Vec::new());
    }
    let mut timers = serde_json::from_str::<Vec<TimerRecord>>(&raw)
        .map_err(|e| format!("Invalid JSON in `{}`: {e}", path.display()))?;
    timers.sort_by(|a, b| {
        b.enabled
            .cmp(&a.enabled)
            .then_with(|| {
                a.next_run_ms
                    .unwrap_or(f64::MAX)
                    .partial_cmp(&b.next_run_ms.unwrap_or(f64::MAX))
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .then_with(|| b.created_ms.partial_cmp(&a.created_ms).unwrap_or(std::cmp::Ordering::Equal))
    });
    Ok(timers)
}

fn save_timers(agent_dir: &Path, timers: &[TimerRecord]) -> Result<(), String> {
    let raw = serde_json::to_string_pretty(timers)
        .map_err(|e| format!("Failed serializing timers: {e}"))?;
    atomic_write(&timers_file_path(agent_dir), &(raw + "\n"))
}

fn parse_hh_mm(raw: Option<&str>) -> Result<(u32, u32), String> {
    let text = raw.unwrap_or("09:00").trim();
    let Some((h_str, m_str)) = text.split_once(':') else {
        return Err(format!("Invalid time `{text}`. Expected HH:MM (24-hour format)."));
    };
    let hour: u32 = h_str
        .parse()
        .map_err(|_| format!("Invalid hour in `{text}`."))?;
    let minute: u32 = m_str
        .parse()
        .map_err(|_| format!("Invalid minute in `{text}`."))?;
    if hour > 23 || minute > 59 {
        return Err(format!("Time `{text}` out of range (00:00–23:59)."));
    }
    Ok((hour, minute))
}

/// Computes the next UTC Unix-ms fire timestamp strictly after `reference_ms`.
pub(crate) fn compute_next_run_ms(
    schedule_kind: &str,
    reference_ms: f64,
    delay_minutes: Option<u32>,
    explicit_run_at_ms: Option<f64>,
    interval_minutes: Option<u32>,
    time_of_day: Option<&str>,
    days_of_week: &[u32],
    tz_offset_minutes: i32,
) -> Result<Option<f64>, String> {
    match schedule_kind {
        "once" => {
            if let Some(at) = explicit_run_at_ms {
                if at.is_finite() && at > 0.0 {
                    return Ok(Some(at));
                }
            }
            let mins = delay_minutes.unwrap_or(15).max(1) as f64;
            Ok(Some(reference_ms + mins * 60_000.0))
        }
        "interval" => {
            let mins = interval_minutes.unwrap_or(60).max(1) as f64;
            Ok(Some(reference_ms + mins * 60_000.0))
        }
        "daily" => {
            let (hour, minute) = parse_hh_mm(time_of_day)?;
            let offset_ms = (tz_offset_minutes as i64) * 60_000;
            let local_now = (reference_ms as i64) + offset_ms;
            let day_ms: i64 = 86_400_000;
            let local_day = local_now.div_euclid(day_ms);
            let target_in_day = ((hour as i64) * 60 + (minute as i64)) * 60_000;
            let mut candidate_local = local_day * day_ms + target_in_day;
            if candidate_local <= local_now {
                candidate_local += day_ms;
            }
            Ok(Some((candidate_local - offset_ms) as f64))
        }
        "weekly" => {
            let (hour, minute) = parse_hh_mm(time_of_day)?;
            let valid_days: Vec<u32> = if days_of_week.is_empty() {
                vec![1] // Default Monday if unspecified
            } else {
                days_of_week.iter().copied().filter(|d| *d <= 6).collect()
            };
            if valid_days.is_empty() {
                return Err("Select at least one day of the week (0=Sun..6=Sat).".to_owned());
            }
            let offset_ms = (tz_offset_minutes as i64) * 60_000;
            let local_now = (reference_ms as i64) + offset_ms;
            let day_ms: i64 = 86_400_000;
            let local_day = local_now.div_euclid(day_ms);
            let target_in_day = ((hour as i64) * 60 + (minute as i64)) * 60_000;
            // Unix epoch 1970-01-01 was Thursday (dow = 4).
            for add_days in 0..=7i64 {
                let day_num = local_day + add_days;
                let dow = ((day_num + 4).rem_euclid(7)) as u32;
                if !valid_days.contains(&dow) {
                    continue;
                }
                let candidate_local = day_num * day_ms + target_in_day;
                if candidate_local > local_now {
                    return Ok(Some((candidate_local - offset_ms) as f64));
                }
            }
            Ok(Some((local_day + 7) as f64 * (day_ms as f64)))
        }
        other => Err(format!(
            "Unsupported schedule kind `{other}`. Use once, interval, daily, or weekly."
        )),
    }
}

fn upsert_timer_in(agent_dir: &Path, input: TimerInput) -> Result<TimerRecord, String> {
    let name = input.name.trim().to_owned();
    if name.is_empty() {
        return Err("Schedule name cannot be empty.".to_owned());
    }
    let kind = match input.kind.trim().to_ascii_lowercase().as_str() {
        "dream" => "dream".to_owned(),
        _ => "prompt".to_owned(),
    };
    let prompt = input.prompt.trim().to_owned();
    if kind == "prompt" && prompt.is_empty() {
        return Err("Prompt instruction cannot be empty.".to_owned());
    }
    let schedule_kind = input.schedule_kind.trim().to_ascii_lowercase();
    let execution_mode = match input
        .execution_mode
        .as_deref()
        .map(str::trim)
        .unwrap_or("isolated")
        .to_ascii_lowercase()
        .as_str()
    {
        "main" => "main".to_owned(),
        _ => "isolated".to_owned(),
    };

    let project_path = match input.project_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => Some(validate_directory_inner(raw).map(|d| d.path).unwrap_or_else(|_| raw.to_owned())),
        None => None,
    };

    let now = now_ms();
    let next_run_ms = if input.enabled {
        compute_next_run_ms(
            &schedule_kind,
            now,
            input.delay_minutes,
            input.run_at_ms,
            input.interval_minutes,
            input.time_of_day.as_deref(),
            &input.days_of_week,
            input.tz_offset_minutes,
        )?
    } else {
        None
    };

    let mut timers = load_or_seed_timers(agent_dir, input.tz_offset_minutes)?;
    let existing_idx = input
        .id
        .as_deref()
        .and_then(|id| timers.iter().position(|t| t.id == id));

    let record = if let Some(idx) = existing_idx {
        let prev = &timers[idx];
        let updated = TimerRecord {
            id: prev.id.clone(),
            name,
            kind,
            prompt,
            schedule_kind,
            interval_minutes: input.interval_minutes,
            time_of_day: input.time_of_day,
            days_of_week: input.days_of_week,
            tz_offset_minutes: input.tz_offset_minutes,
            project_path,
            execution_mode,
            enabled: input.enabled,
            created_by: prev.created_by.clone(),
            created_ms: prev.created_ms,
            next_run_ms,
            last_run_ms: prev.last_run_ms,
            last_status: prev.last_status.clone(),
            last_summary: prev.last_summary.clone(),
            run_count: prev.run_count,
        };
        timers[idx] = updated.clone();
        updated
    } else {
        let id = input
            .id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("tmr-{}-{}", now as u64, timers.len() + 1));
        let created = TimerRecord {
            id,
            name,
            kind,
            prompt,
            schedule_kind,
            interval_minutes: input.interval_minutes,
            time_of_day: input.time_of_day,
            days_of_week: input.days_of_week,
            tz_offset_minutes: input.tz_offset_minutes,
            project_path,
            execution_mode,
            enabled: input.enabled,
            created_by: input.created_by.unwrap_or_else(|| "user".to_owned()),
            created_ms: now,
            next_run_ms,
            last_run_ms: None,
            last_status: None,
            last_summary: None,
            run_count: 0,
        };
        timers.push(created.clone());
        created
    };

    save_timers(agent_dir, &timers)?;
    Ok(record)
}

fn toggle_timer_in(
    agent_dir: &Path,
    id: &str,
    enabled: bool,
    tz_offset_minutes: i32,
) -> Result<TimerRecord, String> {
    let mut timers = load_or_seed_timers(agent_dir, tz_offset_minutes)?;
    let Some(timer) = timers.iter_mut().find(|t| t.id == id) else {
        return Err(format!("Timer `{id}` not found."));
    };
    timer.enabled = enabled;
    timer.tz_offset_minutes = tz_offset_minutes;
    timer.next_run_ms = if enabled {
        compute_next_run_ms(
            &timer.schedule_kind,
            now_ms(),
            Some(15),
            None,
            timer.interval_minutes,
            timer.time_of_day.as_deref(),
            &timer.days_of_week,
            tz_offset_minutes,
        )?
    } else {
        None
    };
    let updated = timer.clone();
    save_timers(agent_dir, &timers)?;
    Ok(updated)
}

fn delete_timer_in(agent_dir: &Path, id: &str) -> Result<bool, String> {
    let mut timers = load_or_seed_timers(agent_dir, 0)?;
    let before = timers.len();
    timers.retain(|t| t.id != id);
    if timers.len() == before {
        return Ok(false);
    }
    save_timers(agent_dir, &timers)?;
    Ok(true)
}

fn read_jsonl_tail<T: for<'de> Deserialize<'de>>(path: &Path, max_items: usize) -> Vec<T> {
    let Ok(file) = File::open(path) else {
        return Vec::new();
    };
    let reader = BufReader::new(file);
    let mut all = Vec::new();
    for line in reader.lines().map_while(Result::ok) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(item) = serde_json::from_str::<T>(trimmed) {
            all.push(item);
        }
    }
    if all.len() > max_items {
        all.drain(0..all.len() - max_items);
    }
    all
}

fn append_jsonl<T: Serialize>(path: &Path, item: &T) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed creating `{}`: {e}", parent.display()))?;
    }
    let line = serde_json::to_string(item).map_err(|e| format!("Failed serializing record: {e}"))?;
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|e| format!("Failed opening `{}`: {e}", path.display()))?;
    file.write_all(line.as_bytes())
        .and_then(|_| file.write_all(b"\n"))
        .and_then(|_| file.flush())
        .map_err(|e| format!("Failed appending to `{}`: {e}", path.display()))
}

fn append_timeline_entry_in(
    agent_dir: &Path,
    input: TimelineEntryInput,
    increment_unread: bool,
) -> Result<TimelineEntry, String> {
    let _ = ensure_bot_dirs(agent_dir)?;
    let now = now_ms();
    let entry = TimelineEntry {
        id: format!("tl-{}-{}", now as u64, std::process::id()),
        kind: input.kind,
        title: input.title,
        content: input.content,
        timestamp_ms: now,
        status: input.status,
        timer_id: input.timer_id,
        timer_name: input.timer_name,
        project_path: input.project_path,
        duration_ms: input.duration_ms,
        execution_mode: input.execution_mode,
    };
    append_jsonl(&timeline_file_path(agent_dir), &entry)?;

    let mut state = read_state(agent_dir);
    state.last_active_ms = now;
    if increment_unread {
        state.unread_count = state.unread_count.saturating_add(1);
    }
    let _ = write_state(agent_dir, &state);
    Ok(entry)
}

fn load_state_in(agent_dir: &Path, tz_offset_minutes: i32) -> Result<BotSnapshot, String> {
    let (workspace, sessions) = ensure_bot_dirs(agent_dir)?;
    let timers = load_or_seed_timers(agent_dir, tz_offset_minutes)?;
    let timeline = read_jsonl_tail::<TimelineEntry>(&timeline_file_path(agent_dir), 120);
    let mut runs = read_jsonl_tail::<BotRunRecord>(&runs_file_path(agent_dir), 80);
    runs.reverse(); // Newest activity first
    let state = read_state(agent_dir);

    let armed_timer_count = timers.iter().filter(|t| t.enabled).count() as u32;
    let next_wake_ms = timers
        .iter()
        .filter(|t| t.enabled)
        .filter_map(|t| t.next_run_ms)
        .reduce(f64::min);

    Ok(BotSnapshot {
        bot_root: agent_dir.join("nsp").join("bot").to_string_lossy().into_owned(),
        workspace_path: workspace.to_string_lossy().into_owned(),
        sessions_dir: sessions.to_string_lossy().into_owned(),
        unread_count: state.unread_count,
        armed_timer_count,
        next_wake_ms,
        timers,
        timeline,
        runs,
    })
}

fn poll_due_timers_in(
    agent_dir: &Path,
    sessions_root: &Path,
    project_paths: &[String],
    tz_offset_minutes: i32,
) -> Vec<BotRunResult> {
    let Ok(timers) = load_or_seed_timers(agent_dir, tz_offset_minutes) else {
        return Vec::new();
    };
    let now = now_ms();
    let due_ids: Vec<String> = timers
        .iter()
        .filter(|t| t.enabled && t.next_run_ms.map(|ts| ts <= now).unwrap_or(false))
        .map(|t| t.id.clone())
        .collect();

    let mut results = Vec::with_capacity(due_ids.len());
    for id in due_ids {
        results.push(execute_timer_by_id(
            agent_dir,
            sessions_root,
            &id,
            "timer",
            project_paths,
            tz_offset_minutes,
        ));
    }
    results
}

fn execute_timer_by_id(
    agent_dir: &Path,
    sessions_root: &Path,
    id: &str,
    trigger: &str,
    project_paths: &[String],
    tz_offset_minutes: i32,
) -> BotRunResult {
    let _guard = run_lock().lock().unwrap_or_else(|e| e.into_inner());
    let timers = match load_or_seed_timers(agent_dir, tz_offset_minutes) {
        Ok(list) => list,
        Err(err) => {
            return BotRunResult {
                ok: false,
                timer: None,
                run: None,
                timeline_entry: None,
                error: Some(err),
            };
        }
    };
    let Some(timer) = timers.iter().find(|t| t.id == id).cloned() else {
        return BotRunResult {
            ok: false,
            timer: None,
            run: None,
            timeline_entry: None,
            error: Some(format!("Timer `{id}` not found.")),
        };
    };

    let started_ms = now_ms();
    let started_instant = Instant::now();

    let (ok, output_text, error_opt) = if timer.kind == "dream" {
        let scope = if timer.project_path.is_some() {
            "project"
        } else {
            "global"
        };
        let dream = run_dream_in(
            agent_dir,
            sessions_root,
            scope,
            timer.project_path.as_deref(),
            project_paths,
        );
        let text = dream
            .record
            .as_ref()
            .map(|r| {
                format!(
                    "{}\n\n_{} sessions scanned · {} → {} notes · {} MEMORY.md lines_",
                    r.summary, r.sessions_scanned, r.notes_before, r.notes_after, r.index_lines
                )
            })
            .unwrap_or_else(|| dream.output.clone());
        (dream.ok, text, dream.error)
    } else {
        run_isolated_prompt_timer(agent_dir, &timer, project_paths)
    };

    let duration_ms = started_instant.elapsed().as_millis().min(u32::MAX as u128) as u32;
    let summary_text = if ok {
        let trimmed = output_text.trim();
        if trimmed.is_empty() {
            format!("Completed `{}`.", timer.name)
        } else {
            trimmed.to_owned()
        }
    } else {
        error_opt
            .clone()
            .unwrap_or_else(|| format!("Scheduled run `{}` failed.", timer.name))
    };

    // Update timers.json (advance nextRunMs or auto-disable one-shot timers).
    let mut updated_timer = timer.clone();
    updated_timer.last_run_ms = Some(now_ms());
    updated_timer.last_status = Some(if ok { "ok".to_owned() } else { "error".to_owned() });
    updated_timer.last_summary = Some(first_line_preview(&summary_text, 160));
    updated_timer.run_count = updated_timer.run_count.saturating_add(1);

    if updated_timer.schedule_kind == "once" {
        if trigger == "timer" {
            updated_timer.enabled = false;
            updated_timer.next_run_ms = None;
        }
    } else if updated_timer.enabled {
        updated_timer.next_run_ms = compute_next_run_ms(
            &updated_timer.schedule_kind,
            now_ms(),
            None,
            None,
            updated_timer.interval_minutes,
            updated_timer.time_of_day.as_deref(),
            &updated_timer.days_of_week,
            updated_timer.tz_offset_minutes,
        )
        .ok()
        .flatten();
    }

    // Re-read timers in case the Pi run itself invoked `timer_create` during execution!
    if let Ok(mut latest_timers) = load_or_seed_timers(agent_dir, tz_offset_minutes) {
        if let Some(slot) = latest_timers.iter_mut().find(|t| t.id == updated_timer.id) {
            *slot = updated_timer.clone();
        }
        let _ = save_timers(agent_dir, &latest_timers);
    }

    // Record audit entry in `runs.jsonl`.
    let run_record = BotRunRecord {
        id: format!("run-{}-{}", started_ms as u64, updated_timer.run_count),
        timer_id: Some(updated_timer.id.clone()),
        timer_name: updated_timer.name.clone(),
        trigger: if updated_timer.kind == "dream" && trigger == "manual" {
            "dream".to_owned()
        } else {
            trigger.to_owned()
        },
        kind: updated_timer.kind.clone(),
        project_path: updated_timer.project_path.clone(),
        status: if ok { "ok".to_owned() } else { "error".to_owned() },
        summary: first_line_preview(&summary_text, 240),
        started_ms,
        duration_ms,
    };
    let _ = append_jsonl(&runs_file_path(agent_dir), &run_record);

    // Deliver summary card into the unified Bot Timeline (Outbox).
    let entry_kind = if updated_timer.kind == "dream" {
        "dream_report"
    } else {
        "scheduled_run"
    };
    let timeline_entry = append_timeline_entry_in(
        agent_dir,
        TimelineEntryInput {
            kind: entry_kind.to_owned(),
            title: Some(updated_timer.name.clone()),
            content: summary_text,
            status: Some(if ok { "ok".to_owned() } else { "error".to_owned() }),
            timer_id: Some(updated_timer.id.clone()),
            timer_name: Some(updated_timer.name.clone()),
            project_path: updated_timer.project_path.clone(),
            duration_ms: Some(duration_ms),
            execution_mode: Some(updated_timer.execution_mode.clone()),
        },
        true,
    )
    .ok();

    BotRunResult {
        ok,
        timer: Some(updated_timer),
        run: Some(run_record),
        timeline_entry,
        error: if ok { None } else { error_opt },
    }
}

fn run_isolated_prompt_timer(
    agent_dir: &Path,
    timer: &TimerRecord,
    project_paths: &[String],
) -> (bool, String, Option<String>) {
    let (workspace, _) = match ensure_bot_dirs(agent_dir) {
        Ok(dirs) => dirs,
        Err(err) => return (false, String::new(), Some(err)),
    };
    let bridge_path = match ensure_bridge_extension() {
        Ok(p) => p,
        Err(err) => return (false, String::new(), Some(err)),
    };
    let Some(binary) = find_pi_binary(None) else {
        return (
            false,
            String::new(),
            Some("Could not find the `pi` CLI. Install Pi from https://pi.dev/ or add it to PATH.".to_owned()),
        );
    };

    let target_cwd = timer
        .project_path
        .as_deref()
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .unwrap_or(workspace);

    let known_projects_json = serde_json::to_string(project_paths).unwrap_or_else(|_| "[]".to_owned());
    let envelope = format!(
        "[NSP Always-On Bot Wake-up]\nSchedule: {}\nExecution mode: {}\nTarget workspace: {}\n\nComplete the task below concisely so your reply can be posted directly as a clean report card in the Bot timeline. You may update memory (`memory_write`) or schedule a follow-up (`timer_create`) if useful.\n",
        timer.name,
        timer.execution_mode,
        target_cwd.display()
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
        .arg(&timer.prompt)
        .current_dir(&target_cwd)
        .env("PATH", enriched_child_path())
        .env("NO_COLOR", "1")
        .env("FORCE_COLOR", "0")
        .env("NSP_AGENT_DIR", agent_dir)
        .env("NSP_MEMORY_ROOT", resolve_memory_root())
        .env("NSP_BOT_ROOT", agent_dir.join("nsp").join("bot"))
        .env("NSP_ARTIFACTS_ROOT", resolve_artifacts_root())
        .env("NSP_SESSIONS_ROOT", resolve_sessions_root())
        .env("NSP_BRIDGE_PATH", &bridge_path)
        .env("NSP_PI_BIN", &binary)
        .env("NSP_PROJECT_CWD", &target_cwd)
        .env("NSP_IS_BOT", "1")
        .env("NSP_KNOWN_PROJECTS", known_projects_json)
        .env("NSP_TIMER_ID", &timer.id)
        .env("NSP_TIMER_NAME", &timer.name)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => return (false, String::new(), Some(format!("Failed to launch Pi for timer: {err}"))),
    };

    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(envelope.as_bytes());
        let _ = stdin.flush();
    }

    match child.wait_with_output() {
        Ok(out) => {
            let stdout = strip_ansi(&String::from_utf8_lossy(&out.stdout))
                .trim()
                .to_owned();
            let stderr = strip_ansi(&String::from_utf8_lossy(&out.stderr))
                .trim()
                .to_owned();
            if out.status.success() {
                (true, stdout, None)
            } else {
                let err_msg = if !stderr.is_empty() {
                    stderr
                } else if !stdout.is_empty() {
                    stdout.clone()
                } else {
                    format!(
                        "Scheduled run exited with status {}.",
                        out.status.code().unwrap_or(-1)
                    )
                };
                (false, stdout, Some(err_msg))
            }
        }
        Err(err) => (false, String::new(), Some(format!("Scheduled run failed: {err}"))),
    }
}

fn first_line_preview(text: &str, max_chars: usize) -> String {
    let cleaned = text
        .lines()
        .map(|line| line.trim().trim_start_matches('#').trim_start_matches(['-', '*', '•']).trim())
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join(" · ")
        .replace('`', "");
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut out = String::new();
    for (idx, ch) in collapsed.chars().enumerate() {
        if idx >= max_chars {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_agent(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "nsp-bot-test-{label}-{}-{}",
            std::process::id(),
            now_ms() as u64
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn seeds_builtin_dream_timer_and_roundtrips_timer_crud() {
        let agent = temp_agent("crud");
        let snap = load_state_in(&agent, 480).unwrap();
        assert_eq!(snap.timers.len(), 1);
        assert_eq!(snap.timers[0].id, BUILTIN_NIGHTLY_DREAM_ID);
        assert!(!snap.timers[0].enabled);
        assert_eq!(snap.armed_timer_count, 0);

        // Create an enabled interval timer.
        let created = upsert_timer_in(
            &agent,
            TimerInput {
                id: None,
                name: "Hourly build watch".to_owned(),
                kind: "prompt".to_owned(),
                prompt: "Check CI status".to_owned(),
                schedule_kind: "interval".to_owned(),
                delay_minutes: None,
                run_at_ms: None,
                interval_minutes: Some(60),
                time_of_day: None,
                days_of_week: Vec::new(),
                tz_offset_minutes: 480,
                project_path: None,
                execution_mode: Some("isolated".to_owned()),
                enabled: true,
                created_by: Some("user".to_owned()),
            },
        )
        .unwrap();
        assert!(created.enabled);
        assert!(created.next_run_ms.is_some());

        // Toggle off & back on.
        let paused = toggle_timer_in(&agent, &created.id, false, 480).unwrap();
        assert!(!paused.enabled);
        assert!(paused.next_run_ms.is_none());

        let resumed = toggle_timer_in(&agent, &created.id, true, 480).unwrap();
        assert!(resumed.enabled);
        assert!(resumed.next_run_ms.is_some());

        // Delete removes cleanly.
        assert!(delete_timer_in(&agent, &created.id).unwrap());
        assert!(!delete_timer_in(&agent, &created.id).unwrap());

        let _ = fs::remove_dir_all(&agent);
    }

    #[test]
    fn computes_daily_and_weekly_next_run_with_timezone_offset() {
        // 2026-12-18 01:00:00 UTC == 2026-12-18 09:00:00 UTC+8 (Friday, dow=5).
        // Unix seconds for 2026-12-18T01:00:00Z = 1797555600
        let ref_ms = 1_797_555_600_000.0;

        // 10:00 local is 1 hour later on the same day.
        let daily_same_day = compute_next_run_ms(
            "daily",
            ref_ms,
            None,
            None,
            None,
            Some("10:00"),
            &[],
            480,
        )
        .unwrap()
        .unwrap();
        assert_eq!((daily_same_day - ref_ms) as i64, 3_600_000);

        // 08:30 local already passed today -> schedules tomorrow (+23.5 hours).
        let daily_tomorrow = compute_next_run_ms(
            "daily",
            ref_ms,
            None,
            None,
            None,
            Some("08:30"),
            &[],
            480,
        )
        .unwrap()
        .unwrap();
        assert_eq!((daily_tomorrow - ref_ms) as i64, 84_600_000);

        // Weekly on Monday (1) at 09:00 local -> 3 days after Friday 09:00 (+72 hours).
        let weekly_monday = compute_next_run_ms(
            "weekly",
            ref_ms,
            None,
            None,
            None,
            Some("09:00"),
            &[1],
            480,
        )
        .unwrap()
        .unwrap();
        assert_eq!((weekly_monday - ref_ms) as i64, 3 * 86_400_000);
    }

    #[test]
    fn appends_timeline_and_tracks_unread_outbox() {
        let agent = temp_agent("timeline");
        let e1 = append_timeline_entry_in(
            &agent,
            TimelineEntryInput {
                kind: "scheduled_run".to_owned(),
                title: Some("Morning check".to_owned()),
                content: "All checks green.".to_owned(),
                status: Some("ok".to_owned()),
                timer_id: Some("tmr-1".to_owned()),
                timer_name: Some("Morning check".to_owned()),
                project_path: None,
                duration_ms: Some(420),
                execution_mode: Some("isolated".to_owned()),
            },
            true,
        )
        .unwrap();
        assert_eq!(e1.kind, "scheduled_run");

        let snap1 = load_state_in(&agent, 480).unwrap();
        assert_eq!(snap1.unread_count, 1);
        assert_eq!(snap1.timeline.len(), 1);

        mark_read_in(&agent).unwrap();
        let snap2 = load_state_in(&agent, 480).unwrap();
        assert_eq!(snap2.unread_count, 0);

        let _ = fs::remove_dir_all(&agent);
    }

    #[test]
    fn loads_dispatches_and_reconciles_dead_running_pids() {
        let agent = temp_agent("dispatches");
        let _ = ensure_bot_dirs(&agent).unwrap();
        let path = dispatches_file_path(&agent);
        let records = vec![
            SessionDispatchRecord {
                id: "dsp-dead".to_owned(),
                session_id: "sess-1".to_owned(),
                session_path: "/tmp/s1.jsonl".to_owned(),
                project_path: "/tmp/proj".to_owned(),
                project_name: "proj".to_owned(),
                title: "Stale job".to_owned(),
                prompt: "Check build".to_owned(),
                status: "running".to_owned(),
                pid: Some(999_999),
                started_ms: now_ms() - 10_000.0,
                finished_ms: None,
                duration_ms: None,
                summary: None,
                error: None,
            },
            SessionDispatchRecord {
                id: "dsp-alive".to_owned(),
                session_id: "sess-2".to_owned(),
                session_path: "/tmp/s2.jsonl".to_owned(),
                project_path: "/tmp/proj".to_owned(),
                project_name: "proj".to_owned(),
                title: "Live job".to_owned(),
                prompt: "Run tests".to_owned(),
                status: "running".to_owned(),
                pid: Some(std::process::id()),
                started_ms: now_ms(),
                finished_ms: None,
                duration_ms: None,
                summary: None,
                error: None,
            },
        ];
        atomic_write(&path, &(serde_json::to_string_pretty(&records).unwrap() + "\n")).unwrap();

        let loaded = load_dispatches_in(&agent);
        assert_eq!(loaded.len(), 2);
        let alive = loaded.iter().find(|r| r.id == "dsp-alive").unwrap();
        let dead = loaded.iter().find(|r| r.id == "dsp-dead").unwrap();
        assert_eq!(alive.status, "running");
        assert_eq!(dead.status, "completed");
        assert!(dead.finished_ms.is_some());

        let _ = fs::remove_dir_all(&agent);
    }
}
