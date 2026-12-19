import { Text, View, type JSX, type TextStyle } from "nsh";

/** Eta's caption caps: 10/14, uppercase, tracked 0.08em. Section names and timestamps. */
export const CAPTION_STYLE: TextStyle = {
  fontSize: 10,
  lineHeight: 14,
  letterSpacing: 0.8,
  textTransform: "uppercase",
};

export function Caption(props: { children?: JSX.Element; class?: string }) {
  return (
    <Text class={`text-muted-foreground ${props.class ?? ""}`} style={CAPTION_STYLE}>
      {props.children}
    </Text>
  );
}

/**
 * A quiet section header row for the sidebar: caption caps and an optional trailing control.
 */
export function SectionLabel(props: { label: string; trailing?: JSX.Element; class?: string }) {
  return (
    <View
      class={`h-8 flex-row items-center justify-between pr-2 pl-3 ${props.class ?? ""}`}
    >
      <Text role="header" class="text-muted-foreground" style={CAPTION_STYLE}>
        {props.label}
      </Text>
      {props.trailing}
    </View>
  );
}

/** A softly rounded card with a warm resting hairline. `subtle` sits on the faint surface. */
export function Card(props: { children?: JSX.Element; subtle?: boolean; class?: string }) {
  return (
    <View
      class={`rounded-lg border border-border ${props.subtle ? "bg-surface-subtle" : "bg-card"} ${props.class ?? ""}`}
    >
      {props.children}
    </View>
  );
}
