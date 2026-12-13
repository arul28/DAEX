import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearSkippedUpdateVersion,
  findCrossTrackRollback,
  findDeniedUpdateVersion,
  readUpdatePolicy,
  readUpdatePolicyWithSource,
  recordLastKnownGoodVersion,
  recordRecentlyInstalledUpdate,
  recordSkippedUpdateVersion,
  updatePolicyFilePath,
} from "./updatePolicyStore";

const tempRoots: string[] = [];

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-update-policy-test-"));
  tempRoots.push(root);
  return root;
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("updatePolicyStore", () => {
  it("recovers from the .lkg backup when update-policy.json is corrupt", () => {
    const root = tempRoot();
    const env: NodeJS.ProcessEnv = { ADE_HOME: root };

    recordSkippedUpdateVersion({
      version: "v1.2.128-beta.3",
      reason: "went_back",
      toVersion: "1.2.127",
      env,
      now: () => new Date("2026-12-01T10:00:00.000Z"),
    });
    recordLastKnownGoodVersion({
      version: "1.2.127",
      minCompatLevel: 2,
      env,
      now: () => new Date("2026-12-01T10:05:00.000Z"),
    });

    const policyPath = updatePolicyFilePath(env);
    expect(fs.existsSync(`${policyPath}.lkg`)).toBe(true);

    // Corrupt primary file as if power failed mid-write.
    fs.writeFileSync(policyPath, "{not-valid-json", "utf8");

    const recovered = readUpdatePolicyWithSource(env);
    expect(recovered.source).toBe("previous");
    expect(recovered.policy.skippedVersions).toEqual([
      {
        version: "1.2.128-beta.3",
        reason: "went_back",
        recordedAt: "2026-12-01T10:00:00.000Z",
        toVersion: "1.2.127",
      },
    ]);

    // Repairing a corrupt primary preserves the valid `.lkg` rather than overwriting it with corrupt bytes.
    const lkgBeforeRepair = fs.readFileSync(`${policyPath}.lkg`, "utf8");
    recordLastKnownGoodVersion({ version: "1.2.129", minCompatLevel: 2, env });
    expect(fs.readFileSync(`${policyPath}.lkg`, "utf8")).toBe(lkgBeforeRepair);
    expect(readUpdatePolicyWithSource(env)).toMatchObject({
      source: "primary",
      policy: { lastKnownGoodVersion: "1.2.129", minCompatLevel: 2 },
    });

    // When BOTH primary and `.lkg` are corrupt, guards and writes fail closed instead of treating policy as empty.
    fs.writeFileSync(policyPath, "{corrupt-primary", "utf8");
    fs.writeFileSync(`${policyPath}.lkg`, "{corrupt-lkg", "utf8");
    expect(() => findDeniedUpdateVersion("1.2.128-beta.3", env)).toThrow(/unreadable or corrupt/i);
    expect(() => recordSkippedUpdateVersion({ version: "1.2.130", reason: "manual", env })).toThrow(
      /unreadable or corrupt/i,
    );
  });

  it("matches skipped versions semantically, preserves monotonic minCompatLevel, and clears entries", () => {
    const root = tempRoot();
    const env: NodeJS.ProcessEnv = { ADE_HOME: root };

    // Accepts plain string skippedVersions entries written by minimal callers on disk.
    fs.writeFileSync(
      updatePolicyFilePath(env),
      JSON.stringify({
        schema: 1,
        skippedVersions: ["v1.2.140-beta.2"],
        lastKnownGoodVersion: "1.2.139",
        minCompatLevel: 3,
        updatedAt: "2026-12-01T12:00:00.000Z",
      }),
      "utf8",
    );

    expect(findDeniedUpdateVersion("1.2.140-beta.2", env)).toMatchObject({
      source: "update-policy",
      entry: { version: "1.2.140-beta.2" },
    });
    expect(findDeniedUpdateVersion("V1.2.140-beta.2", env)).not.toBeNull();
    expect(findDeniedUpdateVersion("1.2.140-beta.3", env)).toBeNull();

    // Lowering minCompatLevel is ignored; it stays monotonic.
    recordLastKnownGoodVersion({ version: "1.2.141", minCompatLevel: 1, env });
    expect(readUpdatePolicy(env)).toMatchObject({
      lastKnownGoodVersion: "1.2.141",
      minCompatLevel: 3,
    });

    clearSkippedUpdateVersion("v1.2.140-beta.2", env);
    expect(findDeniedUpdateVersion("1.2.140-beta.2", env)).toBeNull();
  });

  it("reads legacy desktop wentBackFrom and mirrors recentlyInstalledUpdate to desktop ade-state.json", () => {
    const root = tempRoot();
    const userData = path.join(root, "desktop-user-data");
    fs.mkdirSync(userData, { recursive: true });
    const statePath = path.join(userData, "ade-state.json");
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        lastProjectRoot: "/projects/demo",
        autoUpdatePreferences: {
          automaticInstall: false,
          onlyWhenIdle: true,
        },
        wentBackFrom: {
          version: "1.2.141-beta.1",
          toVersion: "1.2.140",
          at: "2026-12-01T08:00:00.000Z",
          pausedAutomaticInstall: true,
        },
      }),
      "utf8",
    );
    const env: NodeJS.ProcessEnv = {
      ADE_HOME: root,
      ADE_DESKTOP_USER_DATA_PATH: userData,
    };

    expect(findDeniedUpdateVersion("v1.2.141-beta.1", env)).toEqual({
      source: "desktop-state",
      entry: {
        version: "1.2.141-beta.1",
        reason: "went_back",
        recordedAt: "2026-12-01T08:00:00.000Z",
        toVersion: "1.2.140",
      },
    });
    expect(findCrossTrackRollback({ runningTrack: "stable", savedTrack: "beta", env })).toMatchObject({
      source: "desktop-state",
      entry: { version: "1.2.141-beta.1", toVersion: "1.2.140" },
    });

    recordRecentlyInstalledUpdate({
      update: {
        version: "1.2.142",
        fromVersion: "1.2.140",
        installedAt: "2026-12-02T09:00:00.000Z",
        source: "mac_closed_app",
        verified: true,
        verifiedAt: "2026-12-02T09:00:05.000Z",
        automatic: true,
      },
      env,
      platform: "darwin",
      repo: "arul28/DAEX",
    });

    expect(readUpdatePolicy(env)).toMatchObject({
      lastKnownGoodVersion: "1.2.142",
      recentlyInstalledUpdate: {
        version: "1.2.142",
        fromVersion: "1.2.140",
        source: "mac_closed_app",
        verified: true,
        automatic: true,
      },
    });
    const mirrored = JSON.parse(fs.readFileSync(statePath, "utf8")) as Record<string, unknown>;
    expect(mirrored.lastProjectRoot).toBe("/projects/demo");
    expect(mirrored.recentlyInstalledUpdate).toMatchObject({
      version: "1.2.142",
      fromVersion: "1.2.140",
      automatic: true,
      githubReleaseUrl: "https://github.com/arul28/DAEX/releases/tag/v1.2.142",
      serviceUpdatedAt: "2026-12-02T09:00:05.000Z",
    });

    clearSkippedUpdateVersion("1.2.141-beta.1", env, undefined, { syncDesktopState: true, platform: "darwin" });
    expect(findDeniedUpdateVersion("1.2.141-beta.1", env)).toBeNull();
    const afterClear = JSON.parse(fs.readFileSync(statePath, "utf8")) as Record<string, unknown>;
    expect(afterClear.wentBackFrom).toBeUndefined();
    expect(afterClear.autoUpdatePreferences).toEqual({ automaticInstall: true, onlyWhenIdle: true });
  });
});
