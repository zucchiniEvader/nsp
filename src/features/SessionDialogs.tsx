import { linkedSignal, signal, Text, View } from "nsh";
import { bi } from "../i18n";
import { sessionDisplayTitle, type SessionEntry } from "../pi/types";
import { sessionStore } from "../store/session";
import { Button, Dialog, Field } from "../ui";

function shortenPath(path: string): string {
  return path.replace(/^\/Users\/[^/]+/, "~").replace(/^\/home\/[^/]+/, "~");
}

export function RenameSessionDialog(props: {
  session: SessionEntry | null;
  onClose: () => void;
}) {
  const nameValue = linkedSignal(() => props.session?.name ?? "");
  const submitting = signal(false);

  const submit = async () => {
    const target = props.session;
    if (!target || submitting()) return;
    submitting.set(true);
    const ok = await sessionStore.renameSession(target, nameValue());
    submitting.set(false);
    if (ok) props.onClose();
  };

  return (
    <Dialog
      open={props.session !== null}
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
      title={bi("Rename session", "重命名会话")}
      description={bi(
        "Set a display title for this session. Leave blank to fall back to the first prompt.",
        "为此会话设置显示标题；留空则恢复使用首条提问内容。",
      )}
      footer={
        <View class="flex-row items-center gap-2">
          <Button
            label={bi("Cancel", "取消")}
            variant="secondary"
            size="sm"
            onPress={props.onClose}
          />
          <Button
            label={submitting() ? bi("Saving…", "保存中…") : bi("Save", "保存")}
            variant="primary"
            size="sm"
            disabled={submitting()}
            testID="rename-session-save"
            onPress={() => void submit()}
          />
        </View>
      }
    >
      <Field
        label={bi("Session name", "会话名称")}
        value={nameValue()}
        onChange={(v) => nameValue.set(v)}
        placeholder={props.session?.firstMessage || bi("e.g. Refactor auth middleware", "例如：重构认证中间件")}
        returnKeyType="done"
        testID="rename-session-input"
        onSubmit={() => void submit()}
      />
    </Dialog>
  );
}

export function DeleteSessionDialog(props: {
  session: SessionEntry | null;
  onClose: () => void;
}) {
  const deleting = signal(false);

  const confirmDelete = async () => {
    const target = props.session;
    if (!target || deleting()) return;
    deleting.set(true);
    const ok = await sessionStore.deleteSession(target);
    deleting.set(false);
    if (ok) props.onClose();
  };

  return (
    <Dialog
      open={props.session !== null}
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
      title={bi("Delete session", "删除会话")}
      description={bi(
        "This permanently removes the session JSONL file from Pi's session store.",
        "此操作将从 Pi 会话目录中永久删除对应的 JSONL 记录文件。",
      )}
      footer={
        <View class="flex-row items-center gap-2">
          <Button
            label={bi("Cancel", "取消")}
            variant="secondary"
            size="sm"
            onPress={props.onClose}
          />
          <Button
            label={deleting() ? bi("Deleting…", "删除中…") : bi("Delete", "删除")}
            variant="danger"
            size="sm"
            disabled={deleting()}
            testID="delete-session-confirm"
            onPress={() => void confirmDelete()}
          />
        </View>
      }
    >
      <If when={props.session}>
        {(target) => (
          <View class="gap-1 rounded-lg border border-border bg-surface-subtle px-3.5 py-2.5">
            <Text class="truncate text-sm font-semibold text-foreground">
              {sessionDisplayTitle(target())}
            </Text>
            <Text class="truncate text-xs text-muted-foreground">
              {shortenPath(target().path)}
            </Text>
          </View>
        )}
      </If>
    </Dialog>
  );
}
