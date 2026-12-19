import {
  Clipboard,
  computed,
  openUrl,
  platform,
  Scroll,
  signal,
  Text,
  View,
  WebView,
  type WebViewRef,
} from "nsh";
import { DiffView, Editor, type EditorRef } from "nsh/base";
import { revealPath, titleBar } from "nsh/desktop";
import { type FileTreeEntry, type GitChangeEntry } from "nsp-native";
import { bi } from "../i18n";
import { artifactsStore } from "../store/artifacts";
import {
  filePreviewSupportsCodeToggle,
  filePreviewUsesWebView,
  formatFileSize,
  inspectorStore,
} from "../store/inspector";
import { sessionStore } from "../store/session";
import {
  Badge,
  Button,
  CAPTION_STYLE,
  Collapsible,
  Icon,
  IconButton,
  MarkdownView,
  MOTION_CLASSES,
  RowButton,
  SearchField,
  SegmentedGroup,
  SegmentedItem,
  type BadgeTone,
  type IconName,
} from "../ui";
import { ArtifactsTabContent } from "./ArtifactsPanel";

function splitParentPath(relPath: string): { name: string; dir: string } {
  const idx = relPath.lastIndexOf("/");
  if (idx < 0) return { name: relPath, dir: "" };
  return { name: relPath.slice(idx + 1), dir: relPath.slice(0, idx) };
}

function appendReloadParam(url: string, key: number): string {
  if (key <= 0) return url;
  return `${url}${url.includes("?") ? "&" : "?"}_r=${key}`;
}

function fileIconForName(name: string): IconName {
  const lower = name.toLowerCase();
  if (
    lower.endsWith(".ts") ||
    lower.endsWith(".tsx") ||
    lower.endsWith(".js") ||
    lower.endsWith(".jsx") ||
    lower.endsWith(".mjs") ||
    lower.endsWith(".rs") ||
    lower.endsWith(".py") ||
    lower.endsWith(".go") ||
    lower.endsWith(".json") ||
    lower.endsWith(".toml") ||
    lower.endsWith(".yaml") ||
    lower.endsWith(".yml") ||
    lower.endsWith(".css") ||
    lower.endsWith(".html") ||
    lower.endsWith(".sh")
  ) {
    return "code";
  }
  return "file-text";
}

function changeStatusBadge(status: string): { label: string; tone: BadgeTone } {
  switch (status) {
    case "added":
      return { label: "A", tone: "success" };
    case "untracked":
      return { label: "U", tone: "success" };
    case "deleted":
      return { label: "D", tone: "danger" };
    case "renamed":
      return { label: "R", tone: "info" };
    case "copied":
      return { label: "C", tone: "info" };
    case "conflicted":
      return { label: "!", tone: "danger" };
    default:
      return { label: "M", tone: "warning" };
  }
}

function DirTreeNodes(props: { relDir: string; depth: number }) {
  const entries = computed<FileTreeEntry[]>(
    () => inspectorStore.dirEntries()[props.relDir] ?? [],
  );
  const isLoading = () => !!inspectorStore.loadingDirs()[props.relDir];

  return (
    <View class="w-full gap-0.5">
      <If when={isLoading() && entries().length === 0}>
        <View
          class="py-1 pr-2"
          style={{ paddingLeft: 12 + props.depth * 14 }}
        >
          <Text class="text-xs text-subtle-foreground">{bi("Loading…", "加载中…")}</Text>
        </View>
      </If>

      <Each of={entries()} key={(item) => item.relPath}>
        {(entry) => {
          const isExpanded = () => !!inspectorStore.expandedDirs()[entry().relPath];
          const indentLeft = 8 + props.depth * 14;
          return (
            <View class="w-full">
              <If
                when={entry().isDir}
                else={
                  <RowButton
                    variant="ghost"
                    accessibilityLabel={`Preview file ${entry().relPath}`}
                    testID={`file-row-${entry().relPath}`}
                    class="w-full rounded-md py-1.5 pr-2"
                    onPress={() => void inspectorStore.openFile(entry().relPath)}
                  >
                    <View
                      class="w-full flex-row items-center justify-between gap-2"
                      style={{ paddingLeft: indentLeft }}
                    >
                      <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
                        <View class="w-3 shrink-0" />
                        <Icon
                          name={fileIconForName(entry().name)}
                          size={12}
                          tone="muted-foreground"
                        />
                        <Text class="min-w-0 flex-1 truncate text-xs text-foreground">
                          {entry().name}
                        </Text>
                      </View>
                      <Text class="shrink-0 tabular-nums text-subtle-foreground" style={CAPTION_STYLE}>
                        {formatFileSize(entry().sizeBytes)}
                      </Text>
                    </View>
                  </RowButton>
                }
              >
                <RowButton
                  variant="ghost"
                  expanded={isExpanded()}
                  accessibilityLabel={`Toggle folder ${entry().relPath}`}
                  testID={`file-dir-${entry().relPath}`}
                  class="w-full rounded-md py-1.5 pr-2"
                  onPress={() => inspectorStore.toggleDir(entry().relPath)}
                >
                  <View
                    class="w-full flex-row items-center gap-1.5"
                    style={{ paddingLeft: indentLeft }}
                  >
                    <View
                      class={`w-3 shrink-0 items-center justify-center ${MOTION_CLASSES.chevronRotate}`}
                      style={{ transform: [{ rotate: isExpanded() ? "90deg" : "0deg" }] }}
                    >
                      <Icon name="chevron-right" size={11} tone="subtle-foreground" />
                    </View>
                    <Icon
                      name={isExpanded() ? "folder-open" : "folder"}
                      size={12}
                      tone="muted-foreground"
                    />
                    <Text class="min-w-0 flex-1 truncate text-xs font-semibold text-foreground">
                      {entry().name}
                    </Text>
                  </View>
                </RowButton>

                <Collapsible
                  open={isExpanded()}
                  content={
                    <If when={isExpanded()}>
                      <DirTreeNodes relDir={entry().relPath} depth={props.depth + 1} />
                    </If>
                  }
                />
              </If>
            </View>
          );
        }}
      </Each>
    </View>
  );
}

function FilesTabPane() {
  const isMac = platform.os === "macos";
  const webViewAvailable = signal<boolean | null>(null);
  const webViewError = signal<string | null>(null);
  const copied = signal(false);
  let editorRef: EditorRef | undefined;
  let webViewRef: WebViewRef | undefined;

  queueMicrotask(() => {
    void WebView.available()
      .then((ok) => webViewAvailable.set(ok))
      .catch(() => webViewAvailable.set(false));
  });

  const preview = () => inspectorStore.filePreview();
  const isPreviewOpen = () => inspectorStore.selectedFilePath() !== null;
  const isSearching = () => inspectorStore.fileSearchQuery().trim().length > 0;

  const showingCode = () => {
    const p = preview();
    if (!p) return false;
    if (p.kind === "code") return true;
    return filePreviewSupportsCodeToggle(p.kind) && inspectorStore.filePreviewMode() === "code";
  };

  const showingMarkdown = () => {
    const p = preview();
    return Boolean(p && p.kind === "markdown" && inspectorStore.filePreviewMode() === "preview");
  };

  const showingWebView = () => {
    const p = preview();
    return Boolean(
      p && filePreviewUsesWebView(p.kind) && inspectorStore.filePreviewMode() === "preview",
    );
  };

  const copyContentOrPath = () => {
    const p = preview();
    if (!p) return;
    const payload = p.textContent ?? p.relPath;
    void Clipboard.writeText(payload);
    copied.set(true);
    setTimeout(() => copied.set(false), 1600);
  };

  const matchLabel = () => {
    if (inspectorStore.fileFindQuery().length === 0) return "";
    const count = inspectorStore.fileFindCount();
    const cur = inspectorStore.fileFindCurrent();
    if (count === 0) return "0";
    return cur !== null ? `${cur + 1}/${count}` : String(count);
  };

  const printHtmlFile = () => {
    if (!webViewRef) return;
    void webViewRef.evaluate("window.print()").catch(() => {});
  };

  return (
    <If
      when={inspectorStore.workspacePath() !== null}
      else={
        <View class="flex-1 items-center justify-center p-6">
          <View class="max-w-xs items-center gap-2 rounded-lg border border-border bg-surface-subtle px-5 py-6">
            <Icon name="folder" size={18} tone="muted-foreground" />
            <Text class="text-center text-xs font-semibold text-foreground">
              {bi("No active project", "暂无活动项目")}
            </Text>
            <Text class="text-center text-xs text-muted-foreground">
              {bi(
                "Add or open a project in the sidebar to browse its files.",
                "在左侧边栏添加或打开项目后即可浏览其文件。",
              )}
            </Text>
          </View>
        </View>
      }
    >
      <View testID="files-tab-pane" class="min-h-0 flex-1 flex-col">
        {/* ── MODE 1: WORKSPACE FILE TREE & SEARCH ── */}
        <If when={!isPreviewOpen()}>
          <View class="border-b border-border px-2.5 py-2">
            <SearchField
              value={inspectorStore.fileSearchQuery()}
              onChange={(val) => inspectorStore.setFileSearch(val)}
              placeholder={bi("Search files…", "搜索文件…")}
              accessibilityLabel={bi("Search workspace files", "搜索工作区文件")}
              testID="files-search-input"
            />
          </View>

          <If when={inspectorStore.treeError()}>
            {(err) => (
              <View class="m-2.5 rounded-md border border-destructive bg-destructive-soft px-3 py-2">
                <Text class="text-xs text-destructive">{err()}</Text>
              </View>
            )}
          </If>

          <Scroll
            testID="files-tree-scroll"
            fadingEdgeLength={{ start: 6, end: 6 }}
            class="min-h-0 flex-1"
          >
            <If
              when={isSearching()}
              else={
                <View class="p-2">
                  <DirTreeNodes relDir="" depth={0} />
                </View>
              }
            >
              <View testID="files-search-results" class="gap-0.5 p-2">
                <If
                  when={!inspectorStore.searchingFiles() || inspectorStore.searchResults().length > 0}
                  else={
                    <View class="px-2.5 py-4">
                      <Text class="text-xs text-muted-foreground">
                        {bi("Searching files…", "正在搜索文件…")}
                      </Text>
                    </View>
                  }
                >
                  <If
                    when={inspectorStore.searchResults().length > 0}
                    else={
                      <View class="rounded-lg border border-border bg-surface-subtle px-3 py-4">
                        <Text class="text-xs text-muted-foreground">
                          {bi("No matching files.", "没有匹配的文件。")}
                        </Text>
                      </View>
                    }
                  >
                    <Each of={inspectorStore.searchResults()} key={(item) => item.relPath}>
                      {(entry) => {
                        const parts = () => splitParentPath(entry().relPath);
                        return (
                          <RowButton
                            variant="ghost"
                            accessibilityLabel={`Preview file ${entry().relPath}`}
                            testID={`file-search-row-${entry().relPath}`}
                            class="w-full rounded-md px-2.5 py-1.5"
                            onPress={() => void inspectorStore.openFile(entry().relPath)}
                          >
                            <View class="w-full flex-row items-center justify-between gap-2">
                              <View class="min-w-0 flex-1 flex-row items-center gap-2">
                                <Icon
                                  name={fileIconForName(entry().name)}
                                  size={12}
                                  tone="muted-foreground"
                                />
                                <View class="min-w-0 flex-1">
                                  <Text class="truncate text-xs font-semibold text-foreground">
                                    {parts().name}
                                  </Text>
                                  <If when={parts().dir.length > 0}>
                                    <Text class="truncate text-xs text-subtle-foreground">
                                      {parts().dir}
                                    </Text>
                                  </If>
                                </View>
                              </View>
                              <Text
                                class="shrink-0 tabular-nums text-subtle-foreground"
                                style={CAPTION_STYLE}
                              >
                                {formatFileSize(entry().sizeBytes)}
                              </Text>
                            </View>
                          </RowButton>
                        );
                      }}
                    </Each>
                  </If>
                </If>
              </View>
            </If>
          </Scroll>
        </If>

        {/* ── MODE 2: READ-ONLY FILE PREVIEW ── */}
        <If when={isPreviewOpen()}>
          <View class="min-h-0 flex-1 flex-col">
            {/* Path bar + Back + Quick actions */}
            <View class="flex-row items-center justify-between gap-1.5 border-b border-border bg-surface-subtle px-2 py-1.5">
              <View class="min-w-0 flex-1 flex-row items-center gap-1">
                <IconButton
                  icon="arrow-left"
                  size="xs"
                  variant="ghost"
                  accessibilityLabel={bi("Back to files", "返回文件列表")}
                  tooltip={bi("Back to files", "返回文件列表")}
                  testID="files-back-btn"
                  onPress={() => {
                    webViewError.set(null);
                    inspectorStore.backToFileTree();
                  }}
                />
                <View class="min-w-0 flex-1">
                  <Text
                    testID="files-preview-path"
                    class="truncate font-mono text-xs font-semibold text-foreground"
                  >
                    {preview()?.relPath ?? inspectorStore.selectedFilePath() ?? ""}
                  </Text>
                </View>
              </View>

              <If when={preview()}>
                {(p) => (
                  <View class="shrink-0 flex-row items-center gap-0.5">
                    <If when={showingCode() && Boolean(p().textContent !== null)}>
                      <IconButton
                        icon="search"
                        size="xs"
                        variant="ghost"
                        selected={inspectorStore.fileFindOpen()}
                        accessibilityLabel={bi("Find in file", "在文件中查找")}
                        tooltip={bi("Find in file", "在文件中查找")}
                        testID="files-find-btn"
                        onPress={() => inspectorStore.toggleFileFind()}
                      />
                    </If>

                    <If when={p().kind === "html" && showingWebView() && webViewAvailable() === true}>
                      <IconButton
                        icon="printer"
                        size="xs"
                        variant="ghost"
                        accessibilityLabel={bi("Print or save as PDF", "打印或另存为 PDF")}
                        tooltip={bi("Print / Save as PDF", "打印 / 导出 PDF")}
                        onPress={printHtmlFile}
                      />
                    </If>

                    <If when={showingWebView()}>
                      <IconButton
                        icon="refresh-cw"
                        size="xs"
                        variant="ghost"
                        accessibilityLabel={bi("Reload preview", "重新加载预览")}
                        tooltip={bi("Reload preview", "重新加载预览")}
                        onPress={() => {
                          webViewError.set(null);
                          inspectorStore.reloadFileWebView();
                        }}
                      />
                    </If>

                    <If when={Boolean(p().rawUrl)}>
                      <IconButton
                        icon="external-link"
                        size="xs"
                        variant="ghost"
                        accessibilityLabel={bi("Open in browser", "在浏览器中打开")}
                        tooltip={bi("Open in browser", "在浏览器中打开")}
                        onPress={() => {
                          const url = p().rawUrl;
                          if (url) void openUrl(url);
                        }}
                      />
                    </If>

                    <IconButton
                      icon={copied() ? "check" : "copy"}
                      size="xs"
                      variant="ghost"
                      accessibilityLabel={
                        p().textContent !== null
                          ? bi("Copy file content", "复制文件内容")
                          : bi("Copy path", "复制路径")
                      }
                      tooltip={
                        copied()
                          ? bi("Copied", "已复制")
                          : p().textContent !== null
                            ? bi("Copy content", "复制内容")
                            : bi("Copy path", "复制路径")
                      }
                      testID="files-copy-btn"
                      onPress={copyContentOrPath}
                    />

                    <IconButton
                      icon="folder-open"
                      size="xs"
                      variant="ghost"
                      accessibilityLabel={
                        isMac
                          ? bi("Reveal in Finder", "在访达中显示")
                          : bi("Open file location", "打开文件位置")
                      }
                      tooltip={
                        isMac
                          ? bi("Reveal in Finder", "在访达中显示")
                          : bi("Open file location", "打开文件位置")
                      }
                      testID="files-reveal-btn"
                      onPress={() => void revealPath(p().absPath)}
                    />
                  </View>
                )}
              </If>
            </View>

            {/* Secondary strip: Preview/Code switcher + file metadata */}
            <If when={preview()}>
              {(p) => (
                <View class="flex-row items-center justify-between gap-2 border-b border-border bg-background px-3 py-1.5">
                  <If
                    when={filePreviewSupportsCodeToggle(p().kind)}
                    else={
                      <View class="flex-row items-center gap-1.5">
                        <Badge
                          label={p().language ? p().language! : p().kind}
                          tone="neutral"
                          mono
                        />
                        <Badge label={bi("Read-only", "只读")} tone="neutral" />
                      </View>
                    }
                  >
                    <SegmentedGroup>
                      <SegmentedItem
                        label={bi("Preview", "预览")}
                        selected={inspectorStore.filePreviewMode() === "preview"}
                        class="flex-none px-2.5"
                        testID="files-mode-preview"
                        onSelect={() => inspectorStore.filePreviewMode.set("preview")}
                      />
                      <SegmentedItem
                        label={bi("Code", "源码")}
                        selected={inspectorStore.filePreviewMode() === "code"}
                        class="flex-none px-2.5"
                        testID="files-mode-code"
                        onSelect={() => inspectorStore.filePreviewMode.set("code")}
                      />
                    </SegmentedGroup>
                  </If>

                  <Text class="shrink-0 tabular-nums text-subtle-foreground" style={CAPTION_STYLE}>
                    {p().lineCount > 0
                      ? bi(
                          `${p().lineCount} lines · ${formatFileSize(p().sizeBytes)}`,
                          `${p().lineCount} 行 · ${formatFileSize(p().sizeBytes)}`,
                        )
                      : formatFileSize(p().sizeBytes)}
                  </Text>
                </View>
              )}
            </If>

            {/* Toggleable Find-in-File bar for code preview */}
            <If when={inspectorStore.fileFindOpen() && showingCode()}>
              <View
                testID="files-find-bar"
                class="flex-row items-center gap-1.5 border-b border-border bg-surface-subtle px-2.5 py-1.5"
              >
                <SearchField
                  value={inspectorStore.fileFindQuery()}
                  onChange={(val) => inspectorStore.fileFindQuery.set(val)}
                  onSubmit={() => editorRef?.run("findNext")}
                  placeholder={bi("Find in file…", "在文件中查找…")}
                  accessibilityLabel={bi("Find text in file", "在文件中查找文本")}
                  testID="files-find-input"
                  class="flex-1"
                />
                <If when={matchLabel().length > 0}>
                  <Text
                    testID="files-find-count"
                    class="px-1 tabular-nums text-xs text-muted-foreground"
                  >
                    {matchLabel()}
                  </Text>
                </If>
                <IconButton
                  icon="arrow-up"
                  size="xs"
                  variant="ghost"
                  accessibilityLabel="Previous match"
                  tooltip="Previous match"
                  disabled={inspectorStore.fileFindCount() === 0}
                  testID="files-find-prev"
                  onPress={() => editorRef?.run("findPrevious")}
                />
                <IconButton
                  icon="arrow-down"
                  size="xs"
                  variant="ghost"
                  accessibilityLabel="Next match"
                  tooltip="Next match"
                  disabled={inspectorStore.fileFindCount() === 0}
                  testID="files-find-next"
                  onPress={() => editorRef?.run("findNext")}
                />
                <IconButton
                  icon="x"
                  size="xs"
                  variant="ghost"
                  accessibilityLabel="Close find"
                  onPress={() => inspectorStore.toggleFileFind()}
                />
              </View>
            </If>

            {/* Error states */}
            <If when={inspectorStore.fileError()}>
              {(err) => (
                <View class="m-3 rounded-md border border-destructive bg-destructive-soft p-3">
                  <Text class="text-xs text-destructive">{err()}</Text>
                </View>
              )}
            </If>

            <If when={webViewError()}>
              {(err) => (
                <View class="border-b border-warning bg-warning-soft px-3 py-2">
                  <Text class="text-xs text-warning">{err()}</Text>
                </View>
              )}
            </If>

            <If when={inspectorStore.fileLoading() && !preview()}>
              <View class="flex-1 items-center justify-center p-6">
                <Text class="text-xs text-muted-foreground">
                  {bi("Loading file…", "正在加载文件…")}
                </Text>
              </View>
            </If>

            {/* Active file preview canvas */}
            <If when={preview()}>
              {(p) => (
                <View class="min-h-0 flex-1">
                  {/* Rich Media WebView (HTML, PDF, SVG, Image) */}
                  <If when={showingWebView()}>
                    <If
                      when={webViewAvailable() !== false && Boolean(p().previewUrl)}
                      else={
                        <View
                          testID="files-webview-fallback"
                          class="flex-1 items-center justify-center gap-3 p-6"
                        >
                          <Icon name="file-text" size={18} tone="muted-foreground" />
                          <Text class="text-center text-sm font-semibold text-foreground">
                            {p().name}
                          </Text>
                          <Text class="text-center font-mono text-xs text-muted-foreground">
                            {`${p().relPath} · ${formatFileSize(p().sizeBytes)}`}
                          </Text>
                          <View class="flex-row items-center gap-2 pt-1">
                            <If when={filePreviewSupportsCodeToggle(p().kind)}>
                              <Button
                                label={bi("View code", "查看源码")}
                                icon="code"
                                size="xs"
                                variant="secondary"
                                onPress={() => inspectorStore.filePreviewMode.set("code")}
                              />
                            </If>
                            <Button
                              label={isMac ? bi("Reveal in Finder", "在访达中显示") : bi("Open folder", "打开目录")}
                              icon="folder-open"
                              size="xs"
                              variant="primary"
                              onPress={() => void revealPath(p().absPath)}
                            />
                          </View>
                        </View>
                      }
                    >
                      <WebView
                        ref={(node) => {
                          webViewRef = node;
                        }}
                        src={appendReloadParam(
                          p().previewUrl!,
                          inspectorStore.fileWebViewReloadKey(),
                        )}
                        incognito
                        zoomable
                        testID="files-webview"
                        onLoad={() => webViewError.set(null)}
                        onError={(e) => {
                          webViewError.set(e.message || "Preview failed to load.");
                        }}
                        class="flex-1 bg-background"
                      />
                    </If>
                  </If>

                  {/* Native Markdown preview */}
                  <If when={showingMarkdown()}>
                    <Scroll
                      fadingEdgeLength={{ start: 6, end: 6 }}
                      class="min-h-0 flex-1 bg-background"
                    >
                      <View testID="files-markdown-preview" selectable class="p-5">
                        <MarkdownView markdown={p().textContent ?? ""} />
                      </View>
                    </Scroll>
                  </If>

                  {/* Native syntax-highlighted read-only Code Editor */}
                  <If when={showingCode()}>
                    <If
                      when={p().textContent !== null ? p().textContent : null}
                      else={
                        <View class="flex-1 items-center justify-center gap-3 p-6">
                          <Icon name="file-text" size={18} tone="muted-foreground" />
                          <Text class="text-center text-xs text-muted-foreground">
                            {p().truncated
                              ? bi(
                                  "File exceeds the 1 MB inline preview limit.",
                                  "文件超过 1 MB 内联预览上限。",
                                )
                              : bi("Text content unavailable.", "无法显示文本内容。")}
                          </Text>
                          <Button
                            label={isMac ? bi("Reveal in Finder", "在访达中显示") : bi("Open folder", "打开目录")}
                            icon="folder-open"
                            size="xs"
                            variant="secondary"
                            onPress={() => void revealPath(p().absPath)}
                          />
                        </View>
                      }
                    >
                      {(code) => (
                        <View class="min-h-0 flex-1 bg-code-bg">
                          <Editor
                            ref={(node) => {
                              editorRef = node;
                            }}
                            testID="files-code-editor"
                            value={code()}
                            language={p().language ?? p().name}
                            readOnly
                            lineNumbers
                            folding
                            softWrap={false}
                            activeLine={false}
                            scrollBeyondLastLine={false}
                            fontSize={12}
                            lineHeight={19}
                            search={
                              inspectorStore.fileFindOpen() &&
                              inspectorStore.fileFindQuery().length > 0
                                ? { query: inspectorStore.fileFindQuery() }
                                : null
                            }
                            onSearchChange={({ result }) => {
                              inspectorStore.fileFindCount.set(result.count);
                              inspectorStore.fileFindCurrent.set(result.current ?? null);
                            }}
                            classes={{
                              gutter: "bg-surface-subtle",
                              lineNumber: "text-xs text-subtle-foreground",
                              content: "bg-code-bg",
                              line: "text-foreground",
                            }}
                            class="min-h-0 flex-1 bg-code-bg"
                          />
                        </View>
                      )}
                    </If>
                  </If>

                  {/* Binary / Oversize fallback */}
                  <If when={p().kind === "binary" || p().kind === "too_large"}>
                    <View
                      testID="files-binary-fallback"
                      class="flex-1 items-center justify-center p-6"
                    >
                      <View class="max-w-xs items-center gap-2.5 rounded-lg border border-border bg-surface-subtle px-5 py-6">
                        <Icon name="file-text" size={18} tone="muted-foreground" />
                        <Text class="text-center text-sm font-semibold text-foreground">
                          {p().name}
                        </Text>
                        <Text class="text-center text-xs text-muted-foreground">
                          {p().kind === "too_large"
                            ? bi(
                                `File is ${formatFileSize(p().sizeBytes)} and exceeds the 1 MB inline preview limit.`,
                                `文件大小为 ${formatFileSize(p().sizeBytes)}，超过 1 MB 内联预览上限。`,
                              )
                            : bi(
                                `Binary file (${formatFileSize(p().sizeBytes)}) cannot be displayed as text.`,
                                `二进制文件（${formatFileSize(p().sizeBytes)}）无法以文本形式显示。`,
                              )}
                        </Text>
                        <Button
                          label={
                            isMac
                              ? bi("Reveal in Finder", "在访达中显示")
                              : bi("Open file location", "打开文件位置")
                          }
                          icon="folder-open"
                          size="xs"
                          variant="secondary"
                          onPress={() => void revealPath(p().absPath)}
                        />
                      </View>
                    </View>
                  </If>
                </View>
              )}
            </If>
          </View>
        </If>
      </View>
    </If>
  );
}

function ChangesTabPane() {
  const isMac = platform.os === "macos";
  const copied = signal(false);

  const snap = () => inspectorStore.changes();
  const selected = () => inspectorStore.selectedChange();
  const diff = () => inspectorStore.diffDetail();

  // In non-Git directories, collect distinct file paths touched by edit/write tool calls in this session.
  const sessionEditedPaths = computed<string[]>(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of sessionStore.items()) {
      if (item.kind !== "assistant") continue;
      for (const tc of item.toolCalls) {
        const lower = tc.toolName.toLowerCase();
        if (lower !== "edit" && lower !== "write") continue;
        const p = typeof tc.args.path === "string" ? tc.args.path.trim() : "";
        if (p && !seen.has(p)) {
          seen.add(p);
          out.push(p);
        }
      }
    }
    return out;
  });

  const copyDiffPatch = () => {
    const patch = diff()?.patch;
    if (!patch) return;
    void Clipboard.writeText(patch);
    copied.set(true);
    setTimeout(() => copied.set(false), 1600);
  };

  return (
    <If
      when={inspectorStore.workspacePath() !== null}
      else={
        <View class="flex-1 items-center justify-center p-6">
          <View class="max-w-xs items-center gap-2 rounded-lg border border-border bg-surface-subtle px-5 py-6">
            <Icon name="file-diff" size={18} tone="muted-foreground" />
            <Text class="text-center text-xs font-semibold text-foreground">
              {bi("No active project", "暂无活动项目")}
            </Text>
            <Text class="text-center text-xs text-muted-foreground">
              {bi(
                "Add or open a project in the sidebar to inspect Git changes.",
                "在左侧边栏添加或打开项目后即可查看 Git 变更。",
              )}
            </Text>
          </View>
        </View>
      }
    >
      <View testID="changes-tab-pane" class="min-h-0 flex-1 flex-col">
        {/* ── MODE 1: CHANGED FILES LIST ── */}
        <If when={!selected()}>
          {/* Summary header strip */}
          <If when={snap()?.isGit}>
            <View class="flex-row items-center justify-between gap-2 border-b border-border bg-surface-subtle px-3 py-1.5">
              <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
                <Icon name="git-branch" size={12} tone="muted-foreground" />
                <Text class="truncate text-xs font-semibold text-foreground">
                  {snap()?.branch ?? "HEAD"}
                </Text>
                <Text class="shrink-0 text-xs text-subtle-foreground">
                  {bi(
                    `· ${snap()?.files.length ?? 0} ${snap()?.files.length === 1 ? "file" : "files"}`,
                    `· ${snap()?.files.length ?? 0} 个文件`,
                  )}
                </Text>
              </View>
              <If when={(snap()?.totalAdditions ?? 0) > 0 || (snap()?.totalDeletions ?? 0) > 0}>
                <View class="shrink-0 flex-row items-center gap-1.5">
                  <If when={(snap()?.totalAdditions ?? 0) > 0}>
                    <Text class="font-mono text-xs tabular-nums text-diff-add-fg">
                      {`+${snap()?.totalAdditions ?? 0}`}
                    </Text>
                  </If>
                  <If when={(snap()?.totalDeletions ?? 0) > 0}>
                    <Text class="font-mono text-xs tabular-nums text-diff-del-fg">
                      {`-${snap()?.totalDeletions ?? 0}`}
                    </Text>
                  </If>
                </View>
              </If>
            </View>
          </If>

          <If when={inspectorStore.changesError()}>
            {(err) => (
              <View class="m-2.5 rounded-md border border-destructive bg-destructive-soft px-3 py-2">
                <Text class="text-xs text-destructive">{err()}</Text>
              </View>
            )}
          </If>

          <Scroll
            testID="changes-list"
            fadingEdgeLength={{ start: 6, end: 6 }}
            class="min-h-0 flex-1"
          >
            <If
              when={snap() && !snap()!.isGit}
              else={
                <If
                  when={(snap()?.files.length ?? 0) > 0}
                  else={
                    <View class="p-4">
                      <View class="items-center gap-2 rounded-lg border border-border bg-surface-subtle px-4 py-8">
                        <Icon name="circle-check" size={18} tone="muted-foreground" />
                        <Text class="text-xs font-semibold text-foreground">
                          {inspectorStore.changesLoading()
                            ? bi("Checking changes…", "正在检查变更…")
                            : bi("Working tree clean", "工作区很干净")}
                        </Text>
                        <Text class="text-center text-xs text-muted-foreground">
                          {bi(
                            "Uncommitted Git changes appear here automatically as Pi edits files.",
                            "Pi 修改文件后，未提交的 Git 变更会自动显示在这里。",
                          )}
                        </Text>
                      </View>
                    </View>
                  }
                >
                  <View class="gap-1.5 p-2.5">
                    <Each of={snap()?.files ?? []} key={(item) => `${item.status}:${item.relPath}`}>
                      {(entry) => {
                        const badge = () => changeStatusBadge(entry().status);
                        const parts = () => splitParentPath(entry().relPath);
                        return (
                          <RowButton
                            variant="ghost"
                            accessibilityLabel={`Inspect diff for ${entry().relPath}`}
                            testID={`change-row-${entry().relPath}`}
                            class="w-full rounded-lg border border-border bg-card px-3 py-2"
                            onPress={() => void inspectorStore.openChange(entry())}
                          >
                            <View class="w-full flex-row items-center justify-between gap-2">
                              <View class="min-w-0 flex-1 flex-row items-center gap-2">
                                <Badge label={badge().label} tone={badge().tone} mono />
                                <View class="min-w-0 flex-1">
                                  <View class="flex-row items-center gap-1.5">
                                    <Text class="min-w-0 flex-1 truncate text-xs font-semibold text-foreground">
                                      {parts().name}
                                    </Text>
                                    <If when={entry().staged}>
                                      <Badge label={bi("Staged", "已暂存")} tone="neutral" />
                                    </If>
                                  </View>
                                  <If when={entry().oldPath ?? (parts().dir || null)}>
                                    {(sub) => (
                                      <Text class="truncate text-xs text-subtle-foreground">
                                        {entry().oldPath
                                          ? `${entry().oldPath} → ${entry().relPath}`
                                          : sub()}
                                      </Text>
                                    )}
                                  </If>
                                </View>
                              </View>

                              <View class="shrink-0 flex-row items-center gap-1.5">
                                <If
                                  when={!entry().isBinary}
                                  else={
                                    <Text class="font-mono text-xs text-subtle-foreground">Bin</Text>
                                  }
                                >
                                  <If when={entry().additions > 0}>
                                    <Text class="font-mono text-xs tabular-nums text-diff-add-fg">
                                      {`+${entry().additions}`}
                                    </Text>
                                  </If>
                                  <If when={entry().deletions > 0}>
                                    <Text class="font-mono text-xs tabular-nums text-diff-del-fg">
                                      {`-${entry().deletions}`}
                                    </Text>
                                  </If>
                                </If>
                                <Icon name="chevron-right" size={12} tone="subtle-foreground" />
                              </View>
                            </View>
                          </RowButton>
                        );
                      }}
                    </Each>
                  </View>
                </If>
              }
            >
              {/* Non-Git fallback */}
              <View class="gap-3 p-3">
                <View class="gap-1.5 rounded-lg border border-border bg-surface-subtle p-4">
                  <Text class="text-xs font-semibold text-foreground">
                    {bi("Not a Git repository", "非 Git 仓库")}
                  </Text>
                  <Text class="text-xs leading-5 text-muted-foreground">
                    {bi(
                      "Git working-tree diffs are unavailable in this folder. Initialize Git or browse files directly in the Files tab.",
                      "当前目录未初始化 Git，无法查看工作区 Diff。可初始化 Git 或直接切换到「文件」标签页浏览。",
                    )}
                  </Text>
                </View>

                <If when={sessionEditedPaths().length > 0}>
                  <View class="gap-1.5">
                    <Text class="px-1 text-subtle-foreground" style={CAPTION_STYLE}>
                      {bi("Files touched in this session", "本次会话修改的文件")}
                    </Text>
                    <Each of={sessionEditedPaths()} key={(p) => p}>
                      {(path) => (
                        <RowButton
                          variant="ghost"
                          class="w-full rounded-lg border border-border bg-card px-3 py-2"
                          onPress={() => void inspectorStore.openFile(path())}
                        >
                          <View class="w-full flex-row items-center justify-between gap-2">
                            <View class="min-w-0 flex-1 flex-row items-center gap-2">
                              <Icon name="file-text" size={12} tone="muted-foreground" />
                              <Text class="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
                                {path()}
                              </Text>
                            </View>
                            <Icon name="chevron-right" size={12} tone="subtle-foreground" />
                          </View>
                        </RowButton>
                      )}
                    </Each>
                  </View>
                </If>
              </View>
            </If>
          </Scroll>
        </If>

        {/* ── MODE 2: READ-ONLY SINGLE FILE DIFF PREVIEW ── */}
        <If when={selected()}>
          {(entry) => {
            const badge = () => changeStatusBadge(entry().status);
            return (
              <View class="min-h-0 flex-1 flex-col">
                {/* Path header */}
                <View class="flex-row items-center justify-between gap-2 border-b border-border bg-surface-subtle px-2 py-1.5">
                  <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
                    <IconButton
                      icon="arrow-left"
                      size="xs"
                      variant="ghost"
                      accessibilityLabel={bi("Back to changes list", "返回变更列表")}
                      tooltip={bi("Back to changes", "返回变更列表")}
                      testID="changes-back-btn"
                      onPress={() => inspectorStore.backToChangesList()}
                    />
                    <Badge label={badge().label} tone={badge().tone} mono />
                    <Text
                      testID="changes-preview-path"
                      class="min-w-0 flex-1 truncate font-mono text-xs font-semibold text-foreground"
                    >
                      {entry().relPath}
                    </Text>
                  </View>

                  <View class="shrink-0 flex-row items-center gap-1.5 pr-1">
                    <If when={(diff()?.additions ?? entry().additions) > 0}>
                      <Text class="font-mono text-xs tabular-nums text-diff-add-fg">
                        {`+${diff()?.additions ?? entry().additions}`}
                      </Text>
                    </If>
                    <If when={(diff()?.deletions ?? entry().deletions) > 0}>
                      <Text class="font-mono text-xs tabular-nums text-diff-del-fg">
                        {`-${diff()?.deletions ?? entry().deletions}`}
                      </Text>
                    </If>
                  </View>
                </View>

                {/* Layout switcher + read-only actions */}
                <View class="flex-row items-center justify-between gap-2 border-b border-border bg-background px-3 py-1.5">
                  <SegmentedGroup>
                    <SegmentedItem
                      label={bi("Unified", "合并视图")}
                      selected={inspectorStore.diffLayout() === "unified"}
                      class="flex-none px-2.5"
                      testID="changes-layout-unified"
                      onSelect={() => inspectorStore.diffLayout.set("unified")}
                    />
                    <SegmentedItem
                      label={bi("Split", "分栏视图")}
                      selected={inspectorStore.diffLayout() === "split"}
                      class="flex-none px-2.5"
                      testID="changes-layout-split"
                      onSelect={() => inspectorStore.diffLayout.set("split")}
                    />
                  </SegmentedGroup>

                  <View class="shrink-0 flex-row items-center gap-0.5">
                    <If when={entry().status !== "deleted"}>
                      <IconButton
                        icon="file-text"
                        size="xs"
                        variant="ghost"
                        accessibilityLabel={bi("Open full file preview", "打开完整文件预览")}
                        tooltip={bi("Open in Files", "在文件中打开")}
                        testID="changes-open-file-btn"
                        onPress={() => void inspectorStore.openFile(entry().relPath)}
                      />
                    </If>
                    <If when={Boolean(diff()?.patch)}>
                      <IconButton
                        icon={copied() ? "check" : "copy"}
                        size="xs"
                        variant="ghost"
                        accessibilityLabel={bi("Copy unified diff", "复制 Diff 补丁")}
                        tooltip={copied() ? bi("Copied", "已复制") : bi("Copy diff", "复制 Diff")}
                        testID="changes-copy-diff-btn"
                        onPress={copyDiffPatch}
                      />
                    </If>
                    <If when={entry().status !== "deleted"}>
                      <IconButton
                        icon="folder-open"
                        size="xs"
                        variant="ghost"
                        accessibilityLabel={
                          isMac
                            ? bi("Reveal in Finder", "在访达中显示")
                            : bi("Open file location", "打开文件位置")
                        }
                        tooltip={
                          isMac
                            ? bi("Reveal in Finder", "在访达中显示")
                            : bi("Open file location", "打开文件位置")
                        }
                        testID="changes-reveal-btn"
                        onPress={() => void revealPath(entry().absPath)}
                      />
                    </If>
                  </View>
                </View>

                <If when={inspectorStore.diffError()}>
                  {(err) => (
                    <View class="m-3 rounded-md border border-destructive bg-destructive-soft p-3">
                      <Text class="text-xs text-destructive">{err()}</Text>
                    </View>
                  )}
                </If>

                <If when={inspectorStore.diffLoading() && !diff()}>
                  <View class="flex-1 items-center justify-center p-6">
                    <Text class="text-xs text-muted-foreground">
                      {bi("Loading diff…", "正在加载 Diff…")}
                    </Text>
                  </View>
                </If>

                <If when={diff()}>
                  {(d) => (
                    <View class="min-h-0 flex-1 bg-code-bg">
                      <If
                        when={d().isBinary || (d().tooLarge && !d().patch)}
                        else={
                          <If
                            when={d().oldContent !== null && d().newContent !== null}
                            else={
                              <If
                                when={d().patch}
                                else={
                                  <View class="flex-1 items-center justify-center p-6">
                                    <Text class="text-xs text-muted-foreground">
                                      {bi("No textual differences to display.", "没有可显示的文本差异。")}
                                    </Text>
                                  </View>
                                }
                              >
                                {(patchText) => (
                                  <DiffView
                                    testID="changes-diff-view"
                                    patch={patchText()}
                                    language={d().language ?? undefined}
                                    layout={inspectorStore.diffLayout()}
                                    inline="word"
                                    indicators="bars"
                                    contextLines={3}
                                    lineNumbers
                                    background
                                    fontSize={12}
                                    lineHeight={19}
                                    classes={{
                                      gutter: "bg-surface-subtle",
                                      lineNumber: "text-xs text-subtle-foreground",
                                      lineNumberAdded: "font-mono text-xs text-diff-add-fg",
                                      lineNumberDeleted: "font-mono text-xs text-diff-del-fg",
                                      lineAdded: "bg-diff-add-bg",
                                      lineDeleted: "bg-diff-del-bg",
                                      wordAdded: "bg-diff-add-word",
                                      wordDeleted: "bg-diff-del-word",
                                      indicatorAdded: "bg-diff-add-fg",
                                      indicatorDeleted: "bg-diff-del-fg",
                                      separator: "bg-surface-subtle text-xs text-muted-foreground",
                                    }}
                                    class="min-h-0 flex-1"
                                  />
                                )}
                              </If>
                            }
                          >
                            <DiffView
                              testID="changes-diff-view"
                              oldValue={d().oldContent ?? ""}
                              newValue={d().newContent ?? ""}
                              language={d().language ?? undefined}
                              layout={inspectorStore.diffLayout()}
                              inline="word"
                              indicators="bars"
                              contextLines={3}
                              lineNumbers
                              background
                              fontSize={12}
                              lineHeight={19}
                              classes={{
                                gutter: "bg-surface-subtle",
                                lineNumber: "text-xs text-subtle-foreground",
                                lineNumberAdded: "font-mono text-xs text-diff-add-fg",
                                lineNumberDeleted: "font-mono text-xs text-diff-del-fg",
                                lineAdded: "bg-diff-add-bg",
                                lineDeleted: "bg-diff-del-bg",
                                wordAdded: "bg-diff-add-word",
                                wordDeleted: "bg-diff-del-word",
                                indicatorAdded: "bg-diff-add-fg",
                                indicatorDeleted: "bg-diff-del-fg",
                                separator: "bg-surface-subtle text-xs text-muted-foreground",
                              }}
                              class="min-h-0 flex-1"
                            />
                          </If>
                        }
                      >
                        <View
                          testID="changes-binary-fallback"
                          class="flex-1 items-center justify-center p-6"
                        >
                          <View class="max-w-xs items-center gap-2 rounded-lg border border-border bg-surface-subtle px-5 py-6">
                            <Icon name="file-diff" size={18} tone="muted-foreground" />
                            <Text class="text-center text-xs font-semibold text-foreground">
                              {d().isBinary
                                ? bi("Binary file changed", "二进制文件已更改")
                                : bi("Diff exceeds preview limit", "Diff 超出预览上限")}
                            </Text>
                            <Text class="text-center text-xs text-muted-foreground">
                              {d().isBinary
                                ? bi(
                                    "Binary files cannot be diffed line by line.",
                                    "二进制文件无法逐行对比差异。",
                                  )
                                : bi(
                                    "This file is too large for inline diff preview.",
                                    "此文件过大，无法在内联视图中预览 Diff。",
                                  )}
                            </Text>
                          </View>
                        </View>
                      </If>
                    </View>
                  )}
                </If>
              </View>
            );
          }}
        </If>
      </View>
    </If>
  );
}

export function RightSidebar() {
  const isMac = platform.os === "macos";

  const trailingInset = () => {
    if (!isMac && titleBar().right > 0) {
      return titleBar().right + 12;
    }
    return 10;
  };

  const changeCount = () => inspectorStore.changeCount();
  const artifactCount = () => inspectorStore.artifactCount();

  return (
    <View
      testID="right-sidebar"
      class="h-full flex-1 flex-col bg-background"
    >
      {/* Unified 40pt Header aligned with left sidebar and main TopBar */}
      <View
        desktop={{ windowDrag: true }}
        class="h-10 shrink-0 flex-row items-center justify-between gap-2 border-b border-border bg-background pl-2.5"
        style={{ paddingRight: trailingInset() }}
      >
        <View desktop={{ windowDrag: false }} class="min-w-0 flex-1 flex-row items-center">
          <SegmentedGroup>
            <SegmentedItem
              label={bi("Files", "文件")}
              selected={inspectorStore.activeTab() === "files"}
              class="h-6 flex-none px-2.5"
              testID="inspector-tab-files"
              onSelect={() => inspectorStore.openTab("files")}
            />
            <SegmentedItem
              label={
                changeCount() > 0
                  ? `${bi("Changes", "变更")} (${changeCount()})`
                  : bi("Changes", "变更")
              }
              selected={inspectorStore.activeTab() === "changes"}
              class="h-6 flex-none px-2.5"
              testID="inspector-tab-changes"
              onSelect={() => inspectorStore.openTab("changes")}
            />
            <If when={artifactCount() > 0}>
              <SegmentedItem
                label={`${bi("Artifacts", "成果")} (${artifactCount()})`}
                selected={inspectorStore.activeTab() === "artifacts"}
                class="h-6 flex-none px-2.5"
                testID="inspector-tab-artifacts"
                onSelect={() => inspectorStore.openArtifactsList()}
              />
            </If>
          </SegmentedGroup>
        </View>

        <View class="shrink-0 flex-row items-center gap-0.5" desktop={{ windowDrag: false }}>
          <IconButton
            icon="refresh-cw"
            size="xs"
            variant="ghost"
            accessibilityLabel={bi("Refresh right sidebar", "刷新右侧栏")}
            tooltip={bi("Refresh", "刷新")}
            testID="inspector-refresh-btn"
            onPress={() => void inspectorStore.refreshActiveTab()}
          />
          <IconButton
            icon="x"
            size="xs"
            variant="ghost"
            accessibilityLabel={bi("Close right sidebar", "关闭右侧栏")}
            tooltip={bi("Close panel", "关闭面板")}
            tooltipShortcut={isMac ? "⇧⌘I" : "Ctrl+Shift+I"}
            testID="inspector-close-btn"
            onPress={() => inspectorStore.closePanel()}
          />
        </View>
      </View>

      {/* Active Tab Content */}
      <If when={inspectorStore.activeTab() === "files"}>
        <FilesTabPane />
      </If>
      <If when={inspectorStore.activeTab() === "changes"}>
        <ChangesTabPane />
      </If>
      <If when={inspectorStore.activeTab() === "artifacts" && artifactCount() > 0}>
        <ArtifactsTabContent />
      </If>
    </View>
  );
}
