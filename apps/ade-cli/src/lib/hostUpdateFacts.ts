import fs from "node:fs";
import path from "node:path";
import { compareUpdateVersions } from "../../../desktop/src/shared/updateVersions";
import { scrubFreeTextThenCut } from "../../../desktop/src/shared/sentry/scrub";
import { readUpdateBlockHolders, readUpdateBlockMessage, UPDATE_BLOCK_REFUSED_KIND } from "../../../desktop/src/shared/updateBlock";
import type { SyncHostUpdateBlock, SyncPeerMetadata } from "../../../desktop/src/shared/types/sync";
import { readInstalledDesktopAppVersion } from "../../../desktop/src/main/services/native/nativeHelperPaths";
import { resolveMachineAdeLayout } from "../services/projects/machineLayout";
import {
  isBrainQuietAutoUpdateEligible,
  isMachineHomeWithoutDesktopState,
  resolveDesktopGlobalStatePath,
} from "../services/runtime/updatePolicyStore";
import { VERSION } from "./cliRequest";
import { DEFAULT_AUTO_UPDATE_PREFERENCES } from "../../../desktop/src/shared/types/core";

/**
 * What a brain tells other devices about its last update, in every handshake
 * (`runtimeInfo` for desktops, the sync hello's `brain` metadata for phones):
 *
 * - `startedAgoMs`: how long ago this brain started, by the wall clock. A
 *   start after the update was sent means the brain restarted for it. Not
 *   `process.uptime()`: on macOS and Linux that clock stops while the
 *   computer sleeps, so a laptop that slept would look freshly restarted.
 * - `lastUpdateBlock`: what kept the last update from installing, read from
 *   `<ADE home>/runtime/update-blocked.json`. The Windows installer writes it
 *   when the old uninstaller fails (`apps/desktop/build/ade-update-holders.ps1`):
 *   the processes that held files in the install folder open. The desktop app
 *   writes it on every platform when an update another computer asked for
 *   stops after the app answered (`updateBlockReport.ts`), with a `message`.
 *
 * Both are ages, not times: the reader's clock is another machine's.
 */

/** Read when this module loads, at brain start, before any sleep. */
const brainStartedAtWallMs = Date.now() - Math.round(process.uptime() * 1_000);

export function brainStartedAgoMs(nowMs = Date.now()): number {
  return Math.max(0, nowMs - brainStartedAtWallMs);
}

/** Older than this, the block says nothing about the update in front of you. */
const MAX_REPORT_AGE_MS = 6 * 60 * 60_000;
/**
 * Hellos and status ticks come often; the file changes once per failed update.
 * Short enough that a computer waiting on an update hears a refusal within
 * seconds (`remoteConnectionService` asks `runtime/info` every few seconds then).
 */
const UPDATE_BLOCK_REFRESH_INTERVAL_MS = 5_000;
/** The automatic-install toggle changes by hand, rarely. */
const REFRESH_INTERVAL_MS = 30_000;

type Warn = (event: string, meta: Record<string, unknown>) => void;

/**
 * The report in the installer's file (already JSON-parsed), or null when there
 * is none worth showing: malformed, old, or for a version the machine has
 * installed since (`installedVersion` at or past the one that was blocked).
 * `installedVersion` is asked only when there is a report, so a hello with
 * nothing to report reads no app version.
 */
export function parseUpdateBlockedReport(
  raw: unknown,
  nowMs: number,
  installedVersion: () => string | null,
): SyncHostUpdateBlock | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const at = typeof record.at === "string" ? Date.parse(record.at) : Number.NaN;
  if (!Number.isFinite(at)) return null;
  const ageMs = Math.max(0, nowMs - at);
  if (ageMs > MAX_REPORT_AGE_MS) return null;
  const targetVersion = typeof record.targetVersion === "string" && record.targetVersion.trim()
    ? record.targetVersion.trim()
    : null;
  const installed = targetVersion ? installedVersion() : null;
  if (targetVersion && installed) {
    const order = compareUpdateVersions(installed, targetVersion);
    // The installer's report ends once any version at or past it is in. A
    // refusal ends only on its own version: a switch to an older track can be
    // refused while a newer build runs.
    if (record.kind === UPDATE_BLOCK_REFUSED_KIND ? order === 0 : order >= 0) return null;
  }
  const message = readUpdateBlockMessage(record.message);
  return { ageMs, targetVersion, holders: readUpdateBlockHolders(record.holders), ...(message ? { message } : {}) };
}

/**
 * Reads the report without touching the disk on the event loop: `read`
 * answers from the last read and starts the next one at most every 5 s
 * (never two at once). The first read starts when the reader is made. The
 * file is parsed once per change; a file that cannot be read or parsed is
 * logged once.
 */
export function createUpdateBlockedReader(runtimeDir: string, warn?: Warn): {
  read(nowMs: number, installedVersion: () => string | null): SyncHostUpdateBlock | null;
} {
  const filePath = path.join(runtimeDir, "update-blocked.json");
  let text: string | null = null;
  let parsed: unknown = null;
  let reading = false;
  let lastReadAt = Number.NEGATIVE_INFINITY;
  let warnedRead = false;
  const take = (value: string | null) => {
    if (value === text) return;
    text = value;
    parsed = null;
    if (value == null) return;
    try {
      parsed = JSON.parse(value.replace(/^\uFEFF/, ""));
    } catch (error) {
      warn?.("brain.update_block_unreadable", { reason: "json", message: error instanceof Error ? error.message : String(error) });
    }
  };
  const refresh = (nowMs: number) => {
    if (reading || nowMs - lastReadAt < UPDATE_BLOCK_REFRESH_INTERVAL_MS) return;
    reading = true;
    lastReadAt = nowMs;
    fs.promises.readFile(filePath, "utf8")
      .then(take, (error: NodeJS.ErrnoException) => {
        if (error?.code === "ENOENT") {
          take(null);
          return;
        }
        // Kept: the last good report. Said once, so a file held by a scan
        // does not log on every tick.
        if (!warnedRead) warn?.("brain.update_block_unreadable", { reason: "read", code: error?.code ?? null });
        warnedRead = true;
      })
      .finally(() => {
        reading = false;
      });
  };
  refresh(Date.now());
  return {
    read(nowMs, installedVersion) {
      refresh(nowMs);
      return parseUpdateBlockedReport(parsed, nowMs, installedVersion);
    },
  };
}

let machineReader: ReturnType<typeof createUpdateBlockedReader> | null = null;
let automaticInstallReader: ReturnType<typeof createAutomaticInstallReader> | null = null;

/**
 * Reads `autoUpdatePreferences.automaticInstall` from desktop `ade-state.json`
 * without blocking the event loop: `read` returns the cached boolean (the
 * product default when the file or the setting is absent, `undefined` when
 * unreadable) and refreshes asynchronously at most once per
 * `REFRESH_INTERVAL_MS`. The same rule the quiet updater installs by
 * (`readDesktopAutomaticInstallEnabled`).
 */
export function createAutomaticInstallReader(statePath: string | null, warn?: Warn): {
  read(nowMs?: number): boolean | undefined;
} {
  if (!statePath) return { read: () => undefined };
  // `undefined` until the first read, so a first "not found" still sets the default.
  let text: string | null | undefined = undefined;
  let value: boolean | undefined = undefined;
  let reading = false;
  let lastReadAt = Number.NEGATIVE_INFINITY;
  let warnedRead = false;
  const take = (raw: string | null) => {
    if (raw === text) return;
    text = raw;
    value = undefined;
    if (raw == null) {
      value = DEFAULT_AUTO_UPDATE_PREFERENCES.automaticInstall;
      return;
    }
    try {
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as {
        autoUpdatePreferences?: { automaticInstall?: unknown };
      };
      const saved = parsed?.autoUpdatePreferences?.automaticInstall;
      value = typeof saved === "boolean" ? saved : DEFAULT_AUTO_UPDATE_PREFERENCES.automaticInstall;
    } catch (error) {
      warn?.("brain.automatic_install_pref_unreadable", {
        reason: "json",
        message: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 300),
      });
    }
  };
  const refresh = (nowMs: number) => {
    if (reading || nowMs - lastReadAt < REFRESH_INTERVAL_MS) return;
    reading = true;
    lastReadAt = nowMs;
    fs.promises.readFile(statePath, "utf8")
      .then(take, (error: NodeJS.ErrnoException) => {
        if (error?.code === "ENOENT") {
          take(null);
          return;
        }
        if (!warnedRead) warn?.("brain.automatic_install_pref_unreadable", { reason: "read", code: error?.code ?? null });
        warnedRead = true;
      })
      .finally(() => {
        reading = false;
      });
  };
  refresh(Date.now());
  return {
    read(nowMs = Date.now()) {
      refresh(nowMs);
      return value;
    },
  };
}

/** Starts reading this machine's automatic-update toggle at brain start. */
export function primeMachineAutomaticInstall(warn?: Warn): void {
  if (automaticInstallReader) return;
  // A headless box with no desktop data: the product default, as the quiet
  // updater reads it, and only where that updater may install at all.
  // A desktop installed later makes the folder: looked for at most every
  // `REFRESH_INTERVAL_MS`, then its saved choice is read from then on.
  if (!isMachineHomeWithoutDesktopState(process.env, process.platform)) {
    automaticInstallReader = createAutomaticInstallReader(resolveDesktopGlobalStatePath(process.env, process.platform), warn);
    return;
  }
  let checkedAt = Date.now();
  let fileReader: ReturnType<typeof createAutomaticInstallReader> | null = null;
  automaticInstallReader = {
    read(nowMs = Date.now()) {
      if (!fileReader && nowMs - checkedAt >= REFRESH_INTERVAL_MS) {
        checkedAt = nowMs;
        const statePath = resolveDesktopGlobalStatePath(process.env, process.platform);
        if (statePath) fileReader = createAutomaticInstallReader(statePath, warn);
      }
      if (fileReader) return fileReader.read(nowMs);
      return isBrainQuietAutoUpdateEligible(VERSION) && DEFAULT_AUTO_UPDATE_PREFERENCES.automaticInstall;
    },
  };
}

/**
 * This machine's desktop `autoUpdatePreferences.automaticInstall` (the
 * product default on a headless box), or `undefined` when unknown. Non-blocking.
 */
export function readMachineAutomaticInstall(): boolean | undefined {
  primeMachineAutomaticInstall();
  return automaticInstallReader?.read();
}

/**
 * Starts reading this machine's report at brain start, so the handshakes right
 * after a failed update (the ones that matter) already carry it. The Windows
 * installer and the desktop app (on every platform) write one.
 */
export function primeMachineUpdateBlock(warn?: Warn): void {
  if (machineReader) return;
  machineReader = createUpdateBlockedReader(path.join(resolveMachineAdeLayout().adeDir, "runtime"), warn);
}

/** This machine's report for a handshake; null when there is none worth showing. */
export function readMachineUpdateBlock(
  installedVersion: () => string | null,
  nowMs = Date.now(),
): SyncHostUpdateBlock | null {
  primeMachineUpdateBlock();
  return machineReader?.read(nowMs, installedVersion) ?? null;
}

/** The update facts for a sync hello's `brain` metadata. */
export function hostUpdateFacts(): Pick<SyncPeerMetadata, "startedAgoMs" | "lastUpdateBlock" | "automaticInstall"> {
  const block = readMachineUpdateBlock(() => readInstalledDesktopAppVersion());
  const automaticInstall = readMachineAutomaticInstall();
  return {
    startedAgoMs: brainStartedAgoMs(),
    ...(block ? { lastUpdateBlock: block } : {}),
    ...(typeof automaticInstall === "boolean" ? { automaticInstall } : {}),
  };
}
