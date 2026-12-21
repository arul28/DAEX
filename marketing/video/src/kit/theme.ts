import { BRAND } from "./brand";

/**
 * The two looks a video can render in. `light` is the Passo-style clean
 * stage (DAEX in its built-in Catppuccin Latte theme, violet accent); `dark`
 * is daex.dev's own #0a0a0f. Captures are filmed per theme
 * (`THEME=light|dark node capture/run.mjs ...`).
 */
export type ThemeName = "light" | "dark";

export type VideoTheme = {
  name: ThemeName;
  bg: string;
  bgCenter: string;
  text: string;
  muted: string;
  accent: string;
  /** CSS filter that lifts a cutout off the stage. */
  shadow: string;
  cursorFill: string;
  cursorStroke: string;
  /** The wordmark letters are white PNGs; this filter paints them for the stage. */
  wordmarkFilter: string;
  tile: string;
  tileBorder: string;
};

export const THEMES: Record<ThemeName, VideoTheme> = {
  light: {
    name: "light",
    bg: "#eeedf3",
    bgCenter: "#fbfbfd",
    text: "#0d0b14",
    muted: "#6b6878",
    accent: BRAND.accent,
    shadow: "drop-shadow(0 22px 34px rgba(36, 24, 80, 0.13)) drop-shadow(0 3px 7px rgba(36, 24, 80, 0.08))",
    cursorFill: "#0b0b10",
    cursorStroke: "#ffffff",
    wordmarkFilter: "brightness(0) saturate(100%)",
    tile: "#ffffff",
    tileBorder: "rgba(20, 14, 40, 0.07)",
  },
  dark: {
    name: "dark",
    bg: BRAND.bg,
    bgCenter: "#16132a",
    text: "#f6f5fb",
    muted: "#9a97aa",
    accent: BRAND.violet,
    shadow: "drop-shadow(0 26px 40px rgba(0, 0, 0, 0.55)) drop-shadow(0 0 1px rgba(167, 139, 250, 0.35))",
    cursorFill: "#0b0b10",
    cursorStroke: "#ffffff",
    wordmarkFilter: "none",
    tile: "#17151f",
    tileBorder: "rgba(167, 139, 250, 0.16)",
  },
};
