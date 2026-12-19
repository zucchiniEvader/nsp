import { Text, type JSX } from "nsh";
import { Toggle as BaseToggle, ToggleGroup as BaseToggleGroup } from "nsh/base";
import { Icon, type IconName } from "./Icon";
import { MOTION_CLASSES } from "./motion";

export function SegmentedGroup(props: {
  children?: JSX.Element;
  class?: string;
}) {
  return (
    <BaseToggleGroup
      axis="horizontal"
      class={`flex-row items-center gap-0.5 rounded-md border border-border bg-surface-subtle p-0.5 ${props.class ?? ""}`}
    >
      {props.children}
    </BaseToggleGroup>
  );
}

export function SegmentedItem(props: {
  label?: string;
  icon?: IconName;
  accessibilityLabel?: string;
  testID?: string;
  selected: boolean;
  disabled?: boolean;
  onSelect: () => void;
  class?: string;
}) {
  return (
    <BaseToggle
      testID={props.testID}
      pressed={props.selected}
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      onChange={() => {
        if (!props.disabled) props.onSelect();
      }}
      class={`h-7 flex-1 flex-row items-center justify-center gap-1.5 rounded-sm px-2.5 focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-45 ${MOTION_CLASSES.hoverWash} ${props.class ?? ""}`}
      classList={{
        "bg-surface-elevated shadow-sm": props.selected,
        "hover:bg-muted": !props.selected,
      }}
    >
      <If when={props.icon}>
        {(name) => (
          <Icon
            name={name()}
            size={13}
            tone={props.selected ? "foreground" : "muted-foreground"}
          />
        )}
      </If>
      <If when={props.label}>
        {(text) => (
          <Text
            class={`text-xs ${props.selected ? "font-semibold text-foreground" : "text-muted-foreground"}`}
          >
            {text()}
          </Text>
        )}
      </If>
    </BaseToggle>
  );
}
