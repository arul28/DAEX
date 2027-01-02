/**
 * PR Watch / Ship: what a chat watching its pull request is told, and when.
 *
 * Watch wakes the chat once per change on the PR — a check failed, the checks
 * passed, someone commented or reviewed, the branch began conflicting, the PR
 * merged or closed. Ship is Watch plus standing instructions to take the PR
 * all the way to merged, and it holds its news until CI and the review bots
 * have both finished on the current head, so the agent fixes everything in one
 * push instead of reacting to half a signal.
 *
 * This module is pure: the main-process reactor reads GitHub, calls
 * {@link evaluatePrWatch}, delivers the wake, and only then records `next`.
 * Readiness stays with the agent — a wake is news, not a merge decision.
 */

import type { AdeCardPayload, AdeCardProgress, AdeCardRow } from "./adeCard";
import { classifyPrAuthor } from "./prBotIdentity";
import { isCiProducerCheck } from "./prChecksRollup";
import { isSessionMetaOnly } from "./sessionMetaEvents";
import type { PrCheck, PrChecksStatus, PrState } from "./types/prs";
import { cutTextAtCodePoint } from "./codePointText";

export type PrWatchMode = "watch" | "ship";

/** A wire `mode`: "watch", "ship", or empty for off. Anything else is refused, not read as off. */
export function parsePrWatchMode(value: unknown): PrWatchMode | null {
  const mode = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!mode || mode === "off") return null;
  if (mode === "watch" || mode === "ship") return mode;
  throw new Error(`Unknown PR watch mode "${String(value)}". Use watch, ship, or off.`);
}
export type PrWatchArmedBy = "user" | "agent";

/** Comment-only wakes in a row before the watch stops itself (a bot loop). */
export const PR_WATCH_COMMENT_ONLY_WAKE_LIMIT = 10;
/**
 * A PR GitHub keeps refusing (gone, or no longer visible to this account) for
 * this long ends the watch with a final wake. Outages, a laptop going offline
 * and rate limits never count: those watches carry on when GitHub is back.
 */
export const PR_WATCH_UNREADABLE_LIMIT_MS = 15 * 60_000;
/**
 * Ship mode waits this long after a new head for review bots to show up.
 * Past it, a bot with no activity is treated as not running on this PR.
 */
export const PR_SHIP_REVIEW_BOT_GRACE_MS = 12 * 60_000;
/**
 * A head that no CI check has reported on for this long wakes the agent once.
 * A docs-only push that every workflow's `paths-ignore` skips never reports a
 * check, so without this the watch would wait on CI forever. Longer than the
 * rollup's 5-minute registration grace, so a slow runner is not mistaken for
 * no CI at all.
 */
export const PR_WATCH_NO_CHECKS_GRACE_MS = 10 * 60_000;

const LISTED_ITEMS = 10;
const SNIPPET_LENGTH = 220;

/** One comment, review, or inline review comment on the PR. */
export type PrWatchRemark = {
  id: string;
  author: string;
  authorIsBot?: boolean;
  body: string | null;
  path?: string | null;
  line?: number | null;
  url?: string | null;
  createdAt: string | null;
  /**
   * When the comment was last edited. Only a review bot's edit is news: such bots
   * report a new review of a push by editing their old summary comment, and a
   * person who fixes a typo must not wake the agent. See `remarkAt`.
   */
  editedAt?: string | null;
  kind: "comment" | "review" | "review_comment";
  /** Set on a submitted review. */
  reviewState?: "approved" | "changes_requested" | "commented" | "dismissed" | "pending" | null;
  /** The inline comment's thread, as last read. Absent when no thread names the comment: treated as open. */
  isResolved?: boolean;
  isOutdated?: boolean;
  /** GitHub did not give the threads this pass, so it may be resolved: it waits for a pass that knows. */
  threadUnread?: boolean;
};

/**
 * The line CodeRabbit adds to its own finding once it considers it handled,
 * e.g. "✅ Addressed in commits 854ff40 to 2b78778".
 */
const BOT_HANDLED_LINE = /^[ \t]*✅ (?:Addressed in commits?|Confirmed as addressed by) /im;

/**
 * Key recorded for a review ADE submitted. A review has no id in ADE's
 * review list, so it is matched by its submission time.
 */
export function adeReviewRemarkKey(submittedAt: string): string {
  return `review-at:${submittedAt}`;
}

export type PrWatchFailedCheck = { name: string; url: string | null; conclusion: string | null };

/**
 * The newest time GitHub's merge queue let go of the PR without merging it,
 * read from its `RemovedFromMergeQueueEvent`. The queue runs CI on a merge
 * commit of its own, so a failed queue check leaves the head green, the branch
 * clean and no comment — this event is the only trace.
 */
export type PrMergeQueueRemoval = {
  id: string;
  createdAt: string | null;
  /** GitHub's own words, e.g. "manual"; "merged" is filtered out by the reader. */
  reason: string | null;
};

export type PrWatchChange =
  | { kind: "checks_failed"; failed: PrWatchFailedCheck[] }
  | { kind: "checks_passed" }
  | { kind: "remarks"; remarks: PrWatchRemark[] }
  | { kind: "conflicting" }
  /** No CI check reported on the head within {@link PR_WATCH_NO_CHECKS_GRACE_MS}. */
  | { kind: "no_checks"; draft: boolean }
  | { kind: "merge_queue_removed"; reason: string | null }
  | { kind: "merged" }
  | { kind: "closed" }
  | { kind: "unreadable"; reason: string };

/** What the agent was last told, plus the news Ship is still holding. */
export type PrWatchState = {
  headSha: string | null;
  /** The PR row's head when the checks last named a newer one: the row had not caught up with a push. */
  staleRowHeadSha?: string | null;
  /**
   * When a head pushed after the watch began was first seen; Ship's review-bot
   * grace counts from here. Null for the head the watch started on: its bots
   * had their chance before anyone asked to ship.
   */
  headSeenAt: string | null;
  failedChecks: string[];
  /** Non-required review-bot checks still running when CI passed on this head. */
  pendingReviewBotChecks?: string[];
  passed: boolean;
  remarksThrough: string | null;
  remarkIds: string[];
  /** Persisted pass revision, zero for watches created before revision tracking. */
  passSeq?: number;
  /** Inline review comments keep their identity across pushes and partial reads. */
  inlineDigests?: Record<string, string>;
  /** Last seen bot summaries on this head. Missing on older watches. */
  botSummaryDigests?: Record<string, string>;
  /** Includes timestamp-only edits already seen before a push. */
  botSummaryUpdatedAt?: Record<string, string>;
  /**
   * A review bot has spoken since the current head was pushed. Kept apart from
   * `held`, because a finding resolved before its wake leaves `held`.
   */
  botsHeard?: boolean;
  conflicting: boolean;
  /** A CI check has reported on the current head (so "no checks" is never news for it). */
  checksSeen: boolean;
  /** When the watch first read the current head with no CI check on it. */
  noChecksSince: string | null;
  /** The agent was told that no CI reported on the current head. */
  noChecksTold: boolean;
  /** The last merge-queue removal the watch has accounted for. */
  mergeQueueRemovalId: string | null;
  commentOnlyWakes: number;
  unreadableSince: string | null;
  /** News found but not told yet: Ship waits for CI and the bots, a busy chat for its turn to end. */
  held: PrWatchChange[];
};

export type PrWatchPrInput = {
  githubPrNumber: number;
  githubUrl: string;
  baseBranch: string;
  state: PrState;
  headSha?: string | null;
  /** The rollup of the head's checks. Null when it is not known for this head. */
  checksStatus: PrChecksStatus | null;
  mergeConflicts?: boolean | null;
};

export type PrWatchEvaluation = {
  /** What to tell the agent now. Empty means no wake. */
  changes: PrWatchChange[];
  /** The state to record once the wake (if any) is delivered. */
  next: PrWatchState;
  /** GitHub did not answer all of this pass, so the next one may have news with no change on the PR. */
  incomplete: boolean;
  /** This wake spends the last comment-only wake; the watch stops after it. */
  exhausted: boolean;
  /** The watch is over after this wake (merged, closed, unreadable, exhausted). */
  stop: PrWatchStopReason | null;
};

export type PrWatchStopReason = "merged" | "closed" | "unreadable" | "exhausted" | "unwatched" | "chat_gone";

export function initialPrWatchState(startedAtIso: string, headSha: string | null): PrWatchState {
  return {
    headSha,
    headSeenAt: null,
    failedChecks: [],
    passed: false,
    // Comments from before the watch began are not news.
    remarksThrough: startedAtIso,
    remarkIds: [],
    conflicting: false,
    checksSeen: false,
    noChecksSince: null,
    noChecksTold: false,
    mergeQueueRemovalId: null,
    commentOnlyWakes: 0,
    unreadableSince: null,
    held: [],
  };
}

/** A finished check that needs someone. */
function isFailedCheck(check: PrCheck): boolean {
  return check.status === "completed" && (
    check.conclusion === "failure"
    || check.conclusion === "cancelled"
    || check.conclusion === "timed_out"
    || check.conclusion === "action_required"
  );
}

function toFailedCheck(check: PrCheck): PrWatchFailedCheck {
  return { name: check.name, url: check.detailsUrl, conclusion: check.conclusion };
}

const REVIEW_BOT_CHECK_NAME = /\b(?:coderabbit|greptile|devin|bugbot|cursor|heydeer|codex|copilot|cubic|ellipsis|sourcery|qodo|graphite|korbit|bito|sweep|seer|augment)\b/i;

function isReviewBotCheck(check: PrCheck): boolean {
  if (check.appSlug && classifyPrAuthor(check.appSlug, true).role === "agent-reviewer") return true;
  return REVIEW_BOT_CHECK_NAME.test(check.name);
}

/**
 * Remarks that should wake an agent: from people, from known agent reviewers,
 * and inline review-comment threads from any bot (so unlisted review bots are
 * never silently dropped). Deploy previews, CI reporters, and dependency bots
 * rewrite top-level issue comments on every push and would wake the agent for
 * nothing.
 */
export function isPrWatchRemarkAuthorRelevant(
  author: string,
  authorIsBot?: boolean,
  kind?: PrWatchRemark["kind"],
): boolean {
  if (kind === "review_comment") return true;
  const identity = classifyPrAuthor(author, authorIsBot);
  return identity.role === "human" || identity.role === "agent-reviewer";
}

export function isAgentReviewer(remark: PrWatchRemark): boolean {
  return classifyPrAuthor(remark.author, remark.authorIsBot).role === "agent-reviewer";
}

function isBotReviewRemark(remark: PrWatchRemark): boolean {
  return isAgentReviewer(remark)
    || (remark.kind === "review_comment" && classifyPrAuthor(remark.author, remark.authorIsBot).isBot);
}

const CODERABBIT_REVIEW_IN_PROGRESS_MARKER = /<!--\s*This is an auto-generated comment:\s*review in progress by coderabbit\.ai\s*-->/i;
const REVIEW_STACK_BADGE_BLOCK = /<!--\s*review_stack_entry_start\s*-->[\s\S]*?<!--\s*review_stack_entry_end\s*-->/gi;
const REVIEW_IN_PROGRESS_HEADING = /^(?:currently processing new changes(?: in this (?:pr|pull request))?|review in progress)[.!… ]*$/i;
const HTML_TAG_PATTERN = /<\/?(?:a|b|blockquote|br|code|dd|del|details|div|dl|dt|em|h[1-6]|hr|i|img|li|ol|p|picture|pre|s|small|source|span|strong|sub|summary|sup|table|tbody|td|th|thead|tr|u|ul)(?:\s+[^<>]*?)?\s*\/?>/gi;
const KNOWN_NOTICE_DETAILS_SUMMARY = /^(?:view limit details|run configuration|review configuration|commits|files (?:ignored due to path filters|selected for processing)(?::\s*\d+)?|share|tips|finishing touches|ignored files)$/i;

/** Strip nested `<details>...</details>` blocks innermost-first (bounded loop, no backtracking). */
function stripHtmlDetailsBlocks(input: string): string {
  let out = input;
  for (let pass = 0; pass < 6; pass += 1) {
    const next = out.replaceAll(/<details\b[^>]*>(?:(?!<details\b)[\s\S])*?<\/details>/gi, " ");
    if (next === out) break;
    out = next;
  }
  return out;
}

/**
 * Strip only `<details>` blocks whose `<summary>` names known review-bot
 * metadata (limit details, run config, share links, tips). Any other
 * `<details>` block stays visible so findings tucked inside it fail closed.
 */
function stripKnownNoticeDetailsBlocks(input: string): string {
  let out = input;
  for (let pass = 0; pass < 6; pass += 1) {
    const next = out.replaceAll(
      /<details\b[^>]*>((?:(?!<details\b)[\s\S])*?)<\/details>/gi,
      (full, inner: string) => {
        const summaryMatch = /<summary\b[^>]*>([\s\S]*?)<\/summary>/i.exec(inner);
        const label = (summaryMatch?.[1] ?? "").replaceAll(HTML_TAG_PATTERN, " ").replaceAll(/\s+/g, " ").trim();
        return KNOWN_NOTICE_DETAILS_SUMMARY.test(label) ? " " : full;
      },
    );
    if (next === out) break;
    out = next;
  }
  return out;
}

// A quota notice means the review didn't happen. Only a standalone
// progress message can safely wait for another update.
function isReviewStatusOnly(remark: PrWatchRemark): boolean {
  if (remark.kind !== "comment" || !isAgentReviewer(remark)) return false;
  const raw = remark.body ?? "";
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/^(?:review in progress|(?:greptile|coderabbit|devin|bugbot) is reviewing(?: (?:this (?:pr|pull request)|your changes))?)[.!… ]*$/i.test(trimmed)) {
    return true;
  }
  if (!CODERABBIT_REVIEW_IN_PROGRESS_MARKER.test(raw)) return false;
  if (REVIEW_FINDINGS_MARKER.test(raw) || CODE_FENCE_OR_FILE_LINE_REF.test(raw)) return false;
  const text = stripHtmlDetailsBlocks(
    raw
      .replaceAll(REVIEW_STACK_BADGE_BLOCK, " ")
      .replaceAll(/<!--[\s\S]*?-->/g, " ")
      .replaceAll(/\r\n?/g, "\n"),
  );
  for (const match of text.matchAll(MARKDOWN_HEADING_LINE)) {
    const heading = (match[1] ?? "").replace(/^[*_`\s]+|[*_`\s]+$/g, "");
    if (!REVIEW_IN_PROGRESS_HEADING.test(heading)) return false;
  }
  return true;
}

const REVIEW_QUOTA_OR_SKIPPED_HEADING =
  /^(?:>[ \t]*\[!(?:WARNING|IMPORTANT|NOTE|CAUTION)\][ \t]*\n(?:[ \t]*>[ \t]*\n)*)?[ \t]*(?:>[ \t]*)*(?:#{1,6}[ \t]+)?(?:[*_`]+)?(?:review\s+(?:limit\s+reached|skipped)|(?:rate|usage)\s+limit\s+(?:exceeded|reached)|quota\s+(?:reached|exceeded))(?:[*_`]+)?[.!… ]*(?:\n|$)/i;
// Fail closed: any sign of a real review means the comment is not a notice.
const REVIEW_FINDINGS_MARKER =
  /\b(?:actionable\s+comments?\s+posted\s*:?\s*\*{0,2}\s*[1-9]\d*|found\s+\*{0,2}[1-9]\d*\*{0,2}\s+potential\s+issues?)\b/i;
const MARKDOWN_HEADING_LINE = /^[ \t]*(?:>[ \t]*)*#{1,6}[ \t]+(.+?)[ \t]*$/gm;
const SETEXT_HEADING_LINE = /^[ \t]*(?:>[ \t]*)*[^\n]+\n[ \t]*(?:>[ \t]*)*(?:={3,}|-{3,})[ \t]*$/m;
const CODE_FENCE_OR_FILE_LINE_REF = /(?:^|\n)[ \t]*(?:>[ \t]*)*(?:`{3,}|~{3,})|(?:^|[\s(`])[\w./-]+\.(?:ts|tsx|js|jsx|mjs|cjs|swift|py|go|rs|java|kt|json|yml|yaml|css|html|sh|ps1|md):\d+\b/i;
const ALLOWED_NOTICE_HEADING = /^review\s+(?:limit\s+reached|skipped)[.!…]*$/i;
// Fail closed on body text outside known metadata `<details>`: every visible
// line must match an anchored quota/skip boilerplate sentence or bot footer,
// so plain-prose findings (even mentioning "rate limit" or "quota") never hide.
const KNOWN_QUOTA_OR_SKIP_BODY_LINE = new RegExp([
  "^\\[!(?:WARNING|IMPORTANT|NOTE|CAUTION)\\]$",
  "^#{1,6}\\s+",
  "^---+$",
  "^[*_`]*review\\s+(?:limit\\s+reached|skipped)[*_`]*[.!… ]*$",
  "^[*_`]*you['’]?ve\\s+used\\s+all\\s+(?:free\\s+)?(?:oss\\s+)?reviews\\b",
  "^[*_`]*wait\\s+for\\s+the\\s+(?:free\\s+)?limit\\s+to\\s+reset\\b",
  "^[*_`]*next\\s+(?:included\\s+)?review\\s+available\\s+in\\b",
  "^[*_`]*too\\s+many\\s+files!?[*_`]*$",
  "^[*_`]*this\\s+(?:pr|pull\\s+request)\\s+contains\\s+\\d+\\s+files\\b",
  "^[*_`]*to\\s+get\\s+a\\s+review,\\s+reduce\\s+the\\s+(?:pr|pull\\s+request)\\b",
  "^[*_`]*draft\\s+(?:detected|pr|pull\\s+request)[.!]*[*_`]*$",
  "^[*_`]*no\\s+reviewable\\s+changes\\b",
  "^[*_`]*auto-?review\\s+(?:is\\s+)?disabled\\b",
  "^[*_`]*reviews?\\s+(?:are\\s+)?paused\\b",
  "^[*_`]*rate\\s+limit\\s+(?:exceeded|reached)\\b",
  "^[*_`]*usage\\s+limit\\s+(?:exceeded|reached)\\b",
  "^[*_`]*quota\\s+(?:reached|exceeded)\\b",
  "^\\[[^\\]]+\\]\\(https?:\\/\\/(?:app|docs)\\.coderabbit\\.ai\\/[^)]+\\)[.!]*$",
  "^\\s*-\\s*\\[[ xX]\\]\\s+.*\\bautofix\\b",
  "^thanks\\s+for\\s+using\\s+\\[?coderabbit\\]?",
].join("|"), "i");

/**
 * A standalone review-bot comment that says the bot did not review this push:
 * a quota/rate-limit notice or an explicit review-skipped notice. Bots such as
 * CodeRabbit rewrite their summary comment with one on every push, and waking
 * an agent for it spends a turn on nothing.
 *
 * Fail-closed: only a top-level comment from an agent reviewer whose opening
 * heading/callout declares a quota/skip notice AND whose visible body contains
 * only anchored quota/skip notice lines qualifies. Any finding count, code fence,
 * file:line reference, extra heading, non-metadata `<details>`, or unrecognized
 * prose keeps it deliverable.
 */
export function isReviewQuotaOrSkippedNotice(remark: PrWatchRemark): boolean {
  if (remark.kind !== "comment" || !isAgentReviewer(remark)) return false;
  const body = remark.body ?? "";
  if (!body.trim()) return false;
  if (REVIEW_FINDINGS_MARKER.test(body) || CODE_FENCE_OR_FILE_LINE_REF.test(body)) return false;
  const withoutComments = body
    .replaceAll(REVIEW_STACK_BADGE_BLOCK, " ")
    .replaceAll(/<!--[\s\S]*?-->/g, " ")
    .replaceAll(/\r\n?/g, "\n")
    .trim();
  if (!REVIEW_QUOTA_OR_SKIPPED_HEADING.test(withoutComments)) return false;
  if (SETEXT_HEADING_LINE.test(withoutComments)) return false;
  for (const match of withoutComments.matchAll(MARKDOWN_HEADING_LINE)) {
    const heading = (match[1] ?? "").replace(/^[*_`\s]+|[*_`\s]+$/g, "");
    if (!ALLOWED_NOTICE_HEADING.test(heading)) return false;
  }
  const visibleBody = stripKnownNoticeDetailsBlocks(withoutComments);
  for (const rawLine of visibleBody.split("\n")) {
    const line = rawLine.replace(/^[ \t]*(?:>[ \t]*)*/, "").trim();
    if (!line) continue;
    if (!KNOWN_QUOTA_OR_SKIP_BODY_LINE.test(line)) return false;
  }
  return true;
}

/** The instant a remark last said something: a review bot's edit when it has one. */
function remarkAt(remark: PrWatchRemark): string | null {
  if (!remark.editedAt || !isBotReviewRemark(remark)) return remark.createdAt;
  return timeMs(remark.editedAt) > timeMs(remark.createdAt) ? remark.editedAt : remark.createdAt;
}

function timeMs(iso: string | null | undefined): number {
  const value = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(value) ? value : 0;
}

/**
 * Merge newly found news into what is already held, one entry per kind (what is
 * held can have two of a kind: an earlier version saved them so). Says nothing
 * about what is still true: {@link reconcilePrWatchChanges} does.
 */
function mergeHeld(held: PrWatchChange[], incoming: PrWatchChange[]): PrWatchChange[] {
  const out: PrWatchChange[] = [];
  for (const change of [...held, ...incoming]) {
    const index = out.findIndex((entry) => entry.kind === change.kind);
    if (index < 0) {
      out.push(change);
      continue;
    }
    const existing = out[index]!;
    if (existing.kind === "checks_failed" && change.kind === "checks_failed") {
      const names = new Set(change.failed.map((check) => check.name));
      out[index] = { kind: "checks_failed", failed: [...existing.failed.filter((check) => !names.has(check.name)), ...change.failed] };
    } else if (existing.kind === "remarks" && change.kind === "remarks") {
      // A remark that comes in again was edited: its newer body replaces the held one.
      const incomingIds = new Set(change.remarks.map((remark) => remark.id));
      out[index] = { kind: "remarks", remarks: [...existing.remarks.filter((remark) => !incomingIds.has(remark.id)), ...change.remarks] };
    } else {
      out[index] = change;
    }
  }
  return out;
}

/** The pull request as this pass read it. `null` or absent means "could not be read". */
type PrWatchCurrent = {
  /** The current head's checks. */
  checks: PrCheck[] | null;
  /** False when `checks` is only part of the list. */
  checksComplete: boolean;
  checksStatus: PrChecksStatus | null;
  /** A CI check has reported on the current head. */
  checksSeen: boolean;
  draft: boolean;
  conflicting: boolean | null;
  /** `null`: the newest thing the queue did was take the PR (back). `undefined`: not read. */
  mergeQueueRemoval?: PrMergeQueueRemoval | null;
  remarks: PrWatchRemark[] | null;
};

/** Whether a remark still asks for something, as far as this pass knows. */
function isOpenRemark(remark: PrWatchRemark): boolean {
  if (remark.isResolved || isReviewStatusOnly(remark) || isReviewQuotaOrSkippedNotice(remark)) return false;
  // Unresolved outdated threads still block GitHub's "all conversations resolved"
  // check, so keep them open for bots and humans alike unless the bot explicitly
  // marked the finding addressed.
  if (remark.kind !== "review_comment" || !isBotReviewRemark(remark)) return true;
  return !BOT_HANDLED_LINE.test(remark.body ?? "");
}

/**
 * Remarks as the pull request has them now: the `open` ones, in their current
 * words, and the ones this pass could not look up (`unread`). A comment missing
 * from a `complete` list was deleted or hidden. A submitted review can't be.
 */
function recheckRemarks(
  waiting: readonly PrWatchRemark[],
  remarks: PrWatchRemark[] | null,
  complete: boolean,
): { open: PrWatchRemark[]; unread: PrWatchRemark[] } {
  const latest = new Map((remarks ?? []).map((remark) => [remark.id, remark]));
  const open: PrWatchRemark[] = [];
  const unread: PrWatchRemark[] = [];
  for (const held of waiting) {
    const remark = latest.get(held.id) ?? (held.kind === "review" ? held : null);
    if (remark) {
      if (isOpenRemark(remark)) (remark.threadUnread ? unread : open).push(remark);
    } else if (!complete) {
      unread.push(held);
    }
  }
  return { open, unread };
}

const remarksChange = (remarks: PrWatchRemark[]): PrWatchChange[] => (remarks.length > 0 ? [{ kind: "remarks", remarks }] : []);

/**
 * The one check between news and a wake: keep only what is still true of the
 * pull request right now, in its current words.
 *
 * News waits here for minutes or hours: Ship holds it until CI and the review
 * bots finish, and a busy chat gets it when its turn ends. By then the agent
 * has often fixed it, so every wake of either mode goes through this first.
 *
 * `unverified` is what this pass could not look up again: it stays held for a
 * pass that can. A dropped check failure or conflict is news again when it
 * comes back; a thread someone reopens, or the "no CI" warning, is not.
 */
function reconcilePrWatchChanges(
  changes: readonly PrWatchChange[],
  now: PrWatchCurrent,
): { current: PrWatchChange[]; unverified: PrWatchChange[] } {
  const current: PrWatchChange[] = [];
  const unverified: PrWatchChange[] = [];
  for (const change of changes) {
    switch (change.kind) {
      case "checks_failed": {
        const names = new Set(change.failed.map((check) => check.name));
        const failed = (now.checks ?? []).filter((check) => isFailedCheck(check) && names.has(check.name)).map(toFailedCheck);
        if (failed.length > 0) current.push({ kind: "checks_failed", failed });
        const listed = new Set(now.checks?.map((check) => check.name));
        const unread = now.checksComplete ? [] : change.failed.filter((check) => !listed.has(check.name));
        if (unread.length > 0) unverified.push({ kind: "checks_failed", failed: unread });
        break;
      }
      case "checks_passed":
        if (now.checksStatus === null) unverified.push(change);
        else if (now.checksStatus === "passing") current.push(change);
        break;
      case "no_checks":
        if (now.checksSeen || now.checksStatus === "passing" || now.checksStatus === "failing") break;
        // Half a list may lack the CI check, and only the rollup knows a required check that is not CI.
        if (!now.checksComplete || now.checksStatus === null) unverified.push(change);
        else current.push({ kind: "no_checks", draft: now.draft });
        break;
      case "conflicting":
        if (now.conflicting === null) unverified.push(change);
        else if (now.conflicting) current.push(change);
        break;
      case "merge_queue_removed":
        // A draft can't be in the queue, so the watch doesn't ask about one.
        if (now.mergeQueueRemoval || (now.mergeQueueRemoval === undefined && now.draft)) current.push(change);
        else if (now.mergeQueueRemoval === undefined) unverified.push(change);
        break;
      case "remarks": {
        const deliverable = change.remarks.filter((remark) => !isReviewQuotaOrSkippedNotice(remark));
        const { open, unread } = recheckRemarks(deliverable, now.remarks, now.remarks !== null);
        current.push(...remarksChange(open));
        unverified.push(...remarksChange(unread));
        break;
      }
      // `reconcilePrWatchChanges` only runs on open/draft PRs (merged/closed
      // return early above, and `evaluatePrWatch` re-emits `unreadable`
      // whenever the PR is still unreadable). A held terminal stop here means
      // the PR reopened or became readable again while the chat was busy, so
      // drop it instead of firing a false terminal wake with `stop: null`.
      case "merged":
      case "closed":
      case "unreadable":
        break;
    }
  }
  return { current, unverified };
}

/**
 * Park a wake the chat cannot take yet.
 *
 * A wake handed to a chat that is mid-turn becomes a queued message, and a
 * queue of wakes is exactly what an agent must not come back to: each one runs
 * its own turn to say the same PR moved. Folded into `held`, they arrive as a
 * single update when the turn ends, and the next pass merges anything newer on
 * top of them.
 *
 * Nothing is spent here: `commentOnlyWakes` is the budget for wakes the chat
 * actually saw, so a held update cannot exhaust a watch that never spoke, and
 * a wake that would have been the last of that budget is held too — it is
 * delivered, and stops the watch, at the boundary like any other.
 *
 * Terminal `merged`, `closed` and `unreadable` stops are held here too: if the
 * chat is mid-turn (for example, merging or unwatching the PR itself), queuing
 * a terminal wake into the active turn causes stale wakes to pile up and drain
 * later after the PR is already merged or unwatched. Holding keeps the watch
 * active until the turn ends, when either the watch has been unwatched or the
 * next idle pass delivers one clean final wake.
 */
export function holdPrWatchChanges(
  evaluation: PrWatchEvaluation,
  previous: PrWatchState,
): PrWatchEvaluation {
  if (evaluation.changes.length === 0) return evaluation;
  return {
    changes: [],
    incomplete: evaluation.incomplete,
    next: {
      ...evaluation.next,
      commentOnlyWakes: previous.commentOnlyWakes,
      held: mergeHeld(evaluation.next.held, evaluation.changes),
    },
    exhausted: false,
    stop: null,
  };
}

/** Remarks newer than what the watch already told, and the new high-water mark. */
function readFreshRemarks(
  previous: PrWatchState,
  remarks: PrWatchRemark[] | null,
  ignoredRemarkIds: ReadonlySet<string> | undefined,
): { fresh: PrWatchRemark[]; quotaNotices: PrWatchRemark[]; remarksThrough: string | null; remarkIds: string[] } {
  const unchanged = {
    fresh: [],
    quotaNotices: [],
    remarksThrough: previous.remarksThrough,
    remarkIds: previous.remarkIds,
  };
  if (!remarks) return unchanged;
  const through = timeMs(previous.remarksThrough);
  const ignored = ignoredRemarkIds ?? new Set<string>();
  const candidates = remarks.filter((remark) => {
    if (ignored.has(remark.id)) return false;
    if (!isPrWatchRemarkAuthorRelevant(remark.author, remark.authorIsBot, remark.kind)) return false;
    // A sticky progress notice may gain findings in the same GitHub second.
    // Only content the watch consumes can occupy its id at the boundary.
    if (isReviewStatusOnly(remark)) return false;
    const at = timeMs(remarkAt(remark));
    // GitHub times are per second; remarks on the boundary are told apart by id.
    return at > through || (at === through && !previous.remarkIds.includes(remark.id));
  }).sort((left, right) => timeMs(remarkAt(left)) - timeMs(remarkAt(right)));
  if (candidates.length === 0) return unchanged;
  const quotaNotices = candidates.filter((remark) => isReviewQuotaOrSkippedNotice(remark));
  const fresh = candidates.filter((remark) => !isReviewQuotaOrSkippedNotice(remark));
  const latest = Math.max(through, ...candidates.map((remark) => timeMs(remarkAt(remark))));
  const atLatest = candidates.filter((remark) => timeMs(remarkAt(remark)) === latest);
  return {
    fresh,
    quotaNotices,
    remarksThrough: (latest !== through && atLatest[0] ? remarkAt(atLatest[0]) : null) ?? previous.remarksThrough,
    remarkIds: latest === through
      ? [...previous.remarkIds, ...atLatest.map((remark) => remark.id)]
      : atLatest.map((remark) => remark.id),
  };
}

/**
 * Compare the PR with what its agent was last told.
 *
 * `checks` / `remarks` are null when they could not be read this pass; their
 * news then waits for a later pass. On an open PR half of the remarks is not
 * read either: the newest one told moves the mark past an older one missing. `ignoredRemarkIds` are comments ADE itself
 * posted for the agent — its own replies must never wake it. The user's own
 * comments are not ignored: a reviewer who is also the account owner still
 * gets heard.
 */
export function evaluatePrWatch(args: {
  mode: PrWatchMode;
  state: PrWatchState;
  pr: PrWatchPrInput;
  checks: PrCheck[] | null;
  /** False when `checks` is only part of the list. */
  checksComplete?: boolean;
  /** GitHub has given only part of it for so long that it may never give the rest: Ship goes by what it has. */
  waitedOut?: boolean;
  remarks: PrWatchRemark[] | null;
  ignoredRemarkIds?: ReadonlySet<string>;
  /**
   * The newest merge-queue removal; `null` when there is none, `undefined`
   * when it could not be read this pass (the stored id is kept, so nothing is
   * told twice).
   */
  mergeQueueRemoval?: PrMergeQueueRemoval | null;
  /** False when `remarks` is only part of the list, as a merged or closed PR's last pass may take it. */
  remarksComplete?: boolean;
  /** When the watch began. A removal from before it is history, not news. */
  watchStartedAt?: string;
  /** GitHub refused this PR in a way waiting will not fix (gone, or access lost). */
  permanentlyUnreadable?: boolean;
  nowMs: number;
}): PrWatchEvaluation {
  const { mode, pr, nowMs } = args;
  const nowIso = new Date(nowMs).toISOString();
  const previous = args.state;

  if (pr.state === "merged" || pr.state === "closed") {
    const kind = pr.state === "merged" ? "merged" : "closed";
    // Remarks left on the way out (a "thanks", a follow-up ask) still go out.
    const last = readFreshRemarks(previous, args.remarks, args.ignoredRemarkIds);
    const waiting = mergeHeld(previous.held, remarksChange(last.fresh))
      .flatMap((change) => change.kind === "remarks" ? change.remarks : []);
    // No later pass can look the unread ones up, so they go out as they were found.
    const { open, unread } = recheckRemarks(waiting, args.remarks, args.remarks !== null && args.remarksComplete !== false);
    return {
      changes: [...remarksChange([...open, ...unread]), { kind }],
      incomplete: false,
      next: { ...previous, held: [], remarksThrough: last.remarksThrough, remarkIds: last.remarkIds },
      exhausted: false,
      stop: kind,
    };
  }

  const headSha = pr.headSha ?? previous.headSha;
  const headMoved = Boolean(pr.headSha) && pr.headSha !== previous.headSha;
  const found: PrWatchChange[] = [];

  let failedChecks = headMoved ? [] : previous.failedChecks;
  let pendingReviewBotChecks = headMoved ? [] : (previous.pendingReviewBotChecks ?? []);
  let settledReviewBotChecksClean = false;
  let passed = headMoved ? false : previous.passed;
  let held = headMoved
    ? previous.held.filter((change) =>
      change.kind !== "checks_failed" && change.kind !== "checks_passed" && change.kind !== "no_checks")
    : previous.held;
  let checksSeen = headMoved ? false : previous.checksSeen;
  let noChecksSince = headMoved ? null : previous.noChecksSince;
  let noChecksTold = headMoved ? false : previous.noChecksTold;

  const checksComplete = args.checks !== null && args.checksComplete !== false;
  if (args.checks && args.checks.length > 0) {
    const failed = args.checks.filter(isFailedCheck);
    const newlyFailed = failed.filter((check) => !failedChecks.includes(check.name));
    if (newlyFailed.length > 0) found.push({ kind: "checks_failed", failed: newlyFailed.map(toFailedCheck) });
    // A check that reruns leaves the list, so a rerun that fails again is news.
    // One missing from half a list says nothing.
    const listed = new Set(args.checks.map((check) => check.name));
    failedChecks = [...failed.map((check) => check.name), ...(checksComplete ? [] : failedChecks.filter((name) => !listed.has(name)))];

    // Non-required review-bot checks can still be running after required CI
    // (`ci-pass`) turns the rollup green. Track them so settling clean with no
    // comments still wakes the watch once they finish.
    const pendingBotsNow = [...new Set(
      args.checks
        .filter((check) => check.status !== "completed" && isReviewBotCheck(check))
        .map((check) => check.name),
    )];
    const stillPendingBots = checksComplete
      ? pendingBotsNow
      : [...new Set([...pendingBotsNow, ...pendingReviewBotChecks.filter((name) => !listed.has(name))])];
    const failedNames = new Set(failed.map((check) => check.name));
    if (
      checksComplete
      && pendingReviewBotChecks.length > 0
      && stillPendingBots.length === 0
      && pendingReviewBotChecks.every((name) => !failedNames.has(name))
    ) {
      settledReviewBotChecksClean = true;
    }
    pendingReviewBotChecks = stillPendingBots;
  } else if (checksComplete) {
    // An empty list clears the held failures below. The agent never heard of
    // them, so they must be news again if they come back.
    const untold = new Set(held.flatMap((change) => change.kind === "checks_failed" ? change.failed.map((check) => check.name) : []));
    failedChecks = failedChecks.filter((name) => !untold.has(name));
    pendingReviewBotChecks = [];
  }
  // ADE's rollup already knows which checks the base branch requires.
  if (pr.checksStatus !== null) {
    const passedNow = pr.checksStatus === "passing";
    if (passedNow && (!passed || settledReviewBotChecksClean)) found.push({ kind: "checks_passed" });
    passed = passedNow;
  } else if (passed && settledReviewBotChecksClean) {
    found.push({ kind: "checks_passed" });
  }

  // No CI on this head. Review bots and deploy previews report checks too, so
  // only a CI producer counts as "CI ran". Once one has reported, an empty
  // read later (a rerun clearing the list) is never "no CI".
  if (args.checks !== null) {
    if (args.checks.some((check) => isCiProducerCheck(check.appSlug))) {
      checksSeen = true;
      noChecksSince = null;
    } else if (checksComplete && !passed && !checksSeen && !noChecksTold) {
      noChecksSince = noChecksSince ?? nowIso;
      if (pr.checksStatus !== "failing" && nowMs - timeMs(noChecksSince) >= PR_WATCH_NO_CHECKS_GRACE_MS) {
        found.push({ kind: "no_checks", draft: pr.state === "draft" });
        noChecksTold = true;
      }
    }
  }

  // GitHub also writes a removal when the queue merges the PR ("merged"); the
  // merge itself is reported by the terminal path, so only a drop is news.
  let mergeQueueRemovalId = previous.mergeQueueRemovalId ?? null;
  const removal = args.mergeQueueRemoval;
  if (removal && removal.id !== mergeQueueRemovalId) {
    const afterStart = args.watchStartedAt
      ? timeMs(removal.createdAt) >= timeMs(args.watchStartedAt)
      // No start time to compare with: only a removal after one already seen is news.
      : mergeQueueRemovalId !== null;
    if (afterStart && (removal.reason ?? "").trim().toLowerCase() !== "merged") {
      found.push({ kind: "merge_queue_removed", reason: removal.reason?.trim() || null });
    }
    mergeQueueRemovalId = removal.id;
  }

  const { fresh, remarksThrough, remarkIds } = readFreshRemarks(previous, args.remarks, args.ignoredRemarkIds);
  if (fresh.length > 0) found.push({ kind: "remarks", remarks: fresh });

  // `null` is GitHub still computing after a push: only a clean answer clears
  // it. A new head starts over, so a push that still conflicts is news.
  const wasConflicting = headMoved ? false : previous.conflicting;
  const conflictingNow = pr.mergeConflicts == null ? wasConflicting : pr.mergeConflicts === true;
  if (conflictingNow && !wasConflicting) found.push({ kind: "conflicting" });

  const { current: due, unverified } = reconcilePrWatchChanges(mergeHeld(held, found), {
    checks: args.checks,
    checksComplete,
    checksStatus: pr.checksStatus,
    checksSeen,
    draft: pr.state === "draft",
    // A new head starts over: what the last one conflicted with says nothing.
    conflicting: pr.mergeConflicts ?? (headMoved ? false : null),
    mergeQueueRemoval: args.mergeQueueRemoval,
    remarks: args.remarks,
  });

  const unreadable = args.permanentlyUnreadable === true;
  const unreadableSince = unreadable ? (previous.unreadableSince ?? nowIso) : null;
  if (unreadable && nowMs - timeMs(unreadableSince) >= PR_WATCH_UNREADABLE_LIMIT_MS) {
    return {
      // No later pass can check the rest again, so it goes out as it was found.
      changes: mergeHeld(mergeHeld(due, unverified), [{ kind: "unreadable", reason: "GitHub no longer lets DAEX read this pull request. It was removed, or this account lost access to it." }]),
      incomplete: false,
      next: { ...previous, unreadableSince, held: [] },
      exhausted: false,
      stop: "unreadable",
    };
  }

  // The first head a watch reads is the head it started on, even when the row
  // had none recorded yet.
  const headSeenAt = headMoved && previous.headSha !== null ? nowIso : previous.headSeenAt;
  const botsHeard = headSeenAt !== null && (
    (!headMoved && previous.botsHeard === true)
    // What was held or found, not what is still open: a bot whose findings are
    // all resolved has had its say. Quota/skipped notices intentionally do NOT
    // set `botsHeard`: another review bot (e.g. Bugbot, Greptile) may still be
    // running on this head.
    || [...held, ...found].some((change) => change.kind === "remarks" && change.remarks.some((remark) =>
      isBotReviewRemark(remark) && timeMs(remarkAt(remark)) >= timeMs(headSeenAt)))
  );
  let changes: PrWatchChange[];
  if (mode === "ship") {
    const graceOver = headSeenAt === null || nowMs - timeMs(headSeenAt) >= PR_SHIP_REVIEW_BOT_GRACE_MS;
    // No checks yet right after a push means CI has not registered, not that
    // it finished; a repo with no CI at all is released by the grace.
    const checksTerminal = args.checks !== null
      && (checksComplete || args.waitedOut === true)
      && (args.checks.length > 0 || graceOver)
      && args.checks.every((check) => check.status === "completed");
    // A conflict blocks CI from ever settling, so it never waits.
    const urgent = due.some((change) => change.kind === "conflicting");
    // The no-CI warning exists because nothing is verifying this commit. A
    // preview or review-bot check that is still running must not hold it: that
    // check is not CI, and waiting for it would silence the warning forever.
    const noChecksDue = due.some((change) => change.kind === "no_checks");
    const waitable = due.filter((change) => change.kind !== "no_checks");
    // Ship tells the checks and the comments together. "Checks passed" while the
    // comments could not be read would look ready to merge.
    const remarksRead = args.remarks !== null && !unverified.some((change) => change.kind === "remarks");
    const release = waitable.length > 0
      && (urgent || (checksTerminal && remarksRead && (botsHeard || graceOver)));
    if (release) {
      // If a review bot posted a quota/skipped notice on this head, include it
      // alongside the real releasing wake (e.g. `checks_passed`) so Ship knows
      // that bot did not review this commit, without ever waking for it alone.
      const headQuotaNotices = headSeenAt !== null && args.remarks
        ? args.remarks.filter((remark) =>
          isReviewQuotaOrSkippedNotice(remark)
          && !(args.ignoredRemarkIds?.has(remark.id))
          && timeMs(remarkAt(remark)) >= timeMs(headSeenAt))
        : [];
      changes = headQuotaNotices.length > 0 ? mergeHeld(due, remarksChange(headQuotaNotices)) : due;
      held = unverified;
    } else if (noChecksDue) {
      changes = due.filter((change) => change.kind === "no_checks");
      held = mergeHeld(waitable, unverified);
    } else {
      changes = [];
      held = mergeHeld(due, unverified);
    }
  } else {
    // News Ship was holding (the watch switched from Ship) goes out now.
    changes = due;
    held = unverified;
  }

  const commentsOnly = changes.length > 0 && changes.every((change) => change.kind === "remarks");
  const progress = headMoved || (changes.length > 0 && !commentsOnly);
  const commentOnlyWakes = (progress ? 0 : previous.commentOnlyWakes) + (commentsOnly ? 1 : 0);
  // News still held is no comment loop: the watch goes on until it is told.
  const exhausted = commentsOnly && commentOnlyWakes >= PR_WATCH_COMMENT_ONLY_WAKE_LIMIT && held.length === 0;

  return {
    changes,
    incomplete: !checksComplete || args.remarks === null || unverified.length > 0,
    next: {
      headSha,
      headSeenAt,
      failedChecks,
      ...(pendingReviewBotChecks.length > 0 ? { pendingReviewBotChecks } : {}),
      passed,
      remarksThrough,
      remarkIds,
      conflicting: conflictingNow,
      checksSeen,
      noChecksSince,
      noChecksTold,
      mergeQueueRemovalId,
      commentOnlyWakes,
      unreadableSince,
      ...(botsHeard ? { botsHeard } : {}),
      held,
    },
    exhausted,
    stop: exhausted ? "exhausted" : null,
  };
}

function snippet(body: string | null | undefined): string {
  const text = stripHtmlDetailsBlocks(
    (body ?? "")
      .replaceAll(REVIEW_STACK_BADGE_BLOCK, " ")
      .replaceAll(/<!--[\s\S]*?-->/g, " "),
  )
    .replaceAll(HTML_TAG_PATTERN, " ")
    .replaceAll(/\s+/g, " ")
    .trim();
  return text.length <= SNIPPET_LENGTH ? text : `${cutTextAtCodePoint(text, SNIPPET_LENGTH - 1).trimEnd()}…`;
}

function listed<T>(items: readonly T[], line: (item: T) => string): string[] {
  const lines = items.slice(0, LISTED_ITEMS).map(line);
  if (items.length > LISTED_ITEMS) lines.push(`  - and ${items.length - LISTED_ITEMS} more`);
  return lines;
}

function remarkWhere(remark: PrWatchRemark): string {
  if (!remark.path) return "";
  return remark.line ? ` on ${remark.path}:${remark.line}` : ` on ${remark.path}`;
}

function remarkSaid(remark: PrWatchRemark): string {
  const body = snippet(remark.body);
  if (body) return `"${body}"`;
  if (remark.reviewState === "approved") return "approved";
  if (remark.reviewState === "changes_requested") return "requested changes";
  return "reviewed";
}

const CHANGE_LABEL: Record<PrWatchChange["kind"], string> = {
  checks_failed: "checks failed",
  checks_passed: "checks passed",
  remarks: "new comments",
  conflicting: "merge conflict",
  no_checks: "no CI reported",
  merge_queue_removed: "dropped from the merge queue",
  merged: "merged",
  closed: "closed",
  unreadable: "unreadable",
};

/** One short phrase, e.g. "2 checks failed, 3 new comments". */
export function summarizePrWatchChanges(changes: readonly PrWatchChange[]): string {
  return changes.map((change) => {
    if (change.kind === "checks_failed") {
      return `${change.failed.length} ${change.failed.length === 1 ? "check" : "checks"} failed`;
    }
    if (change.kind === "remarks") {
      return `${change.remarks.length} new ${change.remarks.length === 1 ? "comment" : "comments"}`;
    }
    return CHANGE_LABEL[change.kind];
  }).join(", ");
}

/**
 * The rule that keeps a PR's list of open work true. ADE shows every
 * unresolved thread as work that waits for a person, so a thread an agent
 * handled and left open is a false alarm on every later visit.
 */
export const PR_THREAD_CLOSEOUT_RULE =
  "Close out every review thread you handle, in the same turn. Fixed it: reply with what changed (`daex prs reply <pr> --thread <id> --body \"...\"`) and resolve it (`daex prs resolve-thread <pr> --thread <id>`). Not changing it: reply with the reason and resolve it. Leave a thread open only when a person must decide, and say what you need from them in the reply.";

/**
 * Standing instructions for Ship. Written for any repository — it names no
 * skill, script, or bot this repo happens to use.
 */
export const PR_SHIP_STANDING_BRIEF = [
  "You are shipping this pull request: keep going until it is merged. Standing instructions:",
  "1. Read every failing check (open its log) and every new review comment before changing anything. Fix CI failures and valid review findings together, then commit and push once.",
  "2. Verify each fix with the narrowest check that proves it — the failing test file, the touched package's typecheck or lint. Do not run the whole suite.",
  "3. Rebase or merge the base branch only when the PR has a real conflict, then re-run the affected checks.",
  `4. ${PR_THREAD_CLOSEOUT_RULE}`,
  "5. When the required checks pass and nothing is left unaddressed, merge the PR with the repository's usual merge method (`gh pr merge` or `daex prs land`).",
  "DAEX wakes you with the next change once CI and the review bots have finished, so end your turn after you push.",
].join("\n");

export type PrWatchWakeContext = {
  mode: PrWatchMode;
  pr: Pick<PrWatchPrInput, "githubPrNumber" | "githubUrl" | "baseBranch" | "headSha">;
  changes: readonly PrWatchChange[];
  stop: PrWatchStopReason | null;
  /** Failing-check log tails keyed by check name, when the reactor fetched them. */
  logExcerpts?: ReadonlyMap<string, string>;
  /** The head's checks this pass, for the card's pass/fail counts. Null when they could not be read. */
  checks?: readonly PrCheck[] | null;
};

/** Pass/fail/running/queued counts of a PR's checks; a skipped or neutral check counts nowhere. */
export function prWatchCheckProgress(checks: readonly PrCheck[]): AdeCardProgress {
  const progress: AdeCardProgress = { passed: 0, failed: 0, running: 0, queued: 0 };
  for (const check of checks) {
    if (check.status === "queued") progress.queued += 1;
    else if (check.status === "in_progress") progress.running += 1;
    else if (isFailedCheck(check)) progress.failed += 1;
    else if (check.conclusion === "success") progress.passed += 1;
  }
  return progress;
}

function changeLines(change: PrWatchChange, ctx: PrWatchWakeContext): string[] {
  const commit = ctx.pr.headSha ? ` on ${ctx.pr.headSha.slice(0, 7)}` : "";
  switch (change.kind) {
    case "checks_failed":
      return [
        `- Checks failed${commit}:`,
        ...listed(change.failed, (check) => {
          const conclusion = check.conclusion && check.conclusion !== "failure" ? ` (${check.conclusion})` : "";
          const excerpt = ctx.logExcerpts?.get(check.name);
          const head = `  - ${check.name}${conclusion}${check.url ? ` ${check.url}` : ""}`;
          return excerpt ? `${head}\n    log tail:\n${excerpt.split("\n").map((line) => `      ${line}`).join("\n")}` : head;
        }),
      ];
    case "checks_passed":
      return [`- All required checks passed${commit}.`];
    case "remarks":
      return [
        `- ${change.remarks.length} new ${change.remarks.length === 1 ? "comment" : "comments"}:`,
        ...listed(change.remarks, (remark) =>
          `  - ${remark.author || "someone"}${remarkWhere(remark)}: ${remarkSaid(remark)}${remark.url ? ` ${remark.url}` : ""}`),
      ];
    case "conflicting":
      return [`- The branch now conflicts with ${ctx.pr.baseBranch}.`];
    case "no_checks":
      return [
        `- No CI check has reported${commit} after ${Math.round(PR_WATCH_NO_CHECKS_GRACE_MS / 60_000)} minutes, so nothing has verified this commit.`
          + ` The repository's workflows may skip these paths${change.draft ? " or draft pull requests" : ""}, or CI may not be set up.`
          + " Do not treat this as a pass; verify the change yourself if it matters.",
      ];
    case "merge_queue_removed":
      return [`- It was removed from the merge queue without merging${mergeQueueReasonText(change.reason)}. DAEX does not re-queue it.`];
    case "merged":
      return ["- The pull request was merged."];
    case "closed":
      return ["- The pull request was closed without merging."];
    case "unreadable":
      return [`- ${change.reason}`];
  }
}

/** GitHub's removal reason in words: ": someone removed it by hand", or nothing. */
function mergeQueueReasonText(reason: string | null): string {
  if (!reason) return "";
  if (reason.toLowerCase() === "manual") return ": someone removed it by hand";
  return `: ${reason}`;
}

function closingLine(ctx: PrWatchWakeContext): string {
  switch (ctx.stop) {
    case "merged":
      return ctx.mode === "ship"
        ? "Shipping is done; DAEX stopped watching. Wrap up and report what landed."
        : "DAEX stopped watching this pull request.";
    case "closed":
      return "DAEX stopped watching this pull request.";
    case "unreadable":
      return `DAEX stopped watching. Check GitHub access, then run \`daex prs watch ${ctx.pr.githubUrl}\` to watch it again.`;
    case "exhausted":
      return `DAEX stopped watching after ${PR_WATCH_COMMENT_ONLY_WAKE_LIMIT} comment-only updates in a row. Run \`daex prs watch ${ctx.pr.githubUrl}\` to watch it again.`;
    default:
      return ctx.mode === "ship"
        ? "Follow your shipping instructions. DAEX keeps watching and wakes you on the next change."
        : `Look into each item and act on it as your task requires. ${ctx.changes.some((change) => change.kind === "remarks") ? `${PR_THREAD_CLOSEOUT_RULE} ` : ""}DAEX keeps watching and wakes you on the next change, so end your turn when you are done. Run \`daex prs unwatch ${ctx.pr.githubUrl}\` when you no longer need updates.`;
  }
}

/** The exact text the agent receives. */
export function buildPrWatchWakeText(ctx: PrWatchWakeContext): string {
  const verb = ctx.mode === "ship" ? "shipping" : "watching";
  const lines = [
    `Update on pull request #${ctx.pr.githubPrNumber} (${ctx.pr.githubUrl}), which DAEX is ${verb} for you:`,
    ...ctx.changes.flatMap((change) => changeLines(change, ctx)),
    "",
  ];
  if (ctx.mode === "ship" && ctx.stop === null) lines.push(PR_SHIP_STANDING_BRIEF, "");
  lines.push(closingLine(ctx));
  return lines.join("\n");
}

function changeRows(change: PrWatchChange, baseBranch: string): AdeCardRow[] {
  switch (change.kind) {
    case "checks_failed":
      return change.failed.map((check) => ({
        icon: "fail",
        tone: "warning",
        text: check.name,
        detail: check.conclusion && check.conclusion !== "failure" ? check.conclusion.replace(/_/g, " ") : null,
      }));
    case "checks_passed":
      return [{ icon: "pass", tone: "success", text: "All required checks passed" }];
    case "remarks":
      return change.remarks.map((remark) => ({
        icon: "info",
        text: `${remark.author || "someone"}${remarkWhere(remark)}`,
        detail: snippet(remark.body) || remarkSaid(remark),
      }));
    case "conflicting":
      return [{ icon: "fail", tone: "warning", text: `Conflicts with ${baseBranch}` }];
    case "no_checks":
      return [{ icon: "info", text: "No CI reported on this commit", detail: change.draft ? "draft" : null }];
    case "merge_queue_removed":
      return [{
        icon: "fail",
        tone: "warning",
        text: "Removed from the merge queue",
        detail: mergeQueueReasonText(change.reason).replace(/^: /, "") || null,
      }];
    case "merged":
      return [{ icon: "pass", tone: "success", text: "Merged" }];
    case "closed":
      return [{ icon: "info", text: "Closed without merging" }];
    case "unreadable":
      return [{ icon: "info", tone: "warning", text: change.reason }];
  }
}

/**
 * The transcript card the wake renders as. The wake message itself is never
 * drawn as a user bubble — the user did not write it — so this card is the
 * whole visible record, with the exact text folded behind it.
 */
export function buildPrWatchWakeCard(ctx: PrWatchWakeContext & { watchId: string; deliveredAt: string }): AdeCardPayload {
  const rows = ctx.changes.flatMap((change) => changeRows(change, ctx.pr.baseBranch));
  const shown = rows.slice(0, 8);
  const status = ctx.stop
    ? "watch stopped"
    : ctx.mode === "ship" ? "shipping" : "watching";
  return {
    cardId: `pr-watch:${ctx.watchId}:${ctx.deliveredAt}`,
    variant: "pr_watch_wake",
    state: "terminal",
    title: `PR #${ctx.pr.githubPrNumber} · ${summarizePrWatchChanges(ctx.changes)}`,
    subtitle: `Agent notified · ${status}`,
    rows: shown,
    ...(rows.length > shown.length ? { rowsTruncated: rows.length - shown.length } : {}),
    // A checks wake shows the counts in place of "checks passed".
    ...(ctx.checks?.length && ctx.changes.some((change) => change.kind === "checks_passed" || change.kind === "checks_failed")
      ? { progress: prWatchCheckProgress(ctx.checks) }
      : {}),
    fallbackText: `PR #${ctx.pr.githubPrNumber}: ${summarizePrWatchChanges(ctx.changes)} — agent notified`,
    createdAt: ctx.deliveredAt,
  };
}

/** What a chat shows about its PR watch. Carried to every client. */
export type PrChatWatchSummary = {
  watchId: string;
  prId: string;
  sessionId: string;
  githubPrNumber: number | null;
  mode: PrWatchMode;
  armedBy: PrWatchArmedBy;
  status: "active" | "stopped";
  startedAt: string;
  stoppedAt: string | null;
  stopReason: PrWatchStopReason | null;
  lastToldAt: string | null;
  lastToldSummary: string | null;
  /** Ship: news found and held until CI and the review bots finish. */
  holding: boolean;
};

/**
 * A chat's live PR watches, as its Work row needs them. Built by the machine
 * that runs the watch and carried on the chat summary, so a row listed from
 * another machine reads the same thing. Absent when no watch is live, or from
 * a host older than this field.
 */
export type SessionActivePrWatch = {
  /** The oldest live watch's start: the row's elapsed counts from here. */
  startedAt: string;
  /** The oldest live watch's PR. Null when its PR row is gone. */
  githubPrNumber: number | null;
  /** How many PRs this chat is watching. Always at least 1. */
  count: number;
  /** Subset with explicit Ship orders. Older hosts only send the total. */
  shipCount?: number;
};

/** What the watch is about, e.g. "PR #2130". Null when its PR row is gone. */
export function prWatchHint(watch: SessionActivePrWatch): string | null {
  if (watch.count > 1) return `${watch.count} pull requests`;
  return watch.githubPrNumber != null ? `PR #${watch.githubPrNumber}` : null;
}

/** A `session_meta_updated` that only says a PR watch started or stopped. */
export function isPrWatchChangedOnlyMetaEvent(event: { type: string }): boolean {
  return isSessionMetaOnly(event, "prWatchChanged");
}

export type SetPrChatWatchArgs = {
  prId: string;
  sessionId: string;
  /** `null` stops watching. */
  mode: PrWatchMode | null;
  armedBy?: PrWatchArmedBy;
};

export type GetPrChatWatchArgs = {
  sessionId?: string;
  prId?: string;
};
