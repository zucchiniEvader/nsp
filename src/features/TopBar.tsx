import { Clipboard, platform, Text, View } from "nsh";
import { titleBar } from "nsh/desktop";
import { bi } from "../i18n";
import { inspectorStore } from "../store/inspector";
import { sessionStore } from "../store/session";
import {
  Button,
  Icon,
  IconButton,
  LiveDot,
  Menu,
  MenuItem,
  MenuSeparator,
} from "../ui";

export function TopBar(props: {
  onOpenPathDialog: () => void;
  onOpenPlugins: () => void;
  onOpenSettings: () => void;
  onRenameActiveSession: () => void;
}) {
  const isMac = platform.os === "macos";

  const leadingInset = () => {
    if (!sessionStore.sidebarOpen() && isMac) {
      return Math.max(titleBar().left + 10, 82);
    }
    return 12;
  };

  const trailingInset = () => {
    if (!isMac && titleBar().right > 0) {
      return titleBar().right + 12;
    }
    return 14;
  };

  const connected = () => sessionStore.connection() === "connected";

  const topBarStatus = (): string | null => {
    if (sessionStore.isSwitchingSession()) return bi("Loading…", "加载中…");
    if (sessionStore.isCompacting()) return bi("Compacting…", "压缩中…");
    if (sessionStore.isMutatingHistory()) return bi("Updating…", "更新中…");
    if (sessionStore.isStreaming()) return bi("In progress", "进行中");
    return null;
  };

  return (
    <View
      desktop={{ windowDrag: true }}
      class="h-10 flex-row items-center justify-between gap-3 border-b border-border bg-background"
      style={{
        paddingLeft: leadingInset(),
        paddingRight: trailingInset(),
      }}
    >
      {/* Left: Sidebar toggle (when collapsed) + Active Workspace, Session Name, Branch & Live State */}
      <View class="flex-1 flex-row items-center gap-2">
        <If when={!sessionStore.sidebarOpen()}>
          <IconButton
            icon="panel-left"
            size="sm"
            variant="ghost"
            accessibilityLabel={bi("Show sidebar", "显示侧边栏")}
            tooltip={bi("Show sidebar", "显示侧边栏")}
            tooltipShortcut={isMac ? "⌘B" : "Ctrl+B"}
            desktop={{ windowDrag: false }}
            onPress={() => sessionStore.toggleSidebar()}
          />
        </If>

        <View class="flex-1 flex-row items-center gap-2.5">
          <Text class="truncate text-sm font-semibold text-foreground">
            {sessionStore.workspace()?.name ?? "NSP"}
          </Text>
          <If when={sessionStore.sessionName()}>
            {(name) => (
              <View class="flex-row items-center gap-2">
                <Text class="text-xs text-subtle-foreground">/</Text>
                <Text class="max-w-56 truncate text-xs text-muted-foreground">
                  {name()}
                </Text>
              </View>
            )}
          </If>
          <If when={sessionStore.workspace()?.gitBranch}>
            {(branch) => (
              <View class="flex-row items-center gap-1">
                <Icon name="git-branch" size={12} tone="muted-foreground" />
                <Text class="max-w-32 truncate text-xs text-muted-foreground">
                  {branch()}
                </Text>
              </View>
            )}
          </If>
          <If when={topBarStatus()}>
            {(status) => (
              <View testID="topbar-status" class="flex-row items-center gap-1.5">
                <LiveDot active={false} tone="primary" size={6} />
                <Text class="truncate text-xs text-muted-foreground">
                  {status()}
                </Text>
              </View>
            )}
          </If>
        </View>
      </View>

      {/* Right: Undo/Redo, Overflow Menu & Right Sidebar Collapse Toggle (far right) */}
      <View class="flex-row items-center gap-1" desktop={{ windowDrag: false }}>
        <If when={sessionStore.canUndo()}>
          <IconButton
            icon="rotate-ccw"
            size="sm"
            variant="ghost"
            accessibilityLabel={bi("Undo last turn", "撤销上一轮")}
            tooltip={bi("Undo last turn", "撤销上一轮")}
            tooltipShortcut={isMac ? "⇧⌘U" : "Ctrl+Shift+U"}
            testID="topbar-undo-btn"
            desktop={{ windowDrag: false }}
            onPress={() => void sessionStore.undoLastTurn()}
          />
        </If>

        <If when={sessionStore.canRedo()}>
          <IconButton
            icon="rotate-cw"
            size="sm"
            variant="ghost"
            accessibilityLabel={bi("Redo undone turn", "重做已撤销的轮次")}
            tooltip={bi("Redo undone turn", "重做已撤销的轮次")}
            testID="topbar-redo-btn"
            desktop={{ windowDrag: false }}
            onPress={() => void sessionStore.redoUndo()}
          />
        </If>

        <Menu
          align="end"
          trigger={
            <IconButton
              icon="more-horizontal"
              size="sm"
              variant="ghost"
              accessibilityLabel={bi("Session actions", "会话操作")}
              tooltip={bi("More actions", "更多操作")}
              testID="topbar-more-menu"
              desktop={{ windowDrag: false }}
            />
          }
        >
          <MenuItem
            label={bi("Choose workspace…", "选择工作目录…")}
            icon="folder-open"
            shortcut={isMac ? "⌘O" : "Ctrl+O"}
            onSelect={() => void sessionStore.pickWorkspaceFolder()}
          />
          <MenuItem
            label={bi("Enter workspace path…", "输入工作目录路径…")}
            icon="folder-input"
            onSelect={props.onOpenPathDialog}
          />
          <MenuSeparator />
          <MenuItem
            label={bi("Rename session…", "重命名会话…")}
            icon="pencil"
            disabled={!connected()}
            onSelect={props.onRenameActiveSession}
          />
          <MenuItem
            label={bi("Undo last turn", "撤销上一轮")}
            icon="rotate-ccw"
            shortcut={isMac ? "⇧⌘U" : "Ctrl+Shift+U"}
            disabled={!sessionStore.canUndo()}
            onSelect={() => void sessionStore.undoLastTurn()}
          />
          <If when={sessionStore.canRedo()}>
            <MenuItem
              label={bi("Redo undone turn", "重做已撤销的轮次")}
              icon="rotate-cw"
              onSelect={() => void sessionStore.redoUndo()}
            />
          </If>
          <MenuItem
            label={bi("Compact context", "压缩上下文")}
            icon="layers"
            disabled={!connected() || sessionStore.items().length === 0 || sessionStore.isStreaming()}
            onSelect={() => void sessionStore.compactContext()}
          />
          <MenuItem
            label={bi("Copy last reply", "复制上一条回复")}
            icon="copy"
            disabled={!sessionStore.lastAssistantText()}
            onSelect={() => {
              const txt = sessionStore.lastAssistantText();
              if (txt) void Clipboard.writeText(txt);
            }}
          />
          <MenuSeparator />
          <MenuItem
            label={bi("Reconnect Pi", "重新连接 Pi")}
            icon="refresh-cw"
            onSelect={() => void sessionStore.reconnect()}
          />
          <MenuItem
            label={bi("Plugins…", "插件与技能…")}
            icon="package"
            shortcut={isMac ? "⇧⌘P" : "Ctrl+Shift+P"}
            onSelect={props.onOpenPlugins}
          />
          <MenuItem
            label={bi("Settings…", "设置…")}
            icon="settings"
            shortcut={isMac ? "⌘," : "Ctrl+,"}
            onSelect={props.onOpenSettings}
          />
        </Menu>

        {/* Unified Right Panel toggle (Files · Changes · Artifacts) anchored at the far right */}
        <If
          when={inspectorStore.changeCount() > 0 || inspectorStore.artifactCount() > 0}
          else={
            <IconButton
              icon="panel-right"
              size="sm"
              variant="ghost"
              selected={inspectorStore.open()}
              accessibilityLabel={bi("Toggle right panel", "切换右侧栏")}
              tooltip={
                inspectorStore.open()
                  ? bi("Close right panel", "关闭右侧栏")
                  : bi("Files & Changes", "文件与变更")
              }
              tooltipShortcut={isMac ? "⇧⌘I" : "Ctrl+Shift+I"}
              testID="topbar-inspector-btn"
              desktop={{ windowDrag: false }}
              onPress={() => inspectorStore.togglePanel()}
            />
          }
        >
          <Button
            label={
              inspectorStore.changeCount() > 0
                ? String(inspectorStore.changeCount())
                : String(inspectorStore.artifactCount())
            }
            icon="panel-right"
            size="xs"
            variant={inspectorStore.open() ? "secondary" : "ghost"}
            accessibilityLabel={bi("Toggle right panel", "切换右侧栏")}
            tooltip={
              inspectorStore.open()
                ? bi("Close right panel", "关闭右侧栏")
                : bi("Files, Changes & Artifacts", "文件、变更与成果")
            }
            tooltipShortcut={isMac ? "⇧⌘I" : "Ctrl+Shift+I"}
            testID="topbar-inspector-btn"
            desktop={{ windowDrag: false }}
            onPress={() => inspectorStore.togglePanel()}
          />
        </If>
      </View>
    </View>
  );
}
