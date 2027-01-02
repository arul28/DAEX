import { crashExit, reportChildExit } from "../../sentry/childExit";
import { notCheckedEffect } from "../../../shared/agentObservation";
import { findRemoteWorkCopyForLane, isRemoteWorkLaneId, onRemoteWorkCopyReleased, registerRemoteWorkDeviceCheck } from "../remoteWork/remoteWorkCopyService";
import { parseForeignCallerSessionId } from "../../../shared/runtimeClientNames";
import { externalChatContext } from "../chat/externalChats";
import { markFeatureFound } from "../onboarding/featureFound";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { execFile as execFileCallback, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";
import type {
  AppleDevicePosture,
  AppleRuntimeDeleteArgs,
  AppleDeviceAnalyticsOutcome,
  AppleRuntimeInstallArgs,
  AppleRuntimePruneArgs,
  XcodeDerivedDataArgs,
  XcodeDerivedDataDeleteArgs,
  AppleDeviceAttachArgs,
  AppleDeviceStartArgs,
  AppleDeviceStartDeviceAction,
  AppleDeviceStartResult,
  AppleDeviceStatePhase,
  AppleDeviceStopArgs,
  AppleDeviceStopResult,
  AppleDeviceCleanupArgs,
  AppleDeviceCleanupResult,
  AppleDeviceCreateArgs,
  AppleDeviceListArgs,
  AppleRunTestsArgs,
  AppleLocalReleaseArgs,
  AppleLocalReleaseResult,
  AppleExpoPreviewArgs,
  AppleExpoPreviewStopArgs,
  AppleInstallAppArgs,
  AppleExpoPreviewStatusArgs,
  AppleExpoSendToPhoneArgs,
  AppleExpoSendToPhoneResult,
  AppleExpoPreviewServer,
  AppleExpoSkillsArgs,
  AppleScaffoldStarterArgs,
  AppleInstallAppResult,
  AppleWindowLayoutArgs,
  AppleWindowLayoutResult,
  AppleDeviceListResult,
  AppleDeviceOrientation,
  AppleDevicePose,
  AppleFrameArgs,
  AppleFrameResult,
  AppleSettleArgs,
  AppleSettleResult,
  AppleWatchFrameArgs,
  AppleWatchFrameResult,
  AppleHardwareButtonName,
  ApplePressButtonArgs,
  ApplePressButtonResult,
  AppleRotateArgs,
  AppleRotateFrame,
  AppleRotateResult,
  AppleScrollArgs,
  AppleScrollDirection,
  AppleScrollResult,
  AppleHelperToolInfo,
  AppleInstalledSimulator,
  AppleLaneDevice,
  AppleRecordDeleteArgs,
  AppleRecordListArgs,
  AppleRecordStartArgs,
  AppleRecordStopArgs,
  IosElementContextItem,
  IosInspectableElement,
  IosInspectableFrame,
  IosInspectableScreen,
  IosInspectorSnapshot,
  IosScreenElement,
  IosScreenSnapshot,
  IosScreenSnapshotArgs,
  IosSimulatorClaimArgs,
  IosSimulatorEnsurePreviewWorkspaceArgs,
  IosSimulatorEnsurePreviewWorkspaceResult,
  IosSimulatorOpenPreviewWorkspaceArgs,
  IosSimulatorListPreviewsArgs,
  IosSimulatorPreviewCapability,
  IosSimulatorPreviewMatch,
  IosSimulatorPreviewTarget,
  IosSimulatorPreviewWindow,
  IosSimulatorRenderCurrentPreviewArgs,
  IosSimulatorRenderCurrentPreviewResult,
  IosSimulatorRenderPreviewArgs,
  IosSimulatorRenderPreviewResult,
  IosSimulatorDrawerMode,
  IosSimulatorEventPayload,
  IosSimulatorDragArgs,
  IosSimulatorTouchArgs,
  IosSimulatorInspectPointArgs,
  IosSimulatorInspectResult,
  IosSimulatorLaunchProgress,
  IosSimulatorLaunchStepId,
  IosSimulatorLaunchStepStatus,
  IosSimulatorPoint,
  IosSimulatorCapabilities,
  IosSimulatorDevice,
  IosSimulatorLaunchArgs,
  IosSimulatorLaunchResult,
  IosSimulatorLaunchTarget,
  IosSimulatorListLaunchTargetsArgs,
  IosSimulatorShutdownArgs,
  IosSimulatorShutdownResult,
  IosSimulatorStreamBackend,
  IosSimulatorStartStreamArgs,
  IosSimulatorStreamStatus,
  IosSimulatorToolStatus,
  IosSimulatorScreenshot,
  IosSimulatorScreenshotArgs,
  IosSimulatorSelectResult,
  IosSimulatorSession,
  IosSimulatorAppLifecycleArgs,
  IosSimulatorRelaunchArgs,
  IosSimulatorForegroundApp,
  IosSimulatorAssertVisibleArgs,
  IosSimulatorCloseDeviceArgs,
  IosSimulatorDeviceArgs,
  IosSimulatorEventLogArgs,
  IosSimulatorFillElementArgs,
  IosSimulatorFindElementArgs,
  IosSimulatorOpenDeviceArgs,
  IosSimulatorOpenUrlArgs,
  IosSimulatorProofBundleArgs,
  IosSimulatorPushArgs,
  IosSimulatorSetAccessibilityArgs,
  IosSimulatorSetAppearanceArgs,
  IosSimulatorSetContentSizeArgs,
  IosSimulatorSetLocationArgs,
  IosSimulatorSetPermissionArgs,
  IosSimulatorStartEventLogArgs,
  IosSimulatorStopEventLogArgs,
  IosSimulatorStatus,
  IosSimulatorStatusArgs,
  IosSimulatorStatusRecording,
  IosSimulatorStatusStream,
  IosSimulatorStatusBarArgs,
  IosSimulatorTapElementArgs,
  IosSimulatorUninstallAppArgs,
  IosSimulatorWaitForElementArgs,
} from "../../../shared/types";
import {
  APPLE_AGENT_ACTIONS,
  APPLE_BUTTON_UNSUPPORTED_CODE,
  APPLE_DEVICE_IS_EXTRA_CODE,
  APPLE_DEVICE_NOT_LANE_OWNED_CODE,
  APPLE_DEVICE_OFF_CODE,
  APPLE_DEVICE_ORIENTATIONS,
  APPLE_ROTATE_NOT_ADOPTED_CODE,
  APPLE_ROTATE_SEND_FAILED_CODE,
  APPLE_ROTATE_UNMEASURABLE_CODE,
  APPLE_SCROLL_DIRECTIONS,
  APPLE_HARDWARE_BUTTONS,
  APPLE_TEST_RUN_BUSY_CODE,
  IOS_SIMULATOR_LANE_NOT_RESOLVED_CODE,
  IOS_SIMULATOR_LAUNCH_IN_PROGRESS_CODE,
  IOS_SIMULATOR_NO_BUILDABLE_TARGET_CODE,
  IOS_SIMULATOR_OUT_PATH_OUTSIDE_ROOT_CODE,
  IOS_SIMULATOR_OWNED_BY_OTHER_SESSION_CODE,
  IOS_SIMULATOR_TARGET_ROOT_MISMATCH_CODE,
  APPLE_KEY_MODIFIER_USAGES,
  APPLE_NAMED_KEY_USAGES,
  appleKeyUsage,
  isAdeOwnedLaneDevice,
  expoPreviewId,
  newestExpoServer,
  APPLE_LONG_PRESS_DEFAULT_MS,
  APPLE_LONG_PRESS_MAX_MS,
  APPLE_LONG_PRESS_MIN_MS,
  type IosSimulatorLongPressArgs,
  type IosSimulatorPressKeyArgs,
  type IosSimulatorScrollToElementArgs,
  type IosSimulatorTouchPathArgs,
  type IosSimulatorTouchPathResult,
  type IosWebDiagnostics,
} from "../../../shared/types/iosSimulator";
import { abbreviatePathTail } from "../../../shared/pathDisplay";
import {
  APPLE_AUTO_RECORD_SETTING_KEY,
  clampAppleMaxLongEdge,
  parseApplePreferredCodec,
} from "../../../shared/appleDeviceSettings";
import type { AppleLiveTouchSample } from "./appleStreamLiveInput";
import { createAppleWindowControl } from "./appleWindowControl";
import { commandExistsCached, prewarmCommandExists } from "../ai/utils";
import type { Logger } from "../logging/logger";
import { pngDimensions } from "../shared/imageDimensions";
import { isPathInside } from "../shared/pathCompare";
import { getErrorMessage, isPathEscapeError, isRecord, resolvePathWithinRoot, signalChildProcessTree } from "../shared/utils";
import { createIosDeviceHub, isSecureField, type IosDeviceHub } from "./iosDeviceHub";
import { isLaunchedAppInFront } from "./iosDeviceTools";
import { buildElementRef, describeElement } from "./iosSemanticActions";
import { AppleDeviceExistsError, AppleDeviceNotLaneOwnedError, AppleLaneDeviceReleasedError } from "./appleDeviceErrors";
import { createLaneDeviceRegistry, type AppleLaneDeviceRelease } from "./laneDeviceRegistry";
import {
  appleDeviceDataRoot,
  appleInstalledSimulatorsFrom,
  deviceTypeBundlePath,
  deviceTypeScreenScale,
  parseAppleInstalledRuntimes,
  parseSimctlDevices,
} from "./appleSimulatorCatalog";
import { appleRuntimeScore } from "../../../shared/appleRuntimeVersions";
import { APPLE_RELEASES_FEED_URL, createAppleRuntimeManager, type AppleRuntimeManager } from "./appleRuntimeManager";
import { createXcodeDerivedData, type XcodeDerivedData } from "./xcodeDerivedData";
import { looksLikeAdeDeviceName, readAppleDeviceMarker } from "./appleDeviceMarker";

import { withDeadline } from "../shared/withTimeout";
import { overflowMissingBuildData } from "./buildDataOverflow";
import { appleAppOnDevice, appleLaneBuildDerivedDataPath, appleLaneDerivedDataPath, healMovedDerivedData } from "./laneDeviceRelease";
import {
  CODESIGN_DETRITUS_NEXT_ACTION,
  isCodesignDetritusError,
  runXcodebuildTests,
  stripSimulatorDerivedDataDetritus,
} from "./appleTestRun";
import { createExpoPreviewService, resolveExpoAppDir, type ExpoPreviewService } from "../expo/expoPreviewService";
import { phoneSendReady, phoneSendRefusal, type PhonePreviewFacts } from "../expo/expoPhoneSend";
import { runAppleLocalRelease } from "../apple/appleLocalRelease";
import { lookupAscAppRecord } from "../appStoreConnect/ascAppRecordLookup";
import { ignoreCacheFolder } from "./cacheFolderIgnore";
import type { AppStoreConnectCredentialHere } from "../appStoreConnect/ascProcess";
import { checkExpoGoPhysicalCompatibility } from "../expo/expoGoPhysicalCompat";
import { expoAppDisplayName } from "../expo/expoProjectDetect";
import {
  discoverPhysicalDevices,
  runOnPhysicalDevice as runPhysicalDeviceFastPath,
} from "../apple/applePhysicalDevice";
import { APPLE_GIT_ENV, appleNetworkPathRefusal, appleWorkspacePath, entersDaexData, isNetworkPath, isNotAGitRepository, resolveAppleNamedFolder } from "../apple/appleWorkspace";
import { iphoneApplicationTargets, readXcodeProject } from "../apple/xcodeProjectFile";
import type { CloudUnsignedIpaFn } from "../apple/unsignedIpaBuilder";
import type { AppDropVaultStore } from "../apple/appDropShareProvider";
import { createAppDropShareService } from "../apple/appDropShareService";
import { scaffoldStarterForAgent } from "../projects/templates/scaffoldProjectTemplate";
import { generateXcodeGenProjects, type XcodeGenOptions } from "./xcodeGenProjects";
import type { LaneDeviceStore } from "./laneDeviceRows";
import {
  createLaneDeviceMaintenance,
  describeDevicePowerOff,
  takeLaneMemoryNotices,
  type AppleDevicePowerOffRecord,
  type LaneDeviceMaintenance,
} from "./laneDeviceMaintenance";
import type { SimulatorReclaimFacts, SimulatorReclaimLaneDevice } from "./simulatorMemoryReclaim";
import {
  acquireSharedSimHelperClient,
  createSimHelperClient,
  resolveSimHelperExecutablePath,
  sharedSimHelperPoolKey,
  simHelperProtocolMessage,
  simHelperSearchSummary,
  SIM_HELPER_EXITED_EVENT,
  SimHelperError,
  type SimHelperClient,
  type SimHelperTransport,
} from "./simHelperClient";
import {
  abortErrorFromSignal,
  isAbortError,
  linkAbortSignal,
  makeAbortError,
  raceWithAbort,
  sharedXcodeBuildGate,
  XCODE_TEST_RUN_WAIT_DEFAULT_MS,
  type XcodeBuildGateOwner,
} from "./xcodeBuildGate";
import { runStreamedCommand, StalledCommandError, XCODEBUILD_STALL_MS } from "./xcodebuildProcess";
import { requestSignal } from "../runtime/callerScope";
import {
  appleTypingPace,
  createSimRecordingService,
  readArtifactId,
  type AppleInputSource,
  type SimRecording,
  type SimRecordingService,
  type SimRecordingServiceDeps,
} from "./recording/simRecordingService";
import { createLaneDeviceLifecycle } from "./laneDeviceLifecycle";
import { laneBusyReasons } from "./laneBusyReasons";
import type { AppleLaneBusyReason, AppleShutdownResult, AppleTestRunOutcome } from "../../../shared/types/appleDeviceStatus";
import { createAppleDuoService, parseHelperPosture } from "./appleDuoService";
import { createDeviceLeases } from "../device/deviceLease";
import { normalizeBuildConfiguration, normalizeLaunchArguments } from "./iosLaunchArgs";
import { APPLE_HELPER_ORIENTATION_VALUE, appleDeviceTypeSupportsDuo, appleOrientationFamily, isAppleDeviceOrientation } from "../../../shared/appleOrientation";
import { createSimulatorPower } from "./simulatorPower";
import type { AppleRemoteViewerProbe } from "./appleStreamRelayForService";
import { SIMCTL_MISSING } from "../../../shared/xcodeToolchain";
import { AdeExpectedError, carryExpected, markExpected } from "../../../shared/expectedError";
import { BRAND } from "../../../shared/brand";
import { resolveLaneAdeDir } from "../../../shared/adeDirNames";

const execFile = promisify(execFileCallback);

const ADE_IOS_BUNDLE_ID = "com.ade.ios";
const ADE_IOS_PROJECT = path.join("apps", "ios", "ADE.xcodeproj");
const ADE_IOS_SCHEME = "ADE";
const ADE_IOS_INSPECTOR_SNAPSHOT_PATH = path.join("Documents", "ade-inspector-elements.json");
const XCODE_MCP_DOCS_URL = "https://developer.apple.com/documentation/xcode/giving-external-agents-access-to-xcode";
const TOOL_STATUS_CACHE_MS = 10_000;
const SIMCTL_MISSING_RECHECK_MS = 60_000;
const STATUS_THROTTLE_MS = 500;
const DEVICE_LIST_THROTTLE_MS = 500;
const SIMCTL_BOOTSTATUS_TIMEOUT_MS = 90_000;
/** Cold first boot of a freshly created simulator initializes its data volume and takes longer than warm boots. */
const SIMCTL_FIRST_BOOTSTATUS_TIMEOUT_MS = 180_000;
const SIMCTL_INSTALL_TIMEOUT_MS = 180_000;
/** Bounded best-effort terminate before `simctl install` so a wedged app does not stall install for 180s. */
const SIMCTL_PRE_INSTALL_TERMINATE_TIMEOUT_MS = 10_000;
/** Bounded process-health probe when a screen snapshot returns 0 elements. */
const EMPTY_SNAPSHOT_HEALTH_PROBE_TIMEOUT_MS = 2_000;
// A swipe with no duration reads as a flick and does not scroll or drag.
const DEFAULT_SWIPE_DURATION_MS = 180;
/**
 * How far apart a drag's `move` events are.
 *
 * idb took a duration and did its own stepping; the helper's gesture IS the
 * move events, so the cadence lives here. 16ms is one display frame: coarser
 * reads as a flick to UIKit's velocity tracker, finer just costs round trips.
 */
const DRAG_STEP_MS = 16;
const INSTALL_HINT_XCODE = "Install Xcode from the App Store, then run xcode-select --install.";
const INSTALL_HINT_SIM_HELPER = `Install or update ADE.app on this Mac (or run \`${BRAND.CLI} brain update\`), then restart the ${BRAND.NAME} brain. In a source checkout: run \`npm run build:sim-helper\` in apps/desktop.`;
const INSTALL_HINT_XCODE_CLI = "Run xcode-select --install to install the Xcode command line tools.";
const XCODE_MCP_SESSION_ID = "906026e2-d248-4770-8654-032d0e1fbb54";
const XCODE_MCP_APPROVAL_TIMEOUT_MS = 90_000;
const MACOS_ONLY_MESSAGE = "iOS Simulator control is only available on macOS.";
// Relative to the build root's data folder (`resolveLaneAdeDir`).
const SCREENSHOT_CACHE_SEGMENTS = ["cache", "ios-simulator", "screenshots"] as const;
const SCREENSHOT_KEEP_COUNT = 20;

function isAppleHardwareButtonName(value: string): value is AppleHardwareButtonName {
  return (APPLE_HARDWARE_BUTTONS as readonly string[]).includes(value);
}

function frameAxis(frame: AppleRotateFrame): "portrait" | "landscape" | null {
  if (frame.width <= 0 || frame.height <= 0) return null;
  if (frame.width === frame.height) return null;
  return frame.width > frame.height ? "landscape" : "portrait";
}

/** How long to let iOS finish a rotation before calling it refused. */
const APPLE_ROTATE_SETTLE_TIMEOUT_MS = 3_000;
/** A Duo turn may wait twice (it resends once), so its control slot is longer than the default. */
const APPLE_ROTATE_CONTROL_TIMEOUT_MS = 12_000;
/** The longest drag the helper performs: under the 8 s control slot, which a gesture must not outlive. */
const MAX_SWIPE_DURATION_MS = 5_000;

/**
 * The framebuffer's pixel size, read from the device rather than from ADE.
 *
 * `simctl io screenshot` is the reading, not `simctl io enumerate`: enumerate
 * reports the display's NATIVE surface and does not move with the interface
 * (measured 2026-09-21 on a device sitting in landscape — screenshot said
 * 2622x1206, enumerate still said 1206x2622). The screenshot round-trip costs
 * about 390ms, which is the price of an answer that is true.
 *
 * Returns null when the reading cannot be taken at all, so a caller can say
 * "do not know" instead of guessing.
 */
async function readSimulatorFramebufferGeometry(deviceUdid: string): Promise<AppleRotateFrame | null> {
  const probePath = path.join(
    os.tmpdir(),
    `ade-orientation-probe-${randomUUID().slice(0, 8)}.png`,
  );
  try {
    await run("xcrun", ["simctl", "io", deviceUdid, "screenshot", "--type=png", probePath], {
      timeoutMs: 15_000,
    });
    const buffer = await fs.promises.readFile(probePath);
    const dimensions = pngDimensions(buffer);
    if (!dimensions?.width || !dimensions.height) return null;
    return { width: dimensions.width, height: dimensions.height };
  } catch {
    return null;
  } finally {
    // A probe is not an artifact. Leaving multi-megabyte PNGs in the temp dir
    // once per rotate is how a machine that is already short on disk runs out.
    await fs.promises.rm(probePath, { force: true }).catch(() => {});
  }
}

function isAppleScrollDirection(value: string): value is AppleScrollDirection {
  return (APPLE_SCROLL_DIRECTIONS as readonly string[]).includes(value);
}

/**
 * One screenful, near enough, in device pixels.
 *
 * The helper's gain maps a wheel notch (~120) to a full-screen drag, so a
 * default of five notches is "keep going until I see something new" — the
 * amount an agent means when it asks to scroll and says nothing else. It
 * re-anchors past the bezel, so overshooting costs nothing.
 */
const APPLE_SCROLL_DEFAULT_AMOUNT = 600;

const INPUT_EFFECT_BUDGET_MS = 400;
/** A tap is watched longer: a slow app answers it late (`defaultTapBudgetMs` in the helper). */
const TAP_EFFECT_BUDGET_MS = 800;
const SWIPE_EFFECT_SETTLE_MS = 120;
const WEBKIT_WARNING_SETTLE_WINDOW_MS = 10_000;

const EDITABLE_IOS_ROLES = new Set([
  "textfield",
  "securetextfield",
  "textview",
  "textarea",
  "searchfield",
  "combobox",
  "axtextfield",
  "axsecuretextfield",
  "axtextview",
  "axtextarea",
  "axsearchfield",
  "axcombobox",
]);

/** Explicit editable-role allowlist for iOS keyboard focus verification. */
export function isEditableIosElement(element: IosScreenElement): boolean {
  if (element.metadata?.editable === true) return true;
  return [element.role, element.elementType].some(
    (candidate) => typeof candidate === "string" && EDITABLE_IOS_ROLES.has(candidate.trim().toLowerCase()),
  );
}

const IOS_SAFARI_ERROR_PATTERN = /safari cannot open the page|could not connect|cannot find the server|this connection is not private|connection was lost|cannot open the page because|too many redirects|a problem repeatedly occurred|reloaded because a problem occurred|server stopped responding|not connected to the internet/i;

const IOS_SAFARI_CHROME_IDENTIFIERS = /^(?:TabBarItemTitle|Address|URL|CapsuleViewController|ReloadButton|StopButton|BrowserAddressView|BackButton|ForwardButton|ShareButton|BookmarksButton|TabOverviewButton)$/i;
const IOS_SAFARI_CHROME_LABELS = /^(?:safari|back|forward|share|bookmarks|tabs|new tab|reload|refresh|stop|stop loading|address|search or enter website name|page settings|show bookmarks|tab overview|clear text|cancel|done)$/i;

/**
 * Inspects an iOS accessibility snapshot for Safari / WebArea health:
 * network/TLS/WebKit errors, stalled loading (ProgressIndicator + Stop),
 * or blank web content areas. Returns null when the screen is not a web surface.
 */
export function detectIosWebDiagnostics(
  elements: readonly IosScreenElement[],
  foregroundBundleId?: string | null,
): IosWebDiagnostics | null {
  const webAreas = elements.filter((el) => /^(?:AX)?WebArea$/i.test(el.role ?? el.elementType ?? ""));
  const isSafariForeground = foregroundBundleId === "com.apple.mobilesafari"
    || elements.some((el) => /^(?:AX)?Application$/i.test(el.role ?? el.elementType ?? "") && /^safari$/i.test((el.label ?? "").trim()))
    || elements.some((el) => Boolean(el.identifier && IOS_SAFARI_CHROME_IDENTIFIERS.test(el.identifier)));

  if (!isSafariForeground && webAreas.length === 0) return null;

  // Extract visible URL from Safari address bar when available.
  let url: string | null = null;
  for (const el of elements) {
    const id = el.identifier?.trim() ?? "";
    const label = el.label?.trim() ?? "";
    const value = el.value?.trim() ?? "";
    const isAddressBar = /^(?:Address|URL|TabBarItemTitle|BrowserAddressView)$/i.test(id)
      || (/^(?:AX)?(?:TextField|SearchField|Button)$/i.test(el.role ?? el.elementType ?? "")
        && /address|website name/i.test(label));
    if (isAddressBar) {
      const candidate = value || (label && !IOS_SAFARI_CHROME_LABELS.test(label) ? label : "");
      if (candidate) {
        url = candidate;
        break;
      }
    }
  }

  // 1. Network / DNS / TLS / WebKit error messages.
  for (const el of elements) {
    const combined = [el.label, el.value].filter((v): v is string => typeof v === "string" && v.trim().length > 0).join(" — ");
    if (combined && IOS_SAFARI_ERROR_PATTERN.test(combined)) {
      return {
        state: "error",
        url,
        reason: "Safari or WebKit reported a page load, network, or TLS error.",
        errorText: combined,
      };
    }
  }

  // 2. Loading / stalled (active ProgressIndicator + visible Stop button).
  const hasActiveProgress = elements.some((el) => {
    if (!/^(?:AX)?ProgressIndicator$/i.test(el.role ?? el.elementType ?? "")) return false;
    if (!el.frame || el.frame.width <= 0 || el.frame.height <= 0) return false;
    const val = (el.value ?? "").trim();
    return val !== "100%" && val !== "1" && val !== "1.0";
  });
  const hasStopButton = elements.some((el) => {
    const role = el.role ?? el.elementType ?? "";
    if (!/^(?:AX)?Button$/i.test(role)) return false;
    const label = (el.label ?? "").trim();
    const id = (el.identifier ?? "").trim();
    return /^stop(?:\s+loading)?$/i.test(label) || /^StopButton$/i.test(id);
  });
  if (hasActiveProgress && hasStopButton) {
    return {
      state: "loading_stalled",
      url,
      reason: "Page appears to be loading or stalled (active ProgressIndicator and Stop button visible).",
      errorText: null,
    };
  }

  // 3. Blank content area check.
  const isContentNode = (el: IosScreenElement): boolean => {
    const role = (el.role ?? el.elementType ?? "").trim();
    if (/^(?:AX)?(?:Application|Window|WebArea|Group|ScrollArea|Toolbar|TabGroup|NavigationBar|StatusBar|GenericContainer|Unknown)$/i.test(role)) {
      return false;
    }
    if (el.identifier && IOS_SAFARI_CHROME_IDENTIFIERS.test(el.identifier)) return false;
    const label = (el.label ?? "").trim();
    const value = (el.value ?? "").trim();
    if (label && IOS_SAFARI_CHROME_LABELS.test(label) && !value) return false;
    if (label || value) return true;
    return /^(?:AX)?(?:Image|TextField|SearchField|SecureTextField|TextArea|TextView|Link|Button|Heading|StaticText)$/i.test(role);
  };

  if (webAreas.length > 0) {
    const hasWebContent = elements.some((el) => {
      if (!isContentNode(el)) return false;
      return webAreas.some((area) => {
        if (el.id === area.id) return false;
        if (el.id.startsWith(`${area.id}.`)) return true;
        if (!area.frame || !el.frame || el.frame.width <= 0 || el.frame.height <= 0) return false;
        const cx = el.frame.x + el.frame.width / 2;
        const cy = el.frame.y + el.frame.height / 2;
        return cx >= area.frame.x && cx <= area.frame.x + area.frame.width
          && cy >= area.frame.y && cy <= area.frame.y + area.frame.height;
      });
    });
    if (!hasWebContent) {
      return {
        state: "blank",
        url,
        reason: "WebArea rendered with no visible content elements.",
        errorText: null,
      };
    }
  } else if (isSafariForeground) {
    const hasAnyContent = elements.some((el) => {
      if (!isContentNode(el)) return false;
      if (el.frame && el.frame.y + el.frame.height <= 60) return false;
      return true;
    });
    if (!hasAnyContent) {
      return {
        state: "blank",
        url,
        reason: "Safari is foreground with no visible page content.",
        errorText: null,
      };
    }
  }

  return { state: "loaded", url, errorText: null };
}

/**
 * Which picture an input's points are measured on (the helper's `space`). A
 * viewer (the pane, a remote window, the phone; all `source: "user"`) maps a
 * click onto the raw framebuffer it draws turned; everyone else measures on
 * what a screenshot and the accessibility tree show. The helper turns the
 * second onto the first where the picture sits turned on its framebuffer: any
 * device held landscape, and the iPhone Duo's inner display always.
 */
type HelperPointSpace = "frame" | "screen";

function inputPointSpace(source: AppleInputSource | undefined): HelperPointSpace {
  return source === "user" ? "frame" : "screen";
}

/**
 * Viewport direction to the helper's scroll delta, which reads like a wheel's:
 * positive `deltaY` reveals what is below (the helper swipes the finger up),
 * positive `deltaX` what is to the right. Measured on an iPhone 17 and the
 * iPhone Duo: the opposite signs, used until 2026-10, scrolled every agent
 * the wrong way.
 */
const APPLE_SCROLL_DELTAS: Record<AppleScrollDirection, (amount: number) => { deltaX: number; deltaY: number }> = {
  down: (amount) => ({ deltaX: 0, deltaY: amount }),
  up: (amount) => ({ deltaX: 0, deltaY: -amount }),
  right: (amount) => ({ deltaX: amount, deltaY: 0 }),
  left: (amount) => ({ deltaX: -amount, deltaY: 0 }),
};

type RunCommand = (command: string, args: string[], options?: {
  cwd?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /**
   * A long command (a build) that may run as long as it keeps printing: it is
   * stopped only after this long with no output, never at a fixed total time.
   */
  stallTimeoutMs?: number;
  /** Every line the command prints is written here too, for the person or the agent to read in full. */
  logPath?: string;
  /** Aborting terminates the detached process group (SIGTERM -> SIGKILL) and rejects immediately. */
  signal?: AbortSignal;
  /** Invoked on mid-run abort with a promise resolving once the child group finishes tearing down. */
  onTeardownPending?: (done: Promise<void>) => void;
  /** Called if bounded `SIGKILL` teardown cannot confirm the process group exited. */
  onUnconfirmedTeardown?: (detail: { pid: number | null; ownGroup: boolean }) => void;
}) => Promise<{ stdout: string; stderr: string }>;
type SpawnProcess = typeof spawn;
type CommandExistsProbe = (command: string) => boolean;

function describeClaimAge(claimedAt: string | null | undefined): string | null {
  if (!claimedAt) return null;
  const claimedMs = Date.parse(claimedAt);
  if (!Number.isFinite(claimedMs)) return null;
  const seconds = Math.max(0, Math.round((Date.now() - claimedMs) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.round(minutes / 60)}h ago`;
}

/**
 * Every error below states the FACT and the CODE and stops there.
 *
 * These messages are read by the drawer, the daemon action log, the iOS app,
 * and the CLI, and only the CLI knows the reader is at a terminal — so the
 * "now run `daex ios-sim ...`" half lives in `iosSimulatorErrorHint` in
 * apps/ade-cli/src/cli.ts, keyed off the code. Embedding a command here made
 * every other surface print a shell line its user could not run.
 */
export class IosSimulatorOwnedBySessionError extends Error {
  readonly code: typeof IOS_SIMULATOR_OWNED_BY_OTHER_SESSION_CODE = IOS_SIMULATOR_OWNED_BY_OTHER_SESSION_CODE;
  readonly currentChatSessionId: string | null;
  readonly currentSession: IosSimulatorSession | null;

  constructor(currentSession: IosSimulatorSession | null) {
    const owner = currentSession?.chatSessionId ?? null;
    const age = describeClaimAge(currentSession?.claimedAt ?? currentSession?.startedAt);
    super([
      `${IOS_SIMULATOR_OWNED_BY_OTHER_SESSION_CODE}: simulator is owned by chat session ${owner ?? "unknown"}`,
      currentSession?.laneId ? ` on lane ${currentSession.laneId}` : "",
      age ? ` (claimed ${age})` : "",
      ".",
    ].join(""));
    this.name = "IosSimulatorOwnedBySessionError";
    this.currentChatSessionId = owner;
    this.currentSession = currentSession;
  }
}

/**
 * A viewer asked to watch a device that is powered off.
 *
 * The message names the device and the one way on, because it reaches agents
 * as text: an agent that called `stream-start` without meaning to boot reads
 * it and runs `daex apple start`.
 */
export class AppleDeviceOffError extends Error {
  readonly code: typeof APPLE_DEVICE_OFF_CODE = APPLE_DEVICE_OFF_CODE;
  readonly udid: string;

  constructor(device: { udid: string; name: string }) {
    super(`${APPLE_DEVICE_OFF_CODE}: ${device.name} is off. Watching a device never boots it; start it with \`daex apple start\` or the pane's Start button.`);
    this.name = "AppleDeviceOffError";
    this.udid = device.udid;
  }
}

export class IosSimulatorLaunchInProgressError extends Error {
  readonly code: typeof IOS_SIMULATOR_LAUNCH_IN_PROGRESS_CODE = IOS_SIMULATOR_LAUNCH_IN_PROGRESS_CODE;
  readonly launchId: string;

  constructor(launchId: string) {
    super(`${IOS_SIMULATOR_LAUNCH_IN_PROGRESS_CODE}: an iOS simulator launch (${launchId}) is already running.`);
    this.name = "IosSimulatorLaunchInProgressError";
    this.launchId = launchId;
  }
}

export class IosSimulatorTargetRootMismatchError extends Error {
  readonly code: typeof IOS_SIMULATOR_TARGET_ROOT_MISMATCH_CODE = IOS_SIMULATOR_TARGET_ROOT_MISMATCH_CODE;

  constructor(detail: string) {
    super(`${IOS_SIMULATOR_TARGET_ROOT_MISMATCH_CODE}: ${detail}`);
    this.name = "IosSimulatorTargetRootMismatchError";
  }
}

/** What the relay and the phone are told about a published Expo preview (no secrets). */
function phonePreviewFacts(
  compat: Awaited<ReturnType<typeof checkExpoGoPhysicalCompatibility>> | null,
  projectDir: string | null,
  sdkMajor: number | null,
) {
  // The offline fallback can be an expired SDK. Only a current comparison
  // or a known native build requirement should disable the phone link.
  const verified = compat !== null && (compat.likelyNeedsDevBuild || (!compat.offline && compat.projectSdk != null && compat.appStoreSdk != null));
  return {
    projectName: projectDir ? expoAppDisplayName(projectDir) : null,
    sdkMajor: sdkMajor ?? compat?.projectSdk ?? null,
    compatibleWithAppStoreExpoGo: verified ? compat.compatible : null,
    mismatchReason: verified && !compat.compatible ? compat.reason : null,
  };
}

/**
 * A published phone preview, as any caller's result says it: ready, and
 * whether App Store Expo Go can open it. The link carries its own bearer token
 * and only DAEX Mobile's controller-only `apple.previewLink` returns it.
 */
function withPhoneLinks(facts: ReturnType<typeof phonePreviewFacts>) {
  const phonePreview = {
    ready: true as const,
    ...facts,
    openOn: `${BRAND.NAME} on your iPhone: open this lane's mobile tools and tap Open on this iPhone. The link stops working after 4 hours or when the preview stops.`,
  };
  // No caller gets the link: automations and terminals pass no agent marker,
  // and their results land in run history. DAEX Mobile fetches it itself.
  return { phonePreview };
}

/**
 * A lane was named but no worktree resolved for it. Falling back to the primary
 * checkout builds and screenshots code the lane agent never wrote, and every
 * assertion downstream passes against the wrong tree — so this is a hard stop.
 */
export class IosSimulatorLaneUnresolvedError extends Error {
  readonly code: typeof IOS_SIMULATOR_LANE_NOT_RESOLVED_CODE = IOS_SIMULATOR_LANE_NOT_RESOLVED_CODE;
  readonly laneId: string;

  constructor(laneId: string) {
    super(`${IOS_SIMULATOR_LANE_NOT_RESOLVED_CODE}: no worktree resolved for lane ${laneId}, so there is no build root or device to use. `
      + `Check the lane id with \`${BRAND.CLI} lanes list --text\`, run from that lane's worktree with no --lane, `
      + "or pass --project-root <folder> to build that folder instead.");
    this.name = "IosSimulatorLaneUnresolvedError";
    this.laneId = laneId;
  }
}

/**
 * An `--out` path resolved outside the build root. Fact and code only — the CLI
 * layer owns the "run this instead" advice.
 */
export class IosSimulatorOutPathOutsideRootError extends Error {
  readonly code: typeof IOS_SIMULATOR_OUT_PATH_OUTSIDE_ROOT_CODE = IOS_SIMULATOR_OUT_PATH_OUTSIDE_ROOT_CODE;

  constructor(outPath: string, root: string) {
    // Says which paths ARE allowed: callers over MCP or the web see only this
    // message, not the CLI's hint.
    super(
      `${IOS_SIMULATOR_OUT_PATH_OUTSIDE_ROOT_CODE}: ${outPath} is outside the build root ${root}. `
      + `--out must be a path inside that root; a relative path resolves under it (for example .ade/tmp/shot.png).`,
    );
    this.name = "IosSimulatorOutPathOutsideRootError";
    // The `--out` path is the caller's (a person or an agent), so this is
    // their answer, not a fault.
    markExpected(this, "user");
  }
}

export class IosSimulatorNoBuildableTargetError extends Error {
  readonly code: typeof IOS_SIMULATOR_NO_BUILDABLE_TARGET_CODE = IOS_SIMULATOR_NO_BUILDABLE_TARGET_CODE;

  constructor(detail: string) {
    super(`${IOS_SIMULATOR_NO_BUILDABLE_TARGET_CODE}: ${detail}`);
    this.name = "IosSimulatorNoBuildableTargetError";
  }
}

type CreateIosSimulatorServiceArgs = {
  projectRoot: string;
  logger: Logger;
  onEvent?: ((payload: IosSimulatorEventPayload) => void) | null;
  /**
   * Maps a lane id to its worktree path. Without it a lane-scoped call falls
   * back to the primary checkout, which is how an agent could build code it
   * had not written.
   */
  resolveLaneWorktreePath?: ((laneId: string) => Promise<string | null> | string | null) | null;
  /**
   * The reverse: which lane's worktree contains this path.
   *
   * Synchronous, because `resolveRuntime` is. Without it a caller that names
   * no lane — every OpenCode agent, whose shell has no `ADE_LANE_ID` — is
   * resolved by guessing which lane is busy, and its captures land in a
   * stranger's proof drawer.
   */
  resolveLaneIdForPath?: ((absolutePath: string) => string | null) | null;
  /** Human name for a lane, used to name its simulator. */
  resolveLaneName?: ((laneId: string) => string | null) | null;
  /**
   * The lanes DB, for the `lane_apple_devices` table.
   *
   * Optional because the CLI's chat-only runtime has no database; the registry
   * then keeps lane devices in memory for the life of the process rather than
   * refusing to create one.
   */
  laneDeviceStore?: LaneDeviceStore | null;
  /** The simulator model the person chose for this project (`sim_model`), read when a lane device is made. */
  readPreferredDeviceType?: (() => string | null) | null;
  /** Unit 2C's recording service. Defaults to the inert stub. */
  recordingService?: SimRecordingService | null;
  /**
   * The halves of the recording service that live OUTSIDE this service.
   *
   * The helper transport is private to this file, so only this file can build
   * a recording service that can actually record. The proof-drawer broker, the
   * overlay settings, and the theme accent all live in `main.ts` / the CLI
   * bootstrap. Passing them in is what makes the constructed instance the wired
   * one, rather than a second, inert service shadowing it.
   */
  recordingDeps?: Pick<SimRecordingServiceDeps, "artifactFiler" | "readOverlaySetting" | "accentColor" | "fps">;
  /** One closed product fact per Apple panel outcome (`APPLE_DEVICE_ANALYTICS_OUTCOMES`); deduplicated by the caller. */
  captureAnalytics?: (outcome: AppleDeviceAnalyticsOutcome) => void;
  /**
   * Run the lane-device cleanup pass and idle power-off in the background
   * (`laneDeviceMaintenance.ts`). The hosts that own a project turn it on; a
   * service built for one call does not.
   */
  backgroundMaintenance?: boolean | null;
  /** Read this computer's bound multi-team App Store Connect key for local/peer Mac releases. */
  readAppStoreConnectCredential?: (options: {
    teamSelector: string | null;
    projectKeys: readonly string[];
  }) => AppStoreConnectCredentialHere | Promise<AppStoreConnectCredentialHere>;
  /** Encrypted vault adapter for persisting AppDrop `manageKey` per project/lane. */
  appDropVault?: AppDropVaultStore | null;
  /**
   * This computer's encrypted credential store, for a manage key the account
   * vault cannot take (signed out, `--no-sync`, refused). Keys are scoped to the
   * signed-in account here, so another account on this computer never reuses them.
   */
  appDropDeviceVault?: AppDropVaultStore | null;
  /** Returns the currently signed-in account ID so async AppDrop shares never save across an account switch. */
  getAppDropAccountId?: () => string | null;
  /** Cloud unsigned ARM64 `.ipa` builder (used on Windows/Linux or `--cloud`). */
  cloudUnsignedIpa?: ((args: {
    root: string;
    laneId?: string | null;
    /** The person's own app folder the agent named, already checked by the folder rule: the build's trusted root. */
    standaloneRoot?: string | null;
    path?: string | null;
    scheme?: string | null;
    configuration?: string | null;
    clean?: boolean;
    xcode?: string | null;
    outPath?: string | null;
    chatSessionId?: string | null;
  }) => ReturnType<CloudUnsignedIpaFn>) | null;
  /** Ephemeral Expo Metro preview tunnel + AppDrop lane share publisher for DAEX Mobile. */
  expoTunnelBridge?: {
    openTunnel(args: {
      laneId: string;
      port: number;
      metroPid?: number | null;
      sdkMajor?: number | null;
      projectName?: string | null;
      compatibleWithAppStoreExpoGo?: boolean | null;
      mismatchReason?: string | null;
    }): { url: string; expUrl: string; token: string } | null;
    closeLane(laneId: string): boolean;
    closeLaneIfPid?(laneId: string, pid: number): boolean;
    /** The Metro the lane's live link serves, without the link. */
    getLaneTunnelTarget?(laneId: string): { port: number; metroPid: number | null } | null;
    closeAll?(): void;
    setLaneAppDropShare(laneId: string, share: { shareUrl: string; dropId: string; appName: string | null; version: string | null; updatedAt: string }): void;
    clearLaneAppDropShare?(laneId: string): void;
  } | null;
};

type RootScope = {
  projectRoot?: string | null;
  laneId?: string | null;
};

/**
 * The app folder `--project <folder>` names, or null for an Xcode container
 * (`App.xcodeproj`) and for a path that isn't there. A planner sends another
 * Mac `mobile/`; an agent's call arrives with the slash already resolved away,
 * so a folder that exists is one with or without it.
 */
function nativeAppFolder(root: string, projectPath?: string | null): string | null {
  const folder = projectPath?.trim();
  if (!folder || /\.(?:xcodeproj|xcworkspace)[\\/]*$/i.test(folder) || isNetworkPath(folder)) return null;
  if (!folder.endsWith("/") && !fs.statSync(path.resolve(root, folder), { throwIfNoEntry: false })?.isDirectory()) return null;
  return appleWorkspacePath(root, folder);
}

type ResolvedLaunchTarget = {
  target: IosSimulatorLaunchTarget;
  projectPath: string | null;
  scheme: string | null;
  bundleId: string | null;
  appBundlePath: string | null;
  shouldBuild: boolean;
  shouldInstall: boolean;
  /** Folders whose `project.yml` XcodeGen turned into a project just before this (`xcodeGenProjects.ts`). */
  generatedXcodeProjects?: string[];
};

type PbxApplicationTarget = {
  id: string;
  targetName: string;
  productName: string;
};

type XcodeSchemeDefinition = {
  name: string;
  blueprintIdentifiers: string[];
  blueprintNames: string[];
  buildableNames: string[];
};

type IosSourceMatch = {
  sourceFile: string;
  sourceLine: number;
  confidence: "exact" | "candidate";
  reason: string;
  snippet: string | null;
};

type InferredSwiftUITabItem = {
  label: string;
  sourceFile: string;
  sourceLine: number;
  snippet: string | null;
  /** `Tab(…, role: .search)`: iOS draws it apart from the others, at the end. */
  searchRole: boolean;
};

/** The tabs of ONE `TabView` in the source, in source order. */
type InferredSwiftUITabGroup = {
  sourceFile: string;
  items: InferredSwiftUITabItem[];
};

type RawIosInspectorSnapshot = {
  schemaVersion?: number;
  generatedAt?: string;
  screen?: {
    width?: number;
    height?: number;
    scale?: number;
  };
  elements?: Array<{
    id?: string;
    componentId?: string;
    sourceFile?: string;
    sourceLine?: number;
    frame?: Partial<IosInspectableElement["frame"]>;
    pixelFrame?: Partial<IosInspectableElement["pixelFrame"]>;
    metadata?: Record<string, unknown>;
    accessibilityIdentifier?: string | null;
  }>;
};

type JsonRpcMessage = {
  jsonrpc?: "2.0";
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { message?: string; code?: number; data?: unknown };
};

type McpToolCallResult = {
  content?: Array<{ type?: string; text?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
};

type XcodeMcpPendingRequest = {
  description: string;
  reject: (error: Error) => void;
  resolve: (value: unknown) => void;
  timer: NodeJS.Timeout;
};

type XcodeMcpBridge = {
  child: ChildProcess;
  initialized: boolean;
  initializing: Promise<void> | null;
  nextId: number;
  pending: Map<number | string, XcodeMcpPendingRequest>;
  stderr: string;
  stdoutBuffer: Buffer<ArrayBufferLike>;
};

type SwiftPreviewDefinition = {
  title: string;
  line: number;
  index: number;
  kind: IosSimulatorPreviewTarget["kind"];
  position: number;
};

function nowIso(): string {
  return new Date().toISOString();
}

const SIMCTL_SCREENSHOT_TIMEOUT_MS = 30_000;

function isTerminatedByTimeout(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { killed?: unknown; signal?: unknown };
  return record.killed === true && record.signal === "SIGTERM";
}

/** The last thing a stopped `simctl` printed ("Waiting on Data Migration: …"): it names what the Mac waits for. */
function lastSimctlLine(error: unknown): string | null {
  const { stdout, stderr } = error as { stdout?: unknown; stderr?: unknown };
  const lines = [stdout, stderr].flatMap((text) => (typeof text === "string" ? text.split(/\r?\n/) : []));
  return lines.map((line) => line.trim()).filter(Boolean).at(-1)?.slice(0, 300) ?? null;
}

/**
 * A failed `simctl io … screenshot`. It often exits with nothing on stderr but
 * its "Note: No display specified" line, so the error says how it ended (a
 * timeout, an exit code, a signal) instead of only echoing the command.
 */
function simctlScreenshotFailure(error: unknown, deviceName: string, timeoutMs: number): Error {
  if (isTerminatedByTimeout(error)) {
    return new Error(`Simulator ${deviceName} did not return a screenshot within ${Math.round(timeoutMs / 1000)}s. CoreSimulator may be stuck; shut that simulator down and try again.`);
  }
  if (!(error instanceof Error)) return new Error(String(error));
  const record = error as { code?: unknown; signal?: unknown };
  const ending = typeof record.code === "number"
    ? `exit code ${record.code}`
    : typeof record.signal === "string" && record.signal
      ? `signal ${record.signal}`
      : null;
  if (!ending || error.message.includes(ending)) return error;
  error.message = `${error.message.trimEnd()}\n(simctl ended with ${ending})`;
  return error;
}

function outputToString(value: unknown): string {
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value.toString();
  return "";
}

function commandFailureOutput(error: unknown): string {
  if (!error || typeof error !== "object") return error instanceof Error ? error.message : String(error);
  const record = error as { message?: unknown; stdout?: unknown; stderr?: unknown };
  return [
    outputToString(record.stderr),
    outputToString(record.stdout),
    typeof record.message === "string" ? record.message : null,
  ].filter((part): part is string => Boolean(part?.trim())).join("\n");
}

function buildFailureSummary(output: string): string {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const important = lines.filter((line) => (
    // `CodeSign` alone matches the progress line every bundle prints, which
    // pushed the real error out of the summary; only a failed signing counts.
    /\berror:|fatal error:|BUILD FAILED|The following build commands failed|Provisioning profile|No such module|CodeSign failed|Command CodeSign failed|Signing for|Command SwiftCompile failed|Command CompileSwiftSources failed|resource fork,\s*Finder information,\s*or similar detritus/i.test(line)
  ));
  const selected = important.length ? important : lines.slice(-30);
  // A link or compile command line runs to thousands of characters; cut each so a few of them cannot fill the summary.
  return selected.slice(-40).map((line) => (line.length > 400 ? `${line.slice(0, 400)}…` : line)).join("\n").slice(0, 4000);
}

/** A compiler diagnostic naming its place: `/path/File.swift:12:5: error: ...`. */
const COMPILER_ERROR_LINE = /^\S[^\n]*?:\d+(?::\d+)?: (?:fatal )?error: .+/;
const COMPILER_ERRORS_SHOWN = 5;
/** How much of the full log is scanned for its first errors; past it, the output kept in memory is searched. */
const COMPILER_ERROR_LOG_MAX_BYTES = 16 * 1024 * 1024;

/**
 * The first few `file:line: error:` lines of a failed build, deduplicated
 * (xcodebuild prints each one twice). These are the cause; the link and
 * "build commands failed" lines that end the output are only the effect.
 * The full log has every line, so it is streamed line by line (never read
 * whole on the brain's loop) and the scan stops at the fifth error; the
 * output kept in memory, only its tail, is the fallback.
 */
async function firstCompilerErrors(output: string, logPath: string | null, logger?: Pick<Logger, "warn">): Promise<string[]> {
  const seen = new Set<string>();
  const errors: string[] = [];
  // True once enough errors are found.
  const take = (raw: string): boolean => {
    const line = raw.trim();
    if (!COMPILER_ERROR_LINE.test(line) || seen.has(line)) return false;
    seen.add(line);
    errors.push(line.length > 300 ? `${line.slice(0, 300)}…` : line);
    return errors.length >= COMPILER_ERRORS_SHOWN;
  };
  if (logPath) {
    let stream: fs.ReadStream | null = null;
    let readError: unknown = null;
    try {
      stream = fs.createReadStream(logPath, { encoding: "utf8", end: COMPILER_ERROR_LOG_MAX_BYTES - 1, highWaterMark: 256 * 1024 });
      const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
      // A read error ends the scan with what was found.
      stream.once("error", (error) => {
        readError ??= error;
        lines.close();
      });
      for await (const line of lines) {
        if (take(line)) break;
      }
    } catch (error) {
      readError ??= error;
    } finally {
      stream?.destroy();
    }
    // The kept output is searched instead.
    if (readError) logger?.warn("ios_simulator.build_log_read_failed", { logPath, error: getErrorMessage(readError) });
    if (errors.length) return errors;
  }
  for (let at = 0; at < output.length;) {
    const next = output.indexOf("\n", at);
    const stop = next < 0 ? output.length : next;
    if (take(output.slice(at, stop))) break;
    at = stop + 1;
  }
  return errors;
}

/** How many full build logs a project keeps, newest first (`.ade/cache/ios-simulator/build-logs`). */
const XCODEBUILD_LOGS_KEPT = 5;

/** A new full-log path for one build, keeping only the newest few. */
function xcodebuildLogPath(derivedDataPath: string): string {
  const dir = path.join(path.dirname(derivedDataPath), "build-logs");
  try {
    const old = fs.readdirSync(dir).filter((name) => name.endsWith(".log")).sort().reverse();
    for (const name of old.slice(XCODEBUILD_LOGS_KEPT - 1)) fs.rmSync(path.join(dir, name), { force: true });
  } catch {
    // No folder yet.
  }
  return path.join(dir, `xcodebuild-${new Date().toISOString().replace(/[:.]/g, "-")}.log`);
}

async function formatXcodeBuildFailure(error: unknown, context: { projectPath: string; scheme: string; deviceName: string; logger?: Pick<Logger, "warn"> }): Promise<Error> {
  const output = commandFailureOutput(error);
  // Stopped as stuck, not failed: the tail of its output is whatever step was
  // running (often CodeSign), which reads like an error when it is not.
  const failure = error && typeof error === "object" ? error as { logPath?: unknown } : null;
  const logPath = typeof failure?.logPath === "string" ? failure.logPath : null;
  if (error instanceof StalledCommandError) {
    return new Error([
      `Building ${context.scheme} for ${context.deviceName} ${error.reason}, so ${BRAND.NAME} stopped it as stuck.`,
      `Project: ${context.projectPath}`,
      `Scheme: ${context.scheme}`,
      logPath ? `Full build log: ${logPath}` : null,
      // No log could be written: the end of what it printed, here instead.
      !logPath && output.trim() ? `Last output:\n${output.trim().split("\n").slice(-20).join("\n")}` : null,
      `Next action: Read ${logPath ? "the end of the full build log" : "the last output"} for the step it stopped on, then launch again (what compiled is kept).`,
    ].filter(Boolean).join("\n"));
  }
  const summary = buildFailureSummary(output);
  const compilerErrors = await firstCompilerErrors(output, logPath, context.logger);
  const resultBundle = /Writing error result bundle to\s+([^\n]+\.xcresult)/i.exec(output)?.[1]?.trim() ?? null;
  const schemeMissing = /does not contain a scheme named/i.test(output);
  const detritus = isCodesignDetritusError(output);
  const nextAction = schemeMissing
    ? `${BRAND.NAME} could not find that scheme in the project. Refresh the iOS simulator drawer and choose one of the listed schemes; if Xcode only has a user-local scheme, share it from Xcode so command-line builds can see it.`
    : detritus
      ? CODESIGN_DETRITUS_NEXT_ACTION
      : "Open the project in Xcode or rerun the shown xcodebuild command to see the full compiler output, then fix the build error and launch again.";
  return new Error([
    `Could not build ${context.scheme} for ${context.deviceName}.`,
    `Project: ${context.projectPath}`,
    `Scheme: ${context.scheme}`,
    resultBundle ? `Result bundle: ${resultBundle}` : null,
    logPath ? `Full build log: ${logPath}` : null,
    compilerErrors.length ? `First errors:\n${compilerErrors.join("\n")}` : null,
    summary ? `Build output:\n${summary}` : null,
    `Next action: ${nextAction}`,
  ].filter(Boolean).join("\n"));
}

/**
 * A failed `xcrun simctl` read, as it should reach the caller. One with no
 * stderr reads as a bare "Command failed: …" and names nothing, so it gets
 * the exit code and signal, which tell a crashed CoreSimulator service from a
 * refused one. The cause is not known, so it stays reported.
 */
function namedSimctlFailure(error: unknown, what: string): unknown {
  const failure = error as { code?: unknown; signal?: unknown; stderr?: unknown } | null;
  const stderrText = typeof failure?.stderr === "string" ? failure.stderr.trim() : "";
  if (stderrText || !(error instanceof Error)) return error;
  const exit = typeof failure?.code === "number" || typeof failure?.code === "string" ? String(failure.code) : "unknown";
  const signal = typeof failure?.signal === "string" && failure.signal ? `, signal ${failure.signal}` : "";
  return carryExpected(error, new Error(
    `\`xcrun simctl ${what}\` failed and printed nothing (exit ${exit}${signal}). Quit Simulator, then try again.`,
    { cause: error },
  ));
}

const defaultRunCommand: RunCommand = async (command, args, options = {}) => {
  if (options.stallTimeoutMs || options.logPath) {
    return runStreamedCommand(command, args, { ...options, spawnProcess });
  }
  const result = await execFile(command, args, {
    cwd: options.cwd,
    env: options.env,
    timeout: options.timeoutMs ?? 30_000,
    maxBuffer: 50 * 1024 * 1024,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  return {
    stdout: result.stdout?.toString() ?? "",
    stderr: result.stderr?.toString() ?? "",
  };
};

/** A path's real form when it exists, else the path as given. */
function realpathOrSelf(target: string): string {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
}

/** Marks the root `agentExpoPreviewRoot` checked; a symbol, so no wire call can claim it. */
const AGENT_CHECKED_PROJECT_ROOT: unique symbol = Symbol("agentCheckedProjectRoot");

let run: RunCommand = defaultRunCommand;
let spawnProcess: SpawnProcess = spawn;
// Machine-wide and off the event loop once answered: every project's service
// asked again every 10 s with a synchronous login shell (about 35 ms each for
// xcrun and xcodebuild), on the brain's loop, on a project's first status read.
let commandExistsProbe: CommandExistsProbe = commandExistsCached;
/** The first look for Xcode's tools is a login shell. This runs it off the event loop, so the probe above finds its answer. */
let prewarmXcodeTools = (): Promise<void> => prewarmCommandExists(["xcrun", "xcodebuild"]);

/**
 * The helper-client factory, swappable for tests.
 *
 * A seam rather than an injected dep on `CreateIosSimulatorServiceArgs`: both
 * production hosts construct the service the same way and neither should have
 * to know the helper exists. The tests hand back a fake transport instead of
 * forking a Swift binary that needs a real simulator.
 */
let simHelperFactory: typeof createSimHelperClient = createSimHelperClient;
/** Active project simulator services in this brain, used to coordinate shared native capture ownership across projects. */
const activeIosSimulatorStreamTrackers = new Set<{
  scopeKey: () => string | null;
  isStreaming: (udid: string, profile: "local" | "remote") => boolean;
}>();

export function __testSetIosSimulatorHelperFactory(factory: typeof createSimHelperClient): () => void {
  const previous = simHelperFactory;
  simHelperFactory = factory;
  return () => {
    simHelperFactory = previous;
  };
}

export function __testSetIosSimulatorProcessHooks(hooks: {
  run?: RunCommand;
  spawn?: SpawnProcess;
  commandExists?: CommandExistsProbe;
}): () => void {
  const previous = { run, spawnProcess, commandExistsProbe, prewarmXcodeTools };
  if (hooks.run) run = hooks.run;
  if (hooks.spawn) spawnProcess = hooks.spawn;
  if (hooks.commandExists) {
    commandExistsProbe = hooks.commandExists;
    prewarmXcodeTools = async () => {};
  }
  return () => {
    run = previous.run;
    spawnProcess = previous.spawnProcess;
    commandExistsProbe = previous.commandExistsProbe;
    prewarmXcodeTools = previous.prewarmXcodeTools;
  };
}

/**
 * Simulator.app opens for a launch only when the caller asks for it by name
 * (`keepSimulatorInBackground: false`: `daex apple launch --foreground`).
 * Once it runs, every booted simulator gets a window, so a caller that said
 * nothing (an MCP bot's raw action call, the pane's Launch) stays inside ADE:
 * a headless boot and ADE's own stream.
 */
export function shouldOpenSimulatorAppForLaunch(keepSimulatorInBackground?: boolean | null): boolean {
  return keepSimulatorInBackground === false;
}

/**
 * Keeps a caller's scale or quality ratio inside what the helper accepts.
 *
 * `capture-start` takes `scale` as a fraction between 0 and 1 and refuses
 * anything else, so an out-of-range value is treated as "not asked for" rather
 * than passed through to fail the whole stream.
 */
export function clampStreamRatio(value: number | null | undefined): number | null {
  if (value == null) return null;
  const ratio = Number(value);
  if (!Number.isFinite(ratio)) return null;
  if (ratio <= 0 || ratio > 1) return null;
  return Math.round(ratio * 100) / 100;
}

/**
 * The encoder bitrate a caller asked for, in kbps, or null to leave the helper
 * at its default. Bounds match the helper protocol so a bad value is refused
 * here rather than as an NDJSON parse failure after the device has booted.
 */
export function clampStreamBitrateKbps(value: number | null | undefined): number | null {
  if (value == null) return null;
  const kbps = Number(value);
  if (!Number.isFinite(kbps)) return null;
  return Math.max(100, Math.min(20_000, Math.round(kbps)));
}

/**
 * The frame rate the stream asks the encoder for.
 *
 * `Math.round(NaN)` is NaN and every clamp around it keeps it, so a caller that
 * passed NaN or infinity used to reach the encoder as `fps: NaN`. The stream
 * then reported itself running and only failed when a viewer connected.
 */
export function clampStreamFps(value: number | null | undefined): number {
  const fps = Number(value ?? 60);
  if (!Number.isFinite(fps)) return 60;
  return Math.max(1, Math.min(60, Math.round(fps)));
}

/** There is one backend now; the name is kept so a status read still says which. */
const IOS_SIMULATOR_STREAM_BACKEND: IosSimulatorStreamBackend = "helper-h264";

function encodeMcpMessage(message: JsonRpcMessage): Buffer {
  return Buffer.from(`${JSON.stringify(message)}\n`, "utf8");
}

function extractMcpMessages(buffer: Buffer<ArrayBufferLike>): { messages: JsonRpcMessage[]; rest: Buffer<ArrayBufferLike> } {
  const messages: JsonRpcMessage[] = [];
  let rest = buffer;
  while (rest.length) {
    const headerEnd = rest.indexOf("\r\n\r\n");
    if (headerEnd >= 0) {
      const header = rest.subarray(0, headerEnd).toString("utf8");
      const lengthMatch = /Content-Length:\s*(\d+)/i.exec(header);
      if (!lengthMatch) break;
      const length = Number(lengthMatch[1]);
      const start = headerEnd + 4;
      if (!Number.isFinite(length) || rest.length < start + length) break;
      const body = rest.subarray(start, start + length).toString("utf8");
      try {
        messages.push(JSON.parse(body) as JsonRpcMessage);
      } catch {
        // Ignore malformed frames from a crashing bridge; stderr carries details.
      }
      rest = rest.subarray(start + length);
      continue;
    }

    const newline = rest.indexOf("\n");
    if (newline < 0) break;
    const line = rest.subarray(0, newline).toString("utf8").trim();
    rest = rest.subarray(newline + 1);
    if (!line.startsWith("{")) continue;
    try {
      messages.push(JSON.parse(line) as JsonRpcMessage);
    } catch {
      // Keep scanning; this fallback handles line-delimited JSON-RPC bridges.
    }
  }
  return { messages, rest: Buffer.from(rest) };
}

function disposeXcodeMcpBridge(bridge: XcodeMcpBridge, reason: Error): void {
  for (const [id, pending] of bridge.pending) {
    clearTimeout(pending.timer);
    pending.reject(reason);
    bridge.pending.delete(id);
  }
  bridge.child.stdout?.removeAllListeners();
  bridge.child.stderr?.removeAllListeners();
  bridge.child.removeAllListeners();
  if (bridge.child.exitCode == null && bridge.child.signalCode == null) bridge.child.kill("SIGTERM");
}

function handleXcodeMcpMessage(bridge: XcodeMcpBridge, message: JsonRpcMessage): void {
  if (message.id == null) return;
  const pending = bridge.pending.get(message.id);
  if (!pending) return;
  bridge.pending.delete(message.id);
  clearTimeout(pending.timer);
  if (message.error) {
    pending.reject(new Error(message.error.message ?? `${pending.description} failed.`));
    return;
  }
  pending.resolve(message.result);
}

function createXcodeMcpBridge(onTerminated: (bridge: XcodeMcpBridge, reason: Error) => void): XcodeMcpBridge {
  const child = spawnProcess("xcrun", ["mcpbridge"], {
    env: {
      ...process.env,
      MCP_XCODE_SESSION_ID: XCODE_MCP_SESSION_ID,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const bridge: XcodeMcpBridge = {
    child,
    initialized: false,
    initializing: null,
    nextId: 1,
    pending: new Map(),
    stderr: "",
    stdoutBuffer: Buffer.alloc(0),
  };
  child.stderr?.on("data", (chunk: Buffer) => {
    bridge.stderr = `${bridge.stderr}${chunk.toString()}`.slice(-8000);
  });
  child.once("error", (error) => {
    onTerminated(bridge, error);
  });
  child.once("exit", (code, signal) => {
    const detail = bridge.stderr.trim();
    onTerminated(bridge, new Error(detail || `xcrun mcpbridge exited with ${signal ?? code ?? "unknown status"}.`));
  });
  child.stdout?.on("data", (chunk: Buffer) => {
    bridge.stdoutBuffer = Buffer.concat([bridge.stdoutBuffer, chunk]);
    const extracted = extractMcpMessages(bridge.stdoutBuffer);
    bridge.stdoutBuffer = extracted.rest;
    for (const message of extracted.messages) handleXcodeMcpMessage(bridge, message);
  });
  return bridge;
}

function sendXcodeMcpRequest(bridge: XcodeMcpBridge, method: string, params: unknown, timeoutMs: number, description: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const id = bridge.nextId++;
    const timer = setTimeout(() => {
      bridge.pending.delete(id);
      reject(new Error(`Timed out waiting for ${description}. If Xcode is showing an "Allow" prompt, click Allow and press Retry. If no prompt is visible, open Xcode > Settings > Intelligence and enable "Allow external agents to use Xcode tools" under Model Context Protocol.`));
    }, timeoutMs);
    timer.unref?.();
    bridge.pending.set(id, {
      description,
      reject,
      resolve,
      timer,
    });
    bridge.child.stdin?.write(encodeMcpMessage({
      jsonrpc: "2.0",
      id,
      method,
      params,
    }));
  });
}

async function ensureXcodeMcpInitialized(bridge: XcodeMcpBridge): Promise<void> {
  if (bridge.initialized) return;
  if (bridge.initializing) return bridge.initializing;
  bridge.initializing = (async () => {
    await sendXcodeMcpRequest(bridge, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: {
        name: "ADE iOS Simulator Preview Lab",
        version: "0.1.0",
      },
    }, 20_000, "Xcode MCP initialize");
    bridge.child.stdin?.write(encodeMcpMessage({
      jsonrpc: "2.0",
      method: "notifications/initialized",
      params: {},
    }));
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 250);
      timer.unref?.();
    });
    bridge.initialized = true;
  })().finally(() => {
    bridge.initializing = null;
  });
  return bridge.initializing;
}

function textFromMcpResult(result: unknown): string {
  const record = isRecord(result) ? result : {};
  const toolResult = isRecord(record.result) ? record.result as McpToolCallResult : record as McpToolCallResult;
  const structured = isRecord(toolResult.structuredContent) ? JSON.stringify(toolResult.structuredContent) : null;
  const contentText = Array.isArray(toolResult.content)
    ? toolResult.content
      .map((entry) => typeof entry?.text === "string" ? entry.text : "")
      .filter(Boolean)
      .join("\n")
    : "";
  return structured ?? contentText;
}

function objectFromMcpResult(result: unknown): Record<string, unknown> {
  const record = isRecord(result) ? result : {};
  const toolResult = isRecord(record.result) ? record.result as McpToolCallResult : record as McpToolCallResult;
  if (isRecord(toolResult.structuredContent)) return toolResult.structuredContent;
  const text = textFromMcpResult(result).trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    if (isRecord(parsed)) return parsed;
  } catch {
    // Some Xcode tools return human-readable text; regex readers handle that.
  }
  return { message: text };
}

async function readPlistValue(plistPath: string, key: string): Promise<string | null> {
  try {
    const { stdout } = await run("/usr/libexec/PlistBuddy", ["-c", `Print:${key}`, plistPath], { timeoutMs: 10_000 });
    const value = stdout.trim();
    return value.length ? value : null;
  } catch {
    return null;
  }
}

/**
 * The device's copy of `bundleId` is the same build as `appBundle`: same
 * version and build number. Any failure to read either answers no, so the
 * caller installs.
 */
async function installedAppMatchesBundle(udid: string, bundleId: string, appBundle: string, logger: Logger): Promise<boolean> {
  let container: string;
  try {
    container = (await run("xcrun", ["simctl", "get_app_container", udid, bundleId, "app"], { timeoutMs: 30_000 })).stdout.trim();
  } catch (error) {
    // Usually "not installed"; either way the caller installs.
    logger.debug("ios_simulator.installed_build_unreadable", { udid, bundleId, error: error instanceof Error ? error.message : String(error) });
    return false;
  }
  if (!container) return false;
  const keys = ["CFBundleShortVersionString", "CFBundleVersion"];
  const read = (bundle: string) => Promise.all(keys.map((key) => readPlistValue(path.join(bundle, "Info.plist"), key)));
  const [installed, candidate] = await Promise.all([read(container), read(appBundle)]);
  return installed.every((value, index) => value !== null && value === candidate[index]);
}

function targetId(parts: Array<string | null | undefined>): string {
  return Buffer.from(parts.filter(Boolean).join("|")).toString("base64url");
}

function decodeTargetId(id: string | null | undefined): string[] {
  if (!id) return [];
  try {
    return Buffer.from(id, "base64url").toString("utf8").split("|").filter(Boolean);
  } catch {
    return [];
  }
}

function normalizeProjectPath(root: string, rawProjectPath?: string | null): string | null {
  if (!rawProjectPath) return null;
  const resolved = path.isAbsolute(rawProjectPath) ? rawProjectPath : path.join(root, rawProjectPath);
  return resolved.endsWith(".xcodeproj") && fs.existsSync(resolved) ? resolved : null;
}

function relativeToRoot(root: string, absolutePath: string): string {
  const relative = path.relative(root, absolutePath);
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative)
    ? relative
    : absolutePath;
}

function readSourceSnippet(projectRoot: string, sourceFile: string | null, sourceLine: number | null): string | null {
  if (!sourceFile || !sourceLine) return null;
  const filePath = path.isAbsolute(sourceFile) ? sourceFile : path.join(projectRoot, sourceFile);
  const relative = path.relative(projectRoot, filePath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return null;
  try {
    const text = fs.readFileSync(filePath, "utf8");
    const lines = text.split(/\r?\n/);
    const lineIndex = Math.max(0, sourceLine - 1);
    const start = Math.max(0, lineIndex - 3);
    const end = Math.min(lines.length, lineIndex + 4);
    return lines
      .slice(start, end)
      .map((line, index) => `${start + index + 1}: ${line}`)
      .join("\n");
  } catch {
    return null;
  }
}

function quotedSwiftLiteral(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function collectSwiftFiles(root: string): string[] {
  const iosRoot = path.join(root, "apps", "ios");
  const startRoot = fs.existsSync(iosRoot) ? iosRoot : root;
  const files: string[] = [];
  const skip = new Set([".build", ".git", "DerivedData", "Build", "node_modules"]);
  const walk = (dir: string, depth: number) => {
    if (depth > 9) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (skip.has(entry.name)) continue;
      const next = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(next, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(".swift")) {
        files.push(next);
      }
    }
  };
  walk(startRoot, 0);
  return files;
}

function resolveSwiftSourceFile(root: string, sourceFile?: string | null): string | null {
  const raw = sourceFile?.trim();
  if (!raw) return null;
  const candidates = [
    path.isAbsolute(raw) ? raw : path.join(root, raw),
    path.join(root, "apps", "ios", raw),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return path.resolve(candidate);
  }
  const normalized = raw.replace(/\\/g, "/");
  return collectSwiftFiles(root).find((filePath) => {
    const relativeRoot = relativeToRoot(root, filePath).replace(/\\/g, "/");
    const relativeIos = path.relative(path.join(root, "apps", "ios"), filePath).replace(/\\/g, "/");
    return relativeRoot.endsWith(normalized)
      || relativeIos.endsWith(normalized)
      || path.basename(filePath) === path.basename(normalized);
  }) ?? null;
}

function resolveIosProjectDir(root: string): string {
  const projectPath = path.join(root, ADE_IOS_PROJECT);
  return fs.existsSync(projectPath) ? path.dirname(projectPath) : root;
}

function sourceFilePathForXcode(projectRoot: string, absoluteSourceFile: string): string {
  const iosProjectDir = resolveIosProjectDir(projectRoot);
  const relativeToProject = path.relative(iosProjectDir, absoluteSourceFile);
  if (relativeToProject && !relativeToProject.startsWith("..") && !path.isAbsolute(relativeToProject)) {
    return relativeToProject;
  }
  return relativeToRoot(projectRoot, absoluteSourceFile);
}

export function parseXcodePreviewWindows(raw: string, projectRoot: string): IosSimulatorPreviewWindow[] {
  const windows: IosSimulatorPreviewWindow[] = [];
  const seen = new Set<string>();
  const lines = raw.split(/\r?\n/).filter((line) => line.trim().length);
  const addWindow = (tabIdentifier: string, line: string) => {
    if (!tabIdentifier || seen.has(tabIdentifier)) return;
    seen.add(tabIdentifier);
    const workspacePath = /workspacePath\s*:\s*([^,\n]+)/i.exec(line)?.[1]?.trim()
      ?? /((?:\/[^,\n\t]+?)(?:\.xcworkspace|\.xcodeproj|\/apps\/ios|\/[^,\n\t]+ADE[^,\n\t]*))/i.exec(line)?.[1]?.trim()
      ?? null;
    const title = /(?:title|name|window|workspace)\s*[:=]\s*"?([^,"\n]+)"?/i.exec(line)?.[1]?.trim() ?? null;
    windows.push({
      tabIdentifier,
      title,
      workspacePath,
      raw: line.trim(),
    });
  };

  for (const line of lines) {
    const tabMatch = /tabIdentifier\s*:\s*([^,\s\n]+)/i.exec(line);
    if (tabMatch?.[1]) addWindow(tabMatch[1].trim(), line);
  }

  const uuidPattern = /[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}/g;
  const fullTextMatches = [...raw.matchAll(uuidPattern)];
  const sourceLines = lines.length ? lines : [raw];
  for (const match of fullTextMatches) {
    const tabIdentifier = match[0];
    const line = sourceLines.find((candidate) => candidate.includes(tabIdentifier)) ?? raw.slice(Math.max(0, match.index - 240), Math.min(raw.length, match.index + 420));
    addWindow(tabIdentifier, line);
  }
  if (!windows.length && raw.trim()) {
    windows.push({
      tabIdentifier: "",
      title: null,
      workspacePath: raw.includes(projectRoot) ? projectRoot : null,
      raw: raw.trim(),
    });
  }
  return windows;
}

function parseSwiftPreviewDefinitions(text: string): SwiftPreviewDefinition[] {
  const definitions: SwiftPreviewDefinition[] = [];
  const lineForPosition = (position: number) => text.slice(0, position).split(/\r?\n/).length;
  const macroPattern = /#Preview(?:\s*\(\s*"((?:\\.|[^"\\])+)")?/g;
  let macroMatch: RegExpExecArray | null;
  while ((macroMatch = macroPattern.exec(text)) !== null) {
    const title = macroMatch[1]?.replace(/\\"/g, "\"").replace(/\\\\/g, "\\").trim();
    definitions.push({
      title: title?.length ? title : `Preview ${definitions.length + 1}`,
      line: lineForPosition(macroMatch.index),
      index: 0,
      kind: "preview-macro",
      position: macroMatch.index,
    });
  }
  const providerPattern = /struct\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*PreviewProvider\b/g;
  let providerMatch: RegExpExecArray | null;
  while ((providerMatch = providerPattern.exec(text)) !== null) {
    definitions.push({
      title: providerMatch[1] ?? `PreviewProvider ${definitions.length + 1}`,
      line: lineForPosition(providerMatch.index),
      index: 0,
      kind: "preview-provider",
      position: providerMatch.index,
    });
  }
  return definitions
    .sort((a, b) => a.position - b.position)
    .map((definition, index) => ({ ...definition, index }));
}

function previewProximity(projectRoot: string, previewFile: string, selectedFile: string | null): IosSimulatorPreviewTarget["proximity"] {
  if (!selectedFile) return "project";
  if (path.resolve(previewFile) === path.resolve(selectedFile)) return "selected-file";
  const selectedDir = path.dirname(selectedFile);
  const previewDir = path.dirname(previewFile);
  const selectedFeature = path.relative(path.join(projectRoot, "apps", "ios", "ADE", "Views"), selectedDir).split(path.sep)[0];
  const previewFeature = path.relative(path.join(projectRoot, "apps", "ios", "ADE", "Views"), previewDir).split(path.sep)[0];
  if (selectedDir === previewDir || (selectedFeature && selectedFeature === previewFeature)) return "feature-file";
  return "project";
}

function humanizeSwiftName(name: string): string {
  const spaced = name
    .replace(/(?:View|Screen|Controller|Coordinator)$/u, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim();
  return spaced || name;
}

function titleCaseWords(value: string): string {
  return value
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

function previewSearchText(value: string | null | undefined): string {
  return value?.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() ?? "";
}

function previewContextTerms(args: Pick<IosSimulatorListPreviewsArgs, "elementLabel" | "componentId">): string[] {
  const values = [
    args.elementLabel,
    args.componentId?.split(/[\\/]/).filter(Boolean).pop(),
  ];
  return Array.from(new Set(values.map(previewSearchText).filter((term) => term.length >= 3)));
}

function previewSuggestionForSource(
  projectRoot: string,
  selectedFile: string | null,
  args: Pick<IosSimulatorListPreviewsArgs, "elementLabel" | "componentId">,
): Pick<IosSimulatorPreviewMatch, "suggestedTitle" | "suggestedSourceFile" | "suggestedSourceFilePath"> {
  if (!selectedFile) {
    return {
      suggestedTitle: null,
      suggestedSourceFile: null,
      suggestedSourceFilePath: null,
    };
  }
  const rawIdentity = args.elementLabel?.trim()
    || args.componentId?.split(/[\\/]/).filter(Boolean).pop()?.trim()
    || humanizeSwiftName(path.basename(selectedFile, ".swift"));
  const title = `${titleCaseWords(humanizeSwiftName(rawIdentity))} Preview`;
  const selectedDir = path.dirname(selectedFile);
  const selectedBase = path.basename(selectedFile, ".swift").replace(/View$/u, "");
  const suggestedFile = path.join(selectedDir, `${selectedBase}Previews.swift`);
  return {
    suggestedTitle: title,
    suggestedSourceFile: relativeToRoot(projectRoot, suggestedFile),
    suggestedSourceFilePath: sourceFilePathForXcode(projectRoot, suggestedFile),
  };
}

const SWIFT_STRING_LABEL = /\b(?:Label|Text)\s*\(\s*"((?:\\.|[^"\\])+)"/;
const SWIFT_TAB_CALL = /\bTab\s*\(\s*"((?:\\.|[^"\\])+)"/;
const SWIFT_TAB_VIEW = /\bTabView\s*[({]/;

function unescapeSwiftString(raw: string): string {
  return raw.replace(/\\"/g, "\"").replace(/\\\\/g, "\\").trim();
}

/**
 * The tabs each SwiftUI `TabView` in the lane declares, one group per
 * `TabView`, so a label is never borrowed from an unrelated file or another
 * tab view. Two spellings: `.tabItem { Label("Library", …) }` (the label is
 * read inside the `.tabItem` closure, never from the tab's content before it,
 * which named a tab "Settings page" after its `Text`) and iOS 18's
 * `Tab("Search", systemImage: …, role: .search)`.
 */
function inferSwiftUITabGroups(projectRoot: string | null | undefined): InferredSwiftUITabGroup[] {
  if (!projectRoot) return [];
  const root = path.resolve(projectRoot);
  if (!fs.existsSync(root)) return [];
  const groups: InferredSwiftUITabGroup[] = [];
  for (const filePath of collectSwiftFiles(root)) {
    let text = "";
    try {
      text = fs.readFileSync(filePath, "utf8");
    } catch {
      continue;
    }
    if (!text.includes(".tabItem") && !SWIFT_TAB_CALL.test(text)) continue;
    const sourceFile = relativeToRoot(root, filePath);
    const lines = text.split(/\r?\n/);
    // Keyed by the line of the `TabView` the tab sits under (-1: none seen).
    const byTabView = new Map<number, InferredSwiftUITabGroup>();
    const seenByTabView = new Map<number, Set<string>>();
    let tabViewLine = -1;
    const add = (label: string, line: number, searchRole: boolean) => {
      const seen = seenByTabView.get(tabViewLine) ?? new Set<string>();
      seenByTabView.set(tabViewLine, seen);
      if (!label || seen.has(label.toLowerCase())) return;
      seen.add(label.toLowerCase());
      let group = byTabView.get(tabViewLine);
      if (!group) {
        group = { sourceFile, items: [] };
        byTabView.set(tabViewLine, group);
      }
      group.items.push({
        label,
        sourceFile,
        sourceLine: line + 1,
        snippet: readSourceSnippet(root, sourceFile, line + 1),
        searchRole,
      });
    };
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? "";
      if (SWIFT_TAB_VIEW.test(line)) tabViewLine = index;
      const tabCall = SWIFT_TAB_CALL.exec(line);
      if (tabCall?.[1]) {
        add(unescapeSwiftString(tabCall[1]), index, /role\s*:\s*\.search\b/.test(line));
        continue;
      }
      const tabItemAt = line.indexOf(".tabItem");
      if (tabItemAt < 0) continue;
      const searchEnd = Math.min(lines.length, index + 10);
      for (let cursor = index; cursor < searchEnd; cursor += 1) {
        const candidate = cursor === index ? line.slice(tabItemAt) : (lines[cursor] ?? "");
        // A second `.tabItem` before a label: this one had none.
        if (cursor > index && candidate.includes(".tabItem")) break;
        const match = SWIFT_STRING_LABEL.exec(candidate);
        if (!match?.[1]) continue;
        add(unescapeSwiftString(match[1]), cursor, false);
        break;
      }
    }
    for (const group of byTabView.values()) {
      if (group.items.length) groups.push({ ...group, items: group.items.slice(0, 12) });
    }
  }
  return groups;
}

function sourceTermsForElement(element: IosScreenElement): string[] {
  const raw = [
    element.label,
    element.identifier,
    element.value,
    element.componentId,
  ];
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const value of raw) {
    const normalized = value?.trim();
    if (!normalized || normalized.length < 2 || seen.has(normalized.toLowerCase())) continue;
    const candidates = [
      normalized,
      ...normalized
        .split(/\s+[·•|]\s+|[,;:]/)
        .map((part) => part.trim())
        .filter((part) => part.length >= 3),
    ];
    for (const candidate of candidates) {
      const key = candidate.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      terms.push(candidate);
    }
  }
  return terms;
}

function swiftUiLiteralReason(trimmedLine: string, quoted: string): { reason: string; confidence: IosSourceMatch["confidence"] } | null {
  if (trimmedLine.startsWith("//") || trimmedLine.startsWith("///") || trimmedLine.startsWith("*")) return null;
  if (/^(?:(?:private|fileprivate|internal|public|static)\s+)*(?:let|var)\s+/.test(trimmedLine)) return null;
  const escaped = escapeRegExp(quoted);
  const modifier = (name: string) => (
    new RegExp(`\\.${name}\\s*\\([^\\n]*${escaped}`).test(trimmedLine)
    || new RegExp(`\\.${name}\\s*\\(\\s*Text\\s*\\(\\s*${escaped}`).test(trimmedLine)
  );
  const call = (name: string) => new RegExp(`\\b${name}\\s*\\(\\s*(?:verbatim:\\s*)?${escaped}`).test(trimmedLine);
  if (trimmedLine.includes(quoted)) {
    if (modifier("accessibilityLabel")) return { reason: `accessibilityLabel(${quoted})`, confidence: "exact" };
    if (modifier("accessibilityIdentifier")) return { reason: `accessibilityIdentifier(${quoted})`, confidence: "exact" };
    if (modifier("accessibilityValue")) return { reason: `accessibilityValue(${quoted})`, confidence: "exact" };
    if (modifier("accessibilityHint")) return { reason: `accessibilityHint(${quoted})`, confidence: "exact" };
    if (modifier("navigationTitle")) return { reason: `navigationTitle(${quoted})`, confidence: "exact" };
    for (const name of ["Text", "Button", "Label", "NavigationLink", "Toggle", "Picker", "Menu", "Section"]) {
      if (call(name)) return { reason: `${name}(${quoted})`, confidence: "exact" };
    }
    if (new RegExp(`\\bImage\\s*\\(\\s*systemName:\\s*${escaped}`).test(trimmedLine)) {
      return { reason: `Image(systemName: ${quoted})`, confidence: "exact" };
    }
  }
  return null;
}

function quotedSwiftStrings(line: string): string[] {
  const out: string[] = [];
  const pattern = /"((?:\\.|[^"\\])*)"/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(line)) !== null) {
    out.push(match[1]?.replace(/\\"/g, "\"").replace(/\\\\/g, "\\") ?? "");
  }
  return out;
}

function swiftUiTermReason(trimmedLine: string, term: string): { reason: string; confidence: IosSourceMatch["confidence"] } | null {
  const exact = swiftUiLiteralReason(trimmedLine, quotedSwiftLiteral(term));
  if (exact) return exact;
  if (trimmedLine.startsWith("//") || trimmedLine.startsWith("///") || trimmedLine.startsWith("*")) return null;
  if (/^(?:(?:private|fileprivate|internal|public|static)\s+)*(?:let|var)\s+/.test(trimmedLine)) return null;
  const quoted = quotedSwiftStrings(trimmedLine);
  const lowerTerm = term.toLowerCase();
  const matchedLiteral = quoted.find((value) => value.toLowerCase().includes(lowerTerm));
  if (!matchedLiteral) return null;

  const quotedMatch = quotedSwiftLiteral(matchedLiteral);
  const construct = (name: string) => new RegExp(`\\.${name}\\s*\\(|\\b${name}\\s*\\(`).test(trimmedLine);
  if (construct("accessibilityLabel")) return { reason: `accessibilityLabel contains ${quotedSwiftLiteral(term)} in ${quotedMatch}`, confidence: "candidate" };
  if (construct("accessibilityIdentifier")) return { reason: `accessibilityIdentifier contains ${quotedSwiftLiteral(term)} in ${quotedMatch}`, confidence: "candidate" };
  if (construct("accessibilityValue")) return { reason: `accessibilityValue contains ${quotedSwiftLiteral(term)} in ${quotedMatch}`, confidence: "candidate" };
  if (construct("accessibilityHint")) return { reason: `accessibilityHint contains ${quotedSwiftLiteral(term)} in ${quotedMatch}`, confidence: "candidate" };
  if (construct("navigationTitle")) return { reason: `navigationTitle contains ${quotedSwiftLiteral(term)} in ${quotedMatch}`, confidence: "candidate" };
  for (const name of ["Text", "Button", "Label", "NavigationLink", "Toggle", "Picker", "Menu", "Section"]) {
    if (construct(name)) return { reason: `${name} contains ${quotedSwiftLiteral(term)} in ${quotedMatch}`, confidence: "candidate" };
  }
  return null;
}

function isTrustedSourceMatch(match: IosSourceMatch): boolean {
  return match.confidence === "exact" && !match.reason.startsWith("contains");
}

function findSourceMatchesForElement(projectRoot: string | null | undefined, element: IosScreenElement): IosSourceMatch[] {
  if (!projectRoot) return [];
  const root = path.resolve(projectRoot);
  if (!fs.existsSync(root)) return [];
  const terms = sourceTermsForElement(element);
  if (!terms.length) return [];
  const matches: IosSourceMatch[] = [];
  for (const filePath of collectSwiftFiles(root)) {
    let text = "";
    try {
      text = fs.readFileSync(filePath, "utf8");
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);
    for (const term of terms) {
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] ?? "";
        // Both ways `swiftUiTermReason` can match need a quoted literal on the
        // line, so a quote-free line cannot produce one.
        if (!line.includes("\"")) continue;
        const trimmed = line.trim();
        const match = swiftUiTermReason(trimmed, term);
        if (!match) continue;
        const relativeFile = relativeToRoot(root, filePath);
        matches.push({
          sourceFile: relativeFile,
          sourceLine: index + 1,
          confidence: match.confidence,
          reason: match.reason,
          snippet: null,
        });
      }
    }
  }
  const score = (match: IosSourceMatch): number => {
    let value = match.confidence === "exact" ? 100 : 40;
    if (match.reason.startsWith("accessibilityLabel")) value += 40;
    if (match.reason.startsWith("accessibilityIdentifier")) value += 35;
    if (match.reason.startsWith("Button")) value += 25;
    if (match.reason.startsWith("Label")) value += 20;
    if (match.reason.startsWith("Text")) value += 15;
    if (/\/Views\//.test(match.sourceFile)) value += 10;
    return value;
  };
  const deduped = new Map<string, IosSourceMatch>();
  for (const match of matches) {
    const key = `${match.sourceFile}:${match.sourceLine}:${match.reason}`;
    if (!deduped.has(key)) deduped.set(key, match);
  }
  // Snippets re-read the file, so only the matches we return get one.
  return Array.from(deduped.values())
    .sort((a, b) => score(b) - score(a) || a.sourceFile.localeCompare(b.sourceFile) || a.sourceLine - b.sourceLine)
    .slice(0, 5)
    .map((match) => ({ ...match, snippet: readSourceSnippet(root, match.sourceFile, match.sourceLine) }));
}

function rounded(value: number): number {
  return Math.round(value * 100) / 100;
}

function roundFrame(frame: IosInspectableFrame | null | undefined): IosInspectableFrame | null {
  if (!frame) return null;
  return {
    x: rounded(frame.x),
    y: rounded(frame.y),
    width: rounded(frame.width),
    height: rounded(frame.height),
  };
}

function frameCenter(frame: IosInspectableFrame): { x: number; y: number } {
  return {
    x: frame.x + (frame.width / 2),
    y: frame.y + (frame.height / 2),
  };
}

function frameContainsFrame(outer: IosInspectableFrame, inner: IosInspectableFrame): boolean {
  return (
    inner.x >= outer.x
    && inner.y >= outer.y
    && inner.x + inner.width <= outer.x + outer.width
    && inner.y + inner.height <= outer.y + outer.height
  );
}

function frameIntersectionArea(a: IosInspectableFrame, b: IosInspectableFrame): number {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  return Math.max(0, right - left) * Math.max(0, bottom - top);
}

function frameDistance(a: IosInspectableFrame, b: IosInspectableFrame): number {
  const centerA = frameCenter(a);
  const centerB = frameCenter(b);
  return Math.hypot(centerA.x - centerB.x, centerA.y - centerB.y);
}

function compactScreenElement(element: IosScreenElement): Record<string, unknown> {
  return {
    id: element.id,
    source: element.source,
    layer: element.layer,
    label: element.label,
    value: element.value,
    role: element.role,
    elementType: element.elementType,
    identifier: element.identifier,
    componentId: element.componentId,
    sourceFile: element.sourceFile,
    sourceLine: element.sourceLine,
    frame: roundFrame(element.frame),
    screenshotFrame: roundFrame(element.pixelFrame),
  };
}

function nearbyScreenElements(snapshot: IosScreenSnapshot, selected: IosScreenElement, limit = 12): Array<Record<string, unknown>> {
  const selectedFrame = selected.pixelFrame;
  const relationFor = (otherFrame: IosInspectableFrame, intersection: number): string => {
    if (frameContainsFrame(otherFrame, selectedFrame)) return "ancestor-or-container";
    if (frameContainsFrame(selectedFrame, otherFrame)) return "descendant";
    if (intersection > 0) return "overlapping";
    return "nearby";
  };
  const relationBoostFor = (relation: string): number => {
    if (relation === "ancestor-or-container" || relation === "descendant") return -120;
    if (relation === "overlapping") return -80;
    return 0;
  };
  return snapshot.elements
    .filter((element) => element.id !== selected.id)
    .filter((element) => element.pixelFrame.width > 0 && element.pixelFrame.height > 0)
    .map((element) => {
      const intersection = frameIntersectionArea(selectedFrame, element.pixelFrame);
      const relation = relationFor(element.pixelFrame, intersection);
      const distance = frameDistance(selectedFrame, element.pixelFrame);
      const sameSourceBoost = element.source === selected.source ? 0 : 20;
      return {
        element,
        distance,
        relation,
        score: distance + sameSourceBoost + relationBoostFor(relation),
      };
    })
    .sort((a, b) => a.score - b.score)
    .slice(0, limit)
    .map(({ element, distance, relation }) => ({
      ...compactScreenElement(element),
      relation,
      distancePx: Math.round(distance),
    }));
}

function screenPacket(snapshot: IosScreenSnapshot): Record<string, unknown> {
  return {
    deviceUdid: snapshot.deviceUdid,
    capturedAt: snapshot.capturedAt,
    screenWidth: snapshot.screen.width,
    screenHeight: snapshot.screen.height,
    screenScale: snapshot.screen.scale,
    screenshotWidth: snapshot.screenshot?.width ?? null,
    screenshotHeight: snapshot.screenshot?.height ?? null,
  };
}


function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}


function normalizeLaunchMode(mode: unknown): "snapshot" | "live" {
  if (mode == null) return "snapshot";
  if (mode === "snapshot" || mode === "live") return mode;
  throw new Error("iOS Simulator launch mode must be `snapshot` or `live`.");
}

function normalizeLaunchEnvironment(value: unknown): Record<string, string> {
  if (value == null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("iOS Simulator launch environment must be an object.");
  }
  const entries = Object.entries(value as Record<string, unknown>);
  const normalized: Record<string, string> = {};
  for (const [key, rawValue] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`Invalid iOS Simulator launch environment key: ${key}`);
    }
    if (rawValue == null) continue;
    normalized[key] = String(rawValue);
  }
  return normalized;
}


function normalizeCoordinate(value: unknown, label: string): number {
  const coordinate = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(coordinate) || coordinate < 0) {
    throw new Error(`${label} must be a non-negative number.`);
  }
  return coordinate;
}

function normalizeFrame(value: Partial<IosInspectableElement["frame"]> | undefined): IosInspectableElement["frame"] | null {
  if (!value) return null;
  const x = Number(value.x);
  const y = Number(value.y);
  const width = Number(value.width);
  const height = Number(value.height);
  if (![x, y, width, height].every(Number.isFinite)) return null;
  return { x, y, width, height };
}

function readString(record: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" || typeof value === "boolean") return String(value);
  }
  return null;
}

function cleanClaimId(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function readNumber(record: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const value = record[key];
    const number = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
    if (Number.isFinite(number)) return number;
  }
  return null;
}

function normalizeAnyFrame(value: unknown): IosInspectableFrame | null {
  if (!isRecord(value)) return null;
  const direct = normalizeFrame(value);
  if (direct) return direct;
  const origin = isRecord(value.origin) ? value.origin : null;
  const size = isRecord(value.size) ? value.size : null;
  if (!origin || !size) return null;
  const x = readNumber(origin, ["x"]);
  const y = readNumber(origin, ["y"]);
  const width = readNumber(size, ["width", "w"]);
  const height = readNumber(size, ["height", "h"]);
  if ([x, y, width, height].every((number) => number != null)) {
    return { x: x ?? 0, y: y ?? 0, width: width ?? 0, height: height ?? 0 };
  }
  return null;
}

function containsPoint(frame: IosInspectableElement["pixelFrame"] | IosScreenElement["pixelFrame"], x: number, y: number): boolean {
  return (
    x >= frame.x
    && y >= frame.y
    && x <= frame.x + frame.width
    && y <= frame.y + frame.height
  );
}

function hasSelectableIdentity(element: IosScreenElement): boolean {
  return Boolean(
    element.sourceFile
    || element.componentId
    || element.identifier
    || element.label
    || element.value,
  );
}

function findSmallestScreenElementAt(elements: IosScreenElement[], x: number, y: number): IosScreenElement | null {
  const hits = elements.filter((element) => containsPoint(element.pixelFrame, x, y));
  const byArea = (a: IosScreenElement, b: IosScreenElement) => {
    const areaA = a.pixelFrame.width * a.pixelFrame.height;
    const areaB = b.pixelFrame.width * b.pixelFrame.height;
    if (areaA !== areaB) return areaA - areaB;
    return (a.label ?? a.componentId ?? a.id).localeCompare(b.label ?? b.componentId ?? b.id);
  };
  const describedHits = hits.filter(hasSelectableIdentity);
  const inspectorHits = describedHits.filter((element) => element.source === "ade-inspector").sort(byArea);
  if (inspectorHits.length) return inspectorHits[0] ?? null;
  if (describedHits.length) return describedHits.sort(byArea)[0] ?? null;
  return hits.sort(byArea)[0] ?? null;
}

function inspectorElementToScreenElement(element: IosInspectableElement): IosScreenElement {
  return {
    id: `ade-inspector:${element.id}`,
    source: "ade-inspector",
    layer: "app",
    label: typeof element.metadata.label === "string" ? element.metadata.label : element.componentId,
    value: typeof element.metadata.value === "string" ? element.metadata.value : null,
    role: typeof element.metadata.role === "string" ? element.metadata.role : null,
    elementType: typeof element.metadata.elementType === "string" ? element.metadata.elementType : null,
    identifier: element.accessibilityIdentifier ?? element.componentId,
    frame: element.frame,
    pixelFrame: element.pixelFrame,
    componentId: element.componentId,
    sourceFile: element.sourceFile,
    sourceLine: element.sourceLine,
    metadata: {
      ...element.metadata,
      inspectorElementId: element.id,
    },
  };
}

function accessibilityElementSignature(element: IosScreenElement): string {
  const frame = element.pixelFrame;
  const label = element.label ?? "";
  const identifier = element.identifier ?? "";
  return [
    Math.round(frame.x),
    Math.round(frame.y),
    Math.round(frame.width),
    Math.round(frame.height),
    identifier || label || element.role || element.elementType || "",
  ].join(":");
}

/** A number written as text that is not a number at all ("nan", "inf"). */
const NON_FINITE_VALUE = /^[+-]?(?:nan|inf(?:inity)?)$/i;

/**
 * An element's value as a person would read it. The app's own description
 * ("0:29 of 0:49", "50%") comes first: a SwiftUI adjustable element's raw
 * value is a number, NaN when the app set only a description, which read as
 * "nan". A value that is not a finite number is no value (an older helper
 * still writes "nan").
 */
function accessibilityValueOf(record: Record<string, unknown>): string | null {
  const value = readString(record, ["value", "AXValueDescription", "placeholderValue", "placeholder", "text", "AXValue"]);
  return value !== null && NON_FINITE_VALUE.test(value) ? null : value;
}

function collectAccessibilityElements(raw: unknown): IosScreenElement[] {
  const elements: IosScreenElement[] = [];
  const webViewPaths: string[] = [];
  const visit = (value: unknown, indexPath: number[]) => {
    if (Array.isArray(value)) {
      value.forEach((child, index) => visit(child, [...indexPath, index]));
      return;
    }
    if (!isRecord(value)) return;
    const pathId = `accessibility:${indexPath.join(".")}`;
    const role = readString(value, ["role", "traits", "class", "type", "role_description"]);
    const elementType = readString(value, ["type", "className", "class"]);
    const isWebView = /webview|webarea|axwebarea/iu.test(`${role ?? ""} ${elementType ?? ""}`);
    if (isWebView) webViewPaths.push(pathId);
    const frame = normalizeAnyFrame(value.frame)
      ?? normalizeAnyFrame(value.rect)
      ?? normalizeAnyFrame(value.bounds);
    if (frame && frame.width > 0 && frame.height > 0) {
      const label = readString(value, ["label", "name", "title", "text", "accessibilityLabel", "AXLabel", "AXTitle"]);
      const identifier = readString(value, ["identifier", "accessibilityIdentifier", "id", "AXIdentifier", "AXUniqueId"]);
      elements.push({
        id: pathId,
        source: "accessibility",
        layer: "accessibility",
        label,
        value: accessibilityValueOf(value),
        role,
        elementType,
        identifier,
        frame,
        pixelFrame: frame,
        componentId: null,
        sourceFile: null,
        sourceLine: null,
        metadata: value,
      });
    }
    for (const key of ["children", "subviews", "elements"]) {
      const child = value[key];
      if (child != null) visit(child, [...indexPath, elements.length]);
    }
  };
  visit(raw, []);
  // iOS WebKit frequently reports `focused`/`AXFocused: true` on every element
  // inside a WKWebView simultaneously (e2e #2331). When multiple elements
  // report focused inside a WebView, keep focus only on the deepest editable
  // leaf (or drop spurious focus flags when none is an input).
  const isFocusedMeta = (el: IosScreenElement): boolean => {
    const m = el.metadata;
    return Boolean(m && (m.focused === true || m.AXFocused === true));
  };
  const focusedElements = elements.filter(isFocusedMeta);
  if (focusedElements.length > 1) {
    const inWeb = (el: IosScreenElement): boolean =>
      webViewPaths.length === 0
      || webViewPaths.some((prefix) => el.id === prefix || el.id.startsWith(`${prefix}.`));
    const webFocused = focusedElements.filter(inWeb);
    if (webFocused.length > 1) {
      const isEditable = (el: IosScreenElement): boolean =>
        /textfield|securetextfield|textarea|searchfield|textbox|textinput/iu.test(`${el.role ?? ""} ${el.elementType ?? ""}`);
      const editableCandidates = webFocused.filter(isEditable);
      const winner = editableCandidates.length > 0
        ? editableCandidates.reduce((best, cur) => (cur.id.length >= best.id.length ? cur : best))
        : null;
      for (const el of webFocused) {
        if (el === winner || !el.metadata) continue;
        el.metadata = {
          ...el.metadata,
          ...(el.metadata.focused === true ? { focused: false } : {}),
          ...(el.metadata.AXFocused === true ? { AXFocused: false } : {}),
        };
      }
    }
  }
  return elements;
}

function inferAccessibilityScale(
  elements: IosScreenElement[],
  shot: Pick<IosSimulatorScreenshot, "width" | "height">,
): number | null {
  const width = shot.width ?? 0;
  const height = shot.height ?? 0;
  if (!elements.length || width <= 0 || height <= 0) return null;

  const logicalWidth = elements.reduce((max, element) => Math.max(max, element.frame.x + element.frame.width), 0);
  const logicalHeight = elements.reduce((max, element) => Math.max(max, element.frame.y + element.frame.height), 0);
  const candidates = [1, 2, 3, 4];
  const usableRatios = [
    logicalWidth > 0 ? width / logicalWidth : null,
    logicalHeight > 0 ? height / logicalHeight : null,
  ].filter((ratio): ratio is number => Boolean(ratio && Number.isFinite(ratio) && ratio > 0));
  if (!usableRatios.length) return null;

  const averageRatio = usableRatios.reduce((sum, ratio) => sum + ratio, 0) / usableRatios.length;
  const nearestDeviceScale = candidates
    .map((scale) => ({ scale, distance: Math.abs(scale - averageRatio) }))
    .sort((a, b) => a.distance - b.distance)[0];

  if (nearestDeviceScale && nearestDeviceScale.distance <= 0.65) {
    return nearestDeviceScale.scale;
  }
  return usableRatios[0] ?? null;
}

/**
 * The screenshot's scale from the helper's own point size for the screen on
 * show (the live stream's transport), when the two describe the same picture:
 * both axes give the same ratio. That is the plane `tap` maps into, so the
 * snapshot's `screen` then agrees with it. The element-frame guess picked @2x
 * for the Duo's inner panel, which is @3x.
 */
function measuredScreenshotScale(
  shot: Pick<IosSimulatorScreenshot, "width" | "height">,
  pointSize: { width: number; height: number } | null,
): number | null {
  const width = shot.width ?? 0;
  const height = shot.height ?? 0;
  if (!pointSize || pointSize.width <= 0 || pointSize.height <= 0 || width <= 0 || height <= 0) return null;
  // The framebuffer can stay portrait when simctl rotates the captured PNG.
  // Align the two axes, then verify both agree before trusting the stream.
  const rotated = (width > height) !== (pointSize.width > pointSize.height);
  const across = width / (rotated ? pointSize.height : pointSize.width);
  const down = height / (rotated ? pointSize.width : pointSize.height);
  if (!Number.isFinite(across) || across <= 0 || Math.abs(across - down) / across > 0.02) return null;
  return across;
}

function scaleAccessibilityElementsToScreenshot(
  elements: IosScreenElement[],
  shot: Pick<IosSimulatorScreenshot, "width" | "height">,
  pointSize: { width: number; height: number } | null = null,
  deviceScale: number | null = null,
): { elements: IosScreenElement[]; screen: IosInspectableScreen | null } {
  const width = shot.width ?? 0;
  const height = shot.height ?? 0;
  if (!elements.length || width <= 0 || height <= 0) {
    return { elements, screen: null };
  }
  // The stream's point size first, then the device type's own scale (a
  // screenshot is in the device's native pixels), and the guess from the
  // element frames only when neither is known.
  const scale = measuredScreenshotScale(shot, pointSize)
    ?? deviceScale
    ?? inferAccessibilityScale(elements, shot);
  if (!scale || !Number.isFinite(scale) || scale <= 0) {
    return { elements, screen: null };
  }
  const nextElements = elements.map((element) => ({
    ...element,
    pixelFrame: {
      x: element.frame.x * scale,
      y: element.frame.y * scale,
      width: element.frame.width * scale,
      height: element.frame.height * scale,
    },
  }));
  return {
    elements: nextElements,
    screen: {
      width: width / scale,
      height: height / scale,
      scale,
    },
  };
}

function mergeScreenElements(inspectorElements: IosScreenElement[], accessibilityElements: IosScreenElement[]): IosScreenElement[] {
  const merged = new Map<string, IosScreenElement>();
  for (const element of inspectorElements) {
    merged.set(accessibilityElementSignature(element), element);
  }
  for (const element of accessibilityElements) {
    const signature = accessibilityElementSignature(element);
    const existing = merged.get(signature);
    if (!existing) {
      merged.set(signature, element);
      continue;
    }
    merged.set(signature, {
      ...existing,
      label: existing.label ?? element.label,
      value: existing.value ?? element.value,
      role: existing.role ?? element.role,
      elementType: existing.elementType ?? element.elementType,
      identifier: existing.identifier ?? element.identifier,
      metadata: {
        ...existing.metadata,
        accessibility: element.metadata,
      },
    });
  }
  return Array.from(merged.values()).sort((a, b) => {
    if (a.source !== b.source) return a.source === "ade-inspector" ? -1 : 1;
    const areaA = a.pixelFrame.width * a.pixelFrame.height;
    const areaB = b.pixelFrame.width * b.pixelFrame.height;
    if (areaA !== areaB) return areaA - areaB;
    return (a.label ?? a.componentId ?? a.id).localeCompare(b.label ?? b.componentId ?? b.id);
  });
}

/** A tab bar ever shows at most this many tabs on an iPhone; more are behind "More". */
const MAX_COMPACT_TAB_SLOTS = 5;
/** The narrowest tab iOS draws; a bar too narrow for that many is minimised or not a bar. */
const MIN_TAB_SLOT_POINTS = 44;

function isTabBarElement(element: IosScreenElement): boolean {
  if (element.metadata?.synthetic === true) return false;
  const label = element.label?.toLowerCase() ?? "";
  const role = element.role?.toLowerCase() ?? "";
  const type = element.elementType?.toLowerCase() ?? "";
  return label === "tab bar" || (label.includes("tab") && (role.includes("group") || type.includes("group")));
}

function frameCenterInside(inner: IosInspectableFrame, outer: IosInspectableFrame): boolean {
  const x = inner.x + inner.width / 2;
  const y = inner.y + inner.height / 2;
  return x >= outer.x && x <= outer.x + outer.width && y >= outer.y && y <= outer.y + outer.height;
}

/** The tab items the accessibility tree itself shows inside a Tab Bar. */
function realTabItemsIn(bar: IosScreenElement, elements: IosScreenElement[]): IosScreenElement[] {
  const barArea = bar.frame.width * bar.frame.height;
  return elements.filter((element) => element !== bar
    && element.metadata?.synthetic !== true
    && Boolean(element.label?.trim())
    && element.frame.width > 0
    && element.frame.height > 0
    && element.frame.width * element.frame.height < barArea * 0.8
    && frameCenterInside(element.frame, bar.frame));
}

function tabLabelMatches(elementLabel: string, tabLabel: string): boolean {
  const left = elementLabel.trim().toLowerCase();
  const right = tabLabel.trim().toLowerCase();
  if (!right || !left.startsWith(right)) return false;
  return !/[\p{L}\p{N}]/u.test(left.charAt(right.length));
}

/**
 * SwiftUI tab items, from the source, matched to the Tab Bar on screen.
 *
 * When the bar exposes its own tab items (the usual case), nothing is
 * invented: each real item whose label a `TabView` declares gets that
 * declaration's file and line. Before this, ADE added equal slices of the bar
 * in source order next to the real items, so a tab label matched twice and a
 * tap could land on a slice that was not where the tab is drawn (ledger #4,
 * #35: a search-role tab is drawn last, out of source order).
 *
 * Only when the bar exposes no items at all are slices made, and only when
 * they can be right: the labels come from one `TabView`, no tab has the
 * search role (drawn apart, so the slices would be out of order), there are
 * no more of them than an iPhone bar shows, and each slice is at least a
 * tab's width (a minimised bar is narrower). The slices say they are
 * inferred (`metadata.synthetic`), sort after every element read from the
 * screen, and `tap-element` refuses one (it names the point to tap instead).
 *
 * The lane's sources are read only when the screen has a Tab Bar.
 */
function applySwiftUITabBarSource(projectRoot: string | null | undefined, elements: IosScreenElement[]): IosScreenElement[] {
  const tabBars = elements.filter(isTabBarElement);
  if (!tabBars.length) return elements;
  const groups = inferSwiftUITabGroups(projectRoot);
  if (!groups.length) return elements;
  // A label names a source line only when one TabView declares it.
  const byLabel = new Map<string, InferredSwiftUITabItem | null>();
  for (const group of groups) {
    for (const item of group.items) {
      const key = item.label.toLowerCase();
      const known = byLabel.get(key);
      byLabel.set(key, known === undefined ? item : null);
    }
  }
  const sourced = new Map<IosScreenElement, InferredSwiftUITabItem>();
  const synthesized: IosScreenElement[] = [];
  for (const tabBar of tabBars) {
    if (tabBar.frame.width <= 0 || tabBar.pixelFrame.width <= 0) continue;
    const realItems = realTabItemsIn(tabBar, elements);
    if (realItems.length) {
      for (const element of realItems) {
        if (element.sourceFile) continue;
        const label = element.label ?? "";
        const item = byLabel.get(label.trim().toLowerCase())
          ?? [...byLabel.values()].find((candidate) => candidate && tabLabelMatches(label, candidate.label))
          ?? null;
        if (item) sourced.set(element, item);
      }
      continue;
    }
    if (groups.length !== 1) continue;
    const tabs = groups[0]!.items;
    if (tabs.length < 2 || tabs.some((tab) => tab.searchRole)) continue;
    const maxSlots = tabBar.frame.width >= 600 ? Math.floor(tabBar.frame.width / 80) : MAX_COMPACT_TAB_SLOTS;
    if (tabs.length > maxSlots) continue;
    const frameWidth = tabBar.frame.width / tabs.length;
    if (frameWidth < MIN_TAB_SLOT_POINTS) continue;
    const pixelWidth = tabBar.pixelFrame.width / tabs.length;
    tabs.forEach((tab, index) => {
      synthesized.push({
        id: `accessibility:synthetic-tab:${tab.label}:${index}`,
        source: "accessibility",
        layer: "accessibility",
        label: tab.label,
        value: null,
        role: "Button",
        elementType: "TabItem",
        identifier: null,
        frame: {
          x: tabBar.frame.x + (frameWidth * index),
          y: tabBar.frame.y,
          width: frameWidth,
          height: tabBar.frame.height,
        },
        pixelFrame: {
          x: tabBar.pixelFrame.x + (pixelWidth * index),
          y: tabBar.pixelFrame.y,
          width: pixelWidth,
          height: tabBar.pixelFrame.height,
        },
        componentId: `TabItem.${tab.label}`,
        sourceFile: tab.sourceFile,
        sourceLine: tab.sourceLine,
        metadata: {
          synthetic: true,
          inferred: `The Tab Bar exposed no tab items, so ${BRAND.NAME} placed this tab at an equal slice of the bar, in source order. Its frame is a guess.`,
          generatedFrom: "SwiftUI tab labels in source and the accessibility Tab Bar frame",
          tabBarElementId: tabBar.id,
          sourceSnippet: tab.snippet,
        },
      });
    });
  }
  if (!sourced.size && !synthesized.length) return elements;
  const enriched = sourced.size
    ? elements.map((element) => {
      const item = sourced.get(element);
      if (!item) return element;
      return {
        ...element,
        sourceFile: item.sourceFile,
        sourceLine: item.sourceLine,
        metadata: { ...element.metadata, sourceFrom: "SwiftUI tab label in source", sourceSnippet: item.snippet },
      };
    })
    : elements;
  // After every element read from the screen: a guess never outranks one.
  return synthesized.length ? [...enriched, ...synthesized] : enriched;
}

async function findAppBundles(root: string): Promise<string[]> {
  const found: string[] = [];
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 5) return;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const next = path.join(dir, entry.name);
      if (entry.isDirectory() && entry.name.endsWith(".app")) {
        found.push(next);
        continue;
      }
      // `Build` may be a link (`buildDataOverflow.ts`).
      if (entry.isDirectory() || (depth === 0 && entry.name === "Build" && entry.isSymbolicLink())) {
        await walk(next, depth + 1);
      }
    }
  }
  await walk(root, 0);
  return found;
}

async function findAppBundle(
  root: string,
  criteria: {
    bundleId?: string | null;
    scheme?: string | null;
    /**
     * Xcode product name produced by the app target ("MyApp" → "MyApp.app").
     * Preferred over `scheme` because schemes can build multiple `.app`
     * bundles or use a name that differs from the produced bundle.
     */
    productName?: string | null;
    appBundlePath?: string | null;
    /** Only a bundle that matches by id or name; never the first one found. */
    matchOnly?: boolean;
  },
): Promise<string | null> {
  if (criteria.appBundlePath && fs.existsSync(criteria.appBundlePath)) return criteria.appBundlePath;
  const appBundles = await findAppBundles(root);
  // productName is the most accurate hint (scheme name can drift from the
  // produced .app); fall back to scheme, then the well-known ADE.app name.
  const expectedNames = [
    criteria.productName ? `${criteria.productName}.app` : null,
    criteria.scheme ? `${criteria.scheme}.app` : null,
    "ADE.app",
  ].filter((value): value is string => Boolean(value));
  if (criteria.bundleId) {
    for (const appBundle of appBundles) {
      const bundleId = await readPlistValue(path.join(appBundle, "Info.plist"), "CFBundleIdentifier");
      if (bundleId === criteria.bundleId) return appBundle;
    }
  }
  for (const expectedName of expectedNames) {
    const match = appBundles.find((candidate) => path.basename(candidate) === expectedName);
    if (match) return match;
  }
  return criteria.matchOnly ? null : appBundles[0] ?? null;
}

function readApplicationTargets(projectPath: string): PbxApplicationTarget[] {
  const project = readXcodeProject(projectPath);
  return (project ? iphoneApplicationTargets(project) : [])
    .map((target) => ({ id: target.id, targetName: target.name, productName: target.productName }));
}

function parseXmlAttributes(raw: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  for (const match of raw.matchAll(/([A-Za-z_:][A-Za-z0-9_:.-]*)="([^"]*)"/g)) {
    attributes[match[1]] = match[2];
  }
  return attributes;
}

function readXcodeSchemeDefinitions(projectPath: string): XcodeSchemeDefinition[] {
  const schemeDirs = [
    path.join(projectPath, "xcshareddata", "xcschemes"),
  ];
  const xcuserdataDir = path.join(projectPath, "xcuserdata");
  try {
    for (const entry of fs.readdirSync(xcuserdataDir, { withFileTypes: true })) {
      if (entry.isDirectory()) schemeDirs.push(path.join(xcuserdataDir, entry.name, "xcschemes"));
    }
  } catch {
    // Shared schemes and target-name fallback cover normal projects.
  }

  const byName = new Map<string, XcodeSchemeDefinition>();
  for (const schemeDir of schemeDirs) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(schemeDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".xcscheme")) continue;
      const name = path.basename(entry.name, ".xcscheme");
      if (byName.has(name)) continue;
      const schemePath = path.join(schemeDir, entry.name);
      let text = "";
      try {
        text = fs.readFileSync(schemePath, "utf8");
      } catch {
        text = "";
      }
      const blueprintIdentifiers = new Set<string>();
      const blueprintNames = new Set<string>();
      const buildableNames = new Set<string>();
      for (const refMatch of text.matchAll(/<BuildableReference\b([^>]*)\/?>/g)) {
        const attrs = parseXmlAttributes(refMatch[1] ?? "");
        if (attrs.BlueprintIdentifier) blueprintIdentifiers.add(attrs.BlueprintIdentifier);
        if (attrs.BlueprintName) blueprintNames.add(attrs.BlueprintName);
        if (attrs.BuildableName) buildableNames.add(attrs.BuildableName);
      }
      byName.set(name, {
        name,
        blueprintIdentifiers: Array.from(blueprintIdentifiers),
        blueprintNames: Array.from(blueprintNames),
        buildableNames: Array.from(buildableNames),
      });
    }
  }
  return Array.from(byName.values());
}

function schemeMatchesApplicationTarget(scheme: XcodeSchemeDefinition, target: PbxApplicationTarget): boolean {
  if (scheme.blueprintIdentifiers.includes(target.id)) return true;
  if (scheme.blueprintNames.includes(target.targetName) || scheme.blueprintNames.includes(target.productName)) return true;
  if (scheme.buildableNames.includes(`${target.targetName}.app`) || scheme.buildableNames.includes(`${target.productName}.app`)) return true;
  return scheme.name === target.targetName || scheme.name === target.productName;
}

function schemesForApplicationTarget(projectPath: string, target: PbxApplicationTarget): string[] {
  const matchedSchemes = readXcodeSchemeDefinitions(projectPath)
    .filter((scheme) => schemeMatchesApplicationTarget(scheme, target))
    .map((scheme) => scheme.name);
  return matchedSchemes.length ? Array.from(new Set(matchedSchemes)) : [target.targetName];
}

async function discoverXcodeProjectPaths(projectRoot: string): Promise<string[]> {
  const projectPaths = new Set<string>();
  const addProjectPath = async (candidate: string) => {
    if (!candidate.endsWith(".xcodeproj")) return;
    try {
      const stat = await fs.promises.stat(candidate);
      if (!stat.isDirectory()) return;
      projectPaths.add(path.resolve(candidate));
    } catch {
      // Missing or unreadable projects are ignored during best-effort discovery.
    }
  };
  const scanDirectory = async (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    await Promise.all(entries.map((entry) => addProjectPath(path.join(dir, entry.name))));
  };

  await addProjectPath(path.join(projectRoot, ADE_IOS_PROJECT));
  await scanDirectory(projectRoot);
  // Each folder in the root too (`ios/`, `MyApp/`): the same folders XcodeGen
  // generates in (`xcodeGenFoldersToGenerate`), so a project it made there lists.
  let rootEntries: fs.Dirent[];
  try {
    rootEntries = await fs.promises.readdir(projectRoot, { withFileTypes: true });
  } catch {
    rootEntries = [];
  }
  await Promise.all(rootEntries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules" && !entry.name.endsWith(".xcodeproj"))
    .map((entry) => scanDirectory(path.join(projectRoot, entry.name))));

  const appsRoot = path.join(projectRoot, "apps");
  await scanDirectory(appsRoot);
  let appEntries: fs.Dirent[];
  try {
    appEntries = await fs.promises.readdir(appsRoot, { withFileTypes: true });
  } catch {
    appEntries = [];
  }
  await Promise.all(appEntries
    .filter((entry) => entry.isDirectory())
    .map((entry) => scanDirectory(path.join(appsRoot, entry.name))));

  return Array.from(projectPaths);
}

function targetPathWithinRoot(root: string, target: IosSimulatorLaunchTarget): boolean {
  if (target.kind === "project" && target.projectPath) {
    return isPathInside(path.resolve(root, target.projectPath), root);
  }
  if (target.kind === "built" && target.appBundlePath) {
    return isPathInside(path.resolve(root, target.appBundlePath), root);
  }
  return true;
}

function recoverStaleLaunchTarget(
  targetIdValue: string | null | undefined,
  targets: IosSimulatorLaunchTarget[],
  projectRoot: string,
): IosSimulatorLaunchTarget | null {
  const parts = decodeTargetId(targetIdValue);
  // Every recovery candidate must live under the resolved root. Recovering
  // across roots is how a lane launch ends up running the primary checkout.
  const inRoot = targets.filter((candidate) => targetPathWithinRoot(projectRoot, candidate));
  if (parts[0] === "project" && parts[1]) {
    const matches = inRoot.filter((candidate) => candidate.kind === "project" && candidate.projectPath === parts[1]);
    if (matches.length === 1) return matches[0];
    const projectBasename = path.basename(parts[1]);
    const basenameMatches = inRoot.filter((candidate) => (
      candidate.kind === "project"
      && candidate.projectPath
      && path.basename(candidate.projectPath) === projectBasename
    ));
    return basenameMatches.length === 1 ? basenameMatches[0] : null;
  }
  if (parts[0] === "built" && parts[1]) {
    const matches = inRoot.filter((candidate) => candidate.kind === "built" && candidate.appBundlePath === parts[1]);
    return matches.length === 1 ? matches[0] : null;
  }
  if (parts[0] === "installed" && parts[2]) {
    return inRoot.find((candidate) => candidate.kind === "installed" && candidate.bundleId === parts[2]) ?? null;
  }
  return null;
}

/**
 * `--target MyApp`: a scheme, product or target name instead of an id, when
 * exactly one buildable target under the root answers to it.
 */
function launchTargetByName(
  name: string,
  targets: IosSimulatorLaunchTarget[],
  projectRoot: string,
): IosSimulatorLaunchTarget | null {
  const wanted = name.trim().toLowerCase();
  if (!wanted) return null;
  const matches = targets.filter((candidate) => (
    targetPathWithinRoot(projectRoot, candidate)
    && [candidate.scheme, candidate.productName, candidate.name].some((value) => value?.trim().toLowerCase() === wanted)
  ));
  // Buildable targets only: an installed app of the same name would run old code.
  const buildable = matches.filter((candidate) => candidate.kind === "project");
  return buildable.length === 1 ? buildable[0]! : null;
}

/**
 * Target ids are stable across roots by design (project ids carry a relative
 * path), so a drawer id from another checkout looks valid here. Reject the two
 * shapes that provably point outside the resolved root before any build runs.
 */
function assertTargetIdWithinRoot(targetIdValue: string, projectRoot: string): void {
  const parts = decodeTargetId(targetIdValue);
  if (parts[0] === "project" && parts[1]) {
    const absolute = path.resolve(projectRoot, parts[1]);
    if (!isPathInside(absolute, projectRoot)) {
      throw new IosSimulatorTargetRootMismatchError(`launch target project ${parts[1]} is outside the build root ${projectRoot}.`);
    }
    return;
  }
  if (parts[0] === "built" && parts[1] && path.isAbsolute(parts[1]) && !isPathInside(parts[1], projectRoot)) {
    throw new IosSimulatorTargetRootMismatchError(`launch target app bundle ${parts[1]} was built under a different root than ${projectRoot}.`);
  }
}

export type IosSimulatorService = ReturnType<typeof createIosSimulatorService>;

/** `deviceStart`'s sentence: which device the lane drives, and whether ADE made it. */
function deviceStartNote(device: AppleLaneDevice, action: AppleDeviceStartDeviceAction): string {
  if (action === "created") {
    return `Made a new simulator for this lane: ${device.name} (${device.udid}), booted. It is deleted with the lane.`;
  }
  if (action === "attached") {
    return `Attached one of this Mac's installed simulators to this lane: ${device.name} (${device.udid}), booted. ${BRAND.NAME} did not make it and never deletes it, `
      + `and someone at this Mac may use it outside ${BRAND.NAME} too. For a new one of this lane's own instead: ${BRAND.CLI} apple device-detach, then ${BRAND.CLI} apple device-create.`;
  }
  return `This lane's simulator ${device.name} (${device.udid}) is booted.`;
}

/** What an agent hears when its lane has no device and the action needs one. */
const AGENT_NO_LANE_DEVICE_MESSAGE =
  "This lane has no Apple device yet. Run `daex apple start` to give it its own (it makes a new device and boots it), "
  + "or `daex apple device-create`.";

/**
 * Actions that drive or read a device: for an agent they run on the lane's own
 * device only, and refuse when the lane has none (`launch` and `openDevice`
 * create it). See `guardAgentDeviceActions`.
 */
const AGENT_DEVICE_DRIVING_ACTIONS = [
  "launch", "openDevice", "screenshot", "getScreenSnapshot", "getInspectorSnapshot", "inspectPoint",
  "startStream", "frame", "settle", "watchFrame", "tap", "longPress", "pressButton", "rotate", "setPosture", "getPosture", "duoAppStoreScreenshots", "typeText", "pressKey", "drag", "swipe", "scroll", "selectPoint",
  "recordStart", "getDeviceSettings", "setAppearance", "setContentSize", "setAccessibilityOption", "setLocation",
  "clearLocation", "setPermission", "sendPushNotification", "openUrl", "relaunchApp", "terminateApp",
  "uninstallApp", "setStatusBar", "clearStatusBar", "getAppState", "getForegroundApp", "startEventLog",
  "findElement", "tapElement", "fillElement", "waitForElement", "assertVisible", "captureProofBundle",
  "runTests", "installApp", "windowLayout", "expoPreview",
] as const;

/** Driving actions that give a lane with no device its own device first, instead of refusing. */
const AGENT_DEVICE_CREATING_ACTIONS = new Set<string>(["launch", "openDevice", "runTests", "installApp", "expoPreview"]);

/**
 * Actions that may name a device but need none: an agent's explicit udid must
 * still be its lane's device (`stop --udid` must not power off someone else's).
 */
const AGENT_DEVICE_CHECKED_ACTIONS = [
  "deviceStop", "closeDevice", "stopStream", "stopEventLog", "getEventLog", "listLaunchTargets",
] as const;

/**
 * Actions that work the lane's live view, its claim, its recordings or its
 * builds, which belong to the lane's own device: `--device <extra>` on one of
 * them is refused rather than quietly acting on (or rebinding) the lane's
 * device. Everything else acts on the device it is given.
 */
const AGENT_EXTRA_DEVICE_REFUSED_ACTIONS = new Set<string>([
  "launch", "runTests", "startStream", "stopStream", "closeDevice", "deviceStop",
  "recordStart", "startEventLog", "stopEventLog", "getEventLog", "selectPoint", "duoAppStoreScreenshots", "getInspectorSnapshot",
  "frame", "expoPreview",
]);

/** A result an extra note can ride on: a plain object, not an array, a Buffer or a class instance. */
function isPlainResultObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** `installApp` met another xcodebuild in the lane's DerivedData (or a launch or test met an install). */
const APPLE_BUILD_BUSY_CODE = "APPLE_BUILD_BUSY";

/** The lane setting (`daex apple auto-record off`), in the project's KV. */
function appleAutoRecordKey(laneKey: string): string {
  return `apple.autoRecord.lane.${laneKey}`;
}

/**
 * The lease of one of a lane's devices: the lane's own device under the
 * lane's key (it follows whichever device the lane holds), an extra under its
 * udid. Each device takes turns on its own.
 */
function appleDeviceLeaseKey(laneKey: string, extraUdid: string | null): string {
  return extraUdid ? `${laneKey}\u0000${extraUdid}` : laneKey;
}

/**
 * `start --udid <extra>` and `device-attach --simulator <extra>` on the lane
 * that owns the extra: the answer is the promote verb, not a second device.
 */
function extraIsNotLaneDeviceError(extra: Pick<AppleLaneDevice, "name" | "udid">): AdeExpectedError {
  return new AdeExpectedError(
    `${APPLE_DEVICE_IS_EXTRA_CODE}: ${extra.name} is one of this lane's extra devices, not its own device, so it `
    + "cannot stream, record or launch builds. To make it the lane's device (the old one stays installed), run: "
    + `daex apple device-promote --device ${extra.udid}`,
    "user",
  );
}

/** Who holds the session, when it is an agent on another machine. */
function remoteHolderOf(chatSessionId: string | null): IosSimulatorStatus["remoteHolder"] {
  if (!chatSessionId || !parseForeignCallerSessionId(chatSessionId)) return null;
  return { machineName: externalChatContext(chatSessionId)?.machineName ?? null };
}

/** A PNG's pixel size from its IHDR chunk, or null for anything else. */
function readPngSize(filePath: string): { width: number; height: number } | null {
  try {
    const header = Buffer.alloc(24);
    const fd = fs.openSync(filePath, "r");
    try {
      fs.readSync(fd, header, 0, 24, 0);
    } finally {
      fs.closeSync(fd);
    }
    if (header.readUInt32BE(0) !== 0x89504e47) return null;
    return { width: header.readUInt32BE(16), height: header.readUInt32BE(20) };
  } catch {
    return null;
  }
}

/** The chat whose agent made the call in progress; empty for a person's call. */
const agentCallChat = new AsyncLocalStorage<string>();

export function createIosSimulatorService(args: CreateIosSimulatorServiceArgs) {
  let lastSelectedItem: IosElementContextItem | null = null;
  let controlQueue: Promise<void> = Promise.resolve();
  /**
   * Who asked for each in-flight launch. `launch-progress` events broadcast
   * project-wide, so without an owner stamp a second drawer renders another
   * chat's stepper over its own live view — and, because that foreign launch
   * never emits a terminal step this drawer recognises, the overlay sticks.
   * Keyed by launch id rather than held in one variable because `shutdown
   * --force` clears the lane's `activeLaunchId` out from under a still-running
   * launch, which would otherwise leave its remaining steps unattributed.
   * Entries are removed in `launch`'s own `finally`.
   */
  const launchOwners = new Map<string, { chatSessionId: string | null; laneId: string | null }>();
  /** DerivedData folders a build or test in this service is writing; cleaners skip them. */
  const activeBuildDataPaths = new Map<string, number>();
  /** Mark a DerivedData folder in use until the returned release runs. */
  const claimBuildDataPath = (derivedDataPath: string): (() => void) => {
    const key = path.resolve(derivedDataPath);
    activeBuildDataPaths.set(key, (activeBuildDataPaths.get(key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = activeBuildDataPaths.get(key);
      if (current === undefined) return;
      const remaining = current - 1;
      if (remaining > 0) activeBuildDataPaths.set(key, remaining);
      else activeBuildDataPaths.delete(key);
    };
  };
  /** Devices an `xcodebuild test` from this service is running on. */
  const activeTestUdids = new Map<string, number>();
  /** Set once the registry and power path exist; see `laneDeviceMaintenance.ts`. */
  let maintenance: LaneDeviceMaintenance | null = null;
  let disposed = false;
  const disposeController = new AbortController();
  let xcodeMcpBridge: XcodeMcpBridge | null = null;
  const toolAvailabilityCache = new Map<string, { available: boolean; checkedAt: number }>();
  let simulatorAppCache: { path: string | null; checkedAt: number } | null = null;
  let cachedDevices: { value: IosSimulatorDevice[]; computedAt: number; inflight: Promise<IosSimulatorDevice[]> | null } = {
    value: [],
    computedAt: 0,
    inflight: null,
  };

  const emptyStreamStatus = (): IosSimulatorStreamStatus => ({
    deviceUdid: null,
    running: false,
    backend: null,
    fps: null,
    targetFps: null,
    frameCount: null,
    startedAt: null,
    lastFrameAt: null,
    lastError: null,
    error: null,
    streamUrl: null,
    averageLatencyMs: null,
    latencyP50Ms: null,
    latencyP95Ms: null,
    helperPid: null,
    inputBackend: null,
  });

  /**
   * Everything a single lane owns.
   *
   * One simulator per lane is the locked model, so the app session, the device
   * session (and with it the log process), the live stream and the launch lock
   * are all per-lane state. They used to be one set of variables for the whole
   * project, which is why a second lane's `launch` reported
   * IOS_SIMULATOR_LAUNCH_IN_PROGRESS against a launch it had nothing to do with
   * and why `stream-stop` on one lane killed another lane's picture.
   *
   * The empty-string key is the un-laned bucket: a CLI call that names no lane,
   * and the projectless chats that have none to name. It behaves exactly like a
   * lane, so nothing has to special-case "no lane" beyond resolving the key.
   */
  type LaneRuntime = {
    lastListedDevices?: IosSimulatorDevice[];
    deviceListingFailed?: boolean;
    key: string;
    laneId: string | null;
    activeSession: IosSimulatorSession | null;
    activeLaunchId: string | null;
    activeLaunchController: AbortController | null;
    activeLaunchDeviceUdid: string | null;
    streamStatus: IosSimulatorStreamStatus;
    /**
     * Isolated remote stream endpoint (`profile: "remote"`) when the helper
     * supports multi-profile capture. Kept separate from `streamStatus` so remote
     * HEVC/downscale/bitrate adaptations never degrade or interrupt local Mac views.
     */
    remoteStream: {
      deviceUdid: string;
      url: string;
      port: number;
      token: string;
      bitrateKbps: number | null;
      preferredCodec: "h264" | "hevc" | null;
      maxLongEdge: number | null;
      width: number | null;
      height: number | null;
      pointWidth: number | null;
      pointHeight: number | null;
      helperPid: number | null;
    } | null;
    remoteStreamStartGeneration: number;
    remoteStreamStopGeneration: number;
    remoteStreamPendingStarts: number;
    remoteStreamTargetUdid: string | null;
    localStreamStartGeneration: number;
    localStreamStopGeneration: number;
    localStreamPendingStarts: number;
    localStreamTargetUdid: string | null;
    streamRequestContext: Pick<IosSimulatorStreamStatus, "requestedBackend" | "fallbackReason" | "degradationReason">;
    hub: IosDeviceHub | null;
    cachedStatus: { value: IosSimulatorStatus; computedAt: number; inflight: Promise<IosSimulatorStatus> | null };
    /**
     * Serialises `deviceStart` against `deviceStop` for this lane.
     *
     * Bringing a device up is boot → bootstatus → capture, several seconds
     * long; powering it off is one `simctl shutdown`. Without a queue the two
     * interleave, and the interleaving that matters is the one round 5 §S1
     * names: the tab's close powers the device off while a start that was
     * already in flight — a retry, a second viewer, the pane's own effect
     * re-running — boots it straight back and the user watches the simulator
     * they just closed come back to life.
     */
    deviceLifecycleQueue: Promise<unknown>;
  };

  const runtimes = new Map<string, LaneRuntime>();

  const laneKey = (laneId?: string | null): string => laneId?.trim() ?? "";

  const createRuntime = (key: string): LaneRuntime => ({
    key,
    laneId: key || null,
    activeSession: null,
    activeLaunchId: null,
    activeLaunchController: null,
    activeLaunchDeviceUdid: null,
    streamStatus: emptyStreamStatus(),
    remoteStream: null,
    remoteStreamStartGeneration: 0,
    remoteStreamStopGeneration: 0,
    remoteStreamPendingStarts: 0,
    remoteStreamTargetUdid: null,
    localStreamStartGeneration: 0,
    localStreamStopGeneration: 0,
    localStreamPendingStarts: 0,
    localStreamTargetUdid: null,
    streamRequestContext: { requestedBackend: null, fallbackReason: null, degradationReason: null },
    hub: null,
    deviceLifecycleQueue: Promise.resolve(),
    cachedStatus: {
      value: {
        platform: process.platform,
        supported: false,
        tools: [],
        activeDevice: null,
        activeSession: null,
      },
      computedAt: 0,
      inflight: null,
    },
  });

  // A work copy's simulator in use keeps the copy through the idle and
  // low-disk cleanups. Only live activity counts: an app session, an open
  // device session, a launch, a live view, or a recording. The hub itself does
  // not: any hub call (one screenshot) creates it and only dispose clears it,
  // so counting it would pin the copy for the brain's whole life. An event log
  // is not counted on its own (the hub keeps it private); it normally runs
  // beside the app or device session that started it.
  const offWorkCopyDeviceCheck = registerRemoteWorkDeviceCheck(args.projectRoot, (laneId) => {
    if (!isRemoteWorkLaneId(laneId)) return false;
    const runtime = runtimes.get(laneKey(laneId));
    if (!runtime) return false;
    // An app session its chat let go of at a turn's end (no owner) does not
    // count: it would keep the copy for good.
    return Boolean(
      runtime.activeSession?.chatSessionId
      || runtime.activeLaunchId
      || runtime.hub?.getDeviceSession()
      || runtime.streamStatus.running
      || recordings.active({ laneId: runtime.key }),
    );
  });

  /**
   * A work copy was deleted (`ade shell clean`, the sweep, its chat gone):
   * what its lane held here goes with it, so nothing stays behind. Its app and
   * device sessions end, a simulator a chat on another machine booted is
   * powered off again (a person's own simulator that was already on stays
   * on), and the device is given back.
   */
  const releaseWorkCopyDevice = async (laneId: string): Promise<void> => {
    const runtime = runtimes.get(laneKey(laneId));
    const owner = runtime?.activeSession?.chatSessionId ?? runtime?.hub?.getDeviceSession()?.chatSessionId ?? null;
    if (owner) {
      await releaseIfOwnedBy(owner).catch((error: unknown) => {
        args.logger.warn("apple.work_copy_owner_release_failed", { laneId, error: error instanceof Error ? error.message : String(error) });
      });
    }
    // An app session its chat let go of at the end of a turn has no owner,
    // and ends with the copy all the same.
    if (runtime?.activeSession && !runtime.activeSession.chatSessionId) {
      await shutdown({ laneId, force: false }).catch((error: unknown) => {
        args.logger.warn("apple.work_copy_session_end_failed", { laneId, error: error instanceof Error ? error.message : String(error) });
      });
    }
    // The device part runs in the lane's device queue (none of the steps
    // above queue there): a start for the next copy with this id waits, so
    // this never powers off or detaches the device that start bound.
    const releaseDevice = async (): Promise<void> => {
      // A capture with no owner (a start on a simulator that was already on)
      // is stopped here: the registry's detach below leaves it running.
      if (runtime?.streamStatus.running) {
        await stopRuntimeStream(runtime).catch((error: unknown) => {
          args.logger.warn("apple.work_copy_stream_stop_failed", { laneId, error: error instanceof Error ? error.message : String(error) });
        });
      }
      const device = laneDevices.get(laneId);
      if (!device) {
        // No device now, but one it gave up earlier is still on record: the
        // next copy with this id must not be told the lane gave up its device.
        await laneDevices.deviceDetach({ laneId, by: "agent", laneGone: true }).catch((error: unknown) => {
          args.logger.warn("apple.work_copy_device_detach_failed", { laneId, error: error instanceof Error ? error.message : String(error) });
        });
        return;
      }
      const heldElsewhere = laneDevices.list().some((other) => other.udid === device.udid && other.laneId !== laneId);
      let poweredOff = false;
      if (!heldElsewhere && bootedForWorkCopy.get(device.udid) === laneId) {
        bootedForWorkCopy.delete(device.udid);
        poweredOff = await power.powerOffDevice(device.udid, "power-off").catch((error: unknown) => {
          args.logger.warn("apple.work_copy_device_power_off_failed", { laneId, udid: device.udid, error: error instanceof Error ? error.message : String(error) });
          return false;
        });
      }
      await laneDevices.deviceDetach({ laneId, by: "agent", laneGone: true }).catch((error: unknown) => {
        args.logger.warn("apple.work_copy_device_detach_failed", { laneId, error: error instanceof Error ? error.message : String(error) });
      });
      args.logger.info("apple.work_copy_device_released", { laneId, udid: device.udid, poweredOff });
    };
    await (runtime ? serializeDeviceLifecycle(runtime, releaseDevice) : releaseDevice());
  };
  const offWorkCopyReleased = onRemoteWorkCopyReleased(args.projectRoot, (laneId) => {
    bumpExpoTunnelGeneration(laneId);
    bumpExpoLaneCleanupGeneration(laneId);
    void releaseWorkCopyDevice(laneId).catch((error: unknown) => {
      args.logger.warn("apple.work_copy_release_failed", { laneId, error: error instanceof Error ? error.message : String(error) });
    });
    // A Metro serving the released copy would keep its port for a deleted folder.
    void expoPreviewService?.stopForLane(laneId).catch((error: unknown) => {
      args.logger.warn("apple.expo_stop_for_lane_failed", { laneId, error: error instanceof Error ? error.message : String(error) });
    });
    args.expoTunnelBridge?.closeLane(laneId);
    ownedExpoTunnelLanes.delete(laneId);
  });

  const runtimeForKey = (key: string): LaneRuntime => {
    const existing = runtimes.get(key);
    if (existing) return existing;
    const created = createRuntime(key);
    runtimes.set(key, created);
    return created;
  };

  /**
   * Any OTHER lane's live session holding this simulator.
   *
   * `resolveRuntime` gives a caller its own lane's bucket, which is the right
   * scope for almost everything — and exactly the wrong scope for an ownership
   * question, because the simulator is one device shared by the machine. A
   * caller naming a different lane used to slip past the guard entirely.
   */
  const findActiveSessionForDevice = (
    deviceUdid: string,
    except: LaneRuntime,
  ): IosSimulatorSession | null => {
    for (const candidate of runtimes.values()) {
      if (candidate === except) continue;
      const session = candidate.activeSession;
      if (session?.deviceUdid === deviceUdid) return session;
    }
    // An app session only. A hub DEVICE session (`open-device` with no launch)
    // is a weaker claim and a different type, and the hole that was actually
    // demonstrated was a `launch` naming another lane — which always sets an
    // app session. Widening this to device sessions needs the error to accept
    // both shapes, which is a change to its public `currentSession`, so it is
    // deliberately not bundled in with a security fix.
    return null;
  };

  const resolveLaneIdForPath = args.resolveLaneIdForPath ?? null;
  const deviceLeases = createDeviceLeases();

  /** A symbol, so no caller outside this service can send it. */
  const CHOSEN_RUNTIME = Symbol("chosen runtime");
  type LaneScope = {
    laneId?: string | null;
    chatSessionId?: string | null;
    projectRoot?: string | null;
    [CHOSEN_RUNTIME]?: LaneRuntime;
  };

  /**
   * The scope for a call this service makes to itself for `runtime`. A lane id
   * alone is not enough: the un-laned bucket has none, and a scope that says
   * nothing means the one busy lane, which is another lane's simulator.
   */
  const stayIn = (runtime: LaneRuntime): LaneScope => ({ laneId: runtime.laneId, [CHOSEN_RUNTIME]: runtime });

  /**
   * The lane a call is about, and a note that its device was used.
   *
   * Every verb resolves its lane through here, including the pane's status
   * poll while it is on screen, so this is where "someone is using this lane's
   * device" is recorded for idle power-off.
   */
  const resolveRuntime = (scope: LaneScope = {}): LaneRuntime => {
    const runtime = resolveRuntimeUntracked(scope);
    if (runtime.key && maintenance) {
      const device = laneDevices.get(runtime.key);
      if (device) maintenance.touch(device.udid);
    }
    return runtime;
  };

  /**
   * Which lane a call belongs to.
   *
   * An explicit lane always wins. Failing that the CALLING CHAT decides: a chat
   * that launched on lane B and then ran a bare `tap` means lane B, and the old
   * project-wide state made that accidentally true. Next the caller's PATH: a
   * `projectRoot` inside a lane worktree names that lane. Only a caller that
   * says none of those gets the one busy lane, or else the un-laned bucket —
   * the bucket is also what a fresh process with no sessions returns. A chat or
   * a folder that names no lane is somebody else: driving the busy lane's
   * simulator for it would tap, or install over, another lane's app.
   */
  const resolveRuntimeUntracked = (scope: LaneScope = {}): LaneRuntime => {
    const identified = identifyRuntime(scope);
    if (identified) return identified;
    if (scope.chatSessionId?.trim() || scope.projectRoot?.trim()) return runtimeForKey("");
    return oneBusyRuntime() ?? runtimeForKey("");
  };

  /** The one lane that is running something, or null when none or several are. */
  const oneBusyRuntime = (): LaneRuntime | null => {
    // Nobody was named, and exactly one lane is running something: that is
    // what the caller means. This is what keeps the cooperative ownership rule
    // intact across the move to per-lane state — an anonymous `shutdown` still
    // reaches the one running session and is still REFUSED by its owner guard,
    // rather than quietly succeeding against an empty bucket and telling the
    // caller nothing was running.
    const occupied = [...runtimes.values()].filter((runtime) => (
      runtime.activeSession || runtime.streamStatus.running || runtime.hub?.getDeviceSession()
    ));
    return occupied.length === 1 ? occupied[0]! : null;
  };

  /**
   * The lane the caller NAMED: its lane id, its chat, or the worktree its path
   * is in. Null when it said nothing, so callers can tell a named lane from the
   * one-busy-lane guess above (a folder preview must not take a guessed lane's
   * simulator).
   */
  const identifyRuntime = (scope: LaneScope): LaneRuntime | null => {
    if (scope[CHOSEN_RUNTIME]) return scope[CHOSEN_RUNTIME];
    const explicit = laneKey(scope.laneId);
    if (explicit) return runtimeForKey(explicit);
    const chatSessionId = scope.chatSessionId?.trim();
    if (chatSessionId) {
      for (const runtime of runtimes.values()) {
        if (runtime.activeSession?.chatSessionId === chatSessionId) return runtime;
        if (runtime.hub?.getDeviceSession()?.chatSessionId === chatSessionId) return runtime;
      }
    }
    /*
     * The lane the caller is STANDING IN, before any guess about what is busy.
     *
     * `daex apple` sends the caller's workspace as `projectRoot` when it has no
     * lane id to send — which is always, for an agent whose shell carries no
     * `ADE_LANE_ID`: a shared `opencode serve` cannot hold a per-chat
     * environment, so every OpenCode agent is in that position. The service
     * used the path for the BUILD root and then resolved the lane by the
     * fallback below, so a capture taken by lane A was filed against lane B
     * because B happened to be the one lane with something running. That is a
     * cross-lane leak of an agent's own proof, and it is fixed by using the
     * answer the caller already gave.
     */
    const callerPath = scope.projectRoot?.trim();
    if (callerPath && resolveLaneIdForPath) {
      const laneFromPath = laneKey(resolveLaneIdForPath(callerPath));
      if (laneFromPath) return runtimeForKey(laneFromPath);
    }
    return null;
  };

  /**
   * Move a runtime into a different lane's bucket.
   *
   * `claim --lane X` on a session that started un-laned is the case this
   * exists for. The whole record moves — session, stream, hub, launch lock —
   * because they all describe the same simulator; splitting them across two
   * keys is how a lane ends up owning a session whose stream it cannot stop.
   */
  const retargetRuntime = (runtime: LaneRuntime, laneId: string): LaneRuntime => {
    const nextKey = laneKey(laneId);
    if (nextKey === runtime.key) return runtime;
    const occupant = runtimes.get(nextKey);
    // A lane that already has its own session keeps it: silently overwriting it
    // would evict a running chat with no error anyone could read.
    if (occupant && (occupant.activeSession || occupant.streamStatus.running)) return runtime;
    runtimes.delete(runtime.key);
    runtime.key = nextKey;
    runtime.laneId = nextKey || null;
    runtimes.set(nextKey, runtime);
    return runtime;
  };

  const emit = (payload: IosSimulatorEventPayload) => {
    args.onEvent?.(payload);
  };

  /** The stream relay's ear for pose changes (`onPostureChanged`). */
  const postureListeners = new Set<(laneId: string | null, posture: AppleDevicePosture) => void>();

  /**
   * The device half of the surface, one per lane: device sessions, device
   * settings, the event log, semantic actions and proof bundles.
   *
   * Every dependency is a lambda rather than a direct reference. The functions
   * it needs are declared below this line, and the module-level `run` and
   * `spawnProcess` are swapped by the test hooks, so capturing either one by
   * value here would freeze the wrong implementation.
   *
   * One hub PER LANE, because a hub owns a device session and a `log stream`
   * child. Sharing one across lanes meant lane B's `log-start` replaced lane
   * A's running log and lane A's `close-device` shut down lane B's simulator.
   */
  const hub = (runtime: LaneRuntime): IosDeviceHub => {
    if (!runtime.hub) {
      runtime.hub = createIosDeviceHub({
        run: (file, commandArgs, options) => run(file, commandArgs, options),
        spawnLogStream: (deviceUdid, predicate) => spawnLogStreamProcess(deviceUdid, predicate),
        openSimulatorApp: () => {
          const appPath = findSimulatorApp();
          spawnProcess("open", ["-g", "-a", appPath ?? "Simulator"], { detached: true, stdio: "ignore" }).unref();
        },
        resolveDevice: (deviceUdid) => resolveDevice(deviceUdid, runtime),
        resolveControlDeviceUdid: (deviceUdid) => resolveControlDeviceUdid(deviceUdid, runtime),
        getScreenSnapshot: (snapshotArgs, query) => getScreenSnapshot({ ...snapshotArgs, ...stayIn(runtime) }, query),
        tapWithEffect: async (tapArgs) => {
          const result = await tap({ ...tapArgs, ...stayIn(runtime) }, true);
          return result.effect ?? notCheckedEffect("no live simulator frame was available");
        },
        // `proof: false`: this dep serves `captureProofBundle`, whose `screen.png`
        // is already the artifact. Filing it again would put two rows in the
        // drawer for one capture.
        screenshot: (shotArgs) => screenshot({ ...shotArgs, ...stayIn(runtime), proof: false }),
        tap: (tapArgs) => tap({ ...tapArgs, ...stayIn(runtime) }),
        longPress: (pressArgs) => longPress({ ...pressArgs, ...stayIn(runtime) }),
        scroll: (scrollArgs) => scroll({ ...scrollArgs, ...stayIn(runtime) }),
        // `fill-element` reads its field back itself, a better check than focus.
        typeText: ({ secure, clear, ...textArgs }) => typeText({ ...textArgs, ...stayIn(runtime) }, { checkFocus: false, secure, clear }),
        readElementAt: (deviceUdid, x, y) => readAccessibilityElementAt(deviceUdid, x, y),
        waitForForeground: (deviceUdid, bundleId, pids) => waitForLaunchForeground(deviceUdid, bundleId, { ...pids, timeoutMs: 1_000 }),
        bootDevice: (device) => ensureDeviceBooted(device, runtime.laneId),
        powerOffDevice: (deviceUdid) => power.powerOffDevice(deviceUdid, "hub-power"),
        resolveBuildRoot: (scope) => resolveScopedRootForSession(scope, runtime),
        getAppSessionOwner: () => runtime.activeSession?.chatSessionId ?? null,
        getAppSessionDeviceUdid: () => runtime.activeSession?.deviceUdid ?? null,
        releaseAppSession: async (releaseArgs) => {
          await shutdown({
            laneId: runtime.laneId,
            chatSessionId: releaseArgs.chatSessionId,
            force: releaseArgs.force,
            ignoreOwnership: releaseArgs.ignoreOwnership,
          });
        },
        emit,
        logger: args.logger,
      });
    }
    return runtime.hub;
  };

  /* ───────────────────────── vendored Swift helper ───────────────────────── */

  // Resolved on first use: finding the helper stats a long list of candidate paths
  // (about 8 ms, on Windows and Linux for a helper that can never be there), and
  // this service is built every time a project opens.
  let resolvedHelperBinaryPath: string | null = null;
  const helperBinaryPath = (): string => (resolvedHelperBinaryPath ??= resolveSimHelperExecutablePath());
  const sharedHelperScopeKey = (): string | null => (
    simHelperFactory === createSimHelperClient
      ? sharedSimHelperPoolKey({ binaryPath: helperBinaryPath() })
      : null
  );
  let helperClient: SimHelperClient | null = null;
  let releaseHelperClient: (() => void) | null = null;
  let helperLeaseHolderCount: (() => number) | null = null;
  let unsubscribeHelperEvents: (() => void) | null = null;
  let pendingHelperCleanups = 0;
  let pendingReleaseOnDispose = false;
  const helperEventListeners = new Set<(event: { type: string } & Record<string, unknown>) => void>();
  const runtimeOwnsStream = (runtime: LaneRuntime, udid: string, profile: "local" | "remote"): boolean => {
    if (profile === "remote") {
      return runtime.remoteStream?.deviceUdid === udid
        || (runtime.remoteStreamPendingStarts > 0 && runtime.remoteStreamTargetUdid === udid);
    }
    return (runtime.streamStatus.running && runtime.streamStatus.deviceUdid === udid)
      || (runtime.localStreamPendingStarts > 0 && runtime.localStreamTargetUdid === udid);
  };
  const streamTracker = {
    scopeKey: sharedHelperScopeKey,
    isStreaming: (udid: string, profile: "local" | "remote"): boolean => {
      for (const runtime of runtimes.values()) {
        if (runtimeOwnsStream(runtime, udid, profile)) return true;
      }
      return false;
    },
  };
  activeIosSimulatorStreamTrackers.add(streamTracker);

  const finalizeHelperRelease = (): void => {
    unsubscribeHelperEvents?.();
    unsubscribeHelperEvents = null;
    helperEventListeners.clear();
    postureListeners.clear();
    releaseHelperClient?.();
    releaseHelperClient = null;
    helperLeaseHolderCount = null;
    helperClient = null;
  };

  /**
   * Hold this service's shared helper lease across an in-flight capture-start
   * or record-start RPC so a late completion after `dispose()` can still send
   * a compensating stop before releasing the lease.
   */
  const acquirePendingHelperOp = (): (() => void) => {
    pendingHelperCleanups += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      pendingHelperCleanups = Math.max(0, pendingHelperCleanups - 1);
      if (disposed && pendingReleaseOnDispose && pendingHelperCleanups === 0) {
        pendingReleaseOnDispose = false;
        finalizeHelperRelease();
      }
    };
  };

  const isCaptureOwnedElsewhere = (
    udid: string,
    excludeRuntime?: LaneRuntime,
  ): { localOwned: boolean; remoteOwned: boolean } => {
    let localOwned = false;
    let remoteOwned = false;
    for (const runtime of runtimes.values()) {
      if (runtime === excludeRuntime) continue;
      if (!localOwned && runtimeOwnsStream(runtime, udid, "local")) localOwned = true;
      if (!remoteOwned && runtimeOwnsStream(runtime, udid, "remote")) remoteOwned = true;
      if (localOwned && remoteOwned) return { localOwned, remoteOwned };
    }
    const scope = sharedHelperScopeKey();
    if (scope) {
      for (const other of activeIosSimulatorStreamTrackers) {
        if (other === streamTracker || other.scopeKey() !== scope) continue;
        if (!localOwned && other.isStreaming(udid, "local")) localOwned = true;
        if (!remoteOwned && other.isStreaming(udid, "remote")) remoteOwned = true;
        if (localOwned && remoteOwned) return { localOwned, remoteOwned };
      }
    }
    return { localOwned, remoteOwned };
  };

  /**
   * Send `capture-stop` only for profiles that no other lane or project
   * sharing this helper still streams.
   */
  const sendCaptureStopIfUnowned = async (
    client: SimHelperClient | null,
    udid: string,
    profile?: "local" | "remote",
    excludeRuntime?: LaneRuntime,
    logEvent = "apple.capture_stop_failed",
  ): Promise<void> => {
    if (!client) return;
    const supportsProfiles = Boolean(client.hasCapability?.("streamProfiles"));
    // A helper without profiles has one capture, the local one: it would read
    // a remote-only stop as a stop of that.
    if (profile === "remote" && !supportsProfiles) return;
    const { localOwned, remoteOwned } = isCaptureOwnedElsewhere(udid, excludeRuntime);
    let command: Record<string, unknown> & { type: string; udid?: string };
    if (supportsProfiles) {
      if (profile === "local") {
        if (localOwned) return;
        command = { type: "capture-stop", udid, profile: "local" };
      } else if (profile === "remote") {
        if (remoteOwned) return;
        command = { type: "capture-stop", udid, profile: "remote" };
      } else if (!localOwned && !remoteOwned) {
        command = { type: "capture-stop", udid };
      } else if (!localOwned) {
        if (excludeRuntime && !runtimeOwnsStream(excludeRuntime, udid, "local")) return;
        command = { type: "capture-stop", udid, profile: "local" };
      } else if (!remoteOwned) {
        if (excludeRuntime && !runtimeOwnsStream(excludeRuntime, udid, "remote")) return;
        command = { type: "capture-stop", udid, profile: "remote" };
      } else {
        return;
      }
    } else {
      if (localOwned || remoteOwned) return;
      command = { type: "capture-stop", udid };
    }
    await client.send(command).catch((error: unknown) => {
      args.logger.debug(logEvent, {
        udid,
        profile: typeof command.profile === "string" ? command.profile : "all",
        error: error instanceof Error ? error.message : String(error),
      });
    });
  };

  /**
   * The one helper process, lazily started and shared brain-wide across open
   * projects by resolved `binaryPath`.
   *
   * ONE process drives every simulator on this Mac — that is the whole reason
   * the protocol carries a `udid` on each command and echoes an `id` on each
   * reply. Starting one per lane or per open project would multiply the
   * CoreSimulator handles for no benefit and make a crash in one lane take out
   * none of the others' capture sessions anyway, because they are already
   * separate sockets.
   */
  const helper = (): SimHelperClient => {
    if (disposed) {
      const closed = simHelperFactory({ binaryPath: helperBinaryPath(), logger: args.logger });
      closed.dispose();
      return closed;
    }
    if (!helperClient) {
      const binaryPath = helperBinaryPath();
      if (simHelperFactory === createSimHelperClient) {
        const lease = acquireSharedSimHelperClient({
          binaryPath,
          logger: args.logger,
        });
        helperClient = lease.client;
        releaseHelperClient = lease.release;
        helperLeaseHolderCount = lease.holderCount;
      } else {
        const client = simHelperFactory({
          binaryPath,
          logger: args.logger,
        });
        helperClient = client;
        releaseHelperClient = () => {
          client.dispose();
        };
        helperLeaseHolderCount = () => 1;
      }
      unsubscribeHelperEvents = helperClient.onEvent((event) => {
        for (const listener of [...helperEventListeners]) {
          try {
            listener(event);
          } catch {
            // A subscriber's failure must not stop the others from hearing it.
          }
        }
        handleHelperEvent(event);
      });
    }
    return helperClient;
  };

  /**
   * Handed to unit 2C's recording service, which needs to send `record-*`
   * commands and hear `record-*` events on the same process ADE already drives.
   */
  const helperTransport: SimHelperTransport = {
    send: (command) => helper().send(command),
    onEvent: (listener) => {
      // Touch the client so a subscriber alone is enough to bring the helper
      // up: 2C subscribes before any input happens.
      helper();
      helperEventListeners.add(listener);
      return () => {
        helperEventListeners.delete(listener);
      };
    },
    get binaryPath() {
      return helperBinaryPath();
    },
  };

  /** Lane runtimes keyed by the udid they are streaming, for helper events. */
  const runtimeStreamingUdid = (udid: string): LaneRuntime | null => {
    for (const runtime of runtimes.values()) {
      if (runtime.streamStatus.running && runtime.streamStatus.deviceUdid === udid) return runtime;
      if (runtime.remoteStream?.deviceUdid === udid) return runtime;
    }
    return null;
  };

  /**
   * Publish a lane's stream as stopped, the way `stopStream` does, without
   * asking the helper for anything: used when the helper already dropped the
   * capture, or died with it.
   */
  const markStreamGone = (runtime: LaneRuntime): void => {
    if (runtime.laneId) localViewerLanes.delete(runtime.laneId);
    runtime.localStreamStopGeneration += 1;
    runtime.remoteStreamStopGeneration += 1;
    runtime.remoteStream = null;
    const status = setStreamStopped(runtime, null);
    emit({ type: "stream-stopped", status });
  };

  /**
   * The helper process died (the client restarts it on its own).
   *
   * Everything it held died with it: every capture socket, every recording,
   * every HID client. Proven live on 2026-09-23: after a helper restart
   * `getStreamStatus` still said `running: true` with the dead `helperPid`
   * and `transport.port`, `startStream`'s "already running" fast path handed
   * that dead port to every new viewer, and nothing recovered until someone
   * called `stopStream` by hand. So every lane's stream is published stopped
   * (the next `startStream` opens a real capture on the new helper) and the
   * recording service forgets the recordings the dead helper was writing.
   */
  const handleHelperExited = (event: { type: string } & Record<string, unknown>): void => {
    const deadPid = typeof event.pid === "number" ? event.pid : null;
    let stopped = 0;
    for (const runtime of runtimes.values()) {
      if (!runtime.streamStatus.running && !runtime.remoteStream) continue;
      markStreamGone(runtime);
      stopped += 1;
    }
    forgetSocketTouches();
    // A lane that was not streaming can still carry a viewer mark from a
    // renderer; with no capture behind it the mark describes nothing.
    localViewerLanes.clear();
    const endedRecordings = recordings.helperExited();
    // The in-flight command's rejection already reaches RPC/IPC reporting.
    if (event.hadPending === false && (stopped > 0 || endedRecordings.length > 0)) {
      const reason = crashExit(event.code, event.signal);
      if (reason) reportChildExit(`simulator_${reason}`);
    }
    args.logger.warn("apple.sim_helper_exited", {
      pid: deadPid,
      code: event.code ?? null,
      signal: event.signal ?? null,
      streamsStopped: stopped,
      recordingsEnded: endedRecordings.length,
    });
  };

  const handleHelperEvent = (event: { type: string } & Record<string, unknown>): void => {
    if (event.type === SIM_HELPER_EXITED_EVENT) {
      handleHelperExited(event);
      return;
    }
    if (event.type === "posture-changed") {
      handlePostureChanged(event);
      return;
    }
    if (event.type !== "capture-stopped") return;
    const udid = typeof event.udid === "string" ? event.udid : null;
    if (!udid) return;
    const runtime = runtimeStreamingUdid(udid);
    if (!runtime) return;
    const reason = typeof event.reason === "string" ? event.reason : null;
    // "requested" is ADE's own capture-stop echoing back; `stopStream` has
    // already published the stopped status and emitting again would make the
    // drawer flash an error on a clean stop.
    if (reason === "requested") return;
    // "device-reset" is ADE's own `device-reset` around a power change: a
    // clean stop ADE asked for, so it reads as stopped rather than as an error.
    if (reason === "device-reset") {
      markStreamGone(runtime);
      return;
    }
    const status = setStreamStopped(runtime, reason || "The simulator capture stopped.");
    emit({ type: "stream-error", status });
  };

  /**
   * A foldable changed pose or active panel (the helper watches every Duo it
   * streams). The stream now carries the other panel, at its own size, so the
   * transport's pixel and point sizes are replaced before anyone maps a tap
   * against them, then the pane hears the pose itself.
   */
  const handlePostureChanged = (event: { type: string } & Record<string, unknown>): void => {
    const udid = typeof event.udid === "string" ? event.udid : null;
    if (!udid) return;
    const runtime = runtimeStreamingUdid(udid);
    const laneId = runtime?.key ?? laneIdHoldingUdid(udid);
    let hasActiveSession = false;
    for (const candidate of runtimes.values()) {
      if (candidate.activeSession?.deviceUdid === udid) {
        hasActiveSession = true;
        break;
      }
    }
    // The helper process is shared across open projects; ignore posture events
    // for devices owned by other projects so state and IPC events never bleed.
    if (!runtime && !laneId && !hasActiveSession) return;
    const posture = parseHelperPosture(event);
    duo.notePosture(udid, posture);
    if (runtime?.remoteStream && runtime.remoteStream.deviceUdid === udid) {
      if (typeof event.pixelWidth === "number") runtime.remoteStream.width = event.pixelWidth;
      if (typeof event.pixelHeight === "number") runtime.remoteStream.height = event.pixelHeight;
      if (typeof event.pointWidth === "number") runtime.remoteStream.pointWidth = event.pointWidth;
      if (typeof event.pointHeight === "number") runtime.remoteStream.pointHeight = event.pointHeight;
    }
    const transport = runtime?.streamStatus.transport;
    if (runtime && transport) {
      const width = typeof event.pixelWidth === "number" ? event.pixelWidth : transport.width;
      const height = typeof event.pixelHeight === "number" ? event.pixelHeight : transport.height;
      const pointWidth = typeof event.pointWidth === "number" ? event.pointWidth : transport.pointWidth;
      const pointHeight = typeof event.pointHeight === "number" ? event.pointHeight : transport.pointHeight;
      if (width !== transport.width || height !== transport.height
        || pointWidth !== transport.pointWidth || pointHeight !== transport.pointHeight) {
        runtime.streamStatus = { ...runtime.streamStatus, transport: { ...transport, width, height, pointWidth, pointHeight } };
        emit({ type: "stream-status", status: runtime.streamStatus });
      }
    }
    emit({ type: "apple.device.posture", laneId, udid, posture });
    for (const listener of postureListeners) {
      try {
        listener(laneId, posture);
      } catch (error) {
        args.logger.warn("apple.posture_listener_failed", {
          laneId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  };

  /**
   * Tell the helper to forget everything it holds for a device, best effort.
   *
   * The helper builds a per-device session once — HID client, capture engine —
   * and those are bound to the boot they were built against. Proven live on
   * 2026-09-23: a lane simulator was powered off and booted again while the
   * helper stayed up, and every tap afterwards answered `ok` in ~11 ms while
   * the screen never changed; killing only the helper fixed it at once. So ADE
   * resets the device's session right before it powers the device off and
   * right after it boots one that was off, and the next command builds a
   * fresh session against the new boot.
   *
   * Not covered: a reboot done outside ADE (Xcode, `simctl` in a terminal,
   * Simulator.app's own menu). Nothing tells ADE about those; the fix there is
   * a helper-side staleness check, which this does not attempt.
   *
   * Skipped when no helper is running: a fresh helper has no session to drop,
   * and spawning one only to tell it to forget nothing is waste. Never throws
   * — an older helper answers `unknown-command`, and neither that nor a dead
   * helper may fail the power-off or boot the user asked for.
   */
  const resetHelperDevice = async (udid: string, reason: "power-off" | "boot" | "delete" | "hub-power"): Promise<void> => {
    const client = helperClient;
    if (!client || client.pid() == null) return;
    lastScreenshotByUdid.delete(udid);
    forgetSocketTouches(udid);
    await client.send({ type: "device-reset", udid }).catch((error: unknown) => {
      args.logger.debug("apple.helper_device_reset_failed", {
        udid,
        reason,
        error: error instanceof Error ? error.message : String(error),
      });
      return {};
    });
  };

  /* ───────────────────────── per-lane devices ───────────────────────── */

  // A Mac with the Command Line Tools but no Xcode has `xcrun` and no
  // `simctl`. It has no simulators: answer that, and only look again once a
  // minute so an Xcode install is noticed without a spawn on every poll.
  let simctlMissingAt = 0;
  const listInstalledSimulators = async (): Promise<AppleInstalledSimulator[]> => {
    if (process.platform !== "darwin") return [];
    await prewarmXcodeTools();
    if (!cachedCommandExists("xcrun")) return [];
    if (simctlMissingAt && Date.now() - simctlMissingAt < SIMCTL_MISSING_RECHECK_MS) return [];
    try {
      const { stdout } = await run("xcrun", ["simctl", "list", "devices", "available", "--json"], { timeoutMs: 30_000 });
      simctlMissingAt = 0;
      const listed = parseSimctlDevices(stdout);
      // CoreSimulator emits `lastBootedAt`/`lastUsedAt` on modern Xcode once a
      // simulator has booted at least once; when any listed device reports a
      // timestamp, shut-down devices without one have never booted yet.
      const hasBootTimestamps = [...listed.values()].some((d) => d.lastBootedAtMs !== null);
      if (hasBootTimestamps) {
        for (const device of listed.values()) {
          if (device.lastBootedAtMs === null && device.state === "Shutdown") {
            neverBootedUdids.add(device.udid);
          } else {
            neverBootedUdids.delete(device.udid);
          }
        }
      }
      return appleInstalledSimulatorsFrom(listed);
    } catch (error) {
      // Killed at the deadline: the bare "Command failed" said nothing. The
      // Mac's simulator service stopped answering, not ADE.
      if ((error as { killed?: unknown } | null)?.killed === true) {
        throw markExpected(new Error(
          "The Mac's simulator service did not answer `xcrun simctl list devices` within 30 s. Quit Simulator, then try again.",
          { cause: error },
        ), "environment");
      }
      if (!SIMCTL_MISSING.test(error instanceof Error ? error.message : String(error))) throw namedSimctlFailure(error, "list devices");
      if (!simctlMissingAt) args.logger.info("apple.simctl_missing", { hint: "Xcode is not installed" });
      simctlMissingAt = Date.now();
      return [];
    }
  };

  /**
   * The device's own pixels per point, from its device type's profile. A
   * device never changes type, so each udid is read once. Null when anything
   * on the way is missing; the snapshot then falls back to its guess.
   */
  const deviceScreenScales = new Map<string, Promise<number | null>>();
  const deviceScreenScale = (deviceUdid: string): Promise<number | null> => {
    const known = deviceScreenScales.get(deviceUdid);
    if (known) return known;
    const read = (async (): Promise<number | null> => {
      // Only the profile's own answer is remembered. A device or profile not
      // found yet (a list read while simctl was busy, a device type still
      // installing) is asked again by the next snapshot.
      const device = (await listInstalledSimulators()).find((entry) => entry.udid === deviceUdid);
      if (!device?.deviceTypeIdentifier) throw new Error("device type not listed");
      const { stdout: types } = await run("xcrun", ["simctl", "list", "devicetypes", "-j"], { timeoutMs: 30_000 });
      const bundlePath = deviceTypeBundlePath(types, device.deviceTypeIdentifier);
      if (!bundlePath) throw new Error(`no profile for ${device.deviceTypeIdentifier}`);
      const capabilitiesPath = path.join(bundlePath, "Contents", "Resources", "capabilities.plist");
      const { stdout } = await run("/usr/bin/plutil", ["-convert", "json", "-o", "-", capabilitiesPath], { timeoutMs: 10_000 });
      return deviceTypeScreenScale(JSON.parse(stdout) as unknown);
    })().catch((error: unknown) => {
      // Not remembered: the next snapshot asks again.
      deviceScreenScales.delete(deviceUdid);
      args.logger.debug("apple.device_scale_unread", {
        deviceUdid,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    });
    deviceScreenScales.set(deviceUdid, read);
    return read;
  };

  /**
   * Whether a device's CoreSimulator type folds, by its type identifier. A
   * device never changes type, so an answer is kept per udid; a device not
   * listed yet is asked again (null).
   */
  const deviceFoldsByUdid = new Map<string, boolean>();
  const deviceSupportsDuo = async (deviceUdid: string): Promise<boolean | null> => {
    const known = deviceFoldsByUdid.get(deviceUdid);
    if (known !== undefined) return known;
    const device = (await listInstalledSimulators()).find((entry) => entry.udid === deviceUdid);
    if (!device?.deviceTypeIdentifier) return null;
    const folds = appleDeviceTypeSupportsDuo(device.deviceTypeIdentifier);
    deviceFoldsByUdid.set(deviceUdid, folds);
    return folds;
  };

  const laneDevices = createLaneDeviceRegistry({
    run: (command, commandArgs, options) => run(command, commandArgs, options),
    powerOffDevice: (udid) => power.powerOffDevice(udid, "delete"),
    listInstalledSimulators,
    // Same rule as the simulators: no `xcrun` spawn off a Mac or on a Mac
    // with no `simctl`, where the answer is "none" (the picker asks on open).
    listInstalledRuntimes: async () => {
      if (process.platform !== "darwin" || !cachedCommandExists("xcrun")) return [];
      if (simctlMissingAt && Date.now() - simctlMissingAt < SIMCTL_MISSING_RECHECK_MS) return [];
      try {
        const { stdout } = await run("xcrun", ["simctl", "list", "runtimes", "available", "--json"], { timeoutMs: 30_000 });
        simctlMissingAt = 0;
        return parseAppleInstalledRuntimes(stdout);
      } catch (error) {
        if (!SIMCTL_MISSING.test(error instanceof Error ? error.message : String(error))) throw namedSimctlFailure(error, "list runtimes");
        if (!simctlMissingAt) args.logger.info("apple.simctl_missing", { hint: "Xcode is not installed" });
        simctlMissingAt = Date.now();
        return [];
      }
    },
    resolveLaneName: args.resolveLaneName ?? null,
    readPreferredDeviceType: args.readPreferredDeviceType ?? null,
    store: args.laneDeviceStore ?? null,
    projectRoot: args.projectRoot,
    onDevicesChanged: () => {
      maintenance?.refresh();
    },
    // The cleanup pass is about to power off or delete this device: nothing in
    // this process may still be reading it.
    releaseDeviceHolds: async (udid) => {
      await stopDeviceRecording(udid, "device-off");
      await lifecycle.releaseUnlanedHolds(udid);
      invalidateDeviceList();
    },
    logger: args.logger,
    /**
     * A lane is losing its device to another lane's takeover.
     *
     * What is released: the lane's live stream, its chat session claim, and
     * its hub device session. What is NOT: the simulator's power. A takeover
     * hands the running device over as it stands — the lane taking it is about
     * to stream the same udid, and powering it off just to boot it again would
     * cost the user the device's state for nothing.
     *
     * Deferred by design (this runs long after construction), and never
     * allowed to fail the move: the registry logs a rejection and re-keys the
     * binding anyway, because a stream that will not stop must not leave one
     * simulator owned by two lanes.
     */
    releaseLaneDevice: async (device) => {
      await lifecycle.releaseLaneHold(device);
      args.logger.info("apple.lane_device_released_for_takeover", {
        laneId: device.laneId,
        udid: device.udid,
      });
    },
  });

  /**
   * Which lease a `lease --device` call is about: the lane's own device
   * (no device, or its udid or name), or one of its extras. Anything else is
   * not this lane's to take turns on.
   */
  const leaseTarget = (
    runtime: LaneRuntime,
    wanted: string | null | undefined,
  ): { key: string; device: { udid: string | null; name: string | null; extra: boolean } } => {
    const own = runtime.key ? laneDevices.get(runtime.key) : null;
    const value = wanted?.trim() || null;
    if (!value || (own && (own.udid === value || own.name === value))) {
      return { key: appleDeviceLeaseKey(runtime.key, null), device: { udid: own?.udid ?? null, name: own?.name ?? null, extra: false } };
    }
    const extra = runtime.key ? laneDevices.findExtra(runtime.key, value) : null;
    if (!extra) {
      throw new AdeExpectedError(
        `${APPLE_DEVICE_NOT_LANE_OWNED_CODE}: ${value} is neither this lane's device nor one of its extra devices, so there is no lease to take on it. `
          + "Run daex apple device-list to see the lane's devices.",
        "user",
      );
    }
    return { key: appleDeviceLeaseKey(runtime.key, extra.udid), device: { udid: extra.udid, name: extra.name, extra: true } };
  };

  /**
   * Run `install`, and record the app as ADE's on an attached lane device only
   * when it was certainly absent before and is present after. An app the user
   * already had is theirs, even after ADE installs a new build over it; a check
   * that could not answer counts as "they had it"; and a build that failed
   * installed nothing.
   */
  const installTracked = async <T,>(udid: string, bundleId: string | null, install: () => Promise<T>): Promise<T> => {
    if (!bundleId || !laneDevices.tracksInstallsOn(udid)) return install();
    const before = await appleAppOnDevice(run, udid, bundleId);
    const result = await install();
    if (before === "absent" && (await appleAppOnDevice(run, udid, bundleId)) === "present") {
      laneDevices.noteAppInstalled({ udid, bundleId });
    }
    return result;
  };

  /** A device's lease, unless the asking chat holds it (under any --holder name). */
  const othersLease = (leaseKey: string, chatSessionId: string | null) => {
    const lease = deviceLeases.status(leaseKey);
    if (!lease.held || !lease.current) return null;
    if (chatSessionId && deviceLeases.heldByChat(leaseKey, chatSessionId)) return null;
    return lease.current;
  };

  /** Whether a window here, a phone or a web tab shows the lane's live view. */
  const laneIsWatched = (runtime: LaneRuntime): boolean => (
    hasLocalViewer(runtime.laneId) || Boolean(runtime.laneId && remoteViewers?.watching(runtime.laneId))
  );

  /** Everything that uses the lane's device now. `shutdown` passes who watched before it stopped the stream. */
  const busyReasonsFor = (
    runtime: LaneRuntime,
    udid: string | null,
    chatSessionId: string | null,
    watchedBeforeStop = false,
  ): AppleLaneBusyReason[] => {
    // One recording for each lane, which can be on one of its extra devices.
    const recording = recordings.active({ laneId: runtime.key });
    const leaseKey = appleDeviceLeaseKey(runtime.key, null);
    const lease = deviceLeases.status(leaseKey).current;
    return laneBusyReasons({
      streaming: runtime.streamStatus.running && (!udid || runtime.streamStatus.deviceUdid === udid),
      watched: watchedBeforeStop || (runtime.streamStatus.running && laneIsWatched(runtime)),
      recording: recording && (!udid || recording.udid === udid) ? recording : null,
      // The claim comes before the device boot, and the udid only after it.
      testing: testRunInFlight?.laneKey === runtime.key || Boolean(udid && activeTestUdids.has(udid)),
      launching: Boolean(runtime.activeLaunchId),
      installing: laneInstallControllers.has(runtime.key),
      lease: lease && { ...lease, ofThisChat: !othersLease(leaseKey, chatSessionId) },
    }, chatSessionId);
  };

  /** Detach, delete, takeover and the picker's delete, over the registry above. */
  const lifecycle = createLaneDeviceLifecycle<LaneRuntime>({
    laneDevices,
    runtimeForLane: (laneId) => runtimes.get(laneKey(laneId)) ?? null,
    allRuntimes: () => [...runtimes.values()],
    resolveRuntime: (scope) => resolveRuntime(scope),
    requireLaneScope: (scope) => requireLaneScope(scope),
    serializeDeviceLifecycle: (runtime, step) => serializeDeviceLifecycle(runtime, step),
    assertDarwin: () => assertDarwin(),
    assertSessionOwner: (runtime, caller) => assertSessionOwner(runtime, caller),
    shutdown: (shutdownArgs) => shutdown(shutdownArgs),
    stopRuntimeStream: (runtime) => stopRuntimeStream(runtime),
    stopDeviceRecording: (udid, reason) => stopDeviceRecording(udid, reason),
    invalidateStatus: (runtime) => invalidateStatus(runtime),
    invalidateDeviceList: () => invalidateDeviceList(),
    laneDeviceBusyReasons: (runtime, device, chatSessionId) => busyReasonsFor(runtime, device.udid, chatSessionId),
    extraLeaseHolder: (runtime, extra, chatSessionId) => (
      othersLease(appleDeviceLeaseKey(runtime.key, extra.udid), chatSessionId)?.holder ?? null
    ),
    emit: (payload) => emit(payload),
    logger: args.logger,
  });

  /**
   * The recording half. Unit 2C owns the implementation; this service only
   * calls `noteInput` from every injected-input path and `pinActiveOrLatest`
   * from `proof-bundle`, per the auto-record contract.
   */
  const recordings: SimRecordingService = args.recordingService ?? createSimRecordingService({
    ...args.recordingDeps,
    transport: helperTransport,
    projectRoot: args.projectRoot,
    logger: args.logger,
    sharedRecordingScope: sharedHelperScopeKey,
    acquirePendingHelperOp: () => {
      const client = helper();
      const release = acquirePendingHelperOp();
      return { transport: client, release };
    },
    onRecordingChange: ({ laneId, phase, recording }) => {
      emit({
        type: "apple.recording.state",
        laneId,
        phase,
        recordingId: recording.id,
        chatSessionId: recording.chatSessionId ?? null,
      });
    },
    // The proof caption says "Simulator recording · ADE Repro · 0:23", and the
    // recorder only ever knows the udid. The lane registry is already the
    // place that maps one to the other.
    resolveDeviceName: (udid: string) => {
      for (const runtime of runtimes.values()) {
        const device = laneDevices.get(runtime.key);
        if (device?.udid === udid) return device.name;
      }
      return null;
    },
  });

  /** The lane's switch and the machine's, as `auto-record status` reports them. */
  const autoRecordState = (laneKey: string) => {
    const machine = (() => {
      try {
        return args.recordingDeps?.readOverlaySetting?.(APPLE_AUTO_RECORD_SETTING_KEY) !== false;
      } catch (error) {
        // Unreadable reads as on, the default.
        args.logger.warn("apple.auto_record_read_failed", {
          setting: "machine",
          error: error instanceof Error ? error.message : String(error),
        });
        return true;
      }
    })();
    const lane = laneAutoRecord(laneKey);
    return { laneId: laneKey || null, lane, machine, enabled: lane && machine };
  };

  /** The lane's auto-record switch; on unless `auto-record off` was set for it. */
  const laneAutoRecord = (laneKey: string): boolean => {
    if (!laneKey || !args.laneDeviceStore) return true;
    try {
      return args.laneDeviceStore.getJson<{ enabled?: unknown }>(appleAutoRecordKey(laneKey))?.enabled !== false;
    } catch (error) {
      // Unreadable reads as on, the default.
      args.logger.warn("apple.auto_record_read_failed", {
        setting: "lane",
        laneId: laneKey,
        error: error instanceof Error ? error.message : String(error),
      });
      return true;
    }
  };

  /**
   * Announce an injected input to the recording service.
   *
   * Never awaited on the input path and never allowed to throw: auto-recording
   * is verification sugar, and a tap that failed because a recording could not
   * start would be a strictly worse product than a tap with no recording.
   */
  const noteInput = (
    runtime: LaneRuntime,
    input: {
      udid: string;
      kind: "tap" | "type" | "drag" | "select" | "open-url";
      x?: number;
      y?: number;
      text?: string;
      startedAtMs?: number;
      seconds?: number;
      /**
       * Who drove the device. `user` never starts a recording (round 3, A2).
       *
       * Absent means `agent`: every caller that is NOT the desktop pane — the
       * CLI, an agent's `ios_simulator.tap`, a semantic action — is producing
       * verification evidence, and the preload stamps `source: "user"` on the
       * pane's calls precisely so this default stays safe.
       */
      source?: AppleInputSource;
      /** The call said `noRecord` (`--no-record`). */
      noRecord?: boolean | null;
      /**
       * The calling chat. Owns the recording when the lane's app session has
       * no owner (its chat let go at a turn's end and kept it running), so
       * that chat's turn end still finds it.
       */
      chatSessionId?: string | null;
    },
  ): void => {
    // Opted out for this call (`--no-record`) or for the lane (`auto-record
    // off`): the input is still overlaid on a recording that already runs,
    // it just never starts one.
    const autoStart = input.noRecord !== true && laneAutoRecord(runtime.key);
    void Promise.resolve(recordings.noteInput({
      autoStart,
      laneId: runtime.key,
      udid: input.udid,
      chatSessionId: runtime.activeSession?.chatSessionId ?? (input.chatSessionId?.trim() || null),
      kind: input.kind,
      x: input.x,
      y: input.y,
      text: input.text,
      startedAtMs: input.startedAtMs,
      seconds: input.seconds,
      pointSize: runtime.streamStatus?.transport?.pointWidth && runtime.streamStatus.transport.pointHeight
        ? { width: runtime.streamStatus.transport.pointWidth, height: runtime.streamStatus.transport.pointHeight }
        : null,
      source: input.source ?? "agent",
    })).catch((error: unknown) => {
      args.logger.debug("apple.note_input_failed", {
        laneId: runtime.key || null,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  };

  /** Spawns `log stream` on a device and turns its stdout into whole lines. */
  const spawnLogStreamProcess = (deviceUdid: string, predicate: string | null) => {
    const argv = ["simctl", "spawn", deviceUdid, "log", "stream", "--style", "compact", "--level", "info"];
    if (predicate) argv.push("--predicate", predicate);
    // Same reason as the encoder: `simctl spawn` runs the real `log` process as
    // a child, so only a group signal stops both.
    const child = spawnProcess("xcrun", argv, { stdio: ["ignore", "pipe", "pipe"], detached: true });
    let buffer = "";
    return {
      onLine: (handler: (line: string) => void) => {
        child.stdout?.on("data", (chunk: Buffer) => {
          buffer += chunk.toString("utf8");
          // A log line can arrive split across reads. Keep the tail until its
          // newline shows up, or every split record becomes two broken rows.
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            const trimmed = line.trimEnd();
            if (trimmed) handler(trimmed);
          }
        });
      },
      onError: (handler: (error: Error) => void) => {
        child.on("error", handler);
      },
      onExit: (handler: (code: number | null) => void) => {
        child.on("exit", (code) => handler(code ?? null));
      },
      kill: () => {
        // `xcrun simctl spawn` runs the real `log` process as a child of a
        // helper, so the leader alone is not the thing that holds the device.
        void signalChildProcessTree(child, "SIGTERM");
      },
    };
  };

  /**
   * Ask the desktop shell to reveal the iOS drawer.
   *
   * This lives in the service, not in an Electron-main wrapper: production
   * launches go to the brain daemon, which has no wrapper, so a wrapper-only
   * emitter made `--open-drawer` (and an agent's inspect/select reveal) inert
   * on the path agents actually use. Both hosts hand `onEvent` to the same
   * renderer subscriber — Electron main via `IPC.iosSimulatorEvent`, the daemon
   * via the `ios_simulator_event` runtime stream, merged in preload's
   * `subscribeIosSimulatorEvents` — so one emit here reaches
   * AgentChatPane's `drawer-open-requested` handler either way.
   *
   * Only actions whose whole point is showing the user something on screen call
   * this. Input, streaming, and preview rendering are routine agent work, and
   * stealing the screen for them made the drawer feel like a popup.
   */
  const requestDrawerOpen = (
    action: string,
    mode: IosSimulatorDrawerMode,
    scope: { chatSessionId?: string | null; laneId?: string | null },
  ): void => {
    emit({
      type: "drawer-open-requested",
      action,
      mode,
      chatSessionId: scope.chatSessionId?.trim() || null,
      laneId: scope.laneId?.trim() || null,
    });
  };

  const cachedCommandExists = (command: string, ttlMs = TOOL_STATUS_CACHE_MS): boolean => {
    const nowMs = Date.now();
    const cached = toolAvailabilityCache.get(command);
    if (cached && nowMs - cached.checkedAt < ttlMs) return cached.available;
    const available = process.platform === "darwin" ? commandExistsProbe(command) : false;
    toolAvailabilityCache.set(command, { available, checkedAt: nowMs });
    return available;
  };

  /**
   * What this machine can actually do to a simulator.
   *
   * One capability question now, not two: the vendored helper provides touch,
   * typing, drag AND the accessibility tree, so there is no longer a state
   * where an agent can tap but not read the screen. Inspect stays true without
   * the helper because the screenshot and the ADEInspector element file only
   * need `xcrun`.
   */
  const currentCapabilities = (): IosSimulatorCapabilities => {
    const canControl = process.platform === "darwin" && fs.existsSync(helperBinaryPath());
    return {
      canTap: canControl,
      canType: canControl,
      canDrag: canControl,
      canInspect: canControl || (cachedCommandExists("xcrun") && !simctlMissingAt),
    };
  };

  const assertDarwin = () => {
    if (process.platform !== "darwin") throw new AdeExpectedError(MACOS_ONLY_MESSAGE, "environment");
  };

  const runSimctlWithTimeout = async (simctlArgs: string[], timeoutMs: number, timeoutMessage: string) => {
    try {
      await run("xcrun", ["simctl", ...simctlArgs], { timeoutMs });
    } catch (error) {
      // CoreSimulator did not answer in time: the Mac's simulator service is
      // stuck or the Mac is too busy. ADE only waited.
      if (isTerminatedByTimeout(error)) {
        const said = lastSimctlLine(error);
        throw markExpected(new Error(said ? `${timeoutMessage} Its last message: ${said}` : timeoutMessage, { cause: error }), "environment");
      }
      throw error;
    }
  };

  /** Simulators created in this session (or reported by simctl as never booted) get a longer first-boot timeout. */
  const freshlyCreatedUdids = new Set<string>();
  const neverBootedUdids = new Set<string>();

  const waitForSimulatorBootStatus = async (device: Pick<IosSimulatorDevice, "udid" | "name">) => {
    const firstBoot = freshlyCreatedUdids.has(device.udid) || neverBootedUdids.has(device.udid);
    const timeoutMs = firstBoot ? SIMCTL_FIRST_BOOTSTATUS_TIMEOUT_MS : SIMCTL_BOOTSTATUS_TIMEOUT_MS;
    await runSimctlWithTimeout(
      ["bootstatus", device.udid, "-b"],
      timeoutMs,
      `Simulator ${device.name} did not become ready within ${Math.round(timeoutMs / 1000)}s. CoreSimulator may be stuck; run \`${BRAND.CLI} apple stop\` and launch again.`,
    );
    freshlyCreatedUdids.delete(device.udid);
    neverBootedUdids.delete(device.udid);
  };

  /**
   * Simulators booted here for a work copy (a chat on another machine), by
   * udid → the copy's lane id. When the copy goes, they go back powered off,
   * as they were (`releaseWorkCopyDevice`). In memory: a restart forgets it.
   */
  const bootedForWorkCopy = new Map<string, string>();
  const noteBootFor = (laneId: string | null | undefined, udid: string, bootedNow: boolean): void => {
    if (bootedNow && laneId && isRemoteWorkLaneId(laneId)) bootedForWorkCopy.set(udid, laneId);
  };
  /**
   * Every boot and power-off goes through here, so the helper reset, the
   * recording stop and the device-list refresh cannot be left out of a path.
   * Lambdas, because the functions they call are declared further down.
   */
  const power = createSimulatorPower({
    run: (file, commandArgs, options) => run(file, commandArgs, options),
    waitForBootStatus: (device) => waitForSimulatorBootStatus(device),
    invalidateDeviceList: () => invalidateDeviceList(),
    resetHelperDevice: (udid, reason) => {
      // Every ADE boot passes here: a device ADE powered off earlier is on
      // again, so its "ADE powered this off" note is no longer true.
      if (reason === "boot") laneMaintenance().clearPowerOff(udid);
      // Also the one place that knows the boot really happened: a device that
      // was already up keeps its record, and a person's boot records nobody.
      // A shutdown leaves it: the shutdown can fail, and the record goes once
      // the device is seen off.
      if (reason === "boot") laneMaintenance().recordBootedBy(udid, agentCallChat.getStore() ?? null);
      if (reason !== "boot") abortBuildsForDevice(udid, `Simulator ${udid} was powered off.`);
      return resetHelperDevice(udid, reason);
    },
    stopDeviceRecording: (udid, reason) => stopDeviceRecording(udid, reason),
  });

  /**
   * Boot a shut-down simulator and wait until CoreSimulator says it is ready.
   *
   * Only explicit starts come here: `deviceStart`, a launch, the hub's boot,
   * and `startStream` when its caller passed `boot: true`. A viewer that only
   * wants to watch gets `APPLE_DEVICE_OFF` instead (see `startStream`).
   *
   * The one boot path for a lane's own device, so a boot for a work copy is
   * always noted (`bootedForWorkCopy`). Answers whether this call booted it.
   */
  const ensureDeviceBooted = async (device: IosSimulatorDevice, laneId?: string | null): Promise<boolean> => {
    const bootedNow = await power.bootDevice(device);
    noteBootFor(laneId, device.udid, bootedNow);
    return bootedNow;
  };

  /**
   * Powered off, as `simctl list` says it. "Booting" is not off: a viewer
   * that arrives mid-boot waits for it rather than being told to press Start.
   */
  const isDeviceOff = (device: IosSimulatorDevice): boolean =>
    device.state === "Shutdown" || device.state === "Shutting Down";

  /** Drop the cached `simctl list` after ADE changed a device's power. */
  const invalidateDeviceList = (): void => {
    cachedDevices = { ...cachedDevices, computedAt: 0 };
  };

  const terminateAppBeforeInstall = async (device: IosSimulatorDevice, bundleId?: string | null): Promise<void> => {
    const target = bundleId?.trim();
    if (!target) return;
    try {
      await run("xcrun", ["simctl", "terminate", device.udid, target], {
        timeoutMs: SIMCTL_PRE_INSTALL_TERMINATE_TIMEOUT_MS,
      });
    } catch (error) {
      if (isTerminatedByTimeout(error)) {
        args.logger.warn("ios_simulator.pre_install_terminate_timeout", {
          udid: device.udid,
          bundleId: target,
          timeoutMs: SIMCTL_PRE_INSTALL_TERMINATE_TIMEOUT_MS,
        });
      }
    }
  };

  const installAppOnSimulator = async (device: IosSimulatorDevice, appBundle: string, bundleId?: string | null) => {
    await terminateAppBeforeInstall(device, bundleId);
    const targetFlag = bundleId?.trim() ? `--bundle-id ${bundleId.trim()}` : "--bundle-id <id>";
    await runSimctlWithTimeout(
      ["install", device.udid, appBundle],
      SIMCTL_INSTALL_TIMEOUT_MS,
      `Timed out installing the app on ${device.name} after ${Math.round(SIMCTL_INSTALL_TIMEOUT_MS / 1000)}s. CoreSimulator did not respond; try \`${BRAND.CLI} apple terminate ${targetFlag}\` and \`${BRAND.CLI} apple relaunch ${targetFlag}\` first, or shut down that simulator and launch again.`,
    );
  };

  const onXcodeMcpBridgeTerminated = (bridge: XcodeMcpBridge, reason: Error): void => {
    if (xcodeMcpBridge === bridge) xcodeMcpBridge = null;
    disposeXcodeMcpBridge(bridge, reason);
  };

  const getXcodeMcpBridge = (): XcodeMcpBridge => {
    if (xcodeMcpBridge && xcodeMcpBridge.child.exitCode == null && xcodeMcpBridge.child.signalCode == null) {
      return xcodeMcpBridge;
    }
    xcodeMcpBridge = createXcodeMcpBridge(onXcodeMcpBridgeTerminated);
    return xcodeMcpBridge;
  };

  const callXcodeMcpTool = async (toolName: string, toolArgs: Record<string, unknown>, timeoutMs: number): Promise<unknown> => {
    const bridge = getXcodeMcpBridge();
    await ensureXcodeMcpInitialized(bridge);
    return sendXcodeMcpRequest(bridge, "tools/call", {
      name: toolName,
      arguments: toolArgs,
    }, timeoutMs, `Xcode MCP ${toolName}`);
  };

  /**
   * Which simulator an implicit device tool acts on.
   *
   * The precedence matches `computeStatus`: the app session is the most
   * specific claim, then the device session. Without the device session here, a
   * chat that opened a non-default simulator and never launched an app had
   * every `appearance`, `location` or `log` call fall through to "the first
   * booted iPhone", which is another device as soon as two are up.
   */
  const resolveControlDeviceUdid = async (deviceUdid: string | null | undefined, runtime: LaneRuntime): Promise<string> => {
    const udid = deviceUdid?.trim()
      || runtime.activeSession?.deviceUdid
      || runtime.hub?.getDeviceSession()?.deviceUdid
      || runtime.streamStatus.deviceUdid
      // The lane's own device, even when nothing has claimed it yet: a lane
      // that ran `device-create` and then `tap` means that device, and falling
      // through to "the first booted iPhone" would drive another lane's screen.
      || laneDevices.get(runtime.key)?.udid;
    if (udid) return udid;
    return (await resolveDevice(null, runtime)).udid;
  };

  /**
   * The device this lane has a claim on, widest claim first, or null.
   *
   * For the stop paths. Unlike `resolveControlDeviceUdid` it never falls back
   * to "whatever iPhone is booted": stopping a simulator this lane never
   * claimed is not a reasonable reading of "stop my device".
   */
  const claimedDeviceUdid = (runtime: LaneRuntime): string | null =>
    laneDevices.get(runtime.key)?.udid
    || runtime.activeSession?.deviceUdid
    || runtime.hub?.getDeviceSession()?.deviceUdid
    || runtime.streamStatus.deviceUdid
    || null;

  /**
   * How long one queued control may hold the input queue.
   *
   * The queue is serial on purpose — two overlapping taps on one digitizer is
   * not a gesture — but serial means one wedged command is every later tap's
   * problem. The helper's own request timeout is 30s, which is LONGER than the
   * desktop's 25s action timeout, so before this a single stuck `touch`
   * produced a caller that had already given up and a queue that kept every
   * subsequent tap waiting behind it: the storm of identical
   * `ade/actions/call` timeouts in the round-2 log. A control that has not
   * answered in eight seconds is not going to; the caller hears that, and the
   * queue moves on.
   */
  const CONTROL_TIMEOUT_MS = 8_000;

  /**
   * `timeoutMs` overrides the per-input budget for the few controls that are
   * multi-step by design (App Store shots fold twice). The race does not
   * cancel the work, so a budget that is too short would release the queue
   * while the device is still moving.
   */
  const enqueueControl = async <T>(action: string, runControl: () => Promise<T>, timeoutMs = CONTROL_TIMEOUT_MS): Promise<T> => {
    const queuedAt = Date.now();
    const task = controlQueue.then(async () => {
      const startedAt = Date.now();
      const queuedMs = startedAt - queuedAt;
      let expiry: ReturnType<typeof setTimeout> | null = null;
      try {
        const result = await Promise.race([
          runControl(),
          new Promise<never>((_resolve, reject) => {
            expiry = setTimeout(() => {
              reject(new Error(
                `The simulator did not accept ${action} within ${Math.round(timeoutMs / 1000)}s.`,
              ));
            }, timeoutMs);
            (expiry as unknown as { unref?: () => void }).unref?.();
          }),
        ]);
        args.logger.debug("ios_simulator.control_completed", {
          action,
          queuedMs,
          durationMs: Date.now() - startedAt,
        });
        return result;
      } catch (error) {
        args.logger.debug("ios_simulator.control_failed", {
          action,
          queuedMs,
          durationMs: Date.now() - startedAt,
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      } finally {
        if (expiry) clearTimeout(expiry);
      }
    });
    controlQueue = task.then(() => undefined, () => undefined);
    return task;
  };

  const emitLaunchProgress = (
    launchId: string,
    step: IosSimulatorLaunchStepId,
    status: IosSimulatorLaunchStepStatus,
    message: string,
    detail?: string | null,
    extra: Partial<Pick<IosSimulatorLaunchProgress, "deviceUdid" | "targetId" | "buildRoot">> = {},
  ): IosSimulatorLaunchProgress => {
    const owner = launchOwners.get(launchId) ?? null;
    const progress: IosSimulatorLaunchProgress = {
      launchId,
      step,
      status,
      message,
      detail: detail ?? null,
      chatSessionId: owner?.chatSessionId ?? null,
      laneId: owner?.laneId ?? null,
      deviceUdid: extra.deviceUdid ?? null,
      targetId: extra.targetId ?? null,
      buildRoot: extra.buildRoot ?? null,
      updatedAt: nowIso(),
    };
    emit({ type: "launch-progress", progress });
    return progress;
  };

  const resolveProjectRoot = (projectRoot?: string | null): string => {
    const raw = projectRoot?.trim();
    const resolved = raw
      ? path.resolve(raw)
      : path.resolve(args.projectRoot);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Project root ${resolved} does not exist.`);
    }
    return resolved;
  };

  /**
   * Resolves a lane to its worktree, or throws. Returns null only for "no lane
   * was named" — a named-but-unresolvable lane is an error, never a fallback:
   * quietly returning the primary checkout is how a lane agent builds and
   * screenshots code it never wrote and reports the result as verified.
   */
  const resolveLaneRoot = async (laneId?: string | null): Promise<string | null> => {
    const trimmed = laneId?.trim();
    if (!trimmed) return null;
    // A chat on another machine builds in its work copy here.
    if (isRemoteWorkLaneId(trimmed)) {
      const copy = findRemoteWorkCopyForLane(args.projectRoot, trimmed);
      if (!copy) throw new IosSimulatorLaneUnresolvedError(trimmed);
      return path.resolve(copy.path);
    }
    if (!args.resolveLaneWorktreePath) throw new IosSimulatorLaneUnresolvedError(trimmed);
    let worktreePath: string | undefined;
    try {
      worktreePath = (await args.resolveLaneWorktreePath(trimmed))?.trim();
    } catch (error) {
      args.logger.debug("ios_simulator.lane_worktree_resolve_failed", {
        laneId: trimmed,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new IosSimulatorLaneUnresolvedError(trimmed);
    }
    if (!worktreePath) throw new IosSimulatorLaneUnresolvedError(trimmed);
    const resolved = path.resolve(worktreePath);
    if (!fs.existsSync(resolved)) throw new IosSimulatorLaneUnresolvedError(trimmed);
    return resolved;
  };

  /**
   * Build root precedence: an explicit projectRoot wins, then the caller's lane
   * worktree, then the service's own root. Without the lane step an agent
   * working in a lane builds and screenshots the primary checkout, so "verify
   * my change" passes on code the agent never wrote.
   */
  const resolveScopedRoot = async (scope: RootScope = {}): Promise<string> => {
    const explicit = scope.projectRoot?.trim();
    if (explicit) return resolveProjectRoot(explicit);
    const laneRoot = await resolveLaneRoot(scope.laneId);
    return laneRoot ?? resolveProjectRoot(null);
  };

  // Release and Expo accept synchronous DerivedData callbacks. Resolve
  // provider mounts first, before handing them the build root.
  const prepareBuildCache = async (root: string, laneId?: string | null, scopeRoot = root, use: "simulator" | "sibling" = "simulator"): Promise<string> => {
    const owner = laneId ? await resolveLaneRoot(laneId).catch(() => null) : null;
    return appleLaneBuildDerivedDataPath(root, owner ?? scopeRoot, use);
  };
  const resolveBuildRoot = async (scope: RootScope): Promise<string> => {
    const root = await resolveScopedRoot(scope);
    await prepareBuildCache(root, scope.laneId, root, "sibling");
    return root;
  };

  const resolveAgentProjectRoot = async (scope: RootScope & { agentCaller?: boolean }): Promise<string> => {
    if (!scope.agentCaller) return resolveScopedRoot(scope);
    const workspace = await resolveScopedRoot({ laneId: scope.laneId });
    return appleWorkspacePath(workspace, scope.projectRoot ?? ".");
  };

  /**
   * A folder an agent named outside its lane's worktree: the one rule in
   * `resolveAppleNamedFolder` (its own lane, or a standalone folder outside
   * this project; never another lane, the primary checkout or another DAEX
   * project). `write` also refuses a subfolder of an unrelated repository.
   */
  const resolveAgentNamedRoot = async (
    requested: string,
    laneId: string | null,
    mode: "read" | "write" = "write",
  ): Promise<{ path: string; insideLane: boolean; repoTop: string | null }> => resolveAppleNamedFolder({
    requested,
    // A lane with no worktree has nothing to be inside: the folder is judged on its own.
    laneRoot: laneId ? await resolveLaneRoot(laneId).catch(() => null) : null,
    projectRoot: args.projectRoot,
    mode,
    gitRead: async (cwd, gitArgs) => {
      try {
        const { stdout } = await run("git", ["-C", cwd, ...gitArgs], { timeoutMs: 5_000, env: APPLE_GIT_ENV });
        const value = stdout.trim();
        if (!value) return null;
        const resolved = path.resolve(cwd, value);
        try {
          return fs.realpathSync.native(resolved);
        } catch {
          return resolved;
        }
      } catch (error) {
        // "No repository" is an answer; any other failure means git could not be asked.
        const detail = error && typeof error === "object"
          ? `${String((error as { stderr?: unknown }).stderr ?? "")} ${error instanceof Error ? error.message : ""}`
          : String(error);
        return isNotAGitRepository(detail) ? null : undefined;
      }
    },
  });

  /**
   * The root an agent's `expo preview --project-root <dir>` runs from.
   *
   * No root: the lane's worktree. A relative one: inside the lane's worktree.
   * An absolute one from an agent on this computer (`localCaller`, set by the
   * brain): its own lane, or a standalone app folder outside this project
   * (`resolveAgentNamedRoot`, read mode), so a person's own `expo init` app
   * previews on the lane's simulator. A chat on another computer or an outside
   * AI app keeps the lane's worktree, as before: a path from its machine means
   * nothing here, and it may not read this one's folders.
   */
  const agentExpoPreviewRoot = async (
    callArgs: Record<string, unknown>,
    laneId: string,
  ): Promise<{ projectRoot: null; [AGENT_CHECKED_PROJECT_ROOT]?: string }> => {
    const requested = typeof callArgs.projectRoot === "string" ? callArgs.projectRoot.trim() : "";
    if (!requested) return { projectRoot: null };
    // A chat on another computer or an outside AI app keeps the lane's worktree, as before.
    if (path.isAbsolute(requested) && callArgs.localCaller !== true) return { projectRoot: null };
    // Write mode: a preview syncs Expo's skills into the folder and may install packages there.
    const root = await agentCheckedRoot(callArgs, laneId, "write");
    if (!isPathInside(root, await resolveScopedRoot({ laneId }))) {
      // The app folder the preview runs in (and may install into), checked
      // too: an allowed folder can hold another project in a subfolder.
      const appDir = await resolveExpoAppDir(root, typeof callArgs.path === "string" ? callArgs.path : null);
      if (appDir !== root) await resolveAgentNamedRoot(appDir, laneId, "read");
    }
    return { projectRoot: null, [AGENT_CHECKED_PROJECT_ROOT]: root };
  };

  /**
   * The root an agent's device action builds or reads from (`launch
   * --project-root`, `test`, `expo preview`): a relative one inside the lane's
   * worktree; an absolute one only from an agent on this computer
   * (`localCaller`) and only where `resolveAgentNamedRoot` allows it. A build
   * may name an app folder inside an unrelated repository (read mode: its
   * cache is DAEX's own `.ade/cache`, as in a lane); a preview may not. Before
   * this, `launch` and `test` built whatever folder an agent named, the
   * primary checkout included.
   */
  const agentCheckedRoot = async (
    callArgs: Record<string, unknown>,
    laneId: string,
    mode: "read" | "write" = "read",
  ): Promise<string> => {
    const requested = String(callArgs.projectRoot ?? "").trim();
    // Before the first disk access below (`realpathOrSelf`).
    if (isNetworkPath(requested)) throw new AdeExpectedError(appleNetworkPathRefusal(requested), "user");
    const laneRoot = await resolveScopedRoot({ laneId });
    if (!path.isAbsolute(requested)) return appleWorkspacePath(laneRoot, requested);
    // The hot path: a shell with no chat sends its own worktree with every tap.
    // Inside the lane and outside its `.ade` / `.daex` (where other lanes'
    // worktrees nest) needs no git: it is the lane's own tree.
    const realLane = realpathOrSelf(laneRoot);
    const realRequested = realpathOrSelf(requested);
    const below = path.relative(realLane, realRequested);
    if (isPathInside(realRequested, realLane) && !below.split(path.sep).some((part) => part === ".ade" || part === ".daex")) {
      return appleWorkspacePath(laneRoot, requested);
    }
    if (callArgs.localCaller !== true) {
      throw new AdeExpectedError(
        `${requested} is outside this lane, and a chat on another computer uses only its own lane here. Leave out --project-root.`,
        "user",
      );
    }
    return (await resolveAgentNamedRoot(requested, laneId, mode)).path;
  };

  /**
   * Same precedence, plus the active session as the *last* resort.
   *
   * The session fallback belongs after the caller's own scope, not merged into
   * it: `{ projectRoot: arg.projectRoot ?? session.projectRoot, laneId: ... }`
   * lets a session that carries a projectRoot beat a caller who explicitly
   * named a different lane, so `screenshot --lane B` captured lane A's build
   * root. Either caller field present means the caller has said which tree they
   * mean, and the session is ignored entirely.
   */
  const resolveScopedRootForSession = async (scope: RootScope = {}, runtime?: LaneRuntime): Promise<string> => {
    const callerScoped = Boolean(scope.projectRoot?.trim() || scope.laneId?.trim());
    if (callerScoped) return resolveScopedRoot(scope);
    const session = (runtime ?? resolveRuntime({})).activeSession;
    return resolveScopedRoot({
      projectRoot: session?.projectRoot,
      laneId: session?.laneId,
    });
  };

  const setStreamStopped = (runtime: LaneRuntime, error: string | null = null): IosSimulatorStreamStatus => {
    runtime.streamStatus = {
      ...runtime.streamStatus,
      running: false,
      backend: null,
      requestedBackend: null,
      fallbackReason: null,
      degradationReason: null,
      fps: null,
      targetFps: null,
      frameCount: null,
      lastError: error,
      error: error ? { code: "stream-stopped", exitCode: null, signal: null } : null,
      streamUrl: null,
      averageLatencyMs: null,
      latencyP50Ms: null,
      latencyP95Ms: null,
      helperPid: null,
      inputBackend: null,
    };
    return runtime.streamStatus;
  };

  const computeListDevices = async (): Promise<IosSimulatorDevice[]> => {
    const devices: IosSimulatorDevice[] = (await listInstalledSimulators())
      .map(({ udid, name, runtime, state }) => ({ udid, name, runtime, state, isAvailable: true }));
    return devices.sort((a, b) => {
      if (a.state === "Booted" && b.state !== "Booted") return -1;
      if (b.state === "Booted" && a.state !== "Booted") return 1;
      return a.name.localeCompare(b.name);
    });
  };

  const listDevices = async (): Promise<IosSimulatorDevice[]> => {
    const nowMs = Date.now();
    if (cachedDevices.inflight) return cachedDevices.inflight;
    if (nowMs - cachedDevices.computedAt < DEVICE_LIST_THROTTLE_MS && cachedDevices.computedAt !== 0) {
      return cachedDevices.value;
    }
    const inflight = computeListDevices()
      .then((value) => {
        cachedDevices = { value, computedAt: Date.now(), inflight: null };
        return value;
      })
      .catch((error) => {
        cachedDevices = { ...cachedDevices, inflight: null };
        throw error;
      });
    cachedDevices = { ...cachedDevices, inflight };
    return inflight;
  };

  const listProjectLaunchTargets = async (projectRoot: string): Promise<IosSimulatorLaunchTarget[]> => {
    const projectPaths = await discoverXcodeProjectPaths(projectRoot);

    const targets: IosSimulatorLaunchTarget[] = [];
    for (const projectPath of projectPaths) {
      const appTargets = readApplicationTargets(projectPath);
      for (const appTarget of appTargets) {
        const relativeProject = relativeToRoot(projectRoot, projectPath);
        for (const scheme of schemesForApplicationTarget(projectPath, appTarget)) {
          const bundleId = scheme === ADE_IOS_SCHEME && relativeProject === ADE_IOS_PROJECT
            ? ADE_IOS_BUNDLE_ID
            : null;
          targets.push({
            // appTarget.id is the PBXNativeTarget id — including it in the
            // target id keeps two app targets that share a scheme (or a scheme
            // whose name differs from the produced `.app`) from collapsing
            // onto the same id and confusing findAppBundle().
            id: targetId(["project", relativeProject, scheme, appTarget.id]),
            kind: "project",
            name: appTarget.productName || appTarget.targetName || scheme,
            bundleId,
            detail: scheme === appTarget.targetName
              ? `${scheme} · ${relativeProject}`
              : `${scheme} · ${relativeProject} · target ${appTarget.targetName}`,
            projectPath: relativeProject,
            scheme,
            productName: appTarget.productName || appTarget.targetName || null,
            appTargetId: appTarget.id,
            appBundlePath: null,
            installed: false,
            canBuild: true,
            canLaunch: true,
            source: "xcode-project",
          });
        }
      }
    }
    return targets;
  };

  const listBuiltLaunchTargets = async (projectRoot: string): Promise<IosSimulatorLaunchTarget[]> => {
    const derivedDataPath = await appleLaneBuildDerivedDataPath(projectRoot, projectRoot, "discovery");
    const productRoot = path.join(derivedDataPath, "Build", "Products", "Debug-iphonesimulator");
    const appBundles = await findAppBundles(productRoot);
    const targets: IosSimulatorLaunchTarget[] = [];
    for (const appBundle of appBundles) {
      const infoPlist = path.join(appBundle, "Info.plist");
      const bundleId = await readPlistValue(infoPlist, "CFBundleIdentifier");
      if (!bundleId) continue;
      const displayName = await readPlistValue(infoPlist, "CFBundleDisplayName")
        ?? await readPlistValue(infoPlist, "CFBundleName")
        ?? path.basename(appBundle, ".app");
      targets.push({
        id: targetId(["built", appBundle, bundleId]),
        kind: "built",
        name: displayName,
        bundleId,
        detail: `${bundleId} · ${relativeToRoot(projectRoot, appBundle)}`,
        projectPath: null,
        scheme: null,
        productName: path.basename(appBundle, ".app") || null,
        appTargetId: null,
        appBundlePath: appBundle,
        installed: false,
        canBuild: false,
        canLaunch: true,
        source: "derived-data",
      });
    }
    return targets;
  };

  /**
   * Apps installed on the simulator. Apple's own apps are left out of lists
   * (pickers show the person's apps), except `systemBundleId`: a caller that
   * names Settings or Safari by its bundle id gets it.
   */
  const listInstalledLaunchTargets = async (
    deviceUdid?: string | null,
    options: { systemBundleId?: string | null } = {},
  ): Promise<IosSimulatorLaunchTarget[]> => {
    if (!deviceUdid || !cachedCommandExists("xcrun")) return [];
    let stdout = "";
    try {
      ({ stdout } = await run("xcrun", ["simctl", "listapps", deviceUdid], { timeoutMs: 20_000 }));
    } catch {
      return [];
    }
    const targets: IosSimulatorLaunchTarget[] = [];
    const entries = stdout.matchAll(/"([^"]+)"\s*=\s*\{([\s\S]*?)\n\s*\};/g);
    for (const match of entries) {
      const bundleId = match[1];
      const body = match[2] ?? "";
      if (!bundleId || (bundleId.startsWith("com.apple.") && bundleId !== options.systemBundleId)) continue;
      const name =
        /CFBundleDisplayName\s*=\s*"([^"]+)";/.exec(body)?.[1]
        ?? /CFBundleName\s*=\s*"([^"]+)";/.exec(body)?.[1]
        ?? bundleId;
      targets.push({
        id: targetId(["installed", deviceUdid, bundleId]),
        kind: "installed",
        name,
        bundleId,
        detail: `${bundleId} · installed on selected simulator`,
        projectPath: null,
        scheme: null,
        productName: null,
        appTargetId: null,
        appBundlePath: null,
        installed: true,
        canBuild: false,
        canLaunch: true,
        source: "simctl-listapps",
      });
    }
    return targets;
  };

  /**
   * XcodeGen for a build: only in the folder of the project the caller named
   * (`projectPath`, or the project a `targetId` encodes), else everywhere.
   */
  const xcodeGenOptions = (named: { projectPath?: string | null; targetId?: string | null }): XcodeGenOptions => {
    const decoded = decodeTargetId(named.targetId);
    const projectPath = named.projectPath?.trim() || (decoded[0] === "project" ? decoded[1] ?? null : null);
    return { run: (command, commandArgs, options) => run(command, commandArgs, options), logger: args.logger, projectPath };
  };

  const listLaunchTargets = async (targetArgs: IosSimulatorListLaunchTargetsArgs = {}): Promise<IosSimulatorLaunchTarget[]> => {
    const projectRoot = await resolveScopedRoot(targetArgs);
    // A chat's work copy is ADE's own, so a list there may write: XcodeGen
    // makes the projects of its `project.yml` specs first, or an XcodeGen-only
    // app would list nothing. A lane's own checkout is only read.
    const laneId = targetArgs.laneId?.trim();
    if (laneId && isRemoteWorkLaneId(laneId) && !targetArgs.projectRoot) {
      await generateXcodeGenProjects(projectRoot, xcodeGenOptions({})).catch((error: unknown) => {
        args.logger.warn("apple.xcodegen_before_list_failed", { laneId, error: error instanceof Error ? error.message : String(error) });
      });
    }
    const [projectTargets, builtTargets, installedTargets] = await Promise.all([
      listProjectLaunchTargets(projectRoot),
      listBuiltLaunchTargets(projectRoot),
      listInstalledLaunchTargets(targetArgs.deviceUdid ?? resolveRuntime(targetArgs).activeSession?.deviceUdid),
    ]);
    const byKey = new Map<string, IosSimulatorLaunchTarget>();
    const priority = { project: 0, built: 1, installed: 2 } satisfies Record<IosSimulatorLaunchTarget["kind"], number>;
    for (const target of [...projectTargets, ...builtTargets, ...installedTargets]) {
      const key = target.bundleId ?? target.id;
      const existing = byKey.get(key);
      if (!existing || priority[target.kind] < priority[existing.kind]) byKey.set(key, target);
    }
    return Array.from(byKey.values()).sort((a, b) => {
      if (a.kind === "project" && b.kind !== "project") return -1;
      if (b.kind === "project" && a.kind !== "project") return 1;
      return a.name.localeCompare(b.name);
    });
  };

  /**
   * Which simulator a call means.
   *
   * A lane that owns a device always means that device, and it is checked
   * before the "newest booted iPhone" ranking below: with two lanes running,
   * the ranking is a coin flip that silently drives the wrong screen.
   */
  /**
   * Why simctl no longer lists a device as available, and what to do: its
   * runtime went missing mid-session (`runtime profile not found`), or the
   * device was deleted. Read from the full list, unavailable devices
   * included; null when that read fails too.
   */
  const explainUnavailableDevice = async (udid: string, laneOwned = false): Promise<string | null> => {
    if (process.platform !== "darwin" || !cachedCommandExists("xcrun")) return null;
    // A lane's kept device blocks device-create until it is let go of, so that comes first.
    const replace = laneOwned
      ? `run \`${BRAND.CLI} apple device-delete\` (or device-detach) first, then device-create on an installed runtime`
      : `run \`${BRAND.CLI} apple devices\` and pick or create another`;
    try {
      const { stdout } = await run("xcrun", ["simctl", "list", "devices", "--json"], { timeoutMs: 15_000 });
      const listed = parseSimctlDevices(stdout).get(udid);
      if (!listed) return `simctl no longer lists it (deleted). To replace it, ${replace}.`;
      if (listed.isAvailable) return null;
      const why = listed.availabilityError ?? "simctl marks it unavailable";
      return /runtime/i.test(why)
        ? `Its ${listed.runtime} runtime is missing or unavailable (simctl: ${why}). Reinstall that runtime in Xcode > Settings > Components, or ${replace}.`
        : `simctl: ${why}. To replace it, ${replace}.`;
    } catch (error) {
      args.logger.warn("apple.device_availability_read_failed", { udid, error: getErrorMessage(error) });
      return null;
    }
  };

  const resolveDevice = async (deviceUdid?: string | null, runtime?: LaneRuntime): Promise<IosSimulatorDevice> => {
    const devices = await listDevices();
    if (deviceUdid) {
      const exact = devices.find((device) => device.udid === deviceUdid);
      if (exact) return exact;
      const why = await explainUnavailableDevice(deviceUdid);
      throw markExpected(new Error(`Simulator device ${deviceUdid} is not available.${why ? ` ${why}` : ""}`), "environment");
    }
    const laneDevice = runtime ? laneDevices.get(runtime.key) : null;
    if (laneDevice) {
      const owned = devices.find((device) => device.udid === laneDevice.udid);
      if (owned) return owned;
      const why = await explainUnavailableDevice(laneDevice.udid, true);
      throw markExpected(new Error(why
        ? `Lane ${runtime?.key ?? ""} owns simulator ${laneDevice.name} (${laneDevice.udid}), which is no longer available. ${why}`
        : `Lane ${runtime?.key ?? ""} owns simulator ${laneDevice.name} (${laneDevice.udid}), which is no longer available. Run device-delete and create one again.`), "environment");
    }
    // No device of its own (a folder outside a lane): never borrow a lane's
    // simulator (this project's or one DAEX made for another), and an iPhone
    // beats an already running iPad, so a phone app never opens on a tablet.
    const owned = new Set(laneDevices.list().map((device) => device.udid));
    const free = devices.filter((device) => !owned.has(device.udid) && !looksLikeAdeDeviceName(device.name));
    const ranked = [...free].sort((a, b) => {
      const aIphone = /iphone/i.test(a.name) ? 1 : 0;
      const bIphone = /iphone/i.test(b.name) ? 1 : 0;
      if (aIphone !== bIphone) return bIphone - aIphone;
      if (a.state === "Booted" && b.state !== "Booted") return -1;
      if (b.state === "Booted" && a.state !== "Booted") return 1;
      const versionDelta = appleRuntimeScore(b.runtime) - appleRuntimeScore(a.runtime);
      if (versionDelta !== 0) return versionDelta;
      return a.name.localeCompare(b.name);
    });
    const fallback = ranked[0];
    if (!fallback) {
      throw markExpected(new Error(devices.length > 0
        ? `Every simulator on this Mac belongs to a lane. Run \`${BRAND.CLI} apple start\` in a lane to make one for this app.`
        : "No available iOS Simulator devices were found."), "environment");
    }
    return fallback;
  };

  /**
   * Probes for a real Simulator.app instead of reporting "available" for every
   * macOS. Filesystem checks only, cached: the status path runs every ~500ms
   * while the drawer is open. Screen-recording permission is a separate,
   * desktop-layer concern.
   */
  const findSimulatorApp = (): string | null => {
    if (process.platform !== "darwin") return null;
    const cached = simulatorAppCache;
    if (cached && Date.now() - cached.checkedAt < TOOL_STATUS_CACHE_MS) return cached.path;
    const developerDir = process.env.DEVELOPER_DIR?.trim();
    const xcodeContentsDir = developerDir && path.basename(developerDir) === "Developer"
      ? path.dirname(developerDir)
      : null;
    const candidates = [
      developerDir ? path.join(developerDir, "Applications", "Simulator.app") : null,
      xcodeContentsDir ? path.join(xcodeContentsDir, "Applications", "DeviceHub.app") : null,
      "/Applications/Xcode.app/Contents/Developer/Applications/Simulator.app",
      // Xcode 27+ replaced Simulator.app with DeviceHub.app under Xcode.app/Contents/Applications.
      "/Applications/Xcode.app/Contents/Applications/DeviceHub.app",
      "/Applications/Simulator.app",
      "/Applications/DeviceHub.app",
    ].filter((candidate): candidate is string => Boolean(candidate));
    const found = candidates.find((candidate) => {
      try {
        return fs.existsSync(candidate);
      } catch {
        return false;
      }
    }) ?? null;
    simulatorAppCache = { path: found, checkedAt: Date.now() };
    return found;
  };

  const buildToolStatuses = (helperInfo: AppleHelperToolInfo): IosSimulatorToolStatus[] => {
    const isDarwin = process.platform === "darwin";
    const xcrunAvailable = isDarwin && cachedCommandExists("xcrun");
    const xcodebuildAvailable = isDarwin && cachedCommandExists("xcodebuild");
    const simulatorAppPath = findSimulatorApp();
    return [
      {
        name: "xcrun",
        available: xcrunAvailable,
        detail: xcrunAvailable
          ? "Available for simulator boot, install, launch, screenshots, and built-in snapshot preview."
          : isDarwin
            ? "Xcode command line tools are not on PATH."
            : "Only available on macOS.",
        installHint: isDarwin ? INSTALL_HINT_XCODE_CLI : "iOS Simulator control requires macOS.",
      },
      {
        name: "xcodebuild",
        available: xcodebuildAvailable,
        detail: xcodebuildAvailable
          ? "Available for building iOS apps."
          : isDarwin
            ? "Install Xcode to build iOS apps."
            : "Only available on macOS.",
        installHint: isDarwin ? INSTALL_HINT_XCODE : "iOS Simulator control requires macOS.",
      },
      {
        name: "simulator_window",
        available: Boolean(simulatorAppPath),
        detail: simulatorAppPath
          ? `${path.basename(simulatorAppPath)} found at ${simulatorAppPath}.`
          : isDarwin
            ? "Simulator.app / DeviceHub.app was not found. Install Xcode, then run xcode-select --install."
            : "Simulator window mirroring is only available on macOS.",
        installHint: isDarwin ? INSTALL_HINT_XCODE : "iOS Simulator control requires macOS.",
      },
      {
        name: "helper",
        available: helperInfo.present && helperClient?.refusedProtocol() == null,
        detail: helperClient?.refusedProtocol() != null
          ? simHelperProtocolMessage(helperInfo.path, helperClient.refusedProtocol() as number)
          : helperInfo.present
          ? `Vendored simulator helper at ${helperInfo.path}${helperInfo.version == null ? "" : ` (protocol ${helperInfo.version})`}. Provides the live view, touch, typing, and the accessibility tree.`
          : isDarwin
            ? [`The simulator helper is not installed on this Mac (expected at ${helperInfo.path}).`, simHelperSearchSummary()].filter(Boolean).join(" ")
            : "The vendored simulator helper only runs on macOS.",
        installHint: isDarwin ? INSTALL_HINT_SIM_HELPER : "Apple device control requires macOS.",
      },
    ];
  };

  /** What `status.tools` and `status.helper` say about the vendored helper. */
  const helperToolInfo = (): AppleHelperToolInfo => {
    // Looking for the binary is about a hundred file checks, for a helper only a Mac can run.
    if (process.platform !== "darwin") return { present: false, path: "", version: null };
    // `helperClient` is read rather than created: `getStatus` runs every ~500ms
    // while the column is open, and a status poll must not be what starts a
    // subprocess.
    const client = helperClient;
    return {
      present: client ? client.exists() : fs.existsSync(helperBinaryPath()),
      path: helperBinaryPath(),
      version: client?.protocolVersion() ?? null,
    };
  };

  /**
   * The live view, as a status read reports it.
   *
   * Built from named fields rather than a spread of `streamStatus`: that object
   * carries the stream's address and token, and `getStatus` is on the action
   * allowlist, so a spread here would put a live token in every agent's poll.
   *
   * Read on the cached path too. It is in-memory and free, and a status whose
   * whole job is answering "what is going on right now" must not report a
   * stream that started a second ago as stopped.
   */
  const currentStatusStream = (runtime: LaneRuntime): IosSimulatorStatusStream => ({
    running: runtime.streamStatus.running,
    backend: runtime.streamStatus.backend,
    deviceUdid: runtime.streamStatus.deviceUdid,
    fps: runtime.streamStatus.fps,
    bitrateKbps: runtime.streamStatus.bitrateKbps ?? null,
    lastError: runtime.streamStatus.lastError,
  });

  /**
   * The lane's live recording, redacted to what a status reader needs.
   *
   * The path and the byte count are deliberately absent: status is polled into
   * transcripts and onto a phone, and the file is `record-list`'s to describe.
   */
  const currentStatusRecording = (runtime: LaneRuntime): IosSimulatorStatusRecording | null => {
    if (!runtime.key) return null;
    const record = recordings.active({ laneId: runtime.key });
    if (!record) return null;
    return {
      id: record.id,
      startedAt: record.startedAt,
      mode: record.mode,
      chatSessionId: record.chatSessionId,
    };
  };

  /** The lane has a simulator of its own, or a session on one: only then does its status need the device list. */
  const usesSimulator = (runtime: LaneRuntime): boolean => Boolean(
    runtime.activeSession
      || hub(runtime).getDeviceSession()
      || (runtime.key && laneDevices.list().some((device) => device.laneId === runtime.key)),
  );

  const computeStatus = async (runtime: LaneRuntime, options: { listDevices: boolean } = { listDevices: true }): Promise<IosSimulatorStatus> => {
    const isDarwin = process.platform === "darwin";
    if (isDarwin) await prewarmXcodeTools();
    const helperInfo = helperToolInfo();
    const tools = buildToolStatuses(helperInfo);
    // A listing that failed says nothing about the devices, so the last good
    // one stands and no device is reported as powered off.
    const listed = isDarwin && options.listDevices
      ? await listDevices().catch((error: unknown) => {
        // Once per outage: this read sits on a polled status.
        if (!runtime.deviceListingFailed) {
          args.logger.warn("apple.device_listing_failed", {
            laneId: runtime.key,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        runtime.deviceListingFailed = true;
        return null;
      })
      : [];
    if (listed && options.listDevices) {
      runtime.lastListedDevices = listed;
      runtime.deviceListingFailed = false;
    }
    const devices = listed ?? runtime.lastListedDevices ?? [];
    // An open device session names the device as surely as an app session does,
    // and it comes second only because an app session is the more specific
    // claim. The lane's own device comes next: a lane that created one and has
    // not launched anything still has a device to render.
    const deviceSession = hub(runtime).getDeviceSession();
    const laneDevice = laneDevices.get(runtime.key);
    const activeDevice = runtime.activeSession
      ? devices.find((device) => device.udid === runtime.activeSession?.deviceUdid) ?? null
      : deviceSession
        ? devices.find((device) => device.udid === deviceSession.deviceUdid) ?? null
        : laneDevice
          ? devices.find((device) => device.udid === laneDevice.udid) ?? null
          : devices.find((device) => device.state === "Booted" && /iphone/i.test(device.name)) ?? null;
    const xcrunAvailable = tools.find((tool) => tool.name === "xcrun")?.available ?? false;
    const xcodebuildAvailable = tools.find((tool) => tool.name === "xcodebuild")?.available ?? false;
    // Why a lane device ADE powered off is off, from the list read above: a
    // pane that polls the status must not pay a second `simctl list` for it.
    // A notice that cannot be built must not fail the status read; it is
    // logged so the failing read is not invisible.
    const powerOffNotices = isDarwin && listed && options.listDevices
      ? await devicePowerOffNotices(runtime.key, listed).catch((error: unknown) => {
        args.logger.warn("apple.device_power_off_notices_failed", {
          laneId: runtime.key,
          error: error instanceof Error ? error.message : String(error),
        });
        return [] as string[];
      })
      : [];
    return {
      platform: process.platform,
      supported: isDarwin && xcrunAvailable && xcodebuildAvailable,
      tools,
      activeDevice,
      activeSession: runtime.activeSession,
      remoteHolder: remoteHolderOf(runtime.activeSession?.chatSessionId ?? null),
      deviceSession,
      laneDevice: laneDevice ?? null,
      laneId: runtime.laneId,
      helper: helperInfo,
      ...(powerOffNotices.length ? { deviceNotices: powerOffNotices } : {}),
      // The same redaction rule as `getStreamStatus`: the shape, never the
      // address or the token.
      stream: currentStatusStream(runtime),
      recording: currentStatusRecording(runtime),
      // Round 5 §S4: an agent that has just landed in a lane learns what it may
      // do with the device from the call it already makes, instead of reading
      // source or guessing verb names. Same list the action allowlist spreads.
      capabilities: APPLE_AGENT_ACTIONS,
    };
  };

  const webKitWarnings = new WeakMap<object, { udid: string; warning: string | null; pending: boolean; openedAtMs: number }>();
  const webKitWarning = (elements: IosScreenElement[]) => elements.some((element) =>
    /a problem repeatedly occurred|reloaded because a problem occurred/i.test([element.label, element.value].join(" ")))
    ? "Safari reported a WebKit page failure. Reload the page or reopen the URL." : null;
  const getStatus = async (statusArgs: IosSimulatorStatusArgs = {}): Promise<IosSimulatorStatus> => {
    const runtime = resolveRuntime(statusArgs);
    // A chat that names no lane gets the one busy lane's session, not a device
    // list. Not kept for the next caller: it says nothing about the devices.
    if (statusArgs.known === true && !(identifyRuntime(statusArgs) && usesSimulator(runtime))) {
      return computeStatus(runtime, { listDevices: false });
    }
    const status = await readStatus(runtime);
    const report = webKitWarnings.get(runtime);
    if (!report || report.udid !== status.activeDevice?.udid) return status;
    // Check after a web navigation without prematurely consuming `pending` on
    // the first status poll before Safari finishes loading or surfaces an error.
    // `getScreenSnapshot` clears `pending`; otherwise keep checking until an
    // error is observed or the navigation settle window expires.
    if (report.pending) {
      const elapsedMs = Date.now() - report.openedAtMs;
      const tree = await readAccessibilityElements(report.udid).catch(() => null);
      if (tree) {
        const diag = detectIosWebDiagnostics(tree.elements);
        const found = webKitWarning(tree.elements)
          ?? (diag?.state === "error" ? (diag.errorText ?? diag.reason ?? "Safari reported a page load error.") : null);
        if (found) {
          report.warning = found;
          report.pending = false;
        } else if (elapsedMs >= WEBKIT_WARNING_SETTLE_WINDOW_MS) {
          report.pending = false;
        }
      } else if (elapsedMs >= WEBKIT_WARNING_SETTLE_WINDOW_MS) {
        report.pending = false;
      }
    }
    return report.warning && report === webKitWarnings.get(runtime)
      ? Object.assign({}, status, { lastSnapshotWarning: report.warning }) : status;
  };

  const readStatus = async (runtime: ReturnType<typeof resolveRuntime>): Promise<IosSimulatorStatus> => {
    const nowMs = Date.now();
    if (runtime.cachedStatus.inflight) return runtime.cachedStatus.inflight;
    if (nowMs - runtime.cachedStatus.computedAt < STATUS_THROTTLE_MS && runtime.cachedStatus.computedAt !== 0) {
      return {
        ...runtime.cachedStatus.value,
        remoteHolder: remoteHolderOf(runtime.activeSession?.chatSessionId ?? null),
        activeSession: runtime.activeSession,
        // Both of these are in-memory reads, so the throttle exists to spare
        // the `simctl` device list, not these. Serving them from the cache
        // would report a session or a stream that changed since it was built.
        deviceSession: hub(runtime).getDeviceSession(),
        laneDevice: laneDevices.get(runtime.key),
        stream: currentStatusStream(runtime),
        recording: currentStatusRecording(runtime),
      };
    }
    const inflight = computeStatus(runtime)
      .then((value) => {
        runtime.cachedStatus = { value, computedAt: Date.now(), inflight: null };
        return value;
      })
      .catch((error) => {
        runtime.cachedStatus = { ...runtime.cachedStatus, inflight: null };
        throw error;
      });
    runtime.cachedStatus = { ...runtime.cachedStatus, inflight };
    return inflight;
  };

  /**
   * The chat holding the lane's device, from memory alone.
   *
   * The same two claims `getStatus` reports (an app session first, then a
   * bare device session), without its `simctl` device list. A remote tap
   * checks ownership on every gesture, and the status throttle is 500 ms, so
   * reading the owner through `getStatus` put a `simctl` round trip in front
   * of most taps from a phone.
   */
  const getControlOwner = (ownerArgs: { laneId?: string | null } = {}): string | null => {
    const runtime = resolveRuntime(ownerArgs);
    // Trimmed and fallen through like the status projection: a blank app
    // claim must not hide a device session's.
    return runtime.activeSession?.chatSessionId?.trim()
      || hub(runtime).getDeviceSession()?.chatSessionId?.trim()
      || null;
  };

  /**
   * The device this lane holds a claim on, or null; never the "first booted
   * iPhone" fallback. Remote input targets only this, so a tap sent for a
   * lane with no device of its own cannot land on another lane's screen.
   */
  const getClaimedDevice = (claimArgs: { laneId?: string | null } = {}): string | null =>
    claimedDeviceUdid(resolveRuntime(claimArgs));

  /** Invalidate a lane's cached status after a state change. */
  const invalidateStatus = (runtime: LaneRuntime): void => {
    runtime.cachedStatus = { ...runtime.cachedStatus, computedAt: 0 };
  };

  const isXcodeRunning = async (): Promise<boolean> => {
    if (process.platform !== "darwin") return false;
    try {
      const { stdout } = await run("pgrep", ["-x", "Xcode"], { timeoutMs: 3_000 });
      return stdout.trim().length > 0;
    } catch {
      return false;
    }
  };

  const findMcpbridge = async (): Promise<boolean> => {
    if (process.platform !== "darwin" || !cachedCommandExists("xcrun")) return false;
    try {
      const { stdout } = await run("xcrun", ["--find", "mcpbridge"], { timeoutMs: 5_000 });
      return stdout.trim().length > 0;
    } catch {
      return false;
    }
  };

  const readXcodeVersion = async (): Promise<string | null> => {
    if (process.platform !== "darwin" || !cachedCommandExists("xcodebuild")) return null;
    try {
      const { stdout } = await run("xcodebuild", ["-version"], { timeoutMs: 5_000 });
      return stdout.trim().replace(/\n/g, " · ") || null;
    } catch {
      return null;
    }
  };

  const listXcodePreviewWindows = async (projectRoot: string): Promise<IosSimulatorPreviewWindow[]> => {
    const result = await callXcodeMcpTool("XcodeListWindows", {}, XCODE_MCP_APPROVAL_TIMEOUT_MS);
    const object = objectFromMcpResult(result);
    const message = typeof object.message === "string" ? object.message : textFromMcpResult(result);
    return parseXcodePreviewWindows(message, projectRoot).filter((window) => window.tabIdentifier);
  };

  const pickPreviewWindow = (windows: IosSimulatorPreviewWindow[], projectRoot: string): IosSimulatorPreviewWindow | null => {
    if (!windows.length) return null;
    const iosRoot = path.join(projectRoot, "apps", "ios");
    return [...windows]
      .map((window) => {
        const raw = `${window.workspacePath ?? ""}\n${window.raw}`.toLowerCase();
        let score = 0;
        if (raw.includes(projectRoot.toLowerCase())) score += 100;
        if (raw.includes(iosRoot.toLowerCase())) score += 80;
        if (raw.includes("ade.xcodeproj") || raw.includes("ade.xcworkspace")) score += 60;
        if (raw.includes("ade")) score += 20;
        return { window, score };
      })
      .sort((a, b) => b.score - a.score)[0]?.window ?? windows[0] ?? null;
  };

  /**
   * The Xcode project previews render from: DAEX's own when this is the DAEX
   * repository, else the app's first workspace or project within three
   * folders of the root (a workspace beats a project). The setup steps named
   * DAEX's `apps/ios/ADE.xcodeproj` for every app before.
   */
  const previewWorkspaceOpenPath = (projectRoot: string): string => {
    const own = path.join(projectRoot, ADE_IOS_PROJECT);
    if (fs.existsSync(own)) return own;
    const skip = new Set(["node_modules", "Pods", "build", "DerivedData", ".git", ".ade", ".daex", ".build"]);
    let level = [projectRoot];
    for (let depth = 0; depth <= 3 && level.length; depth += 1) {
      const next: string[] = [];
      let project: string | null = null;
      for (const dir of level) {
        let entries: fs.Dirent[] = [];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
          if (!entry.isDirectory()) continue;
          const full = path.join(dir, entry.name);
          if (entry.name.endsWith(".xcworkspace")) return full;
          if (entry.name.endsWith(".xcodeproj")) project ??= full;
          else if (!skip.has(entry.name) && !entry.name.startsWith(".")) next.push(full);
        }
      }
      if (project) return project;
      level = next;
    }
    return projectRoot;
  };

  const getPreviewCapability = async (previewArgs: IosSimulatorListPreviewsArgs = {}): Promise<IosSimulatorPreviewCapability> => {
    const projectRoot = await resolveScopedRoot(previewArgs);
    const [xcodeVersion, mcpbridgeAvailable, xcodeRunning] = await Promise.all([
      readXcodeVersion(),
      findMcpbridge(),
      isXcodeRunning(),
    ]);
    let windows: IosSimulatorPreviewWindow[] = [];
    let error: string | null = null;
    if (mcpbridgeAvailable && xcodeRunning) {
      try {
        windows = await listXcodePreviewWindows(projectRoot);
      } catch (failure) {
        error = failure instanceof Error ? failure.message : String(failure);
      }
    }
    const selectedWindow = pickPreviewWindow(windows, projectRoot);
    const setupSteps: string[] = [];
    const projectLabel = path.relative(projectRoot, previewWorkspaceOpenPath(projectRoot)) || path.basename(projectRoot);
    if (process.platform !== "darwin") {
      // Nothing to install here: Xcode runs only on a Mac.
      setupSteps.push("SwiftUI previews need Xcode, which runs only on a Mac.");
      setupSteps.push(`Use a Mac on your ${BRAND.NAME} account: ${BRAND.CLI} apple preview-render --source <swift-file> --machine "<Mac>".`);
      setupSteps.push(`Or open the app on the ${BRAND.CLOUD_NAME} iPhone: ${BRAND.CLI} apple plan preview --ask (uses credits, asks first).`);
    } else {
      if (!xcodeVersion) setupSteps.push("Install Xcode 26.3 or newer.");
      if (!mcpbridgeAvailable) setupSteps.push("Install or select an Xcode that provides `xcrun mcpbridge`.");
      if (!xcodeRunning) setupSteps.push(`Open ${projectLabel} in Xcode before rendering previews.`);
    }
    if (error) setupSteps.push("If Xcode shows an \"Allow\" prompt for ADE Preview Lab, click Allow and keep DAEX open until the retry finishes.");
    if (error) setupSteps.push("If no prompt appears, open Xcode > Settings > Intelligence and enable \"Allow external agents to use Xcode tools\" under Model Context Protocol.");
    if (xcodeRunning && !error && !selectedWindow) setupSteps.push(`Bring the Xcode window for ${projectLabel} forward, then retry.`);
    return {
      platform: process.platform,
      supported: process.platform === "darwin" && Boolean(xcodeVersion) && mcpbridgeAvailable && xcodeRunning && Boolean(selectedWindow) && !error,
      docsUrl: XCODE_MCP_DOCS_URL,
      xcodeVersion,
      mcpbridgeAvailable,
      xcodeRunning,
      xcodeWindows: windows,
      selectedWindow,
      setupSteps,
      error,
      checkedAt: nowIso(),
    };
  };

  const listPreviewTargets = async (previewArgs: IosSimulatorListPreviewsArgs = {}): Promise<IosSimulatorPreviewTarget[]> => {
    const projectRoot = await resolveScopedRoot(previewArgs);
    const selectedFile = resolveSwiftSourceFile(projectRoot, previewArgs.sourceFile);
    const selectedSourceLine = previewArgs.sourceLine != null && Number.isFinite(previewArgs.sourceLine)
      ? Math.max(1, Math.round(previewArgs.sourceLine))
      : null;
    const contextTerms = previewContextTerms(previewArgs);
    const swiftFiles = collectSwiftFiles(projectRoot);
    const filesWithPreviews = swiftFiles
      .map((filePath) => {
        let text = "";
        try {
          text = fs.readFileSync(filePath, "utf8");
        } catch {
          return null;
        }
        const definitions = parseSwiftPreviewDefinitions(text);
        return definitions.length ? { filePath, definitions } : null;
      })
      .filter((entry): entry is { filePath: string; definitions: SwiftPreviewDefinition[] } => Boolean(entry));
    const scoreFile = (filePath: string): number => {
      if (!selectedFile) return 0;
      if (path.resolve(filePath) === path.resolve(selectedFile)) return 1000;
      const selectedDir = path.dirname(selectedFile);
      const selectedBase = path.basename(selectedFile, ".swift").replace(/View$/, "");
      let score = 0;
      if (path.dirname(filePath) === selectedDir) score += 200;
      if (path.basename(filePath).toLowerCase().includes("preview")) score += 80;
      if (path.basename(filePath).toLowerCase().includes(selectedBase.toLowerCase())) score += 120;
      const selectedParts = selectedDir.split(path.sep);
      const fileParts = path.dirname(filePath).split(path.sep);
      if (selectedParts.some((part) => part && fileParts.includes(part) && /Views|Work|Lanes|PRs|Files|Cto/i.test(part))) score += 40;
      return score;
    };
    const scoreDefinition = (filePath: string, definition: SwiftPreviewDefinition): number => {
      let score = scoreFile(filePath) * 1_000;
      if (selectedFile && selectedSourceLine && path.resolve(filePath) === path.resolve(selectedFile)) {
        score += Math.max(0, 600 - Math.min(600, Math.abs(definition.line - selectedSourceLine)));
      }
      const title = previewSearchText(definition.title);
      for (const term of contextTerms) {
        if (title.includes(term)) score += 250;
      }
      return score;
    };
    return filesWithPreviews
      .flatMap(({ filePath, definitions }) => {
        const proximity = previewProximity(projectRoot, filePath, selectedFile);
        return definitions.map((definition) => {
          const sourceFile = relativeToRoot(projectRoot, filePath);
          const sourceFilePath = sourceFilePathForXcode(projectRoot, filePath);
          return {
            score: scoreDefinition(filePath, definition),
            target: {
              id: targetId(["preview", sourceFilePath, String(definition.index)]),
              title: definition.title,
              sourceFile,
              sourceFilePath,
              absoluteSourceFile: filePath,
              sourceLine: definition.line,
              previewDefinitionIndexInFile: definition.index,
              kind: definition.kind,
              proximity,
            },
          };
        });
      })
      .sort((a, b) =>
        b.score - a.score
        || a.target.sourceFile.localeCompare(b.target.sourceFile)
        || a.target.sourceLine - b.target.sourceLine)
      .map((entry) => entry.target)
      .slice(0, 50);
  };

  const previewArgsWithLastSelection = (
    previewArgs: IosSimulatorListPreviewsArgs = {},
  ): IosSimulatorListPreviewsArgs => {
    const hasSource = typeof previewArgs.sourceFile === "string" && previewArgs.sourceFile.trim().length > 0;
    if (hasSource || !lastSelectedItem?.sourceFile) return previewArgs;
    const metadata = isRecord(lastSelectedItem.metadata) ? lastSelectedItem.metadata : {};
    const label = typeof metadata.label === "string" && metadata.label.trim()
      ? metadata.label
      : null;
    return {
      ...previewArgs,
      sourceFile: lastSelectedItem.sourceFile,
      sourceLine: previewArgs.sourceLine ?? lastSelectedItem.sourceLine,
      elementLabel: previewArgs.elementLabel ?? label,
      componentId: previewArgs.componentId ?? lastSelectedItem.componentId,
    };
  };

  const resolvePreviewMatch = async (rawPreviewArgs: IosSimulatorListPreviewsArgs = {}): Promise<IosSimulatorPreviewMatch> => {
    const previewArgs = previewArgsWithLastSelection(rawPreviewArgs);
    const projectRoot = await resolveScopedRoot(previewArgs);
    const rawSourceFile = previewArgs.sourceFile?.trim() ?? "";
    const selectedFile = resolveSwiftSourceFile(projectRoot, previewArgs.sourceFile);
    const selectedSourceFile = selectedFile ? relativeToRoot(projectRoot, selectedFile) : rawSourceFile || null;
    const selectedSourceLine = previewArgs.sourceLine != null && Number.isFinite(previewArgs.sourceLine)
      ? Math.max(1, Math.round(previewArgs.sourceLine))
      : null;
    const suggestion = previewSuggestionForSource(projectRoot, selectedFile, previewArgs);

    if (!rawSourceFile && !selectedFile) {
      return {
        status: "no-context",
        target: null,
        confidence: "none",
        reason: `Pick a screen first: select it in the simulator (\`${BRAND.CLI} apple select --x <x> --y <y>\`), or pass --source <swift-file> --line <n>.`,
        selectedSourceFile: null,
        selectedSourceLine,
        ...suggestion,
      };
    }
    if (rawSourceFile && !selectedFile) {
      return {
        status: "missing-source",
        target: null,
        confidence: "none",
        reason: `${BRAND.NAME} could not resolve the selected Swift source file: ${rawSourceFile}.`,
        selectedSourceFile,
        selectedSourceLine,
        ...suggestion,
      };
    }

    const targets = await listPreviewTargets(previewArgs);
    const target = targets[0] ?? null;
    if (!target) {
      return {
        status: "missing-preview",
        target: null,
        confidence: "none",
        reason: selectedSourceFile
          ? `No #Preview or PreviewProvider was found near ${selectedSourceFile}.`
          : "No renderable #Preview or PreviewProvider was found for the selected simulator context.",
        selectedSourceFile,
        selectedSourceLine,
        ...suggestion,
      };
    }

    const confidence = target.proximity === "selected-file"
      ? "exact"
      : target.proximity === "feature-file"
        ? "nearby"
        : "fallback";
    const reason = confidence === "exact"
      ? `Matched a preview in the selected source file ${target.sourceFile}.`
      : confidence === "nearby"
        ? `Matched the nearest feature preview ${target.sourceFile}.`
        : `Using a project preview fallback from ${target.sourceFile}; create a closer preview if this does not represent the selected screen.`;
    return {
      status: "matched",
      target,
      confidence,
      reason,
      selectedSourceFile,
      selectedSourceLine,
      ...suggestion,
    };
  };

  const renderCurrentPreview = async (
    previewArgs: IosSimulatorRenderCurrentPreviewArgs = {},
  ): Promise<IosSimulatorRenderCurrentPreviewResult> => {
    const match = await resolvePreviewMatch(previewArgs);
    const target = match.target;
    if (!target) {
      return {
        ok: false,
        match,
        target: null,
        render: null,
        error: match.reason,
      };
    }

    const render = await renderPreview({
      projectRoot: previewArgs.projectRoot,
      laneId: previewArgs.laneId,
      sourceFilePath: target.sourceFilePath,
      previewDefinitionIndexInFile: target.previewDefinitionIndexInFile,
      tabIdentifier: previewArgs.tabIdentifier,
      timeoutSec: previewArgs.timeoutSec,
    });
    return {
      ok: render.ok,
      match,
      target,
      render,
      error: render.error,
    };
  };

  const ensurePreviewWorkspace = async (
    ensureArgs: IosSimulatorEnsurePreviewWorkspaceArgs = {},
  ): Promise<IosSimulatorEnsurePreviewWorkspaceResult> => {
    const projectRoot = await resolveScopedRoot(ensureArgs);
    const openPath = previewWorkspaceOpenPath(projectRoot);
    const openIfNeeded = ensureArgs.openIfNeeded !== false;
    const rawTimeoutMs = Number(ensureArgs.timeoutMs ?? 12_000);
    const timeoutMs = Number.isFinite(rawTimeoutMs)
      ? Math.max(1_000, Math.min(30_000, Math.round(rawTimeoutMs)))
      : 12_000;
    let opened = false;
    let capability = await getPreviewCapability(ensureArgs);
    const canOpen = process.platform === "darwin" && Boolean(capability.xcodeVersion) && capability.mcpbridgeAvailable;

    if (!capability.supported && openIfNeeded && canOpen) {
      spawnProcess("open", ["-a", "Xcode", openPath], { detached: true, stdio: "ignore" }).unref();
      opened = true;
      await delay(750);
    }

    if (!openIfNeeded) {
      return {
        ok: capability.supported,
        opened,
        path: openPath,
        capability,
        error: capability.supported
          ? null
          : capability.error ?? capability.setupSteps[0] ?? "Xcode Preview rendering is not ready.",
      };
    }

    const deadline = Date.now() + timeoutMs;
    while (!capability.supported && canOpen && Date.now() < deadline) {
      await delay(1_000);
      capability = await getPreviewCapability(ensureArgs);
      if (capability.supported) break;
    }

    return {
      ok: capability.supported,
      opened,
      path: openPath,
      capability,
      error: capability.supported
        ? null
        : capability.error ?? capability.setupSteps[0] ?? "Xcode Preview rendering is not ready.",
    };
  };

  const renderPreview = async (renderArgs: IosSimulatorRenderPreviewArgs): Promise<IosSimulatorRenderPreviewResult> => {
    const projectRoot = await resolveScopedRoot(renderArgs);
    const previewDefinitionIndexInFile = Math.max(0, Math.round(Number(renderArgs.previewDefinitionIndexInFile ?? 0)));
    const rawSourceFilePath = typeof renderArgs.sourceFilePath === "string" ? renderArgs.sourceFilePath.trim() : "";
    if (!rawSourceFilePath) {
      throw new Error("Xcode Preview rendering requires sourceFilePath. Run `daex ios-sim previews --source <swift-file> --text` to find a renderable preview, then pass that file to `daex ios-sim preview-render --source <swift-file>`.");
    }
    const resolvedSourceFile = resolveSwiftSourceFile(projectRoot, rawSourceFilePath);
    if (!resolvedSourceFile) {
      throw new Error(`Swift source file was not found: ${rawSourceFilePath}. Run \`daex --socket ios-sim snapshot --text\` to confirm the current simulator screen, then \`daex --socket ios-sim previews --source <swift-file> --text\` with a real Swift file before running \`daex --socket ios-sim preview-render --source <swift-file> --text\`.`);
    }
    const sourceFilePath = sourceFilePathForXcode(projectRoot, resolvedSourceFile);
    const capability = renderArgs.manageXcode === false
      ? await getPreviewCapability({ projectRoot })
      : (await ensurePreviewWorkspace({
          projectRoot,
          sourceFile: rawSourceFilePath,
          openIfNeeded: true,
          timeoutMs: 12_000,
        })).capability;
    const selectedWindow = renderArgs.tabIdentifier
      ? capability.xcodeWindows.find((window) => window.tabIdentifier === renderArgs.tabIdentifier) ?? null
      : capability.selectedWindow;
    const target = {
      sourceFilePath,
      previewDefinitionIndexInFile,
      tabIdentifier: selectedWindow?.tabIdentifier ?? renderArgs.tabIdentifier ?? null,
    };
    if (!capability.supported || !target.tabIdentifier) {
      return {
        ok: false,
        target,
        previewSnapshotPath: null,
        dataUrl: null,
        width: null,
        height: null,
        renderedAt: nowIso(),
        capability,
        error: capability.error ?? capability.setupSteps[0] ?? "Xcode Preview rendering is not ready.",
      };
    }

    try {
      const timeoutSec = Math.max(5, Math.min(240, Math.round(Number(renderArgs.timeoutSec ?? 120))));
      const result = await callXcodeMcpTool("RenderPreview", {
        tabIdentifier: target.tabIdentifier,
        sourceFilePath: target.sourceFilePath,
        previewDefinitionIndexInFile,
        timeout: timeoutSec,
      }, (timeoutSec + 5) * 1000);
      const object = objectFromMcpResult(result);
      const errorMessage = isRecord(object.error) && typeof object.error.message === "string"
        ? object.error.message
        : null;
      const previewSnapshotPath = typeof object.previewSnapshotPath === "string"
        ? object.previewSnapshotPath
        : /previewSnapshotPath["\s:=]+([^"\n,}]+)/.exec(textFromMcpResult(result))?.[1]?.trim() ?? null;
      if (errorMessage || !previewSnapshotPath) {
        return {
          ok: false,
          target,
          previewSnapshotPath: previewSnapshotPath ?? null,
          dataUrl: null,
          width: null,
          height: null,
          renderedAt: nowIso(),
          capability,
          error: errorMessage ?? "Xcode did not return a preview image.",
        };
      }
      const buffer = await fs.promises.readFile(previewSnapshotPath);
      const dimensions = pngDimensions(buffer) ?? { width: null, height: null };
      return {
        ok: true,
        target,
        previewSnapshotPath,
        dataUrl: `data:image/png;base64,${buffer.toString("base64")}`,
        width: dimensions.width,
        height: dimensions.height,
        renderedAt: nowIso(),
        capability,
        error: null,
      };
    } catch (failure) {
      return {
        ok: false,
        target,
        previewSnapshotPath: null,
        dataUrl: null,
        width: null,
        height: null,
        renderedAt: nowIso(),
        capability,
        error: failure instanceof Error ? failure.message : String(failure),
      };
    }
  };

  const openPreviewWorkspace = async (openArgs: IosSimulatorOpenPreviewWorkspaceArgs = {}): Promise<{ ok: true; path: string }> => {
    const projectRoot = await resolveScopedRoot(openArgs);
    const openPath = previewWorkspaceOpenPath(projectRoot);
    if (process.platform !== "darwin") throw new AdeExpectedError("Xcode preview setup is only available on macOS.", "environment");
    spawnProcess("open", ["-a", "Xcode", openPath], { detached: true, stdio: "ignore" }).unref();
    return { ok: true, path: openPath };
  };

  /**
   * The target a build uses, after XcodeGen has made the project of any
   * `project.yml` that has none (or refreshed its own earlier one). Not for a
   * prebuilt `.app` or a call that does not build.
   */
  const resolveLaunchTarget = async (
    launchArgs: IosSimulatorLaunchArgs, deviceUdid: string, projectRoot: string, operation: "launch" | "install" = "launch",
  ): Promise<ResolvedLaunchTarget> => {
    // The picker collapses equal bundle ids in favor of projects. A bare
    // --no-build launch can use the device copy even with no DerivedData.
    const bundleId = launchArgs.bundleId?.trim();
    if (operation === "launch" && bundleId && launchArgs.build === false && !launchArgs.targetId
      && !launchArgs.appBundlePath && !launchArgs.projectPath && !launchArgs.scheme && !launchArgs.configuration?.trim()) {
      const installed = await listInstalledLaunchTargets(deviceUdid, { systemBundleId: bundleId });
      const target = installed.find((candidate) => candidate.bundleId === bundleId);
      if (target) {
        return { target, bundleId, projectPath: null, scheme: null, appBundlePath: null, shouldBuild: false, shouldInstall: false };
      }
    }
    // An installed or prebuilt app never builds, so nothing is generated for it.
    const targetKind = decodeTargetId(launchArgs.targetId)[0];
    const generatedXcodeProjects = launchArgs.appBundlePath || launchArgs.build === false || targetKind === "installed" || targetKind === "built"
      ? []
      : await generateXcodeGenProjects(projectRoot, xcodeGenOptions(launchArgs));
    const resolved = await resolveLaunchTargetFromProjects(launchArgs, deviceUdid, projectRoot);
    return generatedXcodeProjects.length ? { ...resolved, generatedXcodeProjects } : resolved;
  };

  const resolveLaunchTargetFromProjects = async (launchArgs: IosSimulatorLaunchArgs, deviceUdid: string, projectRoot: string): Promise<ResolvedLaunchTarget> => {
    const targets = await listLaunchTargets({ deviceUdid, projectRoot });
    const explicitAppBundle = launchArgs.appBundlePath
      ? path.isAbsolute(launchArgs.appBundlePath)
        ? launchArgs.appBundlePath
        : path.join(projectRoot, launchArgs.appBundlePath)
      : null;
    let target: IosSimulatorLaunchTarget | null = null;

    if (launchArgs.targetId) {
      assertTargetIdWithinRoot(launchArgs.targetId, projectRoot);
      target = targets.find((candidate) => candidate.id === launchArgs.targetId) ?? null;
      target ??= recoverStaleLaunchTarget(launchArgs.targetId, targets, projectRoot);
      target ??= launchTargetByName(launchArgs.targetId, targets, projectRoot);
      if (!target) {
        const decoded = decodeTargetId(launchArgs.targetId);
        if (decoded[0] === "project" && decoded[1]) {
          throw new IosSimulatorTargetRootMismatchError(`no Xcode project ${decoded[1]} exists under the build root ${projectRoot}.`);
        }
        throw new AdeExpectedError(
          `Launch target ${launchArgs.targetId} was not found. Pass a target id or a scheme name from \`daex apple apps\`.`,
          "user",
        );
      }
      if (!targetPathWithinRoot(projectRoot, target)) {
        throw new IosSimulatorTargetRootMismatchError(`launch target ${target.name} resolves outside the build root ${projectRoot}.`);
      }
    }
    if (!target && !explicitAppBundle && launchArgs.bundleId) {
      target = targets.find((candidate) => candidate.bundleId === launchArgs.bundleId) ?? null;
      if (!target && launchArgs.bundleId.startsWith("com.apple.")) {
        const system = await listInstalledLaunchTargets(deviceUdid, { systemBundleId: launchArgs.bundleId });
        target = system.find((candidate) => candidate.bundleId === launchArgs.bundleId) ?? null;
      }
    }
    if (!target && explicitAppBundle) {
      const bundleId = await readPlistValue(path.join(explicitAppBundle, "Info.plist"), "CFBundleIdentifier");
      const displayName = await readPlistValue(path.join(explicitAppBundle, "Info.plist"), "CFBundleDisplayName")
        ?? await readPlistValue(path.join(explicitAppBundle, "Info.plist"), "CFBundleName")
        ?? path.basename(explicitAppBundle, ".app");
      target = {
        id: targetId(["built", explicitAppBundle, bundleId]),
        kind: "built",
        name: displayName,
        bundleId: bundleId ?? launchArgs.bundleId ?? null,
        detail: `${bundleId ?? "unknown bundle"} · ${relativeToRoot(projectRoot, explicitAppBundle)}`,
        projectPath: null,
        scheme: null,
        productName: path.basename(explicitAppBundle, ".app") || null,
        appTargetId: null,
        appBundlePath: explicitAppBundle,
        installed: false,
        canBuild: false,
        canLaunch: true,
        source: "derived-data",
      };
    }
    if (!target && launchArgs.scheme && !launchArgs.projectPath) {
      const matches = targets.filter((candidate) => candidate.kind === "project" && candidate.scheme === launchArgs.scheme);
      if (matches.length > 1) {
        throw new AdeExpectedError(
          `Scheme "${launchArgs.scheme}" matches multiple projects. Pass --project with one of: ${matches.map((match) => match.projectPath).join(", ")}.`,
          "user",
        );
      }
      target = matches[0] ?? null;
    }
    if (!target && (launchArgs.projectPath || launchArgs.scheme)) {
      const projectPath = normalizeProjectPath(projectRoot, launchArgs.projectPath ?? ADE_IOS_PROJECT);
      if (!projectPath) {
        throw new Error(`iOS project ${launchArgs.projectPath ?? ADE_IOS_PROJECT} was not found.`);
      }
      const relativeProject = relativeToRoot(projectRoot, projectPath);
      const scheme = launchArgs.scheme ?? ADE_IOS_SCHEME;
      target = {
        id: targetId(["project", relativeProject, scheme]),
        kind: "project",
        name: scheme,
        bundleId: relativeProject === ADE_IOS_PROJECT && scheme === ADE_IOS_SCHEME ? ADE_IOS_BUNDLE_ID : launchArgs.bundleId ?? null,
        detail: `${scheme} · ${relativeProject}`,
        projectPath: relativeProject,
        scheme,
        // Synthesized fallback target — caller didn't reference a discovered
        // PBX target, so we have no productName/appTargetId. findAppBundle
        // falls back to scheme/ADE.app, which is safe for the synthesized path.
        productName: null,
        appTargetId: null,
        appBundlePath: null,
        installed: false,
        canBuild: true,
        canLaunch: true,
        source: "xcode-project",
      };
    }
    // Only fall back to a target the caller did not name when it can actually
    // be built. Silently picking an already-installed app used to report
    // "App launched" for code that was never compiled.
    //
    // The fallback is gated on the caller having named nothing. A caller that
    // named a bundle id which matched no target used to fall through to this
    // default anyway: xcodebuild built an unrelated scheme, simctl launched it,
    // and the caller "verified" an app it never asked for.
    const namedATarget = Boolean(launchArgs.targetId || launchArgs.bundleId || launchArgs.appBundlePath);
    if (!namedATarget) {
      target ??= targets.find((candidate) => candidate.kind === "project" && candidate.projectPath === ADE_IOS_PROJECT && candidate.scheme === ADE_IOS_SCHEME)
        ?? targets.find((candidate) => candidate.kind === "project")
        ?? null;
    }
    if (!target && !namedATarget) {
      const buildable = targets.filter((candidate) => candidate.canBuild);
      const installedOnly = targets.filter((candidate) => !candidate.canBuild);
      throw new IosSimulatorNoBuildableTargetError([
        "no buildable iOS app was found under the build root",
        ` ${projectRoot}.`,
        buildable.length
          ? ` Buildable targets: ${buildable.map((candidate) => `${candidate.name} (${candidate.id})`).join(", ")}.`
          : " Add an application target to a root-level .xcodeproj or apps/*/*.xcodeproj project.",
        installedOnly.length
          ? ` Only previously installed apps are available (${installedOnly.map((candidate) => candidate.name).join(", ")}); launching one would run code that predates your changes.`
          : "",
      ].join(""));
    }
    if (!target) {
      if (!namedATarget) {
        throw new Error("No launchable iOS apps were found. Add a buildable application target to a root-level .xcodeproj or apps/*/*.xcodeproj project, or provide --app-bundle/--bundle-id.");
      }
      const buildable = targets.filter((candidate) => candidate.canBuild);
      throw new Error([
        `No launchable iOS app matched the requested ${launchArgs.bundleId ? `bundle id ${launchArgs.bundleId}` : "target"} under ${projectRoot}.`,
        buildable.length
          ? ` Buildable targets: ${buildable.map((candidate) => `${candidate.name}${candidate.bundleId ? ` (${candidate.bundleId})` : ""}`).join(", ")}.`
          : " No buildable application target exists under this build root.",
        " Refresh launchable iOS apps and try again.",
      ].join(""));
    }

    const projectPath = normalizeProjectPath(projectRoot, target.projectPath);
    const appBundlePath = target.appBundlePath
      ? path.isAbsolute(target.appBundlePath)
        ? target.appBundlePath
        : path.join(projectRoot, target.appBundlePath)
      : explicitAppBundle;
    return {
      target,
      projectPath,
      scheme: target.scheme ?? launchArgs.scheme ?? null,
      bundleId: launchArgs.bundleId ?? target.bundleId,
      appBundlePath,
      shouldBuild: target.kind === "project" && launchArgs.build !== false,
      shouldInstall: target.kind !== "installed",
    };
  };

  /** A build that has no progress steps says in the log that it waits behind another `xcodebuild`. */
  const logXcodeBuildWaiting = (build: string, laneId: string | null) => (active: XcodeBuildGateOwner): void => {
    args.logger.info("apple.xcode_build_waiting", { build, laneId, behind: active.label });
  };

  const buildProjectApp = async (
    target: ResolvedLaunchTarget,
    device: IosSimulatorDevice,
    projectRoot: string,
    configuration: string,
    /** The caller asked for this configuration, rather than taking Debug. */
    configurationNamed: boolean,
    derivedDataPath: string,
    buildOptions: {
      signal?: AbortSignal;
      onWaiting?: (active: XcodeBuildGateOwner) => void;
    } = {},
  ): Promise<string | null> => {
    if (!target.projectPath || !target.scheme) {
      return target.appBundlePath;
    }
    if (target.shouldBuild) {
      const relativeProjectPath = relativeToRoot(projectRoot, target.projectPath);
      await fs.promises.mkdir(derivedDataPath, { recursive: true });
      // A DerivedData copied from another folder (an older project move)
      // names the old paths; drop that package state so the build resolves.
      healMovedDerivedData(derivedDataPath, projectRoot, args.logger);
      overflowMissingBuildData(derivedDataPath, args.logger);
      const buildLogPath = xcodebuildLogPath(derivedDataPath);
      args.logger.info("ios_simulator.build.start", {
        projectRoot,
        projectPath: relativeProjectPath,
        scheme: target.scheme,
        configuration,
        deviceUdid: device.udid,
        derivedDataPath,
      });
      try {
        const releaseBuildPath = claimBuildDataPath(derivedDataPath);
        const xcodebuildArgs = [
          "-project",
          relativeProjectPath,
          "-scheme",
          target.scheme,
          "-configuration",
          configuration,
          "-sdk",
          "iphonesimulator",
          "-destination",
          `platform=iOS Simulator,id=${device.udid}`,
          "-derivedDataPath",
          derivedDataPath,
          "build",
        ];
        const pendingTeardowns: Promise<void>[] = [];
        const notePendingTeardown = (done: Promise<void>): void => {
          pendingTeardowns.push(done);
        };
        const runBuild = () => raceWithAbort(
          run("xcodebuild", xcodebuildArgs, {
            cwd: projectRoot,
            stallTimeoutMs: XCODEBUILD_STALL_MS,
            logPath: buildLogPath,
            signal: buildOptions.signal,
            onTeardownPending: notePendingTeardown,
            onUnconfirmedTeardown: ({ pid }) => {
              args.logger.warn("ios_simulator.build.teardown_unconfirmed", {
                projectPath: relativeProjectPath,
                scheme: target.scheme,
                deviceUdid: device.udid,
                pid,
              });
            },
          }),
          buildOptions.signal,
          `Building ${target.scheme} was aborted.`,
        );
        let releaseGate: (() => void) | null = null;
        try {
          releaseGate = await sharedXcodeBuildGate.acquire({
            kind: "build",
            label: `${target.scheme} (${relativeProjectPath})`,
            signal: buildOptions.signal,
            onWaiting: buildOptions.onWaiting,
            onWaitingError: (error) => {
              args.logger.warn("ios_simulator.build_gate_waiting_callback_failed", {
                projectPath: relativeProjectPath,
                scheme: target.scheme,
                error: error instanceof Error ? error.message : String(error),
              });
            },
          });
          try {
            await runBuild();
          } catch (firstError) {
            if (
              firstError instanceof StalledCommandError
              || isAbortError(firstError)
              || buildOptions.signal?.aborted
              || !isCodesignDetritusError(commandFailureOutput(firstError))
            ) {
              throw firstError;
            }
            const stripped = await stripSimulatorDerivedDataDetritus(derivedDataPath, {
              runXattr: async (xattrTarget) => {
                await run("xattr", ["-cr", xattrTarget], { cwd: projectRoot, timeoutMs: 30_000, signal: buildOptions.signal });
              },
            });
            if (!stripped || buildOptions.signal?.aborted) throw firstError;
            args.logger.warn("ios_simulator.build.detritus_retry", {
              projectPath: relativeProjectPath,
              scheme: target.scheme,
              deviceUdid: device.udid,
              derivedDataPath,
            });
            await runBuild();
          }
        } finally {
          const releaseAll = (): void => {
            releaseGate?.();
            releaseBuildPath();
          };
          if (pendingTeardowns.length > 0) {
            void Promise.all(pendingTeardowns).finally(releaseAll);
          } else {
            releaseAll();
          }
        }
      } catch (error) {
        if (isAbortError(error) || buildOptions.signal?.aborted) {
          throw isAbortError(error) ? error : abortErrorFromSignal(buildOptions.signal, `Building ${target.scheme} was aborted.`);
        }
        const formatted = await formatXcodeBuildFailure(error, {
          projectPath: relativeProjectPath,
          scheme: target.scheme,
          deviceName: device.name,
          logger: args.logger,
        });
        args.logger.warn("ios_simulator.build.failed", {
          projectPath: relativeProjectPath,
          scheme: target.scheme,
          deviceUdid: device.udid,
          error: formatted.message,
        });
        throw formatted;
      }
      args.logger.info("ios_simulator.build.complete", { projectPath: relativeProjectPath, scheme: target.scheme, derivedDataPath, buildLogPath });
    }
    // A named configuration's products only: a lane that has built both
    // Debug and Release has two apps with one bundle id, and a configuration
    // that was never built must not quietly install the other one. With none
    // named, Debug's products first, else anything the lane built, as before.
    const productRoot = path.join(derivedDataPath, "Build", "Products", `${configuration}-iphonesimulator`);
    const built = fs.existsSync(productRoot);
    if (configurationNamed && !built) {
      throw new Error(`${configuration} has not been built for this lane. Launch without --no-build to build it, or drop --configuration.`);
    }
    const appBundle = await findAppBundle(built ? productRoot : derivedDataPath, {
      bundleId: target.bundleId,
      scheme: target.scheme,
      // productName lives on the underlying launch target (ResolvedLaunchTarget
      // wraps IosSimulatorLaunchTarget). Prefer it over scheme so a project
      // whose scheme builds multiple .app bundles, or whose scheme name
      // differs from the produced .app, still resolves to the right bundle.
      productName: target.target.productName,
      appBundlePath: target.appBundlePath,
      // Without a build just now, a named configuration's folder may hold
      // only another target's app; never install that under this name.
      matchOnly: configurationNamed && !target.shouldBuild,
    });
    if (!appBundle && configurationNamed && !target.shouldBuild) {
      throw new Error(`${configuration} has no build of ${target.scheme ?? "this target"} for this lane. Launch without --no-build to build it, or drop --configuration.`);
    }
    return appBundle;
  };

  const attachToChatSession = (
    chatSessionId: string | null,
    callerChatSessionId: string | null = chatSessionId,
    options: { takeOver?: boolean; laneId?: string | null } = {},
  ): IosSimulatorSession | null => {
    const scope = { laneId: options.laneId, chatSessionId: callerChatSessionId ?? chatSessionId };
    // The desktop's attach names no lane, and a chat that holds nothing yet
    // names none either: it means the one running session. The owner guard
    // below still refuses another chat's.
    const runtime = resolveRuntime({ ...scope, laneId: (identifyRuntime(scope) ?? oneBusyRuntime())?.laneId });
    if (!runtime.activeSession) return null;
    // The caller's own chat id arrives as callerChatSessionId: for attach calls
    // it is the same as the new chatSessionId, for detach calls (chatSessionId
    // === null) it identifies the chat requesting the detach. Detach is covered
    // by the same guard as attach, so an unrelated chat cannot free another
    // chat's simulator binding.
    //
    // Known hole, unchanged from before this lane and deliberately left alone
    // here: the guard requires a non-empty callerChatSessionId, so a caller that
    // passes null for it bypasses the check entirely and can attach or detach
    // any session. Only IPC/CLI callers that already supply their chat id are
    // actually constrained. Closing it belongs with the shutdown/launch
    // ownership rules, not in a comment.
    //
    // takeOver lets a chat adopt a running session in place, skipping the
    // shutdown/rebuild — but only FOR ITSELF. Without the identity check any
    // caller could hand the simulator to a third chat it does not own, which is
    // a full ownership transfer disguised as an attach. So the bypass needs
    // both ids present and equal; it never applies to detach (chatSessionId
    // null). A takeOver naming someone else reaches the owner guard below,
    // which refuses it whenever the caller identified itself.
    const takeOver = options.takeOver === true
      && Boolean(chatSessionId)
      && Boolean(callerChatSessionId)
      && chatSessionId === callerChatSessionId;
    if (
      !takeOver
      && runtime.activeSession.chatSessionId
      && callerChatSessionId
      && runtime.activeSession.chatSessionId !== callerChatSessionId
    ) {
      throw new IosSimulatorOwnedBySessionError(runtime.activeSession);
    }
    if (runtime.activeSession.chatSessionId === chatSessionId) return runtime.activeSession;
    runtime.activeSession = { ...runtime.activeSession, chatSessionId, claimedAt: nowIso() };
    emit({ type: "session-updated", session: runtime.activeSession });
    return runtime.activeSession;
  };

  const claim = async (claimArgs: IosSimulatorClaimArgs = {}): Promise<IosSimulatorStatus> => {
    const laneId = cleanClaimId(claimArgs.laneId);
    const chatSessionId = cleanClaimId(claimArgs.chatSessionId);
    // Resolved by CHAT first, deliberately: claim's whole job is to tag a
    // running session with a lane, and looking the runtime up by the lane the
    // caller is about to set would find an empty one every time.
    const byChat = resolveRuntime({ chatSessionId });
    const runtime = byChat.activeSession || !laneId ? byChat : resolveRuntime({ laneId });
    if (!runtime.activeSession) return getStatus({ laneId, chatSessionId });
    if (!laneId && !chatSessionId) return getStatus({ laneId: runtime.laneId, chatSessionId });
    // The same cooperative single-owner rule `launch` and `shutdown` enforce.
    // Claim overwrites `runtime.activeSession.chatSessionId` outright, so without this
    // it was the cheapest eviction of all: a foreign chat ran
    // `daex ios-sim claim --lane <anything>` (the CLI defaults the chat id to its
    // own $ADE_CHAT_SESSION_ID), became the owner, and a plain `shutdown` was
    // then accepted — no --force, no impersonation.
    //
    // Scoped to an actual ownership change: naming no chat id, or the owner's
    // own, only re-attributes the lane and leaves the owning chat in place, so
    // an agent tagging a running session with its lane is unaffected.
    if (
      runtime.activeSession.chatSessionId
      && chatSessionId
      && chatSessionId !== runtime.activeSession.chatSessionId
      && !claimArgs.force
      && !claimArgs.ignoreOwnership
    ) {
      throw new IosSimulatorOwnedBySessionError(runtime.activeSession);
    }
    const nextLaneId = laneId || runtime.activeSession.laneId;
    // A claim that names a lane MOVES the session into that lane's bucket, so
    // every later lane-scoped call finds it. Without this the session stayed in
    // the un-laned bucket and `status --lane X` reported nothing while the very
    // session it claimed was running.
    const rekeyed = laneId && laneKey(laneId) !== runtime.key ? retargetRuntime(runtime, laneId) : runtime;
    const nextChatSessionId = chatSessionId || runtime.activeSession.chatSessionId;
    const changed = nextLaneId !== runtime.activeSession.laneId
      || nextChatSessionId !== runtime.activeSession.chatSessionId;
    rekeyed.activeSession = {
      ...runtime.activeSession,
      laneId: nextLaneId,
      chatSessionId: nextChatSessionId,
      claimedAt: changed ? nowIso() : runtime.activeSession.claimedAt,
    };
    invalidateStatus(rekeyed);
    emit({ type: "session-updated", session: rekeyed.activeSession });
    return getStatus({ laneId: rekeyed.laneId, chatSessionId: nextChatSessionId });
  };

  const readFrontmost = async (udid: string): Promise<IosSimulatorForegroundApp> => {
    let payload: Record<string, unknown>;
    try {
      payload = await helper().send({ type: "ax-frontmost", udid });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/frontmost application|not booted/i.test(message)) return null;
      throw error;
    }
    const app = payload.app;
    if (!app || typeof app !== "object") return null;
    const bundleId = (app as { bundleId?: unknown }).bundleId;
    if (typeof bundleId !== "string" || !bundleId || bundleId === "com.apple.springboard") return null;
    const pid = (app as { pid?: unknown }).pid;
    return { bundleId, pid: typeof pid === "number" && pid > 0 ? pid : null, checkedAt: nowIso() };
  };

  // simctl returns before AX stops reporting SpringBoard or the previous app.
  // Readiness is advisory, including when the helper has not started yet.
  // `expectedPid` and `previousPid` tell a restarted app from the process it replaced.
  const waitForLaunchForeground = async (
    udid: string,
    bundleId: string,
    { timeoutMs, ...pids }: { expectedPid?: number | null; previousPid?: number | null; timeoutMs: number },
  ) => {
    if (!helperToolInfo().present || helperClient?.refusedProtocol() != null) return;
    const deadline = Date.now() + timeoutMs;
    while (!disposed && Date.now() < deadline) {
      try {
        if (isLaunchedAppInFront(await withDeadline(readFrontmost(udid), deadline - Date.now()), bundleId, pids)) break;
      } catch (error) {
        args.logger.warn("ios_simulator.launch_foreground_unavailable", { udid, error: getErrorMessage(error) });
        break;
      }
      await delay(Math.min(100, Math.max(0, deadline - Date.now())));
    }
  };

  const launch = async (launchArgs: IosSimulatorLaunchArgs = {}): Promise<IosSimulatorLaunchResult> => {
    assertDarwin();
    // A launch belongs to the lane the caller named. An unnamed one (a folder
    // outside every lane) goes to the un-laned bucket, never the one-busy-lane
    // guess: that lane must neither lend its simulator nor have its session
    // replaced by the folder preview.
    const namedRuntime = identifyRuntime(launchArgs);
    const runtime = namedRuntime ? resolveRuntime(launchArgs) : runtimeForKey("");
    const deviceRuntime = namedRuntime ? runtime : undefined;
    if (!cachedCommandExists("xcrun") || !cachedCommandExists("xcodebuild")) {
      throw new Error("Xcode command line tools are required for iOS Simulator control. Install Xcode and run xcode-select --install.");
    }
    // Two overlapping launches share one DerivedData directory and the last one
    // to finish wins `runtime.activeSession`, so the caller is told about an app the
    // other launch installed. Reject the second launch instead.
    // A second launch while one runs is refused to the caller, who waits or cancels.
    if (runtime.activeLaunchId) throw markExpected(new IosSimulatorLaunchInProgressError(runtime.activeLaunchId), "user");
    if (laneInstallControllers.has(runtime.key)) {
      throw new AdeExpectedError(
        `${APPLE_BUILD_BUSY_CODE}: an \`daex apple install\` is building in this lane's DerivedData. Wait for it, then launch again.`,
        "user",
      );
    }
    // The caller's own inputs, refused before a boot or a build costs anything.
    const buildConfiguration = normalizeBuildConfiguration(launchArgs.configuration);
    const launchArguments = normalizeLaunchArguments(launchArgs.arguments);
    const incomingChatSessionId = launchArgs.chatSessionId ?? null;
    // A launch that names no chat session may not evict one that does: an
    // agent's anonymous CLI launch would otherwise silently take the simulator
    // away from the chat the user is watching.
    if (
      runtime.activeSession
      && runtime.activeSession.chatSessionId
      && runtime.activeSession.chatSessionId !== incomingChatSessionId
      && !launchArgs.force
    ) {
      throw new IosSimulatorOwnedBySessionError(runtime.activeSession);
    }
    const needsForceTakeover = Boolean(
      runtime.activeSession
      && launchArgs.force
      && (!incomingChatSessionId || runtime.activeSession.chatSessionId !== incomingChatSessionId),
    );
    const launchId = randomUUID();
    abortRuntimeLaunch(runtime, "This iOS simulator launch was superseded by a newer launch.");
    const launchController = new AbortController();
    const unlinkLaunchDispose = linkAbortSignal(disposeController.signal, launchController);
    runtime.activeLaunchId = launchId;
    runtime.activeLaunchController = launchController;
    runtime.activeLaunchDeviceUdid = null;
    // Stamped before the first step emits, so every event this launch produces
    // carries its owner and other drawers can drop it.
    launchOwners.set(launchId, {
      chatSessionId: incomingChatSessionId,
      laneId: launchArgs.laneId?.trim() || null,
    });
    let currentStep: IosSimulatorLaunchStepId = "resolve-device";
    try {
      const scopeRoot = await resolveScopedRoot(launchArgs);
      const folder = nativeAppFolder(scopeRoot, launchArgs.projectPath);
      const projectRoot = folder ?? scopeRoot;
      if (folder) launchArgs = { ...launchArgs, projectRoot, projectPath: null };
      // Validate before evicting: a force launch that cannot find its device or
      // target must not leave the user with no simulator session at all.
      let preflightDevice: IosSimulatorDevice | null = null;
      let preflightTarget: ResolvedLaunchTarget | null = null;
      if (needsForceTakeover) {
        preflightDevice = await resolveDevice(launchArgs.deviceUdid, deviceRuntime);
        try {
          preflightTarget = await resolveLaunchTarget(launchArgs, preflightDevice.udid, projectRoot);
        } catch (error) {
          // Installed targets come from `simctl listapps`, which needs a booted
          // device — so on a cold device the only preflight verdict available is
          // "nothing buildable", which is exactly the case that can flip once the
          // boot below finishes. Defer to the post-boot resolution rather than
          // refusing a launch that would have worked. Any other failure, and any
          // failure on an already-booted device, is real: rethrow it before the
          // takeover evicts the running session.
          const deferrable = error instanceof IosSimulatorNoBuildableTargetError
            && preflightDevice.state !== "Booted";
          if (!deferrable) throw error;
          args.logger.debug("ios_simulator.force_launch_preflight_target_deferred", {
            deviceUdid: preflightDevice.udid,
            deviceState: preflightDevice.state,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        await shutdownInternal({ ...stayIn(runtime), force: true }, { preserveLaunchId: launchId }).catch((error) => {
          args.logger.warn("ios_simulator.shutdown_during_force_launch_failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
        // That shutdown releases the launch lock (its whole point as an escape
        // hatch), but this launch is the one holding it and is still running —
        // so it takes the lock straight back. Without this the supersede guard
        // below sees a cleared id and rejects the very launch that asked for
        // the takeover. Reclaim only if the lock is still free: the shutdown
        // await is a window in which another launch can pass the entry guard
        // and claim it, and clobbering that id would let two launches race for
        // one DerivedData directory — exactly what the entry guard prevents.
        if (disposed) {
          throw new Error("iOS simulator service has been disposed.");
        }
        if (launchController.signal.aborted) {
          throw abortErrorFromSignal(launchController.signal, "This iOS simulator launch was aborted.");
        }
        if (runtime.activeLaunchId !== null && runtime.activeLaunchId !== launchId) {
          throw new Error("This iOS simulator launch was superseded before it finished.");
        }
        runtime.activeLaunchId = launchId;
        runtime.activeLaunchController = launchController;
      }
      emitLaunchProgress(launchId, "resolve-device", "running", "Finding installed simulator device...");
      const device = preflightDevice ?? await resolveDevice(launchArgs.deviceUdid, deviceRuntime);
      if (runtime.activeLaunchId === launchId) runtime.activeLaunchDeviceUdid = device.udid;
      /*
       * Ownership belongs to the DEVICE, not to a lane's bucket.
       *
       * The guard at the top of this function reads `runtime.activeSession`,
       * and a runtime is per lane. So a launch that merely NAMED a different
       * lane landed in an empty bucket, found no owner, and went on to drive
       * the very simulator another chat was holding — the app's pid changed
       * under it. A test agent found this by trying it; the refusal it got for
       * `shutdown` and `claim` never fired for `launch`.
       *
       * Checked here rather than at the top because this is the first point
       * where the target device is known, and still before anything boots,
       * builds or installs.
       */
      if (!launchArgs.force) {
        const deviceOwner = findActiveSessionForDevice(device.udid, runtime);
        if (deviceOwner && deviceOwner.chatSessionId && deviceOwner.chatSessionId !== incomingChatSessionId) {
          throw new IosSimulatorOwnedBySessionError(deviceOwner);
        }
      }
      emitLaunchProgress(launchId, "resolve-device", "complete", `${device.name} selected.`, device.runtime, { deviceUdid: device.udid });

      currentStep = "boot-simulator";
      if (device.state === "Booted") {
        emitLaunchProgress(launchId, "boot-simulator", "running", "Checking simulator readiness...", device.name, { deviceUdid: device.udid });
      } else {
        emitLaunchProgress(launchId, "boot-simulator", "running", "Booting simulator...", device.name, { deviceUdid: device.udid });
      }
      await ensureDeviceBooted(device, runtime.laneId);
      if (disposed) {
        throw new Error("iOS simulator service has been disposed.");
      }
      if (launchController.signal.aborted) {
        throw abortErrorFromSignal(launchController.signal, "This iOS simulator launch was aborted.");
      }
      emitLaunchProgress(launchId, "boot-simulator", "complete", "Simulator services are ready.", device.name, { deviceUdid: device.udid });

      currentStep = "open-simulator";
      const openSimulatorInForeground = shouldOpenSimulatorAppForLaunch(launchArgs.keepSimulatorInBackground);
      if (openSimulatorInForeground) {
        const simulatorAppPath = findSimulatorApp();
        const simulatorAppName = simulatorAppPath ? path.basename(simulatorAppPath) : "Simulator.app";
        emitLaunchProgress(launchId, "open-simulator", "running", `Opening ${simulatorAppName}...`, null, { deviceUdid: device.udid });
        spawnProcess("open", ["-a", simulatorAppPath ?? "Simulator"], { detached: true, stdio: "ignore" }).unref();
        emitLaunchProgress(launchId, "open-simulator", "complete", `${simulatorAppName} is visible.`, null, { deviceUdid: device.udid });
      } else {
        emitLaunchProgress(launchId, "open-simulator", "skipped", `Simulator.app was not opened: the device runs inside ${BRAND.NAME}.`, null, { deviceUdid: device.udid });
      }

      currentStep = "resolve-target";
      emitLaunchProgress(launchId, "resolve-target", "running", "Resolving launchable app...", null, { deviceUdid: device.udid });
      const target = preflightTarget ?? await resolveLaunchTarget(launchArgs, device.udid, projectRoot);
      emitLaunchProgress(launchId, "resolve-target", "complete", `${target.target.name} selected.`, target.target.detail, { deviceUdid: device.udid, targetId: target.target.id });

      currentStep = "build-app";
      // Nothing is compiled on this path, so the app that runs can be older
      // than the caller's edits. Say so instead of reporting a clean build.
      // An app whose code comes from a dev server (Expo) runs the current code without a build.
      const usedInstalledBinary = !target.shouldBuild && launchArgs.codeFromDevServer !== true;
      const buildSkippedDetail = usedInstalledBinary
        ? "previously installed build — current code changes are not included"
        : "code from the dev server — current changes are included";
      // buildRoot rides every build-app step as data. The stepper UI used to
      // recover it by regexing "root <tail>" back out of this detail string,
      // which broke the moment the copy changed.
      const buildStepExtra = { deviceUdid: device.udid, targetId: target.target.id, buildRoot: projectRoot };
      if (target.shouldBuild) {
        emitLaunchProgress(launchId, "build-app", "running", `Building iOS app in ${abbreviatePathTail(projectRoot)}...`, target.target.detail, buildStepExtra);
      } else {
        emitLaunchProgress(launchId, "build-app", "skipped", "Build skipped.", buildSkippedDetail, buildStepExtra);
      }
      const appBundle = target.shouldBuild || target.shouldInstall
        ? await buildProjectApp(
          target,
          device,
          projectRoot,
          buildConfiguration,
          Boolean(launchArgs.configuration?.trim()),
          await prepareBuildCache(projectRoot, launchArgs.laneId, scopeRoot),
          {
            signal: launchController.signal,
            onWaiting: target.shouldBuild
              ? () => emitLaunchProgress(
                launchId,
                "build-app",
                "running",
                "Waiting for another Xcode build to finish...",
                target.target.detail,
                buildStepExtra,
              )
              : undefined,
          },
        )
        : target.appBundlePath;
      if (disposed || launchController.signal.aborted || runtime.activeLaunchId !== launchId) {
        throw new Error("This iOS simulator launch was superseded before it finished.");
      }
      emitLaunchProgress(
        launchId,
        "build-app",
        target.shouldBuild ? "complete" : "skipped",
        target.shouldBuild ? `${buildConfiguration} build complete.` : "Using a previously built app.",
        target.shouldBuild
          ? [relativeToRoot(projectRoot, appBundle ?? projectRoot), `root ${abbreviatePathTail(projectRoot)}`].join(" · ")
          : buildSkippedDetail,
        buildStepExtra,
      );

      // The app just built names its own bundle id: a configuration can change it
      // (the project's Beta builds com.ade.ios.beta), and the target's scanned id
      // (its default configuration's) launched the other, older app instead.
      const builtBundleId = target.shouldBuild && appBundle
        ? await readPlistValue(path.join(appBundle, "Info.plist"), "CFBundleIdentifier")
        : null;
      const bundleId = launchArgs.bundleId?.trim() || builtBundleId || target.bundleId
        || (appBundle ? await readPlistValue(path.join(appBundle, "Info.plist"), "CFBundleIdentifier") : null);
      if (!bundleId) {
        throw new Error(`Could not determine the bundle identifier for ${target.target.name}. Select a built app bundle or pass --bundle-id.`);
      }
      currentStep = "install-app";
      // `reuseInstalledBuild`: the device already has this exact build, so the
      // install would change nothing (Expo Go, warm previews).
      const sameBuildInstalled = target.shouldInstall && launchArgs.reuseInstalledBuild === true && appBundle
        ? await installedAppMatchesBundle(device.udid, bundleId, appBundle, args.logger)
        : false;
      if (disposed || launchController.signal.aborted || runtime.activeLaunchId !== launchId) {
        throw new Error("This iOS simulator launch was superseded before it finished.");
      }
      if (target.shouldInstall && !sameBuildInstalled) {
        emitLaunchProgress(launchId, "install-app", "running", "Installing app on simulator...", bundleId, { deviceUdid: device.udid, targetId: target.target.id });
        if (!appBundle) {
          throw new Error(`Could not find ${target.target.name}.app after building. Try launching with build=true from the project root.`);
        }
        // On an attached device this app is ADE's to remove when the lane ends,
        // unless the user already had it.
        await installTracked(device.udid, bundleId, () => installAppOnSimulator(device, appBundle, bundleId));
        emitLaunchProgress(launchId, "install-app", "complete", "App installed.", bundleId, { deviceUdid: device.udid, targetId: target.target.id });
      } else {
        emitLaunchProgress(launchId, "install-app", "skipped", sameBuildInstalled ? "This build is already installed." : "App already installed.", bundleId, { deviceUdid: device.udid, targetId: target.target.id });
      }

      const launchEnvironment = normalizeLaunchEnvironment(launchArgs.environment);
      const startedAt = nowIso();
      const session: IosSimulatorSession = {
        id: randomUUID(),
        deviceUdid: device.udid,
        deviceName: device.name,
        bundleId,
        appName: target.target.name,
        appBundlePath: appBundle,
        targetId: target.target.id,
        projectRoot,
        laneId: launchArgs.laneId ?? null,
        chatSessionId: launchArgs.chatSessionId ?? null,
        mode: normalizeLaunchMode(launchArgs.mode),
        keepSimulatorInBackground: !openSimulatorInForeground,
        bridgeUrl: null,
        startedAt,
        claimedAt: launchArgs.laneId || launchArgs.chatSessionId ? startedAt : null,
        // Carried on the session, not just the launch result, so a later
        // `getStatus()` or a `session-started` subscriber can still say which
        // tree is running and whether it was actually compiled. Only the direct
        // caller of `launch` ever saw those two facts before.
        buildRoot: projectRoot,
        usedInstalledBinary,
        buildConfiguration: target.shouldBuild ? buildConfiguration : null,
      };
      // A launch that was superseded (force takeover, dispose) must not publish
      // its session over the newer one.
      if (disposed || launchController.signal.aborted || runtime.activeLaunchId !== launchId) {
        throw new Error("This iOS simulator launch was superseded before it finished.");
      }
      runtime.activeSession = session;
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        ...Object.fromEntries(
          Object.entries(launchEnvironment).map(([key, value]) => [`SIMCTL_CHILD_${key}`, value]),
        ),
        ...(bundleId === ADE_IOS_BUNDLE_ID
          ? {
            SIMCTL_CHILD_ADE_INSPECTOR_SESSION_ID: session.id,
            SIMCTL_CHILD_ADE_INSPECTOR_MODE: session.mode,
          }
          : {}),
      };
      const simctlLaunchArgs = ["simctl", "launch", "--terminate-running-process", device.udid, bundleId];
      if (bundleId === ADE_IOS_BUNDLE_ID) {
        simctlLaunchArgs.push("--ade-inspector-mode", session.mode);
      }
      simctlLaunchArgs.push(...launchArguments);
      currentStep = "launch-app";
      emitLaunchProgress(launchId, "launch-app", "running", "Launching app...", bundleId, { deviceUdid: device.udid, targetId: target.target.id });
      await run("xcrun", simctlLaunchArgs, {
        env: childEnv,
        timeoutMs: 60_000,
      });
      await waitForLaunchForeground(device.udid, bundleId, { timeoutMs: 1_000 });
      if (disposed || launchController.signal.aborted || runtime.activeLaunchId !== launchId || runtime.activeSession?.id !== session.id) {
        throw new Error("This iOS simulator launch was superseded before it finished.");
      }
      emitLaunchProgress(launchId, "launch-app", "complete", "App launched.", bundleId, { deviceUdid: device.udid, targetId: target.target.id });
      emitLaunchProgress(launchId, "ready", "complete", "iOS simulator drawer is ready.", device.name, { deviceUdid: device.udid, targetId: target.target.id });
      emit({ type: "session-started", session });
      // Opt-in only, and only after the session publishes: an agent launch must
      // not steal the user's screen, and a drawer opened before `session-started`
      // lands would render an empty pane.
      if (launchArgs.openDrawer === true) {
        requestDrawerOpen("launch", "interact", {
          chatSessionId: launchArgs.chatSessionId ?? session.chatSessionId,
          laneId: launchArgs.laneId ?? session.laneId,
        });
      }
      return {
        ...session,
        buildRoot: projectRoot,
        usedInstalledBinary,
        capabilities: currentCapabilities(),
        ...(target.generatedXcodeProjects ? { generatedXcodeProjects: target.generatedXcodeProjects } : {}),
        ...(sameBuildInstalled ? { installSkippedSameBuild: true } : {}),
      };
    } catch (error) {
      emitLaunchProgress(
        launchId,
        currentStep,
        "failed",
        error instanceof Error ? error.message : String(error),
        null,
      );
      if (runtime.activeSession && runtime.activeLaunchId === launchId) {
        runtime.activeSession = null;
        emit({ type: "session-updated", session: null });
      }
      throw error;
    } finally {
      unlinkLaunchDispose();
      if (runtime.activeLaunchId === launchId) {
        runtime.activeLaunchId = null;
        runtime.activeLaunchDeviceUdid = null;
      }
      if (runtime.activeLaunchController === launchController) {
        runtime.activeLaunchController = null;
      }
      // After the catch above has emitted this launch's last (failed) step.
      launchOwners.delete(launchId);
    }
  };

  type CachedScreenshotEntry = {
    filePath: string;
    root: string;
    fromCacheDir: boolean;
    width: number;
    height: number;
    frameSeq: number;
    hash: string;
    capturedAt: string;
  };
  const lastScreenshotByUdid = new Map<string, CachedScreenshotEntry>();

  const pruneScreenshotCache = async (directory: string): Promise<void> => {
    try {
      const protectedPaths = new Set(Array.from(lastScreenshotByUdid.values(), (entry) => entry.filePath));
      const entries = (await fs.promises.readdir(directory))
        .filter((name) => name.startsWith("shot-") && name.endsWith(".png"))
        .sort();
      const stale = entries.slice(0, Math.max(0, entries.length - SCREENSHOT_KEEP_COUNT));
      await Promise.all(
        stale
          .map((name) => path.join(directory, name))
          .filter((fullPath) => !protectedPaths.has(fullPath))
          .map((fullPath) => fs.promises.unlink(fullPath).catch(() => {})),
      );
    } catch {
      // Pruning is best effort; a full cache never blocks a capture.
    }
  };

  /** Fast-path known device lookup without spawning `xcrun simctl list`. */
  const knownDeviceForUdid = (udid: string | null | undefined, runtime: LaneRuntime): Pick<IosSimulatorDevice, "udid" | "name"> | null => {
    const target = udid?.trim();
    if (!target) return null;
    const fromCache = cachedDevices.value.find((entry) => entry.udid === target);
    if (fromCache) return fromCache;
    const laneDevice = laneDevices.get(runtime.key);
    if (laneDevice?.udid === target) return { udid: target, name: laneDevice.name };
    if (runtime.activeSession?.deviceUdid === target) {
      return { udid: target, name: runtime.activeSession.deviceName ?? deviceLabelForUdid(target) };
    }
    const hubSession = runtime.hub?.getDeviceSession();
    if (hubSession?.deviceUdid === target) {
      return { udid: target, name: hubSession.deviceName ?? deviceLabelForUdid(target) };
    }
    if (runtime.streamStatus.running && runtime.streamStatus.deviceUdid === target) {
      return { udid: target, name: deviceLabelForUdid(target) };
    }
    return null;
  };

  /**
   * The capture itself, against a scope its caller has already resolved.
   *
   * A snapshot-driven call (inspect, select) resolves the lane ladder once and
   * hands the result down, so one filesystem-backed resolution serves the whole
   * request instead of each layer re-deriving — and re-deciding — the same root.
   */
  // The scope fields are omitted so a fresh literal cannot smuggle a scope past
  // the resolved root. Omit is structural, so an existing args object still
  // type-checks here; the root always arrives out of band from the caller.
  const captureScreenshot = async (
    arg: Omit<IosSimulatorScreenshotArgs, "projectRoot" | "laneId">,
    root: string,
    runtime: LaneRuntime,
    resolvedDevice?: Pick<IosSimulatorDevice, "udid" | "name">,
    _scratchFrame = false,
  ): Promise<IosSimulatorScreenshot> => {
    const requestedUdid = arg.deviceUdid ?? runtime.activeSession?.deviceUdid ?? laneDevices.get(runtime.key)?.udid;
    const device = resolvedDevice ?? knownDeviceForUdid(requestedUdid, runtime) ?? await resolveDevice(requestedUdid, runtime);
    const requestedOutPath = arg.outPath?.trim();
    // Agents need a file they can read; the data URL alone forces them to
    // shuttle megabytes of base64 through the transcript.
    const cacheDirectory = path.join(resolveLaneAdeDir(root), ...SCREENSHOT_CACHE_SEGMENTS);
    if (!requestedOutPath) ignoreCacheFolder(resolveLaneAdeDir(root));
    const filePath = requestedOutPath
      ? path.resolve(root, requestedOutPath)
      : path.join(cacheDirectory, `shot-${nowIso().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}.png`);
    // `outPath` reaches here from an agent's tool call and from `daex ios-sim
    // screenshot --out`, so an absolute path or a `../..` tail would otherwise
    // let a capture write anywhere the ADE process can — over a source file, a
    // dotfile, or another lane's worktree. Containment is checked after
    // resolution so both spellings are caught by one test.
    if (!isPathInside(filePath, root)) {
      throw new IosSimulatorOutPathOutsideRootError(filePath, root);
    }
    // The lexical check above cannot see a symlink: every segment can sit under
    // the root while the link resolves outside it and the PNG lands there. The
    // real-path check runs only when the root is on disk, because a root that
    // does not exist holds no link to escape through.
    if (fs.existsSync(root)) {
      try {
        resolvePathWithinRoot(root, filePath, { allowMissing: true });
      } catch (error) {
        // Only a containment failure is a containment failure. The resolver
        // also throws for a dangling symlink, a permission error and a link
        // loop, and reporting those as "outside the build root" tells the
        // caller to fix a path that was never the problem.
        if (isPathEscapeError(error)) throw new IosSimulatorOutPathOutsideRootError(filePath, root);
        throw error;
      }
    }
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    // Direct IOSurface capture via `ADESimHelper` whenever live (handles both
    // rigid and foldable devices with in-memory orientation alignment and
    // unchanged-frame short-circuit). Falls back to `xcrun simctl io screenshot`
    // only if the helper cannot answer with an aligned IOSurface frame.
    const cachedShot = lastScreenshotByUdid.get(device.udid);
    const cacheReadable = Boolean(cachedShot && fs.existsSync(cachedShot.filePath));
    const capturePath = path.join(os.tmpdir(), `ade-sim-shot-${randomUUID().slice(0, 8)}.png`);
    let buffer: Buffer | null = null;
    let helperFrameSeq: number | undefined;
    let helperFrameHash: string | undefined;
    let helperUnchanged = false;
    try {
      const helperReply = await helper().send({
        type: "screenshot",
        udid: device.udid,
        path: capturePath,
        ...(cacheReadable && cachedShot ? { ifUnchangedHash: cachedShot.hash, ifUnchangedSeq: cachedShot.frameSeq } : {}),
      }).then((payload) => payload, (error: unknown) => {
        args.logger.warn("apple.preview_stream_capture_failed", { error: getErrorMessage(error) });
        return null;
      });

      if (helperReply && helperReply.screenAligned === true) {
        helperFrameSeq = typeof helperReply.frameSeq === "number" ? helperReply.frameSeq : undefined;
        helperFrameHash = typeof helperReply.hash === "string" ? helperReply.hash : undefined;
        const dimsMatch = (typeof helperReply.width !== "number" || helperReply.width === cachedShot?.width)
          && (typeof helperReply.height !== "number" || helperReply.height === cachedShot?.height);
        if (helperReply.unchanged === true && cacheReadable && cachedShot && dimsMatch) {
          try {
            if (fs.existsSync(cachedShot.root)) {
              resolvePathWithinRoot(cachedShot.root, cachedShot.filePath);
            }
            if (!requestedOutPath && cachedShot.fromCacheDir && cachedShot.root === root && isPathInside(cachedShot.filePath, root)) {
              const dataUrl = arg.includeDataUrl
                ? `data:image/png;base64,${(await fs.promises.readFile(cachedShot.filePath)).toString("base64")}`
                : undefined;
              // Verify cached file still exists on disk before reusing.
              if (!dataUrl) await fs.promises.access(cachedShot.filePath);
              return {
                deviceUdid: device.udid,
                ...(dataUrl ? { dataUrl } : {}),
                filePath: cachedShot.filePath,
                width: cachedShot.width,
                height: cachedShot.height,
                capturedAt: nowIso(),
                frameSeq: helperFrameSeq ?? cachedShot.frameSeq,
                frameHash: helperFrameHash ?? cachedShot.hash,
                unchanged: true,
              };
            }
            buffer = await fs.promises.readFile(cachedShot.filePath);
            helperUnchanged = true;
          } catch (error) {
            // Cached file disappeared or escaped root between checks; drop cache and capture fresh below.
            args.logger.debug("apple.screenshot_cache_read_failed", {
              udid: device.udid,
              error: getErrorMessage(error),
            });
            lastScreenshotByUdid.delete(device.udid);
            buffer = null;
          }
        } else {
          buffer = await fs.promises.readFile(capturePath).catch((error: unknown) => {
            args.logger.debug("apple.helper_screenshot_read_failed", {
              udid: device.udid,
              error: getErrorMessage(error),
            });
            return null;
          });
        }
      }

      if (!buffer) {
        // Older helpers or failed IOSurface capture: fall back to `simctl io screenshot`.
        await fs.promises.rm(capturePath, { force: true }).catch(() => {});
        const display = await duo.screenshotDisplayArgs(device.udid);
        await run("xcrun", ["simctl", "io", device.udid, "screenshot", "--type=png", ...display, capturePath], { timeoutMs: SIMCTL_SCREENSHOT_TIMEOUT_MS })
          .catch((error: unknown) => { throw simctlScreenshotFailure(error, device.name, SIMCTL_SCREENSHOT_TIMEOUT_MS); });
        buffer = await fs.promises.readFile(capturePath);
      }
    } finally {
      await fs.promises.rm(capturePath, { force: true }).catch(() => {});
    }
    // Never through a link swapped in during the capture: ADE holds the
    // external-drive permission, so a followed link could land anywhere. The
    // folder is checked again and the file itself is opened without
    // following a link.
    try {
      resolvePathWithinRoot(root, filePath, { allowMissing: true });
    } catch (error) {
      if (isPathEscapeError(error)) throw new IosSimulatorOutPathOutsideRootError(filePath, root);
      throw error;
    }
    const handle = await fs.promises.open(
      filePath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW,
      0o644,
    );
    try {
      await handle.writeFile(buffer);
    } finally {
      await handle.close();
    }
    const dimensions = pngDimensions(buffer) ?? { width: null, height: null };
    const capturedAt = nowIso();
    // Only cache immutable private cache-directory captures (never caller-owned
    // `--out` paths, which another device or caller could overwrite).
    if (!requestedOutPath && helperFrameHash && helperFrameSeq != null && dimensions.width && dimensions.height) {
      lastScreenshotByUdid.set(device.udid, {
        filePath,
        root,
        fromCacheDir: true,
        width: dimensions.width,
        height: dimensions.height,
        frameSeq: helperFrameSeq,
        hash: helperFrameHash,
        capturedAt,
      });
    }
    if (!requestedOutPath) void pruneScreenshotCache(cacheDirectory);
    return {
      deviceUdid: device.udid,
      ...(arg.includeDataUrl ? { dataUrl: `data:image/png;base64,${buffer.toString("base64")}` } : {}),
      filePath,
      width: dimensions.width,
      height: dimensions.height,
      capturedAt,
      ...(helperFrameSeq != null ? { frameSeq: helperFrameSeq } : {}),
      ...(helperFrameHash ? { frameHash: helperFrameHash } : {}),
      ...(helperUnchanged ? { unchanged: true } : {}),
    };
  };

  /** The lane device's name for a udid, for captions. Falls back to the udid. */
  const deviceLabelForUdid = (udid: string): string => {
    for (const runtime of runtimes.values()) {
      const device = laneDevices.get(runtime.key);
      if (device?.udid === udid) return device.name;
    }
    return udid.slice(0, 8);
  };

  /**
   * File a captured still in the proof drawer, and never fail the capture.
   *
   * Round 5 §S3: a recording has filed itself since round 3, but a screenshot
   * had to be promoted by a second command — `daex apple proof`, which wraps
   * `screenshot` in an `ingest_computer_use_artifacts` step. Agents took the
   * still and skipped the promotion, and the rail's Screenshot button never
   * promoted anything at all: it wrote a PNG into a cache directory under the
   * build root and told nobody. A screenshot nobody can see is not evidence.
   *
   * Returns the artifact id or null. Null is not an error the caller should
   * hear about: the PNG on disk is the result that was asked for, and a drawer
   * that refused the row must not turn a good capture into a thrown call.
   */
  /** The chat a capture is filed to: the caller's, else the chat that claimed the device. */
  const proofOwnerChatId = (arg: Pick<IosSimulatorScreenshotArgs, "chatSessionId">, runtime: LaneRuntime): string | null =>
    arg.chatSessionId?.trim() || runtime.activeSession?.chatSessionId || null;

  const fileScreenshotAsProof = (
    shot: Pick<IosSimulatorScreenshot, "deviceUdid" | "filePath" | "capturedAt" | "width" | "height">,
    arg: IosSimulatorScreenshotArgs,
    runtime: LaneRuntime,
    /** A 3D render of the device rather than a capture of its screen. */
    render?: { kind: "screenshot" | "video_recording"; mimeType: string },
  ): string | null => {
    const filer = args.recordingDeps?.artifactFiler;
    if (!filer) return null;
    const chatSessionId = proofOwnerChatId(arg, runtime);
    const caption = arg.caption?.trim()
      || `Simulator screenshot · ${deviceLabelForUdid(shot.deviceUdid)}`;
    /*
     * Own it by LANE as well as by chat, and by the lane alone when no chat
     * drove the capture.
     *
     * The broker links an artifact to its owners and derives the lane from
     * them. With a chat owner only, a capture taken by the CLI — where there is
     * no chat session — arrived with an EMPTY owner list, so it belonged to
     * nobody: `daex proof list` returned it under no scope, project-wide
     * included, while `screenshot` still handed back a real artifact id. It
     * looked filed and was unreachable. `daex proof attach` never had the bug
     * because it claims both owners.
     */
    const owners: Array<{ kind: "chat_session" | "lane"; id: string }> = [
      ...(chatSessionId ? [{ kind: "chat_session" as const, id: chatSessionId }] : []),
      ...(runtime.key ? [{ kind: "lane" as const, id: runtime.key }] : []),
    ];
    try {
      const result = filer.ingest({
        backend: { name: "apple-device", style: "local_fallback", toolName: render ? "apple_render" : "apple_screenshot" },
        ...(owners.length ? { owners } : {}),
        ...(args.projectRoot ? { callerRoot: args.projectRoot } : {}),
        provenance: { source: "ade-capture" },
        inputs: [
          {
            kind: render?.kind ?? "screenshot",
            title: caption,
            description: render
              ? `3D render of the lane's Apple device at ${shot.capturedAt}.`
              : `Screen of the lane's Apple device at ${shot.capturedAt}.`,
            path: shot.filePath,
            mimeType: render?.mimeType ?? "image/png",
            metadata: {
              laneId: runtime.key || null,
              udid: shot.deviceUdid,
              width: shot.width,
              height: shot.height,
              capturedAt: shot.capturedAt,
            },
          },
        ],
      });
      return readArtifactId(result);
    } catch (error) {
      args.logger.debug("apple.screenshot_proof_file_failed", {
        udid: shot.deviceUdid,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  };

  const screenshot = async (arg: IosSimulatorScreenshotArgs = {}): Promise<IosSimulatorScreenshot> => {
    assertDarwin();
    const runtime = resolveRuntime(arg);
    const shot = await captureScreenshot(
      arg,
      await resolveScopedRootForSession({ projectRoot: arg.projectRoot, laneId: arg.laneId }, runtime),
      runtime,
    );
    // Default ON. `proof: false` is for the internal callers that already
    // produce their own artifact — the proof bundle's `screen.png` and the
    // inspector hit-test still — which would otherwise file a second, duplicate
    // row for the same pixels.
    const transport = runtimeStreamingUdid(shot.deviceUdid)?.streamStatus.transport;
    const points = transport?.pointWidth && transport.pointHeight
      ? { width: transport.pointWidth, height: transport.pointHeight } : null;
    const screenshotScale = measuredScreenshotScale(shot, points) ?? await deviceScreenScale(shot.deviceUdid);
    Object.assign(shot, { screenshotScale, coordinateSpace: "device points" });
    if (arg.proof === false) return shot;
    return { ...shot, proofArtifactId: fileScreenshotAsProof(shot, arg, runtime) };
  };

  const inspectorContainers = new WeakMap<IosSimulatorSession, { device: IosSimulatorDevice; containerPath: string }>();
  const getAppContainerPath = async (
    deviceUdid: string | null | undefined,
    runtime: LaneRuntime,
  ): Promise<{ device: IosSimulatorDevice; containerPath: string }> => {
    const session = runtime.activeSession;
    if (!session) {
      throw new Error("Launch an iOS app before reading inspector context.");
    }
    const cached = inspectorContainers.get(session);
    if (cached && cached.device.udid === (deviceUdid ?? session.deviceUdid) && fs.existsSync(cached.containerPath)) return cached;
    const device = await resolveDevice(deviceUdid ?? session.deviceUdid, runtime);
    const { stdout } = await run("xcrun", ["simctl", "get_app_container", device.udid, session.bundleId, "data"], { timeoutMs: 20_000 });
    const containerPath = stdout.trim();
    if (!containerPath) {
      throw new Error(`${session.appName ?? session.bundleId} data container was not found. Launch the app in the simulator first.`);
    }
    inspectorContainers.set(session, { device, containerPath });
    return { device, containerPath };
  };

  const readInspectorSnapshot = async (arg: { deviceUdid?: string | null; laneId?: string | null; chatSessionId?: string | null } = {}): Promise<IosInspectorSnapshot | null> => {
    // Exposed straight over IPC as `getInspectorSnapshot`, and it was the one
    // reachable method without this guard: off darwin it reported "Launch an
    // iOS app before reading inspector context" instead of the truth.
    assertDarwin();
    const { device, containerPath } = await getAppContainerPath(arg.deviceUdid, resolveRuntime(arg));
    const snapshotPath = path.join(containerPath, ADE_IOS_INSPECTOR_SNAPSHOT_PATH);
    let data: string;
    try {
      data = await fs.promises.readFile(snapshotPath, "utf8");
    } catch (error) {
      const code = typeof error === "object" && error && "code" in error ? String(error.code) : "";
      if (code === "ENOENT") return null;
      throw error;
    }
    const raw = JSON.parse(data) as RawIosInspectorSnapshot;
    const scale = Number(raw.screen?.scale);
    const normalizedScale = Number.isFinite(scale) && scale > 0 ? scale : 1;
    const elements: IosInspectableElement[] = [];
    for (const rawElement of raw.elements ?? []) {
      const frame = normalizeFrame(rawElement.frame);
      if (!rawElement.id || !rawElement.componentId || !frame) continue;
      const pixelFrame = normalizeFrame(rawElement.pixelFrame) ?? {
        x: frame.x * normalizedScale,
        y: frame.y * normalizedScale,
        width: frame.width * normalizedScale,
        height: frame.height * normalizedScale,
      };
      elements.push({
        id: rawElement.id,
        componentId: rawElement.componentId,
        sourceFile: rawElement.sourceFile ?? null,
        sourceLine: rawElement.sourceLine ?? null,
        frame,
        pixelFrame,
        metadata: rawElement.metadata ?? {},
        accessibilityIdentifier: rawElement.accessibilityIdentifier ?? rawElement.componentId,
      });
    }
    return {
      deviceUdid: device.udid,
      appContainerPath: containerPath,
      generatedAt: raw.generatedAt ?? nowIso(),
      screen: {
        width: Number(raw.screen?.width) || 0,
        height: Number(raw.screen?.height) || 0,
        scale: normalizedScale,
      },
      elements,
    };
  };

  /**
   * The device's accessibility tree, straight from the helper.
   *
   * The helper returns exactly the JSON `idb ui describe-all --nested` used to
   * return — a flat one-element array whose root carries `frame`, `type`,
   * `AXLabel`, `AXValue`, `AXUniqueId` and `children` — which is why
   * `collectAccessibilityElements` below is untouched and why `snapshot`,
   * `tap-element`, `fill-element`, `wait-for-element`, `assert-visible` and
   * `select` all keep working across the engine swap.
   *
   * The frames are in DEVICE POINTS, as they were from idb. Everything
   * downstream (`scaleAccessibilityElementsToScreenshot`) finds the scale, so
   * nothing here converts.
   */
  const readAccessibilityElements = async (deviceUdid: string, query?: IosSimulatorFindElementArgs["query"]): Promise<{
    elements: IosScreenElement[];
    screen: IosInspectableScreen | null;
    /** The helper's walk stopped at a cap (`truncatedBy` names which), so elements may be missing. */
    truncatedBy: string[] | null;
    /** The helper's caps (`elements`, `depth`, `probe-points`), when it reports them. */
    limits: Record<string, number> | null;
    /** An iPadOS window could not be placed on the screen; its elements say `ADEUnplaced`. */
    unplaced: boolean;
    frameSeq?: number;
    frameHash?: string;
  }> => {
    // Positional refs and indexed queries require the complete ranked set.
    const criteria = query && !query.ref && query.index == null ? Object.fromEntries(
      Object.entries({ label: query.label, identifier: query.identifier, text: query.text, type: query.role })
        .filter((pair): pair is [string, string] => typeof pair[1] === "string" && !!pair[1].trim())
        .map(([key, value]) => [key, value.trim()]),
    ) : {};
    const describe = () => helper().send({ type: "ax-describe", udid: deviceUdid });
    const payload = Object.keys(criteria).length
      ? await helper().send({ type: "ax-find", udid: deviceUdid, query: criteria }).catch((error: unknown) => {
        if (error instanceof SimHelperError && error.code === "unknown-command") return describe();
        throw error;
      })
      : await describe();
    const tree = payload.tree;
    if (typeof tree !== "string" || !tree.trim()) {
      throw new Error("The simulator helper returned no accessibility tree. Is an app in the foreground?");
    }
    const truncatedBy = payload.truncated === true
      ? (Array.isArray(payload.truncatedBy) ? payload.truncatedBy.filter((entry): entry is string => typeof entry === "string") : [])
      : null;
    const limits = payload.limits && typeof payload.limits === "object" && !Array.isArray(payload.limits)
      ? Object.fromEntries(Object.entries(payload.limits).filter((entry): entry is [string, number] => typeof entry[1] === "number"))
      : null;
    const { pointWidth, pointHeight, scale } = payload;
    const screen = typeof pointWidth === "number" && pointWidth > 0
      && typeof pointHeight === "number" && pointHeight > 0 && typeof scale === "number" && scale > 0
      ? { width: pointWidth, height: pointHeight, scale } : null;
    const frameSeq = typeof payload.frameSeq === "number" ? payload.frameSeq : undefined;
    const frameHash = typeof payload.frameHash === "string" ? payload.frameHash : undefined;
    return {
      elements: collectAccessibilityElements(JSON.parse(tree) as unknown),
      screen,
      truncatedBy,
      limits,
      unplaced: payload.unplaced === true,
      ...(frameSeq != null ? { frameSeq } : {}),
      ...(frameHash ? { frameHash } : {}),
    };
  };

  /**
   * The element under one point and its children, in device points, with no
   * tree walk and no grid probe: how `fill-element` reads a field back after
   * typing. Null when nothing answers there, or when this helper predates the
   * point read (then the caller reports "unknown" rather than pay for a full
   * snapshot).
   */
  const readAccessibilityElementAt = async (deviceUdid: string, x: number, y: number): Promise<IosScreenElement[] | null> => {
    const payload = await helper().send({ type: "ax-hit", udid: deviceUdid, x, y }).catch((error: unknown) => {
      if (error instanceof SimHelperError && error.code === "unknown-command") return null;
      throw error;
    });
    if (!payload || payload.hit !== true || typeof payload.tree !== "string" || !payload.tree.trim()) return null;
    return collectAccessibilityElements(JSON.parse(payload.tree) as unknown);
  };

  /**
   * The element with keyboard focus in the front app: `null` when none has
   * it, `undefined` when that cannot be told (an older helper, a runtime whose
   * accessibility does not answer, a read that failed).
   */
  const readFocusedElement = async (deviceUdid: string): Promise<IosScreenElement | null | undefined> => {
    const payload = await helper().send({ type: "ax-focused", udid: deviceUdid }).catch(() => null);
    if (!payload || payload.supported !== true) return undefined;
    if (!isRecord(payload.element)) return null;
    return collectAccessibilityElements([payload.element])[0] ?? null;
  };

  /**
   * The snapshot itself, against a scope its caller has already resolved.
   *
   * `projectRoot` here is both where the capture is written and the tree the
   * synthetic-element and source matchers read, so it must be the same root the
   * caller resolved — resolving again per layer is how a lane-scoped inspect
   * ended up matching the primary checkout's sources.
   */
  // Scope fields omitted for the same reason as captureScreenshot: the caller
  // resolved the root and passes it in.
  const captureScreenSnapshot = async (
    snapshotArgs: Omit<IosScreenSnapshotArgs, "projectRoot" | "laneId">,
    projectRoot: string,
    runtime: LaneRuntime,
    tapQuery?: IosSimulatorFindElementArgs["query"],
  ): Promise<IosScreenSnapshot> => {
    const hitX = snapshotArgs.x == null ? null : normalizeCoordinate(snapshotArgs.x, "x");
    const hitY = snapshotArgs.y == null ? null : normalizeCoordinate(snapshotArgs.y, "y");
    const requested = snapshotArgs.deviceUdid
      ?? runtime.activeSession?.deviceUdid
      ?? runtime.hub?.getDeviceSession()?.deviceUdid
      ?? runtime.streamStatus.deviceUdid
      ?? laneDevices.get(runtime.key)?.udid;
    // Reuse known lane/session/streamed device identity directly instead of
    // spawning `xcrun simctl list` every 500 ms when the device is already known.
    const device = knownDeviceForUdid(requested, runtime) ?? await resolveDevice(requested, runtime);
    const deviceUdid = device.udid;
    const providers: IosScreenSnapshot["providers"] = [];
    const wantScreenshot = snapshotArgs.includeScreenshot !== false
      && (Boolean(snapshotArgs.includeScreenshot) || Boolean(snapshotArgs.includeDataUrl));
    const takeShot = async () => {
      const result = await captureScreenshot({ deviceUdid, includeDataUrl: snapshotArgs.includeDataUrl, proof: false }, projectRoot, runtime, device);
      providers[0] = { source: "screenshot", available: true, generatedAt: result.capturedAt };
      return result;
    };
    let shot = wantScreenshot ? await takeShot() : null;
    if (!shot) providers.push({ source: "screenshot", available: false });

    let inspectorSnapshot: IosInspectorSnapshot | null = null;
    let inspectorElements: IosScreenElement[] = [];
    if (runtime.activeSession) {
      try {
        inspectorSnapshot = await readInspectorSnapshot({ deviceUdid, ...stayIn(runtime) });
        inspectorElements = (inspectorSnapshot?.elements ?? []).map(inspectorElementToScreenElement);
        providers.push({
          source: "ade-inspector",
          available: Boolean(inspectorSnapshot),
          elementCount: inspectorElements.length,
          generatedAt: inspectorSnapshot?.generatedAt ?? null,
          error: inspectorSnapshot ? null : "No ADEInspector snapshot has been published by the active app.",
        });
      } catch (error) {
        providers.push({
          source: "ade-inspector",
          available: false,
          elementCount: 0,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    } else {
      providers.push({
        source: "ade-inspector",
        available: false,
        elementCount: 0,
        error: "Launch an iOS app before reading inspector context.",
      });
    }

    let accessibilityElements: IosScreenElement[] = [];
    let accessibilityScreen: IosInspectableScreen | null = null;
    let accessibilityRead: Awaited<ReturnType<typeof readAccessibilityElements>> | null = null;
    let refreshShot = false;
    try {
      // Freshly booted simulators can take a moment after app launch before
      // accessibilityd answers `ax-describe` (either throwing transiently or
      // returning an empty tree). Retry while the helper is healthy and
      // refresh the screenshot so image and elements match the same frame.
      const helperHealthy = () => !disposed && inspectorElements.length === 0
        && helperToolInfo().present && helperClient?.refusedProtocol() == null;
      const canRetryAccessibilityError = (error: unknown): boolean => {
        if (!helperHealthy()) return false;
        if (error instanceof SimHelperError && (error.code === "unknown-command" || error.code === "unsupported")) {
          return false;
        }
        return true;
      };
      // Short, bounded retries while accessibilityd publishes its first tree.
      const deadline = Date.now() + 1_000;
      let backoff = 50;
      for (;;) {
        try {
          accessibilityRead = await readAccessibilityElements(deviceUdid, inspectorElements.length ? undefined : tapQuery);
          if (accessibilityRead.elements.length || !helperHealthy() || Date.now() >= deadline) break;
        } catch (error) {
          accessibilityRead = null;
          if (!canRetryAccessibilityError(error) || Date.now() >= deadline) throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(backoff, Math.max(0, deadline - Date.now()))));
        backoff = Math.min(100, backoff + 25);
        if (disposed) throw new Error("iOS simulator service has been disposed.");
        refreshShot = Boolean(shot);
      }
    } catch (error) {
      providers.push({
        source: "accessibility",
        available: false,
        elementCount: 0,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (disposed) throw new Error("iOS simulator service has been disposed.");
    // Capture errors must propagate. Treating them as an empty AX tree
    // could incorrectly satisfy a wait for a visible element to disappear.
    if (refreshShot) shot = await takeShot();
    if (accessibilityRead) {
      const rawAccessibilityElements = accessibilityRead.elements;
      // Older helpers and changing panels need a frame to establish
      // geometry unless the caller explicitly opted out (`--no-screenshot`).
      const geometry = accessibilityRead.screen;
      if (!geometry && !shot && snapshotArgs.includeScreenshot !== false) shot = await takeShot();
      const transport = runtimeStreamingUdid(deviceUdid)?.streamStatus.transport;
      const pointSize = geometry ?? (transport?.pointWidth && transport.pointHeight
        ? { width: transport.pointWidth, height: transport.pointHeight } : null);
      const scaledAccessibility = scaleAccessibilityElementsToScreenshot(
        rawAccessibilityElements,
        shot ?? {
          width: geometry ? Math.round(geometry.width * geometry.scale) : null,
          height: geometry ? Math.round(geometry.height * geometry.scale) : null,
        },
        pointSize,
        geometry?.scale ?? await deviceScreenScale(deviceUdid),
      );
      accessibilityElements = scaledAccessibility.elements;
      accessibilityScreen = scaledAccessibility.screen ?? geometry;
      providers.push({
        source: "accessibility",
        available: true,
        elementCount: accessibilityElements.length,
        ...(accessibilityRead.truncatedBy
          ? {
            truncated: true,
            truncatedBy: accessibilityRead.truncatedBy,
            ...(accessibilityRead.limits ? { limits: accessibilityRead.limits } : {}),
          }
          : {}),
        ...(accessibilityRead.unplaced ? { unplaced: true } : {}),
      });
    }

    const elements = applySwiftUITabBarSource(projectRoot, mergeScreenElements(inspectorElements, accessibilityElements));
    // The app's inspector names the screen only when it described this one: a
    // snapshot it published before a turn or a fold (the iPhone Duo's inner
    // display held upright read 669x835 against a 669x951 picture) is stale.
    const width = shot?.width ?? (accessibilityScreen && accessibilityScreen.width * accessibilityScreen.scale);
    const height = shot?.height ?? (accessibilityScreen && accessibilityScreen.height * accessibilityScreen.scale);
    const inspectorScreen = inspectorSnapshot?.screen;
    const inspectorScreenIsCurrent = Boolean(
      inspectorScreen
      && inspectorElements.length
      && (!width || !height
        || (Math.abs(inspectorScreen.width * inspectorScreen.scale - width) <= 2
          && Math.abs(inspectorScreen.height * inspectorScreen.scale - height) <= 2)),
    );
    const screen = (inspectorScreenIsCurrent ? inspectorScreen : null) ?? {
      width: accessibilityScreen?.width ?? width ?? 0,
      height: accessibilityScreen?.height ?? height ?? 0,
      scale: accessibilityScreen?.scale ?? 1,
    };
    const hitElement = hitX == null || hitY == null
      ? null
      : findSmallestScreenElementAt(elements, hitX, hitY);
    let appHealth: IosScreenSnapshot["appHealth"] = null;
    if (elements.length === 0 && !tapQuery && !disposed) {
      const frontmost = await withDeadline(readFrontmost(deviceUdid), EMPTY_SNAPSHOT_HEALTH_PROBE_TIMEOUT_MS).catch((error: unknown) => {
        args.logger.warn("ios_simulator.empty_snapshot_frontmost_probe_failed", {
          deviceUdid,
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      });
      const targetBundleId = frontmost?.bundleId ?? runtime.activeSession?.bundleId ?? null;
      if (targetBundleId) {
        const appState = await withDeadline(
          hub(runtime).getAppState({ deviceUdid, bundleId: targetBundleId }),
          EMPTY_SNAPSHOT_HEALTH_PROBE_TIMEOUT_MS,
        ).catch((error: unknown) => {
          args.logger.warn("ios_simulator.empty_snapshot_app_state_probe_failed", {
            deviceUdid,
            bundleId: targetBundleId,
            error: error instanceof Error ? error.message : String(error),
          });
          return null;
        });
        const state: NonNullable<IosScreenSnapshot["appHealth"]>["state"] = appState
          ? (appState.running ? "running" : "stopped")
          : frontmost?.bundleId === targetBundleId ? "running" : "unknown";
        const pid = appState?.pid ?? (frontmost?.bundleId === targetBundleId ? frontmost.pid : null);
        const hint = state === "running"
          ? `App ${targetBundleId}${pid ? ` (pid ${pid})` : ""} is running but returned 0 accessibility elements (it may be hung or wedged). Recover it with \`${BRAND.CLI} apple terminate --bundle-id ${targetBundleId}\` and \`${BRAND.CLI} apple relaunch --bundle-id ${targetBundleId}\`.`
          : state === "stopped"
            ? `App ${targetBundleId} is not running. Relaunch it with \`${BRAND.CLI} apple relaunch --bundle-id ${targetBundleId}\`.`
            : `Snapshot returned 0 elements and app health could not be confirmed for ${targetBundleId}. If the app is wedged, run \`${BRAND.CLI} apple terminate --bundle-id ${targetBundleId}\` and \`${BRAND.CLI} apple relaunch --bundle-id ${targetBundleId}\`.`;
        appHealth = {
          bundleId: targetBundleId,
          state,
          pid,
          frontmostBundleId: frontmost?.bundleId ?? null,
          hint,
        };
      } else {
        appHealth = {
          bundleId: null,
          state: "unknown",
          pid: null,
          frontmostBundleId: null,
          hint: `Snapshot returned 0 elements and no foreground app responded (the simulator may be on Home Screen or an app may be wedged). Check \`${BRAND.CLI} apple foreground --text\` or recover a hung app with \`${BRAND.CLI} apple terminate --bundle-id <id>\`.`,
        };
      }
    }
    const frameSeq = shot?.frameSeq ?? accessibilityRead?.frameSeq;
    const frameHash = shot?.frameHash ?? accessibilityRead?.frameHash;
    return {
      deviceUdid,
      capturedAt: shot?.capturedAt ?? nowIso(),
      screenshot: shot,
      screen,
      elements,
      hitElement,
      providers,
      inspectorSnapshot,
      ...(appHealth ? { appHealth } : {}),
      ...(frameSeq != null ? { frameSeq } : {}),
      ...(frameHash ? { frameHash } : {}),
    };
  };

  /**
   * Resolves the scope once for the whole snapshot — capture, synthetic
   * elements, and source matching all read the same tree.
   *
   * Resolution failures are failures, never a quiet fallback: a named lane that
   * cannot be resolved and an explicit `projectRoot` that does not exist both
   * throw here. Degrading to the service's own root would hand an agent a
   * snapshot of the primary checkout while it believed it was looking at the
   * tree it named.
   */
  const getScreenSnapshot = async (snapshotArgs: IosScreenSnapshotArgs = {}, tapQuery?: IosSimulatorFindElementArgs["query"]): Promise<IosScreenSnapshot> => {
    assertDarwin();
    const runtime = resolveRuntime(snapshotArgs);
    const snapshot = await captureScreenSnapshot(
      snapshotArgs,
      await resolveScopedRootForSession({
        projectRoot: snapshotArgs.projectRoot,
        laneId: snapshotArgs.laneId,
      }, runtime),
      runtime,
      tapQuery,
    );
    // Each element carries the ref `tap-element --ref` matches, so a caller
    // never has to pass the tree-position `id`, which moves with the layout.
    const truncated = snapshot.providers.some((provider) => provider.truncated);
    const webDiagnostics = detectIosWebDiagnostics(snapshot.elements);
    const webKitError = webKitWarning(snapshot.elements)
      ?? (webDiagnostics?.state === "error" ? (webDiagnostics.errorText ?? webDiagnostics.reason ?? null) : null);
    const diagnostics = {
      truncated, shownCount: snapshot.elements.length,
      totalCount: truncated ? null : snapshot.elements.length,
      screenshotScale: snapshot.screen.scale, coordinateSpace: "device points", webKitError,
      ...(webDiagnostics ? { webDiagnostics } : {}),
    };
    if (!tapQuery) webKitWarnings.set(runtime, { udid: snapshot.deviceUdid, warning: webKitError, pending: false, openedAtMs: Date.now() });
    return { ...diagnostics, ...snapshot, elements: snapshot.elements.map((element) => ({ ...element, ref: buildElementRef(element) })) };
  };

  /**
   * `resolvedProjectRoot` is the tree to match source against, already run
   * through the lane ladder by the caller. It is not a raw caller-supplied
   * projectRoot: the old `?? runtime.activeSession?.projectRoot ?? args.projectRoot`
   * tail never resolved lanes, so a lane-scoped inspect matched the primary
   * checkout's sources against the lane's running app.
   */
  const contextItemFromScreenElement = (
    element: IosScreenElement,
    snapshot: IosScreenSnapshot,
    runtime: LaneRuntime,
    screenshotDataUrl?: string | null,
    resolvedProjectRoot?: string | null,
  ): IosElementContextItem => {
    const projectRoot = resolvedProjectRoot ?? null;
    const inspectedSnippet = projectRoot
      ? readSourceSnippet(projectRoot, element.sourceFile, element.sourceLine)
      : null;
    const sourceMatches = element.sourceFile && element.sourceLine
      ? [{
          sourceFile: element.sourceFile,
          sourceLine: element.sourceLine,
          confidence: "exact" as const,
          reason: "ADEInspector source metadata",
          snippet: inspectedSnippet,
        }]
      : findSourceMatchesForElement(projectRoot, element);
    const bestExactMatch = sourceMatches.find(isTrustedSourceMatch) ?? null;
    const bestCandidateMatch = sourceMatches.find((match) => match.confidence === "candidate") ?? null;
    const sourceFile = element.sourceFile ?? bestExactMatch?.sourceFile ?? null;
    const sourceLine = element.sourceLine ?? bestExactMatch?.sourceLine ?? null;
    const sourceSnippet = projectRoot
      ? readSourceSnippet(projectRoot, sourceFile, sourceLine)
      : bestExactMatch?.snippet ?? null;
    let sourceConfidence: "exact" | "candidate" | "none";
    if (sourceFile) {
      sourceConfidence = "exact";
    } else if (bestCandidateMatch) {
      sourceConfidence = "candidate";
    } else {
      sourceConfidence = "none";
    }
    let sourceResolution: string;
    if (element.sourceFile) {
      sourceResolution = "ade-inspector";
    } else if (bestExactMatch) {
      sourceResolution = "swift-exact-search";
    } else if (bestCandidateMatch) {
      sourceResolution = "swift-candidate-search";
    } else {
      sourceResolution = "none";
    }
    return {
      kind: "ios_element",
      id: randomUUID(),
      componentId: element.componentId ?? element.label ?? element.role ?? "Simulator element",
      sourceFile,
      sourceLine,
      frame: element.pixelFrame,
      metadata: {
        ...element.metadata,
        iosInspectPacketVersion: 1,
        screenElementId: element.id,
        screenElementSource: element.source,
        sourceResolution,
        sourceConfidence,
        sourceMatches,
        sourceCandidates: sourceMatches,
        screenSnapshotCapturedAt: snapshot.capturedAt,
        screen: screenPacket(snapshot),
        selectedElement: compactScreenElement(element),
        nearbyElements: nearbyScreenElements(snapshot, element),
        deviceUdid: snapshot.deviceUdid,
        chatSessionId: runtime.activeSession?.chatSessionId ?? null,
        label: element.label,
        value: element.value,
        role: element.role,
        elementType: element.elementType,
        sourceSnippet,
        selectionExplanation: "The user selected this UI element from the DAEX iOS Simulator inspector. The screenshot or crop attachment is visual evidence for this packet; frames are in screenshot pixels.",
      },
      accessibilityIdentifier: element.identifier,
      screenshotDataUrl: screenshotDataUrl ?? undefined,
      selectedAt: nowIso(),
    };
  };

  const coordinateFallbackItem = (
    point: { x: number; y: number },
    deviceUdid: string,
    runtime: LaneRuntime,
    screenshotDataUrl?: string | null,
  ): IosElementContextItem => ({
    kind: "ios_element",
    id: randomUUID(),
    componentId: "Simulator coordinate",
    sourceFile: null,
    sourceLine: null,
    frame: { x: Math.round(point.x), y: Math.round(point.y), width: 1, height: 1 },
    metadata: {
      iosInspectPacketVersion: 1,
      deviceUdid,
      chatSessionId: runtime.activeSession?.chatSessionId ?? null,
      sourceConfidence: "none",
      selectedElement: {
        source: "coordinate",
        screenshotFrame: { x: Math.round(point.x), y: Math.round(point.y), width: 1, height: 1 },
      },
      note: "No accessibility or ADEInspectorKit frame match was reported; this context preserves the selected simulator coordinate and screenshot.",
    },
    accessibilityIdentifier: null,
    screenshotDataUrl: screenshotDataUrl ?? undefined,
    selectedAt: nowIso(),
  });

  const inspectPoint = async (point: IosSimulatorInspectPointArgs & { agentCaller?: boolean }): Promise<IosSimulatorInspectResult> => {
    assertDarwin();
    const runtime = resolveRuntime(point);
    const x = normalizeCoordinate(point.x, "x");
    const y = normalizeCoordinate(point.y, "y");
    // Resolve the lane ladder once and hand the resolved tree to both the
    // snapshot and the source matcher; passing the raw point.projectRoot let a
    // lane-scoped inspect match the primary checkout's sources.
    const sourceRoot = await resolveScopedRootForSession({
      projectRoot: point.projectRoot ?? null,
      laneId: point.laneId ?? null,
    });
    const screenSnapshot = await captureScreenSnapshot({
      deviceUdid: point.deviceUdid, x, y,
      includeScreenshot: Boolean(point.includeScreenshot),
      includeDataUrl: !point.agentCaller && Boolean(point.includeScreenshot),
    }, sourceRoot, runtime);
    // Inspecting exists to show the user what was hit, so reveal the drawer
    // whichever host answered — including a miss, where the empty result is
    // itself the thing to show.
    requestDrawerOpen("inspectPoint", "inspect", {
      chatSessionId: runtime.activeSession?.chatSessionId,
      laneId: point.laneId ?? runtime.activeSession?.laneId,
    });
    const element = screenSnapshot.hitElement;
    if (!element) {
      return {
        item: null,
        source: "none",
        snapshot: screenSnapshot.inspectorSnapshot,
        screenSnapshot,
      };
    }
    return {
      item: contextItemFromScreenElement(element, screenSnapshot, runtime, point.includeScreenshot ? screenSnapshot.screenshot?.dataUrl ?? null : null, sourceRoot),
      source: element.source,
      snapshot: screenSnapshot.inspectorSnapshot,
      screenSnapshot,
    };
  };

  /**
   * The live view, as a status read reports it.
   *
   * The address and the token are the stream's only authorisation, and
   * `getStreamStatus` is on the action allowlist with no ownership guard — so
   * `ade actions run ios_simulator.getStreamStatus --json` prints whatever this
   * returns into a durable agent transcript. The shape is useful there; the
   * secret is not. Only `startStream` — the call that mints it — hands it out.
   */
  const remoteStreamStatus = (
    runtime: LaneRuntime,
    remote: NonNullable<LaneRuntime["remoteStream"]>,
    redact = false,
  ): IosSimulatorStreamStatus => ({
    ...runtime.streamStatus,
    deviceUdid: remote.deviceUdid,
    running: true,
    profile: "remote",
    backend: IOS_SIMULATOR_STREAM_BACKEND,
    requestedBackend: IOS_SIMULATOR_STREAM_BACKEND,
    bitrateKbps: remote.bitrateKbps,
    streamUrl: redact ? null : remote.url,
    helperPid: remote.helperPid,
    inputBackend: "helper",
    pointWidth: remote.pointWidth,
    pointHeight: remote.pointHeight,
    transport: {
      url: redact ? null : remote.url,
      port: remote.port,
      token: redact ? null : remote.token,
      codec: null,
      width: remote.width,
      height: remote.height,
      pointWidth: remote.pointWidth,
      pointHeight: remote.pointHeight,
    },
  });

  const getStreamStatus = (
    streamArgs: { laneId?: string | null; chatSessionId?: string | null; profile?: "local" | "remote" } = {},
  ): IosSimulatorStreamStatus => {
    const runtime = resolveRuntime(streamArgs);
    if (streamArgs.profile === "remote") {
      const remote = runtime.remoteStream;
      if (remote && remote.helperPid === (helperClient?.pid() ?? null)) {
        return remoteStreamStatus(runtime, remote, true);
      }
      return {
        ...runtime.streamStatus,
        running: false,
        profile: "remote",
        bitrateKbps: null,
        streamUrl: null,
        transport: null,
        pointWidth: null,
        pointHeight: null,
      };
    }
    const status = runtime.streamStatus;
    if (!status.transport) return { ...status, streamUrl: null, pointWidth: null, pointHeight: null };
    return {
      ...status,
      // `streamUrl` would carry the same address, so redacting only the
      // transport would leave it in the field right next to it. Both go.
      streamUrl: null,
      transport: { ...status.transport, url: null, token: null },
      // Where the skill tells an agent to read the screen size for a swipe.
      pointWidth: status.transport.pointWidth ?? null,
      pointHeight: status.transport.pointHeight ?? null,
    };
  };

  /** Ask the helper to stop capturing, tolerating a helper that is already gone and preserving captures owned by other lanes or projects. */
  const stopCapture = async (runtime: LaneRuntime, profile?: "local" | "remote"): Promise<void> => {
    const udid = profile === "remote"
      ? (runtime.remoteStream?.deviceUdid ?? runtime.streamStatus.deviceUdid)
      : (runtime.streamStatus.deviceUdid ?? runtime.remoteStream?.deviceUdid);
    if (!udid || !helperClient) return;
    await sendCaptureStopIfUnowned(helperClient, udid, profile, runtime);
  };

  /** Stop only the isolated remote encoder. The Mac's own view keeps running. */
  const stopRemoteProfile = async (runtime: LaneRuntime): Promise<void> => {
    runtime.remoteStreamStopGeneration += 1;
    if (!runtime.remoteStream) return;
    // Forgotten as the stop goes out, not when it is answered: a start in
    // between would get the address of the encoder that is ending.
    const stopping = stopCapture(runtime, "remote");
    runtime.remoteStream = null;
    await stopping;
  };

  /** Stop only the local encoder and publish it stopped. A remote viewer keeps its own. */
  const stopLocalProfile = async (runtime: LaneRuntime): Promise<IosSimulatorStreamStatus> => {
    runtime.localStreamStopGeneration += 1;
    if (runtime.laneId) localViewerLanes.delete(runtime.laneId);
    const stopping = stopCapture(runtime, "local");
    const next = setStreamStopped(runtime, null);
    emit({ type: "stream-stopped", status: next });
    await stopping;
    return next;
  };

  const stopStream = async (
    streamArgs: { laneId?: string | null; chatSessionId?: string | null; localViewer?: boolean; profile?: "local" | "remote" | null } = {},
  ): Promise<IosSimulatorStreamStatus> => {
    const runtime = resolveRuntime(streamArgs);
    const hasIsolatedProfiles = helperClient?.hasCapability?.("streamProfiles") === true;
    // Stopping only the isolated remote profile leaves any local Mac viewer untouched.
    if (streamArgs.profile === "remote") {
      await stopRemoteProfile(runtime);
      return runtime.streamStatus;
    }
    if (streamArgs.profile === "local" && hasIsolatedProfiles && (runtime.remoteStream || runtime.remoteStreamPendingStarts > 0)) {
      return stopLocalProfile(runtime);
    }
    /*
     * The last viewer on THIS machine left, and a phone or web tab is still
     * reading the same capture through the relay. Stopping it would cut them
     * off (the owner's 2026-09-23 report: the Mac's view went away while the
     * phone's kept going only because it reconnected). The capture stays up
     * and becomes the relay's to stop when its own last viewer leaves.
     */
    if (streamArgs.localViewer && runtime.laneId && runtime.streamStatus.running
      && remoteViewers?.watching(runtime.laneId)) {
      localViewerLanes.delete(runtime.laneId);
      if (hasIsolatedProfiles && (runtime.remoteStream || runtime.remoteStreamPendingStarts > 0)) {
        // With isolated profiles, drop only the local encoder while remote keeps running.
        return stopLocalProfile(runtime);
      }
      remoteViewers.adopt(runtime.laneId);
      args.logger.info("apple.stream_kept_for_remote_viewer", { laneId: runtime.laneId });
      return runtime.streamStatus;
    }
    return stopRuntimeStream(runtime);
  };

  /** Stop one runtime's capture and publish it stopped. */
  const stopRuntimeStream = async (runtime: LaneRuntime): Promise<IosSimulatorStreamStatus> => {
    // A stopped stream has no local viewer. Cleared for every stop — the
    // renderer's own, the relay's, and the internal one that swaps devices —
    // so the flag cannot outlive the capture it described.
    if (runtime.laneId) localViewerLanes.delete(runtime.laneId);
    // Marked stopped as the stop goes out, not when it is answered: a start in
    // between joined the capture that was ending and got its dead address. The
    // helper takes commands in order, so that start opens a new capture.
    // Invalidate any pending local or remote start BEFORE clearing stream state.
    runtime.localStreamStopGeneration += 1;
    runtime.remoteStreamStopGeneration += 1;
    // Start the stop before clearing `remoteStream` so remote-only lanes still
    // resolve the active device UDID for `capture-stop`.
    const stopping = stopCapture(runtime);
    const extraRemoteStop = runtime.remoteStream?.deviceUdid
      && runtime.streamStatus.deviceUdid
      && runtime.remoteStream.deviceUdid !== runtime.streamStatus.deviceUdid
      ? stopCapture(runtime, "remote")
      : null;
    runtime.remoteStream = null;
    const next = setStreamStopped(runtime, null);
    emit({ type: "stream-stopped", status: next });
    await stopping;
    if (extraRemoteStop) await extraRemoteStop;
    return next;
  };

  /**
   * The single-owner rule for ending a lane's session: another chat's session
   * is refused unless the caller passes `force` or `ignoreOwnership`.
   */
  const assertSessionOwner = (
    runtime: LaneRuntime,
    caller: { chatSessionId?: string | null; force?: boolean | null; ignoreOwnership?: boolean | null },
  ): void => {
    const owner = runtime.activeSession?.chatSessionId;
    if (owner && owner !== (caller.chatSessionId ?? null) && !caller.force && !caller.ignoreOwnership) {
      throw new IosSimulatorOwnedBySessionError(runtime.activeSession);
    }
  };

  const shutdownInternal = async (
    shutdownArgs: IosSimulatorShutdownArgs = {},
    options: { preserveLaunchId?: string } = {},
  ): Promise<AppleShutdownResult> => {
    // A chat or folder that names no lane reaches the one busy lane only when
    // another chat holds it: the owner guard below then refuses, and says who
    // does. A simulator nobody holds is still another lane's, so without
    // `force` or `ignoreOwnership` it is left alone.
    const busy = oneBusyRuntime();
    const mayReachBusy = busy?.activeSession?.chatSessionId || shutdownArgs.force || shutdownArgs.ignoreOwnership;
    const runtime = identifyRuntime(shutdownArgs) ?? (busy && mayReachBusy ? busy : resolveRuntimeUntracked(shutdownArgs));
    // Same single-owner rule as `launch` above, checked before any teardown so
    // a refused shutdown leaves the stream of the owning chat untouched.
    // Without it, `daex apple shutdown` — a step in every chat's own
    // instructions — silently evicted whichever other chat was mid-verify.
    //
    // Cooperative, not enforced: it separates callers that say who they are, so
    // one chat cannot end another's session by accident. `force` (which also
    // hard-resets the launch lock) and `ignoreOwnership` (which does not) both
    // step around it deliberately, and so does any caller that names the
    // owner's own id — `getStatus` hands that id to anyone who asks.
    assertSessionOwner(runtime, shutdownArgs);
    // "Free the device from THAT session": the check and the teardown happen
    // here, in one step, so a session that changed hands meanwhile is left
    // alone and the caller is told nothing was released.
    const expected = shutdownArgs.expectedChatSessionId?.trim();
    if (expected && runtime.activeSession?.chatSessionId !== expected) {
      // `previousSession` here is who holds it now (null: nobody), so the
      // caller can say which of the two happened.
      return { released: false, previousSession: runtime.activeSession };
    }
    const previousSession = runtime.activeSession;
    const isOwnPreservedLaunch = Boolean(options.preserveLaunchId && runtime.activeLaunchId === options.preserveLaunchId);
    if (!isOwnPreservedLaunch) {
      abortRuntimeLaunch(
        runtime,
        shutdownArgs.force
          ? "This iOS simulator launch was superseded by shutdown."
          : "This iOS simulator launch was cancelled by shutdown.",
      );
    }
    // Read before the stop, which clears it: a viewer dials again within a second.
    const watchedBeforeStop = runtime.streamStatus.running && laneIsWatched(runtime);
    try {
      await stopStream(stayIn(runtime));
    } catch (error) {
      args.logger.debug("ios_simulator.stop_stream_during_shutdown_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (shutdownArgs.force) {
      // Force is the documented escape hatch for a wedged launch, so it has to
      // release the launch lock too. Without this an in-flight launch that
      // never returns left `activeLaunchId` set forever and every subsequent
      // launch failed IOS_SIMULATOR_LAUNCH_IN_PROGRESS — the one error the
      // user was told force would clear. The supersede guard inside `launch`
      // stops the abandoned launch from publishing its session afterwards.
      runtime.activeLaunchId = null;
      runtime.activeLaunchDeviceUdid = null;
    }
    const released = runtime.activeSession !== null;
    runtime.activeSession = null;
    invalidateStatus(runtime);
    if (released || previousSession) {
      emit({ type: "session-updated", session: null });
      emit({ type: "session-released", previousSession });
    }
    return {
      released,
      previousSession,
      stillBusy: busyReasonsFor(
        runtime,
        laneDevices.get(runtime.key)?.udid ?? null,
        shutdownArgs.chatSessionId?.trim() || null,
        watchedBeforeStop,
      ),
    };
  };

  const shutdown = (shutdownArgs: IosSimulatorShutdownArgs = {}): Promise<AppleShutdownResult> => (
    shutdownInternal(shutdownArgs)
  );

  /**
   * Called when the owning chat ends or is deleted. Without it the simulator
   * stays locked to a chat that no longer exists and every later launch fails
   * the ownership check.
   *
   * Sweeps EVERY lane, not just the chat's own: one chat can hold an app
   * session on one lane and a device session on another, and a per-lane release
   * would leave the second one claimed forever.
   */
  const releaseIfOwnedBy = async (
    chatSessionId: string | null | undefined,
    /**
     * `keepRunning`: let go of what the chat holds (leases, automatic
     * recordings, the device session, its claim on the app session) but
     * leave the simulator on, the app open and its live view running. A chat on
     * another machine whose turn ended asks for this (`release_remote_work_devices`).
     */
    options: { keepRunning?: boolean } = {},
  ): Promise<IosSimulatorShutdownResult> => {
    const trimmed = chatSessionId?.trim() || null;
    if (!trimmed) return { released: false, previousSession: null };
    // Its device leases (any holder name its agents gave) pass to the next in
    // line now, not when their TTL runs out. First, with no await before it:
    // a turn-end release (`keepRunning`) is checked against the chat's newer
    // turn just before this call, and a lease that turn takes during an await
    // would otherwise be ended here.
    const leasesEnded = deviceLeases.endChat(trimmed);
    if (leasesEnded > 0) args.logger.info("apple.device_leases_ended_with_chat", { chatSessionId: trimmed, count: leasesEnded });
    // A chat's turn ending also ends the recordings it started automatically.
    // Started here, with no await before it, so the list of recordings to stop
    // is fixed now: a recording the chat's next turn starts while the claims
    // below are released is not this turn's. On a turn end it runs beside the
    // claim releases (nothing is shut down then) and is awaited after them.
    const recordingsEnded = recordings.onTurnEnded(trimmed).catch((error: unknown) => {
      args.logger.debug("apple.recording_turn_end_failed", {
        chatSessionId: trimmed,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    if (!options.keepRunning) await recordingsEnded;
    let result: IosSimulatorShutdownResult = { released: false, previousSession: null };
    for (const runtime of [...runtimes.values()]) {
      // A chat can hold a device session without holding an app session, so the
      // device half is released on its own terms. Without this a closed chat
      // left its simulator claimed and no other chat could open one.
      if (runtime.hub) {
        await runtime.hub.releaseDeviceIfOwnedBy(trimmed, { keepRunning: options.keepRunning === true }).catch((error: unknown) => {
          args.logger.debug("ios_simulator.device_release_failed", {
            chatSessionId: trimmed,
            laneId: runtime.laneId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
      if (runtime.activeSession?.chatSessionId !== trimmed) continue;
      if (options.keepRunning) {
        // Only the chat's claim on the app session goes: the app and its live
        // view keep running, and the chat's next turn (or another chat) takes
        // the unowned session with its next call.
        const previousSession = runtime.activeSession;
        runtime.activeSession = { ...previousSession, chatSessionId: null };
        invalidateStatus(runtime);
        emit({ type: "session-updated", session: runtime.activeSession });
        args.logger.info("ios_simulator.session_unowned_after_turn", { chatSessionId: trimmed, laneId: runtime.laneId });
        result = { released: true, previousSession };
        continue;
      }
      args.logger.info("ios_simulator.released_with_chat_session", { chatSessionId: trimmed, laneId: runtime.laneId });
      // Identify as the owner: shutdown now refuses an anonymous non-force call.
      const released = await shutdown({ chatSessionId: trimmed, ...stayIn(runtime), force: false });
      if (released.released) result = released;
    }
    if (options.keepRunning) await recordingsEnded;
    return result;
  };

  /* ───────────────────────── live view ───────────────────────── */

  /**
   * Lanes a renderer on this machine is watching.
   *
   * The relay asks `hasLocalViewer` before it stops a capture for its last
   * remote viewer, so a web tab closing cannot black out the desktop column
   * that joined the same stream. Tracked here rather than in a main-process
   * registry because the runtime-action path — the one the desktop renderer
   * actually uses with a project open — never reaches the IPC handler that used
   * to populate one. Cleared on any stop: a stream that is gone has no viewer.
   */
  const localViewerLanes = new Set<string>();
  /**
   * The relay's viewers, when this service has a relay in front of it. Set by
   * `createAppleStreamRelayForService`; null in a process that has none.
   */
  let remoteViewers: AppleRemoteViewerProbe | null = null;
  const setRemoteViewerProbe = (probe: AppleRemoteViewerProbe | null): void => {
    remoteViewers = probe;
  };
  const markLocalViewer = (laneId: string | null | undefined): void => {
    const lane = typeof laneId === "string" ? laneId.trim() : "";
    if (lane) localViewerLanes.add(lane);
  };
  const hasLocalViewer = (laneId: string | null | undefined): boolean => {
    const lane = typeof laneId === "string" ? laneId.trim() : "";
    return lane ? localViewerLanes.has(lane) : false;
  };

  /**
   * Encodes the device screen on the machine that owns it and serves it over
   * loopback.
   *
   * There is one backend now. The old `simulator-window-capture` path had the
   * renderer mirror the real Simulator.app window, which forced a Screen
   * Recording grant, a visible window on this Mac, and a bezel in the picture —
   * and could not work at all when the simulator was on a remote Mac. The
   * helper reads the simulator's own framebuffer, so the canvas IS the device
   * screen and the desktop reads the URL below directly when the machine is
   * this one and through an SSH port forward when it is not.
   */
  const startStream = async (streamArgs: IosSimulatorStartStreamArgs = {}): Promise<IosSimulatorStreamStatus> => {
    // Ahead of resolveDevice: on Windows/Linux the device lookup fails first
    // and reported "No available iOS Simulator devices were found", which reads
    // as a fixable setup problem rather than the platform being unsupported.
    assertDarwin();
    const runtime = resolveRuntime(streamArgs);
    const device = await resolveDevice(streamArgs.deviceUdid ?? runtime.activeSession?.deviceUdid, runtime);
    const requestedFps = clampStreamFps(streamArgs.fps);
    const scale = clampStreamRatio(streamArgs.scaleFactor) ?? 1;
    const bitrateKbps = clampStreamBitrateKbps(streamArgs.bitrateKbps);
    const wantsRemoteProfile = streamArgs.profile === "remote";
    const preferredCodec = parseApplePreferredCodec(streamArgs.preferredCodec);
    const maxLongEdge = clampAppleMaxLongEdge(streamArgs.maxLongEdge);
    const wantsBoot = streamArgs.boot === true;
    if (isDeviceOff(device)) {
      // A capture "running" on a device that is off is left over from before
      // the power went (an app restart, Xcode, a reboot). Publish it stopped
      // so neither branch below hands out its dead address.
      if (runtime.streamStatus.running && runtime.streamStatus.deviceUdid === device.udid) {
        markStreamGone(runtime);
      }
      if (runtime.remoteStream?.deviceUdid === device.udid) {
        runtime.remoteStreamStopGeneration += 1;
        runtime.remoteStream = null;
      }
      // Watching never boots. The owner's 2026-09-23 report: reopening the
      // tools pane after a restart booted the simulator instead of showing
      // "{name} is off." Checked before any other lane stream is stopped, so
      // a refused viewer changes nothing.
      if (!wantsBoot) throw new AppleDeviceOffError(device);
    }

    // Isolated remote stream profile: runs its own hardware-scaled HEVC/H.264
    // encoder on the same zero-copy CaptureEngine so remote bitrate pacing and
    // keyframe recovery never interrupt or degrade a local Mac desktop viewer.
    //
    // The capabilities come with the helper's `ready` line. Read before it, they
    // are all missing, and the first viewer after a helper restart got the full
    // size local capture instead.
    if (wantsRemoteProfile) await helper().waitUntilReady();
    if (wantsRemoteProfile && helper().hasCapability?.("streamProfiles")) {
      if (wantsBoot) await ensureDeviceBooted(device, runtime.laneId);
      else if (device.state === "Booting") await waitForSimulatorBootStatus(device);
      const effectiveCodec: "h264" | "hevc" = preferredCodec === "hevc" && helper().hasCapability?.("hevc") ? "hevc" : "h264";
      const existingRemote = runtime.remoteStream;
      if (
        existingRemote
        && existingRemote.deviceUdid === device.udid
        && existingRemote.helperPid === (helperClient?.pid() ?? null)
        && existingRemote.preferredCodec === effectiveCodec
        && (maxLongEdge == null || existingRemote.maxLongEdge === maxLongEdge)
        && (bitrateKbps == null || existingRemote.bitrateKbps === bitrateKbps)
      ) {
        return remoteStreamStatus(runtime, existingRemote);
      }
      if (existingRemote && existingRemote.deviceUdid !== device.udid) await stopRemoteProfile(runtime);
      if (disposed) throw new Error("iOS simulator service has been disposed.");
      const helperForStart = helper();
      const releasePending = acquirePendingHelperOp();
      runtime.remoteStreamStartGeneration += 1;
      const startGeneration = runtime.remoteStreamStartGeneration;
      const stopGeneration = runtime.remoteStreamStopGeneration;
      runtime.remoteStreamTargetUdid = device.udid;
      runtime.remoteStreamPendingStarts += 1;
      try {
        let payload: Record<string, unknown>;
        try {
          payload = await helperForStart.send({
            type: "capture-start",
            udid: device.udid,
            fps: requestedFps,
            scale,
            profile: "remote",
            codec: effectiveCodec,
            ...(maxLongEdge != null ? { maxLongEdge } : {}),
            ...(bitrateKbps != null ? { bitrateKbps } : {}),
          });
        } finally {
          runtime.remoteStreamPendingStarts = Math.max(0, runtime.remoteStreamPendingStarts - 1);
        }
        const stopOrphanedRemote = (): Promise<void> => (
          // `remoteStreamPendingStarts` was already decremented in the inner
          // `finally`, so passing no `excludeRuntime` stops `device.udid` iff
          // neither this runtime's newer state nor any other lane/project owns it.
          sendCaptureStopIfUnowned(helperForStart, device.udid, "remote")
        );
        if (disposed || runtime.remoteStreamStopGeneration !== stopGeneration) {
          // A stop or disposal ran while `capture-start` was in flight: tear
          // down the orphaned remote capture unless this runtime restarted it
          // or another lane/project owns it, and never store its address.
          await stopOrphanedRemote();
          throw new Error(disposed ? "iOS simulator service has been disposed." : "The remote simulator stream was stopped before it finished starting.");
        }
        const url = typeof payload.url === "string" ? payload.url : null;
        const token = typeof payload.token === "string" ? payload.token : null;
        if (!url || !token) {
          throw new Error("The simulator helper started a remote capture but reported no stream address.");
        }
        const port = Number(new URL(url).port) || 0;
        const pixelWidth = typeof payload.pixelWidth === "number" ? payload.pixelWidth : null;
        const pixelHeight = typeof payload.pixelHeight === "number" ? payload.pixelHeight : null;
        const pointWidth = typeof payload.pointWidth === "number" ? payload.pointWidth : null;
        const pointHeight = typeof payload.pointHeight === "number" ? payload.pointHeight : null;
        const startedRemote = {
          deviceUdid: device.udid,
          url,
          port,
          token,
          bitrateKbps,
          preferredCodec: effectiveCodec,
          maxLongEdge,
          width: pixelWidth,
          height: pixelHeight,
          pointWidth,
          pointHeight,
          helperPid: helperForStart.pid() ?? null,
        };
        if (runtime.remoteStreamStartGeneration !== startGeneration) {
          // Check synchronously BEFORE any await: if this runtime still owns
          // `device.udid` (a newer same-device start is pending/active),
          // provisionally record the live capture without yielding so a
          // concurrent stop/dispose cannot race across an await, and so a
          // later timeout/failure on the replacement cannot orphan it.
          if (runtimeOwnsStream(runtime, device.udid, "remote")) {
            if (!runtime.remoteStream) {
              runtime.remoteStream = startedRemote;
            }
            return remoteStreamStatus(runtime, runtime.remoteStream);
          }
          await stopOrphanedRemote();
          return runtime.remoteStream
            ? remoteStreamStatus(runtime, runtime.remoteStream)
            : remoteStreamStatus(runtime, startedRemote);
        }
        runtime.remoteStream = startedRemote;
        return remoteStreamStatus(runtime, startedRemote);
      } finally {
        releasePending();
      }
    }
    if (
      runtime.streamStatus.running
      && runtime.streamStatus.deviceUdid === device.udid
      // Only a capture the LIVE helper owns. A status stamped by a helper that
      // has since died points at a dead port; the exit hook normally clears it
      // first, and this is the guard for any path that did not.
      && runtime.streamStatus.helperPid === (helperClient?.pid() ?? null)
    ) {
      // Already running for this device: join it. Never restart a shared
      // capture for a viewer's settings. A restart hands out a new address,
      // and every reader on the old one (the Mac's own view, another
      // machine's) freezes on its last frame while taps still land: the
      // owner's 2026-09-23 report of a phone that froze the MacBook's view.
      //
      // fps is not a reason either: the helper takes the framebuffer's own
      // rate, and the desktop asks for 30 where the relay asks for the default.
      //
      // A new cap goes to the live encoder instead. `capture-start` on a
      // running device keeps its server, its address and its readers; a helper
      // that knows caps rebuilds only the encoder, and an older one ignores
      // the cap. `null` asks for no cap, which must not lift a cap a remote
      // viewer set, so it never gets here; `liftStreamBitrateCap` does that.
      if (streamArgs.localViewer) markLocalViewer(runtime.laneId);
      if (bitrateKbps != null && (runtime.streamStatus.bitrateKbps ?? null) !== bitrateKbps) {
        return applyLiveBitrateCap(
          runtime,
          { udid: device.udid, fps: requestedFps, scale, bitrateKbps },
          nextCapGeneration(runtime),
        );
      }
      return runtime.streamStatus;
    }
    // A capture already running on this lane for another device has to go
    // first: the helper keys captures by udid and would leave the old one
    // streaming to a reader nobody is holding.
    if (runtime.streamStatus.running) await stopStream(stayIn(runtime));
    // The helper reads the framebuffer of a BOOTED device and refuses one that
    // is off. An explicit start boots it here; a viewer never gets this far
    // with a device that is off (see the check above). A device that is still
    // booting is waited for, not booted again.
    if (wantsBoot) await ensureDeviceBooted(device, runtime.laneId);
    else if (device.state === "Booting") await waitForSimulatorBootStatus(device);
    if (disposed) throw new Error("iOS simulator service has been disposed.");
    if (streamArgs.localViewer) markLocalViewer(runtime.laneId);
    const helperForStart = helper();
    const releasePending = acquirePendingHelperOp();
    runtime.localStreamStartGeneration += 1;
    const startGeneration = runtime.localStreamStartGeneration;
    const stopGeneration = runtime.localStreamStopGeneration;
    runtime.localStreamTargetUdid = device.udid;
    runtime.localStreamPendingStarts += 1;
    try {
      let payload: Record<string, unknown>;
      try {
        payload = await helperForStart.send({
          type: "capture-start",
          udid: device.udid,
          fps: requestedFps,
          scale,
          // Only when a caller asked for one: omitting it keeps the helper's own
          // default, which is what a local viewer wants.
          ...(bitrateKbps != null ? { bitrateKbps } : {}),
        });
      } finally {
        runtime.localStreamPendingStarts = Math.max(0, runtime.localStreamPendingStarts - 1);
      }
      if (disposed || runtime.localStreamStopGeneration !== stopGeneration) {
        // `localStreamPendingStarts` was already decremented above, so omit
        // `excludeRuntime` to stop `device.udid` iff neither a newer start on
        // this runtime nor another lane/project owns it.
        await sendCaptureStopIfUnowned(helperForStart, device.udid, "local");
        throw new Error(disposed ? "iOS simulator service has been disposed." : "The simulator stream was stopped before it finished starting.");
      }
      const url = typeof payload.url === "string" ? payload.url : null;
      const token = typeof payload.token === "string" ? payload.token : null;
      if (!url || !token) {
        throw new Error("The simulator helper started a capture but reported no stream address.");
      }
      const port = Number(new URL(url).port) || 0;
      const pixelWidth = typeof payload.pixelWidth === "number" ? payload.pixelWidth : null;
      const pixelHeight = typeof payload.pixelHeight === "number" ? payload.pixelHeight : null;
      // The helper answers with both, and both matter: pixels size the decoded
      // frame, points are the unit every input call takes.
      const pointWidth = typeof payload.pointWidth === "number" ? payload.pointWidth : null;
      const pointHeight = typeof payload.pointHeight === "number" ? payload.pointHeight : null;
      const startedStatus: IosSimulatorStreamStatus = {
        deviceUdid: device.udid,
        running: true,
        backend: IOS_SIMULATOR_STREAM_BACKEND,
        requestedBackend: IOS_SIMULATOR_STREAM_BACKEND,
        fallbackReason: null,
        degradationReason: null,
        fps: null,
        targetFps: requestedFps,
        // The requested cap, remembered so a later `startStream` can tell whether
        // the running capture already honors it.
        bitrateKbps,
        frameCount: null,
        startedAt: nowIso(),
        lastFrameAt: null,
        lastError: null,
        error: null,
        streamUrl: url,
        averageLatencyMs: null,
        latencyP50Ms: null,
        latencyP95Ms: null,
        helperPid: helperForStart.pid() ?? null,
        inputBackend: "helper",
        transport: {
          url,
          port,
          token,
          // The helper announces the codec inside the stream's own config record
          // rather than on the control channel, so the reader learns it from the
          // first record — the same place it always did.
          codec: null,
          width: pixelWidth,
          height: pixelHeight,
          pointWidth,
          pointHeight,
        },
      };
      if (runtime.localStreamStartGeneration !== startGeneration) {
        // Check synchronously BEFORE any await: if this runtime still owns
        // `device.udid` (a newer same-device start is pending/active),
        // provisionally record the live capture without yielding so a
        // concurrent stop/dispose cannot race across an await, and so a
        // later timeout/failure on the replacement cannot orphan it.
        if (runtimeOwnsStream(runtime, device.udid, "local")) {
          if (!runtime.streamStatus.running) {
            runtime.streamStatus = startedStatus;
            emit({ type: "stream-started", status: runtime.streamStatus });
          }
          return runtime.streamStatus;
        }
        await sendCaptureStopIfUnowned(helperForStart, device.udid, "local");
        return runtime.streamStatus;
      }
      runtime.streamRequestContext = {
        requestedBackend: IOS_SIMULATOR_STREAM_BACKEND,
        fallbackReason: null,
        degradationReason: null,
      };
      runtime.streamStatus = startedStatus;
      emit({ type: "stream-started", status: runtime.streamStatus });
      return runtime.streamStatus;
    } finally {
      releasePending();
    }
  };

  /** Counts caps sent to each lane's live encoder, so only the newest answer writes the status. */
  const capGenerations = new WeakMap<LaneRuntime, number>();

  /** Take the lane's next cap generation. The caller holds it and passes it to `applyLiveBitrateCap`. */
  const nextCapGeneration = (runtime: LaneRuntime): number => {
    const generation = (capGenerations.get(runtime) ?? 0) + 1;
    capGenerations.set(runtime, generation);
    return generation;
  };

  /**
   * Send a new cap to a running capture's encoder. `bitrateKbps: 0` removes
   * the cap and the helper goes back to its own default.
   *
   * `capture-start` on a running device keeps its server, its address and
   * its readers; the helper rebuilds only the encoder. `generation` comes from
   * `nextCapGeneration`.
   */
  const applyLiveBitrateCap = async (
    runtime: LaneRuntime,
    cap: { udid: string; fps: number; scale: number; bitrateKbps: number },
    generation: number,
  ): Promise<IosSimulatorStreamStatus> => {
    const stopGeneration = runtime.localStreamStopGeneration;
    const capHelper = helper();
    const releasePending = acquirePendingHelperOp();
    try {
      const payload = await capHelper.send({
        type: "capture-start",
        udid: cap.udid,
        fps: cap.fps,
        scale: cap.scale,
        bitrateKbps: cap.bitrateKbps,
      });
      if (disposed || runtime.localStreamStopGeneration !== stopGeneration || !runtime.streamStatus.running) {
        // Omit `excludeRuntime`: if this runtime restarted `cap.udid` (active or
        // pending), keep its capture alive; otherwise stop the orphaned capture.
        await sendCaptureStopIfUnowned(capHelper, cap.udid, "local");
        return runtime.streamStatus;
      }
      // A newer cap went to the helper while this one was in flight. The helper
      // applies them in order, so the newer answer is the one to record.
      if (capGenerations.get(runtime) !== generation) return runtime.streamStatus;
      const bitrateKbps = cap.bitrateKbps > 0 ? cap.bitrateKbps : null;
      const url = typeof payload.url === "string" ? payload.url : null;
      const token = typeof payload.token === "string" ? payload.token : null;
      const transport = runtime.streamStatus.transport;
      if (url && token && transport && (url !== transport.url || token !== transport.token)) {
        // The helper must answer with the address it already had. If it did
        // not, the old readers are gone anyway: record the new address and
        // announce it as a new stream so viewers attach to it.
        args.logger.warn("apple.stream_cap_changed_address", { laneId: runtime.laneId, deviceUdid: cap.udid });
        runtime.streamStatus = {
          ...runtime.streamStatus,
          bitrateKbps,
          streamUrl: url,
          transport: { ...transport, url, token, port: Number(new URL(url).port) || 0 },
        };
        emit({ type: "stream-started", status: runtime.streamStatus });
        return runtime.streamStatus;
      }
      runtime.streamStatus = { ...runtime.streamStatus, bitrateKbps };
      return runtime.streamStatus;
    } finally {
      releasePending();
    }
  };

  /**
   * Re-cap a capture that is already running, and nothing else.
   *
   * The relay's pacing lowers and restores a lane's cap while remote viewers
   * watch. `startStream` would resolve the device again (a `simctl` read) and,
   * when the capture stopped meanwhile or the lane's session moved to another
   * device, start one: a capture nobody stops, or on the wrong device. This
   * touches only the encoder of the capture that is running now.
   */
  const capLiveStream = async (capArgs: {
    laneId: string;
    bitrateKbps: number;
    profile?: "local" | "remote";
  }): Promise<IosSimulatorStreamStatus | null> => {
    const lane = laneKey(capArgs.laneId);
    const runtime = lane ? runtimes.get(lane) : null;
    if (!runtime) return null;
    const bitrateKbps = clampStreamBitrateKbps(capArgs.bitrateKbps);
    if (capArgs.profile === "remote" && helperClient?.hasCapability?.("streamProfiles")) {
      const stoppedRemote: IosSimulatorStreamStatus = {
        ...runtime.streamStatus,
        running: false,
        profile: "remote",
        bitrateKbps: null,
        streamUrl: null,
        transport: null,
      };
      const remote = runtime.remoteStream;
      if (!remote) return stoppedRemote;
      if (remote.helperPid !== (helperClient.pid() ?? null)) {
        runtime.remoteStream = null;
        return stoppedRemote;
      }
      if (bitrateKbps == null || remote.bitrateKbps === bitrateKbps) {
        return remoteStreamStatus(runtime, remote, true);
      }
      const capHelper = helper();
      const releasePending = acquirePendingHelperOp();
      try {
        await capHelper.send({
          type: "capture-start",
          udid: remote.deviceUdid,
          fps: 60,
          scale: 1,
          profile: "remote",
          codec: remote.preferredCodec,
          ...(remote.maxLongEdge != null ? { maxLongEdge: remote.maxLongEdge } : {}),
          bitrateKbps,
        });
        if (disposed || runtime.remoteStream !== remote) {
          // Omit `excludeRuntime`: stops `remote.deviceUdid` on stop, disposal,
          // or switch to another device while preserving any active/pending
          // restart on the same device (or another lane/project).
          await sendCaptureStopIfUnowned(capHelper, remote.deviceUdid, "remote");
          return disposed || !runtime.remoteStream
            ? stoppedRemote
            : remoteStreamStatus(runtime, runtime.remoteStream, true);
        }
        remote.bitrateKbps = bitrateKbps;
        return remoteStreamStatus(runtime, remote, true);
      } finally {
        releasePending();
      }
    }
    const status = runtime.streamStatus;
    if (!status.running || !status.deviceUdid) return status;
    if (status.helperPid !== (helperClient?.pid() ?? null)) return status;
    if (bitrateKbps == null || (status.bitrateKbps ?? null) === bitrateKbps) return status;
    return applyLiveBitrateCap(runtime, {
      udid: status.deviceUdid,
      fps: clampStreamFps(status.targetFps),
      scale: 1,
      bitrateKbps,
    }, nextCapGeneration(runtime));
  };

  /** Ask the helper's active encoder for an immediate IDR without tearing down VTCompressionSession. */
  const requestStreamKeyframe = async (reqArgs: {
    laneId: string;
    profile?: "local" | "remote";
  }): Promise<{ applied: boolean }> => {
    const lane = laneKey(reqArgs.laneId);
    const runtime = lane ? runtimes.get(lane) : null;
    if (!runtime || !helperClient?.hasCapability?.("forceKeyframe")) return { applied: false };
    const useRemote = reqArgs.profile === "remote" && runtime.remoteStream != null;
    const udid = useRemote ? runtime.remoteStream?.deviceUdid : runtime.streamStatus.deviceUdid;
    const pid = useRemote ? runtime.remoteStream?.helperPid : runtime.streamStatus.helperPid;
    if (!udid || pid !== (helperClient.pid() ?? null)) return { applied: false };
    const payload = await helperClient.send({
      type: "force-keyframe",
      udid,
      ...(useRemote ? { profile: "remote" } : reqArgs.profile ? { profile: reqArgs.profile } : {}),
    });
    return { applied: payload.applied === true };
  };

  /**
   * The relay's last remote viewer left and the capture keeps running for a
   * viewer on this machine: take the remote cap off, so the local view is
   * back at full quality instead of the phone's bitrate until it restarts.
   *
   * Does nothing when no cap is set, when the capture belongs to a dead
   * helper, or when a remote viewer joined again in the meantime (it keeps
   * its cap). A helper too old to know `0` refuses it, and the cap stays.
   */
  const liftStreamBitrateCap = async (liftArgs: { laneId: string }): Promise<IosSimulatorStreamStatus | null> => {
    const lane = laneKey(liftArgs.laneId);
    const runtime = lane ? runtimes.get(lane) : null;
    if (!runtime) return null;
    if (remoteViewers?.watching(lane)) return runtime.streamStatus;
    if (runtime.remoteStream && helperClient?.hasCapability?.("streamProfiles")) {
      await stopRemoteProfile(runtime);
      return runtime.streamStatus;
    }
    const status = runtime.streamStatus;
    if (!status.running || !status.deviceUdid || (status.bitrateKbps ?? null) === null) return status;
    if (status.helperPid !== (helperClient?.pid() ?? null)) return status;
    // Cleared before the helper call: a remote viewer that rejoins meanwhile
    // then sees no cap and sends its own, which the helper applies after this.
    runtime.streamStatus = { ...status, bitrateKbps: null };
    const generation = nextCapGeneration(runtime);
    try {
      const lifted = await applyLiveBitrateCap(runtime, {
        udid: status.deviceUdid,
        fps: clampStreamFps(status.targetFps),
        scale: 1,
        bitrateKbps: 0,
      }, generation);
      args.logger.info("apple.stream_cap_lifted", { laneId: lane, deviceUdid: status.deviceUdid });
      return lifted;
    } catch (error) {
      // Refused (a helper too old to know 0): the cap stays, unless a newer
      // cap was sent meanwhile.
      if (capGenerations.get(runtime) === generation) {
        runtime.streamStatus = { ...runtime.streamStatus, bitrateKbps: status.bitrateKbps };
      }
      throw error;
    }
  };

  const frameSeqByUdid = new Map<string, number>();

  // Reuse the guarded writer and the orientation-aware fallback, including
  // when the lane has never had a human viewer.
  const frame = async (frameArgs: AppleFrameArgs = {}): Promise<AppleFrameResult> => {
    assertDarwin();
    const runtime = resolveRuntime(frameArgs);
    const root = await resolveScopedRootForSession({ laneId: frameArgs.laneId }, runtime);
    // A frame follows the live view even when the hub has another device open.
    const udid = frameArgs.deviceUdid?.trim()
      || (runtime.streamStatus.running && runtime.streamStatus.deviceUdid)
      || await resolveControlDeviceUdid(null, runtime);
    const startedAtMs = Date.now();
    const shot = await captureScreenshot({
      deviceUdid: udid,
      outPath: frameArgs.outPath,
      proof: false,
    }, root, runtime, { udid, name: deviceLabelForUdid(udid) }, true);
    const completedAtMs = Date.now();
    const parsedAt = Date.parse(shot.capturedAt);
    const capturedAtMs = Number.isFinite(parsedAt) ? parsedAt : completedAtMs;
    const frameSeq = shot.frameSeq ?? ((frameSeqByUdid.get(udid) ?? 0) + 1);
    frameSeqByUdid.set(udid, frameSeq);
    return {
      filePath: shot.filePath,
      width: shot.width ?? 0,
      height: shot.height ?? 0,
      frameSeq,
      ...(shot.frameHash ? { frameHash: shot.frameHash } : {}),
      ...(shot.unchanged ? { unchanged: true } : {}),
      capturedAtMs,
      frameAgeMs: Math.max(0, completedAtMs - capturedAtMs),
      dispatchMs: Math.max(0, completedAtMs - startedAtMs),
      droppedMoves: 0,
    };
  };

  /** Wait for UI quiescence backed by `FrameCapture` frameSeq + status-bar-masked diffing. */
  const settle = async (settleArgs: AppleSettleArgs = {}): Promise<AppleSettleResult> => {
    assertDarwin();
    const runtime = resolveRuntime(settleArgs);
    const deviceUdid = await resolveControlDeviceUdid(settleArgs.deviceUdid, runtime);
    const quietMs = settleArgs.quietMs != null && Number.isFinite(Number(settleArgs.quietMs))
      ? Math.max(32, Math.min(5_000, Math.round(Number(settleArgs.quietMs))))
      : 150;
    const timeoutMs = settleArgs.timeoutMs != null && Number.isFinite(Number(settleArgs.timeoutMs))
      ? Math.max(50, Math.min(25_000, Math.round(Number(settleArgs.timeoutMs))))
      : 5_000;
    const waitForChange = Boolean(settleArgs.waitForChange);
    const reply = await helper().send({
      type: "settle",
      udid: deviceUdid,
      quietMs,
      timeoutMs,
      waitForChange,
    });
    return {
      ok: true,
      settled: reply.settled === true,
      changed: reply.changed === true,
      deviceUdid,
      frameSeq: typeof reply.frameSeq === "number" ? reply.frameSeq : null,
      hash: typeof reply.hash === "string" ? reply.hash : null,
      elapsedMs: typeof reply.elapsedMs === "number" ? reply.elapsedMs : 0,
      changes: typeof reply.changes === "number" ? reply.changes : 0,
      quietMs: typeof reply.quietMs === "number" ? reply.quietMs : quietMs,
    };
  };

  /** Wait for the next status-bar-masked frame change (and optional settle). */
  const watchFrame = async (watchArgs: AppleWatchFrameArgs = {}): Promise<AppleWatchFrameResult> => {
    assertDarwin();
    const runtime = resolveRuntime(watchArgs);
    const deviceUdid = await resolveControlDeviceUdid(watchArgs.deviceUdid, runtime);
    const timeoutMs = watchArgs.timeoutMs != null && Number.isFinite(Number(watchArgs.timeoutMs))
      ? Math.max(50, Math.min(25_000, Math.round(Number(watchArgs.timeoutMs))))
      : 5_000;
    const settleMs = watchArgs.settleMs != null && Number.isFinite(Number(watchArgs.settleMs))
      ? Math.max(0, Math.min(5_000, Math.round(Number(watchArgs.settleMs))))
      : 0;
    const sinceHash = typeof watchArgs.sinceHash === "string" && watchArgs.sinceHash.trim()
      ? watchArgs.sinceHash.trim()
      : undefined;
    const sinceSeqRaw = watchArgs.sinceSeq != null ? Number(watchArgs.sinceSeq) : null;
    if (sinceSeqRaw != null && (!Number.isFinite(sinceSeqRaw) || sinceSeqRaw < 0 || sinceSeqRaw > Number.MAX_SAFE_INTEGER)) {
      throw new Error("sinceSeq must be a safe non-negative integer.");
    }
    const sinceSeq = sinceSeqRaw != null ? Math.round(sinceSeqRaw) : undefined;
    const reply = await helper().send({
      type: "watch-frame",
      udid: deviceUdid,
      ...(sinceHash ? { sinceHash } : {}),
      ...(sinceSeq != null ? { sinceSeq } : {}),
      timeoutMs,
      settleMs,
    });
    return {
      ok: true,
      changed: reply.changed === true,
      settled: reply.settled === true,
      deviceUdid,
      frameSeq: typeof reply.frameSeq === "number" ? reply.frameSeq : null,
      hash: typeof reply.hash === "string" ? reply.hash : null,
      elapsedMs: typeof reply.elapsedMs === "number" ? reply.elapsedMs : 0,
    };
  };

  /**
   * The hub, behind the same platform gate the rest of the surface uses.
   *
   * Every device-hub method shells out to `xcrun`. Without this a Windows or
   * Linux caller got `spawn xcrun ENOENT` from the action surface instead of
   * the one sentence that says why, which reads as a broken install rather
   * than an unsupported platform.
   */
  const darwinHub = (scope: { laneId?: string | null; chatSessionId?: string | null } = {}): IosDeviceHub => {
    assertDarwin();
    return hub(resolveRuntime(scope));
  };

  /* ───────────────────────── input ───────────────────────── */

  /**
   * Run a gesture's steps with nothing else written between them (see
   * `SimHelperClient.sendGesture`): a snapshot or a screenshot from another
   * caller can no longer hold the finger down between a tap's begin and end.
   */
  const helperGesture = <T>(gesture: (send: SimHelperTransport["send"]) => Promise<T>): Promise<T> =>
    helper().sendGesture(gesture);

  // Keep both hashes and the input in one helper slot. A failed probe must
  // never cause an already delivered gesture to be retried.
  const measureInput = async (
    send: SimHelperTransport["send"],
    udid: string,
    enabled: boolean,
    input: () => Promise<void>,
    options: { timeoutMs?: number; settleMs?: number } = {},
  ) => {
    const probe = async (before?: string) => {
      const reply = await send({
        type: "input-frame",
        udid,
        before,
        ...(before !== undefined ? { timeoutMs: options.timeoutMs ?? INPUT_EFFECT_BUDGET_MS } : {}),
        ...(before !== undefined && options.settleMs ? { settleMs: options.settleMs } : {}),
      }).catch(() => null);
      if (!reply) return null;
      const hash = typeof reply.hash === "string" ? reply.hash : null;
      const changed = typeof reply.changed === "boolean" ? reply.changed : null;
      return { hash, changed };
    };
    const beforeProbe = enabled ? await probe() : null;
    const before = beforeProbe?.hash ?? null;
    await input();
    if (!before) return undefined;
    const afterProbe = await probe(before);
    if (!afterProbe || (!afterProbe.hash && afterProbe.changed === null)) return undefined;
    const changed = afterProbe.changed !== null ? afterProbe.changed : before !== afterProbe.hash;
    return changed
      ? { status: "observed" as const, changed: true, reason: "the screen image changed" }
      : { status: "unconfirmed" as const, changed: false, reason: "screen image unchanged" };
  };

  /**
   * A tap, as the helper wants it: a begin and an end at the same point.
   *
   * The helper's wire unit is DEVICE POINTS (`Protocol.swift`'s `DevicePoint`,
   * normalised to a 0..1 fraction in `DeviceMetrics` on the far side), which is
   * the same unit idb's `ui tap` took — so no call site had to change its
   * coordinates when the engine did.
   */
  const helperTap = async (deviceUdid: string, x: number, y: number, space: HelperPointSpace, compare = false, measure = false, count = 1) =>
    helperGesture(async (send) => {
      const tapCount = Math.max(1, Math.min(3, Math.round(count) || 1));
      const client = helper();
      const helperSupportsMultiTap = client.hasCapability ? client.hasCapability("multiTap") : true;
      // Single-IPC native `tap` with adaptive early-exit settle (saves 3 IPC
      // round trips vs input-frame + touch begin + touch end + input-frame).
      // For `tapCount > 1`, require a helper that advertises `multiTap` (and
      // reports `tapsPerformed === tapCount`) so an older v1 binary never
      // silently drops extra taps.
      if ((compare || measure || tapCount > 1) && (tapCount === 1 || helperSupportsMultiTap)) {
        try {
          const reply = await send({
            type: "tap",
            udid: deviceUdid,
            x,
            y,
            space,
            checkEffect: compare || measure,
            ...(tapCount > 1 ? { count: tapCount } : {}),
          });
          const countSatisfied = tapCount === 1 || reply.tapsPerformed === tapCount;
          if (reply.tapped === true && countSatisfied) {
            if (typeof reply.changed !== "boolean") return undefined;
            return reply.changed
              ? { status: "observed" as const, changed: true, reason: "the screen image changed" }
              : { status: "unconfirmed" as const, changed: false, reason: "no screen change during the tap check" };
          }
          if (reply.tapped === true && !countSatisfied) {
            // An older helper ignored `count` and performed 1 tap; complete the remaining taps.
            for (let i = 1; i < tapCount; i += 1) {
              await send({ type: "touch", udid: deviceUdid, phase: "begin", x, y, space });
              await send({ type: "touch", udid: deviceUdid, phase: "end", x, y, space });
            }
            return undefined;
          }
        } catch (error) {
          if (!(error instanceof SimHelperError && error.code === "unknown-command")) throw error;
        }
      }
      if (compare && tapCount === 1) {
        try {
          const { changed } = await send({ type: "checked-tap", udid: deviceUdid, x, y, space });
          if (typeof changed !== "boolean") return undefined;
          return changed
            ? { status: "observed" as const, changed, reason: "the screen image changed" }
            : { status: "unconfirmed" as const, changed, reason: "no screen change during the tap check" };
        } catch (error) {
          // Only an older helper that rejected the verb is safe to retry.
          if (!(error instanceof SimHelperError && error.code === "unknown-command")) throw error;
        }
      }
      return measureInput(send, deviceUdid, measure, async () => {
        for (let i = 0; i < tapCount; i += 1) {
          await send({ type: "touch", udid: deviceUdid, phase: "begin", x, y, space });
          await send({ type: "touch", udid: deviceUdid, phase: "end", x, y, space });
        }
      }, { timeoutMs: TAP_EFFECT_BUDGET_MS });
    });

  /** `paceMs`: the pause between keys while a recording runs, so the video shows typing. */
  const helperType = async (
    send: SimHelperTransport["send"],
    deviceUdid: string,
    text: string,
    paceMs?: number,
    clear?: boolean,
  ): Promise<void> => {
    const client = helper();
    const helperSupportsClear = client.hasCapability ? client.hasCapability("clearType") : true;
    if (clear && !helperSupportsClear) {
      // Older v1 helper does not honor `clear: true` inside `type`; send Cmd+A
      // then Backspace explicitly over the v1 `key` verb before typing.
      await send({ type: "key", udid: deviceUdid, phase: "down", usage: 0xe3 });
      await send({ type: "key", udid: deviceUdid, phase: "down", usage: 0x04 });
      await send({ type: "key", udid: deviceUdid, phase: "up", usage: 0x04 });
      await send({ type: "key", udid: deviceUdid, phase: "up", usage: 0xe3 });
      await send({ type: "key", udid: deviceUdid, phase: "down", usage: 0x2a });
      await send({ type: "key", udid: deviceUdid, phase: "up", usage: 0x2a });
    }
    await send({
      type: "type",
      udid: deviceUdid,
      text,
      ...(paceMs ? { paceMs } : {}),
      ...(clear && helperSupportsClear ? { clear: true } : {}),
    });
  };

  /**
   * A drag/swipe, routed through the helper's native single-IPC paced `swipe`
   * command (smooth 60–120Hz stepping, crisp release velocity, settle-checked
   * effect). Falls back to legacy multi-touch stepping only if talking to an
   * older helper binary that does not recognize `swipe`.
   */
  const helperSwipe = async (
    deviceUdid: string,
    input: { startX: number; startY: number; endX: number; endY: number; durationMs?: number | null },
    space: HelperPointSpace,
    measure = false,
  ) => {
    const requestedMs = input.durationMs ?? DEFAULT_SWIPE_DURATION_MS;
    if (!Number.isFinite(requestedMs)) throw new Error("durationMs must be a number.");
    const durationMs = Math.max(48, Math.min(requestedMs, MAX_SWIPE_DURATION_MS));
    const steps = Math.ceil(durationMs / DRAG_STEP_MS);
    return helperGesture(async (send) => {
      try {
        const reply = await send({
          type: "swipe",
          udid: deviceUdid,
          startX: input.startX,
          startY: input.startY,
          endX: input.endX,
          endY: input.endY,
          durationMs,
          space,
          checkEffect: measure,
        });
        if (reply.swiped === true) {
          if (typeof reply.changed === "boolean") {
            return reply.changed
              ? { status: "observed" as const, changed: true, reason: "the screen image changed" }
              : { status: "unconfirmed" as const, changed: false, reason: "screen image unchanged" };
          }
          return undefined;
        }
      } catch (error) {
        if (!(error instanceof SimHelperError && error.code === "unknown-command")) throw error;
      }
      return measureInput(send, deviceUdid, measure, async () => {
        let x = input.startX;
        let y = input.startY;
        await send({ type: "touch", udid: deviceUdid, phase: "begin", x, y, space });
        try {
          // Give UIKit a frame to register down. Schedule against the start so
          // helper round trips do not accumulate into a slow drag.
          const start = performance.now();
          for (let step = 1; step <= steps; step++) {
            const remaining = start + durationMs * step / steps - performance.now();
            if (remaining > 0) await delay(remaining);
            x = input.startX + (input.endX - input.startX) * step / steps;
            y = input.startY + (input.endY - input.startY) * step / steps;
            await send({ type: "touch", udid: deviceUdid, phase: "move", x, y, space });
          }
        } finally {
          await send({ type: "touch", udid: deviceUdid, phase: "end", x, y, space });
        }
      }, { settleMs: SWIPE_EFFECT_SETTLE_MS });
    });
  };

  /** A finger held down at one point for `durationMs`, then lifted, as one gesture. */
  const helperHold = async (
    deviceUdid: string,
    x: number,
    y: number,
    durationMs: number,
    space: HelperPointSpace,
    measure = false,
  ) => helperGesture((send) => measureInput(send, deviceUdid, measure, async () => {
    await send({ type: "touch", udid: deviceUdid, phase: "begin", x, y, space });
    try {
      await delay(durationMs);
    } finally {
      // The finger always comes up, even if the wait was cut short.
      await send({ type: "touch", udid: deviceUdid, phase: "end", x, y, space });
    }
  }));

  /* ───────────────────────── iPad windows ───────────────────────── */

  const windowControl = createAppleWindowControl({
    readAccessibilityElements: (deviceUdid) => readAccessibilityElements(deviceUdid),
    readAccessibilityElementAt: (deviceUdid, x, y) => readAccessibilityElementAt(deviceUdid, x, y),
    enqueueControl: (action, runControl, timeoutMs) => enqueueControl(action, runControl, timeoutMs),
    helperGesture: (gesture) => helperGesture(gesture),
    helperTap: async (deviceUdid, x, y, space) => { await helperTap(deviceUdid, x, y, space); },
    helperSwipe: async (deviceUdid, input, space) => { await helperSwipe(deviceUdid, input, space); },
    helperHold: async (deviceUdid, x, y, durationMs, space) => { await helperHold(deviceUdid, x, y, durationMs, space); },
    getScreenSnapshot: (snapshotArgs) => getScreenSnapshot(snapshotArgs),
    touchDevice: (deviceUdid) => maintenance?.touch(deviceUdid),
    logger: args.logger,
  });

  /** Lay out the front app's window on an iPad (`daex apple window`); see `appleWindowControl.ts`. */
  const windowLayout = async (layoutArgs: AppleWindowLayoutArgs = {}): Promise<AppleWindowLayoutResult> => {
    assertDarwin();
    const runtime = resolveRuntime(layoutArgs);
    const deviceUdid = await resolveControlDeviceUdid(layoutArgs.deviceUdid, runtime);
    return windowControl.windowLayout(deviceUdid, runtime.key, layoutArgs);
  };

  const tap = async (point: {
    deviceUdid?: string | null;
    x: number;
    y: number;
    count?: number | null;
    laneId?: string | null;
    chatSessionId?: string | null;
    source?: AppleInputSource;
    noRecord?: boolean | null;
  }, compare = false) => {
    assertDarwin();
    const runtime = resolveRuntime(point);
    const deviceUdid = await resolveControlDeviceUdid(point.deviceUdid, runtime);
    const x = normalizeCoordinate(point.x, "x");
    const y = normalizeCoordinate(point.y, "y");
    const count = point.count == null ? 1 : Math.max(1, Math.min(3, Math.round(Number(point.count)) || 1));
    return enqueueControl("tap", async () => {
      // Whoever taps now, a live finger still held on this lane comes up first.
      await liftLiveTouch(runtime.key, "tap", runtime.laneId);
      const effect = await helperTap(deviceUdid, x, y, inputPointSpace(point.source), compare, point.source !== "user", count);
      runtime.streamStatus = { ...runtime.streamStatus, inputBackend: "helper" };
      noteInput(runtime, { udid: deviceUdid, kind: "tap", x, y, source: point.source, noRecord: point.noRecord, chatSessionId: point.chatSessionId });
      return { ok: true as const, ...(effect ? { effect } : {}) };
    });
  };

  /**
   * A press held at one point: begin, hold, end, as one helper gesture so
   * nothing else lands while the finger is down (`sendGesture`). What opens a
   * context menu or starts a drag-to-reorder; `tap` holds for no time at all.
   * The hold is clamped to 100 ms–5 s, inside the control slot's timeout.
   */
  const longPress = async (input: IosSimulatorLongPressArgs): Promise<{ ok: true; action: "long-press"; durationMs: number; effect?: { status: "observed" | "unconfirmed"; changed: boolean; reason: string } }> => {
    assertDarwin();
    const runtime = resolveRuntime(input);
    const deviceUdid = await resolveControlDeviceUdid(input.deviceUdid, runtime);
    const x = normalizeCoordinate(input.x, "x");
    const y = normalizeCoordinate(input.y, "y");
    const requested = input.durationMs ?? APPLE_LONG_PRESS_DEFAULT_MS;
    if (!Number.isFinite(requested) || requested <= 0) throw new Error("durationMs must be a positive number of milliseconds.");
    const durationMs = Math.round(Math.min(APPLE_LONG_PRESS_MAX_MS, Math.max(APPLE_LONG_PRESS_MIN_MS, requested)));
    const space = inputPointSpace(input.source);
    return enqueueControl("tap", async () => {
      await liftLiveTouch(runtime.key, "long-press", runtime.laneId);
      const effect = await helperHold(deviceUdid, x, y, durationMs, space, input.source !== "user");
      runtime.streamStatus = { ...runtime.streamStatus, inputBackend: "helper" };
      noteInput(runtime, { udid: deviceUdid, kind: "tap", x, y, source: input.source, noRecord: input.noRecord, chatSessionId: input.chatSessionId });
      return { ok: true, action: "long-press", durationMs, ...(effect ? { effect } : {}) };
    });
  };

  /**
   * A hardware button press through the helper's `button` command.
   *
   * Same ownership ladder as `tap` (`resolveRuntime` → `resolveControlDeviceUdid`
   * → `enqueueControl`). Not overlay input, so this does not call `noteInput`.
   *
   * `shake` is in the public union so the column can name it, but it is not a
   * helper button and this Xcode's `simctl` has no shake verb — refused with
   * `APPLE_BUTTON_UNSUPPORTED`.
   */
  const pressButton = async (buttonArgs: ApplePressButtonArgs): Promise<ApplePressButtonResult> => {
    assertDarwin();
    const rawName = typeof buttonArgs.name === "string" ? buttonArgs.name.trim() : "";
    if (!isAppleHardwareButtonName(rawName)) {
      throw new Error(
        `${APPLE_BUTTON_UNSUPPORTED_CODE}: '${buttonArgs.name}' is not a hardware button ${BRAND.NAME} can press. Valid names: ${APPLE_HARDWARE_BUTTONS.join(", ")}.`,
      );
    }
    const runtime = resolveRuntime(buttonArgs);
    const deviceUdid = await resolveControlDeviceUdid(buttonArgs.deviceUdid, runtime);
    return enqueueControl("pressButton", async () => {
      const measure = buttonArgs.source !== "user";
      switch (rawName) {
        case "home":
        case "lock":
        case "volume-up":
        case "volume-down":
        case "siri": {
          const effect = await helperGesture((send) => measureInput(send, deviceUdid, measure, async () => {
            try {
              await send({ type: "button", udid: deviceUdid, name: rawName });
            } catch (error) {
              if (error instanceof SimHelperError && error.code === "unsupported-button") {
                throw new Error(`${APPLE_BUTTON_UNSUPPORTED_CODE}: ${error.message}`);
              }
              throw error;
            }
          }));
          runtime.streamStatus = { ...runtime.streamStatus, inputBackend: "helper" };
          return { ok: true, ...(effect ? { effect } : {}) };
        }
        case "app-switcher": {
          // The helper's `app_switcher` is Simulator's own App Switcher: two
          // home presses 150 ms apart. Two separate `home` calls would not do
          // it, because the helper's `home` relaunches SpringBoard instead of
          // pressing a button, and the gap between two calls is too long.
          const effect = await helperGesture((send) => measureInput(send, deviceUdid, measure, async () => {
            await send({ type: "button", udid: deviceUdid, name: "app_switcher" });
          }));
          runtime.streamStatus = { ...runtime.streamStatus, inputBackend: "helper" };
          return { ok: true, ...(effect ? { effect } : {}) };
        }
        case "shake":
          throw new Error(
            `${APPLE_BUTTON_UNSUPPORTED_CODE}: shake is not a helper button, and this Xcode's simctl has no shake command.`,
          );
        default: {
          const unexpected: never = rawName;
          throw new Error(`${APPLE_BUTTON_UNSUPPORTED_CODE}: '${unexpected}' is not a hardware button ${BRAND.NAME} can press.`);
        }
      }
    });
  };

  /** The lane whose device this is, for an event about a device no stream is showing. */
  const laneIdHoldingUdid = (udid: string): string | null =>
    laneDevices.list().find((device) => device.udid === udid)?.laneId ?? null;

  /** The iPhone Duo's own surface: posture, panels, model, skill, renders. */
  const duo = createAppleDuoService<LaneRuntime>({
    assertDarwin,
    run: (command, commandArgs, options) => run(command, commandArgs, options),
    helperSend: (command) => helper().send(command),
    resolveRuntime,
    resolveControlDeviceUdid,
    resolveScopedRootForSession,
    enqueueControl,
    fileScreenshotAsProof,
    proofOwnerChatId,
    emit,
    logger: args.logger,
    captureAnalytics: (outcome) => args.captureAnalytics?.(outcome),
    readPngSize,
    nowIso,
    screenshotSegments: SCREENSHOT_CACHE_SEGMENTS,
    deviceSupportsDuo,
  });

  /**
   * Set the device orientation, and then go and look.
   *
   * The helper's `orientation` command answers `true` when its GSEvent reached
   * `PurpleWorkspacePort` with `KERN_SUCCESS` — a statement about a mach
   * message, not about iOS. Measured on 2026-09-21, on a machine with no
   * `Simulator.app` installed anywhere:
   *
   * - the send always succeeds and the DEVICE orientation really does change;
   * - whether the SCREEN turns is the foreground app's decision. SpringBoard
   *   and Settings on an iPhone are portrait-only, so four landscape rotates
   *   reported success and left the framebuffer at 1179x2556; Safari, launched
   *   afterwards onto the already-turned device, came up at 2556x1179;
   * - `portrait-upside-down` is refused the same way on an iPhone.
   *
   * So `applied` is decided by the framebuffer: read it, send, then wait for it
   * to land on the requested axis. A rotation nobody can see is reported as
   * `applied: false` with a reason, because the alternative is a viewer that
   * draws an upright screen on its side.
   */
  const rotate = async (rotateArgs: AppleRotateArgs): Promise<AppleRotateResult> => {
    assertDarwin();
    const rawOrientation = typeof rotateArgs.orientation === "string" ? rotateArgs.orientation.trim() : "";
    if (!isAppleDeviceOrientation(rawOrientation)) {
      throw new Error(
        `orientation must be ${APPLE_DEVICE_ORIENTATIONS.join(", ")}.`,
      );
    }
    const runtime = resolveRuntime(rotateArgs);
    const deviceUdid = await resolveControlDeviceUdid(rotateArgs.deviceUdid, runtime);
    const value = APPLE_HELPER_ORIENTATION_VALUE[rawOrientation];
    const wantedAxis = appleOrientationFamily(rawOrientation);
    return enqueueControl("rotate", async () => {
      lastScreenshotByUdid.delete(deviceUdid);
      const postureBefore = await duo.foldablePosture(deviceUdid, "apple.rotate_posture_unreadable");
      if (postureBefore) return duo.rotate(deviceUdid, rawOrientation, value, postureBefore, APPLE_ROTATE_SETTLE_TIMEOUT_MS);
      const frameBefore = await readSimulatorFramebufferGeometry(deviceUdid);
      const payload = await helper().send({ type: "orientation", udid: deviceUdid, value });
      runtime.streamStatus = { ...runtime.streamStatus, inputBackend: "helper" };
      if (payload.applied !== true) {
        return {
          applied: false,
          orientation: rawOrientation,
          verification: "send-failed",
          reason: APPLE_ROTATE_SEND_FAILED_CODE,
          detail: "The simulator helper could not deliver the orientation event to this device.",
          frameBefore,
          frameAfter: null,
        };
      }
      const axisBefore = frameBefore ? frameAxis(frameBefore) : null;
      if (!axisBefore) {
        // No reading means no claim. The event went out and may well have been
        // taken; saying `applied: true` on that basis is the bug this replaced.
        return {
          applied: false,
          orientation: rawOrientation,
          verification: "unmeasurable",
          reason: APPLE_ROTATE_UNMEASURABLE_CODE,
          detail: "The orientation event was sent, but this device's screen could not be read, so nothing is confirmed.",
          frameBefore,
          frameAfter: null,
        };
      }
      if (axisBefore === wantedAxis) {
        return {
          applied: true,
          orientation: rawOrientation,
          verification: "already-on-axis",
          reason: null,
          detail: `The screen is ${wantedAxis}. A turn within ${wantedAxis} leaves the same pixel size, so the exact side is not confirmed.`,
          frameBefore,
          frameAfter: frameBefore,
        };
      }
      const deadline = Date.now() + APPLE_ROTATE_SETTLE_TIMEOUT_MS;
      let frameAfter = frameBefore;
      for (;;) {
        const reading = await readSimulatorFramebufferGeometry(deviceUdid);
        if (reading) {
          frameAfter = reading;
          if (frameAxis(reading) === wantedAxis) {
            return {
              applied: true,
              orientation: rawOrientation,
              verification: "rotated",
              reason: null,
              detail: null,
              frameBefore,
              frameAfter,
            };
          }
        }
        if (Date.now() >= deadline) break;
        // A reading that failed outright costs nothing, so pace the loop
        // rather than spinning through the whole budget in one tick.
        await delay(150);
      }
      return {
        applied: false,
        orientation: rawOrientation,
        verification: "not-adopted",
        reason: APPLE_ROTATE_NOT_ADOPTED_CODE,
        detail: `The device turned to ${rawOrientation}, and the app on screen stayed ${axisBefore}. iOS only rotates the screen for an app that supports that orientation — the Home Screen and Settings are portrait-only on an iPhone, and no iPhone supports portrait upside down.`,
        frameBefore,
        frameAfter,
      };
    }, APPLE_ROTATE_CONTROL_TIMEOUT_MS);
  };

  /**
   * Scroll, through the helper's own gesture rather than a bounded drag.
   *
   * The helper turns the delta into a touch drag on the digitizer and
   * re-anchors the finger when it nears an edge, so a scroll longer than the
   * screen keeps going. `drag` cannot do that: one stroke, bounded by the
   * bezel. This is why `scroll` is its own verb and not sugar over `drag`.
   *
   * The direction is the VIEWPORT's, so `down` reveals what is below. The
   * helper speaks in content movement, where that is a negative delta — the
   * flip lives here so no caller carries both models.
   */
  const scroll = async (scrollArgs: AppleScrollArgs): Promise<AppleScrollResult> => {
    assertDarwin();
    const direction = typeof scrollArgs.direction === "string" ? scrollArgs.direction.trim() : "";
    if (!isAppleScrollDirection(direction)) {
      throw new Error(`direction must be ${APPLE_SCROLL_DIRECTIONS.join(", ")}.`);
    }
    const amount = scrollArgs.amount ?? APPLE_SCROLL_DEFAULT_AMOUNT;
    if (!Number.isFinite(amount) || amount <= 0) throw new Error("amount must be a positive number of device pixels.");
    const hasAnchorX = scrollArgs.anchorX != null;
    const hasAnchorY = scrollArgs.anchorY != null;
    // Half an anchor is a caller bug, not a request for the centre — the same
    // rule the helper's own parser enforces, stated here so the error names the
    // argument rather than arriving as a helper protocol failure.
    if (hasAnchorX !== hasAnchorY) throw new Error("anchorX and anchorY must be given together.");
    const anchor = hasAnchorX
      ? {
        anchorX: normalizeCoordinate(scrollArgs.anchorX, "anchorX"),
        anchorY: normalizeCoordinate(scrollArgs.anchorY, "anchorY"),
      }
      : null;
    const { deltaX, deltaY } = APPLE_SCROLL_DELTAS[direction](amount);
    const runtime = resolveRuntime(scrollArgs);
    const deviceUdid = await resolveControlDeviceUdid(scrollArgs.deviceUdid, runtime);
    return enqueueControl("scroll", async () => {
      const measure = scrollArgs.source !== "user";
      const space = inputPointSpace(scrollArgs.source);
      const effect = await helperGesture(async (send) => {
        if (!measure) {
          await send({ type: "scroll", udid: deviceUdid, deltaX, deltaY, ...(anchor ?? {}), space });
          return undefined;
        }
        // Single-IPC native `scroll` with `checkEffect: true`. Never re-send
        // `scroll` on an empty `{}` reply (an older helper already executed the
        // first scroll even if it ignored `checkEffect`).
        const reply = await send({
          type: "scroll",
          udid: deviceUdid,
          deltaX,
          deltaY,
          ...(anchor ?? {}),
          space,
          checkEffect: true,
        });
        if (typeof reply.changed !== "boolean") return undefined;
        return reply.changed
          ? { status: "observed" as const, changed: true, reason: "the screen image changed" }
          : { status: "unconfirmed" as const, changed: false, reason: "screen image unchanged" };
      });
      runtime.streamStatus = { ...runtime.streamStatus, inputBackend: "helper" };
      // A scroll IS injected input under the auto-record contract: it changes
      // what is on screen, and a video that skips it shows a jump cut. The
      // source is carried through so a person scrolling the pane does not look
      // like an agent and start a recording.
      noteInput(runtime, { udid: deviceUdid, kind: "drag", source: scrollArgs.source, noRecord: scrollArgs.noRecord, chatSessionId: scrollArgs.chatSessionId });
      return { ok: true as const, action: "scroll" as const, direction, deltaX, deltaY, ...(effect ? { effect } : {}) };
    });
  };

  /**
   * Text through the helper's keyboard, to whatever has focus.
   *
   * Check focus before agent input when the helper supports it. Viewer
   * keystrokes and fill-element already have a target.
   */
  const typeText = async (
    input: { deviceUdid?: string | null; text: string; laneId?: string | null; chatSessionId?: string | null; source?: AppleInputSource; noRecord?: boolean | null },
    /** `secure`: the caller already knows the field (fill-element); it decides whether the text shows. */
    options: { checkFocus?: boolean; secure?: boolean; clear?: boolean } = {},
  ): Promise<{
    ok: true;
    focus?: "field" | "none" | "unsupported";
    focused?: string | null;
    warning?: string | null;
    message?: string | null;
    effect?: { status: "observed" | "unconfirmed"; changed: boolean; reason: string };
  }> => {
    assertDarwin();
    const runtime = resolveRuntime(input);
    const deviceUdid = await resolveControlDeviceUdid(input.deviceUdid, runtime);
    const checkFocus = options.checkFocus !== false && input.source !== "user";
    const pace = appleTypingPace(runtime.key, input.text);
    const perCharBudgetMs = Math.max(45, (pace?.paceMs ?? 0) + 25);
    const typeTimeoutMs = Math.max(CONTROL_TIMEOUT_MS, Math.min(60_000, 4_000 + input.text.length * perCharBudgetMs));
    return enqueueControl("text", async () => {
      const focused = checkFocus ? await readFocusedElement(deviceUdid).catch(() => undefined) : undefined;
      if (focused === null || (focused && !isEditableIosElement(focused))) {
        throw new AdeExpectedError("No text field has keyboard focus. Tap a field first or use fill-element.", "user");
      }
      const startedAtMs = Date.now();
      const effect = await helperGesture((send) => measureInput(send, deviceUdid, input.source !== "user", async () => {
        await helperType(send, deviceUdid, input.text, pace?.paceMs, options.clear);
      }));
      runtime.streamStatus = { ...runtime.streamStatus, inputBackend: "helper" };
      // A secure field's text never shows on a recording ("Never for password fields").
      // Fail closed: the text goes on only when the field is known and is not a secure field.
      const showText = options.secure !== undefined
        ? !options.secure
        : focused !== undefined && !(focused && isSecureField(focused));
      noteInput(runtime, {
        udid: deviceUdid,
        kind: "type",
        ...(showText ? { text: input.text } : {}),
        source: input.source,
        noRecord: input.noRecord,
        chatSessionId: input.chatSessionId,
        ...(pace ? { startedAtMs, seconds: pace.seconds } : {}),
      });
      if (focused === undefined) {
        if (checkFocus) {
          const warning = "Keyboard focus check is unsupported on this simulator runtime; verify typed text with a snapshot or screenshot.";
          return { ok: true, focus: "unsupported", warning, message: warning, ...(effect ? { effect } : {}) };
        }
        return { ok: true, ...(effect ? { effect } : {}) };
      }
      return { ok: true, focus: "field", focused: describeElement(focused), ...(effect ? { effect } : {}) };
    }, typeTimeoutMs);
  };

  /**
   * One real key press, with modifiers held around it: key-down and key-up
   * HID events through the helper, the way a hardware keyboard sends them.
   * `typeText` only spells characters, so it had no arrows, no escape and no
   * ⌘-shortcuts. Every modifier is released even when a press fails, or the
   * device would keep ⌘ held for the next command.
   */
  const pressKey = async (input: IosSimulatorPressKeyArgs): Promise<{ ok: true; key: string }> => {
    assertDarwin();
    const usage = appleKeyUsage(input.key ?? "");
    if (usage === null) {
      throw new AdeExpectedError(
        `Unknown key ${JSON.stringify(input.key)}. Keys: ${Object.keys(APPLE_NAMED_KEY_USAGES).join(", ")}, or one letter or digit.`,
        "user",
      );
    }
    const modifierNames = (input.modifiers ?? []).map((name) => name.trim().toLowerCase()).filter(Boolean);
    const modifiers = modifierNames.map((name) => {
      const modifier = APPLE_KEY_MODIFIER_USAGES[name];
      if (modifier === undefined) {
        throw new AdeExpectedError(
          `Unknown modifier ${JSON.stringify(name)}. Modifiers: ${Object.keys(APPLE_KEY_MODIFIER_USAGES).join(", ")}.`,
          "user",
        );
      }
      return modifier;
    });
    const runtime = resolveRuntime(input);
    const deviceUdid = await resolveControlDeviceUdid(input.deviceUdid, runtime);
    const label = [...modifierNames, input.key.trim().toLowerCase()].join("+");
    return enqueueControl("text", async () => {
      const effect = await helperGesture((transport) => measureInput(transport, deviceUdid, input.source !== "user", async () => {
        const send = (phase: "down" | "up", code: number) => transport({ type: "key", udid: deviceUdid, phase, usage: code });
        const held: number[] = [];
        try {
          for (const modifier of modifiers) {
            await send("down", modifier);
            held.push(modifier);
          }
          await send("down", usage);
          await send("up", usage);
        } finally {
          for (const modifier of held.reverse()) {
            await send("up", modifier).catch(() => undefined);
          }
        }
      }));
      runtime.streamStatus = { ...runtime.streamStatus, inputBackend: "helper" };
      noteInput(runtime, { udid: deviceUdid, kind: "type", text: `[${label}]`, source: input.source, noRecord: input.noRecord, chatSessionId: input.chatSessionId });
      return { ok: true, action: "key", key: label, ...(effect ? { effect } : {}) };
    });
  };

  const drag = async (input: IosSimulatorDragArgs, action: "drag" | "swipe" = "drag"): Promise<{ ok: true; action: "drag" | "swipe" }> => {
    assertDarwin();
    const runtime = resolveRuntime(input);
    const deviceUdid = await resolveControlDeviceUdid(input.deviceUdid, runtime);
    const startX = normalizeCoordinate(input.startX, "startX");
    const startY = normalizeCoordinate(input.startY, "startY");
    const endX = normalizeCoordinate(input.endX, "endX");
    const endY = normalizeCoordinate(input.endY, "endY");
    const durationMs = input.durationMs;
    const deltaValue = input.delta;
    return enqueueControl("drag", async () => {
      await liftLiveTouch(runtime.key, "drag", runtime.laneId);
      if (durationMs != null && !Number.isFinite(durationMs)) throw new Error("durationMs must be a number.");
      // `delta` was idb's step size and the helper owns its own stepping now.
      // Still validated rather than ignored: a caller passing a nonsense delta
      // has a bug, and silently accepting it hides it.
      if (deltaValue != null && (!Number.isFinite(deltaValue) || deltaValue <= 0)) throw new Error("delta must be a positive number.");
      const effect = await helperSwipe(deviceUdid, { startX, startY, endX, endY, durationMs }, inputPointSpace(input.source), input.source !== "user");
      runtime.streamStatus = { ...runtime.streamStatus, inputBackend: "helper" };
      noteInput(runtime, { udid: deviceUdid, kind: "drag", x: endX, y: endY, source: input.source, noRecord: input.noRecord, chatSessionId: input.chatSessionId });
      // Named, so the answer does not read as a tap.
      return { ok: true, action, ...(effect ? { effect } : {}) };
    });
  };

  /**
   * Bounded multi-point continuous touch path (`daex apple touch-path`), executed
   * in ONE helper IPC round-trip with guaranteed touch-up (never sticks down).
   */
  const touchPath = async (input: IosSimulatorTouchPathArgs): Promise<IosSimulatorTouchPathResult> => {
    assertDarwin();
    if (!Array.isArray(input.points) || input.points.length < 2) {
      throw new Error("touchPath requires points (an array of at least 2 points).");
    }
    if (input.points.length > 1_000) {
      throw new Error("touchPath points cannot exceed 1000 points.");
    }
    const points = input.points.map((pt, index) => {
      const x = normalizeCoordinate(pt?.x, `points[${index}].x`);
      const y = normalizeCoordinate(pt?.y, `points[${index}].y`);
      let atMs: number | undefined;
      if (pt?.atMs != null) {
        if (typeof pt.atMs !== "number" || !Number.isFinite(pt.atMs) || pt.atMs < 0 || pt.atMs > MAX_SWIPE_DURATION_MS) {
          throw new Error(`points[${index}].atMs must be between 0 and ${MAX_SWIPE_DURATION_MS}.`);
        }
        atMs = Math.round(pt.atMs);
      }
      return { x, y, ...(atMs !== undefined ? { atMs } : {}) };
    });
    let durationMs: number | undefined;
    if (input.durationMs != null) {
      if (typeof input.durationMs !== "number" || !Number.isFinite(input.durationMs) || input.durationMs <= 0 || input.durationMs > MAX_SWIPE_DURATION_MS) {
        throw new Error(`durationMs must be between 1 and ${MAX_SWIPE_DURATION_MS}.`);
      }
      durationMs = Math.round(input.durationMs);
    }
    const runtime = resolveRuntime(input);
    const deviceUdid = await resolveControlDeviceUdid(input.deviceUdid, runtime);
    const space = inputPointSpace(input.source);
    const measure = input.source !== "user";
    return enqueueControl("drag", async () => {
      await liftLiveTouch(runtime.key, "touch-path", runtime.laneId);
      const startedAt = performance.now();
      let dispatchMs = 0;
      let droppedMoves = 0;
      let effect: { status: "observed" | "unconfirmed"; changed: boolean; reason: string } | undefined;
      await helperGesture(async (send) => {
        try {
          const reply = await send({
            type: "touch-path",
            udid: deviceUdid,
            points,
            space,
            ...(durationMs !== undefined ? { durationMs } : {}),
            checkEffect: measure,
          });
          if (typeof reply.dispatchMs === "number") {
            dispatchMs = Math.max(0, Math.round(reply.dispatchMs));
            droppedMoves = typeof reply.droppedMoves === "number" ? Math.max(0, Math.round(reply.droppedMoves)) : 0;
            if (typeof reply.changed === "boolean") {
              effect = reply.changed
                ? { status: "observed", changed: true, reason: "the screen image changed" }
                : { status: "unconfirmed", changed: false, reason: "screen image unchanged" };
            }
            return;
          }
        } catch (error) {
          if (!(error instanceof SimHelperError && error.code === "unknown-command")) throw error;
        }
        // Fallback for older helpers without `touch-path`.
        const fallbackTotalMs = durationMs ?? Math.max(48, (points.length - 1) * DRAG_STEP_MS);
        const scheduled = points.map((pt, idx) => ({
          x: pt.x,
          y: pt.y,
          atMs: pt.atMs ?? Math.round((fallbackTotalMs * idx) / (points.length - 1)),
        }));
        effect = await measureInput(send, deviceUdid, measure, async () => {
          const gestureStart = performance.now();
          let last = scheduled[0]!;
          await send({ type: "touch", udid: deviceUdid, phase: "begin", x: last.x, y: last.y, space });
          try {
            let idx = 1;
            while (idx < scheduled.length) {
              const elapsed = performance.now() - gestureStart;
              while (idx < scheduled.length - 1 && elapsed >= scheduled[idx + 1]!.atMs + 16) {
                idx += 1;
                droppedMoves += 1;
              }
              const target = scheduled[idx]!;
              const remaining = target.atMs - (performance.now() - gestureStart);
              if (remaining > 0.5) await delay(remaining);
              await send({ type: "touch", udid: deviceUdid, phase: "move", x: target.x, y: target.y, space });
              last = target;
              idx += 1;
            }
          } finally {
            await send({ type: "touch", udid: deviceUdid, phase: "end", x: last.x, y: last.y, space });
          }
        }, { settleMs: SWIPE_EFFECT_SETTLE_MS });
        dispatchMs = Math.max(0, Math.round(performance.now() - startedAt));
      });
      runtime.streamStatus = { ...runtime.streamStatus, inputBackend: "helper" };
      const finalPoint = points[points.length - 1]!;
      noteInput(runtime, { udid: deviceUdid, kind: "drag", x: finalPoint.x, y: finalPoint.y, source: input.source, noRecord: input.noRecord, chatSessionId: input.chatSessionId });
      return {
        ok: true,
        action: "touch-path",
        points: points.length,
        dispatchMs,
        droppedMoves,
        ...(effect ? { effect } : {}),
      };
    });
  };

  /**
   * A finger held on a device by a live viewer or agent, per lane: where it
   * started, where it is, and the timer that lifts it if the caller goes quiet.
   */
  type LiveTouch = {
    udid: string;
    space: HelperPointSpace;
    startX: number;
    startY: number;
    x: number;
    y: number;
    second?: { x: number; y: number };
    release: ReturnType<typeof setTimeout>;
  };
  const liveTouches = new Map<string, LiveTouch>();

  /**
   * A held finger the caller stops updating is lifted after this. The viewer
   * repeats a still finger's point well inside it, so only a caller that is
   * gone (a phone off the network mid-gesture or an agent that stopped) gets
   * here, and one slow round trip does not.
   */
  const LIVE_TOUCH_IDLE_RELEASE_MS = 4_000;

  const sendTouch = (
    udid: string,
    phase: "begin" | "move" | "end",
    x: number,
    y: number,
    second?: LiveTouch["second"],
    space: HelperPointSpace = "frame",
  ): Promise<unknown> =>
    second ? helper().send({
      type: "multi-touch", udid, phase, x1: x, y1: y, x2: second.x, y2: second.y, space,
    }) :
    helper().send({ type: "touch", udid, phase, x, y, space });

  /** Lift a lane's held finger, if any. Best-effort: the device may be gone. */
  const liftLiveTouch = async (laneKey: string, reason: string, laneId: string | null): Promise<void> => {
    const held = liveTouches.get(laneKey);
    if (!held) return;
    clearTimeout(held.release);
    liveTouches.delete(laneKey);
    await sendTouch(held.udid, "end", held.x, held.y, held.second, held.space).catch((error: unknown) => {
      args.logger.warn("apple.live_touch_lift_failed", {
        laneId,
        reason,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  };

  const armLiveTouchRelease = (laneKey: string, runtime: LaneRuntime): ReturnType<typeof setTimeout> => {
    const timer = setTimeout(() => {
      if (disposed) return;
      void enqueueControl("touch-release", async () => {
        if (liveTouches.get(laneKey)?.release !== timer) return;
        args.logger.warn("apple.live_touch_released", { laneId: runtime.laneId, reason: "idle" });
        await liftLiveTouch(laneKey, "idle", runtime.laneId);
      }).catch(() => null);
    }, LIVE_TOUCH_IDLE_RELEASE_MS);
    (timer as unknown as { unref?: () => void }).unref?.();
    return timer;
  };

  /**
   * One phase of a live finger (`begin`, `move`, `end`), sent as a person's
   * finger does it, so the device moves under the finger instead of replaying
   * the gesture once it lifts. Automatic idle lift guarantees a touch never
   * sticks down.
   */
  const touch = async (input: IosSimulatorTouchArgs & {
    second?: { x: number; y: number };
    space?: HelperPointSpace;
    source?: AppleInputSource;
    noRecord?: boolean | null;
  }): Promise<{ ok: true; dispatchMs: number; droppedMoves: number }> => {
    assertDarwin();
    const phase: unknown = input.phase;
    if (phase !== "begin" && phase !== "move" && phase !== "end") {
      throw new Error("touch phase must be begin, move or end.");
    }
    const runtime = resolveRuntime(input);
    const deviceUdid = await resolveControlDeviceUdid(input.deviceUdid, runtime);
    const x = normalizeCoordinate(input.x, "x");
    const y = normalizeCoordinate(input.y, "y");
    const second = input.second && {
      x: normalizeCoordinate(input.second.x, "second.x"),
      y: normalizeCoordinate(input.second.y, "second.y"),
    };
    // Live viewers call `touch` without `source` and send framebuffer points;
    // agents pass `source: "agent"` (or `space: "screen"`).
    const space: HelperPointSpace = input.space === "screen" || input.source === "agent" ? "screen" : "frame";
    const laneKey = runtime.key;
    return enqueueControl("touch", async () => {
      const startedAt = performance.now();
      if (phase === "begin") {
        await liftLiveTouch(laneKey, "replaced", runtime.laneId);
        liveTouches.set(laneKey, {
          udid: deviceUdid,
          space,
          startX: x,
          startY: y,
          x,
          y, second,
          release: armLiveTouchRelease(laneKey, runtime),
        });
        runtime.streamStatus = { ...runtime.streamStatus, inputBackend: "helper" };
        await sendTouch(deviceUdid, "begin", x, y, second, space);
        return { ok: true, dispatchMs: Math.max(0, Math.round(performance.now() - startedAt)), droppedMoves: 0 };
      }
      const held = liveTouches.get(laneKey);
      if (!held) return { ok: true, dispatchMs: 0, droppedMoves: 0 };
      clearTimeout(held.release);
      if (phase === "move") {
        const still = held.x === x && held.y === y &&
          held.second?.x === second?.x && held.second?.y === second?.y;
        liveTouches.set(laneKey, { ...held, x, y, second, release: armLiveTouchRelease(laneKey, runtime) });
        if (!still) await sendTouch(held.udid, "move", x, y, second, held.space);
        return { ok: true, dispatchMs: Math.max(0, Math.round(performance.now() - startedAt)), droppedMoves: 0 };
      }
      liveTouches.delete(laneKey);
      await sendTouch(held.udid, "end", x, y, second ?? held.second, held.space);
      const moved = !!(second ?? held.second) || Math.hypot(x - held.startX, y - held.startY) > 10;
      noteInput(runtime, { udid: held.udid, kind: moved ? "drag" : "tap", x, y, source: input.source, noRecord: input.noRecord, chatSessionId: input.chatSessionId });
      return { ok: true, dispatchMs: Math.max(0, Math.round(performance.now() - startedAt)), droppedMoves: 0 };
    });
  };

  /* Live input from a stream socket. The relay has checked the viewer's grant
   * and the device; this only passes it on, past the control queue, so a slow
   * command (a screenshot, a launch) never holds a finger back. */

  /** The gesture each device holds from a stream socket, and the timer that lifts it. */
  type SocketTouch = {
    g: number;
    scr: number | null;
    start: AppleLiveTouchSample;
    last: AppleLiveTouchSample;
    release: ReturnType<typeof setTimeout>;
  };
  const socketTouches = new Map<string, SocketTouch>();

  /** The helper or the device that held the fingers is gone: nothing is left to lift. */
  const forgetSocketTouches = (deviceUdid?: string): void => {
    for (const [udid, held] of socketTouches) {
      if (deviceUdid !== undefined && udid !== deviceUdid) continue;
      clearTimeout(held.release);
      socketTouches.delete(udid);
    }
  };

  const liveInputHelper = (...capabilities: string[]): SimHelperClient | null =>
    !disposed && helperClient && capabilities.some((name) => helperClient?.hasCapability?.(name)) ? helperClient : null;

  /** Whether the running helper takes live input. False before its `ready` line. */
  const supportsLiveInput = (): boolean => liveInputHelper("liveTouch", "liveHinge") != null;

  /**
   * Move a foldable's hinge, or turn it, now. The helper keeps only the newest
   * target. False when the helper cannot, and the caller uses `setPosture`.
   */
  const sendLiveHinge = (
    deviceUdid: string,
    input: { angle?: number | null; pose?: AppleDevicePose | null; orientation?: AppleDeviceOrientation | null },
  ): boolean => {
    const client = liveInputHelper("liveHinge");
    if (!client) return false;
    lastScreenshotByUdid.delete(deviceUdid);
    return client.post({
      type: "hinge-live",
      udid: deviceUdid,
      ...(input.angle != null ? { angle: input.angle } : {}),
      ...(input.pose != null ? { pose: input.pose } : {}),
      ...(input.orientation != null ? { orientationValue: APPLE_HELPER_ORIENTATION_VALUE[input.orientation] } : {}),
    });
  };

  const postSocketTouch = (
    udid: string,
    touchArgs: { g: number; p: "begin" | "move" | "end" | "cancel"; scr: number | null; s: AppleLiveTouchSample[] },
    client: SimHelperClient | null = helperClient,
  ): boolean => {
    const { g, p, scr, s } = touchArgs;
    return client?.post({ type: "touch-live", udid, g, p, ...(scr != null ? { scr } : {}), s }) === true;
  };

  /** Lift the finger a stream socket holds on this device. With `g`, only that gesture's. */
  const releaseLiveTouch = (deviceUdid: string, g?: number): boolean => {
    const held = socketTouches.get(deviceUdid);
    if (!held || (g !== undefined && held.g !== g)) return false;
    clearTimeout(held.release);
    socketTouches.delete(deviceUdid);
    // No sample: the helper lifts the finger where it is.
    return postSocketTouch(deviceUdid, { g: held.g, p: "end", scr: held.scr, s: [] });
  };

  const armSocketTouchRelease = (udid: string, g: number): ReturnType<typeof setTimeout> => {
    const timer = setTimeout(() => {
      if (disposed || socketTouches.get(udid)?.release !== timer) return;
      args.logger.warn("apple.live_touch_released", { laneId: laneIdHoldingUdid(udid), reason: "idle" });
      releaseLiveTouch(udid, g);
    }, LIVE_TOUCH_IDLE_RELEASE_MS);
    timer.unref?.();
    return timer;
  };

  /** Put a person's finished gesture on a recording that runs. It never starts one. */
  const noteSocketTouch = (udid: string, held: SocketTouch): void => {
    const laneId = laneIdHoldingUdid(udid);
    const runtime = laneId ? runtimes.get(laneId) : null;
    const size = runtime?.remoteStream?.deviceUdid === udid ? runtime.remoteStream : runtime?.streamStatus.transport;
    if (!runtime || !size?.pointWidth || !size.pointHeight) return;
    const x = held.last[1] * size.pointWidth;
    const y = held.last[2] * size.pointHeight;
    const moved = held.last.length > 3
      || Math.hypot(x - held.start[1] * size.pointWidth, y - held.start[2] * size.pointHeight) > 10;
    noteInput(runtime, { udid, kind: moved ? "drag" : "tap", x, y, source: "user" });
  };

  /**
   * One part of a live gesture. `s` rows are `[ms, x, y]` or
   * `[ms, x, y, x2, y2]`: the time since the gesture's begin, and the points as
   * fractions of the raw frame.
   */
  const sendLiveTouch = (
    deviceUdid: string,
    input: { g: number; p: "begin" | "move" | "end" | "cancel"; scr?: number | null; s: AppleLiveTouchSample[] },
  ): boolean => {
    const client = liveInputHelper("liveTouch");
    if (!client) return false;
    const { g, p, s } = input;
    const first = s[0];
    const last = s.at(-1);
    if (p === "begin") {
      if (!first || !last) return false;
      // One finger set per device: a second viewer's gesture ends the first.
      releaseLiveTouch(deviceUdid);
      const scr = input.scr ?? null;
      if (!postSocketTouch(deviceUdid, { g, p, scr, s }, client)) return false;
      socketTouches.set(deviceUdid, {
        g,
        scr,
        start: first,
        last,
        release: armSocketTouchRelease(deviceUdid, g),
      });
      return true;
    }
    const held = socketTouches.get(deviceUdid);
    if (!held || held.g !== g) return false;
    clearTimeout(held.release);
    if (last) held.last = last;
    if (p === "move") {
      held.release = armSocketTouchRelease(deviceUdid, g);
      return postSocketTouch(deviceUdid, { g, p, scr: held.scr, s }, client);
    }
    socketTouches.delete(deviceUdid);
    if (p === "end") noteSocketTouch(deviceUdid, held);
    return postSocketTouch(deviceUdid, { g, p, scr: held.scr, s }, client);
  };

  const selectPoint = async (point: IosSimulatorPoint & { agentCaller?: boolean }): Promise<IosSimulatorSelectResult> => {
    assertDarwin();
    const runtime = resolveRuntime(point);
    const x = normalizeCoordinate(point.x, "x");
    const y = normalizeCoordinate(point.y, "y");
    // Same lane ladder as inspectPoint: resolve once, then match source
    // against the resolved tree rather than the caller's raw projectRoot.
    const sourceRoot = await resolveScopedRootForSession({
      projectRoot: point.projectRoot ?? null,
      laneId: point.laneId ?? null,
    }, runtime);
    const screenSnapshot = await captureScreenSnapshot(
      { deviceUdid: point.deviceUdid ?? runtime.activeSession?.deviceUdid, x, y, includeDataUrl: !point.agentCaller },
      sourceRoot,
      runtime,
    );
    const element = screenSnapshot.hitElement;
    const item = element
      ? contextItemFromScreenElement(element, screenSnapshot, runtime, screenSnapshot.screenshot?.dataUrl ?? null, sourceRoot)
      : coordinateFallbackItem({ x, y }, screenSnapshot.deviceUdid, runtime, screenSnapshot.screenshot?.dataUrl ?? null);
    lastSelectedItem = item;
    noteInput(runtime, { udid: screenSnapshot.deviceUdid, kind: "select", x, y, noRecord: point.noRecord });
    // Selecting exists to show the user what they picked, so reveal the drawer
    // whichever host answered.
    requestDrawerOpen("selectPoint", "inspect", {
      chatSessionId: runtime.activeSession?.chatSessionId,
      laneId: point.laneId ?? runtime.activeSession?.laneId,
    });
    emit({ type: "selection", item });
    return { item, source: element?.source ?? "coordinate-fallback" };
  };

  /* ───────────────────────── per-lane devices ───────────────────────── */

  /**
   * The lane whose device a `device-*` call is about.
   *
   * Unlike every other verb this one REFUSES to fall back to the un-laned
   * bucket when a chat names no lane and owns no session: a device created
   * against `""` belongs to no lane, so nothing would ever delete it on
   * archive. Saying so is better than leaking a simulator per chat.
   */
  const requireLaneScope = (
    scope: { laneId?: string | null; chatSessionId?: string | null; projectRoot?: string | null },
  ): LaneRuntime => {
    const runtime = resolveRuntime(scope);
    if (!runtime.key) {
      throw new Error("Apple devices belong to a lane. Pass --lane, or run this from a chat that is on one.");
    }
    return runtime;
  };

  const deviceCreate = async (deviceArgs: AppleDeviceCreateArgs = {}): Promise<AppleLaneDevice> => {
    assertDarwin();
    const runtime = requireLaneScope(deviceArgs);
    const create = () => laneDevices.deviceCreate({
      laneId: runtime.key,
      from: deviceArgs.from,
      runtime: deviceArgs.runtime,
      deviceType: deviceArgs.deviceType,
      name: deviceArgs.name,
      extra: deviceArgs.extra === true,
    });
    // Extras queue per lane: two at once would both pass the limit check
    // before either row is written.
    const device = deviceArgs.extra === true ? await serializeDeviceLifecycle(runtime, create) : await create();
    freshlyCreatedUdids.add(device.udid);
    invalidateDeviceList();
    invalidateStatus(runtime);
    // An extra device has no pane or `start` of its own: it comes up booted,
    // so the next `--device` command finds it ready.
    if (device.extra) {
      args.captureAnalytics?.("extra_device_created");
      await bootExtraDevice(device, { created: true });
    }
    return device;
  };

  /**
   * Boot one of a lane's extra devices if it is off, and note that it was used.
   *
   * Answers whether this call booted it, and the sentence to show when ADE
   * had powered it off for being idle: the agent that finds its device was
   * off has to learn why, or it blames its own last command. A boot is only
   * reported once `simctl` lists the device as Booted, after `bootstatus`.
   */
  const bootExtraDevice = async (
    device: AppleLaneDevice,
    context: { created?: boolean } = {},
  ): Promise<{ bootedNow: boolean; notice: string | null }> => {
    const listed = (await listDevices().catch(() => [])).find((entry) => entry.udid === device.udid);
    let bootedNow = false;
    let notice: string | null = null;
    if (listed?.state !== "Booted") {
      const poweredOff = laneMaintenance().readPowerOff(device.udid);
      // A device `device-create` just made holds an extra slot whether or not
      // it boots, so its failure names it: otherwise the agent tries again,
      // meets the limit, and cannot tell which device to delete.
      const failed = context.created
        ? `Made the extra device ${device.name} (${device.udid}), but it did not boot`
        : `${device.name} did not boot`;
      const keepsSlot = context.created ? " It still counts toward the lane's extras." : "";
      bootedNow = await power.bootDevice({ udid: device.udid, name: device.name, state: listed?.state ?? "Shutdown" })
        .catch((error: unknown) => {
          if (!context.created) throw error;
          const reason = getErrorMessage(error).trim().replace(/[.\s]+$/, "") || "no reason given";
          // Keeps the boot failure's own mark: a simctl that broke is still reported.
          throw carryExpected(error, new Error(
            `${failed}: ${reason}.${keepsSlot} Any command with --device ${device.udid} boots it again; `
              + `device-delete --device ${device.udid} removes it.`,
            { cause: error },
          ));
        });
      invalidateDeviceList();
      const after = (await listDevices().catch(() => [])).find((entry) => entry.udid === device.udid);
      if (after && after.state !== "Booted") {
        throw new AdeExpectedError(
          `${failed}: simctl lists it as ${after.state}. Try again in a few seconds, `
            + `or delete it with device-delete --device ${device.udid}.${keepsSlot}`,
          "user",
        );
      }
      if (poweredOff) {
        laneMaintenance().clearPowerOff(device.udid);
        notice = describeDevicePowerOff(poweredOff, device.name, "this command booted it again.");
      }
    }
    laneMaintenance().touch(device.udid);
    return { bootedNow, notice };
  };

  /**
   * Why each of the lane's devices is off, when ADE powered it off: one
   * sentence per device for `status` and `device-list`. A device that is
   * Booted again (by anything) has nothing to explain.
   *
   * `installed` is the device list the caller already read, so a status read
   * that polls (the pane asks every two seconds while a group is open) does not
   * add a `simctl` list of its own; see `computeStatus`.
   */
  const devicePowerOffNotices = async (
    laneId: string,
    installed?: readonly IosSimulatorDevice[],
  ): Promise<string[]> => {
    if (!laneId) return [];
    const devices = laneDevices.list().filter((device) => device.laneId === laneId);
    if (!devices.length) return [];
    const records = devices
      .map((device) => ({ device, record: laneMaintenance().readPowerOff(device.udid) }))
      .filter((entry): entry is { device: AppleLaneDevice; record: AppleDevicePowerOffRecord } => entry.record !== null);
    if (!records.length) return [];
    const listed = installed ?? await listDevices().catch(() => null);
    if (!listed) return [];
    return records
      .filter(({ device }) => listed.find((entry) => entry.udid === device.udid)?.state !== "Booted")
      .map(({ device, record }) => describeDevicePowerOff(
        record,
        device.name,
        device.extra
          ? "the next --device command boots it again."
          : "daex apple start boots it again.",
      ));
  };

  const deviceAttach = async (deviceArgs: AppleDeviceAttachArgs): Promise<AppleLaneDevice> => {
    assertDarwin();
    const runtime = requireLaneScope(deviceArgs);
    const device = await laneDevices.deviceAttach({
      laneId: runtime.key,
      simulator: deviceArgs.simulator,
      agentCaller: deviceArgs.agentCaller === true,
    });
    invalidateStatus(runtime);
    return device;
  };

  /**
   * The picker's one click: attach or create if the lane owns nothing, boot,
   * wait for `bootstatus`, open the live view.
   *
   * `deviceAttach` and `deviceCreate` keep their no-boot semantics for the CLI
   * — an agent provisioning a device is not asking for video — so the boot
   * lives here and in `startStream`, not in the registry. Progress goes out as
   * `apple.device.state` events so the loading card can advance its two
   * segments; the `failed` phase carries the message and the error is still
   * thrown, because the caller's promise is the contract and the event is only
   * the narration.
   */
  /**
   * Run one device-lifecycle step for a lane, with nothing else running.
   *
   * Rejections do not poison the queue: the chain is advanced with a settled
   * promise and the caller gets the original rejection, so a failed boot never
   * wedges every later stop behind it.
   */
  const serializeDeviceLifecycle = <T>(runtime: LaneRuntime, step: () => Promise<T>): Promise<T> => {
    const next = runtime.deviceLifecycleQueue.then(step, step);
    runtime.deviceLifecycleQueue = next.then(() => undefined, () => undefined);
    return next;
  };

  const deviceStart = async (deviceArgs: AppleDeviceStartArgs = {}): Promise<AppleDeviceStartResult> => {
    // Both guards ahead of the queue, in the order they were in before it:
    // "this is not a Mac" and "this call names no lane" are answers this
    // service can give without waiting behind another lane's boot.
    assertDarwin();
    const runtime = requireLaneScope(deviceArgs);
    return serializeDeviceLifecycle(runtime, () => deviceStartStep(deviceArgs));
  };

  const deviceStartStep = async (deviceArgs: AppleDeviceStartArgs = {}): Promise<AppleDeviceStartResult> => {
    const runtime = requireLaneScope(deviceArgs);
    const laneId = runtime.key;
    const requestedUdid = deviceArgs.udid?.trim() || null;
    const create = deviceArgs.create ?? null;
    const sourceUdid = create?.sourceUdid?.trim() || null;
    const wantsCreate = Boolean(sourceUdid || create?.runtime?.trim() || create?.deviceType?.trim());
    const agentCaller = deviceArgs.agentCaller === true;
    let laneDevice = laneDevices.get(laneId);
    // Said in the answer: an agent once reported that ADE "created" a
    // simulator it had attached.
    let laneDeviceAction: AppleDeviceStartDeviceAction = "reused";
    if (!laneDevice) {
      if (wantsCreate) {
        laneDevice = await laneDevices.deviceCreate({
          laneId,
          from: sourceUdid,
          runtime: create?.runtime ?? null,
          deviceType: create?.deviceType ?? null,
        });
      } else if (requestedUdid) {
        laneDevice = await laneDevices.deviceAttach({ laneId, simulator: requestedUdid, agentCaller });
      } else if (agentCaller) {
        // A device the user released is not replaced behind their back: the
        // agent hears where it went and how to take it back.
        const released = await releasedLaneDeviceStillInstalled(laneId);
        if (released) throw new AppleLaneDeviceReleasedError(released, Date.now());
        // An agent gets its lane's own device rather than an error it has to
        // translate into a second command: a new, empty one, the same one
        // `device-create` makes, so nobody else's device is booted or used.
        laneDevice = await laneDevices.ensure({ laneId });
      } else {
        throw new AdeExpectedError(
          "This lane has no Apple device yet. Run `daex apple device-create` to give it its own, "
            + "or `daex apple start --udid <udid>` to attach an installed simulator.",
          "user",
        );
      }
      laneDeviceAction = isAdeOwnedLaneDevice(laneDevice.origin) ? "created" : "attached";
      if (laneDeviceAction === "created") freshlyCreatedUdids.add(laneDevice.udid);
      // A new device is a simulator the cached device list has never seen.
      invalidateDeviceList();
      invalidateStatus(runtime);
    } else if (requestedUdid && requestedUdid !== laneDevice.udid) {
      const extra = laneDevices.findExtra(laneId, requestedUdid);
      if (extra) throw extraIsNotLaneDeviceError(extra);
      throw new AppleDeviceExistsError(laneDevice);
    }
    const udid = laneDevice.udid;
    const phase = (next: AppleDeviceStatePhase, detail?: string) => {
      emit({ type: "apple.device.state", laneId, udid, phase: next, ...(detail ? { detail } : {}) });
    };
    try {
      phase("starting");
      const device = await resolveDevice(udid, runtime);
      await ensureDeviceBooted(device, laneId);
      invalidateStatus(runtime);
      phase("booted");
      // `boot: true`: this IS the explicit start, and a device list cached
      // from before the boot must not read as "off" here.
      const status = await startStream({ laneId, chatSessionId: deviceArgs.chatSessionId ?? null, deviceUdid: udid, boot: true });
      phase("streaming");
      return { ...status, laneDevice, laneDeviceAction, note: deviceStartNote(laneDevice, laneDeviceAction) };
    } catch (error) {
      phase("failed", error instanceof Error ? error.message : String(error));
      throw error;
    }
  };

  /**
   * The lane's simulator, powered OFF — `deviceStart`'s actual opposite.
   *
   * Round 4 wired "Close and shut down" to `shutdown`, which is the verb for
   * ending a chat's SESSION: it drops the ownership claim and stops the
   * stream, and the simulator keeps running. The tools card kept reading
   * "ADE Repro · Running", reopening the tab found the device still booted,
   * and the dialog the user had just answered had done nothing they could see.
   * There was no power-off verb anywhere in the service to wire it to — the
   * only `simctl shutdown` in ADE lives in the device hub's
   * `releaseTrackedDevice`, which is reachable only through `closeDevice` and
   * only when a hub device session exists, and the pane's `deviceStart` path
   * never opens one. This is that verb.
   *
   * Three things, in this order, and all three matter:
   *
   * 1. `shutdown` first, which stops the stream and releases the claim — and
   *    carries the cooperative single-owner guard, so `deviceStop` refuses to
   *    power off a device another chat is driving unless told to.
   * 2. The hub's device session, forgotten WITHOUT its own shutdown. It has
   *    its own `simctl shutdown` behind `bootedByAde`, and two shutdowns
   *    racing on one udid is how `simctl` starts reporting states nobody asked
   *    about. The power-off below is unconditional instead, because the user
   *    asked for it by name — "did ADE boot this?" is the right question for
   *    cleanup and the wrong one for an explicit request.
   * 3. `simctl shutdown`, tolerating a device that was already off.
   *
   * The lane device stays REGISTERED. Powering a device off says nothing about
   * which device the lane uses, so the pane's next visit reads
   * "{name} is off. [Start]" rather than dropping back to the picker.
   * `deviceDelete` is the verb that un-registers.
   *
   * Queued against `deviceStart` (see `serializeDeviceLifecycle`) so a start
   * already in flight cannot boot the device back up behind the stop.
   */
  const deviceStop = async (stopArgs: AppleDeviceStopArgs = {}): Promise<AppleDeviceStopResult> => {
    assertDarwin();
    const runtime = resolveRuntime(stopArgs);
    return serializeDeviceLifecycle(runtime, () => deviceStopStep(stopArgs, runtime));
  };

  const deviceStopStep = async (
    stopArgs: AppleDeviceStopArgs,
    runtime: LaneRuntime,
  ): Promise<AppleDeviceStopResult> => {
    const laneDevice = laneDevices.get(runtime.key);
    const udid = stopArgs.udid?.trim() || claimedDeviceUdid(runtime);
    if (!udid) {
      return { udid: null, poweredOff: false, previousState: null, released: false, stillRegistered: false, note: null };
    }
    // The lane's session ends only when it is on the device being powered off:
    // a stop that names another udid (the idle pass checked one device, then
    // the lane moved to another) must not tear down the lane's current one.
    const sessionOnDevice = laneDevice?.udid === udid || claimedDeviceUdid(runtime) === udid;
    const released = sessionOnDevice
      ? await shutdown({
        ...stayIn(runtime),
        chatSessionId: stopArgs.chatSessionId ?? null,
        force: stopArgs.force ?? null,
        ignoreOwnership: stopArgs.ignoreOwnership ?? null,
      })
      : { released: false };
    if (runtime.hub?.getDeviceSession()?.deviceUdid === udid) {
      await runtime.hub.closeDevice({
        deviceUdid: udid,
        chatSessionId: stopArgs.chatSessionId ?? null,
        ignoreOwnership: true,
        // The power-off below is this function's job, not the hub's.
        shutdownDevice: false,
      }).catch((error: unknown) => {
        args.logger.debug("apple.device_stop_close_device_failed", {
          udid,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
    const previousState = await resolveDevice(udid, runtime)
      .then((device) => device.state)
      .catch(() => null);
    // Already off answers false. Any other failure throws: a stop that
    // silently did nothing is exactly the bug this verb exists to fix.
    const poweredOff = await power.powerOffDevice(udid, "power-off");
    invalidateStatus(runtime);
    if (runtime.key) {
      emit({ type: "apple.device.state", laneId: runtime.key, udid, phase: "stopped" });
    }
    args.logger.info("apple.device_stopped", {
      laneId: runtime.key || null,
      udid,
      poweredOff,
      previousState,
    });
    return {
      udid,
      poweredOff,
      previousState,
      released: released.released,
      stillRegistered: Boolean(laneDevice),
      note: laneDevice && laneDevice.udid === udid
        ? `${laneDevice.name} is ${poweredOff ? "powered off" : "off"} and stays registered on the Mac as this lane's device: the next daex apple start boots it again. `
          + (isAdeOwnedLaneDevice(laneDevice.origin)
            ? "It is deleted with the lane (or now: daex apple device-delete)."
            : `It is an installed simulator ${BRAND.NAME} did not make, so the lane releases it when it ends; it is never deleted.`)
        : null,
    };
  };

  const deviceList = async (deviceArgs: AppleDeviceListArgs = {}): Promise<AppleDeviceListResult> => {
    // No `assertDarwin`: a Windows caller asking what is installed should get
    // an empty list and the lane's (absent) device, not an exception.
    const runtime = resolveRuntime(deviceArgs);
    const notices = process.platform === "darwin" ? await devicePowerOffNotices(runtime.key) : [];
    const result = await laneDevices.deviceList({
      // The same rule as `getStatus`: a guessed lane's simulator is no reason to list.
      installed: deviceArgs.known === true && !(identifyRuntime(deviceArgs) && usesSimulator(runtime)) ? false : deviceArgs.installed,
      laneId: runtime.key || null,
      // Opt-in: the picker paints its list from the cheap call and asks for the
      // numbers afterwards, so a `du` over a 20 GB device store never sits in
      // front of the first frame of the page.
      disk: deviceArgs.disk,
      runtimes: deviceArgs.runtimes,
    });
    return notices.length ? { ...result, deviceNotices: notices } : result;
  };

  /**
   * The device this lane released, when it is still installed and no lane
   * holds it. An ADE device the cleanup pass deleted, or one another lane
   * took, is gone from the lane's point of view, so this answers null.
   */
  const releasedLaneDeviceStillInstalled = async (laneId: string): Promise<AppleLaneDeviceRelease | null> => {
    const release = laneDevices.lastReleased(laneId);
    if (!release) return null;
    if (laneDevices.list().some((device) => device.udid === release.udid)) return null;
    const installed = await listDevices().catch(() => null);
    // No device list: say nothing rather than block the call on a guess.
    if (!installed?.some((device) => device.udid === release.udid)) return null;
    return release;
  };

  /**
   * The lane's device, created on first ask.
   *
   * `launch` and `open-device` call this: a lane gets no device until it is
   * asked for, and the ask is what creates it. An un-laned caller keeps the old
   * behaviour of driving whatever simulator `resolveDevice` picks, because
   * there is no lane to own a device.
   */
  const ensureLaneDevice = async (runtime: LaneRuntime): Promise<AppleLaneDevice | null> => {
    if (!runtime.key) return null;
    const existing = laneDevices.get(runtime.key);
    if (existing) return existing;
    const created = await laneDevices.ensure({ laneId: runtime.key });
    if (isAdeOwnedLaneDevice(created.origin)) freshlyCreatedUdids.add(created.udid);
    invalidateDeviceList();
    invalidateStatus(runtime);
    return created;
  };

  /**
   * The cleanup pass, now: the storage view's "Clean up" and `daex apple
   * device-cleanup`. The same pass the background timer runs, plus (with
   * `powerOffIdle`) powering off every ADE device nothing is using.
   *
   * An agent's `powerOffIdle` reaches its own lane's device only. Another
   * lane's device may be between its agent's commands, and powering it off
   * is that lane's call, or the user's.
   */
  const deviceCleanup = async (cleanupArgs: AppleDeviceCleanupArgs = {}): Promise<AppleDeviceCleanupResult> => {
    assertDarwin();
    let onlyUdids: Set<string> | null = null;
    if (cleanupArgs.agentCaller === true) {
      const key = resolveRuntime(cleanupArgs).key;
      const own = laneDevices.get(key);
      // The lane's extra devices are its own too.
      onlyUdids = new Set([...(own ? [own.udid] : []), ...(key ? laneDevices.extras(key).map((device) => device.udid) : [])]);
    }
    const result = await laneMaintenance().runCleanup({ powerOffIdle: cleanupArgs.powerOffIdle === true, onlyUdids });
    invalidateDeviceList();
    for (const runtime of runtimes.values()) invalidateStatus(runtime);
    return result;
  };

  /**
   * Power off the lane's devices that these chats' agents booted and nothing
   * is using now. Not an agent action: the settled-lane release calls it.
   */
  const powerOffChatStartedDevices = async (powerArgs: {
    laneId: string;
    chatSessionIds: ReadonlySet<string>;
  }): Promise<{ poweredOff: Array<{ udid: string; name: string | null }>; incomplete?: boolean }> => {
    if (process.platform !== "darwin") return { poweredOff: [] };
    const own = laneDevices.get(powerArgs.laneId);
    const onlyUdids = new Set([...(own ? [own.udid] : []), ...laneDevices.extras(powerArgs.laneId).map((device) => device.udid)]);
    if (onlyUdids.size === 0) return { poweredOff: [] };
    const { poweredOff, failed } = await laneMaintenance().runIdlePass({ force: true, onlyUdids, onlyBootedBy: powerArgs.chatSessionIds });
    if (poweredOff.length > 0) {
      invalidateDeviceList();
      for (const runtime of runtimes.values()) invalidateStatus(runtime);
    }
    return { poweredOff, incomplete: Boolean(failed) };
  };

  /**
   * A lane is being archived or deleted: let go of its device in this process
   * (recording, stream, chat claim, hub session). The device itself is deleted
   * or released on disk by `releaseLaneAppleDevice`, which runs in hosts that
   * have no simulator service too.
   */
  const stopForLane = async (laneId: string): Promise<void> => {
    const key = laneKey(laneId);
    if (!key) return;
    const runtime = runtimes.get(key);
    if (runtime) abortRuntimeLaunch(runtime, `Lane ${key} was stopped.`);
    abortLaneInstall(key, `Lane ${key} was stopped.`);
    if (testRunInFlight?.laneKey === key) {
      testRunInFlight.controller.abort(makeAbortError(`Lane ${key} was stopped.`));
    }
    // Invalidate any in-flight `expoTunnelStart` / `expoPreview` tunnel opens AND
    // mark lane cleanup so a pending `startMetroOnly` cannot leave Metro or a tunnel
    // running after archive/delete completes.
    bumpExpoTunnelGeneration(key);
    bumpExpoLaneCleanupGeneration(key);
    args.expoTunnelBridge?.closeLane(key);
    // Its AppDrop badge goes, and a share still building for it stops before uploading.
    appDrop.onLaneRemoved(key);
    ownedExpoTunnelLanes.delete(key);
    await expoPreviewService?.stopForLane(key).catch((error: unknown) => {
      args.logger.warn("apple.expo_stop_for_lane_failed", { laneId: key, error: error instanceof Error ? error.message : String(error) });
    });
    const device = laneDevices.get(key);
    if (!device) return;
    await lifecycle.releaseLaneHold(device).catch((error: unknown) => {
      args.logger.debug("apple.stop_for_lane_failed", {
        laneId: key,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  };

  /* ───────────────────────── tests ───────────────────────── */

  /** Lanes with an `installApp` in flight right now (tracks its AbortController and target device). */
  const laneInstallControllers = new Map<string, { controller: AbortController; deviceUdid: string }>();

  const abortRuntimeLaunch = (runtime: LaneRuntime, reason: string): void => {
    const controller = runtime.activeLaunchController;
    if (!controller) return;
    runtime.activeLaunchController = null;
    controller.abort(makeAbortError(reason));
  };

  const abortLaneInstall = (key: string, reason: string): void => {
    const active = laneInstallControllers.get(key);
    if (!active || active.controller.signal.aborted) return;
    active.controller.abort(makeAbortError(reason));
  };

  const abortBuildsForDevice = (udid: string, reason: string): void => {
    for (const runtime of runtimes.values()) {
      const launchTargetUdid = runtime.activeLaunchDeviceUdid ?? laneDevices.get(runtime.key)?.udid ?? null;
      if (launchTargetUdid === udid) {
        abortRuntimeLaunch(runtime, reason);
      }
    }
    for (const [key, entry] of [...laneInstallControllers.entries()]) {
      if (entry.deviceUdid === udid) {
        abortLaneInstall(key, reason);
      }
    }
    if (testRunInFlight && (activeTestUdids.has(udid) || laneDevices.get(testRunInFlight.laneKey)?.udid === udid)) {
      testRunInFlight.controller.abort(makeAbortError(reason));
    }
  };

  /**
   * Put the lane's app on one of its devices (usually an extra) and, with
   * `launch`, start it. Nothing of the lane device's session, stream, claim or
   * launch state is touched: this is the build-once, install-on-N path that
   * `launch` (which owns the lane device's session) cannot be.
   *
   * The build goes into the lane's DerivedData, as `launch` does, so a build
   * the lane already has is reused incrementally; `build: false` installs the
   * product the lane last built without running xcodebuild. One build at a
   * time per DerivedData: a launch, a test run or another install on the lane
   * is refused rather than run over.
   */
  const installApp = async (installArgs: AppleInstallAppArgs = {}): Promise<AppleInstallAppResult> => {
    assertDarwin();
    const runtime = requireLaneScope(installArgs);
    const laneDevice = laneDevices.get(runtime.key);
    const wanted = installArgs.deviceUdid?.trim() || null;
    const extra = wanted && wanted !== laneDevice?.udid && wanted !== laneDevice?.name
      ? laneDevices.findExtra(runtime.key, wanted)
      : null;
    if (wanted && !extra && wanted !== laneDevice?.udid && wanted !== laneDevice?.name) {
      throw new AdeExpectedError(
        `${APPLE_DEVICE_NOT_LANE_OWNED_CODE}: ${wanted} is neither this lane's device nor one of its extra devices. `
          + "Run daex apple device-list to see them; device-create --extra adds one.",
        "user",
      );
    }
    const targetUdid = extra?.udid ?? laneDevice?.udid ?? null;
    if (!targetUdid) throw new AdeExpectedError(AGENT_NO_LANE_DEVICE_MESSAGE, "user");
    const projectRoot = await resolveScopedRoot(installArgs);
    const derivedDataPath = await prepareBuildCache(projectRoot, installArgs.laneId);
    const busy = laneInstallControllers.has(runtime.key)
      ? "another install"
      : runtime.activeLaunchId
        ? "a launch"
        : testRunInFlight?.laneKey === runtime.key
          ? "a test run"
          : activeBuildDataPaths.has(path.resolve(derivedDataPath))
            ? "a build or test run"
            : null;
    if (busy) {
      throw new AdeExpectedError(
        `${APPLE_BUILD_BUSY_CODE}: ${busy} is building in this lane's DerivedData. Two xcodebuilds in one DerivedData break each other; wait for it, then run install again.`,
        "user",
      );
    }
    const configuration = normalizeBuildConfiguration(installArgs.configuration);
    const launchArguments = normalizeLaunchArguments(installArgs.arguments);
    const installController = new AbortController();
    const unlinkInstallDispose = linkAbortSignal(disposeController.signal, installController);
    const assertInstallActive = (): void => {
      if (disposed) throw new Error("iOS simulator service has been disposed.");
      if (installController.signal.aborted) {
        throw abortErrorFromSignal(installController.signal, "Installing app was aborted.");
      }
    };
    laneInstallControllers.set(runtime.key, { controller: installController, deviceUdid: targetUdid });
    try {
      if (extra) await bootExtraDevice(extra);
      assertInstallActive();
      const device = await resolveDevice(targetUdid, runtime);
      assertInstallActive();
      if (!extra) await ensureDeviceBooted(device, runtime.laneId);
      assertInstallActive();
      invalidateDeviceList();
      const target = await resolveLaunchTarget({
        projectRoot,
        laneId: runtime.key,
        targetId: installArgs.targetId ?? null,
        bundleId: installArgs.bundleId ?? null,
        appBundlePath: installArgs.appBundlePath ?? null,
        ...(installArgs.build === false ? { build: false } : {}),
      }, device.udid, projectRoot, "install");
      assertInstallActive();
      if (target.target.kind === "installed") {
        throw new AdeExpectedError(
          `${target.target.name} is an installed app, not one this lane builds, so there is nothing to install. Name the lane's app with --target (daex apple apps lists them).`,
          "user",
        );
      }
      const configurationNamed = Boolean(installArgs.configuration?.trim());
      const appBundle = await buildProjectApp(
        target,
        device,
        projectRoot,
        configuration,
        configurationNamed || installArgs.build === false,
        derivedDataPath,
        { signal: installController.signal, onWaiting: logXcodeBuildWaiting("install", runtime.key) },
      );
      assertInstallActive();
      if (!appBundle) {
        throw new AdeExpectedError(
          installArgs.build === false
            ? `This lane has no ${configuration} build of ${target.target.name}. Run install without --no-build to build it.`
            : `Could not find ${target.target.name}.app after building.`,
          "user",
        );
      }
      // The built app's own id first: a configuration can change it (see launch).
      const bundleId = await readPlistValue(path.join(appBundle, "Info.plist"), "CFBundleIdentifier") ?? target.bundleId;
      if (!bundleId) throw new Error(`Could not read the bundle identifier of ${appBundle}.`);
      assertInstallActive();
      await installTracked(device.udid, bundleId, () => installAppOnSimulator(device, appBundle, bundleId));
      maintenance?.touch(device.udid);
      markFeatureFound("ios-simulator");
      let pid: number | null = null;
      if (installArgs.launch) {
        assertInstallActive();
        const state = await hub(runtime).relaunchApp({
          deviceUdid: device.udid,
          bundleId,
          arguments: launchArguments,
          laneId: runtime.key,
        });
        pid = state.pid;
      }
      args.logger.info("apple.app_installed_on_device", {
        laneId: runtime.key,
        udid: device.udid,
        extra: Boolean(extra),
        bundleId,
        built: target.shouldBuild,
        launched: Boolean(installArgs.launch),
      });
      return {
        deviceUdid: device.udid,
        deviceName: device.name,
        extra: Boolean(extra),
        bundleId,
        appBundlePath: appBundle,
        configuration,
        built: target.shouldBuild,
        installed: true,
        launched: Boolean(installArgs.launch),
        ...(installArgs.launch ? { pid } : {}),
        ...(target.generatedXcodeProjects ? { generatedXcodeProjects: target.generatedXcodeProjects } : {}),
      };
    } finally {
      unlinkInstallDispose();
      if (laneInstallControllers.get(runtime.key)?.controller === installController) {
        laneInstallControllers.delete(runtime.key);
      }
    }
  };

  /** The one test run this service allows at a time: its lane and abort controller. */
  let testRunInFlight: { laneKey: string; controller: AbortController } | null = null;

  /**
   * `xcodebuild test` on the lane's own device (`appleTestRun.ts` runs it).
   *
   * One run at a time across the entire brain process (FIFO queued via
   * `sharedXcodeBuildGate.claimTestRun`, falling back to `APPLE_TEST_RUN_BUSY`
   * if the wait timeout expires), and serialized behind any active `xcodebuild`
   * build via `sharedXcodeBuildGate.acquire`.
   */
  const runTests = async (testArgs: AppleRunTestsArgs = {}): Promise<AppleTestRunOutcome> => {
    assertDarwin();
    const runtime = requireLaneScope(testArgs);
    const testController = new AbortController();
    const unlinkTestDispose = linkAbortSignal(disposeController.signal, testController);
    // A stopped `daex apple test` leaves nobody to read the result, and its
    // xcodebuild held the one test slot and this lane's device until the limit.
    const request = requestSignal();
    const stopForCaller = (): void => testController.abort(makeAbortError(
      `The command that started these tests stopped waiting, so ${BRAND.NAME} stopped xcodebuild.`,
    ));
    if (request?.aborted) stopForCaller();
    else request?.addEventListener("abort", stopForCaller, { once: true });

    const assertTestActive = (): void => {
      if (disposed) throw new Error("iOS simulator service has been disposed.");
      if (testController.signal.aborted) {
        throw abortErrorFromSignal(testController.signal, "xcodebuild test was aborted.");
      }
    };

    let testClaim: Awaited<ReturnType<typeof sharedXcodeBuildGate.claimTestRun>> = null;
    let testOwnershipDeferred = false;
    const releaseTestOwnership = (): void => {
      if (testRunInFlight?.controller === testController) {
        testRunInFlight = null;
      }
      testClaim?.release();
      testClaim = null;
    };
    try {
      // Validate scope, XcodeGen, and scheme/target BEFORE claiming the test lock
      // so invalid `--scheme`/`--project` calls fail immediately without queueing.
      assertTestActive();
      const scopeRoot = await resolveScopedRootForSession(testArgs, runtime);
      assertTestActive();
      const folder = nativeAppFolder(scopeRoot, testArgs.projectPath);
      const projectRoot = folder ?? scopeRoot;
      const resolvedTestArgs = folder ? { ...testArgs, projectRoot, projectPath: null } : testArgs;
      // A `project.yml` with no project gets one from XcodeGen first, as for a launch.
      const generatedXcodeProjects = await generateXcodeGenProjects(projectRoot, xcodeGenOptions(resolvedTestArgs));
      assertTestActive();
      const { projectPath, scheme, bundleId } = await resolveTestTarget(resolvedTestArgs, projectRoot);
      assertTestActive();

      if (laneInstallControllers.has(runtime.key)) {
        throw new AdeExpectedError(
          `${APPLE_BUILD_BUSY_CODE}: an \`daex apple install\` is building in this lane's DerivedData. Wait for it, then run the tests again.`,
          "user",
        );
      }

      const label = `lane ${runtime.key}, scheme ${scheme}`;
      const waitTimeoutMs = typeof resolvedTestArgs.timeoutMs === "number" && Number.isFinite(resolvedTestArgs.timeoutMs)
        ? Math.min(XCODE_TEST_RUN_WAIT_DEFAULT_MS, Math.max(1_000, resolvedTestArgs.timeoutMs))
        : XCODE_TEST_RUN_WAIT_DEFAULT_MS;
      const testWaitFlags = resolvedTestArgs as AppleRunTestsArgs & { noWait?: boolean | null; wait?: boolean | null };
      const noWait = testWaitFlags.noWait === true || testWaitFlags.wait === false;
      testClaim = await sharedXcodeBuildGate.claimTestRun(label, {
        signal: testController.signal,
        waitTimeoutMs,
        ...(noWait ? { noWait: true } : {}),
        onWaiting: (active) => {
          args.logger.info("apple.tests.waiting", {
            laneId: runtime.key,
            scheme,
            activeTestRun: active.label,
          });
        },
      });
      if (!testClaim) {
        const busyLabel = sharedXcodeBuildGate.activeTestRun()?.label ?? label;
        throw new Error(
          `${APPLE_TEST_RUN_BUSY_CODE}: a test run is already going in this ${BRAND.NAME} runtime (${busyLabel}). `
            + "xcodebuild test runs one at a time; wait for it to finish, then run again.",
        );
      }
      // Re-check after waiting in queue: an install on this lane could have started meanwhile.
      if (laneInstallControllers.has(runtime.key)) {
        throw new AdeExpectedError(
          `${APPLE_BUILD_BUSY_CODE}: an \`daex apple install\` is building in this lane's DerivedData. Wait for it, then run the tests again.`,
          "user",
        );
      }
      testRunInFlight = { laneKey: runtime.key, controller: testController };
      return await runTestsClaimed({
        testArgs: resolvedTestArgs,
        runtime,
        scopeRoot,
        projectRoot,
        projectPath,
        scheme,
        bundleId,
        generatedXcodeProjects,
        label,
        testSignal: testController.signal,
        deferTestOwnershipRelease: () => {
          testOwnershipDeferred = true;
          return releaseTestOwnership;
        },
      });
    } finally {
      unlinkTestDispose();
      request?.removeEventListener("abort", stopForCaller);
      if (!testOwnershipDeferred) {
        releaseTestOwnership();
      }
    }
  };

  /** Which project and scheme to test: a launch target, a named project, or the first target that has a scheme. */
  const resolveTestTarget = async (
    testArgs: AppleRunTestsArgs,
    projectRoot: string,
  ): Promise<{ projectPath: string; scheme: string; bundleId: string | null }> => {
    const targets = await listProjectLaunchTargets(projectRoot);
    let projectPath: string | null = null;
    let scheme: string | null = testArgs.scheme?.trim() || null;
    let bundleId: string | null = null;
    if (testArgs.targetId?.trim()) {
      assertTargetIdWithinRoot(testArgs.targetId, projectRoot);
      const target = targets.find((candidate) => candidate.id === testArgs.targetId)
        ?? recoverStaleLaunchTarget(testArgs.targetId, targets, projectRoot);
      if (!target?.projectPath || !target.scheme) {
        throw new Error(`Launch target ${testArgs.targetId} was not found under ${projectRoot}. Run \`daex apple apps\` and pass one of its ids.`);
      }
      ({ projectPath, scheme, bundleId } = target);
    } else if (testArgs.projectPath?.trim()) {
      const raw = testArgs.projectPath.trim();
      const resolved = path.resolve(projectRoot, raw);
      if (!isPathInside(resolved, projectRoot)) {
        // Not the `--out` code: the CLI's hint for that one talks about --out.
        throw new AdeExpectedError(
          `--project ${raw} is outside the build root ${projectRoot}. Tests run from the lane's worktree: pass a project inside it (a relative path resolves under it, e.g. .ade/tmp/MyApp/MyApp.xcodeproj).`,
          "user",
        );
      }
      // `-project` or `-workspace`: both are directories xcodebuild opens.
      if (!/\.(xcodeproj|xcworkspace)$/u.test(resolved) || !fs.existsSync(resolved)) {
        throw new Error(`No .xcodeproj or .xcworkspace at ${raw} under ${projectRoot}.`);
      }
      projectPath = relativeToRoot(projectRoot, resolved);
      if (!scheme) {
        scheme = targets.find((candidate) => candidate.projectPath === projectPath && candidate.scheme)?.scheme ?? null;
      }
      if (!scheme && projectPath.endsWith(".xcworkspace")) {
        const wsDir = path.dirname(projectPath);
        const wsBase = path.basename(projectPath, ".xcworkspace");
        const siblingMatch = targets.find((candidate) => (
          candidate.projectPath
          && candidate.scheme
          && path.dirname(candidate.projectPath) === wsDir
          && path.basename(candidate.projectPath, ".xcodeproj") === wsBase
        )) ?? targets.find((candidate) => (
          candidate.projectPath
          && candidate.scheme
          && path.dirname(candidate.projectPath) === wsDir
        ));
        scheme = siblingMatch?.scheme ?? null;
      }
      bundleId = targets.find((candidate) => candidate.projectPath === projectPath && candidate.scheme === scheme)?.bundleId ?? null;
    } else {
      const first = targets.find((candidate) => candidate.projectPath && candidate.scheme && (!scheme || candidate.scheme === scheme));
      projectPath = first?.projectPath ?? null;
      scheme ??= first?.scheme ?? null;
      bundleId = first?.bundleId ?? null;
    }
    if (!projectPath || !scheme) {
      throw new Error(`${IOS_SIMULATOR_NO_BUILDABLE_TARGET_CODE}: no Xcode project and scheme to test under ${projectRoot}. Pass --scheme and --project.`);
    }
    return { projectPath, scheme, bundleId };
  };

  const runTestsClaimed = async (claimed: {
    testArgs: AppleRunTestsArgs;
    runtime: LaneRuntime;
    scopeRoot: string;
    projectRoot: string;
    projectPath: string;
    scheme: string;
    bundleId: string | null;
    generatedXcodeProjects: string[];
    label: string;
    testSignal: AbortSignal;
    deferTestOwnershipRelease: () => () => void;
  }): Promise<AppleTestRunOutcome> => {
    const {
      testArgs,
      runtime,
      scopeRoot,
      projectRoot,
      projectPath,
      scheme,
      bundleId,
      generatedXcodeProjects,
      label,
      testSignal,
      deferTestOwnershipRelease,
    } = claimed;
    const assertTestActive = (): void => {
      if (disposed) throw new Error("iOS simulator service has been disposed.");
      if (testSignal.aborted) {
        throw abortErrorFromSignal(testSignal, "xcodebuild test was aborted.");
      }
    };
    assertTestActive();
    const derivedDataPath = await prepareBuildCache(projectRoot, testArgs.laneId, scopeRoot);
    assertTestActive();
    // The DerivedData is the run's from here, before the device boot, which
    // takes tens of seconds: an install or a cleaner during the boot sees it.
    const releaseBuildPath = claimBuildDataPath(derivedDataPath);
    let device: IosSimulatorDevice | null = null;
    let markedActiveTest = false;
    let releaseGate: (() => void) | null = null;
    const pendingTeardowns: Promise<void>[] = [];
    const notePendingTeardown = (done: Promise<void>): void => {
      pendingTeardowns.push(done);
    };
    let result: AppleTestRunOutcome;
    try {
      const laneDevice = await ensureLaneDevice(runtime);
      assertTestActive();
      if (!laneDevice) throw new AdeExpectedError(AGENT_NO_LANE_DEVICE_MESSAGE, "user");
      const target = await resolveDevice(laneDevice.udid, runtime);
      assertTestActive();
      device = target;
      if (testArgs.buildOnly !== true) {
        await ensureDeviceBooted(target, runtime.laneId);
        assertTestActive();
      }
      activeTestUdids.set(target.udid, (activeTestUdids.get(target.udid) ?? 0) + 1);
      markedActiveTest = true;
      args.logger.info("apple.tests.start", { laneId: runtime.key, udid: target.udid, projectPath, scheme, derivedDataPath });
      // Same guard as a launch build: package state that names another folder goes first.
      healMovedDerivedData(derivedDataPath, projectRoot, args.logger);
      overflowMissingBuildData(derivedDataPath, args.logger);
      releaseGate = await sharedXcodeBuildGate.acquire({
        kind: "test",
        label,
        signal: testSignal,
        onWaiting: logXcodeBuildWaiting("test", runtime.key),
      });
      const executeTests = () => runXcodebuildTests({
        projectRoot,
        projectPath,
        scheme,
        device: target,
        derivedDataPath,
        testArgs,
        spawnProcess,
        logger: args.logger,
        signal: testSignal,
        onTeardownPending: notePendingTeardown,
        onXcodebuildFinished: () => {
          // Release the cross-lane build gate once xcodebuild has cleanly exited
          // (never while a killed process group is still tearing down) so other
          // lanes' builds do not wait behind `.xcresult` parsing. Keep `testClaim`
          // held until `finally` so queued same-lane tests cannot clobber
          // `testRunInFlight`, prune `.xcresult`, or race `installTracked`.
          if (pendingTeardowns.length === 0) {
            releaseGate?.();
            releaseGate = null;
          }
        },
      });
      // `build-for-testing` compiles without installing onto the simulator;
      // full `test` runs install the app under test.
      result = testArgs.buildOnly === true
        ? await executeTests()
        : await installTracked(target.udid, bundleId, executeTests);
    } finally {
      const releaseAll = (releaseOwnership?: () => void): void => {
        releaseGate?.();
        releaseGate = null;
        releaseBuildPath();
        if (device) {
          if (markedActiveTest) {
            const remaining = (activeTestUdids.get(device.udid) ?? 1) - 1;
            if (remaining > 0) activeTestUdids.set(device.udid, remaining);
            else activeTestUdids.delete(device.udid);
          }
          maintenance?.touch(device.udid);
        }
        releaseOwnership?.();
      };
      if (pendingTeardowns.length > 0) {
        const releaseOwnership = deferTestOwnershipRelease();
        void Promise.all(pendingTeardowns).finally(() => releaseAll(releaseOwnership));
      } else {
        releaseAll();
      }
    }
    args.logger.info("apple.tests.complete", {
      laneId: runtime.key,
      udid: result.deviceUdid,
      passed: result.passed,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      testsExecuted: result.testsExecuted,
      testsFailed: result.testsFailed,
      testsCrashed: result.testsCrashed,
      durationMs: result.durationMs,
    });
    return generatedXcodeProjects.length ? { ...result, generatedXcodeProjects } : result;
  };

  /* ───────────────────────── recording ───────────────────────── */

  /**
   * Stop the recording on a device before the device goes away.
   *
   * The helper keeps one recording slot per device, and nothing on the device
   * side ends it: a recording outlives a power-off, and afterwards every
   * `record-start` on that device is refused. Never allowed to fail the caller —
   * the power-off, delete or takeover the user asked for still happens.
   */
  const stopDeviceRecording = async (udid: string, reason: "device-off" | "released"): Promise<void> => {
    await recordings.stopDevice({ udid, reason }).catch((error: unknown) => {
      args.logger.warn("apple.recording_device_stop_failed", {
        udid,
        reason,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  };

  const recordStart = async (recordArgs: AppleRecordStartArgs = {}): Promise<SimRecording> => {
    assertDarwin();
    const runtime = requireLaneScope(recordArgs);
    const udid = await resolveControlDeviceUdid(null, runtime);
    return recordings.start({
      laneId: runtime.key,
      udid,
      chatSessionId: recordArgs.chatSessionId ?? runtime.activeSession?.chatSessionId ?? null,
      overlays: recordArgs.overlays ?? undefined,
      label: recordArgs.label ?? undefined,
      keepIdle: recordArgs.keepIdle ?? undefined,
      plain: recordArgs.plain ?? undefined,
      zoom: recordArgs.zoom ?? undefined,
      maxSeconds: recordArgs.maxSeconds ?? undefined,
    });
  };

  const recordStop = async (recordArgs: AppleRecordStopArgs = {}): Promise<SimRecording | null> => {
    const runtime = requireLaneScope(recordArgs);
    return recordings.stop({
      laneId: runtime.key,
      keep: recordArgs.keep ?? undefined,
      discard: recordArgs.discard ?? undefined,
      ...(recordArgs.proof === false ? { proof: false } : {}),
      chatSessionId: recordArgs.chatSessionId ?? runtime.activeSession?.chatSessionId ?? null,
      // Resolved without a boot or a fallback to another lane's device: the
      // helper is asked about THIS lane's device only.
      udid: claimedDeviceUdid(runtime),
    });
  };

  const recordList = async (recordArgs: AppleRecordListArgs = {}): Promise<SimRecording[]> => {
    const runtime = requireLaneScope(recordArgs);
    return recordings.list({ laneId: runtime.key });
  };

  /**
   * Bytes of recordings on disk, for the Diagnostics warning row.
   *
   * Lane-optional on purpose: the Settings row is project-wide, and it asked
   * this question by walking `.ade/artifacts/apple-recordings/` through the
   * files API — a recursive tree listing to add up numbers the recorder already
   * has in its sidecars. Warn-only either way; this is just the cheap answer.
   *
   * No `requireLaneScope`: a lane-less caller wants the project total, and a
   * Settings pane that had to name a lane to read a project number would be
   * asking the wrong question.
   */
  const recordingsTotalBytes = async (
    recordArgs: { laneId?: string | null } = {},
  ): Promise<number> => {
    const laneId = typeof recordArgs.laneId === "string" ? recordArgs.laneId.trim() : "";
    return recordings.totalBytes(laneId ? { laneId } : undefined);
  };

  /**
   * Deletes the recording. The proof `record-stop` filed from it is not
   * touched (proof is the drawer's); the answer names it and how to remove it.
   */
  const recordDelete = async (recordArgs: AppleRecordDeleteArgs): Promise<{ deleted: string; proofArtifactId: string | null; note: string }> => {
    const runtime = requireLaneScope(recordArgs);
    // Read only to name the proof it filed; the delete goes ahead without it.
    const record = (await recordings.list({ laneId: runtime.key }).catch((error: unknown) => {
      args.logger.warn("apple.record_delete_list_failed", { error: error instanceof Error ? error.message : String(error) });
      return [] as SimRecording[];
    }))
      .find((entry) => entry.id === recordArgs.id) ?? null;
    await recordings.remove({
      laneId: runtime.key,
      id: recordArgs.id,
      chatSessionId: recordArgs.chatSessionId ?? runtime.activeSession?.chatSessionId ?? null,
      force: recordArgs.force ?? undefined,
      allowProof: recordArgs.allowProof ?? undefined,
    });
    const proofArtifactId = record?.proofArtifactId ?? null;
    return {
      deleted: recordArgs.id,
      proofArtifactId,
      note: proofArtifactId
        ? `Deleted recording ${recordArgs.id}. The proof record-stop filed from it stays: daex proof rm ${proofArtifactId} removes it.`
        : `Deleted recording ${recordArgs.id}. Any proof record-stop filed from it stays in the proof drawer: daex proof list names it, daex proof rm <id> removes it.`,
    };
  };

  /* ───────────────────────── maintenance ───────────────────────── */

  const isBusyHere = (udid: string, options: { onlyWatchedStreams?: boolean } = {}): boolean => {
    if (activeTestUdids.has(udid)) return true;
    // An install boots its device first, then builds or waits for the Xcode gate, maybe for longer than the idle limit.
    for (const install of laneInstallControllers.values()) {
      if (install.deviceUdid === udid) return true;
    }
    const activeHelperPid = helperClient?.pid() ?? null;
    for (const runtime of runtimes.values()) {
      const localStreaming = runtime.streamStatus.running && runtime.streamStatus.deviceUdid === udid;
      const remoteStreaming = Boolean(
        runtime.remoteStream
        && runtime.remoteStream.deviceUdid === udid
        && activeHelperPid != null
        && runtime.remoteStream.helperPid === activeHelperPid,
      );
      if (localStreaming || remoteStreaming) {
        if (!options.onlyWatchedStreams || laneIsWatched(runtime)) return true;
      }
      const laneUdid = runtime.key ? laneDevices.get(runtime.key)?.udid ?? null : null;
      if (laneUdid !== udid) continue;
      if (runtime.activeLaunchId) return true;
      if (recordings.active({ laneId: runtime.key })) return true;
    }
    return false;
  };

  const laneMaintenance = () => {
    const isLaneBusyForMaintenance = (device: AppleLaneDevice): boolean => {
      const key = laneKey(device.laneId);
      if (!key) return false;
      const leaseKey = appleDeviceLeaseKey(key, device.extra ? device.udid : null);
      if (deviceLeases.status(leaseKey).held) return true;
      if (testRunInFlight?.laneKey === key) return true;
      if (laneInstallControllers.has(key)) return true;
      const runtime = runtimes.get(key);
      if (!runtime) return false;
      if (runtime.activeLaunchDeviceUdid === device.udid || (Boolean(runtime.activeLaunchId) && !device.extra)) return true;
      if (runtime.activeSession?.chatSessionId && (!runtime.activeSession.deviceUdid || runtime.activeSession.deviceUdid === device.udid)) {
        return true;
      }
      if (runtime.hub?.getDeviceSession()?.deviceUdid === device.udid) return true;
      if (runtime.localStreamPendingStarts > 0 && (!runtime.localStreamTargetUdid || runtime.localStreamTargetUdid === device.udid)) {
        return true;
      }
      if (runtime.remoteStreamPendingStarts > 0 && (!runtime.remoteStreamTargetUdid || runtime.remoteStreamTargetUdid === device.udid)) {
        return true;
      }
      const recording = recordings.active({ laneId: key });
      if (recording && recording.udid === device.udid) return true;
      return false;
    };
    maintenance ??= createLaneDeviceMaintenance({
      laneDevices,
      run: (command, commandArgs, options) => run(command, commandArgs, options),
      // `deviceStop` for the lane, as the owner's Stop would: the stream and the
      // chat claim go first, then the power. The device stays the lane's.
      // The udid the pass checked, not whatever the lane holds by now.
      powerOffDevice: async (device) => {
        // An extra device has no stream or claim of its own to stop first.
        if (device.extra) {
          await power.powerOffDevice(device.udid, "power-off");
          return;
        }
        await deviceStop({ laneId: device.laneId, udid: device.udid, ignoreOwnership: true });
      },
      isBusyHere,
      isLaneBusy: isLaneBusyForMaintenance,
      deleteDevice: async (device, beforeDelete) => {
        const deleteStep = async (): Promise<boolean> => {
          if (isBusyHere(device.udid) || isLaneBusyForMaintenance(device)) return false;
          const deleted = await laneDevices.deviceDeleteIdle({
            laneId: device.laneId,
            udid: device.udid,
            extra: device.extra === true,
            beforeDelete: async () => {
              if (isBusyHere(device.udid) || isLaneBusyForMaintenance(device)) return false;
              return await beforeDelete();
            },
          });
          if (!deleted) return false;
          invalidateDeviceList();
          const rt = runtimes.get(laneKey(device.laneId));
          if (rt) invalidateStatus(rt);
          return true;
        };
        const runtime = runtimeForKey(laneKey(device.laneId));
        return await serializeDeviceLifecycle(runtime, deleteStep);
      },
      projectRoot: args.projectRoot,
      logger: args.logger,
    });
    return maintenance;
  };
  if (args.backgroundMaintenance && process.platform === "darwin" && args.laneDeviceStore) {
    laneMaintenance().start();
  }

  /**
   * This service's lane devices, with what only this process knows about each
   * (`simulatorMemoryReclaim.ts`, run by the machine brain when memory is low).
   */
  const memoryReclaimLaneDevices = (): SimulatorReclaimLaneDevice[] => laneDevices.list().map((device) => ({
    udid: device.udid,
    name: device.name,
    laneId: device.laneId,
    adeOwned: isAdeOwnedLaneDevice(device.origin),
    // A stream counts only while someone watches it, as for the idle timer.
    busyHere: isBusyHere(device.udid, { onlyWatchedStreams: true }),
    bootedByChat: laneMaintenance().readBootedBy(device.udid),
  }));

  /** Shut one of this service's lane devices down for memory. Its power-off record, or null when it is not one. */
  const powerOffLaneDeviceForMemory = async (
    udid: string,
    facts: SimulatorReclaimFacts,
  ): Promise<AppleDevicePowerOffRecord | null> => {
    const device = laneDevices.list().find((entry) => entry.udid === udid);
    if (!device) return null;
    return await laneMaintenance().powerOffForMemory(device, facts);
  };

  /* ───────────────────────── simulator runtimes ───────────────────────── */

  let runtimeManagerInstance: AppleRuntimeManager | null = null;
  const runtimeManager = (): AppleRuntimeManager => {
    runtimeManagerInstance ??= createAppleRuntimeManager({
      run: (command, commandArgs, options) => run(command, commandArgs, options),
      spawn: (command, commandArgs) => spawnProcess(command, commandArgs, { stdio: ["ignore", "pipe", "pipe"] }),
      emit,
      logger: args.logger,
      freeBytes: async () => {
        const stats = await fs.promises.statfs(os.homedir());
        return Number(stats.bavail) * Number(stats.bsize);
      },
      laneHeldUdids: () => new Set(laneDevices.list().map((device) => device.udid)),
      isAdeSimulator: (udid) => readAppleDeviceMarker(appleDeviceDataRoot(), udid) !== null,
      powerOff: async (udid) => {
        await lifecycle.releaseUnlanedHolds(udid);
        await power.powerOffDevice(udid, "delete");
      },
      invalidate: () => {
        invalidateDeviceList();
        for (const runtime of runtimes.values()) invalidateStatus(runtime);
      },
      releasesFeed: async () => {
        const response = await fetch(APPLE_RELEASES_FEED_URL, { signal: AbortSignal.timeout(15_000) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.text();
      },
      store: args.laneDeviceStore ?? null,
      captureAnalytics: (outcome) => args.captureAnalytics?.(outcome),
    });
    return runtimeManagerInstance;
  };
  let xcodeDerivedDataInstance: XcodeDerivedData | null = null;
  /** Xcode's DerivedData folders. Off macOS the list says `supported: false` and a delete refuses. */
  const xcodeDerivedData = (): XcodeDerivedData => {
    xcodeDerivedDataInstance ??= createXcodeDerivedData({
      run: (command, commandArgs, options) => run(command, commandArgs, options),
      logger: args.logger,
    });
    return xcodeDerivedDataInstance;
  };

  /** Every runtime action is macOS-only, and runs against the machine's one manager. */
  const darwinRuntimeManager = (): AppleRuntimeManager => {
    assertDarwin();
    return runtimeManager();
  };

  /**
   * The one place an agent's device is decided, for every action below.
   *
   * With `agentCaller` (set by the RPC server, never by the agent), an action
   * that drives or reads a device acts on the lane's own device and nothing
   * else. An explicit `deviceUdid`/`udid` naming any other simulator is
   * refused, and a lane with no device is refused rather than falling back to
   * "the first booted iPhone" — which is how an agent once drove a simulator
   * another session's test run was using. `launch`, `openDevice` and
   * `runTests` make the lane's device instead, as they always did on first ask. The lane's device
   * udid is then passed in as `deviceUdid`, so no inner fallback can pick a
   * different one. User callers pass straight through.
   */
  const guardAgentDeviceActions = <T extends Record<string, unknown>>(service: T): T => {
    const guarded: Record<string, unknown> = { ...service };
    const refuseForeign = async (udid: string): Promise<never> => {
      const known = (await listDevices().catch(() => [])).find((device) => device.udid === udid);
      throw new AppleDeviceNotLaneOwnedError(
        { udid, name: known?.name ?? "that simulator" },
        known?.state === "Booted" ? { kind: "running" } : { kind: "not-created" },
      );
    };
    const wrap = (action: string, mode: "drive" | "check") => {
      const original = service[action];
      if (typeof original !== "function") return;
      guarded[action] = async (actionArgs: Record<string, unknown> | undefined, ...rest: unknown[]) => {
        if (!actionArgs || actionArgs.agentCaller !== true) {
          return (original as (...params: unknown[]) => unknown)(actionArgs, ...rest);
        }
        return await withMemoryNotice(actionArgs, mode, () => guardedCall(actionArgs, rest));
      };
      const guardedCall = async (actionArgs: Record<string, unknown>, rest: unknown[]): Promise<unknown> => {
        const { agentCaller: _agent, ...rawCallArgs } = actionArgs;
        // Both device routes need the caller kind to suppress UI preview data.
        if (action === "selectPoint" || action === "inspectPoint") rawCallArgs.agentCaller = true;
        const runtime = resolveRuntime(rawCallArgs as { laneId?: string | null; chatSessionId?: string | null; projectRoot?: string | null });
        if (!runtime.key) {
          throw new Error(`ios_simulator.${action} needs a lane: run daex from a lane worktree, or pass --lane <lane-id>.`);
        }
        // `expoPreview` runs on the lane's device, from the lane's worktree or
        // from a folder the agent named that `agentExpoPreviewRoot` allowed.
        // It keeps the agent marker: its result leaves out the relay's bearer links for agents.
        // Every other action builds or reads the root it names: the same rule,
        // and the checked real path replaces what the agent sent.
        const callArgs =
          action === "expoPreview"
            ? {
                ...rawCallArgs,
                laneId: runtime.key,
                ...(await agentExpoPreviewRoot(rawCallArgs, runtime.key)),
                agentCaller: true,
              }
            : typeof rawCallArgs.projectRoot === "string" && rawCallArgs.projectRoot.trim()
              ? { ...rawCallArgs, projectRoot: await agentCheckedRoot(rawCallArgs, runtime.key) }
              : rawCallArgs;
        // The agent marker is stripped before the device call. Resolve explicit
        // build inputs here, while the trusted lane (or work copy) is known,
        // before even an extra device can boot or a cache can be prepared.
        if (action === "installApp" || action === "launch" || action === "runTests") {
          const root = typeof callArgs.projectRoot === "string" && callArgs.projectRoot.trim()
            ? callArgs.projectRoot : await resolveScopedRoot({ laneId: runtime.key });
          for (const key of ["appBundlePath", "projectPath"] as const) {
            const requested = callArgs[key];
            if (requested == null) continue;
            if (typeof requested !== "string" || isNetworkPath(requested)) {
              throw new AdeExpectedError(`${key} must name a path inside the workspace.`, "user");
            }
            // XcodeGen can create a missing project beside project.yml. Check
            // its real parent first. Existing entries, including dangling
            // symlinks, always go through the full workspace check.
            if (key === "projectPath" && requested.endsWith(".xcodeproj")) {
              const folder = appleWorkspacePath(root, path.dirname(requested));
              const project = path.join(folder, path.basename(requested));
              if (!fs.lstatSync(project, { throwIfNoEntry: false })) {
                callArgs[key] = project;
                continue;
              }
            }
            callArgs[key] = appleWorkspacePath(root, requested);
          }
          if (typeof callArgs.targetId === "string") assertTargetIdWithinRoot(callArgs.targetId, root);
        }
        const explicit = [callArgs.deviceUdid, callArgs.udid]
          .map((value) => (typeof value === "string" ? value.trim() : ""))
          .find(Boolean) ?? null;
        let laneDevice = laneDevices.get(runtime.key);
        // One of the lane's extra devices (`device-create --extra`), named by
        // udid or name: the call runs on it, booted first.
        const extra = explicit && explicit !== laneDevice?.udid ? laneDevices.findExtra(runtime.key, explicit) : null;
        if (extra) {
          if (AGENT_EXTRA_DEVICE_REFUSED_ACTIONS.has(action)) {
            throw new AdeExpectedError(
              `${APPLE_DEVICE_IS_EXTRA_CODE}: ios_simulator.${action} runs on the lane's own device (its live view, claim, `
              + `recordings, app log and builds), not on the extra device ${extra.name}. On an extra, use screenshot, snapshot, tap, `
              + "rotate, relaunch and the other per-device commands with --device; delete it with device-delete --device <udid>. "
              + (action === "launch"
                ? `To build and install the lane's app on ${extra.name} (and start it), run: daex apple install --device ${extra.udid} --launch. `
                : "")
              + `To make ${extra.name} the lane's device, run: daex apple device-promote --device ${extra.udid}`,
              "user",
            );
          }
          if (mode === "check") {
            // A read names the extra too: it is in use, so the idle timer
            // must not power it off under the agent.
            laneMaintenance().touch(extra.udid);
          }
          const booted = mode === "drive" ? await bootExtraDevice(extra) : { bootedNow: false, notice: null };
          if (action === "openDevice") {
            // `boot --device <extra>`: the boot is the whole job. It is not a
            // device session (that is the lane device's live view), so the
            // hub is never pointed at the extra, and the answer is what
            // `simctl` lists after `bootstatus`, not what was asked for.
            return {
              deviceUdid: extra.udid,
              deviceName: extra.name,
              chatSessionId: null,
              laneId: runtime.key,
              openedAt: nowIso(),
              bootedByAde: booted.bootedNow,
              state: "Booted",
              extra: true,
              ...(booted.notice ? { deviceNotice: booted.notice } : {}),
            };
          }
          const onExtra = { ...callArgs, deviceUdid: extra.udid, ...(callArgs.udid !== undefined ? { udid: extra.udid } : {}) };
          const result = await (original as (...params: unknown[]) => unknown)(onExtra, ...rest);
          return booted.notice && isPlainResultObject(result) ? { ...result, deviceNotice: booted.notice } : result;
        }
        if (explicit && explicit !== laneDevice?.udid) await refuseForeign(explicit);
        if (!laneDevice && mode === "drive") {
          const released = await releasedLaneDeviceStillInstalled(runtime.key);
          if (released) throw new AppleLaneDeviceReleasedError(released, Date.now());
          if (AGENT_DEVICE_CREATING_ACTIONS.has(action)) {
            laneDevice = await ensureLaneDevice(runtime);
          } else {
            throw new AdeExpectedError(AGENT_NO_LANE_DEVICE_MESSAGE, "user");
          }
        }
        const pinned = mode === "drive" && laneDevice ? { ...callArgs, deviceUdid: laneDevice.udid } : callArgs;
        return (original as (...params: unknown[]) => unknown)(pinned, ...rest);
      };
    };
    /**
     * What the machine's low-memory pass left for this lane's devices
     * (`takeLaneMemoryNotices`), added to the answer as `deviceNotice`, which
     * `daex apple` prints. A call that fails keeps the warning for the next one.
     */
    const withMemoryNotice = async (
      actionArgs: Record<string, unknown>,
      mode: "drive" | "check",
      call: () => Promise<unknown>,
    ): Promise<unknown> => {
      const runtime = (() => {
        try {
          return resolveRuntimeUntracked(actionArgs as { laneId?: string | null; chatSessionId?: string | null; projectRoot?: string | null });
        } catch {
          return null;
        }
      })();
      const devices = runtime?.key ? laneDevices.list().filter((device) => device.laneId === runtime.key) : [];
      if (!devices.length) return await call();
      const { notices, restore } = await takeLaneMemoryNotices({
        files: laneMaintenance().files(),
        devices,
        mode,
        bootedUdids: async () => {
          const listed = await listDevices();
          return new Set(listed.filter((device) => device.state === "Booted").map((device) => device.udid));
        },
      });
      let result: unknown;
      try {
        result = await call();
      } catch (error) {
        restore();
        throw error;
      }
      if (!notices.length) return result;
      if (!isPlainResultObject(result)) {
        restore();
        return result;
      }
      const shown = new Set<string>([
        ...(typeof result.deviceNotice === "string" ? [result.deviceNotice] : []),
        ...(Array.isArray(result.deviceNotices) ? result.deviceNotices.filter((entry): entry is string => typeof entry === "string") : []),
      ]);
      const added = notices.filter((notice) => !shown.has(notice));
      if (!added.length) return result;
      const existing = typeof result.deviceNotice === "string" && result.deviceNotice.trim() ? [result.deviceNotice.trim()] : [];
      return { ...result, deviceNotice: [...existing, ...added].join(" ") };
    };
    for (const action of AGENT_DEVICE_DRIVING_ACTIONS) wrap(action, "drive");
    for (const action of AGENT_DEVICE_CHECKED_ACTIONS) wrap(action, "check");
    // Outermost, while `agentCaller` is still on the arguments: a boot anywhere
    // inside an agent's call, however deep, knows which chat asked for it.
    for (const [action, handler] of Object.entries(guarded)) {
      if (typeof handler !== "function") continue;
      guarded[action] = (actionArgs: unknown, ...rest: unknown[]) => {
        const call = actionArgs as { agentCaller?: unknown; chatSessionId?: unknown } | null | undefined;
        const chat = call?.agentCaller === true && typeof call.chatSessionId === "string" ? call.chatSessionId.trim() : "";
        const invoke = () => (handler as (...params: unknown[]) => unknown)(actionArgs, ...rest);
        return chat ? agentCallChat.run(chat, invoke) : invoke();
      };
    }
    return guarded as T;
  };

  /* ───────────────────────── Expo ───────────────────────── */

  /** Lanes whose Expo relay link this project's service opened (closed on dispose, never another project's). */
  const ownedExpoTunnelLanes = new Set<string>();
  /** In-flight `expoSendToPhone` publishes, by lane and preview. */
  const expoPhoneSends = new Map<string, Promise<AppleExpoSendToPhoneResult>>();
  /** The last publish queued per lane: a lane publishes one preview at a time. */
  const expoPhoneLaneTail = new Map<string, Promise<unknown>>();

  /**
   * Publishes one running preview for the person's phone. Checks Expo Go fit
   * before and after (the tunnel's own check can be the conclusive one), keeps
   * a live link for the same Metro, and gives up when a stop or a restart
   * lands while it works. Never starts a Metro; never returns the link.
   */
  const publishPreviewToPhone = async (laneKey: string, server: AppleExpoPreviewServer): Promise<AppleExpoSendToPhoneResult> => {
    const previewId = expoPreviewId(server);
    const bridge = args.expoTunnelBridge;
    if (!bridge) return phoneSendRefusal("unavailable", previewId);
    const tunnelGen = expoTunnelGeneration(laneKey);
    const compat = await checkExpoGoPhysicalCompatibility({
      projectDir: server.projectDir,
      forceNeedsDevBuild: server.supportsExpoGo === false,
    }).catch(() => null);
    const facts = phonePreviewFacts(compat, server.projectDir, null);
    // Still the newest Metro of the lane, and no stop since: else this request is stale.
    const current = (): boolean => {
      if (expoTunnelGeneration(laneKey) !== tunnelGen) return false;
      const newest = newestExpoServer(expoPreviewService?.status({ laneId: laneKey }).servers ?? []);
      return newest !== null && expoPreviewId(newest) === previewId;
    };
    if (!current()) return phoneSendRefusal("stopped", previewId, facts);
    /** Takes down this Metro's link (only its own), when it must not stay on the phone. */
    const closeLinkOf = (pid: number): void => {
      if (bridge.closeLaneIfPid) bridge.closeLaneIfPid(laneKey, pid);
      else if (bridge.getLaneTunnelTarget?.(laneKey)?.metroPid === pid) bridge.closeLane(laneKey);
      if (!bridge.getLaneTunnelTarget?.(laneKey)) ownedExpoTunnelLanes.delete(laneKey);
    };
    if (facts.compatibleWithAppStoreExpoGo === false) {
      // An earlier link to it (an agent's `--phone`) cannot open in Expo Go either.
      closeLinkOf(server.pid);
      return phoneSendRefusal("needs-dev-build", previewId, facts);
    }
    const live = bridge.getLaneTunnelTarget?.(laneKey) ?? null;
    if (live && live.port === server.port && live.metroPid === server.pid && ownedExpoTunnelLanes.has(laneKey)) {
      args.captureAnalytics?.("expo_sent_to_phone");
      return phoneSendReady(previewId, facts);
    }
    let opened: { phonePreview?: PhonePreviewFacts };
    try {
      opened = await api.expoTunnelStart({ laneId: laneKey, port: server.port, metroPid: server.pid, requireRunning: true });
    } catch (error) {
      args.logger.warn("apple.expo_send_to_phone_failed", { laneId: laneKey, error: error instanceof Error ? error.message : String(error) });
      // The relay's own wording names internals; the person gets one plain sentence.
      return phoneSendRefusal(current() ? "unavailable" : "stopped", previewId, facts);
    }
    const finalFacts = opened.phonePreview ?? facts;
    if (finalFacts.compatibleWithAppStoreExpoGo === false || !current()) {
      // Published for a Metro that turned out unfit or stale: take it down again.
      closeLinkOf(server.pid);
      return finalFacts.compatibleWithAppStoreExpoGo === false
        ? phoneSendRefusal("needs-dev-build", previewId, finalFacts)
        : phoneSendRefusal("stopped", previewId, finalFacts);
    }
    args.captureAnalytics?.("expo_sent_to_phone");
    return phoneSendReady(previewId, finalFacts);
  };
  /** `daex apple share`: the lane's AppDrop link (build, publish, dry run, revoke, crashes). */
  const appDrop = createAppDropShareService({
    projectRoot: args.projectRoot,
    logger: args.logger,
    signal: disposeController.signal,
    // An agent's folder: inside its lane's worktree, or (an agent on this
    // computer) the person's own app folder, by the same rule as `launch`.
    // A person's as given.
    resolveRoot: (scope) => (scope.agentCaller && scope.laneId && scope.projectRoot?.trim()
      ? agentCheckedRoot(scope as Record<string, unknown>, scope.laneId)
      : resolveAgentProjectRoot(scope)),
    isStandaloneRoot: async (root, laneId) => {
      const real = realpathOrSelf(root);
      const laneRoot = laneId ? await resolveLaneRoot(laneId).catch(() => null) : null;
      return !isPathInside(real, realpathOrSelf(args.projectRoot)) && !(laneRoot && isPathInside(real, realpathOrSelf(laneRoot)));
    },
    vault: args.appDropVault ?? null,
    deviceVault: args.appDropDeviceVault ?? null,
    getAccountId: () => args.getAppDropAccountId?.() ?? null,
    cloudUnsignedIpa: args.cloudUnsignedIpa ?? null,
    badges: args.expoTunnelBridge ?? null,
    captureAnalytics: (outcome) => args.captureAnalytics?.(outcome),
  });
  /** Monotonic per-lane tokens to cancel pending tunnel opens on `expoTunnelStop` / `expoPreviewStop` / `stopForLane`. */
  const expoTunnelGenerationByLane = new Map<string, number>();
  const expoLaneCleanupGenerationByLane = new Map<string, number>();
  const expoTunnelGeneration = (laneId: string): number => expoTunnelGenerationByLane.get(laneId) ?? 0;
  const bumpExpoTunnelGeneration = (laneId: string): void => {
    expoTunnelGenerationByLane.set(laneId, expoTunnelGeneration(laneId) + 1);
  };
  const expoLaneCleanupGeneration = (laneId: string): number => expoLaneCleanupGenerationByLane.get(laneId) ?? 0;
  const bumpExpoLaneCleanupGeneration = (laneId: string): void => {
    expoLaneCleanupGenerationByLane.set(laneId, expoLaneCleanupGeneration(laneId) + 1);
  };

  /** Made on first use: a project with no Expo app never starts a Metro service. */
  let expoPreviewService: ExpoPreviewService | null = null;
  const expo = (): ExpoPreviewService => {
    expoPreviewService ??= createExpoPreviewService({
      logger: args.logger,
      resolveRoot: resolveBuildRoot,
      launch,
      openUrl: (urlArgs) => api.openUrl(urlArgs),
      waitForElement: (elementArgs) => api.waitForElement(elementArgs),
      findElement: (elementArgs) => api.findElement(elementArgs),
      tap: (point) => api.tap(point),
      run: (command, commandArgs, options) => run(command, commandArgs, options),
      // Beside the lane's own DerivedData, so a compiled Expo build never races `launch`'s.
      derivedDataPath: (buildRoot) => path.join(path.dirname(appleLaneDerivedDataPath(buildRoot)), "ExpoDerivedData"),
      onMetroExit: ({ laneId: exitedLaneId, pid }) => {
        if (args.expoTunnelBridge?.closeLaneIfPid) {
          args.expoTunnelBridge.closeLaneIfPid(exitedLaneId, pid);
        } else {
          args.expoTunnelBridge?.closeLane(exitedLaneId);
        }
      },
    });
    return expoPreviewService;
  };

  const api = guardAgentDeviceActions({
    getStatus,
    getControlOwner,
    getClaimedDevice,
    claim,
    listDevices,
    listLaunchTargets,
    launch,
    attachToChatSession,
    releaseIfOwnedBy,
    shutdown,
    screenshot,
    getScreenSnapshot,
    getInspectorSnapshot: readInspectorSnapshot,
    inspectPoint,
    getPreviewCapability,
    listPreviewTargets,
    resolvePreviewMatch,
    ensurePreviewWorkspace,
    renderCurrentPreview,
    renderPreview,
    openPreviewWorkspace,
    startStream,
    stopStream,
    getStreamStatus,
    /** Is a renderer on this machine still watching this lane's stream? */
    hasLocalViewer,
    setRemoteViewerProbe,
    /** The relay's last remote viewer left; a local one still watches. */
    liftStreamBitrateCap,
    capLiveStream,
    requestStreamKeyframe,
    /** Live input for the stream relay only: no action, IPC or CLI name reaches these. */
    supportsLiveInput,
    sendLiveHinge,
    sendLiveTouch,
    releaseLiveTouch,
    frame,
    settle,
    watchFrame,
    tap,
    /** A press held at one point: context menus (`daex apple long-press`). */
    longPress,
    /** A live finger's begin/move/end, with automatic idle lift safety timer. */
    touch,
    /** Bounded multi-point continuous touch path with guaranteed touch-up. */
    touchPath,
    pressButton,
    rotate,
    /* Foldables (the iPhone Duo): fold to a pose or angle, read the pose. */
    setPosture: async (postureArgs: Parameters<typeof duo.setPosture>[0]) => {
      const targetUdid = postureArgs?.deviceUdid?.trim();
      if (targetUdid) lastScreenshotByUdid.delete(targetUdid);
      else lastScreenshotByUdid.clear();
      return duo.setPosture(postureArgs);
    },
    getPosture: duo.getPosture,
    onPostureChanged: (listener: (laneId: string | null, posture: AppleDevicePosture) => void) => {
      postureListeners.add(listener);
      return () => {
        postureListeners.delete(listener);
      };
    },
    getDuoModel: duo.getDuoModel,
    duoAppStoreScreenshots: duo.duoAppStoreScreenshots,
    addDuoSkill: duo.addDuoSkill,
    attachRenderProof: duo.attachRenderProof,
    requestRender: duo.requestRender,
    renderAck: duo.renderAck,
    renderComplete: duo.renderComplete,
    typeText,
    pressKey,
    drag,
    swipe: (input: IosSimulatorDragArgs) => drag(input, "swipe"),
    /** The helper's re-anchoring scroll gesture, by viewport direction. */
    scroll,
    selectPoint,

    /* Per-lane devices: one simulator per lane, created on first ask. */
    deviceCreate,
    deviceAttach,
    /** Attach-or-create, boot, `bootstatus`, then `startStream`. The picker's one click. */
    deviceStart,
    /** Power the lane's simulator off and leave it registered. Not `shutdown`. */
    deviceStop,
    deviceList,
    deviceDelete: lifecycle.deviceDelete,
    /** Unbind the lane's device and keep the simulator. The off card's "Choose another device". */
    deviceDetach: lifecycle.deviceDetach,
    /** One of the lane's extra devices becomes its own; the old one is kept. */
    devicePromote: lifecycle.devicePromote,
    deviceDeleteInstalled: lifecycle.deviceDeleteInstalled,
    /** The cleanup pass now, plus an optional power-off of idle ADE devices. */
    deviceCleanup,
    powerOffChatStartedDevices,
    /* Low memory on this computer (`simulatorMemoryReclaim.ts`): the machine brain's pass, not an action. */
    memoryReclaimLaneDevices,
    powerOffLaneDeviceForMemory,

    /* Simulator runtimes: list, install the one this Xcode expects, remove old ones. */
    runtimeList: async () => darwinRuntimeManager().runtimeList(),
    runtimeInstall: async (installArgs: AppleRuntimeInstallArgs = {}) => darwinRuntimeManager().runtimeInstall(installArgs),
    runtimeInstallCancel: async () => darwinRuntimeManager().runtimeInstallCancel(),
    runtimeDelete: async (deleteArgs: AppleRuntimeDeleteArgs) => darwinRuntimeManager().runtimeDelete(deleteArgs),
    runtimePrune: async (pruneArgs: AppleRuntimePruneArgs) => darwinRuntimeManager().runtimePrune(pruneArgs),
    xcodeRunFirstLaunch: async (setupArgs: { confirmedByUser?: boolean } = {}) =>
      darwinRuntimeManager().xcodeRunFirstLaunch(setupArgs),

    /* Xcode's DerivedData: list (sizes only with `measure`), and delete what the person picked. */
    derivedDataList: async (listArgs?: XcodeDerivedDataArgs) => xcodeDerivedData().list(listArgs ?? {}),
    derivedDataDelete: async (deleteArgs: XcodeDerivedDataDeleteArgs) => xcodeDerivedData().remove(deleteArgs),
    /** The lane is being archived or deleted: let go of its device in this process. */
    stopForLane,

    /* Expo: preview in Expo Go (or a compiled build), its Metro, and the offline starters. */
    // The preview runs the app on a simulator: macOS only, refused before any install, download or Metro.
    expoPreview: async (previewArgs?: AppleExpoPreviewArgs & { agentCaller?: boolean }) => {
      assertDarwin();
      // An agent's root is the one `agentExpoPreviewRoot` checked (marked by a
      // symbol no wire call can carry); any other root it sent is dropped.
      const checkedRoot = previewArgs?.agentCaller
        ? (previewArgs as { [AGENT_CHECKED_PROJECT_ROOT]?: string })[AGENT_CHECKED_PROJECT_ROOT] ?? null
        : null;
      const safePreviewArgs: AppleExpoPreviewArgs = previewArgs?.agentCaller
        ? { ...previewArgs, projectRoot: checkedRoot }
        : (previewArgs ?? {});
      const laneKey = previewArgs?.laneId?.trim() || null;
      // Taken before the preview runs: a tunnel stop during it must also stop this call's late publish.
      const tunnelGenAtStart = laneKey ? expoTunnelGeneration(laneKey) : 0;
      const result = await expo().preview(safePreviewArgs);
      args.captureAnalytics?.(result.route === "expo-go" ? "expo_go_preview" : "expo_dev_build_preview");
      // The relay link is published only when a phone preview was asked for,
      // and only for an Expo Go route a phone can open. A plain simulator
      // preview never puts this Metro on the internet.
      if (previewArgs?.physicalPreview !== true) return result;
      // `--phone` always answers whether the phone link exists, so an agent never
      // tells the person to open a preview that was not published.
      const notPublished = (reason: string) => ({ ...result, phonePreview: { ready: false as const, reason } });
      if (result.route !== "expo-go") return notPublished("This app needs a compiled build, which App Store Expo Go cannot open; use daex apple share for the phone.");
      if (!laneKey || !result.metro?.port) return notPublished("No lane-owned Metro server is running for this preview.");
      if (!args.expoTunnelBridge) return notPublished(`${BRAND.NAME}'s relay is not connected on this computer; sign in and turn on Relay.`);
      const expectedPid = result.metro.pid;
      const expectedPort = result.metro.port;
      const compat = await checkExpoGoPhysicalCompatibility({
        projectSdkMajor: result.sdkMajor ?? null,
        projectDir: result.projectDir ?? null,
        forceNeedsDevBuild: false,
      }).catch(() => null);
      // Re-verify the exact Metro server is still alive AND no stop/cleanup ran since the preview started.
      const stillAlive = expoTunnelGeneration(laneKey) === tunnelGenAtStart
        && (expoPreviewService?.status({ laneId: laneKey }).servers.some(
          (server) => server.port === expectedPort && server.pid === expectedPid,
        ) ?? false);
      if (!stillAlive) return notPublished("The preview was stopped before its phone link could be published.");
      const facts = phonePreviewFacts(compat, result.projectDir ?? null, result.sdkMajor ?? null);
      const tunnel = args.expoTunnelBridge.openTunnel({ laneId: laneKey, port: expectedPort, metroPid: expectedPid, ...facts });
      if (!tunnel) return notPublished(`${BRAND.NAME}'s relay is unavailable; sign in and turn on Relay to open this preview on a phone.`);
      ownedExpoTunnelLanes.add(laneKey);
      return { ...result, ...withPhoneLinks(facts), physicalCompat: compat };
    },
    expoPreviewStatus: async (statusArgs?: AppleExpoPreviewStatusArgs) => expoPreviewService?.status(statusArgs ?? {}) ?? { servers: [] },
    expoPreviewStop: async (stopArgs?: AppleExpoPreviewStopArgs) => {
      if (stopArgs?.all) {
        for (const key of new Set([...ownedExpoTunnelLanes, ...expoTunnelGenerationByLane.keys()])) {
          bumpExpoTunnelGeneration(key);
        }
      } else if (stopArgs?.laneId) {
        bumpExpoTunnelGeneration(stopArgs.laneId);
      }
      const stopped = await (expoPreviewService?.stop(stopArgs ?? {}) ?? Promise.resolve({ stopped: [] }));
      if (stopArgs?.all) {
        for (const laneKey of [...ownedExpoTunnelLanes]) {
          args.expoTunnelBridge?.closeLane(laneKey);
          ownedExpoTunnelLanes.delete(laneKey);
        }
      } else if (stopArgs?.laneId && ownedExpoTunnelLanes.has(stopArgs.laneId)) {
        // Only the stopped Metros' link: a preview started while this stop
        // waited keeps the link it published meanwhile.
        // With nothing stopped there is no link of its own to close (an exited
        // Metro's link already closed with it).
        const bridge = args.expoTunnelBridge;
        if (bridge?.closeLaneIfPid) {
          for (const server of stopped.stopped) bridge.closeLaneIfPid(stopArgs.laneId, server.pid);
          if (!bridge.getLaneTunnelTarget?.(stopArgs.laneId)) ownedExpoTunnelLanes.delete(stopArgs.laneId);
        } else {
          bridge?.closeLane(stopArgs.laneId);
          ownedExpoTunnelLanes.delete(stopArgs.laneId);
        }
      } else {
        for (const server of stopped.stopped) {
          if (server.laneId) bumpExpoTunnelGeneration(server.laneId);
          if (server.laneId && ownedExpoTunnelLanes.has(server.laneId)) {
            args.expoTunnelBridge?.closeLane(server.laneId);
            ownedExpoTunnelLanes.delete(server.laneId);
          }
        }
      }
      return stopped;
    },
    expoCheckPhysicalCompat: async (compatArgs?: { laneId?: string | null; projectRoot?: string | null; path?: string | null; projectSdkMajor?: number | null; agentCaller?: boolean; localCaller?: boolean }) => {
      // An agent's root through the folder rule (its lane, or the person's own
      // app folder), never dropped for the lane's: that checked the wrong app.
      const effectiveProjectRoot = compatArgs?.agentCaller
        ? (compatArgs.laneId && compatArgs.projectRoot?.trim() ? await agentCheckedRoot(compatArgs as Record<string, unknown>, compatArgs.laneId) : null)
        : (compatArgs?.projectRoot ?? null);
      const root = await resolveScopedRoot({ laneId: compatArgs?.laneId ?? null, projectRoot: effectiveProjectRoot });
      const projectDir = compatArgs?.path?.trim()
        ? resolvePathWithinRoot(root, compatArgs.path.trim(), { allowMissing: false })
        : root;
      return checkExpoGoPhysicalCompatibility({
        projectSdkMajor: typeof compatArgs?.projectSdkMajor === "number" ? compatArgs.projectSdkMajor : null,
        projectDir,
      });
    },
    expoTunnelStart: async (tunnelArgs?: { laneId?: string | null; port?: number; projectRoot?: string | null; path?: string | null; agentCaller?: boolean; requireRunning?: boolean; metroPid?: number | null }) => {
      const laneKey = tunnelArgs?.laneId?.trim();
      if (!laneKey) {
        throw new Error("expoTunnelStart requires a laneId bound to an active Expo Metro server.");
      }
      if (!args.expoTunnelBridge) {
        throw new Error("Outbound tunnel relay is not connected on this machine.");
      }
      const requestedPort = tunnelArgs?.port !== undefined && tunnelArgs?.port !== null ? Number(tunnelArgs.port) : null;
      if (requestedPort !== null && (!Number.isInteger(requestedPort) || requestedPort < 1 || requestedPort > 65535)) {
        throw new Error("expoTunnelStart requires a valid Metro port (1-65535).");
      }
      const tunnelGen = expoTunnelGeneration(laneKey);
      const cleanupGen = expoLaneCleanupGeneration(laneKey);
      const requestedPath = tunnelArgs?.path?.trim() || null;
      // An agent's root through the same check as `expo preview` (Windows and
      // Linux turn `expo preview --phone` into this): never dropped for the lane's.
      const effectiveProjectRoot = tunnelArgs?.agentCaller
        ? (await agentExpoPreviewRoot(tunnelArgs as Record<string, unknown>, laneKey))[AGENT_CHECKED_PROJECT_ROOT] ?? null
        : (tunnelArgs?.projectRoot ?? null);
      const scopedRoot = await resolveScopedRoot({ laneId: laneKey, projectRoot: effectiveProjectRoot });
      const expectedAppDir = requestedPath
        ? resolvePathWithinRoot(scopedRoot, requestedPath, { allowMissing: false })
        : null;
      const activeServers = expoPreviewService?.status({ laneId: laneKey }).servers ?? [];
      const canonicalPathKey = (dir: string): string => {
        const resolved = (() => {
          try {
            return (fs.realpathSync.native ?? fs.realpathSync)(dir);
          } catch {
            return path.resolve(dir);
          }
        })();
        return process.platform === "win32" || process.platform === "darwin" ? resolved.toLowerCase() : resolved;
      };
      const scopedRootKey = canonicalPathKey(scopedRoot);
      const isInsideCanonicalRoot = (candidateKey: string, rootKey: string): boolean => {
        if (candidateKey === rootKey) return true;
        const prefix = rootKey.endsWith(path.sep) ? rootKey : `${rootKey}${path.sep}`;
        return candidateKey.startsWith(prefix);
      };
      const expectedAppKey = expectedAppDir ? canonicalPathKey(expectedAppDir) : null;
      const matchingPathServers = expectedAppKey
        ? activeServers.filter((server) => canonicalPathKey(server.projectDir) === expectedAppKey)
        : activeServers.filter((server) => isInsideCanonicalRoot(canonicalPathKey(server.projectDir), scopedRootKey));
      /** Set when this call started the Metro: it is stopped again if the tunnel then does not open. */
      let startedHere = false;
      let matched: { projectDir: string; port: number; pid: number; supportsExpoGo?: boolean } | undefined =
        requestedPort !== null
          ? matchingPathServers.find((server) => server.port === requestedPort
            // A pinned Metro (a phone request): a replacement on the same port is not it.
            && (typeof tunnelArgs?.metroPid !== "number" || server.pid === tunnelArgs.metroPid))
          : matchingPathServers.length === 1
            ? matchingPathServers[0]
            : undefined;

      // Cross-platform parity (Windows, Linux, macOS): when no simulator preview
      // started Metro yet for this target app, start a lane-scoped headless Metro
      // server directly so 1-tap Expo Go preview over the relay works on every OS.
      if (!matched && matchingPathServers.length === 0 && tunnelArgs?.requireRunning !== true) {
        if (expoLaneCleanupGeneration(laneKey) !== cleanupGen || expoTunnelGeneration(laneKey) !== tunnelGen) {
          throw new Error("Expo preview tunnel start was cancelled.");
        }
        const started = await expo().startMetroOnly({
          laneId: laneKey,
          port: requestedPort,
          projectRoot: scopedRoot,
          path: expectedAppDir ? path.relative(scopedRoot, expectedAppDir) || null : null,
          shouldCancel: () => expoLaneCleanupGeneration(laneKey) !== cleanupGen,
        });
        matched = {
          projectDir: started.projectDir,
          port: started.port,
          pid: started.pid,
          supportsExpoGo: started.supportsExpoGo,
        };
        startedHere = !started.reused;
      }
      if (!matched) {
        throw new Error(
          requestedPort !== null
            ? `No active lane-owned Expo Metro server is running on port ${requestedPort}. Start Expo preview first (${BRAND.CLI} expo preview) before opening a tunnel.`
            : `No active Expo Metro server is running for this lane. Start Expo preview first (${BRAND.CLI} expo preview).`,
        );
      }
      const matchedServer = matched;
      let compat: Awaited<ReturnType<typeof checkExpoGoPhysicalCompatibility>> | null;
      try {
        compat = await checkExpoGoPhysicalCompatibility({
          projectDir: matched.projectDir,
          forceNeedsDevBuild: matched.supportsExpoGo === false,
        }).catch(() => null);
        if (expoLaneCleanupGeneration(laneKey) !== cleanupGen || expoTunnelGeneration(laneKey) !== tunnelGen) {
          throw new Error("Expo preview tunnel start was cancelled.");
        }
        const stillAlive = expoPreviewService?.status({ laneId: laneKey }).servers.some(
          (server) => server.port === matched.port && server.pid === matched.pid,
        ) ?? false;
        if (!stillAlive) {
          throw new Error("The lane's Expo Metro server stopped before the preview tunnel could open.");
        }
        const tunnel = args.expoTunnelBridge.openTunnel({
          laneId: laneKey,
          port: matched.port,
          metroPid: matched.pid,
          ...phonePreviewFacts(compat, matched.projectDir, null),
        });
        if (!tunnel) {
          throw new Error(`Relay endpoint is unavailable; sign in to ${BRAND.NAME} and enable Relay to open remote Expo Go preview.`);
        }
      } catch (error) {
        // A Metro this call started, alone on the lane, stops with the failed
        // tunnel; a server that was already running is left as it was.
        if (startedHere) {
          await expoPreviewService?.stopServer({ laneId: laneKey, projectDir: matchedServer.projectDir, pid: matchedServer.pid }).catch((stopError: unknown) => {
            args.logger.warn("apple.expo_tunnel_metro_stop_failed", { laneId: laneKey, error: stopError instanceof Error ? stopError.message : String(stopError) });
          });
        }
        throw error;
      }
      ownedExpoTunnelLanes.add(laneKey);
      const links = withPhoneLinks(phonePreviewFacts(compat, matched.projectDir, null));
      return { laneId: laneKey, port: matched.port, ...links, physicalCompat: compat };
    },
    /**
     * The person asked for the lane's running preview on their phone (DAEX
     * Mobile's "Open on this iPhone", the desktop's "Send to my iPhone").
     * Person-only (`APPLE_USER_ONLY_ACTIONS`); it never starts a Metro, and its
     * result never carries the link: the phone fetches that through the
     * controller-only `apple.previewLink` when the person opens it.
     */
    expoSendToPhone: async (sendArgs?: Partial<AppleExpoSendToPhoneArgs>): Promise<AppleExpoSendToPhoneResult> => {
      const laneKey = sendArgs?.laneId?.trim();
      if (!laneKey) throw new Error("Choose a lane.");
      const server = newestExpoServer(expoPreviewService?.status({ laneId: laneKey }).servers ?? []);
      const previewId = server ? expoPreviewId(server) : null;
      const askedFor = sendArgs?.previewId?.trim() || null;
      // The person asked about the preview they saw. A restart since then is a
      // different app, possibly: they look again rather than get it unasked.
      if (!server || (askedFor && askedFor !== previewId)) {
        return phoneSendRefusal(server ? "stopped" : "not-running", previewId);
      }
      // Two taps (phone and desktop, or a double tap) share one publish, so
      // neither gets a link the other just replaced.
      const key = `${laneKey}\u0000${previewId}`;
      const pending = expoPhoneSends.get(key);
      if (pending) return pending;
      // One preview at a time per lane: an older preview's request waits for a
      // newer one's and is then refused as stale, never replacing its link.
      const before = expoPhoneLaneTail.get(laneKey) ?? Promise.resolve();
      const send = before.catch(() => undefined).then(() => publishPreviewToPhone(laneKey, server)).finally(() => {
        if (expoPhoneSends.get(key) === send) expoPhoneSends.delete(key);
        if (expoPhoneLaneTail.get(laneKey) === send) expoPhoneLaneTail.delete(laneKey);
      });
      expoPhoneSends.set(key, send);
      expoPhoneLaneTail.set(laneKey, send);
      return send;
    },
    expoTunnelStop: async (tunnelArgs?: { laneId?: string | null }) => {
      const laneKey = tunnelArgs?.laneId?.trim();
      if (!laneKey) {
        throw new Error("expoTunnelStop requires a laneId.");
      }
      // Always invalidate any in-flight `expoTunnelStart` / `expoPreview` tunnel open
      // for this lane even if no tunnel was registered yet.
      bumpExpoTunnelGeneration(laneKey);
      if (!ownedExpoTunnelLanes.has(laneKey)) {
        return { laneId: laneKey, closed: false };
      }
      const closed = args.expoTunnelBridge?.closeLane(laneKey) ?? false;
      ownedExpoTunnelLanes.delete(laneKey);
      return { laneId: laneKey, closed };
    },

    /* Physical iPhone (`devicectl`): discover, build, install & launch over USB or same Wi-Fi. */
    listPhysicalDevices: async () => discoverPhysicalDevices(),
    runOnPhysicalDevice: async (runArgs?: {
      path?: string | null;
      target?: string | null;
      appPath?: string | null;
      bundleId?: string | null;
      projectRoot?: string | null;
      projectPath?: string | null;
      scheme?: string | null;
      configuration?: string | null;
      teamId?: string | null;
      installOnly?: boolean;
      rememberDevice?: boolean;
      laneId?: string | null;
      agentCaller?: boolean;
    }) => {
      // An agent's root through the folder rule, never dropped for the lane's:
      // that built and installed the lane's app in place of the one asked for.
      const agentRoot = runArgs?.agentCaller && runArgs.laneId && runArgs.projectRoot?.trim()
        ? await agentCheckedRoot(runArgs as Record<string, unknown>, runArgs.laneId)
        : null;
      const effectiveProjectRoot = runArgs?.agentCaller ? agentRoot : (runArgs?.projectRoot ?? null);
      const workspace = await resolveScopedRoot({ laneId: runArgs?.laneId ?? null, projectRoot: effectiveProjectRoot });
      const scopedRoot = runArgs?.path ? appleWorkspacePath(workspace, runArgs.path) : workspace;
      const safeAppPath = runArgs?.appPath?.trim()
        ? resolvePathWithinRoot(scopedRoot, runArgs.appPath.trim(), { allowMissing: false })
        : null;
      const safeProjectPath = runArgs?.projectPath?.trim()
        ? resolvePathWithinRoot(scopedRoot, runArgs.projectPath.trim(), { allowMissing: false })
        : null;
      return runPhysicalDeviceFastPath({
        target: runArgs?.target ?? "my-iphone",
        appPath: safeAppPath,
        bundleId: runArgs?.bundleId ?? null,
        projectRoot: scopedRoot,
        projectPath: safeProjectPath,
        scheme: runArgs?.scheme ?? null,
        configuration: runArgs?.configuration ?? null,
        teamId: runArgs?.teamId ?? null,
        installOnly: runArgs?.installOnly ?? false,
        rememberDevice: runArgs?.rememberDevice,
      }, { signal: disposeController.signal, onBuildWaiting: logXcodeBuildWaiting("iphone", runArgs?.laneId ?? null) });
    },

    /* AppDrop share: unsigned ARM64 .ipa (local Mac or DAEX Cloud) + native AppDrop client (`appDropShareService.ts`). */
    // A caller that still sends `dryRun` to `shareApp` gets the dry run, never a publish.
    shareApp: (shareArgs?: Parameters<typeof appDrop.share>[0] & { dryRun?: boolean }) =>
      shareArgs?.dryRun ? appDrop.dryRun(shareArgs) : appDrop.share(shareArgs),
    /** `daex apple share --dry-run`: what a share would do; reads only, never builds or uploads. */
    shareDryRun: (dryRunArgs?: Parameters<typeof appDrop.dryRun>[0]) => appDrop.dryRun(dryRunArgs),
    shareRevoke: (revokeArgs?: Parameters<typeof appDrop.revoke>[0]) => appDrop.revoke(revokeArgs),
    shareCrashes: (crashArgs?: Parameters<typeof appDrop.crashes>[0]) => appDrop.crashes(crashArgs),
    shareCrashesDownload: (crashArgs?: Parameters<typeof appDrop.crashesDownload>[0]) => appDrop.crashesDownload(crashArgs),
    expoSkillsSync: async (skillsArgs?: AppleExpoSkillsArgs & { agentCaller?: boolean }) => {
      if (!skillsArgs?.agentCaller) return expo().skills(skillsArgs ?? {});
      const explicit = typeof skillsArgs.projectRoot === "string" ? skillsArgs.projectRoot.trim() : "";
      if (!explicit || !path.isAbsolute(explicit)) {
        // No folder, or one relative to the lane: resolved inside the lane's worktree.
        const projectRoot = await resolveAgentProjectRoot(skillsArgs);
        const appPath = skillsArgs.path != null ? appleWorkspacePath(projectRoot, skillsArgs.path) : null;
        return expo().skills({ ...skillsArgs, projectRoot, path: appPath });
      }
      // An agent naming a folder (`daex expo skills <dir>`, `--path`, `--project-root`):
      // its own lane's worktree, or a standalone folder outside this project. Never
      // another lane's worktree or the primary checkout, which belong to other chats.
      const root = await resolveAgentNamedRoot(explicit, skillsArgs.laneId ?? null);
      return expo().skills({ ...skillsArgs, projectRoot: root.path, laneId: root.insideLane ? skillsArgs.laneId ?? null : null });
    },
    scaffoldStarter: async (starterArgs: AppleScaffoldStarterArgs) => {
      const result = await scaffoldStarterForAgent(starterArgs, resolveScopedRoot);
      args.captureAnalytics?.("starter_scaffolded");
      return result;
    },

    /* Tests on the lane's own device, DerivedData in the lane's cache. */
    runTests,

    /* Signed App Store / TestFlight release on this Mac (or a peer Mac via --machine). */
    release: async (releaseArgs: AppleLocalReleaseArgs & { agentCaller?: boolean; localCaller?: boolean } = {}): Promise<AppleLocalReleaseResult> => {
      // A lane-bound agent signs its pinned lane's worktree, or (an agent on
      // this computer) the person's own app folder outside this project, by
      // the same rule as `launch` and `share`. Any other root it named is
      // refused, never swapped for the lane's: the lane's own app would be
      // signed and uploaded in its place.
      let ownFolder: string | null = null;
      if (releaseArgs.agentCaller && releaseArgs.laneId && typeof releaseArgs.projectRoot === "string" && releaseArgs.projectRoot.trim()) {
        const named = releaseArgs.projectRoot.trim();
        if (isNetworkPath(named)) throw new AdeExpectedError(appleNetworkPathRefusal(named), "user");
        const laneRoot = realpathOrSelf(await resolveScopedRoot({ laneId: releaseArgs.laneId }));
        const target = realpathOrSelf(path.isAbsolute(named) ? named : path.resolve(laneRoot, named));
        if (!isPathInside(target, laneRoot) && path.isAbsolute(named) && releaseArgs.localCaller === true) {
          try {
            ownFolder = await agentCheckedRoot(releaseArgs as Record<string, unknown>, releaseArgs.laneId);
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            throw new AdeExpectedError(`Nothing was built or uploaded: ${reason}`, "user");
          }
        } else if (!isPathInside(target, laneRoot)) {
          throw new AdeExpectedError(
            `apple release signs this lane's checkout (${laneRoot}); ${named} is outside it, so nothing was built or uploaded. `
              + `Release that app from its own ${BRAND.NAME} project, or move it into this lane.`,
            "user",
          );
        }
        if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
          throw new AdeExpectedError(`There is no folder ${named} in this lane, so nothing was built or uploaded.`, "user");
        }
        // A folder inside the lane is the app to release: its --path, never dropped for the lane's root.
        if (!ownFolder) {
          const sub = path.relative(laneRoot, target).split(path.sep).join("/");
          if (sub) releaseArgs = { ...releaseArgs, path: releaseArgs.path ? path.posix.join(sub, releaseArgs.path.replace(/\\/g, "/")) : sub };
        }
      }
      // An app's --path never reaches into DAEX's own data, where other lanes nest.
      if (releaseArgs.agentCaller && typeof releaseArgs.path === "string" && entersDaexData(releaseArgs.path)) {
        throw new AdeExpectedError(`--path ${releaseArgs.path} is inside ${BRAND.NAME}'s own data, where other lanes work; nothing was built or uploaded. Name the app's own folder.`, "user");
      }
      const effectiveArgs: AppleLocalReleaseArgs = releaseArgs.agentCaller && releaseArgs.laneId
        ? { ...releaseArgs, projectRoot: ownFolder }
        : releaseArgs;
      return await runAppleLocalRelease(effectiveArgs, {
        logger: args.logger,
        resolveRoot: resolveBuildRoot,
        derivedDataPath: (buildRoot) => path.join(path.dirname(appleLaneDerivedDataPath(buildRoot)), "ReleaseDerivedData"),
        run: (command, commandArgs, options) => run(command, commandArgs, options),
        readCredential: args.readAppStoreConnectCredential ?? (() => ({ state: "missing" })),
        lookupAppRecord: lookupAscAppRecord,
      });
    },

    /* Recording (unit 2C owns the implementation). */
    recordStart,
    recordStop,
    recordList,
    recordDelete,
    recordingsTotalBytes,

    /* Device hub: a booted simulator with no app of its own. */
    openDevice: async (deviceArgs: IosSimulatorOpenDeviceArgs = {}) => {
      const runtime = resolveRuntime(deviceArgs);
      // First ask creates the lane's device. Without this an `open-device` on a
      // fresh lane opened whatever simulator was booted — usually another
      // lane's — which is the exact collision per-lane devices exist to stop.
      const laneDevice = deviceArgs.deviceUdid ? null : await ensureLaneDevice(runtime);
      return darwinHub(deviceArgs).openDevice({
        ...deviceArgs,
        deviceUdid: deviceArgs.deviceUdid ?? laneDevice?.udid ?? null,
      });
    },
    closeDevice: async (deviceArgs: IosSimulatorCloseDeviceArgs = {}) => darwinHub(deviceArgs).closeDevice(deviceArgs),
    getDeviceSession: async (scope: { laneId?: string | null; chatSessionId?: string | null } = {}) => darwinHub(scope).getDeviceSession(),

    /* Device hub: typed device state, in place of a human clicking Settings. */
    getDeviceSettings: async (toolArgs: IosSimulatorDeviceArgs = {}) => darwinHub(toolArgs).getDeviceSettings(toolArgs),
    setAppearance: async (toolArgs: IosSimulatorSetAppearanceArgs) => darwinHub(toolArgs).setAppearance(toolArgs),
    setContentSize: async (toolArgs: IosSimulatorSetContentSizeArgs) => darwinHub(toolArgs).setContentSize(toolArgs),
    setAccessibilityOption: async (toolArgs: IosSimulatorSetAccessibilityArgs) => darwinHub(toolArgs).setAccessibilityOption(toolArgs),
    setLocation: async (toolArgs: IosSimulatorSetLocationArgs) => darwinHub(toolArgs).setLocation(toolArgs),
    clearLocation: async (toolArgs: IosSimulatorDeviceArgs = {}) => darwinHub(toolArgs).clearLocation(toolArgs),
    setPermission: async (toolArgs: IosSimulatorSetPermissionArgs) => darwinHub(toolArgs).setPermission(toolArgs),
    sendPushNotification: async (toolArgs: IosSimulatorPushArgs) => darwinHub(toolArgs).sendPushNotification(toolArgs),
    openUrl: async (toolArgs: IosSimulatorOpenUrlArgs) => {
      const runtime = resolveRuntime(toolArgs);
      const result = await darwinHub(toolArgs).openUrl(toolArgs);
      // `open-url` is an injected input under the auto-record contract: it is
      // how an agent drives a deeplink, and the video has to show it.
      const udid = await resolveControlDeviceUdid(toolArgs.deviceUdid, runtime).catch(() => null);
      webKitWarnings.delete(runtime);
      if (udid && /^https?:/i.test(toolArgs.url)) webKitWarnings.set(runtime, { udid, warning: null, pending: true, openedAtMs: Date.now() });
      if (udid) noteInput(runtime, { udid, kind: "open-url", text: toolArgs.url, source: toolArgs.source, noRecord: toolArgs.noRecord, chatSessionId: toolArgs.chatSessionId });
      return result;
    },
    relaunchApp: async (toolArgs: IosSimulatorRelaunchArgs) => darwinHub(toolArgs).relaunchApp(toolArgs),
    terminateApp: async (toolArgs: IosSimulatorAppLifecycleArgs) => darwinHub(toolArgs).terminateApp(toolArgs),
    uninstallApp: async (toolArgs: IosSimulatorUninstallAppArgs) => darwinHub(toolArgs).uninstallApp(toolArgs),
    setStatusBar: async (toolArgs: IosSimulatorStatusBarArgs) => darwinHub(toolArgs).setStatusBar(toolArgs),
    clearStatusBar: async (toolArgs: IosSimulatorDeviceArgs = {}) => darwinHub(toolArgs).clearStatusBar(toolArgs),
    getAppState: async (toolArgs: IosSimulatorAppLifecycleArgs) => darwinHub(toolArgs).getAppState(toolArgs),
    /**
     * The app in front of the simulator, from the helper's accessibility
     * bridge rather than from what ADE last launched. SpringBoard alone, or a
     * device that has not finished booting, reads as `null`, not as an error:
     * the drawer asks every couple of seconds and an empty home screen is a
     * normal answer.
     *
     * `waitMs` keeps asking (up to 30 s) until an app is in front: an app
     * launched a moment ago is not yet the accessibility tree's frontmost.
     */
    getForegroundApp: async (
      arg: { deviceUdid?: string | null; laneId?: string | null; chatSessionId?: string | null; waitMs?: number | null } = {},
    ): Promise<IosSimulatorForegroundApp> => {
      assertDarwin();
      const udid = await resolveControlDeviceUdid(arg.deviceUdid, resolveRuntime(arg));
      const waitMs = Math.min(Math.max(Number(arg.waitMs) || 0, 0), 30_000);
      const deadline = Date.now() + waitMs;
      for (;;) {
        const app = await readFrontmost(udid);
        if (app || Date.now() >= deadline) return app;
        await delay(Math.min(500, Math.max(0, deadline - Date.now())));
      }
    },

    /*
     * Turns on one of the lane's devices for the agents that share it
     * (advisory: see `device/deviceLease.ts`). One lease per device: the lane's
     * own device, and each extra (`deviceUdid`) on its own, so a build on the
     * iPhone never waits on a screenshot of the iPad beside it.
     */
    deviceLease: async (leaseArgs: {
      laneId?: string | null;
      chatSessionId?: string | null;
      holder?: string | null;
      ttlMs?: number | null;
      waitMs?: number | null;
      deviceUdid?: string | null;
      token?: string | null;
      distinct?: boolean | null;
      /** Set by the RPC server: aborted when the caller's connection closes. */
      connectionSignal?: AbortSignal | null;
    } = {}) => {
      const runtime = resolveRuntime(leaseArgs);
      const target = leaseTarget(runtime, leaseArgs.deviceUdid);
      const holder = leaseArgs.holder?.trim() || leaseArgs.chatSessionId?.trim() || "agent";
      const signal = leaseArgs.connectionSignal instanceof AbortSignal ? leaseArgs.connectionSignal : null;
      const result = await deviceLeases.acquire({
        key: target.key,
        holder,
        chat: leaseArgs.chatSessionId,
        ttlMs: leaseArgs.ttlMs,
        waitMs: leaseArgs.waitMs,
        token: leaseArgs.token,
        distinct: leaseArgs.distinct === true,
        signal,
      });
      if (signal?.aborted && result.acquired && !result.renewed && result.token) {
        // Granted as the caller went away: nobody will ever see this token,
        // so the next in line gets the device now instead of after the TTL.
        deviceLeases.release({ key: target.key, token: result.token });
        return { acquired: false as const, current: null, queued: 0, device: target.device };
      }
      // A new turn, not a renewal or a busy answer: agents taking turns.
      if (result.acquired && !result.renewed) args.captureAnalytics?.("device_leased");
      return { ...result, device: target.device };
    },
    /*
     * The token is the turn: it is released on whichever of this lane's
     * devices holds it, even one that has since left the lane, so a stale
     * `--device` (or none, from an older CLI) never strands a lease.
     */
    deviceLeaseRelease: async (leaseArgs: { laneId?: string | null; chatSessionId?: string | null; token?: string | null; deviceUdid?: string | null } = {}) => {
      const token = leaseArgs.token?.trim();
      if (!token) throw new AdeExpectedError("A lease release needs the token `apple lease` printed: daex apple lease release --token <t>.", "user");
      const runtime = resolveRuntime(leaseArgs);
      const ownKey = appleDeviceLeaseKey(runtime.key, null);
      const key = deviceLeases.keyOfToken(token, (candidate) => candidate === ownKey || candidate.startsWith(`${ownKey}\u0000`));
      if (!key) {
        return {
          released: false,
          device: null,
          reason: "This token holds no lease on this lane's devices. It was released already, it lapsed (a lease lasts its --ttl unless renewed), "
            + "or it is from another lane. Run daex apple lease status to see who has the device.",
        };
      }
      deviceLeases.release({ key, token });
      if (key === ownKey) {
        const own = runtime.key ? laneDevices.get(runtime.key) : null;
        return { released: true, device: { udid: own?.udid ?? null, name: own?.name ?? null, extra: false } };
      }
      const udid = key.slice(ownKey.length + 1);
      const extra = laneDevices.findExtra(runtime.key, udid);
      return { released: true, device: { udid, name: extra?.name ?? null, extra: true } };
    },
    /** The chats holding a device lease now: their "tool in use" marks (`sessionToolUseRecord.ts`). Not an action. */
    deviceLeaseHoldingChats: (): Array<{ chat: string; acquiredAt: string; target: string | null }> =>
      deviceLeases.holdingChats().map(({ chat, acquiredAt, key }) => {
        // A lease key is the lane's key, or the lane's key and an extra device's udid.
        const split = key.indexOf("\u0000");
        const device = split < 0 ? laneDevices.get(key) : laneDevices.findExtra(key.slice(0, split), key.slice(split + 1));
        return { chat, acquiredAt, target: device?.name ?? null };
      }),
    deviceLeaseStatus: async (leaseArgs: { laneId?: string | null; chatSessionId?: string | null; deviceUdid?: string | null } = {}) => {
      const runtime = resolveRuntime(leaseArgs);
      const target = leaseTarget(runtime, leaseArgs.deviceUdid);
      return { ...deviceLeases.status(target.key), device: target.device };
    },

    /*
     * Whether agent input on this lane starts an automatic recording. On by
     * default; `daex apple auto-record off` turns it off for the lane, in the
     * project's KV, so it outlasts a restart. The machine-wide switch is the
     * "Record agent input" setting (Settings ▸ Apple Development).
     */
    installApp,
    windowLayout,
    getAutoRecord: async (recordArgs: { laneId?: string | null; chatSessionId?: string | null } = {}) => {
      const runtime = resolveRuntime(recordArgs);
      return autoRecordState(runtime.key);
    },
    setAutoRecord: async (recordArgs: { laneId?: string | null; chatSessionId?: string | null; enabled?: boolean | null } = {}) => {
      const runtime = resolveRuntime(recordArgs);
      if (!runtime.key) throw new AdeExpectedError("auto-record is a lane setting: run it from a lane worktree, or pass --lane <lane-id>.", "user");
      if (typeof recordArgs.enabled !== "boolean") throw new AdeExpectedError("auto-record needs on or off.", "user");
      if (!args.laneDeviceStore) throw new AdeExpectedError("This runtime has no project database, so it cannot keep a lane setting.", "environment");
      args.laneDeviceStore.setJson(appleAutoRecordKey(runtime.key), { enabled: recordArgs.enabled, at: nowIso() });
      args.logger.info("apple.auto_record_set", { laneId: runtime.key, enabled: recordArgs.enabled });
      return autoRecordState(runtime.key);
    },

    /* Device hub: the app's own log, interleaved with what ADE did. */
    startEventLog: async (logArgs: IosSimulatorStartEventLogArgs) => darwinHub(logArgs).startEventLog(logArgs),
    stopEventLog: async (logArgs: IosSimulatorStopEventLogArgs = {}) => darwinHub(logArgs).stopEventLog(logArgs),
    getEventLog: async (logArgs: IosSimulatorEventLogArgs = {}) => darwinHub(logArgs).getEventLog(logArgs),

    /* Device hub: name an element instead of guessing a pixel. */
    findElement: async (elementArgs: IosSimulatorFindElementArgs) => darwinHub(elementArgs).findElement(elementArgs),
    tapElement: async (elementArgs: IosSimulatorTapElementArgs) => darwinHub(elementArgs).tapElement(elementArgs),
    fillElement: async (elementArgs: IosSimulatorFillElementArgs) => darwinHub(elementArgs).fillElement(elementArgs),
    scrollToElement: async (elementArgs: IosSimulatorScrollToElementArgs) => darwinHub(elementArgs).scrollToElement(elementArgs),
    waitForElement: async (elementArgs: IosSimulatorWaitForElementArgs) => darwinHub(elementArgs).waitForElement(elementArgs),
    assertVisible: async (elementArgs: IosSimulatorAssertVisibleArgs) => darwinHub(elementArgs).assertVisible(elementArgs),

    /* Device hub: a screenshot a reviewer can believe. */
    captureProofBundle: async (proofArgs: IosSimulatorProofBundleArgs = {}) => {
      const runtime = resolveRuntime(proofArgs);
      const bundle = await darwinHub(proofArgs).captureProofBundle(proofArgs);
      // Per the auto-record contract: proof-bundle pins the active recording,
      // or this chat's most recent one, and pinning is what makes it
      // undeletable by any agent. A `proof: false` caller (another machine's
      // `--machine`) files on its own side, so nothing is filed or pinned here.
      if (proofArgs.proof === false) return bundle;
      if (runtime.key) {
        await recordings.pinActiveOrLatest({
          laneId: runtime.key,
          chatSessionId: proofArgs.chatSessionId ?? runtime.activeSession?.chatSessionId ?? null,
        }).catch((error: unknown) => {
          args.logger.debug("apple.proof_pin_failed", {
            laneId: runtime.key,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
      /*
       * File the bundle's own screen as the artifact.
       *
       * `daex apple proof-bundle` is documented as a proof verb — the skill
       * lists it beside `screenshot` under "proof is automatic" — and it filed
       * NOTHING. It wrote a directory and returned. An agent that ran it and
       * reported proof was wrong, and the only reason that was ever noticed is
       * that one went on to `proof attach` the screenshot by hand.
       *
       * The inner screenshot still runs with `proof: false`, so this is the
       * one row for the capture rather than a second one. The bundle's other
       * halves — elements, log, metadata — travel as metadata on it, because
       * the drawer shows a picture and a reviewer opening it wants the path to
       * the rest.
       */
      const proofArtifactId = fileScreenshotAsProof(
        {
          deviceUdid: bundle.deviceUdid,
          filePath: bundle.screenshotPath,
          capturedAt: bundle.capturedAt,
          width: bundle.width,
          height: bundle.height,
        },
        {
          ...proofArgs,
          ...(bundle.caption ? { caption: bundle.caption } : {}),
        },
        runtime,
      );
      return { ...bundle, proofArtifactId };
    },

    getLastSelectedItem: () => lastSelectedItem,
    isBuildPathActive: (candidatePath: string) => activeBuildDataPaths.has(path.resolve(candidatePath)),
    dispose: () => {
      disposed = true;
      activeIosSimulatorStreamTrackers.delete(streamTracker);
      disposeController.abort(makeAbortError("iOS simulator service has been disposed."));
      offWorkCopyDeviceCheck();
      offWorkCopyReleased();
      deviceLeases.dispose();
      maintenance?.stop();
      runtimeManagerInstance?.dispose();
      for (const held of liveTouches.values()) clearTimeout(held.release);
      liveTouches.clear();
      for (const udid of [...socketTouches.keys()]) releaseLiveTouch(udid);
      const cleanupClient = helperClient;
      const helperStaysAlive = Boolean(cleanupClient && helperLeaseHolderCount && helperLeaseHolderCount() > 1);
      const capturesToStop: Array<{ udid: string; profile: "local" | "remote" }> = [];
      for (const runtime of runtimes.values()) {
        abortRuntimeLaunch(runtime, "iOS simulator service has been disposed.");
        runtime.localStreamStopGeneration += 1;
        runtime.remoteStreamStopGeneration += 1;
        if (helperStaysAlive) {
          if (runtime.streamStatus.running && runtime.streamStatus.deviceUdid) {
            capturesToStop.push({ udid: runtime.streamStatus.deviceUdid, profile: "local" });
          }
          if (runtime.remoteStream?.deviceUdid) {
            capturesToStop.push({ udid: runtime.remoteStream.deviceUdid, profile: "remote" });
          }
        }
        runtime.hub?.dispose();
        runtime.hub = null;
        runtime.remoteStream = null;
        setStreamStopped(runtime, null);
        runtime.activeSession = null;
        runtime.activeLaunchId = null;
        runtime.activeLaunchDeviceUdid = null;
      }
      for (const key of [...laneInstallControllers.keys()]) {
        abortLaneInstall(key, "iOS simulator service has been disposed.");
      }
      laneInstallControllers.clear();
      runtimes.clear();
      recordings.dispose({ stopRemote: helperStaysAlive, cleanupTransport: cleanupClient });
      if (helperStaysAlive && cleanupClient && capturesToStop.length > 0) {
        const supportsProfiles = Boolean(cleanupClient.hasCapability?.("streamProfiles"));
        const sent = new Set<string>();
        for (const { udid, profile } of capturesToStop) {
          const dedupeKey = supportsProfiles ? `${udid}:${profile}` : udid;
          if (sent.has(dedupeKey)) continue;
          sent.add(dedupeKey);
          void sendCaptureStopIfUnowned(cleanupClient, udid, profile, undefined, "apple.dispose_capture_stop_failed");
        }
      }
      unsubscribeHelperEvents?.();
      unsubscribeHelperEvents = null;
      helperEventListeners.clear();
      postureListeners.clear();
      if (helperStaysAlive && pendingHelperCleanups > 0) {
        pendingReleaseOnDispose = true;
      } else {
        finalizeHelperRelease();
      }
      launchOwners.clear();
      activeBuildDataPaths.clear();
      toolAvailabilityCache.clear();
      lastScreenshotByUdid.clear();
      if (xcodeMcpBridge) {
        const bridge = xcodeMcpBridge;
        xcodeMcpBridge = null;
        disposeXcodeMcpBridge(bridge, new Error("iOS simulator service disposed."));
      }
      if (expoPreviewService) {
        const preview = expoPreviewService;
        expoPreviewService = null;
        void preview.dispose().catch((error: unknown) => {
          args.logger.warn("apple.expo_dispose_failed", { error: error instanceof Error ? error.message : String(error) });
        });
      }
      // Only tear down lanes owned by THIS project's service — never wipe another
      // project's live Expo tunnels or AppDrop badges on the shared tunnel host.
      for (const laneKey of [...ownedExpoTunnelLanes]) {
        args.expoTunnelBridge?.closeLane(laneKey);
        ownedExpoTunnelLanes.delete(laneKey);
      }
      appDrop.dispose();
    },
  });
  return api;
}
