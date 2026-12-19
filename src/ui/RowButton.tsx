import { type DesktopProps, type JSX } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { MOTION_CLASSES } from "./motion";

/**
 * A full-width pressable row on `nsh/base` `Button`: keyboard focus, screen reader roles, a
 * hover wash and a pressed fill, never a scale.
 *
 * Variants, after Eta: `sidebar` is a navigation row ruled off by a hairline under it; `card` is
 * a row inside a bordered list (the list draws its outer line, the rows the lines between);
 * `ghost` is a bare row. A chosen row is the neutral `selected` gray, never the accent.
 */
export function RowButton(props: {
  children?: JSX.Element;
  accessibilityLabel?: string;
  selected?: boolean;
  expanded?: boolean | null;
  disabled?: boolean;
  variant?: "sidebar" | "card" | "ghost";
  testID?: string;
  desktop?: DesktopProps;
  class?: string;
  onPress?: () => void;
}) {
  const surfaceClass = () => {
    const v = props.variant ?? "ghost";
    if (v === "sidebar") {
      return "border-b border-sidebar-border last:border-b-0 hover:bg-sidebar-accent active:bg-accent-active selected:bg-sidebar-accent";
    }
    if (v === "card") {
      return "border-b border-border last:border-b-0 bg-card hover:bg-accent active:bg-accent-active";
    }
    return "hover:bg-accent active:bg-accent-active selected:bg-accent";
  };

  return (
    <BaseButton
      selected={props.selected}
      expanded={props.expanded}
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel}
      testID={props.testID}
      desktop={props.desktop}
      onPress={props.onPress}
      class={`justify-center focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-45 ${MOTION_CLASSES.hoverWash} ${surfaceClass()} ${props.class ?? ""}`}
    >
      {props.children}
    </BaseButton>
  );
}
