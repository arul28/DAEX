import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  APPLE_PLAN_CARD_METADATA_KEY,
  APPLE_PLAN_DEFAULT_SPEND_CAP_MIN_PER_DAY,
  APPLE_PLAN_OPTION_QUESTION_ID,
  APPLE_PLAN_REMEMBER_QUESTION_ID,
  APPLE_PLAN_SPEND_CAP_QUESTION_ID,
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
import { AdeExpectedError } from "../../../shared/expectedError";
import { isPathInside } from "../shared/pathCompare";
import {
  cardTimeoutMs,
  cardWasDeclined,
  firstAnswer,
  joinInFlight,
  type CardRequestChatInput,
} from "../chat/chatCardRequest";
import { detectAppleAppFact, type DynamicExpoConfigIntrospector } from "./applePlanAppDetect";
import { checkExpoGoPhysicalCompatibility } from "../expo/expoGoPhysicalCompat";
import { evaluateCloudPhoneOperationEligibility, type CloudPhoneEligibilityFacts } from "../adeCloud/cloudPhoneEligibility";
import { APPDROP_TRANSPARENT_NOTICE, ENTITLEMENT_WARNING_TEMPLATES } from "./appDropShareProvider";
import { APPLE_WORKSPACE_ESCAPE_MESSAGE, applePlanWorkspace, appleWorkspacePath, resolveAppleNamedFolder } from "./appleWorkspace";
import type { ApplePlanPrefsStore } from "./applePlanPrefs";

const execFileAsync = promisify(execFile);

const DEFAULT_SNAPSHOT_FRESH_MS = 30_000;
const DEFAULT_SNAPSHOT_MAX_STALE_MS = 5 * 60_000;
const DEFAULT_SPEND_CONSENT_TTL_MS = 30 * 24 * 60 * 60_000;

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
  const machineName = os.hostname() || null;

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

  const [devDirRes, verRes, sdkRes, runtimesRes] = await Promise.all([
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
    machineName,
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

function peerSubtitle(peer: ApplePlanPeerMac): string {
  if (peer.isCloudMac) {
    return peer.billingNote ?? `Wakes your ${BRAND.CLOUD_NAME} Mac (uses credits while running)`;
  }
  if (peer.holdsLaneSim) return "Already running this lane's simulator";
  if (peer.hasWarmWorkCopy || peer.hasWarmDerivedData) return "Warm build cache ready on this Mac";
  if (peer.sameLan) return "Online on your local network";
  return "Online Mac on your DAEX network";
}

function cloudIphoneSubtitle(cloud: MobilePlanFacts["cloudIphone"]): string {
  if (cloud.rateLabel) return `Runs in the cloud · ${cloud.rateLabel}`;
  if (typeof cloud.ratePerMin === "number" && Number.isFinite(cloud.ratePerMin)) {
    return `Runs in the cloud · ${cloud.ratePerMin} credits/min`;
  }
  return `Runs in the cloud · uses ${BRAND.CLOUD_NAME} credits`;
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

function spendConsentAllowsOption(
  option: MobilePlanOption,
  spendConsent: MobilePlanFacts["spendConsent"],
): boolean {
  if (!option.cost.requiresSpendConsent) return true;
  const neededResource = option.prefWrite?.spendResource
    ?? (option.id === "cloud-iphone" ? "cloud_iphone" : option.id.startsWith("cloud-mac:") ? "cloud_mac" : null);
  if (!neededResource) return false;
  return spendConsent.active
    && spendConsent.withinCap
    && !spendConsent.expired
    && spendConsent.resource === neededResource;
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
      subtitle: `${cand.path} (${cand.stack})`,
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
      const message = "No XCTest target found." + (js.length ? ` This project uses ${js.join(" and ")} for JavaScript tests.` : "");
      return finalize({
        mode: "block", why: message, options: [], rememberSlot: null, supportsSpendConsent: false,
        block: { code: "no_xctest_target", message, nextSteps: [
          ...(js.length ? ["Run the project's JavaScript test script."] : []),
          "Choose an app with an iOS unit or UI test target, or add one in Xcode.",
        ] },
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
        subtitle: facts.host.hasLaneSimulator
          ? "Uses this lane's simulator on this Mac"
          : "Runs locally in this Mac's iOS Simulator",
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
        subtitle: peerSubtitle(peer),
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
        subtitle: cloudIphoneSubtitle(facts.cloudIphone),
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
        subtitle: peerSubtitle(cloudMac),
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
        if (spendConsentAllowsOption(matched, facts.spendConsent)) {
          return finalize({
            mode: "auto",
            why: `Using your saved choice: ${matched.label}.`,
            options: [matched, ...options.filter((o) => o.id !== matched.id)].map((o, idx) => ({ ...o, recommended: idx === 0 })),
            chosen: { optionId: matched.id, source: "saved-pref" },
            rememberSlot: "sim_target",
            supportsSpendConsent: matched.cost.requiresSpendConsent,
          });
        }
        // Saved credit option lacks active/within-cap spend consent -> ALWAYS ask!
        const consentWhy = facts.spendConsent.expired
          ? `Your saved credit permission expired — confirm before starting ${matched.label.split(" · ")[0]}.`
          : !facts.spendConsent.withinCap && facts.spendConsent.capMinutesPerDay
            ? `Today's ${facts.spendConsent.capMinutesPerDay}-minute credit cap was reached — confirm before using more credits.`
            : `Confirm before spending credits on ${matched.label.split(" · ")[0]}.`;
        return finalize({
          mode: "ask",
          why: consentWhy,
          options: [matched, ...options.filter((o) => o.id !== matched.id)].map((o, idx) => ({ ...o, recommended: idx === 0 })),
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
        why: "Choose which Mac should run the iPhone Simulator.",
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

  // A physical install, a Metro relay, an unsigned upload and TestFlight are
  // different actions. None inherits a simulator selection as its destination.
  if (intent === "my-iphone" || intent === "share") {
    const options: MobilePlanOption[] = [];
    const phone = intent === "my-iphone";
    const slot = phone ? "phone_delivery" : "share_channel";
    const free = { kind: "free" as const, label: "$0", requiresSpendConsent: false };
    const localFlags = [...laneFlags(laneId), ...pathFlags(explicitSubpath)];
    const notices: string[] = [];
    const app = facts.app;
    const iosApp = app.stack !== "other" && cloudIphoneSupportsAppPlatform(app);
    const compatibility = app.expoGoPhysical;
    if (iosApp && compatibility) {
      if (compatibility.compatible && !compatibility.offline && !laneId) {
        notices.push("Expo Go phone previews require a lane-owned Metro server. Plan again with --lane <id>.");
      } else if (compatibility.compatible && !compatibility.offline) {
        const metroOnly = facts.host.platform === "darwin" && !localReady;
        options.push({
          id: "expo-go-phone",
          label: "Open in Expo Go · $0",
          subtitle: "Publish a temporary Metro relay and tap Open in Expo Go in DAEX Mobile.",
          cost: free, recommended: true, publishes: true,
          requires: ["App Store Expo Go, DAEX Mobile and Relay enabled"],
          caveats: ["Keep Metro running. Anyone with the relay link can reach this preview. Keep the link private."],
          steps: [{
            label: "Start the phone preview and confirm the relay is ready",
            argv: ["daex", ...(metroOnly ? ["apple", "expo-tunnel-start"] : ["expo", "preview", "--phone"]), ...localFlags, "--text"],
          }],
          prefWrite: { slot, value: "expo-go-phone", label: "Expo Go" },
        });
      } else {
        const reason = compatibility.offline
          ? "Offline. Could not verify the current App Store Expo Go SDK."
          : compatibility.reason;
        const upgrade = compatibility.appStoreSdk && compatibility.projectSdk && compatibility.appStoreSdk > compatibility.projectSdk
          ? " Or use the expo-upgrade skill to update the project." : "";
        notices.push(`${reason} Use a development build or AppDrop.${upgrade}`);
      }
    }

    // Direct installation requires a generated container. The AppDrop
    // builders on both Mac and cloud can generate it from project.yml.
    if (phone && xcodeGen) notices.push("Generate the Xcode project before installing directly on an iPhone.");
    if (phone && iosApp && !xcodeGen) {
      if (facts.physicalIphone.hint && facts.host.platform === "darwin") notices.push(facts.physicalIphone.hint);
      if (!canArchive && facts.host.platform === "darwin" && facts.host.detail) notices.push(facts.host.detail);
      const ready = canArchive ? facts.physicalIphone.devices.filter(isPhoneReady) : [];
      for (const device of ready) {
        const transport = device.transport === "wifi" ? "Wi-Fi" : "USB";
        // Pin the verified UDID: "my-iphone" can select a different device
        // when a second phone connects between planning and installation.
        options.push({
          id: `physical-iphone:${device.udid}`, label: `Run on ${device.name} · $0`,
          subtitle: `Direct development build over ${transport}${device.osVersion ? ` · iOS ${device.osVersion}` : ""}`,
          recommended: device.udid === facts.physicalIphone.savedUdid, cost: free,
          caveats: capsCaveats, requires: ["Unlocked, trusted iPhone and Xcode signing"],
          steps: [{
            label: `Build, install and run on ${device.name}`,
            argv: ["daex", "apple", "run", "--on", device.udid, "--no-save", ...localFlags, "--text"],
          }],
          prefWrite: { slot: "physical_iphone_udid", value: device.udid, label: device.name },
        });
      }
    }

    const cloudUnsigned = input.eligibility?.capabilities.unsignedIpa.eligible ?? facts.cloudIphone.available;
    // A share preview runs here. A peer-only upload could not verify its
    // builder or saved link before publishing, so never advertise one.
    if (iosApp && (canArchive || cloudUnsigned)) {
      const upload = ["daex", "apple", "share", ...localFlags, ...(canArchive ? [] : ["--cloud"])];
      const warnings = (Object.keys(app.capabilities) as Array<keyof typeof app.capabilities>)
        .filter((key) => app.capabilities[key]).map((key) => ENTITLEMENT_WARNING_TEMPLATES[key].detail);
      const caveats = [
        APPDROP_TRANSPARENT_NOTICE,
        "The unsigned IPA goes to Expo’s AppDrop. Anyone with the link can install it. An existing link may be updated unless you choose --new.",
        ...(!canArchive ? ["The cloud runner receives this checkout to build the IPA. No cloud phone minutes are used."] : []),
        ...warnings,
      ];
      options.push({
        id: "appdrop", label: "Share with AppDrop · $0",
        subtitle: `Build ${canArchive ? "on this Mac" : "in DAEX Cloud"} and upload to AppDrop.`,
        cost: free, recommended: false, publishes: true,
        caveats, requires: ["Approve the upload after reviewing setup and signing restrictions"],
        steps: [
          { label: "Review the build and signing warnings before publishing", argv: [...upload, "--dry-run", "--text"] },
          { label: "Only after approval, upload to AppDrop", argv: [...upload, "--text"] },
        ],
        prefWrite: { slot, value: "appdrop", label: "AppDrop" },
      });
    }

    if (iosApp && facts.asc.connected && !facts.asc.offHere) {
      const shipping = resolveMobilePlan({ ...input, intent: "ship" });
      if (shipping.options.some((option) => option.publishes)) {
        options.push({
          id: phone ? "testflight-my-iphone" : "share-testflight",
          label: "Distribute via TestFlight",
          subtitle: "Choose the signing team and upload destination in the release plan.",
          cost: free, recommended: false, publishes: true, caveats: capsCaveats,
          requires: ["Apple Developer membership and upload approval"],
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
        const caption = app.bundleIdentifier || "App preview";
        const destination = route.label.split(" · ")[0];
        options.push({
          id: cloud ? "share-static-proof-cloud" : "share-static-proof",
          label: `Screenshot on ${destination} · ${route.cost.label}`,
          subtitle: "Launch the selected app and verify its screen before capturing proof.",
          cost: route.cost, recommended: false, caveats: [
            "Stop if launch fails or the snapshot does not show the expected app and screen. Return the capture’s proof ID.",
            ...(cloud ? ["Stop only the cloud phone you started, on the same slot."] : []),
          ],
          requires: ["Verify the foreground app and requested screen"],
          steps: [
            ...route.steps,
            { label: `Confirm ${caption} is in front and the expected screen is visible, otherwise stop`, argv: [...cli, "apple", "snapshot", ...target, "--text"] },
            { label: "Capture the verified screen and return its proof ID", argv: [...cli, "apple", cloud || peer ? "screenshot" : "proof", ...target, ...(peer ? [] : ["--caption", caption]), "--json"] },
          ],
          prefWrite: { slot, value: cloud ? "static-proof-cloud" : "static-proof", label: "Static proof", spendResource: cloud ? "cloud_iphone" : null },
        });
      }
    }

    const saved = facts.preferences.resolved[slot];
    const preferred = (phone && facts.physicalIphone.savedUdid
      ? options.find((o) => o.id === `physical-iphone:${facts.physicalIphone.savedUdid}`) : null)
      ?? (saved ? findMatchingOption(options, saved.value) : null);
    const question = phone ? "How would you like to run this app on your iPhone?" : "How would you like to share this app?";
    const unavailable = "No compatible delivery target is available. Check the app folder, connect an iPhone to a Mac, or check DAEX Cloud access.";
    return finalize({
      mode: options.length ? "ask" : "block",
      why: [...notices, options.length ? question : unavailable].join(" "),
      options: preferred ? [preferred, ...options.filter((o) => o !== preferred)].map((o) => ({ ...o, recommended: o === preferred })) : options,
      rememberSlot: slot,
      supportsSpendConsent: options.some((option) => option.cost.requiresSpendConsent),
      block: options.length ? null : { code: "no_delivery_target", message: unavailable, nextSteps: notices },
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
    const connectOpt: MobilePlanOption = {
      id: "connect-asc",
      label: "Connect App Store Connect · Free",
      subtitle: "1-click Apple ID sign-in or .p8 key in your encrypted DAEX vault",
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
      why: "Connect App Store Connect first before shipping a build.",
      options: [connectOpt],
      rememberSlot: null,
      supportsSpendConsent: false,
      block: facts.surface.interactive
        ? null
        : {
            code: "asc_not_connected",
            message: "App Store Connect is not connected yet.",
            nextSteps: ["Run `daex integrations connect appstore --reason \"Ship build to TestFlight\"`."],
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
  const choices = multiple ? teams : [{ id: selected, name: teams.find((team) => team.id === selected)?.name
    ?? facts.asc.boundTeamName ?? facts.asc.defaultTeamName }];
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
    ...(cloudBuilder ? [{ id: "release-cloud", name: `${BRAND.CLOUD_NAME} release builder`, machine: "cloud" }] : []),
  ];
  const cloudNote = "Cloud release uploads the checkout and signs only with the default App Store Connect team in the account vault.";
  for (const team of choices) {
    const cloudAllowed = facts.asc.storage !== "device" && team.id && team.id === facts.asc.defaultTeamId;
    const teamLabel = team.name || team.id || "App Store Connect";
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
        label: `Upload on ${name} · ${teamLabel}`,
        subtitle: cloud ? cloudNote : `Archive, sign and upload to TestFlight with ${teamLabel}.`,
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
    options: preferred ? shipOptions.map((o) => ({ ...o, recommended: o === preferred })) : shipOptions,
    rememberSlot: multiple ? "apple_team_id" : "release_host",
    supportsSpendConsent: false,
  });
}

/* ───────────────────────── Non-Technical Question Card Builder ───────────────────────── */

const QUESTION_TITLE_BY_INTENT: Record<MobilePlanIntent, string> = {
  preview: "Where should I run the iPhone Simulator?",
  "my-iphone": "How would you like to run this on your iPhone?",
  share: "How would you like to share this build?",
  ship: "Where should I build and upload this release?",
  test: "Where should I run the iOS tests?",
};

export function buildApplePlanCardMetadata(plan: MobilePlan): ApplePlanCardMetadata {
  const question = plan.facts.app.stack === "monorepo-multi-target" && plan.options.every((o) => o.id.startsWith("target:"))
    ? "Which app should I work on?"
    : plan.remember.slot === "apple_team_id"
      ? "Which team and Mac or cloud builder should upload this app?"
      : QUESTION_TITLE_BY_INTENT[plan.intent];

  const notice = plan.facts.preferences.offlineFallbackNotice
    ?? (plan.mode === "ask" && plan.why && plan.why !== question ? plan.why : null);

  return {
    v: 1,
    planId: plan.planId,
    intent: plan.intent,
    question,
    ...(notice ? { notice } : {}),
    options: plan.options.map((opt) => ({
      id: opt.id,
      label: opt.label,
      subtitle: [opt.subtitle, ...opt.caveats, ...opt.requires].join(" "),
      costKind: opt.cost.kind,
      costBadge: opt.cost.label,
      recommended: opt.recommended,
      requiresSpendConsent: opt.cost.requiresSpendConsent,
    })),
    canRemember: plan.remember.supportsLaneDefault,
    rememberScopeLabel: plan.remember.defaultScope === "lane" ? "Remember for this lane" : "Remember for this project",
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
    return { root: null, subpath: null, note: `Planned this lane's folder (${input.workspace}), not ${cwd}: ${reason}` };
  }
  const fact = await detectAppleAppFact({ rootPath: folder.path, explicitSubpath: folder.subpath, introspectDynamicConfig: input.introspectDynamicConfig })
    .catch(() => null);
  if (!fact || fact.stack === "other") {
    return { root: null, subpath: null, note: `Planned this lane's folder (${input.workspace}): ${cwd} holds no iOS or Expo app. ${howTo}` };
  }
  return { root: folder.path, subpath: folder.subpath, note: null };
}

/**
 * The plan of a folder outside the lane: only this Mac's simulator routes
 * (preview, test, launch), each naming the folder with `--project-root`.
 *
 * Every other route reads code from somewhere else and would run the wrong
 * app: another machine (a peer Mac, a cloud Mac, the cloud iPhone) picks its
 * project and code from this lane; AppDrop, a release and a run on the
 * person's iPhone sign or share the lane's checkout. Those are left out, and
 * with nothing left the plan blocks with the way to get them.
 */
function withOutsidePlanRoot(plan: MobilePlan, root: string): MobilePlan {
  if (plan.mode === "block") return plan;
  const thisMacOnly = (option: MobilePlanOption): boolean => option.steps.length > 0 && option.steps.every((step) => {
    const [cli, family, verb] = step.argv;
    if (cli !== "daex" || step.argv.includes("--machine") || step.argv.includes("--phone")) return false;
    if (family === "expo") return verb === "preview";
    return family === "apple" && (verb === "launch" || verb === "test");
  });
  const options = plan.options.filter(thisMacOnly).map((option) => ({
    ...option,
    steps: option.steps.map((step) => {
      if (step.argv.includes("--project-root")) return step;
      const at = step.argv.indexOf("--text");
      const argv = [...step.argv];
      argv.splice(at >= 0 ? at : argv.length, 0, "--project-root", root);
      return { ...step, argv };
    }),
  }));
  const elsewhere = `To share it, put it on a phone, release it or run it on another machine, open ${root} as its own ${BRAND.NAME} project (daex projects add ${root}) or move it into this lane.`;
  if (options.length === 0) {
    const message = `${root} is outside this lane, and a folder outside the lane runs only on this computer's own iOS simulator, which this ${plan.intent} plan has no route for here.`;
    return {
      ...plan, mode: "block", why: message, options: [], chosen: null, fallbackOptionId: "stop",
      block: { code: "outside_folder_route", message, nextSteps: [elsewhere] },
    };
  }
  const kept = new Set(options.map((option) => option.id));
  // This Mac's simulator is free: one route left is the route; several are a choice.
  const chosen = plan.chosen && kept.has(plan.chosen.optionId)
    ? plan.chosen
    : options.length === 1 ? { optionId: options[0]!.id, source: "auto" as const } : null;
  return {
    ...plan,
    options,
    chosen,
    fallbackOptionId: kept.has(plan.fallbackOptionId) ? plan.fallbackOptionId : "stop",
    mode: chosen ? "auto" : "ask",
    why: options.length < plan.options.length ? `${plan.why} ${elsewhere}`.trim() : plan.why,
  };
}

const inFlightPlanAsks = new Map<string, Promise<TargetedMobilePlan>>();

export function createApplePlanResolver(deps: ApplePlanResolverDeps) {
  const now = deps.now ?? (() => new Date());
  const freshMs = deps.snapshotFreshMs ?? DEFAULT_SNAPSHOT_FRESH_MS;
  const maxStaleMs = deps.snapshotMaxStaleMs ?? DEFAULT_SNAPSHOT_MAX_STALE_MS;

  const hostCache = snapshotCache<RawHostProbeResult>(now, freshMs, maxStaleMs);
  const fleetCache = snapshotCache<RawPeerMacFact[]>(now, freshMs, maxStaleMs);
  const cloudCache = snapshotCache<RawCloudIphoneFact>(now, freshMs, maxStaleMs);
  // Never recommend a disconnected phone from a stale-while-revalidate result.
  const physicalCache = snapshotCache<PhysicalSnapshot>(now, 12_000, 12_000);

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
    // `--path /abs/app` outside the lane names the app folder itself, as `--project-root` does.
    if (rawArgs.path && path.isAbsolute(rawArgs.path) && rawArgs.projectRoot == null
      && !isPathInside(path.resolve(rawArgs.path), workspace)) {
      rawArgs = { ...rawArgs, projectRoot: rawArgs.path, path: null };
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
      let appFact = await detectAppleAppFact({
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
        machineName: hostRaw.machineName ?? os.hostname(),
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
      ...(outside.root ? withOutsidePlanRoot(planResult, outside.root) : planResult),
      ...(outside.note ? { why: `${outside.note} ${planResult.why}`.trim() } : {}),
      target: { machine: facts.host.machineName || os.hostname(), laneId, projectRoot: base, appRoot: appFact.root },
    };

    if (!rawArgs.ask || resolved.mode !== "ask" || resolved.options.length === 0) {
      return resolved;
    }

    if (!chatSessionId || !deps.requestChatInput || !interactive) {
      return resolved;
    }

    // Post the user-only non-technical question card & await human's pick
    const askKey = `${deps.projectId}\u0000${laneId ?? ""}\u0000${chatSessionId}\u0000${resolved.planId}`;
    return await joinInFlight(inFlightPlanAsks, askKey, async () => {
      const card = buildApplePlanCardMetadata(resolved);
      let pickedOption: MobilePlanOption | null = null;
      let remembered = false;
      let spendConsentGranted = false;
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
            description: opt.subtitle,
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
                {
                  label: card.rememberScopeLabel,
                  value: resolved.remember.defaultScope,
                  recommended: false,
                },
                { label: "Just this once", value: "once", recommended: true },
              ],
            }]
          : []),
        ...(hasAnySpendOption
          ? [{
              id: APPLE_PLAN_SPEND_CAP_QUESTION_ID,
              header: "Daily credit cap",
              question: "Daily cap if remembering a cloud option",
              allowsFreeform: false,
              options: [
                { label: "15 min/day", value: "15" },
                { label: "30 min/day", value: "30" },
                { label: "60 min/day", value: "60", recommended: true },
                { label: "120 min/day", value: "120" },
              ],
            }]
          : []),
      ];

      const beforeAccept = async (answers: Record<string, string[]>): Promise<void> => {
        if (now().getTime() > Date.parse(resolved.validUntil)) {
          throw new Error("This plan expired while waiting for an answer. Run `daex apple plan` again.");
        }

        const chosenId = firstAnswer(answers, APPLE_PLAN_OPTION_QUESTION_ID).trim();
        const found = resolved.options.find((o) => o.id === chosenId) ?? null;
        if (!found) {
          throw new Error("Pick one of the listed options to continue.");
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

        pickedOption = found;

        const rememberAnswer = firstAnswer(answers, APPLE_PLAN_REMEMBER_QUESTION_ID).trim().toLowerCase();
        const wantsRemember = rememberAnswer === "lane" || rememberAnswer === "project" || rememberAnswer === "yes";
        const targetScopeLaneId = rememberAnswer === "project" || !laneId ? null : laneId;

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

        // Only persist durable spend consent when the person chose to remember!
        // "Just this once" authorizes this single plan answer only — never 30 days of auto-spend.
        if (wantsRemember && found.cost.requiresSpendConsent && found.prefWrite?.spendResource) {
          const capRaw = Number.parseInt(firstAnswer(answers, APPLE_PLAN_SPEND_CAP_QUESTION_ID), 10);
          const capMinutesPerDay = Number.isFinite(capRaw) && capRaw >= 1
            ? capRaw
            : APPLE_PLAN_DEFAULT_SPEND_CAP_MIN_PER_DAY;
          deps.prefs.setSpendConsent(
            {
              projectId: deps.projectId,
              laneId: targetScopeLaneId,
              resource: found.prefWrite.spendResource,
              capMinutesPerDay,
              expiresAt: new Date(now().getTime() + DEFAULT_SPEND_CONSENT_TTL_MS).toISOString(),
            },
            { writer: "plan-ask-card" },
          );
          spendConsentGranted = true;
        }

        // Only update the persistent chat device override when the person chose to remember.
        if (wantsRemember && found.prefWrite?.slot === "sim_target" && deps.setChatIosOverride) {
          if (found.id === "cloud-iphone") {
            await deps.setChatIosOverride(chatSessionId, { kind: "cloud" });
          } else if (found.id === "local-mac") {
            await deps.setChatIosOverride(chatSessionId, { kind: "here" });
          } else {
            const machineKey = found.id.replace(/^(?:peer-mac|cloud-mac):/, "");
            const machineName = found.prefWrite.label?.trim() || machineKey;
            await deps.setChatIosOverride(chatSessionId, { kind: "machine", machineKey, machineName });
          }
        }
      };

      // Cap the open question card timeout to the plan's validity window so a card never
      // stays open after `resolved.validUntil` has already expired and stopped accepting answers.
      const remainingPlanTtlMs = Math.max(5_000, Date.parse(resolved.validUntil) - now().getTime());
      const effectiveTimeoutMs = Math.min(cardTimeoutMs(rawArgs as Record<string, unknown>), remainingPlanTtlMs);

      const response = await deps.requestChatInput!({
        chatSessionId,
        title: card.question,
        body: card.notice ?? resolved.why,
        timeoutMs: effectiveTimeoutMs,
        allowsFreeform: false,
        eventDescription: card.question,
        providerMetadata: { [APPLE_PLAN_CARD_METADATA_KEY]: card },
        questions,
        beforeAccept,
      });

      if (response.timedOut) {
        return {
          ...resolved,
          chosen: { optionId: "stop", source: "headless-fallback", declined: true },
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
        ...resolved,
        chosen: {
          optionId: finalChoice.id,
          source: "user-card",
          remembered,
          spendConsentGranted,
        },
      };
    });
  };

  const invalidateCache = (): void => {
    fleetCache.clear();
    cloudCache.clear();
    physicalCache.clear();
    hostCache.clear();
  };

  return {
    plan,
    invalidateCache,
    prefs: deps.prefs,
  };
}

export type ApplePlanResolver = ReturnType<typeof createApplePlanResolver>;
