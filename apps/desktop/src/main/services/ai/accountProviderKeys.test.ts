import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accountStoreOptions, createVaultMock } from "./apiKeyStore.testHarness";

describe("dedicated Cloud provider keys", () => {
  let tempRoot: string;
  beforeEach(() => {
    vi.resetModules();
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "daex-cloud-key-"));
    vi.stubEnv("ADE_HOME", tempRoot);
    vi.stubEnv("ADE_API_KEY_STORE_DISABLE_KEYCHAIN", "1");
    vi.stubEnv("DAEX_CLOUD_INSTANCE_ID", "");
    vi.stubEnv("ADE_CLOUD_INSTANCE_ID", "");
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("GOOGLE_API_KEY", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it.each(["openai", "antigravity-gemini"] as const)("replaces only the reviewed %s Cloud slot and resets automatic billing", async provider => {
    const store = await import("./apiKeyStore");
    const keys = await import("./accountProviderKeys");
    const dedicated = provider + "#ade-cloud";
    const primaryMeta = "native-key-summary-" + provider;
    const meta = primaryMeta + "#ade-cloud";
    const legacy = provider === "openai" ? "cloud-key-codex" : "cloud-key-antigravity";
    const previous = JSON.stringify({ useForCloudChats: true, keyVersion: "previous" });
    const values = new Map([[provider, "personal-key"], [primaryMeta, previous], [dedicated, "old-cloud-key"], [meta, previous], [legacy, "old-copy"]]);
    let owner = "owner";
    let revision = "first";
    let personalCloud = false;
    let excludeDedicated = false;
    let stamp: string | undefined;
    let where: unknown;
    const vault = {
      ...createVaultMock("ready"),
      list: async () => ({ ok: true, value: [...values.keys()].map(key => ({
        scope: "all", key, kind: key === provider || key === dedicated ? "provider_api_key" : "integration",
        revision: key === dedicated ? revision : "original", updatedAt: "now",
        ...(key === provider && !personalCloud ? { where: { mode: "only", machines: ["my-mac"] } } : {}),
        ...(key === dedicated ? { where: excludeDedicated ? { mode: "only", machines: [] } : where, keyRevision: (stamp ? "a" : "b").repeat(64), refreshOwner: stamp, withheld: !!where } : {}),
      })) }),
      setWhere: vi.fn(async (items, change) => {
        expect(items).toEqual([{ scope: "all", kind: "provider_api_key", key: provider }]);
        expect(change).toEqual({ machine: "__ade_cloud__", on: true });
        personalCloud = change.on;
        return { ok: true, value: "ok" };
      }),
      get: vi.fn(async (_scope, _kind, key) => ({ ok: true, value: values.get(key) })),
      set: vi.fn(async (_scope, _kind, key, value, options) => {
        expect(options).toMatchObject({ expectedAccountUserId: owner, expectedRevision: key === dedicated ? revision : "original" });
        if (key === dedicated) {
          stamp = options.refreshOwner;
          where = options.where;
        }
        values.set(key, value);
        return { ok: true };
      }),
      remove: vi.fn(async (_scope, _kind, key, options) => {
        expect(options).toEqual({ expectedAccountUserId: owner, expectedRevision: "original" });
        values.delete(key);
        return { ok: true };
      }),
    };
    store.initApiKeyStore(tempRoot, { ...accountStoreOptions(vault), getAccountUserId: () => owner });
    const [blocked] = await keys.listAccountProviderApiKeys();
    expect(blocked.personalCloudAccess?.allowed).toBe(false);
    expect(blocked.cloudReplacementId).toBeUndefined();
    const shared = { provider, where: { mode: "everywhere", machines: [] }, key: "stale-editor" };
    await expect(keys.saveAccountProviderApiKey(shared)).rejects.toMatchObject({ code: "account_change_failed" });
    await expect(keys.removeProviderApiKey(provider)).rejects.toMatchObject({ code: "account_change_failed" });
    expect(vault.set).not.toHaveBeenCalled();
    expect(vault.setWhere).not.toHaveBeenCalled();
    const permission = { provider, credentialId: "personal-cloud-access", allowCloud: true, expectedAccessId: blocked.personalCloudAccess!.id };
    await expect(keys.setProviderApiKeyWhere({ ...permission, expectedAccessId: "stale" })).rejects.toThrow();
    expect(vault.setWhere).not.toHaveBeenCalled();
    const row = await keys.setProviderApiKeyWhere(permission);
    expect(row.personalCloudAccess?.allowed).toBe(true);
    expect(JSON.parse(values.get(meta)!)).toMatchObject({ useForCloudChats: false });
    expect(values.get(primaryMeta)).toBe(previous);
    vault.set.mockClear();
    const input = { provider, credentialId: "cloud-only", expectedCloudReplacementId: row.cloudReplacementId, key: "new-cloud-key" };
    personalCloud = false;
    await expect(keys.saveAccountProviderApiKey(input)).rejects.toMatchObject({ code: "account_change_failed" });
    personalCloud = true;
    excludeDedicated = true;
    await expect(keys.saveAccountProviderApiKey(input)).rejects.toMatchObject({ code: "account_change_failed" });
    excludeDedicated = false;
    owner = "changed";
    await expect(keys.saveAccountProviderApiKey(input)).rejects.toMatchObject({ code: "account_change_failed" });
    owner = "owner";
    revision = "changed";
    await expect(keys.saveAccountProviderApiKey(input)).rejects.toMatchObject({ code: "account_change_failed" });
    expect(vault.set).not.toHaveBeenCalled();
    expect(vault.remove).not.toHaveBeenCalled();
    const [latest] = await keys.listAccountProviderApiKeys();
    const result = await keys.saveAccountProviderApiKey({ ...input, expectedCloudReplacementId: latest.cloudReplacementId });
    expect(result).toMatchObject({ where: { mode: "only", machines: ["__ade_cloud__"] }, useForCloudChats: false });
    expect(values.get(provider)).toBe("personal-key");
    expect(values.get(primaryMeta)).toBe(previous);
    expect(values.get(dedicated)).toBe(input.key);
    expect(values.has(legacy)).toBe(false);
    expect(JSON.parse(values.get(meta)!)).toMatchObject({ useForCloudChats: false, useWhenSignedOut: false, keyVersion: stamp });
    expect(JSON.stringify(result)).not.toMatch(/personal-key|new-cloud-key/);
    expect((await keys.listAccountProviderApiKeys())[0].cloudReplacementId).toBeUndefined();
  });

  it.each(["openai", "antigravity-gemini"] as const)("uses and rejects only the selected %s Cloud generation, then honors revocation", async provider => {
    vi.stubEnv("DAEX_CLOUD_INSTANCE_ID", "1234abc567");
    const store = await import("./apiKeyStore");
    const keys = await import("./accountProviderKeys");
    const dedicated = provider + "#ade-cloud";
    const description = "native-key-summary-" + provider;
    const primaryMeta = JSON.stringify({ useForCloudChats: true, keyVersion: "primary" });
    const values = new Map([
      [provider, "personal-fixture"],
      [description, primaryMeta],
      [dedicated, "cloud-fixture"],
      [description + "#ade-cloud", JSON.stringify({ keyVersion: "cloud" })],
    ]);
    let withheld = false;
    const vault = {
      ...createVaultMock("ready"),
      list: async () => ({ ok: true, value: [...values.keys()].map(key => ({
        scope: "all", kind: key.startsWith("native-key-summary-") ? "integration" : "provider_api_key", key,
        withheld: withheld && key === provider,
      })) }),
      get: vi.fn(async (_scope, _kind, key) => ({ ok: true, value: values.get(key) })),
      set: vi.fn(async (_scope, _kind, key, value) => {
        values.set(key, value);
        return { ok: true };
      }),
    };
    store.initApiKeyStore(tempRoot, accountStoreOptions(vault));
    await store.hydrateApiKeysFromVault();
    expect(store.getApiKey(provider)).toBe("cloud-fixture");
    expect(await keys.listAccountProviderApiKeys()).toMatchObject([{ provider, settingsIssue: "separate_cloud_key", keyVersion: "cloud", useForCloudChats: false }]);
    const reject = (expectedKeyVersion: string) => keys.markProviderApiKeyRejected({ provider, expectedKeyVersion, reason: "invalid_api_key" });
    expect(await reject("primary")).toBe(false);
    expect(await reject("cloud")).toBe(true);
    expect(JSON.parse(values.get(description + "#ade-cloud")!).rejectedAt).toBeTruthy();
    expect(values.get(description)).toBe(primaryMeta);
    withheld = true;
    await store.hydrateApiKeysFromVault();
    expect(store.getApiKey(provider)).toBeNull();
    expect(await keys.listAccountProviderApiKeys()).toMatchObject([{ availableHere: false, availableOnCloud: false }]);
    withheld = false;
    values.delete(dedicated);
    await store.hydrateApiKeysFromVault();
    expect(store.getApiKey(provider)).toBe("personal-fixture");
    expect(await reject("cloud")).toBe(false);
    expect(values.get(description)).toBe(primaryMeta);
  });
});
