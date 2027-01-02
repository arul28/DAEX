/**
 * The ADE Cloud iPhone as a brain drives it: `daex apple …` on a chat whose
 * iPhone is `ios@cloud`, from any machine (Windows, Linux, a Mac, an ADE
 * Cloud computer).
 *
 * ADE's server starts the phone and picks who runs it (NoMac or Revyl,
 * `phones.ts`); the provider's key never leaves the server. This service owns
 * what every provider shares: the account's one phone, waiting for it, the
 * chat's start and end lines, argument checks, packing the lane's code or an
 * app built elsewhere, screenshots and recordings saved here and filed to the
 * proof drawer. A driver drives the phone itself, in the same words for both
 * (`cloudPhoneDriver.ts`): NoMac's with a token for that phone only
 * (`cloudPhoneNomacDriver.ts`), Revyl's through the server
 * (`cloudPhoneRevylDriver.ts`). A phone keeps the driver it started with.
 *
 * One phone per account: every chat on this brain that chose `ios@cloud`
 * drives the same phone, as every lane of an account shares its plan's
 * minutes. See docs/features/apple-device/ade-cloud-iphone.md.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import dns from "node:dns";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  CLOUD_PHONE_ABILITIES,
  CLOUD_PHONE_ABILITY_WORDS,
  CLOUD_PHONE_DEFAULT_SLOT,
  CLOUD_PHONE_PROVIDER_ABILITIES,
  CLOUD_PHONE_PROVIDER_BUILD_LACKS,
  CLOUD_RELEASE_ARGS,
  cloudPhoneAbilitiesOf,
  cloudPhoneLacks,
  isCloudPhoneAbility,
  cloudPhoneDevClientScheme,
  normalizeCloudPhoneSlot,
  type CloudPhoneAbility,
  type CloudPhoneArtifact,
  type CloudPhoneBuildNeed,
  type CloudPhoneDevice,
  type CloudPhoneExtendResponse,
  type CloudPhoneMinutes,
  type CloudPhoneProvider,
  type CloudPhoneStart,
  type CloudPhoneSummary,
  type CloudPhoneToolchain,
  type CloudPhoneView,
} from "../../../../../account-directory/src/cloud/contract";
import type { CloudProvider } from "./cloudProvider";
import { CloudProviderError } from "./cloudProvider";
import {
  CLOUD_PHONE_AGENT_ACTIONS,
  CLOUD_PHONE_EXTENDED_MAX_MINUTES,
  CLOUD_PHONE_EXTEND_INCREMENT_MAX_MINUTES,
  CLOUD_PHONE_IDLE_SECONDS,
  CLOUD_PHONE_PROVIDER_IDLE_SECONDS,
  CLOUD_PHONE_CONTROL_ACTIONS,
  CLOUD_PHONE_DEVICES,
  CLOUD_PHONE_FOLDS,
  CLOUD_PHONE_MAX_MINUTES,
  CLOUD_PHONE_MODELS,
  CLOUD_PHONE_STATE_ACTIONS,
  CLOUD_PHONE_STATE_NAME,
  cloudPhoneActionAbility,
  cloudPhoneControlAbility,
  cloudPhoneIdleMinutesOf,
  isCloudPhoneDevice,
  type CloudPhoneStatusView, CLOUD_BUILD_CONFIGURATION, CLOUD_XCODE_VERSION } from "../../../shared/cloudPhone";
import type { ComputerUseArtifactIngestionRequest } from "../../../shared/types";
import { readArtifactId } from "../ios/recording/simRecordingService";
import { pngLooksBlank } from "./cloudPhoneBlankFrame";
import {
  DEVICE_BUILD,
  appDigest,
  bundleIdOfApp,
  cloudPhoneCacheKey,
  cloudPhoneCanonicalRepoName,
  cloudPhoneProjectName,
  detectCleanGitRemote,
  outputTarget,
  packApp,
  packAppZip,
  planProject,
  prepareNomacDeltaSync,
  type PackedProject,
  type PlannedProject,
  type PreparedProject,
  type ProjectFiles,
  type ScopedSync,
  type UploadScopeName,
  supportedPlatformOf,
  writeOutput,
} from "./cloudPhonePack";
import {
  cloudPhoneCallerChat,
  cloudPhoneEndLine,
  cloudPhoneEndWords,
  cloudPhoneStartLine,
  type CloudPhoneRun,
  type CloudPhoneRunEnd,
} from "./cloudPhoneRun";
import {
  BUILD_JOB_ID,
  CloudPhoneError,
  CloudPhoneGoneError,
  STOREKIT_RESERVED_PATTERN,
  STOREKIT_UUID_PATTERN,
  isStorekitReservedOrUuid,
  joinAnswers,
  readVerifiedStoreKitFile,
  removePackedFile,
  sleep,
  textAnswer,
  type CloudPhoneBuilt,
  type CloudPhoneDriver,
  type CloudPhoneHeld as Held,
  type CloudPhoneApp,
  type CloudPhoneNomacPrefetch,
  type CloudPhonePacked,
  type CloudPhoneRead,
  type CloudPhoneRunInput,
  type CloudPhoneToolAnswer,
  type VerifiedStoreKitFile,
} from "./cloudPhoneDriver";
import { createNomacDriver, nomacConfigurationRefusal } from "./cloudPhoneNomacDriver";
import { findElement, parseScreenText, readTarget, stepWords } from "./cloudPhoneScreenText";
import type { CloudPhoneBuildProgress, CloudPhoneRunnerProgress, CloudPhoneRunnerRun } from "./cloudPhoneDriver";
import { CloudPhoneNomacTunnel, type CloudPhoneTunnel } from "./cloudPhoneNomacTunnel";
import { CloudPhoneRevylTunnel } from "./cloudPhoneRevylTunnel";
import { createPhoneArtifacts } from "./cloudPhoneArtifacts";
import { createCloudExpoPreview, type CloudDevClientBuild, type CloudExpoGo, type CloudExpoPreviewArgs } from "../expo/cloudExpoPreview";
import { expoNativeFingerprint } from "../expo/expoNativeFingerprint";
import { EXPO_DYNAMIC_CONFIG_FILES } from "../expo/expoProjectDetect";
import { EXPO_GO_IOS_BUNDLE_ID, ensureExpoGoIosApp } from "../expo/expoGoCache";
import { createDemoEngineSet, type DemoEngineSet } from "../demoVideo/demoEngines";
import type { Logger } from "../logging/logger";
import { DemoRecordingUnusableError, demoLengths, produceDemoVideo } from "../demoVideo/demoRenderService";
import { demoRecordingKey, demoTrackRegistry } from "../demoVideo/demoTrackRegistry";
import { demoProofSentence } from "../../../shared/demoVideo/demoProofText";
import type { DemoArtifactMetadata } from "../../../shared/demoVideo/demoContract";
import { createRevylDriver } from "./cloudPhoneRevylDriver";
import { isPathInside } from "../shared/pathCompare";
import { withDeadline, withTimeout } from "../shared/withTimeout";
import { iosBuildSetting, iphoneApplicationTargets, parseXcodeProject } from "../apple/xcodeProjectFile";
import { BRAND } from "../../../shared/brand";

export { CloudPhoneError, type CloudPhoneToolAnswer };

const BUNDLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

/** Strips JS/TS `//` and `/* *\/` comments while preserving string and template literals. */
function stripJsComments(source: string): string {
  let out = "";
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i += 1;
      }
      if (i < len) i += 2;
      continue;
    }
    if (ch === "\"" || ch === "'" || ch === "`") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < len) {
        const c = source[i]!;
        out += c;
        i += 1;
        if (c === "\\" && i < len) {
          out += source[i]!;
          i += 1;
          continue;
        }
        if (c === quote) break;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Extracts `bundleIdentifier` from a dynamic Expo config (`app.config.ts|js|mjs|cjs`) ONLY when
 * there is a single unambiguous plain literal property assignment after stripping comments,
 * rejecting dynamic/computed expressions (`process.env`, `??`, `||`, `?:`, `${`, `+`, etc.).
 */
function extractUnambiguousDynamicConfigBundleId(source: string, accept: (raw: unknown) => string | undefined): string | undefined {
  const stripped = stripJsComments(source);
  const propRe = /(?:^|[^\w$])(?:["']bundleIdentifier["']|bundleIdentifier)\s*:/gm;
  const occurrences = [...stripped.matchAll(propRe)];
  if (occurrences.length !== 1) return undefined;
  const occ = occurrences[0]!;
  const afterColon = stripped.slice(occ.index! + occ[0].length);
  // Inspect the property assignment slice up to the first property delimiter or line break.
  const assignmentEnd = afterColon.search(/[,}\r\n]/);
  const assignmentSlice = assignmentEnd >= 0 ? afterColon.slice(0, assignmentEnd) : afterColon;
  if (/\bprocess\.env\b|\?\?|\|\||\?:|\$\{|\+/.test(assignmentSlice)) return undefined;
  const literalMatch = /^[ \t\r\n]*(["'])([^"'\r\n]+)\1[ \t]*(?:[,}\r\n]|$)/.exec(afterColon);
  if (!literalMatch) return undefined;
  // Also guard against multi-line binary/ternary continuations on the following line (e.g. `"com.a"\n  + suffix`).
  const restAfterLiteral = afterColon.slice(literalMatch[0].length);
  const nextNonWs = restAfterLiteral.trimStart()[0];
  if (!literalMatch[0].includes(",") && !literalMatch[0].includes("}") && nextNonWs && "+?|&.[(".includes(nextNonWs)) {
    return undefined;
  }
  return accept(literalMatch[2]);
}

/**
 * Best-effort unambiguous local bundle ID detection for a project checkout, used only
 * to pre-attach `app_package` when starting a Revyl session. Strictly stays inside the
 * canonical project root without following symlinks/junctions, and declines ambiguous
 * multi-target/multi-configuration Xcode projects (e.g. Debug vs Beta) so verified
 * runner build metadata wins instead of a wrong local guess.
 */
export function detectProjectBundleId(root: string | undefined, sub?: string, configuration?: string): string | undefined {
  if (!root) return undefined;
  let realRoot: string;
  try {
    realRoot = (fs.realpathSync.native ?? fs.realpathSync)(path.resolve(root));
  } catch {
    return undefined;
  }
  const candidateDir = sub ? path.resolve(realRoot, sub) : realRoot;
  if (!isPathInside(candidateDir, realRoot)) return undefined;
  let dir: string;
  try {
    // Reject symlinked or escaping app subdirectories before reading any manifest.
    const rel = path.relative(realRoot, candidateDir);
    let cur = realRoot;
    for (const seg of rel.split(path.sep).filter(Boolean)) {
      cur = path.join(cur, seg);
      if (fs.lstatSync(cur).isSymbolicLink()) return undefined;
    }
    dir = (fs.realpathSync.native ?? fs.realpathSync)(candidateDir);
    if (!isPathInside(dir, realRoot)) return undefined;
  } catch {
    return undefined;
  }
  const accept = (raw: unknown): string | undefined => {
    if (typeof raw !== "string") return undefined;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.includes("$(") || trimmed.includes("${") || !trimmed.includes(".")) return undefined;
    return BUNDLE_ID_PATTERN.test(trimmed) ? trimmed : undefined;
  };
  const safeReadFile = (filePath: string, maxBytes: number): string | null => {
    try {
      const st = fs.lstatSync(filePath);
      if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
      const realFile = (fs.realpathSync.native ?? fs.realpathSync)(filePath);
      if (!isPathInside(realFile, realRoot)) return null;
      return fs.readFileSync(filePath, "utf8");
    } catch {
      return null;
    }
  };
  // Check dynamic Expo configs (`app.config.ts|js|mjs|cjs`): strip comments and accept ONLY a
  // single unambiguous plain literal `bundleIdentifier` property; decline dynamic/computed code.
  for (const dynamicConfig of EXPO_DYNAMIC_CONFIG_FILES) {
    const configPath = path.join(dir, dynamicConfig);
    let exists = false;
    try {
      fs.lstatSync(configPath);
      exists = true;
    } catch {
      // absent
    }
    if (!exists) continue;
    const source = safeReadFile(configPath, 512 * 1024);
    if (!source) return undefined;
    return extractUnambiguousDynamicConfigBundleId(source, accept);
  }
  for (const manifest of ["app.json", "app.config.json"]) {
    const raw = safeReadFile(path.join(dir, manifest), 512 * 1024);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as { expo?: { ios?: { bundleIdentifier?: unknown } }; ios?: { bundleIdentifier?: unknown } };
      const id = accept(parsed?.expo?.ios?.bundleIdentifier ?? parsed?.ios?.bundleIdentifier);
      if (id) return id;
    } catch {
      // ignore malformed manifest
    }
  }
  const pbxPaths: string[] = [];
  if (dir.endsWith(".xcodeproj")) {
    pbxPaths.push(path.join(dir, "project.pbxproj"));
  } else {
    for (const searchDir of [dir, path.join(dir, "ios")]) {
      try {
        const dirStat = fs.lstatSync(searchDir);
        if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
        const entries = fs.readdirSync(searchDir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isSymbolicLink() || !entry.isDirectory() || !entry.name.endsWith(".xcodeproj")) continue;
          pbxPaths.push(path.join(searchDir, entry.name, "project.pbxproj"));
        }
      } catch {
        continue;
      }
    }
  }
  const wantedConfig = configuration ?? "Debug";
  const appIds = new Set<string>();
  for (const pbx of pbxPaths) {
    const text = safeReadFile(pbx, 4 * 1024 * 1024);
    if (!text) continue;
    // Only the app's own targets, filtered by the requested configuration (defaulting to Debug).
    const project = parseXcodeProject(text);
    for (const target of project ? iphoneApplicationTargets(project) : []) {
      const matched = target.configurations.filter((config) => config.name === wantedConfig);
      const configs = matched.length ? matched : (!configuration ? target.configurations : []);
      for (const { settings } of configs) {
        const candidate = accept(iosBuildSetting(settings, "PRODUCT_BUNDLE_IDENTIFIER"));
        if (candidate) appIds.add(candidate);
      }
    }
    if (appIds.size > 1) return undefined;
  }
  return appIds.size === 1 ? [...appIds][0] : undefined;
}

export type CloudPhoneServiceDeps = {
  /** The account's ADE Cloud client, or null signed out. */
  provider: () => Promise<CloudProvider | null>;
  watchAccount?: (changed: (account: string | null) => void) => () => void;
  /** Why there is no client, in one sentence. */
  whyNoProvider: () => Promise<string | null>;
  logger?: { info?(event: string, meta?: Record<string, unknown>): void; warn?(event: string, meta?: Record<string, unknown>): void };
  fetch?: typeof fetch;
  /** One quiet line in a chat's transcript: a phone this chat's call started has started, or has stopped. */
  notifyChat?: (chatSessionId: string, message: string) => void;
  /** What turns a stopped recording into a demo (tests pass their own); the machine's engines otherwise. */
  demoEngines?: DemoEngineSet;
  /** Optional guard checked before quietly auto-extending a running session (e.g., suppress when a daily spend cap is active). */
  allowAutoExtend?: (phone: Held) => boolean | Promise<boolean>;
  /** Optional signal indicating whether the desktop user is actively focused/viewing (extends turn-end grace from 30s to 120s). */
  isUserActive?: () => boolean;
};

/**
 * The proof drawer of the project a call came from (its runtime's artifact
 * broker), given per call: one phone serves every project of the brain.
 */
export type CloudPhoneProofTarget = {
  ingest: (request: ComputerUseArtifactIngestionRequest) => unknown;
  projectRoot: string | null;
};

/** Who a capture belongs to in the proof drawer: the chat that asked, and its lane. */
type ProofOwners = { chatSessionId?: unknown; laneId?: unknown; caption?: unknown };


/** Phone ids whose start or end a chat was told, kept this many. */
const ANNOUNCED_LIMIT = 200;
const READY_WAIT_MS = 6 * 60_000;
/** A blank (all black) screenshot is taken again with ramped waits, up to this many tries in all. */
const BLANK_SCREENSHOT_WAIT_STEPS_MS = [400, 1_000] as const;
const BLANK_SCREENSHOT_TRIES = 3;
/** Boot readiness poll ramp: fast initial check, ramping to 1s. */
const WAIT_READY_POLL_STEPS_MS = [300, 500, 750, 1_000] as const;
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
/** A held phone read ready this recently is used without reading it again. */
const READY_TRUST_MS = 20_000;
/**
 * A start refused `phone_starting` (another machine's start in flight) is
 * asked again with ramped backoff, for this long: a slow cloud start runs for minutes.
 */
const START_BUSY_POLL_STEPS_MS = [500, 1_000, 1_500, 2_000] as const;
const START_BUSY_WAIT_MS = 5 * 60_000;

/** Xcode ships the Metal compiler as a separate download. The build hosts have it; one that lost it fails on any `.metal` file. */
const MISSING_METAL = /missing Metal Toolchain/i;
const METAL_SENTENCE = `The cloud iPhone's Xcode doesn't have Apple's Metal Toolchain, and this project compiles Metal shaders (a .metal file in the app or in one of its Swift packages), so this build failed. Try again later, or build it on a Mac and send the app with ${BRAND.CLI} apple install --app <path to the Simulator .app>.`;

/** Why a phone ended that makes a call cut short by it an answer (`stoppedDuringCall`): asked to stop, or out of time or credits. */
const STOPPED_REASONS: ReadonlySet<string> = new Set(["stopped", "time_limit", "spend_cap", "minutes_used"]);
/** How many recent phones the brain remembers in each of its per-phone sets. */
const RECENT_PHONES_LIMIT = 50;
/** A build configuration's name as a build may carry it: no spaces or shell characters. */

/**
 * Adaptive turn-end auto-stop grace when nobody took interactive controls:
 * 120s when the desktop/user is actively viewing or focused, 30s when unfocused/autonomous.
 */
const AGENT_TURN_END_STOP_UNFOCUSED_MS = 30_000;
const AGENT_TURN_END_STOP_FOCUSED_MS = 120_000;
const VIEWER_ACTIVITY_WINDOW_MS = 120_000;

/** A cloud phone's recording's key in the demo track registry. */
const cloudRecordingKey = (phoneId: string): string => demoRecordingKey("apple", `cloud:${phoneId}`);

/** Adds `id`, dropping the oldest past `limit`, so a long-lived brain's sets stay small. */
function addBounded(set: Set<string>, id: string, limit: number): void {
  set.add(id);
  if (set.size > limit) set.delete(set.values().next().value as string);
}

/** An open iPhone Duo's inner screen in points (closed, its outer screen is `CLOUD_PHONE_MODELS`'). */
const DUO_OPEN_POINTS = { width: 951, height: 669 };

/** A step that presses one point: `tap`, `double-tap` or `hold` with its element. */
const isTapStep = (step: string): boolean => /^\s*(tap|double-tap|hold)\s+\S/i.test(step);

/**
 * `wait "Hello v2" 5 exact`: wait for a label that is exactly this text. The providers' own wait matches part of a label, so a Fast Refresh
 * check passed on the old screen; DAEX polls the screen itself for it.
 */
function exactWaitStep(step: string): { label: string; seconds: number } | null {
  const words = stepWords(step.trim());
  const last = words.at(-1);
  if (words[0]?.word.toLowerCase() !== "wait" || words.length < 3 || last?.quoted || last?.word.toLowerCase() !== "exact") return null;
  const target = readTarget(words[1]!);
  if (target.by !== "label") return null;
  const seconds = words.length > 3 ? Number(words[2]!.word) : 10;
  return { label: target.label, seconds: Number.isFinite(seconds) ? Math.min(30, Math.max(0.5, seconds)) : 10 };
}

const EXACT_WAIT_POLL_MS = 700;

function exactWaitTimeout(wait: { label: string; seconds: number }, stopNotice: string | null = null): CloudPhoneToolAnswer {
  return { ...textAnswer(`Nothing on the screen is exactly ${JSON.stringify(wait.label.trim())} after ${wait.seconds} s.`, true), stopNotice };
}


/** What a command answers that found its own build or test run already under way (`joinSameWork`). */
const JOINED_WORK = "The same build was already running, so this command waited for it and started nothing new.";
/**
 * Controls that need a phone already up: a new one has none of the person's
 * apps to open, end, remove or act on, a save there would replace a good
 * saved state with an empty one, and a look at the saved states is no reason
 * to pay for one.
 */
const RUNNING_PHONE_CONTROLS: ReadonlySet<string> = new Set([
  "launch", "terminate", "uninstall", "push", "shake", "pinch", "save_state", "list_states", "delete_state",
]);
/** A failed build's answer, led by one sentence when its build host lacked the Metal Toolchain (its own words). */
function explainBuildFailure(answer: CloudPhoneToolAnswer): CloudPhoneToolAnswer {
  if (!answer.failed || !MISSING_METAL.test(answer.text)) return answer;
  return { ...answer, text: `${METAL_SENTENCE}\n\n${answer.text}` };
}

/** A build that worked is installed again for an unchanged source this long (the provider keeps its app longer), for this many projects. */
const LAST_BUILD_KEEP_MS = 12 * 60 * 60_000;
const LAST_BUILDS_LIMIT = 50;
/** Chats whose phones are kept for their minutes line, at most. */
const CHAT_PHONES_LIMIT = 200;

/** The driver whose builds run on build runners before any phone (Revyl's). */
type RunnerDriver = CloudPhoneDriver & Required<Pick<CloudPhoneDriver, "buildOnRunner" | "buildApp">>;
const isRunnerDriver = (driver: CloudPhoneDriver): driver is RunnerDriver => Boolean(driver.buildOnRunner && driver.buildApp);
/** One build `buildBeforePhone` runs on that driver: `nearlyDone`, `awake` and `slot` as `buildOnRunner` takes them. */
type RunnerBuild = (driver: RunnerDriver, account: string | null, nearlyDone: (() => void) | undefined, awake: Held | undefined, slot: string, run: CloudPhoneRunnerRun) => Promise<CloudPhoneBuilt | "phone_builds">;
/** An Expo app on a phone whose builds run Xcode alone (a tester's pick): it never builds there. */
const EXPO_NEEDS_RUNNER = `This cloud iPhone builds Xcode projects only, not an Expo app. Pick auto (${BRAND.CLI} cloud phone-provider auto), or build it on a Mac (npx expo run:ios, or eas build with "simulator": true) and send it with ${BRAND.CLI} apple install --app <path to the Simulator .app>.`;
/** Said for an Expo app's build while the account's running phone builds on itself and can't build Expo: only a new phone can. */
const EXPO_PHONE_CANT_BUILD = `This running cloud iPhone can't build Expo apps. Run ${BRAND.CLI} apple stop, then run the command again.`;
/** Said for a build-only check where this account's builds run on the phone itself. */
const BUILD_NEEDS_PHONE = `This account's cloud iPhone builds on the phone itself, so a build-only check would start the phone (5 credits a minute, 4 with ads). Run ${BRAND.CLI} apple launch to build and run it there, or build on a Mac.`;

/** The project's last build that worked, and when it stands in for a new one: the same source, or for a dev client the same native code. */
type BuildReuse = {
  key: string;
  fingerprint: string;
  /** `fingerprint` as it was before the pack, which may read newer files. */
  planned: string;
  native?: () => Promise<string | null>;
  /** A clean build: it takes no earlier build, and later ones take it. */
  fresh?: boolean;
};
/** One line for a failed build that started no phone: only the build's own seconds count. */
const NO_PHONE_SPENT = "No cloud iPhone was started for this build. Only the build's own time used credits.";

/** A failed build while this account's phone was already up: no phone was started, but that one still counts. */
const PHONE_STILL_UP = `No cloud iPhone was started for this build. The one already up keeps running and using credits: ${BRAND.CLI} apple stop while you fix the build.`;

/** One line for a failed build whose phone had started for its install: stopped at once. */
const EARLY_PHONE_STOPPED = "A cloud iPhone had started for the install as the build neared its end; it was stopped at once.";
/** A phone that a build goes on is touched this often while the build runs, so its idle stop doesn't come first. */
const BUILD_KEEP_AWAKE_MS = 60_000;
/** Looks for iOS's question before it opens a dev client's link, and the wait before each. It shows within a second or two. */
const OPEN_DIALOG_LOOKS = 3;
const OPEN_DIALOG_WAIT_MS = 700;
/** A phone started for a build that then failed is stopped once its start answers: waited for this long. */
const EARLY_STOP_WAIT_MS = 30_000;


/**
 * The held phone can't do what a command needs. Never swapped for another
 * (its app's state and minutes would go): the agent decides. A new phone
 * goes where the need can be done (the server's `routeForNeeds`), on every
 * plan.
 */
const lacksSentence = (ability: CloudPhoneAbility): string =>
  `This cloud iPhone can't ${CLOUD_PHONE_ABILITY_WORDS[ability]}. To get one that can: ${BRAND.CLI} apple stop, then ${BRAND.CLI} apple ${ability === "foldBook" ? "start --device iphone-duo" : "launch"} --machine cloud --needs ${ability} (${BRAND.CLI} apple status lists what a new phone can do).`;

/** A cloud iPhone's status without who runs it: agents and people see abilities, never a provider. */
const withoutProvider = (phone: CloudPhoneSummary | null): CloudPhoneStatusView["phone"] => {
  if (!phone) return null;
  const { provider: _provider, ...rest } = phone;
  return rest;
};



/** A live phone is read for the computer's keep-awake at most this often (its checks run once a minute). */
const KEEP_AWAKE_READ_MS = 50_000;

export type CloudPhoneStartApprovalSlot = {
  /** Called immediately after `phoneStart` completes on the server (before boot polling finishes). */
  started?: () => void;
  release: () => void;
  /** Optional daily spend-cap ceiling in minutes for a newly started session. */
  maxMinutes?: number;
  /** Optional authoritative daily spend cap (minutes/day UTC) enforced atomically on the server across machines. */
  dailyCapMinutes?: number;
};

export type CloudPhoneStartGate = ((args: {
  generation: number;
  /** Check again before showing a card after waiting for another caller. */
  check: () => void;
  device?: CloudPhoneDevice | null;
  slot?: string | null;
  /** The command only uses a phone already up: nobody is asked to approve a start. */
  attach?: boolean;
  /**
   * A simulator build on a build runner, before its phone: it uses credits like
   * a phone. One yes covers it and the phone the same command starts next.
   */
  build?: boolean;
}) => Promise<CloudPhoneStartApprovalSlot | null>) & {
  /** Only counts the daily spend cap: the command is no agent's, and nobody is asked. */
  capOnly?: true;
};

/** Minimum interval between automatic session extension attempts for a single phone. */
const AUTO_EXTEND_COOLDOWN_MS = 15 * 60_000;

/**
 * A Simulator `.app` on this machine as a driver takes it: packed (`.tar.gz`, `.zip`) and read
 * (`appDigest`) only when the driver asks, each once. `stillWanted` runs as each pack finishes, so a
 * call stopped while it packed goes no further (no upload, no install). `cleanup` removes every
 * archive it made, after a success, a failure or a pack still running, and never throws.
 */
export function createLazyCloudPhoneApp(
  appPath: string,
  options: {
    logger?: { warn?(event: string, meta?: Record<string, unknown>): void };
    /** Its Info.plist's id, when read: what a phone that unpacks the archive itself checks it installed. */
    bundleId?: string | null;
    stillWanted?: () => void;
    packAppImpl?: (appPath: string) => Promise<CloudPhonePacked>;
    packAppZipImpl?: (appPath: string) => Promise<CloudPhonePacked>;
    appDigestImpl?: (appPath: string) => Promise<string>;
  } = {},
): {
  app: CloudPhoneApp;
  resolvedDigest: () => Promise<string | null>;
  cleanup: () => Promise<void>;
} {
  const packAppFn = options.packAppImpl ?? packApp;
  const packAppZipFn = options.packAppZipImpl ?? packAppZip;
  const appDigestFn = options.appDigestImpl ?? appDigest;
  const archive: {
    packed?: Promise<CloudPhonePacked>;
    zipped?: Promise<CloudPhonePacked>;
    digest?: Promise<string | null>;
    packedDigest?: Promise<string | null>;
    packedTarDigest?: Promise<string | null>;
  } = {};
  // Every archive made, known here before `stillWanted` can refuse it.
  const made: string[] = [];
  const tracked = (packing: Promise<CloudPhonePacked>): Promise<CloudPhonePacked> => packing.then((packed) => {
    made.push(packed.file);
    options.stillWanted?.();
    return packed;
  });
  const readDigest = (): Promise<string | null> => appDigestFn(appPath).catch((error: unknown) => {
    options.logger?.warn?.("cloud_phone.app_digest_failed", { error: error instanceof Error ? error.message : String(error) });
    return null;
  });
  // The contents read as the pack finishes, not when a driver later asks: an app packed early (an install
  // packs before the phone starts) and rebuilt meanwhile never names its folder by the new contents.
  const pack = (): Promise<CloudPhonePacked> => {
    if (!archive.packed) {
      archive.packed = tracked(packAppFn(appPath));
      archive.packedTarDigest = archive.packed.then(readDigest, () => null);
    }
    return archive.packed;
  };
  const packZip = (): Promise<CloudPhonePacked> => (archive.zipped ??= tracked(packAppZipFn(appPath)));
  return {
    app: {
      pack,
      packZip,
      digest: () => (archive.digest ??= readDigest()),
      packedDigest: () => (archive.packedDigest ??= packZip().then(readDigest)),
      packedTarDigest: () => (pack(), archive.packedTarDigest!),
      bundleName: path.basename(appPath),
      bundleId: options.bundleId ?? null,
      ...(options.stillWanted ? { stillWanted: options.stillWanted } : {}),
    },
    resolvedDigest: async () =>
      (await archive.digest?.catch(() => null))
      ?? (await archive.packed?.catch(() => null))?.sha256
      ?? (await archive.zipped?.catch(() => null))?.sha256
      ?? null,
    cleanup: async () => {
      await Promise.allSettled([archive.packed, archive.zipped].filter((packing): packing is Promise<CloudPhonePacked> => packing !== undefined));
      for (const file of made.splice(0)) {
        await removePackedFile(file, options.logger, "cloud_phone.app_cleanup_failed");
      }
    },
  };
}

export function createCloudPhoneService(deps: CloudPhoneServiceDeps) {
  const fetcher = deps.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const heldBySlot = new Map<string, Held>();
  const liveRunBySlot = new Map<string, CloudPhoneRun<Held>>();
  type TunnelEntry = {
    slot: string;
    localPort: number;
    localHost: string;
    phone?: Held;
    relay?: CloudPhoneTunnel;
    started: Promise<Held>;
    onStop?: () => void;
  };
  const tunnelKey = (slot: string, localPort: number): string => `${slot}\0${localPort}`;
  const tunnels = new Map<string, TunnelEntry>();
  let closing = false;
  const phoneStopsBySlot = new Map<string, number>();
  const slotStopGen = new Map<string, number>();
  const slotAbortControllers = new Map<string, Set<AbortController>>();
  const abortSlotCommands = (slot?: string): void => {
    const reason = new CloudPhoneError("Stop cancelled this cloud iPhone command. Run it again to retry.", "phone_stopped");
    if (slot === undefined) {
      for (const set of slotAbortControllers.values()) {
        for (const ctrl of set) ctrl.abort(reason);
      }
      slotAbortControllers.clear();
      return;
    }
    const set = slotAbortControllers.get(slot);
    if (!set) return;
    slotAbortControllers.delete(slot);
    for (const ctrl of set) ctrl.abort(reason);
  };
  const isSlotStopping = (slot: string): boolean => (phoneStopsBySlot.get(slot) ?? 0) > 0;
  const recoveryExpired = () => new CloudPhoneError("The exact wait expired while reconnecting.", "tool_timeout");
  // Capture before the command's first wait. A Stop counts even when the server
  // has no phone yet. Preparation, approval and retries belong to that same command.
  const phoneCommand = (slot: string, attachBy?: number) => {
    const generation = slotStopGen.get(slot) ?? 0;
    const stopped = () => closing || isSlotStopping(slot) || (slotStopGen.get(slot) ?? 0) !== generation;
    const expired = () => attachBy !== undefined && Date.now() >= attachBy;
    const cancelled = () => stopped() || expired();
    const check = () => {
      if (stopped()) throw new CloudPhoneError("Stop cancelled this cloud iPhone command. Run it again to retry.", "phone_stopped");
      if (expired()) throw recoveryExpired();
    };
    check();
    let controller: AbortController | null = null;
    const release = () => {
      if (!controller) return;
      const current = slotAbortControllers.get(slot);
      if (current) {
        current.delete(controller);
        if (current.size === 0) slotAbortControllers.delete(slot);
      }
      controller = null;
    };
    return {
      slot,
      generation,
      attachBy,
      stopped,
      cancelled,
      check,
      get signal(): AbortSignal {
        if (!controller) {
          controller = new AbortController();
          if (stopped()) {
            controller.abort(new CloudPhoneError("Stop cancelled this cloud iPhone command. Run it again to retry.", "phone_stopped"));
          } else if (expired()) {
            controller.abort(recoveryExpired());
          } else {
            let set = slotAbortControllers.get(slot);
            if (!set) {
              set = new Set();
              slotAbortControllers.set(slot, set);
            }
            set.add(controller);
          }
        }
        return controller.signal;
      },
      release,
    };
  };
  type PhoneCommand = ReturnType<typeof phoneCommand>;
  const expoBySlot = new Map<string, ReturnType<typeof createCloudExpoPreview>>();
  const expoInstalledBySlot = new Map<string, { cacheKey: string; digest: string }>();
  /** The dev client build a preview put on the slot's phone, until anything else may have replaced it. No version while it installs. */
  const devClientBySlot = new Map<string, { version: string | null; bundleId: string | null }>();
  const expoLaunchQueueBySlot = new Map<string, Promise<unknown>>();

  const slotOf = (phone: Held): string => phone.slot ?? CLOUD_PHONE_DEFAULT_SLOT;
  const slotOpt = (slot: string): { slot?: string } => (slot === CLOUD_PHONE_DEFAULT_SLOT ? {} : { slot });
  const heldFor = (slot: string): Held | null => heldBySlot.get(slot) ?? null;
  const liveRunFor = (slot: string): CloudPhoneRun<Held> | null => liveRunBySlot.get(slot) ?? null;
  const resolveSlot = (args?: unknown): string => {
    const raw = args && typeof args === "object" && !Array.isArray(args) ? (args as { slot?: unknown }).slot : undefined;
    if (raw !== undefined && raw !== null && raw !== "") {
      const normalized = normalizeCloudPhoneSlot(raw);
      if (!normalized) throw new CloudPhoneError("slot must be 1 to 16 lowercase letters, digits, _ or -.", "bad_request");
      return normalized;
    }
    const envSlot = process.env.DAEX_CLOUD_PHONE_SLOT;
    if (envSlot && envSlot.trim()) {
      const normalized = normalizeCloudPhoneSlot(envSlot);
      if (!normalized) throw new CloudPhoneError("DAEX_CLOUD_PHONE_SLOT must be 1 to 16 lowercase letters, digits, _ or -.", "bad_request");
      return normalized;
    }
    return CLOUD_PHONE_DEFAULT_SLOT;
  };

  function stopTunnel(key: string, entry: TunnelEntry): void {
    if (tunnels.get(key) !== entry) return;
    tunnels.delete(key);
    entry.relay?.stop();
    entry.onStop?.();
  }

  function setHeld(slot: string, next: Held | null): void {
    const prev = heldBySlot.get(slot) ?? null;
    if (prev && (prev.phoneId !== next?.phoneId || prev.account !== next?.account)) {
      for (const [key, entry] of [...tunnels]) {
        if (entry.slot === slot && entry.phone) stopTunnel(key, entry);
      }
      expoInstalledBySlot.delete(slot);
      devClientBySlot.delete(slot);
      // Only cancel an existing turn-end timer when replacing with a DIFFERENT phone or account,
      // NOT when clearing `held` to `null` after a transient/uncertain `phoneState` miss (#31).
      if (next && (next.phoneId !== prev.phoneId || next.account !== prev.account)) {
        const pendingStop = turnEndStopsBySlot.get(slot);
        if (pendingStop && pendingStop.phoneId === prev.phoneId) {
          clearTimeout(pendingStop.timer);
          turnEndStopsBySlot.delete(slot);
        }
      }
    }
    if (next) heldBySlot.set(slot, next);
    else heldBySlot.delete(slot);
  }

  function clearHeldIfSame(phone: Held): void {
    const slot = slotOf(phone);
    const current = heldFor(slot);
    if (current?.phoneId === phone.phoneId && current.account === phone.account) setHeld(slot, null);
  }

  const tunnelStopped = () => new CloudPhoneError("The cloud iPhone tunnel stopped. Run the command again.", "phone_stopped");
  /** One change of a slot's apps by a preview at a time. `work` gets the held phone, and `check`, which throws once the preview or its phone is gone. */
  async function onPreviewPhone<T>(phone: Held, active: () => boolean, checkPort: () => Promise<void>, work: (driver: CloudPhoneDriver, current: Held, check: () => void) => Promise<T>): Promise<T> {
    const slot = slotOf(phone);
    const check = () => {
      const current = heldFor(slot);
      if (!active() || current?.phoneId !== phone.phoneId || current.account !== phone.account) throw tunnelStopped();
    };
    const priorQueue = expoLaunchQueueBySlot.get(slot) ?? Promise.resolve();
    const running = priorQueue.then(async () => {
      await currentAccount();
      await checkPort();
      check();
      const current = heldFor(slot)!;
      return work(driverOf(current), current, check);
    });
    const queued = running.catch(() => {});
    expoLaunchQueueBySlot.set(slot, queued);
    void queued.finally(() => {
      if (expoLaunchQueueBySlot.get(slot) === queued) expoLaunchQueueBySlot.delete(slot);
    });
    return running;
  }

  /** Puts Expo Go on the phone: the server's copy by its identity, or this machine's packed and uploaded. */
  async function putExpoGo(driver: CloudPhoneDriver, phone: Held, app: CloudExpoGo, check: () => void): Promise<boolean> {
    const slot = slotOf(phone);
    let cacheKey: string;
    if (app.from === "server") {
      cacheKey = JSON.stringify(["server", app.sdkMajor, app.clientVersion]);
    } else {
      const info = await fs.promises.stat(app.archivePath);
      cacheKey = JSON.stringify([app.appPath, info.size, info.mtimeMs]);
    }
    if (expoInstalledBySlot.get(slot)?.cacheKey === cacheKey) return true;
    check();
    expoInstalledBySlot.delete(slot);
    if (app.from === "server") {
      await artifacts.install(phone, { kind: "expo_go", sdkMajor: app.sdkMajor, clientVersion: app.clientVersion }, check);
      check();
      expoInstalledBySlot.set(slot, { cacheKey, digest: cacheKey });
      return false;
    }
    // Pack lazily in ONLY the format the active provider needs (`.tar.gz` for NoMac,
    // `.zip` for Revyl — or zero packing on a Revyl content-digest hit) and always clean up both.
    const lazy = createLazyCloudPhoneApp(app.appPath, { logger: deps.logger, bundleId: EXPO_GO_IOS_BUNDLE_ID, stillWanted: check });
    try {
      const installed = await driver.install(phone, { app: lazy.app });
      if (installed.answer.failed) throw new CloudPhoneError(installed.answer.text, "expo_install_failed");
      const digest = (await lazy.resolvedDigest()) ?? cacheKey;
      check();
      expoInstalledBySlot.set(slot, { cacheKey, digest });
      return false;
    } finally {
      await lazy.cleanup();
    }
  }

  const openExpoGo = (phone: Held, app: CloudExpoGo, url: string, active: () => boolean, checkPort: () => Promise<void>): Promise<{ installSkippedSameBuild: boolean }> =>
    onPreviewPhone(phone, active, checkPort, async (driver, current, check) => {
      const slot = slotOf(phone);
      const installSkippedSameBuild = await putExpoGo(driver, current, app, check);
      await currentAccount();
      await checkPort();
      check();
      const launched = await driver.control(heldFor(slot)!, {
        action: "launch",
        app: EXPO_GO_IOS_BUNDLE_ID,
        args: ["--initialUrl", url],
        skipSettle: true,
      }, { check });
      if (launched.failed) {
        expoInstalledBySlot.delete(slot);
        throw new CloudPhoneError(launched.text, "expo_launch_failed");
      }
      await checkPort();
      check();
      return { installSkippedSameBuild };
    });

  /** A build that is gone is forgotten here, so the next command builds. */
  function forgetBuild(version: string): CloudPhoneError {
    for (const [key, last] of [...lastBuilds]) if (last.version === version) lastBuilds.delete(key);
    return new CloudPhoneError("That build is no longer kept. Run the command again to build the app.", "build_not_found");
  }

  /**
   * Fallback when NoMac's server-side ZIP installer rejects a verified simulator
   * build with `IXUserPresentableErrorDomain` / `Info.plist missing` (observed
   * live on Release Expo `.app.zip` bundles containing `Frameworks/`): download
   * the build via `build.download_url`, safely unpack and repack as `.tar.gz`
   * (preserving symlinks & POSIX modes), and install via NoMac's `/sync/fetch`
   * tar path (`driver.install`). POSIX only; never logs any signed URL.
   */
  const NOMAC_ZIP_INSTALL_DEFECT = /Info\.plist missing|IXUserPresentableErrorDomain/i;
  const MAX_FALLBACK_ZIP_BYTES = 2 * 1024 ** 3;
  const MAX_FALLBACK_UNCOMPRESSED_BYTES = 4 * 1024 ** 3;
  const MAX_FALLBACK_ENTRIES = 50_000;
  const FALLBACK_UNZIP_TIMEOUT_MS = 2 * 60_000;
  const stripUrls = (text: string): string => text.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "(link removed)");

  const isPrivateOrReservedIp = (rawIp: string): boolean => {
    const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
    if (net.isIPv4(ip)) {
      const parts = ip.split(".").map(Number);
      const [a = 0, b = 0] = parts;
      return (
        a === 0
        || a === 10
        || a === 127
        || (a === 169 && b === 254)
        || (a === 172 && b >= 16 && b <= 31)
        || (a === 192 && b === 168)
        || (a === 100 && b >= 64 && b <= 127)
        || a >= 224
      );
    }
    if (net.isIPv6(ip)) {
      if (ip === "::" || ip === "::1") return true;
      const mappedV4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];
      if (mappedV4) return isPrivateOrReservedIp(mappedV4);
      const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip);
      if (mappedHex) {
        const hi = parseInt(mappedHex[1]!, 16);
        const lo = parseInt(mappedHex[2]!, 16);
        return isPrivateOrReservedIp(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
      }
      const firstHextet = parseInt(ip.split(":")[0] || "0", 16);
      if ((firstHextet & 0xfe00) === 0xfc00 || (firstHextet & 0xffc0) === 0xfe80 || (firstHextet & 0xff00) === 0xff00) {
        return true;
      }
    }
    return false;
  };

  const assertSafeArtifactUrl = async (rawUrl: string, noun = "artifact"): Promise<URL> => {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new CloudPhoneError(`The cloud build returned an invalid ${noun} download URL.`, "download_failed");
    }
    if (parsed.protocol !== "https:") {
      throw new CloudPhoneError(`Refusing to download ${noun} from a non-HTTPS URL.`, "download_failed");
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
      throw new CloudPhoneError(`Refusing to download ${noun} from a private or loopback host.`, "download_failed");
    }
    if (net.isIP(host)) {
      if (isPrivateOrReservedIp(host)) {
        throw new CloudPhoneError(`Refusing to download ${noun} from a private or loopback host.`, "download_failed");
      }
      return parsed;
    }
    if (!deps.fetch) {
      let records: dns.LookupAddress[];
      try {
        records = await dns.promises.lookup(host, { all: true, verbatim: true });
      } catch {
        throw new CloudPhoneError("Could not resolve artifact download host.", "download_failed");
      }
      if (records.length === 0 || records.some((entry) => isPrivateOrReservedIp(entry.address))) {
        throw new CloudPhoneError(`Refusing to download ${noun} from a host resolving to a private or loopback IP.`, "download_failed");
      }
    }
    return parsed;
  };

  const fetchSafeArtifact = async (rawUrl: string, options: { noun: string; signal: AbortSignal }): Promise<Response> => {
    let currentUrl = (await assertSafeArtifactUrl(rawUrl, options.noun)).toString();
    for (let hop = 0; hop <= 3; hop += 1) {
      const response = await fetcher(currentUrl, { redirect: "manual", signal: options.signal });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location || hop === 3) {
          throw new CloudPhoneError(`Downloading the built ${options.noun} failed (HTTP ${response.status} redirect).`, "download_failed");
        }
        currentUrl = (await assertSafeArtifactUrl(new URL(location, currentUrl).toString(), options.noun)).toString();
        continue;
      }
      return response;
    }
    throw new CloudPhoneError(`Downloading the built ${options.noun} failed (too many redirects).`, "download_failed");
  };

  const runUnzip = (args: string[], options: { stopSignal: AbortSignal; timeoutMs: number; maxStdoutBytes: number }): Promise<string> => {
    const { stopSignal, timeoutMs, maxStdoutBytes } = options;
    if (stopSignal.aborted) return Promise.reject(new CloudPhoneError("Unpacking was cancelled.", "phone_stopped"));
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combined = AbortSignal.any([stopSignal, timeoutSignal]);
    const abortReason = (): CloudPhoneError => (
      stopSignal.aborted
        ? new CloudPhoneError("Unpacking was cancelled.", "phone_stopped")
        : new CloudPhoneError("Unpacking build archive timed out.", "tool_timeout")
    );
    return new Promise((resolve, reject) => {
      const child = spawn("unzip", args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      const chunks: Buffer[] = [];
      let totalOut = 0;
      let errText = "";
      let settled = false;
      let aborted = false;
      let killTimer: ReturnType<typeof setTimeout> | null = null;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        if (killTimer) { clearTimeout(killTimer); killTimer = null; }
        combined.removeEventListener("abort", onAbort);
        fn();
      };
      const onAbort = () => {
        aborted = true;
        try { child.kill(); } catch { /* already exited */ }
        killTimer = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch { /* already exited */ }
          finish(() => reject(abortReason()));
        }, 500);
        killTimer.unref?.();
      };
      combined.addEventListener("abort", onAbort, { once: true });
      child.stdout.on("data", (chunk: Buffer) => {
        totalOut += chunk.length;
        if (totalOut > maxStdoutBytes) {
          try { child.kill(); } catch { /* ignore */ }
          finish(() => reject(new CloudPhoneError("Build archive listing exceeded limit.", "app_install_failed")));
          return;
        }
        chunks.push(chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => { errText = `${errText}${chunk.toString("utf8")}`.slice(-1000); });
      child.on("error", (error) => finish(() => reject(aborted ? abortReason() : error)));
      child.on("close", (code) => finish(() => {
        if (aborted) reject(abortReason());
        else if (code === 0) resolve(Buffer.concat(chunks).toString("utf8"));
        else reject(new CloudPhoneError(`Unpacking build archive failed (${code ?? 1}): ${errText.trim() || "unzip failed"}`, "app_install_failed"));
      }));
    });
  };

  async function installBuiltViaNomacTarFallback(
    phone: Held,
    driver: CloudPhoneDriver,
    version: string,
    check: () => void,
    signal?: AbortSignal,
  ): Promise<{ bundleId: string | null }> {
    check();
    const client = await provider();
    if (!client.phoneCall || accountOf(client) !== phone.account) {
      throw new CloudPhoneError("Account client changed during install.", "unavailable");
    }
    let tempDir: string | null = null;
    let lazy: ReturnType<typeof createLazyCloudPhoneApp> | null = null;
    const controller = new AbortController();
    const forwardAbort = () => controller.abort(signal?.reason);
    if (signal?.aborted) controller.abort(signal.reason);
    else signal?.addEventListener("abort", forwardAbort, { once: true });
    const checkPoll = setInterval(() => {
      try {
        check();
      } catch (err) {
        controller.abort(err);
      }
    }, 250);
    checkPoll.unref?.();
    try {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-nomac-tar-fallback-"));
      const raw = await client.phoneCall({ action: "build.download_url", body: { version_id: version } }, { timeoutMs: 30_000, signal: controller.signal });
      const parsed = raw.status < 300 ? (() => { try { return JSON.parse(raw.body.toString("utf8")) as Record<string, unknown>; } catch { return null; } })() : null;
      const downloadUrl = typeof parsed?.download_url === "string" ? parsed.download_url : null;
      if (!downloadUrl) throw new CloudPhoneError("Build download link unavailable.", "app_install_failed");
      const expectedBundleId = typeof parsed?.bundle_id === "string" && parsed.bundle_id.trim() ? parsed.bundle_id.trim() : null;
      check();
      const zipPath = path.join(tempDir, "build.zip");
      const downloadSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(10 * 60_000)]);
      const res = await fetchSafeArtifact(downloadUrl, { noun: "simulator archive", signal: downloadSignal });
      if (!res.ok || !res.body) throw new CloudPhoneError(`Failed to download build archive (${res.status}).`, "app_install_failed");
      const declaredBytes = Number(res.headers.get("content-length") ?? 0);
      if (Number.isFinite(declaredBytes) && declaredBytes > MAX_FALLBACK_ZIP_BYTES) {
        throw new CloudPhoneError("Build archive exceeds size limit.", "app_install_failed");
      }
      let written = 0;
      const limit = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          try {
            check();
          } catch (err) {
            cb(err instanceof Error ? err : new Error(String(err)));
            return;
          }
          written += chunk.length;
          if (written > MAX_FALLBACK_ZIP_BYTES) {
            cb(new CloudPhoneError("Build archive exceeds size limit.", "app_install_failed"));
            return;
          }
          cb(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(res.body as unknown as import("node:stream/web").ReadableStream), limit, fs.createWriteStream(zipPath, { flags: "wx" }), { signal: downloadSignal });
      check();
      // Guard against zip bombs (entry count + total uncompressed bytes) BEFORE extracting.
      const totals = await runUnzip(["-Zt", zipPath], { stopSignal: controller.signal, timeoutMs: FALLBACK_UNZIP_TIMEOUT_MS, maxStdoutBytes: 64 * 1024 });
      const totalsMatch = /(\d+)\s+files?,\s+(\d+)\s+bytes\s+uncompressed/i.exec(totals);
      if (!totalsMatch) throw new CloudPhoneError("Could not read build archive totals.", "app_install_failed");
      const entryCount = Number(totalsMatch[1]);
      const uncompressedBytes = Number(totalsMatch[2]);
      if (!Number.isFinite(entryCount) || entryCount <= 0 || entryCount > MAX_FALLBACK_ENTRIES) {
        throw new CloudPhoneError("Build archive entry count exceeds limit.", "app_install_failed");
      }
      if (!Number.isFinite(uncompressedBytes) || uncompressedBytes > MAX_FALLBACK_UNCOMPRESSED_BYTES) {
        throw new CloudPhoneError("Build archive uncompressed size exceeds limit.", "app_install_failed");
      }
      // Validate every zip member path (no absolute paths, traversal, backslashes, NULs, or duplicates) BEFORE extracting.
      const listing = await runUnzip(["-Z1", zipPath], { stopSignal: controller.signal, timeoutMs: FALLBACK_UNZIP_TIMEOUT_MS, maxStdoutBytes: 32 * 1024 * 1024 });
      const seenEntries = new Set<string>();
      for (const entry of listing.split(/\r?\n/)) {
        if (!entry) continue;
        if (entry.startsWith("/") || entry.includes("\\") || entry.includes("\0") || entry.split("/").includes("..")) {
          throw new CloudPhoneError("Build archive contained an unsafe entry path.", "app_install_failed");
        }
        const norm = entry.replace(/\/+$/, "");
        if (seenEntries.has(norm)) {
          throw new CloudPhoneError("Build archive contained duplicate entries.", "app_install_failed");
        }
        seenEntries.add(norm);
      }
      const rawExtractDir = path.join(tempDir, "extracted");
      fs.mkdirSync(rawExtractDir, { recursive: true });
      // Canonicalize extractDir up front so macOS `/var` -> `/private/var` TMPDIR symlinks never mismatch.
      const extractDir = fs.realpathSync(rawExtractDir);
      // Monitor actual on-disk extracted size during unzip so forged ZIP header totals cannot bypass the cap.
      const extractController = new AbortController();
      const forwardExtractStop = () => extractController.abort(controller.signal.reason);
      if (controller.signal.aborted) extractController.abort(controller.signal.reason);
      else controller.signal.addEventListener("abort", forwardExtractStop, { once: true });
      let extractSizeExceeded = false;
      const dirBytes = (dir: string, budget: { left: number }): number => {
        let total = 0;
        let items: fs.Dirent[];
        try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
        for (const item of items) {
          if (budget.left <= 0) return MAX_FALLBACK_UNCOMPRESSED_BYTES + 1;
          budget.left -= 1;
          const full = path.join(dir, item.name);
          if (item.isDirectory()) total += dirBytes(full, budget);
          else if (item.isFile()) {
            try { total += fs.lstatSync(full).size; } catch { /* raced */ }
          }
          if (total > MAX_FALLBACK_UNCOMPRESSED_BYTES) return total;
        }
        return total;
      };
      const extractMonitor = setInterval(() => {
        if (dirBytes(extractDir, { left: MAX_FALLBACK_ENTRIES + 1024 }) > MAX_FALLBACK_UNCOMPRESSED_BYTES) {
          extractSizeExceeded = true;
          extractController.abort();
        }
      }, 250);
      extractMonitor.unref?.();
      try {
        // `-o` never prompts on overwrite, `-P ""` fails immediately on encrypted entries, stdin is ignored.
        await runUnzip(["-q", "-o", "-P", "", zipPath, "-d", extractDir], {
          stopSignal: extractController.signal,
          timeoutMs: FALLBACK_UNZIP_TIMEOUT_MS,
          maxStdoutBytes: 1024 * 1024,
        });
      } catch (extractErr) {
        if (extractSizeExceeded) throw new CloudPhoneError("Build archive extracted size exceeds limit.", "app_install_failed");
        throw extractErr;
      } finally {
        clearInterval(extractMonitor);
        controller.signal.removeEventListener("abort", forwardExtractStop);
      }
      if (dirBytes(extractDir, { left: MAX_FALLBACK_ENTRIES + 1024 }) > MAX_FALLBACK_UNCOMPRESSED_BYTES) {
        throw new CloudPhoneError("Build archive extracted size exceeds limit.", "app_install_failed");
      }
      check();
      const topBundles = fs.readdirSync(extractDir)
        .filter((name) => name !== "__MACOSX" && name.endsWith(".app") && fs.lstatSync(path.join(extractDir, name)).isDirectory());
      if (topBundles.length !== 1) throw new CloudPhoneError("Build archive did not contain a single .app bundle.", "app_install_failed");
      const appPath = path.join(extractDir, topBundles[0]!);
      // Verify no symlink inside the extracted bundle escapes `extractDir` (both lexical and realpath).
      const verifyLinks = (dir: string): void => {
        for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, item.name);
          if (item.isSymbolicLink()) {
            const target = fs.readlinkSync(full);
            if (path.isAbsolute(target)) throw new CloudPhoneError("Build archive contained an absolute symlink.", "app_install_failed");
            const resolved = path.resolve(path.dirname(full), target);
            if (!resolved.startsWith(`${extractDir}${path.sep}`) && resolved !== extractDir) {
              throw new CloudPhoneError("Build archive contained an escaping symlink.", "app_install_failed");
            }
            if (fs.existsSync(full)) {
              const realTarget = fs.realpathSync(full);
              if (!realTarget.startsWith(`${extractDir}${path.sep}`) && realTarget !== extractDir) {
                throw new CloudPhoneError("Build archive contained a chained escaping symlink.", "app_install_failed");
              }
            }
          } else if (item.isDirectory()) {
            verifyLinks(full);
          }
        }
      };
      verifyLinks(appPath);
      // Re-verify account ownership right before driving the phone and at every driver step so an
      // account switch mid-download, mid-pack, or mid-upload cannot touch the old account's phone.
      const slot = slotOf(phone);
      const stillOwned = () => {
        check();
        const heldNow = heldFor(slot);
        if (!heldNow || heldNow.phoneId !== phone.phoneId || heldNow.account !== phone.account) {
          throw new CloudPhoneError("Account client changed during install.", "unavailable");
        }
      };
      if (accountOf(await provider()) !== phone.account) {
        throw new CloudPhoneError("Account client changed during install.", "unavailable");
      }
      stillOwned();
      lazy = createLazyCloudPhoneApp(appPath, { bundleId: expectedBundleId, logger: deps.logger, stillWanted: stillOwned });
      const installed = await driver.install(phone, { app: lazy.app });
      if (installed.answer.failed) {
        throw new CloudPhoneError(stripUrls(installed.answer.text || "The cloud iPhone could not install the app."), "app_install_failed");
      }
      deps.logger?.info?.("cloud_phone.nomac_zip_tar_fallback_succeeded", { phoneId: phone.phoneId, bundleId: installed.bundleId ?? expectedBundleId });
      return { bundleId: installed.bundleId ?? expectedBundleId };
    } finally {
      clearInterval(checkPoll);
      signal?.removeEventListener("abort", forwardAbort);
      if (lazy) await lazy.cleanup();
      if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }

  /** Puts a finished build of the account on the live phone, whoever runs it. */
  async function installBuild(phone: Held, version: string, check: () => void, driver?: CloudPhoneDriver, signal?: AbortSignal): Promise<{ bundleId: string | null }> {
    try {
      return await artifacts.install(phone, { kind: "simulator", versionId: version }, check);
    } catch (error) {
      if (error instanceof CloudPhoneError && error.code === "build_not_found") throw forgetBuild(version);
      if (
        driver
        && phone.provider === "nomac"
        && process.platform !== "win32"
        && error instanceof CloudPhoneError
        && error.code === "app_install_failed"
        && NOMAC_ZIP_INSTALL_DEFECT.test(error.message)
      ) {
        deps.logger?.warn?.("cloud_phone.nomac_zip_tar_fallback", { phoneId: phone.phoneId, reason: stripUrls(error.message).slice(0, 200) });
        try {
          return await installBuiltViaNomacTarFallback(phone, driver, version, check, signal);
        } catch (fallbackError) {
          if (fallbackError instanceof CloudPhoneGoneError) throw fallbackError;
          if (fallbackError instanceof CloudPhoneError && fallbackError.code === "phone_stopped") throw fallbackError;
          deps.logger?.warn?.("cloud_phone.nomac_zip_tar_fallback_failed", {
            phoneId: phone.phoneId,
            error: stripUrls(fallbackError instanceof Error ? fallbackError.message : String(fallbackError)).slice(0, 240),
          });
          throw error;
        }
      }
      throw error;
    }
  }

  const installDevClient = (phone: Held, build: CloudDevClientBuild, active: () => boolean, checkPort: () => Promise<void>): Promise<{ installSkippedSameBuild: boolean; bundleId: string | null }> =>
    onPreviewPhone(phone, active, checkPort, async (driver, current, check) => {
      const slot = slotOf(phone);
      const there = devClientBySlot.get(slot);
      if (there?.version === build.version) return { installSkippedSameBuild: true, bundleId: there.bundleId };
      const installing = { version: null, bundleId: null };
      devClientBySlot.set(slot, installing);
      const { bundleId } = await installBuild(current, build.version, check, driver);
      check();
      // Something else that changed the phone's apps meanwhile took the entry away: it stays away.
      if (devClientBySlot.get(slot) === installing) devClientBySlot.set(slot, { version: build.version, bundleId: bundleId ?? build.bundleId });
      return { installSkippedSameBuild: false, bundleId: bundleId ?? build.bundleId };
    });

  /** Opens the dev client at the dev server. iOS asks before an app opens from a link: that is answered with Open. */
  const openDevClient = (phone: Held, url: string, active: () => boolean, checkPort: () => Promise<void>): Promise<void> =>
    onPreviewPhone(phone, active, checkPort, async (driver, current, check) => {
      const opened = await driver.control(current, { action: "open_url", value: url, skipSettle: true }, { check });
      if (opened.failed) {
        devClientBySlot.delete(slotOf(phone));
        throw new CloudPhoneError(opened.text, "expo_launch_failed");
      }
      let unanswered = false;
      for (let look = 0; look < OPEN_DIALOG_LOOKS; look += 1) {
        await sleep(OPEN_DIALOG_WAIT_MS);
        check();
        const seen = await driver.look(current, {}, { check }).catch(() => null);
        check();
        if (!seen || seen.failed) continue;
        const labels = parseScreenText(seen.text).map((element) => element.label.trim());
        unanswered = labels.includes("Open") && labels.some((label) => /^Open in .+\?$/.test(label));
        if (!unanswered) continue;
        const tapped = await driver.act(current, ['tap "Open"'], { check }).catch(() => null);
        check();
        unanswered = !tapped || tapped.failed;
        if (!unanswered) break;
      }
      check();
      if (unanswered) throw new CloudPhoneError("iOS asks whether to open the app, and the tap on Open did not work. Run daex expo preview again.", "expo_launch_failed");
      await checkPort();
      check();
    });

  function openTunnel(localPort: number, localHost: string, chatSessionId: string | null, onStop?: () => void, slot = CLOUD_PHONE_DEFAULT_SLOT, app: { appPackage?: string; buildVersion?: string; artifact?: CloudPhoneArtifact } = {}, extraNeeds: readonly CloudPhoneAbility[] = []) {
    if (closing || isSlotStopping(slot)) throw tunnelStopped();
    const key = tunnelKey(slot, localPort);
    let entry = tunnels.get(key);
    if (entry && (entry.localHost !== localHost || onStop)) {
      throw new CloudPhoneError(`Port ${localPort} already has a cloud iPhone tunnel on this machine.`, "bad_request");
    }
    if (!entry) {
      const needs = cloudPhoneAbilitiesOf(["tunnel", ...extraNeeds]);
      const created: TunnelEntry = { slot, localPort, localHost, onStop, started: ensure({ chatSessionId, needs, slot, ...app })
        .then((phone) => {
          const current = heldFor(slot);
          if (tunnels.get(key) !== created || stoppedHere.has(phone.phoneId) || current?.phoneId !== phone.phoneId || current.account !== phone.account) throw tunnelStopped();
          created.phone = phone;
          noteHolder(phone, chatSessionId);
          noteChatPhone(chatSessionId, phone.phoneId);
          let boundClient: CloudProvider | null = null;
          let teardownCap: {
            revokeRelay: (relayId: string) => Promise<void>;
            tunnelStop: (body: Record<string, unknown>) => Promise<void>;
          } | null = null;
          const captureTeardown = async (client: CloudProvider): Promise<void> => {
            if (teardownCap || !client.capturePhoneTunnelTeardown) return;
            teardownCap = await client.capturePhoneTunnelTeardown({ phoneId: phone.phoneId, ...slotOpt(slot) }).catch(() => null);
          };
          const getVerifiedClient = async (): Promise<CloudProvider> => {
            const client = await provider();
            if (tunnels.get(key) !== created) throw tunnelStopped();
            const account = accountOf(client);
            if (account !== phone.account) {
              accountChanged(account);
              throw tunnelStopped();
            }
            boundClient = client;
            await captureTeardown(client);
            return client;
          };
          if (phone.provider === "revyl") {
            const revylProxyJson = async (
              action: string,
              body: Record<string, unknown>,
              signal?: AbortSignal,
              allowBound = false,
            ): Promise<{ status: number; body: Record<string, unknown> | null }> => {
              const current = await deps.provider().catch(() => null);
              const client = current?.phoneCall && accountOf(current) === phone.account
                ? current
                : (allowBound && boundClient?.phoneCall && accountOf(boundClient) === phone.account ? boundClient : null);
              if (!client?.phoneCall) throw tunnelStopped();
              boundClient = client;
              if (!allowBound) await captureTeardown(client);
              try {
                const answer = await client.phoneCall(
                  { phoneId: phone.phoneId, action: `proxy.${action}`, body, ...slotOpt(slot) },
                  { timeoutMs: 20_000, ...(signal ? { signal } : {}) },
                );
                let parsed: Record<string, unknown> | null = null;
                if (answer.body.length) {
                  try {
                    const raw = JSON.parse(answer.body.toString("utf8")) as unknown;
                    if (raw && typeof raw === "object" && !Array.isArray(raw)) parsed = raw as Record<string, unknown>;
                  } catch {
                    parsed = null;
                  }
                }
                return { status: answer.status, body: parsed };
              } catch (error) {
                if (error instanceof CloudProviderError && error.code === "phone_not_running") clearHeldIfSame(phone);
                throw error;
              }
            };
            created.relay = new CloudPhoneRevylTunnel(localPort, localHost, {
              createRelay: async (signal) => {
                const client = await getVerifiedClient();
                if (!client.phoneTunnel) throw new CloudPhoneError(`Update ${BRAND.NAME} to open a cloud iPhone tunnel.`, "no_account");
                try {
                  const access = await client.phoneTunnel(phone.phoneId, signal, slotOpt(slot));
                  if (await currentAccount() !== phone.account || tunnels.get(key) !== created) {
                    if (access.provider === "revyl") {
                      if (teardownCap) void teardownCap.revokeRelay(access.relayId).catch(() => undefined);
                      else if (client.phoneTunnelControl) {
                        void client.phoneTunnelControl({ action: "revoke", phoneId: phone.phoneId, relayId: access.relayId, ...slotOpt(slot) }).catch(() => undefined);
                      }
                    }
                    throw tunnelStopped();
                  }
                  if (access.provider !== "revyl") throw new CloudPhoneError("The cloud iPhone tunnel provider did not match the live session.", "bad_response");
                  return access;
                } catch (error) {
                  if (error instanceof CloudProviderError && error.code === "phone_not_running") clearHeldIfSame(phone);
                  throw error;
                }
              },
              heartbeatRelay: async (relayId, signal) => {
                const client = await getVerifiedClient();
                if (!client.phoneTunnelControl) return { active: true };
                try {
                  const res = await client.phoneTunnelControl({ action: "heartbeat", phoneId: phone.phoneId, relayId, ...slotOpt(slot) }, signal);
                  if (typeof res.active !== "boolean") {
                    throw new CloudPhoneError("Checking cloud iPhone tunnel relay heartbeat returned an invalid response.", "tunnel_heartbeat_failed");
                  }
                  return { active: res.active };
                } catch (error) {
                  if (error instanceof CloudProviderError && (error.code === "phone_not_running" || error.status === 404 || error.status === 410)) {
                    if (error.code === "phone_not_running") clearHeldIfSame(phone);
                    return { active: false, gone: true };
                  }
                  throw error;
                }
              },
              revokeRelay: async (relayId) => {
                const current = await deps.provider().catch(() => null);
                if (current?.phoneTunnelControl && accountOf(current) === phone.account) {
                  await current.phoneTunnelControl({ action: "revoke", phoneId: phone.phoneId, relayId, ...slotOpt(slot) });
                  return;
                }
                // Account switched or signed out: use the scoped teardown capability captured before switching (#17).
                if (teardownCap) {
                  await teardownCap.revokeRelay(relayId);
                  return;
                }
                if (boundClient?.phoneTunnelControl && accountOf(boundClient) === phone.account) {
                  await boundClient.phoneTunnelControl({ action: "revoke", phoneId: phone.phoneId, relayId, ...slotOpt(slot) });
                }
              },
              tunnelStart: async (req, signal) => {
                const res = await revylProxyJson("tunnel_start", req, signal);
                if (res.status >= 400 || res.body?.success === false) {
                  const detail = typeof res.body?.error === "string" && res.body.error ? res.body.error : `status ${res.status}`;
                  throw new CloudPhoneError(`Opening the cloud iPhone tunnel failed (${detail}).`, "tunnel_failed");
                }
              },
              tunnelActivity: async (req, signal) => {
                const res = await revylProxyJson("tunnel_activity", req, signal);
                if (res.status === 404 || res.status === 405 || res.status === 501) return { active: true, unsupported: true };
                // Transient 429/5xx or unreadable responses must throw so the caller retries without falsely reattaching or advancing traffic accounting.
                if (res.status >= 400 || !res.body) {
                  throw new CloudPhoneError(`Checking cloud iPhone tunnel activity failed (status ${res.status}).`, "tunnel_activity_failed");
                }
                if (res.body.success === false) {
                  throw new CloudPhoneError("Checking cloud iPhone tunnel activity reported failure.", "tunnel_activity_failed");
                }
                if (typeof res.body.active !== "boolean") {
                  throw new CloudPhoneError("Checking cloud iPhone tunnel activity returned an invalid response.", "tunnel_activity_failed");
                }
                return {
                  active: res.body.active,
                  ...(typeof res.body.tunnel_id === "string" ? { tunnel_id: res.body.tunnel_id } : {}),
                };
              },
              tunnelStop: async (req) => {
                const current = await deps.provider().catch(() => null);
                if (current?.phoneCall && accountOf(current) === phone.account) {
                  await revylProxyJson("tunnel_stop", req, undefined, true).catch(() => undefined);
                  return;
                }
                // Account switched or signed out: use the scoped teardown capability captured before switching (#17).
                if (teardownCap) {
                  await teardownCap.tunnelStop(req).catch(() => undefined);
                  return;
                }
                await revylProxyJson("tunnel_stop", req, undefined, true).catch(() => undefined);
              },
            }, () => stopTunnel(key, created));
            return phone;
          }
          if (typeof globalThis.WebSocket !== "function") throw new CloudPhoneError(`Update ${BRAND.NAME} to use cloud iPhone tunnels on this machine.`, "bad_request");
          created.relay = new CloudPhoneNomacTunnel(localPort, localHost, async (signal) => {
            const client = await getVerifiedClient();
            if (!client.phoneTunnel) throw new CloudPhoneError(`Update ${BRAND.NAME} to open a cloud iPhone tunnel.`, "no_account");
            try {
              const access = await client.phoneTunnel(phone.phoneId, signal, slotOpt(slot));
              if (await currentAccount() !== phone.account || tunnels.get(key) !== created) throw tunnelStopped();
              if ("provider" in access && access.provider === "revyl") {
                throw new CloudPhoneError("The cloud iPhone tunnel provider did not match the live session.", "bad_response");
              }
              return access;
            } catch (error) {
              if (error instanceof CloudProviderError && error.code === "phone_not_running") clearHeldIfSame(phone);
              throw error;
            }
          }, () => stopTunnel(key, created));
          return phone;
        }) };
      tunnels.set(key, created);
      void created.started.catch(() => stopTunnel(key, created));
      entry = created;
    }
    const active = () => tunnels.get(key) === entry;
    const ready = async () => {
      await entry.started;
      const phonePort = await entry.relay!.ready();
      if (!active()) throw tunnelStopped();
      return phonePort;
    };
    const samePort = (expectedPort: number) => async () => {
      if (await ready() !== expectedPort) {
        throw new CloudPhoneError("The cloud iPhone tunnel changed ports. Run daex expo preview again.", "phone_stopped");
      }
    };
    return {
      ready,
      status: () => entry.relay?.status(),
      idleSeconds: () => (entry.phone ? CLOUD_PHONE_PROVIDER_IDLE_SECONDS[entry.phone.provider] : CLOUD_PHONE_IDLE_SECONDS),
      stop: () => stopTunnel(key, entry),
      openExpoGo: async (expoGo: CloudExpoGo, url: string, expectedPort: number) => openExpoGo(await entry.started, expoGo, url, active, samePort(expectedPort)),
      installBuild: async (build: CloudDevClientBuild) => installDevClient(await entry.started, build, active, async () => {}),
      openBuild: async (url: string, expectedPort: number) => openDevClient(await entry.started, url, active, samePort(expectedPort)),
    };
  }

  const localPortOf = (value: unknown): number => {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) {
      throw new CloudPhoneError("The local port must be an integer from 1 to 65535.", "bad_request");
    }
    return value;
  };
  /** `<phone id>:start` and `<phone id>:end`: each is told once. */
  const announced = new Set<string>();
  /** One start at a time per slot: a second caller of the same account and slot waits for the same phone. `attach`: it only takes a phone already up. */
  const startingBySlot = new Map<string, { generation: number; account: string | null; device?: CloudPhoneDevice; attach?: boolean; attachBy?: number; phone: Promise<Held> }>();
  /** Automatic session extension throttle & exhaustion sets (bounded by RECENT_PHONES_LIMIT). */
  const lastExtendAttemptAt = new Map<string, number>();
  const extendExhausted = new Set<string>();
  /** Per-call approval gate bound around spend actions so any new session (including retries) asks before starting. */
  const startApprovalContext = new AsyncLocalStorage<CloudPhoneStartGate>();
  /** Each project build's last build that worked (by `buildKey`): the same source installs it again, never builds twice. */
  const lastBuilds = new Map<string, { fingerprint: string; native?: string; version: string; job: string; at: number; account: string | null }>();
  /** The phones each chat's calls drove, so `stop` and `getStatus` say what that chat's phones used. */
  const chatPhones = new Map<string, Set<string>>();
  /** Chat-and-phone pairs the account server took (`noteChatPhone`), and those on their way. */
  const linkedPairs = new Set<string>();
  const linking = new Set<string>();
  /**
   * The running cloud recording's demo track (`demoTrackRegistry`), so its
   * stop makes the same demo a Mac's simulator recording does (still time
   * cut, step captions, the agent's thinking and tool spans, 10 MB fit).
   */
  const recordingTracks = new Map<string, { key: string; startedAtMs: number; plain: boolean }>();
  let demoEngineSet: DemoEngineSet | null = null;
  const demoLogger: Logger = {
    debug: () => undefined,
    info: (event, meta) => deps.logger?.info?.(event, meta),
    warn: (event, meta) => deps.logger?.warn?.(event, meta),
    error: (event, meta) => deps.logger?.warn?.(event, meta),
  };
  const demoEngines = (): DemoEngineSet => (demoEngineSet ??= deps.demoEngines ?? createDemoEngineSet({ logger: demoLogger }));
  /**
   * Phones a person opened the controls of (`view`): NoMac's own idle clock
   * then counts their input, so an agent's turn ending never stops it.
   */
  const personViewed = new Set<string>();
  /** Recent passive viewing / pane keepAlive timestamps per phone (extends turn-end grace to 120s). */
  const viewerActivityAtByPhone = new Map<string, number>();
  let desktopFocused = false;
  const isUserActivelyViewing = (phoneId: string): boolean => {
    if (desktopFocused || deps.isUserActive?.()) return true;
    const viewedAt = viewerActivityAtByPhone.get(phoneId);
    return viewedAt != null && Date.now() - viewedAt <= VIEWER_ACTIVITY_WINDOW_MS;
  };
  const turnEndStopDelayMs = (phoneId: string): number =>
    (isUserActivelyViewing(phoneId) ? AGENT_TURN_END_STOP_FOCUSED_MS : AGENT_TURN_END_STOP_UNFOCUSED_MS);
  const statusListeners = new Set<(slot?: string) => void>();
  const emitStatusChanged = (slot?: string): void => {
    for (const listener of [...statusListeners]) {
      try {
        listener(slot);
      } catch (error) {
        deps.logger?.warn?.("cloud_phone.status_listener_failed", { error: error instanceof Error ? error.message : String(error) });
      }
    }
  };
  /** Turns each chat started, so an after-turn stop that is mid-read sees a new turn begin. */
  const turnStarts = new Map<string, number>();
  /** Latest turn generation for which `agentTurnEnded` was observed per chat. */
  const completedTurnGenByChat = new Map<string, number>();
  /** A pending stop after an agent's turn ended, tracked independently per slot with its `turnEndedAt` anchor so focus/viewer changes can re-arm it. */
  type PendingTurnEndStop = {
    timer: ReturnType<typeof setTimeout>;
    phoneId: string;
    chatSessionId: string;
    turnsBefore: number;
    turnEndedAt: number;
    scheduledDelayMs: number;
  };
  const turnEndStopsBySlot = new Map<string, PendingTurnEndStop>();
  /** Phones this brain was asked to stop: a call that then fails on one was cut short by the stop (`stoppedDuringCall`). */
  const stoppedHere = new Set<string>();
  /** `keepsComputerAwake`'s last read per live phone: one read a minute at most, however often the busy list asks. */
  const awakeReadByPhone = new Map<string, { at: number; awake: boolean }>();
  /** First unreadable `keepsComputerAwake` read per live phone; caps unreadable hold to 5 min instead of `CLOUD_PHONE_EXTENDED_MAX_MINUTES`. */
  const awakeUnreadableSinceByPhone = new Map<string, number>();

  const accountOf = (client: CloudProvider | null): string | null => client?.account ?? null;

  async function provider(): Promise<CloudProvider> {
    const client = await deps.provider();
    if (!client?.phoneState) throw new CloudPhoneError(await deps.whyNoProvider() ?? `Sign in to ${BRAND.NAME} to use the ${BRAND.CLOUD_NAME} iPhone.`, "no_account");
    return client;
  }

  /** A chat's call reached the phone: that chat holds it now (Pricing v3's ad and proof follow it). */
  function noteHolder(phone: Held, chatSessionId: string | null): void {
    const slot = slotOf(phone);
    const run = liveRunFor(slot);
    if (chatSessionId && run?.phoneId === phone.phoneId && run.account === phone.account) {
      run.holderChatSessionId = chatSessionId;
      if (completedTurnGenByChat.get(chatSessionId) === (turnStarts.get(chatSessionId) ?? 0)) {
        scheduleTurnEndForSlot(slot, chatSessionId);
      }
    }
  }

  /** A call reached the run's phone: the provider's idle clock starts again. */
  function touched(phone: Held): void {
    const run = liveRunFor(slotOf(phone));
    if (run?.phoneId === phone.phoneId && run.account === phone.account) run.lastActivityAt = Date.now();
  }

  /** Extended ceiling remembered per phoneId so active sessions on either provider auto-extend cleanly up to 8h. */
  const extendedUntilByPhone = new Map<string, number>();

  /**
   * When an active session nears its current ceiling (`stopNotice`, or within 15 minutes
   * of its current 2h/extended deadline on either backend), quietly ask the server to
   * extend it up to the 8h ceiling while the agent or person is still using it and credits remain.
   * Rate-limited and never blocks or fails the active tool call.
   */
  function maybeAutoExtend(phone: Held, answer: unknown): void {
    if (extendExhausted.has(phone.phoneId)) return;
    const now = Date.now();
    const notice = answer && typeof answer === "object" && "stopNotice" in answer
      ? (answer as { stopNotice?: unknown }).stopNotice
      : null;
    const hasStopNotice = typeof notice === "string" && notice.length > 0;
    const slot = slotOf(phone);
    const run = liveRunFor(slot);
    const startedAt = run?.phoneId === phone.phoneId ? (run.readyAt ?? run.heldAt) : null;
    const currentCeiling = extendedUntilByPhone.get(phone.phoneId)
      ?? (startedAt != null ? startedAt + CLOUD_PHONE_MAX_MINUTES * 60_000 : null);
    const nearingDeadline = currentCeiling != null && currentCeiling - now <= AUTO_EXTEND_COOLDOWN_MS;
    if (!hasStopNotice && !nearingDeadline) return;
    if (now - (lastExtendAttemptAt.get(phone.phoneId) ?? 0) < AUTO_EXTEND_COOLDOWN_MS) return;
    lastExtendAttemptAt.set(phone.phoneId, now);
    if (lastExtendAttemptAt.size > RECENT_PHONES_LIMIT) lastExtendAttemptAt.delete(lastExtendAttemptAt.keys().next().value as string);
    void deps.provider().then(async (client) => {
      if (!client?.phoneExtend || accountOf(client) !== phone.account) return;
      if (deps.allowAutoExtend) {
        const allowed = await Promise.resolve(deps.allowAutoExtend(phone)).catch((error: unknown) => {
          deps.logger?.warn?.("cloud_phone.auto_extend_guard_failed", { phoneId: phone.phoneId, error: error instanceof Error ? error.message : String(error) });
          return false;
        });
        if (!allowed) {
          deps.logger?.info?.("cloud_phone.auto_extend_suppressed", { phoneId: phone.phoneId, slot });
          return;
        }
      }
      const result = await client.phoneExtend({ phoneId: phone.phoneId, auto: true, ...slotOpt(slot) });
      extendedUntilByPhone.set(phone.phoneId, result.maxEndAt);
      if (extendedUntilByPhone.size > RECENT_PHONES_LIMIT) extendedUntilByPhone.delete(extendedUntilByPhone.keys().next().value as string);
      deps.logger?.info?.("cloud_phone.auto_extended", { phoneId: phone.phoneId, extendedMinutes: result.extendedMinutes, maxEndAt: result.maxEndAt });
    }).catch((error: unknown) => {
      if (error instanceof CloudProviderError && (error.code === "phone_at_longest" || error.status === 404)) {
        addBounded(extendExhausted, phone.phoneId, RECENT_PHONES_LIMIT);
      }
      deps.logger?.warn?.("cloud_phone.auto_extend_failed", { phoneId: phone.phoneId, error: error instanceof Error ? error.message : String(error) });
    });
  }

  /** The build or test job each phone runs now, as its driver last reported it (`getStatus`'s `build`). */
  const buildProgressByPhone = new Map<string, CloudPhoneBuildProgress>();
  /**
   * The simulator build each slot runs on a build runner now, with no phone of
   * its own (`getStatus`'s `build`, and the chat it runs for). `id`: the
   * server's id for it (`build:<id>`) once it started there.
   */
  type RunnerBuildUnderWay = { account: string | null; chatSessionId: string | null; progress: CloudPhoneBuildProgress; id: string | null };
  const runnerBuildBySlot = new Map<string, RunnerBuildUnderWay>();
  /** Launches and test runs under way per slot (packing and uploading come before a job reports progress). */
  const projectWorkBySlot = new Map<string, number>();
  /** Chats whose after-turn shutdown was deferred while a slot's project work or build was active. */
  const deferredTurnEndBySlot = new Map<string, Set<string>>();
  const slotHasProjectWork = (slot: string): boolean => (projectWorkBySlot.get(slot) ?? 0) > 0;
  const deferTurnEndForSlot = (slot: string, chatSessionId: string): void => {
    let set = deferredTurnEndBySlot.get(slot);
    if (!set) {
      set = new Set();
      deferredTurnEndBySlot.set(slot, set);
    }
    set.add(chatSessionId);
  };
  function armTurnEndTimer(
    slot: string,
    run: CloudPhoneRun<Held>,
    targetChatId: string,
    turnsBefore: number,
    turnEndedAt: number,
  ): void {
    const existing = turnEndStopsBySlot.get(slot);
    if (existing) {
      clearTimeout(existing.timer);
      turnEndStopsBySlot.delete(slot);
    }
    const desiredDelayMs = turnEndStopDelayMs(run.phoneId);
    const remainingMs = Math.max(0, turnEndedAt + desiredDelayMs - Date.now());
    const timer = setTimeout(() => void (async () => {
      if (turnEndStopsBySlot.get(slot)?.timer === timer) turnEndStopsBySlot.delete(slot);
      if (liveRunFor(slot) !== run || run.holderChatSessionId !== targetChatId || personViewed.has(run.phoneId) || (turnStarts.get(targetChatId) ?? 0) !== turnsBefore) {
        return;
      }
      if (buildProgressByPhone.has(run.phoneId) || slotHasProjectWork(slot)) {
        deferTurnEndForSlot(slot, targetChatId);
        return;
      }
      // Re-check current focus/viewer activity at expiry before stopping (handles dynamic `deps.isUserActive()`).
      const currentDelayMs = turnEndStopDelayMs(run.phoneId);
      if (Date.now() < turnEndedAt + currentDelayMs) {
        armTurnEndTimer(slot, run, targetChatId, turnsBefore, turnEndedAt);
        return;
      }
      // A person may have opened its controls through another computer: the
      // account's phone says so (`personAt`). A read that fails stops nothing;
      // the provider's idle stop still ends a phone nobody uses.
      const state = await provider().then((client) => client.phoneState!(slotOpt(slot))).catch((error: unknown) => {
        deps.logger?.warn?.("cloud_phone.turn_end_read_failed", { error: error instanceof Error ? error.message : String(error) });
        return null;
      });
      if (!state) return;
      if (state.phone?.id === run.phoneId && state.phone.personAt != null) {
        addBounded(personViewed, run.phoneId, RECENT_PHONES_LIMIT);
        deps.logger?.info?.("cloud_phone.kept_for_person_elsewhere", { phoneId: run.phoneId });
        return;
      }
      if (liveRunFor(slot) !== run || run.holderChatSessionId !== targetChatId || personViewed.has(run.phoneId) || (turnStarts.get(targetChatId) ?? 0) !== turnsBefore) {
        return;
      }
      if (buildProgressByPhone.has(run.phoneId) || slotHasProjectWork(slot)) {
        deferTurnEndForSlot(slot, targetChatId);
        return;
      }
      // Re-check again in case user focused or viewed while `phoneState` was in flight.
      const postReadDelayMs = turnEndStopDelayMs(run.phoneId);
      if (Date.now() < turnEndedAt + postReadDelayMs) {
        armTurnEndTimer(slot, run, targetChatId, turnsBefore, turnEndedAt);
        return;
      }
      deps.logger?.info?.("cloud_phone.stopped_after_agent_turn", { phoneId: run.phoneId, slot, delayMs: postReadDelayMs });
      addBounded(stoppedHere, run.phoneId, RECENT_PHONES_LIMIT);
      // stopRun logs its own failure and answers false; the phone is still up then.
      void stopRun(run).then((stopped) => { if (!stopped) stoppedHere.delete(run.phoneId); });
    })(), remainingMs);
    timer.unref?.();
    turnEndStopsBySlot.set(slot, {
      timer,
      phoneId: run.phoneId,
      chatSessionId: targetChatId,
      turnsBefore,
      turnEndedAt,
      scheduledDelayMs: desiredDelayMs,
    });
  }

  function rearmPendingTurnEndStops(onlyPhoneId?: string): void {
    for (const [slot, pending] of [...turnEndStopsBySlot]) {
      if (onlyPhoneId && pending.phoneId !== onlyPhoneId) continue;
      const run = liveRunFor(slot);
      if (
        !run
        || run.phoneId !== pending.phoneId
        || run.holderChatSessionId !== pending.chatSessionId
        || personViewed.has(run.phoneId)
        || (turnStarts.get(pending.chatSessionId) ?? 0) !== pending.turnsBefore
      ) {
        clearTimeout(pending.timer);
        turnEndStopsBySlot.delete(slot);
        continue;
      }
      const desiredDelayMs = turnEndStopDelayMs(run.phoneId);
      if (desiredDelayMs === pending.scheduledDelayMs) continue;
      armTurnEndTimer(slot, run, pending.chatSessionId, pending.turnsBefore, pending.turnEndedAt);
    }
  }

  const noteViewerActivity = (phoneId: string): void => {
    viewerActivityAtByPhone.delete(phoneId);
    viewerActivityAtByPhone.set(phoneId, Date.now());
    if (viewerActivityAtByPhone.size > RECENT_PHONES_LIMIT) {
      viewerActivityAtByPhone.delete(viewerActivityAtByPhone.keys().next().value as string);
    }
    rearmPendingTurnEndStops(phoneId);
  };

  function scheduleTurnEndForSlot(slot: string, targetChatId: string): void {
    const run = liveRunFor(slot);
    if (!run || run.holderChatSessionId !== targetChatId || personViewed.has(run.phoneId)) return;
    if (run.phone.summary?.personAt != null) {
      addBounded(personViewed, run.phoneId, RECENT_PHONES_LIMIT);
      return;
    }
    if (buildProgressByPhone.has(run.phoneId) || slotHasProjectWork(slot)) {
      deferTurnEndForSlot(slot, targetChatId);
      return;
    }
    const turnsBefore = turnStarts.get(targetChatId) ?? 0;
    const existing = turnEndStopsBySlot.get(slot);
    if (existing && existing.phoneId === run.phoneId && existing.chatSessionId === targetChatId && existing.turnsBefore === turnsBefore) {
      if (turnEndStopDelayMs(run.phoneId) !== existing.scheduledDelayMs) {
        armTurnEndTimer(slot, run, targetChatId, turnsBefore, existing.turnEndedAt);
      }
      return;
    }
    armTurnEndTimer(slot, run, targetChatId, turnsBefore, Date.now());
  }
  const reevaluateDeferredTurnEnd = (slot: string): void => {
    const chats = deferredTurnEndBySlot.get(slot);
    if (chats?.size) {
      deferredTurnEndBySlot.delete(slot);
      for (const deferredChatId of chats) {
        scheduleTurnEndForSlot(slot, deferredChatId);
      }
    }
    const run = liveRunFor(slot);
    const holder = run?.holderChatSessionId;
    if (holder && completedTurnGenByChat.get(holder) === (turnStarts.get(holder) ?? 0)) {
      scheduleTurnEndForSlot(slot, holder);
    }
  };
  const withProjectWork = async <T,>(slot: string, run: () => Promise<T>): Promise<T> => {
    projectWorkBySlot.set(slot, (projectWorkBySlot.get(slot) ?? 0) + 1);
    try {
      return await run();
    } finally {
      const next = (projectWorkBySlot.get(slot) ?? 1) - 1;
      if (next <= 0) {
        projectWorkBySlot.delete(slot);
        reevaluateDeferredTurnEnd(slot);
      } else {
        projectWorkBySlot.set(slot, next);
      }
    }
  };
  const BUILD_PROGRESS_EMIT_MIN_INTERVAL_MS = 1_000;
  const buildProgressEmitStateByPhone = new Map<string, { at: number; tool: string; line: string | null; logLink: string | null; timer?: ReturnType<typeof setTimeout> }>();
  const clearBuildProgressEmitState = (phoneId: string): void => {
    const state = buildProgressEmitStateByPhone.get(phoneId);
    if (state?.timer) clearTimeout(state.timer);
    buildProgressEmitStateByPhone.delete(phoneId);
  };
  const buildProgress = (phone: Held, progress: CloudPhoneBuildProgress | null): void => {
    const slot = slotOf(phone);
    if (!progress) {
      const had = buildProgressByPhone.delete(phone.phoneId);
      clearBuildProgressEmitState(phone.phoneId);
      reevaluateDeferredTurnEnd(slot);
      if (had) emitStatusChanged(slot);
      return;
    }
    const prev = buildProgressByPhone.get(phone.phoneId);
    buildProgressByPhone.set(phone.phoneId, progress);
    const emitState = buildProgressEmitStateByPhone.get(phone.phoneId);
    // Emit immediately when build presence or tool changes.
    if (!prev || !emitState || prev.tool !== progress.tool) {
      if (emitState?.timer) clearTimeout(emitState.timer);
      buildProgressEmitStateByPhone.set(phone.phoneId, {
        at: Date.now(),
        tool: progress.tool,
        line: progress.line,
        logLink: progress.logLink,
      });
      emitStatusChanged(slot);
      return;
    }
    // Dedupe identical progress line updates.
    if (emitState.line === progress.line && emitState.logLink === progress.logLink) {
      return;
    }
    // Throttle non-state-changing progress line updates to >= 1000ms.
    const elapsed = Date.now() - emitState.at;
    if (elapsed >= BUILD_PROGRESS_EMIT_MIN_INTERVAL_MS) {
      if (emitState.timer) {
        clearTimeout(emitState.timer);
        emitState.timer = undefined;
      }
      emitState.at = Date.now();
      emitState.tool = progress.tool;
      emitState.line = progress.line;
      emitState.logLink = progress.logLink;
      emitStatusChanged(slot);
      return;
    }
    if (!emitState.timer) {
      emitState.timer = setTimeout(() => {
        emitState.timer = undefined;
        const latest = buildProgressByPhone.get(phone.phoneId);
        if (!latest) return;
        if (latest.tool === emitState.tool && latest.line === emitState.line && latest.logLink === emitState.logLink) return;
        emitState.at = Date.now();
        emitState.tool = latest.tool;
        emitState.line = latest.line;
        emitState.logLink = latest.logLink;
        emitStatusChanged(slot);
      }, BUILD_PROGRESS_EMIT_MIN_INTERVAL_MS - elapsed);
      emitState.timer.unref?.();
    }
  };
  const driverContext = {
    fetcher,
    logger: deps.logger,
    touched,
    client: provider,
    buildProgress,
    runnerBuild: (phone: Held) => beginRunnerBuild(phoneCommand(slotOf(phone)), phone.account, liveRunFor(slotOf(phone))?.holderChatSessionId ?? null),
  };
  const drivers: Record<CloudPhoneProvider, CloudPhoneDriver> = {
    nomac: createNomacDriver(driverContext),
    revyl: createRevylDriver(driverContext),
  };
  const driverOf = (phone: Held): CloudPhoneDriver => drivers[phone.provider];
  const artifacts = createPhoneArtifacts(driverContext);

  /**
   * The account signed in now. After a sign-out or a switch to another account
   * the held phone is dropped, never driven. The client is made fresh per call,
   * so its account names it.
   */
  function accountChanged(account: string | null): void {
    let droppedAny = false;
    for (const [slot, phone] of [...heldBySlot]) {
      if (phone.account !== account) {
        droppedAny = true;
        setHeld(slot, null);
      }
    }
    if (droppedAny) {
      for (const preview of expoBySlot.values()) {
        void preview.stop().catch(() => deps.logger?.warn?.("expo.cloud_metro_stop_failed"));
      }
      for (const [key, entry] of [...tunnels]) {
        if (!entry.phone || entry.phone.account !== account) stopTunnel(key, entry);
      }
    }
    for (const [slot, run] of [...liveRunBySlot]) {
      if (run.account !== account) {
        liveRunBySlot.delete(slot);
        const pendingStop = turnEndStopsBySlot.get(slot);
        if (pendingStop && pendingStop.phoneId === run.phoneId) {
          clearTimeout(pendingStop.timer);
          turnEndStopsBySlot.delete(slot);
        }
      }
    }
  }
  const stopWatchingAccount = deps.watchAccount?.(accountChanged);

  async function currentAccount(): Promise<string | null> {
    const account = accountOf(await deps.provider());
    accountChanged(account);
    return account;
  }

  /** Tells a chat, at most once per phone and kind. A notice never fails a phone call. */
  function announce(phoneId: string, kind: "start" | "end", chatSessionId: string, message: string): void {
    const key = `${phoneId}:${kind}`;
    if (announced.has(key)) return;
    announced.add(key);
    if (announced.size > ANNOUNCED_LIMIT) announced.delete(announced.values().next().value as string);
    try {
      deps.notifyChat?.(chatSessionId, message);
    } catch (error) {
      deps.logger?.warn?.("cloud_phone.chat_notice_failed", { kind, error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** The phone reads ready: the chat whose call started it is told, once. */
  function announceStart(started: CloudPhoneRun<Held>): void {
    started.readyAt ??= Date.now();
    if (started.chatSessionId && started.startLine) announce(started.phoneId, "start", started.chatSessionId, started.startLine);
    started.startLine = null;
    emitStatusChanged(slotOf(started.phone));
  }

  /** The run is over: tells the chat its start was told to, once. `stopped` is a stop this brain asked for. */
  function announceEnd(ended: CloudPhoneRun<Held>, end: CloudPhoneRunEnd | "stopped"): void {
    const slot = slotOf(ended.phone);
    if (liveRunFor(slot) === ended) liveRunBySlot.delete(slot);
    const pendingStop = turnEndStopsBySlot.get(slot);
    if (pendingStop && pendingStop.phoneId === ended.phoneId) {
      clearTimeout(pendingStop.timer);
      turnEndStopsBySlot.delete(slot);
    }
    clearHeldIfSame(ended.phone);
    clearBuildProgressEmitState(ended.phoneId);
    buildProgressByPhone.delete(ended.phoneId);
    // Its recording went with it: the chat no longer reads as recording.
    const endedTrack = recordingTracks.get(ended.phoneId);
    if (endedTrack) {
      demoTrackRegistry.discard(endedTrack.key);
      recordingTracks.delete(ended.phoneId);
    }
    emitStatusChanged(slot);
    if (!ended.chatSessionId || !announced.has(`${ended.phoneId}:start`)) return;
    announce(ended.phoneId, "end", ended.chatSessionId, cloudPhoneEndLine(ended, end));
  }

  /**
   * The run's phone is no longer the account's live one: reads it with its own
   * token for why. Told only when it surely ended (it reads ended or gone, or
   * another phone replaced it); a phone the server couldn't read just now
   * still runs. `known`: the server already reads it ended, with its reason;
   * the session read adds when.
   */
  async function settleEnd(ended: CloudPhoneRun<Held>, replaced: boolean, known?: CloudPhoneRunEnd): Promise<void> {
    const read = await driverOf(ended.phone).read(ended.phone).catch((error: unknown) => {
      // Unread: the run stays open, and a later read settles it.
      deps.logger?.warn?.("cloud_phone.end_read_failed", { error: error instanceof Error ? error.message : String(error) });
      return null;
    });
    if (read?.state === "ended") return announceEnd(ended, { why: read.end.why ?? known?.why ?? null, at: read.end.at });
    if (known) return announceEnd(ended, known);
    if (read?.state === "starting" || read?.state === "ready") return;
    // Not unreadable: a phone busy with another call still runs.
    if (replaced || read?.state === "gone") announceEnd(ended, { why: null, at: null });
  }


  function hold(
    start: CloudPhoneStart,
    client: CloudProvider,
    chatSessionId: string | null,
    origin: object | null = null,
    slot = CLOUD_PHONE_DEFAULT_SLOT,
    startedAppContext?: { appPackage?: string; buildVersion?: string } | null,
  ): Held {
    const effectiveSlot = start.phone.slot ?? slot;
    const prevHeld = heldFor(effectiveSlot);
    const prevRun = liveRunFor(effectiveSlot);
    // The same live phone held again (a token refresh, a build's start): its fold, rotation and sizes stay as they are.
    const same = [prevHeld, prevRun?.phone].find((phone) => phone?.phoneId === start.phone.id && phone.account === accountOf(client)) ?? null;
    const effectiveAppContext = same
      ? same.startedAppContext
      : start.reused
        ? undefined
        : startedAppContext;
    const phone: Held = {
      account: accountOf(client),
      phoneId: start.phone.id,
      ...(effectiveSlot !== CLOUD_PHONE_DEFAULT_SLOT ? { slot: effectiveSlot } : {}),
      renewBy: start.token.expiresAt,
      device: String(start.phone.device),
      minutes: start.minutes,
      checkedAt: 0,
      points: same?.points ?? start.points ?? null,
      // A Duo boots closed, on its outer screen (both providers).
      ...(start.phone.device === "iphone-duo" ? { fold: same?.fold ?? "closed" } : {}),
      ...(same?.rotated !== undefined ? { rotated: same.rotated } : {}),
      ...(same?.panel !== undefined ? { panel: same.panel } : {}),
      ...(effectiveAppContext !== undefined ? { startedAppContext: effectiveAppContext } : {}),
      summary: { ...start.phone },
      // A server from before Revyl names none: NoMac.
      ...(start.provider === "revyl"
        ? { provider: "revyl" as const }
        : { provider: "nomac" as const, token: start.token.token, apiBase: start.apiBase.replace(/\/+$/, "") }),
    };
    const heldChanged = !prevHeld
      || prevHeld.phoneId !== phone.phoneId
      || prevHeld.account !== phone.account
      || prevHeld.device !== phone.device
      || prevHeld.provider !== phone.provider
      || prevHeld.summary?.state !== phone.summary?.state
      || !prevRun
      || prevRun.phoneId !== phone.phoneId
      || prevRun.account !== phone.account;
    setHeld(effectiveSlot, phone);
    const existingRun = liveRunFor(effectiveSlot);
    if (existingRun?.phoneId === phone.phoneId && existingRun.account === phone.account) existingRun.phone = phone;
    // A reused phone was started by someone else: nobody is told of it.
    else liveRunBySlot.set(effectiveSlot, { phoneId: phone.phoneId, ...(start.phone.idleSeconds ? { idleSeconds: start.phone.idleSeconds } : {}), account: phone.account, chatSessionId: start.reused ? null : chatSessionId, origin: start.reused ? null : origin, readyAt: start.phone.readyAt, lastActivityAt: null, heldAt: Date.now(), phone, startLine: start.reused ? null : cloudPhoneStartLine(start) });
    if (heldChanged) emitStatusChanged(effectiveSlot);
    return phone;
  }


  /** The phone's state, including whether a failed read confirms it is gone. */
  async function readPhone(phone: Held): Promise<CloudPhoneRead> {
    const read = await driverOf(phone).read(phone);
    if (read.state === "gone" || read.state === "unreadable") {
      deps.logger?.warn?.("cloud_phone.call_failed", { doing: "Reading the cloud iPhone", code: read.code, provider: phone.provider });
    }
    return read;
  }

  async function waitUntilReady(phone: Held, cancelled: () => boolean): Promise<void> {
    const slot = slotOf(phone);
    const by = Date.now() + READY_WAIT_MS;
    let pollAttempt = 0;
    while (!cancelled()) {
      const read = await readPhone(phone);
      if (cancelled()) return; // The caller cleans up this exact phone.
      // A phone that still starts can be too busy to say so: asked again until it says that it is ready.
      if (read.state === "ready" && !read.busy) return;
      if (read.state === "gone" || read.state === "unreadable") {
        throw new CloudPhoneError(`Reading the cloud iPhone failed (${read.code}).`, read.code);
      }
      if (read.state === "ended") {
        clearHeldIfSame(phone);
        const run = liveRunFor(slot);
        if (run?.phoneId === phone.phoneId) announceEnd(run, read.end);
        throw new CloudPhoneError(`The cloud iPhone ended before it was ready (${read.end.why ?? "ended"}).`, "phone_ended");
      }
      if (Date.now() >= by) throw new CloudPhoneError("No cloud iPhone was free within 6 minutes. Try again soon.", "phone_queue_timeout");
      const pollMs = WAIT_READY_POLL_STEPS_MS[Math.min(pollAttempt++, WAIT_READY_POLL_STEPS_MS.length - 1)]!;
      await sleep(pollMs);
    }
  }

  /** Checks that a held/reused phone supports all requested abilities and (for Revyl `deviceState`) matching app context. */
  function assertPhoneMatchesNeeds(
    phone: Held,
    requestedNeeds: readonly CloudPhoneAbility[],
    requestedApp?: { appPackage?: string; buildVersion?: string },
  ): Held {
    const [lacked] = cloudPhoneLacks(phone.provider, requestedNeeds);
    if (lacked) throw new CloudPhoneError(lacksSentence(lacked), "phone_lacks");
    const wantsContext = requestedNeeds.includes("deviceState")
      && phone.provider === "revyl"
      && Boolean(requestedApp?.appPackage || requestedApp?.buildVersion);
    if (wantsContext) {
      const ctx = phone.startedAppContext;
      const stopHint = `${BRAND.CLI} apple stop --machine cloud`;
      if (!ctx) {
        throw new CloudPhoneError(
          `This cloud iPhone is already running without confirmed app context for device-state diagnostics. Stop it (${stopHint}) and run the command again.`,
          "phone_lacks",
        );
      }
      const pkgMismatch = Boolean(requestedApp?.appPackage && ctx.appPackage && ctx.appPackage !== requestedApp.appPackage);
      const buildMismatch = Boolean(requestedApp?.buildVersion && ctx.buildVersion && ctx.buildVersion !== requestedApp.buildVersion);
      if (pkgMismatch || buildMismatch) {
        throw new CloudPhoneError(
          `This cloud iPhone was started for a different app context than requested for device-state diagnostics. Stop it (${stopHint}) and run the command again.`,
          "phone_lacks",
        );
      }
    }
    return phone;
  }

  /** The refusal of a command that needs a phone already up. Its app, if any, went with the last phone. */
  function phoneIsOff(slot: string, needs: readonly CloudPhoneAbility[]): string {
    const options = `--machine cloud${needs.length ? ` --needs ${needs.join(",")}` : ""}${slot === CLOUD_PHONE_DEFAULT_SLOT ? "" : ` --slot ${slot}`}`;
    return `The cloud iPhone is off, and this command needs one that runs. No phone was started. To build and open your app on a new one: ${BRAND.CLI} apple launch ${options}. For a phone with no app: ${BRAND.CLI} apple start ${options}.`;
  }

  /** Asks the command's gate before anything that uses credits starts; its refusal is remembered (`refusedByGate`). */
  const askGate = (gate: CloudPhoneStartGate, command: PhoneCommand, what: { device?: CloudPhoneDevice | null; attach?: boolean; build?: boolean }): Promise<CloudPhoneStartApprovalSlot | null> =>
    gate({ device: null, ...what, slot: command.slot, generation: command.generation, check: command.check }).catch((error: unknown) => {
      command.check();
      if (error instanceof Error) refusedByGate.add(error);
      throw error;
    });

  /**
   * The account's ready phone for `slot`, started when there is none; `chatSessionId` is the agent chat told of a new one.
   * `account`: the account the command began under (a retry's), refused when another is signed in now.
   */
  async function ensure({ device, chatSessionId = null, needs = [], builds = [], account: began, origin = null, slot = CLOUD_PHONE_DEFAULT_SLOT, command = phoneCommand(slot), appPackage, buildVersion, artifact, onlyRunning = false }: {
    command?: PhoneCommand;
    device?: CloudPhoneDevice;
    chatSessionId?: string | null;
    needs?: readonly CloudPhoneAbility[];
    /** Build tools the project needs: the server is always asked, since it may move the phone to a provider that has them. */
    builds?: readonly CloudPhoneBuildNeed[];
    account?: string | null;
    /** The command asking: a phone this start makes is marked its own (`CloudPhoneRun.origin`). */
    origin?: object | null;
    /** Optional slot for tester multi-slot concurrency (default `"default"`). */
    slot?: string;
    /** Optional target iOS bundle identifier so Revyl initializes `device_state` capture at session boot. */
    appPackage?: string;
    /** Optional pre-built Revyl build version UUID so Revyl can attach app metadata with `skip_app_install`. */
    buildVersion?: string;
    /** An app for the server to put on a phone this starts. One already up gets it from the install that follows. */
    artifact?: CloudPhoneArtifact;
    /** The command only uses a phone already up (or starting): with none, it is refused and no paid phone starts. */
    onlyRunning?: boolean;
  } = {}): Promise<Held> {
    const switched = (): CloudPhoneError => new CloudPhoneError(`The ${BRAND.NAME} account changed while the cloud iPhone was in use. Try again.`, "no_account");
    const account = await currentAccount();
    command.check();
    if (began !== undefined && account !== began) throw switched();
    // The running phone can't do what is needed: said before any call (the server says the same of one started elsewhere).
    const requestedApp = appPackage || buildVersion
      ? { ...(appPackage ? { appPackage } : {}), ...(buildVersion ? { buildVersion } : {}) }
      : undefined;
    const able = (phone: Held): Held => {
      command.check();
      return assertPhoneMatchesNeeds(phone, needs, requestedApp);
    };
    const heldNow = heldFor(slot);
    const runAtStart = liveRunFor(slot);
    if (heldNow && !builds.length && heldNow.renewBy - Date.now() > TOKEN_REFRESH_MARGIN_MS && (!device || heldNow.device === device)) {
      if (Date.now() - heldNow.checkedAt < READY_TRUST_MS) return able(heldNow);
      // A held phone may have stopped on its own (idle, its time limit): read it.
      const phone = heldNow;
      const read = await readPhone(phone).catch(() => null);
      // Only for the phone still held, of the account still signed in: a
      // stop, a new start or a sign-out during the read wins over its answer.
      if (read?.state === "ready" && heldFor(slot) === phone && phone.account === (await currentAccount())) {
        phone.checkedAt = Date.now();
        // Its first readiness read failed: the start is told now.
        // (A read is not use: NoMac's idle clock runs on, so lastActivityAt stays.)
        const run = liveRunFor(slot);
        if (run?.phoneId === phone.phoneId && run.startLine) announceStart(run);
        return able(phone);
      }
      if (heldFor(slot) === phone && (read?.state === "gone" || read?.state === "ended")) setHeld(slot, null);
      // It stopped on its own: the chat told of its start is told now.
      const run = liveRunFor(slot);
      if (read?.state === "ended" && run?.phoneId === phone.phoneId) announceEnd(run, read.end);
    }
    /**
     * The slot's start under way when this caller can't use it, to wait for in a loop. Another account's start is not
     * its phone. One that names build tools asks the server itself (it may swap the phone). And an attach fails when
     * the phone just ended, where this caller may start one. Checked with no `await` before the caller's own start is
     * set, so two callers never pass each other.
     */
    const othersStart = (): Promise<unknown> | null => {
      command.check();
      const other = startingBySlot.get(slot);
      // Let an older start finish its exact-ID cleanup before a new command starts.
      // A reconnect can expire at another wait's deadline. Reuse its phone if it succeeds,
      // but let this caller make its own attempt if that deadline wins.
      if (!other || (other.attachBy === undefined && other.generation === command.generation && other.account === account && !builds.length && (onlyRunning || !other.attach))) return null;
      return other.phone.catch(() => undefined);
    };
    for (let other = othersStart(); other; other = othersStart()) await other;
    /** No phone runs here, says the server: the one this brain took has ended, so its chat hears it now. */
    const isOff = async (known?: CloudPhoneRunEnd): Promise<CloudPhoneError> => {
      const run = liveRunFor(slot);
      if (run && run === runAtStart && run.account === account) await settleEnd(run, false, known);
      return new CloudPhoneError(phoneIsOff(slot, needs), "phone_not_running");
    };
    // Read first, so that nobody is asked to approve a start that never comes. The server knows a phone that another machine started.
    if (onlyRunning && !startingBySlot.get(slot)) {
      const client = await provider();
      const state = await client.phoneState!(slotOpt(slot));
      command.check();
      // Another account's answer says nothing of this one's phone.
      if (accountOf(client) !== account || (await currentAccount()) !== account) throw switched();
      const live = state.phone;
      const heldSince = heldFor(slot);
      // Unreadable: it may still run, so the server answers the attach itself. Held since this read began: it runs.
      if ((live ? live.state === "ended" : !state.unreadable) && !startingBySlot.get(slot)
        && !(heldSince && heldSince !== heldNow && heldSince.account === account)) {
        throw await isOff(live && live.id === runAtStart?.phoneId ? { why: live.endReason, at: null } : undefined);
      }
      for (let other = othersStart(); other; other = othersStart()) await other;
    }
    if (!startingBySlot.get(slot)) {
      const gate = startApprovalContext.getStore() ?? null;
      let approvalSlot: CloudPhoneStartApprovalSlot | null = null;
      if (gate) {
        approvalSlot = await askGate(gate, command, { device: device ?? null, ...(onlyRunning ? { attach: true } : {}) });
      }
      try {
        for (let other = othersStart(); other; other = othersStart()) await other;
        // Another caller (or a sibling we waited on inside `gate`) may now hold
        // a ready phone for this account, or have started one already.
        const freshHeld = heldFor(slot);
        if (freshHeld?.account === account && !builds.length && freshHeld.renewBy - Date.now() > TOKEN_REFRESH_MARGIN_MS && (!device || freshHeld.device === device) && Date.now() - freshHeld.checkedAt < READY_TRUST_MS) {
          if ((await currentAccount()) !== account) throw switched();
          return able(freshHeld);
        }
        if (!startingBySlot.get(slot)) {
          const approval = approvalSlot;
          approvalSlot = null;
          const starter = (async () => {
            try {
              const client = await provider();
              // Signed out or switched while this waited: the start is never sent under another account.
              if (accountOf(client) !== account) throw new CloudPhoneError(`The ${BRAND.NAME} account changed while the cloud iPhone started. Try again.`, "no_account");
              // Another machine's start for this account is in flight: asked again until it holds the live phone.
              const startOnce = async (): Promise<CloudPhoneStart> => {
                const by = Date.now() + START_BUSY_WAIT_MS;
                let busyAttempt = 0;
                for (;;) {
                  command.check();
                  try {
                    return await client.phoneStart!({
                      // The phone may have ended since the read above: the server then refuses, and starts none.
                      ...(onlyRunning ? { attach: true } : {}),
                      ...(device ? { device } : {}),
                      ...(needs.length ? { needs } : {}),
                      ...(builds.length ? { builds } : {}),
                      ...(typeof approval?.maxMinutes === "number" && Number.isFinite(approval.maxMinutes) && approval.maxMinutes >= 1 ? { maxMinutes: Math.floor(approval.maxMinutes) } : {}),
                      ...(typeof approval?.dailyCapMinutes === "number" && Number.isFinite(approval.dailyCapMinutes) && approval.dailyCapMinutes >= 1 ? { dailyCapMinutes: Math.floor(approval.dailyCapMinutes) } : {}),
                      ...(appPackage ? { appPackage } : {}),
                      ...(buildVersion ? { buildVersion } : {}),
                      ...(artifact ? { artifact } : {}),
                      ...slotOpt(slot),
                    }, command.check);
                  } catch (error) {
                    command.check();
                    const busyPollMs = START_BUSY_POLL_STEPS_MS[Math.min(busyAttempt++, START_BUSY_POLL_STEPS_MS.length - 1)]!;
                    if (!(error instanceof CloudProviderError) || error.code !== "phone_starting" || Date.now() + busyPollMs > by) throw error;
                    await sleep(busyPollMs);
                  }
                }
              };
              const start = await startOnce().catch(async (error: unknown) => {
                if (error instanceof CloudProviderError && error.code === "build_not_found" && artifact?.kind === "simulator") throw forgetBuild(artifact.versionId);
                // The account's running phone (started on another machine) lacks a need: the agent decides to stop it.
                // With build tools in play the server's sentence already names both what builds and what's lacking.
                if (!(error instanceof CloudProviderError) || error.code !== "phone_lacks" || !needs[0] || builds.length) throw error;
                // Name the need it lacks, read from the running phone (the first need when it can't be read).
                const running = await client.phoneState!(slotOpt(slot)).then((state) => state.phone?.provider, () => undefined);
                throw new CloudPhoneError(lacksSentence((running && cloudPhoneLacks(running, needs)[0]) || needs[0]), "phone_lacks");
              });
              approval?.started?.();
              if (command.cancelled()) {
                if (!start.reused) {
                  await client.phoneStop?.({ phoneId: start.phone.id, ...slotOpt(slot) }).catch((error: unknown) => {
                    deps.logger?.warn?.("cloud_phone.cancelled_start_stop_failed", { phoneId: start.phone.id, slot, error: error instanceof Error ? error.message : String(error) });
                  });
                }
                command.check();
              }
              const previous = liveRunFor(slot);
              const phone = hold(start, client, chatSessionId, origin, slot, requestedApp ?? null);
              if (artifact && start.artifact) phone.startedInstall = { artifact, install: start.artifact };
              // A spend-capped session must never quietly auto-extend past its daily budget.
              if (
                (typeof approval?.maxMinutes === "number" && Number.isFinite(approval.maxMinutes) && approval.maxMinutes >= 1)
                || (typeof approval?.dailyCapMinutes === "number" && Number.isFinite(approval.dailyCapMinutes) && approval.dailyCapMinutes >= 1)
              ) {
                addBounded(extendExhausted, phone.phoneId, RECENT_PHONES_LIMIT);
              }
              deps.logger?.info?.("cloud_phone.held", { phoneId: phone.phoneId, slot, reused: start.reused, minutesLeft: start.minutes.left });
              // A new phone replaced the one this brain took: that one ended.
              const currentRun = liveRunFor(slot);
              if (previous && previous !== currentRun && previous.account === phone.account) await settleEnd(previous, true);
              await waitUntilReady(phone, command.cancelled);
              if (command.cancelled()) {
                // Deadline-only expiry fails this reconnect without evicting a reused shared phone or active tunnels.
                if (command.stopped() || !start.reused) clearHeldIfSame(phone);
                if (!start.reused) {
                  await client.phoneStop?.({ phoneId: phone.phoneId, ...slotOpt(slot) }).catch((error: unknown) => {
                    deps.logger?.warn?.("cloud_phone.cancelled_start_stop_failed", { phoneId: phone.phoneId, slot, error: error instanceof Error ? error.message : String(error) });
                  });
                }
                command.check();
              }
              phone.checkedAt = Date.now();
              const activeRun = liveRunFor(slot);
              if (phone.summary) {
                phone.summary = { ...phone.summary, state: "ready", readyAt: activeRun?.readyAt ?? phone.summary.readyAt ?? phone.checkedAt };
              }
              if (activeRun?.phoneId === phone.phoneId) {
                if (!start.reused) activeRun.lastActivityAt = Date.now();
                announceStart(activeRun);
              }
              return phone;
            } finally {
              approval?.release();
            }
          })().finally(() => { if (startingBySlot.get(slot)?.phone === starter) startingBySlot.delete(slot); });
          startingBySlot.set(slot, { generation: command.generation, attachBy: command.attachBy, account, ...(device ? { device } : {}), ...(onlyRunning ? { attach: true } : {}), phone: starter });
        }
      } finally {
        approvalSlot?.release();
      }
    }
    const starting = startingBySlot.get(slot)!;
    const phone = await starting.phone.catch(async (error: unknown) => {
      command.check();
      const code = error instanceof CloudProviderError || error instanceof CloudPhoneError ? error.code : null;
      throw starting.attach && (code === "phone_not_running" || code === "phone_ended") ? await isOff() : error;
    });
    // Signed out or switched while it started: never hand this phone to another account.
    if (phone.account !== account || phone.account !== (await currentAccount())) throw new CloudPhoneError(`The ${BRAND.NAME} account changed while the cloud iPhone started. Try again.`, "no_account");
    if (began !== undefined && phone.account !== began) throw switched();
    if (device && phone.device !== device) {
      throw new CloudPhoneError(
        `A cloud iPhone (${phone.device}) is already running${slot !== CLOUD_PHONE_DEFAULT_SLOT ? ` on slot ${slot}` : ""}. Run ${BRAND.CLI} apple stop${slot !== CLOUD_PHONE_DEFAULT_SLOT ? ` --slot ${slot}` : ""} first before starting ${device}.`,
        "phone_running",
      );
    }
    // Another caller's start (no needs) may have made this one: the server checked only that caller's needs.
    return able(phone);
  }


  /**
   * Runs one command on the account's ready phone with its own driver. The
   * phone ended between the check and the command's first call (idle, its
   * limit): once more on a fresh one (`onlyRunning`: only on one that runs).
   */
  async function withPhone<T>(
    chatSessionId: string | null,
    run: (phone: Held, driver: CloudPhoneDriver) => Promise<T>,
    need?: CloudPhoneAbility | readonly CloudPhoneAbility[],
    build: { builds?: readonly CloudPhoneBuildNeed[]; account?: string | null; device?: CloudPhoneDevice; slot?: string; command?: PhoneCommand; appPackage?: string; buildVersion?: string; artifact?: CloudPhoneArtifact; onlyRunning?: boolean; retryBy?: () => number | undefined } = {},
  ): Promise<T> {
    const slot = build.slot ?? CLOUD_PHONE_DEFAULT_SLOT;
    const command = build.command ?? phoneCommand(slot);
    const needs: readonly CloudPhoneAbility[] = typeof need === "string" ? [need] : need ? cloudPhoneAbilitiesOf(need) : [];
    const phone = await ensure({ chatSessionId, needs, ...build, slot, command });
    command.check();
    noteHolder(phone, chatSessionId);
    noteChatPhone(chatSessionId, phone.phoneId);
    try {
      const result = await run(phone, driverOf(phone));
      maybeAutoExtend(phone, result);
      return result;
    } catch (error) {
      if (!(error instanceof CloudPhoneGoneError)) throw await stoppedDuringCall(phone, error, build.retryBy?.());
      // Gone because it was stopped here: never started again behind the stop.
      if (stoppedHere.has(phone.phoneId)) throw new CloudPhoneError("The cloud iPhone was stopped while this ran, so it didn't finish.", "phone_stopped");
      clearHeldIfSame(phone);
      // Only for the account the command began under: after a switch, never on the new account's phone.
      command.check();
      const by = build.retryBy?.();
      const recovering = ensure({
        command: by === undefined ? command : phoneCommand(slot, by),
        chatSessionId,
        needs,
        builds: build.builds ?? [],
        account: phone.account,
        slot,
        ...(build.device ? { device: build.device } : {}),
        ...(build.appPackage ? { appPackage: build.appPackage } : {}),
        ...(build.buildVersion ? { buildVersion: build.buildVersion } : {}),
        ...(build.artifact ? { artifact: build.artifact } : {}),
        ...(build.onlyRunning ? { onlyRunning: true } : {}),
      });
      const fresh = by === undefined ? await recovering : await withDeadline(recovering, by - Date.now(), recoveryExpired);
      command.check();
      noteHolder(fresh, chatSessionId);
      noteChatPhone(chatSessionId, fresh.phoneId);
      try {
        const result = await run(fresh, driverOf(fresh));
        maybeAutoExtend(fresh, result);
        return result;
      } catch (freshError) {
        throw await stoppedDuringCall(fresh, freshError, build.retryBy?.());
      }
    }
  }

  type StepBatch = { check: () => void; completed: boolean; waitBy?: number };

  /**
   * Steps one at a time, when DAEX has to act between them: while a recording
   * runs, each tap's point is read from the screen just before it (about a
   * second a tap; the provider acts on a label without saying where, and the
   * demo draws a ring there; a step whose point can't be found still runs,
   * with no ring); an exact wait (`exactWaitStep`) is polled here.
   */
  async function actStepByStep(phone: Held, driver: CloudPhoneDriver, steps: string[], ringKey: string | null, batch: StepBatch): Promise<CloudPhoneToolAnswer> {
    const lines: string[] = [];
    let last: CloudPhoneToolAnswer | null = null;
    for (const step of steps) {
      batch.check();
      const wait = exactWaitStep(step);
      if (wait) {
        // Reconnecting during the first read doesn't grant the same wait a fresh deadline.
        batch.waitBy ??= Date.now() + Math.ceil(wait.seconds * 1_000);
        last = await waitForExactLabel(phone, driver, wait, batch.waitBy, batch.check);
        batch.waitBy = undefined;
      } else {
        if (ringKey && isTapStep(step)) {
          const at = await tapPointOf(phone, driver, step).catch(() => null);
          batch.check();
          if (at) demoTrackRegistry.note(ringKey, { kind: "tap", by: "agent", x: at.x, y: at.y, ...(at.label ? { label: at.label } : {}) });
        }
        last = await driver.act(phone, [step], { check: batch.check });
      }
      if (last.failed) break;
      batch.completed = true;
      lines.push(`✓ ${step}`);
    }
    const answer = last!;
    return { ...answer, text: answer.failed ? [...lines, answer.text].join("\n") : `${lines.join("\n")}\n${answer.text}` };
  }

  async function waitForExactLabel(phone: Held, driver: CloudPhoneDriver, wait: { label: string; seconds: number }, by: number, check: () => void): Promise<CloudPhoneToolAnswer> {
    const wanted = wait.label.trim();
    let stopNotice: string | null = null;
    while (Date.now() < by) {
      check();
      let seen: CloudPhoneToolAnswer;
      try {
        seen = await driver.look(phone, {}, { check, deadlineMs: by });
      } catch (error) {
        check();
        if (Date.now() >= by) {
          const isTimeout = (error instanceof CloudPhoneError && (error.code === "tool_timeout" || error.code === "install_timeout"))
            || (error instanceof CloudProviderError && error.code === "timeout")
            || (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"));
          if (!isTimeout) {
            deps.logger?.warn?.("cloud_phone.exact_wait_look_failed", {
              provider: phone.provider,
              code: error instanceof CloudPhoneError || error instanceof CloudProviderError ? error.code : (error instanceof Error ? error.name : "unknown"),
            });
          }
          break;
        }
        throw error;
      }
      check();
      // A read the provider refused is its own failure, not "not there yet".
      if (seen.failed) return seen;
      stopNotice = seen.stopNotice;
      // A late match must not authorize the next action in the batch.
      const left = by - Date.now();
      if (left <= 0) break;
      if (parseScreenText(seen.text).some((element) => element.label.trim() === wanted)) {
        return { text: `${JSON.stringify(wanted)} is on the screen.`, failed: false, links: [], images: [], stopNotice };
      }
      await sleep(Math.min(EXACT_WAIT_POLL_MS, left));
    }
    return exactWaitTimeout(wait, stopNotice);
  }

  /** A tap step's point on the screen now, normalized to it; null when it can't be told. */
  async function tapPointOf(phone: Held, driver: CloudPhoneDriver, step: string): Promise<{ x: number; y: number; label: string | null } | null> {
    const size = screenPoints(phone);
    if (!size) return null;
    const target = readTarget(stepWords(step.trim())[1]!);
    if (target.by === "point") return { x: target.x / size.width, y: target.y / size.height, label: null };
    const seen = await driver.look(phone, {});
    const found = findElement({ app: null, width: size.width, height: size.height, elements: parseScreenText(seen.text), turned: null }, target);
    return found ? { x: found.x / size.width, y: found.y / size.height, label: found.label || null } : null;
  }

  /** The screen's size in points: as the provider said, else the model's (a Duo's by its fold). */
  function screenPoints(phone: Held): { width: number; height: number } | null {
    if (phone.points?.width && phone.points.height && !phone.rotated) return phone.points;
    if (phone.rotated) return null;
    if (phone.device === "iphone-duo" && phone.fold && phone.fold !== "closed") return DUO_OPEN_POINTS;
    return isCloudPhoneDevice(phone.device) ? CLOUD_PHONE_MODELS[phone.device].points : null;
  }

  /** A cloud recording started: its actions, steps and the chat's turns are noted from now. */
  function beginRecordingTrack(phoneId: string, chatSessionId: string | null, laneId: unknown, plain = false): void {
    const existing = recordingTracks.get(phoneId);
    if (existing) demoTrackRegistry.discard(existing.key);
    const key = cloudRecordingKey(phoneId);
    const startedAtMs = Date.now();
    demoTrackRegistry.begin(key, { surface: "apple", chatSessionId, laneId: typeof laneId === "string" && laneId.trim() ? laneId.trim() : null });
    recordingTracks.set(phoneId, { key, startedAtMs, plain });
    // A machine with no native engine fetches DAEX's ffmpeg now, so the stop doesn't wait on it.
    try {
      demoEngines().prepare?.();
    } catch (error) {
      deps.logger?.warn?.("cloud_phone.demo_prepare_failed", { error: error instanceof Error ? error.message : String(error) });
    }
  }

  /**
   * The stopped recording as a demo, as a Mac's simulator recording is made
   * one. The video is never lost: with no engine, or a render that fails, the
   * recording is filed as it came.
   */
  async function demoOfRecording(
    rawPath: string,
    outputPath: string,
    track: { key: string; startedAtMs: number; plain?: boolean } | null,
    stoppedAtMs: number,
    plainOverride?: boolean,
  ): Promise<{ path: string; demo: DemoArtifactMetadata | null }> {
    // The provider's video runs from its start answer to the stop: the track is measured from there.
    const wallMs = track ? Math.max(0, stoppedAtMs - track.startedAtMs) : 0;
    if (track) demoTrackRegistry.markFirstFrame(track.key, track.startedAtMs);
    const demoTrack = track ? demoTrackRegistry.end(track.key, { durationSeconds: wallMs / 1000, atMs: stoppedAtMs }) : null;
    const plain = plainOverride === true || track?.plain === true;
    try {
      const produced = await produceDemoVideo({ rawPath, outputPath, track: demoTrack, plain, engines: demoEngines().engines(), logger: demoLogger });
      if (path.resolve(produced.path) !== path.resolve(rawPath)) fs.rmSync(rawPath, { force: true });
      // A MOV filed as it came (no engine rendered it) keeps its own container name.
      let filed = produced.path;
      if (produced.engine === null && path.extname(rawPath).toLowerCase() === ".mov" && filed.toLowerCase().endsWith(".mp4")) {
        const movPath = `${filed.slice(0, -4)}.mov`;
        fs.renameSync(filed, movPath);
        filed = movPath;
      }
      return { path: filed, demo: produced.metadata };
    } catch (error) {
      // An empty or unfinished movie is never proof: the caller reports it failed.
      if (error instanceof DemoRecordingUnusableError) throw error;
      deps.logger?.warn?.("cloud_phone.demo_failed", { error: error instanceof Error ? error.message : String(error) });
      return { path: fs.existsSync(rawPath) ? rawPath : outputPath, demo: null };
    }
  }

  /**
   * A call that failed because its phone was stopped meanwhile (here, by the
   * person or an agent; on another machine; at its time limit or the end of
   * the credits) is an answer, not a defect: the same sentence, coded
   * `phone_stopped`. Any other failure, and one whose phone can't be read,
   * goes on unchanged. An idle stop mid-call is not a stop anyone asked for.
   */
  async function stoppedDuringCall(phone: Held, error: unknown, by?: number): Promise<unknown> {
    if (!(error instanceof CloudPhoneError) || error.code === "phone_stopped") return error;
    const recoded = (): CloudPhoneError => new CloudPhoneError(error.message, "phone_stopped");
    if (stoppedHere.has(phone.phoneId)) return recoded();
    // A diagnostic read must not extend an exact wait or replace its original failure on timeout.
    if (by !== undefined && Date.now() >= by) return error;
    const pending = driverOf(phone).read(phone);
    const read = by === undefined ? await pending.catch(() => null) : await withTimeout(pending, by - Date.now());
    if (read?.state !== "ended" || !STOPPED_REASONS.has(read.end.why ?? "")) return error;
    clearHeldIfSame(phone);
    const run = liveRunFor(slotOf(phone));
    if (run?.phoneId === phone.phoneId) announceEnd(run, read.end);
    return recoded();
  }

  /**
   * A chat's call drove this phone: its minutes are the chat's to read
   * (`chatUse`). The account server keeps the pair (the first time this brain
   * sees it), so every machine, and this one after a restart, answers the
   * same; this brain's own set answers a server from before that.
   */
  function noteChatPhone(chatSessionId: string | null, phoneId: string): void {
    if (!chatSessionId) return;
    const phones = chatPhones.get(chatSessionId) ?? new Set<string>();
    phones.add(phoneId);
    chatPhones.delete(chatSessionId);
    chatPhones.set(chatSessionId, phones);
    if (chatPhones.size > CHAT_PHONES_LIMIT) chatPhones.delete(chatPhones.keys().next().value as string);
    // Sent until one lands: a pair is marked only once the server took it, so a failed send goes again next call.
    const pair = `${chatSessionId}\0${phoneId}`;
    if (linkedPairs.has(pair) || linking.has(pair)) return;
    linking.add(pair);
    void provider().then((client) => client.phoneChat?.({ phoneId, chatId: chatSessionId })).then(() => {
      linkedPairs.add(pair);
      if (linkedPairs.size > CHAT_PHONES_LIMIT * 4) linkedPairs.delete(linkedPairs.values().next().value as string);
    }, (error: unknown) => {
      // A missed link leaves this brain's own count for the chat; the command goes on.
      deps.logger?.warn?.("cloud_phone.chat_link_failed", { error: error instanceof Error ? error.message : String(error) });
    }).finally(() => linking.delete(pair));
  }

  /**
   * What the phones a chat drove used this period: the server's answer for
   * the chat (`chatUse`, every one of them), else from this brain's own set
   * and the server's `recent` (an older server; partial when a phone is
   * older than those shown), else null (this brain saw it drive none).
   */
  function chatUseOf(state: { recent?: Array<{ id?: string; minutes: number; seconds?: number }>; chatUse?: { minutes: number; seconds: number; phones: number } }, chatSessionId: string | null): { minutes: number; seconds: number; phones: number; partial: boolean } | null {
    if (!chatSessionId) return null;
    // The server's count, once it holds any of this chat's phones; none yet (a link still on its way) reads this brain's own.
    if (state.chatUse?.phones) return { ...state.chatUse, partial: false };
    const phones = chatPhones.get(chatSessionId);
    if (!phones?.size || !state.recent?.some((use) => typeof use.id === "string")) return null;
    const used = state.recent.filter((use) => use.id && phones.has(use.id));
    // The server lists only the period's newest phones: a chat phone older than those is missing from the sum.
    const seconds = used.reduce((sum, use) => sum + (use.seconds ?? use.minutes * 60), 0);
    // As the server's own `chatUse` reads them: down to the tenth, at least 0.1 (a server from before: whole minutes).
    const minutes = used.every((use) => typeof use.seconds === "number")
      ? (seconds > 0 ? Math.max(0.1, Math.floor(seconds / 6) / 10) : 0)
      : used.reduce((sum, use) => sum + use.minutes, 0);
    return { minutes, seconds, phones: used.length, partial: used.length < phones.size };
  }

  /** A status read's `chat` for the caller's chat, so the server answers its `chatUse`. */
  const chatOf = (args: unknown): { chat?: string } => {
    const chat = cloudPhoneCallerChat(args);
    return chat ? { chat } : {};
  };

  /** The driver whose builds run on build runners before any phone (Revyl's), when a provider has them. */
  const runnerDriver = (): RunnerDriver | null => Object.values(drivers).find(isRunnerDriver) ?? null;
  /** A build of a packed project on the runner (`buildBeforePhone`'s usual build). */
  const onRunner = (input: CloudPhoneRunInput): RunnerBuild => (driver, account, nearlyDone, awake, slot, run) => driver.buildOnRunner(account, input, nearlyDone, awake, slot, run);

  /**
   * A build before any phone starts, where this account's builds run on
   * build runners (the server decides). The build uses credits while it runs,
   * at the phone's price, so the command's gate is asked before it. The phone
   * starts only for a build that worked, alongside its last seconds when
   * `startPhone` asks for one. An unchanged source (`reuse`) installs the last
   * build that worked instead: that costs nothing and asks nobody. So does one
   * that any computer of the account made (`lookup`, asked before the source is
   * packed or its price approved). Null where
   * the build runs on the phone itself (NoMac's, or a NoMac phone this brain
   * holds): the caller builds there. `spent`: for a failed build, what it and
   * its phone cost, as one line. `anyPhone`: the server puts the build on any
   * phone, so the phone needs no build tools and a running one is kept.
   * `launchEnv` keeps it off: only a phone that builds or launches with env values takes those.
   */
  async function buildBeforePhone(
    options: { builds: readonly CloudPhoneBuildNeed[]; startPhone?: { chatSessionId: string | null; needs: readonly CloudPhoneAbility[]; command: PhoneCommand; appPackage?: string }; reuse?: BuildReuse; lookup?: CloudPhoneRunInput; keepPhone?: boolean; slot?: string; chatSessionId?: string | null },
    build: RunnerBuild,
    /** A build with no phone of its own: its command, from before the source was packed, so a Stop meanwhile ends it. */
    alone?: PhoneCommand,
  ): Promise<{ built: CloudPhoneBuilt; reused: boolean; spent: string | null; account: string | null; anyPhone: boolean } | null> {
    const start = options.startPhone;
    const slot = start?.command.slot ?? options.slot ?? CLOUD_PHONE_DEFAULT_SLOT;
    const command = start?.command ?? alone ?? phoneCommand(slot);
    command.check();
    const driver = runnerDriver();
    if (!driver) return null;
    const account = await currentAccount();
    // A launch with `--env` runs only on a phone of the builder's own, so a running phone that can't build stands in its way.
    const ownPhone = start?.needs.includes("launchEnv") === true;
    const { route, byArtifact } = await buildFirstRoute(account, options.builds, slot, ownPhone);
    if (route !== "runner") return null;
    command.check();
    const anyPhone = byArtifact && !ownPhone;
    const { reuse } = options;
    const remember = (build: { version: string; job: string }, native: string | null): void => {
      if (!reuse) return;
      lastBuilds.delete(reuse.key);
      lastBuilds.set(reuse.key, { fingerprint: reuse.fingerprint, ...(native ? { native } : {}), version: build.version, job: build.job, at: Date.now(), account });
      if (lastBuilds.size > LAST_BUILDS_LIMIT) lastBuilds.delete(lastBuilds.keys().next().value as string);
    };
    const reused = (build: { version: string; job: string }) => ({ built: { ok: true as const, version: build.version, seconds: 0, job: build.job }, reused: true, spent: null, account, anyPhone });
    const last = reuse && !reuse.fresh ? lastBuilds.get(reuse.key) : undefined;
    if (last && reuse && last.account === account && Date.now() - last.at < LAST_BUILD_KEEP_MS
      && (last.fingerprint === reuse.fingerprint || (last.native && last.native === await reuse.native?.()))) {
      command.check();
      deps.logger?.info?.("cloud_phone.build_reused", { job: last.job });
      return reused(last);
    }
    const found = byArtifact && options.lookup ? await artifacts.lookupBuild(account, options.lookup) : null;
    command.check();
    if (found) {
      deps.logger?.info?.("cloud_phone.build_reused", { job: found.job, match: found.match, from: "account" });
      remember(found, await reuse?.native?.() ?? null);
      return reused(found);
    }
    // This command's own token: only a phone its start makes is ever stopped for it.
    const origin = {};
    const early: { phone: Promise<Held> | null } = { phone: null };
    // Defer parallel early-boot ONLY when `deviceState` is requested without a known bundle ID
    // (so `withPhone` boots with `buildVersion` attached for the device_state sampler). For all
    // normal launches (and `deviceState` launches with a detected `appPackage`), fire early-boot!
    const deferEarlyBoot = Boolean(start && start.needs.includes("deviceState") && !start.appPackage);
    const nearlyDone = start && !deferEarlyBoot
      ? () => {
        // The build's step passed: the phone comes up while the app is packed. A failed start is the install's to say.
        if (start.command.cancelled()) return;
        early.phone = ensure({
          chatSessionId: start.chatSessionId,
          needs: start.needs,
          builds: anyPhone ? [] : options.builds,
          account,
          origin,
          slot,
          command: start.command,
          ...(start.appPackage ? { appPackage: start.appPackage } : {}),
        });
        early.phone.then((phone) => {
          if (start.chatSessionId) noteHolder(phone, start.chatSessionId);
        }, () => undefined);
      }
      : undefined;
    // A Revyl phone already up is touched while the build runs, so its idle stop doesn't come first.
    const heldNow = heldFor(slot);
    const awake = heldNow?.provider === "revyl" && heldNow.account === account ? heldNow : undefined;
    // So is any other phone that this build goes on (`keepPhone`: a preview's, which this call doesn't start).
    const kept = (start || options.keepPhone) && anyPhone && !awake && heldNow?.account === account ? heldNow : null;
    const keeping = kept ? setInterval(() => {
      if (heldFor(slot) === kept) void driverOf(kept).keepAlive(kept).catch(() => undefined);
    }, BUILD_KEEP_AWAKE_MS) : null;
    const chatSessionId = start?.chatSessionId ?? options.chatSessionId ?? null;
    // A phone started beside it settles first: a No to it is the answer to the build too, and two cards never show at once.
    const underWay = beginRunnerBuild(command, account, chatSessionId, async () => {
      await early.phone?.catch((error: unknown) => {
        if (error instanceof Error && refusedByGate.has(error)) throw error;
      });
    });
    let built: CloudPhoneBuilt | "phone_builds";
    try {
      built = await build(driver, account, nearlyDone, awake, slot, underWay.run);
      command.check();
    } catch (error) {
      // A status read failed, or the build outran its wait: a phone started alongside it goes again.
      if (early.phone) await stopPhoneStartedFor(early.phone, origin, slot);
      throw error;
    } finally {
      underWay.end();
      if (keeping) clearInterval(keeping);
    }
    if (built === "phone_builds") return null;
    if (built.ok) {
      // The source changed while it was packed: its native code was read from the older one.
      remember(built, reuse && reuse.fingerprint === reuse.planned ? await reuse.native?.() ?? null : null);
      // A No to the phone that was to start beside the build is the answer: the install never asks again. The daily cap
      // is no such answer: the running build held a part of it, so the install reads it again.
      await early.phone?.catch((error: unknown) => {
        if (error instanceof Error && refusedByGate.has(error) && (error as { code?: unknown }).code !== "spend_cap_reached") throw error;
      });
      return { built, reused: false, spent: null, account, anyPhone };
    }
    // A phone already up for this account kept running (and counting) through the build: said so.
    if (!early.phone) return { built, reused: false, spent: heldFor(slot)?.account === account ? PHONE_STILL_UP : NO_PHONE_SPENT, account, anyPhone };
    // Packing the app failed after a phone started for it (rare): one this start made goes again.
    return { built, reused: false, spent: (await stopPhoneStartedFor(early.phone, origin, slot)) ? EARLY_PHONE_STOPPED : null, account, anyPhone };
  }

  /** What a build on a runner carries (its chat, its command's gate and daily cap), tracked until `end`. `before`: waited for before the gate is asked. */
  function beginRunnerBuild(command: PhoneCommand, account: string | null, chatSessionId: string | null, before?: () => Promise<void>): { run: CloudPhoneRunnerRun; end: () => void } {
    const gate = startApprovalContext.getStore() ?? null;
    const { report, end } = trackRunnerBuild(command.slot, account, chatSessionId);
    const run: CloudPhoneRunnerRun = {
      ...(chatSessionId ? { chatId: chatSessionId } : {}),
      check: command.check,
      progress: report,
      approve: async () => {
        await before?.();
        command.check();
        if (!gate) return;
        const approval = await askGate(gate, command, { build: true });
        // Let go at once: the server itself holds the person's daily cap against the build and any phone beside it.
        approval?.release();
        const cap = approval?.dailyCapMinutes;
        if (typeof cap === "number" && Number.isFinite(cap) && cap >= 1) run.dailyCapMinutes = Math.floor(cap);
        command.check();
      },
    };
    return { run, end };
  }

  /**
   * Notes a runner build for `slot` from its first report until `end`, so the
   * boot card shows it before any phone exists. A newer build of the slot
   * replaces it, and its end then leaves the newer one alone.
   */
  function trackRunnerBuild(slot: string, account: string | null, chatSessionId: string | null): { report: (progress: CloudPhoneRunnerProgress) => void; end: () => void } {
    const startedAt = Date.now();
    let mine: RunnerBuildUnderWay | null = null;
    let ended = false;
    return {
      report: ({ tool, line, id }) => {
        if (ended) return;
        const next: RunnerBuildUnderWay = { account, chatSessionId, id: id ?? mine?.id ?? null, progress: { tool, startedAt, line: line ?? mine?.progress.line ?? null, logLink: null } };
        if (mine && mine.id === next.id && mine.progress.tool === tool && mine.progress.line === next.progress.line) return;
        // Another build of this slot reports now: it stays.
        if (mine && runnerBuildBySlot.get(slot) !== mine) return;
        mine = next;
        runnerBuildBySlot.set(slot, next);
        emitStatusChanged(slot);
      },
      end: () => {
        ended = true;
        if (!mine || runnerBuildBySlot.get(slot) !== mine) return;
        runnerBuildBySlot.delete(slot);
        emitStatusChanged(slot);
      },
    };
  }

  /** True only when the live or next phone for `slot` is confirmed to install via ZIP/runner (never skips preflight on unknown route). */
  async function confirmedZipInstallRoute(slot = CLOUD_PHONE_DEFAULT_SLOT): Promise<boolean> {
    const heldNow = heldFor(slot);
    if (heldNow) return heldNow.provider === "revyl";
    const state = await (await provider()).phoneState!(slotOpt(slot)).catch((error: unknown) => {
      deps.logger?.warn?.("cloud_phone.install_route_read_failed", { error: error instanceof Error ? error.message : String(error) });
      return null;
    });
    if (!state) return false;
    const livePhone = state.phone && state.phone.state !== "ended" ? state.phone : null;
    if (livePhone) return livePhone.provider === "revyl";
    return state.toolchains?.[0]?.buildsBeforePhone === true;
  }

  /**
   * True only when `slot` is confirmed to run on NoMac with no Revyl route available
   * (live NoMac phone, or NoMac-only toolchain with no Revyl fallback/onRequest).
   * Returns false when status cannot be read so valid Revyl inputs are never falsely blocked.
   */
  async function confirmedNoMacOnlyRoute(slot = CLOUD_PHONE_DEFAULT_SLOT): Promise<boolean> {
    const heldNow = heldFor(slot);
    if (heldNow) return heldNow.provider === "nomac";
    const state = await (await provider()).phoneState!(slotOpt(slot)).catch((error: unknown) => {
      deps.logger?.warn?.("cloud_phone.install_route_read_failed", { error: error instanceof Error ? error.message : String(error) });
      return null;
    });
    if (!state) return false;
    const livePhone = state.phone && state.phone.state !== "ended" ? state.phone : null;
    if (livePhone) return livePhone.provider === "nomac";
    if (Array.isArray(state.onRequest) && state.onRequest.length > 0) return false;
    const toolchains = Array.isArray(state.toolchains) ? state.toolchains : [];
    return toolchains.length > 0 && toolchains.every((entry) => entry.buildsBeforePhone !== true);
  }

  /**
   * Whether the phone a build lands on builds on itself (NoMac's): the held
   * one's provider, else the live phone's, else the route's first stop. With
   * build tools in play (`builds`), as the server
   * routes it: a live NoMac phone whose hosts lack one is swapped where the
   * plan allows, and a new phone goes to the first stop not found without it,
   * so neither counts as building on NoMac (its driver still refuses there).
   */
  async function nextPhoneBuildsOnItself(builds: readonly CloudPhoneBuildNeed[], slot = CLOUD_PHONE_DEFAULT_SLOT): Promise<boolean> {
    // Read once: a stop or another chat may change the held phone while the state is read.
    const heldNow = heldFor(slot);
    if (heldNow && (heldNow.provider !== "nomac" || !builds.length)) return heldNow.provider === "nomac";
    const state = await (await provider()).phoneState!(slotOpt(slot)).catch((error: unknown) => {
      deps.logger?.warn?.("cloud_phone.builds_on_itself_read_failed", { error: error instanceof Error ? error.message : String(error) });
      return null;
    });
    // Past the line above, a held phone is NoMac's.
    if (!state) return !!heldNow;
    const lacking = (toolchain: CloudPhoneToolchain | undefined) => builds.some((need) => toolchain?.lacks?.includes(need));
    // A server from before Revyl names no provider: NoMac. A live phone's toolchain is its own.
    const livePhone = state.phone && state.phone.state !== "ended" ? state.phone : null;
    const live = heldNow?.provider ?? (livePhone ? livePhone.provider ?? "nomac" : null);
    if (live) return live === "nomac" && !lacking(state.toolchains?.[0]);
    const first = state.toolchains?.find((toolchain) => !lacking(toolchain)) ?? state.toolchains?.[0];
    return first?.buildsBeforePhone !== true;
  }

  /**
   * Where a build goes, as far as the brain can tell before asking: `runner`
   * (before any phone), `phone` (the phone builds it), or `running_lacks`: a
   * phone of the account is running (here or on another machine), builds on
   * itself, and can't build the project (an Expo app on NoMac's), so only a
   * new phone can, once that one stops. As the server routes it
   * (`routeForBuilds`): the route's first stop decides, and with a build tool
   * in play (`expo`) the first stop not found without it. A stop later in the
   * route (the busy fallback) never takes a build the first one can do. A
   * server from before builds with no phone names no `toolchains`: `phone`.
   *
   * `byArtifact`: the server puts a finished build on any phone. Where an app
   * runs is then apart from where it builds, so a running phone that can't
   * build the project doesn't stand in the way: the build goes on it.
   * `ownPhone`: this app runs only on a phone of the builder's own, so it does.
   */
  async function buildFirstRoute(account: string | null, builds: readonly CloudPhoneBuildNeed[], slot = CLOUD_PHONE_DEFAULT_SLOT, ownPhone = false): Promise<{ route: "runner" | "phone" | "running_lacks"; byArtifact: boolean }> {
    const providerLacks = (provider: CloudPhoneProvider): boolean => builds.some((need) => CLOUD_PHONE_PROVIDER_BUILD_LACKS[provider].includes(need));
    const heldNow = heldFor(slot);
    // Always refresh the requested slot's server state before routing or rejecting builds so a stale
    // cached NoMac phone never blocks a named-slot Revyl build after another machine replaced it (#22).
    const state = await (await provider()).phoneState!(slotOpt(slot)).catch((error: unknown) => {
      // Unread: fall back to cached held phone or phone-builds as before.
      deps.logger?.warn?.("cloud_phone.build_first_state_failed", { error: error instanceof Error ? error.message : String(error) });
      return null;
    });
    const byArtifact = state?.installsByArtifact === true;
    const to = (route: "runner" | "phone" | "running_lacks") => ({ route, byArtifact });
    if (!state) {
      if (heldNow?.provider === "nomac" && heldNow.account === account) return to(providerLacks("nomac") ? "running_lacks" : "phone");
      return to("phone");
    }
    if (heldNow && heldNow.account === account && !state.unreadable && (state.phone?.id !== heldNow.phoneId || state.phone?.state === "ended") && heldFor(slot) === heldNow) {
      setHeld(slot, null);
    }
    const toolchains = state.toolchains;
    if (!toolchains?.length) return to("phone");
    const first = toolchains.find((toolchain) => !builds.some((need) => toolchain.lacks?.includes(need))) ?? toolchains[0]!;
    if (first.buildsBeforePhone === true) return to("runner");
    // A live phone's toolchain is its own (the only one listed): one that lacks what the build needs can't take it.
    const live = state.phone && state.phone.state !== "ended" ? state.phone : null;
    if (live && (builds.some((need) => toolchains[0]!.lacks?.includes(need)) || providerLacks(live.provider ?? "nomac"))) return to(byArtifact && !ownPhone ? "runner" : "running_lacks");
    return to("phone");
  }

  /**
   * Stops a phone `buildBeforePhone` started alongside a build that then
   * failed, only when this command's own start made it (`origin`): never a
   * phone already up, one another chat or the person started meanwhile, nor
   * one the start found running. Its start answers in seconds (its readiness
   * can take minutes), so that answer is waited for briefly; a start still in
   * flight then is stopped once it settles, whichever way. Answers whether it
   * stopped one now.
   */
  async function stopPhoneStartedFor(early: Promise<Held>, origin: object, slot = CLOUD_PHONE_DEFAULT_SLOT): Promise<boolean> {
    const mine = (): CloudPhoneRun<Held> | null => {
      const run = liveRunFor(slot);
      return run?.origin === origin ? run : null;
    };
    let settled = false;
    void early.then(() => { settled = true; }, () => { settled = true; });
    const by = Date.now() + EARLY_STOP_WAIT_MS;
    while (!mine() && !settled && Date.now() < by) await sleep(250);
    const run = mine();
    if (run) return stopRun(run);
    if (!settled) {
      const stopLate = () => {
        const late = mine();
        if (late) void stopRun(late);
      };
      void early.then(stopLate, stopLate);
    }
    return false;
  }

  /** Stops this run's phone by its id (never another the account started since): its chat is told. */
  async function stopRun(run: CloudPhoneRun<Held>): Promise<boolean> {
    const slot = slotOf(run.phone);
    try {
      if (!(await (await provider()).phoneStop!({ phoneId: run.phoneId, ...slotOpt(slot) })).stopped) return false;
    } catch (error) {
      deps.logger?.warn?.("cloud_phone.early_phone_stop_failed", { error: error instanceof Error ? error.message : String(error) });
      return false;
    }
    deps.logger?.info?.("cloud_phone.early_phone_stopped", { phoneId: run.phoneId });
    clearHeldIfSame(run.phone);
    if (liveRunFor(slot) === run) announceEnd(run, "stopped");
    return true;
  }

  /** A finished build put on a phone that didn't build it, and launched: its first screen. */
  async function launchBuild(phone: Held, driver: CloudPhoneDriver, built: Extract<CloudPhoneBuilt, { ok: true }>, reused: boolean, command: PhoneCommand): Promise<CloudPhoneToolAnswer> {
    const done = reused ? "Used the last build that worked (the source hasn't changed since)" : `Built in ${built.seconds} s`;
    const { bundleId } = await installBuild(phone, built.version, command.check, driver, command.signal);
    if (!bundleId) return textAnswer(`${done} and installed. Launch it with ${BRAND.CLI} apple relaunch --bundle-id <id>.`);
    command.check();
    const launched = await driver.control(phone, { action: "launch", app: bundleId });
    return joinAnswers([textAnswer(`${done} and installed ${bundleId}.`), launched]);
  }

  /** A build that failed before the phone, with what it and its phone cost (`spent`) when that is known. */
  const failedBuildAnswer = (built: Extract<CloudPhoneBuilt, { ok: false }>, spent: string | null): CloudPhoneToolAnswer =>
    (spent ? { ...built.answer, text: `${built.answer.text}\n\n${spent}` } : built.answer);

  const workUnderWay = new Map<string, Promise<CloudPhoneToolAnswer>>();
  /** Failures of the approval gate itself: a No on an agent's card, or its limits. */
  const refusedByGate = new WeakSet<Error>();

  /**
   * One build or test run on the phone. The same one asked for again by the
   * same chat (a command that was cut off, or run twice) waits for the one
   * under way: a second start would cancel it on the phone and build from the
   * beginning, in paid minutes. `what` names everything that changes the
   * result, so changed source or options start their own, and so does a build
   * after a stop of the phone.
   */
  async function joinSameWork<T extends CloudPhoneToolAnswer>(command: PhoneCommand, chatSessionId: string | null, what: readonly unknown[], run: () => Promise<T>): Promise<T> {
    const { slot, generation } = command;
    command.check();
    const account = await currentAccount();
    command.check();
    const key = JSON.stringify([slot, generation, account, chatSessionId, ...what]);
    const underWay = workUnderWay.get(key) as Promise<T> | undefined;
    if (underWay) {
      deps.logger?.info?.("cloud_phone.same_work_joined", { slot });
      const answer = await underWay.catch((error: unknown) => {
        // A No to an agent is no answer to a person's own command, which asks nobody (its gate, if any, only counts the cap).
        const gate = startApprovalContext.getStore();
        if (error instanceof Error && refusedByGate.has(error) && (!gate || gate.capOnly)) return null;
        throw error;
      });
      return answer ? { ...answer, text: `${JOINED_WORK}\n\n${answer.text}` } : await joinSameWork(command, chatSessionId, what, run);
    }
    const work = run().finally(() => workUnderWay.delete(key));
    workUnderWay.set(key, work);
    return await work;
  }

  /**
   * Starts NoMac git-remote / delta-sync preparation in parallel with phone boot (`ensure()`).
   * When a ready phone is already held, delta hashing stays lazy until `/sync/git` declines so
   * clean public checkouts on a warm phone pay zero SHA-256 cost.
   */
  function createNomacPrefetch(root: string, prepared: PreparedProject | undefined, alreadyReady: boolean, signal?: AbortSignal): CloudPhoneNomacPrefetch {
    const controller = new AbortController();
    const forwardAbort = () => controller.abort(signal?.reason);
    if (signal?.aborted) controller.abort(signal.reason);
    else signal?.addEventListener("abort", forwardAbort, { once: true });
    const prefetchSignal = controller.signal;
    // A checkout is the whole commit: compared with the whole project's listing, whatever goes up otherwise.
    const gitRemotePromise = detectCleanGitRemote(root, prepared?.repositoryFiles, prefetchSignal).catch(() => null);
    const scoped = prepared ? scopedSyncOf(prepared) : undefined;
    let deltaPlanPromise: Promise<Awaited<ReturnType<typeof prepareNomacDeltaSync>> | null> | null = alreadyReady
      ? null
      : prepareNomacDeltaSync(root, prepared?.projectFiles, prefetchSignal, scoped).catch(() => null);
    return {
      gitRemote: () => gitRemotePromise,
      deltaPlan: () => {
        // When lazily started after phone boot (`alreadyReady`), re-enumerate fresh rather than trusting the pre-boot listing.
        deltaPlanPromise ??= prepareNomacDeltaSync(root, undefined, prefetchSignal, scoped).catch(() => null);
        return deltaPlanPromise;
      },
      cancel: async () => {
        signal?.removeEventListener("abort", forwardAbort);
        if (!controller.signal.aborted) controller.abort();
        await Promise.allSettled([gitRemotePromise, ...(deltaPlanPromise ? [deltaPlanPromise] : [])]);
      },
    };
  }

  const scopedSyncOf = (prepared: PreparedProject): ScopedSync => ({ workspaceKey: prepared.scope.workspaceKey, relist: prepared.relistScope });

  /** What goes up and why, by counts and the reason's code alone: its words name files. */
  function logUploadScope(prepared: PreparedProject): void {
    deps.logger?.info?.("cloud_phone.upload_scope", {
      mode: prepared.scope.mode,
      files: prepared.projectFiles.files.length,
      bytes: totalSourceBytes(prepared.projectFiles),
      projectFiles: prepared.repositoryFiles.files.length,
      projectBytes: totalSourceBytes(prepared.repositoryFiles),
      ...(prepared.scope.fallbackReason ? { reason: prepared.scope.fallbackReason.split(":", 1)[0] } : {}),
    });
  }

  const totalSourceBytes = (files: ProjectFiles | undefined): number => {
    if (!files) return 0;
    let total = 0;
    for (const stat of files.stats.values()) total += stat.size;
    return total;
  };

  /**
   * One build of the project at `root`, as `launch` and `build` make it:
   * lazily packs `.tar.gz` only when an archive upload is actually needed (e.g.
   * NoMac `/sync/git` + delta sync fallback, or after a Revyl `lastBuilds` cache
   * miss). `cleanup()` removes any temp tarball created during the run.
   */
  function projectBuild(args: { root?: unknown; path?: unknown; scheme?: unknown; configuration?: unknown; clean?: unknown; xcode?: unknown } | null | undefined, env?: string, devClient = false) {
    const { root, sub } = projectArgs(args);
    // Any build configuration the project defines (Debug, Release, or its own, such as DAEX's Beta):
    // a plain name only, since a build command carries it.
    const configuration = args?.configuration === undefined ? undefined
      : typeof args.configuration === "string" && CLOUD_BUILD_CONFIGURATION.test(args.configuration) ? args.configuration : null;
    if (configuration === null) throw new CloudPhoneError("configuration is the name of one of the project's build configurations (Debug, Release, or its own): letters, digits, _ or -.", "bad_request");
    const scheme = textArg(args?.scheme, "scheme", 200);
    const xcode = xcodeArg(args?.xcode);
    const clean = args?.clean === true;
    const makeBuild = (meta: {
      count: () => number;
      sub: string | undefined;
      expo: boolean;
      lockfiles: string[];
      fingerprint: string;
      scheme?: string;
      prepared?: PreparedProject;
      scope?: UploadScopeName;
      project: CloudPhoneRunInput["project"];
      packedBytes: () => number;
      cleanup: () => Promise<void>;
      syncPreparedMeta?: (input: CloudPhoneRunInput) => void;
    }) => {
      // Mutable NoMac workspace names (`name`) and per-tree reuse maps (`lastBuilds`)
      // stay scoped per worktree/checkout root; truly content-addressed dependency caches (`cacheKey`)
      // share the canonical repo ID across lanes/worktrees. A narrowed upload has its own of each (`scope`).
      const canonicalCacheName = cloudPhoneCanonicalRepoName(root);
      const effectiveScheme = scheme ?? meta.scheme;
      const placeOf = (scope: UploadScopeName | undefined, builtScheme: string | undefined) => {
        const name = cloudPhoneProjectName(root, scope);
        return { name, cacheKey: cloudPhoneCacheKey(canonicalCacheName, meta.sub, scope), buildKey: `${name}\0${meta.sub ?? ""}\0${builtScheme ?? ""}` };
      };
      const { name, cacheKey, buildKey } = placeOf(meta.scope, effectiveScheme);
      const reuseKey = (fingerprint: string): string => `${fingerprint}\0${configuration ?? ""}\0${xcode ?? ""}`;
      // An Expo app's native code, for a Debug build with a dev client or a Release one (which an unnamed configuration is).
      const nativeKind = !meta.expo ? null : devClient ? "debug" as const : !configuration || configuration === "Release" ? "release" as const : null;
      let nativeRead: Promise<string | null> | null = null;
      const native = nativeKind ? () => (nativeRead ??= expoNativeFingerprint({
        root, appDir: path.join(root, meta.sub ?? ""), kind: nativeKind, lockfiles: meta.lockfiles, ...(deps.logger?.warn ? { logger: { warn: (event, info) => deps.logger?.warn?.(event, info) } } : {}),
      })) : undefined;
      const reuseKeyOf = (place: string): string => (devClient ? `${place}\0dev-client` : place);
      // Only a dev client loads its JavaScript from a dev server, so only it may take another source's build.
      const reuse: BuildReuse = {
        key: reuseKeyOf(buildKey), fingerprint: reuseKey(meta.fingerprint), planned: reuseKey(meta.fingerprint),
        ...(devClient && native ? { native } : {}), ...(clean ? { fresh: true } : {}),
      };
      const input: CloudPhoneRunInput = {
        project: meta.project,
        ...(meta.prepared ? { projectFiles: meta.prepared.projectFiles, scopedSync: scopedSyncOf(meta.prepared) } : {}),
        root,
        name,
        ...(meta.sub ? { sub: meta.sub } : {}),
        ...(effectiveScheme ? { scheme: effectiveScheme } : {}),
        ...(configuration ? { configuration } : {}),
        ...(env ? { env } : {}),
        ...(clean ? { clean: true } : {}),
        // An Expo app names `expo`: only a provider whose builds install its packages and generate its iOS project takes it.
        builds: meta.expo ? ["expo"] : [],
        ...(meta.expo ? { expo: true } : {}),
        lockfiles: meta.lockfiles,
        cacheKey,
        ...(xcode ? { xcode } : {}),
        fingerprint: meta.fingerprint,
        ...(native ? { nativeFingerprint: native } : {}),
        ...(devClient ? { devClient: true } : {}),
      };
      if (typeof meta.project === "function") {
        const rawThunk = meta.project as () => Promise<CloudPhonePacked & { fingerprint?: string }>;
        input.project = async () => {
          const packed = await rawThunk();
          meta.syncPreparedMeta?.(input);
          // An edit during the wait can change what goes up, and so where.
          const place = placeOf(meta.prepared?.scope ?? meta.scope, input.scheme);
          input.name = place.name;
          input.cacheKey = place.cacheKey;
          reuse.key = reuseKeyOf(place.buildKey);
          if (packed.fingerprint) reuse.fingerprint = reuseKey(packed.fingerprint);
          return packed;
        };
      }
      // Where the phone checked out the repository itself, that is what it got, not the narrower list.
      const checkedOut = (): ProjectFiles | undefined => (input.checkedOut ? meta.prepared?.repositoryFiles : undefined);
      return {
        get count() { return checkedOut()?.files.length ?? input.synced?.files ?? meta.count(); },
        prepared: meta.prepared,
        fingerprint: meta.fingerprint,
        packedBytes: () => (input.checkedOut && meta.prepared ? totalSourceBytes(checkedOut()) : input.synced?.bytes ?? meta.packedBytes()),
        cleanup: meta.cleanup,
        input,
        buildKey,
        reuse,
      };
    };
    const prepareFromPlan = async (plan: PlannedProject, signal?: AbortSignal) => {
      if (plan.prepare) {
        const prepared = await plan.prepare(signal);
        logUploadScope(prepared);
        let packedFile: string | null = null;
        let packedSize: number | null = null;
        let packingPromise: Promise<CloudPhonePacked & { fingerprint: string }> | null = null;
        const lazyPack = (): Promise<CloudPhonePacked & { fingerprint: string }> => {
          if (!packingPromise) {
            const attempt = prepared.packTar(signal).then((packed) => {
              packedFile = packed.file;
              packedSize = packed.size;
              return packed;
            });
            packingPromise = attempt;
            // Clear memoized promise on rejection so retries aren't permanently poisoned.
            void attempt.catch(() => {
              if (packingPromise === attempt) packingPromise = null;
            });
          }
          return packingPromise;
        };
        const cleanup = async (): Promise<void> => {
          const settled = packingPromise ? await packingPromise.catch(() => null) : null;
          const file = settled?.file ?? packedFile;
          if (file) await removePackedFile(file, deps.logger, "cloud_phone.project_cleanup_failed");
        };
        const syncPreparedMeta = (targetInput: CloudPhoneRunInput): void => {
          targetInput.projectFiles = prepared.projectFiles;
          targetInput.scopedSync = scopedSyncOf(prepared);
          targetInput.lockfiles = prepared.lockfiles;
          if (!scheme) {
            if (prepared.scheme) targetInput.scheme = prepared.scheme;
            else delete targetInput.scheme;
          }
          targetInput.builds = prepared.expo ? ["expo"] : [];
        };
        return makeBuild({
          count: () => prepared.count,
          sub: prepared.sub,
          expo: prepared.expo,
          lockfiles: prepared.lockfiles,
          fingerprint: prepared.fingerprint,
          ...(prepared.scheme ? { scheme: prepared.scheme } : {}),
          prepared,
          scope: prepared.scope,
          project: lazyPack,
          packedBytes: () => packedSize ?? totalSourceBytes(prepared.projectFiles),
          cleanup,
          syncPreparedMeta,
        });
      }
      // Compatibility fallback for tests that mock `planProject` with only `pack()`.
      const packed = await plan.pack(signal);
      return makeBuild({
        count: () => packed.count,
        sub: packed.sub,
        expo: packed.expo,
        lockfiles: packed.lockfiles,
        fingerprint: packed.fingerprint,
        ...(packed.scheme ? { scheme: packed.scheme } : {}),
        ...(packed.scope ? { scope: packed.scope } : {}),
        project: packed,
        packedBytes: () => packed.size,
        cleanup: () => removePackedFile(packed.file, deps.logger, "cloud_phone.project_cleanup_failed"),
      });
    };
    const asBuild = (packed: PackedProject) => makeBuild({
      count: () => packed.count,
      sub: packed.sub,
      expo: packed.expo,
      lockfiles: packed.lockfiles,
      fingerprint: packed.fingerprint,
      ...(packed.scheme ? { scheme: packed.scheme } : {}),
      ...(packed.scope ? { scope: packed.scope } : {}),
      project: packed,
      packedBytes: () => packed.size,
      cleanup: () => removePackedFile(packed.file, deps.logger, "cloud_phone.project_cleanup_failed"),
    });
    return {
      configuration,
      scheme,
      xcode,
      clean,
      /** Reads the checkout and finds the folder that builds (whether it is an Expo app) before fingerprinting/packing. */
      plan: async (signal?: AbortSignal) => {
        const plan = await planProject(root, sub, signal);
        return {
          expo: plan.expo,
          prepare: (prepareSignal?: AbortSignal) => prepareFromPlan(plan, prepareSignal ?? signal),
          pack: async (packSignal?: AbortSignal) => asBuild(await plan.pack(packSignal ?? signal)),
        };
      },
      /** Prepares metadata + fingerprint without packing `.tar.gz` (packs lazily only on archive upload). */
      prepare: async (signal?: AbortSignal) => prepareFromPlan(await planProject(root, sub, signal), signal),
      /** Eagerly packs the checkout (for paths that always upload an archive, such as release / unsigned IPA). */
      pack: async (signal?: AbortSignal) => {
        const packed = await (await planProject(root, sub, signal)).pack(signal);
        return { packed, ...asBuild(packed) };
      },
    };
  }

  /**
   * The Debug build of an Expo app with a dev client, for `expo preview`. A
   * build with the same source or the same native code is used again, at no
   * cost. Else the build runner makes one: it uses credits, so the command's
   * gate is asked first. No phone starts here: the preview starts one for a
   * build that worked. `check` throws when the preview was stopped, which
   * cancels the build.
   */
  async function buildDevClient(
    app: { root: string; appDir: string; hasDevClient: boolean; slot: string; chatSessionId: string | null },
    command: PhoneCommand,
    check: () => void,
  ): Promise<CloudDevClientBuild> {
    const sub = path.relative(app.root, app.appDir);
    const { route, byArtifact } = await buildFirstRoute(await currentAccount(), ["expo"], app.slot);
    if (!byArtifact || route !== "runner") {
      throw new CloudPhoneError(
        `This project needs its own iOS build, and this account's cloud iPhone can't preview one with Fast Refresh. Run ${BRAND.CLI} apple launch --machine cloud --configuration Release${sub ? ` --path ${JSON.stringify(sub)}` : ""} to compile and run it.`,
        "expo_needs_build",
      );
    }
    const built = projectBuild({ root: app.root, path: sub || ".", configuration: "Debug" }, undefined, true);
    const prepared = await built.prepare(command.signal);
    const { input, reuse, cleanup } = prepared;
    try {
      check();
      // The runner adds the package to its own copy and makes `ios/` there. It never changes one that goes up with the project.
      const ios = `${sub ? `${sub.split(path.sep).join("/")}/` : ""}ios/`;
      if (!app.hasDevClient && input.projectFiles?.files.some((file) => file.startsWith(ios) && /^[^/]+\.xcodeproj\//.test(file.slice(ios.length)))) {
        throw new CloudPhoneError(
          "This app has a committed ios/ folder without expo-dev-client, and DAEX does not change your native project. "
          + "Run npx expo install expo-dev-client in the app folder and commit the change, or run "
          + `${BRAND.CLI} apple launch --machine cloud --configuration Release${sub ? ` --path ${JSON.stringify(sub)}` : ""} to compile it without Fast Refresh.`,
          "expo_dev_client_missing",
        );
      }
      const first = await buildBeforePhone(
        { builds: ["expo"], slot: app.slot, chatSessionId: app.chatSessionId, reuse, lookup: input, keepPhone: true },
        (driver, account, nearlyDone, awake, slot, run) => {
          run.check = check;
          return driver.buildOnRunner(account, input, nearlyDone, awake, slot, run);
        },
        command,
      );
      if (!first) throw new CloudPhoneError("The cloud build could not start. Run the command again.", "build_failed");
      if (!first.built.ok) throw new CloudPhoneError(failedBuildAnswer(first.built, first.spent).text, "build_failed");
      const { version, job, seconds } = first.built;
      return { version, job, seconds, reused: first.reused || first.built.reusedFingerprint === true, scheme: cloudPhoneDevClientScheme(input.cacheKey!), bundleId: detectProjectBundleId(app.root, sub || undefined, "Debug") ?? null };
    } finally {
      await cleanup();
    }
  }

  /** The driver's call for an ability the phone has (`ensure` checked it): absent only if the table and the driver disagree. */
  function abilityCall<T>(method: T | undefined, ability: CloudPhoneAbility): T {
    if (!method) throw new CloudPhoneError(lacksSentence(ability), "phone_lacks");
    return method;
  }

  /** Files a capture to the calling project's proof drawer, owned by its chat and lane. Null when there is no drawer. */
  function fileProof(
    proof: CloudPhoneProofTarget | null | undefined,
    owners: ProofOwners,
    input: { kind: "screenshot" | "video_recording"; path: string; mimeType: string; title: string; description?: string; metadata?: Record<string, unknown> },
  ): string | null {
    if (!proof) return null;
    const chatSessionId = typeof owners.chatSessionId === "string" && owners.chatSessionId.trim() ? owners.chatSessionId.trim() : null;
    const laneId = typeof owners.laneId === "string" && owners.laneId.trim() ? owners.laneId.trim() : null;
    const ownerList: Array<{ kind: "chat_session" | "lane"; id: string }> = [
      ...(chatSessionId ? [{ kind: "chat_session" as const, id: chatSessionId }] : []),
      ...(laneId ? [{ kind: "lane" as const, id: laneId }] : []),
    ];
    try {
      return readArtifactId(proof.ingest({
        backend: { name: "ade-cloud-iphone", style: "local_fallback", toolName: input.kind === "screenshot" ? "cloud_iphone_screenshot" : "cloud_iphone_recording" },
        ...(ownerList.length ? { owners: ownerList } : {}),
        ...(proof.projectRoot ? { callerRoot: proof.projectRoot } : {}),
        provenance: { source: "ade-capture" },
        inputs: [{
          kind: input.kind,
          title: input.title,
          path: input.path,
          mimeType: input.mimeType,
          ...(input.description ? { description: input.description } : {}),
          ...(input.metadata ? { metadata: input.metadata } : {}),
        }],
      } as ComputerUseArtifactIngestionRequest));
    } catch (error) {
      deps.logger?.warn?.("cloud_phone.proof_file_failed", { kind: input.kind, error: error instanceof Error ? error.message : String(error) });
      return null;
    }
  }

  const textArg = (value: unknown, name: string, max = 4_000): string | undefined => {
    if (value === undefined || value === null || value === "") return undefined;
    if (typeof value !== "string") throw new CloudPhoneError(`${name} must be text.`, "bad_request");
    if (value.length > max) {
      throw new CloudPhoneError(`${name} must be at most ${max.toLocaleString("en-US")} characters.`, "bad_request");
    }
    return value;
  };

  /** An Xcode version to build with (`27.1`): the server says which it has. */
  const xcodeArg = (value: unknown): string | undefined => {
    const version = textArg(value, "xcode", 10);
    if (version && !CLOUD_XCODE_VERSION.test(version)) throw new CloudPhoneError("xcode is a version like 27.2.", "bad_request");
    return version;
  };

  /** A build's project folder on this machine, and the folder inside it to build (`path`). */
  const projectArgs = (args: { root?: unknown; path?: unknown } | null | undefined): { root: string; sub: string | undefined } => {
    const root = textArg(args?.root, "root", 2_000);
    if (!root || !fs.existsSync(root)) throw new CloudPhoneError("root is the project's folder on this machine.", "bad_request");
    const sub = textArg(args?.path, "path", 500);
    if (sub && (path.isAbsolute(sub) || sub.split(/[\\/]/).includes(".."))) throw new CloudPhoneError("path is a folder inside the project.", "bad_request");
    return { root, sub };
  };

  async function stopPhone(args?: unknown) {
    const slot = resolveSlot(args);
    // A build on a runner: its own command sees this stop and cancels it, with or without a phone up.
    const stoppingBuild = runnerBuildBySlot.has(slot);
    const heldNow = heldFor(slot);
    const runNow = liveRunFor(slot);
    // Marked before the stop is sent: a call on the phone can fail the moment the server starts stopping it.
    const marked = [heldNow?.phoneId, runNow?.phoneId].filter((phoneId): phoneId is string => !!phoneId && !stoppedHere.has(phoneId));
    for (const phoneId of marked) {
      addBounded(stoppedHere, phoneId, RECENT_PHONES_LIMIT);
    }
    // A build still running on it would hold the account's build folder, and
    // the next phone's build would start from an empty one: cancel it first.
    const stoppingPhone = heldNow ?? runNow?.phone ?? null;
    if (stoppingPhone) {
      await Promise.race([
        driverOf(stoppingPhone).cancelRunningJob?.(stoppingPhone).catch((error: unknown) => {
          deps.logger?.warn?.("cloud_phone.stop_cancel_build_failed", { error: error instanceof Error ? error.message : String(error) });
          return false;
        }),
        sleep(5_000),
      ]);
      buildProgressByPhone.delete(stoppingPhone.phoneId);
      clearBuildProgressEmitState(stoppingPhone.phoneId);
    }
    setHeld(slot, null);
    const stopping = runNow;
    let client: CloudProvider;
    let result: Awaited<ReturnType<NonNullable<CloudProvider["phoneStop"]>>>;
    try {
      client = await provider();
      result = await client.phoneStop!(slotOpt(slot));
    } catch (error) {
      // The stop never went through: the phone still runs, and its calls fail as themselves.
      for (const phoneId of marked) stoppedHere.delete(phoneId);
      throw error;
    }
    deps.logger?.info?.("cloud_phone.stopped", { stopped: result.stopped, slot });
    // Whoever stopped it (an agent, the person's Stop), the chat told of its start is told.
    if (stopping && liveRunFor(slot) === stopping) {
      if (result.stopped) announceEnd(stopping, "stopped");
      else await settleEnd(stopping, false);
    }
    emitStatusChanged(slot);
    const answer = stoppingBuild ? { ...result, stopped: true } : result;
    const chatSessionId = cloudPhoneCallerChat(args);
    if (!chatSessionId) return answer;
    // The server's own minutes for this chat's phones, the one just stopped included: never this brain's count.
    const state = await client.phoneState!({ chat: chatSessionId, ...slotOpt(slot) }).catch(() => null);
    return { ...answer, chatUse: state ? chatUseOf(state, chatSessionId) : null };
  }

  return {
    /**
     * The chat that holds this brain's live phone (its latest call, or the
     * chat that started it while no call has reached it yet, as when the
     * start's wait for a free phone ran out), or null: no live run here, or
     * nobody known (a phone this brain reused). Memory only, as `liveRunBySlot` is.
     * Not an action.
     */
    holder(slotArg?: string): { chatSessionId: string; phoneId: string; since: string; slot: string } | null {
      const targetSlot = slotArg !== undefined ? resolveSlot({ slot: slotArg }) : null;
      const candidates: Array<[string, CloudPhoneRun<Held> | null]> = targetSlot
        ? [[targetSlot, liveRunFor(targetSlot)]]
        : [[CLOUD_PHONE_DEFAULT_SLOT, liveRunFor(CLOUD_PHONE_DEFAULT_SLOT)], ...liveRunBySlot.entries()];
      for (const [slot, run] of candidates) {
        if (!run) continue;
        const chatSessionId = (run.holderChatSessionId?.trim() || run.chatSessionId?.trim()) ?? null;
        if (chatSessionId) return { slot, chatSessionId, phoneId: run.phoneId, since: new Date(run.heldAt).toISOString() };
      }
      return null;
    },

    /** All active per-slot holders known to this brain (for multi-slot conflict & status visibility). */
    holders(): Array<{ slot: string; chatSessionId: string; phoneId: string; since: string }> {
      const out: Array<{ slot: string; chatSessionId: string; phoneId: string; since: string }> = [];
      for (const [slot, run] of liveRunBySlot.entries()) {
        const chatSessionId = (run.holderChatSessionId?.trim() || run.chatSessionId?.trim()) ?? null;
        if (chatSessionId) out.push({ slot, chatSessionId, phoneId: run.phoneId, since: new Date(run.heldAt).toISOString() });
      }
      return out;
    },

    /** The phone, its credits and abilities; for a chat's call, what that chat's phones used this period (`chatUse`). */
    async getStatus(args?: unknown): Promise<CloudPhoneStatusView> {
      const slot = resolveSlot(args);
      const client = await deps.provider();
      if (!client?.phoneState) {
        setHeld(slot, null);
        return { access: "off", minutes: null, phone: null, capabilities: [], supported: false, reason: await deps.whyNoProvider() ?? `Sign in to ${BRAND.NAME} to use the ${BRAND.CLOUD_NAME} iPhone.` };
      }
      const askedAt = Date.now();
      const heldAtRequest = heldFor(slot);
      const state = await client.phoneState({ ...chatOf(args), ...slotOpt(slot) });
      const heldNow = heldFor(slot);
      if (heldNow && heldNow === heldAtRequest && (accountOf(client) !== heldNow.account
        // Unreadable: it may still run, so its tunnels stay.
        || (!state.unreadable && (state.phone?.id !== heldNow.phoneId || state.phone.state === "ended")))) setHeld(slot, null);
      const tracked = liveRunFor(slot);
      if (tracked && tracked.account !== accountOf(client)) liveRunBySlot.delete(slot);
      else if (tracked && askedAt > tracked.heldAt) {
        const live = state.phone?.id === tracked.phoneId ? state.phone : null;
        // Ended: its own session read names when (a late read must not count the wait as use).
        if (live?.state === "ended") await settleEnd(tracked, true, { why: live.endReason, at: null });
        else if (live) tracked.readyAt ??= live.readyAt;
        // Not the account's live phone now: it ended. One the server couldn't read just now is left as it is.
        else if (!state.unreadable) await settleEnd(tracked, Boolean(state.phone));
      }
      // Access is on or off (an older server's `soon` reads as off).
      const reason = state.access === "on" ? null : `The ${BRAND.CLOUD_NAME} iPhone isn't available right now.`;
      const currentRun = liveRunFor(slot);
      const ownRun = currentRun && state.phone?.id === currentRun.phoneId && state.phone.state !== "ended" ? currentRun : null;
      const lastActivityAt = ownRun ? ownRun.lastActivityAt : null;
      const livePhone = state.phone && state.phone.state !== "ended" ? state.phone : null;
      const ofThisAccount = runnerBuildBySlot.get(slot);
      const runnerBuild = ofThisAccount?.account === accountOf(client) ? ofThisAccount : null;
      // Pricing v3: the chat of this brain's latest call holds the phone (another brain's read answers null). Before
      // any phone, the chat its build runs for.
      const chatSessionId = ownRun?.holderChatSessionId ?? (livePhone ? null : runnerBuild?.chatSessionId ?? null);
      // What the phone can do: the server says, for the live phone or the next one (an
      // older server: the live phone's provider, or with none running, NoMac's).
      const abilities = state.abilities ? cloudPhoneAbilitiesOf(state.abilities) : [...CLOUD_PHONE_PROVIDER_ABILITIES[state.phone?.provider ?? "nomac"]];
      const lacks = CLOUD_PHONE_ABILITIES.filter((ability) => !abilities.includes(ability));
      // An action that needs an ability the phone lacks is left out, not discovered by a failed call.
      const capabilities = state.access !== "on" ? [] : CLOUD_PHONE_AGENT_ACTIONS.filter((action) => {
        const needed = cloudPhoneActionAbility(action);
        return !needed || abilities.includes(needed);
      });
      const chatUse = chatUseOf(state, cloudPhoneCallerChat(args));
      // No phone runs: why the newest one ended (`recent` is newest first).
      const lastEndReason = state.phone?.state === "ended" ? state.phone.endReason
        : !state.phone && !state.unreadable && slot === CLOUD_PHONE_DEFAULT_SLOT ? state.recent?.[0]?.ended ?? null : null;
      const lastStoppedWhy = lastEndReason ? cloudPhoneEndWords(lastEndReason, state.phone ? cloudPhoneIdleMinutesOf(state.phone) : null) : null;
      const latestHeld = heldFor(slot);
      // A Duo's posture as this brain last folded it (it boots closed); null for any other model.
      const fold = state.phone && state.phone.state !== "ended" && state.phone.device === "iphone-duo"
        ? (latestHeld?.phoneId === state.phone.id ? latestHeld.fold : currentRun?.phoneId === state.phone.id ? currentRun.phone.fold : undefined) ?? "closed"
        : null;
      // A build this brain follows, on the live phone or on a build runner before one: how long it runs and what it last said.
      const running = (livePhone ? buildProgressByPhone.get(livePhone.id) : undefined) ?? runnerBuild?.progress;
      const build = running ? {
        tool: running.tool,
        seconds: Math.round((Date.now() - running.startedAt) / 1000),
        line: running.line,
        logLink: running.logLink,
        ...(running === runnerBuild?.progress && runnerBuild.id ? { id: runnerBuild.id } : {}),
      } : null;
      return { ...state, fold, phone: withoutProvider(state.phone), abilities, lacks: state.access === "on" ? lacks : [], capabilities, controlActions: CLOUD_PHONE_CONTROL_ACTIONS, supported: state.access === "on", reason, lastEndReason, lastStoppedWhy, lastActivityAt, chatSessionId, build, ...(chatUse ? { chatUse } : {}) };
    },

    /** Starts the account's phone (or answers the live one); `needs`: abilities it must have (`CLOUD_PHONE_ABILITIES`). */
    async start(args: { device?: unknown; needs?: unknown; slot?: unknown } | null | undefined): Promise<{ phone: CloudPhoneStatusView["phone"]; minutes: CloudPhoneMinutes; abilities: CloudPhoneAbility[] }> {
      const slot = resolveSlot(args);
      const device = args?.device;
      if (device !== undefined && !isCloudPhoneDevice(device)) {
        throw new CloudPhoneError(`device is one of the cloud iPhone's models: ${CLOUD_PHONE_DEVICES.join(", ")}.`, "bad_request");
      }
      const asked = Array.isArray(args?.needs) ? args.needs : typeof args?.needs === "string" ? args.needs.split(/[,\s]+/).filter(Boolean) : [];
      if (!asked.every(isCloudPhoneAbility)) throw new CloudPhoneError(`needs is a list of ${CLOUD_PHONE_ABILITIES.join(", ")}.`, "bad_request");
      const chatSessionId = cloudPhoneCallerChat(args);
      const heldBefore = heldFor(slot);
      const phone = await ensure({ device, chatSessionId, needs: cloudPhoneAbilitiesOf(asked), slot });
      // Pricing v3: the chat that started the phone holds it from its start, like any chat whose call drove it.
      noteHolder(phone, chatSessionId);
      noteChatPhone(chatSessionId, phone.phoneId);
      // Fast-path skip `phoneState` ONLY for brand-new starts that just received fresh `phoneStart`
      // state; for an already-held phone, refresh `minutes` & `summary` from the server.
      const wasAlreadyHeld = heldBefore !== null && heldBefore === phone;
      if (wasAlreadyHeld) {
        const state = await (await provider()).phoneState!(slotOpt(slot));
        if (state.minutes) phone.minutes = state.minutes;
        if (state.phone && state.phone.id === phone.phoneId) {
          phone.summary = { ...state.phone };
        }
        return { phone: withoutProvider(state.phone), minutes: state.minutes ?? phone.minutes, abilities: [...CLOUD_PHONE_PROVIDER_ABILITIES[phone.provider]] };
      }
      const summary: CloudPhoneSummary = phone.summary
        ? { ...phone.summary, state: "ready", readyAt: liveRunFor(slot)?.readyAt ?? phone.summary.readyAt ?? Date.now() }
        : {
          id: phone.phoneId,
          state: "ready",
          device: phone.device,
          readyAt: liveRunFor(slot)?.readyAt ?? Date.now(),
          queueUntil: null,
          endReason: null,
          stopNotice: null,
          provider: phone.provider,
          ...(phone.slot ? { slot: phone.slot } : {}),
        };
      return { phone: withoutProvider(summary), minutes: phone.minutes, abilities: [...CLOUD_PHONE_PROVIDER_ABILITIES[phone.provider]] };
    },

    /** Extends the active cloud iPhone session up to the 8-hour extended ceiling when credits allow. */
    async extend(args?: { minutes?: unknown; slot?: unknown; dailyCapMinutes?: unknown } | null): Promise<CloudPhoneExtendResponse> {
      const slot = resolveSlot(args);
      const minutes = args?.minutes === undefined ? undefined
        : typeof args.minutes === "number" && Number.isFinite(args.minutes) && args.minutes >= 1 && args.minutes <= CLOUD_PHONE_EXTEND_INCREMENT_MAX_MINUTES
          ? Math.round(args.minutes)
          : null;
      if (minutes === null) throw new CloudPhoneError(`minutes must be between 1 and ${CLOUD_PHONE_EXTEND_INCREMENT_MAX_MINUTES}.`, "bad_request");
      const dailyCapMinutes = typeof args?.dailyCapMinutes === "number" && Number.isFinite(args.dailyCapMinutes) && args.dailyCapMinutes >= 1
        ? Math.floor(args.dailyCapMinutes)
        : undefined;
      const client = await provider();
      if (!client.phoneExtend) throw new CloudPhoneError(`Update ${BRAND.NAME} to extend cloud iPhone sessions.`, "bad_request");
      const heldNow = heldFor(slot);
      const result = await client.phoneExtend({
        ...(heldNow ? { phoneId: heldNow.phoneId } : {}),
        ...(minutes !== undefined ? { minutes } : {}),
        ...(dailyCapMinutes !== undefined ? { dailyCapMinutes } : {}),
        ...slotOpt(slot),
      });
      if (heldNow && heldNow.phoneId === result.phoneId) touched(heldNow);
      deps.logger?.info?.("cloud_phone.extended", { phoneId: result.phoneId, slot, extendedMinutes: result.extendedMinutes, maxEndAt: result.maxEndAt });
      return result;
    },

    /** Stops the account's phone; for a chat's call, what that chat's phones used this period (`chatUse`). */
    async stop(args?: unknown): Promise<{ stopped: boolean; chatUse?: { minutes: number; seconds: number; phones: number; partial: boolean } | null }> {
      const slot = resolveSlot(args);
      phoneStopsBySlot.set(slot, (phoneStopsBySlot.get(slot) ?? 0) + 1);
      slotStopGen.set(slot, (slotStopGen.get(slot) ?? 0) + 1);
      abortSlotCommands(slot);
      try {
        const stoppingExpo = expoBySlot.get(slot)?.stop();
        for (const [key, entry] of [...tunnels]) {
          if (entry.slot === slot) stopTunnel(key, entry);
        }
        const [result, metro] = await Promise.allSettled([stopPhone(args), stoppingExpo]);
        if (result.status === "rejected") throw result.reason;
        if (metro.status === "rejected") throw metro.reason;
        return result.value;
      } finally {
        const next = (phoneStopsBySlot.get(slot) ?? 1) - 1;
        if (next <= 0) phoneStopsBySlot.delete(slot);
        else phoneStopsBySlot.set(slot, next);
      }
    },

    async tunnelStart(args: { localPort?: unknown; localHost?: unknown; slot?: unknown } | undefined) {
      const slot = resolveSlot(args);
      const command = phoneCommand(slot);
      const localPort = localPortOf(args?.localPort);
      const requested = args?.localHost;
      const localHost = requested === "localhost" || requested === undefined ? "127.0.0.1" : requested;
      if (localHost !== "127.0.0.1" && localHost !== "::1") throw new CloudPhoneError("The tunnel host must be localhost, 127.0.0.1 or ::1.", "bad_request");
      if (tunnels.size) await currentAccount();
      command.check();
      const tunnel = openTunnel(localPort, localHost, cloudPhoneCallerChat(args), undefined, slot);
      const phonePort = await tunnel.ready();
      return { localPort, phonePort, url: `http://127.0.0.1:${phonePort}`, idleSeconds: tunnel.idleSeconds() };
    },

    async tunnelStatus(args?: { slot?: unknown; allSlots?: boolean }) {
      if (tunnels.size) await currentAccount();
      const targetSlot = args?.allSlots === true ? null : resolveSlot(args);
      const matched = [...tunnels.values()].filter((entry) => targetSlot === null || entry.slot === targetSlot);
      const idleSeconds = matched.reduce(
        (max, entry) => Math.max(max, entry.phone ? CLOUD_PHONE_PROVIDER_IDLE_SECONDS[entry.phone.provider] : CLOUD_PHONE_IDLE_SECONDS),
        CLOUD_PHONE_IDLE_SECONDS,
      );
      return {
        tunnels: matched.map((entry) => entry.relay?.status()
          ?? { localPort: entry.localPort, phonePort: null, state: "connecting", connections: 0 }),
        idleSeconds,
      };
    },

    tunnelStop(args?: { localPort?: unknown; slot?: unknown; all?: boolean; allSlots?: boolean }) {
      const localPort = args?.localPort === undefined ? null : localPortOf(args.localPort);
      const stopAllSlots = args?.allSlots === true
        || (args?.all === true && args?.slot === undefined && !process.env.DAEX_CLOUD_PHONE_SLOT?.trim());
      const targetSlot = stopAllSlots ? null : resolveSlot(args);
      const stopped: number[] = [];
      for (const [key, entry] of [...tunnels]) {
        if ((targetSlot === null || entry.slot === targetSlot) && (localPort === null || localPort === entry.localPort)) {
          stopTunnel(key, entry);
          stopped.push(entry.localPort);
        }
      }
      return { stopped };
    },

    async expoPreview(args: CloudExpoPreviewArgs & { slot?: unknown; needs?: unknown }) {
      const slot = resolveSlot(args);
      const command = phoneCommand(slot);
      if (tunnels.size) await currentAccount();
      command.check();
      const { root, sub } = projectArgs(args);
      const chatSessionId = cloudPhoneCallerChat(args);
      const rawNeeds = Array.isArray(args?.needs) ? args.needs : typeof args?.needs === "string" ? args.needs.split(/[,\s]+/).filter(Boolean) : [];
      if (!rawNeeds.every(isCloudPhoneAbility)) throw new CloudPhoneError(`needs is a list of ${CLOUD_PHONE_ABILITIES.join(", ")}.`, "bad_request");
      const extraNeeds = cloudPhoneAbilitiesOf(rawNeeds);
      if (extraNeeds.length) {
        const heldNow = heldFor(slot);
        if (heldNow) assertPhoneMatchesNeeds(heldNow, extraNeeds);
      }
      let preview = expoBySlot.get(slot);
      if (!preview) {
        preview = createCloudExpoPreview(demoLogger);
        expoBySlot.set(slot, preview);
      }
      // The whole build, upload included, keeps this slot's agent phone from its after-turn stop.
      return withProjectWork(slot, async () => {
        let bundleId: string | null = EXPO_GO_IOS_BUNDLE_ID;
        const result = await preview.preview({ ...args, root, path: sub }, {
          connect: (port, app, stopped) => {
            command.check();
            bundleId = app.route === "expo-go" ? EXPO_GO_IOS_BUNDLE_ID : app.build.bundleId;
            const artifact: CloudPhoneArtifact | null = app.route === "dev-build"
              ? { kind: "simulator", versionId: app.build.version }
              : app.app.from === "server" ? { kind: "expo_go", sdkMajor: app.app.sdkMajor, clientVersion: app.app.clientVersion } : null;
            return openTunnel(port, "127.0.0.1", chatSessionId, stopped, slot, {
              ...(bundleId ? { appPackage: bundleId } : {}),
              ...(app.route === "dev-build" ? { buildVersion: app.build.version } : {}),
              ...(artifact ? { artifact } : {}),
            }, extraNeeds);
          },
          expoGo: async (sdkMajor) => {
            const { byArtifact } = await buildFirstRoute(await currentAccount(), [], slot);
            const served = byArtifact && sdkMajor ? await artifacts.resolveExpoGo(await currentAccount(), sdkMajor) : null;
            if (served) return { from: "server", sdkMajor: served.sdk_major, clientVersion: served.client_version, bundleIdentifier: served.bundle_id };
            return { from: "machine", ...await ensureExpoGoIosApp(sdkMajor, { logger: demoLogger }) };
          },
          buildDevClient: (appDir, hasDevClient, check) => buildDevClient({ root, appDir, hasDevClient, slot, chatSessionId }, command, () => { command.check(); check(); }),
        });
        if (extraNeeds.length) {
          const finalHeld = heldFor(slot);
          if (finalHeld) assertPhoneMatchesNeeds(finalHeld, extraNeeds, bundleId ? { appPackage: bundleId } : undefined);
        }
        return result;
      }).finally(() => command.release());
    },

    async expoStatus(args?: { laneId?: string | null; root?: string; slot?: unknown; allSlots?: boolean }) {
      if (tunnels.size) await currentAccount();
      if (args?.allSlots === true) {
        return { servers: [...expoBySlot.values()].flatMap((preview) => preview.status(args).servers) };
      }
      return expoBySlot.get(resolveSlot(args))?.status(args) ?? { servers: [] };
    },

    async expoStop(args?: { laneId?: string | null; root?: string; all?: boolean; slot?: unknown; allSlots?: boolean }) {
      const stopAllSlots = args?.allSlots === true
        || (args?.all === true && args?.slot === undefined && !process.env.DAEX_CLOUD_PHONE_SLOT?.trim());
      if (stopAllSlots) {
        const results = await Promise.all([...expoBySlot.values()].map((preview) => preview.stop(args)));
        return { stopped: results.flatMap((result) => result.stopped), cancelled: results.reduce((sum, result) => sum + result.cancelled, 0) };
      }
      return expoBySlot.get(resolveSlot(args))?.stop(args) ?? { stopped: [], cancelled: 0 };
    },


    /**
     * Builds the project at `root` with no phone, to check that it compiles:
     * where this account's builds run on build runners. It uses credits at the
     * phone's price while it runs. When it works, `launch` of the same source
     * installs it without building again. Elsewhere (builds on the phone itself) it is
     * refused with a sentence, and spends nothing.
     */
    async build(args: { root?: unknown; path?: unknown; scheme?: unknown; configuration?: unknown; clean?: unknown; xcode?: unknown; slot?: unknown } | null | undefined): Promise<CloudPhoneToolAnswer & { files: number; bytes: number; job: string | null }> {
      const slot = resolveSlot(args);
      const command = phoneCommand(slot);
      try {
      const project = projectBuild(args);
      // Nothing is packed where no build can run before a phone: said at once, spending nothing.
      const plan = await project.plan(command.signal);
      const needs: CloudPhoneBuildNeed[] = plan.expo ? ["expo"] : [];
      const { route } = await buildFirstRoute(await currentAccount(), needs, slot);
      // An Expo app with the account's phone running where it can't build: `launch` can't build it there either.
      if (route !== "runner") return { ...textAnswer(plan.expo && route === "running_lacks" ? EXPO_PHONE_CANT_BUILD : BUILD_NEEDS_PHONE, true), files: 0, bytes: 0, job: null };
      command.check();
      const preparedBuild = await plan.prepare(command.signal);
      const { packedBytes, cleanup, input, reuse } = preparedBuild;
      try {
        const first = await buildBeforePhone({ builds: input.builds ?? [], slot, chatSessionId: cloudPhoneCallerChat(args), reuse, lookup: input }, onRunner(input), command);
        const sized = { files: preparedBuild.count, bytes: packedBytes() };
        if (!first) return { ...textAnswer(BUILD_NEEDS_PHONE, true), ...sized, job: null };
        if (!first.built.ok) return { ...failedBuildAnswer(first.built, first.spent), ...sized, job: first.built.job };
        const words = first.reused
          ? `It builds: the source hasn't changed since build ${first.built.job}, which worked.`
          : first.built.reusedFingerprint
            ? `Built in ${first.built.seconds} s (native build skipped: unchanged inputs; build ${first.built.job}) with no cloud iPhone started.`
            : `Built in ${first.built.seconds} s with no cloud iPhone started (build ${first.built.job}).`;
        return { ...textAnswer(`${words} ${BRAND.CLI} apple launch installs this build on the phone without building again while the source stays the same.`), ...sized, job: first.built.job };
      } finally {
        await cleanup();
      }
      } finally {
        command.release();
      }
    },

    /**
     * A signed App Store release of the project at `root`, with no Mac and
     * no phone: packed as a build is (no key file ever goes up), archived on
     * DAEX Cloud's build runners, signed with the account's App Store Connect
     * key (the server reads it from the account's vault; it never reaches
     * this machine) and sent to App Store Connect, where TestFlight shows it
     * once Apple has processed it. On every plan, within the monthly build
     * limit. `buildNumber`: CFBundleVersion, else the server picks a higher
     * one (the UTC minute); `team`, `bundleId`: the Apple team to sign with
     * and a check of the app's bundle id. Always a fresh build.
     */
    async release(args: { root?: unknown; path?: unknown; scheme?: unknown; configuration?: unknown; clean?: unknown; xcode?: unknown; buildNumber?: unknown; team?: unknown; bundleId?: unknown } | null | undefined): Promise<CloudPhoneToolAnswer & { job: string | null; buildNumber: string | null }> {
      // Checked as the server checks them (`CLOUD_RELEASE_ARGS`), before anything is packed or sent.
      const releaseArg = (field: keyof typeof CLOUD_RELEASE_ARGS): string | undefined => {
        const value = textArg(args?.[field], field, 200);
        if (value && !CLOUD_RELEASE_ARGS[field].pattern.test(value)) throw new CloudPhoneError(CLOUD_RELEASE_ARGS[field].words, "bad_request");
        return value;
      };
      const buildNumber = releaseArg("buildNumber");
      const team = releaseArg("team");
      const bundleId = releaseArg("bundleId");
      const driver = Object.values(drivers).find((candidate) => candidate.releaseOnRunner);
      if (!driver?.releaseOnRunner) throw new CloudPhoneError(`Update ${BRAND.NAME} to send App Store releases from ${BRAND.CLOUD_NAME}.`, "no_account");
      const { packed, input } = await projectBuild(args).pack();
      try {
        const released = await driver.releaseOnRunner(await currentAccount(), { ...input, ...(buildNumber ? { buildNumber } : {}), ...(team ? { team } : {}), ...(bundleId ? { bundleId } : {}) });
        if (!released.ok) return { ...released.answer, job: released.job, buildNumber: buildNumber ?? null };
        const minutes = Math.max(1, Math.round(released.seconds / 60));
        return {
          ...textAnswer(`Sent build ${released.buildNumber} to App Store Connect in about ${minutes} min (build ${released.job}), signed with this account's App Store Connect key. TestFlight shows it once Apple has processed it, often 5 to 30 minutes. No cloud iPhone was started. ${BRAND.CLI} apple build-log ${released.job} shows the whole log.`),
          job: released.job,
          buildNumber: released.buildNumber,
        };
      } finally {
        await removePackedFile(packed.file, deps.logger, "cloud_phone.project_cleanup_failed");
      }
    },

    /**
     * An unsigned ARM64 device `.ipa` built on DAEX Cloud's remote macOS runner
     * (ZERO Apple Developer account, ZERO credits spent). Downloads
     * the `.ipa` to `outPath` (or a temp file) so AppDrop or other share
     * providers can upload it directly from Windows, Linux, or macOS.
     */
    async buildUnsignedIpa(
      args: { root?: unknown; path?: unknown; scheme?: unknown; configuration?: unknown; clean?: unknown; xcode?: unknown; outPath?: unknown } | null | undefined,
      proof?: Pick<CloudPhoneProofTarget, "projectRoot"> | null,
    ): Promise<CloudPhoneToolAnswer & { job: string | null; version: string | null; ipaPath: string | null; downloadUrl: string | null; bundleId: string | null; seconds: number | null }> {
      const driver = Object.values(drivers).find((candidate) => candidate.unsignedIpaOnRunner);
      if (!driver?.unsignedIpaOnRunner) {
        throw new CloudPhoneError(`Update ${BRAND.NAME} to build unsigned .ipa files in ${BRAND.CLOUD_NAME}.`, "no_account");
      }
      const requestedOut = textArg(args?.outPath, "outPath", 1_000);
      const projectRoot = proof?.projectRoot ?? null;
      let packArgs: { root?: unknown; path?: unknown; scheme?: unknown; configuration?: unknown; clean?: unknown; xcode?: unknown } | null | undefined = args;
      if (projectRoot) {
        const { root: candidateRoot, sub: candidateSub } = projectArgs(args);
        const realpathNative = fs.realpathSync.native ?? fs.realpathSync;
        const canonicalTrusted = realpathNative(projectRoot);
        const canonicalCandidate = realpathNative(candidateRoot);
        const normalizePath = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);
        const normTrusted = normalizePath(canonicalTrusted);
        const normCandidate = normalizePath(canonicalCandidate);
        const withinTrusted = normCandidate === normTrusted || normCandidate.startsWith(`${normTrusted}${path.sep}`);
        if (!withinTrusted) {
          throw new CloudPhoneError("root must be inside the current project.", "bad_request");
        }
        let verifiedSub: string | undefined = candidateSub;
        if (candidateSub) {
          const targetSub = path.join(canonicalCandidate, candidateSub);
          if (!fs.existsSync(targetSub)) {
            throw new CloudPhoneError("path is a folder inside the project.", "bad_request");
          }
          const canonicalSub = realpathNative(targetSub);
          const normSub = normalizePath(canonicalSub);
          if (normSub !== normTrusted && !normSub.startsWith(`${normTrusted}${path.sep}`)) {
            throw new CloudPhoneError("path must stay inside the current project.", "bad_request");
          }
          verifiedSub = path.relative(canonicalCandidate, canonicalSub) || ".";
        }
        // Pack from the canonical verified path so symlink + `..` segments cannot redirect Git/tar.
        packArgs = { ...args, root: canonicalCandidate, path: verifiedSub };
      }
      // Snapshot account BEFORE packing so an account switch mid-pack cannot bill/upload to the wrong account.
      const account = await currentAccount();
      const { packed, input } = await projectBuild(packArgs).pack();
      try {
        const built = await driver.unsignedIpaOnRunner(account, input);
        if (!built.ok) {
          return { ...built.answer, job: built.job, version: null, ipaPath: null, downloadUrl: null, bundleId: null, seconds: null };
        }
        const MAX_UNSIGNED_IPA_BYTES = 500 * 1024 * 1024;
        const downloaded = await fetchSafeArtifact(built.downloadUrl, {
          noun: "unsigned .ipa",
          signal: AbortSignal.timeout(10 * 60_000),
        });
        if (!downloaded.ok) {
          throw new CloudPhoneError(`Downloading the built .ipa failed (HTTP ${downloaded.status}).`, "download_failed");
        }
        const declaredLen = Number(downloaded.headers.get("content-length") ?? "0");
        if (Number.isFinite(declaredLen) && declaredLen > MAX_UNSIGNED_IPA_BYTES) {
          throw new CloudPhoneError("Downloaded .ipa exceeds the 500 MiB size limit.", "download_failed");
        }
        let ipaBytes: Buffer;
        if (downloaded.body && typeof downloaded.body.getReader === "function") {
          const reader = downloaded.body.getReader();
          const chunks: Buffer[] = [];
          let total = 0;
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value) {
                total += value.byteLength;
                if (total > MAX_UNSIGNED_IPA_BYTES) {
                  await reader.cancel().catch(() => {});
                  throw new CloudPhoneError("Downloaded .ipa exceeds the 500 MiB size limit.", "download_failed");
                }
                chunks.push(Buffer.from(value));
              }
            }
          } finally {
            reader.releaseLock();
          }
          ipaBytes = Buffer.concat(chunks, total);
        } else {
          const buf = Buffer.from(await downloaded.arrayBuffer());
          if (buf.byteLength > MAX_UNSIGNED_IPA_BYTES) {
            throw new CloudPhoneError("Downloaded .ipa exceeds the 500 MiB size limit.", "download_failed");
          }
          ipaBytes = buf;
        }
        // Verify ZIP magic bytes (`PK\x03\x04` or `PK\x05\x06`) before writing.
        if (
          ipaBytes.length < 4
          || ipaBytes[0] !== 0x50
          || ipaBytes[1] !== 0x4b
          || (ipaBytes[2] !== 0x03 && ipaBytes[2] !== 0x05)
          || (ipaBytes[3] !== 0x04 && ipaBytes[3] !== 0x06)
        ) {
          throw new CloudPhoneError("Downloaded artifact is not a valid .ipa archive.", "download_failed");
        }

        let target: string;
        if (requestedOut) {
          target = outputTarget(requestedOut, projectRoot, `ade-unsigned-${built.job.slice(0, 8)}.ipa`);
          writeOutput(target, requestedOut, projectRoot, ipaBytes);
        } else {
          const privateDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-unsigned-ipa-"));
          try {
            fs.chmodSync(privateDir, 0o700);
          } catch {
            // Windows ignores POSIX mode bits.
          }
          target = path.join(privateDir, "App.ipa");
          fs.writeFileSync(target, ipaBytes, { flag: "wx", mode: 0o600 });
        }
        const minutes = Math.max(1, Math.round(built.seconds / 60));
        return {
          ...textAnswer(`Built unsigned ARM64 .ipa in about ${minutes} min (build ${built.job}, no credits used). Saved to ${target}.`),
          job: built.job,
          version: built.version,
          ipaPath: target,
          downloadUrl: built.downloadUrl,
          bundleId: built.bundleId,
          seconds: built.seconds,
        };
      } finally {
        await removePackedFile(packed.file, deps.logger, "cloud_phone.project_cleanup_failed");
      }
    },

    /**
     * A build's whole log by its job (a failed build's answer names it), for
     * this account: saved to `outPath` (inside the project or the temp folder;
     * a temp file by default), with its steps, its first errors and its tail
     * as the answer. No phone is needed or started.
     */
    async buildLog(args: { job?: unknown; outPath?: unknown; grep?: unknown } | null | undefined, proof?: CloudPhoneProofTarget | null): Promise<CloudPhoneToolAnswer & { path: string; lines: number; complete: boolean }> {
      const job = textArg(args?.job, "job", 64);
      if (!job || !BUILD_JOB_ID.test(job)) throw new CloudPhoneError("job is the build's id, as a failed build's answer names it.", "bad_request");
      const grep = textArg(args?.grep, "grep", 300);
      const pattern = grep ? (() => { try { return new RegExp(grep, "i"); } catch { return null; } })() : null;
      const requested = textArg(args?.outPath, "outPath", 1_000);
      const projectRoot = proof?.projectRoot ?? null;
      const target = outputTarget(requested, projectRoot, `ade-cloud-iphone-build-${job.slice(0, 8)}.log`);
      const driver = runnerDriver();
      if (!driver?.buildLog) throw new CloudPhoneError("This account's cloud iPhones keep no build logs here.", "bad_request");
      // The build output of the person's own code, as it is: never rewritten.
      const log = await driver.buildLog(await currentAccount(), job);
      writeOutput(target, requested, projectRoot, `${log.lines.join("\n")}\n`);
      const matched = grep ? log.lines.filter((line) => (pattern ? pattern.test(line) : line.toLowerCase().includes(grep.toLowerCase()))).slice(0, 80) : [];
      const errors = [...new Set(log.lines.filter((line) => /:\d+(:\d+)?: (fatal )?error:/.test(line)))].slice(0, 40);
      const text = [
        `Build ${job}: ${log.status}.`,
        ...log.steps.map((step) => `  ${step.name}: ${step.status ?? "not run"}${step.seconds != null ? ` (${step.seconds} s)` : ""}`),
        `${log.lines.length} lines${log.complete ? "" : " (the newest; older ones were not read)"}, saved to ${target}.`,
        ...(grep ? ["", `Lines matching ${JSON.stringify(grep)} (${matched.length}${matched.length === 80 ? "+" : ""}):`, ...matched] : []),
        ...(!grep && errors.length ? ["", "Compiler errors:", ...errors] : []),
        ...(!grep ? ["", "The end of the log:", ...log.lines.slice(-20)] : []),
      ].join("\n");
      return { ...textAnswer(text), path: target, lines: log.lines.length, complete: log.complete };
    },

    /**
     * Whether this brain's live cloud iPhone keeps its cloud computer awake.
     * A person's taps go straight to the phone's provider, so the computer's
     * brain sees no use while someone works the phone; its keep-awake asks
     * here once a minute. With no live run it answers false and reads
     * nothing. With one, it reads the phone (at most once a minute): ended or
     * gone settles the run (so the next ask reads nothing) and answers false;
     * starting or ready answers true; a phone it can't read counts only until
     * the phone's time limit after it was ready, so the computer is never held
     * awake past the longest a phone can live.
     */
    async keepsComputerAwake(now = Date.now()): Promise<boolean> {
      const runs = [...liveRunBySlot.values()];
      if (!runs.length) return false;
      const startedAt = Date.now();
      let anyAwake = false;
      for (const run of runs) {
        const cached = awakeReadByPhone.get(run.phoneId);
        if (cached && now - cached.at < KEEP_AWAKE_READ_MS) {
          if (cached.awake) anyAwake = true;
          continue;
        }
        const read = await driverOf(run.phone).read(run.phone).catch((error: unknown) => {
          deps.logger?.warn?.("cloud_phone.keep_awake_read_failed", { error: error instanceof Error ? error.message : String(error) });
          return null;
        });
        if (read?.state === "ended") announceEnd(run, read.end);
        else if (read?.state === "gone") announceEnd(run, { why: null, at: null });
        const live = read?.state === "starting" || read?.state === "ready";
        const unreadable = read == null || read.state === "unreadable";
        if (unreadable) {
          if (!awakeUnreadableSinceByPhone.has(run.phoneId)) {
            awakeUnreadableSinceByPhone.set(run.phoneId, now);
            if (awakeUnreadableSinceByPhone.size > RECENT_PHONES_LIMIT) awakeUnreadableSinceByPhone.delete(awakeUnreadableSinceByPhone.keys().next().value as string);
          }
        } else {
          awakeUnreadableSinceByPhone.delete(run.phoneId);
        }
        const unreadableAt = awakeUnreadableSinceByPhone.get(run.phoneId);
        const withinLimit = now - (run.readyAt ?? run.heldAt) < Math.max(CLOUD_PHONE_MAX_MINUTES, CLOUD_PHONE_EXTENDED_MAX_MINUTES) * 60_000;
        const withinUnreadableGrace = unreadableAt != null && now - unreadableAt < 5 * 60_000;
        const awake = live || (unreadable && withinLimit && withinUnreadableGrace);
        // From its answer: a slow one, counted from its question, is old at once and is asked again.
        awakeReadByPhone.set(run.phoneId, { at: now + (Date.now() - startedAt), awake });
        if (awakeReadByPhone.size > RECENT_PHONES_LIMIT) awakeReadByPhone.delete(awakeReadByPhone.keys().next().value as string);
        if (awake) anyAwake = true;
      }
      return anyAwake;
    },

    /**
     * The pane's "still here": one cheap call (the screen as text) to the live
     * phone, which NoMac counts as use, so a person watching doesn't hit the
     * idle stop. Never starts a phone: with none live here it answers `ok: false`.
     */
    async keepAlive(args?: { slot?: unknown } | null): Promise<{ ok: boolean }> {
      const slot = resolveSlot(args);
      await currentAccount();
      const heldNow = heldFor(slot);
      let phone = heldNow && heldNow.renewBy > Date.now() ? heldNow : null;
      if (!phone) {
        // Another machine's brain (or this one before a restart) started it:
        // take a token for the account's live phone. `attach` never starts
        // one: with none running the server answers phone_not_running.
        const client = await provider();
        // The cheap read first: no phone on, nothing to ask for.
        const state = await client.phoneState!(slotOpt(slot)).catch((error: unknown) => {
          deps.logger?.warn?.("cloud_phone.keep_alive_read_failed", { error: error instanceof Error ? error.message : String(error) });
          return null;
        });
        if (state?.phone?.state !== "ready") return { ok: false };
        let start: CloudPhoneStart;
        try {
          start = await client.phoneStart!({ attach: true, ...slotOpt(slot) });
        } catch (error) {
          if (error instanceof CloudProviderError && error.code === "phone_not_running") return { ok: false };
          throw error;
        }
        if (!start.reused) {
          // A server from before `attach` started a phone nobody asked for: stop it at once.
          deps.logger?.warn?.("cloud_phone.keep_alive_started_phone", { phoneId: start.phone.id });
          await client.phoneStop?.(slotOpt(slot)).catch((error: unknown) => {
            deps.logger?.warn?.("cloud_phone.keep_alive_stop_failed", { error: error instanceof Error ? error.message : String(error) });
          });
          return { ok: false };
        }
        if (start.phone.state !== "ready") return { ok: false };
        phone = hold(start, client, null, null, slot);
        phone.checkedAt = Date.now();
      }
      // Gone, or only this token (the next status read settles whether it ended).
      if ((await driverOf(phone).keepAlive(phone)) === "gone") {
        clearHeldIfSame(phone);
        return { ok: false };
      }
      touched(phone);
      noteViewerActivity(phone.phoneId);
      return { ok: true };
    },

    /** The screen as text: one element per line, with its label and center in points. */
    async look(args: { find?: unknown; screenshot?: unknown; full?: unknown; slot?: unknown } | null | undefined): Promise<CloudPhoneToolAnswer> {
      const slot = resolveSlot(args);
      const find = textArg(args?.find, "find", 200);
      return withPhone(cloudPhoneCallerChat(args), (phone, driver) => driver.look(phone, { ...(find ? { find } : {}), screenshot: args?.screenshot === true, ...(args?.full === true ? { full: true } : {}) }), undefined, { slot, onlyRunning: true });
    },

    /** Steps in `look`'s words: `tap "Sign In"`, `fill #email a@b.c`, `swipe up`, `wait "Welcome" 10` (`… exact`: the whole label), `home`. */
    async act(args: { steps?: unknown; slot?: unknown } | null | undefined): Promise<CloudPhoneToolAnswer> {
      const slot = resolveSlot(args);
      const steps = Array.isArray(args?.steps) ? args.steps.filter((step): step is string => typeof step === "string" && step.trim().length > 0) : [];
      if (!steps.length || steps.length > 50) throw new CloudPhoneError("steps is a list of 1 to 50 steps, e.g. [\"tap \\\"Sign In\\\"\"].", "bad_request");
      // A pinch needs a phone that does multi-touch.
      const need = steps.some((step) => /^\s*pinch\b/i.test(step)) ? "pinch" as const : undefined;
      const command = phoneCommand(slot);
      const batch: StepBatch = { check: command.check, completed: false };
      return withPhone(cloudPhoneCallerChat(args), async (phone, driver) => {
        const track = recordingTracks.get(phone.phoneId);
        const ringKey = track && steps.some(isTapStep) ? track.key : null;
        if (!ringKey && !steps.some((step) => exactWaitStep(step))) return driver.act(phone, steps, { check: command.check });
        try {
          return await actStepByStep(phone, driver, steps, ringKey, batch);
        } catch (error) {
          // withPhone can retry an untouched batch, never replay an earlier tap.
          if (batch.completed && error instanceof CloudPhoneGoneError) throw new CloudPhoneError("The cloud iPhone ended during the action sequence.", "phone_ended");
          throw error;
        }
      }, need, { slot, command, onlyRunning: true, retryBy: () => batch.waitBy }).catch((error: unknown) => {
        command.check();
        const wait = exactWaitStep(steps[0]!);
        if (!batch.completed && wait && batch.waitBy !== undefined && Date.now() >= batch.waitBy && error instanceof CloudPhoneError && error.code === "tool_timeout") {
          return exactWaitTimeout(wait);
        }
        throw error;
      });
    },

    /**
     * A full-size PNG of the screen, saved to `outPath` (inside the project or
     * the temp folder; a temp file by default), and filed to the calling
     * project's proof drawer (`noProof` leaves it out).
     */
    async screenshot(
      args: (ProofOwners & { outPath?: unknown; noProof?: unknown; slot?: unknown }) | null | undefined,
      proof?: CloudPhoneProofTarget | null,
    ): Promise<{ path: string; link: string; bytes: number; artifactId: string | null }> {
      const slot = resolveSlot(args);
      // Checked before the phone is used: a refused path spends no minutes.
      const requested = textArg(args?.outPath, "outPath", 1_000);
      const projectRoot = proof?.projectRoot ?? null;
      const target = outputTarget(requested, projectRoot, `ade-cloud-iphone-${Date.now()}.png`);
      // A frame taken while an app draws its first screen comes back all
      // black: take it again a moment later, twice at most.
      let link = "";
      let bytes: Buffer = Buffer.alloc(0);
      for (let attempt = 0; attempt < BLANK_SCREENSHOT_TRIES; attempt += 1) {
        if (attempt > 0) await sleep(BLANK_SCREENSHOT_WAIT_STEPS_MS[Math.min(attempt - 1, BLANK_SCREENSHOT_WAIT_STEPS_MS.length - 1)]!);
        const shot = await withPhone(cloudPhoneCallerChat(args), (phone, driver) => driver.screenshot(phone), undefined, { slot, onlyRunning: true });
        link = shot.link;
        bytes = shot.bytes;
        if (!(shot.blank ?? pngLooksBlank(bytes))) break;
        deps.logger?.info?.("cloud_phone.screenshot_blank", { attempt });
      }
      // Checked again after the phone's seconds: a link planted meanwhile is refused, and the write never follows one.
      writeOutput(target, requested, projectRoot, bytes);
      const caption = textArg(args?.caption, "caption", 300) ?? `${BRAND.CLOUD_NAME} iPhone screenshot`;
      const artifactId = args?.noProof === true ? null : fileProof(proof, args ?? {}, { kind: "screenshot", path: target, mimeType: "image/png", title: caption });
      return { path: target, link, bytes: bytes.length, artifactId };
    },

    /**
     * Builds the project at `root` and starts it on the phone: packs what git
     * tracks there and uploads it. Where the account's builds run on build
     * runners, the build comes first and the phone starts only for a build
     * that worked (a failed one costs its own seconds only), and an unchanged
     * source installs the last build that worked again; elsewhere it builds on
     * the phone (`app_run`). Answers the app's first screen as text, or the
     * build's errors.
     */
    async launch(args: { root?: unknown; path?: unknown; scheme?: unknown; configuration?: unknown; env?: unknown; clean?: unknown; xcode?: unknown; slot?: unknown; needs?: unknown } | null | undefined): Promise<CloudPhoneToolAnswer & { files: number; bytes: number }> {
      const slot = resolveSlot(args);
      const rawNeeds = Array.isArray(args?.needs) ? args.needs : typeof args?.needs === "string" ? args.needs.split(/[,\s]+/).filter(Boolean) : [];
      if (!rawNeeds.every(isCloudPhoneAbility)) throw new CloudPhoneError(`needs is a list of ${CLOUD_PHONE_ABILITIES.join(", ")}.`, "bad_request");
      const extraNeeds = cloudPhoneAbilitiesOf(rawNeeds);
      // The whole build, upload included, keeps this slot's agent phone from its after-turn stop (without blocking other slots).
      return withProjectWork(slot, async () => {
      const command = phoneCommand(slot);
      const chatSessionId = cloudPhoneCallerChat(args);
      const env = textArg(args?.env, "env", 8_000);
      const project = projectBuild(args, env);
      let preparedBuild: Awaited<ReturnType<typeof project.prepare>>;
      try {
        preparedBuild = await project.prepare(command.signal);
      } catch (error) {
        command.release();
        throw error;
      }
      const { fingerprint, packedBytes, cleanup, input, buildKey, reuse } = preparedBuild;
      const builds = input.builds ?? [];
      // env values need a phone that passes them to the app.
      const needs = cloudPhoneAbilitiesOf([...(env ? ["launchEnv" as const] : []), ...extraNeeds]);
      const same = ["launch", input.root, buildKey, fingerprint, input.configuration, input.xcode, input.clean, env, needs];
      try {
        return await joinSameWork(command, chatSessionId, same, async () => {
        const appPackage = detectProjectBundleId(input.root, input.sub, input.configuration);
        devClientBySlot.delete(slot);
        const first = await buildBeforePhone({ builds, startPhone: { chatSessionId, needs, command, ...(appPackage ? { appPackage } : {}) }, reuse, lookup: input }, onRunner(input));
        command.check();
        if (first) {
          if (!first.built.ok) return { ...failedBuildAnswer(first.built, first.spent), files: preparedBuild.count, bytes: packedBytes() };
          const built = first.built;
          const { anyPhone } = first;
          const answer = await withPhone(chatSessionId, async (phone, driver) => {
            // Again: a preview may have put its dev client there while this built.
            devClientBySlot.delete(slot);
            if (driver.installBuilt) {
              return (await driver.installBuilt(phone, { version: built.version, seconds: first.reused ? null : built.seconds, reusedFingerprint: built.reusedFingerprint }, { ...(env ? { env } : {}), launch: true })).answer;
            }
            // This phone runs the app and never compiles it: the server puts the finished build on it.
            if (anyPhone) return launchBuild(phone, driver, built, first.reused, command);
            // The route moved to a phone that builds on itself while this built: it builds there.
            return input.expo ? textAnswer(EXPO_NEEDS_RUNNER, true) : await driver.run(phone, input);
          }, needs, {
            builds: anyPhone ? [] : builds, account: first.account, slot, command, ...(appPackage ? { appPackage } : {}), buildVersion: built.version,
            ...(anyPhone ? { artifact: { kind: "simulator" as const, versionId: built.version } } : {}),
          });
          return { ...answer, files: preparedBuild.count, bytes: packedBytes() };
        }
        // The phone that builds on itself (NoMac's) builds Debug or Release only: another
        // configuration is refused before a phone starts, so the refusal bills nothing.
        const refused = nomacConfigurationRefusal(input.configuration);
        if (refused && await nextPhoneBuildsOnItself(builds, slot)) return { ...textAnswer(refused, true), files: preparedBuild.count, bytes: packedBytes() };
        // Overlap NoMac git-remote / delta-sync preparation in parallel with `ensure()` (phone boot).
        if (input.root && !command.cancelled()) {
          const heldNow = heldFor(slot);
          const alreadyReady = Boolean(heldNow && Date.now() - heldNow.checkedAt < READY_TRUST_MS);
          input.nomacPrefetch = createNomacPrefetch(input.root, preparedBuild.prepared, alreadyReady, command.signal);
        }
        const answer = await withPhone(chatSessionId, (phone, driver) => {
          devClientBySlot.delete(slot);
          // Only a phone tried by a tester's own pick gets here with an Expo app: its builds run Xcode alone.
          if (input.expo && !driver.buildOnRunner) return Promise.resolve(textAnswer(EXPO_NEEDS_RUNNER, true));
          return driver.run(phone, input);
        }, needs, { builds, slot, command, ...(appPackage ? { appPackage } : {}) });
        return { ...explainBuildFailure(answer), files: preparedBuild.count, bytes: packedBytes() };
        });
      } finally {
        command.release();
        await input.nomacPrefetch?.cancel?.();
        await cleanup();
      }
      });
    },

    /**
     * Installs a Simulator `.app` built on this machine (Expo/EAS with
     * `"simulator": true`, React Native, Flutter `--simulator`): packs the
     * whole bundle, uploads it, has the phone unpack it in its own folder (by its contents), installs it,
     * and launches it by its bundle id unless `launch` is false. With no
     * bundle id to name, the answer says it was installed and not launched.
     */
    async installApp(args: { appPath?: unknown; launch?: unknown; slot?: unknown; needs?: unknown } | null | undefined): Promise<CloudPhoneToolAnswer & { bundleId: string | null }> {
      const slot = resolveSlot(args);
      const rawNeeds = Array.isArray(args?.needs) ? args.needs : typeof args?.needs === "string" ? args.needs.split(/[,\s]+/).filter(Boolean) : [];
      if (!rawNeeds.every(isCloudPhoneAbility)) throw new CloudPhoneError(`needs is a list of ${CLOUD_PHONE_ABILITIES.join(", ")}.`, "bad_request");
      const extraNeeds = cloudPhoneAbilitiesOf(rawNeeds);
      const requested = textArg(args?.appPath, "appPath", 2_000);
      if (!requested) throw new CloudPhoneError("appPath is the Simulator .app folder to install.", "bad_request");
      const appPath = path.resolve(requested);
      if (/\.ipa$/i.test(appPath)) throw new CloudPhoneError(DEVICE_BUILD, "device_build");
      let directory = false;
      try {
        directory = fs.statSync(appPath).isDirectory();
      } catch {
        directory = false;
      }
      if (!directory || !/\.app$/i.test(appPath)) {
        throw new CloudPhoneError("appPath is an existing .app folder made by a Simulator build.", "bad_request");
      }
      if (supportedPlatformOf(appPath) === "iPhoneOS") throw new CloudPhoneError(DEVICE_BUILD, "device_build");
      // The app's own Info.plist names it; the install answer is the fallback.
      const plistId = bundleIdOfApp(appPath);
      // Its contents name it, so an app installed before (Expo Go of one SDK) goes up no more. Read and packed only
      // when a driver asks, each once.
      const command = phoneCommand(slot);
      const lazy = createLazyCloudPhoneApp(appPath, { logger: deps.logger, bundleId: plistId, stillWanted: command.check });
      const { app } = lazy;
      const chatSessionId = cloudPhoneCallerChat(args);
      try {
        // Where builds run before a phone, the app is registered as a build first (by its contents, with no runner where
        // the server can; else handed back through one): the phone starts only for one that worked.
        const first = await buildBeforePhone({ builds: [], startPhone: { chatSessionId, needs: extraNeeds, command, ...(plistId ? { appPackage: plistId } : {}) } }, (driver, account, nearlyDone, awake, targetSlot, run) => driver.buildApp(account, app, nearlyDone, awake, targetSlot, run));
        command.check();
        if (first && !first.built.ok) return { ...failedBuildAnswer(first.built, first.spent), bundleId: plistId };
        const built = first?.built.ok ? first.built : null;
        // With no build made before the phone, eagerly pack unless the target phone is confirmed to use a ZIP-based
        // provider — keeping packaging preflight whenever the route is NoMac or unknown (failed state read).
        if (!built && !(await confirmedZipInstallRoute(slot))) await app.pack();
        return await withPhone(chatSessionId, async (phone, driver) => {
          const installed = built && driver.installBuilt
            ? await driver.installBuilt(phone, { version: built.version, seconds: built.seconds }, { launch: false, prebuilt: true })
            : await driver.install(phone, { app });
          const bundleId = plistId ?? installed.bundleId;
          if (bundleId === EXPO_GO_IOS_BUNDLE_ID && !installed.answer.failed) expoInstalledBySlot.delete(slot);
          devClientBySlot.delete(slot);
          if (args?.launch === false || installed.answer.failed) return { ...installed.answer, bundleId };
          command.check();
          // Launched only by name: unnamed, NoMac launches the app launched LAST, which may be an earlier build's.
          if (!bundleId) {
            return { ...joinAnswers([installed.answer, textAnswer(`Installed, but not launched: ${BRAND.NAME} could not tell the app's bundle id. Launch it with ${BRAND.CLI} apple relaunch --bundle-id <id>.`)]), bundleId };
          }
          // The install is done: a phone gone at the launch is told, never answered by installing all over again.
          const launched = await driver.control(phone, { action: "launch", app: bundleId }).catch((error: unknown) => {
            if (!(error instanceof CloudPhoneGoneError)) throw error;
            return textAnswer("Installed, but the cloud iPhone stopped before the app launched. A new phone won't have it: run the install again.", true);
          });
          return { ...joinAnswers([installed.answer, launched]), bundleId };
        }, extraNeeds, { ...(first ? { account: first.account } : {}), slot, command, ...(plistId ? { appPackage: plistId } : {}), ...(built?.version ? { buildVersion: built.version } : {}) });
      } finally {
        await lazy.cleanup();
      }
    },

    /**
     * Apps and the phone: launch, terminate, open_url, location, push,
     * appearance, … (`app_control`). A launch's `args` (one token each) and
     * `env` (`KEY=VALUE`) are its launch values for that launch only.
     */
    async control(args: { action?: unknown; value?: unknown; app?: unknown; args?: unknown; env?: unknown; root?: unknown; slot?: unknown } | null | undefined): Promise<CloudPhoneToolAnswer> {
      const slot = resolveSlot(args);
      const action = textArg(args?.action, "action", 40);
      if (!action) throw new CloudPhoneError("action is required (launch, terminate, open_url, location, push, appearance, …).", "bad_request");
      const tokens = Array.isArray(args?.args) ? args.args : args?.args === undefined ? [] : null;
      if (!tokens || tokens.length > 256 || !tokens.every((token): token is string => typeof token === "string" && token.length <= 4_000)) {
        throw new CloudPhoneError("args is a list of up to 256 launch arguments.", "bad_request");
      }
      const env = textArg(args?.env, "env", 8_000);
      if ((tokens.length || env) && action !== "launch") throw new CloudPhoneError("Launch arguments and env values go with action launch.", "bad_request");
      // A provider that takes one string reads the tokens joined.
      const value = textArg(args?.value, "value") ?? (tokens.length ? tokens.join(" ") : undefined);
      const app = textArg(args?.app, "app", 300);
      const root = textArg(args?.root, "root", 2_000);
      const changesExpoGo = action === "restore_state" || (action === "uninstall" && (!app || app === EXPO_GO_IOS_BUNDLE_ID));
      // Refused here, before a phone starts and counts minutes: a misnamed or unnamed saved
      // state, and with no phone up, an action this brain doesn't know (a live phone's provider may still take it).
      if ((CLOUD_PHONE_STATE_ACTIONS as readonly string[]).includes(action)) {
        if (action !== "list_states" && !CLOUD_PHONE_STATE_NAME.test(value ?? "")) {
          throw new CloudPhoneError("Name the saved state: letters, digits, . _ or -, up to 64.", "bad_request");
        }
      } else if (!(CLOUD_PHONE_CONTROL_ACTIONS as readonly string[]).includes(action) && (/state/i.test(action) || !heldFor(slot))) {
        throw new CloudPhoneError(/state/i.test(action)
          ? `${action} isn't a saved-state action: ${CLOUD_PHONE_STATE_ACTIONS.join(", ")} (${BRAND.CLI} apple state save|restore|list|delete). No phone was started.`
          : `${action} isn't a control ${BRAND.NAME} knows: ${CLOUD_PHONE_CONTROL_ACTIONS.join(", ")}. No phone was started.`, "bad_request");
      }
      const need = cloudPhoneControlAbility(action, value ?? env);
      if (action === "fold" && !(CLOUD_PHONE_FOLDS as readonly string[]).includes((value ?? "").toLowerCase())) {
        throw new CloudPhoneError(`fold is ${CLOUD_PHONE_FOLDS.join(", ")} (an iPhone Duo).`, "bad_request");
      }
      // Verify and read local `.storekit` files BEFORE starting a cloud iPhone (or showing an approval card),
      // so missing, symlinked, or out-of-workspace paths fail at zero cloud minutes and zero TOCTOU.
      const command = phoneCommand(slot);
      let storekitFile: VerifiedStoreKitFile | undefined;
      if (action === "storekit" && value !== undefined) {
        if (STOREKIT_UUID_PATTERN.test(value.trim())) {
          // Pre-uploaded StoreKit file UUIDs exist only on Revyl; reject before booting when NoMac is the only route.
          if (await confirmedNoMacOnlyRoute(slot)) {
            throw new CloudPhoneError("Pass a local .storekit file path on this cloud iPhone.", "bad_request");
          }
        } else if (!isStorekitReservedOrUuid(value)) {
          const verified = await readVerifiedStoreKitFile(value, root);
          if ("error" in verified) {
            throw new CloudPhoneError(verified.error, "bad_request");
          }
          storekitFile = verified;
        }
      }
      return withPhone(cloudPhoneCallerChat(args), async (phone, driver) => {
        try {
          return await driver.control(phone, {
            action,
            ...(value !== undefined ? { value } : {}),
            ...(app ? { app } : {}),
            ...(tokens.length ? { args: tokens } : {}),
            ...(env ? { env } : {}),
            ...(root ? { root } : {}),
            ...(storekitFile ? { storekitFile } : {}),
          });
        } finally {
          const current = heldFor(slot);
          if (changesExpoGo && current?.phoneId === phone.phoneId && current.account === phone.account) expoInstalledBySlot.delete(slot);
          if (action === "restore_state" || action === "uninstall") devClientBySlot.delete(slot);
        }
        // A fold with no phone up starts a Duo; on a phone of another model the start says to stop it first.
        // An app that comes with iOS (`com.apple.…`) opens on a new phone too. A new phone has no StoreKit file to read or clear.
      }, need, action === "fold" ? { device: "iphone-duo", slot, command }
        : { slot, command, onlyRunning: action === "storekit" ? !value?.trim() || STOREKIT_RESERVED_PATTERN.test(value.trim())
          : RUNNING_PHONE_CONTROLS.has(action) && !(action === "launch" && app?.startsWith("com.apple.")) });
    },

    async logs(args: { app?: unknown; since?: unknown; grep?: unknown; waitFor?: unknown; crashes?: unknown; slot?: unknown } | null | undefined): Promise<CloudPhoneToolAnswer> {
      const slot = resolveSlot(args);
      const app = textArg(args?.app, "app", 300);
      const since = textArg(args?.since, "since", 20);
      const grep = textArg(args?.grep, "grep", 300);
      const waitFor = textArg(args?.waitFor, "waitFor", 300);
      return withPhone(cloudPhoneCallerChat(args), (phone, driver) => driver.logs(phone, {
        ...(app ? { app } : {}),
        ...(since ? { since } : {}),
        ...(grep ? { grep } : {}),
        ...(waitFor ? { waitFor } : {}),
        ...(args?.crashes === true ? { crashes: true } : {}),
      }), undefined, { slot, onlyRunning: true });
    },

    /**
     * `start`, then `stop`: the stop downloads the MP4 (NoMac keeps its link 7
     * days) and files it to the proof drawer, while the phone keeps running.
     */
    async record(
      args: (ProofOwners & { action?: unknown; noProof?: unknown; slot?: unknown; plain?: unknown; keepIdle?: unknown }) | null | undefined,
      proof?: CloudPhoneProofTarget | null,
    ): Promise<CloudPhoneToolAnswer & { path: string | null; artifactId: string | null }> {
      const slot = resolveSlot(args);
      const action = args?.action === "start" || args?.action === "stop" ? args.action : null;
      if (!action) throw new CloudPhoneError("action is start or stop.", "bad_request");
      const chatSessionId = cloudPhoneCallerChat(args);
      const stoppedAtMs = Date.now();
      let phoneId: string | null = null;
      const { answer, video } = await withPhone(chatSessionId, (phone, driver) => {
        phoneId = phone.phoneId;
        return driver.record(phone, action);
      }, undefined, { slot, onlyRunning: action === "stop" });
      if (action === "start") {
        const plain = args?.plain === true || args?.keepIdle === true;
        if (!answer.failed && phoneId) beginRecordingTrack(phoneId, chatSessionId, args?.laneId, plain);
        return { ...answer, path: null, artifactId: null };
      }
      const track = phoneId ? (recordingTracks.get(phoneId) ?? null) : null;
      if (phoneId) recordingTracks.delete(phoneId);
      if (!video || answer.failed) {
        if (track) demoTrackRegistry.discard(track.key);
        return { ...answer, path: null, artifactId: null };
      }
      const stamp = Date.now();
      const extension = video.extension === "mov" ? "mov" : "mp4";
      const rawPath = path.join(os.tmpdir(), `ade-cloud-iphone-${stamp}-raw.${extension}`);
      const target = path.join(os.tmpdir(), `ade-cloud-iphone-${stamp}.mp4`);
      fs.writeFileSync(rawPath, video.bytes);
      let made: { path: string; demo: DemoArtifactMetadata | null };
      try {
        made = await demoOfRecording(rawPath, target, track, stoppedAtMs, args?.plain === true || args?.keepIdle === true);
      } catch (error) {
        if (!(error instanceof DemoRecordingUnusableError)) throw error;
        fs.rmSync(rawPath, { force: true });
        return { ...answer, failed: true, text: `${answer.text}\n\n${error.message}`, path: null, artifactId: null };
      }
      const caption = textArg(args?.caption, "caption", 300) ?? `${BRAND.CLOUD_NAME} iPhone recording`;
      const artifactId = args?.noProof === true ? null : fileProof(proof, args ?? {}, {
        kind: "video_recording",
        path: made.path,
        mimeType: made.path.endsWith(".mov") ? "video/quicktime" : "video/mp4",
        title: caption,
        description: [`Screen recording of the ${BRAND.CLOUD_NAME} iPhone.`, demoProofSentence(made.demo)].filter(Boolean).join(" "),
        ...(made.demo ? { metadata: { demo: made.demo, ...demoLengths(made.demo) } } : {}),
      });
      return { ...answer, path: made.path, artifactId };
    },

    async runTests(args: { root?: unknown; path?: unknown; scheme?: unknown; only?: unknown; slot?: unknown } | null | undefined): Promise<CloudPhoneToolAnswer> {
      const slot = resolveSlot(args);
      // The whole build, upload included, keeps this slot's agent phone from its after-turn stop (without blocking other slots).
      return withProjectWork(slot, async () => {
      const command = phoneCommand(slot);
      const { root, sub } = projectArgs(args);
      const chatSessionId = cloudPhoneCallerChat(args);
      const scheme = textArg(args?.scheme, "scheme", 200);
      const only = textArg(args?.only, "only", 2_000);
      const packState: { file: string | null; promise: Promise<CloudPhonePacked> | null } = { file: null, promise: null };
      try {
        // An Expo app is refused before anything is packed.
        const plan = await planProject(root, sub, command.signal);
        command.check();
        if (plan.expo) return textAnswer(`The cloud iPhone runs XCTest suites of Xcode projects, not an Expo app's tests. Run them where you work (npx jest), or drive the app with ${BRAND.CLI} apple launch and ${BRAND.CLI} apple act.`, true);
        let testSub: string | undefined;
        let testFingerprint: string;
        let testPrepared: PreparedProject | undefined;
        let testScope: UploadScopeName | undefined;
        let testInput: CloudPhoneRunInput | undefined;
        let testProject: CloudPhoneRunInput["project"];
        if (plan.prepare) {
          const prepared = await plan.prepare(command.signal);
          testSub = prepared.sub;
          testFingerprint = prepared.fingerprint;
          testPrepared = prepared;
          testScope = prepared.scope;
          logUploadScope(prepared);
          testProject = () => {
            if (!packState.promise) {
              const attempt = prepared.packTar(command.signal).then((packed) => {
                packState.file = packed.file;
                // An edit during the wait can change what goes up, and so where.
                if (testInput) testInput.name = cloudPhoneProjectName(root, prepared.scope);
                return packed;
              });
              packState.promise = attempt;
              void attempt.catch(() => {
                if (packState.promise === attempt) packState.promise = null;
              });
            }
            return packState.promise;
          };
        } else {
          const packed = await plan.pack(command.signal);
          packState.file = packed.file;
          testSub = packed.sub;
          testFingerprint = packed.fingerprint;
          testScope = packed.scope;
          testProject = packed;
        }
        return await joinSameWork(command, chatSessionId, ["tests", root, testSub, testFingerprint, scheme, only], async () => {
          const heldNow = heldFor(slot);
          const alreadyReady = Boolean(heldNow && Date.now() - heldNow.checkedAt < READY_TRUST_MS);
          const nomacPrefetch = !command.cancelled() ? createNomacPrefetch(root, testPrepared, alreadyReady, command.signal) : undefined;
          const input: CloudPhoneRunInput & { only?: string } = {
            project: testProject,
            ...(testPrepared ? { projectFiles: testPrepared.projectFiles, scopedSync: scopedSyncOf(testPrepared) } : {}),
            ...(nomacPrefetch ? { nomacPrefetch } : {}),
            root,
            name: cloudPhoneProjectName(root, testScope),
            ...(testSub ? { sub: testSub } : {}),
            ...(scheme ? { scheme } : {}),
            ...(only ? { only } : {}),
          };
          testInput = input;
          try {
            return explainBuildFailure(await withPhone(chatSessionId, (phone, driver) => abilityCall(driver.test, "tests").call(driver, phone, input), "tests", { slot, command }));
          } finally {
            await nomacPrefetch?.cancel?.();
          }
        });
      } finally {
        command.release();
        const settled = packState.promise ? await packState.promise.catch(() => null) : null;
        const file = settled?.file ?? packState.file;
        if (file) await removePackedFile(file, deps.logger, "cloud_phone.project_cleanup_failed");
      }
      });
    },

    /** The app's CPU, memory and frame rate over the next `seconds` (default 5, at most 30). */
    async perf(args: { seconds?: unknown; slot?: unknown } | null | undefined): Promise<CloudPhoneToolAnswer> {
      const slot = resolveSlot(args);
      const seconds = typeof args?.seconds === "number" && Number.isFinite(args.seconds) ? Math.min(30, Math.max(1, Math.round(args.seconds))) : undefined;
      return withPhone(cloudPhoneCallerChat(args), (phone, driver) => abilityCall(driver.perf, "perf").call(driver, phone, seconds ? { seconds } : {}), "perf", { slot, onlyRunning: true });
    },

    /** Live HTTP/HTTPS network requests captured on the cloud iPhone. */
    async networkRequests(args: { limit?: unknown; cursor?: unknown; grep?: unknown; filter?: unknown; slot?: unknown } | null | undefined): Promise<CloudPhoneToolAnswer> {
      const slot = resolveSlot(args);
      const limit = typeof args?.limit === "number" && Number.isFinite(args.limit) ? Math.min(500, Math.max(1, Math.round(args.limit))) : undefined;
      const cursor = textArg(args?.cursor, "cursor", 200);
      const grep = textArg(args?.grep, "grep", 300) ?? textArg(args?.filter, "filter", 300);
      return withPhone(cloudPhoneCallerChat(args), (phone, driver) => abilityCall(driver.networkRequests, "network").call(driver, phone, {
        ...(limit !== undefined ? { limit } : {}),
        ...(cursor ? { cursor } : {}),
        ...(grep ? { grep } : {}),
      }), "network", { slot, onlyRunning: true });
    },

    /** WCAG accessibility audit of the current screen on the cloud iPhone. */
    async a11yAudit(args: { slot?: unknown } | null | undefined): Promise<CloudPhoneToolAnswer> {
      const slot = resolveSlot(args);
      return withPhone(cloudPhoneCallerChat(args), (phone, driver) => abilityCall(driver.a11yAudit, "a11yAudit").call(driver, phone), "a11yAudit", { slot, onlyRunning: true });
    },

    /** Reads, sets (including `increase_contrast`), or resets accessibility settings on the cloud iPhone. */
    async a11ySettings(args: { action?: unknown; increaseContrast?: unknown; boldText?: unknown; reduceMotion?: unknown; displaySize?: unknown; slot?: unknown } | null | undefined): Promise<CloudPhoneToolAnswer> {
      const slot = resolveSlot(args);
      const increaseContrast = typeof args?.increaseContrast === "boolean" ? args.increaseContrast : undefined;
      const boldText = typeof args?.boldText === "boolean" ? args.boldText : undefined;
      const reduceMotion = typeof args?.reduceMotion === "boolean" ? args.reduceMotion : undefined;
      const displaySize = textArg(args?.displaySize, "displaySize", 40);
      if (boldText !== undefined) {
        throw new CloudPhoneError("--bold-text is not supported on iOS simulators (Android 12+ only). Use --increase-contrast on iOS.", "bad_request");
      }
      if (reduceMotion !== undefined) {
        throw new CloudPhoneError(`--reduce-motion is not available on an iOS simulator (Android/Chrome only). Use a Mac simulator's ${BRAND.CLI} apple accessibility for reduced motion.`, "bad_request");
      }
      if (displaySize !== undefined) {
        throw new CloudPhoneError(`--display-size is not available on an iOS simulator (Android only). Use ${BRAND.CLI} apple content-size for Dynamic Type on iOS.`, "bad_request");
      }
      const hasAny = increaseContrast !== undefined;
      const rawAction = textArg(args?.action, "action", 20)?.toLowerCase();
      const action: "get" | "set" | "reset" = rawAction === "reset" ? "reset"
        : rawAction === "set" ? "set"
          : rawAction === "get" ? "get"
            : hasAny ? "set" : "get";
      if (rawAction && rawAction !== "get" && rawAction !== "set" && rawAction !== "reset") {
        throw new CloudPhoneError("action must be get, set, or reset.", "bad_request");
      }
      if (action === "set" && !hasAny) {
        throw new CloudPhoneError("Pass --increase-contrast (increaseContrast) to update accessibility settings on a cloud iPhone.", "bad_request");
      }
      return withPhone(cloudPhoneCallerChat(args), (phone, driver) => abilityCall(driver.a11ySettings, "a11ySettings").call(driver, phone, {
        action,
        ...(increaseContrast !== undefined ? { increaseContrast } : {}),
      }), "a11ySettings", { slot, onlyRunning: action === "get" });
    },

    /** On-device app state inspector (list, snapshot, diff, UserDefaults, SQLite query). */
    async deviceState(args: { action?: unknown; snapshotId?: unknown; plistPath?: unknown; key?: unknown; dbPath?: unknown; sql?: unknown; query?: unknown; params?: unknown; slot?: unknown } | null | undefined): Promise<CloudPhoneToolAnswer> {
      const slot = resolveSlot(args);
      const rawAction = textArg(args?.action, "action", 30)?.toLowerCase();
      if (rawAction !== "list" && rawAction !== "snapshot" && rawAction !== "diff" && rawAction !== "userdefaults" && rawAction !== "sqlite") {
        throw new CloudPhoneError("action must be list, snapshot, diff, userdefaults, or sqlite.", "bad_request");
      }
      const snapshotId = textArg(args?.snapshotId, "snapshotId", 200);
      const plistPath = textArg(args?.plistPath, "plistPath", 1_000);
      const key = textArg(args?.key, "key", 300);
      const dbPath = textArg(args?.dbPath, "dbPath", 1_000);
      const sql = textArg(args?.sql, "sql", 4_000) ?? textArg(args?.query, "query", 4_000);
      const params = Array.isArray(args?.params)
        ? args.params.map((item) => String(item))
        : undefined;
      if (rawAction === "diff" && !snapshotId) {
        throw new CloudPhoneError("snapshotId is required for deviceState diff.", "bad_request");
      }
      if (rawAction === "userdefaults" && !plistPath) {
        throw new CloudPhoneError("plistPath is required for deviceState userdefaults.", "bad_request");
      }
      if (rawAction === "sqlite" && (!dbPath || !sql)) {
        throw new CloudPhoneError("dbPath and sql are required for deviceState sqlite.", "bad_request");
      }
      return withPhone(cloudPhoneCallerChat(args), (phone, driver) => abilityCall(driver.deviceState, "deviceState").call(driver, phone, {
        action: rawAction,
        ...(snapshotId ? { snapshotId } : {}),
        ...(plistPath ? { plistPath } : {}),
        ...(key ? { key } : {}),
        ...(dbPath ? { dbPath } : {}),
        ...(sql ? { sql } : {}),
        ...(params ? { params } : {}),
      }), "deviceState", { slot, onlyRunning: true });
    },

    /** A link that shows the live phone (a control link by default), signed for this account. */
    async view(args: { control?: unknown; slot?: unknown } | null | undefined): Promise<CloudPhoneView> {
      const slot = resolveSlot(args);
      const phone = heldFor(slot);
      try {
        const view = await (await provider()).phoneView!({ control: args?.control !== false, ...slotOpt(slot) });
        // A person has the phone in front of them: interactive control skips turn-end stop; passive view extends grace to 120s.
        const phoneId = liveRunFor(slot)?.phoneId ?? heldFor(slot)?.phoneId;
        if (phoneId) {
          if (args?.control !== false) addBounded(personViewed, phoneId, RECENT_PHONES_LIMIT);
          else noteViewerActivity(phoneId);
        }
        return view;
      } catch (error) {
        if (error instanceof CloudProviderError && error.code === "phone_not_running" && phone) clearHeldIfSame(phone);
        throw error;
      }
    },

    /**
     * Whether a matching cloud iPhone session is already live (or starting) for
     * the signed-in account. Used so approval cards ask once per session start
     * and never per tap, screenshot, or follow-up action.
     */
    async isSessionActive(device?: CloudPhoneDevice | null, slotArg?: string): Promise<boolean> {
      const slot = resolveSlot(slotArg ? { slot: slotArg } : undefined);
      const account = await currentAccount();
      if (!account) return false;
      const heldNow = heldFor(slot);
      if (heldNow && heldNow.account === account && heldNow.renewBy - Date.now() > TOKEN_REFRESH_MARGIN_MS && (!device || heldNow.device === device)) {
        if (Date.now() - heldNow.checkedAt < READY_TRUST_MS) return true;
        const phone = heldNow;
        const read = await readPhone(phone).catch((error: unknown) => {
          deps.logger?.warn?.("cloud_phone.active_check_failed", { stage: "read_phone", error: error instanceof Error ? error.message : String(error) });
          return null;
        });
        if (read?.state === "ready" && heldFor(slot) === phone && phone.account === (await currentAccount())) {
          phone.checkedAt = Date.now();
          return true;
        }
        if (heldFor(slot) === phone && (read?.state === "gone" || read?.state === "ended")) setHeld(slot, null);
        const run = liveRunFor(slot);
        if (read?.state === "ended" && run?.phoneId === phone.phoneId) announceEnd(run, read.end);
      }
      const starting = startingBySlot.get(slot);
      if (starting && starting.generation === (slotStopGen.get(slot) ?? 0) && !starting.attach && starting.account === account && (!device || !starting.device || starting.device === device)) return true;
      const client = await deps.provider().catch((error: unknown) => {
        deps.logger?.warn?.("cloud_phone.active_check_failed", { stage: "provider", error: error instanceof Error ? error.message : String(error) });
        return null;
      });
      if (!client || accountOf(client) !== account || !client.phoneState) return false;
      const state = await client.phoneState(slotOpt(slot)).catch((error: unknown) => {
        deps.logger?.warn?.("cloud_phone.active_check_failed", { stage: "phone_state", error: error instanceof Error ? error.message : String(error) });
        return null;
      });
      const running = state?.phone;
      if (!running || (running.state !== "ready" && running.state !== "starting")) return false;
      if (normalizeCloudPhoneSlot(running.slot ?? CLOUD_PHONE_DEFAULT_SLOT) !== slot) return false;
      if (device && running.device !== device) return false;
      return true;
    },

    /**
     * An agent's turn ended. When that chat holds the live phone and no person
     * opened its controls, the phone stops after a short grace (a queued message
     * that starts the next turn keeps it): an agent's phone left up billed
     * every idle minute until the provider's own idle stop. A person's phone stays up
     * for the provider's idle clock, which counts their input.
     */
    agentTurnEnded(chatSessionId: string): void {
      completedTurnGenByChat.set(chatSessionId, turnStarts.get(chatSessionId) ?? 0);
      if (completedTurnGenByChat.size > RECENT_PHONES_LIMIT * 4) completedTurnGenByChat.delete(completedTurnGenByChat.keys().next().value!);
      for (const [slot, run] of liveRunBySlot) {
        if (run.holderChatSessionId === chatSessionId && !personViewed.has(run.phoneId)) {
          scheduleTurnEndForSlot(slot, chatSessionId);
        }
      }
    },

    /** An agent's next turn started: its phone, kept by the grace, stays up. */
    agentTurnStarted(chatSessionId: string): void {
      // Counted even with no stop pending: one already firing (reading the phone) sees it.
      turnStarts.set(chatSessionId, (turnStarts.get(chatSessionId) ?? 0) + 1);
      if (turnStarts.size > RECENT_PHONES_LIMIT * 4) turnStarts.delete(turnStarts.keys().next().value!);
      completedTurnGenByChat.delete(chatSessionId);
      for (const [slot, chats] of deferredTurnEndBySlot) {
        chats.delete(chatSessionId);
        if (chats.size === 0) deferredTurnEndBySlot.delete(slot);
      }
      for (const [slot, pending] of [...turnEndStopsBySlot]) {
        if (pending.chatSessionId === chatSessionId) {
          clearTimeout(pending.timer);
          turnEndStopsBySlot.delete(slot);
        }
      }
    },

    /** Subscribes to lifecycle status changes (`hold`, `announceStart`, `buildProgress`, `announceEnd`, `stopPhone`). */
    onStatusChanged(listener: (slot?: string) => void): () => void {
      statusListeners.add(listener);
      return () => {
        statusListeners.delete(listener);
      };
    },

    /** Updates desktop user focus state and re-arms any pending turn-end auto-stop timers immediately. */
    setUserFocused(focused: boolean): void {
      if (desktopFocused === focused) return;
      desktopFocused = focused;
      rearmPendingTurnEndStops();
    },

    /** Runs `run` with a start approval gate active for any new phone session created inside `ensure()`. */
    async withStartApproval<T>(gate: CloudPhoneStartGate | null, run: () => Promise<T>, preflight?: { args: unknown; prepare: () => Promise<void> }): Promise<T> {
      if (preflight) {
        const command = phoneCommand(resolveSlot(preflight.args));
        try {
          await preflight.prepare();
          command.check();
        } finally {
          command.release();
        }
      }
      return gate ? startApprovalContext.run(gate, run) : run();
    },

    dispose(): void {
      closing = true;
      abortSlotCommands();
      stopWatchingAccount?.();
      statusListeners.clear();
      viewerActivityAtByPhone.clear();
      for (const state of buildProgressEmitStateByPhone.values()) {
        if (state.timer) clearTimeout(state.timer);
      }
      buildProgressEmitStateByPhone.clear();
      runnerBuildBySlot.clear();
      for (const pending of turnEndStopsBySlot.values()) clearTimeout(pending.timer);
      turnEndStopsBySlot.clear();
      deferredTurnEndBySlot.clear();
      completedTurnGenByChat.clear();
      for (const [key, entry] of [...tunnels]) stopTunnel(key, entry);
      for (const preview of expoBySlot.values()) {
        void preview.dispose().catch(() => deps.logger?.warn?.("expo.cloud_metro_stop_failed"));
      }
      expoBySlot.clear();
      for (const track of recordingTracks.values()) demoTrackRegistry.discard(track.key);
      recordingTracks.clear();
      heldBySlot.clear();
      liveRunBySlot.clear();
      expoInstalledBySlot.clear();
      devClientBySlot.clear();
      phoneStopsBySlot.clear();
      slotStopGen.clear();
      expoLaunchQueueBySlot.clear();
    },
  };
}

export type CloudPhoneService = ReturnType<typeof createCloudPhoneService>;
