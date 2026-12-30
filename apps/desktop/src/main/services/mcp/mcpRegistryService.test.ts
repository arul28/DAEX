import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MCP_SERVERS_SETTING_KEY, mcpSecretVaultKey, type McpRegistryServer } from "../../../shared/mcpRegistry";
import type { McpConnectionCheck } from "../../../shared/types/mcpRegistry";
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
});
