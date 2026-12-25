/**
 * The permission to share this computer's own screen.
 *
 * Established locally for signed-in personal Mac and Windows computers (on
 * sign-in or first launch with an existing session, when no prior sharing
 * decision exists), or by the owner through the desktop menu or Mac CLI. No
 * sync command, RPC action or agent API writes it. The host and native helper
 * recheck it during sharing, so `off`, the notice's Stop button and an expiry
 * all end a live session.
 *
 * It guards against remote devices and DAEX's own agents and lanes. It is not
 * a defense against other software that already runs as this user: such
 * software can write this file, and can also ask macOS for the screen itself.
 */
import fs from "node:fs";
import path from "node:path";
import { isAdeCloudComputer } from "../adeCloud/cloudComputerRules";
import { writeFileAtomic } from "../state/durableFile";
import { releaseLockFile, tryClaimLockFile } from "./lockFile";

export type MachineDesktopPhysicalConsent = {
  /** Desktop sign-in is scoped to verified pairings for that exact account. */
  accountOwnerUserId?: string;
  control: boolean;
  /** Only a grant issued after disclosing sound may carry it. */
  systemAudio?: boolean;
  /** Null: until a person turns it off. */
  expiresAtMs: number | null;
};

export function physicalConsentPath(adeDir: string): string {
  return path.join(adeDir, "machine-desktop", "physical-screen.json");
}

/** Null for anything but a complete, unexpired record. The helper applies the same rules (`PhysicalScreenConsent.parse`). */
export function readPhysicalConsent(adeDir: string, now: number = Date.now()): MachineDesktopPhysicalConsent | null {
  try {
    const record = JSON.parse(fs.readFileSync(physicalConsentPath(adeDir), "utf8")) as Record<string, unknown> | null;
    if (!record || record.version !== 1 || record.allow !== true || typeof record.control !== "boolean") return null;
    const owner = record.accountOwnerUserId;
    if (owner !== undefined && (typeof owner !== "string" || !owner.trim())) return null;
    const scope = {
      ...(typeof owner === "string" ? { accountOwnerUserId: owner } : {}),
      ...(record.systemAudio === true ? { systemAudio: true } : {}),
    };
    const expiresAtMs = record.expiresAtMs;
    if (expiresAtMs === null) return { ...scope, control: record.control, expiresAtMs: null };
    if (typeof expiresAtMs !== "number" || !Number.isFinite(expiresAtMs) || expiresAtMs <= now) return null;
    return { ...scope, control: record.control, expiresAtMs };
  } catch {
    return null;
  }
}

export function effectivePhysicalConsent(
  grant: MachineDesktopPhysicalConsent | null,
  signedInUserId?: () => string | null,
): MachineDesktopPhysicalConsent | null {
  return grant?.accountOwnerUserId && grant.accountOwnerUserId !== signedInUserId?.() ? null : grant;
}

// Both native Stop buttons delete the grant. Keep a separate, durable decision
// so that a later sign-in or launch cannot silently undo Stop, Off, an expiry or view-only.
// Must outlast lockFile.ts's 2 s BRIEF_LOCK_WATCH_MS stale-lock watch window on macOS.
const CONSENT_LOCK_WAIT_MS = 5_000;
const CONSENT_LOCK_RETRY_MS = 15;
const CONSENT_LOCK_BEING_DELETED_MS = 1_000;
const syncSleepCell = new Int32Array(new SharedArrayBuffer(4));

function consentLockContention(): (error: unknown) => boolean {
  let deniedSinceMs: number | null = null;
  return (error) => {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    const isWindows = process.platform === "win32";
    if (isWindows && (code === "EPERM" || code === "EACCES")) {
      deniedSinceMs ??= performance.now();
      return performance.now() - deniedSinceMs < CONSENT_LOCK_BEING_DELETED_MS;
    }
    deniedSinceMs = null;
    return code === "EEXIST" || (isWindows && code === "EBUSY");
  };
}

/** Serializes automatic enrollment with explicit Turn Off / View Only / timed writes. */
function withConsentLock<T>(file: string, task: () => T): T {
  const lockPath = `${file}.lock`;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const deadline = performance.now() + CONSENT_LOCK_WAIT_MS;
  const isContention = consentLockContention();
  let claim = tryClaimLockFile(lockPath, isContention, { heldBriefly: true });
  while ("heldError" in claim) {
    if (performance.now() >= deadline) {
      throw Object.assign(new Error(`Timed out waiting for screen sharing consent lock at ${lockPath}.`), {
        code: "ETIMEDOUT",
        cause: claim.heldError,
      });
    }
    Atomics.wait(syncSleepCell, 0, 0, CONSENT_LOCK_RETRY_MS);
    claim = tryClaimLockFile(lockPath, isContention, { heldBriefly: true });
  }
  try {
    return task();
  } finally {
    releaseLockFile(claim);
  }
}

function markConfiguredUnlocked(file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file + ".configured", "", { flag: "a", mode: 0o600 });
}

function writeConsentFileUnlocked(file: string, consent: MachineDesktopPhysicalConsent, now: number = Date.now()): void {
  writeFileAtomic(file, `${JSON.stringify({
    version: 1,
    allow: true,
    accountOwnerUserId: consent.accountOwnerUserId,
    control: consent.control,
    systemAudio: consent.systemAudio === true,
    expiresAtMs: consent.expiresAtMs,
    grantedAt: new Date(now).toISOString(),
  }, null, 2)}\n`, { mode: 0o600 });
}

/** Migrate legacy grants before a native Stop can remove the only record of the decision. */
export function rememberPhysicalConsent(adeDir: string): boolean {
  const file = physicalConsentPath(adeDir);
  if (!fs.existsSync(file)) return false;
  return withConsentLock(file, () => {
    if (!fs.existsSync(file)) return false;
    markConfiguredUnlocked(file);
    return true;
  });
}

export function connectAccountScreens(adeDir: string, userId: string): boolean {
  const trimmed = userId.trim();
  if (!trimmed) return false;
  const file = physicalConsentPath(adeDir);
  // `.configured` is never deleted, so already-decided machines return without locking.
  if (fs.existsSync(file + ".configured")) return false;
  return withConsentLock(file, () => {
    if (fs.existsSync(file)) {
      markConfiguredUnlocked(file);
      return false;
    }
    if (fs.existsSync(file + ".configured")) return false;
    // Write the grant before the durable marker so a failed write neither leaves
    // an orphaned marker nor needs to delete `.configured`.
    writeConsentFileUnlocked(file, {
      accountOwnerUserId: trimmed,
      control: true,
      systemAudio: true,
      expiresAtMs: null,
    });
    markConfiguredUnlocked(file);
    return true;
  });
}

/**
 * Auto-enrolls a signed-in personal Mac or Windows computer once when no prior
 * screen-sharing decision exists. Never enables Linux, DAEX Cloud, or signed-out
 * machines, and never overrides Turn Off, Stop sharing, View Only, or expiry.
 */
export function enrollSignedInAccountScreens(args: {
  adeDir: string;
  userId: string | null | undefined;
  platform?: NodeJS.Platform;
  isCloud?: boolean;
  logger?: { warn: (event: string, meta?: Record<string, unknown>) => void };
}): boolean {
  const platform = args.platform ?? process.platform;
  const isCloud = args.isCloud ?? isAdeCloudComputer();
  if (isCloud || (platform !== "darwin" && platform !== "win32")) return false;
  const userId = args.userId?.trim();
  if (!userId) return false;
  try {
    return connectAccountScreens(args.adeDir, userId);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    args.logger?.warn("phone_screen.enrollment_failed", {
      errorKind: typeof code === "string" && code ? code : error instanceof Error ? error.name : "unknown",
    });
    return false;
  }
}

export function writePhysicalConsent(adeDir: string, consent: MachineDesktopPhysicalConsent, now: number = Date.now()): void {
  const file = physicalConsentPath(adeDir);
  withConsentLock(file, () => {
    markConfiguredUnlocked(file);
    writeConsentFileUnlocked(file, consent, now);
  });
}

/** True when there was a permission to remove. Throws when it could not be removed. */
export function clearPhysicalConsent(adeDir: string): boolean {
  const file = physicalConsentPath(adeDir);
  return withConsentLock(file, () => {
    markConfiguredUnlocked(file);
    const existed = fs.existsSync(file);
    fs.rmSync(file, { force: true });
    return existed;
  });
}
