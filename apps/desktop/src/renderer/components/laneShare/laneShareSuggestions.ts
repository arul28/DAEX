import React from "react";
import type { OpenProjectBinding } from "../../../shared/types";
import type { LaneShareGivenEntry } from "../../../shared/types/laneShare";
import { laneShareDisplayName } from "../../../shared/laneShareRights";
import { logRendererDebugEvent } from "../../lib/debugLog";
import { useAccountStatus } from "../../lib/account";

/**
 * Who the Add field suggests: people this account shared with before (any
 * lane, any computer) and the GitHub collaborators of the lane's repository.
 * A GitHub pick makes an invite bound to that GitHub account; nothing here
 * says whether that person has a DAEX account.
 */

export type LaneShareSuggestion =
  | { kind: "email"; key: string; email: string; label: string; hint: string; seed: string }
  | { kind: "github"; key: string; id: string; login: string; label: string; hint: string; seed: string; avatarUrl: string | null };

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const RECENT_TTL_MS = 5 * 60_000;
const COLLABORATORS_TTL_MS = 10 * 60_000;
const MAX_SHOWN = 6;

type Recent = { email: string; label: string | null; at: number };
/** Per account: people one account shared with never show to another signed in after it. */
let recentCache: { account: string; at: number; people: Recent[] } | null = null;
let recentLoad: { account: string; token: symbol; load: Promise<Recent[]> } | null = null;
const collaboratorCache = new Map<string, { at: number; people: Array<{ id: string; login: string; avatarUrl: string | null }> }>();
const collaboratorLoads = new Map<string, Promise<Array<{ id: string; login: string; avatarUrl: string | null }>>>();

const cachedRecent = (account: string): Recent[] => (recentCache?.account === account ? recentCache.people : []);

async function loadRecent(account: string): Promise<Recent[]> {
  if (recentCache?.account === account && Date.now() - recentCache.at < RECENT_TTL_MS) return recentCache.people;
  if (recentLoad?.account === account) return recentLoad.load;
  const token = Symbol("recent");
  const load = (async () => {
    try {
      const given = await window.ade.laneShareGuest.listGiven();
      const byEmail = new Map<string, Recent>();
      for (const entry of given) {
        const email = entry.receiverEmail?.trim().toLowerCase();
        if (!email || !EMAIL_PATTERN.test(email)) continue;
        const at = entry.acceptedAt ?? entry.createdAt ?? 0;
        const known = byEmail.get(email);
        if (!known || known.at < at) byEmail.set(email, { email, label: laneShareDisplayName(entry.receiverLabel ?? null) ?? known?.label ?? null, at });
      }
      const people = [...byEmail.values()].sort((a, b) => b.at - a.at);
      recentCache = { account, at: Date.now(), people };
      return people;
    } catch (error) {
      logRendererDebugEvent("lane_share.recent_people_failed", { error: error instanceof Error ? error.message : String(error) });
      return cachedRecent(account);
    } finally {
      if (recentLoad?.account === account && recentLoad.token === token) recentLoad = null;
    }
  })();
  recentLoad = { account, token, load };
  return load;
}

async function loadCollaborators(pin: OpenProjectBinding): Promise<Array<{ id: string; login: string; avatarUrl: string | null }>> {
  const cached = collaboratorCache.get(pin.key);
  if (cached && Date.now() - cached.at < COLLABORATORS_TTL_MS) return cached.people;
  const running = collaboratorLoads.get(pin.key);
  if (running) return running;
  const load = (async () => {
    try {
      const repo = await window.ade.github.detectRepo(pin);
      if (!repo) return [];
      const rows = await window.ade.github.listRepoCollaborators({ owner: repo.owner, name: repo.name }, pin);
      const people = rows.flatMap((row) => {
        const id = typeof row.id === "number" && Number.isSafeInteger(row.id) ? String(row.id) : null;
        if (!id || !row.login) return [];
        return [{ id, login: row.login, avatarUrl: row.avatar_url ?? row.avatarUrl ?? null }];
      });
      collaboratorCache.set(pin.key, { at: Date.now(), people });
      return people;
    } catch (error) {
      // Not a GitHub repository, GitHub not connected, or no access to its collaborators: only addresses then.
      logRendererDebugEvent("lane_share.collaborators_failed", { error: error instanceof Error ? error.message : String(error) });
      return cached?.people ?? [];
    } finally {
      collaboratorLoads.delete(pin.key);
    }
  })();
  collaboratorLoads.set(pin.key, load);
  return load;
}

export function useLaneSharePeopleSuggestions(args: {
  pin: OpenProjectBinding | null;
  query: string;
  /** People who already have access: never suggested. */
  exclude: readonly LaneShareGivenEntry[];
}): LaneShareSuggestion[] {
  const { status: accountStatus } = useAccountStatus();
  const account = accountStatus.signedIn ? accountStatus.userId : null;
  const [recent, setRecent] = React.useState<Recent[]>(() => (account ? cachedRecent(account) : []));
  const [collaborators, setCollaborators] = React.useState<Array<{ id: string; login: string; avatarUrl: string | null }>>(
    () => (args.pin ? collaboratorCache.get(args.pin.key)?.people ?? [] : []),
  );
  const pinKey = args.pin?.key ?? null;
  React.useEffect(() => {
    let live = true;
    // Another account signed in: the last one's people go at once.
    setRecent(account ? cachedRecent(account) : []);
    if (account) void loadRecent(account).then((people) => { if (live) setRecent(people); });
    if (args.pin) void loadCollaborators(args.pin).then((people) => { if (live) setCollaborators(people); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pinKey, account]);

  const { query, exclude } = args;
  return React.useMemo(() => {
    const q = query.trim().replace(/^@/, "").toLowerCase();
    const takenEmails = new Set(exclude.map((entry) => entry.receiverEmail?.toLowerCase()).filter(Boolean));
    const takenLogins = new Set(exclude.map((entry) => entry.receiverGithubLogin?.toLowerCase()).filter(Boolean));
    const out: LaneShareSuggestion[] = [];
    const typedEmail = query.trim();
    if (EMAIL_PATTERN.test(typedEmail) && !takenEmails.has(typedEmail.toLowerCase())) {
      const known = recent.find((person) => person.email === typedEmail.toLowerCase());
      out.push({ kind: "email", key: `typed:${typedEmail}`, email: typedEmail, label: known?.label ?? typedEmail, hint: known?.label ? typedEmail : "Invite by email", seed: typedEmail.toLowerCase() });
    }
    for (const person of recent) {
      if (takenEmails.has(person.email) || out.some((item) => item.kind === "email" && item.email.toLowerCase() === person.email)) continue;
      if (q && !person.email.includes(q) && !(person.label ?? "").toLowerCase().includes(q)) continue;
      out.push({ kind: "email", key: `recent:${person.email}`, email: person.email, label: person.label ?? person.email, hint: person.label ? person.email : "Shared with before", seed: person.email });
    }
    const githubStart = out.length;
    for (const person of collaborators) {
      const login = person.login.toLowerCase();
      if (takenLogins.has(login)) continue;
      if (q && !login.includes(q)) continue;
      out.push({ kind: "github", key: `github:${person.id}`, id: person.id, login: person.login, label: `@${person.login}`, hint: "Collaborator on this repository", seed: login, avatarUrl: person.avatarUrl });
    }
    // Both kinds stay visible when there are many: half each, at most.
    const emails = out.slice(0, githubStart);
    const github = out.slice(githubStart);
    const half = Math.ceil(MAX_SHOWN / 2);
    const emailCount = Math.min(emails.length, Math.max(half, MAX_SHOWN - github.length));
    return [...emails.slice(0, emailCount), ...github.slice(0, MAX_SHOWN - emailCount)];
  }, [collaborators, exclude, query, recent]);
}
