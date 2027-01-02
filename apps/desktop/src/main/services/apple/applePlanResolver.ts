import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { MachineMemoryStressLevel } from "../../../shared/types/machineStats";
import {
  applyPeerApproval,
  evaluatePeerAutoChecks,
  evaluateSavedPeerPick,
  parseSavedPickAtMs,
  type MachineHealthSnapshot,
  type PeerHealthProbeResult,
} from "../../../shared/machineChecksTrust";
import { captureProblem } from "../../../shared/sentry/capture";
import {
  APPLE_PLAN_CARD_METADATA_KEY,
  APPLE_PLAN_DEFAULT_SPEND_CAP_MIN_PER_DAY,
  APPLE_PLAN_OPTION_QUESTION_ID,
  APPLE_PLAN_REMEMBER_QUESTION_ID,
  APPLE_PLAN_REPLACED,
  APPLE_PLAN_SEVERAL_APPS,
  APPLE_PLAN_SIM_MODEL_QUESTION_ID,
  APPLE_PLAN_WAITING_LINE,
  APPLE_PLAN_SPEND_CONFIRM_QUESTION_ID,
  APPLE_PLAN_SPEND_CONFIRM_VALUE,
  MOBILE_PLAN_SCHEMA_VERSION,
  MOBILE_PLAN_VALIDITY_MS,
  type AppleAppStack,
  type AppleHostReadiness,
  type ApplePlanBuild,
  type ApplePlanCardMetadata,
  type ApplePlanCloudIphoneKindA,
  type ApplePlanCloudIphoneKindB,
  type ApplePlanPeerMac,
  type ApplePlanPhysicalIphone,
  type ApplePlanPrefSlot,
  type ApplePlanPrefSource,
  type ApplePlanRequestArgs,
  type AppleRequesterSurfaceKind,
  type AppleSpendConsentResource,
  type MobilePlan,
  type MobilePlanChosen,
  type MobilePlanFacts,
  type MobilePlanIntent,
  type MobilePlanCheck,
  type MobilePlanOption,
  type ApplePlanOnPhone,
  type MobilePlanStep,
  applePlanHasBlockers,
  applePlanPriceKey,
  APPLE_PLAN_UNPRICED,
} from "../../../shared/applePlan";
import { isPlaceholderBundleId, type AscAppRecordLookup, type AscSigningQuestion } from "../appStoreConnect/ascAppRecordLookup";
import { BRAND } from "../../../shared/brand";
import { looseMachineNameMatches } from "../../../shared/accountDirectory";
import { CLOUD_BUILD_CONFIGURATION } from "../../../shared/cloudPhone";
import { quotePrintedWord } from "../../../shared/shell";
import { AdeExpectedError } from "../../../shared/expectedError";
import { isPathInside } from "../shared/pathCompare";
import { isForeignUncPath } from "../shared/utils";
import {
  DEVICE_PLACE_CLOUD_IPHONE,
  DEVICE_PLACE_CLOUD_MAC,
  DEVICE_PLACE_EXPO_GO,
  DEVICE_PLACE_HERE,
  devicePickPriceHolds,
  machinePlace,
  sameDevicePlace,
  type DevicePickScope,
  type ResolvedDevicePick,
} from "../../../shared/devicePicks";
import type { DevicePickService, WherePlace } from "../devicePicks/devicePickService";
import type { DevicePickTarget } from "../devicePicks/devicePickStore";
import { borrowedCloudNeeds, borrowedCloudOff } from "../devicePicks/devicePlaces";
import { adeCloudComputerOs } from "../adeCloud/cloudComputerRules";
import {
  cardTimeoutMs,
  cardWasDeclined,
  firstAnswer,
  type CardRequestChatInput,
} from "../chat/chatCardRequest";
import { appUsesMetalShaders, detectAppleAppFact, type DynamicExpoConfigIntrospector } from "./applePlanAppDetect";
import { checkExpoGoPhysicalCompatibility } from "../expo/expoGoPhysicalCompat";
import { evaluateCloudPhoneOperationEligibility, type CloudPhoneEligibilityFacts } from "../adeCloud/cloudPhoneEligibility";
import { ENTITLEMENT_WARNING_TEMPLATES } from "./appDropShareProvider";
import { appIconCheck } from "./appleReleasePreflight";
import { readJsonOrNull } from "../expo/expoProjectDetect";
import {
  applicationTargets,
  iosBuildSetting,
  iphoneApplicationTargets,
  literalBundleId,
  literalTeamId,
  readXcodeProject,
  releaseConfiguration,
  type XcodeProjectFile,
} from "./xcodeProjectFile";
import { APPLE_WORKSPACE_ESCAPE_MESSAGE, applePlanWorkspace, appleWorkspacePath, isNetworkPath, resolveAppleNamedFolder } from "./appleWorkspace";
import type { ApplePlanPrefsStore } from "./applePlanPrefs";
import {
  buildApplePlanSimulatorModel,
  cardSimulatorModel,
  newLaneSimulatorOptionIds,
  saveSimulatorModelPick,
  simulatorModelQuestion,
  type AppleSimulatorModels,
} from "./applePlanSimulatorLine";
import { EXPO_NODE_REQUIREMENT } from "../expo/expoNodeRuntime";

const execFileAsync = promisify(execFile);

const DEFAULT_SNAPSHOT_FRESH_MS = 30_000;
const DEFAULT_SNAPSHOT_MAX_STALE_MS = 5 * 60_000;

export type RawPeerMacFact = {
  machineKey: string;
  name: string;
  online: boolean;
  isCloudMac?: boolean;
  sleeping?: boolean;
  holdsLaneSim?: boolean;
  hasWarmWorkCopy?: boolean;
  hasWarmDerivedData?: boolean;
  xcodeVersion?: string | null;
  sameLan?: boolean;
  modelName?: string | null;
  pluggedInDesktop?: boolean;
  daexVersion?: string | null;
  ratePerMin?: number | null;
  billingNote?: string | null;
  /** True ONLY when Cloud verification succeeded and proved this peer is a non-Cloud local Mac. */
  verifiedOwn?: boolean;
  /** False when the account settings cache has not hydrated yet (fail-closed: never defaults ON). */
  checksLoaded?: boolean;
  /** Automatic simulator checks require an explicit opt-in. */
  checksAllowed?: boolean;
  /** True when the user explicitly saved `machine.checks-allowed.<key>`. */
  checksAllowedExplicit?: boolean;
  /** Timestamp (ms) of the stored `machine.checks-allowed.<key>` row, when explicit. */
  checksUpdatedAtMs?: number | null;
  /** Compact live load snapshot read from this peer's brain (`machine.health`), when available. */
  health?: MachineHealthSnapshot | null;
  /** Discriminated live health probe outcome distinguishing older peers (`unsupported`) from failed probes (`unavailable`). */
  healthProbe?: PeerHealthProbeResult | null;
};

export type RawHostProbeResult = {
  platform: "darwin" | "win32" | "linux" | "unknown";
  readiness: AppleHostReadiness;
  isCloudHost?: boolean;
  asleepCloudLinux?: boolean;
  machineKey?: string | null;
  machineName?: string | null;
  xcodeVersion?: string | null;
  iosSdkVersion?: string | null;
  /** Whether `xcrun --sdk iphoneos metal --version` succeeded on this Mac (null/undefined when unknown). */
  metalToolchainAvailable?: boolean | null;
  hasLaneSimulator?: boolean;
  laneSimulatorUdid?: string | null;
  detail?: string | null;
};

export type RawCloudIphoneFact = {
  available: boolean;
  kindA: ApplePlanCloudIphoneKindA;
  kindB: ApplePlanCloudIphoneKindB;
  ratePerMin: number | null;
  rateLabel: string | null;
  creditsLeft: number | null;
  planRulesId: "free" | "paid" | null;
  slotHolder: {
    chatSessionId: string | null;
    machineName: string | null;
    active: boolean;
  } | null;
  humanHoldActive: boolean;
  eligibility?: CloudPhoneEligibilityFacts;
  supportsTests?: boolean;
  usedMinutesToday?: number | null;
  reason: string | null;
};

export type RawCloudMacFact = NonNullable<MobilePlanFacts["cloudMac"]>;

export type RawAscFact = {
  connected: boolean;
  offHere?: boolean;
  teamCount?: number;
  boundTeamId?: string | null;
  boundTeamName?: string | null;
  defaultTeamId?: string | null;
  defaultTeamName?: string | null;
  role?: string | null;
  storage?: MobilePlanFacts["asc"]["storage"];
  cloudAllowed?: boolean;
  allowLocalAscLogin?: boolean;
  teams?: Array<{ id: string; name: string | null }>;
};

type PhysicalSnapshot = Pick<MobilePlanFacts["physicalIphone"], "devices" | "hint"> & { preferredUdid?: string | null };
export type PhysicalIphoneProbe = () => Promise<ApplePlanPhysicalIphone[] | PhysicalSnapshot>;

export type ApplePlanResolverDeps = {
  projectId: string;
  projectRoot: string | null;
  resolveLaneRoot?: (laneId: string) => Promise<string | null>;
  prefs: ApplePlanPrefsStore;
  probeHost?: (input: { laneId: string | null; minXcodeVersion: string | null }) => Promise<RawHostProbeResult>;
  probeFleet?: (input: { laneId: string | null; projectRoot: string | null }) => Promise<RawPeerMacFact[]>;
  /** Refreshes volatile trust settings and live health on cached peer Mac snapshots so plans never auto-run on stale data. */
  refreshPeerTrustAndHealth?: (peers: readonly RawPeerMacFact[]) => Promise<RawPeerMacFact[]>;
  probeCloudIphone?: (input: { chatSessionId: string | null; laneId?: string | null }) => Promise<RawCloudIphoneFact>;
  /** The cloud Mac this chat can borrow, or null when none is on offer. */
  probeCloudMac?: (input: { chatSessionId: string | null }) => Promise<RawCloudMacFact | null>;
  /** O(1) live human-hold check run outside cache so a human hold is never stale. */
  hasHumanCloudPhoneHold?: (input: { chatSessionId: string | null; laneId: string | null }) => boolean;
  probeAsc?: (input: { projectId: string; projectRoot: string | null }) => Promise<RawAscFact>;
  probePhysicalIphones?: PhysicalIphoneProbe;
  getAccountId?: () => string | null;
  checkExpoGo?: typeof checkExpoGoPhysicalCompatibility;
  /**
   * Where the person said iPhone work runs, and how to ask them. A preview or
   * a test follows it and asks through it, so both share one card and one
   * pick with everything else that uses an iPhone.
   */
  where?: Pick<DevicePickService, "resolve" | "ask" | "noteUse" | "isAutomationRun" | "waitForRoom" | "peerWaitGeneration" | "getHoldState"> & {
    /** Personal machines the person approved in the root conversation. */
    approvedPeers?: (target: DevicePickTarget) => ResolvedDevicePick[];
    /** Previously used free peer, for load-only waits. Never grants permission. */
    lastAutomaticPeer?: DevicePickService["resolve"];
  } | null;
  requestChatInput?: CardRequestChatInput | null;
  /** Tells the chat's agent something in DAEX's words (a pick made after it moved on). */
  tellAgent?: ((chatSessionId: string, text: string) => Promise<void>) | null;
  /**
   * Writes an already-answered card into the chat: the one-line receipt a
   * remembered choice leaves ("Opening on Mac Studio · Change"). Nothing waits on it.
   */
  recordChoiceReceipt?: ((chatSessionId: string, receipt: {
    title: string;
    providerMetadata: Record<string, unknown>;
    questions: NonNullable<Parameters<CardRequestChatInput>[0]["questions"]>;
    answers: Record<string, string[]>;
  }) => Promise<void> | void) | null;
  /** Ship plans: is there an App Store Connect app for this bundle ID (read-only)? */
  lookupAscAppRecord?: ((input: { bundleId: string; teamId: string | null } & AscSigningQuestion) => Promise<AscAppRecordLookup>) | null;
  /** This machine's memory stress. A free local run is picked without a card only when it is "ok". */
  readMemoryStress?: (() => Promise<MachineMemoryStressLevel | null>) | null;
  /** This computer's Expo CLI sign-in; null when it can't be told. */
  readExpoAccount?: (() => { signedIn: boolean; username: string | null } | null) | null;
  /**
   * This Mac's installed simulator runtimes (with the models each runs) and
   * the model this project's last lane device was made from, read for the
   * plan's lane (never a guessed one). Null when it can't be read (not a Mac,
   * no Xcode): the card then has no simulator line.
   */
  readSimulatorModels?: ((laneId: string) => Promise<AppleSimulatorModels | null>) | null;
  /** Live read of this project's last-used simulator model, outside the runtime cache. */
  readLastSimulatorModel?: (() => string | null) | null;
  introspectDynamicConfig?: DynamicExpoConfigIntrospector;
  snapshotFreshMs?: number;
  snapshotMaxStaleMs?: number;
  now?: () => Date;
};

/* ───────────────────────── Pure Version & Ranking Helpers ───────────────────────── */

function parseVersionTuple(value: string | null | undefined): number[] {
  if (!value) return [];
  const matches = value.match(/\d+/g);
  if (!matches) return [];
  return matches.slice(0, 4).map((part) => Number.parseInt(part, 10) || 0);
}

export function compareVersionStrings(a: string | null | undefined, b: string | null | undefined): number {
  const ta = parseVersionTuple(a);
  const tb = parseVersionTuple(b);
  const len = Math.max(ta.length, tb.length);
  for (let i = 0; i < len; i += 1) {
    const va = ta[i] ?? 0;
    const vb = tb[i] ?? 0;
    if (va !== vb) return va - vb;
  }
  return 0;
}

export function isPluggedInDesktopMac(nameOrModel: string | null | undefined): boolean {
  if (!nameOrModel) return false;
  return /\b(mac\s*studio|mac\s*pro|mac\s*mini|imac)\b/i.test(nameOrModel);
}

/**
 * Ranks peer Macs deterministically:
 *   1. Already holds this lane's simulator (+1000)
 *   2. Warm work copy (+300) / warm DerivedData (+200)
 *   3. Xcode meets project requirement (+150)
 *   4. Same LAN (+80)
 *   5. Plugged-in desktop (Mac Studio / iMac / Mac Pro / Mac mini) over MacBook (+40)
 *   6. Newer DAEX version tie-break
 * Personal asleep Macs are marked offline (`asleepPersonalMac: true, wakeable: false`).
 * Cloud Macs are marked wakeable (`wakeable: true`) with an explicit billing note.
 */
export function rankPeerMacs(
  rawPeers: readonly RawPeerMacFact[],
  minXcodeVersion: string | null,
): ApplePlanPeerMac[] {
  const ranked = rawPeers.map((peer): ApplePlanPeerMac => {
    const isCloudMac = peer.isCloudMac === true;
    const sleeping = peer.sleeping === true || (!peer.online && isCloudMac);
    const asleepPersonalMac = !peer.online && !isCloudMac;
    const wakeable = isCloudMac && sleeping;
    const pluggedInDesktop = typeof peer.pluggedInDesktop === "boolean"
      ? peer.pluggedInDesktop
      : isPluggedInDesktopMac(peer.modelName ?? peer.name);
    const xcodeMeetsProject = !minXcodeVersion
      ? Boolean(peer.xcodeVersion)
      : Boolean(peer.xcodeVersion && compareVersionStrings(peer.xcodeVersion, minXcodeVersion) >= 0);

    let score = 0;
    if (peer.online && !isCloudMac) score += 2_000;
    else if (peer.online && isCloudMac) score += 500;
    else if (wakeable) score += 100;

    if (peer.holdsLaneSim) score += 1_000;
    if (peer.hasWarmWorkCopy) score += 300;
    if (peer.hasWarmDerivedData) score += 200;
    if (xcodeMeetsProject) score += 150;
    if (peer.sameLan) score += 80;
    if (pluggedInDesktop) score += 40;

    const rateNote = peer.billingNote
      ?? (isCloudMac
        ? typeof peer.ratePerMin === "number" && Number.isFinite(peer.ratePerMin)
          ? `Uses ${peer.ratePerMin} credits/min while running`
          : `Uses ${BRAND.CLOUD_NAME} credits while running`
        : null);

    return {
      machineKey: peer.machineKey,
      name: peer.name,
      online: peer.online,
      isCloudMac,
      wakeable,
      sleeping,
      asleepPersonalMac,
      holdsLaneSim: peer.holdsLaneSim === true,
      hasWarmWorkCopy: peer.hasWarmWorkCopy === true,
      hasWarmDerivedData: peer.hasWarmDerivedData === true,
      xcodeVersion: peer.xcodeVersion ?? null,
      xcodeMeetsProject,
      sameLan: peer.sameLan === true,
      pluggedInDesktop,
      daexVersion: peer.daexVersion ?? null,
      ratePerMin: typeof peer.ratePerMin === "number" && Number.isFinite(peer.ratePerMin) ? peer.ratePerMin : null,
      billingNote: rateNote,
      rankScore: score,
      verifiedOwn: peer.verifiedOwn === true && !isCloudMac,
      ...(typeof peer.checksLoaded === "boolean" && !isCloudMac ? { checksLoaded: peer.checksLoaded } : {}),
      ...(typeof peer.checksAllowed === "boolean" && !isCloudMac ? { checksAllowed: peer.checksAllowed } : {}),
      ...(peer.checksAllowedExplicit === true && !isCloudMac ? { checksAllowedExplicit: true } : {}),
      ...(peer.checksUpdatedAtMs !== undefined && !isCloudMac ? { checksUpdatedAtMs: peer.checksUpdatedAtMs } : {}),
      ...(peer.health !== undefined && !isCloudMac ? { health: peer.health } : {}),
      ...(peer.healthProbe !== undefined && !isCloudMac ? { healthProbe: peer.healthProbe } : {}),
    };
  });

  ranked.sort((a, b) => {
    if (b.rankScore !== a.rankScore) return b.rankScore - a.rankScore;
    const verCmp = compareVersionStrings(b.daexVersion, a.daexVersion);
    if (verCmp !== 0) return verCmp;
    return a.machineKey.localeCompare(b.machineKey);
  });

  return ranked;
}

/* ───────────────────────── Host Readiness Probe (Local) ───────────────────────── */

async function runQuick(cmd: string, args: string[], timeoutMs = 4_000): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      timeout: timeoutMs,
      maxBuffer: 512 * 1024,
      windowsHide: true,
    });
    return { ok: true, stdout: stdout ?? "", stderr: stderr ?? "" };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: typeof err.stdout === "string" ? err.stdout : "",
      stderr: typeof err.stderr === "string" ? err.stderr : (err.message ?? ""),
    };
  }
}

const MISSING_METAL_TOOLCHAIN_DETAIL = "This project compiles .metal shaders, but the Xcode Metal Toolchain component is not installed on this Mac. Run `xcodebuild -downloadComponent MetalToolchain`.";

export function classifyMacReadiness(input: {
  developerDir: string | null;
  xcodeVersion: string | null;
  xcodeStderr: string;
  firstLaunchOk: boolean;
  iosRuntimeCount: number;
  minXcodeVersion: string | null;
  isCloudMac?: boolean;
  needsMetalToolchain?: boolean;
  metalToolchainAvailable?: boolean | null;
}): { readiness: AppleHostReadiness; detail: string | null } {
  const combinedErr = input.xcodeStderr.toLowerCase();
  if (/license|agreeing to the xcode/.test(combinedErr)) {
    return {
      readiness: "license-unaccepted",
      detail: "Xcode's license has not been accepted on this Mac yet. Run `sudo xcodebuild -license accept`.",
    };
  }
  if (!input.developerDir || /commandlinetools/i.test(input.developerDir) || /command line tools/i.test(combinedErr)) {
    return {
      readiness: "xcode-select->CLT",
      detail: "Xcode Command Line Tools are selected instead of full Xcode. Run `sudo xcode-select -s /Applications/Xcode.app/Contents/Developer`.",
    };
  }
  if (!input.xcodeVersion) {
    return {
      readiness: "xcode-select->CLT",
      detail: "Full Xcode is not installed or selected on this Mac.",
    };
  }
  if (input.minXcodeVersion && compareVersionStrings(input.xcodeVersion, input.minXcodeVersion) < 0) {
    return {
      readiness: "xcode-too-old",
      detail: `This project requires Xcode ${input.minXcodeVersion}+, but this Mac has Xcode ${input.xcodeVersion}.`,
    };
  }
  if (!input.firstLaunchOk) {
    return {
      readiness: "first-launch-needed",
      detail: "Xcode needs its one-time first-launch setup (`sudo xcodebuild -runFirstLaunch`).",
    };
  }
  if (input.iosRuntimeCount <= 0) {
    return {
      readiness: "no-runtime",
      detail: "Xcode is installed, but no iOS Simulator runtime is downloaded yet.",
    };
  }
  if (input.needsMetalToolchain && input.metalToolchainAvailable === false) {
    return {
      readiness: "first-launch-needed",
      detail: MISSING_METAL_TOOLCHAIN_DETAIL,
    };
  }
  return {
    readiness: input.isCloudMac ? "cloud-mac" : "ready",
    detail: null,
  };
}

/** A host name without its network suffix: "Mac.lan" -> "Mac". */
function tidyHostName(name: string): string {
  return name.trim().replace(/\.(?:local|lan|home|localdomain|internal)$/i, "");
}

export async function defaultProbeHost(input: {
  minXcodeVersion: string | null;
  needsMetalToolchain?: boolean;
}): Promise<RawHostProbeResult> {
  const platform = process.platform === "darwin"
    ? "darwin"
    : process.platform === "win32"
      ? "win32"
      : process.platform === "linux"
        ? "linux"
        : "unknown";
  const isCloudHost = adeCloudComputerOs() !== null;
  const machineName = tidyHostName(os.hostname()) || null;

  if (platform === "win32") {
    return {
      platform,
      readiness: "windows",
      isCloudHost,
      machineName,
      detail: "Windows cannot run the iOS Simulator locally.",
    };
  }
  if (platform !== "darwin") {
    return {
      platform,
      readiness: isCloudHost ? "cloud-linux" : "linux",
      isCloudHost,
      machineName,
      detail: "Linux cannot run the iOS Simulator locally.",
    };
  }

  const [computerNameRes, devDirRes, verRes, sdkRes, runtimesRes, metalRes] = await Promise.all([
    runQuick("scutil", ["--get", "ComputerName"], 2_000),
    runQuick("xcode-select", ["-p"]),
    runQuick("xcodebuild", ["-version"]),
    runQuick("xcrun", ["--sdk", "iphoneos", "--show-sdk-version"]),
    runQuick("xcrun", ["simctl", "list", "runtimes", "-j"]),
    runQuick("xcrun", ["--sdk", "iphoneos", "metal", "--version"]),
  ]);

  const developerDir = devDirRes.ok ? devDirRes.stdout.trim() : null;
  const verMatch = /Xcode\s+(\d+(?:\.\d+){0,2})/i.exec(verRes.stdout);
  const xcodeVersion = verMatch ? verMatch[1]! : null;
  let iosRuntimeCount = 0;
  const iosSdkVersion = sdkRes.ok ? sdkRes.stdout.trim() || null : null;
  const metalOutput = `${metalRes.stdout}\n${metalRes.stderr}`;
  const metalToolchainAvailable: boolean | null = metalRes.ok
    ? true
    : /missing\s+metal\s+toolchain|MetalToolchain|unable to find utility\s+["']?metal["']?|cannot execute tool\s+['"]?metal['"]?/i.test(metalOutput)
      ? false
      : null;
  if (runtimesRes.ok) {
    try {
      const parsed = JSON.parse(runtimesRes.stdout) as { runtimes?: Array<{ isAvailable?: boolean; platform?: string; name?: string; version?: string }> };
      for (const rt of parsed.runtimes ?? []) {
        const isIos = rt.platform === "iOS" || /^iOS\b/i.test(rt.name ?? "");
        if (rt.isAvailable !== false && isIos) {
          iosRuntimeCount += 1;
        }
      }
    } catch {
      iosRuntimeCount = 0;
    }
  }

  const classified = classifyMacReadiness({
    developerDir,
    xcodeVersion,
    // -checkFirstLaunchStatus can fail for optional components even when
    // the SDK and simctl both work. Use the tools the simulator actually uses.
    xcodeStderr: [verRes, sdkRes, runtimesRes].filter((r) => !r.ok).map((r) => r.stderr).join("\n"),
    firstLaunchOk: Boolean(iosSdkVersion) && runtimesRes.ok,
    iosRuntimeCount,
    minXcodeVersion: input.minXcodeVersion,
    isCloudMac: isCloudHost,
    needsMetalToolchain: input.needsMetalToolchain,
    metalToolchainAvailable,
  });

  return {
    platform: "darwin",
    readiness: classified.readiness,
    isCloudHost,
    // The name the person gave this Mac ("Sam's MacBook Air"), not "Mac.lan".
    machineName: (computerNameRes.ok ? computerNameRes.stdout.trim() : "") || machineName,
    xcodeVersion,
    iosSdkVersion,
    metalToolchainAvailable,
    detail: classified.detail,
  };
}

/* ───────────────────────── Pure Deterministic Plan Hash ───────────────────────── */

export function computeMobilePlanId(intent: MobilePlanIntent, facts: MobilePlanFacts, options: readonly MobilePlanOption[] = []): string {
  // Exclude volatile cache ages so identical facts produce identical plan IDs.
  const canonical = {
    routes: options.map((option) => [option.id, option.steps.map((step) => step.argv)]),
    v: MOBILE_PLAN_SCHEMA_VERSION,
    intent,
    host: { ...facts.host, ageMs: undefined, stale: undefined },
    surface: { kind: facts.surface.kind, interactive: facts.surface.interactive },
    peers: facts.fleet.peers.map((p) => ({
      k: p.machineKey,
      n: p.name,
      o: p.online,
      c: p.isCloudMac,
      w: p.wakeable,
      s: p.holdsLaneSim,
      r: p.rankScore,
      rpm: p.ratePerMin,
    })),
    cloudIphone: {
      available: facts.cloudIphone.available,
      kindA: facts.cloudIphone.kindA,
      kindB: facts.cloudIphone.kindB,
      ratePerMin: facts.cloudIphone.ratePerMin,
      planRulesId: facts.cloudIphone.planRulesId,
      humanHoldActive: facts.cloudIphone.humanHoldActive,
      slotHolder: facts.cloudIphone.slotHolder?.chatSessionId ?? null,
    },
    app: {
      root: facts.app.root,
      stack: facts.app.stack,
      targets: facts.app.platformTargets,
      bundleId: facts.app.bundleIdentifier,
      dynamicConfigState: facts.app.dynamicConfigState,
      capabilities: facts.app.capabilities,
      sdk: facts.app.expoSdkMajor,
      physical: facts.app.expoGoPhysical,
      tests: facts.app.hasXCTestTarget,
      minXcode: facts.app.minXcodeVersion,
      candidates: facts.app.candidateTargets.map((c) => c.path),
      release: facts.app.release ?? null,
    },
    asc: facts.asc,
    prefs: facts.preferences.resolved,
    physicalIphone: {
      available: facts.physicalIphone.available,
      devices: facts.physicalIphone.devices,
      savedUdid: facts.physicalIphone.savedUdid,
    },
    spendConsent: {
      active: facts.spendConsent.active,
      resource: facts.spendConsent.resource,
      withinCap: facts.spendConsent.withinCap,
      expired: facts.spendConsent.expired,
    },
  };
  const digest = createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 16);
  return `ap_${digest}`;
}

/* ───────────────────────── Pure Resolver Core ───────────────────────── */

function capabilityCaveats(app: MobilePlanFacts["app"]): string[] {
  const out: string[] = [];
  if (app.capabilities.iap) out.push("Includes In-App Purchases (StoreKit) — verify products in App Store Connect.");
  if (app.capabilities.push) out.push("Includes Push Notifications — confirm APNs capability on the bundle ID.");
  if (app.capabilities.widgets) out.push("Includes Home/Lock Screen Widgets — verify widget extension bundle ID and App Groups.");
  if (app.capabilities.appGroups) out.push("Uses App Groups — verify shared group identifiers in Apple Developer Portal.");
  if (app.capabilities.icloud) out.push("Uses iCloud — verify CloudKit containers before releasing.");
  if (app.dynamicConfigState === "unknown") {
    out.push("Dynamic app.config could not be verified. Confirm the bundle ID and native plugins before building.");
  }
  return out;
}

/** The app's folder name, never its bundle id: what a person calls it. */
function appDisplayName(app: MobilePlanFacts["app"]): string {
  const base = app.root ? path.basename(app.root) : "";
  return base && base !== "." ? base : "your app";
}

const SHARED_FOLDER_NAME = /^(?:ios|iphone|apple|app|apps|client|mobile|native|packages|projects|src|xcode)$/i;

/**
 * The app a card's title names: its folder, with its parents while that name
 * could be another app's too (`customer/ios`, not `ios`), up to the lane's root
 * (null for a folder outside the lane).
 */
function appTitleName(appRoot: string, laneRoot: string | null): string | undefined {
  const parts: string[] = [];
  for (let dir = appRoot; dir !== laneRoot && dir !== path.dirname(dir); dir = path.dirname(dir)) {
    parts.unshift(path.basename(dir));
    if (!SHARED_FOLDER_NAME.test(parts[0]!)) break;
  }
  return parts.join("/") || undefined;
}

function pathFlags(appPath: string | null | undefined): string[] {
  return appPath && appPath.trim() ? ["--path", appPath.trim()] : [];
}

function nativeProjectRootFlags(appRoot: string | null | undefined, explicitSubpath: string | null | undefined): string[] {
  if (!explicitSubpath || !explicitSubpath.trim()) return [];
  const root = appRoot?.trim();
  return root ? ["--project-root", root] : [];
}

function localTestProjectFlags(app: MobilePlanFacts["app"], effectiveProjectRoot?: string | null): string[] {
  const rel = app.xcodeProjectPath?.trim();
  if (!rel || path.isAbsolute(rel) || !/\.(?:xcodeproj|xcworkspace)$/u.test(rel)) return [];
  if (rel.split(/[\\/]/).includes("..")) return [];
  let projectArg = rel;
  if (app.root) {
    const resolved = path.resolve(app.root, rel);
    if (!isPathInside(resolved, app.root)) return [];
    const baseRoot = effectiveProjectRoot?.trim();
    if (baseRoot && path.resolve(baseRoot) !== path.resolve(app.root)) {
      if (!isPathInside(resolved, baseRoot)) return [];
      const fromBase = path.relative(baseRoot, resolved).split(path.sep).join("/");
      if (!fromBase || path.isAbsolute(fromBase) || fromBase.split("/").includes("..")) return [];
      projectArg = fromBase;
    }
  }
  const flags = ["--project", projectArg];
  const scheme = app.xcodeScheme?.trim();
  if (scheme) flags.push("--scheme", scheme);
  return flags;
}

function isPhoneReady(device: ApplePlanPhysicalIphone): boolean {
  return device.paired && device.developerModeEnabled !== false && device.transport !== "unknown"
    && (device.readiness ?? "ready") === "ready";
}

function isLocalMacReady(readiness: AppleHostReadiness): boolean {
  return readiness === "ready" || readiness === "cloud-mac";
}

/* The card's words, one place: each option's line, its "?" and its setup. */

/** "your Mac Studio": a card may be read on another computer or the phone, so never "this Mac". */
function macPlace(name: string): string {
  return `your ${name}`;
}

/** The computer the plan runs on, by its name. */
function hostPlace(host: MobilePlanFacts["host"]): string {
  return host.machineName ? macPlace(host.machineName) : host.platform === "darwin" ? "your Mac" : "your computer";
}

function capitalized(text: string): string {
  return text ? text[0]!.toUpperCase() + text.slice(1) : text;
}

/** One line on what a Mac does; the first one on the card says it in full. */
function macSubtitle(intent: MobilePlanIntent, lead: boolean): string {
  if (intent === "test") return "Runs the tests, results here.";
  return lead ? "iPhone simulator, live here." : "Runs an iPhone simulator.";
}

function macNeeds(intent: MobilePlanIntent, place: string, local: boolean): string[] | undefined {
  if (intent === "test") return undefined;
  return [
    "Streams here so you can tap around.",
    local ? "Nothing to install." : `Just keep ${place} on.`,
  ];
}

/** Roughly how long a Mac on the network takes, from what it already has. */
function peerEta(peer: ApplePlanPeerMac, intent: MobilePlanIntent = "preview"): string {
  if (peer.isCloudMac) return peer.sleeping ? "5–10 min" : "3–5 min";
  if (intent === "test") return "2–4 min";
  if (peer.holdsLaneSim) return "Ready now";
  return peer.hasWarmWorkCopy || peer.hasWarmDerivedData ? "About 1 min" : "2–4 min";
}

/** Why a Mac on the account can't take this right now, and how to fix it. Null when it can. */
function peerUnavailable(peer: ApplePlanPeerMac): { unavailable: string; setup: string[] } | null {
  const place = `your ${peer.name}`;
  if (!peer.online) {
    return peer.sleeping || peer.asleepPersonalMac
      ? { unavailable: "Asleep", setup: [`Wake ${place}: press any key.`, `Keep ${BRAND.NAME} open on it.`, "Then ask me again."] }
      : { unavailable: "Offline", setup: [`Turn on ${place}.`, `Open ${BRAND.NAME} on it.`, "Then ask me again."] };
  }
  if (peer.xcodeVersion && !peer.xcodeMeetsProject) {
    return { unavailable: "Needs a newer Xcode", setup: [`Update Xcode on ${place}.`, "Open it once to finish setup.", "Then ask me again."] };
  }
  return null;
}

function cloudRate(cloud: MobilePlanFacts["cloudIphone"]): number | null {
  return typeof cloud.ratePerMin === "number" && Number.isFinite(cloud.ratePerMin) ? cloud.ratePerMin : null;
}

/** The cloud iPhone's "?": what it costs, and that it stops by itself. */
function cloudIphoneNeeds(cloud: MobilePlanFacts["cloudIphone"], eligibility?: CloudPhoneEligibilityFacts): string[] {
  // A running phone reports its own idle time; the next one's depends on where it starts.
  const idleMinutes = eligibility?.activeSession ? Math.max(1, Math.round(eligibility.activeSession.idleSeconds / 60)) : null;
  const perMin = cloudRate(cloud);
  const tenMinMax = perMin != null ? Math.ceil(Number((perMin * 10).toFixed(6))) : null;
  return [
    ...(perMin != null && tenMinMax != null
      ? [`Up to ${perMin} credits a minute, only while it runs.`, `10 minutes is at most ${tenMinMax} credits.`]
      : ["Charged by the minute, only while it runs."]),
    idleMinutes ? `Stops after ${idleMinutes} idle minutes.` : "Stops by itself when idle.",
    "Your agent stops it when it’s done.",
  ];
}

/** Why the cloud iPhone can't take this right now, in a word or two, and what to do. */
function cloudIphoneUnavailable(
  reason: "unavailable" | "out_of_credits" | "busy" | "human_hold" | "unknown_plan",
): { unavailable: string; setup: string[] } {
  switch (reason) {
    case "out_of_credits":
      return { unavailable: "Out of credits", setup: ["Add credits in Settings.", "Then ask me again."] };
    case "busy":
    case "human_hold":
      return { unavailable: "In use", setup: ["Someone is using it right now.", "Try again when they’re done."] };
    default:
      return { unavailable: "Not available right now", setup: [`Sign in to ${BRAND.CLOUD_NAME} in Settings.`, "Then ask me again."] };
  }
}

/**
 * A phone's name, told apart from another with the same name by its model.
 * Never its id or OS build: the person doesn't know those.
 */
function phoneName(device: ApplePlanPhysicalIphone, all: readonly ApplePlanPhysicalIphone[]): string {
  const sameName = all.filter((other) => other.name === device.name);
  if (sameName.length < 2) return device.name;
  const base = device.model ? `${device.name} (${device.model})` : device.name;
  // Same name and model too: by how it's connected, else by its place in the list.
  const twins = sameName.filter((other) => (other.model ?? null) === (device.model ?? null));
  if (twins.length < 2) return base;
  const transport = { usb: "cable", wifi: "Wi‑Fi", unknown: null }[device.transport];
  if (transport && twins.filter((other) => other.transport === device.transport).length === 1) return `${base}, ${transport}`;
  return `${base} ${twins.indexOf(device) + 1}`;
}

// Every line here fits one line on a phone and on desktop: short, never wrapped.
const physicalIphoneSubtitle = (mac: string) => `Installs from ${mac}.`;
const physicalIphoneNeeds = (mac: string) => [
  `${capitalized(mac)} installs it directly.`,
  "Free. A free Apple ID lasts 7 days.",
];
/** Getting an iPhone ready for a direct install, the first time: one short line a step. */
const physicalIphoneSetup = (mac: string) => [
  `Plug your iPhone into ${mac}.`,
  "Unlock it. Tap Trust if asked.",
  "Open Settings › Privacy & Security.",
  "Scroll down, turn on Developer Mode.",
  "Restart, unlock, tap Turn On.",
  "Keep it unlocked, then Check again.",
  "Next time, the same Wi‑Fi is enough.",
];
/**
 * The same, for a card read on a phone. That phone may not be the plugged-in
 * one, so the copy names the ready phone by its device name, or says "your
 * iPhone" when no name is known; it never claims "this iPhone".
 */
const physicalIphoneOnPhone = (mac: string, ready: boolean, deviceName: string | null = null): ApplePlanOnPhone => {
  const named = deviceName?.trim();
  const phone = named && !/^iphone$/i.test(named) ? named : "your iPhone";
  // Not ready yet: the cable is the next step. Ready: it's already paired.
  return {
    label: ready ? `Install from ${mac}` : `Plug into ${mac}`,
    subtitle: ready ? `Onto ${phone}.` : `Over a cable from ${mac}.`,
    needs: [
      `${capitalized(mac)} installs it directly.`,
      "Free. A free Apple ID lasts 7 days.",
    ],
    setup: physicalIphoneSetup(mac),
  };
};

/** Why no iPhone is ready for a direct install, in a word or two. */
function phoneUnavailable(devices: readonly ApplePlanPhysicalIphone[]): string {
  const device = devices[0];
  if (!device) return "Not connected";
  switch (device.readiness) {
    case "locked": return "Locked";
    case "wifi_unreachable": return "Not on this Wi‑Fi";
    case "developer_mode_off": return "Developer Mode is off";
    case "untrusted": return "Not trusted yet";
    case "ddi_unavailable": return "Getting ready";
    default:
      if (!device.paired) return "Not trusted yet";
      if (device.developerModeEnabled === false) return "Developer Mode is off";
      return "Not connected";
  }
}

const TESTFLIGHT_COST = { kind: "free" as const, label: "Paid Apple account", outsideAccount: true, requiresSpendConsent: false };
const TESTFLIGHT_EXPLAINER = "TestFlight is Apple’s app for test builds.";

function formatOnMachineLabel(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "On your Mac";
  if (/^(?:your\b|[^'\u2019]+['\u2019]s\b)/i.test(trimmed)) return `On ${trimmed}`;
  return `On your ${trimmed}`;
}

function cloudIphoneSupportsAppPlatform(app: MobilePlanFacts["app"]): boolean {
  if (app.platformTargets.length === 0) return true;
  return app.platformTargets.some((t) => t === "ios" || t === "ipados");
}

/** The scheme and configuration a release was asked for, on every command the plan prints. */
function buildFlags(build: ApplePlanBuild | undefined): string[] {
  return [
    ...(build?.scheme ? ["--scheme", build.scheme] : []),
    ...(build?.configuration ? ["--configuration", build.configuration] : []),
  ];
}

function laneFlags(laneId: string | null | undefined): string[] {
  return laneId && laneId.trim() ? ["--lane", laneId.trim()] : [];
}

/** An option that isn't ready but can be: it has setup steps to show. */
const settable = (option: MobilePlanOption) => Boolean(option.unavailable && option.setup?.length);

function targetFlags(preference?: string): string[] {
  return preference ? ["--target", preference] : [];
}

/**
 * Nothing can run yet, but something can be set up: the card still posts,
 * every row with its Set it up steps, and Check again plans afresh so a row
 * that's ready by then can be picked. The agent waits on it as on any card.
 */
function checkAgainOption(intent: MobilePlanIntent, laneId: string | null | undefined, appPath: string | null | undefined, preference?: string, build?: ApplePlanBuild): MobilePlanOption {
  return {
    id: "check-again", label: "Check again",
    subtitle: "Looks again for what’s ready.",
    eta: "A few seconds",
    cost: { kind: "free", label: "Free", requiresSpendConsent: false }, recommended: false, caveats: [], requires: [],
    steps: [{ label: "Check what's ready again", argv: ["daex", "apple", "plan", intent, ...laneFlags(laneId), ...pathFlags(appPath), ...targetFlags(preference), ...buildFlags(build), "--ask"] }],
  };
}

const SETUP_ONLY_WHY = "Nothing can run yet. The card shows how to set up each option; Check again looks again. Wait for the person's pick.";

function previewOrTestSteps(input: {
  intent: "preview" | "test";
  app: MobilePlanFacts["app"];
  explicitSubpath: string | null;
  workspaceRoot?: string | null;
  laneId?: string | null;
  workspaceCli: string[];
  target: { kind: "local" } | { kind: "cloud-iphone" } | { kind: "cloud-mac"; label: string; cli: string[] } | { kind: "peer"; machineTarget: string; label: string; cli: string[] };
}): MobilePlanOption["steps"] {
  const lFlags = laneFlags(input.laneId);
  const pFlags = pathFlags(input.explicitSubpath);
  const nativeRootFlags = nativeProjectRootFlags(input.app.root, input.explicitSubpath);
  const isExpoGo = input.app.stack === "expo-go-compatible";
  const isExpo = isExpoGo || input.app.stack === "native-expo";

  if (input.target.kind === "local") {
    // The lane identifies the source, so pin the selected host separately.
    const local = ["--here", ...lFlags];
    if (input.intent === "test") {
      const projectFlags = localTestProjectFlags(
        input.app,
        nativeRootFlags.length > 0 ? input.app.root : input.workspaceRoot,
      );
      return [{ label: "Run tests on this Mac's simulator", argv: ["daex", "apple", "test", ...local, ...nativeRootFlags, ...projectFlags, "--text"] }];
    }
    if (isExpo) {
      // A fresh app with no node_modules fails `deps_missing` without it.
      const install = input.app.dependenciesInstalled === false ? ["--install"] : [];
      return [
        {
          label: isExpoGo ? "Open in Expo Go with Fast Refresh" : "Build and preview Expo dev client on this Mac",
          // `--open-drawer`, like the native launch below: the person sees the
          // simulator without opening the tools pane themselves.
          argv: ["daex", "expo", "preview", ...local, ...pFlags, ...install, "--open-drawer", "--text"],
        },
      ];
    }
    return [{ label: "Build and open on this Mac's simulator", argv: ["daex", "apple", "launch", ...local, ...nativeRootFlags, "--open-drawer", "--text"] }];
  }

  if (input.target.kind === "peer" || input.target.kind === "cloud-mac") {
    const { label, cli } = input.target;
    // This chat's own borrowed cloud Mac: made, or woken, by the first command that names it.
    const machine = input.target.kind === "cloud-mac" ? ["cloud", "--os", "mac"] : [input.target.machineTarget];
    // A peer receives a work copy, with its own lane and absolute paths.
    // A trailing slash distinguishes an app folder from an Xcode container.
    const peerProject = input.explicitSubpath
      ? ["--project", `${input.explicitSubpath.split(path.sep).join("/").replace(/\/+$/, "")}/`] : [];
    if (input.intent === "test") {
      // The same project and scheme this computer would test, so the other Mac
      // doesn't pick between several. A generated project (XcodeGen) may not be
      // in the copy it receives: it gets the folder and makes its own.
      const exact = input.app.xcodeGenSpec ? [] : localTestProjectFlags(input.app, input.workspaceRoot);
      return [
        { label: `Run tests on ${label}`, argv: [...cli, "apple", "test", "--machine", ...machine, ...(exact.length ? exact : peerProject), "--text"] },
      ];
    }
    if (isExpo) {
      return [
        {
          label: isExpoGo ? `Preview in Expo Go on ${label}` : `Build and preview Expo dev client on ${label}`,
          argv: [...cli, "expo", "preview", "--machine", ...machine, ...pFlags, "--text"],
        },
      ];
    }
    return [
      { label: `Build and launch on ${label}`, argv: [...cli, "apple", "launch", "--machine", ...machine, ...peerProject, "--open-drawer", "--text"] },
    ];
  }

  // Cloud iPhone
  if (input.intent === "test") {
    return [{ label: `Run tests on ${BRAND.CLOUD_NAME} iPhone`, argv: [...input.workspaceCli, "apple", "test", "--machine", "cloud", ...lFlags, ...pFlags, "--text"] }];
  }
  if (isExpo) {
    return [{
      label: isExpoGo ? `Open in Expo Go on ${BRAND.CLOUD_NAME} iPhone` : `Build with a dev client and open on ${BRAND.CLOUD_NAME} iPhone with Fast Refresh`,
      argv: [...input.workspaceCli, "expo", "preview", "--machine", "cloud", ...lFlags, ...pFlags, "--text"],
    }];
  }
  return [{
    label: `Build and launch on ${BRAND.CLOUD_NAME} iPhone`,
    argv: [...input.workspaceCli, "apple", "launch", "--machine", "cloud", "--configuration", "Release", ...lFlags, ...pFlags, "--text"],
  }];
}

/** Resolve against the entire fleet, including offline namesakes. A saved key
 * must never match a display name, even after the original Mac disappears. */
function simulatorTarget(options: readonly MobilePlanOption[], value: string): MobilePlanOption | null {
  const name = value.trim().replace(/^ios@/i, "");
  const wanted = name.toLowerCase();
  const byId = (id: string) => options.find((option) => option.id === id) ?? null;
  if (["here", "local", "local-mac"].includes(wanted)) return byId("local-mac");
  if (wanted === "cloud" || wanted === DEVICE_PLACE_CLOUD_IPHONE) return byId(DEVICE_PLACE_CLOUD_IPHONE);
  if (wanted === DEVICE_PLACE_CLOUD_MAC || wanted === DEVICE_PLACE_EXPO_GO) return byId(wanted);
  const key = wanted.replace(/^(?:machine|peer-mac):/, "");
  const machines = options.filter((option) => option.id === "local-mac" || option.id.startsWith("peer-mac:"));
  const matches = machines.filter((option) => option.machineKey?.toLowerCase() === key);
  if (matches.length || key !== wanted) return matches.length === 1 ? matches[0]! : null;
  const named = looseMachineNameMatches(machines, name, (option) => [option.label]);
  return named.length === 1 ? named[0]! : null;
}

function findMatchingOption(
  options: readonly MobilePlanOption[],
  savedValue: string,
): MobilePlanOption | null {
  const normalized = savedValue.trim().toLowerCase();
  if (!normalized) return null;
  const bareMachineKey = normalized
    .replace(/^peer-mac:/, "")
    .replace(/^cloud-mac:/, "")
    .replace(/^machine:/, "")
    .replace(/^ios@/, "");
  for (const opt of options) {
    if (opt.id.toLowerCase() === normalized) return opt;
    if (opt.prefWrite?.value.toLowerCase() === normalized) return opt;
    if (normalized === "cloud" || normalized === "ios@cloud" || normalized === "cloud-iphone") {
      if (opt.id === "cloud-iphone") return opt;
    }
    if (normalized === "local" || normalized === "here" || normalized === "ios@here" || normalized === "local-mac") {
      if (opt.id === "local-mac") return opt;
    }
    if (bareMachineKey && bareMachineKey !== "cloud" && bareMachineKey !== "here") {
      if (
        opt.id.toLowerCase() === `peer-mac:${bareMachineKey}`
        || opt.id.toLowerCase() === `cloud-mac:${bareMachineKey}`
        || opt.label.toLowerCase() === bareMachineKey
        || opt.label.toLowerCase().startsWith(`${bareMachineKey} ·`)
      ) {
        return opt;
      }
    }
  }
  return null;
}

function savedTargetDisplayName(
  savedValue: string,
  savedLabel: string | null | undefined,
  peers: readonly ApplePlanPeerMac[],
): string {
  if (savedLabel && savedLabel.trim()) return savedLabel.trim();
  const stripped = savedValue.replace(/^peer-mac:/i, "").replace(/^ios@/i, "");
  const peer = peers.find((p) => p.machineKey === stripped || p.name.toLowerCase() === stripped.toLowerCase());
  return peer?.name || stripped;
}

/**
 * The person's iPhone through Expo Go (a JavaScript-only Expo app). Left out
 * for an app with its own native code, which Expo Go can't run. Shown but not
 * usable while it can't be checked or the app's Expo version doesn't fit.
 */

/** This Mac is short on memory, so a simulator build there should be the person's choice. */
function hostMemoryTight(host: MobilePlanFacts["host"]): boolean {
  return host.memoryStress === "warn" || host.memoryStress === "critical";
}

const EXPO_PHONE_PREVIEW_STEP = "Start the phone preview and confirm it's ready";

function expoGoPhoneStepLabel(signIn: boolean, username: string | null): string {
  if (signIn) {
    return `Expo isn't signed in on this computer, and Expo Go on a real iPhone needs it. First run \`npx expo login --browser\` in the app folder, with Node ${EXPO_NODE_REQUIREMENT} first on PATH: the person finishes in the browser and signs in to Expo Go on the iPhone with the same account. Then start the phone preview and confirm it's ready`;
  }
  return username ? `${EXPO_PHONE_PREVIEW_STEP}. Expo Go on the iPhone must be signed in as ${username}` : EXPO_PHONE_PREVIEW_STEP;
}
function expoGoPhoneOption(input: {
  facts: MobilePlanFacts;
  laneId: string | null;
  explicitSubpath: string | null;
  localReady: boolean;
  intent: MobilePlanIntent;
  slot: ApplePlanPrefSlot;
}): MobilePlanOption | null {
  const { facts } = input;
  if (facts.app.stack !== "expo-go-compatible") return null;
  const compatibility = facts.app.expoGoPhysical;
  const localFlags = [...laneFlags(input.laneId), ...pathFlags(input.explicitSubpath)];
  const metroOnly = facts.host.platform === "darwin" && !input.localReady;
  const preview = input.intent === "preview";
  const newer = compatibility && compatibility.projectSdk != null && compatibility.appStoreSdk != null
    && compatibility.projectSdk > compatibility.appStoreSdk;
  const off = !input.laneId
    ? { unavailable: "Not set up yet", setup: ["Ask me to set it up for your phone.", "Then ask me again."] }
    : !compatibility || compatibility.offline
      ? { unavailable: "Couldn’t check", setup: [`Check that ${hostPlace(facts.host)} is online.`, "Then ask me again."] }
      : !compatibility.compatible
        ? newer
          ? { unavailable: "Expo Go is behind", setup: ["Expo Go is on an older Expo.", "Use the install link instead.", "Or ask me to match Expo Go."] }
          : { unavailable: "Needs an update", setup: ["This app’s Expo is too old.", "Ask me to update it.", "Then ask me again."] }
        // The phone preview starts Metro from the app's own packages: none, no preview.
        : facts.app.dependenciesInstalled === false
          ? { unavailable: "Packages missing", setup: ["Its packages aren’t installed yet.", "Ask me to install them.", "Then ask me again."] }
          : null;
  // Expo Go on a real iPhone opens a relayed project only when this computer's
  // Expo CLI and Expo Go share one Expo account. Not signed in here: the
  // first step signs in (the person finishes it in the browser).
  const account = facts.host.expoAccount;
  const signIn = account?.signedIn === false;
  const sameAccount = account?.username ? `Sign in to Expo Go as ${account.username}.` : "Sign in to Expo Go with your Expo account.";
  return {
    id: "expo-go-phone",
    label: preview ? "Your iPhone, with Expo Go" : "Expo Go",
    subtitle: "Scan a code with your iPhone.",
    needs: [
      "Get Expo Go from the App Store. Free.",
      signIn ? "Sign in to Expo here and in Expo Go." : sameAccount,
      "Runs from your computer while it’s on.",
      preview ? "Changes show up right away." : "It isn’t installed as its own app.",
    ],
    // Read on the phone itself: no code to scan, the button opens Expo Go.
    onPhone: {
      label: "Open in Expo Go",
      subtitle: "Changes show up right away.",
      needs: [
        "Get Expo Go from the App Store. Free.",
        signIn ? `Sign in to Expo on ${facts.host.platform === "darwin" ? "your Mac" : "your computer"} and Expo Go.` : sameAccount,
        `Runs from ${hostPlace(facts.host)} while it’s on.`,
      ],
    },
    eta: "About 1 min",
    cost: { kind: "free", label: "Free", requiresSpendConsent: false },
    recommended: false,
    publishes: true,
    requires: [],
    caveats: [
      `Keep ${hostPlace(facts.host)} on and the preview running while it's open. The link works for 4 hours.`,
      "Anyone with the link can open it, so keep it private.",
      ...(compatibility && !compatibility.compatible ? [compatibility.reason] : []),
    ],
    ...(off ?? {}),
    // One daex step, so it runs on the computer the plan chose. Signing in is
    // part of its label: a step of its own would not go through daex.
    steps: [{
      label: expoGoPhoneStepLabel(signIn, account?.username ?? null),
      argv: ["daex", ...(metroOnly ? ["apple", "expo-tunnel-start"] : ["expo", "preview", "--phone"]), ...localFlags, "--text"],
    }],
    prefWrite: { slot: input.slot, value: "expo-go-phone", label: "Expo Go" },
  };
}

export function resolveMobilePlan(input: {
  intent: MobilePlanIntent;
  facts: MobilePlanFacts;
  explicitSubpath?: string | null;
  workspaceRoot?: string;
  requestedPlanId?: string | null;
  laneId?: string | null;
  cloudSupportsTests?: boolean;
  eligibility?: CloudPhoneEligibilityFacts;
  /** The person asked to change a remembered choice: ask, even with one saved. */
  change?: boolean;
  /** The request may post a card: the command that names an app keeps it. */
  ask?: boolean;
  /** An automation has nobody to approve a new destination or cost. */
  automation?: boolean;
  targetPreference?: string;
  approvedPeers?: readonly ResolvedDevicePick[];
  /** A chat card approved the Cloud price without pinning future jobs. */
  paidApproval?: boolean;
  previousPeer?: string;
  /** `ship`: the scheme and the configuration to archive, when named. */
  build?: ApplePlanBuild;
  now?: Date;
}): MobilePlan {
  const now = input.now ?? new Date();
  const generatedAt = now.toISOString();
  const validUntil = new Date(now.getTime() + MOBILE_PLAN_VALIDITY_MS).toISOString();
  const { intent, facts } = input;
  const explicitSubpath = input.explicitSubpath?.trim() || null;
  const laneId = input.laneId?.trim() || null;
  // --workspace-root selects the checkout to copy here. --lane would name
  // a lane on the peer and suppress copying the inspected source entirely.
  const peerCli = input.workspaceRoot ? ["daex", "--workspace-root", input.workspaceRoot] : ["daex"];
  const hasLaneScope = Boolean(laneId);
  const defaultScope: "lane" | "project" = hasLaneScope ? "lane" : "project";

  const finalize = (draft: {
    mode: MobilePlan["mode"];
    why: string;
    options: MobilePlanOption[];
    chosen?: MobilePlanChosen | null;
    rememberSlot: ApplePlanPrefSlot | null;
    supportsSpendConsent: boolean;
    block?: MobilePlan["block"];
    offlineFallbackNotice?: string | null;
    explainer?: string | null;
    checklist?: MobilePlanCheck[];
  }): MobilePlan => {
    const finalFacts: MobilePlanFacts = draft.offlineFallbackNotice !== undefined
      ? {
          ...facts,
          preferences: {
            ...facts.preferences,
            offlineFallbackNotice: draft.offlineFallbackNotice,
          },
        }
      : facts;

    // Guarantee at most one recommended option (first recommended wins), and
    // never one that can't be used yet or only fixes a readiness line.
    const recommendable = (opt: MobilePlanOption) => !opt.unavailable && !opt.fixes && opt.id !== "check-again";
    let seenRec = false;
    // A card with Check again: a setup list ends by pointing at that button.
    const checkable = draft.options.some((opt) => opt.id === "check-again");
    const normalizedOptions = draft.options.map((raw) => {
      const opt = checkable && raw.setup?.at(-1) === "Then ask me again."
        ? { ...raw, setup: [...(raw.setup ?? []).slice(0, -1), "Then tap Check again."] } : raw;
      if (opt.recommended && !seenRec && recommendable(opt)) {
        seenRec = true;
        return opt;
      }
      return opt.recommended ? { ...opt, recommended: false } : opt;
    });
    const firstUsable = normalizedOptions.findIndex(recommendable);
    if (!seenRec && firstUsable >= 0 && draft.mode !== "block") {
      normalizedOptions[firstUsable] = { ...normalizedOptions[firstUsable]!, recommended: true };
    }

    // A free alternative still needs permission if the selected host cannot run.
    const selected = draft.mode === "auto" && (intent === "preview" || intent === "test")
      ? normalizedOptions.find((option) => option.id === draft.chosen?.optionId) : null;
    const fallbackOptionId = selected?.cost.kind === "free" && !selected.cost.requiresSpendConsent
      && (selected.id === "local-mac" || selected.id.startsWith("peer-mac:")) ? selected.id : "stop";
    let chosen = draft.chosen ?? null;
    if (!chosen && draft.mode === "ask" && (!finalFacts.surface.interactive || input.automation)) {
      chosen = {
        optionId: fallbackOptionId,
        source: "headless-fallback",
      };
    }

    const planId = computeMobilePlanId(intent, finalFacts, normalizedOptions);
    const stale = input.requestedPlanId && input.requestedPlanId.trim() && input.requestedPlanId.trim() !== planId
      ? {
          code: "plan_stale" as const,
          requestedPlanId: input.requestedPlanId.trim(),
          message: "Environment or project facts changed since that plan was created; returning a fresh plan.",
        }
      : null;

    return {
      schemaVersion: MOBILE_PLAN_SCHEMA_VERSION,
      planId,
      generatedAt,
      validUntil,
      intent,
      ...(input.targetPreference ? { targetPreference: input.targetPreference } : {}),
      ...(buildFlags(input.build).length ? { build: input.build } : {}),
      mode: draft.mode,
      why: draft.why,
      facts: finalFacts,
      options: normalizedOptions,
      chosen,
      fallbackOptionId,
      remember: {
        slot: draft.rememberSlot,
        supportsLaneDefault: draft.rememberSlot !== null,
        supportsSpendConsent: draft.supportsSpendConsent,
        defaultScope,
      },
      block: draft.block ?? null,
      stale,
      ...(draft.explainer ? { explainer: draft.explainer } : {}),
      ...(draft.checklist?.length ? { checklist: draft.checklist } : {}),
    };
  };

  // 0. Asleep Cloud Linux host guard — report cleanly without waking!
  if (facts.host.asleepCloudLinux) {
    return finalize({
      mode: "block",
      why: "This workspace's cloud computer is currently asleep.",
      options: [],
      rememberSlot: null,
      supportsSpendConsent: false,
      block: {
        code: "cloud_host_asleep",
        message: "The DAEX Cloud Linux box for this workspace is asleep. Planning did not wake it.",
        nextSteps: ["Wake the cloud computer explicitly or run from an awake machine."],
      },
    });
  }

  // 1. Several apps and none named: the agent's call, never a card. A person
  // asked "Which app?" could not say "both", and read it as a limit on the task.
  if (facts.app.stack === "monorepo-multi-target") {
    const apps = facts.app.candidateTargets;
    const options: MobilePlanOption[] = apps.map((cand) => ({
      id: `target:${cand.path}`,
      label: cand.name,
      subtitle: cand.path,
      recommended: false,
      cost: { kind: "free", label: "Free", requiresSpendConsent: false },
      caveats: [],
      requires: [],
      steps: [{
        label: `Plan ${intent} for ${cand.name}`,
        argv: ["daex", "apple", "plan", intent, ...laneFlags(laneId), "--path", cand.path, ...targetFlags(input.targetPreference), ...buildFlags(input.build),
          ...(input.change ? ["--change"] : []), ...(input.ask ? ["--ask"] : []), "--text"],
      }],
    }));
    const message = `This repository has ${apps.length} apps: ${apps.map((cand) => cand.path).join(", ")}.`;
    return finalize({
      mode: "block",
      why: message,
      options,
      rememberSlot: null,
      supportsSpendConsent: false,
      block: {
        code: APPLE_PLAN_SEVERAL_APPS,
        message,
        nextSteps: [
          "Choose the app from your task and plan again with --path <app>. Don't ask the person which app.",
          "If the task covers more than one app, do this for each app, one at a time.",
        ],
      },
    });
  }

  if (facts.app.stack === "other") {
    const message = "No supported Apple app found in the selected folder.";
    return finalize({
      mode: "block", why: message, options: [], rememberSlot: null, supportsSpendConsent: false,
      block: { code: "no_apple_app", message, nextSteps: ["Check the app folder and run plan again with --path."] },
    });
  }

  const native = facts.app.stack === "swiftui-xcode";
  const xcodeGen = native && facts.app.xcodeSource === "xcodegen";
  if (native && facts.app.xcodeSource === "package" && intent !== "test") {
    const message = "Select an Xcode app project or XcodeGen spec for this Swift package.";
    return finalize({ mode: "block", why: message, options: [], rememberSlot: null, supportsSpendConsent: false,
      block: { code: "missing_xcode_project", message, nextSteps: [] } });
  }
  // DAEX lists what it can launch or test from this file: with none readable
  // the run would only fail later, on every computer.
  if (facts.app.xcodeProjectUnreadable && !facts.app.xcodeGenSpec && (intent === "preview" || intent === "test")
    && facts.app.stack !== "expo-go-compatible" && facts.app.stack !== "native-expo") {
    const name = facts.app.xcodeProjectPath ? path.posix.basename(facts.app.xcodeProjectPath) : "The Xcode project";
    const message = `${name} can't be read. Its project.pbxproj may be cut off or hold a merge conflict.`;
    return finalize({ mode: "block", why: message, options: [], rememberSlot: null, supportsSpendConsent: false,
      block: { code: "unreadable_xcode_project", message, nextSteps: ["Fix project.pbxproj (look for <<<<<<< lines) so Xcode opens the project, then plan again."] } });
  }
  const localReady = isLocalMacReady(facts.host.readiness);
  const canArchive = localReady || facts.host.readiness === "no-runtime";
  const capsCaveats = capabilityCaveats(facts.app);

  // 2. PREVIEW & TEST intents
  if (intent === "preview" || intent === "test") {
    const options: MobilePlanOption[] = [];
    if (intent === "test" && !facts.app.hasXCTestTarget) {
      const js = (facts.app.jsTestRunners ?? []).map((runner) => runner === "jest" ? "Jest" : "Vitest");
      const expo = facts.app.stack === "expo-go-compatible" || facts.app.stack === "native-expo";
      const onMac = facts.host.platform === "darwin";
      const message = expo
        ? (js.length ? `This Expo app tests with ${js.join(" and ")}, not Xcode.` : "This Expo app has no tests yet. Expo apps test with Jest, not Xcode.")
        : "This app has no iOS test target yet.";
      const nextSteps = expo
        ? (js.length ? ["Run the project's test script (`npm test`)."]
          : ["Add Jest with `npx expo install jest-expo jest react-test-renderer -- --save-dev`, add `\"test\": \"jest\"` to package.json, then run `npm test`."])
        : [
            ...(js.length ? [`Run the project's ${js.join(" and ")} script (\`npm test\`) for its JavaScript tests.`] : []),
            onMac
              ? "Add a unit test target (File > New > Target > Unit Testing Bundle in Xcode, or a test target in project.yml), then plan again."
              : `Add a test target in project.yml, then run the tests on a Mac or the ${BRAND.CLOUD_NAME} iPhone.`,
          ];
      return finalize({
        mode: "block", why: message, options: [], rememberSlot: null, supportsSpendConsent: false,
        block: { code: "no_xctest_target", message, nextSteps },
      });
    }
    const platformFitsCloudIphone = cloudIphoneSupportsAppPlatform(facts.app);
    const lead = () => options.every((option) => option.unavailable);

    if (localReady) {
      const isCloudMacHost = facts.host.readiness === "cloud-mac";
      const name = facts.host.machineName || (isCloudMacHost ? `${BRAND.CLOUD_NAME} Mac` : "This Mac");
      const localCaveats = isCloudMacHost
        ? [...capsCaveats, `Running on your active ${BRAND.CLOUD_NAME} Mac (bills while awake; no extra Cloud iPhone credits).`]
        : capsCaveats;
      options.push({
        id: "local-mac",
        label: name,
        subtitle: macSubtitle(intent, true),
        eta: intent === "test" ? "2–4 min" : facts.host.hasLaneSimulator ? "About 1 min" : "2–4 min",
        needs: macNeeds(intent, hostPlace(facts.host), true),
        recommended: true,
        cost: {
          kind: "free",
          label: isCloudMacHost ? "Included while awake" : "Free",
          requiresSpendConsent: false,
        },
        caveats: localCaveats,
        requires: [],
        ...(facts.host.machineKey ? { machineKey: facts.host.machineKey } : {}),
        steps: previewOrTestSteps({
          intent,
          app: facts.app,
          explicitSubpath,
          workspaceRoot: input.workspaceRoot,
          laneId,
          workspaceCli: peerCli,
          target: { kind: "local" },
        }),
        prefWrite: { slot: "sim_target", value: "local-mac", label: name },
      });
    }

    // Every Mac on the account, ready or not: one that is off or asleep stays
    // on the card with what it needs, never silently dropped.
    for (const peer of facts.fleet.peers.filter((p) => !p.isCloudMac)) {
      const machineTarget = peer.machineKey;
      const off = peerUnavailable(peer);
      const place = macPlace(peer.name);
      options.push({
        id: `peer-mac:${peer.machineKey}`,
        label: peer.name,
        subtitle: macSubtitle(intent, !off && lead()),
        eta: peerEta(peer, intent),
        needs: macNeeds(intent, place, false),
        recommended: !off && lead(),
        cost: { kind: "free", label: "Free", requiresSpendConsent: false },
        // A known too-old Xcode makes the row unavailable (peerUnavailable); an
        // unknown version is no reason to warn: the build says so if it fails.
        caveats: capsCaveats,
        requires: [],
        machineKey: peer.machineKey,
        // Offer opt-in only for a verified personal Mac with a loaded setting.
        ...(!facts.host.isCloudHost && peer.verifiedOwn === true && !peer.isCloudMac && peer.checksLoaded === true && peer.checksAllowed === false
          ? { canAlwaysAllowChecks: true }
          : {}),
        ...(off ? off : {}),
        steps: previewOrTestSteps({
          intent,
          app: facts.app,
          explicitSubpath,
          workspaceRoot: input.workspaceRoot,
          laneId,
          workspaceCli: peerCli,
          target: { kind: "peer", cli: peerCli, machineTarget, label: peer.name },
        }),
        prefWrite: { slot: "sim_target", value: `peer-mac:${peer.machineKey}`, label: peer.name },
      });
    }

    // The person's own iPhone, through Expo Go: a preview, not an install.
    const isExpoApp = facts.app.stack === "expo-go-compatible" || facts.app.stack === "native-expo";
    if (intent === "preview" && facts.app.stack === "expo-go-compatible") {
      const expoGo = expoGoPhoneOption({ facts, laneId, explicitSubpath, localReady, intent, slot: "sim_target" });
      if (expoGo) options.push(expoGo);
    }

    // The cloud iPhone, unless it truly can't run this app (a watch or TV app,
    // Expo tests, a cloud Mac that has its own simulator): then it's left out.
    const verdict = input.eligibility && evaluateCloudPhoneOperationEligibility(input.eligibility, {
      intent, appStack: facts.app.stack,
    });
    const cannotApply = !platformFitsCloudIphone
      || (facts.host.isCloudHost && facts.host.platform === "darwin")
      || (intent === "test" && (isExpoApp || input.cloudSupportsTests === false))
      || (verdict && !verdict.eligible && (verdict.reason === "lacks_ability" || verdict.reason === "toolchain_gap" || verdict.reason === "unsupported_stack"));
    if (!cannotApply) {
      const blocked = facts.cloudIphone.humanHoldActive ? "human_hold"
        : verdict && !verdict.eligible ? verdict.reason as Parameters<typeof cloudIphoneUnavailable>[0]
        : facts.cloudIphone.kindA === "out-of-credits" ? "out_of_credits"
        : facts.cloudIphone.kindA === "busy" ? "busy"
        : !facts.cloudIphone.available || facts.cloudIphone.kindA !== "ok" ? "unavailable"
        : null;
      const perMin = cloudRate(facts.cloudIphone);
      options.push({
        id: "cloud-iphone",
        label: `${BRAND.CLOUD_NAME} iPhone`,
        subtitle: intent === "test"
          ? "Tests on a virtual iPhone."
          : "A virtual iPhone in the cloud.",
        eta: "1–2 min",
        needs: cloudIphoneNeeds(facts.cloudIphone, input.eligibility),
        recommended: !blocked && lead(),
        cost: {
          kind: "credits",
          label: facts.cloudIphone.rateLabel ?? (perMin != null ? `${perMin} credits/min` : "Uses credits"),
          ratePerMin: facts.cloudIphone.ratePerMin,
          requiresSpendConsent: true,
        },
        caveats: capsCaveats,
        requires: [],
        ...(blocked ? cloudIphoneUnavailable(blocked) : {}),
        steps: previewOrTestSteps({
          intent,
          app: facts.app,
          explicitSubpath,
          laneId,
          workspaceCli: peerCli,
          target: { kind: "cloud-iphone" },
        }),
        prefWrite: {
          slot: "sim_target",
          value: "cloud-iphone",
          label: `${BRAND.CLOUD_NAME} iPhone`,
          spendResource: "cloud_iphone",
        },
      });
    }

    // A Mac of this chat's own, made for it when picked. Another lane's cloud
    // Mac is that lane's: its files and its bill are not this chat's to use.
    const cloudMac = facts.cloudMac;
    if (cloudMac) {
      const name = `${BRAND.CLOUD_NAME} Mac`;
      const off = borrowedCloudOff(cloudMac);
      const preferCloudPhone = !cloudMac.ownRunning && options.some((option) => option.id === "cloud-iphone" && !option.unavailable);
      options.push({
        id: DEVICE_PLACE_CLOUD_MAC,
        label: name,
        subtitle: preferCloudPhone
          ? "Only if you can’t use Cloud iPhone."
          : intent === "test" ? "Tests on a Mac in the cloud." : "Simulator on a cloud Mac.",
        eta: cloudMac.ownRunning ? "About 1 min" : "5–10 min",
        needs: [
          ...(preferCloudPhone ? ["Cloud iPhone starts faster and uses fewer credits."] : []),
          ...borrowedCloudNeeds(facts.host.isCloudHost),
        ],
        recommended: !off && lead(),
        cost: {
          kind: "credits",
          label: cloudMac.rateLabel ?? "Uses credits",
          ratePerMin: cloudMac.ratePerMin,
          requiresSpendConsent: true,
        },
        ...(off ?? {}),
        caveats: capsCaveats,
        requires: [],
        steps: previewOrTestSteps({
          intent,
          app: facts.app,
          explicitSubpath,
          workspaceRoot: input.workspaceRoot,
          laneId,
          workspaceCli: peerCli,
          target: { kind: "cloud-mac", cli: peerCli, label: name },
        }),
        prefWrite: { slot: "sim_target", value: DEVICE_PLACE_CLOUD_MAC, label: name, spendResource: "cloud_mac" },
      });
    }

    const available = options.filter((option) => !option.unavailable);
    // Nothing usable yet, but something can be set up: the card shows how.
    if (available.length === 0 && options.some(settable)) {
      return finalize({
        mode: "ask", why: SETUP_ONLY_WHY, options: [...options, checkAgainOption(intent, laneId, explicitSubpath, input.targetPreference)],
        rememberSlot: "sim_target", supportsSpendConsent: false,
      });
    }
    // Nothing usable at all -> a clean block with the exact reason and what would fix it.
    if (available.length === 0) {
      let code = "no_apple_target";
      let message = "No ready Mac or cloud iPhone is available right now.";
      const nextSteps: string[] = [];

      if (facts.cloudIphone.humanHoldActive) {
        code = "cloud_iphone_human_hold";
        message = `Someone is actively using the ${BRAND.CLOUD_NAME} iPhone right now, so I won't take it over.`;
        nextSteps.push("Wait until they finish, or connect a Mac on your DAEX network.");
      } else if (!platformFitsCloudIphone) {
        code = "platform_requires_mac";
        message = `This app targets ${facts.app.platformTargets.join(", ")}, which requires a Mac (the ${BRAND.CLOUD_NAME} iPhone supports iPhone and iPad only).`;
        nextSteps.push("Run on a Mac with Xcode or wake a DAEX Cloud Mac.");
      } else if (intent === "test" && isExpoApp) {
        code = "cloud_expo_tests_unsupported";
        message = "Cloud XCTest requires a native Xcode project. Run this Expo project's tests on a Mac.";
      } else if (facts.cloudIphone.kindA === "out-of-credits") {
        code = "cloud_out_of_credits";
        message = `Your ${BRAND.CLOUD_NAME} credits are depleted and no ready Mac is online.`;
        nextSteps.push("Connect a Mac on your DAEX network or add credits in DAEX Settings.");
      } else if (facts.host.platform === "darwin" && facts.host.detail) {
        code = `mac_${facts.host.readiness}`;
        message = facts.host.detail;
        nextSteps.push("Finish Xcode setup on this Mac, or connect another Mac / DAEX Cloud iPhone.");
      } else {
        nextSteps.push("Bring a Mac online on your DAEX network, or sign in to DAEX Cloud.");
      }
      // What each option on the account needs, so the agent can say it plainly.
      for (const option of options) {
        if (option.unavailable && option.setup?.length) nextSteps.push(`${option.label} (${option.unavailable}): ${option.setup.join(" ")}`);
      }

      return finalize({
        mode: "block",
        why: message,
        options: [],
        rememberSlot: "sim_target",
        supportsSpendConsent: false,
        block: { code, message, nextSteps },
      });
    }

    const supportsSpendConsent = available.some((o) => o.cost.requiresSpendConsent);
    const settle = (draft: { mode: "auto" | "ask" | "wait"; why: string; top?: MobilePlanOption | null; source?: MobilePlanChosen["source"]; notice?: string }): MobilePlan => finalize({
      mode: draft.mode,
      why: draft.why,
      options: draft.top
        ? [draft.top, ...options.filter((option) => option !== draft.top)].map((option) => ({ ...option, recommended: option === draft.top }))
        : options,
      ...(draft.mode === "auto" && draft.top ? { chosen: { optionId: draft.top.id, source: draft.source ?? "auto" } } : {}),
      rememberSlot: "sim_target",
      supportsSpendConsent,
      ...(draft.notice ? { offlineFallbackNotice: draft.notice } : {}),
    });
    // A previous automatic host can identify a wait, never a new job's target.
    const preferred = input.targetPreference;
    const target = preferred ? simulatorTarget(options, preferred) : null;
    const aimed = target && !target.unavailable ? target : null;
    const localOpt = available.find((option) => option.id === "local-mac") ?? null;
    if (input.change) {
      return settle({ mode: "ask", why: "Choose where to run your app.", top: aimed });
    }
    const savedPref = facts.preferences.resolved.sim_target;
    const saved = savedPref ? simulatorTarget(options, savedPref.value) : null;
    const peerDecision = (peer: ApplePlanPeerMac, explicitPick = false) => {
      // Backwards-compatible with direct `resolveMobilePlan` callers that pass `health`
      // without `healthProbe` or `checksLoaded`.
      const health: PeerHealthProbeResult = peer.healthProbe
        ?? (peer.health ? { status: "available", health: peer.health } : { status: "unavailable", reason: "no_probe" });
      const settingLoaded = peer.checksLoaded ?? (typeof peer.checksAllowed === "boolean");
      const decision = evaluatePeerAutoChecks({
        verifiedOwn: peer.verifiedOwn,
        isCloud: peer.isCloudMac,
        ownRunner: false,
        hostIsCloud: facts.host.isCloudHost,
        domain: "ios_simulator",
        kind: "ios",
        machineName: peer.name,
        setting: {
          loaded: settingLoaded,
          allowed: peer.checksAllowed === true,
          explicit: peer.checksAllowedExplicit === true,
          updatedAtMs: peer.checksUpdatedAtMs ?? null,
        },
        health,
      });
      const grant = input.approvedPeers?.find((entry) =>
        !entry.price && sameDevicePlace(entry.place, machinePlace(peer.machineKey)));
      return explicitPick || grant ? applyPeerApproval(decision, grant ?? "saved-pick", now.getTime()) : decision;
    };

    const resolveSaved = (pref: NonNullable<typeof savedPref>) => {
      const pickName = savedTargetDisplayName(pref.value, pref.label ?? null, facts.fleet.peers);
      if (saved && !saved.unavailable) {
        const price = applePlanPriceKey(saved.cost);
        // One yes covers this place until its price goes up — except when a free
        // local peer was explicitly turned OFF after the pick or is currently busy
        // past the 2-minute immediate-override grace window.
        if (!price || (price !== APPLE_PLAN_UNPRICED && devicePickPriceHolds(pref.price, price))) {
          if (!price && saved.id.startsWith("peer-mac:") && saved.machineKey) {
            const peer = facts.fleet.peers.find((p) => !p.isCloudMac && p.machineKey === saved.machineKey) ?? null;
            if (peer) {
              const decision = peerDecision(peer, true);
              const savedEval = evaluateSavedPeerPick({
                decision,
                savedAtMs: parseSavedPickAtMs(pref.at),
                nowMs: now.getTime(),
                machineName: saved.label,
              });
              if (savedEval.waitForRoom) {
                return settle({ mode: "wait", why: savedEval.notice, top: saved });
              }
              if (!savedEval.reuse) {
                const notice = savedEval.notice ?? `Confirm where to run your app.`;
                return settle({ mode: "ask", why: notice, top: saved, notice });
              }
            }
          }
          return settle({ mode: "auto", why: `Using the person's pick: ${saved.label}.`, top: saved, source: "saved-pref" });
        }
        const notice = pref.price ? `The price of ${saved.label} changed.` : `${saved.label} uses credits.`;
        return settle({ mode: "ask", why: `${notice} Ask the person again.`, top: saved, notice });
      }
      const off = saved?.unavailable;
      const notice = off ? `${pickName} isn’t available now (${off.toLowerCase()}).` : `${pickName} isn’t available for this.`;
      return settle({ mode: "ask", why: `${notice} Ask the person where to run it.`, top: aimed, notice });
    };

    // A legacy route binds the job. A price approval only permits Cloud if
    // requested or if this new job has no eligible free destination.
    if (savedPref && !(input.paidApproval && savedPref.price)) {
      if (preferred && saved && target !== saved) {
        const notice = `The saved choice is ${saved.label}. Confirm where to run this job.`;
        return settle({ mode: "ask", why: notice, top: aimed, notice });
      }
      return resolveSaved(savedPref);
    }

    if (localOpt && !hostMemoryTight(facts.host) && (!preferred || target === localOpt)) {
      return settle({ mode: "auto", why: `Running on ${localOpt.label} (free).`, top: localOpt });
    }
    let busyPeerNotice: string | null = null;
    if (!facts.host.isCloudHost) {
      const peerOptions = available
        .filter((option) => option.id.startsWith("peer-mac:"))
        .map((option) => ({
          option,
          peer: facts.fleet.peers.find((p) => !p.isCloudMac && p.machineKey === option.machineKey) ?? null,
        }))
        .filter((entry): entry is { option: MobilePlanOption; peer: ApplePlanPeerMac } =>
          entry.peer != null && entry.peer.verifiedOwn === true)
        .filter((entry) => !preferred || entry.option === target);
      for (const { option, peer } of peerOptions) {
        const decision = peerDecision(peer);
        if (decision.allow) {
          return settle({
            mode: "auto",
            why: decision.load ? `Running on ${option.label} (free, ${decision.load.summary}).` : `Running on ${option.label} (free).`,
            top: option,
          });
        }
        const place = placeOfOption(option);
        if (target === option && decision.reason === "busy" && (
          (input.previousPeer && sameDevicePlace(input.previousPeer, place))
          || input.approvedPeers?.some((grant) => !grant.price && sameDevicePlace(grant.place, place))
        )) {
          return settle({ mode: "wait", why: `${option.label} is busy${decision.load ? ` (${decision.load.summary})` : ""}.`, top: option });
        }
        if (decision.busy && decision.notice && !busyPeerNotice) {
          busyPeerNotice = decision.notice;
        }
      }
    }
    if (savedPref && (!preferred || (target && target === saved))) return resolveSaved(savedPref);

    // A target names a place. It grants no access or spend permission.
    return settle({
      mode: "ask",
      why: busyPeerNotice
        ?? (localOpt && hostMemoryTight(facts.host)
          ? `${localOpt.label} is low on memory. Choose where to run your app.`
          : intent === "test" ? "Choose where to run your app's tests." : "Choose where to preview your app."),
      top: aimed,
      ...(preferred && !aimed
        ? { notice: `${target?.label ?? "The selected computer"} isn’t available for this${target?.unavailable ? ` (${target.unavailable.toLowerCase()})` : ""}.` }
        : busyPeerNotice ? { notice: busyPeerNotice } : {}),
    });
  }

  // A phone install, an Expo Go preview, an install link and TestFlight are
  // different actions. None inherits a simulator selection as its destination.
  if (intent === "my-iphone" || intent === "share") {
    const options: MobilePlanOption[] = [];
    const phone = intent === "my-iphone";
    const slot = phone ? "phone_delivery" : "share_channel";
    const free = { kind: "free" as const, label: "Free", requiresSpendConsent: false };
    const localFlags = [...laneFlags(laneId), ...pathFlags(explicitSubpath)];
    // For the agent: what the card can't say in a row.
    const notices: string[] = [];
    const app = facts.app;
    const iosApp = app.stack !== "other" && cloudIphoneSupportsAppPlatform(app);
    // Expo Go previews and install links run from a lane's copy of the app.
    const laneOnly = !laneId && iosApp;
    const needsLane = laneOnly
      ? { unavailable: "Not set up yet", setup: ["Ask me to set this app up first.", "Then ask me again."] }
      : null;
    if (laneOnly) notices.push("Phone previews and install links run in a lane. Open a lane for this app, then plan again.");

    // The person's own iPhone, straight from the Mac the plan runs on: always
    // on the card on a Mac, with how to get it ready when no phone is ready.
    let phoneReady = false;
    const mac = hostPlace(facts.host);
    if (phone && iosApp && facts.host.platform === "darwin") {
      if (facts.physicalIphone.hint) notices.push(facts.physicalIphone.hint);
      if (!canArchive && facts.host.detail) notices.push(facts.host.detail);
      const ready = canArchive && !xcodeGen ? facts.physicalIphone.devices.filter(isPhoneReady) : [];
      phoneReady = ready.length > 0;
      for (const device of ready) {
        // Pin the verified UDID: "my-iphone" can select a different device
        // when a second phone connects between planning and installation.
        options.push({
          id: `physical-iphone:${device.udid}`,
          label: phoneName(device, facts.physicalIphone.devices),
          subtitle: physicalIphoneSubtitle(mac),
          // One ready phone gets phone words naming it; several keep the
          // desktop's names, which tell them apart.
          ...(ready.length === 1 ? { onPhone: physicalIphoneOnPhone(mac, true, device.name) } : {}),
          eta: "2–4 min",
          recommended: device.udid === facts.physicalIphone.savedUdid || ready.length === 1,
          cost: free,
          caveats: capsCaveats, requires: ["Keep the iPhone unlocked and trusted"],
          needs: physicalIphoneNeeds(mac),
          ...(facts.host.machineKey ? { machineKey: facts.host.machineKey } : {}),
          steps: [{
            label: `Build, install and run on ${device.name}`,
            argv: ["daex", "apple", "run", "--on", device.udid, "--no-save", ...localFlags, "--text"],
          }],
          prefWrite: { slot, value: `physical-iphone:${device.udid}`, label: device.name },
        });
      }
      if (!phoneReady) {
        const off = xcodeGen
          ? { unavailable: "Not set up yet", setup: ["Ask me to make its Xcode project.", "Then tap Check again."] }
          : !canArchive
            ? { unavailable: "Needs Xcode", setup: [`Install Xcode on ${mac}.`, "Open it once.", "Then tap Check again."] }
            : { unavailable: phoneUnavailable(facts.physicalIphone.devices), setup: physicalIphoneSetup(mac) };
        const onPhone = physicalIphoneOnPhone(mac, false);
        options.push({
          id: "physical-iphone", label: "Plug in your iPhone",
          subtitle: physicalIphoneSubtitle(mac),
          needs: physicalIphoneNeeds(mac),
          // The phone's own setup steps only where the desktop shows the phone ones.
          onPhone: !xcodeGen && canArchive ? onPhone : { ...onPhone, setup: off.setup },
          recommended: false, cost: free, caveats: [], requires: [],
          ...off,
          steps: [],
        });
      }
    }

    // A link that installs the app: built on this Mac, or in the cloud.
    const cloudUnsigned = input.eligibility?.capabilities.unsignedIpa.eligible ?? facts.cloudIphone.available;
    if (iosApp) {
      const upload = ["daex", "apple", "share", ...localFlags, ...(canArchive ? [] : ["--cloud"])];
      const warnings = (Object.keys(app.capabilities) as Array<keyof typeof app.capabilities>)
        .filter((key) => app.capabilities[key]).map((key) => ENTITLEMENT_WARNING_TEMPLATES[key].detail);
      const caveats = [
        "Anyone with the link can install the app, so share it only with people you trust. Sharing again updates the same link.",
        "The first install walks each person through a one-time setup on their iPhone.",
        ...(!canArchive ? [`${BRAND.CLOUD_NAME} builds the app from this checkout. No cloud iPhone time is used.`] : []),
        ...warnings,
      ];
      // A share preview runs here. A peer-only upload could not verify its
      // builder or saved link before publishing, so it is never the builder.
      const noBuilder = !canArchive && !cloudUnsigned
        ? { unavailable: "Needs a Mac or the cloud", setup: ["Turn on a Mac with Xcode.", `Or sign in to ${BRAND.CLOUD_NAME}.`, "Then ask me again."] }
        : null;
      options.push({
        id: "appdrop", label: "Install link",
        subtitle: phone
          ? "Open a link to install it."
          : "Send friends a link.",
        eta: phone ? "5–10 min the first time" : "5–10 min per friend",
        cost: free, recommended: false, publishes: true,
        caveats, requires: [],
        // AppDrop's own setup (APPDROP_IPHONE_SETUP_STEPS), in the person's words.
        needs: phone
          ? [
            "First time, turn on Developer Mode.",
            "That needs one restart.",
            "Add AppDrop’s VPN profile when asked.",
            "It’s only used to install the app.",
            "Any Apple ID works.",
            "A free one needs a refresh every 7 days.",
          ]
          : [
            "Friends turn on Developer Mode once.",
            "And add AppDrop’s VPN profile once.",
            "Free Apple IDs need a weekly refresh.",
          ],
        // Read on the phone itself, the link opens right there.
        ...(phone ? { onPhone: {
          label: "Install with a link",
          subtitle: "Opens here in Safari.",
          needs: [
            "First time, turn on Developer Mode.",
            "That needs one restart.",
            "Add AppDrop’s VPN profile when asked.",
            "It’s only used to install the app.",
            "Any Apple ID works.",
            "A free one needs a refresh every 7 days.",
          ],
        } } : {}),
        ...(needsLane ?? noBuilder ?? {}),
        steps: [
          { label: "Check the build before anything is published", argv: [...upload, "--dry-run", "--text"] },
          { label: "Then create the link (the person's pick of this option is the approval)", argv: [...upload, "--text"] },
        ],
        prefWrite: { slot, value: "appdrop", label: "Install link" },
      });
    }

    // Expo Go on the person's own phone (a preview that runs from this computer).
    if (phone && iosApp) {
      const expoGo = expoGoPhoneOption({ facts, laneId, explicitSubpath, localReady, intent, slot });
      if (expoGo) options.push(expoGo);
    }

    // Watch it in DAEX Mobile: the app runs on this Mac's simulator and the
    // phone streams it live (touch works). Nothing installs, any app, free.
    if (phone && iosApp && facts.host.platform === "darwin") {
      const label = `Stream to ${BRAND.NAME} Mobile`;
      const steps = previewOrTestSteps({
        intent: "preview", app, explicitSubpath, workspaceRoot: input.workspaceRoot, laneId,
        workspaceCli: peerCli, target: { kind: "local" },
      }).map((step) => ({ ...step, argv: [...step.argv.filter((arg) => arg !== "--text"), "--watch-on-phone", "--text"] }));
      options.push({
        id: "watch-in-mobile",
        label,
        subtitle: "Live from your Mac. Nothing to install.",
        needs: [
          `Your Mac’s simulator, streamed to ${BRAND.NAME} on your iPhone.`,
          "Tap and type on it like a phone.",
          "Camera and haptics act like a simulator.",
          "Keep your Mac on while you watch.",
        ],
        // Read on the phone itself: it opens right here.
        onPhone: {
          label: "Stream it here",
          subtitle: "Live from your Mac. Nothing to install.",
          needs: [
            "Your Mac’s simulator, streamed here.",
            "Tap and type on it like a phone.",
            "Camera and haptics act like a simulator.",
            "Keep your Mac on while you watch.",
          ],
        },
        eta: facts.host.hasLaneSimulator ? "About 1 min" : "2–4 min",
        cost: free,
        recommended: false,
        caveats: capsCaveats,
        requires: [],
        ...(needsLane
          ?? (localReady ? null : { unavailable: "No simulator here", setup: ["Install Xcode and an iPhone simulator.", "Then ask me again."] })
          ?? {}),
        steps,
        prefWrite: { slot, value: "watch-in-mobile", label },
      });
    }

    // TestFlight: Apple's own app. Needs the person's paid Apple account;
    // without it, picking it leads to connecting that account first.
    if (iosApp) {
      const connected = facts.asc.connected && !facts.asc.offHere;
      // Whether anything here can build it, connected or not: never a route that dead-ends after sign-in.
      const shipping = resolveMobilePlan({ ...input, intent: "ship", change: false });
      const off = facts.asc.offHere
        ? { unavailable: "Turned off", setup: ["Open Settings › Integrations.", "Turn on App Store Connect.", "Then ask me again."] }
        : shipping?.mode === "block"
          ? { unavailable: "Can’t build it here", setup: [`Needs a Mac with Xcode or ${BRAND.CLOUD_NAME}.`, "Then ask me again."] }
          : null;
      const reviewUpload = { label: "Review the TestFlight upload", argv: ["daex", "apple", "plan", "ship", ...localFlags, "--ask"] };
      options.push({
        id: phone ? "testflight-my-iphone" : "share-testflight",
        label: "TestFlight",
        subtitle: phone
          ? "Apple’s app. Lasts 90 days."
          : "Friends install from Apple’s app.",
        eta: "15–30 min",
        // No DAEX credits, but Apple's paid membership: the badge says so.
        cost: TESTFLIGHT_COST,
        outsideReady: connected,
        recommended: false, publishes: true, caveats: capsCaveats,
        requires: ["Paid Apple Developer membership"],
        needs: [
          "Needs a paid Apple account.",
          connected ? "Yours is connected." : "You connect it the first time.",
          "Apple checks each build in about 5–30 min.",
        ],
        ...(off ?? {}),
        steps: connected ? [reviewUpload] : [
          { label: "Connect the person's Apple account (App Store Connect)", argv: ["daex", "integrations", "connect", "appstore", "--reason", "Send builds to TestFlight"] },
          reviewUpload,
        ],
        prefWrite: { slot, value: "testflight", label: "TestFlight" },
      });
    }

    // A phone that was asleep or out of reach a moment ago may be ready now:
    // the card shows this as the phone row's button.
    if (phone && iosApp && facts.host.platform === "darwin" && !phoneReady) {
      options.push({
        id: "check-again", label: "Check again",
        subtitle: "Looks for your iPhone again.",
        eta: "A few seconds",
        cost: free, recommended: false, caveats: [], requires: [],
        steps: [{ label: "Look for iPhones again", argv: ["daex", "apple", "plan", "my-iphone", ...localFlags, "--ask"] }],
      });
    }

    const available = options.filter((o) => !o.unavailable && o.id !== "check-again");
    const question = QUESTION_TITLE_BY_INTENT[intent];
    const nothing = "Nothing can deliver this app right now. Check the app folder, connect an iPhone to a Mac, or check your DAEX Cloud plan.";
    if (!available.length && options.some(settable)) {
      return finalize({
        mode: "ask", why: [...notices, SETUP_ONLY_WHY].join(" "),
        options: options.some((o) => o.id === "check-again") ? options : [...options, checkAgainOption(intent, laneId, explicitSubpath, input.targetPreference)],
        rememberSlot: slot, supportsSpendConsent: false,
      });
    }
    if (!available.length) {
      return finalize({
        mode: "block", why: [...notices, nothing].join(" "), options: [], rememberSlot: slot, supportsSpendConsent: false,
        block: {
          code: "no_delivery_target", message: nothing,
          nextSteps: [...notices, ...options.filter((o) => o.unavailable && o.setup?.length).map((o) => `${o.label} (${o.unavailable}): ${o.setup!.join(" ")}`)],
        },
      });
    }
    // The quickest working route leads: a ready phone, else the install link.
    const lead = available.find((o) => o.recommended) ?? available.find((o) => o.id === "appdrop") ?? available[0]!;
    const saved = facts.preferences.resolved[slot];
    const remembered = saved && !input.change ? findMatchingOption(available, saved.value) : null;
    const preferred = remembered ?? (phone && facts.physicalIphone.savedUdid
      ? available.find((o) => o.id === `physical-iphone:${facts.physicalIphone.savedUdid}`) ?? null : null) ?? lead;
    const ordered = options.map((o) => ({ ...o, recommended: o === preferred }));
    // A remembered choice is used without a card; the chat shows a receipt.
    if (remembered) {
      return finalize({
        mode: "auto", why: `Using your saved choice: ${remembered.label}.`, options: ordered,
        chosen: { optionId: remembered.id, source: "saved-pref" },
        rememberSlot: slot, supportsSpendConsent: false,
      });
    }
    return finalize({
      mode: "ask",
      why: [...notices, question].join(" "),
      options: ordered,
      rememberSlot: slot,
      supportsSpendConsent: false,
    });
  }

  // 5. SHIP intent (App Store / TestFlight release)
  if (facts.asc.offHere) {
    return finalize({
      mode: "block",
      why: "App Store Connect is turned off on this computer.",
      options: [],
      rememberSlot: "release_host",
      supportsSpendConsent: false,
      block: {
        code: "asc_off_here",
        message: "App Store Connect access is disabled for this computer in Settings.",
        nextSteps: ["Enable this computer in Settings › Integrations › App Store Connect › Computers, or ship from an enabled Mac."],
      },
    });
  }

  const connected = facts.asc.connected;
  const teams = facts.asc.teams ?? [];
  const selectedId = facts.asc.boundTeamId ?? facts.preferences.resolved.apple_team_id?.value;
  const multiple = connected && facts.asc.multiTeamUnbound && !selectedId;
  const selected = selectedId ?? facts.asc.defaultTeamId;
  const missing = connected && ((multiple && teams.length < facts.asc.teamCount)
    || (selectedId && teams.length > 0 && !teams.some((team) => team.id === selectedId)));
  if (missing) {
    const message = "Could not verify the selected App Store Connect team. Check this project's team in Settings before uploading.";
    return finalize({
      mode: "block", why: message, options: [], rememberSlot: null, supportsSpendConsent: false,
      block: { code: "asc_team_unavailable", message, nextSteps: ["Refresh the connected teams and plan again."] },
    });
  }

  const releaseBuild = buildFlags(input.build);
  const shipFlags = [...laneFlags(laneId), ...pathFlags(explicitSubpath), ...releaseBuild];
  const planShipAgain = { label: "Check the release again", argv: ["daex", "apple", "plan", "ship", ...shipFlags, "--ask"] };
  const fixOptions: MobilePlanOption[] = [];
  const fix = (id: string, check: MobilePlanCheck["id"], label: string, steps: MobilePlanStep[], caveats: string[] = []): string => {
    fixOptions.push({
      id, label, subtitle: label, recommended: false,
      cost: { kind: "free", label: "Free", requiresSpendConsent: false },
      // The person's click on this line is their consent for this one change, never an upload.
      caveats: ["The person's click is consent for this one change only. Never upload as part of it.", ...caveats],
      requires: [], fixes: check, steps,
    });
    return id;
  };

  // What must be true before anything uploads, from the release's own checks.
  const checklist: MobilePlanCheck[] = [];
  checklist.push(connected
    ? { id: "account", label: "Apple account connected", ok: true }
    : {
      id: "account", label: "Connect your Apple account.", ok: false, fixLabel: "Connect",
      fixOptionId: fix("connect-asc", "account", "Connect your Apple Developer account", [{
        label: "Connect App Store Connect",
        argv: ["daex", "integrations", "connect", "appstore", "--reason", "Sign and upload builds to TestFlight"],
      }, planShipAgain]),
    });
  const bundleId = facts.app.bundleIdentifier?.trim() || null;
  const appName = appDisplayName(facts.app);
  const bundleOk = Boolean(bundleId && !isPlaceholderBundleId(bundleId));
  // An ID this plan could read, or a static Expo config with none (the
  // release refuses that). One set at build time (a dynamic app.config, an
  // xcconfig variable) is the release's own check.
  const expoApp = facts.app.stack === "expo-go-compatible" || facts.app.stack === "native-expo";
  if (bundleId || (expoApp && facts.app.dynamicConfigState === "none")) {
    checklist.push(bundleOk
      ? { id: "bundle-id", label: "Your app has its own ID", ok: true }
      : {
        id: "bundle-id",
        label: bundleId ? "App still has a placeholder ID" : "Your app needs its own ID.",
        ok: false, fixLabel: "Fix it for me",
        fixOptionId: fix("fix-bundle-id", "bundle-id", "Give the app its own ID", [planShipAgain], [
          `Propose a real reverse-DNS bundle ID (like com.<their name>.${appName.toLowerCase().replace(/[^a-z0-9]/g, "") || "app"}), tell the person which one in one line, set it in the project (expo.ios.bundleIdentifier in app.json, or PRODUCT_BUNDLE_IDENTIFIER in Xcode), then check the release again.`,
        ]),
      });
  }
  // The Team ID Xcode signs with: the project's own, else the one Apple has
  // for the App Store Connect team that uploads.
  const developerTeams = facts.asc.developerTeams ?? {};
  const signingTeam = facts.asc.appRecordTeamId ? developerTeams[facts.asc.appRecordTeamId] : Object.values(developerTeams)[0];
  const appleAnswered = facts.asc.appRecord === "found" || facts.asc.appRecord === "missing";
  if (connected && facts.app.release?.developmentTeam === null && appleAnswered) {
    checklist.push(signingTeam
      ? { id: "signing-team", label: `Signs with Apple team ${signingTeam.id}`, ok: true }
      : {
        id: "signing-team", label: "No Apple team set for signing.", ok: false, fixLabel: "Fix it for me",
        fixOptionId: fix("fix-signing-team", "signing-team", "Set the Apple team that signs", [planShipAgain], [
          `The project names no team and Apple's answer had none. ${facts.asc.appRecord === "missing" ? "Create the app first: that gives its bundle ID a team, and the next check finds it. Otherwise ask" : "Ask"} `
            + `the person for their ten-character Team ID (developer.apple.com › Membership), then set ${expoApp ? "expo.ios.appleTeamId in app.json" : "DEVELOPMENT_TEAM on each target"}. Never guess one or reuse another project's.`,
        ]),
      });
  }
  if (connected && bundleOk && facts.asc.appRecord) {
    const record = facts.asc.appRecord;
    // Several teams: the team this record was read for, by name.
    const recordTeamName = (facts.asc.teams?.length ?? facts.asc.teamCount) > 1 && facts.asc.appRecordTeamId
      ? facts.asc.teams?.find((team) => team.id === facts.asc.appRecordTeamId)?.name ?? facts.asc.appRecordTeamId : null;
    checklist.push(record === "found"
      ? { id: "app-record", label: "Your app is in App Store Connect", ok: true }
      : record === "missing"
        ? {
          id: "app-record", label: "App isn’t in App Store Connect yet.", ok: false, fixLabel: "Set it up for me",
          // Creating the app needs the computer's own asc login, which only the person can turn on.
          fixOptionId: facts.asc.allowLocalAscLogin === false ? fix("fix-asc-app", "app-record", "Allow local asc login, then create the app", [planShipAgain], [
            `Nothing can be created yet: "Use this ${facts.host.platform === "darwin" ? "Mac" : "computer"}'s local asc login" is off, and only the person can turn it on. `
              + "Give them this link, daex://settings/integrations.appstore (Settings › Integrations › App Store Connect), and wait for them. "
              + "Then plan again: this line's fix creates the app.",
            "Or they can create the app themselves at appstoreconnect.apple.com › Apps › +.",
          ]) : fix("fix-asc-app", "app-record", "Create the app in App Store Connect", [
            // The web session creates under whichever team it has selected: with several, check it first.
            ...(recordTeamName ? [{ label: `Check the Apple web session is on ${recordTeamName}`, argv: ["daex", "asc", "web", "auth", "status"] }] : []),
            { label: `Create the App Store Connect app record for ${bundleId}`, argv: ["daex", "asc", "web", "apps", "create", "--name", appName, "--bundle-id", bundleId!, "--sku", bundleId!.replace(/[^A-Za-z0-9]/g, "").toUpperCase().slice(0, 40)] },
            planShipAgain,
          ], [
            "Creating the app record needs the person's Apple web session; follow daex-asc to sign in if asked.",
            ...(recordTeamName ? [`Create it only when the web session is on ${recordTeamName}. On another team, or if you can't tell, create nothing: ask the person to switch to ${recordTeamName} in App Store Connect on the web, then check again.`] : []),
          ]),
        }
        : record === "key-refused"
          ? {
            id: "app-record", label: "Apple refused your key. Reconnect.", ok: false, fixLabel: "Reconnect",
            fixOptionId: fix("reconnect-asc", "app-record", "Reconnect your Apple account", [{
              label: "Reconnect App Store Connect",
              argv: ["daex", "integrations", "connect", "appstore", "--reason", "Apple refused the saved key"],
            }, planShipAgain]),
          }
          : {
            id: "app-record", label: "Couldn’t reach App Store Connect.", ok: false, fixLabel: "Check again",
            fixOptionId: fix("recheck-asc", "app-record", "Check App Store Connect again", [planShipAgain]),
          });
  }
  if (facts.app.release?.exportComplianceDeclared === false) {
    checklist.push({
      id: "export-compliance", label: "Encryption question not answered", ok: false, fixLabel: "Answer it for me",
      fixOptionId: fix("fix-export-compliance", "export-compliance", "Answer Apple's encryption question", [planShipAgain], [
        "Set ITSAppUsesNonExemptEncryption to NO (expo.ios.config.usesNonExemptEncryption: false in app.json, or the Info.plist key) when the app uses only standard HTTPS and Apple's own encryption. If it ships its own encryption, ask the person first.",
      ]),
    });
  }
  if (facts.app.release?.appIconPresent === false) {
    checklist.push({
      id: "app-icon", label: "Your app needs an App Store icon.", ok: false, fixLabel: "Make one for me",
      fixOptionId: fix("fix-app-icon", "app-icon", "Add an App Store icon", [planShipAgain], [
        "Add a 1024×1024 App Store icon (the AppIcon set, or expo.icon in app.json), show the person what you made, then check the release again.",
      ]),
    });
  }
  const blocked = checklist.some((check) => !check.ok);

  // Carry a one-time issuer choice in the actual release, never in an
  // unrelated ASC listing. A team's name only when it is that team's: never
  // the default's name on another team's upload.
  const choices = multiple ? teams : [{ id: selected, name: teams.find((team) => team.id === selected)?.name
    ?? (selected && selected === facts.asc.boundTeamId ? facts.asc.boundTeamName : null)
    ?? (selected && selected === facts.asc.defaultTeamId ? facts.asc.defaultTeamName : null) }];
  const nameCounts = new Map<string, number>();
  for (const team of choices) if (team.name) nameCounts.set(team.name, (nameCounts.get(team.name) ?? 0) + 1);
  const shipOptions: MobilePlanOption[] = [];
  // Old probes only report Kind B, which cannot establish Free release support.
  const cloudBuilder = (input.eligibility?.capabilities.signedRelease.eligible
    ?? (facts.cloudIphone.planRulesId === "paid" && facts.cloudIphone.kindB === "ok"))
    && cloudIphoneSupportsAppPlatform(facts.app)
    // The cloud refuses a configuration name its build command can't carry ("App Store"): a Mac builds it.
    && (!input.build?.configuration || CLOUD_BUILD_CONFIGURATION.test(input.build.configuration));
  const caveats = [...capsCaveats, "Confirm the app, signing team and TestFlight upload before running release."];
  if (blocked) caveats.unshift("Not while any readiness line is open: nothing uploads until every line is ok.");
  if (releaseBuild.length) {
    caveats.push(`The readiness lines read the project's default app target. Run the release command with --dry-run in place of --upload first. On a Mac it checks ${releaseBuild.join(" ")} itself; a cloud release checks that only in its build.`);
  } else {
    caveats.push("This builds the default scheme with the Release configuration. If the app ships from another one, plan again with --scheme <name> --configuration <name>.");
  }
  if (facts.app.existingTooling.easJson) caveats.push("Found eas.json. This release uses App Store Connect directly.");
  if (facts.app.existingTooling.matchfile) caveats.push("Found a Fastlane Matchfile in this repository.");
  for (const id of facts.asc.appGroupsOff ?? []) {
    caveats.push(`${id} uses App Groups, but App Groups is off for it at Apple. The upload may fail to sign; turn it on for that ID (developer.apple.com › Identifiers).`);
  }
  // The cloud release runner shares the XcodeGen step with the unsigned
  // builder. A Mac release still needs an existing project or workspace.
  // A Mac can archive even when it has no simulator runtime.
  const cloudMacHost = facts.host.readiness === "cloud-mac" || (facts.host.isCloudHost && facts.host.platform === "darwin");
  const localMac = canArchive && !xcodeGen
    ? [{ id: "release-local-mac", name: cloudMacHost ? `${BRAND.CLOUD_NAME} Mac` : facts.host.machineName || "This Mac", machine: null, machineKey: facts.host.machineKey, off: null }]
    : [];
  const destinations: Array<{ id: string; name: string; machine: string | null; machineKey: string | null; off: { unavailable: string; setup: string[] } | null }> = [
    ...(cloudBuilder ? [{ id: "release-cloud", name: BRAND.CLOUD_NAME, machine: "cloud", machineKey: null, off: null }] : []),
    ...(cloudMacHost ? [] : localMac),
    ...(xcodeGen ? [] : facts.fleet.peers.filter((peer) => !peer.isCloudMac)).map((peer) => ({
      id: `release-peer-mac:${peer.machineKey}`, name: peer.name, machine: peer.machineKey, machineKey: peer.machineKey, off: peerUnavailable(peer),
    })),
    ...(cloudMacHost ? localMac : []),
  ];
  // The person confirms an upload, so the card names a build that isn't the default one.
  const buildLine = [
    ...(input.build?.scheme ? [` Scheme: ${input.build.scheme}.`] : []),
    ...(input.build?.configuration ? [` Configuration: ${input.build.configuration}.`] : []),
  ].join("");
  const cloudNote = "Cloud release uploads the checkout and signs only with the default App Store Connect team in the account vault.";
  const keyOff = connected && (facts.asc.storage === "device" || facts.asc.cloudAllowed === false);
  for (const team of choices) {
    // Not connected yet: the cloud signs with the default team once there is one.
    const cloudAllowed = !connected || (!keyOff && team.id && team.id === facts.asc.defaultTeamId);
    // Two teams with one name stay apart by their id.
    const teamLabel = team.name
      ? ((nameCounts.get(team.name) ?? 0) > 1 && team.id ? `${team.name} (${team.id})` : team.name)
      : team.id ? `team ${team.id}` : "your Apple team";
    for (const destination of destinations) {
      const { machine, name } = destination;
      const cloud = destination.id === "release-cloud";
      const local = destination.id === "release-local-mac";
      const billedMac = local && cloudMacHost;
      const keyUnavailable = (cloud || billedMac) && keyOff
        ? { unavailable: "Key unavailable", setup: facts.asc.storage === "device" ? [
          "Your App Store Connect key is only on this computer.",
          `Sign in to ${BRAND.NAME}.`,
          "Open Settings › Integrations.",
          "Reconnect App Store Connect.",
          "Then ask me again.",
        ] : [
          `App Store Connect is off for ${BRAND.CLOUD_NAME}.`,
          "Open Settings › Integrations.",
          "Choose App Store Connect › Computers.",
          `Allow ${BRAND.CLOUD_NAME}.`,
          "Then ask me again.",
        ] }
        : null;
      // Another team can become the default in Settings.
      const teamOff = cloud && !cloudAllowed && multiple && team.id && !keyOff
        ? { unavailable: "Default team only", setup: [
          `${BRAND.CLOUD_NAME} uses your default team.`,
          "Open Settings › Integrations.",
          `Make ${teamLabel} the default.`,
          "Then ask me again.",
        ] }
        : null;
      if (cloud && !cloudAllowed && !teamOff && !keyUnavailable) continue;
      // Each team's own app record: one team's record never makes another team's row ready.
      // (The checklist already covers the team it was read for.)
      const signTeam = cloud ? facts.asc.defaultTeamId : team.id;
      const record = multiple && signTeam && signTeam !== facts.asc.appRecordTeamId ? facts.asc.appRecordByTeam?.[signTeam] : undefined;
      const recordOff = !record || record === "found" ? null
        : record === "missing"
          ? { unavailable: "Not on this team", setup: ["Your app isn’t on this team yet.", "Ask me to add it to this team.", "Then ask me again."] }
          : record === "key-refused"
            ? { unavailable: "Key refused", setup: ["Open Settings › Integrations.", "Reconnect App Store Connect.", "Then ask me again."] }
            : { unavailable: "Couldn’t check", setup: ["Couldn’t reach App Store Connect.", "Then ask me again."] };
      const developerTeam = signTeam ? developerTeams[signTeam] : undefined;
      const argv = [
        ...(machine ? peerCli : ["daex"]), "apple", "release", "--upload",
        ...(machine ? ["--machine", machine] : laneFlags(laneId)), ...pathFlags(explicitSubpath), ...releaseBuild,
        ...(!cloud && team.id ? ["--team", team.id] : []),
        ...(developerTeam ? ["--team-id", developerTeam.id] : []), "--text",
      ];
      shipOptions.push({
        id: multiple ? `${destination.id}:team:${team.id}` : destination.id,
        // (A single team's id stays the destination's, so a saved release host matches; its argv
        // carries --team, and a late answer is refused when that argv changed: `sameRoute`.)
        label: cloud ? `${BRAND.NAME} builds it for you` : billedMac ? name : local && !facts.host.machineName ? "On your Mac" : formatOnMachineLabel(name),
        subtitle: cloud
          ? `No Mac needed.${buildLine}`
          : `${billedMac ? "Uses this chat’s Mac." : "Builds and uploads. Keep it on."}${buildLine}`,
        eta: cloud ? "Under 30 min" : "15–30 min",
        needs: cloud
          ? ["Uses your default App Store Connect team.", "Shares the monthly build limit with install links.", "Then Apple checks it."]
          : ["About 15–30 minutes.", "Then Apple checks it."],
        recommended: false,
        cost: billedMac
          ? { kind: "credits", label: "Uses credits", requiresSpendConsent: true }
          : { kind: "free", label: cloud ? "No credits" : "Free", requiresSpendConsent: false },
        publishes: true,
        // The team it signs with: a cloud release's command doesn't name it.
        routeKey: `team:${(cloud ? facts.asc.defaultTeamId : team.id) ?? ""}`,
        // Several teams: the card shows one team's rows at a time, by this.
        ...(multiple && team.id ? { team: { id: team.id, label: teamLabel } } : {}),
        ...(destination.machineKey ? { machineKey: destination.machineKey } : {}),
        ...(destination.off ?? keyUnavailable ?? teamOff ?? recordOff ?? {}),
        caveats: [...caveats, ...(cloudBuilder && !cloudAllowed ? [cloudNote] : []),
          ...(developerTeam?.source === "app-id-prefix"
            ? [`Team ID ${developerTeam.id} is the bundle ID's App ID prefix. On an older Apple account the two can differ: check developer.apple.com › Membership if signing finds no such team.`] : []),
          ...(machine && !cloud ? ["Verify the selected App Store Connect key is available on the destination Mac."] : [])],
        requires: ["Apple Developer signing and App Store Connect upload access"],
        steps: [{ label: `Archive, sign and upload to TestFlight with ${teamLabel}`, argv }],
        prefWrite: multiple && team.id
          ? { slot: "apple_team_id", value: team.id, label: teamLabel }
          : { slot: "release_host", value: destination.id, label: name },
      });
    }
  }
  const usable = shipOptions.filter((option) => !option.unavailable);
  // Nothing to build on yet, but a place can be set up: the card shows how.
  const setupOnly = !usable.length && shipOptions.some(settable);
  if (!usable.length && !setupOnly) {
    if (xcodeGen && !cloudBuilder) {
      const message = "Generate the Xcode project before signing a release on a Mac.";
      return finalize({ mode: "block", why: message, options: [], rememberSlot: null, supportsSpendConsent: false,
        block: { code: "missing_xcode_project", message, nextSteps: [] } });
    }
    if (shipOptions.length && shipOptions.every((option) => option.unavailable === "Not on this team")) {
      const message = "This app isn't in App Store Connect on any connected team.";
      return finalize({ mode: "block", why: message, options: [], rememberSlot: null, supportsSpendConsent: false,
        block: { code: "asc_app_missing", message, nextSteps: ["Create the app record on the team you ship with (daex-asc), then plan again."] } });
    }
    const message = cloudBuilder ? cloudNote : "Cloud builds aren’t available here right now.";
    return finalize({
      mode: "block", why: message, options: [], rememberSlot: null, supportsSpendConsent: false,
      block: {
        code: cloudBuilder ? "cloud_default_team_required" : "no_release_host",
        message, nextSteps: ["Bring a Mac with Xcode and the correct App Store Connect key online."],
      },
    });
  }
  const rememberSlot = multiple ? "apple_team_id" : "release_host";
  const savedRelease = facts.preferences.resolved.release_host;
  const remembered = !multiple && savedRelease && !input.change ? findMatchingOption(usable, savedRelease.value) : null;
  const preferred = remembered ?? (multiple ? null : usable[0] ?? null);
  const options = [...shipOptions.map((o) => ({ ...o, recommended: o === preferred })), ...fixOptions,
    ...(setupOnly ? [checkAgainOption("ship", laneId, explicitSubpath, undefined, input.build)] : [])];
  const extras = { explainer: TESTFLIGHT_EXPLAINER, checklist };
  // A remembered build place is preselected, never sent on its own: each
  // upload is its own Send on the card.
  return finalize({
    mode: "ask",
    why: setupOnly ? SETUP_ONLY_WHY : blocked
      ? `Before uploading: ${checklist.filter((c) => !c.ok).map((c) => c.label).join(" ")} Each line's fix is an option; nothing uploads until all are ok.`
      : multiple ? `Choose the App Store Connect team and release host. ${cloudNote}`
        : remembered ? `${remembered.label} is the person's saved build place; they confirm each upload on the card.`
          : "Confirm where to archive, sign and upload to TestFlight.",
    options,
    rememberSlot,
    supportsSpendConsent: usable.some((option) => option.cost.requiresSpendConsent),
    ...extras,
  });
}

/* ───────────────────────── Non-Technical Question Card Builder ───────────────────────── */

/** The title when the agent chose the app: it names that app, so a wrong one is caught on the card. */
const NAMED_QUESTION_BY_INTENT: Record<MobilePlanIntent, (app: string) => string> = {
  preview: (app) => `Where should I open the ${app} app?`,
  "my-iphone": (app) => `How do you want to test the ${app} app?`,
  share: (app) => `How do you want to share the ${app} app?`,
  ship: (app) => `Send the ${app} app to TestFlight`,
  test: (app) => `Where should I test the ${app} app?`,
};

const QUESTION_TITLE_BY_INTENT: Record<MobilePlanIntent, string> = {
  preview: "Where should I open your app?",
  "my-iphone": "How do you want to test the app on your phone?",
  share: "How do you want to share it?",
  ship: "Send your app to TestFlight",
  test: "Where should I run the tests?",
};

/** The owner's title, shortened only for a card too narrow to show it whole. */
const QUESTION_NARROW_BY_INTENT: Partial<Record<MobilePlanIntent, string>> = {
  "my-iphone": "How do you want to test on your phone?",
};

/** One option as the card shows it. */
function cardOption(opt: MobilePlanOption): ApplePlanCardMetadata["options"][number] {
  return {
    id: opt.id,
    label: opt.label,
    // One plain line on the card; the setup and fine print fold away under its "?".
    subtitle: opt.subtitle,
    ...(opt.needs?.length || opt.cardNote ? { needs: [...(opt.needs ?? []), ...(opt.cardNote ? [opt.cardNote] : [])] } : {}),
    ...(opt.eta ? { eta: opt.eta } : {}),
    costKind: opt.cost.kind,
    costBadge: opt.cost.label,
    ...(opt.cost.outsideAccount ? { costOutside: true } : {}),
    // Said either way, so a card can tell "not connected" from an older brain.
    ...(opt.cost.outsideAccount ? { outsideReady: opt.outsideReady === true } : {}),
    ...(opt.onPhone ? { onPhone: opt.onPhone } : {}),
    ...(opt.team ? { team: opt.team } : {}),
    recommended: opt.recommended,
    requiresSpendConsent: opt.cost.requiresSpendConsent,
    ...(opt.unavailable ? { unavailable: opt.unavailable } : {}),
    ...(opt.unavailable && opt.setup?.length ? { setup: opt.setup } : {}),
    ...(opt.machineKey ? { machineKey: opt.machineKey } : {}),
    ...(opt.canAlwaysAllowChecks === true ? { canAlwaysAllowChecks: true } : {}),
    ...(opt.fixes ? { fix: true } : {}),
    ...(opt.publishes ? { publishes: true } : {}),
  };
}

export function buildApplePlanCardMetadata(plan: MobilePlan): ApplePlanCardMetadata {
  const { appName } = plan;
  const question = appName ? NAMED_QUESTION_BY_INTENT[plan.intent](appName) : QUESTION_TITLE_BY_INTENT[plan.intent];
  const questionNarrow = appName
    ? question.replace(`the ${appName} app`, () => appName) : QUESTION_NARROW_BY_INTENT[plan.intent];
  const simulatorModel = cardSimulatorModel(plan);
  // No note under the question: a reason (a Mac offline, a changed price)
  // lives on its own row, as that row's status and setup steps.
  return {
    v: 1,
    planId: plan.planId,
    intent: plan.intent,
    question,
    ...(questionNarrow ? { questionNarrow } : {}),
    ...(appName ? { appName } : {}),
    ...(plan.explainer ? { explainer: plan.explainer } : {}),
    ...(plan.checklist?.length
      ? {
        checklist: plan.checklist.map((check) => ({
          label: check.label,
          ok: check.ok,
          ...(!check.ok && check.fixOptionId ? { fixOptionId: check.fixOptionId } : {}),
          ...(!check.ok && check.fixLabel ? { fixLabel: check.fixLabel } : {}),
        })),
      }
      : {}),
    options: plan.options.map(cardOption),
    canRemember: plan.remember.supportsLaneDefault,
    rememberScopeLabel: plan.remember.defaultScope === "lane" ? "Use this next time" : "Use this next time in this project",
    defaultSpendCapMinutes: APPLE_PLAN_DEFAULT_SPEND_CAP_MIN_PER_DAY,
    ...(simulatorModel ? { simulatorModel } : {}),
  };
}

/** What the chat says when a remembered choice runs: "Opening on Mac Studio". */
function receiptAction(intent: MobilePlanIntent, option: MobilePlanOption): string {
  if (option.id === "appdrop") return "Making an install link";
  if (option.id.includes("testflight")) return "Sending to TestFlight";
  if (option.id === "expo-go-phone") return "Opening in Expo Go";
  if (option.id === "watch-in-mobile") return `Streaming to ${BRAND.NAME} Mobile`;
  if (intent === "ship") return `Sending to TestFlight ${option.label.replace(/^On /, "from ").replace(/^In /, "from ")}`;
  if (intent === "test") return `Running tests on ${option.label}`;
  if (intent === "my-iphone") return `Installing on ${option.label}`;
  return `Opening on ${option.label}`;
}

/**
 * The one-line receipt a remembered choice leaves in the chat ("Opening on
 * DAEX Cloud iPhone · 5 credits/min"), with Change to reopen the card. The
 * card it records is already answered: nothing waits on it.
 */
export function buildApplePlanReceiptMetadata(plan: MobilePlan): ApplePlanCardMetadata | null {
  const option = plan.chosen ? plan.options.find((o) => o.id === plan.chosen!.optionId) ?? null : null;
  if (!option || (plan.chosen?.source !== "saved-pref" && plan.chosen?.source !== "auto")) return null;
  const price = option.cost.kind === "credits" ? option.cost.label : null;
  // A new lane device is made: the receipt names the model it will be.
  const line = cardSimulatorModel(plan);
  const model = line?.optionIds.includes(option.id) ? line.current?.label ?? null : null;
  const { simulatorModel: _line, ...card } = buildApplePlanCardMetadata(plan);
  return {
    ...card,
    options: [cardOption(option)],
    canRemember: false,
    receipt: [receiptAction(plan.intent, option), plan.appName, model, price].filter(Boolean).join(" · "),
  };
}

/* ───────────────────────── Release Readiness From Disk ───────────────────────── */

const RELEASE_SCAN_SKIP = new Set(["node_modules", ".git", ".ade", ".daex", "DerivedData", "build", "dist", "Pods", ".expo", "android"]);

/** Files under `root` (depth-limited, dependency folders skipped) whose name passes `wanted`. */
async function findReleaseFiles(root: string, wanted: (name: string) => boolean, depth = 4, budget = { dirs: 200 }): Promise<string[]> {
  if (depth < 0 || budget.dirs <= 0) return [];
  budget.dirs -= 1;
  const entries = await fs.promises.readdir(root, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
  const out: string[] = [];
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isFile() && wanted(entry.name)) out.push(full);
    else if (entry.isDirectory() && !RELEASE_SCAN_SKIP.has(entry.name) && !entry.name.endsWith(".xcassets")) {
      // An Xcode project's settings live inside its bundle folder.
      if (entry.name.endsWith(".xcodeproj")) {
        const pbx = path.join(full, "project.pbxproj");
        if (wanted("project.pbxproj") && fs.existsSync(pbx)) out.push(pbx);
        continue;
      }
      out.push(...await findReleaseFiles(full, wanted, depth - 1, budget));
    }
  }
  return out;
}

/**
 * Two release-blocking checks the disk can answer anywhere (Windows too):
 * Apple's encryption question (export compliance) and the App Store icon.
 * Null when this app's setup can't tell (a dynamic Expo config, another stack).
 */
async function readReleaseDiskFacts(appRoot: string, stack: AppleAppStack, bundleId: string | null = null): Promise<NonNullable<MobilePlanFacts["app"]["release"]>> {
  if (stack === "expo-go-compatible" || stack === "native-expo") {
    const appJson = await readJsonOrNull<{ expo?: { icon?: unknown; ios?: { icon?: unknown; infoPlist?: Record<string, unknown>; config?: { usesNonExemptEncryption?: unknown } } } }>(path.join(appRoot, "app.json"));
    const dynamic = ["app.config.js", "app.config.ts", "app.config.cjs", "app.config.mjs"].some((name) => fs.existsSync(path.join(appRoot, name)));
    const declared = appJson?.expo?.ios?.config?.usesNonExemptEncryption !== undefined
      || appJson?.expo?.ios?.infoPlist?.ITSAppUsesNonExemptEncryption !== undefined;
    const icon = [appJson?.expo?.ios?.icon, appJson?.expo?.icon].find((value): value is string => typeof value === "string" && value.trim().length > 0);
    // A file, as the release's own check wants: a folder is no icon.
    const iconPresent = icon ? fs.statSync(path.resolve(appRoot, icon.trim()), { throwIfNoEntry: false })?.isFile() === true : false;
    // A committed ios/ project can already carry both in its native settings.
    const nativeDir = path.join(appRoot, "ios");
    const native = (!declared || !iconPresent) && fs.existsSync(nativeDir) ? await readNativeReleaseFacts(nativeDir, bundleId) : null;
    const settle = (fromAppJson: boolean, fromNative: boolean | null | undefined): boolean | null =>
      fromAppJson || fromNative === true ? true : dynamic || (native && fromNative === null) ? null : false;
    return {
      exportComplianceDeclared: settle(declared, native?.exportComplianceDeclared),
      appIconPresent: settle(iconPresent, native?.appIconPresent),
    };
  }
  if (stack !== "swiftui-xcode") return { exportComplianceDeclared: null, appIconPresent: null };
  return readNativeReleaseFacts(appRoot, bundleId);
}

/** The app target that ships as `bundleId`, or the project's only iPhone app when no ID is known. */
function releaseAppTarget(project: XcodeProjectFile, bundleId: string | null) {
  const apps = applicationTargets(project);
  const settingsOf = (target: (typeof apps)[number]) => releaseConfiguration(target)?.settings ?? {};
  if (bundleId) return apps.find((target) => iosBuildSetting(settingsOf(target), "PRODUCT_BUNDLE_IDENTIFIER") === bundleId) ?? null;
  const iphone = iphoneApplicationTargets(project);
  return iphone.length === 1 ? iphone[0]! : null;
}

/** A path build setting (`INFOPLIST_FILE`, `CODE_SIGN_ENTITLEMENTS`) on disk; null when a variable hides it or it is on another computer. */
function settingPath(projectDir: string, value: string): string | null {
  const file = value.replace(/^\$[({](?:SRCROOT|PROJECT_DIR)[)}]\//, "");
  return file.includes("$") || isForeignUncPath(projectDir, file) ? null : path.resolve(projectDir, file);
}

/**
 * Whether the app's own target (by its bundle ID) declares Apple's encryption
 * answer, in its build settings or its Info.plist: a sibling target's answer
 * is not the release's. Null when the target or its plist can't be read.
 */
async function appTargetDeclaresEncryption(projects: DiskProject[], bundleId: string, inheritable: boolean): Promise<boolean | null> {
  for (const { dir, project } of projects) {
    const target = releaseAppTarget(project, bundleId);
    const configuration = target ? releaseConfiguration(target) : null;
    if (!configuration) continue;
    if (Object.entries(configuration.settings).some(([key, value]) => /ITSAppUsesNonExemptEncryption/.test(key) && value)) return true;
    // Missing from the target and its plist: no answer, unless an .xcconfig may hand it down (unknown then).
    const missing = inheritable || configuration.unreadConfigFile ? null : false;
    const plist = iosBuildSetting(configuration.settings, "INFOPLIST_FILE");
    if (!plist) return missing;
    const file = settingPath(dir, plist);
    const text = file ? await fs.promises.readFile(file, "utf8").catch(() => null) : null;
    if (text == null) return null;
    return /ITSAppUsesNonExemptEncryption/.test(text) ? true : missing;
  }
  return null;
}

type DiskProject = { dir: string; project: XcodeProjectFile };

/** Every Xcode project under `root` this can read, dependency folders skipped. */
async function readDiskProjects(root: string): Promise<DiskProject[]> {
  const files = await findReleaseFiles(root, (name) => name === "project.pbxproj");
  return files.flatMap((file) => {
    const container = path.dirname(file);
    const project = readXcodeProject(container);
    return project ? [{ dir: path.dirname(container), project }] : [];
  });
}

/**
 * What signing the app needs, read from the project each time (Windows too):
 * its Developer Team ID, and the bundle IDs of the targets that use App
 * Groups. `team` is null when the project names none, and undefined when
 * something here can't show it (an app.config, an .xcconfig out of the repo).
 */
async function readSigningFacts(appRoot: string, stack: AppleAppStack, bundleId: string | null): Promise<{ team: string | null | undefined; appGroupBundleIds: string[] }> {
  const expo = stack === "expo-go-compatible" || stack === "native-expo";
  const projects = await readDiskProjects(appRoot);
  const appGroupBundleIds = new Set<string>();
  let team: string | null | undefined;
  for (const { dir, project } of projects) {
    const app = releaseAppTarget(project, bundleId);
    if (!app) continue;
    const configuration = releaseConfiguration(app);
    const written = iosBuildSetting(configuration?.settings ?? {}, "DEVELOPMENT_TEAM");
    team = literalTeamId(written) ?? (written || !configuration || configuration.unreadConfigFile ? undefined : null);
    for (const target of project.targets) {
      const settings = releaseConfiguration(target)?.settings ?? {};
      const id = literalBundleId(iosBuildSetting(settings, "PRODUCT_BUNDLE_IDENTIFIER"));
      const entitlements = iosBuildSetting(settings, "CODE_SIGN_ENTITLEMENTS");
      const file = entitlements ? settingPath(dir, entitlements) : null;
      if (!id || !file) continue;
      const text = await fs.promises.readFile(file, "utf8").catch(() => "");
      if (/com\.apple\.security\.application-groups/.test(text)) appGroupBundleIds.add(id);
    }
    break;
  }
  if (expo) {
    const appJson = await readJsonOrNull<{ expo?: { ios?: { appleTeamId?: unknown } } }>(path.join(appRoot, "app.json"));
    const named = appJson?.expo?.ios?.appleTeamId;
    const dynamic = ["app.config.js", "app.config.ts", "app.config.cjs", "app.config.mjs"].some((name) => fs.existsSync(path.join(appRoot, name)));
    // A committed ios/ project signs with its own team; without one, prebuild writes app.json's.
    if (!team) team = (typeof named === "string" ? literalTeamId(named) : null) ?? (dynamic || (projects.length && team === undefined) ? undefined : null);
  } else if (!projects.length) {
    // XcodeGen: the team is plain text in the spec, or a file or variable this doesn't follow.
    const spec = await fs.promises.readFile(path.join(appRoot, "project.yml"), "utf8").catch(() => null);
    const written = spec ? [...spec.matchAll(/^\s*["']?DEVELOPMENT_TEAM["']?\s*:\s*["']?([^"'\s#]*)/gm)].map((match) => match[1]!) : [];
    team = written.length && new Set(written).size === 1 ? literalTeamId(written[0]) ?? undefined
      : spec && !written.length && !/^\s*(?:configFiles|include)\s*:/m.test(spec) ? null : undefined;
  }
  return { team, appGroupBundleIds: [...appGroupBundleIds] };
}

async function readNativeReleaseFacts(projectRoot: string, bundleId: string | null = null): Promise<NonNullable<MobilePlanFacts["app"]["release"]>> {
  const files = await findReleaseFiles(projectRoot, (name) => name.endsWith(".plist") || name.endsWith(".xcconfig")
    || name === "project.pbxproj" || name === "project.yml");
  let declared = false;
  let inheritable = false;
  const iconNames = new Set<string>();
  const projects = await readDiskProjects(projectRoot);
  // .xcconfig files the project names but the scan didn't read (outside its folder, say).
  const scannedConfigs = new Set(files.filter((file) => file.endsWith(".xcconfig")).map((file) => path.basename(file)));
  let unscannedConfig = false;
  for (const file of files) {
    const text = await fs.promises.readFile(file, "utf8").catch(() => "");
    if (path.basename(file) === "project.pbxproj" || file.endsWith(".xcconfig")) {
      for (const match of text.matchAll(/([^\s"=;<>]+\.xcconfig)\b/g)) if (!scannedConfigs.has(path.basename(match[1]!))) unscannedConfig = true;
    }
    if (/ITSAppUsesNonExemptEncryption/.test(text)) {
      declared = true;
      if (file.endsWith(".xcconfig")) inheritable = true;
    }
    if (path.basename(file) === "project.pbxproj") continue;
    for (const match of text.matchAll(/ASSETCATALOG_COMPILER_APPICON_NAME\s*[:=]\s*"?([^";\s]+)"?/g)) iconNames.add(match[1]!);
  }
  for (const { project } of projects) {
    for (const settings of project.allSettings) {
      const name = settings.ASSETCATALOG_COMPILER_APPICON_NAME?.trim();
      if (name) iconNames.add(name);
    }
  }
  // Xcode's default set is AppIcon. A name built from variables, or targets
  // that disagree, leave the icon line unknown rather than guessed.
  const names = [...iconNames];
  const iconName = names.length === 0 ? "AppIcon" : names.length === 1 && !names[0]!.includes("$") ? names[0]! : null;
  const icon = iconName
    ? await appIconCheck({ appDir: projectRoot, projectKind: "xcode", iconName, appJsonIcon: null }).catch(() => null)
    : null;
  // Declared somewhere: it counts only once it's the app target's own answer.
  // A setting that may come from an unread .xcconfig is unknown, never missing.
  const exportComplianceDeclared = !declared ? (unscannedConfig ? null : false)
    : bundleId ? await appTargetDeclaresEncryption(projects, bundleId, inheritable || unscannedConfig) : null;
  return { exportComplianceDeclared, appIconPresent: icon ? icon.status === "pass" : null };
}

/* ───────────────────────── Cached Live Resolver & `--ask` Flow ───────────────────────── */

/** Per-runtime, bounded and single-flight. Eviction or invalidation also
 * detaches pending loads so they cannot repopulate a newer account's cache. */
function snapshotCache<T>(now: () => Date, freshMs: number, maxStaleMs: number) {
  type Snapshot = { value: T; fetchedAt: number };
  type Entry = { snapshot?: Snapshot; pending?: Promise<Snapshot> };
  const entries = new Map<string, Entry>();
  const read = async (key: string, load: () => Promise<T>, fallback: T) => {
    const entry: Entry = entries.get(key) ?? {};
    const current = (snapshot: Snapshot) => ({
      value: snapshot.value,
      get ageMs() { return Math.max(0, now().getTime() - snapshot.fetchedAt); },
      get stale() { return this.ageMs >= freshMs; },
    });
    const prior = entry.snapshot;
    const ageMs = prior ? Math.max(0, now().getTime() - prior.fetchedAt) : 0;
    if (prior && ageMs < freshMs) return current(prior);
    if (!entry.pending) {
      entries.set(key, entry);
      if (entries.size > 32) entries.delete(entries.keys().next().value!);
      entry.pending = Promise.resolve().then(load).then((value) => {
        entry.snapshot = { value, fetchedAt: now().getTime() };
        return entry.snapshot;
      }).finally(() => { entry.pending = undefined; });
    }
    if (prior && ageMs < maxStaleMs) {
      void entry.pending.catch(() => {});
      return current(prior);
    }
    try {
      const snapshot = await entry.pending;
      return current(snapshot);
    } catch {
      return { value: fallback, ageMs: 0, stale: true };
    }
  };
  return { read, clear: () => entries.clear() };
}

type TargetedMobilePlan = MobilePlan & {
  target: { machine: string; laneId: string | null; projectRoot: string; appRoot: string | null };
};

/**
 * A plan root outside the lane's worktree: `--project-root <dir>`, or the
 * shell's cwd when it stands in an app folder outside the lane (a person's
 * own `expo init` app in `/tmp/x/tiny-expo` or `%TEMP%\tiny-expo`).
 *
 * - A root inside the lane: null here, the caller resolves it as before.
 * - An explicit root outside it: used when the caller may name one
 *   (`allowed`: a person, or an agent on this computer) and
 *   `resolveAppleNamedFolder` accepts it; otherwise refused in one line that
 *   names the lane's folder and why.
 * - A cwd outside it: used when it holds an app and is accepted; otherwise
 *   the lane is planned, and `note` says which folder and how to name another.
 */
async function resolveOutsidePlanRoot(input: {
  workspace: string;
  laneId: string | null;
  projectRoot: string | null;
  cwd: string | null;
  allowed: boolean;
  projectCheckout: string | null;
  introspectDynamicConfig?: ApplePlanResolverDeps["introspectDynamicConfig"];
}): Promise<{ root: string | null; subpath: string | null; note: string | null }> {
  const escapes = (candidate: string): boolean => {
    try {
      appleWorkspacePath(input.workspace, candidate);
      return false;
    } catch (error) {
      if (error instanceof Error && error.message === APPLE_WORKSPACE_ESCAPE_MESSAGE) return true;
      throw error;
    }
  };
  const check = (candidate: string, mode: "read" | "write") => resolveAppleNamedFolder({
    requested: candidate,
    laneRoot: input.laneId ? input.workspace : null,
    projectRoot: input.projectCheckout ?? input.workspace,
    mode,
  });
  // A subfolder of a git repository is planned from the repository's top (the
  // folder `expo preview` and `launch` accept, checked as they check it),
  // with the subfolder as the app's --path.
  const named = async (candidate: string): Promise<{ path: string; subpath: string | null }> => {
    const folder = await check(candidate, "read");
    if (!folder.repoTop || folder.repoTop === folder.path) return { path: folder.path, subpath: null };
    const top = await check(folder.repoTop, "write");
    let subpath = path.relative(top.path, folder.path).split(path.sep).join("/");
    // A folder that holds apps (`apps/`) rather than being one: the one app inside it.
    const here = await detectAppleAppFact({ rootPath: top.path, explicitSubpath: subpath, introspectDynamicConfig: input.introspectDynamicConfig }).catch(() => null);
    if (here?.stack === "other") {
      const inside = await detectAppleAppFact({ rootPath: folder.path, explicitSubpath: null, introspectDynamicConfig: input.introspectDynamicConfig }).catch(() => null);
      if (inside?.root && inside.stack !== "other" && inside.stack !== "monorepo-multi-target") {
        subpath = path.relative(top.path, inside.root).split(path.sep).join("/") || subpath;
      }
    }
    return { path: top.path, subpath };
  };
  const explicit = input.projectRoot?.trim() || null;
  if (explicit) {
    if (!escapes(explicit)) return { root: null, subpath: null, note: null };
    if (!path.isAbsolute(explicit)) {
      throw new AdeExpectedError(`--project-root ${explicit} leaves this lane's folder (${input.workspace}); pass the app folder's absolute path.`, "user");
    }
    if (!input.allowed) {
      throw new AdeExpectedError(
        `${explicit} is outside this lane's folder (${input.workspace}); only an agent or a terminal on this computer may plan a folder outside its lane.`,
        "user",
      );
    }
    try {
      const folder = await named(explicit);
      return { root: folder.path, subpath: folder.subpath, note: null };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new AdeExpectedError(`Can't plan ${explicit}: ${reason} This lane's folder is ${input.workspace}.`, "user");
    }
  }
  const cwd = input.cwd?.trim() || null;
  if (!cwd || !path.isAbsolute(cwd) || !escapes(cwd)) return { root: null, subpath: null, note: null };
  const howTo = `Pass --project-root <app folder> to plan another folder.`;
  if (!input.allowed) return { root: null, subpath: null, note: `Planned this lane's folder (${input.workspace}), not ${cwd}.` };
  let folder: { path: string; subpath: string | null };
  try {
    folder = await named(cwd);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    // A refused folder that holds an app is the app the caller means: never
    // swapped for the lane's (a share or release would publish the lane's app).
    const here = path.isAbsolute(cwd) && !isNetworkPath(cwd)
      ? await detectAppleAppFact({ rootPath: cwd, explicitSubpath: null, introspectDynamicConfig: input.introspectDynamicConfig }).catch(() => null)
      : null;
    if (here && here.stack !== "other") {
      throw new AdeExpectedError(`Nothing was planned for ${cwd}, and this lane's app was not planned in its place: ${reason}`, "user");
    }
    return { root: null, subpath: null, note: `Planned this lane's folder (${input.workspace}), not ${cwd}: ${reason}` };
  }
  const fact = await detectAppleAppFact({ rootPath: folder.path, explicitSubpath: folder.subpath, introspectDynamicConfig: input.introspectDynamicConfig })
    .catch(() => null);
  if (!fact || fact.stack === "other") {
    return { root: null, subpath: null, note: `Planned this lane's folder (${input.workspace}): ${cwd} holds no iOS or Expo app. ${howTo}` };
  }
  return { root: folder.path, subpath: folder.subpath, note: null };
}

/** `daex apple|expo` verbs that build, upload or read the app's folder: each names an outside folder. */
const OUTSIDE_FOLDER_VERBS: Readonly<Record<string, ReadonlySet<string>>> = {
  apple: new Set(["launch", "test", "run", "share", "release", "plan", "expo-tunnel-start"]),
  expo: new Set(["preview"]),
};

/**
 * The plan of the person's own app folder outside the lane (a folder that
 * `resolveAppleNamedFolder` accepted: not another lane, not the primary
 * checkout, not another project's lane). Every route stays: this Mac's
 * simulator, another Mac on the account, an iPhone, the free install link,
 * the cloud iPhone (its own spend card) and a release (its own team checks).
 * Each step that builds, uploads or reads the app names the folder
 * (`--project-root`, or the `--workspace-root` a cloud step already carries),
 * so no step falls back to the lane's checkout.
 *
 * Another Mac gets the folder itself: a `--machine <Mac>` step with
 * `--project-root` sends the folder's files there (cliRemoteFolder.ts, with the
 * cloud iPhone's privacy filter), never the lane's work copy. So every step on
 * another Mac names the folder, a screenshot or a snapshot too, and an Expo
 * preview there installs the app's packages on its first run (`--install`:
 * the folder travels without `node_modules`).
 */
function withOutsidePlanRoot(plan: MobilePlan, root: string): MobilePlan {
  if (plan.mode === "block" && !plan.options.length) return plan;
  const named = (argv: readonly string[]): string[] => {
    if (argv[0] !== "daex") return [...argv];
    // `daex --workspace-root <folder> apple …` (a step for another computer) already names it.
    let at = 1;
    while (argv[at] === "--workspace-root" || argv[at] === "--project-root") at += 2;
    const [family, verb] = [argv[at], argv[at + 1]];
    const machineAt = argv.indexOf("--machine");
    const otherMac = machineAt >= 0 && (argv[machineAt + 1] !== "cloud" || argv.includes("--os")) && (family === "apple" || family === "expo");
    if (!family || !verb || (!otherMac && !OUTSIDE_FOLDER_VERBS[family]?.has(verb))) return [...argv];
    const flags = [
      ...(argv.includes("--project-root") || argv.includes("--workspace-root") ? [] : ["--project-root", root]),
      ...(otherMac && family === "expo" && verb === "preview" && !argv.includes("--install") ? ["--install"] : []),
    ];
    const out = [...argv];
    const text = out.indexOf("--text");
    out.splice(text >= 0 ? text : out.length, 0, ...flags);
    return out;
  };
  return {
    ...plan,
    options: plan.options.map((option) => ({
      ...option,
      steps: option.steps.map((step) => ({ ...step, argv: named(step.argv) })),
    })),
  };
}

/**
 * How long `--ask` waits for a pick when the caller names no wait: inside the
 * shortest agent tool timeout (two minutes). With no answer by then it says
 * "waiting for your answer": the agent picks nothing and ends its turn, and the
 * person's answer arrives in the chat as a message that wakes it.
 */
export const APPLE_PLAN_DEFAULT_ASK_WAIT_MS = 90_000;
/** How long a plan card stays answerable: the choice is the person's, whenever they get to it. */
const APPLE_PLAN_CARD_LIFETIME_MS = 2 * 60 * 60_000;
/** A settled answer nobody read yet is kept this long for the same command run again. */
const APPLE_PLAN_ANSWER_KEEP_MS = 30 * 60_000;

type OpenPlanAsk = {
  chatSessionId: string;
  result: Promise<TargetedMobilePlan>;
  answerableUntil: number;
  settledAt: number | null;
  /** The answer was handed to a run already. */
  consumed: boolean;
  /** Runs waiting on the card right now. None when it is answered: the agent ended its turn and is told. */
  waiters: number;
  /** Closes the card: a newer plan card from the same chat replaced it. */
  replace: () => void;
  replaced: boolean;
};

/**
 * The same choice at the same price with the same steps (the team, app and
 * machine are in the argv). Not the id: remembering a team drops its
 * `:team:` suffix while the upload stays the same.
 */
function sameRoute(a: MobilePlanOption, b: MobilePlanOption): boolean {
  return a.label === b.label
    && a.cost.kind === b.cost.kind
    && a.cost.requiresSpendConsent === b.cost.requiresSpendConsent
    && (a.cost.ratePerMin ?? null) === (b.cost.ratePerMin ?? null)
    && a.cost.label === b.cost.label
    && (a.routeKey ?? null) === (b.routeKey ?? null)
    && JSON.stringify(a.steps.map((step) => step.argv)) === JSON.stringify(b.steps.map((step) => step.argv));
}

/** One open card per chat, lane, intent and app: a re-run joins it and reads its answer. */
const openPlanAsks = new Map<string, OpenPlanAsk>();

/**
 * A free pick the person made on this chat's card, by request (same key as
 * `openPlanAsks`). The same request again soon (the agent planning again
 * after the step failed) runs that pick instead of asking a second time:
 * asking again reads as "pick something else" when they only wanted it
 * fixed. Never a paid pick, a one-change fix or an upload: Ship always asks.
 */
const recentPlanPicks = new Map<string, { option: MobilePlanOption; at: number }>();

function rememberRecentPick(askKey: string, intent: MobilePlanIntent, option: MobilePlanOption | null | undefined, at: number): void {
  if (!askKey || !option || intent === "ship" || option.fixes || option.id === "check-again" || option.id === "stop" || option.cost.requiresSpendConsent) return;
  recentPlanPicks.set(askKey, { option, at });
}

/** The recent pick for `askKey`, when this run offers the same route, still ready. */
function recentPickStillOffered(askKey: string, resolved: TargetedMobilePlan, nowMs: number): MobilePlanOption | null {
  for (const [key, entry] of recentPlanPicks) if (nowMs - entry.at > APPLE_PLAN_ANSWER_KEEP_MS) recentPlanPicks.delete(key);
  const stored = recentPlanPicks.get(askKey)?.option;
  if (!stored) return null;
  return resolved.options.find((option) => !option.unavailable && sameRoute(option, stored)) ?? null;
}

/** Each chat's newest `--ask` request, by arrival: probes finish out of order, cards don't. */
const latestPlanAsk = new Map<string, number>();
let planAskCounter = 0;
function nextPlanAskSeq(chatSessionId: string): number {
  planAskCounter += 1;
  latestPlanAsk.delete(chatSessionId);
  latestPlanAsk.set(chatSessionId, planAskCounter);
  // Bounded: the oldest chats drop out first.
  if (latestPlanAsk.size > 500) latestPlanAsk.delete(latestPlanAsk.keys().next().value!);
  return planAskCounter;
}

const PICK_SOURCE: Readonly<Record<DevicePickScope, ApplePlanPrefSource>> = {
  chat: "chat-override",
  lane: "lane-default",
  project: "project-default",
  everywhere: "account-default",
};

/** A plain iPhone app: what "where can iPhone work run?" is asked for when no app is named. */
const ANY_IPHONE_APP: MobilePlanFacts["app"] = {
  root: null,
  stack: "swiftui-xcode",
  platformTargets: ["ios"],
  bundleIdentifier: null,
  expoSdkMajor: null,
  hasXCTestTarget: true,
  dynamicConfigState: "none",
  capabilities: { push: false, iap: false, appGroups: false, widgets: false, icloud: false },
  capabilityEvidence: [],
  existingTooling: { easJson: false, matchfile: false },
  candidateTargets: [],
  minXcodeVersion: null,
  reasons: [],
};

/** The place an option of a preview or test plan runs at. */
function placeOfOption(option: MobilePlanOption): string {
  if (option.id === "local-mac") return DEVICE_PLACE_HERE;
  if (option.id === "cloud-iphone") return DEVICE_PLACE_CLOUD_IPHONE;
  if (option.id === "expo-go-phone") return DEVICE_PLACE_EXPO_GO;
  return option.id.startsWith("peer-mac:") ? machinePlace(option.id.slice("peer-mac:".length)) : option.id;
}

/** A preview or test plan's options as places the "where" card offers. */
function planPlaces(plan: Pick<MobilePlan, "options">): WherePlace[] {
  return plan.options.map((option) => ({ place: placeOfOption(option), priceKey: applePlanPriceKey(option.cost), option: cardOption(option) }));
}

export function createApplePlanResolver(deps: ApplePlanResolverDeps) {
  const now = deps.now ?? (() => new Date());
  const freshMs = deps.snapshotFreshMs ?? DEFAULT_SNAPSHOT_FRESH_MS;
  const maxStaleMs = deps.snapshotMaxStaleMs ?? DEFAULT_SNAPSHOT_MAX_STALE_MS;

  const hostCache = snapshotCache<RawHostProbeResult>(now, freshMs, maxStaleMs);
  const fleetCache = snapshotCache<RawPeerMacFact[]>(now, freshMs, maxStaleMs);
  const cloudCache = snapshotCache<RawCloudIphoneFact>(now, freshMs, maxStaleMs);
  const cloudMacCache = snapshotCache<RawCloudMacFact | null>(now, freshMs, maxStaleMs);
  // A just-created app record shows up on the next check: never stale past a minute.
  const appRecordCache = snapshotCache<AscAppRecordLookup>(now, 60_000, 60_000);
  // Never recommend a disconnected phone from a stale-while-revalidate result.
  const physicalCache = snapshotCache<PhysicalSnapshot>(now, 12_000, 12_000);
  const simulatorModelCache = snapshotCache<AppleSimulatorModels | null>(now, freshMs, maxStaleMs);
  // Mtime-fingerprinted cache for app-stack detection so warm `daex apple plan` skips repeated monorepo scans
  // while immediately invalidating if manifests, app directories, or Xcode containers change.
  const APP_FACT_CACHE_MAX = 16;
  const appFactCache = new Map<string, { atMs: number; fingerprint: string; value: MobilePlanFacts["app"] }>();
  const appFactFingerprint = (roots: readonly string[]): string => {
    const parts: string[] = [];
    const seen = new Set<string>();
    const probes = [
      "",
      ".gitignore",
      "package.json",
      "pubspec.yaml",
      "app.json",
      "app.config.json",
      "app.config.js",
      "app.config.ts",
      "app.config.cjs",
      "app.config.mjs",
      "capacitor.config.ts",
      "capacitor.config.json",
      "eas.json",
      "Matchfile",
      "fastlane/Matchfile",
      ".xcode-version",
      "Project.swift",
      "Package.swift",
      "project.yml",
      "Podfile",
      "node_modules",
      "ios",
      "ios/Podfile",
      "apps",
      "packages",
    ];
    const siblingProbes = [
      "",
      ".gitignore",
      "package.json",
      "pubspec.yaml",
      "app.json",
      "app.config.json",
      "app.config.js",
      "app.config.ts",
      "app.config.cjs",
      "app.config.mjs",
      "capacitor.config.ts",
      "capacitor.config.json",
      "eas.json",
      "Matchfile",
      "fastlane/Matchfile",
      ".xcode-version",
      "Project.swift",
      "Package.swift",
      "project.yml",
      "Podfile",
      "ios",
    ];
    const lstatTag = (candidate: string): string => {
      try {
        const st = fs.lstatSync(candidate, { bigint: true });
        const kind = st.isSymbolicLink() ? "L" : st.isDirectory() ? "D" : "F";
        return `${candidate}=${kind}:${st.ino}:${st.mtimeNs}:${st.size}`;
      } catch {
        return `${candidate}=0`;
      }
    };
    const isRealDir = (dir: string): boolean => {
      try {
        return fs.lstatSync(dir).isDirectory();
      } catch {
        return false;
      }
    };
    const skipScanDirs = new Set([
      "node_modules",
      ".git",
      ".ade",
      ".daex",
      "DerivedData",
      "build",
      "dist",
      ".expo",
      "Pods",
      ".next",
      ".turbo",
      "android",
    ]);
    const scanPriority = (name: string): number =>
      name.endsWith(".xcodeproj") || name === "project.yml" || name === "Package.swift" ? 0 : name === "ios" ? 1 : 2;
    const isTrackedAppleFile = (name: string): boolean =>
      name.endsWith(".entitlements")
      || name.endsWith(".xcconfig")
      || name === "project.pbxproj"
      || name === "Package.swift"
      || name === "project.yml"
      || name === "Podfile"
      || name === ".xcode-version"
      || name === "Info.plist"
      || name.endsWith(".swift");
    // Match `detectAppleAppFact`'s `collectFiles` depth (4), priority order, skipDirs, and 120-file cap
    // so edits to nested Swift/entitlements/pbxproj files always invalidate the warm cache.
    const probeXcodeAndSources = (dir: string, depth: number, budget: { files: number; dirs: number }): void => {
      if (depth > 4 || budget.files <= 0 || budget.dirs <= 0 || !isRealDir(dir)) return;
      budget.dirs -= 1;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => (scanPriority(a.name) - scanPriority(b.name)) || a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (budget.files <= 0) break;
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) {
          if (isTrackedAppleFile(entry.name) || entry.name.endsWith(".xcodeproj") || entry.name.endsWith(".xcworkspace")) {
            parts.push(lstatTag(full));
            budget.files -= 1;
          }
          continue;
        }
        if (entry.isFile() && isTrackedAppleFile(entry.name)) {
          parts.push(lstatTag(full));
          budget.files -= 1;
        } else if (entry.isDirectory()) {
          if (entry.name.endsWith(".xcworkspace")) {
            parts.push(lstatTag(path.join(full, "contents.xcworkspacedata")));
            budget.files -= 1;
          } else if (!skipScanDirs.has(entry.name) && !entry.name.endsWith(".xcassets") && depth < 4 && budget.dirs > 0) {
            parts.push(lstatTag(full));
            probeXcodeAndSources(full, depth + 1, budget);
          }
        }
      }
    };
    const probeContainerChildren = (containerDir: string): void => {
      if (!isRealDir(containerDir)) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(containerDir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        const childDir = path.join(containerDir, entry.name);
        if (entry.isSymbolicLink()) {
          parts.push(lstatTag(childDir));
          continue;
        }
        if (!entry.isDirectory()) continue;
        for (const rel of siblingProbes) {
          parts.push(lstatTag(rel ? path.join(childDir, rel) : childDir));
        }
        probeXcodeAndSources(childDir, 0, { files: 120, dirs: 120 });
      }
    };
    for (const rootDir of roots) {
      if (!rootDir || seen.has(rootDir)) continue;
      seen.add(rootDir);
      for (const rel of probes) {
        parts.push(lstatTag(rel ? path.join(rootDir, rel) : rootDir));
      }
      probeXcodeAndSources(rootDir, 0, { files: 120, dirs: 200 });
      probeContainerChildren(path.join(rootDir, "apps"));
      probeContainerChildren(path.join(rootDir, "packages"));
    }
    return parts.join("|");
  };

  const defaultCloudFact: RawCloudIphoneFact = {
    available: false,
    kindA: "unavailable",
    kindB: "unavailable",
    ratePerMin: null,
    rateLabel: null,
    creditsLeft: null,
    planRulesId: null,
    slotHolder: null,
    humanHoldActive: false,
    reason: null,
  };

  const plan = async (
    rawArgs: ApplePlanRequestArgs & { cwd?: string; projectRoot?: string; outsideFolders?: boolean; livePrice?: boolean },
    /**
     * Internal only: a repriced retry keeps its request's place in the chat's
     * order, and `anyApp` looks at the computers alone.
     */
    retry?: { askSeq?: number; anyApp?: boolean; answer?: ResolvedDevicePick },
  ): Promise<TargetedMobilePlan> => {
    // A preview or a test runs where the person said iPhone work runs.
    const where = rawArgs.intent === "preview" || rawArgs.intent === "test" ? deps.where ?? null : null;
    const waitGeneration = where?.peerWaitGeneration();
    const laneId = typeof rawArgs.laneId === "string" && rawArgs.laneId.trim() ? rawArgs.laneId.trim() : null;
    const chatSessionId = typeof rawArgs.chatSessionId === "string" && rawArgs.chatSessionId.trim()
      ? rawArgs.chatSessionId.trim()
      : null;
    // The request as the agent wrote it: a late pick names this same command.
    const requestArgs = rawArgs;
    // Newest request wins in a chat: an older one still probing never replaces its card.
    const askSeq = rawArgs.ask && chatSessionId ? retry?.askSeq ?? nextPlanAskSeq(chatSessionId) : 0;

    // Inventory probes never select a destination.
    const hold = where && chatSessionId && !retry?.anyApp ? await where.getHoldState(chatSessionId, "ios") : null;
    const prefState = deps.prefs.getPreferences({ projectId: deps.projectId, laneId });
    const pickTarget = { kind: "ios" as const, chatSessionId, laneId };
    const route = where?.resolve(pickTarget) ?? null;
    const approvedPeers = chatSessionId && !retry?.anyApp ? where?.approvedPeers?.(pickTarget) : undefined;
    // A free answer selects this job only. Later jobs see the grant as a
    // candidate. A changed explicit route or missing paid approval still stops it.
    const answer = retry?.answer;
    const pick = answer && !answer.price && (!route || route.chatPeers) ? answer : route;
    const paidApproval = Boolean(pick?.chatPeers && pick.price);
    const requestedPeer = rawArgs.targetPreference;
    const automaticPeer = (!pick || paidApproval) && chatSessionId && requestedPeer && !retry?.anyApp
      ? where?.lastAutomaticPeer?.(pickTarget)
      : null;
    if (where) {
      if (pick) {
        const pickAtIso = typeof pick.at === "number" && Number.isFinite(pick.at)
          ? new Date(pick.at).toISOString()
          : (typeof pick.at === "string" && pick.at.trim() ? pick.at : null);
        prefState.resolved.sim_target = {
          value: pick.place,
          source: PICK_SOURCE[pick.scope],
          label: pick.label,
          ...(pick.price ? { price: pick.price } : {}),
          ...(pickAtIso ? { at: pickAtIso } : {}),
        };
      } else {
        delete prefState.resolved.sim_target;
      }
    }
    const automation = Boolean(where && chatSessionId && await where.isAutomationRun(chatSessionId).catch(() => false));
    // Resolve the selected lane first. A root inside it is used as it is; a
    // folder outside it (a person's own app folder) only through
    // `resolveOutsidePlanRoot`, and only when the caller may name one.
    const workspace = await applePlanWorkspace(deps, laneId);
    // `--path /abs/app` outside the lane names the app folder itself, as `--project-root` does,
    // also beside a `--project-root` that names the lane's own folder (the checkout, or a folder in it).
    if (rawArgs.path && path.isAbsolute(rawArgs.path) && !isPathInside(path.resolve(rawArgs.path), workspace)
      && (rawArgs.projectRoot == null || isPathInside(path.resolve(rawArgs.projectRoot), workspace))) {
      rawArgs = { ...rawArgs, projectRoot: rawArgs.path, path: null };
    }
    // `--path "second app"` from a shell standing outside the lane: relative to that folder, not the lane.
    const shellCwd = rawArgs.cwd?.trim() || null;
    // (Not a drive-relative `D:app`: that names another drive's folder, refused below as before.)
    if (rawArgs.path && !path.isAbsolute(rawArgs.path) && !/^[a-z]:/i.test(rawArgs.path) && rawArgs.projectRoot == null && shellCwd
      && path.isAbsolute(shellCwd) && !isNetworkPath(shellCwd) && !isPathInside(path.resolve(shellCwd), workspace)
      && rawArgs.outsideFolders === true) {
      rawArgs = { ...rawArgs, projectRoot: path.resolve(shellCwd, rawArgs.path), path: null };
    }
    const outside = await resolveOutsidePlanRoot({
      workspace,
      laneId,
      projectRoot: rawArgs.projectRoot ?? null,
      cwd: !rawArgs.path && !rawArgs.projectRoot ? rawArgs.cwd ?? null : null,
      allowed: rawArgs.outsideFolders === true,
      projectCheckout: deps.projectRoot,
      introspectDynamicConfig: deps.introspectDynamicConfig,
    });
    const effectiveRoot = outside.root ?? appleWorkspacePath(workspace, ".");
    const base = outside.root ?? (rawArgs.projectRoot != null ? appleWorkspacePath(workspace, rawArgs.projectRoot) : effectiveRoot);
    const cwd = outside.root || outside.note || rawArgs.path || rawArgs.projectRoot || rawArgs.cwd == null
      ? null : appleWorkspacePath(workspace, rawArgs.cwd);
    const discoveryRoot = cwd ?? base;
    // `--path` stays relative to the folder named (a repository subfolder planned from its top).
    const requested = (rawArgs.path && outside.subpath ? path.posix.join(outside.subpath, rawArgs.path.replace(/\\/g, "/")) : null)
      ?? rawArgs.path ?? outside.subpath ?? null;
    // A cwd is a discovery hint, not an explicit app. Scan its children
    // (e.g. apps/) and, from a source folder, find the nearest enclosing app.
    const detect = async () => {
      if (retry?.anyApp) return structuredClone(ANY_IPHONE_APP);
      const discoveryMode = cwd ? "cwd" : "explicit";
      const cacheKey = JSON.stringify([discoveryMode, discoveryRoot, requested ?? "", effectiveRoot]);
      const buildRootsToCheck = (detectedRoot: string | null): string[] => {
        const list = [discoveryRoot];
        if (detectedRoot && detectedRoot !== discoveryRoot) list.push(detectedRoot);
        if (cwd) {
          for (let dir = cwd; dir !== effectiveRoot && dir !== path.dirname(dir);) {
            dir = path.dirname(dir);
            list.push(dir);
            if (detectedRoot && dir === detectedRoot) break;
          }
        }
        return list;
      };
      const nowMs = now().getTime();
      const cachedEntry = !deps.introspectDynamicConfig ? appFactCache.get(cacheKey) : undefined;
      let appFact: MobilePlanFacts["app"] | null = null;
      if (cachedEntry && nowMs - cachedEntry.atMs <= freshMs) {
        const rootsToCheck = buildRootsToCheck(cachedEntry.value.root ?? null);
        if (appFactFingerprint(rootsToCheck) === cachedEntry.fingerprint) {
          appFact = structuredClone(cachedEntry.value);
        }
      }
      if (!appFact) {
        appFact = await detectAppleAppFact({
          rootPath: discoveryRoot,
          explicitSubpath: requested,
          introspectDynamicConfig: deps.introspectDynamicConfig,
        });
        if (cwd && appFact.stack === "other") {
          for (let dir = cwd; dir !== effectiveRoot && dir !== path.dirname(dir);) {
            dir = path.dirname(dir);
            const enclosing = await detectAppleAppFact({
              rootPath: effectiveRoot,
              explicitSubpath: dir,
              introspectDynamicConfig: deps.introspectDynamicConfig,
            });
            if (enclosing.stack !== "other") {
              appFact = enclosing;
              break;
            }
          }
        }
        if (!deps.introspectDynamicConfig) {
          const rootsToCheck = buildRootsToCheck(appFact.root ?? null);
          appFactCache.delete(cacheKey);
          appFactCache.set(cacheKey, {
            atMs: nowMs,
            fingerprint: appFactFingerprint(rootsToCheck),
            value: structuredClone(appFact),
          });
          if (appFactCache.size > APP_FACT_CACHE_MAX) {
            const oldest = appFactCache.keys().next().value;
            if (oldest !== undefined) appFactCache.delete(oldest);
          }
        }
      }
      if ((rawArgs.intent === "my-iphone" || rawArgs.intent === "preview")
        && (appFact.stack === "expo-go-compatible" || (rawArgs.intent === "my-iphone" && appFact.stack === "native-expo"))) {
        const check = deps.checkExpoGo ?? checkExpoGoPhysicalCompatibility;
        const result = await check({
          projectSdkMajor: appFact.expoSdkMajor,
          forceNeedsDevBuild: appFact.stack === "native-expo",
        }).catch(() => null);
        appFact.expoGoPhysical = result ? {
          compatible: result.compatible, projectSdk: result.projectSdk, appStoreSdk: result.appStoreSdk,
          offline: result.offline, reason: result.reason,
        } : {
          compatible: false, projectSdk: appFact.expoSdkMajor, appStoreSdk: null,
          offline: true, reason: "Could not verify the App Store Expo Go SDK.",
        };
      }
      return appFact;
    };

    const account = deps.getAccountId?.() ?? "";
    const readPhones = () => rawArgs.intent === "my-iphone" && deps.probePhysicalIphones
      ? physicalCache.read(account, async () => {
        const result = await deps.probePhysicalIphones!();
        return Array.isArray(result) ? { devices: result } : result;
      }, { devices: [], hint: "Could not check connected iPhones. Retry apple devices --physical." })
      : null;
    const [appFact, hostSnap, fleetSnap, cloudSnap, ascRaw, phones, cloudMacSnap] = await Promise.all([
      detect(),
      hostCache.read(laneId ?? "", () => (deps.probeHost ?? defaultProbeHost)({ laneId, minXcodeVersion: null }), {
        platform: process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "win32" : "linux",
        readiness: process.platform === "win32" ? "windows" : process.platform === "linux" ? "linux" : "xcode-select->CLT",
        detail: "Host readiness check failed.",
      }),
      fleetCache.read(account, async () => deps.probeFleet?.({ laneId, projectRoot: effectiveRoot }) ?? [], []),
      cloudCache.read(JSON.stringify([account, chatSessionId, laneId]),
        async () => deps.probeCloudIphone?.({ chatSessionId, laneId }) ?? defaultCloudFact, defaultCloudFact),
      (deps.probeAsc?.({ projectId: deps.projectId, projectRoot: effectiveRoot })
        ?? Promise.resolve<RawAscFact>({ connected: false })).catch((): RawAscFact => ({ connected: false })),
      readPhones(),
      where && deps.probeCloudMac
        ? cloudMacCache.read(JSON.stringify([account, chatSessionId]), () => deps.probeCloudMac!({ chatSessionId }), null)
        : null,
    ]);
    // The app the plan picked inside a folder outside the lane is checked too:
    // an allowed folder can hold another project or another lane in a subfolder.
    if (outside.root && appFact.root && appFact.root !== outside.root) {
      try {
        await resolveAppleNamedFolder({
          requested: appFact.root,
          laneRoot: laneId ? workspace : null,
          projectRoot: deps.projectRoot ?? workspace,
          mode: "read",
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new AdeExpectedError(`Can't plan ${appFact.root}: ${reason}`, "user");
      }
    }
    const physicalSnap = phones?.stale && phones.ageMs > 0 ? await readPhones() : phones;
    const physicalDevices = physicalSnap?.value.devices ?? [];
    // The cache is independent of the app. Apply its minimum Xcode version
    // on every request, including a switch to another app in the same lane.
    const hostRaw = { ...hostSnap.value };
    if (appFact.minXcodeVersion && hostRaw.xcodeVersion
      && (isLocalMacReady(hostRaw.readiness) || hostRaw.readiness === "no-runtime")
      && compareVersionStrings(hostRaw.xcodeVersion, appFact.minXcodeVersion) < 0) {
      hostRaw.readiness = "xcode-too-old";
      hostRaw.detail = `This project requires Xcode ${appFact.minXcodeVersion}+, but this Mac has Xcode ${hostRaw.xcodeVersion}.`;
    }
    if (appUsesMetalShaders(appFact) && hostRaw.metalToolchainAvailable === false
      && isLocalMacReady(hostRaw.readiness)) {
      hostRaw.readiness = "first-launch-needed";
      hostRaw.detail = MISSING_METAL_TOOLCHAIN_DETAIL;
    }
    // Keep generated steps portable to peers and scoped to the same checkout.
    const relative = (dir: string) => path.relative(effectiveRoot, dir).split(path.sep).join("/") || ".";
    // A folder outside the lane is named by --project-root on every step: its own root needs no `--path .`.
    const explicitSubpath = appFact.stack !== "monorepo-multi-target" && appFact.root && (requested || rawArgs.projectRoot || appFact.root !== effectiveRoot)
      && !(outside.root && appFact.root === effectiveRoot)
      ? relative(appFact.root) : null;
    if (discoveryRoot !== effectiveRoot) {
      for (const candidate of appFact.candidateTargets) candidate.path = relative(path.join(discoveryRoot, candidate.path));
    }

    // Refresh ownership, trust settings, and live peer health whenever a cached fleet
    // snapshot (> 5s old) has an online non-Cloud peer Mac so newly busy computers,
    // recently toggled-off preferences, or changed ownership/Cloud flags never
    // auto-run from a stale 30s–5m fleet cache.
    let fleetPeers = fleetSnap.value;
    if (fleetSnap.ageMs > 5_000 && fleetSnap.value.some((p) => !p.isCloudMac && p.online)) {
      if (deps.probeFleet) {
        try {
          fleetPeers = await deps.probeFleet({ laneId, projectRoot: effectiveRoot });
        } catch (error) {
          captureProblem("Apple plan fleet revalidation failed", {
            level: "warning",
            handled: true,
            fingerprint: ["apple", "fleet_revalidation_failed"],
            tags: { area: "apple_plan" },
            extra: { error: error instanceof Error ? error.message : String(error) },
          });
          // Fail closed: cached ownership cannot auto-run when revalidation fails.
          fleetPeers = fleetSnap.value.map((p) => (p.isCloudMac ? p : { ...p, verifiedOwn: false }));
        }
      } else if (deps.refreshPeerTrustAndHealth) {
        fleetPeers = await deps.refreshPeerTrustAndHealth(fleetSnap.value);
      }
    }
    const rankedPeers = rankPeerMacs(fleetPeers, appFact.minXcodeVersion);
    const savedSimVal = prefState.resolved.sim_target?.value ?? "";
    const savedResource: AppleSpendConsentResource = savedSimVal.startsWith(DEVICE_PLACE_CLOUD_MAC) ? "cloud_mac" : "cloud_iphone";
    // NEVER pass Cloud iPhone usage to Cloud Mac daily cap checks!
    const usedTodayForResource = savedResource === "cloud_iphone"
      ? (cloudSnap.value.usedMinutesToday ?? null)
      : null;
    const spendEval = deps.prefs.getSpendConsent({
      projectId: deps.projectId,
      laneId,
      resource: savedResource,
      usedMinutesToday: usedTodayForResource,
    });

    const surfaceKind: AppleRequesterSurfaceKind = rawArgs.surface
      ?? (chatSessionId ? "desktop-host" : "headless");
    const canAsk = rawArgs.intent === "preview" || rawArgs.intent === "test" ? where : deps.requestChatInput;
    const interactive = !automation && surfaceKind !== "headless" && Boolean(chatSessionId && canAsk);

    const liveHumanHold = deps.hasHumanCloudPhoneHold
      ? deps.hasHumanCloudPhoneHold({ chatSessionId, laneId })
      : cloudSnap.value.humanHoldActive;
    const teamCount = ascRaw.teamCount ?? ascRaw.teams?.length ?? (ascRaw.connected ? 1 : 0);
    const facts: MobilePlanFacts = {
      host: {
        ageMs: hostSnap.ageMs,
        stale: hostSnap.stale,
        readiness: hostRaw.readiness,
        platform: hostRaw.platform,
        isCloudHost: hostRaw.isCloudHost === true,
        asleepCloudLinux: hostRaw.asleepCloudLinux === true,
        machineKey: hostRaw.machineKey ?? null,
        machineName: hostRaw.machineName ?? (tidyHostName(os.hostname()) || null),
        xcodeVersion: hostRaw.xcodeVersion ?? null,
        iosSdkVersion: hostRaw.iosSdkVersion ?? null,
        hasLaneSimulator: hostRaw.hasLaneSimulator === true,
        laneSimulatorUdid: hostRaw.laneSimulatorUdid ?? null,
        detail: hostRaw.detail ?? null,
        memoryStress: deps.readMemoryStress
          ? await deps.readMemoryStress().catch(() => null)
          : null,
        expoAccount: deps.readExpoAccount?.() ?? null,
      },
      surface: {
        kind: surfaceKind,
        interactive,
        chatSessionId,
      },
      fleet: {
        ageMs: fleetSnap.ageMs,
        stale: fleetSnap.stale,
        peers: rankedPeers,
      },
      cloudIphone: {
        ageMs: cloudSnap.ageMs,
        stale: cloudSnap.stale,
        available: cloudSnap.value.available,
        kindA: cloudSnap.value.kindA,
        kindB: cloudSnap.value.kindB,
        ratePerMin: cloudSnap.value.ratePerMin,
        rateLabel: cloudSnap.value.rateLabel,
        creditsLeft: cloudSnap.value.creditsLeft,
        planRulesId: cloudSnap.value.planRulesId,
        slotHolder: cloudSnap.value.slotHolder,
        humanHoldActive: liveHumanHold || cloudSnap.value.humanHoldActive,
        reason: cloudSnap.value.reason,
      },
      cloudMac: cloudMacSnap?.value ?? null,
      app: appFact,
      asc: {
        connected: ascRaw.connected,
        offHere: ascRaw.offHere === true,
        teamCount,
        boundTeamId: ascRaw.boundTeamId ?? null,
        boundTeamName: ascRaw.boundTeamName ?? null,
        defaultTeamId: ascRaw.defaultTeamId ?? null,
        defaultTeamName: ascRaw.defaultTeamName ?? null,
        role: ascRaw.role ?? null,
        storage: ascRaw.storage,
        cloudAllowed: ascRaw.cloudAllowed,
        ...(ascRaw.allowLocalAscLogin !== undefined ? { allowLocalAscLogin: ascRaw.allowLocalAscLogin } : {}),
        teams: ascRaw.teams,
        multiTeamUnbound: ascRaw.connected && teamCount > 1 && !ascRaw.boundTeamId,
      },
      preferences: {
        chatOverride: { ios: pick?.scope === "chat" ? pick.place : null },
        laneDefaults: prefState.laneDefaults,
        projectDefaults: prefState.projectDefaults,
        resolved: Object.fromEntries(
          Object.entries(prefState.resolved).map(([k, v]) => [
            k,
            {
              value: v!.value,
              source: v!.source,
              ...(v!.label ? { label: v!.label } : {}),
              ...(v!.price ? { price: v!.price } : {}),
              ...(v!.at ? { at: v!.at } : {}),
            },
          ]),
        ),
        offlineFallbackNotice: null,
      },
      physicalIphone: {
        ...(physicalSnap ? { ageMs: physicalSnap.ageMs, stale: physicalSnap.stale, hint: physicalSnap.value.hint } : {}),
        available: physicalDevices.some(isPhoneReady),
        devices: physicalDevices,
        savedUdid: prefState.resolved.physical_iphone_udid?.value ?? physicalSnap?.value.preferredUdid ?? null,
      },
      spendConsent: {
        active: spendEval.active,
        scope: spendEval.scope,
        resource: spendEval.consent?.resource ?? null,
        capMinutesPerDay: spendEval.consent?.capMinutesPerDay ?? null,
        usedMinutesToday: spendEval.usedMinutesToday,
        withinCap: spendEval.withinCap,
        expiresAt: spendEval.consent?.expiresAt ?? null,
        expired: spendEval.expired,
      },
    };

    // A release's own readiness, read before the plan so the card can say
    // what has to be fixed first: the disk, and Apple (read-only, cached briefly).
    if (rawArgs.intent === "ship" && appFact.root && appFact.stack !== "monorepo-multi-target") {
      const bundleId = appFact.bundleIdentifier?.trim();
      // The team this upload signs with, in the upload's order: the project's,
      // the remembered one, or the only one. With several and none chosen, the release checks per team.
      const lookupTeam = facts.asc.boundTeamId ?? prefState.resolved.apple_team_id?.value
        ?? (facts.asc.multiTeamUnbound ? null : facts.asc.defaultTeamId);
      // A card is a fresh look: an app created a moment ago is seen.
      if (rawArgs.ask) appRecordCache.clear();
      // Several teams: each ship row signs with its own team, so each team's record is read.
      const canLookup = Boolean(bundleId && facts.asc.connected && !facts.asc.offHere && deps.lookupAscAppRecord && !isPlaceholderBundleId(bundleId));
      const teamIds = [...new Set([
        ...(lookupTeam ? [lookupTeam] : []),
        ...((facts.asc.teams?.length ?? 0) > 1 ? facts.asc.teams!.map((team) => team.id) : []),
      ])];
      const signing = await readSigningFacts(appFact.root, appFact.stack, bundleId || null).catch(() => null);
      // Apple is asked for the team only when the project names none.
      const question: AscSigningQuestion = {
        ...(signing?.team === null ? { developerTeam: true } : {}),
        ...(signing && signing.appGroupBundleIds.length > 0 ? { appGroupBundleIds: signing.appGroupBundleIds } : {}),
      };
      const lookup = (teamId: string) => appRecordCache.read(JSON.stringify([account, teamId, bundleId, question]),
        () => deps.lookupAscAppRecord!({ bundleId: bundleId!, teamId, ...question }),
        { state: "unchecked", reason: "couldn't reach App Store Connect", keyRefused: false }).then((snap) => snap.value);
      const [release, records] = await Promise.all([
        readReleaseDiskFacts(appFact.root, appFact.stack, appFact.bundleIdentifier?.trim() || null).catch(() => null),
        canLookup ? Promise.all(teamIds.map(lookup)) : Promise.resolve([]),
      ]);
      if (release) facts.app.release = { ...release, ...(signing?.team !== undefined ? { developmentTeam: signing.team } : {}) };
      const recordState = (record: (typeof records)[number]) => record.state === "found" ? "found" as const
        : record.state === "no_app" ? "missing" as const : record.keyRefused ? "key-refused" as const : "unchecked" as const;
      const byTeam = Object.fromEntries(teamIds.map((teamId, index) => [teamId, records[index]]).filter(([, record]) => record)
        .map(([teamId, record]) => [teamId, recordState(record as (typeof records)[number])]));
      if (lookupTeam && byTeam[lookupTeam]) {
        facts.asc.appRecord = byTeam[lookupTeam];
        facts.asc.appRecordTeamId = lookupTeam;
      }
      if (teamIds.length > 1 && records.length) facts.asc.appRecordByTeam = byTeam;
      const answered = records.map((record, index) => ({ teamId: teamIds[index]!, record }))
        .flatMap(({ teamId, record }) => record.state === "unchecked" ? [] : [{ teamId, record }]);
      const developerTeams = answered.flatMap(({ teamId, record }) => record.developerTeam ? [[teamId, record.developerTeam] as const] : []);
      if (developerTeams.length) facts.asc.developerTeams = Object.fromEntries(developerTeams);
      // Warned about for the team that ships it; another team's Apple account doesn't hold these IDs.
      const shipping = answered.find(({ teamId, record }) => teamId === lookupTeam || (!lookupTeam && record.state === "found"));
      if (shipping?.record.appGroupsOff?.length) facts.asc.appGroupsOff = shipping.record.appGroupsOff;
    }

    const planResult = resolveMobilePlan({
      intent: rawArgs.intent,
      facts,
      explicitSubpath,
      workspaceRoot: effectiveRoot,
      requestedPlanId: rawArgs.planId ?? null,
      laneId,
      cloudSupportsTests: cloudSnap.value.supportsTests,
      eligibility: cloudSnap.value.eligibility,
      // A dismissal keeps a saved choice eligible for the usual checks.
      // Without one, don't substitute an automatic destination.
      change: rawArgs.change === true || hold === "no" || (hold === "closed" && !pick),
      ask: rawArgs.ask === true,
      automation,
      targetPreference: answer?.place ?? rawArgs.targetPreference,
      approvedPeers,
      paidApproval,
      previousPeer: automaticPeer?.place,
      build: rawArgs.build,
      now: now(),
    });
    // The agent chose this app (a --path, a --project-root or its shell's folder), not the repository's one app.
    const agentChoseApp = appFact.stack !== "monorepo-multi-target" && (outside.root !== null
      || Boolean(requestArgs.path || requestArgs.projectRoot || (cwd && cwd !== effectiveRoot)));
    const appName = agentChoseApp && appFact.root ? appTitleName(appFact.root, outside.root ? null : effectiveRoot) : undefined;

    let resolved: TargetedMobilePlan = {
      ...(outside.root ? withOutsidePlanRoot(planResult, outside.root) : planResult),
      ...(outside.note ? { why: `${outside.note} ${planResult.why}`.trim() } : {}),
      ...(appName ? { appName } : {}),
      target: { machine: facts.host.machineName || os.hostname(), laneId, projectRoot: base, appRoot: appFact.root },
    };

    // A new lane device on this Mac: which model it would be, and the models
    // the person can pick instead (the card's "Simulator: <model> · Change").
    const simulatorOptionIds = newLaneSimulatorOptionIds(resolved, laneId);
    const readSimulatorModels = deps.readSimulatorModels;
    if (laneId && simulatorOptionIds.length && readSimulatorModels) {
      const models = (await simulatorModelCache.read("", () => readSimulatorModels(laneId), null)).value;
      // Read the mutable last-used model live (outside the runtime cache) so a
      // newly created primary device on another lane updates the next plan at once.
      const lastDeviceType = deps.readLastSimulatorModel ? deps.readLastSimulatorModel() : (models?.lastDeviceType ?? null);
      const simulatorModel = models
        ? buildApplePlanSimulatorModel({
          optionIds: simulatorOptionIds,
          runtimes: models.runtimes,
          preferred: prefState.projectDefaults.sim_model?.value ?? null,
          last: lastDeviceType,
        })
        : null;
      if (simulatorModel) {
        resolved = { ...resolved, simulatorModel };
        // This project has no model yet and a new device would be made without
        // a card: ask once, so the person picks the model. Only a request that
        // can show a card to a person; a headless one runs as before.
        // Never over a place the person already picked: that card would ask them again.
        const autoPick = resolved.mode === "auto" && resolved.chosen?.source !== "saved-pref" ? resolved.chosen?.optionId ?? null : null;
        if (!simulatorModel.current && autoPick && simulatorModel.optionIds.includes(autoPick)
          && rawArgs.ask && interactive) {
          resolved = { ...resolved, mode: "ask", chosen: null, why: "Choose a simulator model for this project, then where to run your app." };
        }
      }
    }

    // A remembered paid choice is reused only at its live price, never a cached one.
    const savedPick = resolved.mode === "auto" && resolved.chosen?.source === "saved-pref"
      ? resolved.options.find((option) => option.id === resolved.chosen!.optionId) ?? null : null;
    if (savedPick?.cost.requiresSpendConsent && !rawArgs.livePrice) {
      cloudCache.clear();
      cloudMacCache.clear();
      fleetCache.clear();
      // The same request priced again keeps its place in the chat's order.
      return await plan({ ...rawArgs, livePrice: true }, { ...retry, askSeq });
    }

    const appKey = appFact.root ?? explicitSubpath ?? "";
    // A late pick replays the request for this same app folder. A folder found
    // from the agent's shell is named outright: with --lane, the CLI no longer
    // forwards that shell's folder.
    const replayRoot = requestArgs.projectRoot ?? (outside.root ? rawArgs.projectRoot ?? outside.root : null);
    // In the lane, an app found from the shell's folder is named by its lane path for the same reason.
    const replayPath = requestArgs.projectRoot ? requestArgs.path
      : !outside.root ? requestArgs.path ?? explicitSubpath ?? undefined
        : rawArgs.projectRoot ? rawArgs.path : rawArgs.path ?? outside.subpath;
    // The same request again, for the same app (by its folder: the agent's
    // shell folder is not forwarded once a folder is named), quoted for this
    // shell, as the agent wrote it, so it resolves to the same steps.
    const resumeFor = (place?: string) => [BRAND.CLI, "apple", "plan", rawArgs.intent,
      // The card's own lane: a --path is relative to it, and the answer is kept under it.
      ...(laneId ? ["--lane", laneId] : []),
      ...(replayRoot ? ["--project-root", replayRoot] : []),
      ...(replayPath ? ["--path", replayPath] : []),
      ...targetFlags(place),
      ...buildFlags(rawArgs.build),
      "--ask"].map((word) => quotePrintedWord(word)).join(" ");

    // Match the resolved option, since the CLI also accepts display names and bare keys.
    const waitingOption = resolved.mode === "wait" && requestedPeer ? simulatorTarget(resolved.options, requestedPeer) : null;
    const previousPeer = waitingOption && (!pick || paidApproval)
      ? approvedPeers?.find((grant) => !grant.price && sameDevicePlace(grant.place, placeOfOption(waitingOption))) ?? automaticPeer
      : null;
    const resumeCommand = resumeFor(previousPeer?.place ?? rawArgs.targetPreference);

    // A preview or a test asks through the one "Where should iPhone work run?" card.
    if (rawArgs.intent === "preview" || rawArgs.intent === "test") {
      if (!where || !chatSessionId || !rawArgs.ask || !interactive) return resolved;
      const target = { kind: "ios" as const, chatSessionId, laneId };
      const noteChoice = (done: TargetedMobilePlan, scope: DevicePickScope | null) => {
        const option = done.options.find((entry) => entry.id === done.chosen?.optionId);
        // Said only when it could have run somewhere else.
        if (option && (scope || done.options.some((entry) => entry !== option && !entry.unavailable))) {
          where.noteUse(target, { place: placeOfOption(option), label: option.label, price: applePlanPriceKey(option.cost), scope });
        }
      };
      const waitingFor = previousPeer ?? pick;
      if (resolved.mode === "wait" && waitingFor) {
        const message = where.waitForRoom(target, waitingFor, resolved.why, resumeCommand, waitGeneration);
        return { ...resolved, answerWait: { state: "cooling", answerableUntil: null, message } };
      }
      if (resolved.mode === "auto") noteChoice(resolved, resolved.chosen?.source === "saved-pref" ? pick?.scope ?? null : null);
      if (resolved.mode !== "ask") return resolved;
      const askTarget = { ...target, defaultScope: "chat" as const };
      const outcome = await where.ask({
        ...askTarget,
        change: rawArgs.change,
        places: planPlaces(resolved),
        reread: async () => {
          invalidateCache();
          return planPlaces(await plan({ ...rawArgs, ask: false }));
        },
        reason: rawArgs.why?.trim() || (rawArgs.intent === "test" ? `Run the ${appName ? `${appName} ` : ""}tests` : `Open ${appName ? `the ${appName} app` : "the app"}`),
        notice: resolved.facts.preferences.offlineFallbackNotice,
        waitMs: rawArgs.timeoutMs ?? null,
        resume: resumeFor,
        simulatorModel: resolved.simulatorModel ?? null,
        onAnswers: (picked, answers) => {
          const line = resolved.simulatorModel;
          if (line?.optionIds.includes(picked.option.id)) {
            saveSimulatorModelPick({ prefs: deps.prefs, projectId: deps.projectId, line, modelId: firstAnswer(answers, APPLE_PLAN_SIM_MODEL_QUESTION_ID) });
          }
        },
      });
      if (outcome.state === "no") return { ...resolved, chosen: { optionId: "stop", source: "user-card", declined: true }, answerWait: null, why: outcome.message };
      if (outcome.state !== "picked") return { ...resolved, chosen: null, answerWait: { state: outcome.state, answerableUntil: null, message: outcome.message } };
      // Recheck this app against the actual answer, preserving the caller's
      // requested target on the result for the CLI.
      const next = await plan({ ...rawArgs, ask: false, change: false, livePrice: true }, { answer: outcome.pick });
      next.targetPreference = rawArgs.targetPreference;
      // Never open another card or attribute a different route to this answer
      // if the choice changed, went offline or rose in price during the replan.
      const selected = next.options.find((option) => option.id === next.chosen?.optionId);
      if (next.mode !== "auto" || next.chosen?.source !== "saved-pref" || !selected
        || !sameDevicePlace(placeOfOption(selected), outcome.pick.place)) {
        if (next.mode === "wait" || next.mode === "block") return next;
        return {
          ...next, mode: "ask", chosen: null, fallbackOptionId: "stop",
          answerWait: { state: "closed", answerableUntil: null, message: "The choice changed or is no longer available. Nothing ran." },
        };
      }
      noteChoice(next, outcome.pick.scope);
      const paid = selected.cost.requiresSpendConsent;
      return { ...next, chosen: { optionId: next.chosen.optionId, source: "user-card", remembered: outcome.pick.scope !== "chat", ...(paid ? { creditsConfirmed: true } : {}) } };
    }

    const askKey = chatSessionId ? [account, deps.projectId, laneId ?? "", chatSessionId, rawArgs.intent, appKey, rawArgs.targetPreference ?? "", ...buildFlags(rawArgs.build)].join("\u0000") : "";
    // A pick already made on this request's card is read before anything else.
    const pendingAsk = rawArgs.ask && chatSessionId ? openPlanAsks.get(askKey) : undefined;

    // A remembered choice, or the obvious free pick, runs without a card; the
    // chat shows a one-line receipt with Change so the person sees what ran.
    // Only for the agent's own --ask run, never a re-check.
    if (!pendingAsk && rawArgs.ask && resolved.mode === "auto" && (resolved.chosen?.source === "saved-pref" || resolved.chosen?.source === "auto") && chatSessionId && deps.recordChoiceReceipt) {
      const receipt = buildApplePlanReceiptMetadata(resolved);
      if (receipt) {
        const picked = receipt.options[0]!;
        void Promise.resolve(deps.recordChoiceReceipt(chatSessionId, {
          title: receipt.receipt ?? receipt.question,
          providerMetadata: { [APPLE_PLAN_CARD_METADATA_KEY]: receipt },
          questions: [{
            id: APPLE_PLAN_OPTION_QUESTION_ID, header: "Apple target", question: receipt.question, allowsFreeform: false,
            options: [{ label: picked.label, value: picked.id }],
          }],
          answers: { [APPLE_PLAN_OPTION_QUESTION_ID]: [picked.id] },
        })).catch(() => {});
      }
    }

    if (!pendingAsk && (!rawArgs.ask || resolved.mode !== "ask" || resolved.options.length === 0)) {
      return resolved;
    }

    // Picked on this chat's card minutes ago and still offered as the same route: run it again, no second card.
    const again = !pendingAsk && !rawArgs.change && !rawArgs.targetPreference && askKey && rawArgs.intent !== "ship"
      ? recentPickStillOffered(askKey, resolved, now().getTime()) : null;
    if (again) return { ...resolved, mode: "auto", chosen: { optionId: again.id, source: "user-card", recentPick: true } };

    if (!chatSessionId || !deps.requestChatInput || !interactive) {
      return resolved;
    }

    // Post the user-only question card. The card outlives this call's wait:
    // a person who answers later is read by the same command run again.
    const nowMs = now().getTime();
    for (const [key, entry] of openPlanAsks) {
      if (entry.settledAt != null && nowMs - entry.settledAt > APPLE_PLAN_ANSWER_KEEP_MS) openPlanAsks.delete(key);
    }
    const waitMs = Math.min(Math.max(1_000, Math.floor(rawArgs.timeoutMs ?? APPLE_PLAN_DEFAULT_ASK_WAIT_MS)), APPLE_PLAN_CARD_LIFETIME_MS);
    let ask = openPlanAsks.get(askKey);
    // A Change asks afresh: the open card (if any) is replaced by the new one.
    if (ask && rawArgs.change && ask.settledAt == null) {
      // An older Change still probing never closes a newer one's card.
      if (latestPlanAsk.get(chatSessionId) !== askSeq) {
        return { ...resolved, chosen: null, answerWait: { state: "closed", answerableUntil: null, message: "A newer question from this chat replaced this one. Nothing ran." } };
      }
      ask.replace();
      ask = undefined;
    }
    if (!ask && latestPlanAsk.get(chatSessionId) !== askSeq) {
      return { ...resolved, chosen: null, answerWait: { state: "closed", answerableUntil: null, message: "A newer question from this chat replaced this one. Nothing ran." } };
    }
    if (!ask) {
      // One open plan card per chat: a newer card closes the older one as replaced.
      for (const [key, entry] of openPlanAsks) {
        if (key === askKey || entry.chatSessionId !== chatSessionId) continue;
        if (entry.settledAt == null) entry.replace();
        else if (!entry.consumed) openPlanAsks.delete(key);
      }
      const lifetimeMs = cardTimeoutMs({ timeoutMs: Math.max(waitMs, APPLE_PLAN_CARD_LIFETIME_MS) });
      const closer = new AbortController();
      const created: OpenPlanAsk = {
        chatSessionId,
        answerableUntil: nowMs + lifetimeMs,
        settledAt: null,
        consumed: false,
        waiters: 0,
        replaced: false,
        replace: () => {
          created.replaced = true;
          closer.abort(APPLE_PLAN_REPLACED);
        },
        result: askPerson(resolved, rawArgs, { laneId, chatSessionId, lifetimeMs, signal: closer.signal }),
      };
      const evict = () => { if (openPlanAsks.get(askKey) === created) openPlanAsks.delete(askKey); };
      // A failed ask, a card that closed unanswered and a card refreshed
      // after its options expired leave nothing to read: the next run asks again.
      void created.result.then((settled) => {
        created.settledAt = now().getTime();
        if (settled.answerWait?.state === "closed" || created.replaced) {
          evict();
          return;
        }
        // Whether a run was waiting when the answer came: read now, before any
        // waiting run's own wait ends. A waiting run gets the answer; one that
        // came after every run stopped waiting means the agent ended its turn.
        const late = created.waiters === 0;
        if (!late || !deps.tellAgent || !settled.chosen) return;
        const tell = deps.tellAgent;
        // On the next tick: a run that read the answer from the open card meanwhile wins.
        setTimeout(() => {
          if (created.consumed) return;
          if (settled.chosen!.declined) {
            created.consumed = true;
            evict();
            void tell(chatSessionId,
              "The person answered your Apple question: they chose Not now. Nothing ran. "
                + "Don't run any of its options. Carry on without it, or ask them in one short line what they'd like.").catch(() => {});
            return;
          }
          const pick = settled.options.find((option) => option.id === settled.chosen!.optionId) ?? null;
          if (!pick) return;
          const price = pick.cost.kind === "credits" ? ` They agreed to its price on the card (${pick.cost.label}).` : "";
          void tell(chatSessionId, [
            `The person picked "${pick.label}" on your Apple card.${price}`,
            `Run \`${resumeCommand}\` now to get its steps, then carry on with them.`,
          ].join(" ")).catch(() => {});
        }, 0);
      }, evict);
      openPlanAsks.set(askKey, created);
      ask = created;
    }
    const current = ask;
    let waitTimer: ReturnType<typeof setTimeout> | null = null;
    current.waiters += 1;
    // A wait that covers the card's whole life reads the card's own end.
    const answered = await (nowMs + waitMs >= current.answerableUntil
      ? current.result
      : Promise.race([
        current.result,
        new Promise<null>((resolve) => { waitTimer = setTimeout(() => resolve(null), waitMs); }),
      ])).finally(() => {
      if (waitTimer) clearTimeout(waitTimer);
      current.waiters -= 1;
    });
    if (!answered) {
      // The choice is the person's: no default is taken for them, paid or free.
      return {
        ...resolved,
        chosen: null,
        answerWait: {
          state: "waiting",
          answerableUntil: new Date(current.answerableUntil).toISOString(),
          message: `Waiting for the person's answer on the card. Pick nothing and open no other card. End your turn now with one short line: "${APPLE_PLAN_WAITING_LINE}." Their answer arrives in this chat as a message with the command to continue.`,
        },
      };
    }
    // An answer is read once, by one run: a second reader of the same pick
    // (a concurrent or repeated command) never gets runnable steps from it.
    if (openPlanAsks.get(askKey) === current) openPlanAsks.delete(askKey);
    if (current.replaced) {
      return { ...resolved, chosen: null, answerWait: { state: "closed", answerableUntil: null, message: "A newer card from this chat replaced this one. Nothing ran." } };
    }
    if (current.consumed && answered.chosen && !answered.chosen.declined) {
      return { ...resolved, chosen: null, answerWait: { state: "closed", answerableUntil: null, message: "Another run already used this answer. Nothing ran here." } };
    }
    current.consumed = true;
    // The pick is re-checked against this run's fresh facts before it is
    // handed out: the same choice, at the same price, running the same steps.
    const picked = answered.chosen && !answered.chosen.declined
      ? answered.options.find((option) => option.id === answered.chosen!.optionId) ?? null : null;
    // Check again is a refresh, not a place: it needs no matching option now.
    if (picked && picked.id !== "check-again" && !resolved.options.some((option) => !option.unavailable && sameRoute(option, picked))) {
      return { ...resolved, chosen: null, answerWait: { state: "closed", answerableUntil: null, message: "The person's choice is no longer available. Nothing ran; plan again." } };
    }
    // Still nothing uploads while a readiness line is open.
    if (picked && picked.publishes && !picked.fixes && rawArgs.intent === "ship" && applePlanHasBlockers(resolved)) {
      return { ...resolved, chosen: null, answerWait: { state: "closed", answerableUntil: null, message: "This app isn't ready to upload yet. Nothing ran; fix the open lines first." } };
    }
    rememberRecentPick(askKey, rawArgs.intent, picked, now().getTime());
    return answered;
  };

  /** Shows the card and resolves with the person's answer, a "Not now", or `closed` when nobody answered. */
  const askPerson = async (
    resolved: TargetedMobilePlan,
    rawArgs: ApplePlanRequestArgs & { cwd?: string; projectRoot?: string },
    scope: { laneId: string | null; chatSessionId: string; lifetimeMs: number; signal: AbortSignal },
  ): Promise<TargetedMobilePlan> => {
    const { laneId, chatSessionId } = scope;
    const card = buildApplePlanCardMetadata(resolved);
    let pickedOption: MobilePlanOption | null = null;
    let answeredPlan: TargetedMobilePlan = resolved;
    let remembered = false;
    let creditsConfirmed = false;
    // Options expired under the card: its "Not now" is a refresh, not a refusal.
    let expiredSeen = false;
    /** The pick's saved choice: written only once the card is accepted, so a Stop saves nothing. */
    const commitChoice: { run: (() => Promise<void>) | null } = { run: null };
    const hasAnySpendOption = card.options.some((opt) => opt.requiresSpendConsent);
    const simulatorQuestion = simulatorModelQuestion(card);

    const questions: NonNullable<Parameters<CardRequestChatInput>[0]["questions"]> = [
      {
        id: APPLE_PLAN_OPTION_QUESTION_ID,
        header: "Apple target",
        question: card.question,
        allowsFreeform: false,
        // A plain card (DAEX Mobile) lists only what can be picked now: no
        // upload while a readiness line is open, only that line's fix.
        options: card.options.filter((opt) => !opt.unavailable
          && !(resolved.intent === "ship" && applePlanHasBlockers(resolved) && opt.publishes && !opt.fix)).map((opt) => ({
          label: opt.label,
          value: opt.id,
          // A plain card (DAEX Mobile) shows this one line: what happens, and roughly how long.
          // Credits, or a paid outside account, is on the plain card too; "Free" is already in the label.
          description: [opt.subtitle, opt.costKind === "credits" || opt.costOutside ? opt.costBadge : null, opt.eta].filter(Boolean).join(" · "),
          recommended: opt.recommended,
        })),
      },
      ...(card.canRemember
        ? [{
            id: APPLE_PLAN_REMEMBER_QUESTION_ID,
            header: "Remember",
            question: card.rememberScopeLabel,
            allowsFreeform: false,
            options: [
              { label: card.rememberScopeLabel, value: resolved.remember.defaultScope, recommended: false },
              { label: "Just this once", value: "once", recommended: true },
            ],
          }]
        : []),
      // The model a new lane device starts as, for the options the line belongs to.
      ...(simulatorQuestion ? [simulatorQuestion] : []),
      ...(hasAnySpendOption
        ? [{
            id: APPLE_PLAN_SPEND_CONFIRM_QUESTION_ID,
            header: "Credits",
            question: "Using a cloud option spends credits. Confirm to spend them for this run.",
            allowsFreeform: false,
            // A free pick answers "no": a form that needs every question answered still submits it.
            options: [
              { label: "Spend credits for this run", value: APPLE_PLAN_SPEND_CONFIRM_VALUE },
              { label: "Don't spend credits", value: "no", recommended: true },
            ],
          }]
        : []),
    ];

    const beforeAccept = async (answers: Record<string, string[]>): Promise<void> => {
      const chosenId = firstAnswer(answers, APPLE_PLAN_OPTION_QUESTION_ID).trim();
      let found = resolved.options.find((o) => o.id === chosenId) ?? null;
      if (!found) throw new Error("Pick one of the options.");
      if (found.unavailable) throw new Error("Not ready yet. Tap Set it up.");
      let basis = resolved;
      // An answer after the plan's window is checked against fresh facts: the
      // same choice, at the same cost, must still be on offer.
      // A paid choice is checked at its live price every time, inside the window too.
      // A ship pick is checked against fresh readiness too: an icon removed or
      // an app created since the card opened changes what may run.
      // Check again only asks for a fresh look: never refused as expired.
      if (found.id !== "check-again" && (now().getTime() > Date.parse(resolved.validUntil) || found.cost.requiresSpendConsent || rawArgs.intent === "ship")) {
        // A paid pick is priced live, never from a cached price: a changed rate is a new choice.
        if (found.cost.requiresSpendConsent) {
          cloudCache.clear();
          fleetCache.clear();
        }
        if (rawArgs.intent === "ship") appRecordCache.clear();
        const fresh = await plan({ ...rawArgs, ask: false });
        const again = fresh.options.find((o) => o.id === chosenId) ?? null;
        // A changed price, team, app or machine is a different choice; one no longer ready is gone.
        if (!again || again.unavailable || !sameRoute(again, found)) {
          expiredSeen = true;
          throw new Error("These options have expired.");
        }
        found = again;
        basis = fresh;
      }

      // Never an upload that would fail: while a readiness line is open,
      // only that line's own fix can be picked.
      if (rawArgs.intent === "ship" && found.publishes && !found.fixes && applePlanHasBlockers(basis)) {
        throw new Error("Finish the steps above first.");
      }
      if (found.unavailable) throw new Error("Not ready yet. Tap Set it up.");

      // Saving a device never pays for it: every credit run is confirmed here.
      if (found.cost.requiresSpendConsent
        && firstAnswer(answers, APPLE_PLAN_SPEND_CONFIRM_QUESTION_ID).trim() !== APPLE_PLAN_SPEND_CONFIRM_VALUE) {
        throw new Error("Confirm the credit cost to continue.");
      }

      // Replaced or closed while this answer was being checked: it writes nothing.
      if (scope.signal.aborted) throw new Error("A newer question replaced this one.");

      // Check again probes everything fresh: a Mac just woken or a phone just set up shows now.
      if (found.id === "check-again") {
        hostCache.clear();
        fleetCache.clear();
        cloudCache.clear();
        physicalCache.clear();
      }
      pickedOption = found;
      answeredPlan = basis;
      creditsConfirmed = found.cost.requiresSpendConsent;

      commitChoice.run = async () => {
      const rememberAnswer = firstAnswer(answers, APPLE_PLAN_REMEMBER_QUESTION_ID).trim().toLowerCase();
      const wantsRemember = rememberAnswer === "lane" || rememberAnswer === "project" || rememberAnswer === "yes";
      const targetScopeLaneId = rememberAnswer === "project" || !laneId ? null : laneId;

      // "Use this next time" works on any option. A paid one is saved with
      // the price the person agreed to: it is reused only at that price.
      if (wantsRemember && found.prefWrite && !found.fixes) {
        deps.prefs.setPreference(
          {
            projectId: deps.projectId,
            laneId: targetScopeLaneId,
            slot: found.prefWrite.slot,
            value: found.prefWrite.value,
            label: found.prefWrite.label ?? null,
            price: applePlanPriceKey(found.cost),
          },
          { writer: "plan-ask-card" },
        );
        remembered = true;
      } else if (!wantsRemember && rawArgs.change && resolved.remember.slot && !found.fixes && found.id !== "check-again") {
        // Change, then "not next time": the old remembered choice goes.
        const slot = resolved.remember.slot;
        const prefs = resolved.facts.preferences;
        if (laneId && prefs.laneDefaults[slot]) deps.prefs.clearPreference({ projectId: deps.projectId, laneId, slot }, { writer: "plan-ask-card" });
        else if (prefs.projectDefaults[slot]) deps.prefs.clearPreference({ projectId: deps.projectId, laneId: null, slot }, { writer: "plan-ask-card" });
      }

      // The model on the card's simulator line is this project's from now on,
      // checked against the models this card offered.
      if (card.simulatorModel?.optionIds.includes(found.id)) {
        saveSimulatorModelPick({
          prefs: deps.prefs,
          projectId: deps.projectId,
          line: card.simulatorModel,
          modelId: firstAnswer(answers, APPLE_PLAN_SIM_MODEL_QUESTION_ID),
        });
      }
      };
    };

    const response = await deps.requestChatInput!({
      chatSessionId,
      title: card.question,
      body: card.explainer ?? card.question,
      timeoutMs: scope.lifetimeMs,
      signal: scope.signal,
      allowsFreeform: false,
      eventDescription: card.question,
      providerMetadata: { [APPLE_PLAN_CARD_METADATA_KEY]: card },
      questions,
      beforeAccept,
    });

    if (response.timedOut) {
      return {
        ...resolved,
        chosen: null,
        answerWait: {
          state: "closed",
          answerableUntil: null,
          message: "No answer. The card closed without a pick and nothing ran.",
        },
      };
    }

    if (expiredSeen && (cardWasDeclined(response) || !pickedOption)) {
      return {
        ...resolved,
        chosen: null,
        answerWait: { state: "closed", answerableUntil: null, message: "The options expired before a pick. Nothing ran; plan again." },
      };
    }

    if (cardWasDeclined(response) || !pickedOption) {
      return {
        ...resolved,
        chosen: { optionId: "stop", source: "user-card", declined: true },
      };
    }

    const finalChoice: MobilePlanOption = pickedOption;
    await commitChoice.run?.();
    return {
      ...answeredPlan,
      chosen: {
        optionId: finalChoice.id,
        source: "user-card",
        remembered,
        ...(creditsConfirmed ? { creditsConfirmed: true } : {}),
      },
    };
  };

  const invalidateCache = (): void => {
    cloudMacCache.clear();
    simulatorModelCache.clear();
    fleetCache.clear();
    cloudCache.clear();
    physicalCache.clear();
    hostCache.clear();
    appFactCache.clear();
  };

  return {
    // One argument from outside: the retry slot stays internal.
    plan: (rawArgs: Parameters<typeof plan>[0]) => plan(rawArgs),
    /** Every place iPhone work can run now, for no app in particular. */
    places: async (input: { chatSessionId: string | null; laneId: string | null; fresh: boolean }): Promise<WherePlace[]> => {
      if (input.fresh) invalidateCache();
      return planPlaces(await plan({ intent: "preview", chatSessionId: input.chatSessionId, laneId: input.laneId, change: true, livePrice: true }, { anyApp: true }));
    },
    invalidateCache,
    prefs: deps.prefs,
  };
}

export type ApplePlanResolver = ReturnType<typeof createApplePlanResolver>;
