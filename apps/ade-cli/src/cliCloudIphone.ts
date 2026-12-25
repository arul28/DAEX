import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { proofCitationMarkdown } from "../../desktop/src/shared/proofCitation";
import { CLOUD_PHONE_BUILD_TIMEOUT_MS, CLOUD_PHONE_CALL_TIMEOUT_MS, CLOUD_PHONE_IDLE_MINUTES, CLOUD_PHONE_EXTENDED_MAX_MINUTES, CLOUD_PHONE_EXTEND_INCREMENT_MAX_MINUTES, CLOUD_PHONE_MAX_MINUTES, CLOUD_PHONE_STATE_ACTIONS, cloudPhoneIdleMinutesOf } from "../../desktop/src/shared/cloudPhone";
import { CLOUD_PHONE_ABILITIES, CLOUD_PHONE_ABILITY_WORDS, CLOUD_PHONE_DEVICES, CLOUD_PHONE_FOLDS, cloudPhoneAbilitiesOf, isCloudPhoneDevice, normalizeCloudPhoneSlot } from "../../account-directory/src/cloud/contract";
import {
  CLI_COMMAND_ALIASES,
  CliToolError,
  CliUsageError,
  actionStep,
  asString,
  executePlan,
  formatOutput,
  isRecord,
  resolveRoots,
  unwrapActionEnvelope,
  type CliPlan,
  type GlobalOptions,
  type JsonObject,
  type ParsedCli,
} from "./cli";
import { BRAND } from "../../desktop/src/shared/brand";
import { resolveProjectKeysForRoot } from "../../desktop/src/main/services/apple/appleLocalRelease";
import { parseStrictFlags, type StrictFlagSpec } from "./cliStrictFlags";
import { appleTapTextIsOutput } from "./lib/cliCua";
import { cloudReleaseDryRunResult, cloudReleaseTeamRefusal, formatAppleReleaseText, parseCloudAppleReleaseFlags } from "./cliAppleRelease";
import { detectAppleAppFact } from "../../desktop/src/main/services/apple/applePlanAppDetect";
import { CLOUD_RELEASE_ARGS } from "../../account-directory/src/cloud/contract";
import { lookupAscAppRecord, type AscAppRecordLookup } from "../../desktop/src/main/services/appStoreConnect/ascAppRecordLookup";

/* ──────────────────────────────────────────────────────────────────────────
   `daex apple …` on the ADE Cloud iPhone (`ios@cloud`).

   A chat that chose `daex devices use ios@cloud` (or one command with
   `--machine cloud`) drives the account's cloud iPhone with the same verbs it
   uses on a Mac's simulator. Each verb becomes one `cloud_phone` action on
   THIS machine's brain, which holds the phone's token and talks to the phone
   (`cloudPhoneService`). The phone reads its screen as text and acts by
   label; a build uploads this checkout and builds it with Xcode there, so a
   Windows or Linux machine builds and runs an iPhone app.

   Verbs a cloud phone has no answer for (iPad windows, leases, simulator
   management) and Mac-only flags (`--device-type`, `--udid`, …) say so
   instead of guessing or being dropped. The Duo folds closed, book or open
   (`fold`), as the Mac's does.
   ────────────────────────────────────────────────────────────────────────── */

/**
 * One command's words and flags. `root`: the checkout a build or test run
 * uploads, as every other command resolves it (`--project-root`, an account
 * project, the lane's worktree, else this folder's repository).
 */
type Args = { words: string[]; flags: Map<string, string | true>; afterDashes: string[]; root: () => string };

/** A flag's value; `--env` repeats (`--env A=1 --env B=2`), its values joined as one list, never the last alone. */
function setFlag(flags: Map<string, string | true>, name: string, value: string): void {
  const before = flags.get(name);
  flags.set(name, name === "--env" && typeof before === "string" ? `${before} ${value}` : value);
}

/** Words, `--flag value` / `--flag=value` / bare `--flag`, and everything after `--` (an app's launch arguments). */
function readArgs(tokens: string[], valueFlags: ReadonlySet<string>, root: () => string): Args {
  const words: string[] = [];
  const flags = new Map<string, string | true>();
  const end = tokens.indexOf("--");
  const head = end >= 0 ? tokens.slice(0, end) : tokens;
  for (let index = 0; index < head.length; index += 1) {
    const token = head[index]!;
    if (!token.startsWith("--")) {
      words.push(token);
      continue;
    }
    const eq = token.indexOf("=");
    if (eq > 0) {
      setFlag(flags, token.slice(0, eq), token.slice(eq + 1));
    } else if (valueFlags.has(token) && index + 1 < head.length
      && (!(token === "--path" || token === "--app-dir") || !head[index + 1]!.startsWith("--"))) {
      setFlag(flags, token, head[index + 1]!);
      index += 1;
    } else {
      flags.set(token, true);
    }
  }
  return { words, flags, afterDashes: end >= 0 ? tokens.slice(end + 1) : [], root };
}

/**
 * Every flag that takes a value. `flag()` reads only these (its type says so),
 * so a flag can't be read without the parser knowing it takes the next word.
 */
const VALUE_FLAGS = [
  "--label", "--id", "--identifier", "--accessibility-id", "--x", "--y", "--find", "--out", "--caption", "--path", "--project", "--scheme", "--target", "--configuration",
  "--bundle-id", "--app", "--grep", "--since", "--wait-for", "--timeout-ms", "--hold-ms", "--duration-ms", "--device",
  "--only", "--env", "--value", "--url", "--needs", "--seconds", "--xcode", "--build-number", "--team",
  "--port", "--app-dir", "--local-host", "--lane", "--slot", "--minutes", "--limit", "--filter", "--display-size",
  "--key", "--db", "--plist", "--query", "--sql", "--snapshot",
] as const;
type ValueFlag = (typeof VALUE_FLAGS)[number];
const VALUE_FLAG_SET: ReadonlySet<string> = new Set(VALUE_FLAGS);

/** How `tap` and `tap-element` name an element here, every spelling a Mac takes. One of them, once: a step matches one thing. */
const TAP_TEXT_FLAGS: readonly string[] = ["--text", "--text-match", "--contains"];
const TAP_ELEMENT_FLAGS: readonly string[] = ["--label", "--id", "--identifier", "--accessibility-id", ...TAP_TEXT_FLAGS];
/** What only a Mac's simulator can pick by: refused by name, never dropped. */
const TAP_MAC_FLAGS: readonly string[] = ["--ref", "--element-ref", "--role", "--index", "--nth", "--udid"];
const TAP_HOLD_FLAGS: readonly string[] = ["--hold-ms", "--hold", "--long-press-ms"];
/**
 * Every flag of a tap that takes a value, so a missing one is an error and a
 * number after one is never a coordinate. Only for a tap: `--text` is no such
 * flag elsewhere (`type --text hello` types the word).
 */
const TAP_VALUE_FLAGS: ReadonlySet<string> = new Set([
  ...VALUE_FLAGS, ...TAP_ELEMENT_FLAGS, ...TAP_MAC_FLAGS, ...TAP_HOLD_FLAGS, "--count", "--session", "--session-id",
]);
const TAP_VERBS: ReadonlySet<string> = new Set(["tap", "tap-element"]);

/** A tap's words, with each value flag's value checked, none given twice, and a `--text` that is the output switch taken out. */
function tapTokens(verb: string, tokens: readonly string[]): string[] {
  const kept: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === "--") return [...kept, ...tokens.slice(index)];
    const [, inlineName, inlineValue] = /^(--[^=]+)=(.*)$/s.exec(token) ?? [];
    const name = inlineName ?? token;
    if (!TAP_VALUE_FLAGS.has(name)) {
      kept.push(token);
      continue;
    }
    const value = inlineValue ?? tokens[index + 1];
    if (token === "--text" && (verb === "tap" ? appleTapTextIsOutput(tokens, index) : !value?.trim() || value.startsWith("-"))) continue;
    // A value that starts with `--` is the next flag, unless it was joined with `=`.
    if (!value?.trim() || (inlineName === undefined && value.startsWith("--"))) {
      throw new CliUsageError(`daex apple ${verb}: ${name} needs a value.`);
    }
    // The last one would win in silence, and tap something the first did not name.
    if (seen.has(name)) throw new CliUsageError(`daex apple ${verb}: pass ${name} once.`);
    seen.add(name);
    kept.push(`${name}=${value}`);
    if (inlineName === undefined) index += 1;
  }
  return kept;
}

const flag = (args: Args, name: ValueFlag): string | null => {
  const value = args.flags.get(name);
  return typeof value === "string" ? value : null;
};

/** A label or typed text for a step: quoted as JSON so spaces, quotes and `#` stay one value. */
const quoted = (text: string): string => JSON.stringify(text);

/** The element's accessibility id, in any of its spellings (a Mac's `--identifier` too). */
const elementId = (args: Args): string | null => flag(args, "--id") ?? flag(args, "--identifier") ?? flag(args, "--accessibility-id");
const namesElement = (args: Args): boolean => Boolean(flag(args, "--label") || elementId(args));

function target(args: Args, verb: string): string {
  const id = elementId(args);
  if (id) return `#${/\s/.test(id) ? quoted(id) : id}`;
  const label = flag(args, "--label") ?? args.words.join(" ");
  if (!label.trim()) throw new CliUsageError(`daex apple ${verb} on the ${BRAND.CLOUD_NAME} iPhone takes --label "<text>" or --id <accessibility id>.`);
  return quoted(label);
}

function point(args: Args, verb: string): string {
  const named = args.flags.has("--x") || args.flags.has("--y");
  const words = (named ? [flag(args, "--x"), flag(args, "--y")] : args.words).filter((value) => value?.trim());
  const [x, y] = words.map(Number);
  if (words.length < 2 || (named && args.words.length) || !Number.isFinite(x) || !Number.isFinite(y)) throw new CliUsageError(`daex apple ${verb} <x> <y> (points, as snapshot prints them).`);
  return `@${x},${y}`;
}

type Call = {
  action: string;
  args: JsonObject;
  timeoutMs: number;
  label: string;
  /** The answer as text, when this verb reads it its own way (`foreground` reads `look`'s first line). */
  format?: (value: Record<string, unknown>) => string;
};

/** The chat and lane this command runs for, so a capture is theirs in the proof drawer. */
function proofOwners(): JsonObject {
  const chatSessionId = process.env.ADE_CHAT_SESSION_ID?.trim();
  const laneId = process.env.ADE_LANE_ID?.trim();
  return { ...(chatSessionId ? { chatSessionId } : {}), ...(laneId ? { laneId } : {}) };
}

const KEY_STEPS: Readonly<Record<string, string>> = {
  return: "return", enter: "return", escape: "escape", esc: "escape", delete: "delete", backspace: "delete", tab: "tab", space: "space",
  up: "up", down: "down", left: "left", right: "right", home: "home", end: "end", pageup: "pageup", pagedown: "pagedown",
};
/** `--cmd`, `--shift`, `--alt`, `--ctrl` as a chord's words (`cmd+shift+k`). */
const KEY_MODIFIERS = ["--cmd", "--shift", "--alt", "--ctrl"] as const;

/** The cloud iPhone's models, as one sentence names them. */
const MODELS_WORDS = `${CLOUD_PHONE_DEVICES.join(", ")} (iPhone 17 Pro, its Pro Max, the foldable iPhone Duo, and an iPad Pro)`;

/** `start`'s own flags; a Mac's (`--device-type`, `--runtime`, `--udid`, …) are refused by name, never dropped. */
const START_FLAGS = new Set(["--device", "--needs", "--slot"]);
const DIRECTIONS = new Set(["up", "down", "left", "right"]);

/** Parses a boolean CLI flag supporting `--flag`, `--flag=true|false`, and `--no-flag`. */
function boolOption(flags: Map<string, string | true>, positive: string, negative: string): boolean | undefined {
  if (flags.has(negative)) return false;
  const raw = flags.get(positive);
  if (raw === undefined) return undefined;
  if (raw === true) return true;
  const lower = raw.trim().toLowerCase();
  if (lower === "true" || lower === "1" || lower === "on" || lower === "yes") return true;
  if (lower === "false" || lower === "0" || lower === "off" || lower === "no") return false;
  throw new CliUsageError(`${positive} takes true or false (or use ${negative}).`);
}

function slotFromArgs(args: Args): string | null {
  const raw = flag(args, "--slot");
  if (args.flags.has("--slot") && !raw) {
    throw new CliUsageError("--slot needs a slot name (1 to 16 lowercase letters, digits, _ or -).");
  }
  if (raw !== null) {
    const normalized = normalizeCloudPhoneSlot(raw);
    if (!normalized) throw new CliUsageError("slot must be 1 to 16 lowercase letters, digits, _ or -.");
    return normalized;
  }
  const envSlot = process.env.DAEX_CLOUD_PHONE_SLOT?.trim();
  if (!envSlot) return null;
  const normalized = normalizeCloudPhoneSlot(envSlot);
  if (!normalized) throw new CliUsageError("DAEX_CLOUD_PHONE_SLOT must be 1 to 16 lowercase letters, digits, _ or -.");
  return normalized;
}

function tunnelIdleNote(value?: Record<string, unknown>): string {
  const idleSeconds = typeof value?.idleSeconds === "number" && Number.isFinite(value.idleSeconds) && value.idleSeconds > 0
    ? value.idleSeconds
    : null;
  const mins = idleSeconds ? Math.max(1, Math.round(idleSeconds / 60)) : null;
  return mins
    ? `Tunnel traffic leaves the phone's ${mins}-minute idle timer in effect. Use the phone's controls while you preview.`
    : "Tunnel traffic leaves the phone's idle timer in effect. Use the phone's controls while you preview.";
}

function portNumber(value: string): number {
  const port = Number(value);
  if (!/^\d+$/.test(value) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new CliUsageError("Use a local port from 1 to 65535.");
  }
  return port;
}

function tunnelCall(args: Args): Call {
  const [verb, target, ...rest] = args.words;
  const localHost = flag(args, "--local-host");
  const allFlag = args.flags.has("--all");
  if (rest.length || args.afterDashes.length || [...args.flags.keys()].some((flag) => flag !== "--local-host" && flag !== "--slot" && flag !== "--all")
    || (args.flags.has("--local-host") && !localHost)
    || (allFlag && verb !== "stop")) {
    throw new CliUsageError("Use daex apple tunnel <port>, tunnel status, or tunnel stop [port] [--all] with --machine cloud.");
  }
  if (verb === "status" && !target && !localHost) {
    return {
      action: "tunnelStatus", args: {}, label: "cloud iPhone tunnels", timeoutMs: 20_000,
      format: (value) => {
        const tunnels = Array.isArray(value.tunnels) ? value.tunnels.filter(isRecord) : [];
        return tunnels.length
          ? `${tunnels.map((info) => `Local port ${info.localPort} · ${info.state}${info.phonePort ? ` · http://127.0.0.1:${info.phonePort}` : ""} · ${info.connections} connections`).join("\n")}\n${tunnelIdleNote(value)}\n`
          : "No cloud iPhone tunnels on this machine.\n";
      },
    };
  }
  if (verb === "stop" && !localHost) {
    return {
      action: "tunnelStop", args: { ...(target ? { localPort: portNumber(target) } : {}), ...(args.flags.has("--all") ? { all: true } : {}) }, label: "stop cloud iPhone tunnels", timeoutMs: 20_000,
      format: (value) => Array.isArray(value.stopped) && value.stopped.length ? `Stopped tunnels for local ports ${value.stopped.join(", ")}.\n` : "No matching cloud iPhone tunnels.\n",
    };
  }
  if (!verb || target) throw new CliUsageError("Use daex apple tunnel <port> --machine cloud.");
  return {
    action: "tunnelStart", args: { localPort: portNumber(verb), ...(localHost ? { localHost } : {}) },
    label: "open a cloud iPhone tunnel", timeoutMs: CLOUD_PHONE_CALL_TIMEOUT_MS,
    format: (value) => `Use ${value.url} from the cloud iPhone to reach local port ${value.localPort}.\n${tunnelIdleNote(value)}\n`,
  };
}

function expoPreviewCall(args: Args): Call {
  if (["--phone", "--physical", "--on-phone"].some((flag) => args.flags.has(flag))) {
    throw new CliUsageError("Omit --machine cloud for a physical iPhone relay. Use daex expo preview --phone.");
  }
  const expoGo = args.flags.has("--expo-go");
  const build = args.flags.has("--build") || args.flags.has("--dev-build");
  if (expoGo && build) throw new CliUsageError("Choose one of --expo-go and --build.");
  if (args.flags.has("--install")) {
    throw new CliUsageError("--install is Mac-only (not supported with --machine cloud). If dependencies are already installed, rerun daex expo preview --machine cloud without --install; otherwise run npm install in the app folder first.");
  }
  const port = flag(args, "--port");
  if (args.flags.has("--port") && !port) throw new CliUsageError("--port needs a local port.");
  for (const option of ["--path", "--app-dir"] as const) {
    if (args.flags.has(option) && !flag(args, option)) throw new CliUsageError(`${option} needs an app folder.`);
  }
  if ((flag(args, "--path") ?? flag(args, "--app-dir")) && args.words.length) {
    throw new CliUsageError("expo preview: pass the app folder as an argument or with --path, not both.");
  }
  const needs = (flag(args, "--needs") ?? "").split(/[,\s]+/).filter(Boolean);
  return {
    action: "expoPreview",
    args: {
      root: args.root(),
      path: flag(args, "--path") ?? flag(args, "--app-dir") ?? args.words[0] ?? null,
      laneId: flag(args, "--lane") ?? process.env.ADE_LANE_ID?.trim() ?? null,
      mode: expoGo ? "expo-go" : build ? "build" : "auto",
      ...(port ? { port: portNumber(port) } : {}),
      ...(needs.length ? { needs } : {}),
    },
    label: "preview Expo on the cloud iPhone", timeoutMs: CLOUD_PHONE_BUILD_TIMEOUT_MS,
    format: (value) => `Expo Go opened ${value.openedUrl} on the cloud iPhone. Fast Refresh is on.${value.installSkippedSameBuild ? " Expo Go was already installed." : ""}\n${tunnelIdleNote(value)}\n`,
  };
}

/** An app already on the phone, started with its launch arguments (after `--`, one token each) and `--env` values. */
function relaunchCall(args: Args, label: string): Call {
  const app = flag(args, "--bundle-id");
  const env = flag(args, "--env");
  return {
    action: "control",
    // The tokens, and joined as `value` too: a brain from before `args` reads only that (and takes 4,000 characters at most).
    args: {
      action: "launch",
      ...(app ? { app } : {}),
      ...(args.afterDashes.length ? { args: args.afterDashes, ...(args.afterDashes.join(" ").length <= 4_000 ? { value: args.afterDashes.join(" ") } : {}) } : {}),
      ...(env ? { env } : {}),
    },
    timeoutMs: CLOUD_PHONE_CALL_TIMEOUT_MS,
    label,
  };
}

/** The project a build uploads: `--path` (or `--project`), `--scheme`, `--configuration`, `--xcode`, `--clean`. */
function buildArgs(args: Args): JsonObject {
  const sub = flag(args, "--path") ?? flag(args, "--project");
  const scheme = flag(args, "--scheme") ?? flag(args, "--target");
  const configuration = flag(args, "--configuration");
  const xcode = flag(args, "--xcode");
  return { root: args.root(), ...(sub ? { path: sub } : {}), ...(scheme ? { scheme } : {}), ...(configuration ? { configuration } : {}), ...(xcode ? { xcode } : {}), ...(args.flags.has("--clean") ? { clean: true } : {}) };
}

/** `launch` (and `install` with no `--app`): pack this checkout and build it there. */
function launchCall(args: Args): Call {
  if (args.flags.has("--no-build")) {
    if (!flag(args, "--bundle-id")) throw new CliUsageError(`daex apple launch --no-build --bundle-id <id> on the ${BRAND.CLOUD_NAME} iPhone.`);
    return relaunchCall(args, "launch");
  }
  // A build installs and starts the app as it is: arguments go with a launch of the installed app, never dropped quietly.
  if (args.afterDashes.length) {
    throw new CliUsageError(`daex apple launch builds and starts the app without launch arguments. Build first (daex apple launch without -- …), then start it with them: daex apple relaunch --bundle-id <id> -- ${args.afterDashes.join(" ")}`);
  }
  const env = flag(args, "--env");
  const needs = (flag(args, "--needs") ?? "").split(/[,\s]+/).filter(Boolean);
  return {
    action: "launch",
    args: { ...buildArgs(args), ...(env ? { env } : {}), ...(needs.length ? { needs } : {}) },
    timeoutMs: CLOUD_PHONE_BUILD_TIMEOUT_MS,
    label: "build and run on the cloud iPhone",
  };
}

const act = (steps: string[], label: string): Call => ({ action: "act", args: { steps }, timeoutMs: CLOUD_PHONE_CALL_TIMEOUT_MS, label });

/** A Simulator `.app` built elsewhere (`install --app`, `install-app`), uploaded and installed. */
function installAppCall(args: Args, app: string): Call {
  const needs = (flag(args, "--needs") ?? "").split(/[,\s]+/).filter(Boolean);
  return {
    action: "installApp",
    args: { appPath: path.resolve(app), ...(args.flags.has("--no-launch") ? { launch: false } : {}), ...(needs.length ? { needs } : {}) },
    timeoutMs: CLOUD_PHONE_BUILD_TIMEOUT_MS,
    label: "install the app on the cloud iPhone",
  };
}

/** `tap` (a point or an element) and `tap-element` (an element, whose label can be bare words). */
function tapCall(args: Args, verb: string): Call {
  const where = `daex apple ${verb} on the ${BRAND.CLOUD_NAME} iPhone`;
  const given = (names: readonly string[]): string[] => names.filter((name) => args.flags.has(name));
  const macOnly = given(TAP_MAC_FLAGS);
  if (macOnly.length) {
    throw new CliUsageError(`${where} can't use ${macOnly.join(" or ")} (a Mac simulator's). Name the element with --label "<text>", --id <accessibility id> or --text "<part of its text>", or tap a point.`);
  }
  const count = args.flags.get("--count");
  if (count !== undefined && Number(count) !== 1) throw new CliUsageError(`${where} taps once: --count ${String(count)} works on a Mac simulator only.`);

  const named = given(TAP_ELEMENT_FLAGS);
  if (named.length > 1) throw new CliUsageError(`${where} finds an element by one thing: pass only one of ${named.join(", ")}.`);
  let at: string;
  if (named.length || verb !== "tap") {
    const pointed = args.flags.has("--x") || args.flags.has("--y");
    if (pointed && verb !== "tap") throw new CliUsageError(`${where} taps an element, not a point. For a point: daex apple tap <x> <y>.`);
    if (pointed || (named.length && args.words.length)) {
      throw new CliUsageError(`${where} takes a point (<x> <y>, or --x and --y) or an element (--label "<text>", --id <accessibility id> or --text "<part of its text>"), not both.`);
    }
    at = named.length && TAP_TEXT_FLAGS.includes(named[0]!) ? quoted(String(args.flags.get(named[0]!))) : target(args, verb);
  } else {
    if (args.words.length > 2) throw new CliUsageError(`${where} takes one point, <x> <y>, not ${args.words.join(" ")}.`);
    at = point(args, verb);
  }

  const holds = given(TAP_HOLD_FLAGS);
  if (holds.length > 1) throw new CliUsageError(`daex apple ${verb}: pass only one of ${holds.join(", ")}.`);
  const holdFlag = holds[0];
  const hold = holdFlag ? Number(args.flags.get(holdFlag)) : 0;
  if (!Number.isFinite(hold) || hold < 0) throw new CliUsageError(`daex apple ${verb}: ${holdFlag} takes milliseconds.`);
  return act([hold > 0 ? `hold ${at} ${Math.min(10, Math.max(0.1, hold / 1000))}` : `tap ${at}`], "tap");
}

function swipeCall(args: Args, verb: string): Call {
  const direction = (args.words[0] ?? "").toLowerCase();
  if (!DIRECTIONS.has(direction)) throw new CliUsageError(`daex apple ${verb} <up|down|left|right> [--label "<on this element>"] on the ${BRAND.CLOUD_NAME} iPhone.`);
  const on = namesElement(args) ? ` ${target(args, verb)}` : "";
  return act([`${verb} ${direction}${on}`], verb);
}

function testsCall(args: Args): Call {
  const sub = flag(args, "--path");
  const scheme = flag(args, "--scheme");
  const only = flag(args, "--only");
  return { action: "runTests", args: { root: args.root(), ...(sub ? { path: sub } : {}), ...(scheme ? { scheme } : {}), ...(only ? { only } : {}) }, timeoutMs: CLOUD_PHONE_BUILD_TIMEOUT_MS, label: "tests" };
}

/** Each `daex apple` verb the cloud iPhone answers, as one `cloud_phone` call. The refusal lists these keys. */
/** `snapshot` / `look`: the screen's text and elements. */
function readScreenCall(args: Args): Call {
  const find = flag(args, "--find");
  return { action: "look", args: { ...(find ? { find } : {}), ...(args.flags.has("--full") ? { full: true } : {}) }, timeoutMs: CLOUD_PHONE_CALL_TIMEOUT_MS, label: "read the screen" };
}

const VERBS: Readonly<Record<string, (args: Args, verb: string) => Call>> = {
  tunnel: tunnelCall,
  expo: expoPreviewCall,
  "expo-preview": expoPreviewCall,
  "expo-status": (args) => ({
    action: "expoStatus", args: { root: args.root(), laneId: flag(args, "--lane") ?? process.env.ADE_LANE_ID?.trim() ?? null }, timeoutMs: 20_000, label: "cloud Expo previews",
    format: (value) => {
      const servers = Array.isArray(value.servers) ? value.servers.filter(isRecord) : [];
      return servers.length
        ? `${servers.map((server) => `Metro on local port ${server.port} · ${server.state}${server.phonePort ? ` · exp://127.0.0.1:${server.phonePort}` : ""}${server.needsPreview ? " · rerun daex expo preview after the phone port changed" : ""}`).join("\n")}\n${tunnelIdleNote(value)}\n`
        : "No cloud Expo previews here.\n";
    },
  }),
  "expo-stop": (args) => ({
    action: "expoStop", args: { root: args.root(), laneId: flag(args, "--lane") ?? process.env.ADE_LANE_ID?.trim() ?? null, all: args.flags.has("--all") }, timeoutMs: 30_000, label: "stop cloud Expo preview",
    format: (value) => Array.isArray(value.stopped) && value.stopped.length ? "Stopped Metro and the cloud iPhone tunnel.\n" : "No matching cloud Expo previews.\n",
  }),
  status: (args) => {
    const laneId = flag(args, "--lane") ?? process.env.ADE_LANE_ID?.trim() ?? null;
    let root: string | null = null;
    try {
      root = args.root() || null;
    } catch {
      root = null;
    }
    return {
      action: "getStatus",
      args: { ...(laneId ? { laneId } : {}), ...(root ? { root } : {}) },
      timeoutMs: 20_000,
      label: "cloud iPhone status",
    };
  },
  start: (args) => {
    const foreign = [...args.flags.keys()].filter((name) => !START_FLAGS.has(name));
    if (foreign.length || args.words.length) {
      const named = foreign.length ? foreign.join(", ") : args.words.join(" ");
      throw new CliToolError(`daex apple start on the ${BRAND.CLOUD_NAME} iPhone takes --device <model> only (${named} is a Mac simulator's). The models: ${MODELS_WORDS}. For any other simulator, use a Mac: daex devices use ios@<Mac>.`, { verb: "start" });
    }
    const device = flag(args, "--device");
    if (device !== null && !isCloudPhoneDevice(device)) {
      throw new CliToolError(`daex apple start --device takes one of the ${BRAND.CLOUD_NAME} iPhone's models: ${MODELS_WORDS}. For any other simulator, use a Mac: daex devices use ios@<Mac>.`, { verb: "start" });
    }
    // Old scripts pass --needs: still sent (the brain refuses a phone that lacks one), never a way to pick a phone.
    const needs = (flag(args, "--needs") ?? "").split(/[,\s]+/).filter(Boolean);
    const laneId = process.env.ADE_LANE_ID?.trim() || null;
    return { action: "start", args: { ...(device ? { device } : {}), ...(needs.length ? { needs } : {}), ...(laneId ? { laneId } : {}) }, timeoutMs: CLOUD_PHONE_CALL_TIMEOUT_MS, label: "start the cloud iPhone" };
  },
  stop: () => ({ action: "stop", args: {}, timeoutMs: 30_000, label: "stop the cloud iPhone" }),
  extend: (args) => {
    const raw = flag(args, "--minutes") ?? args.words[0];
    const minutes = raw === undefined ? undefined : Number(raw);
    if (minutes !== undefined && (!Number.isFinite(minutes) || minutes < 1 || minutes > CLOUD_PHONE_EXTEND_INCREMENT_MAX_MINUTES)) {
      throw new CliUsageError(`daex apple extend [--minutes 1..${CLOUD_PHONE_EXTEND_INCREMENT_MAX_MINUTES}] extends the active cloud iPhone session up to ${CLOUD_PHONE_EXTENDED_MAX_MINUTES / 60} hours.`);
    }
    const laneId = process.env.ADE_LANE_ID?.trim() || null;
    return {
      action: "extend",
      args: { ...(minutes !== undefined ? { minutes: Math.round(minutes) } : {}), ...(laneId ? { laneId } : {}) },
      timeoutMs: 20_000,
      label: "extend cloud iPhone session",
      format: (value) => {
        const until = typeof value.maxEndAt === "number" ? `${new Date(value.maxEndAt).toISOString().slice(0, 16).replace("T", " ")} UTC` : "the extended session limit";
        const mins = typeof value.extendedMinutes === "number" ? ` (+${value.extendedMinutes} min)` : "";
        return `Extended the ${BRAND.CLOUD_NAME} iPhone session${mins} until ${until}.\n`;
      },
    };
  },
  network: (args) => {
    const rawLimit = flag(args, "--limit");
    const limit = rawLimit !== null ? Number(rawLimit) : undefined;
    if (limit !== undefined && (!Number.isFinite(limit) || limit <= 0)) {
      throw new CliUsageError("--limit must be a positive number.");
    }
    const filter = flag(args, "--filter") ?? flag(args, "--grep");
    return {
      action: "networkRequests",
      args: { ...(limit !== undefined ? { limit: Math.round(limit) } : {}), ...(filter ? { filter } : {}) },
      timeoutMs: CLOUD_PHONE_CALL_TIMEOUT_MS,
      label: "network requests",
    };
  },
  "a11y-audit": () => ({
    action: "a11yAudit",
    args: {},
    timeoutMs: CLOUD_PHONE_CALL_TIMEOUT_MS,
    label: "accessibility audit",
  }),
  "a11y-settings": (args) => {
    const mode = (args.words[0] ?? "").toLowerCase();
    if (mode && mode !== "get" && mode !== "set" && mode !== "reset") {
      throw new CliUsageError("daex apple a11y-settings [get|set|reset] [--increase-contrast|--no-increase-contrast]");
    }
    const boldText = boolOption(args.flags, "--bold-text", "--no-bold-text");
    if (boldText !== undefined) {
      throw new CliUsageError("--bold-text is not supported on iOS simulators (Android 12+ only). Use --increase-contrast on iOS.");
    }
    const reduceMotion = boolOption(args.flags, "--reduce-motion", "--no-reduce-motion");
    if (reduceMotion !== undefined) {
      throw new CliUsageError("--reduce-motion is not available on an iOS simulator (Android/Chrome only). Use a Mac simulator's daex apple accessibility for reduced motion.");
    }
    if (args.flags.has("--display-size")) {
      throw new CliUsageError("--display-size is not available on an iOS simulator (Android only). Use daex apple content-size for Dynamic Type on iOS.");
    }
    const increaseContrast = boolOption(args.flags, "--increase-contrast", "--no-increase-contrast");
    const hasChanges = increaseContrast !== undefined;
    const action = mode || (hasChanges ? "set" : "get");
    return {
      action: "a11ySettings",
      args: {
        action,
        ...(increaseContrast !== undefined ? { increaseContrast } : {}),
      },
      timeoutMs: CLOUD_PHONE_CALL_TIMEOUT_MS,
      label: "accessibility settings",
    };
  },
  "device-state": (args) => {
    const mode = (args.words[0] ?? "").toLowerCase();
    if (mode !== "list" && mode !== "snapshot" && mode !== "diff" && mode !== "userdefaults" && mode !== "sqlite") {
      throw new CliUsageError("daex apple device-state <list|snapshot|diff|userdefaults|sqlite> [--snapshot <id>] [--plist <path>] [--key <key>] [--db <path>] [--sql <query>]");
    }
    const snapshotId = flag(args, "--snapshot") ?? (mode === "diff" ? args.words[1] : undefined);
    const plistPath = flag(args, "--plist") ?? (mode === "userdefaults" ? (flag(args, "--path") ?? args.words[1]) : undefined);
    const key = flag(args, "--key") ?? (mode === "userdefaults" ? args.words[2] : undefined);
    const dbPath = flag(args, "--db") ?? (mode === "sqlite" ? flag(args, "--path") : undefined);
    const sql = flag(args, "--sql") ?? flag(args, "--query") ?? (mode === "sqlite" ? args.words.slice(1).join(" ").trim() || undefined : undefined);
    if (mode === "diff" && !snapshotId) {
      throw new CliUsageError("daex apple device-state diff <snapshot-id> (from daex apple device-state snapshot)");
    }
    if (mode === "userdefaults" && !plistPath) {
      throw new CliUsageError("daex apple device-state userdefaults --plist <path> [--key <key>] (daex apple device-state list shows paths)");
    }
    if (mode === "sqlite" && (!dbPath || !sql)) {
      throw new CliUsageError("daex apple device-state sqlite --db <path> --sql <query> (daex apple device-state list shows paths)");
    }
    return {
      action: "deviceState",
      args: {
        action: mode,
        ...(snapshotId ? { snapshotId } : {}),
        ...(plistPath ? { plistPath } : {}),
        ...(key ? { key } : {}),
        ...(dbPath ? { dbPath } : {}),
        ...(sql ? { sql } : {}),
      },
      timeoutMs: CLOUD_PHONE_CALL_TIMEOUT_MS,
      label: `device state ${mode}`,
    };
  },
  snapshot: readScreenCall,
  // The phone's own word for the same read.
  look: readScreenCall,
  // Which app is in front: the screen text's first line names it.
  foreground: () => ({ action: "look", args: {}, timeoutMs: CLOUD_PHONE_CALL_TIMEOUT_MS, label: "the app in front", format: foregroundText }),
  "tap-element": tapCall,
  tap: tapCall,
  "long-press": (args, verb) => {
    const ms = Number(flag(args, "--duration-ms") ?? 1000);
    return act([`hold ${point(args, verb)} ${Math.min(10, Math.max(0.1, (Number.isFinite(ms) ? ms : 1000) / 1000))}`], "long press");
  },
  type: (args) => {
    const text = args.words.join(" ");
    if (!text) throw new CliUsageError("daex apple type \"<text>\" [--submit]");
    return act(args.flags.has("--submit") ? [`type ${quoted(text)}`, "key return"] : [`type ${quoted(text)}`], "type");
  },
  key: (args, verb) => {
    const word = (args.words[0] ?? "").toLowerCase();
    const modifiers = KEY_MODIFIERS.filter((name) => args.flags.has(name)).map((name) => name.slice(2));
    // A letter or digit goes only in a chord (`daex apple key k --cmd`).
    const key = KEY_STEPS[word] ?? (modifiers.length && /^[a-z0-9]$/.test(word) ? word : null);
    if (!key) {
      throw new CliToolError(`The ${BRAND.CLOUD_NAME} iPhone presses return, escape, delete, tab, space, up, down, left, right, home, end, pageup and pagedown, and with --cmd, --shift, --alt or --ctrl a chord (daex apple key k --cmd) where the phone does chords. Type text with daex apple type.`, { verb });
    }
    return act([`key ${[...modifiers, key].join("+")}`], "key");
  },
  pinch: (args, verb) => {
    // `pinch 2 --label "Map"` or `pinch 0.5 200 400`: above 1 zooms in, below 1 out.
    const [scaleWord, ...rest] = args.words;
    const scale = Number(scaleWord);
    if (!Number.isFinite(scale) || scale <= 0 || scale > 10) throw new CliUsageError("daex apple pinch <scale> [--label \"<element>\" | <x> <y>]: 2 zooms in, 0.5 out (a cloud iPhone that does multi-touch).");
    const at = namesElement(args) ? target(args, verb) : rest.length >= 2 || args.flags.has("--x") ? point({ ...args, words: rest }, verb) : null;
    if (!at) throw new CliUsageError("daex apple pinch <scale> --label \"<element>\" (or <x> <y> in points).");
    return act([`pinch ${at} ${scale}`], "pinch");
  },
  swipe: swipeCall,
  scroll: swipeCall,
  button: (args, verb) => {
    const which = (args.words[0] ?? "").toLowerCase();
    if (which !== "home") throw new CliToolError(`The ${BRAND.CLOUD_NAME} iPhone has the home button (daex apple button home).`, { verb });
    return act(["home"], "home");
  },
  "wait-for-element": (args, verb) => {
    const seconds = Math.min(30, Math.max(1, Math.round(Number(flag(args, "--timeout-ms") ?? 5000) / 1000) || 5));
    // `--exact`: the whole label or value, not a part of it, so a Fast Refresh
    // check does not pass on the old text ("Hello" inside "Hello world").
    return act([`wait ${target(args, verb)} ${seconds}${args.flags.has("--exact") ? " exact" : ""}`], "wait");
  },
  screenshot: (args) => {
    const out = flag(args, "--out");
    const caption = flag(args, "--caption");
    return {
      action: "screenshot",
      args: { ...proofOwners(), ...(out ? { outPath: path.resolve(out) } : {}), ...(caption ? { caption } : {}), ...(args.flags.has("--no-proof") ? { noProof: true } : {}) },
      timeoutMs: CLOUD_PHONE_CALL_TIMEOUT_MS,
      label: "screenshot",
    };
  },
  launch: launchCall,
  open: launchCall,
  // With no --app, `install` builds this checkout there, like `launch`.
  install: (args) => {
    const app = flag(args, "--app");
    return app ? installAppCall(args, app) : launchCall(args);
  },
  "install-app": (args) => {
    const app = flag(args, "--app");
    if (!app) throw new CliUsageError(`daex apple install-app --app <path to a Simulator .app> on the ${BRAND.CLOUD_NAME} iPhone.`);
    return installAppCall(args, app);
  },
  relaunch: (args) => relaunchCall(args, "relaunch"),
  // A compile check with no phone: the build alone, where builds run before the phone (status says).
  build: (args) => ({ action: "build", args: buildArgs(args), timeoutMs: CLOUD_PHONE_BUILD_TIMEOUT_MS, label: "build with no cloud iPhone" }),
  // A signed App Store build sent to App Store Connect (TestFlight), with no Mac and no phone: Release unless named.
  // `callFor` sends `release` through `releaseCall` (strict parse) before this table; listed for help and verb lists only.
  release: () => {
    throw new CliToolError("Internal error: apple release --machine cloud must go through its strict parser.", { verb: "release" });
  },
  "build-log": (args) => {
    const job = args.words[0];
    if (!job) throw new CliUsageError("daex apple build-log <build id> [--out <file>] [--grep <pattern>] (a failed build's answer names its id).");
    const out = flag(args, "--out");
    const grep = flag(args, "--grep");
    return { action: "buildLog", args: { job, ...(out ? { outPath: path.resolve(out) } : {}), ...(grep ? { grep } : {}) }, timeoutMs: CLOUD_PHONE_CALL_TIMEOUT_MS, label: "build log" };
  },
  // The Mac's own verbs for these, so one command works on both.
  appearance: (args) => {
    const mode = (args.words[0] ?? "").toLowerCase();
    if (mode !== "dark" && mode !== "light") throw new CliUsageError("daex apple appearance dark|light");
    return { action: "control", args: { action: "appearance", value: mode }, timeoutMs: CLOUD_PHONE_CALL_TIMEOUT_MS, label: "appearance" };
  },
  "content-size": (args) => {
    const size = args.words[0];
    if (!size) throw new CliUsageError("daex apple content-size <xs … xxxl, ax-m … ax-xxxl, or a scale from 0.5 to 2>");
    return { action: "control", args: { action: "text_size", value: size }, timeoutMs: CLOUD_PHONE_CALL_TIMEOUT_MS, label: "text size" };
  },
  uninstall: (args) => {
    const app = flag(args, "--bundle-id") ?? flag(args, "--app");
    if (!app) throw new CliUsageError("daex apple uninstall --bundle-id <id>");
    return { action: "control", args: { action: "uninstall", app }, timeoutMs: CLOUD_PHONE_CALL_TIMEOUT_MS, label: "uninstall" };
  },
  // The Mac's `fold` verb: closed, book or open (laptop and tent are hinge angles only a Mac's Duo takes).
  fold: (args, verb) => {
    const pose = (args.words[0] ?? "").toLowerCase();
    if (!(CLOUD_PHONE_FOLDS as readonly string[]).includes(pose)) {
      throw new CliToolError(`daex apple fold on the ${BRAND.CLOUD_NAME} iPhone Duo takes ${CLOUD_PHONE_FOLDS.join(", ")}${pose ? ` (${pose} and hinge angles are a Mac simulator's: daex devices use ios@<Mac>)` : ""}. Some cloud iPhone Duos fold only closed and open.`, { verb });
    }
    return { action: "control", args: { action: "fold", value: pose }, timeoutMs: CLOUD_PHONE_CALL_TIMEOUT_MS, label: `fold ${pose}` };
  },
  // Which screen of a Duo is in use, from the status (never starts a phone).
  posture: () => ({ action: "getStatus", args: {}, timeoutMs: 20_000, label: "posture", format: postureText }),
  terminate: (args) => {
    const app = flag(args, "--bundle-id");
    return { action: "control", args: { action: "terminate", ...(app ? { app } : {}) }, timeoutMs: CLOUD_PHONE_CALL_TIMEOUT_MS, label: "terminate" };
  },
  "open-url": (args) => {
    const url = args.words[0] ?? flag(args, "--url");
    if (!url) throw new CliUsageError("daex apple open-url <url or deep link>");
    return { action: "control", args: { action: "open_url", value: url }, timeoutMs: CLOUD_PHONE_CALL_TIMEOUT_MS, label: "open a link" };
  },
  logs: (args) => {
    const app = flag(args, "--bundle-id") ?? flag(args, "--app");
    const since = flag(args, "--since");
    const grep = flag(args, "--grep");
    const waitFor = flag(args, "--wait-for");
    return {
      action: "logs",
      args: { ...(app ? { app } : {}), ...(since ? { since } : {}), ...(grep ? { grep } : {}), ...(waitFor ? { waitFor } : {}), ...(args.flags.has("--crashes") ? { crashes: true } : {}) },
      timeoutMs: CLOUD_PHONE_CALL_TIMEOUT_MS,
      label: "logs",
    };
  },
  record: (args) => {
    const action = (args.words[0] ?? "").toLowerCase();
    if (action !== "start" && action !== "stop") throw new CliUsageError(`daex apple record start|stop on the ${BRAND.CLOUD_NAME} iPhone (stop answers a link to the MP4).`);
    const caption = flag(args, "--caption");
    return {
      action: "record",
      args: { action, ...proofOwners(), ...(caption ? { caption } : {}), ...(args.flags.has("--no-proof") ? { noProof: true } : {}) },
      timeoutMs: CLOUD_PHONE_CALL_TIMEOUT_MS,
      label: `record ${action}`,
    };
  },
  test: testsCall,
  tests: testsCall,
  perf: (args) => {
    const seconds = Number(flag(args, "--seconds"));
    return { action: "perf", args: Number.isFinite(seconds) && seconds > 0 ? { seconds } : {}, timeoutMs: CLOUD_PHONE_CALL_TIMEOUT_MS, label: "performance" };
  },
  act: (args) => {
    const steps = args.words.filter((step) => step.trim());
    if (!steps.length) throw new CliUsageError("daex apple act \"<step>\" [\"<step>\" …], e.g. daex apple act 'fill #email a@b.c' 'tap \"Sign In\"' 'wait \"Welcome\" 10'");
    return act(steps, "act");
  },
  control: (args) => {
    const action = args.words[0];
    if (!action) throw new CliUsageError("daex apple control <action> [value] [--app <bundle id>]: launch, terminate, uninstall, open_url, grant, revoke, location, push, appearance, locale, timezone, text_size, status_bar, storekit, shake, orientation, save_state, restore_state (daex apple status says which this phone does).");
    const rawValue = flag(args, "--value") ?? (args.words.length > 1 ? args.words.slice(1).join(" ") : undefined);
    // Resolve local .storekit file paths relative to the caller's cwd (not the desktop daemon's), keeping status commands and UUID file IDs intact.
    const isStorekitReserved = (text: string): boolean => /^(?:status|get|clear|reset|delete|disable|off|none)$/i.test(text)
      || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text);
    const isStorekitFile = action === "storekit" && Boolean(rawValue) && !isStorekitReserved(rawValue!.trim());
    const value = isStorekitFile
      ? path.resolve(rawValue!.trim())
      : rawValue;
    const app = flag(args, "--app") ?? flag(args, "--bundle-id");
    // A state save or restore waits up to 10 minutes on the phone, past a call's limit.
    const long = action === "save_state" || action === "restore_state" || action === "delete_state";
    return {
      action: "control",
      args: {
        action,
        ...(value !== undefined ? { value } : {}),
        ...(isStorekitFile ? { root: process.cwd() } : {}),
        ...(app ? { app } : {}),
      },
      timeoutMs: long ? CLOUD_PHONE_BUILD_TIMEOUT_MS : CLOUD_PHONE_CALL_TIMEOUT_MS,
      label: `control ${action}`,
    };
  },
  // The phone's apps, their data and sign-ins, kept for the next phone (a restore restarts it, about a minute).
  state: (args) => {
    const [mode, name] = args.words;
    if (mode === "list") return { action: "control", args: { action: "list_states" }, timeoutMs: CLOUD_PHONE_CALL_TIMEOUT_MS, label: "state list" };
    const actions: Record<string, string> = { save: "save_state", restore: "restore_state", delete: "delete_state" };
    if (!mode || !actions[mode] || !name) {
      throw new CliUsageError("daex apple state save <name> | restore <name> | delete <name> | list: keep the phone's apps, their data and sign-ins for a later phone (a save takes about 5 minutes, a restore about 1), put them back, remove one, or list them.");
    }
    // A save is a snapshot of the whole phone (a few minutes): it gets a build's wait.
    return { action: "control", args: { action: actions[mode], value: name }, timeoutMs: CLOUD_PHONE_BUILD_TIMEOUT_MS, label: `state ${mode} ${name}` };
  },
};

/** `show` never gets here: `runCli` opens the chat's tools pane on this machine, which shows the chat's device. */
const SHOW_VERB = "show";

/** `posture`: a live Duo's fold and the screen it uses. */
function postureText(value: Record<string, unknown>): string {
  const phone = isRecord(value.phone) && value.phone.state !== "ended" ? value.phone : null;
  if (!phone) return `No ${BRAND.CLOUD_NAME} iPhone is running. daex apple start --device iphone-duo starts a Duo (it boots closed).\n`;
  const fold = asString(value.fold);
  if (!fold) return `This ${BRAND.CLOUD_NAME} iPhone is ${asString(phone.device) ?? "an iPhone"}, which doesn't fold (daex apple start --device iphone-duo is the foldable one).\n`;
  return `${foldWords(fold)}\n`;
}

/** "closed: the outer screen is in use", as this machine last folded it. */
function foldWords(fold: string): string {
  return `iPhone Duo ${fold}: the ${fold === "closed" ? "outer" : "inner"} screen is in use (as this machine last folded it; a fold from the viewer or another machine shows after the next daex apple fold).`;
}

/** `foreground`: the app `look`'s first line names. */
function foregroundText(value: Record<string, unknown>): string {
  const first = (asString(value.text) ?? "").split("\n").find((line) => line.trim()) ?? "";
  const app = /^app "([^"]+)"/.exec(first)?.[1] ?? null;
  return app ? `${app} is in front.\n` : `In front: ${first || "nothing could be read"}\n`;
}

/**
 * What this cloud iPhone (or with none running, a new one) can and can't do
 * beyond the basics, in words. A start does not pick a phone by them (the
 * server's order does), so nothing here promises one that can.
 */
export function cloudPhoneAbilityLines(value: { abilities?: unknown; lacks?: unknown; onRequest?: unknown; paidOnly?: unknown }, running: boolean): string {
  if (!Array.isArray(value.abilities)) return ""; // an older account server says nothing about abilities
  const can = cloudPhoneAbilitiesOf(value.abilities);
  const words = (list: readonly (typeof CLOUD_PHONE_ABILITIES)[number][]) => list.map((ability) => (CLOUD_PHONE_ABILITY_WORDS[ability] === ability ? ability : `${CLOUD_PHONE_ABILITY_WORDS[ability]} (${ability})`)).join("; ");
  // With none running: what a start that needs it gets on this plan (it goes to a phone that can), and what only a paid plan's does.
  const onRequest = !running && Array.isArray(value.onRequest) ? cloudPhoneAbilitiesOf(value.onRequest).filter((ability) => !can.includes(ability)) : [];
  const paidOnly = !running && Array.isArray(value.paidOnly) ? cloudPhoneAbilitiesOf(value.paidOnly).filter((ability) => !can.includes(ability) && !onRequest.includes(ability)) : [];
  const cannot = (Array.isArray(value.lacks) ? cloudPhoneAbilitiesOf(value.lacks) : CLOUD_PHONE_ABILITIES.filter((ability) => !can.includes(ability)))
    .filter((ability) => !onRequest.includes(ability) && !paidOnly.includes(ability));
  const subject = running ? "This cloud iPhone" : "A new cloud iPhone";
  return [
    can.length ? `${subject} can also: ${words(can)}\n` : "",
    onRequest.length ? `When a command needs it, a new cloud iPhone can: ${words(onRequest)} (it starts on a phone that can; that phone can't do some of the above, and one already running is never swapped: daex apple stop first)\n` : "",
    paidOnly.length ? `Only a paid plan's cloud iPhone can: ${words(paidOnly)} (on Free a command that needs it is refused with what to try instead)\n` : "",
    cannot.length ? `${subject} can't: ${words(cannot)}\n` : "",
  ].join("");
}

/** How a phone of `recent` ended, as a person reads it. */
const ENDED_WORDS: Readonly<Record<string, string>> = {
  stopped: "stopped",
  stop_at: "stopped: the credits ran out",
  idle: `stopped by itself: no input for its idle time (${CLOUD_PHONE_IDLE_MINUTES} minutes, 5 on some phones)`,
  on_its_own: `stopped by itself (no input for its idle time, or its time limit)`,
  time_limit: "stopped by itself: its time limit",
  gone: "ended",
  phone_server_exited: "ended: its own server stopped working (not a fault of the app)",
};

const clock = (ms: unknown): string => (typeof ms === "number" ? new Date(ms).toISOString().slice(0, 16).replace("T", " ") : "?");

/** What the calling chat's phones used this period, in the server's count. */
function chatUseLine(use: unknown): string {
  if (!isRecord(use) || typeof use.minutes !== "number" || typeof use.phones !== "number") return "";
  // Some of the chat's phones are older than the ones the server lists: the minutes are a floor.
  const atLeast = use.partial === true ? "at least " : "";
  return `This chat's cloud iPhones used ${atLeast}${use.minutes} min this period (${use.phones} phone${use.phones === 1 ? "" : "s"}${atLeast ? " the server still lists" : ""}).\n`;
}

/** Today's UTC usage and active daily spend cap (when configured), for `--text` status output. */
function usageTodayLine(value: Record<string, unknown>): string {
  const today = isRecord(value.usageTodayUtc) ? value.usageTodayUtc : null;
  const seconds = typeof today?.seconds === "number" && Number.isFinite(today.seconds) && today.seconds >= 0 ? today.seconds : null;
  const committedSeconds = typeof today?.committedSeconds === "number" && Number.isFinite(today.committedSeconds) && today.committedSeconds >= 0
    ? today.committedSeconds
    : null;
  const toTenths = (sec: number): number => (sec > 0 ? Math.max(0.1, Math.floor(sec / 6) / 10) : 0);
  const minutes = typeof today?.minutes === "number" && Number.isFinite(today.minutes) && today.minutes >= 0
    ? today.minutes
    : seconds !== null ? toTenths(seconds) : null;
  const capKnown = Object.prototype.hasOwnProperty.call(value, "dailyCapMinutes");
  const cap = typeof value.dailyCapMinutes === "number" && Number.isFinite(value.dailyCapMinutes) && value.dailyCapMinutes > 0
    ? value.dailyCapMinutes
    : null;
  if (minutes === null && cap === null) return "";
  if (minutes !== null && cap !== null) {
    const effectiveCommittedSec = committedSeconds !== null
      ? Math.max(committedSeconds, seconds ?? Math.round(minutes * 60))
      : (seconds ?? Math.round(minutes * 60));
    const remainingSec = Math.max(0, cap * 60 - effectiveCommittedSec);
    const remaining = Math.round((remainingSec / 60) * 10) / 10;
    const committedMin = committedSeconds !== null && committedSeconds > (seconds ?? Math.round(minutes * 60))
      ? Math.round((committedSeconds / 60) * 10) / 10
      : null;
    const tail = remainingSec <= 0
      ? (committedMin !== null ? `${committedMin} min committed; daily cap reached` : "daily cap reached")
      : (committedMin !== null ? `${committedMin} min committed; ${remaining} min left under daily cap` : `${remaining} min left under daily cap`);
    return `Today (UTC): ${minutes} / ${cap} min used (${tail}).\n`;
  }
  if (minutes !== null) {
    // Only say "(no daily cap)" when the brain explicitly reported `dailyCapMinutes: null`;
    // when omitted/unknown (e.g. cap read failed or older brain), omit the cap claim.
    return capKnown && value.dailyCapMinutes === null
      ? `Today (UTC): ${minutes} min used (no daily cap).\n`
      : `Today (UTC): ${minutes} min used.\n`;
  }
  return `Daily cap: ${cap} min/day (UTC).\n`;
}

/**
 * What builds use, before any minute is spent: each cloud iPhone a build may
 * land on (the live one, or the next one's route in order), its Xcode and
 * SDK, whether it builds before a phone starts, and a tool its hosts lack.
 */
function toolchainLines(toolchains: unknown, live: boolean): string {
  if (!Array.isArray(toolchains) || !toolchains.length) return "";
  const listed = toolchains.filter(isRecord);
  const lacksNeed = (toolchain: Record<string, unknown>, need: string): boolean => Array.isArray(toolchain.lacks) && toolchain.lacks.includes(need);
  const lacksMetal = (toolchain: Record<string, unknown>): boolean => lacksNeed(toolchain, "metal");
  // Where builds go, as the server routes them: the first one, or for Metal shaders the first not found without the toolchain.
  const metalBuilder = live ? 0 : Math.max(0, listed.findIndex((toolchain) => !lacksMetal(toolchain)));
  const lines = listed.map((toolchain, index) => {
    const check = index === 0 ? "; daex apple build checks a compile with no phone" : index === metalBuilder ? "; daex apple build checks a Metal project's compile with no phone" : "";
    const where = toolchain.buildsBeforePhone === true
      ? `builds before the phone starts (a failed build uses no phone minutes${check})`
      : `builds on the phone itself, with the phone up and counting${index === 0 ? " (so daex apple build can't check a compile without it; daex apple launch builds and runs it there)" : ""}`;
    const lacks = `${lacksMetal(toolchain)
      ? "; found without Apple's Metal Toolchain in the last day (a project with Metal shaders goes to the next one, on a paid plan)"
      : ""}${lacksNeed(toolchain, "expo") ? "; builds no Expo apps (an Expo app goes to the next one, on a paid plan)" : ""}`;
    const which = live ? "This cloud iPhone" : index === 0 ? "A new cloud iPhone" : index === metalBuilder ? "If that one is busy, and for Metal shaders" : "If that one is busy";
    return `  ${which}: Xcode ${asString(toolchain.xcode) ?? "?"} (${asString(toolchain.sdk) ?? "?"} SDK), ${where}${lacks}`;
  });
  return `builds:\n${lines.join("\n")}\n`;
}

/** `recent` of a status: one line per phone this period, newest first. */
function recentLines(recent: unknown): string {
  if (!Array.isArray(recent) || !recent.length) return "";
  const lines = recent.filter(isRecord).map((use) => {
    const ended = asString(use.ended);
    const how = ended ? (ENDED_WORDS[ended] ?? `ended (${ended})`) : "running now";
    const span = `${clock(use.startedAt)}${typeof use.endedAt === "number" ? ` to ${clock(use.endedAt).slice(11)}` : ""} UTC`;
    // The seconds its charge counts, as minutes down to the tenth; a server from before sends whole minutes only.
    const minutes = typeof use.seconds === "number" ? (use.seconds > 0 ? Math.max(0.1, Math.floor(use.seconds / 6) / 10) : 0) : use.minutes;
    // A tester's phones say which kind ran them (the server sends `provider` to no one else); never a vendor's name.
    const provider = use.provider === "nomac" ? " · kind A" : use.provider === "revyl" ? " · kind B" : "";
    return `  ${span} · ${minutes} min · ${how}${provider}`;
  });
  return `This period's phones (newest first; a phone counts until it stops, its last idle minutes too):\n${lines.join("\n")}\n`;
}

const SLOT_ACTIONS: ReadonlySet<string> = new Set([
  "getStatus", "start", "stop", "extend", "tunnelStart", "tunnelStatus", "tunnelStop", "expoPreview", "expoStatus", "expoStop", "build",
  "look", "act", "screenshot", "launch", "installApp", "control", "logs", "record",
  "runTests", "perf", "networkRequests", "a11yAudit", "a11ySettings", "deviceState",
]);

/** The flags each cloud `expo` verb takes: anything else is a usage error (exit 2) before a phone starts. */
const CLOUD_EXPO_PREVIEW_STRICT: StrictFlagSpec & { positional: "one" | "none" } = {
  values: { "--path": "path", "--app-dir": "path", "--port": "port", "--lane": "lane", "--slot": "slot", "--needs": "needs" },
  // The phone and install flags are taken here and refused with their own reason by `expoPreviewCall`.
  booleans: {
    "--expo-go": "expoGo", "--build": "build", "--dev-build": "build", "--install": "install",
    "--phone": "phone", "--physical": "phone", "--on-phone": "phone", "--here": "here",
  },
  positional: "one",
};
const CLOUD_EXPO_STRICT: Readonly<Record<string, StrictFlagSpec & { positional: "one" | "none" }>> = {
  expo: CLOUD_EXPO_PREVIEW_STRICT,
  "expo-preview": CLOUD_EXPO_PREVIEW_STRICT,
  "expo-status": { values: { "--lane": "lane", "--slot": "slot" }, booleans: {}, positional: "none" },
  "expo-stop": { values: { "--lane": "lane", "--slot": "slot" }, booleans: { "--all": "all" }, positional: "none" },
};

/** `apple test --machine cloud`: a typo (`--onyl`) must stop here (exit 2), never run the whole suite on a paid phone. */
const CLOUD_TEST_STRICT: StrictFlagSpec & { positional: "one" | "none" } = {
  values: {
    "--path": "path", "--scheme": "scheme", "--only": "only", "--lane": "lane", "--slot": "slot",
    "--project-root": "projectRoot", "--root": "projectRoot",
  },
  booleans: { "--here": "here" },
  positional: "none",
};

/** `apple release --machine cloud`: a signed App Store build sent to App Store Connect, with no Mac and no phone. */
function releaseCall(tokens: readonly string[], root: () => string): Call {
  const { path: sub, ...rest } = parseCloudAppleReleaseFlags(tokens, {
    createUsageError: (message) => new CliUsageError(message),
    ownLaneId: process.env.ADE_LANE_ID?.trim() || null,
  });
  return {
    action: "release",
    args: { root: root(), ...(sub ? { path: sub } : {}), ...rest },
    timeoutMs: CLOUD_PHONE_BUILD_TIMEOUT_MS,
    label: "signed App Store release",
  };
}

/** One `daex apple` verb as a `cloud_phone` call. */
export function cloudAppleCall(verb: string, tokens: string[], root: () => string): Call {
  const handler = Object.hasOwn(VERBS, verb) ? VERBS[verb] : undefined;
  if (!handler) {
    throw new CliToolError(
      `daex apple ${verb} isn't on the ${BRAND.CLOUD_NAME} iPhone. It takes: ${[...Object.keys(VERBS), SHOW_VERB].join(", ")}. daex devices use ios@here (or a Mac) for the rest.`,
      { verb },
    );
  }
  // A release publishes: its own strict parser, so a typo never becomes an upload.
  if (verb === "release") return releaseCall(tokens, root);
  // `expo preview|status|stop` refuse a typo here too, as on a Mac (`--instal` ran before).
  if (verb === "test" || verb === "tests") {
    parseStrictFlags("apple test --machine cloud", tokens, CLOUD_TEST_STRICT, {
      createUsageError: (message) => new CliUsageError(message),
      positional: "none",
      helpTopic: "apple",
    });
  }
  const expoSpec = Object.hasOwn(CLOUD_EXPO_STRICT, verb) ? CLOUD_EXPO_STRICT[verb]! : null;
  if (expoSpec) {
    parseStrictFlags(`expo ${verb === "expo" || verb === "expo-preview" ? "preview" : verb.replace(/^expo-/, "")} --machine cloud`, tokens, expoSpec, {
      createUsageError: (message) => new CliUsageError(message),
      positional: expoSpec.positional,
      helpTopic: "expo",
    });
  }
  const parsedArgs = TAP_VERBS.has(verb) ? readArgs(tapTokens(verb, tokens), TAP_VALUE_FLAGS, root) : readArgs(tokens, VALUE_FLAG_SET, root);
  const slot = slotFromArgs(parsedArgs);
  const call = handler(parsedArgs, verb);
  if (slot && SLOT_ACTIONS.has(call.action)) {
    return { ...call, args: { ...call.args, slot } };
  }
  return call;
}

function textOf(call: Call, value: unknown): string {
  const action = call.action;
  if (!isRecord(value)) return `${String(value ?? "")}\n`;
  if (call.format) return call.format(value);
  if (action === "getStatus") {
    const minutes = isRecord(value.minutes) ? ` · credits for about ${value.minutes.left} min left this period` : "";
    const idle = `${cloudPhoneIdleMinutesOf(isRecord(value.phone) ? value.phone as { idleSeconds?: number } : null)} minutes`;
    const fold = asString(value.fold);
    const live = isRecord(value.phone) && value.phone.state !== "ended";
    const phone = isRecord(value.phone) && live
      ? asString(value.phone.state) === "starting" && typeof value.phone.queueUntil === "number"
        ? `phone: queued (${asString(value.phone.device)}). Waiting for capacity; no minutes are counted until it is ready.`
        : `phone: ${asString(value.phone.state)} (${asString(value.phone.device)}).${fold ? ` ${foldWords(fold)}` : ""} It counts minutes until it stops: daex apple stop when done, or it stops by itself after ${idle} with no input (those ${idle} count too).`
      : `phone: off. Any daex apple command starts it, reads like snapshot too, and it counts minutes from then until it stops.${asString(value.lastStoppedWhy) ? `\nlast phone ended: ${asString(value.lastStoppedWhy)}.` : ""}`;
    // A build running now: how long, what it last said, and its full log (so a long build reads as working).
    const build = isRecord(value.build)
      ? `build: ${asString(value.build.tool) ?? "build"} running ${Math.max(1, Math.round(Number(value.build.seconds ?? 0) / 60))} min${asString(value.build.line) ? ` · ${asString(value.build.line)}` : ""}${asString(value.build.logLink) ? `\n  full log (2 hours): ${asString(value.build.logLink)}` : ""}\n`
      : "";
    return value.access === "on"
      ? `${BRAND.CLOUD_NAME} iPhone · on${minutes}\n${phone}\n${build}${usageTodayLine(value)}${chatUseLine(value.chatUse)}${recentLines(value.recent)}${toolchainLines(value.toolchains, live)}${cloudPhoneAbilityLines(value, live)}`
      : `${BRAND.CLOUD_NAME} iPhone · ${asString(value.reason) ?? "not available"}\n`;
  }
  if (action === "screenshot") {
    // Some cloud phones answer no link (the file is the screenshot): no line for one.
    const link = asString(value.link);
    return `Saved ${asString(value.path)} (${value.bytes} bytes).${link ? ` Link for 7 days: ${link}` : ""}\n`;
  }
  if (action === "start") {
    const phone = isRecord(value.phone) ? value.phone : null;
    const minutes = isRecord(value.minutes) ? ` · credits for about ${value.minutes.left} min left this period` : "";
    const duo = asString(phone?.device) === "iphone-duo"
      ? "It is an iPhone Duo and boots closed, on its outer screen: daex apple fold open uses the inner one (fold book half open, on a phone that does it), daex apple fold closed goes back; read the screen again after a fold, its size changes.\n"
      : "";
    return `${BRAND.CLOUD_NAME} iPhone ${asString(phone?.state) ?? "ready"} (${asString(phone?.device) ?? "iphone"})${minutes}\n`
      + duo
      + cloudPhoneAbilityLines({ abilities: value.abilities }, true)
      + `It counts minutes until it stops. Run daex apple stop when you are done: by itself it stops only after ${cloudPhoneIdleMinutesOf(phone as { idleSeconds?: number } | null)} minutes with no command or input (those minutes count too), or at its session time limit (up to ${CLOUD_PHONE_MAX_MINUTES / 60} hours). The next command starts a new one.\n`;
  }
  if (action === "stop") return `${value.stopped ? `Stopped the ${BRAND.CLOUD_NAME} iPhone.` : `The ${BRAND.CLOUD_NAME} iPhone was not running.`}\n${chatUseLine(value.chatUse)}`;
  // A recording saved on the brain's machine (Revyl's has no download link): say where.
  const saved = action === "record" ? asString(value.path) : null;
  const text = `${asString(value.text) ?? ""}${saved ? `\nSaved ${saved}` : ""}`;
  const notice = asString(value.stopNotice);
  return `${text}${text.endsWith("\n") ? "" : "\n"}${notice ? `! ${notice}\n` : ""}`;
}

/**
 * The folder a cloud build uploads. A project named for this command
 * (`--project-root`, `--workspace-root`, an account project; `runCli` applied
 * them) wins; otherwise the git checkout the command runs in, so an agent that
 * is in its app's folder builds that app; else the resolved workspace.
 */
function buildRoot(options: GlobalOptions): string {
  if (options.projectRoot || options.workspaceRoot) return resolveRoots(options).workspaceRoot;
  try {
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: process.cwd(), encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (top) return path.resolve(top);
  } catch {
    // Not in a git checkout: the resolved workspace below.
  }
  return resolveRoots(options).workspaceRoot;
}

/** The root flags a Mac's `daex apple` reads after its verb, as the global flag each one is. */
const ROOT_FLAGS: Readonly<Record<string, "--project-root" | "--workspace-root">> = {
  "--project-root": "--project-root",
  "--root": "--project-root",
  "--workspace-root": "--workspace-root",
};

/**
 * `--project-root <dir>` (or `--root`, `--workspace-root`) after the verb of
 * a cloud `daex apple` command, as a Mac's `daex apple` takes it: taken out of
 * the verb's arguments and handed back (`roots`) to apply as the global flag,
 * so `daex apple launch --machine cloud --project-root <dir>` builds that
 * folder, as it does with the flag before `apple`. A verb's own flag value
 * (`--label --root`) and everything after `--` stay as they are.
 */
export function takeCloudRootFlags(command: readonly string[]): { command: string[]; roots: Array<["--project-root" | "--workspace-root", string]> } {
  const end = command.indexOf("--");
  const head = end >= 0 ? command.slice(0, end) : [...command];
  const kept: string[] = [];
  const roots: Array<["--project-root" | "--workspace-root", string]> = [];
  for (let index = 0; index < head.length; index += 1) {
    const token = head[index]!;
    const eq = token.startsWith("--") ? token.indexOf("=") : -1;
    const named = eq > 0 ? ROOT_FLAGS[token.slice(0, eq)] : Object.hasOwn(ROOT_FLAGS, token) ? ROOT_FLAGS[token] : undefined;
    if (named) {
      // As before `apple`: a root flag with no value is refused, never read as this folder.
      const value = eq > 0 ? token.slice(eq + 1) : head[index + 1];
      if (!value?.trim() || (eq < 0 && value.startsWith("--"))) throw new CliUsageError(`${eq > 0 ? token.slice(0, eq) : token} needs a folder.`);
      roots.push([named, value]);
      if (eq < 0) index += 1;
    } else if (VALUE_FLAG_SET.has(token) && index + 1 < head.length) {
      kept.push(token, head[index + 1]!);
      index += 1;
    } else {
      kept.push(token);
    }
  }
  return { command: [...kept, ...(end >= 0 ? command.slice(end) : [])], roots };
}

/**
 * Runs one `daex apple` command on the cloud iPhone. `command` starts with the
 * verb (the `daex apple` primary already taken off).
 */
export async function runCloudIphoneCommand(parsed: ParsedCli, command: string[]): Promise<{ output: string; exitCode: number }> {
  const options: GlobalOptions = { ...parsed.options, machine: null, allMachines: false, machineProject: null, machineWorkCopy: null };
  const verb = (command[0] ?? "status").toLowerCase();
  const call = cloudAppleCall(verb, command.slice(1), () => buildRoot(parsed.options));
  // A brain from before saved states sends them on as plain controls, after starting a phone
  // that then refuses them: asked first with a status read, which never starts one.
  const controlAction = call.action === "control" ? asString(call.args.action) : null;
  if (controlAction && (CLOUD_PHONE_STATE_ACTIONS as readonly string[]).includes(controlAction)) {
    // Unread (a dropped link, a slow brain): refused too, since sending it could start a phone an older brain can't use.
    const status = await readCloudPhoneStatus(parsed).catch((error: unknown) => {
      if (error instanceof CliUsageError) throw error;
      return null;
    });
    if (!isRecord(status)) {
      throw new CliToolError(`Couldn't check this computer's ${BRAND.NAME}, so no phone was started. Try again.`, { verb });
    }
    if (status.access === "on" && !brainKnowsControl(status, controlAction)) {
      throw new CliToolError(`This computer runs an older ${BRAND.NAME} that can't keep cloud iPhone states, so no phone was started. Update ${BRAND.NAME}, then try again.`, { verb });
    }
  }
  if (call.action === "release") {
    // The cloud signs with the default App Store Connect key: refuse when this project is bound to another team.
    // A usage refusal (a plain folder, a bad flag) is the answer; any other read failure is "unconfirmed".
    const ascStatus = await readAppStoreConnectStatus(parsed).catch((error: unknown) => {
      if (error instanceof CliUsageError) throw error;
      return null;
    });
    const releaseRoot = asString(call.args.root) ?? buildRoot(parsed.options);
    const projectKeys = await resolveProjectKeysForRoot(releaseRoot);
    if (call.args.dryRun === true) {
      // Read here; nothing is built or sent to the cloud.
      const app = await detectAppleAppFact({ rootPath: releaseRoot, explicitSubpath: asString(call.args.path) }).catch(() => null);
      const lookup = await cloudReleaseAppRecord({
        ascStatus,
        projectKeys,
        releaseRoot,
        bundleId: asString(call.args.bundleId) ?? app?.bundleIdentifier ?? null,
      });
      const result = cloudReleaseDryRunResult({
        appRecord: lookup,
        expoAppleTeamId: readExpoAppleTeamId(app?.root ?? null),
        expoTeamElsewhere: expoTeamSetElsewhere(app?.root ?? null),
        ascStatus,
        projectKeys,
        app,
        bundleIdFlag: asString(call.args.bundleId),
        teamIdFlag: asString(call.args.team),
        buildNumberFlag: asString(call.args.buildNumber),
        schemeFlag: asString(call.args.scheme),
        configurationFlag: asString(call.args.configuration),
        xcodeFlag: asString(call.args.xcode),
      });
      return {
        output: options.text ? `${formatAppleReleaseText(result)}\n` : formatOutput(result, options, undefined),
        exitCode: result.ok === true ? 0 : 1,
      };
    }
    const refusal = cloudReleaseTeamRefusal(ascStatus, projectKeys);
    if (refusal) throw new CliToolError(refusal, { verb });
  }
  const plan: CliPlan & { kind: "execute" } = {
    kind: "execute",
    label: `daex apple ${verb} (${BRAND.CLOUD_NAME} iPhone)`,
    steps: [actionStep("result", "cloud_phone", call.action, call.args)],
    needsLiveRuntime: `the ${BRAND.CLOUD_NAME} iPhone`,
    shapeResult: (values) => values.result,
  };
  const value = unwrapActionEnvelope(await executePlan(plan, { ...options, timeoutMs: Math.max(options.timeoutMs, call.timeoutMs) }));
  // The brain files screenshots and recordings to the proof drawer itself, owned by this chat and lane.
  const filed = isRecord(value) && typeof value.artifactId === "string"
    ? `Filed in the proof drawer (${value.artifactId}).\ncite: ${proofCitationMarkdown(value.artifactId, call.action === "record" ? `${BRAND.CLOUD_NAME} iPhone recording` : `${BRAND.CLOUD_NAME} iPhone screenshot`)}`
    : null;
  const failed = isRecord(value) && value.failed === true;
  if (!options.text) return { output: formatOutput(value, options, undefined), exitCode: failed ? 1 : 0 };
  return { output: `${textOf(call, value)}${filed ? `${filed}\n` : ""}`, exitCode: failed ? 1 : 0 };
}

/**
 * Apple's read-only answer for the bundle ID a cloud release would upload:
 * asked with the key the cloud signs with (the account default), read on
 * this computer the way `daex asc` reads it. Null when it can't be asked
 * (no valid bundle ID, or the team can't be confirmed; those lines say so).
 */
async function cloudReleaseAppRecord(input: {
  ascStatus: unknown;
  projectKeys: readonly string[];
  releaseRoot: string;
  bundleId: string | null;
}): Promise<AscAppRecordLookup | null> {
  if (!input.bundleId || !CLOUD_RELEASE_ARGS.bundleId.pattern.test(input.bundleId)) return null;
  if (cloudReleaseTeamRefusal(input.ascStatus, input.projectKeys)) return null;
  const teams = isRecord(input.ascStatus) && Array.isArray(input.ascStatus.teams) ? input.ascStatus.teams as Array<Record<string, unknown>> : [];
  const defaultTeam = teams.find((team) => team.isDefault === true) ?? teams[0];
  const keyId = typeof defaultTeam?.keyId === "string" && defaultTeam.keyId.trim() ? defaultTeam.keyId.trim() : null;
  let here: ReturnType<typeof import("./cliAsc").readAscCredentialForCheck>;
  try {
    // Loaded here: the key reader pulls in the account stores, which nothing else in this module needs.
    const { readAscCredentialForCheck } = await import("./cliAsc");
    here = readAscCredentialForCheck({ teamSelector: keyId, projectRoot: input.releaseRoot });
  } catch {
    return { state: "unchecked", reason: "this computer couldn't read the App Store Connect key", keyRefused: false };
  }
  if (here.state !== "ready") {
    return { state: "unchecked", reason: "the App Store Connect key isn't readable on this computer", keyRefused: false };
  }
  // The cloud signs with the account's key: one saved on this computer only never reaches it.
  if (here.storage !== "account") {
    return { state: "unchecked", reason: `the App Store Connect key is saved on this computer only, and ${BRAND.CLOUD_NAME} uses your account's key`, keyRefused: false };
  }
  return await lookupAscAppRecord(here.credential, input.bundleId);
}

/** An Expo app whose team comes from somewhere app.json can't show: app.config.* or a committed ios/ project. */
function expoTeamSetElsewhere(appRoot: string | null): boolean {
  if (!appRoot) return false;
  if (["app.config.js", "app.config.ts", "app.config.mjs", "app.config.cjs"].some((name) => fs.existsSync(path.join(appRoot, name)))) return true;
  try {
    return fs.readdirSync(path.join(appRoot, "ios")).some((name) => name.endsWith(".xcodeproj") || name.endsWith(".xcworkspace"));
  } catch {
    return false;
  }
}

/** An Expo app's `expo.ios.appleTeamId` (or `ios.appleTeamId`) from its app.json, else null. */
function readExpoAppleTeamId(appRoot: string | null): string | null {
  if (!appRoot) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(appRoot, "app.json"), "utf8")) as { expo?: { ios?: { appleTeamId?: unknown } }; ios?: { appleTeamId?: unknown } };
    const team = raw?.expo?.ios?.appleTeamId ?? raw?.ios?.appleTeamId;
    return typeof team === "string" && team.trim() ? team.trim() : null;
  } catch {
    return null;
  }
}

/** The brain's `app_store_connect.getStatus` (teams, default and project bindings; never the key). */
async function readAppStoreConnectStatus(parsed: ParsedCli): Promise<unknown> {
  const options: GlobalOptions = { ...parsed.options, machine: null, allMachines: false, machineProject: null, machineWorkCopy: null, timeoutMs: 20_000 };
  const plan: CliPlan & { kind: "execute" } = {
    kind: "execute",
    label: "App Store Connect status",
    steps: [actionStep("result", "app_store_connect", "getStatus", {})],
    shapeResult: (values) => values.result,
  };
  return executePlan(plan, options).then(unwrapActionEnvelope);
}

/** The brain's `cloud_phone.getStatus` (never starts a phone); rejects when it can't be read. */
async function readCloudPhoneStatus(parsed: ParsedCli): Promise<unknown> {
  const options: GlobalOptions = { ...parsed.options, machine: null, allMachines: false, machineProject: null, machineWorkCopy: null, timeoutMs: 20_000 };
  const plan: CliPlan & { kind: "execute" } = {
    kind: "execute",
    label: `daex apple status (${BRAND.CLOUD_NAME} iPhone)`,
    steps: [actionStep("result", "cloud_phone", "getStatus", {})],
    needsLiveRuntime: `the ${BRAND.CLOUD_NAME} iPhone`,
    shapeResult: (values) => values.result,
  };
  return executePlan(plan, options).then(unwrapActionEnvelope);
}

/**
 * Whether the brain knows a `control` action: its `controlActions` say, and
 * a brain from before that list knows the saved-state actions when its
 * status has `build` (both came in the same release).
 */
function brainKnowsControl(status: Record<string, unknown>, action: string): boolean {
  if (Array.isArray(status.controlActions)) return status.controlActions.includes(action);
  return Object.hasOwn(status, "build");
}

/**
 * The end of `daex apple --help` when the command goes to the cloud iPhone:
 * the verbs it takes, and what this phone can and can't do (a status read,
 * which never starts a phone). The rest of the help is the Mac's.
 */
export async function cloudIphoneHelpTail(parsed: ParsedCli): Promise<string> {
  const verbs = `On the ${BRAND.CLOUD_NAME} iPhone (this chat's device), daex apple takes: ${[...Object.keys(VERBS), SHOW_VERB].join(", ")}.\n`;
  // Help never fails on a status it can't read: it leaves the abilities out.
  const status = await readCloudPhoneStatus(parsed).catch(() => null);
  const running = isRecord(status) && isRecord(status.phone) && status.phone.state !== "ended";
  return `\n${verbs}${isRecord(status) && status.access === "on" ? cloudPhoneAbilityLines(status, running) : ""}`;
}

/**
 * `daex apple … --machine cloud` for one command, like a chat's `ios@cloud`
 * choice: the verb and its arguments with the flag taken out, or null for any
 * other command. Read before machine targeting, which knows no machine "cloud".
 */
export function cloudMachineAppleCommand(command: readonly string[]): string[] | null {
  const primary = (command[0] ?? "").toLowerCase();
  if (primary !== "expo" && (CLI_COMMAND_ALIASES[primary] ?? primary) !== "apple") return null;
  const end = command.indexOf("--");
  const head = end >= 0 ? command.slice(1, end) : command.slice(1);
  const tail = end >= 0 ? command.slice(end) : [];
  for (let index = 0; index < head.length; index += 1) {
    const token = head[index]!;
    if (token === "--machine" && head[index + 1]?.trim().toLowerCase() === "cloud") {
      return [...head.slice(0, index), ...head.slice(index + 2), ...tail];
    }
    if (token.toLowerCase() === "--machine=cloud") return [...head.slice(0, index), ...head.slice(index + 1), ...tail];
  }
  return null;
}
