#!/usr/bin/env node
// Deterministic mock implementation of `pi --mode rpc` for automated end-to-end testing
// and visual verification across Light & Dark modes.

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

// Support `--version` / `-v` for Runtime inspection & version update E2E tests.
const subcommand = process.argv[2];
if (subcommand === "--version" || subcommand === "-v") {
  const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
  const verFile = path.join(agentDir, "mock-pi-version.txt");
  let ver = "1.8.0";
  try {
    const raw = fs.readFileSync(verFile, "utf8").trim();
    if (raw) ver = raw;
  } catch {
    // default 1.8.0
  }
  process.stdout.write(`${ver}\n`);
  process.exit(0);
}

// Support Pi package CLI subcommands (`install`, `remove`, `uninstall`, `update`) for E2E tests.
if (
  subcommand === "install" ||
  subcommand === "remove" ||
  subcommand === "uninstall" ||
  subcommand === "update"
) {
  const args = process.argv.slice(3);
  const isLocal = args.includes("-l") || args.includes("--local");
  const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
  const settingsDir = isLocal ? path.join(process.cwd(), ".pi") : agentDir;
  const settingsFile = path.join(settingsDir, "settings.json");

  const readSettings = () => {
    try {
      return JSON.parse(fs.readFileSync(settingsFile, "utf8"));
    } catch {
      return {};
    }
  };
  const writeSettings = (obj) => {
    fs.mkdirSync(settingsDir, { recursive: true });
    fs.writeFileSync(settingsFile, JSON.stringify(obj, null, 2) + "\n", "utf8");
  };

  if (subcommand === "update") {
    if (args.includes("--models")) {
      process.stdout.write("Refreshed model catalogs (16 providers)\n");
      process.exit(0);
    }
    if (args.includes("--self") || args.includes("--all") || args.includes("self") || args.includes("pi")) {
      const targetVer = process.env.PI_LATEST_VERSION_OVERRIDE || "1.10.0";
      fs.mkdirSync(agentDir, { recursive: true });
      fs.writeFileSync(path.join(agentDir, "mock-pi-version.txt"), `${targetVer}\n`, "utf8");
      process.stdout.write(`Updated Pi to ${targetVer}\n`);
      process.exit(0);
    }
    process.stdout.write("Packages are already up to date\n");
    process.exit(0);
  }

  const source = args.find((a) => !a.startsWith("-")) || "";
  if (!source) {
    process.stderr.write("Missing package source\n");
    process.exit(1);
  }

  const settings = readSettings();
  const list = Array.isArray(settings.packages) ? settings.packages : [];

  if (subcommand === "install") {
    const exists = list.some((entry) =>
      typeof entry === "string" ? entry === source : entry?.source === source,
    );
    if (!exists) list.push(source);
    settings.packages = list;
    writeSettings(settings);
    if (source.startsWith("npm:")) {
      const pkgSpec = source.slice(4);
      const pkgName = pkgSpec.startsWith("@")
        ? pkgSpec.replace(/^(@[^/]+\/[^@]+)(@.*)?$/, "$1")
        : pkgSpec.split("@")[0];
      const modDir = path.join(settingsDir, "npm", "node_modules", pkgName);
      fs.mkdirSync(modDir, { recursive: true });
      fs.writeFileSync(
        path.join(modDir, "package.json"),
        JSON.stringify({ name: pkgName, version: "1.0.0", description: `Mock ${pkgName} package` }),
        "utf8",
      );
    }
    process.stdout.write(`Installed ${source}\n`);
    process.exit(0);
  }

  // remove / uninstall
  const filtered = list.filter((entry) =>
    typeof entry === "string" ? entry !== source : entry?.source !== source,
  );
  if (filtered.length === list.length) {
    process.stderr.write(`No matching package found for ${source}\n`);
    process.exit(1);
  }
  settings.packages = filtered;
  writeSettings(settings);
  process.stdout.write(`Removed ${source}\n`);
  process.exit(0);
}

// Support Pi official MCP CLI subcommands (`pi mcp list --json`, `login`, `logout`) for E2E tests.
if (subcommand === "mcp") {
  const mcpAction = process.argv[3];
  const rest = process.argv.slice(4);
  const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");

  const loadServersFrom = (filePath, scope) => {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      const map = parsed?.mcpServers && typeof parsed.mcpServers === "object" ? parsed.mcpServers : {};
      return Object.entries(map).map(([name, cfg]) => ({
        name,
        scope,
        source: filePath,
        enabled: cfg?.enabled !== false,
        exposure: cfg?.exposure || "codemode",
        transport: cfg?.url ? `http ${cfg.url}` : `stdio ${cfg?.command || ""}`,
        state: cfg?.enabled === false ? "disabled" : "connected",
        tools: cfg?.enabled === false ? [] : ["search_docs", "read_item", "list_items"],
      }));
    } catch {
      return [];
    }
  };

  if (mcpAction === "list") {
    const globalServers = loadServersFrom(path.join(agentDir, "mcp.json"), "global");
    const projectServers = loadServersFrom(path.join(process.cwd(), ".pi", "mcp.json"), "project");
    const merged = new Map();
    for (const s of globalServers) merged.set(s.name, s);
    for (const s of projectServers) merged.set(s.name, s);
    const list = [...merged.values()];
    if (rest.includes("--json")) {
      process.stdout.write(JSON.stringify({ servers: list, errors: [] }, null, 2) + "\n");
    } else {
      process.stdout.write(list.map((s) => `${s.name}: ${s.state}`).join("\n") + "\n");
    }
    process.exit(0);
  }

  if (mcpAction === "login" || mcpAction === "logout") {
    const serverName = rest.find((a) => !a.startsWith("-")) || "server";
    process.stdout.write(
      mcpAction === "login"
        ? `Signed in to MCP server "${serverName}".\n`
        : `Signed out of MCP server "${serverName}".\n`,
    );
    process.exit(0);
  }

  process.stderr.write(`Unknown mcp subcommand: ${mcpAction || ""}\n`);
  process.exit(1);
}

// Support one-shot `--print` Dream consolidation and Bot Scheduled Runs spawned by Rust.
if (process.argv.includes("--print") || process.argv.includes("-p")) {
  const timerId = process.env.NSP_TIMER_ID || "";
  const timerName = process.env.NSP_TIMER_NAME || "Scheduled Task";
  const dreamScope = process.env.NSP_DREAM_SCOPE || "";
  const agentDir =
    process.env.NSP_AGENT_DIR ||
    process.env.PI_CODING_AGENT_DIR ||
    path.join(os.homedir(), ".pi", "agent");
  const memoryRoot = process.env.NSP_MEMORY_ROOT || path.join(agentDir, "nsp", "memory");
  const projectCwd = process.env.NSP_PROJECT_CWD || process.cwd();
  const encodeCwd = (cwd) => `--${cwd.replace(/^[/\\]+/, "").replace(/[/\\:]/g, "-")}--`;

  // Drain stdin cleanly before writing files / summary.
  let stdinData = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    stdinData += chunk;
  });
  process.stdin.on("end", () => {
    const dispatchId = process.env.NSP_DISPATCH_ID || "";
    const sessFlagIdx = process.argv.indexOf("--session");
    const targetSessionPath =
      sessFlagIdx >= 0 && sessFlagIdx + 1 < process.argv.length
        ? process.argv[sessFlagIdx + 1]
        : "";
    if (dispatchId && targetSessionPath) {
      const promptArg = process.argv[process.argv.length - 1] || "Background task";
      const delayMs = /slow-dispatch/i.test(promptArg) ? 1800 : 250;
      setTimeout(() => {
        let lastId = null;
        try {
          const existing = fs.readFileSync(targetSessionPath, "utf8").trim().split(/\r?\n/);
          for (let i = existing.length - 1; i >= 0; i--) {
            try {
              const parsed = JSON.parse(existing[i]);
              if (parsed?.id && parsed.type !== "session") {
                lastId = parsed.id;
                break;
              }
            } catch {}
          }
        } catch {}
        const now = Date.now();
        const userEntryId = crypto.randomBytes(4).toString("hex");
        const asstEntryId = crypto.randomBytes(4).toString("hex");
        const replyText = `Background task completed in ${path.basename(projectCwd)}: audited RPC retries and verified zero regressions.`;
        const appended = [
          JSON.stringify({
            type: "message",
            id: userEntryId,
            parentId: lastId,
            timestamp: new Date(now).toISOString(),
            message: { role: "user", content: promptArg, timestamp: now },
          }),
          JSON.stringify({
            type: "message",
            id: asstEntryId,
            parentId: userEntryId,
            timestamp: new Date(now + 120).toISOString(),
            message: {
              role: "assistant",
              content: [{ type: "text", text: replyText }],
              provider: "anthropic",
              model: "claude-sonnet-4-5",
              stopReason: "stop",
              timestamp: now + 120,
            },
          }),
        ].join("\n") + "\n";
        fs.appendFileSync(targetSessionPath, appended, "utf8");
        process.stdout.write(`${replyText}\n`);
        process.exit(0);
      }, delayMs);
      return;
    }

    if (timerId && !dreamScope) {
      const promptArg = process.argv[process.argv.length - 1] || "";
      process.stdout.write(
        [
          `### ${timerName} — Completed`,
          "",
          `- Scope: \`${path.basename(projectCwd)}\``,
          `- Instruction: ${promptArg}`,
          "- Result: All checks passed with zero blocking issues.",
          "",
        ].join("\n"),
      );
      process.exit(0);
    }

    const scope = dreamScope || "global";
    const scopeDir =
      scope === "project"
        ? path.join(memoryRoot, "projects", encodeCwd(projectCwd))
        : path.join(memoryRoot, "global");
    const notesDir = path.join(scopeDir, "notes");
    fs.mkdirSync(notesDir, { recursive: true });
    const dreamNotePath = path.join(notesDir, "dream-summary.md");
    fs.writeFileSync(
      dreamNotePath,
      [
        "---",
        'title: "Dream Consolidated Patterns"',
        `category: ${scope === "project" ? "project" : "feedback"}`,
        'description: "Distilled durable takeaways from recent sessions"',
        "updated: 2026-12-18",
        "---",
        "",
        "- Verified build and test workflow remains `nsh check && nsh build && nsh test`.",
        `- Dream pass processed ${stdinData.length} bytes of context.`,
        "",
      ].join("\n"),
      "utf8",
    );

    const indexPath = path.join(scopeDir, "MEMORY.md");
    const existingIndex = fs.existsSync(indexPath) ? fs.readFileSync(indexPath, "utf8").trim() : "";
    const updatedIndex = existingIndex.includes("dream-summary")
      ? existingIndex + "\n"
      : (existingIndex ? existingIndex + "\n" : "# Consolidated Memory\n") +
        "- See `notes/dream-summary.md` for distilled session takeaways.\n";
    fs.writeFileSync(indexPath, updatedIndex, "utf8");

    process.stdout.write(
      "Consolidated recent session signals into `notes/dream-summary.md` and tightened `MEMORY.md`.\n",
    );
    process.exit(0);
  });
  process.stdin.resume();
  await new Promise(() => {});
}

const MODELS = [
  {
    id: "claude-sonnet-4-5",
    name: "Claude Sonnet 4.5",
    provider: "anthropic",
    contextWindow: 200000,
    reasoning: true,
  },
  {
    id: "gemini-3-pro",
    name: "Gemini 3 Pro",
    provider: "google",
    contextWindow: 1000000,
    reasoning: true,
  },
  {
    id: "gpt-5.2",
    name: "GPT-5.2",
    provider: "openai",
    contextWindow: 256000,
    reasoning: true,
  },
];

let sessionCounter = 0;
let entryCounter = 0;
let currentModel = MODELS[0];
let thinkingLevel = "medium";
let isStreaming = false;
let steeringQueue = [];
let followUpQueue = [];
let activeTimers = [];
let currentMessages = [];
let sessionEntries = [];
let sessionName = undefined;
let sessionId = "";
let sessionFile = undefined;
let parentSessionPath = undefined;
let sessionFlushed = false;
let lastEntryId = null;
let toolCalls = 0;
let totalTokens = 0;
let totalCost = 0;

function extractMockText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && typeof b === "object" && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

function getBranchToLeaf(leafId) {
  if (!leafId) return [];
  const byId = new Map();
  for (const e of sessionEntries) {
    if (e && typeof e.id === "string") byId.set(e.id, e);
  }
  const rev = [];
  const seen = new Set();
  let cur = leafId;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const e = byId.get(cur);
    if (!e) break;
    rev.push(e);
    cur = typeof e.parentId === "string" && e.parentId ? e.parentId : null;
  }
  return rev.reverse();
}

function rebuildActiveStateFromLeaf() {
  const branch = getBranchToLeaf(lastEntryId);
  const msgs = [];
  let tc = 0;
  let toks = 0;
  let cst = 0;
  let name = undefined;
  for (const e of branch) {
    if (e.type === "session_info") {
      name = typeof e.name === "string" && e.name.trim() ? e.name.trim() : undefined;
    } else if (e.type === "message" && e.message) {
      msgs.push(e.message);
      if (e.message.role === "assistant") {
        if (Array.isArray(e.message.content)) {
          tc += e.message.content.filter((b) => b?.type === "toolCall").length;
        }
        const u = e.message.usage;
        if (u && typeof u.totalTokens === "number") toks += u.totalTokens;
        if (u?.cost && typeof u.cost.total === "number") cst += u.cost.total;
      }
    }
  }
  currentMessages = msgs;
  toolCalls = tc;
  totalTokens = toks;
  totalCost = cst;
  sessionName = name;
}

function encodeCwdDir(cwd) {
  const trimmed = cwd.replace(/^[/\\]+/, "").replace(/[/\\:]/g, "-");
  return `--${trimmed}--`;
}

function makeFreshSession(parentPath) {
  sessionCounter += 1;
  sessionId = `mock-session-${process.pid}-${sessionCounter}`;
  sessionName = undefined;
  currentMessages = [];
  sessionEntries = [];
  parentSessionPath = parentPath || undefined;
  toolCalls = 0;
  totalTokens = 0;
  totalCost = 0;
  sessionFlushed = false;
  lastEntryId = null;

  const sessionDirFlagIdx = process.argv.indexOf("--session-dir");
  const cliSessionDir =
    sessionDirFlagIdx >= 0 && process.argv[sessionDirFlagIdx + 1]
      ? process.argv[sessionDirFlagIdx + 1]
      : "";
  const sessionRoot = cliSessionDir || process.env.PI_CODING_AGENT_SESSION_DIR;
  if (sessionRoot && sessionRoot.trim().length > 0) {
    const cwd = fs.realpathSync(process.cwd());
    const dir = path.join(sessionRoot, encodeCwdDir(cwd));
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    sessionFile = path.join(dir, `${ts}_${sessionId}.jsonl`);
  } else {
    sessionFile = undefined;
  }
}

function appendJsonl(entry) {
  if (!sessionFile) return;
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
  if (!sessionFlushed) {
    const cwd = fs.realpathSync(process.cwd());
    const header = {
      type: "session",
      version: 3,
      id: sessionId,
      timestamp: new Date().toISOString(),
      cwd,
    };
    if (parentSessionPath) header.parentSession = parentSessionPath;
    fs.writeFileSync(sessionFile, `${JSON.stringify(header)}\n`, "utf8");
    sessionFlushed = true;
  }
  fs.appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`, "utf8");
}

function appendTreeEntry(entry) {
  sessionEntries.push(entry);
  lastEntryId = entry.id;
  appendJsonl(entry);
}

function persistMessage(message) {
  currentMessages.push(message);
  const id = `e${++entryCounter}`;
  appendTreeEntry({
    type: "message",
    id,
    parentId: lastEntryId,
    timestamp: new Date().toISOString(),
    message,
  });
}

function persistSessionName(name) {
  if (!sessionFile || !sessionFlushed) return;
  const id = `e${++entryCounter}`;
  appendTreeEntry({
    type: "session_info",
    id,
    parentId: lastEntryId,
    timestamp: new Date().toISOString(),
    name,
  });
}

function createForkedSessionFromLeaf(targetLeafId, parentPath) {
  const retained = targetLeafId ? getBranchToLeaf(targetLeafId) : [];
  makeFreshSession(parentPath);
  for (const e of retained) {
    if (e.type === "custom" && (e.customType === "nsp_undo" || e.customType === "nsp_redo")) {
      continue;
    }
    const copy = {
      ...e,
      parentId: lastEntryId,
    };
    appendTreeEntry(copy);
  }
  // Ensure header exists on disk even when forking before the very first message.
  if (sessionFile && !sessionFlushed) {
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
    const cwd = fs.realpathSync(process.cwd());
    const header = {
      type: "session",
      version: 3,
      id: sessionId,
      timestamp: new Date().toISOString(),
      cwd,
    };
    if (parentSessionPath) header.parentSession = parentSessionPath;
    fs.writeFileSync(sessionFile, `${JSON.stringify(header)}\n`, "utf8");
    sessionFlushed = true;
  }
  rebuildActiveStateFromLeaf();
}

function loadSessionFromFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error(`Session file not found: ${filePath}`);
  }
  const canonical = fs.realpathSync(filePath);
  const raw = fs.readFileSync(canonical, "utf8");
  const lines = raw.split("\n").map((l) => l.trim()).filter(Boolean);

  let loadedId = `loaded-${++sessionCounter}`;
  let loadedParent = undefined;
  const loadedEntries = [];
  let tailId = null;

  for (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.type === "session") {
      if (typeof entry.id === "string") loadedId = entry.id;
      if (typeof entry.parentSession === "string") loadedParent = entry.parentSession;
      continue;
    }
    if (typeof entry.id === "string") {
      loadedEntries.push(entry);
      tailId = entry.id;
    }
  }

  sessionId = loadedId;
  sessionFile = canonical;
  parentSessionPath = loadedParent;
  sessionFlushed = true;
  sessionEntries = loadedEntries;
  lastEntryId = tailId;
  rebuildActiveStateFromLeaf();
}

makeFreshSession();

function emit(record) {
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

function respond(id, command, data) {
  const payload = { type: "response", command, success: true };
  if (id) payload.id = id;
  if (data !== undefined) payload.data = data;
  emit(payload);
}

function respondError(id, command, error) {
  const payload = { type: "response", command, success: false, error };
  if (id) payload.id = id;
  emit(payload);
}

function clearTimers() {
  for (const t of activeTimers) clearTimeout(t);
  activeTimers = [];
}

function schedule(ms, fn) {
  const t = setTimeout(() => {
    activeTimers = activeTimers.filter((x) => x !== t);
    fn();
  }, ms);
  activeTimers.push(t);
}

let pendingUiHandler = null;

function runAskUserDemoTurn(promptText) {
  isStreaming = true;
  const userMsg = {
    role: "user",
    content: [{ type: "text", text: promptText }],
    timestamp: Date.now(),
  };
  currentMessages.push(userMsg);
  persistMessage(userMsg);

  emit({ type: "agent_start" });
  emit({ type: "turn_start" });
  emit({ type: "message_start", message: userMsg });
  emit({ type: "message_end", message: userMsg });
  emit({
    type: "message_start",
    message: { role: "assistant", content: [], stopReason: "pending", timestamp: Date.now() },
  });

  const questions = [
    {
      header: "Storage",
      question: "Where should configuration be saved?",
      options: [
        { label: "Global config", description: "Share across all projects in ~/.pi/agent/" },
        { label: "Project local", description: "Store inside this repository's .pi/ folder" },
      ],
      multiSelect: false,
    },
    {
      header: "Verification",
      question: "Which checks should run before finishing?",
      options: [
        { label: "Typecheck", description: "Run nsh check and Rust cargo check" },
        { label: "Unit tests", description: "Run Rust and TSX E2E tests" },
        { label: "Visual QA", description: "Capture macOS AppKit screenshots" },
      ],
      multiSelect: true,
    },
  ];

  const answers = [];
  const finishTurn = (cancelled) => {
    pendingUiHandler = null;
    const summaryText = cancelled
      ? "Questionnaire was cancelled by the user."
      : `Proceeding with your choices: **${answers.join(" | ")}**.`;
    emit({
      type: "tool_execution_end",
      toolCallId: "call_ask_1",
      toolName: "ask_user_question",
      result: { content: [{ type: "text", text: summaryText }], details: {} },
      isError: false,
      durationMs: 320,
    });
    emit({
      type: "message_update",
      usage: { input: 900, output: 80, cacheRead: 200, cacheWrite: 0, totalTokens: 1180 },
      assistantMessageEvent: { type: "text_start", contentIndex: 0 },
    });
    emit({
      type: "message_update",
      usage: { input: 900, output: 120, cacheRead: 200, cacheWrite: 0, totalTokens: 1220 },
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: summaryText },
    });
    emit({
      type: "message_update",
      usage: { input: 900, output: 120, cacheRead: 200, cacheWrite: 0, totalTokens: 1220 },
      assistantMessageEvent: { type: "text_end", contentIndex: 0, content: summaryText },
    });
    totalTokens += 1220;
    totalCost += 0.0042;
    isStreaming = false;
    const assistantMsg = {
      role: "assistant",
      provider: currentModel.provider,
      model: currentModel.id,
      content: [
        { type: "toolCall", id: "call_ask_1", name: "ask_user_question", arguments: { questions } },
        { type: "text", text: summaryText },
      ],
      stopReason: "stop",
      timestamp: Date.now(),
    };
    currentMessages.push(assistantMsg);
    persistMessage(assistantMsg);
    emit({ type: "message_end", message: assistantMsg });
    emit({ type: "turn_end", message: assistantMsg, toolResults: [] });
    emit({ type: "agent_end", messages: [userMsg, assistantMsg] });
    emit({ type: "agent_settled" });
  };

  schedule(15, () => {
    toolCalls += 1;
    emit({
      type: "tool_execution_start",
      toolCallId: "call_ask_1",
      toolName: "ask_user_question",
      args: { questions },
    });

    const q1 = questions[0];
    const req1Id = "ask-ui-q1";
    pendingUiHandler = (resp) => {
      if (resp.id !== req1Id) return;
      if (resp.cancelled) {
        finishTurn(true);
        return;
      }
      answers.push(`Q1=${String(resp.value || "")}`);

      // Emit Question 2 (multi-select via rpc-fallback.ts `input` format)
      const q2 = questions[1];
      const req2Id = "ask-ui-q2";
      pendingUiHandler = (resp2) => {
        if (resp2.id !== req2Id) return;
        if (resp2.cancelled) {
          finishTurn(true);
          return;
        }
        answers.push(`Q2=${String(resp2.value || "")}`);
        finishTurn(false);
      };

      const lines = q2.options.map((o, i) => `${i + 1}. ${o.label} — ${o.description}`).join("\n");
      emit({
        type: "extension_ui_request",
        id: req2Id,
        method: "input",
        title: `[${q2.header}] ${q2.question}\n\n${lines}\n\nEnter the numbers of all that apply, comma-separated (e.g. "1,3"). Add "; custom answer" to include your own text, or type only custom text.`,
        placeholder: "1,3; custom answer",
      });
    };

    emit({
      type: "extension_ui_request",
      id: req1Id,
      method: "select",
      title: `[${q1.header}] ${q1.question}`,
      options: [
        ...q1.options.map((o, i) => `${i + 1}. ${o.label} — ${o.description}`),
        `${q1.options.length + 1}. Type something.`,
      ],
    });
  });
}

function runScheduleToolDemoTurn(promptText) {
  isStreaming = true;
  const userMsg = { role: "user", content: promptText, timestamp: Date.now() };
  persistMessage(userMsg);

  emit({ type: "agent_start" });
  emit({ type: "turn_start" });
  emit({ type: "message_start", message: userMsg });
  emit({ type: "message_end", message: userMsg });
  emit({
    type: "message_start",
    message: { role: "assistant", content: [], stopReason: "pending", timestamp: Date.now() },
  });

  const agentDir =
    process.env.NSP_AGENT_DIR ||
    process.env.PI_CODING_AGENT_DIR ||
    path.join(os.homedir(), ".pi", "agent");
  const botRoot = process.env.NSP_BOT_ROOT || path.join(agentDir, "nsp", "bot");
  const timersPath = path.join(botRoot, "timers.json");
  const cwd = process.env.NSP_PROJECT_CWD || process.cwd();

  schedule(15, () => {
    toolCalls += 1;
    emit({
      type: "tool_execution_start",
      toolCallId: "call_timer_1",
      toolName: "timer_create",
      args: {
        name: "CI Watch Follow-up",
        scheduleKind: "once",
        delayMinutes: 45,
        prompt: "Inspect build status and report back.",
      },
    });

    // Persist an agent-created self-set timer directly into timers.json (matching nsp-bridge.mjs).
    fs.mkdirSync(botRoot, { recursive: true });
    let list = [];
    try {
      const parsed = JSON.parse(fs.readFileSync(timersPath, "utf8"));
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      list = [];
    }
    const now = Date.now();
    const timerRecord = {
      id: "tmr-agent-ci-watch",
      name: "CI Watch Follow-up",
      kind: "prompt",
      prompt: "Inspect build status and report back.",
      scheduleKind: "once",
      intervalMinutes: null,
      timeOfDay: null,
      daysOfWeek: [],
      tzOffsetMinutes: -new Date().getTimezoneOffset(),
      projectPath: cwd,
      executionMode: "isolated",
      enabled: true,
      createdBy: "agent",
      createdMs: now,
      nextRunMs: now + 45 * 60_000,
      lastRunMs: null,
      lastStatus: null,
      lastSummary: null,
      runCount: 0,
    };
    list = list.filter((t) => t.id !== timerRecord.id);
    list.push(timerRecord);
    fs.writeFileSync(timersPath, JSON.stringify(list, null, 2) + "\n", "utf8");

    schedule(20, () => {
      emit({
        type: "tool_execution_end",
        toolCallId: "call_timer_1",
        toolName: "timer_create",
        isError: false,
        durationMs: 18,
        result: {
          content: [{ type: "text", text: 'Scheduled timer "CI Watch Follow-up" (id: tmr-agent-ci-watch).' }],
        },
      });
      const reply = 'Scheduled **"CI Watch Follow-up"** via `timer_create`. It will wake the Always-On Bot in 45 minutes.';
      emit({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: reply },
      });
      const assistantMsg = {
        role: "assistant",
        content: [{ type: "text", text: reply }],
        provider: currentModel.provider,
        model: currentModel.id,
        usage: { input: 640, output: 42, cacheRead: 120, cacheWrite: 0, totalTokens: 802 },
        stopReason: "stop",
        timestamp: Date.now(),
      };
      persistMessage(assistantMsg);
      emit({ type: "message_end", message: assistantMsg });
      emit({ type: "turn_end" });
      isStreaming = false;
      emit({ type: "agent_end" });
      emit({ type: "agent_settled" });
    });
  });
}

function buildValidMinimalPdf(titleLine, bodyLine) {
  const esc = (s) => s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  const stream = `BT\n/F1 18 Tf\n54 720 Td\n(${esc(titleLine)}) Tj\n0 -28 Td\n/F1 12 Tf\n(${esc(bodyLine)}) Tj\n0 -20 Td\n(Rendered natively inside NSP's right-hand Artifacts WebView PDF reader.) Tj\nET\n`;
  const objs = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n",
    "4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    `5 0 obj\n<< /Length ${Buffer.byteLength(stream, "utf8")} >>\nstream\n${stream}endstream\nendobj\n`,
  ];
  let out = "%PDF-1.4\n";
  const offsets = [0];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(out, "utf8"));
    out += obj;
  }
  const xrefPos = Buffer.byteLength(out, "utf8");
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) {
    out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(out, "utf8");
}

function runArtifactDemoTurn(promptText) {
  isStreaming = true;
  const agentDir =
    process.env.NSP_AGENT_DIR ||
    process.env.PI_CODING_AGENT_DIR ||
    path.join(os.homedir(), ".pi", "agent");
  const artifactsRoot = process.env.NSP_ARTIFACTS_ROOT || path.join(agentDir, "nsp", "artifacts");
  const indexPath = path.join(artifactsRoot, "index.json");
  const cwd = fs.realpathSync(process.cwd());

  const isPdf = /artifact-pdf-demo/i.test(promptText);
  const isMd = /artifact-md-demo/i.test(promptText);

  const userMsg = { role: "user", content: promptText, timestamp: Date.now() };
  persistMessage(userMsg);
  emit({ type: "agent_start" });
  emit({ type: "turn_start" });
  emit({ type: "message_start", message: userMsg });
  emit({ type: "message_end", message: userMsg });

  schedule(15, () => {
    toolCalls += 1;
    let items = [];
    try {
      const parsed = JSON.parse(fs.readFileSync(indexPath, "utf8"));
      if (Array.isArray(parsed)) items = parsed;
    } catch {
      items = [];
    }

    const baseSlug = isPdf ? "architecture-brief" : isMd ? "release-notes" : "latency-dashboard";
    const title = isPdf
      ? "NSP Architecture Brief"
      : isMd
        ? "Release Notes v0.2"
        : "Latency Dashboard";
    const kind = isPdf ? "pdf" : isMd ? "markdown" : "html";
    const filename = isPdf ? "architecture-brief.pdf" : isMd ? "release-notes.md" : "index.html";
    const mimeType = isPdf
      ? "application/pdf"
      : isMd
        ? "text/markdown; charset=utf-8"
        : "text/html; charset=utf-8";
    const currentSid = sessionId || null;
    const existing = items.find((item) => {
      const itemSid = typeof item.sessionId === "string" && item.sessionId.trim() ? item.sessionId.trim() : null;
      if (itemSid !== currentSid) return false;
      return item.id === baseSlug || item.slug === baseSlug;
    });

    const sessionShortTag = (sid) => {
      let hash = 0x811c9dc5;
      const bytes = Buffer.from(String(sid || ""), "utf8");
      for (let i = 0; i < bytes.length; i++) {
        hash ^= bytes[i];
        hash = Math.imul(hash, 0x01000193) >>> 0;
      }
      return hash.toString(16).padStart(8, "0");
    };

    let id;
    if (existing) {
      id = existing.id;
    } else {
      id = items.some((item) => item.id === baseSlug)
        ? `${baseSlug.slice(0, 55)}-${sessionShortTag(currentSid)}`
        : baseSlug;
    }

    const version = existing ? Number(existing.latestVersion || 0) + 1 : 1;
    const now = Date.now();

    const payloadBytes = isPdf
      ? buildValidMinimalPdf("NSP Architecture Brief", "Native Shell for Pi — Local RPC, Memory & Artifacts")
      : isMd
        ? Buffer.from(
            `# Release Notes v0.2\n\n- Added right-side **Artifacts** preview sidebar.\n- Supports live **HTML**, native **PDF**, **SVG**, **Markdown**, and **Code**.\n`,
            "utf8",
          )
        : Buffer.from(
            `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${title} v${version}</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; margin: 0; padding: 24px; background: #fff; color: #171717; }
  h1 { font-size: 16px; margin: 0 0 16px; display: flex; justify-content: space-between; align-items: center; }
  .tag { font-size: 11px; padding: 2px 6px; border: 1px solid #d4d4d4; }
  .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin-bottom: 18px; }
  .card { border: 1px solid #e5e5e5; background: #fafafa; padding: 12px; }
  .label { font-size: 10px; text-transform: uppercase; letter-spacing: 0.08em; color: #737373; }
  .val { font-size: 20px; font-weight: 700; margin-top: 6px; }
  .row { margin: 10px 0; }
  .bar-track { height: 10px; background: #ebebeb; margin-top: 4px; }
  .bar-fill { height: 100%; background: #2563eb; }
  @media (prefers-color-scheme: dark) {
    body { background: #0a0a0a; color: #f5f5f5; }
    .tag { border-color: #3a3a3a; }
    .card { border-color: #262626; background: #141414; }
    .label { color: #a3a3a3; }
    .bar-track { background: #262626; }
  }
</style>
</head>
<body>
  <h1><span>Latency Dashboard</span><span class="tag">v${version}</span></h1>
  <div class="grid">
    <div class="card"><div class="label">P50 RPC</div><div class="val">${version > 1 ? "12ms" : "18ms"}</div></div>
    <div class="card"><div class="label">P99 RPC</div><div class="val">${version > 1 ? "34ms" : "49ms"}</div></div>
    <div class="card"><div class="label">Cache Hit</div><div class="val">${version > 1 ? "94%" : "88%"}</div></div>
  </div>
  <div class="row"><div class="label">Anthropic Prompt Cache</div><div class="bar-track"><div class="bar-fill" style="width:${version > 1 ? 94 : 88}%"></div></div></div>
  <div class="row"><div class="label">Local Bridge Execution</div><div class="bar-track"><div class="bar-fill" style="width:98%;background:#16a34a"></div></div></div>
</body>
</html>`,
            "utf8",
          );

    const callId = `call_artifact_${Date.now()}_${version}`;
    emit({
      type: "tool_execution_start",
      toolCallId: callId,
      toolName: "artifact_publish",
      args: { id: baseSlug, title, kind, filename },
    });

    const versionDir = path.join(artifactsRoot, "items", id, `v${version}`);
    fs.mkdirSync(versionDir, { recursive: true });
    fs.writeFileSync(path.join(versionDir, filename), payloadBytes);

    const versionEntry = {
      version,
      filename,
      mimeType,
      sizeBytes: payloadBytes.length,
      createdMs: now,
      summary: version > 1 ? "Optimized p99 metrics" : "Initial publish",
    };

    if (existing) {
      existing.title = title;
      existing.kind = kind;
      if (!existing.slug) existing.slug = baseSlug;
      existing.projectPath = cwd;
      if (currentSid) existing.sessionId = currentSid;
      existing.updatedMs = now;
      existing.latestVersion = version;
      existing.versions = [...(existing.versions || []), versionEntry];
    } else {
      items.unshift({
        id,
        slug: baseSlug,
        title,
        kind,
        description: isPdf
          ? "Single-page architecture summary PDF"
          : isMd
            ? "Changelog summary"
            : "Live interactive RPC latency breakdown",
        projectPath: cwd,
        sessionId: currentSid,
        createdMs: now,
        updatedMs: now,
        latestVersion: version,
        versions: [versionEntry],
      });
    }
    fs.mkdirSync(artifactsRoot, { recursive: true });
    fs.writeFileSync(indexPath, JSON.stringify(items, null, 2) + "\n", "utf8");

    const sizeLabel =
      payloadBytes.length < 1024
        ? `${payloadBytes.length} B`
        : `${(payloadBytes.length / 1024).toFixed(1)} KB`;
    const resultLine = `Published artifact "${title}" (id: ${id}, kind: ${kind}, v${version}, ${sizeLabel}) — available in this session's Artifacts panel.`;

    schedule(20, () => {
      emit({
        type: "tool_execution_end",
        toolCallId: callId,
        toolName: "artifact_publish",
        isError: false,
        durationMs: 14,
        result: {
          content: [{ type: "text", text: resultLine }],
          details: {
            artifactId: id,
            title,
            kind,
            version,
            filename,
            sizeBytes: payloadBytes.length,
            sessionId: currentSid,
          },
        },
      });
      const reply = `Published **${title}** (\`v${version}\`) to this session's Artifacts list.`;
      emit({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: reply },
      });
      const toolCallMsg = {
        role: "assistant",
        content: [{ type: "toolCall", id: callId, name: "artifact_publish", arguments: { id: baseSlug, title, kind, filename } }],
        provider: currentModel.provider,
        model: currentModel.id,
        stopReason: "toolUse",
        timestamp: Date.now(),
      };
      const toolResultMsg = {
        role: "toolResult",
        toolCallId: callId,
        toolName: "artifact_publish",
        content: [{ type: "text", text: resultLine }],
        isError: false,
        timestamp: Date.now(),
      };
      const assistantMsg = {
        role: "assistant",
        content: [{ type: "text", text: reply }],
        provider: currentModel.provider,
        model: currentModel.id,
        usage: { input: 520, output: 38, cacheRead: 100, cacheWrite: 0, totalTokens: 658 },
        stopReason: "stop",
        timestamp: Date.now(),
      };
      persistMessage(toolCallMsg);
      persistMessage(toolResultMsg);
      persistMessage(assistantMsg);
      emit({ type: "message_end", message: assistantMsg });
      emit({ type: "turn_end" });
      isStreaming = false;
      emit({ type: "agent_end" });
      emit({ type: "agent_settled" });
    });
  });
}

function runDispatchDemoTurn(promptText) {
  isStreaming = true;
  const callId = `tc-dispatch-${Date.now()}`;
  const isSlow = /slow-dispatch/i.test(promptText);
  const title = isSlow ? "Live Background Audit" : "Background RPC Audit";
  const agentDir =
    process.env.NSP_AGENT_DIR ||
    process.env.PI_CODING_AGENT_DIR ||
    path.join(os.homedir(), ".pi", "agent");
  const botRoot = process.env.NSP_BOT_ROOT || path.join(agentDir, "nsp", "bot");
  const sessionsRoot =
    process.env.NSP_SESSIONS_ROOT ||
    process.env.PI_CODING_AGENT_SESSION_DIR ||
    path.join(agentDir, "sessions");
  const runnerPath = path.join(agentDir, "nsp", "runtime", "nsp-dispatch-runner.mjs");

  let knownProjects = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(agentDir, "nsp", "projects.json"), "utf8"));
    if (Array.isArray(parsed?.projects)) knownProjects = parsed.projects;
  } catch {}
  if (knownProjects.length === 0 && process.env.NSP_KNOWN_PROJECTS) {
    try {
      const parsed = JSON.parse(process.env.NSP_KNOWN_PROJECTS);
      if (Array.isArray(parsed)) knownProjects = parsed;
    } catch {}
  }
  const targetProject = knownProjects[0] || cwd;
  const projectName = path.basename(targetProject) || "project";
  const taskPrompt = isSlow
    ? "Run slow-dispatch full audit of RPC retry behavior and summarize findings."
    : "Audit RPC retry timeouts and verify zero regressions.";

  schedule(15, () => {
    emit({
      type: "tool_execution_start",
      toolCallId: callId,
      toolName: "project_session_dispatch",
      args: { project: projectName, title, prompt: taskPrompt },
    });

    const encoded = `--${targetProject.replace(/^[/\\]+/, "").replace(/[/\\:]/g, "-")}--`;
    const projSessDir = path.join(sessionsRoot, encoded);
    fs.mkdirSync(projSessDir, { recursive: true });
    const sessionId = crypto.randomUUID();
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const safeTs = nowIso.replace(/[:.]/g, "-");
    const sessPath = path.join(projSessDir, `${safeTs}_${sessionId}.jsonl`);
    const infoId = crypto.randomBytes(4).toString("hex");
    fs.writeFileSync(
      sessPath,
      [
        JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: nowIso, cwd: targetProject }),
        JSON.stringify({ type: "session_info", id: infoId, parentId: null, timestamp: nowIso, name: title }),
      ].join("\n") + "\n",
      "utf8",
    );
    let canonSessPath = sessPath;
    try {
      canonSessPath = fs.realpathSync(sessPath);
    } catch {}

    const dispatchId = `dsp-${nowMs.toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
    const dispatchesPath = path.join(botRoot, "dispatches.json");
    let existing = [];
    try {
      const parsed = JSON.parse(fs.readFileSync(dispatchesPath, "utf8"));
      if (Array.isArray(parsed)) existing = parsed;
    } catch {}
    const rec = {
      id: dispatchId,
      sessionId,
      sessionPath: canonSessPath,
      projectPath: targetProject,
      projectName,
      title,
      prompt: taskPrompt,
      status: "running",
      pid: null,
      startedMs: nowMs,
      finishedMs: null,
      durationMs: null,
      summary: null,
      error: null,
    };
    fs.mkdirSync(path.dirname(dispatchesPath), { recursive: true });
    fs.writeFileSync(dispatchesPath, JSON.stringify([rec, ...existing], null, 2) + "\n", "utf8");

    const runnerEnv = { ...process.env };
    delete runnerEnv.NSP_IS_BOT;
    const child = spawn(process.execPath, [runnerPath, dispatchesPath, dispatchId], {
      cwd: targetProject,
      env: runnerEnv,
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    if (child.pid) {
      rec.pid = child.pid;
      fs.writeFileSync(dispatchesPath, JSON.stringify([rec, ...existing], null, 2) + "\n", "utf8");
    }

    const resultLine = `Dispatched background session "${title}" in project "${projectName}" (sessionId: ${sessionId}, dispatchId: ${dispatchId}).`;
    schedule(25, () => {
      emit({
        type: "tool_execution_end",
        toolCallId: callId,
        toolName: "project_session_dispatch",
        isError: false,
        durationMs: 18,
        result: {
          content: [{ type: "text", text: resultLine }],
          details: {
            ok: true,
            dispatchId,
            sessionId,
            sessionPath: canonSessPath,
            projectPath: targetProject,
            projectName,
            title,
            status: "running",
          },
        },
      });
      const reply = `Dispatched **${title}** to \`${projectName}\` in the background. You can watch it in the left sidebar and open it whenever you're ready.`;
      emit({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: reply },
      });
      const assistantMsg = {
        role: "assistant",
        content: [{ type: "text", text: reply }],
        provider: currentModel.provider,
        model: currentModel.id,
        usage: { input: 420, output: 36, cacheRead: 100, cacheWrite: 0, totalTokens: 556 },
        stopReason: "stop",
        timestamp: Date.now(),
      };
      persistMessage(assistantMsg);
      emit({ type: "message_end", message: assistantMsg });
      emit({ type: "turn_end" });
      isStreaming = false;
      emit({ type: "agent_end" });
      emit({ type: "agent_settled" });
    });
  });
}

function runDemoTurn(promptText, images = []) {
  if (/ask-demo/i.test(promptText)) {
    runAskUserDemoTurn(promptText);
    return;
  }
  if (/dispatch-demo/i.test(promptText)) {
    runDispatchDemoTurn(promptText);
    return;
  }
  if (/schedule-demo/i.test(promptText)) {
    runScheduleToolDemoTurn(promptText);
    return;
  }
  if (/artifact-(?:pdf-|md-)?demo/i.test(promptText)) {
    runArtifactDemoTurn(promptText);
    return;
  }
  isStreaming = true;
  const slowMode = promptText.toLowerCase().includes("slow");
  const validImages = Array.isArray(images)
    ? images.filter((i) => i && typeof i === "object" && i.type === "image" && typeof i.data === "string")
    : [];
  const userContent =
    validImages.length > 0
      ? [{ type: "text", text: promptText }, ...validImages]
      : promptText;
  const userMsg = { role: "user", content: userContent, timestamp: Date.now() };
  persistMessage(userMsg);
  if (sessionName) {
    persistSessionName(sessionName);
  }

  emit({ type: "agent_start" });
  emit({ type: "turn_start" });
  emit({ type: "message_start", message: userMsg });
  emit({ type: "message_end", message: userMsg });
  emit({
    type: "message_start",
    message: { role: "assistant", content: [], stopReason: "pending", timestamp: Date.now() },
  });

  const step = slowMode ? 220 : 15;

  schedule(step, () => {
    emit({
      type: "message_update",
      usage: { input: 840, output: 24, cacheRead: 320, cacheWrite: 0, totalTokens: 1184 },
      assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
    });
    emit({
      type: "message_update",
      usage: { input: 840, output: 42, cacheRead: 320, cacheWrite: 0, totalTokens: 1202 },
      assistantMessageEvent: {
        type: "thinking_delta",
        contentIndex: 0,
        delta: "Checking project structure and validating the requested edit before responding.",
      },
    });
    emit({
      type: "message_update",
      usage: { input: 840, output: 48, cacheRead: 320, cacheWrite: 0, totalTokens: 1208 },
      assistantMessageEvent: {
        type: "thinking_end",
        contentIndex: 0,
        content: "Checking project structure and validating the requested edit before responding.",
      },
    });
  });

  schedule(step * 2, () => {
    toolCalls += 1;
    emit({
      type: "tool_execution_start",
      toolCallId: "call_bash_1",
      toolName: "bash",
      args: { command: "git status -sb" },
    });
  });

  schedule(step * 3, () => {
    emit({
      type: "tool_execution_update",
      toolCallId: "call_bash_1",
      toolName: "bash",
      args: { command: "git status -sb" },
      partialResult: { content: [{ type: "text", text: "## main\n M App.tsx\n" }], details: {} },
    });
  });

  schedule(step * 4, () => {
    emit({
      type: "tool_execution_end",
      toolCallId: "call_bash_1",
      toolName: "bash",
      result: {
        content: [{ type: "text", text: "## main\n M App.tsx\n M src/store/session.ts\n" }],
        details: {},
      },
      isError: false,
      durationMs: 42,
    });
  });

  schedule(step * 5, () => {
    toolCalls += 1;
    emit({
      type: "tool_execution_start",
      toolCallId: "call_edit_2",
      toolName: "edit",
      args: {
        path: "src/config.ts",
        oldText: "export const TIMEOUT_MS = 10000;\nexport const RETRIES = 1;",
        newText: "export const TIMEOUT_MS = 30000;\nexport const RETRIES = 3;",
      },
    });
  });

  schedule(step * 6, () => {
    emit({
      type: "tool_execution_end",
      toolCallId: "call_edit_2",
      toolName: "edit",
      result: { content: [{ type: "text", text: "Applied edit to src/config.ts" }], details: {} },
      isError: false,
      durationMs: 18,
    });
  });

  const imageSummaryLine =
    validImages.length > 0
      ? `- Inspected ${validImages.length} attached image(s) (${validImages.map((i) => i.mimeType || "image/png").join(", ")})`
      : null;

  const finalMarkdown = [
    `I inspected the workspace and updated \`src/config.ts\` for **${promptText}**.`,
    "",
    "### Summary",
    ...(imageSummaryLine ? [imageSummaryLine] : []),
    "- Verified repository state with `git status -sb`",
    "- Increased default RPC timeout to `30000ms` and retries to `3`",
    "",
    "```ts",
    "export const TIMEOUT_MS = 30000;",
    "export const RETRIES = 3;",
    "```",
  ].join("\n");

  schedule(step * 7, () => {
    emit({
      type: "message_update",
      usage: { input: 1120, output: 140, cacheRead: 480, cacheWrite: 0, totalTokens: 1740 },
      assistantMessageEvent: { type: "text_start", contentIndex: 1 },
    });
    emit({
      type: "message_update",
      usage: { input: 1120, output: 190, cacheRead: 480, cacheWrite: 0, totalTokens: 1790 },
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 1,
        delta: finalMarkdown.slice(0, 80),
      },
    });
  });

  schedule(step * 8, () => {
    emit({
      type: "message_update",
      usage: { input: 1120, output: 240, cacheRead: 480, cacheWrite: 0, totalTokens: 1840 },
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 1,
        delta: finalMarkdown.slice(80),
      },
    });
    emit({
      type: "message_update",
      usage: { input: 1120, output: 260, cacheRead: 480, cacheWrite: 0, totalTokens: 1860 },
      assistantMessageEvent: { type: "text_end", contentIndex: 1, content: finalMarkdown },
    });
  });

  schedule(slowMode ? 12000 : step * 9, () => {
    totalTokens += 1860;
    totalCost += 0.0084;
    isStreaming = false;
    const assistantMsg = {
      role: "assistant",
      provider: currentModel.provider,
      model: currentModel.id,
      content: [
        {
          type: "thinking",
          thinking: "Checking project structure and validating the requested edit before responding.",
        },
        {
          type: "toolCall",
          id: "call_bash_1",
          name: "bash",
          arguments: { command: "git status -sb" },
        },
        {
          type: "toolCall",
          id: "call_edit_2",
          name: "edit",
          arguments: {
            path: "src/config.ts",
            oldText: "export const TIMEOUT_MS = 10000;\nexport const RETRIES = 1;",
            newText: "export const TIMEOUT_MS = 30000;\nexport const RETRIES = 3;",
          },
        },
        { type: "text", text: finalMarkdown },
      ],
      stopReason: "stop",
      usage: {
        input: 1120,
        output: 260,
        cacheRead: 480,
        cacheWrite: 0,
        totalTokens: 1860,
        cost: { total: 0.0084 },
      },
      timestamp: Date.now(),
    };
    persistMessage(assistantMsg);
    persistMessage({
      role: "toolResult",
      toolCallId: "call_bash_1",
      toolName: "bash",
      content: [{ type: "text", text: "## main\n M App.tsx\n M src/store/session.ts\n" }],
      isError: false,
      timestamp: Date.now(),
    });
    persistMessage({
      role: "toolResult",
      toolCallId: "call_edit_2",
      toolName: "edit",
      content: [{ type: "text", text: "Applied edit to src/config.ts" }],
      isError: false,
      timestamp: Date.now(),
    });

    emit({ type: "message_end", message: assistantMsg });
    emit({ type: "agent_end", messages: [], willRetry: false });
    emit({ type: "agent_settled", aborted: false });
  });
}

function handleCommand(cmd) {
  const id = typeof cmd.id === "string" ? cmd.id : undefined;
  const type = cmd.type;

  switch (type) {
    case "get_state": {
      const userCount = currentMessages.filter((m) => m.role === "user").length;
      const asstCount = currentMessages.filter((m) => m.role === "assistant").length;
      const data = {
        model: currentModel,
        thinkingLevel,
        isStreaming,
        isCompacting: false,
        steeringMode: "one-at-a-time",
        followUpMode: "one-at-a-time",
        sessionId,
        autoCompactionEnabled: true,
        messageCount: userCount + asstCount,
        pendingMessageCount: steeringQueue.length + followUpQueue.length,
      };
      if (sessionFile) data.sessionFile = sessionFile;
      if (sessionName) data.sessionName = sessionName;
      respond(id, type, data);
      break;
    }

    case "get_messages":
      respond(id, type, { messages: currentMessages });
      break;

    case "get_entries": {
      let entries = sessionEntries;
      if (cmd.since !== undefined) {
        const idx = sessionEntries.findIndex((e) => e.id === cmd.since);
        if (idx === -1) {
          respondError(id, type, `Entry not found: ${cmd.since}`);
          return;
        }
        entries = sessionEntries.slice(idx + 1);
      }
      respond(id, type, { entries, leafId: lastEntryId });
      break;
    }

    case "get_fork_messages": {
      const messages = sessionEntries
        .filter((e) => e.type === "message" && e.message?.role === "user")
        .map((e) => ({ entryId: e.id, text: extractMockText(e.message.content) }))
        .filter((m) => m.text);
      respond(id, type, { messages });
      break;
    }

    case "fork": {
      const target = sessionEntries.find((e) => e.id === cmd.entryId);
      if (!target || target.type !== "message" || target.message?.role !== "user") {
        respondError(id, type, "Invalid entry ID for forking");
        return;
      }
      const selectedText = extractMockText(target.message.content);
      const prevFile = sessionFile;
      createForkedSessionFromLeaf(target.parentId || null, prevFile);
      respond(id, type, { text: selectedText, cancelled: false });
      break;
    }

    case "clone": {
      if (!lastEntryId) {
        respondError(id, type, "Cannot clone session: no current entry selected");
        return;
      }
      const prevFile = sessionFile;
      createForkedSessionFromLeaf(lastEntryId, prevFile);
      respond(id, type, { cancelled: false });
      break;
    }

    case "get_available_models":
      respond(id, type, { models: MODELS });
      break;

    case "get_available_thinking_levels":
      respond(id, type, { levels: ["off", "low", "medium", "high"] });
      break;

    case "get_commands":
      respond(id, type, {
        commands: [
          {
            name: "mcp",
            description: "Inspect and manage MCP servers",
            source: "extension",
            sourceInfo: { source: "builtin", scope: "user" },
          },
          {
            name: "fix-tests",
            description: "Run failing unit tests and fix regressions",
            source: "prompt",
            sourceInfo: { source: "local", scope: "project" },
          },
          {
            name: "skill:audit",
            description: "Run security and quality audit skill",
            source: "skill",
            sourceInfo: { source: "local", scope: "user" },
          },
        ],
      });
      break;

    case "get_session_stats": {
      const userMessages = currentMessages.filter((m) => m.role === "user").length;
      const assistantMessages = currentMessages.filter((m) => m.role === "assistant").length;
      const data = {
        sessionId,
        userMessages,
        assistantMessages,
        toolCalls,
        toolResults: toolCalls,
        totalMessages: currentMessages.length,
        tokens: {
          input: Math.round(totalTokens * 0.65),
          output: Math.round(totalTokens * 0.15),
          cacheRead: Math.round(totalTokens * 0.2),
          cacheWrite: 0,
          total: totalTokens,
        },
        cost: totalCost,
        contextUsage: {
          tokens: totalTokens,
          contextWindow: currentModel.contextWindow,
          percent: Math.min(100, Math.round((totalTokens / currentModel.contextWindow) * 1000) / 10),
        },
      };
      if (sessionFile) data.sessionFile = sessionFile;
      respond(id, type, data);
      break;
    }

    case "set_model": {
      const found = MODELS.find((m) => m.provider === cmd.provider && m.id === cmd.modelId);
      if (!found) {
        respondError(id, type, `Model not found: ${cmd.provider}/${cmd.modelId}`);
        return;
      }
      currentModel = found;
      respond(id, type, currentModel);
      break;
    }

    case "set_thinking_level":
      thinkingLevel = String(cmd.level || "off");
      respond(id, type);
      emit({ type: "thinking_level_changed", level: thinkingLevel });
      break;

    case "set_session_name": {
      const next = typeof cmd.name === "string" ? cmd.name.trim() : "";
      sessionName = next || undefined;
      persistSessionName(next);
      respond(id, type);
      emit({ type: "session_info_changed", name: sessionName ?? null });
      break;
    }

    case "switch_session": {
      clearTimers();
      isStreaming = false;
      steeringQueue = [];
      followUpQueue = [];
      const targetPath = String(cmd.sessionPath || "");
      const finishSwitch = () => {
        try {
          loadSessionFromFile(targetPath);
          respond(id, type, { cancelled: false });
        } catch (err) {
          respondError(id, type, err.message);
        }
      };
      const envDelay = Number(process.env.MOCK_PI_SWITCH_DELAY_MS || "0");
      let delayMs = Number.isFinite(envDelay) && envDelay > 0 ? envDelay : 0;
      if (delayMs === 0 && targetPath && fs.existsSync(targetPath)) {
        try {
          const preview = fs.readFileSync(targetPath, "utf8");
          if (preview.includes("delayed-switch")) delayMs = 250;
        } catch {
          // Ignore preview read errors
        }
      }
      if (delayMs > 0) {
        schedule(delayMs, finishSwitch);
      } else {
        finishSwitch();
      }
      break;
    }

    case "prompt": {
      const msgText = String(cmd.message || "").trim();
      if (msgText === "/nsp-undo" || msgText.startsWith("/nsp-undo ")) {
        const reqId = msgText.slice("/nsp-undo".length).trim();
        const branch = getBranchToLeaf(lastEntryId);
        const prevLeaf = lastEntryId;
        let target = null;
        if (reqId) {
          target = branch.find((e) => e.id === reqId) || sessionEntries.find((e) => e.id === reqId) || null;
        } else {
          for (let i = branch.length - 1; i >= 0; i--) {
            if (branch[i].type === "message" && branch[i].message?.role === "user") {
              target = branch[i];
              break;
            }
          }
        }
        if (target) {
          const newLeaf =
            target.type === "message" && target.message?.role === "user"
              ? target.parentId || null
              : target.id;
          lastEntryId = newLeaf;
          const undoMarkerId = `e${++entryCounter}`;
          appendTreeEntry({
            type: "custom",
            customType: "nsp_undo",
            data: { undoneEntryId: target.id, previousLeafId: prevLeaf },
            id: undoMarkerId,
            parentId: newLeaf,
            timestamp: new Date().toISOString(),
          });
          rebuildActiveStateFromLeaf();
        }
        respond(id, type, { disposition: "handled" });
        break;
      }
      if (msgText === "/nsp-redo" || msgText.startsWith("/nsp-redo ")) {
        const reqLeaf = msgText.slice("/nsp-redo".length).trim();
        const target = sessionEntries.find((e) => e.id === reqLeaf) || null;
        if (target && !(target.type === "message" && target.message?.role === "user")) {
          lastEntryId = target.id;
          const redoMarkerId = `e${++entryCounter}`;
          appendTreeEntry({
            type: "custom",
            customType: "nsp_redo",
            data: { restoredLeafId: target.id },
            id: redoMarkerId,
            parentId: target.id,
            timestamp: new Date().toISOString(),
          });
          rebuildActiveStateFromLeaf();
        }
        respond(id, type, { disposition: "handled" });
        break;
      }
      if (isStreaming && !cmd.streamingBehavior) {
        respondError(id, type, "Already streaming; specify streamingBehavior.");
        return;
      }
      respond(id, type, { disposition: isStreaming ? "queued" : "started" });
      if (!isStreaming) {
        runDemoTurn(String(cmd.message || ""), cmd.images);
      }
      break;
    }

    case "steer":
      steeringQueue = [...steeringQueue, String(cmd.message || "")];
      respond(id, type, { disposition: "queued" });
      emit({ type: "queue_update", steering: steeringQueue, followUp: followUpQueue });
      break;

    case "follow_up":
      followUpQueue = [...followUpQueue, String(cmd.message || "")];
      respond(id, type, { disposition: "queued" });
      emit({ type: "queue_update", steering: steeringQueue, followUp: followUpQueue });
      break;

    case "clear_queue": {
      const prev = { steering: steeringQueue, followUp: followUpQueue };
      steeringQueue = [];
      followUpQueue = [];
      respond(id, type, prev);
      emit({ type: "queue_update", steering: [], followUp: [] });
      break;
    }

    case "abort":
      clearTimers();
      pendingUiHandler = null;
      isStreaming = false;
      respond(id, type);
      emit({ type: "agent_settled", aborted: true });
      break;

    case "extension_ui_response":
      if (pendingUiHandler) {
        const handler = pendingUiHandler;
        handler(cmd);
      }
      break;

    case "new_session":
      clearTimers();
      isStreaming = false;
      steeringQueue = [];
      followUpQueue = [];
      makeFreshSession();
      respond(id, type, { cancelled: false });
      break;

    case "compact":
      emit({ type: "compaction_start", reason: "manual" });
      respond(id, type, {
        summary: "Compacted session.",
        tokensBefore: Math.max(totalTokens, 4200),
        estimatedTokensAfter: 900,
      });
      emit({ type: "compaction_end", reason: "manual", aborted: false, willRetry: false });
      break;

    default:
      respondError(id, type || "unknown", `Unknown command: ${String(type)}`);
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  while (true) {
    const idx = buffer.indexOf("\n");
    if (idx < 0) break;
    let line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (!line.trim()) continue;
    try {
      handleCommand(JSON.parse(line));
    } catch (err) {
      respondError(undefined, "parse", `Failed to parse command: ${err.message}`);
    }
  }
});

process.stdin.on("end", () => {
  clearTimers();
  process.exit(0);
});
