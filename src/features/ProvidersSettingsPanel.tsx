import { computed, openUrl, platform, signal, Text, View } from "nsh";
import { revealPath } from "nsh/desktop";
import { type ProviderRecord } from "nsp-native";
import { bi } from "../i18n";
import { runtimeStore } from "../store/runtime";
import {
  Badge,
  Button,
  CAPTION_STYLE,
  Field,
  Icon,
  IconButton,
  LiveDot,
  SearchField,
  Select,
  type SelectItem,
} from "../ui";

const API_PROTOCOL_OPTIONS: SelectItem[] = [
  { value: "openai-completions", title: "OpenAI Completions", group: "Protocol" },
  { value: "openai-responses", title: "OpenAI Responses", group: "Protocol" },
  { value: "anthropic-messages", title: "Anthropic Messages", group: "Protocol" },
  { value: "google-generative-ai", title: "Google Generative AI", group: "Protocol" },
];

function shortenPath(path: string): string {
  return path.replace(/^\/Users\/[^/]+/, "~").replace(/^\/home\/[^/]+/, "~");
}

function parseModelIds(raw: string): string[] {
  return raw
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function ProvidersSettingsPanel() {
  const isMac = platform.os === "macos";
  const panelMode = signal<"list" | "edit-builtin" | "edit-custom">("list");
  const filterQuery = signal("");

  // Built-in API key editor state
  const activeBuiltin = signal<ProviderRecord | null>(null);
  const builtinKey = signal("");
  const builtinBaseUrl = signal("");

  // Custom OpenAI/Anthropic-compatible endpoint editor state
  const editingExistingCustom = signal(false);
  const customId = signal("");
  const customName = signal("");
  const customBaseUrl = signal("");
  const customApi = signal("openai-completions");
  const customKey = signal("");
  const customModelsText = signal("");

  const authPath = () => runtimeStore.providerOverview()?.authPath ?? "~/.pi/agent/auth.json";
  const modelsPath = () => runtimeStore.providerOverview()?.modelsPath ?? "~/.pi/agent/models.json";

  const filteredProviders = computed<ProviderRecord[]>(() => {
    const all = runtimeStore.providers();
    const q = filterQuery().trim().toLowerCase();
    const list = q
      ? all.filter(
          (p) =>
            p.name.toLowerCase().includes(q) ||
            p.id.toLowerCase().includes(q) ||
            p.description.toLowerCase().includes(q) ||
            (p.envVar ?? "").toLowerCase().includes(q),
        )
      : all;
    // Configured providers float cleanly to top while preserving curated catalog order within each group.
    const configured = list.filter((p) => p.configured);
    const unconfigured = list.filter((p) => !p.configured);
    return [...configured, ...unconfigured];
  });

  const openBuiltinEditor = (provider: ProviderRecord) => {
    activeBuiltin.set(provider);
    builtinKey.set("");
    builtinBaseUrl.set(provider.baseUrl ?? "");
    runtimeStore.providerFeedback.set(null);
    panelMode.set("edit-builtin");
  };

  const openNewCustomEditor = () => {
    editingExistingCustom.set(false);
    customId.set("");
    customName.set("");
    customBaseUrl.set("");
    customApi.set("openai-completions");
    customKey.set("");
    customModelsText.set("");
    runtimeStore.providerFeedback.set(null);
    panelMode.set("edit-custom");
  };

  const openExistingCustomEditor = (provider: ProviderRecord) => {
    editingExistingCustom.set(true);
    customId.set(provider.id);
    customName.set(provider.name);
    customBaseUrl.set(provider.baseUrl ?? "");
    customApi.set(provider.api ?? "openai-completions");
    customKey.set("");
    customModelsText.set(provider.customModels.join(", "));
    runtimeStore.providerFeedback.set(null);
    panelMode.set("edit-custom");
  };

  const submitBuiltin = async () => {
    const target = activeBuiltin();
    if (!target) return;
    const keyVal = builtinKey().trim();
    const urlVal = builtinBaseUrl().trim();
    const prevUrl = (target.baseUrl ?? "").trim();
    const baseUrlPayload = urlVal !== prevUrl ? urlVal : null;
    const ok = await runtimeStore.saveProviderApiKey({
      id: target.id,
      apiKey: keyVal.length > 0 ? keyVal : null,
      baseUrl: baseUrlPayload,
    });
    if (ok) {
      panelMode.set("list");
    }
  };

  const submitCustom = async () => {
    const ok = await runtimeStore.saveCustomProvider({
      id: customId().trim(),
      name: customName().trim(),
      baseUrl: customBaseUrl().trim(),
      api: customApi(),
      apiKey: customKey().trim() || null,
      models: parseModelIds(customModelsText()),
    });
    if (ok) {
      panelMode.set("list");
    }
  };

  const removeProvider = async (provider: ProviderRecord) => {
    if (provider.isCustom) {
      await runtimeStore.removeCustomProvider(provider.id);
    } else {
      await runtimeStore.removeProviderApiKey(provider.id);
    }
  };

  const subtitleFor = (p: ProviderRecord): string => {
    if (p.maskedKey) {
      return p.baseUrl ? `${p.maskedKey} · ${p.baseUrl}` : `${p.maskedKey} · ${p.description}`;
    }
    if (p.authSource === "env" && p.envVar) {
      return `Using $${p.envVar} · ${p.description}`;
    }
    if (p.baseUrl && p.isCustom) {
      return p.description;
    }
    return p.envVar ? `${p.description} · ${p.envVar}` : p.description;
  };

  return (
    <View testID="providers-settings-panel" class="gap-3">
      {/* Top toolbar */}
      <View class="flex-row items-center justify-between gap-2">
        <If
          when={panelMode() === "list"}
          else={
            <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
              <Text class="truncate font-mono text-xs text-muted-foreground">
                {shortenPath(panelMode() === "edit-custom" ? modelsPath() : authPath())}
              </Text>
            </View>
          }
        >
          <View class="min-w-0 flex-1">
            <SearchField
              value={filterQuery()}
              onChange={(val) => filterQuery.set(val)}
              placeholder={bi(
                "Filter providers (Anthropic, OpenAI, DeepSeek…)",
                "筛选模型提供商（Anthropic、OpenAI、DeepSeek…）",
              )}
              accessibilityLabel="Filter model providers"
              testID="providers-filter-input"
            />
          </View>
        </If>

        <View class="shrink-0 flex-row items-center gap-1.5">
          <If when={panelMode() === "list"}>
            <IconButton
              icon="external-link"
              size="xs"
              variant="ghost"
              accessibilityLabel="Reveal auth.json"
              tooltip={isMac ? "Reveal auth.json in Finder" : "Open auth.json folder"}
              onPress={() => void revealPath(authPath())}
            />
            <Button
              label={bi("Custom endpoint", "自定义接口")}
              icon="plus"
              size="xs"
              variant="primary"
              testID="providers-add-custom-btn"
              onPress={openNewCustomEditor}
            />
          </If>
          <If when={panelMode() !== "list"}>
            <Button
              label={bi("Back to list", "返回列表")}
              icon="arrow-left"
              size="xs"
              variant="secondary"
              testID="providers-back-btn"
              onPress={() => panelMode.set("list")}
            />
          </If>
        </View>
      </View>

      {/* Feedback Banner */}
      <If when={runtimeStore.providerFeedback()}>
        {(fb) => (
          <View
            testID="providers-feedback-banner"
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
                  testID="providers-reload-pi-btn"
                  onPress={() => void runtimeStore.reloadPi()}
                />
              </If>
              <IconButton
                icon="x"
                size="xs"
                variant="ghost"
                accessibilityLabel="Dismiss provider notice"
                onPress={() => runtimeStore.providerFeedback.set(null)}
              />
            </View>
          </View>
        )}
      </If>

      {/* Mode 1: Provider List */}
      <If when={panelMode() === "list"}>
        <If
          when={filteredProviders().length > 0}
          else={
            <View class="items-center gap-2 rounded-lg border border-border bg-surface-subtle px-5 py-8">
              <Icon name="key" size={18} tone="muted-foreground" />
              <Text class="text-xs text-muted-foreground">
                {bi("No matching providers.", "没有匹配的模型提供商。")}
              </Text>
            </View>
          }
        >
          <View class="overflow-hidden rounded-lg border border-border bg-surface-elevated px-3.5">
            <Each of={filteredProviders()} key={(p) => p.id}>
              {(provider) => {
                const isBusy = () => runtimeStore.providerBusyId() !== null;
                return (
                  <View
                    testID={`provider-row-${provider().id}`}
                    class="flex-row items-center justify-between gap-3 border-b border-border py-2.5 last:border-b-0"
                  >
                    <View class="min-w-0 flex-1 gap-0.5">
                      <View class="flex-row flex-wrap items-center gap-1.5">
                        <LiveDot tone={provider().configured ? "success" : "muted"} size={6} />
                        <Text class="text-xs font-semibold text-popover-foreground">
                          {provider().name}
                        </Text>
                        <Text class="font-mono text-xs text-subtle-foreground">
                          {provider().id}
                        </Text>
                        <If
                          when={
                            provider().authSource === "api_key" ||
                            provider().authSource === "api_key_and_env"
                          }
                        >
                          <Badge label="API Key" tone="success" />
                        </If>
                        <If
                          when={
                            provider().authSource === "env" ||
                            provider().authSource === "api_key_and_env"
                          }
                        >
                          <Badge label={bi("Env", "环境变量")} tone="info" />
                        </If>
                        <If when={provider().isOauthOnly}>
                          <Badge label="OAuth" tone="info" />
                        </If>
                        <If when={provider().isCustom}>
                          <Badge label={bi("Custom", "自定义")} tone="neutral" />
                        </If>
                        <If when={!provider().isCustom && Boolean(provider().baseUrl)}>
                          <Badge label={bi("Custom URL", "自定义地址")} tone="warning" />
                        </If>
                      </View>
                      <Text class="truncate font-mono text-xs text-muted-foreground">
                        {subtitleFor(provider())}
                      </Text>
                    </View>

                    <View class="shrink-0 flex-row items-center gap-1">
                      <If
                        when={!provider().isOauthOnly}
                        else={
                          <Text class="px-1.5 text-xs text-subtle-foreground">CLI OAuth</Text>
                        }
                      >
                        <Button
                          label={provider().configured ? bi("Edit", "编辑") : bi("Configure", "配置")}
                          size="xs"
                          variant={provider().configured ? "secondary" : "outline"}
                          disabled={isBusy()}
                          testID={`provider-edit-${provider().id}`}
                          onPress={() => {
                            if (provider().isCustom) {
                              openExistingCustomEditor(provider());
                            } else {
                              openBuiltinEditor(provider());
                            }
                          }}
                        />
                        <If when={provider().hasStoredKey || provider().isCustom}>
                          <IconButton
                            icon="trash"
                            size="xs"
                            variant="ghost"
                            accessibilityLabel={bi(`Remove ${provider().name}`, `移除 ${provider().name}`)}
                            tooltip={
                              provider().isCustom
                                ? bi("Remove endpoint", "移除接口")
                                : bi("Remove API key", "移除 API Key")
                            }
                            disabled={isBusy()}
                            testID={`provider-remove-${provider().id}`}
                            onPress={() => void removeProvider(provider())}
                          />
                        </If>
                      </If>
                    </View>
                  </View>
                );
              }}
            </Each>
          </View>
        </If>
      </If>

      {/* Mode 2: Built-in Provider API Key Editor */}
      <If when={panelMode() === "edit-builtin" ? activeBuiltin() : null}>
        {(target) => (
          <View
            testID="provider-builtin-form"
            class="gap-3 rounded-lg border border-border bg-surface-subtle p-3.5"
          >
            <View class="flex-row items-center justify-between gap-2">
              <View class="gap-0.5">
                <View class="flex-row items-center gap-2">
                  <Text class="text-sm font-semibold text-foreground">{target().name}</Text>
                  <Text class="font-mono text-xs text-muted-foreground">{target().id}</Text>
                </View>
                <Text class="text-xs text-muted-foreground">{target().description}</Text>
              </View>
              <If when={target().docsUrl ?? null}>
                {(url) => (
                  <Button
                    label={bi("Get key", "获取密钥")}
                    icon="external-link"
                    size="xs"
                    variant="ghost"
                    onPress={() => void openUrl(url())}
                  />
                )}
              </If>
            </View>

            <Field
              label="API Key"
              value={builtinKey()}
              onChange={(v) => builtinKey.set(v)}
              placeholder={
                target().maskedKey
                  ? bi(
                      `Saved (${target().maskedKey}) — enter new key to replace`,
                      `已保存（${target().maskedKey}）— 输入新密钥以替换`,
                    )
                  : target().keyPlaceholder
              }
              masked
              mono
              help={
                target().maskedKey
                  ? bi(
                      "Leave blank to keep the existing key. Also accepts $ENV_VAR or !command.",
                      "留空则保留现有密钥，也支持 $ENV_VAR 或 !command。",
                    )
                  : bi(
                      "Stored locally in ~/.pi/agent/auth.json (0600). Also accepts !command.",
                      "安全保存于本地 ~/.pi/agent/auth.json (0600)，也支持 !command。",
                    )
              }
              onSubmit={() => void submitBuiltin()}
              testID="provider-form-key"
            />

            <Field
              label={bi("Base URL override (optional)", "自定义 Base URL（可选）")}
              value={builtinBaseUrl()}
              onChange={(v) => builtinBaseUrl.set(v)}
              placeholder={bi(
                "Leave empty for default official API endpoint",
                "留空则使用官方默认 API 地址",
              )}
              mono
              help={bi(
                "Optional regional endpoint or compatible proxy saved to ~/.pi/agent/models.json.",
                "可选的区域端点或兼容代理地址，将保存到 ~/.pi/agent/models.json。",
              )}
              testID="provider-form-baseurl"
            />

            <View class="flex-row items-center justify-between pt-1">
              <Text class="truncate font-mono text-xs text-subtle-foreground">
                {target().envVar ? `${bi("Env", "环境变量")}: ${target().envVar}` : shortenPath(authPath())}
              </Text>
              <View class="flex-row items-center gap-2">
                <Button
                  label={bi("Cancel", "取消")}
                  size="xs"
                  variant="secondary"
                  onPress={() => panelMode.set("list")}
                />
                <Button
                  label={bi("Save API key", "保存 API Key")}
                  size="xs"
                  variant="primary"
                  disabled={
                    runtimeStore.providerBusyId() !== null ||
                    (builtinKey().trim().length === 0 &&
                      !target().hasStoredKey &&
                      builtinBaseUrl().trim() === (target().baseUrl ?? "").trim())
                  }
                  testID="provider-form-save"
                  onPress={() => void submitBuiltin()}
                />
              </View>
            </View>
          </View>
        )}
      </If>

      {/* Mode 3: Custom OpenAI / Anthropic-Compatible Endpoint Form */}
      <If when={panelMode() === "edit-custom"}>
        <View
          testID="provider-custom-form"
          class="gap-3 rounded-lg border border-border bg-surface-subtle p-3.5"
        >
          <View class="gap-0.5">
            <Text class="text-muted-foreground" style={CAPTION_STYLE}>
              {editingExistingCustom()
                ? bi("Edit custom endpoint", "编辑自定义接口")
                : bi("New custom endpoint", "新建自定义接口")}
            </Text>
            <Text class="text-xs text-muted-foreground">
              {bi(
                "Connect OpenAI-compatible or Anthropic-compatible proxies, gateways, or local servers (Ollama, vLLM, LiteLLM).",
                "连接兼容 OpenAI 或 Anthropic 协议的代理、网关或本地服务（Ollama、vLLM、LiteLLM）。",
              )}
            </Text>
          </View>

          <View class="flex-row items-start gap-3">
            <View class="flex-1">
              <Field
                label={bi("Provider ID", "提供商 ID")}
                value={customId()}
                onChange={(v) => customId.set(v)}
                placeholder="my-relay"
                mono
                testID="custom-provider-id"
              />
            </View>
            <View class="flex-1">
              <Field
                label={bi("Display name", "显示名称")}
                value={customName()}
                onChange={(v) => customName.set(v)}
                placeholder="My Relay"
                testID="custom-provider-name"
              />
            </View>
          </View>

          <Field
            label="Base URL"
            value={customBaseUrl()}
            onChange={(v) => customBaseUrl.set(v)}
            placeholder="https://api.example.com/v1"
            mono
            testID="custom-provider-url"
          />

          <View class="flex-row items-start gap-3">
            <View class="w-44 gap-1.5">
              <Text class="text-xs font-semibold text-foreground">
                {bi("API protocol", "API 协议")}
              </Text>
              <Select
                items={API_PROTOCOL_OPTIONS}
                value={customApi()}
                onChange={(val) => {
                  if (val) customApi.set(val);
                }}
                accessibilityLabel={bi("Custom provider API protocol", "自定义提供商 API 协议")}
                size="md"
                minPopupWidth={220}
                testID="custom-provider-api"
              />
            </View>
            <View class="flex-1">
              <Field
                label={bi("API Key (optional)", "API Key（可选）")}
                value={customKey()}
                onChange={(v) => customKey.set(v)}
                placeholder={
                  editingExistingCustom()
                    ? bi("Leave blank to keep existing key", "留空以保留现有密钥")
                    : bi("sk-... or $ENV_VAR", "sk-... 或 $ENV_VAR")
                }
                masked
                mono
                testID="custom-provider-key"
              />
            </View>
          </View>

          <Field
            label={bi("Model IDs (comma-separated)", "模型 ID（逗号分隔）")}
            value={customModelsText()}
            onChange={(v) => customModelsText.set(v)}
            placeholder="deepseek-flash, qwen2.5-coder:32b"
            mono
            help={bi("Exact model IDs served by this endpoint.", "此接口提供的精确模型 ID 列表。")}
            testID="custom-provider-models"
          />

          <View class="flex-row items-center justify-between pt-1">
            <Text class="truncate font-mono text-xs text-subtle-foreground">
              {shortenPath(modelsPath())}
            </Text>
            <View class="flex-row items-center gap-2">
              <Button
                label={bi("Cancel", "取消")}
                size="xs"
                variant="secondary"
                onPress={() => panelMode.set("list")}
              />
              <Button
                label={
                  editingExistingCustom()
                    ? bi("Save changes", "保存更改")
                    : bi("Add endpoint", "添加接口")
                }
                size="xs"
                variant="primary"
                disabled={runtimeStore.providerBusyId() !== null}
                testID="custom-provider-save"
                onPress={() => void submitCustom()}
              />
            </View>
          </View>
        </View>
      </If>
    </View>
  );
}
