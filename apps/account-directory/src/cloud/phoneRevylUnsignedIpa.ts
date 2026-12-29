/**
 * Unsigned ARM64 device `.ipa` builds on Revyl's remote macOS runners
 * (`build.unsigned_ipa` + `build.download_url`): compiles a device-architecture
 * (`-sdk iphoneos`, `ARCHS=arm64`) app with ZERO Apple Developer account, ZERO
 * `.p8`/`.p12`, and ZERO Cloud iPhone minutes spent.
 *
 * Works identically across SwiftUI / Xcode, Expo, `@expo/ui`, and hybrid
 * Swift+JS apps: reuses `projectSteps()` (which runs `expo prebuild` + `pod
 * install` only when `ios/` has no `.xcodeproj`, preserving hand-edited `ios/`),
 * builds unsigned arm64, packages `Payload/<App>.app` into `build/App.ipa`
 * (stripping `__MACOSX/` and `._*`), and hands back Revyl's signed download URL
 * via `GET /apps/builds/{id}?include_download_url=true`.
 */

import { fail, json } from "./http";
import {
  SCRIPT_START,
  buildCaches,
  buildRunning,
  claimBuild,
  isSourceOf,
  parseSourceBuild,
  projectSteps,
  revylBuildWorkspace,
  startOnRunner,
  unclaimBuild,
  xcodebuildWithMetalSteps,
  type RevylBuildEnd,
  type RevylBuildInput,
} from "./phoneRevylBuild";
import { UUID, callParts, knownWorkspace, stringArg, workspaceApp, workspaceJson, type WorkspaceRow } from "./phoneRevylWorkspace";
import { logCloud, type CloudEnv } from "./store";

/** Revyl's longest step command (`RecipeStep.command` in its API). */
const REVYL_STEP_COMMAND_MAX = 8192;

export type RevylUnsignedIpaInput = Pick<
  RevylBuildInput,
  "sub" | "scheme" | "configuration" | "clean" | "expo" | "image" | "cacheKey" | "lockfiles"
>;

/**
 * The build step ADE runs on Revyl's remote macOS runner for an unsigned ARM64
 * device `.ipa` (suitable for AppDrop or downstream re-signing):
 * - Runs `projectSteps(input)` so SwiftUI/Xcode, XcodeGen, CocoaPods, Expo
 *   (with prebuild only when `ios/` has no `.xcodeproj`), `@expo/ui`, and hybrid
 *   Swift+JS projects all prepare cleanly.
 * - Compiles for `iphoneos` (`ARCHS=arm64`) with code signing disabled.
 * - Packages `Payload/<App>.app` into `build/App.ipa` with `COPYFILE_DISABLE=1`
 *   and excludes `__MACOSX/`, `._*`, and `.DS_Store`.
 */
export function unsignedIpaCommand(input: Pick<RevylUnsignedIpaInput, "sub" | "scheme" | "configuration" | "clean" | "expo">): string {
  return [
    ...SCRIPT_START,
    ...projectSteps(input),
    `echo "DAEX: building unsigned ARM64 device .ipa for $SCHEME (${input.configuration})."`,
    "mkdir -p \"$ROOT/build\"",
    "LOG=\"$ROOT/build/ade-unsigned-ipa.log\"",
    "CODE_FILE=\"$ROOT/build/ade-unsigned-ipa.code\"",
    `CLEAN=${input.clean ? "clean" : ""}`,
    `ade_xcodebuild() { if xcodebuild "$@" -scheme "$SCHEME" -sdk iphoneos -destination 'generic/platform=iOS' -configuration ${input.configuration} -derivedDataPath "$ROOT/build" ARCHS=arm64 CODE_SIGN_IDENTITY="" CODE_SIGNING_REQUIRED=NO CODE_SIGNING_ALLOWED=NO $CLEAN build; then echo 0 > "$CODE_FILE"; else echo $? > "$CODE_FILE"; fi; }`,
    ...xcodebuildWithMetalSteps("building"),
    `PRODUCTS="$ROOT/build/Build/Products/${input.configuration}-iphoneos"`,
    `SETTINGS=$(xcodebuild "$@" -scheme "$SCHEME" -sdk iphoneos -destination 'generic/platform=iOS' -configuration ${input.configuration} -derivedDataPath "$ROOT/build" -showBuildSettings 2>/dev/null || true)`,
    "APP_PAIR=$(printf '%s\\n' \"$SETTINGS\" | awk 'function consider(){ if (dir != \"\" && name ~ /\\.app$/) { if (ptype == \"com.apple.product-type.application\" && best == \"\") { best = dir \"/\" name } else if (ext == \"app\" && ptype == \"\" && fallback == \"\") { fallback = dir \"/\" name } } } /^Build settings for action / { consider(); dir=\"\"; name=\"\"; ptype=\"\"; ext=\"\"; next } /^[[:space:]]*TARGET_BUILD_DIR = / { sub(/^[[:space:]]*TARGET_BUILD_DIR = /, \"\"); dir=$0; next } /^[[:space:]]*FULL_PRODUCT_NAME = / { sub(/^[[:space:]]*FULL_PRODUCT_NAME = /, \"\"); name=$0; next } /^[[:space:]]*PRODUCT_TYPE = / { sub(/^[[:space:]]*PRODUCT_TYPE = /, \"\"); ptype=$0; next } /^[[:space:]]*WRAPPER_EXTENSION = / { sub(/^[[:space:]]*WRAPPER_EXTENSION = /, \"\"); ext=$0; next } END { consider(); if (best != \"\") print best; else if (fallback != \"\") print fallback }')",
    "APP_BUNDLE=\"\"",
    "if [ -n \"$APP_PAIR\" ] && [ \"${APP_PAIR%.app}\" != \"$APP_PAIR\" ] && [ -d \"$APP_PAIR\" ]; then APP_BUNDLE=\"$APP_PAIR\"; fi",
    "if [ -z \"$APP_BUNDLE\" ]; then APP_COUNT=$(find \"$PRODUCTS\" -maxdepth 1 -name '*.app' | wc -l | tr -d ' '); if [ \"$APP_COUNT\" -gt 1 ]; then echo \"error: Multiple .app bundles found in $PRODUCTS; pass --scheme to select one.\" >&2; exit 65; fi; APP_BUNDLE=$(find \"$PRODUCTS\" -maxdepth 1 -name '*.app' | head -n 1); fi",
    "if [ -z \"$APP_BUNDLE\" ] || [ ! -d \"$APP_BUNDLE\" ]; then echo \"error: Build succeeded but produced no .app bundle in $PRODUCTS.\" >&2; exit 65; fi",
    "STAGE=$(mktemp -d)",
    "trap 'rm -rf \"$STAGE\"' EXIT",
    "mkdir -p \"$STAGE/Payload\"",
    "cp -R \"$APP_BUNDLE\" \"$STAGE/Payload/\"",
    // Strip any stray AppleDouble or __MACOSX files before zipping and omit them from the archive.
    "find \"$STAGE/Payload\" \\( -name '._*' -o -name '.DS_Store' -o -name '__MACOSX' \\) -exec rm -rf {} + 2>/dev/null || true",
    "rm -f \"$ROOT/build/App.ipa\"",
    "( cd \"$STAGE\" && COPYFILE_DISABLE=1 zip -r -y -q \"$ROOT/build/App.ipa\" Payload -x '__MACOSX/*' '*/__MACOSX/*' '._*' '*/._*' '.DS_Store' '*/.DS_Store' )",
    "if [ ! -f \"$ROOT/build/App.ipa\" ]; then echo 'error: Failed to package Payload/*.app into build/App.ipa.' >&2; exit 65; fi",
    "echo \"DAEX: packaged unsigned ARM64 .ipa ($(basename \"$APP_BUNDLE\")).\"",
  ].join("\n");
}

/**
 * The Revyl recipe (`POST /apps/remote`) for an unsigned ARM64 `.ipa`.
 * Collects `build/App.ipa` as the build artifact so the caller can fetch its
 * signed download URL via `build.download_url` once the job completes.
 */
export function revylUnsignedIpaRecipe(app: string, input: RevylUnsignedIpaInput): Record<string, unknown> {
  return {
    app_id: app,
    artifacts: [{ name: "ipa", path: "build/App.ipa", type: "ipa" }],
    build_steps: [{ name: "Build unsigned ARM64 .ipa", command: unsignedIpaCommand(input), type: "run" }],
    framework: input.expo ? "expo" : "ios",
    platform: "ios",
    profile: "ade-unsigned-ipa",
    image: input.image,
    ...(input.clean ? {} : { caches: buildCaches(input) }),
  };
}

/**
 * `build.unsigned_ipa`: compiles the uploaded source into an unsigned ARM64
 * device `.ipa` on Revyl's runner — no Apple Developer account, no signing
 * secrets, no Cloud iPhone started, zero Cloud iPhone credits spent.
 */
export async function routeRevylUnsignedIpa(
  env: CloudEnv,
  userId: string,
  body: Record<string, unknown>,
  now: number,
  { timeoutSeconds, phoneStopAt, mayBuild, onEnded }: {
    timeoutSeconds?: number;
    phoneStopAt?: number;
    mayBuild?: () => Promise<{ refusal: Response; maxSeconds?: undefined; phoneStopAt?: undefined } | { refusal: null; maxSeconds: number; phoneStopAt?: number }>;
    onEnded: (end: RevylBuildEnd, job: string) => Promise<void>;
  },
): Promise<Response> {
  const { args } = callParts(body);
  // Validate source and build arguments before free-plan settlement or unverified network counting.
  const known = await knownWorkspace(env, userId);
  const knownApp = known?.app_id ?? null;
  const build = await parseSourceBuild(env, knownApp, args);
  if (build instanceof Response) return build;
  if (build.prebuilt) {
    return fail("bad_request", "Unsigned .ipa builds compile from project source; omit prebuilt.", 400);
  }
  const input: RevylUnsignedIpaInput = {
    ...build,
    configuration: build.configuration ?? "Release",
  };
  if (new TextEncoder().encode(unsignedIpaCommand(input)).length > REVYL_STEP_COMMAND_MAX) {
    return fail("bad_request", "The folder or scheme path is too long for a cloud unsigned .ipa build.", 400);
  }
  let resolvedTimeout = timeoutSeconds;
  let resolvedPhoneStopAt = phoneStopAt;
  if (mayBuild) {
    const allowed = await mayBuild();
    if (allowed.refusal) return allowed.refusal;
    resolvedTimeout = allowed.maxSeconds;
    resolvedPhoneStopAt = allowed.phoneStopAt;
  }
  let workspace: WorkspaceRow;
  let app: string;
  if (known && knownApp) {
    workspace = known;
    app = knownApp;
  } else {
    const place = await revylBuildWorkspace(env, userId, now);
    if (place instanceof Response) return place;
    ({ workspace, app } = place);
    if (!isSourceOf(build.sourceKey, app)) {
      return fail("bad_request", "source_key is the key build.upload_url answered.", 400);
    }
  }
  const claim = await claimBuild(env, workspace, null, now, onEnded, resolvedTimeout, resolvedPhoneStopAt);
  if (!claim) return buildRunning();
  const started = await startOnRunner(env, workspace, claim, revylUnsignedIpaRecipe(app, input), build.sourceKey, {
    clean: build.clean,
    timeoutSeconds: resolvedTimeout,
  });
  if (started.refused) await unclaimBuild(env, claim);
  const { answer } = started;
  logCloud("cloud.phone_revyl_unsigned_ipa", { userId, status: answer.status, image: build.image, expo: build.expo });
  return json(answer.body ?? {}, answer.status);
}

/**
 * `build.download_url`: retrieves Revyl's signed download URL for a finished
 * build owned by this account (`GET /apps/builds/{id}?include_download_url=true`).
 * Enforces workspace/app ownership (`build.body.app_id === app`) so an account
 * can never read another account's artifact URL.
 */
export async function routeRevylBuildDownloadUrl(
  env: CloudEnv,
  userId: string,
  body: Record<string, unknown>,
  now: number,
): Promise<Response> {
  const { args } = callParts(body);
  const version = stringArg(args.version_id);
  if (!version || !UUID.test(version)) {
    return fail("bad_request", "version_id is the finished build's version id.", 400);
  }
  const workspace = await knownWorkspace(env, userId);
  if (!workspace) {
    return fail("build_not_found", "That build isn't one of this account's.", 404);
  }
  const app = await workspaceApp(env, workspace, now);
  if (app instanceof Response) return app;
  const build = await workspaceJson(env, workspace, "GET", `/apps/builds/${encodeURIComponent(version)}`, {
    query: { include_download_url: "true" },
  });
  if (build.status !== 200 || build.body?.app_id !== app) {
    return fail("build_not_found", "That build isn't one of this account's.", 404);
  }
  const downloadUrl = typeof build.body?.download_url === "string" && build.body.download_url.startsWith("https://")
    ? build.body.download_url
    : null;
  if (!downloadUrl) {
    return fail("phone_unavailable", "The finished build has no downloadable .ipa artifact.", 502);
  }
  const bundleId = typeof (build.body?.metadata as { bundle_id?: unknown } | undefined)?.bundle_id === "string"
    ? (build.body!.metadata as { bundle_id: string }).bundle_id
    : typeof build.body?.package_id === "string" ? build.body.package_id : null;
  return json({
    version_id: version,
    download_url: downloadUrl,
    ...(bundleId ? { bundle_id: bundleId } : {}),
  });
}
