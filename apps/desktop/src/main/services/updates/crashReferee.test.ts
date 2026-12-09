import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createCrashReferee,
  createNodeCrashEvidenceScanner,
  parseMacOsKernBootTimeMs,
  resolveOsBootTimeMs,
  type CrashEvidence,
  type CrashRefereeFileSystem,
  type CrashRollbackRequest,
  type CrashRollbackResult,
  type UpdatePolicyDocument,
} from "./crashReferee";

function createMemoryFs(initial: Record<string, string> = {}): {
  fs: CrashRefereeFileSystem;
  files: Map<string, string>;
} {
  const files = new Map<string, string>(Object.entries(initial));
  return {
    files,
    fs: {
      readText: (filePath) => files.get(filePath) ?? null,
      writeTextAtomic: (filePath, content) => {
        files.set(filePath, content);
      },
      removeFile: (filePath) => {
        files.delete(filePath);
      },
    },
  };
}

function createHarness(options: {
  initialNowMs?: number;
  initialBootTimeMs?: number;
  evidence?: CrashEvidence[];
  rollbackImpl?: (req: CrashRollbackRequest) => Promise<CrashRollbackResult>;
  initialFiles?: Record<string, string>;
} = {}) {
  let now = options.initialNowMs ?? 100_000;
  let osBootTime = options.initialBootTimeMs ?? 10_000;
  const evidencePool: CrashEvidence[] = [...(options.evidence ?? [])];
  const mem = createMemoryFs(options.initialFiles);
  const rollbackCalls: CrashRollbackRequest[] = [];
  const stateDir = path.join("/mock", "rescue");
  const updatePolicyPath = path.join("/mock", "ade-home", "update-policy.json");

  const referee = createCrashReferee({
    stateDir,
    updatePolicyPath,
    fs: mem.fs,
    nowMs: () => now,
    getOsBootTimeMs: () => osBootTime,
    crashEvidenceScanner: {
      scanSince: (sinceMs) => evidencePool.filter((entry) => entry.timestampMs >= sinceMs),
    },
    rollbackRunner: {
      executeRollback: async (req) => {
        rollbackCalls.push(req);
        if (options.rollbackImpl) return options.rollbackImpl(req);
        return {
          ok: true,
          rolledBack: true,
          reason: "restored_fallback",
          restoredVersion: req.fallbackVersion,
        };
      },
    },
  });

  return {
    referee,
    mem,
    rollbackCalls,
    updatePolicyPath,
    setNow: (value: number) => {
      now = value;
    },
    advanceNow: (deltaMs: number) => {
      now += deltaMs;
    },
    setOsBootTime: (value: number) => {
      osBootTime = value;
    },
    addEvidence: (item: CrashEvidence) => {
      evidencePool.push(item);
    },
    readPolicy: (): UpdatePolicyDocument | null => {
      const raw = mem.files.get(updatePolicyPath);
      return raw ? (JSON.parse(raw) as UpdatePolicyDocument) : null;
    },
  };
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("createCrashReferee", () => {
  it("normal healthy boot clears unhealed state and resets strikes on subsequent boot", async () => {
    const h = createHarness();

    const boot1 = await h.referee.beginBoot({ version: "1.2.150", previousVersion: "1.2.149", pid: 1001 });
    expect(boot1.action).toBe("continue");
    expect(boot1.evaluation.outcome).toBe("no_marker");
    expect(h.referee.readLaunchMarker()?.healthy).toBe(false);

    h.advanceNow(1_500);
    const healthy = h.referee.markBootHealthy({ version: "1.2.150", pid: 1001 });
    expect(healthy?.healthy).toBe(true);
    expect(healthy?.healthyAtMs).toBe(101_500);

    h.advanceNow(5_000);
    const boot2 = await h.referee.beginBoot({ version: "1.2.150", previousVersion: "1.2.149", pid: 1002 });
    expect(boot2.action).toBe("continue");
    expect(boot2.evaluation.outcome).toBe("previous_boot_healthy");
    expect(boot2.evaluation.strikes).toBe(0);
    expect(h.rollbackCalls).toHaveLength(0);
  });

  it("force quit (unhealed marker with NO crash evidence) produces 0 strikes and never triggers rollback", async () => {
    const h = createHarness();

    await h.referee.beginBoot({ version: "1.2.150", previousVersion: "1.2.149", pid: 2001 });
    // User force-quits repeatedly during splash — no Crashpad dump, no macOS crash report.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      h.advanceNow(10_000);
      const decision = await h.referee.beginBoot({
        version: "1.2.150",
        previousVersion: "1.2.149",
        pid: 2002 + attempt,
      });
      expect(decision.action).toBe("continue");
      expect(decision.evaluation.outcome).toBe("no_crash_evidence");
      expect(decision.evaluation.strikes).toBe(0);
      expect(decision.evaluation.quarantined).toBe(false);
    }
    expect(h.rollbackCalls).toHaveLength(0);
    expect(h.referee.isVersionQuarantined("1.2.150")).toBe(false);
    expect(h.readPolicy()).toBeNull();
  });

  it("OS reboot mid-launch (startedAtMs < currentOsBootTimeMs) discards marker without counting even if crash files exist", async () => {
    const h = createHarness({ initialNowMs: 100_000, initialBootTimeMs: 10_000 });

    await h.referee.beginBoot({ version: "1.2.150", previousVersion: "1.2.149", pid: 3001 });
    // Even if an unrelated/late dump carries a timestamp after launch, the reboot check fires first.
    h.addEvidence({
      id: "crashpad:stale.dmp",
      kind: "crashpad_minidump",
      path: "/tmp/stale.dmp",
      timestampMs: 100_500,
    });

    // Machine reboots at t = 120_000; app relaunches at t = 140_000.
    h.setOsBootTime(120_000);
    h.setNow(140_000);
    const boot2 = await h.referee.beginBoot({ version: "1.2.150", previousVersion: "1.2.149", pid: 3002 });

    expect(boot2.action).toBe("continue");
    expect(boot2.evaluation.outcome).toBe("os_rebooted");
    expect(boot2.evaluation.strikes).toBe(0);
    expect(h.rollbackCalls).toHaveLength(0);
  });

  it("1 evidenced crash records 1 strike and allows one more attempt without premature rollback", async () => {
    const h = createHarness({ initialNowMs: 100_000, initialBootTimeMs: 10_000 });

    await h.referee.beginBoot({ version: "1.2.150", previousVersion: "1.2.149", pid: 4001 });
    h.addEvidence({
      id: "crashpad:crash-1.dmp",
      kind: "crashpad_minidump",
      path: "/crashpad/completed/crash-1.dmp",
      timestampMs: 100_400,
    });

    h.setNow(110_000);
    const boot2 = await h.referee.beginBoot({ version: "1.2.150", previousVersion: "1.2.149", pid: 4002 });

    expect(boot2.action).toBe("continue");
    expect(boot2.evaluation.outcome).toBe("crash_strike_recorded");
    expect(boot2.evaluation.strikes).toBe(1);
    expect(boot2.evaluation.quarantined).toBe(false);
    expect(h.rollbackCalls).toHaveLength(0);
    expect(h.referee.isVersionQuarantined("1.2.150")).toBe(false);

    // If the retry boots cleanly, the strike counter resets to 0.
    h.advanceNow(2_000);
    h.referee.markBootHealthy({ version: "1.2.150", pid: 4002 });
    expect(h.referee.readState().strikes).toBeNull();
  });

  it("2 consecutive evidenced crashes of the same version quarantine the version in update-policy.json and trigger rollback", async () => {
    const policyPath = path.join("/mock", "ade-home", "update-policy.json");
    const h = createHarness({
      initialNowMs: 100_000,
      initialBootTimeMs: 10_000,
      initialFiles: {
        [policyPath]: JSON.stringify({
          channel: "beta",
          skippedVersions: ["1.2.140"],
        }),
      },
    });

    // Boot 1 crashes with Crashpad minidump.
    await h.referee.beginBoot({ version: "1.2.150", previousVersion: "1.2.149", pid: 5001 });
    h.addEvidence({
      id: "crashpad:crash-1.dmp",
      kind: "crashpad_minidump",
      path: "/crashpad/completed/crash-1.dmp",
      timestampMs: 100_300,
    });

    // Boot 2 records strike 1 and crashes again with a macOS .ips crash report.
    h.setNow(110_000);
    const boot2 = await h.referee.beginBoot({ version: "1.2.150", previousVersion: "1.2.149", pid: 5002 });
    expect(boot2.action).toBe("continue");
    expect(boot2.evaluation.strikes).toBe(1);

    h.addEvidence({
      id: "macos:ADE-2026-12-09.ips",
      kind: "macos_crash_report",
      path: "/Users/me/Library/Logs/DiagnosticReports/ADE-2026-12-09.ips",
      timestampMs: 110_500,
      processName: "ADE",
    });

    // Boot 3 hits strike 2 -> quarantine + rollback!
    h.setNow(120_000);
    const boot3 = await h.referee.beginBoot({ version: "1.2.150", previousVersion: "1.2.149", pid: 5003 });

    expect(boot3.action).toBe("rolled_back");
    expect(boot3.evaluation.outcome).toBe("threshold_reached");
    expect(boot3.evaluation.strikes).toBe(2);
    expect(boot3.evaluation.quarantined).toBe(true);
    expect(boot3.rollbackResult).toMatchObject({ ok: true, rolledBack: true, restoredVersion: "1.2.149" });
    expect(h.rollbackCalls).toHaveLength(1);
    expect(h.rollbackCalls[0]).toMatchObject({
      brokenVersion: "1.2.150",
      fallbackVersion: "1.2.149",
      strikeCount: 2,
    });

    // Marker and strikes cleared for the restored version's fresh launch.
    expect(h.referee.readLaunchMarker()).toBeNull();
    expect(h.referee.readState().strikes).toBeNull();
    expect(h.referee.isVersionQuarantined("1.2.150")).toBe(true);

    // update-policy.json preserves unrelated fields and appends to skippedVersions.
    const policy = h.readPolicy();
    expect(policy?.channel).toBe("beta");
    expect(policy?.skippedVersions).toEqual(["1.2.140", "1.2.150"]);
    expect(policy?.quarantinedVersions?.["1.2.150"]).toMatchObject({
      strikeCount: 2,
      fallbackVersion: "1.2.149",
    });
  });

  it("never double-counts an already-consumed crash artifact on a subsequent force quit", async () => {
    const h = createHarness({ initialNowMs: 100_000, initialBootTimeMs: 10_000 });

    await h.referee.beginBoot({ version: "1.2.150", previousVersion: "1.2.149", pid: 5101 });
    h.addEvidence({
      id: "crashpad:only-one.dmp",
      kind: "crashpad_minidump",
      path: "/crashpad/completed/only-one.dmp",
      timestampMs: 120_000, // Even if a file's mtime is later than Boot 2's start.
    });

    h.setNow(110_000);
    const boot2 = await h.referee.beginBoot({ version: "1.2.150", previousVersion: "1.2.149", pid: 5102 });
    expect(boot2.evaluation.strikes).toBe(1);

    // Boot 2 is force-quit with no new crash dump.
    h.setNow(115_000);
    const boot3 = await h.referee.beginBoot({ version: "1.2.150", previousVersion: "1.2.149", pid: 5103 });
    expect(boot3.action).toBe("continue");
    expect(boot3.evaluation.outcome).toBe("no_crash_evidence");
    expect(boot3.evaluation.strikes).toBe(1);
    expect(h.rollbackCalls).toHaveLength(0);

    // Repeated watchdog evaluations of ONE crashed launch marker when a second
    // report (.ips) arrives later must count at most 1 strike (never 1->2).
    const h2 = createHarness({ initialNowMs: 200_000, initialBootTimeMs: 10_000 });
    await h2.referee.beginBoot({ version: "1.2.150", previousVersion: "1.2.149", pid: 5201 });
    h2.addEvidence({ id: "crashpad:boot1.dmp", kind: "crashpad_minidump", path: "/c/boot1.dmp", timestampMs: 200_300 });
    const eval1 = await h2.referee.evaluatePreviousBoot({ currentVersion: "1.2.150" });
    expect(eval1.outcome).toBe("crash_strike_recorded");
    expect(eval1.strikes).toBe(1);

    h2.addEvidence({
      id: "macos:ADE-boot1.ips",
      kind: "macos_crash_report",
      path: "/Library/Logs/DiagnosticReports/ADE-boot1.ips",
      timestampMs: 200_500,
      processName: "ADE",
    });
    const eval2 = await h2.referee.evaluatePreviousBoot({ currentVersion: "1.2.150" });
    expect(eval2.outcome).toBe("already_counted");
    expect(eval2.strikes).toBe(1);
    expect(eval2.shouldRollback).toBe(false);

    // Durable threshold rollback: if an earlier evaluation hits strike 2 and
    // persists pendingRollback before rollback runs, a subsequent beginBoot
    // still executes rollback instead of returning no_crash_evidence.
    h.addEvidence({
      id: "crashpad:watchdog-dmp",
      kind: "crashpad_minidump",
      path: "/crashpad/completed/watchdog-dmp.dmp",
      timestampMs: 115_300,
    });
    const thresholdEval = await h.referee.evaluatePreviousBoot({ currentVersion: "1.2.150" });
    expect(thresholdEval.outcome).toBe("threshold_reached");
    expect(thresholdEval.shouldRollback).toBe(true);
    expect(h.referee.readState().pendingRollback?.brokenVersion).toBe("1.2.150");

    h.setNow(125_000);
    const recoveryBoot = await h.referee.beginBoot({ version: "1.2.150", previousVersion: "1.2.149", pid: 5104 });
    expect(recoveryBoot.action).toBe("rolled_back");
    expect(recoveryBoot.evaluation.outcome).toBe("pending_rollback");
    expect(h.rollbackCalls).toHaveLength(1);
    expect(h.referee.readState().pendingRollback).toBeNull();
  });

  it("resets strike counter when version changes between strikes", async () => {
    const h = createHarness({ initialNowMs: 100_000, initialBootTimeMs: 10_000 });

    // v1.2.150 crashes once -> strike 1.
    await h.referee.beginBoot({ version: "1.2.150", previousVersion: "1.2.149", pid: 6001 });
    h.addEvidence({
      id: "crashpad:v150-crash-1.dmp",
      kind: "crashpad_minidump",
      path: "/crashpad/completed/v150-crash-1.dmp",
      timestampMs: 100_500,
    });
    h.setNow(110_000);
    const v150Boot2 = await h.referee.beginBoot({ version: "1.2.150", previousVersion: "1.2.149", pid: 6002 });
    expect(v150Boot2.evaluation.strikes).toBe(1);

    // User installs v1.2.151 before v1.2.150 heals -> counter resets cleanly.
    h.setNow(120_000);
    const v151Boot1 = await h.referee.beginBoot({ version: "1.2.151", previousVersion: "1.2.150", pid: 6003 });
    expect(v151Boot1.action).toBe("continue");
    expect(v151Boot1.evaluation.outcome).toBe("version_changed");
    expect(v151Boot1.evaluation.strikes).toBe(0);
    expect(h.referee.readState().strikes).toBeNull();

    // First crash of v1.2.151 starts at strike 1, NOT strike 2.
    h.addEvidence({
      id: "crashpad:v151-crash-1.dmp",
      kind: "crashpad_minidump",
      path: "/crashpad/completed/v151-crash-1.dmp",
      timestampMs: 120_500,
    });
    h.setNow(130_000);
    const v151Boot2 = await h.referee.beginBoot({ version: "1.2.151", previousVersion: "1.2.150", pid: 6004 });
    expect(v151Boot2.action).toBe("continue");
    expect(v151Boot2.evaluation.outcome).toBe("crash_strike_recorded");
    expect(v151Boot2.evaluation.strikes).toBe(1);
    expect(h.rollbackCalls).toHaveLength(0);
  });

  it("quarantines version and returns rollback_failed cleanly when rollback runner refuses unsafe payload", async () => {
    const h = createHarness({
      initialNowMs: 100_000,
      initialBootTimeMs: 10_000,
      rollbackImpl: async () => ({
        ok: false,
        rolledBack: false,
        reason: "checksum_mismatch",
        detail: "Cached fallback SHA-512 verification failed.",
      }),
    });

    await h.referee.beginBoot({ version: "1.2.150", previousVersion: "1.2.149", pid: 7001 });
    h.addEvidence({ id: "c1", kind: "crashpad_minidump", path: "/c1.dmp", timestampMs: 100_200 });
    h.setNow(110_000);
    await h.referee.beginBoot({ version: "1.2.150", previousVersion: "1.2.149", pid: 7002 });
    h.addEvidence({ id: "c2", kind: "crashpad_minidump", path: "/c2.dmp", timestampMs: 110_200 });

    h.setNow(120_000);
    const boot3 = await h.referee.beginBoot({ version: "1.2.150", previousVersion: "1.2.149", pid: 7003 });
    expect(boot3.action).toBe("rollback_failed");
    expect(boot3.rollbackResult).toMatchObject({ ok: false, rolledBack: false, reason: "checksum_mismatch" });
    expect(h.referee.isVersionQuarantined("1.2.150")).toBe(true);
    expect(h.readPolicy()?.skippedVersions).toContain("1.2.150");
    expect(h.referee.readState().lastRollback).toMatchObject({
      ok: false,
      brokenVersion: "1.2.150",
      reason: "checksum_mismatch",
    });
  });

  it("preserves existing structured skippedVersions objects in update-policy.json when quarantining", async () => {
    const h = createHarness({ initialNowMs: 100_000, initialBootTimeMs: 10_000 });
    h.mem.files.set(
      h.updatePolicyPath,
      JSON.stringify({
        schema: 1,
        skippedVersions: [{ version: "1.2.148", reason: "went_back", recordedAt: "2026-12-01T00:00:00.000Z" }],
      }),
    );

    await h.referee.beginBoot({ version: "1.2.150", previousVersion: "1.2.149", pid: 8001 });
    h.addEvidence({ id: "c1", kind: "crashpad_minidump", path: "/c1.dmp", timestampMs: 100_200 });
    h.setNow(110_000);
    await h.referee.beginBoot({ version: "1.2.150", previousVersion: "1.2.149", pid: 8002 });
    h.addEvidence({ id: "c2", kind: "crashpad_minidump", path: "/c2.dmp", timestampMs: 110_200 });
    h.setNow(120_000);
    await h.referee.beginBoot({ version: "1.2.150", previousVersion: "1.2.149", pid: 8003 });

    const policy = h.readPolicy();
    expect(policy?.skippedVersions).toContainEqual({
      version: "1.2.148",
      reason: "went_back",
      recordedAt: "2026-12-01T00:00:00.000Z",
    });
    expect(policy?.skippedVersions).toContain("1.2.150");
  });
});

describe("OS boot time & crash evidence scanner contracts", () => {
  it("parses macOS kern.boottime and falls back to uptime when unavailable", () => {
    expect(parseMacOsKernBootTimeMs("{ sec = 1700000000, usec = 456789 } Tue Nov 14 22:13:20 2023")).toBe(1700000000456);
    expect(
      resolveOsBootTimeMs({
        platform: "darwin",
        readMacKernBootTime: () => "{ sec = 1700000000, usec = 500000 }",
        nowMs: () => 1700005000000,
        uptimeSeconds: () => 5,
      }),
    ).toBe(1700000000500);
    expect(
      resolveOsBootTimeMs({
        platform: "win32",
        nowMs: () => 200_000,
        uptimeSeconds: () => 50,
      }),
    ).toBe(150_000);
  });

  it("scans Crashpad completed/pending minidumps and macOS crash reports while ignoring helper/non-crash .ips files", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "crash-referee-scan-"));
    tempDirs.push(root);
    const crashpadCompleted = path.join(root, "crashpad", "completed");
    const crashpadPending = path.join(root, "crashpad", "pending");
    const diagDir = path.join(root, "DiagnosticReports");
    fs.mkdirSync(crashpadCompleted, { recursive: true });
    fs.mkdirSync(crashpadPending, { recursive: true });
    fs.mkdirSync(diagDir, { recursive: true });

    const writeTimed = (filePath: string, content: string, mtimeMs: number) => {
      fs.writeFileSync(filePath, content, "utf8");
      const sec = mtimeMs / 1000;
      fs.utimesSync(filePath, sec, sec);
    };

    const sinceMs = 1_700_000_000_000;
    // Valid recent Crashpad dump in completed/
    writeTimed(path.join(crashpadCompleted, "recent.dmp"), "MDMP-payload", sinceMs + 2_000);
    // Empty placeholder dump (ignored)
    writeTimed(path.join(crashpadPending, "empty.dmp"), "", sinceMs + 2_000);
    // Older dump before launch (ignored)
    writeTimed(path.join(crashpadCompleted, "older.dmp"), "MDMP-old", sinceMs - 5_000);
    // Valid macOS main-process crash .ips (bug_type 309)
    writeTimed(
      path.join(diagDir, "ADE-2026-12-09-140000.ips"),
      `${JSON.stringify({ app_name: "ADE", bug_type: "309" })}\n{}`,
      sinceMs + 3_000,
    );
    // macOS non-crash diagnostic .ips (bug_type 202 wakeups/hang -> ignored)
    writeTimed(
      path.join(diagDir, "ADE-2026-12-09-140001.ips"),
      `${JSON.stringify({ app_name: "ADE", bug_type: "202" })}\n{}`,
      sinceMs + 4_000,
    );
    // Electron renderer helper crash (not main process -> ignored)
    writeTimed(
      path.join(diagDir, "ADE Helper (Renderer)-2026-12-09-140002.ips"),
      `${JSON.stringify({ app_name: "ADE Helper (Renderer)", bug_type: "309" })}\n{}`,
      sinceMs + 5_000,
    );
    // Unrelated app prefix match (ignored)
    writeTimed(
      path.join(diagDir, "ADEUpdater-2026-12-09-140003.crash"),
      "crash text",
      sinceMs + 6_000,
    );

    const scanner = createNodeCrashEvidenceScanner({
      platform: "darwin",
      crashpadDirs: [path.join(root, "crashpad")],
      macOsDiagnosticReportDirs: [diagDir],
      appProcessNames: ["ADE", "DAEX"],
    });

    const found = scanner.scanSince(sinceMs) as CrashEvidence[];
    expect(found).toHaveLength(2);
    expect(found.map((entry) => entry.kind)).toEqual(["crashpad_minidump", "macos_crash_report"]);
    expect(found.map((entry) => path.basename(entry.path))).toEqual([
      "recent.dmp",
      "ADE-2026-12-09-140000.ips",
    ]);
  });
});
