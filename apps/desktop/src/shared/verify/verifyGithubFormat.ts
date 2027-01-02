/**
 * What DAEX Verify writes on GitHub, and how it finds its own comments again.
 *
 * Each comment starts with one hidden marker. Titles and explanations come from a model that read
 * somebody's pull request, so they are text here: no HTML, no mention, no image, and a marker in
 * them is never read as one.
 */
import {
  VERIFY_ID, VERIFY_LIMITS, VERIFY_PROOF_MODES, VERIFY_SEVERITIES, VERIFY_SHA, VERIFY_TIERS,
  sanitizeVerifyProofMedia,
  type VerifyFinding, type VerifyProofMedia, type VerifyProofMode, type VerifyRepoConfig, type VerifyRun, type VerifySeverity, type VerifyTier,
} from "./verifyTypes";

/* ---- The marker ---- */

export type VerifyMarker =
  | { kind: "summary"; runId: string; sha: string; mediaCount?: number; proofMode?: VerifyProofMode }
  | { kind: "finding"; runId: string; sha: string; findingId: string; tier: VerifyTier; severity: VerifySeverity; mediaCount?: number };

export function formatVerifyMarker(marker: VerifyMarker): string {
  const finding = marker.kind === "finding" ? ` finding=${marker.findingId} tier=${marker.tier} severity=${marker.severity}` : "";
  const media = typeof marker.mediaCount === "number" && Number.isSafeInteger(marker.mediaCount) && marker.mediaCount > 0 ? ` media=${Math.min(marker.mediaCount, 100)}` : "";
  const proof = marker.kind === "summary" && marker.proofMode ? ` proof=${marker.proofMode}` : "";
  return `<!-- daex:verify v=1 kind=${marker.kind} run=${marker.runId}${finding} sha=${marker.sha}${media}${proof} -->`;
}

/**
 * The marker a comment starts with, or null. Only the start counts, so a reply that quotes the
 * comment has none. Anyone can type a marker: check that DAEX's GitHub App wrote the comment
 * (`prBotIdentity.ts`) before you show it as one of Verify's. Fields a later version adds are skipped.
 */
export function parseVerifyMarkerFromComment(body: string | null | undefined): VerifyMarker | null {
  const text = /^\s*<!--\s*daex:verify\s([^<>]{1,600}?)-->/.exec(body ?? "")?.[1];
  if (!text) return null;
  const fields = new Map<string, string>();
  for (const word of text.trim().split(/\s+/)) {
    const [, key, value] = /^([a-z][a-z0-9_]{0,30})=([A-Za-z0-9_.-]{1,100})$/.exec(word) ?? [];
    if (!key || !value || fields.has(key)) return null;
    fields.set(key, value);
  }
  const [kind, runId = "", sha = "", findingId = ""] = ["kind", "run", "sha", "finding"].map((key) => fields.get(key));
  if (fields.get("v") !== "1" || !VERIFY_ID.test(runId) || !VERIFY_SHA.test(sha)) return null;
  const rawMedia = fields.get("media");
  const mediaNum = rawMedia && /^\d{1,3}$/.test(rawMedia) ? Number(rawMedia) : null;
  const mediaField = mediaNum && mediaNum >= 1 && mediaNum <= 100 ? { mediaCount: mediaNum } : {};
  if (kind === "summary") {
    const proofMode = VERIFY_PROOF_MODES.find((entry) => entry === fields.get("proof"));
    return { kind, runId, sha, ...mediaField, ...(proofMode ? { proofMode } : {}) };
  }
  const tier = VERIFY_TIERS.find((entry) => entry === fields.get("tier"));
  const severity = VERIFY_SEVERITIES.find((entry) => entry === fields.get("severity"));
  return kind === "finding" && tier && severity && VERIFY_ID.test(findingId) ? { kind, runId, sha, findingId, tier, severity, ...mediaField } : null;
}

/* ---- Text ---- */

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

const entity = (char: string): string => `&#${char.charCodeAt(0)};`;
/**
 * A model's text as Markdown where only its code spans do something: no HTML, mention, link, image,
 * `#123` that links, or code fence that what follows could end. What would act becomes an entity, which
 * no backslash in front of it turns back. None of its backticks is left, so GitHub can't pair them
 * another way than here (one in a web address opens no code span): a code span is written as `<code>`.
 * In one, only what could act is an entity: agents read these comments as they are written.
 */
function safeProse(text: string): string {
  // A lone \r ends a line for GitHub too, and two of them a paragraph, code span or not.
  return text.replace(/\r\n?/g, "\n").split(/(?<![`\\])`([^`\n]+)`(?!`)/).map((part, at) => (at % 2
    ? `<code>${part.replace(/[^\w\s,()/.;="'{}?+%-]|_|(?<=www)\./gi, (char) => (char.charCodeAt(0) < 128 ? entity(char) : char))}</code>`
    : part.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/([@#]|(?<![a-z0-9])GH-)(?=[A-Za-z0-9])/gi, "$1\u200b")
      .replace(/(:)(?=\/\/)|((?<![a-z0-9])www)(?=\.)/gi, "$&\u200b").replace(/[[`]|~{3,}/g, (run) => [...run].map(entity).join("")))).join("");
}
const oneLine = (text: string): string => safeProse(text.replace(/\s+/g, " ").trim());
const cell = (text: string): string => oneLine(text).replace(/\|/g, "\\|");
/** How many bugs in a summary comment's table are not among these, so an earlier review found them. */
export function countOtherSummaryBugs(body: string, findings: readonly Pick<VerifyFinding, "title">[]): number {
  const rows = body.split("\n\n").find((part) => part.startsWith(SUMMARY_HEAD))?.split("\n").slice(2) ?? [];
  const own = findings.map((finding) => `| ${cell(finding.title)} |`);
  return rows.filter((row) => !own.some((title) => row.includes(title))).length;
}
/** A code block that its own text can't end. */
function fenced(text: string, language = ""): string {
  const fence = "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map(([run]) => run.length + 1)));
  return `${fence}${language}\n${text.replace(/\s+$/, "")}\n${fence}`;
}
const details = (summary: string, body: string): string => `<details><summary>${summary}</summary>\n\n${body}\n\n</details>`;

const SEVERITY_NAMES: Record<VerifySeverity, string> = { critical: "Critical", high: "High", medium: "Medium" };
const tierLine = (finding: VerifyFinding): string => (finding.tier === "PROVEN"
  ? "**Proven.** A script failed on this pull request both times and passed without it both times."
  : "**Confirmed by reading.** No script was run for this one.");

const COMMENT_SCRIPT_MAX = 4_000;
const COMMENT_OUTPUT_MAX = 1_500;
/** GitHub's hard comment body ceiling is 65,536 characters. Keep comfortable headroom for safety. */
export const VERIFY_GITHUB_COMMENT_MAX = 65_536;
const INLINE_MAX = 60_000;

/** Plain-text label for Markdown image alt / video links: no brackets, backslashes, backticks, HTML, mentions, or autolinks. */
function safeMediaLabel(text: string): string {
  const flat = text
    // eslint-disable-next-line no-control-regex -- control chars have no place in markdown labels
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/[[\]`\\]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return safeProse(flat).replace(/[[\]\\]+/g, "").trim();
}

function mediaMarkdownLines(media: readonly VerifyProofMedia[] | undefined): string[] {
  return sanitizeVerifyProofMedia(media).map(({ kind, url, caption }) => {
    const label = safeMediaLabel(caption ?? (kind === "image" ? "Screenshot" : "Recording"))
      || (kind === "image" ? "Screenshot" : "Recording");
    return kind === "image" ? `![${label}](${url})` : `[${label}](${url})`;
  });
}

function proofFolds(finding: VerifyFinding): string[] {
  const script = finding.reproScript;
  return [
    ...(script ? [details("Script that shows it", script.content.length > COMMENT_SCRIPT_MAX
      ? "The script is long. Open the run in DAEX to read it."
      // The iPhone reads the command right after these words, so where the script goes comes last.
      : `${fenced(script.content)}\n\nRun it with:\n\n${fenced(script.command)}\n\nFirst save the script as ${oneLine(`\`${script.fileName}\``)}.`)] : []),
    ...(finding.headOutput ? [details("Output with this pull request", fenced(clip(finding.headOutput, COMMENT_OUTPUT_MAX)))] : []),
  ];
}

function proofBlocks(finding: VerifyFinding): string[] {
  return [...mediaMarkdownLines(finding.proofMedia), ...proofFolds(finding)];
}
const mediaOnly = (finding: VerifyFinding): VerifyFinding => ({ ...finding, reproScript: undefined, headOutput: undefined });

const runLinkLine = (runLink: string): string => `[Open Verify Run in DAEX](${runLink})`;

const findingMarker = (finding: VerifyFinding, run: Pick<VerifyRun, "id" | "headSha">, mediaCount = 0): string =>
  formatVerifyMarker({
    kind: "finding",
    runId: run.id,
    sha: run.headSha,
    findingId: finding.id,
    tier: finding.tier,
    severity: finding.severity,
    ...(mediaCount > 0 ? { mediaCount } : {}),
  });

export function buildVerifyInlineComment(finding: VerifyFinding, runLink: string, run: Pick<VerifyRun, "id" | "headSha">): string {
  const title = `**${SEVERITY_NAMES[finding.severity]}: ${oneLine(finding.title)}**`;
  const tier = tierLine(finding);
  const link = runLinkLine(runLink);
  const media = mediaMarkdownLines(finding.proofMedia);
  const folds = proofFolds(finding);
  // Reserve room for marker (worst-case media=100), title, tier, and runLink; fit explanation, then media, then folds.
  const baseOverhead = findingMarker(finding, run, media.length).length + title.length + tier.length + link.length + 12;
  const maxExplanation = Math.max(200, INLINE_MAX - baseOverhead);
  const explanation = clip(safeProse(finding.explanation), maxExplanation);
  const prefix = [title, explanation, tier].filter(Boolean);
  let room = INLINE_MAX - (findingMarker(finding, run, media.length).length + prefix.join("\n\n").length + link.length + 6);
  const keptMedia = thatFit(media, Math.max(0, room));
  if (keptMedia.length) room -= keptMedia.join("\n\n").length + 2;
  const keptFolds = thatFit(folds, Math.max(0, room));
  const marker = findingMarker(finding, run, keptMedia.length);
  return [marker, ...prefix, ...keptMedia, ...keptFolds, link].filter(Boolean).join("\n\n");
}

const VERIFY_MEDIA_LINE_RE = /^(!?)\[([^\]]*)\]\((https:\/\/[^\s()<>"'\\]+)\)$/;

/** Undoes `safeProse` entities and zero-width spaces for plain-text captions (mirrors iOS `prVerifyPlainText`). */
function decodeVerifyPlainText(text: string): string {
  return text
    .replace(/<\/?code>/gi, "")
    .replace(/&(?:#(\d{1,6})|(amp|lt|gt|quot|nbsp));/gi, (_, num?: string, named?: string) => {
      if (num) {
        const code = Number(num);
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
      }
      switch (named?.toLowerCase()) {
        case "amp": return "&";
        case "lt": return "<";
        case "gt": return ">";
        case "quot": return "\"";
        default: return " ";
      }
    })
    .replace(/\u200b/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Extracts verified `proofMedia` entries from a DAEX Verify GitHub comment body.
 * Only parses comments with a valid Verify marker and strictly stops before the first
 * `<details>` fold (where repro scripts/outputs live), ignores fenced code blocks with
 * exact fence-length matching, skips file/run links, and decodes plain-text captions.
 * Always check `trustedVerifyMarker` (GitHub App authorship) before trusting the comment itself.
 */
export function parseVerifyProofMediaFromComment(body: string | null | undefined): VerifyProofMedia[] {
  const marker = parseVerifyMarkerFromComment(body);
  if (!marker) return [];
  const normalized = (body ?? "").replace(/\r\n?/g, "\n");
  // All verified proof media in both inline and summary comments strictly precedes all `<details>` folds.
  const firstDetails = normalized.indexOf("\n\n<details>");
  const beforeDetails = firstDetails >= 0 ? normalized.slice(0, firstDetails) : normalized;
  const found: VerifyProofMedia[] = [];
  let openFenceLen = 0;
  let inProofSection = false;
  for (const rawLine of beforeDetails.split("\n")) {
    const line = rawLine.trim();
    const fence = /^(`{3,})/.exec(line);
    if (fence) {
      const len = fence[1]!.length;
      if (openFenceLen === 0) openFenceLen = len;
      else if (len >= openFenceLen && /^`{3,}$/.test(line)) openFenceLen = 0;
      continue;
    }
    if (openFenceLen > 0 || !line) continue;
    if (line === "### Visual proof" || line.startsWith("**Proven.** ") || line.startsWith("**Confirmed by reading.** ")) {
      inProofSection = true;
      continue;
    }
    if (line.startsWith("### ") || line.startsWith("#### ")) {
      inProofSection = false;
      continue;
    }
    if (!inProofSection) continue;
    const match = VERIFY_MEDIA_LINE_RE.exec(line);
    if (!match) continue;
    const [, bang, rawLabel, url] = match;
    if (!bang && (/^Open (?:Verify Run )?in DAEX$/i.test(rawLabel!) || /^https:\/\/github\.com\/[^/]+\/[^/]+\/blob\//i.test(url!) || /[?&]type=verify\b/.test(url!))) continue;
    const caption = decodeVerifyPlainText(rawLabel ?? "");
    found.push({
      kind: bang ? "image" : "video",
      url: url!,
      ...(caption ? { caption } : {}),
    });
  }
  return sanitizeVerifyProofMedia(
    found,
    marker.kind === "summary" ? VERIFY_LIMITS.proofMedia * 4 : VERIFY_LIMITS.proofMedia,
  );
}

/** A link to the lines at the reviewed commit, so it still points at them after the next push. */
export function verifyFileLink(repo: string, sha: string, finding: Pick<VerifyFinding, "file" | "line" | "endLine">): string {
  const path = finding.file.split("/").map((part) => encodeURIComponent(part).replace(/[()]/g, (char) => (char === "(" ? "%28" : "%29"))).join("/");
  return `https://github.com/${repo}/blob/${sha}/${path}#L${finding.line}${finding.endLine ? `-L${finding.endLine}` : ""}`;
}
const where = (run: VerifyRun, finding: VerifyFinding): string =>
  `[${cell(`${finding.file}:${finding.line}`).replace(/[[\]]/g, "\\$&")}](${verifyFileLink(run.repo, run.headSha, finding)})`;

/**
 * Whether a reviewer or the judge did not do all of its work, or a script could not run although only
 * what ran is shown. Without a bug, that is no clean bill.
 */
export function verifyIsIncomplete({ steps }: Pick<VerifyRun, "steps">, proofPolicy: VerifyRepoConfig["proofPolicy"]): boolean {
  const statusOf = (id: VerifyRun["steps"][number]["id"]) => steps.find((step) => step.id === id)?.status;
  const over = (id: VerifyRun["steps"][number]["id"]) => statusOf(id) === "done" || statusOf(id) === "skipped";
  return !over("detectives") || !over("judge")
    || (proofPolicy === "proven_only" && (!over("scientist") || (statusOf("detectives") === "done" && statusOf("snapshot_boot") !== "done")));
}

const SUMMARY_HEAD = "| Severity | Bug | Where | Proof |";
const SUMMARY_ROWS = 25;
const SUMMARY_DETAILS = 10;
/** GitHub takes 65,536 characters, and an entity makes six out of one. Scripts are left out before a bug is. */
const SUMMARY_MAX = 60_000;
/** Room for 25 titles of entities only: an iPhone shows a shorter table as a plain comment. Only very long paths can fill it. */
const SUMMARY_ROWS_MAX = 45_000;
/** The first of `texts` that fit in `room`, each with the line breaks between them. */
function thatFit(texts: readonly string[], room: number): string[] {
  let left = room;
  const end = texts.findIndex((text) => (left -= text.length + 2) < 0);
  return texts.slice(0, end < 0 ? texts.length : end);
}
const bugs = (count: number): string => `${count} ${count === 1 ? "bug" : "bugs"}`;

export type VerifySummaryOptions = {
  /** Bugs of earlier reviews that this one found fixed. */
  fixedCount?: number;
  /** See `verifyIsIncomplete`. */
  incomplete?: boolean;
  /** Visual proof mode configured for the repository (recorded on the summary marker when set). */
  proofMode?: VerifyProofMode;
};

/** `findings`: every open bug. `outOfDiffFindings`: those of them that no line comment shows, written out here. */
export function buildVerifySummaryComment(
  run: VerifyRun, findings: readonly VerifyFinding[], outOfDiffFindings: readonly VerifyFinding[], runLink: string, { fixedCount = 0, incomplete = false, proofMode }: VerifySummaryOptions = {},
): string {
  const proven = findings.filter((finding) => finding.tier === "PROVEN").length;
  const fixed = fixedCount ? ` ${bugs(fixedCount)} found earlier ${fixedCount === 1 ? "is" : "are"} fixed.` : "";
  const verdict = run.status === "failed" ? "The review did not finish, so this is not a clean result."
    : !findings.length && incomplete ? "Found no bugs, but not everything was checked, so this is not a clean result."
    : findings.length ? `Found ${bugs(findings.length)}${proven ? `, ${proven} proven by running the code` : ""}.` : "Found no bugs.";
  const rows = thatFit(findings.slice(0, SUMMARY_ROWS).map((finding) =>
    `| ${SEVERITY_NAMES[finding.severity]} | ${cell(finding.title)} | ${where(run, finding)} | ${finding.tier === "PROVEN" ? "Proven" : "Confirmed by reading"} |`), SUMMARY_ROWS_MAX);
  // Half a thousand characters are for the lines around these.
  const written = thatFit(outOfDiffFindings.slice(0, SUMMARY_DETAILS).map((finding) => [
    `#### ${oneLine(finding.title)}`, where(run, finding), safeProse(clip(finding.explanation, 1_200)), tierLine(finding),
    ...proofBlocks(mediaOnly(finding)),
  ].filter(Boolean).join("\n\n")), SUMMARY_MAX - rows.join("\n").length - runLink.length - 500);

  // Embed verified proof media for in-diff findings in the summary too (without duplicating out-of-diff entries).
  const outOfDiffIds = new Set(outOfDiffFindings.slice(0, written.length).map((finding) => finding.id));
  const visualCandidates = findings
    .filter((finding) => !outOfDiffIds.has(finding.id))
    .map((finding) => ({ finding, lines: mediaMarkdownLines(finding.proofMedia) }))
    .filter((entry) => entry.lines.length > 0);
  const baseWithoutVisual = [
    formatVerifyMarker({ kind: "summary", runId: run.id, sha: run.headSha, mediaCount: 100, ...(proofMode ? { proofMode } : {}) }),
    "### DAEX Verify",
    `${verdict}${fixed} Reviewed \`${run.headSha.slice(0, 7)}\`.`,
    ...(rows.length ? [[SUMMARY_HEAD, "| --- | --- | --- | --- |", ...rows].join("\n")] : []),
    ...(findings.length > rows.length ? [`${findings.length - rows.length} more are in DAEX.`] : []),
    ...(written.length ? ["### Not on a changed line", ...written] : []),
    ...(outOfDiffFindings.length > written.length ? [`${outOfDiffFindings.length - written.length} more of these are in DAEX.`] : []),
    runLinkLine(runLink),
  ].join("\n\n");
  const visualRoom = Math.max(0, SUMMARY_MAX - baseWithoutVisual.length - "### Visual proof".length - 6);
  const visualBlocks = thatFit(
    visualCandidates.map(({ finding, lines }) => [
      `**${oneLine(finding.title)}** (${where(run, finding)})`,
      ...lines,
    ].join("\n\n")),
    visualRoom,
  );
  const embeddedMediaCount = visualCandidates
    .slice(0, visualBlocks.length)
    .reduce((sum, entry) => sum + entry.lines.length, 0)
    + outOfDiffFindings
      .slice(0, written.length)
      .reduce((sum, finding) => sum + mediaMarkdownLines(finding.proofMedia).length, 0);

  const parts = [
    formatVerifyMarker({
      kind: "summary",
      runId: run.id,
      sha: run.headSha,
      ...(embeddedMediaCount > 0 ? { mediaCount: embeddedMediaCount } : {}),
      ...(proofMode ? { proofMode } : {}),
    }),
    "### DAEX Verify",
    `${verdict}${fixed} Reviewed \`${run.headSha.slice(0, 7)}\`.`,
    ...(rows.length ? [[SUMMARY_HEAD, "| --- | --- | --- | --- |", ...rows].join("\n")] : []),
    ...(findings.length > rows.length ? [`${findings.length - rows.length} more are in DAEX.`] : []),
    ...(visualBlocks.length ? ["### Visual proof", ...visualBlocks] : []),
    ...(written.length ? ["### Not on a changed line", ...written] : []),
    ...(outOfDiffFindings.length > written.length ? [`${outOfDiffFindings.length - written.length} more of these are in DAEX.`] : []),
  ];
  // No line comment shows these scripts. They come after every bug: a script can hold text that looks like
  // the next bug, and whoever reads this comment again takes the first one that does.
  let room = SUMMARY_MAX - [...parts, runLinkLine(runLink)].join("\n\n").length;
  for (const finding of outOfDiffFindings.slice(0, written.length)) {
    const proof = proofFolds(finding);
    const block = proof.length ? [`**How to see ${oneLine(`\`${finding.file}:${finding.line}\``)}**`, ...proof].join("\n\n") : "";
    if (!block || block.length + 2 > room) continue;
    parts.push(block);
    room -= block.length + 2;
  }
  return [...parts, runLinkLine(runLink)].join("\n\n");
}

/* ---- The publish plan ---- */

export const VERIFY_MAX_INLINE_COMMENTS = 8;
export const VERIFY_CHECK_NAME = "DAEX Verify";

/** A review thread on the pull request that DAEX's GitHub App started with a finding. */
export type VerifyPriorThread = {
  threadId: string;
  findingId: string;
  /** The review that posted it. */
  runId: string;
  isResolved: boolean;
  /** DAEX resolved it, not a person. Such a bug is posted again when it comes back. */
  resolvedByVerify: boolean;
};

/** The summary comment of this same run, or else the newest, that DAEX's GitHub App left on the pull request. */
export type VerifyPriorSummary = { commentId: number; runId: string };

export type VerifyPublishPlan = {
  /** Null without "Checks: write". */
  checkRun: { conclusion: "success" | "neutral" | "failure" | "action_required"; title: string; summary: string } | null;
  checksPermissionMissing: boolean;
  inlineComments: Array<{ findingId: string; path: string; line: number; startLine?: number; body: string }>;
  /** `updateCommentId`: the comment to write over. Null: post a new one. */
  summary: { body: string; updateCommentId: number | null } | null;
  resolveThreadIds: string[];
};

const rank = (finding: VerifyFinding): number => VERIFY_SEVERITIES.indexOf(finding.severity) * 2 + (finding.tier === "PROVEN" ? 0 : 1);

/** The findings a repository's settings let Verify show, the worst first. */
export function visibleVerifyFindings(findings: readonly VerifyFinding[], config: Pick<VerifyRepoConfig, "proofPolicy">): VerifyFinding[] {
  return findings
    .filter((finding) => finding.feedback !== "intended_behavior" && !finding.resolvedAt && (config.proofPolicy !== "proven_only" || finding.tier === "PROVEN"))
    .sort((a, b) => rank(a) - rank(b));
}

/** What to post for a finished run. `findings` are the bugs still open on the pull request, older ones too. */
export function planVerifyGithubPublish(
  run: VerifyRun,
  findings: readonly VerifyFinding[],
  priorThreads: readonly VerifyPriorThread[],
  config: Pick<VerifyRepoConfig, "proofPolicy" | "checkRunMode" | "commentOnCleanPr" | "singleUpdatingSummary" | "autoResolveFixedThreads"> & Partial<Pick<VerifyRepoConfig, "proofMode">>,
  hasChecksWrite: boolean,
  { runLink, priorSummary = null, fixedEarlier = [], maxInline = VERIFY_MAX_INLINE_COMMENTS }: { runLink: string; fixedEarlier?: readonly string[]; priorSummary?: VerifyPriorSummary | null; maxInline?: number },
): VerifyPublishPlan {
  const open = visibleVerifyFindings(findings, config);
  const failed = run.status === "failed";
  const incomplete = verifyIsIncomplete(run, config.proofPolicy);
  const unsure = failed || (!open.length && incomplete);
  const openIds = new Set(open.map((finding) => finding.id));
  const fixed = new Set([...run.rechecks.filter((entry) => entry.status === "fixed").map((entry) => entry.findingId), ...fixedEarlier].filter((id) => !openIds.has(id)));
  // A thread that is open, or that a person resolved, already says it.
  const threaded = new Set(priorThreads.filter((thread) => !thread.isResolved || !thread.resolvedByVerify).map((thread) => thread.findingId));
  // Posted again after it got stuck halfway, a review has used some of its room already.
  const room = Math.max(0, maxInline - priorThreads.filter((thread) => thread.runId === run.id).length);
  const inline = open.filter((finding) => finding.inDiff && !threaded.has(finding.id)).slice(0, room);
  const inlineIds = new Set(inline.map((finding) => finding.id));
  const unshown = open.filter((finding) => !inlineIds.has(finding.id) && !threaded.has(finding.id));
  // A bug outside the change has no thread, so what this review saw fixed counts too.
  const fixedCount = new Set([...priorThreads.filter((thread) => !thread.isResolved).map((thread) => thread.findingId), ...run.rechecks.filter((entry) => entry.status === "fixed").map((entry) => entry.findingId)].filter((id) => fixed.has(id))).size;
  const body = buildVerifySummaryComment(run, open, unshown, runLink, { fixedCount, incomplete, ...(config.proofMode ? { proofMode: config.proofMode } : {}) });
  // Posting the same review again always writes over its own comment.
  const overwrites = priorSummary && (config.singleUpdatingSummary || priorSummary.runId === run.id);
  // An older summary that lists bugs is brought up to date even when a clean pull request gets no comment.
  // A review that did not finish knows nothing new, so it leaves that list as it is: its check says so.
  const wantsSummary = !(failed && priorSummary) && (Boolean(overwrites) || open.length > 0 || (!unsure && config.commentOnCleanPr));
  const blocking = config.checkRunMode === "blocking";
  return {
    checkRun: hasChecksWrite ? {
      conclusion: unsure ? (blocking ? "action_required" : "neutral") : open.length ? (blocking ? "failure" : "neutral") : "success",
      title: failed ? "The review did not finish" : unsure ? "No bugs found, but not everything was checked" : open.length ? `Found ${bugs(open.length)}` : "No bugs found",
      summary: body,
    } : null,
    checksPermissionMissing: !hasChecksWrite,
    inlineComments: inline.map((finding) => ({
      findingId: finding.id, path: finding.file, line: finding.endLine ?? finding.line,
      ...(finding.endLine ? { startLine: finding.line } : {}),
      body: buildVerifyInlineComment(finding, runLink, run),
    })),
    summary: wantsSummary ? { body, updateCommentId: overwrites ? priorSummary.commentId : null } : null,
    resolveThreadIds: config.autoResolveFixedThreads ? priorThreads.filter((thread) => !thread.isResolved && fixed.has(thread.findingId)).map((thread) => thread.threadId) : [],
  };
}

/** The line numbers on the new side of a file's patch: GitHub takes a review comment only on these. */
export function verifyCommentableLines(patch: string | null | undefined): Set<number> {
  const lines = new Set<number>();
  let at = 0;
  for (const line of (patch ?? "").split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) at = Number(hunk[1]);
    else if (at && (line.startsWith("+") || line.startsWith(" "))) lines.add(at++);
  }
  return lines;
}
