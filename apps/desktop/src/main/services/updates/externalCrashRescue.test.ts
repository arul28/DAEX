import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createCrashReferee, type CrashEvidence } from "./crashReferee";
import {
  assertRescueDirOutsideInstallDir,
  createCrashRefereeRollbackRunner,
  createExternalCrashRescue,
  resolveExternalRescueDir,
  retryOnFileLock,
  type RescueCommandRunner,
} from "./externalCrashRescue";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha512Of(content: string | Buffer): string {
  return createHash("sha512").update(content).digest("base64");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("external rescue path isolation and lock retry", () => {
  it("resolves rescue dirs strictly outside the app bundle / install folder on POSIX and Windows", () => {
    const macRescue = resolveExternalRescueDir({
      platform: "darwin",
      homeDir: "/Users/alice",
      env: {},
    });
    expect(macRescue).toBe("/Users/alice/.daex/rescue");
    expect(assertRescueDirOutsideInstallDir(macRescue, "/Applications/ADE.app", "darwin").ok).toBe(true);
    expect(assertRescueDirOutsideInstallDir("/Applications/ADE.app/Contents/rescue", "/Applications/ADE.app", "darwin").ok).toBe(false);

    const winRescue = resolveExternalRescueDir({
      platform: "win32",
      env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
    });
    expect(winRescue).toBe("C:\\Users\\alice\\AppData\\Local\\ADE\\rescue");
    expect(
      assertRescueDirOutsideInstallDir(winRescue, "C:\\Users\\alice\\AppData\\Local\\Programs\\ADE", "win32").ok,
    ).toBe(true);
    expect(
      assertRescueDirOutsideInstallDir(
        "C:\\Users\\alice\\AppData\\Local\\Programs\\ADE\\rescue",
        "C:\\Users\\alice\\AppData\\Local\\Programs\\ADE",
        "win32",
      ).ok,
    ).toBe(false);
  });

  it("retries transient Windows Defender EBUSY/EPERM locks with backoff and fails fast on non-lock errors", async () => {
    const waits: number[] = [];
    let attempts = 0;
    const result = await retryOnFileLock(
      () => {
        attempts += 1;
        if (attempts === 1) throw Object.assign(new Error("busy"), { code: "EBUSY" });
        if (attempts === 2) throw Object.assign(new Error("perm"), { code: "EPERM" });
        return "ok";
      },
      {
        backoffMs: [10, 20, 40],
        sleep: async (ms) => {
          waits.push(ms);
        },
      },
    );
    expect(result).toBe("ok");
    expect(attempts).toBe(3);
    expect(waits).toEqual([10, 20]);

    let nonLockAttempts = 0;
    await expect(
      retryOnFileLock(
        () => {
          nonLockAttempts += 1;
          throw Object.assign(new Error("no space"), { code: "ENOSPC" });
        },
        { backoffMs: [10, 20], sleep: async () => undefined },
      ),
    ).rejects.toThrow("no space");
    expect(nonLockAttempts).toBe(1);
  });
});

describe("createExternalCrashRescue", () => {
  it("refuses staging when rescueDir overlaps installDir or disk space preflight fails", async () => {
    const root = makeTempDir("ext-rescue-preflight-");
    const installDir = path.join(root, "Programs", "ADE");
    const insideRescueDir = path.join(installDir, "rescue");
    const sourceExe = path.join(root, "DAEX-1.2.149-win-x64.exe");
    const body = "signed-installer-payload";
    fs.mkdirSync(installDir, { recursive: true });
    fs.writeFileSync(sourceExe, body);

    const insideRescue = createExternalCrashRescue({
      platform: "win32",
      rescueDir: insideRescueDir,
      installDir,
      sleep: async () => undefined,
    });
    const overlap = await insideRescue.stageFallbackPayload({
      version: "1.2.149",
      sourcePath: sourceExe,
      expectedSha512Base64: sha512Of(body),
      signaturePin: { kind: "windows_authenticode", publisherSubject: "CN=DAEX Inc" },
    });
    expect(overlap).toMatchObject({ ok: false, reason: "rescue_inside_install_dir" });

    const externalDir = path.join(root, "rescue");
    const lowDiskRescue = createExternalCrashRescue({
      platform: "win32",
      rescueDir: externalDir,
      installDir,
      spaceHeadroomBytes: 100 * 1024 * 1024,
      readDiskSpace: () => ({ availableBytes: 50 * 1024 * 1024, volumePath: root }),
      sleep: async () => undefined,
    });
    const noSpace = await lowDiskRescue.stageFallbackPayload({
      version: "1.2.149",
      sourcePath: sourceExe,
      expectedSha512Base64: sha512Of(body),
      signaturePin: { kind: "windows_authenticode", publisherSubject: "CN=DAEX Inc" },
    });
    expect(noSpace).toMatchObject({ ok: false, reason: "insufficient_space" });
    expect(lowDiskRescue.readManifest().fallbackPayload).toBeNull();
  });

  it("protects fallback payload during GC while candidate version is in probation and cleans after soak passes", async () => {
    const root = makeTempDir("ext-rescue-probation-");
    const installDir = path.join(root, "Programs", "ADE");
    const rescueDir = path.join(root, "rescue");
    const sourceExe = path.join(root, "DAEX-1.2.149-win-x64.exe");
    const body = "fallback-installer-bytes";
    fs.mkdirSync(installDir, { recursive: true });
    fs.writeFileSync(sourceExe, body);

    let now = 1_000_000;
    const rescue = createExternalCrashRescue({
      platform: "win32",
      rescueDir,
      installDir,
      nowMs: () => now,
      spaceHeadroomBytes: 1024,
      readDiskSpace: () => ({ availableBytes: 10 * 1024 * 1024, volumePath: root }),
      sleep: async () => undefined,
    });

    const staged = await rescue.stageFallbackPayload({
      version: "1.2.149",
      candidateVersion: "1.2.150",
      sourcePath: sourceExe,
      expectedSha512Base64: sha512Of(body),
      signaturePin: { kind: "windows_authenticode", publisherSubject: "CN=DAEX Inc" },
      soakDurationMs: 60_000,
    });
    expect(staged.ok).toBe(true);
    const cachedFile = path.join(rescue.payloadsDir, staged.ok ? staged.payload.fileName : "");
    // Drop an unrelated orphan file to prove GC removes orphans while keeping active fallback.
    fs.writeFileSync(path.join(rescue.payloadsDir, "orphan.exe"), "stale");

    // 1. Before first healthy launch -> protected.
    const gcBeforeHealthy = await rescue.gcExpiredPayloads();
    expect(gcBeforeHealthy.inProbation).toBe(true);
    expect(gcBeforeHealthy.reason).toBe("in_probation");
    expect(gcBeforeHealthy.deleted).toEqual(["orphan.exe"]);
    expect(fs.existsSync(cachedFile)).toBe(true);

    // 2. First healthy launch recorded, soak NOT elapsed yet -> still protected!
    now += 5_000;
    const afterHealthy = await rescue.recordHealthyLaunch({ version: "1.2.150" });
    expect(afterHealthy?.firstHealthyLaunchAtMs).toBe(1_005_000);
    expect(afterHealthy?.passed).toBe(false);

    now += 30_000; // Only 30s of 60s soak elapsed.
    const gcMidSoak = await rescue.gcExpiredPayloads();
    expect(gcMidSoak.inProbation).toBe(true);
    expect(fs.existsSync(cachedFile)).toBe(true);

    // 3. After full soak duration elapses -> probation passes, GC removes cached fallback!
    now += 35_000;
    const gcAfterSoak = await rescue.gcExpiredPayloads();
    expect(gcAfterSoak.inProbation).toBe(false);
    expect(gcAfterSoak.reason).toBe("cleaned");
    expect(fs.existsSync(cachedFile)).toBe(false);
    expect(rescue.readManifest().fallbackPayload).toBeNull();
    expect(rescue.readManifest().probation?.passed).toBe(true);

    // 4. Second update staged without candidateVersion must clear the prior
    // passed probation so GC does not delete it before beginProbation() runs,
    // and overlapping GC + staging must serialize without deleting the new file.
    const sourceExe2 = path.join(root, "DAEX-1.2.150-win-x64.exe");
    const body2 = "fallback-installer-bytes-v150";
    fs.writeFileSync(sourceExe2, body2);
    const [staged2, concurrentGc] = await Promise.all([
      rescue.stageFallbackPayload({
        version: "1.2.150",
        sourcePath: sourceExe2,
        expectedSha512Base64: sha512Of(body2),
        signaturePin: { kind: "windows_authenticode", publisherSubject: "CN=DAEX Inc" },
      }),
      rescue.gcExpiredPayloads(),
    ]);
    expect(staged2.ok).toBe(true);
    expect(concurrentGc.inProbation).toBe(true);
    expect(concurrentGc.reason).toBe("awaiting_probation");
    const cachedFile2 = path.join(rescue.payloadsDir, staged2.ok ? staged2.payload.fileName : "");
    expect(fs.existsSync(cachedFile2)).toBe(true);
    expect(rescue.readManifest().fallbackPayload?.version).toBe("1.2.150");
    expect(rescue.readManifest().probation).toBeNull();
  });

  it("refuses unsafe rollback when cached fallback payload is tampered or fails Windows Authenticode pin", async () => {
    const root = makeTempDir("ext-rescue-tamper-win-");
    const installDir = path.join(root, "Programs", "ADE");
    const rescueDir = path.join(root, "rescue");
    const sourceExe = path.join(root, "DAEX-1.2.149-win-x64.exe");
    const body = "authentic-windows-installer-bytes";
    fs.mkdirSync(installDir, { recursive: true });
    fs.writeFileSync(sourceExe, body);

    let launched = false;
    let authenticodeOutput = JSON.stringify({ status: "Valid", subject: "CN=Evil Signer" });
    const rescue = createExternalCrashRescue({
      platform: "win32",
      rescueDir,
      installDir,
      spaceHeadroomBytes: 1024,
      readDiskSpace: () => ({ availableBytes: 10 * 1024 * 1024, volumePath: root }),
      resolveWindowsTool: () => "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      runCommand: () => ({ status: 0, stdout: authenticodeOutput, stderr: "" }),
      launchWindowsInstaller: async () => {
        launched = true;
        return { ok: true };
      },
      sleep: async () => undefined,
    });

    const staged = await rescue.stageFallbackPayload({
      version: "1.2.149",
      candidateVersion: "1.2.150",
      sourcePath: sourceExe,
      expectedSha512Base64: sha512Of(body),
      signaturePin: { kind: "windows_authenticode", publisherSubject: "CN=DAEX Inc, O=DAEX" },
    });
    expect(staged.ok).toBe(true);

    // 1. Publisher mismatch -> refuses rollback fail-closed.
    const wrongPublisher = await rescue.executeRollback({
      brokenVersion: "1.2.150",
      fallbackVersion: "1.2.149",
      strikeCount: 2,
      evidence: [],
    });
    expect(wrongPublisher).toMatchObject({ ok: false, rolledBack: false, reason: "publisher_mismatch" });
    expect(launched).toBe(false);

    // 2. Tamper one byte on disk -> refuses rollback with checksum_mismatch (same length!).
    authenticodeOutput = JSON.stringify({ status: "Valid", subject: "CN=DAEX Inc, O=DAEX" });
    const cachedPath = path.join(rescue.payloadsDir, staged.ok ? staged.payload.fileName : "");
    fs.writeFileSync(cachedPath, "Xuthentic-windows-installer-bytes");
    const tampered = await rescue.executeRollback({
      brokenVersion: "1.2.150",
      fallbackVersion: "1.2.149",
      strikeCount: 2,
      evidence: [],
    });
    expect(tampered).toMatchObject({ ok: false, rolledBack: false, reason: "checksum_mismatch" });
    expect(launched).toBe(false);
  });

  it("verifies macOS codesign, Team ID, bundle ID, and version before atomic bundle swap rollback", async () => {
    const root = makeTempDir("ext-rescue-mac-");
    const appsDir = path.join(root, "Applications");
    const installDir = path.join(appsDir, "ADE.app");
    const rescueDir = path.join(root, ".ade", "rescue");
    const sourceZip = path.join(root, "DAEX-1.2.149-arm64-mac.zip");
    const zipBytes = "fake-signed-zip-archive";
    fs.mkdirSync(path.join(installDir, "Contents"), { recursive: true });
    fs.writeFileSync(path.join(installDir, "Contents", "marker.txt"), "broken-1.2.150");
    fs.writeFileSync(sourceZip, zipBytes);

    let teamIdReturned = "VQ372F39G6";
    let bundleIdReturned = "com.ade.desktop";
    let relaunchedPath: string | null = null;
    let serviceStopped = false;

    const runCommand: RescueCommandRunner = (command, args) => {
      if (command === "/usr/bin/ditto") {
        const expandDir = args[3]!;
        const extractedBundle = path.join(expandDir, "ADE.app", "Contents");
        fs.mkdirSync(extractedBundle, { recursive: true });
        fs.writeFileSync(path.join(extractedBundle, "marker.txt"), "known-good-1.2.149");
        return { status: 0, stdout: "", stderr: "" };
      }
      if (command === "/usr/bin/codesign" && args[0] === "--verify") {
        return { status: 0, stdout: "", stderr: "" };
      }
      if (command === "/usr/bin/codesign" && args[0] === "-dv") {
        return { status: 0, stdout: "", stderr: `TeamIdentifier=${teamIdReturned}\n` };
      }
      return { status: 1, stdout: "", stderr: "unexpected command" };
    };

    const rescue = createExternalCrashRescue({
      platform: "darwin",
      rescueDir,
      installDir,
      spaceHeadroomBytes: 1024,
      readDiskSpace: () => ({ availableBytes: 10 * 1024 * 1024, volumePath: root }),
      runCommand,
      readMacBundleInfo: () => ({ id: bundleIdReturned, version: "1.2.149", executable: "ADE" }),
      stopService: () => {
        serviceStopped = true;
        return { ok: true };
      },
      relaunchMacApp: async (appPath) => {
        relaunchedPath = appPath;
        return { ok: true };
      },
      sleep: async () => undefined,
    });

    const staged = await rescue.stageFallbackPayload({
      version: "1.2.149",
      candidateVersion: "1.2.150",
      sourcePath: sourceZip,
      expectedSha512Base64: sha512Of(zipBytes),
      signaturePin: {
        kind: "macos_codesign",
        teamId: "VQ372F39G6",
        bundleId: "com.ade.desktop",
        appBundleName: "ADE.app",
      },
    });
    expect(staged.ok).toBe(true);

    // Wrong Team ID -> refuses without touching ADE.app or stopping service.
    teamIdReturned = "EVILTEAM99";
    const badTeam = await rescue.executeRollback({
      brokenVersion: "1.2.150",
      fallbackVersion: "1.2.149",
      strikeCount: 2,
      evidence: [],
    });
    expect(badTeam).toMatchObject({ ok: false, rolledBack: false, reason: "team_id_mismatch" });
    expect(serviceStopped).toBe(false);
    expect(fs.readFileSync(path.join(installDir, "Contents", "marker.txt"), "utf8")).toBe("broken-1.2.150");

    // Wrong bundle ID -> refuses without touching ADE.app.
    teamIdReturned = "VQ372F39G6";
    bundleIdReturned = "com.evil.other";
    const badBundle = await rescue.executeRollback({
      brokenVersion: "1.2.150",
      fallbackVersion: "1.2.149",
      strikeCount: 2,
      evidence: [],
    });
    expect(badBundle).toMatchObject({ ok: false, rolledBack: false, reason: "bundle_id_mismatch" });
    expect(serviceStopped).toBe(false);

    // Path-traversal appBundleName in manifest -> refused cleanly before extraction.
    const savedManifestRaw = fs.readFileSync(rescue.manifestPath, "utf8");
    const tamperedManifest = JSON.parse(savedManifestRaw) as {
      fallbackPayload: { signaturePin: { appBundleName?: string } };
    };
    tamperedManifest.fallbackPayload.signaturePin.appBundleName = "../../Evil.app";
    fs.writeFileSync(rescue.manifestPath, JSON.stringify(tamperedManifest));
    const traversalRefused = await rescue.verifyFallbackPayload({ expectedVersion: "1.2.149" });
    expect(traversalRefused).toMatchObject({ ok: false, reason: "no_cached_payload" });
    fs.writeFileSync(rescue.manifestPath, savedManifestRaw);

    // Valid Team ID + bundle ID + SHA-512 -> performs atomic swap and relaunches restored bundle!
    bundleIdReturned = "com.ade.desktop";
    const swapped = await rescue.executeRollback({
      brokenVersion: "1.2.150",
      fallbackVersion: "1.2.149",
      strikeCount: 2,
      evidence: [],
    });
    expect(swapped).toMatchObject({
      ok: true,
      rolledBack: true,
      reason: "macos_bundle_swapped",
      restoredVersion: "1.2.149",
    });
    expect(serviceStopped).toBe(true);
    expect(relaunchedPath).toBe(installDir);
    expect(fs.readFileSync(path.join(installDir, "Contents", "marker.txt"), "utf8")).toBe("known-good-1.2.149");
  });

  it("wires cleanly into createCrashReferee for end-to-end 2-strike Windows rollback", async () => {
    const root = makeTempDir("ext-rescue-e2e-");
    const installDir = path.join(root, "Programs", "ADE");
    const rescueDir = path.join(root, "rescue");
    const policyPath = path.join(root, "ade-home", "update-policy.json");
    const sourceExe = path.join(root, "DAEX-1.2.149-win-x64.exe");
    const exeBytes = "valid-nsis-installer-1.2.149";
    fs.mkdirSync(installDir, { recursive: true });
    fs.writeFileSync(sourceExe, exeBytes);

    let now = 500_000;
    const osBootTime = 100_000;
    const evidence: CrashEvidence[] = [];
    const launchedInstallers: Array<{ path: string; args: string[] }> = [];
    let launchAttempts = 0;

    const rescue = createExternalCrashRescue({
      platform: "win32",
      rescueDir,
      installDir,
      nowMs: () => now,
      spaceHeadroomBytes: 1024,
      readDiskSpace: () => ({ availableBytes: 10 * 1024 * 1024, volumePath: root }),
      resolveWindowsTool: () => "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      runCommand: () => ({
        status: 0,
        stdout: JSON.stringify({ status: "Valid", subject: "CN=DAEX Inc" }),
        stderr: "",
      }),
      launchWindowsInstaller: async ({ installerPath, installerArgs }) => {
        launchAttempts += 1;
        // Simulate transient Windows Defender EBUSY lock on first spawn attempt.
        if (launchAttempts === 1) {
          return { ok: false, code: "EBUSY", detail: "antivirus scan in progress" };
        }
        launchedInstallers.push({ path: installerPath, args: installerArgs });
        return { ok: true };
      },
      sleep: async () => undefined,
    });

    const staged = await rescue.stageFallbackPayload({
      version: "1.2.149",
      candidateVersion: "1.2.150",
      sourcePath: sourceExe,
      expectedSha512Base64: sha512Of(exeBytes),
      signaturePin: { kind: "windows_authenticode", publisherSubject: "CN=DAEX Inc" },
    });
    expect(staged.ok).toBe(true);

    const referee = createCrashReferee({
      stateDir: rescue.rescueDir,
      updatePolicyPath: policyPath,
      nowMs: () => now,
      getOsBootTimeMs: () => osBootTime,
      crashEvidenceScanner: { scanSince: (sinceMs) => evidence.filter((e) => e.timestampMs >= sinceMs) },
      rollbackRunner: createCrashRefereeRollbackRunner(rescue),
    });

    // Boot 1 crashes.
    await referee.beginBoot({ version: "1.2.150", previousVersion: "1.2.149", pid: 8001 });
    evidence.push({ id: "dmp-1", kind: "crashpad_minidump", path: "/c/1.dmp", timestampMs: 500_200 });

    // Boot 2 records strike 1 and crashes again.
    now = 510_000;
    const boot2 = await referee.beginBoot({ version: "1.2.150", previousVersion: "1.2.149", pid: 8002 });
    expect(boot2.action).toBe("continue");
    expect(boot2.evaluation.strikes).toBe(1);
    evidence.push({ id: "dmp-2", kind: "crashpad_minidump", path: "/c/2.dmp", timestampMs: 510_200 });

    // Boot 3 triggers quarantine + external Windows rollback from outside installDir.
    now = 520_000;
    const boot3 = await referee.beginBoot({ version: "1.2.150", previousVersion: "1.2.149", pid: 8003 });
    expect(boot3.action).toBe("rolled_back");
    expect(boot3.rollbackResult).toMatchObject({
      ok: true,
      rolledBack: true,
      reason: "windows_installer_launched",
      restoredVersion: "1.2.149",
    });
    expect(launchAttempts).toBe(2);
    expect(launchedInstallers).toHaveLength(1);
    expect(launchedInstallers[0]!.args).toEqual(["--updated", "/S", "--force-run"]);
    expect(assertRescueDirOutsideInstallDir(launchedInstallers[0]!.path, installDir, "win32").ok).toBe(true);
    const policy = JSON.parse(fs.readFileSync(policyPath, "utf8")) as { skippedVersions: string[] };
    expect(policy.skippedVersions).toContain("1.2.150");
  });
});
