import { Text, View, type JSX } from "nsh";
import { Dialog as BaseDialog } from "nsh/base";

export function Dialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  children?: JSX.Element;
  footer?: JSX.Element;
  width?: number;
  height?: number;
}) {
  return (
    <BaseDialog
      open={props.open}
      onOpenChange={(e) => props.onOpenChange(e.open)}
      accessibilityLabel={props.title}
      accessibilityDescription={props.description}
      animation="fade"
      backdropClass="bg-scrim"
      class="m-auto max-w-full gap-4 overflow-hidden rounded-xl border border-border-strong bg-popover p-5 shadow-lg"
      style={
        props.height !== undefined
          ? { width: props.width ?? 440, height: props.height }
          : { width: props.width ?? 440 }
      }
    >
      <View class="gap-1">
        <Text role="header" class="text-base font-semibold text-popover-foreground">
          {props.title}
        </Text>
        <If when={props.description}>
          {(desc) => <Text class="text-xs text-muted-foreground">{desc()}</Text>}
        </If>
      </View>
      <If
        when={props.height !== undefined}
        else={props.children}
      >
        <View class="min-h-0 flex-1">{props.children}</View>
      </If>
      <If when={props.footer}>
        <View class="-mx-5 -mb-5 flex-row justify-end gap-2 border-t border-border bg-surface-subtle px-5 py-3">{props.footer}</View>
      </If>
    </BaseDialog>
  );
}
