import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCopilotAccountClient } from "../../../shared/github/copilotAccountClient";
import { configureCopilotAccountAuth, invalidateCopilotAccountAuthCache, listCopilotOAuthAccounts, resolveCopilotSessionAuth } from "../ai/copilotAccountAuth";
import { readCliLaunchSignIn } from "../pty/cliSignInGate";
import * as sdkLoader from "../ai/copilotSdkLoader";
import { setCopilotCarriedToken } from "../providerLogins/providerLoginCopilotEnv";
import { acquireCopilotSdkConnection, disposeAllCopilotSdkConnections } from "./copilotSdkPool";
import type { CopilotSdkWorkerRequest } from "./copilotSdkProtocol";
import * as guards from "./cursorSdkWorkerGuards";
import * as workers from "./sdkWorkerProcess";

afterEach(() => {
  disposeAllCopilotSdkConnections();
  setCopilotCarriedToken(null);
  configureCopilotAccountAuth(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Copilot session authorization", () => {
  it("keeps a running token provider on the latest project configuration only for the same DAEX sign-in", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => init?.method === "GET"
      ? Response.json({ accounts: [{ githubUserId: 42, state: "active", availableHere: true }] })
      : Response.json({ githubUserId: 42, accessToken: "current", useForSec: 7200 }));
    const open = (user: string, bearer: string) => configureCopilotAccountAuth({
      getAccountUserId: () => user, getBaseUrl: () => "https://account.test", getBearerToken: async () => bearer,
      getMachineKey: () => " laptop ", isCloud: () => false, getAdeDir: () => null,
    });
    open("owner", "first");
    const auth = await resolveCopilotSessionAuth({ githubUserId: 42, forExistingChat: true });
    if (auth.kind !== "oauth") throw new Error("Expected a connected account");
    open("owner", "second");
    expect(await auth.acquireToken()).toMatchObject({ accessToken: "current" });
    expect(fetch.mock.calls.at(-1)?.[1]?.headers).toMatchObject({ authorization: "Bearer second", "x-ade-machine-key": "laptop" });
    invalidateCopilotAccountAuthCache();
    fetch.mockImplementationOnce(async () => {
      invalidateCopilotAccountAuthCache();
      return Response.json({ githubUserId: 42, accessToken: "stale", useForSec: 7200 });
    });
    await expect(auth.acquireToken()).rejects.toMatchObject({ code: "cache_invalidated" });
    expect(await auth.acquireToken()).toMatchObject({ accessToken: "current" });
    open("other", "third");
    await expect(auth.acquireToken()).rejects.toMatchObject({ code: "unauthorized" });
  });

  it("delivers both concurrent switch edits for the same account", async () => {
    const edits: unknown[] = [];
    const client = createCopilotAccountClient({
      getBaseUrl: () => "https://account.test", getAccountUserId: () => "owner", getBearerToken: async () => "session",
      fetchImpl: async (_, init) => {
        edits.push(JSON.parse(String(init?.body)));
        return Response.json({ accounts: [] });
      },
    });
    const switches = ["first", "second"].map(targetKey => ({ targetKey, enabled: false }));
    await Promise.all(switches.map(change => client.setWhere(42, change)));
    expect(edits).toEqual(switches);
  });

  it("isolates account lists, warm tokens and running workers across DAEX users sharing a GitHub ID", async () => {
    let owner: string | null = "first";
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => init?.method === "GET"
      ? Response.json({ accounts: [{ githubUserId: 42, login: owner, state: "active", availableHere: true }] })
      : Response.json({ githubUserId: 42, accessToken: owner, expiresAt: new Date(Date.now() + 8 * 3600_000).toISOString(), useForSec: 7200 }));
    configureCopilotAccountAuth({
      getAccountUserId: () => owner, getBaseUrl: () => "https://account.test", getBearerToken: async () => owner,
      getMachineKey: () => "laptop", isCloud: () => false, getAdeDir: () => null,
    });
    const first = await resolveCopilotSessionAuth();
    if (first.kind !== "oauth") throw new Error("Expected the first account");
    expect((await first.acquireToken({ forExistingChat: true })).accessToken).toBe("first");
    owner = "second";
    const second = await resolveCopilotSessionAuth();
    if (second.kind !== "oauth") throw new Error("Expected the second account");
    expect(second.login).toBe("second");
    expect((await second.acquireToken({ forExistingChat: true })).accessToken).toBe("second");
    await expect(first.acquireToken({ forExistingChat: true })).rejects.toMatchObject({ code: "unauthorized" });
    owner = null;
    expect(await listCopilotOAuthAccounts()).toBeNull();
    await expect(second.acquireToken({ forExistingChat: true })).rejects.toMatchObject({ code: "unauthorized" });
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it.each(["success", "unauthorized", "refresh"] as const)("discards an in-flight response on DAEX user change during %s", async phase => {
    let owner = "first";
    const getBearerToken = vi.fn(async (options?: { forceRefresh?: boolean }) => {
      if (options?.forceRefresh) owner = "second";
      return owner;
    });
    const fetchImpl = vi.fn(async () => {
      const accessToken = owner;
      if (phase !== "refresh") owner = "second";
      return phase === "success" ? Response.json({ githubUserId: 42, accessToken, useForSec: 7200 })
        : Response.json({ error: { code: "unauthorized" } }, { status: 401 });
    });
    const client = createCopilotAccountClient({ getAccountUserId: () => owner, getBaseUrl: () => "https://account.test", getBearerToken, fetchImpl });
    await expect(client.getToken({ githubUserId: 42 })).rejects.toMatchObject({ code: "unauthorized" });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(getBearerToken).toHaveBeenCalledTimes(phase === "refresh" ? 2 : 1);
  });

  it("retries an expired DAEX bearer once, without retrying a GitHub reauthorization request", async () => {
    const denied = (code: string) => Response.json({ error: { code } }, { status: 401 });
    const getBearerToken = vi.fn(async (options?: { forceRefresh?: boolean }) => options?.forceRefresh ? "fresh" : "expired");
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      new Headers(init?.headers).get("authorization") === "Bearer fresh" ? Response.json({ accounts: [] }) : denied("unauthorized"));
    const client = createCopilotAccountClient({ getAccountUserId: () => "owner", getBaseUrl: () => "https://account.test", getBearerToken, fetchImpl });
    expect(await client.listAccounts()).toEqual({ accounts: [] });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    fetchImpl.mockImplementation(async () => denied("unauthorized"));
    await expect(client.listAccounts()).rejects.toMatchObject({ code: "unauthorized" });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    fetchImpl.mockImplementation(async () => denied("needs_reauth"));
    await expect(client.getToken({ githubUserId: 42 })).rejects.toMatchObject({ code: "needs_reauth" });
    expect(fetchImpl).toHaveBeenCalledTimes(5);
  });

  it.each([false, true])("rechecks a warm token for new chats after a remote toggle (Cloud %s)", async isCloud => {
    let enabled = true;
    const requests: unknown[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
      if (init?.method === "GET") return Response.json({
        accounts: [1, 2].map(githubUserId => ({
          githubUserId, login: "user-" + githubUserId, source: "copilot_app", state: "active",
          availableHere: isCloud || enabled, availableOnCloud: !isCloud || enabled,
        })),
        defaultCloudGithubUserId: 2,
      });
      const body = JSON.parse(String(init?.body));
      requests.push(body);
      if (!enabled && body.purpose !== "existing_chat") {
        return Response.json({ error: { code: "scope_excluded" } }, { status: 403 });
      }
      return Response.json({
        githubUserId: body.githubUserId, accessToken: "token-" + requests.length,
        expiresAt: new Date(Date.now() + 8 * 3600_000).toISOString(), useForSec: 7200,
      });
    });
    configureCopilotAccountAuth({
      getAccountUserId: () => "owner",
      getBaseUrl: () => "https://account.test", getBearerToken: async () => "test",
      getMachineKey: () => "laptop", isCloud: () => isCloud, getAdeDir: () => null,
    });
    expect(await readCliLaunchSignIn("copilot", { COPILOT_HOME: "/fixture", GH_CONFIG_DIR: "/fixture" })).toBe("signed-in");
    const githubUserId = isCloud ? 2 : 1;
    const auth = await resolveCopilotSessionAuth({ forExistingChat: false });
    expect(auth).toMatchObject({ kind: "oauth", githubUserId });
    if (auth.kind !== "oauth") throw new Error("No account selected");
    expect(await auth.acquireToken()).toMatchObject({ accessToken: "token-1" });
    enabled = false;
    const keys = await import("../ai/apiKeyStore");
    vi.spyOn(keys, "getApiCredentialSummary").mockReturnValue(null);
    const env = { COPILOT_HOME: "/fixture", GH_CONFIG_DIR: "/fixture", GH_TOKEN: "ambient", GITHUB_TOKEN: "ambient" };
    expect(await readCliLaunchSignIn("copilot", env)).toBe("signed-out");
    expect(await readCliLaunchSignIn("copilot", { ...env, COPILOT_GITHUB_TOKEN: "explicit" })).toBe("signed-in");
    // A previously resolved account may still be in a worker when the scope changes.
    await expect(auth.acquireToken()).rejects.toMatchObject({ code: "scope_excluded" });
    expect(await resolveCopilotSessionAuth({ githubUserId, forExistingChat: false })).toEqual({ kind: "none" });
    const resumed = await resolveCopilotSessionAuth({ githubUserId, forExistingChat: true });
    if (resumed.kind !== "oauth") throw new Error("The active grant must remain resumable");
    expect(await resumed.acquireToken()).toMatchObject({ accessToken: "token-1" });
    expect(await resumed.acquireToken({ forceRefresh: true })).toMatchObject({ accessToken: "token-3" });
    await expect(resumed.acquireToken({ forExistingChat: false })).rejects.toMatchObject({ code: "scope_excluded" });
    const scope = { githubUserId, machineKey: "laptop", ...(isCloud ? { isCloud: true } : {}) };
    const fresh = { ...scope, purpose: "new_chat" };
    expect(requests).toEqual([fresh, fresh, {
      ...scope, purpose: "existing_chat", rejectedSha256: createHash("sha256").update("token-1").digest("hex"),
    }, fresh]);
  });

  it.each(["failure", "invalidation"])("does not change Copilot identity during a directory %s", async reason => {
    const env = { COPILOT_HOME: "/fixture", GH_CONFIG_DIR: "/fixture" };
    const local = { ...env, COPILOT_GITHUB_TOKEN: "local" };
    const keys = await import("../ai/apiKeyStore");
    vi.spyOn(keys, "getApiCredentialSummary").mockReturnValue({
      provider: "copilot", credentialId: "default", label: "PAT", source: "store", createdAt: "", updatedAt: "",
      useWhenSignedOut: true, useForCloudChats: true,
    });
    const read = vi.spyOn(keys, "getApiCredentialKey").mockReturnValue("stored-pat");
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      if (reason === "failure") return new Response(null, { status: 503 });
      invalidateCopilotAccountAuthCache();
      return Response.json({ accounts: [] });
    });
    configureCopilotAccountAuth({
      getAccountUserId: () => "owner", getBaseUrl: () => "https://account.test", getBearerToken: async () => "session",
      getMachineKey: () => "laptop", isCloud: () => false, getAdeDir: () => null,
    });
    for (const launch of [local, env]) {
      await expect(resolveCopilotSessionAuth({ env: launch, forExistingChat: false })).rejects.toThrow(/try again/i);
    }
    expect(read).not.toHaveBeenCalled();
    fetch.mockImplementation(async () => Response.json({ accounts: [] }));
    expect(await resolveCopilotSessionAuth({ env: local })).toEqual({ kind: "local" });
    expect(await resolveCopilotSessionAuth({ env })).toMatchObject({ kind: "pat" });
    configureCopilotAccountAuth(null);
    expect(await resolveCopilotSessionAuth({ env: local })).toEqual({ kind: "local" });
  });

  it("accepts an eligible stored PAT at the tracked Copilot CLI gate", async () => {
    const keys = await import("../ai/apiKeyStore");
    vi.spyOn(keys, "getApiCredentialSummary").mockReturnValue({
      provider: "copilot", credentialId: "default", label: "PAT", source: "store", createdAt: "", updatedAt: "",
      useWhenSignedOut: true, useForCloudChats: true,
    });
    const readKey = vi.spyOn(keys, "getApiCredentialKey").mockReturnValue("stored-pat");
    const env = { COPILOT_HOME: "/fixture", GH_CONFIG_DIR: "/fixture" };
    expect(await readCliLaunchSignIn("copilot", env)).toBe("signed-in");
    expect(readKey).toHaveBeenCalledWith("copilot", "default");
  });

  it("keeps ambient and carried tokens out of signed-out, PAT and OAuth workers", async () => {
    const init: CopilotSdkWorkerRequest[] = [];
    const child = Object.assign(new EventEmitter(), {
      connected: true, exitCode: null as number | null,
      send(message: CopilotSdkWorkerRequest) {
        if (message.type === "dispose") { this.exitCode = 0; return; }
        init.push(message);
        child.emit("message", { type: "response", ok: true, requestId: message.requestId, result: {} });
      },
    });
    const start = vi.spyOn(workers, "startSdkWorker").mockReturnValue(child as never);
    setCopilotCarriedToken({ token: "carried", hash: "fixture" });
    const args = { cliPath: "copilot", baseDirectory: "/fixture",
      baseEnv: { COPILOT_HOME: "/fixture", GH_CONFIG_DIR: "/fixture", GH_TOKEN: "ambient", GITHUB_TOKEN: "ambient" } };
    const { pooled } = await acquireCopilotSdkConnection(args);
    const explicit = await acquireCopilotSdkConnection({ ...args, githubAuth: { mode: "none" },
      baseEnv: { ...args.baseEnv, COPILOT_GITHUB_TOKEN: "ambient", Gh_Token: "ambient" } });
    const carried = await acquireCopilotSdkConnection({ ...args, githubAuth: { mode: "none" },
      baseEnv: { COPILOT_HOME: "/fixture", GH_CONFIG_DIR: "/fixture" } });
    expect(explicit.pooled).toBe(pooled);
    expect(carried.pooled).toBe(pooled);
    for (const githubAuth of [{ mode: "token", token: "own" }, { mode: "session_provider", accountKey: "oauth:42" }] as const) {
      await acquireCopilotSdkConnection({ ...args, githubAuth });
    }
    expect(start).toHaveBeenCalledTimes(3);
    for (const [options] of start.mock.calls) {
      expect(Object.keys(options.env).filter(name => /^(copilot_github|github|gh)_token$/i.test(name))).toEqual([]);
    }
    expect(init).toMatchObject(["none", "token", "session_provider"].map(mode => ({
      type: "init", payload: { githubAuth: { mode } },
    })));
  });

  it("isolates custom providers from GitHub credentials on worker start, create and resume", async () => {
    // Loop the pool's IPC through the worker and capture the actual SDK configuration.
    const worker = new EventEmitter();
    const child = Object.assign(new EventEmitter(), {
      connected: true, exitCode: null as number | null,
      send(message: CopilotSdkWorkerRequest) {
        if (message.type === "dispose") { this.exitCode = 0; return; }
        worker.emit("message", message);
      },
    });
    const start = vi.spyOn(workers, "startSdkWorker").mockReturnValue(child as never);
    vi.spyOn(guards, "installSdkWorkerShutdownGuards").mockReturnValue({ exitWorker: vi.fn(), stopWatchdog: vi.fn() });
    const clients: unknown[] = [];
    const sessions: Array<{ github: unknown }> = [];
    const open = (options: { github: unknown }) => {
      sessions.push(options);
      return {
        sessionId: "session", capabilities: {}, on() {}, getEvents: async () => [],
        rpc: { mode: { set() {} }, permissions: { setMode() {}, getMode: () => ({ mode: "manual" }) } },
      };
    };
    vi.spyOn(sdkLoader, "loadCopilotSdk").mockResolvedValue({
      RuntimeConnection: { forSpawnedStdio: (options: unknown) => options },
      CopilotClient: class {
        constructor(options: unknown) { clients.push(options); }
        start() {}
        getStatus() { return {}; }
        createSession = open;
        resumeSession = (_id: string, config: Parameters<typeof open>[0]) => open(config);
      },
    } as never);
    vi.stubGlobal("process", Object.create(process, {
      platform: { value: "win32" }, env: { value: {} }, on: { value: worker.on.bind(worker) },
      send: { value: (message: unknown) => child.emit("message", message) },
    }));
    await import("./copilotSdkWorker");
    setCopilotCarriedToken({ token: "carried", hash: "fixture" });
    const baseEnv = { Copilot_Provider_Base_Url: "https://custom.test", COPILOT_PROVIDER_API_KEY: "custom-key",
      COPILOT_PROVIDER_WIRE_MODEL: "wire", COPILOT_MODEL: "custom-model" };
    expect(await readCliLaunchSignIn("copilot", baseEnv)).toBe("signed-in");
    expect(await resolveCopilotSessionAuth({ env: { Copilot_Github_Token: "explicit" } })).toEqual({ kind: "local" });
    const init = { cliPath: "copilot", baseDirectory: "/fixture", baseEnv };
    const { pooled } = await acquireCopilotSdkConnection(init);
    expect(start.mock.calls[0]![0].env).not.toHaveProperty("COPILOT_GITHUB_TOKEN");
    const ambient = await acquireCopilotSdkConnection({
      ...init, githubAuth: { mode: "token", token: "native" },
      baseEnv: { ...baseEnv, GH_TOKEN: "native", GITHUB_TOKEN: "native", COPILOT_GITHUB_TOKEN: "native" },
    });
    expect(ambient.pooled).toBe(pooled);
    expect(start).toHaveBeenCalledOnce();
    // Even a stale parent supplying a native token cannot opt a custom worker into GitHub.
    await pooled.request("init", { ...init, githubAuth: { mode: "token", token: "native" } });
    expect(clients).toHaveLength(2);
    for (const client of clients) {
      expect(client).toMatchObject({ github: { useLoggedInUser: false }, runtime: { env: baseEnv } });
      expect(client).not.toHaveProperty("github.token");
      expect(client).not.toHaveProperty("runtime.env.COPILOT_GITHUB_TOKEN");
    }
    for (const resume of [false, true]) {
      await pooled.openSession({ chatId: "chat", sessionId: "session", cwd: "/fixture", useSessionTokenProvider: true }, resume);
    }
    expect(sessions).toHaveLength(2);
    for (const session of sessions) {
      expect(session.github).toEqual({ capi: { enabled: false } });
      expect(session).toMatchObject({ model: "ade-route/custom-model", inference: {
        defaultProvider: "ade-route",
        providers: [{ name: "ade-route", baseUrl: "https://custom.test", apiKey: "custom-key" }],
        models: [{ provider: "ade-route", id: "custom-model", wireModel: "wire" }],
      } });
    }
  });
});
