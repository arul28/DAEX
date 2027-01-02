import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveAdeOpenCodeStoreDir } from "../../../shared/opencodeDataHome";
import type { OpenCodeAccountBlocker } from "../../../shared/types/config";
import type { TerminalSessionSummary } from "../../../shared/types/sessions";
import type * as ApiKeyStore from "../ai/apiKeyStore";
import type { OpenCodeEventListener } from "./openCodeServer";

/**
 * The accounts service against a real OpenCode credential store (SQLite in a
 * temporary data home) and a stand-in for the OpenCode server process, which
 * changes that store the way OpenCode 2.0.29 does: a new login becomes the one
 * in use, `activate` switches, `remove` deletes. Since 2.6, `remove` first
 * revokes an opencode.ai login at the server, found by its method id.
 */

const server = vi.hoisted(() => ({
  onList: () => {},
  onConnect: () => {},
  url: "https://example.test/login",
  cancel: vi.fn(async () => {}),
  status: vi.fn(async () => ({ data: { status: "pending" } })),
  exit: (_notify = true) => {},
  release: vi.fn(),
  hasKey: false as boolean | null,
  loadKeys: vi.fn((): string[] => []),
  connects: [] as Array<{ integrationID: string; methodID: string }>,
  revoked: [] as string[],
  client: null as unknown,
}));

vi.mock("./openCodeServer", () => ({
  acquireOpenCodeServer: vi.fn(async () => {
    let alive = true;
    let listener: OpenCodeEventListener | undefined;
    server.exit = (notify = true) => {
      alive = false;
      if (notify) listener?.onServerExit?.(new Error("private server error"));
    };
    return {
      client: server.client,
      isAlive: () => alive,
      listen: (next: OpenCodeEventListener) => {
        listener = next;
        return () => { listener = undefined; };
      },
      release: () => { listener = undefined; server.release(); },
    };
  }),
  peekOpenCodeServerUrl: vi.fn(() => null),
  waitForOpenCodeCatalog: vi.fn(async () => ({ settled: true, waited: false })),
}));

vi.mock("../ai/apiKeyStore", async (importOriginal) => ({
  ...(await importOriginal<typeof ApiKeyStore>()),
  deleteApiKey: vi.fn(),
  storeApiKey: vi.fn(),
  getAllApiKeys: () => ({}),
  listStoredProviders: server.loadKeys,
  peekDefaultApiCredentialPresent: () => server.hasKey,
}));

vi.mock("./openCodeInventory", () => ({
  lastOpenCodeDiscoveredLocalModels: () => [],
  clearOpenCodeInventoryCache: vi.fn(),
  probeOpenCodeProviderInventory: vi.fn(async () => {}),
  peekOpenCodeAuthMethods: vi.fn(() => null),
  peekOpenCodeInventoryCache: () => ({ providers: [
    { id: "third-party", envVars: ["PROVIDER_KEY"] },
    { id: "managed", credentialSource: "env" },
  ] }),
}));

const { DatabaseSync } = createRequire(path.join(process.cwd(), "ade-runtime.cjs"))("node:sqlite") as {
  DatabaseSync: typeof DatabaseSyncType;
};

let root = "";
let previousEnv: NodeJS.ProcessEnv;
let clock = 1_000;

function openStore(): DatabaseSyncType {
  const dir = resolveAdeOpenCodeStoreDir();
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, "opencode.db"));
  db.exec(`CREATE TABLE IF NOT EXISTS credential (
    id TEXT PRIMARY KEY, integration_id TEXT NOT NULL, label TEXT, method_id TEXT,
    active INTEGER, time_updated INTEGER, value TEXT NOT NULL)`);
  return db;
}

function insertCredential(row: { id: string; integration: string; label: string; active: boolean; value: unknown }): void {
  const db = openStore();
  try {
    if (row.active) db.prepare("UPDATE credential SET active = 0 WHERE integration_id = ?").run(row.integration);
    db.prepare("INSERT INTO credential VALUES (?, ?, ?, '', ?, ?, ?)")
      .run(row.id, row.integration, row.label, row.active ? 1 : 0, clock++, JSON.stringify(row.value));
  } finally {
    db.close();
  }
}

/** What OpenCode does to its own store for each call ADE makes. */
function fakeOpenCodeClient() {
  return {
    integration: {
      list: async () => {
        server.onList();
        return { data: [
          ...["opencode", "opencode-go", "openai", "github-copilot", "xai", "google-ai-plan", "google"].map((id) => ({
            id, methods: [{ type: "oauth", id: id === "google-ai-plan" ? "google" : "device", label: id }],
          })),
          { id: "claude-agent", methods: [{ type: "external", id: "claude-login", label: "Claude Agent" }] },
          { id: "google-vertex", methods: [{ type: "key" }, {
            id: "google-adc", type: "external", label: "Google Cloud credentials", form: [{ type: "string", key: "project" }],
          }] },
        ] };
      },
      oauth: {
        connect: async (input: { integrationID: string; methodID: string }) => {
          server.connects.push(input);
          server.onConnect();
          return { data: { attemptID: "attempt", mode: "auto", url: server.url } };
        },
        cancel: server.cancel,
        status: server.status,
      },
      connect: {
        external: async (input: { integrationID: string; methodID: string; answer?: Record<string, string>; label?: string }) => {
          server.connects.push({ integrationID: input.integrationID, methodID: input.methodID });
          insertCredential({
            id: `cred-${clock}`,
            integration: input.integrationID,
            label: input.label ?? "Vertex",
            active: true,
            value: { type: "external", methodID: input.methodID, metadata: input.answer ?? {} },
          });
        },
      },
    },
    credential: {
      activate: async ({ credentialID }: { credentialID: string }) => {
        const db = openStore();
        try {
          const row = db.prepare("SELECT integration_id AS integration FROM credential WHERE id = ?").get(credentialID) as { integration: string };
          db.prepare("UPDATE credential SET active = (id = ?) WHERE integration_id = ?").run(credentialID, row.integration);
        } finally {
          db.close();
        }
      },
      remove: async ({ credentialID }: { credentialID: string }) => {
        const db = openStore();
        try {
          const row = db.prepare("SELECT integration_id AS integration, value FROM credential WHERE id = ?").get(credentialID) as
            { integration: string; value: string };
          const value = JSON.parse(row.value) as { type: string; methodID?: string; refresh?: string };
          if (row.integration === "opencode" && value.type === "oauth" && value.methodID === "device") {
            server.revoked.push(value.refresh ?? "");
          }
          db.prepare("DELETE FROM credential WHERE id = ?").run(credentialID);
        } finally {
          db.close();
        }
      },
      update: async () => {},
    },
  };
}

function deps(readAccountSessions: () => OpenCodeAccountBlocker[] = () => []) {
  return {
    projectRoot: root,
    projectConfig: {} as never,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
    readAccountSessions,
  };
}

function addLogin(id: string, active = true, integration = "openai") {
  insertCredential({ id, integration, label: id, active, value: { type: "oauth", methodID: "device", refresh: "private" } });
}

const chat: OpenCodeAccountBlocker = {
  providerId: "openai", kind: "chat", sessionId: "daex-chat", label: "Background task", laneId: "lane", projectId: "other",
};
const cli: OpenCodeAccountBlocker = {
  providerId: "openai", kind: "cli", sessionId: "daex-cli", label: "Terminal", laneId: "lane", projectId: "other",
};

async function remoteCommands(busy: () => boolean) {
  const { createSyncRemoteCommandService } = await import("../sync/syncRemoteCommandService");
  return createSyncRemoteCommandService({
    projectRoot: root, runtimeProjectId: chat.projectId, logger: deps().logger,
    projectConfigService: { getEffective: () => ({}) },
    agentChatService: {
      listBusyFacts: () => busy() ? [chat] : [],
      getLiveWork: () => ({ turnActive: false, helpersWorking: true }),
      getRunMetaLight: () => ({ provider: "opencode", model: "opencode/openai/model", title: chat.label, laneId: chat.laneId }),
    },
  } as unknown as Parameters<typeof createSyncRemoteCommandService>[0]);
}

beforeEach(() => {
  previousEnv = { ...process.env };
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-opencode-accounts-"));
  process.env.ADE_HOME = path.join(root, "home");
  process.env.ADE_OPENCODE_XDG_ROOT = path.join(root, "xdg");
  process.env.CLOUDSDK_CONFIG = path.join(root, "gcloud");
  delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
  server.onList = () => {};
  server.onConnect = () => {};
  server.url = "https://example.test/login";
  server.hasKey = false;
  vi.clearAllMocks();
  server.connects = [];
  server.revoked = [];
  server.client = fakeOpenCodeClient();
});

afterEach(() => {
  process.env = previousEnv;
  fs.rmSync(root, { recursive: true, force: true });
});

describe("OpenCode accounts", () => {
  it("never reconciles cloud profiles from the account and shares only local selectors", async () => {
    const { listOpenCodeAccounts, connectOpenCodeCloudLogin, removeOpenCodeAccount } = await import("./openCodeAccounts");
    const accountSettings = {
      isSignedIn: () => true,
      get: vi.fn(() => [{ providerId: "google-vertex", methodId: "google-adc", details: { project: "remote" } }]),
      set: vi.fn(),
    };
    const local = { ...deps(), accountSettings };
    insertCredential({
      id: "old", integration: "google-vertex", label: "Old", active: true,
      value: { type: "external", methodID: "google-adc", metadata: { project: "local", token: "private" } },
    });
    const before = await listOpenCodeAccounts(local);
    expect(before.accounts).toMatchObject([{ id: "old", active: true, cloud: { synced: false, details: { project: "local" } } }]);
    expect(JSON.stringify(before)).not.toContain("private");
    expect(server.connects).toHaveLength(0);
    const result = await connectOpenCodeCloudLogin(local, {
      providerId: "google-vertex", methodIndex: 1, inputs: { project: "second" }, label: "Second",
    });
    expect(result.accountId).toBeTruthy();
    expect((await listOpenCodeAccounts(local)).accounts).toMatchObject([
      { id: result.accountId, active: true, cloud: { synced: false, details: { project: "second" } } },
      { id: "old", active: false },
    ]);
    expect((await removeOpenCodeAccount(local, { id: "old" })).ok).toBe(true);
    expect(accountSettings.get).not.toHaveBeenCalled();
    expect(accountSettings.set).not.toHaveBeenCalled();
  });

  it("selects one payer per integration and never promotes a backup or key on removal", async () => {
    const { listOpenCodeAccounts, activateOpenCodeAccount, removeOpenCodeAccount } = await import("./openCodeAccounts");
    addLogin("older", false);
    addLogin("newer", false);
    addLogin("other", true, "xai");
    const activeIds = async () => (await listOpenCodeAccounts(deps())).accounts.filter((row) => row.active).map((row) => row.id).sort();
    expect(await activeIds()).toEqual(["newer", "other"]);
    expect((await removeOpenCodeAccount(deps(), { id: "newer" })).ok).toBe(false);
    expect((await activateOpenCodeAccount(deps(), { id: "older" })).ok).toBe(true);
    expect(await activeIds()).toEqual(["older", "other"]);
    server.hasKey = null;
    expect((await removeOpenCodeAccount(deps(() => [chat]), { id: "newer" })).ok).toBe(true);
    const { clearProviderKey } = await import("./openCodeAuthService");
    const projectKey = { ...deps(), projectConfig: { ai: { apiKeys: { OpenAI: "project" } } } as never };
    expect((await removeOpenCodeAccount(projectKey, { id: "older" })).ok).toBe(false);
    expect((await clearProviderKey(projectKey, { providerId: "openai" })).ok).toBe(false);
    expect(server.loadKeys).not.toHaveBeenCalled();
    // An unreadable store stays unknown even when its index looks empty.
    expect((await removeOpenCodeAccount(deps(), { id: "older" })).ok).toBe(false);
    server.loadKeys.mockImplementationOnce(() => { server.hasKey = true; return ["openai"]; });
    expect((await removeOpenCodeAccount(deps(), { id: "older" })).ok).toBe(false);
    expect(await activeIds()).toEqual(["older", "other"]);
    server.hasKey = null;
    server.loadKeys.mockImplementationOnce(() => { server.hasKey = false; return []; });
    expect((await removeOpenCodeAccount(deps(), { id: "older" })).ok).toBe(true);
    expect(await activeIds()).toEqual(["other"]);
  });

  it("refuses payer changes across projects, including background work and live CLI sessions, before writing", async () => {
    const { openCodeProjectSessions, registerOpenCodeAccountSessions } = await import("./openCodeAccountGuard");
    const { listOpenCodeAccounts, activateOpenCodeAccount, removeOpenCodeAccount } = await import("./openCodeAccounts");
    const { startOAuth, clearProviderKey, setProviderKey } = await import("./openCodeAuthService");
    const { storeApiKey, deleteApiKey } = await import("../ai/apiKeyStore");
    const { acquireOpenCodeServer } = await import("./openCodeServer");
    addLogin("work");
    addLogin("personal", false);
    const db = openStore();
    try {
      db.exec("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, model TEXT)");
      db.prepare("INSERT INTO session_v2 VALUES (?, ?)").run("native-cli", JSON.stringify({ providerID: "openai", id: "model" }));
    } finally {
      db.close();
    }
    const unregister = registerOpenCodeAccountSessions(() => openCodeProjectSessions({
      projectId: "other",
      agentChatService: {
        listBusyFacts: () => [chat.sessionId, "idle", "different"].map((sessionId) => ({ sessionId })),
        getLiveWork: (id) => ({ turnActive: id === "different", helpersWorking: id === chat.sessionId }),
        getRunMetaLight: (id) => ({
          provider: "opencode", model: id === "different" ? "opencode/xai/model" : "opencode/openai/model",
          laneId: "lane", title: chat.label,
        }),
      },
      sessionService: {
        list: () => [cli.sessionId, "stopped"].map((id) => ({
          id, title: cli.label, laneId: "lane", tracked: true, toolType: "opencode",
          resumeMetadata: { provider: "opencode", targetId: "native-cli", launch: { model: "xai/old-model" } },
        } as TerminalSessionSummary)),
      },
      ptyService: { hasLivePty: (id) => id === cli.sessionId },
    }));
    try {
      const blocked = { blockers: [chat, cli] };
      expect(await listOpenCodeAccounts(deps(), { providerId: "openai" })).toMatchObject(blocked);
      expect(await startOAuth(deps(), { providerId: "openai", methodIndex: 0 })).toMatchObject({ ...blocked, url: "" });
      expect(await activateOpenCodeAccount(deps(), { id: "personal" })).toMatchObject(blocked);
      expect(await removeOpenCodeAccount(deps(), { id: "work" })).toMatchObject(blocked);
      expect(await clearProviderKey(deps(), { providerId: "openai" })).toMatchObject(blocked);
      expect(await setProviderKey(deps(), { providerId: "OpenAI", key: "private" })).toMatchObject(blocked);
      expect(storeApiKey).not.toHaveBeenCalled();
      expect(deleteApiKey).not.toHaveBeenCalled();
      expect(acquireOpenCodeServer).not.toHaveBeenCalled();
      expect((await listOpenCodeAccounts(deps(), { providerId: "openai" })).accounts.map((row) => row.id)).toEqual(["work", "personal"]);
    } finally {
      unregister();
    }
  });

  it("keeps the caller's current CLI provider and blocks when a live terminal's payer cannot be checked", async () => {
    const { openCodeProjectSessions, registerOpenCodeAccountSessions } = await import("./openCodeAccountGuard");
    const { listOpenCodeAccounts } = await import("./openCodeAccounts");
    const { startOAuth, cancelOAuth } = await import("./openCodeAuthService");
    const db = openStore();
    const row = {
      id: cli.sessionId, title: cli.label, laneId: "lane", tracked: true, toolType: "opencode",
      modelId: "xai/launch-model",
    } as TerminalSessionSummary;
    const local = deps(() => openCodeProjectSessions({
      projectId: "other",
      sessionService: { list: () => [row] },
      ptyService: { hasLivePty: () => true },
    }));
    const unregister = registerOpenCodeAccountSessions(() => [{ ...cli, providerId: "xai", label: "Stale" }]);
    const start = () => startOAuth(local, { providerId: "openai", methodIndex: 0 });
    const blocked = { url: "", blockers: [cli] };
    try {
      expect(await start()).toMatchObject(blocked);
      db.exec("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, model TEXT)");
      db.prepare("INSERT INTO session_v2 VALUES (?, NULL)").run("native-cli");
      row.resumeMetadata = { provider: "opencode", targetKind: "session", targetId: "native-cli", launch: {} };
      expect(await start()).toMatchObject(blocked);
      const switchTo = (providerID: string) => {
        db.prepare("UPDATE session_v2 SET model = ?").run(JSON.stringify({ providerID, id: "model" }));
      };
      switchTo("xai");
      db.exec("BEGIN EXCLUSIVE");
      try {
        expect(await start()).toMatchObject(blocked);
      } finally {
        db.exec("ROLLBACK");
      }
      expect((await listOpenCodeAccounts(local, { providerId: "openai" })).blockers).toBeUndefined();
      // The TUI changes providers while sign-in is waiting on the catalog.
      server.onList = () => switchTo("openai");
      expect(await start()).toMatchObject(blocked);
      expect((await listOpenCodeAccounts(local, { providerId: "xai" })).blockers).toBeUndefined();
      expect(server.connects).toHaveLength(0);
    } finally {
      unregister();
      db.close();
      await cancelOAuth({ providerId: "openai" });
    }
  });

  it("rechecks after catalog startup and reserves only the signing-in integration until cancellation", async () => {
    const { startOAuth, cancelOAuth } = await import("./openCodeAuthService");
    const { connectOpenCodeCloudLogin, activateOpenCodeAccount } = await import("./openCodeAccounts");
    const { assertOpenCodeAccountStable } = await import("./openCodeAccountGuard");
    const blockers: OpenCodeAccountBlocker[] = [];
    const local = deps(() => blockers);
    const vertex = { ...chat, providerId: "google-vertex" };
    server.onList = () => blockers.push(vertex);
    expect(await connectOpenCodeCloudLogin(local, { providerId: "google-vertex", methodIndex: 1 })).toMatchObject({ blockers: [vertex] });
    server.onList = () => blockers.push(chat);
    expect(await startOAuth(local, { providerId: "openai", methodIndex: 0 })).toMatchObject({ blockers: [chat], url: "" });
    expect(server.connects).toHaveLength(0);
    server.onList = () => {};
    blockers.pop();
    addLogin("active");
    addLogin("spare", false);
    try {
      expect((await startOAuth(local, { providerId: "openai", methodIndex: 0 })).url).toBeTruthy();
      expect(() => assertOpenCodeAccountStable("openai")).toThrow();
      expect(() => assertOpenCodeAccountStable("xai")).not.toThrow();
      expect((await activateOpenCodeAccount(local, { id: "spare" })).ok).toBe(false);
      server.cancel.mockRejectedValueOnce(new Error("connection dropped"));
      await expect(cancelOAuth({ providerId: "openai" })).rejects.toThrow();
      expect(() => assertOpenCodeAccountStable("openai")).toThrow();
    } finally {
      await cancelOAuth({ providerId: "openai" });
    }
    expect((await activateOpenCodeAccount(local, { id: "spare" })).ok).toBe(true);
    // The cancel arrives after the request left, before its attempt id came back.
    const scope = new Map();
    const providerId = "openai";
    let cancelled: Promise<void> | undefined;
    server.onConnect = () => { cancelled = cancelOAuth({ providerId }, scope); };
    server.cancel.mockRejectedValueOnce(new Error("connection dropped"));
    try {
      await expect(startOAuth(local, { providerId, methodIndex: 0 }, scope)).rejects.toThrow();
      await expect(cancelled).rejects.toThrow();
      expect(scope.get(providerId)).toEqual({ providerId, state: "pending" });
      expect(() => assertOpenCodeAccountStable(providerId)).toThrow();
    } finally {
      await cancelOAuth({ providerId }, scope);
    }
    expect(scope.get(providerId)).toEqual({ providerId, state: "cancelled" });
    expect(() => assertOpenCodeAccountStable(providerId)).not.toThrow();
  });

  it("releases a dead OAuth lease and ignores its late success after a replacement sign-in", async () => {
    const { startOAuth, cancelOAuth } = await import("./openCodeAuthService");
    const { assertOpenCodeAccountStable } = await import("./openCodeAccountGuard");
    const { clearOpenCodeInventoryCache, probeOpenCodeProviderInventory } = await import("./openCodeInventory");
    const scope = new Map();
    const providerId = "openai";
    const start = () => startOAuth(deps(), { providerId, methodIndex: 0 }, scope);
    let complete!: () => void;
    const pending = new Promise<{ data: { status: string } }>((resolve) => {
      complete = () => resolve({ data: { status: "complete" } });
    });
    server.status.mockImplementationOnce(() => pending);
    vi.useFakeTimers();
    try {
      server.onConnect = () => server.exit();
      await expect(start()).rejects.toThrow(/server stopped/i);
      expect(() => assertOpenCodeAccountStable(providerId)).not.toThrow();
      server.onConnect = () => {};
      await start();
      // A local deadline and a failed cancel cannot prove server-side expiry.
      server.cancel.mockRejectedValueOnce(new Error("connection dropped"));
      vi.setSystemTime(Date.now() + 5 * 60_000);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(server.cancel).toHaveBeenCalledOnce();
      expect(server.status).toHaveBeenCalledOnce();
      expect(() => assertOpenCodeAccountStable(providerId)).toThrow();
      server.exit();
      expect(scope.get(providerId)).toEqual({ providerId, state: "failed" });
      expect(() => assertOpenCodeAccountStable(providerId)).not.toThrow();
      await start();
      complete();
      await pending;
      expect(scope.get(providerId)).toEqual({ providerId, state: "pending" });
      expect(() => assertOpenCodeAccountStable(" OpenAI ")).toThrow();
      expect(clearOpenCodeInventoryCache).not.toHaveBeenCalled();
      expect(probeOpenCodeProviderInventory).not.toHaveBeenCalled();
      expect(server.release).toHaveBeenCalledTimes(2);
      // A shutdown can close a lease without delivering the exit event.
      server.cancel.mockImplementationOnce(async () => {
        server.exit(false);
        throw new Error("private cancellation failure");
      });
      await cancelOAuth({ providerId }, scope);
      expect(scope.get(providerId)).toEqual({ providerId, state: "failed" });
      expect(() => assertOpenCodeAccountStable(providerId)).not.toThrow();
      expect(server.release).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
      await cancelOAuth({ providerId }, scope);
    }
  });

  it("limits polling and cancellation to the initiating controller and runtime, including a failed cancel", async () => {
    const { addOpenCodeOAuthStatusListener, cancelOAuth } = await import("./openCodeAuthService");
    const { assertOpenCodeAccountStable } = await import("./openCodeAccountGuard");
    let busy = true;
    const first = await remoteCommands(() => busy);
    const other = await remoteCommands(() => busy);
    const phone = { controller: true, attachmentOwner: "phone" };
    const browser = { controller: true, attachmentOwner: "browser" };
    const providerId = "openai";
    const command = (action: string) => ({
      action: "ai.opencodeOAuth" + action, commandId: action, args: { providerId, controller: true, attachmentOwner: "phone" },
    });
    const status = command("Status");
    const cancel = command("Cancel");
    const start = command("Start");
    const listener = vi.fn();
    const unsubscribe = addOpenCodeOAuthStatusListener(listener);
    try {
      await expect(first.execute(start)).rejects.toThrow();
      expect(await first.execute(start, phone)).toMatchObject({ url: "", blockers: [chat] });
      expect(await first.execute(status, phone)).toBeNull();
      busy = false;
      expect(await first.execute(start, phone)).toEqual({ url: "https://example.test/login", method: "auto", instructions: "" });
      expect(await first.execute(status, browser)).toBeNull();
      expect(await other.execute(status, phone)).toBeNull();
      await first.execute(cancel, browser);
      await other.execute(cancel, phone);
      await cancelOAuth({ providerId });
      expect(server.cancel).not.toHaveBeenCalled();
      server.cancel.mockRejectedValueOnce(new Error("private provider response"));
      await expect(first.execute(cancel, phone)).rejects.not.toThrow(/private/);
      expect(await first.execute(status, phone)).toEqual({ providerId, state: "pending" });
      expect(() => assertOpenCodeAccountStable(providerId)).toThrow();
      await first.execute(cancel, phone);
      expect(await first.execute(status, phone)).toEqual({ providerId, state: "cancelled" });
      expect(() => assertOpenCodeAccountStable(providerId)).not.toThrow();
      server.url = "https://example.test/login#access_token=private";
      await expect(first.execute(start, browser)).rejects.not.toThrow(/private/);
      expect(await first.execute(status, browser)).toEqual({ providerId, state: "cancelled" });
      server.onList = () => { throw new Error("private provider response"); };
      await expect(first.execute(start, phone)).rejects.not.toThrow(/private/);
      expect(await first.execute(status, phone)).toEqual({ providerId, state: "failed" });
      expect(await first.execute(status, browser)).toEqual({ providerId, state: "cancelled" });
      expect(listener).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
      await first.execute(cancel, phone);
    }
  });

  it("guards Web key writes and disconnects without exposing keys or touching shared connections", async () => {
    const { storeApiKey, deleteApiKey } = await import("../ai/apiKeyStore");
    const { readOpenCodeCredentials } = await import("./openCodeCredentials");
    let busy = true;
    const host = await remoteCommands(() => busy);
    const browser = { controller: true, attachmentOwner: "browser" };
    const set = (providerId: string) => ({
      action: "ai.setOpencodeProviderKey", commandId: "save", args: { providerId, key: "private" },
    });
    const clear = (providerId: string) => ({
      action: "ai.clearOpencodeProviderKey", commandId: "clear", args: { providerId },
    });
    addLogin("current");
    await expect(host.execute(set("openai"))).rejects.toThrow();
    await expect(host.execute(clear("openai"), { ...browser, readOnly: true })).rejects.toThrow();
    for (const id of [" OpenCode ", "opencode-go", "daex-retired-opencode", "opencode#default",
      "daex-12345678-1234-4123-8abc-1234567890ab", "unknown", "managed"]) {
      expect(await host.execute(set(id), browser)).toMatchObject({ ok: false });
      expect(await host.execute(clear(id), browser)).toMatchObject({ ok: false });
    }
    expect(await host.execute(set("openai"), browser)).toMatchObject({ ok: false, blockers: [chat] });
    expect(await host.execute(clear("openai"), browser)).toMatchObject({ ok: false, blockers: [chat] });
    expect(storeApiKey).not.toHaveBeenCalled();
    expect(deleteApiKey).not.toHaveBeenCalled();
    expect(readOpenCodeCredentials()).toMatchObject([{ id: "current" }]);
    vi.mocked(storeApiKey).mockImplementationOnce(() => { throw new Error("private"); });
    const failed = await host.execute(set("third-party"), browser);
    expect(failed).toMatchObject({ ok: false });
    expect(JSON.stringify(failed)).not.toContain("private");
    expect(await host.execute(set("third-party"), browser)).toEqual({ ok: true });
    busy = false;
    expect(await host.execute(clear("openai"), browser)).toEqual({ ok: true });
    expect(readOpenCodeCredentials()).toEqual([]);
    expect(deleteApiKey).toHaveBeenCalledWith("openai");
  });

  it("offers official subscriptions and rejects Console and unofficial Google sign-ins at the service boundary", async () => {
    const { startOAuth, listAuthMethods, cancelOAuth } = await import("./openCodeAuthService");
    const { listOpenCodeAccounts, activateOpenCodeAccount } = await import("./openCodeAccounts");
    const { methods } = await listAuthMethods(deps());
    for (const id of ["openai", "xai", "github-copilot", "google-ai-plan"]) {
      expect(methods[id]?.[0]?.type).toBe("oauth");
    }
    expect(methods["claude-agent"]?.[0]).toMatchObject({ type: "cloud", methodId: "claude-login" });
    expect(methods.google?.[0]?.type).toBe("hidden");
    for (const providerId of ["opencode", "opencode-go", "google"]) {
      addLogin("private-" + providerId, true, providerId);
      await expect(startOAuth(deps(), { providerId, methodIndex: 0 })).rejects.toThrow();
      expect((await activateOpenCodeAccount(deps(), { id: "private-" + providerId })).ok).toBe(false);
    }
    expect(methods.opencode).toBeUndefined();
    expect(methods["opencode-go"]).toBeUndefined();
    expect(server.connects).toHaveLength(0);
    const status = await listOpenCodeAccounts(deps());
    expect(status.accounts).toEqual([]);
    expect(status.legacyHouseOAuthProviderIds?.sort()).toEqual(["opencode", "opencode-go"]);
    expect(JSON.stringify(status)).not.toContain("private");
    insertCredential({ id: "backup", integration: "google", label: "Backup", active: false, value: { type: "key" } });
    expect((await listOpenCodeAccounts(deps())).accounts).toMatchObject([{ id: "backup", active: false }]);
    try {
      await startOAuth(deps(), { providerId: "google-ai-plan", methodIndex: 0 });
      expect(server.connects).toMatchObject([{ integrationID: "google-ai-plan", methodID: "google" }]);
    } finally {
      await cancelOAuth({ providerId: "google-ai-plan" });
    }
  });

  it.each(["before", "after"])("ignores native Zen and Go keys %s server startup while retaining the OAuth notice", async (phase) => {
    const {
      listOpenCodeAccounts, activateOpenCodeAccount, renameOpenCodeAccount, removeOpenCodeAccount, connectOpenCodeCloudLogin,
    } = await import("./openCodeAccounts");
    const {
      readOpenCodeCredentials, readOpenCodeLaunchSecret, readOpenCodeSignedInProviderIds, readOpenCodeSignedInSources,
    } = await import("./openCodeCredentials");
    const { acquireOpenCodeServer } = await import("./openCodeServer");
    const providers = ["opencode", "opencode-go"];
    const prefix = phase === "before" ? "" : "daex-retired-";
    for (const provider of providers) {
      insertCredential({
        id: "native-" + provider, integration: prefix + provider, active: provider === "opencode", label: "Private key",
        value: { type: "key", key: "unused" },
      });
    }
    const keysOnly = await listOpenCodeAccounts(deps());
    expect(keysOnly.accounts).toEqual([]);
    expect(keysOnly.legacyHouseOAuthProviderIds).toBeUndefined();
    for (const provider of providers) {
      insertCredential({
        id: "legacy-" + provider, integration: prefix + provider, active: provider === "opencode-go", label: "Private login",
        value: { type: "oauth", methodID: "device", access: "unused", refresh: "unused" },
      });
    }
    insertCredential({ id: "router", integration: "openrouter", active: true, label: "Router", value: { type: "key", key: "fixture" } });
    insertCredential({ id: "other", integration: "openai", active: true, label: "Other", value: { type: "oauth", access: "fixture" } });

    const status = await listOpenCodeAccounts(deps());
    expect(status.accounts).toMatchObject([{ id: "other", active: true }, { id: "router", active: true }]);
    expect(status.legacyHouseOAuthProviderIds?.sort()).toEqual(providers);
    expect(JSON.stringify(status)).not.toContain("Private");
    expect(readOpenCodeSignedInProviderIds()).toEqual(["openai", "openrouter"]);
    expect(readOpenCodeSignedInSources()).toMatchObject([
      { providerId: "openai", signInKind: "oauth" }, { providerId: "openrouter", signInKind: "key" },
    ]);
    expect(readOpenCodeLaunchSecret("openai")?.methodType).toBe("oauth");
    expect(readOpenCodeLaunchSecret("openrouter")?.methodType).toBe("key");
    const summaries = readOpenCodeCredentials();
    for (const provider of providers) {
      expect(summaries.filter((row) => row.integrationId === provider)).toMatchObject([
        { id: "legacy-" + provider, type: "oauth", active: false },
      ]);
      expect(readOpenCodeLaunchSecret(provider)).toBeNull();
      expect(readOpenCodeLaunchSecret("daex-retired-" + provider)).toBeNull();
      expect((await connectOpenCodeCloudLogin(deps(), { providerId: prefix + provider, methodIndex: 0 })).ok).toBe(false);
      const id = "native-" + provider;
      expect((await activateOpenCodeAccount(deps(), { id })).ok).toBe(false);
      expect((await renameOpenCodeAccount(deps(), { id, label: "New" })).ok).toBe(false);
      await removeOpenCodeAccount(deps(), { id });
    }
    expect(acquireOpenCodeServer).not.toHaveBeenCalled();
    const db = openStore();
    try {
      expect(db.prepare("SELECT count(*) AS count FROM credential WHERE id LIKE 'native-%'").get()).toMatchObject({ count: 2 });
    } finally {
      db.close();
    }
  });

  it("rejects old key commands without removing retired Console logins or changing the key store", async () => {
    const { clearProviderKey, setProviderKey } = await import("./openCodeAuthService");
    const { listOpenCodeAccounts } = await import("./openCodeAccounts");
    const { deleteApiKey, storeApiKey } = await import("../ai/apiKeyStore");
    for (const source of ["opencode", "opencode-go"]) {
      addLogin("old-" + source, true, "daex-retired-" + source);
      for (const providerId of [source, "daex-retired-" + source, source.toUpperCase()]) {
        expect((await clearProviderKey(deps(), { providerId })).ok).toBe(false);
        expect((await setProviderKey(deps(), { providerId, key: "test" })).ok).toBe(false);
      }
    }
    expect((await listOpenCodeAccounts(deps())).legacyHouseOAuthProviderIds?.sort()).toEqual(["opencode", "opencode-go"]);
    expect(deleteApiKey).not.toHaveBeenCalled();
    expect(storeApiKey).not.toHaveBeenCalled();
    expect(server.revoked).toEqual([]);
  });

  it("keeps removal of an old Console login local without revoking it", async () => {
    const { removeOpenCodeAccount } = await import("./openCodeAccounts");
    const { readOpenCodeCredentials } = await import("./openCodeCredentials");
    addLogin("old-console", true, "opencode");
    expect((await removeOpenCodeAccount(deps(), { id: "old-console" })).ok).toBe(true);
    expect(readOpenCodeCredentials()).toEqual([]);
    expect(server.revoked).toEqual([]);
  });
});
