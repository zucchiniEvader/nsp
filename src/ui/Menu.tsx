import { Text, View, type JSX } from "nsh";
import {
  ContextMenu as BaseContextMenu,
  Menu as BaseMenu,
  MenuItem as BaseMenuItem,
  MenuSeparator as BaseMenuSeparator,
  type Align,
  type Placement,
} from "nsh/base";
import { Icon, type IconName } from "./Icon";
import { MOTION_CLASSES } from "./motion";
import { POPUP_SURFACE_CLASS } from "./Tooltip";

export function Menu(props: {
  trigger: JSX.Element;
  children?: JSX.Element;
  placement?: Placement;
  align?: Align;
  open?: boolean | null;
  onOpenChange?: (open: boolean) => void;
}) {
  return (
    <BaseMenu
      open={props.open}
      onOpenChange={props.onOpenChange ? (e) => props.onOpenChange?.(e.open) : undefined}
      placement={props.placement ?? "bottom"}
      align={props.align ?? "end"}
      offset={4}
      popupClass={`min-w-48 ${POPUP_SURFACE_CLASS} ${MOTION_CLASSES.popupTransition}`}
      popupStartingClass={MOTION_CLASSES.popupStarting}
      popupEndingClass={MOTION_CLASSES.popupEnding}
      trigger={props.trigger}
    >
      {props.children}
    </BaseMenu>
  );
}

/** Right-click / secondary-button context menu matching Eta's popup grammar. */
export function ContextMenu(props: {
  trigger: JSX.Element;
  children?: JSX.Element;
  disabled?: boolean;
}) {
  return (
    <BaseContextMenu
      disabled={props.disabled}
      offset={4}
      popupClass={`min-w-44 ${POPUP_SURFACE_CLASS} ${MOTION_CLASSES.popupTransition}`}
      popupStartingClass={MOTION_CLASSES.popupStarting}
      popupEndingClass={MOTION_CLASSES.popupEnding}
      trigger={props.trigger}
    >
      {props.children}
    </BaseContextMenu>
  );
}

export function MenuItem(props: {
  label: string;
  icon?: IconName;
  shortcut?: string;
  checked?: boolean | null;
  disabled?: boolean;
  destructive?: boolean;
  onSelect?: () => void;
}) {
  return (
    <BaseMenuItem
      checked={props.checked}
      disabled={props.disabled}
      destructive={props.destructive}
      onSelect={props.onSelect}
      class="group h-7 flex-row items-center justify-between gap-4 rounded-sm px-2 hover:bg-accent focus:bg-accent active:bg-accent-active disabled:opacity-45 data-destructive:hover:bg-destructive-soft"
    >
      <View class="flex-row items-center gap-2">
        <If when={props.icon}>
          {(name) => (
            <Icon
              name={name()}
              size={12}
              tone={props.destructive ? "destructive" : "foreground"}
            />
          )}
        </If>
        <Text
          class={`text-xs ${props.destructive ? "text-destructive" : "text-popover-foreground"}`}
        >
          {props.label}
        </Text>
      </View>
      <View class="flex-row items-center gap-2">
        <If when={props.shortcut}>
          {(s) => <Text class="text-xs text-muted-foreground">{s()}</Text>}
        </If>
        <If when={props.checked === true}>
          <Icon name="check" size={12} tone="foreground" />
        </If>
      </View>
    </BaseMenuItem>
  );
}

export function MenuSeparator() {
  return <BaseMenuSeparator class="mx-1 my-1 h-px bg-border" />;
}
