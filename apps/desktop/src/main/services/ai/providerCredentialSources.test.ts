import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const mockState = vi.hoisted(() => ({
  spawn: vi.fn(),
}));

vi.mock("node:child_process", () => ({
  spawn: (...args: unknown[]) => mockState.spawn(...args),
}));
vi.mock("./museAuth", () => ({ inspectMuseCredentials: () => ({ source: null }) }));

import * as codexRpc from "../usage/codexAppServerRpc";
import * as nativeAccounts from "../usage/providerAccountIdentity";
import { claudeUsesApiRouteSync, codexUsesApiRoute } from "./apiBilledRoute";
import { readCliLaunchSignIn } from "../pty/cliSignInGate";
import { codexConfigTomlUsesCustomProvider } from "./codexCustomProviderRoute";
import { codexKeyringAccount, probeCodexKeyringLogin, probeCodexKeyringLoginStatus } from "./codexKeyringAuth";
import { DEFAULT_AUTH } from "./providerAuthResolvers";
import { buildProviderConnections, probeSavedCodexLogin, savedSignInPresent } from "./providerConnectionStatus";
import { PROVIDER_STATUS_DETAILS } from "./providerStatusDetails";
import { claudeKeychainProbeHome } from "../shared/providerConfigHomes";
import { reportProviderRuntimeAuthFailure, reportProviderRuntimeReady, resetProviderRuntimeHealth } from "./providerRuntimeHealth";
import { computerStatus, signInStatusView } from "../../../renderer/components/settings/providers/providerSignInView";
import {
  claudeKeychainServiceName,
  probeClaudeKeychainLogin,
  clearKeptKeychainAnswers,
  readClaudeFileLogin,
  readCodexCredentials,
  savedLoginUsability,
} from "./providerCredentialSources";

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { value, configurable: true });
}

/**
 * A `security` child that writes `stdout` and exits, in Node's order (exit,
 * then close). No pid: the reaper would otherwise signal a real process group.
 */
function fakeSecurityChild(stdout: string, exitCode = 0) {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    kill: () => void;
    pid: number | undefined;
  };
  child.stdout = Object.assign(new EventEmitter(), { resume: vi.fn() });
  child.stderr = Object.assign(new EventEmitter(), { resume: vi.fn() });
  child.kill = vi.fn();
  child.pid = undefined;
  queueMicrotask(() => {
    if (stdout) child.stdout.emit("data", Buffer.from(stdout, "utf8"));
    child.emit("exit", exitCode);
    child.emit("close", exitCode);
  });
  return child;
}

function fakeErrorChild(code: string) {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    kill: () => void;
    pid: number | undefined;
  };
  child.stdout = Object.assign(new EventEmitter(), { resume: vi.fn() });
  child.stderr = Object.assign(new EventEmitter(), { resume: vi.fn() });
  child.kill = vi.fn();
  child.pid = undefined;
  queueMicrotask(() => {
    child.emit("error", Object.assign(new Error(code), { code }));
  });
  return child;
}

const originalPlatform = process.platform;

beforeEach(() => {
  clearKeptKeychainAnswers();
  mockState.spawn.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setPlatform(originalPlatform);
  clearKeptKeychainAnswers();
});

describe("readClaudeFileLogin", () => {
  it("skips macOS Keychain access for background reads", async () => {
    setPlatform("darwin");
    vi.spyOn(fs.promises, "readFile").mockRejectedValue(
      Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
    );

    await expect(readClaudeFileLogin()).resolves.toBeNull();
    expect(mockState.spawn).not.toHaveBeenCalled();
  });
});

describe("claudeKeychainServiceName", () => {
  it("uses the bare service for the machine default and the CLI's suffix for a scoped home", () => {
    expect(claudeKeychainServiceName()).toBe("Claude Code-credentials");
    // Claude Code appends the first 8 hex characters of the SHA-256 of the
    // resolved config directory. Fixed vector so a hash/format change here is a
    // failing test rather than a silently invisible account. The Keychain is
    // macOS's, and the vector is of the POSIX path (Windows resolves it to `C:\tmp\…`).
    if (process.platform !== "win32") {
      expect(claudeKeychainServiceName("/tmp/ade-claude-account"))
        .toBe("Claude Code-credentials-9a35bdb5");
    }
  });

  it("resolves base Claude account to the unscoped Keychain service and secondary/preset homes to scoped services", () => {
    const baseHome = path.join(os.tmpdir(), "default-claude-home");
    const secondaryHome = path.join(os.tmpdir(), "secondary-claude-home");
    const presetHome = path.join(os.tmpdir(), "preset-claude-home");

    expect(claudeKeychainProbeHome({
      instance: { id: "claude", configHome: baseHome },
      env: {},
    })).toBeUndefined();
    expect(claudeKeychainServiceName(claudeKeychainProbeHome({
      instance: { id: "claude", configHome: baseHome },
      env: {},
    }))).toBe("Claude Code-credentials");

    expect(claudeKeychainProbeHome({
      instance: { id: "claude", configHome: baseHome },
      env: { CLAUDE_CONFIG_DIR: presetHome },
    })).toBe(path.resolve(presetHome));

    expect(claudeKeychainProbeHome({
      instance: { id: "claude-2", configHome: secondaryHome },
      env: {},
    })).toBe(secondaryHome);

    expect(claudeKeychainProbeHome({
      presetConfigDir: presetHome,
      instance: { id: "claude", configHome: baseHome },
      env: {},
    })).toBe(presetHome);
  });
});

describe("probeClaudeKeychainLogin", () => {
  it.each([[0, "present"], [44, "absent"], [1, "unreadable"]] as const)(
    "checks only the scoped item's attributes (exit %i)",
    async (exitCode, expected) => {
      setPlatform("darwin");
      const home = path.join(os.tmpdir(), "ade-instance-claude-work");
      mockState.spawn.mockReturnValue(fakeSecurityChild("", exitCode));
      await expect(probeClaudeKeychainLogin(home)).resolves.toBe(expected);
      const args = mockState.spawn.mock.calls[0]?.[1];
      expect(args).toContain(claudeKeychainServiceName(home));
      expect(args).not.toContain("-w");
      expect(args).not.toContain("-g");
    },
  );
});

describe("per-account credential reads", () => {
  /** A file reader that answers per absolute path, and records what was asked. */
  function fileReader(byPath: Record<string, unknown>) {
    const asked: string[] = [];
    const spy = vi.spyOn(fs.promises, "readFile").mockImplementation(async (file) => {
      const key = String(file);
      asked.push(key);
      const body = byPath[key];
      if (body === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return JSON.stringify(body);
    });
    return { asked, spy };
  }

  it("uses a methodless Google file login for connections and successful Antigravity verification", async () => {
    setPlatform("linux");
    vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", "");
    vi.stubEnv("XDG_RUNTIME_DIR", "");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ade-agy-check-"));
    vi.spyOn(os, "homedir").mockReturnValue(home);
    const auth = await import("./antigravityAuth");
    const acp = await import("./acpAuthProbe");
    const { createProviderSignInCheck } = await import("./providerSignInCheck");
    try {
      fs.mkdirSync(auth.antigravityCliDir(), { recursive: true });
      fs.writeFileSync(path.join(auth.antigravityCliDir(), auth.ANTIGRAVITY_TOKEN_FILE), JSON.stringify({ id_token_email: "user@example.test" }));
      const connections = await buildProviderConnections([
        { cli: "antigravity", installed: true, authenticated: true, verified: false, path: "/pinned/agy" },
      ]);
      expect(connections.antigravity?.accountEmail).toBe("user@example.test");
      const probe = vi.spyOn(acp, "probeAcpProviderAuth").mockResolvedValue({ state: "ready", message: null });
      const checker = createProviderSignInCheck({
        projectRoot: home, logger: { info: vi.fn(), warn: vi.fn() }, dropStatusCaches: vi.fn(),
      } as never);
      expect(await checker.verifyProviderSignIn("antigravity")).toMatchObject({ state: "signed-in", account: "user@example.test" });
      expect(probe).toHaveBeenCalledOnce();
      expect(mockState.spawn).not.toHaveBeenCalled();
    } finally {
      auth.invalidateAntigravityAuthCache();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("never touches the Keychain for a scoped background read", async () => {
    setPlatform("darwin");
    const configHome = path.join(os.tmpdir(), "ade-instance-claude-work");
    const { asked } = fileReader({
      [path.join(configHome, ".credentials.json")]: { claudeAiOauth: { accessToken: "work-access" } },
    });
    expect(await readClaudeFileLogin(configHome)).toEqual({ source: "claude-credentials-file" });
    expect(asked).toEqual([path.join(configHome, ".credentials.json")]);
    expect(mockState.spawn).not.toHaveBeenCalled();
  });

  it.each(["", "custom", "isolated"])("checks Claude Keychain attributes in the active login home (%s)", async mode => {
    setPlatform("darwin");
    fileReader({});
    mockState.spawn.mockImplementation(() => fakeSecurityChild(""));

    const home = path.join(os.tmpdir(), "claude-host");
    vi.stubEnv("ADE_HOME", home);
    vi.stubEnv("CLAUDE_CONFIG_DIR", mode ? path.join(home, "custom") : "");
    vi.stubEnv("ADE_RUNTIME_PROFILE", "embedded");
    vi.stubEnv("ADE_EMBEDDED_PROVIDER_LOGINS", mode === "isolated" ? "isolated" : "shared");
    const { claude } = await buildProviderConnections([]);

    expect(claude.sources[0]).toEqual({ kind: "local-credentials", detected: true, source: "macos-keychain" });
    expect(mockState.spawn).toHaveBeenCalledTimes(1);
    expect(mockState.spawn.mock.calls[0]?.[1]).toEqual([
      "find-generic-password", "-a", expect.any(String), "-s",
      claudeKeychainServiceName(mode === "isolated" ? path.join(home, "provider-homes", "claude", "default")
        : mode ? path.join(home, "custom") : undefined),
    ]);
  });

  it("keeps a runtime-rejected Claude login signed out until the runtime accepts it again", async () => {
    fileReader({});
    const status = async () => {
      const { claude } = await buildProviderConnections(
        [{ cli: "claude", installed: true, path: "/bin/claude", authenticated: false, verified: false }],
        { signedInAccountProviders: new Set(["claude"]), brokenDefaultProviders: new Set(["claude"]) },
      );
      const reported = signInStatusView({
        connection: claude, connected: claude.runtimeAvailable, runtimeDetected: claude.runtimeDetected, message: claude.blocker ?? "",
      });
      return computerStatus(reported, { signedIn: 2, broken: 0, hasApiKey: false });
    };
    try {
      reportProviderRuntimeAuthFailure("claude", "Login rejected");
      expect(await status()).toMatchObject({ state: "sign-in", message: "Login rejected" });
      reportProviderRuntimeReady("claude");
      expect(await status()).toMatchObject({ state: "connected", label: "Signed in · 2 accounts" });
    } finally {
      resetProviderRuntimeHealth("claude");
    }
  });

  it("checks Codex sign-in in the selected home without starting the CLI and prefers account files over CODEX_HOME", async () => {
    setPlatform("darwin");
    const keyringHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-marker-"));
    try {
      const probe = vi.spyOn(codexRpc, "runCodexAppServerJsonRpc").mockRejectedValue(new Error("unexpected probe"));
      const env = { CODEX_HOME: keyringHome };
      for (const [store, exitCode, state] of [
        ["auto", 44, "signed-out"], ["keyring", 0, "signed-in"], ["keyring", 2, "unknown"],
      ] as const) {
        fs.writeFileSync(path.join(keyringHome, "config.toml"), `cli_auth_credentials_store = "${store}"`);
        mockState.spawn.mockImplementationOnce(() => fakeSecurityChild("", exitCode));
        await probeCodexKeyringLogin(keyringHome, { fresh: true });
        expect(await savedSignInPresent("codex", env)).toBe(state === "signed-in");
        expect(await readCliLaunchSignIn("codex", env)).toBe(state);
      }
      expect(mockState.spawn).toHaveBeenCalledWith("/usr/bin/security", [
        "find-generic-password", "-s", "Codex Auth", "-a", codexKeyringAccount(keyringHome),
      ], expect.anything());
      expect(mockState.spawn).toHaveBeenCalledTimes(3);
      expect(probe).not.toHaveBeenCalled();
      for (const [platform, stdout, code, expected] of [
        ["linux", "", 1, "absent"], ["linux", "", 0, "absent"], ["linux", "{}", 0, "present"], ["linux", "", 2, "unreadable"],
        ["win32", "0", 0, "absent"], ["win32", "1", 0, "present"], ["win32", "", 1, "unreadable"],
      ] as const) {
        mockState.spawn.mockImplementationOnce(() => fakeSecurityChild(stdout, code));
        expect(await probeCodexKeyringLogin(keyringHome, { platform, fresh: true })).toBe(expected);
      }
    } finally {
      setPlatform(originalPlatform);
      fs.rmSync(keyringHome, { recursive: true, force: true });
    }
    const workHome = path.join(os.tmpdir(), "ade-instance-codex-work");
    const envHome = path.join(os.tmpdir(), "ade-env-codex");
    vi.stubEnv("CODEX_HOME", envHome);
    fileReader({
      [path.join(workHome, "auth.json")]: { tokens: { access_token: "work-token" } },
      [path.join(envHome, "auth.json")]: { tokens: { access_token: "env-token" } },
    });

    await expect(readCodexCredentials(workHome)).resolves.toEqual(
      expect.objectContaining({ accessToken: "work-token" }),
    );
    await expect(readCodexCredentials()).resolves.toEqual(
      expect.objectContaining({ accessToken: "env-token" }),
    );
  });

  it("ignores stale auth.json in strict Codex keyring mode, distinguishes unavailable vs locked keyring, honors custom routes, and ignores ambient env keys", async () => {
    setPlatform("darwin");
    const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-strict-keyring-"));
    try {
      vi.stubEnv("CODEX_HOME", codexHome);
      vi.stubEnv("OPENAI_API_KEY", "");
      vi.stubEnv("CODEX_API_KEY", "");
      fs.writeFileSync(path.join(codexHome, "auth.json"), JSON.stringify({ tokens: { access_token: "stale-token" } }));
      fs.writeFileSync(path.join(codexHome, "config.toml"), 'cli_auth_credentials_store = "keyring"\n');

      let codexExitCode = 44;
      mockState.spawn.mockImplementation((_cmd: unknown, args: unknown) => {
        const list = Array.isArray(args) ? args : [];
        return fakeSecurityChild("", list.includes("Codex Auth") ? codexExitCode : 44);
      });

      // Strict keyring absent must NOT fall back to stale auth.json.
      codexExitCode = 44;
      await expect(probeSavedCodexLogin({ CODEX_HOME: codexHome }, { fresh: true })).resolves.toBe("absent");
      await expect(savedSignInPresent("codex", { CODEX_HOME: codexHome })).resolves.toBe(false);
      await expect(readCliLaunchSignIn("codex", { CODEX_HOME: codexHome })).resolves.toBe("signed-out");
      const absentConn = await buildProviderConnections([]);
      expect(absentConn.codex.authAvailable).toBe(false);
      expect(absentConn.codex.signInState).toBe("signed-out");

      // Strict keyring unreadable must report unknown, not signed-in from stale auth.json.
      codexExitCode = 2;
      await expect(probeSavedCodexLogin({ CODEX_HOME: codexHome }, { fresh: true })).resolves.toBe("unreadable");
      const unreadableConn = await buildProviderConnections([]);
      expect(unreadableConn.codex.authAvailable).toBe(false);
      expect(unreadableConn.codex.signInState).toBe("unknown");

      // Auto mode still falls back to auth.json when keyring has no item.
      fs.writeFileSync(path.join(codexHome, "config.toml"), 'cli_auth_credentials_store = "auto"\n');
      codexExitCode = 44;
      await expect(probeSavedCodexLogin({ CODEX_HOME: codexHome }, { fresh: true })).resolves.toBe("present");

      // In auto mode with absent auth.json, unavailable keyring tool (headless Linux ENOENT):
      // default probe stays "unreadable" (so destructive callers never assume absence), while
      // passive status checks ({ treatUnavailableAsAbsent: true }, cliSignInGate, buildProviderConnections)
      // resolve to absent/signed-out. A locked/failed keyring stays unreadable/unknown for all callers.
      fs.unlinkSync(path.join(codexHome, "auth.json"));
      setPlatform("linux");
      mockState.spawn.mockImplementation(() => fakeErrorChild("ENOENT"));
      await expect(probeCodexKeyringLoginStatus(codexHome, { platform: "linux", fresh: true })).resolves.toBe("unavailable");
      await expect(probeSavedCodexLogin({ CODEX_HOME: codexHome }, { fresh: true })).resolves.toBe("unreadable");
      await expect(probeSavedCodexLogin({ CODEX_HOME: codexHome }, { fresh: true, treatUnavailableAsAbsent: true })).resolves.toBe("absent");
      await expect(readCliLaunchSignIn("codex", { CODEX_HOME: codexHome })).resolves.toBe("signed-out");
      const unavailableAutoConn = await buildProviderConnections([]);
      expect(unavailableAutoConn.codex.authAvailable).toBe(false);
      expect(unavailableAutoConn.codex.signInState).toBe("signed-out");

      mockState.spawn.mockImplementation(() => fakeSecurityChild("", 2));
      await expect(probeSavedCodexLogin({ CODEX_HOME: codexHome }, { fresh: true })).resolves.toBe("unreadable");
      await expect(probeSavedCodexLogin({ CODEX_HOME: codexHome }, { fresh: true, treatUnavailableAsAbsent: true })).resolves.toBe("unreadable");
      const lockedAutoConn = await buildProviderConnections([]);
      expect(lockedAutoConn.codex.authAvailable).toBe(false);
      expect(lockedAutoConn.codex.signInState).toBe("unknown");

      // Custom/local config.toml provider routes satisfy CLI sign-in gate and provider connections
      // without OpenAI auth, even when `codex login status` reports verified unauthenticated.
      setPlatform("darwin");
      mockState.spawn.mockImplementation(() => fakeSecurityChild("", 44));
      fs.writeFileSync(path.join(codexHome, "config.toml"), 'model_provider = "ollama"\n');
      await expect(readCliLaunchSignIn("codex", { CODEX_HOME: codexHome })).resolves.toBe("signed-in");
      const ollamaConn = await buildProviderConnections([
        { cli: "codex", installed: true, path: "/bin/codex", authenticated: false, verified: true },
      ]);
      expect(ollamaConn.codex.authAvailable).toBe(true);
      expect(ollamaConn.codex.runtimeAvailable).toBe(true);
      expect(ollamaConn.codex.blocker).toBeNull();
      expect(ollamaConn.codex.signInState).toBe("signed-in");

      fs.writeFileSync(
        path.join(codexHome, "config.toml"),
        'model_provider = "work"\n[model_providers.work]\nbase_url = "https://gateway.example.org/v1"\n',
      );
      await expect(readCliLaunchSignIn("codex", { CODEX_HOME: codexHome })).resolves.toBe("signed-in");

      // A custom provider that declares env_key requires that env var to be set even when base_url is non-OpenAI.
      const envKeyToml = 'model_provider = "work"\n[model_providers.work]\nbase_url = "https://gateway.example.org/v1"\nenv_key = "MY_GATEWAY_KEY"\n';
      expect(codexConfigTomlUsesCustomProvider(envKeyToml, {})).toBe(false);
      expect(codexConfigTomlUsesCustomProvider(envKeyToml, { MY_GATEWAY_KEY: "   " })).toBe(false);
      expect(codexConfigTomlUsesCustomProvider(envKeyToml, { MY_GATEWAY_KEY: "gw-secret" })).toBe(true);

      // Ambient OPENAI_API_KEY / CODEX_API_KEY do NOT mark Codex app-server signed in.
      fs.unlinkSync(path.join(codexHome, "config.toml"));
      vi.stubEnv("OPENAI_API_KEY", "sk-openai-ambient");
      vi.stubEnv("CODEX_API_KEY", "sk-codex-ambient");
      const ambientConn = await buildProviderConnections([]);
      expect(ambientConn.codex.authAvailable).toBe(false);
      expect(ambientConn.codex.signInState).toBe("signed-out");
    } finally {
      setPlatform(originalPlatform);
      fs.rmSync(codexHome, { recursive: true, force: true });
    }
  });

  it("aligns DEFAULT_AUTH.codex with strict keyring, auto mode, custom routes, and ignoring ambient env keys", async () => {
    const makeCtx = (codexHome: string, env: NodeJS.ProcessEnv = {}, platform: NodeJS.Platform = "darwin") => ({
      env: { CODEX_HOME: codexHome, ...env },
      platform,
      arch: "arm64" as const,
      now: () => Date.now(),
      fs: { statSync: fs.statSync, existsSync: fs.existsSync },
      spawn: mockState.spawn as never,
      terminateTree: vi.fn(),
      findOnPath: () => null,
      readTextFile: (target: string) => {
        try { return fs.readFileSync(target, "utf8"); } catch { return null; }
      },
    });
    const notInstalled = { installed: false, binaryPath: null, version: null, detail: null };

    const home1 = fs.mkdtempSync(path.join(os.tmpdir(), "codex-auth-resolver-1-"));
    const home2 = fs.mkdtempSync(path.join(os.tmpdir(), "codex-auth-resolver-2-"));
    const home3 = fs.mkdtempSync(path.join(os.tmpdir(), "codex-auth-resolver-3-"));
    try {
      // Strict keyring ignores stale auth.json when keyring is absent, returns oauth when present,
      // and returns credentialsUnreadable when locked.
      fs.writeFileSync(path.join(home1, "auth.json"), JSON.stringify({ tokens: { access_token: "stale" } }));
      fs.writeFileSync(path.join(home1, "config.toml"), 'cli_auth_credentials_store = "keyring"\n');
      mockState.spawn.mockImplementation(() => fakeSecurityChild("", 44));
      await expect(DEFAULT_AUTH.codex(makeCtx(home1), notInstalled)).resolves.toEqual({
        authenticated: false,
        authMethod: null,
      });

      mockState.spawn.mockImplementation(() => fakeSecurityChild("", 0));
      await probeCodexKeyringLoginStatus(home1, { platform: "darwin", fresh: true });
      await expect(DEFAULT_AUTH.codex(makeCtx(home1), notInstalled)).resolves.toEqual({
        authenticated: true,
        authMethod: "oauth",
      });

      mockState.spawn.mockImplementation(() => fakeSecurityChild("", 2));
      await probeCodexKeyringLoginStatus(home1, { platform: "darwin", fresh: true });
      await expect(DEFAULT_AUTH.codex(makeCtx(home1), notInstalled)).resolves.toEqual({
        authenticated: false,
        authMethod: null,
        detail: PROVIDER_STATUS_DETAILS.credentialsUnreadable,
      });

      // Auto mode falls back to auth.json when keyring is absent; ignores ambient env keys when both are absent.
      fs.writeFileSync(path.join(home2, "config.toml"), 'cli_auth_credentials_store = "auto"\n');
      fs.writeFileSync(path.join(home2, "auth.json"), JSON.stringify({ tokens: { access_token: "file-tok" } }));
      mockState.spawn.mockImplementation(() => fakeSecurityChild("", 44));
      await expect(DEFAULT_AUTH.codex(makeCtx(home2), notInstalled)).resolves.toEqual({
        authenticated: true,
        authMethod: "oauth",
      });

      fs.unlinkSync(path.join(home2, "auth.json"));
      await expect(DEFAULT_AUTH.codex(
        makeCtx(home2, { OPENAI_API_KEY: "sk-ambient", CODEX_API_KEY: "sk-codex" }),
        notInstalled,
      )).resolves.toEqual({
        authenticated: false,
        authMethod: null,
      });

      // Custom config.toml route authenticates as api-key without auth.json or keyring.
      fs.writeFileSync(path.join(home3, "config.toml"), 'model_provider = "ollama"\n');
      await expect(DEFAULT_AUTH.codex(makeCtx(home3), notInstalled)).resolves.toEqual({
        authenticated: true,
        authMethod: "api-key",
      });

      // With CODEX_HOME unset and context.env.HOME differing from process.env.HOME,
      // DEFAULT_AUTH.codex reads auth.json from the context-resolved home rather than process.env.CODEX_HOME.
      const altUserHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-alt-home-"));
      try {
        vi.stubEnv("CODEX_HOME", home1); // has stale auth.json, must not leak into altUserHome
        const altCodexDir = path.join(altUserHome, ".codex");
        fs.mkdirSync(altCodexDir, { recursive: true });
        const altCtx = {
          env: { HOME: altUserHome },
          platform: "darwin" as const,
          arch: "arm64" as const,
          now: () => Date.now(),
          fs: { statSync: fs.statSync, existsSync: fs.existsSync },
          spawn: mockState.spawn as never,
          terminateTree: vi.fn(),
          findOnPath: () => null,
          readTextFile: (target: string) => {
            try { return fs.readFileSync(target, "utf8"); } catch { return null; }
          },
        };
        await expect(DEFAULT_AUTH.codex(altCtx, notInstalled)).resolves.toEqual({
          authenticated: false,
          authMethod: null,
        });
        fs.writeFileSync(path.join(altCodexDir, "auth.json"), JSON.stringify({ tokens: { access_token: "alt-tok" } }));
        await expect(DEFAULT_AUTH.codex(altCtx, notInstalled)).resolves.toEqual({
          authenticated: true,
          authMethod: "oauth",
        });
      } finally {
        fs.rmSync(altUserHome, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(home1, { recursive: true, force: true });
      fs.rmSync(home2, { recursive: true, force: true });
      fs.rmSync(home3, { recursive: true, force: true });
    }
  });
});

describe("savedLoginUsability", () => {
  // 2026-12-01T12:00:00Z
  const now = Date.UTC(2026, 11, 1, 12);
  it.each([
    ["an access token with no expiry", "usable", { accessToken: "a" }],
    ["an access token that expires later (epoch ms)", "usable", { accessToken: "a", expiresAt: now + 60_000 }],
    ["an expired access token a refresh token renews", "usable", { accessToken: "a", refreshToken: "r", expiresAt: now - 60_000 }],
    ["a refresh token alone", "usable", { refreshToken: "r" }],
    ["an expiry that cannot be read", "usable", { accessToken: "a", expiresAt: "soon" }],
    // A copy written without its refresh token, past its expiry (Pi's xAI copy, 2026-11-10).
    ["an expired access-only login (epoch ms)", "expired", { accessToken: "a", expiresAt: Date.UTC(2026, 10, 10) }],
    ["an expired access-only login (epoch seconds)", "expired", { accessToken: "a", expiresAt: Math.floor((now - 60_000) / 1000) }],
    ["an expired access-only login (ISO date)", "expired", { accessToken: "a", expiresAt: "2026-11-30T21:08:25Z" }],
    ["an expired login with a blank refresh token", "expired", { accessToken: "a", refreshToken: " ", expiresAt: now - 1 }],
    ["no token at all", "empty", { expiresAt: now + 60_000 }],
    ["blank tokens", "empty", { accessToken: "", refreshToken: "" }],
  ])("reads %s as %s", (_label, expected, login) => {
    expect(savedLoginUsability(login, now)).toBe(expected);
  });
});

// DAEX Cloud runs a plan only in a CLI session, so this decides whether a chat there bills a key or a plan.
describe("API-billed routes", () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "api-route-")); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  it("reads a Claude settings-file route, and counts OAuth and bad settings as a plan", () => {
    const config = path.join(root, ".claude");
    fs.mkdirSync(config);
    const settings = (body: unknown) => fs.writeFileSync(path.join(config, "settings.json"), typeof body === "string" ? body : JSON.stringify(body));
    // Keep the user's own Claude config out of the check.
    const uses = (env: NodeJS.ProcessEnv = {}) => claudeUsesApiRouteSync({ CLAUDE_CONFIG_DIR: path.join(root, "no-user-config"), ...env }, root);

    expect(uses()).toBe(false);
    for (const env of [
      { ANTHROPIC_API_KEY: "sk-ant-api-settings" }, { ANTHROPIC_AUTH_TOKEN: "sk-ant-api-settings" },
      { ANTHROPIC_BASE_URL: "https://gateway.example.org" }, { CLAUDE_CODE_USE_BEDROCK: "1" }, { CLAUDE_CODE_USE_VERTEX: "true" },
    ] as NodeJS.ProcessEnv[]) {
      expect(uses(env)).toBe(true);
      settings({ env });
      expect(uses()).toBe(true);
      settings({});
    }
    expect(uses({ ANTHROPIC_AUTH_TOKEN: "sk-ant-oat01-example" })).toBe(false);

    settings({ env: { ANTHROPIC_API_KEY: "sk-ant-api-settings" } });
    expect(uses({ CLAUDE_CODE_OAUTH_TOKEN: "subscription" })).toBe(false);
    // An explicit empty value in settings clears an ambient key, leaving the login.
    settings({ env: { ANTHROPIC_API_KEY: "" } });
    expect(uses({ ANTHROPIC_API_KEY: "sk-ambient" })).toBe(false);
    for (const body of ['{ "env": { "ANTHROPIC_API_KEY": "sk-broken"', { env: { CLAUDE_CODE_USE_BEDROCK: "0" } }, { env: { ANTHROPIC_BASE_URL: "file:///tmp/gateway" } }]) {
      settings(body);
      expect(uses()).toBe(false);
    }
    settings({ apiKeyHelper: "get-work-key" });
    expect(uses()).toBe(true);
  });

  it("reads the Codex login and config, and trusts an ambient key only when no login is saved", async () => {
    const auth = (body: unknown) => fs.writeFileSync(path.join(root, "auth.json"), JSON.stringify(body));
    const config = (body: string) => fs.writeFileSync(path.join(root, "config.toml"), body);
    const uses = (env: NodeJS.ProcessEnv = {}) => codexUsesApiRoute({ CODEX_HOME: root, ...env });
    const ambient = { OPENAI_API_KEY: "sk-inherited" };
    const tokens = { access_token: "oauth-token" };

    expect(await uses()).toBe(false);
    expect(await uses(ambient)).toBe(true);
    expect(await uses({ OPENAI_BASE_URL: "https://openrouter.ai/api/v1" })).toBe(true);
    expect(await uses({ OPENAI_BASE_URL: "https://chatgpt.com/backend-api/codex" })).toBe(false);
    auth({ OPENAI_API_KEY: "sk-key" });
    expect(await uses()).toBe(true);
    auth({ auth_mode: "chatgpt", tokens, OPENAI_API_KEY: "sk-key" });
    expect(await uses(ambient)).toBe(false);

    const custom = 'base_url = "https://gateway.example.org/v1"';
    config("[model_providers.unused]\n" + custom);
    expect(await uses()).toBe(false);
    config('model_provider = "work"\n[model_providers.work]\nrequires_openai_auth = true\n' + custom);
    expect(await uses()).toBe(false);
    config('model_provider = "work"\n[model_providers.work]\n' + custom);
    expect(await uses()).toBe(true);

    config('cli_auth_credentials_store = "keyring"');
    const probe = vi.spyOn(nativeAccounts, "readNativeCodexAccount");
    try {
      probe.mockResolvedValue({ type: "chatgpt" });
      expect(await uses(ambient)).toBe(false);
      probe.mockRejectedValue(new Error("locked"));
      expect(await uses(ambient)).toBe(false);
      probe.mockResolvedValue(null);
      expect(await uses(ambient)).toBe(true);
      probe.mockResolvedValue({ type: "apiKey" });
      expect(await uses()).toBe(true);
    } finally {
      probe.mockRestore();
    }
  });
});
