import type { DeeplinkTarget } from "../../../shared/deeplinks";
import { isUpstreamRoute } from "../../../shared/upstreamRoutes";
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

/** A page of DAEX Upstream has no deeplink target: its address is the link. */
const upstreamPage = createLinkStash<string>({
  key: "ade-web:pending-upstream-page",
  ttlMs: PENDING_TARGET_TTL_MS,
  parse: (value) => (typeof value === "string" && isUpstreamRoute(value) ? value : null),
});

/** Keeps this link and forgets the one before it, an Upstream page too. */
export function stashPendingTarget(target: DeeplinkTarget | null, nowMs = Date.now()): void {
  upstreamPage.remove();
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

export function stashPendingUpstreamPage(path: string): void {
  stashPendingTarget(null);
  upstreamPage.write(path);
}

export function readPendingUpstreamPage(): string | null {
  return upstreamPage.read();
}
