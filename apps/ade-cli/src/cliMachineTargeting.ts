import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { CLOUD_COMPUTER_SLEEPING_CODE } from "../../account-directory/src/cloud/contract";
import { CLOUD_COMPUTER_SLEEPING_SENTENCE } from "./services/power/cloudDeleteFreeze";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chatLaunchStatusLine } from "../../desktop/src/shared/chatLaunch";
import { SHARE_SUBCOMMANDS } from "./cliAppleShare";
import { CLOUD_LANE_MACHINE, followCloudLaneLaunch } from "../../desktop/src/shared/cloudLaneLaunch";
import { CLOUD_TIER_IDS, cloudSizeWordOf, isCloudSizeKindWord, cloudRunnerSizeId, type CloudSizeId, type CloudSizeAsk } from "../../desktop/src/shared/cloudTiers";
import { cloudRunnerSpecFor, type DeviceKind } from "../../desktop/src/shared/types/deviceSources";
import { cloudRunnerSameOsRefusal } from "../../desktop/src/main/services/adeCloud/cloudComputerRules";
import { CLOUD_RUNNER_ENSURE_TIMEOUT_MS } from "../../desktop/src/main/services/localRuntime/localRuntimeTimeoutPolicy";
import { buildDeeplink, isAccountProjectId } from "../../desktop/src/shared/deeplinks";
import { parseLaneLinearIssueValue } from "../../desktop/src/shared/laneLinearIssue";
import { quoteShellArg } from "../../desktop/src/shared/shell";
import { isProjectUrl, projectCloneUrl } from "./services/projects/accountProjectSelector";
import { isProjectNotRegisteredError } from "./services/projects/projectRegistrationRefusal";
import {
  asIsCodeReport,
  asIsFailureWarning,
  asksForCopyHead,
  pullFileFromWorkCopy,
  packUnpushedHeadBundle,
  pushFileToWorkCopy,
  readLocalCodeAtHead,
  withRemoteAndroidArgs,
  withRemoteAppControlArgs,
  withRemoteAppleArgs,
  withRemoteScreenArgs,
  withRemoteShellArgs,
} from "./cliRemoteWork";
import {
  folderRemoteWork,
  folderSyncLine,
  folderRouteProject,
  followFolderEdits,
  markFolderInstalled,
  isOutsideShellProject,
  isTooBroadToSend,
  namesFolderForCopy,
  realPathOf,
  rememberFolderRouteProject,
  remoteFolderId,
  shellLaneRoot,
  shellProjectRoot,
  withLocalFolderPath,
  startFolderFollower,
  stopFolderFollower,
  syncFolderToMachine,
} from "./cliRemoteFolder";
import { MACHINE_PROJECT_ALIAS_PRIMARIES } from "./lib/cliRequest";
import { JsonRpcError } from "./jsonrpc";
import { commandAsPlanned } from "./cliFlagValueVerbs";
import { THIS_MACHINE_NAME } from "../../desktop/src/shared/machineIdentity";
import { ADE_CLOUD_NAME } from "../../desktop/src/shared/adeCloudMachine";
import type { CloudAccountState } from "../../desktop/src/shared/adeCloud";
import { cloudMacOfferOf } from "../../desktop/src/shared/cloudMac";
import { BRAND } from "../../desktop/src/shared/brand";
import { AmbiguousAccountMachineError, selectAccountMachine } from "../../desktop/src/shared/accountDirectory";
import type { AdeAccountMachine } from "../../desktop/src/shared/types/account";
import { displayLegacyDefaultName } from "../../desktop/src/shared/legacyDefaultNames";
import { gitRemoteIdentity, peerGitRemoteIdentity } from "../../desktop/src/main/services/github/githubSshAlias";
import { pathIsWithinRoot, samePathOnPlatform } from "../../desktop/src/shared/pathContainment";
import { normalizeWorkGroupId, normalizeWorkGroupName } from "../../desktop/src/shared/workGroups";
import { PROOF_DUPLICATE_CODE } from "../../desktop/src/shared/proofProvenance";
import { remoteWorkCopyDeleteRequest } from "./services/account/remoteWorkCopyDelete";
import { MAC_DESKTOP_PROOF_BACKEND_NAME } from "../../desktop/src/shared/types/macDesktop";
import { APP_CONTROL_PROOF_BACKEND_NAME } from "../../desktop/src/shared/types/appControl";
import { remoteMachineLongCallBudgetMs } from "../../desktop/src/main/services/localRuntime/localRuntimeTimeoutPolicy";
import { withTimeout } from "../../desktop/src/main/services/ai/utils";
import { androidStoreShotCaption } from "../../desktop/src/shared/androidDevicePresentation";
import { executePlanOnAllMachines } from "./cliAllMachines";
import {
  CLI_COMMAND_ALIASES,
  CliExecutionError,
  CliToolError,
  CliUsageError,
  VALUE_CARRIER_FLAGS,
  asString,
  automaticProjectRegistrationParams,
  proofCallerRootArgs,
  connectMachineRuntimeDaemon,
  executePlan,
  firstPositional,
  expoCommandAsApple,
  firstStandalonePositional,
  formatChatLaunch,
  firstArray,
  callerAppFolderOutsideLane,
  findProjectRoots,
  getGitRemote,
  isMachineRuntimeScopedMethod,
  isRecord,
  renderTable,
  resolveMachineRuntimeSocketPath,
  resolveRoots,
  sessionIdFromCreateChatValue,
  unwrapToolResult,
  withProjectId,
  type CloudLaneLaunchDraft,
  type CliConnection,
  type CliPlan,
  type GlobalOptions,
  type JsonObject,
  type ParsedCli,
  type SocketJsonRpcClient,
} from "./cli";

/* ──────────────────────────────────────────────────────────────────────────
   OTHER MACHINES — `--machine`, `--all-machines`, `--machine a,b`.

   Every plan builder stays unaware of machines. The flags are read out of a
   supported command's arguments into the global options, and the connection
   layer sends each request to THIS machine's brain wrapped in `machines.call`;
   the brain forwards it over the agents' own paired connection. A list plan
   that declares `machineList` can be merged across every machine; a create
   plan that declares `machineFanOut` can run on several at once.
   See docs/features/sync-and-multi-device/cross-machine-agents.md.
   ────────────────────────────────────────────────────────────────────────── */

/** `ade apple` verbs that build the app: with --machine and no --lane they sync the work copy first. */
const APPLE_BUILD_VERBS: ReadonlySet<string> = new Set([
  "launch",
  "open",
  "install",
  "install-app",
  "test",
  "tests",
  "build",
  "release",
  "run",
  "share",
  "expo",
  "expo-preview",
  "expo-compat",
  "expo-tunnel-start",
  "expo-skills",
  "scaffold",
  "starter",
]);

/**
 * `ade android` verbs that can build the app: with --machine and no --lane
 * they take `--code`. Install and launch build only with --gradle or --apk
 * (`withRemoteAndroidArgs` decides); tests and previews always do.
 */
const ANDROID_BUILD_VERBS: ReadonlySet<string> = new Set(["install", "launch", "test", "preview"]);
/** `ade app-control` verbs that run the app: with --machine and no --lane they sync the work copy first. */
const APP_CONTROL_LAUNCH_VERBS: ReadonlySet<string> = new Set(["launch", "open", "start"]);

/** Commands that can run on another machine with `--machine`. */
const MACHINE_TARGETABLE_PRIMARIES: ReadonlySet<string> = new Set([
  "chat",
  "new",
  "lanes",
  "lane",
  "shell",
  "terminal",
  "projects",
  "apple",
  "expo",
  "mac-desktop",
  // `screen` and its Windows spellings run the same plan as `mac-desktop`.
  "screen",
  "windows-desktop",
  "windows-desk",
  "app-control",
  // The lane's Android emulator runs where that machine's brain runs.
  "android",
  "usage",
  // Only `ade files push|pull` (this chat's work copy there); see below.
  "files",
  // A scheduled send fires from the machine whose database holds it, so a
  // send for a chat there is made there: each machine has its own copy of
  // the project, and a row saved here never reaches the other one.
  "drafts",
  // Only `ade providers status` (that machine's sign-ins) and `ade secrets
  // list|copy` (that machine's copy of this project); see below.
  "providers",
  "secrets",
  // App Store Connect CLI (`daex asc … --machine <name>`) and deeplink minting
  // (`daex link … --machine <name>`): single-machine targets only.
  "asc",
  "link",
  // Proof artifacts live on the machine whose project captured them.
  "proof",
  // Workstream Groups there (`daex groups … --machine`): a name that machine
  // lacks takes this machine's group id (see `withSharedWorkGroupId`).
  "groups",
  "group",
]);

/**
 * `ade secrets` flags whose next word is always their value: a secret that
 * reads `--machine` is the secret, never a machine to run on.
 */
const SECRET_VALUE_FLAGS: ReadonlySet<string> = new Set(["--name", "--value", "--value-file", "--secret", "--secret-file"]);

/**
 * The verbs of a command that may run on one other machine; the others stay
 * here. The allow-list checks the verb that is planned: the first word of the
 * argv handed on that is no flag, as each of these builders reads it
 * (`firstPositional`), never a word a reader of its own picked.
 */
const MACHINE_ONLY_VERBS: Readonly<Record<string, { verbs: readonly string[]; usage: string; oneMachine?: string }>> = {
  providers: {
    verbs: ["status"],
    usage: "On another machine, daex providers only reads its sign-ins: daex providers status --machine <name>. Accounts and sign-ins are managed on that machine.",
  },
  secrets: {
    verbs: ["list", "ls", "copy", "cp"],
    usage: "On another machine, daex secrets lists or copies: daex secrets list --machine <name>, daex secrets copy --from <folder|owner/repo> --machine <name>. Other secret commands run on this machine.",
  },
  // The other `ade files` verbs act on a workspace (a lane) here; with
  // --machine they would name a lane the other machine has never heard of.
  files: {
    verbs: ["push", "pull"],
    usage: "On another machine, daex files only copies files: daex files push --machine <name> <local> <remote>, "
      + "or daex files pull --machine <name> <remote> <local>. Other file commands run on this machine.",
    oneMachine: "daex files push and pull copy to one machine: use --machine <name>.",
  },
};

/**
 * Refuses a command for another machine whose planned verb may not run there.
 * `command` is the argv handed on, with the targeting flags already out.
 */
function assertMachineOnlyVerb(primary: string, typed: string, command: readonly string[], options: ParsedCli["options"]): void {
  const onlyVerbs = MACHINE_ONLY_VERBS[primary];
  if (!onlyVerbs || !(options.machine || options.allMachines)) return;
  // Exactly as the builder reads it, case included: `STATUS` is no verb there.
  const verb = firstPositional(command.slice(1)) ?? "";
  if (!onlyVerbs.verbs.includes(verb)) throw new CliUsageError(onlyVerbs.usage);
  if (options.allMachines) {
    throw new CliUsageError(onlyVerbs.oneMachine ?? `ade ${typed} ${verb} reads one machine: use --machine <name>.`);
  }
}
/**
 * Commands whose own `--machine` flag means something else (the machine
 * `ade machines` acts on). They keep the flag.
 */
const OWN_MACHINE_FLAG_PRIMARIES: ReadonlySet<string> = new Set(["machines", "help", "doctor"]);
/** Project-scoped calls can ask the target to set up a GitHub or DAEX checkout. */
const MACHINE_CLONE_PRIMARIES = new Set([...MACHINE_TARGETABLE_PRIMARIES].filter((name) =>
  !["projects", "usage", "providers"].includes(name)));
/**
 * The size typed as `--size`, `--shape`, or `--type` with `--memory`, as the
 * one word the brain reads against the account's sizes; null for none. Two
 * ways at once is a usage error.
 */
export function cloudSizeWordArg(ask: CloudSizeAsk): string | null {
  try {
    return cloudSizeWordOf(ask);
  } catch (error) {
    throw new CliUsageError(error instanceof Error ? error.message : String(error));
  }
}

const CLOUD_LANE_PRIMARIES: ReadonlySet<string> = new Set(["new", "chat", "lanes", "lane", "link"]);
/** Flags whose value is free text that may itself look like a flag. */
export const FREE_TEXT_VALUE_FLAGS: ReadonlySet<string> = new Set(["--text", "--prompt", "--message", "--note", "--title", "--reason"]);

/**
 * The flag names in `args`, skipping each value-carrying flag's value: in
 * `--prompt --cancel` the prompt is the text "--cancel", not a flag, and a
 * secret passed as `--value --machine` is a value too, not machine targeting.
 */
export function flagNamesOutsideFreeText(args: readonly string[]): Set<string> {
  const flags = new Set<string>();
  walkWordsOutsideFreeText(args, (token) => {
    flags.add(token.split("=")[0]!);
  });
  return flags;
}

/** A device command may repeat its source lane. Only a different lane
 * selects another workspace. Validate targets before Cloud phone routing. */
export function deviceTargetFlags(args: readonly string[]): { machine: boolean; otherLane: boolean } {
  const ownLane = process.env.ADE_LANE_ID?.trim();
  let machine = false;
  let otherLane = false;
  walkWordsOutsideFreeText(args, (token, index) => {
    if (/^--(?:machine|all-machines)(?:=|$)/.test(token)) {
      if (machine) throw new CliUsageError("Pass only one --machine or --all-machines.");
      machine = true;
    }
    if (/^--lane(?:-id)?(?:=|$)/.test(token)) {
      const value = token.includes("=") ? token.slice(token.indexOf("=") + 1) : args[index + 1];
      if (!ownLane || value?.trim() !== ownLane) otherLane = true;
    }
  });
  return { machine, otherLane };
}

/** Where `name` is typed as a word of its own (not a value, not after `--`), or -1. */
export function wordIndexOutsideFreeText(args: readonly string[], name: string): number {
  let found = -1;
  walkWordsOutsideFreeText(args, (token, index) => {
    if (token !== name) return false;
    found = index;
    return true;
  });
  return found;
}

/** Each word before `--` that is not a value flag's value; `visit` returns true to stop. */
function walkWordsOutsideFreeText(args: readonly string[], visit: (token: string, index: number) => boolean | void): void {
  const primary = args[0]?.toLowerCase() ?? "";
  const appControl = (CLI_COMMAND_ALIASES[primary] ?? primary) === "app-control";
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === "--") return;
    if (visit(token, index) === true) return;
    const name = token.split("=")[0]!;
    // `--flag=value` carries its value inline; only a bare flag owns the next
    // token.
    if (!token.includes("=") && (FREE_TEXT_VALUE_FLAGS.has(name) || VALUE_CARRIER_FLAGS.has(name) || (appControl && name === "--cmd"))) {
      index += 1;
    }
  }
}

/**
 * The older spellings of the code flags, and what each is now. They stay as
 * hidden aliases, rewritten only on a command that runs your code
 * (`ade apple record-stop --discard` keeps its own meaning).
 */
const CODE_FLAG_ALIASES: Readonly<Record<string, readonly string[]>> = {
  "--no-sync": ["--code", "as-is"],
  "--discard": ["--code", "fresh"],
  "--scratch": ["--no-code"],
};

/** `command` with each older code flag (outside free text and before `--`) in its current spelling. */
function withCodeFlagAliases(command: readonly string[]): string[] {
  const out: string[] = [];
  for (let index = 0; index < command.length; index += 1) {
    const token = command[index]!;
    if (token === "--") {
      out.push(...command.slice(index));
      break;
    }
    if (FREE_TEXT_VALUE_FLAGS.has(token) && index + 1 < command.length) {
      out.push(token, command[index + 1]!);
      index += 1;
      continue;
    }
    out.push(...(Object.hasOwn(CODE_FLAG_ALIASES, token) ? CODE_FLAG_ALIASES[token]! : [token]));
  }
  return out;
}

/** `--code synced|as-is|fresh`: how your code there is readied before the command. */
function workCopySyncFromCode(value: string): "none" | "discard" | null {
  const word = value.trim().toLowerCase();
  if (word === "synced") return null;
  if (word === "as-is") return "none";
  if (word === "fresh") return "discard";
  throw new CliUsageError(`--code takes synced, as-is or fresh, not "${value}".`);
}

/**
 * Families with reads the plan repairs (a verb a value flag hid, put first;
 * cliFlagValueVerbs.ts) whose builder refuses a first word that is none of
 * its verbs: so the repair only ever changes an argv that fails as typed.
 */
const READ_REPAIRED_PRIMARIES: ReadonlySet<string> = new Set(["chat", "secrets", "providers"]);

/**
 * Pull `--machine <name>`, `--all-machines`, `--machine-project <sel>`,
 * `--clone` and (for chat and lanes, while targeting a machine)
 * `--project <sel>` out of a supported command's own arguments into the
 * global options. Unsupported commands keep their flags and fail as before.
 *
 * A chat, secrets or providers read whose verb a value flag hid
 * (`chat --session S read`) is handed on as the plan reads it, verb first
 * ({@link commandAsPlanned}), so the lookup, the run here and the run there
 * read one argv. The repair is applied here without a build first, which is
 * exact only while each of these three builders refuses every first word
 * missing from its verb set in cliFlagValueVerbs.ts. Every other command is
 * handed on as typed.
 *
 * A command that may run only some verbs on another machine
 * ({@link MACHINE_ONLY_VERBS}) is checked last, on the argv handed on, with
 * the reader its builder uses: the allow-list sees the verb that is planned.
 * A word that is a value flag's value to one reader can be the verb to
 * another, so no other reader decides it.
 */
export function extractMachineTargeting(parsed: ParsedCli): ParsedCli {
  const targeted = targetAsTyped(parsed);
  const typed = targeted.command[0]?.toLowerCase() ?? "";
  const primary = CLI_COMMAND_ALIASES[typed] ?? typed;
  const planned = READ_REPAIRED_PRIMARIES.has(primary) ? commandAsPlanned(targeted.command) : targeted.command;
  assertMachineOnlyVerb(primary, typed, planned, targeted.options);
  return planned === targeted.command ? targeted : { ...targeted, command: planned };
}

function targetAsTyped(parsed: ParsedCli): ParsedCli {
  const typed = parsed.command[0]?.toLowerCase() ?? "";
  const primary = CLI_COMMAND_ALIASES[typed] ?? typed;
  if (!MACHINE_TARGETABLE_PRIMARIES.has(primary)) {
    // Left in place, the flag would be ignored and the command would quietly
    // answer for THIS machine, which reads as the other machine's answer.
    const flags = flagNamesOutsideFreeText(parsed.command);
    if (!OWN_MACHINE_FLAG_PRIMARIES.has(primary) && (flags.has("--machine") || flags.has("--all-machines"))) {
      if (typed.startsWith("-")) {
        throw new CliUsageError("Put --machine or --all-machines after the command: daex chat list --machine <name>.");
      }
      if (primary === "browser") {
        throw new CliUsageError("Browser commands route automatically to the chat's remote machine. Omit --machine and --all-machines, or pass --here to use this machine.");
      }
      if (primary === "git") {
        throw new CliUsageError("git does not accept --machine or --all-machines. Use: daex shell start --machine <name> --wait -- git ...");
      }
      if (primary === "actions") {
        throw new CliUsageError(
          `${BRAND.CLI} ${typed} runs on this machine only; --machine and --all-machines don't apply to it. `
          + `For read-only inspection or running commands on another machine, use \`${BRAND.CLI} shell start --machine <name> --no-code --wait -- <cmd>\`.`,
        );
      }
      throw new CliUsageError(
        `${BRAND.CLI} ${typed} runs on this machine only; --machine and --all-machines don't apply to it. `
        + "Commands that run on another machine: chat, lanes, groups, shell, terminal, projects, usage, drafts, apple, expo, android, asc, link, screen (mac-desktop, windows-desktop), app-control, files push|pull, providers status, secrets list|copy; daex doctor --machine reads another machine's health.",
      );
    }
    return parsed;
  }
  // `ade chat handoff <session> --to X` and `ade chat move <session…> --to X`
  // move chats FROM here TO X: `--to` (or its alias `--machine`) names the
  // destination, which the plans read, so the command runs on this machine
  // and is never forwarded. The other forms act on this machine's own move,
  // so a destination with them is a mistake, not a target.
  const chatSub = primary === "chat" ? parsed.command[1]?.toLowerCase() : undefined;
  if (chatSub === "handoff" || chatSub === "move") {
    const flags = flagNamesOutsideFreeText(parsed.command);
    const ownMoveFlags = chatSub === "handoff" ? ["--cancel", "--retry", "--options"] : ["--status", "--retry"];
    if ((flags.has("--to") || flags.has("--machine")) && ownMoveFlags.some((flag) => flags.has(flag))) {
      throw new CliUsageError(`--to names the destination of a move; drop it for ${ownMoveFlags.join("/")}.`);
    }
    return parsed;
  }
  if (primary === "drafts") {
    // An --image is a path on this computer; the draft made there would name a file that machine lacks.
    const flags = flagNamesOutsideFreeText(parsed.command);
    if (flags.has("--machine") && flags.has("--image")) {
      throw new CliUsageError(
        "A draft made on another machine can't carry an image from this one. "
        + "Drop --image, or run daex drafts on that machine itself with the image there.",
      );
    }
  }
  // The verbs `providers`, `secrets` and `files` may run on another machine
  // are checked once the targeting flags are out (`assertMachineOnlyVerb`).
  const kept: string[] = [];
  let machine: string | null = null;
  let allMachines = false;
  let machineProject: string | null = null;
  let projectAlias: string | null = null;
  let machineClone = false;
  let cloneDir: string | undefined;
  let machineNoWake = false;
  const cloudSize: CloudSizeAsk = {};
  let cloudOs: string | null = null;
  let workCopySync: "none" | "discard" | null = null;
  let scratch = false;
  let terminatorArgs: string[] | null = null;
  // `daex expo preview --machine <Mac> --project-root <the person's own folder>`: the folder goes as a folder copy.
  let appFolder: string | null = null;
  // The subcommand wherever it sits (`ade shell --machine m start …`).
  const subArgs = parsed.command.slice(1);
  const subcommand = firstStandalonePositional(subArgs)?.toLowerCase() ?? "";
  const secondPositional = firstStandalonePositional(subArgs)?.toLowerCase() ?? "";
  // `share crashes` and `share revoke` talk to AppDrop with the saved key: no code to sync.
  // (`share --dry-run --machine` does sync: it must check the code a real share would ship.)
  const appleShareSkipsSourceSync = primary === "apple" && subcommand === "share" && SHARE_SUBCOMMANDS.has(secondPositional);
  // A shell start, a build, or an app launch runs your code. With --machine
  // and no --lane it runs in this chat's copy of it there: only those take
  // `--code synced|as-is|fresh` and `--no-code` (and their older spellings).
  const runsCode = (primary === "shell" && (subcommand === "start" || subcommand === "create"))
    || (primary === "apple" && APPLE_BUILD_VERBS.has(subcommand) && !appleShareSkipsSourceSync)
    // `ade expo` verbs read as their `ade apple` subcommand: Metro runs on the
    // machine with the simulator, from this chat's synced copy there.
    || (primary === "expo" && APPLE_BUILD_VERBS.has(expoCommandAsApple(parsed.command.slice(1)).apple ?? ""))
    || (primary === "android" && ANDROID_BUILD_VERBS.has(subcommand))
    || (primary === "app-control" && APP_CONTROL_LAUNCH_VERBS.has(subcommand));
  const typedFlags = flagNamesOutsideFreeText(parsed.command);
  // The older spelling of a code flag the person typed, so an error names
  // what they wrote (`--discard (now --code fresh)`), not only the new flag.
  const typedOld = Object.keys(CODE_FLAG_ALIASES).find((flag) => typedFlags.has(flag)) ?? null;
  const spelled = (flag: "--code" | "--no-code"): string => {
    const now = typedOld ? CODE_FLAG_ALIASES[typedOld]! : null;
    return now && now[0] === flag ? `${typedOld} (now ${now.join(" ")})` : flag;
  };
  if (primary === "shell" && !runsCode && typedOld) {
    throw new CliUsageError(`${typedOld} is for a command that runs your code on another machine: daex shell start --machine <name>.`);
  }
  const command = runsCode ? withCodeFlagAliases(parsed.command) : parsed.command;
  const commandFlags = flagNamesOutsideFreeText(command);
  const workCopyVerb = runsCode && commandFlags.has("--machine");
  const remoteDevice = (primary === "apple" || primary === "expo" || primary === "android" || parsed.options.macApp) && commandFlags.has("--machine");
  // This shell's lane (a lane on THIS machine), for the source-lane check below.
  const ownLaneId = process.env.ADE_LANE_ID?.trim() || null;
  // Known before the flags are read: `--no-wait` belongs to a cloud launch only, and other verbs keep their own.
  const laneCommand = CLOUD_LANE_PRIMARIES.has(primary)
    || ((primary === "shell" || primary === "pty") && ["start-cli", "cli", "agent-cli"].includes(subcommand));
  const startsCloudLane = laneCommand && command.some((token, index) =>
    isCloudLaneMachineSelector(token.startsWith("--machine=") ? token.slice("--machine=".length) : token === "--machine" ? command[index + 1] : null));
  let cloudNoWait = false;
  let cloudWhy: string | null = null;
  let codeChosen: string | null = null;
  for (let index = 0; index < command.length; index += 1) {
    const token = command[index]!;
    if (token === "--") {
      terminatorArgs = command.slice(index + 1);
      kept.push(...command.slice(index));
      break;
    }
    if ((FREE_TEXT_VALUE_FLAGS.has(token) || ((primary === "secrets" || primary === "secret") && SECRET_VALUE_FLAGS.has(token)))
      && index + 1 < command.length) {
      kept.push(token, command[index + 1]!);
      index += 1;
      continue;
    }
    const [flag, inline] = token.startsWith("--") && token.includes("=")
      ? [token.slice(0, token.indexOf("=")), token.slice(token.indexOf("=") + 1)]
      : [token, null];
    const takeValue = (): string => {
      const value = inline ?? command[index + 1];
      if (inline == null) index += 1;
      if (!value?.trim() || (inline == null && value.startsWith("--"))) {
        throw new CliUsageError(`${flag} requires a value.`);
      }
      return value.trim();
    };
    if (flag === "--machine") { machine = takeValue(); continue; }
    if (flag === "--machine-project") { machineProject = takeValue(); continue; }
    if (flag === "--all-machines" && inline == null) { allMachines = true; continue; }
    if (flag === "--clone" && inline == null && MACHINE_CLONE_PRIMARIES.has(primary)) { machineClone = true; continue; }
    if ((flag === "--clone-dir" || flag === "--clone-path") && primary !== "projects") {
      if (cloneDir) throw new CliUsageError("Choose one --clone-dir.");
      cloneDir = takeValue();
      continue;
    }
    // A sleeping cloud computer stays asleep: the command fails instead of starting it.
    if (flag === "--no-wake" && inline == null) { machineNoWake = true; continue; }
    // A one-off command that needs no code: no copy of it, no repository there.
    if (flag === "--no-code" && inline == null && workCopyVerb && primary === "shell") { scratch = true; continue; }
    // The size of a new ADE Cloud computer (`--machine cloud`); no chat or lane verb has a --size, --shape or --memory of its own.
    if (laneCommand) {
      if (flag === "--size") { cloudSize.size = takeValue(); continue; }
      if (flag === "--shape") { cloudSize.shape = takeValue(); continue; }
      if (flag === "--memory") { cloudSize.memoryGb = takeValue(); continue; }
      // `--type peer|subagent` is the chat's own (`SPAWN_TYPE_FLAGS`): only a computer's kind is read here, so both go together.
      if (flag === "--type" && startsCloudLane && isCloudSizeKindWord(inline ?? command[index + 1])) { cloudSize.type = takeValue(); continue; }
    }
    // Linux or a DAEX Cloud Mac for the new computer; without it, Linux (a saved Mac default is the app's, for a person's own picks).
    if (flag === "--os" && laneCommand) { cloudOs = takeValue().toLowerCase(); continue; }
    // The launch is the brain's: answer once it started, for several at once.
    if ((flag === "--no-wait" || flag === "--async") && inline == null && startsCloudLane) { cloudNoWait = true; continue; }
    // Shown on the card, when the person is asked if agents can use DAEX Cloud.
    // Free text: it may start with dashes.
    if (flag === "--why" && startsCloudLane) {
      cloudWhy = (inline ?? command[index + 1])?.trim() || null;
      if (inline == null) index += 1;
      if (!cloudWhy) throw new CliUsageError("--why requires a value.");
      continue;
    }
    if (flag === "--code" && workCopyVerb) {
      const value = takeValue();
      const sync = workCopySyncFromCode(value);
      const typed = `--code ${value.trim().toLowerCase()}`;
      if (codeChosen) throw new CliUsageError(`Use ${codeChosen} or ${typed}, not both.`);
      codeChosen = typed;
      workCopySync = sync;
      continue;
    }
    if (flag === "--project" && MACHINE_PROJECT_ALIAS_PRIMARIES.has(primary)) {
      projectAlias = takeValue();
      continue;
    }
    // `--lane <this chat's own lane>` on a build verb names the SOURCE, not a
    // lane on the other machine (the Apple planner writes it that way). Kept,
    // it read as a destination lane there and switched the work-copy sync off,
    // so the other Mac built whatever stale checkout it had. Dropped, the call
    // syncs this checkout (dirty files included) into the work copy there.
    if ((workCopyVerb || remoteDevice) && ownLaneId && (flag === "--lane" || flag === "--lane-id")) {
      const value = inline ?? command[index + 1];
      if (value?.trim() === ownLaneId) {
        if (inline == null) index += 1;
        continue;
      }
    }
    if ((primary === "apple" || primary === "expo") && (flag === "--project-root" || flag === "--root") && appFolder === null) {
      const value = inline ?? command[index + 1];
      if (value?.trim() && !value.startsWith("-") && fs.existsSync(path.resolve(value)) && namesFolderForCopy(value)) {
        if (inline == null) index += 1;
        appFolder = value.trim();
        continue;
      }
    }
    kept.push(token);
  }
  // Read as the command's folder only on another Mac: the other cases keep it where it was typed.
  const oneMac = Boolean(machine) && !isCloudLaneMachineSelector(machine) && !machine!.includes(",");
  const hoistAppFolder = appFolder !== null && oneMac && !parsed.options.projectRoot?.trim() && !parsed.options.workspaceRoot?.trim();
  // `daex --project-root <the person's own folder> expo preview --machine <Mac>`: the same folder, read the same way,
  // so the shell keeps its own lane (where proof is filed) instead of leaving it for that folder.
  const leadingRoot = parsed.options.projectRoot?.trim() ?? "";
  const leadingAppFolder = !hoistAppFolder && oneMac && (primary === "apple" || primary === "expo") && !parsed.options.workspaceRoot?.trim()
    && Boolean(leadingRoot) && fs.existsSync(path.resolve(leadingRoot)) && namesFolderForCopy(leadingRoot);
  if (appFolder !== null && !hoistAppFolder) {
    const fence = kept.indexOf("--");
    kept.splice(fence >= 0 ? fence : kept.length, 0, "--project-root", appFolder);
  }
  if (projectAlias && !machine && !allMachines) {
    throw new CliUsageError("--project picks the project on another machine; add --machine <name>, or use --project-root here.");
  }
  if (machine && allMachines) throw new CliUsageError("Use --machine <name> or --all-machines, not both.");
  if (primary === "link" && allMachines) {
    throw new CliUsageError(`${BRAND.CLI} link mints a link for one machine: use --machine <name>.`);
  }
  if (primary === "asc" && allMachines) {
    throw new CliUsageError(`${BRAND.CLI} asc runs on one machine: use --machine <name>.`);
  }
  if (primary === "link" && machine && (isCloudLaneMachineSelector(machine) || machine.includes(","))) {
    throw new CliUsageError(`${BRAND.CLI} link mints a link for one machine: use --machine <name>.`);
  }
  if (primary === "asc" && machine) {
    if (isCloudLaneMachineSelector(machine)) {
      throw new CliUsageError(
        `${BRAND.CLI} asc runs on one of your machines, not --machine cloud. For cloud TestFlight builds, use ${BRAND.CLI} apple release --machine cloud.`,
      );
    }
    if (machine.includes(",")) {
      throw new CliUsageError(`${BRAND.CLI} asc runs on one machine: use --machine <name>.`);
    }
  }
  if (cloneDir && !machineClone) throw new CliUsageError("--clone-dir requires --clone and --machine <name>.");
  if (machineClone && !machine) throw new CliUsageError("--clone sets the repository up on another machine; add --machine <name>.");
  if (machineNoWake && !machine) throw new CliUsageError("--no-wake keeps a sleeping cloud computer asleep for a --machine command; add --machine <name>.");
  const keptFlags = flagNamesOutsideFreeText(kept);
  const usesWorkCopy = workCopyVerb && !keptFlags.has("--lane") && !keptFlags.has("--lane-id");
  if (codeChosen && !usesWorkCopy) {
    throw new CliUsageError(`${codeChosen} is for your code there; leave out --lane to use it.`);
  }
  if (!codeChosen && commandFlags.has("--code")) {
    throw new CliUsageError(
      machine
        ? `${spelled("--code")} is for a command that builds or runs your code on another machine: daex shell start, daex apple launch|install|test, `
          + "daex android install|launch|test|preview, daex app-control launch."
        : `${spelled("--code")} is for your code on another machine: add --machine <name>.`,
    );
  }
  if (!scratch && commandFlags.has("--no-code")) {
    throw new CliUsageError(`${spelled("--no-code")} runs one command on another machine with no code: daex shell start --machine <name> --no-code [--wait] -- <command>.`);
  }
  if (scratch) {
    if (!usesWorkCopy) throw new CliUsageError("--no-code runs in an empty folder there, not a lane: leave out --lane.");
    if (codeChosen) throw new CliUsageError(`--no-code has no code to ready: leave out ${codeChosen}.`);
    if (machineClone) throw new CliUsageError("--no-code needs no repository there: leave out --clone.");
    if (!terminatorArgs?.length && !["-c", "--command", "--script-file", "--stdin"].some((flag) => commandFlags.has(flag))) {
      throw new CliUsageError(
        "--no-code runs one command: daex shell start --machine <name> --no-code [--wait] -- <command>. "
          + 'For a line with shell syntax use -c "<line>" in place of --: that machine\'s own shell runs it (PowerShell on Windows).',
      );
    }
  }
  if (machineProject && !machine && !allMachines) throw new CliUsageError("--machine-project needs --machine <name>.");
  const cloudLane = isCloudLaneMachineSelector(machine);
  const cloudSizeWord = cloudSizeWordArg(cloudSize);
  if (cloudSizeWord !== null && !cloudLane) {
    const flag = cloudSize.size != null ? "--size" : cloudSize.shape != null ? "--shape" : "--memory";
    throw new CliUsageError(`${flag} picks the size of a new ${BRAND.CLOUD_NAME} computer: add --machine cloud.`);
  }
  if (cloudOs !== null && !cloudLane) {
    throw new CliUsageError(`--os picks Linux or a Mac for a new ${BRAND.CLOUD_NAME} computer: add --machine cloud.`);
  }
  if (cloudOs !== null && cloudOs !== "linux" && cloudOs !== "mac") throw new CliUsageError("--os must be linux or mac.");
  if (cloudOs === "mac" && cloudSizeWord !== null) throw new CliUsageError(`A ${BRAND.CLOUD_NAME} Mac has one size: leave out --size, --type and --memory.`);
  if (cloudLane && (machineProject || projectAlias)) {
    throw new CliUsageError("--machine cloud makes a new lane for this project on its own computer: leave out --project and --machine-project.");
  }
  if (cloudLane && machineClone) {
    throw new CliUsageError("--machine cloud always gets the repository on the new computer: leave out --clone.");
  }
  if (machine && !cloudLane && machine.split(",").some((entry) => isCloudLaneMachineSelector(entry))) {
    throw new CliUsageError("--machine cloud makes one new computer for one lane: don't list other machines with it.");
  }
  if (!machine && primary === "shell" && commandFlags.has("--wait")) {
    throw new CliUsageError("--wait is for a command on another machine: add --machine <name>. Here, run the command in your own shell.");
  }
  if (!machine && !allMachines) return parsed;
  let projectSelector = machineProject ?? projectAlias;
  if (projectSelector && isProjectUrl(projectSelector)) {
    // Never repeat the typed address in a message: it can hold a password.
    projectSelector = projectCloneUrl(projectSelector);
    if (!projectSelector) throw new CliUsageError(`--project takes the address of a GitHub or ${BRAND.NAME} project, a name, a path or an id.`);
  }
  return {
    command: kept,
    options: {
      ...parsed.options,
      ...(hoistAppFolder ? { workspaceRoot: path.resolve(appFolder!) } : {}),
      ...(leadingAppFolder ? { workspaceRoot: path.resolve(leadingRoot), projectRoot: null } : {}),
      machine,
      allMachines,
      machineProject: projectSelector,
      machineClone,
      ...(machineClone ? { cloneDir, cloneDestinations: new Map<string, string>() } : {}),
      ...(machineNoWake ? { machineNoWake: true } : {}),
      // No size stays null: the brain picks the person's saved size for new lanes.
      ...(cloudLane ? { cloudSize: cloudSizeWord, ...(cloudOs === "mac" ? { cloudOs: "mac" as const } : {}), ...(cloudNoWait ? { cloudNoWait: true } : {}), ...(cloudWhy ? { cloudWhy } : {}) } : {}),
      ...(primary === "shell" && !usesWorkCopy && terminatorArgs?.length ? { machineShellArgv: terminatorArgs } : {}),
      ...(usesWorkCopy
        ? {
            machineWorkCopy: {
              sync: workCopySync,
              // A shell command's argv (after `--`), sent as argv so the other
              // machine renders it for its own shell.
              argv: primary === "shell" ? terminatorArgs : null,
              ...(scratch ? { scratch: true } : {}),
            },
          }
        : {}),
    },
  };
}

/**
 * Where a request runs on the other machine. Personal-chat methods go to its
 * projectless scope, `projects.*` to the machine itself, and everything else to
 * a project there: the one named with `--project`, or by default the checkout
 * of this repository (matched by normalized git origin).
 */
function machineCallScopeFor(
  method: string,
  params: JsonObject | undefined,
  options: GlobalOptions,
  localOriginUrl: () => string | null,
): JsonObject {
  if (method.startsWith("personalChats.")) return { kind: "personal" };
  if (method.startsWith("projects.")) return { kind: "machine" };
  const selector = options.machineProject?.trim();
  if (selector) {
    const cloneUrl = projectCloneUrl(selector);
    return cloneUrl ? { kind: "repo", originUrl: cloneUrl } : { kind: "project", selector };
  }
  if (options.machineWorkCopy?.scratchProject && isScratchShellFollow(method, params, options)) {
    return { kind: "project", selector: options.machineWorkCopy.scratchProject };
  }
  if (isMachineWideAction(method, params) || isScratchShell(method, params) || isScratchShellFollow(method, params, options)
    || isTerminalByIdCall(method, params) || remoteWorkCopyDeleteRequest(method, params ?? {})) {
    // A scratch command needs no code, so any project there can run it.
    // Code named by its id is deleted in whichever project there holds it.
    // The machine's quota is the same from every project there, so a machine
    // without this repository can still answer. Sent as a `repo` scope that
    // allows any project: a brain older than `anyProject` still reads the repo
    // part instead of refusing the whole scope.
    const originUrl = localOriginUrl();
    return originUrl ? { kind: "repo", originUrl, orAnyProject: true } : { kind: "anyProject", originUrl: null };
  }
  const originUrl = localOriginUrl();
  if (isDeviceOnlyRemoteWorkCall(method, params)) {
    // Device-only and screen work needs no checkout or setup: prefer a checkout
    // of this repository on the target when there is one, else any project it
    // has (a borrowed runner's managed empty workspace project). Never auto-clone.
    return { kind: "anyProject", originUrl };
  }
  if (!originUrl) {
    // A workspace-synced shell from a local-only folder has no origin to match:
    // any project there can host its managed workspace (the source brain still
    // binds the exact lane + folder). Other calls keep requiring an origin.
    if (isWorkspaceSyncShellCall(method, params)) {
      return { kind: "anyProject", originUrl: null };
    }
    throw new CliUsageError(
      `This directory has no git origin, so ${BRAND.NAME} can't tell which project to use on the other machine. Pass --project <name|path|id>.`,
    );
  }
  return { kind: "repo", originUrl };
}

/** A shell/terminal call for code the source brain will sync live. */
function isWorkspaceSyncShellCall(method: string, params: JsonObject | undefined): boolean {
  const call = actionCallParts(method, params);
  if (call?.name !== "run_ade_action" || (call.domain !== "pty" && call.domain !== "terminal")) return false;
  return isRecord(call.args?.remoteWork) && call.args.remoteWork.workspaceSync === true;
}

/** A screen/device call that explicitly needs no repository checkout. */
function isDeviceOnlyRemoteWorkCall(method: string, params: JsonObject | undefined): boolean {
  const call = actionCallParts(method, params);
  return call?.name === "run_ade_action" && isRecord(call.args?.remoteWork) && call.args.remoteWork.deviceOnly === true;
}

/** Apple reads about the machine, not the app: a folder call sends no folder for them. */
const APPLE_FOLDER_MACHINE_ACTIONS: ReadonlySet<string> = new Set([
  "getStatus", "runtimeList", "derivedDataList", "listDevices", "listPhysicalDevices", "deviceList", "getStreamStatus",
]);

/**
 * The person's own app folder an Apple call on `machine` carries as a folder
 * copy, or null for this checkout's work copy as before: a named folder
 * that is not a checkout of this shell's repository, or a folder with no git origin
 * (no commit there can be checked out). Never for a cloud lane, several
 * machines, or a project picked there.
 */
function remoteFolderRootFor(
  options: GlobalOptions,
  machine: string,
  roots: { projectRoot: string; workspaceRoot: string },
  localOriginUrl: () => string | null,
): string | null {
  if (!machine.trim() || machine.includes(",") || isCloudLaneMachineSelector(machine) || options.machineProject?.trim()) return null;
  // The `--workspace-root <folder>` a planned step for another computer carries (a lane names its checkout
  // there, so it wins over `--project-root`), or `--project-root <folder>`.
  const named = options.workspaceRoot?.trim() || options.projectRoot?.trim() || null;
  if (!named) {
    // The app folder this shell stands in, outside its lane (a chat's choice of Mac added `--machine`):
    // that folder is the app, not the lane's code.
    const standing = callerAppFolderOutsideLane();
    if (standing) return standing;
    if (localOriginUrl() && getGitRemote(roots.workspaceRoot)) return null;
    // A project found above the app (a stray `.ade` in a broad folder) is never sent whole: the folder this runs in is.
    return isTooBroadToSend(roots.workspaceRoot) ? process.cwd() : roots.workspaceRoot;
  }
  const explicit = path.resolve(named);
  // A checkout of the shell's own repository (its lane, its primary checkout) goes as the git work copy, as before.
  const theirs = getGitRemote(explicit);
  const ours = getGitRemote(findProjectRoots(process.cwd()).workspaceRoot);
  const same = theirs && ours ? peerGitRemoteIdentity(theirs) === peerGitRemoteIdentity(ours) : false;
  return same ? null : explicit;
}

/** A call that reads or writes a folder copy there: a folder sync step, or an Apple call (folder calls pick no project). */
function isFolderCall(method: string, params: JsonObject | undefined): boolean {
  const call = actionCallParts(method, params);
  if (!call) return false;
  if (call.name === "work_copy_file") {
    const args = isRecord(params?.arguments) ? params.arguments : {};
    return isRecord(args.folder);
  }
  // A capture an Apple call of the folder made there is read back from the same project there.
  if (call.name === "read_remote_caller_capture") return true;
  return call.name === "run_ade_action" && call.domain === "ios_simulator" && !asString(call.args?.laneId);
}

/**
 * Actions that answer for the whole machine (its provider quota, its provider
 * sign-ins), whichever of its projects they run in.
 */
const MACHINE_WIDE_ACTIONS: ReadonlySet<string> = new Set(["usage.getUsageLimits", "usage.getUsageSnapshot", "ai.getStatus"]);

/** The tool, domain, action and args of an `ade/actions/call` request; null for any other request. */
function actionCallParts(
  method: string,
  params: JsonObject | undefined,
): { name: unknown; domain: string | null; action: string | null; args: JsonObject | null } | null {
  if (method !== "ade/actions/call" || !params || !isRecord(params.arguments)) return null;
  const { domain, action, args } = params.arguments;
  return {
    name: params.name,
    domain: typeof domain === "string" ? domain : null,
    action: typeof action === "string" ? action : null,
    args: isRecord(args) ? args : null,
  };
}

/** `ade shell start --machine … --no-code`: a command that needs no checkout there. */
function isScratchShell(method: string, params: JsonObject | undefined): boolean {
  const call = actionCallParts(method, params);
  const remoteWork = call?.args?.remoteWork;
  return call?.name === "run_ade_action" && call.domain === "pty" && call.action === "create"
    && isRecord(remoteWork) && remoteWork.scratch === true;
}

/**
 * `--no-code --wait` reading back the scratch shell it started: the reads go
 * where the shell was made, not to this repository's checkout there.
 */
function isScratchShellFollow(method: string, params: JsonObject | undefined, options: GlobalOptions): boolean {
  if (options.machineWorkCopy?.scratch !== true) return false;
  const call = actionCallParts(method, params);
  return call?.name === "run_ade_action" && call.domain === "terminal";
}

/**
 * A call on a terminal, or a watch on one, named by its id (`shell close`,
 * `terminal read`). A `--no-code` shell runs in any project there, so a machine
 * without this repository can hold it; that machine still decides whose
 * terminal it is. `terminal close` looks the id up with `session.get` first.
 */
function isTerminalByIdCall(method: string, params: JsonObject | undefined): boolean {
  const call = actionCallParts(method, params);
  if (call?.name !== "run_ade_action" || call.action === "create") return false;
  const { ptyId, terminalId, sessionId, watchId } = call.args ?? {};
  if (call.domain === "session") return call.action === "get" && Boolean(asString(sessionId));
  if (call.domain === "terminal" && (call.action === "unwatch" || call.action === "listWatches")) return true;
  return (call.domain === "pty" || call.domain === "terminal")
    && [ptyId, terminalId, sessionId, watchId].some((id) => Boolean(asString(id)));
}

function isMachineWideAction(method: string, params: JsonObject | undefined): boolean {
  const call = actionCallParts(method, params);
  return call?.name === "run_ade_action" && call.domain != null && call.action != null
    && MACHINE_WIDE_ACTIONS.has(`${call.domain}.${call.action}`);
}

/** The most a proof command reads back from another machine for one capture. */
const MAX_REMOTE_CAPTURE_BYTES = 512 * 1024 * 1024;

/** Paths that name THIS machine's checkout mean nothing over there. */
const LOCAL_PATH_KEYS = ["projectRoot", "workspaceRoot", "callerRoot", "callerRootSource"];

function withoutLocalPaths(params: JsonObject | undefined): JsonObject {
  if (!params) return {};
  const strip = (record: JsonObject): JsonObject => {
    const copy: JsonObject = { ...record };
    for (const key of LOCAL_PATH_KEYS) delete copy[key];
    return copy;
  };
  if (!isRecord(params.arguments)) return strip(params);
  const toolArgs = strip(params.arguments);
  if (isRecord(toolArgs.args)) toolArgs.args = strip(toolArgs.args);
  return { ...params, arguments: toolArgs };
}

/** `domain.action` of an action call, the name the other machine's budgets use; null for anything else. */
function remoteCallLabel(method: string, params: JsonObject | undefined): string | null {
  const call = actionCallParts(method, params);
  return call?.domain != null && call.action != null ? `${call.domain}.${call.action}` : null;
}

/**
 * A line for one `machines/wakeProgress` notice (`MachineWakeProgress`): a
 * sleeping cloud computer this command started, and the wait for it.
 */
export function wakeProgressLine(progress: unknown): string | null {
  if (!isRecord(progress) || typeof progress.machine !== "string") return null;
  const name = progress.machine;
  const seconds = typeof progress.elapsedMs === "number" ? Math.round(progress.elapsedMs / 1000) : 0;
  const elapsed = seconds >= 60 ? `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s` : `${seconds}s`;
  if (progress.state === "starting") {
    return `· ${name} is asleep: starting it${progress.mac === true ? " (a Mac takes a few minutes)" : ""}…`;
  }
  if (progress.state === "settling") return `· ${name} doesn't take work right now. Trying again${typeof progress.budgetMs === "number" ? ` for up to ${Math.round(progress.budgetMs / 1000)} seconds` : ""}…`;
  if (progress.state === "waiting") return `· still starting ${name}… ${elapsed}`;
  if (progress.state === "online") return `· ${name} is up (${elapsed}).`;
  return null;
}

/** A cloud runner that isn't ready this soon is started or woken: the command says what it waits for. */
const CLOUD_RUNNER_SAY_WAIT_AFTER_MS = 2_000;

/** How often a long call to another machine says it is still waiting. */
const REMOTE_WAIT_PROGRESS_EVERY_MS = 30_000;

/**
 * "· still running ios_simulator.launch on MacBook Pro (97)… 2m30s" on
 * stderr every 30 s while a long call waits, so an agent reading the output
 * knows the build goes on there. Returns the stop.
 */
function startRemoteWaitProgress(label: string, machine: string): () => void {
  const startedAt = Date.now();
  const timer = setInterval(() => {
    const seconds = Math.round((Date.now() - startedAt) / 1000);
    const elapsed = seconds >= 60 ? `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s` : `${seconds}s`;
    process.stderr.write(`· still running ${label} on ${machine}… ${elapsed}\n`);
  }, REMOTE_WAIT_PROGRESS_EVERY_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}

/**
 * A connection whose every request runs on another machine on the account.
 *
 * It talks only to THIS machine's brain, which owns the agents' paired
 * connections: each request is wrapped in `machines.call` and forwarded
 * unchanged. Nothing is registered here, except when a proof command files
 * its capture: that runs over there, its bytes are read back, and the proof
 * is filed in THIS chat's drawer.
 */
/** The bridge's rules for a `--machine` call: whether it may start a sleeping cloud computer, and how long to wait for it. */
type MachineCallRules = Pick<typeof import("./services/account/agentMachineBridge"), "machineCallStartsComputer" | "machineCallOuterBudgetMs">;

/**
 * Whether a command does work on the machine it targets: any of its steps
 * would start a sleeping cloud computer (`machineCallStartsComputer`). Then
 * every call of it may start one, its lookups too (the lane a chat create
 * starts in, the draft an update reads first), so a lookup never fails a
 * command that was allowed to start the computer. A step whose params are
 * built from earlier answers is judged by the call it names (`calls`), never
 * by its arguments; one that names none and can't be built without them
 * counts as work: a step that can't be read never makes a command a read.
 */
export async function commandStartsComputer(steps: ReadonlyArray<{
  method: string;
  params?: JsonObject | ((values: JsonObject) => JsonObject | undefined);
  calls?: { name: string; domain?: string; action?: string };
}>): Promise<boolean> {
  const { machineCallStartsComputer } = await import("./services/account/agentMachineBridge");
  return steps.some((step) => {
    if (typeof step.params !== "function") return machineCallStartsComputer(step.method, step.params);
    if (step.calls) {
      const { name, domain, action } = step.calls;
      return machineCallStartsComputer(step.method, { name, arguments: domain || action ? { domain, action, args: {} } : {} });
    }
    try {
      return machineCallStartsComputer(step.method, step.params({}));
    } catch {
      return true;
    }
  });
}

/** `terminal read` / `terminal list` / remote `terminal watch` (existing shell) / `unwatch` / `listWatches`: never wake a sleeping computer. */
function isTerminalPollCall(method: string, params: JsonObject | undefined): boolean {
  if (method !== "ade/actions/call" || !isRecord(params) || params.name !== "run_ade_action") return false;
  const call = isRecord(params.arguments) ? params.arguments : {};
  if (call.domain !== "terminal") return false;
  if (call.action === "read" || call.action === "list" || call.action === "unwatch" || call.action === "listWatches") return true;
  if (call.action === "watch") {
    const args = isRecord(call.args) ? call.args : {};
    return !(typeof args.command === "string" && args.command.trim().length > 0);
  }
  return false;
}

export async function createMachineRemoteConnection(
  options: GlobalOptions,
  machine: string,
): Promise<CliConnection> {
  if (options.headless) {
    throw new CliUsageError(`--machine needs this machine's ${BRAND.NAME} brain; remove --headless.`);
  }
  const roots = resolveRoots(options);
  const socketPathOverride = options.socketPath?.trim() || null;
  const socketPath = await resolveMachineRuntimeSocketPath(socketPathOverride);
  const socketClient = await connectMachineRuntimeDaemon(options, socketPathOverride);
  // A command that starts a sleeping cloud computer waits for it: say so on stderr, as it goes.
  socketClient.onNotification("machines/wakeProgress", (progress) => {
    const line = wakeProgressLine(progress);
    if (line) process.stderr.write(`${line}\n`);
  });
  let originCache: { value: string | null } | null = null;
  const localOriginUrl = (): string | null => {
    originCache ??= { value: getGitRemote(roots.projectRoot) };
    return originCache.value;
  };
  // A person's own app folder (`--project-root` outside this checkout, or a
  // folder with no git origin): Apple calls carry it to the other Mac as a
  // folder copy (cliRemoteFolder.ts), never as this checkout's work copy.
  // A list carries none, and the look for one reads the shell's folder.
  const folderRoot = options.listsOnly ? null : remoteFolderRootFor(options, machine, roots, localOriginUrl);
  const folderId = folderRoot ? remoteFolderId(folderRoot) : null;
  // Set by the first Apple or follow call of the folder: until then this connection is an ordinary one
  // (a non-Apple command run from the same folder keeps its own project scope and proof place).
  let folderInUse = false;
  /**
   * A folder copy is the machine's, not a project's: any project there may take it. Once
   * one has, every call of the folder goes to that same project (its preview runs there).
   * Kept in memory once read or picked (undefined: not read yet; null: none), so a project
   * picked again after the saved one went away is used by later calls, saved or not.
   */
  let folderRoute: string | null | undefined;
  const folderScope = async (): Promise<JsonObject> => {
    if (folderRoute === undefined) folderRoute = folderId ? folderRouteProject(await folderMachine(), folderId) : null;
    return folderRoute ? { kind: "project", selector: folderRoute } : { kind: "anyProject", originUrl: null };
  };
  /**
   * The Mac's account key: the folder's follower and project there are kept
   * under it, so `--machine "Mac Studio"` and its key name the same ones.
   * The name as typed when the account list cannot be read.
   */
  let folderMachineKey: string | null = null;
  const folderMachine = async (): Promise<string> => {
    if (folderMachineKey) return folderMachineKey;
    const roster = await socketClient.request("machines.list", { includeProjects: false }).catch(() => null);
    const listed = isRecord(roster) && roster.state === "ok" && Array.isArray(roster.machines)
      ? roster.machines.filter(isRecord) as unknown as AdeAccountMachine[]
      : null;
    let key: string | null = null;
    try {
      key = listed ? asString(selectAccountMachine(listed, machine).machineKey) : null;
    } catch {
      // No such machine, or several: the call itself says so.
    }
    folderMachineKey = key ?? machine;
    return folderMachineKey;
  };

  /**
   * Refuse borrowing another DAEX Cloud lane's computer for remote work
   * (shells, screens, App Control, simulators, emulators, file sync). Each
   * cloud lane's computer is private to that lane; reading or messaging a chat
   * on a cloud lane does not pass through this guard. Fails closed when the
   * cloud computer list cannot be verified (except when the account has no
   * DAEX Cloud access at all). The same read says which system runs there
   * (`targetSystem`; null when the list does not say).
   */
  let targetSystem: NeededSystem | null = null;
  let checkedMachineKey: string | null = null;
  let remoteWorkCloudCheck: Promise<void> | null = null;
  const assertNotCloudLaneForRemoteWork = (): Promise<void> => {
    if (!remoteWorkCloudCheck) {
      remoteWorkCloudCheck = (async () => {
        const [roster, cloudCheck] = await Promise.all([
          socketClient.request("machines.list", { includeProjects: false }).catch(() => null),
          readCloudComputerKeysChecked(socketClient),
        ]);
        const listed = isRecord(roster) && roster.state === "ok" && Array.isArray(roster.machines)
          ? roster.machines.filter(isRecord) as unknown as AdeAccountMachine[]
          : null;
        let selected: AdeAccountMachine | null = null;
        try {
          if (listed) selected = selectAccountMachine(listed, machine);
        } catch (error) {
          if (error instanceof AmbiguousAccountMachineError) throw new CliUsageError(error.message);
        }
        // A vanished key can still match another computer's name or device ID.
        if (options.deviceMachineKey && selected?.machineKey !== options.deviceMachineKey) {
          throw new CliUsageError("Could not confirm the saved computer on this account. Check the device choice before running this command.");
        }
        if (options.macApp && neededSystemOfPlatform(selected?.platform) !== "mac") {
          throw new CliUsageError("Could not verify the selected computer is a Mac. Use daex devices ask mac or pass --machine <Mac>.");
        }
        if (!selected) return;
        // Keep every step of this operation on the computer we checked, even
        // if its display name changes between the sync and the device call.
        checkedMachineKey = selected.machineKey;
        folderMachineKey = selected.machineKey;
        targetSystem = neededSystemOfPlatform(selected.platform);
        if (cloudCheck.state === "no_cloud") return;
        if ((selected as unknown as Record<string, unknown>).isThisMachine === true) return;
        const key = selected.machineKey.toLowerCase();
        // A borrowed DAEX Cloud runner explicitly ensured for THIS chat is allowed;
        // every cloud lane's computer and every other chat's runner stays strictly refused.
        if (options.cloudRunner?.machineKey && options.cloudRunner.machineKey.toLowerCase() === key) return;
        if (cloudCheck.state === "unknown") {
          const label = selected.name?.trim() || machine;
          throw new CliToolError(
            `Couldn't verify whether ${label} is a private ${BRAND.CLOUD_NAME} lane computer right now, so the command did not run. Try again in a moment.`,
            { machine: selected.machineKey },
          );
        }
        if ([...cloudCheck.keys].some((cloudKey) => cloudKey.toLowerCase() === key)) {
          const label = selected.name?.trim() || machine;
          throw new CliUsageError(
            `${label} is a private ${BRAND.CLOUD_NAME} computer: it belongs to one lane or personal chat. Remote shells, screens, App Control, simulators, emulators and file sync run on your own machines or via --machine cloud (the borrowed runner for this lane or personal chat).`,
          );
        }
      })();
    }
    return remoteWorkCloudCheck;
  };

  /**
   * Whether this call may start a sleeping cloud computer: never under
   * `--no-wake`; every call of a command that does work there (its lookups
   * too, such as the lane a chat create starts in: `machineCommandWakes`);
   * else the brain decides by the call (`machineCallStartsComputer`). A
   * terminal read or list never starts one: it follows a command already
   * running there (`shell start --wait` polls), so a wake budget on each poll
   * only stretched a lost link into minutes of waiting.
   */
  const wakeFor = (method: string, params: JsonObject | undefined, rules: MachineCallRules): { wake?: boolean; mayWake: boolean } => {
    // Borrowed DAEX Cloud runners are started/woken exclusively through the
    // approval-gated `cloud.runner_ensure` path — never let `machines.call`
    // silently wake one behind the spend gate if it slept in between.
    if (options.machineNoWake || options.cloudRunner) return { wake: false, mayWake: false };
    // No `wake` sent: the brain answers a sleeping computer as it does any read.
    if (isTerminalPollCall(method, params)) return { mayWake: false };
    if (options.machineCommandWakes || options.machineClone) return { wake: true, mayWake: true };
    return { mayWake: rules.machineCallStartsComputer(method, params) };
  };

  /** The other machine's answer, and its display name when the brain says it. */
  let targetName = options.cloudRunner?.label ?? machine;
  /**
   * A computer's first command makes this chat's copy of its code there, which
   * can take minutes. The command itself hasn't run then, so it is sent again
   * until the copy is ready. On poll retries, strip `bundleBase64` so we don't
   * re-upload up to ~21 MiB every 5s; if the target later restarted and asks
   * for the commit (`commit_not_on_origin`), re-attach `bundleBase64` once.
   */
  const callRemoteAnswer = async (method: string, params?: JsonObject): Promise<{ result: unknown; machineName: string | null }> => {
    const giveUpAt = Date.now() + WORK_COPY_READY_WAIT_MS;
    const stripped = withoutBundleBase64(params);
    let currentWithBundle = params;
    let hasBundle = stripped !== params;
    let sendParams = params;
    let lazyAttached = false;
    let reattachedAfterStrip = false;
    for (let told = false; ; told = true) {
      try {
        return await callRemoteAnswerOnce(method, sendParams);
      } catch (error) {
        if (isCommitNotOnOrigin(error) && Date.now() < giveUpAt) {
          if (!reattachedAfterStrip && hasBundle && sendParams === stripped) {
            reattachedAfterStrip = true;
            sendParams = currentWithBundle;
            continue;
          }
          // Head-only calls (taps, screenshots, status, first `files push`) omit
          // `bundleBase64` on the first try to avoid repacking/re-uploading when
          // the peer already has the work copy. If the peer doesn't have the
          // unpushed commit yet (and not `--code as-is`), lazily pack once —
          // keeping restart-recovery reattachment independent of initial lazy packing.
          const info = remoteWorkHeadForLazyBundle(params);
          if (!lazyAttached && !hasBundle && !options.cloudRunner && !isWorkspaceSyncRemoteWork(params) && info) {
            const lazyBundle = packUnpushedHeadBundle(roots.workspaceRoot, info.head);
            if (lazyBundle) {
              const attached = withAttachedBundleBase64(params, lazyBundle);
              if (attached !== params) {
                lazyAttached = true;
                currentWithBundle = attached;
                hasBundle = true;
                sendParams = attached;
                continue;
              }
            }
          }
        }
        if (!isWorkCopyPreparing(error) || Date.now() >= giveUpAt) throw error;
        if (!told) process.stderr.write(`· Copying this chat's code to ${targetName} for the first time. The command runs when it's there.\n`);
        if (hasBundle) sendParams = stripped;
        await new Promise((resolve) => setTimeout(resolve, WORK_COPY_READY_POLL_MS));
      }
    }
  };
  const callRemoteAnswerOnce = async (method: string, params?: JsonObject): Promise<{ result: unknown; machineName: string | null }> => {
    // A verb that runs long there too (an iOS build, a Gradle install, a test
    // run): this brain waits that verb's own budget for it, so this end
    // waits longer still, and says on stderr that it is waiting.
    const label = remoteCallLabel(method, params);
    const longBudgetMs = remoteMachineLongCallBudgetMs(label);
    const progress = longBudgetMs != null && label ? startRemoteWaitProgress(label, machine) : null;
    // Loaded only on a --machine call, as the brain's own copy is (`cli.ts`).
    const rules = await import("./services/account/agentMachineBridge");
    const { wake, mayWake } = wakeFor(method, params, rules);
    const asFolder = folderInUse && isFolderCall(method, params);
    const scope = asFolder ? await folderScope() : machineCallScopeFor(method, params, options, localOriginUrl);
    // Every budget the brain spends on the call (a start, the connects, a clone, the command), and a margin.
    // A borrowed DAEX Cloud runner auto-clones missing repos on repo-scoped calls, so include the clone budget.
    const mayAutoClone = scope.kind === "repo" && Boolean(options.cloudRunner);
    const outerMs = rules.machineCallOuterBudgetMs({
      timeoutMs: options.timeoutMs,
      label,
      mayWake,
      clone: options.machineClone === true || method === "projects.clone" || mayAutoClone,
    });
    try {
      const answer = await socketClient.request("machines.call", {
        machine: checkedMachineKey ?? machine,
        scope,
        request: { method, params: withoutLocalPaths(params) },
        timeoutMs: options.timeoutMs,
        ...(options.machineClone ? { clone: true, cloneDir: options.cloneDir } : {}),
        ...(wake !== undefined ? { wake } : {}),
      }, { timeoutMs: Math.max(options.timeoutMs, outerMs) });
      const machineName = isRecord(answer) && isRecord(answer.machine) ? asString(answer.machine.name) : null;
      if (machineName) targetName = machineName;
      const projectThere = isRecord(answer) && isRecord(answer.project) ? asString(answer.project.projectId) : null;
      const rootPath = isRecord(answer) && isRecord(answer.project) ? asString(answer.project.rootPath) : null;
      if (rootPath && options.cloneDestinations && (scope.kind === "repo" || scope.kind === "project")) {
        if (!options.json && options.cloneDestinations.get(targetName) !== rootPath) {
          process.stderr.write("daex: " + targetName + " project folder: " + rootPath + "\n");
        }
        options.cloneDestinations.set(targetName, rootPath);
      }
      if (projectThere && options.machineWorkCopy && isScratchShell(method, params)) options.machineWorkCopy.scratchProject = projectThere;
      if (asFolder && scope.kind === "anyProject" && projectThere) {
        folderRoute = projectThere;
        rememberFolderRouteProject(await folderMachine(), folderId!, projectThere);
      }
      return { result: isRecord(answer) && "result" in answer ? answer.result : answer, machineName };
    } catch (error) {
      // The project there that took the folder is gone (closed, removed): pick one again.
      if (!(asFolder && scope.kind === "project" && /has no project/.test(error instanceof Error ? error.message : String(error)))) {
        throw machineRefusal(error, machine);
      }
      // Next call asks any project (so this retry happens at most once).
      folderRoute = null;
      rememberFolderRouteProject(await folderMachine(), folderId!, null);
    } finally {
      progress?.();
    }
    // Reached only when the project there that took the folder is gone (once: the retry asks any project).
    return await callRemoteAnswer(method, params);
  };
  const callRemote = async (method: string, params?: JsonObject): Promise<unknown> =>
    (await callRemoteAnswer(method, params)).result;

  /**
   * Whether this machine's source brain owns live workspace sync for code
   * calls. Newer brains answer `machines.workspaceSync` with `{ version: 1 }`;
   * an older brain has no such method (or no active chat), so callers take the
   * explicitly labeled legacy one-way work-copy path instead.
   */
  let workspaceSyncSupport: Promise<boolean> | null = null;
  const supportsWorkspaceSync = (): Promise<boolean> => {
    workspaceSyncSupport ??= socketClient.request("machines.workspaceSync", {}, { timeoutMs: 2_000 })
      .then((answer) => isRecord(answer) && answer.version === 1)
      .catch(() => false);
    return workspaceSyncSupport;
  };

  /**
   * The work-copy args for a call there (`withRemoteAppleArgs`, …), which read
   * this checkout first. When that read refuses (no git checkout here), a
   * mistyped `--machine MacBok` is the likelier cause and the one to name:
   * the account's machine list is read once, and a name it has no machine
   * for is the answer instead of "… is not a Git checkout".
   */
  const remoteWorkArgs = async <T>(read: () => T): Promise<T> => {
    try {
      return read();
    } catch (error) {
      if (!(error instanceof CliUsageError)) throw error;
      const roster = await socketClient.request("machines.list", { includeProjects: false }).catch(() => null);
      const listed = isRecord(roster) && roster.state === "ok" && Array.isArray(roster.machines)
        ? roster.machines.filter(isRecord) as unknown as AdeAccountMachine[]
        : null;
      if (listed) {
        let found = true;
        try {
          selectAccountMachine(listed, machine);
        } catch (miss) {
          found = miss instanceof AmbiguousAccountMachineError;
        }
        if (!found) {
          const names = listed.map((entry) => asString((entry as { name?: unknown }).name) ?? entry.machineKey).filter(Boolean);
          throw new CliUsageError(
            `There is no machine named "${machine}" on your ${BRAND.NAME} account.${names.length ? ` Machines: ${names.join(", ")}.` : ""} `
            + `\`${BRAND.CLI} machines list --text\` shows them.`,
          );
        }
      }
      throw error;
    }
  };

  /** Each `--code as-is` line once, however many calls of this command report it. */
  const asIsLinesPrinted = new Set<string>();
  const printAsIsOnce = (line: string): void => {
    if (asIsLinesPrinted.has(line)) return;
    asIsLinesPrinted.add(line);
    process.stderr.write(`${line}\n`);
  };

  /**
   * A call run with `--code as-is`: the answer says which commit the copy
   * there is on, and this end says on stderr (and in `workCopy.asIs`) when
   * that is not this checkout's code. A failed call names no commit, so its
   * warning says the failure may come from other code. `call`: the call to
   * make when it is not a plain one (a verb whose proof is filed here).
   */
  const callRemoteCheckingAsIs = async (
    method: string,
    params: JsonObject,
    call: () => Promise<{ result: unknown; machineName: string | null }> = () => callRemoteAnswer(method, params),
  ): Promise<unknown> => {
    if (!asksForCopyHead(params)) return (await call()).result;
    let answered: Awaited<ReturnType<typeof call>>;
    try {
      answered = await call();
    } catch (error) {
      printAsIsOnce(asIsFailureWarning(machine));
      throw error;
    }
    const where = answered.machineName ?? machine;
    const { result } = answered;
    const record = appleActionResult(result);
    // A failed answer that still names its copy (a failed build) is reported like any other.
    if (!record || !isRecord(record.workCopy)) {
      if (isRecord(result) && (result.isError === true || result.ok === false)) printAsIsOnce(asIsFailureWarning(where));
      return result;
    }
    const { asIs, note } = asIsCodeReport(record.workCopy, readLocalCodeAtHead(roots.workspaceRoot), where);
    const line = asIs.warning ?? (options.json === true ? null : note);
    if (line) printAsIsOnce(line);
    return withAppleActionResult(result, { ...record, workCopy: { ...record.workCopy, asIs } });
  };

  /**
   * The lane a chat with none named starts in there: a cloud computer's own
   * lane, which it names itself (`defaultLaneId`), else the project's main
   * checkout (cloned first under --clone, like any call).
   */
  const remoteDefaultLaneId = async (): Promise<string> => {
    const listed = unwrapToolResult(await callRemote("ade/actions/call", { name: "list_lanes", arguments: {} }));
    const named = isRecord(listed) ? asString(listed.defaultLaneId) : null;
    if (named) return named;
    const lanes = isRecord(listed) && Array.isArray(listed.lanes) ? listed.lanes : listed;
    const primary = Array.isArray(lanes) ? lanes.find((lane) => isRecord(lane) && lane.laneType === "primary") : null;
    const laneId = isRecord(primary) ? asString(primary.id) : null;
    if (!laneId) {
      throw new CliUsageError(
        `The project on ${machine} has no main checkout to start the chat in. Pass --lane <lane there> (see \`daex lanes list --machine ${JSON.stringify(machine)}\`).`,
      );
    }
    return laneId;
  };

  let localProjectId: string | null = null;
  /**
   * This folder's project here, where proof made there is filed. A folder
   * that is no project here refuses with how to add it; a capture that
   * already ran there is still answered (`fileCaptureHere` says it was not filed).
   */
  const ensureLocalProject = async (): Promise<string> => {
    if (localProjectId) return localProjectId;
    // A person's own folder is never made a project for proof: the proof goes
    // to the project this command runs from (the lane's), as a proof here would.
    const proofRoot = folderInUse ? shellProjectRoot() : roots.projectRoot;
    const registered = await socketClient.request(
      "projects.add",
      automaticProjectRegistrationParams(proofRoot),
    ).catch((error: unknown) => {
      if (!isProjectNotRegisteredError(error)) throw error;
      throw new CliUsageError(
        `${proofRoot} is not a ${BRAND.NAME} project on this computer, so proof made on ${machine} has nowhere to go here. `
        + `Run this from a project folder, add it (${BRAND.CLI} projects add ${quoteShellArg(proofRoot)}), or pass --no-proof.`,
      );
    });
    localProjectId = isRecord(registered) ? asString(registered.projectId) : null;
    if (!localProjectId) throw new Error("This machine's brain did not register the project to file proof in.");
    return localProjectId;
  };
  const callLocalProject = async (method: string, params: JsonObject): Promise<unknown> =>
    await socketClient.request(method, withProjectId(params, await ensureLocalProject()));

  const fetchRemoteCapture = async (remotePath: string, tempDir: string, index: number): Promise<string> => {
    // The name only (the path is the other machine's, in its own separator),
    // numbered so two captures with one name cannot overwrite each other.
    const localPath = path.join(tempDir, `${index}-${path.basename(remotePath.replace(/\\/g, "/"))}`);
    return await fetchRemoteCaptureTo(remotePath, localPath);
  };

  /** Read a capture this caller made there back into `localPath` here. */
  const fetchRemoteCaptureTo = async (remotePath: string, localPath: string): Promise<string> => {
    const handle = fs.openSync(localPath, "w");
    try {
      let offset = 0;
      for (;;) {
        const chunk = unwrapToolResult(await callRemote("ade/actions/call", {
          name: "read_remote_caller_capture",
          arguments: { path: remotePath, offset },
        }));
        if (!isRecord(chunk) || typeof chunk.dataBase64 !== "string" || chunk.offset !== offset) {
          throw new Error(`${machine} did not return the capture at ${remotePath}.`);
        }
        const bytes = Buffer.from(chunk.dataBase64, "base64");
        if (offset + bytes.length > MAX_REMOTE_CAPTURE_BYTES) {
          throw new Error(`${machine}'s capture at ${remotePath} is over ${MAX_REMOTE_CAPTURE_BYTES / (1024 * 1024)} MiB; it stays there.`);
        }
        fs.writeSync(handle, bytes, 0, bytes.length, offset);
        offset += bytes.length;
        if (chunk.done === true || bytes.length === 0) break;
      }
    } finally {
      fs.closeSync(handle);
    }
    return localPath;
  };

  /**
   * Where the drawer here authorizes filed proof from. A folder run names the
   * person's app folder as its workspace, but its proof is the chat's: sent
   * without that folder, the brain files it in the chat's own lane.
   */
  const proofRootArgs = (): JsonObject => {
    const args: JsonObject = proofCallerRootArgs();
    if (folderInUse && folderRoot && typeof args.callerRoot === "string" && samePathOnPlatform(realPathOf(args.callerRoot), realPathOf(folderRoot))) {
      return { callerRootSource: "the chat's own lane (the command named the person's app folder)" };
    }
    return args;
  };

  const fileRemoteCapturesHere = async (params: JsonObject): Promise<unknown> => {
    const toolArgs = isRecord(params.arguments) ? params.arguments : {};
    const inputs = Array.isArray(toolArgs.inputs) ? toolArgs.inputs.filter(isRecord) : [];
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-remote-proof-"));
    try {
      const localInputs: JsonObject[] = [];
      for (const [index, input] of inputs.entries()) {
        const remotePath = asString(input.path);
        if (!remotePath) {
          localInputs.push(input);
          continue;
        }
        localInputs.push({
          ...input,
          path: await fetchRemoteCapture(remotePath, tempDir, index),
          metadata: { ...(isRecord(input.metadata) ? input.metadata : {}), capturedOnMachine: machine },
        });
      }
      return await callLocalProject("ade/actions/call", {
        ...params,
        arguments: { ...toolArgs, inputs: localInputs, ...proofRootArgs() },
      });
    } finally {
      // The proof is filed (copied into the store) or it failed; either way the
      // copies are scratch. A scanner holding one on Windows must not turn a
      // filed proof into an error.
      try {
        fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch {
        // Left in the OS temp dir, which the OS reclaims.
      }
    }
  };

  /**
   * App Control files its proof where it runs (`captureProof`), which on
   * another machine is that machine's drawer. Instead, observe the app there
   * (a capture registered to this caller), read the frame back, and file it
   * here like any other remote capture. This lives in the connection rather
   * than the `app-control proof` plan because plan builders are deliberately
   * unaware of machines: the same plan runs here or anywhere.
   */
  const fileRemoteAppControlProofHere = async (params: JsonObject): Promise<unknown> => {
    const toolArgs = isRecord(params.arguments) ? params.arguments : {};
    const proofArgs = isRecord(toolArgs.args) ? toolArgs.args : {};
    const caption = asString(proofArgs.caption);
    const { caption: _caption, ...observeArgs } = proofArgs;
    const observed = unwrapToolResult(await callRemote("ade/actions/call", {
      name: "run_ade_action",
      arguments: {
        ...toolArgs,
        action: "observe",
        args: { ...observeArgs, includeDom: false, includeDiagnostics: false },
      },
    }));
    const shot = isRecord(observed) && isRecord(observed.result) ? observed.result : observed;
    const filePath = isRecord(shot) ? asString(shot.filePath) : null;
    if (!filePath) throw new Error(`${machine} took no App Control screenshot to file.`);
    const title = caption ?? `App Control screenshot · ${asString(isRecord(shot) ? shot.title : null) ?? machine}`;
    return await fileRemoteCapturesHere({
      name: "ingest_computer_use_artifacts",
      arguments: {
        backendStyle: "manual",
        backendName: APP_CONTROL_PROOF_BACKEND_NAME,
        toolName: "app-control proof",
        inputs: [{ kind: "screenshot", title, description: title, path: filePath }],
      },
    });
  };

  /**
   * File one capture read back from another machine in THIS chat's drawer.
   * Answers the id filed here, or null when the drawer refused it.
   */
  const fileCaptureHere = async (
    input: { kind: "screenshot" | "video_recording"; title: string; description: string; path: string; mimeType: string; metadata: JsonObject },
    filing: { backendName: string; toolName: string; where: string; noun?: "capture" | "recording" },
  ): Promise<string | null> => {
    try {
      const filed = unwrapToolResult(await fileRemoteCapturesHere({
        name: "ingest_computer_use_artifacts",
        arguments: { backendStyle: "manual", backendName: filing.backendName, toolName: filing.toolName, inputs: [input] },
      }));
      return firstFiledArtifactId(filed);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Bytes read back are filed as an attach, so a screen that has not
      // changed since the last shot is refused as a duplicate; that earlier
      // proof shows exactly these pixels, so it is the one to cite.
      const duplicateOf = message.includes(PROOF_DUPLICATE_CODE)
        ? /ade-proof:\/\/([0-9a-f-]{36})/iu.exec(message)?.[1] ?? null
        : null;
      // The capture is what was asked for; a drawer that refused it is said, not thrown.
      if (!duplicateOf) {
        process.stderr.write(`Could not file the ${filing.toolName} ${filing.noun ?? "capture"} from ${filing.where} as proof here: ${message}\n`);
      }
      return duplicateOf;
    }
  };

  const fileOneRemoteAppleCaptureHere = (
    where: string,
    input: Parameters<typeof fileCaptureHere>[0],
    toolName: string,
  ): Promise<string | null> => fileCaptureHere(input, { backendName: "ade-ios-simulator", toolName, where });

  /**
   * `ade apple screenshot --out <path> --machine …`: the shot is a file on
   * that Mac. Its bytes are read back (as a proof capture's are) into `--out`
   * here, so the copy the plan makes finds it.
   */
  const bringRemoteScreenshotHere = async (answer: unknown, copyTo: string): Promise<unknown> => {
    if (isRecord(answer) && (answer.isError === true || answer.ok === false)) return answer;
    const record = appleActionResult(answer);
    const remotePath = record ? asString(record.filePath) : null;
    if (!record || !remotePath) return answer;
    fs.mkdirSync(path.dirname(copyTo), { recursive: true });
    // Beside the target, renamed when whole: a failed read leaves no half file at --out.
    const partPath = `${copyTo}.ade-part-${process.pid}`;
    try {
      await fetchRemoteCaptureTo(remotePath, partPath);
      fs.renameSync(partPath, copyTo);
    } catch (error) {
      fs.rmSync(partPath, { force: true });
      throw new CliToolError(
        `The screenshot was taken on ${machine}, at ${remotePath} there, but could not be copied to ${copyTo} here: `
          + `${error instanceof Error ? error.message : String(error)}. Leave out --out (the proof drawer here has the shot unless --no-proof).`,
        { machine },
      );
    }
    return withAppleActionResult(answer, { ...record, filePath: copyTo, savedFrom: `${remotePath} on ${machine}` });
  };

  /**
   * The Apple verbs that file proof (`screenshot`, `captureProofBundle`,
   * `duoAppStoreScreenshots`, `recordStop`) file it where they run, which on
   * another machine is that machine's drawer: the chat would cite an id its
   * own machine has never heard of. So the verb runs there with `proof: false`,
   * the files it made are read back, and each is filed in THIS chat's drawer;
   * the answer carries the ids filed here.
   */
  const fileRemoteAppleProofHere = async (params: JsonObject, action: AppleProofAction): Promise<unknown> => {
    const toolArgs = isRecord(params.arguments) ? params.arguments : {};
    const actionArgs = isRecord(toolArgs.args) ? toolArgs.args : {};
    const { result: answer, machineName } = await callRemoteAnswer("ade/actions/call", {
      ...params,
      arguments: { ...toolArgs, args: { ...actionArgs, proof: false } },
    });
    if (isRecord(answer) && (answer.isError === true || answer.ok === false)) return answer;
    const record = appleActionResult(answer);
    if (!record) return answer;
    const where = machineName ?? machine;
    const capturedAt = asString(record.capturedAt);
    const caption = asString(actionArgs.caption);
    const stillInput = (filePath: string, title: string, metadata: JsonObject) => ({
      kind: "screenshot" as const,
      title,
      description: `Screen of the Apple device on ${where}${capturedAt ? ` at ${capturedAt}` : ""}.`,
      path: filePath,
      mimeType: "image/png",
      metadata,
    });

    if (action === "screenshot" || action === "captureProofBundle") {
      const filePath = asString(action === "screenshot" ? record.filePath : record.screenshotPath);
      if (!filePath) return answer;
      const title = caption ?? `${action === "screenshot" ? "Simulator screenshot" : "Simulator proof bundle"} · ${where}`;
      const proofArtifactId = await fileOneRemoteAppleCaptureHere(where, stillInput(filePath, title, {
        udid: asString(record.deviceUdid),
        width: typeof record.width === "number" ? record.width : null,
        height: typeof record.height === "number" ? record.height : null,
        capturedAt,
        ...(action === "captureProofBundle" && asString(record.dir) ? { bundleDir: asString(record.dir) } : {}),
      }), action === "screenshot" ? "apple screenshot" : "apple proof-bundle");
      return withAppleActionResult(answer, { ...record, proofArtifactId });
    }

    if (action === "duoAppStoreScreenshots") {
      const shots = Array.isArray(record.shots) ? record.shots.filter(isRecord) : [];
      const filedShots: JsonObject[] = [];
      for (const shot of shots) {
        const filePath = asString(shot.filePath);
        const display = asString(shot.display) ?? "panel";
        const width = typeof shot.width === "number" ? shot.width : 0;
        const height = typeof shot.height === "number" ? shot.height : 0;
        const proofArtifactId = filePath
          ? await fileOneRemoteAppleCaptureHere(where, stillInput(filePath, `App Store · iPhone Duo ${display} display ${width}×${height} · ${where}`, { display, width, height }), "apple app-store-shots")
          : null;
        filedShots.push({ ...shot, proofArtifactId });
      }
      return withAppleActionResult(answer, { ...record, shots: filedShots });
    }

    // recordStop: a discarded or failed recording has no file to file.
    const videoPath = asString(record.path);
    if (!videoPath || actionArgs.discard === true || asString(record.lastError)) return answer;
    const durationMs = typeof record.durationMs === "number" ? record.durationMs : null;
    const proofArtifactId = await fileOneRemoteAppleCaptureHere(where, {
      kind: "video_recording",
      title: asString(record.label) ?? `Simulator recording · ${where}`,
      description: `Screen recording of the Apple device on ${where}.`,
      path: videoPath,
      mimeType: "video/mp4",
      metadata: { udid: asString(record.udid), durationMs, recordingId: asString(record.id) },
    }, "apple record-stop");
    return withAppleActionResult(answer, { ...record, proof: proofArtifactId != null, proofArtifactId });
  };

  /**
   * The Android verbs that file proof (`screenshot`, `captureProofBundle`,
   * `recordStop`, `requestRender`, `renderComposePreviews`), on the Apple rule above: run there with
   * `proof: false`, read each file back, file it in THIS chat's drawer, and
   * answer the ids filed here.
   */
  const fileRemoteAndroidProofHere = async (params: JsonObject, action: AndroidProofAction): Promise<unknown> => {
    const toolArgs = isRecord(params.arguments) ? params.arguments : {};
    const actionArgs = isRecord(toolArgs.args) ? toolArgs.args : {};
    const { result: answer, machineName } = await callRemoteAnswer("ade/actions/call", {
      ...params,
      arguments: { ...toolArgs, args: { ...actionArgs, proof: false } },
    });
    if (isRecord(answer) && (answer.isError === true || answer.ok === false)) return answer;
    const record = appleActionResult(answer);
    if (!record) return answer;
    const where = machineName ?? machine;
    const caption = asString(actionArgs.caption);
    const fileOne = (input: Parameters<typeof fileCaptureHere>[0], toolName: string) =>
      fileCaptureHere(input, { backendName: "android-emulator", toolName, where });
    if (action === "screenshot" || action === "captureProofBundle") {
      const filePath = asString(action === "screenshot" ? record.path : record.screenshotPath);
      if (!filePath) return answer;
      const capturedAt = asString(record.capturedAt);
      const proofArtifactId = await fileOne({
        kind: "screenshot",
        title: caption ?? `${action === "screenshot" ? "Android emulator screenshot" : "Android emulator proof bundle"} · ${where}`,
        description: `Screen of the Android emulator on ${where}${capturedAt ? ` at ${capturedAt}` : ""}.`,
        path: filePath,
        mimeType: "image/png",
        metadata: {
          width: typeof record.width === "number" ? record.width : null,
          height: typeof record.height === "number" ? record.height : null,
          capturedAt,
          ...(action === "captureProofBundle" && asString(record.dir) ? { bundleDir: asString(record.dir) } : {}),
        },
      }, action === "screenshot" ? "android screenshot" : "android proof-bundle");
      return withAppleActionResult(answer, { ...record, proofArtifactId });
    }
    if (action === "requestRender") {
      const paths = Array.isArray(record.paths) ? record.paths.map(asString).filter((entry): entry is string => entry != null) : [];
      const ids: string[] = [];
      for (const filePath of paths) {
        const video = /\.(mp4|webm|mov)$/iu.test(filePath);
        const id = await fileOne({
          kind: video ? "video_recording" : "screenshot",
          title: `Android device render · ${where}`,
          description: `3D render of the lane's Android device on ${where}.`,
          path: filePath,
          mimeType: video ? (filePath.toLowerCase().endsWith(".webm") ? "video/webm" : "video/mp4") : "image/png",
          metadata: {},
        }, "android render");
        if (id) ids.push(id);
      }
      return withAppleActionResult(answer, { ...record, filed: ids.length, proofArtifactIds: ids });
    }
    if (action === "storeScreenshots") {
      // Parity: each Play Store screenshot made there is one still here.
      const shots = Array.isArray(record.shots) ? record.shots.filter(isRecord) : [];
      const filed = [];
      for (const shot of shots) {
        const shotPath = asString(shot.filePath);
        const display = asString(shot.display);
        const proofArtifactId = shotPath
          ? await fileOne({
            kind: "screenshot",
            title: `${androidStoreShotCaption(asString(shot.slot), display, shot.width, shot.height)} · ${where}`,
            description: `Play Store screenshot of the Android emulator on ${where}.`,
            path: shotPath,
            mimeType: "image/png",
            metadata: { width: shot.width ?? null, height: shot.height ?? null, slot: asString(shot.slot), display },
          }, "android play-store-shots")
          : null;
        filed.push({ ...shot, proofArtifactId });
      }
      return withAppleActionResult(answer, { ...record, shots: filed });
    }
    if (action === "renderComposePreviews") {
      // P3: each Compose preview the CLI drew there is one still here.
      const module = asString(record.module);
      const images = Array.isArray(record.images) ? record.images.filter(isRecord) : [];
      const filed = [];
      for (const image of images) {
        const imagePath = asString(image.path);
        const fqn = asString(image.fqn) ?? "";
        const proofArtifactId = imagePath
          ? await fileOne({
            kind: "screenshot",
            title: `Compose preview: ${asString(image.name) ?? fqn.split(".").pop() ?? "preview"} · ${where}`,
            description: `${fqn}, rendered from ${module ?? "the lane's module"} on ${where} with no emulator.`,
            path: imagePath,
            mimeType: "image/png",
            metadata: { fqn, module },
          }, "android preview")
          : null;
        filed.push({ ...image, proofArtifactId });
      }
      return withAppleActionResult(answer, { ...record, images: filed });
    }
    // recordStop: a discarded or failed recording has no file to file; each part is one video.
    const segments = Array.isArray(record.segments) ? record.segments.filter(isRecord) : [];
    if (actionArgs.discard === true || segments.length === 0) return answer;
    const ids: string[] = [];
    for (const [index, segment] of segments.entries()) {
      const videoPath = asString(segment.path);
      if (!videoPath) continue;
      const part = segments.length > 1 ? ` (part ${index + 1} of ${segments.length})` : "";
      const id = await fileOne({
        kind: "video_recording",
        title: `${asString(record.label) ?? `Android emulator recording · ${where}`}${part}`,
        description: `Screen recording of the Android emulator on ${where}.`,
        path: videoPath,
        mimeType: "video/mp4",
        metadata: {
          recordingId: asString(record.id),
          durationMs: typeof record.durationMs === "number" ? record.durationMs : typeof segment.durationMs === "number" ? segment.durationMs : null,
          ...(typeof record.wallDurationMs === "number" ? { wallDurationMs: record.wallDurationMs } : {}),
          ...(typeof record.idleCutMs === "number" ? { idleCutMs: record.idleCutMs } : {}),
          // The demo's chapters and how it was made, as a local stop files them.
          ...(isRecord(record.demo) ? { demo: record.demo } : {}),
          ...(segments.length > 1 ? { part: index + 1 } : {}),
        },
      }, "android record-stop");
      if (id) ids.push(id);
    }
    return withAppleActionResult(answer, { ...record, proofArtifactIds: ids });
  };

  /**
   * `ade screen record stop --machine` and `ade app-control record stop
   * --machine`: a captioned recording files itself where it ran, which is
   * the other machine's drawer. So the stop runs there with `proof: false`,
   * the video is read back, and it is filed in THIS chat's drawer under the
   * caption it was started with; the answer carries the id filed here.
   */
  const fileRemoteRecordingHere = async (
    params: JsonObject,
    surface: { backendName: string; toolName: string; label: string },
  ): Promise<unknown> => {
    const toolArgs = isRecord(params.arguments) ? params.arguments : {};
    const actionArgs = isRecord(toolArgs.args) ? toolArgs.args : {};
    const { result: answer, machineName } = await callRemoteAnswer("ade/actions/call", {
      ...params,
      arguments: { ...toolArgs, args: { ...actionArgs, proof: false } },
    });
    if (isRecord(answer) && (answer.isError === true || answer.ok === false)) return answer;
    const record = appleActionResult(answer);
    const filePath = record ? asString(record.filePath) : null;
    const caption = record ? asString(record.caption) : null;
    // No caption is a scratch recording, here as there: nothing is filed.
    if (!record || !filePath || !caption || asString(record.lastError)) return answer;
    const where = machineName ?? machine;
    const proofArtifactId = await fileCaptureHere({
      kind: "video_recording",
      title: caption,
      description: `${surface.label} recording on ${where}.`,
      path: filePath,
      mimeType: "video/mp4",
      metadata: {
        durationMs: typeof record.durationMs === "number" ? record.durationMs : null,
        ...(typeof record.wallDurationMs === "number" ? { wallDurationMs: record.wallDurationMs } : {}),
        ...(typeof record.idleCutMs === "number" ? { idleCutMs: record.idleCutMs } : {}),
      },
    }, { backendName: surface.backendName, toolName: surface.toolName, where, noun: "recording" });
    return withAppleActionResult(answer, { ...record, proofArtifactId });
  };

  /**
   * A group named with no id, sent to another machine: the id that machine
   * already uses for that name, else this machine's, so the two never mint
   * different `grp_*` ids for one workstream. Never an id that machine uses
   * for another group. A read that fails sends the name alone, as before
   * (both sides then derive the same id from it).
   */
  const withSharedWorkGroupId = async (call: NameOnlyWorkGroupCall): Promise<JsonObject> => {
    const listCall = { name: "run_ade_action", arguments: { domain: "session", action: "listWorkGroups", args: {} } };
    const there = await callRemote("ade/actions/call", listCall).then(readWorkGroupRefs).catch(() => null);
    if (!there || there.some((group) => group.key === call.key)) return call.params;
    const here = await callLocalProject("ade/actions/call", listCall).then(readWorkGroupRefs).catch(() => null);
    const local = here?.find((group) => group.key === call.key);
    if (!local || there.some((group) => group.id === local.id)) return call.params;
    return { ...call.params, arguments: { ...call.call, args: { ...call.args, group: { ...call.group, id: local.id } } } };
  };

  /** One `work_copy_file` step of a folder sync there, its tool result unwrapped. */
  let folderMachineName: string | null = null;
  const folderFileCall = async (args: JsonObject): Promise<unknown> => {
    const answer = await callRemoteAnswer("ade/actions/call", { name: "work_copy_file", arguments: args });
    folderMachineName ??= answer.machineName;
    return unwrapToolResult(answer.result);
  };

  /**
   * The folder may go to another Mac: the same rule as a build here
   * (`resolveAppleNamedFolder`: never another lane or another project's lane,
   * DAEX's own data, a filesystem root or the home folder). A folder in the
   * shell's own project (no git origin) may be any of it but DAEX's data or
   * git's (`.ade`, `.daex`, `.git`), outside the shell's own lane.
   */
  let folderChecked = false;
  const assertFolderMaySync = async (): Promise<void> => {
    if (folderChecked || !folderRoot) return;
    const root = realPathOf(folderRoot);
    if (isTooBroadToSend(root)) {
      throw new CliUsageError(`Nothing was sent: ${folderRoot} is too broad; name the app's own folder.`);
    }
    if (isOutsideShellProject(folderRoot)) {
      const { resolveAppleNamedFolder } = await import("../../desktop/src/main/services/apple/appleWorkspace");
      try {
        await resolveAppleNamedFolder({
          requested: root,
          laneRoot: shellLaneRoot(),
          projectRoot: shellProjectRoot(),
          mode: "read",
        });
      } catch (error) {
        throw new CliUsageError(`Nothing was sent: ${error instanceof Error ? error.message : String(error)}`);
      }
    } else {
      const lane = shellLaneRoot();
      const base = lane && pathIsWithinRoot(realPathOf(lane), root) ? realPathOf(lane) : realPathOf(shellProjectRoot());
      if (path.relative(base, root).split(/[\\/]/).some((part) => part === ".ade" || part === ".daex" || part === ".git")) {
        throw new CliUsageError(`Nothing was sent: ${folderRoot} holds ${BRAND.NAME}'s own data; name the app's folder.`);
      }
    }
    folderChecked = true;
  };

  /** Tells the other Mac its copy's packages match the folder's package lists now (null: unknown, an install starts). */
  const markInstalled = async (dependencies: string, epoch?: number | null): Promise<void> => {
    await markFolderInstalled(folderFileCall, folderRoot!, dependencies, epoch).catch(() => undefined);
  };
  /**
   * Marks the copy's packages unknown before an install there starts, and answers the install's
   * epoch. Throws when the mark fails: an install must not start over packages still marked current.
   */
  const markInstallStarting = async (): Promise<number | null> => await markFolderInstalled(folderFileCall, folderRoot!, null);

  /**
   * An Apple call for a person's own folder there: a build verb syncs the
   * folder first (only what changed travels), every other verb but a read
   * about the machine names the folder's copy, and an Expo preview leaves a
   * follower running so each save reaches Metro there.
   */
  const callAppleInFolder = async (params: JsonObject): Promise<unknown> => {
    folderInUse = true;
    const toolArgs = isRecord(params.arguments) ? params.arguments : {};
    const action = asString(toolArgs.action) ?? "";
    const { chatSessionId: _chatSessionId, ...args } = isRecord(toolArgs.args) ? toolArgs.args : {};
    if (action === "expoPreviewStop") {
      // Stopping the preview stops sending edits to it.
      stopFolderFollower(await folderMachine(), folderRoot!);
    }
    if (APPLE_FOLDER_MACHINE_ACTIONS.has(action)) {
      // A status read is about the folder's copy there when it has one, else the machine's.
      const folderStatus = action === "getStatus" || action === "deviceList" ? { remoteWorkFolder: { id: folderId! } } : {};
      const read = await callRemote("ade/actions/call", { ...params, arguments: { ...toolArgs, args: { ...args, ...folderStatus } } });
      return withLocalFolderPath(read, null, folderRoot!);
    }
    const builds = options.machineWorkCopy != null && options.machineWorkCopy.sync !== "none";
    let synced: Awaited<ReturnType<typeof syncFolderToMachine>> | null = null;
    if (builds) {
      await assertFolderMaySync();
      try {
        synced = await syncFolderToMachine(folderFileCall, folderRoot!);
      } catch (error) {
        if (error instanceof CliUsageError || error instanceof CliToolError) throw error;
        throw new CliToolError(error instanceof Error ? error.message : String(error), { machine });
      }
      if (options.json !== true) process.stderr.write(`${folderSyncLine(synced, folderMachineName ?? machine)}\n`);
    }
    // Packages added here since the copy's last install are installed there too.
    const reinstall = action === "expoPreview" && synced?.dependenciesStale ? { install: true, reinstall: true } : {};
    // An install that fails partway still changes the packages there: unknown until one succeeds.
    let installEpoch: number | null = null;
    if ("reinstall" in reinstall) {
      try {
        installEpoch = await markInstallStarting();
      } catch (error) {
        throw new CliToolError(`Nothing was installed: ${error instanceof Error ? error.message : String(error)}`, { machine });
      }
    }
    const folderParams: JsonObject = { ...params, arguments: { ...toolArgs, args: { ...args, ...reinstall, remoteWork: folderRemoteWork(folderId!) } } };
    const { params: appleCall, copyTo } = takeScreenshotCopyTarget(folderParams);
    const proofAction = appleActionFiledAsProof(appleCall);
    let answer: unknown;
    try {
      answer = proofAction
        ? await fileRemoteAppleProofHere(appleCall, proofAction)
        : await callRemote("ade/actions/call", appleCall);
    } catch (error) {
      throw new CliToolError(error instanceof Error ? error.message : String(error), { machine });
    } finally {
      // A failed build can also rewrite a lockfile. Reconcile before handing
      // off to a follower. A sync failure must never replay the build.
      if (synced && !synced.oneWay) {
        try {
          await syncFolderToMachine(folderFileCall, folderRoot!);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          process.stderr.write(`Folder changes still need to sync from ${folderMachineName ?? machine}. ${detail}\n`);
        }
      }
    }
    const failed = isRecord(answer) && (answer.isError === true || answer.ok === false);
    if (!failed && synced && asString(appleActionResult(answer)?.dependenciesInstalledIn)) await markInstalled(synced.dependencies, installEpoch);
    let follows = false;
    // `--code as-is` sends nothing, so nothing follows either.
    if (action === "expoPreview" && !failed && builds) {
      follows = startFolderFollower({
        machine: await folderMachine(),
        root: folderRoot!,
        appPath: asString(args.path),
        mode: asString(args.mode),
        socketPath: options.socketPath ?? null,
        noWake: options.machineNoWake === true,
      }).pid != null;
      if (follows && options.json !== true) {
        process.stderr.write(`Edits you save in ${path.basename(folderRoot!)} reach ${folderMachineName ?? machine} as you go, so Fast Refresh shows them.\n`);
      }
    }
    const record = appleActionResult(answer);
    // Dependencies went into the folder's copy there, not into the folder here.
    const installedThere = record && asString(record.dependenciesInstalledIn)
      ? { dependenciesInstalledIn: `${path.basename(folderRoot!)} on ${folderMachineName ?? machine}` }
      : {};
    const withFolder = record && synced
      ? withAppleActionResult(answer, { ...record, ...installedThere, folderSync: { sent: synced.sent, deleted: synced.deleted, bytes: synced.bytes, ms: synced.ms, followsEdits: follows } })
      : answer;
    // The shot is fetched by its path there; only then are the copy's paths there shown as the folder here.
    const brought = copyTo ? await bringRemoteScreenshotHere(withFolder, copyTo) : withFolder;
    return withLocalFolderPath(brought, synced?.remotePath ?? null, folderRoot!);
  };

  return {
    mode: "runtime-socket",
    get targetMachineName() { return targetName; },
    projectRoot: roots.projectRoot,
    workspaceRoot: roots.workspaceRoot,
    socketPath,
    request: async (method, params) => {
      if (isMachineRuntimeScopedMethod(method) && !method.startsWith("projects.") && !method.startsWith("personalChats.")) {
        // Connection housekeeping (`ade/initialize`, `ping`, …) is this
        // brain's business, not the other machine's.
        return await socketClient.request(method, params);
      }
      // Also cover proof, folder and setup calls that precede the device action.
      if (options.deviceMachineKey || options.macApp) await assertNotCloudLaneForRemoteWork();
      if (method === "ade/actions/call" && params?.name === "ingest_computer_use_artifacts") {
        return await fileRemoteCapturesHere(params);
      }
      if (method === "ade/actions/call" && params && isAppControlCaptureProof(params)) {
        // Observed in this chat's work copy's session there (no checkout needed).
        return await fileRemoteAppControlProofHere(withRemoteAppControlArgs(params, roots.workspaceRoot, null, {
          workspaceSync: await supportsWorkspaceSync(),
        }));
      }
      if (method === "ade/actions/call" && params?.name === "work_copy_file" && isRecord(params.arguments) && params.arguments.op === "folder_follow") {
        // `daex expo follow` (started in the background by a folder preview): edits here reach the copy there.
        if (!folderRoot) throw new CliUsageError(`${BRAND.CLI} expo follow keeps your own app folder in step with another Mac: pass --project-root <folder>.`);
        folderInUse = true;
        await assertFolderMaySync();
        const appPath = asString(params.arguments.path);
        const mode = asString(params.arguments.mode);
        // Changed packages are installed there at once, one install at a time (two package managers in
        // one folder break it). A failed install (no network) is tried again a minute later with the
        // newest package lists; a change saved during that minute waits for it.
        let retryAt = 0;
        let retry: ReturnType<typeof setTimeout> | null = null;
        let stopped = false;
        let installs: Promise<void> = Promise.resolve();
        let installedNow: string | null = null;
        // The package lists the newest sync asks for (null: the copy's already match). An install
        // queued or retried for older lists is dropped, so it never records them over newer ones.
        let wanted: string | null = null;
        const install = async (dependencies: string): Promise<void> => {
          if (dependencies !== wanted || dependencies === installedNow) return;
          // An install that fails partway still changes the packages there: unknown until one succeeds.
          installedNow = null;
          const epoch = await markInstallStarting().catch(() => undefined);
          const answer = epoch === undefined ? null : await callRemote("ade/actions/call", {
            name: "run_ade_action",
            arguments: {
              domain: "ios_simulator",
              action: "expoPreview",
              args: {
                ...(appPath ? { path: appPath } : {}),
                ...(mode ? { mode } : {}),
                install: true,
                reinstall: true,
                remoteWork: folderRemoteWork(folderId!),
              },
            },
          }).catch(() => null);
          if (!answer || (isRecord(answer) && (answer.isError === true || answer.ok === false))) {
            retryAt = Date.now() + 60_000;
            installLater();
            return;
          }
          retryAt = 0;
          installedNow = dependencies;
          await markInstalled(dependencies, epoch);
        };
        const queueInstall = (dependencies: string): Promise<void> => (installs = installs.then(() => install(dependencies)));
        /** Installs the newest package lists asked for once the minute after a failed install is up. */
        const installLater = (): void => {
          if (retry || stopped) return;
          retry = setTimeout(() => {
            retry = null;
            if (wanted && !stopped) void queueInstall(wanted);
          }, Math.max(0, retryAt - Date.now()));
        };
        const followed = await followFolderEdits(folderFileCall, {
          machine: await folderMachine(),
          root: folderRoot,
          mode,
          appPath,
          // A changed package list: install it there and reload the preview on the running Metro.
          onSync: async (synced) => {
            wanted = synced.dependenciesStale ? synced.dependencies : null;
            if (!wanted) return;
            if (retryAt <= Date.now()) return await queueInstall(wanted);
            installLater();
          },
        });
        stopped = true;
        if (retry) clearTimeout(retry);
        await installs;
        return { ...followed, machine };
      }
      if (method === "ade/actions/call" && params?.name === "run_ade_action" && folderRoot && folderId
        && isRecord(params.arguments) && params.arguments.domain === "ios_simulator"
        && !(isRecord(params.arguments.args) && asString(params.arguments.args.laneId))) {
        await assertNotCloudLaneForRemoteWork();
        return await callAppleInFolder(params);
      }
      if (method === "ade/actions/call" && params?.name === "work_copy_file" && isRecord(params.arguments)
        && (params.arguments.op === "push" || params.arguments.op === "pull")) {
        await assertNotCloudLaneForRemoteWork();
        // `ade files push|pull`: run here as a series of chunk steps there.
        const transfer = params.arguments;
        let machineName: string | null = null;
        const call = async (args: JsonObject): Promise<unknown> => {
          const answer = await callRemoteAnswer(method, { name: "work_copy_file", arguments: args });
          machineName ??= answer.machineName;
          return unwrapToolResult(answer.result);
        };
        try {
          const result = transfer.op === "push"
            ? await pushFileToWorkCopy(call, {
              localPath: asString(transfer.localPath) ?? "",
              remotePath: asString(transfer.remotePath) ?? "",
              // The checkout whose commit makes the copy there, as for a shell.
              checkout: roots.workspaceRoot,
            })
            : await pullFileFromWorkCopy(call, {
              remotePath: asString(transfer.remotePath) ?? "",
              localPath: asString(transfer.localPath) ?? "",
            });
          return { ...result, machine: machineName ?? machine };
        } catch (error) {
          if (error instanceof CliUsageError || error instanceof CliToolError) throw error;
          throw new CliToolError(error instanceof Error ? error.message : String(error), { machine });
        }
      }
      if (method === "ade/actions/call" && params && isShellOrTerminalAction(params)) {
        await assertNotCloudLaneForRemoteWork();
        // The checkout the command runs from: the lane worktree, or the project
        // --project-root names (whose remote picked the project there).
        const windowsArgv = targetSystem === "windows" ? options.machineShellArgv ?? null : null;
        const allowBundle = !options.cloudRunner;
        const workCopy = options.machineWorkCopy ?? null;
        const workspaceSync = workCopy != null && !workCopy.scratch && isShellCreateCall(params)
          ? await supportsWorkspaceSync()
          : false;
        const shellParams = await remoteWorkArgs(() => withRemoteShellArgs(params, roots.workspaceRoot, workCopy, windowsArgv, { allowBundle, workspaceSync }));
        try {
          return await callRemoteCheckingAsIs(method, shellParams);
        } catch (error) {
          // The other machine said no (busy copy, unpushed work there, low
          // disk): its sentence is the whole answer, not a connection problem.
          throw new CliToolError(error instanceof Error ? error.message : String(error), { machine });
        }
      }
      if (method === "ade/actions/call" && params?.name === "run_ade_action" && isRecord(params.arguments) && params.arguments.domain === "ios_simulator") {
        await assertNotCloudLaneForRemoteWork();
        const { params: appleCall, copyTo } = takeScreenshotCopyTarget(params);
        const allowBundle = !options.cloudRunner;
        const workspaceSync = await supportsWorkspaceSync();
        const appleParams = await remoteWorkArgs(() => withRemoteAppleArgs(appleCall, roots.workspaceRoot, options.machineWorkCopy ?? null, { allowBundle, workspaceSync }));
        const proofAction = appleActionFiledAsProof(appleParams);
        const answer = await callRemoteCheckingAsIs(method, appleParams, proofAction
          ? async () => ({ result: await fileRemoteAppleProofHere(appleParams, proofAction), machineName: null })
          : undefined);
        return copyTo ? await bringRemoteScreenshotHere(answer, copyTo) : answer;
      }
      if (method === "ade/actions/call" && params?.name === "run_ade_action" && isRecord(params.arguments) && params.arguments.domain === "android_emulator") {
        await assertNotCloudLaneForRemoteWork();
        const allowBundle = !options.cloudRunner;
        const workspaceSync = await supportsWorkspaceSync();
        const androidParams = await remoteWorkArgs(() => withRemoteAndroidArgs(params, roots.workspaceRoot, options.machineWorkCopy ?? null, { allowBundle, workspaceSync }));
        const proofAction = androidActionFiledAsProof(androidParams);
        return await callRemoteCheckingAsIs(method, androidParams, proofAction
          ? async () => ({ result: await fileRemoteAndroidProofHere(androidParams, proofAction), machineName: null })
          : undefined);
      }
      if (method === "ade/actions/call" && params?.name === "run_ade_action" && isRecord(params.arguments) && params.arguments.domain === "mac_desktop") {
        await assertNotCloudLaneForRemoteWork();
        // Pure screen work never needs the caller's repository (Mac, Windows or Linux Desktop).
        const { params: screenCall, copyTo } = takeScreenScreenshotOut(params);
        const screenParams = withRemoteScreenArgs(screenCall, roots.workspaceRoot, {
          allowBundle: !options.cloudRunner,
          workspaceSync: await supportsWorkspaceSync(),
        });
        if (recordingStopFiledAsProof(method, screenParams)) {
          return await fileRemoteRecordingHere(screenParams, { backendName: MAC_DESKTOP_PROOF_BACKEND_NAME, toolName: "desktop record", label: "Desktop screen" });
        }
        const answer = await callRemote(method, screenParams);
        return copyTo ? await bringRemoteScreenshotHere(answer, copyTo) : answer;
      }
      if (method === "ade/actions/call" && params?.name === "run_ade_action" && isRecord(params.arguments) && params.arguments.domain === "app_control") {
        await assertNotCloudLaneForRemoteWork();
        const appControlAction = asString(params.arguments.action) ?? "";
        // Machine-wide reads need no workspace decision.
        const workspaceSync = appControlAction === "getStatus" || appControlAction === "listDrivers"
          ? false
          : await supportsWorkspaceSync();
        const appControlParams = withRemoteAppControlArgs(params, roots.workspaceRoot, options.machineWorkCopy ?? null, { allowBundle: !options.cloudRunner, workspaceSync });
        if (recordingStopFiledAsProof(method, appControlParams)) {
          return await fileRemoteRecordingHere(appControlParams, { backendName: APP_CONTROL_PROOF_BACKEND_NAME, toolName: "app-control record", label: "App Control" });
        }
        return await callRemoteCheckingAsIs(method, appControlParams);
      }
      if (method === "ade/actions/call" && (params?.name === "list_computer_use_artifacts" || params?.name === "review_computer_use_artifact")) {
        // A proof command's verify step checks the drawer it filed into, and a
        // review reads proof from it: this one.
        return await callLocalProject(method, params);
      }
      const groupCall = method === "ade/actions/call" && params ? nameOnlyWorkGroupCall(params) : null;
      if (groupCall) return await callRemote(method, await withSharedWorkGroupId(groupCall));
      if (method === "ade/actions/call" && params && chatCreateCallWithoutLane(params)) {
        // Lane ids are per machine, so a chat create that names none starts in the lane that machine gives.
        return await callRemote(method, withChatCreateLane(params, await remoteDefaultLaneId()));
      }
      return await callRemote(method, params);
    },
    close: () => socketClient.close(),
  };
}

type NameOnlyWorkGroupCall = { params: JsonObject; call: JsonObject; args: JsonObject; group: JsonObject; key: string };

/** A group's name as groups are matched (`normalizeWorkGroupName`, any case). */
function workGroupNameKey(name: unknown): string | null {
  return normalizeWorkGroupName(name)?.toLowerCase() ?? null;
}

/** A `session.setWorkGroup` call that names its group by name only, with its parts; else null. */
function nameOnlyWorkGroupCall(params: JsonObject): NameOnlyWorkGroupCall | null {
  const call = isRecord(params.arguments) ? params.arguments : null;
  if (params.name !== "run_ade_action" || !call || call.domain !== "session" || call.action !== "setWorkGroup") return null;
  const args = isRecord(call.args) ? call.args : null;
  const group = args && isRecord(args.group) ? args.group : null;
  if (!args || !group || normalizeWorkGroupId(group.id)) return null;
  const key = workGroupNameKey(group.name);
  return key ? { params, call, args, group, key } : null;
}

/** Each group's id and name key in a `session.listWorkGroups` answer; throws on an error answer. */
function readWorkGroupRefs(answer: unknown): Array<{ id: string; key: string | null }> {
  let value = unwrapToolResult(answer);
  if (isRecord(value) && "result" in value) value = value.result;
  if (!Array.isArray(value)) throw new Error("listWorkGroups gave no list.");
  return value.flatMap((entry) => {
    const group = isRecord(entry) && isRecord(entry.group) ? entry.group : null;
    const id = group ? normalizeWorkGroupId(group.id) : null;
    return id ? [{ id, key: workGroupNameKey(group?.name) }] : [];
  });
}

/**
 * A JSON-RPC error from `machines.call` is an answer, not a broken connection
 * here: the other machine (or this brain, about reaching it) said no, and its
 * sentence is the whole message. As a `CliToolError` naming the machine it is
 * printed as it is; otherwise the CLI added "run ade doctor … or retry with
 * --socket", which is about this machine and fixes nothing there.
 */
function machineRefusal(error: unknown, machine: string): unknown {
  if (!(error instanceof JsonRpcError)) return error;
  // A DAEX Cloud computer going to sleep (`cloudDeleteFreeze.ts`) refused the call before it ran: one line, not the wrapped code.
  const data = isRecord(error.data) ? error.data : null;
  if (data?.code === CLOUD_COMPUTER_SLEEPING_CODE || error.message.includes(`${CLOUD_COMPUTER_SLEEPING_CODE}: `)) {
    return new CliToolError(CLOUD_COMPUTER_SLEEPING_SENTENCE, { machine, code: CLOUD_COMPUTER_SLEEPING_CODE });
  }
  return new CliToolError(error.message, { machine, ...(error.data !== undefined ? { data: error.data as JsonObject } : {}) });
}

/** How long the first command on a computer waits for the copy of the chat's code there. */
const WORK_COPY_READY_WAIT_MS = 15 * 60_000;
const WORK_COPY_READY_POLL_MS = 5_000;

/** `work_copy_preparing` (`adeRpcServer.ts`): nothing ran, and the copy goes on being made there. An older brain between them drops the code. */
function isWorkCopyPreparing(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const details = error instanceof CliToolError && isRecord(error.details) ? error.details : null;
  const data = details && isRecord(details.data) ? details.data : null;
  return data?.code === "work_copy_preparing" || /^The copy of this chat's code on .+ is still being made/.test(error.message);
}

/** `commit_not_on_origin`: the peer lost the unpushed commit (e.g. brain restarted mid-prepare). */
function isCommitNotOnOrigin(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const details = error instanceof CliToolError && isRecord(error.details) ? error.details : null;
  const data = details && isRecord(details.data) ? details.data : null;
  return data?.code === "commit_not_on_origin" || /Commit [0-9a-f]{7,40} is not on origin/i.test(error.message);
}

/**
 * Returns a copy of `params` without `remoteWork.bundleBase64`, or the exact
 * input reference when no `bundleBase64` is present. Used on `work_copy_preparing`
 * poll retries so polling does not re-upload up to ~21 MiB every 5 seconds.
 */
function withoutBundleBase64(params: JsonObject | undefined): JsonObject | undefined {
  if (!params || !isRecord(params.arguments)) return params;
  // `run_ade_action`: params.arguments.args.remoteWork.bundleBase64
  if (isRecord(params.arguments.args) && isRecord(params.arguments.args.remoteWork)
    && typeof params.arguments.args.remoteWork.bundleBase64 === "string") {
    const { bundleBase64: _dropped, ...restRemoteWork } = params.arguments.args.remoteWork;
    return {
      ...params,
      arguments: {
        ...params.arguments,
        args: { ...params.arguments.args, remoteWork: restRemoteWork },
      },
    };
  }
  // `work_copy_file` push_begin: params.arguments.remoteWork.bundleBase64
  if (isRecord(params.arguments.remoteWork) && typeof params.arguments.remoteWork.bundleBase64 === "string") {
    const { bundleBase64: _dropped, ...restRemoteWork } = params.arguments.remoteWork;
    return {
      ...params,
      arguments: { ...params.arguments, remoteWork: restRemoteWork },
    };
  }
  return params;
}

/** Whether a call carries the new source-brain workspace-sync marker (never lazily pack a bundle for it). */
function isWorkspaceSyncRemoteWork(params: JsonObject | undefined): boolean {
  if (!params || !isRecord(params.arguments)) return false;
  const rw = isRecord(params.arguments.args) && isRecord(params.arguments.args.remoteWork)
    ? params.arguments.args.remoteWork
    : isRecord(params.arguments.remoteWork) ? params.arguments.remoteWork : null;
  return rw?.workspaceSync === true || rw?.deviceOnly === true;
}

/** Extracts `remoteWork.head` eligible for lazy unpushed bundling (skips `--code as-is` `reportHead: true`). */
function remoteWorkHeadForLazyBundle(params: JsonObject | undefined): { head: string } | null {
  if (!params || !isRecord(params.arguments)) return null;
  const rw = isRecord(params.arguments.args) && isRecord(params.arguments.args.remoteWork)
    ? params.arguments.args.remoteWork
    : isRecord(params.arguments.remoteWork)
      ? params.arguments.remoteWork
      : null;
  if (!rw || rw.reportHead === true) return null;
  const head = asString(rw.head);
  return head ? { head } : null;
}

/** Attaches `bundleBase64` onto `remoteWork` for lazy head-only / first file-push retries. */
function withAttachedBundleBase64(params: JsonObject | undefined, bundleBase64: string): JsonObject | undefined {
  if (!params || !isRecord(params.arguments)) return params;
  if (isRecord(params.arguments.args) && isRecord(params.arguments.args.remoteWork)) {
    return {
      ...params,
      arguments: {
        ...params.arguments,
        args: {
          ...params.arguments.args,
          remoteWork: { ...params.arguments.args.remoteWork, fetchRef: null, bundleBase64 },
        },
      },
    };
  }
  if (isRecord(params.arguments.remoteWork)) {
    return {
      ...params,
      arguments: {
        ...params.arguments,
        remoteWork: { ...params.arguments.remoteWork, fetchRef: null, bundleBase64 },
      },
    };
  }
  return params;
}

function isShellOrTerminalAction(params: JsonObject): boolean {
  const toolArgs = isRecord(params.arguments) ? params.arguments : null;
  return params.name === "run_ade_action" && (toolArgs?.domain === "pty" || toolArgs?.domain === "terminal");
}

function isShellCreateCall(params: JsonObject): boolean {
  const toolArgs = isRecord(params.arguments) ? params.arguments : null;
  return params.name === "run_ade_action" && toolArgs?.domain === "pty" && toolArgs.action === "create";
}

const APPLE_PROOF_ACTIONS = ["screenshot", "captureProofBundle", "duoAppStoreScreenshots", "recordStop"] as const;
type AppleProofAction = (typeof APPLE_PROOF_ACTIONS)[number];

/**
 * An Apple action the device's machine would file as proof, so a `--machine`
 * call files it here instead. A caller that already sent `proof: false` (the
 * `proof` plan's own screenshot step, `--no-proof`) files nothing at all.
 */
function appleActionFiledAsProof(params: JsonObject): AppleProofAction | null {
  const toolArgs = isRecord(params.arguments) ? params.arguments : null;
  const args = toolArgs && isRecord(toolArgs.args) ? toolArgs.args : null;
  if (params.name !== "run_ade_action" || toolArgs?.domain !== "ios_simulator" || args?.proof === false) return null;
  const action = asString(toolArgs.action);
  return (APPLE_PROOF_ACTIONS as readonly string[]).includes(action ?? "") ? action as AppleProofAction : null;
}

const ANDROID_PROOF_ACTIONS = ["screenshot", "captureProofBundle", "recordStop", "requestRender", "renderComposePreviews", "storeScreenshots"] as const;
type AndroidProofAction = (typeof ANDROID_PROOF_ACTIONS)[number];

/** An Android action the emulator's machine would file as proof; `proof: false` files nothing at all. */
function androidActionFiledAsProof(params: JsonObject): AndroidProofAction | null {
  const toolArgs = isRecord(params.arguments) ? params.arguments : null;
  const args = toolArgs && isRecord(toolArgs.args) ? toolArgs.args : null;
  if (params.name !== "run_ade_action" || toolArgs?.domain !== "android_emulator" || args?.proof === false) return null;
  const action = asString(toolArgs.action);
  return (ANDROID_PROOF_ACTIONS as readonly string[]).includes(action ?? "") ? action as AndroidProofAction : null;
}

/**
 * `ade apple screenshot --out` names a path HERE (`copyToCallerPath`), which
 * means nothing to the Mac that takes the shot: it is taken off the call and
 * kept for the copy back.
 */
function takeScreenshotCopyTarget(params: JsonObject): { params: JsonObject; copyTo: string | null } {
  const toolArgs = isRecord(params.arguments) ? params.arguments : null;
  const args = toolArgs && isRecord(toolArgs.args) ? toolArgs.args : null;
  if (!toolArgs || !args || !("copyToCallerPath" in args)) return { params, copyTo: null };
  const { copyToCallerPath, ...rest } = args;
  const copyTo = toolArgs.action === "screenshot" ? asString(copyToCallerPath) : null;
  return { params: { ...params, arguments: { ...toolArgs, args: rest } }, copyTo };
}

/**
 * `ade screen screenshot --out <path> --machine …` names a path HERE. Sent on,
 * the other machine wrote the shot under its own work copy at that path glued
 * on (`…/remote-work/…/C:/Users/…`). It is taken off the call, so the shot is
 * taken where that machine keeps them, and kept for the copy back.
 */
function takeScreenScreenshotOut(params: JsonObject): { params: JsonObject; copyTo: string | null } {
  const toolArgs = isRecord(params.arguments) ? params.arguments : null;
  const args = toolArgs && isRecord(toolArgs.args) ? toolArgs.args : null;
  const out = args ? asString(args.out) : null;
  if (!toolArgs || !args || toolArgs.action !== "screenshot" || !out) return { params, copyTo: null };
  const { out: _out, ...rest } = args;
  return { params: { ...params, arguments: { ...toolArgs, args: rest } }, copyTo: path.resolve(out) };
}

/** The action's own record in an `ade/actions/call` answer: `{ structuredContent: { domain, action, result } }` or a bare one. */
function appleActionResult(answer: unknown): JsonObject | null {
  let value: unknown = answer;
  if (isRecord(value) && "structuredContent" in value) value = value.structuredContent;
  if (isRecord(value) && "result" in value && (asString(value.domain) || asString(value.action))) value = value.result;
  return isRecord(value) ? value : null;
}

/** The same answer with the action's record replaced. */
function withAppleActionResult(answer: unknown, next: JsonObject): unknown {
  const replaceIn = (value: unknown): unknown =>
    isRecord(value) && "result" in value && (asString(value.domain) || asString(value.action))
      ? { ...value, result: next }
      : next;
  if (isRecord(answer) && "structuredContent" in answer) {
    return { ...answer, structuredContent: replaceIn(answer.structuredContent) };
  }
  return replaceIn(answer);
}

/** The id of the first artifact an ingest filed. */
function firstFiledArtifactId(value: unknown): string | null {
  const record = appleActionResult(value);
  const artifacts = record && Array.isArray(record.artifacts) ? record.artifacts : [];
  const first = artifacts.find(isRecord);
  return first ? asString(first.artifactId) ?? asString(first.id) : null;
}

/** A recording stop the other machine would file as proof; `proof: false` files nothing at all. */
function recordingStopFiledAsProof(method: string, params: JsonObject): boolean {
  const call = actionCallParts(method, params);
  return call?.name === "run_ade_action" && call.action === "stopRecording" && call.args?.proof !== false;
}

function isAppControlCaptureProof(params: JsonObject | undefined): boolean {
  const toolArgs = params && isRecord(params.arguments) ? params.arguments : null;
  return params?.name === "run_ade_action"
    && toolArgs?.domain === "app_control"
    && toolArgs.action === "captureProof";
}

/** What went wrong, in the words of whatever actually failed. */
export function failureCause(error: unknown): string {
  if (error instanceof CliExecutionError && typeof error.details.cause === "string") return error.details.cause;
  return error instanceof Error ? error.message : String(error);
}

/** One short-lived connection to this machine's brain, for machine-level calls. */
/** How long a list waits for the account's ADE Cloud computers before it shows plain names. */
export const CLOUD_COMPUTER_LIST_BUDGET_MS = 5_000;

/** The `cloud.call` request that lists the account's ADE Cloud computers (a read: it wakes nothing). */
export const CLOUD_COMPUTER_LIST_REQUEST = { action: "list", args: {} } as const;

/**
 * The machine keys of the account's ADE Cloud computers, from the answer of
 * a `cloud.call` list. Empty for no answer, or an account with no ADE Cloud.
 */
export function cloudComputerKeysOf(answer: unknown): ReadonlySet<string> {
  const body = isRecord(answer) && isRecord(answer.result) ? answer.result : answer;
  const machines = isRecord(body) && Array.isArray(body.machines) ? body.machines.filter(isRecord) : [];
  return new Set(machines.map((machine) => asString(machine.machineKey)).filter((key): key is string => key != null));
}

/**
 * The systems this account can start on DAEX Cloud, from the same `cloud.call`
 * list answer: Windows and Android run on a full computer, a Mac and an iPhone
 * only where the account has them. Empty for no answer, or no DAEX Cloud.
 */
export function cloudCanRunOf(answer: unknown): string[] {
  const body = isRecord(answer) && isRecord(answer.result) ? answer.result : answer;
  if (!isRecord(body) || !isRecord(body.account)) return [];
  const account = body.account as unknown as CloudAccountState;
  return [
    "Windows",
    "Linux",
    "Android",
    ...(cloudMacOfferOf(account) ? ["Mac"] : []),
    ...(account.phone?.access === "on" ? ["iPhone"] : []),
  ];
}

/** The line under a machine or device list that names what DAEX Cloud adds to it. */
export function cloudCanRunNote(canRun: unknown): string[] {
  if (!Array.isArray(canRun) || !canRun.length) return [];
  return [`Only if none of these fits, or the person named it: ${ADE_CLOUD_NAME} can run ${canRun.join(", ")}. Agents: read the daex-cloud skill. ${BRAND.NAME}'s card asks the person.`];
}

type CloudComputerKeysCheck =
  | { state: "ok"; keys: ReadonlySet<string> }
  | { state: "no_cloud" }
  | { state: "unknown" };

const CLOUD_COMPUTER_LIST_MAX_ATTEMPTS = 3;
const CLOUD_COMPUTER_LIST_RETRY_DELAYS_MS = [150, 300] as const;

/**
 * Reads cloud computer keys from this machine's brain, distinguishing an
 * account without DAEX Cloud (`no_cloud`) from a transient read/timeout failure
 * (`unknown`) so safety checks fail closed. Retries briefly on transient
 * timeout/error before failing closed.
 */
async function readCloudComputerKeysChecked(client: SocketJsonRpcClient): Promise<CloudComputerKeysCheck> {
  for (let attempt = 0; attempt < CLOUD_COMPUTER_LIST_MAX_ATTEMPTS; attempt += 1) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const raced = await Promise.race([
        client.request("cloud.call", CLOUD_COMPUTER_LIST_REQUEST)
          .then((answer) => ({ kind: "answer" as const, answer }))
          .catch((error: unknown) => ({ kind: "error" as const, error })),
        new Promise<{ kind: "timeout" }>((resolve) => {
          timer = setTimeout(() => resolve({ kind: "timeout" }), CLOUD_COMPUTER_LIST_BUDGET_MS);
          timer.unref?.();
        }),
      ]);
      if (raced.kind === "answer") {
        const body = isRecord(raced.answer) && isRecord(raced.answer.result) ? raced.answer.result : raced.answer;
        if (isRecord(body) && Array.isArray(body.machines)) {
          return { state: "ok", keys: cloudComputerKeysOf(raced.answer) };
        }
        if (isRecord(body) && body.state === "not_connected") {
          return { state: "no_cloud" };
        }
      } else if (raced.kind === "error") {
        const msg = raced.error instanceof Error ? raced.error.message : String(raced.error ?? "");
        if (/isn't available on this account|not signed in|not_connected|unknown domain/i.test(msg)) {
          return { state: "no_cloud" };
        }
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
    const retryDelay = CLOUD_COMPUTER_LIST_RETRY_DELAYS_MS[attempt];
    if (retryDelay !== undefined) {
      await new Promise<void>((resolve) => {
        const waitTimer = setTimeout(resolve, retryDelay);
        waitTimer.unref?.();
      });
    }
  }
  return { state: "unknown" };
}

/** `cloudComputerKeysOf` read from this machine's brain, inside a budget. Empty on any failure. */
export async function readCloudComputerKeys(client: SocketJsonRpcClient): Promise<ReadonlySet<string>> {
  const checked = await readCloudComputerKeysChecked(client);
  return checked.state === "ok" ? checked.keys : new Set();
}

/**
 * The machine rows of a list, each ADE Cloud computer marked `cloud: true`
 * (the `--json` output carries the mark too). Rows are not changed otherwise.
 */
export function markCloudComputers(machines: unknown, cloudKeys: ReadonlySet<string>): unknown {
  if (!Array.isArray(machines) || !cloudKeys.size) return machines;
  return machines.map((machine) => {
    const key = isRecord(machine) ? asString(machine.machineKey) : null;
    return key && cloudKeys.has(key) ? { ...(machine as JsonObject), cloud: true } : machine;
  });
}

/**
 * The name a list shows for a machine. The app shows each ADE Cloud computer
 * as "ADE Cloud" (`adeCloudMachineLabel`), and the computer's own name is its
 * lane's name, so a list here reads "ADE Cloud · <lane>". Any other machine
 * keeps its name. A label only: `--machine` still takes the key or the name.
 */
export function machineListLabel(name: string, cloud: boolean): string {
  if (!cloud) return name;
  // A default saved before the rename reads with the new product name.
  const shown = displayLegacyDefaultName(name);
  if (shown.startsWith(ADE_CLOUD_NAME)) return shown;
  return `${ADE_CLOUD_NAME} · ${shown}`;
}

/**
 * The line under a machine list that shows ADE Cloud computers. An agent sees
 * each cloud lane's own computer (it may need to reach one); the person sees
 * all of them as one machine, "ADE Cloud", in every app. The agent names it
 * the way the person sees it.
 */
export function cloudComputersListNote(anyCloud: boolean): string[] {
  if (!anyCloud) return [];
  return [
    `Each "${ADE_CLOUD_NAME}" row is one cloud lane's own computer (private to that lane — never a target for remote shells, screens, App Control, simulators, emulators or file sync; use --machine cloud to run tools on a borrowed ${ADE_CLOUD_NAME} runner for this chat). People see all of them as one machine, "${ADE_CLOUD_NAME}": call it that when you talk to them.`,
  ];
}

const CLOUD_RUNNER_SELECTORS = new Set(["cloud", "daex cloud", "ade cloud", "daex-cloud", "ade-cloud"]);
const CLOUD_RUNNER_REMOTE_WORK_PRIMARIES = new Set([
  "app-control", "screen", "mac-desktop", "windows-desktop", "desktop",
  "shell", "terminal", "terminals", "android", "emulator", "files", "apple", "simulator", "expo",
]);
const PIXEL_SIZE_RE = /^\d+x\d+$/i;
const SUBCOMMANDS_OWNING_SIZE = new Set(["window", "resize"]);

/** Whether `--machine <value>` names DAEX Cloud itself (not a specific machine). */
export function isCloudRunnerSelector(value: string | null | undefined): boolean {
  return Boolean(value && CLOUD_RUNNER_SELECTORS.has(value.trim().toLowerCase()));
}

/** Whether a primary CLI command supports borrowing a DAEX Cloud runner via `--machine cloud`. */
export function isCloudRunnerRemoteWorkPrimary(primary: string): boolean {
  const canonical = CLI_COMMAND_ALIASES[primary.toLowerCase()] ?? primary.toLowerCase();
  return CLOUD_RUNNER_REMOTE_WORK_PRIMARIES.has(canonical);
}

/**
 * Non-throwing peek for `--os linux|mac` before `--`. Never touches `--size`,
 * so subcommand flags like `daex apple window --size 600x800` are untouched.
 */
export function peekCloudRunnerOs(command: readonly string[]): "linux" | "mac" | null {
  for (let i = 0; i < command.length; i += 1) {
    const token = command[i]!;
    if (token === "--") break;
    const flagName = token.split("=")[0]!;
    if (flagName !== "--os" && flagName !== "--size" && !token.includes("=") && (FREE_TEXT_VALUE_FLAGS.has(flagName) || VALUE_CARRIER_FLAGS.has(flagName))) {
      i += 1;
      continue;
    }
    if (token === "--os") {
      const next = command[i + 1]?.trim().toLowerCase();
      if (next === "linux" || next === "mac") return next;
      i += 1;
    } else if (token.startsWith("--os=")) {
      const val = token.slice("--os=".length).trim().toLowerCase();
      if (val === "linux" || val === "mac") return val;
    }
  }
  return null;
}

/**
 * Pulls `--os <linux|mac>` and `--size <auto|small|medium|large|xlarge>` before `--`
 * for `--machine cloud` runner calls. Leaves subcommand-owned pixel geometry
 * (`--size 600x800` or `window`/`resize` subcommands) and operands owned by
 * value-carrying flags untouched in `command`.
 */
export function extractCloudRunnerFlags(command: readonly string[]): {
  command: string[];
  os: "linux" | "mac" | null;
  size: CloudSizeId | "auto" | null;
} {
  const kept: string[] = [];
  let os: "linux" | "mac" | null = null;
  let size: CloudSizeId | "auto" | null = null;
  let pastDashes = false;
  const sub = (command[1] ?? "").toLowerCase();
  const subOwnsSize = SUBCOMMANDS_OWNING_SIZE.has(sub);
  for (let i = 0; i < command.length; i += 1) {
    const token = command[i]!;
    if (pastDashes) {
      kept.push(token);
      continue;
    }
    if (token === "--") {
      pastDashes = true;
      kept.push(token);
      continue;
    }
    const flagName = token.split("=")[0]!;
    if (flagName !== "--os" && flagName !== "--size" && !token.includes("=") && (FREE_TEXT_VALUE_FLAGS.has(flagName) || VALUE_CARRIER_FLAGS.has(flagName))) {
      kept.push(token);
      if (i + 1 < command.length) kept.push(command[++i]!);
      continue;
    }
    if (token === "--os" || token.startsWith("--os=")) {
      const raw = (token === "--os" ? command[++i] : token.slice("--os=".length))?.trim().toLowerCase() ?? "";
      if (raw !== "linux" && raw !== "mac") throw new CliUsageError("--os takes linux or mac.");
      os = raw;
      continue;
    }
    if (token === "--size" || token.startsWith("--size=")) {
      const rawValue = (token === "--size" ? command[i + 1] : token.slice("--size=".length))?.trim() ?? "";
      if (subOwnsSize || PIXEL_SIZE_RE.test(rawValue)) {
        kept.push(token);
        if (token === "--size" && i + 1 < command.length) {
          kept.push(command[++i]!);
        }
        continue;
      }
      if (token === "--size") i += 1;
      size = rawValue.toLowerCase() === "auto" ? "auto" : cloudRunnerSizeId(rawValue);
      if (!size) {
        throw new CliUsageError(`--size takes auto, ${CLOUD_TIER_IDS.join(", ")}, or a Linux shape id.`);
      }
      continue;
    }
    kept.push(token);
  }
  return { command: kept, os, size };
}

function deviceKindForCloudRunnerPrimary(primary: string): DeviceKind | null {
  if (primary === "app-control") return "app";
  if (primary === "screen" || primary === "mac-desktop" || primary === "windows-desktop" || primary === "desktop") return "screen";
  if (primary === "android" || primary === "emulator") return "android";
  if (primary === "apple" || primary === "simulator" || primary === "expo") return "ios";
  return null;
}

/**
 * Pure flag extraction for `--machine cloud` runner commands: pulls `--os` and
 * `--size` into `options.cloudRunner` BEFORE command planning so `--help`,
 * typos, reads, stops, and `--no-wake` can be checked before touching the cloud.
 */
export function stripCloudRunnerFlags(parsed: ParsedCli): ParsedCli {
  const extracted = extractCloudRunnerFlags(parsed.command);
  if (parsed.options.macApp && extracted.os === "linux") throw new CliUsageError("Mac app work requires --os mac.");
  const os = parsed.options.macApp ? "mac" : extracted.os ?? parsed.options.cloudRunner?.os;
  const size = extracted.size !== null ? extracted.size : (parsed.options.cloudRunner?.size ?? null);
  return {
    ...parsed,
    command: extracted.command,
    options: {
      ...parsed.options,
      cloudRunner: {
        ...(parsed.options.cloudRunner ?? {}),
        ...(os ? { os } : {}),
        ...(size !== null ? { size } : {}),
      },
    },
  };
}

/**
 * Whether a command sent to a borrowed runner needs the caller's code there.
 * Device-only work (`screen`, screenshots, simulator/emulator controls that do
 * not build) and a `--no-code` scratch shell need no checkout, so the runner is
 * told `code: false` and is not started or auto-cloned for a repository.
 */
export function cloudRunnerCommandNeedsCode(parsed: ParsedCli): boolean {
  if (parsed.options.machineWorkCopy?.scratch === true) return false;
  const command = parsed.command;
  const typed = command[0]?.toLowerCase() ?? "";
  const primary = CLI_COMMAND_ALIASES[typed] ?? typed;
  const positions = command.slice(1);
  const subcommand = (firstStandalonePositional(positions) ?? "").toLowerCase();
  const secondPositional = (firstStandalonePositional(positions) ?? "").toLowerCase();
  if (primary === "shell" || primary === "pty") return subcommand === "start" || subcommand === "create";
  if (primary === "terminal" || primary === "terminals") return false;
  if (["screen", "mac-desktop", "windows-desktop", "windows-desk", "desktop"].includes(primary)) return false;
  if (primary === "app-control") return APP_CONTROL_LAUNCH_VERBS.has(subcommand);
  if (primary === "android" || primary === "emulator") {
    if (!ANDROID_BUILD_VERBS.has(subcommand)) return false;
    if (subcommand === "test" || subcommand === "preview") return true;
    const flags = flagNamesOutsideFreeText(command);
    return flags.has("--gradle") || flags.has("--apk");
  }
  if (primary === "apple" || primary === "simulator") {
    if (subcommand === "share" && SHARE_SUBCOMMANDS.has(secondPositional)) return false;
    return APPLE_BUILD_VERBS.has(subcommand);
  }
  if (primary === "expo") return APPLE_BUILD_VERBS.has(expoCommandAsApple(command.slice(1)).apple ?? "");
  if (primary === "files") return subcommand === "push" || subcommand === "pull";
  return true;
}

/**
 * Resolves this chat's borrowed DAEX Cloud runner on this machine's brain and
 * rewrites `parsed.options.machine` to the runner's verified `machineKey`.
 *
 * When `mayStart` is false (reads, stops, `--no-wake`), calls read-only
 * `cloud.runner_status` and NEVER boots or wakes a paid computer.
 */
export async function ensureCloudRunnerTarget(
  parsed: ParsedCli,
  opts: { mayStart?: boolean } = {},
): Promise<ParsedCli> {
  const mayStart = opts.mayStart !== false;
  const primary = CLI_COMMAND_ALIASES[(parsed.command[0] ?? "").toLowerCase()] ?? (parsed.command[0] ?? "").toLowerCase();
  const extracted = extractCloudRunnerFlags(parsed.command);
  const rawOs = extracted.os ?? parsed.options.cloudRunner?.os ?? (primary === "apple" || primary === "expo" ? "mac" : null);
  const rawSize = extracted.size !== null ? extracted.size : (parsed.options.cloudRunner?.size ?? null);

  const deviceKind = deviceKindForCloudRunnerPrimary(primary);
  let os: "linux" | "mac";
  let size: CloudSizeId | null;
  if (deviceKind) {
    const spec = cloudRunnerSpecFor(deviceKind, rawOs ?? (deviceKind === "ios" ? "mac" : "linux"), rawSize);
    if (!spec.ok) throw new CliUsageError(spec.error);
    if (spec.kind === "iphone") {
      os = "mac";
      size = null;
    } else {
      os = spec.os;
      size = spec.size;
    }
  } else {
    os = rawOs ?? "linux";
    if (os === "mac" && rawSize && rawSize !== "auto") {
      throw new CliUsageError(`A ${BRAND.CLOUD_NAME} Mac has one size: leave out --size.`);
    }
    size = os === "mac" || rawSize === "auto" ? null : rawSize;
  }

  const refusal = cloudRunnerSameOsRefusal(os);
  if (refusal) {
    const orBorrow = deviceKind === "android" || deviceKind === "ios" ? "" : `, or add ${refusal.borrowOther}`;
    throw new CliUsageError(`${refusal.sentence} Run the command directly here (leave out --machine cloud)${orBorrow}.`);
  }

  const needsCode = cloudRunnerCommandNeedsCode(parsed);
  let projectOrigin: string | null = null;
  try {
    projectOrigin = getGitRemote(resolveRoots(parsed.options).projectRoot) ?? null;
  } catch {
    projectOrigin = null;
  }
  // A local-only folder (no origin) still needs code for a shell, but the
  // runner must not warm-clone or set up an unrelated project: the source
  // brain syncs that folder into a managed workspace after the runner boots.
  const needsRunnerCode = needsCode && projectOrigin !== null;

  const client = await connectMachineRuntimeDaemon(
    {
      ...parsed.options,
      timeoutMs: mayStart ? Math.max(parsed.options.timeoutMs, CLOUD_RUNNER_ENSURE_TIMEOUT_MS) : Math.max(parsed.options.timeoutMs, 30_000),
    },
    parsed.options.socketPath?.trim() || null,
  );
  try {
    if (!mayStart) {
      const statusAnswer = await client.request("cloud.call", { action: "runner_status", args: {} });
      const statusBody = isRecord(statusAnswer) && isRecord(statusAnswer.result) ? statusAnswer.result : statusAnswer;
      const runners = isRecord(statusBody) && Array.isArray(statusBody.runners) ? statusBody.runners.filter(isRecord) : [];
      const matching = runners.filter((entry) => (asString(entry.os) === "mac" ? "mac" : "linux") === os);
      const running = matching.find((entry) => asString(entry.state) === "running" && asString(entry.machineKey));
      if (!running) {
        if (matching.length > 0) {
          const reason = parsed.options.machineNoWake
            ? `This chat's ${BRAND.CLOUD_NAME} runner is asleep, and --no-wake leaves it asleep.`
            : `This chat's ${BRAND.CLOUD_NAME} runner is asleep. Reads and stops never wake a runner.`;
          throw new CliToolError(reason, { action: "cloud.runner_status" });
        }
        throw new CliToolError(
          `This chat has no running ${BRAND.CLOUD_NAME} ${os === "mac" ? "Mac" : "Linux"} runner. Reads, stops, and --no-wake never start a new runner.`,
          { action: "cloud.runner_status" },
        );
      }
      const machineKey = asString(running.machineKey)!;
      const instanceId = asString(running.instanceId) ?? "";
      const runnerSize = asString(running.size) as CloudSizeId | null;
      const label = os === "mac" ? `${BRAND.CLOUD_NAME} Mac` : BRAND.CLOUD_NAME;
      return {
        ...parsed,
        command: extracted.command,
        options: {
          ...parsed.options,
          machine: machineKey,
          cloudRunner: { instanceId, machineKey, os, size: runnerSize, label },
        },
      };
    }

    // A runner that is awake answers at once. A start or a wake can ask the person first, on a card in the chat.
    const slow = setTimeout(() => {
      process.stderr.write(
        `· Getting the borrowed ${BRAND.CLOUD_NAME} runner ready. If a card in the chat asks for approval, this command waits for the answer (up to 5 minutes).\n`,
      );
    }, CLOUD_RUNNER_SAY_WAIT_AFTER_MS);
    const answer = await client.request("cloud.call", {
      action: "runner_ensure",
      args: {
        os,
        ...(size ? { size } : {}),
        // A "yes, only this time" is for this command alone.
        command: extracted.command.join(" "),
        ...(needsRunnerCode && projectOrigin ? { projectOrigin } : {}),
        // Device-only, scratch and local-only folder work skip the runner's
        // warm repository clone/setup.
        ...(!needsRunnerCode ? { code: false } : {}),
        // Whose pick covers the start: "Where should iPhone work run?" and its siblings.
        ...(deviceKind === "ios" || deviceKind === "android" ? { deviceKind } : os === "mac" && deviceKind ? { deviceKind: "mac" } : {}),
      },
    }).finally(() => clearTimeout(slow));
    const payload = isRecord(answer) && isRecord(answer.result) ? answer.result : answer;
    const runner = isRecord(payload) ? payload : null;
    const machineKey = runner ? asString(runner.machineKey) : null;
    const instanceId = runner ? asString(runner.instanceId) : null;
    if (!machineKey || !instanceId) {
      throw new CliToolError(`${BRAND.CLOUD_NAME} runner did not return a reachable machine key.`, { action: "cloud.runner_ensure" });
    }
    const runnerOs = asString(runner?.os) === "mac" ? "mac" : "linux";
    const runnerSize = asString(runner?.size) as CloudSizeId | null;
    const label = runnerOs === "mac" ? `${BRAND.CLOUD_NAME} Mac` : BRAND.CLOUD_NAME;
    if (runner?.created === true || runner?.woke === true) {
      const verb = runner.created === true ? "started" : "woke";
      const spec = runnerOs === "mac" ? "Mac" : (runnerSize ? `Linux ${runnerSize}` : "Linux");
      process.stderr.write(`· ${BRAND.CLOUD_NAME} runner ${verb} (${spec}) — streaming to this chat\n`);
    }
    return {
      ...parsed,
      command: extracted.command,
      options: {
        ...parsed.options,
        machine: machineKey,
        // Borrowed runners auto-clone when the boot warm-clone skipped (e.g. non-GitHub repo),
        // but only for repository work that needs the caller's code.
        ...(needsRunnerCode || parsed.options.machineClone ? { machineClone: true } : {}),
        cloudRunner: {
          instanceId,
          machineKey,
          os: runnerOs,
          size: runnerSize,
          label,
        },
      },
    };
  } finally {
    client.close();
  }
}

export async function withMachineBrain<T>(
  options: GlobalOptions,
  run: (client: SocketJsonRpcClient) => Promise<T>,
): Promise<T> {
  const client = await connectMachineRuntimeDaemon(options, options.socketPath?.trim() || null);
  try {
    return await run(client);
  } finally {
    client.close();
  }
}

type MachineFanOutResult = {
  machineFanOut: Array<{ machine: string; sessionId: string | null; result?: unknown; error?: string }>;
};

export function isMachineFanOutResult(value: unknown): value is MachineFanOutResult {
  return isRecord(value) && Array.isArray(value.machineFanOut);
}

export function formatMachineFanOut(value: MachineFanOutResult): string {
  return renderTable(
    ["machine", "session", "result"],
    value.machineFanOut.map((row) => [row.machine, row.sessionId ?? "", row.error ? `failed: ${row.error}` : "started"]),
    `${BRAND.NAME} chats\n(no machines)`,
    { fullColumns: ["session"] },
  );
}

/**
 * `ade chat create --machine a,b,c`: the same child on every named machine,
 * one call each, in parallel. One machine failing is its own row, never the
 * whole command: the others' children already exist.
 */
async function executePlanOnMachines(
  plan: CliPlan & { kind: "execute" },
  options: GlobalOptions,
  machines: string[],
): Promise<MachineFanOutResult> {
  if (!plan.machineFanOut) {
    throw new CliUsageError("Several machines in --machine work with `chat create` only. Use --all-machines for lists.");
  }
  const rows = await Promise.all(machines.map(async (machine) => {
    try {
      const result = await executePlan(plan, { ...options, machine });
      return { machine, sessionId: sessionIdFromCreateChatValue(result) ?? null, result };
    } catch (error) {
      const details = error instanceof CliExecutionError ? error.details : null;
      const next = details && asString(details.nextAction);
      return { machine, sessionId: details ? asString(details.sessionId) : null, error: [failureCause(error), next].filter(Boolean).join(" ") };
    }
  }));
  return { machineFanOut: rows };
}

/** The `chat.createSession` call in an `ade/actions/call` request, when it names no lane. */
function chatCreateCallWithoutLane(params: JsonObject): (JsonObject & { args: JsonObject }) | null {
  if (params.name !== "run_ade_action" || !isRecord(params.arguments)) return null;
  const call = params.arguments;
  if (call.domain !== "chat" || call.action !== "createSession" || !isRecord(call.args) || asString(call.args.laneId)) return null;
  return call as JsonObject & { args: JsonObject };
}

function withChatCreateLane(params: JsonObject, laneId: string): JsonObject {
  const call = chatCreateCallWithoutLane(params);
  return call ? { ...params, arguments: { ...call, args: { ...call.args, laneId } } } : params;
}

/* ──────────────────────────────────────────────────────────────────────────
   ADE CLOUD LANES: `--machine cloud [--size <size> | --type <kind> --memory <GB> | --os mac]`.

   One new ADE Cloud computer for one new lane, the repository there, and the
   chat started there. This machine's brain owns the launch (`cloud.lane_launch`
   in cloudAgentActions.ts, the core in cloudLaneLaunchService.ts): it holds
   the account and the provider key, which this process never has. The CLI
   starts it and follows it. A Ctrl-C stops the following only; the launch
   goes on in the brain, and the same `--launch-id` again follows it, or goes
   on from a failed step, never with a second computer.
   ────────────────────────────────────────────────────────────────────────── */

const CLOUD_LANE_POLL_MS = 2_000;
/** Covers a new computer, the 10 minutes a join may wait for the person, and a large clone. */
const CLOUD_LANE_WAIT_MS = 30 * 60_000;

/** `--machine cloud`: a new lane on its own new ADE Cloud computer. */
export function isCloudLaneMachineSelector(machine: string | null | undefined): boolean {
  return machine?.trim().toLowerCase() === CLOUD_LANE_MACHINE;
}

/** `ade chat create`'s choices as a lane launch: a chat in a new lane with the project's lane defaults. */
function cloudLaunchArgsFromChatCreate(draft: CloudLaneLaunchDraft): JsonObject {
  // The computer binds the issue to the new lane; it has no Linear lookup for a bare id.
  const linearIssue = draft.linearIssue ? parseLaneLinearIssueValue(draft.linearIssue) : null;
  if (draft.linearIssue && !linearIssue) {
    throw new CliUsageError("--machine cloud needs the whole Linear issue (id, identifier, title, team and state) in --linear-issue-json.");
  }
  if (draft.notify) throw new CliUsageError("--notify-url doesn't work with --machine cloud yet.");
  if (asString(draft.create.laneId)) {
    throw new CliUsageError("--machine cloud makes a new lane for the chat: leave out --lane.");
  }
  const prompt = draft.prompt?.trim() ? draft.prompt : null;
  // Going on with a launch this computer's ADE already holds: it kept the
  // prompt and every choice, so the id alone is enough.
  if (!draft.cli && !prompt && draft.launchId) return { kind: "chat", mode: "background", launchId: draft.launchId };
  if (!draft.cli && !prompt) throw new CliUsageError(`A chat on ${BRAND.CLOUD_NAME} starts with its first message: pass --prompt or --prompt-file.`);
  // The lane is the launch's. The parent goes along: this machine's brain makes
  // the new chat report back to it, as `--machine <name>` does.
  const { laneId: _laneId, sessionId: _sessionId, ...create } = draft.create;
  const provider = asString(create.provider) ?? "codex";
  const parent = asString(create.orchestrationParentSessionId);
  if (parent && parent !== process.env.ADE_CHAT_SESSION_ID?.trim()) {
    throw new CliUsageError(`A chat on ${BRAND.CLOUD_NAME} reports back only to the chat that starts it: leave out --parent, or run this from that chat.`);
  }
  const modelId = asString(create.modelId) ?? asString(create.model);
  // A name given here is the lane's one name: the lane, its computer and the
  // ADE Cloud page all use it, and nothing renames it from the prompt.
  const laneName = draft.laneName?.trim() || null;
  if (draft.cli) {
    if (provider === "shell" || create.tracked === false || create.cwd || create.chatSessionId) {
      throw new CliUsageError("A Cloud CLI launch needs a tracked provider in its new lane.");
    }
    const { permissionMode, droidPermissionMode, devinPermissionMode, musePermissionMode, reasoningEffort, fastMode,
      fastTier, presetId, credentialId, instanceId } = create;
    return {
      kind: "cli", mode: "background", launchId: draft.launchId ?? randomUUID(),
      provider, modelId, prompt: prompt ?? "", title: asString(create.title),
      ...(laneName ? { laneName, laneConfig: { mode: "new" } } : {}),
      cli: { permissionMode, droidPermissionMode, devinPermissionMode, musePermissionMode, reasoningEffort, fastMode,
        fastTier, presetId, credentialId, instanceId, model: modelId, workGroup: create.workGroup,
        ...(create.noParent === true ? { noParent: true } : parent ? { orchestrationParentSessionId: parent, spawnKind: create.spawnKind } : {}),
      },
    };
  }
  return {
    kind: "chat",
    mode: "background",
    launchId: draft.launchId ?? randomUUID(),
    prompt,
    provider,
    ...(modelId ? { modelId } : {}),
    ...(asString(create.title) ? { title: asString(create.title) } : {}),
    ...(laneName ? { laneName } : {}),
    ...(linearIssue || laneName ? { laneConfig: { mode: "new", ...(linearIssue ? { linearIssue } : {}) } } : {}),
    chat: {
      create: { ...create, provider, model: asString(create.model) ?? "" },
      message: { text: prompt },
    },
  };
}

/** The result a caller reads: the launch, and where the lane and its chat are. */
function cloudLaneResult(status: JsonObject): JsonObject {
  const launch = isRecord(status.launch) ? status.launch : {};
  const machine = isRecord(status.machine) ? status.machine : {};
  return {
    ok: launch.phase !== "failed" && launch.phase !== "cancelled",
    launchId: asString(launch.launchId),
    phase: asString(launch.phase),
    laneId: asString(launch.laneId),
    laneName: asString(launch.laneName),
    // A lane launch starts no chat; a chat launch's chat id is its launch id.
    sessionId: asString(launch.sessionId) ?? (launch.kind === "chat" ? asString(launch.launchId) : null),
    machine: {
      name: asString(machine.name),
      instanceId: asString(machine.instanceId),
      machineKey: asString(machine.machineKey),
    },
    approvalUrl: asString(status.approvalUrl),
    launch,
  };
}

/**
 * What the person has only on this computer, in one sentence, or null: a new
 * cloud lane is a clone of the pushed repository, so none of it goes along.
 * Best effort, and quick: a slow or odd checkout says nothing.
 */
async function localWorkLeftBehind(folder: string): Promise<string | null> {
  const git = (...args: string[]) => new Promise<string | null>((resolve) => {
    execFile("git", ["--no-optional-locks", ...args], { cwd: folder, timeout: 2_500, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
      resolve(error ? null : stdout.trim());
    });
  });
  const [status, ahead, branch] = await Promise.all([
    git("status", "--porcelain"),
    // What no branch of origin has: the cloud lane clones origin, so a commit
    // on a fork stays behind too. Not `@{u}..HEAD`: a branch moved up to the
    // newest main counts main's own pushed commits there.
    git("rev-list", "--count", "HEAD", "--not", "--remotes=origin"),
    git("rev-parse", "--abbrev-ref", "HEAD"),
  ]);
  const files = status ? status.split("\n").length : 0;
  const commits = Number.parseInt(ahead ?? "", 10) || 0;
  if (!files && !commits) return null;
  const parts = [
    ...(commits ? [`${commits} unpushed commit${commits === 1 ? "" : "s"}`] : []),
    ...(files ? [`${files} uncommitted file${files === 1 ? "" : "s"}`] : []),
  ];
  const where = branch && branch !== "HEAD" ? ` on ${branch}` : "";
  return `${BRAND.CLOUD_NAME} clones the pushed repository, so the new lane does NOT have your ${parts.join(" and ")}${where}. If the work needs them, commit and push first, and name the branch in the prompt.`;
}

/** One connection to this machine's brain for a run of `cloud` actions, in the project the CLI runs in. */
async function withCloudActions<T>(
  options: GlobalOptions,
  projectRoot: string,
  run: (
    call: (action: string, args: JsonObject) => Promise<unknown>,
    accountProjectId: () => Promise<string | null>,
  ) => Promise<T>,
): Promise<T> {
  return await withMachineBrain(options, async (client) => {
    const registered = await client.request("projects.add", automaticProjectRegistrationParams(projectRoot)).catch((error: unknown) => {
      if (!isProjectNotRegisteredError(error)) throw error;
      throw new CliUsageError(
        `${projectRoot} is not a ${BRAND.NAME} project on this computer, so ${BRAND.NAME} doesn't know which repository the lane is for. `
        + `Run this from a project folder, or add it: ${BRAND.CLI} projects add ${quoteShellArg(projectRoot)}`,
      );
    });
    const projectId = isRecord(registered) ? asString(registered.projectId) : null;
    if (!projectId) throw new Error("This machine's brain did not register the project.");
    return await run(async (action, args) => {
      const answer = unwrapToolResult(await client.request("ade/actions/call", withProjectId({
        name: "run_ade_action",
        arguments: { domain: "cloud", action, args },
      }, projectId)));
      return isRecord(answer) && "result" in answer && ("domain" in answer || "action" in answer) ? answer.result : answer;
    }, () => boundedLinkAccountProjectId(client, projectId));
  });
}

/**
 * The account project (`ap_…`) of the project the CLI runs in, as this
 * machine's brain names it for links (`get_link_ownership`). A cloud lane is
 * a copy of the same account project, so its links carry this id. Best
 * effort: an older brain, a slow one (3 s) or a project not linked to the
 * account gives null, and the link goes out without it.
 */
async function boundedLinkAccountProjectId(client: SocketJsonRpcClient, projectId: string): Promise<string | null> {
  const answer = await withTimeout(
    client.request("ade/actions/call", withProjectId({ name: "get_link_ownership", arguments: {} }, projectId)).then((raw) => unwrapToolResult(raw)),
    3_000,
    "get_link_ownership timed out",
  ).catch(() => null);
  const id = isRecord(answer) ? asString(answer.accountProjectId) : null;
  return id && isAccountProjectId(id) ? id : null;
}

/**
 * The link a finished ADE Cloud launch prints, as `ade link session` (a chat
 * launch) or `ade link lane` (the lane alone) would: the cloud computer's own
 * project id is not known here, so the ownership is the account project, which
 * every copy shares.
 */
function cloudLaneLaunchLink(result: JsonObject, accountProjectId: string | null): string | null {
  const sessionId = asString(result.sessionId);
  const laneId = asString(result.laneId);
  const owned = accountProjectId ? { accountProjectId } : {};
  if (sessionId) return buildDeeplink({ kind: "session", sessionId, ...(laneId ? { laneId } : {}), ...owned });
  if (laneId) return buildDeeplink({ kind: "lane", laneId, ...owned });
  return null;
}

/**
 * Starts a lane launch on ADE Cloud in this machine's brain and follows it
 * until the agent starts there. Progress goes to stderr (not with --json).
 * A failure throws the sentence the lane's card shows; the launch id rides
 * along so the same command can go on from it.
 */
export async function runCloudLaneLaunch(launchArgs: JsonObject, options: GlobalOptions): Promise<JsonObject> {
  const laneConfig = isRecord(launchArgs.laneConfig) ? launchArgs.laneConfig : null;
  const start = laneConfig && isRecord(laneConfig.start) ? laneConfig.start : null;
  if (start?.on === "uncommitted") {
    throw new CliUsageError(`A ${BRAND.NAME} Cloud lane starts from the pushed copy of its branch, so it can't bring uncommitted changes.`);
  }
  if (start?.on === "local") {
    throw new CliUsageError(`A ${BRAND.NAME} Cloud lane starts from the pushed copy of its branch, so it can't start from this computer's copy. Leave out --on.`);
  }
  if (options.machineProject) {
    throw new CliUsageError("--machine cloud makes a new lane for this project on its own computer: leave out --project and --machine-project.");
  }
  const roots = resolveRoots(options);
  const originUrl = getGitRemote(roots.projectRoot);
  if (!originUrl) {
    throw new CliUsageError(`--machine cloud needs a GitHub or DAEX private repository.`);
  }
  const launchId = asString(launchArgs.launchId) ?? randomUUID();
  // A size as one word (`cloudSizeWordOf`): the brain reads it against the account's sizes. None: the size the person saved for new lanes (Small when none).
  const sizeId = options.cloudSize ?? null;
  // A Mac only with --os mac on this command.
  const mac = options.cloudOs === "mac";
  const launch: JsonObject = { ...launchArgs, launchId, cloud: mac ? { os: "mac" } : sizeId ? { sizeId } : {} };
  const say = (line: string) => {
    if (!options.json) process.stderr.write(`daex: ${line}\n`);
  };
  // The launch is the brain's: an interrupt here leaves it running there, and says how to reach it.
  const onInterrupt = () => {
    process.stderr.write(
      `\ndaex: the lane keeps starting on ${BRAND.CLOUD_NAME}. Check it: daex chat launch-status ${launchId} --machine cloud`
      + ` · stop it and delete its computer: daex chat launch-cancel ${launchId} --machine cloud\n`,
    );
    process.exit(130);
  };
  process.once("SIGINT", onInterrupt);
  try {
    return await withCloudActions(options, roots.projectRoot, async (call, accountProjectId) => {
      // A launch this computer's ADE already holds (any retry: by id alone, a
      // repeated chat command, a lane) keeps the size it was given, whatever
      // --size says now. A new launch carries a fresh id, so the brain is asked.
      const held = Boolean(await call("lane_launch_status", { launchId }));
      // A chat launch with no message only goes on with one ADE already holds.
      if (launch.kind === "chat" && !isRecord(launch.chat) && !held) {
        throw new CliUsageError(`This computer's ${BRAND.NAME} has no ${BRAND.CLOUD_NAME} lane launch ${launchId}. To start a new one, pass --prompt.`);
      }
      // Always, --json too (stderr), before the launch waits: the id is what follows or resumes it.
      const sizeText = held ? "the size it started with" : mac ? "a Mac" : (sizeId ?? "your default size");
      process.stderr.write(`daex: ${held ? "going on with" : "starting"} a lane on ${BRAND.CLOUD_NAME} (${sizeText}). Launch id ${launchId}.\n`);
      // If the brain waits on a native approval card (DAEX desktop + phone push), tell a terminal caller where to approve it.
      let approvalHintTimer: NodeJS.Timeout | null = null;
      if (!process.env.ADE_CHAT_SESSION_ID?.trim()) {
        approvalHintTimer = setTimeout(() => {
          say(`if this needs approval, check the card in the ${BRAND.NAME} app or your phone notification. To continue later, re-run with --launch-id ${launchId}.`);
        }, 3_000);
        approvalHintTimer.unref?.();
      }
      // Always, --json too: work that isn't there is found out late and at a cost.
      const leftBehind = held ? null : await localWorkLeftBehind(roots.workspaceRoot);
      if (leftBehind) process.stderr.write(`\nWARNING: ${leftBehind}\n\n`);
      const resultOf = async (answer: unknown): Promise<JsonObject> => {
        const result = cloudLaneResult(answer as JsonObject);
        return { ...result, ...(leftBehind ? { warning: leftBehind } : {}), link: cloudLaneLaunchLink(result, await accountProjectId()) };
      };
      let lastLine = "";
      const { outcome, status, answer } = await followCloudLaneLaunch({
        start: () => call("lane_launch", { launch, originUrl, ...(options.cloudWhy ? { why: options.cloudWhy } : {}) }).finally(() => {
          if (approvalHintTimer) {
            clearTimeout(approvalHintTimer);
            approvalHintTimer = null;
          }
        }),
        read: () => call("lane_launch_status", { launchId }),
        onStatus: ({ launch: snapshot }) => {
          const line = chatLaunchStatusLine(snapshot);
          if (line !== lastLine) say(line);
          lastLine = line;
        },
        onApprovalLink: (link) => say(`Approve the new computer joining your ${BRAND.NAME} account: open ${link} on your phone or in a browser signed in to ${BRAND.NAME}.`),
        pollMs: CLOUD_LANE_POLL_MS,
        // The brain answers once the person said yes and the launch is on its way: with --no-wait that is enough.
        waitMs: options.cloudNoWait ? -1 : CLOUD_LANE_WAIT_MS,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      });
      switch (outcome) {
        case "missing":
          throw new CliExecutionError(`This computer's ${BRAND.NAME} no longer has the ${BRAND.CLOUD_NAME} lane launch.`, { launchId });
        case "succeeded":
          return await resultOf(answer);
        case "failed":
          throw new CliExecutionError(status?.launch.error?.trim() || `The lane didn't start on ${BRAND.CLOUD_NAME}.`, {
            launchId,
            phase: "failed",
            nextAction: cloudLaneRetryCommand(launchId, launch, status?.launch.laneName ?? null),
          });
        case "cancelled":
          throw new CliExecutionError("The lane launch was cancelled, and its computer deleted.", { launchId, phase: "cancelled" });
        case "timeout":
          if (options.cloudNoWait) {
            say(`the lane is starting. Check it: daex chat launch-status ${launchId} --machine cloud`);
            return await resultOf(answer);
          }
          throw new CliExecutionError(`The lane is still starting on ${BRAND.CLOUD_NAME} after ${CLOUD_LANE_WAIT_MS / 60_000} minutes.`, {
            launchId,
            nextAction: `daex chat launch-status ${launchId} --machine cloud`,
          });
      }
    });
  } finally {
    process.removeListener("SIGINT", onInterrupt);
  }
}

/**
 * The command that goes on from a failed launch's failed step: the same
 * `--launch-id` on the command that started it. A lane alone came from
 * `lanes create`, which needs a name; a known launch keeps the choices it
 * started with, so the name only completes the command.
 */
function cloudLaneRetryCommand(launchId: string, launch: JsonObject, laneName: string | null): string {
  if (launch.kind === "lane") {
    const name = laneName?.trim() || asString(launch.laneName) || "lane";
    return `daex lanes create --machine cloud --launch-id ${launchId} --name ${quoteShellArg(name, { platform: process.platform })} (the lane's choices are kept) goes on from the failed step.`;
  }
  return `daex chat create --machine cloud --launch-id ${launchId} (the prompt and choices are kept) goes on from the failed step.`;
}

/** `--machine cloud` on an execute plan: `chat create`, or a launch's status or cancel. */
async function executePlanOnCloudLane(plan: CliPlan & { kind: "execute" }, options: GlobalOptions): Promise<unknown> {
  if (plan.cloudLaneCall) {
    const { action, launchId, deleteComputer } = plan.cloudLaneCall;
    const roots = resolveRoots(options);
    const status = await withCloudActions(options, roots.projectRoot, (call) => call(action, { launchId, ...(deleteComputer ? { deleteComputer: true } : {}) }));
    if (!isRecord(status)) throw new CliExecutionError(`This computer's ${BRAND.NAME} has no ${BRAND.CLOUD_NAME} lane launch with that id.`, { launchId });
    return cloudLaneResult(status);
  }
  if (plan.cloudLaunch) {
    const result = await runCloudLaneLaunch(cloudLaunchArgsFromChatCreate(plan.cloudLaunch), options);
    // `chat create` has no launch formatter: text mode gets the launch view (a string passes the formatters as it is).
    return options.text ? formatChatLaunch(result) : result;
  }
  if (plan.cloudLaneCreate) {
    // The lane alone: no chat, so no agent stage. Same launch, same id rules.
    if (plan.cloudLaneCreate.refused) throw new CliUsageError(plan.cloudLaneCreate.refused);
    const result = await runCloudLaneLaunch({
      ...plan.cloudLaneCreate.launch,
      ...(plan.cloudLaneCreate.launchId ? { launchId: plan.cloudLaneCreate.launchId } : {}),
    }, options);
    return options.text ? formatChatLaunch(result) : result;
  }
  throw new CliUsageError(
    `--machine cloud starts a new lane on ${BRAND.CLOUD_NAME}: use it with daex new chat, daex new cli, daex shell start-cli, daex chat create, daex chat launch, or daex lanes create (the lane alone). `
    + "To reach a lane already there, use --machine with its computer's name.",
  );
}

/**
 * The machine routing `executePlan` applies first: `--all-machines`, or a
 * comma list of machines. Null for a plan that runs once, here or on one
 * machine through the connection.
 */
export async function executePlanAcrossMachines(
  plan: CliPlan & { kind: "execute" },
  options: GlobalOptions,
): Promise<{ value: unknown } | null> {
  if (plan.cloudLaunch?.launchId && !isCloudLaneMachineSelector(options.machine)) {
    throw new CliUsageError(`--launch-id on chat create is for a new lane on ${BRAND.CLOUD_NAME}: add --machine cloud.`);
  }
  if (plan.cloudLaneCreate?.launchId && !isCloudLaneMachineSelector(options.machine)) {
    throw new CliUsageError(`--launch-id on lanes create is for a new lane on ${BRAND.CLOUD_NAME}: add --machine cloud.`);
  }
  if (isCloudLaneMachineSelector(options.machine)) return { value: await executePlanOnCloudLane(plan, options) };
  if (options.allMachines) return { value: await executePlanOnAllMachines(plan, options) };
  const machineList = [...new Set((options.machine ?? "").split(",").map((entry) => entry.trim()).filter(Boolean))];
  if (machineList.length > 1) return { value: await executePlanOnMachines(plan, options, machineList) };
  if (options.machine && plan.steps.some((step) => step.injectProjectRootIntoArgs)) {
    throw new CliUsageError(`${plan.label} reads this machine's files, so it can't run with --machine.`);
  }
  return null;
}

export function formatMachineLoadCell(machine: JsonObject): string {
  if (machine.cloud === true || machine.online !== true) return "";
  const status = asString(machine.loadStatus);
  const summary = asString(machine.loadSummary);
  if (!status) return "";
  return summary && summary !== status ? `${status} (${summary})` : status;
}

export function formatMachineChecksCell(machine: JsonObject): string {
  if (machine.cloud === true) return "ask (cloud)";
  if (machine.isThisMachine === true) return "here";
  // Older rosters can report true for an unset preference.
  if (machine.checksAllowedExplicit !== true) return "ask";
  if (machine.checksAllowed === false) return "ask (setting off)";
  if (machine.checksAllowed === true) {
    if (machine.online !== true || machine.healthStatus === "unavailable") return "ask (load unknown)";
    const status = asString(machine.loadStatus);
    if (status === "healthy") return "auto";
    if (status === "busy" || status === "critical") return "ask (busy)";
    if (asString(machine.healthStatus) === "unsupported") {
      return "auto (explicit)";
    }
    return "ask (load unknown)";
  }
  return "ask";
}

/** `ade machines list` from an agent's shell: the agent-safe roster. */
export function formatMachinesRoster(value: unknown): string {
  const record = isRecord(value) ? value : {};
  const state = asString(record.state) ?? "unavailable";
  if (state === "signed_out") {
    return `Not signed in — run \`daex login\` on this machine. Other machines are reachable only through your ${BRAND.NAME} account.`;
  }
  if (state !== "ok") return asString(record.message) ?? `The ${BRAND.NAME} account machine directory is unavailable.`;
  const machines = firstArray(record, ["machines"]);
  const showLoad = machines.some((machine) => asString(machine.loadStatus) != null || machine.checksAllowed !== undefined);
  const note = [
    ...cloudComputersListNote(machines.some((machine) => machine.cloud === true)),
    ...cloudCanRunNote(record.cloudCanRun),
  ];
  const headers = showLoad
    ? ["machine", "key", "status", "platform", "load", "checks", "last seen", "projects"]
    : ["machine", "key", "status", "platform", "last seen", "projects"];
  return [renderTable(
    headers,
    machines.map((machine) => {
      const label = machineListLabel(String(machine.name ?? ""), machine.cloud === true);
      const base = [
        machine.isThisMachine === true ? `${label} (this machine)` : label,
        machine.machineKey,
        asString(machine.presence) ?? (machine.online === true ? "online" : "offline"),
        machine.platform,
      ];
      const tail = [
        asString(machine.lastSeenAt) ? new Date(String(machine.lastSeenAt)).toLocaleString() : "never",
        Array.isArray(machine.projects)
          ? machine.projects.filter(isRecord).map((project) => project.name ?? project.rootPath).join(", ")
          : asString(machine.note) ?? "",
      ];
      return showLoad
        ? [...base, formatMachineLoadCell(machine), formatMachineChecksCell(machine), ...tail]
        : [...base, ...tail];
    }),
    `${BRAND.NAME} machines\n(no machines on this account)`,
    { fullColumns: ["key"] },
  ), ...(note.length ? ["", ...note] : [])].join("\n");
}

/** How long a "which machine has this chat" lookup may delay an error. */
const CHAT_LOOKUP_BUDGET_MS = 6_000;

/**
 * The other machine on the account that holds `sessionId`, for the "not
 * found" error of a chat command that named no machine. It asks each online
 * machine for the chat's summary (one small read each, in parallel) and gives
 * up after a few seconds, so a dark or slow machine only costs the generic
 * hint. Null when no machine answered with the chat, or the roster is
 * unavailable (signed out, offline).
 *
 * Never asked under ADE MCP (`ADE_REMOTE_MCP_SCOPE`): its connection reaches
 * only this computer, and another machine's owner may have ADE MCP off.
 */
export async function locateChatOnOtherMachines(
  sessionId: string,
  plan: CliPlan & { kind: "execute" },
  options: GlobalOptions,
  budgetMs = CHAT_LOOKUP_BUDGET_MS,
): Promise<{ machineName: string; machineKey: string } | null> {
  if (process.env.ADE_REMOTE_MCP_SCOPE?.trim()) return null;
  const single: GlobalOptions = { ...options, allMachines: false, machine: null };
  let timer: NodeJS.Timeout | null = null;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), budgetMs);
    timer.unref?.();
  });
  const lookup = (async () => {
    const roster = await withMachineBrain(single, (client) => client.request("machines.list", { includeProjects: false }));
    if (!isRecord(roster) || roster.state !== "ok" || !Array.isArray(roster.machines)) return null;
    const others = roster.machines
      .filter(isRecord)
      .filter((machine) => machine.isThisMachine !== true && machine.online === true)
      .flatMap((machine) => {
        const machineKey = asString(machine.machineKey);
        return machineKey ? [{ machineKey, machineName: asString(machine.name) ?? machineKey }] : [];
      });
    if (!others.length) return null;
    // The first machine that answers with the chat wins; a machine that fails
    // or does not have it never rejects the race.
    return await new Promise<{ machineName: string; machineKey: string } | null>((resolve) => {
      let pending = others.length;
      for (const machine of others) {
        executePlan(plan, { ...single, machine: machine.machineKey }).then(
          (value) => {
            if (summaryNamesChat(value, sessionId)) resolve(machine);
            else if (--pending === 0) resolve(null);
          },
          () => {
            if (--pending === 0) resolve(null);
          },
        );
      }
    });
  })().catch(() => null);
  try {
    return await Promise.race([lookup, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** A system a refused command needs. */
type NeededSystem = "mac" | "windows" | "linux";

/**
 * The refusals that mean "this needs another OS", keyed on the services' own
 * sentences (the code or text is all that crosses JSON-RPC). `cloudIphone`:
 * the DAEX Cloud iPhone runs it from any machine, so it is the fallback.
 */
const OTHER_SYSTEM_REFUSALS: ReadonlyArray<{ pattern: RegExp; needs: readonly NeededSystem[]; cloudIphone?: true }> = [
  // `iosSimulatorService` / `simHelperClient` off a Mac (`daex apple` on Windows or Linux).
  {
    pattern: /iOS Simulator control (?:is only available on|requires) macOS|Apple device control (?:is only available on|requires) macOS/i,
    needs: ["mac"],
    cloudIphone: true,
  },
  // Xcode previews, Mac apps (`daex mac-apps`), the Mac Desktop display, the Swift demo engine, Safari login import.
  {
    pattern: /Xcode preview setup is only available on macOS|is available on macOS only|Mac Desktop display is only available on a macOS runtime host|only runs on macOS|Safari is macOS only/i,
    needs: ["mac"],
  },
  // Windows Desktop features asked of a Mac or Linux brain.
  {
    pattern: /Windows Desktop (?:setup|takeover) is only available on a Windows runtime host|The shared seat is a Windows Desktop feature/i,
    needs: ["windows"],
  },
  // `daex screen minimize|maximize|…` on a Mac (`windowsDesktopOperations`).
  { pattern: /`(?:ade|daex) screen [a-z-]+` needs Windows or Linux/i, needs: ["windows", "linux"] },
  { pattern: /Linux Desktop setup is only available on a Linux runtime host/i, needs: ["linux"] },
];

/** The systems a refusal needs, or null when the message is not an OS refusal. */
export function otherSystemRefusalOf(message: string): { needs: readonly NeededSystem[]; cloudIphone: boolean } | null {
  const row = OTHER_SYSTEM_REFUSALS.find((entry) => entry.pattern.test(message));
  return row ? { needs: row.needs, cloudIphone: row.cloudIphone === true } : null;
}

function neededSystemOfPlatform(platform: unknown): NeededSystem | null {
  const value = typeof platform === "string" ? platform.trim().toLowerCase() : "";
  if (!value) return null;
  if (value === "darwin" || value.startsWith("mac")) return "mac";
  if (value === "win32" || value.startsWith("win")) return "windows";
  if (value === "linux") return "linux";
  return null;
}

const NEEDED_SYSTEM_NOUN: Record<NeededSystem, { one: string; many: string }> = {
  mac: { one: "Mac", many: "Macs" },
  windows: { one: "Windows PC", many: "Windows PCs" },
  linux: { one: "Linux computer", many: "Linux computers" },
};

/** `"<name>"` as the hint shows it; a name the shell would read differently is quoted for this shell. */
function machineFlagValue(name: string): string {
  return /^[\w .:@%+=,()'-]+$/.test(name) ? `"${name}"` : quoteShellArg(name, { platform: process.platform });
}

/** How long an OS refusal may wait for the machine list before it prints without it. */
const OTHER_SYSTEM_LOOKUP_BUDGET_MS = 3_000;

/**
 * The line under a refusal that needs another OS: the person's online
 * machines of that OS with the exact `--machine` to add, or the DAEX Cloud
 * option when none fits. An agent told only "needs macOS" called the check
 * unverifiable instead of using the person's other machine (ledger,
 * 2026-12-10). Best effort: the machine list waits a few seconds at most,
 * and a failed lookup still gets a line that says how to look. Null when the
 * message is no OS refusal, or under DAEX MCP, whose connection reaches only
 * this computer.
 *
 * `refusedOn` is the machine `--machine` named when the refusal came from it;
 * this computer then counts too, when it runs the needed OS.
 */
export async function otherMachinesForRefusalHint(
  message: string,
  options: GlobalOptions,
  refusedOn: string | null = null,
  budgetMs = OTHER_SYSTEM_LOOKUP_BUDGET_MS,
): Promise<string | null> {
  const refusal = otherSystemRefusalOf(message);
  if (!refusal || process.env.ADE_REMOTE_MCP_SCOPE?.trim()) return null;
  const needs = new Set<NeededSystem>(refusal.needs);
  const here = neededSystemOfPlatform(process.platform);
  if (refusedOn && here && needs.has(here)) return "This machine can run this: run it again without --machine.";
  const single: GlobalOptions = { ...options, allMachines: false, machine: null };
  let timer: NodeJS.Timeout | null = null;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), budgetMs);
    timer.unref?.();
  });
  const lookup = withMachineBrain(single, (client) => client.request("machines.list", { includeProjects: false }))
    .then((roster) => (isRecord(roster) && roster.state === "ok" && Array.isArray(roster.machines) ? roster.machines.filter(isRecord) : null))
    .catch(() => null);
  let machines: JsonObject[] | null;
  try {
    machines = await Promise.race([lookup, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  const first = refusal.needs[0]!;
  const noun = NEEDED_SYSTEM_NOUN[first];
  const cloud = refusal.cloudIphone
    ? `The ${ADE_CLOUD_NAME} iPhone runs from any machine: add --machine cloud (or \`${BRAND.CLI} devices use ios@cloud\`).`
    : `None fits: ${ADE_CLOUD_NAME} may run it. Read the daex-cloud skill; ${BRAND.NAME}'s card asks the person.`;
  if (!machines) {
    return `Another of your machines may run this: \`${BRAND.CLI} machines list --text\`, then add --machine "<name>". ${cloud}`;
  }
  const fits = machines.flatMap((machine) => {
    const system = neededSystemOfPlatform(machine.platform);
    const name = asString(machine.name) ?? asString(machine.machineKey);
    if (machine.isThisMachine === true || machine.online !== true || !system || !needs.has(system) || !name) return [];
    if (refusedOn && (name === refusedOn || asString(machine.machineKey) === refusedOn)) return [];
    return [{ name, system }];
  });
  if (!fits.length) return `None of your machines online is a ${noun.one}. ${cloud}`;
  const system = fits[0]!.system;
  const kind = fits.every((fit) => fit.system === system)
    ? NEEDED_SYSTEM_NOUN[system][fits.length > 1 ? "many" : "one"]
    : fits.length > 1 ? "machines" : "machine";
  const names = fits.slice(0, 3).map((fit) => `"${fit.name}"`);
  const listed = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0];
  return `Your ${kind} ${listed} can run this: add --machine ${machineFlagValue(fits[0]!.name)}`;
}

/**
 * Whether a `chat show` answer is that chat. The answer may arrive wrapped in
 * a tool or action envelope; a missing chat answers null or an error envelope.
 */
function summaryNamesChat(value: unknown, sessionId: string): boolean {
  let current: unknown = value;
  for (let depth = 0; depth < 4 && isRecord(current); depth += 1) {
    if (current.isError === true || current.ok === false) return false;
    const id = asString(current.sessionId) ?? asString(current.id);
    if (id) return id === sessionId;
    current = current.result ?? current.structuredContent ?? null;
  }
  return false;
}
