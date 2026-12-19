#!/usr/bin/env node
/**
 * NSP Background Project Session Dispatch Runner
 *
 * Spawned detached by `project_session_dispatch` inside `nsp-bridge.mjs` so that a
 * dispatched project session keeps executing cleanly to completion even if the Always-On
 * Bot goes to sleep or switches turns. Runs `pi --print --session <sessionPath>` in the
 * target project directory (with `NSP_IS_BOT` unset) and atomically updates `dispatches.json`
 * when finished.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";

const MAX_STDOUT_BYTES = 64 * 1024;
const MAX_STDERR_BYTES = 16 * 1024;

function stripAnsi(text) {
  return String(text || "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
}

function appendBounded(current, chunk, maxBytes) {
  const next = current + chunk;
  if (Buffer.byteLength(next, "utf8") <= maxBytes) return next;
  return next.slice(-maxBytes);
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, filePath);
}

function updateDispatchRecord(dispatchesPath, dispatchId, patch) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      let list = [];
      if (fs.existsSync(dispatchesPath)) {
        const parsed = JSON.parse(fs.readFileSync(dispatchesPath, "utf8"));
        if (Array.isArray(parsed)) list = parsed;
      }
      const idx = list.findIndex((item) => item && item.id === dispatchId);
      if (idx === -1) return null;
      list[idx] = { ...list[idx], ...patch };
      atomicWriteJson(dispatchesPath, list.slice(0, 60));
      return list[idx];
    } catch {
      // Retry on transient concurrent rename
    }
  }
  return null;
}

function readLastAssistantSnippet(sessionPath) {
  try {
    const raw = fs.readFileSync(sessionPath, "utf8");
    const lines = raw.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      const obj = JSON.parse(line);
      if (obj?.type === "message" && obj?.message?.role === "assistant") {
        const content = obj.message.content;
        let text = "";
        if (typeof content === "string") {
          text = content;
        } else if (Array.isArray(content)) {
          text = content
            .filter((b) => b && b.type === "text" && typeof b.text === "string")
            .map((b) => b.text)
            .join("\n");
        }
        const trimmed = text.trim();
        if (trimmed) return trimmed.slice(0, 800);
      }
    }
  } catch {
    // ignore
  }
  return "";
}

async function main() {
  const dispatchesPath = process.argv[2];
  const dispatchId = process.argv[3];
  if (!dispatchesPath || !dispatchId) {
    process.exit(2);
  }

  let job = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(dispatchesPath, "utf8"));
    if (Array.isArray(parsed)) {
      job = parsed.find((item) => item && item.id === dispatchId) || null;
    }
  } catch {
    process.exit(1);
  }
  if (!job || !job.projectPath || !job.sessionPath || !job.prompt) {
    process.exit(1);
  }

  const startedMs = typeof job.startedMs === "number" ? job.startedMs : Date.now();
  const piBin = (process.env.NSP_PI_BIN || process.env.PI_BIN || "pi").trim();
  const bridgePath = (process.env.NSP_BRIDGE_PATH || "").trim();
  const skillsRoot = (process.env.NSP_SKILLS_ROOT || "").trim();

  const args = ["--print", "--session", job.sessionPath];
  if (bridgePath && fs.existsSync(bridgePath)) {
    args.push("-e", bridgePath);
  }
  if (skillsRoot && fs.existsSync(skillsRoot)) {
    args.push("--skill", skillsRoot);
  }
  args.push("--", job.prompt);

  const childEnv = { ...process.env };
  delete childEnv.NSP_IS_BOT;
  delete childEnv.NSP_TIMER_ID;
  delete childEnv.NSP_TIMER_NAME;
  delete childEnv.NSP_DREAM_SCOPE;
  childEnv.NSP_PROJECT_CWD = job.projectPath;
  childEnv.NSP_DISPATCH_ID = dispatchId;
  childEnv.NO_COLOR = "1";
  childEnv.FORCE_COLOR = "0";

  let stdout = "";
  let stderr = "";
  let finalized = false;

  const finalize = (code, spawnError) => {
    if (finalized) return;
    finalized = true;
    const finishedMs = Date.now();
    const durationMs = Math.max(0, finishedMs - startedMs);
    const cleanOut = stripAnsi(stdout).trim();
    const cleanErr = stripAnsi(stderr).trim();
    const ok = !spawnError && code === 0;
    const summaryText =
      (cleanOut || readLastAssistantSnippet(job.sessionPath) || "").slice(0, 800) || null;
    const errorText = ok
      ? null
      : (spawnError ? String(spawnError) : cleanErr || `Pi exited with status ${code ?? "unknown"}`).slice(0, 600);

    updateDispatchRecord(dispatchesPath, dispatchId, {
      status: ok ? "completed" : "error",
      finishedMs,
      durationMs,
      summary: summaryText,
      error: errorText,
    });
  };

  let child;
  try {
    child = spawn(piBin, args, {
      cwd: job.projectPath,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    finalize(1, err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  updateDispatchRecord(dispatchesPath, dispatchId, {
    pid: process.pid,
    childPid: child.pid ?? null,
  });

  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk) => {
    stdout = appendBounded(stdout, chunk, MAX_STDOUT_BYTES);
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk) => {
    stderr = appendBounded(stderr, chunk, MAX_STDERR_BYTES);
  });

  child.on("error", (err) => {
    finalize(1, err instanceof Error ? err.message : String(err));
    process.exit(1);
  });

  child.on("close", (code) => {
    finalize(code ?? 1, null);
    process.exit(code === 0 ? 0 : 1);
  });
}

void main();
