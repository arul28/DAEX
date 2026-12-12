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
import {
  cardTimeoutMs,
  cardWasDeclined,
  firstAnswer,
  joinInFlight,
  type CardRequestChatInput,
} from "../chat/chatCardRequest";
import { detectAppleAppFact, type DynamicExpoConfigIntrospector } from "./applePlanAppDetect";
import { applePlanWorkspace, appleWorkspacePath } from "./appleWorkspace";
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
  teams?: Array<{ id: string; name: string | null }>;
};

/**
 * Extensible physical iPhone probe hook so Phase 5 (`daex apple devices --physical`
 * / CoreDevice / AppDrop) plugs straight into the resolver with zero contract churn.
 */
export type PhysicalIphoneProbe = () => Promise<ApplePlanPhysicalIphone[]>;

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
      ? Boolean(peer.xcodeVersion || peer.online)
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

  const [devDirRes, verRes, firstLaunchRes, runtimesRes] = await Promise.all([
    runQuick("xcode-select", ["-p"]),
    runQuick("xcodebuild", ["-version"]),
    runQuick("xcodebuild", ["-checkFirstLaunchStatus"]),
    runQuick("xcrun", ["simctl", "list", "runtimes", "-j"]),
  ]);

  const developerDir = devDirRes.ok ? devDirRes.stdout.trim() : null;
  const verMatch = /Xcode\s+(\d+(?:\.\d+){0,2})/i.exec(verRes.stdout);
  const xcodeVersion = verMatch ? verMatch[1]! : null;
  let iosRuntimeCount = 0;
  let iosSdkVersion: string | null = null;
  if (runtimesRes.ok) {
    try {
      const parsed = JSON.parse(runtimesRes.stdout) as { runtimes?: Array<{ isAvailable?: boolean; platform?: string; name?: string; version?: string }> };
      for (const rt of parsed.runtimes ?? []) {
        const isIos = rt.platform === "iOS" || /^iOS\b/i.test(rt.name ?? "");
        if (rt.isAvailable !== false && isIos) {
          iosRuntimeCount += 1;
          if (typeof rt.version === "string" && (!iosSdkVersion || compareVersionStrings(rt.version, iosSdkVersion) > 0)) {
            iosSdkVersion = rt.version;
          }
        }
      }
    } catch {
      iosRuntimeCount = 0;
    }
  }

  const classified = classifyMacReadiness({
    developerDir,
    xcodeVersion,
    xcodeStderr: `${verRes.stderr}\n${firstLaunchRes.stderr}`,
    firstLaunchOk: firstLaunchRes.ok,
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

export function computeMobilePlanId(intent: MobilePlanIntent, facts: MobilePlanFacts): string {
  // Exclude volatile cache ages so identical facts produce identical plan IDs.
  const canonical = {
    v: MOBILE_PLAN_SCHEMA_VERSION,
    intent,
    host: facts.host,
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
      candidates: facts.app.candidateTargets.map((c) => c.path),
    },
    asc: facts.asc,
    prefs: facts.preferences.resolved,
    physicalIphone: {
      available: facts.physicalIphone.available,
      udids: facts.physicalIphone.devices.map((d) => d.udid),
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
    out.push("Dynamic app.config was not evaluated because node_modules is missing; install dependencies to confirm bundle ID and plugins.");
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

/** Avoid colliding with paid `ios@cloud` / `--machine cloud` when a user's Mac is literally named "cloud". */
function safePeerMachineTarget(peer: Pick<ApplePlanPeerMac, "machineKey" | "name">): string {
  return peer.name.trim().toLowerCase() === "cloud" ? peer.machineKey : peer.name;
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

function previewOrTestSteps(input: {
  intent: "preview" | "test";
  app: MobilePlanFacts["app"];
  explicitSubpath: string | null;
  laneId?: string | null;
  needsResetChatOverride: boolean;
  target: { kind: "local" } | { kind: "cloud-iphone" } | { kind: "peer" | "cloud-mac"; machineTarget: string; label: string; cli: string[] };
}): MobilePlanOption["steps"] {
  const lFlags = laneFlags(input.laneId);
  const pFlags = pathFlags(input.explicitSubpath);
  const nativeRootFlags = nativeProjectRootFlags(input.app.root, input.explicitSubpath);
  const isExpoGo = input.app.stack === "expo-go-compatible";
  const isExpo = isExpoGo || input.app.stack === "native-expo";

  if (input.target.kind === "local") {
    const resetSteps: MobilePlanOption["steps"] = input.needsResetChatOverride
      ? [{ label: "Reset this chat's simulator target to this Mac", argv: ["daex", "devices", "use", "ios@here"] }]
      : [];
    if (input.intent === "test") {
      return [...resetSteps, { label: "Run tests on this Mac's simulator", argv: ["daex", "apple", "test", ...lFlags, ...nativeRootFlags, "--text"] }];
    }
    if (isExpo) {
      return [
        ...resetSteps,
        {
          label: isExpoGo ? "Open in Expo Go with Fast Refresh" : "Build and preview Expo dev client on this Mac",
          argv: ["daex", "expo", "preview", ...lFlags, ...pFlags, "--text"],
        },
      ];
    }
    return [...resetSteps, { label: "Build and open on this Mac's simulator", argv: ["daex", "apple", "launch", ...lFlags, ...nativeRootFlags, "--open-drawer", "--text"] }];
  }

  if (input.target.kind === "peer" || input.target.kind === "cloud-mac") {
    const { machineTarget: machine, label, cli } = input.target;
    // A peer receives a work copy, with its own lane and absolute paths.
    // A trailing slash distinguishes an app folder from an Xcode container.
    const peerProject = input.explicitSubpath ? ["--project", `${input.explicitSubpath}/`] : [];
    const routeStep = { label: `Point this chat's simulator to ${label}`, argv: ["daex", "devices", "use", `ios@${machine}`] };
    if (input.intent === "test") {
      return [
        routeStep,
        { label: `Run tests on ${label}`, argv: [...cli, "apple", "test", "--machine", machine, ...peerProject, "--text"] },
      ];
    }
    if (isExpo) {
      return [
        routeStep,
        {
          label: isExpoGo ? `Preview in Expo Go on ${label}` : `Build and preview Expo dev client on ${label}`,
          argv: [...cli, "expo", "preview", "--machine", machine, ...pFlags, "--text"],
        },
      ];
    }
    return [
      routeStep,
      { label: `Build and launch on ${label}`, argv: [...cli, "apple", "launch", "--machine", machine, ...peerProject, "--open-drawer", "--text"] },
    ];
  }

  // Cloud iPhone
  if (input.intent === "test") {
    return [{ label: `Run tests on ${BRAND.CLOUD_NAME} iPhone`, argv: ["daex", "apple", "test", "--machine", "cloud", ...lFlags, ...pFlags, "--text"] }];
  }
  if (isExpoGo) {
    return [{ label: `Open in Expo Go on ${BRAND.CLOUD_NAME} iPhone`, argv: ["daex", "expo", "preview", "--machine", "cloud", ...lFlags, ...pFlags, "--text"] }];
  }
  return [{
    label: `Build and launch on ${BRAND.CLOUD_NAME} iPhone`,
    argv: ["daex", "apple", "launch", "--machine", "cloud", "--configuration", "Release", ...lFlags, ...pFlags, "--text"],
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

function resolveFreeFallbackId(options: readonly MobilePlanOption[]): string {
  const freeOpt = options.find((o) => o.cost.kind === "free" && !o.cost.requiresSpendConsent);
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
  ascTeams?: Array<{ id: string; name: string | null }>;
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
  const hasChatIosOverride = Boolean(facts.preferences.chatOverride.ios && facts.preferences.chatOverride.ios.trim());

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
    const fallbackOptionId = resolveFreeFallbackId(normalizedOptions);
    let chosen = draft.chosen ?? null;
    if (!chosen && draft.mode === "ask" && !finalFacts.surface.interactive) {
      chosen = {
        optionId: fallbackOptionId,
        source: "headless-fallback",
      };
    }

    const planId = computeMobilePlanId(intent, finalFacts);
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

  const onlineFreePeers = facts.fleet.peers.filter((p) => p.online && !p.isCloudMac);
  const wakeableCloudMacs = facts.fleet.peers.filter((p) => p.isCloudMac && (p.online || p.wakeable));
  const localReady = isLocalMacReady(facts.host.readiness);
  const capsCaveats = capabilityCaveats(facts.app);

  // 2. PREVIEW & TEST intents
  if (intent === "preview" || intent === "test") {
    const options: MobilePlanOption[] = [];
    const needsNativeBuild = intent === "test" || facts.app.stack !== "expo-go-compatible";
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
          needsResetChatOverride: hasChatIosOverride,
          target: { kind: "local" },
        }),
        prefWrite: { slot: "sim_target", value: "local-mac", label: name },
      });
    }

    for (const peer of onlineFreePeers) {
      const machineTarget = safePeerMachineTarget(peer);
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
          needsResetChatOverride: false,
          target: { kind: "peer", cli: peerCli, machineTarget, label: peer.name },
        }),
        prefWrite: { slot: "sim_target", value: `peer-mac:${peer.machineKey}`, label: peer.name },
      });
    }

    // Cloud iPhone eligibility:
    // - Must support the app's Apple platform (iPhone/iPad only — not watchOS/tvOS/visionOS/macOS-only!)
    // - NEVER offer takeover while a human holds the phone!
    // - Cloud XCTest (`intent === "test"`) is unsupported for Expo apps (`cloudPhoneService.ts` refuses them)
    //   and requires the phone's `tests` ability (`cloudSupportsTests !== false`).
    // - Expo Go preview needs Kind A `ok`; compiled preview / test needs Kind A `ok` AND Kind B `ok`!
    const isExpoApp = facts.app.stack === "expo-go-compatible" || facts.app.stack === "native-expo";
    const cloudTestBlockedByStackOrAbility = intent === "test" && (isExpoApp || input.cloudSupportsTests === false);
    const cloudIphoneEligible = platformFitsCloudIphone
      && !facts.cloudIphone.humanHoldActive
      && !cloudTestBlockedByStackOrAbility
      && facts.cloudIphone.available
      && facts.cloudIphone.kindA === "ok"
      && (!needsNativeBuild || facts.cloudIphone.kindB === "ok");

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
          needsResetChatOverride: false,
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
      const machineTarget = safePeerMachineTarget(cloudMac);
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
        caveats: capsCaveats,
        requires: [],
        steps: previewOrTestSteps({
          intent,
          app: facts.app,
          explicitSubpath,
          laneId,
          needsResetChatOverride: false,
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
      } else if (needsNativeBuild && facts.cloudIphone.kindB === "plan-refused") {
        code = "cloud_build_plan_required";
        message = `Building native iOS code in the cloud requires a paid ${BRAND.CLOUD_NAME} plan, and no ready Mac is online.`;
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

  // 3. MY-IPHONE intent (physical iPhone hook ready for Phase 5!)
  if (intent === "my-iphone") {
    const options: MobilePlanOption[] = [];
    const connectedDevices = facts.physicalIphone.devices.filter((d) => d.paired);

    if (localReady && connectedDevices.length > 0) {
      for (const dev of connectedDevices) {
        const isSaved = facts.physicalIphone.savedUdid === dev.udid;
        options.push({
          id: `physical-iphone:${dev.udid}`,
          label: `${dev.name} · Free`,
          subtitle: `Connected via ${dev.transport.toUpperCase()}${dev.osVersion ? ` · iOS ${dev.osVersion}` : ""}`,
          recommended: isSaved || options.length === 0,
          cost: { kind: "free", label: "Free", requiresSpendConsent: false },
          caveats: dev.developerModeEnabled === false ? ["Turn on Developer Mode on your iPhone first."] : capsCaveats,
          requires: dev.developerModeEnabled === false ? ["Enable Developer Mode on iPhone"] : [],
          steps: [{
            label: `Install and run on ${dev.name}`,
            argv: ["daex", "apple", "launch", "--device", dev.udid, ...laneFlags(laneId), ...nativeProjectRootFlags(facts.app.root, explicitSubpath), "--text"],
          }],
          prefWrite: { slot: "physical_iphone_udid", value: dev.udid, label: dev.name },
        });
      }

      const savedMatch = facts.physicalIphone.savedUdid
        ? options.find((o) => o.id === `physical-iphone:${facts.physicalIphone.savedUdid}`)
        : null;
      if (savedMatch || options.length === 1) {
        const picked = savedMatch ?? options[0]!;
        return finalize({
          mode: "auto",
          why: `Installing directly on ${picked.label.split(" · ")[0]} (free).`,
          options: [picked, ...options.filter((o) => o.id !== picked.id)].map((o, i) => ({ ...o, recommended: i === 0 })),
          chosen: { optionId: picked.id, source: savedMatch ? "saved-pref" : "auto" },
          rememberSlot: "physical_iphone_udid",
          supportsSpendConsent: false,
        });
      }

      return finalize({
        mode: "ask",
        why: "Choose which connected iPhone to install on.",
        options,
        rememberSlot: "physical_iphone_udid",
        supportsSpendConsent: false,
      });
    }

    // No physical iPhone connected locally -> offer TestFlight delivery or simulator preview
    if (facts.asc.connected && !facts.asc.offHere) {
      const canBuildFree = localReady || onlineFreePeers.length > 0;
      const canBuildCloud = facts.cloudIphone.kindB === "ok";
      if (canBuildFree || canBuildCloud) {
        options.push({
          id: "testflight-my-iphone",
          label: canBuildFree ? "Send to my iPhone via TestFlight · Free" : `Send via TestFlight (${BRAND.CLOUD_NAME}) · Included on plan`,
          subtitle: "Builds and uploads to TestFlight so you can install on your iPhone anywhere",
          recommended: true,
          cost: { kind: "free", label: "Free", requiresSpendConsent: false },
          caveats: ["Internal TestFlight builds are ready in ~5–15 minutes after upload."],
          requires: [],
          steps: canBuildFree
            ? [{ label: "Plan TestFlight upload", argv: ["daex", "apple", "plan", "ship", ...laneFlags(laneId), ...pathFlags(explicitSubpath), "--ask"] }]
            : [{ label: "Upload signed build via DAEX Cloud", argv: ["daex", "apple", "release", "--machine", "cloud", ...laneFlags(laneId), ...pathFlags(explicitSubpath), "--text"] }],
          prefWrite: { slot: "phone_delivery", value: "testflight", label: "TestFlight" },
        });
      }
    }

    if (localReady || onlineFreePeers.length > 0) {
      const simName = localReady ? (facts.host.machineName || "this Mac") : onlineFreePeers[0]!.name;
      options.push({
        id: "fallback-simulator",
        label: `Preview on Simulator (${simName}) · Free`,
        subtitle: "Instant preview while no physical iPhone is plugged in",
        recommended: options.length === 0,
        cost: { kind: "free", label: "Free", requiresSpendConsent: false },
        caveats: [],
        requires: [],
        steps: [{ label: "Preview on simulator", argv: ["daex", "apple", "plan", "preview", ...laneFlags(laneId), ...pathFlags(explicitSubpath), "--ask"] }],
        prefWrite: { slot: "phone_delivery", value: "simulator", label: `Simulator (${simName})` },
      });
    }

    if (options.length === 0) {
      return finalize({
        mode: "block",
        why: "No physical iPhone is connected and App Store Connect isn't connected yet.",
        options: [],
        rememberSlot: "phone_delivery",
        supportsSpendConsent: false,
        block: {
          code: "no_physical_iphone",
          message: "Plug your iPhone into a Mac with Xcode, or connect App Store Connect to install via TestFlight.",
          nextSteps: [
            "Connect an iPhone via USB to a Mac on your DAEX network, or",
            "Run `daex integrations connect appstore --reason \"Install on my iPhone via TestFlight\"`.",
          ],
        },
      });
    }

    return finalize({
      mode: "ask",
      why: "No iPhone is plugged into this Mac right now — how would you like to run it?",
      options,
      rememberSlot: "phone_delivery",
      supportsSpendConsent: false,
    });
  }

  // 4. SHARE intent (explicitly NO PR relaunch links — strictly TestFlight or static `daex proof`!)
  if (intent === "share") {
    const lFlags = laneFlags(laneId);
    const options: MobilePlanOption[] = [];
    const canShipTestFlight = facts.asc.connected && !facts.asc.offHere && (localReady || onlineFreePeers.length > 0 || facts.cloudIphone.kindB === "ok");

    if (canShipTestFlight) {
      options.push({
        id: "share-testflight",
        label: "Share via TestFlight · Free",
        subtitle: "Upload a build so teammates can install it on their iPhones",
        recommended: true,
        cost: { kind: "free", label: "Free", requiresSpendConsent: false },
        caveats: [
          "Internal testers get builds in ~5–15 minutes; first build of a version for external groups needs Beta App Review (~24 hours).",
        ],
        requires: [],
        steps: [{ label: "Plan TestFlight upload", argv: ["daex", "apple", "plan", "ship", ...lFlags, ...pathFlags(explicitSubpath), "--ask"] }],
        prefWrite: { slot: "share_channel", value: "testflight", label: "TestFlight" },
      });
    }

    // Route static proof through an explicit checked capture target so a stale `ios@cloud`
    // chat override on Windows/Linux can NEVER spend Cloud iPhone credits under a "Free" label!
    const topFreePeer = onlineFreePeers[0] ?? null;
    const cloudProofEligible = !localReady
      && !topFreePeer
      && cloudIphoneSupportsAppPlatform(facts.app)
      && !facts.cloudIphone.humanHoldActive
      && facts.cloudIphone.available
      && facts.cloudIphone.kindA === "ok";

    if (localReady) {
      const resetForStaticProof: MobilePlanOption["steps"] = hasChatIosOverride
        ? [{ label: "Reset this chat's simulator target to this Mac", argv: ["daex", "devices", "use", "ios@here"] }]
        : [];
      options.push({
        id: "share-static-proof",
        label: "Capture static screenshots & video proof · Free",
        subtitle: "Attach visual proof from this Mac via `daex proof` for PRs and reviews",
        recommended: options.length === 0,
        cost: { kind: "free", label: "Free", requiresSpendConsent: false },
        caveats: [],
        requires: [],
        steps: [
          ...resetForStaticProof,
          { label: "Capture screenshot proof", argv: ["daex", "apple", "screenshot", ...lFlags, "--text"] },
          { label: "Check attached proof", argv: ["daex", "proof", "list", "--text"] },
        ],
        prefWrite: { slot: "share_channel", value: "static-proof", label: "Static proof" },
      });
    } else if (topFreePeer) {
      const peerTarget = safePeerMachineTarget(topFreePeer);
      options.push({
        id: "share-static-proof",
        label: `Capture static proof on ${topFreePeer.name} · Free`,
        subtitle: "Attach visual proof via `daex proof` for PRs and reviews",
        recommended: options.length === 0,
        cost: { kind: "free", label: "Free", requiresSpendConsent: false },
        caveats: [],
        requires: [],
        steps: [
          { label: `Capture screenshot proof on ${topFreePeer.name}`, argv: [...peerCli, "apple", "screenshot", "--machine", peerTarget, "--text"] },
          { label: "Check attached proof", argv: ["daex", "proof", "list", "--text"] },
        ],
        prefWrite: { slot: "share_channel", value: "static-proof", label: "Static proof" },
      });
    } else if (cloudProofEligible) {
      options.push({
        id: "share-static-proof-cloud",
        label: `Capture static proof on ${BRAND.CLOUD_NAME} iPhone · Uses credits`,
        subtitle: cloudIphoneSubtitle(facts.cloudIphone),
        recommended: options.length === 0,
        cost: {
          kind: "credits",
          label: facts.cloudIphone.rateLabel ?? "Uses credits",
          ratePerMin: facts.cloudIphone.ratePerMin,
          requiresSpendConsent: true,
        },
        caveats: [],
        requires: [],
        steps: [
          { label: `Capture screenshot proof on ${BRAND.CLOUD_NAME} iPhone`, argv: ["daex", "apple", "screenshot", "--machine", "cloud", ...lFlags, "--text"] },
          { label: "Check attached proof", argv: ["daex", "proof", "list", "--text"] },
        ],
        prefWrite: {
          slot: "share_channel",
          value: "static-proof-cloud",
          label: `${BRAND.CLOUD_NAME} iPhone static proof`,
          spendResource: "cloud_iphone",
        },
      });
    }

    if (options.length === 0) {
      return finalize({
        mode: "block",
        why: "No Mac or available Cloud iPhone can capture iOS proof right now, and App Store Connect isn't ready for TestFlight.",
        options: [],
        rememberSlot: "share_channel",
        supportsSpendConsent: false,
        block: {
          code: "no_capture_target",
          message: "Connect a Mac with Xcode, add Cloud credits, or attach an existing screenshot file with `daex proof attach <file>`.",
          nextSteps: [
            "Bring a paired Mac online, or",
            "Attach an existing capture with `daex proof attach <file>`.",
          ],
        },
      });
    }

    const anyShareOptionPaid = options.some((o) => o.cost.requiresSpendConsent);
    const savedShare = facts.preferences.resolved.share_channel;
    if (savedShare) {
      const matched = findMatchingOption(options, savedShare.value);
      if (matched) {
        const consented = !matched.cost.requiresSpendConsent || spendConsentAllowsOption(matched, facts.spendConsent);
        if (consented) {
          return finalize({
            mode: "auto",
            why: `Using your saved share option: ${matched.label.split(" · ")[0]}.`,
            options: [matched, ...options.filter((o) => o.id !== matched.id)].map((o, i) => ({ ...o, recommended: i === 0 })),
            chosen: { optionId: matched.id, source: "saved-pref" },
            rememberSlot: "share_channel",
            supportsSpendConsent: anyShareOptionPaid,
          });
        }
        return finalize({
          mode: "ask",
          why: `Capturing proof on ${BRAND.CLOUD_NAME} iPhone uses credits — confirm before starting it.`,
          options: [matched, ...options.filter((o) => o.id !== matched.id)].map((o, i) => ({ ...o, recommended: i === 0 })),
          rememberSlot: "share_channel",
          supportsSpendConsent: true,
        });
      }
    }

    if (options.length === 1) {
      const only = options[0]!;
      if (!only.cost.requiresSpendConsent || spendConsentAllowsOption(only, facts.spendConsent)) {
        return finalize({
          mode: "auto",
          why: only.cost.requiresSpendConsent
            ? `Capturing static proof on ${BRAND.CLOUD_NAME} iPhone using your saved spend cap.`
            : "Capturing static screenshot & video proof via `daex proof` (free).",
          options,
          chosen: { optionId: only.id, source: "auto" },
          rememberSlot: "share_channel",
          supportsSpendConsent: anyShareOptionPaid,
        });
      }
      return finalize({
        mode: "ask",
        why: `No free Mac is available — capturing iOS proof on ${BRAND.CLOUD_NAME} iPhone uses credits.`,
        options,
        rememberSlot: "share_channel",
        supportsSpendConsent: true,
      });
    }

    return finalize({
      mode: "ask",
      why: "How would you like to share this build?",
      options,
      rememberSlot: "share_channel",
      supportsSpendConsent: anyShareOptionPaid,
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

  const savedTeam = facts.preferences.resolved.apple_team_id;
  if (facts.asc.multiTeamUnbound && !savedTeam && (input.ascTeams?.length ?? 0) > 1) {
    const teamOptions: MobilePlanOption[] = (input.ascTeams ?? []).map((team, idx) => ({
      id: `apple-team:${team.id}`,
      label: `${team.name || team.id} · Free`,
      subtitle: `Bind this project to Apple team ${team.id}`,
      recommended: team.id === facts.asc.defaultTeamId || idx === 0,
      cost: { kind: "free", label: "Free", requiresSpendConsent: false },
      caveats: [],
      requires: [],
      steps: [{
        label: `Verify team ${team.name || team.id} with daex asc`,
        argv: ["daex", "asc", "--team", team.id, "apps", "list", "--output", "table"],
      }],
      prefWrite: { slot: "apple_team_id", value: team.id, label: team.name || team.id },
    }));
    return finalize({
      mode: "ask",
      why: "You have multiple App Store Connect teams — choose which team owns this app.",
      options: teamOptions,
      rememberSlot: "apple_team_id",
      supportsSpendConsent: false,
    });
  }

  const shipCaveats = [...capsCaveats];
  if (facts.app.existingTooling.easJson) {
    shipCaveats.push("Found eas.json — DAEX ships directly with `daex asc` without requiring an EAS account.");
  }
  if (facts.app.existingTooling.matchfile) {
    shipCaveats.push("Found a Fastlane Matchfile in this repository.");
  }

  const shipOptions: MobilePlanOption[] = [];
  const shipLaneFlags = laneFlags(laneId);
  const shipPathFlags = pathFlags(explicitSubpath);
  const teamFlags = facts.asc.boundTeamId
    ? ["--team", facts.asc.boundTeamId]
    : savedTeam
      ? ["--team", savedTeam.value]
      : [];

  const macShipSteps = (machineTarget: string | null, displayName: string): MobilePlanOption["steps"] => {
    const machineFlags = machineTarget ? ["--machine", machineTarget] : shipLaneFlags;
    return [{
      label: machineTarget ? `Archive, sign, and upload to TestFlight on ${displayName}` : "Archive, sign, and upload to TestFlight on this Mac",
      argv: [...(machineTarget ? peerCli : ["daex"]), "apple", "release", ...machineFlags, ...shipPathFlags, ...teamFlags, "--text"],
    }];
  };

  if (localReady) {
    const name = facts.host.machineName || "This Mac";
    shipOptions.push({
      id: "release-local-mac",
      label: `Build & upload on ${name} · Free`,
      subtitle: "Uses this Mac and your connected App Store Connect key",
      recommended: true,
      cost: { kind: "free", label: "Free", requiresSpendConsent: false },
      caveats: shipCaveats,
      requires: [],
      steps: macShipSteps(null, name),
      prefWrite: { slot: "release_host", value: "release-local-mac", label: name },
    });
  }

  for (const peer of onlineFreePeers) {
    const peerTarget = safePeerMachineTarget(peer);
    shipOptions.push({
      id: `release-peer-mac:${peer.machineKey}`,
      label: `Build & upload on ${peer.name} · Free`,
      subtitle: peerSubtitle(peer),
      recommended: shipOptions.length === 0,
      cost: { kind: "free", label: "Free", requiresSpendConsent: false },
      caveats: shipCaveats,
      requires: [],
      steps: macShipSteps(peerTarget, peer.name),
      prefWrite: { slot: "release_host", value: `release-peer-mac:${peer.machineKey}`, label: peer.name },
    });
  }

  if (facts.cloudIphone.kindB === "ok" && cloudIphoneSupportsAppPlatform(facts.app)) {
    shipOptions.push({
      id: "release-cloud",
      label: `Build & upload in ${BRAND.CLOUD_NAME} · Included on plan`,
      subtitle: "Signs with your App Store Connect key and uploads straight to TestFlight",
      recommended: shipOptions.length === 0,
      cost: { kind: "free", label: "Included on plan", requiresSpendConsent: false },
      caveats: shipCaveats,
      requires: [],
      steps: [{
        label: `Upload signed build via ${BRAND.CLOUD_NAME}`,
        argv: ["daex", "apple", "release", "--machine", "cloud", ...shipLaneFlags, ...shipPathFlags, "--text"],
      }],
      prefWrite: { slot: "release_host", value: "release-cloud", label: `${BRAND.CLOUD_NAME} release builder` },
    });
  }

  if (shipOptions.length === 0) {
    const code = facts.cloudIphone.kindB === "plan-refused" ? "cloud_release_plan_required" : "no_release_host";
    const message = facts.cloudIphone.kindB === "plan-refused"
      ? `Shipping without a Mac requires a paid ${BRAND.CLOUD_NAME} plan, and no ready Mac is online.`
      : "No ready Mac or cloud release builder is available to archive and upload this app.";
    return finalize({
      mode: "block",
      why: message,
      options: [],
      rememberSlot: "release_host",
      supportsSpendConsent: false,
      block: {
        code,
        message,
        nextSteps: [
          "Bring a Mac with Xcode online on your DAEX network, or",
          `Upgrade to a paid ${BRAND.CLOUD_NAME} plan for cloud TestFlight builds.`,
        ],
      },
    });
  }

  const savedRelease = facts.preferences.resolved.release_host;
  if (savedRelease) {
    const matched = findMatchingOption(shipOptions, savedRelease.value);
    if (matched) {
      return finalize({
        mode: "auto",
        why: `Using your saved release host: ${matched.label.split(" · ")[0]}.`,
        options: [matched, ...shipOptions.filter((o) => o.id !== matched.id)].map((o, i) => ({ ...o, recommended: i === 0 })),
        chosen: { optionId: matched.id, source: "saved-pref" },
        rememberSlot: "release_host",
        supportsSpendConsent: false,
      });
    }
  }

  if (shipOptions.length === 1) {
    return finalize({
      mode: "auto",
      why: `${shipOptions[0]!.label.split(" · ")[0]}.`,
      options: shipOptions,
      chosen: { optionId: shipOptions[0]!.id, source: "auto" },
      rememberSlot: "release_host",
      supportsSpendConsent: false,
    });
  }

  return finalize({
    mode: "ask",
    why: "Choose where to build and upload this release.",
    options: shipOptions,
    rememberSlot: "release_host",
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
    : plan.options.every((o) => o.id.startsWith("apple-team:"))
      ? "Which Apple Developer team owns this app?"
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
      subtitle: opt.subtitle,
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

type CachedValue<T> = {
  value: T;
  fetchedAtMs: number;
  inFlight: Promise<T> | null;
};

type TargetedMobilePlan = MobilePlan & {
  target: { machine: string; laneId: string | null; projectRoot: string; appRoot: string | null };
};

const inFlightPlanAsks = new Map<string, Promise<TargetedMobilePlan>>();

export function createApplePlanResolver(deps: ApplePlanResolverDeps) {
  const now = deps.now ?? (() => new Date());
  const freshMs = deps.snapshotFreshMs ?? DEFAULT_SNAPSHOT_FRESH_MS;
  const maxStaleMs = deps.snapshotMaxStaleMs ?? DEFAULT_SNAPSHOT_MAX_STALE_MS;

  let fleetCache: CachedValue<RawPeerMacFact[]> | null = null;
  // Key Cloud iPhone snapshots by (chatSessionId, laneId) so per-chat `busyByOther`
  // and `humanHoldActive` never bleed across concurrent chats.
  const cloudCacheByScope = new Map<string, CachedValue<RawCloudIphoneFact>>();
  const MAX_CLOUD_CACHE_SCOPES = 32;
  const setCloudCache = (scopeKey: string, next: CachedValue<RawCloudIphoneFact>) => {
    cloudCacheByScope.set(scopeKey, next);
    if (cloudCacheByScope.size > MAX_CLOUD_CACHE_SCOPES) {
      const oldest = cloudCacheByScope.keys().next().value;
      if (oldest !== undefined) cloudCacheByScope.delete(oldest);
    }
  };

  const readCached = async <T>(
    getCache: () => CachedValue<T> | null,
    setCache: (next: CachedValue<T>) => void,
    loader: () => Promise<T>,
    fallback: T,
  ): Promise<{ value: T; ageMs: number; stale: boolean }> => {
    const nowMs = now().getTime();
    const existing = getCache();
    if (existing) {
      const ageMs = Math.max(0, nowMs - existing.fetchedAtMs);
      if (ageMs <= freshMs) {
        return { value: existing.value, ageMs, stale: false };
      }
      if (ageMs <= maxStaleMs) {
        // Return cached snapshot immediately with honest ageMs and refresh in the background!
        if (!existing.inFlight) {
          const refresh = loader()
            .then((fresh) => {
              setCache({ value: fresh, fetchedAtMs: now().getTime(), inFlight: null });
              return fresh;
            })
            .catch(() => {
              existing.inFlight = null;
              return existing.value;
            });
          existing.inFlight = refresh;
        }
        return { value: existing.value, ageMs, stale: true };
      }
    }

    try {
      const value = await loader();
      setCache({ value, fetchedAtMs: now().getTime(), inFlight: null });
      return { value, ageMs: 0, stale: false };
    } catch {
      if (existing) {
        return { value: existing.value, ageMs: Math.max(0, now().getTime() - existing.fetchedAtMs), stale: true };
      }
      return { value: fallback, ageMs: 0, stale: true };
    }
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

  const plan = async (rawArgs: ApplePlanRequestArgs & { cwd?: string; projectRoot?: string }): Promise<TargetedMobilePlan> => {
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
    // Resolve the selected lane first. Even an explicit root must stay in it.
    const workspace = await applePlanWorkspace(deps, laneId);
    const effectiveRoot = appleWorkspacePath(workspace, ".");
    const base = rawArgs.projectRoot != null ? appleWorkspacePath(workspace, rawArgs.projectRoot) : effectiveRoot;
    const cwd = !rawArgs.path && !rawArgs.projectRoot && rawArgs.cwd != null
      ? appleWorkspacePath(workspace, rawArgs.cwd) : null;
    const discoveryRoot = cwd ?? base;
    const requested = rawArgs.path ?? (rawArgs.projectRoot || discoveryRoot !== effectiveRoot
      ? null : prefState.resolved.target_app?.value) ?? null;
    // A cwd is a discovery hint, not an explicit app. Scan its children
    // (e.g. apps/) and, from a source folder, find the nearest enclosing app.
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
    // Keep generated steps portable to peers and scoped to the same checkout.
    const relative = (dir: string) => path.relative(effectiveRoot, dir).split(path.sep).join("/") || ".";
    const explicitSubpath = appFact.stack !== "monorepo-multi-target" && appFact.root && (requested || appFact.root !== effectiveRoot)
      ? relative(appFact.root) : null;
    if (discoveryRoot !== effectiveRoot) {
      for (const candidate of appFact.candidateTargets) candidate.path = relative(path.join(discoveryRoot, candidate.path));
    }

    // 3. Gather remaining live facts in parallel (cached fleet/credit snapshots, NEVER wakes sleeping boxes)
    const [hostRaw, fleetSnap, cloudSnap, ascRaw, physicalDevices] = await Promise.all([
      (deps.probeHost
        ? deps.probeHost({ laneId, minXcodeVersion: appFact.minXcodeVersion })
        : defaultProbeHost({ minXcodeVersion: appFact.minXcodeVersion })
      ).catch((): RawHostProbeResult => ({
        platform: process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "win32" : "linux",
        readiness: process.platform === "win32" ? "windows" : process.platform === "linux" ? "linux" : "xcode-select->CLT",
        detail: "Host readiness check failed.",
      })),
      readCached(
        () => fleetCache,
        (next) => { fleetCache = next; },
        async () => (deps.probeFleet ? await deps.probeFleet({ laneId, projectRoot: effectiveRoot }) : []),
        [],
      ),
      readCached(
        () => cloudCacheByScope.get(`${chatSessionId ?? ""}\u0000${laneId ?? ""}`) ?? null,
        (next) => { setCloudCache(`${chatSessionId ?? ""}\u0000${laneId ?? ""}`, next); },
        async () => (deps.probeCloudIphone ? await deps.probeCloudIphone({ chatSessionId, laneId }) : defaultCloudFact),
        defaultCloudFact,
      ),
      (deps.probeAsc
        ? deps.probeAsc({ projectId: deps.projectId, projectRoot: effectiveRoot })
        : Promise.resolve<RawAscFact>({ connected: false })
      ).catch((): RawAscFact => ({ connected: false })),
      (deps.probePhysicalIphones
        ? deps.probePhysicalIphones()
        : Promise.resolve<ApplePlanPhysicalIphone[]>([])
      ).catch((): ApplePlanPhysicalIphone[] => []),
    ]);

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
        available: physicalDevices.some((d) => d.paired),
        devices: physicalDevices,
        savedUdid: prefState.resolved.physical_iphone_udid?.value ?? null,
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
      ascTeams: ascRaw.teams,
      now: now(),
    });

    const resolved: TargetedMobilePlan = {
      ...planResult,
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
                  recommended: true,
                },
                { label: "Just this once", value: "once" },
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
            if (liveCloud && !liveCloud.available) {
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
          chosen: { optionId: resolved.fallbackOptionId, source: "headless-fallback", declined: true },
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
    fleetCache = null;
    cloudCacheByScope.clear();
  };

  return {
    plan,
    invalidateCache,
    prefs: deps.prefs,
  };
}

export type ApplePlanResolver = ReturnType<typeof createApplePlanResolver>;
