import { cleanup, computed, keyboardFrame, mount, safeArea, signal, Text, UrlScheme, View } from "nsh";
import {
  Haptics,
  Icon as MobileTabIcon,
  isAvailable as mobileAvailable,
  TabBar,
  type TabBarItem,
} from "nsh/mobile";
import type { SavedHostProfile } from "../src/sync/protocol";
import { Icon, iconSvgMarkup, type IconName } from "../src/ui";
import { MobileBotTab } from "./src/features/MobileBotTab";
import { HostPairSheet } from "./src/features/MobileConnectCard";
import { MobileSessionsTab } from "./src/features/MobileSessionsTab";
import { MobileSettingsTab } from "./src/features/MobileSettingsTab";
import { bi, mobileI18n } from "./src/i18n";
import { mobileSync } from "./src/store/mobileSync";

// Share NSP's exact typography across Desktop, iOS, and Android.
import "./assets/fonts/AKRDWGSCNFM-Regular.woff2";
import "./assets/fonts/AKRDWGSCNFM-Bold.woff2";

const TAB_BOT = 0;
const TAB_SESSIONS = 1;
const TAB_SETTINGS = 2;

const BOT_TAB_SVG = iconSvgMarkup("bot", 1.85);
const SESSIONS_TAB_SVG = iconSvgMarkup("message-square", 1.85);
const SETTINGS_TAB_SVG = iconSvgMarkup("settings", 1.85);

function MobileAppShell() {
  const selectedTab = signal<number>(TAB_SESSIONS);
  const inSessionDetail = signal<boolean>(false);
  const pairSheetOpen = signal<boolean>(false);
  const editingHost = signal<SavedHostProfile | null>(null);

  mobileSync.installAutoReconnectEffect();

  queueMicrotask(() => {
    void mobileSync.initialize();
  });

  // Handle `nsp://connect?u=...&t=...&n=...` deep links from Desktop's pairing QR code.
  const stopUrlScheme = UrlScheme.on("open", ({ url }) => {
    if (!url || !url.toLowerCase().startsWith("nsp://")) return;
    void (async () => {
      const res = await mobileSync.handlePairingInput(url);
      if (res.ok) {
        selectedTab.set(TAB_SESSIONS);
      } else {
        editingHost.set(null);
        pairSheetOpen.set(true);
      }
    })();
  });

  cleanup(() => {
    stopUrlScheme();
    mobileSync.dispose();
  });

  const openAddHost = () => {
    editingHost.set(null);
    pairSheetOpen.set(true);
  };

  const openEditHost = (host: SavedHostProfile) => {
    editingHost.set(host);
    pairSheetOpen.set(true);
  };

  const switchTab = (index: number) => {
    if (mobileAvailable) {
      try {
        Haptics.selection();
      } catch {
        // Ignore
      }
    }
    selectedTab.set(index);
    if (index === TAB_BOT && mobileSync.isConnected()) {
      void mobileSync.markBotRead();
    }
  };

  const hideTabBar = computed<boolean>(
    () =>
      (selectedTab() === TAB_SESSIONS && inSessionDetail()) ||
      (selectedTab() === TAB_BOT && keyboardFrame().height > 0),
  );

  const tabItems = computed<TabBarItem[]>(() => {
    void mobileI18n.locale();
    const botUnread = mobileSync.bot().unreadCount;
    const pendingApprovals = mobileSync.pendingApprovalCount();

    return [
      {
        title: "Bot",
        icon: <MobileTabIcon symbol="cpu" svg={BOT_TAB_SVG} />,
        badge: botUnread > 0 ? String(botUnread > 99 ? "99+" : botUnread) : null,
      },
      {
        title: bi("Sessions", "会话"),
        icon: <MobileTabIcon symbol="bubble.left.and.bubble.right" svg={SESSIONS_TAB_SVG} />,
        badge: pendingApprovals > 0 ? String(pendingApprovals) : null,
      },
      {
        title: bi("Settings", "设置"),
        icon: <MobileTabIcon symbol="gearshape" svg={SETTINGS_TAB_SVG} />,
        badge: null,
      },
    ];
  });

  return (
    <View class="flex-1 bg-background" testID="nsp-mobile-root">
      {/* Keep each tab mounted once active so scroll position and NavStack state persist */}
      <View class="min-h-0 flex-1">
        <View
          class="flex-1"
          style={{ display: selectedTab() === TAB_BOT ? "flex" : "none" }}
        >
          <MobileBotTab
            visible={selectedTab() === TAB_BOT}
            onOpenPairSheet={openAddHost}
            onOpenSettings={() => switchTab(TAB_SETTINGS)}
          />
        </View>

        <View
          class="flex-1"
          style={{ display: selectedTab() === TAB_SESSIONS ? "flex" : "none" }}
        >
          <MobileSessionsTab
            onOpenPairSheet={openAddHost}
            onOpenSettings={() => switchTab(TAB_SETTINGS)}
            onChatDetailChange={(inDetail) => inSessionDetail.set(inDetail)}
          />
        </View>

        <View
          class="flex-1"
          style={{ display: selectedTab() === TAB_SETTINGS ? "flex" : "none" }}
        >
          <MobileSettingsTab
            onOpenAddHost={openAddHost}
            onEditHost={openEditHost}
          />
        </View>
      </View>

      {/* Native iOS UITabBar (Liquid Glass) / Android Material 3 NavigationBar */}
      <If when={!hideTabBar()}>
        <If
          when={mobileAvailable}
          else={
            <FallbackBottomTabBar
              selectedIndex={selectedTab()}
              botBadge={mobileSync.bot().unreadCount}
              sessionsBadge={mobileSync.pendingApprovalCount()}
              onSelect={switchTab}
            />
          }
        >
          <TabBar
            testID="mobile-native-tabbar"
            items={tabItems()}
            selectedIndex={selectedTab()}
            class="bg-background"
            onChange={({ index }) => switchTab(index)}
          />
        </If>
      </If>

      {/* Global Host Pairing / Edit Bottom Sheet */}
      <HostPairSheet
        open={pairSheetOpen()}
        editingHost={editingHost()}
        onOpenChange={(open) => pairSheetOpen.set(open)}
      />
    </View>
  );
}

/**
 * Clean Warm Craft bottom bar fallback used on desktop/headless test targets where
 * `nsh/mobile`'s native UITabBar/Material3 bar is not mounted.
 */
function FallbackBottomTabBar(props: {
  selectedIndex: number;
  botBadge: number;
  sessionsBadge: number;
  onSelect: (index: number) => void;
}) {
  const tabs: Array<{ index: number; label: string; icon: IconName; badge: number; testID: string }> = [
    { index: TAB_BOT, label: "Bot", icon: "bot", badge: props.botBadge, testID: "mobile-tab-bot" },
    {
      index: TAB_SESSIONS,
      label: bi("Sessions", "会话"),
      icon: "message-square",
      badge: props.sessionsBadge,
      testID: "mobile-tab-sessions",
    },
    {
      index: TAB_SETTINGS,
      label: bi("Settings", "设置"),
      icon: "settings",
      badge: 0,
      testID: "mobile-tab-settings",
    },
  ];

  return (
    <View
      testID="mobile-fallback-tabbar"
      class="flex-row items-center border-t border-border bg-card px-2 pt-1.5"
      style={{ paddingBottom: Math.max(8, safeArea().bottom) }}
    >
      <Each of={tabs} key={(t) => t.index}>
        {(t) => {
          const active = () => props.selectedIndex === t().index;
          return (
            <View
              role="tab"
              testID={t().testID}
              onPress={() => props.onSelect(t().index)}
              class="flex-1 items-center justify-center gap-0.5 py-1.5"
            >
              <View class="flex-row items-center gap-1">
                <Icon
                  name={t().icon}
                  size={18}
                  tone={active() ? "foreground" : "subtle-foreground"}
                />
                <If when={t().badge > 0}>
                  <View class="min-w-4 items-center justify-center rounded-full bg-destructive px-1">
                    <Text class="text-[10px] font-semibold text-destructive-foreground">
                      {t().badge > 99 ? "99+" : String(t().badge)}
                    </Text>
                  </View>
                </If>
              </View>
              <Text
                class={`text-[11px] ${
                  active() ? "font-semibold text-foreground" : "text-subtle-foreground"
                }`}
              >
                {t().label}
              </Text>
            </View>
          );
        }}
      </Each>
    </View>
  );
}

mount(() => <MobileAppShell />);
