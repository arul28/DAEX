import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DB_COMPAT_LEVEL } from "../../../../desktop/src/shared/releaseCompat";
import { brainOwnedAppSettings } from "../../../../desktop/src/main/services/settings/brainOwnedAppSettings";
import { createBrainQuietAutoUpdater, type BrainFastLayerDeps } from "./brainQuietAutoUpdater";
import { activateStagedFastLayer, checkAndStageFastLayer } from "../../../../desktop/src/main/services/updates/fastLayerUpdate";
import { createLayerStore } from "../../../../desktop/src/main/services/shared/layers/layerStore";
import {
  buildLayerReleaseFixture,
  createFixtureFetch,
  createLayerSigner,
  fixtureBuiltinCompat,
  fixtureRuntimeEnv,
  type LayerReleaseFixture,
} from "../../../../desktop/src/main/services/shared/layers/layerRelease.testFixtures";
import { readSavedUpdateTrack } from "./updateTrackStore";

const tempRoots: string[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-brain-quiet-update-"));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("createBrainQuietAutoUpdater", () => {
  it("never silently installs across DB_COMPAT_LEVEL, skips desktop-open/manual_download, and honors 410/503 without GitHub fallback", async () => {
    const adeHome = makeTempHome();
    const env: NodeJS.ProcessEnv = { ADE_HOME: adeHome };
    const fetchGithub = vi.fn(async () => ({
      version: "1.2.200",
      tag: "v1.2.200",
      track: "stable",
      dbCompat: DB_COMPAT_LEVEL,
    }));
    const applyUpdate = vi.fn(async () => ({ ok: true }));

    // 1. Desktop open: returns immediately without polling policy or mutating update-track.json.
    const fetchPolicy = vi.fn(async () => ({
      appId: "daex",
      userId: "u1",
      track: "beta" as const,
      trackSource: "account" as const,
      trackUpdatedAt: 1,
      installTiming: null,
      ring: "default",
      halted: false,
      haltReason: null,
      halts: { stable: { halted: false, reason: null }, beta: { halted: false, reason: null } },
      revokedVersions: [],
      effectiveTargets: {
        stable: { version: null, ring: "default", source: "none" as const, halted: false, haltReason: null, revoked: false, revokedReason: null },
        beta: { version: null, ring: "default", source: "none" as const, halted: false, haltReason: null, revoked: false, revokedReason: null },
      },
    }));
    const openUpdater = createBrainQuietAutoUpdater({
      currentVersion: "1.2.150",
      env,
      readAutomaticInstallEnabled: () => true,
      readUpdateInstallMode: () => ({ updateInstallMode: "automatic" }),
      isDesktopAppOpen: async () => true,
      readActivity: async () => ({ idle: true }),
      trafficCopBaseUrl: () => "https://account.ade-app.dev",
      getTrafficCopAuth: async () => ({ accessToken: "tok", machineKey: "mk" }),
      fetchTrafficCopPolicyImpl: fetchPolicy,
      fetchGithubManifestImpl: fetchGithub,
      applyUpdate,
    });
    expect(await openUpdater.checkNow()).toEqual({ status: "skipped", reason: "desktop_app_open" });
    expect(fetchPolicy).not.toHaveBeenCalled();
    expect(readSavedUpdateTrack(env)).toBeNull();

    // 2. Linux .deb manual_download skips immediately.
    const debUpdater = createBrainQuietAutoUpdater({
      currentVersion: "1.2.150",
      env,
      readAutomaticInstallEnabled: () => true,
      readUpdateInstallMode: () => ({ updateInstallMode: "manual_download" }),
      isDesktopAppOpen: async () => false,
      readActivity: async () => ({ idle: true }),
      applyUpdate,
    });
    expect(await debUpdater.checkNow()).toEqual({ status: "skipped", reason: "manual_install_only" });

    // 3. Explicit 410 revocation stops without falling back to GitHub.
    const revokedUpdater = createBrainQuietAutoUpdater({
      currentVersion: "1.2.150",
      env,
      readAutomaticInstallEnabled: () => true,
      readUpdateInstallMode: () => ({ updateInstallMode: "automatic" }),
      isDesktopAppOpen: async () => false,
      readActivity: async () => ({ idle: true }),
      trafficCopBaseUrl: () => "https://account.ade-app.dev",
      fetchTrafficCopManifestImpl: async () => ({ kind: "revoked", version: "1.2.151", reason: "bad build" }),
      fetchGithubManifestImpl: fetchGithub,
      applyUpdate,
    });
    expect(await revokedUpdater.checkNow()).toEqual({ status: "skipped", reason: "revoked" });
    expect(fetchGithub).not.toHaveBeenCalled();

    // 4. DB_COMPAT_LEVEL bump is NEVER applied silently.
    const compatUpdater = createBrainQuietAutoUpdater({
      currentVersion: "1.2.150",
      env,
      readAutomaticInstallEnabled: () => true,
      readUpdateInstallMode: () => ({ updateInstallMode: "automatic" }),
      isDesktopAppOpen: async () => false,
      readActivity: async () => ({ idle: true }),
      fetchGithubManifestImpl: async () => ({
        version: "1.3.0",
        tag: "v1.3.0",
        track: "stable",
        dbCompat: DB_COMPAT_LEVEL + 1,
      }),
      applyUpdate,
    });
    expect(await compatUpdater.checkNow()).toEqual({ status: "skipped", reason: "db_compat_changed" });
    expect(applyUpdate).not.toHaveBeenCalled();
  });

  it("requires two quiet observations, defers if work starts during download, and reports staged (not completed) for detached helpers", async () => {
    const adeHome = makeTempHome();
    const env: NodeJS.ProcessEnv = { ADE_HOME: adeHome };
    let now = 1_000_000;
    let idle = true;
    const analyticsEvents: string[] = [];

    const updater = createBrainQuietAutoUpdater({
      currentVersion: "1.2.150",
      env,
      nowMs: () => now,
      quietGraceMs: 120_000,
      readAutomaticInstallEnabled: () => true,
      readUpdateInstallMode: () => ({ updateInstallMode: "automatic" }),
      isDesktopAppOpen: async () => false,
      readActivity: async () => ({ idle }),
      readUpdateStatus: () => null,
      fetchGithubManifestImpl: async () => ({
        version: "1.2.151",
        tag: "v1.2.151",
        track: "stable",
        dbCompat: DB_COMPAT_LEVEL,
      }),
      applyUpdate: async (_tag, opts) => {
        // Simulate a turn starting while downloading on the first apply attempt.
        const gate = await opts?.canApplyStaged?.();
        if (gate && !gate.allowed) {
          return { ok: true, detached: false, deferred: true, reason: gate.reason };
        }
        return { ok: true, detached: true };
      },
      captureAnalytics: (input) => {
        const outcome = input.properties?.outcome;
        if (typeof outcome === "string") analyticsEvents.push(outcome);
      },
    });

    // Observation 1: starts quiet grace window.
    expect(await updater.checkNow()).toEqual({ status: "waiting_quiet", version: "1.2.151" });
    // Before grace window elapses: still waiting.
    now += 60_000;
    expect(await updater.checkNow()).toEqual({ status: "waiting_quiet", version: "1.2.151" });
    // After grace window: launches detached helper -> returns `staged`, does NOT prematurely emit `completed`.
    now += 61_000;
    expect(await updater.checkNow()).toEqual({ status: "staged", version: "1.2.151" });
    expect(analyticsEvents).not.toContain("completed");

    // Verify canApplyStaged defers if work starts mid-download.
    now += 10_000;
    expect(await updater.checkNow()).toEqual({ status: "waiting_quiet", version: "1.2.151" });
    now += 121_000;
    const deferredUpdater = createBrainQuietAutoUpdater({
      currentVersion: "1.2.150",
      env,
      nowMs: () => now,
      quietGraceMs: 0,
      readAutomaticInstallEnabled: () => true,
      readUpdateInstallMode: () => ({ updateInstallMode: "automatic" }),
      isDesktopAppOpen: async () => false,
      readActivity: async () => ({ idle }),
      readUpdateStatus: () => null,
      fetchGithubManifestImpl: async () => ({
        version: "1.2.151",
        tag: "v1.2.151",
        track: "stable",
        dbCompat: DB_COMPAT_LEVEL,
      }),
      applyUpdate: async (_tag, opts) => {
        idle = false; // work began during download!
        const gate = await opts?.canApplyStaged?.();
        expect(gate).toEqual({ allowed: false, reason: "runtime_busy" });
        return { ok: true, detached: false, deferred: true, reason: gate?.reason };
      },
    });
    expect(await deferredUpdater.checkNow()).toEqual({ status: "waiting_quiet", version: "1.2.151" });
    expect(await deferredUpdater.checkNow()).toEqual({ status: "skipped", reason: "runtime_busy" });
    updater.stop();
    deferredUpdater.stop();
  });
});

describe("closed-app Brain: the automatic-install preference on a machine whose desktop never opens", () => {
  /** A Brain on a headless box: its desktop's `ade-state.json` in a temp folder, the desktop closed unless said. */
  const headlessBrain = (args: { userData: string; version?: string; desktopOpen?: boolean }) => createBrainQuietAutoUpdater({
    currentVersion: args.version ?? "1.2.150",
    env: { ADE_HOME: path.join(args.userData, "home"), ADE_DESKTOP_USER_DATA_PATH: args.userData },
    platform: "linux",
    arch: "x64",
    readUpdateInstallMode: () => ({ updateInstallMode: "automatic" }),
    isDesktopAppOpen: async () => args.desktopOpen === true,
    readActivity: async () => ({ idle: true }),
    trafficCopBaseUrl: () => null,
    // Up to date: the check ends after the preference is read.
    fetchGithubManifestImpl: async () => ({ version: args.version ?? "1.2.150", tag: `v${args.version ?? "1.2.150"}`, track: "stable", dbCompat: DB_COMPAT_LEVEL }),
    applyUpdate: vi.fn(async () => ({ ok: true })),
  });
  const writeState = (userData: string, state: Record<string, unknown>) => {
    fs.writeFileSync(path.join(userData, "ade-state.json"), JSON.stringify(state));
  };
  const readState = (userData: string) => JSON.parse(fs.readFileSync(path.join(userData, "ade-state.json"), "utf8")) as Record<string, any>;

  it("uses the machine opt-out before legacy state and restores the default on reset", async () => {
    const userData = makeTempHome();
    const settings = brainOwnedAppSettings(path.join(userData, "home"));
    const updater = headlessBrain({ userData });
    writeState(userData, { autoUpdateDefaultOnMigratedV1: true, autoUpdatePreferences: { automaticInstall: true } });
    settings.set("updates.automatic", false);
    expect(await updater.checkNow()).toMatchObject({ reason: "automatic_install_disabled" });
    writeState(userData, { autoUpdateDefaultOnMigratedV1: true, autoUpdatePreferences: { automaticInstall: false } });
    settings.clear("updates.automatic");
    expect(await updater.checkNow()).toMatchObject({ reason: "up_to_date" });
    updater.stop();
  });

  it("turns the legacy off on once, then keeps a later opt-out for good", async () => {
    const userData = makeTempHome();
    writeState(userData, { autoUpdatePreferences: { automaticInstall: false, onlyWhenIdle: false }, recentProjects: [] });

    expect(await headlessBrain({ userData }).checkNow()).not.toEqual({ status: "skipped", reason: "automatic_install_disabled" });
    expect(readState(userData)).toMatchObject({
      autoUpdateDefaultOnMigratedV1: true,
      autoUpdatePreferences: { automaticInstall: true, onlyWhenIdle: false },
      recentProjects: [],
    });

    // The person turns it off again; the next Brain leaves it off.
    writeState(userData, { ...readState(userData), autoUpdatePreferences: { automaticInstall: false, onlyWhenIdle: false } });
    expect(await headlessBrain({ userData }).checkNow()).toEqual({ status: "skipped", reason: "automatic_install_disabled" });
    expect(readState(userData).autoUpdatePreferences).toEqual({ automaticInstall: false, onlyWhenIdle: false });
  });

  it("keeps it off through a Go back pause, and turns it back on past the build Go back left", async () => {
    const userData = makeTempHome();
    brainOwnedAppSettings(path.join(userData, "home")).set("updates.automatic", true);
    const wentBackFrom = { version: "1.2.151", toVersion: "1.2.150", at: "2026-12-12T00:00:00.000Z" };
    writeState(userData, { autoUpdatePreferences: { automaticInstall: false, onlyWhenIdle: true }, wentBackFrom });

    expect(await headlessBrain({ userData }).checkNow()).toEqual({ status: "skipped", reason: "automatic_install_disabled" });
    expect(readState(userData)).toMatchObject({
      autoUpdateDefaultOnMigratedV1: true,
      autoUpdatePreferences: { automaticInstall: false },
      wentBackFrom: { ...wentBackFrom, pausedAutomaticInstall: true },
    });

    // A newer build (installed by hand) ends the pause.
    await headlessBrain({ userData, version: "1.2.152" }).checkNow();
    const after = readState(userData);
    expect(after.wentBackFrom).toBeUndefined();
    expect(after.autoUpdatePreferences.automaticInstall).toBe(true);
  });

  it("never writes while the desktop is open, and never rewrites a file it cannot read", async () => {
    const openData = makeTempHome();
    writeState(openData, { autoUpdatePreferences: { automaticInstall: false, onlyWhenIdle: true } });
    expect(await headlessBrain({ userData: openData, desktopOpen: true }).checkNow()).toEqual({ status: "skipped", reason: "desktop_app_open" });
    expect(readState(openData).autoUpdateDefaultOnMigratedV1).toBeUndefined();

    const corruptData = makeTempHome();
    fs.writeFileSync(path.join(corruptData, "ade-state.json"), "{\"autoUpdatePreferences\": {");
    expect(await headlessBrain({ userData: corruptData }).checkNow()).toEqual({ status: "skipped", reason: "automatic_install_disabled" });
    expect(fs.readFileSync(path.join(corruptData, "ade-state.json"), "utf8")).toBe("{\"autoUpdatePreferences\": {");
  });
});

describe("createBrainQuietAutoUpdater fast layers (closed app, macOS & Windows)", () => {
  function fastLayerDeps(args: {
    layersRootDir: string;
    signer: ReturnType<typeof createLayerSigner>;
    fixture: LayerReleaseFixture;
    restartBrain: BrainFastLayerDeps["restartBrain"];
    platform?: NodeJS.Platform;
  }): BrainFastLayerDeps {
    const platform = args.platform ?? "darwin";
    const builtin = fixtureBuiltinCompat();
    const layerRuntime = { keySet: args.signer.keySet, runtimeEnv: fixtureRuntimeEnv(builtin), builtinShellCompat: builtin };
    const server = createFixtureFetch(args.fixture);
    return {
      checkAndStage: (ctx) => checkAndStageFastLayer({
        surface: "cli",
        platform,
        trafficCopBaseUrl: ctx.baseUrl,
        auth: ctx.auth,
        track: ctx.track,
        effectiveVersion: builtin.shellVersion,
        shellVersion: builtin.shellVersion,
        activeLayerIds: { desktop: null, brain: null },
        layersRootDir: args.layersRootDir,
        layerRuntime,
        revokedVersions: ctx.revokedVersions,
        fetchOffer: async () => ({ kind: "ok", layerOffer: args.fixture.offer, version: String(args.fixture.offer.version) }),
        fetchArtifact: server.fetchImpl,
      }),
      activate: (staged) => activateStagedFastLayer({
        surface: "cli",
        platform,
        staged,
        layersRootDir: args.layersRootDir,
        layerRuntime,
        mode: "automatic",
      }),
      restartBrain: args.restartBrain,
    };
  }

  it.each(["darwin", "win32"] as const)(
    "stages Desktop + Brain layers while busy on %s, activates both once quiet, and restarts only the Brain (no full installer)",
    async (targetPlatform) => {
      const adeHome = makeTempHome();
      const layersRootDir = path.join(adeHome, "layers");
      const signer = createLayerSigner();
      const fixture = buildLayerReleaseFixture({ signer, version: "1.2.145-beta.1", seq: 7 });
      const restartBrain = vi.fn(async () => ({ ok: true }));
      const applyUpdate = vi.fn(async () => ({ ok: true }));
      const fetchGithub = vi.fn(async () => null);
      const updater = createBrainQuietAutoUpdater({
        currentVersion: "1.2.144",
        env: { ADE_HOME: adeHome },
        platform: targetPlatform,
        quietGraceMs: 0,
        readAutomaticInstallEnabled: () => true,
        readUpdateInstallMode: () => ({ updateInstallMode: "automatic" }),
        isDesktopAppOpen: async () => false,
        readActivity: async () => ({ idle: true }),
        trafficCopBaseUrl: () => "https://account.ade-app.dev",
        getTrafficCopAuth: async () => ({ accessToken: "tok", machineKey: "mk" }),
        fetchTrafficCopPolicyImpl: async () => { throw new Error("offline policy"); },
        fetchGithubManifestImpl: fetchGithub,
        applyUpdate,
        fastLayer: fastLayerDeps({ layersRootDir, signer, fixture, restartBrain, platform: targetPlatform }),
      });

      // First quiet observation: staged and verified, nothing active yet.
      expect(await updater.checkNow()).toEqual({ status: "waiting_quiet", version: "1.2.145-beta.1" });
      const desktop = createLayerStore({ layersRootDir, component: "desktop" });
      const brain = createLayerStore({ layersRootDir, component: "brain" });
      expect(desktop.readState().current).toBeNull();
      expect(brain.readState().current).toBeNull();
      expect(restartBrain).not.toHaveBeenCalled();

      // Still quiet: both layers activate; the Brain restarts onto its layer.
      expect(await updater.checkNow()).toEqual({ status: "applied", version: "1.2.145-beta.1" });
      expect(desktop.readState().current).toBe(fixture.layerIds.desktop);
      expect(brain.readState().current).toBe(fixture.layerIds.brain);
      expect(restartBrain).toHaveBeenCalledTimes(1);
      expect(applyUpdate).not.toHaveBeenCalled();
      expect(fetchGithub).not.toHaveBeenCalled();
      updater.stop();
    },
  );

  it("honors win32-scoped revocations on Windows while ignoring darwin-only revocations", async () => {
    const adeHome = makeTempHome();
    const layersRootDir = path.join(adeHome, "layers");
    const signer = createLayerSigner();
    const fixture = buildLayerReleaseFixture({ signer, version: "1.2.145-beta.1", seq: 7 });
    const restartBrain = vi.fn(async () => ({ ok: true }));
    const applyUpdate = vi.fn(async () => ({ ok: true }));
    let revokedPlatform: "darwin" | "win32" = "win32";
    const updater = createBrainQuietAutoUpdater({
      currentVersion: "1.2.144",
      env: { ADE_HOME: adeHome },
      platform: "win32",
      quietGraceMs: 0,
      readAutomaticInstallEnabled: () => true,
      readUpdateInstallMode: () => ({ updateInstallMode: "automatic" }),
      isDesktopAppOpen: async () => false,
      readActivity: async () => ({ idle: true }),
      trafficCopBaseUrl: () => "https://account.ade-app.dev",
      getTrafficCopAuth: async () => ({ accessToken: "tok", machineKey: "mk" }),
      fetchTrafficCopPolicyImpl: async () => ({
        appId: "daex-desktop",
        userId: "user-1",
        track: "stable",
        trackSource: "account",
        trackUpdatedAt: 1,
        installTiming: null,
        ring: "founder",
        halted: false,
        haltReason: null,
        halts: { stable: { halted: false, reason: null }, beta: { halted: false, reason: null } },
        revokedVersions: [{ appId: "daex-desktop", version: "1.2.145-beta.1", platform: revokedPlatform, reason: "broken on platform", revokedAt: 1 }],
        effectiveTargets: {
          stable: { version: "1.2.145-beta.1", source: "ring", ring: "founder", halted: false, haltReason: null, revoked: false, revokedReason: null },
          beta: { version: null, source: "none", ring: "founder", halted: false, haltReason: null, revoked: false, revokedReason: null },
        },
      }),
      fetchTrafficCopManifestImpl: async () => ({ kind: "not_found" }),
      fetchGithubManifestImpl: async () => null,
      applyUpdate,
      fastLayer: fastLayerDeps({ layersRootDir, signer, fixture, restartBrain, platform: "win32" }),
    });

    // win32 revocation blocks staging the offered 1.2.145-beta.1 layer on win32.
    const blocked = await updater.checkNow();
    expect(blocked.status).not.toBe("waiting_quiet");
    expect(createLayerStore({ layersRootDir, component: "desktop" }).readState().current).toBeNull();
    expect(restartBrain).not.toHaveBeenCalled();

    // When the revocation only targets darwin, win32 proceeds cleanly.
    revokedPlatform = "darwin";
    expect(await updater.checkNow()).toEqual({ status: "waiting_quiet", version: "1.2.145-beta.1" });
    expect(await updater.checkNow()).toEqual({ status: "applied", version: "1.2.145-beta.1" });
    expect(restartBrain).toHaveBeenCalledTimes(1);
    updater.stop();
  });

  it("skips when the fetched account policy sets installTiming to manual even if local read stays enabled", async () => {
    const adeHome = makeTempHome();
    const applyUpdate = vi.fn(async () => ({ ok: true }));
    const updater = createBrainQuietAutoUpdater({
      currentVersion: "1.2.144",
      env: { ADE_HOME: adeHome },
      platform: "darwin",
      quietGraceMs: 0,
      readAutomaticInstallEnabled: () => true,
      readUpdateInstallMode: () => ({ updateInstallMode: "automatic" }),
      isDesktopAppOpen: async () => false,
      readActivity: async () => ({ idle: true }),
      trafficCopBaseUrl: () => "https://account.ade-app.dev",
      getTrafficCopAuth: async () => ({ accessToken: "tok", machineKey: "mk" }),
      fetchTrafficCopPolicyImpl: async () => ({
        appId: "daex-desktop",
        userId: "user-1",
        track: "stable",
        trackSource: "account",
        trackUpdatedAt: 1,
        installTiming: "manual",
        ring: "founder",
        halted: false,
        haltReason: null,
        halts: { stable: { halted: false, reason: null }, beta: { halted: false, reason: null } },
        revokedVersions: [],
        effectiveTargets: {
          stable: { version: "1.2.145", source: "ring", ring: "founder", halted: false, haltReason: null, revoked: false, revokedReason: null },
          beta: { version: null, source: "none", ring: "founder", halted: false, haltReason: null, revoked: false, revokedReason: null },
        },
      }),
      fetchTrafficCopManifestImpl: async () => ({ kind: "not_found" }),
      fetchGithubManifestImpl: async () => null,
      applyUpdate,
    });
    expect(await updater.checkNow()).toEqual({ status: "skipped", reason: "automatic_install_disabled" });
    expect(applyUpdate).not.toHaveBeenCalled();
    updater.stop();
  });

  it("falls back to the full closed-app update when the offered layer changes the database", async () => {
    const adeHome = makeTempHome();
    const signer = createLayerSigner();
    const fixture = buildLayerReleaseFixture({
      signer,
      version: "1.2.145",
      seq: 8,
      builtin: fixtureBuiltinCompat({ schemaFingerprint: "schema-next-0000000", dbCompat: 2 }),
    });
    const restartBrain = vi.fn(async () => ({ ok: true }));
    const applyUpdate = vi.fn(async () => ({ ok: true }));
    const updater = createBrainQuietAutoUpdater({
      currentVersion: "1.2.144",
      env: { ADE_HOME: adeHome },
      platform: "darwin",
      quietGraceMs: 0,
      readAutomaticInstallEnabled: () => true,
      readUpdateInstallMode: () => ({ updateInstallMode: "automatic" }),
      isDesktopAppOpen: async () => false,
      readActivity: async () => ({ idle: true }),
      trafficCopBaseUrl: () => "https://account.ade-app.dev",
      getTrafficCopAuth: async () => ({ accessToken: "tok", machineKey: "mk" }),
      fetchTrafficCopPolicyImpl: async () => { throw new Error("offline policy"); },
      fetchTrafficCopManifestImpl: async () => ({ kind: "not_found" }),
      fetchGithubManifestImpl: async () => ({ version: "1.2.145", tag: "v1.2.145", track: "stable", dbCompat: DB_COMPAT_LEVEL }),
      applyUpdate,
      fastLayer: fastLayerDeps({ layersRootDir: path.join(adeHome, "layers"), signer, fixture, restartBrain }),
    });
    expect(await updater.checkNow()).toEqual({ status: "waiting_quiet", version: "1.2.145" });
    expect(await updater.checkNow()).toEqual({ status: "applied", version: "1.2.145" });
    expect(applyUpdate).toHaveBeenCalledTimes(1);
    expect(restartBrain).not.toHaveBeenCalled();
    updater.stop();
  });
});
