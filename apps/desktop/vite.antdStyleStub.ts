/**
 * Minimal stub for `antd-style` in Vite production builds.
 *
 * The app never mounts `antd-style`'s ThemeProvider; only `@lobehub/icons`'s
 * `IconAvatar` imports `useThemeMode()` (which always reads the default context
 * `{ isDarkMode: false }`). Aliasing `antd-style` here drops ~1,800 unused
 * `@ant-design/cssinjs` and `@rc-component/*` modules from both desktop and
 * webclient builds with identical runtime behavior.
 */
const DEFAULT_THEME_MODE = {
  appearance: "light" as const,
  isDarkMode: false,
  themeMode: "light" as const,
  browserPrefers: "light" as const,
  setAppearance() {},
  setThemeMode() {},
};

export function useThemeMode() {
  return DEFAULT_THEME_MODE;
}
