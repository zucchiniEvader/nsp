import { Text } from "nsh";
import { Tooltip as BaseTooltip } from "nsh/base";
import { MOTION_CLASSES } from "./motion";

export const POPUP_SURFACE_CLASS =
  "rounded-lg border border-border-strong bg-popover p-1 shadow-lg";

export function AppTooltip(props: { label: string; shortcut?: string }) {
  return (
    <BaseTooltip
      offset={6}
      delay={450}
      class={`flex-row items-center gap-2 rounded-sm bg-foreground px-2.5 py-1 shadow-md ${MOTION_CLASSES.popupTransition}`}
      startingClass={MOTION_CLASSES.popupStarting}
      endingClass={MOTION_CLASSES.popupEnding}
    >
      <Text class="text-xs text-background">{props.label}</Text>
      <If when={props.shortcut}>
        {(k) => (
          <Text class="text-xs text-subtle-foreground">{k()}</Text>
        )}
      </If>
    </BaseTooltip>
  );
}
