/**
 * Watch regexes come from agents. They run against screen text on every
 * check, in the main process, so a catastrophic pattern would hang the brain.
 *
 * Accepted: up to 256 characters, `/pattern/flags` with flags from `imsu`, or
 * a bare pattern (case-insensitive). Refused: back-references, and a group
 * that contains a quantifier or an alternation and is itself repeated without
 * bound (`(a+)+`, `(a|ab)*`, `(\w+\s?){2,}`), the shapes behind exponential
 * backtracking. That screen is only the first line: polynomial shapes
 * (`a*a*a*a*b`) pass it, so every check runs under a hard time budget too
 * (`matchesAnyWatchText`), and the text it reads is bounded (`boundWatchText`).
 */

import vm from "node:vm";

export const MAX_WATCH_REGEX_LENGTH = 256;
export const MAX_WATCH_TEXT_LENGTH = 1_000;
/** One check's whole regex budget, over every text it reads. */
export const WATCH_MATCH_BUDGET_MS = 25;
/** The budget of the one second try. The clock is real time, so a busy computer can use up the first. */
const WATCH_MATCH_RETRY_BUDGET_MS = 100;

/** A watch the engine refuses: a bad regex, region or app filter, or one too many. */
export class WatchPredicateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WatchPredicateError";
  }
}

type Group = { hasQuantifier: boolean; hasAlternation: boolean };

/** Length of an unbounded quantifier at `i` (`*`, `+`, `{n,}`, `{n,m}` with m > 1), else 0. */
function quantifierAt(pattern: string, i: number): { length: number; unbounded: boolean } | null {
  const ch = pattern[i];
  if (ch === "*" || ch === "+") return { length: 1, unbounded: true };
  if (ch === "?") return { length: 1, unbounded: false };
  if (ch !== "{") return null;
  const match = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(i));
  if (!match) return null;
  const upper = match[2] === undefined ? Number(match[1]) : match[3] === "" ? Infinity : Number(match[3]);
  if (upper > 1_000) throw new WatchPredicateError("Watch regex repeats too many times.");
  return { length: match[0].length, unbounded: upper > 1 };
}

function assertSafePattern(pattern: string): void {
  const stack: Group[] = [];
  const markQuantified = () => { if (stack.length) stack[stack.length - 1]!.hasQuantifier = true; };
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "\\") {
      const next = pattern[i + 1] ?? "";
      if (/[1-9]/.test(next) || next === "k") throw new WatchPredicateError("Watch regex may not use back-references.");
      i += 1;
      continue;
    }
    if (ch === "[") {
      i += 1;
      while (i < pattern.length && pattern[i] !== "]") {
        if (pattern[i] === "\\") i += 1;
        i += 1;
      }
      continue;
    }
    if (ch === "(") {
      stack.push({ hasQuantifier: false, hasAlternation: false });
      // `(?:`, `(?=`, `(?!`, `(?<=`, `(?<!`, `(?<name>`: the `?` is syntax, not a quantifier.
      const prefix = /^\?(?::|=|!|<=|<!|<[A-Za-z_$][\w$]*>)/.exec(pattern.slice(i + 1));
      if (prefix) i += prefix[0].length;
      continue;
    }
    if (ch === "|") {
      if (stack.length) stack[stack.length - 1]!.hasAlternation = true;
      continue;
    }
    if (ch === ")") {
      const group = stack.pop();
      if (!group) throw new WatchPredicateError("Watch regex has an unmatched parenthesis.");
      const quantifier = quantifierAt(pattern, i + 1);
      if (quantifier?.unbounded && (group.hasQuantifier || group.hasAlternation)) {
        throw new WatchPredicateError("Watch regex repeats a group that already repeats or alternates; simplify it.");
      }
      if (stack.length) {
        const parent = stack[stack.length - 1]!;
        parent.hasQuantifier ||= group.hasQuantifier || Boolean(quantifier);
        parent.hasAlternation ||= group.hasAlternation;
      }
      if (quantifier) {
        i += quantifier.length;
        if (pattern[i + 1] === "?") i += 1; // lazy modifier
      }
      continue;
    }
    const quantifier = quantifierAt(pattern, i);
    if (quantifier) {
      markQuantified();
      i += quantifier.length - 1;
      if (pattern[i + 1] === "?") i += 1;
    }
  }
  if (stack.length) throw new WatchPredicateError("Watch regex has an unmatched parenthesis.");
}

/** Compiles an agent's watch regex, or throws {@link WatchPredicateError}. */
export function compileWatchRegex(source: string): RegExp {
  const trimmed = source.trim();
  if (!trimmed) throw new WatchPredicateError("Watch regex is empty.");
  if (trimmed.length > MAX_WATCH_REGEX_LENGTH) {
    throw new WatchPredicateError(`Watch regex is longer than ${MAX_WATCH_REGEX_LENGTH} characters.`);
  }
  let pattern = trimmed;
  let flags = "i";
  const literal = /^\/(.*)\/([a-z]*)$/s.exec(trimmed);
  if (literal) {
    pattern = literal[1]!;
    flags = literal[2]!;
    if (!/^[imsu]*$/.test(flags) || new Set(flags).size !== flags.length) {
      throw new WatchPredicateError("Watch regex flags may only be i, m, s and u.");
    }
  }
  assertSafePattern(pattern);
  try {
    return new RegExp(pattern, flags);
  } catch {
    throw new WatchPredicateError("Watch regex is not a valid regular expression.");
  }
}

/** Screen text cut to the length a check reads. */
export function boundWatchText(text: string): string {
  return text.length > MAX_WATCH_TEXT_LENGTH ? text.slice(0, MAX_WATCH_TEXT_LENGTH) : text;
}

/** A watch pattern that ran past both its budgets: the watch ends. */
export class WatchPatternTooSlowError extends Error {
  constructor() {
    super("Watch regex took too long to match.");
    this.name = "WatchPatternTooSlowError";
  }
}

// V8 checks for interrupts while a regex backtracks, so a vm timeout stops a
// runaway match; one shared context, and one script for the whole list.
let matchContext: vm.Context | null = null;
const matchScript = new vm.Script(
  "(() => { for (let i = 0; i < texts.length; i += 1) if (re.test(texts[i])) return true; return false; })()",
);

/**
 * Whether `pattern` matches any of `texts` (each cut by `boundWatchText`),
 * within {@link WATCH_MATCH_BUDGET_MS}, or on a second try within
 * {@link WATCH_MATCH_RETRY_BUDGET_MS}. Throws {@link WatchPatternTooSlowError}
 * past both.
 */
export function matchesAnyWatchText(pattern: RegExp, texts: readonly string[]): boolean {
  if (!texts.length) return false;
  const context = (matchContext ??= vm.createContext(Object.create(null) as object));
  context.re = pattern;
  context.texts = texts.map(boundWatchText);
  try {
    for (const timeout of [WATCH_MATCH_BUDGET_MS, WATCH_MATCH_RETRY_BUDGET_MS]) {
      try {
        return matchScript.runInContext(context, { timeout }) === true;
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code !== "ERR_SCRIPT_EXECUTION_TIMEOUT") throw error;
      }
    }
    throw new WatchPatternTooSlowError();
  } finally {
    context.re = null;
    context.texts = null;
  }
}
