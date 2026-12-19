#!/usr/bin/env node
/**
 * Minimal zero-dependency HTTP + RFC 6455 WebSocket mock NSP Sync Server
 * used by Mobile E2E tests and iOS Simulator visual QA.
 */
import crypto from "node:crypto";
import http from "node:http";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const PORT = Number.parseInt(process.env.MOCK_SYNC_PORT || "17431", 10);
const BIND = process.env.MOCK_SYNC_BIND || "127.0.0.1";
const TOKEN = process.env.MOCK_SYNC_TOKEN || "nsp-mobile-test-token-2026";
const HOST_NAME = process.env.MOCK_SYNC_HOST || "Spike MacBook";

let revision = 1;
const now = Date.now();

const state = {
  host: {
    name: HOST_NAME,
    os: "macos",
    version: "0.1.0",
    protocolVersion: 1,
  },
  projects: [
    {
      path: "/Users/spike/github-repos/nsp",
      name: "nsp",
      isGit: true,
      gitBranch: "main",
      lastActivityMs: now - 30_000,
      sessionCount: 2,
      sessionsLoaded: true,
      pinned: true,
      sessions: [
        {
          id: "sess-live-1",
          path: "/tmp/sessions/sess-live-1.jsonl",
          cwd: "/Users/spike/github-repos/nsp",
          name: "Mobile Sync Architecture",
          firstMessage: "Design Tailscale sync for iOS and Android",
          parentSessionPath: null,
          createdMs: now - 3_600_000,
          modifiedMs: now - 30_000,
          messageCount: 6,
        },
        {
          id: "sess-old-2",
          path: "/tmp/sessions/sess-old-2.jsonl",
          cwd: "/Users/spike/github-repos/nsp",
          name: "Slanted N App Icon",
          firstMessage: "Design a clean slanted N logo",
          parentSessionPath: null,
          createdMs: now - 86_400_000,
          modifiedMs: now - 7_200_000,
          messageCount: 12,
        },
      ],
    },
    {
      path: "/Users/spike/projects/cpzx",
      name: "cpzx",
      isGit: true,
      gitBranch: "feat/mobile-api",
      lastActivityMs: now - 900_000,
      sessionCount: 1,
      sessionsLoaded: true,
      pinned: true,
      sessions: [
        {
          id: "sess-cpzx-1",
          path: "/tmp/sessions/sess-cpzx-1.jsonl",
          cwd: "/Users/spike/projects/cpzx",
          name: "API Rate Limit Audit",
          firstMessage: "Check rate limiting middleware edge cases",
          parentSessionPath: null,
          createdMs: now - 10_800_000,
          modifiedMs: now - 900_000,
          messageCount: 8,
        },
      ],
    },
  ],
  session: {
    workspace: {
      path: "/Users/spike/github-repos/nsp",
      name: "nsp",
      isGit: true,
      gitBranch: "main",
    },
    sessionId: "sess-live-1",
    sessionFile: "/tmp/sessions/sess-live-1.jsonl",
    sessionName: "Mobile Sync Architecture",
    connection: "connected",
    errorBanner: null,
    isStreaming: false,
    isCompacting: false,
    isSwitchingSession: false,
    liveActivity: null,
    models: [
      { provider: "anthropic", id: "claude-sonnet-4", name: "Claude Sonnet 4", reasoning: true },
      { provider: "openai", id: "gpt-5", name: "GPT-5", reasoning: true },
    ],
    currentModel: {
      provider: "anthropic",
      id: "claude-sonnet-4",
      name: "Claude Sonnet 4",
      reasoning: true,
    },
    thinkingLevels: ["off", "low", "medium", "high"],
    thinkingLevel: "medium",
    items: [
      {
        id: "u-1",
        kind: "user",
        text: "Design Tailscale sync for iOS and Android",
        timestamp: now - 120_000,
      },
      {
        id: "a-1",
        kind: "assistant",
        thinking: "Checking Tailscale endpoint discovery and WebSocket framing.",
        thinkingStreaming: false,
        text: "Desktop Sync Server is live on port **7420** over Tailscale (`100.85.199.16`).\n\nAll Bot and Sessions updates stream in real time.",
        textStreaming: false,
        toolCalls: [
          {
            toolCallId: "tc-1",
            toolName: "read",
            args: { path: "ext/nsp-native/src/sync_server.rs" },
            argsRaw: '{"path":"ext/nsp-native/src/sync_server.rs"}',
            status: "success",
            partialText: "",
            resultText: "Read 420 lines from sync_server.rs",
            isError: false,
            durationMs: 42,
          },
        ],
        modelLabel: "Claude Sonnet 4",
        usage: { input: 1200, output: 340, cacheRead: 0, cacheWrite: 0, totalTokens: 1540 },
        stopReason: "stop",
        errorMessage: null,
        settled: true,
        timestamp: now - 90_000,
      },
    ],
    stats: {
      userMessages: 1,
      assistantMessages: 1,
      toolCalls: 1,
      tokens: { input: 1200, output: 340, cacheRead: 0, cacheWrite: 0, total: 1540 },
      cost: 0.0042,
    },
    extensionUiQueue: [
      {
        id: "ext-q-1",
        method: "select",
        title: "Which deployment target should we build first?",
        options: ["iOS Simulator (iPhone 17 Pro)", "Android APK", "Both iOS & Android"],
        questionnaireContext: {
          questionIndex: 0,
          totalQuestions: 1,
          question: {
            question: "Which deployment target should we build first?",
            options: [],
          },
        },
      },
    ],
    steeringQueue: [],
    followUpQueue: [],
    canUndo: true,
    canRedo: false,
  },
  bot: {
    timeline: [
      {
        id: "bt-1",
        kind: "scheduled_run",
        title: "Morning Brief",
        content: "All 3 repositories are clean. No failing CI checks overnight.",
        timestampMs: now - 1_800_000,
        status: "ok",
      },
      {
        id: "bt-2",
        kind: "user",
        content: "Summarize what changed in nsp today",
        timestampMs: now - 600_000,
      },
      {
        id: "bt-3",
        kind: "assistant",
        title: "Bot",
        content: "Today in **nsp**:\n- Added built-in Rust HTTP + WebSocket Sync Gateway\n- Added native iOS/Android client with Bot, Sessions, and Settings tabs",
        timestampMs: now - 580_000,
      },
    ],
    timers: [
      {
        id: "timer-morning",
        name: "Morning Brief",
        kind: "prompt",
        prompt: "Summarize overnight commits and open tasks across projects.",
        scheduleKind: "daily",
        intervalMinutes: null,
        timeOfDay: "09:00",
        daysOfWeek: [],
        tzOffsetMinutes: 480,
        projectPath: null,
        executionMode: "isolated",
        enabled: true,
        createdBy: "user",
        createdMs: now - 86_400_000,
        nextRunMs: now + 43_200_000,
        lastRunMs: now - 1_800_000,
        lastStatus: "ok",
        lastSummary: "All 3 repositories clean.",
        runCount: 4,
      },
    ],
    runs: [
      {
        id: "run-1",
        timerId: "timer-morning",
        timerName: "Morning Brief",
        kind: "prompt",
        trigger: "timer",
        projectPath: null,
        startedMs: now - 1_800_000,
        durationMs: 4200,
        status: "ok",
        summary: "All 3 repositories clean. No failing CI checks.",
      },
    ],
    dispatches: [
      {
        id: "disp-1",
        projectPath: "/Users/spike/projects/cpzx",
        projectName: "cpzx",
        sessionId: "sess-cpzx-1",
        sessionPath: "/tmp/sessions/sess-cpzx-1.jsonl",
        title: "API Rate Limit Audit",
        prompt: "Check rate limiting middleware edge cases",
        status: "running",
        startedMs: now - 120_000,
        summary: "Inspecting middleware tests…",
      },
    ],
    unreadCount: 1,
    armedTimerCount: 1,
    nextWakeMs: now + 43_200_000,
    botAwake: false,
    isConnecting: false,
    isStreaming: false,
    liveActivity: null,
    liveTurn: null,
    runningTimerId: null,
  },
};

const sockets = new Set();

function encodeWsFrame(text, opcode = 0x1) {
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function sendJson(socket, obj) {
  if (socket.destroyed) return;
  socket.write(encodeWsFrame(JSON.stringify(obj)));
}

function broadcastEvent(event, data) {
  revision += 1;
  const frame = encodeWsFrame(JSON.stringify({ type: "event", event, revision, data }));
  for (const s of sockets) {
    if (!s.destroyed) s.write(frame);
  }
}

function extractToken(req) {
  const auth = req.headers.authorization || "";
  if (auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  const url = new URL(req.url || "/", "http://localhost");
  return (url.searchParams.get("token") || "").trim();
}

function handleReq(socket, req) {
  const params = req.params || {};
  const reply = (ok, data, error) =>
    sendJson(socket, { type: "res", id: req.id, ok, data, error });

  switch (req.method) {
    case "sync.hello":
    case "sync.snapshot":
      return reply(true, { revision, serverTimeMs: Date.now(), ...state });

    case "sessions.open": {
      const proj = state.projects.find((p) => p.path === params.projectPath) || state.projects[0];
      const sess = proj.sessions.find((s) => s.path === params.sessionPath) || proj.sessions[0];
      state.session.workspace = {
        path: proj.path,
        name: proj.name,
        isGit: proj.isGit,
        gitBranch: proj.gitBranch,
      };
      state.session.sessionId = sess.id;
      state.session.sessionFile = sess.path;
      state.session.sessionName = sess.name;
      return reply(true, { projects: state.projects, session: state.session });
    }

    case "sessions.new": {
      const proj = state.projects.find((p) => p.path === params.projectPath) || state.projects[0];
      const newId = `sess-new-${Date.now()}`;
      state.session.workspace = {
        path: proj.path,
        name: proj.name,
        isGit: proj.isGit,
        gitBranch: proj.gitBranch,
      };
      state.session.sessionId = newId;
      state.session.sessionFile = `/tmp/sessions/${newId}.jsonl`;
      state.session.sessionName = null;
      state.session.items = [];
      state.session.extensionUiQueue = [];
      return reply(true, { projects: state.projects, session: state.session });
    }

    case "sessions.prompt": {
      const text = String(params.text || "").trim();
      state.session.items = [
        ...state.session.items,
        { id: `u-${Date.now()}`, kind: "user", text, timestamp: Date.now() },
        {
          id: `a-${Date.now() + 1}`,
          kind: "assistant",
          thinking: "Processed synced mobile prompt.",
          thinkingStreaming: false,
          text: `Synced Desktop reply for: **${text}**`,
          textStreaming: false,
          toolCalls: [],
          modelLabel: state.session.currentModel?.name || "Claude Sonnet 4",
          usage: null,
          stopReason: "stop",
          errorMessage: null,
          settled: true,
          timestamp: Date.now() + 1,
        },
      ];
      reply(true, { ok: true });
      broadcastEvent("snapshot.session", state.session);
      return;
    }

    case "sessions.respondExtensionUi": {
      const id = String(params.id || "");
      const answer = String(params.value || (params.confirmed ? "Approved" : "Cancelled"));
      state.session.extensionUiQueue = state.session.extensionUiQueue.filter((q) => q.id !== id);
      state.session.items = [
        ...state.session.items,
        {
          id: `a-ans-${Date.now()}`,
          kind: "assistant",
          thinking: "",
          thinkingStreaming: false,
          text: `Confirmed selection: **${answer}**`,
          textStreaming: false,
          toolCalls: [],
          modelLabel: "Claude Sonnet 4",
          usage: null,
          stopReason: "stop",
          errorMessage: null,
          settled: true,
          timestamp: Date.now(),
        },
      ];
      reply(true, { ok: true });
      broadcastEvent("snapshot.session", state.session);
      return;
    }

    case "sessions.setModel": {
      const key = String(params.key || "");
      const found = state.session.models.find((m) => `${m.provider}/${m.id}` === key);
      if (found) state.session.currentModel = found;
      reply(true, { session: state.session });
      broadcastEvent("snapshot.session", state.session);
      return;
    }

    case "sessions.setThinking": {
      state.session.thinkingLevel = String(params.level || "medium");
      reply(true, { session: state.session });
      broadcastEvent("snapshot.session", state.session);
      return;
    }

    case "bot.markRead": {
      state.bot.unreadCount = 0;
      reply(true, { ok: true });
      broadcastEvent("snapshot.bot", state.bot);
      return;
    }

    case "bot.send": {
      const text = String(params.text || "").trim();
      state.bot.timeline = [
        ...state.bot.timeline,
        { id: `bu-${Date.now()}`, kind: "user", content: text, timestampMs: Date.now() },
        {
          id: `ba-${Date.now() + 1}`,
          kind: "assistant",
          title: "Bot",
          content: `Bot received from mobile: **${text}**`,
          timestampMs: Date.now() + 1,
        },
      ];
      reply(true, { ok: true });
      broadcastEvent("snapshot.bot", state.bot);
      return;
    }

    case "bot.toggleTimer": {
      const t = state.bot.timers.find((x) => x.id === params.id);
      if (t) t.enabled = !t.enabled;
      state.bot.armedTimerCount = state.bot.timers.filter((x) => x.enabled).length;
      reply(true, { bot: state.bot });
      broadcastEvent("snapshot.bot", state.bot);
      return;
    }

    default:
      return reply(true, { ok: true });
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }
  if (url.pathname === "/api/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, ...state.host }));
    return;
  }
  if (extractToken(req) !== TOKEN) {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "Invalid token" }));
    return;
  }
  if (url.pathname === "/api/info") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, ...state.host, connectedClients: sockets.size }));
    return;
  }
  res.writeHead(404);
  res.end();
});

server.on("upgrade", (req, socket) => {
  if (extractToken(req) !== TOKEN) {
    socket.write("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
    socket.destroy();
    return;
  }
  const key = req.headers["sec-websocket-key"];
  if (!key) {
    socket.destroy();
    return;
  }
  const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );

  sockets.add(socket);
  let buf = Buffer.alloc(0);

  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + len) return;
      const mask = masked ? buf.subarray(offset, offset + 4) : null;
      const payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
      buf = buf.subarray(offset + maskLen + len);
      if (mask) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      }
      if (opcode === 0x8) {
        socket.end();
        return;
      }
      if (opcode === 0x9) {
        socket.write(encodeWsFrame(payload.toString("utf8"), 0xa));
        continue;
      }
      if (opcode === 0x1) {
        try {
          const msg = JSON.parse(payload.toString("utf8"));
          if (msg.type === "ping") {
            sendJson(socket, { type: "event", event: "pong", revision, data: {} });
          } else if (msg.type === "req") {
            handleReq(socket, msg);
          }
        } catch {
          // Ignore malformed JSON
        }
      }
    }
  });

  socket.on("close", () => sockets.delete(socket));
  socket.on("error", () => sockets.delete(socket));
});

server.listen(PORT, BIND, () => {
  process.stdout.write(`MOCK_SYNC_READY http://${BIND}:${PORT} ${TOKEN}\n`);
});
