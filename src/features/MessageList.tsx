import {
  Clipboard,
  computed,
  createMotion,
  effect,
  Image,
  platform,
  Scroll,
  signal,
  Text,
  View,
  type JSX,
  type ScrollEvent,
  type ScrollRef,
} from "nsh";
import nspMarkIcon from "../../assets/icons/nsp-mark.png";
import { bi, isZh } from "../i18n";
import {
  extractPublishedArtifactRef,
  formatDuration,
  formatModelName,
  formatTokens,
  type AssistantMessageItem,
  type NoticeMessageItem,
  type PublishedArtifactRef,
  type TranscriptItem,
  type UserMessageItem,
} from "../pi/types";
import { artifactsStore } from "../store/artifacts";
import { inspectorStore } from "../store/inspector";
import { sessionStore } from "../store/session";
import {
  Badge,
  Button,
  Caption,
  CAPTION_STYLE,
  Card,
  Collapsible,
  Icon,
  LiveDot,
  MarkdownView,
  MOTION,
  MOTION_CLASSES,
  RowButton,
  type IconName,
} from "../ui";
import { ToolCallCard } from "./ToolCallCard";

function starterPrompts(): { id: string; icon: IconName; title: string; prompt: string }[] {
  return [
    {
      id: "map",
      icon: "folder-open",
      title: bi("Map this codebase", "梳理代码库结构"),
      prompt: bi(
        "Give me a concise architectural overview of this repository and its key entry points.",
        "请为我梳理这个代码库的整体架构和关键入口文件。",
      ),
    },
    {
      id: "review",
      icon: "git-branch",
      title: bi("Review recent changes", "审查近期代码变更"),
      prompt: bi(
        "Inspect recent git status and diffs in this repository and flag any issues or edge cases.",
        "检查仓库当前的 git status 与变更 diff，指出潜在问题或边界情况。",
      ),
    },
    {
      id: "improve",
      icon: "zap",
      title: bi("Find quick improvements", "发现快速改进项"),
      prompt: bi(
        "Scan the project for TODOs, dead code, or reliability issues and list top priorities.",
        "扫描项目中的 TODO、冗余代码或可靠性隐患，并按优先级列出改进建议。",
      ),
    },
  ];
}

/** A message's time stamp. */
function formatStamp(timestamp: number): string {
  const d = new Date(timestamp);
  const h = d.getHours();
  const m = String(d.getMinutes()).padStart(2, "0");
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (isZh()) {
    const clock24 = `${String(h).padStart(2, "0")}:${m}`;
    return sameDay ? `今天 ${clock24}` : `${d.getMonth() + 1}/${d.getDate()} ${clock24}`;
  }
  const clock = `${h % 12 === 0 ? 12 : h % 12}:${m} ${h < 12 ? "AM" : "PM"}`;
  return sameDay ? `Today ${clock}` : `${d.getMonth() + 1}/${d.getDate()} ${clock}`;
}

function MessageEntrance(props: { children?: JSX.Element; class?: string }) {
  const entrance = createMotion({
    enter: {
      keyframes: {
        opacity: [0, 1],
        translateY: [MOTION.distanceSm, 0],
      },
      duration: MOTION.slow,
      easing: MOTION.enterEase,
    },
  });

  return (
    <View class={props.class} style={entrance.style}>
      {props.children}
    </View>
  );
}

function UserBubble(props: { item: () => UserMessageItem }) {
  const entryId = () => props.item().entryId ?? null;
  const canAct = () =>
    Boolean(entryId()) &&
    sessionStore.connection() === "connected" &&
    !sessionStore.isStreaming() &&
    !sessionStore.isCompacting() &&
    !sessionStore.isMutatingHistory();

  const images = () => props.item().images ?? [];

  return (
    <MessageEntrance class="w-full items-end gap-1.5">
      <View selectable class="max-w-[85%] gap-2 rounded-xl border border-border bg-accent px-3.5 py-2.5">
        <If when={images().length > 0}>
          <View testID="user-message-images" class="flex-row flex-wrap gap-2">
            <Each of={images()} key={(img) => img.id}>
              {(img) => (
                <Image
                  src={img().previewUri}
                  accessibilityLabel={img().name}
                  class="rounded-lg border border-border bg-card"
                  style={{ width: 148, height: 100, objectFit: "cover" }}
                />
              )}
            </Each>
          </View>
        </If>
        <If when={props.item().text.trim().length > 0}>
          <Text class="text-sm leading-[22px] text-foreground">
            {props.item().text}
          </Text>
        </If>
      </View>
      <View class="flex-row items-center gap-1.5">
        <Caption>{formatStamp(props.item().timestamp)}</Caption>
        <If when={canAct()}>
          <View class="flex-row items-center gap-0.5">
            <Button
              label={bi("Undo", "撤销")}
              icon="rotate-ccw"
              variant="ghost"
              size="xs"
              tooltip={bi("Undo back to this message (stays in this session)", "回退到此消息之前（保留在当前会话）")}
              testID={`message-undo-${entryId()}`}
              onPress={() => {
                const eid = entryId();
                if (eid) void sessionStore.undoToEntry(eid);
              }}
            />
            <Button
              label={bi("Fork", "分支")}
              icon="git-branch"
              variant="ghost"
              size="xs"
              tooltip={bi("Fork into a new session before this message", "从此消息之前创建新会话分支")}
              testID={`message-fork-${entryId()}`}
              onPress={() => {
                const eid = entryId();
                if (eid) void sessionStore.forkFromEntry(eid);
              }}
            />
          </View>
        </If>
      </View>
    </MessageEntrance>
  );
}

function ThinkingDisclosure(props: {
  item: () => AssistantMessageItem;
  embedded?: boolean;
}) {
  const key = () => `thinking:${props.item().id}`;
  const isStreaming = () => props.item().thinkingStreaming;
  const isOpen = () => {
    const override = sessionStore.expandedCards()[key()];
    if (override !== undefined) return override;
    // Stay collapsed by default during streaming and after settle; expand only on explicit click.
    return false;
  };

  const inner = (
    <Collapsible
      open={isOpen()}
      content={
        <View
          selectable
          class={`border-t border-border ${props.embedded ? "bg-card py-2.5 pr-3 pl-5" : "px-3 py-2.5"}`}
        >
          <Scroll class="max-h-60">
            <Text class="text-xs leading-5 text-muted-foreground">
              {props.item().thinking}
            </Text>
          </Scroll>
        </View>
      }
    >
      <RowButton
        variant="ghost"
        expanded={isOpen()}
        accessibilityLabel="Toggle thought process"
        class={`w-full ${props.embedded ? "h-8 pr-3 pl-5" : "h-9 px-3"}`}
        onPress={() => sessionStore.toggleCardExpanded(key(), isOpen())}
      >
        <View class="w-full flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-2">
            <View
              class={MOTION_CLASSES.chevronRotate}
              style={{ transform: [{ rotate: isOpen() ? "90deg" : "0deg" }] }}
            >
              <Icon name="chevron-right" size={12} tone="muted-foreground" />
            </View>
            <Text class="text-muted-foreground" style={CAPTION_STYLE}>
              {isStreaming() ? bi("Thinking…", "思考中…") : bi("Thought process", "思考过程")}
            </Text>
          </View>
          <If when={isStreaming()}>
            <LiveDot active tone="primary" size={6} />
          </If>
        </View>
      </RowButton>
    </Collapsible>
  );

  return props.embedded ? (
    <View class="border-t border-border bg-surface-subtle">{inner}</View>
  ) : (
    <Card class="overflow-hidden">{inner}</Card>
  );
}

function summarizeIntermediateSteps(item: AssistantMessageItem): string {
  const parts: string[] = [];
  const hasThinking = item.thinking.trim().length > 0;
  const tools = item.toolCalls;
  const activeTool = tools.find((t) => t.status === "running" || t.status === "preparing");

  if (!item.settled) {
    if (activeTool) {
      parts.push(bi(`Running ${activeTool.toolName}…`, `正在执行 ${activeTool.toolName}…`));
    } else if (item.thinkingStreaming) {
      parts.push(bi("Thinking…", "思考中…"));
    } else {
      parts.push(bi("Working…", "处理中…"));
    }
  } else if (hasThinking) {
    parts.push(bi("Thought", "已思考"));
  }

  if (tools.length > 0) {
    const uniqueNames: string[] = [];
    for (const t of tools) {
      if (!uniqueNames.includes(t.toolName)) uniqueNames.push(t.toolName);
    }
    const label = bi(
      `${tools.length} ${tools.length === 1 ? "tool" : "tools"}`,
      `${tools.length} 个工具`,
    );
    const preview = uniqueNames.slice(0, 3).join(", ");
    parts.push(preview ? `${label} (${preview})` : label);
  } else if (item.intermediateTexts.length > 0 && parts.length === 0) {
    parts.push(
      bi(
        `${item.intermediateTexts.length} intermediate ${item.intermediateTexts.length === 1 ? "step" : "steps"}`,
        `${item.intermediateTexts.length} 个中间步骤`,
      ),
    );
  }

  return parts.join(" · ") || bi("Intermediate steps", "执行过程");
}

function IntermediateStepsDisclosure(props: { item: () => AssistantMessageItem }) {
  const key = () => `steps:${props.item().id}`;
  const isOpen = () => {
    const override = sessionStore.expandedCards()[key()];
    if (override !== undefined) return override;
    // Keep intermediate steps collapsed by default even while streaming so long tool chains
    // never push the transcript height down; users can expand on demand at any time.
    return false;
  };

  const hasThinking = () => props.item().thinking.trim().length > 0;
  const hasRunningTool = () =>
    props.item().toolCalls.some((t) => t.status === "running" || t.status === "preparing");
  const isWorking = () =>
    !props.item().settled && (props.item().thinkingStreaming || hasRunningTool());
  const hasError = () => props.item().toolCalls.some((t) => t.isError);
  const totalDurationMs = () => {
    let sum = 0;
    let any = false;
    for (const t of props.item().toolCalls) {
      if (t.durationMs !== null && Number.isFinite(t.durationMs)) {
        sum += t.durationMs;
        any = true;
      }
    }
    return any && sum > 0 ? sum : null;
  };

  return (
    <Card class="overflow-hidden">
      <Collapsible
        open={isOpen()}
        content={
          <View class="w-full">
            <If when={hasThinking()}>
              <ThinkingDisclosure item={props.item} embedded />
            </If>

            <Each of={props.item().intermediateTexts} key={(note, i) => `note-${i}-${note.slice(0, 16)}`}>
              {(note) => (
                <View selectable class="border-t border-border bg-surface-subtle py-2 pr-3 pl-5">
                  <Text class="text-xs leading-5 text-muted-foreground">{note()}</Text>
                </View>
              )}
            </Each>

            <Each of={props.item().toolCalls} key={(t) => t.toolCallId}>
              {(tool) => <ToolCallCard tool={tool} embedded />}
            </Each>
          </View>
        }
      >
        <RowButton
          variant="ghost"
          expanded={isOpen()}
          accessibilityLabel="Toggle intermediate steps"
          testID="toggle-intermediate-steps"
          class="h-9 w-full px-3"
          onPress={() => sessionStore.toggleCardExpanded(key(), isOpen())}
        >
          <View class="w-full flex-row items-center justify-between gap-2.5">
            <View class="flex-1 flex-row items-center gap-2">
              <View
                class={MOTION_CLASSES.chevronRotate}
                style={{ transform: [{ rotate: isOpen() ? "90deg" : "0deg" }] }}
              >
                <Icon name="chevron-right" size={12} tone="muted-foreground" />
              </View>
              <Text class="flex-1 truncate text-xs text-muted-foreground">
                {summarizeIntermediateSteps(props.item())}
              </Text>
            </View>

            <View class="flex-row items-center gap-2">
              <If when={totalDurationMs() !== null}>
                <Text class="text-xs tabular-nums text-subtle-foreground">
                  {formatDuration(totalDurationMs())}
                </Text>
              </If>
              <If
                when={isWorking() || !props.item().settled}
                else={
                  <If when={props.item().toolCalls.length > 0}>
                    <LiveDot tone={hasError() ? "danger" : "success"} size={6} />
                  </If>
                }
              >
                <LiveDot active tone="primary" size={6} />
              </If>
            </View>
          </View>
        </RowButton>
      </Collapsible>
    </Card>
  );
}

function AssistantTurn(props: { item: () => AssistantMessageItem }) {
  const copyKey = () => `reply:${props.item().id}`;
  const isCopied = () => sessionStore.copiedId() === copyKey();
  const hasThinking = () => props.item().thinking.trim().length > 0;
  const hasTools = () => props.item().toolCalls.length > 0;
  const hasIntermediateNotes = () => props.item().intermediateTexts.length > 0;
  const hasGroupedSteps = () => hasTools() || hasIntermediateNotes();
  const hasText = () => props.item().text.trim().length > 0;

  const usageSummary = () => {
    const u = props.item().usage;
    if (!u) return null;
    const total = u.totalTokens ?? u.total ?? u.input + u.output;
    if (!total || total <= 0) return null;
    return `${formatTokens(total)} tokens`;
  };

  const publishedArtifacts = computed<PublishedArtifactRef[]>(() => {
    const out: PublishedArtifactRef[] = [];
    for (const tc of props.item().toolCalls) {
      const ref = extractPublishedArtifactRef(tc);
      if (ref) out.push(ref);
    }
    return out;
  });

  // Find the next user turn's entryId after this assistant reply (or null if this is the latest turn).
  const nextUserEntryId = computed<string | null>(() => {
    const list = sessionStore.items();
    const myId = props.item().id;
    let seenSelf = false;
    for (const entry of list) {
      if (entry.id === myId) {
        seenSelf = true;
        continue;
      }
      if (seenSelf && entry.kind === "user" && entry.entryId) {
        return entry.entryId;
      }
    }
    return null;
  });

  const assistantTurnNumber = computed<number>(() => {
    let n = 0;
    for (const entry of sessionStore.items()) {
      if (entry.kind === "assistant") {
        n += 1;
        if (entry.id === props.item().id) return n;
      }
    }
    return 1;
  });

  const canForkReply = () =>
    sessionStore.canFork() && props.item().settled;

  return (
    <MessageEntrance class="w-full gap-3">
      {/* Who speaks */}
      <View class="flex-row items-center gap-2">
        <View class="size-5 items-center justify-center rounded-sm bg-primary">
          <Icon name="pi-mark" size={11} tone="primary-foreground" />
        </View>
        <Text class="text-sm font-semibold text-foreground">Pi</Text>
      </View>

      {/* Intermediate thinking, pre-tool notes, and tool calls: expanded live, collapsed once settled */}
      <If
        when={hasGroupedSteps()}
        else={
          <If when={hasThinking()}>
            <ThinkingDisclosure item={props.item} />
          </If>
        }
      >
        <IntermediateStepsDisclosure item={props.item} />
      </If>

      {/* Streamed / Final Markdown response */}
      <If when={hasText()}>
        <View>
          <MarkdownView
            markdown={props.item().text}
            streaming={props.item().textStreaming}
          />
        </View>
      </If>

      {/* Published Artifact deliverable cards (clickable even after tool steps collapse) */}
      <If when={publishedArtifacts().length > 0}>
        <View class="gap-1.5">
          <Each of={publishedArtifacts()} key={(art) => `${art.id}-v${art.version}`}>
            {(art) => {
              const isSelected = () =>
                inspectorStore.open() &&
                inspectorStore.activeTab() === "artifacts" &&
                artifactsStore.selectedId() === art().id &&
                artifactsStore.selectedVersion() === art().version;
              const meta = () => {
                const parts = [`v${art().version}`];
                if (art().sizeLabel) parts.push(art().sizeLabel!);
                return parts.join(" · ");
              };
              return (
                <View
                  class={`overflow-hidden rounded-lg border ${isSelected() ? "border-ring bg-accent" : "border-border bg-card"}`}
                >
                  <RowButton
                    variant="ghost"
                    selected={isSelected()}
                    accessibilityLabel={`Preview artifact ${art().title}`}
                    testID={`inline-artifact-card-${art().id}-v${art().version}`}
                    class="w-full px-3 py-2"
                    onPress={() => void inspectorStore.openArtifact(art().id, art().version)}
                  >
                    <View class="w-full flex-row items-center justify-between gap-3">
                      <View class="min-w-0 flex-1 flex-row items-center gap-2">
                        <Icon name="file-text" size={13} tone="foreground" />
                        <Text class="min-w-0 flex-1 truncate text-xs font-semibold text-foreground">
                          {art().title}
                        </Text>
                        <Text class="shrink-0 tabular-nums text-xs text-subtle-foreground">
                          {meta()}
                        </Text>
                      </View>
                      <View class="shrink-0 flex-row items-center gap-1">
                        <Text class="text-xs text-muted-foreground">{bi("Preview", "预览")}</Text>
                        <Icon name="chevron-right" size={12} tone="muted-foreground" />
                      </View>
                    </View>
                  </RowButton>
                </View>
              );
            }}
          </Each>
        </View>
      </If>

      {/* Provider / runtime error attached to assistant turn */}
      <If when={props.item().errorMessage}>
        {(err) => (
          <View
            selectable
            class="flex-row items-start gap-2 rounded-md border border-destructive bg-destructive-soft px-3 py-2"
          >
            <View class="pt-1">
              <Icon name="alert-circle" size={12} tone="destructive" />
            </View>
            <Text class="flex-1 text-xs leading-5 text-destructive">
              {err()}
            </Text>
          </View>
        )}
      </If>

      {/* Settled turn footer with model, token usage, Copy, and per-turn Fork button */}
      <If when={props.item().settled && (hasText() || hasTools())}>
        <View class="flex-row items-center gap-3">
          <If when={props.item().modelLabel}>
            {(model) => <Caption>{model()}</Caption>}
          </If>
          <If when={usageSummary()}>
            {(u) => <Caption class="tabular-nums">{u()}</Caption>}
          </If>
          <If when={props.item().stopReason === "aborted"}>
            <Badge label={bi("Stopped", "已停止")} tone="warning" />
          </If>

          <View class="-ml-1.5 flex-row items-center gap-0.5">
            <If when={hasText()}>
              <Button
                label={isCopied() ? bi("Copied", "已复制") : bi("Copy", "复制")}
                icon={isCopied() ? "check" : "copy"}
                variant="ghost"
                size="xs"
                onPress={() => {
                  void Clipboard.writeText(props.item().text);
                  sessionStore.markCopied(copyKey());
                }}
              />
            </If>
            <If when={canForkReply()}>
              <Button
                label={bi("Fork", "分支")}
                icon="git-branch"
                variant="ghost"
                size="xs"
                tooltip={bi("Fork a new session from this reply", "从此回复创建新会话分支")}
                testID={`assistant-fork-${assistantTurnNumber()}`}
                onPress={() => void sessionStore.forkAfterAssistant(nextUserEntryId())}
              />
            </If>
          </View>
        </View>
      </If>
    </MessageEntrance>
  );
}

function NoticeCard(props: { item: () => NoticeMessageItem }) {
  const toneClass = () => {
    const t = props.item().tone;
    if (t === "danger") return "border-destructive bg-destructive-soft";
    if (t === "warning") return "border-warning bg-warning-soft";
    return "border-border bg-surface-subtle";
  };
  const iconTone = () => {
    const t = props.item().tone;
    if (t === "danger") return "destructive" as const;
    if (t === "warning") return "warning" as const;
    return "muted-foreground" as const;
  };

  return (
    <MessageEntrance class="w-full">
      <View class={`flex-row items-start gap-2 rounded-lg border px-3 py-2.5 ${toneClass()}`}>
        <View class="pt-0.5">
          <Icon name="alert-circle" size={12} tone={iconTone()} />
        </View>
        <View class="flex-1 gap-0.5">
          <Text class="text-xs font-semibold text-foreground">{props.item().title}</Text>
          <If when={props.item().detail}>
            {(d) => <Text class="text-xs text-muted-foreground">{d()}</Text>}
          </If>
        </View>
      </View>
    </MessageEntrance>
  );
}

function EmptyConversation(props: { onOpenPathDialog: () => void }) {
  const isMac = platform.os === "macos";
  const mod = isMac ? "⌘" : "Ctrl+";
  const ws = () => sessionStore.workspace();
  const modelName = () => formatModelName(sessionStore.currentModel());
  const connected = () => sessionStore.connection() === "connected";

  return (
    <View class="flex-1 items-center justify-center py-10">
      <If
        when={ws()}
        else={
          <View class="w-full max-w-[520px] items-center gap-6">
            <View class="items-center gap-3">
              <Image
                src={nspMarkIcon}
                accessibilityLabel="NSP"
                class="size-14"
                style={{ width: 56, height: 56 }}
              />
              <View class="items-center gap-1">
                <Text role="header" class="text-xl font-semibold text-foreground">
                  {bi("Add a project to start", "添加项目以开始使用")}
                </Text>
                <Text class="text-center text-xs text-muted-foreground">
                  {bi(
                    "NSP only loads projects you add here, along with their local Pi sessions.",
                    "NSP 仅加载你主动添加的项目目录及其对应的本地 Pi 会话。",
                  )}
                </Text>
              </View>
            </View>

            <View class="flex-row items-center gap-2">
              <Button
                label={bi("Choose folder…", "选择文件夹…")}
                icon="folder-open"
                variant="primary"
                size="md"
                testID="empty-choose-folder"
                onPress={() => void sessionStore.pickWorkspaceFolder()}
              />
              <Button
                label={bi("Enter path…", "输入路径…")}
                icon="folder-input"
                variant="secondary"
                size="md"
                testID="empty-enter-path"
                onPress={props.onOpenPathDialog}
              />
            </View>

            <View class="flex-row flex-wrap items-center justify-center gap-3 pt-1">
              <Text class="text-xs text-subtle-foreground">{`${mod}O ${bi("Add project", "添加项目")}`}</Text>
              <Text class="text-xs text-subtle-foreground">·</Text>
              <Text class="text-xs text-subtle-foreground">{`${mod}K ${bi("Filter", "搜索")}`}</Text>
              <Text class="text-xs text-subtle-foreground">·</Text>
              <Text class="text-xs text-subtle-foreground">{`${mod}, ${bi("Settings", "设置")}`}</Text>
            </View>
          </View>
        }
      >
        {(activeWs) => (
          <View class="w-full max-w-[600px] items-center gap-6">
            {/* Quiet Brand Emblem & Context */}
            <View class="items-center gap-3">
              <Image
                src={nspMarkIcon}
                accessibilityLabel="NSP"
                class="size-14"
                style={{ width: 56, height: 56 }}
              />
              <View class="items-center gap-1">
                <Text role="header" class="text-xl font-semibold text-foreground">
                  {bi(`Ready in ${activeWs().name}`, `已在 ${activeWs().name} 中就绪`)}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {connected()
                    ? bi(
                        `${modelName()} · Direct native bridge to pi --mode rpc`,
                        `${modelName()} · 原生直连 pi --mode rpc`,
                      )
                    : sessionStore.connection() === "connecting"
                      ? bi("Starting local Pi session…", "正在启动本地 Pi 会话…")
                      : bi("Reconnect Pi to start coding in this project", "重新连接 Pi 即可在此项目中开始编码")}
                </Text>
              </View>
            </View>

            {/* Three Starter Prompts */}
            <View class="w-full overflow-hidden rounded-lg border border-border bg-card shadow-sm">
              <Each of={starterPrompts()} key={(item) => item.id}>
                {(starter) => (
                  <RowButton
                    variant="card"
                    disabled={!connected()}
                    accessibilityLabel={starter().title}
                    class="w-full px-4 py-2.5"
                    onPress={() => void sessionStore.sendQuickPrompt(starter().prompt)}
                  >
                    <View class="w-full flex-row items-center gap-3">
                      <Icon name={starter().icon} size={14} tone="foreground" />
                      <View class="flex-1 gap-0.5">
                        <Text class="text-sm text-card-foreground">{starter().title}</Text>
                        <Text class="truncate text-xs text-muted-foreground">
                          {starter().prompt}
                        </Text>
                      </View>
                      <Icon name="corner-down-left" size={12} tone="subtle-foreground" />
                    </View>
                  </RowButton>
                )}
              </Each>
            </View>

            {/* Subtle Keyboard Legend */}
            <View class="flex-row flex-wrap items-center justify-center gap-3 pt-1">
              <Text class="text-xs text-subtle-foreground">{bi("⏎ Send", "⏎ 发送")}</Text>
              <Text class="text-xs text-subtle-foreground">·</Text>
              <Text class="text-xs text-subtle-foreground">{bi("⇧⏎ New line", "⇧⏎ 换行")}</Text>
              <Text class="text-xs text-subtle-foreground">·</Text>
              <Text class="text-xs text-subtle-foreground">{bi("⎋ Stop", "⎋ 停止")}</Text>
              <Text class="text-xs text-subtle-foreground">·</Text>
              <Text class="text-xs text-subtle-foreground">
                {`${mod}O ${bi("Add project", "添加项目")}`}
              </Text>
            </View>
          </View>
        )}
      </If>
    </View>
  );
}

export function MessageList(props: { onOpenPathDialog: () => void }) {
  let scrollRef: ScrollRef | undefined;
  const stickyBottom = signal(true);
  const showJump = signal(false);

  const handleScroll = (e: ScrollEvent) => {
    const distanceFromBottom = e.contentSize.height - (e.offset.y + e.size.height);
    const nearBottom = distanceFromBottom <= 72;
    stickyBottom.set(nearBottom);
    showJump.set(!nearBottom && e.contentSize.height > e.size.height + 120);
  };

  const scrollToBottom = (animated: boolean) => {
    stickyBottom.set(true);
    showJump.set(false);
    scrollRef?.scrollToEnd({ animated });
  };

  // Track transcript growth so the stream glides down smoothly while stickyBottom is active.
  const streamFingerprint = computed(() => {
    const list = sessionStore.items();
    const last = list[list.length - 1];
    if (!last) return "0";
    if (last.kind === "assistant") {
      return `${list.length}:${last.text.length}:${last.thinking.length}:${last.toolCalls.length}:${last.settled}`;
    }
    return `${list.length}:${last.id}`;
  });

  effect(() => {
    const _fp = streamFingerprint();
    if (stickyBottom() && sessionStore.items().length > 0) {
      queueMicrotask(() => {
        scrollRef?.scrollToEnd({ animated: false });
      });
    }
  });

  return (
    <View class="relative flex-1 bg-background">
      <Scroll
        ref={(node) => {
          scrollRef = node;
        }}
        fadingEdgeLength={{ start: 12, end: 12 }}
        onScroll={handleScroll}
        class="flex-1"
        contentClass="grow"
      >
        <View class="mx-auto w-full max-w-[800px] flex-1 px-6 pt-8 pb-8">
          <If
            when={sessionStore.items().length > 0}
            else={
              <If
                when={sessionStore.isSwitchingSession()}
                else={<EmptyConversation onOpenPathDialog={props.onOpenPathDialog} />}
              >
                <View class="flex-1 items-center justify-center px-6 py-10">
                  <View class="flex-row items-center gap-2">
                    <LiveDot active tone="primary" size={6} />
                    <Text class="text-xs text-muted-foreground">
                      {sessionStore.liveActivity() ?? bi("Loading session…", "正在加载会话…")}
                    </Text>
                  </View>
                </View>
              </If>
            }
          >
            <View class="gap-10">
              <Each of={sessionStore.items()} key={(item) => item.id}>
                {(entry) => {
                  const kind = computed(() => entry().kind);
                  return (
                    <View class="w-full">
                      {kind() === "user" ? (
                        <UserBubble item={entry as () => UserMessageItem} />
                      ) : kind() === "assistant" ? (
                        <AssistantTurn item={entry as () => AssistantMessageItem} />
                      ) : (
                        <NoticeCard item={entry as () => NoticeMessageItem} />
                      )}
                    </View>
                  );
                }}
              </Each>

              {/* Active Streaming Pulse Footer */}
              <If when={sessionStore.isStreaming()}>
                <View class="flex-row items-center gap-2 py-1">
                  <LiveDot active tone="primary" size={6} />
                  <Text class="text-xs text-muted-foreground">
                    {sessionStore.liveActivity() ?? bi("Working…", "处理中…")}
                  </Text>
                </View>
              </If>
            </View>
          </If>
        </View>
      </Scroll>

      {/* Floating Jump-to-Bottom Pill when scrolled away */}
      <If when={showJump()}>
        <View class="absolute bottom-3 self-center rounded-full bg-popover shadow-md">
          <Button
            label={bi("Latest", "回到底部")}
            icon="arrow-down"
            variant="secondary"
            size="xs"
            class="rounded-full px-3"
            onPress={() => scrollToBottom(true)}
          />
        </View>
      </If>
    </View>
  );
}
