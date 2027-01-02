import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentCliLoginRunner, grokLoginNeedsDeviceAuth, type AgentCliLoginPty } from "./agentCliLoginRunner";
import { grokFallbackVersion, withGrokFallbackKey } from "./grokKeyFallback";
import { savedCliSignInPresent } from "./authDetector";
import { collectAcpProviderDiagnostics } from "./acpProviderDiagnostics";
import { grokDialect } from "../chat/acpHost/acpDialects/grok";
import { selectDemandedAgentTools } from "../tools/agentToolDemand";
import * as apiKeyStore from "./apiKeyStore";
import * as providerMachineSettings from "./providerMachineSettings";
import * as cliExecutableResolver from "./cliExecutableResolver";

const tempDirs: string[] = [];
const originalPlatform = process.platform;

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function setProcessPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
}

afterEach(() => {
  setProcessPlatform(originalPlatform);
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createFakePty() {
  let dataListener: ((chunk: string) => void) | null = null;
  let exitListener: ((event: { exitCode: number }) => void) | null = null;
  const written: string[] = [];
  const pty: AgentCliLoginPty = {
    pid: 4242,
    started: Promise.resolve(),
    write: (data) => { written.push(data); },
    kill: () => {},
    onData: (listener) => {
      dataListener = listener;
      return { dispose: () => { dataListener = null; } };
    },
    onExit: (listener) => {
      exitListener = listener;
      return { dispose: () => { exitListener = null; } };
    },
  };
  return {
    pty,
    written,
    emitData: (chunk: string) => dataListener?.(chunk),
    emitExit: (exitCode: number) => exitListener?.({ exitCode }),
  };
}

describe("Grok Build cross-platform OS and billing contracts", () => {
  it("selects device-auth via injected platform on headless Linux and Windows SSH while respecting POSIX case sensitivity", () => {
    expect(grokLoginNeedsDeviceAuth({}, false, "linux")).toBe(true);
    expect(grokLoginNeedsDeviceAuth({ DISPLAY: ":0" }, false, "linux")).toBe(false);
    expect(grokLoginNeedsDeviceAuth({ WAYLAND_DISPLAY: "wayland-0" }, false, "linux")).toBe(false);
    expect(grokLoginNeedsDeviceAuth({ ssh_connection: "10.0.0.1 1234 10.0.0.2 22" }, false, "win32")).toBe(true);
    expect(grokLoginNeedsDeviceAuth({ DISPLAY: ":0", ssh_connection: "10.0.0.1" }, false, "linux")).toBe(false);
  });

  it("handles ConPTY multi-space/newline Grok chooser, headless Linux SSO refusal, and Windows Path prepending", async () => {
    vi.useFakeTimers();
    const spawns: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
    const ptys: Array<ReturnType<typeof createFakePty>> = [];

    const makeRunner = (platform: NodeJS.Platform, baseEnv: NodeJS.ProcessEnv) =>
      createAgentCliLoginRunner({
        platform,
        resolveCli: (provider) => ({
          kind: "ready",
          cli: {
            provider,
            command: platform === "win32" ? "C:\\tools\\bin\\cli.exe" : "/opt/tools/bin/cli",
            leadingArgs: [],
            env: {},
          },
        }),
        baseEnv: () => ({ ...baseEnv }),
        spawnPty: (command, args, env) => {
          spawns.push({ command, args, env });
          const fake = createFakePty();
          ptys.push(fake);
          return fake.pty;
        },
        stopPty: () => {},
        readSavedLogin: async () => ({ signedIn: false, fingerprint: "none" }),
        onSignedIn: () => {},
      });

    // 1. Windows ConPTY chooser spacing triggers Enter (\r)
    const winRunner = makeRunner("win32", { Path: "C:\\Windows\\System32" });
    const winLogin = await winRunner.start({ provider: "grok" });
    expect(winLogin.opensBrowser).toBe(true);
    expect(spawns[0]!.args).toEqual(["login", "--oauth"]);
    ptys[0]!.emitData("Choose  a sign-in method\nSign in  with Grok Build\nContinue\nEnter\n");
    vi.advanceTimersByTime(350);
    expect(ptys[0]!.written).toEqual(["\r"]);
    winRunner.disposeAll();

    // 2. Devin on win32 prepends CLI folder into existing Path key without creating duplicate PATH
    const devinRunner = makeRunner("win32", { Path: "C:\\Windows\\System32" });
    await devinRunner.start({ provider: "devin" });
    const devinEnv = spawns[1]!.env;
    expect(Object.keys(devinEnv).filter((k) => k.toLowerCase() === "path")).toEqual(["Path"]);
    expect(devinEnv.Path).toBe(`${path.dirname("C:\\tools\\bin\\cli.exe")};C:\\Windows\\System32`);
    devinRunner.disposeAll();

    // 3. Headless Linux selects --device-auth and surfaces SSO device-code refusal
    const linuxRunner = makeRunner("linux", {});
    const linuxLogin = await linuxRunner.start({ provider: "grok" });
    expect(linuxLogin.opensBrowser).toBe(false);
    expect(spawns[2]!.args).toEqual(["login", "--device-auth"]);
    ptys[2]!.emitData("Device-code login isn't available for your SSO provider.\n");
    expect(linuxRunner.status(linuxLogin.loginId)).toMatchObject({
      state: "failed",
      message: "Device-code login isn't available for your SSO provider.",
    });
    linuxRunner.disposeAll();
  });

  it("enforces Windows case-insensitive env isolation and avoids duplicate XAI_API_KEY in Grok fallback", async () => {
    const emptyHome = makeTempDir("grok-fallback-home-");
    vi.spyOn(apiKeyStore, "getApiCredentialSummary").mockReturnValue({
      provider: "xai",
      credentialId: "default",
      label: "xAI",
      source: "store",
      createdAt: "",
      updatedAt: "",
      keyVersion: "v1",
      useWhenSignedOut: true,
    });
    vi.spyOn(apiKeyStore, "getApiCredentialKey").mockReturnValue("stored-xai-key");

    // Non-empty lowercase xai_api_key / endpoint override blocks fallback on win32, not linux.
    expect(grokFallbackVersion({ xai_api_key: "ambient" }, "win32")).toBeUndefined();
    expect(grokFallbackVersion({ grok_xai_api_base_url: "https://proxy.test" }, "win32")).toBeUndefined();
    expect(grokFallbackVersion({ xai_api_key: "ambient" }, "linux")).toBe("v1");

    // Empty lowercase xai_api_key on win32 is replaced without leaving duplicate case-colliding keys.
    setProcessPlatform("win32");
    const env = await withGrokFallbackKey({ grok_home: emptyHome, xai_api_key: "" }, "win32");
    expect(env.XAI_API_KEY).toBe("stored-xai-key");
    expect(Object.keys(env).filter((k) => k.toUpperCase() === "XAI_API_KEY")).toEqual(["XAI_API_KEY"]);
  });

  it("deduplicates managed Grok ACP env keys on win32 while preserving POSIX semantics on linux", () => {
    vi.spyOn(providerMachineSettings, "providerMakesImages").mockReturnValue(false);
    setProcessPlatform("win32");
    const winPlan = grokDialect.buildSpawnPlan({
      binaryPath: "C:\\tools\\grok.exe",
      cwd: "C:\\repo",
      configHome: "C:\\users\\dev\\.grok",
      baseEnv: {
        grok_home: "C:\\old-home",
        grok_config: JSON.stringify({ custom: { enabled: true } }),
        cursor_api_key: "leaked-cloud-key",
        GROK_BUILD_API_KEY: "leaked-build-key",
      },
    });
    expect(winPlan.env.GROK_HOME).toBe("C:\\users\\dev\\.grok");
    expect(Object.keys(winPlan.env).filter((k) => k.toUpperCase() === "GROK_HOME")).toEqual(["GROK_HOME"]);
    expect(Object.keys(winPlan.env).filter((k) => k.toUpperCase() === "GROK_CONFIG")).toEqual(["GROK_CONFIG"]);
    expect(JSON.parse(winPlan.env.GROK_CONFIG!)).toMatchObject({ custom: { enabled: true } });
    expect(winPlan.env.cursor_api_key).toBeUndefined();
    expect(winPlan.env.GROK_BUILD_API_KEY).toBeUndefined();

    setProcessPlatform("linux");
    const linuxPlan = grokDialect.buildSpawnPlan({
      binaryPath: "/tools/grok",
      cwd: "/repo",
      configHome: "/home/dev/.grok",
      baseEnv: { grok_home: "/other", GROK_CONFIG: JSON.stringify({ custom: { ok: 1 } }) },
    });
    expect(linuxPlan.env.GROK_HOME).toBe("/home/dev/.grok");
    expect(linuxPlan.env.grok_home).toBe("/other");
  });

  it("isolates Grok diagnostics without injecting saved xAI credentials and recognizes Grok sign-in env vars in tool demand", async () => {
    const grokHome = makeTempDir("grok-diag-home-");
    const getKeySpy = vi.spyOn(apiKeyStore, "getApiCredentialKey").mockReturnValue("never-inject-me");
    vi.spyOn(apiKeyStore, "getApiCredentialSummary").mockReturnValue({
      provider: "xai",
      credentialId: "default",
      label: "xAI",
      source: "store",
      createdAt: "",
      updatedAt: "",
      keyVersion: "v1",
      useWhenSignedOut: true,
    });
    setProcessPlatform("win32");
    const seenEnvs: NodeJS.ProcessEnv[] = [];
    const run = vi.fn(async (_cmd: string, _args: string[], options?: { env?: NodeJS.ProcessEnv }) => {
      seenEnvs.push({ ...(options?.env ?? {}) });
      return { status: 0, stdout: "grok 2.0.31\n", stderr: "", error: null, notFound: false, timedOut: false };
    });

    await collectAcpProviderDiagnostics({
      provider: "grok",
      cwd: grokHome,
      runDoctor: true,
      env: {
        GROK_EXECUTABLE: "C:\\tools\\grok.exe",
        grok_home: grokHome,
        GROK_BUILD_API_KEY: "leaked-cloud-key",
        cursor_api_key: "leaked-cursor-key",
      },
      run: run as never,
    });

    expect(run).toHaveBeenCalledTimes(2);
    for (const spawnEnv of seenEnvs) {
      expect(spawnEnv.GROK_HOME).toBe(path.resolve(grokHome));
      expect(Object.keys(spawnEnv).filter((k) => k.toUpperCase() === "GROK_HOME")).toEqual(["GROK_HOME"]);
      expect(spawnEnv.GROK_BUILD_API_KEY).toBeUndefined();
      expect(spawnEnv.cursor_api_key).toBeUndefined();
      expect(spawnEnv.XAI_API_KEY).toBeUndefined();
    }
    expect(getKeySpy).not.toHaveBeenCalled();

    // Demand detection: new unified sign-in env vars trigger prefetch; case-insensitive on win32 only.
    const emptyHome = makeTempDir("grok-demand-home-");
    vi.spyOn(cliExecutableResolver, "resolveExecutableFromKnownLocations").mockReturnValue(null);
    const isolatedEnv = { PATH: "", HOME: emptyHome, USERPROFILE: emptyHome, ADE_TOOLS_ROOT: emptyHome };
    const winDemand = selectDemandedAgentTools(["grok"], {
      homeDir: emptyHome,
      platform: "win32",
      env: { ...isolatedEnv, grok_code_xai_api_key: "key" },
    });
    expect(winDemand.fetch).toEqual(["grok"]);

    const linuxLowerDemand = selectDemandedAgentTools(["grok"], {
      homeDir: emptyHome,
      platform: "linux",
      env: { ...isolatedEnv, grok_code_xai_api_key: "key" },
    });
    expect(linuxLowerDemand.fetch).toEqual([]);

    const linuxUpperDemand = selectDemandedAgentTools(["grok"], {
      homeDir: emptyHome,
      platform: "linux",
      env: { ...isolatedEnv, GROK_AUTH: "token" },
    });
    expect(linuxUpperDemand.fetch).toEqual(["grok"]);
  });

  it("detects Grok auth env vars case-insensitively on win32 while preserving POSIX case sensitivity and Cloud key isolation", async () => {
    const emptyHome = makeTempDir("grok-auth-detect-home-");
    vi.spyOn(apiKeyStore, "getApiCredentialSummary").mockReturnValue(null);
    const savedEnv = new Map<string, string | undefined>();
    const keysToClear = [
      "GROK_HOME", "grok_home",
      "XAI_API_KEY", "xai_api_key",
      "GROK_CODE_XAI_API_KEY", "grok_code_xai_api_key",
      "GROK_AUTH", "grok_auth",
      "CURSOR_AUTH_TOKEN", "cursor_auth_token",
      "DAEX_CLOUD_INSTANCE_ID", "ADE_CLOUD_INSTANCE_ID", "ADE_HOST_INSTANCE_ID",
    ];
    for (const key of keysToClear) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }
    process.env.GROK_HOME = emptyHome;
    try {
      // Windows: lowercase env keys count locally, but Cloud ignores xai_api_key / grok_code_xai_api_key.
      setProcessPlatform("win32");
      expect(await savedCliSignInPresent("grok")).toBe(false);

      process.env.xai_api_key = "win-xai-key";
      expect(await savedCliSignInPresent("grok")).toBe(true);

      process.env.DAEX_CLOUD_INSTANCE_ID = "cloudbox02";
      expect(await savedCliSignInPresent("grok")).toBe(false);

      process.env.grok_auth = "win-grok-auth";
      expect(await savedCliSignInPresent("grok")).toBe(true);

      // POSIX: lowercase env keys are not matched; uppercase keys still match.
      delete process.env.DAEX_CLOUD_INSTANCE_ID;
      setProcessPlatform("linux");
      expect(await savedCliSignInPresent("grok")).toBe(false);

      process.env.GROK_AUTH = "posix-grok-auth";
      expect(await savedCliSignInPresent("grok")).toBe(true);
    } finally {
      for (const [key, value] of savedEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
