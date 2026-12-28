/**
 * The longest a child's final message may run in its parent's report. The
 * parent reads the report, not the child's transcript, so lists, code and
 * line breaks are kept; only the start of a very long reply is dropped. It
 * stays under the 4,000-character `summary` cap a wake keeps when it crosses a
 * scope or a machine (`readExternalParentWake`), with room for the notes.
 */
export const CHILD_REPORT_MAX_CHARS = 3_500;

/** Facts pulled from an omitted start stay within this many characters, even when the body is long. */
const KEY_FACTS_MAX_CHARS = 650;
const KEY_FACTS_HEADER = "[Key facts from omitted start]";
/** Keeps the bounded report (cut note + key facts + body) well under EXTERNAL_WAKE_TEXT_MAX (6,000). */
const MAX_CUT_BODY_CHARS = 4_500;

/**
 * The line in front of a cut report. The report joins every assistant message
 * of the child's last turn (text before and after its tool calls), which the
 * transcript keeps as separate entries, so the read it names is bounded: the
 * parent gets the key facts from the omitted start and reads only the specific
 * file, diff or command output it needs instead of dumping a huge transcript
 * into its context.
 */
export function childReportCutNote(childSessionId: string, childTurnId?: string | null): string {
  const turn = childTurnId?.trim();
  const turnNote = turn ? ` (turn ${turn})` : "";
  return `[The start of this reply was cut${turnNote}. Read a bounded slice with: daex chat read ${childSessionId} --limit 20 --max-chars 24000`
    + ` (or getChatTranscript with sessionId ${childSessionId}, limit 20, maxChars 24000);`
    + " inspect the specific file, diff or command output instead of dumping the full transcript.]";
}

const FENCE_LINE = /^\s{0,3}(`{3,}|~{3,})(.*)$/;
/** The longest info string kept on a reopened fence ("ts", "python title=x"). */
const MAX_FENCE_INFO = 40;

/**
 * The fence still open after `lines`, as a line that reopens it, or null. A
 * fence closes only on the same character at least as long with nothing
 * after it, so a shorter fence inside a longer one is content.
 */
function openFenceAtCut(lines: readonly string[]): string | null {
  let active: { marker: string; info: string } | null = null;
  for (const line of lines) {
    const match = FENCE_LINE.exec(line);
    if (!match) continue;
    const marker = match[1]!;
    const rest = match[2]!.trim();
    if (!active) {
      active = { marker, info: rest };
    } else if (marker[0] === active.marker[0] && marker.length >= active.marker.length && !rest) {
      active = null;
    }
  }
  return active ? `${active.marker}${active.info.slice(0, MAX_FENCE_INFO)}` : null;
}

const GITHUB_PR_URL_SOURCE = "https?:\\/\\/(?:www\\.)?github\\.com\\/[A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+\\/pull\\/\\d+";
const PR_MENTION_SOURCE = "#\\d{1,7}\\b";
const SHA_TOKEN_SOURCE = "\\b[0-9a-fA-F]{7,64}\\b";
const SHA_LABELS: ReadonlySet<string> = new Set([
  "sha", "sha1", "sha256", "sha1sum", "commit", "head", "tree", "base", "hash",
]);
const ASK_OR_BLOCKER_LINE = /\b(?:holding for|held for|blocked|may i|should i|approval|needs? (?:a )?decision|needs? your|waiting (?:on|for) you)\b|\bplease\s+(?:run|arrange|advise|review|relay)\b|\?\s*$/i;
const ERROR_LINE = /\b(?:[A-Za-z]*Error|exception|fatal|traceback)\b|\berror\s*(?::|TS\d+\b)|\b(?:[1-9]\d*\s+failed|tests?\s+failed|build\s+failed|check(?:s)?\s+failed|command\s+failed|exit(?:ed)?\s+(?:with\s+)?code\s+[1-9]\d*|fail\s+\S+|could not|cannot|unable to|denied)\b/i;
const BENIGN_ERROR_PHRASE = /\b(?:0\s+(?:failed|failures?|errors?)|no\s+(?:failed|failures?|errors?)|without\s+errors?|fail-?safe|error-?(?:handling|boundary|handler|code|message|type|state))\b/gi;

function clipAroundMatch(text: string, match: RegExpExecArray | null, maxChars: number): string {
  if (text.length <= maxChars || !match || match.index < Math.floor(maxChars * 0.7)) {
    return clipFactText(text, maxChars);
  }
  const half = Math.floor(maxChars / 2);
  const start = Math.max(0, Math.min(text.length - maxChars + 2, match.index - half));
  const end = Math.min(text.length, start + maxChars - 2);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  return `${prefix}${text.slice(start, end).trim()}${suffix}`;
}

function mentionsShaLabel(line: string): boolean {
  const tokens = line
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  return tokens.some((token) => SHA_LABELS.has(token));
}

function clipFactText(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars === 1) return "…";
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

function joinWithinBudget(items: readonly string[], separator: string, maxChars: number): string {
  let out = "";
  for (const item of items) {
    const candidate = out ? `${out}${separator}${item}` : item;
    if (candidate.length <= maxChars) {
      out = candidate;
      continue;
    }
    if (!out) return clipFactText(item, maxChars);
    const room = maxChars - out.length - separator.length;
    if (room >= 8) return `${out}${separator}${clipFactText(item, room)}`;
    return out.length < maxChars ? `${out}…` : out;
  }
  return out;
}

function containsBoundedToken(haystack: string, token: string): boolean {
  if (!token) return false;
  const text = haystack.toLowerCase();
  const needle = token.toLowerCase();
  let from = 0;
  while (from <= text.length - needle.length) {
    const index = text.indexOf(needle, from);
    if (index < 0) return false;
    const before = index > 0 ? text[index - 1]! : "";
    const after = text[index + needle.length] ?? "";
    if ((!before || !/[0-9a-z_]/.test(before)) && (!after || !/[0-9a-z_]/.test(after))) return true;
    from = index + 1;
  }
  return false;
}

/**
 * Deterministic facts from the omitted start of a cut reply: explicit
 * asks/blockers, the first concrete error, GitHub PR URLs and #NNNN refs, and
 * labeled commit/tree/diff SHAs. Anything already visible in the kept tail is
 * left out, and the compact block never runs past KEY_FACTS_MAX_CHARS.
 */
function buildKeyFactsBlock(
  omittedLines: readonly string[],
  keptText: string,
  maxFactsChars = KEY_FACTS_MAX_CHARS,
): string | null {
  if (maxFactsChars < 80) return null;
  const askItems: string[] = [];
  const errorItems: string[] = [];
  const prItems: string[] = [];
  const shaItems: string[] = [];
  const askLines = new Set<string>();
  const seenPr = new Set<string>();
  const seenSha = new Set<string>();
  let firstErrorTaken = false;

  const prPattern = new RegExp(`${GITHUB_PR_URL_SOURCE}|${PR_MENTION_SOURCE}`, "gi");
  const shaPattern = new RegExp(SHA_TOKEN_SOURCE, "g");

  for (const rawLine of omittedLines) {
    const line = rawLine.trim();
    if (!line) continue;
    const lower = line.toLowerCase();

    const askMatch = ASK_OR_BLOCKER_LINE.exec(line);
    if (askMatch && !askLines.has(lower) && !keptText.includes(line)) {
      askLines.add(lower);
      if (askItems.length < 6) askItems.push(clipAroundMatch(line, askMatch, 220));
    }
    const errCandidate = !firstErrorTaken ? line.replace(BENIGN_ERROR_PHRASE, " ") : "";
    const errMatch = errCandidate ? ERROR_LINE.exec(errCandidate) : null;
    if (errMatch && !askLines.has(lower) && !keptText.includes(line)) {
      firstErrorTaken = true;
      errorItems.push(clipAroundMatch(line, ERROR_LINE.exec(line) ?? errMatch, 220));
    }

    for (const match of line.matchAll(prPattern)) {
      const ref = match[0];
      const key = ref.toLowerCase();
      if (seenPr.has(key) || containsBoundedToken(keptText, ref)) continue;
      seenPr.add(key);
      if (prItems.length < 20) prItems.push(clipFactText(ref, 140));
    }

    if (mentionsShaLabel(line)) {
      for (const match of line.matchAll(shaPattern)) {
        const sha = match[0];
        const key = sha.toLowerCase();
        if (seenSha.has(key) || containsBoundedToken(keptText, sha)) continue;
        seenSha.add(key);
        if (shaItems.length < 20) shaItems.push(sha);
      }
    }
  }

  const sections: Array<{ label: string; items: string[]; separator: string }> = [];
  if (askItems.length > 0) sections.push({ label: "- Asks/blockers: ", items: askItems, separator: "; " });
  if (errorItems.length > 0) sections.push({ label: "- Error: ", items: errorItems, separator: "; " });
  if (prItems.length > 0) sections.push({ label: "- PRs: ", items: prItems, separator: ", " });
  if (shaItems.length > 0) sections.push({ label: "- SHAs: ", items: shaItems, separator: ", " });
  if (sections.length === 0) return null;

  const fixedChars = KEY_FACTS_HEADER.length
    + sections.length
    + sections.reduce((sum, section) => sum + section.label.length, 0);
  let contentBudget = Math.max(0, maxFactsChars - fixedChars);
  if (contentBudget <= 0) return null;
  const lines: string[] = [];
  for (let index = 0; index < sections.length; index += 1) {
    const section = sections[index]!;
    const remainingSections = sections.length - index;
    const share = Math.floor(contentBudget / remainingSections);
    const content = joinWithinBudget(section.items, section.separator, share);
    if (!content) continue;
    lines.push(section.label + content);
    contentBudget -= content.length;
  }
  if (lines.length === 0) return null;
  return [KEY_FACTS_HEADER, ...lines].join("\n");
}

/**
 * What a woken parent reads for one child turn: who finished, why it hears
 * from this chat when the child was relinked, then the report. The one place
 * this text is built, so a relink never edits a finished string.
 */
export function composeChildWakeText(args: {
  childTitle: string;
  childSessionId: string;
  relinkNote?: string | null;
  summary: string;
}): string {
  return [
    `Your subagent "${args.childTitle}" (${args.childSessionId}) finished a turn.`,
    ...(args.relinkNote ? [args.relinkNote] : []),
    "",
    args.summary,
  ].join("\n");
}

/**
 * The end of a child's final message, newlines kept. A reply longer than
 * `maxChars` keeps its last lines (the closing summary lives there) behind a
 * line saying the start was cut and how to read it, plus a compact block of
 * critical facts from the omitted start (asks, blockers, first error, PR refs
 * and labeled SHAs) that are not already in the kept tail. A cut that lands
 * inside a code block reopens the block, so the kept part still renders as
 * code.
 */
export function boundChildReport(
  text: string,
  options: { childSessionId: string; childTurnId?: string | null; maxChars?: number },
): string {
  const maxChars = options.maxChars ?? CHILD_REPORT_MAX_CHARS;
  // Only line endings and the blank edges change: inner blank lines can be
  // content (a string literal in code), and the first line's indentation can
  // make it an indented code block.
  const normalized = text.replace(/\r\n/g, "\n").replace(/^(?:[ \t]*\n)+/, "").trimEnd();
  if (normalized.length <= maxChars) return normalized;
  const turn = options.childTurnId?.trim();
  const turnOverhead = turn ? ` (turn ${turn})`.length : 0;
  const bodyMaxChars = Math.max(1, Math.min(maxChars - turnOverhead, MAX_CUT_BODY_CHARS));
  const lines = normalized.split("\n");
  // The last lines that fit `budget`; at least one.
  const tail = (budget: number): string[] => {
    const kept: string[] = [];
    let length = 0;
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index]!;
      if (kept.length > 0 && length + line.length + 1 > budget) break;
      kept.unshift(line);
      length += line.length + 1;
    }
    return kept;
  };
  type ReportCut = { opener: string | null; kept: string[]; omitted: string[]; keptText: string };
  /**
   * Cut the reply so the reopened fence, the key-facts block (whose length is
   * `factsOverhead`) and the kept tail together fit `bodyMaxChars`. Settle the
   * fence and the cut together because a smaller budget moves the cut, which
   * can change which fence is open at it.
   */
  const cutFor = (factsOverhead: number): ReportCut => {
    let opener: string | null = null;
    let kept = tail(Math.max(1, bodyMaxChars - factsOverhead));
    for (let round = 0; round < 6; round += 1) {
      const nextOpener = openFenceAtCut(lines.slice(0, lines.length - kept.length));
      const nextBudget = Math.max(1, bodyMaxChars - factsOverhead - (nextOpener ? nextOpener.length + 1 : 0));
      const nextKept = tail(nextBudget);
      const same = nextOpener === opener
        && nextKept.length === kept.length
        && nextKept.every((line, index) => line === kept[index]);
      opener = nextOpener;
      kept = nextKept;
      if (same) break;
    }
    opener = openFenceAtCut(lines.slice(0, lines.length - kept.length));
    const finalBudget = Math.max(1, bodyMaxChars - factsOverhead - (opener ? opener.length + 1 : 0));
    const omitted = lines.slice(0, lines.length - kept.length);
    // One line longer than the budget: keep its end, and count the dropped
    // start as part of the omitted prefix.
    if (kept.length === 1 && kept[0]!.length > finalBudget) {
      const keepCount = Math.max(1, finalBudget - 1);
      const line = kept[0]!;
      omitted.push(line.slice(0, line.length - keepCount));
      kept = [`…${line.slice(-keepCount)}`];
    }
    if (opener) kept = [opener, ...kept];
    const keptText = kept.join("\n");
    return { opener, kept: opener ? kept.slice(1) : kept, omitted, keptText };
  };
  // The kept tail shrinks when a facts block is added, which moves the cut
  // earlier and can reveal more facts: iterate to the fixed point. Cap the
  // facts block proportionally on tiny `maxChars` budgets so it never crowds
  // out the kept tail.
  const maxFactsChars = bodyMaxChars >= 300 ? Math.min(KEY_FACTS_MAX_CHARS, Math.floor(bodyMaxChars * 0.35)) : 0;
  let cut = cutFor(0);
  let factsBlock: string | null = buildKeyFactsBlock(cut.omitted, cut.keptText, maxFactsChars);
  if (factsBlock) {
    let currentFacts = factsBlock;
    let settled = false;
    for (let round = 0; round < 12; round += 1) {
      const nextCut = cutFor(currentFacts.length + 1);
      const nextFacts = buildKeyFactsBlock(nextCut.omitted, nextCut.keptText, maxFactsChars);
      cut = nextCut;
      if (nextFacts === currentFacts) {
        settled = true;
        break;
      }
      factsBlock = nextFacts;
      if (!nextFacts) {
        settled = true;
        break;
      }
      currentFacts = nextFacts;
    }
    if (!settled) {
      // Pathological growth past the round cap: reserve the maximum facts
      // block so the report still cannot exceed the budget.
      cut = cutFor(maxFactsChars + 1);
      factsBlock = buildKeyFactsBlock(cut.omitted, cut.keptText, maxFactsChars);
    }
  }
  return [
    childReportCutNote(options.childSessionId, options.childTurnId),
    ...(factsBlock ? [factsBlock] : []),
    ...(cut.opener ? [cut.opener] : []),
    ...cut.kept,
  ].join("\n");
}
