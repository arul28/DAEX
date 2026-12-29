import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MACHINE_SCOPE_PROJECT_ID } from "../../desktop/src/shared/machineScope";
import { DESKTOP_CLIENT_NAMES } from "../../desktop/src/shared/runtimeClientNames";
import { actionWakesCloudComputer } from "../../desktop/src/shared/adeActionAccess";
import * as login from "../../desktop/src/main/services/ai/antigravitySignIn";
import { initApiKeyStore, getApiCredentialKey, listApiCredentials } from "../../desktop/src/main/services/ai/apiKeyStore";
import { createMultiProjectRpcRequestHandler } from "./multiProjectRpcServer";
import { createSyncRemoteCommandService } from "./services/sync/syncRemoteCommandService";
import { cloudRemoteUseKind, isRemoteSignInWrite } from "./services/power/cloudKeepAwake";
import "./adeRpcServer";

describe("Antigravity machine sign-in contracts", () => {
  let home: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "ade-agy-rpc-"));
    vi.stubEnv("ADE_HOME", home);
    vi.stubEnv("ADE_DEFAULT_ROLE", "cto");
    vi.stubEnv("ADE_CHAT_SESSION_ID", "");
    vi.stubEnv("ADE_DISABLE_GH_AUTH_FALLBACK", "1");
    vi.stubEnv("ADE_API_KEY_STORE_DISABLE_KEYCHAIN", "1");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it.each([
    [true, null, false, "browser-loopback"],
    [true, "sync-peer", false, "paste"],
    [false, null, false, "paste"],
    [true, null, true, "paste"],
  ] as const)("routes a machine pin on socket %s, peer %s, Cloud %s", async (localProjectSocket, peerDeviceId, cloud, expected) => {
    vi.stubEnv("DAEX_CLOUD_INSTANCE_ID", cloud ? "abcdefghij" : "");
    vi.stubEnv("ADE_CLOUD_INSTANCE_ID", "");
    const start = vi.spyOn(login, "startAntigravitySignIn").mockResolvedValue({ phase: "starting" } as never);
    const runtime = { aiIntegrationService: {}, dispose() {} };
    const handler = createMultiProjectRpcRequestHandler({
      serverVersion: "test", localProjectSocket, peerDeviceId,
      projectRegistry: { list: () => [] } as never,
      personalChatScope: { capabilities: () => ({}), runtimeForDelivery: async () => runtime, dispose() {} } as never,
    });
    try {
      await handler({ jsonrpc: "2.0", id: 1, method: "ade/initialize", params: {
        clientInfo: { name: DESKTOP_CLIENT_NAMES.local }, identity: { role: "cto" },
      } });
      const call = (transport?: string) => handler({
        jsonrpc: "2.0", id: 2, method: "ade/actions/call",
        params: { projectId: MACHINE_SCOPE_PROJECT_ID, name: "run_ade_action", arguments: {
          domain: "ai", action: "antigravitySignInStart", args: { method: "oauth-personal", transport },
        } },
      });
      await call();
      expect(start).toHaveBeenLastCalledWith({ method: "oauth-personal", transport: expected });
      await call("browser-loopback");
      expect(start).toHaveBeenLastCalledWith({ method: "oauth-personal", transport: expected });
      await call("paste");
      expect(start).toHaveBeenLastCalledWith({ method: "oauth-personal", transport: "paste" });
    } finally {
      handler.dispose();
    }
  });

  it("keeps sign-in work on an awake computer without waking a sleeping one", () => {
    for (const action of ["antigravitySignInStart", "antigravitySignInComplete"]) {
      expect(actionWakesCloudComputer("ai", action)).toBeNull();
      expect(cloudRemoteUseKind("ai", action)).toBe("work");
    }
    expect(cloudRemoteUseKind("ai", "antigravitySignInStatus")).toBeNull();
    for (const action of ["remoteSignInStart", "remoteSignInCode"]) {
      expect(isRemoteSignInWrite(`providers.${action}`)).toBe(true);
      expect(cloudRemoteUseKind("providers", action)).toBe("work");
    }
    expect(isRemoteSignInWrite("providers.remoteSignInStatus")).toBe(false);
    expect(cloudRemoteUseKind("providers", "remoteSignInStatus")).toBeNull();
  });

  it("replaces each key in place and returns the saved id over sync", async () => {
    const values = new Map<string, string>();
    initApiKeyStore(home, { credentialStore: {
      getSync: key => values.get(key) ?? null,
      setSync(key, value) { values.set(key, value); },
      deleteSync(key) { values.delete(key); },
      async get(key) { return this.getSync(key); },
      async set(key, value) { this.setSync(key, value); },
      async delete(key) { this.deleteSync(key); },
    } });
    const sync = createSyncRemoteCommandService({ logger: { warn: vi.fn(), info: vi.fn() } } as never);
    const save = (provider: string, envVar: string, key: string) => sync.execute({
      commandId: "save", action: "ai.addProviderApiKey", args: { provider, label: "Test", envVar, key },
    });
    for (const [provider, envVar] of [["antigravity-gemini", "GEMINI_API_KEY"], ["antigravity-agent-platform", "GOOGLE_API_KEY"]] as const) {
      for (const key of ["test-first", "test-next"]) {
        expect(await save(provider, envVar, key)).toEqual({ saved: true, credentialId: "default" });
        expect(getApiCredentialKey(provider)).toBe(key);
      }
      expect(listApiCredentials(provider)).toHaveLength(1);
    }
    await save("openai", "OPENAI_API_KEY", "test-one");
    const second = await save("openai", "OPENAI_API_KEY", "test-two");
    const id = listApiCredentials("openai").find(row => row.credentialId !== "default")!.credentialId;
    expect(second).toEqual({ saved: true, credentialId: id });
  });
});
