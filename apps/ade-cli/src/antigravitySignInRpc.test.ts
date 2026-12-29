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
      const invalidScope = await handler({
        jsonrpc: "2.0", id: 3, method: "ade/actions/call",
        params: { projectId: MACHINE_SCOPE_PROJECT_ID, name: "run_ade_action", arguments: {
          domain: "ai", action: "setProviderApiKeyWhere", args: { provider: "anthropic", where: "all" },
        } },
      });
      expect(JSON.stringify(invalidScope)).toContain("Choose which computers");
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
    for (const action of ["saveAccountProviderApiKey", "setProviderApiKeyWhere", "listAccountProviderApiKeys"]) {
      expect(actionWakesCloudComputer("ai", action)).toBeNull();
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
    for (const action of ["ai.verifyProviderSignIn", "ai.getProviderContextInventory"] as const) {
      await expect(sync.execute({ commandId: "bad", action, args: { provider: "unknown" } }))
        .rejects.toMatchObject({ code: "invalid_provider" });
    }
    await expect(sync.execute({ commandId: "verify", action: "ai.testProviderApiKey", args: { provider: "openai" } }))
      .resolves.toMatchObject({ ok: false, kind: "error" });
    const save = (provider: string, envVar: string, key: string, credentialId?: string) => sync.execute({
      commandId: "save", action: "ai.addProviderApiKey", args: { provider, label: "Test", envVar, key, credentialId },
    });
    for (const [provider, envVar] of [["antigravity-gemini", "GEMINI_API_KEY"], ["antigravity-agent-platform", "GOOGLE_API_KEY"]] as const) {
      for (const key of ["test-first", "test-next"]) {
        expect(await save(provider, envVar, key)).toEqual({ saved: true, credentialId: "default" });
        expect(getApiCredentialKey(provider)).toBe(key);
      }
      expect(listApiCredentials(provider)).toHaveLength(1);
    }
    for (const [provider, envVar] of [["anthropic", "ANTHROPIC_API_KEY"], ["openai", "OPENAI_API_KEY"]]) {
      await save(provider, envVar, "test-one");
      expect(await save(provider, envVar, "test-two")).toEqual({ saved: true, credentialId: "default" });
      expect(listApiCredentials(provider)).toHaveLength(1);
      await save(provider, envVar, "test-three", "alternate");
      await save(provider, envVar, "test-four", "alternate");
      expect(getApiCredentialKey(provider)).toBe("test-two");
      expect(getApiCredentialKey(provider, "alternate")).toBe("test-four");
      await expect(save(provider, envVar, "test-bad", "../bad")).rejects.toThrow();
      const remove = () => sync.execute({ commandId: "remove", action: "ai.removeProviderApiKey", args: { provider, credentialId: "alternate" } });
      expect(await remove()).toEqual({ removed: true, credentialId: "alternate" });
      expect(await remove()).toEqual({ removed: false, credentialId: "alternate" });
      expect(getApiCredentialKey(provider, "alternate")).toBeNull();
    }
    await save("antigravity-gemini", "GEMINI_API_KEY", "test-next", "alternate");
    for (const provider of ["anthropic", "openai", "antigravity-gemini", "antigravity-agent-platform"]) {
      const rows = await sync.execute({ commandId: "list", action: "ai.listProviderApiKeys", args: { provider } });
      expect(rows).toMatchObject([{ provider, credentialId: "default" }]);
      expect(JSON.stringify(rows)).not.toContain("test-next");
      await expect(sync.execute({ commandId: "remove", action: "ai.removeProviderApiKey", args: { provider } })).rejects.toThrow();
      expect(listApiCredentials(provider)).toHaveLength(1);
    }
    const gateway = await sync.execute({ commandId: "gateway", action: "ai.addProviderApiKey",
      args: { provider: "openai", label: "Proxy", baseUrl: "https://gateway.example", key: "proxy-key" } }) as { credentialId: string };
    expect(getApiCredentialKey("openai", gateway.credentialId)).toBe("proxy-key");
    expect(getApiCredentialKey("openai")).toBe("test-two");
    expect(await sync.execute({ commandId: "cloud-only", action: "ai.removeProviderApiKey",
      args: { provider: "openai", credentialId: "default", accountOnly: true } })).toMatchObject({ removed: false });
    expect(getApiCredentialKey("openai")).toBe("test-two");
  });
});
