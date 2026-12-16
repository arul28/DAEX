/**
 * The permission to share this computer's own screen.
 *
 * One owner-only file, written by one command a person runs at the computer
 * (`daex machines share-screen on`, after the Mac's own Touch ID or password
 * sheet). No sync command, RPC action or agent API writes it. The host and the
 * native helper each read it again while a screen is shared, so `off`, the
 * notice's Stop button and an expiry all end a live session.
 *
 * It guards against remote devices and DAEX's own agents and lanes. It is not
 * a defense against other software that already runs as this user: such
 * software can write this file, and can also ask macOS for the screen itself.
 */
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../../../../desktop/src/main/services/state/durableFile";

export type MachineDesktopPhysicalConsent = {
  control: boolean;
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
    const expiresAtMs = record.expiresAtMs;
    if (expiresAtMs === null) return { control: record.control, expiresAtMs: null };
    if (typeof expiresAtMs !== "number" || !Number.isFinite(expiresAtMs) || expiresAtMs <= now) return null;
    return { control: record.control, expiresAtMs };
  } catch {
    return null;
  }
}

export function writePhysicalConsent(adeDir: string, consent: MachineDesktopPhysicalConsent, now: number = Date.now()): void {
  const file = physicalConsentPath(adeDir);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomic(file, `${JSON.stringify({
    version: 1,
    allow: true,
    control: consent.control,
    expiresAtMs: consent.expiresAtMs,
    grantedAt: new Date(now).toISOString(),
  }, null, 2)}\n`, { mode: 0o600 });
}

/** True when there was a permission to remove. Throws when it could not be removed. */
export function clearPhysicalConsent(adeDir: string): boolean {
  const file = physicalConsentPath(adeDir);
  const existed = fs.existsSync(file);
  fs.rmSync(file, { force: true });
  return existed;
}
