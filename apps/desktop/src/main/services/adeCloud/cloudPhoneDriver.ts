/**
 * One shape for every provider that runs the ADE Cloud iPhone.
 *
 * `cloudPhoneService` owns everything a person or an agent sees: starting the
 * account's phone, waiting for it, the chat's start and end lines, argument
 * checks, packing a checkout or an app, saving screenshots and recordings,
 * the proof drawer. A driver owns only how one provider's phone is driven:
 * NoMac (`cloudPhoneNomacDriver.ts`) or Revyl (`cloudPhoneRevylDriver.ts`).
 * Both answer the same calls in the same words, so an agent can't tell which
 * provider runs the phone, and a fix to the service reaches both. What one
 * can do and the other can't is an ability (`CLOUD_PHONE_PROVIDER_ABILITIES`
 * in the contract): the service checks it before it calls the driver.
 */

import fs from "node:fs";
import path from "node:path";
import {
  withoutPhoneProviderNames,
  type CloudPhoneAppInstall,
  type CloudPhoneArtifact,
  type CloudPhoneBuildNeed,
  type CloudPhoneFold,
  type CloudPhoneMinutes,
  type CloudPhoneProvider,
  type CloudPhoneSummary,
} from "../../../../../account-directory/src/cloud/contract";
import { isPathInside } from "../shared/pathCompare";
import { markExpected } from "../../../shared/expectedError";
import type { CloudProvider } from "./cloudProvider";
import type { CloudPhoneRunEnd } from "./cloudPhoneRun";
import type { NomacProjectSyncPlan, ProjectFiles, ScopedSync } from "./cloudPhonePack";

export const STOREKIT_MAX_BYTES = 10 * 1024 * 1024;
export const STOREKIT_FILENAME_PATTERN = /^[A-Za-z0-9._ -]{1,120}\.storekit$/i;
export const STOREKIT_RESERVED_PATTERN = /^(?:status|get|clear|reset|delete|disable|off|none)$/i;
export const STOREKIT_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type VerifiedStoreKitFile = { filename: string; bytes: Buffer };

/** True when a `storekit` value is a built-in subcommand or uploaded file UUID rather than a local path. */
export function isStorekitReservedOrUuid(value: string): boolean {
  const trimmed = value.trim();
  return !trimmed || STOREKIT_RESERVED_PATTERN.test(trimmed) || STOREKIT_UUID_PATTERN.test(trimmed);
}

function sameBigIntFileIdentity(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  if (a.ino !== b.ino) return false;
  // On Windows Node 22.13 stat.dev may be 0 while fstat.dev is the volume serial.
  if (a.dev !== 0n && b.dev !== 0n && a.dev !== b.dev) return false;
  return true;
}

/**
 * Safely reads a local `.storekit` file from a single verified handle: reconstructs
 * the target path from the canonical `authorizedRoot` + validated relative segments,
 * rejects symlinks/junctions on every ancestor and on the file itself, verifies
 * ancestor and file bigint identities before and after open, and reads with a hard
 * byte cap (`STOREKIT_MAX_BYTES + 1`).
 */
export async function readVerifiedStoreKitFile(
  rawPath: string,
  authorizedRoot?: string,
): Promise<VerifiedStoreKitFile | { error: string }> {
  if (!rawPath || rawPath.includes("\0")) {
    return { error: "storekit takes a .storekit file path, disable, clear, or status." };
  }
  if (!authorizedRoot) {
    return { error: "StoreKit file upload requires an authorized workspace directory." };
  }
  const absRoot = path.resolve(authorizedRoot);
  const resolved = path.resolve(absRoot, rawPath);
  const filename = path.basename(resolved);
  if (!resolved.toLowerCase().endsWith(".storekit")) {
    return { error: "storekit takes a .storekit file path, disable, clear, or status." };
  }
  if (!STOREKIT_FILENAME_PATTERN.test(filename) || filename.includes("..")) {
    return { error: "StoreKit filename must use letters, digits, spaces, dots, hyphens, or underscores (up to 120 characters before .storekit)." };
  }
  // Reject lexical escapes before touching the filesystem (`isPathInside(candidate, parent)`).
  if (!isPathInside(resolved, absRoot)) {
    return { error: "StoreKit configuration path escapes the authorized workspace directory." };
  }
  let realRoot: string;
  try {
    realRoot = await fs.promises.realpath(absRoot);
  } catch {
    return { error: "StoreKit source directory could not be verified." };
  }
  // Derive relative segments against the authorized root, then reconstruct the target
  // exclusively under `realRoot` so case-sensitive sibling directories cannot cross boundaries.
  const relFromRoot = path.relative(absRoot, resolved);
  const segments = relFromRoot.split(path.sep).filter(Boolean);
  if (!segments.length || segments.some((seg) => seg === "." || seg === "..") || path.isAbsolute(relFromRoot)) {
    return { error: "StoreKit configuration path escapes the authorized workspace directory." };
  }
  const candidate = path.join(realRoot, ...segments);
  // Walk every ancestor and the target under `realRoot`, rejecting symlinks/junctions and capturing identities.
  const ancestorChecks: Array<{ dir: string; stat: fs.BigIntStats }> = [];
  const rootStat = await fs.promises.lstat(realRoot, { bigint: true }).catch(() => null);
  if (!rootStat || !rootStat.isDirectory()) {
    return { error: "StoreKit source directory could not be verified." };
  }
  ancestorChecks.push({ dir: realRoot, stat: rootStat });
  let cur = realRoot;
  for (let i = 0; i < segments.length; i += 1) {
    cur = path.join(cur, segments[i]!);
    const segStat = await fs.promises.lstat(cur, { bigint: true }).catch(() => null);
    if (!segStat) {
      return { error: `Could not read ${resolved}.` };
    }
    if (segStat.isSymbolicLink()) {
      return {
        error: i === segments.length - 1
          ? "StoreKit configuration cannot be a symbolic link."
          : "StoreKit configuration path cannot traverse symbolic links.",
      };
    }
    if (i < segments.length - 1) {
      if (!segStat.isDirectory()) {
        return { error: `Could not read ${resolved}.` };
      }
      ancestorChecks.push({ dir: cur, stat: segStat });
    }
  }
  const lstat = await fs.promises.lstat(candidate, { bigint: true }).catch(() => null);
  if (!lstat) {
    return { error: `Could not read ${resolved}.` };
  }
  if (lstat.isSymbolicLink()) {
    return { error: "StoreKit configuration cannot be a symbolic link." };
  }
  if (!lstat.isFile()) {
    return { error: "StoreKit configuration must be a regular .storekit file." };
  }
  let realPath: string;
  try {
    realPath = await fs.promises.realpath(candidate);
  } catch {
    return { error: `Could not read ${resolved}.` };
  }
  if (!isPathInside(realPath, realRoot)) {
    return { error: "StoreKit configuration path escapes the authorized workspace directory." };
  }
  // On case-sensitive filesystems (including Windows case-sensitive directories), verify the
  // canonical directory still shares the exact `realRoot` prefix (never crossed to a differently-cased sibling).
  const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  if (!realPath.startsWith(rootPrefix)) {
    return { error: "StoreKit configuration path escapes the authorized workspace directory." };
  }
  const flags = fs.constants.O_RDONLY | (typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0);
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(candidate, flags);
  } catch {
    return { error: `Could not safely open ${resolved}.` };
  }
  try {
    const fdStat = await handle.stat({ bigint: true });
    if (!fdStat.isFile() || fdStat.size <= 0n || fdStat.size > BigInt(STOREKIT_MAX_BYTES)) {
      return { error: "StoreKit configuration must be a non-empty .storekit file under 10 MB." };
    }
    if (!sameBigIntFileIdentity(fdStat, lstat)) {
      return { error: "StoreKit configuration changed while being read." };
    }
    // Re-verify every ancestor directory and final target after open to close ancestor-swap races.
    for (const check of ancestorChecks) {
      const after = await fs.promises.lstat(check.dir, { bigint: true }).catch(() => null);
      if (!after || after.isSymbolicLink() || !after.isDirectory() || !sameBigIntFileIdentity(after, check.stat)) {
        return { error: "StoreKit configuration changed while being read." };
      }
    }
    const finalLstat = await fs.promises.lstat(candidate, { bigint: true }).catch(() => null);
    if (!finalLstat || finalLstat.isSymbolicLink() || !finalLstat.isFile() || !sameBigIntFileIdentity(finalLstat, fdStat)) {
      return { error: "StoreKit configuration changed while being read." };
    }
    // Bounded incremental read so a concurrently growing file cannot allocate unbounded memory.
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkBuf = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const remaining = STOREKIT_MAX_BYTES + 1 - total;
      const toRead = Math.min(chunkBuf.length, remaining);
      const { bytesRead } = await handle.read(chunkBuf, 0, toRead, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > STOREKIT_MAX_BYTES) {
        return { error: "StoreKit configuration must be a non-empty .storekit file under 10 MB." };
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
    }
    if (total <= 0) {
      return { error: "StoreKit configuration must be a non-empty .storekit file under 10 MB." };
    }
    return { filename, bytes: Buffer.concat(chunks, total) };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** The phone this brain drives, and the account it was started for (a phone and its token belong to one account). */
export type CloudPhoneHeld = {
  phoneId: string;
  /** The server is asked for this phone again before then (NoMac's token runs out). */
  renewBy: number;
  device: string;
  minutes: CloudPhoneMinutes;
  checkedAt: number;
  account: string | null;
  /** The screen in points, when the provider said. */
  points: { width: number; height: number } | null;
  /** A Duo's posture as this brain last folded it (it boots `closed`); absent for other models. */
  fold?: CloudPhoneFold;
  /**
   * Revyl's panel size in points as its `health` says it (always the panel's
   * portrait size, rotated or not; a tree's root can be stale after a fold):
   * absent until read, cleared by a fold; null when it said none.
   */
  panel?: { width: number; height: number } | null;
  /** This brain turned it landscape (`control orientation`). */
  rotated?: boolean;
  /** Tester-only multi-slot identifier (`"default"` when omitted). */
  slot?: string;
  /**
   * App context this brain passed when starting this phone (`null` when started
   * without app context; `undefined` when reused from another brain/session).
   */
  startedAppContext?: { appPackage?: string; buildVersion?: string } | null;
  /** Last known server summary for this phone (avoids redundant `phoneState` round-trip right after `ensure()`). */
  summary?: CloudPhoneSummary;
  /** The app this phone's start put on it (`CloudPhoneStart.artifact`), until the install reads it. */
  startedInstall?: { artifact: CloudPhoneArtifact; install: CloudPhoneAppInstall };
} & (
  /** NoMac: a token for this phone alone, and NoMac's REST base it calls. */
  | { provider: "nomac"; token: string; apiBase: string }
  /** Revyl: no token here; its calls go through the server. */
  | { provider: Exclude<CloudPhoneProvider, "nomac"> }
);

/**
 * The phone read now. `starting` and `ready` run; `ended` says why and when;
 * `gone` is no longer there (ended, or its token isn't good any more);
 * `unreadable` (busy with another call, or the provider didn't answer) may
 * still run. `code` names what the provider said, for a log or an error.
 * `busy`: all its calls are in use, so it is on, but it did not say that it is ready yet.
 */
export type CloudPhoneRead =
  | { state: "starting" | "ready"; busy?: true }
  | { state: "ended"; end: CloudPhoneRunEnd }
  | { state: "gone"; code: string }
  | { state: "unreadable"; code: string };

export type CloudPhoneToolAnswer = {
  text: string;
  /** The tool ran and reported a failure (a failed build, a failed step). */
  failed: boolean;
  /** Download links the answer named (screenshots, recordings): 7 days for those. */
  links: string[];
  /** Inline images (a `look` with a screenshot), base64. */
  images: Array<{ mimeType: string; data: string }>;
  /** A sentence about the phone's coming stop, when it is near. */
  stopNotice: string | null;
};

/** A `.tar.gz` on this machine, made by the service. `fingerprint`: a project's packed files as a hash (they may have changed since the build was planned). */
export type CloudPhonePacked = { file: string; size: number; sha256: string; fingerprint?: string };

/**
 * What a person or an agent reads: never the provider's name (`withoutPhoneProviderNames`). Its message is DAEX's
 * sentence or the provider's own refusal, never text read from the person's app.
 */
export class CloudPhoneError extends Error {
  constructor(message: string, readonly code: string) {
    super(withoutPhoneProviderNames(message));
    this.name = "CloudPhoneError";
    if (code === "phone_lacks") {
      markExpected(this, "environment");
    }
  }
}

/**
 * The phone ended between the check and the first call (idle, its limit):
 * the service starts a fresh one and makes the call once more.
 */
export class CloudPhoneGoneError extends CloudPhoneError {
  constructor() {
    super("The cloud iPhone ended.", "phone_gone");
    this.name = "CloudPhoneGoneError";
  }
}

export type CloudPhoneDriverContext = {
  fetcher: typeof fetch;
  logger?: { info?(event: string, meta?: Record<string, unknown>): void; warn?(event: string, meta?: Record<string, unknown>): void };
  /** A call reached the phone: its idle clock starts again. */
  touched(phone: CloudPhoneHeld): void;
  /** The account's ADE Cloud client (Revyl's calls go through it). */
  client(): Promise<CloudProvider>;
  /**
   * A build or test job's progress as it runs (its newest line and the full
   * log's link when it names one), or null when it ended: `daex apple status`
   * shows it, so a long build reads as working, not stuck.
   */
  buildProgress?(phone: CloudPhoneHeld, progress: CloudPhoneBuildProgress | null): void;
  /** A build on a runner may start for a command that drives this phone: its spending guard (`run.approve`) and progress, until `end`. */
  runnerBuild?(phone: CloudPhoneHeld): { run: CloudPhoneRunnerRun; end: () => void };
};

/** What a running build last said (`CloudPhoneStatusView.build`). */
export type CloudPhoneBuildProgress = { tool: string; startedAt: number; line: string | null; logLink: string | null };

/** What a build on a runner last said. `id`: the server's id for it (`build:<id>`), from its start there. */
export type CloudPhoneRunnerProgress = { tool: "app_run" | "app_install"; line?: string | null; id?: string };

/** One simulator build on a build runner, which uses credits: whose it is, what holds it, and who hears of it. */
export type CloudPhoneRunnerRun = {
  /** The chat it runs for: its use and its ad price count there. */
  chatId?: string;
  /** The most minutes today (UTC) the person's cap allows. */
  dailyCapMinutes?: number;
  /** Asks the person before a build uses credits (it may refuse), and reads their daily cap into `dailyCapMinutes`. An app registered by its contents needs no build, so it never calls this. */
  approve?: () => Promise<void>;
  /** Throws when the command was stopped: the build is then cancelled, so it uses no more credits. */
  check?: () => void;
  progress?: (progress: CloudPhoneRunnerProgress) => void;
};

export type CloudPhoneNomacPrefetch = {
  gitRemote: () => Promise<{ url: string; ref: string } | null>;
  deltaPlan: () => Promise<NomacProjectSyncPlan | null>;
  cancel?: () => Promise<void>;
};

export type CloudPhoneRunInput = {
  /** Packed project tarball, or a lazy thunk that packs `.tar.gz` only when an archive upload is actually needed. */
  project: CloudPhonePacked | (() => Promise<CloudPhonePacked>);
  /** The files that go up, already listed: the app's own and what it uses (`cloudPhoneUploadScope.ts`), or the whole project's. */
  projectFiles?: ProjectFiles;
  /** The workspace those files sync to, and how to list them again. */
  scopedSync?: ScopedSync;
  /** Set by the driver when the phone checked out the whole repository itself, so nothing narrower went up. */
  checkedOut?: boolean;
  /** Set when only what changed was sent: the size of the whole list the phone now has, as last read. */
  synced?: { files: number; bytes: number };
  /** Pre-started NoMac git/delta sync preparation overlapped with phone boot. */
  nomacPrefetch?: CloudPhoneNomacPrefetch;
  /** Local project root when available (enables incremental delta sync and `/sync/git` fast paths). */
  root?: string;
  /** The workspace folder the project unpacks into, the same each time. */
  name: string;
  /** A folder inside the project to build. */
  sub?: string;
  scheme?: string;
  /** A build configuration's name (`CLOUD_BUILD_CONFIGURATION`): Debug, Release, or the project's own. */
  configuration?: string;
  /** Env values for the app's launch: `KEY=VALUE`, several split by spaces, commas or lines. */
  env?: string;
  clean?: boolean;
  /** Build tools the project needs (`expo`): a build before any phone goes only where a new phone would. */
  builds?: readonly CloudPhoneBuildNeed[];
  /** `sub` is an Expo app: its packages are installed and its iOS project generated where it builds (`packProject`). */
  expo?: boolean;
  /** The project's lockfiles that go up (Package.resolved, Podfile.lock, the JS package managers'): its dependency caches are saved again only when one changes. */
  lockfiles?: string[];
  /** The project's own cache name, so two projects of one account never trade dependency folders. */
  cacheKey?: string;
  /** An Xcode version to build with instead of the default (`27.1`). */
  xcode?: string;
  /** The source's own hash, so the account finds this build again (`build.lookup`). */
  fingerprint?: string;
  /** An Expo app's native code as a hash (`expoNativeFingerprint.ts`), read once when it is first asked for; null when it can't be read. */
  nativeFingerprint?: () => Promise<string | null>;
  /** An Expo app's Debug build that opens its JavaScript from a dev server (`expo preview`). */
  devClient?: boolean;
};

/**
 * A Simulator `.app` built elsewhere, to install: packed (`pack`, a `.tar.gz`
 * a phone or a runner unpacks; `packZip`, the `.zip` a build is registered
 * from) and named by its contents (`digest`, `appDigest`; null when it can't
 * be read) only when a driver asks, each at most once. `packedDigest`: its
 * contents read again right after `packZip`, so an app rebuilt between the
 * lookup and the pack is never registered under the digest it was looked up by.
 * `bundleName` (`MyApp.app`) and `bundleId` (its Info.plist's, when read):
 * what a phone that unpacks the archive itself checks it installed.
 */
export type CloudPhoneApp = {
  pack: () => Promise<CloudPhonePacked>;
  packZip: () => Promise<CloudPhonePacked>;
  digest: () => Promise<string | null>;
  packedDigest: () => Promise<string | null>;
  /** Its contents read again right after `pack`: equal to `digest` only when the `.tar.gz` holds that app. */
  packedTarDigest: () => Promise<string | null>;
  /** Throws when the call that wants this app was stopped: a driver checks it before each upload and install. */
  stillWanted?: () => void;
  bundleName: string;
  bundleId: string | null;
};

/** An unsigned ARM64 `.ipa` built on the runner with no Apple Developer account and no phone (`unsignedIpaOnRunner`). */
export type CloudPhoneUnsignedIpaBuilt =
  | { ok: true; job: string; version: string; downloadUrl: string; bundleId: string | null; seconds: number }
  | { ok: false; answer: CloudPhoneToolAnswer; job: string | null };

/** A signed release of a packed project (`releaseOnRunner`): the build number it carries, or no number for the server to pick one. */
export type CloudPhoneReleaseInput = CloudPhoneRunInput & { buildNumber?: string; team?: string; bundleId?: string };

/** A release that went up to App Store Connect (`buildNumber`, as the build carries it), or its failure's answer. `job` names it for its log. */
export type CloudPhoneReleased =
  | { ok: true; job: string; buildNumber: string; seconds: number }
  | { ok: false; answer: CloudPhoneToolAnswer; job: string | null };

/** A build on build runners for the account, with no phone (`buildOnRunner`). `job` names it for its log. */
export type CloudPhoneBuilt =
  | { ok: true; version: string; seconds: number; job: string; reusedFingerprint?: boolean }
  | { ok: false; answer: CloudPhoneToolAnswer; job: string | null };

/** A build's log (`buildLog`): its steps, and its lines oldest first. `complete`: read back to its start. */
export type CloudPhoneBuildLog = {
  status: string;
  steps: Array<{ name: string; status: string | null; seconds: number | null }>;
  lines: string[];
  complete: boolean;
};

/** Check ownership at dispatch, including retries. Only an exact screen read has a hard deadline. */
export type CloudPhoneCallGuard = { check?: () => void; deadlineMs?: number };

export type CloudPhoneDriver = {
  read(phone: CloudPhoneHeld): Promise<CloudPhoneRead>;
  /** One cheap call the provider counts as use: `gone` when the phone (or this token) is no longer there. */
  keepAlive(phone: CloudPhoneHeld): Promise<"alive" | "gone">;
  /** The screen as text: one element per line, `kind "label" #id state @x,y` in points. */
  /** `full`: the whole tree (NoMac saves it to a file link; Revyl lists elements off the screen too). */
  look(phone: CloudPhoneHeld, input: { find?: string; screenshot?: boolean; full?: boolean }, guard?: CloudPhoneCallGuard): Promise<CloudPhoneToolAnswer>;
  /** Cancels a build or test job this brain still follows on the phone; true when one was cancelled. */
  cancelRunningJob?(phone: CloudPhoneHeld): Promise<boolean>;
  /** Steps in `look`'s words. */
  act(phone: CloudPhoneHeld, steps: string[], guard?: CloudPhoneCallGuard): Promise<CloudPhoneToolAnswer>;
  /** A full-size PNG of the screen, and the provider's link to it (empty when there is none). `blank`: known from a same-pass rotation decode when available. */
  screenshot(phone: CloudPhoneHeld): Promise<{ bytes: Buffer; link: string; blank?: boolean }>;
  /** Builds the packed project there and starts it: the app's first screen as text, or the build's errors. */
  run(phone: CloudPhoneHeld, input: CloudPhoneRunInput): Promise<CloudPhoneToolAnswer>;
  /** Installs a Simulator `.app` (the service launches it, `control` `launch`): the answer and the bundle id it names. */
  install(phone: CloudPhoneHeld, input: { app: CloudPhoneApp }): Promise<{ answer: CloudPhoneToolAnswer; bundleId: string | null }>;
  /**
   * Apps and the phone: launch, terminate, open_url, location, push,
   * appearance, … A launch's `args` are its launch arguments, one token each
   * (a provider that takes one string gets them joined); `env`, its env values.
   */
  control(phone: CloudPhoneHeld, input: { action: string; value?: string; app?: string; args?: string[]; env?: string; root?: string; storekitFile?: VerifiedStoreKitFile; skipSettle?: boolean }, guard?: CloudPhoneCallGuard): Promise<CloudPhoneToolAnswer>;
  logs(phone: CloudPhoneHeld, input: { app?: string; since?: string; grep?: string; waitFor?: string; crashes?: boolean }): Promise<CloudPhoneToolAnswer>;
  /** `start`, then `stop`: the stop answers the video. */
  record(phone: CloudPhoneHeld, action: "start" | "stop"): Promise<{ answer: CloudPhoneToolAnswer; video: { bytes: Buffer; extension: "mp4" | "mov" } | null }>;
  /** The `tests` ability: only where the provider has it. */
  test?(phone: CloudPhoneHeld, input: CloudPhoneRunInput & { only?: string }): Promise<CloudPhoneToolAnswer>;
  /** The `perf` ability: the app's CPU, memory and frame rate, sampled over a few seconds. */
  perf?(phone: CloudPhoneHeld, input: { seconds?: number }): Promise<CloudPhoneToolAnswer>;
  /** The `network` ability: inspect live network requests captured on the device. */
  networkRequests?(phone: CloudPhoneHeld, input: { limit?: number; cursor?: string; grep?: string }): Promise<CloudPhoneToolAnswer>;
  /** The `a11yAudit` ability: run a WCAG accessibility audit on the current screen. */
  a11yAudit?(phone: CloudPhoneHeld): Promise<CloudPhoneToolAnswer>;
  /** The `a11ySettings` ability: read, update, or reset iOS simulator accessibility settings (`increase_contrast`). */
  a11ySettings?(phone: CloudPhoneHeld, input: { action: "get" | "set" | "reset"; boldText?: boolean; reduceMotion?: boolean; increaseContrast?: boolean; displaySize?: string }): Promise<CloudPhoneToolAnswer>;
  /** The `deviceState` ability: inspect on-device UserDefaults and read-only SQLite databases. */
  deviceState?(phone: CloudPhoneHeld, input: { action: "list" | "snapshot" | "diff" | "userdefaults" | "sqlite"; snapshotId?: string; plistPath?: string; key?: string; dbPath?: string; sql?: string; params?: string[] }): Promise<CloudPhoneToolAnswer>;
  /**
   * Builds for the account on the provider's build runners, before any phone
   * starts: it uses credits at the phone's price while it runs. `phone_builds` when this
   * account's builds run on the phone itself (the server says). `prebuilt`:
   * the upload is one Simulator `.app`, handed back as the build's app.
   * `nearlyDone` is called once, when only packing the built app is left, so
   * a phone can start alongside. `awake`: a phone already up, touched while
   * the build runs so its idle stop doesn't come first. `run`: its chat, cap
   * and progress.
   */
  buildOnRunner?(account: string | null, input: CloudPhoneRunInput & { prebuilt?: boolean }, nearlyDone?: () => void, awake?: CloudPhoneHeld, slot?: string, run?: CloudPhoneRunnerRun): Promise<CloudPhoneBuilt | "phone_builds">;
  /**
   * A Simulator `.app` built elsewhere as a build of the account's, before
   * any phone (where `buildOnRunner` is): the same app registered before (by
   * its `digest`) is used again with no upload, a new one goes up once, and
   * where that can't be done (an older server) a runner hands it back.
   * `nearlyDone`, `awake` and `run` as `buildOnRunner`'s.
   */
  buildApp?(account: string | null, app: CloudPhoneApp, nearlyDone?: () => void, awake?: CloudPhoneHeld, slot?: string, run?: CloudPhoneRunnerRun): Promise<CloudPhoneBuilt | "phone_builds">;
  /** Installs a build `buildOnRunner` made (`seconds` null: one made earlier, used again; `prebuilt`: an app built elsewhere) and, unless `launch` is false, launches it with `env`: the answer and its bundle id. */
  installBuilt?(phone: CloudPhoneHeld, built: { version: string; seconds: number | null; reusedFingerprint?: boolean }, input: { env?: string; launch: boolean; prebuilt?: boolean }): Promise<{ answer: CloudPhoneToolAnswer; bundleId: string | null }>;
  /** A build's log by its job (`CloudPhoneBuilt.job`), for the account. */
  buildLog?(account: string | null, job: string): Promise<CloudPhoneBuildLog>;
  /**
   * A signed release on the provider's build runners, with no phone: the
   * project archived, signed with the account's App Store Connect key and sent
   * to App Store Connect (the server holds the key; it never reaches this machine).
   */
  releaseOnRunner?(account: string | null, input: CloudPhoneReleaseInput): Promise<CloudPhoneReleased>;
  /**
   * An unsigned ARM64 device `.ipa` built on the provider's remote macOS
   * runners with zero Apple Developer account and zero Cloud iPhone minutes.
   */
  unsignedIpaOnRunner?(account: string | null, input: CloudPhoneRunInput): Promise<CloudPhoneUnsignedIpaBuilt>;
};

/**
 * Env values for a launch: `KEY=VALUE`, several split by spaces, commas or
 * lines (a value may hold them too, until the next `KEY=`).
 */
export function envValues(text: string | undefined): Record<string, string> {
  const values: Record<string, string> = {};
  for (const part of (text ?? "").trim().split(/[\s,]+(?=[A-Za-z_][A-Za-z0-9_]*=)/)) {
    const eq = part.indexOf("=");
    if (eq > 0) values[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return values;
}

/**
 * An answer as it is. Its text carries what the phone read from the person's app (screen text, element labels, its
 * logs, the build output of their code), which is theirs and is never rewritten. The provider's own words are made
 * nameless where they come in (`CloudPhoneError`, each driver's refusal reader), not here.
 */
export const textAnswer = (text: string, failed = false): CloudPhoneToolAnswer => ({ text, failed, links: [], images: [], stopNotice: null });

/** Answers one after another as one: their text in order, failed when any failed, the latest stop notice. */
export const joinAnswers = (answers: readonly CloudPhoneToolAnswer[]): CloudPhoneToolAnswer => ({
  text: answers.map((answer) => answer.text.trim()).filter(Boolean).join("\n"),
  failed: answers.some((answer) => answer.failed),
  links: [...new Set(answers.flatMap((answer) => answer.links))],
  images: answers.flatMap((answer) => answer.images),
  stopNotice: [...answers].reverse().find((answer) => answer.stopNotice)?.stopNotice ?? null,
});

/**
 * Removes a packed file after its upload. Windows can hold the file for a moment more: tried again (Node does that only
 * with `recursive`, harmless on one file), then logged as `event`, never in place of the upload's own error.
 */
export async function removePackedFile(file: string, logger: CloudPhoneDriverContext["logger"], event: string): Promise<void> {
  await fs.promises.rm(file, { force: true, recursive: true, maxRetries: 3, retryDelay: 100 }).catch((error: unknown) => {
    logger?.warn?.(event, { error: error instanceof Error ? error.message : String(error) });
  });
}

/** Materializes `CloudPhoneRunInput.project` only when an archive upload is actually required. */
export async function resolvePackedProject(project: CloudPhoneRunInput["project"]): Promise<CloudPhonePacked> {
  return typeof project === "function" ? await project() : project;
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A build's id on the provider's runners (`CloudPhoneBuilt.job`): a UUID. */
export const BUILD_JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
