import path from "node:path";
import { BRAND } from "../../desktop/src/shared/brand";
import type { AppleLocalReleaseResult } from "../../desktop/src/shared/types/iosSimulator";
import { APPLE_LOCAL_RELEASE_NOT_MAC_MESSAGE } from "../../desktop/src/main/services/apple/appleLocalRelease";
import { appStoreConnectAllowsCloud, normalizeAppStoreConnectProjectKey } from "../../desktop/src/shared/appStoreConnect";
import { parseStrictFlags } from "./cliStrictFlags";
import { CLOUD_RELEASE_ARGS } from "../../account-directory/src/cloud/contract";
import { CLOUD_BUILD_CONFIGURATION, CLOUD_XCODE_VERSION } from "../../desktop/src/shared/cloudPhone";
import { appRecordChecks, isPlaceholderBundleId, type AscAppRecordLookup } from "../../desktop/src/main/services/appStoreConnect/ascAppRecordLookup";

/**
 * CLI argument parsing, platform gating, and text formatting for
 * `daex apple release` on a local Mac or a peer Mac (`--machine "<Mac>"`).
 *
 * `--machine cloud` is handled earlier in `cli.ts` (`cliCloudIphone.ts`) and
 * uses the same explicit action guard.
 */

export type ParsedAppleReleasePayload = {
  path?: string;
  scheme?: string;
  workspace?: string;
  project?: string;
  configuration?: string;
  bundleId?: string;
  teamId?: string;
  team?: string;
  buildNumber?: string;
  outDir?: string;
  install?: boolean;
  exportOnly?: boolean;
  testflight?: boolean;
  dryRun?: boolean;
  clean?: boolean;
};

const WINDOWS_ABSOLUTE_PATH = /^(?:[A-Za-z]:[\\/]|\\\\[^\\])/;

function toWirePath(
  value: string,
  flagName: string,
  options: { targetMachine: string | null; createUsageError: (msg: string) => Error },
): string {
  const trimmed = value.trim();
  if (options.targetMachine && (WINDOWS_ABSOLUTE_PATH.test(trimmed) || path.posix.isAbsolute(trimmed))) {
    throw options.createUsageError(
      `apple release: ${flagName} "${trimmed}" is an absolute path on this computer and cannot be forwarded to --machine "${options.targetMachine}". Pass a path relative to the project root instead.`,
    );
  }
  if (path.isAbsolute(trimmed)) return trimmed;
  return trimmed.split(path.sep).join("/").replace(/\\/g, "/");
}

/**
 * Refuse local `daex apple release` on Windows/Linux when no `--machine` is
 * specified. When `--machine "<Mac>"` is specified from Windows/Linux, allow
 * plan construction so `runOnMachine` forwards the release to the peer Mac.
 */
export function assertAppleReleasePlatform(options: {
  targetMachine?: string | null;
  platform?: NodeJS.Platform;
  dryRun?: boolean;
  createUsageError: (message: string) => Error;
}): void {
  const platform = options.platform ?? process.platform;
  const targetMachine = options.targetMachine?.trim() || null;
  if (platform !== "darwin" && !targetMachine) {
    throw options.createUsageError(options.dryRun
      ? `A full release dry run reads the project's Xcode signing settings, so it runs on a Mac: \`${BRAND.CLI} apple release --dry-run --machine "<Mac>"\`. `
        + `From here, \`${BRAND.CLI} apple release --machine cloud --dry-run\` checks App Store Connect, the team and the bundle ID without building.`
      : APPLE_LOCAL_RELEASE_NOT_MAC_MESSAGE);
  }
}

const VALUE_FLAGS: Readonly<Record<string, string>> = {
  "--path": "path",
  "--app-dir": "path",
  "--scheme": "scheme",
  "--workspace": "workspace",
  "--project": "project",
  "--configuration": "configuration",
  "--config": "configuration",
  "--bundle-id": "bundleId",
  "--team-id": "teamId",
  "--team": "team",
  "--build-number": "buildNumber",
  "--out-dir": "outDir",
  "--out": "outDir",
};

const BOOLEAN_FLAGS: Readonly<Record<string, string>> = {
  "--install": "install",
  "--export-only": "exportOnly",
  "--upload": "testflight",
  "--testflight": "testflight",
  "--dry-run": "dryRun",
  "--clean": "clean",
};

function requireReleaseAction(flags: ParsedAppleReleasePayload, createUsageError: (message: string) => Error): void {
  if (flags.testflight || flags.exportOnly || flags.dryRun) return;
  throw createUsageError(
    "apple release archives the app and uploads it to TestFlight. "
    + "Choose --upload (alias --testflight), --export-only (Mac only), or --dry-run. "
    + `To give up a simulator lease, use ${BRAND.CLI} apple lease release. Use ${BRAND.CLI} apple shutdown to end the session or ${BRAND.CLI} apple stop to power off the device.`,
  );
}

const PATH_FIELDS: ReadonlySet<keyof ParsedAppleReleasePayload> = new Set([
  "path",
  "workspace",
  "project",
  "outDir",
]);

/**
 * Strictly parse `daex apple release` flags.
 * Rejects missing flag values, malformed boolean flags (`--dry-run=true`),
 * unknown flags, and unexpected leftover arguments so a typo can NEVER
 * silently turn a `--dry-run` or `--export-only` into a real App Store upload.
 */
export function parseAppleReleaseFlags(
  args: string[],
  options: {
    targetMachine?: string | null;
    createUsageError: (message: string) => Error;
    /** Refuses a plain word that names no folder here (`--dry-run now`): exit 2, before the Mac check. */
    checkFolderWord?: (word: string) => void;
  },
): ParsedAppleReleasePayload {
  const { createUsageError } = options;
  const targetMachine = options.targetMachine?.trim() || null;
  const parsed = parseStrictFlags("apple release", args, { values: VALUE_FLAGS, booleans: BOOLEAN_FLAGS }, {
    createUsageError,
    // Another Mac's folders aren't here to look at.
    ...(options.checkFolderWord && !targetMachine ? { onPositional: options.checkFolderWord } : {}),
    onValue: (key, value, flag) => (PATH_FIELDS.has(key as keyof ParsedAppleReleasePayload)
      ? toWirePath(value, flag, { targetMachine, createUsageError })
      : value),
  });
  if (parsed.positional && parsed.values.path) {
    throw createUsageError("apple release: pass the app folder as an argument or with --path, not both.");
  }
  const payload: ParsedAppleReleasePayload = { ...parsed.values, ...parsed.flags };
  if (parsed.positional) payload.path = toWirePath(parsed.positional, "path", { targetMachine, createUsageError });
  if (payload.workspace && payload.project) {
    throw createUsageError("apple release: pass --workspace or --project, not both.");
  }
  if (payload.exportOnly && payload.testflight) {
    throw createUsageError("apple release: pass --export-only or --upload (--testflight), not both.");
  }
  requireReleaseAction(payload, createUsageError);
  return payload;
}

/** Human-readable `--text` summary for `daex apple release`. */
export function formatAppleReleaseText(raw: unknown): string {
  const result = raw as Partial<AppleLocalReleaseResult> | null | undefined;
  if (!result || typeof result !== "object") {
    return `${BRAND.NAME} apple release finished.`;
  }
  const lines: string[] = [];
  const label = result.appName || result.scheme || "App";
  const versionPart = [
    result.version ? `v${result.version}` : null,
    result.buildNumber ? `(${result.buildNumber})` : null,
  ].filter(Boolean).join(" ");
  const header = result.dryRun
    ? `${result.ok === false ? "Dry run found problems for" : "Dry run ready for"} ${label}${versionPart ? ` ${versionPart}` : ""}`
    : result.exportOnly
      ? `Exported signed IPA for ${label}${versionPart ? ` ${versionPart}` : ""}`
      : `Uploaded ${label}${versionPart ? ` ${versionPart}` : ""} to App Store Connect`;
  lines.push(header);
  if (result.bundleId) lines.push(`  Bundle ID:     ${result.bundleId}`);
  if (result.scheme) lines.push(`  Scheme:        ${result.scheme} (${result.configuration ?? "Release"})`);
  if (result.projectKind) lines.push(`  Project:       ${result.projectKind}${result.containerPath ? ` (${result.containerPath})` : ""}`);
  if (result.ipaPath) lines.push(`  IPA:           ${result.ipaPath}`);
  if (Array.isArray(result.checks) && result.checks.length > 0) {
    const mark: Record<string, string> = { pass: "✓", warn: "!", fail: "✗", skip: "-" };
    lines.push("", "Preflight:");
    for (const entry of result.checks) lines.push(`  ${mark[entry.status] ?? "?"} ${entry.label}: ${entry.detail}`);
    lines.push("");
  }
  if (result.plan) {
    if (result.plan.teamKeyId) {
      lines.push(`  Team key:      ${result.plan.teamName ? `${result.plan.teamName} (${result.plan.teamKeyId})` : result.plan.teamKeyId}`);
    }
    lines.push(`  Destination:   ${result.plan.exportDestination} (${result.plan.exportMethod})`);
    if (result.plan.needsJsInstall) lines.push("  Prep:          will install JS dependencies");
    if (result.plan.needsPrebuild) lines.push("  Prep:          will run expo prebuild --platform ios --no-install");
    if (result.plan.needsPodInstall) lines.push("  Prep:          will run pod install");
  }
  if (typeof result.elapsedMs === "number") {
    lines.push(`  Elapsed:       ${(result.elapsedMs / 1000).toFixed(1)}s`);
  }
  if (Array.isArray(result.warnings) && result.warnings.length > 0) {
    lines.push("", "Warnings:");
    for (const warning of result.warnings) lines.push(`  - ${warning}`);
  }
  if (Array.isArray(result.nextSteps) && result.nextSteps.length > 0) {
    lines.push("", "Next steps:");
    for (const step of result.nextSteps) lines.push(`  - ${step}`);
  }
  return lines.join("\n");
}

/** What `daex apple release --machine cloud` sends to `cloud_phone.release`. */
export type ParsedCloudAppleRelease = {
  path?: string;
  scheme?: string;
  configuration?: string;
  xcode?: string;
  clean?: boolean;
  buildNumber?: string;
  /** The Apple Developer team ID the cloud signs for (`DEVELOPMENT_TEAM`). */
  team?: string;
  bundleId?: string;
  /** Check App Store Connect, the team and the bundle ID here; build and upload nothing. */
  dryRun?: boolean;
};

const CLOUD_RELEASE_VALUE_FLAGS: Readonly<Record<string, string>> = {
  "--path": "path",
  "--app-dir": "path",
  "--scheme": "scheme",
  "--target": "scheme",
  "--configuration": "configuration",
  "--config": "configuration",
  "--xcode": "xcode",
  "--build-number": "buildNumber",
  "--team-id": "team",
  "--bundle-id": "bundleId",
};

/** Mac-only release flags: named in the refusal so the agent knows where to run them. */
const CLOUD_RELEASE_MAC_ONLY = new Set(["--export-only", "--workspace", "--project", "--out-dir", "--out", "--install"]);

/** A 10-character Apple Developer team ID (`DEVELOPMENT_TEAM`), as opposed to an App Store Connect team name/issuer. */
const DEVELOPER_TEAM_ID = /^[A-Z0-9]{10}$/;

/**
 * Strictly parse `daex apple release --machine cloud`. Every token is a known
 * flag, its value, or nothing: `--dryrun`, `--no-upload`, a missing `--team`
 * value or a stray word stop the command (exit 2) instead of starting a real
 * App Store upload.
 */
export function parseCloudAppleReleaseFlags(
  args: readonly string[],
  options: { createUsageError: (message: string) => Error; ownLaneId?: string | null },
): ParsedCloudAppleRelease {
  const { createUsageError } = options;
  const command = "apple release --machine cloud";
  const parsed = parseStrictFlags(command, args, {
    values: { ...CLOUD_RELEASE_VALUE_FLAGS, "--team": "team", "--lane": "lane", "--lane-id": "lane" },
    booleans: { "--clean": "clean", "--upload": "testflight", "--testflight": "testflight", "--dry-run": "dryRun" },
    refused: Object.fromEntries([...CLOUD_RELEASE_MAC_ONLY].map((flag) => [
      flag,
      `${BRAND.CLI} apple release ${flag} is only supported on a local or paired Mac, not --machine cloud. Run without --machine cloud (or pass --machine "<Mac>").`,
    ])),
  }, {
    createUsageError,
    positional: "none",
    positionalHint: "Pass the app folder with --path.",
    onValue: (key, value, flag) => {
      if (key === "lane") {
        // Only this chat's own lane: the cloud packs this checkout, never another lane's.
        if (!options.ownLaneId || value !== options.ownLaneId) {
          throw createUsageError(`${command} packs this checkout; --lane ${value} is not this shell's lane. Run it from that lane's worktree instead.`);
        }
        return null;
      }
      if (key === "team" && !DEVELOPER_TEAM_ID.test(value)) {
        // On a Mac `--team` picks the App Store Connect key; the cloud signs with
        // the account's default key and takes only an Apple Developer team ID.
        throw createUsageError(
          `${command}: ${flag} "${value}" is not an Apple Developer team ID. ${BRAND.CLOUD_NAME} releases sign with your default App Store Connect team; `
          + "pass --team-id <10-character Developer team ID> for DEVELOPMENT_TEAM, or release on a Mac (--machine \"<Mac>\") to pick another App Store Connect team.",
        );
      }
      // The cloud is a remote target too: an absolute path from this computer means nothing there.
      return key === "path" ? toWirePath(value, flag, { targetMachine: "cloud", createUsageError }) : value;
    },
  });
  requireReleaseAction(parsed.flags, createUsageError);
  const flags = parsed.flags;
  return {
    ...(parsed.values as Omit<ParsedCloudAppleRelease, "clean" | "dryRun">),
    ...(flags.clean ? { clean: true } : {}),
    ...(flags.dryRun ? { dryRun: true } : {}),
  };
}

type CloudReleaseCheck = { label: string; status: "pass" | "warn" | "fail" | "skip"; detail: string };

/**
 * `apple release --machine cloud --dry-run`: what a cloud release would sign
 * and upload, read here with nothing built or sent. The App Store Connect
 * connection and the team the cloud signs with (`cloudReleaseTeamRefusal`),
 * the app and its bundle ID. A full dry run (signing settings, the archive)
 * needs Xcode, so it stays on a Mac (`--machine "<Mac>"`).
 */
export function cloudReleaseDryRunResult(input: {
  ascStatus: unknown;
  projectKeys: readonly string[];
  app: { root: string | null; stack: string; bundleIdentifier: string | null } | null;
  bundleIdFlag: string | null;
  teamIdFlag: string | null;
  buildNumberFlag?: string | null;
  schemeFlag?: string | null;
  configurationFlag?: string | null;
  xcodeFlag?: string | null;
  /** Apple's read-only answer for the bundle ID (`lookupAscAppRecord`); null when it wasn't asked. */
  appRecord?: AscAppRecordLookup | null;
  /** An Expo app's `expo.ios.appleTeamId` from app.json, which prebuild turns into the signing team. */
  expoAppleTeamId?: string | null;
  /** The Expo app's team may come from app.config.* or a committed ios/ project, which only the build reads. */
  expoTeamElsewhere?: boolean;
}): Record<string, unknown> {
  const checks: CloudReleaseCheck[] = [];
  // The same rules the brain and the server apply to a real cloud release (`CLOUD_RELEASE_ARGS`).
  const rule = (field: keyof typeof CLOUD_RELEASE_ARGS, value: string | null): string | null =>
    value && !CLOUD_RELEASE_ARGS[field].pattern.test(value) ? CLOUD_RELEASE_ARGS[field].words : null;
  const app = input.app;
  checks.push(!app || app.stack === "other"
    ? { label: "App", status: "fail", detail: "No iOS or Expo app here. Pass --path <app folder>." }
    : app.stack === "monorepo-multi-target"
      ? { label: "App", status: "fail", detail: `${app.root ?? "This folder"} holds several apps. Pass --path <app folder>.` }
      : { label: "App", status: "pass", detail: `${app.root ?? "?"} (${app.stack})` });
  const bundleId = input.bundleIdFlag ?? app?.bundleIdentifier ?? null;
  const badBundleId = rule("bundleId", bundleId);
  // The cloud build checks the app's own bundle ID against the one asked for.
  const mismatched = input.bundleIdFlag && app?.bundleIdentifier && input.bundleIdFlag !== app.bundleIdentifier;
  checks.push(!bundleId
    ? { label: "Bundle ID", status: "fail", detail: "None found. Set ios.bundleIdentifier (Expo) or PRODUCT_BUNDLE_IDENTIFIER, or pass --bundle-id." }
    : badBundleId
      ? { label: "Bundle ID", status: "fail", detail: `${bundleId}: ${badBundleId}` }
      : mismatched
        ? { label: "Bundle ID", status: "fail", detail: `The app's bundle ID is ${app!.bundleIdentifier}, not ${input.bundleIdFlag}.` }
        : isPlaceholderBundleId(bundleId)
          ? { label: "Bundle ID", status: "fail", detail: `${bundleId} is a starter placeholder. Pick your own bundle ID before releasing.` }
          : { label: "Bundle ID", status: "pass", detail: bundleId });
  if (input.schemeFlag) {
    checks.push({ label: "Scheme", status: "skip", detail: `${input.schemeFlag}: not checked here. The cloud build stops when the app has no scheme of this name.` });
  }
  if (input.configurationFlag && !CLOUD_BUILD_CONFIGURATION.test(input.configurationFlag)) {
    checks.push({ label: "Configuration", status: "fail", detail: `${input.configurationFlag}: a build configuration's name (Debug, Release, or the project's own): letters, digits, _ or -.` });
  }
  if (input.xcodeFlag && !CLOUD_XCODE_VERSION.test(input.xcodeFlag)) {
    checks.push({ label: "Xcode", status: "fail", detail: `${input.xcodeFlag}: an Xcode version like 27.2.` });
  }
  const buildNumber = input.buildNumberFlag ?? null;
  const badBuildNumber = rule("buildNumber", buildNumber);
  checks.push(!buildNumber
    ? { label: "Build number", status: "skip", detail: "set by the cloud build (pass --build-number to choose it)" }
    : badBuildNumber
      ? { label: "Build number", status: "fail", detail: `${buildNumber}: ${badBuildNumber}` }
      : { label: "Build number", status: "pass", detail: buildNumber });
  const refusal = cloudReleaseTeamRefusal(input.ascStatus, input.projectKeys);
  const status = input.ascStatus && typeof input.ascStatus === "object" ? input.ascStatus as { teams?: unknown } : null;
  const teams = Array.isArray(status?.teams) ? status.teams as Array<{ teamName?: unknown; isDefault?: unknown }> : [];
  const defaultTeam = teams.find((team) => team.isDefault === true) ?? teams[0];
  const teamLabel = typeof defaultTeam?.teamName === "string" && defaultTeam.teamName ? defaultTeam.teamName : "your default team";
  const bundleIdOk = checks.find((check) => check.label === "Bundle ID")?.status === "pass";
  // Never a pass without Apple's answer: the key, the bundle ID and the app record are asked of App Store Connect.
  const decided = !refusal && bundleIdOk && bundleId
    ? appRecordChecks(input.appRecord ?? { state: "unchecked", reason: "App Store Connect wasn't asked", keyRefused: false }, bundleId, teamLabel)
    : null;
  if (decided) {
    const index = checks.findIndex((check) => check.label === "Bundle ID");
    checks.splice(index, 1, { label: "Bundle ID", ...decided.bundleId }, { label: "App in App Store Connect", ...decided.appRecord });
  } else {
    // Unasked is never a pass: a well-formed ID Apple wasn't asked about says so.
    const index = checks.findIndex((check) => check.label === "Bundle ID" && check.status === "pass");
    if (index >= 0) checks[index] = { label: "Bundle ID", status: "warn", detail: `${bundleId} (not checked with Apple)` };
    checks.push({ label: "App in App Store Connect", status: "skip", detail: refusal ? "Needs App Store Connect." : "Needs a valid bundle ID." });
  }
  checks.push(refusal
    ? { label: "App Store Connect", status: "fail", detail: refusal }
    : decided
      ? { label: "App Store Connect", ...decided.appStoreConnect }
      : { label: "App Store Connect", status: "skip", detail: `signs with ${teamLabel}; not checked with Apple without a valid bundle ID` });
  const badTeam = rule("team", input.teamIdFlag);
  const expo = app?.stack === "expo-go-compatible" || app?.stack === "native-expo";
  checks.push(input.teamIdFlag
    ? badTeam
      ? { label: "Developer team", status: "fail", detail: `${input.teamIdFlag}: ${badTeam}` }
      : { label: "Developer team", status: "pass", detail: `${input.teamIdFlag} (from --team-id)` }
    : expo
      // A committed ios/ project or app.config decides the team in the build, over app.json.
      ? input.expoTeamElsewhere
        ? { label: "Developer team", status: "skip", detail: "read from app.config or the ios project during the build (pass --team-id to choose it)" }
        : input.expoAppleTeamId
          ? rule("team", input.expoAppleTeamId)
            ? { label: "Developer team", status: "fail", detail: `ios.appleTeamId "${input.expoAppleTeamId}" in app.json: ${rule("team", input.expoAppleTeamId)}` }
            : { label: "Developer team", status: "pass", detail: `${input.expoAppleTeamId} (ios.appleTeamId in app.json)` }
        // The cloud build stops without a team; an Expo app names it in app.json.
        : { label: "Developer team", status: "fail", detail: "This Expo app doesn't name its Apple team. Add ios.appleTeamId to app.json, or pass --team-id. Your agent can look the team ID up for you (developer.apple.com › Membership)." }
      : { label: "Developer team", status: "skip", detail: "read from the Xcode project during the build (pass --team-id to choose it)" });
  const ok = checks.every((check) => check.status !== "fail");
  return {
    ok,
    dryRun: true,
    appName: app?.root ? path.basename(app.root) : null,
    bundleId,
    checks,
    warnings: ["Signing is checked only by a real build; a Mac dry run (--machine \"<Mac>\") also reads the project's signing settings."],
    nextSteps: ok
      ? [`${BRAND.CLI} apple release --upload --machine cloud (builds, signs and uploads to App Store Connect)`]
      : ["Fix the failed checks above, then run the dry run again."],
  };
}

type AscTeamSummary = { id?: unknown; teamName?: unknown; keyId?: unknown; isDefault?: unknown };

/**
 * A cloud release signs with the account's default App Store Connect key (the
 * server reads only that one). When this project is bound to another team in
 * Settings, a cloud release would sign and upload with the wrong team, so it
 * is refused with the two ways that work. Null when the release may go on.
 * `status` is `app_store_connect.getStatus`; `projectKeys` from
 * `resolveProjectKeysForRoot` (the same keys a Mac release resolves).
 */
export function cloudReleaseTeamRefusal(status: unknown, projectKeys: readonly string[]): string | null {
  if (!status || typeof status !== "object") {
    return `Couldn't read which App Store Connect team this project uses, so nothing was uploaded. Try again, or release on a Mac with --machine "<Mac>".`;
  }
  const record = status as { connected?: unknown; offHere?: unknown; storage?: unknown; where?: unknown; teams?: unknown; projectTeams?: unknown };
  // Unconfirmed is refused, never assumed fine: a status that can't be read
  // here (withheld, unreadable teams) says nothing about which key the cloud
  // would sign with.
  if (record.connected !== true && record.offHere !== true) {
    return `${BRAND.NAME} couldn't confirm your App Store Connect connection and teams on this computer, so nothing was uploaded. `
      + `Connect it (${BRAND.CLI} integrations connect appstore), or release on a Mac with --machine "<Mac>".`;
  }
  if (record.storage === "device") {
    return `Your App Store Connect key is saved only on this computer, so ${BRAND.CLOUD_NAME} can't use it. Sign in to ${BRAND.NAME}, then reconnect it (${BRAND.CLI} integrations connect appstore). Nothing was uploaded.`;
  }
  if (!appStoreConnectAllowsCloud(record)) {
    return `Your App Store Connect key isn't available on ${BRAND.CLOUD_NAME}. Check Settings › Integrations › App Store Connect › Computers. Nothing was uploaded.`;
  }
  // No readable team list (App Store Connect off on this computer, or an older
  // status): the project's binding can't be checked, so the release can't go.
  if (!Array.isArray(record.teams) || record.teams.length === 0) {
    return `${BRAND.NAME} couldn't read your App Store Connect teams on this computer, so it can't confirm which team this project uses; nothing was uploaded. `
      + `Turn App Store Connect on for this computer in ${BRAND.NAME} Settings, or release on a Mac with --machine "<Mac>".`;
  }
  const teams = record.teams as AscTeamSummary[];
  if (teams.length === 1) return null;
  const defaultTeam = teams.find((team) => team.isDefault === true) ?? teams[0]!;
  const bindings = record.projectTeams && typeof record.projectTeams === "object" ? record.projectTeams as Record<string, unknown> : {};
  const normalizedBindings = new Map<string, string>();
  for (const [key, teamId] of Object.entries(bindings)) {
    if (typeof teamId === "string") normalizedBindings.set(normalizeAppStoreConnectProjectKey(key), teamId.trim().toLowerCase());
  }
  let boundId: string | null = null;
  for (const key of projectKeys) {
    const hit = normalizedBindings.get(normalizeAppStoreConnectProjectKey(key));
    if (hit) {
      boundId = hit;
      break;
    }
  }
  if (!boundId || boundId === String(defaultTeam.id ?? "").trim().toLowerCase()) return null;
  const bound = teams.find((team) => String(team.id ?? "").trim().toLowerCase() === boundId);
  const label = (team: AscTeamSummary | undefined, fallback: string): string =>
    typeof team?.teamName === "string" && team.teamName ? team.teamName : fallback;
  return `This project is bound to the App Store Connect team "${label(bound, boundId)}", but ${BRAND.CLOUD_NAME} releases sign with your default team `
    + `"${label(defaultTeam, String(defaultTeam.id ?? "default"))}". Nothing was uploaded. Release on a Mac (${BRAND.CLI} apple release --upload --machine "<Mac>"), which uses the bound team, `
    + `or make "${label(bound, boundId)}" the default in ${BRAND.NAME} Settings › Integrations › App Store Connect.`;
}
