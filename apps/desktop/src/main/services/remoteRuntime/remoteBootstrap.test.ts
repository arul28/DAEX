import type * as ChildProcess from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { Client } from "ssh2";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteRuntimeTarget } from "../../../shared/types/remoteRuntime";
import type { RemoteTargetRegistry } from "./remoteTargetRegistry";
import type { DesktopPairedMachineStore } from "./syncPairedMachineStore";
import {
  bootstrapRemoteRuntime,
  buildRemoteRuntimeEnvironmentPrefix,
  parseWindowsRemoteDetection,
  resolveRemoteRuntimeLayout,
  resolveWindowsRemoteRuntimeLayout,
  validateRemoteRuntimeInitializeResult,
  cleanWindowsPowerShellStderr,
  WINDOWS_FINALIZE_FILE_SCRIPT,
  windowsPowerShellCommand,
  windowsRuntimeRpcCommand,
  windowsSftpPath,
} from "./remoteBootstrap";
import type * as RemoteSidecarCache from "./remoteSidecarCache";

const connectSshWithRouteMock = vi.hoisted(() => vi.fn());
const execSshMock = vi.hoisted(() => vi.fn());
const execSshWithInputMock = vi.hoisted(() => vi.fn());
const openSshRuntimeTransportMock = vi.hoisted(() => vi.fn());
const spawnMock = vi.hoisted(() => vi.fn());
const initializeMock = vi.hoisted(() => vi.fn());
const callMock = vi.hoisted(() => vi.fn());
const runtimeRpcClientMock = vi.hoisted(() => vi.fn());

const guardedUploadCommandPattern = (remoteFilePattern: string): RegExp =>
  new RegExp(
    String.raw`^umask 077; cat >> ${remoteFilePattern} & ade_upload_pid=\$!; .*sleep 75; .*exit "\$ade_upload_status"$`,
  );

// The pool reads the app's path for bundled runtimes; there is none in these tests.
const electronAppPath = vi.hoisted(() => ({ value: "/nonexistent" }));
vi.mock("electron", () => ({ app: { getAppPath: () => electronAppPath.value } }));

vi.mock("node:child_process", () => ({
  spawn: spawnMock,
}));

vi.mock("./sshTransport", () => ({
  connectSshWithRoute: connectSshWithRouteMock,
  execSsh: execSshMock,
  execSshWithInput: execSshWithInputMock,
  openSshRuntimeTransport: openSshRuntimeTransportMock,
}));

vi.mock("./runtimeRpcClient", () => ({
  RuntimeRpcClient: runtimeRpcClientMock,
}));

// These flow tests describe a desktop with no sidecar for the remote's target
// and no reachable release, i.e. the pre-fetch-fallback behaviour. Release
// downloads are covered end to end in remoteSidecarCache.test.ts; stubbing them
// here keeps this suite offline.
vi.mock("./remoteSidecarCache", async (importOriginal) => {
  const actual = await importOriginal<typeof RemoteSidecarCache>();
  return {
    ...actual,
    resolveRemoteRuntimeSidecars: vi.fn(async (...[args, deps]: Parameters<typeof actual.resolveRemoteRuntimeSidecars>) => {
      if (deps?.downloadFile) return actual.resolveRemoteRuntimeSidecars(args, deps);
      throw new actual.RemoteSidecarFetchError(
        `No published ${args.archLabel} runtime in this test.`,
        { kind: "unavailable" },
      );
    }),
  };
});

describe("Windows remote runtime bootstrap contracts", () => {
  const detection = (overrides: Record<string, unknown> = {}) => JSON.stringify({
    platform: "win32",
    arch: "X64",
    productName: "Windows 11 Pro",
    displayVersion: "24H2",
    buildNumber: 26100,
    userProfile: "C:\\Users\\Ada Dev",
    sshdStatus: "Running",
    ...overrides,
  });

  it("accepts supported Windows 10/11 x64 metadata and rejects ARM64, Server, and pre-22H2", () => {
    expect(parseWindowsRemoteDetection(detection())).toMatchObject({
      platform: "win32",
      arch: "x64",
      label: "win32-x64",
      buildNumber: 26100,
    });
    expect(parseWindowsRemoteDetection(detection({
      productName: "Windows 10 Pro",
      displayVersion: "22H2",
      buildNumber: 19045,
    })).buildNumber).toBe(19045);
    expect(() => parseWindowsRemoteDetection(detection({ arch: "Arm64" }))).toThrow(/x64 only/i);
    expect(() => parseWindowsRemoteDetection(detection({ productName: "Windows Server 2025" }))).toThrow(/not Windows Server/i);
    expect(() => parseWindowsRemoteDetection(detection({ productName: "Windows 10 Pro", buildNumber: 19044 }))).toThrow(/build 19045/i);
  });

  it("builds channel-separated native paths and SFTP paths when the profile contains spaces", () => {
    const layout = resolveWindowsRemoteRuntimeLayout("C:\\Users\\Ada Dev", {
      ADE_PACKAGE_CHANNEL: "alpha",
    } as NodeJS.ProcessEnv);
    expect(layout.adeHome).toBe("C:\\Users\\Ada Dev\\.ade-alpha");
    expect(layout.binary).toBe("C:\\Users\\Ada Dev\\.ade-alpha\\bin\\ade.exe");
    expect(windowsSftpPath(layout.binary)).toBe("/C:/Users/Ada Dev/.ade-alpha/bin/ade.exe");
  });

  it("uses the moved .daex home, never the .ade junction, and the old .ade only when it is the real folder", () => {
    const profile = "C:\\Users\\Ada Dev";
    const home = (kind: string, holdsState = false) => ({ kind, holdsState });
    const homeOf = (homes: Record<string, unknown>, env: Record<string, string> = {}) => {
      const platform = parseWindowsRemoteDetection(detection({ homeKinds: homes }));
      return resolveWindowsRemoteRuntimeLayout(profile, env as NodeJS.ProcessEnv, platform.homeKinds).adeHome;
    };
    // After the rename: `.daex` is the folder and `.ade` a junction to it.
    // Creating folders through the junction fails ("untrusted mount point").
    const moved = parseWindowsRemoteDetection(detection({ homeKinds: { ".daex": home("dir", true), ".ade": home("link"), ".daex-alpha": home("missing"), ".ade-alpha": home("missing") } }));
    const movedLayout = resolveWindowsRemoteRuntimeLayout(profile, {} as NodeJS.ProcessEnv, moved.homeKinds);
    expect(movedLayout.adeHome).toBe("C:\\Users\\Ada Dev\\.daex");
    expect(movedLayout.binary).toBe("C:\\Users\\Ada Dev\\.daex\\bin\\ade.exe");
    const script = Buffer.from(windowsRuntimeRpcCommand({ layout: movedLayout, nativeDepsReady: false, ptyHostWorkerReady: false }).split(" ").at(-1) ?? "", "base64").toString("utf16le");
    expect(script).toContain("$env:ADE_HOME = 'C:\\Users\\Ada Dev\\.daex'");

    // A host not moved yet keeps its real `.ade` folder, also beside an empty `.daex`.
    expect(homeOf({ ".daex": home("missing"), ".ade": home("dir", true) })).toBe("C:\\Users\\Ada Dev\\.ade");
    expect(homeOf({ ".daex": home("dir"), ".ade": home("dir", true) })).toBe("C:\\Users\\Ada Dev\\.ade");
    expect(homeOf({ ".daex": home("link"), ".ade": home("dir", true) })).toBe("C:\\Users\\Ada Dev\\.ade");
    // A new host, or a junction with nothing behind it, gets `.daex`.
    expect(homeOf({ ".daex": home("missing"), ".ade": home("missing") })).toBe("C:\\Users\\Ada Dev\\.daex");
    expect(homeOf({ ".daex": home("missing"), ".ade": home("link") })).toBe("C:\\Users\\Ada Dev\\.daex");
    // Alpha follows the same rule with its own names.
    expect(homeOf({ ".daex-alpha": home("dir", true), ".ade-alpha": home("link") }, { ADE_PACKAGE_CHANNEL: "alpha" }))
      .toBe("C:\\Users\\Ada Dev\\.daex-alpha");
  });

  it("encodes PowerShell so profile spaces and metacharacters never appear in the SSH command", () => {
    const profile = "C:\\Users\\Ada Dev & Ops's [lab]";
    const layout = resolveWindowsRemoteRuntimeLayout(profile, {} as NodeJS.ProcessEnv);
    const command = windowsRuntimeRpcCommand({
      layout,
      nativeDepsReady: true,
      ptyHostWorkerReady: true,
    });
    expect(command).toMatch(/^powershell.exe .* -EncodedCommand [A-Za-z0-9+/=]+$/);
    expect(command).not.toContain(profile);
    expect(command).not.toContain("& Ops");
    const encoded = command.split(" ").at(-1) ?? "";
    const script = Buffer.from(encoded, "base64").toString("utf16le");
    expect(script).toContain("Ada Dev & Ops''s [lab]");
    expect(script).toContain("'rpc', '--stdio'");
    expect(script).toContain("$env:NODE_PATH");
  });

  it("uses a fixed encoded command for platform probes", () => {
    const command = windowsPowerShellCommand("Write-Output 'ok'");
    expect(command).toMatch(/^powershell.exe .* -EncodedCommand [A-Za-z0-9+/=]+$/);
    expect(Buffer.from(command.split(" ").at(-1) ?? "", "base64").toString("utf16le"))
      .toBe("$ProgressPreference = 'SilentlyContinue'\nWrite-Output 'ok'");
  });

  it("strips PowerShell CLIXML progress records and decodes real stderr errors", () => {
    const progressOnly = `#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><Obj S="progress" RefId="0"><MS><PR N="Record"><AV>Preparing modules for first use.</AV></PR></MS></Obj></Objs>`;
    expect(cleanWindowsPowerShellStderr(progressOnly)).toBe("");

    const withError = `#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><Obj S="progress" RefId="0"><MS><PR N="Record"><AV>Preparing modules for first use.</AV></PR></MS></Obj><S S="Error">Move-Item : Cannot create a file when that file already exists._x000D__x000A_</S><S S="Error">Path &lt;C:\\ade.exe&gt;_x000D__x000A_</S></Objs>`;
    expect(cleanWindowsPowerShellStderr(withError)).toBe(
      "Move-Item : Cannot create a file when that file already exists.\nPath <C:\\ade.exe>",
    );
  });

  it.skipIf(process.platform !== "win32")("executes WINDOWS_FINALIZE_FILE_SCRIPT rename-aside replacement and rollback in Windows PowerShell", async () => {
    const { spawnSync } = await vi.importActual<typeof ChildProcess>("node:child_process");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-win-finalize-[lab]-"));
    const runFinalize = (failCalls: number[], payload: Record<string, unknown>) => {
      const shim = [
        "$script:moveCalls = 0",
        `$script:failMoveCalls = @(${failCalls.join(", ")})`,
        "function Move-Item {",
        "  param([string]$LiteralPath, [string]$Destination, [switch]$Force, [string]$ErrorAction)",
        "  $script:moveCalls += 1",
        "  if ($script:failMoveCalls -contains $script:moveCalls) {",
        "    throw [IO.IOException]::new('Cannot create a file when that file already exists.')",
        "  }",
        "  $params = @{ LiteralPath = $LiteralPath; Destination = $Destination; Force = [bool]$Force }",
        "  if ($ErrorAction) { $params.ErrorAction = $ErrorAction }",
        "  Microsoft.PowerShell.Management\\Move-Item @params",
        "}",
        WINDOWS_FINALIZE_FILE_SCRIPT,
      ].join("\n");
      const encoded = windowsPowerShellCommand(shim).split(" ").at(-1) ?? "";
      return spawnSync(
        "powershell.exe",
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
        { input: JSON.stringify(payload), encoding: "utf8", windowsHide: true },
      );
    };

    try {
      const dest = path.join(root, "ade.exe");
      const temp = path.join(root, "ade.exe.tmp-1");
      const marker = path.join(root, "ade.version");
      const newBytes = Buffer.from("new-binary");
      const sha256 = crypto.createHash("sha256").update(newBytes).digest("hex");

      // 1. First Move-Item fails (running binary) -> rename-aside replaces destination and cleans .old-*.
      fs.writeFileSync(dest, "old-binary");
      fs.writeFileSync(temp, newBytes);
      const replaced = runFinalize([1], { temp, destination: dest, size: newBytes.length, sha256, markerPath: marker, markerValue: "1.2.142" });
      expect(replaced.status, replaced.stderr).toBe(0);
      expect(cleanWindowsPowerShellStderr(replaced.stderr)).toBe("");
      expect(fs.readFileSync(dest, "utf8")).toBe("new-binary");
      expect(fs.readFileSync(marker, "utf8").trim()).toBe("1.2.142");
      expect(fs.readdirSync(root).filter((name) => name.includes(".old-"))).toEqual([]);

      // 2. First and replacement Move-Item fail -> rollback restores original destination intact.
      fs.writeFileSync(dest, "original-binary");
      fs.writeFileSync(temp, newBytes);
      const rolledBack = runFinalize([1, 3], { temp, destination: dest, size: newBytes.length, sha256, markerPath: marker, markerValue: "1.2.143" });
      expect(rolledBack.status).not.toBe(0);
      expect(cleanWindowsPowerShellStderr(rolledBack.stderr)).toContain("Cannot create a file when that file already exists.");
      expect(fs.readFileSync(dest, "utf8")).toBe("original-binary");
      expect(fs.readdirSync(root).filter((name) => name.includes(".old-"))).toEqual([]);

      // 3. Replacement and rollback Move-Item both fail -> preserves .old-* backup and reports its path.
      fs.writeFileSync(dest, "original-binary");
      fs.writeFileSync(temp, newBytes);
      const rollbackFailed = runFinalize([1, 3, 4], { temp, destination: dest, size: newBytes.length, sha256, markerPath: marker, markerValue: "1.2.144" });
      expect(rollbackFailed.status).not.toBe(0);
      const backups = fs.readdirSync(root).filter((name) => name.startsWith("ade.exe.old-"));
      expect(backups).toHaveLength(1);
      expect(fs.readFileSync(path.join(root, backups[0]!), "utf8")).toBe("original-binary");
      expect(cleanWindowsPowerShellStderr(rollbackFailed.stderr)).toContain(backups[0]!);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("buildRemoteRuntimeEnvironmentPrefix", () => {

  it("uses an isolated remote path for Alpha, and the shared home for a leftover beta value", () => {
    const alphaLayout = resolveRemoteRuntimeLayout({ ADE_PACKAGE_CHANNEL: "alpha" } as NodeJS.ProcessEnv);
    const betaLayout = resolveRemoteRuntimeLayout({ ADE_PACKAGE_CHANNEL: "beta" } as NodeJS.ProcessEnv);

    expect(alphaLayout).toMatchObject({
      homeDirName: ".ade-alpha",
      binaryRelative: ".ade-alpha/bin/ade",
      versionExpr: "$HOME/.ade-alpha/bin/ade.version",
    });
    expect(buildRemoteRuntimeEnvironmentPrefix({
      archLabel: "darwin-arm64",
      nativeDepsReady: true,
      layout: alphaLayout,
    })).toBe('ADE_HOME="$HOME/.ade-alpha" PATH="$HOME/.ade-alpha/bin:$HOME/.local/bin:$HOME/.npm-global/bin${PATH:+:$PATH}" ADE_DEFAULT_ROLE="cto" ADE_PACKAGE_CHANNEL="alpha" ADE_DISABLE_RUNTIME_SERVICE_INSTALL=1 NODE_PATH="$HOME/.ade-alpha/runtime/darwin-arm64/node_modules${NODE_PATH:+:$NODE_PATH}" ');
    // Beta is an update track of the normal install, which lives in ~/.ade.
    expect(betaLayout).toMatchObject({
      homeDirName: ".ade",
      binaryRelative: ".ade/bin/ade",
      versionExpr: "$HOME/.ade/bin/ade.version",
    });
  });
});

describe("validateRemoteRuntimeInitializeResult", () => {
  it("accepts a multi-project runtime with the expected version and keeps the optional capabilities it reports", () => {
    const info = validateRemoteRuntimeInitializeResult({
      expectedVersion: "1.0.0",
      result: {
        runtimeInfo: { version: "1.0.0", multiProject: true },
        capabilities: {
          projects: true,
          machineProjects: {
            browseDirectories: true,
            getDetail: true,
            getWorkSummary: true,
            getDefaultParentDir: true,
            create: true,
            clone: true,
            listMyGitHubRepos: true,
            removeCopy: true,
            copySize: true,
          },
        },
      },
    });
    // An optional capability the brain reports must reach the desktop, or a
    // remote folder delete is refused and a remote copy's size reads "Update".
    expect(info.capabilities.machineProjects).toMatchObject({ removeCopy: true, copySize: true });
  });

  it("reads the far brain's update facts onto this computer's clock, and ignores sleep-blind uptime", () => {
    // These decide when another machine's update card gives up and what it names.
    vi.useFakeTimers();
    vi.setSystemTime(5_000_000);
    try {
      const read = (runtimeInfo: Record<string, unknown>) => validateRemoteRuntimeInitializeResult({
        expectedVersion: null,
        result: { runtimeInfo: { version: "1.2.131", multiProject: true, ...runtimeInfo }, capabilities: { projects: true } },
      });
      const info = read({
        uptimeMs: 1_000,
        startedAgoMs: 90_000,
        automaticInstall: false,
        lastUpdateBlock: {
          ageMs: 20_000,
          targetVersion: " 1.2.132 ",
          holders: [{ pid: 7292, name: "node.exe", path: "C:\\dev\\node.exe" }, { pid: "x", name: "bad" }, { pid: 8, name: " " }],
        },
      });
      expect(info.hostStartedAt).toBe(5_000_000 - 90_000);
      expect(info.automaticInstall).toBe(false);
      expect(info.hostUpdateBlock).toEqual({
        at: 5_000_000 - 20_000,
        targetVersion: "1.2.132",
        holders: [{ pid: 7292, name: "node.exe", path: "C:\\dev\\node.exe" }],
      });
      // A brain from before `startedAgoMs` sends only uptime, which stops while a
      // Mac or Linux machine sleeps: no start time beats a wrong one.
      const older = read({ uptimeMs: 1_000, lastUpdateBlock: { targetVersion: "1.2.132", holders: [] } });
      expect(older.hostStartedAt).toBeNull();
      expect(older.hostUpdateBlock).toBeNull();
      expect(older.automaticInstall).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a stale single-project runtime", () => {
    expect(() => validateRemoteRuntimeInitializeResult({
      expectedVersion: null,
      result: {
        runtimeInfo: { version: "0.9.0" },
        capabilities: { actions: { listChanged: true } },
      },
    })).toThrow(/multi-project/i);
  });

  it("accepts compatible older runtimes and records missing machine-level project capabilities", () => {
    const info = validateRemoteRuntimeInitializeResult({
      expectedVersion: "1.0.0",
      result: {
        runtimeInfo: { version: "0.9.0", multiProject: true },
        capabilities: { projects: true },
      },
    });
    expect(info.version).toBe("0.9.0");
    expect(info.capabilities.machineProjects.browseDirectories).toBe(false);
    expect(info.compatibilityWarnings.join("\n")).not.toMatch(/This machine is on ADE/i);
    expect(info.compatibilityWarnings.join("\n")).toMatch(/missing project capabilities/i);
  });

  it("does not reject a bundled runtime solely for reporting a different compatible version", () => {
    expect(validateRemoteRuntimeInitializeResult({
      expectedVersion: "1.0.0",
      result: {
        runtimeInfo: { version: "0.9.0", multiProject: true },
        capabilities: {
          projects: true,
          machineProjects: {
            browseDirectories: true,
            getDetail: true,
            getWorkSummary: true,
            getDefaultParentDir: true,
            create: true,
            clone: true,
            listMyGitHubRepos: true,
          },
        },
      },
    }).compatibilityWarnings.join("\n")).not.toMatch(/This machine is on ADE|Remote ADE service reported/i);
  });
});

const APP_VERSION = "2.0.0";
const USER_CONNECT = { initiatedBy: "user" as const, isAbandoned: () => false };

const uploadTarget: RemoteRuntimeTarget = {
  id: "target-1",
  name: "Build host",
  hostname: "build-host.local",
  sshUser: "ade",
  port: 22,
  sshKeyPath: null,
  lastSeenArch: null,
  runtimeBinaryVersion: null,
  lastConnectedAt: null,
};

const uploadRoute = {
  hostname: uploadTarget.hostname,
  port: uploadTarget.port,
  source: "manual" as const,
  lastSucceededAt: null,
};

function ok(stdout = "") {
  return { stdout, stderr: "", code: 0 };
}

const REMOTE_PREFLIGHT_MARKER_PREFIX = "__ade_remote_preflight_";

function remotePreflightOutput(fields: Record<string, string | null | undefined>): string {
  return Object.entries(fields)
    .map(([field, value]) => `\n${REMOTE_PREFLIGHT_MARKER_PREFIX}${field}__\n${value ?? ""}`)
    .join("");
}

function isRemoteRuntimeIdentityCommand(command: string, homeDirName = ".ade"): boolean {
  const home = `$HOME/${homeDirName}`;
  return (
    command.includes(`${REMOTE_PREFLIGHT_MARKER_PREFIX}marker_version__`) &&
    command.includes(`cat ${home}/bin/ade.version 2>/dev/null || true`) &&
    command.includes(`${REMOTE_PREFLIGHT_MARKER_PREFIX}marker_sha256__`) &&
    command.includes(`cat ${home}/bin/ade.sha256 2>/dev/null || true`) &&
    command.includes(`${REMOTE_PREFLIGHT_MARKER_PREFIX}executable_version__`) &&
    command.includes(`test -x ${home}/bin/ade && ${home}/bin/ade --version 2>/dev/null || true`)
  );
}

function remoteRuntimeIdentityOk(args: {
  markerVersion?: string | null;
  sha256?: string | null;
  executableVersion?: string | null;
}): ReturnType<typeof ok> {
  return ok(remotePreflightOutput({
    marker_version: args.markerVersion ?? "",
    marker_sha256: args.sha256 ?? "",
    executable_version: args.executableVersion ?? "",
  }));
}

function isRemoteRuntimeSupportCommand(command: string): boolean {
  return command.includes(`${REMOTE_PREFLIGHT_MARKER_PREFIX}node_path__`) &&
    command.includes("command -v node || true");
}

function remoteRuntimeSupportOk(args: {
  nodePath?: string | null;
  nativeDepsReady?: boolean;
  ptyHostWorkerReady?: boolean;
  macDesktopDriverReady?: boolean;
} = {}): ReturnType<typeof ok> {
  return ok(remotePreflightOutput({
    node_path: args.nodePath === undefined ? "/usr/local/bin/node" : args.nodePath,
    native_deps_ready: args.nativeDepsReady ? "ok" : "",
    pty_host_worker_ready: args.ptyHostWorkerReady ? "ok" : "",
    mac_desktop_driver_ready: args.macDesktopDriverReady ? "ok" : "",
  }));
}

function resolvedRemotePath(command: string): ReturnType<typeof ok> | null {
  if (!command.startsWith("printf '%s' ")) return null;
  return ok(command.slice("printf '%s' ".length).replace("$HOME", "/home/ade"));
}

function defaultRemoteBootstrapCommand(command: string): ReturnType<typeof ok> {
  if (isRemoteRuntimeSupportCommand(command)) return remoteRuntimeSupportOk();
  if (/^mkdir -p \$HOME\/\.ade(?:-alpha|-beta)? && df -kP \$HOME\/\.ade(?:-alpha|-beta)?$/u.test(command)) {
    return ok([
      "Filesystem 1024-blocks Used Available Capacity Mounted on",
      "/dev/test 10485760 1 10485759 1% /home/ade",
      "",
    ].join("\n"));
  }
  throw new Error(`Unexpected SSH command: ${command}`);
}

function createFakeSpawnProcess(options: { closeCode?: number; error?: Error; stderr?: string } = {}) {
  const child = new EventEmitter() as EventEmitter & {
    stdin: EventEmitter & {
      write: ReturnType<typeof vi.fn>;
      end: ReturnType<typeof vi.fn>;
      destroy: ReturnType<typeof vi.fn>;
    };
    stderr: EventEmitter;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stderr = new EventEmitter();
  child.stdin = Object.assign(new EventEmitter(), {
    write: vi.fn(() => true),
    end: vi.fn(),
    destroy: vi.fn(),
  });
  child.kill = vi.fn();
  setImmediate(() => {
    if (options.error) {
      child.emit("error", options.error);
      return;
    }
    if (options.stderr) child.stderr.emit("data", Buffer.from(options.stderr));
    child.emit("close", options.closeCode ?? 0, null);
  });
  return child;
}

function createTempResources(
  archLabel = "linux-x64",
  options: { agentSkills?: boolean; nativeDeps?: boolean; ptyHostWorker?: boolean; macDesktopDriver?: boolean } = {},
): {
  resourcesPath: string;
  binaryPath: string;
  binarySha256: string;
  agentSkillPath: string | null;
  agentSkillSha256: string | null;
  ptyHostWorkerPath: string | null;
  ptyHostWorkerSha256: string | null;
  macDesktopDriverPath: string | null;
  macDesktopDriverSha256: string | null;
  cleanup: () => void;
} {
  const resourcesPath = fs.mkdtempSync(path.join(os.tmpdir(), "ade-remote-runtime-"));
  const runtimeDir = path.join(resourcesPath, "runtime");
  fs.mkdirSync(runtimeDir, { recursive: true });
  const binaryPath = path.join(runtimeDir, archLabel === "win32-x64"
    ? `ade-${archLabel}.exe`
    : `ade-${archLabel}`);
  fs.writeFileSync(binaryPath, "#!/bin/sh\n");
  if (options.nativeDeps) {
    fs.writeFileSync(path.join(runtimeDir, `ade-${archLabel}.native.tar.gz`), "native deps fixture\n");
  }
  let agentSkillPath: string | null = null;
  let agentSkillSha256: string | null = null;
  if (options.agentSkills) {
    const skillDir = path.join(resourcesPath, "agent-skills", "ade-cli-control-plane");
    fs.mkdirSync(skillDir, { recursive: true });
    agentSkillPath = path.join(skillDir, "SKILL.md");
    fs.writeFileSync(agentSkillPath, "# ADE CLI control plane\n");
    agentSkillSha256 = crypto.createHash("sha256").update(fs.readFileSync(agentSkillPath)).digest("hex");
  }
  let ptyHostWorkerPath: string | null = null;
  let ptyHostWorkerSha256: string | null = null;
  if (options.ptyHostWorker) {
    const adeCliDir = path.join(resourcesPath, "ade-cli");
    fs.mkdirSync(adeCliDir, { recursive: true });
    ptyHostWorkerPath = path.join(adeCliDir, "ptyHostWorker.cjs");
    fs.writeFileSync(ptyHostWorkerPath, "process.on('message', () => {});\n");
    ptyHostWorkerSha256 = crypto.createHash("sha256").update(fs.readFileSync(ptyHostWorkerPath)).digest("hex");
  }
  let macDesktopDriverPath: string | null = null;
  let macDesktopDriverSha256: string | null = null;
  if (options.macDesktopDriver) {
    const nativeDir = path.join(resourcesPath, "native");
    fs.mkdirSync(nativeDir, { recursive: true });
    macDesktopDriverPath = path.join(nativeDir, "ade-desktop-driver");
    fs.writeFileSync(macDesktopDriverPath, "driver fixture\n");
    macDesktopDriverSha256 = crypto.createHash("sha256").update(fs.readFileSync(macDesktopDriverPath)).digest("hex");
  }
  const binarySha256 = crypto.createHash("sha256").update(fs.readFileSync(binaryPath)).digest("hex");
  return {
    resourcesPath,
    binaryPath,
    binarySha256,
    agentSkillPath,
    agentSkillSha256,
    ptyHostWorkerPath,
    ptyHostWorkerSha256,
    macDesktopDriverPath,
    macDesktopDriverSha256,
    cleanup: () => fs.rmSync(resourcesPath, { recursive: true, force: true }),
  };
}

function createFakeSsh(options: {
  execError?: Error;
  channelError?: Error;
  closeCode?: number;
  stderr?: string;
  sftpError?: Error;
  sftpTransferError?: Error;
} = {}) {
  const exec = vi.fn((command: string, callback: (error: Error | null, channel?: PassThrough & { stderr: PassThrough }) => void) => {
    if (options.execError) {
      setImmediate(() => callback(options.execError!));
      return;
    }
    const channel = new PassThrough() as PassThrough & { stderr: PassThrough };
    channel.stderr = new PassThrough();
    channel.resume();
    channel.on("finish", () => {
      setImmediate(() => {
        if (options.channelError) {
          channel.emit("error", options.channelError);
          return;
        }
        if (options.stderr) channel.stderr.emit("data", Buffer.from(options.stderr));
        channel.emit("exit", options.closeCode ?? 0, null);
        channel.emit("close", options.closeCode ?? 0, null);
      });
    });
    callback(null, channel);
    if (command.startsWith("flock -n ")) channel.write("ready\n");
  });
  const sftpWrapper = Object.assign(new EventEmitter(), {
    fastPut: vi.fn((localPath: string, _remotePath: string, transferOptions: { step?: (total: number, nb: number, fsize: number) => void }, callback: (error?: Error) => void) => {
      const size = fs.statSync(localPath).size;
      transferOptions.step?.(size, size, size);
      setImmediate(() => callback(options.sftpTransferError));
    }),
    end: vi.fn(),
    destroy: vi.fn(),
  });
  const sftp = vi.fn((callback: (error: Error | undefined, wrapper?: typeof sftpWrapper) => void) => {
    setImmediate(() => {
      if (options.sftpError) {
        callback(options.sftpError);
        return;
      }
      callback(undefined, sftpWrapper);
    });
  });
  const end = vi.fn();
  const ssh = Object.assign(new EventEmitter(), { exec, sftp, end }) as unknown as Client;
  return { ssh, exec, sftp, sftpWrapper, end };
}

function uploadOptions(resourcesPath: string, registry = createRegistry()) {
  return { target: uploadTarget, registry, resourcesPath, appVersion: APP_VERSION, connect: USER_CONNECT };
}

function createRegistry() {
  return {
    update: vi.fn((_id: string, patch: Partial<RemoteRuntimeTarget>) => ({
      ...uploadTarget,
      ...patch,
    })),
  } as unknown as RemoteTargetRegistry & { update: ReturnType<typeof vi.fn> };
}

describe("bootstrapRemoteRuntime upload flow", () => {
  let cleanupResources: (() => void) | null = null;
  const originalPackageChannel = process.env.ADE_PACKAGE_CHANNEL;

  const capabilities = (extra = {}) => ({
    projects: true,
    machineProjects: {
      browseDirectories: true, getDetail: true, getWorkSummary: true, getDefaultParentDir: true,
      create: true, clone: true, listMyGitHubRepos: true, ...extra,
    },
  });

  beforeEach(() => {
    delete process.env.ADE_PACKAGE_CHANNEL;
    connectSshWithRouteMock.mockReset();
    execSshMock.mockReset();
    execSshWithInputMock.mockReset();
    openSshRuntimeTransportMock.mockReset();
    spawnMock.mockReset();
    initializeMock.mockReset();
    callMock.mockReset();
    runtimeRpcClientMock.mockReset();
    cleanupResources = null;

    runtimeRpcClientMock.mockImplementation(() => ({
      initialize: initializeMock,
      call: callMock,
      close: vi.fn(),
    }));
    openSshRuntimeTransportMock.mockResolvedValue({
      onData: vi.fn(),
      onError: vi.fn(),
      onClose: vi.fn(),
      write: vi.fn(),
      close: vi.fn(),
    });
    spawnMock.mockImplementation(() => createFakeSpawnProcess());
    initializeMock.mockResolvedValue({
      runtimeInfo: { version: APP_VERSION, multiProject: true }, capabilities: capabilities(),
    });
    callMock.mockImplementation(async (method: string) => {
      if (method === "projects.list") {
        return [{
          projectId: "project-1",
          rootPath: "/srv/ade",
          displayName: "ADE",
          addedAt: 1,
          lastOpenedAt: 2,
          gitOriginUrl: "git@github.com:example/ade.git",
        }];
      }
      throw new Error(`Unexpected RPC method: ${method}`);
    });
  });

  afterEach(() => {
    if (originalPackageChannel === undefined) delete process.env.ADE_PACKAGE_CHANNEL;
    else process.env.ADE_PACKAGE_CHANNEL = originalPackageChannel;
    cleanupResources?.();
  });

  it("bootstraps Windows x64 through encoded PowerShell and verified SFTP", async () => {
    const resources = createTempResources("win32-x64", {
      agentSkills: true,
      nativeDeps: true,
      ptyHostWorker: true,
    });
    cleanupResources = resources.cleanup;
    const fakeSsh = createFakeSsh();
    const registry = createRegistry();
    const userProfile = "C:\\Users\\Ada Dev & Ops's [lab]";
    connectSshWithRouteMock.mockResolvedValue({
      client: fakeSsh.ssh,
      route: uploadRoute,
      config: { host: uploadRoute.hostname, port: 22, username: "ada" },
    });
    execSshMock.mockImplementation(async (_client: Client, command: string) => {
      if (command === "uname -sm") return { code: 1, stdout: "", stderr: "'uname' is not recognized" };
      return ok(JSON.stringify({
        platform: "win32",
        arch: "X64",
        productName: "Windows 11 Pro",
        displayVersion: "24H2",
        buildNumber: 26100,
        userProfile,
        sshdStatus: "Running",
      }));
    });
    let identityReads = 0;
    execSshWithInputMock.mockImplementation(async (_client: Client, command: string, input: string) => {
      expect(command).toMatch(/^powershell.exe .* -EncodedCommand [A-Za-z0-9+/=]+$/);
      expect(command).not.toContain(userProfile);
      const script = Buffer.from(command.split(" ").at(-1) ?? "", "base64").toString("utf16le");
      const params = JSON.parse(input) as Record<string, unknown>;
      if (script.includes("selectedBinary = $selected")) {
        identityReads += 1;
        return ok(JSON.stringify(identityReads === 1 ? {
          selectedBinary: null,
          executableVersion: null,
          markerVersion: null,
          markerSha256: null,
          actualSha256: null,
        } : {
          selectedBinary: path.win32.join(userProfile, ".ade", "bin", "ade.exe"),
          executableVersion: `ade ${APP_VERSION}`,
          markerVersion: APP_VERSION,
          markerSha256: resources.binarySha256,
          actualSha256: resources.binarySha256,
        }));
      }
      if (script.includes("AvailableFreeSpace")) {
        return ok(JSON.stringify({ availableBytes: 2 * 1024 * 1024 * 1024 }));
      }
      if (script.includes("Uploaded file checksum mismatch") && params.destination === path.win32.join(userProfile, ".ade", "bin", "ade.exe")) {
        expect(params).toMatchObject({
          destination: path.win32.join(userProfile, ".ade", "bin", "ade.exe"),
          sha256: resources.binarySha256,
        });
      }
      return ok(JSON.stringify({ ok: true }));
    });

    const connected = await bootstrapRemoteRuntime(uploadOptions(resources.resourcesPath, registry));

    expect(connected.result).toMatchObject({ arch: "win32-x64", version: APP_VERSION });
    expect(identityReads).toBe(2);
    expect(fakeSsh.sftp).toHaveBeenCalledTimes(4);
    expect(fakeSsh.sftpWrapper.fastPut).toHaveBeenCalledWith(
      resources.binaryPath,
      expect.stringContaining("/C:/Users/Ada Dev & Ops's [lab]/.ade/bin/ade.exe.tmp-"),
      expect.objectContaining({ fileSize: fs.statSync(resources.binaryPath).size }),
      expect.any(Function),
    );
    expect(fakeSsh.sftpWrapper.fastPut).toHaveBeenCalledWith(
      expect.stringContaining("ade-win32-x64.native.tar.gz"),
      expect.stringContaining("/C:/Users/Ada Dev & Ops's [lab]/.ade/runtime/ade-win32-x64.native.tar.gz.tmp-"),
      expect.any(Object),
      expect.any(Function),
    );
    expect(fakeSsh.sftpWrapper.fastPut).toHaveBeenCalledWith(
      resources.ptyHostWorkerPath,
      expect.stringContaining("/C:/Users/Ada Dev & Ops's [lab]/.ade/runtime/ptyHostWorker.cjs.tmp-"),
      expect.any(Object),
      expect.any(Function),
    );
    expect(fakeSsh.sftpWrapper.fastPut.mock.calls.some((call) =>
      call[0] === resources.agentSkillPath
      && String(call[1]).includes("agent-skills.tmp-")
      && String(call[1]).includes("/ade-cli-control-plane/SKILL.md.tmp-"),
    )).toBe(true);
    const rpcCommand = openSshRuntimeTransportMock.mock.calls[0]?.[1] as string;
    expect(rpcCommand).not.toContain(userProfile);
    const rpcScript = Buffer.from(rpcCommand.split(" ").at(-1) ?? "", "base64").toString("utf16le");
    expect(rpcScript).toContain("Ada Dev & Ops''s [lab]");
    expect(rpcScript).toContain("'rpc', '--stdio'");
  });

  it("rejects a Windows runtime upload when remote checksum verification fails", async () => {
    const resources = createTempResources("win32-x64");
    cleanupResources = resources.cleanup;
    const fakeSsh = createFakeSsh();
    connectSshWithRouteMock.mockResolvedValue({ client: fakeSsh.ssh, route: uploadRoute, config: {} });
    execSshMock.mockImplementation(async (_client: Client, command: string) => command === "uname -sm"
      ? { code: 1, stdout: "", stderr: "not found" }
      : ok(JSON.stringify({
          platform: "win32",
          arch: "X64",
          productName: "Windows 10 Pro",
          displayVersion: "22H2",
          buildNumber: 19045,
          userProfile: "C:\\Users\\Ada",
          sshdStatus: "Running",
        })));
    execSshWithInputMock.mockImplementation(async (_client: Client, command: string) => {
      const script = Buffer.from(command.split(" ").at(-1) ?? "", "base64").toString("utf16le");
      if (script.includes("selectedBinary = $selected")) {
        return ok(JSON.stringify({ selectedBinary: null, executableVersion: null, markerVersion: null, markerSha256: null, actualSha256: null }));
      }
      if (script.includes("AvailableFreeSpace")) return ok(JSON.stringify({ availableBytes: 2 * 1024 * 1024 * 1024 }));
      if (script.includes("Uploaded file checksum mismatch")) {
        return { code: 1, stdout: "", stderr: "Uploaded file checksum mismatch." };
      }
      return ok(JSON.stringify({ ok: true }));
    });

    await expect(bootstrapRemoteRuntime(uploadOptions(resources.resourcesPath))).rejects.toThrow(/checksum mismatch/i);
    expect(fakeSsh.end).toHaveBeenCalled();
  });

  it("uploads a missing bundled runtime, verifies its version, and opens stdio RPC from ~/.ade/bin", async () => {
    const resources = createTempResources();
    cleanupResources = resources.cleanup;
    const fakeSsh = createFakeSsh();
    const registry = createRegistry();
    const targetFromSshConfig: RemoteRuntimeTarget = {
      ...uploadTarget,
      sshUser: null,
      port: null,
    };
    const connectedRoute = {
      ...uploadRoute,
      port: null,
    };
    connectSshWithRouteMock.mockResolvedValue({
      client: fakeSsh.ssh,
      route: connectedRoute,
      config: {
        host: "resolved-build-host.local",
        port: 2200,
        username: "admin",
      },
    });
    const commands: string[] = [];
    execSshMock.mockImplementation(async (_client: Client, command: string) => {
      commands.push(command);
      const remotePath = resolvedRemotePath(command);
      if (remotePath) return remotePath;
      if (command === "uname -sm") return ok("Linux x86_64\n");
      if (isRemoteRuntimeIdentityCommand(command)) return remoteRuntimeIdentityOk({});
      if (command === "mkdir -p $HOME/.ade/bin && chmod 700 $HOME/.ade/bin") return ok("");
      if (command.match(/^rm -f \$HOME\/\.ade\/bin\/ade\.upload-.* && umask 077 && : > \$HOME\/\.ade\/bin\/ade\.upload-.* && chmod 600 \$HOME\/\.ade\/bin\/ade\.upload-/)) return ok("");
      if (
        command.includes("wc -c < $HOME/.ade/bin/ade.upload-") &&
        !command.includes("shasum") &&
        !command.includes("mv -f")
      ) return ok(`${fs.statSync(resources.binaryPath).size}\n`);
      if (
        command.includes("wc -c < $HOME/.ade/bin/ade.upload-") &&
        command.includes("shasum -a 256 $HOME/.ade/bin/ade.upload-") &&
        command.includes("mv -f $HOME/.ade/bin/ade.upload-") &&
        command.replaceAll("'\\''", "'").includes("printf '%s\\n' '2.0.0' > $HOME/.ade/bin/ade.version")
      ) return ok("");
      if (command.includes("$HOME/.ade/bin/ade --version")) return ok("ade 2.0.0\n");
      return defaultRemoteBootstrapCommand(command);
    });

    const connected = await bootstrapRemoteRuntime({
      target: targetFromSshConfig,
      registry,
      resourcesPath: resources.resourcesPath,
      appVersion: APP_VERSION,
      connect: USER_CONNECT,
    });

    expect(connectSshWithRouteMock).toHaveBeenCalledWith(targetFromSshConfig);
    expect(fakeSsh.sftp).toHaveBeenCalledTimes(1);
    expect(fakeSsh.sftpWrapper.fastPut).toHaveBeenCalledWith(
      resources.binaryPath,
      expect.stringMatching(/^\/home\/ade\/\.ade\/bin\/ade\.upload-.*\.tmp$/),
      expect.objectContaining({ fileSize: fs.statSync(resources.binaryPath).size, mode: 0o600 }),
      expect.any(Function),
    );
    expect(fakeSsh.exec).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
    expect(commands.slice(0, 2)).toEqual([
      "uname -sm",
      expect.stringContaining("__ade_remote_preflight_executable_version__"),
    ]);
    expect(commands).toContain("mkdir -p $HOME/.ade/bin && chmod 700 $HOME/.ade/bin");
    expect(commands.some((command) =>
      command.includes("wc -c < $HOME/.ade/bin/ade.upload-") &&
      command.replaceAll("'\\''", "'").includes(`printf '%s\\n' '${resources.binarySha256}' > $HOME/.ade/bin/ade.sha256`) &&
      command.includes("mv -f $HOME/.ade/bin/ade.upload-"),
    )).toBe(true);
    expect(commands).toContain(
      'ADE_HOME="$HOME/.ade" PATH="$HOME/.ade/bin:$HOME/.local/bin:$HOME/.npm-global/bin${PATH:+:$PATH}" ADE_DEFAULT_ROLE="cto" $HOME/.ade/bin/ade --version',
    );
    expect(commands.some((command) => command.includes("runtime stop --text"))).toBe(false);
    expect(openSshRuntimeTransportMock).toHaveBeenCalledWith(
      fakeSsh.ssh,
      'ADE_HOME="$HOME/.ade" PATH="$HOME/.ade/bin:$HOME/.local/bin:$HOME/.npm-global/bin${PATH:+:$PATH}" ADE_DEFAULT_ROLE="cto" $HOME/.ade/bin/ade --socket $HOME/.ade/sock/ade.sock --timeout-ms 7500000 rpc --stdio',
    );
    expect(initializeMock.mock.calls[0]?.slice(0, 2)).toEqual(["ade-desktop-remote", APP_VERSION]);
    expect(callMock.mock.calls.map(([method]) => method)).toContain("projects.list");
    expect(registry.update).toHaveBeenCalledWith("target-1", {
      lastSeenArch: "linux-x64",
      runtimeBinaryVersion: APP_VERSION,
      lastConnectedAt: expect.any(Number),
      routes: [
        {
          hostname: "build-host.local",
          port: null,
          source: "manual",
          lastSucceededAt: expect.any(Number),
        },
      ],
    });
    expect(connected.result).toMatchObject({
      arch: "linux-x64",
      version: APP_VERSION,
      projects: [{ projectId: "project-1", rootPath: "/srv/ade" }],
    });
    expect(fakeSsh.end).not.toHaveBeenCalled();
  });

  it("fails before uploading when the remote install disk preflight is insufficient", async () => {
    const resources = createTempResources("linux-x64", { nativeDeps: true });
    cleanupResources = resources.cleanup;
    const fakeSsh = createFakeSsh();
    const registry = createRegistry();
    connectSshWithRouteMock.mockResolvedValue({ client: fakeSsh.ssh, route: uploadRoute });
    execSshMock.mockImplementation(async (_client: Client, command: string) => {
      if (command === "uname -sm") return ok("Linux x86_64\n");
      if (isRemoteRuntimeIdentityCommand(command)) return remoteRuntimeIdentityOk({});
      if (isRemoteRuntimeSupportCommand(command)) return remoteRuntimeSupportOk();
      if (command === "mkdir -p $HOME/.ade && df -kP $HOME/.ade") {
        return ok("/dev/test 1000 999 1 100% /home/ade\n");
      }
      return defaultRemoteBootstrapCommand(command);
    });

    await expect(bootstrapRemoteRuntime(uploadOptions(resources.resourcesPath, registry))).rejects.toMatchObject({
      info: { kind: "disk_full", freeBytes: 1024, requiredBytes: expect.any(Number) },
    });

    expect(fakeSsh.sftp).not.toHaveBeenCalled();
    expect(fakeSsh.exec).not.toHaveBeenCalled();
    expect(openSshRuntimeTransportMock).not.toHaveBeenCalled();
    expect(fakeSsh.end).toHaveBeenCalledTimes(1);
  });

  it("continues uploading when the remote disk preflight command fails", async () => {
    const resources = createTempResources();
    cleanupResources = resources.cleanup;
    const fakeSsh = createFakeSsh();
    const registry = createRegistry();
    connectSshWithRouteMock.mockResolvedValue({
      client: fakeSsh.ssh,
      route: uploadRoute,
    });
    execSshMock.mockImplementation(async (_client: Client, command: string) => {
      const remotePath = resolvedRemotePath(command);
      if (remotePath) return remotePath;
      if (command === "uname -sm") return ok("Linux x86_64\n");
      if (isRemoteRuntimeIdentityCommand(command)) return remoteRuntimeIdentityOk({});
      if (isRemoteRuntimeSupportCommand(command)) return remoteRuntimeSupportOk();
      if (command === "mkdir -p $HOME/.ade && df -kP $HOME/.ade") {
        return { stdout: "", stderr: "df unavailable", code: 1 };
      }
      if (command === "mkdir -p $HOME/.ade/bin && chmod 700 $HOME/.ade/bin") return ok("");
      if (command.match(/^rm -f \$HOME\/\.ade\/bin\/ade\.upload-.* && umask 077 && : > \$HOME\/\.ade\/bin\/ade\.upload-.* && chmod 600 \$HOME\/\.ade\/bin\/ade\.upload-/)) return ok("");
      if (
        command.includes("wc -c < $HOME/.ade/bin/ade.upload-") &&
        !command.includes("shasum") &&
        !command.includes("mv -f")
      ) return ok(`${fs.statSync(resources.binaryPath).size}\n`);
      if (
        command.includes("wc -c < $HOME/.ade/bin/ade.upload-") &&
        command.includes("mv -f $HOME/.ade/bin/ade.upload-")
      ) return ok("");
      if (command.includes("$HOME/.ade/bin/ade --version")) return ok(`ade ${APP_VERSION}\n`);
      return defaultRemoteBootstrapCommand(command);
    });

    await expect(bootstrapRemoteRuntime(uploadOptions(resources.resourcesPath, registry))).resolves.toMatchObject({ result: { version: APP_VERSION } });

    expect(fakeSsh.sftpWrapper.fastPut).toHaveBeenCalledWith(
      resources.binaryPath,
      expect.any(String),
      expect.any(Object),
      expect.any(Function),
    );
  });

  // Run the generated commands in a throwaway Linux home, including real tar,
  // checksum checks and renames. Only the transport and RPC peer are simulated.
  async function linuxHome() {
    const { execFileSync, spawnSync } = await vi.importActual<typeof ChildProcess>("node:child_process");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ade-ssh-"));
    cleanupResources = () => fs.rmSync(home, { recursive: true, force: true });
    const fake = createFakeSsh();
    connectSshWithRouteMock.mockResolvedValue({ client: fake.ssh, route: uploadRoute });
    fake.sftpWrapper.fastPut.mockImplementation((local, remote, _options, done) => {
      fs.copyFileSync(local, remote);
      done();
    });
    execSshMock.mockImplementation(async (_client: Client, command: string) => {
      if (command === "uname -sm") return ok("Linux x86_64\n");
      if (fs.existsSync(path.join(home, "offline"))) throw new Error("disconnected");
      const lease = 'if test -d "$HOME/leased"; then exec 7<"$HOME/leased"; flock -n 7 || exit 1; fi; ';
      const limit = 'if test -d "$HOME/limited"; then PATH="$HOME/limited"; fi; ';
      const { stdout, stderr, status } = spawnSync("/bin/sh", ["-c", lease + limit + command], {
        cwd: home, env: { HOME: home, PATH: home + ":/usr/bin:/bin" }, encoding: "utf8",
      });
      return { stdout, stderr, code: status };
    });
    const binary = path.join(home, ".ade/bin/ade");
    const runtime = path.join(home, ".ade/runtime/linux-x64");
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.mkdirSync(runtime, { recursive: true });
    fs.writeFileSync(path.join(runtime, "previous"), "keep");
    const script = `#!/bin/sh
test "$1" = --version || exit 1
if test -e /proc/$$/fd/9; then echo leaked > "$HOME/leaked"; fi
if test "$ADE_VERIFY_RUNTIME_DEPS" = 1 && ! test -f "$ADE_RUNTIME_ROOT/node_modules/ready"; then exit 78; fi
echo ade ${APP_VERSION}
`;
    fs.writeFileSync(binary, script, { mode: 0o755 });
    fs.writeFileSync(binary + ".sha256", "original");
    const pack = (dir: string) => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "ade-linux-x64"), script + "# replacement\n");
      fs.mkdirSync(path.join(home, "node_modules"), { recursive: true });
      execFileSync("tar", ["-czf", path.join(dir, "ade-linux-x64.native.tar.gz"), "-C", home, "node_modules"]);
    };
    const options = uploadOptions(home);
    return { home, binary, runtime, script, pack, options };
  }

  it.runIf(process.platform === "linux")("keeps the previous install when the staged Linux probe rejects an upload and connects only to the alternate RPC", async () => {
    const { home, binary, runtime, script, pack, options } = await linuxHome();
    pack(path.join(home, "runtime"));
    fs.mkdirSync(path.join(home, ".ade-alpha/bin"), { recursive: true });
    fs.writeFileSync(path.join(home, ".ade-alpha/bin/ade"), script, { mode: 0o755 });
    const result = await bootstrapRemoteRuntime(options).catch((error: unknown) => error);
    expect(fs.existsSync(path.join(runtime, "previous"))).toBe(true);
    expect(fs.readFileSync(binary, "utf8")).toBe(script);
    expect(fs.readFileSync(binary + ".sha256", "utf8")).toBe("original");
    expect(result).toHaveProperty("client");
    expect(openSshRuntimeTransportMock).toHaveBeenCalledTimes(1);
    expect(openSshRuntimeTransportMock.mock.calls[0]?.[1]).toContain('ADE_HOME="$HOME/.ade-alpha"');
    expect(openSshRuntimeTransportMock.mock.calls[0]?.[1]).toContain("ADE_DISABLE_RUNTIME_SERVICE_INSTALL=1");
  });

  it.runIf(process.platform === "linux")("recovers a rejected cached Linux archive from the checksummed release in the same connection", async () => {
    const { home, runtime, pack, options } = await linuxHome();
    const cacheRoot = path.join(home, "cache");
    pack(path.join(cacheRoot, "v" + APP_VERSION, "linux-x64"));
    fs.writeFileSync(path.join(home, "node_modules/ready"), "ok");
    const release = path.join(home, "release");
    pack(release);
    const sums = fs.readdirSync(release).map((name) =>
      crypto.createHash("sha256").update(fs.readFileSync(path.join(release, name))).digest("hex") + "  " + name,
    ).join("\n");
    const downloadFile = vi.fn(async (url: string, dest: string) => {
      if (url.endsWith("/SHA256SUMS")) fs.writeFileSync(dest, sums);
      else fs.copyFileSync(path.join(release, path.basename(url)), dest);
    });
    await bootstrapRemoteRuntime({ ...options, sidecarDeps: { cacheRoot, downloadFile, log: () => {} } });
    expect(downloadFile).toHaveBeenCalledTimes(3);
    expect(fs.readFileSync(path.join(runtime, "node_modules/ready"), "utf8")).toBe("ok");
    expect(fs.readFileSync(path.join(runtime, ".ade-version"), "utf8").trim()).toBe(APP_VERSION);
  });

  it.runIf(process.platform === "linux")("recovers a SIGKILL during promotion before probing on reconnect", async () => {
    const { home, binary, runtime, pack, options } = await linuxHome();
    fs.mkdirSync(path.join(home, "node_modules"));
    fs.writeFileSync(path.join(home, "node_modules/ready"), "ok");
    pack(path.join(home, "runtime"));
    const fault = path.join(home, "mv");
    fs.writeFileSync(fault, `#!/bin/sh
/bin/mv "$@" || exit 1
if test "$3" = bin/ade.sha256; then touch "$HOME/offline"; kill -9 "$PPID"; fi
`, { mode: 0o755 });
    await expect(bootstrapRemoteRuntime(options)).rejects.toThrow();
    expect(fs.existsSync(path.join(runtime, "previous"))).toBe(false);
    expect(fs.readFileSync(binary + ".sha256", "utf8")).not.toBe("original");
    fs.unlinkSync(fault);
    fs.unlinkSync(path.join(home, "offline"));
    // Simulate the same filesystem getting a different device number on reboot.
    fs.writeFileSync(path.join(home, "stat"), `#!/bin/sh
case "$2" in
  %d|%d:%i) /usr/bin/stat "$@" | sed 's/^[0-9]/99&/' ;;
  *) exec /usr/bin/stat "$@" ;;
esac
`, { mode: 0o755 });
    // The previous binary requests repair. Reject the next payload to expose
    // exactly which version, markers and dependencies the new probe observed.
    fs.unlinkSync(path.join(home, "node_modules/ready"));
    pack(path.join(home, "runtime"));
    await expect(bootstrapRemoteRuntime(options)).rejects.toThrow();
    expect(fs.existsSync(path.join(runtime, "previous"))).toBe(true);
    expect(fs.readFileSync(binary + ".sha256", "utf8")).toBe("original");
    expect(fs.existsSync(binary + ".version")).toBe(false);
    expect(openSshRuntimeTransportMock).not.toHaveBeenCalled();
  });

  it.runIf(process.platform === "linux")("sweeps abandoned Linux uploads but leaves unrelated directories", async () => {
    const { home, runtime, options } = await linuxHome();
    const stage = path.join(home, ".ade/.runtime-upload-23-1700000000000-abcd1234.tmp");
    const unknown = stage.replace("abcd1234", "abcd1235");
    fs.mkdirSync(stage);
    fs.mkdirSync(unknown);
    fs.writeFileSync(path.join(stage, ".daex-upload"), path.basename(stage));
    const active = stage.replace("abcd1234", "abcd1236");
    fs.mkdirSync(active);
    fs.writeFileSync(path.join(active, ".daex-upload"), path.basename(active));
    fs.symlinkSync(active, path.join(home, "leased"));
    for (const dir of [stage, unknown, active]) fs.utimesSync(dir, 1, 1);
    fs.mkdirSync(path.join(runtime, "node_modules"));
    fs.writeFileSync(path.join(runtime, "node_modules/ready"), "ok");
    await bootstrapRemoteRuntime(options);
    expect(fs.existsSync(stage)).toBe(false);
    expect(fs.existsSync(unknown)).toBe(true);
    expect(fs.existsSync(active)).toBe(true);
    expect(fs.existsSync(path.join(home, "leaked"))).toBe(false);
  });

  it.runIf(process.platform === "linux")("reads a clean install without flock but refuses ambiguous state", async () => {
    const { home, runtime, options } = await linuxHome();
    fs.mkdirSync(path.join(runtime, "node_modules"));
    fs.writeFileSync(path.join(runtime, "node_modules/ready"), "ok");
    fs.mkdirSync(path.join(home, "limited"));
    for (const tool of ["sh", "cat"]) fs.symlinkSync("/bin/" + tool, path.join(home, "limited", tool));
    await bootstrapRemoteRuntime(options);
    const legacy = path.join(home, ".ade/.runtime-promote");
    fs.mkdirSync(legacy);
    await expect(bootstrapRemoteRuntime(options)).rejects.toThrow();
    expect(fs.existsSync(legacy)).toBe(true);
  });

  it.runIf(process.platform === "linux")("does not publish the journal or change live files without sync -f", async () => {
    const { home, runtime, pack, options } = await linuxHome();
    fs.writeFileSync(path.join(home, "sync"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    fs.mkdirSync(path.join(home, "node_modules"));
    fs.writeFileSync(path.join(home, "node_modules/ready"), "ok");
    pack(path.join(home, "runtime"));
    await expect(bootstrapRemoteRuntime(options)).rejects.toThrow();
    expect(fs.existsSync(path.join(runtime, "previous"))).toBe(true);
    expect(fs.existsSync(path.join(home, ".ade/.runtime-promote-v1"))).toBe(false);
  });

  it("maps extract ENOSPC to a bounded disk-full error and cleans only the staged native artifacts", async () => {
    const resources = createTempResources("linux-x64", { nativeDeps: true });
    cleanupResources = resources.cleanup;
    connectSshWithRouteMock.mockResolvedValue({ client: createFakeSsh().ssh, route: uploadRoute });
    const commands: string[] = [];
    execSshMock.mockImplementation(async (_client: Client, command: string) => {
      commands.push(command);
      if (command === "uname -sm") return ok("Linux x86_64\n");
      if (isRemoteRuntimeIdentityCommand(command)) return remoteRuntimeIdentityOk({ executableVersion: APP_VERSION });
      if (command.includes("wc -c < $HOME/.ade/bin/ade")) return ok("ok\n");
      if (command.includes("tar -xozf")) return { stdout: "", stderr: `tar: No space left on device\n${"x".repeat(6_000)}TAIL`, code: 1 };
      if (command.includes(".runtime-upload-")) return resolvedRemotePath(command) ?? ok();
      return defaultRemoteBootstrapCommand(command);
    });
    const caught = await bootstrapRemoteRuntime(uploadOptions(resources.resourcesPath)).catch((error: unknown) => error);
    expect(caught).toMatchObject({
      info: { kind: "disk_full", freeBytes: expect.any(Number), requiredBytes: expect.any(Number) },
    });
    const detail = (caught as { info: { detail: string } }).info.detail;
    expect(detail.length).toBeLessThanOrEqual(4_000);
    expect(detail).toContain("truncated");
    expect(detail).toContain("TAIL");
    expect(commands.some((command) => command.includes("rm -rf -- .runtime-upload-"))).toBe(true);
    expect(commands.some((command) => command.includes("rm -rf $HOME/.ade/runtime/linux-x64"))).toBe(false);
  });

  it("fails closed when an uploaded runtime reports the wrong version", async () => {
    const resources = createTempResources();
    cleanupResources = resources.cleanup;
    const fakeSsh = createFakeSsh();
    const registry = createRegistry();
    connectSshWithRouteMock.mockResolvedValue({
      client: fakeSsh.ssh,
      route: uploadRoute,
    });
    execSshMock.mockImplementation(async (_client: Client, command: string) => {
      const remotePath = resolvedRemotePath(command);
      if (remotePath) return remotePath;
      if (command === "uname -sm") return ok("Linux x86_64\n");
      if (isRemoteRuntimeIdentityCommand(command)) return remoteRuntimeIdentityOk({});
      if (command === "mkdir -p $HOME/.ade/bin && chmod 700 $HOME/.ade/bin") return ok("");
      if (command.match(/^rm -f \$HOME\/\.ade\/bin\/ade\.upload-.* && umask 077 && : > \$HOME\/\.ade\/bin\/ade\.upload-.* && chmod 600 \$HOME\/\.ade\/bin\/ade\.upload-/)) return ok("");
      if (
        command.includes("wc -c < $HOME/.ade/bin/ade.upload-") &&
        !command.includes("shasum") &&
        !command.includes("mv -f")
      ) return ok(`${fs.statSync(resources.binaryPath).size}\n`);
      if (
        command.includes("wc -c < $HOME/.ade/bin/ade.upload-") &&
        command.includes("mv -f $HOME/.ade/bin/ade.upload-") &&
        command.replaceAll("'\\''", "'").includes("printf '%s\\n' '2.0.0' > $HOME/.ade/bin/ade.version")
      ) return ok("");
      if (command.includes("$HOME/.ade/bin/ade --version")) return ok("ade 1.9.0\n");
      return defaultRemoteBootstrapCommand(command);
    });

    await expect(bootstrapRemoteRuntime(uploadOptions(resources.resourcesPath, registry))).rejects.toThrow(/uploaded daex service version mismatch/i);

    expect(fakeSsh.sftp).toHaveBeenCalledTimes(1);
    expect(fakeSsh.sftpWrapper.fastPut).toHaveBeenCalledWith(
      resources.binaryPath,
      expect.stringMatching(/^\/home\/ade\/\.ade\/bin\/ade\.upload-.*\.tmp$/),
      expect.objectContaining({ fileSize: fs.statSync(resources.binaryPath).size, mode: 0o600 }),
      expect.any(Function),
    );
    expect(fakeSsh.exec).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
    expect(openSshRuntimeTransportMock).not.toHaveBeenCalled();
    expect(initializeMock).not.toHaveBeenCalled();
    expect(registry.update).not.toHaveBeenCalled();
    expect(fakeSsh.end).toHaveBeenCalledTimes(1);
  });

  it("falls back to OpenSSH only when the connected SSH upload fails before writing", async () => {
    const resources = createTempResources();
    cleanupResources = resources.cleanup;
    const fakeSsh = createFakeSsh({ sftpError: new Error("sftp denied"), execError: new Error("channel denied") });
    spawnMock.mockImplementation(() => createFakeSpawnProcess({ error: new Error("pipe broke") }));
    const registry = createRegistry();
    connectSshWithRouteMock.mockResolvedValue({
      client: fakeSsh.ssh,
      route: uploadRoute,
      openSshConfig: {
        host: "resolved-build-host.local",
        port: 2222,
        username: "builder",
        identityFile: "/Users/ade/.ssh/id_ed25519",
        knownHostsPath: "/Users/ade/.ssh/known_hosts.ade",
        hostAliases: ["build-host.local", "resolved-build-host.local"],
      },
    });
    const commands: string[] = [];
    execSshMock.mockImplementation(async (_client: Client, command: string) => {
      commands.push(command);
      const remotePath = resolvedRemotePath(command);
      if (remotePath) return remotePath;
      if (command === "uname -sm") return ok("Linux x86_64\n");
      if (isRemoteRuntimeIdentityCommand(command)) return remoteRuntimeIdentityOk({});
      if (command === "mkdir -p $HOME/.ade/bin && chmod 700 $HOME/.ade/bin") return ok("");
      if (command.match(/^rm -f \$HOME\/\.ade\/bin\/ade\.upload-.* && umask 077 && : > \$HOME\/\.ade\/bin\/ade\.upload-.* && chmod 600 \$HOME\/\.ade\/bin\/ade\.upload-/)) return ok("");
      if (
        command.includes("wc -c < $HOME/.ade/bin/ade.upload-") &&
        !command.includes("shasum") &&
        !command.includes("mv -f")
      ) return ok("0\n");
      if (command.startsWith("rm -f $HOME/.ade/bin/ade.upload-")) return ok("");
      return defaultRemoteBootstrapCommand(command);
    });

    await expect(bootstrapRemoteRuntime(uploadOptions(resources.resourcesPath, registry))).rejects.toThrow(/sftp denied.*SSH stream fallback failed.*channel denied.*OpenSSH fallback failed.*pipe broke/i);

    expect(fakeSsh.sftp).toHaveBeenCalledTimes(1);
    expect(fakeSsh.exec).toHaveBeenCalledWith(
      expect.stringMatching(guardedUploadCommandPattern(String.raw`\$HOME/\.ade/bin/ade\.upload-.*\.tmp`)),
      expect.any(Function),
    );
    expect(spawnMock).toHaveBeenCalledWith(
      "ssh",
      expect.arrayContaining([
        "StrictHostKeyChecking=yes",
        `UserKnownHostsFile=/Users/ade/.ssh/known_hosts.ade`,
        "GlobalKnownHostsFile=/dev/null",
        "-i",
        "/Users/ade/.ssh/id_ed25519",
        "-p",
        "2222",
        "builder@resolved-build-host.local",
        expect.stringMatching(guardedUploadCommandPattern(String.raw`\$HOME/\.ade/bin/ade\.upload-.*\.tmp`)),
      ]),
      expect.objectContaining({ stdio: [expect.any(Number), "ignore", "pipe"] }),
    );
    expect(spawnMock.mock.calls[0]?.[1]).not.toContain(
      "StrictHostKeyChecking=accept-new",
    );
    expect(commands.some((command) => command.startsWith("rm -f $HOME/.ade/bin/ade.upload-"))).toBe(true);
    expect(openSshRuntimeTransportMock).not.toHaveBeenCalled();
    expect(initializeMock).not.toHaveBeenCalled();
    expect(registry.update).not.toHaveBeenCalled();
    expect(fakeSsh.end).toHaveBeenCalledTimes(1);
  });

  it("uses the matching isolated remote home for Alpha channel bootstrap", async () => {
    process.env.ADE_PACKAGE_CHANNEL = "alpha";
    const resources = createTempResources("darwin-arm64", { nativeDeps: true });
    cleanupResources = resources.cleanup;
    const fakeSsh = createFakeSsh();
    const registry = createRegistry();
    connectSshWithRouteMock.mockResolvedValue({
      client: fakeSsh.ssh,
      route: uploadRoute,
    });
    execSshMock.mockImplementation(async (_client: Client, command: string) => {
      const remotePath = resolvedRemotePath(command);
      if (remotePath) return remotePath;
      if (command === "uname -sm") return ok("Darwin arm64\n");
      if (isRemoteRuntimeIdentityCommand(command, ".ade-alpha")) return remoteRuntimeIdentityOk({});
      if (command === "mkdir -p $HOME/.ade-alpha/bin && chmod 700 $HOME/.ade-alpha/bin") return ok("");
      if (command === "mkdir -p $HOME/.ade-alpha/runtime") return ok("");
      if (command.match(/^rm -f \$HOME\/\.ade-alpha\/bin\/ade\.upload-.* && umask 077 && : > \$HOME\/\.ade-alpha\/bin\/ade\.upload-.* && chmod 600 \$HOME\/\.ade-alpha\/bin\/ade\.upload-/)) return ok("");
      if (command.match(/^rm -f \$HOME\/\.ade-alpha\/runtime\/ade-darwin-arm64\.native\.tar\.gz\.upload-.* && umask 077 && : > \$HOME\/\.ade-alpha\/runtime\/ade-darwin-arm64\.native\.tar\.gz\.upload-.* && chmod 600 \$HOME\/\.ade-alpha\/runtime\/ade-darwin-arm64\.native\.tar\.gz\.upload-/)) return ok("");
      if (
        command.includes("wc -c < $HOME/.ade-alpha/bin/ade.upload-") &&
        !command.includes("shasum") &&
        !command.includes("mv -f")
      ) return ok(`${fs.statSync(resources.binaryPath).size}\n`);
      if (
        command.includes("wc -c < $HOME/.ade-alpha/runtime/ade-darwin-arm64.native.tar.gz.upload-") &&
        !command.includes("shasum") &&
        !command.includes("mv -f")
      ) return ok(`${fs.statSync(path.join(resources.resourcesPath, "runtime", "ade-darwin-arm64.native.tar.gz")).size}\n`);
      if (
        command.includes("wc -c < $HOME/.ade-alpha/bin/ade.upload-") &&
        command.includes("mv -f $HOME/.ade-alpha/bin/ade.upload-") &&
        command.includes("printf '%s\\n' '2.0.0' > $HOME/.ade-alpha/bin/ade.version")
      ) return ok("");
      if (isRemoteRuntimeSupportCommand(command)) return remoteRuntimeSupportOk({ nativeDepsReady: true });
      if (command.includes("test -d $HOME/.ade-alpha/runtime/darwin-arm64/node_modules")) return ok("ok\n");
      if (
        command.includes("wc -c < $HOME/.ade-alpha/runtime/ade-darwin-arm64.native.tar.gz.upload-") &&
        command.includes("mv -f $HOME/.ade-alpha/runtime/ade-darwin-arm64.native.tar.gz.upload-") &&
        command.includes("tar -xzf $HOME/.ade-alpha/runtime/ade-darwin-arm64.native.tar.gz")
      ) return ok("");
      if (command === "codesign --force --sign - $HOME/.ade-alpha/bin/ade") return ok("");
      if (command.includes("$HOME/.ade-alpha/bin/ade --version")) return ok("ade 2.0.0\n");
      return defaultRemoteBootstrapCommand(command);
    });

    await bootstrapRemoteRuntime(uploadOptions(resources.resourcesPath, registry));

    const nativeDepsPath = path.join(resources.resourcesPath, "runtime", "ade-darwin-arm64.native.tar.gz");
    expect(fakeSsh.sftp).toHaveBeenCalledTimes(2);
    expect(fakeSsh.sftpWrapper.fastPut).toHaveBeenCalledWith(
      resources.binaryPath,
      expect.stringMatching(/^\/home\/ade\/\.ade-alpha\/bin\/ade\.upload-.*\.tmp$/),
      expect.objectContaining({ fileSize: fs.statSync(resources.binaryPath).size, mode: 0o600 }),
      expect.any(Function),
    );
    expect(fakeSsh.sftpWrapper.fastPut).toHaveBeenCalledWith(
      nativeDepsPath,
      expect.stringMatching(/^\/home\/ade\/\.ade-alpha\/runtime\/ade-darwin-arm64\.native\.tar\.gz\.upload-.*\.tmp$/),
      expect.objectContaining({ fileSize: fs.statSync(nativeDepsPath).size, mode: 0o600 }),
      expect.any(Function),
    );
    expect(fakeSsh.exec).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
    expect(execSshMock).toHaveBeenCalledWith(fakeSsh.ssh, "codesign --force --sign - $HOME/.ade-alpha/bin/ade");
    expect(execSshMock).toHaveBeenCalledWith(
      fakeSsh.ssh,
      expect.stringContaining("tar -xzf $HOME/.ade-alpha/runtime/ade-darwin-arm64.native.tar.gz"),
      { timeoutMs: 10 * 60_000 },
    );
    expect(openSshRuntimeTransportMock).toHaveBeenCalledWith(
      fakeSsh.ssh,
      'ADE_HOME="$HOME/.ade-alpha" PATH="$HOME/.ade-alpha/bin:$HOME/.local/bin:$HOME/.npm-global/bin${PATH:+:$PATH}" ADE_DEFAULT_ROLE="cto" ADE_PACKAGE_CHANNEL="alpha" ADE_DISABLE_RUNTIME_SERVICE_INSTALL=1 NODE_PATH="$HOME/.ade-alpha/runtime/darwin-arm64/node_modules${NODE_PATH:+:$NODE_PATH}" $HOME/.ade-alpha/bin/ade --socket $HOME/.ade-alpha/sock/ade.sock --timeout-ms 7500000 rpc --stdio',
    );
  });

  it("suppresses service installation when compatible RPC falls back to the shared runtime home", async () => {
    process.env.ADE_PACKAGE_CHANNEL = "alpha";
    const resourcesPath = fs.mkdtempSync(path.join(os.tmpdir(), "ade-remote-runtime-empty-"));
    cleanupResources = () => fs.rmSync(resourcesPath, { recursive: true, force: true });
    const fakeSsh = createFakeSsh();
    const registry = createRegistry();
    connectSshWithRouteMock.mockResolvedValue({
      client: fakeSsh.ssh,
      route: uploadRoute,
    });
    execSshMock.mockImplementation(async (_client: Client, command: string) => {
      if (command === "uname -sm") return ok("Linux x86_64\n");
      if (isRemoteRuntimeIdentityCommand(command, ".ade-alpha")) {
        return remoteRuntimeIdentityOk({
          markerVersion: "1.8.0-beta.2",
          sha256: "old-beta-sha",
          executableVersion: "ade 1.8.0-beta.2",
        });
      }
      if (command.includes("test -x $HOME/.ade/bin/ade && $HOME/.ade/bin/ade --version || true")) return ok("ade 1.9.0\n");
      if (command === "test -d $HOME/.ade/runtime/linux-x64/node_modules && echo ok || true") return ok("ok\n");
      return defaultRemoteBootstrapCommand(command);
    });
    initializeMock
      .mockResolvedValueOnce({
        runtimeInfo: { version: "1.8.0-beta.2" },
        capabilities: { actions: { listChanged: true } },
      })
      .mockResolvedValueOnce({
        runtimeInfo: { version: "1.9.0", packageChannel: null, multiProject: true },
        capabilities: capabilities(),
      });

    await bootstrapRemoteRuntime(uploadOptions(resourcesPath, registry));

    expect(openSshRuntimeTransportMock).toHaveBeenNthCalledWith(
      2,
      fakeSsh.ssh,
      'ADE_HOME="$HOME/.ade" PATH="$HOME/.ade/bin:$HOME/.local/bin:$HOME/.npm-global/bin${PATH:+:$PATH}" ADE_DEFAULT_ROLE="cto" ADE_DISABLE_RUNTIME_SERVICE_INSTALL=1 NODE_PATH="$HOME/.ade/runtime/linux-x64/node_modules${NODE_PATH:+:$NODE_PATH}" ade --socket $HOME/.ade/sock/ade.sock --timeout-ms 7500000 rpc --stdio',
    );
  });

  it("falls back from Alpha to Stable, upgrades SSH trust through stdin, and saves paired credentials", async () => {
    process.env.ADE_PACKAGE_CHANNEL = "alpha";
    const resourcesPath = fs.mkdtempSync(path.join(os.tmpdir(), "ade-remote-runtime-empty-"));
    cleanupResources = () => fs.rmSync(resourcesPath, { recursive: true, force: true });
    const fakeSsh = createFakeSsh();
    const registry = createRegistry();
    const pairedStore = {
      save: vi.fn((credentials) => credentials),
    } as unknown as DesktopPairedMachineStore;
    connectSshWithRouteMock.mockResolvedValue({
      client: fakeSsh.ssh,
      route: uploadRoute,
    });
    execSshMock.mockImplementation(async (_client: Client, command: string) => {
      if (command === "uname -sm") return ok("Darwin arm64\n");
      if (isRemoteRuntimeIdentityCommand(command, ".ade-alpha")) {
        return remoteRuntimeIdentityOk({ executableVersion: "ade 1.0.0-beta.1" });
      }
      if (command === "test -x $HOME/.ade/bin/ade && $HOME/.ade/bin/ade --version || true") {
        return ok("ade 1.2.27\n");
      }
      if (command === "test -d $HOME/.ade/runtime/darwin-arm64/node_modules && echo ok || true") return ok("ok\n");
      return defaultRemoteBootstrapCommand(command);
    });
    initializeMock
      .mockRejectedValueOnce(new Error("Remote ADE service connection closed (exit code 1, stderr: beta socket missing)."))
      .mockResolvedValueOnce({
        runtimeInfo: { version: "1.2.27", packageChannel: null, multiProject: true },
        capabilities: capabilities({ handoffStoragePreflight: true }),
      });
    execSshWithInputMock.mockImplementation(async (_client, command: string, input: string) => {
      const request = JSON.parse(input) as { device: { id: string; siteId: string } };
      expect(command).toContain("$HOME/.ade/bin/ade --socket $HOME/.ade/sock/ade.sock --json sync pair-device --json-stdin");
      expect(command).not.toContain(".ade-alpha");
      expect(command).not.toContain("secret");
      expect(request.device).toMatchObject({
        type: "desktop",
        dpopPublicKey: expect.any(String),
      });
      return ok(JSON.stringify({
        version: 1,
        machine: {
          deviceId: "mac-studio-device",
          siteId: "mac-studio-site",
          name: "Arul's Mac Studio",
          platform: "macOS",
          deviceType: "desktop",
        },
        pairing: {
          pairedDeviceId: request.device.id,
          secret: "paired-secret",
        },
        sync: {
          port: 8787,
          addressCandidates: [{ host: "100.75.20.63", kind: "tailscale" }],
        },
        runtime: { name: "Arul's Mac Studio", version: "1.2.27", channel: "stable" },
      }));
    });

    const connected = await bootstrapRemoteRuntime({
      target: uploadTarget,
      registry,
      resourcesPath,
      appVersion: APP_VERSION,
      connect: USER_CONNECT,
      pairedStore,
    });

    expect(execSshWithInputMock).toHaveBeenCalledTimes(1);
    expect((pairedStore.save as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(expect.objectContaining({
      hostIdentity: expect.objectContaining({ deviceId: "mac-studio-device" }),
      secret: "paired-secret",
      dpopPrivateKey: expect.any(String),
      endpoints: expect.arrayContaining(["ws://100.75.20.63:8787/"]),
    }));
    expect(registry.update).toHaveBeenLastCalledWith(uploadTarget.id, expect.objectContaining({
      transport: "paired",
      pairedMachine: { hostIdentity: "mac-studio-device", machineKey: null },
    }));
    expect(connected.result.target).toMatchObject({
      transport: "paired",
      pairedMachine: { hostIdentity: "mac-studio-device" },
    });
    expect(connected.result.compatibilityWarnings).toEqual(expect.arrayContaining([
      "This machine is using another installed DAEX version. Some features may behave differently.",
    ]));
  });
});
