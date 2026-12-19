import { Easing, LayoutAnimation, reduceMotion } from "nsh";

/**
 * Motion tokens (DESIGN.md §5), after Eta: color changes are 60ms linear, presses do not scale,
 * popups only fade and scale, and what opens on screen uses the opening curve
 * `cubic-bezier(.32,.72,0,1)`.
 */
export const MOTION = {
  /** Hover and press washes, border color on focus. */
  instant: 60,
  /** A popup going away, a glyph swapping. */
  fast: 160,
  /** A popup coming in, a fold, a chevron turning. */
  base: 240,
  /** A message coming in. */
  slow: 240,
  distanceSm: 4,
  distanceMd: 8,
  distanceLg: 16,
  /** How much smaller a popup starts than it ends. */
  popupScale: 0.96,
  revealSpring: {
    stiffness: 420,
    damping: 40,
    mass: 1,
  },
  open: Easing.bezier(0.32, 0.72, 0, 1),
  close: Easing.bezier(0.32, 0, 0.67, 0),
  enterEase: Easing.bezier(0.32, 0.72, 0, 1),
  moveEase: Easing.inOut(Easing.cubic),
} as const;

/** Shared transition classes, so every control answers the pointer the same way. */
export const MOTION_CLASSES = {
  hoverWash: "transition-colors duration-60 ease-linear motion-reduce:transition-none",
  buttonPress: "transition-colors duration-60 ease-linear motion-reduce:transition-none",
  iconPress: "transition-colors duration-60 ease-linear motion-reduce:transition-none",
  popupTransition: "transition duration-240 ease-out motion-reduce:transition-none",
  popupStarting: "opacity-0 scale-[0.96] motion-reduce:opacity-100 motion-reduce:scale-100",
  popupEnding:
    "opacity-0 scale-[0.96] duration-160 ease-in motion-reduce:opacity-100 motion-reduce:scale-100",
  chevronRotate: "transition-transform duration-160 ease-out motion-reduce:transition-none",
} as const;

/** A native layout change that fades what comes and goes, unless less motion is asked for. */
export function animateLayout(duration = MOTION.base): void {
  if (reduceMotion()) return;
  LayoutAnimation.configureNext(LayoutAnimation.create(duration, "easeInEaseOut", "opacity"));
}
