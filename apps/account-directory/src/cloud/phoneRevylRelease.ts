/**
 * Signed App Store releases on Revyl's runners (`daex apple release`, the
 * brain's `cloud_phone.release`): the uploaded source archived for a device,
 * signed by Xcode's automatic signing through the account's App Store Connect
 * key, and sent to App Store Connect. A release is the account's one build
 * at a time (`claimBuild` in `phoneRevylBuild.ts`), counted in the
 * plan's Revyl limit like any build; it starts no phone and spends no credits.
 */

import { CLOUD_RELEASE_ARGS } from "./contract";
import { readVaultItem, type RelayEnv } from "./accountVault";
import { ACCOUNT_SCOPE_ALL } from "../../../desktop/src/shared/accountSettingsScope";
import { fail, json } from "./http";
import {
  RELEASE_EXIT,
  SCRIPT_START,
  buildCaches,
  buildRunning,
  claimBuild,
  deleteReleaseSecret,
  expoPackagesCommand,
  isSourceOf,
  parseSourceBuild,
  projectSteps,
  revylBuildWorkspace,
  shellQuote,
  startOnRunner,
  unclaimBuild,
  xcodebuildWithMetalSteps,
  type RevylBuildEnd,
  type RevylBuildInput,
} from "./phoneRevylBuild";
import { UUID, callParts, knownWorkspace, stringArg, workspaceJson, type WorkspaceRow } from "./phoneRevylWorkspace";
import { logCloud, reportCloudFailure, type CloudEnv } from "./store";

/** What one release is, on top of a build's choices: chosen by the brain's arguments only, never a command it sends. */
export type RevylReleaseInput = Pick<RevylBuildInput, "sub" | "scheme" | "configuration" | "clean" | "expo" | "image" | "cacheKey" | "lockfiles"> & {
  /** CFBundleVersion this upload carries (`CLOUD_RELEASE_ARGS.buildNumber`). */
  buildNumber: string;
  /** The Apple team that signs it, else the app target's own (`DEVELOPMENT_TEAM`). */
  team: string | null;
  /** The bundle id the app target must have, when the brain named one: a check, never a rename. */
  bundleId: string | null;
  /** The build secret that holds the App Store Connect key (`releaseSecretValue`): its name only. */
  secret: string;
};

/** A release's build secrets all start so, with the claim's id after it (`releaseSecretName`): only ADE's own are ever swept. */
const RELEASE_SECRET_PREFIX = "ADE_REL_";
const releaseSecretName = (claim: string): string => `${RELEASE_SECRET_PREFIX}${claim.replace(/-/g, "").toUpperCase()}`;

/** A release's build number when the brain names none: the UTC minute as `yymmddHHMM`, so each new release is higher than the last. */
function releaseBuildNumberAt(now: number): string {
  const at = new Date(now).toISOString();
  return `${at.slice(2, 4)}${at.slice(5, 7)}${at.slice(8, 10)}${at.slice(11, 13)}${at.slice(14, 16)}`;
}

/**
 * The ExportOptions.plist a release exports with (`%s`: the destination,
 * then the team): App Store Connect, signed automatically, with the build
 * number the archive has. `export` writes the `.ipa` Revyl collects;
 * `upload` has Xcode send the app to App Store Connect itself.
 */
const RELEASE_EXPORT_OPTIONS = "<?xml version=\"1.0\"?><plist version=\"1.0\"><dict><key>method</key><string>app-store-connect</string><key>destination</key><string>%s</string><key>signingStyle</key><string>automatic</string><key>teamID</key><string>%s</string><key>manageAppVersionAndBuildNumber</key><false/></dict></plist>";

/** Revyl's longest step command (`RecipeStep.command` in its API): a release over it (a very long `path`) is refused before it claims anything. */
const REVYL_STEP_COMMAND_MAX = 8192;

/**
 * The release step ADE runs on Revyl's runner, from the brain's choices only:
 * - The App Store Connect key comes in one build secret (`secret`: its key id,
 *   issuer id and `.p8` on three or more lines). It is read into a shell
 *   variable that is never exported and the secret's own variable is unset
 *   first, so no process this step starts inherits it. The `.p8` goes to a
 *   file only for the archive and the export (mode 600, removed on exit,
 *   whichever way the step ends). This narrows, but does not end, what the
 *   project's own code can reach: the runner is one user, so a package's
 *   install script or a build phase can still read the step's first
 *   environment (`ps -E`) and, during the archive, the `.p8` file, as on any
 *   CI machine that signs. The runner and its secret last one build.
 * - The project is found and its packages installed as a build's are
 *   (`projectSteps`; an Expo app's iOS project generated when absent). An
 *   Expo app's packages go in a step before this one (`releaseSteps`): with
 *   them, this one is longer than Revyl takes.
 * - The app target's settings say its Info.plist, bundle id and team: a
 *   literal CFBundleVersion there is set to the build number (Expo's
 *   prebuild writes one); `CURRENT_PROJECT_VERSION` covers a generated one.
 * - `xcodebuild archive` for a device, then `-exportArchive` with Xcode's
 *   automatic signing through the key (`-allowProvisioningUpdates`): Xcode
 *   makes or fetches the profiles and its cloud-managed distribution
 *   certificate, so no `.p12` or profile is ever asked for (an Admin key), and
 *   the second export uploads the build to App Store Connect itself. The
 *   first writes the same signed app to `build/App.ipa`: Revyl refuses a
 *   build that names no artifact.
 * Every failure Apple's tools name (a build number used before, a key
 * without the rights to sign, a team with no iPhone) ends with one line that
 * says what to do, and with its own exit code (`RELEASE_EXIT`), which is how
 * the server knows it from the project's own errors.
 */
function releaseCommand(input: RevylReleaseInput): string {
  return [
    ...SCRIPT_START,
    `ADE_ASC="\${${input.secret}:-}"`,
    `unset ${input.secret}`,
    "if [ -z \"$ADE_ASC\" ]; then echo 'error: The App Store Connect key did not reach the build. Run the release again.' >&2; exit 78; fi",
    ...projectSteps(input, { installed: true }),
    `BN=${shellQuote(input.buildNumber)}`,
    "OUT=\"$ROOT/build/release\"",
    "mkdir -p \"$OUT\"",
    // The scheme's settings, or Xcode's own words for why it can't read them (a wrong scheme, a package it can't resolve).
    `if ! xcodebuild "$@" -scheme "$SCHEME" -configuration ${input.configuration} -destination generic/platform=iOS -showBuildSettings > "$OUT/settings" 2> "$OUT/settings.err"; then tail -n 30 "$OUT/settings.err" "$OUT/settings" >&2; exit 65; fi`,
    // The app target's: the last block that builds an `.app` (its pods and an embedded watch app build before it).
    "ade_setting() { awk -v k=\"$1 = \" '/^Build settings for/ { if (w == \"app\") r = v; w = \"\"; v = \"\" } { sub(/^ +/, \"\") } index($0, k) == 1 { v = substr($0, length(k) + 1) } /^WRAPPER_EXTENSION = / { w = $3 } END { if (w == \"app\") r = v; print r }' \"$OUT/settings\"; }",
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
    // Automatic signing makes a development profile for the archive, and Apple makes none for a team with no device.
    `ade_unsigned() { if grep -q 'has no devices' "$LOG"; then echo 'error: This Apple team has no registered iPhone, and Apple needs one to sign. Add its UDID at developer.apple.com/account/resources/devices, then run the release again.' >&2; exit ${RELEASE_EXIT.no_device}; elif ! grep -Eq ':[0-9]+:[0-9]+: error:' "$LOG" && grep -Eq 'No profiles for|requires a provisioning profile|No signing certificate|No Account for Team|Program License Agreement' "$LOG"; then exit ${RELEASE_EXIT.signing}; fi; }`,
    ...xcodebuildWithMetalSteps("archiving", "ade_unsigned; "),
    "ade_export() {",
    `  printf '${RELEASE_EXPORT_OPTIONS}\\n' "$1" "$TEAM" > "$OUT/$1.plist"`,
    "  if ade_auth -exportArchive -archivePath \"$OUT/App.xcarchive\" -exportOptionsPlist \"$OUT/$1.plist\" -exportPath \"$OUT/$1\" > \"$OUT/export.log\" 2>&1; then CODE=0; else CODE=$?; fi",
    "  cat \"$OUT/export.log\"",
    "  if [ \"$CODE\" = 0 ]; then return 0; fi",
    `  if grep -Eqi 'bundle version must be higher|already been uploaded|Redundant Binary|INVALID.DUPLICATE|value that has already been used' "$OUT/export.log"; then echo "error: App Store Connect already has build $BN of this version. Run the release again with a higher --build-number." >&2; exit ${RELEASE_EXIT.duplicate};`,
    `  elif grep -Eqi 'cloud signing|cloud-managed|not been given access|FORBIDDEN' "$OUT/export.log"; then echo 'error: The App Store Connect key cannot sign for the App Store: connect an Admin key (daex integrations connect appstore).' >&2; exit ${RELEASE_EXIT.key_rights}; fi`,
    `  exit ${RELEASE_EXIT.upload}`,
    "}",
    "echo \"DAEX: signing build $BN.\"",
    "ade_export export",
    "IPA=$(find \"$OUT/export\" -maxdepth 1 -name '*.ipa' | head -n 1)",
    "if [ -z \"$IPA\" ]; then echo 'error: Xcode signed the app but wrote no .ipa.' >&2; exit 65; fi",
    "cp \"$IPA\" \"$ROOT/build/App.ipa\"",
    "echo \"DAEX: sending build $BN to App Store Connect.\"",
    "ade_export upload",
    "echo \"DAEX: uploaded build $BN of $APP_ID to App Store Connect. TestFlight shows it once Apple has processed it.\"",
  ].join("\n");
}

/** A release's steps, in order: an Expo app's packages, then the release itself. */
function releaseSteps(input: RevylReleaseInput): Array<{ name: string; command: string; type: "run" }> {
  return [
    ...(input.expo ? [{ name: "Install packages", command: expoPackagesCommand(input.sub, input.secret), type: "run" as const }] : []),
    { name: "Sign the app and send it to App Store Connect", command: releaseCommand(input), type: "run" },
  ];
}

/**
 * The recipe Revyl runs for a release (`POST /apps/remote`): ADE's release
 * step, the build's dependency caches (packages and pods only, never a build
 * result), and the key's build secret by name (`secret_refs`). The signed
 * `.ipa` is its artifact, because Revyl starts no build without one; the step
 * has already sent the app to App Store Connect by then.
 */
function revylReleaseRecipe(app: string, input: RevylReleaseInput): Record<string, unknown> {
  return {
    app_id: app,
    artifacts: [{ name: "ipa", path: "build/App.ipa", type: "ipa" }],
    build_steps: releaseSteps(input),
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
  // A `.p8` saved on Windows has CRLF line ends: the step reads it line by line.
  const pem = key.privateKeyPem.replace(/\r\n?/g, "\n").trim();
  if (!/^[A-Z0-9]{6,20}$/.test(keyId) || !UUID.test(issuerId) || !/^-----BEGIN PRIVATE KEY-----\n[\s\S]+\n-----END PRIVATE KEY-----$/.test(pem) || pem.length > 4000) return null;
  return `${keyId}\n${issuerId}\n${pem}`;
}

/**
 * Deletes every release secret left in the account's Revyl workspace (one a
 * start made and never recorded: the Worker stopped between the two). Run
 * when a release has just claimed the account's one build, so none of them
 * belongs to a build that still runs.
 */
async function sweepReleaseSecrets(env: CloudEnv, workspace: WorkspaceRow): Promise<void> {
  const listed = await workspaceJson(env, workspace, "GET", "/variables/org_launch_env");
  if (listed.status !== 200) logCloud("cloud.phone_release_secret_sweep_failed", { userId: workspace.user_id, status: listed.status });
  const items = listed.status === 200 && Array.isArray(listed.body?.result) ? (listed.body.result as Array<Record<string, unknown>>) : [];
  for (const item of items) {
    if (typeof item?.id === "string" && typeof item.key === "string" && item.key.startsWith(RELEASE_SECRET_PREFIX)) await deleteReleaseSecret(env, workspace, item.id);
  }
}

/**
 * The account's App Store Connect key for a release, read from its vault
 * with the caller's own token (`{ scope: all, kind: integration, key:
 * appstore }`: `{ keyId, issuerId, privateKeyPem }`, written by `daex
 * integrations connect appstore`). Held in memory for the one call: never
 * stored here or logged. A missing key says how to connect one (409
 * `appstore_not_connected`); an unread vault says to try again. The key is
 * used on a cloud runner, so its Computers choice must include DAEX Cloud,
 * whichever computer asks (apps don't name theirs on a phone call).
 */
async function appStoreKeyOf(env: RelayEnv, authorization: string | null): Promise<AppStoreConnectKey | Response> {
  const read = authorization ? await readVaultItem(env, authorization, { scope: ACCOUNT_SCOPE_ALL, kind: "integration", key: "appstore" }, { forCloud: true }) : null;
  if (!read?.ok) return fail("vault_unavailable", "DAEX couldn't read this account's App Store Connect key right now. Try again in a moment.", 503);
  if (read.value?.withheld) {
    return fail("appstore_off_in_cloud", "This account's App Store Connect key is turned off for DAEX Cloud. Turn it on for DAEX Cloud in Settings › Integrations › App Store Connect, then run the release again.", 409);
  }
  let parsed: Record<string, unknown> | null = null;
  try {
    const value = read.value?.value ? JSON.parse(read.value.value) as unknown : null;
    parsed = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    parsed = null;
  }
  const { keyId, issuerId, privateKeyPem } = parsed ?? {};
  if (typeof keyId !== "string" || typeof issuerId !== "string" || typeof privateKeyPem !== "string") {
    return fail("appstore_not_connected", "This account has no App Store Connect key. Connect one with daex integrations connect appstore (an Admin key, so the release can sign the app), then run the release again.", 409);
  }
  return { keyId, issuerId, privateKeyPem };
}

/** A release's own choices on top of its source build's, checked (`CLOUD_RELEASE_ARGS`): its build number, team and bundle id. */
function releaseChoicesOf(args: Record<string, unknown>, now: number): Pick<RevylReleaseInput, "buildNumber" | "team" | "bundleId"> | Response {
  const named = { buildNumber: stringArg(args.build_number), team: stringArg(args.team), bundleId: stringArg(args.bundle_id) };
  for (const field of ["buildNumber", "team", "bundleId"] as const) {
    const value = named[field];
    if (value && !CLOUD_RELEASE_ARGS[field].pattern.test(value)) return fail("bad_request", CLOUD_RELEASE_ARGS[field].words, 400);
  }
  return { ...named, buildNumber: named.buildNumber ?? releaseBuildNumberAt(now) };
}

/** A Revyl answer's `result.id` (a made build secret's), or null. */
function resultIdOf(body: Record<string, unknown> | null): string | null {
  const result = body?.result;
  const id = result && typeof result === "object" ? (result as { id?: unknown }).id : null;
  return typeof id === "string" && id ? id : null;
}

/**
 * `build.release`: one signed release of the uploaded source, as the
 * account's one build. The caller checked the shared build allowance and
 * supplied its time limit. The key is read before any claim, so an account
 * with no key spends nothing. The key goes to Revyl only as a build
 * secret named for this claim
 * (`releaseSecretName`), made once the claim is held. It is deleted when the
 * build ends (`endBuild`), at once when Revyl refuses the start, and at the
 * account's next build otherwise (`dropEndedReleaseSecrets`: a refused start
 * whose delete failed ends its claim so that retries it); a secret any
 * earlier release left behind is swept first, and again when a secret's
 * answer was lost. Never a cached build: the recipe names this claim's
 * secret, so it is new each time. Answers Revyl's start with the build number
 * it carries (`build_number`).
 */
export async function routeRevylRelease(
  env: RelayEnv,
  userId: string,
  body: Record<string, unknown>,
  now: number,
  { timeoutSeconds, phoneStopAt, mayBuild, authorization, onEnded }: {
    timeoutSeconds?: number;
    phoneStopAt?: number;
    mayBuild?: () => Promise<{ refusal: Response; maxSeconds?: undefined; phoneStopAt?: undefined } | { refusal: null; maxSeconds: number; phoneStopAt?: number }>;
    authorization: string | null;
    onEnded: (end: RevylBuildEnd, job: string) => Promise<void>;
  },
): Promise<Response> {
  const { args } = callParts(body);
  // Validate source and release choices before free-plan settlement or unverified network counting.
  const known = await knownWorkspace(env, userId);
  const knownApp = known?.app_id ?? null;
  const build = await parseSourceBuild(env, knownApp, args);
  if (build instanceof Response) return build;
  const choices = releaseChoicesOf(args, now);
  if (choices instanceof Response) return choices;
  const input = (secret: string): RevylReleaseInput => ({ ...build, configuration: build.configuration ?? "Release", ...choices, secret });
  // A step's length depends on the folder and names only: checked with a secret name as long as the real one.
  if (releaseSteps(input(releaseSecretName(crypto.randomUUID()))).some(({ command }) => new TextEncoder().encode(command).length > REVYL_STEP_COMMAND_MAX)) {
    return fail("bad_request", "The folder, scheme or bundle id is too long for a cloud release build.", 400);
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
  const key = await appStoreKeyOf(env, authorization);
  if (key instanceof Response) return key;
  const value = releaseSecretValue(key);
  if (!value) return fail("appstore_key_invalid", "The App Store Connect key on this account can't be read as one. Connect it again with daex integrations connect appstore.", 409);
  const claim = await claimBuild(env, workspace, null, now, onEnded, resolvedTimeout, resolvedPhoneStopAt);
  if (!claim) return buildRunning();
  await sweepReleaseSecrets(env, workspace);
  const secret = releaseSecretName(claim);
  const made = await workspaceJson(env, workspace, "POST", "/variables/org_launch_env", {
    body: { key: secret, value, is_secret: true, description: "DAEX release: deleted when its build ends." },
  });
  const secretId = made.status < 300 ? resultIdOf(made.body) : null;
  if (!secretId) {
    // A secret Revyl made but whose answer was lost: swept now, while this claim still holds the account's build.
    reportCloudFailure("cloud.phone_release_secret_failed", { userId, code: `http_${made.status}` }, "cloud-builds");
    await sweepReleaseSecrets(env, workspace);
    await unclaimBuild(env, claim);
    return fail("phone_unavailable", "The release couldn't start right now. Try again in a moment.", 502);
  }
  await env.DB.prepare("update cloud_phone_builds set secret_ref = ? where id = ?").bind(secretId, claim).run();
  const started = await startOnRunner(env, workspace, claim, revylReleaseRecipe(app, input(secret)), build.sourceKey, { timeoutSeconds: resolvedTimeout });
  const { answer } = started;
  if (started.refused) {
    // Nothing runs, so the key leaves at once with the claim. A delete that failed ends the claim instead, so the
    // account's next build retries it (`dropEndedReleaseSecrets`).
    if (await deleteReleaseSecret(env, workspace, secretId)) await unclaimBuild(env, claim);
    else await env.DB.prepare("update cloud_phone_builds set ended_at = ?, status = 'refused', seconds = 0 where id = ? and ended_at is null").bind(now, claim).run();
  }
  logCloud("cloud.phone_revyl_release", { userId, status: answer.status, image: build.image, expo: build.expo });
  return json(answer.status < 300 ? { ...(answer.body ?? {}), build_number: choices.buildNumber } : (answer.body ?? {}), answer.status);
}
