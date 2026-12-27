/**
 * Strict flag reader for commands such as `apple share` and `terminal watch`.
 * Every token is a known flag, its value, or an allowed positional.
 * Anything else is a usage error (exit 2). A typo such as `--dryrun`,
 * a missing value or a stray word must never fall through to a real upload.
 */

import { BRAND } from "../../desktop/src/shared/brand";

export type StrictFlagSpec = {
  /** `--flag <value>` → key. */
  values: Readonly<Record<string, string>>;
  /** Bare `--flag` → key. */
  booleans: Readonly<Record<string, string>>;
  /** Flags refused with a reason of their own (a Mac-only flag on the cloud). */
  refused?: Readonly<Record<string, string>>;
  /** Value keys that may repeat with different values (`--arg a=1 --arg b=2`); the caller reads every one. */
  repeatable?: ReadonlySet<string>;
  /** Some text values can look like flags, e.g. a terminal filter of "-c". */
  allowLeadingDash?: (key: string, value: string) => boolean;
};

export type StrictFlagOptions = {
  createUsageError: (message: string) => Error;
  /** How many positionals the command takes. Default `"one"`. */
  positional?: "one" | "none";
  /** Name of the one allowed positional in the extra-argument error. */
  positionalName?: string;
  /** What to say for a positional when `positional` is `"none"`. */
  positionalHint?: string;
  /** Checks or rewrites a value (a wire path, a team id); returning null drops it. */
  onValue?: (key: string, value: string, flag: string) => string | null;
  /** Checks a positional before it is taken (a misplaced subcommand word). */
  onPositional?: (token: string) => void;
  /** The `daex help <topic>` a refusal points at. Default: the command's words before its first flag. */
  helpTopic?: string;
};

/** `apple release --machine cloud` → `apple release`. */
function helpTopicOf(command: string): string {
  return command.split(/\s+--/)[0]!.trim();
}

/** Edit distance between two short strings: insert, delete, replace, and two neighbours swapped (`--prot` → `--port`) as one edit. */
function editDistance(left: string, right: string): number {
  const rows = Array.from({ length: left.length + 1 }, (_, i) => Array.from({ length: right.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= left.length; i += 1) {
    for (let j = 1; j <= right.length; j += 1) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      let best = Math.min(rows[i - 1]![j]! + 1, rows[i]![j - 1]! + 1, rows[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && left[i - 1] === right[j - 2] && left[i - 2] === right[j - 1]) best = Math.min(best, rows[i - 2]![j - 2]! + 1);
      rows[i]![j] = best;
    }
  }
  return rows[left.length]![right.length]!;
}

/** The one known flag within two edits of a typo (`--instal` → `--install`), or null when none or several tie. */
export function nearestFlag(typed: string, known: readonly string[]): string | null {
  let best: string | null = null;
  let bestDistance = 3;
  let tie = false;
  for (const flag of new Set(known)) {
    const distance = editDistance(typed, flag);
    if (distance < bestDistance) {
      best = flag;
      bestDistance = distance;
      tie = false;
    } else if (distance === bestDistance) {
      tie = true;
    }
  }
  return best && !tie ? best : null;
}

export type StrictFlagResult = {
  values: Record<string, string>;
  flags: Record<string, true>;
  positional: string | null;
};

/** A table entry by own property only: `--constructor` or `__proto__` is never a flag. */
const own = (table: Readonly<Record<string, string>> | undefined, name: string): string | undefined =>
  table && Object.hasOwn(table, name) ? table[name] : undefined;

export function parseStrictFlags(
  command: string,
  args: readonly string[],
  spec: StrictFlagSpec,
  options: StrictFlagOptions,
): StrictFlagResult {
  const { createUsageError } = options;
  const values: Record<string, string> = {};
  const flags: Record<string, true> = {};
  let positional: string | null = null;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === "--") {
      // The words themselves are not echoed: they may be a key.
      if (index + 1 < args.length) throw createUsageError(`${command}: takes no arguments after --.`);
      break;
    }
    if (token.startsWith("-") && token !== "-") {
      const eq = token.indexOf("=");
      const name = eq >= 0 ? token.slice(0, eq) : token;
      const inline = eq >= 0 ? token.slice(eq + 1) : null;
      const refusal = own(spec.refused, name);
      if (refusal) throw createUsageError(refusal);
      const booleanKey = own(spec.booleans, name);
      if (booleanKey) {
        if (inline !== null) throw createUsageError(`${command}: ${name} does not take a value (got "${name}=…").`);
        flags[booleanKey] = true;
        continue;
      }
      const valueKey = own(spec.values, name);
      if (!valueKey) {
        const near = nearestFlag(name, [...Object.keys(spec.values), ...Object.keys(spec.booleans)]);
        throw createUsageError(
          `${command}: unknown flag "${name}".${near ? ` Did you mean ${near}?` : ""} `
          + `Run \`${BRAND.CLI} help ${options.helpTopic ?? helpTopicOf(command)}\` for its flags.`,
        );
      }
      let raw = inline;
      if (raw === null) {
        const next = args[index + 1];
        if (next === undefined || (next.startsWith("-") && !spec.allowLeadingDash?.(valueKey, next))) {
          throw createUsageError(`${command}: ${name} requires a value.`);
        }
        raw = next;
        index += 1;
      }
      if (!raw.trim()) throw createUsageError(`${command}: ${name} requires a non-empty value.`);
      const value = options.onValue ? options.onValue(valueKey, raw.trim(), name) : raw.trim();
      if (value === null) continue;
      if (values[valueKey] !== undefined && values[valueKey] !== value && !spec.repeatable?.has(valueKey)) {
        throw createUsageError(`${command}: ${name} conflicts with an earlier value for the same setting.`);
      }
      values[valueKey] = value;
      continue;
    }
    if (!token.trim()) {
      // `share revoke "$DROP_ID"` with an empty variable must not fall back to "the latest".
      throw createUsageError(`${command}: an empty argument was passed (an unset variable?).`);
    }
    options.onPositional?.(token);
    if (options.positional === "none") {
      throw createUsageError(`${command}: unexpected argument.${options.positionalHint ? ` ${options.positionalHint}` : ""}`);
    }
    if (positional !== null) throw createUsageError(`${command}: only one ${options.positionalName ?? "path, .ipa or link"} is accepted; got a second argument.`);
    positional = token;
  }
  return { values, flags, positional };
}
