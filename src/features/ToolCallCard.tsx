import { Clipboard, Scroll, Text, View } from "nsh";
import { bi } from "../i18n";
import {
  formatDuration,
  languageFromPath,
  summarizeToolTarget,
  type ToolExecutionItem,
} from "../pi/types";
import { inspectorStore } from "../store/inspector";
import { sessionStore } from "../store/session";
import {
  Button,
  CAPTION_STYLE,
  Card,
  CodeDiff,
  Collapsible,
  Icon,
  LiveDot,
  MOTION_CLASSES,
  RowButton,
  type IconName,
} from "../ui";

function toolIcon(toolName: string): IconName {
  const lower = toolName.toLowerCase();
  if (lower.startsWith("memory_")) return "brain";
  if (lower.startsWith("timer_")) return "clock";
  switch (lower) {
    case "read":
      return "file-text";
    case "write":
      return "file-plus";
    case "edit":
      return "file-diff";
    case "bash":
      return "terminal";
    case "ask_user_question":
      return "message-square";
    default:
      return "wrench";
  }
}

function formatArgsPreview(tool: ToolExecutionItem): string {
  if (tool.args && Object.keys(tool.args).length > 0) {
    try {
      return JSON.stringify(tool.args, null, 2);
    } catch {
      return tool.argsRaw;
    }
  }
  return tool.argsRaw;
}

export function ToolCallCard(props: {
  tool: () => ToolExecutionItem;
  embedded?: boolean;
}) {
  const cardKey = () => `tool:${props.tool().toolCallId}`;
  const isOpen = () => !!sessionStore.expandedCards()[cardKey()];
  const isRunning = () => {
    const st = props.tool().status;
    return st === "preparing" || st === "running";
  };

  const editDiff = () => {
    const t = props.tool();
    if (t.toolName.toLowerCase() !== "edit") return null;
    const oldText = typeof t.args.oldText === "string" ? t.args.oldText : null;
    const newText = typeof t.args.newText === "string" ? t.args.newText : null;
    if (oldText === null || newText === null) return null;
    const path = typeof t.args.path === "string" ? t.args.path : null;
    return { oldText, newText, language: languageFromPath(path) };
  };

  const outputText = () => {
    const t = props.tool();
    return t.resultText || t.partialText || "";
  };

  const copied = () => sessionStore.copiedId() === cardKey();

  const fileAction = () => {
    const t = props.tool();
    const lower = t.toolName.toLowerCase();
    const rawPath = typeof t.args.path === "string" ? t.args.path.trim() : "";
    if (!rawPath) return null;
    if (lower === "edit" || lower === "write") {
      return { path: rawPath, kind: "change" as const };
    }
    if (lower === "read") {
      return { path: rawPath, kind: "file" as const };
    }
    return null;
  };

  const inner = (
    <Collapsible
      open={isOpen()}
      content={
        <View
          class={`gap-3 border-t border-border ${props.embedded ? "bg-card py-3 pr-3 pl-5" : "p-3"}`}
        >
          {/* Quick jump into the unified right sidebar (Files / Changes) */}
          <If when={fileAction()}>
            {(act) => (
              <View class="flex-row items-center justify-between gap-2">
                <Text class="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">
                  {act().path}
                </Text>
                <View class="shrink-0 flex-row items-center gap-1">
                  <If when={act().kind === "change"}>
                    <Button
                      label={bi("View diff", "查看 Diff")}
                      icon="file-diff"
                      size="xs"
                      variant="ghost"
                      onPress={() => void inspectorStore.openChangeForPath(act().path)}
                    />
                  </If>
                  <Button
                    label={bi("Open file", "查看文件")}
                    icon="file-text"
                    size="xs"
                    variant="ghost"
                    onPress={() => void inspectorStore.openFile(act().path)}
                  />
                </View>
              </View>
            )}
          </If>
          {/* Specialized DiffView for Pi's `edit` tool */}
          <If when={editDiff()}>
            {(diff) => (
              <CodeDiff
                oldValue={diff().oldText}
                newValue={diff().newText}
                language={diff().language}
              />
            )}
          </If>

          {/* Command block for `bash`, or structured arguments for other non-edit tools */}
          <If when={!editDiff()}>
            <If
              when={
                props.tool().toolName.toLowerCase() === "bash" &&
                typeof props.tool().args.command === "string"
              }
              else={
                <If when={formatArgsPreview(props.tool()).trim().length > 0}>
                  <View class="gap-1">
                    <Text class="text-muted-foreground" style={CAPTION_STYLE}>
                      {bi("Arguments", "参数")}
                    </Text>
                    <Scroll class="max-h-36 overflow-hidden rounded-md border border-code-border bg-code-bg">
                      <View selectable class="p-2.5">
                        <Text class="font-mono text-xs leading-5 text-foreground">
                          {formatArgsPreview(props.tool())}
                        </Text>
                      </View>
                    </Scroll>
                  </View>
                </If>
              }
            >
              <View selectable class="rounded-md border border-code-border bg-code-bg px-3 py-2">
                <Text class="font-mono text-xs leading-5 text-foreground">
                  {`$ ${String(props.tool().args.command ?? "")}`}
                </Text>
              </View>
            </If>
          </If>

          {/* Tool Output / Partial Stream */}
          <If when={outputText().length > 0}>
            <View class="gap-1.5">
              <View class="flex-row items-center justify-between">
                <Text
                  class={props.tool().isError ? "text-destructive" : "text-muted-foreground"}
                  style={CAPTION_STYLE}
                >
                  {props.tool().isError
                    ? bi("Error output", "错误输出")
                    : isRunning()
                      ? bi("Live output", "实时输出")
                      : bi("Output", "输出结果")}
                </Text>
                <Button
                  label={copied() ? bi("Copied", "已复制") : bi("Copy", "复制")}
                  icon={copied() ? "check" : "copy"}
                  size="xs"
                  variant="ghost"
                  onPress={() => {
                    void Clipboard.writeText(outputText());
                    sessionStore.markCopied(cardKey());
                  }}
                />
              </View>
              <Scroll
                class={`max-h-64 overflow-hidden rounded-md border ${
                  props.tool().isError
                    ? "border-destructive bg-destructive-soft"
                    : "border-code-border bg-code-bg"
                }`}
              >
                <View selectable class="p-2.5">
                  <Text
                    class={`font-mono text-xs leading-5 ${
                      props.tool().isError ? "text-destructive" : "text-foreground"
                    }`}
                  >
                    {outputText()}
                  </Text>
                </View>
              </Scroll>
            </View>
          </If>
        </View>
      }
    >
      <RowButton
        variant="ghost"
        expanded={isOpen()}
        accessibilityLabel={`Toggle ${props.tool().toolName} tool details`}
        class={`w-full ${props.embedded ? "h-8 pr-3 pl-5" : "h-9 px-3"}`}
        onPress={() => sessionStore.toggleCardExpanded(cardKey(), isOpen())}
      >
        <View class="w-full flex-row items-center justify-between gap-2.5">
          {/* Chevron, tool icon, name and what it acts on */}
          <View class="flex-1 flex-row items-center gap-2">
            <View
              class={MOTION_CLASSES.chevronRotate}
              style={{ transform: [{ rotate: isOpen() ? "90deg" : "0deg" }] }}
            >
              <Icon name="chevron-right" size={12} tone="muted-foreground" />
            </View>
            <Icon
              name={toolIcon(props.tool().toolName)}
              size={12}
              tone={props.tool().isError ? "destructive" : "foreground"}
            />
            <Text class="text-xs font-semibold text-foreground">
              {props.tool().toolName}
            </Text>
            <Text class="flex-1 truncate text-xs text-muted-foreground">
              {summarizeToolTarget(props.tool().toolName, props.tool().args)}
            </Text>
          </View>

          {/* Duration and a square state mark, as Eta marks a member's state */}
          <View class="flex-row items-center gap-2">
            <If when={props.tool().durationMs !== null}>
              <Text class="text-xs tabular-nums text-subtle-foreground">
                {formatDuration(props.tool().durationMs)}
              </Text>
            </If>
            <If when={isRunning()}>
              <LiveDot active tone="primary" size={6} />
            </If>
            <If when={props.tool().status === "success"}>
              <LiveDot tone="success" size={6} />
            </If>
            <If when={props.tool().status === "error"}>
              <LiveDot tone="danger" size={6} />
            </If>
          </View>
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
