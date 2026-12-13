import fs from "node:fs";
import { promises as fsp } from "node:fs";
import path from "node:path";

import { captureError } from "../../../shared/sentry/capture";
import { scrubFreeTextThenCut } from "../../../shared/sentry/scrub";
import { compareUpdateVersions } from "../../../shared/updateVersions";
import type { Logger } from "../logging/logger";
// The boot shim bundles this module, so its imports stay on small modules
// (see the note in bootShimEntry.ts).
import { readMacAppBundleInfo } from "../native/macAppBundleInfo";
import { spawnAsync } from "../shared/childProcessTree";
import { recordWentBackInUpdatePolicy, updatePolicyFilePath } from "../startupRecovery/updatePolicyCore";
import { readDiskSpace } from "./autoUpdateErrors";
import {
  createCrashReferee,
  createNodeCrashEvidenceScanner,
  type BeginBootDecision,
  type CrashReferee,
  type CrashRollbackRequest,
} from "./crashReferee";
import {
  computeFileSha512Base64,
  createCrashRefereeRollbackRunner,
  createExternalCrashRescue,
  DEFAULT_RESCUE_SPACE_HEADROOM_BYTES,
  resolveExternalRescueDir,
  resolveTrustedSystem32Tool,
  retryOnFileLock,
  type ExternalCrashRescue,
  type RescueSignaturePin,
} from "./externalCrashRescue";

const DEFAULT_MAC_TEAM_ID = "VQ372F39G6";
const DEFAULT_MAC_BUNDLE_ID = "com.ade.desktop";
const INSTALLED_INSTALLER_DIR = "installed-installer";
const INSTALLED_INSTALLER_META = "meta.json";
const FALLBACK_ARCHIVE_TIMEOUT_MS = 90_000;
const AUTHENTICODE_PROBE_TIMEOUT_MS = 60_000;
const PROBE_MAX_OUTPUT_BYTES = 32_768;

type StashedInstallerMeta = {
  version: string;
  fileName: string;
  sha512Base64: string;
  platform: NodeJS.Platform;
  arch: string;
  stashedAtMs: number;
};

export type CrashRefereeTelemetryEvent =
  | { kind: "crash_strike"; version: string; strikes: number }
  | { kind: "quarantined"; version: string; fallbackVersion: string | null; strikes: number }
  | { kind: "rollback_triggered"; version: string; restoredVersion: string | null }
  | { kind: "rollback_failed"; version: string; reason: string };

export type DesktopCrashReferee = {
  readonly crashReferee: CrashReferee;
  readonly externalRescue: ExternalCrashRescue;
  beginBoot: (pid: number) => Promise<BeginBootDecision>;
  markBootHealthy: (pid: number) => boolean;
  recordHealthyLaunchAndGc: () => Promise<void>;
  prepareFallbackBeforeUpdate: (args: {
    currentVersion: string;
    targetVersion: string;
    downloadedFilePath: string | null;
    downloadedSha512Base64: string | null;
  }) => Promise<void>;
};

/** Resolve the enclosing `.app` bundle directory on macOS, or the install dir on Windows. */
export function resolveDesktopInstallDir(
  execPath: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const trimmed = execPath.trim();
  if (!trimmed) return null;
  if (platform === "darwin") {
    const normalized = path.posix.resolve(trimmed);
    const marker = "/Contents/MacOS/";
    const idx = normalized.indexOf(marker);
    if (idx > 0) {
      const candidate = normalized.slice(0, idx);
      if (candidate.endsWith(".app")) return candidate;
    }
    return null;
  }
  if (platform === "win32") {
    return path.win32.dirname(trimmed);
  }
  return path.dirname(trimmed);
}

async function resolveSignaturePinForRunningApp(args: {
  platform: NodeJS.Platform;
  installDir: string;
  execPath: string;
  env: NodeJS.ProcessEnv;
  logger: Pick<Logger, "warn">;
}): Promise<RescueSignaturePin | null> {
  if (args.platform === "darwin") {
    const info = readMacAppBundleInfo(args.installDir);
    const bundleId = info?.id?.trim() || DEFAULT_MAC_BUNDLE_ID;
    let teamId = DEFAULT_MAC_TEAM_ID;
    const probe = await spawnAsync("/usr/bin/codesign", ["-dv", "--verbose=2", args.installDir], {
      timeout: 10_000,
      maxOutputBytes: PROBE_MAX_OUTPUT_BYTES,
      env: args.env,
    });
    const match = /^TeamIdentifier=([A-Z0-9]+)$/m.exec(probe.stderr);
    if (match?.[1] && match[1] !== "not set") {
      teamId = match[1];
    }
    return {
      kind: "macos_codesign",
      teamId,
      bundleId,
      appBundleName: path.basename(args.installDir),
    };
  }
  if (args.platform === "win32") {
    let powershell: string;
    try {
      powershell = resolveTrustedSystem32Tool("powershell", args.platform);
    } catch (error) {
      args.logger.warn("externalCrashRescue.windows_powershell_resolve_failed", {
        error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 200),
      });
      return null;
    }
    const probe = await spawnAsync(
      powershell,
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        "$sig = Get-AuthenticodeSignature -LiteralPath $env:ADE_RESCUE_APP_EXE; [Console]::Out.Write((@{ status = [string]$sig.Status; subject = [string]$sig.SignerCertificate.Subject } | ConvertTo-Json -Compress))",
      ],
      {
        timeout: AUTHENTICODE_PROBE_TIMEOUT_MS,
        maxOutputBytes: PROBE_MAX_OUTPUT_BYTES,
        env: { ...args.env, ADE_RESCUE_APP_EXE: args.execPath },
      },
    );
    if (probe.status !== 0) {
      args.logger.warn("externalCrashRescue.windows_signer_probe_failed", {
        status: probe.status,
        stderr: scrubFreeTextThenCut(probe.stderr || probe.error || "", 200),
      });
      return null;
    }
    try {
      const parsed = JSON.parse(probe.stdout.trim()) as { status?: unknown; subject?: unknown };
      if (parsed.status === "Valid" && typeof parsed.subject === "string" && parsed.subject.trim()) {
        return {
          kind: "windows_authenticode",
          publisherSubject: parsed.subject.trim(),
        };
      }
    } catch (error) {
      args.logger.warn("externalCrashRescue.windows_signer_parse_failed", {
        error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 200),
      });
    }
    return null;
  }
  return null;
}

function isSafeSingleFileName(fileName: string): boolean {
  return (
    fileName.length > 0
    && fileName !== "."
    && fileName !== ".."
    && !fileName.includes("/")
    && !fileName.includes("\\")
    && !fileName.includes("\0")
    && path.basename(fileName) === fileName
  );
}

function normalizePlatformField(raw: unknown, fallback: NodeJS.Platform): NodeJS.Platform {
  return raw === "darwin" || raw === "win32" || raw === "linux" ? raw : fallback;
}

function readStashedInstaller(
  rescueDir: string,
  platform: NodeJS.Platform,
  arch: string,
): { meta: StashedInstallerMeta; filePath: string } | null {
  const dir = path.join(rescueDir, INSTALLED_INSTALLER_DIR);
  const metaPath = path.join(dir, INSTALLED_INSTALLER_META);
  try {
    const raw = fs.readFileSync(metaPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<StashedInstallerMeta>;
    const version = typeof parsed.version === "string" ? parsed.version.trim() : "";
    const fileName = typeof parsed.fileName === "string" ? parsed.fileName.trim() : "";
    const sha512Base64 = typeof parsed.sha512Base64 === "string" ? parsed.sha512Base64.trim() : "";
    if (!version || !sha512Base64 || !isSafeSingleFileName(fileName)) {
      return null;
    }
    const filePath = path.join(dir, fileName);
    if (!fs.existsSync(filePath)) return null;
    return {
      meta: {
        version,
        fileName,
        sha512Base64,
        platform: normalizePlatformField(parsed.platform, platform),
        arch: typeof parsed.arch === "string" && parsed.arch.trim() ? parsed.arch.trim() : arch,
        stashedAtMs: typeof parsed.stashedAtMs === "number" ? parsed.stashedAtMs : 0,
      },
      filePath,
    };
  } catch {
    return null;
  }
}

async function stashIncomingInstaller(args: {
  rescueDir: string;
  version: string;
  sourcePath: string;
  sha512Base64: string | null;
  platform: NodeJS.Platform;
  arch: string;
  logger: Pick<Logger, "info" | "warn">;
}): Promise<void> {
  const stat = await fsp.stat(args.sourcePath).catch(() => null);
  if (!stat || !stat.isFile() || stat.size <= 0) return;

  try {
    const space = readDiskSpace(args.rescueDir);
    if (space.availableBytes < stat.size + DEFAULT_RESCUE_SPACE_HEADROOM_BYTES) {
      args.logger.warn("externalCrashRescue.stash_incoming_insufficient_space", {
        version: args.version,
        availableBytes: space.availableBytes,
        requiredBytes: stat.size + DEFAULT_RESCUE_SPACE_HEADROOM_BYTES,
      });
      return;
    }
  } catch {
    // Best-effort disk check; copy below still fails safely on ENOSPC.
  }

  // Always compute the true SHA-512 of the downloaded file on disk; if an
  // expected SHA-512 was provided from the update manifest, verify it matches
  // so we never persist a wrong-arch hash (e.g. Intel Mac vs arm64 latest-mac.yml).
  const actualSha512 = await computeFileSha512Base64(args.sourcePath);
  const expectedSha512 = args.sha512Base64?.trim() || null;
  if (expectedSha512 && actualSha512 !== expectedSha512) {
    args.logger.warn("externalCrashRescue.stash_incoming_sha512_mismatch", {
      version: args.version,
    });
    return;
  }

  const dir = path.join(args.rescueDir, INSTALLED_INSTALLER_DIR);
  const ext = path.extname(args.sourcePath) || (args.platform === "win32" ? ".exe" : ".zip");
  const safeVersion = args.version.replace(/[^0-9A-Za-z._-]/g, "_");
  const fileName = `daex-${safeVersion}${ext}`;
  const destPath = path.join(dir, fileName);
  const tmpPath = path.join(dir, `.${fileName}.tmp-${process.pid}`);
  const metaPath = path.join(dir, INSTALLED_INSTALLER_META);
  const metaTmp = `${metaPath}.tmp-${process.pid}`;
  await fsp.mkdir(dir, { recursive: true });
  try {
    await fsp.copyFile(args.sourcePath, tmpPath);
    await retryOnFileLock(() => fsp.rename(tmpPath, destPath));

    const meta: StashedInstallerMeta = {
      version: args.version,
      fileName,
      sha512Base64: actualSha512,
      platform: args.platform,
      arch: args.arch,
      stashedAtMs: Date.now(),
    };
    await fsp.writeFile(metaTmp, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
    await retryOnFileLock(() => fsp.rename(metaTmp, metaPath));
  } catch (error) {
    await fsp.rm(tmpPath, { force: true }).catch(() => undefined);
    await fsp.rm(metaTmp, { force: true }).catch(() => undefined);
    throw error;
  }

  // Clean up any older stashed installer file so we keep at most one.
  const entries = await fsp.readdir(dir).catch(() => [] as string[]);
  for (const entry of entries) {
    if (entry !== fileName && entry !== INSTALLED_INSTALLER_META && !entry.startsWith(".")) {
      await fsp.rm(path.join(dir, entry), { force: true }).catch(() => undefined);
    }
  }
}

export function createDesktopCrashReferee(args: {
  version: string;
  previousVersion: string | null;
  adeHome: string;
  channel: string | null;
  execPath: string;
  crashDumpsDir: string | null;
  logger: Logger;
  stopService: () => Promise<{ ok: boolean; message?: string }>;
  onTelemetry?: (event: CrashRefereeTelemetryEvent) => void;
  /**
   * Optional layer-first guard invoked before full-shell `externalCrashRescue`
   * rollback. Returning `{ handledByLayerQuarantine: true }` quarantines the
   * active layer and triggers a clean relaunch instead of rolling back the
   * immutable shell binary.
   */
  onBeforeNativeRollback?: (request: CrashRollbackRequest) => Promise<{ handledByLayerQuarantine: boolean }>;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
}): DesktopCrashReferee | null {
  const platform = args.platform ?? process.platform;
  const arch = args.arch ?? process.arch;
  if (platform !== "darwin" && platform !== "win32") return null;
  const installDir = resolveDesktopInstallDir(args.execPath, platform);
  if (!installDir) return null;

  const env = args.env ?? process.env;
  const rescueDir = resolveExternalRescueDir({
    platform,
    env,
    adeHome: args.adeHome,
    channel: args.channel,
  });

  const externalRescue = createExternalCrashRescue({
    rescueDir,
    installDir,
    platform,
    env,
    stopService: args.stopService,
    logger: args.logger,
  });

  const scanner = createNodeCrashEvidenceScanner({
    platform,
    crashpadDirs: args.crashDumpsDir ? [args.crashDumpsDir] : [],
    appProcessNames: ["ADE", "DAEX"],
    logger: args.logger,
  });

  const shellRollbackRunner = createCrashRefereeRollbackRunner(externalRescue);
  const rollbackRunner = args.onBeforeNativeRollback
    ? {
      async executeRollback(request: CrashRollbackRequest) {
        const layerDecision = await args.onBeforeNativeRollback!(request);
        if (layerDecision.handledByLayerQuarantine) {
          return {
            ok: true,
            rolledBack: true,
            reason: "layer_quarantined_relaunch",
            restoredVersion: null,
          };
        }
        return await shellRollbackRunner.executeRollback(request);
      },
    }
    : shellRollbackRunner;

  const crashReferee = createCrashReferee({
    stateDir: rescueDir,
    updatePolicyPath: updatePolicyFilePath(env),
    crashEvidenceScanner: scanner,
    rollbackRunner,
    // Compare composite layer boot keys (`shellVersion#layerId`) as opaque
    // identities so `1.2.100#layerA` never compares equal to builtin `1.2.100`.
    versionsEqual: (left, right) => {
      if (left.includes("#") || right.includes("#")) {
        return left.trim() === right.trim();
      }
      return left.trim().replace(/^v/i, "") === right.trim().replace(/^v/i, "");
    },
    quarantineWriter: {
      quarantineVersion: ({ version, fallbackVersion, strikeCount, reason }) => {
        try {
          recordWentBackInUpdatePolicy({
            fromVersion: version,
            toVersion: fallbackVersion ?? version,
            reason,
            env,
            logger: args.logger,
          });
        } catch (error) {
          args.logger.error("crashReferee.quarantine_policy_write_failed", {
            version,
            error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 300),
          });
          captureError(error, {
            level: "error",
            tags: { area: "auto_update", step: "crash_referee_quarantine" },
            fingerprint: ["auto_update", "crash_referee_quarantine_write_failed"],
          });
        }
        args.onTelemetry?.({
          kind: "quarantined",
          version,
          fallbackVersion,
          strikes: strikeCount,
        });
      },
    },
    logger: args.logger,
  });

  return {
    crashReferee,
    externalRescue,
    async beginBoot(pid: number): Promise<BeginBootDecision> {
      const decision = await crashReferee.beginBoot({
        version: args.version,
        previousVersion: args.previousVersion,
        pid,
      });
      if (decision.evaluation.outcome === "crash_strike_recorded") {
        args.onTelemetry?.({
          kind: "crash_strike",
          version: args.version,
          strikes: decision.evaluation.strikes,
        });
      } else if (decision.action === "rolled_back") {
        args.onTelemetry?.({
          kind: "rollback_triggered",
          version: args.version,
          restoredVersion: decision.rollbackResult?.restoredVersion ?? null,
        });
        captureError(new Error(`Crash referee rolled back ${args.version}`), {
          level: "warning",
          tags: {
            area: "auto_update",
            step: "crash_referee_rollback",
            outcome: "rolled_back",
          },
          fingerprint: ["auto_update", "crash_referee_rolled_back"],
          extra: {
            brokenVersion: args.version,
            restoredVersion: decision.rollbackResult?.restoredVersion ?? null,
            strikes: decision.evaluation.strikes,
          },
        });
      } else if (decision.action === "rollback_failed") {
        const reason = decision.rollbackResult?.reason ?? "unknown";
        args.onTelemetry?.({
          kind: "rollback_failed",
          version: args.version,
          reason,
        });
        captureError(new Error(`Crash referee rollback failed (${reason})`), {
          level: "error",
          tags: {
            area: "auto_update",
            step: "crash_referee_rollback",
            outcome: "rollback_failed",
            reason,
          },
          fingerprint: ["auto_update", "crash_referee_rollback_failed", reason],
          extra: {
            brokenVersion: args.version,
            reason,
            detail: decision.rollbackResult?.detail
              ? scrubFreeTextThenCut(decision.rollbackResult.detail, 300)
              : null,
          },
        });
      }
      return decision;
    },

    markBootHealthy(pid: number): boolean {
      try {
        crashReferee.markBootHealthy({ version: args.version, pid });
        return true;
      } catch (error) {
        args.logger.warn("crashReferee.mark_boot_healthy_failed", {
          error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 300),
        });
        captureError(error, {
          level: "warning",
          tags: { area: "auto_update", step: "crash_referee_mark_healthy" },
          fingerprint: ["auto_update", "crash_referee_mark_healthy_failed"],
        });
        return false;
      }
    },

    async recordHealthyLaunchAndGc(): Promise<void> {
      try {
        await externalRescue.recordHealthyLaunch({ version: args.version });
        await externalRescue.gcExpiredPayloads();
      } catch (error) {
        args.logger.warn("externalCrashRescue.healthy_launch_gc_failed", {
          error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 300),
        });
        captureError(error, {
          level: "warning",
          tags: { area: "auto_update", step: "external_rescue_gc" },
          fingerprint: ["auto_update", "external_rescue_gc_failed"],
        });
      }
    },

    async prepareFallbackBeforeUpdate({
      currentVersion,
      targetVersion,
      downloadedFilePath,
      downloadedSha512Base64,
    }): Promise<void> {
      // Fail-open and non-blocking: staging failures must NEVER wedge an update.
      try {
        const existing = externalRescue.readManifest().fallbackPayload;
        if (existing && compareUpdateVersions(existing.version, currentVersion) === 0) {
          await externalRescue.beginProbation({
            candidateVersion: targetVersion,
            fallbackVersion: currentVersion,
          });
        } else {
          const pin = await resolveSignaturePinForRunningApp({
            platform,
            installDir,
            execPath: args.execPath,
            env,
            logger: args.logger,
          });
          if (pin) {
            let stagedOk = false;
            const stashed = readStashedInstaller(rescueDir, platform, arch);
            if (stashed && compareUpdateVersions(stashed.meta.version, currentVersion) === 0) {
              const staged = await externalRescue.stageFallbackPayload({
                version: currentVersion,
                sourcePath: stashed.filePath,
                expectedSha512Base64: stashed.meta.sha512Base64,
                signaturePin: pin,
                candidateVersion: targetVersion,
              });
              if (staged.ok) {
                stagedOk = true;
              } else {
                args.logger.warn("externalCrashRescue.stage_from_stash_failed", {
                  currentVersion,
                  targetVersion,
                  reason: staged.reason,
                  detail: scrubFreeTextThenCut(staged.detail, 300),
                });
              }
            }
            if (!stagedOk && platform === "darwin") {
              // Archive the verified running `.app` bundle via `ditto` into a temp ZIP,
              // check free space first, then stage into external rescue cache.
              let enoughSpace = true;
              try {
                const space = readDiskSpace(rescueDir);
                // Require at least 1.5 GiB free before running ditto on macOS.
                if (space.availableBytes < 1536 * 1024 * 1024) {
                  enoughSpace = false;
                  args.logger.info("externalCrashRescue.mac_archive_skipped_low_space", {
                    availableBytes: space.availableBytes,
                  });
                }
              } catch {
                // Best-effort preflight; stageFallbackPayload checks space too.
              }
              if (enoughSpace) {
                const tmpZip = path.join(rescueDir, `.fallback-${currentVersion.replace(/[^0-9A-Za-z._-]/g, "_")}-${process.pid}.zip`);
                try {
                  await fsp.mkdir(rescueDir, { recursive: true });
                  const archived = await spawnAsync(
                    "/usr/bin/ditto",
                    ["-c", "-k", "--sequesterRsrc", "--keepParent", installDir, tmpZip],
                    { timeout: FALLBACK_ARCHIVE_TIMEOUT_MS, maxOutputBytes: PROBE_MAX_OUTPUT_BYTES, env },
                  );
                  if (archived.status === 0) {
                    const sha512 = await computeFileSha512Base64(tmpZip);
                    const staged = await externalRescue.stageFallbackPayload({
                      version: currentVersion,
                      sourcePath: tmpZip,
                      expectedSha512Base64: sha512,
                      signaturePin: pin,
                      candidateVersion: targetVersion,
                    });
                    if (!staged.ok) {
                      args.logger.warn("externalCrashRescue.mac_stage_failed", {
                        currentVersion,
                        targetVersion,
                        reason: staged.reason,
                        detail: scrubFreeTextThenCut(staged.detail, 300),
                      });
                    }
                  } else {
                    args.logger.warn("externalCrashRescue.mac_archive_failed", {
                      status: archived.status,
                      stderr: scrubFreeTextThenCut(archived.stderr || archived.error || "", 200),
                    });
                  }
                } finally {
                  await fsp.rm(tmpZip, { force: true }).catch(() => undefined);
                }
              }
            }
          }
        }
      } catch (error) {
        args.logger.warn("externalCrashRescue.stage_before_update_failed", {
          currentVersion,
          targetVersion,
          error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 300),
        });
        captureError(error, {
          level: "warning",
          tags: { area: "auto_update", step: "external_rescue_stage" },
          fingerprint: ["auto_update", "external_rescue_stage_failed"],
        });
      }

      // Best-effort: stash the incoming target installer so the NEXT update
      // (especially on Windows) has a verified fallback installer ready.
      if (downloadedFilePath) {
        try {
          await stashIncomingInstaller({
            rescueDir,
            version: targetVersion,
            sourcePath: downloadedFilePath,
            sha512Base64: downloadedSha512Base64,
            platform,
            arch,
            logger: args.logger,
          });
        } catch (error) {
          args.logger.warn("externalCrashRescue.stash_incoming_failed", {
            targetVersion,
            error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 300),
          });
          captureError(error, {
            level: "warning",
            tags: { area: "auto_update", step: "external_rescue_stash_incoming" },
            fingerprint: ["auto_update", "external_rescue_stash_incoming_failed"],
          });
        }
      }
    },
  };
}
