// Single import surface for the web shell's visual tokens. These re-export the
// desktop's own lane design tokens so the browser chrome and launch surfaces
// resolve against the exact same `[data-theme]` CSS variables as the app it
// wraps — no separate palette to drift.
export {
  COLORS,
  SANS_FONT,
  MONO_FONT,
  cardStyle,
  recessedStyle,
  outlineButton,
  primaryButton,
  dangerButton,
} from "../../components/lanes/laneDesignTokens";
