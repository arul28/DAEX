/**
 * The event filter of a routine (an automation trigger, or a bot's event
 * routine), as both a machine and DAEX Cloud's server read it.
 *
 * A resting cloud computer names the topics it listens to; for each topic it
 * may also name filters (`CloudEventWakesRequest.filters`). The webhook relay
 * sends a delivery's facts with the topic, and the account server runs
 * `routineEventFiltersMatch` before it wakes the computer, so an event no
 * routine wants never wakes (and bills) a computer. The woken computer still
 * runs its full trigger match (`triggerMatches` in the desktop's
 * automationService.ts) on the stored event: the server's check is a
 * pre-filter.
 *
 * So the rule here is **never stricter than the machine**. A fact the relay
 * did not send (left out, `undefined`) passes every condition that reads it,
 * and a regex or webhook condition that fails only on a clipped text passes
 * too: a wake too many costs a few minutes of a computer, a wake too few
 * loses the person's routine. Where a fact is present, the conditions read it
 * exactly as `triggerMatches` and `firstFailingWebhookFilter` do (the same
 * aliases, globs, case rules and regex flags), so one routine reads the same
 * on a machine and on the server.
 *
 * Pure and Worker-safe: no Node or DOM APIs. Imported by the desktop, the
 * brain, the account server and the webhook relay.
 */

import {
  WEBHOOK_REGEX_INPUT_MAX_CHARS,
  firstFailingWebhookFilter,
  normalizeWebhookFilters,
} from "./automationWebhooks";
import type { AutomationTrigger, AutomationWebhookFilter } from "./types/config";

/**
 * The trigger types the server can check: the events the webhook relay
 * stores (GitHub repository events, Linear, custom webhooks). Time, local git,
 * lane, file, chat and Cursor triggers happen on a machine and are never a
 * server wake filter (`routineEventFilterFromTrigger` answers null for them).
 */
export const ROUTINE_EVENT_TYPES = [
  "github.pr_opened",
  "github.pr_updated",
  "github.pr_merged",
  "github.pr_closed",
  "github.pr_commented",
  "github.pr_review_submitted",
  "github.workflow_run_completed",
  "github.issue_opened",
  "github.issue_edited",
  "github.issue_closed",
  "github.issue_labeled",
  "github.issue_commented",
  "linear.issue_created",
  "linear.issue_updated",
  "linear.issue_assigned",
  "linear.issue_status_changed",
  "linear.issue_labeled",
  "linear.comment_created",
  "linear.project_update_posted",
  "linear.initiative_update_posted",
  "linear.user_joined",
  "linear.agent_delegated",
  "linear.agent_mentioned",
  "github-webhook",
  "webhook",
] as const;
export type RoutineEventType = (typeof ROUTINE_EVENT_TYPES)[number];

/** Legacy names a stored trigger may still carry (`LEGACY_GITHUB_PR_TRIGGER_ALIASES`, `normalizeTriggerType`). */
const TYPE_ALIASES: Readonly<Record<string, RoutineEventType>> = {
  "git.pr_opened": "github.pr_opened",
  "git.pr_updated": "github.pr_updated",
  "git.pr_merged": "github.pr_merged",
  "git.pr_closed": "github.pr_closed",
};

/** A type's canonical name, or null when the server cannot check it. */
export function routineEventType(type: string | null | undefined): RoutineEventType | null {
  const raw = (type ?? "").trim();
  const canonical = TYPE_ALIASES[raw] ?? raw;
  return (ROUTINE_EVENT_TYPES as readonly string[]).includes(canonical) ? canonical as RoutineEventType : null;
}

/**
 * One routine's filter: the fields of an `AutomationTrigger` that an event's
 * facts can answer, with the same meaning. Every field set must pass; a field
 * left out (or an empty list) passes anything.
 */
export type RoutineEventFilter = {
  type: RoutineEventType;
  /** Glob (`*`), case-insensitive. For `github.pr_merged`, the target branch when `targetBranch` is left out. */
  branch?: string;
  /** `github.pr_merged`: glob on the branch merged into. */
  targetBranch?: string;
  /** The event name exactly (`trigger.event`). */
  event?: string;
  /** Logins; case, a leading `@` and a `[bot]` suffix are ignored. Any one matches. */
  authors?: string[];
  /** Every one must be on the issue or PR (for `linear.issue_labeled`, among the labels just added). */
  labels?: string[];
  /** Any one in the summary or keywords, case-insensitive. */
  keywords?: string[];
  /** Case-insensitive regex on the title / body; a pattern that does not compile matches nothing. */
  titleRegex?: string;
  bodyRegex?: string;
  /** Glob on `owner/name`. */
  repo?: string;
  draftState?: "draft" | "ready" | "any";
  /** Linear: globs on the issue's project, team and assignee. */
  project?: string;
  team?: string;
  assignee?: string;
  /** Linear: `From -> To` exactly. */
  stateTransition?: string;
  /** Linear: any one of these fields changed. */
  changedFields?: string[];
  /** A transient wait must never wake a resting computer after expiry. */
  waitUntil?: string;
  linearIssue?: string;
  linearState?: string;
  /** GitHub: PR or issue numbers; any one matches. */
  numbers?: number[];
  /** GitHub `workflow_run_completed`: exact run id (decimal positive safe integer string). */
  runId?: string;
  /** GitHub `workflow_run_completed`: minimum eligible `run_attempt` (rejects delayed older attempts). */
  minRunAttempt?: number;
  /** GitHub `workflow_run_completed`: workflow name, path, or filename (case-insensitive). */
  workflow?: string;
  /** GitHub `workflow_run_completed`: exact 40-char lowercase commit SHA. */
  sha?: string;
  /** Custom webhooks: the hook, and its "only run when" conditions (`AutomationWebhookFilter`). */
  webhook?: { hookId: string; filters?: AutomationWebhookFilter[] };
};

/**
 * What the webhook relay sends about one delivery: normalized, clipped, at
 * most `ROUTINE_EVENT_FACTS_MAX_CHARS` as JSON (`clipRoutineEventFacts`).
 * Leave a field out when the event does not say it; never send an empty
 * string for "unknown" (empty means "said, and empty").
 */
export type RoutineEventFacts = {
  type: string;
  eventName?: string | null;
  repo?: string | null;
  /** A sparse Linear update can map to different types for saved rules and one-shot waits. */
  linearAudience?: "rule" | "wait";
  linearIssueId?: string;
  linearIdentifier?: string;
  linearState?: string;
  /** GitHub: PR or issue number. */
  number?: number | null;
  /** GitHub `workflow_run_completed`: canonical run id string. */
  runId?: string | null;
  /** GitHub `workflow_run_completed`: attempt number (1-based). */
  runAttempt?: number | null;
  workflowName?: string | null;
  workflowPath?: string | null;
  /** GitHub `workflow_run_completed`: the event that started the run (`push`, `pull_request_target`, …). */
  workflowEvent?: string | null;
  sha?: string | null;
  conclusion?: string | null;
  headRepo?: string | null;
  branch?: string | null;
  targetBranch?: string | null;
  author?: string | null;
  labels?: string[] | null;
  title?: string | null;
  body?: string | null;
  /** True when `body` was cut: a body condition that fails on it passes. */
  bodyClipped?: boolean;
  summary?: string | null;
  keywords?: string[] | null;
  draftState?: "draft" | "ready" | null;
  project?: string | null;
  team?: string | null;
  assignee?: string | null;
  stateTransition?: string | null;
  changedFields?: string[] | null;
  /** Routing identity when oversized headers or query fields displaced the webhook. */
  clippedHookId?: string;
  webhook?: {
    hookId: string;
    body?: unknown;
    headers?: Record<string, string>;
    query?: Record<string, string>;
    /** True when `body` was left out or cut for size: a `body.*` condition that fails passes. */
    bodyClipped?: boolean;
  } | null;
};

/** The JSON size the relay keeps facts under; the server refuses larger. */
export const ROUTINE_EVENT_FACTS_MAX_CHARS = 16_000;
/** Filters one topic of one computer may hold. */
export const ROUTINE_EVENT_FILTERS_PER_TOPIC = 20;
/** PR/issue numbers one filter may hold (`RoutineEventFilter.numbers`). */
export const ROUTINE_EVENT_NUMBERS_MAX = 100;

const LIST_MAX = 20;
const TEXT_MAX = 500;
const WORKFLOW_RUN_ID_RE = /^[1-9]\d{0,15}$/;
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const GITHUB_URL_RE = /^https:\/\/github\.com\/[^\s\x00-\x1f\x7f]+$/i;

/** Valid bounded `https://github.com/...` URL with no whitespace or control characters, or undefined. */
export function normalizeGithubUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > TEXT_MAX) return undefined;
  return GITHUB_URL_RE.test(trimmed) ? trimmed : undefined;
}

/** Canonical decimal positive safe integer string (<= Number.MAX_SAFE_INTEGER), or null. */
export function normalizeWorkflowRunId(raw: unknown): string | null {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw > 0 ? String(raw) : null;
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!WORKFLOW_RUN_ID_RE.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 && String(parsed) === trimmed ? trimmed : null;
}

/** Exact 40-character lowercase hex SHA, or null. */
export function normalizeWorkflowSha(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  return FULL_SHA_RE.test(trimmed) ? trimmed : null;
}

/** Normalize workflow path consistently across OSes (strip leading ./, backslash -> /, strip @ref). */
export function normalizeWorkflowRef(raw: string): string {
  return raw
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\//, "")
    .replace(/@.+$/, "")
    .trim()
    .toLowerCase();
}

/**
 * Matches a workflow selector (display name, repo-relative path, or workflow filename)
 * against a GitHub workflow run's `name` and `path`, cross-OS without `node:path`.
 * Display names are compared literally (preserving `@` in names like `Publish @daex-dev/sdk`);
 * `@ref` stripping applies only to workflow paths.
 */
export function workflowMatchesSelector(
  selector: string,
  workflowName?: string | null,
  workflowPath?: string | null,
): boolean {
  const rawWanted = selector.trim().toLowerCase();
  if (!rawWanted) return false;
  if (typeof workflowName === "string" && workflowName.trim().toLowerCase() === rawWanted) return true;
  const wantedPath = normalizeWorkflowRef(selector);
  if (!wantedPath) return false;
  if (typeof workflowPath === "string" && workflowPath.trim()) {
    const normalizedPath = normalizeWorkflowRef(workflowPath);
    if (normalizedPath === wantedPath) return true;
    if (!wantedPath.includes("/")) {
      const segments = normalizedPath.split("/").filter(Boolean);
      const file = segments[segments.length - 1];
      if (file && file === wantedPath) return true;
    }
  }
  return false;
}

export function workflowRunFilterHasSelector(
  filter: Pick<RoutineEventFilter, "runId" | "workflow" | "branch" | "sha">,
): boolean {
  return Boolean(filter.runId || filter.workflow || filter.branch || filter.sha);
}

/**
 * Shared exact matcher for `github.workflow_run_completed` waits.
 * Used identically by DAEX Cloud pre-filtering (`routineEventMatches`) and the local wait registry.
 */
export function workflowRunMatchesFilter(
  filter: Pick<RoutineEventFilter, "runId" | "minRunAttempt" | "workflow" | "branch" | "sha" | "repo">,
  facts: Pick<RoutineEventFacts, "repo" | "headRepo" | "runId" | "runAttempt" | "workflowName" | "workflowPath" | "workflowEvent" | "branch" | "sha" | "conclusion">,
): boolean {
  if (!workflowRunFilterHasSelector(filter)) return false;
  if (filter.runId) {
    if (!facts.runId || facts.runId !== filter.runId) return false;
  } else {
    // Ignore skipped runs unless explicitly targeted by run ID.
    if (facts.conclusion?.trim().toLowerCase() === "skipped") return false;
  }
  if (filter.minRunAttempt !== undefined && (facts.runAttempt ?? 1) < filter.minRunAttempt) {
    return false;
  }
  // Require same-repo head for all non-runId waits (including SHA-only) AND whenever branch/workflow
  // is paired with runId, so untrusted fork workflow runs cannot spoof same-repo conditions.
  if (!filter.runId || filter.branch || filter.workflow) {
    if (!facts.repo || !facts.headRepo || facts.headRepo.toLowerCase() !== facts.repo.toLowerCase()) return false;
    // A fork's pull request can start a `pull_request_target` run that reports the base repository as its head.
    if (facts.workflowEvent?.trim().toLowerCase() === "pull_request_target") return false;
  }
  if (filter.workflow && !workflowMatchesSelector(filter.workflow, facts.workflowName, facts.workflowPath)) return false;
  if (filter.branch && facts.branch !== filter.branch) return false;
  if (filter.sha) {
    const actualSha = facts.sha?.trim().toLowerCase();
    if (!actualSha || actualSha !== filter.sha.toLowerCase()) return false;
  }
  return true;
}

export type WorkflowRunWaitFact = RoutineEventFacts & {
  type: "github.workflow_run_completed";
  runId: string;
  runAttempt: number;
  htmlUrl?: string;
};

/**
 * Extracts `github.workflow_run_completed` wait facts from a GitHub `workflow_run`
 * webhook payload (works identically on un-slimmed relay payloads and slimmed stored payloads).
 * Returns null for `requested`/`in_progress` or malformed payloads.
 */
export function workflowRunWaitFact(payload: Record<string, unknown>): WorkflowRunWaitFact | null {
  const action = typeof payload.action === "string" ? payload.action.trim().toLowerCase() : "";
  if (action !== "completed") return null;
  const run = payload.workflow_run;
  if (!run || typeof run !== "object" || Array.isArray(run)) return null;
  const runObj = run as Record<string, unknown>;
  const runId = normalizeWorkflowRunId(runObj.id);
  if (!runId) return null;
  const attemptRaw = runObj.run_attempt;
  const runAttempt = typeof attemptRaw === "number" && Number.isSafeInteger(attemptRaw) && attemptRaw > 0 ? attemptRaw : 1;
  const readStr = (obj: Record<string, unknown> | null, key: string): string | undefined => {
    const value = obj?.[key];
    return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
  };
  const readObj = (obj: Record<string, unknown> | null, key: string): Record<string, unknown> | null => {
    const value = obj?.[key];
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  };
  const workflowObj = readObj(payload, "workflow");
  const repoObj = readObj(payload, "repository") ?? readObj(runObj, "repository");
  const headRepoObj = readObj(runObj, "head_repository");
  const actorObj = readObj(runObj, "triggering_actor") ?? readObj(runObj, "actor");
  const repo = readStr(repoObj, "full_name");
  const headRepo = readStr(headRepoObj, "full_name") ?? null;
  const workflowName = readStr(runObj, "name") ?? readStr(workflowObj, "name") ?? null;
  const workflowPath = readStr(runObj, "path") ?? readStr(workflowObj, "path") ?? null;
  const workflowEvent = readStr(runObj, "event")?.toLowerCase();
  const branch = typeof runObj.head_branch === "string" && runObj.head_branch.trim().length > 0 ? runObj.head_branch.trim() : null;
  const sha = normalizeWorkflowSha(runObj.head_sha) ?? null;
  const conclusion = readStr(runObj, "conclusion")?.toLowerCase() ?? null;
  const htmlUrl = normalizeGithubUrl(runObj.html_url);
  const actor = readStr(actorObj, "login");
  return {
    type: "github.workflow_run_completed",
    eventName: "workflow_run",
    ...(repo ? { repo } : {}),
    runId,
    runAttempt,
    workflowName,
    workflowPath,
    ...(workflowEvent ? { workflowEvent } : {}),
    branch,
    sha,
    conclusion,
    headRepo,
    ...(actor ? { author: actor } : {}),
    ...(htmlUrl ? { htmlUrl } : {}),
  };
}

/* ── Matching ── */

function globMatches(pattern: string, value: string): boolean {
  const parts = pattern.trim().split("*").map((chunk) => chunk.replace(/[|\\{}()[\]^$+?.]/g, "\\$&"));
  return new RegExp(`^${parts.join(".*")}$`, "i").test(value.trim());
}

/**
 * `matchesGlob` as the machine reads it, with "not said" passing: an empty
 * pattern passes, a fact left out passes, a fact said empty fails.
 */
function globPasses(pattern: string | undefined, fact: string | null | undefined): boolean {
  if (!pattern?.trim()) return true;
  if (fact === undefined) return true;
  const actual = (fact ?? "").trim();
  return actual.length > 0 && globMatches(pattern, actual);
}

const lowerSet = (values: readonly string[] | null | undefined) =>
  new Set((values ?? []).map((value) => value.trim().toLowerCase()).filter(Boolean));

const normalizeAuthor = (login: string) => login.trim().toLowerCase().replace(/^@/, "").replace(/\[bot\]$/, "");

/** A case-insensitive regex on at most `WEBHOOK_REGEX_INPUT_MAX_CHARS` of the text; a cut text that fails passes. */
function regexPasses(pattern: string | undefined, text: string | null | undefined, clipped: boolean): boolean {
  if (!pattern?.trim()) return true;
  if (text === undefined) return true;
  let re: RegExp;
  try {
    re = new RegExp(pattern, "i");
  } catch {
    return false;
  }
  const source = text ?? "";
  if (re.test(source.slice(0, WEBHOOK_REGEX_INPUT_MAX_CHARS))) return true;
  return clipped || source.length > WEBHOOK_REGEX_INPUT_MAX_CHARS;
}

/** Whether one filter wants this event. Pure; see the module note for "never stricter than the machine". */
export function routineEventMatches(filter: RoutineEventFilter, facts: RoutineEventFacts): boolean {
  const type = routineEventType(filter.type);
  if (!type || type !== routineEventType(facts.type)) return false;

  if (facts.linearAudience && facts.linearAudience !== (filter.waitUntil ? "wait" : "rule")) return false;
  if (filter.waitUntil) {
    // A chat wait has exact conditions. Missing or ambiguous facts must not
    // start a paid computer for a delivery its local inbox would ignore.
    if (!(Date.parse(filter.waitUntil) > Date.now())) return false;
    if (filter.targetBranch && facts.targetBranch !== filter.targetBranch) return false;
    if (filter.numbers && facts.number == null) return false;
    if (filter.webhook && (facts.webhook?.hookId ?? facts.clippedHookId) !== filter.webhook.hookId) return false;
    if (type === "github.workflow_run_completed" && !workflowRunMatchesFilter(filter, facts)) return false;
    if (type !== "github.workflow_run_completed" && filter.branch && facts.branch !== filter.branch) return false;
  } else if (type === "github.workflow_run_completed") {
    if (!workflowRunMatchesFilter(filter, facts)) return false;
  }
  if (filter.linearIssue) {
    const issue = filter.linearIssue.toLowerCase();
    const value = /^[a-z][a-z0-9_]*-\d+$/.test(issue) ? facts.linearIdentifier : facts.linearIssueId;
    // A chat only wakes for a positive match. A missing field cannot
    // satisfy the same condition in the host's registry.
    if ((value || filter.waitUntil) && value?.toLowerCase() !== issue) return false;
  }
  if (filter.linearState && (facts.linearState || filter.waitUntil)
    && filter.linearState.toLowerCase() !== facts.linearState?.toLowerCase()) return false;

  if (!filter.waitUntil && type === "github.pr_merged") {
    const expected = (filter.targetBranch ?? filter.branch ?? "").trim();
    if (!globPasses(expected, facts.targetBranch)) return false;
  } else if (!filter.waitUntil && type !== "github.workflow_run_completed") {
    if (!globPasses(filter.branch, facts.branch)) return false;
  }

  if (filter.event?.trim() && facts.eventName !== undefined && filter.event.trim() !== (facts.eventName ?? "").trim()) return false;

  const expectedAuthors = (filter.authors ?? []).map(normalizeAuthor).filter(Boolean);
  if (expectedAuthors.length && facts.author !== undefined) {
    const author = normalizeAuthor(facts.author ?? "");
    if (!author || !expectedAuthors.includes(author)) return false;
  }

  const expectedLabels = (filter.labels ?? []).map((label) => label.trim().toLowerCase()).filter(Boolean);
  if (facts.labels !== undefined) {
    const labels = lowerSet(facts.labels);
    if (expectedLabels.length) {
      if (!expectedLabels.every((label) => labels.has(label))) return false;
    } else if (type === "linear.issue_labeled" && labels.size === 0) {
      // A labeled rule with no label of its own still needs a label to have been added.
      return false;
    }
  }

  const keywords = (filter.keywords ?? []).map((entry) => entry.trim().toLowerCase()).filter(Boolean);
  if (keywords.length && (facts.summary !== undefined || facts.keywords !== undefined)) {
    const haystack = `${facts.summary ?? ""} ${(facts.keywords ?? []).join(" ")}`.toLowerCase();
    if (!keywords.some((entry) => haystack.includes(entry))) return false;
  }

  if (!regexPasses(filter.titleRegex, facts.title, false)) return false;
  if (!regexPasses(filter.bodyRegex, facts.body, facts.bodyClipped === true)) return false;
  if (!globPasses(filter.repo, facts.repo)) return false;
  if (filter.numbers?.length && facts.number !== undefined) {
    if (typeof facts.number !== "number" || !filter.numbers.includes(facts.number)) return false;
  }

  if (filter.draftState && filter.draftState !== "any" && facts.draftState && filter.draftState !== facts.draftState) return false;

  if (!globPasses(filter.project, facts.project)) return false;
  if (!globPasses(filter.team, facts.team)) return false;
  if (!globPasses(filter.assignee, facts.assignee)) return false;
  if (filter.stateTransition?.trim() && facts.stateTransition !== undefined
    && (facts.stateTransition ?? "").trim() !== filter.stateTransition.trim()) {
    return false;
  }
  if (filter.changedFields?.length && facts.changedFields !== undefined) {
    const changed = lowerSet(facts.changedFields);
    if (!filter.changedFields.some((field) => changed.has(field.trim().toLowerCase()))) return false;
  }

  if (filter.webhook) {
    const hook = facts.webhook;
    if (hook !== undefined) {
      if (!hook || hook.hookId !== filter.webhook.hookId) return false;
      const view = { body: hook.body, headers: hook.headers ?? {}, query: hook.query ?? {} };
      const failing = firstFailingWebhookFilter(filter.webhook.filters, view);
      if (failing) {
        const readsBody = failing.path.trim().replace(/^trigger\./, "").split(".")[0] === "body";
        if (!(readsBody && hook.bodyClipped === true)) return false;
        // A cut body cannot fail one condition; the rest must still pass on what was sent.
        const rest = (filter.webhook.filters ?? []).filter((entry) => entry.path.trim().replace(/^trigger\./, "").split(".")[0] !== "body");
        if (firstFailingWebhookFilter(rest, view)) return false;
      }
    }
  }

  return true;
}

/**
 * Whether any of a topic's filters wants this event. No filters (or an empty
 * list) wants every event: a computer that named no filter is woken as before.
 */
export function routineEventFiltersMatch(filters: readonly RoutineEventFilter[] | null | undefined, facts: RoutineEventFacts): boolean {
  if (!filters?.length) return true;
  return filters.some((filter) => routineEventMatches(filter, facts));
}

/* ── Building and reading filters ── */

function text(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, TEXT_MAX) : undefined;
}

function textList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const list = value.map(text).filter((entry): entry is string => Boolean(entry)).slice(0, LIST_MAX);
  return list.length ? list : undefined;
}

/** Sorted unique positive safe integers, at most `ROUTINE_EVENT_NUMBERS_MAX`; null when malformed or over cap. */
function positiveIntList(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.length > ROUTINE_EVENT_NUMBERS_MAX * 2) return null;
  if (value.length === 0) return [];
  const seen = new Set<number>();
  for (const entry of value) {
    if (typeof entry !== "number" || !Number.isSafeInteger(entry) || entry <= 0) return null;
    seen.add(entry);
    if (seen.size > ROUTINE_EVENT_NUMBERS_MAX) return null;
  }
  return [...seen].sort((a, b) => a - b);
}

/**
 * A filter from untrusted JSON (a computer's subscription, a stored
 * `filter_json`): known fields only, short strings, short lists. Null when
 * there is no checkable type, or a webhook filter names no hook.
 */
export function normalizeRoutineEventFilter(raw: unknown): RoutineEventFilter | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const source = raw as Record<string, unknown>;
  const type = routineEventType(typeof source.type === "string" ? source.type : null);
  if (!type) return null;
  const filter: RoutineEventFilter = { type };
  for (const key of ["linearIssue", "linearState", "waitUntil", "branch", "targetBranch", "workflow", "event", "titleRegex", "bodyRegex", "repo", "project", "team", "assignee", "stateTransition"] as const) {
    const value = text(source[key]);
    if (value) filter[key] = value;
  }
  if (source.runId !== undefined) {
    const runId = normalizeWorkflowRunId(source.runId);
    if (!runId) return null;
    filter.runId = runId;
  }
  if (source.minRunAttempt !== undefined) {
    if (typeof source.minRunAttempt !== "number" || !Number.isSafeInteger(source.minRunAttempt) || source.minRunAttempt <= 0) {
      return null;
    }
    filter.minRunAttempt = source.minRunAttempt;
  }
  if (source.sha !== undefined) {
    const sha = normalizeWorkflowSha(source.sha);
    if (!sha) return null;
    filter.sha = sha;
  }
  if (type === "github.workflow_run_completed" && !workflowRunFilterHasSelector(filter)) {
    return null;
  }
  // `author` is the trigger's single-login form; it joins `authors`.
  const authors = [...(textList(source.authors) ?? []), ...(text(source.author) ? [text(source.author)!] : [])].slice(0, LIST_MAX);
  if (authors.length) filter.authors = authors;
  for (const key of ["labels", "keywords", "changedFields"] as const) {
    const value = textList(source[key]);
    if (value) filter[key] = value;
  }
  if (source.draftState === "draft" || source.draftState === "ready" || source.draftState === "any") filter.draftState = source.draftState;
  if (source.numbers !== undefined) {
    const numbers = positiveIntList(source.numbers);
    if (numbers === null) return null;
    if (numbers.length) filter.numbers = numbers;
  }
  if (source.webhook && typeof source.webhook === "object" && !Array.isArray(source.webhook)) {
    const hook = source.webhook as Record<string, unknown>;
    const hookId = text(hook.hookId)?.toLowerCase();
    if (!hookId) return null;
    const filters = normalizeWebhookFilters(hook.filters);
    filter.webhook = filters.length ? { hookId, filters } : { hookId };
  } else if (type === "webhook") {
    return null;
  }
  return filter;
}

/**
 * A topic's filters from untrusted JSON: each one normalized, the unreadable
 * dropped, at most `ROUTINE_EVENT_FILTERS_PER_TOPIC`. One unreadable filter
 * would make the server stricter than the routine it stands for, so when
 * any entry is unreadable the answer is null: wake on every event.
 */
export function normalizeRoutineEventFilters(raw: unknown): RoutineEventFilter[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > ROUTINE_EVENT_FILTERS_PER_TOPIC) return null;
  const filters: RoutineEventFilter[] = [];
  for (const entry of raw) {
    const filter = normalizeRoutineEventFilter(entry);
    if (!filter) return null;
    filters.push(filter);
  }
  return filters;
}

/**
 * The server filter a machine sends for one of its triggers, or null when the
 * server cannot check that trigger (time, local git, lane, file, chat,
 * Cursor) or the trigger limits by something the server cannot see
 * (`activeHours`, a chat, lane names or file paths): such a routine wakes on
 * every event of its topic, and the machine decides.
 */
export function routineEventFilterFromTrigger(trigger: AutomationTrigger): RoutineEventFilter | null {
  if (trigger.activeHours || trigger.sessionId?.trim() || trigger.providers?.length || trigger.namePattern?.trim() || trigger.paths?.length) return null;
  const filter = normalizeRoutineEventFilter(trigger);
  // Desktop `triggerMatches` reads `targetBranch` only on `github.pr_merged`, so drop it on other automation triggers.
  if (filter && filter.type !== "github.pr_merged") delete filter.targetBranch;
  return filter;
}

/* ── Facts ── */

/**
 * Facts cut to `ROUTINE_EVENT_FACTS_MAX_CHARS` as JSON, for the relay: the
 * webhook body goes first (`webhook.bodyClipped`), then the issue or PR body
 * (`bodyClipped`), then the summary; lists keep their first 50 entries and
 * every other string its first 500 characters. A clip only ever makes a
 * condition pass, never fail. Still over, whole facts are left out (a fact
 * left out passes), so the answer is always under the cap.
 */
export function clipRoutineEventFacts(facts: RoutineEventFacts, maxChars = ROUTINE_EVENT_FACTS_MAX_CHARS): RoutineEventFacts {
  const short = (value: string | null | undefined) => (typeof value === "string" ? value.slice(0, TEXT_MAX) : value);
  const list = (value: string[] | null | undefined) => (Array.isArray(value) ? value.slice(0, 50).map((entry) => String(entry).slice(0, TEXT_MAX)) : value);
  const out: RoutineEventFacts = { ...facts };
  for (const key of ["linearIssueId", "linearIdentifier", "linearState", "eventName", "repo", "runId", "workflowName", "workflowPath", "workflowEvent", "sha", "conclusion", "headRepo", "branch", "targetBranch", "author", "title", "draftState", "project", "team", "assignee", "stateTransition"] as const) {
    if (key in out) (out as Record<string, unknown>)[key] = short(out[key] as string | null | undefined);
  }
  for (const key of ["labels", "keywords", "changedFields"] as const) {
    if (key in out) out[key] = list(out[key]);
  }
  const size = () => JSON.stringify(out).length;
  if (size() <= maxChars) return out;
  if (out.webhook && out.webhook.body !== undefined) {
    out.webhook = { ...out.webhook, body: undefined, bodyClipped: true };
    delete out.webhook.body;
    if (size() <= maxChars) return out;
  }
  for (const key of ["body", "summary"] as const) {
    if (typeof out[key] !== "string" || !out[key]) continue;
    if (key === "body") out.bodyClipped = true;
    // JSON escapes make a character weigh more than one, so cut until it fits.
    for (let over = size() - maxChars; over > 0 && out[key]; over = size() - maxChars) {
      const value = out[key] as string;
      out[key] = value.slice(0, Math.max(0, value.length - over));
    }
    if (size() <= maxChars) return out;
  }
  // Still over (huge headers, many long labels): leave facts out, whole, until
  // it fits. A fact left out passes every condition, so this only wakes more.
  for (const key of ["webhook", "body", "summary", "keywords", "labels", "changedFields", "title"] as const) {
    if (size() <= maxChars) break;
    // Keep the routing key separate. A missing webhook still allows a
    // saved rule to evaluate clipped conditions on its host.
    if (key === "webhook" && out.webhook) out.clippedHookId = out.webhook.hookId.slice(0, TEXT_MAX);
    delete out[key];
    if (key === "body") delete out.bodyClipped;
  }
  return out;
}
