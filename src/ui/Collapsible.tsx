import { type JSX } from "nsh";
import { Collapsible as BaseCollapsible } from "nsh/base";
import { MOTION } from "./motion";

export function Collapsible(props: {
  open: boolean;
  children?: JSX.Element;
  content?: JSX.Element;
  class?: string;
}) {
  return (
    <BaseCollapsible
      open={props.open}
      reveal
      revealSpring={MOTION.revealSpring}
      content={props.content}
      class={props.class}
    >
      {props.children}
    </BaseCollapsible>
  );
}
