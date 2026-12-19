import { type JSX } from "nsh";
import { Popover as BasePopover, type Align, type Placement } from "nsh/base";
import { MOTION_CLASSES } from "./motion";

const POPOVER_SURFACE_CLASS = "overflow-hidden rounded-lg border border-border-strong bg-popover shadow-lg";

export function Popover(props: {
  trigger: JSX.Element;
  children?: JSX.Element;
  open?: boolean | null;
  onOpenChange?: (open: boolean) => void;
  placement?: Placement;
  align?: Align;
  offset?: number;
  popupClass?: string;
}) {
  return (
    <BasePopover
      open={props.open}
      onOpenChange={props.onOpenChange ? (e) => props.onOpenChange?.(e.open) : undefined}
      placement={props.placement ?? "top"}
      align={props.align ?? "start"}
      offset={props.offset ?? 6}
      popupClass={`${POPOVER_SURFACE_CLASS} ${MOTION_CLASSES.popupTransition} ${props.popupClass ?? ""}`}
      popupStartingClass={MOTION_CLASSES.popupStarting}
      popupEndingClass={MOTION_CLASSES.popupEnding}
      trigger={props.trigger}
    >
      {props.children}
    </BasePopover>
  );
}
