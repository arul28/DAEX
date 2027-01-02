import {
  APPLE_BUTTON_UNSUPPORTED_CODE,
  APPLE_DEVICE_ALREADY_RECORDING_CODE,
  APPLE_DEVICE_OFF_CODE,
  APPLE_DEVICE_ATTACHED_NOT_DELETABLE_CODE,
  APPLE_DEVICE_EXISTS_CODE,
  APPLE_HELPER_UNAVAILABLE_CODE,
  APPLE_NO_INSTALLED_SIMULATORS_CODE,
  APPLE_RUNTIME_NOT_INSTALLED_CODE,
  APPLE_TEST_RUN_BUSY_CODE,
  APPLE_RECORDING_PINNED_CODE,
  APPLE_ROTATE_NOT_ADOPTED_CODE,
  APPLE_ROTATE_SEND_FAILED_CODE,
  APPLE_ROTATE_UNMEASURABLE_CODE,
  APPLE_STREAM_NOT_RUNNING_CODE,
  IOS_SIMULATOR_LANE_NOT_RESOLVED_CODE,
  IOS_SIMULATOR_LAUNCH_IN_PROGRESS_CODE,
  IOS_SIMULATOR_NO_BUILDABLE_TARGET_CODE,
  IOS_SIMULATOR_OUT_PATH_OUTSIDE_ROOT_CODE,
  IOS_SIMULATOR_OWNED_BY_OTHER_SESSION_CODE,
  IOS_SIMULATOR_TARGET_ROOT_MISMATCH_CODE,
} from "../../../shared/types/iosSimulator";
import { BRAND } from "../../../shared/brand";
import { PRODUCT_NAME_PATTERN } from "../../../shared/brandNames";
import { parseCodedErrorMessage, withoutRefusalCode } from "../../../shared/codedError";

/**
 * Every helper, `simctl`, registry and IPC failure the Apple pane can meet,
 * mapped to one plain sentence.
 *
 * The rule (§6): the sentence is at most twelve words and never the wire
 * text; the wire text — including Electron's `Error invoking remote method
 * '…': Error:` wrapper — survives only in `detail`, behind the strip's
 * `Details` disclosure. `action` names the one button that would help.
 * `String(error)` never reaches JSX from anywhere in the pane.
 */

export type AppleErrorAction = "start" | "reconnect" | "reinstall" | "wake" | "connect_github" | "add_card" | "see_plans";

export type AppleErrorDescription = {
  sentence: string;
  detail: string;
  action?: AppleErrorAction;
  secondaryAction?: AppleErrorAction;
  wakeRefused?: boolean;
  /** Calm non-error notice (e.g. a sleeping cloud computer): render without red error chrome or Report. */
  notice?: boolean;
  /** Account-level refusal code, when parsed from the error or IPC message. */
  code?: string;
};

export const APPLE_GENERIC_ERROR_SENTENCE = "Something went wrong with the simulator.";

/** The pane gave up waiting on a start (see `useAppleDeviceStartTracker`). */
export const APPLE_START_GIVE_UP_CODE = "APPLE_START_GIVE_UP";

/** Electron prefixes a rejected `ipcRenderer.invoke` with the channel. */
const IPC_PREFIX = /^Error invoking remote method '[^']*':\s*(?:[A-Za-z]*Error:\s*)?/;

function rawMessage(error: unknown): string {
  if (error == null) return "";
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  return String(error);
}

function codeOf(error: unknown): string {
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return "";
}

/** The raw message with Electron's IPC wrapper removed. */
export function stripIpcPrefix(message: string): string {
  return message.replace(IPC_PREFIX, "").trim();
}

type Rule = {
  test: (haystack: string) => boolean;
  sentence: string;
  action?: AppleErrorAction;
  notice?: boolean;
};

const includes = (needle: string) => (haystack: string) => haystack.includes(needle);
const matches = (pattern: RegExp) => (haystack: string) => pattern.test(haystack);

/**
 * First match wins, so the specific rules sit above the broad ones: a helper
 * "Device not booted" answer must not read as the helper being missing.
 */
const RULES: readonly Rule[] = [
  // A sleeping cloud computer or remote connect backoff is a calm state, not a red simulator error.
  {
    test: matches(/the computer is asleep/i),
    sentence: "This lane's computer is asleep.",
    action: "wake",
    notice: true,
  },
  {
    test: matches(/REMOTE_CONNECT_BACKOFF|service connection failed recently/i),
    sentence: "Waiting to reconnect to this computer.",
    action: "reconnect",
    notice: true,
  },
  {
    // The browser's own wording for a fetch that never got an HTTP answer:
    // connection refused, a CORS preflight the helper did not answer, or a
    // helper that exited. All of them mean the video did not connect.
    test: (h) => /failed to fetch|networkerror when attempting to fetch|load failed|ERR_CONNECTION_REFUSED|ECONNREFUSED/i.test(h),
    sentence: "Could not connect to the video stream.",
    action: "reconnect",
  },
  // The account's cloud iPhone is taken by another run. Say so in words a
  // person can act on, never the `devices use ios@<Mac>` command it came with.
  {
    test: matches(/\bcloud iPhone\b[^.]*(?:is already running|is in use|already in use|is busy)/i),
    sentence: "Another cloud iPhone is in use. Try again in a few minutes, or use your Mac.",
    notice: true,
  },
  // The preload refuses a change while the project tab is switching, because
  // the project it was meant for is ambiguous. Nothing is wrong with the device.
  { test: matches(/Project is switching/i), sentence: `${BRAND.NAME} was switching projects. Try again.` },
  // A viewer asked to watch a device that is off. Watching never boots it.
  { test: includes(APPLE_DEVICE_OFF_CODE), sentence: "The device is off.", action: "start" },
  // The device is off (helper `DeviceSession` refusal, or `simctl` on a shut-down device).
  { test: matches(/Device not booted|current state: Shutdown|is not booted|Unable to boot device/i), sentence: "The device is off.", action: "start" },
  // The helper.
  { test: includes(APPLE_HELPER_UNAVAILABLE_CODE), sentence: `${BRAND.NAME}'s simulator helper is missing from this install.`, action: "reinstall" },
  { test: matches(/simulator helper binary is missing|simulator helper (client )?has been disposed|simulator helper exited/i), sentence: `${BRAND.NAME}'s simulator helper is missing from this install.`, action: "reinstall" },
  { test: matches(/simulator helper is not running yet/i), sentence: "The simulator helper is still starting.", action: "reconnect" },
  { test: matches(/simulator helper did not answer/i), sentence: "The simulator helper stopped answering.", action: "reconnect" },
  // A dev/local build that cannot boot the brain.
  { test: matches(new RegExp(`cannot start the ${PRODUCT_NAME_PATTERN} brain directly`)), sentence: `Install ${BRAND.NAME} into Applications, then relaunch.`, action: "reinstall" },
  // The stream. Each failure says why the video stopped. The relay sends
  // "no stream address" under APPLE_STREAM_NOT_RUNNING too, so that text is
  // read before the bare code, which is this window's decoder giving up
  // (`streamGoneCode` in `h264StreamPlayer.ts`).
  { test: matches(/reported no stream address|live view returned no address/i), sentence: "The simulator gave no video address.", action: "reconnect" },
  { test: matches(/not-capturing/i), sentence: "The simulator's screen capture is not running.", action: "reconnect" },
  { test: includes(APPLE_STREAM_NOT_RUNNING_CODE), sentence: "The video could not be decoded.", action: "reconnect" },
  // Helper `code`s that are never a user action.
  { test: includes(APPLE_BUTTON_UNSUPPORTED_CODE), sentence: "This device has no such button." },
  { test: matches(/unsupported-button/i), sentence: "This device has no such button." },
  { test: matches(/unknown-device|No simulator with UDID|Simulator device .* is not available|Device \S+ not found/i), sentence: "That simulator is no longer installed." },
  { test: matches(/which is no longer available/i), sentence: "That simulator is no longer installed." },
  { test: matches(/No framebuffer display descriptor|Failed to get device IO|No IO client|Failed to get IO ports|registerScreenCallbacks/i), sentence: "The simulator screen could not be read.", action: "reconnect" },
  { test: matches(/screenshot-failed|screenshot could not be written|screenshot path could not be opened|captured frame could not be decoded/i), sentence: "The screenshot could not be saved." },
  { test: includes(APPLE_DEVICE_ALREADY_RECORDING_CODE), sentence: "Another lane is recording this device." },
  { test: matches(/already-recording/i), sentence: "A recording is already running." },
  { test: matches(/not-recording/i), sentence: "No recording is running." },
  { test: matches(/record-no-frames/i), sentence: "The recording captured no frames." },
  { test: matches(/record-write-failed/i), sentence: "The recording could not be written." },
  { test: includes(APPLE_RECORDING_PINNED_CODE), sentence: "Pinned recordings cannot be deleted." },
  /*
   * Rotation, which is refused far more often than it fails. iOS takes the
   * device orientation and then the foreground app decides: the Home Screen
   * and Settings are portrait-only on an iPhone, and no iPhone supports
   * portrait upside down. The service's own `detail` says all of that; the
   * strip gets the twelve-word version and keeps the rest behind `Details`.
   */
  { test: includes(APPLE_ROTATE_NOT_ADOPTED_CODE), sentence: "The app on screen does not support that orientation." },
  { test: includes(APPLE_ROTATE_SEND_FAILED_CODE), sentence: "The rotation never reached the device." },
  { test: includes(APPLE_ROTATE_UNMEASURABLE_CODE), sentence: "The rotation could not be confirmed." },
  // The per-lane device registry.
  { test: includes(APPLE_NO_INSTALLED_SIMULATORS_CODE), sentence: "No iOS simulators are installed." },
  { test: includes(APPLE_DEVICE_EXISTS_CODE), sentence: "This lane already has a device." },
  { test: includes(APPLE_DEVICE_ATTACHED_NOT_DELETABLE_CODE), sentence: `${BRAND.NAME} only detaches a simulator it did not create.` },
  { test: matches(/No installed simulator matches/i), sentence: "That simulator is not installed." },
  { test: matches(/Apple devices belong to a lane|laneId is required|no Apple device yet/i), sentence: "Open the Apple tab from a lane first." },
  { test: includes(APPLE_START_GIVE_UP_CODE), sentence: "The simulator is taking too long to start.", action: "start" },
  { test: matches(/did not become ready within|CoreSimulator may be stuck/i), sentence: "The simulator is taking too long to start.", action: "start" },
  { test: matches(/simctl create did not report a udid/i), sentence: "The simulator could not be created." },
  { test: includes(APPLE_RUNTIME_NOT_INSTALLED_CODE), sentence: "That iOS version or model is not installed." },
  { test: includes(APPLE_TEST_RUN_BUSY_CODE), sentence: "Another test run is in progress." },
  // Launch and ownership.
  { test: includes(IOS_SIMULATOR_OWNED_BY_OTHER_SESSION_CODE), sentence: "Another chat is driving this device." },
  { test: includes(IOS_SIMULATOR_LAUNCH_IN_PROGRESS_CODE), sentence: "A launch is already in progress." },
  { test: includes(IOS_SIMULATOR_NO_BUILDABLE_TARGET_CODE), sentence: "No iOS app to build was found." },
  { test: includes(IOS_SIMULATOR_TARGET_ROOT_MISMATCH_CODE), sentence: "That app belongs to another checkout." },
  { test: includes(IOS_SIMULATOR_LANE_NOT_RESOLVED_CODE), sentence: "This lane's worktree could not be found." },
  { test: includes(IOS_SIMULATOR_OUT_PATH_OUTSIDE_ROOT_CODE), sentence: "That path is outside the project." },
  { test: matches(/launch was superseded|service has been disposed/i), sentence: "The simulator was reset. Try again." },
  // Platform.
  { test: matches(/only available on macOS|only supported on macOS|need a Mac|macOS is required/i), sentence: "Apple simulators need a Mac runtime." },
  { test: matches(new RegExp(`isn't available on the connected ${PRODUCT_NAME_PATTERN} host|not available in this runtime`, "i")), sentence: `This ${BRAND.NAME} host has no Apple device support.` },
  { test: matches(new RegExp(`needs a connection to the ${PRODUCT_NAME_PATTERN} machine|has no usable address`, "i")), sentence: "Not connected to the machine that owns the device.", action: "reconnect" },
  { test: matches(/No available iOS Simulator devices/i), sentence: "No iOS simulators are installed." },
  // Preview Lab.
  { test: matches(/mcpbridge|Xcode MCP/i), sentence: "Xcode's preview bridge is not available." },
  { test: matches(/Choose a #Preview|no nearby #Preview|No #Preview/i), sentence: "No SwiftUI preview was found for this file." },
  { test: matches(/timed out|timeout/i), sentence: "The simulator did not answer in time.", action: "reconnect" },
];

/** True for the service's "this device is off, and watching never boots it". */
export function isAppleDeviceOffError(error: unknown): boolean {
  return `${codeOf(error)} ${rawMessage(error)}`.includes(APPLE_DEVICE_OFF_CODE);
}

export const APPLE_WAKE_REFUSAL_CODE = "APPLE_WAKE_REFUSAL" as const;

/** Structured wake refusal whose server sentence should render verbatim in the status strip. */
export function makeAppleWakeRefusalError(message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = APPLE_WAKE_REFUSAL_CODE;
  return err;
}

const CLOUD_VERIFICATION_CODES = new Set(["github_required", "free_github_hold", "free_plan_refused", "unverified_ip_rate_limited", "account_blocked", "rate_limited"]);

/**
 * One sentence for the strip, the raw text for `Details`, and the button that
 * would help. Never throws and never returns an empty sentence.
 */
export function describeAppleError(error: unknown): AppleErrorDescription {
  const detail = rawMessage(error);
  const strippedRaw = stripIpcPrefix(detail);
  const detailsCode = / Details: \{"code":"([\w.-]+)"\}$/.exec(strippedRaw)?.[1] ?? "";
  const stripped = strippedRaw.replace(/ Details: \{"code":"[\w.-]+"\}$/, "").trim();
  const parsed = parseCodedErrorMessage(stripped);
  const parsedRefusalCode = parsed.code && CLOUD_VERIFICATION_CODES.has(parsed.code) ? parsed.code : "";
  const code = codeOf(error) || detailsCode || parsedRefusalCode || "";
  const message = withoutRefusalCode(stripped);
  if (code === APPLE_WAKE_REFUSAL_CODE) {
    return { sentence: message || "Couldn’t wake the computer just now.", detail, notice: true, action: "wake", wakeRefused: true };
  }
  if (CLOUD_VERIFICATION_CODES.has(code)) {
    const action: AppleErrorAction | undefined =
      code === "github_required" || code === "unverified_ip_rate_limited" || code === "free_github_hold"
        ? "connect_github"
        : code === "free_plan_refused"
          ? "see_plans"
          : undefined;
    const secondaryAction: AppleErrorAction | undefined =
      code === "github_required" || code === "free_github_hold"
        ? "add_card"
        : undefined;
    return {
      sentence: message || "Connect a GitHub account (at least 30 days old) or add a card in Settings to continue.",
      detail,
      notice: true,
      code,
      ...(action ? { action } : {}),
      ...(secondaryAction ? { secondaryAction } : {}),
    };
  }
  const haystack = `${code} ${message}`;
  for (const rule of RULES) {
    if (rule.test(haystack)) {
      return {
        sentence: rule.sentence,
        detail,
        ...(rule.action ? { action: rule.action } : {}),
        ...(rule.notice ? { notice: true } : {}),
      };
    }
  }
  return { sentence: APPLE_GENERIC_ERROR_SENTENCE, detail };
}
