/**
 * How a one-time event wait reads: its sentence, its state and its times.
 * Pure words, shared by the Automations page and the chat.
 */

import type { ChatEventWait, CreateEventWaitArgs } from "../../../shared/chatEventWait";
import { sentenceCase } from "../../lib/format";
import { compactRelativeTime } from "./shared";
import { eventLabel } from "./triggerCatalog";
import type { SurfaceTone } from "./webhookSurface";

/** The chat a wait wakes, by its title when the wait was set up. */
export function eventWaitOwner(wait: ChatEventWait): string {
  return wait.sessionTitle?.trim() || "Untitled chat";
}

/** Which conditions an event takes. The wait registry refuses the others. */
export function eventWaitConditions(event: string): {
  /** The PRs or issues to wait for. A PR or issue that isn't open yet has no number to name. */
  numbers: "PR" | "issue" | null;
  targetBranch: boolean;
  workflowRun: boolean;
  issue: boolean;
  state: boolean;
} {
  const opens = event === "github.pr_opened" || event === "github.issue_opened";
  const pr = event.startsWith("github.pr_");
  return {
    numbers: opens ? null : pr ? "PR" : event.startsWith("github.issue_") ? "issue" : null,
    targetBranch: pr && event !== "github.pr_commented",
    workflowRun: event === "github.workflow_run_completed",
    issue: event === "linear.comment_created" || (event.startsWith("linear.issue_") && event !== "linear.issue_created"),
    state: event === "linear.issue_status_changed",
  };
}

/** What happens to the subject: to one of it, and to all of several. */
const PREDICATES: Record<string, { one: string; all: string }> = {
  "github.pr_opened": { one: "is opened", all: "are all opened" },
  "github.pr_updated": { one: "gets new commits or edits", all: "all get new commits or edits" },
  "github.pr_merged": { one: "is merged", all: "are all merged" },
  "github.pr_closed": { one: "is closed without merging", all: "are all closed without merging" },
  "github.pr_commented": { one: "gets a comment", all: "all get a comment" },
  "github.pr_review_submitted": { one: "gets a review", all: "all get a review" },
  "github.issue_opened": { one: "is opened", all: "are all opened" },
  "github.issue_edited": { one: "is edited", all: "are all edited" },
  "github.issue_closed": { one: "is closed", all: "are all closed" },
  "github.issue_labeled": { one: "gets a label", all: "all get a label" },
  "github.issue_commented": { one: "gets a comment", all: "all get a comment" },
  "linear.issue_created": { one: "is created", all: "are all created" },
  "linear.issue_updated": { one: "is updated", all: "are all updated" },
  "linear.issue_assigned": { one: "is assigned", all: "are all assigned" },
  "linear.issue_status_changed": { one: "changes status", all: "all change status" },
  "linear.issue_labeled": { one: "gets a label", all: "all get a label" },
  "linear.comment_created": { one: "gets a comment", all: "all get a comment" },
};

/** Events that read as one fixed clause. */
const CLAUSES: Record<string, string> = {
  "linear.project_update_posted": "a Linear project update is posted",
  "linear.initiative_update_posted": "a Linear initiative update is posted",
  "linear.user_joined": "someone joins the Linear workspace",
  webhook: "the webhook URL is called",
};

/** Past this many, the sentence counts the numbers; the details list them. */
const NAMED_NUMBERS_MAX = 4;

function joinRefs(numbers: readonly number[], word: "and" | "or"): string {
  const refs = numbers.map((number) => `#${number}`);
  return refs.length === 1 ? refs[0]! : `${refs.slice(0, -1).join(", ")} ${word} ${refs[refs.length - 1]}`;
}

type WaitCondition = Pick<
  CreateEventWaitArgs,
  "event" | "numbers" | "match" | "targetBranch" | "runId" | "workflow" | "branch" | "sha" | "issue" | "state"
>;

/** "When PRs #12 and #14 are all merged". Sentence case, no trailing punctuation. */
export function eventWaitSentence(wait: WaitCondition): string {
  const clause = CLAUSES[wait.event];
  if (clause) return `When ${clause}`;
  if (wait.event === "github.workflow_run_completed") {
    const subject = wait.runId && wait.workflow
      ? `workflow ${wait.workflow} (run #${wait.runId})`
      : wait.runId
        ? `workflow run #${wait.runId}`
        : wait.workflow
          ? `workflow ${wait.workflow}`
          : "a workflow run";
    const parts = [
      subject,
      wait.branch ? `on ${wait.branch}` : null,
      wait.sha ? `at ${wait.sha.slice(0, 7)}` : null,
    ].filter(Boolean);
    return `When ${parts.join(" ")} completes`;
  }
  const predicate = PREDICATES[wait.event];
  // An event a newer computer knows and this one does not.
  if (!predicate) return `On ${eventLabel(wait.event)}`;
  if (wait.event.startsWith("linear.")) {
    const moved = wait.state && wait.event === "linear.issue_status_changed" ? `moves to ${wait.state}` : predicate.one;
    return `When ${wait.issue || "a Linear issue"} ${moved}`;
  }
  const noun = wait.event.startsWith("github.pr_") ? "PR" : "issue";
  const numbers = wait.numbers ?? [];
  if (numbers.length === 0) {
    const branch = wait.targetBranch ? ` into ${wait.targetBranch}` : "";
    return `When ${noun === "PR" ? "a PR" : "an issue"}${branch} ${predicate.one}`;
  }
  if (numbers.length === 1) return `When ${noun} ${joinRefs(numbers, "and")} ${predicate.one}`;
  const named = numbers.length <= NAMED_NUMBERS_MAX;
  if (wait.match === "any") {
    return `When ${named ? `${noun} ${joinRefs(numbers, "or")}` : `any of ${numbers.length} ${noun}s`} ${predicate.one}`;
  }
  return `When ${named ? `${noun}s ${joinRefs(numbers, "and")}` : `${numbers.length} ${noun}s`} ${predicate.all}`;
}

type WaitStatus = ChatEventWait["status"];

const STATUS: Record<WaitStatus, { label: string; tone: SurfaceTone; note: string | null }> = {
  waiting: { label: "Waiting", tone: "neutral", note: null },
  ready: { label: "Happened", tone: "info", note: "It happened. The chat wakes as soon as it is free." },
  delivering: { label: "Waking the chat", tone: "info", note: null },
  delivered: { label: "Chat woken", tone: "ok", note: null },
  expired: { label: "Expired", tone: "neutral", note: "Time ran out before the chat was woken." },
  cancelled: { label: "Cancelled", tone: "neutral", note: "The chat wasn't woken." },
  failed: { label: "Failed", tone: "crit", note: null },
};

/** A status as words; one a newer computer sends that this build does not know reads as itself. */
export function eventWaitStatus(status: string): { label: string; tone: SurfaceTone; note: string | null } {
  return STATUS[status as WaitStatus] ?? { label: sentenceCase(status), tone: "neutral", note: null };
}

/** Not over yet: it can still wake its chat. */
export function isActiveEventWait(wait: Pick<ChatEventWait, "status">): boolean {
  return wait.status === "waiting" || wait.status === "ready" || wait.status === "delivering";
}

/** A wait can be cancelled until its chat is being woken. */
export function canCancelEventWait(wait: Pick<ChatEventWait, "status">): boolean {
  return wait.status === "waiting" || wait.status === "ready";
}

/** How far a wait for several PRs or issues has come; null when one event ends it. */
export function eventWaitProgress(wait: Pick<ChatEventWait, "numbers" | "matched" | "match">): { done: number; total: number } | null {
  const numbers = wait.numbers ?? [];
  if (wait.match !== "all" || numbers.length < 2) return null;
  return { done: numbers.filter((number) => wait.matched.includes(number)).length, total: numbers.length };
}

/** "Expires in 3d" while it waits, "Deadline 2h ago" once expired, else when it was set up. */
export function eventWaitTime(
  wait: Pick<ChatEventWait, "status" | "createdAt" | "expiresAt">,
  nowMs: number,
): string | null {
  if (wait.status === "expired") {
    // A wait whose event came but whose chat stayed busy expires a day after this.
    const deadline = compactRelativeTime(wait.expiresAt, nowMs);
    return deadline ? `Deadline ${deadline}` : null;
  }
  // After a match the chat can still accept delivery beyond the event deadline.
  if (wait.status === "ready") return "Delivery pending";
  if (wait.status === "delivering") return null;
  if (wait.status === "waiting") {
    const at = Date.parse(wait.expiresAt);
    if (!Number.isFinite(at)) return null;
    // Its computer closes it a moment later; until then it never reads as "ago".
    return at <= nowMs ? "Expires now" : `Expires ${compactRelativeTime(wait.expiresAt, nowMs)}`;
  }
  const set = compactRelativeTime(wait.createdAt, nowMs);
  return set ? `Set up ${set}` : null;
}

/** The PR's or issue's page on GitHub, when the wait names its repository. */
export function eventWaitNumberUrl(wait: Pick<ChatEventWait, "event" | "repo">, number: number): string | null {
  if (!wait.repo || !/^[\w.-]+\/[\w.-]+$/.test(wait.repo)) return null;
  return `https://github.com/${wait.repo}/${wait.event.startsWith("github.pr_") ? "pull" : "issues"}/${number}`;
}
