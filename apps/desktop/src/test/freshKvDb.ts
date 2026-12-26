import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Logger } from "../main/services/logging/logger";
import { isCrsqliteAvailable } from "../main/services/state/crsqliteExtension";
import { openKvDb, type AdeDb } from "../main/services/state/kvDb";
import { getKvDbSchemaFingerprint } from "../main/services/state/kvDbSchemaFingerprint";

type OpenArgs = Parameters<typeof openKvDb>;

const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };

const TEMPLATE_CACHE_KEY = Symbol.for("ade.desktop.freshKvDbTemplates");
const TEMPLATE_CLEANUP_KEY = Symbol.for("ade.desktop.freshKvDbCleanup");

function getTemplateCache(): Map<string, Promise<string>> {
  const host = fs as unknown as Record<PropertyKey, unknown>;
  let map = host[TEMPLATE_CACHE_KEY] as Map<string, Promise<string>> | undefined;
  if (!map) {
    map = new Map();
    host[TEMPLATE_CACHE_KEY] = map;
  }
  return map;
}

function registerExitCleanup(dir: string): void {
  const host = fs as unknown as Record<PropertyKey, unknown>;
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
 * across isolated test files in the same worker.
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
    // Reuse within this worker only. A non-ade- prefix keeps it out of the
    // per-file sweep. The template is published only when this promise resolves.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kvdb-template-"));
    registerExitCleanup(dir);
    const file = path.join(dir, "template.sqlite");
    const db = await openKvDb(file, silentLogger);
    db.close();
    return file;
  })();
  cache.set(key, pending);
  try {
    return await pending;
  } catch (error) {
    if (cache.get(key) === pending) cache.delete(key);
    throw error;
  }
}

/**
 * `openKvDb` for a test that needs a new, empty project database.
 *
 * A first open runs every migration and converts every table for sync, about
 * 300 ms. Here that runs once per worker; each later new database starts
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
