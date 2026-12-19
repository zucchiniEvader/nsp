import { cleanup, effect, keymap, mount, platform, signal, Text, untracked, View, type InputRef } from "nsh";
import { ResizablePanel, ResizablePanelGroup } from "nsh/base";
import {
  Application,
  currentWindow,
  isAvailable as desktopAvailable,
  Menu,
  Window,
  type MenuItem,
} from "nsh/desktop";
import { BotView } from "./src/features/BotView";
import { Composer } from "./src/features/Composer";
import { InteractivePromptCard } from "./src/features/InteractivePromptCard";
import { MessageList } from "./src/features/MessageList";
import { PiSetupDialog } from "./src/features/PiSetupDialog";
import { PluginsView } from "./src/features/PluginsView";
import { RightSidebar } from "./src/features/RightSidebar";
import { DeleteSessionDialog, RenameSessionDialog } from "./src/features/SessionDialogs";
import { SettingsDialog, type SettingsTab } from "./src/features/SettingsDialog";
import { Sidebar } from "./src/features/Sidebar";
import { TopBar } from "./src/features/TopBar";
import { WorkspacePathDialog } from "./src/features/WorkspacePathDialog";
import { bi, i18n } from "./src/i18n";
import { type SessionEntry } from "./src/pi/types";
import { botStore, type BotTab } from "./src/store/bot";
import { inspectorStore } from "./src/store/inspector";
import { memoryStore } from "./src/store/memory";
import { pluginsStore } from "./src/store/plugins";
import { runtimeStore } from "./src/store/runtime";
import { sessionStore } from "./src/store/session";
import { skillsStore } from "./src/store/skills";
import { syncStore } from "./src/store/sync";
import { Button, LiveDot } from "./src/ui";

// Eta's face, AKR DWG SC NFM (assets/fonts, with its notices): Regular, and Bold so that
// `font-semibold` draws the real Bold. Imported fonts are registered before the first frame;
// theme.json names the family for `font-sans` and `font-mono`.
import "./assets/fonts/AKRDWGSCNFM-Regular.woff2";
import "./assets/fonts/AKRDWGSCNFM-Bold.woff2";

const isMac = platform.os === "macos";

function AppShell() {
  const activeView = signal<"chat" | "plugins" | "bot">("chat");
  const pathDialogOpen = signal(false);
  const settingsOpen = signal(false);
  const settingsTab = signal<SettingsTab>("general");
  const renameTarget = signal<SessionEntry | null>(null);
  const deleteTarget = signal<SessionEntry | null>(null);
  const sidebarWidth = signal(272);
  let composerInput: InputRef | undefined;
  let searchInput: InputRef | undefined;
  let pluginsSearchInput: InputRef | undefined;

  // Detect Pi runtime first (loading any custom binary path), then boot Pi RPC session,
  // installed packages, Memory overview, and Bot scheduler.
  queueMicrotask(() => {
    void (async () => {
      await runtimeStore.initialize();
      await sessionStore.initialize();
    })();
    void pluginsStore.refreshInstalled();
    void memoryStore.refreshOverview();
    void botStore.initialize();
    void syncStore.initialize();
  });

  // Track Bot view visibility so Outbox unread count clears on open and accumulates while away.
  effect(() => {
    botStore.setViewVisible(activeView() === "bot");
  });

  // Register Sync Hub reactive push effects inside AppShell's reactive owner.
  syncStore.installBroadcastEffects();

  // Refresh installed packages, Memory overview, and workspace Files/Changes whenever workspace changes.
  effect(() => {
    const wsPath = sessionStore.workspace()?.path ?? null;
    const _projCount = sessionStore.projects().length;
    queueMicrotask(() => {
      void pluginsStore.refreshInstalled();
      void skillsStore.refresh();
      void memoryStore.refreshOverview();
      void inspectorStore.syncWorkspace(wsPath);
    });
  });

  // Scope Artifacts strictly to the currently active Pi session inside the unified right panel.
  effect(() => {
    const sid = sessionStore.activeSessionId();
    queueMicrotask(() => {
      void inspectorStore.syncSession(sid);
    });
  });

  // Focus composer automatically whenever the user switches or starts a session,
  // unless a modal dialog, blocking prompt, or the Plugins marketplace is open.
  effect(() => {
    const seq = sessionStore.composerFocusSeq();
    if (seq === 0) return;
    const canFocus = untracked(
      () =>
        activeView() === "chat" &&
        !settingsOpen() &&
        !pathDialogOpen() &&
        !runtimeStore.setupDialogOpen() &&
        renameTarget() === null &&
        deleteTarget() === null &&
        sessionStore.extensionUiQueue().length === 0,
    );
    if (!canFocus) return;
    queueMicrotask(() => {
      if (composerInput) {
        composerInput.focus();
      } else {
        setTimeout(() => composerInput?.focus(), 0);
      }
    });
  });

  const openPlugins = () => {
    activeView.set("plugins");
    void pluginsStore.onOpenMarketplace();
    void skillsStore.refresh();
    queueMicrotask(() => pluginsSearchInput?.focus());
  };

  const openSkills = () => {
    pluginsStore.tab.set("skills");
    activeView.set("plugins");
    void skillsStore.refresh();
  };

  const openBot = (tab?: BotTab) => {
    activeView.set("bot");
    void botStore.onOpenBot(tab);
  };

  const openMemory = () => {
    openBot("memory");
  };

  const openSettings = (tab: SettingsTab = "general") => {
    settingsTab.set(tab);
    settingsOpen.set(true);
  };

  sessionStore.setUiHandlers({
    openSettings: () => openSettings("general"),
    openPlugins,
    openSkills,
    openFiles: () => {
      activeView.set("chat");
      inspectorStore.openTab("files");
    },
    openChanges: () => {
      activeView.set("chat");
      inspectorStore.openTab("changes");
    },
    openArtifacts: () => {
      activeView.set("chat");
      return inspectorStore.openArtifactsList();
    },
    openBot,
    openMemory,
    onMemoryMutated: () => {
      void memoryStore.refreshLive();
    },
    onTimerMutated: () => {
      void botStore.refreshState();
    },
    onSessionDispatched: (projectPath) => {
      void botStore.refreshDispatches(projectPath);
    },
    onArtifactPublished: (artifactId, version) => {
      void inspectorStore.onArtifactPublished(artifactId, version);
    },
    onWorkspaceMutated: () => {
      void inspectorStore.refreshChanges();
    },
    runDream: async (scopeArg) => {
      const wsPath = sessionStore.workspace()?.path ?? null;
      const useGlobal = scopeArg === "global" || !wsPath;
      const res = await memoryStore.runDream(useGlobal ? "global" : "project", useGlobal ? null : wsPath);
      if (!res) return null;
      return {
        ok: res.ok,
        summary: res.record?.summary || res.error || res.output || "Memory consolidation finished.",
      };
    },
  });

  const toggleSettings = (tab: SettingsTab) => {
    if (settingsOpen() && settingsTab() === tab) {
      settingsOpen.set(false);
    } else {
      openSettings(tab);
    }
  };

  const openRenameForActive = () => {
    const active = sessionStore.activeSessionEntry();
    if (active) renameTarget.set(active);
  };

  const focusProjectFilter = () => {
    if (!sessionStore.sidebarOpen()) {
      sessionStore.toggleSidebar();
    }
    queueMicrotask(() => searchInput?.focus());
  };

  // Keep native window title aligned with active view, workspace, and session name.
  if (desktopAvailable) {
    const win = currentWindow();
    effect(() => {
      const view = activeView();
      const ws = sessionStore.workspace();
      const sName = sessionStore.sessionName();
      const title =
        view === "plugins"
          ? "Plugins — NSP"
          : view === "bot"
            ? "Bot — NSP"
            : ws
              ? sName
                ? `${sName} · ${ws.name} — NSP`
                : `${ws.name} — NSP`
              : "NSP";
      win.set({
        title,
        titleBar: {
          style: "hidden",
          height: 40,
          controlsOffset: isMac ? { x: 14, y: 13 } : undefined,
        },
      });
    });

    // Complete native application menu bar synchronized with state, language & keymap.
    effect(() => {
      const connected = sessionStore.connection() === "connected";
      const streaming = sessionStore.isStreaming();
      const appearance = sessionStore.appearance();
      const sidebarVisible = sessionStore.sidebarOpen();
      const localePref = i18n.preference();
      // Track resolved locale so menu labels rebuild immediately on language switch.
      void i18n.locale();

      const appMenu: MenuItem[] = [
        ...(isMac
          ? [
              {
                label: "NSP",
                submenu: [
                  { role: "about" as const },
                  { type: "separator" as const },
                  {
                    label: bi("Settings…", "设置…"),
                    shortcut: "mod+,",
                    onSelect: () => openSettings("general"),
                  },
                  { type: "separator" as const },
                  { role: "hide" as const },
                  { role: "hideOthers" as const },
                  { role: "showAll" as const },
                  { type: "separator" as const },
                  { role: "quit" as const },
                ],
              },
            ]
          : []),
        {
          label: bi("File", "文件"),
          submenu: [
            {
              label: bi("New Session", "新建会话"),
              shortcut: "mod+n",
              disabled: !connected,
              onSelect: () => {
                activeView.set("chat");
                void sessionStore.newSession();
              },
            },
            {
              label: bi("Open Project Folder…", "打开项目目录…"),
              shortcut: "mod+o",
              onSelect: () => {
                activeView.set("chat");
                void sessionStore.pickWorkspaceFolder();
              },
            },
            {
              label: bi("Enter Workspace Path…", "输入工作目录路径…"),
              onSelect: () => pathDialogOpen.set(true),
            },
            { type: "separator" },
            {
              label: bi("Refresh Projects & Sessions", "刷新项目与会话"),
              onSelect: () => void sessionStore.refreshProjects(),
            },
            {
              label: bi("Compact Context", "压缩上下文"),
              disabled: !connected || streaming || sessionStore.items().length === 0,
              onSelect: () => void sessionStore.compactContext(),
            },
            {
              label: bi("Reconnect Pi", "重新连接 Pi"),
              onSelect: () => void sessionStore.reconnect(),
            },
            ...(!isMac
              ? [
                  { type: "separator" as const },
                  {
                    label: bi("Settings…", "设置…"),
                    shortcut: "mod+,",
                    onSelect: () => openSettings("general"),
                  },
                  { type: "separator" as const },
                  { role: "quit" as const, label: bi("Exit", "退出") },
                ]
              : []),
          ],
        },
        {
          label: bi("Edit", "编辑"),
          submenu: [
            { role: "undo" },
            { role: "redo" },
            { type: "separator" },
            { role: "cut" },
            { role: "copy" },
            { role: "paste" },
            { role: "selectAll" },
          ],
        },
        {
          label: bi("Session", "会话"),
          submenu: [
            {
              label: bi("Focus Composer", "聚焦输入框"),
              shortcut: "mod+l",
              onSelect: () => {
                activeView.set("chat");
                queueMicrotask(() => composerInput?.focus());
              },
            },
            {
              label: bi("Rename Session…", "重命名会话…"),
              disabled: !connected,
              onSelect: openRenameForActive,
            },
            { type: "separator" },
            {
              label: bi("Undo Last Turn", "撤销上一轮"),
              shortcut: "mod+shift+u",
              disabled: !sessionStore.canUndo(),
              onSelect: () => {
                activeView.set("chat");
                void sessionStore.undoLastTurn();
              },
            },
            {
              label: bi("Redo Undone Turn", "重做已撤销的轮次"),
              disabled: !sessionStore.canRedo(),
              onSelect: () => {
                activeView.set("chat");
                void sessionStore.redoUndo();
              },
            },
            { type: "separator" },
            {
              label: bi("Stop Active Run", "停止当前运行"),
              shortcut: "escape",
              disabled: !streaming,
              onSelect: () => void sessionStore.abortRun(),
            },
            {
              label: bi("Clear Queued Prompts", "清空队列消息"),
              disabled:
                sessionStore.steeringQueue().length === 0 &&
                sessionStore.followUpQueue().length === 0,
              onSelect: () => void sessionStore.clearQueue(),
            },
          ],
        },
        {
          label: bi("View", "视图"),
          submenu: [
            {
              label: sidebarVisible ? bi("Hide Sidebar", "隐藏左侧栏") : bi("Show Sidebar", "显示左侧栏"),
              shortcut: "mod+b",
              onSelect: () => sessionStore.toggleSidebar(),
            },
            {
              label: inspectorStore.open()
                ? bi("Hide Right Panel", "隐藏右侧栏")
                : bi("Show Right Panel", "显示右侧栏"),
              shortcut: "mod+shift+i",
              disabled: activeView() !== "chat",
              checked: activeView() === "chat" && inspectorStore.open(),
              onSelect: () => {
                if (activeView() === "chat") inspectorStore.togglePanel();
              },
            },
            {
              label: bi("Filter Projects & Sessions", "搜索项目与会话"),
              shortcut: "mod+k",
              onSelect: focusProjectFilter,
            },
            {
              label: bi("Always-On Bot", "常驻 Bot"),
              shortcut: "mod+shift+a",
              checked: activeView() === "bot",
              onSelect: () => openBot(),
            },
            {
              label: bi("Pi Plugins Marketplace", "Pi 插件与技能市场"),
              shortcut: "mod+shift+p",
              checked: activeView() === "plugins",
              onSelect: openPlugins,
            },
            { type: "separator" },
            {
              label: bi("Appearance", "外观"),
              submenu: [
                {
                  label: bi("System", "跟随系统"),
                  checked: appearance === "system",
                  onSelect: () => sessionStore.setAppearance("system"),
                },
                {
                  label: bi("Light", "浅色"),
                  checked: appearance === "light",
                  onSelect: () => sessionStore.setAppearance("light"),
                },
                {
                  label: bi("Dark", "深色"),
                  checked: appearance === "dark",
                  onSelect: () => sessionStore.setAppearance("dark"),
                },
              ],
            },
            {
              label: bi("Language", "语言"),
              submenu: [
                {
                  label: bi("System", "跟随系统"),
                  checked: localePref === "system",
                  onSelect: () => i18n.setPreference("system"),
                },
                {
                  label: "中文",
                  checked: localePref === "zh",
                  onSelect: () => i18n.setPreference("zh"),
                },
                {
                  label: "English",
                  checked: localePref === "en",
                  onSelect: () => i18n.setPreference("en"),
                },
              ],
            },
            { type: "separator" },
            { role: "toggleFullScreen" },
          ],
        },
        {
          label: bi("Window", "窗口"),
          submenu: [
            { role: "minimize" },
            { role: "zoom" },
            { type: "separator" },
            { role: "close" },
          ],
        },
        {
          label: bi("Help", "帮助"),
          submenu: [
            {
              label: bi("Keyboard Shortcuts…", "快捷键…"),
              shortcut: "mod+/",
              onSelect: () => openSettings("shortcuts"),
            },
          ],
        },
      ];

      Menu.setApplicationMenu(appMenu);
    });

    // Dock reopen brings main window forward cleanly.
    const stopReopen = Application.on("reopen", () => {
      const mainWin = Window.get("main");
      if (mainWin) {
        mainWin.show();
        mainWin.focus();
      }
    });

    // Cleanly terminate Pi RPC subprocesses, Bot scheduler, and Sync server on app quit.
    const stopQuit = Application.on("quit", () => {
      syncStore.dispose();
      sessionStore.dispose();
      botStore.dispose();
    });

    cleanup(() => {
      stopReopen();
      stopQuit();
    });
  }

  // Register matching keyboard shortcuts across macOS, Windows, and Linux.
  keymap.bind("mod+n", () => {
    activeView.set("chat");
    void sessionStore.newSession();
  });
  keymap.bind("mod+o", () => {
    activeView.set("chat");
    void sessionStore.pickWorkspaceFolder();
  });
  keymap.bind("mod+b", () => sessionStore.toggleSidebar());
  keymap.bind("mod+shift+i", () => {
    if (activeView() === "chat") inspectorStore.togglePanel();
  });
  keymap.bind("mod+shift+u", () => {
    if (activeView() === "chat" && sessionStore.canUndo()) {
      void sessionStore.undoLastTurn();
    }
  });
  keymap.bind("mod+k", focusProjectFilter);
  keymap.bind("mod+shift+a", () => openBot());
  keymap.bind("mod+shift+m", openMemory);
  keymap.bind("mod+shift+p", openPlugins);
  keymap.bind("mod+s", () => {
    if (activeView() !== "bot") return;
    if (botStore.activeTab() === "schedules" && botStore.editingTimer() !== null) {
      void botStore.saveTimerDraft();
      return;
    }
    if (botStore.activeTab() === "memory") {
      if (memoryStore.editingNote() !== null) {
        void memoryStore.saveNoteDraft();
      } else if (memoryStore.activeTab() === "index" && memoryStore.isIndexDirty()) {
        void memoryStore.saveIndex();
      } else if (memoryStore.activeTab() === "rules" && memoryStore.isInstructionsDirty()) {
        void memoryStore.saveInstructions();
      }
    }
  });
  keymap.bind("mod+l", () => {
    activeView.set("chat");
    queueMicrotask(() => composerInput?.focus());
  });
  keymap.bind("mod+,", () => toggleSettings("general"));
  keymap.bind("mod+/", () => toggleSettings("shortcuts"));
  keymap.bind("escape", () => {
    if (
      pathDialogOpen() ||
      settingsOpen() ||
      runtimeStore.setupDialogOpen() ||
      renameTarget() !== null ||
      deleteTarget() !== null ||
      sessionStore.extensionUiQueue().length > 0
    ) {
      return;
    }
    if (activeView() === "bot") {
      if (botStore.activeTab() === "schedules" && botStore.editingTimer() !== null) {
        botStore.closeScheduleEditor();
        return;
      }
      if (botStore.activeTab() === "memory" && memoryStore.editingNote() !== null) {
        memoryStore.closeNoteEditor();
        return;
      }
      if (botStore.isStreaming()) {
        void botStore.abortRun();
      }
      return;
    }
    if (activeView() === "plugins") {
      activeView.set("chat");
      sessionStore.requestComposerFocus();
      return;
    }
    if (sessionStore.isStreaming()) {
      void sessionStore.abortRun();
    }
  });

  return (
    <View class="flex-1 bg-background">
      <ResizablePanelGroup
        axis="horizontal"
        handleClass="w-px bg-sidebar-border group-hover:bg-border-strong group-active:bg-ring transition-colors duration-60 ease-linear"
        handleAccessibilityLabel="Resize workspace sidebar"
        class="flex-1"
      >
        <ResizablePanel
          size={sidebarWidth()}
          minSize={232}
          maxSize={380}
          fixed
          visible={sessionStore.sidebarOpen()}
          onResize={({ size }) => sidebarWidth.set(size)}
        >
          <Sidebar
            pluginsOpen={activeView() === "plugins"}
            botOpen={activeView() === "bot"}
            onSelectPlugins={openPlugins}
            onSelectBot={() => openBot()}
            onReturnToChat={() => {
              activeView.set("chat");
              sessionStore.requestComposerFocus();
            }}
            onOpenPathDialog={() => pathDialogOpen.set(true)}
            onOpenSettings={() => openSettings("general")}
            onRenameSession={(s) => renameTarget.set(s)}
            onDeleteSession={(s) => deleteTarget.set(s)}
            searchInputRef={(node) => {
              searchInput = node;
            }}
          />
        </ResizablePanel>

        <ResizablePanel minSize={420} class="flex-1">
          <If when={activeView() === "plugins"}>
            <PluginsView
              onClose={() => {
                activeView.set("chat");
                sessionStore.requestComposerFocus();
              }}
              searchInputRef={(node) => {
                pluginsSearchInput = node;
              }}
            />
          </If>
          <If when={activeView() === "bot"}>
            <BotView />
          </If>
          <If when={activeView() === "chat"}>
            <View class="flex-1 bg-background">
              <TopBar
                onOpenPathDialog={() => pathDialogOpen.set(true)}
                onOpenPlugins={openPlugins}
                onOpenSettings={() => openSettings("general")}
                onRenameActiveSession={openRenameForActive}
              />
              <If
                when={
                  runtimeStore.checked() &&
                  !runtimeStore.status()?.installed &&
                  !runtimeStore.setupDialogOpen()
                }
              >
                <View
                  testID="missing-pi-banner"
                  class="flex-row items-center justify-between gap-3 border-b border-warning bg-warning-soft px-4 py-2"
                >
                  <View class="flex-row items-center gap-2">
                    <LiveDot tone="warning" size={6} />
                    <Text class="text-xs text-warning">
                      {bi(
                        "Pi CLI is not installed. Install Pi to start coding sessions.",
                        "尚未安装 Pi CLI，请先安装 Pi 以开始编码会话。",
                      )}
                    </Text>
                  </View>
                  <Button
                    label={bi("Install Pi", "安装 Pi")}
                    icon="download"
                    size="xs"
                    variant="primary"
                    testID="missing-pi-banner-install-btn"
                    onPress={() => runtimeStore.setupDialogOpen.set(true)}
                  />
                </View>
              </If>
              <MessageList onOpenPathDialog={() => pathDialogOpen.set(true)} />
              <InteractivePromptCard />
              <Composer
                inputRefCallback={(node) => {
                  composerInput = node;
                }}
              />
            </View>
          </If>
        </ResizablePanel>

        <ResizablePanel
          size={inspectorStore.width()}
          minSize={340}
          maxSize={760}
          fixed
          visible={activeView() === "chat" && inspectorStore.open()}
          onResize={({ size }) => inspectorStore.width.set(size)}
        >
          <RightSidebar />
        </ResizablePanel>
      </ResizablePanelGroup>

      <WorkspacePathDialog
        open={pathDialogOpen()}
        onOpenChange={(open) => pathDialogOpen.set(open)}
      />

      <SettingsDialog
        open={settingsOpen()}
        tab={settingsTab()}
        onTabChange={(tab) => settingsTab.set(tab)}
        onOpenChange={(open) => settingsOpen.set(open)}
        onOpenPiSetup={() => {
          settingsOpen.set(false);
          runtimeStore.setupDialogOpen.set(true);
        }}
      />

      <PiSetupDialog
        open={runtimeStore.setupDialogOpen()}
        onOpenChange={(open) => runtimeStore.setupDialogOpen.set(open)}
        onOpenProviders={() => openSettings("providers")}
      />

      <RenameSessionDialog
        session={renameTarget()}
        onClose={() => renameTarget.set(null)}
      />

      <DeleteSessionDialog
        session={deleteTarget()}
        onClose={() => deleteTarget.set(null)}
      />
    </View>
  );
}

mount(() => (
  <Window
    id="main"
    title="NSP"
    defaultSize={{ width: 1180, height: 780 }}
    minSize={{ width: 760, height: 520 }}
    defaultPosition="center"
    restoreBounds
    titleBar={{
      style: "hidden",
      height: 40,
      controlsOffset: isMac ? { x: 14, y: 13 } : undefined,
    }}
  >
    <AppShell />
  </Window>
));
