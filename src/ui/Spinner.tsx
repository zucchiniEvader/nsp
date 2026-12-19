import { Animated, cleanup, createAnimatedValue, Easing, effect, reduceMotion, View } from "nsh";

export type DotTone = "primary" | "success" | "warning" | "danger" | "muted";

const DOT_CLASSES: Record<DotTone, string> = {
  primary: "bg-info",
  success: "bg-success",
  warning: "bg-warning",
  danger: "bg-destructive",
  muted: "bg-subtle-foreground",
};

/**
 * Live status indicator dot. Breaths gently on the native UI thread when `active` is true,
 * and rests immediately when idle or when reduced motion is enabled.
 */
export function LiveDot(props: {
  active?: boolean;
  tone?: DotTone;
  size?: number;
}) {
  const opacity = createAnimatedValue(1);
  let wasPulsing = false;

  effect(() => {
    const shouldPulse = !!props.active && !reduceMotion();
    if (!shouldPulse) {
      if (wasPulsing) {
        wasPulsing = false;
        void opacity.stop();
        opacity.set(1);
      }
      return;
    }
    wasPulsing = true;
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, {
          toValue: 0.3,
          duration: 700,
          easing: Easing.inOut(Easing.sin),
        }),
        Animated.timing(opacity, {
          toValue: 1,
          duration: 700,
          easing: Easing.inOut(Easing.sin),
        }),
      ]),
    );
    loop.start();
    cleanup(() => {
      loop.stop();
      opacity.set(1);
      wasPulsing = false;
    });
  });

  const dim = () => props.size ?? 6;
  const tone = () => props.tone ?? "primary";

  return (
    <View
      accessibilityElementsHidden
      class={`rounded-full ${DOT_CLASSES[tone()]}`}
      style={{
        width: dim(),
        height: dim(),
        opacity,
      }}
    />
  );
}

/** Compact context-usage progress bar using theme tokens. */
export function ProgressBar(props: { percent: number; tone?: "primary" | "warning" | "danger" }) {
  const clamped = () => Math.max(0, Math.min(100, props.percent));
  const fillClass = () => {
    const t = props.tone ?? "primary";
    if (t === "danger") return "bg-destructive";
    if (t === "warning") return "bg-warning";
    return "bg-foreground";
  };

  return (
    <View class="h-1 w-full overflow-hidden rounded-full bg-muted">
      <View
        class={`h-full rounded-full ${fillClass()}`}
        style={{ width: `${clamped()}%` }}
      />
    </View>
  );
}
