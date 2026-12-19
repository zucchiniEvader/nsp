import { computed, openUrl, platform, Scroll, Text, View, type InputRef } from "nsh";
import { titleBar } from "nsh/desktop";
import { type InstalledPackage } from "nsp-native";
import { bi } from "../i18n";
import { formatRelativeTime } from "../pi/types";
import {
  formatDownloads,
  pluginsStore,
  type CatalogPackage,
  type CatalogSort,
} from "../store/plugins";
import { sessionStore } from "../store/session";
import { skillsStore } from "../store/skills";
import {
  Badge,
  Button,
  CAPTION_STYLE,
  Field,
  Icon,
  IconButton,
  LiveDot,
  RowButton,
  SearchField,
  SegmentedGroup,
  SegmentedItem,
  Select,
  type SelectItem,
} from "../ui";
import { SkillsPanel } from "./SkillsPanel";

function sortItems(): SelectItem[] {
  const group = bi("Sort", "排序方式");
  return [
    { value: "popular", title: bi("Popular", "最热门"), group },
    { value: "relevance", title: bi("Relevance", "相关性"), group },
    { value: "updated", title: bi("Recently updated", "最近更新"), group },
  ];
}

function sourceExamples(): { id: string; kind: string; example: string; note: string }[] {
  return [
    { id: "npm", kind: "npm", example: "npm:pi-mcp-adapter", note: bi("Latest release from npm", "安装 npm 最新版本") },
    { id: "npm-pin", kind: bi("npm (pinned)", "npm（指定版本）"), example: "npm:@scope/pkg@1.0.0", note: bi("Pinned to exact version", "锁定到指定版本") },
    { id: "git", kind: "git", example: "git:github.com/user/repo@v1", note: bi("Cloned and pinned to tag/ref", "克隆并锁定至指定标签或分支") },
    { id: "url", kind: "URL", example: "https://github.com/user/repo", note: bi("Treated as a git package source", "作为 Git 插件源拉取") },
    { id: "local", kind: bi("Local", "本地目录"), example: "./my-pi-package", note: bi("Loaded directly without copying", "直接加载本地目录，无需复制") },
  ];
}

function CatalogRow(props: { pkg: () => CatalogPackage }) {
  const pkg = props.pkg;
  const scope = () => pluginsStore.scope();
  const installedScopes = () => pluginsStore.installedForName(pkg().name);
  const installedInActiveScope = () =>
    scope() === "project" ? installedScopes().project : installedScopes().user;
  const isInstalledAnywhere = () =>
    Boolean(installedScopes().user || installedScopes().project);

  const installSource = () => `npm:${pkg().name}`;
  const isInstalling = () => pluginsStore.busyKey() === `install:${installSource()}`;
  const isRemoving = () => {
    const rec = installedInActiveScope();
    if (!rec) return false;
    return pluginsStore.busyKey() === `remove:${scope()}:${rec.source}`;
  };
  const anyBusy = () => pluginsStore.busyKey() !== null;

  const metaParts = () => {
    const p = pkg();
    const parts: string[] = [];
    if (p.publisher) parts.push(`by ${p.publisher}`);
    if (p.monthlyDownloads > 0) parts.push(`${formatDownloads(p.monthlyDownloads)}/mo`);
    if (p.updatedMs > 0) parts.push(formatRelativeTime(p.updatedMs));
    return parts.join(" · ");
  };

  return (
    <View
      testID={`catalog-pkg-${pkg().name}`}
      class="gap-2 border-b border-border bg-card px-4 py-3 last:border-b-0"
    >
      <View class="flex-row items-start justify-between gap-3">
        <View class="min-w-0 flex-1 gap-1">
          <View class="flex-row flex-wrap items-center gap-2">
            <Text class="text-sm font-semibold text-card-foreground">
              {pkg().name}
            </Text>
            <If when={pkg().version.length > 0}>
              <Text class="tabular-nums text-xs text-subtle-foreground">
                {`v${pkg().version}`}
              </Text>
            </If>
            <If when={installedScopes().user}>
              <Badge label={bi("Installed", "已安装")} tone="success" />
            </If>
            <If when={installedScopes().project}>
              <Badge label={bi("Project", "项目")} tone="info" />
            </If>
          </View>

          <If when={pkg().description.length > 0}>
            <Text class="line-clamp-2 text-xs leading-5 text-muted-foreground">
              {pkg().description}
            </Text>
          </If>
        </View>

        <View class="flex-row items-center gap-1">
          <IconButton
            icon="external-link"
            size="xs"
            variant="ghost"
            accessibilityLabel={`Open ${pkg().name} on pi.dev`}
            tooltip={bi("View on pi.dev", "在 pi.dev 查看")}
            onPress={() => void openUrl(pkg().piGalleryUrl)}
          />
          <If
            when={installedInActiveScope()}
            else={
              <Button
                label={isInstalling() ? bi("Installing…", "安装中…") : bi("Install", "安装")}
                icon="download"
                size="xs"
                variant={isInstalledAnywhere() ? "secondary" : "primary"}
                disabled={anyBusy()}
                testID={`install-pkg-${pkg().name}`}
                onPress={() => void pluginsStore.installSource(installSource(), scope())}
              />
            }
          >
            {(installedRec) => (
              <Button
                label={isRemoving() ? bi("Removing…", "移除中…") : bi("Remove", "移除")}
                icon="trash"
                size="xs"
                variant="danger"
                disabled={anyBusy()}
                testID={`remove-pkg-${pkg().name}`}
                onPress={() => void pluginsStore.removePackage(installedRec().source, scope())}
              />
            )}
          </If>
        </View>
      </View>

      <View class="flex-row flex-wrap items-center justify-between gap-2">
        <If when={metaParts().length > 0}>
          <Text class="tabular-nums text-subtle-foreground" style={CAPTION_STYLE}>
            {metaParts()}
          </Text>
        </If>
        <If when={pkg().keywords.length > 0}>
          <View class="flex-row flex-wrap items-center gap-1.5">
            <Each of={pkg().keywords} key={(kw) => kw}>
              {(kw) => (
                <Text class="text-subtle-foreground" style={CAPTION_STYLE}>
                  {`#${kw()}`}
                </Text>
              )}
            </Each>
          </View>
        </If>
      </View>
    </View>
  );
}

function InstalledRow(props: { pkg: () => InstalledPackage }) {
  const pkg = props.pkg;
  const scope = () => (pkg().scope === "project" ? "project" : "user");
  const isRemoving = () =>
    pluginsStore.busyKey() === `remove:${scope()}:${pkg().source}`;
  const isUpdating = () =>
    pluginsStore.busyKey() === `update:${pkg().source}` ||
    pluginsStore.busyKey() === "update:all";
  const anyBusy = () => pluginsStore.busyKey() !== null;

  return (
    <View
      testID={`installed-pkg-${pkg().name}`}
      class="gap-1.5 border-b border-border bg-card px-4 py-3 last:border-b-0"
    >
      <View class="flex-row items-start justify-between gap-3">
        <View class="min-w-0 flex-1 gap-1">
          <View class="flex-row flex-wrap items-center gap-2">
            <Text class="text-sm font-semibold text-card-foreground">
              {pkg().name}
            </Text>
            <If when={pkg().installedVersion}>
              {(ver) => (
                <Text class="tabular-nums text-xs text-subtle-foreground">
                  {`v${ver()}`}
                </Text>
              )}
            </If>
            <Badge
              label={pkg().scope === "project" ? bi("Project", "项目") : bi("Global", "全局")}
              tone={pkg().scope === "project" ? "info" : "neutral"}
            />
            <If when={pkg().filtered}>
              <Badge label={bi("Filtered", "已过滤")} tone="warning" />
            </If>
          </View>

          <Text class="truncate text-xs text-subtle-foreground">
            {pkg().source}
          </Text>

          <If when={pkg().description}>
            {(desc) => (
              <Text class="line-clamp-2 text-xs leading-5 text-muted-foreground">
                {desc()}
              </Text>
            )}
          </If>
        </View>

        <View class="flex-row items-center gap-1">
          <If when={pkg().kind === "npm"}>
            <IconButton
              icon="external-link"
              size="xs"
              variant="ghost"
              accessibilityLabel={`Open ${pkg().name} on pi.dev`}
              tooltip={bi("View on pi.dev", "在 pi.dev 查看")}
              onPress={() => void openUrl(`https://pi.dev/packages/${pkg().name}`)}
            />
          </If>
          <Button
            label={isUpdating() ? bi("Updating…", "更新中…") : bi("Update", "更新")}
            icon="refresh-cw"
            size="xs"
            variant="secondary"
            disabled={anyBusy()}
            onPress={() => void pluginsStore.updatePackages(pkg().source)}
          />
          <Button
            label={isRemoving() ? bi("Removing…", "移除中…") : bi("Remove", "移除")}
            icon="trash"
            size="xs"
            variant="danger"
            disabled={anyBusy()}
            testID={`installed-remove-${pkg().name}`}
            onPress={() => void pluginsStore.removePackage(pkg().source, scope())}
          />
        </View>
      </View>
    </View>
  );
}

export function PluginsView(props: {
  onClose: () => void;
  searchInputRef?: (ref: InputRef) => void;
}) {
  const isMac = platform.os === "macos";

  const leadingInset = () => {
    if (!sessionStore.sidebarOpen() && isMac) {
      return Math.max(titleBar().left + 10, 82);
    }
    return 12;
  };

  const trailingInset = () => {
    if (!isMac && titleBar().right > 0) {
      return titleBar().right + 12;
    }
    return 14;
  };

  const hasWorkspace = () => sessionStore.workspace() !== null;
  const userPackages = computed(() =>
    pluginsStore.installed().filter((p) => p.scope !== "project"),
  );
  const projectPackages = computed(() =>
    pluginsStore.installed().filter((p) => p.scope === "project"),
  );

  const canLoadMore = () =>
    !pluginsStore.isSearching() &&
    pluginsStore.catalog().length > 0 &&
    pluginsStore.catalog().length < pluginsStore.catalogTotal();

  const submitCustomInstall = () => {
    const src = pluginsStore.customSource().trim();
    if (!src) return;
    void pluginsStore.installSource(src).then((ok) => {
      if (ok) pluginsStore.customSource.set("");
    });
  };

  return (
    <View class="flex-1 bg-background">
      {/* 40pt TopBar aligned with the sidebar title row */}
      <View
        desktop={{ windowDrag: true }}
        class="h-10 flex-row items-center justify-between gap-3 border-b border-border bg-background"
        style={{
          paddingLeft: leadingInset(),
          paddingRight: trailingInset(),
        }}
      >
        <View class="flex-1 flex-row items-center gap-2">
          <If when={!sessionStore.sidebarOpen()}>
            <IconButton
              icon="panel-left"
              size="sm"
              variant="ghost"
              accessibilityLabel={bi("Show sidebar", "显示侧边栏")}
              tooltip={bi("Show sidebar", "显示侧边栏")}
              tooltipShortcut={isMac ? "⌘B" : "Ctrl+B"}
              desktop={{ windowDrag: false }}
              onPress={() => sessionStore.toggleSidebar()}
            />
          </If>
          <View class="flex-row items-center gap-2">
            <Text class="text-sm font-semibold text-foreground">
              {pluginsStore.tab() === "skills" ? bi("Skills", "技能") : bi("Plugins", "插件")}
            </Text>
            <Text class="text-xs text-subtle-foreground">/</Text>
            <Text class="truncate text-xs text-muted-foreground">
              {pluginsStore.tab() === "skills" ? "~/.agents/skills & Pi" : "pi.dev/packages"}
            </Text>
          </View>
        </View>

        <View class="flex-row items-center gap-1.5" desktop={{ windowDrag: false }}>
          <Button
            label="pi.dev"
            trailingIcon="external-link"
            size="xs"
            variant="ghost"
            desktop={{ windowDrag: false }}
            onPress={() => void openUrl("https://pi.dev/packages")}
          />
        </View>
      </View>

      {/* Pinned full-width sub-navigation bar (consistent width across all 4 tabs) */}
      <View class="border-b border-border bg-background">
        <View class="w-full gap-3 px-6 py-3">
          {/* Tabs + Install scope */}
          <View class="flex-row flex-wrap items-center justify-between gap-3">
            <SegmentedGroup>
              <SegmentedItem
                label={bi("Catalog", "插件市场")}
                icon="package"
                selected={pluginsStore.tab() === "catalog"}
                class="flex-none px-3"
                onSelect={() => pluginsStore.tab.set("catalog")}
              />
              <SegmentedItem
                label={`${bi("Installed", "已安装")} (${pluginsStore.installed().length})`}
                icon="check"
                selected={pluginsStore.tab() === "installed"}
                class="flex-none px-3"
                onSelect={() => {
                  pluginsStore.tab.set("installed");
                  void pluginsStore.refreshInstalled();
                }}
              />
              <SegmentedItem
                label={`${bi("Skills", "技能")} (${skillsStore.skills().length})`}
                icon="book-open"
                selected={pluginsStore.tab() === "skills"}
                testID="plugins-tab-skills"
                class="flex-none px-3"
                onSelect={() => {
                  pluginsStore.tab.set("skills");
                  void skillsStore.refresh(true);
                }}
              />
              <SegmentedItem
                label={bi("Custom", "自定义源")}
                icon="plus"
                selected={pluginsStore.tab() === "custom"}
                class="flex-none px-3"
                onSelect={() => pluginsStore.tab.set("custom")}
              />
            </SegmentedGroup>

            <If when={pluginsStore.tab() !== "skills"}>
              <View class="flex-row items-center gap-2">
                <Text class="text-muted-foreground" style={CAPTION_STYLE}>
                  {bi("Scope", "作用域")}
                </Text>
                <SegmentedGroup class="w-[152px]">
                  <SegmentedItem
                    label={bi("Global", "全局")}
                    selected={pluginsStore.scope() === "user"}
                    onSelect={() => pluginsStore.scope.set("user")}
                  />
                  <SegmentedItem
                    label={bi("Project", "项目")}
                    selected={pluginsStore.scope() === "project"}
                    onSelect={() => {
                      if (hasWorkspace()) {
                        pluginsStore.scope.set("project");
                      } else {
                        pluginsStore.banner.set({
                          tone: "info",
                          message: bi(
                            "Add and open a project first to install project-local packages.",
                            "请先添加并打开一个项目，再安装项目级插件包。",
                          ),
                        });
                      }
                    }}
                  />
                </SegmentedGroup>
              </View>
            </If>
          </View>

          {/* Search & Sort bar on Catalog tab */}
          <If when={pluginsStore.tab() === "catalog"}>
            <View class="flex-row items-center gap-2">
              <View class="flex-1">
                <SearchField
                  ref={props.searchInputRef}
                  value={pluginsStore.query()}
                  onChange={(v) => pluginsStore.setQuery(v)}
                  onSubmit={() => pluginsStore.submitSearch()}
                  placeholder={bi(
                    "Search Pi packages (e.g. mcp, subagents, context, skills)…",
                    "搜索 Pi 插件包（如 mcp、subagents、context、skills）…",
                  )}
                  accessibilityLabel={bi("Search Pi package catalog", "搜索 Pi 插件目录")}
                  testID="plugins-search-input"
                  class="h-8"
                />
              </View>
              <Select
                items={sortItems()}
                value={pluginsStore.sort()}
                onChange={(v) => {
                  if (v === "popular" || v === "relevance" || v === "updated") {
                    pluginsStore.setSort(v as CatalogSort);
                  }
                }}
                accessibilityLabel={bi("Sort packages", "排序方式")}
                size="md"
                align="end"
                minPopupWidth={168}
                testID="plugins-sort-select"
                class="w-40"
              />
            </View>
          </If>

          {/* Action Feedback Banner (install / remove / update / reload Pi) */}
          <If when={pluginsStore.tab() !== "skills" ? pluginsStore.banner() : null}>
            {(b) => {
              const boxClass = () => {
                if (b().tone === "danger") return "border-destructive bg-destructive-soft";
                if (b().tone === "success") return "border-success bg-success-soft";
                return "border-border bg-surface-subtle";
              };
              const textClass = () => {
                if (b().tone === "danger") return "text-destructive";
                if (b().tone === "success") return "text-success";
                return "text-foreground";
              };
              const dotTone = () => {
                if (b().tone === "danger") return "danger" as const;
                if (b().tone === "success") return "success" as const;
                return "primary" as const;
              };
              return (
                <View class={`flex-row items-center justify-between gap-2.5 rounded-md border py-2 pr-2 pl-3 ${boxClass()}`}>
                  <View class="flex-1 flex-row items-center gap-2">
                    <LiveDot active={b().tone === "info"} tone={dotTone()} size={6} />
                    <Text class={`line-clamp-2 flex-1 text-xs ${textClass()}`}>
                      {b().message}
                    </Text>
                  </View>
                  <View class="flex-row items-center gap-1">
                    <If when={b().needsReload && sessionStore.workspace() !== null}>
                      <Button
                        label={bi("Reload Pi", "重载 Pi")}
                        icon="refresh-cw"
                        size="xs"
                        variant="secondary"
                        testID="plugins-reload-pi"
                        onPress={() => void pluginsStore.reloadPi()}
                      />
                    </If>
                    <IconButton
                      icon="x"
                      size="xs"
                      variant="ghost"
                      accessibilityLabel="Dismiss notice"
                      onPress={() => pluginsStore.banner.set(null)}
                    />
                  </View>
                </View>
              );
            }}
          </If>
        </View>
      </View>

      {/* SKILLS TAB: full-height split master-detail workbench */}
      <If
        when={pluginsStore.tab() === "skills"}
        else={
          <Scroll fadingEdgeLength={{ start: 10, end: 10 }} class="flex-1">
            <View class="w-full gap-5 px-6 pt-5 pb-10">
          {/* CATALOG TAB */}
          <If when={pluginsStore.tab() === "catalog"}>
            <If when={pluginsStore.catalogError()}>
              {(err) => (
                <View class="flex-row items-center justify-between gap-3 rounded-lg border border-destructive bg-destructive-soft px-4 py-3">
                  <View class="flex-1 gap-0.5">
                    <Text class="text-xs font-semibold text-destructive">
                      {bi("Could not load Pi package catalog", "无法加载 Pi 插件目录")}
                    </Text>
                    <Text class="text-xs text-destructive">{err()}</Text>
                  </View>
                  <Button
                    label={bi("Retry", "重试")}
                    icon="refresh-cw"
                    size="xs"
                    variant="secondary"
                    onPress={() => void pluginsStore.searchCatalog({ reset: true })}
                  />
                </View>
              )}
            </If>

            <If
              when={!pluginsStore.isSearching() || pluginsStore.catalog().length > 0}
              else={
                <View class="flex-row items-center gap-2 rounded-lg border border-border bg-surface-subtle px-4 py-6">
                  <LiveDot active tone="primary" size={6} />
                  <Text class="text-xs text-muted-foreground">
                    {bi("Searching Pi package catalog…", "正在搜索 Pi 插件目录…")}
                  </Text>
                </View>
              }
            >
              <If
                when={pluginsStore.catalog().length > 0}
                else={
                  <If when={!pluginsStore.catalogError()}>
                    <View class="gap-2 rounded-lg border border-border bg-surface-subtle px-4 py-6">
                      <Text class="text-sm text-foreground">
                        {bi("No matching Pi packages", "没有匹配的 Pi 插件包")}
                      </Text>
                      <Text class="text-xs text-muted-foreground">
                        {bi(
                          "Try another keyword, or install directly from npm/git under the Custom tab.",
                          "请尝试其他关键词，或在「自定义源」标签页通过 npm/git 直接安装。",
                        )}
                      </Text>
                    </View>
                  </If>
                }
              >
                <View class="gap-2">
                  <View class="flex-row items-center justify-between">
                    <Text class="tabular-nums text-muted-foreground" style={CAPTION_STYLE}>
                      {pluginsStore.query().trim()
                        ? bi(
                            `${pluginsStore.catalogTotal().toLocaleString()} results for "${pluginsStore.query().trim()}"`,
                            `找到 ${pluginsStore.catalogTotal().toLocaleString()} 个与 "${pluginsStore.query().trim()}" 相关的结果`,
                          )
                        : bi(
                            `${pluginsStore.catalogTotal().toLocaleString()} pi-package modules on npm`,
                            `npm 上共 ${pluginsStore.catalogTotal().toLocaleString()} 个 pi-package 插件`,
                          )}
                    </Text>
                    <If when={pluginsStore.isSearching()}>
                      <View class="flex-row items-center gap-1.5">
                        <LiveDot active tone="primary" size={6} />
                        <Text class="text-xs text-muted-foreground">
                          {bi("Updating…", "更新中…")}
                        </Text>
                      </View>
                    </If>
                  </View>

                  <View class="overflow-hidden rounded-lg border border-border bg-card">
                    <Each of={pluginsStore.catalog()} key={(item) => item.name}>
                      {(pkg) => <CatalogRow pkg={pkg} />}
                    </Each>
                  </View>

                  <If when={canLoadMore()}>
                    <RowButton
                      variant="ghost"
                      disabled={pluginsStore.isLoadingMore()}
                      accessibilityLabel={bi("Load more packages", "加载更多插件")}
                      class="h-9 w-full rounded-lg border border-border bg-card"
                      onPress={() => void pluginsStore.searchCatalog({ reset: false })}
                    >
                      <Text class="text-center text-xs text-muted-foreground">
                        {pluginsStore.isLoadingMore()
                          ? bi("Loading more…", "正在加载更多…")
                          : bi(
                              `Load more (${pluginsStore.catalog().length} of ${pluginsStore.catalogTotal().toLocaleString()})`,
                              `加载更多（已显示 ${pluginsStore.catalog().length} / ${pluginsStore.catalogTotal().toLocaleString()}）`,
                            )}
                      </Text>
                    </RowButton>
                  </If>
                </View>
              </If>
            </If>
          </If>

          {/* INSTALLED TAB */}
          <If when={pluginsStore.tab() === "installed"}>
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-xs text-muted-foreground">
                {sessionStore.workspace()
                  ? bi(
                      `Showing global (~/.pi/agent/settings.json) and ${sessionStore.workspace()?.name} (.pi/settings.json)`,
                      `显示全局（~/.pi/agent/settings.json）与 ${sessionStore.workspace()?.name}（.pi/settings.json）`,
                    )
                  : bi(
                      "Showing global packages from ~/.pi/agent/settings.json",
                      "显示来自 ~/.pi/agent/settings.json 的全局插件包",
                    )}
              </Text>
              <View class="flex-row items-center gap-1">
                <Button
                  label={
                    pluginsStore.busyKey() === "update:all"
                      ? bi("Updating…", "更新中…")
                      : bi("Update all", "全部更新")
                  }
                  icon="refresh-cw"
                  size="xs"
                  variant="secondary"
                  disabled={
                    pluginsStore.busyKey() !== null || pluginsStore.installed().length === 0
                  }
                  onPress={() => void pluginsStore.updatePackages()}
                />
              </View>
            </View>

            <If
              when={pluginsStore.installed().length > 0}
              else={
                <View class="gap-3 rounded-lg border border-border bg-surface-subtle px-4 py-6">
                  <View class="gap-1">
                    <Text class="text-sm font-semibold text-foreground">
                      {bi("No Pi packages installed yet", "尚未安装 Pi 插件包")}
                    </Text>
                    <Text class="text-xs text-muted-foreground">
                      {bi(
                        "Install extensions, skills, prompt templates, or themes from the catalog or by source.",
                        "从插件市场或自定义源安装扩展、技能、提示模板或主题。",
                      )}
                    </Text>
                  </View>
                  <View class="flex-row items-center gap-2">
                    <Button
                      label={bi("Browse catalog", "浏览插件市场")}
                      icon="package"
                      size="xs"
                      variant="primary"
                      onPress={() => pluginsStore.tab.set("catalog")}
                    />
                    <Button
                      label={bi("Install custom source", "安装自定义源")}
                      icon="plus"
                      size="xs"
                      variant="secondary"
                      onPress={() => pluginsStore.tab.set("custom")}
                    />
                  </View>
                </View>
              }
            >
              <If when={userPackages().length > 0}>
                <View class="gap-2">
                  <Text class="text-muted-foreground" style={CAPTION_STYLE}>
                    {bi(`Global packages (${userPackages().length})`, `全局插件包 (${userPackages().length})`)}
                  </Text>
                  <View class="overflow-hidden rounded-lg border border-border bg-card">
                    <Each of={userPackages()} key={(p) => `user:${p.source}`}>
                      {(pkg) => <InstalledRow pkg={pkg} />}
                    </Each>
                  </View>
                </View>
              </If>

              <If when={projectPackages().length > 0}>
                <View class="gap-2">
                  <Text class="text-muted-foreground" style={CAPTION_STYLE}>
                    {bi(
                      `Project packages · ${sessionStore.workspace()?.name ?? ""} (${projectPackages().length})`,
                      `项目插件包 · ${sessionStore.workspace()?.name ?? ""} (${projectPackages().length})`,
                    )}
                  </Text>
                  <View class="overflow-hidden rounded-lg border border-border bg-card">
                    <Each of={projectPackages()} key={(p) => `project:${p.source}`}>
                      {(pkg) => <InstalledRow pkg={pkg} />}
                    </Each>
                  </View>
                </View>
              </If>
            </If>
          </If>

          {/* CUSTOM SOURCE TAB */}
          <If when={pluginsStore.tab() === "custom"}>
            <View class="gap-4 rounded-lg border border-border bg-card p-4">
              <Field
                label={bi("Package source", "插件包来源")}
                value={pluginsStore.customSource()}
                onChange={(v) => pluginsStore.customSource.set(v)}
                placeholder="npm:pi-mcp-adapter  or  git:github.com/user/repo@v1"
                help={
                  pluginsStore.scope() === "project" && sessionStore.workspace()
                    ? bi(
                        `Installs into ${sessionStore.workspace()?.name}/.pi/settings.json (--local).`,
                        `将安装至 ${sessionStore.workspace()?.name}/.pi/settings.json（--local）。`,
                      )
                    : bi(
                        "Installs into ~/.pi/agent/settings.json for all projects.",
                        "将安装至 ~/.pi/agent/settings.json，对所有项目生效。",
                      )
                }
                mono
                returnKeyType="done"
                testID="custom-package-input"
                onSubmit={submitCustomInstall}
              />

              <View class="flex-row items-center justify-between gap-3">
                <View class="flex-row items-center gap-1.5">
                  <Icon name="alert-circle" size={12} tone="muted-foreground" />
                  <Text class="text-xs text-muted-foreground">
                    {bi(
                      "Packages can run extension code. Review third-party sources before installing.",
                      "插件包可执行扩展代码，安装第三方来源前请先确认可信度。",
                    )}
                  </Text>
                </View>
                <Button
                  label={
                    pluginsStore.busyKey()?.startsWith("install:")
                      ? bi("Installing…", "安装中…")
                      : bi("Install", "安装")
                  }
                  icon="download"
                  size="sm"
                  variant="primary"
                  disabled={
                    pluginsStore.busyKey() !== null ||
                    pluginsStore.customSource().trim().length === 0
                  }
                  testID="custom-package-install-btn"
                  onPress={submitCustomInstall}
                />
              </View>
            </View>

            <View class="gap-2">
              <Text class="text-muted-foreground" style={CAPTION_STYLE}>
                {bi("Supported Pi package sources", "支持的 Pi 插件来源格式")}
              </Text>
              <View class="overflow-hidden rounded-lg border border-border bg-card">
                <Each of={sourceExamples()} key={(row) => row.id}>
                  {(row) => (
                    <View class="flex-row items-center justify-between gap-4 border-b border-border bg-card px-4 py-2.5 last:border-b-0">
                      <View class="gap-0.5">
                        <Text class="text-xs font-semibold text-foreground">{row().example}</Text>
                        <Text class="text-xs text-muted-foreground">{row().note}</Text>
                      </View>
                      <Badge label={row().kind} tone="neutral" />
                    </View>
                  )}
                </Each>
              </View>
            </View>
          </If>
        </View>
          </Scroll>
        }
      >
        <SkillsPanel
          onUseSkill={(skillName) => {
            sessionStore.draft.set(`/skill:${skillName} `);
            props.onClose();
            sessionStore.requestComposerFocus();
          }}
        />
      </If>
    </View>
  );
}
