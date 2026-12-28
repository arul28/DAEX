import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getModelById } from "../../../shared/modelRegistry";
import { apiConnectionPrefix, type StoredApiConnection } from "../../../shared/apiConnections";
import type { AccountVaultBridge } from "../account/accountVaultBridge";

const server = vi.hoisted(() => ({ acquire: vi.fn() }));
vi.mock("./openCodeServer", () => ({
  acquireOpenCodeServer: server.acquire,
  waitForOpenCodeCatalog: async () => ({ settled: true, waited: false }),
}));
vi.mock("./openCodeBinaryManager", () => ({ resolveOpenCodeBinaryPath: () => "opencode" }));

import {
  __resetOpenCodeApiConnectionsForTests,
  configureOpenCodeApiConnections,
  ensureOpenCodeApiConnectionsLoaded,
  syncOpenCodeApiConnections,
  purgeOpenCodeApiConnections,
} from "./openCodeApiConnections";
import {
  __setOpenCodeInventoryPersistencePathForTests,
  loadPersistedOpenCodeInventory,
  openCodeInventoryGeneration,
  peekOpenCodeInventoryCache,
  probeOpenCodeProviderInventory,
} from "./openCodeInventory";

const ID = "11111111-1111-4111-8111-111111111111";
const ACCOUNT_MODEL = `opencode/daex-${ID}/m1`;
const OWN_MODEL = "opencode/acme/base";
const NAME = "Private Client Gateway";
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never;
const projectConfig = {} as never;

let dir: string;
let file: string;
let userId: string | null;
let connections: StoredApiConnection[];
const probe = (force = false) => probeOpenCodeProviderInventory({ projectRoot: dir, projectConfig, logger, force });
const peek = () => peekOpenCodeInventoryCache({ projectRoot: dir, projectConfig });
const savedStale = () => JSON.parse(fs.readFileSync(file, "utf8")).entries[dir].stale;

function bindAccount(): void {
  const vault = {
    sync: async () => ({ ok: true, value: "ready" }),
    list: async () => ({
      ok: true,
      value: connections.map((entry) => ({
        scope: "all", kind: "integration", key: apiConnectionPrefix + entry.id, value: null, updatedAt: "1", revision: "1",
      })),
    }),
    get: async (_scope: string, _kind: string, key: string) => {
      const found = connections.find((entry) => apiConnectionPrefix + entry.id === key);
      return { ok: true, value: found ? JSON.stringify(found) : null };
    },
  } as unknown as AccountVaultBridge;
  configureOpenCodeApiConnections({
    getAccountVault: () => vault,
    getAccountUserId: () => userId,
    getMachineKey: () => "machine-a",
    isCloud: () => false,
  });
}

/** A new process: nothing in memory, the saved list still on disk. */
function restart(): void {
  __resetOpenCodeApiConnectionsForTests();
  __setOpenCodeInventoryPersistencePathForTests(file);
  peekOpenCodeInventoryCache({ projectRoot: "elsewhere", projectConfig });
  bindAccount();
}

/** The server lists whatever connections it was started with. */
function serverListing(listed: StoredApiConnection[]) {
  const model = (providerID: string, id: string) => ({ providerID, id, name: id, enabled: true });
  return {
    startedAt: 0,
    release: () => {},
    client: {
      integration: { list: async () => ({ data: [] }) },
      model: { list: async () => ({ data: [model("acme", "base"), ...listed.flatMap((entry) => entry.models.map((id) => model(`daex-${entry.id}`, id)))] }) },
      provider: { list: async () => ({ data: [{ id: "acme", name: "Acme" }, ...listed.map((entry) => ({ id: `daex-${entry.id}`, name: entry.name }))] }) },
    },
  };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "daex-inventory-"));
  file = path.join(dir, "cache.json");
  userId = "user-a";
  connections = [{
    id: ID, name: NAME, format: "chat", baseUrl: "https://api.example.com/v1", key: "sk-test", headers: [],
    where: { mode: "everywhere", machines: [] }, models: ["m1"],
  }];
  server.acquire.mockReset().mockImplementation(async () => serverListing(connections));
  __setOpenCodeInventoryPersistencePathForTests(file);
  bindAccount();
});
afterEach(() => {
  purgeOpenCodeApiConnections();
  __resetOpenCodeApiConnectionsForTests();
  __setOpenCodeInventoryPersistencePathForTests(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("saved OpenCode inventory and account API connections", () => {
  it("updates a verified key's nickname on the same route and drops verification on a rotation", async () => {
    await probe();
    connections[0] = { ...connections[0]!, testedModel: "m1", modelNicknames: { m1: "Daily model" } };
    await syncOpenCodeApiConnections({ pullVault: true });
    expect(peek()?.descriptors.find(m => m.id === ACCOUNT_MODEL)).toMatchObject({
      displayName: "Daily model", apiConnectionName: NAME, apiKeyTested: true, openCodeModelId: "m1",
    });
    expect(server.acquire).toHaveBeenCalledTimes(1);
    connections[0] = { ...connections[0]!, key: "rotated-fixture", testedModel: undefined };
    await syncOpenCodeApiConnections({ pullVault: true });
    // A different key invalidates the entire cached runtime configuration.
    expect(peek()).toBeNull();
    expect((await probe()).descriptors.find(m => m.id === ACCOUNT_MODEL)?.apiKeyTested).toBe(false);
  });

  it("draws the saved list at a cold start, adds account models once read, and starts no server for it", async () => {
    expect((await probe()).modelIds.sort()).toEqual([OWN_MODEL, ACCOUNT_MODEL].sort());
    restart();
    // Not read yet: whether the account still offers its model is unknown.
    expect(peek()?.modelIds).toEqual([OWN_MODEL]);
    const before = openCodeInventoryGeneration(dir);
    await ensureOpenCodeApiConnectionsLoaded();
    expect(openCodeInventoryGeneration(dir)).not.toBe(before);
    expect(peek()?.modelIds).toContain(ACCOUNT_MODEL);
    expect(getModelById(ACCOUNT_MODEL)?.displayName).toContain(NAME);
    expect(savedStale()).toBe(false);
    await probe();
    expect(server.acquire).toHaveBeenCalledTimes(1);
  });

  it("keeps the saved list good for an account with no connections", async () => {
    connections = [];
    await probe();
    restart();
    await ensureOpenCodeApiConnectionsLoaded();
    expect(savedStale()).toBe(false);
    expect((await probe()).modelIds).toEqual([OWN_MODEL]);
    expect(server.acquire).toHaveBeenCalledTimes(1);
  });

  it.each(["signed out", "switched", "revoked"])("leaves nothing of a connection behind when the account is %s, also if this process never read it", async (how) => {
    await probe();
    expect(fs.readFileSync(file, "utf8")).toContain(NAME);
    restart();
    if (how === "signed out") {
      userId = null;
      purgeOpenCodeApiConnections();
    } else {
      if (how === "switched") userId = "user-b";
      connections = [];
      await ensureOpenCodeApiConnectionsLoaded();
    }
    expect(fs.readFileSync(file, "utf8")).not.toContain(NAME);
    expect(fs.readFileSync(file, "utf8")).not.toContain(ID);
    expect(loadPersistedOpenCodeInventory(dir).map((entry) => entry.id)).toEqual(["acme"]);
    // A failed probe falls back to the saved list.
    server.acquire.mockRejectedValue(new Error("no server"));
    const failed = await probe(true);
    expect(failed.error).toBeTruthy();
    expect(failed.modelIds).toEqual([OWN_MODEL]);
    expect(getModelById(ACCOUNT_MODEL)?.displayName ?? "").not.toContain(NAME);
  });

  it("does not save a probe that was running when the account signed out", async () => {
    let answer!: (lease: unknown) => void;
    server.acquire.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const running = probe();
    await vi.waitFor(() => expect(server.acquire).toHaveBeenCalled());
    userId = null;
    purgeOpenCodeApiConnections();
    answer(serverListing(connections));
    expect((await running).modelIds).toEqual([OWN_MODEL]);
    expect(peek()?.modelIds ?? []).not.toContain(ACCOUNT_MODEL);
    expect(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "").not.toContain(NAME);
  });
});
