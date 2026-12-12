import path from "node:path";
import { BRAND } from "../../desktop/src/shared/brand";
import type { AppleLocalReleaseResult } from "../../desktop/src/shared/types/iosSimulator";
import { APPLE_LOCAL_RELEASE_NOT_MAC_MESSAGE } from "../../desktop/src/main/services/apple/appleLocalRelease";

/**
 * CLI argument parsing, platform gating, and text formatting for
 * `daex apple release` on a local Mac or a peer Mac (`--machine "<Mac>"`).
 *
 * `--machine cloud` is handled earlier in `cli.ts` (`cliCloudIphone.ts`) and
 * stays 100% unchanged.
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
    if (WINDOWS_ABSOLUTE_PATH.test(trimmed)) {
      throw options.createUsageError(
        `apple release: ${flagName} "${trimmed}" is a Windows absolute path and cannot be forwarded to --machine "${options.targetMachine}". Pass a path relative to the project root instead.`,
      );
    }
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
  createUsageError: (message: string) => Error;
}): void {
  const platform = options.platform ?? process.platform;
  const targetMachine = options.targetMachine?.trim() || null;
  if (platform !== "darwin" && !targetMachine) {
    throw options.createUsageError(APPLE_LOCAL_RELEASE_NOT_MAC_MESSAGE);
  }
}

const VALUE_FLAGS: Readonly<Record<string, keyof ParsedAppleReleasePayload>> = {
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

const BOOLEAN_FLAGS: Readonly<Record<string, "install" | "exportOnly" | "testflight" | "dryRun" | "clean">> = {
  "--install": "install",
  "--export-only": "exportOnly",
  "--testflight": "testflight",
  "--dry-run": "dryRun",
  "--clean": "clean",
};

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
  },
): ParsedAppleReleasePayload {
  const { createUsageError } = options;
  const targetMachine = options.targetMachine?.trim() || null;
  const payload: ParsedAppleReleasePayload = {};
  let positionalPath: string | null = null;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === "--") {
      if (i + 1 < args.length) {
        throw createUsageError(`apple release: unexpected arguments after -- (${args.slice(i + 1).join(" ")}).`);
      }
      break;
    }

    if (token.startsWith("-")) {
      const eqIdx = token.indexOf("=");
      const flagName = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
      const inlineValue = eqIdx >= 0 ? token.slice(eqIdx + 1) : null;

      if (flagName in BOOLEAN_FLAGS) {
        const key = BOOLEAN_FLAGS[flagName]!;
        if (inlineValue !== null) {
          throw createUsageError(`apple release: ${flagName} is a boolean flag and does not take a value (got "${token}").`);
        }
        payload[key] = true;
        continue;
      }

      if (flagName in VALUE_FLAGS) {
        const key = VALUE_FLAGS[flagName]!;
        let value: string;
        if (inlineValue !== null) {
          value = inlineValue;
        } else {
          const next = args[i + 1];
          if (next === undefined || next.startsWith("-")) {
            throw createUsageError(`apple release: ${flagName} requires a value.`);
          }
          value = next;
          i += 1;
        }
        if (!value.trim()) {
          throw createUsageError(`apple release: ${flagName} requires a non-empty value.`);
        }
        const normalized = PATH_FIELDS.has(key)
          ? toWirePath(value, flagName, { targetMachine, createUsageError })
          : value.trim();
        (payload as Record<string, unknown>)[key] = normalized;
        continue;
      }

      throw createUsageError(`apple release: unknown flag "${flagName}". Run \`${BRAND.CLI} apple --help\` to see supported release flags.`);
    }

    if (positionalPath !== null || payload.path) {
      throw createUsageError(`apple release: unexpected positional argument "${token}".`);
    }
    positionalPath = toWirePath(token, "path", { targetMachine, createUsageError });
  }

  if (positionalPath && !payload.path) {
    payload.path = positionalPath;
  }

  if (payload.workspace && payload.project) {
    throw createUsageError("apple release: pass --workspace or --project, not both.");
  }
  if (payload.exportOnly && payload.testflight) {
    throw createUsageError("apple release: pass --export-only or --testflight, not both.");
  }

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
    ? `Dry run ready for ${label}${versionPart ? ` ${versionPart}` : ""}`
    : result.exportOnly
      ? `Exported signed IPA for ${label}${versionPart ? ` ${versionPart}` : ""}`
      : `Uploaded ${label}${versionPart ? ` ${versionPart}` : ""} to App Store Connect`;
  lines.push(header);
  if (result.bundleId) lines.push(`  Bundle ID:     ${result.bundleId}`);
  if (result.scheme) lines.push(`  Scheme:        ${result.scheme} (${result.configuration ?? "Release"})`);
  if (result.projectKind) lines.push(`  Project:       ${result.projectKind}${result.containerPath ? ` (${result.containerPath})` : ""}`);
  if (result.ipaPath) lines.push(`  IPA:           ${result.ipaPath}`);
  if (result.plan) {
    lines.push(`  Team key:      ${result.plan.teamName ? `${result.plan.teamName} (${result.plan.teamKeyId})` : result.plan.teamKeyId}`);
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
