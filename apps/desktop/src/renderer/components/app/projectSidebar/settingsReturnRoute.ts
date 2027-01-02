import { isCtoPathname } from "./projectSidebarTabs";

/**
 * Settings is a place you visit and leave. For each project this remembers
 * where you were before Settings (so the cog and the back button can return
 * you there) and the last Settings page + sub-page you used (across all
 * sections, including Providers, Machines, Integrations, Appearance, etc.) so
 * leaving Settings and coming back always lands right where you left off.
 *
 * Return routes are memory-only (a restart opens Work); the last Settings
 * route also persists in localStorage so reopening Settings from any entry
 * point (sidebar cog, top bar, command palette, standalone Settings) stays on
 * your last page.
 */

const DEFAULT_RETURN_ROUTE = "/work";
const LAST_SETTINGS_ROUTE_STORAGE_KEY = "ade:last-settings-route";
const ONE_SHOT_SETTINGS_PARAMS = ["add", "renew", "invite", "link"] as const;

const returnRouteByProject = new Map<string, string>();
const settingsRouteByProject = new Map<string, string>();
let lastGlobalSettingsRoute: string | null = null;

function routePathname(route: string): string {
  return route.split(/[?#]/, 1)[0] ?? "";
}

/** Canonical route-memory key for a project surface (`bindingKey`, else `local:<rootPath>`). */
export function projectRouteKey(bindingKey: string | null | undefined, projectRoot: string | null | undefined): string | null {
  if (bindingKey) return bindingKey;
  return projectRoot ? `local:${projectRoot}` : null;
}

export function isSettingsRoute(route: string): boolean {
  const pathname = routePathname(route);
  return pathname === "/settings" || pathname.startsWith("/settings/");
}

/**
 * Normalizes a Settings route for memory: strips one-shot action query params
 * (`add`, `renew`, `invite`, `link`) while preserving sub-page hashes (e.g.
 * `#github-connection`, `#ai-provider-antigravity`). Returns null for bare
 * `/settings` with no tab or sub-page so it never clobbers a remembered page.
 */
export function normalizeRememberedSettingsRoute(route: string): string | null {
  if (!route || !isSettingsRoute(route)) return null;
  try {
    const url = new URL(route, "http://settings.invalid");
    for (const key of ONE_SHOT_SETTINGS_PARAMS) url.searchParams.delete(key);
    // A disk warning targets this desktop for one visit. Ordinary visits use the saved copy.
    if (url.searchParams.get("tab") === "storage") url.searchParams.delete("machine");
    const search = url.searchParams.toString();
    const hash = url.hash;
    if (!search && !hash) return null;
    return `${url.pathname}${search ? `?${search}` : ""}${hash}`;
  } catch {
    return null;
  }
}

function readStoredGlobalSettingsRoute(): string | null {
  try {
    const raw = window.localStorage.getItem(LAST_SETTINGS_ROUTE_STORAGE_KEY);
    return raw ? normalizeRememberedSettingsRoute(raw) : null;
  } catch {
    return null;
  }
}

function writeStoredGlobalSettingsRoute(route: string): void {
  try {
    window.localStorage.setItem(LAST_SETTINGS_ROUTE_STORAGE_KEY, route);
  } catch {
    // localStorage can be unavailable in private/test environments.
  }
}

/** CTO and History cover the page underneath. They are not a place Settings returns to. */
function isOverlayRoute(route: string): boolean {
  const pathname = routePathname(route);
  return isCtoPathname(pathname) || pathname === "/history";
}

/** Remembers the active Settings page + sub-page (both per-project and globally). */
export function rememberSettingsRoute(route: string, projectKey?: string | null): void {
  const normalized = normalizeRememberedSettingsRoute(route);
  if (!normalized) return;
  if (projectKey) settingsRouteByProject.set(projectKey, normalized);
  lastGlobalSettingsRoute = normalized;
  writeStoredGlobalSettingsRoute(normalized);
}

/** Records the route on screen for a project. */
export function rememberProjectRoute(projectKey: string | null, route: string): void {
  if (!projectKey || !route || isOverlayRoute(route)) return;
  if (isSettingsRoute(route)) {
    rememberSettingsRoute(route, projectKey);
  } else {
    returnRouteByProject.set(projectKey, route);
  }
}

/** Where to go when you leave Settings. */
export function settingsReturnRoute(projectKey: string | null): string {
  return (projectKey && returnRouteByProject.get(projectKey)) || DEFAULT_RETURN_ROUTE;
}

/** The last Settings route used in this project, or globally across the app. */
export function lastSettingsRoute(projectKey: string | null = null): string | null {
  const perProject = projectKey ? settingsRouteByProject.get(projectKey) ?? null : null;
  if (perProject) return perProject;
  if (lastGlobalSettingsRoute) return lastGlobalSettingsRoute;
  const stored = readStoredGlobalSettingsRoute();
  if (stored) lastGlobalSettingsRoute = stored;
  return stored;
}

export function resetSettingsReturnRoutesForTest(): void {
  returnRouteByProject.clear();
  settingsRouteByProject.clear();
  lastGlobalSettingsRoute = null;
  try {
    window.localStorage.removeItem(LAST_SETTINGS_ROUTE_STORAGE_KEY);
  } catch {
    // ignore in non-browser tests
  }
}
