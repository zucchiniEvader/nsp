import { appInfo, Image, platform, safeArea, Scroll, Text, View } from "nsh";
import nspMarkIcon from "../../assets/icons/nsp-mark.png";
import { SYNC_PROTOCOL_VERSION, type SavedHostProfile } from "../../../src/sync/protocol";
import {
  Badge,
  Button,
  CAPTION_STYLE,
  Icon,
  IconButton,
  LiveDot,
  SegmentedGroup,
  SegmentedItem,
} from "../../../src/ui";
import { bi, mobileI18n } from "../i18n";
import { mobileSync } from "../store/mobileSync";
import { endpointKindLabel } from "./MobileConnectCard";

export function MobileSettingsTab(props: {
  onOpenAddHost: () => void;
  onEditHost: (host: SavedHostProfile) => void;
}) {
  const info = appInfo();
  const state = () => mobileSync.connectionState();

  return (
    <View
      testID="mobile-settings-tab"
      class="flex-1 bg-background"
      style={{ paddingTop: safeArea().top }}
    >
      {/* Header */}
      <View class="flex-row items-center justify-between border-b border-border bg-background px-4 pb-3 pt-2">
        <Text class="text-lg font-semibold text-foreground">{bi("Settings", "设置")}</Text>
        <Button
          label={bi("Pair Desktop", "配对主机")}
          icon="plus"
          size="xs"
          variant="primary"
          testID="mobile-settings-add-host-btn"
          onPress={props.onOpenAddHost}
        />
      </View>

      <Scroll class="min-h-0 flex-1 px-4">
        <View class="gap-5 py-4 pb-8">
          {/* Pairing feedback */}
          <If when={mobileSync.pairingNotice()}>
            {(msg) => (
              <View class="rounded-xl border border-success bg-success-soft px-3.5 py-2.5">
                <Text class="text-xs text-success">{msg()}</Text>
              </View>
            )}
          </If>

          {/* Desktop Hosts & Sync Connection */}
          <View class="gap-2">
            <View class="flex-row items-center justify-between">
              <Text class="text-muted-foreground" style={CAPTION_STYLE}>
                {bi("Desktop hosts (Tailscale / Remote)", "桌面宿主机（Tailscale / 远程）")}
              </Text>
              <If when={mobileSync.activeHost() !== null}>
                <Button
                  label={
                    state() === "connected"
                      ? bi("Sync now", "立即同步")
                      : bi("Reconnect", "重连")
                  }
                  icon="refresh-cw"
                  size="xs"
                  variant="ghost"
                  onPress={() => void mobileSync.refreshAll()}
                />
              </If>
            </View>

            <If when={mobileSync.hosts().length === 0}>
              <View class="items-center gap-2.5 rounded-xl border border-border bg-card p-5">
                <Icon name="smartphone" size={22} tone="muted-foreground" />
                <Text class="text-sm font-semibold text-foreground">
                  {bi("No Desktop host paired", "尚未配对桌面宿主机")}
                </Text>
                <Text class="text-center text-xs leading-5 text-muted-foreground">
                  {bi(
                    "Connect via Tailscale IP (100.x.y.z), MagicDNS, LAN, or an HTTPS URL.",
                    "支持通过 Tailscale IP、MagicDNS、局域网或 HTTPS 反向代理连接。",
                  )}
                </Text>
                <Button
                  label={bi("Pair Desktop Host", "配对桌面宿主机")}
                  icon="link"
                  size="sm"
                  variant="primary"
                  onPress={props.onOpenAddHost}
                />
              </View>
            </If>

            <View class="gap-2">
              <Each of={mobileSync.hosts()} key={(h) => h.id}>
                {(host) => {
                  const isActive = () => mobileSync.activeHostId() === host().id;
                  const liveDotTone = () => {
                    if (!isActive()) return "muted" as const;
                    const s = state();
                    if (s === "connected") return "success" as const;
                    if (s === "connecting" || s === "reconnecting") return "warning" as const;
                    return "danger" as const;
                  };
                  return (
                    <View
                      class={`gap-2 rounded-xl border p-3.5 ${
                        isActive() ? "border-border-strong bg-card" : "border-border bg-card"
                      }`}
                    >
                      <View class="flex-row items-start justify-between gap-2">
                        <View
                          role="button"
                          onPress={() => {
                            if (!isActive()) void mobileSync.selectHost(host().id);
                          }}
                          class="min-w-0 flex-1 gap-1 overflow-hidden"
                        >
                          <View class="min-w-0 flex-row items-center gap-2 overflow-hidden">
                            <LiveDot tone={liveDotTone()} size={7} />
                            <Text
                              class="min-w-0 shrink truncate text-sm font-semibold text-foreground"
                              style={{ numberOfLines: 1 }}
                            >
                              {host().name}
                            </Text>
                          </View>
                          <View class="flex-row flex-wrap items-center gap-1.5">
                            <Badge label={endpointKindLabel(host().url)} tone="info" />
                            <If when={isActive() && state() === "connected"}>
                              <Badge label={bi("Live", "已同步")} tone="success" />
                            </If>
                          </View>
                          <Text
                            class="truncate font-mono text-xs text-muted-foreground"
                            style={{ numberOfLines: 1 }}
                          >
                            {host().url}
                          </Text>
                        </View>

                        <View class="shrink-0 flex-row items-center gap-1">
                          <IconButton
                            icon="pencil"
                            size="xs"
                            variant="ghost"
                            accessibilityLabel={bi("Edit host", "编辑主机")}
                            onPress={() => props.onEditHost(host())}
                          />
                          <IconButton
                            icon="trash"
                            size="xs"
                            variant="ghost"
                            accessibilityLabel={bi("Remove host", "移除主机")}
                            onPress={() => mobileSync.removeHost(host().id)}
                          />
                        </View>
                      </View>

                      <If when={isActive() && mobileSync.connectionError()}>
                        {(err) => (
                          <Text class="text-xs text-destructive">{err()}</Text>
                        )}
                      </If>

                      <If when={!isActive()}>
                        <Button
                          label={bi("Switch to this host", "切换到此主机")}
                          size="xs"
                          variant="secondary"
                          onPress={() => void mobileSync.selectHost(host().id)}
                        />
                      </If>
                    </View>
                  );
                }}
              </Each>
            </View>
          </View>

          {/* Appearance */}
          <View class="gap-2">
            <Text class="text-muted-foreground" style={CAPTION_STYLE}>
              {bi("Appearance", "外观")}
            </Text>
            <SegmentedGroup class="w-full">
              <SegmentedItem
                label={bi("Light", "浅色")}
                icon="sun"
                selected={mobileSync.appearance() === "light"}
                onSelect={() => mobileSync.setAppearance("light")}
              />
              <SegmentedItem
                label={bi("Dark", "深色")}
                icon="moon"
                selected={mobileSync.appearance() === "dark"}
                onSelect={() => mobileSync.setAppearance("dark")}
              />
              <SegmentedItem
                label={bi("System", "跟随系统")}
                icon="monitor"
                selected={mobileSync.appearance() === "system"}
                onSelect={() => mobileSync.setAppearance("system")}
              />
            </SegmentedGroup>
          </View>

          {/* Language */}
          <View class="gap-2">
            <Text class="text-muted-foreground" style={CAPTION_STYLE}>
              {bi("Language", "语言")}
            </Text>
            <SegmentedGroup class="w-full">
              <SegmentedItem
                label={bi("System", "跟随系统")}
                icon="globe"
                testID="mobile-lang-system"
                selected={mobileI18n.preference() === "system"}
                onSelect={() => mobileI18n.setPreference("system")}
              />
              <SegmentedItem
                label="中文"
                testID="mobile-lang-zh"
                selected={mobileI18n.preference() === "zh"}
                onSelect={() => mobileI18n.setPreference("zh")}
              />
              <SegmentedItem
                label="English"
                testID="mobile-lang-en"
                selected={mobileI18n.preference() === "en"}
                onSelect={() => mobileI18n.setPreference("en")}
              />
            </SegmentedGroup>
          </View>

          {/* About NSP Mobile */}
          <View class="flex-row items-center gap-3 rounded-xl border border-border bg-card p-3.5">
            <Image src={nspMarkIcon} class="size-11" />
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="text-sm font-semibold text-foreground">NSP Mobile</Text>
              <Text class="text-xs text-muted-foreground">
                {`v${info.version ?? "0.1.0"} · ${platform.os.toUpperCase()} · Sync v${SYNC_PROTOCOL_VERSION}`}
              </Text>
            </View>
          </View>
        </View>
      </Scroll>
    </View>
  );
}
