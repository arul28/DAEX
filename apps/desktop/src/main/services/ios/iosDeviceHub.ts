import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeLaunchArguments } from "./iosLaunchArgs";
import type {
  IosScreenSnapshot,
  IosSimulatorAppState,
  IosSimulatorAppLifecycleArgs,
  IosSimulatorRelaunchArgs,
  IosSimulatorAssertVisibleArgs,
  IosSimulatorCloseDeviceArgs,
  IosSimulatorCloseDeviceResult,
  IosSimulatorDevice,
  IosSimulatorDeviceArgs,
  IosSimulatorDeviceSession,
  IosSimulatorDeviceSettings,
  IosScreenElement,
  IosSimulatorElementActionResult,
  IosSimulatorElementMatch,
  IosSimulatorTypedCheck,
  IosSimulatorEventLogArgs,
  IosSimulatorEventLogPage,
  IosSimulatorEventPayload,
  IosSimulatorFillElementArgs,
  IosSimulatorFindElementArgs,
  IosSimulatorOpenDeviceArgs,
  IosSimulatorOpenUrlArgs,
  IosSimulatorProofBundle,
  IosSimulatorProofBundleArgs,
  IosSimulatorPushArgs,
  IosSimulatorScreenshot,
  IosSimulatorScrollToElementArgs,
  IosSimulatorSetAccessibilityArgs,
  IosSimulatorSetAppearanceArgs,
  IosSimulatorSetContentSizeArgs,
  IosSimulatorSetLocationArgs,
  IosSimulatorSetPermissionArgs,
  IosSimulatorStartEventLogArgs,
  IosSimulatorStopEventLogArgs,
  IosSimulatorStatusBarArgs,
  IosSimulatorTapElementArgs,
  IosSimulatorUninstallAppArgs,
  IosSimulatorWaitForElementArgs,
} from "../../../shared/types/iosSimulator";
import {
  IOS_SIMULATOR_ACTION_NOT_COMPARED_REASON,
  IOS_SIMULATOR_OUT_PATH_OUTSIDE_ROOT_CODE,
  IOS_SIMULATOR_OWNED_BY_OTHER_SESSION_CODE,
} from "../../../shared/types/iosSimulator";
import { notCheckedEffect } from "../../../shared/agentObservation";
import { isPathInside } from "../shared/pathCompare";
import { isPathEscapeError, resolvePathWithinRoot } from "../shared/utils";
import { createIosDeviceTools, type IosDeviceToolsRunCommand } from "./iosDeviceTools";
import { buildLogPredicate, createIosEventLog, type IosEventLogProcess } from "./iosEventLog";
import {
  buildElementRef,
  describeElement,
  describeMatchChoice,
  describeQuery,
  elementTapPoint,
  isEditableField,
  isElementInViewport,
  isInferredElement,
  isUnplacedElement,
  matchElements,
  scrollDirectionTowardElement,
  switchRowTapPoints,
  switchState,
} from "./iosSemanticActions";
import { areTwoControls, coveringElement, holdsPoint, isInertPoint, isPressControl, nested } from "./iosTapCover";
import { BRAND } from "../../../shared/brand";
import { resolveLaneAdeDir } from "../../../shared/adeDirNames";

/**
 * The device half of the iOS simulator surface.
 *
 * The service next door owns an APP session: a bundle id, a build root and a
 * lane. That is the right unit for "build this lane and run it", and the wrong
 * unit for everything else a human does with a simulator — open one, look at
 * what already runs there, switch it to dark mode, deny it the camera, read its
 * log. This hub owns that half, so the two never have to pretend to be one
 * thing.
 *
 * It holds no subprocess helpers of its own. Every process concern arrives
 * through `deps`, which is what lets the host service keep one companion, one
 * control queue, and one lane-safe build root.
 */

export class IosDeviceOwnedByOtherSessionError extends Error {
  readonly code = IOS_SIMULATOR_OWNED_BY_OTHER_SESSION_CODE;

  constructor(readonly ownerChatSessionId: string | null) {
    super(ownerChatSessionId
      ? `This simulator is open in another chat (${ownerChatSessionId}). Take it over to use it here.`
      : "This simulator is open in another chat. Take it over to use it here.");
    this.name = "IosDeviceOwnedByOtherSessionError";
  }
}

const DEFAULT_WAIT_TIMEOUT_MS = 5_000;
/** How long a relaunch asks for the pid it is about to replace. */
const PREVIOUS_PID_TIMEOUT_MS = 1_500;
const MAX_WAIT_TIMEOUT_MS = 60_000;
const WAIT_POLL_INTERVAL_MS = 350;
const PROOF_LOG_ROW_DEFAULT = 50;
/** Time the app gets to claim keyboard focus after `fill-element` taps a field. */
const FILL_FOCUS_SETTLE_MS = 100;
/** Time the app gets to show typed text before `fill-element` reads the field back. */
const FILL_READBACK_SETTLE_MS = 150;
/** One more read after this when the first did not see the text: a slow app, not a lost focus. */
const FILL_READBACK_RETRY_MS = 350;
/** Maximum bounded auto-scroll strokes to bring an offscreen element into the viewport. */
const MAX_AUTO_SCROLL_STEPS = 4;
const MAX_EXPLICIT_SCROLL_STEPS = 40;
const AUTO_SCROLL_SETTLE_MS = 250;

/** One more look at a switch the app redraws only after its own work. */
const SWITCH_READBACK_RETRY_MS = 350;

/** And how long to keep looking when the tap did change something: a switch can wait for a server. */
const SWITCH_SLOW_READBACK_MS = 2_000;

/** Clock, signal and battery live above this, and change on their own. */
const STATUS_BAR_HEIGHT = 50;

/** Time the app gets to settle after dismissing the iOS soft keyboard. */
const KEYBOARD_DISMISS_SETTLE_MS = 220;

const IOS_KEYBOARD_KEY_LABEL_RE = /^(?:[a-z0-9]|shift|delete|return|space|more|numbers|letters|dictation|next keyboard|emoji|go|search|done|send|join|route|yahoo|google)$/iu;

function isKeyboardElement(element: IosScreenElement, screenHeight = 0): boolean {
  const role = (element.role ?? element.elementType ?? "").toLowerCase();
  if (role === "key" || role.includes("keyboard")) return true;
  if (role !== "button") return false;
  if (screenHeight > 0 && element.frame.y < screenHeight * 0.45) return false;
  const label = (element.label ?? "").trim();
  if (!label || !IOS_KEYBOARD_KEY_LABEL_RE.test(label)) return false;
  // Software keyboard keys are compact tiles; exclude full-width app buttons.
  return element.frame.width <= 140 && element.frame.height <= 70;
}

function detectIosKeyboard(snapshot: IosScreenSnapshot): {
  visible: boolean;
  topY: number;
  dismissButton: IosScreenElement | null;
} {
  const screenHeight = snapshot.screen?.height ?? 0;
  let keyboardTop = Number.POSITIVE_INFINITY;
  let keyCount = 0;
  let explicitKeyboard = false;
  let dismissButton: IosScreenElement | null = null;
  for (const el of snapshot.elements) {
    const role = (el.role ?? el.elementType ?? "").toLowerCase();
    const label = (el.label ?? "").trim();
    if (/^(?:hide keyboard|dismiss keyboard)$/iu.test(label) && (!screenHeight || el.frame.y >= screenHeight * 0.4)) {
      dismissButton = el;
      explicitKeyboard = true;
      keyboardTop = Math.min(keyboardTop, el.frame.y);
      continue;
    }
    if (role.includes("keyboard") && el.frame.height >= 120) {
      explicitKeyboard = true;
      keyboardTop = Math.min(keyboardTop, el.frame.y);
      continue;
    }
    if (isKeyboardElement(el, screenHeight)) {
      keyCount += 1;
      keyboardTop = Math.min(keyboardTop, el.frame.y);
    }
  }
  const visible = explicitKeyboard || keyCount >= 6;
  return {
    visible,
    topY: Number.isFinite(keyboardTop) ? keyboardTop : screenHeight * 0.55,
    dismissButton,
  };
}

function pause(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function normaliseTyped(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

/** A password field: its text is never shown or read back. */
export function isSecureField(element: IosScreenElement): boolean {
  return [element.role, element.elementType, element.metadata?.role_description]
    .some((value) => typeof value === "string" && /secure/i.test(value));
}

function overlapRatio(a: IosScreenElement["frame"], b: IosScreenElement["frame"]): number {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  if (width <= 0 || height <= 0) return 0;
  const smaller = Math.min(a.width * a.height, b.width * b.height);
  return smaller > 0 ? (width * height) / smaller : 0;
}

/** The element of a point read that is the field `target` was, or null. */
function sameElement(target: IosScreenElement, read: IosScreenElement[]): IosScreenElement | null {
  const identifier = target.identifier?.trim();
  if (identifier) {
    const byIdentifier = read.find((element) => element.identifier?.trim() === identifier);
    if (byIdentifier) return byIdentifier;
  }
  const role = (target.role ?? target.elementType ?? "").toLowerCase();
  const label = target.label?.trim().toLowerCase();
  return read.find((element) => {
    const sameRole = (element.role ?? element.elementType ?? "").toLowerCase() === role;
    if (!sameRole) return false;
    if (label && element.label?.trim().toLowerCase() === label) return true;
    return overlapRatio(element.frame, target.frame) >= 0.5;
  }) ?? null;
}

/** Whether a switch read at the target's place can be the target: the same identifier, or no other label. */
function isSameSwitch(target: IosScreenElement, read: IosScreenElement): boolean {
  const [wanted, found] = [target, read].map((element) => element.label?.trim().toLowerCase());
  const identifier = target.identifier?.trim();
  return !wanted || !found || wanted === found || Boolean(identifier && read.identifier?.trim() === identifier);
}

// No live frame comparison is available for older helpers and long presses.
const APPLE_ACTION_EFFECT = notCheckedEffect(IOS_SIMULATOR_ACTION_NOT_COMPARED_REASON);
const NOTHING_SENT_EFFECT = notCheckedEffect("nothing was sent");
/** What an action that stopped before its own tap or typing had already sent. */
const unsentEffect = (sent: { scrolled: boolean; keyboard: string | null }) => {
  const parts = [sent.keyboard, sent.scrolled ? "the screen was scrolled" : null].filter(Boolean);
  return parts.length ? notCheckedEffect(`${parts.join(", ")}, and nothing else was sent`) : NOTHING_SENT_EFFECT;
};
/** Coordinates an agent read before a scroll are old, so its answer names the scroll. */
const scrollNotes = (offScreen: boolean, covered: boolean) => [
  offScreen ? "Scrolled first: it was off screen." : null,
  covered ? "Scrolled first: another element covered its center." : null,
];
const READ_ONLY_EFFECT = notCheckedEffect("this command reads the screen; it does not act");

export type IosDeviceHubDeps = {
  run: IosDeviceToolsRunCommand;
  /** Spawns `log stream` on a device. Injected so tests never fork a process. */
  spawnLogStream: (deviceUdid: string, predicate: string | null) => IosEventLogProcess;
  /** Opens Simulator.app in the background. */
  openSimulatorApp: () => void;
  resolveDevice: (deviceUdid?: string | null) => Promise<IosSimulatorDevice>;
  resolveControlDeviceUdid: (deviceUdid?: string | null) => Promise<string>;
  getScreenSnapshot: (args: { deviceUdid?: string | null; projectRoot?: string | null; laneId?: string | null }, tapQuery?: IosSimulatorFindElementArgs["query"]) => Promise<IosScreenSnapshot>;
  screenshot: (args: { deviceUdid?: string | null; projectRoot?: string | null; laneId?: string | null; outPath?: string | null }) => Promise<IosSimulatorScreenshot>;
  /** `noRecord` is the semantic action's own (`tap-element --no-record`): its input starts no recording. */
  tap: (args: { deviceUdid?: string | null; x: number; y: number; count?: number | null; noRecord?: boolean | null }) => Promise<unknown>;
  tapWithEffect?: (args: { deviceUdid: string; x: number; y: number; count?: number | null; noRecord?: boolean | null }) => Promise<typeof APPLE_ACTION_EFFECT>;
  /** A press held at one point (`tap-element --hold-ms`). */
  longPress: (args: { deviceUdid?: string | null; x: number; y: number; durationMs: number; noRecord?: boolean | null }) => Promise<unknown>;
  /** Viewport scroll, used to bring offscreen elements into view before tapping/filling. */
  scroll?: (args: { deviceUdid?: string | null; direction: "up" | "down" | "left" | "right"; amount?: number | null; noRecord?: boolean | null }) => Promise<unknown>;
  /** `secure`: the field is known (a password field or not), so the recording knows whether to show the text. */
  typeText: (args: { deviceUdid?: string | null; text: string; noRecord?: boolean | null; secure?: boolean; clear?: boolean }) => Promise<unknown>;
  /**
   * The element at one point and its children (device points), with no tree
   * walk: `fill-element` reads its field back with it. Null when nothing
   * answers there or the helper cannot read one point.
   */
  readElementAt: (deviceUdid: string, x: number, y: number) => Promise<IosScreenElement[] | null>;
  /**
   * A short, advisory wait until the relaunched app is the one accessibility
   * reports in front, so the next `snapshot` reads it, not the process it replaced.
   */
  waitForForeground?: (deviceUdid: string, bundleId: string, pids: { expectedPid: number | null; previousPid: number | null }) => Promise<void>;
  resolveBuildRoot: (args: { projectRoot?: string | null; laneId?: string | null }) => Promise<string>;
  /**
   * The chat holding the APP session, when there is one.
   *
   * The hub owns the device half and cannot see the app half, but a guard that
   * only knows about device sessions protects nothing in the common case: a
   * chat that ran `launch` holds an app session and usually no device session
   * at all.
   */
  getAppSessionOwner: () => string | null;
  /**
   * The device the APP session runs on, when there is one.
   *
   * The two sessions can name the same simulator and belong to different
   * chats, so releasing the device half has to know whether shutting the
   * simulator down would take another chat's app session with it.
   */
  getAppSessionDeviceUdid: () => string | null;
  /** Optional hook to end an active `apple launch` app session when `closeDevice --shutdown` targets it. */
  releaseAppSession?: (args: {
    chatSessionId?: string | null;
    force?: boolean | null;
    ignoreOwnership?: boolean | null;
  }) => Promise<void>;
  emit: (payload: IosSimulatorEventPayload) => void;
  /**
   * Boot a device and wait for `bootstatus`. True only when this call booted
   * it. The service's one boot path (`simulatorPower.ts`), so a hub boot also
   * resets the helper session and drops the cached device list.
   */
  bootDevice: (device: IosSimulatorDevice) => Promise<boolean>;
  /**
   * Stop the device's recording, reset its helper session, and power it off.
   * True when it powered off, false when it was already off; throws on any
   * other `simctl` failure.
   */
  powerOffDevice: (deviceUdid: string) => Promise<boolean>;
  logger: {
    info: (event: string, data?: Record<string, unknown>) => void;
    debug: (event: string, data?: Record<string, unknown>) => void;
  };
  now?: () => Date;
  /** Filesystem seam for the proof bundle. Defaults to `node:fs`. */
  fileSystem?: {
    mkdir: (dir: string) => Promise<void>;
    writeFile: (filePath: string, contents: string) => Promise<void>;
  };
};

export function createIosDeviceHub(deps: IosDeviceHubDeps) {
  const now = deps.now ?? (() => new Date());
  const nowIso = () => now().toISOString();

  const tools = createIosDeviceTools({
    run: deps.run,
    writeTempFile: async (contents, extension) => {
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ade-ios-push-"));
      const filePath = path.join(dir, `payload${extension}`);
      await fs.promises.writeFile(filePath, contents, "utf8");
      return filePath;
    },
    removeFile: async (filePath) => {
      await fs.promises.rm(path.dirname(filePath), { recursive: true, force: true });
    },
    now,
  });

  const eventLog = createIosEventLog({
    spawnLogStream: deps.spawnLogStream,
    now,
    logger: deps.logger,
  });

  const fileSystem = deps.fileSystem ?? {
    mkdir: async (dir: string) => {
      await fs.promises.mkdir(dir, { recursive: true });
    },
    writeFile: async (filePath: string, contents: string) => {
      await fs.promises.writeFile(filePath, contents, "utf8");
    },
  };

  let deviceSession: IosSimulatorDeviceSession | null = null;
  /**
   * The chat that started the running event log.
   *
   * Owning "a stake in the simulator" is not enough to own the log. The device
   * session and the app session can belong to DIFFERENT chats, and there is
   * one log process per host, so a guard that accepted either owner let each
   * of them stop the other's log. The chat that started it keeps it.
   */
  let eventLogOwner: string | null = null;
  /**
   * Serializes the device-session transitions.
   *
   * `openDevice` checks ownership, then awaits a resolve and a boot before it
   * assigns the session. Two overlapping calls both pass the check while the
   * session is null, both boot a simulator, and the second assignment drops
   * the first one with no release, which leaves a booted simulator that no
   * `closeDevice` can reach. The queue makes the check, the boot, the release
   * and the assignment one step.
   */
  let deviceSessionQueue: Promise<unknown> = Promise.resolve();
  const serializeDeviceSession = <T,>(step: () => Promise<T>): Promise<T> => {
    const next = deviceSessionQueue.then(step, step);
    // The queue must survive a rejected step, so the chain keeps only the
    // settled signal and the caller keeps the error.
    deviceSessionQueue = next.then(() => undefined, () => undefined);
    return next;
  };
  /** `simctl location` is write-only, so ADE keeps its own record per device. */
  const lastLocationByDevice = new Map<string, { latitude: number; longitude: number }>();
  const statusBarOverridden = new Set<string>();

  const assertDeviceOwner = (chatSessionId: string | null | undefined, force: boolean | null | undefined) => {
    if (force === true) return;
    const owner = deviceSession?.chatSessionId ?? null;
    if (!owner) return;
    if ((chatSessionId ?? null) === owner) return;
    throw new IosDeviceOwnedByOtherSessionError(owner);
  };

  /**
   * Refuses a caller that did not start the running event log.
   *
   * Runs after `assertSimulatorOwner`, which answers "may this chat touch the
   * simulator at all". This one answers the narrower question the shared log
   * process actually poses: two chats can each hold a stake — one opened the
   * device, the other launched the app — and only one of them started the log.
   * A log nobody started is free to take.
   */
  const assertEventLogOwner = (
    chatSessionId: string | null | undefined,
    force: boolean | null | undefined,
  ) => {
    if (force === true) return;
    if (!eventLog.isRunning() || eventLogOwner === null) return;
    if ((chatSessionId ?? null) === eventLogOwner) return;
    throw new IosDeviceOwnedByOtherSessionError(eventLogOwner);
  };

  /**
   * Refuses a caller that owns neither half of the simulator.
   *
   * Used only by the operations a chat cannot undo. Either claim counts: the
   * chat that opened the device and the chat that launched the app both have a
   * stake in the app staying installed.
   */
  const assertSimulatorOwner = (chatSessionId: string | null | undefined, force: boolean | null | undefined) => {
    if (force === true) return;
    const caller = chatSessionId ?? null;
    const owners = [deviceSession?.chatSessionId ?? null, deps.getAppSessionOwner()]
      .filter((owner): owner is string => Boolean(owner));
    if (owners.length === 0) return;
    if (caller && owners.includes(caller)) return;
    // The app-session owner is the chat whose data this deletes, so it is named
    // first when both halves are claimed.
    const appOwner = deps.getAppSessionOwner();
    throw new IosDeviceOwnedByOtherSessionError(appOwner ?? owners[0] ?? null);
  };

  /**
   * Adds an `ade` row to the log and returns the value the caller produced.
   *
   * The log is what makes a device hub reviewable: a human reading it must see
   * that the dark-mode switch happened between two app log lines, not have to
   * infer it.
   */
  const recordAction = (message: string, command: string | null, deviceUdid: string | null = null) => {
    eventLog.record({ message, command, level: "action", deviceUdid });
  };

  /**
   * The installed app's executable name (`CFBundleExecutable`), the process
   * its log rows carry. Null when the app is not installed on that device,
   * or the name could not go in a predicate.
   */
  const appExecutableName = async (deviceUdid: string, bundleId: string): Promise<string | null> => {
    try {
      const { stdout } = await deps.run("xcrun", ["simctl", "get_app_container", deviceUdid, bundleId, "app"], { timeoutMs: 15_000 });
      const appPath = stdout.trim();
      if (!appPath) return null;
      const plist = await deps.run("/usr/bin/plutil", ["-extract", "CFBundleExecutable", "raw", "-o", "-", path.join(appPath, "Info.plist")], { timeoutMs: 10_000 });
      const name = plist.stdout.trim();
      if (!name) return null;
      buildLogPredicate({ process: name });
      return name;
    } catch {
      return null;
    }
  };

  const readSettings = async (deviceUdid?: string | null): Promise<IosSimulatorDeviceSettings> => {
    const udid = await deps.resolveControlDeviceUdid(deviceUdid);
    const settings = await tools.readSettings(udid);
    return {
      ...settings,
      location: lastLocationByDevice.get(udid) ?? null,
      statusBarOverridden: statusBarOverridden.has(udid),
    };
  };

  const announceSettings = async (deviceUdid: string) => {
    const settings = await readSettings(deviceUdid).catch(() => null);
    if (settings) deps.emit({ type: "device-settings-changed", settings });
  };

  const findMatch = async (
    args: IosSimulatorFindElementArgs,
    options: { labelPrefix?: boolean; tap?: boolean; fieldValue?: boolean } = {},
  ): Promise<{ match: IosSimulatorElementMatch | null; reason: string | null; choice: string | null; snapshot: IosScreenSnapshot }> => {
    const snapshot = await deps.getScreenSnapshot({
      deviceUdid: args.deviceUdid ?? null,
      projectRoot: args.projectRoot ?? null,
      laneId: args.laneId ?? null,
    }, options.tap ? args.query : undefined);
    const outcome = matchElements(snapshot.elements, args.query, options);
    if (!outcome.selected) {
      const truncatedProvider = snapshot.providers.find((provider) => provider.truncated);
      const isTruncated = snapshot.truncated === true || Boolean(truncatedProvider?.truncated);
      const truncatedNote = isTruncated
        ? ` Accessibility tree was truncated${
          truncatedProvider?.truncatedBy?.length ? ` (${truncatedProvider.truncatedBy.join(", ")})` : ""
        } at ${snapshot.elements.length} elements; the target may be further down the tree — scroll or narrow the query.`
        : "";
      const reason = outcome.reason
        ? `${outcome.reason}${truncatedNote}`
        : (truncatedNote.trim() || null);
      return { match: null, reason, choice: null, snapshot };
    }
    return {
      match: {
        ref: buildElementRef(outcome.selected),
        element: outcome.selected,
        matchCount: outcome.matches.length,
        ...(outcome.note ? { note: outcome.note } : {}),
      },
      reason: null,
      choice: describeMatchChoice(outcome, args.query),
      snapshot,
    };
  };

  /**
   * Finds `found` again after the screen moved. Neither the query nor the ref
   * names it alone: rows of one list often share a ref (one identifier for all
   * of them), and an index counts from another row once the first ones scroll
   * away. So the ref and the label must both agree. An element whose words
   * changed in place still counts when it is, and always was, the query's only
   * match; anything else is not found, rather than another row.
   * `hadOthers`: the query matched more than this one on a screen seen before,
   * so the only match now can be another row, after this one left the list.
   */
  const findAgain = async (
    args: IosSimulatorFindElementArgs,
    found: IosSimulatorElementMatch,
    hadOthers: boolean,
    options: { fieldValue?: boolean } = {},
  ): ReturnType<typeof findMatch> => {
    const next = await findMatch(args, { labelPrefix: true, ...options });
    const sameLabel = next.match?.element.label === found.element.label;
    if (next.match && sameLabel && next.match.ref === found.ref) return next;
    if (found.ref && !found.ref.startsWith("pos:")) {
      const byRef = await findMatch({ ...args, query: { ref: found.ref, label: found.element.label } });
      if (byRef.match?.matchCount === 1) return byRef;
    }
    if (!next.match || sameLabel || (next.match.matchCount === 1 && !hadOthers)) return next;
    return { ...next, match: null, choice: null };
  };

  /**
   * Ensures a matched element's tap center sits inside the visible viewport.
   * When offscreen, performs up to `maxSteps` bounded scrolls, reacquires the
   * element ({@link findAgain}), and
   * verifies viewport containment before returning.
   */
  const ensureElementInViewport = async (
    args: IosSimulatorFindElementArgs & { noRecord?: boolean | null },
    initial: { match: IosSimulatorElementMatch; choice: string | null; snapshot: IosScreenSnapshot },
    { maxSteps = MAX_AUTO_SCROLL_STEPS, ...findOptions }: { maxSteps?: number; fieldValue?: boolean } = {},
  ): Promise<
    | {
      ok: true;
      match: IosSimulatorElementMatch;
      choice: string | null;
      snapshot: IosScreenSnapshot;
      scrolledSteps: number;
      /** For the next {@link findAgain}. */
      hadOthers: boolean;
    }
    | { ok: false; match: IosSimulatorElementMatch | null; snapshot: IosScreenSnapshot; message: string; scrolledSteps: number }
  > => {
    let current = initial;
    let hadOthers = initial.match.matchCount > 1;
    if (isElementInViewport(current.match.element, current.snapshot.screen)) {
      return { ok: true, ...current, scrolledSteps: 0, hadOthers };
    }
    if (!deps.scroll) {
      return {
        ok: false,
        match: current.match,
        snapshot: current.snapshot,
        message: `${describeElement(current.match.element)} is outside the viewport and automatic scrolling is unavailable.`,
        scrolledSteps: 0,
      };
    }
    for (let step = 1; step <= maxSteps; step += 1) {
      const plan = scrollDirectionTowardElement(current.match.element, current.snapshot.screen);
      if (!plan) {
        return { ok: true, ...current, scrolledSteps: step - 1, hadOthers };
      }
      const scale = current.snapshot.screen.scale > 0 ? current.snapshot.screen.scale : 1;
      await deps.scroll({
        deviceUdid: current.snapshot.deviceUdid,
        direction: plan.direction,
        amount: Math.round(plan.amountPoints * scale),
        noRecord: args.noRecord,
      });
      await pause(AUTO_SCROLL_SETTLE_MS);
      const next = await findAgain(args, current.match, hadOthers, findOptions);
      if (!next.match) {
        return {
          ok: false,
          match: null,
          snapshot: next.snapshot,
          message: next.reason ?? `${describeQuery(args.query)} disappeared after scrolling ${step} time(s).`,
          scrolledSteps: step,
        };
      }
      current = { match: next.match, choice: next.choice, snapshot: next.snapshot };
      hadOthers ||= next.match.matchCount > 1;
      if (isElementInViewport(current.match.element, current.snapshot.screen)) {
        return { ok: true, ...current, scrolledSteps: step, hadOthers };
      }
    }
    return {
      ok: false,
      match: current.match,
      snapshot: current.snapshot,
      message: `${describeElement(current.match.element)} remained outside the viewport after ${maxSteps} scroll(s).`,
      scrolledSteps: maxSteps,
    };
  };

  /**
   * Refuses an action on an element ADE inferred from source rather than read
   * from the screen (a SwiftUI tab placed at an equal slice of its bar): its
   * frame is a guess, and a tap there reported `ok` while nothing changed.
   * The answer names the point, so a caller who knows better can tap it.
   */
  const inferredRefusal = (
    match: IosSimulatorElementMatch,
    action: "tap" | "fill",
    keyboard: string | null,
  ): IosSimulatorElementActionResult | null => {
    const effect = unsentEffect({ keyboard, scrolled: false });
    const nothingSent = keyboard ? "It was not touched." : "Nothing was sent.";
    if (isUnplacedElement(match.element)) {
      return {
        ok: false,
        action,
        match,
        matchCount: match.matchCount,
        message: `${describeElement(match.element)} is in an iPadOS window that could not be placed on the screen, so its frame `
          + `is relative to that window and a tap there would land elsewhere. ${nothingSent} Run the command again `
          + "(a window still opening is placed on the next read), or `daex apple window --fill`.",
        waitedMs: null,
        effect,
      };
    }
    if (!isInferredElement(match.element)) return null;
    const point = elementTapPoint(match.element);
    const where = match.element.sourceFile
      ? ` from ${match.element.sourceFile}${match.element.sourceLine ? `:${match.element.sourceLine}` : ""}`
      : "";
    return {
      ok: false,
      action,
      match,
      matchCount: match.matchCount,
      message: `${JSON.stringify(match.element.label ?? "That element")} is not in the accessibility tree: ${BRAND.NAME} inferred it${where} `
        + `as a slice of the Tab Bar, so its place is a guess. ${nothingSent}`
        + (point ? ` If the tab is drawn there, run: daex apple tap ${point.x} ${point.y}` : ""),
      waitedMs: null,
      effect,
    };
  };

  /**
   * Reads the filled field back once (one point read at its centre, not a
   * snapshot) and says whether the text is in it. A field that is gone from
   * its place, a secure field and an older helper are "unknown", never a
   * claim either way.
   */
  const checkTyped = async (
    target: IosScreenElement,
    text: string,
    deviceUdid: string,
  ): Promise<{ typed: IosSimulatorTypedCheck; detail: string }> => {
    const wanted = normaliseTyped(text);
    if (!wanted) return { typed: "unknown", detail: "Nothing printable was typed, so there is nothing to look for." };
    if (isSecureField(target)) return { typed: "unknown", detail: "A secure field hides its text, so it cannot be read back." };
    const point = elementTapPoint(target);
    if (!point) return { typed: "unknown", detail: "The field has no frame to read back." };
    const before = target.value ? normaliseTyped(target.value) : "";
    let last: { element: IosScreenElement | null; values: string[]; hit: IosScreenElement | null } | null = null;
    for (const waitMs of [FILL_READBACK_SETTLE_MS, FILL_READBACK_RETRY_MS]) {
      await pause(waitMs);
      const read = await deps.readElementAt(deviceUdid, point.x, point.y).catch(() => null);
      if (!read) return { typed: "unknown", detail: "The field could not be read back (nothing answered at its place, or this helper cannot read one point)." };
      const element = sameElement(target, read);
      const values = element
        ? read
          .filter((candidate) => candidate === element || overlapRatio(candidate.frame, element.frame) >= 0.9)
          .map((candidate) => candidate.value ?? "")
          .filter(Boolean)
        : [];
      last = { element, values, hit: read[0] ?? null };
      if (!element) continue;
      const holds = values.some((value) => normaliseTyped(value).includes(wanted));
      if (holds && !(before.includes(wanted) && normaliseTyped(element.value ?? "") === before)) {
        return { typed: "verified", detail: `The field reads ${JSON.stringify(element.value ?? values[0] ?? "")}.` };
      }
    }
    if (!last?.element) {
      return {
        typed: "unknown",
        detail: `The field is no longer at its place${last?.hit ? ` (${describeElement(last.hit)} is there now)` : ""}; the screen may have moved.`,
      };
    }
    const reads = last.element.value ?? last.values[0] ?? "";
    if (before.includes(wanted)) {
      return { typed: "unknown", detail: `The field already held that text before typing and still reads ${JSON.stringify(reads)}.` };
    }
    return {
      typed: "not-seen",
      detail: `The field reads ${JSON.stringify(reads)} after typing, without the text. It may never have taken focus, `
        + "or the app replaced the text. Check with a screenshot before you go on.",
    };
  };

  /**
   * Did the switch flip? Reads it back, and when neither it nor anything else
   * on the screen (`screenBefore`) moved, taps the row's other end once: the
   * first tap missed the control. The elements decide that, not the pixels, which another
   * switch's animation changes too; a screen with something new on it (an
   * alert asking first) is never tapped again.
   */
  const confirmSwitch = async (
    target: IosScreenElement,
    before: "on" | "off",
    screenBefore: IosScreenSnapshot,
    readScreen: () => Promise<IosScreenSnapshot | null>,
    first: { x: number; y: number },
    firstEffect: typeof APPLE_ACTION_EFFECT,
    tapAt: (at: { x: number; y: number }) => Promise<typeof APPLE_ACTION_EFFECT>,
  ): Promise<{ effect: typeof APPLE_ACTION_EFFECT; ok: boolean; note: string | null }> => {
    const read = async (): Promise<"on" | "off" | null> => {
      const hits = await deps.readElementAt(screenBefore.deviceUdid, first.x, first.y).catch(() => null);
      // A list that moved can have put another switch at this place.
      const element = hits ? sameElement(target, hits.filter((hit) => isSameSwitch(target, hit))) : null;
      return element ? switchState(element) : null;
    };
    const readSettled = async (after: typeof APPLE_ACTION_EFFECT) => {
      const deadline = Date.now() + (after.status === "observed" ? SWITCH_SLOW_READBACK_MS : SWITCH_READBACK_RETRY_MS);
      let now = await read();
      while (now === before && Date.now() < deadline) {
        await pause(SWITCH_READBACK_RETRY_MS);
        now = await read();
      }
      return now;
    };
    /** Null when the screen can't be read: no reason to tap again, and none to call it changed. */
    const screenMoved = async (): Promise<boolean | null> => {
      const next = await readScreen();
      if (!next) return null;
      const shown = (of: IosScreenSnapshot) => of.elements
        .filter((element) => element.frame.y >= STATUS_BAR_HEIGHT)
        .map((element) => [element.role, element.label, element.value, Math.round(element.frame.y)].join("|"))
        .sort().join("\n");
      return shown(next) !== shown(screenBefore);
    };
    let effect = firstEffect;
    const disabled = target.metadata?.enabled === false;
    let now = disabled ? await read() : await readSettled(effect);
    let moved: boolean | null = false;
    const lookAround = async () => {
      moved = now === before && !disabled ? await screenMoved() : false;
      // What moved can be the switch itself, just after the last read of it.
      if (moved) now = await read();
    };
    await lookAround();
    const other = switchRowTapPoints(target, screenBefore.screen).find((spot) => spot.x !== first.x);
    if (now === before && !disabled && moved === false && other) {
      effect = await tapAt(other);
      now = await readSettled(effect);
      await lookAround();
    }
    if (now === null) return { effect, ok: true, note: null };
    if (now !== before) return { effect: { status: "observed", reason: `the switch is now ${now}` }, ok: true, note: null };
    return moved
      ? { effect, ok: true, note: `The screen changed, but the switch still reads ${now}: the app may be asking first.` }
      : {
        effect: { status: "unconfirmed", reason: `the switch still reads ${now}` },
        ok: false,
        note: `The switch still reads ${now}${disabled ? ": the app has it disabled" : ""}.`,
      };
  };

  /**
   * `sent` is null when nothing was sent, else what the taps did, for
   * `unsentEffect`. `open` is true while the keyboard is still up.
   */
  const dismissIosKeyboard = async (
    snapshot: IosScreenSnapshot,
    deviceUdid: string | null,
    noRecord?: boolean | null,
    scope?: { projectRoot?: string | null; laneId?: string | null },
  ): Promise<{ sent: string | null; open: boolean }> => {
    const closed = { sent: "the keyboard was closed", open: false };
    const stillOpen = { sent: "the screen was tapped to close the keyboard", open: true };
    const kb = detectIosKeyboard(snapshot);
    if (!kb.visible) return { sent: null, open: false };
    const targetUdid = deviceUdid ?? snapshot.deviceUdid;
    if (kb.dismissButton) {
      const pt = elementTapPoint(kb.dismissButton);
      if (pt) {
        await deps.tap({ deviceUdid: targetUdid, x: pt.x, y: pt.y, noRecord });
        await pause(KEYBOARD_DISMISS_SETTLE_MS);
        return closed;
      }
    }
    // Prefer a StaticText inside the content area (y >= 85, inside ScrollViews)
    // over a nav-bar Heading so React Native / UIKit ScrollViews dismiss the
    // keyboard reliably without submitting the form. Never one on a control: the
    // text of a list row opens that row.
    const isSafeStatic = (el: IosScreenElement, roles: readonly string[], minY: number): boolean => {
      const role = (el.role ?? el.elementType ?? "").toLowerCase();
      if (!roles.includes(role)) return false;
      const cy = el.frame.y + el.frame.height / 2;
      if (el.frame.width <= 12 || el.frame.height <= 8 || cy < minY || cy >= kb.topY - 12) return false;
      const at = elementTapPoint(el);
      return at !== null && isInertPoint(snapshot.elements, at);
    };
    const neutral =
      snapshot.elements.find((el) => isSafeStatic(el, ["statictext"], 85))
      ?? snapshot.elements.find((el) => isSafeStatic(el, ["heading", "statictext"], 20));
    const topCenter = snapshot.screen && snapshot.screen.width > 0 && kb.topY > 60
      ? { x: Math.round(snapshot.screen.width * 0.5), y: Math.round(Math.max(40, Math.min(80, kb.topY * 0.35))) }
      : null;
    const pt = neutral
      ? elementTapPoint(neutral)
      : topCenter && isInertPoint(snapshot.elements, topCenter) ? topCenter : null;
    if (!pt) return { sent: null, open: true };
    await deps.tap({ deviceUdid: targetUdid, x: pt.x, y: pt.y, noRecord });
    await pause(KEYBOARD_DISMISS_SETTLE_MS);
    // Verify whether the neutral tap actually dismissed the keyboard. Never
    // send submit-capable keyboard action keys (Return/Done/Search/Go) here so
    // automatic dismissal can never submit an incomplete form.
    const afterStatic = await deps.getScreenSnapshot({
      deviceUdid: targetUdid,
      projectRoot: scope?.projectRoot ?? null,
      laneId: scope?.laneId ?? null,
    }).catch(() => null);
    if (!afterStatic || !detectIosKeyboard(afterStatic).visible) return closed;
    const screenHeight = afterStatic.screen?.height ?? snapshot.screen?.height ?? 0;
    const explicitHide = afterStatic.elements.find((el) => {
      const role = (el.role ?? el.elementType ?? "").toLowerCase();
      if (role !== "button" && role !== "key") return false;
      const label = (el.label ?? "").trim();
      if (screenHeight > 0 && el.frame.y < screenHeight * 0.35) return false;
      return /^(?:hide keyboard|dismiss keyboard)$/iu.test(label) && el.frame.width <= 140;
    });
    const keyPt = explicitHide ? elementTapPoint(explicitHide) : null;
    if (keyPt) {
      await deps.tap({ deviceUdid: targetUdid, x: keyPt.x, y: keyPt.y, noRecord });
      await pause(KEYBOARD_DISMISS_SETTLE_MS);
      const afterHide = await deps.getScreenSnapshot({
        deviceUdid: targetUdid,
        projectRoot: scope?.projectRoot ?? null,
        laneId: scope?.laneId ?? null,
      }).catch(() => null);
      return !afterHide || !detectIosKeyboard(afterHide).visible ? closed : stillOpen;
    }
    return stillOpen;
  };

  /**
   * Finds the element, and closes the keyboard first when it covers the element
   * or would swallow the tap. A miss sends nothing: a tap to close the keyboard
   * for an element that is not there opened another control. `keyboard` says
   * what was sent, if anything, and `keyboardOpen` that it did not close.
   */
  const findMatchClearingKeyboard = async (
    args: IosSimulatorFindElementArgs & { noRecord?: boolean | null },
    options: { tap: boolean; skipDismiss: boolean; dismissNonInput: boolean },
  ): Promise<Awaited<ReturnType<typeof findMatch>> & { keyboard: string | null; keyboardOpen: boolean }> => {
    const findOpts = options.tap ? { labelPrefix: true, tap: true } : { labelPrefix: true, fieldValue: true };
    const initial = { ...await findMatch(args, findOpts), keyboard: null, keyboardOpen: false };
    if (options.skipDismiss) return initial;
    const screenHeight = initial.snapshot.screen?.height ?? 0;
    const centerY = initial.match
      ? initial.match.element.frame.y + initial.match.element.frame.height / 2
      : 0;
    const targetIsKeyboard = Boolean(initial.match && isKeyboardElement(initial.match.element, screenHeight));
    const targetIsEditable = Boolean(initial.match && isEditableField(initial.match.element));
    const needsFullKeyboardCheck =
      (options.dismissNonInput
        ? (!initial.match || (!targetIsKeyboard && !targetIsEditable))
        : (!initial.match || (screenHeight > 0 && centerY >= screenHeight * 0.45)))
      && !detectIosKeyboard(initial.snapshot).visible
      && initial.snapshot.elements.length <= 3;
    const kbSnapshot = needsFullKeyboardCheck
      ? await deps.getScreenSnapshot({
        deviceUdid: args.deviceUdid ?? null,
        projectRoot: args.projectRoot ?? null,
        laneId: args.laneId ?? null,
      }).catch(() => initial.snapshot)
      : initial.snapshot;
    const kb = detectIosKeyboard(kbSnapshot);
    if (!initial.match) {
      return kb.visible
        ? { ...initial, reason: [initial.reason, "The keyboard is open and can hide it: close the keyboard or scroll, then run the command again."].filter(Boolean).join(" ") }
        : initial;
    }
    if (!kb.visible || targetIsKeyboard) return initial;
    // React Native ScrollViews default to keyboardShouldPersistTaps="never", so
    // the first tap while the keyboard is open only closes it and swallows the
    // press: close it first for a control that is no input.
    if (centerY < kb.topY && !(options.dismissNonInput && !targetIsEditable)) return initial;
    const { sent, open } = await dismissIosKeyboard(kbSnapshot, args.deviceUdid ?? null, args.noRecord, args);
    return { ...(sent ? await findMatch(args, findOpts) : initial), keyboard: sent, keyboardOpen: open };
  };

  /**
   * Occlusion guard: a point hit-test (`ax-hit`) says what is on top where the
   * touch would go. Near the top or bottom edge anything that is not the target
   * counts, as sticky chrome lives there. Elsewhere (a pinned button the
   * keyboard lifted, a snackbar) only a certain cover does (`coveringElement`).
   * A covered target is scrolled into the clear; one still under a certain
   * cover after that is refused, never touched. Only a tap scrolls for an edge
   * without a certain cover: a field there often answers with its container.
   */
  const clearOfCover = async (
    args: IosSimulatorFindElementArgs & { noRecord?: boolean | null },
    touch: { verb: "tap" | "long-press" | "fill"; aim: (element: IosScreenElement, screen: IosScreenSnapshot["screen"]) => { x: number; y: number } | null },
    start: {
      match: IosSimulatorElementMatch;
      choice: string | null;
      snapshot: IosScreenSnapshot;
      hadOthers: boolean;
      point: { x: number; y: number };
    },
  ): Promise<
    & { scrolled: boolean }
    & (
      | { ok: true; match: IosSimulatorElementMatch; choice: string | null; snapshot: IosScreenSnapshot; point: { x: number; y: number } }
      | { ok: false; match: IosSimulatorElementMatch | null; message: string }
    )
  > => {
    let { match, choice, snapshot, hadOthers, point } = start;
    if (!deps.readElementAt) return { ok: true, match, choice, snapshot, point, scrolled: false };
    const touched = { tap: "tapped", "long-press": "pressed", fill: "filled" }[touch.verb];
    const screenH = snapshot.screen?.height ?? 0;
    const inStickyEdgeZone = (y: number) => screenH > 0 && (y >= screenH * 0.72 || y <= screenH * 0.20);
    const hitMatchesTarget = (hits: IosScreenElement[] | null, el: IosScreenElement): boolean => {
      if (!hits || hits.length === 0) return false;
      const targetId = el.identifier?.trim().toLowerCase() ?? "";
      const targetLabel = el.label?.trim().toLowerCase() ?? "";
      return hits.some((h) => {
        if (targetId && h.identifier?.trim().toLowerCase() === targetId) return true;
        if (targetLabel && h.label?.trim().toLowerCase() === targetLabel && !areTwoControls(h, el)) return true;
        // The text area inside a field, or the field around it.
        if (touch.verb === "fill" && isEditableField(h) && nested(h, el)) return true;
        // A button in the field's place is not the field, and takes the tap.
        if (isEditableField(el) && isPressControl(h)) return false;
        const dx = Math.abs((h.frame.x + h.frame.width / 2) - (el.frame.x + el.frame.width / 2));
        const dy = Math.abs((h.frame.y + h.frame.height / 2) - (el.frame.y + el.frame.height / 2));
        return dx <= 8 && dy <= 8 && Math.abs(h.frame.width - el.frame.width) <= 24 && Math.abs(h.frame.height - el.frame.height) <= 24;
      });
    };
    // A point no element claims (a text field over a scroll view, say) hits
    // the app's own full-screen container. That covers nothing, and a scroll
    // for it moves the user's list without a reason.
    const hitIsScreenContainer = (hits: IosScreenElement[]): boolean =>
      hits.some((h) => h.frame.height >= screenH * 0.85 && h.frame.width >= (snapshot.screen?.width ?? 0) * 0.9);
    let scrolled = false;
    let coveredBy: IosScreenElement | null = null;
    // Two matches with one ref and label (the third "Delete" of a list) can change
    // places in a scroll, so a covered one is refused where it is.
    const found = match;
    const hasTwin = matchElements(snapshot.elements, args.query, { labelPrefix: true })
      .matches.filter((element) => element.label === found.element.label && buildElementRef(element) === found.ref).length > 1;
    let nudges = 0;
    let readTwice = false;
    let stuck = false;
    for (;;) {
      const hits = await deps.readElementAt(snapshot.deviceUdid, point.x, point.y).catch(() => null);
      if (!hits?.length) {
        // Nothing answered: a cover seen a moment ago still counts while the point is on it.
        if (coveredBy && !holdsPoint(coveredBy, point)) coveredBy = null;
        break;
      }
      coveredBy = null;
      if (hitMatchesTarget(hits, match.element) || hitIsScreenContainer(hits)) break;
      coveredBy = coveringElement(match.element, hits, point, snapshot.elements);
      const atEdge = inStickyEdgeZone(point.y) && (touch.verb === "tap" || coveredBy !== null);
      if (stuck || nudges === 2 || (!coveredBy && !atEdge)) break;
      // Away from the edges, look twice before scrolling the person's list:
      // a sheet or a list still moving looks like a cover for a moment.
      const nudge = Boolean(deps.scroll) && (atEdge || readTwice) && !(coveredBy && hasTwin);
      if (!nudge && (readTwice || !coveredBy)) break;
      if (nudge && deps.scroll) {
        const scale = snapshot.screen.scale > 0 ? snapshot.screen.scale : 1;
        let direction: "up" | "down" = point.y >= screenH * 0.72 ? "down" : "up";
        if (coveredBy && !atEdge) {
          // Toward the side of the cover with more room, above the keyboard.
          const keyboard = detectIosKeyboard(snapshot);
          const roomBelow = (keyboard.visible ? keyboard.topY : screenH) - (coveredBy.frame.y + coveredBy.frame.height);
          direction = coveredBy.frame.y >= roomBelow ? "down" : "up";
        }
        await deps.scroll({
          deviceUdid: snapshot.deviceUdid,
          direction,
          amount: Math.round(160 * scale),
          noRecord: args.noRecord,
        });
        nudges += 1;
        scrolled = true;
      }
      readTwice = true;
      await pause(AUTO_SCROLL_SETTLE_MS);
      const again = { fieldValue: touch.verb === "fill" };
      let next = await findAgain(args, match, hadOthers, again);
      // A list glides on after the scroll, and a tap would go where the
      // target was: wait until two looks find it in one place.
      for (let look = 0, still = !nudge; !still && next.match && look < 6; look += 1) {
        const seenAt = next.match.element.frame.y;
        hadOthers ||= next.match.matchCount > 1;
        await pause(AUTO_SCROLL_SETTLE_MS);
        next = await findAgain(args, next.match, hadOthers, again);
        still = next.match !== null && Math.abs(next.match.element.frame.y - seenAt) < 2;
      }
      if (!next.match) {
        return {
          ok: false,
          match: null,
          scrolled,
          message: `${describeElement(match.element)} was not ${touched}: ${coveredBy ? describeElement(coveredBy) : "another element"} covered it, `
            + `and it is not on the screen ${nudge ? "after scrolling to clear it. Scroll it back into view" : "now. Look at the screen"}, then run the command again.`,
        };
      }
      const nextPoint = touch.aim(next.match.element, next.snapshot.screen);
      if (!nextPoint) {
        return { ok: false, match: next.match, scrolled, message: `${describeElement(next.match.element)} has no usable frame to tap after scrolling.` };
      }
      // At the end of its list it will not move again: one last look, then decide.
      stuck = nudge && Math.abs(nextPoint.y - point.y) < 4;
      match = next.match;
      choice = next.choice;
      snapshot = next.snapshot;
      hadOthers ||= match.matchCount > 1;
      point = nextPoint;
    }
    if (coveredBy) {
      return {
        ok: false,
        match,
        scrolled,
        message: `${describeElement(coveredBy)} covers ${describeElement(match.element)}, so the ${touch.verb === "long-press" ? "press" : "tap"} would press the covering element. `
          + `The target was not ${touched}${scrolled ? ", and scrolling did not clear it" : ""}. `
          + "Close what covers it (a keyboard, a sheet, a banner) or scroll the target clear, then run the command again."
          + (touch.verb === "tap" ? ` To tap that point anyway: daex apple tap ${point.x} ${point.y}` : ""),
      };
    }
    return { ok: true, match, choice, snapshot, point, scrolled };
  };

  /**
   * True when a chat other than `chatSessionId` runs an app on this device.
   *
   * Shutting such a device down hands that chat a dead simulator and a session
   * that still says it is running, so every release path asks this before it
   * shuts anything down.
   */
  const appSessionHeldByAnotherChat = (
    deviceUdid: string,
    chatSessionId: string | null,
  ): boolean => {
    const appOwner = deps.getAppSessionOwner();
    return appOwner !== null
      && appOwner !== chatSessionId
      && deps.getAppSessionDeviceUdid() === deviceUdid;
  };

  /**
   * Lets go of a tracked session: shuts the simulator down when asked, stops a
   * log stream that was following it, and announces the release.
   *
   * Shared by `closeDevice`, by `openDevice` taking over a different device,
   * and by `releaseDeviceIfOwnedBy`, so every release lets go of the same
   * things.
   */
  const releaseTrackedDevice = async (
    previous: IosSimulatorDeviceSession,
    shouldShutdown: boolean,
    /**
     * The chat doing the releasing, and whether it is overriding.
     *
     * `releasedBy` is required, not defaulted: the plausible default is the
     * session's own owner, which is the chat being released rather than the
     * one releasing it, and that reading makes the guard below weaker instead
     * of stronger. A new release path has to say who is releasing.
     */
    by: { releasedBy: string | null; force: boolean },
  ): Promise<boolean> => {
    let shutdown = false;
    // Asked here rather than at each call site: `openDevice`, `closeDevice`
    // and `releaseDeviceIfOwnedBy` all shut devices down, and a guard on one
    // of them protects nothing on the other two.
    //
    // `force` passes through because this is the hub's only power-off. An
    // absolute guard would leave a simulator no hub command could shut down,
    // and `close-device --force` already tells the user it closes one anyway.
    if (
      shouldShutdown
      && !by.force
      && appSessionHeldByAnotherChat(previous.deviceUdid, by.releasedBy)
    ) {
      deps.logger.info("ios_simulator.device_shutdown_skipped_app_session", {
        deviceUdid: previous.deviceUdid,
      });
      shouldShutdown = false;
    }
    if (shouldShutdown) {
      shutdown = await deps.powerOffDevice(previous.deviceUdid).catch((error: unknown) => {
        deps.logger.debug("ios_simulator.device_shutdown_failed", {
          deviceUdid: previous.deviceUdid,
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      });
    }
    if (eventLog.activeDeviceUdid() === previous.deviceUdid) {
      eventLog.stop();
      eventLogOwner = null;
    }
    deps.emit({ type: "device-session-released", previousDeviceSession: previous });
    return shutdown;
  };

  return {
    /* ----------------------------------------------------------------- *
     * Device sessions
     * ----------------------------------------------------------------- */

    getDeviceSession(): IosSimulatorDeviceSession | null {
      return deviceSession;
    },

    /**
     * Boots a simulator and claims it, with no build and no app.
     *
     * A device that was already booted is adopted rather than re-booted, and
     * `bootedByAde` records the difference, so closing the session never shuts
     * down a simulator the user started for something else.
     */
    openDevice(args: IosSimulatorOpenDeviceArgs = {}): Promise<IosSimulatorDeviceSession> {
      return serializeDeviceSession(async () => {
        assertDeviceOwner(args.chatSessionId, args.force);
        const device = await deps.resolveDevice(args.deviceUdid ?? null);
        const bootedNow = await deps.bootDevice(device);
        // Opt-in only: once Simulator.app runs, every booted simulator (every
        // lane's) gets a window. The device is ADE's to show by default.
        if (args.openWindow === true) deps.openSimulatorApp();
        const previous = deviceSession;
        const isSameDevice = previous?.deviceUdid === device.udid;
        // Re-opening the same device keeps the original answer to "did ADE boot
        // this?". The device is booted by the second call, so reading the state
        // alone would record `false` and leave `closeDevice` with no reason to
        // shut down a simulator ADE started.
        const bootedByAde = (isSameDevice && previous?.bootedByAde === true) || bootedNow;
        if (previous && !isSameDevice) {
          // Opening another device ends the session on this one, so it is
          // released here rather than left untracked. ADE shuts it down when ADE
          // booted it, which is what `closeDevice` would have done; a simulator
          // the user started stays running.
          await releaseTrackedDevice(previous, previous.bootedByAde, {
            releasedBy: args.chatSessionId ?? null,
            // Opening another device is not a request to shut this one down,
            // so `force` here would only mean "take a device another chat is
            // using and kill its app too". It never does.
            force: false,
          });
        }
        deviceSession = {
          deviceUdid: device.udid,
          deviceName: device.name,
          chatSessionId: args.chatSessionId ?? null,
          laneId: args.laneId ?? null,
          openedAt: nowIso(),
          bootedByAde,
        };
        deps.logger.info("ios_simulator.device_session_started", {
          deviceUdid: device.udid,
          bootedByAde,
      });
      recordAction(
        `Opened ${device.name}.`,
        `daex ios-sim open-device --device ${device.udid}`,
        device.udid,
      );
      deps.emit({ type: "device-session-started", deviceSession });
      return deviceSession;
      });
    },

    /**
     * Releases the tracked device session.
     *
     * A named device that is not the tracked one is answered with a no-op
     * rather than an error. The CLI forwards `--device`, so closing the session
     * on the device the caller actually named is the only safe reading of
     * `close-device --device <udid>`, and "close a device that is not open" is
     * not a failure worth throwing over.
     */
    closeDevice(args: IosSimulatorCloseDeviceArgs = {}): Promise<IosSimulatorCloseDeviceResult> {
      return serializeDeviceSession(async () => {
        const requested = args.deviceUdid?.trim() || null;
        if (!deviceSession) {
          const appDeviceUdid = deps.getAppSessionDeviceUdid();
          if (appDeviceUdid && (!requested || requested === appDeviceUdid)) {
            const appOwner = deps.getAppSessionOwner();
            const ownedByOther = Boolean(appOwner && appOwner !== args.chatSessionId);
            if (args.shutdownDevice === true) {
              if (args.ignoreOwnership !== true && !args.force && ownedByOther) {
                throw new IosDeviceOwnedByOtherSessionError(appOwner);
              }
              await deps.releaseAppSession?.({
                chatSessionId: args.chatSessionId,
                force: args.force,
                ignoreOwnership: args.ignoreOwnership,
              });
              const shutdown = await deps.powerOffDevice(appDeviceUdid);
              return { released: true, shutdown, previousDeviceSession: null };
            }
            const result: IosSimulatorCloseDeviceResult & { hint?: string } = {
              released: false,
              shutdown: false,
              previousDeviceSession: null,
              hint: `No open-device session is active; simulator ${appDeviceUdid} is running a \`${BRAND.CLI} apple launch\` session. Run \`${BRAND.CLI} apple stop\` to power off the simulator (or \`${BRAND.CLI} apple shutdown\` to end the launch session while leaving it running).`,
            };
            return result;
          }
          return { released: false, shutdown: false, previousDeviceSession: null };
        }
        if (requested && requested !== deviceSession.deviceUdid) {
          return { released: false, shutdown: false, previousDeviceSession: null };
        }
        if (args.ignoreOwnership !== true) {
          assertDeviceOwner(args.chatSessionId, args.force);
        }
        const previous = deviceSession;
        deviceSession = null;
        const shutdown = await releaseTrackedDevice(
          previous,
          args.shutdownDevice ?? previous.bootedByAde,
          {
            releasedBy: args.chatSessionId ?? null,
            // `force` only, not `ignoreOwnership`. They are different claims:
            // `--force` says "take this from another chat", while
            // `--ignore-ownership` says only "step around the device-session
            // guard in my own name" — the lane-scoped drawer's intent. Letting
            // the softer one through here would shut down a simulator another
            // chat is running an app on, which is what it never asked for.
            force: args.force === true,
          },
        );
        return { released: true, shutdown, previousDeviceSession: previous };
      });
    },

    /**
     * Drops the device session a chat owns when that chat goes away.
     *
     * The owner check runs inside the queue, not before it. Read outside, a
     * chat that ended could release a session another chat opened in the gap
     * between the check and the release.
     *
     * `keepRunning` lets go of the session only: a device ADE booted stays
     * on (a turn that ended, not a chat that went away).
     */
    releaseDeviceIfOwnedBy(chatSessionId: string, options: { keepRunning?: boolean } = {}): Promise<IosSimulatorCloseDeviceResult> {
      return serializeDeviceSession(async () => {
        const previous = deviceSession;
        if (!previous || previous.chatSessionId !== chatSessionId) {
          return { released: false, shutdown: false, previousDeviceSession: null };
        }
        deviceSession = null;
        // Cleanup after a chat that went away. Nobody asked for this, so it
        // never overrides another chat's app session.
        const shutdown = await releaseTrackedDevice(previous, previous.bootedByAde && options.keepRunning !== true, {
          releasedBy: chatSessionId,
          force: false,
        });
        return { released: true, shutdown, previousDeviceSession: previous };
      });
    },

    /* ----------------------------------------------------------------- *
     * Device tools
     * ----------------------------------------------------------------- */

    getDeviceSettings: async (args: IosSimulatorDeviceArgs = {}) => readSettings(args.deviceUdid),

    async setAppearance(args: IosSimulatorSetAppearanceArgs): Promise<IosSimulatorDeviceSettings> {
      const udid = await deps.resolveControlDeviceUdid(args.deviceUdid);
      await tools.setAppearance(udid, args.appearance);
      recordAction(
        `Set appearance to ${args.appearance}.`,
        `daex ios-sim appearance ${args.appearance} --device ${udid}`,
        udid,
      );
      void announceSettings(udid);
      return readSettings(udid);
    },

    async setContentSize(args: IosSimulatorSetContentSizeArgs): Promise<IosSimulatorDeviceSettings> {
      const udid = await deps.resolveControlDeviceUdid(args.deviceUdid);
      await tools.setContentSize(udid, args.contentSize);
      recordAction(
        `Set text size to ${args.contentSize}.`,
        `daex ios-sim content-size ${args.contentSize} --device ${udid}`,
        udid,
      );
      void announceSettings(udid);
      return readSettings(udid);
    },

    async setAccessibilityOption(args: IosSimulatorSetAccessibilityArgs): Promise<IosSimulatorDeviceSettings> {
      const udid = await deps.resolveControlDeviceUdid(args.deviceUdid);
      await tools.setAccessibilityOption(udid, args.option, args.enabled);
      recordAction(
        `${args.enabled ? "Enabled" : "Disabled"} ${args.option}.`,
        `daex ios-sim accessibility ${args.option} ${args.enabled ? "on" : "off"} --device ${udid}`,
        udid,
      );
      void announceSettings(udid);
      return readSettings(udid);
    },

    async setLocation(args: IosSimulatorSetLocationArgs): Promise<IosSimulatorDeviceSettings> {
      const udid = await deps.resolveControlDeviceUdid(args.deviceUdid);
      await tools.setLocation(udid, { latitude: args.latitude, longitude: args.longitude });
      lastLocationByDevice.set(udid, { latitude: args.latitude, longitude: args.longitude });
      recordAction(
        `Set location to ${args.latitude}, ${args.longitude}.`,
        `daex ios-sim location ${args.latitude} ${args.longitude} --device ${udid}`,
        udid,
      );
      void announceSettings(udid);
      return readSettings(udid);
    },

    async clearLocation(args: IosSimulatorDeviceArgs = {}): Promise<IosSimulatorDeviceSettings> {
      const udid = await deps.resolveControlDeviceUdid(args.deviceUdid);
      await tools.clearLocation(udid);
      lastLocationByDevice.delete(udid);
      recordAction("Cleared the simulated location.", `daex ios-sim location --clear --device ${udid}`, udid);
      void announceSettings(udid);
      return readSettings(udid);
    },

    async setPermission(args: IosSimulatorSetPermissionArgs): Promise<{ ok: true }> {
      const udid = await deps.resolveControlDeviceUdid(args.deviceUdid);
      await tools.setPermission({
        deviceUdid: udid,
        bundleId: args.bundleId ?? null,
        service: args.service,
        action: args.action,
      });
      // A `reset` takes the whole service back to its default and carries no
      // bundle id, so both the row and the command leave it out. Printing it
      // regardless gave a log row reading "for undefined" and a command nobody
      // could run.
      const bundleId = args.bundleId?.trim() || null;
      recordAction(
        bundleId
          ? `${args.action} ${args.service} for ${bundleId}.`
          : `${args.action} ${args.service}.`,
        `daex ios-sim permission ${args.action} ${args.service}`
          + (bundleId ? ` --bundle-id ${bundleId}` : "")
          + ` --device ${udid}`,
        udid,
      );
      return { ok: true };
    },

    async sendPushNotification(args: IosSimulatorPushArgs): Promise<{ ok: true }> {
      const udid = await deps.resolveControlDeviceUdid(args.deviceUdid);
      await tools.sendPush({ ...args, deviceUdid: udid });
      recordAction(
        `Sent a push notification to ${args.bundleId}.`,
        `daex ios-sim push --bundle-id ${args.bundleId} --device ${udid}`,
        udid,
      );
      return { ok: true };
    },

    async openUrl(args: IosSimulatorOpenUrlArgs): Promise<{ ok: true }> {
      const udid = await deps.resolveControlDeviceUdid(args.deviceUdid);
      await tools.openUrl(udid, args.url);
      recordAction(`Opened ${args.url}.`, `daex ios-sim open-url ${args.url} --device ${udid}`, udid);
      return { ok: true };
    },

    /**
     * Restarts the app that is already installed.
     *
     * Distinct from `launch`, which builds the lane worktree first. A human
     * asking to relaunch wants to see the same binary from its first screen,
     * and paying for a rebuild to get there is the wrong price.
     */
    async relaunchApp(args: IosSimulatorRelaunchArgs): Promise<IosSimulatorAppState> {
      const udid = await deps.resolveControlDeviceUdid(args.deviceUdid);
      // Validated before the terminate, because the catch below is deliberately
      // blind: an app that is not running must not fail a relaunch, and without
      // this an empty bundle id would be swallowed there and then handed to
      // `launch` anyway.
      if (!args.bundleId?.trim()) throw new Error("A relaunch needs a bundle id.");
      const launchArguments = normalizeLaunchArguments(args.arguments);
      // Only a hint for the wait below, so a slow simulator costs it a moment, never the relaunch.
      const previousPid = deps.waitForForeground
        ? await tools.getAppState(udid, args.bundleId, PREVIOUS_PID_TIMEOUT_MS).then((state) => state.pid, () => null)
        : null;
      await tools.terminateApp(udid, args.bundleId).catch(() => {
        // Terminating an app that is not running is not a failure; the launch
        // below is what the caller actually asked for.
      });
      const expectedPid = await tools.launchApp(udid, args.bundleId, launchArguments);
      recordAction(
        `Relaunched ${args.bundleId}.`,
        // The arguments are not recorded: one can carry a token, and the
        // action log ends up in proof bundles.
        `daex ios-sim relaunch --bundle-id ${args.bundleId} --device ${udid}${launchArguments.length ? ` -- <${launchArguments.length} launch arguments>` : ""}`,
        udid,
      );
      // The app has started either way: a helper that cannot answer never fails the relaunch.
      await deps.waitForForeground?.(udid, args.bundleId.trim(), { expectedPid, previousPid }).catch(() => undefined);
      return tools.getAppState(udid, args.bundleId);
    },

    async terminateApp(args: IosSimulatorAppLifecycleArgs): Promise<{ ok: true }> {
      const udid = await deps.resolveControlDeviceUdid(args.deviceUdid);
      await tools.terminateApp(udid, args.bundleId);
      recordAction(
        `Terminated ${args.bundleId}.`,
        `daex ios-sim terminate --bundle-id ${args.bundleId} --device ${udid}`,
        udid,
      );
      return { ok: true };
    },

    /**
     * Removes an app and its container.
     *
     * This is the only device tool that is guarded, and the only one a chat
     * cannot undo: an uninstall deletes the app's data, while every other tool
     * here sets a value the owner can see and set back. Input — `tap`, `type`,
     * `drag` — is deliberately unguarded for the same reason, because ADE's
     * lane-scoped surface drives whatever session its lane is running. Pass
     * `force` to take it anyway.
     */
    async uninstallApp(args: IosSimulatorUninstallAppArgs): Promise<{ ok: true }> {
      assertSimulatorOwner(args.chatSessionId, args.force);
      const udid = await deps.resolveControlDeviceUdid(args.deviceUdid);
      await tools.uninstallApp(udid, args.bundleId);
      recordAction(
        `Uninstalled ${args.bundleId}.`,
        `daex ios-sim uninstall --bundle-id ${args.bundleId} --device ${udid}`,
        udid,
      );
      return { ok: true };
    },

    async setStatusBar(args: IosSimulatorStatusBarArgs): Promise<{ ok: true }> {
      const udid = await deps.resolveControlDeviceUdid(args.deviceUdid);
      await tools.setStatusBar({ ...args, deviceUdid: udid });
      statusBarOverridden.add(udid);
      recordAction("Set a status bar override.", `daex ios-sim status-bar --device ${udid}`, udid);
      return { ok: true };
    },

    async clearStatusBar(args: IosSimulatorDeviceArgs = {}): Promise<{ ok: true }> {
      const udid = await deps.resolveControlDeviceUdid(args.deviceUdid);
      await tools.clearStatusBar(udid);
      statusBarOverridden.delete(udid);
      recordAction("Cleared the status bar override.", `daex ios-sim status-bar --clear --device ${udid}`, udid);
      return { ok: true };
    },

    async getAppState(args: IosSimulatorAppLifecycleArgs): Promise<IosSimulatorAppState> {
      const udid = await deps.resolveControlDeviceUdid(args.deviceUdid);
      return tools.getAppState(udid, args.bundleId);
    },

    /* ----------------------------------------------------------------- *
     * Event log
     * ----------------------------------------------------------------- */

    /**
     * Follows one app's `os_log` output on one device.
     *
     * Both halves of the guard matter. The bundle id is required because
     * `log stream` reads the whole device, so an unscoped run hands the caller
     * every other app's rows and the system's. The ownership check is here and
     * not only in the drawer because there is one log process per host: a
     * second chat that could start or stop it would take the first chat's log
     * away, and a control disabled in one renderer stops nothing.
     *
     * It checks BOTH halves, like `uninstallApp`. The common shape is a chat
     * that ran `launch`: it holds an app session and no device session at all,
     * so a guard that only knew about device sessions would wave through every
     * caller in exactly the case the log is most used.
     */
    async startEventLog(args: IosSimulatorStartEventLogArgs): Promise<IosSimulatorEventLogPage> {
      assertSimulatorOwner(args.chatSessionId, args.force);
      assertEventLogOwner(args.chatSessionId, args.force);
      const bundleId = (args.bundleId ?? "").trim();
      if (bundleId.length === 0) {
        throw new Error(
          "Refusing to start the event log without a bundle id: `log stream` reads the whole device, so an unscoped run returns every other app's rows and the system's.",
        );
      }
      const udid = await deps.resolveControlDeviceUdid(args.deviceUdid);
      const subsystem = args.subsystem?.trim() || null;
      // The app's own process by default, so NSLog and a Logger under any
      // subsystem arrive; a name that cannot go in a predicate is left out
      // rather than failing the start. A `--process` the caller typed is
      // checked strictly by the predicate builder.
      const processName = args.process?.trim() || await appExecutableName(udid, bundleId);
      eventLog.start({ deviceUdid: udid, bundleId, subsystem, process: processName });
      eventLogOwner = args.chatSessionId ?? null;
      return eventLog.read({ deviceUdid: udid });
    },

    stopEventLog(args: IosSimulatorStopEventLogArgs = {}): IosSimulatorEventLogPage {
      assertSimulatorOwner(args.chatSessionId, args.force);
      assertEventLogOwner(args.chatSessionId, args.force);
      eventLog.stop();
      eventLogOwner = null;
      return eventLog.read({});
    },

    /**
     * Reads new rows.
     *
     * A caller that names a device it is not reading gets an empty page rather
     * than another device's rows. The log follows one device at a time, and a
     * drawer that switched devices would otherwise keep appending the old
     * device's lines under the new device's header with no way to tell.
     */
    async getEventLog(args: IosSimulatorEventLogArgs = {}): Promise<IosSimulatorEventLogPage> {
      const requested = args.deviceUdid?.trim();
      const following = eventLog.activeDeviceUdid();
      // Check before reading, not after. `read` resets the dropped-row counter,
      // so answering a mismatched caller from a page it already consumed would
      // eat a gap the legitimate reader is owed — and a silently truncated log
      // reads as a quiet one.
      if (requested && following && following !== requested) {
        return {
          deviceUdid: following,
          running: eventLog.isRunning(),
          rows: [],
          cursor: args.sinceId ?? 0,
          dropped: 0,
          lastError: null,
        };
      }
      // A lane's log holds ADE's rows for every device it drove (its extras
      // too), so a read keeps the named device's, else the followed one's.
      return eventLog.read({ sinceId: args.sinceId ?? null, limit: args.limit ?? null, deviceUdid: requested || following });
    },

    recordAction,

    /* ----------------------------------------------------------------- *
     * Semantic actions
     * ----------------------------------------------------------------- */

    async findElement(args: IosSimulatorFindElementArgs): Promise<IosSimulatorElementActionResult> {
      const { match, reason, choice } = await findMatch(args, { labelPrefix: true });
      const inferred = match && isInferredElement(match.element)
        ? "Inferred from source, not read from the screen: its frame is a guess."
        : null;
      return {
        ok: Boolean(match),
        action: "assert",
        match,
        matchCount: match?.matchCount ?? 0,
        message: match ? [describeElement(match.element), inferred, match.note, choice].filter(Boolean).join(" ") : reason,
        waitedMs: null,
        effect: READ_ONLY_EFFECT,
      };
    },

    async tapElement(args: IosSimulatorTapElementArgs): Promise<IosSimulatorElementActionResult> {
      const holdMs = args.holdMs ?? null;
      if (holdMs !== null && (!Number.isFinite(holdMs) || holdMs <= 0)) {
        throw new Error("holdMs must be a positive number of milliseconds.");
      }
      const rawCount = args.count ?? null;
      if (rawCount !== null && (!Number.isFinite(rawCount) || rawCount < 1 || rawCount > 3)) {
        throw new Error("count must be an integer between 1 and 3.");
      }
      const tapCount = rawCount !== null ? Math.round(rawCount) : 1;
      if (holdMs !== null && tapCount > 1) {
        throw new Error("Cannot combine holdMs and count > 1 on tapElement.");
      }
      const initial = await findMatchClearingKeyboard(args, {
        tap: true,
        skipDismiss: false,
        dismissNonInput: true,
      });
      const { keyboard, keyboardOpen } = initial;
      if (!initial.match) {
        return { ok: false, action: "tap", match: null, matchCount: 0, message: initial.reason, waitedMs: null, effect: unsentEffect({ keyboard, scrolled: false }) };
      }
      const refused = inferredRefusal(initial.match, "tap", keyboard);
      if (refused) return refused;
      const positioned = await ensureElementInViewport(args, {
        match: initial.match,
        choice: initial.choice,
        snapshot: initial.snapshot,
      });
      if (!positioned.ok) {
        return {
          ok: false,
          action: "tap",
          match: positioned.match,
          matchCount: positioned.match?.matchCount ?? 0,
          message: positioned.message,
          waitedMs: null,
          effect: unsentEffect({ keyboard, scrolled: positioned.scrolledSteps > 0 }),
        };
      }
      let { match, choice, snapshot } = positioned;
      const { scrolledSteps, hadOthers } = positioned;
      // A switch row answers only at the end that holds its switch.
      const oneTap = holdMs === null && tapCount === 1;
      const aim = (element: IosScreenElement, screen: IosScreenSnapshot["screen"]) =>
        (oneTap ? switchRowTapPoints(element, screen)[0] : undefined) ?? elementTapPoint(element);
      let point = aim(match.element, snapshot.screen);
      if (!point) {
        return {
          ok: false,
          action: "tap",
          match,
          matchCount: match.matchCount,
          message: `${describeElement(match.element)} has no usable frame to tap.`,
          waitedMs: null,
          effect: unsentEffect({ keyboard, scrolled: scrolledSteps > 0 }),
        };
      }
      const clear = await clearOfCover(args, { verb: holdMs !== null ? "long-press" : "tap", aim }, { match, choice, snapshot, hadOthers, point });
      if (!clear.ok) {
        return {
          ok: false,
          action: "tap",
          match: clear.match,
          matchCount: clear.match?.matchCount ?? 0,
          message: clear.message,
          waitedMs: null,
          effect: unsentEffect({ keyboard, scrolled: clear.scrolled || scrolledSteps > 0 }),
        };
      }
      ({ match, choice, snapshot, point } = clear);
      let effect = APPLE_ACTION_EFFECT;
      let flipped: Awaited<ReturnType<typeof confirmSwitch>> | null = null;
      if (holdMs !== null) {
        await deps.longPress({ deviceUdid: args.deviceUdid ?? null, x: point.x, y: point.y, durationMs: holdMs, noRecord: args.noRecord });
      } else {
        const tapAt = async (at: { x: number; y: number }) => {
          const target = {
            deviceUdid: snapshot.deviceUdid,
            x: at.x,
            y: at.y,
            ...(tapCount > 1 ? { count: tapCount } : {}),
            noRecord: args.noRecord,
          };
          if (deps.tapWithEffect) return deps.tapWithEffect(target);
          await deps.tap(target);
          return APPLE_ACTION_EFFECT;
        };
        const before = oneTap ? switchState(match.element) : null;
        // Both looks at the screen are full reads: the lookup that found the
        // switch can leave out parts of it, which would then look new.
        const readScreen = () => deps.getScreenSnapshot({
          deviceUdid: snapshot.deviceUdid,
          projectRoot: args.projectRoot ?? null,
          laneId: args.laneId ?? null,
        }).catch(() => null);
        const screenBefore = before ? await readScreen() ?? snapshot : snapshot;
        effect = await tapAt(point);
        if (before) {
          flipped = await confirmSwitch(match.element, before, screenBefore, readScreen, point, effect, tapAt);
          effect = flipped.effect;
        }
      }
      recordAction(
        `${holdMs !== null ? `Long-pressed (${Math.round(holdMs)} ms)` : tapCount > 1 ? `Tapped (${tapCount}x)` : "Tapped"} ${describeElement(match.element)}.`,
        `daex ios-sim tap-element ${describeQuery(args.query)}${holdMs !== null ? ` --hold-ms ${Math.round(holdMs)}` : tapCount > 1 ? ` --count ${tapCount}` : ""}`,
        snapshot.deviceUdid,
      );
      return {
        ok: flipped?.ok ?? true,
        action: "tap",
        match,
        matchCount: match.matchCount,
        message: [
          flipped?.note,
          match.note,
          choice,
          ...scrollNotes(scrolledSteps > 0, clear.scrolled),
          keyboardOpen ? "The keyboard was open, so the app may have used this tap to close it. Check the screen." : null,
        ].filter(Boolean).join(" ") || null,
        waitedMs: null,
        effect,
      };
    },

    async fillElement(args: IosSimulatorFillElementArgs): Promise<IosSimulatorElementActionResult> {
      const initial = await findMatchClearingKeyboard(args, {
        tap: false,
        skipDismiss: args.focusFirst === false,
        dismissNonInput: false,
      });
      const { keyboard } = initial;
      if (!initial.match) {
        return { ok: false, action: "fill", match: null, matchCount: 0, message: initial.reason, waitedMs: null, effect: unsentEffect({ keyboard, scrolled: false }) };
      }
      const refused = inferredRefusal(initial.match, "fill", keyboard);
      if (refused) return refused;
      const positioned = await ensureElementInViewport(args, {
        match: initial.match,
        choice: initial.choice,
        snapshot: initial.snapshot,
      }, { fieldValue: true });
      if (!positioned.ok) {
        return {
          ok: false,
          action: "fill",
          match: positioned.match,
          matchCount: positioned.match?.matchCount ?? 0,
          message: positioned.message,
          waitedMs: null,
          effect: unsentEffect({ keyboard, scrolled: positioned.scrolledSteps > 0 }),
        };
      }
      let { match, choice, snapshot } = positioned;
      let uncovered = false;
      if (args.focusFirst !== false) {
        const point = elementTapPoint(match.element);
        if (!point) {
          return {
            ok: false,
            action: "fill",
            match,
            matchCount: match.matchCount,
            message: `${describeElement(match.element)} has no usable frame to focus.`,
            waitedMs: null,
            effect: unsentEffect({ keyboard, scrolled: positioned.scrolledSteps > 0 }),
          };
        }
        // A covered field never takes the focus, and the text would go to the
        // field that had it before.
        const clear = await clearOfCover(args, { verb: "fill", aim: elementTapPoint }, { ...positioned, point });
        if (!clear.ok) {
          return {
            ok: false,
            action: "fill",
            match: clear.match,
            matchCount: clear.match?.matchCount ?? 0,
            message: clear.message,
            waitedMs: null,
            effect: unsentEffect({ keyboard, scrolled: clear.scrolled || positioned.scrolledSteps > 0 }),
          };
        }
        ({ match, choice, snapshot, scrolled: uncovered } = clear);
        await deps.tap({ deviceUdid: args.deviceUdid ?? null, x: clear.point.x, y: clear.point.y, noRecord: args.noRecord });
        await pause(FILL_FOCUS_SETTLE_MS);
      }
      const placeholderValue = typeof match.element.metadata?.AXPlaceholderValue === "string"
        ? match.element.metadata.AXPlaceholderValue
        : "";
      const existingValue = typeof match.element.value === "string" ? match.element.value : "";
      const shouldClear = Boolean(
        !isSecureField(match.element)
        && args.text.length > 0
        && existingValue.length > 0
        && existingValue !== placeholderValue,
      );
      await deps.typeText({
        deviceUdid: args.deviceUdid ?? null,
        text: args.text,
        noRecord: args.noRecord,
        secure: isSecureField(match.element),
        ...(shouldClear ? { clear: true } : {}),
      });
      const check = await checkTyped(match.element, args.text, snapshot.deviceUdid);
      recordAction(
        `Typed into ${describeElement(match.element)} (${check.typed}).`,
        `daex ios-sim fill-element ${describeQuery(args.query)}`,
        snapshot.deviceUdid,
      );
      return {
        ok: check.typed !== "not-seen",
        action: "fill",
        match,
        matchCount: match.matchCount,
        message: [
          check.typed === "not-seen" ? `The text was not seen in the field after typing. ${check.detail}` : null,
          match.note,
          choice,
          ...scrollNotes(positioned.scrolledSteps > 0, uncovered),
        ].filter(Boolean).join(" ") || null,
        waitedMs: null,
        effect: APPLE_ACTION_EFFECT,
        typed: check.typed,
        typedDetail: check.detail,
      };
    },

    async scrollToElement(args: IosSimulatorScrollToElementArgs): Promise<IosSimulatorElementActionResult> {
      const direction = args.direction ?? "down";
      const rawSteps = args.maxSteps ?? MAX_AUTO_SCROLL_STEPS;
      const maxSteps = Math.max(1, Math.min(MAX_EXPLICIT_SCROLL_STEPS, Math.round(Number(rawSteps) || MAX_AUTO_SCROLL_STEPS)));
      const initial = await findMatch(args, { labelPrefix: true });
      if (initial.match) {
        const positioned = await ensureElementInViewport(args, {
          match: initial.match,
          choice: initial.choice,
          snapshot: initial.snapshot,
        }, { maxSteps });
        if (!positioned.ok) {
          return {
            ok: false,
            action: "scroll",
            match: positioned.match,
            matchCount: positioned.match?.matchCount ?? 0,
            message: positioned.message,
            waitedMs: null,
            effect: APPLE_ACTION_EFFECT,
          };
        }
        recordAction(
          `Scrolled to ${describeElement(positioned.match.element)} (${positioned.scrolledSteps} scroll(s)).`,
          `daex apple scroll-to ${describeQuery(args.query)}`,
          positioned.snapshot.deviceUdid,
        );
        return {
          ok: true,
          action: "scroll",
          match: positioned.match,
          matchCount: positioned.match.matchCount,
          message: [positioned.match.note, positioned.choice].filter(Boolean).join(" ") || null,
          waitedMs: null,
          effect: APPLE_ACTION_EFFECT,
        };
      }
      if (!deps.scroll) {
        return {
          ok: false,
          action: "scroll",
          match: null,
          matchCount: 0,
          message: initial.reason ?? `No element matches ${describeQuery(args.query)} and scrolling is unavailable.`,
          waitedMs: null,
          effect: NOTHING_SENT_EFFECT,
        };
      }
      let lastSnapshot = initial.snapshot;
      let lastReason = initial.reason;
      for (let step = 1; step <= maxSteps; step += 1) {
        const scale = lastSnapshot.screen.scale > 0 ? lastSnapshot.screen.scale : 1;
        const axisPoints = direction === "left" || direction === "right"
          ? (lastSnapshot.screen.width || 390)
          : (lastSnapshot.screen.height || 844);
        await deps.scroll({
          deviceUdid: lastSnapshot.deviceUdid,
          direction,
          amount: Math.round(axisPoints * 0.6 * scale),
          noRecord: args.noRecord,
        });
        await pause(AUTO_SCROLL_SETTLE_MS);
        const found = await findMatch(args, { labelPrefix: true });
        lastSnapshot = found.snapshot;
        lastReason = found.reason;
        if (found.match) {
          const remaining = maxSteps - step;
          if (isElementInViewport(found.match.element, found.snapshot.screen) || remaining <= 0) {
            const inView = isElementInViewport(found.match.element, found.snapshot.screen);
            return {
              ok: inView,
              action: "scroll",
              match: found.match,
              matchCount: found.match.matchCount,
              message: inView
                ? ([found.match.note, found.choice].filter(Boolean).join(" ") || null)
                : `${describeElement(found.match.element)} remained outside the viewport after ${maxSteps} scroll(s).`,
              waitedMs: null,
              effect: APPLE_ACTION_EFFECT,
            };
          }
          const positioned = await ensureElementInViewport(args, {
            match: found.match,
            choice: found.choice,
            snapshot: found.snapshot,
          }, { maxSteps: remaining });
          return {
            ok: positioned.ok,
            action: "scroll",
            match: positioned.match,
            matchCount: positioned.match?.matchCount ?? 0,
            message: positioned.ok
              ? ([positioned.match.note, positioned.choice].filter(Boolean).join(" ") || null)
              : positioned.message,
            waitedMs: null,
            effect: APPLE_ACTION_EFFECT,
          };
        }
      }
      return {
        ok: false,
        action: "scroll",
        match: null,
        matchCount: 0,
        message: lastReason ?? `${describeQuery(args.query)} was not found after ${maxSteps} scroll(s) (${direction}).`,
        waitedMs: null,
        effect: APPLE_ACTION_EFFECT,
      };
    },

    /**
     * Polls until the element appears or disappears.
     *
     * Every poll is a fresh snapshot, which is the point: an agent that sleeps a
     * fixed number of milliseconds is asserting a timing it cannot know.
     */
    async waitForElement(args: IosSimulatorWaitForElementArgs): Promise<IosSimulatorElementActionResult> {
      const wantGone = args.state === "gone";
      const timeoutMs = Math.min(
        MAX_WAIT_TIMEOUT_MS,
        Math.max(0, Math.round(Number(args.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS))),
      );
      const startedAtMs = now().getTime();
      let lastReason: string | null = null;
      let sawIncomplete = false;
      for (;;) {
        const { match, reason, snapshot } = await findMatch(args);
        lastReason = reason;
        const hasLiveTreeProvider = snapshot.providers.some((p) => p.source !== "screenshot" && p.available);
        const isTruncated = snapshot.truncated === true || snapshot.providers.some((p) => p.truncated === true);
        // A truncated or failed accessibility read means "unknown", never "absent" (e2e #3334).
        const incompleteRead = isTruncated || (!hasLiveTreeProvider && snapshot.elements.length === 0);
        const satisfied = wantGone ? (!match && !incompleteRead) : Boolean(match);
        if (wantGone && !match && incompleteRead) sawIncomplete = true;
        const waitedMs = now().getTime() - startedAtMs;
        if (satisfied) {
          return {
            ok: true,
            action: "wait",
            match: wantGone ? null : match,
            matchCount: match?.matchCount ?? 0,
            message: wantGone ? null : match?.note ?? null,
            waitedMs,
            effect: READ_ONLY_EFFECT,
          };
        }
        if (waitedMs >= timeoutMs) {
          return {
            ok: false,
            action: "wait",
            match: wantGone ? match : null,
            matchCount: match?.matchCount ?? 0,
            message: wantGone
              ? sawIncomplete && !match
                ? `${describeQuery(args.query)} absence could not be verified after ${timeoutMs}ms because accessibility reads were truncated or unavailable.`
                : `${describeQuery(args.query)} is still on screen after ${timeoutMs}ms.`
              : lastReason ?? `${describeQuery(args.query)} did not appear within ${timeoutMs}ms.`,
            waitedMs,
            effect: READ_ONLY_EFFECT,
          };
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, WAIT_POLL_INTERVAL_MS);
          timer.unref?.();
        });
      }
    },

    async assertVisible(args: IosSimulatorAssertVisibleArgs): Promise<IosSimulatorElementActionResult> {
      const { match, reason } = await findMatch(args);
      return {
        ok: Boolean(match),
        action: "assert",
        match,
        matchCount: match?.matchCount ?? 0,
        message: match ? match.note ?? null : reason,
        waitedMs: null,
        effect: READ_ONLY_EFFECT,
      };
    },

    /* ----------------------------------------------------------------- *
     * Proof
     * ----------------------------------------------------------------- */

    /**
     * Writes a screenshot plus everything a reviewer needs to believe it.
     *
     * A bare PNG does not say which machine, which simulator, which build root,
     * or what the agent had just done. Those are the first four questions a
     * reviewer asks, so the bundle answers them next to the image.
     */
    async captureProofBundle(args: IosSimulatorProofBundleArgs = {}): Promise<IosSimulatorProofBundle> {
      const buildRoot = await deps.resolveBuildRoot({
        projectRoot: args.projectRoot ?? null,
        laneId: args.laneId ?? null,
      });
      const stamp = nowIso().replace(/[:.]/g, "-");
      const requested = args.outDir?.trim();
      const dir = requested
        ? path.resolve(buildRoot, requested)
        : path.join(resolveLaneAdeDir(path.resolve(buildRoot)), "proof", `ios-sim-${stamp}`);
      // `outDir` reaches here from an agent's tool call and from `daex ios-sim
      // proof-bundle --out`, exactly as `screenshot --out` does, so it gets the
      // same containment rule: an absolute path or a `../..` tail would
      // otherwise let a capture write anywhere the ADE process can. Containment
      // is checked after resolution so both spellings fail the same way.
      // Two checks, because the lexical one cannot see a symlink: a link inside
      // the build root resolves outside it and the write lands wherever the
      // link points. `resolvePathWithinRoot` resolves both sides against the
      // real filesystem, which also keeps a lane worktree reached through a
      // symlink working — the normal case on macOS, where `/tmp` is a link.
      if (!isPathInside(dir, buildRoot)) {
        throw new Error(`${IOS_SIMULATOR_OUT_PATH_OUTSIDE_ROOT_CODE}: ${dir} is outside the build root ${buildRoot}.`);
      }
      // Only when the root is on disk. `resolvePathWithinRoot` reads the real
      // filesystem, and a root that does not exist cannot hold a symlink to
      // escape through — so refusing there would reject a caller for the
      // shape of its own build root rather than for where it writes.
      if (await fs.promises.stat(buildRoot).then(() => true).catch(() => false)) {
        try {
          resolvePathWithinRoot(buildRoot, dir, { allowMissing: true });
        } catch (error) {
          // Same rule as `screenshot --out`: only a containment failure is
          // reported as one. A dangling link or a permission error keeps its
          // own message, which is the one the caller can act on.
          if (!isPathEscapeError(error)) throw error;
          throw new Error(`${IOS_SIMULATOR_OUT_PATH_OUTSIDE_ROOT_CODE}: ${dir} is outside the build root ${buildRoot}.`);
        }
      }
      await fileSystem.mkdir(dir);

      const screenshotPath = path.join(dir, "screen.png");
      const shot = await deps.screenshot({
        deviceUdid: args.deviceUdid ?? null,
        projectRoot: args.projectRoot ?? null,
        laneId: args.laneId ?? null,
        outPath: screenshotPath,
      });

      let elementsPath: string | null = null;
      let snapshot: IosScreenSnapshot | null = null;
      if (args.includeElements !== false) {
        snapshot = await deps.getScreenSnapshot({
          deviceUdid: args.deviceUdid ?? null,
          projectRoot: args.projectRoot ?? null,
          laneId: args.laneId ?? null,
        }).catch(() => null);
        if (snapshot) {
          elementsPath = path.join(dir, "elements.json");
          await fileSystem.writeFile(elementsPath, JSON.stringify({
            screen: snapshot.screen,
            providers: snapshot.providers,
            elements: snapshot.elements.map((element) => ({
              ref: buildElementRef(element),
              ...element,
            })),
          }, null, 2));
        }
      }

      const limit = Math.max(0, Math.min(1000, Math.round(Number(args.logRowLimit ?? PROOF_LOG_ROW_DEFAULT))));
      let logPath: string | null = null;
      // The log follows one device, and a proof can name another. Rows from a
      // device the screenshot did not come from are not evidence for it, so a
      // mismatch drops the file and says so in the metadata rather than
      // pairing one device's screen with another's log. A log that follows no
      // device holds only ADE's own action rows, which belong to the proof
      // whichever device it captured.
      const logDeviceUdid = eventLog.activeDeviceUdid();
      const logFromAnotherDevice = logDeviceUdid !== null && logDeviceUdid !== shot.deviceUdid;
      if (limit > 0 && !logFromAnotherDevice) {
        // The drawer is the reader that shows the gap, so a proof capture takes
        // the rows without consuming the counter on its way past.
        const logRows = eventLog.snapshotRows(limit, shot.deviceUdid);
        if (logRows.length) {
          logPath = path.join(dir, "log.json");
          await fileSystem.writeFile(logPath, JSON.stringify(logRows, null, 2));
        }
      }

      const metadataPath = path.join(dir, "metadata.json");
      await fileSystem.writeFile(metadataPath, JSON.stringify({
        capturedAt: shot.capturedAt,
        caption: args.caption ?? null,
        deviceUdid: shot.deviceUdid,
        deviceName: deviceSession?.deviceName ?? null,
        logDeviceUdid,
        logOmittedReason: limit > 0 && logFromAnotherDevice
          ? `The event log follows ${logDeviceUdid}, not the device this proof captured.`
          : null,
        deviceSession,
        buildRoot,
        laneId: args.laneId ?? null,
        screen: snapshot?.screen ?? null,
        platform: process.platform,
        hostname: os.hostname(),
      }, null, 2));

      recordAction("Captured a proof bundle.", `daex ios-sim proof-bundle --out ${dir}`);
      return {
        dir,
        screenshotPath: shot.filePath,
        metadataPath,
        elementsPath,
        logPath,
        caption: args.caption ?? null,
        capturedAt: shot.capturedAt,
        // Carried so the service can file `screen.png` as the drawer row
        // without taking a second screenshot to learn the device and size.
        deviceUdid: shot.deviceUdid,
        width: shot.width,
        height: shot.height,
      };
    },

    dispose(): void {
      eventLog.dispose();
      deviceSession = null;
      lastLocationByDevice.clear();
      statusBarOverridden.clear();
    },
  };
}

export type IosDeviceHub = ReturnType<typeof createIosDeviceHub>;
