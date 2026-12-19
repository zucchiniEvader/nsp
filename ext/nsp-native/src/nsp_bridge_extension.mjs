/**
 * NSP Built-in Pi Bridge Extension
 *
 * Automatically attached by NSP (`pi --mode rpc -e <path>`) across all project sessions
 * and background runs. Provides:
 *   1. Cache-friendly `before_agent_start` injection of Global + Project `MEMORY.md`
 *      indexes (capped at 200 lines / 25 KB per Anthropic's agent memory architecture).
 *   2. Native Pi tools (`memory_read`, `memory_write`, `memory_delete`, `memory_search`)
 *      backed by plain Markdown files under `<agent-dir>/nsp/memory/`.
 *
 * Designed as the single extension bridge where Phase 2 capabilities (e.g. `timer_*` tools)
 * register alongside memory tools.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { Type } from "@earendil-works/pi-ai";

const MAX_INDEX_LINES = 200;
const MAX_INDEX_BYTES = 25 * 1024;
const VALID_CATEGORIES = new Set(["user", "feedback", "project", "reference", "general"]);
const MCP_OVERRIDE_KEYS = new Set(["enabled", "exposure", "toolExposure"]);
const MCP_WATCH_DEBOUNCE_MS = 150;

function expandTilde(p) {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

function resolveAgentDir() {
  const envDir = (process.env.NSP_AGENT_DIR || process.env.PI_CODING_AGENT_DIR || "").trim();
  if (envDir) return expandTilde(envDir);
  return path.join(os.homedir(), ".pi", "agent");
}

function resolveMemoryRoot() {
  const envRoot = (process.env.NSP_MEMORY_ROOT || "").trim();
  if (envRoot) return expandTilde(envRoot);
  return path.join(resolveAgentDir(), "nsp", "memory");
}

function resolveBotRoot() {
  const envRoot = (process.env.NSP_BOT_ROOT || "").trim();
  if (envRoot) return expandTilde(envRoot);
  return path.join(resolveAgentDir(), "nsp", "bot");
}

function resolveArtifactsRoot() {
  const envRoot = (process.env.NSP_ARTIFACTS_ROOT || "").trim();
  if (envRoot) return expandTilde(envRoot);
  return path.join(resolveAgentDir(), "nsp", "artifacts");
}

function resolveArtifactsIndexPath() {
  return path.join(resolveArtifactsRoot(), "index.json");
}

function readArtifactsIndex() {
  const filePath = resolveArtifactsIndexPath();
  if (!fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeArtifactsIndex(items) {
  atomicWriteText(resolveArtifactsIndexPath(), JSON.stringify(items, null, 2) + "\n");
}

function sanitizeArtifactId(raw) {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[\s._/\\]+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : "";
}

function sessionShortTag(sessionId) {
  let hash = 0x811c9dc5;
  const bytes = Buffer.from(String(sessionId || ""), "utf8");
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function scopedArtifactId(baseSlug, sessionId) {
  const sid = typeof sessionId === "string" ? sessionId.trim() : "";
  if (!sid) return `${baseSlug}-${Date.now()}`;
  const prefix = baseSlug.slice(0, 55).replace(/-+$/, "");
  const tag = sessionShortTag(sid);
  return prefix ? `${prefix}-${tag}` : `artifact-${tag}`;
}

function resolveSessionId(ctx) {
  try {
    const fromMgr = ctx?.sessionManager?.getSessionId?.();
    if (typeof fromMgr === "string" && fromMgr.trim()) return fromMgr.trim();
  } catch {
    // ignore
  }
  const fromEnv = (process.env.PI_SESSION_ID || "").trim();
  return fromEnv || null;
}

function inferArtifactKind(explicitKind, filename) {
  const k = String(explicitKind || "").trim().toLowerCase();
  if (k === "html" || k === "htm") return "html";
  if (k === "pdf") return "pdf";
  if (k === "svg") return "svg";
  if (k === "markdown" || k === "md") return "markdown";
  if (k === "image" || k === "png" || k === "jpg" || k === "jpeg" || k === "webp" || k === "gif") {
    return "image";
  }
  if (k === "code" || k === "text" || k === "json" || k === "csv" || k === "txt") return "code";

  const ext = path.extname(String(filename || "")).replace(/^\./, "").toLowerCase();
  if (ext === "html" || ext === "htm") return "html";
  if (ext === "pdf") return "pdf";
  if (ext === "svg") return "svg";
  if (ext === "md" || ext === "markdown") return "markdown";
  if (ext === "png" || ext === "jpg" || ext === "jpeg" || ext === "webp" || ext === "gif" || ext === "avif") {
    return "image";
  }
  return "code";
}

function defaultArtifactExtension(kind) {
  switch (kind) {
    case "html":
      return "html";
    case "pdf":
      return "pdf";
    case "svg":
      return "svg";
    case "markdown":
      return "md";
    case "image":
      return "png";
    default:
      return "txt";
  }
}

function sanitizeArtifactFilename(raw, fallbackExt) {
  const base = path.basename(String(raw || "").trim());
  const cleaned = base.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 96);
  if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.startsWith(".")) {
    return `artifact.${fallbackExt}`;
  }
  return cleaned;
}

function mimeTypeForArtifact(kind, filename) {
  const ext = path.extname(String(filename || "")).replace(/^\./, "").toLowerCase();
  switch (ext) {
    case "html":
    case "htm":
      return "text/html; charset=utf-8";
    case "pdf":
      return "application/pdf";
    case "svg":
      return "image/svg+xml";
    case "md":
    case "markdown":
      return "text/markdown; charset=utf-8";
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "webp":
      return "image/webp";
    case "gif":
      return "image/gif";
    case "json":
      return "application/json; charset=utf-8";
    case "csv":
      return "text/csv; charset=utf-8";
    default:
      if (kind === "html") return "text/html; charset=utf-8";
      if (kind === "pdf") return "application/pdf";
      if (kind === "svg") return "image/svg+xml";
      if (kind === "markdown") return "text/markdown; charset=utf-8";
      if (kind === "image") return "image/png";
      return "text/plain; charset=utf-8";
  }
}

function formatByteSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes || 0))} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function resolveTimersPath() {
  return path.join(resolveBotRoot(), "timers.json");
}

function isBotSession() {
  return process.env.NSP_IS_BOT === "1";
}

function resolveSessionsRoot() {
  const envSessions = (
    process.env.NSP_SESSIONS_ROOT ||
    process.env.PI_CODING_AGENT_SESSION_DIR ||
    ""
  ).trim();
  if (envSessions) return expandTilde(envSessions);
  return path.join(resolveAgentDir(), "sessions");
}

function resolveKnownProjectsPath() {
  return path.join(resolveAgentDir(), "nsp", "projects.json");
}

function resolveDispatchesPath() {
  return path.join(resolveBotRoot(), "dispatches.json");
}

function resolveDispatchRunnerPath() {
  return path.join(resolveAgentDir(), "nsp", "runtime", "nsp-dispatch-runner.mjs");
}

function canonicalDirPath(raw) {
  const expanded = expandTilde(String(raw || "").trim());
  if (!expanded) return "";
  try {
    return fs.realpathSync(expanded);
  } catch {
    return path.resolve(expanded);
  }
}

function readKnownProjects(ctxCwd) {
  const seen = new Set();
  const out = [];
  const add = (raw) => {
    if (typeof raw !== "string" || !raw.trim()) return;
    const canon = canonicalDirPath(raw);
    if (!canon || seen.has(canon)) return;
    try {
      if (fs.statSync(canon).isDirectory()) {
        seen.add(canon);
        out.push(canon);
      }
    } catch {
      // skip nonexistent path
    }
  };

  // Prefer live projects.json synced by NSP Desktop so running sessions/Bot see newly added projects.
  try {
    const filePath = resolveKnownProjectsPath();
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.projects) ? parsed.projects : [];
      for (const p of arr) add(p);
    }
  } catch {
    // ignore malformed file
  }

  const rawEnv = (process.env.NSP_KNOWN_PROJECTS || "").trim();
  if (rawEnv) {
    try {
      const parsed = JSON.parse(rawEnv);
      if (Array.isArray(parsed)) {
        for (const p of parsed) add(p);
      }
    } catch {
      // ignore
    }
  }

  if (out.length === 0 && !isBotSession()) {
    add(resolveProjectCwd(ctxCwd));
  }
  return out;
}

function resolveKnownProject(rawProject, ctxCwd) {
  const known = readKnownProjects(ctxCwd);
  const query = String(rawProject || "").trim();
  if (!query) {
    return {
      ok: false,
      error: `Target project is required. Known NSP projects: ${
        known.length > 0 ? known.map((p) => `${path.basename(p)} (${p})`).join(", ") : "(none added yet)"
      }`,
      known,
    };
  }

  const canonQuery = canonicalDirPath(query);
  const exact = known.find((p) => p === canonQuery || p === query);
  if (exact) {
    return { ok: true, projectPath: exact, projectName: path.basename(exact) || exact, known };
  }

  const lower = query.toLowerCase();
  const byName = known.filter((p) => (path.basename(p) || "").toLowerCase() === lower);
  if (byName.length === 1) {
    return {
      ok: true,
      projectPath: byName[0],
      projectName: path.basename(byName[0]) || byName[0],
      known,
    };
  }
  if (byName.length > 1) {
    return {
      ok: false,
      error: `Project name "${query}" is ambiguous; specify the full path instead:\n${byName.map((p) => `- ${p}`).join("\n")}`,
      known,
    };
  }

  return {
    ok: false,
    error: `Project "${query}" is not among NSP's added projects. Available projects:\n${
      known.length > 0
        ? known.map((p) => `- ${path.basename(p)}: ${p}`).join("\n")
        : "(none — add a project folder in NSP's left sidebar first)"
    }`,
    known,
  };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function readDispatchesFile() {
  const filePath = resolveDispatchesPath();
  if (!fs.existsSync(filePath)) return [];
  let list = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (Array.isArray(parsed)) list = parsed;
  } catch {
    return [];
  }

  const now = Date.now();
  let dirty = false;
  for (const rec of list) {
    if (rec && rec.status === "running") {
      const elapsed = Math.max(0, now - (Number(rec.startedMs) || now));
      const dead = rec.pid ? !isPidAlive(Number(rec.pid)) : elapsed > 5000;
      if (dead) {
        rec.status = "completed";
        rec.finishedMs = now;
        rec.durationMs = Math.round(elapsed);
        dirty = true;
      }
    }
  }
  if (dirty) {
    try {
      writeDispatchesFile(list);
    } catch {
      // non-fatal
    }
  }
  return list;
}

function writeDispatchesFile(records) {
  atomicWriteText(resolveDispatchesPath(), JSON.stringify(records.slice(0, 60), null, 2) + "\n");
}

function formatIsoShort(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "unknown";
  const d = new Date(ms);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
}

function collapseWhitespace(text, maxChars) {
  const cleaned = String(text || "").replace(/\s+/g, " ").trim();
  if (!maxChars || cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function extractMessageTextAndTools(content) {
  if (typeof content === "string") {
    return { text: content.trim(), toolCalls: [] };
  }
  if (!Array.isArray(content)) {
    return { text: "", toolCalls: [] };
  }
  const texts = [];
  const toolCalls = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
      texts.push(block.text.trim());
    } else if (block.type === "toolCall" && typeof block.name === "string") {
      let argPreview = "";
      if (block.arguments && typeof block.arguments === "object") {
        const firstVal = Object.values(block.arguments).find(
          (v) => typeof v === "string" && v.trim(),
        );
        if (firstVal) argPreview = collapseWhitespace(firstVal, 80);
      }
      toolCalls.push({ name: block.name, preview: argPreview });
    }
  }
  return { text: texts.join("\n").trim(), toolCalls };
}

function parseSessionMetadata(filePath, projectPathOverride) {
  let stat;
  try {
    stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return null;
  } catch {
    return null;
  }

  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }

  const lines = raw.split(/\r?\n/);
  let id = "";
  let cwd = "";
  let parentSessionPath = null;
  let createdMs = 0;
  let modifiedMs = 0;
  let name = null;
  let firstMessage = "";
  let messageCount = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (!id) {
      let header;
      try {
        header = JSON.parse(trimmed);
      } catch {
        return null;
      }
      if (header?.type !== "session") return null;
      id = typeof header.id === "string" && header.id ? header.id : path.basename(filePath, ".jsonl");
      cwd = typeof header.cwd === "string" ? header.cwd : "";
      parentSessionPath = typeof header.parentSession === "string" ? header.parentSession : null;
      const parsedTs = header.timestamp ? Date.parse(header.timestamp) : NaN;
      createdMs = Number.isFinite(parsedTs) ? parsedTs : stat.mtimeMs;
      continue;
    }

    if (trimmed.includes('"session_info"')) {
      try {
        const entry = JSON.parse(trimmed);
        if (entry?.type === "session_info" && typeof entry.name === "string" && entry.name.trim()) {
          name = entry.name.trim();
        }
      } catch {
        // ignore
      }
      continue;
    }

    if (!trimmed.includes('"type":"message"') && !trimmed.includes('"type": "message"')) {
      continue;
    }

    try {
      const entry = JSON.parse(trimmed);
      if (entry?.type !== "message") continue;
      const role = entry?.message?.role;
      if (role !== "user" && role !== "assistant") continue;
      messageCount += 1;
      const ts =
        typeof entry.message.timestamp === "number"
          ? entry.message.timestamp
          : entry.timestamp
            ? Date.parse(entry.timestamp)
            : NaN;
      if (Number.isFinite(ts) && ts > modifiedMs) {
        modifiedMs = ts;
      }
      if (!firstMessage && role === "user") {
        const { text } = extractMessageTextAndTools(entry.message.content);
        if (text) firstMessage = collapseWhitespace(text, 160);
      }
    } catch {
      // ignore malformed line
    }
  }

  if (!id) return null;
  const resolvedCwd = projectPathOverride || canonicalDirPath(cwd) || cwd;
  let canonicalPath = filePath;
  try {
    canonicalPath = fs.realpathSync(filePath);
  } catch {
    // keep original
  }

  return {
    id,
    path: canonicalPath,
    projectPath: resolvedCwd,
    projectName: path.basename(resolvedCwd) || resolvedCwd || "unknown",
    title: name || firstMessage || "Untitled session",
    name,
    firstMessage,
    parentSessionPath,
    messageCount,
    createdMs: createdMs || stat.mtimeMs,
    modifiedMs: modifiedMs || createdMs || stat.mtimeMs,
  };
}

function collectSessionFilesForProject(projectPath, sessionsRoot) {
  const files = new Set();
  if (!sessionsRoot || !fs.existsSync(sessionsRoot)) return [];

  const encodedDir = path.join(sessionsRoot, encodeCwdDirName(projectPath));
  if (fs.existsSync(encodedDir)) {
    try {
      for (const entry of fs.readdirSync(encodedDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith(".jsonl")) {
          files.add(path.join(encodedDir, entry.name));
        }
      }
    } catch {
      // ignore
    }
  }

  // Also check flat `.jsonl` files directly under sessionsRoot whose header cwd matches projectPath.
  try {
    for (const entry of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const fullPath = path.join(sessionsRoot, entry.name);
      try {
        const fd = fs.openSync(fullPath, "r");
        const buf = Buffer.alloc(1024);
        const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
        fs.closeSync(fd);
        const firstLine = buf.subarray(0, bytes).toString("utf8").split(/\r?\n/, 1)[0];
        const header = JSON.parse(firstLine);
        if (header?.type === "session" && typeof header.cwd === "string") {
          if (canonicalDirPath(header.cwd) === projectPath) {
            files.add(fullPath);
          }
        }
      } catch {
        // ignore unreadable file
      }
    }
  } catch {
    // ignore
  }

  return [...files];
}

function collectKnownSessions({ projectFilter, includeBot = false, ctxCwd }) {
  const sessionsRoot = resolveSessionsRoot();
  const knownProjects = readKnownProjects(ctxCwd);
  const dispatches = readDispatchesFile();
  const dispatchByPath = new Map();
  for (const d of dispatches) {
    if (d?.sessionPath && !dispatchByPath.has(d.sessionPath)) {
      dispatchByPath.set(d.sessionPath, d);
    }
  }

  const filterRaw = String(projectFilter || "").trim();
  const isBotOnly = filterRaw.toLowerCase() === "bot";

  let targetProjects = knownProjects;
  if (filterRaw && !isBotOnly) {
    const resolved = resolveKnownProject(filterRaw, ctxCwd);
    if (!resolved.ok) {
      return { ok: false, error: resolved.error, sessions: [] };
    }
    targetProjects = [resolved.projectPath];
  } else if (isBotOnly) {
    targetProjects = [];
  }

  const sessions = [];
  const seenPaths = new Set();

  for (const projPath of targetProjects) {
    for (const filePath of collectSessionFilesForProject(projPath, sessionsRoot)) {
      const meta = parseSessionMetadata(filePath, projPath);
      if (!meta || seenPaths.has(meta.path)) continue;
      seenPaths.add(meta.path);
      const disp = dispatchByPath.get(meta.path) || null;
      sessions.push({
        ...meta,
        source: "project",
        dispatchId: disp?.id ?? null,
        dispatchStatus: disp?.status ?? null,
      });
    }
  }

  if (includeBot || isBotOnly) {
    const botSessionsDir = path.join(resolveBotRoot(), "sessions");
    if (fs.existsSync(botSessionsDir)) {
      try {
        for (const entry of fs.readdirSync(botSessionsDir, { withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
          const meta = parseSessionMetadata(path.join(botSessionsDir, entry.name), null);
          if (!meta || seenPaths.has(meta.path)) continue;
          seenPaths.add(meta.path);
          sessions.push({
            ...meta,
            projectName: "Bot",
            source: "bot",
            dispatchId: null,
            dispatchStatus: null,
          });
        }
      } catch {
        // ignore
      }
    }
  }

  sessions.sort((a, b) => b.modifiedMs - a.modifiedMs || a.id.localeCompare(b.id));
  return { ok: true, sessions, knownProjects };
}

function readBotTimelineEntries() {
  const filePath = path.join(resolveBotRoot(), "timeline.jsonl");
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const entries = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed);
        if (obj && typeof obj === "object" && typeof obj.content === "string") {
          entries.push(obj);
        }
      } catch {
        // ignore
      }
    }
    return entries;
  } catch {
    return [];
  }
}

function readSessionConversationMessages(filePath, { includeTools = false } = {}) {
  const raw = fs.readFileSync(filePath, "utf8");
  const lines = raw.split(/\r?\n/);
  const byId = new Map();
  const ordered = [];
  let lastTreeId = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "session") continue;
    ordered.push(entry);
    if (typeof entry.id === "string" && entry.id) {
      byId.set(entry.id, entry);
      if (entry.type === "message" || entry.type === "session_info" || entry.type === "custom") {
        lastTreeId = entry.id;
      }
    }
  }

  // Follow the active parentId branch from the latest tree leaf so undone/abandoned turns are excluded.
  let branchEntries = ordered;
  if (lastTreeId && byId.has(lastTreeId)) {
    const chain = [];
    const visited = new Set();
    let cur = byId.get(lastTreeId);
    while (cur && !visited.has(cur.id)) {
      visited.add(cur.id);
      chain.push(cur);
      cur = cur.parentId ? byId.get(cur.parentId) : null;
    }
    chain.reverse();
    if (chain.some((e) => e.type === "message")) {
      branchEntries = chain;
    }
  }

  const messages = [];
  for (const entry of branchEntries) {
    if (entry.type !== "message" || !entry.message) continue;
    const role = entry.message.role;
    if (role !== "user" && role !== "assistant") continue;
    const { text, toolCalls } = extractMessageTextAndTools(entry.message.content);
    if (!text && (!includeTools || toolCalls.length === 0)) continue;
    const ts =
      typeof entry.message.timestamp === "number"
        ? entry.message.timestamp
        : entry.timestamp
          ? Date.parse(entry.timestamp)
          : 0;
    messages.push({
      index: messages.length,
      role,
      timestampMs: Number.isFinite(ts) ? ts : 0,
      text,
      toolCalls: includeTools ? toolCalls : [],
    });
  }
  return messages;
}

function isPathInsideDir(targetPath, rootDir) {
  if (!targetPath || !rootDir) return false;
  try {
    const realTarget = fs.realpathSync(targetPath);
    const realRoot = fs.realpathSync(rootDir);
    return realTarget === realRoot || realTarget.startsWith(realRoot + path.sep);
  } catch {
    const resolvedTarget = path.resolve(targetPath);
    const resolvedRoot = path.resolve(rootDir);
    return resolvedTarget === resolvedRoot || resolvedTarget.startsWith(resolvedRoot + path.sep);
  }
}

function matchesSearchTerms(haystackLower, queryLower, terms) {
  if (!haystackLower) return false;
  if (haystackLower.includes(queryLower)) return true;
  return terms.length > 1 && terms.every((t) => haystackLower.includes(t));
}

function buildMatchSnippet(text, queryLower, terms, maxChars = 220) {
  const flat = String(text || "").replace(/\s+/g, " ").trim();
  if (flat.length <= maxChars) return flat;
  const lower = flat.toLowerCase();
  let idx = lower.indexOf(queryLower);
  if (idx === -1) {
    for (const t of terms) {
      idx = lower.indexOf(t);
      if (idx !== -1) break;
    }
  }
  if (idx === -1) return `${flat.slice(0, maxChars - 1)}…`;
  const start = Math.max(0, idx - 60);
  const end = Math.min(flat.length, start + maxChars);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < flat.length ? "…" : "";
  return `${prefix}${flat.slice(start, end).trim()}${suffix}`;
}

function buildDefaultDispatchTitle(prompt) {
  const firstLine = String(prompt || "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .find(Boolean);
  return collapseWhitespace(firstLine || "Background task", 64) || "Background task";
}

function localTzOffsetMinutes() {
  return -new Date().getTimezoneOffset();
}

function readTimersFile() {
  const filePath = resolveTimersPath();
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeTimersFile(timers) {
  atomicWriteText(resolveTimersPath(), JSON.stringify(timers, null, 2) + "\n");
}

function computeNextRunMs({
  scheduleKind,
  referenceMs,
  delayMinutes,
  runAtIso,
  intervalMinutes,
  timeOfDay,
  daysOfWeek,
  tzOffsetMinutes,
}) {
  if (scheduleKind === "once") {
    if (runAtIso) {
      const parsed = Date.parse(runAtIso);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
      throw new Error(`Invalid ISO timestamp: "${runAtIso}".`);
    }
    const mins = Math.max(1, Number(delayMinutes) || 15);
    return referenceMs + mins * 60_000;
  }
  if (scheduleKind === "interval") {
    const mins = Math.max(1, Number(intervalMinutes) || 60);
    return referenceMs + mins * 60_000;
  }
  const timeStr = String(timeOfDay || "09:00").trim();
  const m = /^(\d{1,2}):(\d{2})$/.exec(timeStr);
  if (!m) throw new Error(`Invalid timeOfDay "${timeStr}". Expected HH:MM (24-hour).`);
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour > 23 || minute > 59) throw new Error(`timeOfDay "${timeStr}" out of range.`);

  const offsetMs = tzOffsetMinutes * 60_000;
  const dayMs = 86_400_000;
  const localNow = referenceMs + offsetMs;
  const localDay = Math.floor(localNow / dayMs);
  const targetInDay = (hour * 60 + minute) * 60_000;

  if (scheduleKind === "daily") {
    let candidate = localDay * dayMs + targetInDay;
    if (candidate <= localNow) candidate += dayMs;
    return candidate - offsetMs;
  }
  if (scheduleKind === "weekly") {
    const validDays =
      Array.isArray(daysOfWeek) && daysOfWeek.length > 0
        ? daysOfWeek.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
        : [1];
    for (let add = 0; add <= 7; add++) {
      const dayNum = localDay + add;
      const dow = (((dayNum + 4) % 7) + 7) % 7;
      if (!validDays.includes(dow)) continue;
      const candidate = dayNum * dayMs + targetInDay;
      if (candidate > localNow) return candidate - offsetMs;
    }
    return (localDay + 7) * dayMs - offsetMs;
  }
  throw new Error(`Unsupported scheduleKind "${scheduleKind}". Use once, interval, daily, or weekly.`);
}

function formatTimerSummaryLine(t) {
  const state = t.enabled ? "ON" : "PAUSED";
  const next = t.nextRunMs ? new Date(t.nextRunMs).toLocaleString() : "not scheduled";
  const target = t.projectPath ? path.basename(t.projectPath) : "Global Bot";
  const cadence =
    t.scheduleKind === "interval"
      ? `every ${t.intervalMinutes || 60}m`
      : t.scheduleKind === "daily"
        ? `daily ${t.timeOfDay || "09:00"}`
        : t.scheduleKind === "weekly"
          ? `weekly [${(t.daysOfWeek || []).join(",")}] ${t.timeOfDay || "09:00"}`
          : "once";
  return `- ${t.id} [${state}] "${t.name}" (${t.kind} · ${cadence} · ${target}) — next: ${next}`;
}

function buildCapabilitiesPromptSection() {
  const lines = [
    "NSP provides built-in host capabilities directly integrated with the desktop UI:",
    "- **Artifacts (`artifact_publish`, `artifact_list`)**: Publish standalone deliverables to the current session's Artifacts panel (live HTML pages/dashboards/charts, native PDF viewer via `filePath`, SVG diagrams, images, Markdown reports, or code). Artifacts are scoped strictly to the active session; only explicitly published items appear, and reusing the same `id` creates `v2`, `v3`, etc.",
    "- **Always-On Bot Timers (`timer_create`, `timer_list`, `timer_update`, `timer_delete`)**: Create one-shot reminders/follow-ups (`once`), recurring intervals (`interval`), or `daily`/`weekly` routines (including `kind: \"dream\"` memory consolidation). Scheduled tasks run in sleep-run cycles while idle and post concise report cards into the Bot timeline.",
    "- **Cross-Project Session History & Background Dispatch (`session_list`, `session_search`, `session_read`, `project_session_dispatch`, `project_session_status`)**: Inspect and search past conversations across all NSP-added projects, or dispatch a new persistent background session inside any project (visible immediately in the left sidebar without switching the user's foreground view). Read the built-in `nsp-sessions` skill for best practices.",
    "- **MCP Live Hot-Reload (`mcp_sync`)**: NSP automatically watches `~/.pi/agent/mcp.json` and trusted `<project>/.pi/mcp.json` to hot-register newly added MCP servers into running sessions and the Always-On Bot with zero restart. Read the built-in `nsp-mcp` skill for the full MCP workflow, and call `mcp_sync` right after adding a server to connect it immediately in the current turn.",
  ];
  if (isBotSession()) {
    const projects = readKnownProjects();
    lines.push("", "You are currently running inside NSP's single cross-project Always-On Bot.");
    if (projects.length > 0) {
      lines.push("Known NSP projects on this machine:");
      for (const p of projects) {
        lines.push(`- ${path.basename(p)}: ${p}`);
      }
    }
  }
  return lines.join("\n");
}

/** Matches Rust `sessions::encode_cwd_dir_name` (`--<safe-path>--`). */
function encodeCwdDirName(cwd) {
  const trimmed = cwd.replace(/^[/\\]+/, "");
  const safe = trimmed.replace(/[/\\:]/g, "-");
  return `--${safe}--`;
}

function resolveProjectCwd(ctxCwd) {
  const envCwd = (process.env.NSP_PROJECT_CWD || "").trim();
  const candidate = envCwd || ctxCwd || process.cwd();
  try {
    return fs.realpathSync(candidate);
  } catch {
    return path.resolve(candidate);
  }
}

function resolveScopeDir(scope, ctxCwd) {
  const root = resolveMemoryRoot();
  if (scope === "global") {
    return { dir: path.join(root, "global") };
  }
  const projectCwd = resolveProjectCwd(ctxCwd);
  return {
    dir: path.join(root, "projects", encodeCwdDirName(projectCwd)),
    projectCwd,
  };
}

function sanitizeSlug(raw) {
  const stripped = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/\.md$/i, "")
    .replace(/[\s/\\]+/g, "-")
    .replace(/[^a-z0-9_-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 64);
  if (!stripped || stripped === "." || stripped === "..") {
    throw new Error("Invalid note slug. Use alphanumeric characters, hyphens, or underscores.");
  }
  return stripped;
}

function atomicWriteText(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, filePath);
}

function touchProjectMeta(scopeDir, projectCwd) {
  if (!projectCwd) return;
  const metaPath = path.join(scopeDir, "meta.json");
  const payload = {
    path: projectCwd,
    name: path.basename(projectCwd) || projectCwd,
    updatedMs: Date.now(),
  };
  try {
    atomicWriteText(metaPath, JSON.stringify(payload, null, 2) + "\n");
  } catch {
    // Non-fatal metadata refresh failure
  }
}

function measureText(content) {
  const bytes = Buffer.byteLength(content, "utf8");
  const normalized = content.replace(/\r\n/g, "\n");
  const trimmed = normalized.trim();
  const withoutTrailing = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  const lines = trimmed.length === 0 ? 0 : withoutTrailing.split("\n").length;
  return { lines, bytes };
}

function readCappedIndex(indexPath) {
  if (!fs.existsSync(indexPath)) {
    return { text: "", lines: 0, bytes: 0, truncated: false };
  }
  const raw = fs.readFileSync(indexPath, "utf8");
  const trimmed = raw.trim();
  if (!trimmed) {
    return { text: "", lines: 0, bytes: 0, truncated: false };
  }
  const allLines = raw.replace(/\r\n/g, "\n").split("\n");
  const totalBytes = Buffer.byteLength(raw, "utf8");
  let truncated = false;

  let linesSlice = allLines;
  if (linesSlice.length > MAX_INDEX_LINES) {
    linesSlice = linesSlice.slice(0, MAX_INDEX_LINES);
    truncated = true;
  }

  let out = linesSlice.join("\n");
  if (Buffer.byteLength(out, "utf8") > MAX_INDEX_BYTES) {
    const buf = Buffer.from(out, "utf8");
    out = buf.subarray(0, MAX_INDEX_BYTES).toString("utf8");
    const lastNl = out.lastIndexOf("\n");
    if (lastNl > 0) out = out.slice(0, lastNl);
    truncated = true;
  }

  return {
    text: out.trim(),
    lines: allLines.length,
    bytes: totalBytes,
    truncated,
  };
}

function parseFrontmatter(raw) {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { meta: {}, body: normalized };
  }
  const endIdx = normalized.indexOf("\n---\n", 4);
  const endEof = endIdx === -1 && normalized.endsWith("\n---") ? normalized.length - 4 : endIdx;
  if (endEof === -1) {
    return { meta: {}, body: normalized };
  }
  const block = normalized.slice(4, endEof);
  const body = normalized.slice(endEof + 5).replace(/^\n+/, "");
  const meta = {};
  for (const line of block.split("\n")) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    let val = line.slice(colon + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (key && val) meta[key] = val;
  }
  return { meta, body };
}

function listNotesIn(scopeDir) {
  const notesDir = path.join(scopeDir, "notes");
  if (!fs.existsSync(notesDir)) return [];
  let entries;
  try {
    entries = fs.readdirSync(notesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const notes = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const filePath = path.join(notesDir, entry.name);
    const slug = entry.name.slice(0, -3);
    try {
      const stat = fs.statSync(filePath);
      const raw = fs.readFileSync(filePath, "utf8");
      const { meta, body } = parseFrontmatter(raw);
      const metrics = measureText(raw);

      let title = meta.title || "";
      if (!title) {
        const heading = body.split("\n").find((l) => l.trim().startsWith("# "));
        title = heading ? heading.trim().replace(/^#+\s*/, "") : slug;
      }

      const rawCategory = (meta.category || meta.type || "general").toLowerCase();
      const category = VALID_CATEGORIES.has(rawCategory) ? rawCategory : "general";

      let description = meta.description || "";
      if (!description) {
        const firstLine = body
          .split("\n")
          .map((l) => l.trim())
          .find((l) => l.length > 0 && !l.startsWith("#"));
        description = firstLine ? firstLine.slice(0, 140) : "";
      }

      notes.push({
        slug,
        title,
        category,
        description,
        updatedMs: stat.mtimeMs,
        lines: metrics.lines,
        bytes: metrics.bytes,
      });
    } catch {
      // Skip unreadable note file
    }
  }
  notes.sort((a, b) => b.updatedMs - a.updatedMs || a.slug.localeCompare(b.slug));
  return notes;
}

function formatNoteMarkdown({ title, category, description, content }) {
  const rawContent = String(content || "").replace(/\r\n/g, "\n").trim();
  if (rawContent.startsWith("---\n")) {
    return rawContent + "\n";
  }
  const safeTitle = String(title || "").replace(/"/g, '\\"').trim();
  const safeDesc = String(description || "").replace(/"/g, '\\"').trim();
  const cat = VALID_CATEGORIES.has(category) ? category : "general";
  const lines = ["---", `title: "${safeTitle}"`, `category: ${cat}`];
  if (safeDesc) {
    lines.push(`description: "${safeDesc}"`);
  }
  lines.push(`updated: ${new Date().toISOString().slice(0, 10)}`);
  lines.push("---", "", rawContent, "");
  return lines.join("\n");
}

function buildMemoryPromptSection(ctxCwd) {
  const globalDir = resolveScopeDir("global", ctxCwd).dir;
  const project = resolveScopeDir("project", ctxCwd);
  const projectName = project.projectCwd ? path.basename(project.projectCwd) : "current project";

  const globalIndex = readCappedIndex(path.join(globalDir, "MEMORY.md"));
  const globalNotes = listNotesIn(globalDir);
  const projectIndex = readCappedIndex(path.join(project.dir, "MEMORY.md"));
  const projectNotes = listNotesIn(project.dir);

  const lines = [
    "You have persistent cross-session memory managed by NSP across two scopes:",
    "- `global`: durable user preferences, recurring feedback/corrections, and cross-project knowledge.",
    `- \`project\` (${projectName}): repository-specific architecture, conventions, workflow tips, and decisions stored outside the repo.`,
    "",
    "Memory is for durable facts that help future sessions start informed — not ephemeral task scratchpads.",
    "Keep `MEMORY.md` concise (under 200 lines / 25 KB) as an index pointing to topic notes in `notes/`. Use `memory_read`, `memory_write`, `memory_delete`, and `memory_search` when reading or updating memory.",
  ];

  if (globalIndex.text) {
    lines.push("", "### Global MEMORY.md");
    lines.push(globalIndex.text);
    if (globalIndex.truncated) {
      lines.push(
        `\n[Note: Global MEMORY.md is ${globalIndex.lines} lines / ${Math.ceil(globalIndex.bytes / 1024)} KB and was truncated at the 200-line / 25 KB limit. Consider consolidating.]`,
      );
    }
  }

  if (globalNotes.length > 0) {
    lines.push("", "### Global Topic Notes (read on demand via `memory_read`)");
    for (const n of globalNotes.slice(0, 20)) {
      const desc = n.description ? ` — ${n.description}` : "";
      lines.push(`- \`${n.slug}\` [${n.category}]: ${n.title}${desc}`);
    }
    if (globalNotes.length > 20) {
      lines.push(`- ... and ${globalNotes.length - 20} more (use \`memory_search\` or \`memory_read\`)`);
    }
  }

  if (projectIndex.text) {
    lines.push("", `### Project MEMORY.md (${projectName})`);
    lines.push(projectIndex.text);
    if (projectIndex.truncated) {
      lines.push(
        `\n[Note: Project MEMORY.md is ${projectIndex.lines} lines / ${Math.ceil(projectIndex.bytes / 1024)} KB and was truncated at the 200-line / 25 KB limit. Consider consolidating.]`,
      );
    }
  }

  if (projectNotes.length > 0) {
    lines.push("", `### Project Topic Notes (${projectName}, read on demand via \`memory_read\`)`);
    for (const n of projectNotes.slice(0, 20)) {
      const desc = n.description ? ` — ${n.description}` : "";
      lines.push(`- \`${n.slug}\` [${n.category}]: ${n.title}${desc}`);
    }
    if (projectNotes.length > 20) {
      lines.push(`- ... and ${projectNotes.length - 20} more (use \`memory_search\` or \`memory_read\`)`);
    }
  }

  return lines.join("\n");
}

function searchScope(scope, scopeDir, queryLower, hits, limit) {
  if (hits.length >= limit) return;
  const indexPath = path.join(scopeDir, "MEMORY.md");
  if (fs.existsSync(indexPath)) {
    try {
      const raw = fs.readFileSync(indexPath, "utf8");
      const matchedLine = raw
        .split(/\r?\n/)
        .find((l) => l.toLowerCase().includes(queryLower));
      if (matchedLine) {
        hits.push({
          scope,
          target: "index",
          title: "MEMORY.md",
          snippet: matchedLine.trim().slice(0, 180),
        });
      }
    } catch {
      // ignore
    }
  }

  const notesDir = path.join(scopeDir, "notes");
  if (!fs.existsSync(notesDir)) return;
  const notes = listNotesIn(scopeDir);
  for (const note of notes) {
    if (hits.length >= limit) break;
    const filePath = path.join(notesDir, `${note.slug}.md`);
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      const inSlugOrTitle =
        note.slug.toLowerCase().includes(queryLower) ||
        note.title.toLowerCase().includes(queryLower) ||
        note.category.toLowerCase().includes(queryLower);
      const matchedLine = raw
        .split(/\r?\n/)
        .find((l) => l.toLowerCase().includes(queryLower));
      if (inSlugOrTitle || matchedLine) {
        hits.push({
          scope,
          target: "note",
          slug: note.slug,
          title: note.title,
          snippet: (matchedLine || note.description || note.title).trim().slice(0, 180),
        });
      }
    } catch {
      // ignore
    }
  }
}

function isPlainRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mcpNamespaceKey(serverName) {
  return `mcp__${String(serverName || "").replace(/-/g, "_")}`;
}

function isMcpOverrideEntry(entry) {
  return (
    isPlainRecord(entry) &&
    entry.command === undefined &&
    entry.url === undefined &&
    entry.type === undefined
  );
}

function stripUtf8Bom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function statSignature(filePath) {
  if (!filePath) return "none";
  try {
    const st = fs.statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "missing";
  }
}

function readMcpConfigFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { exists: false, sig: "missing", servers: null, parseError: null };
  }
  let sig = "missing";
  try {
    const st = fs.statSync(filePath);
    sig = `${st.mtimeMs}:${st.size}`;
    const raw = stripUtf8Bom(fs.readFileSync(filePath, "utf8"));
    const parsed = JSON.parse(raw);
    if (!isPlainRecord(parsed) || (parsed.mcpServers !== undefined && !isPlainRecord(parsed.mcpServers))) {
      return {
        exists: true,
        sig,
        servers: null,
        parseError: `${filePath}: expected an object with an "mcpServers" object`,
      };
    }
    return {
      exists: true,
      sig,
      servers: isPlainRecord(parsed.mcpServers) ? parsed.mcpServers : {},
      parseError: null,
    };
  } catch (err) {
    return {
      exists: true,
      sig,
      servers: null,
      parseError: `${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function resolveMcpPaths(ctx) {
  const globalPath = path.join(resolveAgentDir(), "mcp.json");
  let projectTrusted = false;
  try {
    projectTrusted = typeof ctx?.isProjectTrusted === "function" ? Boolean(ctx.isProjectTrusted()) : false;
  } catch {
    projectTrusted = false;
  }
  const projectCwd = resolveProjectCwd(ctx?.cwd);
  const projectPath = projectTrusted && projectCwd ? path.join(projectCwd, ".pi", "mcp.json") : null;
  return { globalPath, projectPath, projectTrusted };
}

function loadEffectiveMcpConfig(ctx) {
  const { globalPath, projectPath, projectTrusted } = resolveMcpPaths(ctx);
  const globalRead = readMcpConfigFile(globalPath);
  const projectRead = projectPath ? readMcpConfigFile(projectPath) : null;

  const filesKey = `${globalRead.sig}|${projectRead ? projectRead.sig : "untrusted"}|${projectTrusted ? 1 : 0}`;
  const errors = [];
  let parseFailed = false;

  if (globalRead.parseError) {
    errors.push(globalRead.parseError);
    parseFailed = true;
  }
  if (projectRead?.parseError) {
    errors.push(projectRead.parseError);
    parseFailed = true;
  }

  const effective = new Map();

  const applyLayer = (serversObj, scope, sourcePath) => {
    if (!serversObj) return;
    for (const [name, rawVal] of Object.entries(serversObj)) {
      if (!isPlainRecord(rawVal)) {
        errors.push(`${sourcePath}: server "${name}" must be an object`);
        continue;
      }
      if (scope === "project" && isMcpOverrideEntry(rawVal)) {
        const base = effective.get(name);
        const extra = Object.keys(rawVal).filter((k) => !MCP_OVERRIDE_KEYS.has(k));
        if (!base) {
          errors.push(`${sourcePath}: server "${name}" needs "command" or "url", or a global server to override`);
          continue;
        }
        if (extra.length > 0) {
          errors.push(`${sourcePath}: server "${name}" override may only set enabled, exposure, toolExposure`);
          continue;
        }
        effective.set(name, {
          ...base,
          config: { ...base.config, ...rawVal },
          override: sourcePath,
        });
        continue;
      }
      if (scope === "project" && "url" in rawVal && rawVal.auth !== undefined) {
        errors.push(`${sourcePath}: server "${name}": auth is only allowed in global mcp.json`);
        continue;
      }
      const ns = mcpNamespaceKey(name);
      const clash = [...effective.keys()].find((other) => other !== name && mcpNamespaceKey(other) === ns);
      if (clash) {
        errors.push(`${sourcePath}: server "${name}" conflicts with "${clash}"`);
        continue;
      }
      effective.set(name, {
        name,
        config: { ...rawVal },
        scope,
        source: sourcePath,
      });
    }
  };

  if (!parseFailed) {
    applyLayer(globalRead.servers, "global", globalPath);
    if (projectRead?.servers && projectPath) {
      applyLayer(projectRead.servers, "project", projectPath);
    }
  }

  return {
    effective,
    filesKey,
    globalPath,
    projectPath,
    projectTrusted,
    errors,
    parseFailed,
  };
}

export default function nspBridgeExtension(pi) {
  const supportsMcpHotSync =
    typeof pi.registerMcpServer === "function" && typeof pi.unregisterMcpServer === "function";

  // ── Built-in MCP Live Hot-Sync (zero-restart registration for new servers) ──
  let mcpSessionActive = false;
  let mcpStartupSnapshot = new Map(); // ns -> { name, serialized }
  let mcpHotRegistered = new Map(); // name -> { serialized, ns }
  let mcpLastFilesKey = null;
  let mcpLastCtx = null;
  let mcpWatchers = new Map(); // dirPath -> FSWatcher
  let mcpWatchTimer = null;

  const stopMcpWatchers = () => {
    if (mcpWatchTimer) {
      clearTimeout(mcpWatchTimer);
      mcpWatchTimer = null;
    }
    for (const watcher of mcpWatchers.values()) {
      try {
        watcher.close();
      } catch {
        // ignore
      }
    }
    mcpWatchers.clear();
  };

  const watchMcpDir = (dirPath) => {
    if (!dirPath || mcpWatchers.has(dirPath) || !fs.existsSync(dirPath)) return;
    try {
      const watcher = fs.watch(dirPath, { persistent: false }, (_eventType, filename) => {
        if (filename && String(filename) !== "mcp.json") return;
        if (mcpWatchTimer) clearTimeout(mcpWatchTimer);
        mcpWatchTimer = setTimeout(() => {
          mcpWatchTimer = null;
          syncMcpServers(mcpLastCtx, { force: false });
        }, MCP_WATCH_DEBOUNCE_MS);
        mcpWatchTimer.unref?.();
      });
      watcher.on("error", () => {
        try {
          watcher.close();
        } catch {
          // ignore
        }
        mcpWatchers.delete(dirPath);
      });
      mcpWatchers.set(dirPath, watcher);
    } catch {
      // Non-fatal: turn_start & mcp_sync still keep servers in sync
    }
  };

  const ensureMcpWatchers = (ctx) => {
    const { globalPath, projectPath } = resolveMcpPaths(ctx);
    watchMcpDir(path.dirname(globalPath));
    if (projectPath) {
      watchMcpDir(path.dirname(projectPath));
    }
  };

  const syncMcpServers = (ctx, { force = false } = {}) => {
    if (!supportsMcpHotSync || !mcpSessionActive) {
      return {
        supported: supportsMcpHotSync,
        changed: false,
        added: [],
        updated: [],
        removed: [],
        needsRestart: [],
        hotRegistered: [...mcpHotRegistered.keys()],
        startupServers: [...mcpStartupSnapshot.values()].map((s) => s.name),
        errors: [],
      };
    }

    const activeCtx = ctx || mcpLastCtx;
    if (activeCtx) {
      mcpLastCtx = activeCtx;
      ensureMcpWatchers(activeCtx);
    }

    if (!force) {
      const { globalPath, projectPath, projectTrusted } = resolveMcpPaths(activeCtx);
      const quickKey = `${statSignature(globalPath)}|${projectPath ? statSignature(projectPath) : "untrusted"}|${projectTrusted ? 1 : 0}`;
      if (quickKey === mcpLastFilesKey) {
        return {
          supported: true,
          changed: false,
          added: [],
          updated: [],
          removed: [],
          needsRestart: [],
          hotRegistered: [...mcpHotRegistered.keys()],
          startupServers: [...mcpStartupSnapshot.values()].map((s) => s.name),
          errors: [],
        };
      }
    }

    const loaded = loadEffectiveMcpConfig(activeCtx);
    if (loaded.parseFailed) {
      // Never drop live hot-registered servers on transient partial-write JSON parse errors.
      return {
        supported: true,
        changed: false,
        added: [],
        updated: [],
        removed: [],
        needsRestart: [],
        hotRegistered: [...mcpHotRegistered.keys()],
        startupServers: [...mcpStartupSnapshot.values()].map((s) => s.name),
        errors: loaded.errors,
      };
    }

    mcpLastFilesKey = loaded.filesKey;

    const added = [];
    const updated = [];
    const removed = [];
    const needsRestart = [];
    const errors = [...loaded.errors];
    const desiredHotNames = new Set();
    const presentStartupNamespaces = new Set();

    for (const [name, entry] of loaded.effective.entries()) {
      const ns = mcpNamespaceKey(name);
      const serialized = JSON.stringify(entry.config);

      // Servers that existed in mcp.json at session_start are managed by Pi's built-in startup
      // table and take precedence over extension registrations; avoid redundant register calls
      // that would trigger "overridden" notices, and track edits so `mcp_sync` reports them.
      if (mcpStartupSnapshot.has(ns)) {
        presentStartupNamespaces.add(ns);
        const snap = mcpStartupSnapshot.get(ns);
        if (snap.name !== name || snap.serialized !== serialized) {
          needsRestart.push(name);
        }
        continue;
      }

      if (entry.config.enabled === false) {
        continue;
      }

      desiredHotNames.add(name);
      const prev = mcpHotRegistered.get(name);
      if (prev && prev.serialized === serialized) {
        continue;
      }

      // If another hot-registered server occupied this namespace under a hyphen/underscore variant,
      // unregister it first so Pi does not reject the new name as a namespace clash.
      for (const [existingName, existingMeta] of [...mcpHotRegistered.entries()]) {
        if (existingName !== name && existingMeta.ns === ns) {
          try {
            pi.unregisterMcpServer(existingName);
          } catch {
            // ignore
          }
          mcpHotRegistered.delete(existingName);
          removed.push(existingName);
        }
      }

      try {
        pi.registerMcpServer(name, entry.config);
        if (prev) {
          updated.push(name);
        } else {
          added.push(name);
        }
        mcpHotRegistered.set(name, { serialized, ns });
      } catch (err) {
        errors.push(`server "${name}": ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    for (const [ns, snap] of mcpStartupSnapshot.entries()) {
      if (!presentStartupNamespaces.has(ns)) {
        needsRestart.push(snap.name);
      }
    }

    for (const existingName of [...mcpHotRegistered.keys()]) {
      if (!desiredHotNames.has(existingName)) {
        try {
          pi.unregisterMcpServer(existingName);
        } catch {
          // ignore
        }
        mcpHotRegistered.delete(existingName);
        removed.push(existingName);
      }
    }

    return {
      supported: true,
      changed: added.length > 0 || updated.length > 0 || removed.length > 0,
      added,
      updated,
      removed,
      needsRestart,
      hotRegistered: [...mcpHotRegistered.keys()],
      startupServers: [...mcpStartupSnapshot.values()].map((s) => s.name),
      errors,
    };
  };

  if (supportsMcpHotSync) {
    pi.on("session_start", (_event, ctx) => {
      stopMcpWatchers();
      for (const oldName of [...mcpHotRegistered.keys()]) {
        try {
          pi.unregisterMcpServer(oldName);
        } catch {
          // ignore
        }
      }
      mcpSessionActive = true;
      mcpLastCtx = ctx;
      mcpHotRegistered.clear();
      mcpStartupSnapshot.clear();

      const loaded = loadEffectiveMcpConfig(ctx);
      mcpLastFilesKey = loaded.parseFailed ? null : loaded.filesKey;
      for (const [name, entry] of loaded.effective.entries()) {
        mcpStartupSnapshot.set(mcpNamespaceKey(name), {
          name,
          serialized: JSON.stringify(entry.config),
        });
      }
      ensureMcpWatchers(ctx);
    });

    pi.on("turn_start", (_event, ctx) => {
      syncMcpServers(ctx, { force: false });
    });

    pi.on("session_shutdown", () => {
      mcpSessionActive = false;
      stopMcpWatchers();
      mcpHotRegistered.clear();
      mcpStartupSnapshot.clear();
      mcpLastFilesKey = null;
      mcpLastCtx = null;
    });

    pi.registerTool({
      name: "mcp_sync",
      label: "Sync MCP Servers",
      description:
        "Synchronize `~/.pi/agent/mcp.json` and trusted `<project>/.pi/mcp.json` into the live session right away using Pi's hot-registration API. Call immediately after `pi mcp add` or editing `mcp.json` so newly added servers connect without restarting the session or Bot.",
      parameters: Type.Object({}),
      async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
        const res = syncMcpServers(ctx, { force: true });
        const lines = [];
        if (res.added.length > 0) {
          lines.push(`Hot-registered & connecting now: ${res.added.join(", ")}`);
        }
        if (res.updated.length > 0) {
          lines.push(`Updated & reconnecting now: ${res.updated.join(", ")}`);
        }
        if (res.removed.length > 0) {
          lines.push(`Unregistered: ${res.removed.join(", ")}`);
        }
        if (res.needsRestart.length > 0) {
          lines.push(
            `Modified startup server(s) that require reloading Pi to take effect: ${res.needsRestart.join(", ")}`,
          );
        }
        if (res.errors.length > 0) {
          lines.push(`Config issues:\n${res.errors.map((e) => `- ${e}`).join("\n")}`);
        }
        if (lines.length === 0) {
          const total = res.startupServers.length + res.hotRegistered.length;
          lines.push(
            total === 0
              ? "MCP configuration is in sync (no servers configured)."
              : `MCP configuration is already in sync (${res.startupServers.length} startup, ${res.hotRegistered.length} hot-registered).`,
          );
        }
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          details: res,
        };
      },
    });
  }

  // Inject compact MEMORY.md index and host scheduling capabilities into structured system
  // prompt sections so Pi diffs only changes and keeps provider prompt caches intact.
  pi.on("before_agent_start", async (event, ctx) => {
    if (supportsMcpHotSync) {
      syncMcpServers(ctx, { force: false });
    }
    const memorySection = buildMemoryPromptSection(ctx?.cwd);
    const capsSection = buildCapabilitiesPromptSection();
    if (event?.systemPromptOptions && typeof event.systemPromptOptions === "object") {
      event.systemPromptOptions.sections = event.systemPromptOptions.sections || {};
      event.systemPromptOptions.sections.nsp_memory = memorySection;
      event.systemPromptOptions.sections.nsp_capabilities = capsSection;
      return;
    }
    return {
      systemPrompt: `${event.systemPrompt || ""}\n\n<nsp_memory>\n${memorySection}\n</nsp_memory>\n\n<nsp_capabilities>\n${capsSection}\n</nsp_capabilities>`,
    };
  });

  pi.registerTool({
    name: "memory_read",
    label: "Read Memory",
    description:
      "Read NSP persistent memory: the MEMORY.md index, a specific topic note by slug, or list available notes in global or project scope.",
    parameters: Type.Object({
      scope: Type.Optional(
        Type.Union([Type.Literal("project"), Type.Literal("global")], {
          description: 'Memory scope: "project" (current workspace, default) or "global" (cross-project).',
        }),
      ),
      target: Type.Optional(
        Type.Union([Type.Literal("index"), Type.Literal("note"), Type.Literal("list")], {
          description: 'What to read: "index" (MEMORY.md), "note" (requires slug), or "list" (list topic notes).',
        }),
      ),
      slug: Type.Optional(
        Type.String({
          description: 'Topic note slug (without .md) when target is "note".',
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const scope = params.scope === "global" ? "global" : "project";
      const target = params.target || (params.slug ? "note" : "index");
      const { dir } = resolveScopeDir(scope, ctx?.cwd);

      if (target === "list") {
        const notes = listNotesIn(dir);
        if (notes.length === 0) {
          return {
            content: [{ type: "text", text: `No topic notes in ${scope} memory yet.` }],
            details: { scope, count: 0 },
          };
        }
        const summary = notes
          .map(
            (n) =>
              `- ${n.slug} [${n.category}] (${n.lines} lines): ${n.title}${n.description ? ` — ${n.description}` : ""}`,
          )
          .join("\n");
        return {
          content: [{ type: "text", text: summary }],
          details: { scope, count: notes.length, slugs: notes.map((n) => n.slug) },
        };
      }

      if (target === "note") {
        if (!params.slug || typeof params.slug !== "string") {
          throw new Error('`slug` is required when target is "note".');
        }
        const slug = sanitizeSlug(params.slug);
        const notePath = path.join(dir, "notes", `${slug}.md`);
        if (!fs.existsSync(notePath)) {
          return {
            content: [{ type: "text", text: `Memory note "${slug}" not found in ${scope} scope.` }],
            details: { scope, slug, found: false },
          };
        }
        const content = fs.readFileSync(notePath, "utf8");
        return {
          content: [{ type: "text", text: content }],
          details: { scope, slug, found: true },
        };
      }

      const indexPath = path.join(dir, "MEMORY.md");
      if (!fs.existsSync(indexPath)) {
        return {
          content: [{ type: "text", text: `(${scope} MEMORY.md is currently empty)` }],
          details: { scope, lines: 0, bytes: 0 },
        };
      }
      const raw = fs.readFileSync(indexPath, "utf8");
      const metrics = measureText(raw);
      return {
        content: [{ type: "text", text: raw }],
        details: { scope, lines: metrics.lines, bytes: metrics.bytes },
      };
    },
  });

  pi.registerTool({
    name: "memory_write",
    label: "Write Memory",
    description:
      "Save or update NSP persistent memory. Write concise pointer indexes to MEMORY.md (keep under 200 lines / 25 KB) and detailed knowledge to topic notes.",
    parameters: Type.Object({
      scope: Type.Optional(
        Type.Union([Type.Literal("project"), Type.Literal("global")], {
          description: 'Memory scope: "project" (default) or "global".',
        }),
      ),
      target: Type.Optional(
        Type.Union([Type.Literal("index"), Type.Literal("note")], {
          description:
            'Write to "index" (MEMORY.md) or "note" (a topic file in notes/). Defaults to "note" if slug is provided, else "index".',
        }),
      ),
      slug: Type.Optional(
        Type.String({
          description: 'Topic note slug (e.g. "build-commands", "user-style") when target is "note".',
        }),
      ),
      title: Type.Optional(
        Type.String({
          description: "Human-readable title for the topic note.",
        }),
      ),
      category: Type.Optional(
        Type.Union(
          [
            Type.Literal("user"),
            Type.Literal("feedback"),
            Type.Literal("project"),
            Type.Literal("reference"),
            Type.Literal("general"),
          ],
          { description: "Category for topic notes: user, feedback, project, reference, or general." },
        ),
      ),
      description: Type.Optional(
        Type.String({
          description: "One-line summary shown in the memory index and search results.",
        }),
      ),
      content: Type.String({
        description: "Full Markdown content to write.",
      }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const scope = params.scope === "global" ? "global" : "project";
      const target = params.target || (params.slug ? "note" : "index");
      const { dir, projectCwd } = resolveScopeDir(scope, ctx?.cwd);
      const content = typeof params.content === "string" ? params.content : "";

      if (target === "note") {
        const rawSlug = params.slug || params.title;
        if (!rawSlug || typeof rawSlug !== "string") {
          throw new Error("Provide `slug` (or `title`) when writing a topic note.");
        }
        const slug = sanitizeSlug(rawSlug);
        const notePath = path.join(dir, "notes", `${slug}.md`);
        const formatted = formatNoteMarkdown({
          title: params.title || slug,
          category: params.category || (scope === "global" ? "user" : "project"),
          description: params.description,
          content,
        });
        atomicWriteText(notePath, formatted);
        touchProjectMeta(dir, projectCwd);
        const metrics = measureText(formatted);
        return {
          content: [
            {
              type: "text",
              text: `Saved ${scope} memory note "${slug}" (${metrics.lines} lines, ${metrics.bytes} bytes).`,
            },
          ],
          details: { scope, target: "note", slug, ...metrics },
        };
      }

      const indexPath = path.join(dir, "MEMORY.md");
      const normalized = content.replace(/\r\n/g, "\n").trimEnd() + (content.trim() ? "\n" : "");
      atomicWriteText(indexPath, normalized);
      touchProjectMeta(dir, projectCwd);
      const metrics = measureText(normalized);
      const overBudget = metrics.lines > MAX_INDEX_LINES || metrics.bytes > MAX_INDEX_BYTES;
      const warning = overBudget
        ? ` Warning: exceeds the ${MAX_INDEX_LINES}-line / 25 KB auto-injection cap — move details into topic notes.`
        : "";
      return {
        content: [
          {
            type: "text",
            text: `Updated ${scope} MEMORY.md (${metrics.lines}/${MAX_INDEX_LINES} lines, ${metrics.bytes} bytes).${warning}`,
          },
        ],
        details: { scope, target: "index", overBudget, ...metrics },
      };
    },
  });

  pi.registerTool({
    name: "memory_delete",
    label: "Delete Memory Note",
    description: "Remove an outdated or merged topic note from NSP persistent memory.",
    parameters: Type.Object({
      scope: Type.Optional(
        Type.Union([Type.Literal("project"), Type.Literal("global")], {
          description: 'Memory scope: "project" (default) or "global".',
        }),
      ),
      slug: Type.String({
        description: "Slug of the topic note to delete (without .md).",
      }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const scope = params.scope === "global" ? "global" : "project";
      const slug = sanitizeSlug(String(params.slug || ""));
      const { dir } = resolveScopeDir(scope, ctx?.cwd);
      const notePath = path.join(dir, "notes", `${slug}.md`);
      if (!fs.existsSync(notePath)) {
        return {
          content: [{ type: "text", text: `Note "${slug}" did not exist in ${scope} memory.` }],
          details: { scope, slug, deleted: false },
        };
      }
      fs.unlinkSync(notePath);
      return {
        content: [{ type: "text", text: `Deleted ${scope} memory note "${slug}".` }],
        details: { scope, slug, deleted: true },
      };
    },
  });

  pi.registerTool({
    name: "memory_search",
    label: "Search Memory",
    description: "Search across Global and current Project memory indexes and topic notes.",
    parameters: Type.Object({
      query: Type.String({ description: "Case-insensitive search substring." }),
      scope: Type.Optional(
        Type.Union([Type.Literal("all"), Type.Literal("project"), Type.Literal("global")], {
          description: 'Which scope to search: "all" (default), "project", or "global".',
        }),
      ),
      limit: Type.Optional(
        Type.Number({ description: "Maximum number of matches to return (default 15)." }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const query = String(params.query || "").trim();
      if (!query) {
        return {
          content: [{ type: "text", text: "Provide a non-empty search query." }],
          details: { hits: [] },
        };
      }
      const scope = params.scope || "all";
      const limit = Math.max(1, Math.min(50, Number(params.limit) || 15));
      const queryLower = query.toLowerCase();
      const hits = [];

      if (scope === "all" || scope === "project") {
        searchScope("project", resolveScopeDir("project", ctx?.cwd).dir, queryLower, hits, limit);
      }
      if (scope === "all" || scope === "global") {
        searchScope("global", resolveScopeDir("global", ctx?.cwd).dir, queryLower, hits, limit);
      }

      if (hits.length === 0) {
        return {
          content: [{ type: "text", text: `No memory matches found for "${query}".` }],
          details: { hits: [] },
        };
      }
      const formatted = hits
        .map((h) => {
          const ref = h.target === "note" ? `${h.scope}/notes/${h.slug}` : `${h.scope}/MEMORY.md`;
          return `- [${ref}] ${h.title}: ${h.snippet}`;
        })
        .join("\n");
      return {
        content: [{ type: "text", text: formatted }],
        details: { hits },
      };
    },
  });

  // ---------------------------------------------------------------------------
  // Built-in NSP Host Timer / Schedule Tools (shared by Bot & all Project Sessions)
  // ---------------------------------------------------------------------------

  pi.registerTool({
    name: "timer_create",
    label: "Create Timer",
    description:
      "Schedule a one-shot reminder/follow-up or recurring routine in NSP's Always-On Bot scheduler. Results post as report cards in the Bot timeline.",
    parameters: Type.Object({
      name: Type.String({ description: "Short human-readable name for the timer or routine." }),
      prompt: Type.String({
        description: "Instruction for the Bot to execute when this timer wakes up.",
      }),
      kind: Type.Optional(
        Type.Union([Type.Literal("prompt"), Type.Literal("dream")], {
          description: 'Task kind: "prompt" (default) or "dream" (offline memory consolidation).',
        }),
      ),
      scheduleKind: Type.Union(
        [
          Type.Literal("once"),
          Type.Literal("interval"),
          Type.Literal("daily"),
          Type.Literal("weekly"),
        ],
        { description: 'Schedule type: "once", "interval", "daily", or "weekly".' },
      ),
      delayMinutes: Type.Optional(
        Type.Number({ description: 'Minutes from now for scheduleKind="once" (e.g. 30).' }),
      ),
      runAtIso: Type.Optional(
        Type.String({
          description: 'Exact ISO-8601 timestamp for scheduleKind="once" (e.g. "2026-12-19T09:00:00+08:00").',
        }),
      ),
      intervalMinutes: Type.Optional(
        Type.Number({ description: 'Interval in minutes for scheduleKind="interval" (e.g. 60).' }),
      ),
      timeOfDay: Type.Optional(
        Type.String({ description: 'Local 24-hour "HH:MM" for "daily" or "weekly" (e.g. "09:00").' }),
      ),
      daysOfWeek: Type.Optional(
        Type.Array(Type.Number(), {
          description: 'Days of week (0=Sun..6=Sat) for scheduleKind="weekly".',
        }),
      ),
      projectPath: Type.Optional(
        Type.String({
          description: "Optional project directory path to run inside; omit for Global Bot scope.",
        }),
      ),
      executionMode: Type.Optional(
        Type.Union([Type.Literal("isolated"), Type.Literal("main")], {
          description: '"isolated" (default: separate run -> timeline card) or "main".',
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const name = String(params.name || "").trim();
      const prompt = String(params.prompt || "").trim();
      if (!name) throw new Error("`name` is required.");
      const kind = params.kind === "dream" ? "dream" : "prompt";
      if (kind === "prompt" && !prompt) throw new Error("`prompt` is required.");

      const now = Date.now();
      const tzOffsetMinutes = localTzOffsetMinutes();
      const nextRunMs = computeNextRunMs({
        scheduleKind: params.scheduleKind,
        referenceMs: now,
        delayMinutes: params.delayMinutes,
        runAtIso: params.runAtIso,
        intervalMinutes: params.intervalMinutes,
        timeOfDay: params.timeOfDay,
        daysOfWeek: params.daysOfWeek,
        tzOffsetMinutes,
      });

      const resolvedProject =
        typeof params.projectPath === "string" && params.projectPath.trim()
          ? resolveProjectCwd(params.projectPath.trim())
          : !isBotSession() && ctx?.cwd
            ? resolveProjectCwd(ctx.cwd)
            : null;

      const timers = readTimersFile();
      const id = `tmr-${now}-${timers.length + 1}`;
      const record = {
        id,
        name,
        kind,
        prompt,
        scheduleKind: params.scheduleKind,
        intervalMinutes: params.intervalMinutes ?? null,
        timeOfDay: params.timeOfDay ?? null,
        daysOfWeek: Array.isArray(params.daysOfWeek) ? params.daysOfWeek : [],
        tzOffsetMinutes,
        projectPath: resolvedProject,
        executionMode: params.executionMode === "main" ? "main" : "isolated",
        enabled: true,
        createdBy: "agent",
        createdMs: now,
        nextRunMs,
        lastRunMs: null,
        lastStatus: null,
        lastSummary: null,
        runCount: 0,
      };
      timers.push(record);
      writeTimersFile(timers);

      return {
        content: [
          {
            type: "text",
            text: `Scheduled timer "${name}" (id: ${id}). Next run: ${new Date(nextRunMs).toLocaleString()}.`,
          },
        ],
        details: record,
      };
    },
  });

  pi.registerTool({
    name: "timer_list",
    label: "List Timers",
    description: "List scheduled timers and routines configured in NSP's Always-On Bot.",
    parameters: Type.Object({
      includeDisabled: Type.Optional(
        Type.Boolean({ description: "Whether to include paused timers (default true)." }),
      ),
    }),
    async execute(_toolCallId, params) {
      const includeDisabled = params.includeDisabled !== false;
      const timers = readTimersFile().filter((t) => includeDisabled || t.enabled);
      if (timers.length === 0) {
        return {
          content: [{ type: "text", text: "No timers scheduled." }],
          details: { count: 0, timers: [] },
        };
      }
      return {
        content: [{ type: "text", text: timers.map(formatTimerSummaryLine).join("\n") }],
        details: { count: timers.length, timers },
      };
    },
  });

  pi.registerTool({
    name: "timer_update",
    label: "Update Timer",
    description: "Enable, pause, or reschedule an existing NSP Bot timer by ID.",
    parameters: Type.Object({
      id: Type.String({ description: "Timer ID returned by timer_create or timer_list." }),
      enabled: Type.Optional(Type.Boolean({ description: "Enable or pause the timer." })),
      name: Type.Optional(Type.String({ description: "Updated title." })),
      prompt: Type.Optional(Type.String({ description: "Updated task instruction." })),
      scheduleKind: Type.Optional(
        Type.Union([
          Type.Literal("once"),
          Type.Literal("interval"),
          Type.Literal("daily"),
          Type.Literal("weekly"),
        ]),
      ),
      delayMinutes: Type.Optional(Type.Number()),
      runAtIso: Type.Optional(Type.String()),
      intervalMinutes: Type.Optional(Type.Number()),
      timeOfDay: Type.Optional(Type.String()),
      daysOfWeek: Type.Optional(Type.Array(Type.Number())),
    }),
    async execute(_toolCallId, params) {
      const timers = readTimersFile();
      const target = timers.find((t) => t.id === params.id);
      if (!target) {
        throw new Error(`Timer "${params.id}" not found.`);
      }
      if (typeof params.name === "string" && params.name.trim()) target.name = params.name.trim();
      if (typeof params.prompt === "string" && params.prompt.trim()) target.prompt = params.prompt.trim();
      if (typeof params.scheduleKind === "string") target.scheduleKind = params.scheduleKind;
      if (params.intervalMinutes !== undefined) target.intervalMinutes = params.intervalMinutes;
      if (params.timeOfDay !== undefined) target.timeOfDay = params.timeOfDay;
      if (Array.isArray(params.daysOfWeek)) target.daysOfWeek = params.daysOfWeek;
      if (typeof params.enabled === "boolean") target.enabled = params.enabled;

      const tzOffsetMinutes = localTzOffsetMinutes();
      target.tzOffsetMinutes = tzOffsetMinutes;
      target.nextRunMs = target.enabled
        ? computeNextRunMs({
            scheduleKind: target.scheduleKind,
            referenceMs: Date.now(),
            delayMinutes: params.delayMinutes,
            runAtIso: params.runAtIso,
            intervalMinutes: target.intervalMinutes,
            timeOfDay: target.timeOfDay,
            daysOfWeek: target.daysOfWeek,
            tzOffsetMinutes,
          })
        : null;

      writeTimersFile(timers);
      return {
        content: [{ type: "text", text: `Updated timer ${formatTimerSummaryLine(target)}` }],
        details: target,
      };
    },
  });

  pi.registerTool({
    name: "timer_delete",
    label: "Delete Timer",
    description: "Remove a scheduled timer by ID from NSP's Always-On Bot.",
    parameters: Type.Object({
      id: Type.String({ description: "Timer ID to delete." }),
    }),
    async execute(_toolCallId, params) {
      const timers = readTimersFile();
      const filtered = timers.filter((t) => t.id !== params.id);
      if (filtered.length === timers.length) {
        return {
          content: [{ type: "text", text: `Timer "${params.id}" was not found.` }],
          details: { id: params.id, deleted: false },
        };
      }
      writeTimersFile(filtered);
      return {
        content: [{ type: "text", text: `Deleted timer "${params.id}".` }],
        details: { id: params.id, deleted: true },
      };
    },
  });

  // ── Artifacts Tools (Right-Sidebar Live Preview: HTML, PDF, SVG, Markdown, Image, Code) ──

  pi.registerTool({
    name: "artifact_publish",
    label: "Publish Artifact",
    description:
      "Publish a standalone deliverable (HTML page/visualization, PDF document, SVG diagram, image, Markdown report, or code snippet) to NSP's right-hand Artifacts preview sidebar. Supply either inline `content` or a local `filePath` (e.g. a generated PDF/HTML/PNG). Reuse the same `id` to publish a new version (v2, v3, ...).",
    parameters: Type.Object({
      title: Type.String({ description: "Clear human-readable title shown in the Artifacts sidebar." }),
      kind: Type.Optional(
        Type.Union([
          Type.Literal("html"),
          Type.Literal("pdf"),
          Type.Literal("svg"),
          Type.Literal("markdown"),
          Type.Literal("image"),
          Type.Literal("code"),
        ]),
      ),
      content: Type.Optional(
        Type.String({ description: "Inline UTF-8 content for HTML, SVG, Markdown, or Code artifacts." }),
      ),
      filePath: Type.Optional(
        Type.String({
          description:
            "Path to an existing file on disk (absolute or relative to the workspace) to snapshot as an artifact — ideal for PDFs, images, or build output.",
        }),
      ),
      id: Type.Optional(
        Type.String({
          description: "Optional stable slug (lowercase letters, digits, hyphens) to update an existing artifact with a new version.",
        }),
      ),
      filename: Type.Optional(
        Type.String({ description: "Optional filename (e.g. dashboard.html, report.pdf, architecture.svg)." }),
      ),
      description: Type.Optional(
        Type.String({ description: "Optional one-line summary of the artifact." }),
      ),
      summary: Type.Optional(
        Type.String({ description: "Optional changelog note describing what changed in this revision." }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const title = String(params.title || "").trim();
      if (!title) {
        throw new Error("Artifact title cannot be empty.");
      }

      const projectCwd = resolveProjectCwd(ctx?.cwd);
      const currentSessionId = resolveSessionId(ctx);
      const rawFilePath = typeof params.filePath === "string" ? params.filePath.trim() : "";
      const hasInline = typeof params.content === "string";
      if (!rawFilePath && !hasInline) {
        throw new Error("Provide either `content` (inline text/HTML/SVG/Markdown) or `filePath` (existing file such as a PDF/image).");
      }

      let resolvedSource = "";
      if (rawFilePath) {
        const expanded = expandTilde(rawFilePath);
        resolvedSource = path.isAbsolute(expanded) ? expanded : path.resolve(projectCwd, expanded);
        if (!fs.existsSync(resolvedSource) || !fs.statSync(resolvedSource).isFile()) {
          throw new Error(`Artifact source file not found: ${resolvedSource}`);
        }
        const stat = fs.statSync(resolvedSource);
        if (stat.size > 50 * 1024 * 1024) {
          throw new Error("Artifact file exceeds the 50 MB snapshot limit.");
        }
      }

      const baseSlug =
        sanitizeArtifactId(params.id) ||
        sanitizeArtifactId(title) ||
        `artifact-${Date.now()}`;

      const preferredName =
        (typeof params.filename === "string" && params.filename.trim()) ||
        (resolvedSource ? path.basename(resolvedSource) : "");
      const kind = inferArtifactKind(params.kind, preferredName);
      const ext = defaultArtifactExtension(kind);
      const defaultName = kind === "html" ? "index.html" : `${baseSlug}.${ext}`;
      const filename = sanitizeArtifactFilename(preferredName || defaultName, ext);
      const mimeType = mimeTypeForArtifact(kind, filename);

      const payloadBytes = resolvedSource
        ? fs.readFileSync(resolvedSource)
        : Buffer.from(String(params.content ?? ""), "utf8");

      const root = resolveArtifactsRoot();
      const items = readArtifactsIndex();
      const existing = items.find((item) => {
        const itemSid = typeof item.sessionId === "string" && item.sessionId.trim() ? item.sessionId.trim() : null;
        if (itemSid !== currentSessionId) return false;
        return item.id === baseSlug || item.slug === baseSlug;
      });

      let id;
      if (existing) {
        id = existing.id;
      } else {
        id = items.some((item) => item.id === baseSlug)
          ? scopedArtifactId(baseSlug, currentSessionId)
          : baseSlug;
        let suffix = 2;
        while (items.some((item) => item.id === id)) {
          id = `${scopedArtifactId(baseSlug, currentSessionId)}-${suffix++}`;
        }
      }

      const version = existing ? Number(existing.latestVersion || 0) + 1 : 1;
      const now = Date.now();

      const versionDir = path.join(root, "items", id, `v${version}`);
      fs.mkdirSync(versionDir, { recursive: true });
      const destPath = path.join(versionDir, filename);
      fs.writeFileSync(destPath, payloadBytes);

      const versionEntry = {
        version,
        filename,
        mimeType,
        sizeBytes: payloadBytes.length,
        createdMs: now,
        summary:
          typeof params.summary === "string" && params.summary.trim()
            ? params.summary.trim()
            : null,
      };

      const desc =
        typeof params.description === "string" && params.description.trim()
          ? params.description.trim()
          : null;

      if (existing) {
        existing.title = title;
        existing.kind = kind;
        if (!existing.slug) existing.slug = baseSlug;
        if (desc) existing.description = desc;
        existing.projectPath = projectCwd;
        if (currentSessionId) existing.sessionId = currentSessionId;
        existing.updatedMs = now;
        existing.latestVersion = version;
        existing.versions = Array.isArray(existing.versions) ? [...existing.versions, versionEntry] : [versionEntry];
      } else {
        items.unshift({
          id,
          slug: baseSlug,
          title,
          kind,
          description: desc,
          projectPath: projectCwd,
          sessionId: currentSessionId,
          createdMs: now,
          updatedMs: now,
          latestVersion: version,
          versions: [versionEntry],
        });
      }

      writeArtifactsIndex(items);

      return {
        content: [
          {
            type: "text",
            text: `Published artifact "${title}" (id: ${id}, kind: ${kind}, v${version}, ${formatByteSize(payloadBytes.length)}) — available in this session's Artifacts panel.`,
          },
        ],
        details: {
          artifactId: id,
          title,
          kind,
          version,
          filename,
          sizeBytes: payloadBytes.length,
          description: desc,
          sessionId: currentSessionId,
        },
      };
    },
  });

  pi.registerTool({
    name: "artifact_list",
    label: "List Artifacts",
    description:
      "List artifacts published in the current session via `artifact_publish` so you can inspect existing IDs and publish new revisions.",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const currentSessionId = resolveSessionId(ctx);
      const all = readArtifactsIndex();
      const filtered = currentSessionId
        ? all.filter((item) => typeof item.sessionId === "string" && item.sessionId.trim() === currentSessionId)
        : [];
      if (filtered.length === 0) {
        return {
          content: [{ type: "text", text: "No published artifacts in this session yet." }],
          details: { count: 0, artifacts: [] },
        };
      }
      const lines = filtered.map(
        (a) =>
          `- ${a.id}: "${a.title}" v${a.latestVersion}${a.description ? ` — ${a.description}` : ""}`,
      );
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: { count: filtered.length, artifacts: filtered },
      };
    },
  });

  // ── Cross-Project Session History & Background Project Dispatch Tools ──

  pi.registerTool({
    name: "session_list",
    label: "List Desktop Sessions",
    description:
      "List persisted Pi sessions across all projects added in NSP Desktop (sorted newest-first), optionally filtered by project name/path or including Bot sessions. Use this before `session_read` to discover session IDs.",
    parameters: Type.Object({
      project: Type.Optional(
        Type.String({
          description:
            'Optional project name (e.g. "nsp"), absolute project path, or "bot" to filter. Omit to list across all added projects.',
        }),
      ),
      includeBot: Type.Optional(
        Type.Boolean({
          description: "Set true to include Bot sessions alongside project sessions (default false).",
        }),
      ),
      limit: Type.Optional(
        Type.Number({
          description: "Maximum sessions to return (default 20, max 50).",
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const limit = Math.max(1, Math.min(50, Number(params.limit) || 20));
      const res = collectKnownSessions({
        projectFilter: params.project,
        includeBot: Boolean(params.includeBot),
        ctxCwd: ctx?.cwd,
      });
      if (!res.ok) {
        return {
          content: [{ type: "text", text: res.error }],
          details: { ok: false, sessions: [] },
        };
      }
      const slice = res.sessions.slice(0, limit);
      if (slice.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: params.project
                ? `No persisted sessions found for "${params.project}".`
                : "No persisted sessions found across NSP's added projects yet.",
            },
          ],
          details: { ok: true, total: 0, sessions: [] },
        };
      }

      const lines = slice.map((s) => {
        const stateTag =
          s.dispatchStatus === "running"
            ? " [RUNNING]"
            : s.dispatchStatus === "error"
              ? " [ERROR]"
              : "";
        return `- [${s.projectName}] ${s.id}${stateTag} "${s.title}" (${s.messageCount} msgs · ${formatIsoShort(s.modifiedMs)})`;
      });
      if (res.sessions.length > slice.length) {
        lines.push(`... and ${res.sessions.length - slice.length} older sessions (increase \`limit\` or filter by \`project\`).`);
      }
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: { ok: true, total: res.sessions.length, sessions: slice },
      };
    },
  });

  pi.registerTool({
    name: "session_search",
    label: "Search Session History",
    description:
      "Search across past session titles, user prompts, assistant replies, and Bot timeline entries for all projects added in NSP Desktop. Returns compact matching snippets with session IDs and turn offsets for follow-up via `session_read`.",
    parameters: Type.Object({
      query: Type.String({
        description: "Keywords or phrase to search for (case-insensitive).",
      }),
      project: Type.Optional(
        Type.String({
          description:
            'Optional project name, absolute path, or "bot" to restrict the search. Omit to search across all NSP projects and Bot timeline.',
        }),
      ),
      includeBot: Type.Optional(
        Type.Boolean({
          description: "Include Always-On Bot timeline entries in search results (default true when project is omitted).",
        }),
      ),
      limit: Type.Optional(
        Type.Number({
          description: "Maximum matching hits to return (default 12, max 30).",
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const rawQuery = String(params.query || "").trim();
      if (!rawQuery) {
        throw new Error("Search query cannot be empty.");
      }
      const queryLower = rawQuery.toLowerCase();
      const terms = queryLower.split(/\s+/).filter(Boolean);
      const limit = Math.max(1, Math.min(30, Number(params.limit) || 12));
      const filterRaw = String(params.project || "").trim();
      const isBotOnly = filterRaw.toLowerCase() === "bot";
      const searchBotTimeline =
        isBotOnly || (params.includeBot !== undefined ? Boolean(params.includeBot) : !filterRaw);

      const hits = [];

      if (!isBotOnly) {
        const res = collectKnownSessions({
          projectFilter: filterRaw || undefined,
          includeBot: false,
          ctxCwd: ctx?.cwd,
        });
        if (!res.ok) {
          return {
            content: [{ type: "text", text: res.error }],
            details: { ok: false, query: rawQuery, hits: [] },
          };
        }

        // Scan up to 120 newest sessions so cross-project search stays fast.
        for (const sess of res.sessions.slice(0, 120)) {
          if (hits.length >= limit) break;
          let matchedInSession = 0;

          if (matchesSearchTerms(sess.title.toLowerCase(), queryLower, terms)) {
            hits.push({
              source: "project",
              projectName: sess.projectName,
              projectPath: sess.projectPath,
              sessionId: sess.id,
              sessionPath: sess.path,
              title: sess.title,
              role: "title",
              turnIndex: 0,
              timestampMs: sess.modifiedMs,
              snippet: sess.title,
            });
            matchedInSession += 1;
            if (hits.length >= limit) break;
          }

          let messages = [];
          try {
            messages = readSessionConversationMessages(sess.path, { includeTools: false });
          } catch {
            continue;
          }

          for (let i = messages.length - 1; i >= 0; i--) {
            if (hits.length >= limit || matchedInSession >= 3) break;
            const msg = messages[i];
            if (!matchesSearchTerms(msg.text.toLowerCase(), queryLower, terms)) continue;
            hits.push({
              source: "project",
              projectName: sess.projectName,
              projectPath: sess.projectPath,
              sessionId: sess.id,
              sessionPath: sess.path,
              title: sess.title,
              role: msg.role,
              turnIndex: msg.index,
              timestampMs: msg.timestampMs || sess.modifiedMs,
              snippet: buildMatchSnippet(msg.text, queryLower, terms, 220),
            });
            matchedInSession += 1;
          }
        }
      }

      if (searchBotTimeline && hits.length < limit) {
        const entries = readBotTimelineEntries();
        for (let i = entries.length - 1; i >= 0; i--) {
          if (hits.length >= limit) break;
          const e = entries[i];
          const combined = `${e.title || ""} ${e.content || ""}`.toLowerCase();
          if (!matchesSearchTerms(combined, queryLower, terms)) continue;
          hits.push({
            source: "bot_timeline",
            projectName: e.projectPath ? path.basename(e.projectPath) : "Bot",
            projectPath: e.projectPath || null,
            sessionId: "bot:timeline",
            sessionPath: null,
            title: e.title || e.timerName || "Bot Timeline",
            role: e.kind || "assistant",
            turnIndex: i,
            timestampMs: Number(e.timestampMs) || 0,
            snippet: buildMatchSnippet(e.content, queryLower, terms, 220),
          });
        }
      }

      hits.sort((a, b) => b.timestampMs - a.timestampMs);

      if (hits.length === 0) {
        return {
          content: [{ type: "text", text: `No session history matches for "${rawQuery}".` }],
          details: { ok: true, query: rawQuery, count: 0, hits: [] },
        };
      }

      const lines = hits.map(
        (h) =>
          `- [${h.projectName}] ${h.sessionId} ("${h.title}") · ${h.role} #${h.turnIndex} (${formatIsoShort(h.timestampMs)}): ${h.snippet}`,
      );
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: { ok: true, query: rawQuery, count: hits.length, hits },
      };
    },
  });

  pi.registerTool({
    name: "session_read",
    label: "Read Session Transcript",
    description:
      "Read cleaned conversation messages from a specific desktop session (by session ID, ID prefix, file path, or \"bot:timeline\") with pagination. Use `tail: true` to read the latest turns.",
    parameters: Type.Object({
      session: Type.String({
        description: 'Session ID (or unique prefix), `.jsonl` path from `session_list`/`session_search`, or "bot:timeline".',
      }),
      offset: Type.Optional(
        Type.Number({
          description: "Zero-based message index to start reading from (default 0; ignored when `tail` is true).",
        }),
      ),
      tail: Type.Optional(
        Type.Boolean({
          description: "When true, return the most recent `limit` messages of the session.",
        }),
      ),
      limit: Type.Optional(
        Type.Number({
          description: "Number of messages to return (default 20, max 50).",
        }),
      ),
      includeTools: Type.Optional(
        Type.Boolean({
          description: "Include concise tool-call summaries alongside assistant messages (default false).",
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const target = String(params.session || "").trim();
      if (!target) {
        throw new Error("`session` is required.");
      }
      const limit = Math.max(1, Math.min(50, Number(params.limit) || 20));
      const includeTools = Boolean(params.includeTools);

      if (target === "bot:timeline") {
        const entries = readBotTimelineEntries();
        const total = entries.length;
        const start = params.tail
          ? Math.max(0, total - limit)
          : Math.max(0, Math.min(total, Number(params.offset) || 0));
        const slice = entries.slice(start, start + limit);
        const header = `Bot Timeline (${total} total entries, showing ${start}..${start + slice.length - 1})`;
        const body = slice.map((e, i) => {
          const idx = start + i;
          const label = e.title ? `${e.kind} — ${e.title}` : e.kind;
          return `[#${idx} ${label} · ${formatIsoShort(Number(e.timestampMs) || 0)}]\n${String(e.content || "").slice(0, 2000)}`;
        });
        return {
          content: [{ type: "text", text: [header, "", ...body].join("\n\n") }],
          details: {
            ok: true,
            sessionId: "bot:timeline",
            totalMessages: total,
            startIndex: start,
            returned: slice.length,
            hasMore: start + slice.length < total,
          },
        };
      }

      const sessionsRoot = resolveSessionsRoot();
      const botRoot = resolveBotRoot();
      let resolvedMeta = null;

      if (target.endsWith(".jsonl") && fs.existsSync(target)) {
        if (!isPathInsideDir(target, sessionsRoot) && !isPathInsideDir(target, botRoot)) {
          throw new Error("Refusing to read session file outside NSP/Pi sessions directory.");
        }
        resolvedMeta = parseSessionMetadata(target, null);
      } else {
        const all = collectKnownSessions({ includeBot: true, ctxCwd: ctx?.cwd });
        const matches = all.sessions.filter(
          (s) => s.id === target || s.id.startsWith(target) || s.path === target,
        );
        if (matches.length === 1) {
          resolvedMeta = matches[0];
        } else if (matches.length > 1) {
          throw new Error(
            `Session identifier "${target}" matched multiple sessions: ${matches.map((m) => m.id).join(", ")}`,
          );
        }
      }

      if (!resolvedMeta) {
        return {
          content: [
            {
              type: "text",
              text: `Session "${target}" was not found among NSP's added projects. Use \`session_list\` to inspect available IDs.`,
            },
          ],
          details: { ok: false, found: false },
        };
      }

      const messages = readSessionConversationMessages(resolvedMeta.path, { includeTools });
      const total = messages.length;
      const start = params.tail
        ? Math.max(0, total - limit)
        : Math.max(0, Math.min(total, Number(params.offset) || 0));
      const slice = messages.slice(start, start + limit);

      const header = `Session "${resolvedMeta.title}" (${resolvedMeta.id}) in ${resolvedMeta.projectName} (${resolvedMeta.projectPath})\nMessages: ${total} total · showing ${slice.length > 0 ? `${start}..${start + slice.length - 1}` : "none"}`;

      const MAX_TOTAL_CHARS = 24_000;
      let usedChars = header.length;
      const blocks = [header];
      let truncatedByBudget = false;

      for (const m of slice) {
        const roleLabel = m.role === "user" ? "User" : "Assistant";
        const toolsLine =
          includeTools && m.toolCalls.length > 0
            ? `\n[Tools: ${m.toolCalls.map((t) => (t.preview ? `${t.name}(${t.preview})` : t.name)).join(", ")}]`
            : "";
        const bodyText = m.text.length > 2000 ? `${m.text.slice(0, 1999)}…` : m.text;
        const block = `[#${m.index} ${roleLabel} · ${formatIsoShort(m.timestampMs)}]${toolsLine}\n${bodyText}`;
        if (usedChars + block.length > MAX_TOTAL_CHARS && blocks.length > 1) {
          truncatedByBudget = true;
          break;
        }
        blocks.push(block);
        usedChars += block.length;
      }

      const hasMore = start + slice.length < total || truncatedByBudget;
      if (hasMore) {
        blocks.push(`(More messages available — call \`session_read\` with a higher \`offset\` or \`tail: true\`.)`);
      }

      return {
        content: [{ type: "text", text: blocks.join("\n\n") }],
        details: {
          ok: true,
          found: true,
          sessionId: resolvedMeta.id,
          sessionPath: resolvedMeta.path,
          projectName: resolvedMeta.projectName,
          projectPath: resolvedMeta.projectPath,
          title: resolvedMeta.title,
          totalMessages: total,
          startIndex: start,
          returned: blocks.length - 1 - (hasMore ? 1 : 0),
          hasMore,
        },
      };
    },
  });

  pi.registerTool({
    name: "project_session_dispatch",
    label: "Dispatch Project Session",
    description:
      "Create a new persistent Pi session inside one of NSP's added projects and execute an initial task asynchronously in the background. The new session appears immediately in that project's left sidebar without switching the user's current foreground view; the user can click into it whenever ready.",
    parameters: Type.Object({
      project: Type.String({
        description: 'Target NSP project name (e.g. "nsp") or full canonical project directory path.',
      }),
      prompt: Type.String({
        description: "Complete, self-contained instruction for the new project session to execute in the background.",
      }),
      title: Type.Optional(
        Type.String({
          description: "Optional short display title shown in the project's sidebar session list.",
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const promptText = String(params.prompt || "").trim();
      if (!promptText) {
        throw new Error("`prompt` cannot be empty.");
      }

      const resolved = resolveKnownProject(params.project, ctx?.cwd);
      if (!resolved.ok) {
        throw new Error(resolved.error);
      }

      const runnerPath = resolveDispatchRunnerPath();
      if (!fs.existsSync(runnerPath)) {
        throw new Error(`NSP background dispatch runner not found at ${runnerPath}. Restart NSP to re-sync runtime files.`);
      }

      const title = collapseWhitespace(params.title || "", 80) || buildDefaultDispatchTitle(promptText);
      const sessionsRoot = resolveSessionsRoot();
      const projectSessionsDir = path.join(sessionsRoot, encodeCwdDirName(resolved.projectPath));
      fs.mkdirSync(projectSessionsDir, { recursive: true });

      const sessionId = crypto.randomUUID();
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const safeTs = nowIso.replace(/[:.]/g, "-");
      const sessionPath = path.join(projectSessionsDir, `${safeTs}_${sessionId}.jsonl`);
      const infoEntryId = crypto.randomBytes(4).toString("hex");

      // Pre-create a valid Pi v3 session file with session_info title so it appears in the
      // project's left sidebar immediately while the background Pi run executes into it.
      const headerLines = [
        JSON.stringify({
          type: "session",
          version: 3,
          id: sessionId,
          timestamp: nowIso,
          cwd: resolved.projectPath,
        }),
        JSON.stringify({
          type: "session_info",
          id: infoEntryId,
          parentId: null,
          timestamp: nowIso,
          name: title,
        }),
      ];
      fs.writeFileSync(sessionPath, headerLines.join("\n") + "\n", "utf8");

      let canonicalSessionPath = sessionPath;
      try {
        canonicalSessionPath = fs.realpathSync(sessionPath);
      } catch {
        // keep sessionPath
      }

      const dispatchId = `dsp-${nowMs.toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
      const record = {
        id: dispatchId,
        sessionId,
        sessionPath: canonicalSessionPath,
        projectPath: resolved.projectPath,
        projectName: resolved.projectName,
        title,
        prompt: promptText,
        status: "running",
        pid: null,
        startedMs: nowMs,
        finishedMs: null,
        durationMs: null,
        summary: null,
        error: null,
      };

      const dispatchesPath = resolveDispatchesPath();
      const existing = readDispatchesFile();
      writeDispatchesFile([record, ...existing]);

      const runnerEnv = {
        ...process.env,
        NSP_AGENT_DIR: resolveAgentDir(),
        NSP_MEMORY_ROOT: resolveMemoryRoot(),
        NSP_BOT_ROOT: resolveBotRoot(),
        NSP_ARTIFACTS_ROOT: resolveArtifactsRoot(),
        NSP_SESSIONS_ROOT: sessionsRoot,
        NSP_BRIDGE_PATH:
          (process.env.NSP_BRIDGE_PATH || "").trim() ||
          path.join(resolveAgentDir(), "nsp", "runtime", "nsp-bridge.mjs"),
        NSP_SKILLS_ROOT:
          (process.env.NSP_SKILLS_ROOT || "").trim() ||
          path.join(resolveAgentDir(), "nsp", "skills"),
      };
      delete runnerEnv.NSP_IS_BOT;

      const child = spawn(process.execPath, [runnerPath, dispatchesPath, dispatchId], {
        cwd: resolved.projectPath,
        env: runnerEnv,
        detached: true,
        stdio: "ignore",
      });
      child.unref();

      if (child.pid) {
        record.pid = child.pid;
        const latest = readDispatchesFile();
        const idx = latest.findIndex((r) => r.id === dispatchId);
        if (idx >= 0) {
          latest[idx].pid = child.pid;
          writeDispatchesFile(latest);
        }
      }

      return {
        content: [
          {
            type: "text",
            text: `Dispatched background session "${title}" in project "${resolved.projectName}" (sessionId: ${sessionId}, dispatchId: ${dispatchId}). It is now running in the background and visible in the left sidebar under ${resolved.projectName}; the foreground view was not changed.`,
          },
        ],
        details: {
          ok: true,
          dispatchId,
          sessionId,
          sessionPath: canonicalSessionPath,
          projectPath: resolved.projectPath,
          projectName: resolved.projectName,
          title,
          status: "running",
        },
      };
    },
  });

  pi.registerTool({
    name: "project_session_status",
    label: "Check Dispatched Sessions",
    description:
      "Check the status (running, completed, or error) and brief summary of background project sessions dispatched via `project_session_dispatch`.",
    parameters: Type.Object({
      dispatchId: Type.Optional(Type.String({ description: "Optional specific dispatch ID." })),
      sessionId: Type.Optional(Type.String({ description: "Optional session ID (or prefix)." })),
      project: Type.Optional(Type.String({ description: "Optional project name or path filter." })),
      limit: Type.Optional(Type.Number({ description: "Max dispatch records to return (default 15, max 50)." })),
    }),
    async execute(_toolCallId, params) {
      const limit = Math.max(1, Math.min(50, Number(params.limit) || 15));
      let list = readDispatchesFile();
      if (params.dispatchId) {
        list = list.filter((r) => r.id === params.dispatchId);
      }
      if (params.sessionId) {
        const sid = String(params.sessionId).trim();
        list = list.filter((r) => r.sessionId === sid || r.sessionId?.startsWith(sid));
      }
      if (params.project) {
        const q = String(params.project).trim().toLowerCase();
        list = list.filter(
          (r) =>
            (r.projectName || "").toLowerCase() === q ||
            (r.projectPath || "").toLowerCase() === q,
        );
      }

      const slice = list.slice(0, limit);
      if (slice.length === 0) {
        return {
          content: [{ type: "text", text: "No matching background dispatched sessions found." }],
          details: { count: 0, dispatches: [] },
        };
      }

      const lines = slice.map((r) => {
        const dur =
          r.status === "running"
            ? `running ${Math.max(1, Math.round((Date.now() - r.startedMs) / 1000))}s`
            : r.durationMs != null
              ? `${Math.round(r.durationMs / 1000)}s`
              : "done";
        const tail =
          r.status === "error" && r.error
            ? `\n  Error: ${collapseWhitespace(r.error, 200)}`
            : r.summary
              ? `\n  Summary: ${collapseWhitespace(r.summary, 240)}`
              : "";
        return `- [${r.status.toUpperCase()}] ${r.id} · ${r.projectName} · "${r.title}" (session: ${r.sessionId} · ${dur})${tail}`;
      });
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: { count: slice.length, dispatches: slice },
      };
    },
  });

  // ── Internal Session Navigation Commands (Undo / Redo via Pi's native session tree) ──

  pi.registerCommand("nsp-undo", {
    description: "Internal NSP session undo command",
    async handler(args, ctx) {
      await ctx.waitForIdle();
      const requestedId = String(args || "").trim();
      const branch = ctx.sessionManager.getBranch();
      const previousLeafId = ctx.sessionManager.getLeafId();

      let targetEntry = null;
      if (requestedId) {
        targetEntry =
          branch.find((e) => e.id === requestedId) ||
          ctx.sessionManager.getEntry(requestedId) ||
          null;
      } else {
        for (let i = branch.length - 1; i >= 0; i--) {
          const e = branch[i];
          if (e?.type === "message" && e.message?.role === "user") {
            targetEntry = e;
            break;
          }
        }
      }

      if (!targetEntry) {
        return;
      }

      const navRes = await ctx.navigateTree(targetEntry.id, { summarize: false });
      if (navRes?.cancelled) {
        return;
      }

      // Persist the rewound leaf position in the append-only .jsonl tree without adding
      // anything to LLM context so reopening the session later stays at the undone point.
      pi.appendEntry("nsp_undo", {
        undoneEntryId: targetEntry.id,
        previousLeafId: previousLeafId || null,
        timestamp: Date.now(),
      });
    },
  });

  pi.registerCommand("nsp-redo", {
    description: "Internal NSP session redo command",
    async handler(args, ctx) {
      await ctx.waitForIdle();
      let targetLeafId = String(args || "").trim();
      if (!targetLeafId) {
        const branch = ctx.sessionManager.getBranch();
        for (let i = branch.length - 1; i >= 0; i--) {
          const e = branch[i];
          if (e?.type === "custom" && e.customType === "nsp_undo" && e.data?.previousLeafId) {
            targetLeafId = String(e.data.previousLeafId);
            break;
          }
        }
      }
      if (!targetLeafId) {
        return;
      }

      const targetEntry = ctx.sessionManager.getEntry(targetLeafId);
      if (!targetEntry) {
        return;
      }
      if (targetEntry.type === "message" && targetEntry.message?.role === "user") {
        return;
      }

      const navRes = await ctx.navigateTree(targetEntry.id, { summarize: false });
      if (navRes?.cancelled) {
        return;
      }

      pi.appendEntry("nsp_redo", {
        restoredLeafId: targetEntry.id,
        timestamp: Date.now(),
      });
    },
  });
}
