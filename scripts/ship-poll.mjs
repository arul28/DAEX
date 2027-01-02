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
const BOT_NOTICE = /couldn['’]?t run|usage limit|review limit reached|rate[- ]limit|trial expired|\b0 remain|not posted on this PR|review(?:s)? (?:paused|skipped|disabled)/i;
/** Stricter matcher for check-run / commit-status descriptions so normal review text does not false-positive. */
const CHECK_BOT_NOTICE = /\b(?:couldn['’]?t run|usage limit|review limit reached|reviews? (?:paused|skipped|disabled)|rate[- ]?limit(?:ed| reached| exceeded)|trial expired|skipped\b[^.\n]*(?:limit|too many files|exceed)|exceed(?:s|ed)? the (?:file )?limit)\b/i;
const PENDING_CHECK_STATES = new Set(["PENDING", "QUEUED", "IN_PROGRESS", "WAITING", "REQUESTED", "EXPECTED", "STALE"]);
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
/** Strip CommonMark fenced code blocks (backtick or tilde, matching char and length >= opener). */
function stripMarkdownFences(text) {
  const out = [];
  let fenceChar = null;
  let fenceLen = 0;
  for (const line of text.split("\n")) {
    if (!fenceChar) {
      const open = /^[ \t]*(`{3,}|~{3,})/.exec(line);
      if (open && !(open[1][0] === "`" && line.slice(open[0].length).includes("`"))) {
        fenceChar = open[1][0];
        fenceLen = open[1].length;
        continue;
      }
      out.push(line);
    } else {
      const close = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fenceChar && close[1].length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }
  return out.join("\n");
}

function parseGreptileOutsideDiffBullets(commentBody, sourceId) {
  const raw = String(commentBody ?? "").replace(/\r\n/g, "\n");
  const markerMatch = /<!--\s*greptile_outside_diff\s*-->|<h3>\s*Comments Outside Diff\s*<\/h3>/i.exec(raw);
  if (!markerMatch) return [];
  const afterMarker = raw.slice(markerMatch.index + markerMatch[0].length);
  const sectionStart = afterMarker.replace(/^\s*(?:<h3>\s*Comments Outside Diff\s*<\/h3>\s*)?/i, "");
  const withoutFences = stripMarkdownFences(sectionStart);
  const nextHeading = withoutFences.search(/\n(?:#{1,3}\s+|<h[1-3]\b[^>]*>)/i);
  const body = nextHeading === -1 ? withoutFences : withoutFences.slice(0, nextHeading);
  const parsedBullets = [];
  const bullets = [...body.matchAll(/^- ([^\n]+(?:\n(?!- ).*)*)/gm)];
  for (const match of bullets) {
    const block = match[1] ?? "";
    const firstLine = block.split("\n")[0] ?? "";
    const severity = /<img\b[^>]*\balt=["'](P\d+|critical|major|minor|trivial|high|medium|low)["']/i.exec(firstLine)?.[1]?.toLowerCase() ?? null;
    const boldMatch = /\*\*([\s\S]+?)\*\*/.exec(firstLine);
    const rawTitle = boldMatch?.[1] ?? "";
    const hrefLoc = /href=["']https?:\/\/github\.com\/[^/]+\/[^/]+\/blob\/[0-9a-f]+\/([^"'#]+)#L(\d+)/i.exec(firstLine);
    const locSearchTarget = boldMatch ? firstLine.slice(boldMatch.index + boldMatch[0].length) : firstLine;
    const backtickLoc = [...locSearchTarget.matchAll(/`([^`\s]+):(\d+)(?:-\d+)?`/g)].find((candidate) => {
      const p = candidate[1];
      return (p.includes("/") || p.includes(".")) && !/^(?:localhost|\d{1,3}(?:\.\d{1,3}){3})$/i.test(p);
    }) ?? null;
    const filePath = backtickLoc?.[1] ?? hrefLoc?.[1] ?? null;
    const line = backtickLoc ? Number(backtickLoc[2]) : hrefLoc ? Number(hrefLoc[2]) : null;
    if (!severity && !rawTitle && !filePath) continue;
    const title = rawTitle.replace(/\\([\\`*_{}[\]()#+\-.!])/g, "$1").trim()
      || cleanReviewHtmlText(firstLine).slice(0, 160);
    if (!title) continue;
    const bodyFingerprint = cleanReviewHtmlText(block.split("\n").slice(1).join(" ")).toLowerCase().slice(0, 240);
    const baseKey = `${filePath ?? ""}|${title.toLowerCase()}|${bodyFingerprint}`;
    parsedBullets.push({ sourceId, severity, title, filePath, line, baseKey });
  }
  return parsedBullets;
}

/**
 * Assign deterministic `greptile-out:*` keys globally across all parsed bullets
 * so unique findings stay line-shift-stable, distinct locations with identical
 * text never collide, and identical findings at the same line across multiple
 * comments hash identically and dedupe cleanly.
 */
function finalizeGreptileOutsideDiffFindings(parsedBullets) {
  const distinctLinesByBaseKey = new Map();
  const nullLineCountsBySourceAndBaseKey = new Map();
  for (const item of parsedBullets) {
    let lines = distinctLinesByBaseKey.get(item.baseKey);
    if (!lines) {
      lines = new Set();
      distinctLinesByBaseKey.set(item.baseKey, lines);
    }
    if (item.line != null) lines.add(item.line);
    else {
      const k = `${item.sourceId}\0${item.baseKey}`;
      nullLineCountsBySourceAndBaseKey.set(k, (nullLineCountsBySourceAndBaseKey.get(k) ?? 0) + 1);
    }
  }
  const seenNullOcc = new Map();
  return parsedBullets.map((item) => {
    const distinctLines = distinctLinesByBaseKey.get(item.baseKey);
    let keyInput = item.baseKey;
    if (item.line != null && distinctLines && distinctLines.size > 1) {
      keyInput = `${item.baseKey}|L${item.line}`;
    } else if (item.line == null) {
      const k = `${item.sourceId}\0${item.baseKey}`;
      if ((nullLineCountsBySourceAndBaseKey.get(k) ?? 0) > 1) {
        const occ = (seenNullOcc.get(k) ?? 0) + 1;
        seenNullOcc.set(k, occ);
        keyInput = `${item.baseKey}|#${occ}`;
      }
    }
    const digest = createHash("sha256")
      .update(keyInput)
      .digest("hex")
      .slice(0, 12);
    const { sourceId, severity, title, filePath, line, baseKey: _baseKey, ...extra } = item;
    return {
      key: `greptile-out:${digest}`,
      commentId: sourceId,
      kind: "outside-diff",
      ...(severity ? { severity } : {}),
      title,
      path: filePath,
      line,
      ...extra,
    };
  });
}

export function parseGreptileOutsideDiffFindings(commentBody, sourceId) {
  return finalizeGreptileOutsideDiffFindings(parseGreptileOutsideDiffBullets(commentBody, sourceId));
}

const isBot = (login) => /\[bot\]$/.test(login ?? "");
const isGreptileBot = (login) => /^greptile(?:-apps)?\[bot\]$/i.test(String(login ?? ""));
const greptileStarting = (body) => /^[\s#*>]*Greptile is reviewing\b/i.test(body ?? "");
const isBotCheck = (check) => check.app !== "github-actions" && REVIEW_BOT_CHECK.test(check.name);
const pending = (check) => PENDING_CHECK_STATES.has(String(check.state).toUpperCase()) || check.bucket === "pending";

// A check can lag the submitted review. Only the bot's own verdict counts.
// The PR description is editable even when a real empty review exists.
function greptileDelivered(pr, check, reviews, nowMs = Date.now()) {
  if (check.app !== "greptile-apps" || check.name !== "Greptile Review" || check.state !== "IN_PROGRESS"
    || !pr.headRefOid || !check.startedAt) return false;
  const submitted = reviews.filter((review) => isGreptileBot(review.user?.login)
    && review.commit_id === pr.headRefOid && Date.parse(review.submitted_at) > Date.parse(check.startedAt))
    .sort((a, b) => Date.parse(b.submitted_at) - Date.parse(a.submitted_at))[0];
  if (!submitted || !["COMMENTED", "APPROVED"].includes(submitted.state)
    || greptileStarting(submitted.body) || BOT_NOTICE.test(submitted.body)) return false;
  // The review can be visible before its inline comments. Allow time for
  // those to arrive before treating a still-running optional check as stuck.
  if (nowMs - Date.parse(submitted.submitted_at) < 60_000) return false;
  return /^[#* \t]*Confidence Score:[* \t]*5\/5[* \t]*$/im.test(submitted.body);
}

/** Canonical identity so check names ("Cursor Bugbot") and bot logins ("cursor[bot]") dedupe cleanly without substring collisions. */
function canonicalBotIdentity(name) {
  const raw = String(name ?? "").trim().toLowerCase();
  if (!raw) return "";
  if (/^coderabbit(?:ai)?(?:\[bot\]|$|\s)/.test(raw)) return "coderabbit";
  if (/^greptile(?:[- ]apps|[- ]review)?(?:\[bot\]|$|\s)/.test(raw)) return "greptile";
  if (/^(?:cursor(?:\[bot\]|\s+bugbot)|bugbot)$/.test(raw)) return "cursor-bugbot";
  if (/^devin(?:[- ]ai[- ]integration(?:\[bot\])?|\s+review|\[bot\])?$/.test(raw)) return "devin";
  if (/^(?:chatgpt-codex-connector\[bot\]|codex(?:\[bot\]|\s+review)?)$/.test(raw)) return "codex";
  if (/^(?:github\s+)?copilot(?:-pull-request-reviewer)?(?:\[bot\]|$|\s)/.test(raw)) return "copilot";
  return raw.replace(/\[bot\]$/, "");
}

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
  threadsUnavailable = null, rateLimitNotes = [], requiredChecks = null, nowMs = Date.now(),
}) {
  const addressedComments = new Set((state?.addressedCommentIds ?? []).map(Number));
  const addressedFindings = new Set(state?.addressedReviewFindings ?? []);
  const lastPushAt = state?.lastPushAt ?? null;

  const ciChecks = checks.filter((check) => !isBotCheck(check));
  const botChecks = checks.filter(isBotCheck);
  const interrupted = (check) => check.bucket === "cancel" || INTERRUPTED_CHECK_STATE.test(check.state);
  const failed = (check) => !interrupted(check) && (check.bucket === "fail" || /^(FAILURE|ERROR|ACTION_REQUIRED)$/i.test(check.state));
  // A run GitHub queued has no checks until a runner takes its first job, and
  // one that fails at startup never makes any: `gh pr checks` alone would read
  // both as "CI done". The newest run of each workflow counts; a rerun replaces
  // an older attempt.
  const latestRuns = [...new Map([...workflowRuns]
    .sort((a, b) => String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")))
    .map((run) => [run.workflowId != null ? `id:${run.workflowId}` : `name:${run.name}`, run])).values()];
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
  const gates = ciChecks.filter((check) => check.name === CI_GATE_CHECK);
  const ciRuns = latestRuns.filter((run) => run.name === CI_WORKFLOW);
  const ciPassed = gates.length > 0 && gates.every((check) => check.state === "SUCCESS"
    && check.app === "github-actions" && check.suiteId != null)
    && ciRuns.every((run) => run.conclusion === "success" && (run.suiteId == null
      || gates.some((gate) => gate.suiteId === run.suiteId)));
  // A terminal required review failure needs repair or escalation even if
  // the other statuses are green. It is not an Actions job we can rerun.
  for (const check of requiredChecks ?? []) {
    if (REVIEW_BOT_CHECK.test(check.name) && ["fail", "cancel", "skipping"].includes(check.bucket)) {
      ciFailed.push({ name: `${check.name} (required review: ${check.bucket})`, link: check.link ?? null });
    }
  }
  const failedBot = botChecks.some((check) => failed(check) || interrupted(check));
  const unverifiedSkip = requiredChecks == null && botChecks.some((check) => check.bucket === "skipping");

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

  const greptileBullets = [
    ...reviews
      .filter((review) => isGreptileBot(review.user?.login))
      .flatMap((review) => parseGreptileOutsideDiffBullets(review.body, review.id).map((bullet) => ({
        ...bullet,
        author: review.user.login,
        submittedAt: review.submitted_at,
        ...(review.commit_id ? { commitId: review.commit_id } : {}),
      }))),
    ...issueComments
      .filter((comment) => isGreptileBot(comment.user?.login))
      .flatMap((comment) => parseGreptileOutsideDiffBullets(comment.body, comment.id).map((bullet) => ({
        ...bullet,
        author: comment.user.login,
        submittedAt: comment.updated_at ?? comment.created_at ?? null,
      }))),
  ];
  const reviewFindings = [
    ...reviews
      .filter((review) => isBot(review.user?.login))
      .flatMap((review) => parseOutsideDiffFindings(review.body, review.id).map((finding) => ({
        ...finding,
        author: review.user.login,
        submittedAt: review.submitted_at,
        ...(review.commit_id ? { commitId: review.commit_id } : {}),
      }))),
    ...finalizeGreptileOutsideDiffFindings(greptileBullets),
  ]
    .filter((finding, index, all) => all.findIndex((other) => other.key === finding.key) === index)
    .filter((finding) => !addressedFindings.has(finding.key));

  const sincePush = (timestamp) => !lastPushAt || (timestamp && timestamp > lastPushAt);
  // A start notice can precede registration of the check. It must not
  // become a permanent wait after a newer review or terminal check.
  const second = (date) => Math.floor(Date.parse(date) / 1000);
  const starts = [
    ...issueComments.map((item) => [item, item.updated_at ?? item.created_at]),
    ...reviews.filter((item) => item.commit_id === pr.headRefOid && item.state !== "DISMISSED")
      .map((item) => [item, item.submitted_at]),
  ];
  let greptileStarted = false;
  for (const [comment, start] of starts) {
    if (!isGreptileBot(comment.user?.login) || !start || (lastPushAt && second(start) < second(lastPushAt))
      || !greptileStarting(comment.body)) continue;
    const finished = reviews.some((review) => isGreptileBot(review.user?.login)
      && review.commit_id === pr.headRefOid && second(review.submitted_at) >= second(start)
      && ["COMMENTED", "APPROVED", "CHANGES_REQUESTED"].includes(review.state) && !greptileStarting(review.body))
      || issueComments.some((item) => item.user?.login === comment.user.login
        && second(item.updated_at ?? item.created_at) > second(start) && CHECK_BOT_NOTICE.test(item.body ?? ""))
      || botChecks.some((check) => canonicalBotIdentity(check.name) === "greptile"
        && (!pending(check) || CHECK_BOT_NOTICE.test(check.description ?? ""))
        && second(check.updatedAt ?? check.completedAt ?? check.startedAt) >= second(start));
    if (!finished) greptileStarted = true;
  }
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
  // Keep `created_at` for ordinary issue comments so sticky walkthrough edits
  // (e.g. CodeRabbit) never clobber a review notice and late edits to an old
  // failure comment never resurrect it as current-head.
  const latestCleanReviewAtByBot = new Map();
  for (const review of reviews) {
    if (!isBot(review.user?.login) || !pr.headRefOid || review.commit_id !== pr.headRefOid) continue;
    const body = String(review.body ?? "");
    if (!body.trim() || BOT_NOTICE.test(body)) continue;
    const id = canonicalBotIdentity(review.user.login);
    const at = review.submitted_at ?? review.created_at ?? "";
    if (!latestCleanReviewAtByBot.has(id) || at > latestCleanReviewAtByBot.get(id)) {
      latestCleanReviewAtByBot.set(id, at);
    }
  }
  const hasStickyRateLimitMarker = (body) =>
    /<!--\s*This is an auto-generated comment:\s*(?:rate limited|skip review)\b/i.test(body);
  // Skip pure CodeRabbit walkthrough summaries (which describe the PR diff and
  // can mention "rate-limited" in prose), while preserving CodeRabbit comments
  // that also carry a rate-limited / skip-review marker or explicit skip text.
  const isWalkthroughSummary = (body) =>
    /<!--\s*(?:walkthrough_start|This is an auto-generated comment:\s*summarize\b)/i.test(body)
    && !hasStickyRateLimitMarker(body)
    && !/\b(?:couldn['’]?t run|usage limit|review limit reached|trial expired|review(?:s)? (?:rate[- ]?limited|paused|skipped|disabled))\b/i.test(body);
  const newestByBot = new Map();
  const botEntries = [
    ...issueComments
      .filter((item) => !isWalkthroughSummary(String(item.body ?? "")))
      .map((item) => {
        const body = String(item.body ?? "");
        const isStickyNotice = hasStickyRateLimitMarker(body)
          || (CHECK_BOT_NOTICE.test(body) && /<!--\s*(?:greptile|coderabbit|bugbot|devin)/i.test(body));
        return {
          kind: "issue",
          at: (isStickyNotice ? item.updated_at : null) ?? item.created_at ?? "",
          item,
        };
      }),
    ...reviews.map((item) => ({ kind: "review", at: item.submitted_at ?? item.created_at ?? "", item })),
  ];
  for (const entry of botEntries) {
    const login = entry.item.user?.login;
    if (!isBot(login) || !String(entry.item.body ?? "").trim()) continue;
    // A newer (or equal-timestamp) current-head clean review supersedes an
    // older sticky issue-comment notice, without hiding a later skip notice.
    const cleanAt = latestCleanReviewAtByBot.get(canonicalBotIdentity(login));
    if (entry.kind === "issue" && BOT_NOTICE.test(entry.item.body ?? "") && cleanAt != null && cleanAt >= entry.at) {
      continue;
    }
    const previous = newestByBot.get(login);
    if (!previous || entry.at > previous.at) newestByBot.set(login, entry);
  }
  const noticeByBot = new Map();
  const declinedAt = new Map();
  for (const [login, { kind, at, item }] of newestByBot) {
    if (!BOT_NOTICE.test(item.body ?? "") && !hasStickyRateLimitMarker(item.body ?? "")) continue;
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
    const line = cleanedLines.find((part) => /couldn['’]?t run|usage limit|review limit reached|trial expired|\b0 remain\b|not posted on this PR|review(?:s)? (?:paused|skipped|disabled)/i.test(part))
      ?? cleanedLines.find((part) => BOT_NOTICE.test(part))
      ?? cleanedLines[0]
      ?? "";
    const commitId = kind === "review" && typeof item.commit_id === "string" && item.commit_id.trim()
      ? item.commit_id.trim()
      : null;
    const currentHead = kind === "review" && commitId
      ? Boolean(pr.headRefOid && commitId === pr.headRefOid)
      : Boolean(sincePush(at));
    // Use the original marker, not the shortened display text or a quota footer on a real review.
    if (currentHead && (hasStickyRateLimitMarker(item.body) || CHECK_BOT_NOTICE.test(line))) {
      declinedAt.set(canonicalBotIdentity(login), Date.parse(at));
    }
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
    const desc = String(check.description ?? "").replace(/\s+/g, " ").trim();
    if (!desc || !CHECK_BOT_NOTICE.test(desc)) continue;
    const checkId = canonicalBotIdentity(check.name);
    const alreadyCurrentNotice = [...noticeByBot.values()].some((existing) =>
      existing.currentHead && canonicalBotIdentity(existing.bot) === checkId);
    if (alreadyCurrentNotice) continue;
    noticeByBot.set(`check:${check.name}`, {
      bot: check.name,
      at: check.completedAt ?? check.updatedAt ?? null,
      notice: desc.slice(0, 200),
      currentHead: true,
      source: "check",
      checkState: String(check.state ?? "").toUpperCase(),
      ...(pr.headRefOid ? { commitId: pr.headRefOid } : {}),
    });
  }
  const botNotices = [...noticeByBot.values()];
  const currentHeadBotNotices = botNotices.filter((notice) => notice.currentHead);
  const historicalBotNotices = botNotices.filter((notice) => !notice.currentHead);

  const pendingReviewBots = botChecks.filter(pending).filter((check) => {
    // Commit statuses can stay pending even after the bot declined this review.
    if (!requiredChecks || requiredChecks.some((item) => item.name === check.name)) return true;
    const declined = declinedAt.get(canonicalBotIdentity(check.name));
    const started = check.updatedAt ?? check.startedAt;
    if (CHECK_BOT_NOTICE.test(check.description ?? "") || (declined != null && (!started || declined >= Date.parse(started)))) return false;
    const reviewing = check.state === "IN_PROGRESS" || (check.state === "PENDING"
      && /\b(?:review(?: is)? in progress|reviewing|processing (?:new )?changes)\b/i.test(check.description ?? ""));
    if (!reviewing) return false;
    if (!greptileDelivered(pr, check, reviews, nowMs)) return true;
    // Even a corrective push must wait for a required review. A failed
    // ci-pass can still establish the policy for repairing or rerunning CI.
    if (!requiredChecks.some((item) => item.name === CI_GATE_CHECK)) return true;
    const repairing = ciFailed.length > 0 || ciInterrupted.length > 0;
    return requiredChecks.some((item) => item.bucket === "pending" || (!repairing && item.bucket !== "pass"));
  }).map((check) => check.name);
  if (greptileStarted && !pendingReviewBots.includes("Greptile Review")) pendingReviewBots.push("Greptile Review");

  const merged = pr.state === "MERGED";
  // Only a conflict with the base needs a rebase. Being behind is normal while
  // other PRs land; GitHub merges the branch onto the current base itself.
  const mergeStateStatus = pr.mergeStateStatus ? String(pr.mergeStateStatus).toUpperCase() : null;
  const conflicting = mergeStateStatus === "DIRTY"
    || pr.mergeable === false
    || String(pr.mergeable ?? "").toUpperCase() === "CONFLICTING";
  const mergeableUnknown = !conflicting && (
    mergeStateStatus === "UNKNOWN"
    || pr.mergeable === null
    || String(pr.mergeable ?? "").toUpperCase() === "UNKNOWN"
  );
  const behindBase = behindBy > 0 || mergeStateStatus === "BEHIND" || conflicting;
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
  else if (!ciPassed || mergeableUnknown || unverifiedSkip || (failedBot && !requiredChecks?.length)
    || requiredChecks?.some((item) => item.bucket !== "pass")) next = "wait";
  else if (pr.isDraft) next = "mark-ready";
  else next = "merge";
  // Unread threads are not zero threads: never call the PR ready on them.
  if (threadsUnavailable && (next === "merge" || next === "mark-ready" || next === "resolve-threads")) next = "wait";

  return {
    next,
    headSha: pr.headRefOid,
    baseBranch: pr.baseRefName,
    merged,
    mergeStateStatus,
    behindBase,
    conflicting,
    ciRunning,
    ciFailed,
    ciInterrupted,
    ciReruns,
    ciSeen,
    ciPassed,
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

const CHECKS_QUERY = `query($o:String!,$r:String!,$oid:GitObjectID!,$after:String){
  repository(owner:$o,name:$r){object(oid:$oid){... on Commit{
    oid statusCheckRollup{contexts(first:100,after:$after){
      pageInfo{hasNextPage endCursor}
      nodes{
        __typename
        ... on CheckRun{
          id:databaseId name status conclusion started_at:startedAt completed_at:completedAt
          details_url:detailsUrl title summary check_suite:checkSuite{id:databaseId app{id:databaseId slug}}
        }
        ... on StatusContext{context state description target_url:targetUrl created_at:createdAt}
      }
    }}
  }}}
}`;

/** GitHub refused the call because a rate-limit bucket is spent. */
function isRateLimited(error) {
  return /rate limit/i.test(`${error?.stderr ?? ""} ${error?.message ?? ""}`);
}

/** When a rate-limit bucket (`graphql` or `core`) resets, read from `rate_limit` (which spends no quota). */
function rateLimitResetAt(resource = "graphql") {
  try {
    const reset = Number(run("gh", ["api", "rate_limit", "-q", `.resources.${resource}.reset`]));
    return reset > 0 ? new Date(reset * 1_000).toISOString() : null;
  } catch {
    return null;
  }
}

function parseGithubRemoteUrl(url) {
  const match = /github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(String(url ?? "").trim());
  if (!match) return null;
  return [match[1], match[2]];
}

/**
 * Parse an explicit PR reference into a typed target so REST never guesses
 * numbers out of branch names or ignores a PR URL's owner/repo.
 */
export function parsePrRef(prRef) {
  if (prRef == null || String(prRef).trim() === "") return { kind: "branch" };
  const raw = String(prRef).trim();
  const urlMatch = /^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/i.exec(raw);
  if (urlMatch) return { kind: "url", owner: urlMatch[1], repo: urlMatch[2], number: urlMatch[3] };
  const numMatch = /^#?(\d+)$/.exec(raw);
  if (numMatch) return { kind: "number", number: numMatch[1] };
  return { kind: "other", raw };
}

/**
 * Resolve the GitHub `[owner, repo]` for REST-first PR lookup. On fork checkouts
 * (`upstream` remote present, or `gh-resolved=base` set on another remote), defer
 * to `gh pr view` unless `gh-resolved=base` explicitly names the GitHub base repo
 * for a numeric PR lookup.
 */
function resolveRestRepo(root, refKind) {
  let resolvedEntries = [];
  try {
    resolvedEntries = run("git", ["config", "--get-regexp", "^remote\\..*\\.gh-resolved$"], { cwd: root })
      .split(/\r?\n/)
      .map((line) => /^remote\.(.+)\.gh-resolved\s+(\S+)$/.exec(line.trim()))
      .filter(Boolean)
      .map((m) => ({ remote: m[1], value: m[2] }));
  } catch {
    // No gh-resolved config; inspect remotes below.
  }
  const remotes = run("git", ["remote"], { cwd: root }).split(/\r?\n/).map((r) => r.trim()).filter(Boolean);
  if (resolvedEntries.length > 0) {
    const baseEntry = resolvedEntries.find((e) => e.value === "base");
    if (baseEntry) {
      if (baseEntry.remote !== "origin" && refKind === "branch") {
        throw new Error(`fork checkout targets ${baseEntry.remote}; falling back to gh pr view`);
      }
      const url = run("git", ["remote", "get-url", baseEntry.remote], { cwd: root });
      const parsed = parseGithubRemoteUrl(url);
      if (!parsed) throw new Error(`cannot read GitHub repository from ${baseEntry.remote} (${url})`);
      return parsed;
    }
    // `gh` also stores `remote.<name>.gh-resolved = owner/repo` (context/context.go).
    const explicitRepoEntry = resolvedEntries.find((e) => /^[^/\s]+\/[^/\s]+$/.test(e.value));
    if (explicitRepoEntry) {
      const [resolvedOwner, resolvedRepo] = explicitRepoEntry.value.split("/");
      let originParsed = null;
      try {
        originParsed = parseGithubRemoteUrl(run("git", ["remote", "get-url", "origin"], { cwd: root }));
      } catch {
        // origin unavailable
      }
      const sameAsOrigin = originParsed
        && originParsed[0].toLowerCase() === resolvedOwner.toLowerCase()
        && originParsed[1].toLowerCase() === resolvedRepo.toLowerCase();
      if (refKind === "branch" && !sameAsOrigin) {
        throw new Error(`fork checkout targets ${explicitRepoEntry.value}; falling back to gh pr view`);
      }
      return [resolvedOwner, resolvedRepo];
    }
    throw new Error(`unrecognized gh-resolved remote config; falling back to gh pr view`);
  }
  if (remotes.includes("upstream")) {
    throw new Error("fork checkout has upstream remote without gh-resolved; falling back to gh pr view");
  }
  const url = run("git", ["remote", "get-url", "origin"], { cwd: root });
  const parsed = parseGithubRemoteUrl(url);
  if (!parsed) throw new Error(`cannot read the GitHub repository from origin (${url})`);
  return parsed;
}

/** `gh pr view` over REST, in its field names, to conserve the shared GraphQL bucket. */
function restPr(owner, repo, parsedRef, branch) {
  let number;
  if (parsedRef.kind === "url" || parsedRef.kind === "number") {
    number = parsedRef.number;
  } else if (parsedRef.kind === "branch") {
    if (!branch) throw new Error("not on a branch: pass --pr <n>");
    const headParam = encodeURIComponent(`${owner}:${branch}`);
    const openList = JSON.parse(run("gh", ["api", `repos/${owner}/${repo}/pulls?head=${headParam}&state=open&per_page=1`]));
    const found = openList[0]
      ?? JSON.parse(run("gh", ["api", `repos/${owner}/${repo}/pulls?head=${headParam}&state=all&per_page=1`]))[0];
    if (!found) throw new Error(`no PR found for branch ${branch}`);
    number = found.number;
  } else {
    throw new Error(`not a PR number or GitHub PR URL: ${parsedRef.raw}`);
  }
  const readPr = () => JSON.parse(run("gh", ["api", `repos/${owner}/${repo}/pulls/${number}`]));
  let data = readPr();
  // GitHub computes `mergeable` lazily on the first REST read; brief retries
  // avoid returning `wait` for 12 minutes on an already-ready PR.
  for (let tries = 0; tries < 3 && data.state === "open" && data.mergeable == null; tries += 1) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_000);
    data = readPr();
  }
  return {
    number: data.number,
    state: data.merged_at ? "MERGED" : String(data.state).toUpperCase(),
    isDraft: Boolean(data.draft),
    mergeable: data.mergeable ?? null,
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

/** The `gh pr checks` bucket for a REST check run (mirrors `cli/cli` aggregate.go). */
function checkBucket(done, conclusion) {
  if (!done || conclusion === "stale") return "pending";
  if (conclusion === "cancelled") return "cancel";
  if (FAILED_CHECK_CONCLUSIONS.has(conclusion)) return "fail";
  if (conclusion === "skipped" || conclusion === "neutral") return "skipping";
  if (conclusion === "success") return "pass";
  return "pending";
}

function extractCheckRunDescription(checkRun) {
  const title = String(checkRun.output?.title ?? "").replace(/\s+/g, " ").trim();
  const summaryLines = String(checkRun.output?.summary ?? "")
    .split(/\r?\n/)
    .map((line) => line.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const summaryNoticeLine = summaryLines.find((line) => CHECK_BOT_NOTICE.test(line));
  let summaryNotice = null;
  if (summaryNoticeLine) {
    const match = CHECK_BOT_NOTICE.exec(summaryNoticeLine);
    if (match && summaryNoticeLine.length > 180) {
      const start = Math.max(0, match.index - 40);
      summaryNotice = summaryNoticeLine.slice(start, start + 180).trim();
    } else {
      summaryNotice = summaryNoticeLine;
    }
  }
  if (summaryNotice && title && !summaryNotice.toLowerCase().includes(title.toLowerCase())) {
    return `${summaryNotice} — ${title}`.slice(0, 300);
  }
  return (summaryNotice ?? title).slice(0, 300) || null;
}

/**
 * Pure normalizer for REST check runs + commit statuses so independent checks
 * sharing a name across apps/suites never overwrite each other, newer workflow
 * runs supersede older suites of the same workflow (keyed by `workflowId`), and
 * queued reruns (`started_at: null`) beat older completed runs via monotonic `id`.
 */
export function normalizeRestChecks(runs = [], statuses = [], workflowRuns = []) {
  const workflowBySuite = new Map(
    workflowRuns
      .filter((runItem) => runItem?.suiteId != null && (runItem?.workflowId != null || runItem?.name))
      .map((runItem) => [
        String(runItem.suiteId),
        runItem.workflowId != null ? `workflowId:${runItem.workflowId}` : `workflow:${runItem.name}`,
      ]),
  );
  const newestRun = new Map();
  for (const checkRun of runs) {
    const appKey = String(checkRun.app?.id ?? checkRun.app?.slug ?? "");
    const rawSuiteId = checkRun.check_suite?.id != null ? String(checkRun.check_suite.id) : "";
    const suiteKey = (rawSuiteId && workflowBySuite.get(rawSuiteId)) || rawSuiteId;
    const dedupeKey = `${appKey}\0${suiteKey}\0${checkRun.name}`;
    const previous = newestRun.get(dedupeKey);
    const isNewer = !previous || (
      checkRun.id != null && previous.id != null
        ? Number(checkRun.id) > Number(previous.id)
        : (checkRun.status !== "completed" && previous.status === "completed" && !checkRun.started_at)
          || String(checkRun.started_at ?? "") > String(previous.started_at ?? "")
    );
    if (isNewer) newestRun.set(dedupeKey, checkRun);
  }
  const fromRuns = [...newestRun.values()].map((checkRun) => {
    const done = checkRun.status === "completed";
    const conclusion = String(checkRun.conclusion ?? "");
    const description = extractCheckRunDescription(checkRun);
    return {
      name: checkRun.name,
      app: checkRun.app?.slug,
      suiteId: checkRun.check_suite?.id,
      startedAt: checkRun.started_at ?? null,
      state: (done ? conclusion : checkRun.status).toUpperCase(),
      bucket: checkBucket(done, conclusion),
      link: checkRun.html_url ?? checkRun.details_url ?? null,
      completedAt: checkRun.completed_at ?? checkRun.started_at ?? null,
      ...(description ? { description } : {}),
    };
  });
  const seenContexts = new Set();
  const fromStatuses = [];
  for (const status of statuses) {
    if (seenContexts.has(status.context)) continue;
    seenContexts.add(status.context);
    const description = String(status.description ?? "").replace(/\s+/g, " ").trim() || null;
    fromStatuses.push({
      name: status.context,
      state: String(status.state).toUpperCase(),
      bucket: status.state === "pending" ? "pending" : status.state === "success" ? "pass" : "fail",
      link: status.target_url ?? null,
      updatedAt: status.updated_at ?? status.created_at ?? null,
      ...(description ? { description } : {}),
    });
  }
  return [...fromRuns, ...fromStatuses];
}

/** `gh pr checks` over REST (paginated check runs + paginated combined commit statuses). */
function restChecks(owner, repo, sha, workflowRuns = []) {
  const runs = JSON.parse(run("gh", ["api", "--paginate", "--slurp", `repos/${owner}/${repo}/commits/${sha}/check-runs?per_page=100`]))
    .flatMap((page) => page.check_runs ?? []);
  const statuses = JSON.parse(run("gh", ["api", "--paginate", "--slurp", `repos/${owner}/${repo}/commits/${sha}/status?per_page=100`]))
    .flatMap((page) => page.statuses ?? []);
  return normalizeRestChecks(runs, statuses, workflowRuns);
}

// gh pr checks omits the app and suite IDs needed to establish CI identity.
// Pin every page to the same commit as the Actions runs, even across a push.
export function fetchGraphqlChecks(owner, repo, sha, workflowRuns, execute = run) {
  const runs = [];
  const statuses = [];
  let after = null;
  for (;;) {
    const args = ["api", "graphql", "-f", `query=${CHECKS_QUERY}`, "-f", `o=${owner}`, "-f", `r=${repo}`, "-f", `oid=${sha}`];
    if (after) args.push("-f", `after=${after}`);
    const result = JSON.parse(execute("gh", args, { maxBuffer: 16 * 1024 * 1024 }));
    const commit = result.data?.repository?.object;
    if (result.errors?.length || commit?.oid !== sha) throw new Error("Could not verify the commit for the GraphQL checks");
    if (commit.statusCheckRollup === null && !after) return [];
    const page = commit.statusCheckRollup?.contexts;
    if (!Array.isArray(page?.nodes) || typeof page.pageInfo?.hasNextPage !== "boolean") {
      throw new Error("Incomplete GraphQL checks page");
    }
    for (const node of page.nodes) {
      if (node?.__typename === "CheckRun") {
        runs.push({
          ...node,
          app: node.check_suite?.app,
          status: node.status.toLowerCase(),
          conclusion: node.conclusion?.toLowerCase(),
          output: { title: node.title, summary: node.summary },
        });
      } else if (node?.__typename === "StatusContext") {
        statuses.push({ ...node, state: node.state === "EXPECTED" ? "pending" : node.state.toLowerCase() });
      } else {
        throw new Error("Unrecognized GraphQL check context");
      }
    }
    if (!page.pageInfo.hasNextPage) break;
    const cursor = page.pageInfo.endCursor;
    if (!cursor || cursor === after) throw new Error("Incomplete GraphQL checks pagination");
    after = cursor;
  }
  return normalizeRestChecks(runs, statuses, workflowRuns);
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
  const requireValue = (flag, nextIndex) => {
    const raw = argv[nextIndex];
    const value = typeof raw === "string" ? raw.trim() : "";
    if (!value || value.startsWith("-")) throw new Error(`${flag} requires a value`);
    return value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--pr") {
      if (options.pr) throw new Error(`PR specified more than once: ${arg}`);
      const val = requireValue(arg, ++index);
      if (val === "#") throw new Error(`${arg} requires a PR number, URL, or branch`);
      options.pr = /^#\d+$/.test(val) ? val.slice(1) : val;
    } else if (arg === "--state") {
      options.statePath = requireValue(arg, ++index);
    } else if (arg === "--text") options.text = true;
    else if (arg === "--json") options.text = false;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (!arg.startsWith("-") && /^(?:#?\d+|https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+(?:[/?#]\S*)?)$/i.test(arg)) {
      if (options.pr) throw new Error(`PR specified more than once: ${arg}`);
      options.pr = /^#\d+$/.test(arg) ? arg.slice(1) : arg;
    } else throw new Error(`Unknown option: ${arg}`);
  }
  return options;
}

export function formatText(summary) {
  const mergeSuffix = summary.merged || summary.next === "closed"
    ? ""
    : summary.conflicting
      ? " (conflicts with base)"
      : summary.mergeStateStatus === "UNKNOWN"
        ? " (mergeability computing)"
        : summary.mergeStateStatus === "BLOCKED"
          ? " (blocked by branch protection)"
          : summary.behindBase
            ? " (behind base)"
            : "";
  const lines = [`next: ${summary.next}  head ${summary.headSha.slice(0, 9)} → ${summary.baseBranch}${mergeSuffix}`];
  if (summary.ciDispatch) lines.push(`ci: no CI on this head (base is not ${CI_PR_BASE}); start it: ${summary.ciDispatch}`);
  if (summary.ciSeen && !summary.ciPassed) lines.push("ci-pass has not succeeded on this head");
  lines.push(`ci: ${summary.ciSeen ? "" : "no CI run on this head yet, "}${summary.ciRunning.length} running, ${summary.ciFailed.length} failed, ${summary.ciInterrupted.length} cancelled or timed out${summary.ciFailed.map((check) => `\n  FAIL ${check.name} ${check.link ?? ""}`).join("")}${summary.ciInterrupted.map((check) => `\n  STOPPED ${check.name} ${check.link ?? ""}`).join("")}${summary.ciReruns.map((command) => `\n  RERUN ${command}`).join("")}`);
  lines.push(`review bots running: ${summary.pendingReviewBots.join(", ") || "none"}`);
  if (summary.rateLimitNotes?.length) lines.push(`rate limit: ${summary.rateLimitNotes.join("; ")}`);
  lines.push(summary.threadsUnavailable ? `open threads: NOT READ (${summary.threadsUnavailable})` : `open threads: ${summary.openThreads.length}${summary.openThreads.map((thread) => `\n  ${thread.addressed ? "answer+resolve" : "FIX"} ${thread.commentId} ${thread.author} ${thread.path ?? ""}${thread.outdated ? " (outdated)" : ""}`).join("")}`);
  lines.push(`review-body findings: ${summary.reviewFindings.length}${summary.reviewFindings.map((finding) => {
    const badge = finding.kind === "architecture"
      ? `[architecture${finding.severity ? `/${finding.severity}` : ""}]`
      : finding.kind === "outside-diff"
        ? `[outside-diff${finding.severity ? `/${finding.severity}` : ""}]`
        : finding.severity
          ? `[${finding.severity}]`
          : "";
    const loc = finding.path
      ? `${finding.path}${finding.line != null ? `:${finding.line}` : ""}`
      : "";
    return `\n  ${finding.key} ${finding.author}${badge ? ` ${badge}` : ""}${loc ? ` ${loc}` : ""} ${finding.title}`;
  }).join("")}`);
  lines.push(`new comments: ${summary.newComments.length}${summary.newComments.map((comment) => `\n  ${comment.id} ${comment.author} (${comment.type})`).join("")}`);
  const currentNotices = summary.currentHeadBotNotices ?? summary.botNotices.filter((notice) => notice.currentHead !== false);
  const historicalNotices = summary.historicalBotNotices ?? summary.botNotices.filter((notice) => notice.currentHead === false);
  lines.push(`bot notices (current head): ${currentNotices.length}${currentNotices.map((notice) => {
    const tag = notice.source === "check" ? ` [check${notice.checkState ? `: ${notice.checkState}` : ""}]` : "";
    return `\n  ${notice.bot}${tag}: ${notice.notice}`;
  }).join("")}`);
  if (historicalNotices.length > 0) {
    lines.push(`bot notices (historical): ${historicalNotices.length}${historicalNotices.map((notice) => `\n  ${notice.bot} (${notice.commitId ? notice.commitId.slice(0, 7) : notice.at}): ${notice.notice}`).join("")}`);
  }
  if (summary.localAhead) lines.push("local HEAD is ahead of the remote head (held commits)");
  return lines.join("\n");
}

function main() {
  const pollStartedAt = Date.now();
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
      const resetAt = rateLimitResetAt("graphql");
      rateLimitNotes.push(`GitHub GraphQL rate limit spent${resetAt ? `; resets ${resetAt}` : ""}`);
    }
    graphqlSpent = true;
    rateLimitNotes.push(what);
  };
  let pr;
  let owner;
  let repo;
  const parsedRef = parsePrRef(options.pr);
  try {
    if (parsedRef.kind === "url") {
      owner = parsedRef.owner;
      repo = parsedRef.repo;
    } else if (parsedRef.kind === "number" || parsedRef.kind === "branch") {
      [owner, repo] = resolveRestRepo(root, parsedRef.kind);
    } else {
      throw new Error(`delegating non-numeric PR ref to gh pr view: ${parsedRef.raw}`);
    }
    pr = restPr(owner, repo, parsedRef, branch);
  } catch (restError) {
    if (isRateLimited(restError)) {
      const resetAt = rateLimitResetAt("core");
      rateLimitNotes.push(`GitHub REST rate limit spent${resetAt ? `; resets ${resetAt}` : ""}`);
    }
    try {
      pr = JSON.parse(run("gh", [
        "pr", "view", ...(options.pr ? [options.pr] : []),
        "--json", "number,state,isDraft,mergeable,mergeStateStatus,headRefOid,headRefName,baseRefName,url",
      ]));
      [owner, repo] = new URL(pr.url).pathname.split("/").filter(Boolean);
    } catch (ghError) {
      if (isRateLimited(ghError)) {
        const resetAt = rateLimitResetAt("graphql");
        throw new Error(`GitHub GraphQL rate limit spent${resetAt ? `; resets ${resetAt}` : ""} (after REST error: ${restError.message})`);
      }
      throw ghError;
    }
  }
  if (!owner || !repo) {
    [owner, repo] = new URL(pr.url).pathname.split("/").filter(Boolean);
  }
  const statePath = options.statePath
    ?? path.join(root, ".ade", "shipLane", `${pr.headRefName.replaceAll("/", "__")}.json`);
  let workflowRuns;
  let issueComments;
  let reviews;
  let behindBy;
  try {
    workflowRuns = JSON.parse(run("gh", [
      "api", `repos/${owner}/${repo}/actions/runs?head_sha=${pr.headRefOid}&per_page=100`,
      "-q", "[.workflow_runs[] | {id, workflowId: .workflow_id, name, suiteId: .check_suite_id, status, conclusion, attempt: .run_attempt, createdAt: .created_at, url: .html_url}]",
    ]));
    const slurp = (endpoint) => JSON.parse(run("gh", ["api", "--paginate", "--slurp", endpoint])).flat();
    issueComments = slurp(`repos/${owner}/${repo}/issues/${pr.number}/comments`);
    reviews = slurp(`repos/${owner}/${repo}/pulls/${pr.number}/reviews`);
    behindBy = Number(run("gh", [
      "api", `repos/${owner}/${repo}/compare/${pr.baseRefName}...${pr.headRefOid}`, "-q", ".behind_by",
    ])) || 0;
  } catch (restReadError) {
    if (isRateLimited(restReadError)) {
      const resetAt = rateLimitResetAt("core");
      throw new Error(`GitHub REST rate limit spent${resetAt ? `; resets ${resetAt}` : ""} while reading mandatory PR surfaces`);
    }
    throw restReadError;
  }
  let checks;
  try {
    checks = restChecks(owner, repo, pr.headRefOid, workflowRuns);
  } catch (restChecksError) {
    if (!isRateLimited(restChecksError)) throw restChecksError;
    const resetAt = rateLimitResetAt("core");
    rateLimitNotes.push(`GitHub REST rate limit spent${resetAt ? `; resets ${resetAt}` : ""}`);
    checks = fetchGraphqlChecks(owner, repo, pr.headRefOid, workflowRuns);
  }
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
    threadsUnavailable = rateLimitNotes.find((note) => /GraphQL rate limit spent/i.test(note)) ?? "GitHub GraphQL rate limit spent";
  }
  let localAhead = false;
  if (branch && branch === pr.headRefName) {
    try {
      localAhead = Number(run("git", ["rev-list", "--count", `${pr.headRefOid}..HEAD`], { cwd: root })) > 0;
    } catch {
      // The remote head is not in this clone yet; fetch it to compare.
      run("git", ["fetch", "origin", pr.headRefName], { cwd: root });
      localAhead = Number(run("git", ["rev-list", "--count", `${pr.headRefOid}..HEAD`], { cwd: root })) > 0;
    }
  }
  let requiredChecks = null;
  if (checks.some((check) => isBotCheck(check) && (pending(check) || ["fail", "cancel", "skipping"].includes(check.bucket)))) {
    let output;
    try {
      output = run("gh", ["pr", "checks", String(pr.number), "--repo", `${owner}/${repo}`,
        "--required", "--json", "name,bucket,link"]);
    } catch (error) {
      // gh exits nonzero for failed and pending checks but still prints JSON.
      output = String(error.stdout ?? "").trim();
      if (!output) {
        const reason = String(error.stderr ?? "").trim().split(/\r?\n/, 1)[0].slice(0, 300);
        process.stderr.write(`ship-poll: gh pr checks --required: ${reason || `gh exited ${error.status}`}\n`);
        // gh distinguishes a branch with no reported requirements from
        // a failed lookup. Only a skipped bot can use this empty result.
        if (/^no required checks reported\b/i.test(reason)) output = "[]";
      }
    }
    if (output) requiredChecks = JSON.parse(output);
  }
  const summary = summarizePoll({
    pr, checks, workflowRuns, issueComments, reviews, threads, behindBy, localAhead, state: readState(statePath),
    threadsUnavailable, rateLimitNotes, requiredChecks, nowMs: pollStartedAt,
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
