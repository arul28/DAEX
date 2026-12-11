/**
 * Builds on Revyl's runners for an ADE account (`phoneRevyl.ts` has the
 * phone). A build belongs to the account, not to a phone: it runs with or
 * without one up, one at a time per account (`cloud_phone_builds`), on the
 * Xcode image ADE picks, with the project's dependency caches.
 */

import { CLOUD_PHONE_NATIVE_LOCKFILES, CLOUD_PHONE_NODE_LOCKFILES, CLOUD_PHONE_RUNNER_BUILD_MAX_SECONDS } from "./contract";
import { fail, json } from "./http";
import { SLOW_REQUEST_TIMEOUT_MS, UUID, callParts, knownWorkspace, revylErrorOf, sha256Hex, stringArg, workspaceApp, workspaceJson, workspaceOf, type WorkspaceRow } from "./phoneRevylWorkspace";
import { logCloud, type CloudEnv } from "./store";

/**
 * A build runs at most this long on Revyl's runners (they bill by the
 * second): it is also the most one build counts in the paid plan's Revyl
 * limit (`revylSpentMicros`), however long its claim stays open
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

/** The Xcode and iOS SDK an image builds with (its name says; each image's SDK matches its Xcode). */
export function revylToolchainOf(image: string): { xcode: string; sdk: string } {
  const version = /xcode-(\d+(?:\.\d+)*)$/.exec(image)?.[1] ?? "?";
  return { xcode: version, sdk: `iOS ${version}` };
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
const WORKSPACE_BUILD_ACTIONS = new Set(["build.upload_url", "build.start", "build.release", "build.status", "build.logs", ...APP_ACTIONS]);
/** A build action that runs in the account's workspace, whether or not a phone is up. */
export const isRevylBuildAction = (action: unknown): boolean => typeof action === "string" && WORKSPACE_BUILD_ACTIONS.has(action);
/** Revyl's words for a build that finished, whichever way (`build.status`'s `status`). */
const BUILD_ENDED = new Set(["success", "succeeded", "completed", "failed", "error", "cancelled", "canceled", "timeout"]);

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
const shellQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;

/** How long the runner may spend fetching Apple's Metal Toolchain (about 870 MB for Xcode 27.2) inside the build's own limit. */
const METAL_DOWNLOAD_SECONDS = 420;

/** What one build is: chosen by the brain's arguments only, never a command it sends. */
type RevylBuildInput = {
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

/** CocoaPods, unless its cached `Pods` match the Podfile.lock (`buildCaches`): otherwise (none, or a changed lockfile) they are installed. */
const PODS = "if [ -f Podfile ] && command -v pod >/dev/null 2>&1 && { [ ! -d Pods ] || ! cmp -s Podfile.lock Pods/Manifest.lock; }; then pod install; fi";
/** The workspace and the project at the top of the current folder (a project's own inner workspace is never one). */
const FIND_WS = "WS=$(find . -maxdepth 1 -name '*.xcworkspace' ! -name 'project.xcworkspace' | head -n 1)";
const FIND_PJ = "PJ=$(find . -maxdepth 1 -name '*.xcodeproj' | head -n 1)";
/** `PODS` for a folder found with no workspace yet: CocoaPods makes one, which is then the build's. */
const PODS_THEN_FIND_WS = `if [ -f Podfile ] && command -v pod >/dev/null 2>&1 && { [ ! -d Pods ] || [ -z "$WS" ] || ! cmp -s Podfile.lock Pods/Manifest.lock; }; then pod install; ${FIND_WS}; fi`;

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
function expoSteps(): string[] {
  const lockfiles = NODE_LOCKFILES.join(" ");
  return [
    "export CI=1",
    "APP=$(pwd)",
    "LOCKDIR=$APP",
    "LOCK=",
    // The nearest lockfile, from the app's folder up to the upload's top: a workspace's app installs from its root.
    "D=$APP",
    `while [ -z "$LOCK" ]; do for f in ${lockfiles}; do if [ -f "$D/$f" ]; then LOCK=$f; LOCKDIR=$D; break; fi; done; if [ "$D" = "$ROOT" ] || [ "$D" = / ]; then break; fi; D=$(dirname "$D"); done`,
    'cd "$LOCKDIR"',
    'case "$LOCK" in bun.lock|bun.lockb) PM=bun ;; pnpm-lock.yaml) PM=pnpm ;; yarn.lock) PM=yarn ;; package-lock.json|npm-shrinkwrap.json) PM=npm ;; *) PM=npm-install ;; esac',
    // A package manager the image lacks (bun, pnpm, yarn; corepack left Node in 25) runs through npx instead.
    'ade_run() { if command -v "$1" >/dev/null 2>&1; then "$@"; else echo "DAEX: $1 is not on the build image; running it with npx."; npx -y "$@"; fi; }',
    'ade_install() { case "$PM" in bun) ade_run bun install --frozen-lockfile ;; pnpm) ade_run pnpm install --frozen-lockfile ;; yarn) if [ -f .yarnrc.yml ]; then ade_run corepack yarn install --immutable; else ade_run yarn install --frozen-lockfile; fi ;; npm) npm ci ;; *) npm install ;; esac; }',
    'case "$PM" in npm|npm-install) NPM_MAJOR=$(npm --version 2>/dev/null | cut -d. -f1) ;; *) NPM_MAJOR= ;; esac',
    'case "$NPM_MAJOR" in ""|[0-9]|1[01]) ;; *) if ! grep -qs \'"allowScripts"\' "$APP/package.json" "$LOCKDIR/package.json"; then echo "DAEX: npm $NPM_MAJOR runs no dependency install scripts unless package.json allows them. If a native package fails below, run npm approve-scripts <package> in the project and commit package.json."; fi ;; esac',
    // Cached packages matching the lockfile still run the install, fast from the cache: it runs the app's own
    // install scripts (a postinstall that writes source the upload leaves out) and links a workspace's packages.
    // npm's is `npm install` then: `npm ci` would delete the cached node_modules first.
    'if [ -n "$LOCK" ] && [ -d node_modules ] && [ -d "$APP/node_modules" ] && cmp -s "$LOCK" node_modules/.ade-lockfile; then echo "DAEX: packages from the cache match $LOCK; checking them ($PM)."; case "$PM" in npm|npm-install) npm install --no-audit --no-fund ;; *) ade_install ;; esac; else echo "DAEX: installing packages ($PM)."; ade_install; if [ -n "$LOCK" ] && [ -d node_modules ]; then cp "$LOCK" node_modules/.ade-lockfile; fi; fi',
    'cd "$APP"',
    'EXPO=./node_modules/.bin/expo',
    'if [ ! -x "$EXPO" ]; then EXPO="$LOCKDIR/node_modules/.bin/expo"; fi',
    "if [ -z \"$(find ios -maxdepth 1 -name '*.xcodeproj' 2>/dev/null | head -n 1)\" ]; then",
    '  echo "DAEX: the upload has no iOS project; generating it (expo prebuild)."',
    '  if [ -d ios/Pods ]; then rm -rf "$ROOT/.ade-pods"; mv ios/Pods "$ROOT/.ade-pods"; fi',
    '  if [ -x "$EXPO" ]; then "$EXPO" prebuild --platform ios --no-install; else npx expo prebuild --platform ios --no-install; fi',
    '  if [ -d "$ROOT/.ade-pods" ]; then rm -rf ios/Pods; mv "$ROOT/.ade-pods" ios/Pods; fi',
    "fi",
    // Sourced by Xcode's script phases: quoted, so a path with a space stays one.
    "printf \"export NODE_BINARY='%s'\\n\" \"$(command -v node)\" > ios/.xcode.env.local",
    "cd ios",
    // Expo's Podfile runs node itself: CocoaPods is required here, never skipped.
    // Cached Pods matching the lockfile skip it only where the workspace it writes is here too.
    "if [ ! -d Pods ] || ! cmp -s Podfile.lock Pods/Manifest.lock || [ -z \"$(find . -maxdepth 1 -name '*.xcworkspace' | head -n 1)\" ]; then pod install; fi",
    FIND_WS,
    FIND_PJ,
  ];
}

/**
 * A build's steps up to its scheme, from the upload's top: the folder `sub`
 * names, the workspace or project (`xcodeFindSteps`, or an Expo app's own
 * after `expoSteps`), `"$@"` set to it, and `SCHEME` (the first, unless
 * named; an Expo app's is its workspace's name). `ROOT` is the upload's top.
 */
function projectSteps(input: Pick<RevylBuildInput, "sub" | "scheme" | "expo">): string[] {
  // A `path` that names the project or workspace itself builds that one, from its folder.
  const { folder, named } = buildFolderOf(input.sub);
  const find = input.expo ? expoSteps() : xcodeFindSteps(named);
  // An Expo workspace lists every pod's scheme too: its app's scheme is the workspace's own name.
  const defaultScheme = input.expo
    ? "if [ -z \"$SCHEME\" ]; then if [ -n \"$WS\" ]; then SCHEME=$(basename \"$WS\" .xcworkspace); else SCHEME=$(basename \"$PJ\" .xcodeproj); fi; fi"
    : "if [ -z \"$SCHEME\" ]; then SCHEME=$(xcodebuild \"$@\" -list 2>/dev/null | awk '/Schemes:/{f=1;next} f&&NF{sub(/^ +/,\"\");print;exit}'); fi";
  return [
    `cd ${shellQuote(folder)}`,
    ...find,
    "if [ -n \"$WS\" ]; then set -- -workspace \"$WS\"; elif [ -n \"$PJ\" ]; then set -- -project \"$PJ\"; else echo 'No Xcode workspace or project found to build. Pass --path <folder>: the folder inside the project with the .xcodeproj or .xcworkspace.' >&2; exit 65; fi",
    `SCHEME=${shellQuote(input.scheme ?? "")}`,
    defaultScheme,
    "if [ -z \"$SCHEME\" ]; then echo 'No scheme found to build.' >&2; exit 65; fi",
  ];
}

/** A build step's start: strict, with the UTF-8 locale CocoaPods needs (Ruby's encoding error, else), from the upload's top (`ROOT`). */
const SCRIPT_START = ["set -eu", "if [ -z \"${LANG:-}\" ]; then export LANG=en_US.UTF-8; fi", "ROOT=$(pwd)"];

/**
 * Runs `ade_xcodebuild` (defined before these, writing its exit code to
 * `$CODE_FILE`) with its output passed on a line at a time and kept in
 * `$LOG`; Xcode 26 and later ship the Metal compiler as a separate download,
 * so a run that failed for want of it fetches it, time-bound, and runs once
 * more. Leaves `CODE` set (0 when it worked) and exits on a failure.
 */
function xcodebuildWithMetalSteps(again: string): string[] {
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
    "if [ \"$CODE\" != 0 ]; then exit \"$CODE\"; fi",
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
function buildCommand(input: Pick<RevylBuildInput, "sub" | "scheme" | "configuration" | "clean" | "expo">): string {
  return [
    ...SCRIPT_START,
    ...projectSteps(input),
    "echo \"DAEX: building $SCHEME (" + input.configuration + ")\"",
    "mkdir -p \"$ROOT/build\"",
    "LOG=\"$ROOT/build/ade-xcodebuild.log\"",
    "CODE_FILE=\"$ROOT/build/ade-xcodebuild.code\"",
    // `clean` is its own word, empty when unasked: the runner's shell is zsh, which never splits one variable into two
    // words (`ACTION="clean build"` reached xcodebuild as one unknown action), and drops an empty unquoted one.
    `CLEAN=${input.clean ? "clean" : ""}`,
    // The log is kept to tell why it failed; the exit code goes through a file because a pipe answers tee's.
    `ade_xcodebuild() { if xcodebuild "$@" -scheme "$SCHEME" -configuration ${input.configuration} -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' -derivedDataPath "$ROOT/build" ARCHS=arm64 CODE_SIGN_IDENTITY=- CODE_SIGNING_ALLOWED=YES $CLEAN build; then echo 0 > "$CODE_FILE"; else echo $? > "$CODE_FILE"; fi; }`,
    ...xcodebuildWithMetalSteps("building"),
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
 * lockfile, and keeps `ios/Pods` by `ios/Podfile.lock`, which `pod install`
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

function buildCaches(input: Pick<RevylBuildInput, "sub" | "cacheKey" | "lockfiles" | "expo">): BuildCache[] {
  const { folder } = buildFolderOf(input.sub);
  const inFolder = (file: string): boolean => folder === "." || file.startsWith(`${folder}/`);
  const resolved = input.lockfiles.filter((file) => /(^|\/)Package\.resolved$/.test(file) && inFolder(file));
  const caches: BuildCache[] = [
    { key: `spm-${input.cacheKey}`, paths: ["build/SourcePackages"], ...(resolved.length ? { hash: resolved } : {}) },
  ];
  if (input.expo) {
    // The lockfile the build installs by (`expoSteps`): the nearest, from the app's folder up to the upload's top.
    const lock = foldersUp(folder).flatMap((dir) => NODE_LOCKFILES.map((file) => ({ dir, file: inFolderPath(dir, file) }))).find(({ file }) => input.lockfiles.includes(file));
    const modules = [...new Set([inFolderPath(folder, "node_modules"), ...(lock ? [inFolderPath(lock.dir, "node_modules")] : [])])];
    caches.push(
      { key: `node-${input.cacheKey}`, paths: modules, ...(lock ? { hash: [lock.file] } : {}) },
      { key: `pods-${input.cacheKey}`, paths: [inFolderPath(folder, "ios/Pods")], hash: [inFolderPath(folder, "ios/Podfile.lock")] },
    );
    return caches;
  }
  const podfileLock = inFolderPath(folder, "Podfile.lock");
  if (input.lockfiles.includes(podfileLock)) caches.push({ key: `pods-${input.cacheKey}`, paths: [inFolderPath(folder, "Pods")], hash: [podfileLock] });
  return caches;
}

/**
 * The recipe Revyl builds (`POST /apps/remote`): ADE's own step on the image
 * it picked, with its path caches. One step, whatever the project: a later
 * kind of build (a signed release) is another `build_steps` entry and
 * artifact here, never a command from the brain.
 */
function revylRecipe(app: string, input: RevylBuildInput): Record<string, unknown> {
  return {
    app_id: app,
    artifacts: [{ name: "app", path: input.prebuilt ? "*.app" : `build/Build/Products/${input.configuration}-iphonesimulator/*.app`, type: "app" }],
    build_steps: [input.prebuilt
      ? { name: "Hand back the app", command: "set -eu\nls -d ./*.app", type: "run" }
      : { name: "Build the app", command: buildCommand(input), type: "run" }],
    framework: "ios",
    platform: "ios",
    profile: "ade",
    image: input.image,
    ...(input.prebuilt ? {} : { caches: buildCaches(input) }),
  };
}

/* ---- A signed release: archived, signed and sent to App Store Connect (`build.release`) ---- */

/** What one release is, on top of a build's choices: chosen by the brain's arguments only, never a command it sends. */
type RevylReleaseInput = Pick<RevylBuildInput, "sub" | "scheme" | "configuration" | "clean" | "expo" | "image" | "cacheKey" | "lockfiles"> & {
  /** CFBundleVersion this upload carries (`RELEASE_BUILD_NUMBER`). */
  buildNumber: string;
  /** The Apple team that signs it, else the app target's own (`DEVELOPMENT_TEAM`). */
  team: string | null;
  /** The bundle id the app target must have, when the brain named one: a check, never a rename. */
  bundleId: string | null;
  /** The build secret that holds the App Store Connect key (`releaseSecretValue`): its name only. */
  secret: string;
};

/** A CFBundleVersion: up to three dot-separated whole numbers. */
const RELEASE_BUILD_NUMBER = /^\d{1,10}(?:\.\d{1,6}){0,2}$/;
/** An Apple team id. */
const APPLE_TEAM = /^[A-Z0-9]{10}$/;
/** A bundle id. */
const BUNDLE_ID = /^[A-Za-z0-9.-]{1,155}$/;
/** A release's build secrets all start so, with the claim's id after it (`releaseSecretName`): only ADE's own are ever swept. */
const RELEASE_SECRET_PREFIX = "ADE_REL_";
const releaseSecretName = (claim: string): string => `${RELEASE_SECRET_PREFIX}${claim.replace(/-/g, "").toUpperCase()}`;

/** A release's build number when the brain names none: the UTC minute as `yymmddHHMM`, so each new release is higher than the last. */
function releaseBuildNumberAt(now: number): string {
  const at = new Date(now).toISOString();
  return `${at.slice(2, 4)}${at.slice(5, 7)}${at.slice(8, 10)}${at.slice(11, 13)}${at.slice(14, 16)}`;
}

/**
 * The ExportOptions.plist a release exports with (`%s`: the team): App Store
 * Connect, signed automatically, sent there by Xcode itself (`destination:
 * upload`), with the build number the archive has.
 */
const RELEASE_EXPORT_OPTIONS = "<?xml version=\"1.0\"?><plist version=\"1.0\"><dict><key>method</key><string>app-store-connect</string><key>destination</key><string>upload</string><key>signingStyle</key><string>automatic</string><key>teamID</key><string>%s</string><key>manageAppVersionAndBuildNumber</key><false/></dict></plist>";

/** Revyl's longest step command (`RecipeStep.command` in its API): a release over it (a very long `path`) is refused before it claims anything. */
const REVYL_STEP_COMMAND_MAX = 8192;

/**
 * The release step ADE runs on Revyl's runner, from the brain's choices only:
 * - The App Store Connect key comes in one build secret (`secret`: its key id,
 *   issuer id and `.p8` on three or more lines). It is read into a shell
 *   variable that is never exported and the secret's own variable is unset
 *   first, so no package's install script, pod or build phase run later sees
 *   it in its environment. The `.p8` goes to a file only for the archive and
 *   the export (mode 600, removed on exit, whichever way the step ends).
 * - The project is found and its packages installed as a build's are
 *   (`projectSteps`; an Expo app's iOS project generated when absent).
 * - The app target's settings say its Info.plist, bundle id and team: a
 *   literal CFBundleVersion there is set to the build number (Expo's
 *   prebuild writes one); `CURRENT_PROJECT_VERSION` covers a generated one.
 * - `xcodebuild archive` for a device, then `-exportArchive` with Xcode's
 *   automatic signing through the key (`-allowProvisioningUpdates`): Xcode
 *   makes or fetches the profiles and its cloud-managed distribution
 *   certificate, so no `.p12` or profile is ever asked for (an Admin key), and
 *   the export uploads the build to App Store Connect itself.
 * Every failure Apple's tools name (a build number used before, a key
 * without the rights to sign) ends with one line that says what to do.
 */
function releaseCommand(input: RevylReleaseInput): string {
  return [
    ...SCRIPT_START,
    `ADE_ASC="\${${input.secret}:-}"`,
    `unset ${input.secret}`,
    "if [ -z \"$ADE_ASC\" ]; then echo 'error: The App Store Connect key did not reach the build. Run the release again.' >&2; exit 78; fi",
    ...projectSteps(input),
    `BN=${shellQuote(input.buildNumber)}`,
    "OUT=\"$ROOT/build/release\"",
    "mkdir -p \"$OUT\"",
    // The app target's settings: the first block that builds an `.app` (a workspace lists its pods first).
    `xcodebuild "$@" -scheme "$SCHEME" -configuration ${input.configuration} -sdk iphoneos -showBuildSettings > "$OUT/settings" 2>/dev/null || true`,
    "ade_setting() { awk -v k=\"$1 = \" '/^Build settings for/ { if (w == \"app\") exit; w = \"\"; v = \"\" } { sub(/^ +/, \"\") } index($0, k) == 1 { v = substr($0, length(k) + 1) } /^WRAPPER_EXTENSION = / { w = $3 } END { if (w == \"app\") print v }' \"$OUT/settings\"; }",
    "APP_ID=$(ade_setting PRODUCT_BUNDLE_IDENTIFIER)",
    "INFO=$(ade_setting INFOPLIST_FILE)",
    "case \"$INFO\" in ''|/*) ;; *) INFO=\"$(ade_setting PROJECT_DIR)/$INFO\" ;; esac",
    `TEAM=${shellQuote(input.team ?? "")}`,
    "if [ -z \"$TEAM\" ]; then TEAM=$(ade_setting DEVELOPMENT_TEAM); fi",
    "case \"$TEAM\" in ''|*[!A-Z0-9]*) echo 'error: The app has no Apple team to sign with. Pass --team <team id>, or set it in the project (Expo: ios.appleTeamId in app.json).' >&2; exit 65 ;; esac",
    ...(input.bundleId
      ? [`if [ "$APP_ID" != ${shellQuote(input.bundleId)} ]; then echo "error: The app's bundle id is $APP_ID, not ${input.bundleId}." >&2; exit 65; fi`]
      : []),
    // A literal CFBundleVersion (Expo's prebuild writes one) takes the build number; `$(CURRENT_PROJECT_VERSION)` takes it below.
    "if [ -f \"$INFO\" ]; then V=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' \"$INFO\" 2>/dev/null || true); case \"$V\" in ''|*'$('*) ;; *) /usr/libexec/PlistBuddy -c \"Set :CFBundleVersion $BN\" \"$INFO\" ;; esac; fi",
    "echo \"DAEX: archiving $SCHEME ($APP_ID) build $BN, team $TEAM.\"",
    // The key goes to disk only now, after every install script above has run.
    "KEYDIR=$(mktemp -d)",
    "trap 'rm -rf \"$KEYDIR\"' EXIT",
    "KEY_ID=$(printf '%s\\n' \"$ADE_ASC\" | sed -n 1p)",
    "ISSUER=$(printf '%s\\n' \"$ADE_ASC\" | sed -n 2p)",
    "KEY=\"$KEYDIR/AuthKey_$KEY_ID.p8\"",
    "( umask 077; printf '%s\\n' \"$ADE_ASC\" | sed '1,2d' > \"$KEY\" )",
    "ADE_ASC=",
    // Xcode's automatic signing through the key: it makes or fetches the certificate and profiles it needs.
    "ade_auth() { xcodebuild \"$@\" -allowProvisioningUpdates -authenticationKeyPath \"$KEY\" -authenticationKeyID \"$KEY_ID\" -authenticationKeyIssuerID \"$ISSUER\"; }",
    "LOG=\"$OUT/archive.log\"",
    "CODE_FILE=\"$OUT/code\"",
    `CLEAN=${input.clean ? "clean" : ""}`,
    `ade_xcodebuild() { if ade_auth "$@" -scheme "$SCHEME" -configuration ${input.configuration} -destination generic/platform=iOS -archivePath "$OUT/App.xcarchive" -derivedDataPath "$ROOT/build" CODE_SIGN_STYLE=Automatic CODE_SIGN_IDENTITY='Apple Development' PROVISIONING_PROFILE_SPECIFIER= DEVELOPMENT_TEAM="$TEAM" CURRENT_PROJECT_VERSION="$BN" $CLEAN archive; then echo 0 > "$CODE_FILE"; else echo $? > "$CODE_FILE"; fi; }`,
    ...xcodebuildWithMetalSteps("archiving"),
    `printf '${RELEASE_EXPORT_OPTIONS}\\n' "$TEAM" > "$OUT/export.plist"`,
    "echo \"DAEX: signing build $BN and sending it to App Store Connect.\"",
    "if ade_auth -exportArchive -archivePath \"$OUT/App.xcarchive\" -exportOptionsPlist \"$OUT/export.plist\" -exportPath \"$OUT/export\" > \"$OUT/export.log\" 2>&1; then CODE=0; else CODE=$?; fi",
    "cat \"$OUT/export.log\"",
    "if [ \"$CODE\" != 0 ]; then",
    "  if grep -Eqi 'bundle version must be higher|already been uploaded|DUPLICATE|Redundant Binary' \"$OUT/export.log\"; then echo \"error: App Store Connect already has build $BN of this version. Run the release again with a higher --build-number.\" >&2;",
    "  elif grep -Eqi 'cloud signing|cloud-managed|not been given access|permission|FORBIDDEN' \"$OUT/export.log\"; then echo 'error: The App Store Connect key cannot sign for the App Store: connect an Admin key (daex integrations connect appstore).' >&2; fi",
    "  exit \"$CODE\"",
    "fi",
    "echo \"DAEX: uploaded build $BN of $APP_ID to App Store Connect. TestFlight shows it once Apple has processed it.\"",
  ].join("\n");
}

/**
 * The recipe Revyl runs for a release (`POST /apps/remote`): ADE's release
 * step, the build's dependency caches (packages and pods only, never a build
 * result), and the key's build secret by name (`secret_refs`). No artifact
 * goes back: the export sends the app to App Store Connect itself.
 */
function revylReleaseRecipe(app: string, input: RevylReleaseInput): Record<string, unknown> {
  return {
    app_id: app,
    build_steps: [{ name: "Sign the app and send it to App Store Connect", command: releaseCommand(input), type: "run" }],
    framework: "ios",
    platform: "ios",
    profile: "ade-release",
    image: input.image,
    caches: buildCaches(input),
    secret_refs: [input.secret],
  };
}

/** The account's App Store Connect key (`{ keyId, issuerId, privateKeyPem }` in the vault, written by `daex integrations connect appstore`). */
export type AppStoreConnectKey = { keyId: string; issuerId: string; privateKeyPem: string };

/** The key as one build secret's value: key id, issuer id, then the `.p8` (`releaseCommand` reads it back the same way). */
function releaseSecretValue(key: AppStoreConnectKey): string | null {
  const keyId = key.keyId.trim();
  const issuerId = key.issuerId.trim();
  const pem = key.privateKeyPem.trim();
  if (!/^[A-Z0-9]{6,20}$/.test(keyId) || !UUID.test(issuerId) || !/^-----BEGIN PRIVATE KEY-----\n[\s\S]+\n-----END PRIVATE KEY-----$/.test(pem) || pem.length > 4000) return null;
  return `${keyId}\n${issuerId}\n${pem}`;
}

/** A release's build secret is deleted (`DELETE /variables/org_launch_env/{id}`); a failure is logged and left for the next sweep. */
async function deleteReleaseSecret(env: CloudEnv, workspace: WorkspaceRow, secretId: string): Promise<boolean> {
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
async function dropEndedReleaseSecrets(env: CloudEnv, workspace: WorkspaceRow): Promise<void> {
  const rows = await env.DB.prepare("select id, secret_ref from cloud_phone_builds where user_id = ? and ended_at is not null and secret_ref is not null limit 20")
    .bind(workspace.user_id).all<{ id: string; secret_ref: string }>();
  for (const row of rows.results ?? []) {
    if (await deleteReleaseSecret(env, workspace, row.secret_ref)) {
      await env.DB.prepare("update cloud_phone_builds set secret_ref = null where id = ?").bind(row.id).run();
    }
  }
}

/**
 * Deletes every release secret left in the account's Revyl workspace (one a
 * start made and never recorded: the Worker stopped between the two). Run
 * when a release has just claimed the account's one build, so none of them
 * belongs to a build that still runs.
 */
async function sweepReleaseSecrets(env: CloudEnv, workspace: WorkspaceRow): Promise<void> {
  const listed = await workspaceJson(env, workspace, "GET", "/variables/org_launch_env");
  const items = listed.status === 200 && Array.isArray(listed.body?.result) ? (listed.body.result as Array<Record<string, unknown>>) : [];
  for (const item of items) {
    if (typeof item?.id === "string" && typeof item.key === "string" && item.key.startsWith(RELEASE_SECRET_PREFIX)) await deleteReleaseSecret(env, workspace, item.id);
  }
}


/* ---- Builds: the account's, with or without a phone (`cloud_phone_builds`) ---- */

/** What a finished build ran, in seconds: Revyl's own `duration_ms`, else since its claim; never past a build's longest. */
function buildSecondsOf(status: Record<string, unknown> | null, startedAt: number, now: number): number {
  const ms = Number(status?.duration_ms);
  return Math.min(REVYL_BUILD_MAX_SECONDS, Math.max(0, Math.ceil((Number.isFinite(ms) && ms > 0 ? ms : now - startedAt) / 1000)));
}

/** Revyl's answer for a build that ended, whichever way; a job Revyl no longer has (404) may have ended too (`endBuild` decides by its age). */
const buildEnded = (answer: { status: number; body: Record<string, unknown> | null }): boolean =>
  answer.status === 404 || (answer.status === 200 && BUILD_ENDED.has(String(answer.body?.status ?? "").toLowerCase()));

/** How a build ended (Revyl's word, `gone`), what it ran, and with a phone up or not: for the build's analytics. */
export type RevylBuildEnd = { outcome: string; seconds: number; withPhone: boolean; release: boolean };

/**
 * A build Revyl answers ended: its claim ends with what it ran (only that
 * job's, never a newer build's). Answers how it ended, or null when it didn't
 * end here (another read ended it, or Revyl's "no such build" on a claim
 * younger than `BUILD_GONE_AFTER_MS`).
 */
async function endBuild(env: CloudEnv, workspace: WorkspaceRow, job: string, answer: { status: number; body: Record<string, unknown> | null }, now: number): Promise<RevylBuildEnd | null> {
  const userId = workspace.user_id;
  const row = await env.DB.prepare("select id, started_at, phone_id, secret_ref from cloud_phone_builds where user_id = ? and job = ? and ended_at is null").bind(userId, job).first<{ id: string; started_at: number; phone_id: string | null; secret_ref: string | null }>();
  if (!row) return null;
  const gone = answer.status === 404;
  if (gone && now - row.started_at < BUILD_GONE_AFTER_MS) return null;
  const outcome = gone ? "gone" : String(answer.body?.status ?? "ended").toLowerCase().slice(0, 40);
  const seconds = buildSecondsOf(gone ? null : answer.body, row.started_at, now);
  const ended = await env.DB.prepare("update cloud_phone_builds set ended_at = ?, status = ?, seconds = ? where id = ? and ended_at is null")
    .bind(now, outcome, seconds, row.id).run();
  if ((ended.meta?.changes ?? 0) !== 1) return null;
  // A release's App Store Connect key leaves Revyl as its build ends (`dropEndedReleaseSecrets` retries a failure).
  if (row.secret_ref && await deleteReleaseSecret(env, workspace, row.secret_ref)) {
    await env.DB.prepare("update cloud_phone_builds set secret_ref = null where id = ?").bind(row.id).run();
  }
  return { outcome, seconds, withPhone: row.phone_id != null, release: row.secret_ref != null };
}

/**
 * The account's one build at a time (Revyl's runners bill ADE): claimed in
 * one write, as `unknown` (its start asks Revyl next, so a build may run from
 * then on), so two starts can't both run. A refused start deletes its claim;
 * an answered one names its job. A claim with no job lapses after
 * `BUILD_UNKNOWN_HOLD_MS`, counted as running till then (at most a build's
 * longest). A build Revyl took holds it until Revyl says it ended, which is
 * asked here when it's in the way, and lapses the same way when Revyl still
 * can't say after `BUILD_JOB_HOLD_MS`. So no claim holds an account's builds,
 * or grows its Revyl spend, for good. Answers the claim's id, or null while
 * another build runs.
 */
async function claimBuild(env: CloudEnv, workspace: WorkspaceRow, phoneId: string | null, now: number, onEnded: (end: RevylBuildEnd, job: string) => Promise<void>): Promise<string | null> {
  const userId = workspace.user_id;
  const lapse = (where: string, ...binds: unknown[]) => env.DB.prepare(`update cloud_phone_builds set ended_at = ?, status = 'lapsed',
      seconds = min(?, max(0, ? - started_at) / 1000)
    where user_id = ? and ended_at is null and ${where}`).bind(now, REVYL_BUILD_MAX_SECONDS, now, userId, ...binds).run();
  await lapse("job = 'unknown' and started_at <= ?", now - BUILD_UNKNOWN_HOLD_MS);
  await dropEndedReleaseSecrets(env, workspace);
  const claim = async (): Promise<string | null> => {
    const id = crypto.randomUUID();
    const made = await env.DB.prepare(`insert into cloud_phone_builds (id, user_id, provider, job, started_at, phone_id)
      select ?, ?, 'revyl', 'unknown', ?, ? where not exists (select 1 from cloud_phone_builds where user_id = ? and ended_at is null)`)
      .bind(id, userId, now, phoneId, userId).run();
    return (made.meta?.changes ?? 0) === 1 ? id : null;
  };
  const claimed = await claim();
  if (claimed) return claimed;
  // The held build may have ended with nobody following it (ADE closed, a status read failed): Revyl is asked
  // once, and an ended one frees the claim. One Revyl can't answer for after two hours lapses.
  const held = await env.DB.prepare("select id, job from cloud_phone_builds where user_id = ? and ended_at is null limit 1").bind(userId).first<{ id: string; job: string | null }>();
  if (!held?.job || !UUID.test(held.job)) return null;
  const status = await workspaceJson(env, workspace, "GET", `/apps/remote/${encodeURIComponent(held.job)}/status`);
  const ended = buildEnded(status) ? await endBuild(env, workspace, held.job, status, now) : null;
  if (ended) await onEnded(ended, held.job);
  else {
    const running = status.status === 200 && !buildEnded(status);
    if (running) return null;
    await lapse("id = ? and started_at <= ?", held.id, now - BUILD_JOB_HOLD_MS);
    await dropEndedReleaseSecrets(env, workspace);
  }
  return await claim();
}

/**
 * `POST /cloud/phone/call` for a build action (`isRevylBuildAction`): a build
 * in the account's Revyl workspace, whether or not a phone is up. `phoneId`
 * is the account's live Revyl phone, or null. `mayBuild` answers why a build
 * may not run here, or null: `phones.ts` holds it to what a phone start is
 * held to, and to a route whose first stop is Revyl. It holds every action
 * that makes or reads the account's builds by its own choice
 * (`build.upload_url`, `build.start`, `build.app_*`); following a build it
 * started (`build.status`, `build.logs`) needs only the workspace.
 */
export async function routeRevylBuild(
  env: CloudEnv,
  userId: string,
  body: Record<string, unknown>,
  now: number,
  { phoneId, mayBuild, onEnded, release }: {
    phoneId: string | null;
    mayBuild: () => Promise<Response | null>;
    onEnded: (end: RevylBuildEnd, job: string) => Promise<void>;
    /** A release's own checks (`build.release`), in place of `mayBuild`, and the account's App Store Connect key. */
    release?: { refusal: () => Promise<Response | null>; key: () => Promise<AppStoreConnectKey | Response> };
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
    if (action === "build.status" && buildEnded(answer)) {
      const ended = await endBuild(env, workspace, job, answer, now);
      if (ended) await onEnded(ended, job);
    }
    return json(answer.body ?? {}, answer.status);
  }
  if (action !== "build.upload_url" && action !== "build.start" && action !== "build.release" && !APP_ACTIONS.has(action)) return fail("bad_request", `${action || "That"} isn't a cloud iPhone action.`, 400);
  if (action === "build.release" && !release) return fail("bad_request", "build.release isn't a cloud iPhone action here.", 400);
  // A release's upload (`build.upload_url` with `release`) is held to a release's checks, never to a phone's route.
  const releasing = action === "build.release" || (action === "build.upload_url" && args.release === true);
  const refused = releasing && release ? await release.refusal() : await mayBuild();
  if (refused) return refused;
  // The route goes to Revyl: the account's workspace is made on its first build, as on its first phone.
  const workspace = await workspaceOf(env, userId, now);
  if (workspace instanceof Response) return workspace;
  const app = await workspaceApp(env, workspace, now);
  if (app instanceof Response) return app;
  if (APP_ACTIONS.has(action)) return routeAppUpload(env, workspace, app, action, args, now);

  if (action === "build.upload_url") {
    const size = Number(args.file_size);
    if (!Number.isInteger(size) || size <= 0 || size > 2 * 1024 ** 3) return fail("bad_request", "file_size is the archive's size in bytes, up to 2 GB.", 400);
    const answer = await workspaceJson(env, workspace, "POST", "/apps/remote/upload-url", { body: { app_id: app, file_size: size, filename: "source.tar.gz" } });
    return json(answer.body ?? {}, answer.status);
  }
  const key = stringArg(args.source_key);
  // Only a source this workspace's app uploaded to.
  if (!key || !key.includes(`/build-sources/${app}/`) || key.length > 500) return fail("bad_request", "source_key is the key build.upload_url answered.", 400);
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
  if (action === "build.release" && release) {
    const configuration = typeof args.configuration === "string" && BUILD_CONFIGURATION.test(args.configuration) ? args.configuration : "Release";
    return startRelease(env, workspace, app, { sub, scheme, configuration, clean: args.clean === true, expo, image, cacheKey, lockfiles }, args, key, now, { onEnded, key: release.key });
  }
  const recipe = revylRecipe(app, {
    sub,
    scheme,
    // An Expo app builds Release unless asked: a Debug build loads its JavaScript from a dev server on the person's
    // machine, which a cloud iPhone can't reach, while Release bundles it into the app.
    configuration: typeof args.configuration === "string" && BUILD_CONFIGURATION.test(args.configuration) ? args.configuration : expo ? "Release" : "Debug",
    clean: args.clean === true,
    prebuilt,
    expo,
    image,
    cacheKey,
    lockfiles,
  });
  const claim = await claimBuild(env, workspace, phoneId, now, onEnded);
  if (!claim) return fail("build_running", "A build is already running for your DAEX Cloud iPhone. Wait for it to finish, then try again.", 409);
  const answer = await workspaceJson(env, workspace, "POST", "/apps/remote", {
    body: { build_definition_hash: await sha256Hex(JSON.stringify(recipe)), git_branch_name: "ade", recipe, source: { key, type: "archive" }, timeout_seconds: REVYL_BUILD_MAX_SECONDS },
    timeoutMs: SLOW_REQUEST_TIMEOUT_MS,
  });
  const buildJob = typeof answer.body?.build_job_id === "string" ? answer.body.build_job_id : null;
  // A start Revyl refused runs nothing: the claim goes. An answered one names its job. A 5xx or a timeout may
  // hide a build Revyl took: the claim stays `unknown` a while, so a retry can't bill a second one.
  if (answer.status < 300 && buildJob) {
    await env.DB.prepare("update cloud_phone_builds set job = ? where id = ? and ended_at is null").bind(buildJob, claim).run();
  } else if (answer.status >= 300 && answer.status < 500) {
    await env.DB.prepare("delete from cloud_phone_builds where id = ?").bind(claim).run();
  }
  logCloud("cloud.phone_revyl_build", { userId, status: answer.status, withPhone: phoneId != null, image, expo });
  return json(answer.body ?? {}, answer.status);
}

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
 * - `build.app_upload { digest, file_size }`: Revyl's staging upload for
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
 * No runner, so no claim (`cloud_phone_builds`) and nothing toward the
 * plan's Revyl limit; still held to a build's checks (`mayBuild`).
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
    const multipart = size > APP_MULTIPART_BYTES;
    const answer = multipart
      ? await workspaceJson(env, workspace, "POST", `/apps/${encodeURIComponent(app)}/builds/multipart-upload/start`, { query: { source: APP_UPLOAD_SOURCE }, body: { version, file_name: "app.zip", file_size: size } })
      : await workspaceJson(env, workspace, "POST", `/apps/${encodeURIComponent(app)}/builds/upload-session`, { query: { source: APP_UPLOAD_SOURCE }, body: { version, file_name: "app.zip" } });
    // The session is this app's: only it registers, under this digest.
    const session = answer.body?.upload_id;
    if (answer.status < 300 && typeof session === "string" && UUID.test(session)) {
      await env.DB.prepare("update cloud_phone_app_uploads set upload_id = ? where user_id = ? and day = ? and digest = ?").bind(session, workspace.user_id, day, digest).run();
    }
    return passed(answer);
  }
  if (action !== "build.app_register") return fail("bad_request", `${action} isn't a cloud iPhone action.`, 400);
  const upload = stringArg(args.upload_id);
  if (!upload || !UUID.test(upload)) return fail("bad_request", "upload_id is the id build.app_upload answered.", 400);
  // Only the session `build.app_upload` gave this app: a build is never made under another app's digest.
  const claimed = await env.DB.prepare("select 1 as claimed from cloud_phone_app_uploads where user_id = ? and digest = ? and upload_id = ?").bind(workspace.user_id, digest, upload).first<{ claimed: number }>();
  if (!claimed) return fail("bad_request", "upload_id is the id build.app_upload answered for this app.", 400);
  const created = await workspaceJson(env, workspace, "POST", `/apps/${encodeURIComponent(app)}/builds`, {
    body: { upload_id: upload, version, metadata: { source: APP_UPLOAD_SOURCE, platform: "ios" } },
    timeoutMs: SLOW_REQUEST_TIMEOUT_MS,
  });
  if (created.status >= 300) return passed(created);
  const id = created.body?.id;
  if (typeof id !== "string" || !UUID.test(id)) return fail("phone_unavailable", "The app was uploaded but no build was made from it.", 502);
  return json({ version_id: id, bundle_id: typeof created.body?.package_name === "string" ? created.body.package_name : null });
}

/**
 * `build.release`: one signed release of the uploaded source, as the
 * account's one build (`claimBuild`, counted in the paid plan's Revyl limit
 * like any build; no phone and no credits). The account's App Store Connect
 * key goes to Revyl only as a build secret named for this claim
 * (`releaseSecretName`), made once the claim is held and deleted when the
 * build ends (`endBuild`), at once when Revyl refuses the start, and at the
 * account's next build otherwise (`dropEndedReleaseSecrets`); a secret any
 * earlier release left behind is swept first (`sweepReleaseSecrets`). Never a
 * cached build: the recipe names this claim's secret, so it is new each time.
 * Answers Revyl's start with the build number it carries (`build_number`).
 */
async function startRelease(
  env: CloudEnv,
  workspace: WorkspaceRow,
  app: string,
  build: Pick<RevylReleaseInput, "sub" | "scheme" | "configuration" | "clean" | "expo" | "image" | "cacheKey" | "lockfiles">,
  args: Record<string, unknown>,
  sourceKey: string,
  now: number,
  { onEnded, key }: { onEnded: (end: RevylBuildEnd, job: string) => Promise<void>; key: () => Promise<AppStoreConnectKey | Response> },
): Promise<Response> {
  const buildNumber = stringArg(args.build_number) ?? releaseBuildNumberAt(now);
  if (!RELEASE_BUILD_NUMBER.test(buildNumber)) return fail("bad_request", "build_number is the build's number (CFBundleVersion): up to three whole numbers joined by dots, such as 42 or 1.0.42.", 400);
  const team = stringArg(args.team);
  if (team && !APPLE_TEAM.test(team)) return fail("bad_request", "team is the Apple team id: ten capital letters and digits (App Store Connect › Membership).", 400);
  const bundleId = stringArg(args.bundle_id);
  if (bundleId && !BUNDLE_ID.test(bundleId)) return fail("bad_request", "bundle_id is the app's bundle id, such as com.example.app.", 400);
  // The step's length depends on the folder and names only: checked with a secret name as long as the real one.
  if (releaseCommand({ ...build, buildNumber, team, bundleId, secret: releaseSecretName(crypto.randomUUID()) }).length > REVYL_STEP_COMMAND_MAX) {
    return fail("bad_request", "The folder, scheme or bundle id is too long for a cloud release build.", 400);
  }
  // Read before any claim: an account with no key spends nothing.
  const read = await key();
  if (read instanceof Response) return read;
  const value = releaseSecretValue(read);
  if (!value) return fail("appstore_key_invalid", "The App Store Connect key on this account can't be read as one. Connect it again with daex integrations connect appstore.", 409);
  const userId = workspace.user_id;
  const claim = await claimBuild(env, workspace, null, now, onEnded);
  if (!claim) return fail("build_running", "A build is already running for your DAEX Cloud iPhone. Wait for it to finish, then try again.", 409);
  const unclaim = () => env.DB.prepare("delete from cloud_phone_builds where id = ?").bind(claim).run();
  await sweepReleaseSecrets(env, workspace);
  const secret = releaseSecretName(claim);
  const made = await workspaceJson(env, workspace, "POST", "/variables/org_launch_env", {
    body: { key: secret, value, is_secret: true, description: "DAEX release: deleted when its build ends." },
  });
  const secretId = made.status < 300 && typeof (made.body?.result as { id?: unknown } | undefined)?.id === "string" ? (made.body!.result as { id: string }).id : null;
  if (!secretId) {
    await unclaim();
    // A secret Revyl made but whose answer was lost goes with the next release's sweep.
    logCloud("cloud.phone_release_secret_failed", { userId, status: made.status });
    return fail("phone_unavailable", "The release couldn't start right now. Try again in a moment.", 502);
  }
  await env.DB.prepare("update cloud_phone_builds set secret_ref = ? where id = ?").bind(secretId, claim).run();
  const recipe = revylReleaseRecipe(app, { ...build, buildNumber, team, bundleId, secret });
  const answer = await workspaceJson(env, workspace, "POST", "/apps/remote", {
    body: { build_definition_hash: await sha256Hex(JSON.stringify(recipe)), git_branch_name: "ade", recipe, source: { key: sourceKey, type: "archive" }, timeout_seconds: REVYL_BUILD_MAX_SECONDS },
    timeoutMs: SLOW_REQUEST_TIMEOUT_MS,
  });
  const buildJob = typeof answer.body?.build_job_id === "string" ? answer.body.build_job_id : null;
  if (answer.status < 300 && buildJob) {
    await env.DB.prepare("update cloud_phone_builds set job = ? where id = ? and ended_at is null").bind(buildJob, claim).run();
  } else if (answer.status >= 300 && answer.status < 500) {
    // Refused: nothing runs, so the key leaves at once with the claim.
    await deleteReleaseSecret(env, workspace, secretId);
    await unclaim();
  }
  // A 5xx or a timeout may hide a release Revyl took: its claim and secret stay until it ends or lapses.
  logCloud("cloud.phone_revyl_release", { userId, status: answer.status, image: build.image, expo: build.expo });
  return json(answer.status < 300 ? { ...(answer.body ?? {}), build_number: buildNumber } : (answer.body ?? {}), answer.status);
}
