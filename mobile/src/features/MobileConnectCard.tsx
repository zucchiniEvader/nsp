import { Clipboard, Image, safeArea, Scroll, signal, Text, View } from "nsh";
import { Input, Sheet } from "nsh/base";
import { Haptics, isAvailable as mobileAvailable } from "nsh/mobile";
import nspMarkIcon from "../../assets/icons/nsp-mark.png";
import { classifyEndpointKind, parsePairingInput, type SavedHostProfile } from "../../../src/sync/protocol";
import { Badge, Button, CAPTION_STYLE, Icon, IconButton, LiveDot } from "../../../src/ui";
import { bi } from "../i18n";
import { mobileSync, type ConnectionTestResult } from "../store/mobileSync";

function hapticLight(): void {
  if (mobileAvailable) {
    try {
      Haptics.impact("light");
    } catch {
      // Ignore on unsupported hosts
    }
  }
}

function hapticSuccess(): void {
  if (mobileAvailable) {
    try {
      Haptics.notification("success");
    } catch {
      // Ignore
    }
  }
}

export function endpointKindLabel(url: string): string {
  switch (classifyEndpointKind(url)) {
    case "tailscale":
      return "Tailscale";
    case "https":
      return "HTTPS";
    case "lan":
      return bi("LAN", "局域网");
    case "local":
      return bi("Local", "本机");
    default:
      return bi("Remote", "远程");
  }
}

/**
 * Compact header status pill showing current host + live connection indicator.
 * Tapping opens host pairing/settings or retries connection.
 */
export function ConnectionPill(props: { onPress: () => void }) {
  const state = () => mobileSync.connectionState();
  const host = () => mobileSync.activeHost();
  const ep = () => mobileSync.activeEndpoint() || host()?.url || "";

  const dotTone = () => {
    const s = state();
    if (s === "connected") return "success" as const;
    if (s === "connecting" || s === "reconnecting") return "warning" as const;
    if (s === "error") return "danger" as const;
    return "muted" as const;
  };

  const label = () => {
    const s = state();
    const h = host();
    if (!h) return bi("Not paired", "未配对");
    if (s === "connected") {
      const kind = endpointKindLabel(ep());
      return `${mobileSync.hostInfo()?.name || h.name} · ${kind}`;
    }
    if (s === "connecting") return bi("Connecting…", "连接中…");
    if (s === "reconnecting") return bi("Reconnecting…", "重连中…");
    return bi("Offline", "已断开");
  };

  return (
    <View
      testID="mobile-connection-pill"
      role="button"
      onPress={() => {
        hapticLight();
        props.onPress();
      }}
      class="h-8 max-w-48 shrink flex-row items-center gap-1.5 overflow-hidden rounded-full border border-border bg-card px-2.5 active:bg-accent"
    >
      <LiveDot tone={dotTone()} size={6} />
      <Text
        class="min-w-0 shrink truncate text-xs font-medium text-foreground"
        style={{ numberOfLines: 1 }}
      >
        {label()}
      </Text>
    </View>
  );
}

/** Full-screen Warm Craft empty/onboarding card when no Desktop host is connected yet. */
export function MobileDisconnectedState(props: {
  title?: string;
  subtitle?: string;
  onOpenPairSheet: () => void;
}) {
  const state = () => mobileSync.connectionState();
  const host = () => mobileSync.activeHost();
  const err = () => mobileSync.connectionError();

  return (
    <View class="flex-1 items-center justify-center px-6 py-8" testID="mobile-disconnected-state">
      <View class="w-full max-w-sm items-center gap-5 rounded-xl border border-border bg-card p-6">
        <Image src={nspMarkIcon} class="size-14" />

        <View class="items-center gap-1.5">
          <Text class="text-center text-base font-semibold text-foreground">
            {host()
              ? state() === "connecting" || state() === "reconnecting"
                ? bi(`Connecting to ${host()!.name}…`, `正在连接 ${host()!.name}…`)
                : bi(`Unable to reach ${host()!.name}`, `无法连接到 ${host()!.name}`)
              : props.title || bi("Connect to your NSP Desktop", "连接你的 NSP 桌面端")}
          </Text>
          <Text class="text-center text-xs leading-5 text-muted-foreground">
            {props.subtitle ||
              bi(
                "Sync Bot, Projects, and active Pi sessions in real time over Tailscale, LAN, or HTTPS.",
                "通过 Tailscale、局域网或 HTTPS 与桌面端实时双向同步 Bot、项目与会话。",
              )}
          </Text>
        </View>

        <If when={err()}>
          {(msg) => (
            <View class="w-full rounded-lg border border-destructive bg-destructive-soft px-3 py-2">
              <Text class="text-xs leading-4 text-destructive">{msg()}</Text>
            </View>
          )}
        </If>

        <View class="w-full gap-2">
          <If when={host() !== null}>
            <Button
              label={
                state() === "connecting" || state() === "reconnecting"
                  ? bi("Connecting…", "正在连接…")
                  : bi("Reconnect Now", "立即重连")
              }
              icon="refresh-cw"
              size="md"
              variant="primary"
              class="w-full"
              disabled={state() === "connecting"}
              testID="mobile-reconnect-btn"
              onPress={() => {
                hapticLight();
                void mobileSync.connectActiveHost();
              }}
            />
          </If>

          <Button
            label={
              host()
                ? bi("Pair Another Desktop", "配对其他桌面端")
                : bi("Pair Desktop Host", "配对桌面宿主机")
            }
            icon="link"
            size="md"
            variant={host() ? "secondary" : "primary"}
            class="w-full"
            testID="mobile-open-pair-btn"
            onPress={() => {
              hapticLight();
              props.onOpenPairSheet();
            }}
          />
        </View>

        <View class="w-full gap-1 rounded-lg bg-surface-subtle p-3">
          <Text class="text-xs font-semibold text-foreground">
            {bi("Quick setup on Desktop", "桌面端快速开启")}
          </Text>
          <Text class="text-xs leading-4 text-muted-foreground">
            {bi(
              "1. Open NSP Desktop → Settings → Mobile.\n2. Enable Sync and scan the QR code or copy the pairing link.",
              "1. 在桌面端 NSP 打开「设置 → 移动端」。\n2. 开启同步后，用手机扫码或复制配对链接即可接入。",
            )}
          </Text>
        </View>
      </View>
    </View>
  );
}

/** Bottom Sheet for adding or editing a Desktop host (via nsp:// pairing link or manual Tailscale/HTTPS URL). */
export function HostPairSheet(props: {
  open: boolean;
  editingHost?: SavedHostProfile | null;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Sheet
      open={props.open}
      onOpenChange={({ open }) => props.onOpenChange(open)}
      side="bottom"
      closeOnSwipe
      grabber
      grabberClass="my-2 h-1 w-10 self-center rounded-full bg-border-strong"
      detents={["large"]}
      popupClass="rounded-t-2xl border-t border-border bg-popover"
      backdropClass="bg-scrim"
      testID="mobile-pair-sheet"
    >
      <If when={props.open}>
        <HostPairSheetBody
          editingHost={props.editingHost}
          onClose={() => props.onOpenChange(false)}
        />
      </If>
    </Sheet>
  );
}

function HostPairSheetBody(props: {
  editingHost?: SavedHostProfile | null;
  onClose: () => void;
}) {
  const initialHost = props.editingHost;
  const pairLinkDraft = signal("");
  const nameDraft = signal(initialHost?.name ?? "");
  const urlDraft = signal(initialHost?.url ?? "");
  const fallbackDraft = signal(initialHost?.fallbackUrls?.join(", ") ?? "");
  const tokenDraft = signal(initialHost?.token ?? "");
  const showToken = signal(false);
  const testing = signal(false);
  const saving = signal(false);
  const testResult = signal<ConnectionTestResult | null>(null);
  const formError = signal<string | null>(null);

  const applyParsedLink = (raw: string) => {
    const parsed = parsePairingInput(raw);
    if (!parsed) {
      formError.set(
        bi(
          "Could not recognize link. Paste nsp://connect?… or a Tailscale/HTTPS URL.",
          "无法识别该链接，请粘贴 nsp://connect?… 或 Tailscale / HTTPS 地址。",
        ),
      );
      return;
    }
    formError.set(null);
    testResult.set(null);
    urlDraft.set(parsed.url);
    if (parsed.token) tokenDraft.set(parsed.token);
    if (parsed.name) nameDraft.set(parsed.name);
    if (parsed.fallbackUrls && parsed.fallbackUrls.length > 0) {
      fallbackDraft.set(parsed.fallbackUrls.join(", "));
    }
    hapticSuccess();
  };

  const pasteFromClipboard = async () => {
    try {
      const text = await Clipboard.readText();
      if (!text.trim()) {
        formError.set(bi("Clipboard is empty.", "剪贴板为空。"));
        return;
      }
      pairLinkDraft.set(text.trim());
      applyParsedLink(text.trim());
    } catch {
      formError.set(bi("Could not read clipboard.", "无法读取剪贴板，请手动粘贴。"));
    }
  };

  const parseFallbacks = (): string[] =>
    fallbackDraft()
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

  const runTest = async () => {
    formError.set(null);
    testing.set(true);
    try {
      const res = await mobileSync.testConnection(urlDraft(), tokenDraft(), parseFallbacks());
      testResult.set(res);
      if (res.ok && res.hostName && !nameDraft().trim()) {
        nameDraft.set(res.hostName);
      }
      if (res.ok) hapticSuccess();
    } finally {
      testing.set(false);
    }
  };

  const submit = async () => {
    const rawUrl = urlDraft().trim();
    const rawToken = tokenDraft().trim();
    if (!rawUrl) {
      formError.set(bi("Host URL or Tailscale IP is required.", "请填写宿主机地址或 Tailscale IP。"));
      return;
    }
    if (!rawToken) {
      formError.set(bi("Pairing token is required.", "请填写配对令牌（Token）。"));
      return;
    }
    saving.set(true);
    formError.set(null);
    try {
      await mobileSync.saveAndConnectHost({
        id: props.editingHost?.id ?? null,
        name: nameDraft().trim() || undefined,
        url: rawUrl,
        fallbackUrls: parseFallbacks(),
        token: rawToken,
      });
      hapticSuccess();
      props.onClose();
    } catch (err) {
      formError.set(err instanceof Error ? err.message : String(err));
    } finally {
      saving.set(false);
    }
  };

  return (
      <View
        class="flex-1"
        style={{ paddingBottom: Math.max(16, safeArea().bottom + 8) }}
      >
        {/* Header */}
        <View class="flex-row items-center justify-between border-b border-border px-4 pb-3 pt-1">
          <View class="gap-0.5">
            <Text class="text-base font-semibold text-foreground">
              {props.editingHost
                ? bi("Edit Desktop Host", "编辑桌面宿主机")
                : bi("Pair Desktop Host", "配对桌面宿主机")}
            </Text>
            <Text class="text-xs text-muted-foreground">
              {bi("Tailscale IP, MagicDNS, LAN, or HTTPS", "支持 Tailscale IP、MagicDNS、局域网或 HTTPS")}
            </Text>
          </View>
          <IconButton
            icon="x"
            size="sm"
            variant="ghost"
            accessibilityLabel={bi("Close", "关闭")}
            onPress={props.onClose}
          />
        </View>

        <Scroll class="flex-1 px-4 pt-4">
          <View class="gap-4 pb-6">
            {/* Quick paste pairing link */}
            <If when={!props.editingHost}>
              <View class="gap-2 rounded-xl border border-border bg-surface-subtle p-3">
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="text-xs font-semibold text-foreground">
                    {bi("Quick Pair Link", "快速粘贴配对链接")}
                  </Text>
                  <Button
                    label={bi("Paste Link", "粘贴剪贴板")}
                    icon="link"
                    size="xs"
                    variant="secondary"
                    testID="mobile-paste-pair-btn"
                    onPress={() => void pasteFromClipboard()}
                  />
                </View>
                <Input
                  value={pairLinkDraft()}
                  onChange={({ value: val }) => {
                    pairLinkDraft.set(val);
                    if (val.trim().startsWith("nsp://") || val.trim().startsWith("{")) {
                      applyParsedLink(val);
                    }
                  }}
                  placeholder="nsp://connect?u=http://100.x.y.z:7420&t=…"
                  autoCapitalize="none"
                  testID="mobile-pair-link-input"
                  class="h-10 rounded-lg border border-input bg-card px-3 font-mono text-xs text-foreground"
                />
              </View>
            </If>

            {/* Manual fields */}
            <View class="gap-3">
              <View class="gap-1.5">
                <Text class="text-muted-foreground" style={CAPTION_STYLE}>
                  {bi("Host address (Tailscale / HTTPS / LAN)", "宿主机地址（Tailscale / HTTPS / 局域网）")}
                </Text>
                <Input
                  value={urlDraft()}
                  onChange={({ value: v }) => {
                    urlDraft.set(v);
                    testResult.set(null);
                  }}
                  placeholder="100.85.199.16:7420 or https://mac.ts.net"
                  keyboardType="url"
                  autoCapitalize="none"
                  testID="mobile-host-url-input"
                  class="h-11 rounded-lg border border-input bg-card px-3 font-mono text-sm text-foreground"
                />
              </View>

              <View class="gap-1.5">
                <View class="flex-row items-center justify-between">
                  <Text class="text-muted-foreground" style={CAPTION_STYLE}>
                    {bi("Pairing Token", "配对令牌（Token）")}
                  </Text>
                  <Button
                    label={showToken() ? bi("Hide", "隐藏") : bi("Show", "显示")}
                    size="xs"
                    variant="ghost"
                    onPress={() => showToken.update((v) => !v)}
                  />
                </View>
                <Input
                  value={tokenDraft()}
                  onChange={({ value: v }) => {
                    tokenDraft.set(v);
                    testResult.set(null);
                  }}
                  placeholder={bi("Paste token from Desktop Settings", "从桌面端设置复制粘贴 Token")}
                  masked={!showToken()}
                  autoCapitalize="none"
                  testID="mobile-host-token-input"
                  class="h-11 rounded-lg border border-input bg-card px-3 font-mono text-sm text-foreground"
                />
              </View>

              <View class="gap-1.5">
                <Text class="text-muted-foreground" style={CAPTION_STYLE}>
                  {bi("Display name (optional)", "设备名称（可选）")}
                </Text>
                <Input
                  value={nameDraft()}
                  onChange={({ value: v }) => nameDraft.set(v)}
                  placeholder="Spike MacBook Pro"
                  testID="mobile-host-name-input"
                  class="h-11 rounded-lg border border-input bg-card px-3 text-sm text-foreground"
                />
              </View>

              <View class="gap-1.5">
                <Text class="text-muted-foreground" style={CAPTION_STYLE}>
                  {bi("Fallback addresses (optional, comma-separated)", "备用地址（可选，逗号分隔）")}
                </Text>
                <Input
                  value={fallbackDraft()}
                  onChange={({ value: v }) => fallbackDraft.set(v)}
                  placeholder="http://192.168.1.10:7420"
                  keyboardType="url"
                  autoCapitalize="none"
                  class="h-10 rounded-lg border border-input bg-card px-3 font-mono text-xs text-foreground"
                />
              </View>
            </View>

            {/* Feedback banners */}
            <If when={formError()}>
              {(err) => (
                <View class="rounded-lg border border-destructive bg-destructive-soft px-3 py-2.5">
                  <Text class="text-xs text-destructive">{err()}</Text>
                </View>
              )}
            </If>

            <If when={testResult()}>
              {(res) => (
                <View
                  testID="mobile-test-result"
                  class={`flex-row items-center gap-2 rounded-lg border px-3 py-2.5 ${
                    res().ok
                      ? "border-success bg-success-soft"
                      : "border-destructive bg-destructive-soft"
                  }`}
                >
                  <Icon
                    name={res().ok ? "circle-check" : "alert-circle"}
                    size={15}
                    tone={res().ok ? "success" : "destructive"}
                  />
                  <Text
                    class={`flex-1 text-xs ${res().ok ? "text-success" : "text-destructive"}`}
                  >
                    {res().ok
                      ? bi(
                          `Connected to ${res().hostName} (${res().resolvedUrl})`,
                          `连通成功：${res().hostName}（${res().resolvedUrl}）`,
                        )
                      : res().error}
                  </Text>
                </View>
              )}
            </If>

            {/* Actions */}
            <View class="flex-row items-center gap-2.5 pt-1">
              <Button
                label={testing() ? bi("Testing…", "测试中…") : bi("Test", "测试连接")}
                icon="wifi"
                size="md"
                variant="secondary"
                class="flex-1"
                disabled={testing() || saving()}
                testID="mobile-host-test-btn"
                onPress={() => void runTest()}
              />
              <Button
                label={saving() ? bi("Connecting…", "连接中…") : bi("Save & Connect", "保存并连接")}
                icon="check"
                size="md"
                variant="primary"
                class="flex-1"
                disabled={saving()}
                testID="mobile-host-save-btn"
                onPress={() => void submit()}
              />
            </View>
          </View>
        </Scroll>
      </View>
  );
}
