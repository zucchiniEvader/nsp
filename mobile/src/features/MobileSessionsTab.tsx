import { safeArea, Scroll, signal, Text, View } from "nsh";
import { createNavStack, Input, NavPage, NavStack, Sheet } from "nsh/base";
import { Haptics, isAvailable as mobileAvailable } from "nsh/mobile";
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
import { bi } from "../i18n";
import { mobileSync, type MobileSessionRow } from "../store/mobileSync";
import { MobileChatView } from "./MobileChatView";
import { ConnectionPill, MobileDisconnectedState } from "./MobileConnectCard";

type SessionsRoute = { screen: "list" } | { screen: "chat"; key: string };

function hapticLight(): void {
  if (mobileAvailable) {
    try {
      Haptics.impact("light");
    } catch {
      // Ignore
    }
  }
}

function formatRelativeMs(ms: number): string {
  if (!ms || !Number.isFinite(ms)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return bi("Just now", "刚刚");
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return bi(`${diffMin}m`, `${diffMin}分钟`);
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return bi(`${diffHr}h`, `${diffHr}小时`);
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 14) return bi(`${diffDay}d`, `${diffDay}天`);
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function sessionDisplayTitle(row: MobileSessionRow): string {
  if (row.session.name?.trim()) return row.session.name.trim();
  if (row.session.firstMessage?.trim()) {
    return row.session.firstMessage.replace(/\s+/g, " ").trim().slice(0, 72);
  }
  return row.session.isDraft ? bi("New session", "新会话") : bi("Untitled session", "未命名会话");
}

export function MobileSessionsTab(props: {
  onOpenPairSheet: () => void;
  onOpenSettings: () => void;
  onChatDetailChange: (inDetail: boolean) => void;
}) {
  const stack = createNavStack<SessionsRoute>([{ screen: "list" }]);
  const newSessionSheetOpen = signal(false);
  const newProjectPathDraft = signal("");
  const addingProject = signal(false);
  const collapsedProjects = signal<Record<string, boolean>>({});

  const openSessionChat = async (row: MobileSessionRow) => {
    hapticLight();
    stack.push({ screen: "chat", key: row.key });
    props.onChatDetailChange(true);
    if (!row.isActive) {
      await mobileSync.openSession(row.project.path, row.session.path);
    }
  };

  const startNewInProject = async (projectPath: string) => {
    hapticLight();
    newSessionSheetOpen.set(false);
    stack.push({ screen: "chat", key: `new-${projectPath}-${Date.now()}` });
    props.onChatDetailChange(true);
    await mobileSync.newSession(projectPath);
  };

  const addHostProject = async () => {
    const p = newProjectPathDraft().trim();
    if (!p) return;
    addingProject.set(true);
    try {
      const ok = await mobileSync.addProjectPath(p);
      if (ok) {
        newProjectPathDraft.set("");
        newSessionSheetOpen.set(false);
        stack.push({ screen: "chat", key: `proj-${p}-${Date.now()}` });
        props.onChatDetailChange(true);
      }
    } finally {
      addingProject.set(false);
    }
  };

  return (
    <View class="flex-1 bg-background" testID="mobile-sessions-tab">
      <NavStack
        state={stack}
        class="flex-1"
        onChange={({ routes }) => {
          props.onChatDetailChange(routes.length > 1);
        }}
      >
        {(route) =>
          route.screen === "chat" ? (
            <NavPage headerVisible={false} hidesBottomBarWhenPushed>
              <MobileChatView
                onBack={() => {
                  stack.pop();
                  props.onChatDetailChange(false);
                }}
              />
            </NavPage>
          ) : (
            <NavPage headerVisible={false}>
              <View
                class="flex-1 bg-background"
                style={{ paddingTop: safeArea().top }}
              >
                {/* Top Header */}
                <View class="gap-2.5 border-b border-border bg-background px-4 pb-3 pt-2">
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="shrink-0 text-lg font-semibold text-foreground">
                      {bi("Sessions", "会话")}
                    </Text>
                    <View class="min-w-0 flex-1 flex-row items-center justify-end gap-1.5 overflow-hidden">
                      <ConnectionPill
                        onPress={() =>
                          mobileSync.activeHost()
                            ? props.onOpenSettings()
                            : props.onOpenPairSheet()
                        }
                      />
                      <If when={mobileSync.isConnected()}>
                        <View class="shrink-0">
                          <IconButton
                            icon="plus"
                            size="sm"
                            variant="primary"
                            accessibilityLabel={bi("New session", "新建会话")}
                            testID="mobile-new-session-btn"
                            onPress={() => {
                              hapticLight();
                              newSessionSheetOpen.set(true);
                            }}
                          />
                        </View>
                      </If>
                    </View>
                  </View>

                  <If when={mobileSync.isConnected()}>
                    <View class="gap-2">
                      {/* Search + Recent/Projects switch row */}
                      <View class="flex-row items-center gap-2">
                        <View class="h-9 min-w-0 flex-1 flex-row items-center gap-2 overflow-hidden rounded-lg border border-input bg-card px-2.5">
                          <Icon name="search" size={14} tone="muted-foreground" />
                          <Input
                            value={mobileSync.sessionSearch()}
                            onChange={({ value: v }) => mobileSync.sessionSearch.set(v)}
                            placeholder={bi("Search sessions…", "搜索会话…")}
                            testID="mobile-sessions-search-input"
                            class="min-w-0 flex-1 text-xs text-foreground"
                          />
                          <If when={mobileSync.sessionSearch().length > 0}>
                            <IconButton
                              icon="x"
                              size="xs"
                              variant="ghost"
                              accessibilityLabel={bi("Clear search", "清空搜索")}
                              onPress={() => mobileSync.sessionSearch.set("")}
                            />
                          </If>
                        </View>
                        <SegmentedGroup class="w-36 shrink-0">
                          <SegmentedItem
                            label={bi("Recent", "最近")}
                            selected={mobileSync.sessionsViewMode() === "recent"}
                            testID="mobile-sessions-mode-recent"
                            onSelect={() => mobileSync.sessionsViewMode.set("recent")}
                          />
                          <SegmentedItem
                            label={bi("Projects", "项目")}
                            selected={mobileSync.sessionsViewMode() === "projects"}
                            testID="mobile-sessions-mode-projects"
                            onSelect={() => mobileSync.sessionsViewMode.set("projects")}
                          />
                        </SegmentedGroup>
                      </View>

                      {/* Horizontal Project Filter Pills (in Recent mode) */}
                      <If
                        when={
                          mobileSync.sessionsViewMode() === "recent" &&
                          mobileSync.projects().length > 0
                        }
                      >
                        <Scroll horizontal>
                          <View class="flex-row items-center gap-1.5 py-0.5">
                            <ProjectFilterChip
                              label={bi("All", "全部")}
                              count={mobileSync.allSessionRows().length}
                              selected={mobileSync.selectedProjectFilter() === "all"}
                              onPress={() => mobileSync.selectedProjectFilter.set("all")}
                            />
                            <Each of={mobileSync.projects()} key={(p) => p.path}>
                              {(proj) => (
                                <ProjectFilterChip
                                  label={proj().name}
                                  count={proj().sessions.length}
                                  selected={mobileSync.selectedProjectFilter() === proj().path}
                                  onPress={() =>
                                    mobileSync.selectedProjectFilter.set(proj().path)
                                  }
                                />
                              )}
                            </Each>
                          </View>
                        </Scroll>
                      </If>
                    </View>
                  </If>
                </View>

                {/* Body */}
                <If
                  when={mobileSync.isConnected()}
                  else={<MobileDisconnectedState onOpenPairSheet={props.onOpenPairSheet} />}
                >
                  <Scroll
                    refreshing={mobileSync.refreshing()}
                    onRefresh={() => void mobileSync.refreshAll()}
                    class="min-h-0 flex-1 px-4"
                  >
                    <View class="gap-2.5 py-3.5">
                      {/* Empty state when Desktop has no projects added */}
                      <If when={mobileSync.projects().length === 0}>
                        <View class="items-center gap-2.5 rounded-xl border border-border bg-card p-6">
                          <Icon name="folder" size={24} tone="muted-foreground" />
                          <Text class="text-sm font-semibold text-foreground">
                            {bi("No projects added yet", "尚未添加项目目录")}
                          </Text>
                          <Text class="text-center text-xs leading-5 text-muted-foreground">
                            {bi(
                              "Add a workspace folder on Desktop NSP or enter a host path below to begin.",
                              "在桌面端 NSP 添加工作目录，或点击下方直接输入宿主机目录路径。",
                            )}
                          </Text>
                          <Button
                            label={bi("Add Host Project Path", "添加宿主机项目路径")}
                            icon="plus"
                            size="sm"
                            variant="primary"
                            onPress={() => newSessionSheetOpen.set(true)}
                          />
                        </View>
                      </If>

                      {/* Mode A: Recent Sessions-first list (running & waiting pinned to top) */}
                      <If
                        when={
                          mobileSync.sessionsViewMode() === "recent" &&
                          mobileSync.projects().length > 0
                        }
                      >
                        <If when={mobileSync.filteredSessionRows().length === 0}>
                          <View class="items-center gap-2 rounded-xl border border-border bg-card p-5">
                            <Text class="text-xs text-muted-foreground">
                              {bi("No matching sessions.", "没有匹配的会话。")}
                            </Text>
                          </View>
                        </If>

                        <Each of={mobileSync.filteredSessionRows()} key={(r) => r.key}>
                          {(row) => (
                            <MobileSessionCard
                              row={row()}
                              onPress={() => void openSessionChat(row())}
                            />
                          )}
                        </Each>
                      </If>

                      {/* Mode B: Grouped by Project */}
                      <If
                        when={
                          mobileSync.sessionsViewMode() === "projects" &&
                          mobileSync.projects().length > 0
                        }
                      >
                        <Each of={mobileSync.projects()} key={(p) => p.path}>
                          {(proj) => {
                            const collapsed = () => Boolean(collapsedProjects()[proj().path]);
                            const rowsForProj = () =>
                              mobileSync
                                .allSessionRows()
                                .filter((r) => r.project.path === proj().path);
                            return (
                              <View class="overflow-hidden rounded-xl border border-border bg-card">
                                <View class="flex-row items-center justify-between gap-2 bg-surface-subtle px-3.5 py-2.5">
                                  <View
                                    role="button"
                                    onPress={() =>
                                      collapsedProjects.update((prev) => ({
                                        ...prev,
                                        [proj().path]: !prev[proj().path],
                                      }))
                                    }
                                    class="min-w-0 flex-1 flex-row items-center gap-2 overflow-hidden"
                                  >
                                    <Icon
                                      name={collapsed() ? "chevron-right" : "chevron-down"}
                                      size={14}
                                      tone="muted-foreground"
                                    />
                                    <Icon name="folder" size={14} tone="foreground" />
                                    <Text
                                      class="min-w-0 shrink truncate text-sm font-semibold text-foreground"
                                      style={{ numberOfLines: 1 }}
                                    >
                                      {proj().name}
                                    </Text>
                                    <If when={proj().gitBranch}>
                                      {(br) => <Badge label={br()} tone="neutral" />}
                                    </If>
                                  </View>
                                  <IconButton
                                    icon="plus"
                                    size="xs"
                                    variant="secondary"
                                    accessibilityLabel={bi("New session in project", "在此项目新建会话")}
                                    onPress={() => void startNewInProject(proj().path)}
                                  />
                                </View>

                                <If when={!collapsed()}>
                                  <View class="gap-0 border-t border-border">
                                    <If when={rowsForProj().length === 0}>
                                      <View class="px-3.5 py-3">
                                        <Text class="text-xs text-muted-foreground">
                                          {bi("No sessions yet — tap + to start one.", "暂无会话，点击右上角 + 开始。")}
                                        </Text>
                                      </View>
                                    </If>
                                    <Each of={rowsForProj()} key={(r) => r.key}>
                                      {(row) => (
                                        <View
                                          role="button"
                                          onPress={() => void openSessionChat(row())}
                                          class="flex-row items-center justify-between gap-2 border-b border-border px-3.5 py-3 last:border-b-0 active:bg-accent"
                                        >
                                          <View class="min-w-0 flex-1 gap-0.5">
                                            <View class="flex-row items-center gap-1.5">
                                              <If when={row().isWaitingApproval || row().isRunning || row().isActive}>
                                                <LiveDot
                                                  active={row().isRunning}
                                                  tone={
                                                    row().isWaitingApproval
                                                      ? "warning"
                                                      : row().isRunning
                                                        ? "primary"
                                                        : "success"
                                                  }
                                                  size={6}
                                                />
                                              </If>
                                              <Text class="flex-1 truncate text-sm font-medium text-foreground">
                                                {sessionDisplayTitle(row())}
                                              </Text>
                                            </View>
                                            <Text class="text-xs text-subtle-foreground">
                                              {`${row().session.messageCount} ${bi("msgs", "条消息")} · ${formatRelativeMs(row().session.modifiedMs)}`}
                                            </Text>
                                          </View>
                                          <Icon name="chevron-right" size={14} tone="subtle-foreground" />
                                        </View>
                                      )}
                                    </Each>
                                  </View>
                                </If>
                              </View>
                            );
                          }}
                        </Each>
                      </If>
                    </View>
                  </Scroll>
                </If>
              </View>
            </NavPage>
          )
        }
      </NavStack>

      {/* New Session Project Picker Sheet */}
      <Sheet
        open={newSessionSheetOpen()}
        onOpenChange={({ open }) => newSessionSheetOpen.set(open)}
        side="bottom"
        closeOnSwipe
        grabber
        grabberClass="my-2 h-1 w-10 self-center rounded-full bg-border-strong"
        detents={["medium", "large"]}
        popupClass="rounded-t-2xl border-t border-border bg-popover"
        backdropClass="bg-scrim"
        testID="mobile-new-session-sheet"
      >
        <View
          class="flex-1 gap-3 px-4 pt-1"
          style={{ paddingBottom: Math.max(18, safeArea().bottom + 10) }}
        >
          <View class="flex-row items-center justify-between">
            <Text class="text-base font-semibold text-foreground">
              {bi("Start New Session", "选择项目并新建会话")}
            </Text>
            <IconButton
              icon="x"
              size="sm"
              variant="ghost"
              accessibilityLabel={bi("Close", "关闭")}
              onPress={() => newSessionSheetOpen.set(false)}
            />
          </View>

          <Scroll class="min-h-0 flex-1">
            <View class="gap-2 pb-4">
              <Each of={mobileSync.projects()} key={(p) => p.path}>
                {(proj) => (
                  <View
                    role="button"
                    onPress={() => void startNewInProject(proj().path)}
                    class="flex-row items-center justify-between gap-2 rounded-xl border border-border bg-card px-3.5 py-3 active:bg-accent"
                  >
                    <View class="min-w-0 flex-1 gap-0.5">
                      <View class="flex-row items-center gap-2">
                        <Icon name="folder" size={15} tone="foreground" />
                        <Text class="truncate text-sm font-semibold text-foreground">
                          {proj().name}
                        </Text>
                        <If when={proj().gitBranch}>
                          {(br) => <Badge label={br()} tone="neutral" />}
                        </If>
                      </View>
                      <Text class="truncate font-mono text-xs text-muted-foreground">
                        {proj().path}
                      </Text>
                    </View>
                    <Icon name="plus" size={15} tone="muted-foreground" />
                  </View>
                )}
              </Each>

              {/* Optional remote host folder path addition */}
              <View class="mt-2 gap-2 rounded-xl border border-border bg-surface-subtle p-3">
                <Text class="text-muted-foreground" style={CAPTION_STYLE}>
                  {bi("Or add a directory on host", "或添加宿主机上的项目目录")}
                </Text>
                <View class="flex-row items-center gap-2">
                  <Input
                    value={newProjectPathDraft()}
                    onChange={({ value: v }) => newProjectPathDraft.set(v)}
                    placeholder="~/projects/my-app"
                    autoCapitalize="none"
                    class="h-10 flex-1 rounded-lg border border-input bg-card px-3 font-mono text-xs text-foreground"
                  />
                  <Button
                    label={addingProject() ? bi("Adding…", "添加中…") : bi("Add", "添加")}
                    size="sm"
                    variant="primary"
                    disabled={addingProject() || !newProjectPathDraft().trim()}
                    onPress={() => void addHostProject()}
                  />
                </View>
              </View>
            </View>
          </Scroll>
        </View>
      </Sheet>
    </View>
  );
}

function ProjectFilterChip(props: {
  label: string;
  count: number;
  selected: boolean;
  onPress: () => void;
}) {
  return (
    <View
      role="button"
      onPress={() => {
        if (mobileAvailable) {
          try {
            Haptics.selection();
          } catch {
            // Ignore
          }
        }
        props.onPress();
      }}
      class={`h-8 flex-row items-center gap-1.5 rounded-full border px-3 ${
        props.selected
          ? "border-primary bg-primary"
          : "border-border bg-card active:bg-accent"
      }`}
    >
      <Text
        class={`text-xs font-medium ${
          props.selected ? "text-primary-foreground" : "text-foreground"
        }`}
      >
        {props.label}
      </Text>
      <Text
        class={`text-[11px] ${
          props.selected ? "text-primary-foreground/75" : "text-subtle-foreground"
        }`}
      >
        {String(props.count)}
      </Text>
    </View>
  );
}

function MobileSessionCard(props: { row: MobileSessionRow; onPress: () => void }) {
  const r = () => props.row;

  return (
    <View
      role="button"
      testID={`mobile-session-card-${r().session.id}`}
      onPress={props.onPress}
      class={`gap-2 rounded-xl border p-3.5 active:bg-accent ${
        r().isWaitingApproval
          ? "border-warning bg-card"
          : r().isActive
            ? "border-border-strong bg-card"
            : "border-border bg-card"
      }`}
    >
      <View class="flex-row items-start justify-between gap-2">
        <View class="min-w-0 flex-1 flex-row items-center gap-2 overflow-hidden">
          <If when={r().isWaitingApproval || r().isRunning || r().isActive}>
            <LiveDot
              active={r().isRunning}
              tone={
                r().isWaitingApproval
                  ? "warning"
                  : r().isRunning
                    ? "primary"
                    : "success"
              }
              size={7}
            />
          </If>
          <Text
            class="min-w-0 flex-1 truncate text-sm font-semibold text-foreground"
            style={{ numberOfLines: 1 }}
          >
            {sessionDisplayTitle(r())}
          </Text>
        </View>
        <Text class="shrink-0 text-xs text-subtle-foreground">
          {formatRelativeMs(r().session.modifiedMs)}
        </Text>
      </View>

      <View class="flex-row flex-wrap items-center gap-1.5">
        <Badge label={r().project.name} tone="neutral" />
        <If when={r().project.gitBranch}>
          {(br) => (
            <View class="flex-row items-center gap-1 rounded-md bg-surface-subtle px-1.5 py-0.5">
              <Icon name="git-branch" size={11} tone="muted-foreground" />
              <Text class="font-mono text-[11px] text-muted-foreground">{br()}</Text>
            </View>
          )}
        </If>
        <If when={r().isWaitingApproval}>
          <Badge label={bi("Needs input", "等待确认")} tone="warning" />
        </If>
        <If when={!r().isWaitingApproval && r().isRunning}>
          <Badge label={bi("Running", "运行中")} tone="info" />
        </If>
        <If when={r().isActive && !r().isRunning && !r().isWaitingApproval}>
          <Badge label={bi("Active on Desktop", "桌面当前")} tone="success" />
        </If>
        <Text class="ml-auto text-[11px] text-subtle-foreground">
          {r().session.isDraft
            ? bi("Draft", "草稿")
            : bi(`${r().session.messageCount} msgs`, `${r().session.messageCount} 条消息`)}
        </Text>
      </View>
    </View>
  );
}
