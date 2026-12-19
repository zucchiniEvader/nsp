import { computed, effect, keymap, Scroll, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { bi } from "../i18n";
import { type ExtensionUiRequest } from "../pi/types";
import { sessionStore } from "../store/session";
import {
  Badge,
  Button,
  CAPTION_STYLE,
  Field,
  Icon,
  IconButton,
  LiveDot,
  MOTION_CLASSES,
  RowButton,
} from "../ui";

interface ParsedOption {
  index: number;
  label: string;
  description: string;
  preview?: string;
  rawValue: string;
}

type AnalyzedPrompt =
  | {
      mode: "single-select";
      header?: string;
      question: string;
      progress?: { current: number; total: number };
      options: ParsedOption[];
      allowCustom: boolean;
      customPlaceholder?: string;
    }
  | {
      mode: "multi-select";
      header?: string;
      question: string;
      progress?: { current: number; total: number };
      options: ParsedOption[];
      allowCustom: boolean;
    }
  | {
      mode: "confirm";
      title: string;
      message: string;
    }
  | {
      mode: "input";
      header?: string;
      title: string;
      placeholder?: string;
      progress?: { current: number; total: number };
    }
  | {
      mode: "editor";
      title: string;
      prefill: string;
    };

function extractBracketHeader(raw: string): { header?: string; rest: string } {
  const match = /^\[([^\]]+)\]\s*([\s\S]*)$/.exec(raw.trim());
  if (!match) return { rest: raw.trim() };
  return { header: match[1].trim(), rest: match[2].trim() };
}

function parseNumberedOptionLine(line: string, fallbackIndex: number): ParsedOption | null {
  const match = /^(\d+)\.\s+(.+)$/.exec(line.trim());
  if (!match) return null;
  const idx = Number.parseInt(match[1], 10) || fallbackIndex;
  const body = match[2].trim();
  const sep = body.indexOf(" — ");
  if (sep > 0) {
    return {
      index: idx,
      label: body.slice(0, sep).trim(),
      description: body.slice(sep + 3).trim(),
      rawValue: line,
    };
  }
  return {
    index: idx,
    label: body,
    description: "",
    rawValue: line,
  };
}

function isOtherSentinel(label: string): boolean {
  const normalized = label.trim().toLowerCase().replace(/\.$/, "");
  return (
    normalized === "type something" ||
    normalized === "other" ||
    normalized === "custom answer" ||
    normalized === "type your own answer" ||
    normalized === "其他" ||
    normalized === "自定义输入"
  );
}

function analyzePrompt(req: ExtensionUiRequest): AnalyzedPrompt {
  if (req.method === "confirm") {
    return { mode: "confirm", title: req.title, message: req.message };
  }

  if (req.method === "editor") {
    return { mode: "editor", title: req.title, prefill: req.prefill ?? "" };
  }

  const ctx = req.questionnaireContext;
  const progress =
    ctx && ctx.totalQuestions > 0
      ? { current: ctx.questionIndex + 1, total: ctx.totalQuestions }
      : undefined;

  if (req.method === "select") {
    if (ctx && ctx.question.options.length > 0) {
      const options: ParsedOption[] = ctx.question.options.map((o, i) => ({
        index: i + 1,
        label: o.label,
        description: o.description,
        preview: o.preview,
        rawValue: req.options[i] ?? o.label,
      }));
      const hasTrailingOther =
        req.options.length > ctx.question.options.length ||
        req.options.some((line) => {
          const parsed = parseNumberedOptionLine(line, 0);
          return isOtherSentinel(parsed?.label ?? line);
        });
      return {
        mode: "single-select",
        header: ctx.question.header,
        question: ctx.question.question,
        progress,
        options,
        allowCustom: hasTrailingOther,
      };
    }

    // Fallback parser for any extension using numbered `1. Label — Description` select rows.
    const firstParagraph = req.title.split(/\n\n--- /)[0] ?? req.title;
    const { header, rest } = extractBracketHeader(firstParagraph);
    const parsedAll = req.options.map((raw, i) => {
      const num = parseNumberedOptionLine(raw, i + 1);
      return num ?? { index: i + 1, label: raw, description: "", rawValue: raw };
    });
    const last = parsedAll[parsedAll.length - 1];
    const hasSentinel = parsedAll.length > 1 && last && isOtherSentinel(last.label);
    return {
      mode: "single-select",
      header,
      question: rest || req.title,
      progress,
      options: hasSentinel ? parsedAll.slice(0, -1) : parsedAll,
      allowCustom: Boolean(hasSentinel),
    };
  }

  // method === "input"
  if (ctx && ctx.question.multiSelect && ctx.question.options.length > 0) {
    return {
      mode: "multi-select",
      header: ctx.question.header,
      question: ctx.question.question,
      progress,
      options: ctx.question.options.map((o, i) => ({
        index: i + 1,
        label: o.label,
        description: o.description,
        preview: o.preview,
        rawValue: String(i + 1),
      })),
      allowCustom: true,
    };
  }

  // Fallback detector for numbered multi-select input prompts from other hosts/extensions.
  const blocks = req.title.split("\n\n");
  if (blocks.length >= 2) {
    const candidateLines = blocks[1].split("\n").map((l) => l.trim()).filter(Boolean);
    const parsedLines = candidateLines
      .map((l, i) => parseNumberedOptionLine(l, i + 1))
      .filter((x): x is ParsedOption => x !== null);
    const looksMulti =
      parsedLines.length > 0 &&
      parsedLines.length === candidateLines.length &&
      (req.placeholder?.includes(",") ||
        req.placeholder?.includes(";") ||
        /comma-separated|all that apply/i.test(req.title));
    if (looksMulti) {
      const { header, rest } = extractBracketHeader(blocks[0]);
      return {
        mode: "multi-select",
        header,
        question: rest || blocks[0],
        progress,
        options: parsedLines,
        allowCustom: true,
      };
    }
  }

  const { header, rest } = extractBracketHeader(req.title);
  return {
    mode: "input",
    header: ctx?.question.header ?? header,
    title: ctx ? ctx.question.question : rest || req.title,
    placeholder: req.placeholder,
    progress,
  };
}

/**
 * Inline interactive prompt dock rendered directly above the composer whenever Pi (or an
 * extension tool like `ask_user_question`) awaits user decisions via `extension_ui_request`.
 * Keeps the conversation transcript scrollable and readable while answering.
 */
export function InteractivePromptCard() {
  const activeReq = computed(() => sessionStore.extensionUiQueue()[0] ?? null);
  const analyzed = computed(() => {
    const req = activeReq();
    return req ? analyzePrompt(req) : null;
  });

  // Per-request state keyed by active request ID (no signal writes inside effects!).
  const stateReqId = signal<string | null>(null);
  const customText = signal("");
  const checkedSet = signal<Record<number, boolean>>({});
  const editorText = signal("");
  const inputFocused = signal(false);

  const ensureStateFor = (req: ExtensionUiRequest) => {
    if (stateReqId() !== req.id) {
      stateReqId.set(req.id);
      customText.set("");
      checkedSet.set({});
      editorText.set(req.method === "editor" ? (req.prefill ?? "") : "");
    }
  };

  const currentCustomText = () => {
    const req = activeReq();
    if (!req || stateReqId() !== req.id) return "";
    return customText();
  };

  const currentChecked = (): Record<number, boolean> => {
    const req = activeReq();
    if (!req || stateReqId() !== req.id) return {};
    return checkedSet();
  };

  const currentEditorText = () => {
    const req = activeReq();
    if (!req) return "";
    if (stateReqId() !== req.id) {
      return req.method === "editor" ? (req.prefill ?? "") : "";
    }
    return editorText();
  };

  const cancelActive = () => {
    const req = activeReq();
    if (!req) return;
    sessionStore.respondExtensionUi({ id: req.id, cancelled: true });
  };

  const submitSingleCustom = () => {
    const req = activeReq();
    if (!req) return;
    const val = currentCustomText().trim();
    if (!val) return;
    sessionStore.respondExtensionUi({ id: req.id, value: val });
  };

  const toggleMultiOption = (index: number) => {
    const req = activeReq();
    if (!req) return;
    ensureStateFor(req);
    checkedSet.update((map) => ({ ...map, [index]: !map[index] }));
  };

  const selectedMultiCount = () =>
    Object.values(currentChecked()).filter(Boolean).length;

  const submitMultiSelect = (skipAll = false) => {
    const req = activeReq();
    if (!req) return;
    if (skipAll) {
      sessionStore.respondExtensionUi({ id: req.id, value: "" });
      return;
    }
    const indices = Object.entries(currentChecked())
      .filter(([, on]) => on)
      .map(([k]) => Number(k))
      .sort((a, b) => a - b);
    const custom = currentCustomText().trim();
    let payload = "";
    if (indices.length > 0 && custom.length > 0) {
      payload = `${indices.join(",")}; ${custom}`;
    } else if (indices.length > 0) {
      payload = indices.join(",");
    } else if (custom.length > 0) {
      payload = custom;
    }
    sessionStore.respondExtensionUi({ id: req.id, value: payload });
  };

  // Escape dismisses the open prompt without aborting the entire run; 1-9 picks single-select options.
  effect(() => {
    const req = activeReq();
    const view = analyzed();
    if (!req || !view) return;
    const bindings: Record<string, () => void> = {
      escape: () => cancelActive(),
    };
    if (view.mode === "single-select" && !inputFocused()) {
      for (let i = 0; i < Math.min(view.options.length, 9); i++) {
        const opt = view.options[i];
        bindings[String(i + 1)] = () => {
          sessionStore.respondExtensionUi({ id: req.id, value: opt.rawValue });
        };
      }
    }
    return keymap.bind(bindings, { overFocused: true });
  });

  const headerLabel = (view: AnalyzedPrompt): string => {
    if (view.mode === "confirm") return bi("Confirmation", "确认操作");
    if (view.mode === "editor") return bi("Editor input", "编辑内容");
    if ((view.mode === "single-select" || view.mode === "multi-select" || view.mode === "input") && view.progress) {
      return view.progress.total > 1
        ? bi(
            `Question ${view.progress.current} of ${view.progress.total}`,
            `问题 ${view.progress.current} / ${view.progress.total}`,
          )
        : bi("Question", "问题");
    }
    return view.mode === "single-select"
      ? bi("Select an option", "请选择")
      : bi("Input required", "请输入");
  };

  return (
    <If when={activeReq() && analyzed()}>
      <View class="bg-background px-6 pt-2">
        <View
          testID="interactive-prompt-card"
          class="mx-auto w-full max-w-[800px] overflow-hidden rounded-xl border border-border-strong bg-popover shadow-lg"
        >
          {/* Header bar */}
          <View class="h-9 flex-row items-center justify-between gap-2 border-b border-border pr-2 pl-3">
            <View class="min-w-0 flex-1 flex-row items-center gap-2">
              <LiveDot active tone="primary" size={6} />
              <Text class="text-foreground" style={CAPTION_STYLE}>
                {headerLabel(analyzed()!)}
              </Text>
              <If
                when={
                  (analyzed()!.mode === "single-select" ||
                    analyzed()!.mode === "multi-select" ||
                    analyzed()!.mode === "input") &&
                  (analyzed() as { header?: string }).header
                }
              >
                <Badge
                  label={(analyzed() as { header?: string }).header ?? ""}
                  tone="info"
                />
              </If>
              <If when={analyzed()!.mode === "multi-select"}>
                <Badge label={bi("Multi-select", "多选")} tone="neutral" />
              </If>
            </View>

            <View class="flex-row items-center gap-1.5">
              <Text class="text-subtle-foreground" style={CAPTION_STYLE}>
                {bi("Esc to cancel", "按 Esc 取消")}
              </Text>
              <IconButton
                icon="x"
                size="xs"
                variant="ghost"
                accessibilityLabel={bi("Cancel question", "取消提问")}
                testID="interactive-prompt-cancel"
                onPress={cancelActive}
              />
            </View>
          </View>

          {/* Mode 1: Single-select (ask_user_question single-select or general select) */}
          <If when={analyzed()!.mode === "single-select"}>
            {() => {
              const req = activeReq()!;
              const view = analyzed()! as Extract<AnalyzedPrompt, { mode: "single-select" }>;
              return (
                <View>
                  <View class="border-b border-border px-3 py-2.5">
                    <Text class="text-sm font-semibold leading-5 text-popover-foreground">
                      {view.question}
                    </Text>
                  </View>

                  <Scroll fadingEdgeLength={{ start: 6, end: 6 }} class="max-h-64">
                    <Each of={view.options} key={(opt) => `${req.id}:${opt.index}:${opt.label}`}>
                      {(opt) => (
                        <RowButton
                          variant="sidebar"
                          accessibilityLabel={`Choose ${opt().label}`}
                          testID={`prompt-option-${opt().index}`}
                          class="w-full px-3 py-2.5"
                          onPress={() =>
                            sessionStore.respondExtensionUi({
                              id: req.id,
                              value: opt().rawValue,
                            })
                          }
                        >
                          <View class="w-full flex-row items-start gap-2.5">
                            <View class="mt-0.5 size-5 items-center justify-center rounded-xs border border-border bg-surface-subtle">
                              <Text class="font-mono text-xs text-muted-foreground">
                                {String(opt().index)}
                              </Text>
                            </View>
                            <View class="min-w-0 flex-1 gap-0.5">
                              <Text class="text-sm font-semibold text-foreground">
                                {opt().label}
                              </Text>
                              <If when={opt().description.length > 0}>
                                <Text class="text-xs leading-[18px] text-muted-foreground">
                                  {opt().description}
                                </Text>
                              </If>
                              <If when={opt().preview}>
                                {(preview) => (
                                  <View class="mt-1 rounded-sm border border-border bg-surface-subtle px-2.5 py-1.5">
                                    <Text class="font-mono text-xs leading-4 text-muted-foreground">
                                      {preview()}
                                    </Text>
                                  </View>
                                )}
                              </If>
                            </View>
                            <Icon name="corner-down-left" size={12} tone="subtle-foreground" />
                          </View>
                        </RowButton>
                      )}
                    </Each>
                  </Scroll>

                  <If when={view.allowCustom}>
                    <View class="flex-row items-center gap-2 border-t border-border bg-surface-subtle px-3 py-2">
                      <Input
                        testID="prompt-custom-input"
                        value={currentCustomText()}
                        placeholder={view.customPlaceholder ?? bi("Or type your own answer…", "或输入自定义回答…")}
                        accessibilityLabel={bi("Custom answer", "自定义回答")}
                        submitBehavior="submit"
                        onFocus={() => inputFocused.set(true)}
                        onBlur={() => inputFocused.set(false)}
                        onChange={({ value }) => {
                          ensureStateFor(req);
                          customText.set(value);
                        }}
                        onSubmit={submitSingleCustom}
                        class={`h-7 flex-1 rounded-md border border-input bg-surface-elevated px-2.5 text-xs text-foreground placeholder:text-subtle-foreground focus:border-ring ${MOTION_CLASSES.hoverWash}`}
                      />
                      <Button
                        label={bi("Answer", "回复")}
                        trailingIcon="corner-down-left"
                        size="sm"
                        variant="primary"
                        disabled={currentCustomText().trim().length === 0}
                        testID="prompt-custom-submit"
                        onPress={submitSingleCustom}
                      />
                    </View>
                  </If>
                </View>
              );
            }}
          </If>

          {/* Mode 2: Multi-select with real interactive checkboxes + optional custom note */}
          <If when={analyzed()!.mode === "multi-select"}>
            {() => {
              const req = activeReq()!;
              const view = analyzed()! as Extract<AnalyzedPrompt, { mode: "multi-select" }>;
              return (
                <View>
                  <View class="border-b border-border px-3 py-2.5">
                    <Text class="text-sm font-semibold leading-5 text-popover-foreground">
                      {view.question}
                    </Text>
                  </View>

                  <Scroll fadingEdgeLength={{ start: 6, end: 6 }} class="max-h-60">
                    <Each of={view.options} key={(opt) => `${req.id}:m:${opt.index}:${opt.label}`}>
                      {(opt) => {
                        const isChecked = () => !!currentChecked()[opt().index];
                        return (
                          <RowButton
                            variant="sidebar"
                            selected={isChecked()}
                            accessibilityLabel={`Toggle ${opt().label}`}
                            testID={`prompt-multi-option-${opt().index}`}
                            class="w-full px-3 py-2.5"
                            onPress={() => toggleMultiOption(opt().index)}
                          >
                            <View class="w-full flex-row items-start gap-2.5">
                              <View
                                class={`mt-0.5 size-4 items-center justify-center rounded-xs border ${
                                  isChecked()
                                    ? "border-primary bg-primary"
                                    : "border-border-strong bg-surface-elevated"
                                }`}
                              >
                                <If when={isChecked()}>
                                  <Icon name="check" size={11} tone="primary-foreground" />
                                </If>
                              </View>
                              <View class="min-w-0 flex-1 gap-0.5">
                                <Text class="text-sm font-semibold text-foreground">
                                  {opt().label}
                                </Text>
                                <If when={opt().description.length > 0}>
                                  <Text class="text-xs leading-[18px] text-muted-foreground">
                                    {opt().description}
                                  </Text>
                                </If>
                              </View>
                            </View>
                          </RowButton>
                        );
                      }}
                    </Each>
                  </Scroll>

                  <View class="gap-2 border-t border-border bg-surface-subtle px-3 py-2">
                    <Input
                      testID="prompt-multi-custom-input"
                      value={currentCustomText()}
                      placeholder={bi("Optional custom answer or extra note…", "可选的自定义回答或补充说明…")}
                      accessibilityLabel={bi("Additional custom answer", "补充自定义回答")}
                      submitBehavior="submit"
                      onFocus={() => inputFocused.set(true)}
                      onBlur={() => inputFocused.set(false)}
                      onChange={({ value }) => {
                        ensureStateFor(req);
                        customText.set(value);
                      }}
                      onSubmit={() => submitMultiSelect(false)}
                      class={`h-7 w-full rounded-md border border-input bg-surface-elevated px-2.5 text-xs text-foreground placeholder:text-subtle-foreground focus:border-ring ${MOTION_CLASSES.hoverWash}`}
                    />
                    <View class="flex-row items-center justify-between gap-2">
                      <Text class="text-xs text-muted-foreground">
                        {selectedMultiCount() > 0
                          ? bi(`${selectedMultiCount()} selected`, `已选 ${selectedMultiCount()} 项`)
                          : bi("Select one or more options", "请选择一个或多个选项")}
                      </Text>
                      <View class="flex-row items-center gap-1.5">
                        <Button
                          label={bi("Skip", "跳过")}
                          size="xs"
                          variant="secondary"
                          testID="prompt-multi-skip"
                          onPress={() => submitMultiSelect(true)}
                        />
                        <Button
                          label={bi("Submit", "提交")}
                          trailingIcon="corner-down-left"
                          size="xs"
                          variant="primary"
                          disabled={
                            selectedMultiCount() === 0 && currentCustomText().trim().length === 0
                          }
                          testID="prompt-multi-submit"
                          onPress={() => submitMultiSelect(false)}
                        />
                      </View>
                    </View>
                  </View>
                </View>
              );
            }}
          </If>

          {/* Mode 3: Confirmation prompt */}
          <If when={analyzed()!.mode === "confirm"}>
            {() => {
              const req = activeReq()!;
              const view = analyzed()! as Extract<AnalyzedPrompt, { mode: "confirm" }>;
              return (
                <View class="gap-3 p-3">
                  <View class="gap-1">
                    <Text class="text-sm font-semibold text-popover-foreground">{view.title}</Text>
                    <If when={view.message.length > 0}>
                      <Text class="text-xs leading-5 text-muted-foreground">{view.message}</Text>
                    </If>
                  </View>
                  <View class="flex-row justify-end gap-2">
                    <Button
                      label={bi("Decline", "拒绝")}
                      size="sm"
                      variant="secondary"
                      testID="prompt-confirm-no"
                      onPress={() =>
                        sessionStore.respondExtensionUi({ id: req.id, confirmed: false })
                      }
                    />
                    <Button
                      label={bi("Confirm", "确认")}
                      size="sm"
                      variant="primary"
                      testID="prompt-confirm-yes"
                      onPress={() =>
                        sessionStore.respondExtensionUi({ id: req.id, confirmed: true })
                      }
                    />
                  </View>
                </View>
              );
            }}
          </If>

          {/* Mode 4: Plain text input */}
          <If when={analyzed()!.mode === "input"}>
            {() => {
              const req = activeReq()!;
              const view = analyzed()! as Extract<AnalyzedPrompt, { mode: "input" }>;
              return (
                <View class="gap-2.5 p-3">
                  <Text class="text-sm font-semibold leading-5 text-popover-foreground">
                    {view.title}
                  </Text>
                  <View class="flex-row items-center gap-2">
                    <Input
                      testID="prompt-plain-input"
                      value={currentCustomText()}
                      placeholder={view.placeholder ?? bi("Type your response…", "请输入回复…")}
                      accessibilityLabel={view.title}
                      submitBehavior="submit"
                      onFocus={() => inputFocused.set(true)}
                      onBlur={() => inputFocused.set(false)}
                      onChange={({ value }) => {
                        ensureStateFor(req);
                        customText.set(value);
                      }}
                      onSubmit={() =>
                        sessionStore.respondExtensionUi({
                          id: req.id,
                          value: currentCustomText(),
                        })
                      }
                      class={`h-8 flex-1 rounded-md border border-input bg-surface-elevated px-2.5 text-sm text-foreground placeholder:text-subtle-foreground focus:border-ring ${MOTION_CLASSES.hoverWash}`}
                    />
                    <Button
                      label={bi("Submit", "提交")}
                      trailingIcon="corner-down-left"
                      size="sm"
                      variant="primary"
                      testID="prompt-plain-submit"
                      onPress={() =>
                        sessionStore.respondExtensionUi({
                          id: req.id,
                          value: currentCustomText(),
                        })
                      }
                    />
                  </View>
                </View>
              );
            }}
          </If>

          {/* Mode 5: Multiline editor */}
          <If when={analyzed()!.mode === "editor"}>
            {() => {
              const req = activeReq()!;
              const view = analyzed()! as Extract<AnalyzedPrompt, { mode: "editor" }>;
              return (
                <View class="gap-2.5 p-3">
                  <Field
                    label={view.title}
                    value={currentEditorText()}
                    onChange={(v) => {
                      ensureStateFor(req);
                      editorText.set(v);
                    }}
                    multiline
                    mono
                    testID="prompt-editor-textarea"
                  />
                  <View class="flex-row justify-end gap-2">
                    <Button
                      label={bi("Cancel", "取消")}
                      size="sm"
                      variant="secondary"
                      onPress={cancelActive}
                    />
                    <Button
                      label={bi("Save", "保存")}
                      size="sm"
                      variant="primary"
                      testID="prompt-editor-submit"
                      onPress={() =>
                        sessionStore.respondExtensionUi({
                          id: req.id,
                          value: currentEditorText(),
                        })
                      }
                    />
                  </View>
                </View>
              );
            }}
          </If>
        </View>
      </View>
    </If>
  );
}
