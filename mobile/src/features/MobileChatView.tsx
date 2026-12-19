import {
  Clipboard,
  effect,
  Keyboard,
  keyboardFrame,
  safeArea,
  Scroll,
  signal,
  Text,
  View,
  type ScrollRef,
} from "nsh";
import { Input, Sheet } from "nsh/base";
import { Haptics, isAvailable as mobileAvailable } from "nsh/mobile";
import {
  formatModelName,
  modelKey,
  type AssistantMessageItem,
  type ExtensionUiRequest,
  type TranscriptItem,
} from "../../../src/pi/types";
import {
  Badge,
  Button,
  CAPTION_STYLE,
  Icon,
  IconButton,
  LiveDot,
  MarkdownView,
  SegmentedGroup,
  SegmentedItem,
} from "../../../src/ui";
import { bi } from "../i18n";
import { mobileSync } from "../store/mobileSync";

function hapticSelection(): void {
  if (mobileAvailable) {
    try {
      Haptics.selection();
    } catch {
      // Ignore
    }
  }
}

function hapticLight(): void {
  if (mobileAvailable) {
    try {
      Haptics.impact("light");
    } catch {
      // Ignore
    }
  }
}

function formatDurationMs(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatTokenShort(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

export function MobileChatView(props: { onBack: () => void }) {
  const expandedTurns = signal<Record<string, boolean>>({});
  const expandedTools = signal<Record<string, boolean>>({});
  const copiedId = signal<string | null>(null);
  const modelSheetOpen = signal(false);
  const actionsSheetOpen = signal(false);
  let scrollRef: ScrollRef | undefined;

  const session = () => mobileSync.session();
  const kbHeight = () => keyboardFrame().height;

  // Auto-scroll smoothly when messages arrive or stream updates.
  effect(() => {
    const items = session().items;
    const last = items[items.length - 1];
    const _tick =
      items.length +
      (last && last.kind === "assistant"
        ? last.text.length + last.toolCalls.length
        : 0);
    void _tick;
    queueMicrotask(() => {
      scrollRef?.scrollToEnd({ animated: false });
    });
  });

  const toggleTurnSteps = (id: string) => {
    hapticSelection();
    expandedTurns.update((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const toggleToolDetail = (id: string) => {
    hapticSelection();
    expandedTools.update((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const copyText = (id: string, text: string) => {
    if (!text.trim()) return;
    void Clipboard.writeText(text);
    copiedId.set(id);
    hapticSelection();
    setTimeout(() => {
      if (copiedId() === id) copiedId.set(null);
    }, 1600);
  };

  const handleSend = async (mode: "auto" | "steer" | "followUp" = "auto") => {
    if (!mobileSync.sessionDraft().trim()) return;
    hapticLight();
    Keyboard.dismiss();
    await mobileSync.sendSessionPrompt(mode);
    queueMicrotask(() => scrollRef?.scrollToEnd({ animated: true }));
  };

  const titleText = () => {
    const s = session();
    if (s.sessionName?.trim()) return s.sessionName.trim();
    const firstUser = s.items.find((i) => i.kind === "user");
    if (firstUser && firstUser.kind === "user") {
      return firstUser.text.replace(/\s+/g, " ").trim().slice(0, 48);
    }
    return bi("New session", "新会话");
  };

  const subtitleText = () => {
    const ws = session().workspace;
    if (!ws) return bi("No project", "未选择项目");
    return ws.gitBranch ? `${ws.name} · ${ws.gitBranch}` : ws.name;
  };

  const currentModelLabel = () => {
    const m = session().currentModel;
    return m ? formatModelName(m) : bi("Select model", "选择模型");
  };

  const thinkingBadgeLabel = (): string | null => {
    const s = session();
    if (s.thinkingLevels.length <= 1) return null;
    const lvl = s.thinkingLevel;
    if (!lvl || lvl === "off") return null;
    switch (lvl) {
      case "minimal":
        return bi("Min", "极低");
      case "low":
        return bi("Low", "低");
      case "medium":
        return bi("Med", "中");
      case "high":
        return bi("High", "高");
      case "xhigh":
        return bi("XHigh", "极高");
      case "max":
        return bi("Max", "最大");
      default:
        return lvl;
    }
  };

  return (
    <View
      testID="mobile-chat-view"
      class="flex-1 bg-background"
      style={{ paddingTop: safeArea().top }}
    >
      {/* Clean iOS Navigation Header */}
      <View class="min-h-12 flex-row items-center gap-2 border-b border-border bg-background px-2.5 py-2">
        <View class="shrink-0">
          <IconButton
            icon="arrow-left"
            size="md"
            variant="ghost"
            accessibilityLabel={bi("Back to sessions", "返回会话列表")}
            testID="mobile-chat-back-btn"
            onPress={() => {
              hapticLight();
              props.onBack();
            }}
          />
        </View>

        <View class="min-w-0 flex-1 gap-0.5 overflow-hidden">
          <View class="min-w-0 flex-row items-center gap-1.5 overflow-hidden">
            <LiveDot
              active={session().isStreaming}
              tone={
                session().extensionUiQueue.length > 0
                  ? "warning"
                  : session().isStreaming
                    ? "primary"
                    : session().connection === "connected"
                      ? "success"
                      : "muted"
              }
              size={6}
            />
            <Text
              class="min-w-0 flex-1 truncate text-sm font-semibold text-foreground"
              style={{ numberOfLines: 1 }}
            >
              {titleText()}
            </Text>
          </View>
          <Text
            class="truncate text-xs text-muted-foreground"
            style={{ numberOfLines: 1 }}
          >
            {subtitleText()}
          </Text>
        </View>

        <View class="shrink-0">
          <IconButton
            icon="more-horizontal"
            size="md"
            variant="ghost"
            accessibilityLabel={bi("Session actions", "会话操作")}
            testID="mobile-chat-more-btn"
            onPress={() => {
              hapticSelection();
              actionsSheetOpen.set(true);
            }}
          />
        </View>
      </View>

      {/* Error / loading banners */}
      <If when={session().errorBanner || mobileSync.actionError()}>
        {(err) => (
          <View class="flex-row items-center justify-between gap-2 border-b border-destructive bg-destructive-soft px-4 py-2">
            <Text class="flex-1 text-xs text-destructive">{err()}</Text>
            <IconButton
              icon="x"
              size="xs"
              variant="ghost"
              accessibilityLabel={bi("Dismiss", "关闭")}
              onPress={() => mobileSync.actionError.set(null)}
            />
          </View>
        )}
      </If>

      {/* Transcript Scroll */}
      <Scroll
        ref={(node) => {
          scrollRef = node;
        }}
        keyboardDismissMode="interactive"
        class="min-h-0 flex-1 px-3.5"
      >
        <View class="gap-3 py-4">
          <If when={mobileSync.openingSession() || session().isSwitchingSession}>
            <View class="items-center py-6">
              <Text class="text-xs text-muted-foreground">
                {bi("Syncing session…", "正在同步会话…")}
              </Text>
            </View>
          </If>

          <If
            when={
              !mobileSync.openingSession() &&
              !session().isSwitchingSession &&
              session().items.length === 0
            }
          >
            <View class="items-center gap-2 rounded-xl border border-border bg-card p-5">
              <Icon name="sparkles" size={20} tone="muted-foreground" />
              <Text class="text-sm font-semibold text-foreground">
                {bi("Ready in ", "已就绪 · ") + (session().workspace?.name || "NSP")}
              </Text>
              <Text class="text-center text-xs leading-5 text-muted-foreground">
                {bi(
                  "Messages sent here run live on your Desktop Pi and stay synced in real time.",
                  "在此发送的消息将实时在桌面端 Pi 运行，并与桌面界面保持同步。",
                )}
              </Text>
            </View>
          </If>

          <Each of={session().items} key={(item) => item.id}>
            {(item) => (
              <MobileTranscriptRow
                item={item()}
                stepsExpanded={Boolean(expandedTurns()[item().id])}
                expandedTools={expandedTools()}
                copied={copiedId() === item().id}
                onToggleSteps={() => toggleTurnSteps(item().id)}
                onToggleTool={(tid) => toggleToolDetail(tid)}
                onCopy={(text) => copyText(item().id, text)}
              />
            )}
          </Each>

          {/* Live status indicator while streaming */}
          <If when={session().isStreaming && session().liveActivity}>
            {(activity) => (
              <View class="flex-row items-center gap-2 px-1 py-1">
                <LiveDot active tone="primary" size={6} />
                <Text class="text-xs text-muted-foreground">{activity()}</Text>
              </View>
            )}
          </If>
        </View>
      </Scroll>

      {/* Inline Interactive Extension UI Prompt (`ask_user_question`, `confirm`, `select`, `input`) */}
      <If when={session().extensionUiQueue.length > 0}>
        <MobileExtensionPromptCard prompt={session().extensionUiQueue[0]} />
      </If>

      {/* Queued steer / follow-up pill strip */}
      <If
        when={session().steeringQueue.length > 0 || session().followUpQueue.length > 0}
      >
        <View class="flex-row items-center gap-2 border-t border-border bg-surface-subtle px-4 py-1.5">
          <Icon name="clock" size={12} tone="muted-foreground" />
          <Text class="flex-1 truncate text-xs text-muted-foreground">
            {bi(
              `${session().steeringQueue.length + session().followUpQueue.length} queued message(s)`,
              `${session().steeringQueue.length + session().followUpQueue.length} 条排队消息`,
            )}
          </Text>
        </View>
      </If>

      {/* Keyboard-aware Compact Two-Row Session Composer (matches Desktop NSP) */}
      <View
        class="border-t border-border bg-background px-3 pt-2"
        style={{
          paddingBottom: kbHeight() > 0 ? 6 : Math.max(8, safeArea().bottom - 12),
          marginBottom: kbHeight() > 0 ? kbHeight() : 0,
        }}
      >
        <View class="overflow-hidden rounded-2xl border border-input bg-card">
          <Input
            value={mobileSync.sessionDraft()}
            onChange={({ value: v }) => mobileSync.sessionDraft.set(v)}
            placeholder={
              session().isStreaming
                ? bi("Type to steer or queue…", "输入以引导或排队下一条…")
                : bi("Ask Pi…", "向 Pi 提问…")
            }
            multiline
            testID="mobile-chat-composer-input"
            class="max-h-24 min-h-8 w-full px-3 pb-0.5 pt-2 text-sm text-foreground"
          />

          <View class="flex-row items-center justify-between gap-2 px-2 pb-1.5 pt-0.5">
            {/* Model & Thinking selector inside composer */}
            <View class="min-w-0 flex-1 flex-row items-center overflow-hidden">
              <View
                role="button"
                testID="mobile-chat-model-btn"
                onPress={() => {
                  hapticSelection();
                  modelSheetOpen.set(true);
                }}
                class="h-7 max-w-full shrink flex-row items-center gap-1.5 overflow-hidden rounded-lg px-1.5 active:bg-accent"
              >
                <Icon name="cpu" size={12} tone="muted-foreground" />
                <Text
                  class="min-w-0 shrink truncate text-xs font-medium text-muted-foreground"
                  style={{ numberOfLines: 1 }}
                >
                  {currentModelLabel()}
                </Text>
                <If when={thinkingBadgeLabel()}>
                  {(lvl) => (
                    <View class="shrink-0 flex-row items-center gap-1 rounded-md bg-surface-subtle px-1.5 py-0.5">
                      <Icon name="sparkles" size={10} tone="muted-foreground" />
                      <Text class="text-[11px] font-medium text-muted-foreground">{lvl()}</Text>
                    </View>
                  )}
                </If>
                <Icon name="chevron-down" size={11} tone="subtle-foreground" />
              </View>
            </View>

            <View class="shrink-0 flex-row items-center gap-1.5">
              <If
                when={session().isStreaming}
                else={
                  <IconButton
                    icon="arrow-up"
                    size="sm"
                    variant="primary"
                    disabled={!mobileSync.sessionDraft().trim() || !mobileSync.isConnected()}
                    accessibilityLabel={bi("Send message", "发送消息")}
                    testID="mobile-chat-send-btn"
                    onPress={() => void handleSend("auto")}
                  />
                }
              >
                <If when={mobileSync.sessionDraft().trim().length > 0}>
                  <Button
                    label={bi("Steer", "引导")}
                    size="xs"
                    variant="secondary"
                    onPress={() => void handleSend("steer")}
                  />
                </If>
                <IconButton
                  icon="square"
                  size="sm"
                  variant="danger"
                  accessibilityLabel={bi("Stop run", "停止运行")}
                  testID="mobile-chat-stop-btn"
                  onPress={() => {
                    hapticLight();
                    void mobileSync.abortSession();
                  }}
                />
              </If>
            </View>
          </View>
        </View>
      </View>

      {/* Model & Thinking Bottom Sheet */}
      <Sheet
        open={modelSheetOpen()}
        onOpenChange={({ open }) => modelSheetOpen.set(open)}
        side="bottom"
        closeOnSwipe
        grabber
        grabberClass="my-2 h-1 w-10 self-center rounded-full bg-border-strong"
        detents={["medium", "large"]}
        popupClass="rounded-t-2xl border-t border-border bg-popover"
        backdropClass="bg-scrim"
      >
        <View
          class="flex-1 gap-3 px-4 pt-1"
          style={{ paddingBottom: Math.max(18, safeArea().bottom + 10) }}
        >
          <View class="flex-row items-center justify-between">
            <Text class="text-base font-semibold text-foreground">
              {bi("Model & Thinking", "模型与思考强度")}
            </Text>
            <IconButton
              icon="x"
              size="sm"
              variant="ghost"
              accessibilityLabel={bi("Close", "关闭")}
              onPress={() => modelSheetOpen.set(false)}
            />
          </View>

          {/* Thinking levels */}
          <If when={session().thinkingLevels.length > 1}>
            <View class="gap-1.5">
              <Text class="text-muted-foreground" style={CAPTION_STYLE}>
                {bi("Thinking effort", "思考强度")}
              </Text>
              <SegmentedGroup class="w-full">
                <Each of={session().thinkingLevels.slice(0, 5)} key={(l) => l}>
                  {(lvl) => (
                    <SegmentedItem
                      label={lvl().toUpperCase()}
                      selected={session().thinkingLevel === lvl()}
                      onSelect={() => {
                        hapticSelection();
                        void mobileSync.setThinking(lvl());
                      }}
                    />
                  )}
                </Each>
              </SegmentedGroup>
            </View>
          </If>

          {/* Model list */}
          <View class="min-h-0 flex-1 gap-1.5">
            <Text class="text-muted-foreground" style={CAPTION_STYLE}>
              {bi("Available models", "可用模型")}
            </Text>
            <Scroll class="min-h-0 flex-1">
              <View class="gap-1.5 pb-4">
                <Each of={session().models} key={(m) => modelKey(m.provider, m.id)}>
                  {(m) => {
                    const selected = () =>
                      session().currentModel !== null &&
                      modelKey(session().currentModel!.provider, session().currentModel!.id) ===
                        modelKey(m().provider, m().id);
                    return (
                      <View
                        role="button"
                        onPress={() => {
                          hapticSelection();
                          void mobileSync.setModel(modelKey(m().provider, m().id));
                          modelSheetOpen.set(false);
                        }}
                        class={`flex-row items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5 ${
                          selected()
                            ? "border-primary bg-accent"
                            : "border-border bg-card active:bg-accent"
                        }`}
                      >
                        <View class="min-w-0 flex-1 gap-0.5">
                          <Text class="truncate text-sm font-medium text-foreground">
                            {formatModelName(m())}
                          </Text>
                          <Text class="truncate font-mono text-xs text-muted-foreground">
                            {`${m().provider} · ${m().id}`}
                          </Text>
                        </View>
                        <If when={selected()}>
                          <Icon name="check" size={16} tone="foreground" />
                        </If>
                      </View>
                    );
                  }}
                </Each>
              </View>
            </Scroll>
          </View>
        </View>
      </Sheet>

      {/* Session Actions Bottom Sheet */}
      <Sheet
        open={actionsSheetOpen()}
        onOpenChange={({ open }) => actionsSheetOpen.set(open)}
        side="bottom"
        closeOnSwipe
        grabber
        grabberClass="my-2 h-1 w-10 self-center rounded-full bg-border-strong"
        popupClass="rounded-t-2xl border-t border-border bg-popover"
        backdropClass="bg-scrim"
      >
        <View
          class="gap-2.5 px-4 pt-2"
          style={{ paddingBottom: Math.max(20, safeArea().bottom + 12) }}
        >
          <View class="flex-row items-center justify-between pb-1">
            <Text class="text-base font-semibold text-foreground">
              {bi("Session Info & Actions", "会话信息与操作")}
            </Text>
            <Badge
              label={`${formatTokenShort(session().stats.tokens.total)} tokens`}
              tone="neutral"
            />
          </View>

          <Button
            label={bi("Compact Context", "压缩上下文")}
            icon="layers"
            size="md"
            variant="secondary"
            class="w-full"
            disabled={session().isStreaming || session().items.length === 0}
            onPress={() => {
              actionsSheetOpen.set(false);
              void mobileSync.compactSession();
            }}
          />
          <Button
            label={bi("Undo Last Turn", "撤销上一轮")}
            icon="rotate-ccw"
            size="md"
            variant="secondary"
            class="w-full"
            disabled={!session().canUndo || session().isStreaming}
            onPress={() => {
              actionsSheetOpen.set(false);
              void mobileSync.undoSession();
            }}
          />
          <Button
            label={bi("Refresh Session", "刷新当前会话")}
            icon="refresh-cw"
            size="md"
            variant="outline"
            class="w-full"
            onPress={() => {
              actionsSheetOpen.set(false);
              void mobileSync.refreshAll();
            }}
          />
        </View>
      </Sheet>
    </View>
  );
}

function MobileTranscriptRow(props: {
  item: TranscriptItem;
  stepsExpanded: boolean;
  expandedTools: Record<string, boolean>;
  copied: boolean;
  onToggleSteps: () => void;
  onToggleTool: (toolCallId: string) => void;
  onCopy: (text: string) => void;
}) {
  return (
    <View>
      <If when={props.item.kind === "user"}>
        <View class="items-end">
          <View class="max-w-[86%] rounded-2xl rounded-br-sm bg-primary px-3.5 py-2.5">
            <Text class="text-sm leading-5 text-primary-foreground">
              {props.item.kind === "user" ? props.item.text : ""}
            </Text>
          </View>
        </View>
      </If>

      <If when={props.item.kind === "notice"}>
        <View class="self-center rounded-full border border-border bg-surface-subtle px-3 py-1">
          <Text class="text-xs text-muted-foreground">
            {props.item.kind === "notice"
              ? props.item.detail
                ? `${props.item.title} · ${props.item.detail}`
                : props.item.title
              : ""}
          </Text>
        </View>
      </If>

      <If when={props.item.kind === "assistant"}>
        <MobileAssistantCard
          item={props.item as AssistantMessageItem}
          stepsExpanded={props.stepsExpanded}
          expandedTools={props.expandedTools}
          copied={props.copied}
          onToggleSteps={props.onToggleSteps}
          onToggleTool={props.onToggleTool}
          onCopy={() => props.onCopy(props.item.kind === "assistant" ? props.item.text : "")}
        />
      </If>
    </View>
  );
}

function MobileAssistantCard(props: {
  item: AssistantMessageItem;
  stepsExpanded: boolean;
  expandedTools: Record<string, boolean>;
  copied: boolean;
  onToggleSteps: () => void;
  onToggleTool: (toolCallId: string) => void;
  onCopy: () => void;
}) {
  const hasSteps = () =>
    props.item.thinking.trim().length > 0 || props.item.toolCalls.length > 0;

  const stepsLabel = () => {
    const tc = props.item.toolCalls.length;
    const hasThink = props.item.thinking.trim().length > 0;
    const running = props.item.toolCalls.find(
      (t) => t.status === "running" || t.status === "preparing",
    );
    if (running) {
      return bi(`Running ${running.toolName}…`, `正在执行 ${running.toolName}…`);
    }
    if (tc > 0 && hasThink) {
      return bi(`Thought · ${tc} tool${tc === 1 ? "" : "s"}`, `思考 · ${tc} 次工具调用`);
    }
    if (tc > 0) {
      return bi(`${tc} tool call${tc === 1 ? "" : "s"}`, `${tc} 次工具调用`);
    }
    return props.item.thinkingStreaming ? bi("Thinking…", "思考中…") : bi("Thought process", "思考过程");
  };

  return (
    <View class="gap-2 rounded-xl border border-border bg-card p-3.5">
      {/* Header */}
      <View class="flex-row items-center justify-between gap-2">
        <View class="min-w-0 flex-1 flex-row items-center gap-1.5 overflow-hidden">
          <View class="size-5 shrink-0 items-center justify-center rounded bg-primary">
            <Icon name="pi-mark" size={12} tone="primary-foreground" />
          </View>
          <Text class="shrink-0 text-xs font-semibold text-foreground">Pi</Text>
          <If when={props.item.modelLabel}>
            {(m) => (
              <Text
                class="min-w-0 shrink truncate text-xs text-subtle-foreground"
                style={{ numberOfLines: 1 }}
              >
                {m()}
              </Text>
            )}
          </If>
        </View>
        <If when={props.item.text.trim().length > 0}>
          <View class="shrink-0">
            <IconButton
              icon={props.copied ? "check" : "copy"}
              size="xs"
              variant="ghost"
              accessibilityLabel={bi("Copy response", "复制回复")}
              onPress={props.onCopy}
            />
          </View>
        </If>
      </View>

      {/* Default-collapsed Thinking & Tool Execution accordion */}
      <If when={hasSteps()}>
        <View class="overflow-hidden rounded-lg border border-border bg-surface-subtle">
          <View
            role="button"
            onPress={props.onToggleSteps}
            class="flex-row items-center justify-between gap-2 px-3 py-2 active:bg-accent"
          >
            <View class="min-w-0 flex-1 flex-row items-center gap-1.5 overflow-hidden">
              <Icon
                name={props.stepsExpanded ? "chevron-down" : "chevron-right"}
                size={13}
                tone="muted-foreground"
              />
              <Text
                class="min-w-0 flex-1 truncate text-xs text-muted-foreground"
                style={{ numberOfLines: 1 }}
              >
                {stepsLabel()}
              </Text>
            </View>
            <LiveDot
              active={props.item.toolCalls.some(
                (t) => t.status === "running" || t.status === "preparing",
              )}
              tone={
                props.item.toolCalls.some((t) => t.status === "running" || t.status === "preparing")
                  ? "primary"
                  : props.item.toolCalls.some((t) => t.isError)
                    ? "danger"
                    : "success"
              }
              size={6}
            />
          </View>

          <If when={props.stepsExpanded}>
            <View class="gap-2 border-t border-border px-3 py-2.5">
              <If when={props.item.thinking.trim().length > 0}>
                <View class="gap-1">
                  <Text class="text-muted-foreground" style={CAPTION_STYLE}>
                    {bi("Thinking", "思考")}
                  </Text>
                  <Text class="text-xs leading-4 text-muted-foreground">
                    {props.item.thinking.trim()}
                  </Text>
                </View>
              </If>

              <Each of={props.item.toolCalls} key={(tc) => tc.toolCallId}>
                {(tc) => {
                  const open = () => Boolean(props.expandedTools[tc().toolCallId]);
                  const preview = () =>
                    tc().resultText || tc().partialText || tc().argsRaw || "";
                  return (
                    <View class="rounded-md border border-border bg-card">
                      <View
                        role="button"
                        onPress={() => props.onToggleTool(tc().toolCallId)}
                        class="flex-row items-center justify-between gap-2 px-2.5 py-1.5"
                      >
                        <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
                          <Icon name="wrench" size={12} tone="muted-foreground" />
                          <Text class="flex-1 truncate font-mono text-xs font-medium text-foreground">
                            {tc().toolName}
                          </Text>
                        </View>
                        <View class="flex-row items-center gap-1.5">
                          <If when={tc().durationMs !== null}>
                            <Text class="font-mono text-[11px] text-subtle-foreground">
                              {formatDurationMs(tc().durationMs)}
                            </Text>
                          </If>
                          <LiveDot
                            active={tc().status === "running" || tc().status === "preparing"}
                            tone={
                              tc().status === "error" || tc().isError
                                ? "danger"
                                : tc().status === "success"
                                  ? "success"
                                  : "primary"
                            }
                            size={6}
                          />
                        </View>
                      </View>
                      <If when={open() && preview().trim().length > 0}>
                        <View class="border-t border-border bg-code-bg px-2.5 py-2">
                          <Text class="line-clamp-12 font-mono text-xs leading-4 text-muted-foreground">
                            {preview().trim().slice(0, 1400)}
                          </Text>
                        </View>
                      </If>
                    </View>
                  );
                }}
              </Each>
            </View>
          </If>
        </View>
      </If>

      {/* Final markdown output */}
      <If when={props.item.text.trim().length > 0}>
        <MarkdownView markdown={props.item.text} streaming={props.item.textStreaming} />
      </If>

      {/* Error message */}
      <If when={props.item.errorMessage}>
        {(err) => (
          <View class="rounded-lg border border-destructive bg-destructive-soft px-3 py-2">
            <Text class="text-xs text-destructive">{err()}</Text>
          </View>
        )}
      </If>
    </View>
  );
}

/** Mobile-optimized inline interactive prompt card for Pi's `ask_user_question` / `select` / `confirm` / `input`. */
function MobileExtensionPromptCard(props: { prompt: ExtensionUiRequest }) {
  const initialDraft = props.prompt.method === "editor" ? (props.prompt.prefill ?? "") : "";
  const inputDraft = signal(initialDraft);
  const customMode = signal(false);

  const qCtx = () =>
    props.prompt.method === "select" || props.prompt.method === "input"
      ? props.prompt.questionnaireContext
      : undefined;

  const confirmMessage = () => (props.prompt.method === "confirm" ? props.prompt.message : null);
  const selectOptions = () => (props.prompt.method === "select" ? props.prompt.options : []);
  const inputPlaceholder = () =>
    props.prompt.method === "input" && props.prompt.placeholder
      ? props.prompt.placeholder
      : bi("Type your answer…", "输入你的回答…");

  const respond = (
    payload:
      | { id: string; value: string }
      | { id: string; confirmed: boolean }
      | { id: string; cancelled: true },
  ) => {
    hapticLight();
    void mobileSync.respondExtensionUi(payload);
  };

  return (
    <View
      testID="mobile-extension-prompt-card"
      class="gap-2.5 border-t border-warning bg-warning-soft px-4 py-3"
    >
      <View class="flex-row items-start justify-between gap-2">
        <View class="min-w-0 flex-1 gap-0.5">
          <View class="flex-row items-center gap-1.5">
            <LiveDot tone="warning" size={6} />
            <Text class="text-xs font-semibold text-warning">
              {qCtx()
                ? bi(
                    `Question ${qCtx()!.questionIndex + 1}/${qCtx()!.totalQuestions}`,
                    `问题 ${qCtx()!.questionIndex + 1}/${qCtx()!.totalQuestions}`,
                  )
                : bi("Pi needs your input", "Pi 需要你的确认")}
            </Text>
          </View>
          <Text class="text-sm font-semibold text-foreground">{props.prompt.title}</Text>
          <If when={confirmMessage()}>
            {(m) => <Text class="text-xs leading-4 text-muted-foreground">{m()}</Text>}
          </If>
        </View>
        <IconButton
          icon="x"
          size="xs"
          variant="ghost"
          accessibilityLabel={bi("Cancel prompt", "取消")}
          onPress={() => respond({ id: props.prompt.id, cancelled: true })}
        />
      </View>

      {/* Confirm */}
      <If when={props.prompt.method === "confirm"}>
        <View class="flex-row items-center gap-2">
          <Button
            label={bi("Decline", "拒绝")}
            size="sm"
            variant="outline"
            class="flex-1"
            onPress={() => respond({ id: props.prompt.id, confirmed: false })}
          />
          <Button
            label={bi("Approve", "同意")}
            icon="check"
            size="sm"
            variant="primary"
            class="flex-1"
            onPress={() => respond({ id: props.prompt.id, confirmed: true })}
          />
        </View>
      </If>

      {/* Select options */}
      <If when={props.prompt.method === "select"}>
        <View class="gap-1.5">
          <Each of={selectOptions()} key={(o) => o}>
            {(opt) => (
              <View
                role="button"
                onPress={() => {
                  if (
                    opt().toLowerCase().includes("type something") ||
                    opt().toLowerCase().includes("custom")
                  ) {
                    customMode.set(true);
                  } else {
                    respond({ id: props.prompt.id, value: opt() });
                  }
                }}
                class="min-h-10 justify-center rounded-lg border border-border bg-card px-3.5 py-2 active:bg-accent"
              >
                <Text class="text-xs font-medium text-foreground">{opt()}</Text>
              </View>
            )}
          </Each>
        </View>
      </If>

      {/* Free-text input or custom answer */}
      <If
        when={
          props.prompt.method === "input" ||
          props.prompt.method === "editor" ||
          customMode()
        }
      >
        <View class="flex-row items-center gap-2">
          <Input
            value={inputDraft()}
            onChange={({ value: v }) => inputDraft.set(v)}
            placeholder={inputPlaceholder()}
            class="h-10 flex-1 rounded-lg border border-input bg-card px-3 text-sm text-foreground"
          />
          <Button
            label={bi("Submit", "提交")}
            size="sm"
            variant="primary"
            onPress={() => respond({ id: props.prompt.id, value: inputDraft().trim() })}
          />
        </View>
      </If>
    </View>
  );
}
