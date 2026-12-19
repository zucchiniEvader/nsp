import { signal, Text, View, type DesktopProps } from "nsh";
import { Select as BaseSelect, type Align, type Placement, type SelectEntry, type SelectGroup, type SelectItem } from "nsh/base";
import { Icon, type IconName } from "./Icon";
import { MOTION_CLASSES } from "./motion";
import { CAPTION_STYLE } from "./Surface";
import { POPUP_SURFACE_CLASS } from "./Tooltip";

export type { SelectItem };

export function Select(props: {
  items: SelectItem[];
  value: string | null;
  onChange: (value: string | null) => void;
  placeholder?: string;
  searchable?: boolean;
  searchPlaceholder?: string;
  accessibilityLabel: string;
  icon?: IconName;
  variant?: "outline" | "ghost";
  size?: "sm" | "md";
  disabled?: boolean;
  placement?: Placement;
  align?: Align;
  cover?: boolean;
  minPopupWidth?: number;
  testID?: string;
  desktop?: DesktopProps;
  class?: string;
}) {
  const open = signal(false);
  const selectedTitle = () => {
    const cur = props.value;
    if (!cur) return props.placeholder ?? "Select";
    const found = props.items.find((i) => i.value === cur);
    return found ? found.title : cur;
  };

  const sizeClass = () =>
    props.size === "sm"
      ? "h-7 rounded-sm px-2 gap-1.5"
      : "h-8 rounded-md px-2.5 gap-2";

  const triggerVariantClass = () =>
    props.variant === "ghost"
      ? "bg-transparent hover:bg-accent active:bg-accent-active"
      : "border border-border-strong bg-surface-elevated hover:bg-accent active:bg-accent-active";

  const openClass = () =>
    props.variant === "ghost"
      ? "bg-accent"
      : "bg-accent border-ring";

  return (
    <BaseSelect
      items={props.items}
      value={props.value}
      open={open()}
      onOpenChange={(e) => open.set(e.open)}
      onChange={(e) => props.onChange(e.value)}
      placeholder={props.placeholder}
      searchable={props.searchable}
      searchPlaceholder={props.searchPlaceholder ?? "Filter…"}
      searchAccessibilityLabel={props.searchPlaceholder ?? "Filter options"}
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel}
      placement={props.placement ?? "bottom"}
      align={props.align ?? "start"}
      cover={props.cover ?? false}
      offset={4}
      testID={props.testID}
      desktop={props.desktop}
      popupClass={`${POPUP_SURFACE_CLASS} ${MOTION_CLASSES.popupTransition}`}
      popupStyle={props.minPopupWidth ? { minWidth: props.minPopupWidth } : undefined}
      popupStartingClass={MOTION_CLASSES.popupStarting}
      popupEndingClass={MOTION_CLASSES.popupEnding}
      searchClass="mb-1 h-7 rounded-sm border border-input bg-surface-elevated px-2 text-xs text-foreground placeholder:text-subtle-foreground focus:border-ring"
      listClass="max-h-72"
      groupClass="px-2 pt-2 pb-1"
      itemClass="group h-7 flex-row items-center justify-between gap-2 rounded-sm px-2 hover:bg-accent focus:bg-accent selected:bg-accent disabled:opacity-45"
      renderGroup={(group: SelectGroup) => (
        <Text class="text-muted-foreground" style={CAPTION_STYLE}>{group.title}</Text>
      )}
      renderItem={(entry: SelectEntry) => (
        <View class="flex-1 flex-row items-center justify-between gap-2">
          <Text class="flex-1 truncate text-xs text-popover-foreground">
            {entry.title}
          </Text>
          <View class="opacity-0 group-selected:opacity-100">
            <Icon name="check" size={12} tone="foreground" />
          </View>
        </View>
      )}
      empty={
        <View class="items-center py-5">
          <Text class="text-xs text-muted-foreground">No matching options</Text>
        </View>
      }
      trigger={
        <View
          desktop={props.desktop}
          class={`flex-row items-center focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:opacity-45 ${MOTION_CLASSES.hoverWash} ${triggerVariantClass()} ${sizeClass()} ${props.class ?? ""}`}
          classList={{ [openClass()]: open() }}
        >
          <If when={props.icon}>
            {(name) => <Icon name={name()} size={12} tone="muted-foreground" />}
          </If>
          <Text
            class={`shrink truncate text-xs ${props.variant === "ghost" ? "" : "flex-1"} ${props.value ? "text-foreground" : "text-muted-foreground"}`}
          >
            {selectedTitle()}
          </Text>
          <Icon name="chevron-down" size={11} tone="subtle-foreground" />
        </View>
      }
    />
  );
}
