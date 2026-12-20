import { computed, effect, platform, Scroll, signal, Text, View } from "nsh";
import { revealPath } from "nsh/desktop";
import { Sessions, type McpServerRecord } from "nsp-native";
import { bi, i18n } from "../i18n";
import { alertsStore } from "../store/alerts";
import { mcpStore } from "../store/mcp";
import { runtimeStore } from "../store/runtime";
import { sessionStore } from "../store/session";
import { syncStore } from "../store/sync";
import {
  Badge,
  Button,
  CAPTION_STYLE,
  Dialog,
  Field,
  Icon,
  IconButton,
  LiveDot,
  SegmentedGroup,
  SegmentedItem,
  Select,
  type DotTone,
  type SelectItem,
} from "../ui";
import { AlertsSettingsPanel } from "./AlertsSettingsPanel";
import { ProvidersSettingsPanel } from "./ProvidersSettingsPanel";
import { SyncSettingsPanel } from "./SyncSettingsPanel";

export type SettingsTab = "general" | "providers" | "mcp" | "alerts" | "sync" | "shortcuts";

function thinkingLevelOptions(): SelectItem[] {
  const group = bi("Default thinking", "默认思考强度");
  return [
    { value: "off", title: bi("Off", "关闭"), group },
    { value: "minimal", title: bi("Minimal", "极低"), group },
    { value: "low", title: bi("Low", "低"), group },
    { value: "medium", title: bi("Medium", "中"), group },
    { value: "high", title: bi("High", "高"), group },
    { value: "xhigh", title: bi("Extra High", "极高"), group },
    { value: "max", title: bi("Max", "最大"), group },
  ];
}

function exposureOptions(): SelectItem[] {
  const group = bi("Tool exposure", "工具暴露方式");
  return [
    { value: "codemode", title: bi("Codemode", "Codemode（脚本）"), group },
    { value: "deferred", title: bi("Deferred", "延迟加载"), group },
    { value: "direct", title: bi("Direct", "直接暴露"), group },
    { value: "hidden", title: bi("Hidden", "隐藏"), group },
  ];
}

function shortenPath(path: string): string {
  return path.replace(/^\/Users\/[^/]+/, "~").replace(/^\/home\/[^/]+/, "~");
}

function splitShellArgs(input: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === "\\" && quote === '"' && i + 1 < input.length) {
        cur += input[++i];
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur.length > 0) {
        out.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

function formatArgs(args: string[]): string {
  return args
    .map((a) => (/[\s"']/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a))
    .join(" ");
}

function McpSettingsPanel() {
  const isMac = platform.os === "macos";
  const panelMode = signal<"list" | "form" | "json">("list");
  const editingExisting = signal(false);

  // Add/Edit form fields
  const formScope = signal<"global" | "project">("global");
  const formName = signal("");
  const formTransport = signal<"stdio" | "http">("stdio");
  const formCommand = signal("");
  const formArgs = signal("");
  const formCwd = signal("");
  const formUrl = signal("");
  const formEnvJson = signal("");
  const formHeadersJson = signal("");
  const formExposure = signal("codemode");
  const formDescription = signal("");
  const formEnabled = signal(true);

  // Import JSON fields
  const jsonScope = signal<"global" | "project">("global");
  const jsonText = signal("");

  const hasWorkspace = () => sessionStore.workspace() !== null;
  const globalPath = () => mcpStore.configPath(false);
  const projectPath = () => mcpStore.configPath(true);

  const openAddForm = () => {
    editingExisting.set(false);
    formScope.set("global");
    formName.set("");
    formTransport.set("stdio");
    formCommand.set("");
    formArgs.set("");
    formCwd.set("");
    formUrl.set("");
    formEnvJson.set("");
    formHeadersJson.set("");
    formExposure.set("codemode");
    formDescription.set("");
    formEnabled.set(true);
    mcpStore.feedback.set(null);
    panelMode.set("form");
  };

  const openEditForm = (srv: McpServerRecord) => {
    editingExisting.set(true);
    formScope.set(srv.scope === "project" ? "project" : "global");
    formName.set(srv.name);
    formTransport.set(srv.transport === "http" ? "http" : "stdio");
    formCommand.set(srv.command ?? "");
    formArgs.set(formatArgs(srv.args));
    formCwd.set(srv.cwd ?? "");
    formUrl.set(srv.url ?? "");
    formEnvJson.set(srv.envJson ?? "");
    formHeadersJson.set(srv.headersJson ?? "");
    formExposure.set(srv.exposure || "codemode");
    formDescription.set(srv.description ?? "");
    formEnabled.set(srv.enabled);
    mcpStore.feedback.set(null);
    panelMode.set("form");
  };

  const openImportJson = () => {
    jsonScope.set("global");
    jsonText.set("");
    mcpStore.feedback.set(null);
    panelMode.set("json");
  };

  const submitForm = async () => {
    const ok = await mcpStore.saveServer({
      name: formName().trim(),
      local: formScope() === "project",
      transport: formTransport(),
      command: formTransport() === "stdio" ? formCommand().trim() || null : null,
      args: formTransport() === "stdio" ? splitShellArgs(formArgs()) : [],
      cwd: formTransport() === "stdio" ? formCwd().trim() || null : null,
      url: formTransport() === "http" ? formUrl().trim() || null : null,
      envJson: formTransport() === "stdio" ? formEnvJson().trim() || null : null,
      headersJson: formTransport() === "http" ? formHeadersJson().trim() || null : null,
      enabled: formEnabled(),
      exposure: formExposure(),
      description: formDescription().trim() || null,
    });
    if (ok) {
      panelMode.set("list");
    }
  };

  const submitImportJson = async () => {
    const ok = await mcpStore.importJson(jsonText(), jsonScope() === "project");
    if (ok) {
      panelMode.set("list");
    }
  };

  const probeTone = (srv: McpServerRecord): DotTone => {
    if (!srv.enabled) return "muted";
    const probe = mcpStore.probes()[srv.name];
    if (!probe) return "muted";
    if (probe.state === "connected") return "success";
    if (probe.state === "needs-auth") return "warning";
    if (probe.state === "disabled") return "muted";
    return "danger";
  };

  const serverSubtitle = (srv: McpServerRecord): string => {
    if (srv.transport === "http") {
      return srv.url ?? "Streamable HTTP";
    }
    const parts = [srv.command ?? "", ...srv.args].filter(Boolean);
    return parts.join(" ");
  };

  const probeLabel = (srv: McpServerRecord): string | null => {
    if (!srv.enabled) return bi("Disabled", "已禁用");
    const probe = mcpStore.probes()[srv.name];
    if (!probe) return null;
    if (probe.state === "connected") {
      return bi(
        `${probe.toolCount} ${probe.toolCount === 1 ? "tool" : "tools"}`,
        `${probe.toolCount} 个工具`,
      );
    }
    if (probe.state === "needs-auth") return bi("Needs OAuth sign-in", "需要 OAuth 登录");
    if (probe.error) return probe.error;
    return probe.state;
  };

  return (
    <View class="gap-3">
      {/* Toolbar: config file path + probe / import / add controls */}
      <View class="flex-row items-center justify-between gap-2">
        <View class="min-w-0 flex-1 flex-row items-center gap-1 overflow-hidden">
          <Text class="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">
            {shortenPath(globalPath())}
          </Text>
          <IconButton
            icon="external-link"
            size="xs"
            variant="ghost"
            accessibilityLabel={bi("Reveal global mcp.json", "显示全局 mcp.json")}
            tooltip={
              isMac
                ? bi("Reveal mcp.json in Finder", "在访达中显示 mcp.json")
                : bi("Open mcp.json folder", "打开 mcp.json 目录")
            }
            onPress={() => void revealPath(globalPath())}
          />
        </View>

        <View class="shrink-0 flex-row items-center gap-1.5">
          <If when={panelMode() === "list"}>
            <Button
              label={mcpStore.probing() ? bi("Checking…", "检测中…") : bi("Check status", "检测状态")}
              icon="refresh-cw"
              size="xs"
              variant="secondary"
              disabled={mcpStore.probing() || mcpStore.servers().length === 0}
              testID="mcp-check-status-btn"
              onPress={() => void mcpStore.probeStatus()}
            />
            <Button
              label={bi("Import JSON", "导入 JSON")}
              icon="code"
              size="xs"
              variant="secondary"
              testID="mcp-import-json-btn"
              onPress={openImportJson}
            />
            <Button
              label={bi("Add server", "添加服务")}
              icon="plus"
              size="xs"
              variant="primary"
              testID="mcp-add-server-btn"
              onPress={openAddForm}
            />
          </If>
          <If when={panelMode() !== "list"}>
            <Button
              label={bi("Back to list", "返回列表")}
              icon="arrow-left"
              size="xs"
              variant="secondary"
              onPress={() => panelMode.set("list")}
            />
          </If>
        </View>
      </View>

      {/* Feedback Banner */}
      <If when={mcpStore.feedback()}>
        {(fb) => (
          <View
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
              <If when={fb().suggestReload}>
                <Button
                  label={bi("Reload Pi", "重载 Pi")}
                  icon="refresh-cw"
                  size="xs"
                  variant="primary"
                  testID="mcp-reload-pi-btn"
                  onPress={() => void mcpStore.reloadPi()}
                />
              </If>
              <IconButton
                icon="x"
                size="xs"
                variant="ghost"
                accessibilityLabel={bi("Dismiss MCP notice", "关闭 MCP 提示")}
                onPress={() => mcpStore.feedback.set(null)}
              />
            </View>
          </View>
        )}
      </If>

      {/* Optional note from `pi mcp list --json` (e.g. untrusted project) */}
      <If when={mcpStore.probeNote()}>
        {(note) => (
          <View class="rounded-md border border-warning bg-warning-soft px-3 py-2">
            <Text class="text-xs text-warning">{note()}</Text>
          </View>
        )}
      </If>

      {/* Mode 1: Server List */}
      <If when={panelMode() === "list"}>
        <If
          when={mcpStore.servers().length > 0}
          else={
            <View class="items-center gap-3 rounded-lg border border-border bg-surface-subtle px-5 py-8">
              <Icon name="plug" size={18} tone="muted-foreground" />
              <View class="items-center gap-1">
                <Text class="text-sm font-semibold text-foreground">
                  {bi("No MCP servers configured", "尚未配置 MCP 服务")}
                </Text>
                <Text class="max-w-md text-center text-xs text-muted-foreground">
                  {bi(
                    "Pi reads official MCP servers directly from ~/.pi/agent/mcp.json and .pi/mcp.json with zero plugins required. Newly added servers hot-connect automatically in active sessions and the Always-On Bot.",
                    "Pi 直接读取 ~/.pi/agent/mcp.json 和 .pi/mcp.json 中的官方 MCP 配置，无需额外插件。新增的服务会在当前会话和常驻 Bot 中自动热连接。",
                  )}
                </Text>
              </View>
              <View class="flex-row items-center gap-2 pt-1">
                <Button
                  label={bi("Add server", "添加服务")}
                  icon="plus"
                  size="xs"
                  variant="primary"
                  testID="mcp-empty-add-btn"
                  onPress={openAddForm}
                />
                <Button
                  label={bi("Import mcp.json", "导入 mcp.json")}
                  icon="code"
                  size="xs"
                  variant="secondary"
                  testID="mcp-empty-import-btn"
                  onPress={openImportJson}
                />
              </View>
            </View>
          }
        >
          <View class="overflow-hidden rounded-lg border border-border bg-surface-elevated px-3.5">
            <Each of={mcpStore.servers()} key={(s) => `${s.scope}:${s.name}`}>
              {(srv) => {
                const isBusy = () => mcpStore.busyKey() !== null;
                const statusText = () => probeLabel(srv());
                return (
                  <View
                    testID={`mcp-server-${srv().name}`}
                    class="gap-2 border-b border-border py-2.5 last:border-b-0"
                  >
                    <View class="flex-row items-start justify-between gap-3">
                      <View class="min-w-0 flex-1 gap-0.5">
                        <View class="flex-row flex-wrap items-center gap-1.5">
                          <LiveDot tone={probeTone(srv())} size={6} />
                          <Text class="text-xs font-semibold text-popover-foreground">
                            {srv().name}
                          </Text>
                          <Badge
                            label={srv().scope === "project" ? bi("Project", "项目") : bi("Global", "全局")}
                            tone={srv().scope === "project" ? "info" : "neutral"}
                          />
                          <Badge
                            label={srv().transport === "http" ? "HTTP" : "Stdio"}
                            tone="neutral"
                          />
                          <If when={srv().isOverride}>
                            <Badge label={bi("Override", "覆盖")} tone="warning" />
                          </If>
                        </View>

                        <Text class="truncate font-mono text-xs text-muted-foreground">
                          {serverSubtitle(srv())}
                        </Text>

                        <If when={srv().description}>
                          {(desc) => (
                            <Text class="line-clamp-1 text-xs text-subtle-foreground">
                              {desc()}
                            </Text>
                          )}
                        </If>

                        <If when={statusText()}>
                          {(st) => (
                            <Text
                              class={`truncate text-xs ${
                                probeTone(srv()) === "danger"
                                  ? "text-destructive"
                                  : probeTone(srv()) === "warning"
                                    ? "text-warning"
                                    : probeTone(srv()) === "success"
                                      ? "text-success"
                                      : "text-subtle-foreground"
                              }`}
                            >
                              {st()}
                            </Text>
                          )}
                        </If>
                      </View>

                      <View class="shrink-0 flex-row items-center gap-1">
                        <Select
                          items={exposureOptions()}
                          value={srv().exposure}
                          onChange={(val) => {
                            if (val) void mcpStore.changeExposure(srv(), val);
                          }}
                          accessibilityLabel={bi(`Tool exposure for ${srv().name}`, `${srv().name} 的工具暴露方式`)}
                          size="sm"
                          minPopupWidth={210}
                          disabled={isBusy()}
                          testID={`mcp-exposure-${srv().name}`}
                          class="w-28"
                        />

                        <Button
                          label={srv().enabled ? bi("Enabled", "已启用") : bi("Disabled", "已禁用")}
                          size="sm"
                          variant={srv().enabled ? "secondary" : "outline"}
                          disabled={isBusy()}
                          testID={`mcp-toggle-${srv().name}`}
                          onPress={() => void mcpStore.toggleEnabled(srv())}
                        />

                        <If when={srv().usesOauth}>
                          <Button
                            label={bi("Sign in", "登录")}
                            size="sm"
                            variant="outline"
                            disabled={isBusy()}
                            testID={`mcp-login-${srv().name}`}
                            onPress={() => void mcpStore.login(srv())}
                          />
                        </If>

                        <IconButton
                          icon="pencil"
                          size="sm"
                          variant="ghost"
                          accessibilityLabel={bi(`Edit ${srv().name}`, `编辑 ${srv().name}`)}
                          tooltip={bi("Edit server", "编辑服务")}
                          disabled={isBusy()}
                          testID={`mcp-edit-${srv().name}`}
                          onPress={() => openEditForm(srv())}
                        />

                        <IconButton
                          icon="trash"
                          size="sm"
                          variant="ghost"
                          accessibilityLabel={bi(`Remove ${srv().name}`, `移除 ${srv().name}`)}
                          tooltip={bi("Remove server", "移除服务")}
                          disabled={isBusy()}
                          testID={`mcp-remove-${srv().name}`}
                          onPress={() => void mcpStore.removeServer(srv())}
                        />
                      </View>
                    </View>
                  </View>
                );
              }}
            </Each>
          </View>
        </If>
      </If>

      {/* Mode 2: Add / Edit Server Form */}
      <If when={panelMode() === "form"}>
        <View class="gap-3 rounded-lg border border-border bg-surface-subtle p-3.5">
          <View class="flex-row items-center justify-between gap-3">
            <View class="flex-1 gap-1">
              <Text class="text-muted-foreground" style={CAPTION_STYLE}>
                {bi("Scope", "作用域")}
              </Text>
              <SegmentedGroup class="w-full">
                <SegmentedItem
                  label={bi("Global", "全局")}
                  selected={formScope() === "global"}
                  onSelect={() => formScope.set("global")}
                />
                <SegmentedItem
                  label={bi("Project", "项目")}
                  selected={formScope() === "project"}
                  disabled={!hasWorkspace()}
                  onSelect={() => formScope.set("project")}
                />
              </SegmentedGroup>
            </View>

            <View class="flex-1 gap-1">
              <Text class="text-muted-foreground" style={CAPTION_STYLE}>
                {bi("Transport", "传输方式")}
              </Text>
              <SegmentedGroup class="w-full">
                <SegmentedItem
                  label="Stdio"
                  selected={formTransport() === "stdio"}
                  onSelect={() => formTransport.set("stdio")}
                />
                <SegmentedItem
                  label="Streamable HTTP"
                  selected={formTransport() === "http"}
                  onSelect={() => formTransport.set("http")}
                />
              </SegmentedGroup>
            </View>
          </View>

          <Field
            label={bi("Server name", "服务名称")}
            value={formName()}
            onChange={(v) => formName.set(v)}
            placeholder="filesystem"
            mono
            help={bi(
              "Letters, digits, '_' and '-' only. Tools register as mcp__<name>__<tool>.",
              "仅限字母、数字、'_' 和 '-'，工具将注册为 mcp__<name>__<tool>。",
            )}
            testID="mcp-form-name"
          />

          <If
            when={formTransport() === "stdio"}
            else={
              <View class="gap-3">
                <Field
                  label={bi("Endpoint URL", "服务端点 URL")}
                  value={formUrl()}
                  onChange={(v) => formUrl.set(v)}
                  placeholder="https://example.com/mcp"
                  mono
                  help={bi(
                    "Streamable HTTP endpoint. Omit Authorization header to use Pi's built-in OAuth.",
                    "Streamable HTTP 端点。留空 Authorization 请求头即可使用 Pi 内置 OAuth。",
                  )}
                  testID="mcp-form-url"
                />
                <Field
                  label={bi("Headers JSON (optional)", "请求头 JSON（可选）")}
                  value={formHeadersJson()}
                  onChange={(v) => formHeadersJson.set(v)}
                  placeholder='{"Authorization": "Bearer ${API_TOKEN}"}'
                  mono
                  testID="mcp-form-headers"
                />
              </View>
            }
          >
            <View class="gap-3">
              <Field
                label={bi("Command", "启动命令")}
                value={formCommand()}
                onChange={(v) => formCommand.set(v)}
                placeholder="npx"
                mono
                testID="mcp-form-command"
              />
              <Field
                label={bi("Arguments (space-separated)", "参数（空格分隔）")}
                value={formArgs()}
                onChange={(v) => formArgs.set(v)}
                placeholder="-y @modelcontextprotocol/server-filesystem ."
                mono
                testID="mcp-form-args"
              />
              <Field
                label={bi("Environment JSON (optional)", "环境变量 JSON（可选）")}
                value={formEnvJson()}
                onChange={(v) => formEnvJson.set(v)}
                placeholder='{"GITHUB_TOKEN": "${GITHUB_TOKEN}"}'
                mono
                testID="mcp-form-env"
              />
            </View>
          </If>

          <View class="flex-row items-end gap-3">
            <View class="w-40 gap-1.5">
              <Text class="text-xs font-semibold text-foreground">
                {bi("Tool exposure", "工具暴露方式")}
              </Text>
              <Select
                items={exposureOptions()}
                value={formExposure()}
                onChange={(val) => {
                  if (val) formExposure.set(val);
                }}
                accessibilityLabel={bi("Default tool exposure", "默认工具暴露方式")}
                size="md"
                minPopupWidth={240}
                testID="mcp-form-exposure"
              />
            </View>

            <View class="flex-1">
              <Field
                label={bi("Description (optional)", "简介（可选）")}
                value={formDescription()}
                onChange={(v) => formDescription.set(v)}
                placeholder={bi("One-line summary for Pi's system prompt", "供 Pi 系统提示使用的一句话说明")}
                testID="mcp-form-description"
              />
            </View>
          </View>

          <View class="flex-row items-center justify-between pt-1">
            <Text class="truncate text-xs text-subtle-foreground">
              {shortenPath(formScope() === "project" ? projectPath() : globalPath())}
            </Text>
            <View class="flex-row items-center gap-2">
              <Button
                label={bi("Cancel", "取消")}
                size="xs"
                variant="secondary"
                onPress={() => panelMode.set("list")}
              />
              <Button
                label={editingExisting() ? bi("Save changes", "保存更改") : bi("Add server", "添加服务")}
                size="xs"
                variant="primary"
                disabled={mcpStore.busyKey() !== null}
                testID="mcp-form-save"
                onPress={() => void submitForm()}
              />
            </View>
          </View>
        </View>
      </If>

      {/* Mode 3: Paste / Import JSON */}
      <If when={panelMode() === "json"}>
        <View class="gap-3 rounded-lg border border-border bg-surface-subtle p-3.5">
          <View class="gap-1">
            <Text class="text-muted-foreground" style={CAPTION_STYLE}>
              {bi("Target file", "目标文件")}
            </Text>
            <SegmentedGroup class="w-60">
              <SegmentedItem
                label={bi("Global", "全局")}
                selected={jsonScope() === "global"}
                onSelect={() => jsonScope.set("global")}
              />
              <SegmentedItem
                label={bi("Project", "项目")}
                selected={jsonScope() === "project"}
                disabled={!hasWorkspace()}
                onSelect={() => jsonScope.set("project")}
              />
            </SegmentedGroup>
          </View>

          <Field
            label={bi("Paste mcpServers JSON", "粘贴 mcpServers JSON")}
            value={jsonText()}
            onChange={(v) => jsonText.set(v)}
            multiline
            mono
            placeholder={'{\n  "mcpServers": {\n    "docs": { "url": "https://example.com/mcp" }\n  }\n}'}
            help={bi(
              "Compatible with Pi, Claude Desktop, Claude Code, Cursor, and VS Code server JSON.",
              "兼容 Pi、Claude Desktop、Claude Code、Cursor 和 VS Code 的 MCP JSON 格式。",
            )}
            testID="mcp-import-textarea"
          />

          <View class="flex-row items-center justify-between">
            <Text class="truncate text-xs text-subtle-foreground">
              {shortenPath(jsonScope() === "project" ? projectPath() : globalPath())}
            </Text>
            <View class="flex-row items-center gap-2">
              <Button
                label={bi("Cancel", "取消")}
                size="xs"
                variant="secondary"
                onPress={() => panelMode.set("list")}
              />
              <Button
                label={bi("Import", "导入")}
                size="xs"
                variant="primary"
                disabled={mcpStore.busyKey() !== null || jsonText().trim().length === 0}
                testID="mcp-import-submit"
                onPress={() => void submitImportJson()}
              />
            </View>
          </View>
        </View>
      </If>
    </View>
  );
}

export function SettingsDialog(props: {
  open: boolean;
  tab: SettingsTab;
  onTabChange: (tab: SettingsTab) => void;
  onOpenChange: (open: boolean) => void;
  onOpenPiSetup?: () => void;
}) {
  const isMac = platform.os === "macos";
  const mod = isMac ? "⌘" : "Ctrl+";

  // Local editable drafts for Pi binary override & ~/.pi/agent/settings.json preferences.
  const editingBinary = signal(false);
  const binaryDraft = signal("");
  const defaultModelDraft = signal("");
  const thinkingDraft = signal("medium");
  const compactionDraft = signal(true);
  const proxyDraft = signal("");
  const hideThinkingDraft = signal(false);
  const prefsDirty = signal(false);

  const syncPrefsFromStore = () => {
    const core = runtimeStore.coreSettings();
    if (!core) return;
    defaultModelDraft.set(
      core.defaultProvider && core.defaultModel
        ? `${core.defaultProvider}/${core.defaultModel}`
        : "__auto__",
    );
    thinkingDraft.set(core.defaultThinkingLevel || "medium");
    compactionDraft.set(core.compactionEnabled);
    proxyDraft.set(core.httpProxy ?? "");
    hideThinkingDraft.set(core.hideThinkingBlock);
    prefsDirty.set(false);
  };

  // Refresh MCP, Runtime, Providers, and Core Settings whenever Settings opens.
  effect(() => {
    const open = props.open;
    const _ws = sessionStore.workspace()?.path;
    if (open) {
      queueMicrotask(() => {
        void mcpStore.refresh();
        void syncStore.refreshNetwork();
        void alertsStore.refreshCapabilities();
        void (async () => {
          await runtimeStore.refreshAllForSettings();
          syncPrefsFromStore();
          if (runtimeStore.status()?.installed) {
            void runtimeStore.checkForUpdates(false);
          }
        })();
      });
    }
  });

  const runtimeStatus = () => runtimeStore.status();
  const versionCheck = () => runtimeStore.versionCheck();
  const isPiInstalled = () => Boolean(runtimeStatus()?.installed);
  const piVersionText = () => {
    const st = runtimeStatus();
    if (!st) return bi("Checking…", "检测中…");
    if (!st.installed) return bi("Not installed", "未安装");
    return st.version ? `v${st.version}` : bi("Installed", "已安装");
  };
  const piBinaryText = () => {
    const path = runtimeStatus()?.binaryPath;
    return path ? shortenPath(path) : bi("Not found", "未找到");
  };
  const installKindBadge = (): string | null => {
    const kind = runtimeStatus()?.installKind;
    if (kind === "managed") return bi("Managed", "托管安装");
    if (kind === "npm") return "npm";
    if (kind === "custom") return bi("Custom", "自定义");
    return null;
  };

  const defaultModelOptions = computed<SelectItem[]>(() => {
    const items: SelectItem[] = [
      {
        value: "__auto__",
        title: bi("Automatic (Pi default)", "自动（Pi 默认）"),
        group: bi("Default", "默认"),
      },
    ];
    const seen = new Set<string>(["__auto__"]);
    for (const m of sessionStore.models()) {
      const val = `${m.provider}/${m.id}`;
      if (seen.has(val)) continue;
      seen.add(val);
      items.push({
        value: val,
        title: m.name || m.id,
        group: m.provider,
      });
    }
    const current = defaultModelDraft();
    if (current && current !== "__auto__" && !seen.has(current)) {
      const slash = current.indexOf("/");
      const prov = slash > 0 ? current.slice(0, slash) : bi("Configured", "已配置");
      const modId = slash > 0 ? current.slice(slash + 1) : current;
      items.push({ value: current, title: modId, group: prov });
    }
    return items;
  });

  const savePreferences = async () => {
    const rawModel = defaultModelDraft();
    let defaultProvider: string | null = null;
    let defaultModel: string | null = null;
    if (rawModel && rawModel !== "__auto__") {
      const slash = rawModel.indexOf("/");
      if (slash > 0) {
        defaultProvider = rawModel.slice(0, slash);
        defaultModel = rawModel.slice(slash + 1);
      } else {
        defaultModel = rawModel;
      }
    }
    const ok = await runtimeStore.saveCoreSettings({
      defaultProvider,
      defaultModel,
      defaultThinkingLevel: thinkingDraft(),
      compactionEnabled: compactionDraft(),
      httpProxy: proxyDraft().trim() || null,
      hideThinkingBlock: hideThinkingDraft(),
    });
    if (ok) {
      prefsDirty.set(false);
    }
  };

  const applyBinaryOverride = async () => {
    await runtimeStore.setCustomBinaryPath(binaryDraft());
    editingBinary.set(false);
  };

  const sessionsRoot = () => Sessions.sessionsRoot();
  const agentDir = () => runtimeStatus()?.agentDir ?? "~/.pi/agent";
  const mcpGlobalConfig = () => mcpStore.configPath(false);

  const shortcuts = (): { label: string; keys: string }[] => [
    { label: bi("Send message / steer while running", "发送消息 / 运行时实时引导"), keys: "⏎" },
    { label: bi("Insert new line in composer", "在输入框中换行"), keys: "⇧⏎" },
    { label: bi("Open slash commands in composer", "打开斜杠命令面板"), keys: "/" },
    { label: bi("Abort run and restore queued prompts", "中断运行并恢复队列提示"), keys: "⎋" },
    { label: bi("Start new session", "新建会话"), keys: `${mod}N` },
    { label: bi("Undo last turn in session", "撤销上一轮对话"), keys: isMac ? "⇧⌘U" : "Ctrl+Shift+U" },
    { label: bi("Add or open project folder", "添加或打开项目目录"), keys: `${mod}O` },
    { label: bi("Filter projects & sessions", "搜索项目与会话"), keys: `${mod}K` },
    { label: bi("Toggle workspace sidebar", "显示 / 隐藏左侧栏"), keys: `${mod}B` },
    { label: bi("Toggle right panel (Files · Changes)", "显示 / 隐藏右侧栏（文件 · 变更）"), keys: isMac ? "⇧⌘I" : "Ctrl+Shift+I" },
    { label: bi("Focus composer input", "聚焦输入框"), keys: `${mod}L` },
    { label: bi("Open Always-On Bot", "打开常驻 Bot"), keys: isMac ? "⇧⌘A" : "Ctrl+Shift+A" },
    { label: bi("Open Memory inside Bot", "在 Bot 中打开记忆"), keys: isMac ? "⇧⌘M" : "Ctrl+Shift+M" },
    { label: bi("Open Pi plugins marketplace", "打开 Pi 插件与技能市场"), keys: isMac ? "⇧⌘P" : "Ctrl+Shift+P" },
    { label: bi("Open settings", "打开设置"), keys: `${mod},` },
    { label: bi("Open keyboard shortcuts", "打开快捷键列表"), keys: `${mod}/` },
  ];

  const providersTabLabel = () => {
    const count = runtimeStore.configuredProviderCount();
    const base = bi("Providers", "模型商");
    return count > 0 ? `${base} (${count})` : base;
  };

  const mcpTabLabel = () => {
    const count = mcpStore.servers().length;
    return count > 0 ? `MCP (${count})` : "MCP";
  };

  const syncTabLabel = () => {
    const count = syncStore.clients().length;
    const base = bi("Mobile", "移动端");
    if (count > 0) return `${base} (${count})`;
    return syncStore.status().running ? `${base} •` : base;
  };

  const alertsTabLabel = () => {
    const base = bi("Alerts", "通知");
    const cfg = alertsStore.config();
    return cfg.pushEnabled && cfg.pushUrl.trim() ? `${base} •` : base;
  };

  const updateBtnLabel = () => {
    const busy = runtimeStore.updatingTarget();
    if (busy === "self") return bi("Updating Pi…", "正在更新 Pi…");
    const latest = versionCheck()?.latestVersion;
    if (versionCheck()?.updateAvailable && latest) {
      return bi(`Update to v${latest}`, `更新至 v${latest}`);
    }
    return bi("Update Pi", "更新 Pi");
  };

  return (
    <Dialog
      open={props.open}
      onOpenChange={props.onOpenChange}
      title={bi("Settings", "设置")}
      description={bi(
        "Appearance, language, Pi runtime, providers, MCP, alerts, mobile sync, and shortcuts.",
        "外观、语言、Pi 运行时、模型商、MCP、通知常驻、移动端同步与快捷键。",
      )}
      width={680}
      height={520}
      footer={
        <Button
          label={bi("Done", "完成")}
          variant="primary"
          size="sm"
          onPress={() => props.onOpenChange(false)}
        />
      }
    >
      <View class="min-h-0 flex-1 gap-4">
        {/* Fixed top tab switcher — dialog size never jumps between tabs */}
        <SegmentedGroup class="w-full">
          <SegmentedItem
            label={bi("General", "通用")}
            icon="settings"
            selected={props.tab === "general"}
            testID="settings-tab-general"
            onSelect={() => props.onTabChange("general")}
          />
          <SegmentedItem
            label={providersTabLabel()}
            icon="key"
            selected={props.tab === "providers"}
            testID="settings-tab-providers"
            onSelect={() => props.onTabChange("providers")}
          />
          <SegmentedItem
            label={mcpTabLabel()}
            icon="plug"
            selected={props.tab === "mcp"}
            testID="settings-tab-mcp"
            onSelect={() => props.onTabChange("mcp")}
          />
          <SegmentedItem
            label={alertsTabLabel()}
            icon="bell"
            selected={props.tab === "alerts"}
            testID="settings-tab-alerts"
            onSelect={() => props.onTabChange("alerts")}
          />
          <SegmentedItem
            label={syncTabLabel()}
            icon="smartphone"
            selected={props.tab === "sync"}
            testID="settings-tab-sync"
            onSelect={() => props.onTabChange("sync")}
          />
          <SegmentedItem
            label={bi("Shortcuts", "快捷键")}
            icon="keyboard"
            selected={props.tab === "shortcuts"}
            testID="settings-tab-shortcuts"
            onSelect={() => props.onTabChange("shortcuts")}
          />
        </SegmentedGroup>

        {/* Scrollable fixed-height body */}
        <Scroll fadingEdgeLength={{ start: 6, end: 6 }} class="min-h-0 flex-1">
          <If when={props.tab === "general"}>
            <View class="gap-4 pb-1">
              {/* Appearance preference */}
              <View class="gap-2">
                <Text class="text-muted-foreground" style={CAPTION_STYLE}>
                  {bi("Appearance", "外观")}
                </Text>
                <SegmentedGroup class="w-full">
                  <SegmentedItem
                    label={bi("Light", "浅色")}
                    icon="sun"
                    accessibilityLabel={bi("Light appearance", "浅色外观")}
                    selected={sessionStore.appearance() === "light"}
                    onSelect={() => sessionStore.setAppearance("light")}
                  />
                  <SegmentedItem
                    label={bi("Dark", "深色")}
                    icon="moon"
                    accessibilityLabel={bi("Dark appearance", "深色外观")}
                    selected={sessionStore.appearance() === "dark"}
                    onSelect={() => sessionStore.setAppearance("dark")}
                  />
                  <SegmentedItem
                    label={bi("System", "跟随系统")}
                    icon="monitor"
                    accessibilityLabel={bi("System appearance", "跟随系统外观")}
                    selected={sessionStore.appearance() === "system"}
                    onSelect={() => sessionStore.setAppearance("system")}
                  />
                </SegmentedGroup>
              </View>

              {/* Language preference */}
              <View class="gap-2">
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="text-muted-foreground" style={CAPTION_STYLE}>
                    {bi("Language", "语言")}
                  </Text>
                  <If when={i18n.preference() === "system"}>
                    <Text
                      testID="settings-lang-detected"
                      class="text-xs text-subtle-foreground"
                    >
                      {i18n.systemLocale() === "zh"
                        ? bi("Detected: 中文", "当前：简体中文")
                        : bi("Detected: English", "当前：English")}
                    </Text>
                  </If>
                </View>
                <SegmentedGroup class="w-full">
                  <SegmentedItem
                    label={bi("System", "跟随系统")}
                    icon="globe"
                    accessibilityLabel={bi("Follow system language", "跟随系统语言")}
                    testID="settings-lang-system"
                    selected={i18n.preference() === "system"}
                    onSelect={() => i18n.setPreference("system")}
                  />
                  <SegmentedItem
                    label="中文"
                    accessibilityLabel="中文"
                    testID="settings-lang-zh"
                    selected={i18n.preference() === "zh"}
                    onSelect={() => i18n.setPreference("zh")}
                  />
                  <SegmentedItem
                    label="English"
                    accessibilityLabel="English"
                    testID="settings-lang-en"
                    selected={i18n.preference() === "en"}
                    onSelect={() => i18n.setPreference("en")}
                  />
                </SegmentedGroup>
              </View>

              {/* Pi Runtime: version, update controls, and binary resolution */}
              <View class="gap-2">
                <Text class="text-muted-foreground" style={CAPTION_STYLE}>
                  {bi("Pi runtime", "Pi 运行时")}
                </Text>

                <If when={runtimeStore.runtimeFeedback()}>
                  {(fb) => (
                    <View
                      testID="runtime-feedback-banner"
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
                        <If when={fb().suggestReload}>
                          <Button
                            label={bi("Reload Pi", "重载 Pi")}
                            icon="refresh-cw"
                            size="xs"
                            variant="primary"
                            testID="runtime-reload-pi-btn"
                            onPress={() => void runtimeStore.reloadPi()}
                          />
                        </If>
                        <IconButton
                          icon="x"
                          size="xs"
                          variant="ghost"
                          accessibilityLabel={bi("Dismiss runtime notice", "关闭运行时提示")}
                          onPress={() => runtimeStore.runtimeFeedback.set(null)}
                        />
                      </View>
                    </View>
                  )}
                </If>

                <View class="overflow-hidden rounded-lg border border-border bg-surface-subtle px-3.5">
                  {/* Version + update availability row */}
                  <View class="min-h-9 flex-row items-center justify-between gap-3 border-b border-border py-1.5">
                    <Text class="text-xs text-muted-foreground">{bi("Version", "版本")}</Text>
                    <View class="flex-row flex-wrap items-center justify-end gap-1.5">
                      <LiveDot
                        active={runtimeStore.updatingTarget() !== null || runtimeStore.checkingUpdate()}
                        tone={isPiInstalled() ? "success" : "warning"}
                        size={6}
                      />
                      <Text
                        testID="settings-pi-version"
                        class="font-mono text-xs font-semibold text-popover-foreground"
                      >
                        {piVersionText()}
                      </Text>
                      <If when={installKindBadge()}>
                        {(kind) => <Badge label={kind()} tone="neutral" />}
                      </If>
                      <If
                        when={
                          versionCheck()?.updateAvailable && versionCheck()?.latestVersion
                            ? versionCheck()?.latestVersion ?? null
                            : null
                        }
                        else={
                          <If when={Boolean(versionCheck()?.ok && isPiInstalled())}>
                            <Text class="text-xs text-subtle-foreground">
                              {bi("Up to date", "已是最新")}
                            </Text>
                          </If>
                        }
                      >
                        {(latest) => (
                          <Badge
                            label={bi(`v${latest()} available`, `可更新至 v${latest()}`)}
                            tone="info"
                            testID="settings-pi-update-badge"
                          />
                        )}
                      </If>
                    </View>
                  </View>

                  {/* Update & maintenance action row */}
                  <View class="flex-row flex-wrap items-center justify-between gap-2 border-b border-border py-2">
                    <If
                      when={isPiInstalled()}
                      else={
                        <View class="w-full flex-row items-center justify-between gap-2">
                          <Text class="text-xs text-warning">
                            {bi(
                              "Pi CLI is missing — install it to enable coding sessions.",
                              "未检测到 Pi CLI，安装后即可开始编码会话。",
                            )}
                          </Text>
                          <Button
                            label={bi("Install Pi…", "安装 Pi…")}
                            icon="download"
                            size="xs"
                            variant="primary"
                            testID="settings-pi-install-open-btn"
                            onPress={() => props.onOpenPiSetup?.()}
                          />
                        </View>
                      }
                    >
                      <View class="flex-row flex-wrap items-center gap-1.5">
                        <Button
                          label={updateBtnLabel()}
                          icon="download"
                          size="xs"
                          variant={versionCheck()?.updateAvailable ? "primary" : "secondary"}
                          disabled={runtimeStore.updatingTarget() !== null}
                          testID="settings-pi-update-btn"
                          onPress={() => void runtimeStore.updatePi("self")}
                        />
                        <Button
                          label={
                            runtimeStore.checkingUpdate()
                              ? bi("Checking…", "检查中…")
                              : bi("Check updates", "检查更新")
                          }
                          icon="refresh-cw"
                          size="xs"
                          variant="secondary"
                          disabled={
                            runtimeStore.checkingUpdate() || runtimeStore.updatingTarget() !== null
                          }
                          testID="settings-pi-check-update-btn"
                          onPress={() => void runtimeStore.checkForUpdates(true)}
                        />
                        <Button
                          label={
                            runtimeStore.updatingTarget() === "models"
                              ? bi("Refreshing…", "刷新中…")
                              : bi("Refresh models", "刷新模型列表")
                          }
                          icon="cpu"
                          size="xs"
                          variant="secondary"
                          disabled={runtimeStore.updatingTarget() !== null}
                          testID="settings-pi-refresh-models-btn"
                          onPress={() => void runtimeStore.updatePi("models")}
                        />
                      </View>
                      <Button
                        label={bi("Reload Pi", "重载 Pi")}
                        size="xs"
                        variant="ghost"
                        disabled={sessionStore.workspace() === null}
                        testID="settings-pi-reload-btn"
                        onPress={() => void runtimeStore.reloadPi()}
                      />
                    </If>
                  </View>

                  {/* CLI binary path row + optional custom path editor */}
                  <View class="gap-2 py-1.5">
                    <View class="min-h-6 flex-row items-center justify-between gap-2">
                      <Text class="text-xs text-muted-foreground">
                        {bi("CLI binary", "CLI 路径")}
                      </Text>
                      <View class="flex-1 flex-row items-center justify-end gap-1.5">
                        <Text class="flex-1 truncate text-right font-mono text-xs text-popover-foreground">
                          {piBinaryText()}
                        </Text>
                        <Button
                          label={editingBinary() ? bi("Cancel", "取消") : bi("Change", "更改")}
                          size="xs"
                          variant="ghost"
                          testID="settings-pi-binary-edit-btn"
                          onPress={() => {
                            if (!editingBinary()) {
                              binaryDraft.set(runtimeStore.customBinaryPath());
                            }
                            editingBinary.update((v) => !v);
                          }}
                        />
                      </View>
                    </View>
                    <If when={editingBinary()}>
                      <View class="flex-row items-end gap-2 pb-1">
                        <View class="flex-1">
                          <Field
                            label={bi(
                              "Custom pi executable (leave empty for auto-detect)",
                              "自定义 pi 可执行文件路径（留空则自动检测）",
                            )}
                            value={binaryDraft()}
                            onChange={(v) => binaryDraft.set(v)}
                            placeholder="~/.pi/agent/bin/pi"
                            mono
                            onSubmit={() => void applyBinaryOverride()}
                            testID="settings-pi-binary-input"
                          />
                        </View>
                        <Button
                          label={bi("Apply", "应用")}
                          size="md"
                          variant="primary"
                          testID="settings-pi-binary-save-btn"
                          onPress={() => void applyBinaryOverride()}
                        />
                      </View>
                    </If>
                  </View>
                </View>

                <If
                  when={
                    runtimeStore.updateOutput().trim().length > 0
                      ? runtimeStore.updateOutput()
                      : null
                  }
                >
                  {(out) => (
                    <Scroll class="max-h-24 overflow-hidden rounded-md border border-border bg-surface-subtle p-2.5">
                      <Text class="font-mono text-xs leading-4 text-muted-foreground">{out()}</Text>
                    </Scroll>
                  )}
                </If>
              </View>

              {/* Foundational Pi Preferences (~/.pi/agent/settings.json) */}
              <View class="gap-2">
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="text-muted-foreground" style={CAPTION_STYLE}>
                    {bi("Pi defaults", "Pi 默认偏好")}
                  </Text>
                  <If when={prefsDirty()}>
                    <Button
                      label={
                        runtimeStore.savingCoreSettings()
                          ? bi("Saving…", "保存中…")
                          : bi("Save preferences", "保存偏好")
                      }
                      icon="save"
                      size="xs"
                      variant="primary"
                      disabled={runtimeStore.savingCoreSettings()}
                      testID="settings-save-core-btn"
                      onPress={() => void savePreferences()}
                    />
                  </If>
                </View>

                <View class="gap-2.5 rounded-lg border border-border bg-surface-subtle p-3.5">
                  <View class="flex-row items-start gap-3">
                    <View class="flex-1 gap-1.5">
                      <Text class="text-xs font-semibold text-foreground">
                        {bi("Default model", "默认模型")}
                      </Text>
                      <Select
                        items={defaultModelOptions()}
                        value={defaultModelDraft()}
                        onChange={(val) => {
                          if (val) {
                            defaultModelDraft.set(val);
                            prefsDirty.set(true);
                          }
                        }}
                        accessibilityLabel={bi("Default startup model", "默认启动模型")}
                        size="md"
                        minPopupWidth={240}
                        testID="settings-default-model"
                      />
                    </View>
                    <View class="w-36 gap-1.5">
                      <Text class="text-xs font-semibold text-foreground">
                        {bi("Default thinking", "默认思考强度")}
                      </Text>
                      <Select
                        items={thinkingLevelOptions()}
                        value={thinkingDraft()}
                        onChange={(val) => {
                          if (val) {
                            thinkingDraft.set(val);
                            prefsDirty.set(true);
                          }
                        }}
                        accessibilityLabel={bi("Default thinking level", "默认思考强度")}
                        size="md"
                        minPopupWidth={180}
                        testID="settings-default-thinking"
                      />
                    </View>
                  </View>

                  <View class="flex-row items-center justify-between gap-3 border-t border-border pt-2.5">
                    <View class="flex-1 gap-0.5">
                      <Text class="text-xs font-semibold text-foreground">
                        {bi("Auto compaction", "自动压缩上下文")}
                      </Text>
                      <Text class="text-xs text-muted-foreground">
                        {bi(
                          "Automatically summarize older turns when context fills up.",
                          "当上下文接近上限时自动总结较早的对话内容。",
                        )}
                      </Text>
                    </View>
                    <Button
                      label={compactionDraft() ? bi("Enabled", "已启用") : bi("Disabled", "已禁用")}
                      size="xs"
                      variant={compactionDraft() ? "secondary" : "outline"}
                      testID="settings-compaction-toggle"
                      onPress={() => {
                        compactionDraft.update((v) => !v);
                        prefsDirty.set(true);
                      }}
                    />
                  </View>

                  <View class="border-t border-border pt-2.5">
                    <Field
                      label={bi("HTTP Proxy (optional)", "HTTP 代理（可选）")}
                      value={proxyDraft()}
                      onChange={(v) => {
                        proxyDraft.set(v);
                        prefsDirty.set(true);
                      }}
                      placeholder="http://127.0.0.1:7890"
                      mono
                      help={bi(
                        "Applied as HTTP_PROXY / HTTPS_PROXY for Pi model & network requests.",
                        "将作为 HTTP_PROXY / HTTPS_PROXY 应用于 Pi 的模型与网络请求。",
                      )}
                      onSubmit={() => void savePreferences()}
                      testID="settings-http-proxy"
                    />
                  </View>
                </View>
              </View>

              {/* Config & Storage Paths */}
              <View class="gap-1.5">
                <Text class="text-muted-foreground" style={CAPTION_STYLE}>
                  {bi("Config paths", "配置路径")}
                </Text>
                <View class="overflow-hidden rounded-lg border border-border bg-surface-subtle px-3.5">
                  <View class="min-h-8 flex-row items-center justify-between gap-2 border-b border-border py-1">
                    <Text class="text-xs text-muted-foreground">{bi("Agent dir", "Agent 目录")}</Text>
                    <View class="flex-1 flex-row items-center justify-end gap-1">
                      <Text class="flex-1 truncate text-right font-mono text-xs text-popover-foreground">
                        {shortenPath(agentDir())}
                      </Text>
                      <IconButton
                        icon="external-link"
                        size="xs"
                        variant="ghost"
                        accessibilityLabel={bi("Reveal Pi agent folder", "显示 Pi Agent 目录")}
                        tooltip={isMac ? bi("Reveal in Finder", "在访达中显示") : bi("Open folder", "打开目录")}
                        onPress={() => void revealPath(agentDir())}
                      />
                    </View>
                  </View>
                  <View class="min-h-8 flex-row items-center justify-between gap-2 border-b border-border py-1">
                    <Text class="text-xs text-muted-foreground">{bi("Sessions dir", "会话目录")}</Text>
                    <View class="flex-1 flex-row items-center justify-end gap-1">
                      <Text class="flex-1 truncate text-right font-mono text-xs text-popover-foreground">
                        {shortenPath(sessionsRoot())}
                      </Text>
                      <IconButton
                        icon="external-link"
                        size="xs"
                        variant="ghost"
                        accessibilityLabel={bi("Reveal sessions folder", "显示会话目录")}
                        tooltip={isMac ? bi("Reveal in Finder", "在访达中显示") : bi("Open folder", "打开目录")}
                        onPress={() => void revealPath(sessionsRoot())}
                      />
                    </View>
                  </View>
                  <View class="min-h-8 flex-row items-center justify-between gap-2 py-1">
                    <Text class="text-xs text-muted-foreground">{bi("MCP config", "MCP 配置")}</Text>
                    <View class="flex-1 flex-row items-center justify-end gap-1">
                      <Text class="flex-1 truncate text-right font-mono text-xs text-popover-foreground">
                        {shortenPath(mcpGlobalConfig())}
                      </Text>
                      <IconButton
                        icon="external-link"
                        size="xs"
                        variant="ghost"
                        accessibilityLabel={bi("Reveal global MCP config", "显示全局 MCP 配置")}
                        tooltip={isMac ? bi("Reveal in Finder", "在访达中显示") : bi("Open folder", "打开目录")}
                        onPress={() => void revealPath(mcpGlobalConfig())}
                      />
                    </View>
                  </View>
                </View>
              </View>
            </View>
          </If>

          <If when={props.tab === "providers"}>
            <View class="pb-1">
              <ProvidersSettingsPanel />
            </View>
          </If>

          <If when={props.tab === "mcp"}>
            <View class="pb-1">
              <McpSettingsPanel />
            </View>
          </If>

          <If when={props.tab === "alerts"}>
            <AlertsSettingsPanel />
          </If>

          <If when={props.tab === "sync"}>
            <SyncSettingsPanel />
          </If>

          <If when={props.tab === "shortcuts"}>
            <View class="overflow-hidden rounded-lg border border-border bg-surface-subtle px-3.5">
              <Each of={shortcuts()} key={(s) => s.keys}>
                {(row) => (
                  <View class="h-8 flex-row items-center justify-between gap-4 border-b border-border last:border-b-0">
                    <Text class="text-xs text-popover-foreground">{row().label}</Text>
                    <Text class="text-xs text-muted-foreground">{row().keys}</Text>
                  </View>
                )}
              </Each>
            </View>
          </If>
        </Scroll>
      </View>
    </Dialog>
  );
}
