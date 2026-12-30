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
  REMOTE_WORK_MAX_SYNC_BYTES,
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
 * Apple non-build actions that are device controls, simulator state or evidence
 * and need no checkout or repository at all. Other non-build actions (plans,
 * launch targets, previews, workspace reads) keep the legacy head-only request.
 */
const APPLE_DEVICE_ONLY_ACTIONS: ReadonlySet<string> = new Set([
  "claim", "attachToChatSession",
  "deviceList", "deviceCreate", "deviceAttach", "deviceStart", "deviceStop", "deviceDetach",
  "devicePromote", "deviceDelete", "deviceCleanup", "deviceLease", "deviceLeaseRelease", "deviceLeaseStatus",
  "getAutoRecord", "setAutoRecord", "runtimeList", "runtimeInstall", "runtimeInstallCancel",
  "setPosture", "getPosture", "getDuoModel", "duoAppStoreScreenshots",
  "startStream", "stopStream", "getStreamStatus", "frame", "settle", "watchFrame",
  "relaunchApp", "terminateApp", "uninstallApp", "getAppState", "getForegroundApp", "openUrl",
  "tap", "longPress", "typeText", "pressKey", "drag", "swipe", "scroll", "touch", "touchPath",
  "pressButton", "rotate", "selectPoint", "windowLayout",
  "getScreenSnapshot", "getInspectorSnapshot", "inspectPoint", "findElement", "tapElement",
  "fillElement", "scrollToElement", "waitForElement", "assertVisible",
  "getDeviceSettings", "setAppearance", "setContentSize", "setAccessibilityOption", "setLocation",
  "clearLocation", "setPermission", "sendPushNotification", "setStatusBar", "clearStatusBar",
  "startEventLog", "stopEventLog", "getEventLog",
  "screenshot", "captureProofBundle", "recordStart", "recordStop", "recordList", "recordDelete", "recordingsTotalBytes",
  "shutdown", "openDevice", "closeDevice", "getDeviceSession",
  "listPhysicalDevices", "expoTunnelStop", "shareCrashes", "shareCrashesDownload", "shareRevoke",
]);

/** `remoteWork` for a screen or device action that needs no checkout or repository at all. */
function deviceOnlyRemoteWork(): JsonObject {
  return { deviceOnly: true, sync: "none" };
}

/**
 * This checkout's head, branch and fetchRef for the source brain's workspace
 * binding. `allowNonGit` lets a shell in a local-only folder omit them: the
 * source then binds it as a folder workspace.
 */
export function readWorkspaceHead(cwd: string, options: { allowNonGit?: boolean } = {}): JsonObject {
  try {
    return readLocalHead(cwd);
  } catch (error) {
    if (options.allowNonGit === true && error instanceof CliUsageError && /is not a Git checkout/.test(error.message)) {
      return {};
    }
    throw error;
  }
}

/**
 * The payload for a call whose code the source brain syncs live
 * (`workspaceSync: true`) instead of packing a patch or bundle here. The
 * source brain compares `sourceRootDigest` with its lane's real path and
 * refuses a call from a different folder; only the digest travels, never the
 * raw source path. `sync: "none"` is explicit reuse (`--code as-is`,
 * reporting the copy's head); `sync: "discard"` is the gated fresh reset the
 * source brain decides on.
 */
function workspaceSyncPayload(cwd: string, sync: MachineWorkCopySync = null, options: { allowNonGit?: boolean } = {}): JsonObject {
  const head = readWorkspaceHead(cwd, options);
  return {
    workspaceSync: true,
    sourceRootDigest: createHash("sha256").update(fs.realpathSync.native(cwd)).digest("hex"),
    ...head,
    ...(sync ? { sync } : {}),
    ...(sync === "none" ? { reportHead: true } : {}),
  };
}

/**
 * A shell or terminal call bound for another machine. A chat id from here
 * means nothing there (the other machine knows this chat by the identity the
 * bridge carries), so it is dropped. A new shell that runs in the work copy
 * (`sync` set by `cliMachineTargeting`, no `--lane`) loses the lane the plan
 * defaulted to and carries either the source-owned live workspace marker
 * (`workspaceSync: true`, with head/branch/fetchRef when git) or, on an older
 * source brain, the legacy work source. `windowsArgv`: the words after `--` of
 * a shell in a lane there, when that machine runs Windows (the plan quoted
 * them before it knew). A work copy's shell sends its argv as is.
 */
export function withRemoteShellArgs(
  params: JsonObject,
  cwd: string,
  workCopy: MachineWorkCopy | null,
  windowsArgv: readonly string[] | null = null,
  options: { allowBundle?: boolean; workspaceSync?: boolean } = {},
): JsonObject {
  const toolArgs = isRecord(params.arguments) ? params.arguments : {};
  const { chatSessionId: _chatSessionId, ...args } = isRecord(toolArgs.args) ? toolArgs.args : {};
  let nextArgs: JsonObject = args;
  if (workCopy && toolArgs.domain === "pty" && toolArgs.action === "create") {
    const { laneId: _defaultLane, ...rest } = args;
    const argvFields: JsonObject = {
      ...(workCopy.argv?.length ? { argv: workCopy.argv } : {}),
      // A command there ends its shell, so the next command can sync.
      ...(asString(args.startupCommand) ? { exitWhenDone: true } : {}),
    };
    nextArgs = {
      ...rest,
      remoteWork: workCopy.scratch
        // No commit, no patch, no git at all: the command needs no code.
        ? { scratch: true, ...argvFields }
        : {
          ...(options.workspaceSync
            // The source brain owns the live workspace and setup; no path or
            // patch is packed here. A non-Git shell falls back to a folder workspace.
            ? workspaceSyncPayload(cwd, workCopy.sync, { allowNonGit: true })
            // Older source brain: the legacy one-way patch/bundle path.
            : remoteWorkPayload(workCopy.sync === "none" ? "head" : "build", cwd, workCopy.sync, {
              allowNoCode: true,
              allowBundle: options.allowBundle,
            })),
          ...argvFields,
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
 * this chat's work copy. A build emits the source-brain live workspace request
 * (or the legacy patch/bundle on an older brain); non-build device actions in
 * the new path are device-only, while workspace reads keep the head-only copy.
 */
export function withRemoteAppleArgs(
  params: JsonObject,
  cwd: string,
  workCopy: MachineWorkCopy | null,
  options: { allowBundle?: boolean; workspaceSync?: boolean } = {},
): JsonObject {
  const toolArgs = isRecord(params.arguments) ? params.arguments : {};
  if (!isRecord(toolArgs.args) || asString(toolArgs.args.laneId)) return params;
  const action = asString(toolArgs.action) ?? "";
  if (APPLE_MACHINE_ACTIONS.has(action)) return params;
  const sync = workCopy?.sync ?? null;
  const { chatSessionId: _chatSessionId, ...args } = toolArgs.args;
  let remoteWork: JsonObject;
  if (options.workspaceSync) {
    remoteWork = workCopy != null
      // Normal build verb: live two-way sync + setup selected by the source brain.
      ? workspaceSyncPayload(cwd, sync)
      // Device controls and evidence skip checkout/setup and git entirely;
      // other non-build actions that read the lane keep the head-only copy.
      : APPLE_DEVICE_ONLY_ACTIONS.has(action)
        ? deviceOnlyRemoteWork()
        : remoteWorkPayload("head", cwd, sync, { allowBundle: options.allowBundle });
  } else {
    // Older source brain: the legacy one-way path (patch/bundle or head-only).
    const builds = workCopy != null && sync !== "none";
    remoteWork = remoteWorkPayload(builds ? "build" : "head", cwd, sync, { allowBundle: options.allowBundle });
  }
  return {
    ...params,
    arguments: {
      ...toolArgs,
      args: { ...args, remoteWork },
    },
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
  options: { allowNoCode?: boolean; allowBundle?: boolean } = {},
): JsonObject {
  if (kind === "machine") return { sync: "none" };
  if (kind === "build") return { ...readLocalWorkSource(cwd, options), ...(sync ? { sync } : {}) };
  // Head-only calls (taps, screenshots, status, `--code as-is`) send only the
  // commit id without eagerly packing a bundle: if the remote copy already exists,
  // zero git bundling happens. If the remote copy doesn't exist yet and the commit
  // isn't on origin (and not `--code as-is`), `cliMachineTargeting` lazily packs once.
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
 * never needs the caller's repository. On a source brain with workspace sync
 * it is device-only (`deviceOnly: true`, `sync: "none"`); an older brain keeps
 * the legacy head-only/sync-none request. The chat id is the other machine's
 * to set, from the caller's identity; a `--lane` is passed on.
 */
export function withRemoteScreenArgs(
  params: JsonObject,
  cwd: string,
  options: { allowBundle?: boolean; workspaceSync?: boolean } = {},
): JsonObject {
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
        // Pure screen work never needs the caller's repository.
        remoteWork: options.workspaceSync
          ? deviceOnlyRemoteWork()
          : remoteWorkPayload(SCREEN_MACHINE_ACTIONS.has(action) ? "machine" : "head", cwd, null, { allowBundle: options.allowBundle }),
      },
    },
  };
}

/**
 * `ade app-control … --machine`: the App Control session there is this
 * chat's work copy's. A launch asks the source brain to sync live (or, with
 * `--code as-is`, to reuse the copy) and its `--cwd`, which must be inside
 * this checkout, becomes the same folder in the copy. A status or driver list
 * makes no copy; other verbs are device-only on a workspace-sync brain and
 * use the copy as it is on an older one.
 */
export function withRemoteAppControlArgs(
  params: JsonObject,
  cwd: string,
  workCopy: MachineWorkCopy | null,
  options: { allowBundle?: boolean; workspaceSync?: boolean } = {},
): JsonObject {
  const toolArgs = isRecord(params.arguments) ? params.arguments : {};
  if (!isRecord(toolArgs.args)) return params;
  const action = asString(toolArgs.action) ?? "";
  const { chatSessionId: _chatSessionId, ...args } = toolArgs.args;
  const runsCode = APP_CONTROL_CODE_SYNC.has(action);
  const sync = workCopy?.sync ?? null;
  const launchCwd = runsCode ? asString(args.cwd) : null;
  let remoteWork: JsonObject;
  if (options.workspaceSync) {
    remoteWork = APP_CONTROL_MACHINE_ACTIONS.has(action)
      ? remoteWorkPayload("machine", cwd, sync, { allowBundle: options.allowBundle })
      : runsCode
        // launch/open/start: live two-way sync (or explicit as-is reuse).
        ? workspaceSyncPayload(cwd, sync)
        // Observing/clicking/capturing a running app needs no repository checkout.
        : deviceOnlyRemoteWork();
  } else {
    // Older source brain: the legacy one-way path.
    remoteWork = remoteWorkPayload(
      APP_CONTROL_MACHINE_ACTIONS.has(action) ? "machine" : runsCode && sync !== "none" ? "build" : "head",
      cwd,
      sync,
      { allowBundle: options.allowBundle },
    );
  }
  return {
    ...params,
    arguments: {
      ...toolArgs,
      args: {
        ...args,
        ...(launchCwd ? { cwd: checkoutRelativePath(launchCwd, cwd, "--cwd") } : {}),
        remoteWork,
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
 * Compose preview ask the source brain to sync live (or the legacy patch on an
 * older brain); other actions are device-only on a workspace-sync brain and
 * use the copy as it is on an older one. A status or device list makes no
 * copy. The chat id is the other machine's to set, from the caller's identity.
 */
export function withRemoteAndroidArgs(
  params: JsonObject,
  cwd: string,
  workCopy: MachineWorkCopy | null = null,
  options: { allowBundle?: boolean; workspaceSync?: boolean } = {},
): JsonObject {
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
  let remoteWork: JsonObject;
  if (options.workspaceSync) {
    remoteWork = ANDROID_MACHINE_ACTIONS.has(action)
      ? remoteWorkPayload("machine", cwd, sync, { allowBundle: options.allowBundle })
      : buildVerb
        // A build/install/test/preview: live two-way sync (or explicit as-is reuse).
        ? workspaceSyncPayload(cwd, sync)
        // Reusing an installed app, device controls, emulator input and
        // screenshots need no repository checkout.
        : deviceOnlyRemoteWork();
  } else {
    // Older source brain: the legacy one-way path.
    remoteWork = remoteWorkPayload(ANDROID_MACHINE_ACTIONS.has(action) ? "machine" : builds ? "build" : "head", cwd, sync, { allowBundle: options.allowBundle });
  }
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
        remoteWork,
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

function combinedSyncTooLargeError(allowNoCode = false, hasBundle = false): CliUsageError {
  const capMiB = REMOTE_WORK_MAX_SYNC_BYTES / (1024 * 1024);
  const hint = allowNoCode
    ? "Pass --no-code if the command does not need repo files, or --code as-is to reuse the remote copy without syncing."
    : "Pass --code as-is to reuse the remote copy without syncing.";
  return new CliUsageError(
    (hasBundle
      ? `Your unpushed commits and uncommitted changes together are over ${capMiB} MiB. Push your branch (` + "`git push -u origin HEAD`" + `), then run the command again. `
      : `The uncommitted changes are over ${capMiB} MiB. Commit and push them, then run the command again. `)
    + `${hint} `
    + "Or carry them over yourself: check out the same commit there, tar the changed files, copy the bundle with daex files push --machine <name> (up to 256 MiB per file), then unpack it and delete the files you deleted, with --code as-is.",
  );
}

function gitHere(cwd: string, args: string[], env?: NodeJS.ProcessEnv, allowNoCode = false): Buffer {
  const result = spawnSync("git", args, {
    cwd,
    maxBuffer: REMOTE_WORK_MAX_SYNC_BYTES * 2,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", ...(env ?? {}) },
    windowsHide: true,
  });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOBUFS") {
    throw combinedSyncTooLargeError(allowNoCode, false);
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

const GITLINK_MODE = "160000";

function originRefsContaining(top: string, head: string): string[] {
  return gitText(top, ["branch", "-r", "--contains", head, "--format=%(refname:short)"])
    .split("\n").map((line) => line.trim()).filter((line) => line.startsWith("origin/") && line !== "origin/HEAD");
}

function listOriginRemoteRefs(top: string): string[] {
  return gitText(top, ["for-each-ref", "--format=%(refname)", "refs/remotes/origin/"])
    .split("\n").map((line) => line.trim()).filter((ref) => ref.length > 0 && ref !== "refs/remotes/origin/HEAD");
}

function defaultOriginRef(top: string, originRefs: readonly string[]): string {
  const sym = spawnSync("git", ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], {
    cwd: top,
    windowsHide: true,
    timeout: 5_000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
  const target = sym.status === 0 ? sym.stdout.toString("utf8").trim() : "";
  if (target && originRefs.includes(target)) return target;
  for (const preferred of ["refs/remotes/origin/main", "refs/remotes/origin/master"]) {
    if (originRefs.includes(preferred)) return preferred;
  }
  return originRefs[0]!;
}

/** Refuse submodule gitlinks and Git LFS files in unpushed commits before packing a bundle. */
function refuseUnportableUnpushedCommits(top: string, head: string): void {
  const raw = gitHere(top, ["log", "--raw", "-z", "--no-renames", "--format=", head, "--not", "--remotes=origin"]).toString("utf8");
  const fields = raw.split("\0");
  const paths: string[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const meta = fields[index]!;
    if (!meta.startsWith(":")) continue;
    const relative = fields[index + 1];
    index += 1;
    if (!relative) continue;
    const [oldMode, newMode] = meta.slice(1).split(" ");
    if (oldMode === GITLINK_MODE || newMode === GITLINK_MODE) {
      throw new CliUsageError("Submodule changes in your unpushed commits can't travel in a bundle; push them first.");
    }
    paths.push(relative);
  }
  if (paths.length === 0) return;
  const tempIndex = path.join(os.tmpdir(), `ade-work-lfs-${randomUUID()}`);
  try {
    const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_INDEX_FILE: tempIndex };
    const readTree = spawnSync("git", ["read-tree", head], { cwd: top, env, windowsHide: true, timeout: 30_000 });
    if (readTree.status !== 0) return;
    const checked = spawnSync("git", ["check-attr", "--cached", "-z", "--stdin", "filter"], {
      cwd: top,
      env,
      windowsHide: true,
      timeout: 30_000,
      input: `${[...new Set(paths)].join("\0")}\0`,
    });
    if (checked.status !== 0) return;
    const parts = checked.stdout.toString("utf8").split("\0");
    for (let index = 0; index + 2 < parts.length; index += 3) {
      if (parts[index + 2] === "lfs") {
        throw new CliUsageError("Git LFS files in your unpushed commits can't travel in a bundle; push them first.");
      }
    }
  } finally {
    fs.rmSync(tempIndex, { force: true });
  }
}

/**
 * Pack unpushed commits ending at `head` into a single-head git bundle against
 * `origin`'s default branch (retrying once with `--not --remotes=origin` if over
 * the remaining byte budget). Enforces the shared 16 MiB raw cap with `patchBytes`.
 */
function packUnpushedGitBundle(
  top: string,
  head: string,
  patchBytes: number,
  options: { allowNoCode?: boolean } = {},
): Buffer {
  const allowNoCode = options.allowNoCode === true;
  if (gitText(top, ["rev-parse", "--is-shallow-repository"]) === "true") {
    throw new CliUsageError(
      `Commit ${head.slice(0, 12)} is not on origin, and this checkout is a shallow clone so it can't bundle unpushed commits. `
      + "Run `git push -u origin HEAD` (or `git fetch --unshallow`), then run the same command again.",
    );
  }
  const originRefs = listOriginRemoteRefs(top);
  if (originRefs.length === 0) {
    throw new CliUsageError(
      `Commit ${head.slice(0, 12)} is not on origin, and this checkout has no origin/* refs to base a bundle on. `
      + "Run `git fetch origin` or `git push -u origin HEAD`, then run the same command again.",
    );
  }
  refuseUnportableUnpushedCommits(top, head);
  const currentHead = gitText(top, ["rev-parse", "HEAD"]);
  if (currentHead.toLowerCase() !== head.toLowerCase()) {
    throw new CliUsageError("HEAD moved while preparing your unpushed commits; run the command again.");
  }
  const budget = REMOTE_WORK_MAX_SYNC_BYTES - patchBytes;
  if (budget <= 0) throw combinedSyncTooLargeError(allowNoCode, true);

  const tryPack = (excludeArgs: readonly string[]): { ok: true; bytes: Buffer } | { ok: false; tooLarge: boolean; detail: string } => {
    const result = spawnSync("git", ["bundle", "create", "-q", "-", "HEAD", "--not", ...excludeArgs], {
      cwd: top,
      maxBuffer: budget + 64 * 1024,
      timeout: 60_000,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
      windowsHide: true,
    });
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOBUFS") {
      return { ok: false, tooLarge: true, detail: "exceeds size budget" };
    }
    if (result.error || result.status !== 0) {
      const detail = (result.stderr?.toString("utf8") || result.error?.message || "").trim().split("\n").slice(-2).join(" ");
      return { ok: false, tooLarge: false, detail };
    }
    if (result.stdout.length === 0) return { ok: false, tooLarge: false, detail: "empty bundle" };
    if (result.stdout.length > budget) return { ok: false, tooLarge: true, detail: "exceeds size budget" };
    return { ok: true, bytes: result.stdout };
  };

  const baseRef = defaultOriginRef(top, originRefs);
  let packed = tryPack([baseRef]);
  if (!packed.ok && packed.tooLarge) {
    // Stacked / feature branch whose base is another pushed `origin/*` branch:
    // retry once excluding all `origin/*` refs so only unpushed commits travel.
    packed = tryPack(["--remotes=origin"]);
  }
  if (!packed.ok) {
    if (packed.tooLarge) throw combinedSyncTooLargeError(allowNoCode, true);
    throw new CliUsageError(
      `Could not pack unpushed commit ${head.slice(0, 12)} into a git bundle${packed.detail ? `: ${packed.detail}` : ""}. `
      + "Run `git push -u origin HEAD`, then run the same command again.",
    );
  }
  return packed.bytes;
}

/** The commit and branch of this checkout: enough to identify the head cheaply. No index read, no diff, no bundle. */
export function readLocalHead(cwd: string): JsonObject {
  const { head, branch } = localCheckout(cwd);
  return { head, fetchRef: branch, branch };
}

/**
 * Lazily packs an unpushed single-head git bundle when a lightweight head-only
 * call (device tap/screenshot/status or first `files push`) hears `commit_not_on_origin`
 * from a peer that doesn't have the copy or commit yet.
 */
export function packUnpushedHeadBundle(cwd: string, expectedHead?: string | null): string | null {
  const { top, head } = localCheckout(cwd);
  if (expectedHead && head.toLowerCase() !== expectedHead.toLowerCase()) return null;
  const remoteRefs = originRefsContaining(top, head);
  if (remoteRefs.length > 0) return null;
  const bundle = packUnpushedGitBundle(top, head, 0);
  return bundle.toString("base64");
}

/**
 * What the other machine needs to reproduce this checkout: the commit (already
 * on origin for the zero-overhead fast path, or packed as a single-head git
 * bundle when unpushed and within the shared 16 MiB cap), the remote branch
 * that holds it, and every uncommitted change as one binary patch, untracked
 * files included, as bytes (base64).
 * The checkout's own index is never touched: the patch is staged in a copy of
 * it, and the diff ignores the user's diff settings so it always applies.
 */
function readLocalWorkSource(cwd: string, options: { allowNoCode?: boolean; allowBundle?: boolean } = {}): JsonObject {
  const allowNoCode = options.allowNoCode === true;
  const allowBundle = options.allowBundle !== false;
  const { top, head, branch } = localCheckout(cwd);
  // `head` read once, not `HEAD` again: the patch and its declared base stay one commit.
  let remoteRefs = originRefsContaining(top, head);
  if (!remoteRefs.length) {
    // Pushed from another checkout, or this one has not fetched since: ask
    // origin once before bundling or refusing (the branch, or every branch when detached).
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
    if (fetched.status === 0) remoteRefs = originRefsContaining(top, head);
  }
  if (!remoteRefs.length && !allowBundle) {
    throw new CliUsageError(
      `Commit ${head.slice(0, 12)} is not on origin as far as this checkout knows, so the other machine cannot check it out. `
      + "Shells, devices and builds there belong to a copy of your code at that commit. "
      + `Run git push ${branch ? "-u origin HEAD" : "origin HEAD:refs/heads/<new-branch>"} (or git fetch origin if it was pushed from elsewhere), then run the same command again; uncommitted changes travel by themselves.`,
    );
  }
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
  if (patch.length > REMOTE_WORK_MAX_SYNC_BYTES) {
    throw combinedSyncTooLargeError(allowNoCode, false);
  }
  if (remoteRefs.length > 0) {
    const fetchRef = (remoteRefs.find((ref) => ref === `origin/${branch}`) ?? remoteRefs[0]!).slice("origin/".length);
    return { head, fetchRef, branch, ...(patch.length ? { patchBase64: patch.toString("base64") } : {}) };
  }
  const bundle = packUnpushedGitBundle(top, head, patch.length, { allowNoCode });
  return {
    head,
    fetchRef: null,
    branch,
    bundleBase64: bundle.toString("base64"),
    ...(patch.length ? { patchBase64: patch.toString("base64") } : {}),
  };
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
  let fd: number | undefined;
  try {
    fd = fs.openSync(localPath, "r");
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
    if (fd !== undefined) fs.closeSync(fd);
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
