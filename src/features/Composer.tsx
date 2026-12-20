import { cleanup, computed, effect, keymap, Scroll, signal, Text, View, type InputRef, type JSX } from "nsh";
import { Input } from "nsh/base";
import { bi } from "../i18n";
import {
  imageAttachmentsFromDrop,
  imageAttachmentsFromPaste,
  isImageUri,
  MAX_IMAGE_ATTACHMENTS,
  pickImageAttachments,
} from "../lib/images";
import { ImageAttachmentStrip } from "./ImageAttachmentStrip";
import {
  formatCost,
  formatModelName,
  formatTokens,
  modelKey,
  type SlashCommandItem,
  type SlashCommandSource,
} from "../pi/types";
import { inspectorStore } from "../store/inspector";
import { sessionStore } from "../store/session";
import {
  Badge,
  Button,
  CAPTION_STYLE,
  Icon,
  IconButton,
  LiveDot,
  MOTION_CLASSES,
  Popover,
  ProgressBar,
  RowButton,
  Select,
  type DotTone,
  type SelectItem,
} from "../ui";

function thinkingLabel(level: string): string {
  switch (level) {
    case "off":
      return bi("Off", "关闭");
    case "minimal":
      return bi("Minimal", "极低");
    case "low":
      return bi("Low", "低");
    case "medium":
      return bi("Medium", "中");
    case "high":
      return bi("High", "高");
    case "xhigh":
      return bi("XHigh", "极高");
    case "max":
      return bi("Max", "最大");
    default:
      return level;
  }
}

function slashSourceLabel(source: SlashCommandSource): string {
  switch (source) {
    case "workflow":
      return bi("Workflow", "工作流");
    case "client":
      return bi("Client", "客户端");
    case "extension":
      return bi("Ext", "扩展");
    case "prompt":
      return bi("Prompt", "提示词");
    case "skill":
      return bi("Skill", "技能");
  }
}

function StatRow(props: { label: string; children?: JSX.Element }) {
  return (
    <View class="min-h-6 flex-row items-center justify-between gap-4 px-3">
      <Text class="text-xs text-muted-foreground">{props.label}</Text>
      {props.children}
    </View>
  );
}

function SessionTelemetryControl() {
  const open = signal(false);

  const statusTone = (): DotTone => {
    const conn = sessionStore.connection();
    if (conn === "error") return "danger";
    if (
      sessionStore.isStreaming() ||
      sessionStore.isCompacting() ||
      sessionStore.isSwitchingSession()
    ) {
      return "primary";
    }
    if (conn === "connecting") return "warning";
    if (conn === "connected") return "success";
    return "muted";
  };

  const statusActive = () =>
    sessionStore.isStreaming() ||
    sessionStore.isCompacting() ||
    sessionStore.isSwitchingSession() ||
    sessionStore.connection() === "connecting";

  const statusLabel = () => {
    const conn = sessionStore.connection();
    if (conn === "error") return bi("Disconnected", "已断开");
    if (sessionStore.isSwitchingSession()) return bi("Loading…", "加载中…");
    if (conn === "connecting") return bi("Connecting…", "连接中…");
    if (sessionStore.isCompacting()) return bi("Compacting…", "压缩中…");
    if (sessionStore.isStreaming()) return sessionStore.liveActivity() ?? bi("Running…", "运行中…");
    if (conn === "connected") return bi("Ready", "就绪");
    return bi("Idle", "空闲");
  };

  const contextPercent = () => sessionStore.stats().contextUsage?.percent ?? null;
  const contextBarTone = () => {
    const pct = contextPercent() ?? 0;
    if (pct >= 90) return "danger" as const;
    if (pct >= 75) return "warning" as const;
    return "primary" as const;
  };

  const compactMetrics = () => {
    const parts: string[] = [];
    const total = sessionStore.stats().tokens.total;
    if (total > 0) parts.push(formatTokens(total));
    const pct = contextPercent();
    if (pct !== null && (total > 0 || pct > 0)) parts.push(`${Math.round(pct)}%`);
    return parts.join(" · ");
  };

  return (
    <Popover
      open={open()}
      onOpenChange={(next) => open.set(next)}
      placement="top"
      align="start"
      offset={6}
      popupClass="w-60"
      trigger={
        <RowButton
          variant="ghost"
          selected={open()}
          expanded={open()}
          accessibilityLabel="Session status and telemetry"
          testID="session-telemetry-toggle"
          class="h-7 rounded-sm px-1.5"
        >
          <View class="flex-row items-center gap-1.5">
            <LiveDot active={statusActive()} tone={statusTone()} size={6} />
            <Text class="text-xs text-foreground">{statusLabel()}</Text>
            <If when={compactMetrics().length > 0}>
              <Text class="tabular-nums text-xs text-subtle-foreground">
                {`· ${compactMetrics()}`}
              </Text>
            </If>
            <View
              class={MOTION_CLASSES.chevronRotate}
              style={{ transform: [{ rotate: open() ? "180deg" : "0deg" }] }}
            >
              <Icon name="chevron-down" size={11} tone="subtle-foreground" />
            </View>
          </View>
        </RowButton>
      }
    >
      <View class="w-full">
        <View class="h-8 flex-row items-center justify-between border-b border-border px-3">
          <Text class="text-muted-foreground" style={CAPTION_STYLE}>
            {bi("Session", "当前会话")}
          </Text>
          <View class="flex-row items-center gap-1.5">
            <LiveDot active={statusActive()} tone={statusTone()} size={6} />
            <Text class="text-xs text-popover-foreground">{statusLabel()}</Text>
          </View>
        </View>

        <View class="gap-0.5 py-2">
          <If when={contextPercent() !== null}>
            <StatRow label={bi("Context", "上下文")}>
              <Text class="text-xs tabular-nums text-popover-foreground">
                {`${Math.round(contextPercent() ?? 0)}%`}
              </Text>
            </StatRow>
            <View class="px-3 pt-0.5 pb-1.5">
              <ProgressBar percent={contextPercent() ?? 0} tone={contextBarTone()} />
            </View>
          </If>

          <StatRow label={bi("Tokens", "Token 用量")}>
            <Text class="text-xs tabular-nums text-popover-foreground">
              {formatTokens(sessionStore.stats().tokens.total)}
            </Text>
          </StatRow>
          <StatRow label={bi("Tool calls", "工具调用")}>
            <Text class="text-xs tabular-nums text-popover-foreground">
              {String(sessionStore.stats().toolCalls)}
            </Text>
          </StatRow>
          <StatRow label={bi("Est. cost", "预估费用")}>
            <Text class="text-xs tabular-nums text-popover-foreground">
              {formatCost(sessionStore.stats().cost)}
            </Text>
          </StatRow>
        </View>

        <If when={sessionStore.connection() === "error" || sessionStore.items().length > 0}>
          <View class="gap-1.5 border-t border-border p-2">
            <If when={sessionStore.connection() === "error"}>
              <Button
                label={bi("Reconnect Pi", "重新连接 Pi")}
                icon="refresh-cw"
                size="xs"
                variant="secondary"
                class="w-full"
                onPress={() => {
                  open.set(false);
                  void sessionStore.reconnect();
                }}
              />
            </If>
            <If when={sessionStore.items().length > 0}>
              <Button
                label={
                  sessionStore.isCompacting()
                    ? bi("Compacting…", "压缩中…")
                    : bi("Compact context", "压缩上下文")
                }
                icon="layers"
                size="xs"
                variant="secondary"
                disabled={sessionStore.isStreaming() || sessionStore.isCompacting()}
                class="w-full"
                onPress={() => {
                  open.set(false);
                  void sessionStore.compactContext();
                }}
              />
            </If>
          </View>
        </If>
      </View>
    </Popover>
  );
}

export function Composer(props: {
  inputRefCallback?: (ref: InputRef | undefined) => void;
}) {
  let inputRef: InputRef | undefined;
  cleanup(() => {
    inputRef = undefined;
    props.inputRefCallback?.(undefined);
  });
  const focused = signal(false);
  const composing = signal(false);
  const dragOver = signal(false);
  const rawSlashIndex = signal(0);
  const dismissedSlashDraft = signal<string | null>(null);

  const isStreaming = () => sessionStore.isStreaming();
  const connected = () => sessionStore.connection() === "connected";
  const hasDraft = () => sessionStore.draft().trim().length > 0;
  const hasImages = () => sessionStore.pendingImages().length > 0;
  const canSend = () => hasDraft() || hasImages();
  const hasQueue = () =>
    sessionStore.steeringQueue().length > 0 || sessionStore.followUpQueue().length > 0;

  const attachFromPicker = async () => {
    const slots = MAX_IMAGE_ATTACHMENTS - sessionStore.pendingImages().length;
    if (slots <= 0) return;
    const { added, errors } = await pickImageAttachments(slots);
    if (added.length > 0) sessionStore.addPendingImages(added);
    if (errors.length > 0) sessionStore.errorBanner.set(errors[0]);
  };

  const modelItems = computed<SelectItem[]>(() =>
    sessionStore.models().map((m) => ({
      value: modelKey(m.provider, m.id),
      title: formatModelName(m),
      group: m.provider,
    })),
  );

  const thinkingItems = computed<SelectItem[]>(() =>
    sessionStore.thinkingLevels().map((lvl) => ({
      value: lvl,
      title: thinkingLabel(lvl),
      group: bi("Thinking", "思考强度"),
    })),
  );

  // Show the slash command palette when the draft starts with `/` and still edits the command token.
  const slashQuery = computed<string | null>(() => {
    if (composing()) return null;
    const raw = sessionStore.draft();
    if (!raw.startsWith("/") || raw.includes("\n") || /\s/.test(raw)) return null;
    if (dismissedSlashDraft() === raw) return null;
    return raw.slice(1).toLowerCase();
  });

  const slashMatches = computed<SlashCommandItem[]>(() => {
    const q = slashQuery();
    if (q === null) return [];
    const all = sessionStore.allSlashCommands();
    if (!q) return all;
    const prefix: SlashCommandItem[] = [];
    const contains: SlashCommandItem[] = [];
    for (const item of all) {
      const nameLower = item.name.toLowerCase();
      const descLower = item.description.toLowerCase();
      if (nameLower.startsWith(q)) {
        prefix.push(item);
      } else if (nameLower.includes(q) || descLower.includes(q)) {
        contains.push(item);
      }
    }
    return [...prefix, ...contains];
  });

  const slashOpen = computed(() => slashQuery() !== null && slashMatches().length > 0);
  const selectedSlashIndex = computed(() => {
    const len = slashMatches().length;
    if (len === 0) return 0;
    return Math.min(rawSlashIndex(), len - 1);
  });

  const applySlashCommand = (cmd: SlashCommandItem, mode: "complete" | "confirm") => {
    dismissedSlashDraft.set(null);
    rawSlashIndex.set(0);
    if (mode === "complete" || cmd.takesArgs) {
      sessionStore.draft.set(`/${cmd.name} `);
      queueMicrotask(() => inputRef?.focus());
      return;
    }
    sessionStore.draft.set(`/${cmd.name}`);
    void sessionStore.submitDraft("auto");
  };

  // Capture Up/Down/Tab/Escape while the slash palette is visible so keyboard navigation never leaks.
  effect(() => {
    if (!slashOpen() || composing()) return;
    return keymap.bind(
      {
        up: () => {
          const len = slashMatches().length;
          if (len === 0) return;
          rawSlashIndex.set((selectedSlashIndex() - 1 + len) % len);
        },
        down: () => {
          const len = slashMatches().length;
          if (len === 0) return;
          rawSlashIndex.set((selectedSlashIndex() + 1) % len);
        },
        tab: () => {
          const chosen = slashMatches()[selectedSlashIndex()];
          if (chosen) applySlashCommand(chosen, "complete");
        },
        escape: () => {
          dismissedSlashDraft.set(sessionStore.draft());
        },
      },
      { overFocused: true },
    );
  });

  const submit = (mode: "auto" | "steer" | "followUp") => {
    inputRef?.commitComposition();
    if (mode === "auto" && slashOpen()) {
      const chosen = slashMatches()[selectedSlashIndex()];
      if (chosen) {
        applySlashCommand(chosen, "confirm");
        return;
      }
    }
    void sessionStore.submitDraft(mode);
  };

  return (
    <View class="bg-background px-6 pt-2 pb-4">
      <View class="mx-auto w-full max-w-[800px] gap-2">
        {/* Connection / RPC Error Banner */}
        <If when={sessionStore.errorBanner()}>
          {(err) => (
            <View class="flex-row items-center justify-between gap-2.5 rounded-md border border-destructive bg-destructive-soft py-2 pr-2 pl-3">
              <View class="flex-1 flex-row items-center gap-2">
                <Icon name="alert-circle" size={12} tone="destructive" />
                <Text class="line-clamp-2 flex-1 text-xs text-destructive">
                  {err()}
                </Text>
              </View>
              <View class="flex-row items-center gap-1">
                <If when={sessionStore.connection() !== "connected"}>
                  <Button
                    label={bi("Reconnect", "重新连接")}
                    icon="refresh-cw"
                    size="xs"
                    variant="secondary"
                    onPress={() => void sessionStore.reconnect()}
                  />
                </If>
                <IconButton
                  icon="x"
                  size="xs"
                  variant="ghost"
                  accessibilityLabel={bi("Dismiss error", "关闭错误提示")}
                  onPress={() => sessionStore.errorBanner.set(null)}
                />
              </View>
            </View>
          )}
        </If>

        {/* Queued Steer / Follow-up Banner */}
        <If when={hasQueue()}>
          <View class="overflow-hidden rounded-lg border border-border bg-surface-subtle">
            <View class="h-8 flex-row items-center justify-between border-b border-border pr-1 pl-3">
              <Text class="text-xs text-muted-foreground">
                {bi("Queued instructions", "待发送指令")}
              </Text>
              <Button
                label={bi("Clear", "清空")}
                icon="trash"
                size="xs"
                variant="ghost"
                onPress={() => void sessionStore.clearQueue()}
              />
            </View>
            <Each of={sessionStore.steeringQueue()} key={(msg, i) => `s-${i}-${msg}`}>
              {(msg) => (
                <View class="h-7 flex-row items-center gap-2 px-3">
                  <Badge label={bi("Steer", "实时引导")} tone="info" />
                  <Text class="flex-1 truncate text-xs text-foreground">
                    {msg()}
                  </Text>
                </View>
              )}
            </Each>
            <Each of={sessionStore.followUpQueue()} key={(msg, i) => `f-${i}-${msg}`}>
              {(msg) => (
                <View class="h-7 flex-row items-center gap-2 px-3">
                  <Badge label={bi("Follow-up", "追问")} tone="neutral" />
                  <Text class="flex-1 truncate text-xs text-foreground">
                    {msg()}
                  </Text>
                </View>
              )}
            </Each>
          </View>
        </If>

        {/* Slash Command Autocomplete Palette anchored directly above the composer */}
        <If when={slashOpen()}>
          <View
            testID="slash-command-menu"
            class="overflow-hidden rounded-xl border border-border-strong bg-popover shadow-lg"
          >
            <View class="h-7 flex-row items-center justify-between border-b border-border bg-surface-subtle px-3">
              <Text class="text-muted-foreground" style={CAPTION_STYLE}>
                {bi("Slash commands", "斜杠命令")}
              </Text>
              <Text class="text-subtle-foreground" style={CAPTION_STYLE}>
                {bi("↑↓ navigate · ⇥ complete · ⏎ select", "↑↓ 切换 · ⇥ 补全 · ⏎ 执行")}
              </Text>
            </View>
            <Scroll fadingEdgeLength={{ start: 6, end: 6 }} class="max-h-[216px]">
              <View class="gap-0.5 p-1.5">
                <Each of={slashMatches()} key={(item) => `${item.source}:${item.name}`}>
                  {(cmd, idx) => {
                    const isHighlighted = () => idx() === selectedSlashIndex();
                    return (
                      <RowButton
                        variant="ghost"
                        selected={isHighlighted()}
                        accessibilityLabel={`Slash command /${cmd().name}`}
                        testID={`slash-cmd-${cmd().name}`}
                        class="h-9 w-full rounded-md px-2.5"
                        onPress={() => applySlashCommand(cmd(), "confirm")}
                      >
                        <View class="w-full flex-row items-center justify-between gap-3">
                          <View class="min-w-0 flex-1 flex-row items-baseline gap-2">
                            <Text class="font-mono text-xs font-semibold text-foreground">
                              {`/${cmd().name}`}
                            </Text>
                            <If when={cmd().argsHint}>
                              {(hint) => (
                                <Text class="font-mono text-xs text-subtle-foreground">
                                  {hint()}
                                </Text>
                              )}
                            </If>
                            <Text class="flex-1 truncate text-xs text-muted-foreground">
                              {cmd().description}
                            </Text>
                          </View>
                          <Text class="text-subtle-foreground" style={CAPTION_STYLE}>
                            {slashSourceLabel(cmd().source)}
                          </Text>
                        </View>
                      </RowButton>
                    );
                  }}
                </Each>
              </View>
            </Scroll>
          </View>
        </If>

        {/* Warm softly rounded composer card lifted slightly above the paper canvas */}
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
              if (added.length > 0) sessionStore.addPendingImages(added);
              if (errors.length > 0) sessionStore.errorBanner.set(errors[0]);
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
                {bi("Drop image(s) to attach to this prompt", "松开鼠标即可附加图片")}
              </Text>
            </View>
          </If>

          <ImageAttachmentStrip
            images={() => sessionStore.pendingImages()}
            onRemove={(id) => sessionStore.removePendingImage(id)}
            testID="composer-image-strip"
          />

          <Input
            ref={(node) => {
              inputRef = node;
              props.inputRefCallback?.(node);
            }}
            testID="composer-input"
            multiline
            submitBehavior="submit"
            value={sessionStore.draft()}
            placeholder={
              !sessionStore.workspace()
                ? bi("Add a project folder first to start a Pi session…", "请先添加项目目录以开始 Pi 会话…")
                : isStreaming()
                  ? bi("Type to steer Pi, queue a follow-up, or run /commands…", "输入内容以实时引导 Pi、排队追问或运行 /命令…")
                  : bi("Ask Pi anything, paste a screenshot (⌘V), or type /…", "向 Pi 提问、粘贴截图（⌘V）或输入 / 使用快捷命令…")
            }
            accessibilityLabel={bi("Message to Pi", "给 Pi 发送消息")}
            onChange={({ value }) => {
              dismissedSlashDraft.set(null);
              rawSlashIndex.set(0);
              sessionStore.draft.set(value);
            }}
            onPaste={(e) => {
              if ((e.files && e.files.length > 0) || (e.uris && e.uris.length > 0)) {
                void imageAttachmentsFromPaste(e).then(({ added, errors }) => {
                  if (added.length > 0) sessionStore.addPendingImages(added);
                  if (errors.length > 0) sessionStore.errorBanner.set(errors[0]);
                });
              }
            }}
            onCompositionChange={({ composing: isComp }) => composing.set(isComp)}
            onFocus={() => focused.set(true)}
            onBlur={() => focused.set(false)}
            onSubmit={() => {
              if (canSend()) submit("auto");
            }}
            class="max-h-44 min-h-14 w-full px-3.5 pt-3 pb-1 text-sm leading-[22px] text-foreground placeholder:text-subtle-foreground"
          />

          {/* Foot: model, thinking, and session telemetry on the left; send/run controls on the right */}
          <View class="flex-row items-center justify-between gap-2 px-2 pb-2">
            <View class="min-w-0 flex-1 flex-row items-center gap-0.5 overflow-hidden">
              <Select
                items={modelItems()}
                value={sessionStore.currentModelKey()}
                onChange={(val) => void sessionStore.selectModelByKey(val)}
                placeholder={bi("Select model", "选择模型")}
                searchable
                searchPlaceholder={bi("Search models…", "搜索模型…")}
                accessibilityLabel={bi("Active model", "当前模型")}
                icon="cpu"
                variant="ghost"
                size="sm"
                placement="top"
                align="start"
                minPopupWidth={280}
                disabled={!connected() || modelItems().length === 0}
                testID="model-select"
                class={inspectorStore.open() ? "max-w-30" : "max-w-44"}
              />

              <If when={thinkingItems().length > 1}>
                <Select
                  items={thinkingItems()}
                  value={sessionStore.thinkingLevel()}
                  onChange={(val) => void sessionStore.selectThinkingLevel(val)}
                  accessibilityLabel={bi("Thinking level", "思考强度")}
                  icon="sparkles"
                  variant="ghost"
                  size="sm"
                  placement="top"
                  align="start"
                  minPopupWidth={152}
                  disabled={!connected()}
                  testID="thinking-select"
                  class="max-w-28"
                />
              </If>

              <SessionTelemetryControl />
            </View>

            <View class="shrink-0 flex-row items-center gap-1.5">
              <If when={!isStreaming() && !inspectorStore.open()}>
                <Text class="text-xs text-subtle-foreground">
                  {bi("↵ send · ⇧↵ new line · / commands", "↵ 发送 · ⇧↵ 换行 · / 命令")}
                </Text>
              </If>

              <IconButton
                icon="image"
                size="sm"
                variant="ghost"
                disabled={!connected() || sessionStore.pendingImages().length >= MAX_IMAGE_ATTACHMENTS}
                accessibilityLabel={bi("Attach image", "添加图片")}
                tooltip={bi(
                  "Attach image (also supports ⌘V paste & drag-and-drop)",
                  "添加图片（也支持 ⌘V 粘贴截图或直接拖入）",
                )}
                testID="composer-attach-image-btn"
                onPress={() => void attachFromPicker()}
              />

              <If
                when={isStreaming()}
                else={
                  <Button
                    label={bi("Send", "发送")}
                    trailingIcon="corner-down-left"
                    variant="primary"
                    size="sm"
                    testID="send-button"
                    disabled={!connected() || !canSend()}
                    onPress={() => submit("auto")}
                  />
                }
              >
                <View class="flex-row items-center gap-1">
                  <Button
                    label={bi("Steer", "实时引导")}
                    icon="corner-down-right"
                    variant="secondary"
                    size="sm"
                    testID="steer-button"
                    tooltip={bi("Deliver after current tool call", "在当前工具调用完成后立即介入")}
                    disabled={!connected() || !canSend()}
                    onPress={() => submit("steer")}
                  />
                  <Button
                    label={bi("Follow-up", "追问")}
                    icon="clock"
                    variant="outline"
                    size="sm"
                    testID="followup-button"
                    tooltip={bi("Queue until Pi finishes", "等待 Pi 完成当前回复后发送")}
                    disabled={!connected() || !canSend()}
                    onPress={() => submit("followUp")}
                  />
                  <Button
                    label={bi("Stop", "停止")}
                    icon="square"
                    variant="danger"
                    size="sm"
                    testID="stop-button"
                    tooltip={bi("Abort & restore queued prompts", "中断运行并恢复队列消息")}
                    tooltipShortcut="⎋"
                    onPress={() => void sessionStore.abortRun()}
                  />
                </View>
              </If>
            </View>
          </View>
        </View>
      </View>
    </View>
  );
}
