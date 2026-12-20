import { openUrl, platform, signal, Text, View } from "nsh";
import { bi } from "../i18n";
import { alertsStore, type PushChannelKind } from "../store/alerts";
import {
  Badge,
  Button,
  CAPTION_STYLE,
  Field,
  IconButton,
  LiveDot,
  SegmentedGroup,
  SegmentedItem,
} from "../ui";

function pushPlaceholder(kind: PushChannelKind): { url: string; urlHelp: string; secretLabel: string; secretPlaceholder: string } {
  switch (kind) {
    case "bark":
      return {
        url: "https://api.day.app/YOUR_DEVICE_KEY",
        urlHelp: bi(
          "Paste your Bark app push URL or device key for instant iOS lock-screen push.",
          "填入 Bark App 的推送链接或设备 Key，即可在 iPhone 锁屏即时收到提醒。",
        ),
        secretLabel: bi("Bearer Token (optional)", "认证 Token（可选）"),
        secretPlaceholder: bi("Leave blank for standard Bark", "标准 Bark 留空即可"),
      };
    case "ntfy":
      return {
        url: "https://ntfy.sh/my-nsp-alerts",
        urlHelp: bi(
          "Use any ntfy.sh topic or your self-hosted ntfy server URL (works on iOS & Android).",
          "填入 ntfy.sh 主题或自建 ntfy 服务地址（支持 iOS 与 Android）。",
        ),
        secretLabel: bi("Access Token (optional)", "访问令牌（可选）"),
        secretPlaceholder: "tk_…",
      };
    case "dingtalk":
      return {
        url: "https://oapi.dingtalk.com/robot/send?access_token=…",
        urlHelp: bi(
          "DingTalk custom group robot Webhook URL. Add the SEC… secret below if HMAC signing is enabled.",
          "填入钉钉群自定义机器人 Webhook；若开启「加签」安全设置，请在下方填写 SEC… 密钥。",
        ),
        secretLabel: bi("Signing Secret (SEC…, optional)", "加签密钥（SEC…，可选）"),
        secretPlaceholder: "SEC…",
      };
    default:
      return {
        url: "https://example.com/hooks/nsp",
        urlHelp: bi(
          "Receives POST JSON { source, event, title, body, timestamp }.",
          "以 POST JSON 发送 { source, event, title, body, timestamp }。",
        ),
        secretLabel: bi("Authorization Bearer Token (optional)", "Bearer 认证令牌（可选）"),
        secretPlaceholder: bi("Optional Bearer secret", "可选 Bearer Token"),
      };
  }
}

export function AlertsSettingsPanel() {
  const isMac = platform.os === "macos";
  const initial = alertsStore.config();
  const pushKindDraft = signal<PushChannelKind>((initial.pushKind as PushChannelKind) || "bark");
  const pushUrlDraft = signal(initial.pushUrl || "");
  const pushSecretDraft = signal(initial.pushSecret || "");
  const minDurDraft = signal(String(initial.minTaskDurationSec ?? 8));
  const dirty = signal(false);

  const cfg = () => alertsStore.config();
  const hints = () => pushPlaceholder(pushKindDraft());

  const savePushAndTiming = async () => {
    const parsedSec = Number.parseInt(minDurDraft().trim(), 10);
    const minTaskDurationSec = Number.isFinite(parsedSec) && parsedSec >= 0 ? Math.min(3600, parsedSec) : 8;
    const ok = await alertsStore.updateConfig({
      pushKind: pushKindDraft(),
      pushUrl: pushUrlDraft().trim(),
      pushSecret: pushSecretDraft().trim(),
      minTaskDurationSec,
    });
    if (ok) {
      minDurDraft.set(String(minTaskDurationSec));
      dirty.set(false);
    }
  };

  const openMacNotificationSettings = () => {
    void openUrl("x-apple.systempreferences:com.apple.Notifications-Settings.extension");
  };

  const handleSendTest = async () => {
    if (dirty()) {
      await savePushAndTiming();
    }
    await alertsStore.sendTestAlert();
  };

  const permBadge = () => {
    const p = alertsStore.permission();
    if (p === "granted") return { label: bi("Granted", "已授权"), tone: "success" as const };
    if (p === "denied") return { label: bi("Blocked by OS", "系统已拒绝"), tone: "danger" as const };
    if (p === "unavailable") {
      return isMac
        ? { label: bi("Dev mode", "开发态"), tone: "warning" as const }
        : { label: bi("Unavailable", "不可用"), tone: "neutral" as const };
    }
    return { label: bi("Not asked", "未授权"), tone: "warning" as const };
  };

  return (
    <View class="gap-3.5 pb-1" testID="settings-alerts-panel">
      {/* 1. Background & Menu Bar Resident Mode */}
      <View class="gap-2">
        <Text class="text-muted-foreground" style={CAPTION_STYLE}>
          {isMac ? bi("Menu bar & background", "菜单栏常驻与后台运行") : bi("System tray & background", "系统托盘与后台运行")}
        </Text>
        <View class="overflow-hidden rounded-lg border border-border bg-surface-subtle px-3.5">
          <View class="flex-row items-center justify-between gap-3 border-b border-border py-2.5">
            <View class="min-w-0 flex-1 gap-0.5">
              <View class="flex-row items-center gap-1.5">
                <LiveDot tone={cfg().keepRunningInTray ? "success" : "muted"} size={6} />
                <Text class="text-xs font-semibold text-foreground">
                  {isMac
                    ? bi("Keep running in menu bar on close", "关闭窗口时常驻菜单栏")
                    : bi("Keep running in system tray on close", "关闭窗口时最小化到托盘")}
                </Text>
              </View>
              <Text class="text-xs text-muted-foreground">
                {bi(
                  "Closing the main window hides NSP instead of quitting so Mobile Sync and Always-On Bot timers stay online.",
                  "关闭主窗口时隐藏到顶部菜单栏而不退出，保持移动端同步服务和常驻 Bot 定时任务持续在线。",
                )}
              </Text>
            </View>
            <Button
              label={cfg().keepRunningInTray ? bi("Enabled", "已开启") : bi("Off", "已关闭")}
              size="xs"
              variant={cfg().keepRunningInTray ? "secondary" : "outline"}
              disabled={alertsStore.busy()}
              testID="alerts-tray-toggle-btn"
              onPress={() =>
                void alertsStore.updateConfig({ keepRunningInTray: !cfg().keepRunningInTray })
              }
            />
          </View>

          <View class="flex-row items-center justify-between gap-3 py-2.5">
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="text-xs font-semibold text-foreground">
                {bi("Launch at login", "开机自动启动")}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {bi(
                  "Automatically start NSP in the background when you sign in to your computer.",
                  "登录系统时自动启动 NSP（需打包为独立桌面应用后生效）。",
                )}
              </Text>
            </View>
            <Button
              label={alertsStore.launchAtLogin() ? bi("On", "已开启") : bi("Off", "未开启")}
              size="xs"
              variant={alertsStore.launchAtLogin() ? "secondary" : "outline"}
              disabled={alertsStore.busy()}
              testID="alerts-launch-login-btn"
              onPress={() => void alertsStore.toggleLaunchAtLogin()}
            />
          </View>
        </View>
      </View>

      {/* 2. Native Desktop Notifications & Event Triggers */}
      <View class="gap-2">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-muted-foreground" style={CAPTION_STYLE}>
            {bi("Desktop notifications & triggers", "桌面系统通知与触发条件")}
          </Text>
          <View class="flex-row items-center gap-1.5">
            <Badge label={permBadge().label} tone={permBadge().tone} />
            <If when={alertsStore.permission() === "default"}>
              <Button
                label={bi("Allow", "请求授权")}
                size="xs"
                variant="secondary"
                onPress={() => void alertsStore.requestNotificationPermission()}
              />
            </If>
            <Button
              label={alertsStore.testing() ? bi("Sending…", "发送中…") : bi("Send test", "发送测试")}
              icon="bell"
              size="xs"
              variant="secondary"
              disabled={alertsStore.testing()}
              testID="alerts-send-test-btn"
              onPress={() => void handleSendTest()}
            />
          </View>
        </View>

        {/* Inline feedback banner placed directly beneath Send test so it is never scrolled out of view */}
        <If when={alertsStore.feedback()}>
          {(fb) => (
            <View
              testID="alerts-feedback-banner"
              class={`flex-row items-center justify-between gap-2 rounded-md border px-3 py-2 ${
                fb().tone === "danger"
                  ? "border-destructive bg-destructive-soft"
                  : fb().tone === "warning"
                    ? "border-warning bg-warning-soft"
                    : fb().tone === "success"
                      ? "border-success bg-success-soft"
                      : "border-border bg-surface-subtle"
              }`}
            >
              <Text
                class={`flex-1 text-xs ${
                  fb().tone === "danger"
                    ? "text-destructive"
                    : fb().tone === "warning"
                      ? "text-warning"
                      : fb().tone === "success"
                        ? "text-success"
                        : "text-foreground"
                }`}
              >
                {fb().text}
              </Text>
              <IconButton
                icon="x"
                size="xs"
                variant="ghost"
                accessibilityLabel={bi("Dismiss notice", "关闭提示")}
                onPress={() => alertsStore.feedback.set(null)}
              />
            </View>
          )}
        </If>

        {/* Clear macOS permission guidance when running unpackaged `nsh run` or when OS denied notifications */}
        <If
          when={
            isMac &&
            (alertsStore.permission() === "unavailable" || alertsStore.permission() === "denied")
          }
        >
          <View class="flex-row items-center justify-between gap-3 rounded-lg border border-border bg-surface-subtle px-3 py-2">
            <Text class="min-w-0 flex-1 text-xs text-muted-foreground">
              {alertsStore.permission() === "denied"
                ? bi(
                    "macOS blocked notifications for NSP. Enable NSP in System Settings → Notifications.",
                    "macOS 已禁止 NSP 发送通知，请在「系统设置 → 通知」中开启允许。",
                  )
                : bi(
                    "Running via nsh run (not a .app bundle), so macOS cannot prompt for NSP notification permission. Allow \"Script Editor\" in OS Settings for dev banners, or run packaged NSP.app.",
                    "当前通过 nsh run 运行（非 .app 应用包），macOS 无法弹出 NSP 通知权限请求。如需显示开发态横幅，请在通知设置中允许「脚本编辑器」，或打包为 NSP.app 运行。",
                  )}
            </Text>
            <Button
              label={bi("OS Settings", "通知设置")}
              icon="external-link"
              size="xs"
              variant="outline"
              onPress={openMacNotificationSettings}
            />
          </View>
        </If>

        <View class="overflow-hidden rounded-lg border border-border bg-surface-subtle px-3.5">
          <View class="flex-row items-center justify-between gap-3 border-b border-border py-2">
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="text-xs font-semibold text-foreground">
                {bi("Native OS notifications", "启用系统原生通知")}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {bi("Click a notification to jump straight to that session or Bot.", "点击通知可直接唤醒窗口并跳到对应会话或 Bot。")}
              </Text>
            </View>
            <Button
              label={cfg().desktopAlertsEnabled ? bi("On", "已开启") : bi("Off", "已关闭")}
              size="xs"
              variant={cfg().desktopAlertsEnabled ? "secondary" : "outline"}
              testID="alerts-desktop-toggle-btn"
              onPress={() =>
                void alertsStore.updateConfig({ desktopAlertsEnabled: !cfg().desktopAlertsEnabled })
              }
            />
          </View>

          <View class="flex-row items-center justify-between gap-3 border-b border-border py-2">
            <Text class="flex-1 text-xs text-foreground">
              {bi("Only notify when NSP window is unfocused or hidden", "仅在 NSP 窗口未聚焦或隐藏时弹出桌面通知")}
            </Text>
            <Button
              label={cfg().onlyWhenUnfocused ? bi("Yes", "是") : bi("Always", "始终")}
              size="xs"
              variant={cfg().onlyWhenUnfocused ? "secondary" : "outline"}
              onPress={() =>
                void alertsStore.updateConfig({ onlyWhenUnfocused: !cfg().onlyWhenUnfocused })
              }
            />
          </View>

          <View class="flex-row items-center justify-between gap-3 border-b border-border py-2">
            <Text class="flex-1 text-xs text-foreground">
              {bi("Pi needs input (ask_user_question / confirmations)", "Pi 等待确认（ask_user_question / 审批）")}
            </Text>
            <Button
              label={cfg().notifyNeedsInput ? bi("On", "开启") : bi("Off", "关闭")}
              size="xs"
              variant={cfg().notifyNeedsInput ? "secondary" : "outline"}
              testID="alerts-trigger-input-btn"
              onPress={() =>
                void alertsStore.updateConfig({ notifyNeedsInput: !cfg().notifyNeedsInput })
              }
            />
          </View>

          <View class="flex-row items-center justify-between gap-3 border-b border-border py-2">
            <View class="min-w-0 flex-1 flex-row items-center gap-2">
              <Text class="text-xs text-foreground">
                {bi("Long-running session completed", "长任务运行结束")}
              </Text>
              <Text class="font-mono text-xs text-subtle-foreground">
                {`≥ ${cfg().minTaskDurationSec}s`}
              </Text>
            </View>
            <Button
              label={cfg().notifyTaskDone ? bi("On", "开启") : bi("Off", "关闭")}
              size="xs"
              variant={cfg().notifyTaskDone ? "secondary" : "outline"}
              testID="alerts-trigger-done-btn"
              onPress={() =>
                void alertsStore.updateConfig({ notifyTaskDone: !cfg().notifyTaskDone })
              }
            />
          </View>

          <View class="flex-row items-center justify-between gap-3 py-2">
            <Text class="flex-1 text-xs text-foreground">
              {bi("Always-On Bot scheduled reports & background dispatches", "常驻 Bot 定时报告与后台派单完成")}
            </Text>
            <Button
              label={cfg().notifyBotReports ? bi("On", "开启") : bi("Off", "关闭")}
              size="xs"
              variant={cfg().notifyBotReports ? "secondary" : "outline"}
              testID="alerts-trigger-bot-btn"
              onPress={() =>
                void alertsStore.updateConfig({ notifyBotReports: !cfg().notifyBotReports })
              }
            />
          </View>
        </View>
      </View>

      {/* 3. External Push Channel (Bark / ntfy / DingTalk / Webhook) */}
      <View class="gap-2">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-muted-foreground" style={CAPTION_STYLE}>
            {bi("Remote push channel (lock-screen alerts)", "远程强提醒推送（锁屏 / 离桌推送）")}
          </Text>
          <View class="flex-row items-center gap-1.5">
            <If when={dirty()}>
              <Button
                label={bi("Save", "保存")}
                icon="save"
                size="xs"
                variant="primary"
                disabled={alertsStore.busy()}
                testID="alerts-save-push-btn"
                onPress={() => void savePushAndTiming()}
              />
            </If>
            <Button
              label={cfg().pushEnabled ? bi("Enabled", "已启用") : bi("Off", "未启用")}
              size="xs"
              variant={cfg().pushEnabled ? "primary" : "outline"}
              testID="alerts-push-toggle-btn"
              onPress={() => {
                if (dirty()) {
                  void savePushAndTiming().then(() =>
                    alertsStore.updateConfig({ pushEnabled: !cfg().pushEnabled }),
                  );
                } else {
                  void alertsStore.updateConfig({ pushEnabled: !cfg().pushEnabled });
                }
              }}
            />
          </View>
        </View>

        <View class="gap-3 rounded-lg border border-border bg-surface-subtle p-3.5">
          <SegmentedGroup class="w-full">
            <SegmentedItem
              label="Bark"
              selected={pushKindDraft() === "bark"}
              testID="alerts-push-kind-bark"
              onSelect={() => {
                pushKindDraft.set("bark");
                dirty.set(true);
              }}
            />
            <SegmentedItem
              label="ntfy"
              selected={pushKindDraft() === "ntfy"}
              testID="alerts-push-kind-ntfy"
              onSelect={() => {
                pushKindDraft.set("ntfy");
                dirty.set(true);
              }}
            />
            <SegmentedItem
              label={bi("DingTalk", "钉钉")}
              selected={pushKindDraft() === "dingtalk"}
              testID="alerts-push-kind-dingtalk"
              onSelect={() => {
                pushKindDraft.set("dingtalk");
                dirty.set(true);
              }}
            />
            <SegmentedItem
              label="Webhook"
              selected={pushKindDraft() === "webhook"}
              testID="alerts-push-kind-webhook"
              onSelect={() => {
                pushKindDraft.set("webhook");
                dirty.set(true);
              }}
            />
          </SegmentedGroup>

          <Field
            label={bi("Endpoint URL", "推送地址")}
            value={pushUrlDraft()}
            onChange={(v) => {
              pushUrlDraft.set(v);
              dirty.set(true);
            }}
            placeholder={hints().url}
            help={hints().urlHelp}
            mono
            onSubmit={() => void savePushAndTiming()}
            testID="alerts-push-url-input"
          />

          <View class="flex-row items-end gap-3">
            <View class="flex-1">
              <Field
                label={hints().secretLabel}
                value={pushSecretDraft()}
                onChange={(v) => {
                  pushSecretDraft.set(v);
                  dirty.set(true);
                }}
                placeholder={hints().secretPlaceholder}
                mono
                masked
                onSubmit={() => void savePushAndTiming()}
                testID="alerts-push-secret-input"
              />
            </View>
            <View class="w-28">
              <Field
                label={bi("Min task (s)", "最小耗时(秒)")}
                value={minDurDraft()}
                onChange={(v) => {
                  minDurDraft.set(v);
                  dirty.set(true);
                }}
                placeholder="8"
                mono
                onSubmit={() => void savePushAndTiming()}
                testID="alerts-min-dur-input"
              />
            </View>
          </View>
        </View>
      </View>
    </View>
  );
}
