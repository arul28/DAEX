import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as auth from "./antigravityAuth";
import { initApiKeyStore, listApiCredentials } from "./apiKeyStore";
import {
  cancelAntigravitySignIn, completeAntigravitySignIn, disposeAntigravitySignIn,
  getAntigravitySignInState, isAntigravitySignInActive, startAntigravitySignIn, startOrJoinAntigravityPasteSignIn,
} from "./antigravitySignIn";

// No CLI, browser, account vault or keyring access.
const fake = vi.hoisted(() => ({
  spawn: vi.fn(), kill: vi.fn(() => ({ unref() {} })), probe: vi.fn(), changed: vi.fn(),
}));
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(), spawn: fake.spawn,
}));
vi.mock("../shared/utils", async importOriginal => ({
  ...await importOriginal<typeof import("../shared/utils")>(), terminateChildProcessTree: fake.kill,
}));
vi.mock("./pinnedProviderTools", () => ({
  requirePinnedProviderExecutable: async () => ({ path: "/fixture/agy", args: ["wrapper"] }),
}));
vi.mock("../chat/acpHost/acpConnection", () => ({
  AcpRpcError: class extends Error {},
  createAcpConnection: () => ({ onExit() {}, dispose() {}, async request() {} }),
  initializeAcpConnection: async () => ({ agentCapabilities: {} }),
}));
vi.mock("../chat/acpHost/acpProbeSession", () => ({ openAcpProbeSession: fake.probe }));
vi.mock("./providerLoginChanged", () => ({ noteProviderLoginChanged: fake.changed }));

const link = "https://accounts.google.com/o/oauth2/v2/auth?state=test&response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback";
const childProcess = () => Object.assign(new EventEmitter(), {
  stdin: Object.assign(new EventEmitter(), { write: vi.fn() }),
  stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode: null, signalCode: null,
});

describe("Antigravity sign-in", () => {
  let child: ReturnType<typeof childProcess>;
  let home: string;
  let settings: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "ade-agy-login-"));
    vi.spyOn(os, "homedir").mockReturnValue(home);
    vi.spyOn(os, "tmpdir").mockReturnValue(home);
    vi.spyOn(auth, "probeAntigravityKeyringStatus").mockResolvedValue("absent");
    vi.spyOn(auth, "inspectAntigravityCredentials").mockResolvedValue({ method: null, effectiveMethod: null, authenticated: false, verified: false, authUnknown: true });
    fs.mkdirSync(auth.antigravityCliDir(), { recursive: true });
    settings = path.join(auth.antigravityCliDir(), "settings.json");
    child = childProcess();
    fake.spawn.mockReturnValue(child);
    vi.stubEnv("BROWSER", "custom-browser");
    vi.stubEnv("DISPLAY", ":1");
    vi.stubEnv("WAYLAND_DISPLAY", "wayland-0");
    vi.stubEnv("GEMINI_API_KEY", "test-key");
    vi.stubEnv("ANTIGRAVITY_HARNESS_PATH", "old-harness");
  });
  afterEach(() => {
    disposeAntigravitySignIn();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  async function start(transport: "browser-loopback" | "paste", timeoutMs?: number) {
    const state = await startAntigravitySignIn({ method: "oauth-personal", transport, timeoutMs });
    await vi.waitFor(() => expect(fake.spawn).toHaveBeenCalledOnce());
    return { flowId: state.flowId!, args: fake.spawn.mock.calls[0]![1], env: fake.spawn.mock.calls[0]![2].env as NodeJS.ProcessEnv };
  }

  it("reports a locked key store as unknown, retries on unlock, and keeps Google labels off key logins", async () => {
    vi.mocked(auth.inspectAntigravityCredentials).mockRestore();
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("ADE_API_KEY_STORE_DISABLE_KEYCHAIN", "1");
    vi.stubEnv("ADE_HOME", home);
    let locked = true;
    const getSync = vi.fn((key: string) => {
      if (locked && key.includes("antigravity-gemini")) throw new Error("locked");
      return null;
    });
    initApiKeyStore(home, { credentialStore: {
      getSync, setSync() {}, deleteSync() {},
      async get(key) { return getSync(key); }, async set() {}, async delete() {},
    } });
    fs.writeFileSync(path.join(auth.antigravityCliDir(), auth.ANTIGRAVITY_TOKEN_FILE), JSON.stringify({ id_token_email: "old@example.test" }));
    const writeMethod = (type: string) => {
      fs.writeFileSync(settings, JSON.stringify({ auth: { type } }));
      fs.utimesSync(settings, 100, 100);
    };
    writeMethod("oauth-personal");
    expect(await getAntigravitySignInState()).toMatchObject({ signedIn: true, accountEmail: "old@example.test", accountEmailPending: false });
    writeMethod("gemini-api-key");
    expect(await auth.inspectAntigravityCredentials({}, { cachedKeysOnly: true })).toMatchObject({ authUnknown: true });
    expect(getSync).not.toHaveBeenCalled();
    expect(await getAntigravitySignInState()).toMatchObject({
      signedIn: false, authUnknown: true, effectiveMethod: "gemini-api-key", accountEmail: null, accountEmailPending: false,
    });
    locked = false;
    const missing = await getAntigravitySignInState();
    expect(missing.authUnknown).toBeUndefined();
    expect(missing.signedIn).toBe(false);
    expect(fake.spawn).not.toHaveBeenCalled();
  });

  it("reads back the latest Agent Platform key after saving and replacing it", async () => {
    vi.stubEnv("ADE_HOME", home);
    vi.stubEnv("ADE_API_KEY_STORE_DISABLE_KEYCHAIN", "1");
    const values = new Map<string, string>();
    const credentialStore = {
      getSync: (key: string) => values.get(key) ?? null,
      setSync(key: string, value: string) { values.set(key, value); },
      deleteSync(key: string) { values.delete(key); },
      async get(key: string) { return this.getSync(key); },
      async set(key: string, value: string) { this.setSync(key, value); },
      async delete(key: string) { this.deleteSync(key); },
    };
    initApiKeyStore(home, { credentialStore });
    for (const apiKey of ["first-test-key", "replacement-test-key"]) {
      await startAntigravitySignIn({ method: "agent-platform", agentPlatform: { apiKey } });
      await vi.waitFor(async () => expect((await getAntigravitySignInState()).phase).toBe("succeeded"));
      initApiKeyStore(home, { credentialStore });
      expect(auth.storedAntigravityAgentPlatformKey()).toBe(apiKey);
    }
    expect(listApiCredentials(auth.ANTIGRAVITY_AGENT_PLATFORM_KEY_CREDENTIAL)).toHaveLength(1);
  });

  it("selects a saved Gemini key at new-chat launch only after ruling out a Google login", async () => {
    vi.mocked(auth.inspectAntigravityCredentials).mockRestore();
    const spawn = await import("../shared/offThreadSpawn");
    // Only macOS uses exit 44 for absence. Exercise Linux's Secret Service
    // probe even on headless hosts, without consulting the real session bus.
    vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", "unix:path=/fixture");
    vi.spyOn(spawn, "execFileAuto").mockImplementation(async command => ({
      exitCode: command === "/usr/bin/security" ? 44 : 0, timedOut: false,
      stdout: command === "gdbus" ? "(@ao [], @ao [])" : "", stderr: "", error: null,
    }));
    vi.stubEnv("ADE_HOME", home);
    vi.stubEnv("GEMINI_API_KEY", "");
    const keys = await import("./apiKeyStore");
    vi.spyOn(keys, "getApiCredentialKey").mockImplementation(provider =>
      provider === auth.ANTIGRAVITY_AGENT_PLATFORM_KEY_CREDENTIAL ? "saved-platform" : "saved-gemini");
    const row = { provider: "antigravity-gemini", credentialId: "default", label: "Gemini", source: "store" as const,
      createdAt: "", updatedAt: "" };
    const summary = vi.spyOn(keys, "getApiCredentialSummary").mockReturnValue(row);
    const { prepareAntigravityNewChat } = await import("../providerLogins/providerLoginApply");
    auth.invalidateAntigravityAuthCache();
    const token = path.join(auth.antigravityCliDir(), auth.ANTIGRAVITY_TOKEN_FILE);
    fs.writeFileSync(token, "google");
    expect(await prepareAntigravityNewChat()).toBe(false);
    expect(fs.existsSync(settings)).toBe(false);
    fs.unlinkSync(token);
    for (const platform of ["darwin", "linux", "win32"] as const) {
      expect(await auth.inspectAntigravityCredentials(process.env, { platform }))
        .toMatchObject({ effectiveMethod: "gemini-api-key", authenticated: true });
    }
    summary.mockReturnValue({ ...row, useWhenSignedOut: false });
    await prepareAntigravityNewChat();
    expect(fs.existsSync(settings)).toBe(false);
    summary.mockReturnValue({ ...row, rejectedAt: new Date().toISOString() });
    expect(await prepareAntigravityNewChat()).toBe(false);
    expect(await prepareAntigravityNewChat(true)).toBe(false);
    expect(fs.existsSync(settings)).toBe(false);
    summary.mockReturnValue({ ...row, useWhenSignedOut: false });
    expect(await prepareAntigravityNewChat(true)).toBe(true);
    summary.mockReturnValue(row);
    expect(await prepareAntigravityNewChat()).toBe(true);
    const { antigravityDialect, buildAntigravitySpawnPlan } = await import("../chat/acpHost/acpDialects/antigravity");
    const geminiKeyDir = path.join(home, "chat-private");
    const context = { binaryPath: "agy", baseEnv: {}, cwd: home };
    const selected = buildAntigravitySpawnPlan({ ...context, geminiKeyDir });
    expect(selected.args).toContain(geminiKeyDir);
    expect(selected.cliDir).toBe(path.join(geminiKeyDir, "antigravity-cli"));
    expect(selected.env.GEMINI_API_KEY).toBe("saved-gemini");
    expect(JSON.parse(fs.readFileSync(path.join(geminiKeyDir, "antigravity-cli", "settings.json"), "utf8")))
      .toEqual({ auth: { type: "gemini-api-key" } });
    expect(buildAntigravitySpawnPlan(context).env).not.toHaveProperty("GEMINI_API_KEY");
    summary.mockReturnValue({ ...row, useWhenSignedOut: false });
    expect(await prepareAntigravityNewChat()).toBe(false);
    expect(fs.existsSync(settings)).toBe(false);
    expect(auth.antigravityCredentialEnv({}, auth.readAntigravitySettings().method)).not.toHaveProperty("GEMINI_API_KEY");

    // After a machine sign-in change a Google chat must not inherit the
    // project or key that an unbound Agent Platform session is allowed to use.
    fs.writeFileSync(settings, JSON.stringify({ auth: { type: "agent-platform" } }));
    expect(antigravityDialect.buildSpawnPlan(context).env.GOOGLE_API_KEY).toBe("saved-platform");
    expect(() => antigravityDialect.buildSpawnPlan({ ...context, antigravityGoogle: true })).toThrow(/Agent Platform/);

    // Both session/new and session/resume build the same ACP plan. An old
    // local or Cloud selector cannot turn a Google chat into a paid Gemini chat.
    const cloud = { ...context, baseEnv: { ADE_HOST_INSTANCE_ID: "cloud:fixture", GEMINI_API_KEY: "ambient" } };
    fs.writeFileSync(settings, JSON.stringify({ auth: { type: "gemini-api-key" } }));
    expect(() => antigravityDialect.buildSpawnPlan(context)).toThrow(/Gemini API key/);
    expect(antigravityDialect.buildSpawnPlan({ ...context, geminiKeyDir }).env.GEMINI_API_KEY).toBe("saved-gemini");
    expect(() => antigravityDialect.buildSpawnPlan(cloud)).toThrow(/Gemini API key/);
    expect(antigravityDialect.buildSpawnPlan({ ...cloud, geminiKeyDir }).env.GEMINI_API_KEY).toBe("saved-gemini");
    expect(buildAntigravitySpawnPlan(cloud, "gemini-api-key").env.GEMINI_API_KEY).toBe("saved-gemini");
    summary.mockReturnValue({ ...row, rejectedAt: new Date().toISOString() });
    expect(await prepareAntigravityNewChat(true)).toBe(false);
    fs.writeFileSync(settings, JSON.stringify({ auth: { type: "oauth-personal" }, modelProvider: "gemini" }));
    expect(() => antigravityDialect.buildSpawnPlan(cloud)).toThrow(/Gemini API key/);
    fs.writeFileSync(settings, JSON.stringify({ auth: { type: "oauth-personal" } }));
    expect(antigravityDialect.buildSpawnPlan(cloud).env).not.toHaveProperty("GEMINI_API_KEY");
    auth.invalidateAntigravityAuthCache();
  });

  it("switches back from a saved Gemini key to existing Google credentials without opening a login", async () => {
    fs.writeFileSync(settings, JSON.stringify({ auth: { type: "gemini-api-key" } }));
    const credentials = await import("./providerCredentialSources");
    vi.spyOn(credentials, "probeMacosLoginKeychainUnlockState").mockResolvedValue("unlocked");
    vi.mocked(auth.probeAntigravityKeyringStatus).mockResolvedValue("present");
    await startAntigravitySignIn({ method: "oauth-personal", transport: "paste" });
    await vi.waitFor(async () => expect((await getAntigravitySignInState()).phase).toBe("succeeded"));
    expect(fake.spawn).not.toHaveBeenCalled();
    expect(fake.probe).toHaveBeenCalledOnce();
    expect(auth.readAntigravitySettings().method).toBe("oauth-personal");
  });

  it("lets agy own loopback and verifies on exit without a paste, switching only auth.type", async () => {
    fs.writeFileSync(settings, JSON.stringify({ auth: { type: "gemini-api-key" }, theme: "dark" }));
    const { args, env } = await start("browser-loopback");
    expect(args).toEqual(["wrapper", "login"]);
    expect(env).toMatchObject({ BROWSER: "custom-browser", DISPLAY: ":1", WAYLAND_DISPLAY: "wayland-0", TEMP: env.TMPDIR, TMP: env.TMPDIR });
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(env.ANTIGRAVITY_HARNESS_PATH).toBeUndefined();
    expect(await getAntigravitySignInState()).toMatchObject({ phase: "waiting", transport: "browser-loopback", acceptsCallbackUrl: false, authorizationUrl: null, authUnknown: true });
    child.emit("exit", 0, null);
    await vi.waitFor(() => expect(fake.changed).toHaveBeenCalledWith("antigravity"));
    expect((await getAntigravitySignInState()).phase).toBe("succeeded");
    expect(fake.probe).toHaveBeenCalledOnce();
    expect(JSON.parse(fs.readFileSync(settings, "utf8"))).toEqual({ auth: { type: "oauth-personal" }, theme: "dark" });
    expect(child.stdin.write).not.toHaveBeenCalled();
  });

  it("stops only the child tree and removes scratch on cancel", async () => {
    const token = path.join(auth.antigravityCliDir(), auth.ANTIGRAVITY_TOKEN_FILE);
    fs.writeFileSync(token, "previous-login");
    const { flowId, env } = await start("browser-loopback");
    expect(isAntigravitySignInActive()).toBe(true);
    expect(fs.existsSync(env.TMPDIR!)).toBe(true);
    expect((await cancelAntigravitySignIn({ flowId })).phase).toBe("cancelled");
    expect(isAntigravitySignInActive()).toBe(false);
    child.emit("exit", 0, null);
    await vi.waitFor(() => expect(fs.existsSync(env.TMPDIR!)).toBe(false));
    expect(fake.kill).toHaveBeenCalledWith(child, null, 1_500);
    expect(fake.spawn).toHaveBeenCalledOnce();
    expect(fs.readFileSync(token, "utf8")).toBe("previous-login");
    expect(fake.probe).not.toHaveBeenCalled();
  });

  it.each(["cancel", "fail", "external edit"])("rolls back only an unchanged Google selector on %s", async outcome => {
    const raw = JSON.stringify({ auth: { type: outcome === "fail" ? "agent-platform" : "gemini-api-key" }, theme: "dark" }, null, 2);
    fs.writeFileSync(settings, raw);
    const probe = Promise.withResolvers<void>();
    fake.probe.mockReturnValueOnce(probe.promise);
    const { flowId } = await start("browser-loopback");
    child.emit("exit", 0, null);
    await vi.waitFor(() => expect(fake.probe).toHaveBeenCalledOnce());
    expect(isAntigravitySignInActive()).toBe(true);
    expect(JSON.parse(fs.readFileSync(settings, "utf8")).auth.type).toBe("oauth-personal");
    const edited = JSON.stringify({ auth: { type: "oauth-personal" }, theme: "light" });
    if (outcome === "external edit") fs.writeFileSync(settings, edited);
    if (outcome === "fail") {
      probe.reject(new Error("Access denied"));
      await vi.waitFor(async () => expect((await getAntigravitySignInState()).phase).toBe("failed"));
    } else {
      await cancelAntigravitySignIn({ flowId });
      probe.resolve();
    }
    expect(isAntigravitySignInActive()).toBe(false);
    expect(fs.readFileSync(settings, "utf8")).toBe(outcome === "external edit" ? edited : raw);
  });

  it("reports an overriding model provider without editing it", async () => {
    const raw = JSON.stringify({ modelProvider: "gemini" });
    fs.writeFileSync(settings, raw);
    await start("browser-loopback");
    child.emit("exit", 0, null);
    await vi.waitFor(async () => expect(await getAntigravitySignInState()).toMatchObject({ phase: "failed", message: expect.stringMatching(/modelProvider/) }));
    expect(fs.readFileSync(settings, "utf8")).toBe(raw);
    expect(fake.probe).not.toHaveBeenCalled();
  });

  it.each(["Could not open a browser", "listen: address already in use", "--no-browser", link])("ends a loopback fallback promptly (%#)", async output => {
    await start("browser-loopback");
    child.stderr.emit("data", Buffer.from(output));
    await vi.waitFor(async () => expect(await getAntigravitySignInState()).toMatchObject({ phase: "failed", authorizationUrl: null, message: expect.stringMatching(/pasted code/) }));
    expect(fake.kill).toHaveBeenCalledOnce();
  });

  it.each([[1, 60_000], [undefined, 300_000], [1_800_000, 900_000]])("bounds the login deadline (%#)", async (requested, expected) => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    await start("browser-loopback", requested);
    expect(Date.parse((await getAntigravitySignInState()).expiresAt!) - now).toBe(expected);
  });

  it("forces paste on Cloud, scans a split URL and sends a matching code only once", async () => {
    vi.stubEnv("DAEX_CLOUD_INSTANCE_ID", "abcdefghij");
    const { flowId, args, env } = await start("browser-loopback");
    expect(args).toEqual(["wrapper", "acp", "--login"]);
    expect(env.BROWSER).not.toBe("custom-browser");
    child.stdout.emit("data", Buffer.from(link.slice(0, 20)));
    child.stdout.emit("data", Buffer.from(link.slice(20) + "\n"));
    expect(await getAntigravitySignInState()).toMatchObject({ phase: "waiting", transport: "paste", authorizationUrl: link, acceptsCallbackUrl: true });
    await expect(completeAntigravitySignIn({ flowId, callbackUrl: "https://antigravity.google/oauth-callback?state=wrong&code=GoogleCode123" })).rejects.toThrow();
    expect(await completeAntigravitySignIn({ flowId, callbackUrl: "GoogleCode123" })).toMatchObject({ acceptsCallbackUrl: false });
    const retry = () => completeAntigravitySignIn({ flowId, callbackUrl: "GoogleCode123" });
    expect(await retry()).toMatchObject({ phase: "waiting", acceptsCallbackUrl: false });
    expect(child.stdin.write).toHaveBeenCalledWith("GoogleCode123\n");
    const probe = Promise.withResolvers<void>();
    fake.probe.mockReturnValueOnce(probe.promise);
    child.emit("exit", 0, null);
    await vi.waitFor(() => expect(fake.probe).toHaveBeenCalledOnce());
    expect(await retry()).toMatchObject({ phase: "verifying" });
    probe.resolve();
    await vi.waitFor(() => expect(fake.changed).toHaveBeenCalledWith("antigravity"));
    expect(await retry()).toMatchObject({ phase: "succeeded" });
    expect(child.stdin.write).toHaveBeenCalledOnce();
  });

  it("joins the Settings paste flow while an earlier status read is pending", async () => {
    const staleRead = getAntigravitySignInState();
    const settingsStart = startAntigravitySignIn({ method: "oauth-personal", transport: "paste" });
    const remoteStart = startOrJoinAntigravityPasteSignIn();
    const settingsFlow = await settingsStart;
    expect((await staleRead).flowId).not.toBe(settingsFlow.flowId);
    expect(await remoteStart).toMatchObject({ joined: true, flow: { flowId: settingsFlow.flowId, transport: "paste" } });
    expect(fake.spawn).toHaveBeenCalledOnce();
    expect(fake.kill).not.toHaveBeenCalled();
  });

  it("starts a single paste flow when two remote callers arrive together", async () => {
    const [first, second] = await Promise.all([startOrJoinAntigravityPasteSignIn(), startOrJoinAntigravityPasteSignIn()]);
    expect(first).toMatchObject({ joined: false, flow: { method: "oauth-personal", transport: "paste" } });
    expect(second).toMatchObject({ joined: true, flow: { flowId: first.flow.flowId } });
    expect(fake.spawn).toHaveBeenCalledOnce();
  });

  it("never accepts a zero exit before a paste", async () => {
    await start("paste");
    child.emit("exit", 0, null);
    await vi.waitFor(async () => expect((await getAntigravitySignInState()).phase).toBe("failed"));
    expect(fake.probe).not.toHaveBeenCalled();
  });
});
