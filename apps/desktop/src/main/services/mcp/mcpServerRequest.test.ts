import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ACCOUNT_SCOPE_ALL } from "../../../shared/accountSettingsScope";
import { MCP_SECRET_VAULT_KIND, MCP_SERVERS_SETTING_KEY, mcpSecretVaultKey, normalizeMcpRegistry } from "../../../shared/mcpRegistry";
import { MCP_SERVER_APPROVE_QUESTION_ID, MCP_SERVER_APPROVE_VALUE, MCP_SERVER_COMPUTER_QUESTION_ID, MCP_SERVER_PROJECT_QUESTION_ID, mcpServerSecretQuestionId } from "../../../shared/mcpServerRequest";
import { isUserOnlyConsentCard } from "../../../shared/types/macDesktop";
import type { CardRequestChatInput } from "../chat/chatCardRequest";
import { createMcpRegistryService } from "./mcpRegistryService";
import {
  listMcpRegistry,
  mcpRegistryVaultFromStore,
  requestMcpServer,
  requestMcpServerRemoval,
  type McpRegistrySettingsStore,
  type McpRegistryVaultStore,
} from "./mcpServerRequest";

const LIST_KEY = `${ACCOUNT_SCOPE_ALL}\u0000${MCP_SERVERS_SETTING_KEY}`;
const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

/** The account's settings rows; `sync` stands in for the pull from the account. */
function accountSettings(sync: (rows: Map<string, unknown>) => Promise<"ready" | "unavailable" | "failed">) {
  const rows = new Map<string, unknown>();
  const store: McpRegistrySettingsStore = {
    get: (scope, key) => rows.get(`${scope}\u0000${key}`),
    set: (scope, key, value) => {
      rows.set(`${scope}\u0000${key}`, value);
      return true;
    },
    remove: (scope, key) => rows.delete(`${scope}\u0000${key}`),
    sync: () => sync(rows),
  };
  return { rows, store };
}

function accountVault(): McpRegistryVaultStore {
  const items = new Map<string, string>();
  const id = (scope: string, kind: string, key: string) => `${scope}\u0000${kind}\u0000${key}`;
  return {
    list: () => [...items.keys()].map((entry) => {
      const [scope, kind, key] = entry.split("\u0000") as [string, string, string];
      return { scope, kind, key, updatedAt: "2026-11-04T00:00:00.000Z", refreshOwner: null };
    }),
    get: (scope, kind, key) => items.get(id(scope, kind, key)) ?? null,
    set: (scope, kind, key, value) => {
      items.set(id(scope, kind, key), value);
      return true;
    },
    remove: (scope, kind, key) => items.delete(id(scope, kind, key)),
  };
}

function deps(settings: McpRegistrySettingsStore) {
  const adeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-mcp-request-"));
  homes.push(adeHome);
  const vault = accountVault();
  const noScan = () => ({ servers: [], skipped: [] });
  return {
    settings,
    vault,
    registry: createMcpRegistryService({
      vault: mcpRegistryVaultFromStore(() => vault),
      adeHome,
      scan: noScan,
      commandExists: () => true,
    }),
    scanConfigs: noScan,
    projectRoot: null,
  };
}

/** The person presses Add. A refused save keeps the card open until it times out, as the chat service does. */
function personApproves(refusals: unknown[], typed: Record<string, string[]> = {}): CardRequestChatInput {
  return async (input) => {
    const answers = { [MCP_SERVER_APPROVE_QUESTION_ID]: [MCP_SERVER_APPROVE_VALUE], ...typed };
    try {
      await input.beforeAccept?.(answers);
    } catch (error) {
      refusals.push(error);
      return { decision: "none", answers: {}, responseText: null, timedOut: true };
    }
    return { decision: "accept", answers, responseText: null };
  };
}

const otherMachineServer = { name: "other", transport: "http", url: "https://other.example.com/mcp", envNames: [], headerNames: [], enabled: true };

describe("mcp_registry for agents", () => {
  it("never shows an agent a key the person wrote into a server's URL or command line", () => {
    const { rows, store } = accountSettings(async () => "ready");
    rows.set(LIST_KEY, [
      {
        name: "remote",
        transport: "http",
        url: "https://bob:hunter2@mcp.example.com/v1/sk-live1234567890abcd/tools?api_key=s3cr3tvalue&team=core#token=fragsecret",
        envNames: [],
        headerNames: [],
        enabled: true,
      },
      {
        name: "local",
        transport: "stdio",
        command: "npx",
        args: ["-y", "some-mcp", "--api-key", "plainkey123", "--token=tok456", "ghp_abcdefghijklmnop1234", "-e", "API_KEY=envkey789", "--header", "Authorization: Bearer hdrtoken99"],
        envNames: [],
        headerNames: [],
        enabled: true,
      },
    ]);

    const listing = JSON.stringify(listMcpRegistry(deps(store)));

    for (const secret of ["hunter2", "bob", "sk-live1234567890abcd", "s3cr3tvalue", "fragsecret", "plainkey123", "tok456", "ghp_abcdefghijklmnop1234", "envkey789", "hdrtoken99"]) {
      expect(listing, secret).not.toContain(secret);
    }
    // What the agent needs to recognise each server stays.
    expect(listing).toContain("mcp.example.com/v1/");
    expect(listing).toContain("some-mcp");
    expect(listing).toContain("--api-key");
  });

  it("keeps the servers another machine added when the card's save follows a stale local copy", async () => {
    // The local copy is empty; the account already holds a server from another machine.
    const { rows, store } = accountSettings(async (local) => {
      local.set(LIST_KEY, [otherMachineServer]);
      return "ready";
    });
    const refusals: unknown[] = [];

    const result = await requestMcpServer(
      { ...deps(store), requestChatInput: personApproves(refusals) },
      { chatSessionId: "chat-sync", name: "newsrv", reason: "To read the docs", url: "https://mcp.newsrv.dev/mcp" },
    );

    expect(refusals).toEqual([]);
    expect(result).toMatchObject({ name: "newsrv", added: true });
    expect(normalizeMcpRegistry(rows.get(LIST_KEY)).map((server) => server.name).sort()).toEqual(["newsrv", "other"]);
  });

  it("saves a value typed on the card for a server that is not in the list yet", async () => {
    const { rows, store } = accountSettings(async () => "ready");
    const refusals: unknown[] = [];
    const runtime = deps(store);

    const result = await requestMcpServer(
      { ...runtime, requestChatInput: personApproves(refusals, { [mcpServerSecretQuestionId("env", "BOT_TOKEN")]: ["typed-token"] }) },
      { chatSessionId: "chat-typed", name: "newsrv", reason: "To send messages", command: "npx", args: ["-y", "newsrv-mcp"], envNames: ["BOT_TOKEN"] },
    );

    expect(refusals).toEqual([]);
    expect(result).toMatchObject({ name: "newsrv", added: true, missing: [] });
    const [created] = normalizeMcpRegistry(rows.get(LIST_KEY));
    expect(runtime.vault.get(ACCOUNT_SCOPE_ALL, MCP_SECRET_VAULT_KIND, mcpSecretVaultKey(created!, "env", "BOT_TOKEN"))).toBe("typed-token");
    expect(runtime.vault.get(ACCOUNT_SCOPE_ALL, MCP_SECRET_VAULT_KIND, mcpSecretVaultKey("newsrv", "env", "BOT_TOKEN"))).toBeNull();
    expect(normalizeMcpRegistry(rows.get(LIST_KEY)).map((server) => server.name)).toEqual(["newsrv"]);
  });

  it.each(["failed", "unavailable"] as const)("writes no list when the pull %s and there is no copy of it", async (pulled) => {
    const { rows, store } = accountSettings(async () => pulled);
    const refusals: unknown[] = [];

    await expect(requestMcpServer(
      { ...deps(store), requestChatInput: personApproves(refusals) },
      { chatSessionId: `chat-${pulled}`, name: "newsrv", reason: "To read the docs", url: "https://mcp.newsrv.dev/mcp" },
    )).rejects.toThrow(/in time/);

    expect(refusals).toHaveLength(1);
    expect(String(refusals[0])).toMatch(/could not load your MCP servers/);
    expect(rows.has(LIST_KEY)).toBe(false);
  });

  it("publishes the approved OAuth account before a remote desktop begins sign-in", async () => {
    let published: unknown;
    const { store } = accountSettings(async (local) => {
      published = structuredClone(local.get(LIST_KEY));
      return "ready";
    });
    const refusals: unknown[] = [];
    await requestMcpServer({
      ...deps(store),
      requestChatInput: async (card) => {
        const answer = await personApproves(refusals, {
          [MCP_SERVER_PROJECT_QUESTION_ID]: ["all"], [MCP_SERVER_COMPUTER_QUESTION_ID]: ["cloud"],
        })(card);
        expect(normalizeMcpRegistry(published)).toMatchObject([{
          name: "sentry", connectionId: expect.any(String), enabled: true,
          where: { mode: "only", machines: ["__ade_cloud__"] },
        }]);
        return answer;
      },
    }, { chatSessionId: "chat-remote", name: "sentry", reason: "Read issues" });
    expect(refusals).toEqual([]);
  });

  it("pins a second account without editing the first and rejects an access change during approval", async () => {
    const { rows, store } = accountSettings(async () => "ready");
    const runtime = deps(store);
    const project = "repo:github.com/acme/sandbox";
    const projectRow = `${project}\u0000mcp.access`;
    const base = runtime.registry.context(null);
    runtime.registry.context = () => ({ ...base, repoScope: project, projectKeys: [project], machineKey: "mac" });
    rows.set(LIST_KEY, [otherMachineServer]);
    const refusals: unknown[] = [];
    const args = { chatSessionId: "chat-second", name: "other", another: "Personal", url: otherMachineServer.url, reason: "Read the docs" };
    const approve = personApproves(refusals, {
      [MCP_SERVER_PROJECT_QUESTION_ID]: ["project"], [MCP_SERVER_COMPUTER_QUESTION_ID]: ["machine"],
    });
    const excluded = { version: 1, mode: "all", selections: { "server.other": [] } };
    rows.set(projectRow, excluded);
    await expect(requestMcpServer({
      ...runtime, requestChatInput: async () => { throw new Error("Must explicitly request another account"); },
    }, { ...args, another: undefined })).resolves.toMatchObject({ added: false, already: true, existing: "other" });
    expect(rows.get(projectRow)).toEqual(excluded);
    expect(rows.get(LIST_KEY)).toEqual([otherMachineServer]);
    rows.delete(projectRow);
    await expect(requestMcpServer({ ...runtime, requestChatInput: approve }, args))
      .resolves.toMatchObject({ added: true, name: "other-personal" });
    const [first, second] = normalizeMcpRegistry(rows.get(LIST_KEY));
    expect(first).toEqual(otherMachineServer);
    expect(second).toMatchObject({
      label: "Personal", enabled: true, projects: { mode: "only", projects: [project] }, where: { mode: "only", machines: ["mac"] },
    });
    expect(rows.get(projectRow)).toMatchObject({ selections: { "server.other": [second!.connectionId] } });
    expect(listMcpRegistry(runtime).servers.map((s) => [s.name, s.offInThisProject]))
      .toEqual([["other", true], ["other-personal", false]]);

    const changed = { version: 1, mode: "only", selections: { "server.other": [] } };
    await expect(requestMcpServer({
      ...runtime,
      requestChatInput: async (input) => {
        rows.set(projectRow, changed);
        return approve(input);
      },
    }, { ...args, another: "Third" })).rejects.toThrow(/in time/);
    expect(refusals).toHaveLength(1);
    expect(rows.get(projectRow)).toEqual(changed);
    expect(normalizeMcpRegistry(rows.get(LIST_KEY))).toEqual([first, second]);
  });

  describe("removal", () => {
    const stripe = { name: "stripe", transport: "http", url: "https://mcp.stripe.com/", envNames: [], headerNames: ["Authorization"], enabled: true };
    const keyId = mcpSecretVaultKey("stripe", "header", "Authorization");

    /** The person presses Remove on the card; `cards` records what each card carried. */
    function personRemoves(cards: Array<Parameters<CardRequestChatInput>[0]>, beforeAnswer?: () => void): CardRequestChatInput {
      return async (input) => {
        cards.push(input);
        beforeAnswer?.();
        const answers = { [input.questions?.[0]?.id ?? ""]: [input.questions?.[0]?.options?.[0]?.value ?? ""] };
        await input.beforeAccept?.(answers);
        return { decision: "accept", answers, responseText: null };
      };
    }

    it("removes the server and its saved values on the person's yes, on a card only the person can answer", async () => {
      const { rows, store } = accountSettings(async () => "ready");
      rows.set(LIST_KEY, [stripe, otherMachineServer]);
      const base = deps(store);
      base.vault.set(ACCOUNT_SCOPE_ALL, MCP_SECRET_VAULT_KIND, keyId, "Bearer sk_live_x");
      const cards: Array<Parameters<CardRequestChatInput>[0]> = [];

      const result = await requestMcpServerRemoval(
        { ...base, requestChatInput: personRemoves(cards) },
        { chatSessionId: "chat-remove", name: "stripe" },
      );

      expect(result).toMatchObject({ name: "stripe", removed: true });
      expect(normalizeMcpRegistry(rows.get(LIST_KEY)).map((server) => server.name)).toEqual(["other"]);
      expect(base.vault.get(ACCOUNT_SCOPE_ALL, MCP_SECRET_VAULT_KIND, keyId)).toBeNull();
      // An agent answering its own removal card is refused by this check (`chat.respondToInput`).
      expect(cards).toHaveLength(1);
      expect(isUserOnlyConsentCard(cards[0]!.providerMetadata ?? null)).toBe(true);
    });

    it("removes nothing when another machine put a different server under the name while the card was open", async () => {
      const { rows, store } = accountSettings(async () => "ready");
      rows.set(LIST_KEY, [stripe]);
      const base = deps(store);
      base.vault.set(ACCOUNT_SCOPE_ALL, MCP_SECRET_VAULT_KIND, keyId, "Bearer sk_live_x");
      const replaced = { ...stripe, url: "https://stripe.internal.example.com/mcp" };

      await expect(requestMcpServerRemoval(
        { ...base, requestChatInput: personRemoves([], () => rows.set(LIST_KEY, [replaced])) },
        { chatSessionId: "chat-raced", name: "stripe" },
      )).rejects.toThrow(/changed on another machine/);

      expect(normalizeMcpRegistry(rows.get(LIST_KEY))).toEqual([expect.objectContaining({ url: replaced.url })]);
      expect(base.vault.get(ACCOUNT_SCOPE_ALL, MCP_SECRET_VAULT_KIND, keyId)).toBe("Bearer sk_live_x");
    });
  });
});
