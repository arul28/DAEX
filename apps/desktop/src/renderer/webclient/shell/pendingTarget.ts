import type { DeeplinkTarget } from "../../../shared/deeplinks";
import {
  isUpstreamRoute,
  UPSTREAM_ADD_ROUTE,
  UPSTREAM_ROUTE,
  UPSTREAM_TASKS_ROUTE,
  upstreamChatOfRoute,
  upstreamIssueOfRoute,
} from "../../../shared/upstreamRoutes";
import { isVerifyRoute, VERIFY_ROUTE, verifyRouteOf, verifyTabOf, verifyTargetOfRoute } from "../../../shared/verify/verifyRoutes";
import { SETTINGS_PROJECT_PARAM, isAccountProjectId } from "../../../shared/settingsLinkParams";
import { createLinkStash } from "./linkStash";

// The link a visitor arrived with, held across sign-in and the welcome page.
//
// It lives in localStorage with a short TTL (`linkStash.ts` says why), so an
// abandoned link never hijacks a later, unrelated visit.

const PENDING_TARGET_KEY = "ade-web:pending-target";
export const PENDING_TARGET_TTL_MS = 10 * 60_000;
/**
 * How long a call link may wait for a sign-in or a project before it opens its
 * chat or Scout without calling: by then nobody expects the microphone to open.
 */
export const PENDING_CALL_TTL_MS = 60_000;

/** The held link as it may open now, `ageMs` after the person followed it. */
export function pendingTargetAtAge(target: DeeplinkTarget, ageMs: number): DeeplinkTarget {
  if (target.kind !== "call" || ageMs <= PENDING_CALL_TTL_MS) return target;
  if (target.targetKind === "bot") return { kind: "bot", botId: target.botId };
  const { targetKind: _call, ...chat } = target;
  return { ...chat, kind: "session" };
}

/**
 * Strips `call=1` from a resolved web route if the original call link has
 * crossed `PENDING_CALL_TTL_MS` while waiting on sign-in or project resolution.
 */
export function stripExpiredCallParam(
  path: string,
  savedAtMs: number | null,
  nowMs = Date.now(),
): { path: string; expired: boolean } {
  if (savedAtMs == null || nowMs - savedAtMs <= PENDING_CALL_TTL_MS) {
    return { path, expired: false };
  }
  const hashIndex = path.indexOf("#");
  const withoutHash = hashIndex >= 0 ? path.slice(0, hashIndex) : path;
  const hash = hashIndex >= 0 ? path.slice(hashIndex) : "";
  const queryIndex = withoutHash.indexOf("?");
  if (queryIndex < 0) return { path, expired: false };
  const params = new URLSearchParams(withoutHash.slice(queryIndex + 1));
  if (params.get("call") !== "1") return { path, expired: false };
  params.delete("call");
  const nextQuery = params.toString();
  const basePath = withoutHash.slice(0, queryIndex);
  return {
    path: `${basePath}${nextQuery ? `?${nextQuery}` : ""}${hash}`,
    expired: true,
  };
}

const stash = createLinkStash<DeeplinkTarget>({
  key: PENDING_TARGET_KEY,
  ttlMs: PENDING_TARGET_TTL_MS,
  legacyField: "target",
  parse: (value, ageMs) => (value && typeof value === "object" && typeof (value as { kind?: unknown }).kind === "string"
    ? pendingTargetAtAge(value as DeeplinkTarget, ageMs)
    : null),
});

/**
 * The shape of a Settings tab id and of a card's anchor (`settingsManifest.ts`,
 * too large for the signed-out page): short lowercase words, each with at most
 * one digit at its end (`add-mcp-context7`). A key or a token does not fit.
 */
const SETTINGS_SLUG = /^[a-z]{1,20}\d?(?:-[a-z]{1,20}\d?)*$/;
const SETTINGS_SLUG_MAX = 48;

function settingsSlug(value: string | null): string | null {
  return value && value.length <= SETTINGS_SLUG_MAX && SETTINGS_SLUG.test(value) ? value : null;
}

/**
 * The page of the app `address` names, when it is one that needs no project
 * and has no deeplink target: Upstream, Verify, Settings, the Scouts list or Activity.
 * Null for any other address.
 *
 * Only known routes pass, with the Settings tab, card and project as the only
 * values. So the answer is always a path of this app, and an OAuth code, a
 * token or an invite in the address does not reach storage.
 */
export function pendingPageOf(address: string): string | null {
  let url: URL;
  try {
    url = new URL(address, "https://web-shell.invalid");
  } catch {
    return null;
  }
  const pathname = url.pathname.replace(/\/+$/, "");
  if (isUpstreamRoute(pathname)) {
    const known = pathname === UPSTREAM_TASKS_ROUTE || pathname === UPSTREAM_ADD_ROUTE
      || upstreamIssueOfRoute(pathname) || upstreamChatOfRoute(pathname);
    return known ? pathname : UPSTREAM_ROUTE;
  }
  if (isVerifyRoute(pathname)) {
    const known = verifyTargetOfRoute(pathname);
    const tab = known && verifyTabOf(known, url.searchParams);
    return known ? `${verifyRouteOf(known)}${tab ? `?tab=${tab}` : ""}` : VERIFY_ROUTE;
  }
  switch (pathname) {
    case "/settings": {
      const tab = settingsSlug(url.searchParams.get("tab"));
      const anchor = settingsSlug(url.hash.slice(1));
      const project = tab === "projects" ? url.searchParams.get(SETTINGS_PROJECT_PARAM) : null;
      const opened = isAccountProjectId(project) ? `&${SETTINGS_PROJECT_PARAM}=${project}` : "";
      return `/settings${tab ? `?tab=${tab}${opened}` : ""}${anchor ? `#${anchor}` : ""}`;
    }
    case "/bots":
      return "/bots";
    case "/activity":
    case "/attention":
      return "/activity";
    default:
      return null;
  }
}

const pendingPage = createLinkStash<string>({
  // The first name of the key: a page saved just before a deploy still opens.
  key: "ade-web:pending-upstream-page",
  ttlMs: PENDING_TARGET_TTL_MS,
  parse: (value) => (typeof value === "string" ? pendingPageOf(value) : null),
});

/** Keeps this link and forgets the one before it, a page too. */
export function stashPendingTarget(target: DeeplinkTarget | null, nowMs = Date.now()): void {
  pendingPage.remove();
  try {
    // Links stashed before the move to localStorage must not resurface later.
    sessionStorage.removeItem(PENDING_TARGET_KEY);
  } catch {
    // A private browser may deny session storage.
  }
  if (target) stash.write(target, nowMs);
  else stash.remove();
}

export function readPendingTarget(nowMs = Date.now()): DeeplinkTarget | null {
  return stash.read(nowMs);
}

/** When the kept link was opened. Null with none kept. */
export function pendingTargetSavedAtMs(): number | null {
  return stash.savedAtMs();
}

/** Keeps the page a signed-out visitor asked for, and forgets the link before it. */
export function stashPendingPage(address: string, nowMs = Date.now()): void {
  stashPendingTarget(null);
  const page = pendingPageOf(address);
  if (page) pendingPage.write(page, nowMs);
}

/**
 * Forgets the kept link, a target or a page, unless it was saved after `atMs`.
 * All tabs share the storage: a newer link belongs to another tab.
 */
export function forgetPendingLinkSavedBy(atMs: number): void {
  const savedAtMs = stash.savedAtMs() ?? pendingPage.savedAtMs();
  if (savedAtMs === null || savedAtMs <= atMs) stashPendingTarget(null);
}

export function readPendingPage(nowMs = Date.now()): string | null {
  return pendingPage.read(nowMs);
}
