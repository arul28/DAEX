import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MCP_REGISTRY_LIMITS, MCP_SECRET_VAULT_KIND, MCP_SERVERS_SETTING_KEY, mcpSecretVaultKey, type McpRegistryServer } from "../../../shared/mcpRegistry";
import type { McpConnectionCheck } from "../../../shared/types/mcpRegistry";
import { desktopMachineVaultService } from "../adeCloud/cloudVaultItems";
import { createMcpRegistryService, type McpRegistryServiceOptions } from "./mcpRegistryService";

let adeHome: string;

beforeEach(() => {
  adeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-mcp-registry-"));
});

afterEach(() => {
  fs.rmSync(adeHome, { recursive: true, force: true });
});

/** The account's settings, in memory: what the brain's store holds for `mcp.servers`. */
function accountSettings(servers: McpRegistryServer[]) {
  let value: unknown = servers;
  /** An edit another computer saves right after the repair's pull and first read. */
  let pendingEdit: ((current: McpRegistryServer[]) => McpRegistryServer[]) | null = null;
  let armed = false;
  const store: NonNullable<McpRegistryServiceOptions["settings"]> = {
    // The repair pulls the account's latest right before it reads the list.
    syncStatus: async () => {
      armed = pendingEdit != null;
      return { ok: true, value: "ready" };
    },
    get: async (_scope, key) => {
      if (key !== MCP_SERVERS_SETTING_KEY) return { ok: true, value: undefined };
      const answer = structuredClone(value);
      if (armed && pendingEdit) {
        value = pendingEdit(structuredClone(value) as McpRegistryServer[]);
        pendingEdit = null;
        armed = false;
      }
      return { ok: true, value: answer };
    },
    set: async (_scope, key, next) => {
      if (key === MCP_SERVERS_SETTING_KEY) value = structuredClone(next);
      return { ok: true, value: null };
    },
  };
  return {
    store,
    saved: () => value as McpRegistryServer[],
    editMeanwhile: (edit: (current: McpRegistryServer[]) => McpRegistryServer[]) => { pendingEdit = edit; },
  };
}

function emptyVault(): McpRegistryServiceOptions["vault"] {
  const items = new Map<string, string>();
  return {
    list: async () => ({ ok: true, value: [] }),
    get: async (_scope, _kind, key) => ({ ok: true, value: items.get(key) ?? null }),
    set: async (_scope, _kind, key, value) => { items.set(key, value); return { ok: true, value: null }; },
    remove: async (_scope, _kind, key) => { items.delete(key); return { ok: true, value: null }; },
  };
}

describe("the MCP registry's transport repair", () => {
  it("rewrites the account's saved transport only after a full handshake, keeping the entry's scope and never undoing an edit saved meanwhile", async () => {
    const where = { mode: "only" as const, machines: ["this-computer"] };
    const saved: McpRegistryServer = {
      name: "ProductHunt", transport: "sse", url: "https://ph.example/mcp", envNames: [], headerNames: [], enabled: true, where,
    };
    const settings = accountSettings([saved]);
    let answer: McpConnectionCheck = { state: "needs-sign-in", transport: "http" };
    const service = createMcpRegistryService({
      adeHome,
      vault: emptyVault(),
      settings: settings.store,
      accountUserId: () => "user_test",
      checkConnection: async () => answer,
      logger: null,
    });

    // A 401 on the HTTP request says nothing about the transport: the saved SSE stays.
    const refused = await service.connections(["ProductHunt"], { force: true });
    expect(refused.ok && refused.value.repaired).toEqual([]);
    expect(settings.saved()[0]?.transport).toBe("sse");

    // A full handshake over HTTP, while another computer adds a server: the
    // repair gives way rather than writing back the list it read first.
    answer = { state: "connected", transport: "http", toolCount: 34, signInOffered: true, toolsNeedingSignIn: 25 };
    settings.editMeanwhile((current) => [...current, { ...saved, name: "Added", transport: "http", url: "https://added.example/mcp", where: undefined }]);
    const raced = await service.connections(["ProductHunt"], { force: true });
    expect(raced.ok && raced.value.repaired).toEqual([]);
    expect(settings.saved().map((server) => server.name)).toEqual(["ProductHunt", "Added"]);

    // The next full handshake repairs it: HTTP now, with its scope and the other server kept.
    const repaired = await service.connections(["ProductHunt"], { force: true });
    expect(repaired.ok && repaired.value.repaired).toEqual(["ProductHunt"]);
    expect(settings.saved()).toEqual([
      { ...saved, transport: "http" },
      expect.objectContaining({ name: "Added" }),
    ]);
  });

  it("does not send a credential to a default workspace when a required header stops syncing", async () => {
    const server: McpRegistryServer = {
      name: "docs", transport: "http", url: "https://docs.example/mcp", envNames: [],
      headerNames: ["Authorization", "X-Workspace-Id"], enabled: true, connectionId: "work",
    };
    const vault = emptyVault();
    const key = (name: string) => mcpSecretVaultKey(server, "header", name);
    const checked: string[] = [];
    const service = createMcpRegistryService({
      adeHome, vault, settings: accountSettings([server]).store,
      checkConnection: async ({ headers }) => {
        checked.push(headers?.["X-Workspace-Id"] ?? "default");
        return { state: "connected", transport: "http", toolCount: 3, signInOffered: false, toolsNeedingSignIn: null };
      },
    });
    await vault.set("all", "secret", key("Authorization"), "user-key");
    await vault.set("all", "secret", key("X-Workspace-Id"), "work");
    await service.connections(["docs"]);
    await vault.remove("all", "secret", key("X-Workspace-Id"));
    const result = await service.connections(["docs"], { force: true });
    expect(checked).toEqual(["work"]);
    expect(result.ok && result.value.connections).toMatchObject([{ state: "failed" }]);
  });

  it("imports only the reviewed provider into a reserved second account without replacing the first", async () => {
    const url = "https://docs.example/mcp";
    const original: McpRegistryServer = {
      name: "docs", transport: "http", url, envNames: [], headerNames: ["Authorization"], enabled: true, connectionId: "old",
    };
    const expected = { ...original, name: "docs-second", connectionId: "new" };
    const pending = { ...expected, enabled: false, pendingSince: Date.now() };
    const vault = emptyVault();
    const key = (server: McpRegistryServer) => mcpSecretVaultKey(server, "header", "Authorization");
    await vault.set("all", "secret", key(original), "first");
    const service = createMcpRegistryService({
      adeHome, vault, settings: accountSettings([original, pending]).store, accountUserId: () => "user_test",
      scan: () => ({
        servers: [
          { name: "docs", transport: "http", url, env: {}, headers: { Authorization: "second" }, providers: ["claude"] },
          { name: "docs", transport: "http", url, env: {}, headers: { Authorization: "other" }, providers: ["copilot"] },
        ],
        skipped: [],
      }),
      logger: null,
    });
    expect((await service.importServer("docs", null, { expected })).ok).toBe(false);
    expect((await service.importServer("docs", null, {
      expected: { ...expected, connectionId: "another" }, provider: "claude",
    })).ok).toBe(false);
    expect(await vault.get("all", "secret", key(expected))).toMatchObject({ value: null });
    expect((await service.importServer("docs", null, { expected, provider: "claude" })).ok).toBe(true);
    expect(await vault.get("all", "secret", key(expected))).toMatchObject({ value: "second" });
    expect(await vault.get("all", "secret", key(original))).toMatchObject({ value: "first" });
  });

  it("imports a server with personal chats still switched off", async () => {
    const service = createMcpRegistryService({
      adeHome,
      vault: emptyVault(),
      settings: accountSettings([]).store,
      accountUserId: () => "user_test",
      scan: () => ({ servers: [{ name: "docs", transport: "http", url: "https://docs.example/mcp", env: {}, headers: {}, providers: ["claude"] }], skipped: [] }),
      logger: null,
    });
    const projects = { mode: "all" as const, projects: [], personalChats: false };
    const imported = await service.importServer("docs", null, { projects });
    expect(imported).toMatchObject({ ok: true, value: { name: "docs", projects } });
  });

  it("allows legacy and documented registration slots in the projectless machine vault while rejecting malformed slots and keeping entries isolated", () => {
    type StoredItem = { scope: string; kind: string; key: string; value: string | null; refreshOwner?: string | null };
    const stored = new Map<string, StoredItem>();
    const whereCalls: Array<{ items: unknown[]; change: unknown; options: unknown }> = [];
    const raw = {
      get: (scope: string, kind: string, key: string) => stored.get(`${scope}:${kind}:${key}`)?.value ?? null,
      set: (scope: string, kind: string, key: string, value: string, options?: { refreshOwner?: string | null }) => {
        stored.set(`${scope}:${kind}:${key}`, { scope, kind, key, value, refreshOwner: options?.refreshOwner });
        return true;
      },
      remove: (scope: string, kind: string, key: string) => stored.delete(`${scope}:${kind}:${key}`),
      list: (scope: string) => [...stored.values()].filter((item) => item.scope === scope),
      setWhere: (items: unknown[], change: unknown, options?: unknown) => {
        whereCalls.push({ items, change, options });
        return true;
      },
      sync: () => "ready",
    };
    const machine = desktopMachineVaultService(raw) as Record<string, (...args: unknown[]) => unknown>;
    const legacy = "mcp/docs/header/Authorization";
    const registered = "mcp/_conn_123/header/Authorization";
    const oauthToken = "mcp/_conn_123/oauth/token";
    const oauthRequired = "mcp/_conn_123/oauth/required";
    const maxLenId = "a".repeat(MCP_REGISTRY_LIMITS.maxNameLength);
    const maxLenKey = `mcp/_${maxLenId}/env/API_KEY`;
    const withheldKey = "mcp/_conn_withheld/oauth/token";

    // Unrelated secret & withheld entry in underlying store.
    stored.set("all:secret:other/private", { scope: "all", kind: MCP_SECRET_VAULT_KIND, key: "other/private", value: "hidden" });
    stored.set(`all:secret:${withheldKey}`, { scope: "all", kind: MCP_SECRET_VAULT_KIND, key: withheldKey, value: null });

    expect(machine.set("all", MCP_SECRET_VAULT_KIND, legacy, "legacy-val")).toBe(true);
    expect(machine.set("all", MCP_SECRET_VAULT_KIND, registered, "reg-val", { refreshOwner: "dev-1" })).toBe(true);
    expect(machine.set("all", MCP_SECRET_VAULT_KIND, oauthToken, "tok-val", { refreshOwner: "dev-1" })).toBe(true);
    expect(machine.set("all", MCP_SECRET_VAULT_KIND, oauthRequired, "https://docs.example/mcp")).toBe(true);
    expect(machine.set("all", MCP_SECRET_VAULT_KIND, maxLenKey, "max-val")).toBe(true);

    // Reads distinguish legacy vs registration slot (no fallback on reused tool name) and preserve withheld nulls.
    expect(machine.get("all", MCP_SECRET_VAULT_KIND, legacy)).toBe("legacy-val");
    expect(machine.get("all", MCP_SECRET_VAULT_KIND, registered)).toBe("reg-val");
    expect(machine.get("all", MCP_SECRET_VAULT_KIND, withheldKey)).toBeNull();
    expect(stored.get(`all:secret:${oauthToken}`)?.refreshOwner).toBe("dev-1");

    // List exposes legacy and registered MCP entries (so pruning sees them), never non-MCP secrets.
    const listedKeys = (machine.list("all") as Array<{ key: string }>).map((item) => item.key);
    expect(listedKeys).toEqual(expect.arrayContaining([legacy, registered, oauthToken, oauthRequired, maxLenKey, withheldKey]));
    expect(listedKeys).not.toContain("other/private");

    // setWhere accepts both legacy and registered slots, and rejects any mixed batch containing an invalid slot.
    const validBatch = [
      { scope: "all", kind: MCP_SECRET_VAULT_KIND, key: legacy },
      { scope: "all", kind: MCP_SECRET_VAULT_KIND, key: registered },
    ];
    expect(machine.setWhere(validBatch, { mode: "all" }, { expectedAccountUserId: "user_1" })).toBe(true);
    expect(whereCalls).toHaveLength(1);
    expect(() => machine.setWhere([
      ...validBatch,
      { scope: "all", kind: MCP_SECRET_VAULT_KIND, key: "mcp/__conn/oauth/token" },
    ], { mode: "all" })).toThrow();
    expect(whereCalls).toHaveLength(1);

    // Removing a registered slot leaves a legacy entry of the same name untouched, and vice versa.
    expect(machine.remove("all", MCP_SECRET_VAULT_KIND, registered)).toBe(true);
    expect(machine.get("all", MCP_SECRET_VAULT_KIND, registered)).toBeNull();
    expect(machine.get("all", MCP_SECRET_VAULT_KIND, legacy)).toBe("legacy-val");

    // Reject malformed registration slots, double underscores, over-length IDs, bad fields, extra segments, wrong scope/kind.
    const rejected = [
      ["all", MCP_SECRET_VAULT_KIND, "mcp/_/oauth/token"],
      ["all", MCP_SECRET_VAULT_KIND, "mcp/__conn_123/oauth/token"],
      ["all", MCP_SECRET_VAULT_KIND, `mcp/_${maxLenId}a/env/API_KEY`],
      ["all", MCP_SECRET_VAULT_KIND, "mcp/_conn_123/oauth/other"],
      ["all", MCP_SECRET_VAULT_KIND, "mcp/_conn_123/header/Authorization/extra"],
      ["all", "integration", oauthToken],
      ["repo:github.com/acme/app", MCP_SECRET_VAULT_KIND, oauthToken],
    ] as const;
    for (const [scope, kind, key] of rejected) {
      expect(() => machine.get(scope, kind, key)).toThrow();
      expect(() => machine.set(scope, kind, key, "v")).toThrow();
      expect(() => machine.remove(scope, kind, key)).toThrow();
    }
  });
});
