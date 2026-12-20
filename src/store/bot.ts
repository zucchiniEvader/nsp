import { batch, signal } from "nsh";
import {
  Bot,
  PiClient,
  type BotRunRecord,
  type BotRunResult,
  type SessionDispatchRecord,
  type TimelineEntry,
  type TimerInput,
  type TimerRecord,
} from "nsp-native";
import { bi } from "../i18n";
import { extractTextContent, type ToolExecutionItem } from "../pi/types";
import { MAX_IMAGE_ATTACHMENTS, toPiRpcImages } from "../lib/images";
import type { ImageAttachment } from "../pi/types";
import { memoryStore } from "./memory";
import { sessionStore } from "./session";

export type BotTab = "timeline" | "schedules" | "activity" | "memory";
export type TimerScheduleKind = "once" | "interval" | "daily" | "weekly";
export type TimerKind = "prompt" | "dream";
export type TimerExecutionMode = "isolated" | "main";

export interface TimerDraft {
  id: string | null;
  name: string;
  kind: TimerKind;
  prompt: string;
  scheduleKind: TimerScheduleKind;
  delayMinutes: string;
  intervalMinutes: string;
  timeOfDay: string;
  daysOfWeek: number[];
  projectPath: string; // "" means Global Bot
  executionMode: TimerExecutionMode;
  enabled: boolean;
}

export interface LiveBotTurn {
  thinking: string;
  text: string;
  toolCalls: ToolExecutionItem[];
  startedMs: number;
}

interface PendingRpc {
  resolve: (data: Record<string, unknown> | undefined) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const WEEKDAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function localTzOffsetMinutes(): number {
  return -new Date().getTimezoneOffset();
}

export function formatScheduleCadence(timer: TimerRecord): string {
  switch (timer.scheduleKind) {
    case "interval": {
      const m = timer.intervalMinutes ?? 60;
      if (m % 60 === 0 && m >= 60) {
        const hrs = m / 60;
        return hrs === 1 ? bi("Every hour", "每小时") : bi(`Every ${hrs}h`, `每 ${hrs} 小时`);
      }
      return bi(`Every ${m}m`, `每 ${m} 分钟`);
    }
    case "daily":
      return bi(`Daily at ${timer.timeOfDay || "09:00"}`, `每天 ${timer.timeOfDay || "09:00"}`);
    case "weekly": {
      const zhDays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
      const days =
        timer.daysOfWeek.length > 0
          ? timer.daysOfWeek
              .slice()
              .sort((a, b) => a - b)
              .map((d) => bi(WEEKDAY_LABELS[d] ?? String(d), zhDays[d] ?? String(d)))
              .join(bi(", ", "、"))
          : bi("Mon", "周一");
      return bi(`${days} at ${timer.timeOfDay || "09:00"}`, `每周${days} ${timer.timeOfDay || "09:00"}`);
    }
    case "once":
      return bi("One-shot", "单次");
    default:
      return timer.scheduleKind;
  }
}

export function formatWakeTime(ms: number | null | undefined, nowMs = Date.now()): string {
  if (!ms || !Number.isFinite(ms)) return bi("Not scheduled", "未安排");
  const diffMs = ms - nowMs;
  if (diffMs <= 0) return bi("Due now", "即将执行");
  const diffMin = Math.round(diffMs / 60_000);
  if (diffMin < 1) return bi("In <1m", "1 分钟内");
  if (diffMin < 60) return bi(`In ${diffMin}m`, `${diffMin} 分钟后`);
  const d = new Date(ms);
  const now = new Date(nowMs);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) return bi(`Today ${hh}:${mm}`, `今天 ${hh}:${mm}`);
  const tomorrow = new Date(nowMs + 86_400_000);
  const isTomorrow =
    d.getFullYear() === tomorrow.getFullYear() &&
    d.getMonth() === tomorrow.getMonth() &&
    d.getDate() === tomorrow.getDate();
  if (isTomorrow) return bi(`Tomorrow ${hh}:${mm}`, `明天 ${hh}:${mm}`);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return bi(
    `${months[d.getMonth()]} ${d.getDate()} ${hh}:${mm}`,
    `${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`,
  );
}

export function projectBasename(projectPath: string | null | undefined): string {
  if (!projectPath) return bi("Global Bot", "全局 Bot");
  const parts = projectPath.replace(/[/\\]+$/, "").split(/[/\\]/);
  return parts[parts.length - 1] || projectPath;
}

class BotStore {
  readonly activeTab = signal<BotTab>("timeline");
  readonly botRoot = signal<string>("");
  readonly workspacePath = signal<string>("");
  readonly sessionsDir = signal<string>("");

  readonly timers = signal<TimerRecord[]>([]);
  readonly timeline = signal<TimelineEntry[]>([]);
  readonly runs = signal<BotRunRecord[]>([]);
  readonly dispatches = signal<SessionDispatchRecord[]>([]);
  readonly unreadCount = signal<number>(0);
  readonly armedTimerCount = signal<number>(0);
  readonly nextWakeMs = signal<number | null>(null);

  // Interactive Bot composer & lazy PiClient state
  readonly draft = signal<string>("");
  readonly pendingImages = signal<ImageAttachment[]>([]);
  readonly botAwake = signal<boolean>(false);
  readonly isConnecting = signal<boolean>(false);
  readonly isStreaming = signal<boolean>(false);
  readonly liveActivity = signal<string | null>(null);
  readonly liveTurn = signal<LiveBotTurn | null>(null);
  readonly runningTimerId = signal<string | null>(null);

  // Schedule editor & transient UI status
  readonly editingTimer = signal<TimerDraft | null>(null);
  readonly savingTimer = signal<boolean>(false);
  readonly error = signal<string | null>(null);
  readonly feedback = signal<string | null>(null);
  readonly composerFocusSeq = signal<number>(0);
  readonly timelineScrollSeq = signal<number>(0);

  private client: PiClient | null = null;
  private stopRecord: (() => void) | null = null;
  private stopStatus: (() => void) | null = null;
  private pending = new Map<string, PendingRpc>();
  private reqCounter = 0;
  private initialized = false;
  private schedulerInterval: ReturnType<typeof setInterval> | null = null;
  private dispatchPollInterval: ReturnType<typeof setInterval> | null = null;
  private pollingDue = false;
  private pollingDispatches = false;
  private feedbackTimer: ReturnType<typeof setTimeout> | null = null;
  private isViewVisible = false;

  private projectPaths(): string[] {
    return sessionStore.projects().map((p) => p.path);
  }

  private setTransientFeedback(message: string): void {
    if (this.feedbackTimer) clearTimeout(this.feedbackTimer);
    this.feedback.set(message);
    this.feedbackTimer = setTimeout(() => {
      this.feedback.set(null);
      this.feedbackTimer = null;
    }, 3500);
  }

  /** Loads initial Bot state and arms the lightweight background Sleep-Run scheduler. */
  async initialize(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    await this.refreshState();

    // Lightweight 15-second wake check: zero work & zero tokens unless a timer is actually due.
    this.schedulerInterval = setInterval(() => {
      void this.checkDueTimers();
    }, 15_000);
  }

  setViewVisible(visible: boolean): void {
    this.isViewVisible = visible;
    if (visible && this.unreadCount() > 0) {
      this.unreadCount.set(0);
      void Bot.markRead();
    }
  }

  async onOpenBot(tab?: BotTab): Promise<void> {
    if (tab) this.activeTab.set(tab);
    this.setViewVisible(true);
    await this.refreshState();
    if (this.activeTab() === "memory") {
      void memoryStore.onOpenMemory();
    } else if (this.activeTab() === "timeline") {
      this.requestComposerFocus();
      this.requestScrollToBottom();
    }
  }

  requestComposerFocus(): void {
    this.composerFocusSeq.update((n) => n + 1);
  }

  requestScrollToBottom(): void {
    this.timelineScrollSeq.update((n) => n + 1);
  }

  /** Reloads timers, timeline, activity runs, and Outbox unread counter from disk. */
  async refreshState(): Promise<void> {
    try {
      const snap = await Bot.loadState(localTzOffsetMinutes());
      batch(() => {
        this.botRoot.set(snap.botRoot);
        this.workspacePath.set(snap.workspacePath);
        this.sessionsDir.set(snap.sessionsDir);
        this.timers.set(snap.timers);
        this.timeline.set(snap.timeline);
        this.runs.set(snap.runs);
        this.armedTimerCount.set(snap.armedTimerCount);
        this.nextWakeMs.set(snap.nextWakeMs ?? null);
        this.unreadCount.set(this.isViewVisible ? 0 : snap.unreadCount);
      });
      if (this.isViewVisible && snap.unreadCount > 0) {
        void Bot.markRead();
      }
      void this.refreshDispatches();
    } catch (err) {
      this.error.set(err instanceof Error ? err.message : String(err));
    }
  }

  /** Finds the latest background dispatch record associated with a session file path. */
  dispatchForSession(sessionPath: string): SessionDispatchRecord | undefined {
    if (!sessionPath) return undefined;
    return this.dispatches().find((d) => d.sessionPath === sessionPath);
  }

  /** Whether any background-dispatched session is currently running inside `projectPath`. */
  hasRunningDispatchInProject(projectPath: string): boolean {
    if (!projectPath) return false;
    return this.dispatches().some((d) => d.projectPath === projectPath && d.status === "running");
  }

  /**
   * Reloads background project session dispatches from disk, refreshes affected projects in
   * the left sidebar without changing the foreground view, and manages lightweight 2s polling
   * strictly while at least one background dispatch is running.
   */
  async refreshDispatches(revealProjectPath?: string | null): Promise<void> {
    if (this.pollingDispatches && !revealProjectPath) return;
    this.pollingDispatches = true;
    try {
      const prev = this.dispatches();
      const prevIds = new Set(prev.map((d) => d.id));
      const prevRunningIds = new Set(prev.filter((d) => d.status === "running").map((d) => d.id));
      const next = await Bot.listDispatches();
      this.dispatches.set(next);

      const projectsToReveal = new Set<string>();
      const projectsToRefresh = new Set<string>();
      const finishedSessions: string[] = [];

      if (revealProjectPath) {
        projectsToReveal.add(revealProjectPath);
      }

      for (const rec of next) {
        if (rec.status === "running") {
          if (!prevIds.has(rec.id)) {
            projectsToReveal.add(rec.projectPath);
          } else {
            projectsToRefresh.add(rec.projectPath);
          }
        } else if (prevRunningIds.has(rec.id)) {
          projectsToRefresh.add(rec.projectPath);
          finishedSessions.push(rec.sessionPath);
        }
      }

      for (const proj of projectsToReveal) {
        await sessionStore.revealProjectSessionInSidebar(proj);
        projectsToRefresh.delete(proj);
      }

      for (const proj of projectsToRefresh) {
        void sessionStore.refreshProjectSessions(proj);
      }
      for (const sessPath of finishedSessions) {
        void sessionStore.reloadActiveSessionIfMatches(sessPath);
      }

      const hasRunning = next.some((d) => d.status === "running");
      if (hasRunning && !this.dispatchPollInterval) {
        this.dispatchPollInterval = setInterval(() => {
          void this.refreshDispatches();
        }, 2000);
      } else if (!hasRunning && this.dispatchPollInterval) {
        clearInterval(this.dispatchPollInterval);
        this.dispatchPollInterval = null;
      }
    } catch {
      // Non-fatal dispatch poll error
    } finally {
      this.pollingDispatches = false;
    }
  }

  /** Checks whether any armed timer is due right now and runs it through the Sleep-Run queue. */
  async checkDueTimers(): Promise<void> {
    if (this.pollingDue || this.runningTimerId() !== null) return;
    const now = Date.now();
    const hasDue = this.timers().some(
      (t) => t.enabled && typeof t.nextRunMs === "number" && t.nextRunMs <= now,
    );
    if (!hasDue) return;

    this.pollingDue = true;
    try {
      const results = await Bot.pollDueTimers(this.projectPaths(), localTzOffsetMinutes());
      if (results.length > 0) {
        await this.refreshState();
        void memoryStore.refreshLive();
      }
    } catch {
      // Non-fatal background tick error
    } finally {
      this.pollingDue = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Timers / Schedules CRUD & Immediate Sleep-Run Execution
  // ---------------------------------------------------------------------------

  startNewSchedule(prefill?: Partial<TimerDraft>): void {
    this.error.set(null);
    this.activeTab.set("schedules");
    this.editingTimer.set({
      id: null,
      name: prefill?.name ?? "",
      kind: prefill?.kind ?? "prompt",
      prompt: prefill?.prompt ?? "",
      scheduleKind: prefill?.scheduleKind ?? "daily",
      delayMinutes: prefill?.delayMinutes ?? "30",
      intervalMinutes: prefill?.intervalMinutes ?? "60",
      timeOfDay: prefill?.timeOfDay ?? "09:00",
      daysOfWeek: prefill?.daysOfWeek ?? [1, 2, 3, 4, 5],
      projectPath: prefill?.projectPath ?? "",
      executionMode: prefill?.executionMode ?? "isolated",
      enabled: prefill?.enabled ?? true,
    });
  }

  editTimer(timer: TimerRecord): void {
    this.error.set(null);
    this.activeTab.set("schedules");
    this.editingTimer.set({
      id: timer.id,
      name: timer.name,
      kind: timer.kind === "dream" ? "dream" : "prompt",
      prompt: timer.prompt,
      scheduleKind: (timer.scheduleKind as TimerScheduleKind) || "daily",
      delayMinutes: "30",
      intervalMinutes: String(timer.intervalMinutes ?? 60),
      timeOfDay: timer.timeOfDay || "09:00",
      daysOfWeek: timer.daysOfWeek.length > 0 ? [...timer.daysOfWeek] : [1, 2, 3, 4, 5],
      projectPath: timer.projectPath ?? "",
      executionMode: timer.executionMode === "main" ? "main" : "isolated",
      enabled: timer.enabled,
    });
  }

  updateTimerDraft(patch: Partial<TimerDraft>): void {
    const cur = this.editingTimer();
    if (!cur) return;
    this.editingTimer.set({ ...cur, ...patch });
  }

  closeScheduleEditor(): void {
    this.editingTimer.set(null);
    this.error.set(null);
  }

  async saveTimerDraft(): Promise<boolean> {
    const d = this.editingTimer();
    if (!d || this.savingTimer()) return false;
    const name = d.name.trim();
    if (!name) {
      this.error.set("Give the schedule a name.");
      return false;
    }
    if (d.kind === "prompt" && !d.prompt.trim()) {
      this.error.set("Provide an instruction for the Bot to execute.");
      return false;
    }

    const delayNum = Math.max(1, Number.parseInt(d.delayMinutes, 10) || 30);
    const intervalNum = Math.max(1, Number.parseInt(d.intervalMinutes, 10) || 60);

    const input: TimerInput = {
      id: d.id,
      name,
      kind: d.kind,
      prompt: d.prompt.trim() || "Consolidate recent session memory.",
      scheduleKind: d.scheduleKind,
      delayMinutes: d.scheduleKind === "once" ? delayNum : null,
      runAtMs: null,
      intervalMinutes: d.scheduleKind === "interval" ? intervalNum : null,
      timeOfDay: d.scheduleKind === "daily" || d.scheduleKind === "weekly" ? d.timeOfDay.trim() : null,
      daysOfWeek: d.scheduleKind === "weekly" ? d.daysOfWeek : [],
      tzOffsetMinutes: localTzOffsetMinutes(),
      projectPath: d.projectPath.trim() ? d.projectPath.trim() : null,
      executionMode: d.executionMode,
      enabled: d.enabled,
      createdBy: "user",
    };

    this.savingTimer.set(true);
    this.error.set(null);
    try {
      const saved = await Bot.upsertTimer(input);
      await this.refreshState();
      batch(() => {
        this.editingTimer.set(null);
        this.savingTimer.set(false);
      });
      this.setTransientFeedback(`Saved schedule "${saved.name}"`);
      return true;
    } catch (err) {
      batch(() => {
        this.savingTimer.set(false);
        this.error.set(err instanceof Error ? err.message : String(err));
      });
      return false;
    }
  }

  async toggleTimer(timer: TimerRecord): Promise<void> {
    this.error.set(null);
    try {
      const updated = await Bot.toggleTimer(timer.id, !timer.enabled, localTzOffsetMinutes());
      await this.refreshState();
      this.setTransientFeedback(
        updated.enabled ? `Armed "${updated.name}"` : `Paused "${updated.name}"`,
      );
    } catch (err) {
      this.error.set(err instanceof Error ? err.message : String(err));
    }
  }

  async deleteTimer(timer: TimerRecord): Promise<void> {
    this.error.set(null);
    try {
      await Bot.deleteTimer(timer.id);
      const cur = this.editingTimer();
      if (cur && cur.id === timer.id) this.editingTimer.set(null);
      await this.refreshState();
      this.setTransientFeedback(`Deleted "${timer.name}"`);
    } catch (err) {
      this.error.set(err instanceof Error ? err.message : String(err));
    }
  }

  /** Creates or updates a timer directly (used by synced remote/mobile clients). */
  async upsertTimerRemote(input: TimerInput): Promise<TimerRecord> {
    const saved = await Bot.upsertTimer(input);
    await this.refreshState();
    return saved;
  }

  /** Marks Bot timeline entries as read across local and synced devices. */
  async markReadAll(): Promise<void> {
    this.unreadCount.set(0);
    await Bot.markRead();
  }

  async runTimerNow(timer: TimerRecord): Promise<BotRunResult | null> {
    if (this.runningTimerId() !== null) return null;
    batch(() => {
      this.runningTimerId.set(timer.id);
      this.error.set(null);
    });
    try {
      const res = await Bot.runTimerNow(timer.id, this.projectPaths(), localTzOffsetMinutes());
      await this.refreshState();
      if (timer.kind === "dream") {
        void memoryStore.refreshLive();
      }
      batch(() => {
        this.runningTimerId.set(null);
        if (!res.ok && res.error) {
          this.error.set(res.error);
        }
      });
      if (res.ok) {
        this.setTransientFeedback(`Completed "${timer.name}" — posted to Timeline`);
      }
      return res;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      batch(() => {
        this.runningTimerId.set(null);
        this.error.set(msg);
      });
      return null;
    }
  }

  /** Runs a manual Global Dream consolidation and posts a report card into the Bot timeline. */
  async runDreamIntoTimeline(): Promise<void> {
    const existingDream = this.timers().find((t) => t.kind === "dream");
    if (existingDream) {
      await this.runTimerNow(existingDream);
      return;
    }
    const res = await memoryStore.runDream("global", null);
    if (res?.record) {
      await Bot.appendTimelineEntry({
        kind: "dream_report",
        title: "Memory Dreaming (Global)",
        content: res.record.summary,
        status: res.ok ? "ok" : "error",
        timerId: null,
        timerName: "Manual Dream",
        projectPath: null,
        durationMs: res.record.durationMs,
        executionMode: "isolated",
      });
      await this.refreshState();
    }
  }

  // ---------------------------------------------------------------------------
  // Interactive Bot Conversation (Lazy Sleep-Run PiClient)
  // ---------------------------------------------------------------------------

  followUpEntry(entry: TimelineEntry): void {
    const title = entry.title || entry.timerName || "previous run";
    this.activeTab.set("timeline");
    this.draft.set(`Following up on "${title}": `);
    this.requestComposerFocus();
  }

  addPendingImages(images: ImageAttachment[]): void {
    if (images.length === 0) return;
    this.pendingImages.update((prev) => {
      const next = [...prev];
      for (const img of images) {
        if (next.length >= MAX_IMAGE_ATTACHMENTS) break;
        if (!next.some((x) => x.id === img.id)) next.push(img);
      }
      return next;
    });
  }

  removePendingImage(id: string): void {
    this.pendingImages.update((prev) => prev.filter((img) => img.id !== id));
  }

  async sendMessage(explicitText?: string): Promise<void> {
    const text = (explicitText ?? this.draft()).trim();
    const images = explicitText === undefined ? this.pendingImages() : [];
    if (!text && images.length === 0) return;

    // Built-in quick slash shortcuts inside Bot composer
    if (images.length === 0 && text.toLowerCase() === "/dream") {
      this.draft.set("");
      await this.runDreamIntoTimeline();
      return;
    }
    if (images.length === 0 && (text.toLowerCase() === "/schedules" || text.toLowerCase() === "/timers")) {
      this.draft.set("");
      this.activeTab.set("schedules");
      return;
    }
    if (images.length === 0 && text.toLowerCase() === "/memory") {
      this.draft.set("");
      this.activeTab.set("memory");
      void memoryStore.onOpenMemory();
      return;
    }

    if (this.isStreaming()) return;

    batch(() => {
      this.draft.set("");
      this.pendingImages.set([]);
      this.error.set(null);
    });

    const imageNote =
      images.length > 0
        ? `[${images.length} image${images.length === 1 ? "" : "s"} attached: ${images.map((i) => i.name).join(", ")}]`
        : "";
    const timelineContent = text && imageNote ? `${text}\n\n${imageNote}` : text || imageNote;
    const wireMessage = text || "Please inspect the attached image(s).";
    const rpcImages = images.length > 0 ? toPiRpcImages(images) : undefined;

    // Persist user message immediately into unified Bot timeline.
    try {
      const savedUser = await Bot.appendTimelineEntry({
        kind: "user",
        title: null,
        content: timelineContent,
        status: null,
        timerId: null,
        timerName: null,
        projectPath: null,
        durationMs: null,
        executionMode: "main",
      });
      this.timeline.update((list) => [...list, savedUser]);
      this.requestScrollToBottom();
    } catch (err) {
      this.error.set(err instanceof Error ? err.message : String(err));
      return;
    }

    const ready = await this.ensureBotClient();
    if (!ready) return;

    batch(() => {
      this.isStreaming.set(true);
      this.liveActivity.set("Thinking…");
      this.liveTurn.set({
        thinking: "",
        text: "",
        toolCalls: [],
        startedMs: Date.now(),
      });
    });

    try {
      await this.rpc("prompt", {
        message: wireMessage,
        ...(rpcImages ? { images: rpcImages } : {}),
      });
    } catch (err) {
      batch(() => {
        this.isStreaming.set(false);
        this.liveActivity.set(null);
        this.liveTurn.set(null);
        this.error.set(err instanceof Error ? err.message : String(err));
      });
    }
  }

  async abortRun(): Promise<void> {
    if (!this.isStreaming() || !this.client?.running) return;
    try {
      await this.rpc("abort");
    } catch {
      // Ignore abort errors
    } finally {
      await this.finalizeLiveTurn("aborted");
    }
  }

  /** Puts the interactive Bot Pi subprocess back to sleep cleanly (0 idle RAM/tokens). */
  putToSleep(): void {
    this.rejectAllPending("Bot went to sleep");
    if (this.client?.running) {
      this.client.stop();
    }
    batch(() => {
      this.botAwake.set(false);
      this.isConnecting.set(false);
      this.isStreaming.set(false);
      this.liveActivity.set(null);
      this.liveTurn.set(null);
    });
  }

  dispose(): void {
    if (this.schedulerInterval) {
      clearInterval(this.schedulerInterval);
      this.schedulerInterval = null;
    }
    if (this.dispatchPollInterval) {
      clearInterval(this.dispatchPollInterval);
      this.dispatchPollInterval = null;
    }
    if (this.feedbackTimer) {
      clearTimeout(this.feedbackTimer);
      this.feedbackTimer = null;
    }
    this.putToSleep();
    this.stopRecord?.();
    this.stopStatus?.();
    this.stopRecord = null;
    this.stopStatus = null;
  }

  private async ensureBotClient(): Promise<boolean> {
    if (this.client?.running && this.botAwake()) {
      return true;
    }
    this.isConnecting.set(true);
    this.liveActivity.set("Waking Bot…");
    try {
      const ws = this.workspacePath() || Bot.workspacePath();
      const sdir = this.sessionsDir() || Bot.sessionsDir();
      if (!this.client) {
        const client = new PiClient();
        this.stopRecord = client.onRecord((json) => this.handleRecord(json));
        this.stopStatus = client.onStatus((status) => {
          if (status.kind === "exited" || status.kind === "error") {
            this.rejectAllPending(status.message);
            batch(() => {
              this.botAwake.set(false);
              this.isConnecting.set(false);
              if (this.isStreaming()) {
                this.isStreaming.set(false);
                this.liveActivity.set(null);
              }
              if (status.kind === "error") {
                this.error.set(status.message);
              }
            });
          }
        });
        this.client = client;
      }

      await this.client.startBot(ws, sdir, this.projectPaths(), sessionStore.getPiBinaryOverride());
      batch(() => {
        this.botAwake.set(true);
        this.isConnecting.set(false);
      });
      return true;
    } catch (err) {
      batch(() => {
        this.botAwake.set(false);
        this.isConnecting.set(false);
        this.liveActivity.set(null);
        this.error.set(err instanceof Error ? err.message : String(err));
      });
      return false;
    }
  }

  private rpc(type: string, payload?: Record<string, unknown>, timeoutMs = 30_000): Promise<Record<string, unknown> | undefined> {
    if (!this.client?.running) {
      return Promise.reject(new Error("Bot Pi process is asleep."));
    }
    const id = `bot-${++this.reqCounter}`;
    const payloadJson = payload ? JSON.stringify(payload) : null;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Bot command "${type}" timed out.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.client!.sendCommand(id, type, payloadJson);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private rejectAllPending(reason: string): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    this.pending.clear();
  }

  private handleRecord(rawJson: string): void {
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(rawJson) as Record<string, unknown>;
    } catch {
      return;
    }

    if (record.type === "response" && typeof record.id === "string") {
      const pending = this.pending.get(record.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(record.id);
        if (record.success === false) {
          pending.reject(new Error(String(record.error ?? "Bot RPC request failed.")));
        } else {
          pending.resolve(record.data as Record<string, unknown> | undefined);
        }
      }
      return;
    }

    switch (record.type) {
      case "message_update": {
        const delta = record.assistantMessageEvent as Record<string, unknown> | undefined;
        if (!delta) break;
        if (delta.type === "thinking_delta" && typeof delta.delta === "string") {
          this.liveActivity.set("Thinking…");
          this.liveTurn.update((cur) =>
            cur ? { ...cur, thinking: cur.thinking + delta.delta } : cur,
          );
        } else if (delta.type === "text_delta" && typeof delta.delta === "string") {
          this.liveActivity.set("Responding…");
          this.liveTurn.update((cur) =>
            cur ? { ...cur, text: cur.text + delta.delta } : cur,
          );
        }
        break;
      }

      case "tool_execution_start": {
        const toolCallId = String(record.toolCallId ?? `tc-${Date.now()}`);
        const toolName = String(record.toolName ?? "tool");
        const args = (record.args as Record<string, unknown>) ?? {};
        this.liveActivity.set(`Running ${toolName}…`);
        this.liveTurn.update((cur) => {
          if (!cur) return cur;
          const next: ToolExecutionItem = {
            toolCallId,
            toolName,
            args,
            argsRaw: "",
            status: "running",
            partialText: "",
            resultText: "",
            isError: false,
            durationMs: null,
          };
          const idx = cur.toolCalls.findIndex((t) => t.toolCallId === toolCallId);
          const list = [...cur.toolCalls];
          if (idx >= 0) list[idx] = next;
          else list.push(next);
          return { ...cur, toolCalls: list };
        });
        break;
      }

      case "tool_execution_end": {
        const toolCallId = String(record.toolCallId ?? "");
        const toolName = String(record.toolName ?? "tool");
        const isError = record.isError === true;
        const durationMs = typeof record.durationMs === "number" ? record.durationMs : null;
        const result = record.result as Record<string, unknown> | undefined;
        const resultText = result ? extractTextContent(result.content) : "";

        this.liveTurn.update((cur) => {
          if (!cur) return cur;
          return {
            ...cur,
            toolCalls: cur.toolCalls.map((t) =>
              t.toolCallId === toolCallId
                ? { ...t, status: isError ? "error" : "success", resultText, isError, durationMs }
                : t,
            ),
          };
        });

        // Live refresh when Bot calls memory_*, timer_*, or project_session_dispatch tools!
        if (!isError && toolName.toLowerCase().startsWith("memory_")) {
          void memoryStore.refreshLive();
        }
        if (!isError && toolName.toLowerCase().startsWith("timer_")) {
          void this.refreshState();
        }
        if (!isError && toolName.toLowerCase() === "project_session_dispatch") {
          const details = result?.details as Record<string, unknown> | undefined;
          const targetProject = typeof details?.projectPath === "string" ? details.projectPath : null;
          void this.refreshDispatches(targetProject);
        }
        break;
      }

      case "agent_end":
      case "agent_settled": {
        if (this.liveTurn()) {
          void this.finalizeLiveTurn("ok");
        }
        break;
      }
    }
  }

  private async finalizeLiveTurn(status: "ok" | "aborted"): Promise<void> {
    const turn = this.liveTurn();
    if (!turn) {
      batch(() => {
        this.isStreaming.set(false);
        this.liveActivity.set(null);
      });
      return;
    }

    const durationMs = Math.max(0, Date.now() - turn.startedMs);
    const body = turn.text.trim();
    const fallbackNote =
      body ||
      (turn.toolCalls.length > 0
        ? `Executed ${turn.toolCalls.map((t) => t.toolName).join(", ")}.`
        : status === "aborted"
          ? "(Stopped)"
          : "");

    batch(() => {
      this.isStreaming.set(false);
      this.liveActivity.set(null);
      this.liveTurn.set(null);
    });

    if (fallbackNote) {
      try {
        const saved = await Bot.appendTimelineEntry({
          kind: "assistant",
          title: null,
          content: fallbackNote,
          status,
          timerId: null,
          timerName: null,
          projectPath: null,
          durationMs,
          executionMode: "main",
        });
        this.timeline.update((list) => [...list, saved]);
      } catch {
        // Non-fatal persistence error
      }
    }
    void this.refreshState();
  }
}

export const botStore = new BotStore();
