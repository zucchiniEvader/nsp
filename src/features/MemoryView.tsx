import { computed, platform, Scroll, signal, Text, View, type InputRef } from "nsh";
import { Input as BaseInput } from "nsh/base";
import { revealPath, titleBar } from "nsh/desktop";
import { type MemoryNoteSummary } from "nsp-native";
import { bi } from "../i18n";
import { formatRelativeTime } from "../pi/types";
import {
  formatBytes,
  measureDraft,
  MEMORY_CATEGORIES,
  memoryStore,
  type MemoryCategory,
  type MemoryTab,
} from "../store/memory";
import { sessionStore } from "../store/session";
import {
  Badge,
  Button,
  CAPTION_STYLE,
  Icon,
  IconButton,
  LiveDot,
  MOTION_CLASSES,
  RowButton,
  SearchField,
  SegmentedGroup,
  SegmentedItem,
  Select,
  type BadgeTone,
  type SelectItem,
} from "../ui";

function categoryLabel(value: string, fallback: string): string {
  switch (value.toLowerCase()) {
    case "user":
      return bi("User", "用户偏好");
    case "feedback":
      return bi("Feedback", "反馈纠正");
    case "project":
      return bi("Project", "项目知识");
    case "reference":
      return bi("Reference", "参考资料");
    default:
      return fallback;
  }
}

function categoryFilterItems(): SelectItem[] {
  return [
    { value: "all", title: bi("All categories", "全部分类"), group: bi("Filter", "筛选") },
    ...MEMORY_CATEGORIES.map((c) => ({
      value: c.value,
      title: categoryLabel(c.value, c.label),
      group: bi("Category", "分类"),
    })),
  ];
}

function categorySelectItems(): SelectItem[] {
  return MEMORY_CATEGORIES.map((c) => ({
    value: c.value,
    title: categoryLabel(c.value, c.label),
  }));
}

function categoryTone(category: string): BadgeTone {
  switch (category.toLowerCase()) {
    case "user":
      return "info";
    case "feedback":
      return "warning";
    case "project":
      return "success";
    case "reference":
      return "neutral";
    default:
      return "neutral";
  }
}

function shortenPath(p: string): string {
  const homeMatch = /^(\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)/.exec(p);
  if (homeMatch) {
    return `~${p.slice(homeMatch[1].length)}`;
  }
  return p;
}

function NoteRow(props: { note: () => MemoryNoteSummary }) {
  const n = props.note;
  return (
    <View
      testID={`memory-note-row-${n().slug}`}
      class="gap-1.5 rounded-lg border border-border bg-card px-4 py-3"
    >
      <View class="flex-row items-start justify-between gap-3">
        <View class="min-w-0 flex-1 gap-1">
          <View class="flex-row flex-wrap items-center gap-2">
            <Text class="text-sm font-semibold text-card-foreground">{n().title}</Text>
            <Badge label={n().category} tone={categoryTone(n().category)} />
            <Text class="font-mono text-xs text-subtle-foreground">
              {`notes/${n().slug}.md`}
            </Text>
          </View>
          <If when={n().summary.trim().length > 0}>
            <Text class="line-clamp-2 text-xs leading-5 text-muted-foreground">
              {n().summary}
            </Text>
          </If>
        </View>

        <View class="shrink-0 flex-row items-center gap-1.5">
          <Button
            label={bi("Edit", "编辑")}
            icon="pencil"
            size="xs"
            variant="secondary"
            testID={`memory-edit-note-${n().slug}`}
            onPress={() => void memoryStore.openNote(n())}
          />
          <Button
            label={bi("Delete", "删除")}
            icon="trash"
            size="xs"
            variant="danger"
            disabled={memoryStore.saving()}
            testID={`memory-delete-note-${n().slug}`}
            onPress={() => void memoryStore.deleteNote(n().slug)}
          />
        </View>
      </View>

      <Text class="tabular-nums text-subtle-foreground" style={CAPTION_STYLE}>
        {bi(
          `${n().lineCount} ${n().lineCount === 1 ? "line" : "lines"} · ${formatBytes(n().byteSize)} · Updated ${formatRelativeTime(n().updatedMs)}`,
          `${n().lineCount} 行 · ${formatBytes(n().byteSize)} · 更新于 ${formatRelativeTime(n().updatedMs)}`,
        )}
      </Text>
    </View>
  );
}

function NoteEditorPane() {
  const draft = () => memoryStore.editingNote();
  const bodyFocused = signal(false);

  return (
    <If when={draft()}>
      {(d) => (
        <View class="min-h-0 flex-1 flex-col">
          {/* Sub-header */}
          <View class="flex-row items-center justify-between gap-2 border-b border-border bg-surface-subtle px-5 py-2">
            <View class="flex-row items-center gap-2">
              <Button
                label={bi("All notes", "全部笔记")}
                icon="arrow-left"
                size="xs"
                variant="ghost"
                testID="memory-note-back-btn"
                onPress={() => memoryStore.closeNoteEditor()}
              />
              <View class="h-3.5 w-px bg-border" />
              <Text class="text-xs font-semibold text-foreground">
                {d().isNew ? bi("New topic note", "新建主题笔记") : `notes/${d().originalSlug}.md`}
              </Text>
            </View>
            <If when={!d().isNew && d().originalSlug}>
              <Button
                label={bi("Delete note", "删除笔记")}
                icon="trash"
                size="xs"
                variant="danger"
                disabled={memoryStore.saving()}
                onPress={() => {
                  const slug = d().originalSlug;
                  if (slug) void memoryStore.deleteNote(slug);
                }}
              />
            </If>
          </View>

          {/* Structured metadata fields */}
          <View class="gap-2.5 border-b border-border px-5 py-3">
            <View class="flex-row items-end gap-2.5">
              <View class="min-w-0 flex-1 gap-1">
                <Text class="text-subtle-foreground" style={CAPTION_STYLE}>
                  {bi("Title", "标题")}
                </Text>
                <BaseInput
                  testID="memory-note-title-input"
                  value={d().title}
                  placeholder={bi("e.g. Build & test conventions", "例如：构建与测试规范")}
                  accessibilityLabel={bi("Note title", "笔记标题")}
                  onChange={({ value }) => memoryStore.updateNoteDraft({ title: value })}
                  class={`h-8 rounded-md border border-input bg-surface-elevated px-2.5 text-sm text-foreground placeholder:text-subtle-foreground focus:border-ring ${MOTION_CLASSES.hoverWash}`}
                />
              </View>

              <View class="w-36 shrink-0 gap-1">
                <Text class="text-subtle-foreground" style={CAPTION_STYLE}>
                  {bi("Category", "分类")}
                </Text>
                <Select
                  value={d().category}
                  items={categorySelectItems()}
                  size="md"
                  accessibilityLabel={bi("Note category", "笔记分类")}
                  onChange={(val) => {
                    if (val) memoryStore.updateNoteDraft({ category: val as MemoryCategory });
                  }}
                />
              </View>
            </View>

            <View class="flex-row items-end gap-2.5">
              <View class="w-48 shrink-0 gap-1">
                <Text class="text-subtle-foreground" style={CAPTION_STYLE}>
                  {bi("Slug (filename)", "文件名标识 (Slug)")}
                </Text>
                <BaseInput
                  testID="memory-note-slug-input"
                  value={d().slug}
                  placeholder="auto-from-title"
                  accessibilityLabel={bi("Note slug", "笔记标识")}
                  onChange={({ value }) => memoryStore.updateNoteDraft({ slug: value })}
                  class={`h-8 rounded-md border border-input bg-surface-elevated px-2.5 font-mono text-xs text-foreground placeholder:text-subtle-foreground focus:border-ring ${MOTION_CLASSES.hoverWash}`}
                />
              </View>

              <View class="min-w-0 flex-1 gap-1">
                <Text class="text-subtle-foreground" style={CAPTION_STYLE}>
                  {bi("One-line summary", "一句话摘要")}
                </Text>
                <BaseInput
                  testID="memory-note-desc-input"
                  value={d().description}
                  placeholder={bi("Shown in the index & search snippets", "显示在索引和搜索摘要中")}
                  accessibilityLabel={bi("Note summary", "笔记摘要")}
                  onChange={({ value }) => memoryStore.updateNoteDraft({ description: value })}
                  class={`h-8 rounded-md border border-input bg-surface-elevated px-2.5 text-xs text-foreground placeholder:text-subtle-foreground focus:border-ring ${MOTION_CLASSES.hoverWash}`}
                />
              </View>
            </View>
          </View>

          {/* Markdown body editor */}
          <View class="min-h-0 flex-1 px-5 py-3">
            <View
              class={`min-h-0 flex-1 overflow-hidden rounded-lg border bg-surface-elevated ${MOTION_CLASSES.hoverWash}`}
              classList={{
                "border-ring": bodyFocused(),
                "border-input": !bodyFocused(),
              }}
            >
              <BaseInput
                testID="memory-note-body-input"
                multiline
                value={d().body}
                placeholder={bi(
                  "Write durable facts, verified commands, preferences, or architecture notes in Markdown…",
                  "使用 Markdown 记录长期有效的事实、验证过的命令、个人偏好或架构说明…",
                )}
                accessibilityLabel={bi("Note Markdown content", "笔记 Markdown 正文")}
                onFocus={() => bodyFocused.set(true)}
                onBlur={() => bodyFocused.set(false)}
                onChange={({ value }) => memoryStore.updateNoteDraft({ body: value })}
                class="h-full w-full bg-transparent p-3 font-mono text-xs leading-5 text-foreground placeholder:text-subtle-foreground"
              />
            </View>
          </View>

          {/* Pinned footer */}
          <View class="flex-row items-center justify-between gap-2 border-t border-border px-5 py-2.5">
            <Text class="text-xs text-subtle-foreground">
              {bi(
                "Stored as plain Markdown with YAML frontmatter; read on demand via memory_read.",
                "以含 YAML frontmatter 的纯 Markdown 保存；Pi 通过 memory_read 按需读取。",
              )}
            </Text>
            <View class="shrink-0 flex-row items-center gap-2">
              <Button
                label={bi("Cancel", "取消")}
                size="sm"
                variant="secondary"
                onPress={() => memoryStore.closeNoteEditor()}
              />
              <Button
                label={memoryStore.saving() ? bi("Saving…", "保存中…") : bi("Save note", "保存笔记")}
                icon="save"
                size="sm"
                variant="primary"
                disabled={memoryStore.saving()}
                testID="memory-save-note-btn"
                onPress={() => void memoryStore.saveNoteDraft()}
              />
            </View>
          </View>
        </View>
      )}
    </If>
  );
}

function NotesTabPane(props: { searchInputRef?: (input: InputRef) => void }) {
  const filteredNotes = computed(() => {
    const snap = memoryStore.snapshot();
    if (!snap) return [];
    const q = memoryStore.notesSearch().trim().toLowerCase();
    const cat = memoryStore.categoryFilter();
    return snap.notes.filter((note) => {
      if (cat !== "all" && note.category.toLowerCase() !== cat) return false;
      if (!q) return true;
      return (
        note.title.toLowerCase().includes(q) ||
        note.slug.toLowerCase().includes(q) ||
        note.summary.toLowerCase().includes(q) ||
        note.category.toLowerCase().includes(q)
      );
    });
  });

  return (
    <If when={memoryStore.editingNote() === null} else={<NoteEditorPane />}>
      <View class="min-h-0 flex-1 flex-col">
        {/* Filter + New note bar */}
        <View class="flex-row items-center gap-2 border-b border-border px-5 py-2.5">
          <SearchField
            ref={(node) => props.searchInputRef?.(node)}
            value={memoryStore.notesSearch()}
            onChange={(val) => memoryStore.notesSearch.set(val)}
            placeholder={bi("Filter topic notes…", "筛选主题笔记…")}
            accessibilityLabel={bi("Filter topic notes", "筛选主题笔记")}
            testID="memory-notes-search"
            class="flex-1"
          />
          <View class="w-36 shrink-0">
            <Select
              value={memoryStore.categoryFilter()}
              items={categoryFilterItems()}
              size="sm"
              accessibilityLabel={bi("Filter notes by category", "按分类筛选笔记")}
              onChange={(val) => {
                if (val) memoryStore.categoryFilter.set(val as MemoryCategory | "all");
              }}
            />
          </View>
          <Button
            label={bi("New note", "新建笔记")}
            icon="plus"
            size="sm"
            variant="primary"
            testID="memory-new-note-btn"
            onPress={() => memoryStore.startNewNote()}
          />
        </View>

        <Scroll class="min-h-0 flex-1">
          <If
            when={filteredNotes().length > 0}
            else={
              <View class="items-start gap-3 px-5 py-8">
                <Text class="text-sm font-semibold text-foreground">
                  {(memoryStore.snapshot()?.notes.length ?? 0) === 0
                    ? bi("No topic notes yet", "暂无主题笔记")
                    : bi("No matching notes", "没有匹配的笔记")}
                </Text>
                <Text class="max-w-[520px] text-xs leading-5 text-muted-foreground">
                  {(memoryStore.snapshot()?.notes.length ?? 0) === 0
                    ? bi(
                        "Topic notes store detailed preferences, recurring corrections, and project knowledge outside the always-loaded MEMORY.md index. Pi reads and writes them via memory_read / memory_write.",
                        "主题笔记用于存放详细偏好、高频纠正和项目知识，独立于常驻加载的 MEMORY.md 索引。Pi 可通过 memory_read / memory_write 按需读写。",
                      )
                    : bi(
                        "Try a broader search term or switch the category filter.",
                        "尝试换一个关键词或切换分类筛选。",
                      )}
                </Text>
                <View class="flex-row items-center gap-2 pt-1">
                  <Button
                    label={bi("Create note", "创建笔记")}
                    icon="plus"
                    size="xs"
                    variant="primary"
                    onPress={() => memoryStore.startNewNote()}
                  />
                  <Button
                    label={
                      memoryStore.dreaming()
                        ? bi("Dreaming…", "整理中…")
                        : bi("Dream from sessions", "从历史会话整理记忆")
                    }
                    icon="sparkles"
                    size="xs"
                    variant="secondary"
                    disabled={memoryStore.dreaming()}
                    onPress={() => void memoryStore.runDream()}
                  />
                </View>
              </View>
            }
          >
            <View class="gap-2 p-4">
              <Each of={filteredNotes()} key={(n) => n.slug}>
                {(note) => <NoteRow note={note} />}
              </Each>
            </View>
          </If>
        </Scroll>
      </View>
    </If>
  );
}

function IndexTabPane() {
  const editorFocused = signal(false);
  const snap = () => memoryStore.snapshot();
  const dirty = () => memoryStore.isIndexDirty();
  const draftMetrics = computed(() => measureDraft(memoryStore.indexDraft()));
  const overBudget = () => {
    const maxLines = snap()?.maxLines ?? 200;
    const maxBytes = snap()?.maxBytes ?? 25600;
    return draftMetrics().lines > maxLines || draftMetrics().bytes > maxBytes;
  };

  return (
    <View class="min-h-0 flex-1 flex-col">
      {/* Explanation strip */}
      <View class="flex-row items-center justify-between gap-3 border-b border-border bg-surface-subtle px-5 py-2">
        <Text class="min-w-0 flex-1 text-xs text-muted-foreground">
          {bi(
            "Always injected at session start as a compact pointer index (≤ 200 lines / 25 KB). Put details in topic notes.",
            "每次会话启动时自动注入的精简索引（≤ 200 行 / 25 KB），详细内容建议放入主题笔记。",
          )}
        </Text>
        <If when={memoryStore.indexDraft().trim().length === 0}>
          <Button
            label={bi("Insert template", "插入模板")}
            size="xs"
            variant="secondary"
            testID="memory-insert-template-btn"
            onPress={() => memoryStore.insertStarterIndex()}
          />
        </If>
      </View>

      {/* Over-budget warning strip */}
      <If when={overBudget()}>
        <View class="flex-row items-center gap-2 border-b border-border bg-destructive-soft px-5 py-2">
          <LiveDot active={false} tone="danger" size={6} />
          <Text class="text-xs text-destructive">
            {`MEMORY.md exceeds the 200-line / 25 KB injection ceiling (${draftMetrics().lines} lines · ${formatBytes(draftMetrics().bytes)}). Lines past the cap are truncated at session boot — move details into Notes or run Dream.`}
          </Text>
        </View>
      </If>

      {/* Full-height monospace editor */}
      <View class="min-h-0 flex-1 px-5 py-3">
        <View
          class={`min-h-0 flex-1 overflow-hidden rounded-lg border bg-surface-elevated ${MOTION_CLASSES.hoverWash}`}
          classList={{
            "border-ring": editorFocused(),
            "border-input": !editorFocused(),
          }}
        >
          <BaseInput
            testID="memory-index-input"
            multiline
            value={memoryStore.indexDraft()}
            placeholder={`# ${memoryStore.activeScope() === "global" ? "Global" : snap()?.projectName || "Project"} Memory\n\nAdd concise pointers to durable preferences, architecture decisions, and topic notes…`}
            accessibilityLabel="MEMORY.md index editor"
            onFocus={() => editorFocused.set(true)}
            onBlur={() => editorFocused.set(false)}
            onChange={({ value }) => memoryStore.indexDraft.set(value)}
            class="h-full w-full bg-transparent p-3 font-mono text-xs leading-5 text-foreground placeholder:text-subtle-foreground"
          />
        </View>
      </View>

      {/* Pinned action bar */}
      <View class="flex-row items-center justify-between gap-3 border-t border-border px-5 py-2.5">
        <View class="min-w-0 flex-1 flex-row items-center gap-2 overflow-hidden">
          <Text class="truncate font-mono text-xs text-subtle-foreground">
            {snap() ? shortenPath(snap()!.indexPath) : ""}
          </Text>
          <If when={dirty()}>
            <Badge label={bi("Unsaved", "未保存")} tone="warning" />
          </If>
        </View>

        <View class="shrink-0 flex-row items-center gap-2">
          <Button
            label={bi("Revert", "还原")}
            icon="rotate-ccw"
            size="sm"
            variant="secondary"
            disabled={!dirty() || memoryStore.saving()}
            onPress={() => memoryStore.revertIndex()}
          />
          <Button
            label={memoryStore.saving() ? bi("Saving…", "保存中…") : bi("Save MEMORY.md", "保存 MEMORY.md")}
            icon="save"
            size="sm"
            variant="primary"
            disabled={!dirty() || memoryStore.saving()}
            testID="memory-save-index-btn"
            onPress={() => void memoryStore.saveIndex()}
          />
        </View>
      </View>
    </View>
  );
}

function RulesTabPane() {
  const editorFocused = signal(false);
  const snap = () => memoryStore.snapshot();
  const instr = () => snap()?.instructions ?? null;
  const dirty = () => memoryStore.isInstructionsDirty();

  return (
    <View class="min-h-0 flex-1 flex-col">
      <View class="flex-row items-center justify-between gap-3 border-b border-border bg-surface-subtle px-5 py-2">
        <Text class="min-w-0 flex-1 text-xs text-muted-foreground">
          {bi(
            `Static human-authored rules automatically loaded by Pi (${instr()?.kind ?? "AGENTS.md"}). Keep permanent conventions and commands here; let Auto Memory track evolving learnings.`,
            `由 Pi 自动加载的静态人工规则文件（${instr()?.kind ?? "AGENTS.md"}）。建议将固定规范与常用命令写在这里，持续演进的经验交给自动记忆。`,
          )}
        </Text>
        <If when={instr()?.exists}>
          <Button
            label={bi("Reveal file", "显示文件")}
            icon="external-link"
            size="xs"
            variant="secondary"
            onPress={() => {
              const p = instr()?.path;
              if (p) void revealPath(p);
            }}
          />
        </If>
      </View>

      <View class="min-h-0 flex-1 px-5 py-3">
        <View
          class={`min-h-0 flex-1 overflow-hidden rounded-lg border bg-surface-elevated ${MOTION_CLASSES.hoverWash}`}
          classList={{
            "border-ring": editorFocused(),
            "border-input": !editorFocused(),
          }}
        >
          <BaseInput
            testID="memory-rules-input"
            multiline
            value={memoryStore.instructionsDraft()}
            placeholder={`# ${instr()?.kind ?? "AGENTS.md"}\n\nDocument build commands, architecture constraints, and coding standards for Pi…`}
            accessibilityLabel="Static instructions editor"
            onFocus={() => editorFocused.set(true)}
            onBlur={() => editorFocused.set(false)}
            onChange={({ value }) => memoryStore.instructionsDraft.set(value)}
            class="h-full w-full bg-transparent p-3 font-mono text-xs leading-5 text-foreground placeholder:text-subtle-foreground"
          />
        </View>
      </View>

      <View class="flex-row items-center justify-between gap-3 border-t border-border px-5 py-2.5">
        <View class="min-w-0 flex-1 flex-row items-center gap-2 overflow-hidden">
          <Text class="truncate font-mono text-xs text-subtle-foreground">
            {instr() ? shortenPath(instr()!.path) : ""}
          </Text>
          <If when={instr() && !instr()!.exists}>
            <Badge label={bi("Not created", "未创建")} tone="neutral" />
          </If>
          <If when={dirty()}>
            <Badge label={bi("Unsaved", "未保存")} tone="warning" />
          </If>
        </View>

        <View class="shrink-0 flex-row items-center gap-2">
          <Button
            label={bi("Revert", "还原")}
            icon="rotate-ccw"
            size="sm"
            variant="secondary"
            disabled={!dirty() || memoryStore.saving()}
            onPress={() => memoryStore.revertInstructions()}
          />
          <Button
            label={
              memoryStore.saving()
                ? bi("Saving…", "保存中…")
                : bi(`Save ${instr()?.kind ?? "AGENTS.md"}`, `保存 ${instr()?.kind ?? "AGENTS.md"}`)
            }
            icon="save"
            size="sm"
            variant="primary"
            disabled={!dirty() || memoryStore.saving()}
            testID="memory-save-rules-btn"
            onPress={() => void memoryStore.saveInstructions()}
          />
        </View>
      </View>
    </View>
  );
}

/** Embeddable two-pane Memory workbench (scope rail + MEMORY.md / Notes / AGENTS.md + Dream banner). */
export function MemoryWorkbench(props: {
  notesSearchRef?: (input: InputRef) => void;
}) {
  const snap = () => memoryStore.snapshot();
  const overview = () => memoryStore.overview();
  const projects = () => sessionStore.projects();

  const indexMetrics = computed(() => {
    if (memoryStore.activeTab() === "index") {
      return measureDraft(memoryStore.indexDraft());
    }
    const s = snap();
    return { lines: s?.indexLines ?? 0, bytes: s?.indexBytes ?? 0 };
  });

  const budgetToneClass = () => {
    const s = snap();
    const maxL = s?.maxLines ?? 200;
    const maxB = s?.maxBytes ?? 25600;
    const m = indexMetrics();
    if (m.lines > maxL || m.bytes > maxB) return "text-destructive font-semibold";
    if (m.lines >= maxL * 0.8 || m.bytes >= maxB * 0.8) return "text-warning";
    return "text-muted-foreground";
  };

  const dreamCaption = () => {
    const s = snap();
    if (!s) return "";
    const parts: string[] = [];
    if (s.lastDream) {
      parts.push(bi(`Dreamed ${formatRelativeTime(s.lastDream.timestampMs)}`, `上次整理 ${formatRelativeTime(s.lastDream.timestampMs)}`));
    } else {
      parts.push(bi("Never dreamed", "尚未整理"));
    }
    if (s.recentSessionCount > 0) {
      parts.push(
        bi(
          `${s.recentSessionCount} ${s.recentSessionCount === 1 ? "session" : "sessions"} ready`,
          `${s.recentSessionCount} 个新会话待整理`,
        ),
      );
    }
    return parts.join(" · ");
  };

  return (
    <View testID="memory-view" class="min-h-0 flex-1 flex-row">
      {/* Scope Rail */}
      <View class="w-[216px] shrink-0 flex-col border-r border-border bg-sidebar">
        <Scroll class="min-h-0 flex-1">
          {/* Global Scope */}
          <View class="px-3.5 pt-3 pb-1.5">
            <Text class="text-subtle-foreground" style={CAPTION_STYLE}>
              {bi("Global", "全局")}
            </Text>
          </View>
          <View class="px-2">
            <RowButton
              variant="ghost"
              selected={memoryStore.activeScope() === "global"}
              accessibilityLabel={bi("Open Global memory", "打开全局记忆")}
              testID="memory-scope-global"
              class="w-full rounded-md px-2.5 py-2 hover:bg-sidebar-accent selected:bg-sidebar-accent"
              onPress={() => void memoryStore.selectScope("global", null)}
            >
              <View class="w-full flex-row items-center gap-2">
                <Icon
                  name="brain"
                  size={13}
                  tone={memoryStore.activeScope() === "global" ? "sidebar-foreground" : "muted-foreground"}
                />
                <View class="min-w-0 flex-1">
                  <Text
                    class={`truncate text-xs text-sidebar-foreground ${
                      memoryStore.activeScope() === "global" ? "font-semibold" : ""
                    }`}
                  >
                    {bi("Global", "全局")}
                  </Text>
                  <Text class="truncate text-subtle-foreground" style={CAPTION_STYLE}>
                    {bi("All projects & Bot", "所有项目与 Bot")}
                  </Text>
                </View>
                <View class="shrink-0 flex-row items-center gap-1.5">
                  <If when={overview()?.globalOverBudget}>
                    <LiveDot active={false} tone="warning" size={6} />
                  </If>
                  <Text class="tabular-nums text-xs text-subtle-foreground">
                    {String(overview()?.globalNoteCount ?? 0)}
                  </Text>
                </View>
              </View>
            </RowButton>
          </View>

          {/* Project Scopes */}
          <View class="px-3.5 pt-4 pb-1.5">
            <Text class="text-subtle-foreground" style={CAPTION_STYLE}>
              {bi("Projects", "项目")}
            </Text>
          </View>

          <If
            when={projects().length > 0}
            else={
              <View class="mx-2 rounded-lg border border-sidebar-border bg-card px-3 py-3">
                <Text class="text-xs leading-5 text-subtle-foreground">
                  {bi(
                    "Add a project in the sidebar to inspect repository memory.",
                    "在左侧边栏添加项目后即可查看对应仓库的记忆。",
                  )}
                </Text>
              </View>
            }
          >
            <View class="gap-0.5 px-2 pb-2">
              <Each of={projects()} key={(p) => p.path}>
                {(proj) => {
                  const selected = () =>
                    memoryStore.activeScope() === "project" &&
                    memoryStore.activeProjectPath() === proj().path;
                  const stat = () => memoryStore.statForProject(proj().path);
                  return (
                    <RowButton
                      variant="ghost"
                      selected={selected()}
                      accessibilityLabel={`Open memory for ${proj().name}`}
                      testID={`memory-scope-project-${proj().name}`}
                      class="w-full rounded-md px-2.5 py-2 hover:bg-sidebar-accent selected:bg-sidebar-accent"
                      onPress={() => void memoryStore.selectScope("project", proj().path)}
                    >
                      <View class="w-full flex-row items-center gap-2">
                        <Icon
                          name="folder"
                          size={13}
                          tone={selected() ? "sidebar-foreground" : "muted-foreground"}
                        />
                        <Text
                          class={`min-w-0 flex-1 truncate text-xs text-sidebar-foreground ${
                            selected() ? "font-semibold" : ""
                          }`}
                        >
                          {proj().name}
                        </Text>
                        <View class="shrink-0 flex-row items-center gap-1.5">
                          <If when={stat().overBudget}>
                            <LiveDot active={false} tone="warning" size={6} />
                          </If>
                          <Text class="tabular-nums text-xs text-subtle-foreground">
                            {String(stat().noteCount)}
                          </Text>
                        </View>
                      </View>
                    </RowButton>
                  );
                }}
              </Each>
            </View>
          </If>
        </Scroll>

        {/* Bridge Status Footer */}
        <View class="gap-1 border-t border-sidebar-border px-3 py-2.5">
          <View class="flex-row items-center gap-1.5">
            <LiveDot active={false} tone="success" size={6} />
            <Text class="text-sidebar-foreground" style={CAPTION_STYLE}>
              {bi("Pi Bridge Active", "Pi 桥接已启用")}
            </Text>
          </View>
          <Text class="text-xs leading-4 text-subtle-foreground">
            {bi(
              "Auto-injects MEMORY.md & exposes memory_* + timer_* tools in every session.",
              "在每个会话中自动注入 MEMORY.md 并开放 memory_* 与 timer_* 工具。",
            )}
          </Text>
        </View>
      </View>

      {/* Right Workspace */}
      <View class="min-w-0 flex-1 flex-col bg-background">
        {/* Tabs + Budget Readout + Scope Dream Action */}
        <View class="flex-row flex-wrap items-center justify-between gap-2 border-b border-border px-5 py-2.5">
          <SegmentedGroup>
            <SegmentedItem
              label="MEMORY.md"
              selected={memoryStore.activeTab() === "index"}
              testID="memory-tab-index"
              class="flex-none px-3"
              onSelect={() => memoryStore.activeTab.set("index")}
            />
            <SegmentedItem
              label={`${bi("Notes", "笔记")} (${snap()?.notes.length ?? 0})`}
              selected={memoryStore.activeTab() === "notes"}
              testID="memory-tab-notes"
              class="flex-none px-3"
              onSelect={() => memoryStore.activeTab.set("notes")}
            />
            <SegmentedItem
              label={snap()?.instructions.kind ?? "AGENTS.md"}
              selected={memoryStore.activeTab() === "rules"}
              testID="memory-tab-rules"
              class="flex-none px-3"
              onSelect={() => memoryStore.activeTab.set("rules")}
            />
          </SegmentedGroup>

          <View class="flex-row items-center gap-2">
            <Text
              testID="memory-budget-readout"
              class={`tabular-nums text-xs ${budgetToneClass()}`}
            >
              {bi(
                `${indexMetrics().lines} / ${snap()?.maxLines ?? 200} lines · ${formatBytes(indexMetrics().bytes)} / 25 KB`,
                `${indexMetrics().lines} / ${snap()?.maxLines ?? 200} 行 · ${formatBytes(indexMetrics().bytes)} / 25 KB`,
              )}
            </Text>
            <If when={dreamCaption().length > 0}>
              <Text class="text-xs text-subtle-foreground">·</Text>
              <Text class="tabular-nums text-xs text-subtle-foreground">
                {dreamCaption()}
              </Text>
            </If>
            <Button
              label={memoryStore.dreaming() ? bi("Dreaming…", "整理中…") : bi("Dream scope", "整理此范围")}
              icon="sparkles"
              size="xs"
              variant="secondary"
              disabled={memoryStore.dreaming()}
              testID="memory-dream-btn"
              onPress={() => void memoryStore.runDream()}
            />
          </View>
        </View>

        {/* Error Banner */}
        <If when={memoryStore.error()}>
          {(err) => (
            <View class="flex-row items-center justify-between gap-2 border-b border-border bg-destructive-soft px-5 py-2">
              <Text class="min-w-0 flex-1 text-xs text-destructive">{err()}</Text>
              <IconButton
                icon="x"
                size="xs"
                variant="ghost"
                accessibilityLabel="Dismiss error"
                onPress={() => memoryStore.error.set(null)}
              />
            </View>
          )}
        </If>

        {/* Transient Saved Feedback */}
        <If when={!memoryStore.lastDreamResult() ? memoryStore.feedback() : null}>
          {(msg) => (
            <View class="flex-row items-center gap-2 border-b border-border bg-success-soft px-5 py-2">
              <LiveDot active={false} tone="success" size={6} />
              <Text class="text-xs text-success">{msg()}</Text>
            </View>
          )}
        </If>

        {/* Dream Consolidation Summary Banner */}
        <If when={memoryStore.lastDreamResult()}>
          {(res) => (
            <View
              testID="memory-dream-result-banner"
              class="flex-row items-start justify-between gap-3 border-b border-border bg-surface-subtle px-5 py-2.5"
            >
              <View class="min-w-0 flex-1 gap-1">
                <View class="flex-row flex-wrap items-center gap-2">
                  <LiveDot
                    active={false}
                    tone={res().ok ? "success" : "danger"}
                    size={6}
                  />
                  <Text class="text-xs font-semibold text-foreground">
                    {res().ok
                      ? bi("Dream consolidation complete", "记忆整理完成")
                      : bi("Dream consolidation failed", "记忆整理失败")}
                  </Text>
                  <If when={res().record}>
                    {(rec) => (
                      <Text class="tabular-nums text-subtle-foreground" style={CAPTION_STYLE}>
                        {`${rec().sessionsScanned} sessions · ${rec().notesBefore} → ${rec().notesAfter} notes · ${rec().indexLines} lines`}
                      </Text>
                    )}
                  </If>
                </View>
                <Text class="text-xs leading-5 text-muted-foreground">
                  {res().record?.summary || res().error || res().output}
                </Text>
              </View>
              <IconButton
                icon="x"
                size="xs"
                variant="ghost"
                accessibilityLabel="Dismiss dream summary"
                onPress={() => memoryStore.lastDreamResult.set(null)}
              />
            </View>
          )}
        </If>

        {/* Active Tab Content */}
        <If
          when={!memoryStore.loading() || snap() !== null}
          else={
            <View class="flex-1 items-center justify-center">
              <Text class="text-xs text-muted-foreground">
                {bi("Loading memory…", "正在加载记忆…")}
              </Text>
            </View>
          }
        >
          <If when={memoryStore.activeTab() === "index"}>
            <IndexTabPane />
          </If>
          <If when={memoryStore.activeTab() === "notes"}>
            <NotesTabPane searchInputRef={props.notesSearchRef} />
          </If>
          <If when={memoryStore.activeTab() === "rules"}>
            <RulesTabPane />
          </If>
        </If>
      </View>
    </View>
  );
}

export function MemoryView(props: {
  onClose: () => void;
  notesSearchRef?: (input: InputRef) => void;
}) {
  const isMac = platform.os === "macos";
  const mod = isMac ? "⌘" : "Ctrl+";
  const snap = () => memoryStore.snapshot();
  const overview = () => memoryStore.overview();
  const scopeTitle = () =>
    memoryStore.activeScope() === "global" ? "Global" : snap()?.projectName || "Project";

  return (
    <View class="min-h-0 flex-1 flex-col bg-background">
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
              accessibilityLabel="Show sidebar"
              tooltip="Show sidebar"
              tooltipShortcut={`${mod}B`}
              onPress={() => sessionStore.toggleSidebar()}
            />
          </If>
          <Button
            label="Back"
            icon="arrow-left"
            size="xs"
            variant="ghost"
            testID="memory-back-btn"
            onPress={props.onClose}
          />
          <View class="h-3.5 w-px bg-border" />
          <Icon name="brain" size={14} tone="foreground" />
          <Text class="text-sm font-semibold text-foreground">Memory</Text>
          <Text class="text-xs text-subtle-foreground">/</Text>
          <Text class="truncate text-xs text-muted-foreground">{scopeTitle()}</Text>
        </View>
        <View desktop={{ windowDrag: false }} class="shrink-0 flex-row items-center gap-1.5">
          <IconButton
            icon="refresh-cw"
            size="xs"
            variant="ghost"
            accessibilityLabel="Refresh memory"
            tooltip="Refresh from disk"
            onPress={() => void memoryStore.refreshLive()}
          />
          <IconButton
            icon="external-link"
            size="xs"
            variant="ghost"
            accessibilityLabel="Reveal memory folder"
            tooltip={isMac ? "Reveal in Finder" : "Open memory folder"}
            onPress={() => {
              const target = snap()?.dirPath || overview()?.memoryRoot;
              if (target) void revealPath(target);
            }}
          />
        </View>
      </View>
      <MemoryWorkbench notesSearchRef={props.notesSearchRef} />
    </View>
  );
}
