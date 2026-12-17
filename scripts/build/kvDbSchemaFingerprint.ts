import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Authoritative list of source files whose contents govern `openKvDb`'s
 * schema, migrations, retired-table drops, PK/FK retrofits, and CRR conversion
 * rules. Any change to these files automatically rotates the warm-open
 * fast-path stamp in `PRAGMA user_version` across desktop, CLI, and tests so
 * existing databases never silently skip a new migration.
 *
 * `scripts/check-repo-invariants.mjs` verifies that every DDL-bearing local
 * module imported by `kvDb.ts` is listed here and stays in sync with
 * `apps/desktop/src/main/services/state/kvDbSchemaFingerprint.ts`.
 */
export const KV_DB_SCHEMA_FINGERPRINT_FILES = [
  "apps/desktop/src/main/services/state/kvDb.ts",
  "apps/desktop/src/main/services/lanes/laneShareRightsStore.ts",
  "apps/desktop/src/main/services/state/sqliteDdl.ts",
] as const;

const FINGERPRINT_MODULE_REL = "apps/desktop/src/main/services/state/kvDbSchemaFingerprint.ts";
const FINGERPRINT_DOMAIN = "kvdb-schema-fingerprint-v2\0";

type OnLoadArgs = { path: string };
type OnLoadResult = { contents: string; loader: "ts"; watchFiles: string[] } | undefined;
type PluginBuildLike = {
  onLoad(
    options: { filter: RegExp; namespace?: string },
    callback: (args: OnLoadArgs) => OnLoadResult,
  ): void;
};

function normalizePathForCompare(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Computes the deterministic SHA-256 fingerprint of the kvDb schema and CRR
 * migration sources. Normalizes CRLF to LF so Windows and macOS/Linux builds
 * derive identical stamps.
 */
export function computeKvDbSchemaFingerprintFromRepo(repoRoot: string): string {
  const hash = createHash("sha256");
  hash.update(FINGERPRINT_DOMAIN);
  for (const repoRelPath of KV_DB_SCHEMA_FINGERPRINT_FILES) {
    const absPath = path.resolve(repoRoot, repoRelPath);
    const source = fs.readFileSync(absPath, "utf8").replace(/\r\n/g, "\n");
    hash.update(repoRelPath);
    hash.update("\0");
    hash.update(source);
    hash.update("\0");
  }
  return hash.digest("hex");
}

/**
 * esbuild plugin shared by `apps/desktop/tsup.config.ts` and
 * `apps/ade-cli/tsup.config.ts`. Replaces `kvDbSchemaFingerprint.ts` at build
 * time with the exact SHA-256 literal so bundled desktop and CLI binaries
 * share one identical fast-path stamp with zero runtime source reads, and
 * watch-mode rebuilds re-hash whenever any schema file changes.
 */
export function kvDbSchemaFingerprintPlugin(repoRoot: string) {
  const targetModulePath = normalizePathForCompare(path.resolve(repoRoot, FINGERPRINT_MODULE_REL));
  const watchFiles = KV_DB_SCHEMA_FINGERPRINT_FILES.map((relPath) => path.resolve(repoRoot, relPath));
  return {
    name: "ade-kvdb-schema-fingerprint",
    setup(build: PluginBuildLike) {
      build.onLoad({ filter: /[\\/]kvDbSchemaFingerprint\.ts$/, namespace: "file" }, (args) => {
        if (normalizePathForCompare(args.path) !== targetModulePath) return undefined;
        const fingerprint = computeKvDbSchemaFingerprintFromRepo(repoRoot);
        const entries = KV_DB_SCHEMA_FINGERPRINT_FILES.map((repoPath) => {
          const rel = path.posix.relative("apps/desktop/src/main/services/state", repoPath);
          return { repoPath, relativePath: rel.startsWith(".") ? rel : `./${rel}` };
        });
        return {
          loader: "ts",
          watchFiles,
          contents: [
            `export const KV_DB_SCHEMA_FINGERPRINT_ENTRIES = ${JSON.stringify(entries)} as const;`,
            `export function getKvDbSchemaFingerprint(): string | null {`,
            `  return ${JSON.stringify(fingerprint)};`,
            `}`,
            "",
          ].join("\n"),
        };
      });
    },
  };
}
