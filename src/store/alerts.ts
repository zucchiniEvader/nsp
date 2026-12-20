import {
  effect,
  Notifications,
  signal,
  untracked,
  type NotificationPermission,
} from "nsh";
import { Application, isAvailable as desktopAvailable } from "nsh/desktop";
import { Alerts, type AlertsConfigRecord } from "nsp-native";
import { bi } from "../i18n";
import { botStore } from "./bot";
import { sessionStore } from "./session";

export type PushChannelKind = "bark" | "ntfy" | "dingtalk" | "webhook";
export type AlertEventKind = "needs_input" | "task_done" | "bot_report" | "test";

export interface AlertDispatchPayload {
  id: string;
  kind: AlertEventKind;
  title: string;
  body: string;
  /** Bypass the `onlyWhenUnfocused` check (e.g. manual test button). */
  forceDesktop?: boolean;
  /** Request window/Dock attention bounce when unfocused. */
  urgent?: boolean;
}

const DEFAULT_CONFIG: AlertsConfigRecord = {
  keepRunningInTray: true,
  desktopAlertsEnabled: true,
  onlyWhenUnfocused: true,
  notifyNeedsInput: true,
  notifyTaskDone: true,
  notifyBotReports: true,
  minTaskDurationSec: 8,
  pushEnabled: false,
  pushKind: "bark",
  pushUrl: "",
  pushSecret: "",
};

/**
 * Pure SVG template mark for the macOS Menu Bar / System Tray.
 * Monochrome `#000000` so macOS treats it as an adaptive template image in light & dark menu bars.
 */
export const TRAY_ICON_SVG_URI = `data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 18 18"><path fill="#000000" d="M3.1 15.2L5.5 2.8h2.6l3.3 7.6 1.5-7.6h2.4l-2.4 12.4h-2.5L7.1 7.6l-1.5 7.6H3.1z"/></svg>`,
)}`;

function normalizePushUrl(kind: PushChannelKind, rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (kind === "bark") {
    // Allow shorthand Bark device key or host/key
    if (!trimmed.includes("/") && !trimmed.includes(".")) {
      return `https://api.day.app/${trimmed}`;
    }
    return `https://${trimmed}`;
  }
  if (kind === "ntfy") {
    if (!trimmed.includes("/") && !trimmed.includes(".")) {
      return `https://ntfy.sh/${trimmed}`;
    }
    return `https://${trimmed}`;
  }
  return `https://${trimmed}`;
}

function summarizeText(raw: string, maxLen = 140): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

class AlertsStore {
  readonly config = signal<AlertsConfigRecord>(DEFAULT_CONFIG);
  readonly permission = signal<NotificationPermission>("default");
  readonly launchAtLogin = signal<boolean>(false);
  readonly launchAtLoginSupported = signal<boolean>(false);
  readonly windowFocused = signal<boolean>(true);
  readonly windowHidden = signal<boolean>(false);
  readonly busy = signal<boolean>(false);
  readonly testing = signal<boolean>(false);
  readonly feedback = signal<{ tone: "success" | "danger" | "warning" | "info"; text: string } | null>(null);

  private initialized = false;
  private effectsInstalled = false;
  private feedbackTimer: ReturnType<typeof setTimeout> | null = null;
  private onAttentionRequest: ((urgent: boolean) => void) | null = null;

  // Deduplication / edge-detection trackers for reactive alerts
  private seenExtRequestIds = new Set<string>();
  private seenTimelineIds = new Set<string>();
  private timelineBaselineReady = false;
  private prevDispatchStatuses = new Map<string, string>();
  private dispatchesBaselineReady = false;
  private prevStreaming = false;
  private streamStartMs: number | null = null;
  private streamSessionLabel = "";

  setAttentionHandler(fn: ((urgent: boolean) => void) | null): void {
    this.onAttentionRequest = fn;
  }

  setWindowFocused(focused: boolean): void {
    this.windowFocused.set(focused);
  }

  setWindowHidden(hidden: boolean): void {
    this.windowHidden.set(hidden);
  }

  private flash(tone: "success" | "danger" | "warning" | "info", text: string, durationMs = 6000): void {
    if (this.feedbackTimer) clearTimeout(this.feedbackTimer);
    this.feedback.set({ tone, text });
    this.feedbackTimer = setTimeout(() => {
      this.feedback.set(null);
      this.feedbackTimer = null;
    }, durationMs);
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    try {
      const loaded = Alerts.loadConfig();
      this.config.set(loaded);
    } catch {
      // Keep default config
    }

    await this.refreshCapabilities();
  }

  async refreshCapabilities(): Promise<void> {
    try {
      const perm = await Notifications.permission();
      this.permission.set(perm);
    } catch {
      this.permission.set("unavailable");
    }

    if (desktopAvailable) {
      try {
        const enabled = await Application.launchAtLogin();
        this.launchAtLogin.set(enabled);
        this.launchAtLoginSupported.set(true);
      } catch {
        this.launchAtLoginSupported.set(false);
      }
    }
  }

  async requestNotificationPermission(): Promise<NotificationPermission> {
    try {
      const perm = await Notifications.requestPermission();
      this.permission.set(perm);
      if (perm === "granted") {
        this.flash("success", bi("Desktop notifications enabled.", "桌面系统通知已授权。"));
      } else if (perm === "denied") {
        this.flash(
          "danger",
          bi(
            "Notifications are blocked by OS Settings. Allow NSP in System Settings → Notifications.",
            "系统已拒绝通知权限，请在系统设置 → 通知中允许 NSP。",
          ),
        );
      }
      return perm;
    } catch {
      this.permission.set("unavailable");
      return "unavailable";
    }
  }

  async updateConfig(patch: Partial<AlertsConfigRecord>): Promise<boolean> {
    this.busy.set(true);
    try {
      const next = Alerts.saveConfig({ ...this.config(), ...patch });
      this.config.set(next);
      return true;
    } catch (err) {
      this.flash("danger", err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      this.busy.set(false);
    }
  }

  async toggleLaunchAtLogin(): Promise<void> {
    if (!desktopAvailable) return;
    const target = !this.launchAtLogin();
    this.busy.set(true);
    try {
      await Application.setLaunchAtLogin(target);
      this.launchAtLogin.set(target);
      this.flash(
        "success",
        target
          ? bi("NSP will launch at login.", "已开启开机自启动。")
          : bi("Launch at login disabled.", "已关闭开机自启动。"),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.flash(
        "info",
        bi(
          `Launch at login is available in packaged NSP builds (${msg}).`,
          `开机自启动仅在正式打包后的 NSP 应用中生效（${msg}）。`,
        ),
      );
    } finally {
      this.busy.set(false);
    }
  }

  /**
   * Registers reactive event watchers synchronously inside AppShell's reactive root.
   * Fires OS desktop notifications & external webhooks on high-signal milestones only.
   */
  installAlertEffects(): void {
    if (this.effectsInstalled) return;
    this.effectsInstalled = true;

    // 1. Pi paused on `ask_user_question` / `confirm` / `select` / `input`
    effect(() => {
      const queue = sessionStore.extensionUiQueue();
      const wsName = untracked(() => sessionStore.workspace()?.name || "NSP");
      const sessFile = untracked(() => sessionStore.activeSessionFile() || "");

      const activeIds = new Set(queue.map((q) => q.id));
      for (const id of [...this.seenExtRequestIds]) {
        if (!activeIds.has(id)) this.seenExtRequestIds.delete(id);
      }

      for (const req of queue) {
        if (this.seenExtRequestIds.has(req.id)) continue;
        this.seenExtRequestIds.add(req.id);
        const cfg = untracked(() => this.config());
        if (!cfg.notifyNeedsInput) continue;

        const body = summarizeText(`${wsName}: ${req.title}`);
        void this.dispatchAlert({
          id: `needs-input:${sessFile}:${req.id}`,
          kind: "needs_input",
          title: bi("Pi needs your input", "Pi 正在等待你的确认"),
          body,
          urgent: true,
        });
      }
    });

    // 2. Long-running Pi coding session completed (or ended with error)
    effect(() => {
      const streaming = sessionStore.isStreaming();
      if (streaming && !this.prevStreaming) {
        this.prevStreaming = true;
        this.streamStartMs = Date.now();
        this.streamSessionLabel = untracked(() => {
          const ws = sessionStore.workspace()?.name || "NSP";
          const name = sessionStore.sessionName()?.trim();
          return name ? `${ws} · ${name}` : ws;
        });
        return;
      }

      if (!streaming && this.prevStreaming) {
        this.prevStreaming = false;
        const started = this.streamStartMs;
        this.streamStartMs = null;
        if (!started) return;

        const cfg = untracked(() => this.config());
        if (!cfg.notifyTaskDone) return;

        const elapsedSec = (Date.now() - started) / 1000;
        const waitingInput = untracked(() => sessionStore.extensionUiQueue().length > 0);
        if (waitingInput) return;

        const lastItem = untracked(() => {
          const items = sessionStore.items();
          for (let i = items.length - 1; i >= 0; i--) {
            if (items[i].kind === "assistant") return items[i];
          }
          return null;
        });
        const errBanner = untracked(() => sessionStore.errorBanner());
        const hasError = Boolean(
          errBanner || (lastItem && lastItem.kind === "assistant" && lastItem.errorMessage),
        );

        if (!hasError && elapsedSec < cfg.minTaskDurationSec) return;

        const label = this.streamSessionLabel || untracked(() => sessionStore.workspace()?.name || "NSP");
        const sessFile = untracked(() => sessionStore.activeSessionFile() || "");
        const preview = hasError
          ? summarizeText(
              errBanner ||
                (lastItem && lastItem.kind === "assistant" ? lastItem.errorMessage || "" : ""),
            )
          : lastItem && lastItem.kind === "assistant" && lastItem.text.trim()
            ? summarizeText(lastItem.text)
            : bi(`Finished in ${Math.round(elapsedSec)}s`, `耗时 ${Math.round(elapsedSec)} 秒`);

        void this.dispatchAlert({
          id: `session:${sessFile || Date.now()}`,
          kind: "task_done",
          title: hasError
            ? bi(`Session error · ${label}`, `会话出错 · ${label}`)
            : bi(`Task completed · ${label}`, `任务已完成 · ${label}`),
          body: preview,
        });
      }
    });

    // 3. Always-On Bot scheduled reports & dream reports
    effect(() => {
      const entries = botStore.timeline();
      if (!this.timelineBaselineReady) {
        for (const e of entries) this.seenTimelineIds.add(e.id);
        if (entries.length > 0) this.timelineBaselineReady = true;
        return;
      }

      const cfg = untracked(() => this.config());
      for (const entry of entries) {
        if (this.seenTimelineIds.has(entry.id)) continue;
        this.seenTimelineIds.add(entry.id);
        if (!cfg.notifyBotReports) continue;
        if (entry.kind !== "scheduled_run" && entry.kind !== "dream_report") continue;

        const title = entry.title || entry.timerName || bi("Bot Report", "Bot 定时报告");
        void this.dispatchAlert({
          id: `bot:${entry.id}`,
          kind: "bot_report",
          title: `Bot · ${title}`,
          body: summarizeText(entry.content || bi("New scheduled report ready.", "收到新的定时任务报告。")),
        });
      }
    });

    // 4. Bot background project dispatches finishing or failing
    effect(() => {
      const dispatches = botStore.dispatches();
      if (!this.dispatchesBaselineReady) {
        for (const d of dispatches) this.prevDispatchStatuses.set(d.id, d.status);
        this.dispatchesBaselineReady = true;
        return;
      }

      const cfg = untracked(() => this.config());
      for (const d of dispatches) {
        const prev = this.prevDispatchStatuses.get(d.id);
        this.prevDispatchStatuses.set(d.id, d.status);
        if (!cfg.notifyBotReports) continue;
        if (prev === "running" && (d.status === "done" || d.status === "error")) {
          const ok = d.status === "done";
          const body = summarizeText(
            d.summary || d.error || d.title || d.prompt || d.projectName,
          );
          void this.dispatchAlert({
            id: `dispatch:${d.projectPath}::${d.sessionPath || d.id}`,
            kind: "bot_report",
            title: ok
              ? bi(`Background task done · ${d.projectName}`, `后台任务完成 · ${d.projectName}`)
              : bi(`Background task failed · ${d.projectName}`, `后台任务失败 · ${d.projectName}`),
            body,
          });
        }
      }
    });
  }

  /** Delivers an alert to Desktop OS Notifications and/or configured external push channel. */
  async dispatchAlert(payload: AlertDispatchPayload): Promise<{ desktop: boolean; push: string | null }> {
    const cfg = untracked(() => this.config());
    let desktopSent = false;
    let pushResult: string | null = null;

    const unfocused = !untracked(() => this.windowFocused()) || untracked(() => this.windowHidden());

    if (cfg.desktopAlertsEnabled && (payload.forceDesktop || !cfg.onlyWhenUnfocused || unfocused)) {
      try {
        let perm = untracked(() => this.permission());
        if (perm === "default") {
          perm = await Notifications.permission();
          this.permission.set(perm);
        }
        if (perm === "granted" || perm === "default") {
          desktopSent = await Notifications.show({
            id: payload.id,
            title: payload.title,
            body: payload.body,
          });
        }
      } catch {
        desktopSent = false;
      }
      // On unpackaged macOS dev runs (`nsh run`), `UNUserNotificationCenter` reports `unavailable`;
      // fall back cleanly to a native macOS banner so alerts still work live during development.
      if (!desktopSent && desktopAvailable && untracked(() => this.permission()) === "unavailable") {
        try {
          desktopSent = Alerts.sendOsFallbackNotification(payload.title, payload.body);
        } catch {
          desktopSent = false;
        }
      }
      if (unfocused && this.onAttentionRequest) {
        this.onAttentionRequest(Boolean(payload.urgent));
      }
    }

    if (cfg.pushEnabled && cfg.pushUrl.trim()) {
      pushResult = await this.sendExternalPush(
        cfg.pushKind as PushChannelKind,
        cfg.pushUrl,
        cfg.pushSecret,
        payload,
      );
    }

    return { desktop: desktopSent, push: pushResult };
  }

  async sendExternalPush(
    kind: PushChannelKind,
    rawUrl: string,
    secret: string,
    payload: AlertDispatchPayload,
  ): Promise<string | null> {
    const url = normalizePushUrl(kind, rawUrl);
    if (!url) return bi("Push URL is empty.", "推送地址不能为空。");

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      let targetUrl = url;
      const headers: Record<string, string> = {};
      let body: string;

      if (kind === "bark") {
        // Supports standard Bark POST JSON to https://api.day.app/<device_key> or /push
        headers["Content-Type"] = "application/json; charset=utf-8";
        if (secret) headers["Authorization"] = `Bearer ${secret}`;
        body = JSON.stringify({
          title: payload.title,
          body: payload.body,
          group: "NSP",
        });
      } else if (kind === "ntfy") {
        headers["Content-Type"] = "text/plain; charset=utf-8";
        headers["Title"] = payload.title.replace(/[\r\n]+/g, " ");
        headers["Tags"] = payload.kind === "needs_input" ? "warning" : "robot";
        if (secret) headers["Authorization"] = `Bearer ${secret}`;
        body = payload.body;
      } else if (kind === "dingtalk") {
        headers["Content-Type"] = "application/json; charset=utf-8";
        if (secret) {
          const ts = Date.now();
          const sign = Alerts.signDingtalk(secret, ts);
          const sep = targetUrl.includes("?") ? "&" : "?";
          targetUrl = `${targetUrl}${sep}timestamp=${ts}&sign=${sign}`;
        }
        body = JSON.stringify({
          msgtype: "markdown",
          markdown: {
            title: payload.title,
            text: `### ${payload.title}\n\n${payload.body}`,
          },
        });
      } else {
        headers["Content-Type"] = "application/json; charset=utf-8";
        if (secret) headers["Authorization"] = `Bearer ${secret}`;
        body = JSON.stringify({
          source: "nsp",
          event: payload.kind,
          id: payload.id,
          title: payload.title,
          body: payload.body,
          timestamp: Date.now(),
        });
      }

      const res = await fetch(targetUrl, {
        method: "POST",
        headers,
        body,
        signal: controller.signal,
      });

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        return `HTTP ${res.status}${text ? `: ${text.slice(0, 120)}` : ""}`;
      }
      if (kind === "dingtalk") {
        const json = (await res.json().catch(() => null)) as { errcode?: number; errmsg?: string } | null;
        if (json && typeof json.errcode === "number" && json.errcode !== 0) {
          return `DingTalk error ${json.errcode}: ${json.errmsg ?? "unknown"}`;
        }
      }
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    } finally {
      clearTimeout(timer);
    }
  }

  async sendTestAlert(): Promise<void> {
    this.testing.set(true);
    try {
      const cfg = this.config();
      const hasPush = Boolean(cfg.pushEnabled && cfg.pushUrl.trim());
      if (!cfg.desktopAlertsEnabled && !hasPush) {
        this.flash(
          "warning",
          cfg.pushEnabled && !cfg.pushUrl.trim()
            ? bi(
                "Desktop notifications are off and Push URL is empty. Enable desktop notifications or enter a push URL first.",
                "系统通知已关闭且外部推送地址为空，请先开启系统通知或填写推送地址。",
              )
            : bi(
                "Both desktop notifications and external push are turned off. Enable at least one first.",
                "桌面系统通知与外部推送当前均已关闭，请先至少开启其中一项。",
              ),
          7000,
        );
        return;
      }

      if (cfg.desktopAlertsEnabled && this.permission() === "default") {
        await this.requestNotificationPermission();
      }
      const res = await this.dispatchAlert({
        id: `test:${Date.now()}`,
        kind: "test",
        title: bi("NSP Test Alert", "NSP 测试提醒"),
        body: bi(
          "Desktop notifications and external push are wired up and ready.",
          "桌面系统通知与外部推送通道工作正常。",
        ),
        forceDesktop: true,
      });

      const perm = this.permission();
      if (res.push) {
        this.flash("danger", bi(`Push failed: ${res.push}`, `外部推送失败：${res.push}`), 7000);
      } else if (hasPush) {
        this.flash(
          "success",
          cfg.desktopAlertsEnabled && perm === "unavailable"
            ? bi(
                "External push sent! (Desktop dev fallback also ran via Script Editor.)",
                "外部推送已发送！（桌面开发态横幅也已通过「脚本编辑器」触发。）",
              )
            : cfg.desktopAlertsEnabled && res.desktop
              ? bi("Test notification & external push sent!", "测试通知与外部推送均已发送！")
              : bi("External test push sent!", "外部测试推送已发送！"),
          6000,
        );
      } else if (perm === "denied") {
        this.flash(
          "danger",
          bi(
            "Notifications are blocked by OS Settings. Allow NSP in System Settings → Notifications.",
            "系统已拦截 NSP 通知，请在「系统设置 → 通知」中开启允许。",
          ),
          7000,
        );
      } else if (perm === "unavailable" && res.desktop) {
        this.flash(
          "warning",
          bi(
            "Sent via macOS dev fallback (Script Editor). If no banner appeared, click OS Settings below to allow \"Script Editor\".",
            "已通过开发态通道（脚本编辑器）发送；若未弹出横幅，请点击下方「通知设置」允许「脚本编辑器」。",
          ),
          8000,
        );
      } else if (res.desktop) {
        this.flash("success", bi("Desktop test notification sent!", "桌面测试通知已发送！"), 5000);
      } else {
        this.flash(
          "danger",
          bi(
            "Desktop notification was not delivered. Check notification permission in System Settings.",
            "桌面通知未能发出，请检查系统通知权限设置。",
          ),
          7000,
        );
      }
    } finally {
      this.testing.set(false);
    }
  }

  dispose(): void {
    if (this.feedbackTimer) clearTimeout(this.feedbackTimer);
  }
}

export const alertsStore = new AlertsStore();
