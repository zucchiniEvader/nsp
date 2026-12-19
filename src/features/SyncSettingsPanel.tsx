import { Clipboard, computed, Image, signal, Text, View } from "nsh";
import { bi } from "../i18n";
import { syncStore } from "../store/sync";
import { qrMatrixToSvgUri } from "../sync/qr";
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

function formatShortToken(token: string): string {
  if (!token) return "—";
  if (token.length <= 12) return token;
  return `${token.slice(0, 6)}••••••${token.slice(-4)}`;
}

function formatConnectedAgo(ms: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return bi("Just now", "刚刚连接");
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return bi(`${diffMin}m ago`, `${diffMin} 分钟前`);
  const diffHr = Math.floor(diffMin / 60);
  return bi(`${diffHr}h ago`, `${diffHr} 小时前`);
}

export function SyncSettingsPanel() {
  const showToken = signal(false);
  const copiedKey = signal<string | null>(null);
  const initialCfg = syncStore.config();
  const portDraft = signal(String(initialCfg.port || 7420));
  const hostNameDraft = signal(initialCfg.hostName || "");
  const publicUrlDraft = signal(initialCfg.publicUrl || "");
  const bindModeDraft = signal(initialCfg.bindMode || "all");
  const dirty = signal(false);

  const qrUri = computed(() => qrMatrixToSvgUri(syncStore.qrMatrix()));
  const isRunning = () => syncStore.status().running;

  const copyText = (key: string, text: string) => {
    if (!text) return;
    void Clipboard.writeText(text);
    copiedKey.set(key);
    setTimeout(() => {
      if (copiedKey() === key) copiedKey.set(null);
    }, 1800);
  };

  const saveAdvanced = async () => {
    const parsedPort = Number.parseInt(portDraft().trim(), 10);
    if (!Number.isFinite(parsedPort) || parsedPort < 1024 || parsedPort > 65535) {
      syncStore.error.set(bi("Port must be between 1024 and 65535.", "端口必须在 1024 到 65535 之间。"));
      return;
    }
    const ok = await syncStore.updateConfig({
      port: parsedPort,
      hostName: hostNameDraft().trim(),
      publicUrl: publicUrlDraft().trim(),
      bindMode: bindModeDraft(),
    });
    if (ok) dirty.set(false);
  };

  return (
    <View class="gap-3 pb-1" testID="settings-sync-panel">
      {/* Feedback & error banners */}
      <If when={syncStore.error()}>
        {(err) => (
          <View
            testID="sync-error-banner"
            class="flex-row items-center justify-between gap-2 rounded-md border border-destructive bg-destructive-soft px-3 py-2"
          >
            <Text class="flex-1 text-xs text-destructive">{err()}</Text>
            <IconButton
              icon="x"
              size="xs"
              variant="ghost"
              accessibilityLabel={bi("Dismiss error", "关闭提示")}
              onPress={() => syncStore.error.set(null)}
            />
          </View>
        )}
      </If>

      <If when={syncStore.feedback()}>
        {(fb) => (
          <View
            testID="sync-feedback-banner"
            class="rounded-md border border-success bg-success-soft px-3 py-2"
          >
            <Text class="text-xs text-success">{fb()}</Text>
          </View>
        )}
      </If>

      {/* Primary toggle + live gateway status */}
      <View class="gap-2">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-muted-foreground" style={CAPTION_STYLE}>
            {bi("Mobile & remote sync", "移动端与远程同步")}
          </Text>
          <Button
            label={
              syncStore.loadingNetwork()
                ? bi("Detecting…", "检测中…")
                : bi("Refresh network", "刷新网络")
            }
            icon="refresh-cw"
            size="xs"
            variant="ghost"
            disabled={syncStore.loadingNetwork()}
            testID="sync-refresh-network-btn"
            onPress={() => void syncStore.refreshNetwork()}
          />
        </View>

        <View class="flex-row items-center justify-between gap-3 rounded-lg border border-border bg-surface-subtle p-3.5">
          <View class="min-w-0 flex-1 gap-1">
            <View class="flex-row items-center gap-2">
              <LiveDot tone={isRunning() ? "success" : "muted"} size={7} />
              <Text class="text-sm font-semibold text-foreground">
                {isRunning()
                  ? bi("Sync server running", "同步服务运行中")
                  : bi("Sync server off", "同步服务未开启")}
              </Text>
              <If when={isRunning()}>
                <Badge
                  label={
                    syncStore.clients().length === 0
                      ? bi("0 devices", "0 台设备")
                      : bi(
                          `${syncStore.clients().length} connected`,
                          `${syncStore.clients().length} 台已连接`,
                        )
                  }
                  tone={syncStore.clients().length > 0 ? "success" : "neutral"}
                />
              </If>
            </View>
            <Text class="text-xs text-muted-foreground">
              {isRunning()
                ? bi(
                    `Listening on ${syncStore.status().bindAddr}:${syncStore.status().port} · Real-time Bot & Sessions sync`,
                    `正在监听 ${syncStore.status().bindAddr}:${syncStore.status().port} · 实时同步 Bot 与会话`,
                  )
                : bi(
                    "Turn on to pair NSP on iOS & Android over Tailscale, LAN, or HTTPS.",
                    "开启后即可通过 Tailscale、局域网或 HTTPS 连接 iOS / Android 客户端实时同步。",
                  )}
            </Text>
          </View>

          <Button
            label={
              isRunning()
                ? bi("Turn Off", "停止服务")
                : bi("Enable Sync", "开启同步")
            }
            icon={isRunning() ? "square" : "smartphone"}
            size="sm"
            variant={isRunning() ? "outline" : "primary"}
            disabled={syncStore.busy()}
            testID="sync-toggle-btn"
            onPress={() => void syncStore.setEnabled(!isRunning())}
          />
        </View>
      </View>

      {/* Pairing QR code + quick copy + endpoints (when running) */}
      <If when={isRunning()}>
        <View class="gap-2">
          <Text class="text-muted-foreground" style={CAPTION_STYLE}>
            {bi("Pair mobile client", "配对移动端")}
          </Text>

          <View class="flex-row items-start gap-3.5 rounded-lg border border-border bg-surface-subtle p-3">
            {/* Scannable QR plate */}
            <If when={qrUri()}>
              {(uri) => (
                <View
                  testID="sync-qr-code"
                  class="items-center justify-center rounded-lg border border-border bg-white p-1.5"
                  style={{ width: 112, height: 112 }}
                >
                  <Image
                    src={uri()}
                    accessibilityLabel={bi("Mobile pairing QR code", "移动端配对二维码")}
                    style={{ width: 100, height: 100 }}
                  />
                </View>
              )}
            </If>

            {/* Pairing details & actions */}
            <View class="min-w-0 flex-1 gap-2.5">
              <View class="gap-1">
                <View class="flex-row items-center gap-1.5">
                  <Text class="text-xs font-semibold text-foreground">
                    {bi("Scan with iPhone / Android camera", "用手机相机扫码或复制配对链接")}
                  </Text>
                </View>
                <Text class="text-xs leading-4 text-muted-foreground">
                  {bi(
                    "Opens NSP Mobile via nsp:// with your Tailscale & LAN endpoints and token pre-filled.",
                    "自动通过 nsp:// 唤醒手机端并填入 Tailscale / 局域网地址与认证令牌。",
                  )}
                </Text>
              </View>

              <View class="flex-row flex-wrap items-center gap-1.5">
                <Button
                  label={
                    copiedKey() === "pair"
                      ? bi("Copied link", "已复制配对链接")
                      : bi("Copy pairing link", "复制配对链接")
                  }
                  icon={copiedKey() === "pair" ? "check" : "link"}
                  size="xs"
                  variant="primary"
                  testID="sync-copy-pair-link-btn"
                  onPress={() => copyText("pair", syncStore.pairingUrl())}
                />
                <Button
                  label={
                    copiedKey() === "token"
                      ? bi("Copied token", "已复制令牌")
                      : bi("Copy token", "复制令牌")
                  }
                  icon={copiedKey() === "token" ? "check" : "copy"}
                  size="xs"
                  variant="secondary"
                  testID="sync-copy-token-btn"
                  onPress={() => copyText("token", syncStore.config().token)}
                />
                <Button
                  label={bi("Rotate", "重置令牌")}
                  icon="rotate-cw"
                  size="xs"
                  variant="ghost"
                  disabled={syncStore.busy()}
                  testID="sync-rotate-token-btn"
                  onPress={() => void syncStore.rotateToken()}
                />
              </View>

              {/* Token preview row */}
              <View class="flex-row items-center justify-between gap-2 rounded-md border border-border bg-card px-2.5 py-1.5">
                <Text class="flex-1 truncate font-mono text-xs text-muted-foreground">
                  {showToken() ? syncStore.config().token : formatShortToken(syncStore.config().token)}
                </Text>
                <IconButton
                  icon={showToken() ? "eye-off" : "eye"}
                  size="xs"
                  variant="ghost"
                  accessibilityLabel={
                    showToken() ? bi("Hide token", "隐藏令牌") : bi("Reveal token", "显示令牌")
                  }
                  onPress={() => showToken.update((v) => !v)}
                />
              </View>
            </View>
          </View>
        </View>
      </If>

      {/* Discovered Tailscale & LAN endpoints */}
      <View class="gap-2">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-muted-foreground" style={CAPTION_STYLE}>
            {bi("Detected endpoints", "可用连接地址")}
          </Text>
          <Badge
            label={
              syncStore.network().tailscaleRunning
                ? bi("Tailscale online", "Tailscale 在线")
                : bi("Tailscale offline", "未检测到 Tailscale")
            }
            tone={syncStore.network().tailscaleRunning ? "success" : "neutral"}
          />
        </View>

        <View class="overflow-hidden rounded-lg border border-border bg-surface-subtle px-3">
          <Each of={syncStore.endpoints()} key={(ep) => ep.url}>
            {(ep) => (
              <View class="min-h-9 flex-row items-center justify-between gap-2 border-b border-border py-1.5 last:border-b-0">
                <View class="min-w-0 flex-1 flex-row items-center gap-2">
                  <Badge
                    label={ep().label}
                    tone={
                      ep().kind === "tailscale" || ep().kind === "https"
                        ? "info"
                        : "neutral"
                    }
                  />
                  <Text class="flex-1 truncate font-mono text-xs text-popover-foreground">
                    {ep().url}
                  </Text>
                </View>
                <IconButton
                  icon={copiedKey() === ep().url ? "check" : "copy"}
                  size="xs"
                  variant="ghost"
                  accessibilityLabel={bi("Copy address", "复制地址")}
                  onPress={() => copyText(ep().url, ep().url)}
                />
              </View>
            )}
          </Each>
        </View>
      </View>

      {/* Connected devices */}
      <If when={syncStore.clients().length > 0}>
        <View class="gap-2">
          <Text class="text-muted-foreground" style={CAPTION_STYLE}>
            {bi("Connected devices", "已连接设备")}
          </Text>
          <View class="overflow-hidden rounded-lg border border-border bg-surface-subtle px-3">
            <Each of={syncStore.clients()} key={(c) => c.id}>
              {(client) => (
                <View class="min-h-10 flex-row items-center justify-between gap-2 border-b border-border py-1.5 last:border-b-0">
                  <View class="min-w-0 flex-1 gap-0.5">
                    <View class="flex-row items-center gap-1.5">
                      <LiveDot tone="success" size={6} />
                      <Text class="truncate text-xs font-semibold text-foreground">
                        {client().deviceName}
                      </Text>
                      <Badge label={client().platform.toUpperCase()} tone="neutral" />
                    </View>
                    <Text class="truncate font-mono text-xs text-muted-foreground">
                      {`${client().remoteAddr} · ${formatConnectedAgo(client().connectedAtMs)}`}
                    </Text>
                  </View>
                  <Button
                    label={bi("Disconnect", "断开")}
                    size="xs"
                    variant="ghost"
                    onPress={() => syncStore.disconnectClient(client().id)}
                  />
                </View>
              )}
            </Each>
          </View>
        </View>
      </If>

      {/* Network binding & reverse proxy / Tailscale Serve settings */}
      <View class="gap-2">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-muted-foreground" style={CAPTION_STYLE}>
            {bi("Network settings", "网络与远程配置")}
          </Text>
          <If when={dirty()}>
            <Button
              label={syncStore.busy() ? bi("Applying…", "应用中…") : bi("Save & apply", "保存并生效")}
              icon="save"
              size="xs"
              variant="primary"
              disabled={syncStore.busy()}
              testID="sync-save-config-btn"
              onPress={() => void saveAdvanced()}
            />
          </If>
        </View>

        <View class="gap-3 rounded-lg border border-border bg-surface-subtle p-3.5">
          <View class="gap-1.5">
            <Text class="text-xs font-semibold text-foreground">
              {bi("Listen interface", "监听网卡范围")}
            </Text>
            <SegmentedGroup class="w-full">
              <SegmentedItem
                label={bi("All (Tailscale + LAN)", "全部（Tailscale + 局域网）")}
                selected={bindModeDraft() === "all"}
                onSelect={() => {
                  bindModeDraft.set("all");
                  dirty.set(true);
                }}
              />
              <SegmentedItem
                label={bi("Tailscale only", "仅 Tailscale")}
                selected={bindModeDraft() === "tailscale"}
                onSelect={() => {
                  bindModeDraft.set("tailscale");
                  dirty.set(true);
                }}
              />
              <SegmentedItem
                label={bi("Localhost", "仅本机")}
                selected={bindModeDraft() === "localhost"}
                onSelect={() => {
                  bindModeDraft.set("localhost");
                  dirty.set(true);
                }}
              />
            </SegmentedGroup>
          </View>

          <View class="flex-row items-start gap-3">
            <View class="w-32">
              <Field
                label={bi("Port", "端口")}
                value={portDraft()}
                onChange={(v) => {
                  portDraft.set(v);
                  dirty.set(true);
                }}
                placeholder="7420"
                mono
                onSubmit={() => void saveAdvanced()}
                testID="sync-port-input"
              />
            </View>
            <View class="flex-1">
              <Field
                label={bi("Host name", "主机显示名称")}
                value={hostNameDraft()}
                onChange={(v) => {
                  hostNameDraft.set(v);
                  dirty.set(true);
                }}
                placeholder="My MacBook"
                onSubmit={() => void saveAdvanced()}
                testID="sync-hostname-input"
              />
            </View>
          </View>

          <Field
            label={bi("Remote / HTTPS URL (optional)", "远程 / HTTPS 域名（可选）")}
            value={publicUrlDraft()}
            onChange={(v) => {
              publicUrlDraft.set(v);
              dirty.set(true);
            }}
            placeholder="https://mac.tail1234.ts.net"
            mono
            help={bi(
              "Optional Tailscale Serve or reverse proxy URL; prioritized in the pairing QR code.",
              "如配置了 Tailscale Serve 或反向代理 HTTPS 域名，填写后将优先生成在配对二维码中。",
            )}
            onSubmit={() => void saveAdvanced()}
            testID="sync-public-url-input"
          />
        </View>
      </View>
    </View>
  );
}
