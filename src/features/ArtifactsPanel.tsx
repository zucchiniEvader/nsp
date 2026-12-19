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
import { revealPath } from "nsh/desktop";
import { bi } from "../i18n";
import { formatRelativeTime } from "../pi/types";
import {
  artifactsStore,
  artifactSupportsCodeView,
  formatArtifactSize,
} from "../store/artifacts";
import { inspectorStore } from "../store/inspector";
import {
  Badge,
  Button,
  CAPTION_STYLE,
  Icon,
  IconButton,
  MarkdownView,
  RowButton,
  SegmentedGroup,
  SegmentedItem,
  Select,
  type SelectItem,
} from "../ui";

function usesWebViewPreview(kind: string): boolean {
  return kind === "html" || kind === "pdf" || kind === "svg" || kind === "image";
}

function appendReloadParam(url: string, key: number): string {
  if (key <= 0) return url;
  return `${url}${url.includes("?") ? "&" : "?"}_r=${key}`;
}

/**
 * Session-scoped flat Artifacts list & rich preview embedded inside the unified RightSidebar.
 * Strictly displays artifacts produced by the active Pi session (no type filters or color badges).
 */
export function ArtifactsTabContent() {
  const isMac = platform.os === "macos";
  const webViewAvailable = signal<boolean | null>(null);
  const webViewError = signal<string | null>(null);
  const copied = signal(false);
  let webViewRef: WebViewRef | undefined;

  queueMicrotask(() => {
    void WebView.available()
      .then((ok) => webViewAvailable.set(ok))
      .catch(() => webViewAvailable.set(false));
  });

  const detail = () => artifactsStore.activeDetail();
  const isPreviewMode = () => artifactsStore.selectedId() !== null;

  const versionItems = computed<SelectItem[]>(() => {
    const d = detail();
    if (!d) return [];
    return [...d.summary.versions].reverse().map((v) => ({
      value: String(v.version),
      title: `v${v.version}`,
      group: bi("Revisions", "版本历史"),
    }));
  });

  const copySource = () => {
    const txt = detail()?.textContent;
    if (!txt) return;
    void Clipboard.writeText(txt);
    copied.set(true);
    setTimeout(() => copied.set(false), 1600);
  };

  const printHtmlArtifact = () => {
    if (!webViewRef) return;
    void webViewRef.evaluate("window.print()").catch(() => {});
  };

  return (
    <View testID="artifacts-panel" class="min-h-0 flex-1 flex-col bg-background">
      {/* ── VIEW 1: SESSION ARTIFACTS FLAT LIST ── */}
      <If when={!isPreviewMode()}>
        <Scroll
          testID="artifacts-list"
          fadingEdgeLength={{ start: 6, end: 6 }}
          class="min-h-0 flex-1"
        >
          <View class="gap-1.5 p-2.5">
            <Each of={artifactsStore.artifacts()} key={(item) => item.id}>
              {(item) => {
                const latest = () =>
                  item().versions[item().versions.length - 1] ?? null;
                const metaLine = () => {
                  const parts: string[] = [];
                  const l = latest();
                  if (l) parts.push(l.filename);
                  parts.push(`v${item().latestVersion}`);
                  if (l) parts.push(formatArtifactSize(l.sizeBytes));
                  parts.push(formatRelativeTime(item().updatedMs));
                  return parts.join(" · ");
                };
                return (
                  <RowButton
                    variant="ghost"
                    accessibilityLabel={`Preview artifact ${item().title}`}
                    testID={`artifact-row-${item().id}`}
                    class="w-full rounded-lg border border-border bg-card px-3 py-2.5"
                    onPress={() => {
                      webViewError.set(null);
                      void inspectorStore.openArtifact(item().id);
                    }}
                  >
                    <View class="w-full gap-1">
                      <View class="flex-row items-center justify-between gap-2">
                        <View class="min-w-0 flex-1 flex-row items-center gap-2">
                          <Icon name="file-text" size={13} tone="muted-foreground" />
                          <Text class="min-w-0 flex-1 truncate text-xs font-semibold text-foreground">
                            {item().title}
                          </Text>
                        </View>
                        <Icon name="chevron-right" size={12} tone="subtle-foreground" />
                      </View>
                      <If when={item().description ?? null}>
                        {(desc) => (
                          <Text class="line-clamp-1 pl-5 text-xs text-muted-foreground">
                            {desc()}
                          </Text>
                        )}
                      </If>
                      <Text
                        class="truncate pl-5 tabular-nums text-subtle-foreground"
                        style={CAPTION_STYLE}
                      >
                        {metaLine()}
                      </Text>
                    </View>
                  </RowButton>
                );
              }}
            </Each>
          </View>
        </Scroll>
      </If>

      {/* ── VIEW 2: SINGLE ARTIFACT PREVIEW ── */}
      <If when={isPreviewMode()}>
        <View class="min-h-0 flex-1 flex-col">
          {/* Artifact Title & Version Row */}
          <View class="flex-row items-center justify-between gap-2 border-b border-border bg-surface-subtle px-2 py-1.5">
            <View class="min-w-0 flex-1 flex-row items-center gap-1">
              <IconButton
                icon="arrow-left"
                size="xs"
                variant="ghost"
                accessibilityLabel={bi("Back to artifacts list", "返回成果列表")}
                tooltip={bi("Artifacts list", "成果列表")}
                testID="artifacts-back-btn"
                onPress={() => {
                  webViewError.set(null);
                  artifactsStore.backToList();
                }}
              />
              <If when={detail()}>
                {(d) => (
                  <Text
                    testID="artifacts-preview-title"
                    class="min-w-0 flex-1 truncate text-xs font-semibold text-foreground"
                  >
                    {d().summary.title}
                  </Text>
                )}
              </If>
            </View>

            <If when={detail()}>
              {(d) => (
                <View class="shrink-0 flex-row items-center gap-1 pr-1">
                  <If
                    when={d().summary.versions.length > 1}
                    else={
                      <Badge
                        label={`v${d().activeVersion}`}
                        tone="neutral"
                        mono
                        testID="artifacts-version-badge"
                      />
                    }
                  >
                    <Select
                      items={versionItems()}
                      value={String(d().activeVersion)}
                      onChange={(val) => {
                        const num = val ? Number.parseInt(val, 10) : NaN;
                        if (Number.isFinite(num) && num > 0) {
                          webViewError.set(null);
                          void artifactsStore.selectVersion(num);
                        }
                      }}
                      accessibilityLabel="Select artifact version"
                      size="sm"
                      minPopupWidth={128}
                      testID="artifacts-version-select"
                      class="w-16"
                    />
                  </If>
                </View>
              )}
            </If>
          </View>

          {/* Secondary Action Strip (Preview/Code toggle + Print/Copy/Reload/External/Reveal/Delete) */}
          <If when={detail()}>
            {(d) => {
              const kind = () => d().summary.kind;
              const canToggleMode = () =>
                kind() === "html" || kind() === "svg" || kind() === "markdown";
              return (
                <View class="flex-row items-center justify-between gap-2 border-b border-border bg-background px-3 py-1.5">
                  <If
                    when={canToggleMode()}
                    else={
                      <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
                        <Text class="truncate font-mono text-xs text-muted-foreground">
                          {`${d().filename} · ${formatArtifactSize(d().sizeBytes)}`}
                        </Text>
                      </View>
                    }
                  >
                    <SegmentedGroup>
                      <SegmentedItem
                        label={bi("Preview", "预览")}
                        selected={artifactsStore.viewMode() === "preview"}
                        class="flex-none px-2.5"
                        testID="artifacts-mode-preview"
                        onSelect={() => artifactsStore.viewMode.set("preview")}
                      />
                      <SegmentedItem
                        label={bi("Code", "源码")}
                        selected={artifactsStore.viewMode() === "code"}
                        class="flex-none px-2.5"
                        testID="artifacts-mode-code"
                        onSelect={() => artifactsStore.viewMode.set("code")}
                      />
                    </SegmentedGroup>
                  </If>

                  <View class="shrink-0 flex-row items-center gap-0.5">
                    <If
                      when={
                        kind() === "html" &&
                        artifactsStore.viewMode() === "preview" &&
                        webViewAvailable() === true
                      }
                    >
                      <IconButton
                        icon="printer"
                        size="xs"
                        variant="ghost"
                        accessibilityLabel={bi("Print or save as PDF", "打印或另存为 PDF")}
                        tooltip={bi("Print / Save as PDF", "打印 / 导出 PDF")}
                        testID="artifacts-print-btn"
                        onPress={printHtmlArtifact}
                      />
                    </If>

                    <If when={artifactSupportsCodeView(kind()) && Boolean(d().textContent)}>
                      <IconButton
                        icon={copied() ? "check" : "copy"}
                        size="xs"
                        variant="ghost"
                        accessibilityLabel={bi("Copy artifact source", "复制源码")}
                        tooltip={copied() ? bi("Copied", "已复制") : bi("Copy source", "复制源码")}
                        testID="artifacts-copy-btn"
                        onPress={copySource}
                      />
                    </If>

                    <If when={usesWebViewPreview(kind()) && artifactsStore.viewMode() === "preview"}>
                      <IconButton
                        icon="refresh-cw"
                        size="xs"
                        variant="ghost"
                        accessibilityLabel={bi("Reload preview", "重新加载预览")}
                        tooltip={bi("Reload preview", "重新加载预览")}
                        testID="artifacts-reload-btn"
                        onPress={() => {
                          webViewError.set(null);
                          artifactsStore.reloadPreview();
                        }}
                      />
                    </If>

                    <IconButton
                      icon="external-link"
                      size="xs"
                      variant="ghost"
                      accessibilityLabel={bi("Open in browser", "在浏览器中打开")}
                      tooltip={bi("Open in browser", "在浏览器中打开")}
                      testID="artifacts-open-external-btn"
                      onPress={() => void openUrl(d().rawUrl)}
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
                      testID="artifacts-reveal-btn"
                      onPress={() => void revealPath(d().filePath)}
                    />

                    <IconButton
                      icon="trash"
                      size="xs"
                      variant="ghost"
                      accessibilityLabel={bi("Delete artifact", "删除成果")}
                      tooltip={bi("Delete artifact", "删除成果")}
                      testID="artifacts-delete-btn"
                      onPress={() => void inspectorStore.deleteArtifact(d().summary.id)}
                    />
                  </View>
                </View>
              );
            }}
          </If>

          {/* Error state */}
          <If when={artifactsStore.detailError()}>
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

          {/* Active Artifact Content Canvas */}
          <If when={detail()}>
            {(d) => {
              const kind = () => d().summary.kind;
              const showingCode = () =>
                artifactsStore.viewMode() === "code" || kind() === "code";
              const showingMarkdown = () =>
                kind() === "markdown" && artifactsStore.viewMode() === "preview";
              const showingWebView = () =>
                usesWebViewPreview(kind()) && artifactsStore.viewMode() === "preview";
              const liveUrl = () =>
                appendReloadParam(d().previewUrl, artifactsStore.webViewReloadKey());

              return (
                <View class="min-h-0 flex-1">
                  {/* Live WebView (HTML, native PDF reader, SVG, Image) */}
                  <If when={showingWebView()}>
                    <If
                      when={webViewAvailable() !== false}
                      else={
                        <View
                          testID="artifacts-webview-fallback"
                          class="flex-1 items-center justify-center gap-3 p-6"
                        >
                          <Icon name="file-text" size={18} tone="muted-foreground" />
                          <Text class="text-center text-sm font-semibold text-foreground">
                            {d().summary.title}
                          </Text>
                          <Text class="text-center font-mono text-xs text-muted-foreground">
                            {`${d().filename} · ${formatArtifactSize(d().sizeBytes)}`}
                          </Text>
                          <Text class="max-w-sm text-center font-mono text-xs text-subtle-foreground">
                            {d().previewUrl}
                          </Text>
                          <View class="flex-row items-center gap-2 pt-1">
                            <If when={artifactSupportsCodeView(kind())}>
                              <Button
                                label={bi("View code", "查看源码")}
                                icon="code"
                                size="xs"
                                variant="secondary"
                                onPress={() => artifactsStore.viewMode.set("code")}
                              />
                            </If>
                            <Button
                              label={bi("Open externally", "在外部打开")}
                              icon="external-link"
                              size="xs"
                              variant="primary"
                              onPress={() => void openUrl(d().rawUrl)}
                            />
                          </View>
                        </View>
                      }
                    >
                      <WebView
                        ref={(node) => {
                          webViewRef = node;
                        }}
                        src={liveUrl()}
                        incognito
                        zoomable
                        testID="artifacts-webview"
                        onLoad={() => webViewError.set(null)}
                        onError={(e) => {
                          webViewError.set(e.message || "Preview failed to load.");
                        }}
                        class="flex-1 bg-background"
                      />
                    </If>
                  </If>

                  {/* Native Markdown Preview */}
                  <If when={showingMarkdown()}>
                    <Scroll fadingEdgeLength={{ start: 6, end: 6 }} class="min-h-0 flex-1 bg-background">
                      <View testID="artifacts-markdown-preview" selectable class="p-5">
                        <MarkdownView markdown={d().textContent ?? ""} />
                      </View>
                    </Scroll>
                  </If>

                  {/* Code / Source View */}
                  <If when={showingCode()}>
                    <Scroll fadingEdgeLength={{ start: 6, end: 6 }} class="min-h-0 flex-1 bg-code-bg">
                      <View testID="artifacts-code-preview" selectable class="p-4">
                        <If
                          when={d().textContent !== null ? d().textContent : null}
                          else={
                            <Text class="text-xs text-muted-foreground">
                              {d().textTruncated
                                ? bi(
                                    "Source file exceeds the 512 KB inline display limit. Open it externally or reveal in Finder.",
                                    "源文件超过 512 KB 内联显示上限，请使用外部应用打开或在访达中查看。",
                                  )
                                : bi(
                                    "Binary artifact cannot be displayed as source text.",
                                    "二进制成果无法以源代码形式显示。",
                                  )}
                            </Text>
                          }
                        >
                          {(code) => (
                            <Text class="font-mono text-xs leading-5 text-foreground">
                              {code()}
                            </Text>
                          )}
                        </If>
                      </View>
                    </Scroll>
                  </If>
                </View>
              );
            }}
          </If>
        </View>
      </If>
    </View>
  );
}
