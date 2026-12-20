import {
  cleanup,
  Clipboard,
  computed,
  effect,
  platform,
  Scroll,
  signal,
  Text,
  View,
  type InputRef,
  type ScrollEvent,
  type ScrollRef,
} from "nsh";
import { Input as BaseInput } from "nsh/base";
import { revealPath, titleBar } from "nsh/desktop";
import { type BotRunRecord, type TimelineEntry, type TimerRecord } from "nsp-native";
import { bi } from "../i18n";
import {
  imageAttachmentsFromDrop,
  imageAttachmentsFromPaste,
  isImageUri,
  MAX_IMAGE_ATTACHMENTS,
  pickImageAttachments,
} from "../lib/images";
import { ImageAttachmentStrip } from "./ImageAttachmentStrip";
import { formatDuration, formatRelativeTime, type ToolExecutionItem } from "../pi/types";
import {
  botStore,
  formatScheduleCadence,
  formatWakeTime,
  projectBasename,
  type BotTab,
  type TimerExecutionMode,
  type TimerKind,
  type TimerScheduleKind,
} from "../store/bot";
import { memoryStore } from "../store/memory";
import { sessionStore } from "../store/session";
import {
  Badge,
  Button,
  CAPTION_STYLE,
  Card,
  Collapsible,
  Icon,
  IconButton,
  LiveDot,
  MarkdownView,
  MOTION_CLASSES,
  RowButton,
  SegmentedGroup,
  SegmentedItem,
  Select,
  type DotTone,
  type SelectItem,
} from "../ui";
import { MemoryWorkbench } from "./MemoryView";

function kindOptions(): SelectItem[] {
  const group = bi("Type", "类型");
  return [
    { value: "prompt", title: bi("Prompt task", "提示词任务"), group },
    { value: "dream", title: bi("Memory Dreaming", "记忆整理（Dream）"), group },
  ];
}

function scheduleKindOptions(): SelectItem[] {
  const group = bi("Schedule", "调度方式");
  return [
    { value: "once", title: bi("One-shot (delay)", "单次延迟"), group },
    { value: "interval", title: bi("Repeating interval", "固定间隔"), group },
    { value: "daily", title: bi("Daily at time", "每天定时"), group },
    { value: "weekly", title: bi("Weekly on days", "每周定时"), group },
  ];
}

function executionModeOptions(): SelectItem[] {
  const group = bi("Context", "执行环境");
  return [
    { value: "isolated", title: bi("Isolated run → Timeline card", "独立运行 → 时间线卡片"), group },
    { value: "main", title: bi("Main Bot conversation", "主 Bot 对话"), group },
  ];
}

function weekdaysList(): { value: number; label: string }[] {
  return [
    { value: 0, label: bi("Sun", "周日") },
    { value: 1, label: bi("Mon", "周一") },
    { value: 2, label: bi("Tue", "周二") },
    { value: 3, label: bi("Wed", "周三") },
    { value: 4, label: bi("Thu", "周四") },
    { value: 5, label: bi("Fri", "周五") },
    { value: 6, label: bi("Sat", "周六") },
  ];
}

function botStarterPrompts(): { id: string; title: string; prompt: string }[] {
  return [
    {
      id: "followup",
      title: bi("Schedule a one-shot follow-up", "创建一个单次定时提醒"),
      prompt: bi(
        "Remind me in 30 minutes to check open tasks and build status.",
        "30 分钟后提醒我检查未完成任务和构建状态。",
      ),
    },
    {
      id: "memory",
      title: bi("Inspect shared memory & timers", "查看共享记忆与定时任务"),
      prompt: bi(
        "Summarize what you know from my Global memory and list my active schedules.",
        "总结你在我的全局记忆中了解的信息，并列出当前已启用的定时任务。",
      ),
    },
    {
      id: "briefing",
      title: bi("Create a recurring daily briefing", "设置每日进度简报"),
      prompt: bi(
        "Schedule a daily 09:00 briefing summarizing recent progress across my projects.",
        "设置一个每天 09:00 的定时简报，汇总我各个项目的最新进展。",
      ),
    },
  ];
}

function formatClockStamp(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const rel = formatRelativeTime(ms);
  if (
    rel === "now" ||
    rel === "刚刚" ||
    rel.endsWith("m") ||
    rel.endsWith("h") ||
    rel.endsWith("分钟") ||
    rel.endsWith("小时")
  ) {
    return `${hh}:${mm} · ${rel}`;
  }
  return `${rel} ${hh}:${mm}`;
}

function TimelineCard(props: { entry: () => TimelineEntry }) {
  const e = props.entry;
  const copyKey = () => `bot-entry:${e().id}`;
  const isCopied = () => sessionStore.copiedId() === copyKey();
  const hasContent = () => e().content.trim().length > 0;
  const handleCopy = () => {
    void Clipboard.writeText(e().content);
    sessionStore.markCopied(copyKey());
  };

  return (
    <View testID={`bot-timeline-item-${e().id}`}>
      {/* User turn: right-aligned softly rounded warm bubble */}
      <If when={e().kind === "user"}>
        <View class="items-end gap-1.5">
          <View selectable class="max-w-[78%] rounded-xl border border-border bg-accent px-3.5 py-2.5">
            <Text class="text-sm leading-[22px] text-foreground">{e().content}</Text>
          </View>
          <View class="flex-row items-center gap-2">
            <Text class="tabular-nums text-subtle-foreground" style={CAPTION_STYLE}>
              {formatClockStamp(e().timestampMs)}
            </Text>
            <If when={hasContent()}>
              <Button
                label={isCopied() ? bi("Copied", "已复制") : bi("Copy", "复制")}
                icon={isCopied() ? "check" : "copy"}
                size="xs"
                variant="ghost"
                testID={`bot-copy-${e().id}`}
                onPress={handleCopy}
              />
            </If>
          </View>
        </View>
      </If>

      {/* Interactive Bot assistant turn */}
      <If when={e().kind === "assistant"}>
        <View class="gap-2">
          <View class="flex-row items-center gap-2">
            <View class="size-5 items-center justify-center rounded-sm bg-primary">
              <Icon name="bot" size={12} tone="primary-foreground" />
            </View>
            <Text class="text-xs font-semibold text-foreground">Bot</Text>
          </View>
          <View selectable class="pl-0.5">
            <MarkdownView markdown={e().content} />
          </View>
          <View class="flex-row items-center gap-3">
            <Text class="tabular-nums text-subtle-foreground" style={CAPTION_STYLE}>
              {[
                formatClockStamp(e().timestampMs),
                e().durationMs ? formatDuration(e().durationMs!) : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </Text>
            <If when={hasContent()}>
              <View class="-ml-1.5 flex-row items-center">
                <Button
                  label={isCopied() ? bi("Copied", "已复制") : bi("Copy", "复制")}
                  icon={isCopied() ? "check" : "copy"}
                  size="xs"
                  variant="ghost"
                  testID={`bot-copy-${e().id}`}
                  onPress={handleCopy}
                />
              </View>
            </If>
          </View>
        </View>
      </If>

      {/* Proactive Scheduled Run or Dream Report card */}
      <If when={e().kind === "scheduled_run" || e().kind === "dream_report"}>
        <View
          testID={`bot-report-card-${e().kind}`}
          class="overflow-hidden rounded-xl border border-border bg-card shadow-sm"
        >
          <View class="flex-row flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-subtle px-3.5 py-2">
            <View class="min-w-0 flex-1 flex-row flex-wrap items-center gap-2">
              <LiveDot
                active={false}
                tone={e().status === "error" ? "danger" : "success"}
                size={6}
              />
              <Icon
                name={e().kind === "dream_report" ? "sparkles" : "clock"}
                size={13}
                tone="foreground"
              />
              <Text class="text-xs font-semibold text-foreground">
                {e().title || e().timerName || bi("Scheduled Run", "定时任务")}
              </Text>
              <Badge
                label={e().kind === "dream_report" ? bi("Dream", "记忆整理") : bi("Isolated Run", "独立运行")}
                tone={e().kind === "dream_report" ? "info" : "neutral"}
              />
              <If when={e().projectPath}>
                {(p) => <Badge label={projectBasename(p())} tone="neutral" />}
              </If>
            </View>

            <View class="shrink-0 flex-row items-center gap-1.5">
              <Text class="tabular-nums text-subtle-foreground" style={CAPTION_STYLE}>
                {[
                  formatClockStamp(e().timestampMs),
                  e().durationMs ? formatDuration(e().durationMs!) : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
              <If when={hasContent()}>
                <Button
                  label={isCopied() ? bi("Copied", "已复制") : bi("Copy", "复制")}
                  icon={isCopied() ? "check" : "copy"}
                  size="xs"
                  variant="ghost"
                  testID={`bot-copy-${e().id}`}
                  onPress={handleCopy}
                />
              </If>
              <Button
                label={bi("Follow up", "继续追问")}
                icon="corner-down-right"
                size="xs"
                variant="ghost"
                onPress={() => botStore.followUpEntry(e())}
              />
            </View>
          </View>

          <View selectable class="px-3.5 py-3">
            <MarkdownView markdown={e().content} />
          </View>
        </View>
      </If>
    </View>
  );
}

function BotLiveToolsDisclosure(props: {
  toolCalls: () => ToolExecutionItem[];
}) {
  const expanded = signal(false);

  const isRunningStatus = (status: ToolExecutionItem["status"]) =>
    status === "running" || status === "preparing";

  const summary = () => {
    const tools = props.toolCalls();
    const active = tools.find((t) => isRunningStatus(t.status));
    const uniqueNames: string[] = [];
    for (const t of tools) {
      if (!uniqueNames.includes(t.toolName)) uniqueNames.push(t.toolName);
    }
    const countLabel = bi(
      `${tools.length} ${tools.length === 1 ? "tool" : "tools"}`,
      `${tools.length} 个工具`,
    );
    const preview = uniqueNames.slice(0, 3).join(", ");
    const toolsPart = preview ? `${countLabel} (${preview})` : countLabel;
    return active
      ? bi(`Running ${active.toolName}… · ${toolsPart}`, `正在执行 ${active.toolName}… · ${toolsPart}`)
      : toolsPart;
  };

  const hasRunning = () => props.toolCalls().some((t) => isRunningStatus(t.status));
  const hasError = () => props.toolCalls().some((t) => t.status === "error");

  return (
    <Card class="overflow-hidden">
      <Collapsible
        open={expanded()}
        content={
          <Scroll class="max-h-60 border-t border-border bg-surface-subtle">
            <Each of={props.toolCalls()} key={(tc) => tc.toolCallId}>
              {(tc) => (
                <View class="flex-row items-center justify-between gap-2 border-b border-border px-3 py-1.5 last:border-b-0">
                  <View class="flex-row items-center gap-2">
                    <Icon
                      name={
                        tc().toolName.startsWith("timer_")
                          ? "clock"
                          : tc().toolName.startsWith("memory_")
                            ? "brain"
                            : "wrench"
                      }
                      size={12}
                      tone="muted-foreground"
                    />
                    <Text class="font-mono text-xs text-foreground">{tc().toolName}</Text>
                  </View>
                  <LiveDot
                    active={isRunningStatus(tc().status)}
                    tone={
                      tc().status === "error"
                        ? "danger"
                        : tc().status === "success"
                          ? "success"
                          : "primary"
                    }
                    size={6}
                  />
                </View>
              )}
            </Each>
          </Scroll>
        }
      >
        <RowButton
          variant="ghost"
          expanded={expanded()}
          accessibilityLabel="Toggle live tool calls"
          testID="bot-toggle-live-tools"
          class="h-9 w-full px-3"
          onPress={() => expanded.update((v) => !v)}
        >
          <View class="w-full flex-row items-center justify-between gap-2.5">
            <View class="min-w-0 flex-1 flex-row items-center gap-2">
              <View
                class={MOTION_CLASSES.chevronRotate}
                style={{ transform: [{ rotate: expanded() ? "90deg" : "0deg" }] }}
              >
                <Icon name="chevron-right" size={12} tone="muted-foreground" />
              </View>
              <Text class="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                {summary()}
              </Text>
            </View>
            <LiveDot
              active={hasRunning()}
              tone={hasRunning() ? "primary" : hasError() ? "danger" : "success"}
              size={6}
            />
          </View>
        </RowButton>
      </Collapsible>
    </Card>
  );
}

function TimelineTabPane(props: { composerRef?: (ref: InputRef | undefined) => void }) {
  const focused = signal(false);
  const composing = signal(false);
  const stickyBottom = signal(true);
  const showJump = signal(false);
  let inputRef: InputRef | undefined;
  let scrollRef: ScrollRef | undefined;
  let scrollTimers: ReturnType<typeof setTimeout>[] = [];

  const clearScrollTimers = () => {
    for (const t of scrollTimers) clearTimeout(t);
    scrollTimers = [];
  };

  const scheduleScrollToEnd = (animated: boolean, settlePasses = false) => {
    clearScrollTimers();
    queueMicrotask(() => {
      scrollRef?.scrollToEnd({ animated });
    });
    if (settlePasses) {
      // Follow-up passes wait for native Markdown height measurement after mount/open.
      scrollTimers.push(
        setTimeout(() => {
          if (stickyBottom()) scrollRef?.scrollToEnd({ animated: false });
        }, 48),
      );
      scrollTimers.push(
        setTimeout(() => {
          if (stickyBottom()) scrollRef?.scrollToEnd({ animated: false });
        }, 160),
      );
    }
  };

  const scrollToBottom = (animated: boolean, settlePasses = false) => {
    stickyBottom.set(true);
    showJump.set(false);
    scheduleScrollToEnd(animated, settlePasses);
  };

  const handleScroll = (e: ScrollEvent) => {
    const distanceFromBottom = e.contentSize.height - (e.offset.y + e.size.height);
    const nearBottom = distanceFromBottom <= 72;
    stickyBottom.set(nearBottom);
    showJump.set(!nearBottom && e.contentSize.height > e.size.height + 120);
  };

  cleanup(() => {
    clearScrollTimers();
    scrollRef = undefined;
    inputRef = undefined;
    props.composerRef?.(undefined);
  });

  effect(() => {
    const seq = botStore.composerFocusSeq();
    if (seq === 0) return;
    queueMicrotask(() => inputRef?.focus());
  });

  // Explicit scroll-to-bottom trigger when opening Bot Timeline or sending a message.
  effect(() => {
    const _seq = botStore.timelineScrollSeq();
    if (botStore.timeline().length > 0 || botStore.liveTurn()) {
      queueMicrotask(() => scrollToBottom(false, true));
    }
  });

  // Track timeline & streaming growth so new entries and live tokens stay pinned at the bottom
  // while `stickyBottom` is active (never yanking the user down when reading older history).
  const timelineFingerprint = computed(() => {
    const list = botStore.timeline();
    const last = list[list.length - 1];
    const liveTurn = botStore.liveTurn();
    const livePart = liveTurn
      ? `|${liveTurn.text.length}:${liveTurn.thinking.length}:${liveTurn.toolCalls.length}`
      : "";
    return `${list.length}:${last?.id ?? ""}${livePart}`;
  });

  effect(() => {
    const _fp = timelineFingerprint();
    if (stickyBottom() && (botStore.timeline().length > 0 || botStore.liveTurn())) {
      scheduleScrollToEnd(false, botStore.liveTurn() === null);
    }
  });

  const dragOver = signal(false);
  const hasDraft = () => botStore.draft().trim().length > 0;
  const hasImages = () => botStore.pendingImages().length > 0;
  const canSend = () => hasDraft() || hasImages();
  const live = () => botStore.liveTurn();

  const attachBotImages = async () => {
    const slots = MAX_IMAGE_ATTACHMENTS - botStore.pendingImages().length;
    if (slots <= 0) return;
    const { added, errors } = await pickImageAttachments(slots);
    if (added.length > 0) botStore.addPendingImages(added);
    if (errors.length > 0) botStore.error.set(errors[0]);
  };

  const stateDotTone = (): DotTone => {
    if (botStore.isStreaming() || botStore.isConnecting() || botStore.runningTimerId() !== null) {
      return "primary";
    }
    if (botStore.botAwake()) return "success";
    return "muted";
  };

  const stateLabel = () => {
    if (botStore.liveActivity()) return botStore.liveActivity()!;
    if (botStore.runningTimerId() !== null) return bi("Running scheduled task…", "正在执行定时任务…");
    if (botStore.botAwake()) return bi("Awake · persistent session", "已唤醒 · 常驻会话");
    return bi("Asleep · wakes on send (0 idle tokens)", "休眠中 · 发送消息时唤醒（待机 0 消耗）");
  };

  return (
    <View class="min-h-0 flex-1 flex-col">
      <View class="relative min-h-0 flex-1">
        <Scroll
          ref={(node) => {
            scrollRef = node;
            if (node && (botStore.timeline().length > 0 || botStore.liveTurn())) {
              scrollToBottom(false, true);
            }
          }}
          fadingEdgeLength={{ start: 12, end: 12 }}
          onScroll={handleScroll}
          class="h-full w-full"
        >
          <View class="mx-auto w-full max-w-[800px] gap-6 px-6 py-6">
          <If when={botStore.timeline().length === 0 && !live()}>
            <View class="gap-5 py-6">
              <View class="gap-2">
                <View class="flex-row items-center gap-2.5">
                  <View class="size-7 items-center justify-center rounded-md bg-primary shadow-sm">
                    <Icon name="bot" size={14} tone="primary-foreground" />
                  </View>
                  <Text class="text-xl font-semibold text-foreground">
                    {bi("Always-On Bot", "常驻 Bot")}
                  </Text>
                </View>
                <Text class="max-w-[580px] text-sm leading-[22px] text-muted-foreground">
                  {bi(
                    "One persistent cross-project assistant. Sleeps at zero tokens until woken by your messages or built-in timers, shares Global & Project memory, and posts isolated scheduled run reports right into this timeline.",
                    "跨项目的常驻个人助理。平时零消耗休眠，发送消息或定时任务触发时自动唤醒，共享全局与项目记忆，并将后台定时任务报告直接推送到此时间线。",
                  )}
                </Text>
              </View>

              <View class="overflow-hidden rounded-lg border border-border bg-card shadow-sm">
                <Each of={botStarterPrompts()} key={(item) => item.id}>
                  {(item) => (
                    <RowButton
                      variant="card"
                      class="w-full px-4 py-2.5"
                      onPress={() => void botStore.sendMessage(item().prompt)}
                    >
                      <View class="w-full flex-row items-center justify-between gap-3">
                        <View class="min-w-0 flex-1 gap-0.5">
                          <Text class="text-sm font-semibold text-foreground">{item().title}</Text>
                          <Text class="truncate text-xs text-muted-foreground">{item().prompt}</Text>
                        </View>
                        <Icon name="corner-down-left" size={13} tone="subtle-foreground" />
                      </View>
                    </RowButton>
                  )}
                </Each>
              </View>
            </View>
          </If>

          <Each of={botStore.timeline()} key={(item) => item.id}>
            {(entry) => <TimelineCard entry={entry} />}
          </Each>

          {/* Live streaming Bot turn */}
          <If when={live()}>
            {(turn) => (
              <View class="gap-2">
                <View class="flex-row items-center gap-2">
                  <View class="size-5 items-center justify-center rounded-sm bg-primary">
                    <Icon name="bot" size={12} tone="primary-foreground" />
                  </View>
                  <Text class="text-xs font-semibold text-foreground">Bot</Text>
                  <LiveDot active tone="primary" size={6} />
                  <If when={botStore.liveActivity()}>
                    {(act) => (
                      <Text class="text-xs text-muted-foreground">{act()}</Text>
                    )}
                  </If>
                </View>

                <If when={turn().toolCalls.length > 0}>
                  <BotLiveToolsDisclosure toolCalls={() => turn().toolCalls} />
                </If>

                  <If when={turn().text.trim().length > 0}>
                    <View selectable class="pl-0.5">
                      <MarkdownView markdown={turn().text} streaming />
                    </View>
                  </If>
                </View>
              )}
            </If>
          </View>
        </Scroll>

        <If when={showJump()}>
          <View class="absolute bottom-3 self-center rounded-full bg-popover shadow-md">
            <Button
              label={bi("Latest", "回到底部")}
              icon="arrow-down"
              variant="secondary"
              size="xs"
              class="rounded-full px-3"
              testID="bot-scroll-latest-btn"
              onPress={() => scrollToBottom(true, false)}
            />
          </View>
        </If>
      </View>

      {/* Bottom Composer anchored to the exact reading column */}
      <View class="shrink-0 bg-background px-6 pt-2 pb-4">
        <View class="mx-auto w-full max-w-[800px]">
          <View
            onFileDragEnter={(e) => {
              if (e.uris.some((u, idx) => isImageUri(u, e.mimeTypes[idx]))) {
                dragOver.set(true);
              }
            }}
            onFileDragLeave={() => dragOver.set(false)}
            onFileDrop={(e) => {
              dragOver.set(false);
              void imageAttachmentsFromDrop(e).then(({ added, errors }) => {
                if (added.length > 0) botStore.addPendingImages(added);
                if (errors.length > 0) botStore.error.set(errors[0]);
              });
            }}
            class={`overflow-hidden rounded-xl border bg-surface-elevated shadow-sm ${MOTION_CLASSES.hoverWash}`}
            classList={{
              "border-primary": dragOver(),
              "border-ring": !dragOver() && focused(),
              "border-border-strong": !dragOver() && !focused(),
            }}
          >
            <If when={dragOver()}>
              <View class="flex-row items-center justify-center gap-1.5 border-b border-primary bg-accent px-3 py-1.5">
                <Icon name="image" size={13} tone="foreground" />
                <Text class="text-xs font-medium text-foreground">
                  {bi("Drop image(s) to send to Bot", "松开鼠标即可发送图片给 Bot")}
                </Text>
              </View>
            </If>

            <ImageAttachmentStrip
              images={() => botStore.pendingImages()}
              onRemove={(id) => botStore.removePendingImage(id)}
              testID="bot-image-strip"
            />

            <BaseInput
              ref={(node) => {
                inputRef = node;
                props.composerRef?.(node);
              }}
              testID="bot-composer-input"
              multiline
              submitBehavior="submit"
              value={botStore.draft()}
              placeholder={bi(
                "Message your Always-On Bot, paste a screenshot (⌘V), or type /dream…",
                "给常驻 Bot 发消息、粘贴截图（⌘V），或输入 /dream…",
              )}
              accessibilityLabel={bi("Message to Bot", "给 Bot 发消息")}
              onChange={({ value }) => botStore.draft.set(value)}
              onPaste={(e) => {
                if ((e.files && e.files.length > 0) || (e.uris && e.uris.length > 0)) {
                  void imageAttachmentsFromPaste(e).then(({ added, errors }) => {
                    if (added.length > 0) botStore.addPendingImages(added);
                    if (errors.length > 0) botStore.error.set(errors[0]);
                  });
                }
              }}
              onCompositionChange={({ composing: isComp }) => composing.set(isComp)}
              onFocus={() => focused.set(true)}
              onBlur={() => focused.set(false)}
              onSubmit={() => {
                if (!composing() && canSend()) {
                  void botStore.sendMessage();
                }
              }}
              class="max-h-36 min-h-14 w-full px-3 pt-3 pb-1 text-sm leading-[22px] text-foreground placeholder:text-subtle-foreground"
            />

            <View class="flex-row items-center justify-between gap-2 border-t border-border px-2.5 py-1.5">
              <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
                <LiveDot
                  active={
                    botStore.isStreaming() ||
                    botStore.isConnecting() ||
                    botStore.runningTimerId() !== null
                  }
                  tone={stateDotTone()}
                  size={6}
                />
                <Text class="truncate text-xs text-muted-foreground">{stateLabel()}</Text>
              </View>

              <View class="shrink-0 flex-row items-center gap-1.5">
                <IconButton
                  icon="image"
                  size="sm"
                  variant="ghost"
                  disabled={botStore.isStreaming() || botStore.pendingImages().length >= MAX_IMAGE_ATTACHMENTS}
                  accessibilityLabel={bi("Attach image", "添加图片")}
                  tooltip={bi("Attach image (⌘V paste or drag-and-drop)", "添加图片（支持 ⌘V 粘贴或拖入）")}
                  testID="bot-attach-image-btn"
                  onPress={() => void attachBotImages()}
                />
                <If
                  when={botStore.isStreaming()}
                  else={
                    <Button
                      label={bi("Send", "发送")}
                      icon="corner-down-left"
                      size="sm"
                      variant="primary"
                      disabled={!canSend() || botStore.isConnecting()}
                      testID="bot-send-btn"
                      onPress={() => void botStore.sendMessage()}
                    />
                  }
                >
                  <Button
                    label={bi("Stop", "停止")}
                    icon="square"
                    size="sm"
                    variant="danger"
                    testID="bot-stop-btn"
                    onPress={() => void botStore.abortRun()}
                  />
                </If>
              </View>
            </View>
          </View>
        </View>
      </View>
    </View>
  );
}

function ScheduleRow(props: { timer: () => TimerRecord }) {
  const t = props.timer;
  const isRunning = () => botStore.runningTimerId() === t().id;
  const anyRunning = () => botStore.runningTimerId() !== null;

  const dotTone = (): DotTone => {
    if (isRunning()) return "primary";
    if (!t().enabled) return "muted";
    if (t().lastStatus === "error") return "danger";
    return "success";
  };

  const metaParts = () => {
    const rec = t();
    const parts = [formatScheduleCadence(rec)];
    if (rec.enabled && rec.nextRunMs) {
      parts.push(bi(`Next: ${formatWakeTime(rec.nextRunMs)}`, `下次：${formatWakeTime(rec.nextRunMs)}`));
    } else if (!rec.enabled) {
      parts.push(bi("Paused", "已暂停"));
    }
    if (rec.runCount > 0) {
      parts.push(
        bi(`${rec.runCount} ${rec.runCount === 1 ? "run" : "runs"}`, `已运行 ${rec.runCount} 次`),
      );
    }
    if (rec.lastRunMs) {
      parts.push(bi(`Last ${formatRelativeTime(rec.lastRunMs)}`, `上次 ${formatRelativeTime(rec.lastRunMs)}`));
    }
    return parts.join(" · ");
  };

  return (
    <View
      testID={`bot-timer-row-${t().id}`}
      class="gap-2 rounded-lg border border-border bg-card px-4 py-3.5"
    >
      <View class="flex-row items-start justify-between gap-3">
        <View class="min-w-0 flex-1 gap-1">
          <View class="flex-row flex-wrap items-center gap-2">
            <LiveDot active={isRunning()} tone={dotTone()} size={6} />
            <Text class="text-sm font-semibold text-card-foreground">{t().name}</Text>
            <Badge
              label={t().kind === "dream" ? bi("Dream", "记忆整理") : bi("Prompt", "提示词")}
              tone={t().kind === "dream" ? "info" : "neutral"}
            />
            <If when={t().createdBy === "agent"}>
              <Badge label={bi("Self-set", "自动创建")} tone="warning" />
            </If>
            <If when={t().createdBy === "builtin"}>
              <Badge label={bi("Built-in", "内建")} tone="neutral" />
            </If>
            <Badge label={projectBasename(t().projectPath)} tone="neutral" />
          </View>

          <Text class="line-clamp-2 text-xs leading-5 text-muted-foreground">
            {t().prompt}
          </Text>
        </View>

        <View class="shrink-0 flex-row items-center gap-1.5">
          <Button
            label={t().enabled ? bi("On", "已开启") : bi("Paused", "已暂停")}
            icon={t().enabled ? "pause" : "play"}
            size="xs"
            variant="secondary"
            testID={`bot-timer-toggle-${t().id}`}
            onPress={() => void botStore.toggleTimer(t())}
          />
          <Button
            label={isRunning() ? bi("Running…", "运行中…") : bi("Run now", "立即运行")}
            icon="zap"
            size="xs"
            variant="secondary"
            disabled={anyRunning()}
            testID={`bot-timer-run-${t().id}`}
            onPress={() => void botStore.runTimerNow(t())}
          />
          <IconButton
            icon="pencil"
            size="xs"
            variant="ghost"
            accessibilityLabel={bi(`Edit ${t().name}`, `编辑 ${t().name}`)}
            tooltip={bi("Edit schedule", "编辑定时任务")}
            onPress={() => botStore.editTimer(t())}
          />
          <IconButton
            icon="trash"
            size="xs"
            variant="ghost"
            accessibilityLabel={bi(`Delete ${t().name}`, `删除 ${t().name}`)}
            tooltip={bi("Delete schedule", "删除定时任务")}
            testID={`bot-timer-delete-${t().id}`}
            onPress={() => void botStore.deleteTimer(t())}
          />
        </View>
      </View>

      <View class="flex-row flex-wrap items-center justify-between gap-2">
        <Text class="tabular-nums text-subtle-foreground" style={CAPTION_STYLE}>
          {metaParts()}
        </Text>
        <If when={t().lastSummary}>
          {(summary) => (
            <Text class="max-w-[420px] truncate text-xs text-muted-foreground">
              {summary()}
            </Text>
          )}
        </If>
      </View>
    </View>
  );
}

function ScheduleEditorPane() {
  const draft = () => botStore.editingTimer();
  const promptFocused = signal(false);

  const projectItems = computed<SelectItem[]>(() => [
    { value: "", title: bi("Global Bot (cross-project)", "全局 Bot（跨项目）"), group: bi("Scope", "作用域") },
    ...sessionStore.projects().map((p) => ({
      value: p.path,
      title: p.name,
      group: bi("Projects", "项目"),
    })),
  ]);

  const toggleWeekday = (day: number) => {
    const cur = draft();
    if (!cur) return;
    const exists = cur.daysOfWeek.includes(day);
    const next = exists
      ? cur.daysOfWeek.filter((d) => d !== day)
      : [...cur.daysOfWeek, day].sort((a, b) => a - b);
    botStore.updateTimerDraft({ daysOfWeek: next.length > 0 ? next : [day] });
  };

  return (
    <If when={draft()}>
      {(d) => (
        <View class="min-h-0 flex-1 flex-col">
          <View class="flex-row items-center justify-between gap-2 border-b border-border bg-surface-subtle px-5 py-2">
            <View class="flex-row items-center gap-2">
              <Button
                label={bi("All schedules", "全部任务")}
                icon="arrow-left"
                size="xs"
                variant="ghost"
                onPress={() => botStore.closeScheduleEditor()}
              />
              <View class="h-3.5 w-px bg-border" />
              <Text class="text-xs font-semibold text-foreground">
                {d().id ? bi("Edit schedule", "编辑定时任务") : bi("New schedule", "新建定时任务")}
              </Text>
            </View>
          </View>

          <Scroll class="min-h-0 flex-1">
            <View class="mx-auto w-full max-w-[760px] gap-4 px-5 py-4">
              {/* Row 1: Name + Task Kind */}
              <View class="flex-row items-end gap-3">
                <View class="min-w-0 flex-1 gap-1">
                  <Text class="text-subtle-foreground" style={CAPTION_STYLE}>
                    {bi("Schedule name", "任务名称")}
                  </Text>
                  <BaseInput
                    testID="bot-schedule-name-input"
                    value={d().name}
                    placeholder={bi("e.g. Morning repo briefing", "例如：每日仓库晨报")}
                    accessibilityLabel={bi("Schedule name", "任务名称")}
                    onChange={({ value }) => botStore.updateTimerDraft({ name: value })}
                    class={`h-8 rounded-md border border-input bg-surface-elevated px-2.5 text-sm text-foreground placeholder:text-subtle-foreground focus:border-ring ${MOTION_CLASSES.hoverWash}`}
                  />
                </View>

                <View class="w-44 shrink-0 gap-1">
                  <Text class="text-subtle-foreground" style={CAPTION_STYLE}>
                    {bi("Action kind", "任务类型")}
                  </Text>
                  <Select
                    value={d().kind}
                    items={kindOptions()}
                    size="md"
                    accessibilityLabel={bi("Action kind", "任务类型")}
                    onChange={(val) => {
                      if (val) botStore.updateTimerDraft({ kind: val as TimerKind });
                    }}
                  />
                </View>
              </View>

              {/* Row 2: Schedule Type + Cadence Parameter */}
              <View class="flex-row items-end gap-3">
                <View class="min-w-0 flex-1 gap-1">
                  <Text class="text-subtle-foreground" style={CAPTION_STYLE}>
                    {bi("Cadence", "执行频率")}
                  </Text>
                  <Select
                    value={d().scheduleKind}
                    items={scheduleKindOptions()}
                    size="md"
                    accessibilityLabel={bi("Schedule cadence", "执行频率")}
                    onChange={(val) => {
                      if (val) botStore.updateTimerDraft({ scheduleKind: val as TimerScheduleKind });
                    }}
                  />
                </View>

                <If when={d().scheduleKind === "once"}>
                  <View class="w-44 shrink-0 gap-1">
                    <Text class="text-subtle-foreground" style={CAPTION_STYLE}>
                      {bi("Delay (minutes)", "延迟（分钟）")}
                    </Text>
                    <BaseInput
                      testID="bot-schedule-delay-input"
                      value={d().delayMinutes}
                      placeholder="30"
                      accessibilityLabel={bi("Delay in minutes", "延迟分钟数")}
                      onChange={({ value }) => botStore.updateTimerDraft({ delayMinutes: value })}
                      class="h-8 rounded-md border border-input bg-surface-elevated px-2.5 font-mono text-xs text-foreground focus:border-ring"
                    />
                  </View>
                </If>

                <If when={d().scheduleKind === "interval"}>
                  <View class="w-44 shrink-0 gap-1">
                    <Text class="text-subtle-foreground" style={CAPTION_STYLE}>
                      {bi("Every (minutes)", "每隔（分钟）")}
                    </Text>
                    <BaseInput
                      testID="bot-schedule-interval-input"
                      value={d().intervalMinutes}
                      placeholder="60"
                      accessibilityLabel={bi("Interval in minutes", "间隔分钟数")}
                      onChange={({ value }) => botStore.updateTimerDraft({ intervalMinutes: value })}
                      class="h-8 rounded-md border border-input bg-surface-elevated px-2.5 font-mono text-xs text-foreground focus:border-ring"
                    />
                  </View>
                </If>

                <If when={d().scheduleKind === "daily" || d().scheduleKind === "weekly"}>
                  <View class="w-44 shrink-0 gap-1">
                    <Text class="text-subtle-foreground" style={CAPTION_STYLE}>
                      {bi("Local time (HH:MM)", "本地时间 (HH:MM)")}
                    </Text>
                    <BaseInput
                      testID="bot-schedule-time-input"
                      value={d().timeOfDay}
                      placeholder="09:00"
                      accessibilityLabel={bi("Local time", "本地时间")}
                      onChange={({ value }) => botStore.updateTimerDraft({ timeOfDay: value })}
                      class="h-8 rounded-md border border-input bg-surface-elevated px-2.5 font-mono text-xs text-foreground focus:border-ring"
                    />
                  </View>
                </If>
              </View>

              {/* Weekly days picker */}
              <If when={d().scheduleKind === "weekly"}>
                <View class="gap-1.5">
                  <Text class="text-subtle-foreground" style={CAPTION_STYLE}>
                    {bi("Days of week", "重复日期")}
                  </Text>
                  <View class="flex-row flex-wrap items-center gap-1.5">
                    <Each of={weekdaysList()} key={(w) => String(w.value)}>
                      {(w) => {
                        const active = () => d().daysOfWeek.includes(w().value);
                        return (
                          <Button
                            label={w().label}
                            size="xs"
                            variant={active() ? "primary" : "secondary"}
                            onPress={() => toggleWeekday(w().value)}
                          />
                        );
                      }}
                    </Each>
                  </View>
                </View>
              </If>

              {/* Row 3: Target Workspace + Execution Mode */}
              <View class="flex-row items-end gap-3">
                <View class="min-w-0 flex-1 gap-1">
                  <Text class="text-subtle-foreground" style={CAPTION_STYLE}>
                    {bi("Target workspace", "目标工作目录")}
                  </Text>
                  <Select
                    value={d().projectPath}
                    items={projectItems()}
                    size="md"
                    accessibilityLabel={bi("Target workspace", "目标工作目录")}
                    onChange={(val) => botStore.updateTimerDraft({ projectPath: val ?? "" })}
                  />
                </View>

                <View class="w-60 shrink-0 gap-1">
                  <Text class="text-subtle-foreground" style={CAPTION_STYLE}>
                    {bi("Execution mode", "执行方式")}
                  </Text>
                  <Select
                    value={d().executionMode}
                    items={executionModeOptions()}
                    size="md"
                    accessibilityLabel={bi("Execution mode", "执行方式")}
                    onChange={(val) => {
                      if (val) botStore.updateTimerDraft({ executionMode: val as TimerExecutionMode });
                    }}
                  />
                </View>
              </View>

              {/* Prompt instruction */}
              <View class="gap-1">
                <Text class="text-subtle-foreground" style={CAPTION_STYLE}>
                  {d().kind === "dream"
                    ? bi("Consolidation focus (optional)", "整理侧重点（可选）")
                    : bi("Instruction prompt", "任务指令")}
                </Text>
                <View
                  class={`min-h-32 overflow-hidden rounded-lg border bg-surface-elevated ${MOTION_CLASSES.hoverWash}`}
                  classList={{
                    "border-ring": promptFocused(),
                    "border-input": !promptFocused(),
                  }}
                >
                  <BaseInput
                    testID="bot-schedule-prompt-input"
                    multiline
                    value={d().prompt}
                    placeholder={
                      d().kind === "dream"
                        ? bi(
                            "Optional focus instructions for offline memory consolidation…",
                            "可选：指定离线记忆整理时关注的重点方向…",
                          )
                        : bi(
                            "What should the Bot inspect, run, or report when this timer fires?",
                            "定时触发时，希望 Bot 检查、执行或汇报什么内容？",
                          )
                    }
                    accessibilityLabel={bi("Schedule prompt", "定时任务指令")}
                    onFocus={() => promptFocused.set(true)}
                    onBlur={() => promptFocused.set(false)}
                    onChange={({ value }) => botStore.updateTimerDraft({ prompt: value })}
                    class="min-h-32 w-full bg-transparent p-3 font-mono text-xs leading-5 text-foreground placeholder:text-subtle-foreground"
                  />
                </View>
              </View>
            </View>
          </Scroll>

          <View class="flex-row items-center justify-between gap-2 border-t border-border px-5 py-2.5">
            <Text class="text-xs text-subtle-foreground">
              {bi(
                "Saved to timers.json — also visible to Pi via timer_list and editable by timer_update.",
                "保存于 timers.json — Pi 可通过 timer_list / timer_update 实时查看与修改。",
              )}
            </Text>
            <View class="shrink-0 flex-row items-center gap-2">
              <Button
                label={bi("Cancel", "取消")}
                size="sm"
                variant="secondary"
                onPress={() => botStore.closeScheduleEditor()}
              />
              <Button
                label={botStore.savingTimer() ? bi("Saving…", "保存中…") : bi("Save schedule", "保存任务")}
                icon="save"
                size="sm"
                variant="primary"
                disabled={botStore.savingTimer()}
                testID="bot-save-schedule-btn"
                onPress={() => void botStore.saveTimerDraft()}
              />
            </View>
          </View>
        </View>
      )}
    </If>
  );
}

function SchedulesTabPane() {
  return (
    <If when={botStore.editingTimer() === null} else={<ScheduleEditorPane />}>
      <View class="min-h-0 flex-1 flex-col">
        <View class="flex-row items-center justify-between gap-3 border-b border-border bg-surface-subtle px-5 py-2.5">
          <Text class="min-w-0 flex-1 text-xs text-muted-foreground">
            {bi(
              "Host scheduler shared with Pi via timer_create across every project session and Bot.",
              "宿主定时调度器，跨所有项目会话与 Bot 共享（Pi 可通过 timer_create 创建）。",
            )}
          </Text>
          <Button
            label={bi("New schedule", "新建定时任务")}
            icon="plus"
            size="sm"
            variant="primary"
            testID="bot-new-schedule-btn"
            onPress={() => botStore.startNewSchedule()}
          />
        </View>

        <Scroll class="min-h-0 flex-1">
          <If
            when={botStore.timers().length > 0}
            else={
              <View class="items-start gap-3 px-5 py-8">
                <Text class="text-sm font-semibold text-foreground">
                  {bi("No schedules yet", "暂无定时任务")}
                </Text>
                <Text class="max-w-[520px] text-xs leading-5 text-muted-foreground">
                  {bi(
                    "Create a recurring routine, arm nightly Memory Dreaming, or ask Pi in any project session to set a reminder via timer_create.",
                    "创建周期例行任务、启用夜间记忆整理，或在任意项目会话中让 Pi 通过 timer_create 设置提醒。",
                  )}
                </Text>
                <Button
                  label={bi("Create schedule", "创建定时任务")}
                  icon="plus"
                  size="xs"
                  variant="primary"
                  onPress={() => botStore.startNewSchedule()}
                />
              </View>
            }
          >
            <View class="gap-2.5 p-4">
              <Each of={botStore.timers()} key={(t) => t.id}>
                {(timer) => <ScheduleRow timer={timer} />}
              </Each>
            </View>
          </If>
        </Scroll>
      </View>
    </If>
  );
}

function ActivityRow(props: { run: () => BotRunRecord }) {
  const r = props.run;
  return (
    <View
      testID={`bot-activity-row-${r().id}`}
      class="gap-1.5 rounded-lg border border-border bg-card px-4 py-3"
    >
      <View class="flex-row items-center justify-between gap-3">
        <View class="min-w-0 flex-1 flex-row flex-wrap items-center gap-2">
          <LiveDot
            active={false}
            tone={r().status === "error" ? "danger" : "success"}
            size={6}
          />
          <Text class="text-sm font-semibold text-card-foreground">{r().timerName}</Text>
          <Badge label={r().trigger} tone={r().kind === "dream" ? "info" : "neutral"} />
          <Badge label={projectBasename(r().projectPath)} tone="neutral" />
        </View>
        <Text class="shrink-0 tabular-nums text-subtle-foreground" style={CAPTION_STYLE}>
          {`${formatClockStamp(r().startedMs)} · ${formatDuration(r().durationMs)}`}
        </Text>
      </View>
      <Text class="line-clamp-2 text-xs leading-5 text-muted-foreground">{r().summary}</Text>
    </View>
  );
}

function ActivityTabPane() {
  return (
    <View class="min-h-0 flex-1 flex-col">
      <View class="border-b border-border bg-surface-subtle px-5 py-2">
        <Text class="text-xs text-muted-foreground">
          {bi(
            "Sleep-Run Event Inbox audit log. Timers, manual triggers, and Dream passes execute sequentially and post results to the Timeline Outbox.",
            "事件收件箱执行日志。定时任务、手动触发与记忆整理均在此顺序执行，并将结果推送至时间线。",
          )}
        </Text>
      </View>

      <Scroll class="min-h-0 flex-1">
        <If
          when={botStore.runs().length > 0}
          else={
            <View class="items-start gap-2 px-5 py-8">
              <Text class="text-sm font-semibold text-foreground">
                {bi("No background runs yet", "暂无后台运行记录")}
              </Text>
              <Text class="max-w-[520px] text-xs leading-5 text-muted-foreground">
                {bi(
                  "The Bot stays asleep until a scheduled timer fires or you click Run now on a schedule. External inbox triggers and deferred approvals will also appear here.",
                  "Bot 默认保持休眠，直到定时任务触发或你手动点击「立即运行」。外部事件与后台任务执行记录都会显示在此处。",
                )}
              </Text>
            </View>
          }
        >
          <View class="gap-2 p-4">
            <Each of={botStore.runs()} key={(r) => r.id}>
              {(run) => <ActivityRow run={run} />}
            </Each>
          </View>
        </If>
      </Scroll>
    </View>
  );
}

export function BotView(props: {
  composerRef?: (ref: InputRef | undefined) => void;
}) {
  const isMac = platform.os === "macos";
  const mod = isMac ? "⌘" : "Ctrl+";

  const isBusy = () =>
    botStore.isStreaming() ||
    botStore.isConnecting() ||
    botStore.runningTimerId() !== null ||
    memoryStore.dreaming();

  const headerDotTone = (): DotTone => {
    if (isBusy()) return "primary";
    if (botStore.armedTimerCount() > 0 || botStore.botAwake()) return "success";
    return "muted";
  };

  const headerStatusText = () => {
    if (botStore.runningTimerId() !== null) return bi("Running schedule…", "运行定时任务…");
    if (memoryStore.dreaming()) return bi("Dreaming…", "整理记忆中…");
    if (botStore.isStreaming()) return botStore.liveActivity() || bi("Working…", "处理中…");
    if (botStore.botAwake()) return bi("Awake", "已唤醒");
    return bi("Sleeping", "休眠中");
  };

  const wakeSummary = () => {
    const armed = botStore.armedTimerCount();
    const next = botStore.nextWakeMs();
    if (armed === 0) return bi("No armed schedules · 0 idle tokens", "无生效定时任务 · 待机 0 消耗");
    return bi(
      `${armed} armed · Next wake ${formatWakeTime(next)}`,
      `${armed} 个任务生效 · 下次唤醒 ${formatWakeTime(next)}`,
    );
  };

  const selectTab = (tab: BotTab) => {
    botStore.activeTab.set(tab);
    if (tab === "memory") {
      void memoryStore.onOpenMemory();
    } else if (tab === "timeline") {
      botStore.requestComposerFocus();
      botStore.requestScrollToBottom();
    }
  };

  return (
    <View testID="bot-view" class="min-h-0 flex-1 flex-col bg-background">
      {/* 40pt Top Bar */}
      <View
        desktop={{ windowDrag: true }}
        class="h-10 shrink-0 flex-row items-center justify-between gap-2 border-b border-border bg-background pr-3"
        style={{
          paddingLeft:
            isMac && !sessionStore.sidebarOpen()
              ? Math.max(titleBar().left + 12, 84)
              : 12,
        }}
      >
        <View desktop={{ windowDrag: false }} class="min-w-0 flex-1 flex-row items-center gap-2">
          <If when={!sessionStore.sidebarOpen()}>
            <IconButton
              icon="panel-left"
              size="sm"
              variant="ghost"
              accessibilityLabel={bi("Show sidebar", "显示侧边栏")}
              tooltip={bi("Show sidebar", "显示侧边栏")}
              tooltipShortcut={`${mod}B`}
              onPress={() => sessionStore.toggleSidebar()}
            />
          </If>

          <Icon name="bot" size={14} tone="foreground" />
          <Text class="text-sm font-semibold text-foreground">Bot</Text>
          <View class="flex-row items-center gap-1.5 pl-1">
            <LiveDot active={isBusy()} tone={headerDotTone()} size={6} />
            <Text class="text-xs text-muted-foreground">{headerStatusText()}</Text>
          </View>
        </View>

        <View desktop={{ windowDrag: false }} class="shrink-0 flex-row items-center gap-1.5">
          <If when={botStore.botAwake() && !botStore.isStreaming()}>
            <Button
              label={bi("Sleep", "休眠")}
              icon="moon"
              size="xs"
              variant="ghost"
              onPress={() => botStore.putToSleep()}
            />
          </If>
          <Button
            label={
              memoryStore.dreaming() || botStore.runningTimerId() === "builtin-nightly-dream"
                ? bi("Dreaming…", "整理中…")
                : bi("Dream now", "立即整理记忆")
            }
            icon="sparkles"
            size="xs"
            variant="secondary"
            disabled={isBusy()}
            testID="bot-dream-btn"
            onPress={() => void botStore.runDreamIntoTimeline()}
          />
          <IconButton
            icon="refresh-cw"
            size="xs"
            variant="ghost"
            accessibilityLabel={bi("Refresh Bot state", "刷新 Bot 状态")}
            tooltip={bi("Refresh from disk", "从磁盘刷新")}
            onPress={() => {
              void botStore.refreshState();
              void memoryStore.refreshLive();
            }}
          />
          <IconButton
            icon="external-link"
            size="xs"
            variant="ghost"
            accessibilityLabel={bi("Reveal Bot folder", "显示 Bot 目录")}
            tooltip={isMac ? bi("Reveal in Finder", "在访达中显示") : bi("Open Bot folder", "打开 Bot 目录")}
            onPress={() => {
              const root = botStore.botRoot();
              if (root) void revealPath(root);
            }}
          />
        </View>
      </View>

      {/* Sub-navigation bar: Timeline / Schedules / Activity / Memory */}
      <View class="flex-row flex-wrap items-center justify-between gap-2 border-b border-border px-5 py-2">
        <SegmentedGroup>
          <SegmentedItem
            label={bi("Timeline", "时间线")}
            selected={botStore.activeTab() === "timeline"}
            testID="bot-tab-timeline"
            class="flex-none px-3"
            onSelect={() => selectTab("timeline")}
          />
          <SegmentedItem
            label={`${bi("Schedules", "定时任务")} (${botStore.timers().length})`}
            selected={botStore.activeTab() === "schedules"}
            testID="bot-tab-schedules"
            class="flex-none px-3"
            onSelect={() => selectTab("schedules")}
          />
          <SegmentedItem
            label={`${bi("Activity", "运行日志")} (${botStore.runs().length})`}
            selected={botStore.activeTab() === "activity"}
            testID="bot-tab-activity"
            class="flex-none px-3"
            onSelect={() => selectTab("activity")}
          />
          <SegmentedItem
            label={bi("Memory", "记忆")}
            selected={botStore.activeTab() === "memory"}
            testID="bot-tab-memory"
            class="flex-none px-3"
            onSelect={() => selectTab("memory")}
          />
        </SegmentedGroup>

        <Text class="tabular-nums text-xs text-subtle-foreground">{wakeSummary()}</Text>
      </View>

      {/* Shared Bot Error / Feedback Strips (hidden on Memory tab which renders its own) */}
      <If when={botStore.activeTab() !== "memory" ? botStore.error() : null}>
        {(err) => (
          <View class="flex-row items-center justify-between gap-2 border-b border-border bg-destructive-soft px-5 py-2">
            <Text class="min-w-0 flex-1 text-xs text-destructive">{err()}</Text>
            <IconButton
              icon="x"
              size="xs"
              variant="ghost"
              accessibilityLabel="Dismiss error"
              onPress={() => botStore.error.set(null)}
            />
          </View>
        )}
      </If>

      <If when={botStore.activeTab() !== "memory" ? botStore.feedback() : null}>
        {(msg) => (
          <View class="flex-row items-center gap-2 border-b border-border bg-success-soft px-5 py-2">
            <LiveDot active={false} tone="success" size={6} />
            <Text class="text-xs text-success">{msg()}</Text>
          </View>
        )}
      </If>

      {/* Active Sub-View */}
      <If when={botStore.activeTab() === "timeline"}>
        <TimelineTabPane composerRef={props.composerRef} />
      </If>
      <If when={botStore.activeTab() === "schedules"}>
        <SchedulesTabPane />
      </If>
      <If when={botStore.activeTab() === "activity"}>
        <ActivityTabPane />
      </If>
      <If when={botStore.activeTab() === "memory"}>
        <MemoryWorkbench />
      </If>
    </View>
  );
}
