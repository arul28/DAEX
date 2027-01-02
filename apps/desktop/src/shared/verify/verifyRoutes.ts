/**
 * DAEX Verify's routes: `/verify` (the page), `/verify/repo/:owner/:repo` (one repository),
 * `/verify/run/:runId` (one review), and `…/chat/:sessionId` (an agent's chat of that review).
 *
 * A Verify chat is never a Work chat. Its row names its run (`verifyRunId`), so a click on
 * one, from a list, a notification or a link, asks `verifyChatRouteOf` first.
 */
import { ADE_DEEPLINK_HTTPS_BASE_URL, ADE_DEEPLINK_HTTPS_PATH, isAdeDeeplinkHttpsHost } from "../deeplinks";

export const VERIFY_ROUTE = "/verify";

export type VerifyRepoRef = { owner: string; repo: string };
export type VerifyChatRef = { runId: string; sessionId: string };
/** What a Verify route or link names. */
export type VerifyTarget =
  | { kind: "home" }
  | ({ kind: "repo" } & VerifyRepoRef)
  | { kind: "run"; runId: string }
  | ({ kind: "chat" } & VerifyChatRef);

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,38})$/;
const NAME = /^[A-Za-z0-9._-]{1,100}$/;
const ID = /^[A-Za-z0-9_-]{1,80}$/;

/** `owner/name` as its two parts, or null for anything GitHub would not accept. */
export function verifyRepoRefOf(fullName: string): VerifyRepoRef | null {
  const [owner = "", repo = "", ...rest] = fullName.split("/");
  return !rest.length && OWNER.test(owner) && NAME.test(repo) && repo !== "." && repo !== ".." ? { owner, repo } : null;
}

export function isVerifyRoute(pathname: string): boolean {
  return pathname === VERIFY_ROUTE || pathname.startsWith(`${VERIFY_ROUTE}/`);
}

export const verifyRepoRoute = ({ owner, repo }: VerifyRepoRef): string => `${VERIFY_ROUTE}/repo/${owner}/${repo}`;
export const verifyRunRoute = (runId: string): string => `${VERIFY_ROUTE}/run/${encodeURIComponent(runId)}`;
export const verifyChatRoute = ({ runId, sessionId }: VerifyChatRef): string => `${verifyRunRoute(runId)}/chat/${encodeURIComponent(sessionId)}`;

export function verifyRouteOf(target: VerifyTarget): string {
  return target.kind === "home" ? VERIFY_ROUTE
    : target.kind === "repo" ? verifyRepoRoute(target)
      : target.kind === "run" ? verifyRunRoute(target.runId)
        : verifyChatRoute(target);
}

/** What a route names, or null for a route that is not Verify's or names nothing. */
export function verifyTargetOfRoute(pathname: string): VerifyTarget | null {
  const [, root, kind, first, second, third, ...rest] = pathname.replace(/\/+$/, "").split("/");
  if (root !== "verify" || rest.length) return null;
  if (kind === undefined) return { kind: "home" };
  if (kind === "repo" && first && second && third === undefined) {
    const ref = verifyRepoRefOf(`${first}/${second}`);
    return ref && { kind: "repo", ...ref };
  }
  if (kind !== "run" || !first || !ID.test(first)) return null;
  if (second === undefined) return { kind: "run", runId: first };
  return second === "chat" && third && ID.test(third) ? { kind: "chat", runId: first, sessionId: third } : null;
}

/** Where a chat opens when it belongs to a Verify run, else null. */
export function verifyChatRouteOf(chat: { sessionId?: string | null; verifyRunId?: string | null }): string | null {
  return chat.verifyRunId && chat.sessionId ? verifyChatRoute({ runId: chat.verifyRunId, sessionId: chat.sessionId }) : null;
}

/** A web link to a Verify page (`/open?type=verify&…`): what a comment on GitHub carries. */
export function verifyDeeplink(target: VerifyTarget): string {
  const params = new URLSearchParams({ type: "verify" });
  if (target.kind === "repo") params.set("repo", `${target.owner}/${target.repo}`);
  if (target.kind === "run" || target.kind === "chat") params.set("run", target.runId);
  if (target.kind === "chat") params.set("session", target.sessionId);
  return `${ADE_DEEPLINK_HTTPS_BASE_URL}?${params.toString()}`;
}

/** What a `type=verify` link names, or null for any other link. */
export function verifyTargetOfDeeplink(raw: string): VerifyTarget | null {
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== "https:" || !isAdeDeeplinkHttpsHost(url.hostname) || url.pathname !== ADE_DEEPLINK_HTTPS_PATH || url.searchParams.get("type") !== "verify") return null;
  const [repo, run, session] = ["repo", "run", "session"].map((key) => url.searchParams.get(key));
  if (run) return verifyTargetOfRoute(session ? `${VERIFY_ROUTE}/run/${run}/chat/${session}` : `${VERIFY_ROUTE}/run/${run}`);
  return verifyTargetOfRoute(repo ? `${VERIFY_ROUTE}/repo/${repo}` : VERIFY_ROUTE);
}
