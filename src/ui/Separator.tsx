import { View } from "nsh";

export function Separator(props: { orientation?: "horizontal" | "vertical"; class?: string }) {
  return (
    <View
      accessibilityElementsHidden
      class={
        props.orientation === "vertical"
          ? `w-px self-stretch bg-border ${props.class ?? ""}`
          : `h-px w-full bg-border ${props.class ?? ""}`
      }
    />
  );
}
