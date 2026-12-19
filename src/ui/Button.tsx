import { Text, View, type DesktopProps } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon, type IconName } from "./Icon";
import { MOTION_CLASSES } from "./motion";
import { AppTooltip } from "./Tooltip";

export type ButtonVariant = "primary" | "secondary" | "outline" | "ghost" | "danger";
export type ButtonSize = "xs" | "sm" | "md" | "lg";

// Control steps: 24, 28 and 32pt tall with restrained concentric curvature; `lg` is the 32pt form button.
const SIZE_CLASSES: Record<ButtonSize, string> = {
  xs: "h-6 rounded-sm px-2 gap-1",
  sm: "h-7 rounded-sm px-2.5 gap-1.5",
  md: "h-8 rounded-md px-3 gap-1.5",
  lg: "h-8 rounded-md px-4 gap-2",
};

const ICON_BUTTON_SIZES: Record<ButtonSize, string> = {
  xs: "size-6 rounded-sm",
  sm: "size-7 rounded-sm",
  md: "size-8 rounded-md",
  lg: "size-8 rounded-md",
};

const TEXT_SIZES: Record<ButtonSize, string> = {
  xs: "text-xs",
  sm: "text-xs",
  md: "text-xs",
  lg: "text-sm",
};

const ICON_SIZES: Record<ButtonSize, number> = {
  xs: 12,
  sm: 13,
  md: 14,
  lg: 14,
};

// Primary is the one filled button (warm ink on canvas). Secondary and outline sit on elevated
// surfaces with a warm hairline border. Ghost washes softly on hover. Danger uses red ink, never red fill.
const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary:
    "border border-primary bg-primary hover:bg-primary-hover active:bg-primary-active disabled:opacity-45",
  secondary:
    "border border-border-strong bg-surface-elevated hover:bg-accent active:bg-accent-active selected:border-ring selected:bg-accent disabled:opacity-45",
  outline:
    "border border-border-strong bg-surface-elevated hover:bg-accent active:bg-accent-active selected:border-ring selected:bg-accent disabled:opacity-45",
  ghost:
    "bg-transparent hover:bg-accent active:bg-accent-active selected:bg-accent disabled:opacity-45",
  danger:
    "border border-border-strong bg-surface-elevated hover:bg-destructive-soft active:bg-destructive-soft disabled:opacity-45",
};

const TEXT_TONES: Record<ButtonVariant, string> = {
  primary: "text-primary-foreground",
  secondary: "text-foreground",
  outline: "text-foreground",
  ghost: "text-foreground",
  danger: "text-destructive",
};

const ICON_TONES: Record<ButtonVariant, "primary-foreground" | "foreground" | "destructive"> = {
  primary: "primary-foreground",
  secondary: "foreground",
  outline: "foreground",
  ghost: "foreground",
  danger: "destructive",
};

const FOCUS_CLASS =
  "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

export function Button(props: {
  label?: string;
  icon?: IconName;
  trailingIcon?: IconName;
  variant?: ButtonVariant;
  size?: ButtonSize;
  disabled?: boolean;
  selected?: boolean;
  busy?: boolean;
  expanded?: boolean | null;
  hasPopup?: boolean;
  accessibilityLabel?: string;
  tooltip?: string;
  tooltipShortcut?: string;
  testID?: string;
  desktop?: DesktopProps;
  class?: string;
  onPress?: () => void;
}) {
  const variant = () => props.variant ?? "secondary";
  const size = () => props.size ?? "md";
  return (
    <BaseButton
      disabled={props.disabled}
      selected={props.selected}
      busy={props.busy}
      expanded={props.expanded}
      hasPopup={props.hasPopup}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      tooltip={props.tooltip ? <AppTooltip label={props.tooltip} shortcut={props.tooltipShortcut} /> : undefined}
      testID={props.testID}
      desktop={props.desktop}
      onPress={props.onPress}
      class={`flex-row items-center justify-center ${FOCUS_CLASS} ${MOTION_CLASSES.buttonPress} ${SIZE_CLASSES[size()]} ${VARIANT_CLASSES[variant()]} ${props.class ?? ""}`}
    >
      <If when={props.icon}>
        {(name) => <Icon name={name()} size={ICON_SIZES[size()]} tone={ICON_TONES[variant()]} />}
      </If>
      <If when={props.label}>
        {(text) => (
          <Text class={`truncate ${TEXT_SIZES[size()]} ${TEXT_TONES[variant()]}`}>
            {text()}
          </Text>
        )}
      </If>
      <If when={props.trailingIcon}>
        {(name) => <Icon name={name()} size={ICON_SIZES[size()]} tone={ICON_TONES[variant()]} />}
      </If>
    </BaseButton>
  );
}

export function IconButton(props: {
  icon: IconName;
  accessibilityLabel: string;
  variant?: ButtonVariant;
  size?: ButtonSize;
  disabled?: boolean;
  selected?: boolean;
  busy?: boolean;
  expanded?: boolean | null;
  hasPopup?: boolean;
  tooltip?: string;
  tooltipShortcut?: string;
  testID?: string;
  desktop?: DesktopProps;
  class?: string;
  onPress?: () => void;
}) {
  const variant = () => props.variant ?? "ghost";
  const size = () => props.size ?? "md";
  return (
    <BaseButton
      disabled={props.disabled}
      selected={props.selected}
      busy={props.busy}
      expanded={props.expanded}
      hasPopup={props.hasPopup}
      accessibilityLabel={props.accessibilityLabel}
      tooltip={props.tooltip ? <AppTooltip label={props.tooltip} shortcut={props.tooltipShortcut} /> : undefined}
      testID={props.testID}
      desktop={props.desktop}
      onPress={props.onPress}
      class={`items-center justify-center ${FOCUS_CLASS} ${MOTION_CLASSES.iconPress} ${ICON_BUTTON_SIZES[size()]} ${VARIANT_CLASSES[variant()]} ${props.class ?? ""}`}
    >
      <View class="items-center justify-center">
        <Icon name={props.icon} size={ICON_SIZES[size()]} tone={ICON_TONES[variant()]} />
      </View>
    </BaseButton>
  );
}
