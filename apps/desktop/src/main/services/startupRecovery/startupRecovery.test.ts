import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  readSavedUpdateTrack,
  writeSavedUpdateTrack,
} from "../../../../../ade-cli/src/services/runtime/updateTrackStore";
import { resolveAdeLayout } from "../../../shared/adeLayout";
import { resolveBotsStateRoot, resolveMachineAdeLayout } from "../../../../../ade-cli/src/services/projects/machineLayout";
import type { AutoUpdateSnapshot } from "../../../shared/types";
import type { StartupRecoveryWindowState } from "../../../shared/types/startupRecovery";
import type { Logger } from "../logging/logger";
import { writeDbCompatRecord, readDbCompatRecord, dbCompatRecordPath, dbCompatLevelOf } from "../state/dbCompatRecord";
import { readGlobalState, writeGlobalState } from "../state/globalState";
import { checkTrackSwitch } from "../updates/trackSwitchGuard";
import { createTrackFeedPolicy } from "../updates/updateTrackFeed";
import {
  DatabaseRestoreError,
  listDatabaseCopies,
  listLocalDatabases,
  restoreDatabaseCopies,
  undoDatabaseRestore,
} from "./databaseCopies";
import { chooseGoBackPlan } from "./goBackPlan";
import { createStartupRecovery, type StartupRecoveryUpdates } from "./startupRecovery";
import { readUpdatePolicy, recordMachineWentBack, updatePolicyFilePath } from "./updatePolicyFile";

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
    flushSync: vi.fn(),
  };
}

function makeSnapshot(patch: Partial<AutoUpdateSnapshot> = {}): AutoUpdateSnapshot {
  return {
    status: "idle",
    currentVersion: "1.2.142-beta.3",
    version: null,
    latestKnownVersion: null,
    releaseNotesUrl: null,
    progressPercent: null,
    bytesPerSecond: null,
    transferredBytes: null,
    totalBytes: null,
    error: null,
    errorDetails: null,
    checkFailure: null,
    parked: null,
    lastInstallFailed: null,
    lastCheckedAt: null,
    installMode: "automatic",
    downloadUrl: null,
    recentlyInstalled: null,
    autoApplyPending: null,
    autoApplySuppressedUntil: null,
    updateTransaction: null,
    ...patch,
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Beta -> Go back -> Stable track and policy sync", () => {
  it("updates update-track.json and update-policy.json so future Stable updates are never frozen", () => {
    const home = makeTempDir("ade-goback-track-");
    const env = { ADE_HOME: home };
    const globalStatePath = path.join(home, "ade-state.json");
    const logger = makeLogger();

    writeGlobalState(globalStatePath, {
      autoUpdatePreferences: { automaticInstall: true, onlyWhenIdle: true },
    });
    writeSavedUpdateTrack("beta", env);

    // Seed an existing update-policy.json carrying `recentlyInstalledUpdate` and
    // a plain/v-prefixed skipped entry to verify schema alignment + preservation.
    fs.writeFileSync(
      updatePolicyFilePath(env),
      JSON.stringify({
        schema: 1,
        skippedVersions: ["v1.2.140-beta.1"],
        recentlyInstalledUpdate: {
          version: "1.2.142-beta.3",
          fromVersion: "1.2.141",
          installedAt: "2026-12-09T10:00:00.000Z",
          source: "desktop_app",
          verified: false,
          verifiedAt: null,
        },
      }),
      "utf8",
    );

    recordMachineWentBack({
      globalStatePath,
      fromVersion: "v1.2.142-beta.3",
      toVersion: "v1.2.141",
      targetLevel: 1,
      logger,
      env,
      now: () => new Date("2026-12-09T12:00:00.000Z"),
    });

    // Cross-track rollback switches update-track.json to stable.
    expect(readSavedUpdateTrack(env)?.track).toBe("stable");

    // Shared ~/.ade/update-policy.json matches Lane 5's exact schema (bare semver,
    // schema: 1, toVersion, updatedAt, preserved recentlyInstalledUpdate, .lkg backup).
    expect(readUpdatePolicy(env)).toEqual({
      schema: 1,
      skippedVersions: [
        { version: "1.2.140-beta.1", reason: "went_back", recordedAt: "" },
        {
          version: "1.2.142-beta.3",
          reason: "went_back",
          recordedAt: "2026-12-09T12:00:00.000Z",
          toVersion: "1.2.141",
        },
      ],
      lastKnownGoodVersion: "1.2.141",
      minCompatLevel: 1,
      recentlyInstalledUpdate: {
        version: "1.2.142-beta.3",
        fromVersion: "1.2.141",
        installedAt: "2026-12-09T10:00:00.000Z",
        source: "desktop_app",
        verified: false,
        verifiedAt: null,
      },
      updatedAt: "2026-12-09T12:00:00.000Z",
    });
    expect(fs.existsSync(`${updatePolicyFilePath(env)}.lkg`)).toBe(true);

    // Corrupting primary update-policy.json falls back cleanly to `.lkg`.
    const policySnapshot = fs.readFileSync(updatePolicyFilePath(env), "utf8");
    fs.writeFileSync(updatePolicyFilePath(env), "{corrupt", "utf8");
    expect(readUpdatePolicy(env).skippedVersions.map((e) => e.version)).toEqual(["1.2.140-beta.1"]);
    fs.writeFileSync(updatePolicyFilePath(env), policySnapshot, "utf8");

    // Legacy ade-state.json stays populated for backwards compatibility.
    const state = readGlobalState(globalStatePath);
    expect(state.wentBackFrom).toMatchObject({
      version: "1.2.142-beta.3",
      toVersion: "1.2.141",
      pausedAutomaticInstall: true,
    });
    expect(state.autoUpdatePreferences?.automaticInstall).toBe(false);

    // Relaunching on Stable 1.2.141 accepts the next Stable release (not frozen!)
    // and still refuses the skipped Beta even if switching back to Beta.
    const feed = createTrackFeedPolicy({
      updater: {},
      currentVersion: "1.2.141",
      overrideFeedUrl: undefined,
      releaseRepository: "arul28/DAEX",
      readSelectedTrack: () => readSavedUpdateTrack(env)?.track ?? null,
      skippedVersion: state.wentBackFrom?.version ?? null,
      readSkippedVersions: () => readUpdatePolicy(env).skippedVersions.map((entry) => entry.version),
      logger,
    });
    expect(feed.state()).toEqual({ selected: "stable", running: "stable", switching: null });
    expect(feed.acceptsOffer("1.2.142")).toBe(true);
    feed.beginSwitch("beta");
    expect(feed.acceptsOffer("1.2.142-beta.3")).toBe(false);
    expect(feed.acceptsOffer("1.2.142-beta.4")).toBe(true);

    // Unset autoUpdatePreferences (fresh default-ON install) also records pausedAutomaticInstall: true on rollback.
    const freshHome = makeTempDir("ade-goback-default-on-");
    const freshStatePath = path.join(freshHome, "ade-state.json");
    recordMachineWentBack({
      globalStatePath: freshStatePath,
      fromVersion: "1.2.146",
      toVersion: "1.2.145",
      logger,
      env: { ADE_HOME: freshHome },
    });
    const freshState = readGlobalState(freshStatePath);
    expect(freshState.wentBackFrom?.pausedAutomaticInstall).toBe(true);
    expect(freshState.autoUpdatePreferences?.automaticInstall).toBe(false);
  });
});

describe("Scouts database coverage", () => {
  it("includes ~/.ade/bots/state in listLocalDatabases, trackSwitchGuard, and goBackPlan", async () => {
    const home = makeTempDir("ade-scouts-db-");
    const env = { ADE_HOME: home };
    const layout = resolveMachineAdeLayout(env);
    const scoutsDbPath = resolveAdeLayout(resolveBotsStateRoot(layout)).dbPath;
    fs.mkdirSync(path.dirname(scoutsDbPath), { recursive: true });
    fs.writeFileSync(scoutsDbPath, "scouts-db-v2", "utf8");
    const copyPath = `${scoutsDbPath}.pre-1.2.142-beta.3-from-1.2.141.bak`;
    fs.writeFileSync(copyPath, "scouts-db-v1", "utf8");

    const listed = listLocalDatabases(env);
    const scoutsEntry = listed.find((db) => db.dbPath === scoutsDbPath);
    expect(scoutsEntry).toBeDefined();
    expect(scoutsEntry?.kind).toBe("machine");

    // goBackPlan includes Scouts DB in restores.
    const plan = chooseGoBackPlan({
      runningVersion: "1.2.142-beta.3",
      updateRecord: { version: "1.2.142-beta.3", fromVersion: "1.2.141" },
      databases: listed.map((database) => ({
        ...database,
        copies: listDatabaseCopies(database),
        openedOnRunningVersion: false,
      })),
      failedDbPath: null,
    });
    expect(plan?.targetVersion).toBe("1.2.141");
    expect(plan?.restores.some((entry) => entry.dbPath === scoutsDbPath)).toBe(true);

    // trackSwitchGuard blocks Beta -> Stable when Scouts DB has a higher compat level.
    fs.writeFileSync(
      dbCompatRecordPath(scoutsDbPath),
      JSON.stringify({ level: 3, lastOpenedVersion: "1.2.142-beta.3", updatedAt: null, firstOpenedAt: null, copiesClearedAt: null, keptClearedAt: null }),
      "utf8",
    );
    const check = await checkTrackSwitch({
      target: "stable",
      runningVersion: "1.2.142-beta.3",
      deps: {
        fetchJson: async () => ({ version: "1.2.141", tag: "v1.2.141", track: "stable", dbCompat: 1 }),
        listDatabasePaths: () => listLocalDatabases(env),
      },
    });
    expect(check.allowed).toBe(false);
    if (!check.allowed) {
      expect(check.reason).toContain("Scouts");
    }
  });
});

describe("Pruned beta 404 refusal and restore safety", () => {
  function setupRecoveryHarness(args: {
    home: string;
    runningVersion: string;
    fromVersion: string;
    fetchReleaseManifest: (version: string) => Promise<unknown | null>;
    quitAndInstall?: () => Promise<boolean>;
    checkOpenHolders?: (paths: readonly string[]) => readonly number[];
  }) {
    const logger = makeLogger();
    const env = { ADE_HOME: args.home };
    const globalStatePath = path.join(args.home, "ade-state.json");
    const dbPath = path.join(args.home, "ade.db");
    const copyPath = `${dbPath}.pre-${args.runningVersion}-from-${args.fromVersion}.bak`;

    fs.mkdirSync(args.home, { recursive: true });
    fs.writeFileSync(dbPath, "newer-db-bytes", "utf8");
    fs.writeFileSync(copyPath, "older-db-bytes", "utf8");
    writeDbCompatRecord(dbPath, args.runningVersion, logger, new Date(), { cleanOpen: false });
    writeGlobalState(globalStatePath, {
      autoUpdatePreferences: { automaticInstall: true, onlyWhenIdle: true },
      recentlyInstalledUpdate: {
        version: args.runningVersion,
        fromVersion: args.fromVersion,
        releaseNotesUrl: null,
        githubReleaseUrl: null,
        installedAt: new Date().toISOString(),
      },
    });
    writeSavedUpdateTrack("beta", env);

    const listeners = new Set<(snapshot: AutoUpdateSnapshot) => void>();
    let currentSnapshot = makeSnapshot({ currentVersion: args.runningVersion });
    const emitSnapshot = (next: AutoUpdateSnapshot) => {
      currentSnapshot = next;
      for (const listener of listeners) listener(next);
    };

    const startGoBack = vi.fn(async (version: string) => {
      emitSnapshot(makeSnapshot({ currentVersion: args.runningVersion, status: "ready", version }));
      return { ok: true as const };
    });
    const updates: StartupRecoveryUpdates = {
      startGoBack,
      getSnapshot: () => currentSnapshot,
      onStateChange: (cb) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      quitAndInstall: args.quitAndInstall ?? vi.fn(async () => true),
    };

    let lastWindowState: StartupRecoveryWindowState | null = null;
    const recovery = createStartupRecovery({
      logger,
      runningVersion: args.runningVersion,
      platform: "darwin",
      arch: "arm64",
      launchStartedAt: Date.now() - 1000,
      install: "supported",
      readUpdateRecord: () => ({ version: args.runningVersion, fromVersion: args.fromVersion }),
      readMachineFailure: () => null,
      readProjectFailure: () => null,
      classifyDatabaseError: () => null,
      openedOnRunningVersion: () => false,
      fileOpenedOnRunningVersion: () => false,
      findProjectDatabase: () => null,
      listDatabases: () => [{ kind: "machine", label: "this computer's DAEX data", dbPath }],
      listCopies: listDatabaseCopies,
      fetchReleaseManifest: args.fetchReleaseManifest,
      dbCompatLevelOf,
      updates,
      releaseDatabases: async () => {},
      restoreCopies: (plan, targetLevel) =>
        restoreDatabaseCopies({
          plan,
          runningVersion: args.runningVersion,
          targetLevel,
          logger,
          checkOpenHolders: args.checkOpenHolders ?? (() => []),
        }),
      undoRestore: (restored) =>
        undoDatabaseRestore({
          restored,
          logger,
          checkOpenHolders: () => [],
        }),
      recordWentBack: ({ fromVersion, toVersion, targetLevel }) =>
        recordMachineWentBack({
          globalStatePath,
          fromVersion,
          toVersion,
          targetLevel,
          logger,
          env,
        }),
      window: {
        show: (state) => { lastWindowState = state; },
        update: (state) => { lastWindowState = state; },
      },
      relaunch: async () => true,
      openLogsFolder: async () => "",
      logsFolder: path.join(args.home, "runtime"),
      copyText: () => {},
    });

    return {
      recovery,
      logger,
      env,
      globalStatePath,
      dbPath,
      copyPath,
      startGoBack,
      emitSnapshot,
      getWindowState: () => lastWindowState,
    };
  }

  it("refuses Go back to a pruned beta when release-manifest.json returns 404 instead of assuming level 1", async () => {
    const home = makeTempDir("ade-pruned-beta-");
    const harness = setupRecoveryHarness({
      home,
      runningVersion: "1.2.142-beta.3",
      fromVersion: "1.2.142-beta.2",
      fetchReleaseManifest: async () => null,
    });

    harness.recovery.noteWindowFailed("window_load_failed", "blank");
    await harness.recovery.handleAction("go_back");
    await harness.recovery.handleAction("confirm_go_back");

    expect(harness.startGoBack).not.toHaveBeenCalled();
    expect(harness.getWindowState()?.phase).toMatchObject({
      state: "failed",
      message: expect.stringContaining("1.2.142-beta.2 is no longer available"),
    });
  });

  it("still allows Go back to a pre-manifest Stable release on 404 when untouched databases are level 1", async () => {
    const home = makeTempDir("ade-legacy-stable-");
    const harness = setupRecoveryHarness({
      home,
      runningVersion: "1.2.142-beta.3",
      fromVersion: "1.2.100",
      fetchReleaseManifest: async () => null,
      quitAndInstall: async () => true,
    });

    harness.recovery.noteWindowFailed("window_load_failed", "blank");
    await harness.recovery.handleAction("go_back");
    await harness.recovery.handleAction("confirm_go_back");

    expect(harness.startGoBack).toHaveBeenCalledWith("1.2.100");
  });

  it("refuses POSIX database restore before moving any files when a local process still holds ade.db open", () => {
    const home = makeTempDir("ade-posix-holder-");
    const dbPath = path.join(home, "ade.db");
    const copyPath = `${dbPath}.pre-1.2.142-beta.3-from-1.2.141.bak`;
    fs.writeFileSync(dbPath, "newer-db", "utf8");
    fs.writeFileSync(copyPath, "older-db", "utf8");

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
        logger: makeLogger(),
        checkOpenHolders: () => [4242],
      });
    } catch (error) {
      thrown = error;
    }

    if (!(thrown instanceof DatabaseRestoreError)) {
      throw new Error(`expected DatabaseRestoreError, got ${String(thrown)}`);
    }
    expect(thrown.rolledBack).toBe(true);
    expect(fs.readFileSync(dbPath, "utf8")).toBe("newer-db");
    expect(fs.readFileSync(copyPath, "utf8")).toBe("older-db");
  });

  it("rolls back restored DBs, compat records, wentBackFrom, update-track.json, and update-policy.json if native handoff fails right after beforeInstall", async () => {
    const home = makeTempDir("ade-handoff-rollback-");
    let runBeforeInstall!: () => Promise<void>;

    const harness = setupRecoveryHarness({
      home,
      runningVersion: "1.2.142-beta.3",
      fromVersion: "1.2.141",
      fetchReleaseManifest: async () => ({ version: "1.2.141", tag: "v1.2.141", track: "stable", dbCompat: 1 }),
      quitAndInstall: async () => {
        await runBeforeInstall();
        // Verify beforeInstall really swapped everything before handoff failed.
        expect(fs.readFileSync(harness.dbPath, "utf8")).toBe("older-db-bytes");
        expect(readSavedUpdateTrack(harness.env)?.track).toBe("stable");
        expect(readGlobalState(harness.globalStatePath).wentBackFrom?.version).toBe("1.2.142-beta.3");
        expect(fs.existsSync(updatePolicyFilePath(harness.env))).toBe(true);
        // Simulate native installer handoff failure right after beforeInstall.
        return false;
      },
    });
    runBeforeInstall = () => harness.recovery.beforeInstall();

    const compatBefore = fs.readFileSync(dbCompatRecordPath(harness.dbPath), "utf8");

    harness.recovery.noteWindowFailed("window_load_failed", "blank");
    await harness.recovery.handleAction("go_back");
    await harness.recovery.handleAction("confirm_go_back");
    await vi.waitFor(() => expect(harness.getWindowState()?.phase.state).toBe("failed"));

    // Everything swapped by beforeInstall must be restored cleanly so the
    // still-running newer build never reopens older DBs with wentBackFrom set.
    expect(fs.readFileSync(harness.dbPath, "utf8")).toBe("newer-db-bytes");
    expect(fs.readFileSync(harness.copyPath, "utf8")).toBe("older-db-bytes");
    expect(fs.readFileSync(dbCompatRecordPath(harness.dbPath), "utf8")).toBe(compatBefore);
    expect(readDbCompatRecord(harness.dbPath)).toMatchObject({ lastOpenedVersion: "1.2.142-beta.3" });
    expect(readGlobalState(harness.globalStatePath).wentBackFrom).toBeUndefined();
    expect(readGlobalState(harness.globalStatePath).autoUpdatePreferences?.automaticInstall).toBe(true);
    expect(readSavedUpdateTrack(harness.env)?.track).toBe("beta");
    expect(fs.existsSync(updatePolicyFilePath(harness.env))).toBe(false);
  });

  it("also rolls back beforeInstall if an async snapshot error aborts installing after quitAndInstall returned true", async () => {
    const home = makeTempDir("ade-handoff-async-rollback-");
    let runBeforeInstall!: () => Promise<void>;

    const harness = setupRecoveryHarness({
      home,
      runningVersion: "1.2.142-beta.3",
      fromVersion: "1.2.141",
      fetchReleaseManifest: async () => ({ version: "1.2.141", tag: "v1.2.141", track: "stable", dbCompat: 1 }),
      quitAndInstall: async () => {
        await runBeforeInstall();
        harness.emitSnapshot(makeSnapshot({
          currentVersion: "1.2.142-beta.3",
          status: "installing",
          version: "1.2.141",
        }));
        return true;
      },
    });
    runBeforeInstall = () => harness.recovery.beforeInstall();

    harness.recovery.noteWindowFailed("window_load_failed", "blank");
    await harness.recovery.handleAction("go_back");
    await harness.recovery.handleAction("confirm_go_back");
    await vi.waitFor(() => expect(harness.getWindowState()?.phase.state).toBe("installing"));

    // Stale-handoff auto-retry (`installing` -> unparked `ready`) rolls back
    // `beforeInstall` without disarming `armed`, so the retry's `beforeInstall`
    // swaps DBs cleanly again; a subsequent terminal `parked` abort rolls back
    // and fails the phase.
    harness.emitSnapshot(makeSnapshot({
      currentVersion: "1.2.142-beta.3",
      status: "ready",
      version: "1.2.141",
      parked: null,
    }));
    expect(harness.getWindowState()?.phase.state).toBe("installing");
    expect(fs.readFileSync(harness.dbPath, "utf8")).toBe("newer-db-bytes");
    expect(readGlobalState(harness.globalStatePath).wentBackFrom).toBeUndefined();

    // Retry re-enters `beforeInstall` while still armed, then fails terminally.
    await harness.recovery.beforeInstall();
    expect(fs.readFileSync(harness.dbPath, "utf8")).toBe("older-db-bytes");
    harness.emitSnapshot(makeSnapshot({
      currentVersion: "1.2.142-beta.3",
      status: "installing",
      version: "1.2.141",
    }));

    // Squirrel/NSIS handoff fails asynchronously and parks the update.
    harness.emitSnapshot(makeSnapshot({
      currentVersion: "1.2.142-beta.3",
      status: "ready",
      version: "1.2.141",
      parked: { reason: "handoff_failed", at: Date.now() },
    }));

    expect(harness.getWindowState()?.phase.state).toBe("failed");
    expect(fs.readFileSync(harness.dbPath, "utf8")).toBe("newer-db-bytes");
    expect(fs.readFileSync(harness.copyPath, "utf8")).toBe("older-db-bytes");
    expect(readGlobalState(harness.globalStatePath).wentBackFrom).toBeUndefined();
    expect(readSavedUpdateTrack(harness.env)?.track).toBe("beta");
  });
});
