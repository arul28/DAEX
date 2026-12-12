/**
 * The one strict flag reader for commands that publish (`apple share`,
 * `apple release`, `apple release --machine cloud`). Every token is a known
 * flag, its value, or an allowed positional; anything else is a usage error
 * (exit 2). A typo such as `--dryrun`, a missing value or a stray word must
 * never fall through to a real upload.
 */

import { BRAND } from "../../desktop/src/shared/brand";

export type StrictFlagSpec = {
  /** `--flag <value>` → key. */
  values: Readonly<Record<string, string>>;
  /** Bare `--flag` → key. */
  booleans: Readonly<Record<string, string>>;
  /** Flags refused with a reason of their own (a Mac-only flag on the cloud). */
  refused?: Readonly<Record<string, string>>;
};

export type StrictFlagOptions = {
  createUsageError: (message: string) => Error;
  /** How many positionals the command takes. Default `"one"`. */
  positional?: "one" | "none";
  /** What to say for a positional when `positional` is `"none"`. */
  positionalHint?: string;
  /** Checks or rewrites a value (a wire path, a team id); returning null drops it. */
  onValue?: (key: string, value: string, flag: string) => string | null;
  /** Checks a positional before it is taken (a misplaced subcommand word). */
  onPositional?: (token: string) => void;
};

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
        throw createUsageError(`${command}: unknown flag "${name}". Run \`${BRAND.CLI} apple --help\` for the supported flags.`);
      }
      let raw = inline;
      if (raw === null) {
        const next = args[index + 1];
        if (next === undefined || next.startsWith("-")) throw createUsageError(`${command}: ${name} requires a value.`);
        raw = next;
        index += 1;
      }
      if (!raw.trim()) throw createUsageError(`${command}: ${name} requires a non-empty value.`);
      const value = options.onValue ? options.onValue(valueKey, raw.trim(), name) : raw.trim();
      if (value === null) continue;
      if (values[valueKey] !== undefined && values[valueKey] !== value) {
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
    if (positional !== null) throw createUsageError(`${command}: only one path, .ipa or link is accepted; got a second argument.`);
    positional = token;
  }
  return { values, flags, positional };
}
