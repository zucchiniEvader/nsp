import { appInfo, batch, computed, effect, lifecycle, network, platform, setColorScheme, signal, Storage, untracked } from "nsh";
import websocket, { type WebSocketConnection } from "websocket";
import type {
  AppearanceMode,
  ProjectEntry,
  SessionEntry,
  SessionStats,
} from "../../../src/pi/types";
import {
  normalizeHostBaseUrl,
  parsePairingInput,
  SYNC_PROTOCOL_VERSION,
  toWebSocketUrl,
  type SavedHostProfile,
  type SyncedBotState,
  type SyncedDispatchRecord,
  type SyncedSessionState,
  type SyncEventFrame,
  type SyncHostInfo,
  type SyncMethod,
  type SyncRequestFrame,
  type SyncResponseFrame,
  type SyncSnapshot,
} from "../../../src/sync/protocol";
import { bi, mobileI18n } from "../i18n";

const STORAGE_HOSTS = "nsp.mobile.hosts.v1";
const STORAGE_ACTIVE_HOST = "nsp.mobile.activeHost.v1";
const STORAGE_APPEARANCE = "nsp.mobile.appearance.v1";

export type MobileConnectionState = "unconfigured" | "connecting" | "connected" | "reconnecting" | "error";

export interface MobileSessionRow {
  key: string;
  project: ProjectEntry;
  session: SessionEntry;
  isActive: boolean;
  isRunning: boolean;
  isWaitingApproval: boolean;
  dispatch: SyncedDispatchRecord | null;
}

export interface ConnectionTestResult {
  ok: boolean;
  hostName?: string;
  hostOs?: string;
  protocolVersion?: number;
  resolvedUrl?: string;
  error?: string;
}

interface PendingReq {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const EMPTY_STATS: SessionStats = {
  userMessages: 0,
  assistantMessages: 0,
  toolCalls: 0,
  tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  cost: 0,
};

const EMPTY_SESSION: SyncedSessionState = {
  workspace: null,
  sessionId: null,
  sessionFile: null,
  sessionName: null,
  connection: "idle",
  errorBanner: null,
  isStreaming: false,
  isCompacting: false,
  isSwitchingSession: false,
  liveActivity: null,
  models: [],
  currentModel: null,
  thinkingLevels: ["off"],
  thinkingLevel: "off",
  items: [],
  stats: EMPTY_STATS,
  extensionUiQueue: [],
  steeringQueue: [],
  followUpQueue: [],
  canUndo: false,
  canRedo: false,
};

const EMPTY_BOT: SyncedBotState = {
  timeline: [],
  timers: [],
  runs: [],
  dispatches: [],
  unreadCount: 0,
  armedTimerCount: 0,
  nextWakeMs: null,
  botAwake: false,
  isConnecting: false,
  isStreaming: false,
  liveActivity: null,
  liveTurn: null,
  runningTimerId: null,
};

function makeDeviceName(): string {
  const os = platform.os;
  if (os === "ios") return platform.idiom === "pad" ? "iPad" : platform.catalyst ? "Mac Catalyst" : "iPhone";
  if (os === "android") return platform.idiom === "pad" ? "Android Tablet" : "Android Phone";
  if (os === "macos") return "macOS Client";
  return `NSP ${os}`;
}

function makeHostId(): string {
  return `host-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = 4500,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

class MobileSyncStore {
  // Multi-host & connection state
  readonly hosts = signal<SavedHostProfile[]>([]);
  readonly activeHostId = signal<string | null>(null);
  readonly connectionState = signal<MobileConnectionState>("unconfigured");
  readonly activeEndpoint = signal<string>("");
  readonly connectionError = signal<string | null>(null);
  readonly hostInfo = signal<SyncHostInfo | null>(null);
  readonly lastSyncMs = signal<number | null>(null);
  readonly appearance = signal<AppearanceMode>("system");

  // Synced live domain state
  readonly projects = signal<ProjectEntry[]>([]);
  readonly session = signal<SyncedSessionState>(EMPTY_SESSION);
  readonly bot = signal<SyncedBotState>(EMPTY_BOT);

  // Mobile UI state (drafts, filters, transient feedback)
  readonly botDraft = signal<string>("");
  readonly sessionDraft = signal<string>("");
  readonly sessionSearch = signal<string>("");
  readonly selectedProjectFilter = signal<string>("all");
  readonly sessionsViewMode = signal<"recent" | "projects">("recent");
  readonly refreshing = signal<boolean>(false);
  readonly openingSession = signal<boolean>(false);
  readonly pairingNotice = signal<string | null>(null);
  readonly actionError = signal<string | null>(null);

  readonly activeHost = computed<SavedHostProfile | null>(() => {
    const id = this.activeHostId();
    if (!id) return null;
    return this.hosts().find((h) => h.id === id) ?? null;
  });

  readonly isConnected = computed<boolean>(() => this.connectionState() === "connected");

  readonly pendingApprovalCount = computed<number>(
    () => this.session().extensionUiQueue.length,
  );

  /**
   * Flattened cross-project session list sorted with running / waiting-approval sessions
   * pinned to the top, followed by newest activity first.
   */
  readonly allSessionRows = computed<MobileSessionRow[]>(() => {
    const projects = this.projects();
    const activeSess = this.session();
    const dispatches = this.bot().dispatches;
    const rows: MobileSessionRow[] = [];

    for (const project of projects) {
      for (const s of project.sessions) {
        const isActive =
          (Boolean(activeSess.sessionFile) && s.path === activeSess.sessionFile) ||
          (Boolean(activeSess.sessionId) && s.id === activeSess.sessionId) ||
          (Boolean(s.isDraft) && activeSess.workspace?.path === project.path);
        const dispatch =
          dispatches.find((d) => d.sessionPath && d.sessionPath === s.path) ?? null;
        const isRunning =
          (isActive && activeSess.isStreaming) || dispatch?.status === "running";
        const isWaitingApproval = isActive && activeSess.extensionUiQueue.length > 0;
        rows.push({
          key: `${project.path}::${s.path || s.id}`,
          project,
          session: s,
          isActive,
          isRunning,
          isWaitingApproval,
          dispatch,
        });
      }
    }

    rows.sort((a, b) => {
      if (a.isWaitingApproval !== b.isWaitingApproval) return a.isWaitingApproval ? -1 : 1;
      if (a.isRunning !== b.isRunning) return a.isRunning ? -1 : 1;
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
      return b.session.modifiedMs - a.session.modifiedMs;
    });
    return rows;
  });

  readonly filteredSessionRows = computed<MobileSessionRow[]>(() => {
    const filterProj = this.selectedProjectFilter();
    const q = this.sessionSearch().trim().toLowerCase();
    return this.allSessionRows().filter((row) => {
      if (filterProj !== "all" && row.project.path !== filterProj) return false;
      if (!q) return true;
      const hay = [
        row.session.name ?? "",
        row.session.firstMessage ?? "",
        row.project.name,
        row.project.gitBranch ?? "",
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  });

  private ws: WebSocketConnection | null = null;
  private connectSeq = 0;
  private reqCounter = 0;
  private pending = new Map<string, PendingReq>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectAttempt = 0;
  private initialized = false;
  private reconnectEffectInstalled = false;
  private intentionalClose = false;
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;
  private prevLifecycle: "active" | "inactive" | "background" | null = null;
  private prevOnline: boolean | null = null;

  private flashNotice(msg: string): void {
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.pairingNotice.set(msg);
    this.noticeTimer = setTimeout(() => {
      this.pairingNotice.set(null);
      this.noticeTimer = null;
    }, 3500);
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    await mobileI18n.initialize();

    try {
      const savedAppearance = await Storage.getItem(STORAGE_APPEARANCE);
      if (savedAppearance === "light" || savedAppearance === "dark" || savedAppearance === "system") {
        this.appearance.set(savedAppearance);
        setColorScheme(savedAppearance);
      }

      const rawHosts = await Storage.getItem(STORAGE_HOSTS);
      if (rawHosts) {
        const parsed = JSON.parse(rawHosts) as unknown;
        if (Array.isArray(parsed)) {
          const valid = parsed.filter(
            (h): h is SavedHostProfile =>
              Boolean(h) &&
              typeof h === "object" &&
              typeof (h as SavedHostProfile).id === "string" &&
              typeof (h as SavedHostProfile).url === "string",
          );
          this.hosts.set(valid);
        }
      }

      const savedActiveId = await Storage.getItem(STORAGE_ACTIVE_HOST);
      const list = this.hosts();
      if (savedActiveId && list.some((h) => h.id === savedActiveId)) {
        this.activeHostId.set(savedActiveId);
      } else if (list.length > 0) {
        this.activeHostId.set(list[0].id);
      }
    } catch {
      // Start clean if storage read fails
    }

    if (this.activeHost()) {
      void this.connectActiveHost();
    } else {
      this.connectionState.set("unconfigured");
    }
  }

  /**
   * Registers foreground/network auto-reconnect effect synchronously inside the reactive root.
   * Strictly reacts to actual foreground resume or offline->online transitions (reading
   * `connectionState` untracked so failed attempts honor exponential backoff instead of looping).
   */
  installAutoReconnectEffect(): void {
    if (this.reconnectEffectInstalled) return;
    this.reconnectEffectInstalled = true;
    effect(() => {
      const appState = lifecycle();
      const online = network().online;
      const resumedForeground =
        this.prevLifecycle !== null && this.prevLifecycle !== "active" && appState === "active";
      const regainedNetwork = this.prevOnline === false && online;
      this.prevLifecycle = appState;
      this.prevOnline = online;

      if (!resumedForeground && !regainedNetwork) return;
      if (appState !== "active" || !online) return;

      const shouldReconnect = untracked(() => {
        const host = this.activeHost();
        const st = this.connectionState();
        return Boolean(host) && (st === "reconnecting" || st === "error");
      });
      if (shouldReconnect) {
        this.reconnectAttempt = 0;
        void this.connectActiveHost();
      }
    });
  }

  setAppearance(mode: AppearanceMode): void {
    this.appearance.set(mode);
    setColorScheme(mode);
    Storage.setItem(STORAGE_APPEARANCE, mode).catch(() => {});
  }

  private persistHosts(): void {
    Storage.setItem(STORAGE_HOSTS, JSON.stringify(this.hosts())).catch(() => {});
    const active = this.activeHostId();
    if (active) {
      Storage.setItem(STORAGE_ACTIVE_HOST, active).catch(() => {});
    } else {
      Storage.removeItem(STORAGE_ACTIVE_HOST).catch(() => {});
    }
  }

  /** Tests HTTP reachability and Bearer token authentication against a candidate host. */
  async testConnection(
    rawUrl: string,
    token: string,
    fallbackUrls: string[] = [],
  ): Promise<ConnectionTestResult> {
    const candidates = [
      normalizeHostBaseUrl(rawUrl),
      ...fallbackUrls.map((u) => normalizeHostBaseUrl(u)),
    ].filter((u, idx, arr) => Boolean(u) && arr.indexOf(u) === idx);

    if (candidates.length === 0) {
      return { ok: false, error: bi("Please enter a host address.", "请输入宿主机地址。") };
    }

    let lastErr = bi("Could not reach host.", "无法连接到宿主机。");
    for (const base of candidates) {
      try {
        const healthRes = await fetchWithTimeout(`${base}/api/health`, { method: "GET" }, 4500);
        if (!healthRes.ok) {
          lastErr = bi(
            `Host responded with HTTP ${healthRes.status}`,
            `宿主机返回 HTTP ${healthRes.status}`,
          );
          continue;
        }
        const healthJson = (await healthRes.json()) as Record<string, unknown>;
        if (!healthJson || healthJson.ok !== true) {
          lastErr = bi("Endpoint is not an NSP sync server.", "该地址不是 NSP 同步服务。");
          continue;
        }

        const trimmedToken = token.trim();
        if (!trimmedToken) {
          return {
            ok: false,
            hostName: typeof healthJson.name === "string" ? healthJson.name : undefined,
            resolvedUrl: base,
            error: bi(
              "Host is reachable, but a pairing token is required.",
              "宿主机可连通，但需要填写配对令牌（Token）。",
            ),
          };
        }

        const infoRes = await fetchWithTimeout(
          `${base}/api/info`,
          {
            method: "GET",
            headers: { Authorization: `Bearer ${trimmedToken}` },
          },
          4500,
        );
        if (infoRes.status === 401) {
          return {
            ok: false,
            hostName: typeof healthJson.name === "string" ? healthJson.name : undefined,
            resolvedUrl: base,
            error: bi(
              "Invalid pairing token. Copy the latest token from Desktop Settings.",
              "配对令牌无效，请从桌面端设置复制最新令牌。",
            ),
          };
        }
        if (!infoRes.ok) {
          lastErr = bi(
            `Auth verification failed (HTTP ${infoRes.status})`,
            `认证校验失败（HTTP ${infoRes.status}）`,
          );
          continue;
        }
        const infoJson = (await infoRes.json()) as Record<string, unknown>;
        return {
          ok: true,
          hostName: typeof infoJson.name === "string" ? infoJson.name : "NSP Host",
          hostOs: typeof infoJson.os === "string" ? infoJson.os : undefined,
          protocolVersion:
            typeof infoJson.protocolVersion === "number"
              ? infoJson.protocolVersion
              : SYNC_PROTOCOL_VERSION,
          resolvedUrl: base,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        lastErr =
          msg.includes("abort") || msg.includes("timeout")
            ? bi(
                `Connection timed out (${base}). Check Tailscale or network.`,
                `连接超时（${base}），请确认 Tailscale 或网络已连通。`,
              )
            : `${base}: ${msg}`;
      }
    }

    return { ok: false, error: lastErr };
  }

  /** Adds or updates a host profile, selects it, and starts live sync immediately. */
  async saveAndConnectHost(input: {
    id?: string | null;
    name?: string;
    url: string;
    fallbackUrls?: string[];
    token: string;
  }): Promise<SavedHostProfile> {
    const cleanUrl = normalizeHostBaseUrl(input.url);
    const cleanFallbacks = (input.fallbackUrls ?? [])
      .map((u) => normalizeHostBaseUrl(u))
      .filter((u, i, arr) => Boolean(u) && u !== cleanUrl && arr.indexOf(u) === i);
    const cleanToken = input.token.trim();

    let existing = input.id
      ? this.hosts().find((h) => h.id === input.id)
      : this.hosts().find((h) => h.url === cleanUrl);

    const profile: SavedHostProfile = {
      id: existing?.id ?? makeHostId(),
      name: input.name?.trim() || existing?.name || new URL(cleanUrl).hostname || "NSP Host",
      url: cleanUrl,
      fallbackUrls: cleanFallbacks,
      token: cleanToken,
      lastConnectedMs: existing?.lastConnectedMs ?? null,
      lastHostOs: existing?.lastHostOs ?? null,
    };

    this.hosts.update((list) => {
      const idx = list.findIndex((h) => h.id === profile.id);
      if (idx >= 0) {
        const next = list.slice();
        next[idx] = profile;
        return next;
      }
      return [profile, ...list];
    });
    this.activeHostId.set(profile.id);
    this.persistHosts();
    this.reconnectAttempt = 0;
    await this.connectActiveHost();
    return profile;
  }

  async selectHost(id: string): Promise<void> {
    if (!this.hosts().some((h) => h.id === id)) return;
    this.activeHostId.set(id);
    this.persistHosts();
    this.reconnectAttempt = 0;
    await this.connectActiveHost();
  }

  removeHost(id: string): void {
    const wasActive = this.activeHostId() === id;
    const next = this.hosts().filter((h) => h.id !== id);
    this.hosts.set(next);
    if (wasActive) {
      this.disconnectInternal(true);
      this.activeHostId.set(next[0]?.id ?? null);
      batch(() => {
        this.projects.set([]);
        this.session.set(EMPTY_SESSION);
        this.bot.set(EMPTY_BOT);
        this.hostInfo.set(null);
      });
      if (next[0]) {
        void this.connectActiveHost();
      } else {
        this.connectionState.set("unconfigured");
      }
    }
    this.persistHosts();
  }

  /** Parses an `nsp://connect?...` deep link or pasted pairing payload and connects immediately. */
  async handlePairingInput(raw: string): Promise<{ ok: boolean; error?: string }> {
    const parsed = parsePairingInput(raw);
    if (!parsed || !parsed.url) {
      return {
        ok: false,
        error: bi(
          "Could not parse pairing link. Expected nsp://connect?… or host URL.",
          "无法解析配对链接，请粘贴桌面端复制的 nsp://connect?… 链接。",
        ),
      };
    }
    if (!parsed.token) {
      return {
        ok: false,
        error: bi(
          "Pairing link is missing a token.",
          "配对链接缺少认证令牌（token）。",
        ),
      };
    }
    await this.saveAndConnectHost({
      url: parsed.url,
      fallbackUrls: parsed.fallbackUrls,
      token: parsed.token,
      name: parsed.name,
    });
    this.flashNotice(
      bi(`Paired with ${parsed.name || parsed.url}`, `已配对主机 ${parsed.name || parsed.url}`),
    );
    return { ok: true };
  }

  private clearTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private rejectAllPending(reason: string): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    this.pending.clear();
  }

  private disconnectInternal(intentional: boolean): void {
    this.intentionalClose = intentional;
    this.connectSeq += 1;
    this.clearTimers();
    this.rejectAllPending("Disconnected from host");
    const prev = this.ws;
    this.ws = null;
    if (prev) {
      void prev
        .close(1000, "client reconnect")
        .catch(() => {})
        .finally(() => {
          try {
            prev.dispose();
          } catch {
            // Ignore already disposed
          }
        });
    }
  }

  disconnect(): void {
    this.disconnectInternal(true);
    this.connectionState.set(this.activeHost() ? "error" : "unconfigured");
  }

  async connectActiveHost(): Promise<boolean> {
    const host = this.activeHost();
    if (!host) {
      this.connectionState.set("unconfigured");
      return false;
    }

    this.disconnectInternal(false);
    const seq = ++this.connectSeq;
    this.intentionalClose = false;
    batch(() => {
      this.connectionState.set(this.reconnectAttempt > 0 ? "reconnecting" : "connecting");
      this.connectionError.set(null);
    });

    const endpoints = [host.url, ...host.fallbackUrls].filter(
      (u, i, arr) => Boolean(u) && arr.indexOf(u) === i,
    );

    let conn: WebSocketConnection | null = null;
    let connectedUrl = "";
    let lastError = bi("Failed to connect to host.", "连接宿主机失败。");

    for (const ep of endpoints) {
      if (seq !== this.connectSeq) return false;
      const wsUrl = toWebSocketUrl(ep);
      try {
        conn = await websocket.connect(wsUrl, {
          headers: {
            Authorization: `Bearer ${host.token}`,
          },
        });
        connectedUrl = ep;
        break;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }

    if (seq !== this.connectSeq) {
      if (conn) {
        void conn.close(1000).catch(() => {});
      }
      return false;
    }

    if (!conn) {
      batch(() => {
        this.connectionState.set("error");
        this.connectionError.set(lastError);
      });
      this.scheduleReconnect();
      return false;
    }

    this.ws = conn;
    this.activeEndpoint.set(connectedUrl);
    this.reconnectAttempt = 0;

    // Start read loop before sending sync.hello so the response is captured immediately.
    void this.runReadLoop(conn, seq);

    // Start heartbeat ping every 20s.
    this.pingTimer = setInterval(() => {
      if (this.ws && seq === this.connectSeq) {
        void this.ws.write(JSON.stringify({ type: "ping" })).catch(() => {});
      }
    }, 20_000);

    try {
      const info = appInfo();
      const snapshot = (await this.request("sync.hello", {
        deviceName: makeDeviceName(),
        platform: platform.os,
        appVersion: info.version ?? "0.1.0",
      })) as SyncSnapshot;

      if (seq !== this.connectSeq) return false;
      this.applyFullSnapshot(snapshot);
      batch(() => {
        this.connectionState.set("connected");
        this.connectionError.set(null);
      });

      // Update saved host metadata with live host name & timestamp
      this.hosts.update((list) =>
        list.map((h) =>
          h.id === host.id
            ? {
                ...h,
                name: snapshot.host?.name || h.name,
                lastConnectedMs: Date.now(),
                lastHostOs: snapshot.host?.os ?? h.lastHostOs,
              }
            : h,
        ),
      );
      this.persistHosts();
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (seq === this.connectSeq) {
        this.disconnectInternal(false);
        batch(() => {
          this.connectionError.set(msg);
          this.connectionState.set("error");
        });
        this.scheduleReconnect();
      }
      return false;
    }
  }

  private async runReadLoop(conn: WebSocketConnection, seq: number): Promise<void> {
    try {
      while (seq === this.connectSeq) {
        const msg = await conn.read();
        if (msg === null) break;
        if (typeof msg !== "string") continue;
        this.handleIncomingFrame(msg);
      }
    } catch (err) {
      if (seq === this.connectSeq && !this.intentionalClose) {
        this.connectionError.set(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (seq === this.connectSeq) {
        this.clearTimers();
        this.ws = null;
        this.rejectAllPending("Connection closed");
        if (!this.intentionalClose) {
          this.connectionState.set("reconnecting");
          this.scheduleReconnect();
        }
      }
    }
  }

  private scheduleReconnect(): void {
    if (this.intentionalClose || !this.activeHost()) return;
    if (this.reconnectTimer) return;
    const delayMs = Math.min(15_000, 1500 * Math.pow(2, Math.min(this.reconnectAttempt, 4)));
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.intentionalClose && this.activeHost() && lifecycle() === "active") {
        void this.connectActiveHost();
      }
    }, delayMs);
  }

  private handleIncomingFrame(raw: string): void {
    let frame: SyncResponseFrame | SyncEventFrame;
    try {
      frame = JSON.parse(raw) as SyncResponseFrame | SyncEventFrame;
    } catch {
      return;
    }
    if (!frame || typeof frame !== "object") return;

    if (frame.type === "res") {
      const p = this.pending.get(frame.id);
      if (!p) return;
      this.pending.delete(frame.id);
      clearTimeout(p.timer);
      if (frame.ok) {
        p.resolve(frame.data);
      } else {
        p.reject(new Error(frame.error || "Remote sync request failed"));
      }
      return;
    }

    if (frame.type === "event") {
      this.lastSyncMs.set(Date.now());
      switch (frame.event) {
        case "snapshot.full":
          this.applyFullSnapshot(frame.data as SyncSnapshot);
          break;
        case "snapshot.session":
          this.session.set(frame.data as SyncedSessionState);
          break;
        case "snapshot.projects":
          this.projects.set(frame.data as ProjectEntry[]);
          break;
        case "snapshot.bot":
          this.bot.set(frame.data as SyncedBotState);
          break;
        case "pong":
          break;
      }
    }
  }

  private applyFullSnapshot(snap: SyncSnapshot): void {
    if (!snap) return;
    batch(() => {
      if (snap.host) this.hostInfo.set(snap.host);
      if (Array.isArray(snap.projects)) this.projects.set(snap.projects);
      if (snap.session) this.session.set(snap.session);
      if (snap.bot) this.bot.set(snap.bot);
      this.lastSyncMs.set(Date.now());
    });
  }

  async request<T = unknown>(
    method: SyncMethod,
    params?: Record<string, unknown>,
    timeoutMs = 20_000,
  ): Promise<T> {
    const conn = this.ws;
    if (!conn) {
      throw new Error(bi("Not connected to Desktop host.", "尚未连接到桌面宿主机。"));
    }
    const id = `r-${++this.reqCounter}`;
    const frame: SyncRequestFrame = { type: "req", id, method, params };
    const payload = JSON.stringify(frame);

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(bi(`Request timed out (${method})`, `请求超时（${method}）`)));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (data) => resolve(data as T),
        reject,
        timer,
      });

      conn.write(payload).catch((err) => {
        const entry = this.pending.get(id);
        if (entry) {
          this.pending.delete(id);
          clearTimeout(entry.timer);
          entry.reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    });
  }

  // ── Remote Session Operations ────────────────────────────────────────────────

  async refreshAll(): Promise<void> {
    if (!this.isConnected()) {
      await this.connectActiveHost();
      return;
    }
    this.refreshing.set(true);
    try {
      const snap = await this.request<SyncSnapshot>("sync.snapshot");
      this.applyFullSnapshot(snap);
    } catch (err) {
      this.actionError.set(err instanceof Error ? err.message : String(err));
    } finally {
      this.refreshing.set(false);
    }
  }

  async openSession(projectPath: string, sessionPath: string): Promise<boolean> {
    this.openingSession.set(true);
    this.actionError.set(null);
    try {
      const res = await this.request<{ projects: ProjectEntry[]; session: SyncedSessionState }>(
        "sessions.open",
        { projectPath, sessionPath },
        30_000,
      );
      batch(() => {
        if (res.projects) this.projects.set(res.projects);
        if (res.session) this.session.set(res.session);
      });
      return true;
    } catch (err) {
      this.actionError.set(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      this.openingSession.set(false);
    }
  }

  async newSession(projectPath: string): Promise<boolean> {
    this.openingSession.set(true);
    this.actionError.set(null);
    try {
      const res = await this.request<{ projects: ProjectEntry[]; session: SyncedSessionState }>(
        "sessions.new",
        { projectPath },
        30_000,
      );
      batch(() => {
        if (res.projects) this.projects.set(res.projects);
        if (res.session) this.session.set(res.session);
      });
      return true;
    } catch (err) {
      this.actionError.set(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      this.openingSession.set(false);
    }
  }

  async sendSessionPrompt(
    mode: "auto" | "steer" | "followUp" = "auto",
    explicitText?: string,
  ): Promise<boolean> {
    const text = (explicitText ?? this.sessionDraft()).trim();
    if (!text) return false;
    if (explicitText === undefined) this.sessionDraft.set("");
    this.actionError.set(null);
    try {
      await this.request("sessions.prompt", { text, mode });
      return true;
    } catch (err) {
      if (explicitText === undefined) this.sessionDraft.set(text);
      this.actionError.set(err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  async abortSession(): Promise<void> {
    try {
      await this.request("sessions.abort");
    } catch (err) {
      this.actionError.set(err instanceof Error ? err.message : String(err));
    }
  }

  async setModel(key: string): Promise<void> {
    try {
      const res = await this.request<{ session: SyncedSessionState }>("sessions.setModel", { key });
      if (res.session) this.session.set(res.session);
    } catch (err) {
      this.actionError.set(err instanceof Error ? err.message : String(err));
    }
  }

  async setThinking(level: string): Promise<void> {
    try {
      const res = await this.request<{ session: SyncedSessionState }>("sessions.setThinking", {
        level,
      });
      if (res.session) this.session.set(res.session);
    } catch (err) {
      this.actionError.set(err instanceof Error ? err.message : String(err));
    }
  }

  async respondExtensionUi(
    response:
      | { id: string; value: string }
      | { id: string; confirmed: boolean }
      | { id: string; cancelled: true },
  ): Promise<void> {
    // Optimistically remove from local queue immediately for crisp mobile feel.
    this.session.update((s) => ({
      ...s,
      extensionUiQueue: s.extensionUiQueue.filter((q) => q.id !== response.id),
    }));
    try {
      await this.request("sessions.respondExtensionUi", response as Record<string, unknown>);
    } catch (err) {
      this.actionError.set(err instanceof Error ? err.message : String(err));
    }
  }

  async compactSession(): Promise<void> {
    try {
      await this.request("sessions.compact", {}, 45_000);
    } catch (err) {
      this.actionError.set(err instanceof Error ? err.message : String(err));
    }
  }

  async undoSession(): Promise<void> {
    try {
      const res = await this.request<{ session: SyncedSessionState }>("sessions.undo");
      if (res.session) this.session.set(res.session);
    } catch (err) {
      this.actionError.set(err instanceof Error ? err.message : String(err));
    }
  }

  async deleteSession(sessionPath: string): Promise<void> {
    try {
      const res = await this.request<{ projects: ProjectEntry[]; session: SyncedSessionState }>(
        "sessions.delete",
        { sessionPath },
      );
      batch(() => {
        if (res.projects) this.projects.set(res.projects);
        if (res.session) this.session.set(res.session);
      });
    } catch (err) {
      this.actionError.set(err instanceof Error ? err.message : String(err));
    }
  }

  async addProjectPath(path: string): Promise<boolean> {
    try {
      const res = await this.request<{ projects: ProjectEntry[]; session: SyncedSessionState }>(
        "sessions.addProject",
        { path },
        30_000,
      );
      batch(() => {
        if (res.projects) this.projects.set(res.projects);
        if (res.session) this.session.set(res.session);
      });
      return true;
    } catch (err) {
      this.actionError.set(err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  // ── Remote Bot Operations ────────────────────────────────────────────────────

  async sendBotMessage(explicitText?: string): Promise<boolean> {
    const text = (explicitText ?? this.botDraft()).trim();
    if (!text) return false;
    if (explicitText === undefined) this.botDraft.set("");
    this.actionError.set(null);
    try {
      await this.request("bot.send", { text });
      return true;
    } catch (err) {
      if (explicitText === undefined) this.botDraft.set(text);
      this.actionError.set(err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  async abortBot(): Promise<void> {
    try {
      await this.request("bot.abort");
    } catch (err) {
      this.actionError.set(err instanceof Error ? err.message : String(err));
    }
  }

  async markBotRead(): Promise<void> {
    if (this.bot().unreadCount === 0) return;
    this.bot.update((b) => ({ ...b, unreadCount: 0 }));
    try {
      await this.request("bot.markRead");
    } catch {
      // Non-fatal
    }
  }

  async toggleBotTimer(id: string): Promise<void> {
    try {
      const res = await this.request<{ bot: SyncedBotState }>("bot.toggleTimer", { id });
      if (res.bot) this.bot.set(res.bot);
    } catch (err) {
      this.actionError.set(err instanceof Error ? err.message : String(err));
    }
  }

  async runBotTimerNow(id: string): Promise<void> {
    try {
      await this.request("bot.runTimerNow", { id });
    } catch (err) {
      this.actionError.set(err instanceof Error ? err.message : String(err));
    }
  }

  async saveBotTimer(input: Record<string, unknown>): Promise<boolean> {
    try {
      const res = await this.request<{ bot: SyncedBotState }>("bot.saveTimer", { input });
      if (res.bot) this.bot.set(res.bot);
      return true;
    } catch (err) {
      this.actionError.set(err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  async deleteBotTimer(id: string): Promise<void> {
    try {
      const res = await this.request<{ bot: SyncedBotState }>("bot.deleteTimer", { id });
      if (res.bot) this.bot.set(res.bot);
    } catch (err) {
      this.actionError.set(err instanceof Error ? err.message : String(err));
    }
  }

  dispose(): void {
    this.disconnectInternal(true);
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
  }
}

export const mobileSync = new MobileSyncStore();
