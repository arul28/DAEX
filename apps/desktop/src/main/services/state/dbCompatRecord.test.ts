import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DB_COMPAT_LEVEL } from "../../../shared/releaseCompat";
import type { Logger } from "../logging/logger";
import {
  DatabaseRestoreError,
  listDatabaseCopies,
  restoreDatabaseCopies,
} from "../startupRecovery/databaseCopies";
import { chooseGoBackPlan } from "../startupRecovery/goBackPlan";
import {
  dbCompatLevelOf,
  dbCompatRecordPath,
  isDatabaseOpenedOnVersion,
  writeDbCompatRecord,
} from "./dbCompatRecord";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeLogger(): Logger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("dbCompatRecord write failure safety", () => {
  it("logs loudly and still marks a cleanly-opened DB as opened on the running version when the compat file cannot be written", () => {
    const dir = makeTempDir("ade-compat-fail-");
    const dbPath = path.join(dir, "ade.db");
    fs.writeFileSync(dbPath, "sqlite-bytes", "utf8");
    // Place a directory at `<db>.compat.json` so both rename and fallback write fail with EISDIR.
    fs.mkdirSync(dbCompatRecordPath(dbPath));

    const logger = makeLogger();
    const written = writeDbCompatRecord(dbPath, "1.2.142-beta.3", logger);

    expect(written).toBeNull();
    expect(logger.error).toHaveBeenCalledWith(
      "db.compat_record_write_failed",
      expect.objectContaining({ appVersion: "1.2.142-beta.3", cleanOpen: true }),
    );
    // Ensure paths in Sentry-mirrored error metadata are scrubbed of raw filesystem paths.
    const loggedMeta = (logger.error as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as Record<string, unknown>;
    expect(String(loggedMeta.dbPath)).not.toContain(dir);
    expect(String(loggedMeta.error)).not.toContain(dir);
    // Must never appear "never opened on this version" (prevents cr-sqlite db_version rewind).
    expect(isDatabaseOpenedOnVersion(dbPath, "1.2.142-beta.3")).toBe(true);
    expect(isDatabaseOpenedOnVersion(dbPath, "1.2.141")).toBe(false);
    expect(dbCompatLevelOf(dbPath)).toBe("unreadable");

    // Once the obstruction clears and a write succeeds, disk state takes over cleanly.
    fs.rmdirSync(dbCompatRecordPath(dbPath));
    const recovered = writeDbCompatRecord(dbPath, "1.2.142-beta.3", logger);
    expect(recovered).not.toBeNull();
    expect(dbCompatLevelOf(dbPath)).toBe(DB_COMPAT_LEVEL);
    expect(isDatabaseOpenedOnVersion(dbPath, "1.2.142-beta.3")).toBe(true);
  });

  it("throws on failure when throwOnFailure is set and rolls back restoreDatabaseCopies if compat write fails", () => {
    const dir = makeTempDir("ade-compat-restore-fail-");
    const dbPath = path.join(dir, "ade.db");
    const copyPath = `${dbPath}.pre-1.2.142-beta.3-from-1.2.141.bak`;
    fs.writeFileSync(dbPath, "newer-db", "utf8");
    fs.writeFileSync(copyPath, "older-db", "utf8");
    // Obstruction at `<db>.compat.json` blocks the compat write after the file move.
    fs.mkdirSync(dbCompatRecordPath(dbPath));

    const logger = makeLogger();
    expect(() =>
      writeDbCompatRecord(dbPath, "1.2.141", logger, new Date(), {
        cleanOpen: false,
        restoredLevel: 1,
        throwOnFailure: true,
      }),
    ).toThrow();

    const plan = chooseGoBackPlan({
      runningVersion: "1.2.142-beta.3",
      updateRecord: { version: "1.2.142-beta.3", fromVersion: "1.2.141" },
      databases: [
        {
          kind: "machine",
          label: "machine",
          dbPath,
          copies: listDatabaseCopies({ kind: "machine", label: "machine", dbPath }),
          openedOnRunningVersion: false,
        },
      ],
      failedDbPath: null,
    });
    if (!plan) throw new Error("expected a go-back plan");

    let thrown: unknown = null;
    try {
      restoreDatabaseCopies({
        plan,
        runningVersion: "1.2.142-beta.3",
        targetLevel: 1,
        logger,
        checkOpenHolders: () => [],
      });
    } catch (error) {
      thrown = error;
    }

    if (!(thrown instanceof DatabaseRestoreError)) {
      throw new Error(`expected DatabaseRestoreError, got ${String(thrown)}`);
    }
    expect(thrown.rolledBack).toBe(true);
    // Confirm the file moves ran and rollback occurred specifically in the compat-write catch path.
    expect(logger.error).toHaveBeenCalledWith(
      "startupRecovery.database_compat_write_failed",
      expect.objectContaining({ rolledBack: true }),
    );
    // Original DB and backup copy must be back in place after rollback.
    expect(fs.readFileSync(dbPath, "utf8")).toBe("newer-db");
    expect(fs.readFileSync(copyPath, "utf8")).toBe("older-db");
  });
});
