import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  BrowserWindow: vi.fn(),
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
}));

vi.mock("../../../shared/sentry/capture", () => ({
  captureError: vi.fn(),
  captureProblem: vi.fn(),
}));

import {
  decodeStructuredValue,
  encodeStructuredValue,
  KNOWN_LEGACY_INDEXEDDB_NAMES,
} from "../../../shared/originStorageCodec";
import {
  hasLegacyOriginStorageOnDisk,
  originMigrationMarkerPath,
  readOriginMigrationAttempts,
  readOriginMigrationMarker,
  runLegacyOriginMigration,
  writeOriginMigrationMarkerAtomic,
} from "./legacyOriginMigration";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedLegacyUserData(userDataDir: string): { localStorageFile: string; idbFile: string } {
  const lsDir = path.join(userDataDir, "Local Storage", "leveldb");
  const idbDir = path.join(userDataDir, "IndexedDB", "file__0.indexeddb.leveldb");
  fs.mkdirSync(lsDir, { recursive: true });
  fs.mkdirSync(idbDir, { recursive: true });
  const localStorageFile = path.join(lsDir, "000003.log");
  const idbFile = path.join(idbDir, "000001.ldb");
  fs.writeFileSync(localStorageFile, "legacy-local-storage-bytes");
  fs.writeFileSync(idbFile, "legacy-indexeddb-bytes");
  return { localStorageFile, idbFile };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("originStorageCodec", () => {
  it("round-trips IndexedDB records containing Blobs, Uint8Arrays, ArrayBuffers, Dates, Maps, Sets, and special values bit-for-bit", async () => {
    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
    const sceneBlob = new Blob([jpegBytes], { type: "image/jpeg" });
    const fullBacking = new Uint8Array([99, 98, 10, 20, 30, 40, 97]);
    const subview = fullBacking.subarray(2, 6);
    const rawBuffer = new Uint8Array([1, 2, 3, 4, 250, 251, 252, 255]).buffer;

    const record = {
      id: "user:scene-1",
      name: "Mountain",
      blob: sceneBlob,
      width: 3840,
      height: 2400,
      addedAt: 1712345678901,
      binarySubview: subview,
      rawBuffer,
      createdAt: new Date("2026-01-15T12:30:00.000Z"),
      pattern: /daex-[a-z]+/gi,
      tags: new Set(["hero", "dark"]),
      meta: new Map<string, unknown>([["count", 42n], ["missing", undefined], ["nan", Number.NaN]]),
      escaped: { __daexCodecType: "user-provided-field", ok: true },
    };

    const encoded = await encodeStructuredValue(record);
    // Must survive full JSON serialization cleanly (IPC-safe, no Blob handles).
    const wireCopy = JSON.parse(JSON.stringify(encoded));
    const decoded = decodeStructuredValue(wireCopy) as typeof record;

    expect(decoded.id).toBe("user:scene-1");
    expect(decoded.name).toBe("Mountain");
    expect(decoded.blob).toBeInstanceOf(Blob);
    expect(decoded.blob.type).toBe("image/jpeg");
    expect(Array.from(new Uint8Array(await decoded.blob.arrayBuffer()))).toEqual(Array.from(jpegBytes));

    expect(decoded.binarySubview).toBeInstanceOf(Uint8Array);
    expect(Array.from(decoded.binarySubview)).toEqual([10, 20, 30, 40]);

    expect(decoded.rawBuffer).toBeInstanceOf(ArrayBuffer);
    expect(Array.from(new Uint8Array(decoded.rawBuffer))).toEqual([1, 2, 3, 4, 250, 251, 252, 255]);

    expect(decoded.createdAt).toBeInstanceOf(Date);
    expect(decoded.createdAt.toISOString()).toBe("2026-01-15T12:30:00.000Z");
    expect(decoded.pattern).toBeInstanceOf(RegExp);
    expect(decoded.pattern.source).toBe("daex-[a-z]+");
    expect(decoded.pattern.flags).toBe("gi");
    expect(Array.from(decoded.tags)).toEqual(["hero", "dark"]);
    expect(decoded.meta.get("count")).toBe(42n);
    expect(decoded.meta.has("missing")).toBe(true);
    expect(decoded.meta.get("missing")).toBeUndefined();
    expect(Number.isNaN(decoded.meta.get("nan"))).toBe(true);
    expect(decoded.escaped).toEqual({ __daexCodecType: "user-provided-field", ok: true });
  });

  it("includes every known DAEX renderer IndexedDB database name", () => {
    expect(KNOWN_LEGACY_INDEXEDDB_NAMES).toEqual(
      expect.arrayContaining([
        "daex-held-chat-attachments",
        "ade-scenes",
        "ade-scene-copies",
        "daex-cloud-transcript-cache",
      ]),
    );
  });
});

describe("runLegacyOriginMigration", () => {
  it("fast-skips brand-new clean profiles without launching hidden windows", async () => {
    const userDataDir = makeTempDir("daex-origin-fresh-");
    const transferRunner = vi.fn();

    expect(hasLegacyOriginStorageOnDisk(userDataDir)).toBe(false);

    const result = await runLegacyOriginMigration({
      userDataDir,
      rendererRoot: userDataDir,
      preloadPath: path.join(userDataDir, "originMigrate.cjs"),
      appVersion: "1.2.145",
      transferRunner,
      now: () => new Date("2026-12-10T12:00:00.000Z"),
    });

    expect(result.outcome).toBe("fresh_profile");
    expect(transferRunner).not.toHaveBeenCalled();

    const marker = readOriginMigrationMarker(userDataDir);
    expect(marker).toEqual({
      schema: 1,
      status: "fresh_profile",
      completedAt: "2026-12-10T12:00:00.000Z",
      appVersion: "1.2.145",
      localStorageKeys: 0,
      indexedDbDatabases: 0,
      indexedDbRecords: 0,
    });
  });

  it("is idempotent once the done marker exists", async () => {
    const userDataDir = makeTempDir("daex-origin-idempotent-");
    seedLegacyUserData(userDataDir);
    writeOriginMigrationMarkerAtomic(userDataDir, {
      schema: 1,
      status: "migrated",
      completedAt: "2026-12-10T11:00:00.000Z",
      appVersion: "1.2.145",
      localStorageKeys: 422,
      indexedDbDatabases: 4,
      indexedDbRecords: 19,
    });

    const transferRunner = vi.fn();
    const result = await runLegacyOriginMigration({
      userDataDir,
      rendererRoot: userDataDir,
      preloadPath: path.join(userDataDir, "originMigrate.cjs"),
      appVersion: "1.2.145",
      transferRunner,
    });

    expect(result.outcome).toBe("already_migrated");
    expect(transferRunner).not.toHaveBeenCalled();
  });

  it("writes the atomic done marker after verified transfer and never deletes legacy file:// storage", async () => {
    const userDataDir = makeTempDir("daex-origin-migrate-ok-");
    const { localStorageFile, idbFile } = seedLegacyUserData(userDataDir);
    const transferRunner = vi.fn(async () => ({
      localStorageKeys: 422,
      indexedDbDatabases: 4,
      indexedDbRecords: 28,
    }));

    const result = await runLegacyOriginMigration({
      userDataDir,
      rendererRoot: userDataDir,
      preloadPath: path.join(userDataDir, "originMigrate.cjs"),
      appVersion: "1.2.145",
      transferRunner,
      now: () => new Date("2026-12-10T12:05:00.000Z"),
    });

    expect(result.outcome).toBe("migrated");
    expect(transferRunner).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(originMigrationMarkerPath(userDataDir))).toBe(true);
    expect(readOriginMigrationMarker(userDataDir)).toMatchObject({
      schema: 1,
      status: "migrated",
      localStorageKeys: 422,
      indexedDbDatabases: 4,
      indexedDbRecords: 28,
    });
    // Non-destructive guarantee: legacy files remain untouched on disk.
    expect(fs.readFileSync(localStorageFile, "utf8")).toBe("legacy-local-storage-bytes");
    expect(fs.readFileSync(idbFile, "utf8")).toBe("legacy-indexeddb-bytes");
  });

  it("leaves the done marker unwritten on failure/timeout and caps retries cleanly", async () => {
    const userDataDir = makeTempDir("daex-origin-migrate-fail-");
    const { localStorageFile } = seedLegacyUserData(userDataDir);

    const timeoutError = Object.assign(new Error("timed out"), { timedOut: true });
    const failingRunner = vi.fn()
      .mockRejectedValueOnce(new Error("idb read error"))
      .mockRejectedValueOnce(timeoutError)
      .mockRejectedValueOnce(new Error("import verify failed"));

    const r1 = await runLegacyOriginMigration({
      userDataDir,
      rendererRoot: userDataDir,
      preloadPath: path.join(userDataDir, "originMigrate.cjs"),
      appVersion: "1.2.145",
      maxAttempts: 3,
      transferRunner: failingRunner,
    });
    expect(r1.outcome).toBe("failed");
    expect(readOriginMigrationMarker(userDataDir)).toBeNull();
    expect(readOriginMigrationAttempts(userDataDir)?.attempts).toBe(1);

    const r2 = await runLegacyOriginMigration({
      userDataDir,
      rendererRoot: userDataDir,
      preloadPath: path.join(userDataDir, "originMigrate.cjs"),
      appVersion: "1.2.145",
      maxAttempts: 3,
      transferRunner: failingRunner,
    });
    expect(r2.outcome).toBe("timed_out");
    expect(readOriginMigrationMarker(userDataDir)).toBeNull();
    expect(readOriginMigrationAttempts(userDataDir)?.attempts).toBe(2);

    const r3 = await runLegacyOriginMigration({
      userDataDir,
      rendererRoot: userDataDir,
      preloadPath: path.join(userDataDir, "originMigrate.cjs"),
      appVersion: "1.2.145",
      maxAttempts: 3,
      transferRunner: failingRunner,
    });
    expect(r3.outcome).toBe("failed");
    expect(readOriginMigrationMarker(userDataDir)).toBeNull();
    expect(readOriginMigrationAttempts(userDataDir)?.attempts).toBe(3);

    // 4th launch stops retrying immediately so startup never hangs forever.
    const r4 = await runLegacyOriginMigration({
      userDataDir,
      rendererRoot: userDataDir,
      preloadPath: path.join(userDataDir, "originMigrate.cjs"),
      appVersion: "1.2.145",
      maxAttempts: 3,
      transferRunner: failingRunner,
    });
    expect(r4.outcome).toBe("retry_cap_reached");
    expect(failingRunner).toHaveBeenCalledTimes(3);
    expect(fs.existsSync(localStorageFile)).toBe(true);
  });
});
