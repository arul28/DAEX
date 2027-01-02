import { proofCallerRootArgs } from "./cliRequest";
import { parseCoordinatePair, parseDragPath } from "./cliDragPath";
import type { DeviceKind } from "../../../desktop/src/shared/types/deviceSources";
import { APP_CONTROL_SCROLL_MAX_PX } from "../../../desktop/src/shared/types/appControl";

import {
  asString, browserTargetLine, deviceNoticeLines, isRecord, formatAppControlAction, formatAppControlObservation,
  formatAppleAction, formatBrowserAction, formatBrowserObservation, formatBrowserStatus, formatBrowserText,
  formatIosSimSnapshot, renderKeyValues,
} from "../cliObservationFormat";
import { formatAndroidAction, formatAndroidElement, formatAndroidFrame, formatAndroidSnapshot } from "../cliAndroidFormat";
import { formatMacDesktopAction, formatMacDesktopObservation } from "../cliMacDesktopFormat";

const FAST_CUA_VERBS: Readonly<Record<string, ReadonlySet<string>>> = {
  browser: new Set(["observe", "click", "fill", "type", "press", "key", "scroll", "wait", "drag", "text", "tabs", "close", "open", "batch", "do"]),
  "app-control": new Set(["observe", "click", "fill", "type", "press", "key", "scroll", "drag", "wait", "batch", "do"]),
  screen: new Set(["observe", "click", "type", "press", "key", "drag", "watch", "settle", "batch", "do"]),
  apple: new Set(["snapshot", "tap", "tap-element", "fill-element", "swipe", "scroll", "scroll-to", "frame", "settle", "batch", "do"]),
  android: new Set(["snapshot", "tap", "tap-element", "fill-element", "swipe", "scroll", "scroll-to", "frame", "settle", "batch", "do"]),
  "screen-control": new Set(["look", "click", "type", "press", "scroll", "drag", "do", "status"]),
  copilot: new Set(["look", "click", "type", "press", "scroll", "drag", "do", "status"]),
};

const DRAG_BATCH_ACTIONS = new Set(["drag", "touchPath", "swipe"]);
const HANDLE_RE = /^(?:obs-[A-Za-z0-9_-]+:e:\d+|cua-[a-f0-9]+-\d+-\d+)$/;
const FINITE_NUM_RE = /^-?\d+(?:\.\d+)?$/;
const INT_RE = /^\d{1,7}$/;
const POS_NUM_RE = /^\d{1,6}(?:\.\d+)?$/;
const SCROLL_DIRS = new Set(["up", "down", "left", "right"]);

/** Verbs where `--text <val>` is a value-carrying flag rather than the `--text` output switch. */
function takesValueTextFlag(surface: string, verb: string, tokens: readonly string[], index: number): boolean {
  if (surface === "screen") return verb === "click" || verb === "watch" || verb === "wait";
  if (surface === "apple" && verb === "tap") return !appleTapTextIsOutput(tokens, index);
  if (surface === "apple" || surface === "android") return verb === "tap-element" || verb === "fill-element" || verb === "scroll-to";
  if (surface === "app-control") return verb === "type";
  return false;
}

/** Value-carrying flags across fast-path CUA verbs (used when stripping flexible `--text`/`--json`). */
const VALUE_CARRIER_FLAGS = new Set([
  "--tab", "--tab-id", "--session", "--session-id", "--handle", "--ref", "--selector", "--css",
  "--text-match", "--contains", "--label", "--test-id", "--identifier", "--id", "--accessibility-id",
  "--role", "--index", "--nth", "--value", "--input-text",
  "--key", "--x", "--y", "--dx", "--delta-x", "--dy", "--delta-y",
  "--direction", "--amount", "--distance", "--anchor-x", "--anchor-y", "--timeout-ms", "--timeout",
  "--network-idle-ms", "--url", "--load-state", "--state", "--button", "--click-count", "--count",
  "--path", "--points", "--from", "--to", "--from-x", "--from-y", "--to-x", "--to-y",
  "--start-x", "--start-y", "--end-x", "--end-y", "--steps", "--duration-ms", "--duration", "--hold-ms",
  "--coordinate-space", "--coords", "--offset", "--max-chars", "--chars", "--limit",
  "--window", "--window-id", "--target", "--pattern", "--text-regex", "--app", "--bundle-id",
  "--window-title", "--region", "--require-settled-ms", "--quiet-ms", "--debounce-ms", "--cooldown-ms",
  "--max-fires", "--ttl-ms", "--max-steps", "--max-scrolls", "--on", "--display", "--intent", "--lines",
  "--right-lines", "--dialog-prompt",
]);

/**
 * Every flag of `apple tap` and `tap-element` that takes a value, on a Mac's
 * simulator and on the cloud iPhone: one row per thing it sets, every spelling.
 */
const APPLE_TAP_VALUE_FLAGS: readonly (readonly string[])[] = [
  ["--x"], ["--y"], ["--count"], ["--hold-ms", "--hold", "--long-press-ms"],
  ["--label"], ["--identifier", "--id", "--accessibility-id"], ["--text", "--text-match", "--contains"],
  ["--ref", "--element-ref"], ["--role"], ["--index", "--nth"],
  ["--device", "--udid", "--simulator"], ["--slot"], ["--machine"], ["--machine-project"], ["--socket"],
  ["--lane", "--lane-id"], ["--session", "--session-id", "--chat-session", "--chat-session-id"], ["--chat"],
  ["--project"], ["--project-root", "--root"], ["--workspace-root"], ["--timeout-ms", "--timeout"],
];
/** The generic arguments any `daex apple` call on a Mac takes; the only ones that repeat. */
export const APPLE_TAP_GENERIC_FLAGS: readonly string[] = ["--arg", "--set", "--arg-json", "--set-json", "--input", "--input-json", "--json-input"];
const APPLE_TAP_SWITCHES: ReadonlySet<string> = new Set(["--no-record", "--no-wake", "--json", "--compact", "--pretty"]);
const APPLE_TAP_VALUE_FLAG_NAMES: ReadonlySet<string> = new Set([...APPLE_TAP_VALUE_FLAGS.flat(), ...APPLE_TAP_GENERIC_FLAGS]);

/**
 * Whether the bare `--text` at `index` of an `apple tap` is the output switch
 * rather than an element's text. It is with no word after it, and before a
 * number when the tap then has exactly the two numbers of a point
 * (`tap --text 120 420`, `tap 120 --text 420`); one number alone is text
 * (`tap --text 5`). `tokens` are the words after `tap`. The full CLI, the fast
 * path and the cloud iPhone all ask here, so one command means one thing.
 */
export function appleTapTextIsOutput(tokens: readonly string[], index: number): boolean {
  const isNumber = (token: string): boolean => /^\d+(?:\.\d+)?$/.test(token);
  const next = tokens[index + 1];
  if (!next?.trim() || next.startsWith("-")) return true;
  if (!isNumber(next)) return false;
  let numbers = 0;
  for (let at = 0; at < tokens.length && tokens[at] !== "--"; at += 1) {
    const token = tokens[at]!;
    // Another `--text 6` keeps its own word: two texts are no point.
    const takesNext = token === "--text"
      ? at !== index && Boolean(tokens[at + 1]?.trim()) && !tokens[at + 1]!.startsWith("-")
      : APPLE_TAP_VALUE_FLAG_NAMES.has(token);
    if (takesNext) at += 1;
    else if (isNumber(token)) numbers += 1;
  }
  return numbers === 2;
}

/**
 * The words of an `apple tap` or `tap-element`, as the full CLI and the cloud
 * iPhone both read them: each value flag joined to its value (`--x=5`), and a
 * `--text` that is the output switch taken out. A flag the tap does not know,
 * one with no value and one given twice are refused, so nothing typed is
 * dropped in silence and a number after a flag is never a coordinate.
 */
export function readAppleTapTokens(verb: string, tokens: readonly string[], createUsageError: (message: string) => Error): string[] {
  const refused = (why: string): Error => createUsageError(`daex apple ${verb}: ${why}`);
  const kept: string[] = [];
  const given = new Map<readonly string[], string>();
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === "--") {
      if (index + 1 < tokens.length) throw refused("nothing goes after --.");
      break;
    }
    const eq = token.indexOf("=");
    const name = eq > 0 ? token.slice(0, eq) : token;
    if (!token.startsWith("--") || APPLE_TAP_SWITCHES.has(name)) {
      kept.push(token);
      continue;
    }
    if (!APPLE_TAP_VALUE_FLAG_NAMES.has(name)) throw refused(`unknown option ${name}. Run \`daex help apple ${verb}\` for its flags.`);
    const value = eq > 0 ? token.slice(eq + 1) : tokens[index + 1];
    if (token === "--text" && (verb === "tap" ? appleTapTextIsOutput(tokens, index) : !value?.trim() || value.startsWith("-"))) continue;
    // A value that starts with `--` is the next flag, unless it was joined with `=`.
    if (!value?.trim() || (eq <= 0 && value.startsWith("--"))) throw refused(`${name} needs a value.`);
    const row = APPLE_TAP_VALUE_FLAGS.find((names) => names.includes(name));
    const before = row && given.get(row);
    if (before) throw refused(before === name ? `pass ${name} once.` : `pass ${before} or ${name}, not both.`);
    if (row) given.set(row, name);
    kept.push(`${name}=${value}`);
    if (eq <= 0) index += 1;
  }
  return kept;
}

/** What `readAppleTapTokens` checked for a tap. A generic argument that sets one again would undo the check. */
const APPLE_TAP_CHECKED_FIELDS: ReadonlySet<string> = new Set(["x", "y", "query", "deviceUdid", "count", "holdMs"]);

/**
 * Refuses a generic argument (`--arg x=5`, `--input-json '{"query":…}'`) that
 * sets where, on which device or how a tap lands: it is applied last, so it
 * would move the tap off the one target the command was checked for. `tokens`
 * come from `readAppleTapTokens`. Malformed values are left to the reader that
 * parses them.
 */
export function refuseAppleTapOverrides(verb: string, tokens: readonly string[], createUsageError: (message: string) => Error): void {
  for (const token of tokens) {
    const eq = token.indexOf("=");
    const name = token.slice(0, eq);
    if (eq <= 0 || !APPLE_TAP_GENERIC_FLAGS.includes(name)) continue;
    const value = token.slice(eq + 1);
    let keys: string[] = [];
    if (/^--(?:input|input-json|json-input)$/.test(name)) {
      try {
        const parsed: unknown = JSON.parse(value);
        if (isRecord(parsed)) keys = Object.keys(parsed);
      } catch { /* The reader says what is wrong with it. */ }
    } else {
      keys = [value.split("=", 1)[0]!];
    }
    for (const key of keys) {
      const field = key.split(".").map((part) => part.trim()).find(Boolean) ?? "";
      if (!APPLE_TAP_CHECKED_FIELDS.has(field)) continue;
      throw createUsageError(
        `daex apple ${verb}: ${name} can't set ${key.trim()}. Use the tap's own flags: <x> <y>, --label, --identifier, --text, --role, --index, --ref, --device, --count, --hold-ms.`,
      );
    }
  }
}

function isValueCarrierFlag(surface: string, verb: string, token: string): boolean {
  if ((surface === "browser" || surface === "app-control") && verb === "scroll" && (token === "--down" || token === "--up" || token === "--left" || token === "--right")) {
    return true;
  }
  return VALUE_CARRIER_FLAGS.has(token);
}

/** Quick pre-filter for `cliFastPath.ts` (allows flexible `--text`/`--json` before surface or verb). */
export function isFastPathCuaArgv(argv: readonly string[]): boolean {
  let i = 0;
  while (i < argv.length && (argv[i] === "--text" || argv[i] === "--json")) i += 1;
  if (argv[i] === "--socket" && typeof argv[i + 1] === "string") i += 2;
  else if (argv[i]?.startsWith("--socket=")) i += 1;
  while (i < argv.length && (argv[i] === "--text" || argv[i] === "--json")) i += 1;
  const surface = argv[i] ?? "";
  const verbs = Object.hasOwn(FAST_CUA_VERBS, surface) ? FAST_CUA_VERBS[surface] : undefined;
  if (!verbs) return false;
  let j = i + 1;
  while (j < argv.length && (argv[j] === "--text" || argv[j] === "--json")) j += 1;
  return verbs.has(argv[j] ?? "");
}

export function parseCuaGoal(args: string[], literal: readonly string[] = []) {
  let maxSteps = 8;
  const limit = args.indexOf("--max-steps");
  if (limit >= 0) {
    const raw = args.splice(limit, 2)[1];
    if (!raw || !/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 32) return null;
    maxSteps = Number(raw);
  }
  const skip = args.indexOf("--no-replay");
  if (skip >= 0) args.splice(skip, 1);
  if (args.length + literal.length !== 1) return null;
  const goal = (literal[0] ?? args.shift())?.trim();
  if (!goal || (!literal.length && goal.startsWith("-")) || goal.length > 2000) return null;
  return { goal, maxSteps, noReplay: skip >= 0 };
}

export type LocalCuaPlan = {
  kind: DeviceKind | null;
  text: boolean;
  call: { callerRoot?: string; domain: string; action: string; args: Record<string, unknown> };
  windowCapture?: boolean;
  androidAsked?: Record<string, unknown>;
  failOnOkFalse?: boolean;
  appleActionVerb?: string;
};

function parseFiniteNum(raw: string | undefined): number | null {
  if (!raw || !FINITE_NUM_RE.test(raw)) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function parseNonNegInt(raw: string | undefined): number | null {
  if (!raw || !INT_RE.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

function parseNonNegNum(raw: string | undefined): number | null {
  if (!raw || !POS_NUM_RE.test(raw)) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function parseFlagValue(tokens: string[], names: readonly string[], allowLeadingDash = false): string | null | undefined {
  const index = tokens.findIndex((token) => names.includes(token));
  if (index < 0) return undefined;
  const raw = tokens[index + 1];
  if (raw === undefined || (!allowLeadingDash && raw.startsWith("-"))) return null;
  tokens.splice(index, 2);
  return raw;
}

function parseNumFlag(tokens: string[], names: readonly string[]): number | null | undefined {
  const raw = parseFlagValue(tokens, names, true);
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  return parseFiniteNum(raw);
}

function parseIntFlag(tokens: string[], names: readonly string[]): number | null | undefined {
  const raw = parseFlagValue(tokens, names);
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  return parseNonNegInt(raw);
}

function takeBoolFlag(tokens: string[], names: readonly string[]): boolean {
  let found = false;
  for (let i = tokens.length - 1; i >= 0; i -= 1) {
    if (names.includes(tokens[i]!)) {
      tokens.splice(i, 1);
      found = true;
    }
  }
  return found;
}

function parseDiffFlag(tokens: string[]): { ok: true; diff?: boolean } | { ok: false } {
  const wantDiff = takeBoolFlag(tokens, ["--diff"]);
  const wantFull = takeBoolFlag(tokens, ["--full"]);
  if (wantDiff && wantFull) return { ok: false };
  return { ok: true, ...(wantDiff ? { diff: true } : wantFull ? { diff: false } : {}) };
}

function parseBatchSteps(tokens: string[]): unknown[] | null {
  const raw = parseFlagValue(tokens, ["--steps"], true);
  if (raw === undefined || raw === null || raw === "-") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    const allDrags = Array.isArray(parsed) && parsed.every(
      (step) => isRecord(step) && typeof step.action === "string" && DRAG_BATCH_ACTIONS.has(step.action),
    );
    if (!Array.isArray(parsed) || !parsed.length || parsed.length > 64 || (parsed.length > 32 && !allDrags)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function stripFlexibleOutputFlags(argv: readonly string[]): {
  surface: string;
  verb: string;
  rest: string[];
  text: boolean;
} | null {
  if (!argv.length) return null;
  // Never handle `--`, `help`, or untrimmed/blank tokens in the fast path.
  if (argv.some((arg) => !arg.trim() || arg !== arg.trim() || arg === "--" || arg === "help" || arg === "--help" || arg === "-h")) {
    return null;
  }
  let seenText = false;
  let seenJson = false;
  let i = 0;
  while (i < argv.length && (argv[i] === "--text" || argv[i] === "--json")) {
    if (argv[i] === "--text") seenText = true;
    else seenJson = true;
    i += 1;
  }
  const surface = argv[i];
  if (!surface || !Object.hasOwn(FAST_CUA_VERBS, surface)) return null;
  i += 1;
  while (i < argv.length && (argv[i] === "--text" || argv[i] === "--json")) {
    if (argv[i] === "--text") seenText = true;
    else seenJson = true;
    i += 1;
  }
  const verb = argv[i];
  if (!verb || !FAST_CUA_VERBS[surface]!.has(verb)) return null;
  const rest: string[] = [];
  const own = argv.slice(i + 1);
  for (let k = i + 1; k < argv.length; k += 1) {
    const token = argv[k]!;
    if (token === "--json") {
      seenJson = true;
      continue;
    }
    if (token === "--text") {
      const next = argv[k + 1];
      if (next !== undefined && !next.startsWith("-") && takesValueTextFlag(surface, verb, own, k - (i + 1))) {
        rest.push(token, next);
        k += 1;
        continue;
      }
      seenText = true;
      continue;
    }
    rest.push(token);
    if (isValueCarrierFlag(surface, verb, token) && k + 1 < argv.length) {
      const value = argv[k + 1]!;
      // If a value-flag is immediately followed by `--text` or `--json`, fall back to full CLI.
      if (value === "--text" || value === "--json") return null;
      rest.push(value);
      k += 1;
    }
  }
  if (seenText && seenJson) return null;
  return { surface, verb, rest, text: seenText };
}

function parseWebTarget(tokens: string[]): { ok: true; target: Record<string, unknown> } | { ok: false } {
  const handle = parseFlagValue(tokens, ["--handle", "--ref"]);
  const selector = parseFlagValue(tokens, ["--selector", "--css"]);
  const text = parseFlagValue(tokens, ["--text-match", "--label"]);
  const testId = parseFlagValue(tokens, ["--test-id"]);
  if (handle === null || selector === null || text === null || testId === null) return { ok: false };
  const target: Record<string, unknown> = {
    ...(handle ? { handle } : {}),
    ...(selector ? { selector } : {}),
    ...(text ? { text } : {}),
    ...(testId ? { testId } : {}),
  };
  return { ok: true, target };
}

/** The element-query flags of `daex android`; `daex apple` takes a few more spellings. */
const ANDROID_QUERY_FLAGS = {
  ref: ["--ref"], identifier: ["--identifier"], label: ["--label"], text: ["--text", "--text-match"], role: ["--role"], index: ["--index"],
};
const APPLE_QUERY_FLAGS: typeof ANDROID_QUERY_FLAGS = {
  ...ANDROID_QUERY_FLAGS,
  identifier: ["--identifier", "--accessibility-id", "--id"],
  text: ["--text", "--text-match", "--contains"],
  index: ["--index", "--nth"],
};

function parseMobileQuery(tokens: string[], apple: boolean): { ok: true; query: Record<string, unknown> } | { ok: false } {
  const flags = apple ? APPLE_QUERY_FLAGS : ANDROID_QUERY_FLAGS;
  const ref = parseFlagValue(tokens, flags.ref);
  const label = parseFlagValue(tokens, flags.label);
  const identifier = parseFlagValue(tokens, flags.identifier);
  const text = parseFlagValue(tokens, flags.text);
  const role = parseFlagValue(tokens, flags.role);
  const index = parseIntFlag(tokens, flags.index);
  if (ref === null || label === null || identifier === null || text === null || role === null || index === null) {
    return { ok: false };
  }
  const query: Record<string, unknown> = {
    ...(ref ? { ref } : {}),
    ...(label ? { label } : {}),
    ...(identifier ? { identifier } : {}),
    ...(text ? { text } : {}),
    ...(role ? { role } : {}),
    ...(index != null ? { index } : {}),
  };
  if (Object.keys(query).filter((k) => k !== "index").length === 0) return { ok: false };
  return { ok: true, query };
}

// Only unambiguous, single-call, lane-local invocations. All other
// forms (including explicit device targets) use the complete CLI grammar.
export function localCuaCall(argv: readonly string[], laneId: string, chatSessionId: string): LocalCuaPlan | null {
  const parsed = stripFlexibleOutputFlags(argv);
  if (!parsed) return null;
  const { surface, verb, rest, text } = parsed;
  const claim = { laneId, chatSessionId };
  const action = (
    kind: DeviceKind | null,
    domain: string,
    name: string,
    args: Record<string, unknown>,
    extra: Partial<Omit<LocalCuaPlan, "kind" | "text" | "call">> = {},
  ): LocalCuaPlan => ({
    kind, text, call: { ...(kind ? proofCallerRootArgs() : {}), domain, action: name, args }, ...extra,
  });

  // ── `do` across all surfaces ──────────────────────────────────────────
  if (verb === "do") {
    if (surface === "screen-control" || surface === "copilot") {
      const displayId = parseIntFlag(rest, ["--display"]);
      if (displayId === null) return null;
      const goal = parseCuaGoal(rest);
      if (!goal || goal.noReplay) return null;
      return action(null, "copilot", "do", {
        goal: goal.goal, maxSteps: goal.maxSteps, ...(displayId != null ? { displayId } : {}),
      }, { failOnOkFalse: true });
    }
    const tabId = surface === "browser" ? parseFlagValue(rest, ["--tab", "--tab-id"]) : undefined;
    if (tabId === null) return null;
    const goal = parseCuaGoal(rest);
    if (!goal) return null;
    const args = { ...claim, ...goal };
    switch (surface) {
      case "browser": return action(null, "built_in_browser", "do", { ...args, ...(tabId ? { tabId } : {}) }, { failOnOkFalse: true });
      case "app-control": return action("app", "app_control", "do", args, { failOnOkFalse: true });
      case "screen": return action("screen", "mac_desktop", "do", args, { failOnOkFalse: true });
      case "apple": return action("ios", "ios_simulator", "do", { ...args, deviceUdid: null }, { failOnOkFalse: true });
      case "android": return action("android", "android_emulator", "do", args, { failOnOkFalse: true });
      default: return null;
    }
  }

  // ── `screen-control` / `copilot` ──────────────────────────────────────
  if (surface === "screen-control" || surface === "copilot") {
    if (verb === "status" && !rest.length) return action(null, "copilot", "getStatus", {});
    if (verb === "look") {
      const displayId = parseIntFlag(rest, ["--display"]);
      if (displayId === null || rest.length) return null;
      return action(null, "copilot", "look", displayId != null ? { displayId } : {});
    }
    const intent = parseFlagValue(rest, ["--intent"]);
    if (intent === null) return null;
    const modifiers = (["cmd", "shift", "option", "control"] as const).filter((m) => takeBoolFlag(rest, [`--${m}`]));
    const common = { ...(modifiers.length ? { modifiers } : {}), ...(intent ? { intent } : {}) };
    const readCopilotTarget = (): Record<string, unknown> | null => {
      const onText = parseFlagValue(rest, ["--on"]);
      if (onText === null) return null;
      if (onText) return { onText };
      if (rest.length === 2) {
        const x = parseFiniteNum(rest[0]);
        const y = parseFiniteNum(rest[1]);
        if (x != null && y != null) {
          rest.splice(0, 2);
          return { x, y };
        }
      }
      return null;
    };
    if (verb === "click") {
      const button = takeBoolFlag(rest, ["--right"]) ? "right" : "left";
      const count = takeBoolFlag(rest, ["--double"]) ? 2 : 1;
      const target = readCopilotTarget();
      if (!target || rest.length) return null;
      return action(null, "copilot", "input", { op: "click", button, count, ...target, ...common });
    }
    if (verb === "type") {
      const value = parseFlagValue(rest, ["--value"], true);
      if (value === null) return null;
      const typed = value ?? (rest.length === 1 && !rest[0]!.startsWith("-") ? rest.shift() : null);
      if (!typed || rest.length) return null;
      return action(null, "copilot", "input", { op: "type", text: typed, ...common });
    }
    if (verb === "press") {
      const key = rest.length === 1 && !rest[0]!.startsWith("-") ? rest.shift() : null;
      if (!key || rest.length) return null;
      return action(null, "copilot", "input", { op: "press", key, ...common });
    }
    if (verb === "scroll") {
      const dy = parseNumFlag(rest, ["--lines"]);
      const dx = parseNumFlag(rest, ["--right-lines"]);
      if (dy === null || dx === null) return null;
      const target = readCopilotTarget();
      if (!target || rest.length) return null;
      return action(null, "copilot", "input", { op: "scroll", dx: dx ?? 0, dy: dy ?? 5, ...target, ...common });
    }
    if (verb === "drag") {
      const rawPoints = parseFlagValue(rest, ["--points", "--path"], true);
      if (rawPoints === null) return null;
      let points: Array<{ x: number; y: number }> | null = null;
      if (rawPoints) {
        try {
          points = parseDragPath(rawPoints, "screen-control drag", (m) => new Error(m)).map(({ x, y }) => ({ x, y }));
        } catch {
          return null;
        }
      } else if (rest.length === 4) {
        const nums = rest.map(parseFiniteNum);
        if (nums.every((n) => n != null)) {
          rest.length = 0;
          points = [{ x: nums[0]!, y: nums[1]! }, { x: nums[2]!, y: nums[3]! }];
        }
      }
      if (!points || rest.length) return null;
      return action(null, "copilot", "input", { op: "drag", points, ...common });
    }
    return null;
  }

  // ── `apple` and `android` ─────────────────────────────────────────────
  if (surface === "apple" || surface === "android") {
    const apple = surface === "apple";
    const noRecord = takeBoolFlag(rest, ["--no-record"]);
    const mobile = (
      name: string,
      args: Record<string, unknown>,
      extra: Partial<Omit<LocalCuaPlan, "kind" | "text" | "call">> = {},
    ) => action(
      apple ? "ios" : "android",
      apple ? "ios_simulator" : "android_emulator",
      name,
      { laneId, ...(apple ? { deviceUdid: null } : {}), ...args, ...(noRecord ? { noRecord: true } : {}) },
      extra,
    );

    if (verb === "batch") {
      const steps = parseBatchSteps(rest);
      if (!steps || rest.length) return null;
      return mobile("batch", { steps }, { failOnOkFalse: true });
    }
    if (verb === "snapshot") {
      if (noRecord) return null;
      const diffOpt = parseDiffFlag(rest);
      if (!diffOpt.ok) return null;
      const noScreenshot = takeBoolFlag(rest, ["--no-screenshot"]);
      const withScreenshot = takeBoolFlag(rest, ["--screenshot", "--include-screenshot"]);
      const fresh = takeBoolFlag(rest, ["--fresh"]);
      if (noScreenshot && withScreenshot) return null;
      if (rest.length) return null;
      return mobile("getScreenSnapshot", {
        ...(diffOpt.diff !== undefined ? { diff: diffOpt.diff } : {}),
        ...(noScreenshot ? { includeScreenshot: false } : withScreenshot ? { includeScreenshot: true } : {}),
        ...(fresh ? { fresh: true } : {}),
      });
    }
    if (verb === "frame") {
      if (noRecord || rest.length) return null;
      return mobile("frame", {});
    }
    if (verb === "settle") {
      if (noRecord) return null;
      const quietMs = parseIntFlag(rest, ["--quiet-ms", "--require-settled-ms"]);
      const timeoutMs = parseIntFlag(rest, ["--timeout-ms", "--timeout"]);
      if (apple) {
        const ignoreOscillating = takeBoolFlag(rest, ["--ignore-oscillating"]);
        if (quietMs === null || timeoutMs === null || rest.length) return null;
        return mobile("settle", {
          ...(quietMs != null ? { quietMs } : {}),
          ...(timeoutMs != null ? { timeoutMs } : {}),
          ...(ignoreOscillating ? { ignoreOscillating: true } : {}),
        });
      }
      const pollMs = parseIntFlag(rest, ["--poll-ms"]);
      if (quietMs === null || timeoutMs === null || pollMs === null || rest.length) return null;
      return mobile("settle", {
        ...(quietMs != null ? { quietMs } : {}),
        ...(timeoutMs != null ? { timeoutMs } : {}),
        ...(pollMs != null ? { pollMs } : {}),
      }, { androidAsked: { laneId, action: "settle" }, failOnOkFalse: true });
    }
    // A tap naming an element is `tap-element`; one that also has a point is refused by the full CLI.
    const tapsElement = verb === "tap-element"
      || (apple && verb === "tap" && Object.values(APPLE_QUERY_FLAGS).flat().some((flag) => rest.includes(flag)));
    if (verb === "tap" && !tapsElement) {
      const flagX = parseNumFlag(rest, ["--x"]);
      const flagY = parseNumFlag(rest, ["--y"]);
      const count = parseIntFlag(rest, ["--count"]);
      if (flagX === null || flagY === null || count === null) return null;
      if (count != null && (count < 1 || count > 3)) return null;
      let x = flagX;
      let y = flagY;
      if (x == null && y == null && rest.length === 2) {
        const px = parseNonNegNum(rest[0]);
        const py = parseNonNegNum(rest[1]);
        if (px == null || py == null) return null;
        x = px;
        y = py;
        rest.length = 0;
      }
      if (x == null || y == null || x < 0 || y < 0 || rest.length) return null;
      return mobile("tap", { x, y, ...(count != null ? { count } : {}) }, {
        appleActionVerb: "tap",
        ...(!apple ? { androidAsked: { laneId, action: "tap", x, y } } : {}),
      });
    }
    if (tapsElement) {
      const holdMs = parseIntFlag(rest, ["--hold-ms"]);
      const count = parseIntFlag(rest, ["--count"]);
      if (holdMs === null || count === null) return null;
      if (count != null && (count < 1 || count > 3)) return null;
      if (holdMs != null && count != null && count > 1) return null;
      const q = parseMobileQuery(rest, apple);
      if (!q.ok || rest.length) return null;
      return mobile("tapElement", { query: q.query, ...(holdMs != null ? { holdMs } : {}), ...(count != null ? { count } : {}) }, {
        appleActionVerb: "tap",
        failOnOkFalse: true,
      });
    }
    if (verb === "fill-element") {
      const noFocus = takeBoolFlag(rest, ["--no-focus"]);
      const q = parseMobileQuery(rest, apple);
      if (!q.ok) return null;
      const explicitVal = parseFlagValue(rest, ["--value", "--input-text"], true);
      if (explicitVal === null) return null;
      const value = explicitVal ?? (rest.length === 1 && !rest[0]!.startsWith("-") ? rest.shift() : null);
      if (!value || rest.length) return null;
      return mobile("fillElement", {
        query: q.query,
        text: value,
        ...(noFocus ? { focusFirst: false } : {}),
      }, {
        appleActionVerb: "fill",
        failOnOkFalse: true,
      });
    }
    if (verb === "swipe") {
      const durationMs = parseIntFlag(rest, ["--duration-ms", "--duration"]);
      if (durationMs === null) return null;
      let x1: number | null | undefined;
      let y1: number | null | undefined;
      let x2: number | null | undefined;
      let y2: number | null | undefined;
      if (apple) {
        x1 = parseNumFlag(rest, ["--start-x"]);
        y1 = parseNumFlag(rest, ["--start-y"]);
        x2 = parseNumFlag(rest, ["--end-x"]);
        y2 = parseNumFlag(rest, ["--end-y"]);
        if (x1 === null || y1 === null || x2 === null || y2 === null) return null;
      }
      if (x1 == null && y1 == null && x2 == null && y2 == null && rest.length === 4) {
        const nums = rest.map(parseFiniteNum);
        if (nums.some((n) => n == null)) return null;
        [x1, y1, x2, y2] = nums as [number, number, number, number];
        rest.length = 0;
      }
      if (x1 == null || y1 == null || x2 == null || y2 == null || rest.length) return null;
      return apple
        ? mobile("swipe", { startX: x1, startY: y1, endX: x2, endY: y2, ...(durationMs != null ? { durationMs } : {}) }, { appleActionVerb: "swipe" })
        : mobile("swipe", { fromX: x1, fromY: y1, toX: x2, toY: y2, ...(durationMs != null ? { durationMs } : {}) }, {
          androidAsked: { laneId, action: "swipe", fromX: x1, fromY: y1, toX: x2, toY: y2 },
        });
    }
    if (verb === "scroll") {
      const flagDir = parseFlagValue(rest, ["--direction"]);
      if (flagDir === null) return null;
      const amount = parseNumFlag(rest, apple ? ["--amount", "--distance"] : ["--amount"]);
      const anchorX = parseNumFlag(rest, ["--anchor-x"]);
      const anchorY = parseNumFlag(rest, ["--anchor-y"]);
      if (amount === null || anchorX === null || anchorY === null) return null;
      const dirRaw = (flagDir ?? (rest.length === 1 && !rest[0]!.startsWith("-") ? rest.shift() : null))?.toLowerCase();
      if (!dirRaw || !SCROLL_DIRS.has(dirRaw) || rest.length) return null;
      return mobile("scroll", {
        direction: dirRaw,
        ...(amount != null ? { amount } : {}),
        ...(anchorX != null ? { anchorX } : {}),
        ...(anchorY != null ? { anchorY } : {}),
      }, {
        appleActionVerb: "scroll",
        ...(!apple ? { androidAsked: { laneId, action: "scroll", direction: dirRaw } } : {}),
      });
    }
    if (verb === "scroll-to") {
      const maxSteps = parseIntFlag(rest, ["--max-scrolls", "--max-steps"]);
      if (maxSteps === null) return null;
      const q = parseMobileQuery(rest, apple);
      if (!q.ok || rest.length) return null;
      return mobile("scrollToElement", {
        query: q.query,
        ...(maxSteps != null ? { maxSteps } : {}),
      }, {
        appleActionVerb: "scroll-to",
        failOnOkFalse: true,
      });
    }
    return null;
  }

  // ── Shared parser for `browser` and `app-control` ─────────────────────
  const parseBrowserDialogResponse = (
    rest: string[],
    isBrowser: boolean,
  ): { ok: true; dialogResponse?: { accept: boolean; promptText?: string } } | { ok: false } => {
    if (!isBrowser) return { ok: true };
    // Extract value-carrying `--dialog-prompt` BEFORE sweeping boolean flags so
    // a literal prompt value like `--dialog-dismiss` is never stripped first.
    const dialogPrompt = parseFlagValue(rest, ["--dialog-prompt"], true);
    if (dialogPrompt === null) return { ok: false };
    const dialogAccept = takeBoolFlag(rest, ["--dialog-accept"]);
    const dialogDismiss = takeBoolFlag(rest, ["--dialog-dismiss"]);
    const dialogResponse = dialogAccept || dialogPrompt !== undefined
      ? { accept: true, ...(dialogPrompt !== undefined ? { promptText: dialogPrompt } : {}) }
      : (dialogDismiss ? { accept: false } : undefined);
    return { ok: true, ...(dialogResponse ? { dialogResponse } : {}) };
  };

  if (surface === "browser" || surface === "app-control") {
    const isBrowser = surface === "browser";
    const tabId = isBrowser ? parseFlagValue(rest, ["--tab", "--tab-id"]) : undefined;
    const sessionId = !isBrowser ? parseFlagValue(rest, ["--session", "--session-id"]) : undefined;
    if (tabId === null || sessionId === null) return null;
    const scope = {
      ...claim,
      ...(tabId ? { tabId } : {}),
      ...(sessionId ? { sessionId } : {}),
    };
    const emit = (
      method: string,
      payload: Record<string, unknown>,
      extra: Partial<Omit<LocalCuaPlan, "kind" | "text" | "call">> = {},
    ) => action(isBrowser ? null : "app", isBrowser ? "built_in_browser" : "app_control", method, { ...scope, ...payload }, extra);

    if (verb === "batch") {
      const steps = parseBatchSteps(rest);
      if (!steps || rest.length) return null;
      return emit("batch", { steps }, { failOnOkFalse: true });
    }
    if (isBrowser && verb === "tabs") {
      if (rest.length) return null;
      return emit("getStatus", { allMachines: true });
    }
    if (isBrowser && verb === "close") {
      const closeTabId = tabId ?? (rest.length === 1 && !rest[0]!.startsWith("-") ? rest.shift() : null);
      if (!closeTabId || rest.length) return null;
      return action(null, "built_in_browser", "closeTab", { ...claim, tabId: closeTabId });
    }
    if (isBrowser && verb === "open") {
      const background = takeBoolFlag(rest, ["--background", "--bg"]);
      const newTab = takeBoolFlag(rest, ["--new-tab"]);
      const keepRendering = takeBoolFlag(rest, ["--keep-rendering"]);
      const activeTab = takeBoolFlag(rest, ["--active-tab", "--current-tab", "--same-tab"]);
      const showPanel = takeBoolFlag(rest, ["--panel", "--show-panel", "--reveal-panel"]);
      const hidePanel = takeBoolFlag(rest, ["--no-panel", "--hidden"]);
      if ((newTab && activeTab) || (newTab && tabId) || (activeTab && tabId) || (background && showPanel) || (showPanel && hidePanel)) return null;
      const explicitUrl = parseFlagValue(rest, ["--url"]);
      if (explicitUrl === null) return null;
      const url = explicitUrl ?? (rest.length === 1 && !rest[0]!.startsWith("-") ? rest.shift() : null);
      if (!url || rest.length) return null;
      const autoReuseOwnedTab = !newTab && !activeTab && !tabId;
      return emit("navigate", {
        url,
        ...(newTab ? { newTab: true } : {}),
        ...(background || (!activeTab && !showPanel) ? { activate: false } : {}),
        ...(background ? { background: true } : {}),
        ...(keepRendering ? { keepRendering: true } : {}),
        ...(autoReuseOwnedTab ? { reuseOwnedTab: true } : {}),
        openPanel: background ? false : showPanel,
      });
    }
    if (isBrowser && verb === "text") {
      const selector = parseFlagValue(rest, ["--selector", "--css"]);
      const offset = parseIntFlag(rest, ["--offset", "--from"]);
      const maxChars = parseIntFlag(rest, ["--max-chars", "--chars", "--limit"]);
      if (selector === null || offset === null || maxChars === null || rest.length) return null;
      return emit("readText", {
        ...(selector ? { selector } : {}),
        ...(offset != null ? { offset } : {}),
        ...(maxChars != null ? { maxChars } : {}),
      });
    }
    if (verb === "observe") {
      const diffOpt = parseDiffFlag(rest);
      if (!diffOpt.ok) return null;
      const hasScreenshot = takeBoolFlag(rest, ["--screenshot", "--include-screenshot"]);
      const hasMap = takeBoolFlag(rest, ["--map", "--element-map", "--ui-map"]);
      if (rest.length) return null;
      return emit("observe", {
        includeScreenshot: hasScreenshot || hasMap,
        ...(hasMap ? { includeElementMap: true } : {}),
        ...(diffOpt.diff !== undefined ? { diff: diffOpt.diff } : {}),
      });
    }
    const diffOpt = parseDiffFlag(rest);
    if (!diffOpt.ok) return null;
    const fast = takeBoolFlag(rest, ["--fast"]);
    const noObserve = takeBoolFlag(rest, ["--no-observe"]);
    const commonAction = {
      includeScreenshot: false,
      ...(diffOpt.diff !== undefined ? { diff: diffOpt.diff } : {}),
      ...(fast ? { waitAfterMs: 0 } : {}),
      ...(noObserve ? { observe: false } : {}),
    };

    if (verb === "click") {
      const target = parseWebTarget(rest);
      if (!target.ok) return null;
      const x = parseNumFlag(rest, ["--x"]);
      const y = parseNumFlag(rest, ["--y"]);
      const button = parseFlagValue(rest, ["--button"]);
      const clickCount = parseIntFlag(rest, ["--click-count", "--count"]);
      if (x === null || y === null || button === null || clickCount === null || (clickCount != null && clickCount < 1)) return null;
      let cx = x;
      let cy = y;
      if (!isBrowser && cx == null && cy == null && Object.keys(target.target).length === 0 && rest.length === 2) {
        const px = parseNonNegNum(rest[0]);
        const py = parseNonNegNum(rest[1]);
        if (px == null || py == null) return null;
        cx = px;
        cy = py;
        rest.length = 0;
      }
      if ((cx == null) !== (cy == null)) return null;
      if (cx == null && Object.keys(target.target).length === 0) return null;
      const dialog = parseBrowserDialogResponse(rest, isBrowser);
      if (!dialog.ok) return null;
      if (rest.length) return null;
      return emit(isBrowser ? "click" : "agentClick", {
        ...commonAction,
        ...target.target,
        ...(cx != null && cy != null ? { x: cx, y: cy } : {}),
        ...(isBrowser ? {} : { coordinateSpace: null }),
        button: button ?? null,
        ...(clickCount != null ? { clickCount } : {}),
        ...(dialog.dialogResponse ? { dialogResponse: dialog.dialogResponse } : {}),
      });
    }
    if (verb === "fill") {
      const target = parseWebTarget(rest);
      if (!target.ok || Object.keys(target.target).length === 0) return null;
      const explicitVal = parseFlagValue(rest, ["--value"], true);
      if (explicitVal === null) return null;
      const value = explicitVal ?? (rest.length === 1 && !rest[0]!.startsWith("-") ? rest.shift() : null);
      if (!value || rest.length) return null;
      return emit(isBrowser ? "fill" : "agentFill", {
        ...commonAction,
        ...target.target,
        value,
      });
    }
    if (verb === "type") {
      const explicitVal = parseFlagValue(rest, ["--value", "--input-text"], true);
      if (explicitVal === null) return null;
      const typed = explicitVal ?? (rest.length === 1 && !rest[0]!.startsWith("-") ? rest.shift() : null);
      if (!typed || rest.length) return null;
      return emit(isBrowser ? "typeText" : "agentType", {
        ...commonAction,
        text: typed,
      });
    }
    if (verb === "press" || verb === "key") {
      const target = parseWebTarget(rest);
      if (!target.ok) return null;
      const dialog = parseBrowserDialogResponse(rest, isBrowser);
      if (!dialog.ok) return null;
      const explicitKey = parseFlagValue(rest, ["--key"]);
      if (explicitKey === null) return null;
      const key = explicitKey ?? (rest.length === 1 && !rest[0]!.startsWith("-") ? rest.shift() : null);
      if (!key || rest.length) return null;
      return emit(isBrowser ? "dispatchKey" : "agentPress", {
        ...commonAction,
        ...target.target,
        key,
        ...(dialog.dialogResponse ? { dialogResponse: dialog.dialogResponse } : {}),
      });
    }
    if (verb === "scroll") {
      const target = parseWebTarget(rest);
      if (!target.ok) return null;
      const dy = parseNumFlag(rest, ["--dy", "--delta-y"]);
      const dx = parseNumFlag(rest, ["--dx", "--delta-x"]);
      const down = parseNumFlag(rest, ["--down"]);
      const up = parseNumFlag(rest, ["--up"]);
      const right = parseNumFlag(rest, ["--right"]);
      const left = parseNumFlag(rest, ["--left"]);
      const x = parseNumFlag(rest, ["--x"]);
      const y = parseNumFlag(rest, ["--y"]);
      if ([dy, dx, down, up, right, left, x, y].some((v) => v === null)) return null;
      if ((x == null) !== (y == null) || rest.length) return null;
      // The full CLI words each refusal: two opposite directions, a point and an element, an endless scroll.
      if ((down != null && up != null) || (right != null && left != null)) return null;
      const deltaX = dx ?? (right != null ? Math.abs(right) : left != null ? -Math.abs(left) : 0);
      const deltaY = dy ?? (down != null ? Math.abs(down) : up != null ? -Math.abs(up) : 0);
      if (deltaX === 0 && deltaY === 0) return null;
      if (!isBrowser && ((x != null && Object.keys(target.target).length > 0)
        || Math.max(Math.abs(deltaX), Math.abs(deltaY)) > APP_CONTROL_SCROLL_MAX_PX)) return null;
      return emit(isBrowser ? "scroll" : "agentScroll", {
        ...commonAction,
        ...target.target,
        ...(x != null && y != null ? { x, y } : {}),
        deltaX,
        deltaY,
      });
    }
    if (verb === "wait") {
      const target = parseWebTarget(rest);
      if (!target.ok) return null;
      const url = parseFlagValue(rest, ["--url"]);
      const explicitState = parseFlagValue(rest, ["--load-state", "--state"]);
      const networkIdle = takeBoolFlag(rest, ["--network-idle"]);
      const visible = isBrowser ? takeBoolFlag(rest, ["--visible"]) : false;
      const timeoutMs = parseIntFlag(rest, ["--timeout-ms", "--timeout"]);
      const networkIdleMs = parseIntFlag(rest, ["--network-idle-ms", "--idle-ms"]);
      if (url === null || explicitState === null || timeoutMs === null || networkIdleMs === null || rest.length) return null;
      const loadState = explicitState ?? (networkIdle ? "network-idle" : undefined);
      if (!url && !loadState && Object.keys(target.target).length === 0) return null;
      return emit(isBrowser ? "wait" : "agentWait", {
        ...commonAction,
        ...target.target,
        ...(url ? { url } : {}),
        ...(loadState ? { loadState } : {}),
        ...(visible ? { visible: true } : {}),
        ...(timeoutMs != null ? { timeoutMs } : {}),
        ...(networkIdleMs != null ? { networkIdleMs } : {}),
      });
    }
    if (verb === "drag") {
      const rawPath = parseFlagValue(rest, ["--path"], true);
      const fromPair = parseFlagValue(rest, ["--from"], true);
      const toPair = parseFlagValue(rest, ["--to"], true);
      const fromXFlag = parseNumFlag(rest, ["--x", "--from-x"]);
      const fromYFlag = parseNumFlag(rest, ["--y", "--from-y"]);
      const toXFlag = parseNumFlag(rest, ["--to-x"]);
      const toYFlag = parseNumFlag(rest, ["--to-y"]);
      const steps = isBrowser ? parseIntFlag(rest, ["--steps"]) : undefined;
      const coordinateSpace = parseFlagValue(rest, ["--coordinate-space", "--coords"]);
      if ([rawPath, fromPair, toPair, fromXFlag, fromYFlag, toXFlag, toYFlag, steps, coordinateSpace].some((v) => v === null)) {
        return null;
      }
      if (rest.length) return null;
      let parsedPath: Array<{ x: number; y: number }> | null = null;
      if (rawPath) {
        try {
          parsedPath = parseDragPath(rawPath, `${surface} drag`, (m) => new Error(m)).map(({ x, y }) => ({ x, y }));
        } catch {
          return null;
        }
      }
      const fromPt = parseCoordinatePair(fromPair) ?? (parsedPath ? parsedPath[0]! : null);
      const toPt = parseCoordinatePair(toPair) ?? (parsedPath ? parsedPath.at(-1)! : null);
      const x = fromXFlag ?? fromPt?.x ?? null;
      const y = fromYFlag ?? fromPt?.y ?? null;
      const toX = toXFlag ?? toPt?.x ?? null;
      const toY = toYFlag ?? toPt?.y ?? null;
      const sourceHandle = fromPair && !parseCoordinatePair(fromPair) ? fromPair : null;
      const destHandle = toPair && !parseCoordinatePair(toPair) ? toPair : null;
      if ((x != null) !== (y != null) || (toX != null) !== (toY != null)) return null;
      if (x == null && !sourceHandle) return null;
      if (toX == null && !destHandle) return null;
      const dragPath = parsedPath ?? (x != null && y != null && toX != null && toY != null ? [{ x, y }, { x: toX, y: toY }] : undefined);
      return emit(isBrowser ? "drag" : "agentClick", {
        ...commonAction,
        ...(x != null && y != null ? { x, y } : {}),
        ...(sourceHandle ? { handle: sourceHandle } : {}),
        ...(toX != null && toY != null ? { toX, toY } : {}),
        ...(destHandle ? { toHandle: destHandle } : {}),
        ...(dragPath ? { dragPath } : {}),
        ...(coordinateSpace ? { coordinateSpace } : {}),
        ...(steps != null ? { steps } : {}),
      });
    }
    return null;
  }

  // ── `screen` (mac_desktop / cross-OS desktop) ─────────────────────────
  if (surface === "screen") {
    const target = (
      name: string,
      args: Record<string, unknown>,
      extra: Partial<Omit<LocalCuaPlan, "kind" | "text" | "call">> = {},
    ) => action("screen", "mac_desktop", name, { ...claim, ...args }, extra);

    if (verb === "batch") {
      if (takeBoolFlag(rest, ["--local", "--display-local"])) return null;
      const windowId = parseIntFlag(rest, ["--window", "--window-id"]);
      const steps = parseBatchSteps(rest);
      if (windowId === null || !steps || rest.length) return null;
      return target("batch", {
        ...(windowId != null ? { windowId } : {}),
        steps,
      }, { failOnOkFalse: true });
    }
    if (verb === "observe") {
      const diffOpt = parseDiffFlag(rest);
      if (!diffOpt.ok) return null;
      const includeScreenshot = takeBoolFlag(rest, ["--screenshot"]);
      const map = takeBoolFlag(rest, ["--map", "--element-map", "--ui-map"]);
      const windowId = parseIntFlag(rest, ["--window", "--window-id"]);
      const limit = parseIntFlag(rest, ["--limit"]);
      if (windowId === null || limit === null || rest.length) return null;
      return target("observe", {
        includeScreenshot,
        ...(map ? { map: true } : {}),
        ...(windowId != null ? { windowId } : {}),
        ...(limit != null ? { limit } : {}),
        ...(diffOpt.diff !== undefined ? { diff: diffOpt.diff } : {}),
      }, { windowCapture: windowId != null });
    }
    if (verb === "watch") {
      const pattern = parseFlagValue(rest, ["--pattern", "--text-regex", "--text", "--label"]);
      const app = parseFlagValue(rest, ["--app", "--bundle-id"]);
      const windowTitle = parseFlagValue(rest, ["--window-title"]);
      const regionRaw = parseFlagValue(rest, ["--region"], true);
      const requireSettledMs = parseIntFlag(rest, ["--require-settled-ms", "--quiet-ms"]);
      const debounceMs = parseIntFlag(rest, ["--debounce-ms"]);
      const cooldownMs = parseIntFlag(rest, ["--cooldown-ms"]);
      const maxFires = parseIntFlag(rest, ["--max-fires"]);
      const ttlMs = parseIntFlag(rest, ["--ttl-ms", "--timeout-ms", "--timeout"]);
      if ([pattern, app, windowTitle, regionRaw, requireSettledMs, debounceMs, cooldownMs, maxFires, ttlMs].some((v) => v === null) || rest.length) {
        return null;
      }
      let region: { x: number; y: number; width: number; height: number } | undefined;
      if (regionRaw) {
        const parts = regionRaw.split(",").map((p) => Number(p.trim()));
        if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
        region = { x: parts[0]!, y: parts[1]!, width: parts[2]!, height: parts[3]! };
      }
      return target("watch", {
        ...(pattern ? { textRegex: pattern } : {}),
        ...(app ? { appBundleOrProcess: app } : {}),
        ...(windowTitle ? { windowTitleRegex: windowTitle } : {}),
        ...(region ? { region } : {}),
        ...(requireSettledMs != null ? { requireSettledMs } : {}),
        ...(debounceMs != null ? { debounceMs } : {}),
        ...(cooldownMs != null ? { cooldownMs } : {}),
        ...(maxFires != null ? { maxFires } : {}),
        ...(ttlMs != null ? { ttlMs } : {}),
      });
    }
    if (verb === "settle") {
      const quietMs = parseIntFlag(rest, ["--quiet-ms", "--require-settled-ms"]);
      const timeoutMs = parseIntFlag(rest, ["--timeout-ms", "--timeout"]);
      const ignoreOscillating = takeBoolFlag(rest, ["--ignore-oscillating"]);
      if (quietMs === null || timeoutMs === null || rest.length) return null;
      return target("settle", {
        ...(quietMs != null ? { quietMs } : {}),
        ...(timeoutMs != null ? { timeoutMs } : {}),
        ...(ignoreOscillating ? { ignoreOscillating: true } : {}),
      });
    }
    const diffOpt = parseDiffFlag(rest);
    if (!diffOpt.ok) return null;
    const real = takeBoolFlag(rest, ["--real", "--cg-event", "--pointer"]);
    const diffArgs = diffOpt.diff !== undefined ? { diff: diffOpt.diff } : {};
    const realArgs = real ? { mode: "real" } : {};

    if (verb === "click") {
      // `--local` requires a `getStatus` capability preflight in full CLI.
      if (rest.includes("--local") || rest.includes("--display-local")) return null;
      const windowId = parseIntFlag(rest, ["--window", "--window-id"]);
      const handle = parseFlagValue(rest, ["--handle"]);
      const labelText = parseFlagValue(rest, ["--text", "--label"]);
      const x = parseNumFlag(rest, ["--x"]);
      const y = parseNumFlag(rest, ["--y"]);
      const right = takeBoolFlag(rest, ["--right", "--secondary"]);
      const doubleClick = takeBoolFlag(rest, ["--double", "--double-click"]);
      if ([windowId, handle, labelText, x, y].some((v) => v === null)) return null;
      if ((x == null) !== (y == null)) return null;
      let targetArgs: Record<string, unknown> = {
        ...(handle ? { handle } : {}),
        ...(labelText ? { text: labelText } : {}),
        ...(x != null && y != null ? { x, y } : {}),
      };
      if (Object.keys(targetArgs).length === 0) {
        if (rest.length !== 1) return null;
        const token = rest.shift()!;
        // L-01 safety: reject bare numeric tokens so full CLI throws usage error.
        if (/^\d+$/.test(token)) return null;
        if (HANDLE_RE.test(token)) {
          targetArgs = { handle: token };
        } else {
          const coord = parseCoordinatePair(token);
          if (coord) {
            targetArgs = coord;
          } else if (!token.startsWith("-") && !token.startsWith("obs-")) {
            targetArgs = { text: token };
          } else {
            return null;
          }
        }
      }
      if (rest.length) return null;
      return target("click", {
        ...diffArgs,
        ...targetArgs,
        ...(windowId != null ? { windowId } : {}),
        ...realArgs,
        ...(right ? { button: "right" } : {}),
        ...(doubleClick ? { count: 2 } : {}),
      });
    }
    if (verb === "type") {
      const targetHandle = parseFlagValue(rest, ["--target", "--handle"]);
      const explicitVal = parseFlagValue(rest, ["--value", "--input-text"], true);
      const clear = takeBoolFlag(rest, ["--clear", "--replace"]);
      const submit = takeBoolFlag(rest, ["--submit"]);
      if (targetHandle === null || explicitVal === null) return null;
      const typed = explicitVal ?? (rest.length === 1 && !rest[0]!.startsWith("-") ? rest.shift() : null);
      if (!typed || rest.length) return null;
      let targetObj: Record<string, unknown> | undefined;
      if (targetHandle) {
        if (HANDLE_RE.test(targetHandle)) targetObj = { handle: targetHandle };
        else {
          const pt = parseCoordinatePair(targetHandle);
          targetObj = pt ?? { text: targetHandle };
        }
      }
      return target("type", {
        ...diffArgs,
        text: typed,
        ...(clear ? { clear: true } : {}),
        ...(submit ? { submit: true } : {}),
        ...(targetObj ? { target: targetObj } : {}),
        ...realArgs,
      });
    }
    if (verb === "press" || verb === "key") {
      const pressed: string[] = [
        ...(takeBoolFlag(rest, ["--cmd", "--command-key", "--meta"]) ? ["cmd"] : []),
        ...(takeBoolFlag(rest, ["--shift"]) ? ["shift"] : []),
        ...(takeBoolFlag(rest, ["--alt", "--opt"]) ? ["option"] : []),
        ...(takeBoolFlag(rest, ["--control", "--ctrl"]) ? ["control"] : []),
        ...(takeBoolFlag(rest, ["--win", "--windows-key", "--super"]) ? ["win"] : []),
      ];
      const explicitKey = parseFlagValue(rest, ["--key"]);
      if (explicitKey === null) return null;
      const key = explicitKey ?? (rest.length === 1 && !rest[0]!.startsWith("-") ? rest.shift() : null);
      if (!key || rest.length) return null;
      return target("press", {
        ...diffArgs,
        key,
        ...(pressed.length ? { modifiers: pressed } : {}),
        ...realArgs,
      });
    }
    if (verb === "drag") {
      if (rest.includes("--local") || rest.includes("--display-local")) return null;
      const rawPath = parseFlagValue(rest, ["--path"], true);
      const durationMs = parseIntFlag(rest, ["--duration-ms", "--duration"]);
      const fromX = parseNumFlag(rest, ["--from-x"]);
      const fromY = parseNumFlag(rest, ["--from-y"]);
      const toX = parseNumFlag(rest, ["--to-x"]);
      const toY = parseNumFlag(rest, ["--to-y"]);
      const fromToken = parseFlagValue(rest, ["--from", "--start"], true);
      const toToken = parseFlagValue(rest, ["--to", "--end"], true);
      if ([rawPath, durationMs, fromX, fromY, toX, toY, fromToken, toToken].some((v) => v === null) || rest.length) {
        return null;
      }
      if (rawPath) {
        let pathPoints: Array<{ x: number; y: number }>;
        try {
          const parsedPts = parseDragPath(rawPath, "screen drag", (m) => new Error(m));
          if (parsedPts.some((pt) => pt.local === true)) return null;
          pathPoints = parsedPts.map(({ x, y }) => ({ x, y }));
        } catch {
          return null;
        }
        return target("drag", {
          ...diffArgs,
          path: pathPoints,
          ...(durationMs != null ? { durationMs } : {}),
          ...realArgs,
        });
      }
      if ((fromX == null) !== (fromY == null) || (toX == null) !== (toY == null)) return null;
      const tokenToEndpoint = (token: string | null | undefined): Record<string, unknown> | null => {
        if (!token) return null;
        if (HANDLE_RE.test(token)) return { handle: token };
        const pt = parseCoordinatePair(token);
        return pt ?? (!token.startsWith("-") ? { text: token } : null);
      };
      const from = fromX != null && fromY != null ? { x: fromX, y: fromY } : tokenToEndpoint(fromToken);
      const to = toX != null && toY != null ? { x: toX, y: toY } : tokenToEndpoint(toToken);
      if (!from || !to) return null;
      return target("drag", {
        ...diffArgs,
        from,
        to,
        ...(durationMs != null ? { durationMs } : {}),
        ...realArgs,
      });
    }
    return null;
  }

  return null;
}

function formatSettleText(value: unknown): string {
  const rec = isRecord(value) ? value : {};
  const settled = rec.settled === true ? "settled" : rec.settled === false ? "timeout" : "done";
  const parts = [
    settled,
    typeof rec.waitedMs === "number" ? `${rec.waitedMs}ms` : null,
    typeof rec.quietMs === "number" ? `quiet ${rec.quietMs}ms` : null,
    asString(rec.frameHash) ? `frame ${asString(rec.frameHash)}` : null,
  ].filter(Boolean);
  return parts.join(" · ");
}

function formatWatchText(value: unknown): string {
  const rec = isRecord(value) ? value : {};
  return renderKeyValues("watch", [
    ["id", rec.watchId ?? rec.id],
    ["fired", rec.fired],
    ["matched", rec.matchedText ?? rec.text],
    ["reason", rec.reason],
  ]);
}

function formatAppleFrameText(value: unknown): string {
  const rec = isRecord(value) ? value : {};
  const filePath = asString(rec.filePath) ?? asString(rec.path);
  const size = rec.width && rec.height ? `${String(rec.width)}x${String(rec.height)}` : "";
  return [
    `Apple frame${size ? ` ${size}` : ""}`,
    filePath ? `file: ${filePath}` : "",
  ].filter(Boolean).join("\n");
}

function formatCopilotText(action: string, value: unknown): string {
  if (!isRecord(value)) return String(value ?? "");
  if (action === "look") {
    const filePath = asString(value.filePath) ?? asString(value.screenshotPath);
    const elements = Array.isArray(value.elements) ? value.elements.filter(isRecord) : [];
    const texts = Array.isArray(value.texts) ? value.texts.filter(isRecord) : [];
    const lines = [
      renderKeyValues("Screen control look", [
        ["display", value.displayId],
        ["size", value.width && value.height ? `${String(value.width)}x${String(value.height)}` : null],
        ["textsRead", typeof value.textsRead === "boolean" ? (value.textsRead ? "yes" : "no") : null],
      ]),
      value.textsRead === false ? "warning: local text reader failed; use coordinates from the screenshot." : "",
      filePath ? `file: ${filePath}` : "",
    ];
    if (elements.length > 0) {
      lines.push(`elements (${elements.length}):`);
      for (const el of elements) {
        const role = asString(el.role) ?? "control";
        const label = asString(el.label) ?? "";
        const coords = typeof el.x === "number" && typeof el.y === "number" ? ` @${Math.round(el.x)},${Math.round(el.y)}` : "";
        const disabled = el.enabled === false ? " (disabled)" : "";
        lines.push(`  [${role}] ${JSON.stringify(label)}${coords}${disabled}`);
      }
    }
    if (texts.length > 0) {
      lines.push(`texts (${texts.length}):`);
      for (const item of texts) {
        const text = asString(item.text) ?? "";
        const coords = typeof item.x === "number" && typeof item.y === "number" ? ` @${Math.round(item.x)},${Math.round(item.y)}` : "";
        lines.push(`  ${JSON.stringify(text)}${coords}`);
      }
    }
    return lines.filter(Boolean).join("\n");
  }
  const entries = Object.entries(value)
    .filter(([, v]) => v != null)
    .map(([k, v]): [string, unknown] => [k, typeof v === "object" ? JSON.stringify(v) : v]);
  return renderKeyValues(`Screen control ${action}`, entries);
}

export function formatLocalCuaText(plan: LocalCuaPlan, value: unknown): string {
  const { domain, action } = plan.call;
  const body = () => {
    const changes = formatCuaChanges(value);
    if (changes != null) return changes;
    if (domain === "copilot") return formatCopilotText(action, value);
    switch (plan.kind) {
      case "ios":
        if (action === "getScreenSnapshot") return formatIosSimSnapshot(value);
        if (action === "frame") return formatAppleFrameText(value);
        if (action === "settle") return formatSettleText(value);
        return formatAppleAction(value, plan.appleActionVerb ?? (action === "tap" || action === "tapElement" ? "tap" : "type"));
      case "android":
        if (action === "getScreenSnapshot") return formatAndroidSnapshot(value);
        if (action === "frame") return formatAndroidFrame(value);
        if (action === "tapElement" || action === "fillElement" || action === "scrollToElement") return formatAndroidElement(value);
        return formatAndroidAction(value);
      case "screen":
        if (action === "observe") return formatMacDesktopObservation(value, { windowCapture: plan.windowCapture });
        if (action === "watch") return formatWatchText(value);
        if (action === "settle") return formatSettleText(value);
        return formatMacDesktopAction(value);
      case "app":
        return action === "observe" ? formatAppControlObservation(value) : formatAppControlAction(value);
      default:
        if (action === "observe") return formatBrowserObservation(value);
        if (action === "readText") return formatBrowserText(value);
        if (action === "getStatus" || action === "closeTab" || action === "navigate") return formatBrowserStatus(value);
        return formatBrowserAction(value);
    }
  };
  return browserTargetLine(value) + body() + deviceNoticeLines(value).map((note) => "\nnote: " + note).join("") + "\n";
}

// Both CLI entry points render the same compact result. Keep full geometry
// and metadata in JSON, and keep the refs needed for the next action here.
export function formatCuaChanges(value: unknown): string | null {
  if (!isRecord(value)) return null;
  if (typeof value.steps === "number" && ["done", "blocked_safety", "escalate"].includes(String(value.status))) {
    const header = [value.status, value.reason, value.tier, `${value.steps} steps`, value.doNotReplay && "do not replay"].filter(Boolean).join(" · ");
    const detail = typeof value.detail === "string" && value.detail.trim()
      ? value.detail.trim()
      : typeof value.cause === "string" && value.cause.trim()
        ? value.cause.trim()
        : "";
    return detail ? `${header}\n${detail}` : header;
  }
  const diff = isRecord(value.observation) ? value.observation : value;
  if (typeof diff.frameHash !== "string" || !Array.isArray(diff.added)
      || !Array.isArray(diff.changed) || !Array.isArray(diff.removed)) return null;
  const brief = (v: unknown) => typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, 100) : "";
  const effect = isRecord(value.effect) ? value.effect : {};
  const timing = isRecord(value.timing) ? value.timing : {};
  const failedStep = isRecord(value.failedStep) ? value.failedStep : null;
  const resolved = isRecord(value.resolved) ? value.resolved : isRecord(value.matched) ? value.matched : null;
  const isObserveOnly = value.ok === undefined && value.outcome === undefined && typeof value.completed !== "number";
  const unchangedCount = typeof diff.unchangedCount === "number" ? diff.unchangedCount : null;
  const durationLabel = typeof timing.durationMs === "number" ? `${timing.durationMs}ms` : null;

  const lines: string[] = [];
  if (!isObserveOnly) {
    const completed = typeof value.completedCount === "number"
      ? value.completedCount
      : typeof value.completed === "number" ? value.completed : null;
    const stepFailure = failedStep
      ? `failed #${String(failedStep.index ?? value.stoppedAt ?? "?")} (${brief(failedStep.action) || "step"})`
      : value.stoppedAt ? `stoppedAt ${String(value.stoppedAt)}` : null;
    lines.push([
      value.ok === false ? "Stopped" : "OK",
      value.outcome ?? effect.status,
      completed != null && `${completed} completed`,
      stepFailure,
      value.doNotReplay && "do not replay",
      durationLabel,
    ].filter(Boolean).join(" · "));
  }
  if (resolved) {
    const role = brief(resolved.role ?? resolved.tagName ?? resolved.elementType) || "element";
    const name = brief(resolved.title ?? resolved.label ?? resolved.text ?? resolved.value ?? resolved.identifier);
    const ref = brief(resolved.handle ?? resolved.ref ?? resolved.selector);
    lines.push(`hit: ${role}${name ? ` ${JSON.stringify(name)}` : ""}${ref ? ` (${ref})` : ""}`);
  }
  if (diff.cached === true) lines.push("cached · --fresh for live");
  const reasonLine = brief(value.stoppedReason ?? value.reason ?? effect.reason);
  if (reasonLine && reasonLine !== String(value.outcome ?? "")) lines.push(reasonLine);
  if (Array.isArray(value.values) && value.values.length) {
    lines.push(value.values.map(brief).filter(Boolean).join(" · "));
  }

  const addedCount = diff.added.length;
  const changedCount = diff.changed.length;
  const removedCount = diff.removed.length;
  const totalChanges = addedCount + changedCount + removedCount;
  if (diff.unchanged === true && totalChanges === 0) {
    const countNote = unchangedCount != null ? ` (${unchangedCount} elements)` : "";
    lines.push([`gen ${diff.generation}`, `unchanged${countNote}`, isObserveOnly ? durationLabel : null].filter(Boolean).join(" · "));
  } else {
    const delta = totalChanges > 0
      ? `+${addedCount} ~${changedCount} -${removedCount}`
      : "state changed";
    const kept = unchangedCount != null ? `${unchangedCount} unchanged` : `frame ${diff.frameHash}`;
    lines.push([`gen ${diff.generation}`, delta, kept, isObserveOnly ? durationLabel : null].filter(Boolean).join(" · "));
  }

  for (const dialog of Array.isArray(value.dialogs) ? value.dialogs : []) {
    lines.push("dialog " + brief(Array.isArray(dialog) ? dialog.join(" ") : isRecord(dialog) ? dialog.message : dialog));
  }
  const rows: string[] = [];
  for (const [mark, nodes] of [["~", diff.changed], ["+", diff.added]] as const) {
    for (const node of nodes.filter(isRecord)) {
      const label = brief(node.label || node.title || node.text || node.name || node.identifier);
      const context = brief(node.context);
      const content = brief(node.value);
      rows.push([
        mark,
        node.handle ?? node.ref,
        node.role ?? node.elementType ?? node.tagName,
        label ? JSON.stringify(label) : "",
        context ? `[${context}]` : "",
        content && content !== label ? `=${JSON.stringify(content)}` : "",
        node.focused && "focused",
        node.enabled === false && "disabled",
        typeof node.checked === "boolean" && (node.checked ? "checked" : "unchecked"),
      ].filter(Boolean).join(" "));
    }
  }
  for (const ref of diff.removed) rows.push("- " + brief(ref));
  const MAX_DIFF_ROWS = 20;
  lines.push(...rows.slice(0, MAX_DIFF_ROWS));
  if (rows.length > MAX_DIFF_ROWS) {
    lines.push(`… ${rows.length - MAX_DIFF_ROWS} more changes (observe --full for all controls)`);
  }
  return lines.filter(Boolean).join("\n");
}
