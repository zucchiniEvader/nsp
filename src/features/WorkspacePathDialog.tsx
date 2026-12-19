import { linkedSignal, signal, View } from "nsh";
import { Workspace } from "nsp-native";
import { bi } from "../i18n";
import { sessionStore } from "../store/session";
import { Button, Dialog, Field } from "../ui";

export function WorkspacePathDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const pathValue = linkedSignal(() =>
    props.open ? (sessionStore.workspace()?.path ?? "") : "",
  );
  const error = linkedSignal<string | null>(() => (props.open ? null : null));
  const submitting = signal(false);

  const submit = async () => {
    const trimmed = pathValue().trim();
    if (!trimmed) {
      error.set(bi("Enter a folder path, such as ~/projects/my-repo.", "请输入文件夹路径，例如 ~/projects/my-repo。"));
      return;
    }
    try {
      Workspace.validateDirectory(trimmed);
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
      return;
    }

    error.set(null);
    submitting.set(true);
    const ok = await sessionStore.openWorkspace(trimmed);
    submitting.set(false);
    if (ok) {
      props.onOpenChange(false);
    } else {
      error.set(sessionStore.errorBanner() ?? "Could not open workspace.");
    }
  };

  return (
    <Dialog
      open={props.open}
      onOpenChange={props.onOpenChange}
      title={bi("Open workspace", "打开工作目录")}
      description={bi(
        "Enter a local directory path. Pi will restart in this folder.",
        "输入本地项目目录路径，Pi 将在该目录下启动会话。",
      )}
      footer={
        <View class="flex-row items-center gap-2">
          <Button
            label={bi("Cancel", "取消")}
            variant="secondary"
            size="sm"
            onPress={() => props.onOpenChange(false)}
          />
          <Button
            label={submitting() ? bi("Opening…", "打开中…") : bi("Open", "打开")}
            variant="primary"
            size="sm"
            disabled={submitting()}
            onPress={() => void submit()}
          />
        </View>
      }
    >
      <Field
        label={bi("Directory path", "目录路径")}
        value={pathValue()}
        onChange={(v) => {
          pathValue.set(v);
          if (error()) error.set(null);
        }}
        placeholder="/Users/you/projects/app"
        help={bi("Supports ~ expansion for your home directory.", "支持使用 ~ 表示用户主目录。")}
        error={error()}
        mono
        returnKeyType="done"
        testID="workspace-path-input"
        onSubmit={() => void submit()}
      />
    </Dialog>
  );
}
