import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { threadId } from "node:worker_threads";
import type { Logger } from "../main/services/logging/logger";
import { isCrsqliteAvailable } from "../main/services/state/crsqliteExtension";
import { openKvDb, type AdeDb } from "../main/services/state/kvDb";
import { getKvDbSchemaFingerprint } from "../main/services/state/kvDbSchemaFingerprint";

type OpenArgs = Parameters<typeof openKvDb>;

const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };

const TEMPLATE_CACHE_KEY = Symbol.for("ade.desktop.freshKvDbTemplates");
const TEMPLATE_CLEANUP_KEY = Symbol.for("ade.desktop.freshKvDbCleanup");

function getTemplateCache(): Map<string, Promise<string>> {
  const host = globalThis as Record<PropertyKey, unknown>;
  let map = host[TEMPLATE_CACHE_KEY] as Map<string, Promise<string>> | undefined;
  if (!map) {
    map = new Map();
    host[TEMPLATE_CACHE_KEY] = map;
  }
  return map;
}

function registerExitCleanup(dir: string): void {
  const host = globalThis as Record<PropertyKey, unknown>;
  let dirs = host[TEMPLATE_CLEANUP_KEY] as Set<string> | undefined;
  if (!dirs) {
    dirs = new Set<string>();
    host[TEMPLATE_CLEANUP_KEY] = dirs;
    process.once("exit", () => {
      for (const target of dirs!) {
        try {
          fs.rmSync(target, { recursive: true, force: true });
        } catch {
          // best-effort cleanup
        }
      }
    });
  }
  dirs.add(dir);
}

/**
 * A database with every migration and CRR conversion already applied, reused
 * across isolated test files and worker threads in the same Vitest process.
 * Keyed by schema fingerprint + cr-sqlite availability so files mocking out
 * cr-sqlite never share a template with cr-sqlite-enabled files.
 */
async function migratedTemplate(): Promise<string> {
  const mode = isCrsqliteAvailable() ? "crsql" : "plain";
  const fp = (getKvDbSchemaFingerprint() ?? "unknown").slice(0, 12);
  const key = `${fp}-${mode}`;
  const cache = getTemplateCache();
  const existing = cache.get(key);
  if (existing) {
    const resolved = await existing;
    if (fs.existsSync(resolved)) return resolved;
    cache.delete(key);
  }

  const pending = (async () => {
    // Prefix intentionally omits `ade-` so setup.ts's per-file `ade-` temp sweep
    // does not force rebuilding the template before every test file. Scoped per
    // (pid, threadId) so worker threads never delete each other's template on exit.
    const dir = path.join(os.tmpdir(), `kvdb-template-${process.pid}-t${threadId}-${key}`);
    fs.mkdirSync(dir, { recursive: true });
    registerExitCleanup(dir);
    const file = path.join(dir, "template.sqlite");
    if (fs.existsSync(file)) return file;

    const tmpDir = path.join(dir, `build-${randomBytes(6).toString("hex")}`);
    fs.mkdirSync(tmpDir, { recursive: true });
    const tmpFile = path.join(tmpDir, "template.sqlite");
    try {
      const db = await openKvDb(tmpFile, silentLogger);
      db.close();
      try {
        fs.renameSync(tmpFile, file);
      } catch {
        // Another worker thread published the same template concurrently.
        if (!fs.existsSync(file)) throw new Error(`Failed to publish kvDb template at ${file}`);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    return file;
  })();
  cache.set(key, pending);
  return pending;
}

/**
 * `openKvDb` for a test that needs a new, empty project database.
 *
 * A first open runs every migration and converts every table for sync, about
 * 300 ms. Here that runs once per test file; each later new database starts
 * as a copy of it and opens the way an existing project database does (about
 * 10 ms), with its own site id. A path that already exists, or an open with
 * options, goes straight to `openKvDb`, so reopen and upgrade tests see the
 * real path. Tests of the open itself (kvDb, sync) use `openKvDb` directly.
 */
export async function openFreshKvDb(dbPath: OpenArgs[0], logger: OpenArgs[1], options?: OpenArgs[2]): Promise<AdeDb> {
  if (options === undefined && !fs.existsSync(dbPath)) {
    const source = await migratedTemplate();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.copyFileSync(source, dbPath);
  }
  return openKvDb(dbPath, logger, options);
}
