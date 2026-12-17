import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Source files whose contents govern `openKvDb`'s schema, migrations,
 * retired-table drops, PK/FK retrofits, and CRR conversion rules.
 *
 * Kept in sync with `KV_DB_SCHEMA_FINGERPRINT_FILES` in
 * `scripts/build/kvDbSchemaFingerprint.ts` (enforced by
 * `scripts/check-repo-invariants.mjs`).
 */
export const KV_DB_SCHEMA_FINGERPRINT_ENTRIES = [
  { repoPath: "apps/desktop/src/main/services/state/kvDb.ts", relativePath: "./kvDb.ts" },
  { repoPath: "apps/desktop/src/main/services/lanes/laneShareRightsStore.ts", relativePath: "../lanes/laneShareRightsStore.ts" },
  { repoPath: "apps/desktop/src/main/services/state/sqliteDdl.ts", relativePath: "./sqliteDdl.ts" },
] as const;

const FINGERPRINT_DOMAIN = "kvdb-schema-fingerprint-v2\0";

let cachedFingerprint: string | null | undefined;

function resolveModuleDir(): string | null {
  try {
    if (typeof import.meta?.url === "string" && import.meta.url.startsWith("file:")) {
      return path.dirname(fileURLToPath(import.meta.url));
    }
  } catch {
    // Fall through to CommonJS __dirname check.
  }
  if (typeof __dirname === "string" && __dirname.length > 0) {
    return __dirname;
  }
  return null;
}

/**
 * Returns the deterministic SHA-256 fingerprint of the kvDb schema & CRR
 * migration sources.
 *
 * - In bundled desktop and CLI builds (`apps/desktop/tsup.config.ts`,
 *   `apps/ade-cli/tsup.config.ts`), `kvDbSchemaFingerprintPlugin` replaces this
 *   module at build time with the exact same SHA-256 literal so desktop and CLI
 *   always agree on the stamp without reading source files at runtime.
 * - In unbundled runs (`vitest`, `tsx`), this reads the same source files from
 *   disk once per process and computes the identical SHA-256.
 * - Fails closed (`null`) if source files are unavailable (e.g. a bundle built
 *   without the plugin), which disables the fast path and runs the full
 *   idempotent migration pass safely.
 */
export function getKvDbSchemaFingerprint(): string | null {
  if (cachedFingerprint !== undefined) return cachedFingerprint;
  const baseDir = resolveModuleDir();
  if (!baseDir) {
    cachedFingerprint = null;
    return null;
  }
  const hash = createHash("sha256");
  hash.update(FINGERPRINT_DOMAIN);
  for (const entry of KV_DB_SCHEMA_FINGERPRINT_ENTRIES) {
    const absPath = path.resolve(baseDir, entry.relativePath);
    let source: string;
    try {
      source = fs.readFileSync(absPath, "utf8");
    } catch {
      cachedFingerprint = null;
      return null;
    }
    hash.update(entry.repoPath);
    hash.update("\0");
    hash.update(source.replace(/\r\n/g, "\n"));
    hash.update("\0");
  }
  cachedFingerprint = hash.digest("hex");
  return cachedFingerprint;
}
