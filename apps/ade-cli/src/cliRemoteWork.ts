import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ANDROID_CODE_SYNC_ACTIONS, ANDROID_LANE_FREE_ACTIONS } from "../../desktop/src/shared/types/androidEmulator";
import { APP_CONTROL_CODE_SYNC_ACTIONS, APP_CONTROL_LANE_FREE_ACTIONS } from "../../desktop/src/shared/types/appControl";
import { MAC_DESKTOP_LANE_FREE_ACTIONS } from "../../desktop/src/shared/types/macDesktop";
import {
  parseRemoteWorkHead,
  REMOTE_WORK_FILE_CHUNK_BYTES,
  REMOTE_WORK_FILE_MAX_BYTES,
  REMOTE_WORK_HEAD_GIT_ARGS,
  REMOTE_WORK_MAX_PATCH_BYTES,
  REMOTE_WORK_STATUS_GIT_ARGS,
  remoteWorkFileTooLargeMessage,
  type RemoteWorkCopyHead,
  type RemoteWorkFileOp,
} from "../../desktop/src/shared/types/remoteWork";
import { GIT_CONFIG_OVERRIDE_ARGS, GIT_HEADLESS_PROMPT_ENV, GIT_READ_ENV } from "../../desktop/src/main/services/git/gitReadEnv";
import { copyGitIndex } from "../../desktop/src/main/services/git/privateIndex";
import { CliUsageError, asString, isRecord, type JsonObject } from "./cli";
import { shellStartLine } from "./cliShellScript";
import { fileSha256 } from "./services/tools/download";

/* ──────────────────────────────────────────────────────────────────────────
   THIS CHAT'S WORK COPY ON ANOTHER MACHINE — `ade shell start --machine`,
   and `ade apple … --machine` and `ade android … --machine` with no `--lane`.

   The other machine keeps a git worktree for this chat
   (desktop/src/main/services/remoteWork/remoteWorkCopyService.ts). Each call
   carries what it needs to match this checkout: the commit (which must be on
   origin), the remote branch that holds it, and, for a sync, every
   uncommitted change as one binary patch.
   ────────────────────────────────────────────────────────────────────────── */

/** How a `--machine` call readies the work copy: `--code as-is` → "none", `--code fresh` → "discard", or null for a sync. */
export type MachineWorkCopySync = "none" | "discard" | null;

/** What `cliMachineTargeting` reads for a call that runs in the work copy. */
export type MachineWorkCopy = {
  sync: MachineWorkCopySync;
  argv?: string[] | null;
  /** `ade shell start --machine … --no-code`: no work copy and no repo; a temp folder there, removed after. */
  scratch?: boolean;
  /** The project there that took the scratch shell, once it runs: its reads, and the commands printed for it, name that one. */
  scratchProject?: string;
};

/**
 * Apple actions about the machine, not a lane: they never need a work copy.
 * The lane-free reads match the brain's (`APPLE_LANE_FREE_ACTIONS` in adeRpcServer.ts),
 * except `listLaunchTargets`: the apps to launch are the ones in this chat's
 * work copy there, so it is made (at this commit) when missing.
 */
const APPLE_MACHINE_ACTIONS: ReadonlySet<string> = new Set([
  "getStatus", "runtimeList", "derivedDataList", "listDevices", "listPhysicalDevices", "deviceList", "getStreamStatus",
]);

/**
 * A shell or terminal call bound for another machine. A chat id from here
 * means nothing there (the other machine knows this chat by the identity the
 * bridge carries), so it is dropped. A new shell that runs in the work copy
 * (`sync` set by `cliMachineTargeting`, no `--lane`) loses the lane the plan
 * defaulted to and carries the work source instead. `windowsArgv`: the words
 * after `--` of a shell in a lane there, when that machine runs Windows (the
 * plan quoted them before it knew). A work copy's shell sends its argv as is.
 */
export function withRemoteShellArgs(
  params: JsonObject,
  cwd: string,
  workCopy: MachineWorkCopy | null,
  windowsArgv: readonly string[] | null = null,
): JsonObject {
  const toolArgs = isRecord(params.arguments) ? params.arguments : {};
  const { chatSessionId: _chatSessionId, ...args } = isRecord(toolArgs.args) ? toolArgs.args : {};
  let nextArgs: JsonObject = args;
  if (workCopy && toolArgs.domain === "pty" && toolArgs.action === "create") {
    const { laneId: _defaultLane, ...rest } = args;
    nextArgs = {
      ...rest,
      remoteWork: workCopy.scratch
        // No commit, no patch, no git at all: the command needs no code.
        ? {
          scratch: true,
          ...(workCopy.argv?.length ? { argv: workCopy.argv } : {}),
          ...(asString(args.startupCommand) ? { exitWhenDone: true } : {}),
        }
        : {
          ...remoteWorkPayload(workCopy.sync === "none" ? "head" : "build", cwd, workCopy.sync, { allowNoCode: true }),
          ...(workCopy.argv?.length ? { argv: workCopy.argv } : {}),
          // A command there ends its shell, so the next command can sync.
          ...(asString(args.startupCommand) ? { exitWhenDone: true } : {}),
        },
    };
  } else if (
    windowsArgv?.length && toolArgs.domain === "pty" && toolArgs.action === "create"
    // Only the line made from these words, never another one that has a `--`.
    && args.startupCommand === shellStartLine(windowsArgv, { windows: false })
  ) {
    nextArgs = { ...args, startupCommand: shellStartLine(windowsArgv, { windows: true }) };
  }
  return { ...params, arguments: { ...toolArgs, args: nextArgs } };
}

/**
 * `ade apple … --machine` with no `--lane`: the simulator there works for
 * this chat's work copy. A build syncs it to this checkout; any other verb
 * uses it as it is (and makes it at this commit when it does not exist yet).
 */
export function withRemoteAppleArgs(params: JsonObject, cwd: string, workCopy: MachineWorkCopy | null): JsonObject {
  const toolArgs = isRecord(params.arguments) ? params.arguments : {};
  if (!isRecord(toolArgs.args) || asString(toolArgs.args.laneId)) return params;
  const action = asString(toolArgs.action) ?? "";
  if (APPLE_MACHINE_ACTIONS.has(action)) return params;
  const sync = workCopy?.sync ?? null;
  const { chatSessionId: _chatSessionId, ...args } = toolArgs.args;
  // Only a build verb (launch, install, test) gets `workCopy` from cliMachineTargeting.
  const builds = workCopy != null && sync !== "none";
  return {
    ...params,
    arguments: { ...toolArgs, args: { ...args, remoteWork: remoteWorkPayload(builds ? "build" : "head", cwd, sync) } },
  };
}

/**
 * What a `--machine` call sends about this checkout: nothing but `sync:
 * "none"` for a read about the machine (no copy made), this checkout's code
 * for a verb that builds or runs it, else only its commit (a missing copy is
 * made at it, an existing one used as it is). A verb run with `--code as-is`
 * also asks which commit the copy is on (`reportHead`; the answer's
 * `workCopy.copyHead`), so the caller can say when it is not this one
 * ({@link asIsCodeReport}). An older machine ignores the ask.
 */
function remoteWorkPayload(
  kind: "machine" | "build" | "head",
  cwd: string,
  sync: MachineWorkCopySync = null,
  options: { allowNoCode?: boolean } = {},
): JsonObject {
  if (kind === "machine") return { sync: "none" };
  if (kind === "build") return { ...readLocalWorkSource(cwd, options), ...(sync ? { sync } : {}) };
  return { ...readLocalHead(cwd), sync: "none", ...(sync === "none" ? { reportHead: true } : {}) };
}

/** Whether this call asked the other machine which commit its copy is on (`--code as-is`). */
export function asksForCopyHead(params: JsonObject): boolean {
  const toolArgs = isRecord(params.arguments) ? params.arguments : null;
  const args = toolArgs && isRecord(toolArgs.args) ? toolArgs.args : null;
  return Boolean(args && isRecord(args.remoteWork) && args.remoteWork.reportHead === true);
}

/** This checkout's commit, its subject, and whether it has uncommitted changes (a sync would send them). Null when git cannot say. */
export function readLocalCodeAtHead(cwd: string): RemoteWorkCopyHead | null {
  const run = (args: readonly string[]) => spawnSync("git", [...GIT_CONFIG_OVERRIDE_ARGS, ...args], {
    cwd,
    windowsHide: true,
    timeout: 10_000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, ...GIT_READ_ENV },
  });
  const shown = run(REMOTE_WORK_HEAD_GIT_ARGS);
  const commit = shown.error || shown.status !== 0 ? null : parseRemoteWorkHead(shown.stdout.toString("utf8"));
  if (!commit) return null;
  const status = run(REMOTE_WORK_STATUS_GIT_ARGS);
  return { ...commit, uncommitted: status.error || status.status !== 0 ? null : status.stdout.toString("utf8").trim().length > 0 };
}

function readCodeAtHead(value: unknown): RemoteWorkCopyHead | null {
  if (!isRecord(value)) return null;
  const commit = parseRemoteWorkHead(`${asString(value.head) ?? ""}\n${asString(value.subject) ?? ""}`);
  return commit ? { ...commit, uncommitted: typeof value.uncommitted === "boolean" ? value.uncommitted : null } : null;
}

/** `abc1234 ("subject")`. */
function describeCode(code: RemoteWorkCopyHead): string {
  const subject = code.subject && code.subject.length > 72 ? `${code.subject.slice(0, 71)}…` : code.subject;
  return `${code.head.slice(0, 7)}${subject ? ` (${JSON.stringify(subject)})` : ""}`;
}

/** What a `--code as-is` answer's `workCopy.asIs` says. */
export type AsIsCodeReport = {
  remoteHead: RemoteWorkCopyHead | null;
  localHead: RemoteWorkCopyHead | null;
  /** Null when either commit is unknown. */
  sameCommit: boolean | null;
  /** For stderr when the code there may not be this checkout's; null when it is. */
  warning: string | null;
};

/**
 * What `--code as-is` ran on, against this checkout. `workCopy` is the
 * answer's: its `copyHead` is the copy's commit (null when the other machine
 * could not read it, missing when that machine is older than the field).
 * `--code as-is` never sends this checkout's code, so anything but the same
 * commit with no uncommitted changes on either side is a warning; `note`
 * (stderr only, never in the answer) names the commit when it is the same.
 */
export function asIsCodeReport(workCopy: unknown, local: RemoteWorkCopyHead | null, where: string): { asIs: AsIsCodeReport; note: string | null } {
  const answered = isRecord(workCopy) && Object.hasOwn(workCopy, "copyHead");
  const remote = answered ? readCodeAtHead(workCopy.copyHead) : null;
  const sameCommit = remote && local ? remote.head === local.head : null;
  const yours = local ? describeCode(local) : null;
  let warning: string | null = null;
  if (!remote) {
    warning = `Warning: couldn't read the commit of ${where}'s copy of your code${answered ? "" : " (DAEX there is older)"}; `
      + `--code as-is used whatever code is there, which may not be your local HEAD${yours ? ` ${yours}` : ""}.`;
  } else if (!local) {
    warning = `Warning: ${where}'s copy is at ${describeCode(remote)}; couldn't read your local HEAD to compare. --code as-is ran on that commit.`;
  } else if (!sameCommit) {
    warning = `Warning: ${where}'s copy is at ${describeCode(remote)}, not your local HEAD ${yours}. --code as-is ran on that commit, not your lane's files.`;
  } else if (local.uncommitted) {
    warning = `Warning: ${where}'s copy is at your local HEAD ${yours}, but --code as-is never sends uncommitted changes: it ran without yours`
      + `${remote.uncommitted ? ", on whatever uncommitted changes that copy has (an earlier sync's, or made there)" : ""}.`;
  } else if (remote.uncommitted) {
    warning = `Warning: ${where}'s copy is at your local HEAD ${yours} but has uncommitted changes of its own (an earlier sync's, or made there); --code as-is ran with them.`;
  } else if (local.uncommitted === null || remote.uncommitted === null) {
    // Unknown is never read as clean: that was the false success this warns against.
    warning = `Warning: ${where}'s copy is at your local HEAD ${yours}, but couldn't check ${local.uncommitted === null ? "your checkout" : "that copy"} for uncommitted changes; --code as-is may not have run on exactly your files.`;
  }
  return {
    asIs: { remoteHead: remote, localHead: local, sameCommit, warning: warning && `${warning} ${AS_IS_SYNC_HINT}` },
    note: warning ? null : `${where}'s copy is at your local HEAD ${yours}; --code as-is ran on that commit.`,
  };
}

const AS_IS_SYNC_HINT = "Drop --code as-is to sync your code first.";

/** For an as-is call that failed: its answer carries no commit, and the failure may come from code that isn't yours. */
export function asIsFailureWarning(where: string): string {
  return `Warning: if this ran on ${where}, --code as-is ran on whatever commit its copy is on, which may not be your local HEAD, so the failure may come from other code. ${AS_IS_SYNC_HINT}`;
}

/**
 * The lane-free reads of `ade screen` (`mac_desktop`) and `ade app-control`
 * (`app_control`): they send no commit and make no copy there, and name this
 * chat's screen or session only when its copy is there already.
 */
const SCREEN_MACHINE_ACTIONS: ReadonlySet<string> = new Set(MAC_DESKTOP_LANE_FREE_ACTIONS);
const APP_CONTROL_MACHINE_ACTIONS: ReadonlySet<string> = new Set(APP_CONTROL_LANE_FREE_ACTIONS);
/** App Control verbs that run this chat's code there: the copy is synced to this checkout first. */
const APP_CONTROL_CODE_SYNC: ReadonlySet<string> = new Set(APP_CONTROL_CODE_SYNC_ACTIONS);

/**
 * `ade screen … --machine` (Mac, Windows or Linux Desktop there): the screen
 * there is this chat's work copy's, which stands in for a lane. A status or
 * window list sends no commit and makes no copy; every other verb sends this
 * commit, so a `start` or `open` can make the copy at it (the screen needs no
 * code, so the copy is never synced for it). The chat id is the other
 * machine's to set, from the caller's identity; a `--lane` is passed on, and
 * the other machine refuses a lane that is not the copy's.
 */
export function withRemoteScreenArgs(params: JsonObject, cwd: string): JsonObject {
  const toolArgs = isRecord(params.arguments) ? params.arguments : {};
  if (!isRecord(toolArgs.args)) return params;
  const action = asString(toolArgs.action) ?? "";
  const { chatSessionId: _chatSessionId, ...args } = toolArgs.args;
  return {
    ...params,
    arguments: {
      ...toolArgs,
      args: {
        ...args,
        remoteWork: remoteWorkPayload(SCREEN_MACHINE_ACTIONS.has(action) ? "machine" : "head", cwd),
      },
    },
  };
}

/**
 * `ade app-control … --machine`: the App Control session there is this
 * chat's work copy's. A launch syncs the copy to this checkout first (the app
 * there is this code, uncommitted changes included) unless `--code as-is`, and
 * its `--cwd`, which must be inside this checkout, becomes the same folder in
 * the copy. A status or driver list sends no commit and makes no copy; every
 * other verb uses the copy as it is.
 */
export function withRemoteAppControlArgs(params: JsonObject, cwd: string, workCopy: MachineWorkCopy | null): JsonObject {
  const toolArgs = isRecord(params.arguments) ? params.arguments : {};
  if (!isRecord(toolArgs.args)) return params;
  const action = asString(toolArgs.action) ?? "";
  const { chatSessionId: _chatSessionId, ...args } = toolArgs.args;
  const runsCode = APP_CONTROL_CODE_SYNC.has(action);
  const sync = workCopy?.sync ?? null;
  const launchCwd = runsCode ? asString(args.cwd) : null;
  return {
    ...params,
    arguments: {
      ...toolArgs,
      args: {
        ...args,
        ...(launchCwd ? { cwd: checkoutRelativePath(launchCwd, cwd, "--cwd") } : {}),
        remoteWork: remoteWorkPayload(
          APP_CONTROL_MACHINE_ACTIONS.has(action) ? "machine" : runsCode && sync !== "none" ? "build" : "head",
          cwd,
          sync,
        ),
      },
    },
  };
}

/**
 * A folder inside this checkout as the other machine finds it in the chat's
 * work copy: relative to the checkout's top, `/`-separated ("" is the top).
 */
function checkoutRelativePath(target: string, cwd: string, flag: string, options: { mayBeMissingHere?: boolean } = {}): string {
  return checkoutRelative(target, cwd, flag, options).relative.split(path.sep).join("/");
}

/** The real path of `target`'s nearest folder that exists here, with the rest of `target` after it. */
function realPathOfExistingPart(target: string): string {
  const rest: string[] = [];
  let current = target;
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), ...rest.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return target;
      rest.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * `target` relative to this checkout's top (git names the top by its real
 * path: macOS `/tmp` is `/private/tmp`). `mayBeMissingHere`: a path the other
 * machine's copy may have and this checkout not (a build made only there).
 */
function checkoutRelative(target: string, cwd: string, flag: string, options: { mayBeMissingHere?: boolean } = {}): { top: string; relative: string } {
  const { top } = localCheckout(cwd);
  const typed = path.resolve(cwd, target);
  let relative: string;
  try {
    relative = path.relative(
      fs.realpathSync.native(top),
      options.mayBeMissingHere ? realPathOfExistingPart(typed) : fs.realpathSync.native(typed),
    );
  } catch {
    throw new CliUsageError(`${flag} ${target}: no such folder here.`);
  }
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new CliUsageError(`${flag} ${target} is outside this checkout (${top}), so it means nothing on the other machine.`);
  }
  return { top, relative };
}

/**
 * Android reads about the machine. They never make a work copy: the other
 * machine reports this chat's emulator only when the copy already exists.
 */
const ANDROID_MACHINE_ACTIONS: ReadonlySet<string> = new Set(ANDROID_LANE_FREE_ACTIONS);
const ANDROID_CODE_SYNC: ReadonlySet<string> = new Set(ANDROID_CODE_SYNC_ACTIONS);

/**
 * `ade android … --machine` with no `--lane`: the emulator there works for
 * this chat's work copy. An install or launch that builds (`--gradle`) or
 * reads an APK (`--apk`, a path inside this checkout), a test run and a
 * Compose preview sync the copy to this checkout first, as an Apple build
 * does; every other verb uses the copy as it is, and makes it at this commit
 * when it does not exist yet. A status or
 * device list sends no commit and makes no copy. The chat id is the other
 * machine's to set, from the caller's identity.
 */
export function withRemoteAndroidArgs(params: JsonObject, cwd: string, workCopy: MachineWorkCopy | null = null): JsonObject {
  const toolArgs = isRecord(params.arguments) ? params.arguments : {};
  if (!isRecord(toolArgs.args) || asString(toolArgs.args.laneId)) return params;
  const action = asString(toolArgs.action) ?? "";
  const { chatSessionId: _chatSessionId, ...args } = toolArgs.args;
  // An install or launch builds only with `--gradle` or `--apk`; tests and previews always build.
  const optionalBuild = action === "installApp" || action === "launchApp";
  const buildVerb = ANDROID_CODE_SYNC.has(action) && (!optionalBuild || asString(args.apkPath) != null || args.gradle != null);
  // `--code as-is`: the build uses the code there as it is (no patch sent);
  // `--code fresh` throws away changes made there before the sync.
  const sync = buildVerb ? workCopy?.sync ?? null : null;
  const builds = buildVerb && sync !== "none";
  const apkPath = buildVerb ? asString(args.apkPath) : null;
  // `--code as-is` sends no patch: the APK is the one in the copy there
  // (a build made only there), so it need not exist here; that machine
  // checks it exists.
  return {
    ...params,
    arguments: {
      ...toolArgs,
      args: {
        ...args,
        ...(apkPath ? { apkPath: builds ? remoteApkPath(apkPath, cwd) : checkoutRelativePath(apkPath, cwd, "--apk", { mayBeMissingHere: true }) } : {}),
        remoteWork: remoteWorkPayload(ANDROID_MACHINE_ACTIONS.has(action) ? "machine" : builds ? "build" : "head", cwd, sync),
      },
    },
  };
}

/**
 * `--apk` with `--machine`: the path inside this checkout, relative to its
 * top, which the other machine resolves inside the chat's work copy. The APK
 * travels in the uncommitted-changes patch, so one git ignores (most build
 * output) is refused here with the way that works.
 */
function remoteApkPath(apkPath: string, cwd: string): string {
  if (!fs.existsSync(path.resolve(cwd, apkPath))) throw new CliUsageError(`--apk ${apkPath}: no such file here.`);
  const { top, relative } = checkoutRelative(apkPath, cwd, "--apk");
  if (!relative) throw new CliUsageError(`--apk ${apkPath} names this checkout's top folder, not an APK file.`);
  const ignored = spawnSync("git", ["check-ignore", "-q", "--", relative], { cwd: top, windowsHide: true });
  if (ignored.status === 0) {
    throw new CliUsageError(
      `--apk ${apkPath} is ignored by git, so it does not travel to the other machine. Pass --gradle to build the app there.`,
    );
  }
  return relative.split(path.sep).join("/");
}

function patchTooLargeError(allowNoCode = false): CliUsageError {
  const hint = allowNoCode
    ? "Pass --no-code if the command does not need repo files, or --code as-is to reuse the remote copy without syncing."
    : "Pass --code as-is to reuse the remote copy without syncing.";
  return new CliUsageError(
    `The uncommitted changes are over ${REMOTE_WORK_MAX_PATCH_BYTES / (1024 * 1024)} MiB. Commit and push them, then run the command again. ${hint} `
    + "Or carry them over yourself: check out the same commit there, tar the changed files, copy the bundle with daex files push --machine <name> (up to 256 MiB per file), then unpack it and delete the files you deleted, with --code as-is.",
  );
}

function gitHere(cwd: string, args: string[], env?: NodeJS.ProcessEnv, allowNoCode = false): Buffer {
  const result = spawnSync("git", args, {
    cwd,
    maxBuffer: REMOTE_WORK_MAX_PATCH_BYTES * 2,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", ...(env ?? {}) },
    windowsHide: true,
  });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOBUFS") {
    throw patchTooLargeError(allowNoCode);
  }
  if (result.error || result.status !== 0) {
    const detail = (result.stderr?.toString("utf8") || result.error?.message || "").trim().split("\n").slice(-2).join(" ");
    throw new CliUsageError(`git ${args[0]} failed in ${cwd}${detail ? `: ${detail}` : ""}`);
  }
  return result.stdout;
}

const gitText = (cwd: string, args: string[]): string => gitHere(cwd, args).toString("utf8").trim();

/** Whether this person set up their own ssh for git (env or `core.sshCommand`). */
function hasOwnSshSetup(top: string): boolean {
  if (process.env.GIT_SSH_COMMAND?.trim() || process.env.GIT_SSH?.trim()) return true;
  const configured = spawnSync("git", ["config", "--get", "core.sshCommand"], { cwd: top, windowsHide: true, timeout: 5_000 });
  return configured.status === 0 && configured.stdout.toString("utf8").trim().length > 0;
}

function localCheckout(cwd: string): { top: string; head: string; branch: string | null } {
  let top: string;
  try {
    top = gitText(cwd, ["rev-parse", "--show-toplevel"]);
  } catch (error) {
    if (!/not a git repository/i.test(error instanceof Error ? error.message : String(error))) throw error;
    // The command runs in a copy of this checkout there, and there is none here.
    throw new CliUsageError(
      `${cwd} is not a Git checkout, so there is no work to copy to the other machine. `
      + "Run it from the project's folder, or pass --lane <lane> to run in a lane there, or --no-code when the command needs no code.",
    );
  }
  const branch = gitText(top, ["rev-parse", "--abbrev-ref", "HEAD"]);
  return { top, head: gitText(top, ["rev-parse", "HEAD"]), branch: branch === "HEAD" ? null : branch };
}

/** The commit and branch of this checkout: enough to make a missing copy there. No index read, no diff. */
export function readLocalHead(cwd: string): JsonObject {
  const { head, branch } = localCheckout(cwd);
  return { head, fetchRef: branch, branch };
}

/**
 * What the other machine needs to reproduce this checkout: the commit (which
 * must be on origin), the remote branch that holds it, and every uncommitted
 * change as one binary patch, untracked files included, as bytes (base64).
 * The checkout's own index is never touched: the patch is staged in a copy of
 * it, and the diff ignores the user's diff settings so it always applies.
 */
function readLocalWorkSource(cwd: string, options: { allowNoCode?: boolean } = {}): JsonObject {
  const allowNoCode = options.allowNoCode === true;
  const { top, head, branch } = localCheckout(cwd);
  // `head` read once, not `HEAD` again: the patch and its declared base stay one commit.
  const originRefsWithHead = (): string[] => gitText(top, ["branch", "-r", "--contains", head, "--format=%(refname:short)"])
    .split("\n").map((line) => line.trim()).filter((line) => line.startsWith("origin/") && line !== "origin/HEAD");
  let remoteRefs = originRefsWithHead();
  if (!remoteRefs.length) {
    // Pushed from another checkout, or this one has not fetched since: ask
    // origin once before refusing (the branch, or every branch when detached).
    // Never a prompt: a fetch that needs a password fails at once instead of
    // waiting on a dialog or the terminal the agent cannot answer.
    const fetched = spawnSync("git", ["fetch", "--quiet", "origin", ...(branch ? [branch] : [])], {
      cwd: top,
      windowsHide: true,
      timeout: 20_000,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        ...GIT_READ_ENV,
        ...GIT_HEADLESS_PROMPT_ENV,
        GCM_INTERACTIVE: "Never",
        // ssh may not ask either, unless the person set up their own ssh
        // (GIT_SSH_COMMAND, GIT_SSH or core.sshCommand: a key, plink, an
        // agent); theirs is kept, and stdin closed plus the time limit stop a
        // prompt there.
        ...(hasOwnSshSetup(top) ? {} : { GIT_SSH_COMMAND: "ssh -o BatchMode=yes" }),
      },
    });
    if (fetched.status === 0) remoteRefs = originRefsWithHead();
  }
  if (!remoteRefs.length) {
    throw new CliUsageError(
      `Commit ${head.slice(0, 12)} is not on origin as far as this checkout knows, so the other machine cannot check it out. `
      + "Shells, devices and builds there belong to a copy of your code at that commit. "
      + `Run git push ${branch ? "-u origin HEAD" : "origin HEAD:refs/heads/<new-branch>"} (or git fetch origin if it was pushed from elsewhere), then run the same command again; uncommitted changes travel by themselves.`,
    );
  }
  const fetchRef = (remoteRefs.find((ref) => ref === `origin/${branch}`) ?? remoteRefs[0]!).slice("origin/".length);
  const indexPath = gitText(top, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
  const tempIndex = path.join(os.tmpdir(), `ade-work-patch-${randomUUID()}`);
  let patch: Buffer;
  try {
    try {
      copyGitIndex(indexPath, tempIndex);
    } catch {
      // No index yet; git builds one.
    }
    const env = { GIT_INDEX_FILE: tempIndex };
    gitHere(top, ["add", "-A"], env, allowNoCode);
    patch = gitHere(top, [
      "diff", "--cached", "--binary", "--no-ext-diff", "--no-color", "--no-textconv",
      "--src-prefix=a/", "--dst-prefix=b/", head,
    ], env, allowNoCode);
  } finally {
    fs.rmSync(tempIndex, { force: true });
  }
  if (patch.length > REMOTE_WORK_MAX_PATCH_BYTES) {
    throw patchTooLargeError(allowNoCode);
  }
  return { head, fetchRef, branch, ...(patch.length ? { patchBase64: patch.toString("base64") } : {}) };
}

/* ──────────────────────────────────────────────────────────────────────────
   `ade files push|pull --machine <name>`: one file into or out of this chat's
   work copy there, in chunks over the machine link (the host side is
   desktop/src/main/services/remoteWork/remoteWorkFiles.ts). Both ends check
   the sha256, and a file lands under its name only once it is whole.
   ────────────────────────────────────────────────────────────────────────── */

/** One `work_copy_file` step on the other machine, its tool result unwrapped. */
export type WorkCopyFileCall = (args: JsonObject & { op: RemoteWorkFileOp }) => Promise<unknown>;

export type WorkCopyFileResult = {
  direction: "push" | "pull";
  localPath: string;
  remotePath: string;
  bytes: number;
  sha256: string;
};

const fileTooLarge = (file: string, bytes: number): CliUsageError => new CliUsageError(remoteWorkFileTooLargeMessage(bytes, file));

function answerRecord(value: unknown, step: string): JsonObject {
  if (!isRecord(value)) throw new Error(`The other machine gave no answer to ${step}.`);
  return value;
}

/** A remote path that ends in a separator names a folder there: the file keeps its name. */
function remoteTargetPath(remotePath: string, localPath: string): string {
  return /[\\/]$/.test(remotePath) ? `${remotePath}${path.basename(localPath)}` : remotePath;
}

export async function pushFileToWorkCopy(
  call: WorkCopyFileCall,
  /** `checkout`: the git checkout whose commit makes the copy there; `folder`: a folder sync's own copy there instead (cliRemoteFolder.ts). */
  input: { localPath: string; remotePath: string } & ({ checkout: string } | { folder: JsonObject }),
): Promise<WorkCopyFileResult> {
  const localPath = path.resolve(input.localPath);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(localPath);
  } catch {
    throw new CliUsageError(`${localPath} does not exist here.`);
  }
  if (!stat.isFile()) throw new CliUsageError(`${localPath} is not a file. daex files push copies one file; pack a folder first (tar or zip).`);
  if (stat.size > REMOTE_WORK_FILE_MAX_BYTES) throw fileTooLarge(localPath, stat.size);
  const sha256 = await fileSha256(localPath);
  const begun = answerRecord(await call({
    op: "push_begin",
    path: remoteTargetPath(input.remotePath, localPath),
    size: stat.size,
    sha256,
    // Enough to make the copy there when this chat has none yet.
    ...("folder" in input ? { folder: input.folder } : { remoteWork: readLocalHead(input.checkout) }),
  }), "push_begin");
  const transferId = asString(begun.transferId);
  if (!transferId) throw new Error("The other machine did not open the push.");
  // A folder sync's steps say so too, so each one goes where its push began.
  const folder = "folder" in input ? { folder: input.folder } : {};
  const chunkBytes = Math.min(
    REMOTE_WORK_FILE_CHUNK_BYTES,
    typeof begun.chunkBytes === "number" && begun.chunkBytes > 0 ? begun.chunkBytes : REMOTE_WORK_FILE_CHUNK_BYTES,
  );
  const fd = fs.openSync(localPath, "r");
  try {
    const buffer = Buffer.alloc(chunkBytes);
    let offset = 0;
    while (offset < stat.size) {
      const length = fs.readSync(fd, buffer, 0, Math.min(chunkBytes, stat.size - offset), offset);
      if (length <= 0) throw new CliUsageError(`${localPath} got shorter while it was sent; run the push again.`);
      await call({ op: "push_chunk", ...folder, transferId, offset, dataBase64: buffer.subarray(0, length).toString("base64") });
      offset += length;
    }
    const committed = answerRecord(await call({ op: "push_commit", ...folder, transferId }), "push_commit");
    // The other end checked the bytes against `sha256`; a file that changed
    // here while it was read fails there with both hashes named.
    return {
      direction: "push",
      localPath,
      remotePath: asString(committed.path) ?? input.remotePath,
      bytes: typeof committed.bytes === "number" ? committed.bytes : stat.size,
      sha256: asString(committed.sha256) ?? sha256,
    };
  } catch (error) {
    // Best effort: the other machine also drops a push idle for 10 minutes.
    await call({ op: "push_abort", ...folder, transferId }).catch(() => undefined);
    throw error;
  } finally {
    fs.closeSync(fd);
  }
}

export async function pullFileFromWorkCopy(
  call: WorkCopyFileCall,
  input: { remotePath: string; localPath: string },
): Promise<WorkCopyFileResult> {
  const stat = answerRecord(await call({ op: "pull_stat", path: input.remotePath }), "pull_stat");
  const size = typeof stat.size === "number" ? stat.size : -1;
  const sha256 = asString(stat.sha256) ?? "";
  const remotePath = asString(stat.path) ?? input.remotePath;
  if (size < 0 || !sha256) throw new Error("The other machine did not say how big the file is.");
  if (size > REMOTE_WORK_FILE_MAX_BYTES) throw fileTooLarge(remotePath, size);
  let localPath = path.resolve(input.localPath);
  const remoteName = path.basename(remotePath.replace(/\\/g, "/"));
  if (/[\\/]$/.test(input.localPath) || (fs.existsSync(localPath) && fs.statSync(localPath).isDirectory())) {
    localPath = path.join(localPath, remoteName);
  }
  fs.mkdirSync(path.dirname(localPath), { recursive: true });
  // Next to the target, so the rename at the end stays on one disk.
  const tempPath = path.join(path.dirname(localPath), `.${path.basename(localPath)}.ade-pull-${randomUUID()}.part`);
  const fd = fs.openSync(tempPath, "wx");
  let closed = false;
  try {
    const hash = createHash("sha256");
    let offset = 0;
    while (offset < size) {
      const chunk = answerRecord(await call({ op: "pull_chunk", path: input.remotePath, offset }), "pull_chunk");
      if (chunk.size !== size) throw new CliUsageError(`${remotePath} changed there while it was copied; run the pull again.`);
      if (chunk.offset !== offset || typeof chunk.dataBase64 !== "string") throw new Error(`The other machine did not return ${remotePath} at byte ${offset}.`);
      const bytes = Buffer.from(chunk.dataBase64, "base64");
      if (!bytes.length || offset + bytes.length > size) throw new Error(`The other machine returned ${remotePath} with the wrong length.`);
      fs.writeSync(fd, bytes, 0, bytes.length, offset);
      hash.update(bytes);
      offset += bytes.length;
    }
    fs.closeSync(fd);
    closed = true;
    const got = hash.digest("hex");
    if (got !== sha256) {
      throw new CliUsageError(`${remotePath} arrived with sha256 ${got}, not ${sha256} (it changed there while it was copied?); nothing was written. Run the pull again.`);
    }
    fs.renameSync(tempPath, localPath);
    return { direction: "pull", localPath, remotePath, bytes: size, sha256 };
  } catch (error) {
    if (!closed) fs.closeSync(fd);
    fs.rmSync(tempPath, { force: true });
    throw error;
  }
}
