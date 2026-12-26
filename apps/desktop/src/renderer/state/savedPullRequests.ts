import type { CloudLaneOverview, CloudLanePr } from "../../../../account-directory/src/cloud/contract";
import type { GitHubPrListItem, GithubDirectPull } from "../../shared/types";
import { syntheticGithubPrId, type PrState, type PrSummary } from "../../shared/types/prs";

/**
 * Pull request rows of lanes whose computer can't answer: from the account's
 * project overview (`cloudSavedChatsSync.ts`) and from this device's disk
 * (`crossMachineLaneMemory.ts`). They are bookmarks (`unmapped`): the computer
 * holds the real rows, so nothing may read or change one by its id. Checks and
 * reviews are never saved: they are wrong a minute later.
 */

type PrLinks = Partial<Pick<PrSummary, "chatSessionIds" | "crossLaneChatSessionIds" | "dismissedChatSessionIds">>;
type PrFacts = Pick<PrSummary, "laneId" | "projectId" | "repoOwner" | "repoName" | "githubPrNumber" | "title" | "state" | "headBranch" | "baseBranch" | "updatedAt"> & PrLinks;

/** What the disk copy keeps of a row: `decodeDiskPr` rebuilds the rest. */
export function diskPrFacts(pr: PrFacts): PrFacts {
  const { laneId, projectId, repoOwner, repoName, githubPrNumber, title, state, headBranch, baseBranch, updatedAt } = pr;
  return { laneId, projectId, repoOwner, repoName, githubPrNumber, title, state, headBranch, baseBranch, updatedAt, ...linksOf(pr) };
}

/** The chat links a row has; a list with nothing in it is left out. */
function linksOf(facts: PrLinks): PrLinks {
  return {
    ...(facts.chatSessionIds?.length ? { chatSessionIds: facts.chatSessionIds } : {}),
    ...(facts.crossLaneChatSessionIds?.length ? { crossLaneChatSessionIds: facts.crossLaneChatSessionIds } : {}),
    ...(facts.dismissedChatSessionIds?.length ? { dismissedChatSessionIds: facts.dismissedChatSessionIds } : {}),
  };
}

/** The one shape of a bookmark. `savedAt`: when its computer saved it, when known. */
function prBookmark(facts: PrFacts, savedAt: string | null): PrSummary {
  const { repoOwner, repoName, githubPrNumber } = facts;
  return {
    id: syntheticGithubPrId({ repoOwner, repoName, githubPrNumber }),
    unmapped: true,
    laneId: facts.laneId,
    projectId: facts.projectId,
    repoOwner,
    repoName,
    githubPrNumber,
    githubUrl: `https://github.com/${repoOwner}/${repoName}/pull/${githubPrNumber}`,
    githubNodeId: null,
    title: facts.title,
    state: facts.state,
    baseBranch: facts.baseBranch,
    headBranch: facts.headBranch,
    checksStatus: "none",
    reviewStatus: "none",
    additions: 0,
    deletions: 0,
    lastSyncedAt: savedAt,
    createdAt: facts.updatedAt,
    updatedAt: facts.updatedAt,
    ...linksOf(facts),
  };
}

type PrIdentity = Pick<PrSummary, "repoOwner" | "repoName" | "githubPrNumber">;

/** Whether two rows are the same pull request on GitHub, whatever their row ids. */
export function samePullRequest(a: PrIdentity, b: PrIdentity): boolean {
  return a.githubPrNumber === b.githubPrNumber
    && a.repoOwner.toLowerCase() === b.repoOwner.toLowerCase()
    && a.repoName.toLowerCase() === b.repoName.toLowerCase();
}

/** A bookmark's key in a list: two lanes can name one pull request, with the same row id. */
export function prRowKey(pr: Pick<PrSummary, "id" | "laneId">): string {
  return `${pr.laneId}\u0000${pr.id}`;
}

/** One pull request the account names, over the row this window already has of it. */
function savedLanePr(laneId: string, pr: CloudLanePr, known: PrSummary | undefined, projectId: string, savedAt: string | null): PrSummary {
  // The account hears of a merge while the computer sleeps, and this window can
  // have read a later state live or from GitHub: the later one shows. A merge is
  // final. A record with no time (the lane index) never beats one that has a time.
  const knownIsNewer = known != null && Date.parse(known.updatedAt) > (pr.updatedAt ?? 0);
  // Only the computer's own save knows titles, base branches and chat links. Its
  // word on the links is whole: one it no longer names was removed. The Upstream
  // task and the lane index know none, so what this window has stays.
  const savedByComputer = pr.title != null || pr.baseBranch != null;
  const links: PrLinks | undefined = savedByComputer ? pr : known;
  const facts: PrFacts = {
    laneId,
    projectId,
    repoOwner: pr.repoOwner,
    repoName: pr.repoName,
    githubPrNumber: pr.number,
    title: (knownIsNewer ? null : pr.title) ?? known?.title ?? `Pull request #${pr.number}`,
    state: pr.state === "merged" || known?.state === "merged"
      ? "merged"
      : (knownIsNewer ? null : pr.state) ?? known?.state ?? "open",
    headBranch: pr.headBranch ?? known?.headBranch ?? "",
    baseBranch: pr.baseBranch ?? known?.baseBranch ?? "",
    updatedAt: knownIsNewer || pr.updatedAt == null ? known?.updatedAt ?? "" : new Date(pr.updatedAt).toISOString(),
    // Named even when there are none: spread over a known row, they take its old ones away.
    chatSessionIds: links?.chatSessionIds,
    crossLaneChatSessionIds: links?.crossLaneChatSessionIds,
    dismissedChatSessionIds: links?.dismissedChatSessionIds,
  };
  // A row this window read live keeps its row id, so the PRs tab still ties it
  // to its lane.
  return known && !known.unmapped
    ? { ...known, ...facts, projectId: known.projectId }
    : prBookmark(facts, savedAt);
}

/**
 * The pull request rows of a resting lane: what the account says, over the rows
 * this window has. A row read live that the account does not name stays; a
 * bookmark it no longer names leaves. An older server names none (`prs`
 * absent): nothing changes.
 */
export function savedLanePrs(
  lane: Pick<CloudLaneOverview, "laneId" | "prs">,
  previous: readonly PrSummary[],
  context: { projectId: string; savedAt: string | null },
): PrSummary[] {
  const known = previous.filter((pr) => pr.laneId === lane.laneId).map((pr) => restingPr(pr, null));
  if (!lane.prs) return known;
  const rows = lane.prs.map((pr) => {
    const identity = { repoOwner: pr.repoOwner, repoName: pr.repoName, githubPrNumber: pr.number };
    return savedLanePr(lane.laneId, pr, known.find((row) => samePullRequest(row, identity)), context.projectId, context.savedAt);
  });
  return [...rows, ...known.filter((row) => !row.unmapped && !rows.some((next) => samePullRequest(next, row)))];
}

/* ---- The disk copy ---- */

/** Pull requests kept per machine on disk. */
const MAX_DISK_PRS_PER_MACHINE = 100;

/**
 * A machine's pull requests as the disk copy keeps them: those of its saved
 * lanes, the newest first when there are too many. No save time: a live row's
 * changes at each sync, and that alone must not write the disk.
 */
export function diskPrs(prs: readonly PrSummary[], laneIds: ReadonlySet<string>): PrSummary[] {
  const ofLanes = prs.filter((pr) => laneIds.has(pr.laneId));
  const kept = ofLanes.length > MAX_DISK_PRS_PER_MACHINE
    ? [...ofLanes].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, MAX_DISK_PRS_PER_MACHINE)
    : ofLanes;
  return kept.map((pr) => prBookmark(pr, null));
}

const PR_STATES: ReadonlySet<unknown> = new Set<PrState>(["draft", "open", "merged", "closed"]);
const stringsOf = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : []);
const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

/** A row of the disk copy, or null when it is not one (a damaged copy). Always rebuilt as a bookmark. */
export function decodeDiskPr(value: unknown): PrSummary | null {
  if (typeof value !== "object" || value === null) return null;
  const row = value as Record<string, unknown>;
  const laneId = textOf(row.laneId);
  const repoOwner = textOf(row.repoOwner);
  const repoName = textOf(row.repoName);
  const number = row.githubPrNumber;
  if (!laneId || !repoOwner || !repoName || !PR_STATES.has(row.state)) return null;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0) return null;
  return prBookmark({
    laneId,
    projectId: textOf(row.projectId),
    repoOwner,
    repoName,
    githubPrNumber: number,
    title: textOf(row.title),
    state: row.state as PrState,
    headBranch: textOf(row.headBranch),
    baseBranch: textOf(row.baseBranch),
    updatedAt: textOf(row.updatedAt),
    chatSessionIds: stringsOf(row.chatSessionIds),
    crossLaneChatSessionIds: stringsOf(row.crossLaneChatSessionIds),
    dismissedChatSessionIds: stringsOf(row.dismissedChatSessionIds),
  }, null);
}

/* ---- What GitHub says now ---- */

export function githubPullState(pull: Pick<GithubDirectPull, "state" | "merged" | "draft">): PrState {
  if (pull.merged) return "merged";
  if (pull.state === "closed") return "closed";
  return pull.draft ? "draft" : "open";
}

/** What GitHub said of a pull request, and when it last changed there. */
type GithubWord = Pick<PrSummary, "state" | "title" | "updatedAt">;

/**
 * `pr` with GitHub's word on top, unless the row is the later one: a machine's
 * list and a stored answer can both be from before it. A merge is final, and a
 * closed pull request is open again only by a word that is surely later.
 */
function withGithubWord(pr: PrSummary, word: GithubWord): PrSummary {
  // Not a number when either time is unknown.
  const later = Date.parse(word.updatedAt) - Date.parse(pr.updatedAt);
  if (word.state === "merged" ? pr.state === "merged" && later < 0 : pr.state === "merged" || later < 0) return pr;
  if (pr.state === "closed" && (word.state === "open" || word.state === "draft") && !(later > 0)) return pr;
  const next = { state: word.state, title: word.title || pr.title, updatedAt: word.updatedAt || pr.updatedAt };
  return next.state === pr.state && next.title === pr.title && next.updatedAt === pr.updatedAt ? pr : { ...pr, ...next };
}

/** `pr` with a machine's list row of the same pull request on top. */
export function withListedPr(pr: PrSummary, listed: GitHubPrListItem): PrSummary {
  return withGithubWord(pr, { state: listed.isDraft && listed.state === "open" ? "draft" : listed.state, title: listed.title, updatedAt: listed.updatedAt });
}

/** `pr` with GitHub's own answer for that number on top. */
export function withGithubPull(pr: PrSummary, pull: GithubDirectPull): PrSummary {
  return withGithubWord(pr, { state: githubPullState(pull), title: pull.title, updatedAt: pull.updatedAt ?? "" });
}

/**
 * A row whose computer rests, with GitHub's own answer on top when there is
 * one. It shows no checks: the ones from before the sleep say nothing now.
 */
export function restingPr(pr: PrSummary, pull: GithubDirectPull | null): PrSummary {
  const rested: PrSummary = pr.checksStatus === "none" ? pr : { ...pr, checksStatus: "none", checksReason: null, checksMissingRequired: null };
  if (!pull) return rested;
  return { ...withGithubPull(rested, pull), headBranch: pull.headRef || pr.headBranch, baseBranch: pull.baseRef || pr.baseBranch };
}
