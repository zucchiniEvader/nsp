import { computed, platform, Scroll, signal, Text, View } from "nsh";
import { Input as BaseInput } from "nsh/base";
import { revealPath } from "nsh/desktop";
import { type SkillRecord } from "nsp-native";
import { bi } from "../i18n";
import { sessionStore } from "../store/session";
import {
  skillsStore,
  type SkillSourceFilter,
  type SkillTargetDir,
} from "../store/skills";
import {
  Badge,
  Button,
  CAPTION_STYLE,
  Field,
  Icon,
  IconButton,
  LiveDot,
  MarkdownView,
  RowButton,
  SearchField,
  SegmentedGroup,
  SegmentedItem,
  Select,
  type BadgeTone,
  type DotTone,
  type SelectItem,
} from "../ui";

function shortenPath(p: string): string {
  return p.replace(/^\/Users\/[^/]+/, "~").replace(/^\/home\/[^/]+/, "~");
}

function sourceBadgeInfo(source: string): { label: string; tone: BadgeTone } {
  switch (source) {
    case "agents-global":
      return { label: ".agents", tone: "info" };
    case "agents-project":
      return { label: bi("Project .agents", "项目 .agents"), tone: "info" };
    case "pi-global":
      return { label: ".pi", tone: "neutral" };
    case "pi-project":
      return { label: bi("Project .pi", "项目 .pi"), tone: "neutral" };
    case "custom":
      return { label: bi("Linked", "已挂载"), tone: "warning" };
    case "builtin":
      return { label: bi("Built-in", "内建"), tone: "success" };
    default:
      return { label: source, tone: "neutral" };
  }
}

function stripFrontmatterForPreview(raw: string): string {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) return normalized;
  const end = normalized.indexOf("\n---\n", 4);
  if (end === -1) return normalized;
  return normalized.slice(end + 5).replace(/^\n+/, "");
}

function skillDotTone(skill: SkillRecord): DotTone {
  if (!skill.enabled) return "muted";
  if (skill.warnings.length > 0) return "warning";
  return "success";
}

function matchesSourceFilter(skill: SkillRecord, filter: SkillSourceFilter): boolean {
  switch (filter) {
    case "all":
      return true;
    case "agents":
      return skill.source === "agents-global" || skill.source === "agents-project";
    case "pi":
      return skill.source === "pi-global" || skill.source === "pi-project";
    case "project":
      return skill.scope === "project";
    case "builtin":
      return skill.source === "builtin";
    case "custom":
      return skill.source === "custom";
    default:
      return true;
  }
}

export function SkillsPanel(props: { onUseSkill: (skillName: string) => void }) {
  const isMac = platform.os === "macos";

  // Create form state
  const createTarget = signal<SkillTargetDir>("agents-global");
  const createName = signal("");
  const createDesc = signal("");
  const createBody = signal("");

  // Import form state
  const importKind = signal<"local" | "git">("local");
  const importLocalPath = signal("");
  const importLocalMode = signal<"copy" | "link">("copy");
  const importTarget = signal<SkillTargetDir>("agents-global");
  const importGitUrl = signal("");

  const hasWorkspace = () => sessionStore.workspace() !== null;
  const anyBusy = () => skillsStore.busyKey() !== null;

  const targetOptions = computed<SelectItem[]>(() => {
    const gLabel = bi("Global", "全局");
    const pLabel = bi("Project", "项目");
    const items: SelectItem[] = [
      { value: "agents-global", title: `~/.agents/skills (${gLabel})`, group: gLabel },
      { value: "pi-global", title: `~/.pi/agent/skills (${gLabel})`, group: gLabel },
    ];
    const ws = sessionStore.workspace();
    if (ws) {
      items.push(
        { value: "agents-project", title: `${ws.name}/.agents/skills (${pLabel})`, group: pLabel },
        { value: "pi-project", title: `${ws.name}/.pi/skills (${pLabel})`, group: pLabel },
      );
    }
    return items;
  });

  const linkScopeOptions = computed<SelectItem[]>(() => {
    const group = bi("Mount scope", "挂载作用域");
    const items: SelectItem[] = [
      {
        value: "agents-global",
        title: bi("Global (~/.pi/agent/settings.json)", "全局 (~/.pi/agent/settings.json)"),
        group,
      },
    ];
    const ws = sessionStore.workspace();
    if (ws) {
      items.push({
        value: "agents-project",
        title: bi(`Project (${ws.name}/.pi/settings.json)`, `项目 (${ws.name}/.pi/settings.json)`),
        group,
      });
    }
    return items;
  });

  const filteredSkills = computed<SkillRecord[]>(() => {
    const sf = skillsStore.sourceFilter();
    const q = skillsStore.filter().trim().toLowerCase();
    return skillsStore.skills().filter((s) => {
      if (!matchesSourceFilter(s, sf)) return false;
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.source.toLowerCase().includes(q)
      );
    });
  });

  const agentsCount = computed(
    () =>
      skillsStore
        .skills()
        .filter((s) => s.source === "agents-global" || s.source === "agents-project").length,
  );
  const builtinCount = computed(
    () => skillsStore.skills().filter((s) => s.source === "builtin").length,
  );

  const openCreate = () => {
    createTarget.set("agents-global");
    createName.set("");
    createDesc.set("");
    createBody.set("");
    skillsStore.openCreateForm();
  };

  const openImport = () => {
    importKind.set("local");
    importLocalPath.set("");
    importLocalMode.set("copy");
    importTarget.set("agents-global");
    importGitUrl.set("");
    skillsStore.openImportForm();
  };

  const submitCreate = async () => {
    const ok = await skillsStore.createSkill({
      name: createName(),
      description: createDesc(),
      body: createBody(),
      target: createTarget(),
    });
    if (ok) {
      createName.set("");
      createDesc.set("");
      createBody.set("");
    }
  };

  const submitImportLocal = async () => {
    const ok = await skillsStore.importLocal({
      sourcePath: importLocalPath(),
      mode: importLocalMode(),
      target: importTarget(),
    });
    if (ok) {
      importLocalPath.set("");
    }
  };

  const submitImportGit = async () => {
    const ok = await skillsStore.importGit({
      repoUrl: importGitUrl(),
      target: importTarget(),
    });
    if (ok) {
      importGitUrl.set("");
    }
  };

  const selectedDetail = () => skillsStore.selectedDetail();
  const isEditDirty = () => {
    const d = selectedDetail();
    if (!d) return false;
    return skillsStore.editDraft() !== d.content;
  };

  return (
    <View testID="skills-panel" class="min-h-0 flex-1 flex-col bg-background">
      {/* Controls Bar */}
      <View class="shrink-0 gap-2.5 border-b border-border bg-background px-6 py-3">
        <View class="flex-row flex-wrap items-center justify-between gap-2.5">
          <View class="min-w-[200px] flex-1">
            <SearchField
              value={skillsStore.filter()}
              onChange={(v) => skillsStore.filter.set(v)}
              placeholder={bi("Filter skills by name or description…", "按名称或简介筛选技能…")}
              accessibilityLabel={bi("Filter skills", "筛选技能")}
              testID="skills-search-input"
              class="h-8"
            />
          </View>

          <View class="flex-row items-center gap-1.5">
            <IconButton
              icon="refresh-cw"
              size="sm"
              variant="ghost"
              disabled={skillsStore.loading()}
              accessibilityLabel={bi("Rescan skills", "重新扫描技能")}
              tooltip={bi("Rescan skills directories", "重新扫描技能目录")}
              testID="skills-refresh-btn"
              onPress={() => void skillsStore.refresh(true)}
            />
            <Button
              label={bi("Import", "导入")}
              icon="download"
              size="xs"
              variant={skillsStore.paneMode() === "import" ? "primary" : "secondary"}
              disabled={anyBusy()}
              testID="skills-import-btn"
              onPress={openImport}
            />
            <Button
              label={bi("New skill", "新建技能")}
              icon="plus"
              size="xs"
              variant={skillsStore.paneMode() === "import" ? "secondary" : "primary"}
              disabled={anyBusy()}
              testID="skills-new-btn"
              onPress={openCreate}
            />
          </View>
        </View>

        {/* Source filter strip — `.agents/skills` front and center */}
        <View class="flex-row flex-wrap items-center justify-between gap-2">
          <SegmentedGroup>
            <SegmentedItem
              label={`${bi("All", "全部")} (${skillsStore.skills().length})`}
              selected={skillsStore.sourceFilter() === "all"}
              testID="skills-filter-all"
              class="flex-none px-2.5"
              onSelect={() => skillsStore.sourceFilter.set("all")}
            />
            <SegmentedItem
              label={`.agents/skills (${agentsCount()})`}
              selected={skillsStore.sourceFilter() === "agents"}
              testID="skills-filter-agents"
              class="flex-none px-2.5"
              onSelect={() => skillsStore.sourceFilter.set("agents")}
            />
            <SegmentedItem
              label=".pi/skills"
              selected={skillsStore.sourceFilter() === "pi"}
              testID="skills-filter-pi"
              class="flex-none px-2.5"
              onSelect={() => skillsStore.sourceFilter.set("pi")}
            />
            <SegmentedItem
              label={bi("Project", "项目")}
              selected={skillsStore.sourceFilter() === "project"}
              testID="skills-filter-project"
              class="flex-none px-2.5"
              onSelect={() => skillsStore.sourceFilter.set("project")}
            />
            <SegmentedItem
              label={`${bi("Built-in", "内建")} (${builtinCount()})`}
              selected={skillsStore.sourceFilter() === "builtin"}
              testID="skills-filter-builtin"
              class="flex-none px-2.5"
              onSelect={() => skillsStore.sourceFilter.set("builtin")}
            />
          </SegmentedGroup>

          <If when={skillsStore.locations()}>
            {(loc) => (
              <View class="flex-row items-center gap-1">
                <Button
                  label="~/.agents/skills"
                  icon="folder-open"
                  size="xs"
                  variant="ghost"
                  testID="skills-open-agents-dir"
                  onPress={() => void revealPath(loc().agentsGlobalDir)}
                />
                <Button
                  label="~/.pi/agent/skills"
                  icon="folder-open"
                  size="xs"
                  variant="ghost"
                  testID="skills-open-pi-dir"
                  onPress={() => void revealPath(loc().piGlobalDir)}
                />
              </View>
            )}
          </If>
        </View>

        {/* Feedback Banner */}
        <If when={skillsStore.feedback()}>
          {(fb) => (
            <View
              testID="skills-feedback-banner"
              class={`flex-row items-center justify-between gap-2 rounded-md border px-3 py-2 ${
                fb().tone === "danger"
                  ? "border-destructive bg-destructive-soft"
                  : fb().tone === "success"
                    ? "border-success bg-success-soft"
                    : "border-border bg-surface-subtle"
              }`}
            >
              <Text
                class={`flex-1 text-xs ${
                  fb().tone === "danger"
                    ? "text-destructive"
                    : fb().tone === "success"
                      ? "text-success"
                      : "text-foreground"
                }`}
              >
                {fb().text}
              </Text>
              <View class="flex-row items-center gap-1">
                <If when={fb().suggestReload && hasWorkspace()}>
                  <Button
                    label={bi("Reload Pi", "重载 Pi")}
                    icon="refresh-cw"
                    size="xs"
                    variant="secondary"
                    testID="skills-reload-pi-btn"
                    onPress={() => void skillsStore.reloadPi()}
                  />
                </If>
                <IconButton
                  icon="x"
                  size="xs"
                  variant="ghost"
                  accessibilityLabel="Dismiss skill notice"
                  onPress={() => skillsStore.feedback.set(null)}
                />
              </View>
            </View>
          )}
        </If>
      </View>

      {/* Split Master-Detail Body */}
      <View class="min-h-0 flex-1 flex-row">
        {/* Left Master List */}
        <View class="w-[304px] shrink-0 flex-col border-r border-border bg-surface-subtle">
          <Scroll class="min-h-0 flex-1">
            <View class="gap-1 p-2.5">
              <If
                when={filteredSkills().length > 0}
                else={
                  <View class="items-center gap-2 rounded-lg border border-border bg-card px-4 py-6">
                    <Icon name="book-open" size={16} tone="muted-foreground" />
                    <Text class="text-center text-xs font-semibold text-foreground">
                      {bi("No matching skills", "没有匹配的技能")}
                    </Text>
                    <Text class="text-center text-xs text-muted-foreground">
                      {bi(
                        "Skills in ~/.agents/skills, ~/.pi/agent/skills, and project .agents/skills appear here automatically.",
                        "位于 ~/.agents/skills、~/.pi/agent/skills 和项目 .agents/skills 中的技能会自动显示在这里。",
                      )}
                    </Text>
                  </View>
                }
              >
                <Each of={filteredSkills()} key={(s) => s.id}>
                  {(skill) => {
                    const isSelected = () =>
                      skillsStore.paneMode() === "detail" &&
                      skillsStore.selectedPath() === skill().filePath;
                    const badge = () => sourceBadgeInfo(skill().source);
                    return (
                      <RowButton
                        variant="ghost"
                        selected={isSelected()}
                        accessibilityLabel={`Inspect skill ${skill().name}`}
                        testID={`skill-row-${skill().name}`}
                        class={`w-full rounded-lg border px-2.5 py-2 ${
                          isSelected()
                            ? "border-border-strong bg-card shadow-sm"
                            : "border-transparent hover:bg-accent"
                        }`}
                        onPress={() => void skillsStore.selectSkill(skill())}
                      >
                        <View
                          class={`w-full gap-1 ${skill().enabled ? "" : "opacity-55"}`}
                        >
                          <View class="w-full flex-row items-center justify-between gap-1.5">
                            <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
                              <LiveDot tone={skillDotTone(skill())} size={6} />
                              <Text class="min-w-0 flex-1 truncate font-mono text-xs font-semibold text-foreground">
                                {skill().name}
                              </Text>
                            </View>
                            <Badge label={badge().label} tone={badge().tone} />
                          </View>
                          <Text class="line-clamp-2 text-xs leading-4 text-muted-foreground">
                            {skill().description ||
                              bi("Missing description (won't load in Pi)", "缺少简介（Pi 将不会加载）")}
                          </Text>
                          <If when={!skill().enabled}>
                            <Text class="text-subtle-foreground" style={CAPTION_STYLE}>
                              {bi("Disabled", "已禁用")}
                            </Text>
                          </If>
                        </View>
                      </RowButton>
                    );
                  }}
                </Each>
              </If>
            </View>
          </Scroll>
        </View>

        {/* Right Detail / Create / Import Pane */}
        <View class="min-h-0 min-w-0 flex-1 flex-col bg-background">
          {/* MODE A: CREATE NEW SKILL */}
          <If when={skillsStore.paneMode() === "create"}>
            <Scroll class="min-h-0 flex-1">
              <View testID="skills-create-form" class="mx-auto w-full max-w-[680px] gap-4 px-6 py-5">
                <View class="flex-row items-center justify-between gap-2">
                  <View class="gap-0.5">
                    <Text class="text-sm font-semibold text-foreground">
                      {bi("Create new skill", "新建技能")}
                    </Text>
                    <Text class="text-xs text-muted-foreground">
                      {bi(
                        "Creates a portable Agent Skills folder with SKILL.md (defaults to ~/.agents/skills).",
                        "创建标准 Agent Skills 目录与 SKILL.md（默认保存在 ~/.agents/skills）。",
                      )}
                    </Text>
                  </View>
                  <Button
                    label={bi("Cancel", "取消")}
                    size="xs"
                    variant="ghost"
                    onPress={() => skillsStore.cancelForm()}
                  />
                </View>

                <View class="gap-1.5">
                  <Text class="text-muted-foreground" style={CAPTION_STYLE}>
                    {bi("Destination directory", "目标目录")}
                  </Text>
                  <Select
                    value={createTarget()}
                    items={targetOptions()}
                    size="md"
                    accessibilityLabel={bi("Skill destination directory", "技能目标目录")}
                    testID="skills-create-target"
                    onChange={(v) => {
                      if (v) createTarget.set(v as SkillTargetDir);
                    }}
                  />
                </View>

                <Field
                  label={bi("Skill name", "技能名称")}
                  value={createName()}
                  onChange={(v) => createName.set(v)}
                  placeholder="e.g. release-checklist"
                  help={bi(
                    "Lowercase letters, digits, and single hyphens (becomes /skill:<name>).",
                    "仅限小写字母、数字和单个连字符（调用方式为 /skill:<name>）。",
                  )}
                  mono
                  testID="skills-create-name"
                />

                <Field
                  label={bi("Routing description", "触发简介")}
                  value={createDesc()}
                  onChange={(v) => createDesc.set(v)}
                  placeholder={bi(
                    "What this skill does and when Pi should automatically read it…",
                    "说明此技能的用途，以及 Pi 应在什么场景下自动加载它…",
                  )}
                  testID="skills-create-description"
                />

                <View class="gap-1.5">
                  <Text class="text-muted-foreground" style={CAPTION_STYLE}>
                    {bi("Instructions (Markdown)", "指令正文（Markdown）")}
                  </Text>
                  <View class="overflow-hidden rounded-lg border border-input bg-surface-elevated">
                    <BaseInput
                      testID="skills-create-body"
                      multiline
                      value={createBody()}
                      placeholder={"# Steps\n\n1. Inspect ...\n2. Verify ..."}
                      accessibilityLabel={bi("Skill instructions", "技能指令正文")}
                      onChange={({ value }) => createBody.set(value)}
                      class="min-h-48 w-full p-3 font-mono text-xs leading-5 text-foreground placeholder:text-subtle-foreground"
                    />
                  </View>
                </View>

                <View class="flex-row items-center justify-end gap-2">
                  <Button
                    label={bi("Cancel", "取消")}
                    size="sm"
                    variant="secondary"
                    onPress={() => skillsStore.cancelForm()}
                  />
                  <Button
                    label={
                      skillsStore.busyKey() === "create"
                        ? bi("Creating…", "创建中…")
                        : bi("Create skill", "创建技能")
                    }
                    icon="plus"
                    size="sm"
                    variant="primary"
                    disabled={
                      anyBusy() ||
                      createName().trim().length === 0 ||
                      createDesc().trim().length === 0
                    }
                    testID="skills-create-submit"
                    onPress={() => void submitCreate()}
                  />
                </View>
              </View>
            </Scroll>
          </If>

          {/* MODE B: IMPORT EXTERNAL SKILL (LOCAL FOLDER OR GIT / GITHUB URL) */}
          <If when={skillsStore.paneMode() === "import"}>
            <Scroll class="min-h-0 flex-1">
              <View testID="skills-import-form" class="mx-auto w-full max-w-[680px] gap-4 px-6 py-5">
                <View class="flex-row items-center justify-between gap-2">
                  <View class="gap-0.5">
                    <Text class="text-sm font-semibold text-foreground">
                      {bi("Import external skills", "导入外部技能")}
                    </Text>
                    <Text class="text-xs text-muted-foreground">
                      {bi(
                        "Copy or link a local skill folder, or import directly from a GitHub repository.",
                        "复制或挂载本地技能目录，或直接从 GitHub 仓库导入。",
                      )}
                    </Text>
                  </View>
                  <Button
                    label={bi("Cancel", "取消")}
                    size="xs"
                    variant="ghost"
                    onPress={() => skillsStore.cancelForm()}
                  />
                </View>

                <SegmentedGroup class="w-[260px]">
                  <SegmentedItem
                    label={bi("Local folder", "本地目录")}
                    icon="folder-open"
                    selected={importKind() === "local"}
                    testID="skills-import-tab-local"
                    onSelect={() => importKind.set("local")}
                  />
                  <SegmentedItem
                    label="Git / GitHub"
                    icon="git-branch"
                    selected={importKind() === "git"}
                    testID="skills-import-tab-git"
                    onSelect={() => importKind.set("git")}
                  />
                </SegmentedGroup>

                <If when={importKind() === "local"}>
                  <View class="gap-4 rounded-xl border border-border bg-card p-4">
                    <View class="gap-1.5">
                      <View class="flex-row items-center justify-between gap-2">
                        <Text class="text-muted-foreground" style={CAPTION_STYLE}>
                          {bi("Local folder path", "本地目录路径")}
                        </Text>
                        <Button
                          label={bi("Choose folder…", "选择文件夹…")}
                          icon="folder-open"
                          size="xs"
                          variant="secondary"
                          testID="skills-import-pick-folder"
                          onPress={() => {
                            void skillsStore.pickLocalFolder().then((picked) => {
                              if (picked) importLocalPath.set(picked);
                            });
                          }}
                        />
                      </View>
                      <BaseInput
                        testID="skills-import-local-path"
                        value={importLocalPath()}
                        placeholder="/path/to/my-skill  or  /path/to/skills-collection"
                        accessibilityLabel={bi("Local skill folder path", "本地技能目录路径")}
                        onChange={({ value }) => importLocalPath.set(value)}
                        class="h-8 w-full rounded-md border border-input bg-surface-elevated px-2.5 font-mono text-xs text-foreground placeholder:text-subtle-foreground focus:border-ring"
                      />
                    </View>

                    <View class="gap-1.5">
                      <Text class="text-muted-foreground" style={CAPTION_STYLE}>
                        {bi("Import mode", "导入方式")}
                      </Text>
                      <SegmentedGroup class="w-full">
                        <SegmentedItem
                          label={bi("Copy into skills folder", "复制到技能目录")}
                          selected={importLocalMode() === "copy"}
                          testID="skills-import-mode-copy"
                          onSelect={() => importLocalMode.set("copy")}
                        />
                        <SegmentedItem
                          label={bi("Link path in settings.json", "在 settings.json 中挂载路径")}
                          selected={importLocalMode() === "link"}
                          testID="skills-import-mode-link"
                          onSelect={() => importLocalMode.set("link")}
                        />
                      </SegmentedGroup>
                      <Text class="text-xs text-muted-foreground">
                        {importLocalMode() === "link"
                          ? bi(
                              "Mounts the folder directly in Pi settings.json without copying — ideal for skills you edit locally.",
                              "直接在 Pi settings.json 中挂载目录而无需复制，适合本地持续编辑的技能。",
                            )
                          : bi(
                              "Copies each discovered SKILL.md folder cleanly into your target skills directory.",
                              "将目录中发现的所有 SKILL.md 技能完整复制到目标技能目录。",
                            )}
                      </Text>
                    </View>

                    <View class="gap-1.5">
                      <Text class="text-muted-foreground" style={CAPTION_STYLE}>
                        {importLocalMode() === "link"
                          ? bi("Settings scope", "配置作用域")
                          : bi("Destination directory", "目标目录")}
                      </Text>
                      <Select
                        value={importTarget()}
                        items={importLocalMode() === "link" ? linkScopeOptions() : targetOptions()}
                        size="md"
                        accessibilityLabel={bi("Import destination", "导入目标")}
                        testID="skills-import-target"
                        onChange={(v) => {
                          if (v) importTarget.set(v as SkillTargetDir);
                        }}
                      />
                    </View>

                    <View class="flex-row items-center justify-end gap-2">
                      <Button
                        label={
                          skillsStore.busyKey() === "import-local"
                            ? bi("Importing…", "导入中…")
                            : importLocalMode() === "link"
                              ? bi("Link folder", "挂载目录")
                              : bi("Copy & import", "复制并导入")
                        }
                        icon="download"
                        size="sm"
                        variant="primary"
                        disabled={anyBusy() || importLocalPath().trim().length === 0}
                        testID="skills-import-local-submit"
                        onPress={() => void submitImportLocal()}
                      />
                    </View>
                  </View>
                </If>

                <If when={importKind() === "git"}>
                  <View class="gap-4 rounded-xl border border-border bg-card p-4">
                    <Field
                      label={bi("GitHub repo or Git URL", "GitHub 仓库或 Git 地址")}
                      value={importGitUrl()}
                      onChange={(v) => importGitUrl.set(v)}
                      placeholder="anthropics/skills  or  https://github.com/owner/repo/tree/main/skills/pdf"
                      help={bi(
                        "Supports `owner/repo`, full GitHub `/tree/<branch>/<subpath>` URLs, and standard Git URLs.",
                        "支持 `owner/repo`、完整 GitHub `/tree/<branch>/<subpath>` 链接和标准 Git URL。",
                      )}
                      mono
                      testID="skills-import-git-url"
                    />

                    <View class="gap-1.5">
                      <Text class="text-muted-foreground" style={CAPTION_STYLE}>
                        {bi("Destination directory", "目标目录")}
                      </Text>
                      <Select
                        value={importTarget()}
                        items={targetOptions()}
                        size="md"
                        accessibilityLabel={bi("Git import destination", "Git 导入目标目录")}
                        onChange={(v) => {
                          if (v) importTarget.set(v as SkillTargetDir);
                        }}
                      />
                    </View>

                    <View class="flex-row items-center justify-between gap-3">
                      <Text class="flex-1 text-xs text-muted-foreground">
                        {bi(
                          "Third-party skills can instruct Pi to run commands. Review imported SKILL.md files after cloning.",
                          "第三方技能可能指示 Pi 执行命令，导入后请检查 SKILL.md 内容。",
                        )}
                      </Text>
                      <Button
                        label={
                          skillsStore.busyKey() === "import-git"
                            ? bi("Cloning…", "克隆中…")
                            : bi("Clone & import", "克隆并导入")
                        }
                        icon="download"
                        size="sm"
                        variant="primary"
                        disabled={anyBusy() || importGitUrl().trim().length === 0}
                        testID="skills-import-git-submit"
                        onPress={() => void submitImportGit()}
                      />
                    </View>
                  </View>
                </If>
              </View>
            </Scroll>
          </If>

          {/* MODE C: SKILL DETAIL / PREVIEW / EDIT */}
          <If when={skillsStore.paneMode() === "detail"}>
            <If
              when={selectedDetail()}
              else={
                <View class="flex-1 items-center justify-center gap-2 px-6">
                  <Icon name="book-open" size={20} tone="muted-foreground" />
                  <Text class="text-sm font-semibold text-foreground">
                    {skillsStore.detailLoading()
                      ? bi("Loading skill…", "正在加载技能…")
                      : bi("Select a skill to inspect", "选择一个技能以查看详情")}
                  </Text>
                  <Text class="max-w-sm text-center text-xs text-muted-foreground">
                    {bi(
                      "Browse skills discovered from ~/.agents/skills, ~/.pi/agent/skills, current project folders, linked mounts, and NSP built-ins.",
                      "浏览来自 ~/.agents/skills、~/.pi/agent/skills、当前项目目录、已挂载路径以及 NSP 内建的所有技能。",
                    )}
                  </Text>
                </View>
              }
            >
              {(detail) => {
                const rec = () => detail().record;
                const badge = () => sourceBadgeInfo(rec().source);
                const removeLabel = () => {
                  if (rec().source === "custom") return bi("Unmount", "卸载挂载");
                  if (rec().isSymlink) return bi("Unlink", "取消链接");
                  return bi("Remove", "删除");
                };
                return (
                  <View class="min-h-0 flex-1 flex-col">
                    {/* Detail Header */}
                    <View class="shrink-0 gap-2 border-b border-border px-6 py-4">
                      <View class="flex-row flex-wrap items-start justify-between gap-3">
                        <View class="min-w-0 flex-1 gap-1">
                          <View class="flex-row flex-wrap items-center gap-2">
                            <LiveDot tone={skillDotTone(rec())} size={7} />
                            <Text
                              testID="skills-detail-name"
                              class="font-mono text-base font-semibold text-foreground"
                            >
                              {rec().name}
                            </Text>
                            <Badge label={badge().label} tone={badge().tone} />
                            <If when={rec().isSymlink}>
                              <Badge label={bi("Symlink", "软链接")} tone="neutral" />
                            </If>
                            <If when={rec().disableModelInvocation}>
                              <Badge label={bi("Manual only", "仅手动调用")} tone="warning" />
                            </If>
                            <If when={!rec().enabled}>
                              <Badge label={bi("Disabled", "已禁用")} tone="neutral" />
                            </If>
                          </View>

                          <Text class="truncate font-mono text-xs text-subtle-foreground">
                            {shortenPath(rec().filePath)}
                          </Text>
                        </View>

                        <View class="shrink-0 flex-row flex-wrap items-center gap-1.5">
                          <If when={rec().enabled}>
                            <Button
                              label={bi(`Use /skill:${rec().name}`, `使用 /skill:${rec().name}`)}
                              icon="terminal"
                              size="xs"
                              variant="secondary"
                              testID="skills-use-btn"
                              onPress={() => props.onUseSkill(rec().name)}
                            />
                          </If>
                          <If when={rec().source !== "builtin"}>
                            <Button
                              label={rec().enabled ? bi("Disable", "禁用") : bi("Enable", "启用")}
                              icon={rec().enabled ? "pause" : "play"}
                              size="xs"
                              variant="secondary"
                              disabled={anyBusy()}
                              testID="skills-toggle-enabled-btn"
                              onPress={() => void skillsStore.toggleEnabled(rec())}
                            />
                          </If>
                          <IconButton
                            icon="external-link"
                            size="xs"
                            variant="ghost"
                            accessibilityLabel={bi("Reveal skill file", "显示技能文件")}
                            tooltip={
                              isMac
                                ? bi("Reveal in Finder", "在访达中显示")
                                : bi("Open skill folder", "打开技能目录")
                            }
                            onPress={() => void revealPath(rec().filePath)}
                          />
                          <If when={rec().removable}>
                            <Button
                              label={removeLabel()}
                              icon="trash"
                              size="xs"
                              variant="danger"
                              disabled={anyBusy()}
                              testID="skills-remove-btn"
                              onPress={() => void skillsStore.removeSkill(rec())}
                            />
                          </If>
                        </View>
                      </View>

                      <If when={rec().description.length > 0}>
                        <Text class="text-xs leading-5 text-muted-foreground">
                          {rec().description}
                        </Text>
                      </If>

                      <If when={rec().warnings.length > 0}>
                        <View class="gap-1 rounded-md border border-warning bg-warning-soft px-3 py-2">
                          <Each of={rec().warnings} key={(w) => w}>
                            {(w) => (
                              <Text class="text-xs text-warning">{`Warning: ${w()}`}</Text>
                            )}
                          </Each>
                        </View>
                      </If>

                      <If when={rec().companionFiles.length > 0}>
                        <View class="flex-row flex-wrap items-center gap-1.5 pt-0.5">
                          <Text class="text-subtle-foreground" style={CAPTION_STYLE}>
                            {bi("Bundled files:", "附带文件：")}
                          </Text>
                          <Each of={rec().companionFiles.slice(0, 8)} key={(f) => f}>
                            {(f) => <Badge label={f()} tone="neutral" />}
                          </Each>
                          <If when={rec().companionFiles.length > 8}>
                            <Text class="text-xs text-subtle-foreground">
                              {bi(
                                `+${rec().companionFiles.length - 8} more`,
                                `+ 其余 ${rec().companionFiles.length - 8} 个`,
                              )}
                            </Text>
                          </If>
                        </View>
                      </If>
                    </View>

                    {/* Preview / Edit Switch Bar */}
                    <View class="shrink-0 flex-row items-center justify-between gap-2 border-b border-border bg-surface-subtle px-6 py-2">
                      <SegmentedGroup class="w-[172px]">
                        <SegmentedItem
                          label={bi("Preview", "预览")}
                          icon="eye"
                          selected={skillsStore.viewMode() === "preview"}
                          testID="skills-mode-preview"
                          onSelect={() => skillsStore.viewMode.set("preview")}
                        />
                        <SegmentedItem
                          label={rec().editable ? bi("Edit", "编辑") : bi("Source", "源码")}
                          icon={rec().editable ? "pencil" : "code"}
                          selected={skillsStore.viewMode() === "edit"}
                          testID="skills-mode-edit"
                          onSelect={() => {
                            skillsStore.editDraft.set(detail().content);
                            skillsStore.viewMode.set("edit");
                          }}
                        />
                      </SegmentedGroup>

                      <If when={skillsStore.viewMode() === "edit" && rec().editable}>
                        <View class="flex-row items-center gap-2">
                          <If when={isEditDirty()}>
                            <Text class="text-xs text-muted-foreground">
                              {bi("Unsaved changes", "未保存的更改")}
                            </Text>
                          </If>
                          <Button
                            label={
                              skillsStore.busyKey()?.startsWith("save:")
                                ? bi("Saving…", "保存中…")
                                : bi("Save SKILL.md", "保存 SKILL.md")
                            }
                            icon="save"
                            size="xs"
                            variant="primary"
                            disabled={anyBusy() || !isEditDirty()}
                            testID="skills-save-btn"
                            onPress={() => void skillsStore.saveSelectedEdit()}
                          />
                        </View>
                      </If>
                    </View>

                    {/* Body */}
                    <If
                      when={skillsStore.viewMode() === "preview"}
                      else={
                        <View class="min-h-0 flex-1 p-4">
                          <If
                            when={rec().editable}
                            else={
                              <Scroll class="min-h-0 flex-1 rounded-lg border border-border bg-surface-subtle p-4">
                                <View selectable>
                                  <Text class="font-mono text-xs leading-5 text-foreground">
                                    {detail().content}
                                  </Text>
                                </View>
                              </Scroll>
                            }
                          >
                            <View class="min-h-0 flex-1 overflow-hidden rounded-lg border border-input bg-surface-elevated">
                              <BaseInput
                                testID="skills-edit-textarea"
                                multiline
                                value={skillsStore.editDraft()}
                                accessibilityLabel="Edit SKILL.md"
                                onChange={({ value }) => skillsStore.editDraft.set(value)}
                                class="min-h-full w-full flex-1 p-4 font-mono text-xs leading-5 text-foreground"
                              />
                            </View>
                          </If>
                        </View>
                      }
                    >
                      <Scroll class="min-h-0 flex-1">
                        <View selectable class="mx-auto w-full max-w-[720px] px-6 py-5">
                          <MarkdownView markdown={stripFrontmatterForPreview(detail().content)} />
                        </View>
                      </Scroll>
                    </If>
                  </View>
                );
              }}
            </If>
          </If>
        </View>
      </View>
    </View>
  );
}
