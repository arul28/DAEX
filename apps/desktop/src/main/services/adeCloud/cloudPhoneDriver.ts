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

import {
  withoutPhoneProviderNames,
  type CloudPhoneBuildNeed,
  type CloudPhoneFold,
  type CloudPhoneMinutes,
  type CloudPhoneProvider,
} from "../../../../../account-directory/src/cloud/contract";
import { markExpected } from "../../../shared/expectedError";
import type { CloudProvider } from "./cloudProvider";
import type { CloudPhoneRunEnd } from "./cloudPhoneRun";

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
 */
export type CloudPhoneRead =
  | { state: "starting" | "ready" }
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

/** A `.tar.gz` on this machine, made by the service. */
export type CloudPhonePacked = { file: string; size: number; sha256: string };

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
};

/** What a running build last said (`CloudPhoneStatusView.build`). */
export type CloudPhoneBuildProgress = { tool: string; startedAt: number; line: string | null; logLink: string | null };

export type CloudPhoneRunInput = {
  project: CloudPhonePacked;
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
  /** Build tools the project needs (`metal`, `expo`): a build before any phone goes only where a new phone would. */
  builds?: readonly CloudPhoneBuildNeed[];
  /** `sub` is an Expo app: its packages are installed and its iOS project generated where it builds (`packProject`). */
  expo?: boolean;
  /** The project's lockfiles that go up (Package.resolved, Podfile.lock, the JS package managers'): its dependency caches are saved again only when one changes. */
  lockfiles?: string[];
  /** The project's own cache name, so two projects of one account never trade dependency folders. */
  cacheKey?: string;
  /** An Xcode version to build with instead of the default (`27.1`). */
  xcode?: string;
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

export type CloudPhoneDriver = {
  read(phone: CloudPhoneHeld): Promise<CloudPhoneRead>;
  /** One cheap call the provider counts as use: `gone` when the phone (or this token) is no longer there. */
  keepAlive(phone: CloudPhoneHeld): Promise<"alive" | "gone">;
  /** The screen as text: one element per line, `kind "label" #id state @x,y` in points. */
  /** `full`: the whole tree (NoMac saves it to a file link; Revyl lists elements off the screen too). */
  look(phone: CloudPhoneHeld, input: { find?: string; screenshot?: boolean; full?: boolean }): Promise<CloudPhoneToolAnswer>;
  /** Cancels a build or test job this brain still follows on the phone; true when one was cancelled. */
  cancelRunningJob?(phone: CloudPhoneHeld): Promise<boolean>;
  /** Steps in `look`'s words. */
  act(phone: CloudPhoneHeld, steps: string[]): Promise<CloudPhoneToolAnswer>;
  /** A full-size PNG of the screen, and the provider's link to it (empty when there is none). */
  screenshot(phone: CloudPhoneHeld): Promise<{ bytes: Buffer; link: string }>;
  /** Builds the packed project there and starts it: the app's first screen as text, or the build's errors. */
  run(phone: CloudPhoneHeld, input: CloudPhoneRunInput): Promise<CloudPhoneToolAnswer>;
  /** Installs a Simulator `.app` (the service launches it, `control` `launch`): the answer and the bundle id it names. */
  install(phone: CloudPhoneHeld, input: { app: CloudPhoneApp }): Promise<{ answer: CloudPhoneToolAnswer; bundleId: string | null }>;
  /**
   * Apps and the phone: launch, terminate, open_url, location, push,
   * appearance, … A launch's `args` are its launch arguments, one token each
   * (a provider that takes one string gets them joined); `env`, its env values.
   */
  control(phone: CloudPhoneHeld, input: { action: string; value?: string; app?: string; args?: string[]; env?: string; root?: string; skipSettle?: boolean }): Promise<CloudPhoneToolAnswer>;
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
  /** The `a11ySettings` ability: read, update, or reset device accessibility settings (`increase_contrast`, `bold_text`, `reduce_motion`). */
  a11ySettings?(phone: CloudPhoneHeld, input: { action: "get" | "set" | "reset"; boldText?: boolean; reduceMotion?: boolean; increaseContrast?: boolean; displaySize?: string }): Promise<CloudPhoneToolAnswer>;
  /** The `deviceState` ability: inspect on-device UserDefaults and read-only SQLite databases. */
  deviceState?(phone: CloudPhoneHeld, input: { action: "list" | "snapshot" | "diff" | "userdefaults" | "sqlite"; snapshotId?: string; plistPath?: string; key?: string; dbPath?: string; sql?: string; params?: string[] }): Promise<CloudPhoneToolAnswer>;
  /**
   * Builds for the account on the provider's build runners, before any phone
   * starts, so a failed build costs no phone minutes: `phone_builds` when this
   * account's builds run on the phone itself (the server says). `prebuilt`:
   * the upload is one Simulator `.app`, handed back as the build's app.
   * `nearlyDone` is called once, when only packing the built app is left, so
   * a phone can start alongside. `awake`: a phone already up, touched while
   * the build runs so its idle stop doesn't come first.
   */
  buildOnRunner?(account: string | null, input: CloudPhoneRunInput & { prebuilt?: boolean }, nearlyDone?: () => void, awake?: CloudPhoneHeld, slot?: string): Promise<CloudPhoneBuilt | "phone_builds">;
  /**
   * A Simulator `.app` built elsewhere as a build of the account's, before
   * any phone (where `buildOnRunner` is): the same app registered before (by
   * its `digest`) is used again with no upload, a new one goes up once, and
   * where that can't be done (an older server) a runner hands it back.
   * `nearlyDone` and `awake` as `buildOnRunner`'s.
   */
  buildApp?(account: string | null, app: CloudPhoneApp, nearlyDone?: () => void, awake?: CloudPhoneHeld, slot?: string): Promise<CloudPhoneBuilt | "phone_builds">;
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

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A build's id on the provider's runners (`CloudPhoneBuilt.job`): a UUID. */
export const BUILD_JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
