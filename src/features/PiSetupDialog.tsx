import { Clipboard, platform, Scroll, signal, Text, View } from "nsh";
import { bi } from "../i18n";
import { runtimeStore } from "../store/runtime";
import { Badge, Button, CAPTION_STYLE, Dialog, Field, IconButton, LiveDot } from "../ui";

function shortenPath(path: string): string {
  return path.replace(/^\/Users\/[^/]+/, "~").replace(/^\/home\/[^/]+/, "~");
}

export function PiSetupDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenProviders: () => void;
}) {
  const isWindows = platform.os === "windows";
  const showAdvanced = signal(false);
  const customPathDraft = signal(runtimeStore.customBinaryPath());
  const copiedCmd = signal(false);

  const installCommand = isWindows
    ? 'powershell -c "irm https://pi.dev/install.ps1 | iex"'
    : "curl -fsSL https://pi.dev/install.sh | sh";

  const status = () => runtimeStore.status();
  const isInstalled = () => Boolean(status()?.installed);
  const isInstalling = () => runtimeStore.installing();
  const needsProviders = () => runtimeStore.configuredProviderCount() === 0;

  const copyCommand = () => {
    void Clipboard.writeText(installCommand);
    copiedCmd.set(true);
    setTimeout(() => copiedCmd.set(false), 1800);
  };

  const applyCustomPath = async () => {
    await runtimeStore.setCustomBinaryPath(customPathDraft());
  };

  return (
    <Dialog
      open={props.open}
      onOpenChange={(next) => {
        if (!isInstalling()) {
          props.onOpenChange(next);
        }
      }}
      title={isInstalled() ? bi("Pi Runtime Ready", "Pi 运行时已就绪") : bi("Install Pi Runtime", "安装 Pi 运行时")}
      description={
        isInstalled()
          ? bi(
              "Local Pi coding agent CLI is installed and ready for NSP sessions.",
              "本地 Pi 命令行已安装就绪，可正常用于 NSP 会话。",
            )
          : bi(
              "NSP runs on the local Pi coding agent CLI (pi.dev). Install it in one click or point NSP to an existing binary.",
              "NSP 基于本地 Pi 编程助手 CLI（pi.dev）运行。你可以一键安装，或指定已有的可执行文件路径。",
            )
      }
      width={560}
      footer={
        <If
          when={isInstalled()}
          else={
            <View class="flex-row items-center gap-2">
              <Button
                label={bi("Later", "稍后")}
                variant="secondary"
                size="sm"
                disabled={isInstalling()}
                testID="pi-setup-later-btn"
                onPress={() => props.onOpenChange(false)}
              />
              <Button
                label={isInstalling() ? bi("Installing Pi…", "正在安装 Pi…") : bi("Install Pi", "一键安装 Pi")}
                icon="download"
                variant="primary"
                size="sm"
                disabled={isInstalling()}
                testID="pi-setup-install-btn"
                onPress={() => void runtimeStore.installPi("official")}
              />
            </View>
          }
        >
          <View class="flex-row items-center gap-2">
            <If when={needsProviders()}>
              <Button
                label={bi("Configure Providers", "配置模型商")}
                icon="key"
                variant="primary"
                size="sm"
                testID="pi-setup-configure-providers-btn"
                onPress={() => {
                  props.onOpenChange(false);
                  props.onOpenProviders();
                }}
              />
            </If>
            <Button
              label={needsProviders() ? bi("Start later", "稍后再说") : bi("Get started", "开始使用")}
              variant={needsProviders() ? "secondary" : "primary"}
              size="sm"
              testID="pi-setup-done-btn"
              onPress={() => props.onOpenChange(false)}
            />
          </View>
        </If>
      }
    >
      <View testID="pi-setup-dialog" class="gap-4">
        {/* Environment Preflight Strip */}
        <View class="overflow-hidden rounded-lg border border-border bg-surface-subtle px-3.5">
          <View class="min-h-9 flex-row items-center justify-between gap-3 border-b border-border py-1.5">
            <Text class="text-xs text-muted-foreground">Pi CLI</Text>
            <View class="flex-row items-center gap-2">
              <LiveDot
                active={isInstalling()}
                tone={isInstalled() ? "success" : isInstalling() ? "primary" : "warning"}
                size={6}
              />
              <Text
                testID="pi-setup-status-text"
                class="font-mono text-xs text-popover-foreground"
              >
                {isInstalling()
                  ? runtimeStore.installMethod() === "npm"
                    ? bi("Installing via npm…", "正在通过 npm 安装…")
                    : bi("Installing official package…", "正在安装官方发行包…")
                  : isInstalled()
                    ? status()?.version
                      ? `v${status()?.version}`
                      : bi("Installed", "已安装")
                    : bi("Not found", "未找到")}
              </Text>
            </View>
          </View>

          <If when={status()?.binaryPath ?? null}>
            {(binPath) => (
              <View class="min-h-9 flex-row items-center justify-between gap-3 border-b border-border py-1.5">
                <Text class="text-xs text-muted-foreground">{bi("Binary", "可执行文件")}</Text>
                <Text class="flex-1 truncate text-right font-mono text-xs text-popover-foreground">
                  {shortenPath(binPath())}
                </Text>
              </View>
            )}
          </If>

          <View class="min-h-9 flex-row items-center justify-between gap-3 py-1.5">
            <Text class="text-xs text-muted-foreground">Node.js</Text>
            <View class="flex-row items-center gap-1.5">
              <Text class="font-mono text-xs text-popover-foreground">
                {status()?.nodeVersion ??
                  bi("Not detected (installer handles Node)", "未检测到（安装器会自动处理）")}
              </Text>
              <If when={Boolean(status()?.hasNpm)}>
                <Badge label="npm" tone="neutral" />
              </If>
            </View>
          </View>
        </View>

        {/* Installed confirmation card */}
        <If when={isInstalled()}>
          <View
            testID="pi-setup-success-banner"
            class="gap-1.5 rounded-lg border border-success bg-success-soft px-3.5 py-2.5"
          >
            <View class="flex-row items-center gap-2">
              <LiveDot tone="success" size={6} />
              <Text class="text-xs font-semibold text-success">
                {status()?.version
                  ? bi(`Pi v${status()?.version} is ready`, `Pi v${status()?.version} 已就绪`)
                  : bi("Pi CLI is installed and ready", "Pi CLI 已安装就绪")}
              </Text>
            </View>
            <Text class="text-xs text-foreground">
              {needsProviders()
                ? bi(
                    "Add an API key (Anthropic, OpenAI, Gemini, DeepSeek, OpenRouter, etc.) in Settings → Providers to start chatting.",
                    "前往「设置 → 模型商」添加 API Key（如 Anthropic、OpenAI、Gemini、DeepSeek、OpenRouter 等）即可开始对话。",
                  )
                : bi(
                    `${runtimeStore.configuredProviderCount()} model providers are already configured.`,
                    `已配置 ${runtimeStore.configuredProviderCount()} 个模型提供商。`,
                  )}
            </Text>
          </View>
        </If>

        {/* Error banner */}
        <If when={runtimeStore.installError()}>
          {(err) => (
            <View
              testID="pi-setup-error-banner"
              class="gap-1 rounded-lg border border-destructive bg-destructive-soft px-3.5 py-2.5"
            >
              <Text class="text-xs font-semibold text-destructive">
                {bi("Installation issue", "安装遇到问题")}
              </Text>
              <Text class="text-xs text-destructive">{err()}</Text>
            </View>
          )}
        </If>

        {/* Secondary Actions & Manual Fallback (while missing) */}
        <If when={!isInstalled()}>
          <View class="gap-3">
            <View class="flex-row flex-wrap items-center gap-2">
              <Button
                label={bi("Install via npm", "通过 npm 安装")}
                icon="package"
                size="xs"
                variant="secondary"
                disabled={isInstalling() || !status()?.hasNpm}
                testID="pi-setup-install-npm-btn"
                onPress={() => void runtimeStore.installPi("npm")}
              />
              <Button
                label={bi("Check again", "重新检测")}
                icon="refresh-cw"
                size="xs"
                variant="secondary"
                disabled={isInstalling()}
                testID="pi-setup-recheck-btn"
                onPress={() => void runtimeStore.refreshStatus()}
              />
              <Button
                label={
                  showAdvanced()
                    ? bi("Hide manual setup", "收起手动配置")
                    : bi("Custom path / Terminal", "自定义路径 / 终端")
                }
                icon="terminal"
                size="xs"
                variant="ghost"
                disabled={isInstalling()}
                testID="pi-setup-advanced-btn"
                onPress={() => showAdvanced.update((v) => !v)}
              />
            </View>

            <If when={showAdvanced()}>
              <View class="gap-3 rounded-lg border border-border bg-surface-subtle p-3.5">
                <View class="gap-1.5">
                  <Text class="text-muted-foreground" style={CAPTION_STYLE}>
                    {bi("Terminal command", "终端安装命令")}
                  </Text>
                  <View class="flex-row items-center justify-between gap-2 rounded-md border border-border bg-surface-elevated px-2.5 py-1.5">
                    <Text class="flex-1 truncate font-mono text-xs text-foreground">
                      {installCommand}
                    </Text>
                    <IconButton
                      icon={copiedCmd() ? "check" : "copy"}
                      size="xs"
                      variant="ghost"
                      accessibilityLabel={bi("Copy install command", "复制安装命令")}
                      tooltip={copiedCmd() ? bi("Copied", "已复制") : bi("Copy command", "复制命令")}
                      onPress={copyCommand}
                    />
                  </View>
                </View>

                <View class="flex-row items-end gap-2">
                  <View class="flex-1">
                    <Field
                      label={bi("Custom pi binary path", "自定义 pi 可执行文件路径")}
                      value={customPathDraft()}
                      onChange={(v) => customPathDraft.set(v)}
                      placeholder="/opt/homebrew/bin/pi"
                      mono
                      onSubmit={() => void applyCustomPath()}
                      testID="pi-setup-custom-path-input"
                    />
                  </View>
                  <Button
                    label={bi("Use path", "使用此路径")}
                    size="md"
                    variant="secondary"
                    disabled={isInstalling()}
                    testID="pi-setup-custom-path-save"
                    onPress={() => void applyCustomPath()}
                  />
                </View>
              </View>
            </If>
          </View>
        </If>

        {/* Optional installer output log */}
        <If when={runtimeStore.installOutput().trim().length > 0 ? runtimeStore.installOutput() : null}>
          {(log) => (
            <View class="gap-1">
              <Text class="text-muted-foreground" style={CAPTION_STYLE}>
                {bi("Installer output", "安装日志")}
              </Text>
              <Scroll class="max-h-28 overflow-hidden rounded-md border border-border bg-surface-subtle p-2.5">
                <Text class="font-mono text-xs leading-4 text-muted-foreground">{log()}</Text>
              </Scroll>
            </View>
          )}
        </If>
      </View>
    </Dialog>
  );
}
