import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  apiConnectionPrefix,
  OPEN_CODE_CONSOLE_BASE_URL,
  type ApiFormat,
  type StoredApiConnection,
} from "../../../shared/apiConnections";
import { DAEX_CLOUD_WHERE_KEY, type WhereScope } from "../../../shared/whereScope";
import { encodeConnectionRoute } from "../../../shared/connectionRoute";
import { nativeKeyEndpoint, nativeKeyRefForVaultItem } from "../../../shared/nativeKeyLink";
import type { AccountVaultBridge } from "../account/accountVaultBridge";
import type { AccountVaultItem } from "../../../shared/types/accountVault";
import { prepareHarnessLaunch, registerHarnessProxyStarter } from "../chat/harnessLaunchPrepare";
import { CLI_CONNECTION_MARKER } from "../chat/harnessPresetConfigHomes";
import { previewHarnessLaunchPlan, resolveLaunchBrain, resolveTrackedCliPreset } from "../chat/harnessPresetLaunch";
import { buildOpenCodeConfig } from "./openCodeConfig";
import {
  __resetOpenCodeApiConnectionsForTests,
  buildOpenCodeApiConnectionProviderBlock,
  configureOpenCodeApiConnections,
  ensureOpenCodeApiConnectionsForLaunch,
  getOpenCodeApiConnectionBaseUrl,
  getOpenCodeApiConnectionProviders,
  isOpenCodeApiConnectionProviderId,
  openCodeApiConnectionProviderId,
  openCodeApiConnectionReadiness,
  openCodeApiConnectionsFingerprint,
  purgeOpenCodeApiConnections,
  scopedApiConnectionForLaunch,
  syncOpenCodeApiConnections,
} from "./openCodeApiConnections";

const UUID_1 = "11111111-1111-4111-8111-111111111111";
const UUID_2 = "22222222-2222-4222-8222-222222222222";

function makeConnection(overrides: Partial<StoredApiConnection> = {}): StoredApiConnection {
  return {
    id: UUID_1,
    name: "Acme Gateway",
    format: "chat",
    baseUrl: "https://api.example.com/v1",
    key: "sk-secret-value-1234",
    headers: [{ name: "X-Tenant", value: "tenant-secret" }],
    where: { mode: "everywhere", machines: [] },
    models: ["gpt-4o", "gpt-4o-mini"],
    ...overrides,
  };
}

function makeFakeVault(initial: Array<{
  key: string;
  value: string | null;
  deleted?: boolean;
  updatedAt?: string;
  scope?: string;
  kind?: string;
}> = []) {
  const rows = new Map<string, {
    scope: string;
    kind: string;
    key: string;
    value: string | null;
    deleted?: boolean;
    updatedAt: string;
  }>();
  for (const row of initial) {
    const scope = row.scope ?? "all";
    const kind = row.kind ?? "integration";
    rows.set(`${scope}\0${kind}\0${row.key}`, {
      scope,
      kind,
      key: row.key,
      value: row.value,
      deleted: row.deleted,
      updatedAt: row.updatedAt ?? "2026-12-28T00:00:00.000Z",
    });
  }
  const syncSpy = vi.fn(async () => ({ ok: true as const, value: "ready" as const }));
  const listSpy = vi.fn(async (scope?: string | null) => {
    const items: AccountVaultItem[] = [...rows.values()]
      .filter((row) => !scope || row.scope === scope)
      .map((row) => ({
        scope: row.scope,
        kind: row.kind,
        key: row.key,
        value: null,
        updatedAt: row.updatedAt,
        ...(row.deleted ? { deleted: true } : {}),
        revision: row.updatedAt,
      }));
    return { ok: true as const, value: items };
  });
  const getSpy = vi.fn(async (scope: string, kind: string, key: string) => {
    const row = rows.get(`${scope}\0${kind}\0${key}`);
    return { ok: true as const, value: row && !row.deleted ? row.value : null };
  });

  const vault: AccountVaultBridge = {
    list: listSpy,
    get: getSpy,
    set: vi.fn(async () => ({ ok: true as const, value: null })),
    remove: vi.fn(async () => ({ ok: true as const, value: null })),
    sync: syncSpy,
  };

  return {
    vault,
    rows,
    syncSpy,
    listSpy,
    getSpy,
    put(conn: StoredApiConnection, updatedAt = "2026-12-28T00:00:01.000Z") {
      rows.set(`all\0integration\0${apiConnectionPrefix}${conn.id}`, {
        scope: "all",
        kind: "integration",
        key: `${apiConnectionPrefix}${conn.id}`,
        value: JSON.stringify(conn),
        updatedAt,
      });
    },
    withhold(id: string, updatedAt = "2026-12-28T00:00:02.000Z") {
      rows.set(`all\0integration\0${apiConnectionPrefix}${id}`, {
        scope: "all",
        kind: "integration",
        key: `${apiConnectionPrefix}${id}`,
        value: null,
        updatedAt,
      });
    },
    tombstone(id: string, updatedAt = "2026-12-28T00:00:03.000Z") {
      rows.set(`all\0integration\0${apiConnectionPrefix}${id}`, {
        scope: "all",
        kind: "integration",
        key: `${apiConnectionPrefix}${id}`,
        value: null,
        deleted: true,
        updatedAt,
      });
    },
  };
}

afterEach(() => {
  __resetOpenCodeApiConnectionsForTests();
});

describe("openCodeApiConnections", () => {
  it("rechecks a linked Pi key for OpenCode and direct launches even when the connection is cached", async () => {
    const { vault, syncSpy } = makeFakeVault();
    const where: WhereScope = { mode: "everywhere", machines: [] };
    const source: AccountVaultItem = {
      scope: "all", kind: "provider_api_key", key: "openrouter#work", keyRevision: "a".repeat(64),
      revision: "source", updatedAt: "source", readable: true, value: null, where,
    };
    const nativeKeyRef = await nativeKeyRefForVaultItem("owner", source.key, source.keyRevision);
    const row = makeConnection({
      ...nativeKeyEndpoint("openrouter"), key: "", headers: [], harnesses: ["codex", "opencode"], nativeKeyRef: nativeKeyRef!,
    });
    const link: AccountVaultItem = {
      scope: "all", kind: "integration", key: apiConnectionPrefix + row.id, value: null,
      revision: "link", updatedAt: "link", readable: true, where,
    };
    vault.list = async () => ({ ok: true, value: [link, { ...source }] });
    let rotating = false;
    vault.get = async (_scope, kind, key) => {
      if (kind === link.kind && key === link.key) return { ok: true, value: JSON.stringify(row) };
      if (kind !== source.kind || key !== source.key) return { ok: true, value: null };
      if (rotating) source.keyRevision = "b".repeat(64);
      return { ok: true, value: rotating ? "replacement" : "approved" };
    };
    let owner = "owner";
    configureOpenCodeApiConnections({
      getAccountVault: () => vault, getAccountUserId: () => owner, getMachineKey: () => "mac", isCloud: () => false,
    });
    const route = { harness: "codex", model: row.models[0]!, id: row.id, revision: link.revision! } as const;
    const providerID = openCodeApiConnectionProviderId(row.id);
    const direct = () => scopedApiConnectionForLaunch(route)?.key;
    const openCode = () => getOpenCodeApiConnectionProviders()[providerID]?.settings?.apiKey;
    await syncOpenCodeApiConnections();
    expect([direct(), openCode()]).toEqual(["approved", "approved"]);
    const preview = previewHarnessLaunchPlan({
      provider: route.harness, model: route.model, presetId: encodeConnectionRoute(route),
    });
    expect(preview).toMatchObject({ status: "ready", env: { ADE_PRESET_API_KEY: "<redacted>" } });
    expect(JSON.stringify(preview)).not.toContain("approved");
    expect(scopedApiConnectionForLaunch({ ...route, harness: "claude" })).toBeNull();
    syncSpy.mockRejectedValueOnce(new Error("offline"));
    await expect(ensureOpenCodeApiConnectionsForLaunch({ providerID, id: route.model })).rejects.toThrow();
    expect([direct(), openCode()]).toEqual([undefined, undefined]);
    source.where = { mode: "only", machines: ["pc"] };
    await syncOpenCodeApiConnections();
    expect([direct(), openCode()]).toEqual([undefined, undefined]);
    source.where = where;
    owner = "different-account";
    await syncOpenCodeApiConnections();
    expect([direct(), openCode()]).toEqual([undefined, undefined]);
    owner = "owner";
    await syncOpenCodeApiConnections();
    expect(direct()).toBe("approved");
    rotating = true;
    await syncOpenCodeApiConnections();
    expect([direct(), openCode()]).toEqual([undefined, undefined]);
    await syncOpenCodeApiConnections();
    expect([direct(), openCode()]).toEqual([undefined, undefined]);
  });

  it("binds the exact approved key and model for Chat and CLI without registering an OpenCode provider or starting a proxy", async () => {
    const fake = makeFakeVault();
    const revision = "2026-12-29T00:00:00.000Z";
    const model = "vendor/claude-opus-4.5";
    const row = makeConnection({
      harnesses: ["claude", "codex", "copilot"], baseUrl: "https://openrouter.ai/api/v1", headers: [],
      models: [model, "vendor/other"], modelsByHarness: { codex: [model], claude: [model] },
    });
    fake.put(row, revision);
    let separate = false;
    configureOpenCodeApiConnections({
      getAccountVault: () => fake.vault, getAccountUserId: () => "owner", getMachineKey: () => "machine-a",
      isCloud: () => false, isKeptSeparate: () => separate,
    });
    const pick = (provider: "claude" | "codex" | "copilot", selected = model) => ({
      provider, model: selected, presetId: encodeConnectionRoute({ harness: provider, id: row.id, revision, model: selected }),
    });
    const dry = { writeConfig: false };
    const starter = vi.fn(async () => {});
    const unregister = registerHarnessProxyStarter(starter);
    try {
      for (const provider of ["claude", "codex", "copilot"] as const) {
        const args = pick(provider);
        await prepareHarnessLaunch(args);
        expect(resolveLaunchBrain(args, dry)).toMatchObject({ ...args, status: "ready", route: { kind: "direct" } });
        expect(JSON.stringify(previewHarnessLaunchPlan(args))).not.toContain(row.key);
      }
      expect(starter).not.toHaveBeenCalled();
      expect(getOpenCodeApiConnectionProviders()).toEqual({});
      expect(resolveTrackedCliPreset("claude", pick("claude"), dry)?.preset?.env).toMatchObject({
        ANTHROPIC_BASE_URL: "https://openrouter.ai/api", ANTHROPIC_AUTH_TOKEN: row.key,
        ANTHROPIC_API_KEY: "", ANTHROPIC_MODEL: model, CLAUDE_CODE_SUBAGENT_MODEL: model,
      });
      const codex = pick("codex");
      expect(resolveTrackedCliPreset("codex", codex, dry)?.preset?.env).toMatchObject({ ADE_PRESET_API_KEY: row.key });
      expect(resolveLaunchBrain(pick("copilot"), dry)).toMatchObject({
        env: { COPILOT_PROVIDER_BASE_URL: row.baseUrl, COPILOT_PROVIDER_API_KEY: row.key, COPILOT_PROVIDER_WIRE_MODEL: model },
      });
      expect(() => resolveTrackedCliPreset("copilot", pick("copilot"), dry)).toThrow(/chat/);
      expect(() => resolveTrackedCliPreset("claude", codex, dry)).toThrow();
      for (const harness of ["claude", "codex"] as const) {
        const excluded = pick(harness, "vendor/other");
        expect(scopedApiConnectionForLaunch({ harness, id: row.id, revision, model: excluded.model })).toBeNull();
        expect(() => resolveTrackedCliPreset(harness, excluded, dry)).toThrow();
      }
      const draft = { ...codex };
      const pending = prepareHarnessLaunch(draft);
      Object.assign(draft, pick("claude"));
      await expect(pending).rejects.toThrow();
      for (const mismatch of [{ model: "other" }, { credentialId: "default" }, { instanceId: "other" }, { presetId: codex.presetId + "=" }]) {
        expect(() => resolveTrackedCliPreset("codex", { ...codex, ...mismatch }, dry)).toThrow();
      }
      separate = true;
      expect(() => resolveTrackedCliPreset("codex", codex, dry)).toThrow();
      separate = false;
      fake.syncSpy.mockRejectedValueOnce(new Error("offline"));
      await expect(prepareHarnessLaunch(codex)).rejects.toThrow();
      expect(() => resolveTrackedCliPreset("codex", codex, dry)).toThrow();
      await prepareHarnessLaunch(codex);
      fake.put({ ...row, key: "replacement" }, "2026-12-29T00:00:01.000Z");
      await expect(prepareHarnessLaunch(codex)).rejects.toThrow();
      expect(() => resolveTrackedCliPreset("codex", codex, dry)).toThrow();
    } finally {
      unregister();
    }
  });

  it("marks direct transcript homes without storing a payer or letting a damaged marker fall back to native login", async () => {
    const fake = makeFakeVault();
    const row = makeConnection({
      baseUrl: "https://openrouter.ai/api/v1", headers: [], harnesses: ["claude", "codex"],
    });
    fake.put(row, "approved");
    configureOpenCodeApiConnections({
      getAccountVault: () => fake.vault, getAccountUserId: () => "owner", getMachineKey: () => "machine-a", isCloud: () => false,
    });
    const adeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-direct-home-"));
    try {
      for (const provider of ["claude", "codex"] as const) {
        const model = row.models[0]!;
        const presetId = encodeConnectionRoute({ harness: provider, id: row.id, revision: "approved", model });
        const args = { provider, presetId, model };
        await prepareHarnessLaunch(args);
        const preview = resolveLaunchBrain(args, { adeHome, writeConfig: false });
        if (preview?.status !== "ready") throw new Error("Expected a direct plan");
        const home = preview.env[provider === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME"]!;
        const marker = path.join(home, CLI_CONNECTION_MARKER);
        expect(fs.existsSync(home)).toBe(false);
        expect(resolveLaunchBrain(args, { adeHome })?.status).toBe("ready");
        expect(fs.readFileSync(marker, "utf8")).toBe("");
        expect(resolveTrackedCliPreset(provider, args, { adeHome })?.model).toBe(model);
        fs.writeFileSync(marker, "damaged");
        expect(() => resolveTrackedCliPreset(provider, args, { adeHome })).toThrow();
        expect(fs.readFileSync(marker, "utf8")).toBe("damaged");
      }
    } finally {
      fs.rmSync(adeHome, { recursive: true, force: true });
    }
  });

  it.each([
    ["azure-chat", "completions", "openai-chat"],
    ["azure-responses", "responses", "openai-responses"],
  ] as const)("pins Copilot Chat to the Azure v1 deployment for %s", async (format, wireApi, protocol) => {
    const fake = makeFakeVault();
    const origin = "https://my-resource.openai.azure.com";
    const model = "Team-Deployment-01";
    const row = makeConnection({ format, baseUrl: origin + "/openai/v1", headers: [], harnesses: ["copilot"], models: [model] });
    configureOpenCodeApiConnections({
      getAccountVault: () => fake.vault, getAccountUserId: () => "owner", getMachineKey: () => "machine-a", isCloud: () => false,
    });
    const pick = (revision: string) => ({
      provider: "copilot", model, presetId: encodeConnectionRoute({ harness: "copilot", id: row.id, revision, model }),
    });
    fake.put(row, "approved");
    const args = pick("approved");
    await prepareHarnessLaunch(args);
    const plan = resolveLaunchBrain(args, { writeConfig: false });
    expect(plan).toMatchObject({ status: "ready", model, route: { kind: "direct", protocol, baseUrl: row.baseUrl } });
    expect(plan?.status === "ready" && plan.env).toEqual({
      COPILOT_PROVIDER_TYPE: "azure", COPILOT_PROVIDER_BASE_URL: origin, COPILOT_PROVIDER_API_KEY: row.key,
      COPILOT_PROVIDER_WIRE_API: wireApi, COPILOT_PROVIDER_WIRE_MODEL: model, COPILOT_MODEL: model,
    });
    expect(() => resolveTrackedCliPreset("copilot", args, { writeConfig: false })).toThrow(/chat/i);
    fake.put({ ...row, headers: [{ name: "X-Tenant", value: "fixture" }] }, "headers");
    await expect(prepareHarnessLaunch(pick("headers"))).rejects.toThrow();
    fake.put({ ...row, baseUrl: origin + "/tenant/openai/v1" }, "other");
    await expect(prepareHarnessLaunch(pick("other"))).rejects.toThrow();
  });

  it("refuses a replacement that arrived between listing the approved revision and reading its secret", async () => {
    const fake = makeFakeVault();
    const row = makeConnection({ format: "responses", headers: [], harnesses: ["codex"] });
    fake.put(row, "first");
    fake.getSpy.mockImplementationOnce(async () => {
      const replacement = { ...row, key: "replacement" };
      fake.put(replacement, "second");
      return { ok: true as const, value: JSON.stringify(replacement) };
    });
    configureOpenCodeApiConnections({
      getAccountVault: () => fake.vault, getAccountUserId: () => "owner", getMachineKey: () => null, isCloud: () => true,
    });
    const presetId = encodeConnectionRoute({ harness: "codex", id: row.id, model: row.models[0]!, revision: "first" });
    await expect(prepareHarnessLaunch({ provider: "codex", presetId })).rejects.toThrow();
    expect(() => resolveTrackedCliPreset("codex", { presetId }, { writeConfig: false })).toThrow();
  });

  it("withdraws the generic provider when the same key is explicitly assigned to a paid Console channel", async () => {
    const fake = makeFakeVault();
    const model = "opencode/opencode-go/glm-5.4";
    const row = makeConnection({
      baseUrl: OPEN_CODE_CONSOLE_BASE_URL, headers: [], harnesses: ["opencode"], models: [model],
    });
    configureOpenCodeApiConnections({
      getAccountVault: () => fake.vault, getAccountUserId: () => "owner", isCloud: () => true,
    });
    const providerID = openCodeApiConnectionProviderId(row.id);
    const choice = { id: `api:${row.id}`, source: "opencode-go", keyVersion: "chosen" } as const;
    const selection = { harness: "opencode", model, openCodeSelection: choice, connectionKeyVersion: "chosen" } as const;
    // A matching address and model alone must never activate a paid channel.
    fake.put(row, "ordinary");
    await syncOpenCodeApiConnections({ pullVault: true });
    expect(getOpenCodeApiConnectionProviders()[providerID]).toBeDefined();
    expect(scopedApiConnectionForLaunch({
      ...selection, openCodeSelection: { ...choice, keyVersion: "ordinary" }, connectionKeyVersion: "ordinary",
    })).toBeNull();

    fake.put({ ...row, openCodeConsole: true }, "chosen");
    await syncOpenCodeApiConnections({ pullVault: true });
    expect(getOpenCodeApiConnectionProviders()).toEqual({});
    expect(getOpenCodeApiConnectionBaseUrl(providerID)).toBeNull();
    expect(scopedApiConnectionForLaunch(selection)?.key).toBe(row.key);
    expect(scopedApiConnectionForLaunch({ ...selection, connectionKeyVersion: "ordinary" })).toBeNull();
    expect(scopedApiConnectionForLaunch({ ...selection, openCodeSelection: { ...choice, source: "opencode" } })).toBeNull();
    expect(scopedApiConnectionForLaunch({ harness: "copilot", id: row.id, revision: "chosen", model })).toBeNull();
  });

  it("routes all 8 API formats to the exact pinned OpenCode 2.6.7 provider adapters", () => {
    const cases: Array<{
      format: ApiFormat;
      baseUrl: string;
      key: string;
      expectedPackage: string;
      expectedBaseURL: string;
      expectedApiKey: string;
    }> = [
      {
        format: "chat",
        baseUrl: "https://api.example.com/v1/",
        key: "sk-chat",
        expectedPackage: "@opencode/ai/providers/openai-compatible",
        expectedBaseURL: "https://api.example.com/v1",
        expectedApiKey: "sk-chat",
      },
      {
        format: "responses",
        baseUrl: "https://api.openai.com/v1",
        key: "sk-resp",
        expectedPackage: "@opencode/ai/providers/openai-compatible/responses",
        expectedBaseURL: "https://api.openai.com/v1",
        expectedApiKey: "sk-resp",
      },
      {
        format: "anthropic",
        baseUrl: "https://api.anthropic.com/v1/",
        key: "sk-ant",
        expectedPackage: "@opencode/ai/providers/anthropic-compatible",
        expectedBaseURL: "https://api.anthropic.com/v1",
        expectedApiKey: "sk-ant",
      },
      {
        format: "gemini",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta/",
        key: "AIza-test",
        expectedPackage: "@opencode/ai/providers/google",
        expectedBaseURL: "https://generativelanguage.googleapis.com/v1beta",
        expectedApiKey: "AIza-test",
      },
      {
        format: "azure-chat",
        baseUrl: "https://my-res.openai.azure.com/openai/v1",
        key: "az-key",
        expectedPackage: "@opencode/ai/providers/azure/chat",
        // OpenCode's azure provider appends `/v1` for `.openai.azure.com` hosts.
        expectedBaseURL: "https://my-res.openai.azure.com/openai",
        expectedApiKey: "az-key",
      },
      {
        format: "azure-responses",
        baseUrl: "https://my-res.openai.azure.com/openai/v1/",
        key: "az-resp-key",
        expectedPackage: "@opencode/ai/providers/azure/responses",
        expectedBaseURL: "https://my-res.openai.azure.com/openai",
        expectedApiKey: "az-resp-key",
      },
      {
        format: "ollama",
        baseUrl: "http://localhost:11434",
        key: "",
        expectedPackage: "@opencode/ai/providers/openai-compatible",
        expectedBaseURL: "http://localhost:11434/v1",
        expectedApiKey: "",
      },
      {
        format: "lmstudio",
        baseUrl: "http://localhost:1234/v1/",
        key: "",
        expectedPackage: "@opencode/ai/providers/openai-compatible",
        expectedBaseURL: "http://localhost:1234/v1",
        expectedApiKey: "",
      },
    ];

    for (const tc of cases) {
      const block = buildOpenCodeApiConnectionProviderBlock(makeConnection({
        format: tc.format,
        baseUrl: tc.baseUrl,
        key: tc.key,
        headers: tc.key ? [{ name: "X-Custom", value: "v1" }] : [],
        where: tc.baseUrl.includes("localhost")
          ? { mode: "only", machines: ["machine-a"] }
          : { mode: "everywhere", machines: [] },
      }));
      expect(block.package, tc.format).toBe(tc.expectedPackage);
      expect(block.settings?.baseURL, tc.format).toBe(tc.expectedBaseURL);
      expect(block.settings?.apiKey, tc.format).toBe(tc.expectedApiKey);
      expect(block.models, tc.format).toEqual({
        "gpt-4o": { name: "gpt-4o" },
        "gpt-4o-mini": { name: "gpt-4o-mini" },
      });
      if (tc.key) expect(block.headers).toEqual({ "X-Custom": "v1" });
      else expect(block.headers).toBeUndefined();
    }

    // Non-`.openai.azure.com` hosts (e.g. Azure AI Foundry) keep their full path intact.
    const foundry = buildOpenCodeApiConnectionProviderBlock(makeConnection({
      format: "azure-responses",
      baseUrl: "https://my-res.services.ai.azure.com/openai/v1",
    }));
    expect(foundry.settings?.baseURL).toBe("https://my-res.services.ai.azure.com/openai/v1");
  });

  it("uses stable daex-<uuid> provider ids and injects them into buildOpenCodeConfig", async () => {
    const fake = makeFakeVault();
    const conn = makeConnection();
    fake.put(conn);

    configureOpenCodeApiConnections({
      getAccountVault: () => fake.vault,
      getAccountUserId: () => "user-a",
      getMachineKey: () => "machine-a",
      isCloud: () => false,
    });
    // Zero startup fetches on configure.
    expect(fake.listSpy).not.toHaveBeenCalled();
    expect(fake.syncSpy).not.toHaveBeenCalled();

    const result = await syncOpenCodeApiConnections({ pullVault: false });
    expect(result).toEqual({ ok: true, changed: true, count: 1 });
    expect(fake.syncSpy).not.toHaveBeenCalled();

    const pid = openCodeApiConnectionProviderId(UUID_1);
    expect(pid).toBe(`daex-${UUID_1}`);
    expect(isOpenCodeApiConnectionProviderId(pid)).toBe(true);
    expect(isOpenCodeApiConnectionProviderId("openai")).toBe(false);
    expect(getOpenCodeApiConnectionBaseUrl(pid)).toBe("https://api.example.com/v1");

    const config = buildOpenCodeConfig({ projectConfig: {} as never });
    const providers = config.providers as Record<string, { name?: string; package?: string; settings?: Record<string, unknown>; headers?: Record<string, string> }>;
    expect(providers[pid]).toMatchObject({
      name: "Acme Gateway",
      package: "@opencode/ai/providers/openai-compatible",
      settings: {
        baseURL: "https://api.example.com/v1",
        apiKey: "sk-secret-value-1234",
      },
      headers: { "X-Tenant": "tenant-secret" },
    });
  });

  it("honors key/header rotation, relay withheld, local where scope, deletion, sign-out and account switch", async () => {
    const fake = makeFakeVault();
    let userId: string | null = "user-a";
    let isCloud = false;
    let machineKey: string | null = "machine-a";

    fake.put(makeConnection({ id: UUID_1, key: "sk-initial" }));
    configureOpenCodeApiConnections({
      getAccountVault: () => fake.vault,
      getAccountUserId: () => userId,
      getMachineKey: () => machineKey,
      isCloud: () => isCloud,
    });

    await syncOpenCodeApiConnections();
    const fp1 = openCodeApiConnectionsFingerprint();
    expect(fp1).not.toContain("sk-initial");
    expect(Object.keys(getOpenCodeApiConnectionProviders())).toEqual([`daex-${UUID_1}`]);

    // Key rotation updates provider block and changes fingerprint.
    fake.put(makeConnection({ id: UUID_1, key: "sk-rotated" }));
    const rotated = await syncOpenCodeApiConnections();
    expect(rotated).toEqual({ ok: true, changed: true, count: 1 });
    expect(openCodeApiConnectionsFingerprint()).not.toBe(fp1);
    expect(getOpenCodeApiConnectionProviders()[`daex-${UUID_1}`]?.settings?.apiKey).toBe("sk-rotated");

    // Relay withheld (`value: null`) immediately removes the provider.
    fake.withhold(UUID_1);
    const withheld = await syncOpenCodeApiConnections();
    expect(withheld).toEqual({ ok: true, changed: true, count: 0 });
    expect(getOpenCodeApiConnectionProviders()).toEqual({});

    // Local `where` scope excluding this computer or DAEX Cloud is also honored immediately.
    const cloudOnlyWhere: WhereScope = { mode: "only", machines: [DAEX_CLOUD_WHERE_KEY] };
    fake.put(makeConnection({ id: UUID_1, where: cloudOnlyWhere }));
    await syncOpenCodeApiConnections();
    expect(getOpenCodeApiConnectionProviders()).toEqual({});
    expect(await openCodeApiConnectionReadiness(`opencode/daex-${UUID_1}/gpt-4o`)).toBe("missing");

    // Same connection becomes active on DAEX Cloud.
    isCloud = true;
    await syncOpenCodeApiConnections();
    expect(Object.keys(getOpenCodeApiConnectionProviders())).toEqual([`daex-${UUID_1}`]);
    expect(await openCodeApiConnectionReadiness(`opencode/daex-${UUID_1}/gpt-4o`)).toBe("ready");

    expect(await openCodeApiConnectionReadiness(`opencode/daex-${UUID_1}/other`)).toBe("missing");
    expect(await openCodeApiConnectionReadiness("opencode/openrouter/gpt-4o")).toBe("missing");

    // Tombstone deletion removes the provider.
    fake.tombstone(UUID_1);
    const deleted = await syncOpenCodeApiConnections();
    expect(deleted).toEqual({ ok: true, changed: true, count: 0 });
    expect(getOpenCodeApiConnectionProviders()).toEqual({});

    // Re-add for user-a, then switch to user-b -> user-a's connection is purged and user-b's loads.
    isCloud = false;
    machineKey = "machine-a";
    fake.put(makeConnection({ id: UUID_1, name: "User A" }));
    await syncOpenCodeApiConnections();
    expect(Object.keys(getOpenCodeApiConnectionProviders())).toEqual([`daex-${UUID_1}`]);

    userId = "user-b";
    // Synchronous ownership check drops user-a immediately even before sync runs.
    expect(getOpenCodeApiConnectionProviders()).toEqual({});
    fake.rows.clear();
    fake.put(makeConnection({ id: UUID_2, name: "User B" }));
    const switched = await syncOpenCodeApiConnections();
    expect(switched).toEqual({ ok: true, changed: true, count: 1 });
    expect(Object.keys(getOpenCodeApiConnectionProviders())).toEqual([`daex-${UUID_2}`]);

    // Sign-out purges everything immediately.
    userId = null;
    purgeOpenCodeApiConnections();
    expect(getOpenCodeApiConnectionProviders()).toEqual({});
  });

  it("pulls from relay on launch only when a requested daex-<uuid> connection is not yet cached locally", async () => {
    const fake = makeFakeVault();
    configureOpenCodeApiConnections({
      getAccountVault: () => fake.vault,
      getAccountUserId: () => "user-a",
      getMachineKey: () => "machine-a",
      isCloud: () => false,
    });

    // Non-daex provider launch reads local vault once without pulling relay.
    await ensureOpenCodeApiConnectionsForLaunch({ providerID: "openai", id: "gpt-4o" });
    expect(fake.syncSpy).not.toHaveBeenCalled();

    // Requesting an uncached daex-<uuid> pulls from relay to pick up remote additions.
    fake.syncSpy.mockImplementationOnce(async () => {
      fake.put(makeConnection({ id: UUID_1 }));
      return { ok: true as const, value: "ready" as const };
    });
    const requested = { providerID: `daex-${UUID_1}`, id: "gpt-4o" };
    await ensureOpenCodeApiConnectionsForLaunch(requested);
    expect(fake.syncSpy).toHaveBeenCalledTimes(1);
    expect(Object.keys(getOpenCodeApiConnectionProviders())).toEqual([`daex-${UUID_1}`]);

    // Subsequent launch for the already-present UUID does NOT pull the relay again.
    await ensureOpenCodeApiConnectionsForLaunch(requested);
    expect(fake.syncSpy).toHaveBeenCalledTimes(1);
    await expect(ensureOpenCodeApiConnectionsForLaunch({ ...requested, id: "removed" })).rejects.toThrow();
    fake.syncSpy.mockImplementationOnce(async () => {
      fake.put(makeConnection({ models: ["new/model"] }));
      return { ok: true as const, value: "ready" as const };
    });
    await ensureOpenCodeApiConnectionsForLaunch({ ...requested, id: "new/model" });
    await expect(ensureOpenCodeApiConnectionsForLaunch(requested)).rejects.toThrow();
  });

  it("calls a model missing only when the account just answered, and pulls again however recent the last pull was", async () => {
    const model = `opencode/daex-${UUID_1}/gpt-4o`;
    // A new Cloud computer checks before any project bound the vault.
    expect(await openCodeApiConnectionReadiness(model)).toBe("unknown");

    const fake = makeFakeVault();
    configureOpenCodeApiConnections({
      getAccountVault: () => fake.vault,
      getAccountUserId: () => "user-a",
      getMachineKey: () => null,
      isCloud: () => true,
    });
    fake.syncSpy.mockResolvedValueOnce({ ok: true, value: "failed" } as never);
    expect(await openCodeApiConnectionReadiness(model)).toBe("unknown");
    expect(await openCodeApiConnectionReadiness(model)).toBe("missing");

    // Saved while a shared pull was already running: that pull ends without it.
    fake.syncSpy.mockClear();
    fake.syncSpy.mockResolvedValueOnce({ ok: true, value: "ready" });
    fake.syncSpy.mockImplementationOnce(async () => {
      fake.put(makeConnection({ id: UUID_1 }));
      return { ok: true as const, value: "ready" as const };
    });
    expect(await openCodeApiConnectionReadiness(model)).toBe("ready");
    // Never a freshness window: a pull from seconds ago can predate the save.
    expect(fake.syncSpy.mock.calls).toEqual([[], []]);
  });

  it("reads vault.get in bounded parallel (never serial) and never keeps stale credentials on same-revision withhold", async () => {
    const count = 20;
    const ids = Array.from({ length: count }, (_, idx) =>
      `00000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
    );
    const fake = makeFakeVault();
    for (const id of ids) {
      fake.put(makeConnection({ id, name: `Conn ${id.slice(-2)}` }), "2026-12-28T00:00:01.000Z");
    }

    let inFlight = 0;
    let peakInFlight = 0;
    const baseGet = fake.vault.get;
    fake.vault.get = vi.fn(async (scope, kind, key) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      try {
        return await baseGet(scope, kind, key);
      } finally {
        inFlight -= 1;
      }
    });

    configureOpenCodeApiConnections({
      getAccountVault: () => fake.vault,
      getAccountUserId: () => "user-a",
      getMachineKey: () => "machine-a",
      isCloud: () => false,
    });

    const first = await syncOpenCodeApiConnections();
    expect(first).toEqual({ ok: true, changed: true, count });
    expect(peakInFlight).toBeGreaterThan(1);
    expect(peakInFlight).toBeLessThanOrEqual(8);

    // Same-revision withhold (changedAtSameStamp): standard AccountVaultBridge omits
    // `readable`/`withheld`, so resync still catches `value: null` with zero stale credentials.
    fake.withhold(ids[0]!, "2026-12-28T00:00:01.000Z");
    const afterWithhold = await syncOpenCodeApiConnections();
    expect(afterWithhold).toEqual({ ok: true, changed: true, count: count - 1 });
    expect(getOpenCodeApiConnectionProviders()[`daex-${ids[0]}`]).toBeUndefined();
  });

  it("skips vault.get for unchanged readable revisions and honors current item where, keptSeparate, and withheld", async () => {
    let keptSeparate = false;
    type MetaRow = {
      scope: string;
      kind: string;
      key: string;
      value: string | null;
      updatedAt: string;
      revision: string;
      readable: boolean;
      withheld?: boolean;
      where?: WhereScope | null;
    };
    const rows = new Map<string, MetaRow>();
    const setRow = (
      conn: StoredApiConnection,
      revision: string,
      meta: Partial<Pick<MetaRow, "readable" | "withheld" | "where">> = {},
    ) => {
      rows.set(conn.id, {
        scope: "all",
        kind: "integration",
        key: `${apiConnectionPrefix}${conn.id}`,
        value: meta.readable === false || meta.withheld ? null : JSON.stringify(conn),
        updatedAt: revision,
        revision,
        readable: meta.readable ?? true,
        ...(meta.withheld ? { withheld: true } : {}),
        ...(Object.prototype.hasOwnProperty.call(meta, "where") ? { where: meta.where } : {}),
      });
    };

    const getSpy = vi.fn(async (_scope: string, _kind: string, key: string) => {
      const id = key.slice(apiConnectionPrefix.length);
      const row = rows.get(id);
      return { ok: true as const, value: row && !row.withheld && row.readable ? row.value : null };
    });
    const vault: AccountVaultBridge = {
      list: vi.fn(async () => ({
        ok: true as const,
        value: [...rows.values()].map((row) => ({
          scope: row.scope,
          kind: row.kind,
          key: row.key,
          value: null,
          updatedAt: row.updatedAt,
          revision: row.revision,
          readable: row.readable,
          ...(row.withheld ? { withheld: true } : {}),
          ...(Object.prototype.hasOwnProperty.call(row, "where") ? { where: row.where } : {}),
        })) as AccountVaultItem[],
      })),
      get: getSpy,
      set: vi.fn(async () => ({ ok: true as const, value: null })),
      remove: vi.fn(async () => ({ ok: true as const, value: null })),
      sync: vi.fn(async () => ({ ok: true as const, value: "ready" as const })),
    };

    // Stored JSON says only machine-b, while vault row's current `where` grants machine-a (after setWhere).
    const conn1 = makeConnection({ id: UUID_1, where: { mode: "only", machines: ["machine-b"] } });
    const conn2 = makeConnection({ id: UUID_2, where: { mode: "everywhere", machines: [] } });
    setRow(conn1, "rev-1", { where: { mode: "only", machines: ["machine-a", "machine-b"] } });
    setRow(conn2, "rev-2", { where: null });

    configureOpenCodeApiConnections({
      getAccountVault: () => vault,
      getAccountUserId: () => "user-a",
      getMachineKey: () => "machine-a",
      isCloud: () => false,
      isKeptSeparate: () => keptSeparate,
    });

    await syncOpenCodeApiConnections();
    expect(getSpy).toHaveBeenCalledTimes(2);
    expect(Object.keys(getOpenCodeApiConnectionProviders()).sort()).toEqual([`daex-${UUID_1}`, `daex-${UUID_2}`]);

    // Unchanged readable revisions make ZERO additional vault.get calls.
    getSpy.mockClear();
    const unchanged = await syncOpenCodeApiConnections();
    expect(unchanged).toEqual({ ok: true, changed: false, count: 2 });
    expect(getSpy).not.toHaveBeenCalled();

    // Turning on keptSeparate drops `everywhere` conn2 while keeping `only` conn1 that explicitly names machine-a.
    keptSeparate = true;
    const separateRes = await syncOpenCodeApiConnections();
    expect(separateRes).toEqual({ ok: true, changed: true, count: 1 });
    expect(Object.keys(getOpenCodeApiConnectionProviders())).toEqual([`daex-${UUID_1}`]);
    expect(getSpy).not.toHaveBeenCalled();

    // Turning off keptSeparate and withholding conn1 at the SAME revision drops conn1 with zero vault.get calls.
    keptSeparate = false;
    setRow(conn1, "rev-1", { readable: false, withheld: true });
    const withheldRes = await syncOpenCodeApiConnections();
    expect(withheldRes).toEqual({ ok: true, changed: true, count: 1 });
    expect(Object.keys(getOpenCodeApiConnectionProviders())).toEqual([`daex-${UUID_2}`]);
    expect(getSpy).not.toHaveBeenCalled();

    // Rotating conn2 advances its revision and fetches ONLY conn2.
    setRow(makeConnection({ id: UUID_2, key: "sk-rotated-2" }), "rev-3", { where: null });
    const rotatedRes = await syncOpenCodeApiConnections();
    expect(rotatedRes).toEqual({ ok: true, changed: true, count: 1 });
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(getOpenCodeApiConnectionProviders()[`daex-${UUID_2}`]?.settings?.apiKey).toBe("sk-rotated-2");
  });

  it("redacts raw error.message values from warning logs", async () => {
    const warnings: Array<{ event: string; meta?: Record<string, unknown> }> = [];
    const logger = {
      info: vi.fn(),
      warn: vi.fn((event: string, meta?: Record<string, unknown>) => {
        warnings.push({ event, meta });
      }),
    };
    const secret = "sk-never-log-this-secret-9999";
    const vault: AccountVaultBridge = {
      list: vi.fn(async () => {
        throw new Error(`vault read failed with ${secret}`);
      }),
      get: vi.fn(async () => ({ ok: true as const, value: null })),
      set: vi.fn(async () => ({ ok: true as const, value: null })),
      remove: vi.fn(async () => ({ ok: true as const, value: null })),
      sync: vi.fn(async () => {
        throw new Error(`pull failed with ${secret}`);
      }),
    };

    configureOpenCodeApiConnections({
      getAccountVault: () => vault,
      getAccountUserId: () => "user-a",
      getMachineKey: () => "machine-a",
      isCloud: () => false,
      logger,
    });

    const result = await syncOpenCodeApiConnections({ pullVault: true });
    expect(result.ok).toBe(false);
    expect(warnings.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(warnings)).not.toContain(secret);
    expect(JSON.stringify(warnings)).not.toContain("vault read failed");
  });
});
