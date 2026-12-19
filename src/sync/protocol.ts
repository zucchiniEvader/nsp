import type {
  ConnectionState,
  ExtensionUiRequest,
  PiModel,
  ProjectEntry,
  SessionStats,
  ThinkingLevel,
  ToolExecutionItem,
  TranscriptItem,
  WorkspaceEntry,
} from "../pi/types";

export const SYNC_PROTOCOL_VERSION = 1;
export const DEFAULT_SYNC_PORT = 7420;

export type SyncBindMode = "all" | "tailscale" | "localhost";

export interface SyncHostInfo {
  name: string;
  os: string;
  version: string;
  protocolVersion: number;
}

export interface SyncNetworkInfo {
  hostName: string;
  tailscaleRunning: boolean;
  tailscaleIp: string | null;
  tailscaleDns: string | null;
  lanIps: string[];
}

export interface SyncServerConfig {
  enabled: boolean;
  port: number;
  bindMode: SyncBindMode;
  token: string;
  publicUrl: string;
  hostName: string;
}

export interface SyncConnectedClient {
  id: string;
  deviceName: string;
  platform: string;
  remoteAddr: string;
  connectedAtMs: number;
}

export interface SyncedSessionState {
  workspace: WorkspaceEntry | null;
  sessionId: string | null;
  sessionFile: string | null;
  sessionName: string | null;
  connection: ConnectionState;
  errorBanner: string | null;
  isStreaming: boolean;
  isCompacting: boolean;
  isSwitchingSession: boolean;
  liveActivity: string | null;
  models: PiModel[];
  currentModel: PiModel | null;
  thinkingLevels: ThinkingLevel[];
  thinkingLevel: ThinkingLevel;
  items: TranscriptItem[];
  stats: SessionStats;
  extensionUiQueue: ExtensionUiRequest[];
  steeringQueue: string[];
  followUpQueue: string[];
  canUndo: boolean;
  canRedo: boolean;
}

export interface SyncedTimerRecord {
  id: string;
  name: string;
  kind: string;
  prompt: string;
  scheduleKind: string;
  intervalMinutes?: number | null;
  timeOfDay?: string | null;
  daysOfWeek: number[];
  tzOffsetMinutes: number;
  projectPath?: string | null;
  executionMode: string;
  enabled: boolean;
  createdBy: string;
  createdMs: number;
  nextRunMs?: number | null;
  lastRunMs?: number | null;
  lastStatus?: string | null;
  lastSummary?: string | null;
  runCount: number;
}

export interface SyncedTimelineEntry {
  id: string;
  kind: string;
  title?: string | null;
  content: string;
  timestampMs: number;
  timerId?: string | null;
  runId?: string | null;
  projectPath?: string | null;
  status?: string | null;
  durationMs?: number | null;
  toolSummary?: string | null;
}

export interface SyncedBotRunRecord {
  id: string;
  timerId?: string | null;
  timerName: string;
  kind: string;
  trigger: string;
  projectPath?: string | null;
  startedMs: number;
  durationMs: number;
  status: string;
  summary: string;
}

export interface SyncedDispatchRecord {
  id: string;
  projectPath: string;
  projectName: string;
  sessionId: string;
  sessionPath: string;
  title: string;
  prompt: string;
  status: string;
  pid?: number | null;
  startedMs: number;
  finishedMs?: number | null;
  durationMs?: number | null;
  summary?: string | null;
  error?: string | null;
}

export interface SyncedLiveBotTurn {
  thinking: string;
  text: string;
  toolCalls: ToolExecutionItem[];
  startedMs: number;
}

export interface SyncedBotState {
  timeline: SyncedTimelineEntry[];
  timers: SyncedTimerRecord[];
  runs: SyncedBotRunRecord[];
  dispatches: SyncedDispatchRecord[];
  unreadCount: number;
  armedTimerCount: number;
  nextWakeMs: number | null;
  botAwake: boolean;
  isConnecting: boolean;
  isStreaming: boolean;
  liveActivity: string | null;
  liveTurn: SyncedLiveBotTurn | null;
  runningTimerId: string | null;
}

export interface SyncSnapshot {
  revision: number;
  serverTimeMs: number;
  host: SyncHostInfo;
  projects: ProjectEntry[];
  session: SyncedSessionState;
  bot: SyncedBotState;
}

export type SyncMethod =
  | "sync.hello"
  | "sync.snapshot"
  | "sessions.refresh"
  | "sessions.open"
  | "sessions.new"
  | "sessions.prompt"
  | "sessions.abort"
  | "sessions.setModel"
  | "sessions.setThinking"
  | "sessions.respondExtensionUi"
  | "sessions.compact"
  | "sessions.undo"
  | "sessions.redo"
  | "sessions.rename"
  | "sessions.delete"
  | "sessions.addProject"
  | "bot.refresh"
  | "bot.send"
  | "bot.abort"
  | "bot.markRead"
  | "bot.toggleTimer"
  | "bot.runTimerNow"
  | "bot.saveTimer"
  | "bot.deleteTimer";

export interface SyncRequestFrame {
  type: "req";
  id: string;
  method: SyncMethod;
  params?: Record<string, unknown>;
}

export interface SyncResponseFrame {
  type: "res";
  id: string;
  ok: boolean;
  data?: unknown;
  error?: string;
}

export type SyncEventName =
  | "snapshot.full"
  | "snapshot.session"
  | "snapshot.projects"
  | "snapshot.bot"
  | "pong";

export interface SyncEventFrame {
  type: "event";
  event: SyncEventName;
  revision: number;
  data: unknown;
}

export type SyncWireFrame = SyncRequestFrame | SyncResponseFrame | SyncEventFrame;

export interface PairingPayload {
  url: string;
  token: string;
  name?: string;
  fallbackUrls?: string[];
}

export interface SavedHostProfile {
  id: string;
  name: string;
  url: string;
  fallbackUrls: string[];
  token: string;
  lastConnectedMs: number | null;
  lastHostOs: string | null;
}

/**
 * Normalizes a user-typed host address (Tailscale IP, MagicDNS, LAN IP, or full HTTPS URL)
 * into a clean `http(s)://host[:port]` base URL without trailing slash.
 */
export function normalizeHostBaseUrl(raw: string, defaultPort = DEFAULT_SYNC_PORT): string {
  let trimmed = raw.trim();
  if (!trimmed) return "";

  // Convert ws(s):// input back to http(s):// base URL
  if (/^wss:\/\//i.test(trimmed)) {
    trimmed = "https://" + trimmed.slice(6);
  } else if (/^ws:\/\//i.test(trimmed)) {
    trimmed = "http://" + trimmed.slice(5);
  }

  if (!/^https?:\/\//i.test(trimmed)) {
    // Strip accidental path/query before inspecting host
    const hostPart = trimmed.split("/")[0] ?? trimmed;
    const isIpOrLocal =
      /^(localhost|127\.|10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/i.test(
        hostPart,
      ) || /^\[?[0-9a-f:]+\]?$/i.test(hostPart);
    const hasPort = /:\d+$/.test(hostPart);
    const looksLikeTailscaleMagicDns = /\.ts\.net$/i.test(hostPart.replace(/:\d+$/, ""));

    if (isIpOrLocal) {
      trimmed = `http://${hostPart}${hasPort ? "" : `:${defaultPort}`}`;
    } else if (looksLikeTailscaleMagicDns && !hasPort) {
      // Tailscale MagicDNS without explicit port: assume HTTPS (Tailscale Serve) or fallback later
      trimmed = `https://${hostPart}`;
    } else {
      trimmed = `${hasPort ? "http" : "https"}://${trimmed}`;
    }
  }

  try {
    const parsed = new URL(trimmed);
    const cleanPath = parsed.pathname.replace(/\/+(ws|api\/health|api\/info)?\/?$/i, "").replace(/\/+$/, "");
    return `${parsed.protocol}//${parsed.host}${cleanPath}`;
  } catch {
    return trimmed.replace(/\/+$/, "");
  }
}

/** Builds the authenticated WebSocket URL (`/ws`) corresponding to an HTTP(S) base URL. */
export function toWebSocketUrl(baseUrl: string, includeTokenQuery?: string): string {
  const normalized = normalizeHostBaseUrl(baseUrl);
  if (!normalized) return "";
  const wsBase = normalized.replace(/^https:\/\//i, "wss://").replace(/^http:\/\//i, "ws://");
  const wsUrl = `${wsBase}/ws`;
  if (includeTokenQuery) {
    return `${wsUrl}?token=${encodeURIComponent(includeTokenQuery)}`;
  }
  return wsUrl;
}

/** Builds a compact `nsp://connect?...` deep link for QR codes and one-tap clipboard pairing. */
export function buildPairingUrl(payload: PairingPayload): string {
  const params = new URLSearchParams();
  const primary = normalizeHostBaseUrl(payload.url);
  if (primary) params.set("u", primary);
  if (payload.token) params.set("t", payload.token);
  if (payload.name?.trim()) params.set("n", payload.name.trim());
  const fallbacks = (payload.fallbackUrls ?? [])
    .map((u) => normalizeHostBaseUrl(u))
    .filter((u) => u && u !== primary);
  if (fallbacks.length > 0) {
    params.set("f", fallbacks.join(","));
  }
  return `nsp://connect?${params.toString()}`;
}

/** Parses a pairing deep link (`nsp://connect?...`), JSON blob, or bare host URL. */
export function parsePairingInput(raw: string): PairingPayload | null {
  const text = raw.trim();
  if (!text) return null;

  // 1. JSON payload
  if (text.startsWith("{")) {
    try {
      const obj = JSON.parse(text) as Record<string, unknown>;
      const url = typeof obj.url === "string" ? normalizeHostBaseUrl(obj.url) : "";
      const token = typeof obj.token === "string" ? obj.token.trim() : "";
      const name = typeof obj.name === "string" ? obj.name.trim() : undefined;
      const fallbackUrls = Array.isArray(obj.fallbackUrls)
        ? obj.fallbackUrls
            .filter((x): x is string => typeof x === "string")
            .map((x) => normalizeHostBaseUrl(x))
            .filter(Boolean)
        : [];
      if (url) {
        return { url, token, name, fallbackUrls };
      }
    } catch {
      return null;
    }
  }

  // 2. `nsp://connect?u=...&t=...&n=...&f=...`
  if (/^nsp:\/\//i.test(text)) {
    try {
      const parsed = new URL(text);
      const u = parsed.searchParams.get("u") ?? parsed.searchParams.get("url") ?? "";
      const t = parsed.searchParams.get("t") ?? parsed.searchParams.get("token") ?? "";
      const n = parsed.searchParams.get("n") ?? parsed.searchParams.get("name") ?? undefined;
      const fRaw = parsed.searchParams.get("f") ?? parsed.searchParams.get("fallbacks") ?? "";
      const url = normalizeHostBaseUrl(u);
      if (!url) return null;
      const fallbackUrls = fRaw
        .split(",")
        .map((x) => normalizeHostBaseUrl(x))
        .filter((x) => x && x !== url);
      return {
        url,
        token: t.trim(),
        name: n?.trim() || undefined,
        fallbackUrls,
      };
    } catch {
      return null;
    }
  }

  // 3. Bare host/IP/URL
  const url = normalizeHostBaseUrl(text);
  if (!url) return null;
  return { url, token: "" };
}

/** Formats a friendly host transport badge (`Tailscale` / `HTTPS` / `LAN` / `Local`). */
export function classifyEndpointKind(url: string): "tailscale" | "https" | "lan" | "local" | "remote" {
  try {
    const parsed = new URL(normalizeHostBaseUrl(url));
    const host = parsed.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "::1") return "local";
    if (
      host.endsWith(".ts.net") ||
      /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)
    ) {
      return "tailscale";
    }
    if (parsed.protocol === "https:") return "https";
    if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) return "lan";
    return "remote";
  } catch {
    return "remote";
  }
}
