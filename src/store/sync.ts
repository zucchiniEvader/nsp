import { appInfo, batch, computed, effect, platform, signal, untracked } from "nsh";
import {
  Sync,
  SyncGateway,
  type SyncClientInfo,
  type SyncConfigRecord,
  type SyncNetworkInfo,
  type SyncRequestEnvelope,
  type SyncServerStatus,
  type TimerInput,
} from "nsp-native";
import { bi } from "../i18n";
import type { ProjectEntry } from "../pi/types";
import {
  buildPairingUrl,
  DEFAULT_SYNC_PORT,
  normalizeHostBaseUrl,
  SYNC_PROTOCOL_VERSION,
  type SyncBindMode,
  type SyncedBotState,
  type SyncedSessionState,
  type SyncEventFrame,
  type SyncEventName,
  type SyncRequestFrame,
  type SyncResponseFrame,
  type SyncSnapshot,
} from "../sync/protocol";
import { encodeQrMatrix, type QrMatrix } from "../sync/qr";
import { botStore, localTzOffsetMinutes } from "./bot";
import { sessionStore } from "./session";

export interface SyncEndpointOption {
  kind: "https" | "tailscale" | "lan" | "local";
  label: string;
  url: string;
}

class SyncStore {
  readonly config = signal<SyncConfigRecord>({
    enabled: false,
    port: DEFAULT_SYNC_PORT,
    bindMode: "all",
    token: "",
    publicUrl: "",
    hostName: "NSP Host",
  });
  readonly network = signal<SyncNetworkInfo>({
    hostName: "NSP Host",
    tailscaleRunning: false,
    tailscaleIp: null,
    tailscaleDns: null,
    lanIps: [],
  });
  readonly status = signal<SyncServerStatus>({
    running: false,
    bindAddr: "0.0.0.0",
    port: DEFAULT_SYNC_PORT,
    error: null,
  });
  readonly clients = signal<SyncClientInfo[]>([]);
  readonly loadingNetwork = signal<boolean>(false);
  readonly busy = signal<boolean>(false);
  readonly error = signal<string | null>(null);
  readonly feedback = signal<string | null>(null);

  /** Ordered list of reachable URLs for this host (HTTPS / Tailscale / LAN / Local). */
  readonly endpoints = computed<SyncEndpointOption[]>(() => {
    const cfg = this.config();
    const net = this.network();
    const port = this.status().running ? this.status().port : cfg.port || DEFAULT_SYNC_PORT;
    const out: SyncEndpointOption[] = [];
    const seen = new Set<string>();
    const add = (kind: SyncEndpointOption["kind"], label: string, rawUrl: string) => {
      const url = normalizeHostBaseUrl(rawUrl, port);
      if (!url || seen.has(url)) return;
      seen.add(url);
      out.push({ kind, label, url });
    };

    if (cfg.publicUrl.trim()) {
      add("https", bi("Custom / HTTPS", "自定义 / HTTPS"), cfg.publicUrl);
    }
    if (net.tailscaleIp) {
      add("tailscale", "Tailscale IP", `http://${net.tailscaleIp}:${port}`);
    }
    if (net.tailscaleDns) {
      add("tailscale", "Tailscale MagicDNS", `http://${net.tailscaleDns}:${port}`);
    }
    if (cfg.bindMode !== "tailscale" && cfg.bindMode !== "localhost") {
      for (const lan of net.lanIps) {
        add("lan", bi("LAN", "局域网"), `http://${lan}:${port}`);
      }
    }
    add("local", bi("Localhost", "本机"), `http://127.0.0.1:${port}`);
    return out;
  });

  readonly primaryUrl = computed<string>(() => this.endpoints()[0]?.url ?? "");

  readonly pairingUrl = computed<string>(() => {
    const cfg = this.config();
    const eps = this.endpoints();
    if (!cfg.token || eps.length === 0) return "";
    // Prefer external/Tailscale/LAN endpoints in QR payload, keeping up to 3 fallbacks
    const external = eps.filter((e) => e.kind !== "local");
    const chosen = external.length > 0 ? external : eps;
    return buildPairingUrl({
      url: chosen[0].url,
      fallbackUrls: chosen.slice(1, 4).map((e) => e.url),
      token: cfg.token,
      name: cfg.hostName || this.network().hostName || "NSP Host",
    });
  });

  readonly qrMatrix = computed<QrMatrix | null>(() => {
    const link = this.pairingUrl();
    if (!link) return null;
    return encodeQrMatrix(link);
  });

  private gateway: SyncGateway | null = null;
  private stopRequest: (() => void) | null = null;
  private stopClients: (() => void) | null = null;
  private stopStatus: (() => void) | null = null;
  private initialized = false;
  private hydratingHello = false;
  private revision = 0;
  private sessionBroadcastTimer: ReturnType<typeof setTimeout> | null = null;
  private projectsBroadcastTimer: ReturnType<typeof setTimeout> | null = null;
  private botBroadcastTimer: ReturnType<typeof setTimeout> | null = null;
  private feedbackTimer: ReturnType<typeof setTimeout> | null = null;

  private flashFeedback(msg: string): void {
    if (this.feedbackTimer) clearTimeout(this.feedbackTimer);
    this.feedback.set(msg);
    this.feedbackTimer = setTimeout(() => {
      this.feedback.set(null);
      this.feedbackTimer = null;
    }, 3200);
  }

  private effectsInstalled = false;

  /** Loads sync config, discovers Tailscale/LAN addresses, and auto-starts gateway if enabled. */
  async initialize(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    try {
      const cfg = Sync.loadConfig();
      this.config.set(cfg);
    } catch (err) {
      this.error.set(err instanceof Error ? err.message : String(err));
    }

    await this.refreshNetwork();

    if (this.config().enabled) {
      await this.startServer();
    }
  }

  async refreshNetwork(): Promise<void> {
    this.loadingNetwork.set(true);
    try {
      const net = await Sync.detectNetwork();
      this.network.set(net);
    } catch {
      // Non-fatal network detection failure
    } finally {
      this.loadingNetwork.set(false);
    }
  }

  private resolveBindAddr(cfg: SyncConfigRecord): string {
    const mode = cfg.bindMode as SyncBindMode;
    if (mode === "localhost") return "127.0.0.1";
    if (mode === "tailscale") {
      const tsIp = this.network().tailscaleIp;
      if (tsIp) return tsIp;
    }
    return "0.0.0.0";
  }

  private ensureGateway(): SyncGateway {
    if (this.gateway) return this.gateway;
    const gw = new SyncGateway();
    this.stopRequest = gw.onRequest((env) => {
      void this.handleClientRequest(env);
    });
    this.stopClients = gw.onClientsChanged((list) => {
      const prev = this.clients();
      const same =
        prev.length === list.length &&
        prev.every(
          (p, i) =>
            p.id === list[i].id &&
            p.deviceName === list[i].deviceName &&
            p.platform === list[i].platform &&
            p.remoteAddr === list[i].remoteAddr,
        );
      if (!same) this.clients.set(list);
    });
    this.stopStatus = gw.onStatus((st) => {
      this.status.set(st);
      if (st.error) this.error.set(st.error);
    });
    this.gateway = gw;
    return gw;
  }

  async startServer(): Promise<boolean> {
    this.busy.set(true);
    this.error.set(null);
    try {
      const cfg = this.config();
      const bindAddr = this.resolveBindAddr(cfg);
      const gw = this.ensureGateway();
      const st = await gw.start(
        bindAddr,
        cfg.port || DEFAULT_SYNC_PORT,
        cfg.token,
        cfg.hostName || this.network().hostName || "NSP Host",
      );
      this.status.set(st);
      return st.running;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.error.set(msg);
      this.status.update((prev) => ({ ...prev, running: false, error: msg }));
      return false;
    } finally {
      this.busy.set(false);
    }
  }

  stopServer(): void {
    try {
      this.gateway?.stop();
    } catch {
      // Ignore already stopped
    }
    batch(() => {
      this.clients.set([]);
      this.status.update((prev) => ({ ...prev, running: false, error: null }));
    });
  }

  async setEnabled(enabled: boolean): Promise<boolean> {
    this.busy.set(true);
    this.error.set(null);
    try {
      const next = Sync.saveConfig({ ...this.config(), enabled });
      this.config.set(next);
      if (enabled) {
        const ok = await this.startServer();
        if (ok) {
          this.flashFeedback(bi("Remote sync server started", "远程同步服务已启动"));
        }
        return ok;
      } else {
        this.stopServer();
        this.flashFeedback(bi("Remote sync server stopped", "远程同步服务已停止"));
        return true;
      }
    } catch (err) {
      this.error.set(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      this.busy.set(false);
    }
  }

  async updateConfig(patch: Partial<SyncConfigRecord>): Promise<boolean> {
    this.busy.set(true);
    this.error.set(null);
    try {
      const prev = this.config();
      const saved = Sync.saveConfig({ ...prev, ...patch });
      this.config.set(saved);
      if (saved.enabled) {
        const ok = await this.startServer();
        if (ok) {
          this.flashFeedback(bi("Sync settings applied", "同步配置已生效"));
        }
        return ok;
      } else {
        this.stopServer();
        this.flashFeedback(bi("Sync settings saved", "同步配置已保存"));
        return true;
      }
    } catch (err) {
      this.error.set(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      this.busy.set(false);
    }
  }

  async rotateToken(): Promise<boolean> {
    this.busy.set(true);
    this.error.set(null);
    try {
      const saved = Sync.rotateToken();
      this.config.set(saved);
      if (this.gateway?.isRunning()) {
        this.gateway.updateToken(saved.token, true);
      }
      this.flashFeedback(
        bi(
          "Pairing token rotated — existing devices disconnected",
          "配对令牌已重置，已断开旧设备连接",
        ),
      );
      return true;
    } catch (err) {
      this.error.set(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      this.busy.set(false);
    }
  }

  disconnectClient(clientId: string): void {
    try {
      this.gateway?.disconnectClient(clientId);
    } catch {
      // Ignore
    }
  }

  /** Builds a plain JSON-serializable snapshot of all added projects & their sessions. */
  buildProjectsSnapshot(): ProjectEntry[] {
    return untracked(() =>
      sessionStore.projects().map((p) => ({
        ...p,
        sessions: sessionStore.sessionsForProject(p),
      })),
    );
  }

  /**
   * Builds a bounded, plain JSON-serializable snapshot of the active Pi session so
   * large tool outputs or multi-hour sessions never exceed WebSocket frame limits.
   */
  buildSessionSnapshot(): SyncedSessionState {
    const MAX_ITEMS = 80;
    const MAX_TOOL_TEXT = 12_000;
    const MAX_THINKING = 12_000;
    const clip = (s: string, max: number) =>
      s.length > max ? `${s.slice(0, max)}\n… (truncated for mobile sync)` : s;

    return untracked(() => {
      const rawItems = sessionStore.items();
      const sliced = rawItems.length > MAX_ITEMS ? rawItems.slice(-MAX_ITEMS) : rawItems;
      const items = sliced.map((item) => {
        if (item.kind === "user" && item.images && item.images.length > 0) {
          // Avoid pushing multi-megabyte raw base64 screenshots in every live sync delta.
          const label = `[${item.images.length} image${item.images.length === 1 ? "" : "s"} attached]`;
          return {
            ...item,
            text: item.text ? `${item.text}\n${label}` : label,
            images: undefined,
          };
        }
        if (item.kind !== "assistant") return item;
        return {
          ...item,
          thinking: clip(item.thinking, MAX_THINKING),
          toolCalls: item.toolCalls.map((tc) => ({
            ...tc,
            argsRaw: clip(tc.argsRaw, 4_000),
            partialText: clip(tc.partialText, MAX_TOOL_TEXT),
            resultText: clip(tc.resultText, MAX_TOOL_TEXT),
          })),
        };
      });

      const compactModels = sessionStore.models().map((m) => ({
        id: m.id,
        name: m.name,
        provider: m.provider,
        reasoning: m.reasoning,
      }));
      const rawCurrentModel = sessionStore.currentModel();
      const compactCurrentModel = rawCurrentModel
        ? {
            id: rawCurrentModel.id,
            name: rawCurrentModel.name,
            provider: rawCurrentModel.provider,
            reasoning: rawCurrentModel.reasoning,
          }
        : null;

      return {
        workspace: sessionStore.workspace(),
        sessionId: sessionStore.activeSessionId(),
        sessionFile: sessionStore.activeSessionFile(),
        sessionName: sessionStore.sessionName(),
        connection: sessionStore.connection(),
        errorBanner: sessionStore.errorBanner(),
        isStreaming: sessionStore.isStreaming(),
        isCompacting: sessionStore.isCompacting(),
        isSwitchingSession: sessionStore.isSwitchingSession(),
        liveActivity: sessionStore.liveActivity(),
        models: compactModels,
        currentModel: compactCurrentModel,
        thinkingLevels: sessionStore.thinkingLevels(),
        thinkingLevel: sessionStore.thinkingLevel(),
        items,
        stats: sessionStore.stats(),
        extensionUiQueue: sessionStore.extensionUiQueue(),
        steeringQueue: sessionStore.steeringQueue(),
        followUpQueue: sessionStore.followUpQueue(),
        canUndo: sessionStore.canUndo(),
        canRedo: sessionStore.canRedo(),
      };
    });
  }

  /** Builds a bounded, plain JSON-serializable snapshot of the Always-On Bot. */
  buildBotSnapshot(): SyncedBotState {
    return untracked(() => {
      const timeline = botStore.timeline();
      const runs = botStore.runs();
      const dispatches = botStore.dispatches();
      return {
        timeline: timeline.length > 120 ? timeline.slice(-120) : timeline,
        timers: botStore.timers(),
        runs: runs.length > 50 ? runs.slice(0, 50) : runs,
        dispatches: dispatches.length > 40 ? dispatches.slice(0, 40) : dispatches,
        unreadCount: botStore.unreadCount(),
        armedTimerCount: botStore.armedTimerCount(),
        nextWakeMs: botStore.nextWakeMs(),
        botAwake: botStore.botAwake(),
        isConnecting: botStore.isConnecting(),
        isStreaming: botStore.isStreaming(),
        liveActivity: botStore.liveActivity(),
        liveTurn: botStore.liveTurn(),
        runningTimerId: botStore.runningTimerId(),
      };
    });
  }

  buildFullSnapshot(): SyncSnapshot {
    const info = appInfo();
    return {
      revision: ++this.revision,
      serverTimeMs: Date.now(),
      host: {
        name: this.config().hostName || this.network().hostName || "NSP Host",
        os: platform.os,
        version: info.version ?? "0.1.0",
        protocolVersion: SYNC_PROTOCOL_VERSION,
      },
      projects: this.buildProjectsSnapshot(),
      session: this.buildSessionSnapshot(),
      bot: this.buildBotSnapshot(),
    };
  }

  private broadcastEvent(event: SyncEventName, data: unknown): void {
    if (!this.gateway || this.clients().length === 0) return;
    const frame: SyncEventFrame = {
      type: "event",
      event,
      revision: ++this.revision,
      data,
    };
    try {
      this.gateway.broadcast(JSON.stringify(frame));
    } catch {
      // Non-fatal broadcast error
    }
  }

  private scheduleBroadcast(channel: "session" | "projects" | "bot", delayMs = 75): void {
    if (this.hydratingHello || untracked(() => this.clients().length) === 0) return;
    if (channel === "session") {
      if (this.sessionBroadcastTimer) return;
      this.sessionBroadcastTimer = setTimeout(() => {
        this.sessionBroadcastTimer = null;
        this.broadcastEvent("snapshot.session", this.buildSessionSnapshot());
      }, delayMs);
    } else if (channel === "projects") {
      if (this.projectsBroadcastTimer) return;
      this.projectsBroadcastTimer = setTimeout(() => {
        this.projectsBroadcastTimer = null;
        this.broadcastEvent("snapshot.projects", this.buildProjectsSnapshot());
      }, delayMs);
    } else {
      if (this.botBroadcastTimer) return;
      this.botBroadcastTimer = setTimeout(() => {
        this.botBroadcastTimer = null;
        this.broadcastEvent("snapshot.bot", this.buildBotSnapshot());
      }, delayMs);
    }
  }

  /**
   * Watches reactive Desktop stores and coalesces live state updates out to connected
   * mobile clients. Must be invoked synchronously inside the reactive root (`AppShell`).
   * Does zero serialization when no mobile client is connected.
   */
  installBroadcastEffects(): void {
    if (this.effectsInstalled) return;
    this.effectsInstalled = true;
    // 1. Active session transcript, streaming deltas, models, and interactive extension prompts
    effect(() => {
      void sessionStore.workspace();
      void sessionStore.activeSessionId();
      void sessionStore.activeSessionFile();
      void sessionStore.sessionName();
      void sessionStore.connection();
      void sessionStore.errorBanner();
      const streaming = sessionStore.isStreaming();
      void sessionStore.isCompacting();
      void sessionStore.isSwitchingSession();
      void sessionStore.liveActivity();
      void sessionStore.models();
      void sessionStore.currentModel();
      void sessionStore.thinkingLevels();
      void sessionStore.thinkingLevel();
      void sessionStore.items();
      void sessionStore.stats();
      const extQueue = sessionStore.extensionUiQueue();
      void sessionStore.steeringQueue();
      void sessionStore.followUpQueue();
      if (untracked(() => this.clients().length) === 0) return;
      // Push extension UI prompts and turn completions nearly immediately; throttle token deltas to ~75ms.
      this.scheduleBroadcast("session", extQueue.length > 0 || !streaming ? 16 : 75);
    });

    // 2. Projects & session list changes
    effect(() => {
      void sessionStore.projects();
      void sessionStore.activeSessionId();
      void sessionStore.sessionName();
      if (untracked(() => this.clients().length) === 0) return;
      this.scheduleBroadcast("projects", 60);
    });

    // 3. Always-On Bot timeline, live stream, timers, runs & background dispatches
    effect(() => {
      void botStore.timeline();
      void botStore.timers();
      void botStore.runs();
      void botStore.dispatches();
      void botStore.unreadCount();
      void botStore.armedTimerCount();
      void botStore.nextWakeMs();
      void botStore.botAwake();
      void botStore.isConnecting();
      const botStreaming = botStore.isStreaming();
      void botStore.liveActivity();
      void botStore.liveTurn();
      void botStore.runningTimerId();
      if (untracked(() => this.clients().length) === 0) return;
      this.scheduleBroadcast("bot", botStreaming ? 75 : 20);
    });
  }

  private sendResponse(clientId: string, res: SyncResponseFrame): void {
    try {
      this.gateway?.sendToClient(clientId, JSON.stringify(res));
    } catch {
      // Ignore closed client
    }
  }

  private async ensureAllProjectSessionsLoaded(): Promise<void> {
    const hasUnloaded = sessionStore.projects().some((p) => !p.sessionsLoaded);
    if (hasUnloaded || sessionStore.projects().length === 0) {
      await sessionStore.refreshProjects(true);
    }
  }

  private async handleClientRequest(env: SyncRequestEnvelope): Promise<void> {
    let req: SyncRequestFrame;
    try {
      req = JSON.parse(env.requestJson) as SyncRequestFrame;
    } catch {
      return;
    }
    if (!req || req.type !== "req" || typeof req.id !== "string" || typeof req.method !== "string") {
      return;
    }

    const params = (req.params ?? {}) as Record<string, unknown>;
    try {
      const data = await this.dispatchMethod(req.method, params);
      this.sendResponse(env.clientId, {
        type: "res",
        id: req.id,
        ok: true,
        data,
      });
    } catch (err) {
      this.sendResponse(env.clientId, {
        type: "res",
        id: req.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async dispatchMethod(
    method: SyncRequestFrame["method"],
    params: Record<string, unknown>,
  ): Promise<unknown> {
    switch (method) {
      case "sync.hello":
      case "sync.snapshot": {
        this.hydratingHello = true;
        try {
          await this.ensureAllProjectSessionsLoaded();
          await botStore.refreshState();
        } finally {
          this.hydratingHello = false;
        }
        return this.buildFullSnapshot();
      }

      case "sessions.refresh": {
        await sessionStore.refreshProjects(true);
        return {
          projects: this.buildProjectsSnapshot(),
          session: this.buildSessionSnapshot(),
        };
      }

      case "sessions.open": {
        const projectPath = typeof params.projectPath === "string" ? params.projectPath : "";
        const sessionPath = typeof params.sessionPath === "string" ? params.sessionPath : "";
        if (!projectPath) throw new Error("projectPath is required.");
        await this.ensureAllProjectSessionsLoaded();
        const proj = sessionStore.projects().find((p) => p.path === projectPath);
        const target = proj
          ? sessionStore
              .sessionsForProject(proj)
              .find((s) => s.path === sessionPath || (sessionPath && s.id === sessionPath))
          : undefined;

        if (target && !target.isDraft) {
          await sessionStore.switchSession(target);
        } else if (sessionPath) {
          await sessionStore.openWorkspace(projectPath, { sessionPath, promote: false });
        } else {
          await sessionStore.openWorkspace(projectPath, { promote: false });
        }
        return {
          projects: this.buildProjectsSnapshot(),
          session: this.buildSessionSnapshot(),
        };
      }

      case "sessions.new": {
        const projectPath = typeof params.projectPath === "string" ? params.projectPath : undefined;
        await sessionStore.newSession(projectPath);
        return {
          projects: this.buildProjectsSnapshot(),
          session: this.buildSessionSnapshot(),
        };
      }

      case "sessions.prompt": {
        const text = typeof params.text === "string" ? params.text : "";
        const mode =
          params.mode === "steer" || params.mode === "followUp" ? params.mode : "auto";
        const projectPath = typeof params.projectPath === "string" ? params.projectPath : "";
        const sessionPath = typeof params.sessionPath === "string" ? params.sessionPath : "";

        // If client explicitly targets a different session than currently active, switch first.
        if (
          projectPath &&
          ((sessionPath && sessionStore.activeSessionFile() !== sessionPath) ||
            (!sessionPath && sessionStore.workspace()?.path !== projectPath))
        ) {
          await this.dispatchMethod("sessions.open", { projectPath, sessionPath });
        }

        await sessionStore.submitRemotePrompt(text, mode);
        return { ok: true };
      }

      case "sessions.abort": {
        await sessionStore.abortRun();
        return { ok: true };
      }

      case "sessions.setModel": {
        const key = typeof params.key === "string" ? params.key : "";
        if (!key) throw new Error("Model key is required.");
        await sessionStore.selectModelByKey(key);
        return { session: this.buildSessionSnapshot() };
      }

      case "sessions.setThinking": {
        const level = typeof params.level === "string" ? params.level : "";
        if (!level) throw new Error("Thinking level is required.");
        await sessionStore.selectThinkingLevel(level);
        return { session: this.buildSessionSnapshot() };
      }

      case "sessions.respondExtensionUi": {
        const id = typeof params.id === "string" ? params.id : "";
        if (!id) throw new Error("Prompt id is required.");
        if (params.cancelled === true) {
          sessionStore.respondExtensionUi({ id, cancelled: true });
        } else if (typeof params.confirmed === "boolean") {
          sessionStore.respondExtensionUi({ id, confirmed: params.confirmed });
        } else {
          sessionStore.respondExtensionUi({
            id,
            value: typeof params.value === "string" ? params.value : "",
          });
        }
        return { ok: true };
      }

      case "sessions.compact": {
        await sessionStore.compactContext();
        return { session: this.buildSessionSnapshot() };
      }

      case "sessions.undo": {
        const ok = await sessionStore.undoLastTurn();
        return { ok, session: this.buildSessionSnapshot() };
      }

      case "sessions.redo": {
        const ok = await sessionStore.redoUndo();
        return { ok, session: this.buildSessionSnapshot() };
      }

      case "sessions.rename": {
        const sessionPath = typeof params.sessionPath === "string" ? params.sessionPath : "";
        const name = typeof params.name === "string" ? params.name : "";
        await this.ensureAllProjectSessionsLoaded();
        for (const p of sessionStore.projects()) {
          const found = sessionStore.sessionsForProject(p).find((s) => s.path === sessionPath);
          if (found) {
            await sessionStore.renameSession(found, name);
            return { projects: this.buildProjectsSnapshot(), session: this.buildSessionSnapshot() };
          }
        }
        throw new Error("Session not found.");
      }

      case "sessions.delete": {
        const sessionPath = typeof params.sessionPath === "string" ? params.sessionPath : "";
        await this.ensureAllProjectSessionsLoaded();
        for (const p of sessionStore.projects()) {
          const found = sessionStore.sessionsForProject(p).find((s) => s.path === sessionPath);
          if (found) {
            const ok = await sessionStore.deleteSession(found);
            return { ok, projects: this.buildProjectsSnapshot(), session: this.buildSessionSnapshot() };
          }
        }
        throw new Error("Session not found.");
      }

      case "sessions.addProject": {
        const path = typeof params.path === "string" ? params.path.trim() : "";
        if (!path) throw new Error("Project path is required.");
        const ok = await sessionStore.openWorkspace(path, { promote: true });
        if (!ok) throw new Error(sessionStore.errorBanner() || "Failed to open project path.");
        await sessionStore.refreshProjects(true);
        return {
          projects: this.buildProjectsSnapshot(),
          session: this.buildSessionSnapshot(),
        };
      }

      case "bot.refresh": {
        await botStore.refreshState();
        return { bot: this.buildBotSnapshot() };
      }

      case "bot.send": {
        const text = typeof params.text === "string" ? params.text.trim() : "";
        if (!text) throw new Error("Message cannot be empty.");
        void botStore.sendMessage(text);
        return { ok: true };
      }

      case "bot.abort": {
        await botStore.abortRun();
        return { ok: true };
      }

      case "bot.markRead": {
        await botStore.markReadAll();
        return { ok: true };
      }

      case "bot.toggleTimer": {
        const id = typeof params.id === "string" ? params.id : "";
        const timer = botStore.timers().find((t) => t.id === id);
        if (!timer) throw new Error("Timer not found.");
        await botStore.toggleTimer(timer);
        return { bot: this.buildBotSnapshot() };
      }

      case "bot.runTimerNow": {
        const id = typeof params.id === "string" ? params.id : "";
        const timer = botStore.timers().find((t) => t.id === id);
        if (!timer) throw new Error("Timer not found.");
        void botStore.runTimerNow(timer);
        return { ok: true };
      }

      case "bot.saveTimer": {
        const raw = (params.input ?? {}) as Partial<TimerInput>;
        const input: TimerInput = {
          id: typeof raw.id === "string" ? raw.id : null,
          name: String(raw.name ?? "").trim() || "Scheduled task",
          kind: raw.kind === "dream" ? "dream" : "prompt",
          prompt: String(raw.prompt ?? "").trim(),
          scheduleKind:
            raw.scheduleKind === "once" ||
            raw.scheduleKind === "daily" ||
            raw.scheduleKind === "weekly"
              ? raw.scheduleKind
              : "interval",
          delayMinutes: typeof raw.delayMinutes === "number" ? raw.delayMinutes : null,
          runAtMs: typeof raw.runAtMs === "number" ? raw.runAtMs : null,
          intervalMinutes: typeof raw.intervalMinutes === "number" ? raw.intervalMinutes : 60,
          timeOfDay: typeof raw.timeOfDay === "string" ? raw.timeOfDay : null,
          daysOfWeek: Array.isArray(raw.daysOfWeek) ? raw.daysOfWeek : [],
          tzOffsetMinutes:
            typeof raw.tzOffsetMinutes === "number"
              ? raw.tzOffsetMinutes
              : localTzOffsetMinutes(),
          projectPath: typeof raw.projectPath === "string" && raw.projectPath ? raw.projectPath : null,
          executionMode: raw.executionMode === "main" ? "main" : "isolated",
          enabled: raw.enabled !== false,
          createdBy: "user",
        };
        const saved = await botStore.upsertTimerRemote(input);
        return { timer: saved, bot: this.buildBotSnapshot() };
      }

      case "bot.deleteTimer": {
        const id = typeof params.id === "string" ? params.id : "";
        const timer = botStore.timers().find((t) => t.id === id);
        if (!timer) throw new Error("Timer not found.");
        await botStore.deleteTimer(timer);
        return { bot: this.buildBotSnapshot() };
      }

      default:
        throw new Error(`Unknown sync method: ${method}`);
    }
  }

  dispose(): void {
    if (this.sessionBroadcastTimer) clearTimeout(this.sessionBroadcastTimer);
    if (this.projectsBroadcastTimer) clearTimeout(this.projectsBroadcastTimer);
    if (this.botBroadcastTimer) clearTimeout(this.botBroadcastTimer);
    if (this.feedbackTimer) clearTimeout(this.feedbackTimer);
    this.stopRequest?.();
    this.stopClients?.();
    this.stopStatus?.();
    try {
      this.gateway?.stop();
      this.gateway?.dispose();
    } catch {
      // Ignore
    }
    this.gateway = null;
  }
}

export const syncStore = new SyncStore();
