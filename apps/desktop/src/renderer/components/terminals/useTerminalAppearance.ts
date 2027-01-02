import { useMemo } from "react";
import type { ITheme } from "@xterm/xterm";
import { DEFAULT_TERMINAL_PREFERENCES, selectEffectiveThemeId, useAppStore } from "../../state/appStore";
import { resolveTheme, resolveThemeById } from "../../../shared/theme";

const terminalThemes: Record<"light" | "dark", ITheme> = {
  light: {
    background: "#F2F0ED",
    foreground: "#1C1917",
    cursor: "#C22323",
    cursorAccent: "#FDFBF7",
    selectionBackground: "rgba(194, 35, 35, 0.16)"
  },
  dark: {
    background: "#0c0e16",
    foreground: "#EDEDED",
    cursor: "#F59E0B",
    cursorAccent: "#0c0e16",
    selectionBackground: "rgba(245, 158, 11, 0.26)"
  }
};

export function useTerminalAppearance() {
  const appTheme = useAppStore((s) => s.theme);
  const themeId = useAppStore(selectEffectiveThemeId);
  const customThemes = useAppStore((s) => s.customThemes);
  const terminalPreferences = useAppStore((s) => s.terminalPreferences);
  const termTheme = useMemo(() => {
    // The two stylesheet themes keep the hand-tuned terminal colours they have
    // always shipped. Every other theme — shipped extras, custom, imported —
    // paints the terminal from its own resolved ANSI palette, so a theme that
    // changes the app also changes the terminal inside it.
    if (themeId === "dark" || themeId === "light") {
      return terminalThemes[appTheme === "dark" ? "dark" : "light"];
    }
    return resolveTheme(resolveThemeById(themeId, customThemes)).terminal;
  }, [appTheme, themeId, customThemes]);
  const resolvedPreferences = useMemo(() => ({
    fontFamily: terminalPreferences?.fontFamily ?? DEFAULT_TERMINAL_PREFERENCES.fontFamily,
    fontSize: terminalPreferences?.fontSize ?? DEFAULT_TERMINAL_PREFERENCES.fontSize,
    lineHeight: terminalPreferences?.lineHeight ?? DEFAULT_TERMINAL_PREFERENCES.lineHeight,
    scrollback: terminalPreferences?.scrollback ?? DEFAULT_TERMINAL_PREFERENCES.scrollback,
  }), [terminalPreferences]);
  return { termTheme, resolvedPreferences };
}

/**
 * The compounded CSS `zoom` the terminal would otherwise inherit.
 *
 * The hosted client scales its whole UI with CSS zoom on <body>
 * (webclient/adapter/misc.ts via applyHostedWebZoom), which defaults to 1.1
 * at the "100%" setting. The body's layout box is inverse-sized so the zoomed
 * used size still fills one viewport.
 */
export function webZoomFactor(): number {
  if (typeof document === "undefined") return 1;
  const raw = document.documentElement?.style?.getPropertyValue("--ade-web-zoom-factor");
  const parsed = Number.parseFloat(raw ?? "");
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}
