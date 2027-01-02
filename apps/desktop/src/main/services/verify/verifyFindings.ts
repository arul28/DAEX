/**
 * What happens to a suspected bug between the agents: reading it from what an agent wrote, putting the
 * same bug found twice together, deciding what a script's four runs prove, and what the judge may drop.
 * Pure, so the rules that decide what reaches a pull request are in one place.
 */
import { randomUUID } from "node:crypto";
import { VERIFY_LIMITS, VERIFY_SEVERITIES, verifyRepoPath, type VerifyFinding, type VerifyReproScript, type VerifySeverity } from "../../../shared/verify/verifyTypes";
import { parseVerifyVisualProofSpec, type VerifyVisualProofSpec } from "./verifyProof";

/** A suspected bug, before anything confirmed it. */
export type VerifyCandidate = {
  id: string;
  file: string;
  line: number;
  endLine?: number;
  severity: VerifySeverity;
  title: string;
  explanation: string;
  /** How many of the reviewers found it. */
  votes: number;
};

type Fields = Record<string, unknown>;

/** Every JSON object an agent wrote on a line of its own, or in a code block. Anything else is talk. */
export function jsonObjectsIn(text: string): Fields[] {
  const found: Fields[] = [];
  const take = (raw: string): boolean => {
    try {
      const value: unknown = JSON.parse(raw);
      const objects = (Array.isArray(value) ? value : [value]).filter((entry): entry is Fields => Boolean(entry) && typeof entry === "object" && !Array.isArray(entry));
      found.push(...objects);
      return objects.length > 0;
    } catch {
      return false;
    }
  };
  const rest = text.replace(/```[a-z]*\r?\n([\s\S]*?)```/gi, (block, body: string) => (/^\s*[[{]/.test(body) && take(body.trim()) ? "" : block));
  for (const line of rest.split("\n")) {
    const trimmed = line.trim().replace(/^[-*]\s+/, "").replace(/^`|`$/g, "");
    if (trimmed.startsWith("{")) take(trimmed);
  }
  return found;
}

const textOf = (value: unknown, max: number): string => (typeof value === "string" ? value.trim().slice(0, max) : "");
const lineOf = (value: unknown): number | null => {
  const line = typeof value === "string" ? Number(value) : value;
  return typeof line === "number" && Number.isSafeInteger(line) && line > 0 ? line : null;
};
const severityOf = (value: unknown): VerifySeverity | null =>
  VERIFY_SEVERITIES.find((entry) => typeof value === "string" && entry === value.toLowerCase()) ?? null;

export function candidatesIn(text: string): VerifyCandidate[] {
  return jsonObjectsIn(text).flatMap((raw) => {
    const file = verifyRepoPath(raw.file);
    const line = lineOf(raw.line);
    const title = textOf(raw.title, VERIFY_LIMITS.title).replace(/\s+/g, " ");
    const severity = severityOf(raw.severity);
    if (!file || !line || !title || !severity) return [];
    const endLine = lineOf(raw.endLine);
    return [{ id: `f_${randomUUID()}`, file, line, ...(endLine && endLine > line ? { endLine } : {}), severity, title, explanation: textOf(raw.explanation, VERIFY_LIMITS.explanation), votes: 1 }];
  });
}

/** Which of `files` a reviewer said it read, as `CHECKED path`. A path may have spaces, and the line more words. */
export function checkedFilesIn(text: string, files: readonly string[]): Set<string> {
  const lines = [...text.matchAll(/^\W*CHECKED\b(.*)$/gim)].map((match) => match[1]!.replace(/\\/g, "/").replace(/(^|[\s`"'(])\.\//g, "$1"));
  return new Set(files.filter((file) => lines.some((line) => {
    for (let at = line.indexOf(file); at >= 0; at = line.indexOf(file, at + 1)) {
      if (!/[\w/.@-]/.test(line[at - 1] ?? " ") && !/^(?:[\w/-]|\.\w)/.test(line.slice(at + file.length))) return true;
    }
    return false;
  })));
}

const COMMON = new Set("the and for that this with when from into not are was has have can will its but then than which where while does instead never always code function file line value returns return called call".split(" "));
const wordsOf = (text: string): Set<string> =>
  new Set((text.toLowerCase().match(/[a-z0-9_]{3,}/g) ?? []).filter((word) => !COMMON.has(word)));
/** How much of the shorter text the other one shares, from 0 to 1. */
function overlap(a: string, b: string): number {
  const [left, right] = [wordsOf(a), wordsOf(b)];
  const smaller = Math.min(left.size, right.size);
  return smaller ? [...left].filter((word) => right.has(word)).length / smaller : 0;
}

type Placed = Pick<VerifyCandidate, "file" | "line" | "endLine" | "title" | "explanation">;
const NEAR_LINES = 6;
/** Whether two reports name the same bug: the same place and similar words, or the same words further apart in one file. */
export function isSameBug(a: Placed, b: Placed): boolean {
  if (a.file !== b.file) return false;
  const apart = Math.max(a.line, b.line) - Math.min(a.endLine ?? a.line, b.endLine ?? b.line);
  const title = overlap(a.title, b.title);
  if (apart <= NEAR_LINES) return title >= 0.34 || overlap(`${a.title} ${a.explanation}`, `${b.title} ${b.explanation}`) >= 0.4;
  return title >= 0.75;
}

const rank = (severity: VerifySeverity): number => VERIFY_SEVERITIES.indexOf(severity);

/** The candidates with the same bug counted once: most often found first, then the most severe. */
export function dedupeCandidates(candidates: readonly VerifyCandidate[]): VerifyCandidate[] {
  const kept: VerifyCandidate[] = [];
  for (const candidate of candidates) {
    const at = kept.findIndex((entry) => isSameBug(entry, candidate));
    if (at < 0) {
      kept.push(candidate);
      continue;
    }
    const same = kept[at]!;
    // The fuller report speaks for both.
    const fuller = candidate.explanation.length > same.explanation.length ? candidate : same;
    kept[at] = {
      ...fuller,
      id: same.id,
      severity: rank(candidate.severity) < rank(same.severity) ? candidate.severity : same.severity,
      votes: same.votes + candidate.votes,
    };
  }
  return kept.sort((a, b) => b.votes - a.votes || rank(a.severity) - rank(b.severity));
}

/* ---- What a script proved ---- */

export const VERIFY_RESULT_MARK = "DAEX_VERIFY_RESULT:";

/** `stdout` is where a verdict is read; `output` is both streams, for a person. */
export type ScriptRun = { output: string; stdout: string; exitCode: number | null; timedOut: boolean };
/** `missing`: the code under test is not there, which says nothing about a bug in code that was moved. */
export type ScriptVerdict = "bug" | "ok" | "missing" | "unclear";

/**
 * What one run said, on a line of its own. A test runner prints more lines after it. A script that
 * crashed, was stopped, or says two different things proves nothing.
 */
export function verdictOfRun(run: ScriptRun): ScriptVerdict {
  if (run.timedOut || run.exitCode !== 0) return "unclear";
  const said = new Set([...run.stdout.matchAll(/^[ \t]*DAEX_VERIFY_RESULT:[ \t]*(bug|ok|missing)[ \t]*\r?$/gm)].map((match) => match[1] as ScriptVerdict));
  return said.size === 1 ? [...said][0]! : "unclear";
}

/** Two runs that agree, else unclear: a script that changes its mind proves nothing. */
export function verdictOfPair(runs: readonly ScriptRun[]): ScriptVerdict {
  const [first, second] = runs.map(verdictOfRun);
  return runs.length === 2 && first === second ? first! : "unclear";
}

/**
 * `proven`: the bug showed twice with the pull request and twice did not without it. `old`: it was there
 * before the pull request, so it is not this one's. `static`: what ran settles nothing either way.
 */
export function classifyProof(head: ScriptVerdict, base: ScriptVerdict): "proven" | "old" | "static" | "refuted" {
  if (head === "ok") return "refuted";
  if (head !== "bug") return "static";
  return base === "ok" || base === "missing" ? "proven" : base === "bug" ? "old" : "static";
}

/** What a scientist answered about one candidate. */
export type ScientistAnswer = {
  verdict: "repro" | "static" | "refuted";
  explanation: string;
  script: VerifyReproScript | null;
  visualProof?: VerifyVisualProofSpec | null;
  /** True when the model supplied a `visualProof` object that was rejected by parser validation. */
  visualProofRejected?: boolean;
};

export function scientistAnswerIn(text: string): ScientistAnswer | null {
  for (const raw of jsonObjectsIn(text).reverse()) {
    const verdict = raw.verdict;
    if (verdict !== "repro" && verdict !== "static" && verdict !== "refuted") continue;
    const fileName = verifyRepoPath(raw.fileName);
    const content = typeof raw.content === "string" && raw.content.length <= VERIFY_LIMITS.reproScript ? raw.content : "";
    const command = typeof raw.command === "string" && raw.command.length <= VERIFY_LIMITS.command && !/[\r\n\0]/.test(raw.command) ? raw.command.trim() : "";
    const script = fileName && content.trim() && command ? { fileName, content, command } : null;
    const suppliedVisualProof = raw.visualProof !== undefined && raw.visualProof !== null;
    const visualProof = suppliedVisualProof ? parseVerifyVisualProofSpec(raw.visualProof) : null;
    return {
      verdict: verdict === "repro" && !script ? "static" : verdict,
      explanation: textOf(raw.explanation, VERIFY_LIMITS.explanation),
      script: verdict === "repro" ? script : null,
      ...(visualProof ? { visualProof } : {}),
      ...(suppliedVisualProof && !visualProof ? { visualProofRejected: true } : {}),
    };
  }
  return null;
}

/* ---- The judge ---- */

/** The only reasons that drop a bug which a script proved. "Unlikely" is not one: it happened four runs in a row. */
const DROPS_A_PROVEN_BUG: ReadonlySet<string> = new Set(["INTENDED_BEHAVIOR", "UNREALISTIC_CALLER", "BROKEN_HARNESS"]);

/** `of`: for DUPLICATE, the report that says the same bug. */
export type JudgeVerdict = { id: string; keep: boolean; reason: string; severity: VerifySeverity | null; of: string | null };

export const judgeVerdictsIn = (text: string): Map<string, JudgeVerdict> =>
  new Map(jsonObjectsIn(text).flatMap((raw) => (typeof raw.id === "string" && typeof raw.keep === "boolean"
    ? [[raw.id, { id: raw.id, keep: raw.keep, reason: textOf(raw.reason, 60).toUpperCase().replace(/[\s-]+/g, "_"), severity: severityOf(raw.severity), of: textOf(raw.of, 80) || null }] as const] : [])));

const isCopy = (verdict: JudgeVerdict | undefined): boolean => verdict?.keep === false && verdict.reason === "DUPLICATE";

/** The report that speaks for this one: itself, or for a copy where the names it gives end. Reports that name each other in a ring have their best one. */
function spokenForBy(finding: VerifyFinding, findings: readonly VerifyFinding[], verdicts: ReadonlyMap<string, JudgeVerdict>): string | null {
  if (!isCopy(verdicts.get(finding.id))) return finding.id;
  const passed = [finding.id];
  for (;;) {
    const next = verdicts.get(passed.at(-1)!)?.of;
    if (!next) return null;
    if (passed.includes(next)) {
      const ring = findings.filter((entry) => passed.indexOf(entry.id) >= passed.indexOf(next));
      return (ring.find((entry) => entry.tier === "PROVEN") ?? ring[0])?.id ?? null;
    }
    if (!isCopy(verdicts.get(next)) || !findings.some((entry) => entry.id === next)) return next;
    passed.push(next);
  }
}

/**
 * The findings the judge lets through. A proven one stays unless the judge names one of the three
 * reasons above, and stays when there is no judge. One that was only read needs the judge's yes.
 * A copy goes only when the report that speaks for it stays, and a proven copy only when that one is
 * proven too, so the bug itself is always shown.
 *
 * `renewed`: bugs of `earlier` that were reported again. Each takes the new report, which is not in
 * `kept` then, and keeps its id, and with it its thread and what the person said.
 */
export function judgedFindings(
  findings: readonly VerifyFinding[],
  verdicts: ReadonlyMap<string, JudgeVerdict>,
  earlier: readonly VerifyFinding[] = [],
): { kept: VerifyFinding[]; renewed: Map<string, VerifyFinding>; renewedFrom: Map<string, string> } {
  const reports = [...findings, ...earlier];
  const speaker = (finding: VerifyFinding) => spokenForBy(finding, reports, verdicts);
  const shown = new Map(earlier.filter((finding) => verdicts.get(finding.id)?.keep).map((finding) => [finding.id, finding]));
  const copies = new Map(findings.filter((finding) => isCopy(verdicts.get(finding.id))).map((finding) => [finding.id, speaker(finding)]));
  for (const finding of findings) {
    const verdict = verdicts.get(finding.id);
    const stays = copies.has(finding.id) ? copies.get(finding.id) === finding.id
      : finding.tier === "PROVEN" ? !verdict || verdict.keep || !DROPS_A_PROVEN_BUG.has(verdict.reason) : verdict?.keep === true;
    if (stays) shown.set(finding.id, finding);
  }
  const kept = findings
    .filter((finding) => shown.has(finding.id) || (copies.has(finding.id) && finding.tier === "PROVEN" && shown.get(copies.get(finding.id) ?? "")?.tier !== "PROVEN"))
    .map((finding) => ({ ...finding, severity: verdicts.get(finding.id)?.severity ?? finding.severity }))
    .sort((a, b) => (a.tier === b.tier ? rank(a.severity) - rank(b.severity) : a.tier === "PROVEN" ? -1 : 1));
  const renewed = new Map<string, VerifyFinding>();
  const renewedFrom = new Map<string, string>();
  for (const finding of earlier) {
    const at = kept.findIndex((entry) => (entry.tier === "PROVEN" || finding.tier !== "PROVEN") && speaker(entry) !== null && speaker(entry) === speaker(finding));
    if (at >= 0) {
      const fresh = kept.splice(at, 1)[0]!;
      renewedFrom.set(finding.id, fresh.id);
      renewed.set(finding.id, { ...fresh, id: finding.id, ...(fresh.proofMedia?.length ? {} : finding.proofMedia?.length ? { proofMedia: finding.proofMedia } : {}) });
    }
  }
  return { kept, renewed, renewedFrom };
}
