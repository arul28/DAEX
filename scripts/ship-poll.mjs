#!/usr/bin/env node
/**
 * One poll of a PR for the ship loop: CI, review bots, open review threads,
 * review-body findings, new comments and base movement, read together.
 *
 * The ship loop missed review work when an agent wrote its own poll and read
 * only part of this: a time-filtered comment query drops a review that landed
 * while CI ran, and CodeRabbit puts some findings in the review body, outside
 * any thread. This script reads every surface on every run, so a poll cannot
 * be partial. `next` says what the loop does now.
 *
 *   node scripts/ship-poll.mjs [<pr>] [--pr <n>] [--state <path>] [--text | --json] [--help]
 *
 * The state file (`.ade/shipLane/<branch>.json`) supplies `addressedCommentIds`
 * and `addressedReviewFindings`; handled work does not come back.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Status checks that are review bots, not CI. */
const REVIEW_BOT_CHECK = /coderabbit|greptile|devin|bugbot|codex|copilot/i;
/** A bot comment that says the bot did not review, or will not review the next push. */
const BOT_NOTICE = /couldn['’]?t run|usage limit|review limit reached|rate[- ]limit|0 remain|not posted on this PR|review(?:s)? (?:paused|skipped)/i;
const PENDING_CHECK_STATES = new Set(["PENDING", "QUEUED", "IN_PROGRESS", "WAITING", "REQUESTED", "EXPECTED"]);
const FAILED_RUN_CONCLUSIONS = new Set(["failure", "startup_failure", "action_required"]);
/** A run or job that stopped before it could pass or fail: rerun it, do not fix code for it. */
const INTERRUPTED_CONCLUSIONS = new Set(["cancelled", "timed_out"]);
const INTERRUPTED_CHECK_STATE = /^(CANCELLED|TIMED_OUT)$/i;

/**
 * ci.yml's workflow run and its gate check. Only these prove that CI ran on a
 * head: another check (a docs deploy) can register before the CI run does.
 * ci-pass fails whenever a job does not succeed, so it also fails when a job
 * was only cancelled or timed out.
 */
const CI_WORKFLOW = "CI";
const CI_GATE_CHECK = "ci-pass";
/** ci.yml runs for pull requests into main only; any other base needs a dispatch. */
const CI_PR_BASE = "main";

/** One POSIX shell word: a branch name may hold `(`, `$` or a quote. */
function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

/** The Actions run id in a run or job URL, or null. */
function runIdOf(link) {
  return /\/actions\/runs\/(\d+)/.exec(String(link ?? ""))?.[1] ?? null;
}

const HTML_ENTITY_DECODE = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  "#39": "'",
  "#x27": "'",
  apos: "'",
};

/** Decode basic HTML entities in a single pass and collapse whitespace for review-body snippets. */
function cleanReviewHtmlText(raw) {
  return String(raw ?? "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(nbsp|amp|lt|gt|quot|#39|#x27|apos);/gi, (_, key) => HTML_ENTITY_DECODE[key.toLowerCase()] ?? " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Findings a bot wrote in its review body because they sit outside the diff
 * or apply across the architecture.
 *
 * CodeRabbit emits both:
 *   1. "Outside diff range comments" (`<details>` blocks with `cr-comment:v1:<id>`).
 *   2. "Architecture Findings" (`<!-- actionable-architecture-row:start -->` ...
 *      `<!-- severity:<level> -->` ... `<div>...</div>` ... `<!-- actionable-architecture-row:end -->`).
 */
export function parseOutsideDiffFindings(reviewBody, reviewId) {
  const body = String(reviewBody ?? "").replace(/^> ?/gm, "");
  const findings = [];

  const start = body.search(/Outside diff range comments/i);
  if (start !== -1) {
    const section = body.slice(start);
    const end = section.search(/\n---\n/);
    const scoped = end === -1 ? section : section.slice(0, end);
    // A finding's own summary names its file (`<code>file:line</code>`); nested
    // blocks inside it (the agent prompt, an analysis chain) do not.
    const entries = [...scoped.matchAll(/<summary>(.*?)<\/summary>/g)]
      .filter((match) => /<code>[^<]+:\d+(?:-\d+)?<\/code>/.test(match[1]));
    for (const [index, match] of entries.entries()) {
      const summary = match[1];
      const restEnd = entries[index + 1]?.index ?? scoped.length;
      const rest = scoped.slice(match.index + match[0].length, restEnd);
      const location = rest.match(/`([^`\s]+):(\d+)(?:-\d+)?`/) ?? summary.match(/<code>([^<]+):(\d+)<\/code>/);
      const title = rest.match(/\*\*([^*]+)\*\*/)?.[1]
        ?? summary.split("·").map((part) => part.trim()).filter(Boolean)[1]
        ?? summary.replace(/<[^>]+>/g, "").trim();
      const marker = rest.match(/cr-comment:v1:([0-9a-f]+)/)?.[1];
      findings.push({
        key: marker ? `cr:${marker}` : `review:${reviewId}:${findings.length}`,
        reviewId,
        title: title.trim(),
        path: location?.[1] ?? null,
        line: location ? Number(location[2]) : null,
      });
    }
  }

  const archRows = [...body.matchAll(/<!--\s*actionable-architecture-row:start\s*-->([\s\S]*?)<!--\s*actionable-architecture-row:end\s*-->/gi)];
  for (const row of archRows) {
    const block = row[1] ?? "";
    const severity = /<!--\s*severity:([^>\s]+)\s*-->/i.exec(block)?.[1]?.trim().toLowerCase() ?? null;
    const text = cleanReviewHtmlText(block.replace(/<!--[\s\S]*?-->/g, ""));
    if (!text) continue;
    const digest = createHash("sha256")
      .update(`${severity ?? ""}|${text.toLowerCase()}`)
      .digest("hex")
      .slice(0, 12);
    const firstSentence = text.match(/^.{1,160}?[.!?](?:\s|$)/)?.[0]?.trim();
    const title = firstSentence ?? (text.length > 160 ? `${text.slice(0, 159)}…` : text);
    findings.push({
      key: `cr-arch:${digest}`,
      reviewId,
      kind: "architecture",
      severity,
      title,
      body: text,
      path: null,
      line: null,
    });
  }

  return findings;
}

/**
 * Findings Greptile posts outside the diff hunk in a sticky PR issue comment
 * (`<!-- greptile_outside_diff -->` / `<h3>Comments Outside Diff</h3>`).
 * Greptile edits this comment in place to "No findings outside the diff remain."
 * once all outside-diff findings are resolved.
 */
export function parseGreptileOutsideDiffFindings(commentBody, sourceId) {
  const body = String(commentBody ?? "").replace(/\r\n/g, "\n");
  if (!/<!--\s*greptile_outside_diff\s*-->/i.test(body) && !/<h3>\s*Comments Outside Diff\s*<\/h3>/i.test(body)) {
    return [];
  }
  if (/No findings outside the diff remain/i.test(body)) return [];
  const findings = [];
  const bullets = [...body.matchAll(/^- ([^\n]+(?:\n(?!- ).*)*)/gm)];
  for (const match of bullets) {
    const block = match[1] ?? "";
    const firstLine = block.split("\n")[0] ?? "";
    const severity = /<img\b[^>]*\balt=["'](P\d+|critical|major|minor|trivial|high|medium|low)["']/i.exec(firstLine)?.[1]?.toLowerCase() ?? null;
    const rawTitle = /\*\*([\s\S]+?)\*\*/.exec(firstLine)?.[1] ?? "";
    const title = rawTitle.replace(/\\([\\`*_{}[\]()#+\-.!])/g, "$1").trim()
      || cleanReviewHtmlText(firstLine).slice(0, 160);
    if (!title) continue;
    const backtickLoc = /`([^`\s]+):(\d+)(?:-\d+)?`/.exec(firstLine);
    const hrefLoc = /href=["']https?:\/\/github\.com\/[^/]+\/[^/]+\/blob\/[0-9a-f]+\/([^"'#]+)#L(\d+)/i.exec(firstLine);
    const filePath = backtickLoc?.[1] ?? hrefLoc?.[1] ?? null;
    const line = backtickLoc ? Number(backtickLoc[2]) : hrefLoc ? Number(hrefLoc[2]) : null;
    const digest = createHash("sha256")
      .update(`${filePath ?? ""}|${line ?? ""}|${title.toLowerCase()}`)
      .digest("hex")
      .slice(0, 12);
    findings.push({
      key: `greptile-out:${digest}`,
      commentId: sourceId,
      kind: "outside-diff",
      ...(severity ? { severity } : {}),
      title,
      path: filePath,
      line,
    });
  }
  return findings;
}

const isBot = (login) => /\[bot\]$/.test(login ?? "");

/**
 * The poll summary. Pure: every input is data the caller fetched.
 *
 * @param {object} input
 * @param {{state:string,isDraft:boolean,mergeStateStatus:string,headRefOid:string,headRefName?:string,baseRefName:string}} input.pr
 * @param {Array<{name:string,state:string,bucket?:string,link?:string}>} input.checks
 * @param {Array<{id?:number,name:string,status:string,conclusion?:string,attempt?:number,createdAt?:string,url?:string}>} [input.workflowRuns] The head commit's Actions runs.
 * @param {Array} input.issueComments  GitHub issue comments on the PR.
 * @param {Array} input.reviews        GitHub PR reviews.
 * @param {Array} input.threads        GraphQL reviewThreads nodes.
 * @param {number} input.behindBy      Commits the base has that the PR head lacks.
 * @param {boolean} input.localAhead   Local HEAD has commits the remote head lacks.
 * @param {object} input.state         Ship state file contents (may be empty).
 */
export function summarizePoll({
  pr, checks, workflowRuns = [], issueComments, reviews, threads, behindBy, localAhead, state,
  threadsUnavailable = null, rateLimitNotes = [],
}) {
  const addressedComments = new Set((state?.addressedCommentIds ?? []).map(Number));
  const addressedFindings = new Set(state?.addressedReviewFindings ?? []);
  const lastPushAt = state?.lastPushAt ?? null;

  const ciChecks = checks.filter((check) => !REVIEW_BOT_CHECK.test(check.name));
  const botChecks = checks.filter((check) => REVIEW_BOT_CHECK.test(check.name));
  const pending = (check) => PENDING_CHECK_STATES.has(String(check.state).toUpperCase()) || check.bucket === "pending";
  const interrupted = (check) => check.bucket === "cancel" || INTERRUPTED_CHECK_STATE.test(check.state);
  const failed = (check) => !interrupted(check) && (check.bucket === "fail" || /^(FAILURE|ERROR|ACTION_REQUIRED)$/i.test(check.state));
  // A run GitHub queued has no checks until a runner takes its first job, and
  // one that fails at startup never makes any: `gh pr checks` alone would read
  // both as "CI done". The newest run of each workflow counts; a rerun replaces
  // an older attempt.
  const latestRuns = [...new Map([...workflowRuns]
    .sort((a, b) => String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")))
    .map((run) => [run.name, run])).values()];
  const ciRunning = [
    ...ciChecks.filter(pending).map((check) => check.name),
    ...latestRuns.filter((run) => run.status !== "completed").map((run) => `${run.name} (${run.status})`),
  ];
  const failedEntries = [
    ...ciChecks.filter(failed).map((check) => ({ name: check.name, link: check.link ?? null, gate: check.name === CI_GATE_CHECK })),
    ...latestRuns.filter((run) => run.status === "completed" && FAILED_RUN_CONCLUSIONS.has(run.conclusion))
      .map((run) => ({ name: `${run.name} (${run.conclusion})`, link: run.url ?? null, gate: run.name === CI_WORKFLOW })),
  ];
  // Cancelled or timed out is not a code failure: rerun it. A job that stops
  // again after a rerun (its run is on attempt 2 or later) is a failure to fix.
  const attemptByRunId = new Map(workflowRuns.map((run) => [String(run.id), Number(run.attempt ?? 1)]));
  const interruptedEntries = [
    ...ciChecks.filter(interrupted).map((check) => ({ name: `${check.name} (${String(check.state).toLowerCase()})`, link: check.link ?? null })),
    ...latestRuns.filter((run) => run.status === "completed" && INTERRUPTED_CONCLUSIONS.has(run.conclusion))
      .map((run) => ({ name: `${run.name} (${run.conclusion})`, link: run.url ?? null })),
  ];
  const rerunOnce = (entry) => (attemptByRunId.get(runIdOf(entry.link)) ?? 1) <= 1;
  const ciInterrupted = interruptedEntries.filter(rerunOnce);
  // One command per run: `--failed` reruns every failed or cancelled job in it.
  const ciReruns = [...new Set(ciInterrupted.map((entry) => runIdOf(entry.link)).filter(Boolean))]
    .map((runId) => `gh run rerun ${runId} --failed`);
  const stoppedAgain = interruptedEntries.filter((entry) => !rerunOnce(entry));
  // A failed gate (ci-pass, the CI run) beside an interrupted job and no other
  // failure only reports that interruption.
  const realFailures = [...failedEntries.filter((entry) => !entry.gate), ...stoppedAgain];
  const ciFailed = (ciInterrupted.length > 0 && realFailures.length === 0 ? [] : [...failedEntries, ...stoppedAgain])
    .map(({ name, link }) => ({ name, link }));
  // Positive evidence that CI ran on this head. A head pushed seconds ago has
  // no run yet, and an empty list must never read as "CI passed".
  const ciSeen = latestRuns.some((run) => run.name === CI_WORKFLOW) || ciChecks.some((check) => check.name === CI_GATE_CHECK);
  const ciDispatch = !ciSeen && pr.baseRefName !== CI_PR_BASE && pr.headRefName
    ? `gh workflow run ci.yml --ref ${shellQuote(pr.headRefName)}`
    : null;
  const pendingReviewBots = botChecks.filter(pending).map((check) => check.name);

  const openThreads = threads
    .filter((thread) => !thread.isResolved)
    .map((thread) => {
      const first = thread.comments?.nodes?.[0] ?? {};
      return {
        threadId: thread.id,
        commentId: first.databaseId ?? null,
        author: first.author?.login ?? null,
        path: first.path ?? null,
        outdated: Boolean(thread.isOutdated),
        // Handled in code but not yet answered: reply with the fix or the
        // reason it was rejected, then resolve. Not merge-ready until then.
        addressed: addressedComments.has(Number(first.databaseId)),
      };
    });

  const reviewFindings = [
    ...reviews
      .filter((review) => isBot(review.user?.login))
      .flatMap((review) => [
        ...parseOutsideDiffFindings(review.body, review.id),
        ...parseGreptileOutsideDiffFindings(review.body, review.id),
      ].map((finding) => ({
        ...finding,
        author: review.user.login,
        submittedAt: review.submitted_at,
        ...(review.commit_id ? { commitId: review.commit_id } : {}),
      }))),
    ...issueComments
      .filter((comment) => isBot(comment.user?.login))
      .flatMap((comment) => parseGreptileOutsideDiffFindings(comment.body, comment.id).map((finding) => ({
        ...finding,
        author: comment.user.login,
        submittedAt: comment.updated_at ?? comment.created_at ?? null,
      }))),
  ]
    .filter((finding, index, all) => all.findIndex((other) => other.key === finding.key) === index)
    .filter((finding) => !addressedFindings.has(finding.key));

  const sincePush = (timestamp) => !lastPushAt || (timestamp && timestamp > lastPushAt);
  const newComments = [
    ...issueComments
      .filter((comment) => !isBot(comment.user?.login) && !addressedComments.has(Number(comment.id)))
      .filter((comment) => sincePush(comment.created_at))
      .map((comment) => ({ id: comment.id, author: comment.user?.login, type: "issue", body: comment.body })),
    ...reviews
      .filter((review) => !isBot(review.user?.login) && (review.state === "CHANGES_REQUESTED" || String(review.body ?? "").trim()))
      .filter((review) => !addressedComments.has(Number(review.id)) && sincePush(review.submitted_at))
      .map((review) => ({ id: review.id, author: review.user?.login, type: "review", state: review.state, body: review.body })),
  ];

  // A bot whose newest word is a notice: one that could not run reviewed
  // nothing. A notice the same bot has since followed with a review is history.
  const newestByBot = new Map();
  const botEntries = [
    ...issueComments.map((item) => ({ kind: "issue", at: item.updated_at ?? item.created_at ?? "", item })),
    ...reviews.map((item) => ({ kind: "review", at: item.submitted_at ?? item.created_at ?? "", item })),
  ];
  for (const entry of botEntries) {
    const login = entry.item.user?.login;
    if (!isBot(login) || !String(entry.item.body ?? "").trim()) continue;
    const previous = newestByBot.get(login);
    if (!previous || entry.at > previous.at) newestByBot.set(login, entry);
  }
  const noticeByBot = new Map();
  for (const [login, { kind, at, item }] of newestByBot) {
    if (!BOT_NOTICE.test(item.body ?? "")) continue;
    const cleanedLines = String(item.body)
      .replace(/<!--[\s\S]*?-->/g, "")
      .split("\n")
      .map((part) => part
        .replace(/^>+\s*/g, "")
        .replace(/^#+\s*/g, "")
        .replace(/<[^>]+>/g, "")
        .replace(/\(?\[([^\]]*)\]\([^)]*\)\)?/g, "")
        .replace(/\*\*/g, "")
        .replace(/^\[![A-Z]+\]\s*/g, "")
        .trim())
      .filter(Boolean);
    const line = cleanedLines.find((part) => BOT_NOTICE.test(part))
      ?? cleanedLines[0]
      ?? "";
    const commitId = kind === "review" && typeof item.commit_id === "string" && item.commit_id.trim()
      ? item.commit_id.trim()
      : null;
    const currentHead = kind === "review" && commitId
      ? Boolean(pr.headRefOid && commitId === pr.headRefOid)
      : Boolean(sincePush(at));
    noticeByBot.set(login, {
      bot: login,
      at,
      notice: line.slice(0, 200),
      currentHead,
      ...(commitId ? { commitId } : {}),
    });
  }
  // Surface skipped/rate-limited review-bot check descriptions independently of
  // GitHub's status color (e.g. CodeRabbit reports state: "success" with
  // description: "Review rate limited" or "Review skipped: ...").
  for (const check of botChecks) {
    const desc = String(check.description ?? "").trim();
    if (!desc || !BOT_NOTICE.test(desc)) continue;
    const checkBrand = REVIEW_BOT_CHECK.exec(check.name)?.[0]?.toLowerCase() ?? check.name.toLowerCase();
    const alreadyCurrentNotice = [...noticeByBot.values()].some((existing) =>
      existing.currentHead && existing.bot.toLowerCase().includes(checkBrand));
    if (alreadyCurrentNotice) continue;
    noticeByBot.set(`check:${check.name}`, {
      bot: check.name,
      at: pr.headRefOid ?? "",
      notice: desc.slice(0, 200),
      currentHead: true,
      source: "check",
      checkState: String(check.state ?? "").toUpperCase(),
    });
  }
  const botNotices = [...noticeByBot.values()];
  const currentHeadBotNotices = botNotices.filter((notice) => notice.currentHead);
  const historicalBotNotices = botNotices.filter((notice) => !notice.currentHead);

  const merged = pr.state === "MERGED";
  // Only a conflict with the base needs a rebase. Being behind is normal while
  // other PRs land; GitHub merges the branch onto the current base itself.
  const conflicting = pr.mergeStateStatus === "DIRTY";
  const behindBase = behindBy > 0 || pr.mergeStateStatus === "BEHIND" || conflicting;
  const unaddressedThreads = openThreads.filter((thread) => !thread.addressed);
  const fixWork = ciFailed.length > 0 || unaddressedThreads.length > 0 || reviewFindings.length > 0
    || newComments.length > 0 || localAhead;
  const waiting = ciRunning.length > 0 || pendingReviewBots.length > 0 || !ciSeen;

  let next;
  if (merged) next = "merged";
  else if (pr.state !== "OPEN") next = "closed";
  else if (conflicting) next = "rebase";
  else if (ciDispatch) next = "dispatch-ci";
  else if (waiting) next = "wait";
  else if (fixWork) next = "fix";
  else if (ciInterrupted.length > 0) next = "rerun";
  else if (openThreads.length > 0) next = "resolve-threads";
  else if (pr.isDraft) next = "mark-ready";
  else next = "merge";
  // Unread threads are not zero threads: never call the PR ready on them.
  if (threadsUnavailable && (next === "merge" || next === "mark-ready" || next === "resolve-threads")) next = "wait";

  return {
    next,
    headSha: pr.headRefOid,
    baseBranch: pr.baseRefName,
    merged,
    behindBase,
    conflicting,
    ciRunning,
    ciFailed,
    ciInterrupted,
    ciReruns,
    ciSeen,
    ciDispatch,
    reviewBotsRunning: pendingReviewBots.length > 0,
    pendingReviewBots,
    openThreads,
    reviewFindings,
    newComments,
    botNotices,
    currentHeadBotNotices,
    historicalBotNotices,
    localAhead,
    threadsUnavailable,
    rateLimitNotes,
  };
}

function run(command, args, options = {}) {
  return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options }).trim();
}

const THREADS_QUERY = `query($o:String!,$r:String!,$n:Int!,$after:String){repository(owner:$o,name:$r){pullRequest(number:$n){reviewThreads(first:100,after:$after){pageInfo{hasNextPage endCursor}nodes{id isResolved isOutdated comments(first:1){nodes{databaseId author{login} path}}}}}}}`;

/** GitHub refused the call because a rate-limit bucket is spent. */
function isRateLimited(error) {
  return /rate limit/i.test(`${error?.stderr ?? ""} ${error?.message ?? ""}`);
}

/** When the GraphQL bucket resets, read from `rate_limit` (which spends no quota). */
function graphqlResetAt() {
  try {
    const reset = Number(run("gh", ["api", "rate_limit", "-q", ".resources.graphql.reset"]));
    return reset > 0 ? new Date(reset * 1_000).toISOString() : null;
  } catch {
    return null;
  }
}

function originRepo(root) {
  const url = run("git", ["remote", "get-url", "origin"], { cwd: root });
  const match = /github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(url);
  if (!match) throw new Error(`cannot read the GitHub repository from origin (${url})`);
  return [match[1], match[2]];
}

/** `gh pr view` over REST, in its field names, for when GraphQL is spent. */
function restPr(owner, repo, prRef, branch) {
  let number = prRef ? /(\d+)\/?$/.exec(String(prRef))?.[1] : null;
  if (!number) {
    const [found] = JSON.parse(run("gh", ["api", `repos/${owner}/${repo}/pulls?head=${owner}:${branch}&state=all&per_page=1`]));
    if (!found) throw new Error(`no PR found for branch ${branch}`);
    number = found.number;
  }
  const data = JSON.parse(run("gh", ["api", `repos/${owner}/${repo}/pulls/${number}`]));
  return {
    number: data.number,
    state: data.merged_at ? "MERGED" : String(data.state).toUpperCase(),
    isDraft: Boolean(data.draft),
    mergeStateStatus: String(data.mergeable_state ?? "unknown").toUpperCase(),
    headRefOid: data.head.sha,
    headRefName: data.head.ref,
    baseRefName: data.base.ref,
    url: data.html_url,
  };
}

// timed_out stays "fail", as `gh pr checks` reports it; summarizePoll reads
// it as interrupted by its state.
const FAILED_CHECK_CONCLUSIONS = new Set(["failure", "timed_out", "action_required", "startup_failure"]);

/** The `gh pr checks` bucket for a REST check run. */
function checkBucket(done, conclusion) {
  if (!done) return "pending";
  if (conclusion === "cancelled") return "cancel";
  if (FAILED_CHECK_CONCLUSIONS.has(conclusion)) return "fail";
  if (conclusion === "skipped" || conclusion === "neutral") return "skipping";
  return "pass";
}

/** `gh pr checks` over REST (check runs + commit statuses), for when GraphQL is spent. */
function restChecks(owner, repo, sha) {
  const runs = JSON.parse(run("gh", ["api", "--paginate", "--slurp", `repos/${owner}/${repo}/commits/${sha}/check-runs?per_page=100`]))
    .flatMap((page) => page.check_runs ?? []);
  const newestRun = new Map();
  for (const checkRun of runs) {
    const previous = newestRun.get(checkRun.name);
    if (!previous || String(checkRun.started_at ?? "") > String(previous.started_at ?? "")) newestRun.set(checkRun.name, checkRun);
  }
  const fromRuns = [...newestRun.values()].map((checkRun) => {
    const done = checkRun.status === "completed";
    const conclusion = String(checkRun.conclusion ?? "");
    const description = [checkRun.output?.title, checkRun.output?.summary]
      .map((part) => String(part ?? "").trim())
      .filter(Boolean)
      .join(" — ")
      .slice(0, 300) || null;
    return {
      name: checkRun.name,
      state: (done ? conclusion : checkRun.status).toUpperCase(),
      bucket: checkBucket(done, conclusion),
      link: checkRun.html_url ?? checkRun.details_url ?? null,
      ...(description ? { description } : {}),
    };
  });
  const statuses = JSON.parse(run("gh", ["api", `repos/${owner}/${repo}/commits/${sha}/status`])).statuses ?? [];
  const fromStatuses = statuses.map((status) => {
    const description = String(status.description ?? "").trim() || null;
    return {
      name: status.context,
      state: String(status.state).toUpperCase(),
      bucket: status.state === "pending" ? "pending" : status.state === "success" ? "pass" : "fail",
      link: status.target_url ?? null,
      ...(description ? { description } : {}),
    };
  });
  return [...fromRuns, ...fromStatuses];
}

function fetchThreads(owner, repo, number) {
  const nodes = [];
  let after = null;
  for (;;) {
    const args = ["api", "graphql", "-f", `query=${THREADS_QUERY}`, "-F", `o=${owner}`, "-F", `r=${repo}`, "-F", `n=${number}`];
    if (after) args.push("-f", `after=${after}`);
    const page = JSON.parse(run("gh", args)).data.repository.pullRequest.reviewThreads;
    nodes.push(...page.nodes);
    if (!page.pageInfo.hasNextPage) return nodes;
    after = page.pageInfo.endCursor;
  }
}

function readState(statePath) {
  try {
    return JSON.parse(fs.readFileSync(statePath, "utf8"));
  } catch {
    return {};
  }
}

const USAGE = "Usage: node scripts/ship-poll.mjs [<pr-number-or-url>] [--pr <n>] [--state <path>] [--text | --json] [--help]\n";

export function parseArgs(argv) {
  const options = { pr: null, statePath: null, text: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--pr") options.pr = argv[++index];
    else if (arg === "--state") options.statePath = argv[++index];
    else if (arg === "--text") options.text = true;
    else if (arg === "--json") options.text = false;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (!arg.startsWith("-") && !options.pr && /^(?:#?\d+|https?:\/\/\S+\/pull\/\d+\/?)$/i.test(arg)) {
      options.pr = arg.replace(/^#/, "");
    } else throw new Error(`Unknown option: ${arg}`);
  }
  return options;
}

export function formatText(summary) {
  const lines = [`next: ${summary.next}  head ${summary.headSha.slice(0, 9)} → ${summary.baseBranch}${summary.behindBase ? " (behind base)" : ""}`];
  if (summary.ciDispatch) lines.push(`ci: no CI on this head (base is not ${CI_PR_BASE}); start it: ${summary.ciDispatch}`);
  lines.push(`ci: ${summary.ciSeen ? "" : "no CI run on this head yet, "}${summary.ciRunning.length} running, ${summary.ciFailed.length} failed, ${summary.ciInterrupted.length} cancelled or timed out${summary.ciFailed.map((check) => `\n  FAIL ${check.name} ${check.link ?? ""}`).join("")}${summary.ciInterrupted.map((check) => `\n  STOPPED ${check.name} ${check.link ?? ""}`).join("")}${summary.ciReruns.map((command) => `\n  RERUN ${command}`).join("")}`);
  lines.push(`review bots running: ${summary.pendingReviewBots.join(", ") || "none"}`);
  if (summary.rateLimitNotes?.length) lines.push(`rate limit: ${summary.rateLimitNotes.join("; ")}`);
  lines.push(summary.threadsUnavailable ? `open threads: NOT READ (${summary.threadsUnavailable})` : `open threads: ${summary.openThreads.length}${summary.openThreads.map((thread) => `\n  ${thread.addressed ? "answer+resolve" : "FIX"} ${thread.commentId} ${thread.author} ${thread.path ?? ""}${thread.outdated ? " (outdated)" : ""}`).join("")}`);
  lines.push(`review-body findings: ${summary.reviewFindings.length}${summary.reviewFindings.map((finding) => {
    const loc = finding.path
      ? `${finding.path}${finding.line != null ? `:${finding.line}` : ""}`
      : finding.kind === "architecture"
        ? `[architecture${finding.severity ? `/${finding.severity}` : ""}]`
        : "";
    return `\n  ${finding.key} ${finding.author}${loc ? ` ${loc}` : ""} ${finding.title}`;
  }).join("")}`);
  lines.push(`new comments: ${summary.newComments.length}${summary.newComments.map((comment) => `\n  ${comment.id} ${comment.author} (${comment.type})`).join("")}`);
  const currentNotices = summary.currentHeadBotNotices ?? summary.botNotices.filter((notice) => notice.currentHead !== false);
  const historicalNotices = summary.historicalBotNotices ?? summary.botNotices.filter((notice) => notice.currentHead === false);
  lines.push(`bot notices (current head): ${currentNotices.length}${currentNotices.map((notice) => `\n  ${notice.bot}: ${notice.notice}`).join("")}`);
  if (historicalNotices.length > 0) {
    lines.push(`bot notices (historical): ${historicalNotices.length}${historicalNotices.map((notice) => `\n  ${notice.bot} (${notice.commitId ? notice.commitId.slice(0, 7) : notice.at}): ${notice.notice}`).join("")}`);
  }
  if (summary.localAhead) lines.push("local HEAD is ahead of the remote head (held commits)");
  return lines.join("\n");
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(USAGE);
    return;
  }
  const root = run("git", ["rev-parse", "--show-toplevel"]);
  const branch = run("git", ["branch", "--show-current"]);
  // Read PR metadata and checks over REST first to conserve the shared
  // 5,000-pt/hr GraphQL bucket for review-thread resolution (GraphQL-only).
  const rateLimitNotes = [];
  let graphqlSpent = false;
  const noteGraphqlSpent = (what) => {
    if (!graphqlSpent) {
      const resetAt = graphqlResetAt();
      rateLimitNotes.push(`GitHub GraphQL rate limit spent${resetAt ? `; resets ${resetAt}` : ""}`);
    }
    graphqlSpent = true;
    rateLimitNotes.push(what);
  };
  let pr;
  let owner;
  let repo;
  let usedRestPr = false;
  try {
    [owner, repo] = originRepo(root);
    pr = restPr(owner, repo, options.pr, branch);
    usedRestPr = true;
  } catch (restError) {
    try {
      pr = JSON.parse(run("gh", [
        "pr", "view", ...(options.pr ? [options.pr] : []),
        "--json", "number,state,isDraft,mergeStateStatus,headRefOid,headRefName,baseRefName,url",
      ]));
      [owner, repo] = new URL(pr.url).pathname.split("/").filter(Boolean);
    } catch (error) {
      if (!isRateLimited(error)) throw restError;
      noteGraphqlSpent("PR read over REST");
      throw restError;
    }
  }
  if (!owner || !repo) {
    [owner, repo] = new URL(pr.url).pathname.split("/").filter(Boolean);
  }
  const statePath = options.statePath
    ?? path.join(root, ".ade", "shipLane", `${pr.headRefName.replaceAll("/", "__")}.json`);
  let checks;
  if (usedRestPr || graphqlSpent) {
    checks = restChecks(owner, repo, pr.headRefOid);
  } else {
    let checksJson;
    try {
      checksJson = run("gh", ["pr", "checks", String(pr.number), "--json", "name,state,bucket,link"]);
    } catch (error) {
      checksJson = String(error.stdout ?? "").trim();
      if (!checksJson && /no checks reported/i.test(String(error.stderr ?? ""))) checksJson = "[]";
      if (!checksJson && isRateLimited(error)) noteGraphqlSpent("checks read over REST");
      else if (!checksJson) throw error;
    }
    checks = graphqlSpent ? restChecks(owner, repo, pr.headRefOid) : JSON.parse(checksJson || "[]");
  }
  const workflowRuns = JSON.parse(run("gh", [
    "api", `repos/${owner}/${repo}/actions/runs?head_sha=${pr.headRefOid}&per_page=100`,
    "-q", "[.workflow_runs[] | {id, name, status, conclusion, attempt: .run_attempt, createdAt: .created_at, url: .html_url}]",
  ]) || "[]");
  const slurp = (endpoint) => JSON.parse(run("gh", ["api", "--paginate", "--slurp", endpoint])).flat();
  const issueComments = slurp(`repos/${owner}/${repo}/issues/${pr.number}/comments`);
  const reviews = slurp(`repos/${owner}/${repo}/pulls/${pr.number}/reviews`);
  // Thread resolution exists only in GraphQL: with that bucket spent the
  // threads are unread, and the poll says so instead of reporting none.
  let threads = [];
  let threadsUnavailable = null;
  if (!graphqlSpent) {
    try {
      threads = fetchThreads(owner, repo, pr.number);
    } catch (error) {
      if (!isRateLimited(error)) throw error;
      noteGraphqlSpent("review threads not read");
    }
  }
  if (graphqlSpent) {
    threadsUnavailable = rateLimitNotes[0] ?? "GitHub GraphQL rate limit spent";
  }
  const behindBy = Number(run("gh", [
    "api", `repos/${owner}/${repo}/compare/${pr.baseRefName}...${pr.headRefOid}`, "-q", ".behind_by",
  ])) || 0;
  let localAhead = false;
  if (branch === pr.headRefName) {
    try {
      localAhead = Number(run("git", ["rev-list", "--count", `${pr.headRefOid}..HEAD`], { cwd: root })) > 0;
    } catch {
      // The remote head is not in this clone yet; fetch it to compare.
      run("git", ["fetch", "origin", pr.headRefName], { cwd: root });
      localAhead = Number(run("git", ["rev-list", "--count", `${pr.headRefOid}..HEAD`], { cwd: root })) > 0;
    }
  }
  const summary = summarizePoll({
    pr, checks, workflowRuns, issueComments, reviews, threads, behindBy, localAhead, state: readState(statePath),
    threadsUnavailable, rateLimitNotes,
  });
  process.stdout.write(options.text ? `${formatText(summary)}\n` : `${JSON.stringify(summary, null, 2)}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`ship-poll failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
