import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  brainUpdateAssetUrl,
  detectRuntimeTarget,
  readBrainUpdateStatus,
  runBrainUpdateCommand,
  verifyPostRestartBrainHealth,
} from "./brainUpdate";
import { releaseTagForVersion } from "../lib/releaseAssets";
import {
  readUpdatePolicy,
  recordSkippedUpdateVersion,
} from "../services/runtime/updatePolicyStore";
import { writeSavedUpdateTrack } from "../services/runtime/updateTrackStore";
import { recordLastFailure } from "../../../desktop/src/main/services/runtime/lastFailureStore";

const healthyBrain = async ({ expectedVersion }: { expectedVersion: string }) => ({
  ok: true as const,
  version: expectedVersion,
  detail: "healthy",
});

const tempRoots: string[] = [];

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** A release before the DAEX asset names (`prefix` "ade") or after them ("daex"). */
function checksumFileFor(
  target: string,
  binaryContent: string,
  archiveContent = "archive",
  prefix: "ade" | "daex" = "ade",
): string {
  const binaryName = `${prefix}-${target}${target.startsWith("win32-") ? ".exe" : ""}`;
  return [
    `${sha256(binaryContent)}  ${binaryName}`,
    `${sha256(archiveContent)}  ${prefix}-${target}.native.tar.gz`,
    "",
  ].join("\n");
}

function downloadRuntimeFixture(target: string, version = "v1.2.13") {
  const binaryName = `ade-${target}${target.startsWith("win32-") ? ".exe" : ""}`;
  const binaryUrl = brainUpdateAssetUrl("arul28/DAEX", version, binaryName);
  return async (url: string, outPath: string) => {
    if (url.endsWith("/SHA256SUMS")) {
      fs.writeFileSync(outPath, checksumFileFor(target, binaryUrl));
    } else {
      fs.writeFileSync(outPath, url.endsWith(".tar.gz") ? "archive" : url);
    }
  };
}

/**
 * On Windows the updater extracts with System32's bsdtar resolved through the
 * kernel SystemRoot alias, not a bare PATH "tar", so fixtures must recognise
 * both spellings.
 */
function isTarCommand(command: string): boolean {
  return command === "tar" || command.toLowerCase().endsWith("\\tar.exe");
}

function extractRuntimeFixture(command: string, args: string[]) {
  if (isTarCommand(command)) {
    const targetDir = args[args.indexOf("-C") + 1];
    fs.mkdirSync(path.join(targetDir, "node_modules"), { recursive: true });
  }
  return { status: 0, stdout: "", stderr: "" };
}

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-brain-update-test-"));
  tempRoots.push(root);
  return root;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of tempRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("brain update command", () => {
  it("detects supported runtime targets", () => {
    expect(detectRuntimeTarget("darwin", "arm64")).toBe("darwin-arm64");
    expect(detectRuntimeTarget("darwin", "x86_64")).toBe("darwin-x64");
    expect(detectRuntimeTarget("linux", "aarch64")).toBe("linux-arm64");
    expect(detectRuntimeTarget("linux", "amd64")).toBe("linux-x64");
    expect(detectRuntimeTarget("win32", "x64")).toBe("win32-x64");
    expect(() => detectRuntimeTarget("win32", "arm64")).toThrow(/unsupported/i);
  });

  it("builds latest and tagged release asset URLs", () => {
    expect(brainUpdateAssetUrl("arul28/DAEX", "latest", "ade-darwin-arm64"))
      .toBe("https://github.com/arul28/DAEX/releases/latest/download/ade-darwin-arm64");
    expect(brainUpdateAssetUrl("arul28/DAEX", "v1.2.13", "ade-darwin-arm64"))
      .toBe("https://github.com/arul28/DAEX/releases/download/v1.2.13/ade-darwin-arm64");
    // A bare app version (what the desktop's "Update & restart" sends) must map
    // onto the `v`-prefixed release tag instead of a 404 URL.
    expect(brainUpdateAssetUrl("arul28/DAEX", "1.2.74", "ade-darwin-arm64"))
      .toBe("https://github.com/arul28/DAEX/releases/download/v1.2.74/ade-darwin-arm64");
    expect(() => brainUpdateAssetUrl("../nope", "latest", "ade-darwin-arm64")).toThrow(/owner\/repo/);
  });

  it("reports dry-run update inputs without downloading assets", async () => {
    const root = tempRoot();
    const result = await runBrainUpdateCommand(
      ["update", "--dry-run", "--version", "v1.2.13", "--repo", "arul28/DAEX"],
      {
        env: { ADE_HOME: root },
        platform: "darwin",
        arch: "arm64",
        currentVersion: "1.2.12",
        applicationsDirs: [],
      },
    );

    expect(result).toMatchObject({
      ok: true,
      action: "update",
      dryRun: true,
      requestedVersion: "v1.2.13",
      currentVersion: "1.2.12",
      target: "darwin-arm64",
      binaryPath: path.join(root, "bin", "ade"),
      runtimePath: path.join(root, "runtime", "darwin-arm64"),
      restartService: true,
    });
    expect(String(result.binaryUrl)).toContain("/releases/download/v1.2.13/daex-darwin-arm64");
  });

  // `daex update` on a current Stable machine must answer "already current"
  // and restart nothing, so the check needs the real tag, never "latest".
  it.each([
    { label: "the Stable manifest names the release", manifest: async () => ({ version: "1.2.140" }), expected: "v1.2.140" },
    { label: "a Beta build in the Stable manifest is not trusted", manifest: async () => ({ version: "1.2.141-beta.1" }), expected: "latest" },
    { label: "no manifest (404)", manifest: async () => null, expected: "latest" },
    { label: "the manifest cannot be read", manifest: async () => { throw new Error("offline"); }, expected: "latest" },
  ])("a Stable check resolves the newest release when $label", async ({ manifest, expected }) => {
    const root = tempRoot();
    const result = await runBrainUpdateCommand(["update", "check"], {
      env: { ADE_HOME: root },
      platform: "darwin",
      arch: "arm64",
      currentVersion: "1.2.139",
      applicationsDirs: [],
      fetchStableManifest: manifest,
    });
    expect(result).toMatchObject({ ok: true, dryRun: true, track: "stable", requestedVersion: expected });
    expect(String(result.binaryUrl)).toContain(expected === "latest" ? "/releases/latest/download/" : `/releases/download/${expected}/`);
  });

  // Released brains ask for ade-<target>; a release before the DAEX names has
  // only that name, so the names come from the release's SHA256SUMS.
  it.each([
    { label: "a release with the DAEX asset names", prefix: "daex" as const },
    { label: "a release before the DAEX asset names", prefix: "ade" as const },
  ])("stages downloads and launches a detached staged helper by default ($label)", async ({ prefix }) => {
    const root = tempRoot();
    const downloads: string[] = [];
    const execEnvs: Array<NodeJS.ProcessEnv | undefined> = [];
    const spawns: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];

    const result = await runBrainUpdateCommand(
      ["update", "--version", "v1.2.13"],
      {
        env: { ADE_HOME: root },
        platform: "linux",
        arch: "x64",
        currentVersion: "1.2.12",
        downloadFile: async (url, outPath) => {
          downloads.push(url);
          if (url.endsWith("/SHA256SUMS")) {
            fs.writeFileSync(
              outPath,
              checksumFileFor(
                "linux-x64",
                `https://github.com/arul28/DAEX/releases/download/v1.2.13/${prefix}-linux-x64`,
                "archive",
                prefix,
              ),
            );
          } else {
            fs.writeFileSync(outPath, url.endsWith(".tar.gz") ? "archive" : url);
          }
        },
        execFile: async (_command, _args, options) => {
          execEnvs.push(options.env);
          return { stdout: "ade 1.2.13\n", stderr: "" };
        },
        runCommand: (command, args) => {
          if (isTarCommand(command)) {
            expect(args[0]).toBe("-xozf");
            const targetDir = args[args.indexOf("-C") + 1];
            fs.mkdirSync(path.join(targetDir, "node_modules"), { recursive: true });
          }
          return { status: 0, stdout: "", stderr: "" };
        },
        spawnDetached: (command, args, options) => {
          spawns.push({ command, args, env: options.env });
        },
      },
    );

    expect(downloads).toEqual([
      "https://github.com/arul28/DAEX/releases/download/v1.2.13/SHA256SUMS",
      `https://github.com/arul28/DAEX/releases/download/v1.2.13/${prefix}-linux-x64`,
      `https://github.com/arul28/DAEX/releases/download/v1.2.13/${prefix}-linux-x64.native.tar.gz`,
    ]);
    const stagingDir = path.dirname(spawns[0]?.command ?? "");
    expect(stagingDir.startsWith(path.join(root, "runtime", "updates", "update-"))).toBe(true);
    expect(spawns).toEqual([
      {
        command: path.join(stagingDir, "ade"),
        args: ["brain", "update", "--apply-staged", path.join(stagingDir, "manifest.json")],
        env: expect.objectContaining({
          ADE_HOME: root,
          ADE_ALLOW_RUNTIME_SERVICE_SELF_MUTATION: "1",
          ADE_RUNTIME_ROOT: path.join(stagingDir, "runtime", "linux-x64"),
          ADE_RUNTIME_NODE_MODULES: path.join(stagingDir, "runtime", "linux-x64", "node_modules"),
          NODE_PATH: path.join(stagingDir, "runtime", "linux-x64", "node_modules"),
        }),
      },
    ]);
    expect(execEnvs[0]).toMatchObject({
      ADE_RUNTIME_ROOT: path.join(stagingDir, "runtime", "linux-x64"),
      ADE_RUNTIME_NODE_MODULES: path.join(stagingDir, "runtime", "linux-x64", "node_modules"),
      NODE_PATH: path.join(stagingDir, "runtime", "linux-x64", "node_modules"),
    });
    expect(result).toMatchObject({
      ok: true,
      detached: true,
      stagedVersion: "1.2.13",
    });
    expect(readBrainUpdateStatus({ ADE_HOME: root })).toMatchObject({
      state: "staged",
      version: "1.2.13",
      currentVersion: "1.2.12",
      target: "linux-x64",
    });
  });

  it("can apply a staged update in the foreground without restarting the service", async () => {
    const root = tempRoot();
    const tmp = path.join(root, "tmp");
    fs.mkdirSync(tmp, { recursive: true });
    const tarCalls: string[][] = [];

    const result = await runBrainUpdateCommand(
      ["update", "--version", "v1.2.13", "--foreground", "--no-restart"],
      {
        env: { ADE_HOME: root },
        platform: "darwin",
        arch: "arm64",
        applicationsDirs: [],
        tmpDir: async () => tmp,
        downloadFile: async (url, outPath) => {
          if (url.endsWith("/SHA256SUMS")) {
            fs.writeFileSync(
              outPath,
              checksumFileFor(
                "darwin-arm64",
                "https://github.com/arul28/DAEX/releases/download/v1.2.13/ade-darwin-arm64",
              ),
            );
          } else {
            fs.writeFileSync(outPath, url.endsWith(".tar.gz") ? "archive" : url);
          }
        },
        execFile: async () => ({ stdout: "ade 1.2.13\n", stderr: "" }),
        runCommand: (command, args) => {
          tarCalls.push([command, ...args]);
          if (isTarCommand(command)) {
            const targetDir = args[args.indexOf("-C") + 1];
            fs.mkdirSync(path.join(targetDir, "node_modules"), { recursive: true });
          }
          return { status: 0, stdout: "", stderr: "" };
        },
      },
    );

    expect(result).toMatchObject({
      ok: true,
      applied: true,
      restarted: false,
      version: "1.2.13",
    });
    expect(fs.existsSync(path.join(root, "bin", "ade"))).toBe(true);
    expect(fs.existsSync(path.join(root, "runtime", "darwin-arm64", "node_modules"))).toBe(true);
    expect(tarCalls[0]).toEqual([
      "tar",
      "-xzf",
      path.join(tmp, "ade-darwin-arm64.native.tar.gz"),
      "-C",
      path.join(tmp, "runtime", "darwin-arm64"),
    ]);
    expect(tarCalls).toHaveLength(1);
    expect(readBrainUpdateStatus({ ADE_HOME: root })).toMatchObject({
      state: "succeeded",
      version: "1.2.13",
    });
    expect(fs.existsSync(tmp)).toBe(false);
  });

  it.each([
    {
      label: "and reinstalls it afterward",
      updateArgs: ["update", "--version", "v1.2.13", "--foreground"],
      serviceWasInstalled: true,
      failInstall: false,
      ok: true,
      restarted: true,
    },
    {
      label: "without restoring a service that was not previously installed",
      updateArgs: ["update", "--version", "v1.2.13", "--foreground"],
      serviceWasInstalled: false,
      failInstall: true,
      ok: false,
      restarted: false,
    },
  ])("stops a Windows brain before replacing its executable $label", async ({
    updateArgs,
    serviceWasInstalled,
    failInstall,
    ok,
    restarted,
  }) => {
    const root = tempRoot();
    const tmp = path.join(root, "tmp");
    const installedBinary = path.join(root, "bin", "ade.exe");
    fs.mkdirSync(path.dirname(installedBinary), { recursive: true });
    fs.writeFileSync(installedBinary, "old-binary");
    fs.mkdirSync(tmp, { recursive: true });
    const serviceCalls: string[][] = [];

    const result = await runBrainUpdateCommand(
      updateArgs,
      {
        env: { ADE_HOME: root },
        platform: "win32",
        arch: "x64",
        tmpDir: async () => tmp,
        verifyHealth: healthyBrain,
        downloadFile: async (url, outPath) => {
          if (url.endsWith("/SHA256SUMS")) {
            fs.writeFileSync(
              outPath,
              checksumFileFor(
                "win32-x64",
                "https://github.com/arul28/DAEX/releases/download/v1.2.13/ade-win32-x64.exe",
              ),
            );
          } else {
            fs.writeFileSync(outPath, url.endsWith(".tar.gz") ? "archive" : url);
          }
        },
        execFile: async () => ({ stdout: "ade 1.2.13\n", stderr: "" }),
        runCommand: (command, args) => {
          if (isTarCommand(command)) {
            const targetDir = args[args.indexOf("-C") + 1];
            fs.mkdirSync(path.join(targetDir, "node_modules"), { recursive: true });
          } else if (args.includes("--service-status")) {
            return {
              status: 0,
              stdout: JSON.stringify({ installed: serviceWasInstalled, running: serviceWasInstalled }),
              stderr: "",
            };
          } else {
            serviceCalls.push([command, ...args]);
            if (failInstall && args.includes("--install-service")) {
              return { status: 1, stdout: "", stderr: "service start failed" };
            }
          }
          return { status: 0, stdout: "", stderr: "" };
        },
      },
    );

    expect(result).toMatchObject({ ok, applied: ok, restarted, target: "win32-x64" });
    // The stop goes through the downloaded release (the runtime on disk may be
    // a build whose service checks are broken); the restart through the new install.
    expect(serviceCalls).toEqual([
      [path.join(tmp, "ade.exe"), "serve", "--uninstall-service"],
      [installedBinary, "serve", "--install-service"],
    ]);
    if (ok) {
      expect(fs.readFileSync(installedBinary, "utf8")).toContain("ade-win32-x64.exe");
    } else {
      expect(fs.readFileSync(installedBinary, "utf8")).toBe("old-binary");
    }
    expect(fs.existsSync(path.join(root, "runtime", "win32-x64", "node_modules"))).toBe(ok);
  });

  it("rejects --no-restart on Windows before downloading or removing startup registration", async () => {
    const downloadFile = vi.fn(async () => undefined);
    const runCommand = vi.fn(() => ({ status: 0, stdout: "", stderr: "" }));

    await expect(runBrainUpdateCommand(
      ["update", "--version", "v1.2.13", "--foreground", "--no-restart"],
      {
        env: { ADE_HOME: tempRoot() },
        platform: "win32",
        arch: "x64",
        downloadFile,
        runCommand,
      },
    )).rejects.toThrow(/--no-restart is not supported on Windows/);
    expect(downloadFile).not.toHaveBeenCalled();
    expect(runCommand).not.toHaveBeenCalled();
  });

  it("defers Windows staging cleanup until the staged helper executable exits", async () => {
    const root = tempRoot();
    const tmp = path.join(root, "tmp");
    fs.mkdirSync(tmp, { recursive: true });
    const cleanupSpawns: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];

    const result = await runBrainUpdateCommand(
      ["update", "--version", "v1.2.13", "--foreground"],
      {
        env: { ADE_HOME: root },
        platform: "win32",
        arch: "x64",
        execPath: path.join(tmp, "ade.exe"),
        tmpDir: async () => tmp,
        verifyHealth: healthyBrain,
        downloadFile: downloadRuntimeFixture("win32-x64"),
        execFile: async () => ({ stdout: "ade 1.2.13\n", stderr: "" }),
        runCommand: extractRuntimeFixture,
        spawnDetached: (command, args, options) => {
          cleanupSpawns.push({ command, args, env: options.env });
        },
      },
    );

    expect(result).toMatchObject({ ok: true, applied: true, restarted: true });
    expect(fs.existsSync(tmp)).toBe(true);
    expect(cleanupSpawns).toHaveLength(1);
    expect(cleanupSpawns[0]).toMatchObject({
      command: "powershell.exe",
      args: expect.arrayContaining(["-NonInteractive", "-Command"]),
      env: expect.objectContaining({
        ADE_BRAIN_UPDATE_CLEANUP_DIR: tmp,
        ADE_BRAIN_UPDATE_CLEANUP_PARENT_PID: String(process.pid),
      }),
    });
    expect(cleanupSpawns[0]?.args.join(" ")).toContain("Wait-Process");
    expect(cleanupSpawns[0]?.args.join(" ")).toContain("Remove-Item");
    if (process.platform === "win32") {
      const cleanupScript = cleanupSpawns[0]?.args.at(-1) ?? "";
      const parsed = spawnSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", "[void][scriptblock]::Create($env:ADE_TEST_CLEANUP_SCRIPT)"],
        {
          encoding: "utf8",
          env: { ...process.env, ADE_TEST_CLEANUP_SCRIPT: cleanupScript },
        },
      );
      expect(parsed.status, parsed.stderr).toBe(0);
    }
  });

  it("keeps a completed update applied when deferred staging cleanup cannot launch", async () => {
    const root = tempRoot();
    const tmp = path.join(root, "tmp");
    fs.mkdirSync(tmp, { recursive: true });

    const result = await runBrainUpdateCommand(
      ["update", "--version", "v1.2.13", "--foreground"],
      {
        env: { ADE_HOME: root },
        platform: "win32",
        arch: "x64",
        execPath: path.join(tmp, "ade.exe"),
        tmpDir: async () => tmp,
        verifyHealth: healthyBrain,
        downloadFile: downloadRuntimeFixture("win32-x64"),
        execFile: async () => ({ stdout: "ade 1.2.13\n", stderr: "" }),
        runCommand: extractRuntimeFixture,
        spawnDetached: () => {
          throw new Error("cleanup launch denied");
        },
      },
    );

    expect(result).toMatchObject({
      ok: true,
      applied: true,
      restarted: true,
      message: expect.stringContaining("Staging cleanup could not complete: cleanup launch denied"),
    });
    expect(String(result.message)).toContain(`Remove ${tmp} manually.`);
    expect(readBrainUpdateStatus({ ADE_HOME: root })).toMatchObject({
      state: "succeeded",
      message: expect.stringContaining("Staging cleanup could not complete"),
    });
    expect(fs.existsSync(tmp)).toBe(true);
  });

  it("rolls back promoted assets when the service restart fails", async () => {
    const root = tempRoot();
    const tmp = path.join(root, "tmp");
    const installedBinary = path.join(root, "bin", "ade");
    const installedNativeMarker = path.join(root, "runtime", "linux-x64", "node_modules", ".keep");
    fs.mkdirSync(path.dirname(installedBinary), { recursive: true });
    fs.mkdirSync(path.dirname(installedNativeMarker), { recursive: true });
    fs.writeFileSync(installedBinary, "old-binary");
    fs.writeFileSync(installedNativeMarker, "old-native");
    fs.mkdirSync(tmp, { recursive: true });
    // Every device hears "updating" before the restart, and "not updating"
    // once it failed: the old brain is still the one answering.
    const events: string[] = [];

    const result = await runBrainUpdateCommand(
      ["update", "--version", "v1.2.13", "--foreground"],
      {
        env: { ADE_HOME: root },
        platform: "linux",
        arch: "x64",
        tmpDir: async () => tmp,
        announceUpdateTransition: async (_socketPath, announcement) => {
          events.push(`${announcement.kind}:${announcement.targetVersion ?? ""}`);
        },
        downloadFile: async (url, outPath) => {
          if (url.endsWith("/SHA256SUMS")) {
            fs.writeFileSync(
              outPath,
              checksumFileFor(
                "linux-x64",
                "https://github.com/arul28/DAEX/releases/download/v1.2.13/ade-linux-x64",
              ),
            );
          } else {
            fs.writeFileSync(outPath, url.endsWith(".tar.gz") ? "archive" : url);
          }
        },
        execFile: async () => ({ stdout: "ade 1.2.13\n", stderr: "" }),
        runCommand: (command, args) => {
          if (isTarCommand(command)) {
            const targetDir = args[args.indexOf("-C") + 1];
            fs.mkdirSync(path.join(targetDir, "node_modules"), { recursive: true });
            fs.writeFileSync(path.join(targetDir, "node_modules", ".keep"), "new-native");
            return { status: 0, stdout: "", stderr: "" };
          }
          events.push("restart");
          return { status: 1, stdout: "", stderr: "restart failed" };
        },
      },
    );
    expect(events).toEqual(["installing:1.2.13", "restart", "cleared:"]);

    expect(result).toMatchObject({
      ok: false,
      applied: false,
      restarted: false,
      message: "restart failed Update was rolled back.",
    });
    expect(fs.readFileSync(installedBinary, "utf8")).toBe("old-binary");
    expect(fs.readFileSync(installedNativeMarker, "utf8")).toBe("old-native");
    expect(readBrainUpdateStatus({ ADE_HOME: root })).toMatchObject({
      state: "failed",
      error: "restart failed Update was rolled back.",
    });
  });

  it("reports and preserves recovery files when native promotion compensation fails", async () => {
    const root = tempRoot();
    const tmp = path.join(root, "tmp");
    const installedBinary = path.join(root, "bin", "ade");
    const runtimeTarget = path.join(root, "runtime", "linux-x64");
    const stagedRuntime = path.join(tmp, "runtime", "linux-x64");
    const nativeBackup = path.join(root, "runtime", `.linux-x64.previous-${process.pid}`);
    fs.mkdirSync(path.dirname(installedBinary), { recursive: true });
    fs.mkdirSync(path.join(runtimeTarget, "node_modules"), { recursive: true });
    fs.writeFileSync(installedBinary, "old-binary");
    fs.mkdirSync(tmp, { recursive: true });

    const originalRename = fs.promises.rename.bind(fs.promises);
    vi.spyOn(fs.promises, "rename").mockImplementation(async (source, destination) => {
      const from = String(source);
      const to = String(destination);
      if (from === stagedRuntime && to === runtimeTarget) {
        throw new Error("native promotion denied");
      }
      if (from === nativeBackup && to === runtimeTarget) {
        throw new Error("native restore denied");
      }
      return originalRename(source, destination);
    });

    const result = await runBrainUpdateCommand(
      ["update", "--version", "v1.2.13", "--foreground", "--no-restart"],
      {
        env: { ADE_HOME: root },
        platform: "linux",
        arch: "x64",
        tmpDir: async () => tmp,
        downloadFile: downloadRuntimeFixture("linux-x64"),
        execFile: async () => ({ stdout: "ade 1.2.13\n", stderr: "" }),
        runCommand: extractRuntimeFixture,
      },
    );

    expect(result).toMatchObject({
      ok: false,
      applied: false,
      message: expect.stringContaining("native promotion denied"),
    });
    expect(String(result.message)).toContain("restoring the previous runtime also failed: native restore denied");
    expect(String(result.message)).toContain(`Recovery files remain at ${nativeBackup}`);
    expect(fs.readFileSync(installedBinary, "utf8")).toBe("old-binary");
    expect(fs.existsSync(nativeBackup)).toBe(true);
  });

  it("continues every rollback leg and reports failed asset compensation", async () => {
    const root = tempRoot();
    const tmp = path.join(root, "tmp");
    const installedBinary = path.join(root, "bin", "ade");
    const runtimeTarget = path.join(root, "runtime", "linux-x64");
    const nativeBackup = path.join(root, "runtime", `.linux-x64.previous-${process.pid}`);
    fs.mkdirSync(path.dirname(installedBinary), { recursive: true });
    fs.mkdirSync(path.join(runtimeTarget, "node_modules"), { recursive: true });
    fs.writeFileSync(installedBinary, "old-binary");
    fs.mkdirSync(tmp, { recursive: true });

    const originalRename = fs.promises.rename.bind(fs.promises);
    vi.spyOn(fs.promises, "rename").mockImplementation(async (source, destination) => {
      const from = String(source);
      const to = String(destination);
      if (from.includes(`.ade.updating-${process.pid}`) && to === installedBinary) {
        throw new Error("binary promotion denied");
      }
      if (from === nativeBackup && to === runtimeTarget) {
        throw new Error("native rollback denied");
      }
      return originalRename(source, destination);
    });

    const result = await runBrainUpdateCommand(
      ["update", "--version", "v1.2.13", "--foreground", "--no-restart"],
      {
        env: { ADE_HOME: root },
        platform: "linux",
        arch: "x64",
        tmpDir: async () => tmp,
        downloadFile: downloadRuntimeFixture("linux-x64"),
        execFile: async () => ({ stdout: "ade 1.2.13\n", stderr: "" }),
        runCommand: extractRuntimeFixture,
      },
    );

    expect(result).toMatchObject({
      ok: false,
      applied: false,
      message: expect.stringContaining("DAEX runtime asset promotion failed (binary promotion denied)"),
    });
    expect(String(result.message)).toContain("previous native runtime restoration: native rollback denied");
    expect(String(result.message)).toContain("Recovery files were retained");
    expect(fs.readFileSync(installedBinary, "utf8")).toBe("old-binary");
    expect(fs.existsSync(nativeBackup)).toBe(true);
  });

  it("keeps the installed binary when staged native dependencies are incomplete", async () => {
    const root = tempRoot();
    const tmp = path.join(root, "tmp");
    const installedBinary = path.join(root, "bin", "ade");
    fs.mkdirSync(path.dirname(installedBinary), { recursive: true });
    fs.writeFileSync(installedBinary, "old-binary");
    fs.mkdirSync(tmp, { recursive: true });

    const result = await runBrainUpdateCommand(
      ["update", "--version", "v1.2.13", "--foreground", "--no-restart"],
      {
        env: { ADE_HOME: root },
        platform: "linux",
        arch: "x64",
        tmpDir: async () => tmp,
        downloadFile: async (url, outPath) => {
          if (url.endsWith("/SHA256SUMS")) {
            fs.writeFileSync(
              outPath,
              checksumFileFor(
                "linux-x64",
                "https://github.com/arul28/DAEX/releases/download/v1.2.13/ade-linux-x64",
              ),
            );
          } else {
            fs.writeFileSync(outPath, url.endsWith(".tar.gz") ? "archive" : url);
          }
        },
        execFile: async () => ({ stdout: "ade 1.2.13\n", stderr: "" }),
        runCommand: () => ({ status: 0, stdout: "", stderr: "" }),
      },
    );

    expect(result).toMatchObject({
      ok: false,
      applied: false,
      restarted: false,
      message: "Staged DAEX native runtime dependencies are missing node_modules.",
    });
    expect(fs.readFileSync(installedBinary, "utf8")).toBe("old-binary");
    expect(readBrainUpdateStatus({ ADE_HOME: root })).toMatchObject({
      state: "failed",
      error: "Staged DAEX native runtime dependencies are missing node_modules.",
    });
  });

  it("fails staging and records status when release checksums do not match", async () => {
    const root = tempRoot();
    const tmp = path.join(root, "tmp");

    await expect(
      runBrainUpdateCommand(
        ["update", "--version", "v1.2.13"],
        {
          env: { ADE_HOME: root },
          platform: "linux",
          arch: "arm64",
          tmpDir: async () => {
            fs.mkdirSync(tmp, { recursive: true });
            return tmp;
          },
          downloadFile: async (url, outPath) => {
            if (url.endsWith("/SHA256SUMS")) {
              fs.writeFileSync(outPath, checksumFileFor("linux-arm64", "not-the-binary"));
            } else {
              fs.writeFileSync(outPath, url.endsWith(".tar.gz") ? "archive" : url);
            }
          },
          execFile: async () => {
            throw new Error("staged binary should not execute after checksum failure");
          },
        },
      ),
    ).rejects.toThrow(/checksum mismatch/);

    expect(readBrainUpdateStatus({ ADE_HOME: root })).toMatchObject({
      state: "failed",
      target: "linux-arm64",
      error: expect.stringContaining("checksum mismatch"),
    });
  });
});

// A Mac with the ADE app in an Applications folder. Each bundle carries a real
// Info.plist with its version and a marker ("old" or "new"). The process
// boundary is faked: ditto expands the archive into a bundle marked "new",
// codesign answers by marker, ps lists what runs, and the service commands are
// recorded.
describe("brain update on a Mac with the ADE app installed", () => {
  type MacScenario = {
    label: string;
    installedVersion: string;
    appOpen?: boolean;
    stagedTeam?: string;
    badArchiveChecksum?: boolean;
    newAppServiceFails?: boolean;
    ok: boolean;
    appAfter: "old" | "new";
    serviceCalls: Array<"stop" | "app_start" | "standalone_install">;
    standalonePromoted: boolean;
  };

  it.each<MacScenario>([
    {
      label: "installs the app over a closed older one and runs the brain on it",
      installedVersion: "1.2.12",
      ok: true,
      appAfter: "new",
      serviceCalls: ["stop", "app_start"],
      standalonePromoted: true,
    },
    {
      label: "moves only the service onto an app already on the target",
      installedVersion: "1.2.13",
      ok: true,
      appAfter: "old",
      serviceCalls: ["app_start"],
      standalonePromoted: true,
    },
    {
      label: "changes nothing when the download is signed by another team",
      installedVersion: "1.2.12",
      stagedTeam: "OTHERTEAM",
      ok: false,
      appAfter: "old",
      serviceCalls: [],
      standalonePromoted: false,
    },
    {
      label: "changes nothing when the archive fails the feed checksum",
      installedVersion: "1.2.12",
      badArchiveChecksum: true,
      ok: false,
      appAfter: "old",
      serviceCalls: [],
      standalonePromoted: false,
    },
    {
      label: "changes nothing while the app is open and not answering",
      installedVersion: "1.2.12",
      appOpen: true,
      ok: false,
      appAfter: "old",
      serviceCalls: [],
      standalonePromoted: false,
    },
    {
      label: "puts the old app and its service back when the new one's service fails",
      installedVersion: "1.2.12",
      newAppServiceFails: true,
      ok: false,
      appAfter: "old",
      serviceCalls: ["stop", "app_start", "app_start"],
      standalonePromoted: false,
    },
  ])("$label", async (scenario) => {
    const root = tempRoot();
    const tmp = path.join(root, "tmp");
    const appsDir = path.join(root, "Applications");
    const appPath = path.join(appsDir, "ADE.app");
    const appExe = path.join(appPath, "Contents", "MacOS", "ADE");
    const appCli = path.join(appPath, "Contents", "Resources", "ade-cli", "cli.cjs");
    const standalone = path.join(root, "bin", "ade");
    fs.mkdirSync(tmp, { recursive: true });
    const makeBundle = (bundlePath: string, marker: "old" | "new") => {
      fs.mkdirSync(path.join(bundlePath, "Contents", "MacOS"), { recursive: true });
      fs.mkdirSync(path.join(bundlePath, "Contents", "Resources", "ade-cli"), { recursive: true });
      const version = marker === "new" ? "1.2.13" : scenario.installedVersion;
      fs.writeFileSync(path.join(bundlePath, "Contents", "Info.plist"), [
        "<plist><dict>",
        "<key>CFBundleExecutable</key><string>ADE</string>",
        "<key>CFBundleIdentifier</key><string>com.ade.desktop</string>",
        `<key>CFBundleShortVersionString</key><string>${version}</string>`,
        "</dict></plist>",
      ].join(""));
      fs.writeFileSync(path.join(bundlePath, "marker"), marker);
    };
    makeBundle(appPath, "old");
    fs.mkdirSync(path.dirname(standalone), { recursive: true });
    fs.writeFileSync(standalone, "old-standalone");

    const zipBytes = "app-archive-bytes";
    const zipSha512 = createHash("sha512").update(scenario.badArchiveChecksum ? "something else" : zipBytes).digest("base64");
    const markerOf = (bundlePath: string) => fs.readFileSync(path.join(bundlePath, "marker"), "utf8");
    const serviceCalls: string[] = [];

    const result = await runBrainUpdateCommand(["update", "--version", "v1.2.13", "--foreground"], {
      env: { ADE_HOME: root },
      platform: "darwin",
      arch: "arm64",
      tmpDir: async () => tmp,
      applicationsDirs: [appsDir],
      verifyHealth: healthyBrain,
      downloadFile: async (url, outPath) => {
        if (url.endsWith("/SHA256SUMS")) {
          fs.writeFileSync(outPath, checksumFileFor("darwin-arm64", "https://github.com/arul28/DAEX/releases/download/v1.2.13/ade-darwin-arm64"));
        } else if (url.endsWith("/latest-mac.yml")) {
          fs.writeFileSync(outPath, [
            "version: 1.2.13",
            "files:",
            "  - url: ADE-1.2.13-arm64.zip",
            `    sha512: ${zipSha512}`,
            "path: ADE-1.2.13-arm64.zip",
            `sha512: ${zipSha512}`,
            "",
          ].join("\n"));
        } else if (url.endsWith(".zip")) {
          fs.writeFileSync(outPath, zipBytes);
        } else {
          fs.writeFileSync(outPath, url.endsWith(".tar.gz") ? "archive" : url);
        }
      },
      execFile: async () => ({ stdout: "ade 1.2.13\n", stderr: "" }),
      runCommand: (command, args) => {
        const ok = (stdout = "", stderr = "") => ({ status: 0, stdout, stderr });
        if (isTarCommand(command)) return extractRuntimeFixture(command, args);
        if (command === "/bin/ps") {
          return ok(`${appExe} ${appCli} serve\n${scenario.appOpen ? `${appExe}\n` : ""}`);
        }
        if (command === "/usr/bin/ditto") {
          makeBundle(path.join(args[args.length - 1] ?? "", "ADE.app"), "new");
          return ok();
        }
        if (command === "/usr/bin/codesign") {
          const bundlePath = args[args.length - 1] ?? "";
          if (args[0] === "--verify") return ok();
          const team = markerOf(bundlePath) === "new" ? scenario.stagedTeam ?? "TEAM1" : "TEAM1";
          return ok("", `Identifier=com.ade.desktop\nTeamIdentifier=${team}\n`);
        }
        if (args.includes("--uninstall-service")) {
          serviceCalls.push("stop");
          return ok();
        }
        if (args.includes("--install-service")) {
          serviceCalls.push("standalone_install");
          return ok();
        }
        if (command === appExe && args.includes("brain") && args.includes("start")) {
          serviceCalls.push("app_start");
          if (scenario.newAppServiceFails && markerOf(appPath) === "new") {
            return { status: 1, stdout: JSON.stringify({ message: "service did not answer" }), stderr: "" };
          }
          return ok(JSON.stringify({ ok: true }));
        }
        return ok();
      },
    });

    expect(result).toMatchObject({ ok: scenario.ok });
    expect(markerOf(appPath)).toBe(scenario.appAfter);
    expect(serviceCalls).toEqual(scenario.serviceCalls);
    expect(fs.readFileSync(standalone, "utf8") !== "old-standalone").toBe(scenario.standalonePromoted);
    // No staging leftovers beside the app, whatever happened.
    expect(fs.readdirSync(appsDir)).toEqual(["ADE.app"]);
  });

  it("restores the old macOS app and skips the version when post-restart health fails, and records LKG + recentlyInstalledUpdate when healthy", async () => {
    const runMacCase = async (healthy: boolean) => {
      const root = tempRoot();
      const tmp = path.join(root, "tmp");
      const appsDir = path.join(root, "Applications");
      const userData = path.join(root, "desktop-user-data");
      const appPath = path.join(appsDir, "ADE.app");
      const appExe = path.join(appPath, "Contents", "MacOS", "ADE");
      const appCli = path.join(appPath, "Contents", "Resources", "ade-cli", "cli.cjs");
      fs.mkdirSync(tmp, { recursive: true });
      fs.mkdirSync(userData, { recursive: true });
      const makeBundle = (bundlePath: string, marker: "old" | "new") => {
        fs.mkdirSync(path.join(bundlePath, "Contents", "MacOS"), { recursive: true });
        fs.mkdirSync(path.join(bundlePath, "Contents", "Resources", "ade-cli"), { recursive: true });
        const version = marker === "new" ? "1.2.13" : "1.2.12";
        fs.writeFileSync(path.join(bundlePath, "Contents", "Info.plist"), [
          "<plist><dict>",
          "<key>CFBundleExecutable</key><string>ADE</string>",
          "<key>CFBundleIdentifier</key><string>com.ade.desktop</string>",
          `<key>CFBundleShortVersionString</key><string>${version}</string>`,
          "</dict></plist>",
        ].join(""));
        fs.writeFileSync(path.join(bundlePath, "marker"), marker);
      };
      makeBundle(appPath, "old");

      const zipBytes = "app-archive-bytes";
      const zipSha512 = createHash("sha512").update(zipBytes).digest("base64");
      const markerOf = (bundlePath: string) => fs.readFileSync(path.join(bundlePath, "marker"), "utf8");
      let backupPresentDuringHealthCheck = false;

      const result = await runBrainUpdateCommand(["update", "--version", "v1.2.13", "--foreground"], {
        env: { ADE_HOME: root, ADE_DESKTOP_USER_DATA_PATH: userData },
        platform: "darwin",
        arch: "arm64",
        tmpDir: async () => tmp,
        applicationsDirs: [appsDir],
        verifyHealth: async () => {
          // The previous bundle backup MUST still exist until health passes.
          backupPresentDuringHealthCheck = fs.readdirSync(appsDir).some((name) => name.startsWith(".ADE.app.previous-"));
          return healthy
            ? { ok: true, version: "1.2.13", detail: "healthy" }
            : { ok: false, reason: "timeout", detail: "new brain did not answer" };
        },
        downloadFile: async (url, outPath) => {
          if (url.endsWith("/SHA256SUMS")) {
            fs.writeFileSync(outPath, checksumFileFor("darwin-arm64", "https://github.com/arul28/DAEX/releases/download/v1.2.13/ade-darwin-arm64"));
          } else if (url.endsWith("/latest-mac.yml")) {
            fs.writeFileSync(outPath, [
              "version: 1.2.13",
              "files:",
              "  - url: ADE-1.2.13-arm64.zip",
              `    sha512: ${zipSha512}`,
              "path: ADE-1.2.13-arm64.zip",
              `sha512: ${zipSha512}`,
              "",
            ].join("\n"));
          } else if (url.endsWith(".zip")) {
            fs.writeFileSync(outPath, zipBytes);
          } else {
            fs.writeFileSync(outPath, url.endsWith(".tar.gz") ? "archive" : url);
          }
        },
        execFile: async () => ({ stdout: "ade 1.2.13\n", stderr: "" }),
        runCommand: (command, args) => {
          const ok = (stdout = "", stderr = "") => ({ status: 0, stdout, stderr });
          if (isTarCommand(command)) return extractRuntimeFixture(command, args);
          if (command === "/bin/ps") return ok(`${appExe} ${appCli} serve\n`);
          if (command === "/usr/bin/ditto") {
            makeBundle(path.join(args[args.length - 1] ?? "", "ADE.app"), "new");
            return ok();
          }
          if (command === "/usr/bin/codesign") {
            if (args[0] === "--verify") return ok();
            return ok("", "Identifier=com.ade.desktop\nTeamIdentifier=TEAM1\n");
          }
          return ok(JSON.stringify({ ok: true }));
        },
      });
      return { root, appsDir, userData, appPath, markerOf, backupPresentDuringHealthCheck, result };
    };

    const failed = await runMacCase(false);
    expect(failed.backupPresentDuringHealthCheck).toBe(true);
    expect(failed.result).toMatchObject({ ok: false });
    expect(failed.markerOf(failed.appPath)).toBe("old");
    expect(fs.readdirSync(failed.appsDir)).toEqual(["ADE.app"]);
    expect(readUpdatePolicy({ ADE_HOME: failed.root }).skippedVersions).toMatchObject([
      { version: "1.2.13", reason: "health_check_failed", toVersion: "1.2.12" },
    ]);
    const failedDesktopState = JSON.parse(fs.readFileSync(path.join(failed.userData, "ade-state.json"), "utf8")) as {
      wentBackFrom?: Record<string, unknown>;
      autoUpdatePreferences?: { automaticInstall?: boolean };
    };
    expect(failedDesktopState.wentBackFrom).toMatchObject({ version: "1.2.13", toVersion: "1.2.12" });
    expect(failedDesktopState.autoUpdatePreferences?.automaticInstall).toBe(false);

    const passed = await runMacCase(true);
    expect(passed.backupPresentDuringHealthCheck).toBe(true);
    expect(passed.result).toMatchObject({ ok: true });
    expect(passed.markerOf(passed.appPath)).toBe("new");
    expect(fs.readdirSync(passed.appsDir)).toEqual(["ADE.app"]);
    expect(readUpdatePolicy({ ADE_HOME: passed.root })).toMatchObject({
      lastKnownGoodVersion: "1.2.13",
      recentlyInstalledUpdate: {
        version: "1.2.13",
        fromVersion: "1.2.12",
        source: "mac_closed_app",
        verified: true,
      },
    });
    const desktopState = JSON.parse(fs.readFileSync(path.join(passed.userData, "ade-state.json"), "utf8")) as {
      recentlyInstalledUpdate?: Record<string, unknown>;
    };
    expect(desktopState.recentlyInstalledUpdate).toMatchObject({
      version: "1.2.13",
      fromVersion: "1.2.12",
    });
  });
});

describe("brain update safety contracts", () => {
  it("refuses versions on the machine skip list until --force is passed", async () => {
    const root = tempRoot();
    const env: NodeJS.ProcessEnv = { ADE_HOME: root };
    recordSkippedUpdateVersion({ version: "1.2.13", reason: "went_back", toVersion: "1.2.12", env });
    const downloadFile = vi.fn(async () => undefined);

    await expect(
      runBrainUpdateCommand(["update", "--version", "v1.2.13"], {
        env,
        platform: "linux",
        arch: "x64",
        currentVersion: "1.2.12",
        downloadFile,
      }),
    ).rejects.toThrow(/rolled back from it.*--force/i);
    expect(downloadFile).not.toHaveBeenCalled();

    const forced = await runBrainUpdateCommand(["update", "check", "--version", "v1.2.13", "--force"], {
      env,
      platform: "linux",
      arch: "x64",
      currentVersion: "1.2.12",
    });
    expect(forced).toMatchObject({ ok: true, requestedVersion: "v1.2.13" });
  });

  it("refuses unsafe headless downgrades against local dbCompat (including bots/state) and never treats 404 on -beta. as level 1", async () => {
    const root = tempRoot();
    const env: NodeJS.ProcessEnv = { ADE_HOME: root };
    // Seed a level-2 database under ~/.ade/bots/state/.daex/ade.db.
    const botsDb = path.join(root, "bots", "state", ".daex", "ade.db");
    fs.mkdirSync(path.dirname(botsDb), { recursive: true });
    fs.writeFileSync(botsDb, "");
    fs.writeFileSync(`${botsDb}.compat.json`, JSON.stringify({ level: 2, lastOpenedVersion: "1.2.140" }));
    const downloadFile = vi.fn(async () => undefined);

    await expect(
      runBrainUpdateCommand(["update", "--version", "v1.2.139"], {
        env,
        platform: "linux",
        arch: "x64",
        currentVersion: "1.2.140",
        fetchReleaseManifest: async () => ({ version: "1.2.139", dbCompat: 1 }),
        downloadFile,
      }),
    ).rejects.toThrow(/Refusing to downgrade.*dbCompat 1.*requires dbCompat 2/i);
    expect(downloadFile).not.toHaveBeenCalled();

    // Even on a clean machine with no level-2 DBs, a 404 on a -beta. manifest must be refused.
    const cleanRoot = tempRoot();
    await expect(
      runBrainUpdateCommand(["update", "--version", "v1.2.139-beta.1"], {
        env: { ADE_HOME: cleanRoot },
        platform: "linux",
        arch: "x64",
        currentVersion: "1.2.140",
        fetchReleaseManifest: async () => null,
        downloadFile,
      }),
    ).rejects.toThrow(/404.*never treats a missing Beta manifest as dbCompat level 1/i);
    expect(downloadFile).not.toHaveBeenCalled();

    // A pre-manifest stable (404) is allowed when all local databases are level 1.
    const allowed = await runBrainUpdateCommand(["update", "check", "--version", "v1.2.120"], {
      env: { ADE_HOME: cleanRoot },
      platform: "linux",
      arch: "x64",
      currentVersion: "1.2.140",
      fetchReleaseManifest: async () => null,
    });
    expect(allowed).toMatchObject({ ok: true, requestedVersion: "v1.2.120" });

    // Unreadable compat record refuses downgrade.
    fs.writeFileSync(path.join(cleanRoot, "ade.db"), "");
    fs.writeFileSync(path.join(cleanRoot, "ade.db.compat.json"), "{corrupt");
    await expect(
      runBrainUpdateCommand(["update", "check", "--version", "v1.2.120"], {
        env: { ADE_HOME: cleanRoot },
        platform: "linux",
        arch: "x64",
        currentVersion: "1.2.140",
        fetchReleaseManifest: async () => ({ version: "1.2.120", dbCompat: 1 }),
      }),
    ).rejects.toThrow(/could not read the database compatibility record/i);
  });

  it("retains backups until health passes, auto-rolls back on failed health, and supports --go-back after a healthy update", async () => {
    const root = tempRoot();
    const env: NodeJS.ProcessEnv = { ADE_HOME: root };
    const installedBinary = path.join(root, "bin", "ade");
    const installedNativeMarker = path.join(root, "runtime", "linux-x64", "node_modules", ".keep");
    fs.mkdirSync(path.dirname(installedBinary), { recursive: true });
    fs.mkdirSync(path.dirname(installedNativeMarker), { recursive: true });
    fs.writeFileSync(installedBinary, "v1.2.12-binary");
    fs.writeFileSync(installedNativeMarker, "v1.2.12-native");

    const tmpBad = path.join(root, "tmp-bad");
    fs.mkdirSync(tmpBad, { recursive: true });
    let backupPresentDuringProbe = false;
    const serviceRestarts: string[] = [];

    // 1) Failed post-restart health check automatically rolls back and skips v1.2.13.
    const failed = await runBrainUpdateCommand(["update", "--version", "v1.2.13", "--foreground"], {
      env,
      platform: "linux",
      arch: "x64",
      currentVersion: "1.2.12",
      tmpDir: async () => tmpBad,
      downloadFile: downloadRuntimeFixture("linux-x64", "v1.2.13"),
      execFile: async () => ({ stdout: "ade 1.2.13\n", stderr: "" }),
      runCommand: (command, args) => {
        if (isTarCommand(command)) {
          const targetDir = args[args.indexOf("-C") + 1];
          fs.mkdirSync(path.join(targetDir, "node_modules"), { recursive: true });
          fs.writeFileSync(path.join(targetDir, "node_modules", ".keep"), "v1.2.13-native");
          return { status: 0, stdout: "", stderr: "" };
        }
        if (args.includes("--install-service")) {
          serviceRestarts.push(fs.readFileSync(installedBinary, "utf8"));
        }
        return { status: 0, stdout: "", stderr: "" };
      },
      verifyHealth: async () => {
        backupPresentDuringProbe = fs.readdirSync(path.dirname(installedBinary)).some((n) => n.startsWith(".ade.previous-"));
        return { ok: false, reason: "timeout", detail: "brain crashed on startup" };
      },
    });

    expect(backupPresentDuringProbe).toBe(true);
    expect(failed).toMatchObject({ ok: false, applied: false, rolledBack: true, healthCheckFailed: true });
    expect(fs.readFileSync(installedBinary, "utf8")).toBe("v1.2.12-binary");
    expect(fs.readFileSync(installedNativeMarker, "utf8")).toBe("v1.2.12-native");
    // Service restarted once on the new binary, then once again on the restored v1.2.12 binary.
    expect(serviceRestarts).toHaveLength(2);
    expect(serviceRestarts[1]).toBe("v1.2.12-binary");
    expect(readUpdatePolicy(env)).toMatchObject({
      lastKnownGoodVersion: null,
      skippedVersions: [{ version: "1.2.13", reason: "health_check_failed", toVersion: "1.2.12" }],
    });

    // 2) Healthy update to v1.2.14 records LKG and retains rollback payload for --go-back.
    const tmpGood = path.join(root, "tmp-good");
    fs.mkdirSync(tmpGood, { recursive: true });
    const succeeded = await runBrainUpdateCommand(["update", "--version", "v1.2.14", "--foreground"], {
      env,
      platform: "linux",
      arch: "x64",
      currentVersion: "1.2.12",
      tmpDir: async () => tmpGood,
      downloadFile: downloadRuntimeFixture("linux-x64", "v1.2.14"),
      execFile: async () => ({ stdout: "ade 1.2.14\n", stderr: "" }),
      runCommand: (command, args) => {
        if (isTarCommand(command)) {
          const targetDir = args[args.indexOf("-C") + 1];
          fs.mkdirSync(path.join(targetDir, "node_modules"), { recursive: true });
          fs.writeFileSync(path.join(targetDir, "node_modules", ".keep"), "v1.2.14-native");
        }
        return { status: 0, stdout: "", stderr: "" };
      },
      verifyHealth: healthyBrain,
    });

    expect(succeeded).toMatchObject({ ok: true, applied: true, restarted: true, version: "1.2.14" });
    expect(fs.readFileSync(installedNativeMarker, "utf8")).toBe("v1.2.14-native");
    expect(readUpdatePolicy(env)).toMatchObject({
      lastKnownGoodVersion: "1.2.14",
      recentlyInstalledUpdate: { version: "1.2.14", fromVersion: "1.2.12", source: "brain_update", verified: true },
    });

    // 3) `--go-back --dry-run` returns a plan without touching files or deleting the rollback backup.
    const goBackDryRun = await runBrainUpdateCommand(["update", "--go-back", "--dry-run"], {
      env,
      platform: "linux",
      arch: "x64",
      currentVersion: "1.2.14",
      fetchReleaseManifest: async () => ({ version: "1.2.12", dbCompat: 1 }),
    });
    expect(goBackDryRun).toMatchObject({ ok: true, action: "go-back", dryRun: true, version: "1.2.12" });
    expect(fs.readFileSync(installedNativeMarker, "utf8")).toBe("v1.2.14-native");

    // 4) Failed `--go-back` health check restores v1.2.14 and keeps the rollback backup intact for retry.
    const failedGoBack = await runBrainUpdateCommand(["update", "--go-back"], {
      env,
      platform: "linux",
      arch: "x64",
      currentVersion: "1.2.14",
      fetchReleaseManifest: async () => ({ version: "1.2.12", dbCompat: 1 }),
      runCommand: () => ({ status: 0, stdout: "", stderr: "" }),
      verifyHealth: async () => ({ ok: false, reason: "timeout", detail: "rollback brain did not answer" }),
    });
    expect(failedGoBack).toMatchObject({ ok: false, action: "go-back", applied: false, rolledBack: true, healthCheckFailed: true });
    expect(fs.readFileSync(installedNativeMarker, "utf8")).toBe("v1.2.14-native");

    // 4b) A mismatched running build refuses to apply an older rollback snapshot.
    await expect(
      runBrainUpdateCommand(["update", "--go-back"], {
        env,
        platform: "linux",
        arch: "x64",
        currentVersion: "1.2.15",
        fetchReleaseManifest: async () => ({ version: "1.2.12", dbCompat: 1 }),
        runCommand: () => ({ status: 0, stdout: "", stderr: "" }),
        verifyHealth: healthyBrain,
      }),
    ).rejects.toThrow(/rollback backup is for 1\.2\.14, not the currently running 1\.2\.15/i);

    // 5) Retrying `daex brain update --go-back` succeeds because the rollback backup was preserved.
    const wentBack = await runBrainUpdateCommand(["update", "--go-back"], {
      env,
      platform: "linux",
      arch: "x64",
      currentVersion: "1.2.14",
      fetchReleaseManifest: async () => ({ version: "1.2.12", dbCompat: 1 }),
      runCommand: () => ({ status: 0, stdout: "", stderr: "" }),
      verifyHealth: healthyBrain,
    });
    expect(wentBack).toMatchObject({ ok: true, action: "go-back", version: "1.2.12", wentBackFrom: "1.2.14" });
    expect(fs.readFileSync(installedBinary, "utf8")).toBe("v1.2.12-binary");
    expect(fs.readFileSync(installedNativeMarker, "utf8")).toBe("v1.2.12-native");
    expect(readUpdatePolicy(env).skippedVersions).toEqual(
      expect.arrayContaining([expect.objectContaining({ version: "1.2.14", reason: "went_back", toVersion: "1.2.12" })]),
    );
    expect(readUpdatePolicy(env).lastKnownGoodVersion).toBe("1.2.12");
  });

  it("verifies post-restart brain health against version, RPC liveness, and startup failure records", async () => {
    const root = tempRoot();
    const env: NodeJS.ProcessEnv = { ADE_HOME: root };
    const startedAt = Date.parse("2026-12-09T12:00:00.000Z");

    // 1) Matching version + ping + projects.list passes.
    const ok = await verifyPostRestartBrainHealth({
      expectedVersion: "v1.2.14",
      adeHome: root,
      env,
      restartStartedAt: startedAt,
      timeoutMs: 200,
      pollIntervalMs: 10,
      sleep: async () => undefined,
      connect: async () => ({
        request: async <T>(method: string) => {
          if (method === "ade/initialize") {
            return { runtimeInfo: { version: "1.2.14" }, capabilities: { projects: true } } as T;
          }
          if (method === "ping") return { ok: true } as T;
          if (method === "projects.list") return { projects: [] } as T;
          throw new Error(`unexpected ${method}`);
        },
        close: () => undefined,
      }),
    });
    expect(ok).toMatchObject({ ok: true, version: "1.2.14" });

    // 2) Wrong version (stale old brain) fails after deadline.
    let tick = startedAt;
    const wrongVersion = await verifyPostRestartBrainHealth({
      expectedVersion: "1.2.14",
      adeHome: root,
      env,
      restartStartedAt: startedAt,
      timeoutMs: 100,
      pollIntervalMs: 50,
      now: () => tick,
      sleep: async (ms) => { tick += ms; },
      connect: async () => ({
        request: async <T>() => ({ runtimeInfo: { version: "1.2.12" }, capabilities: {} }) as T,
        close: () => undefined,
      }),
    });
    expect(wrongVersion).toMatchObject({ ok: false, reason: "version_mismatch" });

    // 3) Post-restart brain_startup failure fails immediately without waiting for timeout.
    recordLastFailure(
      { kind: "machine", env },
      {
        code: "db_integrity",
        message: "database disk image is malformed",
        component: "brain_startup",
        at: new Date(startedAt + 1_000).toISOString(),
      },
    );
    const startupFailed = await verifyPostRestartBrainHealth({
      expectedVersion: "1.2.14",
      adeHome: root,
      env,
      restartStartedAt: startedAt,
      timeoutMs: 5_000,
      sleep: async () => { throw new Error("should fail immediately on startup failure"); },
      connect: async () => { throw new Error("should not connect after startup failure"); },
    });
    expect(startupFailed).toMatchObject({ ok: false, reason: "startup_failure" });
  });

  it("reconciles cross-track Go Back cleanly instead of wedging in 'switch didn't finish'", async () => {
    const root = tempRoot();
    const env: NodeJS.ProcessEnv = { ADE_HOME: root };

    // Case 1: Rolled back from Beta 1.2.141-beta.1 to Stable 1.2.140 AFTER update-track.json was set to Beta.
    writeSavedUpdateTrack("beta", env, () => new Date("2026-12-01T10:00:00.000Z"));
    recordSkippedUpdateVersion({
      version: "1.2.141-beta.1",
      reason: "went_back",
      toVersion: "1.2.140",
      env,
      now: () => new Date("2026-12-01T10:05:00.000Z"),
    });

    const reconciled = await runBrainUpdateCommand(["update", "check"], {
      env,
      platform: "linux",
      arch: "x64",
      currentVersion: "1.2.140",
      fetchStableManifest: async () => ({ version: "1.2.142", dbCompat: 1 }),
    });
    expect(reconciled).toMatchObject({ ok: true, track: "stable", requestedVersion: "v1.2.142" });

    // Case 1b: A LATER deliberate switch back to Beta (newer updatedAt) is NOT cancelled by the older rollback.
    writeSavedUpdateTrack("beta", env, () => new Date("2026-12-02T10:00:00.000Z"));
    const reoptedBeta = await runBrainUpdateCommand(["update", "check"], {
      env,
      platform: "linux",
      arch: "x64",
      currentVersion: "1.2.140",
      fetchBetaManifest: async () => ({ version: "1.2.143-beta.1", dbCompat: 1 }),
    });
    expect(reoptedBeta).toMatchObject({ ok: true, track: "beta", requestedVersion: "v1.2.143-beta.1" });

    // Case 2: Intentional track change in update-track.json (Beta 1.2.141-beta.2 -> Stable) checks dbCompat instead of wedging.
    const switchRoot = tempRoot();
    const switchEnv: NodeJS.ProcessEnv = { ADE_HOME: switchRoot };
    writeSavedUpdateTrack("stable", switchEnv);
    const switched = await runBrainUpdateCommand(["update", "check"], {
      env: switchEnv,
      platform: "linux",
      arch: "x64",
      currentVersion: "1.2.141-beta.2",
      fetchStableManifest: async () => ({ version: "1.2.140", dbCompat: 1 }),
    });
    expect(switched).toMatchObject({ ok: true, track: "stable", requestedVersion: "v1.2.140" });

    // Same cross-track switch refuses when a local database requires higher dbCompat.
    fs.writeFileSync(path.join(switchRoot, "ade.db"), "");
    fs.writeFileSync(path.join(switchRoot, "ade.db.compat.json"), JSON.stringify({ level: 2, lastOpenedVersion: "1.2.141-beta.2" }));
    await expect(
      runBrainUpdateCommand(["update", "check"], {
        env: switchEnv,
        platform: "linux",
        arch: "x64",
        currentVersion: "1.2.141-beta.2",
        fetchStableManifest: async () => ({ version: "1.2.140", dbCompat: 1 }),
      }),
    ).rejects.toThrow(/Refusing to downgrade.*dbCompat 1.*requires dbCompat 2/i);
  });
});

describe("releaseTagForVersion", () => {
  // ADE release tags are `v<semver>`; these inputs are exactly what the regex
  // discriminates. The prerelease row is load-bearing — a real semver tail must
  // ride along with the `v` prefix — but the shape is anchored, so trailing
  // junk is NOT a semver and must pass through untouched rather than becoming a
  // tag nobody published.
  it.each([
    ["a bare semver is prefixed", "1.2.74", "v1.2.74"],
    ["an already-tagged version is left alone", "v1.2.13", "v1.2.13"],
    ["a prerelease suffix carries through", "1.2.74-beta.1", "v1.2.74-beta.1"],
    ["build metadata carries through", "1.2.74+build.5", "v1.2.74+build.5"],
    ["trailing junk is not a semver", "1.2.74foo", "1.2.74foo"],
    ["a non-semver ref is untouched", "whisper-models-v1", "whisper-models-v1"],
    // Near-misses that a looser character class waved through. These are legal
    // custom tag names, so rewriting them would request a tag nobody published.
    ["a leading zero is not a semver", "01.2.3", "01.2.3"],
    ["an empty prerelease identifier is not a semver", "1.2.3-.", "1.2.3-."],
  ])("%s", (_label, input, expected) => {
    expect(releaseTagForVersion(input)).toBe(expected);
  });
});
