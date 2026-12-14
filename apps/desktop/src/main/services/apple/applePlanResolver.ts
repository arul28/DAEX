import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  APPLE_PLAN_CARD_METADATA_KEY,
  APPLE_PLAN_DEFAULT_SPEND_CAP_MIN_PER_DAY,
  APPLE_PLAN_OPTION_QUESTION_ID,
  APPLE_PLAN_REMEMBER_QUESTION_ID,
  APPLE_PLAN_SPEND_CONFIRM_QUESTION_ID,
  APPLE_PLAN_SPEND_CONFIRM_VALUE,
  MOBILE_PLAN_SCHEMA_VERSION,
  MOBILE_PLAN_VALIDITY_MS,
  type AppleHostReadiness,
  type ApplePlanCardMetadata,
  type ApplePlanCloudIphoneKindA,
  type ApplePlanCloudIphoneKindB,
  type ApplePlanPeerMac,
  type ApplePlanPhysicalIphone,
  type ApplePlanPrefSlot,
  type ApplePlanRequestArgs,
  type AppleRequesterSurfaceKind,
  type AppleSpendConsentResource,
  type MobilePlan,
  type MobilePlanChosen,
  type MobilePlanFacts,
  type MobilePlanIntent,
  type MobilePlanOption,
} from "../../../shared/applePlan";
import { BRAND } from "../../../shared/brand";
import { quoteShellArg } from "../../../shared/shell";
import { CLOUD_PHONE_IDLE_MINUTES } from "../../../shared/cloudPhone";
import { AdeExpectedError } from "../../../shared/expectedError";
import { isPathInside } from "../shared/pathCompare";
import {
  CARD_REQUEST_DEFAULT_TIMEOUT_MS,
  cardTimeoutMs,
  cardWasDeclined,
  firstAnswer,
  type CardRequestChatInput,
} from "../chat/chatCardRequest";
import { detectAppleAppFact, type DynamicExpoConfigIntrospector } from "./applePlanAppDetect";
import { checkExpoGoPhysicalCompatibility } from "../expo/expoGoPhysicalCompat";
import { evaluateCloudPhoneOperationEligibility, type CloudPhoneEligibilityFacts } from "../adeCloud/cloudPhoneEligibility";
import { ENTITLEMENT_WARNING_TEMPLATES } from "./appDropShareProvider";
import { APPLE_WORKSPACE_ESCAPE_MESSAGE, applePlanWorkspace, appleWorkspacePath, isNetworkPath, resolveAppleNamedFolder } from "./appleWorkspace";
import type { ApplePlanPrefsStore } from "./applePlanPrefs";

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
  probeCloudIphone?: (input: { chatSessionId: string | null; laneId?: string | null }) => Promise<RawCloudIphoneFact>;
  /** O(1) live human-hold check run outside cache so a human hold is never stale. */
  hasHumanCloudPhoneHold?: (input: { chatSessionId: string | null; laneId: string | null }) => boolean;
  probeAsc?: (input: { projectId: string; projectRoot: string | null }) => Promise<RawAscFact>;
  probePhysicalIphones?: PhysicalIphoneProbe;
  getAccountId?: () => string | null;
  checkExpoGo?: typeof checkExpoGoPhysicalCompatibility;
  readChatIosOverride?: (chatSessionId: string) => string | null;
  setChatIosOverride?: (
    chatSessionId: string,
    target: { kind: "here" } | { kind: "cloud" } | { kind: "machine"; machineKey: string; machineName: string },
  ) => Promise<void> | void;
  requestChatInput?: CardRequestChatInput | null;
  /** Tells the chat's agent something in DAEX's words (a pick made after it moved on). */
  tellAgent?: ((chatSessionId: string, text: string) => Promise<void>) | null;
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

export function classifyMacReadiness(input: {
  developerDir: string | null;
  xcodeVersion: string | null;
  xcodeStderr: string;
  firstLaunchOk: boolean;
  iosRuntimeCount: number;
  minXcodeVersion: string | null;
  isCloudMac?: boolean;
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
}): Promise<RawHostProbeResult> {
  const platform = process.platform === "darwin"
    ? "darwin"
    : process.platform === "win32"
      ? "win32"
      : process.platform === "linux"
        ? "linux"
        : "unknown";
  const isCloudHost = Boolean(process.env.ADE_CLOUD_INSTANCE_ID?.trim() || process.env.DAEX_CLOUD_INSTANCE_ID?.trim());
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

  const [computerNameRes, devDirRes, verRes, sdkRes, runtimesRes] = await Promise.all([
    runQuick("scutil", ["--get", "ComputerName"], 2_000),
    runQuick("xcode-select", ["-p"]),
    runQuick("xcodebuild", ["-version"]),
    runQuick("xcrun", ["--sdk", "iphoneos", "--show-sdk-version"]),
    runQuick("xcrun", ["simctl", "list", "runtimes", "-j"]),
  ]);

  const developerDir = devDirRes.ok ? devDirRes.stdout.trim() : null;
  const verMatch = /Xcode\s+(\d+(?:\.\d+){0,2})/i.exec(verRes.stdout);
  const xcodeVersion = verMatch ? verMatch[1]! : null;
  let iosRuntimeCount = 0;
  const iosSdkVersion = sdkRes.ok ? sdkRes.stdout.trim() || null : null;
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
  });

  return {
    platform: "darwin",
    readiness: classified.readiness,
    isCloudHost,
    // The name the person gave this Mac ("Sam's MacBook Air"), not "Mac.lan".
    machineName: (computerNameRes.ok ? computerNameRes.stdout.trim() : "") || machineName,
    xcodeVersion,
    iosSdkVersion,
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

function pathFlags(appPath: string | null | undefined): string[] {
  return appPath && appPath.trim() ? ["--path", appPath.trim()] : [];
}

function nativeProjectRootFlags(appRoot: string | null | undefined, explicitSubpath: string | null | undefined): string[] {
  if (!explicitSubpath || !explicitSubpath.trim()) return [];
  const root = appRoot?.trim();
  return root ? ["--project-root", root] : [];
}

function isPhoneReady(device: ApplePlanPhysicalIphone): boolean {
  return device.paired && device.developerModeEnabled !== false && device.transport !== "unknown"
    && (device.readiness ?? "ready") === "ready";
}

function isLocalMacReady(readiness: AppleHostReadiness): boolean {
  return readiness === "ready" || readiness === "cloud-mac";
}

/** What an option does, in the person's words: tests run, or the app opens on a virtual iPhone. */
function simulatorAction(intent: MobilePlanIntent): string {
  return intent === "test" ? "Runs your app's tests on a virtual iPhone" : "Opens your app on a virtual iPhone";
}

function peerSubtitle(peer: ApplePlanPeerMac, intent: MobilePlanIntent = "preview"): string {
  return peer.isCloudMac
    ? `${simulatorAction(intent)} on your ${BRAND.CLOUD_NAME} Mac.`
    : `${simulatorAction(intent)} on ${peer.name} and shows it here.`;
}

/** Roughly how long a Mac on the network takes, from what it already has. */
function peerEta(peer: ApplePlanPeerMac, intent: MobilePlanIntent = "preview"): string {
  if (peer.isCloudMac) return peer.sleeping ? "A few minutes to wake" : "A few minutes";
  if (intent === "test") return "A few minutes";
  if (peer.holdsLaneSim) return "Ready now";
  return peer.hasWarmWorkCopy || peer.hasWarmDerivedData ? "About a minute" : "A few minutes";
}

/** The fine print behind a Mac on the network: where it is, and what it costs to wake. */
function peerNeeds(peer: ApplePlanPeerMac): string[] {
  if (peer.isCloudMac) return [peer.billingNote ?? "Uses credits while it runs.", "Stops using credits when it goes back to sleep."];
  return [peer.sameLan ? "This Mac is on your Wi-Fi." : `This Mac is online on your ${BRAND.NAME} network.`, "Nothing to set up."];
}

function cloudIphoneSubtitle(_cloud: MobilePlanFacts["cloudIphone"], intent: MobilePlanIntent = "preview"): string {
  return `${simulatorAction(intent)} in ${BRAND.CLOUD_NAME} and shows it here.`;
}

function cloudIphoneNeeds(cloud: MobilePlanFacts["cloudIphone"]): string[] {
  const rate = cloud.rateLabel
    ?? (typeof cloud.ratePerMin === "number" && Number.isFinite(cloud.ratePerMin) ? `${cloud.ratePerMin} credits a minute` : null);
  const perMin = typeof cloud.ratePerMin === "number" && Number.isFinite(cloud.ratePerMin) ? cloud.ratePerMin : null;
  return [
    `Charges only while it runs${rate ? ` (${rate})` : ""}, billed by the second${perMin ? `: 10 minutes is about ${Math.round(perMin * 10)} credits` : ""}.`,
    `Stops by itself after ${CLOUD_PHONE_IDLE_MINUTES} minutes with no input (5 on some phones), and those minutes count. Your agent stops it when done.`,
    `${BRAND.NAME} asks before every run that spends credits.`,
  ];
}

/**
 * A phone's name, told apart from another with the same name ("iPhone",
 * "iPhone") by its model, iOS version and the end of its id. Never "unknown".
 */
function phoneName(device: ApplePlanPhysicalIphone, all: readonly ApplePlanPhysicalIphone[]): string {
  if (all.filter((other) => other.name === device.name).length < 2) return device.name;
  const detail = [device.model, device.osVersion ? `iOS ${device.osVersion}` : null, `…${device.udid.slice(-4)}`].filter(Boolean);
  return `${device.name} (${detail.join(", ")})`;
}

function cloudIphoneSupportsAppPlatform(app: MobilePlanFacts["app"]): boolean {
  if (app.platformTargets.length === 0) return true;
  return app.platformTargets.some((t) => t === "ios" || t === "ipados");
}

function laneFlags(laneId: string | null | undefined): string[] {
  return laneId && laneId.trim() ? ["--lane", laneId.trim()] : [];
}

// An explicit lane already suppresses saved chat routing. Without one,
// keep the command on this host even if the chat switches devices later.
function localSimulatorFlags(laneId?: string | null): string[] {
  return laneId ? laneFlags(laneId) : ["--here"];
}

function previewOrTestSteps(input: {
  intent: "preview" | "test";
  app: MobilePlanFacts["app"];
  explicitSubpath: string | null;
  laneId?: string | null;
  workspaceCli: string[];
  target: { kind: "local" } | { kind: "cloud-iphone" } | { kind: "peer" | "cloud-mac"; machineTarget: string; label: string; cli: string[] };
}): MobilePlanOption["steps"] {
  const lFlags = laneFlags(input.laneId);
  const pFlags = pathFlags(input.explicitSubpath);
  const nativeRootFlags = nativeProjectRootFlags(input.app.root, input.explicitSubpath);
  const isExpoGo = input.app.stack === "expo-go-compatible";
  const isExpo = isExpoGo || input.app.stack === "native-expo";

  if (input.target.kind === "local") {
    const local = localSimulatorFlags(input.laneId);
    if (input.intent === "test") {
      return [{ label: "Run tests on this Mac's simulator", argv: ["daex", "apple", "test", ...local, ...nativeRootFlags, "--text"] }];
    }
    if (isExpo) {
      // A fresh app with no node_modules fails `deps_missing` without it.
      const install = input.app.dependenciesInstalled === false ? ["--install"] : [];
      return [
        {
          label: isExpoGo ? "Open in Expo Go with Fast Refresh" : "Build and preview Expo dev client on this Mac",
          argv: ["daex", "expo", "preview", ...local, ...pFlags, ...install, "--text"],
        },
      ];
    }
    return [{ label: "Build and open on this Mac's simulator", argv: ["daex", "apple", "launch", ...local, ...nativeRootFlags, "--open-drawer", "--text"] }];
  }

  if (input.target.kind === "peer" || input.target.kind === "cloud-mac") {
    const { machineTarget: machine, label, cli } = input.target;
    // A peer receives a work copy, with its own lane and absolute paths.
    // A trailing slash distinguishes an app folder from an Xcode container.
    const peerProject = input.explicitSubpath ? ["--project", `${input.explicitSubpath}/`] : [];
    if (input.intent === "test") {
      return [
        { label: `Run tests on ${label}`, argv: [...cli, "apple", "test", "--machine", machine, ...peerProject, "--text"] },
      ];
    }
    if (isExpo) {
      return [
        {
          label: isExpoGo ? `Preview in Expo Go on ${label}` : `Build and preview Expo dev client on ${label}`,
          argv: [...cli, "expo", "preview", "--machine", machine, ...pFlags, "--text"],
        },
      ];
    }
    return [
      { label: `Build and launch on ${label}`, argv: [...cli, "apple", "launch", "--machine", machine, ...peerProject, "--open-drawer", "--text"] },
    ];
  }

  // Cloud iPhone
  if (input.intent === "test") {
    return [{ label: `Run tests on ${BRAND.CLOUD_NAME} iPhone`, argv: [...input.workspaceCli, "apple", "test", "--machine", "cloud", ...lFlags, ...pFlags, "--text"] }];
  }
  if (isExpoGo) {
    return [{ label: `Open in Expo Go on ${BRAND.CLOUD_NAME} iPhone`, argv: [...input.workspaceCli, "expo", "preview", "--machine", "cloud", ...lFlags, ...pFlags, "--text"] }];
  }
  return [{
    label: `Build and launch on ${BRAND.CLOUD_NAME} iPhone`,
    argv: [...input.workspaceCli, "apple", "launch", "--machine", "cloud", "--configuration", "Release", ...lFlags, ...pFlags, "--text"],
  }];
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
        || opt.label.toLowerCase().startsWith(`${bareMachineKey} ·`)
      ) {
        return opt;
      }
    }
  }
  return null;
}

function isSavedFreeTarget(savedValue: string, peers: readonly ApplePlanPeerMac[]): boolean {
  const lower = savedValue.trim().toLowerCase();
  if (!lower) return false;
  if (lower === "cloud" || lower === "ios@cloud" || lower === "cloud-iphone" || lower.startsWith("cloud-mac:")) {
    return false;
  }
  const stripped = lower.replace(/^peer-mac:/, "").replace(/^machine:/, "").replace(/^ios@/, "");
  const matchedPeer = peers.find((p) => p.machineKey.toLowerCase() === stripped || p.name.toLowerCase() === stripped);
  if (matchedPeer?.isCloudMac) return false;
  return true;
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

function resolveFreeFallbackId(intent: MobilePlanIntent, options: readonly MobilePlanOption[]): string {
  if (intent === "ship" || intent === "my-iphone") return "stop";
  const freeOpt = options.find((o) => o.cost.kind === "free" && !o.cost.requiresSpendConsent && !o.publishes
    && (intent === "share" ? o.id === "share-static-proof" : o.id === "local-mac" || o.id.startsWith("peer-mac:")));
  return freeOpt ? freeOpt.id : "stop";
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
  now?: Date;
}): MobilePlan {
  const now = input.now ?? new Date();
  const generatedAt = now.toISOString();
  const validUntil = new Date(now.getTime() + MOBILE_PLAN_VALIDITY_MS).toISOString();
  const { intent, facts } = input;
  // An explicit null means detection already considered (or overrode) the saved app.
  const explicitSubpath = input.explicitSubpath === undefined
    ? facts.preferences.resolved.target_app?.value ?? null : input.explicitSubpath?.trim() || null;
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
    cardNotice?: string | null;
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

    // Guarantee at most one recommended option (first recommended wins).
    let seenRec = false;
    const normalizedOptions = draft.options.map((opt) => {
      if (opt.recommended && !seenRec) {
        seenRec = true;
        return opt;
      }
      return opt.recommended ? { ...opt, recommended: false } : opt;
    });
    if (!seenRec && normalizedOptions.length > 0 && draft.mode !== "block") {
      normalizedOptions[0] = { ...normalizedOptions[0]!, recommended: true };
    }

    // Headless fallback is ALWAYS $0 or "stop" — NEVER quietly spends.
    const fallbackOptionId = resolveFreeFallbackId(intent, normalizedOptions);
    let chosen = draft.chosen ?? null;
    if (!chosen && draft.mode === "ask" && !finalFacts.surface.interactive) {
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
      ...(draft.cardNotice !== undefined ? { cardNotice: draft.cardNotice } : {}),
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

  // 1. Monorepo multi-target disambiguation (unless user passed --path or saved target_app)
  if (facts.app.stack === "monorepo-multi-target" && !explicitSubpath && facts.app.candidateTargets.length > 1) {
    const options: MobilePlanOption[] = facts.app.candidateTargets.map((cand, idx) => ({
      id: `target:${cand.path}`,
      label: `${cand.name} · Free`,
      subtitle: cand.path,
      recommended: idx === 0,
      cost: { kind: "free", label: "Free", requiresSpendConsent: false },
      caveats: [],
      requires: [],
      steps: [{
        label: `Plan ${intent} for ${cand.name}`,
        argv: ["daex", "apple", "plan", intent, ...laneFlags(laneId), "--path", cand.path, "--ask"],
      }],
      prefWrite: { slot: "target_app", value: cand.path, label: cand.name },
    }));
    return finalize({
      mode: "ask",
      why: "This workspace has multiple Apple apps — pick which one to target.",
      options,
      rememberSlot: "target_app",
      supportsSpendConsent: false,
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
  const onlineFreePeers = facts.fleet.peers.filter((p) => p.online && !p.isCloudMac && (!p.xcodeVersion || p.xcodeMeetsProject));
  const wakeableCloudMacs = facts.fleet.peers.filter((p) => p.isCloudMac && (p.online || p.wakeable));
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
          : ["Add Jest with `npx expo install jest-expo jest -- --save-dev`, add `\"test\": \"jest\"` to package.json, then run `npm test`."])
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

    if (localReady) {
      const isCloudMacHost = facts.host.readiness === "cloud-mac";
      const name = facts.host.machineName || (isCloudMacHost ? `${BRAND.CLOUD_NAME} Mac` : "This Mac");
      const localCaveats = isCloudMacHost
        ? [...capsCaveats, `Running on your active ${BRAND.CLOUD_NAME} Mac (bills while awake; no extra Cloud iPhone credits).`]
        : capsCaveats;
      options.push({
        id: "local-mac",
        label: isCloudMacHost ? `${name} · Included on this Cloud Mac` : `${name} · Free`,
        subtitle: `${simulatorAction(intent)} on this Mac.`,
        eta: intent === "test" ? "A few minutes" : facts.host.hasLaneSimulator ? "About a minute" : "A few minutes the first time",
        needs: ["Nothing to set up.", ...(isCloudMacHost ? [`Uses your ${BRAND.CLOUD_NAME} Mac while it's awake; no extra credits.`] : [])],
        recommended: true,
        cost: {
          kind: "free",
          label: isCloudMacHost ? "Included while awake" : "Free",
          requiresSpendConsent: false,
        },
        caveats: localCaveats,
        requires: [],
        steps: previewOrTestSteps({
          intent,
          app: facts.app,
          explicitSubpath,
          laneId,
          workspaceCli: peerCli,
          target: { kind: "local" },
        }),
        prefWrite: { slot: "sim_target", value: "local-mac", label: name },
      });
    }

    for (const peer of onlineFreePeers) {
      const machineTarget = peer.machineKey;
      options.push({
        id: `peer-mac:${peer.machineKey}`,
        label: `${peer.name} · Free`,
        subtitle: peerSubtitle(peer, intent),
        eta: peerEta(peer, intent),
        needs: peerNeeds(peer),
        recommended: options.length === 0,
        cost: { kind: "free", label: "Free", requiresSpendConsent: false },
        caveats: peer.xcodeMeetsProject ? capsCaveats : [...capsCaveats, `Verify Xcode version on ${peer.name}.`],
        requires: [],
        steps: previewOrTestSteps({
          intent,
          app: facts.app,
          explicitSubpath,
          laneId,
          workspaceCli: peerCli,
          target: { kind: "peer", cli: peerCli, machineTarget, label: peer.name },
        }),
        prefWrite: { slot: "sim_target", value: `peer-mac:${peer.machineKey}`, label: peer.name },
      });
    }

    const isExpoApp = facts.app.stack === "expo-go-compatible" || facts.app.stack === "native-expo";
    const verdict = input.eligibility && evaluateCloudPhoneOperationEligibility(input.eligibility, {
      intent, appStack: facts.app.stack,
    });
    const allowed = verdict?.eligible ?? (intent === "test" ? !isExpoApp && input.cloudSupportsTests !== false
      : facts.app.stack !== "native-expo" || facts.cloudIphone.kindB === "ok");
    const cloudIphoneEligible = platformFitsCloudIphone && allowed
      && !(facts.host.isCloudHost && facts.host.platform === "darwin")
      && !facts.cloudIphone.humanHoldActive && facts.cloudIphone.available && facts.cloudIphone.kindA === "ok";

    if (cloudIphoneEligible) {
      options.push({
        id: "cloud-iphone",
        label: `${BRAND.CLOUD_NAME} iPhone · Uses credits`,
        subtitle: cloudIphoneSubtitle(facts.cloudIphone, intent),
        eta: "1–2 min to start",
        needs: cloudIphoneNeeds(facts.cloudIphone),
        recommended: options.length === 0,
        cost: {
          kind: "credits",
          label: facts.cloudIphone.rateLabel ?? "Uses credits",
          ratePerMin: facts.cloudIphone.ratePerMin,
          requiresSpendConsent: true,
        },
        caveats: capsCaveats,
        requires: [],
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

    for (const cloudMac of wakeableCloudMacs) {
      const machineTarget = cloudMac.machineKey;
      options.push({
        id: `cloud-mac:${cloudMac.machineKey}`,
        label: `${cloudMac.name} · Uses credits`,
        subtitle: peerSubtitle(cloudMac, intent),
        eta: peerEta(cloudMac, intent),
        needs: peerNeeds(cloudMac),
        recommended: options.length === 0,
        cost: {
          kind: "credits",
          label: cloudMac.billingNote ?? "Uses credits",
          ratePerMin: cloudMac.ratePerMin,
          requiresSpendConsent: true,
        },
        caveats: cloudMac.sleeping ? [...capsCaveats, "This computer is asleep — waking bills hours while it runs."] : capsCaveats,
        requires: [],
        steps: previewOrTestSteps({
          intent,
          app: facts.app,
          explicitSubpath,
          laneId,
          workspaceCli: peerCli,
          target: { kind: "cloud-mac", cli: peerCli, machineTarget, label: cloudMac.name },
        }),
        prefWrite: {
          slot: "sim_target",
          value: `cloud-mac:${cloudMac.machineKey}`,
          label: cloudMac.name,
          spendResource: "cloud_mac",
        },
      });
    }

    // No usable options at all -> clean block with exact diagnostic reason
    if (options.length === 0) {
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
      } else if (facts.app.stack === "native-expo" && facts.cloudIphone.kindB === "plan-refused") {
        code = "cloud_build_plan_required";
        message = `Compiling a native Expo app in the cloud requires a paid ${BRAND.CLOUD_NAME} plan, and no ready Mac is online.`;
        nextSteps.push("Connect a Mac on your DAEX network, or upgrade your DAEX Cloud plan.");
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

      return finalize({
        mode: "block",
        why: message,
        options: [],
        rememberSlot: "sim_target",
        supportsSpendConsent: false,
        block: { code, message, nextSteps },
      });
    }

    // Evaluate saved preference (chat override > lane default > project default)
    const savedPref = facts.preferences.resolved.sim_target;
    if (savedPref) {
      const matched = findMatchingOption(options, savedPref.value);
      if (matched) {
        const ordered = [matched, ...options.filter((o) => o.id !== matched.id)].map((o, idx) => ({ ...o, recommended: idx === 0 }));
        if (!matched.cost.requiresSpendConsent) {
          return finalize({
            mode: "auto",
            why: `Using your saved choice: ${matched.label.split(" · ")[0]}.`,
            options: ordered,
            chosen: { optionId: matched.id, source: "saved-pref" },
            rememberSlot: "sim_target",
            supportsSpendConsent: false,
          });
        }
        // A saved credit option is preselected, never started on its own:
        // every run that spends credits asks first.
        return finalize({
          mode: "ask",
          why: `Confirm before spending credits on ${matched.label.split(" · ")[0]}.`,
          options: ordered,
          rememberSlot: "sim_target",
          supportsSpendConsent: true,
        });
      }

      // Saved choice is NOT currently available (e.g. saved free Mac went offline)!
      const savedPrefRecord = facts.preferences.laneDefaults.sim_target ?? facts.preferences.projectDefaults.sim_target;
      const missingName = savedTargetDisplayName(savedPref.value, savedPrefRecord?.label, facts.fleet.peers);
      const notice = `${missingName} is offline.`;

      if (isSavedFreeTarget(savedPref.value, facts.fleet.peers)) {
        const freeOptions = options.filter((o) => o.cost.kind === "free" && !o.cost.requiresSpendConsent);
        if (freeOptions.length === 1) {
          const fallbackFree = freeOptions[0]!;
          return finalize({
            mode: "auto",
            why: `${missingName} is offline, so I switched to ${fallbackFree.label.split(" · ")[0]} (free).`,
            options: [fallbackFree, ...options.filter((o) => o.id !== fallbackFree.id)].map((o, idx) => ({ ...o, recommended: idx === 0 })),
            chosen: { optionId: fallbackFree.id, source: "auto" },
            rememberSlot: "sim_target",
            supportsSpendConsent: options.some((o) => o.cost.requiresSpendConsent),
            offlineFallbackNotice: notice,
          });
        }
        // Multiple free Macs or ONLY paid Cloud options left -> NEVER auto-spend; ask cleanly!
        return finalize({
          mode: "ask",
          why: freeOptions.length > 1
            ? `${missingName} is offline — pick another Mac to use.`
            : `${missingName} is offline. Use ${BRAND.CLOUD_NAME} credits instead?`,
          options,
          rememberSlot: "sim_target",
          supportsSpendConsent: options.some((o) => o.cost.requiresSpendConsent),
          offlineFallbackNotice: notice,
        });
      }
    }

    // No saved preference -> obvious free zero-surprise path runs automatically; anything with a real decision or credit cost asks!
    if (localReady) {
      const localOpt = options[0]!;
      return finalize({
        mode: "auto",
        why: `Running on ${facts.host.machineName || "this Mac"} (free).`,
        options,
        chosen: { optionId: localOpt.id, source: "auto" },
        rememberSlot: "sim_target",
        supportsSpendConsent: false,
      });
    }

    if (onlineFreePeers.length === 1) {
      const peerOpt = options[0]!;
      return finalize({
        mode: "auto",
        why: `Running on ${onlineFreePeers[0]!.name} (free).`,
        options,
        chosen: { optionId: peerOpt.id, source: "auto" },
        rememberSlot: "sim_target",
        supportsSpendConsent: options.some((o) => o.cost.requiresSpendConsent),
      });
    }

    if (onlineFreePeers.length > 1) {
      return finalize({
        mode: "ask",
        why: intent === "test" ? "Choose where to run your app's tests." : "Choose where to preview your app.",
        options,
        rememberSlot: "sim_target",
        supportsSpendConsent: options.some((o) => o.cost.requiresSpendConsent),
      });
    }

    // Only credit-spending options exist -> ALWAYS ask before spending!
    return finalize({
      mode: "ask",
      why: `No ready Mac is online. Run on ${BRAND.CLOUD_NAME} instead?`,
      options,
      rememberSlot: "sim_target",
      supportsSpendConsent: true,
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
    const notices: string[] = [];
    // The same notes for the person: no commands, package names or paths.
    const personNotices: string[] = [];
    const app = facts.app;
    const iosApp = app.stack !== "other" && cloudIphoneSupportsAppPlatform(app);
    const compatibility = app.expoGoPhysical;
    // Expo Go previews and install links run from a lane's copy of the app.
    // Without one their steps would fail, so they are not offered.
    const laneOnly = !laneId && iosApp;
    if (laneOnly) {
      notices.push("Phone previews and install links run in a lane. Ask your agent to open a lane for this app, then try again.");
      personNotices.push("Phone previews and install links need your agent to set up a workspace for this app first. Ask it to, then try again.");
    }
    if (iosApp && compatibility && !laneOnly) {
      if (compatibility.compatible && !compatibility.offline) {
        const metroOnly = facts.host.platform === "darwin" && !localReady;
        options.push({
          id: "expo-go-phone",
          label: "Open in Expo Go · $0",
          subtitle: phone
            ? "Opens your app on your iPhone in the free Expo Go app."
            : "Opens your app for people who have the free Expo Go app.",
          eta: "About a minute",
          cost: free, recommended: phone, publishes: true,
          requires: [],
          caveats: ["Keep the preview running while it's open. Anyone with the link can open it, so keep it private."],
          needs: [
            "Install the free Expo Go app from the App Store on the iPhone.",
            `Optional: ${BRAND.NAME} Mobile on the iPhone, to open the preview with one tap.`,
            "Keep this computer on and the preview running while you use the app. The link works for 4 hours.",
            "Anyone with the link can open it, so keep it private.",
          ],
          steps: [{
            label: "Start the phone preview and confirm it's ready",
            argv: ["daex", ...(metroOnly ? ["apple", "expo-tunnel-start"] : ["expo", "preview", "--phone"]), ...localFlags, "--text"],
          }],
          prefWrite: { slot, value: "expo-go-phone", label: "Expo Go" },
        });
      } else {
        const reason = compatibility.offline
          ? "Couldn't check the Expo Go version (offline)."
          : compatibility.reason;
        notices.push(`${reason} Create an install link instead.`);
        personNotices.push(compatibility.offline
          ? "Couldn't check the Expo Go version. Create an install link instead."
          : "This app can't open in the App Store version of Expo Go. Create an install link instead.");
      }
    }

    // Direct installation requires a generated container. The AppDrop
    // builders on both Mac and cloud can generate it from project.yml.
    if (phone && xcodeGen) {
      notices.push("Generate the Xcode project before installing directly on an iPhone.");
      personNotices.push("This app's Xcode project has to be made before it can install straight onto an iPhone.");
    }
    if (phone && iosApp && !xcodeGen) {
      if (facts.physicalIphone.hint && facts.host.platform === "darwin") {
        notices.push(facts.physicalIphone.hint);
        personNotices.push("To install straight onto an iPhone, plug it into this Mac or keep it on the same Wi-Fi, unlocked.");
      }
      if (!canArchive && facts.host.platform === "darwin" && facts.host.detail) {
        notices.push(facts.host.detail);
        personNotices.push("This Mac isn't set up to build iPhone apps yet.");
      }
      const ready = canArchive ? facts.physicalIphone.devices.filter(isPhoneReady) : [];
      for (const device of ready) {
        const transport = device.transport === "wifi" ? "Wi-Fi" : "USB";
        // Pin the verified UDID: "my-iphone" can select a different device
        // when a second phone connects between planning and installation.
        options.push({
          id: `physical-iphone:${device.udid}`, label: `Run on ${phoneName(device, facts.physicalIphone.devices)} · $0`,
          subtitle: `Installs your app straight onto this iPhone over ${transport === "USB" ? "its cable" : "Wi-Fi"}.`,
          eta: "A few minutes the first time",
          recommended: device.udid === facts.physicalIphone.savedUdid, cost: free,
          caveats: capsCaveats, requires: ["Keep the iPhone unlocked and trusted"],
          needs: [
            "Keep the iPhone unlocked and near this Mac (on the same Wi-Fi, or plugged in).",
            "Developer Mode on: Settings › Privacy & Security › Developer Mode (the iPhone restarts once).",
          ],
          steps: [{
            label: `Build, install and run on ${device.name}`,
            argv: ["daex", "apple", "run", "--on", device.udid, "--no-save", ...localFlags, "--text"],
          }],
          prefWrite: { slot: "physical_iphone_udid", value: device.udid, label: device.name },
        });
      }
      // Every paired phone is named, ready or not, so none looks missing.
      const waiting = facts.physicalIphone.devices.filter((device) => !ready.includes(device));
      if (waiting.length) {
        // Same-named phones are told apart (model, iOS, the end of their id).
        const names = waiting.map((device) => phoneName(device, facts.physicalIphone.devices)).join(", ");
        const line = `Not reachable right now: ${names}. Unlock ${waiting.length > 1 ? "them" : "it"} and keep ${waiting.length > 1 ? "them" : "it"} on the same Wi-Fi or plugged in.`;
        personNotices.push(line);
        notices.push(line);
      }
    }

    const cloudUnsigned = input.eligibility?.capabilities.unsignedIpa.eligible ?? facts.cloudIphone.available;
    // A share preview runs here. A peer-only upload could not verify its
    // builder or saved link before publishing, so never advertise one.
    if (iosApp && !laneOnly && (canArchive || cloudUnsigned)) {
      const upload = ["daex", "apple", "share", ...localFlags, ...(canArchive ? [] : ["--cloud"])];
      const warnings = (Object.keys(app.capabilities) as Array<keyof typeof app.capabilities>)
        .filter((key) => app.capabilities[key]).map((key) => ENTITLEMENT_WARNING_TEMPLATES[key].detail);
      const caveats = [
        "Anyone with the link can install the app, so share it only with people you trust. Sharing again updates the same link.",
        "The first install walks each person through a one-time setup on their iPhone.",
        ...(!canArchive ? [`${BRAND.CLOUD_NAME} builds the app from this checkout. No cloud iPhone time is used.`] : []),
        ...warnings,
      ];
      options.push({
        id: "appdrop", label: "Create an install link · $0",
        subtitle: `Makes a link that installs your app on ${phone ? "your iPhone" : "any iPhone"}.`,
        eta: "5–10 min the first time on each iPhone",
        cost: free, recommended: !phone, publishes: true,
        caveats, requires: [],
        cardNote: "Anyone with the link can install it. Sharing again updates the same link.",
        // AppDrop's own setup (APPDROP_IPHONE_SETUP_STEPS), in the person's words.
        needs: [
          "Open the link on the iPhone in Safari.",
          "The first time, turn on Developer Mode: Settings › Privacy & Security › Developer Mode. The iPhone restarts once.",
          "Follow the steps to add a VPN profile. It stays on the iPhone and lets it install the app without a cable.",
          "Sign in with any free Apple ID when asked.",
          "Open the app from the link again every 7 days to keep it working.",
        ],
        steps: [
          { label: "Check the build before anything is published", argv: [...upload, "--dry-run", "--text"] },
          { label: "Only after the person approves, create the link", argv: [...upload, "--text"] },
        ],
        prefWrite: { slot, value: "appdrop", label: "Install link" },
      });
    }

    if (iosApp && facts.asc.connected && !facts.asc.offHere) {
      const shipping = resolveMobilePlan({ ...input, intent: "ship" });
      if (shipping.options.some((option) => option.publishes)) {
        options.push({
          id: phone ? "testflight-my-iphone" : "share-testflight",
          label: "Send with TestFlight · Needs a paid Apple Developer account",
          subtitle: `Sends a build to Apple so ${phone ? "you install it" : "testers install it"} from the TestFlight app.`,
          eta: "15–30 min to show up",
          // No DAEX credits, but Apple's paid membership: the badge says so.
          cost: { kind: "free", label: "Needs a paid Apple Developer account", outsideAccount: true, requiresSpendConsent: false },
          recommended: false, publishes: true, caveats: capsCaveats,
          requires: ["Paid Apple Developer membership"],
          needs: [
            "A paid Apple Developer account.",
            "The TestFlight app from the App Store on each iPhone.",
            `${BRAND.NAME} uploads a new build to App Store Connect. If your app isn't there yet, it makes it first, with your OK.`,
            "You pick the Apple team before anything uploads.",
            "People outside your Apple team wait for Apple's review of the first build, often about a day.",
          ],
          steps: [{ label: "Review the TestFlight upload", argv: ["daex", "apple", "plan", "ship", ...localFlags, "--ask"] }],
          prefWrite: { slot, value: "testflight", label: "TestFlight" },
        });
      }
    }

    if (!phone && app.stack !== "other") {
      // Only a launch of this app on the same destination can precede a
      // capture. Never file a blank device or the first item in proof list.
      const preview = resolveMobilePlan({ ...input, intent: "preview" });
      const route = preview.options.find((o) => o.id === "local-mac" || o.id.startsWith("peer-mac:"))
        ?? preview.options.find((o) => o.id === "cloud-iphone");
      if (route) {
        const cloud = route.id === "cloud-iphone";
        const peer = route.id.startsWith("peer-mac:");
        const target = cloud ? ["--machine", "cloud"] : peer ? ["--machine", route.id.slice("peer-mac:".length)] : localSimulatorFlags(laneId);
        const cli = peer || cloud ? peerCli : ["daex"];
        const caption = `${appDisplayName(app)} preview`;
        const destination = route.label.split(" · ")[0];
        options.push({
          id: cloud ? "share-static-proof-cloud" : "share-static-proof",
          label: `Screenshot on ${destination} · ${route.cost.label}`,
          subtitle: "Opens your app and takes a picture of the screen to share.",
          eta: "About a minute",
          cost: route.cost, recommended: false, caveats: [
            "Stop if launch fails or the snapshot does not show the expected app and screen. Return the capture’s proof ID.",
            ...(cloud ? ["Stop only the cloud phone you started, on the same slot."] : []),
          ],
          requires: [],
          steps: [
            ...route.steps,
            { label: `Confirm ${appDisplayName(app)} is in front and the expected screen is visible, otherwise stop`, argv: [...cli, "apple", "snapshot", ...target, "--text"] },
            { label: "Capture the verified screen and return its proof ID", argv: [...cli, "apple", cloud || peer ? "screenshot" : "proof", ...target, ...(peer ? [] : ["--caption", caption]), "--json"] },
          ],
          prefWrite: { slot, value: cloud ? "static-proof-cloud" : "static-proof", label: "Screenshot", spendResource: cloud ? "cloud_iphone" : null },
        });
      }
    }

    // A phone that was asleep or out of reach a moment ago may be ready now.
    // Only a Mac reaches a phone this way: elsewhere there is nothing to check again.
    if (phone && iosApp && facts.host.platform === "darwin") {
      options.push({
        id: "check-again", label: "Check again · $0",
        subtitle: "Looks for your iPhone again after you unlock it or plug it in.",
        eta: "A few seconds",
        cost: free, recommended: false, caveats: [], requires: [],
        steps: [{ label: "Look for iPhones again", argv: ["daex", "apple", "plan", "my-iphone", ...localFlags, "--ask"] }],
      });
    }

    // An install link works for anyone with an iPhone; Expo Go needs apps a
    // friend may not have. Sharing leads with the link.
    if (!phone) options.sort((a, b) => Number(b.id === "appdrop") - Number(a.id === "appdrop"));
    const saved = facts.preferences.resolved[slot];
    const preferred = (phone && facts.physicalIphone.savedUdid
      ? options.find((o) => o.id === `physical-iphone:${facts.physicalIphone.savedUdid}`) : null)
      ?? (saved ? findMatchingOption(options, saved.value) : null);
    const question = QUESTION_TITLE_BY_INTENT[intent];
    const unavailable = "Nothing can deliver this app right now. Check the app folder, connect an iPhone to a Mac, or check your DAEX Cloud plan.";
    // "Check again" alone delivers nothing: without another option it blocks.
    const delivering = options.filter((o) => o.id !== "check-again");
    if (!delivering.length) options.length = 0;
    return finalize({
      mode: options.length ? "ask" : "block",
      why: [...notices, options.length ? question : unavailable].join(" "),
      options: preferred ? [preferred, ...options.filter((o) => o !== preferred)].map((o) => ({ ...o, recommended: o === preferred })) : options,
      rememberSlot: slot,
      supportsSpendConsent: options.some((option) => option.cost.requiresSpendConsent),
      block: options.length ? null : { code: "no_delivery_target", message: unavailable, nextSteps: notices },
      cardNotice: personNotices.length ? personNotices.join(" ") : null,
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

  if (!facts.asc.connected) {
    // Everything a first upload needs, so a first-timer sees the whole list.
    const checklist = [
      "A paid Apple Developer account (developer.apple.com).",
      "App Store Connect connected to DAEX.",
      "A 1024×1024 app icon and the export compliance setting (DAEX checks both before uploading).",
    ];
    const connectOpt: MobilePlanOption = {
      id: "connect-asc",
      label: "Connect App Store Connect · Free",
      subtitle: `Connects your Apple developer account to ${BRAND.NAME}.`,
      eta: "About 2 minutes",
      needs: ["A paid Apple Developer account (developer.apple.com).", "Sign in with your Apple ID when asked."],
      recommended: true,
      cost: { kind: "free", label: "Free", requiresSpendConsent: false },
      caveats: [],
      requires: ["App Store Connect Admin key"],
      steps: [{
        label: "Connect App Store Connect",
        argv: ["daex", "integrations", "connect", "appstore", "--reason", "Sign and upload builds to TestFlight / App Store Connect"],
      }],
    };
    return finalize({
      mode: facts.surface.interactive ? "ask" : "block",
      why: `Before uploading to TestFlight you need: ${checklist.join(" ")}`,
      options: [connectOpt],
      rememberSlot: null,
      supportsSpendConsent: false,
      block: facts.surface.interactive
        ? null
        : {
            code: "asc_not_connected",
            message: "App Store Connect is not connected yet.",
            nextSteps: [
              ...checklist,
              "Run `daex integrations connect appstore --reason \"Ship build to TestFlight\"`.",
            ],
          },
    });
  }

  const teams = facts.asc.teams ?? [];
  const selectedId = facts.asc.boundTeamId ?? facts.preferences.resolved.apple_team_id?.value;
  const multiple = facts.asc.multiTeamUnbound && !selectedId;
  const selected = selectedId ?? facts.asc.defaultTeamId;
  const missing = (multiple && teams.length < facts.asc.teamCount)
    || (selectedId && teams.length > 0 && !teams.some((team) => team.id === selectedId));
  if (missing) {
    const message = "Could not verify the selected App Store Connect team. Check this project's team in Settings before uploading.";
    return finalize({
      mode: "block", why: message, options: [], rememberSlot: null, supportsSpendConsent: false,
      block: { code: "asc_team_unavailable", message, nextSteps: ["Refresh the connected teams and plan again."] },
    });
  }
  // Carry a one-time issuer choice in the actual release, never in an
  // unrelated ASC listing. Only a Mac can select a non-default issuer.
  // A team's name only when it is that team's: never the default's name on
  // another team's upload.
  const choices = multiple ? teams : [{ id: selected, name: teams.find((team) => team.id === selected)?.name
    ?? (selected && selected === facts.asc.boundTeamId ? facts.asc.boundTeamName : null)
    ?? (selected && selected === facts.asc.defaultTeamId ? facts.asc.defaultTeamName : null) }];
  const nameCounts = new Map<string, number>();
  for (const team of choices) if (team.name) nameCounts.set(team.name, (nameCounts.get(team.name) ?? 0) + 1);
  const shipOptions: MobilePlanOption[] = [];
  const cloudBuilder = (input.eligibility?.capabilities.signedRelease.eligible ?? facts.cloudIphone.kindB === "ok")
    && cloudIphoneSupportsAppPlatform(facts.app);
  const caveats = [...capsCaveats, "Confirm the app, signing team and TestFlight upload before running release."];
  if (facts.app.existingTooling.easJson) caveats.push("Found eas.json. This release uses App Store Connect directly.");
  if (facts.app.existingTooling.matchfile) caveats.push("Found a Fastlane Matchfile in this repository.");
  // The cloud release runner shares the XcodeGen step with the unsigned
  // builder. A Mac release still needs an existing project or workspace.
  const destinations = [
    ...(canArchive && !xcodeGen ? [{ id: "release-local-mac", name: facts.host.machineName || "This Mac", machine: null }] : []),
    ...(xcodeGen ? [] : onlineFreePeers).map((peer) => ({ id: `release-peer-mac:${peer.machineKey}`, name: peer.name, machine: peer.machineKey })),
    ...(cloudBuilder ? [{ id: "release-cloud", name: BRAND.CLOUD_NAME, machine: "cloud" }] : []),
  ];
  const cloudNote = "Cloud release uploads the checkout and signs only with the default App Store Connect team in the account vault.";
  for (const team of choices) {
    const cloudAllowed = facts.asc.storage !== "device" && team.id && team.id === facts.asc.defaultTeamId;
    // Two teams with one name stay apart by their id.
    const teamLabel = team.name
      ? ((nameCounts.get(team.name) ?? 0) > 1 && team.id ? `${team.name} (${team.id})` : team.name)
      : team.id ? `team ${team.id}` : "your App Store Connect team";
    for (const destination of destinations) {
      const { machine, name } = destination;
      const cloud = destination.id === "release-cloud";
      if (cloud && !cloudAllowed) continue;
      const argv = [
        ...(machine ? peerCli : ["daex"]), "apple", "release",
        ...(machine ? ["--machine", machine] : laneFlags(laneId)), ...pathFlags(explicitSubpath),
        ...(!cloud && team.id ? ["--team", team.id] : []), "--text",
      ];
      shipOptions.push({
        id: multiple ? `${destination.id}:team:${team.id}` : destination.id,
        // (A single team's id stays the destination's, so a saved release host matches; its argv
        // carries --team, and a late answer is refused when that argv changed.)
        // The team stays in the title: two teams on one Mac must not read alike.
        // The team stays in the title: two teams on one Mac never read alike, and
        // a late answer for a team that changed since is a different choice (`sameRoute`).
        label: `Upload with ${teamLabel} on ${name} · ${cloud ? "Included on plan" : "Free"}`,
        subtitle: cloud
          ? `Builds your app in ${BRAND.CLOUD_NAME} and sends it to TestFlight.`
          : `Builds your app on ${name} and sends it to TestFlight.`,
        eta: cloud ? "20–40 min" : "15–30 min",
        needs: [
          `Signs with ${teamLabel}${cloud ? ", your default Apple team" : ""}. Your Apple Developer membership covers it; there's no extra charge.`,
          "Your app has to be in App Store Connect first; your agent can make it there, with your OK.",
          "Testers install it free from Apple's TestFlight app.",
          "People outside your Apple team wait for Apple's review of the first version, often about a day.",
        ],
        recommended: !multiple && shipOptions.length === 0,
        cost: { kind: "free", label: cloud ? "Included on plan" : "Free", requiresSpendConsent: false },
        publishes: true,
        caveats: [...caveats, ...(cloudBuilder && !cloudAllowed ? [cloudNote] : []),
          ...(machine && !cloud ? ["Verify the selected App Store Connect key is available on the destination Mac."] : [])],
        requires: ["Apple Developer signing and App Store Connect upload access"],
        steps: [{ label: `Archive, sign and upload to TestFlight with ${teamLabel}`, argv }],
        prefWrite: multiple && team.id
          ? { slot: "apple_team_id", value: team.id, label: teamLabel }
          : { slot: "release_host", value: destination.id, label: name },
      });
    }
  }
  if (!shipOptions.length) {
    if (xcodeGen && !cloudBuilder) {
      const message = "Generate the Xcode project before signing a release on a Mac.";
      return finalize({ mode: "block", why: message, options: [], rememberSlot: null, supportsSpendConsent: false,
        block: { code: "missing_xcode_project", message, nextSteps: [] } });
    }
    const paidRequired = facts.cloudIphone.kindB === "plan-refused";
    const message = cloudBuilder ? cloudNote : paidRequired
      ? "Shipping without a Mac requires a paid DAEX Cloud plan." : "No verified release host is available.";
    return finalize({
      mode: "block", why: message, options: [], rememberSlot: null, supportsSpendConsent: false,
      block: {
        code: cloudBuilder ? "cloud_default_team_required" : paidRequired ? "cloud_release_plan_required" : "no_release_host",
        message, nextSteps: ["Bring a Mac with Xcode and the correct App Store Connect key online."],
      },
    });
  }
  const savedRelease = facts.preferences.resolved.release_host;
  const preferred = !multiple && savedRelease ? findMatchingOption(shipOptions, savedRelease.value) : null;
  return finalize({
    mode: "ask",
    why: multiple ? `Choose the App Store Connect team and release host. ${cloudNote}`
      : "Confirm where to archive, sign and upload to TestFlight.",
    // The why is for the agent; the person reads the one fact that changes their pick.
    cardNotice: multiple && cloudBuilder ? `The ${BRAND.CLOUD_NAME} builder can only use your default Apple team.` : null,
    options: preferred ? shipOptions.map((o) => ({ ...o, recommended: o === preferred })) : shipOptions,
    rememberSlot: multiple ? "apple_team_id" : "release_host",
    supportsSpendConsent: false,
  });
}

/* ───────────────────────── Non-Technical Question Card Builder ───────────────────────── */

const QUESTION_TITLE_BY_INTENT: Record<MobilePlanIntent, string> = {
  preview: "Where should I open your app so you can try it?",
  "my-iphone": "How do you want to get this app onto your iPhone?",
  share: "How do you want to share this app?",
  ship: "Where should I build your app and send it to TestFlight?",
  test: "Where should I run your app's tests?",
};

export function buildApplePlanCardMetadata(plan: MobilePlan): ApplePlanCardMetadata {
  const question = plan.facts.app.stack === "monorepo-multi-target" && plan.options.every((o) => o.id.startsWith("target:"))
    ? "Which app should I work on?"
    : plan.remember.slot === "apple_team_id"
      ? "Which Apple team and computer should send this app to TestFlight?"
      : QUESTION_TITLE_BY_INTENT[plan.intent];

  // The why may end with the question itself; the card shows that once.
  const why = plan.why.endsWith(question) ? plan.why.slice(0, -question.length).trim() : plan.why;
  const notice = plan.facts.preferences.offlineFallbackNotice
    ?? (plan.cardNotice !== undefined ? plan.cardNotice : plan.mode === "ask" && why && why !== question ? why : null);

  return {
    v: 1,
    planId: plan.planId,
    intent: plan.intent,
    question,
    ...(notice ? { notice } : {}),
    // The recommended choice reads first on the card.
    options: [...plan.options].sort((a, b) => Number(b.recommended) - Number(a.recommended)).map((opt) => ({
      id: opt.id,
      label: opt.label,
      // One plain line on the card; the setup and fine print fold away under "See what's involved".
      subtitle: opt.subtitle,
      ...(opt.needs?.length || opt.cardNote ? { needs: [...(opt.needs ?? []), ...(opt.cardNote ? [opt.cardNote] : [])] } : {}),
      ...(opt.eta ? { eta: opt.eta } : {}),
      costKind: opt.cost.kind,
      costBadge: opt.cost.label,
      ...(opt.cost.outsideAccount ? { costOutside: true } : {}),
      recommended: opt.recommended,
      requiresSpendConsent: opt.cost.requiresSpendConsent,
    })),
    canRemember: plan.remember.supportsLaneDefault,
    rememberScopeLabel: plan.remember.defaultScope === "lane" ? "Remember for this workspace" : "Remember for this project",
    defaultSpendCapMinutes: APPLE_PLAN_DEFAULT_SPEND_CAP_MIN_PER_DAY,
  };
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
 * simulator, an iPhone, the free install link, the cloud iPhone
 * (its own spend card) and a release (its own team checks). Each step that
 * builds, uploads or reads the app names the folder (`--project-root`, or the
 * `--workspace-root` a cloud step already carries), so no step falls back to
 * the lane's checkout.
 *
 * Left out: another Mac on the account (a peer or a cloud Mac). Its work copy
 * is made from the caller's project, so it would run the lane's app.
 */
function withOutsidePlanRoot(plan: MobilePlan, root: string, workspace: string): MobilePlan {
  if (plan.mode === "block") return plan;
  const otherMac = (option: MobilePlanOption): boolean => option.steps.some((step) => {
    const at = step.argv.indexOf("--machine");
    return at >= 0 && step.argv[at + 1] !== "cloud";
  });
  const named = (argv: readonly string[]): string[] => {
    const at = argv[0] === "daex" ? 1 : -1;
    if (at < 0 || argv.includes("--project-root") || argv.includes("--workspace-root")) return [...argv];
    const [family, verb] = [argv[at], argv[at + 1]];
    if (!family || !verb || !OUTSIDE_FOLDER_VERBS[family]?.has(verb)) return [...argv];
    const out = [...argv];
    const text = out.indexOf("--text");
    out.splice(text >= 0 ? text : out.length, 0, "--project-root", root);
    return out;
  };
  const options = plan.options.filter((option) => !otherMac(option)).map((option) => ({
    ...option,
    steps: option.steps.map((step) => ({ ...step, argv: named(step.argv) })),
  }));
  const otherMacNote = `Another Mac on the account runs this lane's copy, not ${root}, so it is left out.`;
  if (options.length === 0) {
    // The one route that works: the app inside this lane, where another Mac gets it too.
    const name = path.basename(root);
    const message = `Only another Mac could run this ${plan.intent} plan here. ${otherMacNote}`;
    return {
      ...plan, mode: "block", why: message, options: [], chosen: null, fallbackOptionId: "stop",
      block: {
        code: "outside_folder_route",
        message,
        nextSteps: [`Copy ${name} into this lane's folder (${workspace}), then plan it there: daex apple plan ${plan.intent} --path ${quoteShellArg(name)} --ask`],
      },
    };
  }
  if (options.length === plan.options.length) {
    return { ...plan, options };
  }
  const kept = new Set(options.map((option) => option.id));
  const keptChoice = plan.chosen && kept.has(plan.chosen.optionId) ? plan.chosen : null;
  const onlyFree = options.length === 1 && options[0]!.cost.kind === "free" && !options[0]!.publishes;
  const chosen = keptChoice ?? (onlyFree ? { optionId: options[0]!.id, source: "auto" as const } : null);
  const paidLeft = options.every((option) => option.cost.requiresSpendConsent);
  return {
    ...plan,
    options,
    chosen,
    fallbackOptionId: kept.has(plan.fallbackOptionId) ? plan.fallbackOptionId : "stop",
    mode: keptChoice ? plan.mode : chosen ? "auto" : "ask",
    // The planner's own "why" may describe the Mac left out: say what is left instead.
    why: keptChoice ? plan.why : `${otherMacNote}${paidLeft ? " What is left uses credits, so you are asked first." : ""}`,
  };
}

/**
 * How long `--ask` waits for a pick when the caller names no wait: inside the
 * shortest agent tool timeout (two minutes), so the agent gets "no answer
 * yet" and a free choice back instead of a killed command.
 */
export const APPLE_PLAN_DEFAULT_ASK_WAIT_MS = 90_000;
/** A settled answer nobody read yet is kept this long for the same command run again. */
const APPLE_PLAN_ANSWER_KEEP_MS = 30 * 60_000;

type OpenPlanAsk = {
  result: Promise<TargetedMobilePlan>;
  answerableUntil: number;
  settledAt: number | null;
  /** The answer was handed to a run already. */
  consumed: boolean;
  /** Runs waiting on the card right now. None when it is answered: the agent moved on and is told. */
  waiters: number;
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
    && JSON.stringify(a.steps.map((step) => step.argv)) === JSON.stringify(b.steps.map((step) => step.argv));
}

/** One open card per chat, lane, intent and app: a re-run joins it and reads its answer. */
const openPlanAsks = new Map<string, OpenPlanAsk>();

export function createApplePlanResolver(deps: ApplePlanResolverDeps) {
  const now = deps.now ?? (() => new Date());
  const freshMs = deps.snapshotFreshMs ?? DEFAULT_SNAPSHOT_FRESH_MS;
  const maxStaleMs = deps.snapshotMaxStaleMs ?? DEFAULT_SNAPSHOT_MAX_STALE_MS;

  const hostCache = snapshotCache<RawHostProbeResult>(now, freshMs, maxStaleMs);
  const fleetCache = snapshotCache<RawPeerMacFact[]>(now, freshMs, maxStaleMs);
  const cloudCache = snapshotCache<RawCloudIphoneFact>(now, freshMs, maxStaleMs);
  // Never recommend a disconnected phone from a stale-while-revalidate result.
  const physicalCache = snapshotCache<PhysicalSnapshot>(now, 12_000, 12_000);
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
    rawArgs: ApplePlanRequestArgs & { cwd?: string; projectRoot?: string; outsideFolders?: boolean },
  ): Promise<TargetedMobilePlan> => {
    const laneId = typeof rawArgs.laneId === "string" && rawArgs.laneId.trim() ? rawArgs.laneId.trim() : null;
    const chatSessionId = typeof rawArgs.chatSessionId === "string" && rawArgs.chatSessionId.trim()
      ? rawArgs.chatSessionId.trim()
      : null;

    // 1. Read saved preferences FIRST so a saved `target_app` drives app detection in monorepos!
    const chatIosOverride = chatSessionId && deps.readChatIosOverride
      ? deps.readChatIosOverride(chatSessionId)
      : null;
    const prefState = deps.prefs.getPreferences({
      projectId: deps.projectId,
      laneId,
      chatIosOverride,
    });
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
    // A saved target app is a subfolder of the lane: never applied to a folder outside it.
    // `--path` stays relative to the folder named (a repository subfolder planned from its top).
    const requested = (rawArgs.path && outside.subpath ? path.posix.join(outside.subpath, rawArgs.path.replace(/\\/g, "/")) : null)
      ?? rawArgs.path ?? outside.subpath ?? (rawArgs.projectRoot || outside.root || discoveryRoot !== effectiveRoot
      ? null : prefState.resolved.target_app?.value) ?? null;
    // A cwd is a discovery hint, not an explicit app. Scan its children
    // (e.g. apps/) and, from a source folder, find the nearest enclosing app.
    const detect = async () => {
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
      if ((rawArgs.intent === "my-iphone" || rawArgs.intent === "share")
        && (appFact.stack === "expo-go-compatible" || appFact.stack === "native-expo")) {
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
    const [appFact, hostSnap, fleetSnap, cloudSnap, ascRaw, phones] = await Promise.all([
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
    // Keep generated steps portable to peers and scoped to the same checkout.
    const relative = (dir: string) => path.relative(effectiveRoot, dir).split(path.sep).join("/") || ".";
    // A folder outside the lane is named by --project-root on every step: its own root needs no `--path .`.
    const explicitSubpath = appFact.stack !== "monorepo-multi-target" && appFact.root && (requested || rawArgs.projectRoot || appFact.root !== effectiveRoot)
      && !(outside.root && appFact.root === effectiveRoot)
      ? relative(appFact.root) : null;
    if (discoveryRoot !== effectiveRoot) {
      for (const candidate of appFact.candidateTargets) candidate.path = relative(path.join(discoveryRoot, candidate.path));
    }

    const rankedPeers = rankPeerMacs(fleetSnap.value, appFact.minXcodeVersion);
    const savedSimVal = prefState.resolved.sim_target?.value ?? "";
    const savedBareKey = savedSimVal.replace(/^(?:peer-mac|cloud-mac|machine):/i, "").replace(/^ios@/i, "");
    const savedMatchesCloudMac = savedSimVal.startsWith("cloud-mac:")
      || rankedPeers.some((p) => p.isCloudMac && (p.machineKey === savedBareKey || p.name.toLowerCase() === savedBareKey.toLowerCase()));
    const savedResource: AppleSpendConsentResource = savedMatchesCloudMac ? "cloud_mac" : "cloud_iphone";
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
    const interactive = surfaceKind !== "headless" && Boolean(chatSessionId && deps.requestChatInput);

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
        teams: ascRaw.teams,
        multiTeamUnbound: ascRaw.connected && teamCount > 1 && !ascRaw.boundTeamId,
      },
      preferences: {
        chatOverride: { ios: chatIosOverride },
        laneDefaults: prefState.laneDefaults,
        projectDefaults: prefState.projectDefaults,
        resolved: Object.fromEntries(
          Object.entries(prefState.resolved).map(([k, v]) => [k, { value: v!.value, source: v!.source }]),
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

    const planResult = resolveMobilePlan({
      intent: rawArgs.intent,
      facts,
      explicitSubpath,
      workspaceRoot: effectiveRoot,
      requestedPlanId: rawArgs.planId ?? null,
      laneId,
      cloudSupportsTests: cloudSnap.value.supportsTests,
      eligibility: cloudSnap.value.eligibility,
      now: now(),
    });

    const resolved: TargetedMobilePlan = {
      ...(outside.root ? withOutsidePlanRoot(planResult, outside.root, workspace) : planResult),
      ...(outside.note ? { why: `${outside.note} ${planResult.why}`.trim() } : {}),
      target: { machine: facts.host.machineName || os.hostname(), laneId, projectRoot: base, appRoot: appFact.root },
    };

    if (!rawArgs.ask || resolved.mode !== "ask" || resolved.options.length === 0) {
      return resolved;
    }

    if (!chatSessionId || !deps.requestChatInput || !interactive) {
      return resolved;
    }

    // Post the user-only question card. The card outlives this call's wait:
    // a person who answers later is read by the same command run again.
    const appKey = appFact.root ?? explicitSubpath ?? "";
    const askKey = [account, deps.projectId, laneId ?? "", chatSessionId, rawArgs.intent, appKey].join("\u0000");
    const nowMs = now().getTime();
    for (const [key, entry] of openPlanAsks) {
      if (entry.settledAt != null && nowMs - entry.settledAt > APPLE_PLAN_ANSWER_KEEP_MS) openPlanAsks.delete(key);
    }
    const waitMs = Math.min(Math.max(1_000, Math.floor(rawArgs.timeoutMs ?? APPLE_PLAN_DEFAULT_ASK_WAIT_MS)), 2 * 60 * 60_000);
    let ask = openPlanAsks.get(askKey);
    if (!ask) {
      const lifetimeMs = cardTimeoutMs({ timeoutMs: Math.max(waitMs, CARD_REQUEST_DEFAULT_TIMEOUT_MS) });
      const created: OpenPlanAsk = {
        answerableUntil: nowMs + lifetimeMs,
        settledAt: null,
        consumed: false,
        waiters: 0,
        result: askPerson(resolved, rawArgs, { laneId, chatSessionId, lifetimeMs }),
      };
      const evict = () => { if (openPlanAsks.get(askKey) === created) openPlanAsks.delete(askKey); };
      // A failed ask, a card that closed unanswered and a card refreshed
      // after its options expired leave nothing to read: the next run asks again.
      void created.result.then((settled) => {
        created.settledAt = now().getTime();
        if (settled.answerWait?.state === "closed") {
          evict();
          return;
        }
        // Whether a run was waiting when the answer came: read now, before any
        // waiting run's own wait ends. A waiting run gets the answer; one that
        // came after every run stopped waiting means the agent moved on.
        const late = created.waiters === 0;
        // A paid pick is one-use and goes only to a run that was waiting on
        // this card. Answered late, it is not kept: the next run shows a new
        // card, where the person confirms the cost again.
        const paidPick = settled.chosen && !settled.chosen.declined
          ? settled.options.find((option) => option.id === settled.chosen!.optionId)?.cost.requiresSpendConsent === true : false;
        if (paidPick && late) {
          created.consumed = true;
          evict();
        }
        if (!late || !deps.tellAgent || !settled.chosen) return;
        // The same request again, for the same app (by its folder: the agent's
        // shell folder is not forwarded once a folder is named), quoted for this shell.
        const command = [BRAND.CLI, "apple", "plan", rawArgs.intent,
          // The card's own lane: a --path is relative to it, and the answer is kept under it.
          ...(laneId ? ["--lane", laneId] : []),
          ...(explicitSubpath ? ["--path", explicitSubpath] : appFact.root ? ["--project-root", appFact.root] : []),
          "--ask"].map((word) => (/^[\w@%+=:,./-]+$/.test(word) ? word : quoteShellArg(word, { platform: process.platform }))).join(" ");
        const tell = deps.tellAgent;
        // On the next tick: a run that read the answer from the open card meanwhile wins.
        setTimeout(() => {
          if (created.consumed && !paidPick) return;
          if (settled.chosen!.declined) {
            created.consumed = true;
            evict();
            void tell(chatSessionId,
              "The person answered your earlier Apple question after you moved on: they chose Not now. "
                + "If you went ahead with the free choice, stop it and check with them before going on.").catch(() => {});
            return;
          }
          const pick = settled.options.find((option) => option.id === settled.chosen!.optionId) ?? null;
          if (!pick) return;
          void tell(chatSessionId, paidPick
            ? [
              `The person answered your earlier Apple question after you moved on. They picked "${pick.label}", which uses credits.`,
              `If it's still needed, run \`${command}\`: they confirm the cost on a new card first.`,
            ].join(" ")
            : [
              `The person answered your earlier Apple question after you moved on. They picked "${pick.label}".`,
              `Run \`${command}\` within 30 minutes to get its steps, then do that instead of what you chose.`,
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
      const until = new Date(current.answerableUntil).toISOString();
      // The safe choice the agent may take meanwhile: free and publishing nothing, never paid.
      const free = resolved.options.find((option) => option.id === resolved.fallbackOptionId) ?? null;
      const freeDefault = free && free.cost.kind === "free" && !free.cost.requiresSpendConsent && !free.publishes ? free : null;
      return {
        ...resolved,
        chosen: null,
        answerWait: {
          state: "waiting",
          answerableUntil: until,
          freeDefaultOptionId: freeDefault?.id ?? null,
          message: freeDefault
            ? `No answer yet. You may go ahead with the free choice, "${freeDefault.label}". The card stays open; if the person picks something else, you'll be told.`
            : "No answer yet, and there is no free choice to take for them. The card stays open; carry on with other work, and you'll be told when they pick.",
        },
      };
    }
    // An answer is read once, by one run: a second reader of the same pick
    // (a concurrent or repeated command) never gets runnable steps from it.
    if (openPlanAsks.get(askKey) === current) openPlanAsks.delete(askKey);
    if (current.consumed && answered.chosen && !answered.chosen.declined) {
      return { ...resolved, chosen: null, answerWait: { state: "closed", answerableUntil: null, message: "Another run already used this answer. Nothing ran here." } };
    }
    current.consumed = true;
    // The pick is re-checked against this run's fresh facts before it is
    // handed out: the same choice, at the same price, running the same steps.
    const picked = answered.chosen && !answered.chosen.declined
      ? answered.options.find((option) => option.id === answered.chosen!.optionId) ?? null : null;
    if (picked && !resolved.options.some((option) => sameRoute(option, picked))) {
      return { ...resolved, chosen: null, answerWait: { state: "closed", answerableUntil: null, message: "The person's choice is no longer available. Nothing ran; plan again." } };
    }
    return answered;
  };

  /** Shows the card and resolves with the person's answer, a "Not now", or `closed` when nobody answered. */
  const askPerson = async (
    resolved: TargetedMobilePlan,
    rawArgs: ApplePlanRequestArgs & { cwd?: string; projectRoot?: string },
    scope: { laneId: string | null; chatSessionId: string; lifetimeMs: number },
  ): Promise<TargetedMobilePlan> => {
    const { laneId, chatSessionId } = scope;
    const card = buildApplePlanCardMetadata(resolved);
    let pickedOption: MobilePlanOption | null = null;
    let answeredPlan: TargetedMobilePlan = resolved;
    let remembered = false;
    let creditsConfirmed = false;
    // Options expired under the card: its "Not now" is a refresh, not a refusal.
    let expiredSeen = false;
    const hasAnySpendOption = card.options.some((opt) => opt.requiresSpendConsent);

    const questions: NonNullable<Parameters<CardRequestChatInput>[0]["questions"]> = [
      {
        id: APPLE_PLAN_OPTION_QUESTION_ID,
        header: "Apple target",
        question: card.notice ? `${card.question} (${card.notice})` : card.question,
        allowsFreeform: false,
        options: card.options.map((opt) => ({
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
      if (!found) throw new Error("Pick one of the listed options to continue.");
      let basis = resolved;
      // An answer after the plan's window is checked against fresh facts: the
      // same choice, at the same cost, must still be on offer.
      // A paid choice is checked at its live price every time, inside the window too.
      if (now().getTime() > Date.parse(resolved.validUntil) || found.cost.requiresSpendConsent) {
        // A paid pick is priced live, never from a cached price: a changed rate is a new choice.
        if (found.cost.requiresSpendConsent) {
          cloudCache.clear();
          fleetCache.clear();
        }
        const fresh = await plan({ ...rawArgs, ask: false });
        const again = fresh.options.find((o) => o.id === chosenId) ?? null;
        // A changed price, team, app or machine is a different choice.
        if (!again || !sameRoute(again, found)) {
          expiredSeen = true;
          throw new Error("These options have expired. That choice isn't available any more.");
        }
        found = again;
        basis = fresh;
      }

      // Saving a device never pays for it: every credit run is confirmed here.
      if (found.cost.requiresSpendConsent
        && firstAnswer(answers, APPLE_PLAN_SPEND_CONFIRM_QUESTION_ID).trim() !== APPLE_PLAN_SPEND_CONFIRM_VALUE) {
        throw new Error("Confirm the credit cost to continue.");
      }

      // Re-verify Cloud iPhone is not under an active human hold right before accepting!
      if (found.id === "cloud-iphone" || found.id === "share-static-proof-cloud") {
        const liveHold = deps.hasHumanCloudPhoneHold?.({ chatSessionId, laneId }) === true;
        if (liveHold) {
          throw new Error(`Someone is actively using the ${BRAND.CLOUD_NAME} iPhone right now, so I won't take it over.`);
        }
        if (deps.probeCloudIphone) {
          const liveCloud = await deps.probeCloudIphone({ chatSessionId, laneId }).catch(() => null);
          if (liveCloud?.humanHoldActive) {
            throw new Error(`Someone is actively using the ${BRAND.CLOUD_NAME} iPhone right now, so I won't take it over.`);
          }
          if (!liveCloud?.available || liveCloud.kindA !== "ok") {
            throw new Error(`The ${BRAND.CLOUD_NAME} iPhone is no longer available right now.`);
          }
        }
      }

      // Phones are probed again on the next plan, not read from the cache.
      if (found.id === "check-again") physicalCache.clear();
      pickedOption = found;
      answeredPlan = basis;
      creditsConfirmed = found.cost.requiresSpendConsent;

      const rememberAnswer = firstAnswer(answers, APPLE_PLAN_REMEMBER_QUESTION_ID).trim().toLowerCase();
      const wantsRemember = rememberAnswer === "lane" || rememberAnswer === "project" || rememberAnswer === "yes";
      const targetScopeLaneId = rememberAnswer === "project" || !laneId ? null : laneId;

      // Remembering saves the preferred device only. A saved credit option is
      // still asked about (and paid for) each time; it is just preselected.
      if (wantsRemember && found.prefWrite) {
        deps.prefs.setPreference(
          {
            projectId: deps.projectId,
            laneId: targetScopeLaneId,
            slot: found.prefWrite.slot,
            value: found.prefWrite.value,
            label: found.prefWrite.label ?? null,
          },
          { writer: "plan-ask-card" },
        );
        remembered = true;
      }

      // The chat's device override routes later commands without a plan, so
      // only a free destination may become it.
      if (wantsRemember && found.prefWrite?.slot === "sim_target" && deps.setChatIosOverride && !found.cost.requiresSpendConsent) {
        if (found.id === "local-mac") {
          await deps.setChatIosOverride(chatSessionId, { kind: "here" });
        } else if (found.id.startsWith("peer-mac:")) {
          const machineKey = found.id.slice("peer-mac:".length);
          const machineName = found.prefWrite.label?.trim() || machineKey;
          await deps.setChatIosOverride(chatSessionId, { kind: "machine", machineKey, machineName });
        }
      }
    };

    const response = await deps.requestChatInput!({
      chatSessionId,
      title: card.question,
      body: card.notice ?? resolved.why,
      timeoutMs: scope.lifetimeMs,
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
    fleetCache.clear();
    cloudCache.clear();
    physicalCache.clear();
    hostCache.clear();
    appFactCache.clear();
  };

  return {
    plan,
    invalidateCache,
    prefs: deps.prefs,
  };
}

export type ApplePlanResolver = ReturnType<typeof createApplePlanResolver>;
