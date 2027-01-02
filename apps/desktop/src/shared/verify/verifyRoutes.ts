/**
 * DAEX Verify's routes: `/verify` (the page), `/verify/repo/:owner/:repo` (one repository),
 * `/verify/run/:runId` (one review), and `…/chat/:sessionId` (an agent's chat of that review).
 *
 * A Verify chat is never a Work chat. Its row names its run (`verifyRunId`), so a click on
 * one, from a list, a notification or a link, asks `verifyChatRouteOf` first.
 *
 * Links (`type=verify`) are in `shared/deeplinks.ts`. This file imports nothing, so the website
 * reads a link with the same rules.
 */

export const VERIFY_ROUTE = "/verify";

export type VerifyRepoRef = { owner: string; repo: string };
/** The tabs of a repository's settings, the first one shown when none is named. */
export const VERIFY_REPO_TABS = ["rules", "compute", "app", "memory"] as const;
export type VerifyRepoTab = (typeof VERIFY_REPO_TABS)[number];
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

/** The tab a target's `?tab=` names, kept when the web app opens that address again. */
export function verifyTabOf(target: VerifyTarget, params: URLSearchParams): VerifyRepoTab | null {
  return target.kind === "repo" ? VERIFY_REPO_TABS.find((entry) => entry === params.get("tab")) ?? null : null;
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

/** What the parameters of a `type=verify` link name, or null for parameters no page has. `repo` and `pr` beside a `run` say nothing more. */
export function verifyTargetOfParams(params: URLSearchParams): VerifyTarget | null {
  const [repo, run, session] = ["repo", "run", "session"].map((key) => params.get(key)?.trim());
  if (run) return verifyTargetOfRoute(session ? `${VERIFY_ROUTE}/run/${run}/chat/${session}` : `${VERIFY_ROUTE}/run/${run}`);
  return verifyTargetOfRoute(repo ? `${VERIFY_ROUTE}/repo/${repo}` : VERIFY_ROUTE);
}
