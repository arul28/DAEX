import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configureCopilotAccountAuth, resolveCopilotSessionAuth } from "../ai/copilotAccountAuth";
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
    // A previously resolved account may still be in a worker when the scope changes.
    await expect(auth.acquireToken()).rejects.toMatchObject({ code: "scope_excluded" });
    expect(await resolveCopilotSessionAuth({ githubUserId, forExistingChat: false })).toEqual({ kind: "none" });
    const resumed = await resolveCopilotSessionAuth({ githubUserId, forExistingChat: true });
    if (resumed.kind !== "oauth") throw new Error("The active grant must remain resumable");
    expect(await resumed.acquireToken()).toMatchObject({ accessToken: "token-1" });
    expect(await resumed.acquireToken({ forceRefresh: true })).toMatchObject({ accessToken: "token-3" });
    await expect(resumed.acquireToken({ forExistingChat: false })).rejects.toMatchObject({ code: "scope_excluded" });
    const scope = { githubUserId, machineKey: "laptop", ...(isCloud ? { isCloud: true } : {}) };
    expect(requests).toEqual(["new_chat", "new_chat", "existing_chat", "new_chat"].map(purpose => ({ ...scope, purpose })));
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

  it("keeps ambient and carried tokens out of a signed-out native worker", async () => {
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
    expect(start).toHaveBeenCalledOnce();
    expect(init).toMatchObject([{ type: "init", payload: { githubAuth: { mode: "none" } } }]);
    expect(Object.keys(start.mock.calls[0]![0].env).filter(name => /^(copilot_github|github|gh)_token$/i.test(name))).toEqual([]);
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
      env: { value: {} }, on: { value: worker.on.bind(worker) },
      send: { value: (message: unknown) => child.emit("message", message) },
    }));
    await import("./copilotSdkWorker");
    setCopilotCarriedToken({ token: "carried", hash: "fixture" });
    const baseEnv = { COPILOT_PROVIDER_BASE_URL: "https://custom.test", COPILOT_PROVIDER_API_KEY: "custom-key",
      COPILOT_PROVIDER_WIRE_MODEL: "wire", COPILOT_MODEL: "custom-model" };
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
      expect(session).toMatchObject({ model: "custom-model", inference: {
        providers: [{ baseUrl: "https://custom.test", apiKey: "custom-key" }],
        models: [{ id: "custom-model", wireModel: "wire" }],
      } });
    }
  });
});
