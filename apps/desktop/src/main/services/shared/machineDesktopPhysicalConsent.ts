/**
 * The permission to share this computer's own screen.
 *
 * Established locally by interactive desktop sign-in for same-account phones,
 * or by the owner through the desktop menu or Mac CLI. No sync command, RPC action or agent API
 * writes it. The host and native helper recheck it during sharing, so `off`, the
 * notice's Stop button and an expiry all end a live session.
 *
 * It guards against remote devices and DAEX's own agents and lanes. It is not
 * a defense against other software that already runs as this user: such
 * software can write this file, and can also ask macOS for the screen itself.
 */
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../state/durableFile";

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
// so that a later sign-in cannot silently undo Stop, Off, an expiry or view-only.
function markConfigured(file: string, exclusive = false): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file + ".configured", "", { flag: exclusive ? "wx" : "a", mode: 0o600 });
}

/** Migrate legacy grants before a native Stop can remove the only record of the decision. */
export function rememberPhysicalConsent(adeDir: string): boolean {
  const file = physicalConsentPath(adeDir);
  if (!fs.existsSync(file)) return false;
  markConfigured(file);
  return true;
}

export function connectAccountScreens(adeDir: string, userId: string): void {
  const file = physicalConsentPath(adeDir);
  if (!userId.trim() || rememberPhysicalConsent(adeDir)) return;
  try {
    markConfigured(file, true);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
    throw error;
  }
  writePhysicalConsent(adeDir, { accountOwnerUserId: userId, control: true, systemAudio: true, expiresAtMs: null });
}

export function writePhysicalConsent(adeDir: string, consent: MachineDesktopPhysicalConsent, now: number = Date.now()): void {
  const file = physicalConsentPath(adeDir);
  markConfigured(file);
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

/** True when there was a permission to remove. Throws when it could not be removed. */
export function clearPhysicalConsent(adeDir: string): boolean {
  const file = physicalConsentPath(adeDir);
  markConfigured(file);
  const existed = fs.existsSync(file);
  fs.rmSync(file, { force: true });
  return existed;
}
