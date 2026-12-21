import { computed, platform, Scroll, signal, Text, View, type InputRef } from "nsh";
import { revealPath, titleBar } from "nsh/desktop";
import { bi } from "../i18n";
import {
  formatRelativeTime,
  sessionDisplayTitle,
  type ProjectEntry,
  type SessionEntry,
} from "../pi/types";
import { botStore } from "../store/bot";
import { memoryStore } from "../store/memory";
import { pluginsStore } from "../store/plugins";
import { sessionStore } from "../store/session";
import {
  Button,
  CAPTION_STYLE,
  Collapsible,
  ContextMenu,
  Icon,
  IconButton,
  LiveDot,
  Menu,
  MenuItem,
  MenuSeparator,
  MOTION_CLASSES,
  RowButton,
  SearchField,
  SectionLabel,
  type DotTone,
} from "../ui";

const INITIAL_SESSIONS_PER_PROJECT = 6;
const SESSIONS_PAGE_SIZE = 12;

function SessionRow(props: {
  session: () => SessionEntry;
  chatFocused: boolean;
  statusTone: () => DotTone;
  backgroundRunning: () => boolean;
  onSelectSession?: () => void;
  onRename: (session: SessionEntry) => void;
  onDelete: (session: SessionEntry) => void;
}) {
  const isMac = platform.os === "macos";
  const isLoadedSession = () => sessionStore.isSessionActive(props.session());
  const isActive = () => props.chatFocused && isLoadedSession();
  const isUnfocusedStreaming = () =>
    !props.chatFocused && isLoadedSession() && props.backgroundRunning();
  const bgDispatch = () => botStore.dispatchForSession(props.session().path);
  const isBgRunning = () => bgDispatch()?.status === "running";
  const isBgError = () => bgDispatch()?.status === "error";
  const title = () => sessionDisplayTitle(props.session());
  const timeStamp = () => {
    const s = props.session();
    if (s.isDraft && s.messageCount === 0) return bi("Draft", "草稿");
    return formatRelativeTime(s.modifiedMs);
  };
  const metaText = () => {
    if (isBgRunning()) return bi("Running in background", "后台运行中");
    const parts: string[] = [];
    const ts = timeStamp();
    if (ts) parts.push(ts);
    const count = props.session().messageCount;
    if (count > 0) parts.push(bi(`${count} ${count === 1 ? "msg" : "msgs"}`, `${count} 条消息`));
    if (isBgError() && count === 0) parts.push(bi("Failed", "失败"));
    return parts.join(" · ");
  };

  const contextItems = () => (
    <>
      <MenuItem
        label={bi("Rename session…", "重命名会话…")}
        icon="pencil"
        onSelect={() => props.onRename(props.session())}
      />
      <If when={!props.session().isDraft}>
        <MenuItem
          label={
            isMac
              ? bi("Reveal in Finder", "在访达中显示")
              : bi("Open file location", "打开文件位置")
          }
          icon="external-link"
          onSelect={() => void revealPath(props.session().path)}
        />
        <MenuSeparator />
        <MenuItem
          label={bi("Delete session…", "删除会话…")}
          icon="trash"
          destructive
          onSelect={() => props.onDelete(props.session())}
        />
      </If>
    </>
  );

  return (
    <ContextMenu
      trigger={
        <View
          class="flex-row items-center rounded-md"
          classList={{
            "bg-sidebar-accent": isActive(),
          }}
        >
          <RowButton
            variant="ghost"
            selected={isActive()}
            accessibilityLabel={`Open session ${title()}`}
            testID={`session-row-${props.session().id}`}
            class={`flex-1 rounded-md py-1.5 pl-2.5 hover:bg-sidebar-accent selected:bg-sidebar-accent ${isActive() ? "pr-1" : "pr-2.5"}`}
            onPress={() => {
              props.onSelectSession?.();
              void sessionStore.switchSession(props.session());
            }}
          >
            <View class="w-full flex-row items-start gap-2">
              {/* 12pt leading gutter aligned with the project chevron spine */}
              <View class="h-4 w-3 items-center justify-center">
                <If
                  when={isActive()}
                  else={
                    <If
                      when={isBgRunning() || isUnfocusedStreaming()}
                      else={
                        <If when={isBgError()}>
                          <LiveDot active={false} tone="danger" size={6} />
                        </If>
                      }
                    >
                      <LiveDot active={false} tone="primary" size={6} />
                    </If>
                  }
                >
                  <LiveDot
                    active={false}
                    tone={isBgRunning() ? "primary" : props.statusTone()}
                    size={6}
                  />
                </If>
              </View>

              <View class="flex-1 gap-0.5">
                <Text
                  class={`truncate text-xs text-sidebar-foreground ${isActive() ? "font-semibold" : ""}`}
                >
                  {title()}
                </Text>
                <View class="flex-row items-center gap-1.5">
                  <If when={props.session().parentSessionPath}>
                    <Icon name="git-branch" size={10} tone="subtle-foreground" />
                  </If>
                  <Text class="truncate tabular-nums text-subtle-foreground" style={CAPTION_STYLE}>
                    {metaText()}
                  </Text>
                </View>
              </View>
            </View>
          </RowButton>

          {/* Left-click overflow menu on the active session row for quick rename/delete */}
          <If when={isActive()}>
            <View class="pr-1">
              <Menu
                align="end"
                trigger={
                  <IconButton
                    icon="more-horizontal"
                    size="xs"
                    variant="ghost"
                    accessibilityLabel={bi("Active session actions", "当前会话操作")}
                    tooltip={bi("Session actions", "会话操作")}
                    testID="active-session-menu"
                  />
                }
              >
                {contextItems()}
              </Menu>
            </View>
          </If>
        </View>
      }
    >
      {contextItems()}
    </ContextMenu>
  );
}

function ProjectSection(props: {
  project: () => ProjectEntry;
  chatFocused: boolean;
  filterQuery: () => string;
  statusTone: () => DotTone;
  backgroundRunning: () => boolean;
  onSelectSession?: () => void;
  onRenameSession: (session: SessionEntry) => void;
  onDeleteSession: (session: SessionEntry) => void;
}) {
  const isMac = platform.os === "macos";
  const sessionLimit = signal(INITIAL_SESSIONS_PER_PROJECT);

  const isActiveProject = () =>
    props.chatFocused && sessionStore.workspace()?.path === props.project().path;
  const isSearching = () => props.filterQuery().trim().length > 0;
  const isExpanded = () =>
    isSearching() || !!sessionStore.expandedProjects()[props.project().path];

  const allSessions = computed<SessionEntry[]>(() => {
    const project = props.project();
    const list = sessionStore.sessionsForProject(project);
    const q = props.filterQuery().trim().toLowerCase();
    if (!q) return list;
    const projectMatches =
      project.name.toLowerCase().includes(q) || project.path.toLowerCase().includes(q);
    if (projectMatches) return list;
    return list.filter((s) => {
      const name = (s.name ?? "").toLowerCase();
      const first = s.firstMessage.toLowerCase();
      return name.includes(q) || first.includes(q);
    });
  });

  const visibleSessions = computed<SessionEntry[]>(() => {
    const list = allSessions();
    if (isSearching()) return list;
    return list.slice(0, sessionLimit());
  });

  const hiddenCount = () => Math.max(0, allSessions().length - visibleSessions().length);
  const badgeCount = () => {
    if (isSearching()) return allSessions().length;
    return Math.max(props.project().sessionCount, allSessions().length);
  };

  const projectContextItems = () => (
    <>
      <MenuItem
        label={bi("New session", "新建会话")}
        icon="plus"
        onSelect={() => {
          props.onSelectSession?.();
          void sessionStore.newSession(props.project().path);
        }}
      />
      <If when={!isActiveProject()}>
        <MenuItem
          label={bi("Open project", "打开项目")}
          icon="folder-open"
          onSelect={() => {
            props.onSelectSession?.();
            void sessionStore.openWorkspace(props.project().path);
          }}
        />
      </If>
      <MenuItem
        label={bi("Refresh sessions", "刷新会话")}
        icon="refresh-cw"
        onSelect={() => void sessionStore.refreshProjectSessions(props.project().path)}
      />
      <MenuItem
        label={isMac ? bi("Reveal in Finder", "在访达中显示") : bi("Open folder", "打开目录")}
        icon="external-link"
        onSelect={() => void revealPath(props.project().path)}
      />
      <MenuSeparator />
      <MenuItem
        label={bi("Remove from sidebar", "从侧边栏移除")}
        icon="x"
        onSelect={() => void sessionStore.removeProjectFromSidebar(props.project().path)}
      />
    </>
  );

  return (
    <View class="w-full gap-0.5">
      {/* Project header row: chevron, name, session count, and quick '+' new session */}
      <ContextMenu
        trigger={
          <View class="h-8 flex-row items-center rounded-md pr-1">
            <RowButton
              variant="ghost"
              expanded={isExpanded()}
              accessibilityLabel={`Toggle project ${props.project().name}`}
              testID={`project-row-${props.project().name}`}
              class="h-full flex-1 rounded-md pr-1 pl-2 hover:bg-sidebar-accent"
              onPress={() => {
                if (props.project().sessionCount === 0 && !isActiveProject()) {
                  props.onSelectSession?.();
                  void sessionStore.openWorkspace(props.project().path);
                } else {
                  sessionStore.toggleProjectExpanded(props.project().path);
                }
              }}
            >
              <View class="w-full flex-row items-center gap-2">
                <View
                  class={`w-3 items-center justify-center ${MOTION_CLASSES.chevronRotate}`}
                  style={{ transform: [{ rotate: isExpanded() ? "90deg" : "0deg" }] }}
                >
                  <Icon name="chevron-right" size={12} tone="muted-foreground" />
                </View>

                <Text
                  class={`flex-1 truncate text-sm text-sidebar-foreground ${
                    isActiveProject() ? "font-semibold" : ""
                  }`}
                >
                  {props.project().name}
                </Text>

                <If when={!isExpanded() && botStore.hasRunningDispatchInProject(props.project().path)}>
                  <LiveDot active={false} tone="primary" size={6} />
                </If>

                <If when={badgeCount() > 0}>
                  <Text class="tabular-nums text-xs text-subtle-foreground">
                    {String(badgeCount())}
                  </Text>
                </If>
              </View>
            </RowButton>

            <IconButton
              icon="plus"
              size="xs"
              variant="ghost"
              accessibilityLabel={bi(`New session in ${props.project().name}`, `在 ${props.project().name} 中新建会话`)}
              tooltip={bi(`New session in ${props.project().name}`, `在 ${props.project().name} 中新建会话`)}
              testID={`new-session-${props.project().name}`}
              onPress={() => {
                props.onSelectSession?.();
                void sessionStore.newSession(props.project().path);
              }}
            />
          </View>
        }
      >
        {projectContextItems()}
      </ContextMenu>

      {/* Collapsible sessions list under this project */}
      <Collapsible
        open={isExpanded()}
        content={
          <View class="w-full gap-0.5 pb-1">
            <If
              when={visibleSessions().length > 0}
              else={
                <If
                  when={!props.project().sessionsLoaded && props.project().sessionCount > 0}
                  else={
                    <RowButton
                      variant="ghost"
                      accessibilityLabel={`Start first session in ${props.project().name}`}
                      class="h-8 w-full rounded-md pr-2.5 pl-7 hover:bg-sidebar-accent"
                      onPress={() => {
                        props.onSelectSession?.();
                        void sessionStore.newSession(props.project().path);
                      }}
                    >
                      <View class="w-full flex-row items-center justify-between gap-2">
                        <Text class="text-xs text-muted-foreground">
                          {bi("No sessions yet", "暂无会话")}
                        </Text>
                        <Text class="text-subtle-foreground" style={CAPTION_STYLE}>
                          {bi("Start", "开始")}
                        </Text>
                      </View>
                    </RowButton>
                  }
                >
                  <View class="h-8 justify-center pr-2.5 pl-7">
                    <Text class="text-xs text-muted-foreground">
                      {bi("Loading sessions…", "正在加载会话…")}
                    </Text>
                  </View>
                </If>
              }
            >
              <Each of={visibleSessions()} key={(item) => item.path}>
                {(session) => (
                  <SessionRow
                    session={session}
                    chatFocused={props.chatFocused}
                    statusTone={props.statusTone}
                    backgroundRunning={props.backgroundRunning}
                    onSelectSession={props.onSelectSession}
                    onRename={props.onRenameSession}
                    onDelete={props.onDeleteSession}
                  />
                )}
              </Each>

              <If when={hiddenCount() > 0}>
                <RowButton
                  variant="ghost"
                  accessibilityLabel={`Show more sessions in ${props.project().name}`}
                  class="h-8 w-full rounded-md pr-2.5 pl-7 hover:bg-sidebar-accent"
                  onPress={() => sessionLimit.update((n) => n + SESSIONS_PAGE_SIZE)}
                >
                  <Text class="text-xs text-muted-foreground">
                    {bi(
                      `Show ${Math.min(hiddenCount(), SESSIONS_PAGE_SIZE)} more (${hiddenCount()} left)`,
                      `显示更多 ${Math.min(hiddenCount(), SESSIONS_PAGE_SIZE)} 条（剩余 ${hiddenCount()} 条）`,
                    )}
                  </Text>
                </RowButton>
              </If>
            </If>
          </View>
        }
      />
    </View>
  );
}

export function Sidebar(props: {
  pluginsOpen: boolean;
  botOpen: boolean;
  onSelectPlugins: () => void;
  onSelectBot: () => void;
  onReturnToChat: () => void;
  onOpenPathDialog: () => void;
  onOpenSettings: () => void;
  onRenameSession: (session: SessionEntry) => void;
  onDeleteSession: (session: SessionEntry) => void;
  searchInputRef?: (ref: InputRef) => void;
}) {
  const isMac = platform.os === "macos";
  const mod = isMac ? "⌘" : "Ctrl+";

  const statusTone = (): DotTone => {
    const conn = sessionStore.connection();
    if (conn === "error") return "danger";
    if (sessionStore.isCompacting() || sessionStore.isSwitchingSession()) {
      return "primary";
    }
    if (conn === "connecting") return "warning";
    if (conn === "connected") return "success";
    return "muted";
  };

  const backgroundRunning = () =>
    (props.botOpen || props.pluginsOpen) &&
    (sessionStore.isStreaming() || sessionStore.isCompacting());

  const filteredProjects = computed<ProjectEntry[]>(() => {
    const list = sessionStore.projects();
    const q = sessionStore.sidebarFilter().trim().toLowerCase();
    if (!q) return list;
    return list.filter((p) => {
      if (p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q)) {
        return true;
      }
      return sessionStore.sessionsForProject(p).some((s) => {
        const name = (s.name ?? "").toLowerCase();
        const first = s.firstMessage.toLowerCase();
        return name.includes(q) || first.includes(q);
      });
    });
  });

  interface ActiveTaskRow {
    id: string;
    kind: "needs_input" | "running";
    title: string;
    subtitle: string;
    onPress: () => void;
  }

  const activeTasks = computed<ActiveTaskRow[]>(() => {
    const rows: ActiveTaskRow[] = [];
    const extQueue = sessionStore.extensionUiQueue();
    const viewingChat = !props.botOpen && !props.pluginsOpen;
    const getActiveTitle = () => {
      const ws = sessionStore.workspace();
      const activeSess = sessionStore.activeSessionEntry();
      return activeSess
        ? sessionDisplayTitle(activeSess)
        : sessionStore.sessionName()?.trim() || ws?.name || bi("Active session", "当前会话");
    };

    if (extQueue.length > 0) {
      const ws = sessionStore.workspace();
      rows.push({
        id: `ext:${extQueue[0].id}`,
        kind: "needs_input",
        title: getActiveTitle(),
        subtitle: `${ws?.name ? `${ws.name} · ` : ""}${extQueue[0].title}`,
        onPress: () => props.onReturnToChat(),
      });
    } else if (!viewingChat && sessionStore.isStreaming()) {
      const ws = sessionStore.workspace();
      rows.push({
        id: `sess:${sessionStore.activeSessionFile() || ws?.path || "active"}`,
        kind: "running",
        title: getActiveTitle(),
        subtitle: `${ws?.name ? `${ws.name} · ` : ""}${bi("In progress", "进行中")}`,
        onPress: () => props.onReturnToChat(),
      });
    }

    for (const d of botStore.dispatches()) {
      if (d.status !== "running") continue;
      rows.push({
        id: `dispatch:${d.id}`,
        kind: "running",
        title: d.title || d.prompt || d.projectName,
        subtitle: `${d.projectName} · ${bi("Background", "后台运行")}`,
        onPress: () => {
          props.onReturnToChat();
          void sessionStore.openWorkspace(d.projectPath, {
            sessionPath: d.sessionPath || undefined,
            promote: false,
          });
        },
      });
    }

    const botBgRunning =
      botStore.runningTimerId() !== null ||
      memoryStore.dreaming() ||
      (!props.botOpen && botStore.isStreaming());
    if (botBgRunning) {
      rows.push({
        id: "bot:live",
        kind: "running",
        title: "Bot",
        subtitle: memoryStore.dreaming()
          ? bi("Consolidating memory", "记忆整理中")
          : botStore.runningTimerId() !== null
            ? bi("Scheduled task", "定时任务进行中")
            : bi("In progress", "进行中"),
        onPress: () => props.onSelectBot(),
      });
    }

    return rows;
  });

  return (
    <View class="h-full flex-1 bg-sidebar">
      {/* 40pt title row, clear of the macOS traffic lights */}
      <View
        desktop={{ windowDrag: true }}
        class="h-10 flex-row items-center justify-between border-b border-sidebar-border pr-2"
        style={{
          paddingLeft: isMac ? Math.max(titleBar().left + 12, 84) : 16,
        }}
      >
        <Text class="text-base text-sidebar-foreground" style={{ letterSpacing: 3 }}>
          NSP
        </Text>
        <IconButton
          icon="panel-left"
          size="sm"
          variant="ghost"
          accessibilityLabel={bi("Hide sidebar", "隐藏侧边栏")}
          tooltip={bi("Hide sidebar", "隐藏侧边栏")}
          tooltipShortcut={`${mod}B`}
          desktop={{ windowDrag: false }}
          onPress={() => sessionStore.toggleSidebar()}
        />
      </View>

      {/* Always-visible search bar pinned at the top of the sidebar */}
      <View class="px-2.5 pt-2.5 pb-1.5">
        <SearchField
          ref={props.searchInputRef}
          value={sessionStore.sidebarFilter()}
          onChange={(val) => sessionStore.setSidebarFilter(val)}
          placeholder={bi("Search projects & sessions…", "搜索项目和会话…")}
          shortcut={`${mod}K`}
          accessibilityLabel={bi("Filter projects or sessions", "筛选项目或会话")}
          testID="sidebar-filter-input"
        />
      </View>

      {/* Top-level Always-On Bot entry (single cross-project persistent assistant) */}
      <View class="px-2 pb-1">
        <RowButton
          variant="ghost"
          selected={props.botOpen}
          accessibilityLabel={bi("Open Always-On Bot", "打开常驻 Bot")}
          testID="sidebar-bot-btn"
          class="h-9 w-full rounded-md px-2.5 hover:bg-sidebar-accent selected:bg-sidebar-accent"
          onPress={props.onSelectBot}
        >
          <View class="w-full flex-row items-center gap-2">
            <View class="w-3.5 items-center justify-center">
              <Icon
                name="bot"
                size={13}
                tone={props.botOpen ? "sidebar-foreground" : "muted-foreground"}
              />
            </View>
            <Text
              class={`flex-1 truncate text-sm text-sidebar-foreground ${
                props.botOpen ? "font-semibold" : ""
              }`}
            >
              Bot
            </Text>
            <View class="shrink-0 flex-row items-center gap-1.5 pr-0.5">
              <If
                when={
                  botStore.runningTimerId() !== null ||
                  memoryStore.dreaming() ||
                  (!props.botOpen && botStore.isStreaming())
                }
              >
                <LiveDot active={false} tone="primary" size={6} />
              </If>
              <If
                when={
                  botStore.runningTimerId() === null &&
                  !memoryStore.dreaming() &&
                  (props.botOpen || !botStore.isStreaming()) &&
                  botStore.armedTimerCount() > 0
                }
              >
                <LiveDot active={false} tone="success" size={6} />
              </If>
              <If
                when={botStore.unreadCount() > 0}
                else={
                  <If
                    when={botStore.armedTimerCount() > 0}
                    else={
                      <Text class="text-xs text-subtle-foreground">
                        {isMac ? "⇧⌘A" : "Ctrl+Shift+A"}
                      </Text>
                    }
                  >
                    <Text class="tabular-nums text-xs text-subtle-foreground">
                      {String(botStore.armedTimerCount())}
                    </Text>
                  </If>
                }
              >
                <View class="rounded-full bg-primary px-1.5 py-0.5">
                  <Text
                    testID="sidebar-bot-unread"
                    class="tabular-nums text-primary-foreground"
                    style={CAPTION_STYLE}
                  >
                    {String(botStore.unreadCount())}
                  </Text>
                </View>
              </If>
            </View>
          </View>
        </RowButton>
      </View>

      {/* Pinned Parallel Active Tasks strip (only visible when tasks are running or waiting input) */}
      <If when={activeTasks().length > 0}>
        <View testID="sidebar-active-tasks" class="gap-1 px-2 pt-1 pb-1.5">
          <View class="flex-row items-center justify-between px-1.5">
            <Text class="text-muted-foreground" style={CAPTION_STYLE}>
              {bi("Active", "进行中")}
            </Text>
            <Text class="tabular-nums text-subtle-foreground" style={CAPTION_STYLE}>
              {String(activeTasks().length)}
            </Text>
          </View>
          <Each of={activeTasks()} key={(t) => t.id}>
            {(task) => (
              <RowButton
                variant="ghost"
                testID={`sidebar-active-task-${task().kind}`}
                accessibilityLabel={`${task().kind === "needs_input" ? "Needs input" : "Running"}: ${task().title}`}
                class={`w-full rounded-md border px-2.5 py-1.5 ${
                  task().kind === "needs_input"
                    ? "border-warning bg-warning-soft hover:bg-warning-soft"
                    : "border-sidebar-border bg-card hover:bg-sidebar-accent"
                }`}
                onPress={() => task().onPress()}
              >
                <View class="w-full flex-row items-start gap-2">
                  <View class="h-4 w-2.5 shrink-0 items-center justify-center">
                    <LiveDot
                      active={false}
                      tone={task().kind === "needs_input" ? "warning" : "primary"}
                      size={6}
                    />
                  </View>
                  <View class="min-w-0 flex-1 gap-0.5">
                    <View class="flex-row items-center justify-between gap-1.5">
                      <Text class="min-w-0 flex-1 truncate text-xs font-semibold text-sidebar-foreground">
                        {task().title}
                      </Text>
                      <If when={task().kind === "needs_input"}>
                        <Text class="shrink-0 text-[10px] font-semibold text-warning">
                          {bi("Confirm", "待确认")}
                        </Text>
                      </If>
                    </View>
                    <Text class="truncate text-subtle-foreground" style={CAPTION_STYLE}>
                      {task().subtitle}
                    </Text>
                  </View>
                </View>
              </RowButton>
            )}
          </Each>
        </View>
      </If>

      {/* Projects section header with '+' add-project menu */}
      <SectionLabel
        label={bi("Projects", "项目")}
        class="mt-1 px-3.5 pr-2"
        trailing={
          <Menu
            align="end"
            trigger={
              <IconButton
                icon="plus"
                size="xs"
                variant="ghost"
                accessibilityLabel={bi("Add project", "添加项目")}
                tooltip={bi("Add project", "添加项目")}
                testID="add-project-btn"
              />
            }
          >
            <MenuItem
              label={bi("Choose folder…", "选择文件夹…")}
              icon="folder-open"
              shortcut={`${mod}O`}
              onSelect={() => void sessionStore.pickWorkspaceFolder()}
            />
            <MenuItem
              label={bi("Enter path…", "输入路径…")}
              icon="folder-input"
              onSelect={props.onOpenPathDialog}
            />
            <MenuSeparator />
            <MenuItem
              label={bi("Refresh sessions", "刷新会话")}
              icon="refresh-cw"
              onSelect={() => void sessionStore.refreshProjects()}
            />
          </Menu>
        }
      />

      {/* Full-height Projects + Sessions tree */}
      <Scroll fadingEdgeLength={{ start: 8, end: 8 }} class="flex-1">
        <View class="gap-1 px-2 pb-3">
          <If
            when={filteredProjects().length > 0}
            else={
              <View class="mx-0.5 mt-1 gap-3 rounded-lg border border-sidebar-border bg-card p-3.5">
                <Text class="text-xs text-muted-foreground">
                  {sessionStore.sidebarFilter().trim().length > 0
                    ? bi("No matching projects or sessions.", "没有匹配的项目或会话。")
                    : bi("No projects added yet.", "尚未添加项目。")}
                </Text>
                <If
                  when={sessionStore.sidebarFilter().trim().length > 0}
                  else={
                    <View class="flex-row flex-wrap items-center gap-1.5">
                      <Button
                        label={bi("Choose folder…", "选择文件夹…")}
                        icon="folder-open"
                        size="xs"
                        variant="secondary"
                        testID="sidebar-empty-choose-folder"
                        onPress={() => void sessionStore.pickWorkspaceFolder()}
                      />
                      <Button
                        label={bi("Enter path…", "输入路径…")}
                        icon="folder-input"
                        size="xs"
                        variant="secondary"
                        testID="sidebar-empty-enter-path"
                        onPress={props.onOpenPathDialog}
                      />
                    </View>
                  }
                >
                  <View class="flex-row items-center">
                    <Button
                      label={bi("Clear filter", "清除筛选")}
                      size="xs"
                      variant="secondary"
                      testID="clear-sidebar-filter-btn"
                      onPress={() => sessionStore.sidebarFilter.set("")}
                    />
                  </View>
                </If>
              </View>
            }
          >
            <Each of={filteredProjects()} key={(item) => item.path}>
              {(project) => (
                <ProjectSection
                  project={project}
                  chatFocused={!props.botOpen && !props.pluginsOpen}
                  filterQuery={() => sessionStore.sidebarFilter()}
                  statusTone={statusTone}
                  backgroundRunning={backgroundRunning}
                  onSelectSession={props.onReturnToChat}
                  onRenameSession={props.onRenameSession}
                  onDeleteSession={props.onDeleteSession}
                />
              )}
            </Each>
          </If>
        </View>
      </Scroll>

      {/* Footer: Plugins marketplace and Settings entries */}
      <View class="gap-0.5 border-t border-sidebar-border p-2">
        <RowButton
          variant="ghost"
          selected={props.pluginsOpen}
          accessibilityLabel={bi("Open Pi plugins marketplace", "打开 Pi 插件与技能市场")}
          testID="sidebar-plugins-btn"
          class="h-9 w-full rounded-md px-2.5 hover:bg-sidebar-accent selected:bg-sidebar-accent"
          onPress={props.onSelectPlugins}
        >
          <View class="w-full flex-row items-center gap-2">
            <View class="w-3.5 items-center justify-center">
              <Icon
                name="package"
                size={13}
                tone={props.pluginsOpen ? "sidebar-foreground" : "muted-foreground"}
              />
            </View>
            <Text
              class={`flex-1 truncate text-sm text-sidebar-foreground ${
                props.pluginsOpen ? "font-semibold" : ""
              }`}
            >
              {bi("Plugins", "插件")}
            </Text>
            <If
              when={pluginsStore.installed().length > 0}
              else={
                <Text class="pr-0.5 text-xs text-subtle-foreground">
                  {isMac ? "⇧⌘P" : "Ctrl+Shift+P"}
                </Text>
              }
            >
              <Text class="pr-0.5 tabular-nums text-xs text-subtle-foreground">
                {String(pluginsStore.installed().length)}
              </Text>
            </If>
          </View>
        </RowButton>

        <RowButton
          variant="ghost"
          accessibilityLabel={bi("Open settings", "打开设置")}
          testID="sidebar-settings-btn"
          class="h-9 w-full rounded-md px-2.5 hover:bg-sidebar-accent"
          onPress={props.onOpenSettings}
        >
          <View class="w-full flex-row items-center gap-2">
            <View class="w-3.5 items-center justify-center">
              <Icon name="settings" size={13} tone="muted-foreground" />
            </View>
            <Text class="flex-1 truncate text-sm text-sidebar-foreground">
              {bi("Settings", "设置")}
            </Text>
            <Text class="pr-0.5 text-xs text-subtle-foreground">{`${mod},`}</Text>
          </View>
        </RowButton>
      </View>
    </View>
  );
}
