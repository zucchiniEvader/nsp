import { Text, View } from "nsh";
import { Icon, type IconName } from "./Icon";

export type BadgeTone = "neutral" | "info" | "success" | "warning" | "danger";

const CONTAINER_TONES: Record<BadgeTone, string> = {
  neutral: "bg-muted",
  info: "bg-info-soft",
  success: "bg-success-soft",
  warning: "bg-warning-soft",
  danger: "bg-destructive-soft",
};

const TEXT_TONES: Record<BadgeTone, string> = {
  neutral: "text-muted-foreground",
  info: "text-info",
  success: "text-success",
  warning: "text-warning",
  danger: "text-destructive",
};

const DOT_TONES: Record<BadgeTone, string> = {
  neutral: "bg-muted-foreground",
  info: "bg-info",
  success: "bg-success",
  warning: "bg-warning",
  danger: "bg-destructive",
};

const ICON_TONES: Record<BadgeTone, "muted-foreground" | "info" | "success" | "warning" | "destructive"> = {
  neutral: "muted-foreground",
  info: "info",
  success: "success",
  warning: "warning",
  danger: "destructive",
};

export function Badge(props: {
  label: string;
  tone?: BadgeTone;
  icon?: IconName;
  dot?: boolean;
  mono?: boolean;
  testID?: string;
  class?: string;
}) {
  const tone = () => props.tone ?? "neutral";
  return (
    <View
      testID={props.testID}
      class={`flex-row items-center gap-1 rounded-sm px-1.5 py-0.5 ${CONTAINER_TONES[tone()]} ${props.class ?? ""}`}
    >
      <If when={props.dot}>
        <View class={`size-1.5 rounded-full ${DOT_TONES[tone()]}`} />
      </If>
      <If when={props.icon}>
        {(name) => <Icon name={name()} size={11} tone={ICON_TONES[tone()]} />}
      </If>
      <Text
        class={`truncate text-xs ${props.mono ? "font-mono tabular-nums" : ""} ${TEXT_TONES[tone()]}`}
      >
        {props.label}
      </Text>
    </View>
  );
}
