import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const { ipcHandlers, ipcListeners, removedChannels, removedListeners, windowPlans } = vi.hoisted(() => ({
  ipcHandlers: new Map<string, (event: unknown, payload?: unknown) => unknown>(),
  ipcListeners: new Map<string, Set<(event: unknown, payload?: unknown) => void>>(),
  removedChannels: [] as string[],
  removedListeners: [] as string[],
  windowPlans: [] as Array<(ctx: {
    webContentsId: number;
    runId: string;
    mode: string;
    url: string;
    webPreferences?: Record<string, unknown>;
  }) => Promise<void>>,
}));

vi.mock("electron", () => {
  let nextWebContentsId = 100;
  class FakeBrowserWindow {
    readonly webContents: {
      id: number;
      setWindowOpenHandler: ReturnType<typeof vi.fn>;
      on: ReturnType<typeof vi.fn>;
      once: ReturnType<typeof vi.fn>;
    };
    private destroyed = false;
    private readonly args: string[];
    private readonly webPreferences: Record<string, unknown>;

    constructor(opts: { webPreferences?: Record<string, unknown> & { additionalArguments?: string[] } } = {}) {
      const id = nextWebContentsId++;
      this.webPreferences = opts.webPreferences ?? {};
      this.args = opts.webPreferences?.additionalArguments ?? [];
      this.webContents = {
        id,
        setWindowOpenHandler: vi.fn(),
        on: vi.fn(),
        once: vi.fn(),
      };
    }

    async loadURL(url: string): Promise<void> {
      const modeArg = this.args.find((a) => a.startsWith("--daex-origin-migrate-mode=")) ?? "";
      const runArg = this.args.find((a) => a.startsWith("--daex-origin-migrate-run=")) ?? "";
      const plan = windowPlans.shift();
      if (plan) {
        await plan({
          webContentsId: this.webContents.id,
          mode: modeArg.split("=")[1] ?? "",
          runId: runArg.split("=")[1] ?? "",
          url,
          webPreferences: this.webPreferences,
        });
      }
    }

    isDestroyed(): boolean {
      return this.destroyed;
    }

    destroy(): void {
      this.destroyed = true;
    }
  }

  return {
    BrowserWindow: FakeBrowserWindow,
    ipcMain: {
      handle: (channel: string, handler: (event: unknown, payload?: unknown) => unknown) => {
        ipcHandlers.set(channel, handler);
      },
      removeHandler: (channel: string) => {
        ipcHandlers.delete(channel);
        removedChannels.push(channel);
      },
      on: (channel: string, listener: (event: unknown, payload?: unknown) => void) => {
        const set = ipcListeners.get(channel) ?? new Set();
        set.add(listener);
        ipcListeners.set(channel, set);
      },
      removeListener: (channel: string, listener: (event: unknown, payload?: unknown) => void) => {
        const set = ipcListeners.get(channel);
        if (set) {
          set.delete(listener);
          if (set.size === 0) ipcListeners.delete(channel);
        }
        removedListeners.push(channel);
      },
    },
  };
});

vi.mock("../../../shared/sentry/capture", () => ({
  captureError: vi.fn(),
  captureProblem: vi.fn(),
}));

import {
  decodeStructuredValue,
  encodeStructuredValue,
  KNOWN_LEGACY_INDEXEDDB_NAMES,
  originMigrateChannels,
  type OriginMigrateImportPlan,
  type SerializedIdbRecord,
} from "../../../shared/originStorageCodec";
import {
  executeElectronOriginStorageTransfer,
  hasLegacyOriginStorageOnDisk,
  ORIGIN_MIGRATE_STAGED_PAGE_PREFIX,
  originMigrationAttemptsPath,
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

const ORIGIN_MIGRATE_HTML = "<!doctype html><title>DAEX Storage Migration</title>";

/** A renderer root holding the bundled export page, like `dist/renderer` in `app.asar`. */
function makeRendererRoot(): string {
  const dir = makeTempDir("daex-origin-renderer-");
  fs.writeFileSync(path.join(dir, "origin-migrate.html"), ORIGIN_MIGRATE_HTML);
  return dir;
}

function stagedPages(userDataDir: string): string[] {
  return fs.readdirSync(userDataDir).filter((name) => name.startsWith(ORIGIN_MIGRATE_STAGED_PAGE_PREFIX));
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
  ipcHandlers.clear();
  ipcListeners.clear();
  removedChannels.length = 0;
  removedListeners.length = 0;
  windowPlans.length = 0;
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
      invalidDate: new Date(Number.NaN),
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
    expect(decoded.binarySubview.byteOffset).toBe(2);
    expect(decoded.binarySubview.byteLength).toBe(4);
    expect(decoded.binarySubview.buffer.byteLength).toBe(7);

    expect(decoded.rawBuffer).toBeInstanceOf(ArrayBuffer);
    expect(Array.from(new Uint8Array(decoded.rawBuffer))).toEqual([1, 2, 3, 4, 250, 251, 252, 255]);

    expect(decoded.createdAt).toBeInstanceOf(Date);
    expect(decoded.createdAt.toISOString()).toBe("2026-01-15T12:30:00.000Z");
    expect(decoded.invalidDate).toBeInstanceOf(Date);
    expect(Number.isNaN(decoded.invalidDate.getTime())).toBe(true);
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

  it("preserves cyclic graphs, shared references, sparse array holes, and own __proto__ properties", async () => {
    const shared = { tag: "shared" };
    const cyclic: Record<string, unknown> = { a: shared, b: shared };
    cyclic.self = cyclic;

    const sparse = new Array<unknown>(4);
    sparse[1] = "mid";
    sparse[3] = undefined;

    const withProto = Object.defineProperty({}, "__proto__", {
      value: { nested: 7 },
      enumerable: true,
      configurable: true,
      writable: true,
    });

    const payload = { cyclic, sparse, withProto };
    const wireCopy = JSON.parse(JSON.stringify(await encodeStructuredValue(payload)));
    const decoded = decodeStructuredValue(wireCopy) as {
      cyclic: Record<string, unknown>;
      sparse: unknown[];
      withProto: Record<string, unknown>;
    };

    expect(decoded.cyclic.self).toBe(decoded.cyclic);
    expect(decoded.cyclic.a).toBe(decoded.cyclic.b);
    expect((decoded.cyclic.a as { tag: string }).tag).toBe("shared");

    expect(decoded.sparse.length).toBe(4);
    expect(0 in decoded.sparse).toBe(false);
    expect(decoded.sparse[1]).toBe("mid");
    expect(2 in decoded.sparse).toBe(false);
    expect(3 in decoded.sparse).toBe(true);
    expect(decoded.sparse[3]).toBeUndefined();

    expect(Object.prototype.hasOwnProperty.call(decoded.withProto, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(decoded.withProto, "__proto__")?.value).toEqual({ nested: 7 });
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

describe("executeElectronOriginStorageTransfer", () => {
  it("transfers localStorage and binary IndexedDB chunks over webContents-scoped ephemeral IPC and removes all handlers afterward", async () => {
    const rawBlobBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 42, 99]);
    const encodedRecord: SerializedIdbRecord = {
      key: await encodeStructuredValue("user:scene-1"),
      value: await encodeStructuredValue({
        id: "user:scene-1",
        blob: new Blob([rawBlobBytes], { type: "image/jpeg" }),
      }),
    };

    const received: { plan: OriginMigrateImportPlan | null } = { plan: null };
    let receivedChunk: SerializedIdbRecord[] = [];
    let rejectedUnauthorized = false;

    windowPlans.push(
      async ({ webContentsId, runId, mode, webPreferences }) => {
        expect(mode).toBe("export");
        // Required so legacy `file://` localStorage stays readable with
        // `GrantFileProtocolExtraPrivileges: false` while keeping sandbox/isolation locked.
        expect(webPreferences).toMatchObject({
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          webSecurity: false,
          allowRunningInsecureContent: false,
          webviewTag: false,
        });
        const ch = originMigrateChannels(runId);
        // Any foreign webContents.id must be refused on migration IPC channels.
        try {
          ipcHandlers.get(ch.exportLocalStorage)?.({ sender: { id: webContentsId + 999 } }, []);
        } catch {
          rejectedUnauthorized = true;
        }
        const authorized = { sender: { id: webContentsId } };
        ipcHandlers.get(ch.exportLocalStorage)?.(authorized, [["theme", "dark"]]);
        ipcHandlers.get(ch.exportDbMeta)?.(authorized, {
          name: "ade-scenes",
          version: 1,
          stores: [{ name: "images", keyPath: "id", autoIncrement: false, indexes: [] }],
        });
        ipcHandlers.get(ch.exportStoreChunk)?.(authorized, {
          dbName: "ade-scenes",
          storeName: "images",
          chunkIndex: 0,
          records: [encodedRecord],
        });
        ipcHandlers.get(ch.exportDone)?.(authorized, {
          localStorageKeys: 1,
          indexedDbDatabases: 1,
          indexedDbRecords: 1,
        });
      },
      async ({ webContentsId, runId, mode, webPreferences }) => {
        expect(mode).toBe("import");
        expect(webPreferences).toMatchObject({
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          webSecurity: true,
          allowRunningInsecureContent: false,
          webviewTag: false,
        });
        const ch = originMigrateChannels(runId);
        const authorized = { sender: { id: webContentsId } };
        received.plan = ipcHandlers.get(ch.importGetPlan)?.(authorized) as OriginMigrateImportPlan;
        receivedChunk = ipcHandlers.get(ch.importGetChunk)?.(authorized, {
          dbName: "ade-scenes",
          storeName: "images",
          chunkIndex: 0,
        }) as SerializedIdbRecord[];
        ipcHandlers.get(ch.importDone)?.(authorized, {
          verified: true,
          localStorageKeys: 1,
          indexedDbDatabases: 1,
          indexedDbRecords: 1,
        });
      },
    );

    const stats = await executeElectronOriginStorageTransfer({
      legacyPageUrl: "file:///app/dist/renderer/origin-migrate.html",
      targetPageUrl: "daex-ui://app/origin-migrate.html",
      preloadPath: "/app/dist/preload/originMigrate.cjs",
      timeoutMs: 5_000,
    });

    expect(rejectedUnauthorized).toBe(true);
    expect(stats).toEqual({ localStorageKeys: 1, indexedDbDatabases: 1, indexedDbRecords: 1 });
    expect(received.plan?.localStorageEntries).toEqual([["theme", "dark"]]);
    expect(received.plan?.databases[0]?.stores[0]).toMatchObject({
      name: "images",
      chunkCount: 1,
      recordCount: 1,
    });
    expect(receivedChunk).toHaveLength(1);
    const decoded = decodeStructuredValue(receivedChunk[0].value) as { id: string; blob: Blob };
    expect(decoded.id).toBe("user:scene-1");
    expect(Array.from(new Uint8Array(await decoded.blob.arrayBuffer()))).toEqual(Array.from(rawBlobBytes));
    // All ephemeral IPC handlers and heartbeat listeners must be unregistered immediately after transfer.
    expect(ipcHandlers.size).toBe(0);
    expect(ipcListeners.size).toBe(0);
    expect(removedChannels.length).toBe(8);
    expect(removedListeners.length).toBe(1);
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
      rendererRoot: makeRendererRoot(),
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
    const rendererRoot = makeRendererRoot();

    const timeoutError = Object.assign(new Error("timed out"), { timedOut: true });
    const failingRunner = vi.fn()
      .mockRejectedValueOnce(new Error("idb read error"))
      .mockRejectedValueOnce(timeoutError)
      .mockRejectedValueOnce(new Error("import verify failed"));

    const r1 = await runLegacyOriginMigration({
      userDataDir,
      rendererRoot,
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
      rendererRoot,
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
      rendererRoot,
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
      rendererRoot,
      preloadPath: path.join(userDataDir, "originMigrate.cjs"),
      appVersion: "1.2.145",
      maxAttempts: 3,
      transferRunner: failingRunner,
    });
    expect(r4.outcome).toBe("retry_cap_reached");
    expect(failingRunner).toHaveBeenCalledTimes(3);
    expect(fs.existsSync(localStorageFile)).toBe(true);

    // Explicit forceRetry override allows recovery after fixing the underlying issue.
    const recoveryRunner = vi.fn(async () => ({
      localStorageKeys: 12,
      indexedDbDatabases: 1,
      indexedDbRecords: 3,
    }));
    const r5 = await runLegacyOriginMigration({
      userDataDir,
      rendererRoot,
      preloadPath: path.join(userDataDir, "originMigrate.cjs"),
      appVersion: "1.2.145",
      maxAttempts: 3,
      forceRetry: true,
      transferRunner: recoveryRunner,
    });
    expect(r5.outcome).toBe("migrated");
    expect(recoveryRunner).toHaveBeenCalledTimes(1);
    expect(readOriginMigrationMarker(userDataDir)?.status).toBe("migrated");
  });

  it("exports from a real-file copy of the bundled page in userData, sweeps stale copies, and removes its copy on success and failure", async () => {
    // A fused build (`GrantFileProtocolExtraPrivileges: false`) cannot load a
    // `file://` URL inside `app.asar` (`ERR_FILE_NOT_FOUND`), so the export page
    // must be a real file outside the renderer root.
    const userDataDir = makeTempDir("daex-origin-staged-");
    seedLegacyUserData(userDataDir);
    const rendererRoot = makeRendererRoot();
    const stale = path.join(userDataDir, `${ORIGIN_MIGRATE_STAGED_PAGE_PREFIX}deadbeefdeadbeef.html`);
    fs.writeFileSync(stale, "left by a crashed run");

    const seen: Array<{ url: string; html: string; staleExists: boolean; mode: number }> = [];
    const inspectStagedPage = (legacyPageUrl: string) => {
      const filePath = fileURLToPath(legacyPageUrl);
      expect(path.dirname(filePath)).toBe(userDataDir);
      seen.push({
        url: legacyPageUrl,
        html: fs.readFileSync(filePath, "utf8"),
        staleExists: fs.existsSync(stale),
        mode: fs.statSync(filePath).mode & 0o777,
      });
    };

    const failing = await runLegacyOriginMigration({
      userDataDir,
      rendererRoot,
      preloadPath: path.join(userDataDir, "originMigrate.cjs"),
      appVersion: "1.2.145",
      transferRunner: async ({ legacyPageUrl }) => {
        inspectStagedPage(legacyPageUrl);
        throw new Error("export failed");
      },
    });
    expect(failing.outcome).toBe("failed");
    expect(stagedPages(userDataDir)).toEqual([]);

    const ok = await runLegacyOriginMigration({
      userDataDir,
      rendererRoot,
      preloadPath: path.join(userDataDir, "originMigrate.cjs"),
      appVersion: "1.2.145",
      transferRunner: async ({ legacyPageUrl }) => {
        inspectStagedPage(legacyPageUrl);
        return { localStorageKeys: 1, indexedDbDatabases: 0, indexedDbRecords: 0 };
      },
    });
    expect(ok.outcome).toBe("migrated");
    expect(stagedPages(userDataDir)).toEqual([]);

    expect(seen).toHaveLength(2);
    expect(seen[0]!.url).not.toBe(seen[1]!.url);
    for (const run of seen) {
      expect(run.url.startsWith("file://")).toBe(true);
      expect(run.html).toBe(ORIGIN_MIGRATE_HTML);
      expect(run.staleExists).toBe(false);
      if (process.platform !== "win32") expect(run.mode).toBe(0o600);
    }
  });

  it("fails as a counted attempt, without a transfer or a leftover copy, when the bundled page cannot be staged", async () => {
    const userDataDir = makeTempDir("daex-origin-stage-fail-");
    seedLegacyUserData(userDataDir);
    const transferRunner = vi.fn();

    const result = await runLegacyOriginMigration({
      userDataDir,
      rendererRoot: makeTempDir("daex-origin-renderer-empty-"),
      preloadPath: path.join(userDataDir, "originMigrate.cjs"),
      appVersion: "1.2.145",
      transferRunner,
    });

    expect(result).toEqual({ outcome: "failed", attempts: 1, errorKind: "OriginMigrationPageStageError" });
    expect(transferRunner).not.toHaveBeenCalled();
    expect(readOriginMigrationMarker(userDataDir)).toBeNull();
    expect(stagedPages(userDataDir)).toEqual([]);
  });

  it("gives profiles capped by the beta.4 schema-1 attempt counter a fresh retry budget", async () => {
    const userDataDir = makeTempDir("daex-origin-beta4-cap-");
    seedLegacyUserData(userDataDir);
    fs.writeFileSync(
      originMigrationAttemptsPath(userDataDir),
      JSON.stringify({ schema: 1, attempts: 3, lastAttemptAt: "2026-12-09T10:00:00.000Z", lastOutcome: "failed" }),
    );
    expect(readOriginMigrationAttempts(userDataDir)).toBeNull();

    const failingRunner = vi.fn().mockRejectedValue(new Error("export failed"));
    const retried = await runLegacyOriginMigration({
      userDataDir,
      rendererRoot: makeRendererRoot(),
      preloadPath: path.join(userDataDir, "originMigrate.cjs"),
      appVersion: "1.2.145",
      maxAttempts: 3,
      transferRunner: failingRunner,
    });

    expect(failingRunner).toHaveBeenCalledTimes(1);
    expect(retried).toMatchObject({ outcome: "failed", attempts: 1 });
    expect(readOriginMigrationAttempts(userDataDir)).toMatchObject({ schema: 2, attempts: 1, lastOutcome: "failed" });
  });

  it("surfaces marker_write_failed when the atomic marker cannot be persisted", async () => {
    const userDataDir = makeTempDir("daex-origin-marker-fail-");
    // Place a directory at the marker file path so atomic rename fails deterministically.
    fs.mkdirSync(originMigrationMarkerPath(userDataDir), { recursive: true });

    const result = await runLegacyOriginMigration({
      userDataDir,
      rendererRoot: userDataDir,
      preloadPath: path.join(userDataDir, "originMigrate.cjs"),
      appVersion: "1.2.145",
      transferRunner: vi.fn(),
    });
    expect(result.outcome).toBe("marker_write_failed");
  });
});
