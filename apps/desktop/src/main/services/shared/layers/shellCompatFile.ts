import fs from "node:fs";
import path from "node:path";

/**
 * Reads the built-in `shell-compat.json` that the release build stamps inside
 * `app.asar` (`dist/shell-compat.json`). It names the native/ABI contract of
 * this immutable shell, so the boot shim, the Brain stub and the fast-layer
 * applier only accept layers built against exactly this shell.
 *
 * Pure Node built-ins only (no Electron imports) so `@daex-dev/updater` can
 * reuse it. A missing or malformed file returns `null`: callers then refuse
 * every layer and boot the built-in bundle (fail closed).
 */

export const SHELL_COMPAT_FILENAME = "shell-compat.json";
export const SHELL_COMPAT_SCHEMA_VERSION = 1 as const;
const MAX_SHELL_COMPAT_BYTES = 64 * 1024;
const HASH_RE = /^[A-Za-z0-9:+/=._-]{8,256}$/;

export type ShellSyncProtocol = { version: number; minSupported: number };

export type BuiltinShellCompat = {
  schema: typeof SHELL_COMPAT_SCHEMA_VERSION;
  shellVersion: string;
  shellNativeHash: string;
  abiHash: string;
  schemaFingerprint: string;
  dbCompat: number;
  syncProtocol: ShellSyncProtocol;
  electronVersion: string | null;
  modulesAbi: string | null;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value != null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function boundedString(value: unknown, max = 256): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= max ? trimmed : null;
}

function nonNegativeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Accepts `3` or `{ version: 3, minSupported: 2 }`; anything else is null. */
export function parseShellSyncProtocol(value: unknown): ShellSyncProtocol | null {
  const plain = nonNegativeInteger(value);
  if (plain !== null) return { version: plain, minSupported: plain };
  const rec = asRecord(value);
  const version = nonNegativeInteger(rec?.version);
  const minSupported = nonNegativeInteger(rec?.minSupported);
  if (version === null || minSupported === null || minSupported > version) return null;
  return { version, minSupported };
}

/** Two sync protocol ranges are compatible when each side supports the other's version. */
export function syncProtocolsCompatible(left: ShellSyncProtocol, right: ShellSyncProtocol): boolean {
  return left.minSupported <= right.version && right.minSupported <= left.version;
}

export function parseBuiltinShellCompat(raw: unknown): BuiltinShellCompat | null {
  const rec = asRecord(raw);
  if (!rec || rec.schema !== SHELL_COMPAT_SCHEMA_VERSION) return null;
  const shellVersion = boundedString(rec.shellVersion, 64);
  const shellNativeHash = boundedString(rec.shellNativeHash);
  const abiHash = boundedString(rec.abiHash);
  const schemaFingerprint = boundedString(rec.schemaFingerprint);
  const dbCompat = nonNegativeInteger(rec.dbCompat);
  const syncProtocol = parseShellSyncProtocol(rec.syncProtocol);
  if (
    !shellVersion
    || !shellNativeHash || !HASH_RE.test(shellNativeHash)
    || !abiHash || !HASH_RE.test(abiHash)
    || !schemaFingerprint || !HASH_RE.test(schemaFingerprint)
    || dbCompat === null
    || !syncProtocol
  ) {
    return null;
  }
  return {
    schema: SHELL_COMPAT_SCHEMA_VERSION,
    shellVersion,
    shellNativeHash,
    abiHash,
    schemaFingerprint,
    dbCompat,
    syncProtocol,
    electronVersion: boundedString(rec.electronVersion, 64),
    modulesAbi: rec.modulesAbi == null ? null : boundedString(String(rec.modulesAbi), 64),
  };
}

/**
 * Reads the first valid `shell-compat.json` among `candidatePaths`. Bounded
 * read; a file whose `shellVersion` differs from `expectedShellVersion` is
 * rejected (a stale stamp must never vouch for another shell).
 */
export function readBuiltinShellCompat(options: {
  candidatePaths: readonly string[];
  expectedShellVersion?: string | null;
  readFileSync?: (filePath: string) => Buffer;
}): BuiltinShellCompat | null {
  const read = options.readFileSync ?? ((filePath: string) => fs.readFileSync(filePath));
  for (const candidate of options.candidatePaths) {
    let bytes: Buffer;
    try {
      bytes = read(candidate);
    } catch {
      continue;
    }
    if (bytes.length === 0 || bytes.length > MAX_SHELL_COMPAT_BYTES) continue;
    let parsed: BuiltinShellCompat | null = null;
    try {
      parsed = parseBuiltinShellCompat(JSON.parse(bytes.toString("utf8")) as unknown);
    } catch {
      parsed = null;
    }
    if (!parsed) continue;
    const expected = options.expectedShellVersion?.trim();
    if (expected && parsed.shellVersion !== expected) continue;
    return parsed;
  }
  return null;
}

/**
 * Candidate locations for the Desktop main process: `app.asar/dist/` (via
 * Electron's asar-aware `fs`) and the unpacked mirror.
 */
export function desktopShellCompatCandidates(appDir: string): string[] {
  const candidates = [path.join(appDir, "dist", SHELL_COMPAT_FILENAME)];
  if (appDir.endsWith(".asar")) {
    candidates.push(path.join(`${appDir}.unpacked`, "dist", SHELL_COMPAT_FILENAME));
  }
  return candidates;
}

/**
 * Candidate locations for the Brain stub (`Resources/ade-cli/cli.cjs`). The
 * Brain may run under plain Node, which cannot read inside `app.asar`, so the
 * unpacked mirror and a copy next to the stub are tried as well.
 */
export function brainShellCompatCandidates(stubDir: string): string[] {
  const resourcesDir = path.dirname(stubDir);
  return [
    path.join(resourcesDir, "app.asar", "dist", SHELL_COMPAT_FILENAME),
    path.join(resourcesDir, "app.asar.unpacked", "dist", SHELL_COMPAT_FILENAME),
    path.join(stubDir, SHELL_COMPAT_FILENAME),
  ];
}
