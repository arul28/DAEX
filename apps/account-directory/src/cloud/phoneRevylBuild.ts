/**
 * Builds on Revyl's runners for an ADE account (`phoneRevyl.ts` has the
 * phone). A build belongs to the account, not to a phone: it runs with or
 * without one up, one at a time per account (`cloud_phone_builds`), on the
 * Xcode image ADE picks, with the project's dependency caches.
 */

import { cloudPhoneDevClientScheme, CLOUD_PHONE_CHAT_ID_PATTERN, CLOUD_PHONE_NATIVE_LOCKFILES, CLOUD_PHONE_NODE_LOCKFILES, CLOUD_PHONE_RUNNER_BUILD_MAX_SECONDS } from "./contract";
import { fail, json } from "./http";
import { buildCacheIdentity, hasReleaseShell, holdIdentity, lookupBuild, recordBuild, type BuildCacheIdentity } from "./phoneBuildCache";
import { SKIP_WHEN_REPACKED, repackSteps, saveShellSteps, shellCache } from "./phoneExpoRepack";
import { reportProviderFailure, type RevylStep } from "../operationalFailures";
import { SLOW_REQUEST_TIMEOUT_MS, UUID, callParts, knownWorkspace, revylErrorOf, stringArg, workspaceApp, workspaceJson, workspaceOf, type RevylAnswer, type WorkspaceRow } from "./phoneRevylWorkspace";
import { sha256Hex } from "../../../worker-common/src/crypto";
import { logCloud, reportCloudFailure, type CloudEnv } from "./store";
import { buildPhoneId } from "./credits";
import { isCloudBlocked } from "./blocks";
import { meterBuildInTick, meterRunningBuild, releasePhoneCap, settleBuildAtEnd, type PhoneBuildKind, type PhoneBuildRow } from "./phoneBuildMeter";

/**
 * A build runs at most this long on Revyl's runners (they bill by the
 * second): it is also the most one build ever charges or counts
 * (`phoneBuildMeter.ts`), however long its claim stays open
 * (`CLOUD_PHONE_RUNNER_BUILD_MAX_SECONDS`, which the brain's wait follows).
 */
export const REVYL_BUILD_MAX_SECONDS = CLOUD_PHONE_RUNNER_BUILD_MAX_SECONDS;
/**
 * A claim with no job (its start is asking Revyl, or never got Revyl's
 * answer, so a build may run) holds this long: the build's limit plus a wait
 * for a runner. Then it lapses, counted as running till then.
 */
const BUILD_UNKNOWN_HOLD_MS = REVYL_BUILD_MAX_SECONDS * 1000 + 15 * 60_000;
/** A build Revyl took holds its claim until Revyl says it ended, or this long at most when Revyl can't say. */
const BUILD_JOB_HOLD_MS = 2 * 60 * 60_000;
/** Revyl's "no such build" ends a claim only once the claim is this old: never a status read that beats Revyl to its own new job. */
const BUILD_GONE_AFTER_MS = 2 * 60_000;

/**
 * The Xcode image a build runs on unless it names another: Revyl's newest
 * stable one (docs.revyl.com/remote-builds/toolchains; Revyl's own default is
 * older). The Worker var `CLOUD_PHONE_REVYL_IMAGE` moves it without a release.
 */
const REVYL_BUILD_IMAGE = "ios-macos-26-xcode-27.2";
/** The Xcode versions a build may name (`xcode`), as Revyl's images. */
const REVYL_XCODE_IMAGES: Readonly<Record<string, string>> = {
  "26.2": "ios-macos-26-xcode-26.2",
  "26.5": "ios-macos-26-xcode-26.5",
  "26.6": "ios-macos-26-xcode-26.6",
  "27.0": "ios-macos-26-xcode-27.0",
  "27.1": "ios-macos-26-xcode-27.1",
  "27.2": "ios-macos-26-xcode-27.2",
};
/** Exact Xcode + iOS SDK pairs for Revyl's images (Xcode 26.6 ships iOS 26.5 SDK). */
const REVYL_XCODE_TOOLCHAINS: Readonly<Record<string, { xcode: string; sdk: string }>> = {
  "ios-macos-26-xcode-26.2": { xcode: "26.2", sdk: "iOS 26.2" },
  "ios-macos-26-xcode-26.5": { xcode: "26.5", sdk: "iOS 26.5" },
  "ios-macos-26-xcode-26.6": { xcode: "26.6", sdk: "iOS 26.5" },
  "ios-macos-26-xcode-27.0": { xcode: "27.0", sdk: "iOS 27.0" },
  "ios-macos-26-xcode-27.1": { xcode: "27.1", sdk: "iOS 27.1" },
  "ios-macos-26-xcode-27.2": { xcode: "27.2", sdk: "iOS 27.2" },
};
const IMAGE_NAME = /^ios-[a-z0-9.-]{1,60}$/;

/** The image a build runs on unless it names one: the Worker's (`CLOUD_PHONE_REVYL_IMAGE`), else `REVYL_BUILD_IMAGE`. */
export function revylDefaultImage(env: Pick<CloudEnv, "CLOUD_PHONE_REVYL_IMAGE">): string {
  const set = env.CLOUD_PHONE_REVYL_IMAGE?.trim();
  return set && IMAGE_NAME.test(set) ? set : REVYL_BUILD_IMAGE;
}

/** The image a build runs on: the Xcode version it names (`REVYL_XCODE_IMAGES`), else the default. */
function revylBuildImage(env: Pick<CloudEnv, "CLOUD_PHONE_REVYL_IMAGE">, xcode: string | null): string | Response {
  if (!xcode) return revylDefaultImage(env);
  const named = Object.hasOwn(REVYL_XCODE_IMAGES, xcode) ? REVYL_XCODE_IMAGES[xcode] : undefined;
  return named ?? fail("bad_request", `xcode is one of ${Object.keys(REVYL_XCODE_IMAGES).join(", ")}.`, 400);
}

/** The Xcode and iOS SDK an image builds with (`REVYL_XCODE_TOOLCHAINS`, with fallback for newer env-configured images). */
export function revylToolchainOf(image: string): { xcode: string; sdk: string } {
  if (Object.hasOwn(REVYL_XCODE_TOOLCHAINS, image)) {
    return { ...REVYL_XCODE_TOOLCHAINS[image]! };
  }
  const version = /xcode-(\d+(?:\.\d+)*)$/.exec(image)?.[1] ?? "?";
  return { xcode: version, sdk: `iOS ${version}` };
}

// Fast uploads can fall back to a runner, and proxy calls include frequent polls.
// Keep five timestamps per operation at most, without extra storage calls on the request path.
const upstreamFailures = new Map<RevylStep, number[]>();
export function reportRevylFailure(operation: "install" | "upload" | "proxy", step: RevylStep, failure: number | "invalid_response" | "missing_download" | "poll_exhausted" | "timeout"): void {
  if (typeof failure === "number") {
    if (failure < 500) return;
    const now = Date.now();
    const recent = (upstreamFailures.get(step) ?? []).filter((at) => at > now - 10 * 60_000);
    recent.push(now);
    upstreamFailures.set(step, recent);
    if (recent.length < 5) return;
    upstreamFailures.delete(step);
  }
  reportProviderFailure(`cloud.phone_revyl_${operation}_failed`, {
    provider: "revyl", step, code: typeof failure === "number" ? "upstream_5xx" : failure,
  }, operation === "upload" ? "cloud-builds" : "cloud-phone",
  typeof failure === "number" ? { status: failure, failures: 5, windowMinutes: 10 } : { outcome: "terminal" });
}

/** A Simulator `.app` built elsewhere, registered as a build with no runner (`routeAppUpload`). */
const APP_ACTIONS = new Set(["build.app_version", "build.app_upload", "build.app_register"]);
/** Different new apps an account uploads a UTC day (`cloud_phone_app_uploads`): each stays in Revyl's storage. One found by its contents never counts. */
export const APP_UPLOADS_PER_DAY = 50;
/** Upload sessions one app may take a day (its retries); each new one replaces the last. */
export const APP_UPLOAD_SESSIONS_PER_APP = 3;
/**
 * A build's own steps in the account's workspace, with or without a phone up
 * (`routeRevylBuild`). `build.install` is the phone's (`routeRevylCall`).
 */
const WORKSPACE_BUILD_ACTIONS = new Set(["build.upload_url", "build.start", "build.release", "build.unsigned_ipa", "build.download_url", "build.status", "build.logs", "build.cancel", ...APP_ACTIONS]);
/** A build action that runs in the account's workspace, whether or not a phone is up. */
export const isRevylBuildAction = (action: unknown): boolean => typeof action === "string" && WORKSPACE_BUILD_ACTIONS.has(action);
/** Revyl's words for a build that finished, whichever way (`build.status`'s `status`). */
const BUILD_WORKED = new Set(["success", "succeeded", "completed"]);
const BUILD_ENDED = new Set([...BUILD_WORKED, "failed", "error", "cancelled", "canceled", "timeout"]);

const SCHEME = /^[A-Za-z0-9 _.+()-]{1,200}$/;
/**
 * A folder inside the uploaded project: no `..`, no absolute path, no control
 * character or backslash. Any other name is fine (`buildCommand` single-quotes
 * it), so whatever folder the brain finds or a person names, the build takes.
 */
/** A build configuration's name as the build command may carry it: no spaces or shell characters. */
const BUILD_CONFIGURATION = /^[A-Za-z][A-Za-z0-9_-]{0,40}$/;
const SUB_PATH = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[^\u0000-\u001f\u007f\\]{1,500}$/;
/** A build's cache name from the brain: its project, never a path. */
const CACHE_KEY = /^[a-z0-9-]{1,64}$/;

/** Single-quoted for sh. */
export const shellQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;

/** How long the runner may spend fetching Apple's Metal Toolchain (about 870 MB for Xcode 27.2) inside the build's own limit. */
const METAL_DOWNLOAD_SECONDS = 420;

/** What one build is: chosen by the brain's arguments only, never a command it sends. */
export type RevylBuildInput = {
  /** The folder inside the upload to build (`.` for the top), or the project or workspace it names. */
  sub: string;
  scheme: string | null;
  /** Debug, Release, or the project's own (`BUILD_CONFIGURATION`: a plain name, since the build command carries it). */
  configuration: string;
  clean: boolean;
  /** The source is one Simulator `.app` built elsewhere: the runner only hands it back as the build's app. */
  prebuilt: boolean;
  /**
   * `sub` is an Expo app (its `package.json` names `expo`): its packages are
   * installed (they never go up), its iOS project generated when the upload
   * has none (`expo prebuild`), then it builds like any CocoaPods workspace
   * (`expoSteps`).
   */
  expo: boolean;
  /**
   * An Expo app's Debug build that opens the dev server on the person's
   * machine (`expo-dev-client`). An app without the package gets it on the
   * runner alone (`devClientInstallSteps`), and every one gets a URL scheme
   * that the brain knows (`devClientSchemeSteps`).
   */
  devClient?: boolean;
  /** Revyl's Xcode image (`revylBuildImage`). */
  image: string;
  /** The project's cache name (`CACHE_KEY`), so two projects of one account never trade dependency folders. */
  cacheKey: string;
  /** The lockfiles that went up (`BUILD_LOCKFILE`): a cache is saved again only when one changed. */
  lockfiles: string[];
};

/** The JS package managers' lockfiles, in the order an Expo build picks one by (`expoSteps`, `buildCaches`). */
const NODE_LOCKFILES = CLOUD_PHONE_NODE_LOCKFILES;
/** The file names a build's `lockfiles` may carry: Swift packages', CocoaPods' and the JS package managers'. */
const LOCKFILE_NAMES: ReadonlySet<string> = new Set([...CLOUD_PHONE_NATIVE_LOCKFILES, ...CLOUD_PHONE_NODE_LOCKFILES]);
const isLockfile = (file: string): boolean => LOCKFILE_NAMES.has(file.slice(file.lastIndexOf("/") + 1));

/** The folder a build runs xcodebuild in: `sub`, or the folder of the project or workspace it names. */
function buildFolderOf(sub: string): { folder: string; named: string | null } {
  const named = /\.(xcodeproj|xcworkspace)\/?$/i.test(sub) ? sub.replace(/\/+$/, "") : null;
  return { folder: named ? (named.includes("/") ? named.slice(0, named.lastIndexOf("/")) : ".") : sub, named };
}

/** `file` inside the build folder, as a path from the upload's top. */
const inFolderPath = (folder: string, file: string): string => (folder === "." ? file : `${folder}/${file}`);

/** Try fast offline CocoaPods install first using cached specs/tarballs, falling back to full `pod install`. */
const POD_INSTALL = "pod install --no-repo-update || pod install; cp Podfile Pods/.ade-Podfile";
const PODS_STALE = "! cmp -s Podfile.lock Pods/Manifest.lock || ! cmp -s Podfile Pods/.ade-Podfile";
/** CocoaPods, unless its cached `Pods` match both Podfile and Podfile.lock (`buildCaches`): otherwise (none, or a changed lockfile) they are installed. */
const PODS = `if [ -f Podfile ] && command -v pod >/dev/null 2>&1 && { [ ! -d Pods ] || ${PODS_STALE}; }; then ${POD_INSTALL}; fi`;
/** The workspace and the project at the top of the current folder (a project's own inner workspace is never one). */
const FIND_WS = "WS=$(find . -maxdepth 1 -name '*.xcworkspace' ! -name 'project.xcworkspace' | head -n 1)";
const FIND_PJ = "PJ=$(find . -maxdepth 1 -name '*.xcodeproj' | head -n 1)";
/** `PODS` for a folder found with no workspace yet: CocoaPods makes one, which is then the build's. */
const PODS_THEN_FIND_WS = `if [ -f Podfile ] && command -v pod >/dev/null 2>&1 && { [ ! -d Pods ] || [ -z "$WS" ] || ${PODS_STALE}; }; then ${POD_INSTALL}; ${FIND_WS}; fi`;

/**
 * How an Xcode build finds what to build: the project or workspace `path`
 * named, else the folder's own (an XcodeGen `project.yml` generated first),
 * with its pods installed.
 */
function xcodeFindSteps(named: string | null): string[] {
  if (!named) {
    return [
      FIND_WS,
      FIND_PJ,
      "if [ -z \"$WS$PJ\" ] && [ -f project.yml ] && command -v xcodegen >/dev/null 2>&1; then xcodegen generate; PJ=$(find . -maxdepth 1 -name '*.xcodeproj' | head -n 1); fi",
      PODS_THEN_FIND_WS,
    ];
  }
  const bundle = shellQuote(`./${named.slice(named.lastIndexOf("/") + 1)}`);
  return [PODS, named.toLowerCase().endsWith(".xcworkspace") ? `WS=${bundle}; PJ=` : `WS=; PJ=${bundle}`];
}

/**
 * An Expo app's steps before Xcode, from its folder (`APP`). Nothing here
 * relies on git (absent from Revyl's Xcode 27 images) or on a newer bash
 * than macOS's own 3.2 (the step's shell may be either, or zsh, which never
 * splits a variable into words: each command is spelled out).
 * - Packages, by the lockfile the app has (or, for a workspace's app, the
 *   upload's top): bun, pnpm, yarn (Berry through corepack), else npm, `ci`
 *   with a lockfile. `node_modules` never goes up, so they are installed
 *   here, unless the cached ones were installed from the same lockfile (a
 *   copy of it is kept in `node_modules/.ade-lockfile`).
 * - npm 12 (Xcode 27 images) runs no dependency's install script unless
 *   `package.json` allows it (`allowScripts`, written by `npm approve-scripts`):
 *   the log says so up front, since a native package that needed one fails
 *   later, far from the cause.
 * - `expo prebuild` only when `ios/` has no Xcode project (Continuous Native
 *   Generation keeps `ios/` out of git): a committed, hand-edited `ios/` is
 *   never regenerated or cleaned. Cached `Pods` are set aside while it runs.
 * - `ios/.xcode.env.local` names this runner's node, so React Native's
 *   bundling phase inside Xcode finds it whatever PATH Xcode gives it.
 */
/**
 * An Expo app's package-install step, run in `setup_steps` before Revyl's
 * native fingerprint check so `@expo/fingerprint` can evaluate the app and
 * skip `build_steps` (`fingerprint:match` / `step:skipped`) when native inputs
 * have not changed.
 */
function expoInstallSteps(): string[] {
  const lockfiles = NODE_LOCKFILES.join(" ");
  return [
    "export CI=1",
    'ARCHIVE_ROOT="${ARCHIVE_ROOT:-$ROOT}"',
    'APP="${APP_DIR:-$(pwd)}"',
    "LOCKDIR=$APP",
    "LOCK=",
    // The nearest lockfile, from the app's folder up to the archive root: a monorepo's app installs from its workspace root.
    "D=$APP",
    `while [ -z "$LOCK" ]; do for f in ${lockfiles}; do if [ -f "$D/$f" ]; then LOCK=$f; LOCKDIR=$D; break; fi; done; if [ "$D" = "$ARCHIVE_ROOT" ] || [ "$D" = / ]; then break; fi; D=$(dirname "$D"); done`,
    'cd "$LOCKDIR"',
    'case "$LOCK" in bun.lock|bun.lockb) PM=bun ;; pnpm-lock.yaml) PM=pnpm ;; yarn.lock) PM=yarn ;; package-lock.json|npm-shrinkwrap.json) PM=npm ;; *) PM=npm-install ;; esac',
    // A package manager the image lacks (bun, pnpm, yarn; corepack left Node in 25) runs through npx instead.
    'ade_run() { if command -v "$1" >/dev/null 2>&1; then "$@"; else echo "DAEX: $1 is not on the build image; running it with npx."; npx -y "$@"; fi; }',
    'ade_install() { case "$PM" in bun) ade_run bun install --frozen-lockfile ;; pnpm) ade_run pnpm install --frozen-lockfile ;; yarn) if [ -f .yarnrc.yml ]; then ade_run corepack yarn install --immutable; else ade_run yarn install --frozen-lockfile; fi ;; npm) npm ci ;; *) npm install ;; esac; }',
    'case "$PM" in npm|npm-install) NPM_MAJOR=$(npm --version 2>/dev/null | cut -d. -f1) ;; *) NPM_MAJOR= ;; esac',
    'case "$NPM_MAJOR" in ""|[0-9]|1[01]) ;; *) if ! grep -qs \'"allowScripts"\' "$APP/package.json" "$LOCKDIR/package.json"; then echo "DAEX: npm $NPM_MAJOR runs no dependency install scripts unless package.json allows them. If a native package fails below, run npm approve-scripts <package> in the project and commit package.json."; fi ;; esac',
    // On a matching cached lockfile, keep cached node_modules intact instead of nuking it with `npm ci`,
    // while still running the package manager so dependency lifecycle scripts and patches always execute.
    'if [ -n "$LOCK" ] && [ -d "$APP/node_modules" ] && cmp -s "$LOCK" node_modules/.ade-lockfile; then',
    '  echo "DAEX: packages from the cache match $LOCK; running incremental install ($PM)."',
    '  case "$PM" in npm|npm-install) npm install --prefer-offline --no-audit --no-fund ;; *) ade_install ;; esac',
    'else',
    '  echo "DAEX: installing packages ($PM)."',
    '  ade_install',
    '  if [ -n "$LOCK" ] && [ -d node_modules ]; then cp "$LOCK" node_modules/.ade-lockfile; fi',
    'fi',
    'cd "$APP"',
  ];
}

/**
 * An Expo app's native iOS preparation steps (`expo prebuild`, `.xcode.env.local`,
 * `pod install`), run in `build_steps` after Revyl's fingerprint check.
 */
function expoNativeSteps(): string[] {
  const lockfiles = NODE_LOCKFILES.join(" ");
  return [
    "export CI=1",
    'ARCHIVE_ROOT="${ARCHIVE_ROOT:-$ROOT}"',
    'APP="${APP_DIR:-$(pwd)}"',
    "LOCKDIR=$APP",
    "D=$APP",
    `while true; do FOUND=; for f in ${lockfiles}; do if [ -f "$D/$f" ]; then FOUND=$f; LOCKDIR=$D; break; fi; done; if [ -n "$FOUND" ] || [ "$D" = "$ARCHIVE_ROOT" ] || [ "$D" = / ]; then break; fi; D=$(dirname "$D"); done`,
    'EXPO=./node_modules/.bin/expo',
    'if [ ! -x "$EXPO" ]; then EXPO="$LOCKDIR/node_modules/.bin/expo"; fi',
    "if [ -z \"$(find ios -maxdepth 1 -name '*.xcodeproj' 2>/dev/null | head -n 1)\" ]; then",
    '  echo "DAEX: the upload has no iOS project; generating it (expo prebuild)."',
    '  if [ -d ios/Pods ]; then rm -rf "$ARCHIVE_ROOT/.ade-pods"; mv ios/Pods "$ARCHIVE_ROOT/.ade-pods"; fi',
    '  if [ -x "$EXPO" ]; then "$EXPO" prebuild --platform ios --no-install; else npx expo prebuild --platform ios --no-install; fi',
    '  if [ -d "$ARCHIVE_ROOT/.ade-pods" ]; then rm -rf ios/Pods; mv "$ARCHIVE_ROOT/.ade-pods" ios/Pods; fi',
    "fi",
    // Sourced by Xcode's script phases: quoted, so a path with a space stays one.
    "printf \"export NODE_BINARY='%s'\\n\" \"$(command -v node)\" > ios/.xcode.env.local",
    "cd ios",
    // Expo's Podfile runs node itself: CocoaPods is required here, never skipped.
    // Cached Pods matching the lockfile skip it only where the workspace it writes is here too.
    `if [ ! -d Pods ] || ${PODS_STALE} || [ -z "$(find . -maxdepth 1 -name '*.xcworkspace' | head -n 1)" ]; then ${POD_INSTALL}; fi`,
    FIND_WS,
    FIND_PJ,
  ];
}

function expoSteps(): string[] {
  return [...expoInstallSteps(), ...expoNativeSteps()];
}

/**
 * A build's steps up to its scheme, from the upload's top: the folder `sub`
 * names, the workspace or project (`xcodeFindSteps`, or an Expo app's own
 * after `expoSteps`), `"$@"` set to it, and `SCHEME` (the first, unless
 * named; an Expo app's is its workspace's name). `ROOT` is the upload's top.
 * `installed`: an earlier step (`expoPackagesCommand`) installed an Expo app's packages.
 */
export function projectSteps(input: Pick<RevylBuildInput, "sub" | "scheme" | "expo">, { installed = false }: { installed?: boolean } = {}): string[] {
  // A `path` that names the project or workspace itself builds that one, from its folder.
  const { folder, named } = buildFolderOf(input.sub);
  const find = input.expo ? (installed ? expoNativeSteps() : expoSteps()) : xcodeFindSteps(named);
  // An Expo workspace lists every pod's scheme too: its app's scheme is the workspace's own name.
  const defaultScheme = input.expo
    ? "if [ -z \"$SCHEME\" ]; then if [ -n \"$WS\" ]; then SCHEME=$(basename \"$WS\" .xcworkspace); else SCHEME=$(basename \"$PJ\" .xcodeproj); fi; fi"
    : "if [ -z \"$SCHEME\" ]; then SCHEME=$(xcodebuild \"$@\" -list 2>/dev/null | awk '/Schemes:/{f=1;next} f&&NF{sub(/^ +/,\"\");print;exit}'); fi";
  return [
    ...(input.expo ? expoDirectorySteps(folder, false) : [`cd ${shellQuote(folder)}`]),
    ...find,
    "if [ -n \"$WS\" ]; then set -- -workspace \"$WS\"; elif [ -n \"$PJ\" ]; then set -- -project \"$PJ\"; else echo 'No Xcode workspace or project found to build. Pass --path <folder>: the folder inside the project with the .xcodeproj or .xcworkspace.' >&2; exit 65; fi",
    `SCHEME=${shellQuote(input.scheme ?? "")}`,
    defaultScheme,
    "if [ -z \"$SCHEME\" ]; then echo 'No scheme found to build.' >&2; exit 65; fi",
  ];
}

/** A build step's start: strict, with the UTF-8 locale CocoaPods needs (Ruby's encoding error, else), from the upload's top (`ROOT`). */
export const SCRIPT_START = ["set -eu", "if [ -z \"${LANG:-}\" ]; then export LANG=en_US.UTF-8; fi", "ROOT=$(pwd)"];

/**
 * Runs `ade_xcodebuild` (defined before these, writing its exit code to
 * `$CODE_FILE`) with its output passed on a line at a time and kept in
 * `$LOG`; Xcode 26 and later ship the Metal compiler as a separate download,
 * so a run that failed for want of it fetches it, time-bound, and runs once
 * more. Leaves `CODE` set (0 when it worked) and exits on a failure, after
 * `onFailure`.
 */
export function xcodebuildWithMetalSteps(again: string, onFailure = ""): string[] {
  return [
    // The first run's toolchain line stays out of the output: a fetch follows it, and a failure there says so
    // itself, so a later error is never blamed on a toolchain that was fetched. Each line goes on as it comes (`fflush`).
    "{ ade_xcodebuild \"$@\"; } 2>&1 | tee \"$LOG\" | awk '!/missing Metal Toolchain/ { print; fflush() }'",
    "CODE=$(cat \"$CODE_FILE\")",
    "if [ \"$CODE\" != 0 ] && grep -q 'missing Metal Toolchain' \"$LOG\"; then",
    `  echo "DAEX: this project compiles Metal shaders and the runner's Xcode has no Metal Toolchain; fetching it (up to ${METAL_DOWNLOAD_SECONDS} s), then ${again} again."`,
    // Bounded by the shell alone: the fetch is stopped at the limit, and its failure is the one error below.
    "  xcodebuild -downloadComponent MetalToolchain & FETCH=$!",
    `  WAITED=0; while kill -0 "$FETCH" 2>/dev/null; do if [ "$WAITED" -ge ${METAL_DOWNLOAD_SECONDS} ]; then kill "$FETCH" 2>/dev/null || true; break; fi; sleep 2; WAITED=$((WAITED + 2)); done`,
    "  if ! wait \"$FETCH\"; then echo \"error: The build runner couldn't fetch Apple's Metal Toolchain, which this project needs for its .metal shaders (missing Metal Toolchain).\" >&2; exit \"$CODE\"; fi",
    `  echo 'DAEX: fetched the Metal Toolchain; ${again} again.'`,
    "  CLEAN=",
    "  { ade_xcodebuild \"$@\"; } 2>&1 | tee \"$LOG\" | awk '{ print; fflush() }'",
    "  CODE=$(cat \"$CODE_FILE\")",
    "fi",
    `if [ "$CODE" != 0 ]; then ${onFailure}exit "$CODE"; fi`,
  ];
}

/**
 * The build step ADE runs on Revyl's runner, from the brain's choices only
 * (never a command it sends): find the workspace or project in `path` (or
 * take the one `path` names; an Expo app's own, after `expoSteps`), the
 * scheme (the first, unless named; an Expo app's is its workspace's name),
 * then build for the Simulator into `build/` at the project's top, where the
 * artifact is collected. Signed ad hoc (`CODE_SIGN_IDENTITY=-`), never
 * unsigned: an unsigned `.app` installs but carries no entitlements, so its
 * Keychain calls fail (-34018) and an iCloud/CloudKit app crashes at launch.
 * Its output is passed on a line at a time, so the log's timestamps say when
 * each line came. Xcode 26 and later ship the Metal compiler as a separate
 * download: a build that failed for want of it (a `.metal` file in the app or
 * a Swift package) fetches it, time-bound, and builds once more, so a project
 * without Metal never pays for the download.
 */
function buildCommand(input: Pick<RevylBuildInput, "sub" | "scheme" | "configuration" | "clean" | "expo">, { repacked = false, keepShell = false }: { repacked?: boolean; keepShell?: boolean } = {}): string {
  return [
    ...SCRIPT_START,
    ...(repacked ? SKIP_WHEN_REPACKED : []),
    ...projectSteps(input, { installed: repacked }),
    "echo \"DAEX: building $SCHEME (" + input.configuration + ")\"",
    "mkdir -p \"$ROOT/build\"",
    "LOG=\"$ROOT/build/ade-xcodebuild.log\"",
    "CODE_FILE=\"$ROOT/build/ade-xcodebuild.code\"",
    // `clean` is its own word, empty when unasked: the runner's shell is zsh, which never splits one variable into two
    // words (`ACTION="clean build"` reached xcodebuild as one unknown action), and drops an empty unquoted one.
    `CLEAN=${input.clean ? "clean" : ""}`,
    // The log is kept to tell why it failed; the exit code goes through a file because a pipe answers tee's.
    // Simulator-only speed flags: disable index store and skip dSYM generation (never used on release/device builds).
    `ade_xcodebuild() { if xcodebuild "$@" -scheme "$SCHEME" -configuration ${input.configuration} -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' -derivedDataPath "$ROOT/build" ARCHS=arm64 CODE_SIGN_IDENTITY=- CODE_SIGNING_ALLOWED=YES COMPILER_INDEX_STORE_ENABLE=NO DEBUG_INFORMATION_FORMAT=dwarf $CLEAN build; then echo 0 > "$CODE_FILE"; else echo $? > "$CODE_FILE"; fi; }`,
    ...xcodebuildWithMetalSteps("building"),
    ...(keepShell ? saveShellSteps(input.configuration) : []),
  ].join("\n");
}

type BuildCache = { key: string; paths: string[]; hash?: string[] };

/**
 * The folders a build keeps between builds (Revyl's path caches, saved only
 * after a build that succeeded, restored before the next one, one archive per
 * key in the account's own workspace; Revyl scopes keys to the organization,
 * so each carries the project's `cacheKey`). Swift packages: their clones and
 * checkouts in `build/SourcePackages`, so a build doesn't fetch every package
 * again; CocoaPods: the build folder's `Pods`. An Expo app adds its
 * `node_modules` (and the upload top's, for a workspace's app), by its
 * lockfile, and keeps `ios/Pods` by `ios/Podfile` and `ios/Podfile.lock`, which `pod install`
 * writes when `ios/` is generated: Revyl then restores the newest archive and
 * saves under the lockfile's contents at the end. Each is saved again only
 * when one of its lockfiles changed (`hash`), so an unchanged build uploads none.
 */
/** `folder` and each folder above it, up to the upload's top (`.`). */
function foldersUp(folder: string): string[] {
  const up = [folder];
  for (let at = folder; at !== "."; ) {
    const slash = at.lastIndexOf("/");
    at = slash < 0 ? "." : at.slice(0, slash);
    up.push(at);
  }
  return up;
}

export function buildCaches(input: Pick<RevylBuildInput, "sub" | "cacheKey" | "lockfiles" | "expo"> & { devClient?: boolean }): BuildCache[] {
  const { folder } = buildFolderOf(input.sub);
  const inFolder = (file: string): boolean => folder === "." || file.startsWith(`${folder}/`);
  const resolved = input.lockfiles.filter((file) => /(^|\/)Package\.resolved$/.test(file) && inFolder(file));
  const caches: BuildCache[] = [
    { key: `spm-${input.cacheKey}`, paths: ["build/SourcePackages"], ...(resolved.length ? { hash: resolved } : {}) },
  ];
  const cocoapodsCache = "~/Library/Caches/CocoaPods";
  if (input.expo) {
    // The runner may add `expo-dev-client` to a dev client's packages and pods: they stay apart, so no Release build finds it there.
    const project = input.devClient ? `${input.cacheKey}-dev` : input.cacheKey;
    // The lockfile the build installs by (`expoSteps`): the nearest, from the app's folder up to the upload's top.
    const lock = foldersUp(folder).flatMap((dir) => NODE_LOCKFILES.map((file) => ({ dir, file: inFolderPath(dir, file) }))).find(({ file }) => input.lockfiles.includes(file));
    const modules = [...new Set([inFolderPath(folder, "node_modules"), ...(lock ? [inFolderPath(lock.dir, "node_modules")] : [])])];
    caches.push(
      { key: `node-${project}`, paths: modules, ...(lock ? { hash: [lock.file] } : {}) },
      { key: `pods-${project}`, paths: [inFolderPath(folder, "ios/Pods"), cocoapodsCache], hash: [inFolderPath(folder, "ios/Podfile.lock"), inFolderPath(folder, "ios/Podfile")] },
    );
    return caches;
  }
  const podfileLock = inFolderPath(folder, "Podfile.lock");
  if (input.lockfiles.includes(podfileLock)) {
    caches.push({ key: `pods-${input.cacheKey}`, paths: [inFolderPath(folder, "Pods"), cocoapodsCache], hash: [podfileLock, inFolderPath(folder, "Podfile")] });
  }
  return caches;
}

/**
 * Resolves explicit archive-root (`ARCHIVE_ROOT`) and application-root (`APP_DIR`) paths
 * deterministically from whether `source_subdir` was passed to Revyl (`startedInSubdir`):
 * - When `startedInSubdir` is true (Expo Debug with `source_subdir`), check the trailing
 *   `<root>/<folder>` suffix contract FIRST so a nested directory of the same relative name
 *   cannot hijack cwd.
 * - When `startedInSubdir` is false (no `source_subdir`), the runner starts at archive root,
 *   so `ARCHIVE_ROOT="$ROOT"` and `APP_DIR="$ROOT/<folder>"` unambiguously.
 */
function expoDirectorySteps(folder: string, startedInSubdir: boolean): string[] {
  if (folder === ".") {
    return ['ARCHIVE_ROOT="$ROOT"', 'APP_DIR="$ROOT"', 'cd "$APP_DIR"'];
  }
  const parentsUp = folder.split("/").map(() => "..").join("/");
  const quotedFolder = shellQuote(folder);
  const quotedParentsUp = shellQuote(parentsUp);
  if (!startedInSubdir) {
    return [
      'ARCHIVE_ROOT="$ROOT"',
      `APP_DIR="$ROOT/"${quotedFolder}`,
      `if [ ! -d "$APP_DIR" ]; then echo "Missing app folder: "${quotedFolder} >&2; exit 65; fi`,
      'cd "$APP_DIR"',
    ];
  }
  return [
    'ARCHIVE_ROOT="$ROOT"',
    'APP_DIR="$ROOT"',
    `case "$ROOT" in`,
    `  */${quotedFolder}) ARCHIVE_ROOT=$(cd ${quotedParentsUp} && pwd); APP_DIR="$ROOT" ;;`,
    `  *)`,
    `    if [ -d ${quotedFolder} ]; then`,
    `      APP_DIR="$ROOT/"${quotedFolder}`,
    `    else`,
    `      echo "Missing app folder: "${quotedFolder} >&2; exit 65`,
    `    fi`,
    `    ;;`,
    `esac`,
    'cd "$APP_DIR"',
  ];
}

/**
 * `expo-dev-client` for a dev client build whose app has none, on the runner
 * alone: the person's project never changes. The version is the one the
 * installed Expo SDK names. Its native code needs a generated `ios/`: a
 * committed one was made without it, so that build stops here (the brain says
 * so before it uploads anything).
 */
function devClientInstallSteps(): string[] {
  return [
    "if ! node -e \"require.resolve('expo-dev-client/package.json')\" >/dev/null 2>&1; then",
    "  if [ -n \"$(find ios -maxdepth 1 -name '*.xcodeproj' 2>/dev/null | head -n 1)\" ]; then echo 'error: This app has a committed ios/ folder without expo-dev-client. Run npx expo install expo-dev-client in the project and commit the change, or build with --configuration Release.' >&2; exit 66; fi",
    "  DC=$(node -p \"require('expo/bundledNativeModules.json')['expo-dev-client'] || ''\" 2>/dev/null || true)",
    "  if [ -z \"$DC\" ]; then echo 'error: The Expo SDK of this app names no expo-dev-client version. Run npx expo install expo-dev-client in the project, or build with --configuration Release.' >&2; exit 66; fi",
    '  echo "DAEX: adding expo-dev-client@$DC on the build runner only."',
    '  case "$PM" in bun) ade_run bun add "expo-dev-client@$DC" ;; pnpm) ade_run pnpm add "expo-dev-client@$DC" ;; yarn) if [ -f "$LOCKDIR/.yarnrc.yml" ]; then ade_run corepack yarn add "expo-dev-client@$DC"; else ade_run yarn add "expo-dev-client@$DC"; fi ;; *) npm install "expo-dev-client@$DC" --no-audit --no-fund ;; esac',
    "  node -e \"require.resolve('expo-dev-client/package.json')\"",
    "fi",
  ];
}

/** The dev client's own URL scheme in the built app, first of its schemes, and the app signed again: a changed `Info.plist` breaks the signature. */
function devClientSchemeSteps(input: Pick<RevylBuildInput, "cacheKey" | "configuration">): string[] {
  const scheme = shellQuote(cloudPhoneDevClientScheme(input.cacheKey));
  return [
    "PB=/usr/libexec/PlistBuddy",
    `find "$ROOT/build/Build/Products/${input.configuration}-iphonesimulator" -maxdepth 1 -name '*.app' | while IFS= read -r A; do`,
    '  I="$A/Info.plist"',
    `  if "$PB" -c 'Print :CFBundleURLTypes' "$I" 2>/dev/null | sed 's/^ *//' | grep -xF -- ${scheme} >/dev/null; then continue; fi`,
    "  \"$PB\" -c 'Print :CFBundleURLTypes' \"$I\" >/dev/null 2>&1 || \"$PB\" -c 'Add :CFBundleURLTypes array' \"$I\"",
    `  "$PB" -c 'Add :CFBundleURLTypes:0 dict' -c 'Add :CFBundleURLTypes:0:CFBundleURLSchemes array' -c 'Add :CFBundleURLTypes:0:CFBundleURLSchemes:0 string '${scheme} "$I"`,
    '  codesign --force --sign - --timestamp=none --preserve-metadata=identifier,entitlements,flags "$A"',
    "done",
  ];
}

/** `setup_steps` command for an Expo project: installs packages (and a dev client's own) before Revyl's fingerprint step. */
function expoSetupCommand(sub: string, startedInSubdir: boolean, devClient = false): string {
  const { folder } = buildFolderOf(sub);
  return [
    ...SCRIPT_START,
    ...expoDirectorySteps(folder, startedInSubdir),
    ...expoInstallSteps(),
    ...(devClient ? devClientInstallSteps() : []),
  ].join("\n");
}

/** An Expo app's packages as a step of their own, with the build secret `hidden` out of the environment first: no install script inherits it. */
export function expoPackagesCommand(sub: string, hidden: string): string {
  return [
    ...SCRIPT_START,
    `unset ${hidden}`,
    ...expoDirectorySteps(buildFolderOf(sub).folder, false),
    ...expoInstallSteps(),
  ].join("\n");
}

/** `build_steps` command for an Expo project after `setup_steps` and Revyl's fingerprint check. */
function expoBuildCommand(input: Pick<RevylBuildInput, "sub" | "scheme" | "configuration" | "clean" | "devClient" | "cacheKey">, startedInSubdir: boolean): string {
  const { folder } = buildFolderOf(input.sub);
  const defaultScheme = "if [ -z \"$SCHEME\" ]; then if [ -n \"$WS\" ]; then SCHEME=$(basename \"$WS\" .xcworkspace); else SCHEME=$(basename \"$PJ\" .xcodeproj); fi; fi";
  return [
    ...SCRIPT_START,
    ...expoDirectorySteps(folder, startedInSubdir),
    ...expoNativeSteps(),
    "if [ -n \"$WS\" ]; then set -- -workspace \"$WS\"; elif [ -n \"$PJ\" ]; then set -- -project \"$PJ\"; else echo 'No Xcode workspace or project found to build. Pass --path <folder>: the folder inside the project with the .xcodeproj or .xcworkspace.' >&2; exit 65; fi",
    `SCHEME=${shellQuote(input.scheme ?? "")}`,
    defaultScheme,
    "if [ -z \"$SCHEME\" ]; then echo 'No scheme found to build.' >&2; exit 65; fi",
    "echo \"DAEX: building $SCHEME (" + input.configuration + ")\"",
    "mkdir -p \"$ROOT/build\"",
    "LOG=\"$ROOT/build/ade-xcodebuild.log\"",
    "CODE_FILE=\"$ROOT/build/ade-xcodebuild.code\"",
    `CLEAN=${input.clean ? "clean" : ""}`,
    // Simulator-only speed flags: disable index store and skip dSYM generation (never used on release/device builds).
    `ade_xcodebuild() { if xcodebuild "$@" -scheme "$SCHEME" -configuration ${input.configuration} -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' -derivedDataPath "$ROOT/build" ARCHS=arm64 CODE_SIGN_IDENTITY=- CODE_SIGNING_ALLOWED=YES COMPILER_INDEX_STORE_ENABLE=NO DEBUG_INFORMATION_FORMAT=dwarf $CLEAN build; then echo 0 > "$CODE_FILE"; else echo $? > "$CODE_FILE"; fi; }`,
    ...xcodebuildWithMetalSteps("building"),
    ...(input.devClient ? devClientSchemeSteps(input) : []),
  ].join("\n");
}

/**
 * The recipe Revyl builds (`POST /apps/remote`): ADE's own step(s) on the image
 * it picked, with its path caches and native build fingerprinting.
 *
 * Native fingerprint reuse (`setup_steps` + `framework: "expo"` + `source_subdir`)
 * is enabled ONLY for Expo Debug builds (which load JavaScript from Metro at runtime).
 * Expo Release builds embed the JS bundle during `xcodebuild`, so skipping `build_steps`
 * on a native-only fingerprint match would install stale JavaScript.
 *
 * `shell`: an Expo Release build whose native code the brain named. It keeps
 * its app for the next one (`saveShellSteps`), and with `ready` (one was kept)
 * it takes the new JavaScript into that app first (`repackSteps`). The compile
 * stays the last run step, where the brain reads a failed build's errors.
 */
export function revylRecipe(app: string, input: RevylBuildInput, shell: { identity: string; native: string; ready: boolean } | null = null): Record<string, unknown> {
  const { folder } = buildFolderOf(input.sub);
  const allowNativeFingerprintReuse = !input.prebuilt && input.expo && input.configuration === "Debug";
  const startedInSubdir = allowNativeFingerprintReuse && folder !== ".";
  const setupSteps = allowNativeFingerprintReuse
    ? [{ name: "Install packages", command: expoSetupCommand(input.sub, startedInSubdir, input.devClient), type: "run" }]
    : undefined;
  const repack = Boolean(shell?.ready);
  const buildSteps = input.prebuilt
    ? [{ name: "Hand back the app", command: "set -eu\nls -d ./*.app", type: "run" }]
    : allowNativeFingerprintReuse
      ? [{ name: "Build the app", command: expoBuildCommand(input, startedInSubdir), type: "run" }]
      : [
          ...(repack ? [
            { name: "Install packages", command: expoSetupCommand(input.sub, false), type: "run" },
            { name: "Bundle the JavaScript", command: repackCommand(input), type: "run" },
          ] : []),
          { name: "Build the app", command: buildCommand(input, { repacked: repack, keepShell: shell != null }), type: "run" },
        ];
  return {
    app_id: app,
    artifacts: [{ name: "app", path: input.prebuilt ? "*.app" : `build/Build/Products/${input.configuration}-iphonesimulator/*.app`, type: "app" }],
    ...(setupSteps ? { setup_steps: setupSteps } : {}),
    build_steps: buildSteps,
    framework: allowNativeFingerprintReuse ? "expo" : "ios",
    platform: "ios",
    profile: "ade",
    image: input.image,
    ...(allowNativeFingerprintReuse && folder !== "." ? { source_subdir: folder } : {}),
    // Clean builds bypass path caches and fingerprint reuse (`clean_build: true` in `startOnRunner`).
    ...(input.prebuilt || input.clean ? {} : { caches: [...buildCaches(input), ...(shell ? [shellCache(shell.identity, shell.native)] : [])] }),
  };
}

/** The repack as a step of its own, from the app's folder (`phoneExpoRepack.ts`). */
function repackCommand(input: Pick<RevylBuildInput, "sub" | "configuration">): string {
  return [
    ...SCRIPT_START,
    ...expoDirectorySteps(buildFolderOf(input.sub).folder, false),
    'APP="$APP_DIR"',
    ...repackSteps(input.configuration),
  ].join("\n");
}

/* ---- Builds: the account's, with or without a phone (`cloud_phone_builds`) ---- */

/**
 * What a finished build cost, in seconds, never past a build's longest: Revyl's
 * own `duration_ms` (a zero is one that never ran), else since it was seen
 * running. With neither, one that worked, or that Revyl no longer has, counts
 * since its claim; any other ended while it waited, which costs nothing. What
 * it charges is `settleBuildAtEnd`'s.
 */
function buildSecondsOf(status: Record<string, unknown> | null, row: Pick<PhoneBuildRow, "started_at" | "run_started_at">, now: number): number {
  const ms = status?.duration_ms;
  const unseen = status && !BUILD_WORKED.has(String(status.status ?? "").toLowerCase()) ? 0 : now - row.started_at;
  const ran = typeof ms === "number" && Number.isFinite(ms) && ms >= 0 ? ms : row.run_started_at != null ? now - row.run_started_at : unseen;
  return Math.min(REVYL_BUILD_MAX_SECONDS, Math.max(0, Math.ceil(ran / 1000)));
}

/** Revyl's answer for a build that ended, whichever way; a job Revyl no longer has (404) may have ended too (`endBuild` decides by its age). */
const buildEnded = (answer: { status: number; body: Record<string, unknown> | null }): boolean =>
  answer.status === 404 || (answer.status === 200 && BUILD_ENDED.has(String(answer.body?.status ?? "").toLowerCase()));

/** How a build ended (Revyl's word, `gone`), what it ran, and what it was (a release, or a build with a phone up or not): for the build's analytics. */
export type RevylBuildEnd = { outcome: string; seconds: number; route: "release" | "with_phone" | "before_phone" };

/** The release step's own exit codes (`releaseCommand`), by what stopped it. Any other code is the project's: a compile error, a wrong scheme. */
export const RELEASE_EXIT = { no_device: 81, signing: 82, key_rights: 83, duplicate: 84, upload: 85 } as const;

/**
 * Tells Sentry of a build that failed for a reason DAEX should look at: a
 * release that couldn't be signed or sent, a build that ran out of time, or
 * one that ended with no step's exit code (the runner's own failure). The
 * project's errors, a build number used before and a cancel stay out. Each
 * reason is an issue of its own; never the project's words, only codes.
 */
function reportBuildFailure(userId: string, end: RevylBuildEnd, body: Record<string, unknown> | null): void {
  const release = end.route === "release";
  const exit = typeof body?.error === "string" ? /exit code (\d+)\s*$/.exec(body.error.trim())?.[1] : undefined;
  const named = release && exit ? Object.entries(RELEASE_EXIT).find(([, code]) => code === Number(exit))?.[0] : undefined;
  const reason = end.outcome === "timeout" || end.outcome === "gone" ? end.outcome
    : end.outcome !== "failed" && end.outcome !== "error" ? null
      : named ?? (exit ? null : "runner");
  if (!reason || reason === "duplicate") return;
  reportCloudFailure(`cloud.phone_${release ? "release" : "build"}_failed.${reason}`, { userId, reason, step: end.route }, "cloud-builds", { seconds: end.seconds });
}

/** The account's claim for `job` that a status read still has work for: the open one, or an ended one whose build is not on record yet (`recordBuild`). */
const unsettledBuildOf = (env: Pick<CloudEnv, "DB">, userId: string, job: string): Promise<PhoneBuildRow | null> =>
  env.DB.prepare("select * from cloud_phone_builds where user_id = ? and job = ? and (ended_at is null or cache_key is not null) order by ended_at is not null limit 1").bind(userId, job).first<PhoneBuildRow>();

/** The account's open claim for `job`, or null: ended already, or another account's. */
const openBuildOf = (env: Pick<CloudEnv, "DB">, userId: string, job: string): Promise<PhoneBuildRow | null> =>
  env.DB.prepare("select * from cloud_phone_builds where user_id = ? and job = ? and ended_at is null").bind(userId, job).first<PhoneBuildRow>();

/**
 * A build Revyl answers ended: its claim ends with what it ran, and its
 * credits settle (`settleBuildAtEnd`). Answers how it ended, or null when it didn't
 * end here (another read ended it, or Revyl's "no such build" on a claim
 * younger than `BUILD_GONE_AFTER_MS`).
 */
async function endBuild(env: CloudEnv, workspace: WorkspaceRow, row: PhoneBuildRow, answer: { status: number; body: Record<string, unknown> | null }, now: number): Promise<RevylBuildEnd | null> {
  const userId = workspace.user_id;
  const gone = answer.status === 404;
  if (gone && now - row.started_at < BUILD_GONE_AFTER_MS) return null;
  const outcome = gone ? "gone" : String(answer.body?.status ?? "ended").toLowerCase().slice(0, 40);
  const seconds = buildSecondsOf(gone ? null : answer.body, row, now);
  if (!(await settleBuildAtEnd(env, row, gone ? null : answer.body, { outcome, costSeconds: seconds }, now))) return null;
  await recordBuild(env, workspace, row, gone ? null : answer.body, now);
  // A release's App Store Connect key leaves Revyl as its build ends (`dropEndedReleaseSecrets` retries a failure).
  if (row.secret_ref && await deleteReleaseSecret(env, workspace, row.secret_ref)) {
    await env.DB.prepare("update cloud_phone_builds set secret_ref = null where id = ?").bind(row.id).run();
  }
  const route = row.secret_ref ? "release" : row.phone_id != null ? "with_phone" : "before_phone";
  const end: RevylBuildEnd = { outcome, seconds, route };
  reportBuildFailure(userId, end, answer.body);
  return end;
}

/* ---- A release's build secret (`cloud_phone_builds.secret_ref`, `phoneRevylRelease.ts`) ---- */

/** A release's build secret is deleted (`DELETE /variables/org_launch_env/{id}`); a failure is logged and left for the next sweep. */
export async function deleteReleaseSecret(env: CloudEnv, workspace: WorkspaceRow, secretId: string): Promise<boolean> {
  const answer = await workspaceJson(env, workspace, "DELETE", `/variables/org_launch_env/${encodeURIComponent(secretId)}`);
  const gone = answer.status < 300 || answer.status === 404;
  if (!gone) logCloud("cloud.phone_release_secret_delete_failed", { userId: workspace.user_id, status: answer.status });
  return gone;
}

/**
 * Deletes the build secrets of the account's ended releases (their row names
 * each, `cloud_phone_builds.secret_ref`): whichever way a release ended (Revyl
 * said so, its claim lapsed, its status was never read again), its key leaves
 * Revyl at the account's next build at the latest. One D1 read when none are left.
 */
export async function dropEndedReleaseSecrets(env: CloudEnv, workspace: WorkspaceRow): Promise<void> {
  const rows = await env.DB.prepare("select id, secret_ref from cloud_phone_builds where user_id = ? and ended_at is not null and secret_ref is not null limit 20")
    .bind(workspace.user_id).all<{ id: string; secret_ref: string }>();
  for (const row of rows.results ?? []) {
    if (await deleteReleaseSecret(env, workspace, row.secret_ref)) {
      await env.DB.prepare("update cloud_phone_builds set secret_ref = null where id = ?").bind(row.id).run();
    }
  }
}

/** What ends a build's claim is told to (`captureBuildEnd` in `phones.ts`). */
type OnBuildEnded = (end: RevylBuildEnd, job: string) => Promise<void>;

/** Asks Revyl to stop an open build and settles it when it ended at once. Answers Revyl's status. */
async function cancelBuild(env: CloudEnv, workspace: WorkspaceRow, row: PhoneBuildRow, now: number, onEnded: OnBuildEnded): Promise<number> {
  const path = `/apps/remote/${encodeURIComponent(row.job!)}`;
  const answer = await workspaceJson(env, workspace, "DELETE", path);
  if (answer.status >= 500 || answer.status === 429) return answer.status;
  // What it ran until now is charged from its own status; one that still winds down settles in the minute tick.
  const status = await workspaceJson(env, workspace, "GET", `${path}/status`);
  const ended = status.status === 200 && buildEnded(status) ? await endBuild(env, workspace, row, status, now) : null;
  if (ended) await onEnded(ended, row.job!);
  logCloud("cloud.phone_build_cancelled", { userId: row.user_id, status: answer.status, ended: ended != null });
  return answer.status;
}

/**
 * One open build's claim, against what Revyl says of it now: an ended one
 * ends and settles, a running one is metered, and one Revyl can't answer for
 * lapses in time, so no claim holds an account's builds for good. A claim with
 * no job (its start is asking Revyl, or never got the answer) lapses after
 * `BUILD_UNKNOWN_HOLD_MS`, a build Revyl took after `BUILD_JOB_HOLD_MS`: both
 * charge only the time Revyl confirmed. Answers whether the claim ended.
 */
export async function reconcileBuild(env: CloudEnv, row: PhoneBuildRow, now: number, onEnded: OnBuildEnded): Promise<boolean> {
  const workspace = await knownWorkspace(env, row.user_id);
  const lapse = async (holdMs: number): Promise<boolean> => {
    if (row.started_at > now - holdMs) return false;
    const granted = row.reserved_seconds || row.seconds || REVYL_BUILD_MAX_SECONDS;
    const costSeconds = Math.min(granted, Math.floor((now - row.started_at) / 1000));
    const lapsed = await settleBuildAtEnd(env, row, null, { outcome: "lapsed", costSeconds }, now);
    // Its App Store Connect key leaves Revyl now: the build this was asked for may still be refused.
    if (lapsed && workspace) await dropEndedReleaseSecrets(env, workspace);
    return lapsed;
  };
  if (!row.job || row.job === "unknown") return lapse(BUILD_UNKNOWN_HOLD_MS);
  if (!workspace || !UUID.test(row.job)) return lapse(BUILD_JOB_HOLD_MS);
  const status = await workspaceJson(env, workspace, "GET", `/apps/remote/${encodeURIComponent(row.job)}/status`);
  if (buildEnded(status)) {
    const ended = await endBuild(env, workspace, row, status, now);
    if (ended) await onEnded(ended, row.job);
    return Boolean(ended);
  }
  if (status.status !== 200) return lapse(BUILD_JOB_HOLD_MS);
  await meterBuildInTick(env, row, status.body, now);
  // A blocked account's build stops, as its phones do.
  if (row.kind != null && await isCloudBlocked(env, row.user_id)) await cancelBuild(env, workspace, row, now, onEnded);
  return false;
}

/**
 * `reconcileBuild` for the account's one open build, if it has one: a build
 * that ended with nobody following it (DAEX closed, a status read lost) frees
 * its claim and its granted time before a new start is judged.
 */
export async function reconcileActiveRevylBuild(env: CloudEnv, userId: string, now: number, onEnded: OnBuildEnded): Promise<boolean> {
  const held = await env.DB.prepare("select * from cloud_phone_builds where user_id = ? and ended_at is null limit 1").bind(userId).first<PhoneBuildRow>();
  return held ? reconcileBuild(env, held, now, onEnded) : false;
}

/** What a build is claimed as. */
export type BuildClaim = {
  kind: PhoneBuildKind;
  /** The time it is granted: its limit at Revyl, and the most it may charge. */
  reservedSeconds: number;
  /** The account was on free rules at the start. */
  free: boolean;
  /** A build that uses credits (`simulator`): its full rate a minute (null: one credit), and the account's state its time was counted from. */
  credits?: { rateMilli: number | null; allowanceGen: number; phoneStopAt?: number; phoneCap?: { at: number; phones: number } };
  phoneId?: string | null;
  slot?: string | null;
  chatId?: string | null;
};

/**
 * The account's one build at a time (Revyl's runners bill DAEX): claimed in
 * one write, as `unknown` (its start asks Revyl next, so a build may run from
 * then on), so two starts can't both run. A refused start deletes its claim;
 * an answered one names its job. A build that uses credits is claimed only
 * while the account is as its time was counted (`phone_allowance_gen`): a
 * phone that started or got more time meanwhile answers `stale`, and the
 * caller counts again. The same write holds the live phones to what the build
 * leaves them: to their credits (`stop_at`, counted again as credits change),
 * and to their part of the person's daily cap (`requested_stop_at`, which only
 * an extension or the build's own unused time moves). Answers the claim's id, `running` while another
 * build runs, or `stale`.
 */
export async function claimBuild(env: CloudEnv, workspace: WorkspaceRow, claim: BuildClaim, now: number, onEnded: OnBuildEnded): Promise<{ id: string } | "running" | "stale"> {
  const userId = workspace.user_id;
  await dropEndedReleaseSecrets(env, workspace);
  const { credits } = claim;
  const reserved = Math.max(0, Math.min(REVYL_BUILD_MAX_SECONDS, Math.floor(claim.reservedSeconds)));
  const insert = async (): Promise<string | null> => {
    const id = crypto.randomUUID();
    const mine = "exists (select 1 from cloud_phone_builds where id = ?)";
    const [made] = await env.DB.batch([
      env.DB.prepare(`insert into cloud_phone_builds (id, user_id, provider, job, started_at, phone_id, kind, free, credits, rate_milli, reserved_seconds, slot, chat_id, phone_cap_at, phone_cap_phones)
        select ?, ?, 'revyl', 'unknown', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? where not exists (select 1 from cloud_phone_builds where user_id = ? and ended_at is null)
          and (? = 0 or exists (select 1 from cloud_accounts where user_id = ? and deleted_at is null and coalesce(phone_allowance_gen, 0) = ?))`)
        .bind(id, userId, now, claim.phoneId ?? null, claim.kind, claim.free ? 1 : 0, credits ? 1 : 0, credits?.rateMilli ?? null, reserved, claim.slot ?? null, claim.chatId ?? null, credits?.phoneCap?.at ?? null, credits?.phoneCap?.phones ?? null,
          userId, credits ? 1 : 0, userId, credits?.allowanceGen ?? 0),
      ...(credits ? [env.DB.prepare(`update cloud_accounts set phone_allowance_gen = phone_allowance_gen + 1 where user_id = ? and ${mine}`).bind(userId, id)] : []),
      ...(credits?.phoneStopAt == null ? [] : [
        env.DB.prepare(`update cloud_phones set stop_at = ? where user_id = ? and state = 'live' and credits = 1 and (stop_at is null or stop_at > ?) and ${mine}`)
          .bind(credits.phoneStopAt, userId, credits.phoneStopAt, id),
      ]),
      ...(credits?.phoneCap == null ? [] : [
        env.DB.prepare(`update cloud_phones set requested_stop_at = ? where user_id = ? and state = 'live' and credits = 1 and (requested_stop_at is null or requested_stop_at > ?) and ${mine}`)
          .bind(credits.phoneCap.at, userId, credits.phoneCap.at, id),
      ]),
      // The chat it runs for, as a phone's: its ad card and its use count there.
      ...(credits && claim.chatId ? [
        env.DB.prepare(`insert or ignore into cloud_phone_chats (phone_id, user_id, chat_id, created_at) select ?, ?, ?, ? where ${mine}`)
          .bind(buildPhoneId(id), userId, claim.chatId, now, id),
      ] : []),
    ]);
    return (made?.meta?.changes ?? 0) === 1 ? id : null;
  };
  const id = await insert();
  if (id) return { id };
  const open = () => env.DB.prepare("select 1 from cloud_phone_builds where user_id = ? and ended_at is null limit 1").bind(userId).first();
  // The held build may have ended with nobody following it: Revyl is asked once, and an ended one frees the claim.
  if (await open() && !(await reconcileActiveRevylBuild(env, userId, now, onEnded))) return "running";
  // What it held back is free now, so a build that uses credits is counted again.
  if (credits) return "stale";
  const again = await insert();
  return again ? { id: again } : "running";
}

/** A source build's choices from the brain's arguments (`parseSourceBuild`): `configuration` is null when it named none. */
export type SourceBuild = BuildChoices & { sourceKey: string };
/** The same with no source uploaded yet (`build.lookup`). */
export type BuildChoices = Pick<RevylBuildInput, "sub" | "scheme" | "clean" | "prebuilt" | "expo" | "devClient" | "image" | "cacheKey" | "lockfiles"> & { configuration: string | null };

/**
 * Whether an upload's key is this app's: `…/build-sources/<app>/…`, or with the
 * storage region Revyl now puts first, `…/build-sources/us-east-1/<app>/…`.
 */
export function isSourceOf(key: string, app: string | null): boolean {
  const parts = key.split("/");
  const at = parts.indexOf("build-sources");
  if (at < 0 || parts.includes("..")) return false;
  const [first = "", second = ""] = parts.slice(at + 1);
  if (app === null) {
    return /^[a-z]{2}(?:-[a-z]+)+-\d+$/.test(first) ? second.length > 0 : first.length > 0;
  }
  return first === app || (/^[a-z]{2}(?:-[a-z]+)+-\d+$/.test(first) && second === app);
}

/**
 * The choices of a build of an uploaded source (`build.start`,
 * `build.release`), checked: only a source this workspace's app uploaded, a
 * folder inside it, a scheme and configuration a build command may carry, an
 * Xcode the runners have, the project's own cache name and its lockfiles.
 */
export async function parseSourceBuild(env: CloudEnv, app: string | null, args: Record<string, unknown>): Promise<SourceBuild | Response> {
  const sourceKey = stringArg(args.source_key);
  // Only a source this workspace's app uploaded to.
  if (!sourceKey || !isSourceOf(sourceKey, app) || sourceKey.length > 500) return fail("bad_request", "source_key is the key build.upload_url answered.", 400);
  const choices = await parseBuildChoices(env, args);
  return choices instanceof Response ? choices : { ...choices, sourceKey };
}

/** `parseSourceBuild` without the source: what a build of it would be. */
export async function parseBuildChoices(env: CloudEnv, args: Record<string, unknown>): Promise<BuildChoices | Response> {
  const sub = stringArg(args.path) ?? ".";
  if (sub !== "." && !SUB_PATH.test(sub)) return fail("bad_request", "path is a folder inside the project.", 400);
  const scheme = stringArg(args.scheme);
  if (scheme && !SCHEME.test(scheme)) return fail("bad_request", "That scheme name can't be built.", 400);
  const image = revylBuildImage(env, stringArg(args.xcode));
  if (image instanceof Response) return image;
  // The brain names its project's cache; an older one names none, and the folder it builds stands in.
  const named = stringArg(args.cache_key);
  if (named && !CACHE_KEY.test(named)) return fail("bad_request", "cache_key names the project's cache.", 400);
  const cacheKey = named ?? (await sha256Hex(`ade-cache:${sub}`)).slice(0, 16);
  const lockfiles = Array.isArray(args.lockfiles)
    ? args.lockfiles.filter((file): file is string => typeof file === "string" && SUB_PATH.test(file) && isLockfile(file)).slice(0, 20)
    : [];
  const prebuilt = args.prebuilt === true;
  const expo = !prebuilt && args.expo === true;
  const configuration = typeof args.configuration === "string" && BUILD_CONFIGURATION.test(args.configuration) ? args.configuration : null;
  if (args.dev_client === true && (!expo || configuration !== "Debug")) return fail("bad_request", "dev_client is for an Expo app's Debug build.", 400);
  return {
    sub,
    scheme,
    configuration,
    clean: args.clean === true,
    prebuilt,
    expo,
    devClient: args.dev_client === true,
    image,
    cacheKey,
    lockfiles,
  };
}

/**
 * The configuration a build runs when it names none. An Expo app builds Release: a Debug build loads its JavaScript
 * from a dev server on the person's machine, which a cloud iPhone reaches only through `daex expo preview`, while
 * Release has it inside the app.
 */
const configurationOf = (build: Pick<BuildChoices, "configuration" | "expo">): string => build.configuration ?? (build.expo ? "Release" : "Debug");

/** `build.lookup`: a finished build that stands in for the one `build.start` would run with the same arguments. It spends nothing and starts nothing. */
export async function routeBuildLookup(env: CloudEnv, userId: string, args: Record<string, unknown>, now: number): Promise<Response> {
  const build = await parseBuildChoices(env, args);
  if (build instanceof Response) return build;
  const identity = build.clean ? null : await buildCacheIdentity(build, configurationOf(build), args);
  const found = await lookupBuild(env, identity ? await knownWorkspace(env, userId) : null, identity, now);
  if (found === "unread") return fail("phone_unavailable", "The cloud iPhone couldn't read the build right now. Try again in a moment.", 502);
  if (identity) logCloud("cloud.phone_build_lookup", { userId, match: found.match, configuration: identity.configuration, expo: build.expo });
  return json(found);
}

/** Revyl's sentence for a refused start, with what it may repeat of the request taken out: quoted words, paths, addresses and ids. */
const withoutValues = (message: string): string =>
  message.split("\n")[0]!.replace(/(["'`]).*?(?:\1|$)/g, "…").replace(/\S*[@/\\\d_]\S*/g, "…").slice(0, 200);

/**
 * Starts a claimed build's recipe on Revyl's runner (`POST /apps/remote`,
 * hashed so an unchanged recipe may reuse Revyl's work). An answered start
 * names its job on the claim. `reused`: that job ran before, so the claim ended
 * with nothing charged. `refused`: Revyl refused it, so nothing runs
 * and the caller lets its claim go (`unclaimBuild`). A 5xx or a timeout may
 * hide a build Revyl took: the claim stays `unknown` a while, so a retry
 * can't bill a second one. A build that didn't start goes to Sentry: it is
 * DAEX's request that was wrong, or Revyl is down.
 */
export async function startOnRunner(
  env: CloudEnv,
  workspace: WorkspaceRow,
  claim: string,
  recipe: Record<string, unknown>,
  sourceKey: string,
  options: { clean?: boolean; timeoutSeconds?: number } = {},
): Promise<{ answer: RevylAnswer; refused: boolean; reused: boolean }> {
  const timeoutSeconds = typeof options.timeoutSeconds === "number" && Number.isFinite(options.timeoutSeconds)
    ? Math.max(60, Math.min(REVYL_BUILD_MAX_SECONDS, Math.floor(options.timeoutSeconds)))
    : REVYL_BUILD_MAX_SECONDS;
  const answer = await workspaceJson(env, workspace, "POST", "/apps/remote", {
    body: {
      build_definition_hash: await sha256Hex(JSON.stringify(recipe)),
      git_branch_name: "ade",
      recipe,
      source: { key: sourceKey, type: "archive" },
      timeout_seconds: timeoutSeconds,
      ...(options.clean ? { clean_build: true } : {}),
    },
    timeoutMs: SLOW_REQUEST_TIMEOUT_MS,
  });
  let reused = false;
  const buildJob = typeof answer.body?.build_job_id === "string" ? answer.body.build_job_id : null;
  if (answer.status < 300 && buildJob) {
    const [, seen, row] = await env.DB.batch([
      env.DB.prepare("update cloud_phone_builds set job = ? where id = ? and ended_at is null").bind(buildJob, claim),
      env.DB.prepare("select 1 from cloud_phone_builds where user_id = ? and job = ? and id <> ? limit 1").bind(workspace.user_id, buildJob, claim),
      env.DB.prepare("select * from cloud_phone_builds where id = ?").bind(claim),
    ]);
    // Revyl answered with a build this account ran before: its app is there already, so nothing runs and nothing is charged.
    const claimed = row?.results?.[0] as PhoneBuildRow | undefined;
    reused = Boolean(seen?.results?.length && claimed);
    if (reused && claimed) await settleBuildAtEnd(env, claimed, null, { outcome: "reused", costSeconds: 0 }, Date.now());
  } else {
    const { code, message } = revylErrorOf(answer);
    reportCloudFailure("cloud.phone_build_start_failed", { userId: workspace.user_id, code, step: String(recipe.profile) }, "cloud-builds", { status: answer.status, detail: withoutValues(message) });
  }
  return { answer, refused: answer.status >= 300 && answer.status < 500, reused };
}

/** A claim whose build never ran goes, with nothing charged, so the next build may start and the phones get their time back. */
export async function unclaimBuild(env: Pick<CloudEnv, "DB">, claim: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("delete from cloud_phone_chats where phone_id = ?").bind(buildPhoneId(claim)),
    releasePhoneCap(env.DB, claim, null),
    env.DB.prepare("update cloud_accounts set phone_allowance_gen = phone_allowance_gen + 1 where user_id = (select user_id from cloud_phone_builds where id = ? and credits = 1)").bind(claim),
    env.DB.prepare("delete from cloud_phone_builds where id = ?").bind(claim),
  ]);
}

/** The account's Revyl workspace and its app, made on its first build as on its first phone. */
export async function revylBuildWorkspace(env: CloudEnv, userId: string, now: number): Promise<{ workspace: WorkspaceRow; app: string } | Response> {
  const workspace = await workspaceOf(env, userId, now);
  if (workspace instanceof Response) return workspace;
  const app = await workspaceApp(env, workspace, now);
  return app instanceof Response ? app : { workspace, app };
}

/** What `build.start` may use: its granted seconds and price, and the account's state they were counted from. */
export type SimulatorBuildGrant =
  | { refusal: Response }
  | { refusal: null; maxSeconds: number; rateMilli: number | null; allowanceGen: number; free: boolean; phoneStopAt?: number; phoneCap?: { at: number; phones: number } };

/** What `build.release` and `build.unsigned_ipa` may use of the monthly allowance. */
export type DeviceBuildGrant = { refusal: Response } | { refusal: null; maxSeconds: number; free: boolean };

/** A start is counted again this many times while the account's phones change under it. */
const CLAIM_ATTEMPTS = 3;

/** The chat a build runs for (`CloudPhoneCallRequest.chatId`), or null. */
const buildChatOf = (body: Record<string, unknown>): string | null =>
  typeof body.chatId === "string" && CLOUD_PHONE_CHAT_ID_PATTERN.test(body.chatId) ? body.chatId : null;

/** Said when the account's one build is taken. */
export const buildRunning = (): Response => fail("build_running", "A DAEX Cloud build is already running. Wait for it to finish, then try again.", 409);

/**
 * `POST /cloud/phone/call` for a build action (`isRevylBuildAction`; a
 * release itself goes to `routeRevylRelease`): a build in the account's
 * Revyl workspace, whether or not a phone is up. `phoneId` is the account's
 * live Revyl phone, or null. `mayBuild` answers why a build may not run here,
 * or null: `phones.ts` holds it to what a phone start is held to, and to a
 * route whose first stop is Revyl. It holds every action that makes or reads
 * the account's builds by its own choice (`build.upload_url`, `build.start`,
 * `build.app_*`). Uploads for install links and signed releases use
 * `mayUploadDeviceBuild` independently of phone routing. Following a build
 * it started (`build.status`, `build.logs`) or stopping it (`build.cancel`)
 * needs only the workspace.
 */
export async function routeRevylBuild(
  env: CloudEnv,
  userId: string,
  body: Record<string, unknown>,
  now: number,
  { phoneId, slot, mayBuild, mayUploadDeviceBuild, onEnded, onUnused }: {
    phoneId: string | null;
    slot: string;
    /** `again`: the account changed since the last answer, so its limits are counted once more. */
    mayBuild: (again?: boolean) => Promise<SimulatorBuildGrant>;
    mayUploadDeviceBuild: (kind: "release" | "unsigned_ipa") => Promise<Response | null>;
    onEnded: (end: RevylBuildEnd, job: string) => Promise<void>;
    /** Nothing ran (Revyl refused the start, or answered with an earlier build): the time its claim held from the phones is free again. */
    onUnused?: () => Promise<void>;
  },
): Promise<Response> {
  const { action, args, query } = callParts(body);
  const job = stringArg(args.job);
  if (action === "build.status" || action === "build.logs") {
    if (!job || !UUID.test(job)) return fail("bad_request", "job is the build's id.", 400);
    const workspace = await knownWorkspace(env, userId);
    if (!workspace) return fail("build_not_found", "That build isn't one of this account's.", 404);
    const answer = await workspaceJson(env, workspace, "GET", `/apps/remote/${encodeURIComponent(job)}/${action === "build.status" ? "status" : "logs"}`, { query });
    // A finished build (whichever way) frees the account for the next one: only its own claim.
    const row = action === "build.status" ? await unsettledBuildOf(env, userId, job) : null;
    if (row?.ended_at != null) {
      if (answer.status === 200 && buildEnded(answer)) await recordBuild(env, workspace, row, answer.body, now);
    } else if (row && buildEnded(answer)) {
      const ended = await endBuild(env, workspace, row, answer, now);
      if (ended) await onEnded(ended, job);
    } else if (row && answer.status === 200) {
      // Its meter must never fail the read: the minute tick meters it all the same.
      await meterRunningBuild(env, row, answer.body, now).catch((error: unknown) => {
        reportCloudFailure("cloud.phone_build_meter_failed", { userId, message: error instanceof Error ? error.message : "unknown" }, "cloud-builds");
      });
    }
    return json(answer.body ?? {}, answer.status);
  }
  if (action === "build.cancel") {
    if (!job || !UUID.test(job)) return fail("bad_request", "job is the build's id.", 400);
    const workspace = await knownWorkspace(env, userId);
    const row = workspace ? await openBuildOf(env, userId, job) : null;
    // A stop ends the simulator build it waits for. A release or an install link's build is never its to end.
    if (!workspace || row?.kind !== "simulator") return json({ cancelled: false });
    const status = await cancelBuild(env, workspace, row, now, onEnded);
    if (status >= 500 || status === 429) return fail("phone_unavailable", "The build couldn't be stopped right now. Try again in a moment.", 502);
    return json({ cancelled: status < 300 });
  }
  if (action !== "build.upload_url" && action !== "build.start" && !APP_ACTIONS.has(action)) return fail("bad_request", `${action || "That"} isn't a cloud iPhone action.`, 400);
  const size = Number(args.file_size);
  if ((action === "build.upload_url" || (action === "build.start" && args.file_size !== undefined))
    && (!Number.isInteger(size) || size <= 0 || size > 2 * 1024 ** 3)) {
    return fail("bad_request", "file_size is the archive's size in bytes, up to 2 GB.", 400);
  }
  if (action !== "build.start") {
    const deviceUpload = action === "build.upload_url" && (args.release === true || args.unsigned_ipa === true);
    const refusal = deviceUpload ? await mayUploadDeviceBuild(args.release === true ? "release" : "unsigned_ipa") : (await mayBuild()).refusal;
    if (refusal) return refusal;
    const place = await revylBuildWorkspace(env, userId, now);
    if (place instanceof Response) return place;
    const { workspace, app } = place;
    if (APP_ACTIONS.has(action)) return routeAppUpload(env, workspace, app, action, args, now);
    const answer = await workspaceJson(env, workspace, "POST", "/apps/remote/upload-url", { body: { app_id: app, file_size: size, filename: "source.tar.gz" } });
    reportRevylFailure("upload", "source_upload", answer.status);
    return json(answer.body ?? {}, answer.status);
  }
  // Validate the source against this workspace before free-plan settlement or the network start counter.
  // A valid source already belongs to an app established by the upload step.
  const workspace = await knownWorkspace(env, userId);
  const app = workspace?.app_id;
  if (!workspace || !app) return fail("bad_request", "source_key is the key build.upload_url answered.", 400);
  const build = await parseSourceBuild(env, app, args);
  if (build instanceof Response) return build;
  // Read before the claim: a failed read then leaves no claim behind.
  const configuration = configurationOf(build);
  const identity = await buildCacheIdentity(build, configuration, args);
  const recipe = revylRecipe(app, { ...build, configuration }, await shellOf(env, userId, build, identity, now));
  let claim: string | null = null;
  let maxSeconds = REVYL_BUILD_MAX_SECONDS;
  for (let attempt = 0; attempt < CLAIM_ATTEMPTS && !claim; attempt += 1) {
    const allowed = await mayBuild(attempt > 0);
    if (allowed.refusal) return allowed.refusal;
    maxSeconds = allowed.maxSeconds;
    const claimed = await claimBuild(env, workspace, {
      kind: "simulator",
      reservedSeconds: maxSeconds,
      free: allowed.free,
      credits: { rateMilli: allowed.rateMilli, allowanceGen: allowed.allowanceGen, phoneStopAt: allowed.phoneStopAt, phoneCap: allowed.phoneCap },
      phoneId,
      slot,
      chatId: buildChatOf(body),
    }, now, onEnded);
    if (claimed === "running") return buildRunning();
    if (claimed !== "stale") claim = claimed.id;
  }
  if (!claim) return fail("phone_starting", "Your DAEX Cloud iPhone is changing right now. Try again in a moment.", 409);
  if (identity) await holdIdentity(env, claim, recordedIdentity(build, identity));
  const started = await startOnRunner(env, workspace, claim, recipe, build.sourceKey, {
    clean: build.clean,
    timeoutSeconds: maxSeconds,
  });
  if (started.refused) await unclaimBuild(env, claim);
  if (started.refused || started.reused) await onUnused?.();
  const { answer } = started;
  logCloud("cloud.phone_revyl_build", { userId, status: answer.status, withPhone: phoneId != null, image: build.image, expo: build.expo, devClient: build.devClient });
  // `ade_build_id`: the build where a phone's id is asked for (its chat's ad card), while no phone is up.
  return json(answer.status < 300 ? { ...(answer.body ?? {}), ade_build_id: buildPhoneId(claim) } : answer.body ?? {}, answer.status);
}

/** The Release shell a build may use and leaves behind (`revylRecipe`). A clean build uses none, and no cache keeps its own. */
async function shellOf(env: CloudEnv, userId: string, build: BuildChoices, identity: BuildCacheIdentity | null, now: number): Promise<{ identity: string; native: string; ready: boolean } | null> {
  if (build.clean || !build.expo || !identity?.native || identity.configuration !== "Release") return null;
  return { identity: identity.cacheKey, native: identity.native, ready: await hasReleaseShell(env, userId, identity, now) };
}

/** A clean Release build leaves no shell, so it is on record by its source alone. */
const recordedIdentity = (build: BuildChoices, identity: BuildCacheIdentity): BuildCacheIdentity =>
  build.clean && identity.configuration === "Release" ? { ...identity, native: null } : identity;

/** An app's content digest from the brain (`appDigest`): sha-256, hex. */
const APP_DIGEST = /^[0-9a-f]{64}$/;

/**
 * A Simulator `.app` built elsewhere (`daex apple install --app`), registered
 * as a build of the workspace's app with no runner: a runner only to hand the
 * app back took minutes (170 s for Expo Go's 442 MB) for one `ls`. Its
 * version is named by the app's contents (`ade-app-<digest>`), so the same
 * app (Expo Go of one SDK, say) is found again (`build.app_version`) and
 * installs with no upload at all, from any of the account's machines.
 * - `build.app_version { digest }`: `{ version_id }` of that app, or null.
 * - `build.app_upload { digest, file_size, archive: "zip" }`: Revyl's staging upload for
 *   the app's `.zip` (Revyl registers only a `.zip` with `<Name>.app/` at its
 *   top), as Revyl's own CLI asks for one (`source=cli_upload`): up to
 *   `APP_MULTIPART_BYTES`, one session (`upload_id`, a presigned `upload_url`
 *   to PUT it to, its `content_type`); past it, a multipart one (`upload_id`,
 *   `part_size`, `parts` of `{ part_number, upload_url }`, `complete_url`,
 *   `abort_url`), whose parts the brain PUTs and then completes.
 * - `build.app_register { digest, upload_id }`: the build made from it,
 *   `{ version_id, bundle_id }`.
 * Revyl's answers pass through; a brain whose fast path fails (an older
 * Revyl, a refused upload) hands the app back through a runner as before.
 * No runner, so no claim (`cloud_phone_builds`) and no credits; still held
 * to a build's checks (`mayBuild`).
 */
/**
 * Past this size an app goes up in parts, as Revyl's CLI sends one
 * (`multipartUploadThresholdBytes` in RevylAI/revyl-cli
 * `internal/api/client.go`): Expo Go's `.zip` is about 160 MB.
 */
export const APP_MULTIPART_BYTES = 64 * 1024 * 1024;
/** What Revyl's CLI names its uploads (`source`), on the session and on the build made from it. */
const APP_UPLOAD_SOURCE = "cli_upload";

/** A UTC day as `YYYY-MM-DD` (`cloud_phone_app_uploads.day`). */
const utcDay = (at: number): string => new Date(at).toISOString().slice(0, 10);

/**
 * Claims an upload session for this app today, in one batch (the account's
 * days before yesterday go in it too: yesterday's stay, so an upload that
 * crossed midnight still registers): a new app takes one of the day's
 * `APP_UPLOADS_PER_DAY`, the same app again (a retry, another machine) takes
 * one of its `APP_UPLOAD_SESSIONS_PER_APP`. False when neither is left.
 */
async function claimAppUpload(env: Pick<CloudEnv, "DB">, userId: string, digest: string, now: number): Promise<boolean> {
  const day = utcDay(now);
  const [, claimed] = await env.DB.batch([
    env.DB.prepare("delete from cloud_phone_app_uploads where user_id = ? and day < ?").bind(userId, utcDay(now - 24 * 60 * 60_000)),
    env.DB.prepare(`insert into cloud_phone_app_uploads (user_id, day, digest, sessions)
      select ?, ?, ?, 1 where (select count(*) from cloud_phone_app_uploads where user_id = ? and day = ?) < ?
        or exists (select 1 from cloud_phone_app_uploads where user_id = ? and day = ? and digest = ?)
      on conflict (user_id, day, digest) do update set sessions = sessions + 1 where sessions < ?`)
      .bind(userId, day, digest, userId, day, APP_UPLOADS_PER_DAY, userId, day, digest, APP_UPLOAD_SESSIONS_PER_APP),
  ]);
  return Number(claimed?.meta?.changes ?? 0) > 0;
}

async function routeAppUpload(env: CloudEnv, workspace: WorkspaceRow, app: string, action: string, args: Record<string, unknown>, now: number): Promise<Response> {
  const digest = stringArg(args.digest);
  if (!digest || !APP_DIGEST.test(digest)) return fail("bad_request", "digest is the app's sha-256.", 400);
  const version = `ade-app-${digest.slice(0, 40)}`;
  // An upstream refusal goes back as it came (the brain then hands the app back through a runner): logged, so a
  // registration that keeps failing shows.
  const passed = (answer: { status: number; body: Record<string, unknown> | null }): Response => {
    if (answer.status >= 300) {
      const { code, message } = revylErrorOf(answer);
      logCloud("cloud.phone_revyl_app_upstream_failed", { action, status: answer.status, code, detail: message.slice(0, 300) });
      reportRevylFailure("upload", action === "build.app_version" ? "app_version" : action === "build.app_upload" ? "app_upload" : "app_register", answer.status);
    }
    return json(answer.body ?? {}, answer.status);
  };
  if (action === "build.app_version") {
    const found = await workspaceJson(env, workspace, "GET", `/apps/${encodeURIComponent(app)}/builds`, { query: { exact_version: version, include_jobs: "false", page_size: "1" } });
    if (found.status !== 200) return passed(found);
    const items = Array.isArray(found.body?.items) ? (found.body.items as Array<Record<string, unknown>>) : [];
    const hit = items.find((item) => item?.version === version && typeof item.id === "string" && UUID.test(item.id));
    return json({ version_id: hit ? hit.id : null });
  }
  if (action === "build.app_upload") {
    const size = Number(args.file_size);
    if (!Number.isInteger(size) || size <= 0 || size > 2 * 1024 ** 3) return fail("bad_request", "file_size is the archive's size in bytes, up to 2 GB.", 400);
    const day = utcDay(now);
    if (!(await claimAppUpload(env, workspace.user_id, digest, now))) {
      logCloud("cloud.phone_revyl_app_upload_limited", { userId: workspace.user_id });
      return fail("app_upload_limit", `This account has sent the cloud iPhone its daily limit of new apps (${APP_UPLOADS_PER_DAY} a day, each up to ${APP_UPLOAD_SESSIONS_PER_APP} tries). An app sent before still installs at once; try again tomorrow (UTC).`, 429);
    }
    // Only a brain that sends the `.zip` says so (`archive: "zip"`); an older one's `.tar.gz` keeps its single session
    // (Revyl refuses to register it, and that brain hands the app back through a runner), never a multipart one it can't read.
    const zip = args.archive === "zip";
    const undoAppUploadSession = async (): Promise<void> => {
      try {
        await env.DB.batch([
          env.DB.prepare("delete from cloud_phone_app_uploads where user_id = ? and day = ? and digest = ? and sessions <= 1 and upload_id is null")
            .bind(workspace.user_id, day, digest),
          env.DB.prepare("update cloud_phone_app_uploads set sessions = max(0, sessions - 1) where user_id = ? and day = ? and digest = ? and sessions > 1")
            .bind(workspace.user_id, day, digest),
        ]);
      } catch {
        reportCloudFailure("cloud.phone_revyl_app_upload_rollback_failed", { userId: workspace.user_id, action: "build.app_upload" });
      }
    };
    let answer: { status: number; body: Record<string, unknown> | null };
    try {
      answer = zip && size > APP_MULTIPART_BYTES
        ? await workspaceJson(env, workspace, "POST", `/apps/${encodeURIComponent(app)}/builds/multipart-upload/start`, { query: { source: APP_UPLOAD_SOURCE }, body: { version, file_name: "app.zip", file_size: size } })
        : await workspaceJson(env, workspace, "POST", `/apps/${encodeURIComponent(app)}/builds/upload-session`, { query: { source: APP_UPLOAD_SOURCE }, body: { version, file_name: zip ? "app.zip" : "app.tar.gz" } });
    } catch (error) {
      await undoAppUploadSession();
      throw error;
    }
    // The session is this app's: only it registers, under this digest.
    const session = answer.body?.upload_id;
    if (answer.status < 300 && typeof session === "string" && UUID.test(session)) {
      await env.DB.prepare("update cloud_phone_app_uploads set upload_id = ? where user_id = ? and day = ? and digest = ?").bind(session, workspace.user_id, day, digest).run();
    } else {
      if (answer.status >= 500 || answer.status < 300) await undoAppUploadSession();
      if (answer.status < 300) reportRevylFailure("upload", "app_upload", "invalid_response");
    }
    return passed(answer);
  }
  if (action !== "build.app_register") return fail("bad_request", `${action} isn't a cloud iPhone action.`, 400);
  const upload = stringArg(args.upload_id);
  if (!upload || !UUID.test(upload)) return fail("bad_request", "upload_id is the id build.app_upload answered.", 400);
  // Atomically claim the session `build.app_upload` gave this app with a per-registration
  // marker (not a UUID, so no replay can match it) so overlapping uploads/registrations for
  // the same digest can never overwrite each other's slot on transient restore.
  const claimToken = `reg:${crypto.randomUUID()}`;
  const consumed = await env.DB.prepare(
    "update cloud_phone_app_uploads set upload_id = ? where user_id = ? and digest = ? and upload_id = ? returning day",
  ).bind(claimToken, workspace.user_id, digest, upload).first<{ day: string }>();
  if (!consumed) return fail("bad_request", "upload_id is the id build.app_upload answered for this app.", 400);
  const restoreUploadId = async (): Promise<void> => {
    try {
      await env.DB.prepare(
        "update cloud_phone_app_uploads set upload_id = ? where user_id = ? and day = ? and digest = ? and upload_id = ?",
      ).bind(upload, workspace.user_id, consumed.day, digest, claimToken).run();
    } catch {
      reportCloudFailure("cloud.phone_revyl_app_upload_rollback_failed", { userId: workspace.user_id, action: "build.app_register" });
    }
  };
  const clearClaimToken = async (): Promise<void> => {
    try {
      await env.DB.prepare(
        "update cloud_phone_app_uploads set upload_id = null where user_id = ? and day = ? and digest = ? and upload_id = ?",
      ).bind(workspace.user_id, consumed.day, digest, claimToken).run();
    } catch {
      reportCloudFailure("cloud.phone_revyl_app_upload_rollback_failed", { userId: workspace.user_id, action: "build.app_register_clear" });
    }
  };
  let created: { status: number; body: Record<string, unknown> | null };
  try {
    created = await workspaceJson(env, workspace, "POST", `/apps/${encodeURIComponent(app)}/builds`, {
      body: { upload_id: upload, version, metadata: { source: APP_UPLOAD_SOURCE, platform: "ios" } },
      timeoutMs: SLOW_REQUEST_TIMEOUT_MS,
    });
  } catch (error) {
    // Restore upload_id on transient network/timeout failure only while this registration still owns the slot.
    await restoreUploadId();
    throw error;
  }
  if (created.status >= 500 || created.status === 429) await restoreUploadId();
  else await clearClaimToken();
  if (created.status >= 300) return passed(created);
  const id = created.body?.id;
  if (typeof id !== "string" || !UUID.test(id)) {
    reportRevylFailure("upload", "app_register", "invalid_response");
    return fail("phone_unavailable", "The app was uploaded but no build was made from it.", 502);
  }
  return json({ version_id: id, bundle_id: typeof created.body?.package_name === "string" ? created.body.package_name : null });
}
