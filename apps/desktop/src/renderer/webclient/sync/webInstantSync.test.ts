import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenProjectBinding, ProjectInfo } from "../../../shared/types";
import type {
  SyncEnvelope,
  SyncHelloOkPayload,
  SyncRemoteCommandDescriptor,
} from "../../../shared/types/sync";
import { createAdeWebAdapter } from "../adapter";
import { createFederatedWebAdapter } from "../adapter/federated";
import { stableCacheKey } from "../adapter/infra/cacheKey";
import { WebMachineSessionManager } from "../workspace/WebMachineSessionManager";
import {
  AdeSyncClient,
  encodeEnvelopeText,
  MemoryDomainCacheStorage,
  MemoryStorage,
  WebDomainCache,
  type WebClientEnvironmentRecord,
  type WebRelayAccess,
  type WebSocketLike,
} from "./index";

const TEST_PROJECT: ProjectInfo = {
  rootPath: "/repos/demo",
  displayName: "Demo",
  baseRef: "main",
};

const TEST_PIN: OpenProjectBinding = {
  kind: "remote",
  key: "remote:env-1:project-1",
  targetId: "env-1",
  runtimeName: "Studio Mac",
  projectId: "project-1",
  rootPath: "/repos/demo",
  displayName: "Demo",
};

const ROSTER_LANES = { includeArchived: false };
const ROSTER_LANES_KEY = stableCacheKey(ROSTER_LANES);

const SIGNED_IN_RELAY: WebRelayAccess = {
  kind: "signed_in",
  userId: "account-user-1",
  hostDeviceIds: ["host-device-1"],
  getAccessToken: async () => "relay-account-token",
};

class ScriptedSocket implements WebSocketLike {
  readyState = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  readonly sent: SyncEnvelope[] = [];

  constructor(
    readonly url: string,
    private readonly onClientEnvelope: (socket: ScriptedSocket, envelope: SyncEnvelope) => void,
  ) {
    setTimeout(() => {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      this.onopen?.({} as Event);
      if (this.url.includes("ready=2")) {
        this.onmessage?.({ data: JSON.stringify({ v: 2, t: "accepted" }) } as MessageEvent<string>);
        this.onmessage?.({ data: JSON.stringify({ v: 2, t: "ready" }) } as MessageEvent<string>);
      }
    }, 0);
  }

  send(data: string): void {
    const parsed = JSON.parse(data) as SyncEnvelope;
    this.sent.push(parsed);
    this.onClientEnvelope(this, parsed);
  }

  serverSend(envelope: {
    type: SyncEnvelope["type"];
    requestId?: string | null;
    projectId?: string | null;
    payload?: unknown;
  }): void {
    const encoded = encodeEnvelopeText({
      type: envelope.type,
      requestId: envelope.requestId ?? null,
      projectId: envelope.projectId ?? null,
      payload: (envelope.payload ?? {}) as SyncEnvelope["payload"],
    });
    this.onmessage?.({ data: encoded } as MessageEvent<string>);
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code, reason } as CloseEvent);
  }
}

class VisibilityHarness {
  visibilityState: DocumentVisibilityState = "visible";
  private readonly target = new EventTarget();
  readonly document: Document;

  constructor() {
    const owner = this;
    this.document = {
      get visibilityState() {
        return owner.visibilityState;
      },
      addEventListener: (type: string, listener: EventListenerOrEventListenerObject) =>
        this.target.addEventListener(type, listener),
      removeEventListener: (type: string, listener: EventListenerOrEventListenerObject) =>
        this.target.removeEventListener(type, listener),
    } as unknown as Document;
  }

  setVisibility(state: DocumentVisibilityState): void {
    this.visibilityState = state;
    this.target.dispatchEvent(new Event("visibilitychange"));
  }
}

async function seedEnvironment(storage: MemoryStorage, activeProjectId = "project-1"): Promise<WebClientEnvironmentRecord> {
  const env: WebClientEnvironmentRecord = {
    envId: "env-1",
    machineName: "Studio Mac",
    hostDeviceId: "host-device-1",
    accountOwnerUserId: "account-user-1",
    relayUrl: "wss://relay.ade-app.dev/connect/machine-key-1",
    addressCandidates: [],
    explicitWssEndpoints: ["wss://relay.ade-app.dev/connect/machine-key-1"],
    port: 0,
    pairedDeviceId: "paired-browser-1",
    secret: "secret-1",
    dpopKeys: {} as CryptoKeyPair,
    dpopPublicKeyX963: null,
    siteId: "site-1",
    localDeviceId: "browser-1",
    localDeviceName: "DAEX Web",
    createdAt: "2026-12-01T00:00:00.000Z",
    activeProjectId,
  };
  await storage.put("meta", "machineTrustResetVersion", 1);
  await storage.put("environments", env.envId, env);
  return env;
}

function makeHelloOk(overrides: Partial<SyncHelloOkPayload> = {}): SyncHelloOkPayload {
  return {
    peer: {
      deviceId: "browser-1",
      deviceName: "DAEX Web",
      platform: "macOS",
      deviceType: "browser",
      siteId: "site-1",
      dbVersion: 0,
    },
    brain: {
      deviceId: "host-device-1",
      deviceName: "Studio Mac",
      platform: "macOS",
      deviceType: "desktop",
      siteId: "host-site-1",
      dbVersion: 1,
    },
    serverDbVersion: 1,
    heartbeatIntervalMs: 60_000,
    pollIntervalMs: 5_000,
    projects: [
      { id: "project-1", displayName: "One", rootPath: "/one", isOpen: true, isAvailable: true },
      { id: "project-2", displayName: "Two", rootPath: "/two", isOpen: false, isAvailable: true },
    ],
    features: {
      fileAccess: true,
      terminalStreaming: true,
      chatStreaming: { enabled: true },
      invalidationOnlyV1: { enabled: true },
      compactInvalidationV1: { enabled: true },
      commandRouting: {
        supportedActions: ["lanes.list", "work.listSessions", "chat.openBundle"],
        actions: [
          { action: "lanes.list", scope: "project", policy: { viewerAllowed: true } },
          { action: "work.listSessions", scope: "project", policy: { viewerAllowed: true } },
          { action: "chat.openBundle", scope: "project", policy: { viewerAllowed: true } },
        ],
      },
    },
    ...overrides,
  } as unknown as SyncHelloOkPayload;
}

describe("Web instant sync architecture contracts", () => {
  it("isolates persisted WebDomainCache entries strictly by account and wipes on sign-out or switch", async () => {
    const storage = new MemoryDomainCacheStorage();
    const cache = new WebDomainCache(storage, { writeCoalesceMs: 10 });

    await cache.hydrate("user-a");
    expect(cache.put({
      machineKey: "machine-1",
      projectId: "proj-1",
      domain: "lanes",
      subKey: "object:{}",
      value: [{ id: "lane-a", name: "Secret A" }],
      signature: "sig-a",
    })).toBe(true);
    expect(cache.put({
      machineKey: "machine-1",
      projectId: "proj-1",
      domain: "chatSummary",
      subKey: "lead-1",
      value: { sessionId: "lead-1", title: "Lead Alpha" },
    })).toBe(true);
    await cache.flush();
    expect(storage.size()).toBe(2);

    const reloaded = new WebDomainCache(storage, { writeCoalesceMs: 10 });
    await reloaded.hydrate("user-a");
    expect(reloaded.peek({
      machineKey: "machine-1",
      projectId: "proj-1",
      domain: "lanes",
      subKey: "object:{}",
    })).toMatchObject({
      value: [{ id: "lane-a", name: "Secret A" }],
      signature: "sig-a",
    });

    await reloaded.hydrate("user-b");
    expect(reloaded.peek({
      machineKey: "machine-1",
      projectId: "proj-1",
      domain: "lanes",
      subKey: "object:{}",
    })).toBeNull();
    expect(storage.size()).toBe(0);

    vi.useFakeTimers();
    try {
      expect(reloaded.put({
        machineKey: "machine-1",
        projectId: "proj-1",
        domain: "sessions",
        subKey: "object:{}",
        value: [{ id: "s-b", title: "Beta Session" }],
      })).toBe(true);
      await reloaded.clearAll();
      await vi.advanceTimersByTimeAsync(100);
      expect(storage.size()).toBe(0);
      expect(reloaded.put({
        machineKey: "machine-1",
        projectId: "proj-1",
        domain: "sessions",
        subKey: "object:{}",
        value: [{ id: "s-anon" }],
      })).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("enforces bounded LRU eviction, oversized-entry rejection, and TTL expiry in WebDomainCache", async () => {
    const storage = new MemoryDomainCacheStorage();
    const cache = new WebDomainCache(storage, {
      maxEntries: 2,
      maxEntryBytes: 2_048,
      maxTotalBytes: 4_096,
      maxAgeMs: 60_000,
      writeCoalesceMs: 0,
    });
    await cache.hydrate("user-1");

    const now = Date.now();
    expect(cache.put({
      machineKey: "m1",
      projectId: "p1",
      domain: "chatSummary",
      subKey: "c1",
      value: { sessionId: "c1", title: "One" },
      savedAt: now,
    })).toBe(true);
    expect(cache.put({
      machineKey: "m1",
      projectId: "p1",
      domain: "chatSummary",
      subKey: "c2",
      value: { sessionId: "c2", title: "Two" },
      savedAt: now,
    })).toBe(true);

    // Touch c1 so c2 is evicted when c3 is inserted.
    expect(cache.peek({ machineKey: "m1", projectId: "p1", domain: "chatSummary", subKey: "c1" })).not.toBeNull();
    expect(cache.put({
      machineKey: "m1",
      projectId: "p1",
      domain: "chatSummary",
      subKey: "c3",
      value: { sessionId: "c3", title: "Three" },
      savedAt: now,
    })).toBe(true);
    await cache.flush();

    expect(cache.peek({ machineKey: "m1", projectId: "p1", domain: "chatSummary", subKey: "c1" })).not.toBeNull();
    expect(cache.peek({ machineKey: "m1", projectId: "p1", domain: "chatSummary", subKey: "c2" })).toBeNull();
    expect(cache.peek({ machineKey: "m1", projectId: "p1", domain: "chatSummary", subKey: "c3" })).not.toBeNull();
    expect(storage.size()).toBe(2);

    expect(cache.put({
      machineKey: "m1",
      projectId: "p1",
      domain: "chatSummary",
      subKey: "huge",
      value: { text: "x".repeat(4_000) },
    })).toBe(false);
    expect(cache.stats().entries).toBe(2);

    expect(cache.put({
      machineKey: "m1",
      projectId: "p1",
      domain: "lanes",
      subKey: "old",
      value: [{ id: "stale" }],
      savedAt: now - 120_000,
    })).toBe(true);
    await cache.flush();

    const reloaded = new WebDomainCache(storage, { maxAgeMs: 60_000 });
    await reloaded.hydrate("user-1");
    expect(reloaded.peek({ machineKey: "m1", projectId: "p1", domain: "lanes", subKey: "old" })).toBeNull();
  });

  it("switches projects in place without tearing down the WebSocket when host supports projectSwitchInPlaceV1", async () => {
    const storage = new MemoryStorage();
    const env = await seedEnvironment(storage, "project-1");
    const sockets: ScriptedSocket[] = [];
    vi.useFakeTimers();
    try {
      const client = new AdeSyncClient({
        storage,
        document: null,
        socketFactory: (url) => {
          const socket = new ScriptedSocket(url, (sock, envelope) => {
            if (envelope.type === "hello") {
              const base = makeHelloOk();
              sock.serverSend({
                type: "hello_ok",
                requestId: envelope.requestId,
                payload: {
                  ...base,
                  features: {
                    ...base.features,
                    projectSwitchInPlaceV1: true,
                    commandRouting: {
                      supportedActions: [],
                      actions: [],
                      actionGroups: [
                        {
                          scope: "project",
                          policy: { viewerAllowed: true },
                          actions: ["lanes.list", "work.listSessions", "chat.openBundle"],
                        },
                      ],
                    },
                  },
                },
              });
            } else if (envelope.type === "project_switch_request") {
              sock.serverSend({
                type: "project_switch_result",
                requestId: envelope.requestId,
                payload: {
                  ok: true,
                  project: { id: "project-2", displayName: "Two", rootPath: "/two", isOpen: true, isAvailable: true },
                },
              });
              sock.serverSend({
                type: "project_host_changed",
                requestId: envelope.requestId,
                payload: {
                  projectId: "project-2",
                  rootPath: "/two",
                  serverDbSiteId: "site-2",
                  serverDbVersion: 5,
                  features: {
                    ...makeHelloOk().features,
                    projectSwitchInPlaceV1: true,
                    commandRouting: { supportedActions: [], actions: [], actionsUnchanged: true },
                  },
                },
              });
            }
          });
          sockets.push(socket);
          return socket;
        },
      });

      const connecting = client.connect(env.envId, SIGNED_IN_RELAY);
      await vi.advanceTimersByTimeAsync(10);
      await connecting;

      expect(client.getCommandDescriptors().map((d) => d.action)).toEqual([
        "lanes.list",
        "work.listSessions",
        "chat.openBundle",
      ]);
      expect(client.supportsProjectSwitchInPlace()).toBe(true);
      expect(sockets).toHaveLength(1);

      const switched = await client.switchProject("project-2");
      expect(switched.ok).toBe(true);
      expect(sockets).toHaveLength(1);
      expect(sockets[0]!.readyState).toBe(1);
      expect(client.getStatus().activeProjectId).toBe("project-2");
      expect(client.getCommandDescriptors().map((d) => d.action)).toEqual([
        "lanes.list",
        "work.listSessions",
        "chat.openBundle",
      ]);
      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("probes quiet links fast on foreground return, re-subscribes active chats, and triggers foregroundResumed", async () => {
    const storage = new MemoryStorage();
    const env = await seedEnvironment(storage, "project-1");
    const visibility = new VisibilityHarness();
    const sockets: ScriptedSocket[] = [];
    vi.useFakeTimers();
    try {
      const client = new AdeSyncClient({
        storage,
        document: visibility.document,
        socketFactory: (url) => {
          const socket = new ScriptedSocket(url, (sock, envelope) => {
            if (envelope.type === "hello") {
              sock.serverSend({ type: "hello_ok", requestId: envelope.requestId, payload: makeHelloOk() });
            } else if (envelope.type === "heartbeat" && (envelope.payload as { kind?: string }).kind === "ping") {
              sock.serverSend({ type: "heartbeat", payload: { kind: "pong", sentAt: "", dbVersion: 0 } });
            }
          });
          sockets.push(socket);
          return socket;
        },
      });

      const connecting = client.connect(env.envId, SIGNED_IN_RELAY);
      await vi.advanceTimersByTimeAsync(10);
      await connecting;

      client.subscribeChat("lead-chat-1", {}, {});
      await vi.advanceTimersByTimeAsync(10);
      expect(sockets[0]!.sent.filter((e) => e.type === "chat_subscribe")).toHaveLength(1);
      sockets[0]!.serverSend({ type: "chat_event", payload: { sessionId: "lead-chat-1", seq: 7, event: { type: "status" } } });

      const resumed = vi.fn();
      client.onForegroundResumed(resumed);

      visibility.setVisibility("hidden");
      await vi.advanceTimersByTimeAsync(4_000);
      visibility.setVisibility("visible");
      await vi.advanceTimersByTimeAsync(50);

      expect(resumed).toHaveBeenCalledTimes(1);
      const subscribes = sockets[0]!.sent.filter((e) => e.type === "chat_subscribe");
      expect(subscribes).toHaveLength(2);
      expect(subscribes[1]!.payload).toMatchObject({ sessionId: "lead-chat-1", sinceSeq: 7 });
      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("serves conditional lanes.list with ifNoneMatch/notModified and paints persisted SWR lanes immediately on reload", async () => {
    const storage = new MemoryDomainCacheStorage();
    const cache = new WebDomainCache(storage, { writeCoalesceMs: 0 });
    await cache.hydrate("user-swr-1");

    const tableListeners = new Set<(tables: Set<string>) => void>();
    const commandCalls: Array<{ action: string; args: Record<string, unknown> }> = [];
    const fakeClient = {
      getStatus: () => ({
        state: "connected",
        readiness: "ready",
        selectedEnvId: "env-1",
        activeProjectId: "project-1",
        hostDeviceId: "host-device-1",
      }),
      subscribe: () => () => {},
      onTablesChanged: (listener: (tables: Set<string>) => void) => {
        tableListeners.add(listener);
        return () => tableListeners.delete(listener);
      },
      onChatEvent: () => () => {},
      onProjectCatalog: () => () => {},
      onBrainStatus: () => () => {},
      getProjectCatalog: async () => ({ projects: [] }),
      getCommandDescriptors: (): SyncRemoteCommandDescriptor[] => [
        { action: "lanes.list", scope: "project", policy: { viewerAllowed: true } },
      ],
      sendCommand: async (action: string, args: Record<string, unknown>) => {
        commandCalls.push({ action, args });
        if (action === "lanes.list" && args.conditional === true && args.ifNoneMatch === "sig-lanes-1") {
          return { lanes: [], signature: "sig-lanes-1", notModified: true };
        }
        return {
          lanes: [{ id: "lane-1", name: "main" }, { id: "lane-2", name: "feat" }],
          signature: "sig-lanes-1",
          notModified: false,
        };
      },
    } as unknown as AdeSyncClient;

    const adapter1 = createAdeWebAdapter(fakeClient, [], undefined, cache);
    adapter1.bindProject(TEST_PROJECT, "project-1");
    expect(await adapter1.ade.lanes.list({ includeArchived: false }, TEST_PIN, { allowSaved: true })).toEqual([
      { id: "lane-1", name: "main" },
      { id: "lane-2", name: "feat" },
    ]);
    await cache.flush();

    vi.useFakeTimers();
    try {
      for (const listener of tableListeners) listener(new Set(["lanes"]));
      await vi.advanceTimersByTimeAsync(300);
    } finally {
      vi.useRealTimers();
    }
    expect(await adapter1.ade.lanes.list({ includeArchived: false }, TEST_PIN, { allowSaved: true })).toEqual([
      { id: "lane-1", name: "main" },
      { id: "lane-2", name: "feat" },
    ]);
    expect(commandCalls.at(-1)?.args).toMatchObject({
      includeArchived: false,
      conditional: true,
      ifNoneMatch: "sig-lanes-1",
    });
    adapter1.dispose();

    const reloadedCache = new WebDomainCache(storage, { writeCoalesceMs: 0 });
    await reloadedCache.hydrate("user-swr-1");
    const callsBeforeReload = commandCalls.length;
    const adapter2 = createAdeWebAdapter(fakeClient, [], undefined, reloadedCache);
    adapter2.bindProject(TEST_PROJECT, "project-1");
    expect(await adapter2.ade.lanes.list({ includeArchived: false }, TEST_PIN, { allowSaved: true })).toEqual([
      { id: "lane-1", name: "main" },
      { id: "lane-2", name: "feat" },
    ]);
    await Promise.resolve();
    expect(commandCalls.length).toBe(callsBeforeReload + 1);
    expect(commandCalls.at(-1)?.args).toMatchObject({
      conditional: true,
      ifNoneMatch: "sig-lanes-1",
    });
    adapter2.dispose();
  });

  it("triggers agentChat.onEvent onResync when the connection resumes from background hibernation", () => {
    const foregroundListeners = new Set<() => void>();
    const fakeClient = {
      getStatus: () => ({
        state: "connected",
        readiness: "ready",
        selectedEnvId: "env-1",
        activeProjectId: "project-1",
        hostDeviceId: "host-device-1",
      }),
      subscribe: () => () => {},
      onTablesChanged: () => () => {},
      onChatEvent: () => () => {},
      onProjectCatalog: () => () => {},
      onBrainStatus: () => () => {},
      onForegroundResumed: (listener: () => void) => {
        foregroundListeners.add(listener);
        return () => foregroundListeners.delete(listener);
      },
      getProjectCatalog: async () => ({ projects: [] }),
      getCommandDescriptors: () => [],
    } as unknown as AdeSyncClient;

    const adapter = createAdeWebAdapter(fakeClient, []);
    adapter.bindProject(TEST_PROJECT, "project-1");
    const onResync = vi.fn();
    const off = adapter.ade.agentChat.onEvent(() => {}, TEST_PIN, { onResync });
    for (const listener of foregroundListeners) listener();
    expect(onResync).toHaveBeenCalledTimes(1);

    off();
    for (const listener of foregroundListeners) listener();
    expect(onResync).toHaveBeenCalledTimes(1);
    adapter.dispose();
  });

  it("rejects late writes with stale account tokens and serializes clearAll/hydrate without cross-account leakage", async () => {
    let writeStarted!: () => void;
    const writing = new Promise<void>((resolve) => { writeStarted = resolve; });
    let letWriteEnd!: () => void;
    const writeMayEnd = new Promise<void>((resolve) => { letWriteEnd = resolve; });
    class SlowStorage extends MemoryDomainCacheStorage {
      override async putMany(records: Parameters<MemoryDomainCacheStorage["putMany"]>[0]): Promise<void> {
        writeStarted();
        await writeMayEnd;
        await super.putMany(records);
      }
    }
    const storage = new SlowStorage();
    const cache = new WebDomainCache(storage, { writeCoalesceMs: 0 });
    await cache.hydrate("user-a");
    const userAToken = cache.captureWriteToken();
    expect(userAToken).not.toBeNull();

    // Start clearing user-a and immediately switch to user-b.
    cache.put({
      machineKey: "m1",
      projectId: "p1",
      domain: "lanes",
      subKey: "k1",
      value: [{ id: "a-secret" }],
      token: userAToken,
    });
    // The write is already on its way to the disk when the account is cleared.
    void cache.flush();
    await writing;
    const clearPromise = cache.clearAll();
    const hydrateB = cache.hydrate("user-b");
    letWriteEnd();
    await Promise.all([clearPromise, hydrateB]);
    expect(storage.size()).toBe(0);

    // A late in-flight read from user-a must NEVER write into user-b's cache.
    expect(cache.put({
      machineKey: "m1",
      projectId: "p1",
      domain: "lanes",
      subKey: "k1",
      value: [{ id: "a-late-leak" }],
      token: userAToken,
    })).toBe(false);
    expect(cache.peek({ machineKey: "m1", projectId: "p1", domain: "lanes", subKey: "k1" })).toBeNull();

    // User-b's own writes succeed and survive flush.
    const userBToken = cache.captureWriteToken();
    expect(cache.put({
      machineKey: "m1",
      projectId: "p1",
      domain: "lanes",
      subKey: "k1",
      value: [{ id: "b-clean" }],
      token: userBToken,
    })).toBe(true);
    await cache.flush();
    const reloaded = new WebDomainCache(storage, { writeCoalesceMs: 0 });
    await reloaded.hydrate("user-b");
    expect(reloaded.peek({ machineKey: "m1", projectId: "p1", domain: "lanes", subKey: "k1" })?.value).toEqual([
      { id: "b-clean" },
    ]);

    // This page forgets a computer whose rows another tab saved later.
    cache.put({ machineKey: "m2", projectId: "p1", domain: "lanes", subKey: "k1", value: [{ id: "b-other" }], token: userBToken });
    await cache.flush();
    expect(storage.size()).toBe(2);
    reloaded.deleteMatching({ machineKey: "m2" });
    await reloaded.flush();
    expect(storage.size()).toBe(1);

    // Another tab signs user-b out. This page still holds that account's
    // token, and its next account check must not open the saved rows again.
    reloaded.revokeAccount("user-b");
    await reloaded.hydrate("user-b");
    expect(reloaded.captureWriteToken()).toBeNull();
    await reloaded.flush();
    expect(storage.size()).toBe(0);
  });

  it("aborts in-place project switch on disconnect without falling back to re-dial, and serializes concurrent switches", async () => {
    const storage = new MemoryStorage();
    const env = await seedEnvironment(storage, "project-1");
    const sockets: ScriptedSocket[] = [];
    const pendingSwitches: Array<{ sock: ScriptedSocket; requestId: string; projectId: string }> = [];
    vi.useFakeTimers();
    try {
      const client = new AdeSyncClient({
        storage,
        document: null,
        socketFactory: (url) => {
          const socket = new ScriptedSocket(url, (sock, envelope) => {
            if (envelope.type === "hello") {
              const base = makeHelloOk();
              sock.serverSend({
                type: "hello_ok",
                requestId: envelope.requestId,
                payload: {
                  ...base,
                  projects: [
                    { id: "project-1", displayName: "One", rootPath: "/one", isOpen: true, isAvailable: true },
                    { id: "project-2", displayName: "Two", rootPath: "/two", isOpen: false, isAvailable: true },
                    { id: "project-3", displayName: "Three", rootPath: "/three", isOpen: false, isAvailable: true },
                  ],
                  features: { ...base.features, projectSwitchInPlaceV1: true },
                },
              });
            } else if (envelope.type === "project_switch_request") {
              const projectId = String((envelope.payload as { projectId?: string }).projectId ?? "");
              pendingSwitches.push({ sock, requestId: envelope.requestId ?? "", projectId });
            }
          });
          sockets.push(socket);
          return socket;
        },
      });

      const connecting = client.connect(env.envId, SIGNED_IN_RELAY);
      await vi.advanceTimersByTimeAsync(10);
      await connecting;
      expect(sockets).toHaveLength(1);

      // Fire two concurrent switches: the second must wait for the first to finish before sending.
      const switch2 = client.switchProject("project-2");
      const switch3 = client.switchProject("project-3");
      await vi.advanceTimersByTimeAsync(10);
      expect(pendingSwitches).toHaveLength(1);
      expect(pendingSwitches[0]!.projectId).toBe("project-2");

      // Complete project-2 switch in place.
      const first = pendingSwitches.shift()!;
      first.sock.serverSend({
        type: "project_switch_result",
        requestId: first.requestId,
        payload: { ok: true, project: { id: "project-2", displayName: "Two", rootPath: "/two", isOpen: true, isAvailable: true } },
      });
      first.sock.serverSend({
        type: "project_host_changed",
        requestId: first.requestId,
        payload: {
          projectId: "project-2",
          rootPath: "/two",
          serverDbSiteId: "site-2",
          serverDbVersion: 2,
          features: { ...makeHelloOk().features, projectSwitchInPlaceV1: true },
        },
      });
      expect((await switch2).ok).toBe(true);
      await vi.advanceTimersByTimeAsync(10);

      // Now project-3 is in flight; disconnect mid-switch and verify it does NOT re-dial.
      expect(pendingSwitches).toHaveLength(1);
      expect(pendingSwitches[0]!.projectId).toBe("project-3");
      const switch3Rejected = expect(switch3).rejects.toThrow();
      client.disconnect();
      await vi.advanceTimersByTimeAsync(10);
      await switch3Rejected;
      expect(sockets).toHaveLength(1);
      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps its project and its work through a host handoff it did not finish yet, or did not ask for", async () => {
    const storage = new MemoryStorage();
    const env = await seedEnvironment(storage, "project-1");
    const sockets: ScriptedSocket[] = [];
    vi.useFakeTimers();
    try {
      const client = new AdeSyncClient({
        storage,
        document: null,
        socketFactory: (url) => {
          const socket = new ScriptedSocket(url, (sock, envelope) => {
            if (envelope.type !== "hello") return;
            const base = makeHelloOk();
            sock.serverSend({
              type: "hello_ok",
              requestId: envelope.requestId,
              payload: { ...base, features: { ...base.features, projectSwitchInPlaceV1: true } },
            });
          });
          sockets.push(socket);
          return socket;
        },
      });
      const connecting = client.connect(env.envId, SIGNED_IN_RELAY);
      await vi.advanceTimersByTimeAsync(10);
      await connecting;
      const sock = sockets[0]!;
      const sent = (type: SyncEnvelope["type"]) => sock.sent.filter((entry) => entry.type === type);
      const project = (id: string, isOpen: boolean) => ({ id, displayName: id, rootPath: `/${id}`, isOpen, isAvailable: true });
      const hostChanged = (projectId: string) => sock.serverSend({
        type: "project_host_changed",
        payload: {
          projectId,
          rootPath: `/${projectId}`,
          serverDbSiteId: `site-${projectId}`,
          serverDbVersion: 2,
          features: { ...makeHelloOk().features, projectSwitchInPlaceV1: true },
        },
      });

      client.subscribeChat("scout-chat", { chatScope: "bot", botId: "scout-1" }, {});
      expect(sent("chat_subscribe")).toHaveLength(1);

      // Another device moves the computer: the old host answers nothing more.
      const lost = expect(client.sendCommand("lanes.list", {})).rejects.toMatchObject({
        code: "connection_lost_outcome_unknown",
      });
      await vi.advanceTimersByTimeAsync(0);
      hostChanged("project-2");
      await lost;
      expect(sent("chat_subscribe").map((entry) => (entry.payload as { sessionId: string }).sessionId))
        .toEqual(["scout-chat", "scout-chat"]);
      expect(client.getStatus().activeProjectId).toBe("project-1");

      // This browser's own switch: the old host's catalog names the target
      // before the new host does. It must not be read as another client's move.
      const switching = client.switchProject("project-2");
      await vi.advanceTimersByTimeAsync(0);
      expect(sent("project_switch_request")).toHaveLength(1);
      sock.serverSend({
        type: "project_switch_result",
        requestId: sent("project_switch_request")[0]!.requestId,
        payload: { ok: true, project: project("project-2", true) },
      });
      await vi.advanceTimersByTimeAsync(0);
      sock.serverSend({
        type: "project_catalog",
        payload: { projects: [project("project-1", false), project("project-2", true)] },
      });
      await vi.advanceTimersByTimeAsync(0);
      hostChanged("project-2");
      expect((await switching).ok).toBe(true);
      expect(sent("project_switch_request")).toHaveLength(1);
      expect(client.getStatus().activeProjectId).toBe("project-2");
      expect(sockets).toHaveLength(1);
      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-subscribes retired chat streams when returning to a project after an in-place project switch", async () => {
    const storage = new MemoryStorage();
    const env = await seedEnvironment(storage, "project-1");
    const sockets: ScriptedSocket[] = [];
    vi.useFakeTimers();
    try {
      const client = new AdeSyncClient({
        storage,
        document: null,
        socketFactory: (url) => {
          const socket = new ScriptedSocket(url, (sock, envelope) => {
            if (envelope.type === "hello") {
              const base = makeHelloOk();
              sock.serverSend({
                type: "hello_ok",
                requestId: envelope.requestId,
                payload: { ...base, features: { ...base.features, projectSwitchInPlaceV1: true } },
              });
            } else if (envelope.type === "project_switch_request") {
              const target = String((envelope.payload as { projectId?: string }).projectId ?? "");
              sock.serverSend({
                type: "project_switch_result",
                requestId: envelope.requestId,
                payload: { ok: true, project: { id: target, displayName: target, rootPath: `/${target}`, isOpen: true, isAvailable: true } },
              });
              sock.serverSend({
                type: "project_host_changed",
                requestId: envelope.requestId,
                payload: {
                  projectId: target,
                  rootPath: `/${target}`,
                  serverDbSiteId: `site-${target}`,
                  serverDbVersion: 3,
                  features: { ...makeHelloOk().features, projectSwitchInPlaceV1: true },
                },
              });
            } else if (envelope.type === "command") {
              const commandId = String((envelope.payload as { commandId?: string }).commandId ?? "");
              sock.serverSend({
                type: "command_result",
                requestId: envelope.requestId,
                payload: {
                  commandId,
                  ok: true,
                  result: {
                    summary: { sessionId: "lead-1", title: "Lead One" },
                    history: { sessionId: "lead-1", events: [], truncated: false, sessionFound: true },
                  },
                },
              });
            }
          });
          sockets.push(socket);
          return socket;
        },
      });

      const connecting = client.connect(env.envId, SIGNED_IN_RELAY);
      await vi.advanceTimersByTimeAsync(10);
      await connecting;

      const adapter = createAdeWebAdapter(client, []);
      adapter.bindProject(TEST_PROJECT, "project-1");

      await adapter.ade.agentChat.openBundle?.({ sessionId: "lead-1" }, TEST_PIN);
      await vi.advanceTimersByTimeAsync(10);
      expect(sockets[0]!.sent.filter((e) => e.type === "chat_subscribe")).toHaveLength(1);
      expect(client.hasChatSubscription("lead-1")).toBe(true);

      // Switch to project-2 (retires active project-1 streams) then back to project-1.
      await client.switchProject("project-2");
      expect(client.hasChatSubscription("lead-1")).toBe(false);
      await client.switchProject("project-1");

      // Re-opening lead-1 on the same adapter MUST re-send `chat_subscribe`.
      await adapter.ade.agentChat.openBundle?.({ sessionId: "lead-1" }, TEST_PIN);
      await vi.advanceTimersByTimeAsync(10);
      expect(sockets[0]!.sent.filter((e) => e.type === "chat_subscribe")).toHaveLength(2);
      adapter.dispose();
      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the saved session list first, builds the host's delta on it, and saves the rebuilt list, never a refusal", async () => {
    const cache = new WebDomainCache(new MemoryDomainCacheStorage(), { writeCoalesceMs: 0 });
    await cache.hydrate("user-sessions-1");
    const args = { settledLimit: 50 };
    const place = { machineKey: "env-1", projectId: "project-1", domain: "sessions" as const, subKey: stableCacheKey(args) };
    const row = (id: string, title = id) => ({ id, ptyId: null, title });
    cache.put({ ...place, value: [row("a"), row("b")], signature: "s1" });

    const asked: Record<string, unknown>[] = [];
    let answer: () => unknown = () => null;
    const fakeClient = {
      getStatus: () => ({ state: "connected", readiness: "ready", selectedEnvId: "env-1", activeProjectId: "project-1", hostDeviceId: "host-device-1" }),
      subscribe: () => () => {},
      onTablesChanged: () => () => {},
      onChatEvent: () => () => {},
      onProjectCatalog: () => () => {},
      onBrainStatus: () => () => {},
      getProjectCatalog: async () => ({ projects: [] }),
      getCommandDescriptors: (): SyncRemoteCommandDescriptor[] => [
        { action: "work.listSessions", scope: "project", policy: { viewerAllowed: true } },
      ],
      sendCommand: async (_action: string, sent: Record<string, unknown>) => {
        asked.push(sent);
        return answer();
      },
    } as unknown as AdeSyncClient;
    /** A page load: the first list, the host's answer behind it, and how often the list was announced again. */
    const load = async (reply: () => unknown, then?: (adapter: ReturnType<typeof createAdeWebAdapter>) => Promise<void>) => {
      answer = reply;
      const adapter = createAdeWebAdapter(fakeClient, [], undefined, cache);
      adapter.bindProject(TEST_PROJECT, "project-1");
      const changed = vi.fn();
      adapter.ade.sessions.onChanged(changed, TEST_PIN);
      const first = await adapter.ade.sessions.list(args, TEST_PIN, { allowSaved: true });
      await new Promise((resolve) => setImmediate(resolve));
      await then?.(adapter);
      adapter.dispose();
      return { titles: first.map((entry) => entry.title), changes: changed.mock.calls.length };
    };

    const delta = { baseSignature: "s1", upserted: [row("b", "renamed"), row("c")], removedIds: ["a"], order: ["c", "b"] };
    expect(await load(() => ({ signature: "s2", notModified: false, delta }))).toEqual({ titles: ["a", "b"], changes: 1 });
    expect(asked.at(-1)).toMatchObject({ conditional: true, ifNoneMatch: "s1", acceptDelta: true });
    const rebuilt = { value: [row("c"), row("b", "renamed")], signature: "s2" };
    expect(cache.peek(place)).toMatchObject(rebuilt);

    expect(await load(() => ({ signature: "s2", notModified: true }))).toEqual({ titles: ["c", "renamed"], changes: 0 });
    expect(asked).toHaveLength(2);

    const refuse = () => { throw Object.assign(new Error("Not open."), { code: "project_not_open" }); };
    expect(await load(refuse)).toEqual({ titles: ["c", "renamed"], changes: 0 });
    expect(cache.peek(place)).toMatchObject(rebuilt);

    // The link drops behind the saved list, then the computer refuses: that is not "no sessions".
    const lose = () => { throw Object.assign(new Error("Connection lost."), { code: "disconnected" }); };
    expect(await load(lose, async (adapter) => {
      answer = refuse;
      await expect(adapter.ade.sessions.list(args, TEST_PIN)).rejects.toThrow("could not list");
    })).toEqual({ titles: ["c", "renamed"], changes: 0 });
  });

  it("fences stale SWR lanes responses against mid-flight invalidations and detects same-length legacy bare-array updates", async () => {
    const storage = new MemoryDomainCacheStorage();
    const cache = new WebDomainCache(storage, { writeCoalesceMs: 0 });
    await cache.hydrate("user-epoch-1");
    cache.put({
      machineKey: "env-1",
      projectId: "project-1",
      domain: "lanes",
      subKey: ROSTER_LANES_KEY,
      value: [{ id: "lane-1", name: "old-name" }],
      signature: null,
    });
    await cache.flush();

    const tableListeners = new Set<(tables: Set<string>) => void>();
    let resolveFirstFetch: ((value: unknown) => void) | null = null;
    let callCount = 0;
    const fakeClient = {
      getStatus: () => ({
        state: "connected",
        readiness: "ready",
        selectedEnvId: "env-1",
        activeProjectId: "project-1",
        hostDeviceId: "host-device-1",
      }),
      subscribe: () => () => {},
      onTablesChanged: (listener: (tables: Set<string>) => void) => {
        tableListeners.add(listener);
        return () => tableListeners.delete(listener);
      },
      onChatEvent: () => () => {},
      onProjectCatalog: () => () => {},
      onBrainStatus: () => () => {},
      getProjectCatalog: async () => ({ projects: [] }),
      getCommandDescriptors: (): SyncRemoteCommandDescriptor[] => [
        { action: "lanes.list", scope: "project", policy: { viewerAllowed: true } },
      ],
      sendCommand: async () => {
        callCount += 1;
        if (callCount === 1) {
          return await new Promise((resolve) => {
            resolveFirstFetch = resolve;
          });
        }
        return [{ id: "lane-1", name: "renamed-same-length" }];
      },
    } as unknown as AdeSyncClient;

    const adapter = createAdeWebAdapter(fakeClient, [], undefined, cache);
    adapter.bindProject(TEST_PROJECT, "project-1");

    const lifecycleEvents: unknown[] = [];
    adapter.ade.lanes.onLifecycleEvent((event) => lifecycleEvents.push(event), TEST_PIN);

    // SWR paints cached lane immediately and kicks off call #1 in background.
    expect(await adapter.ade.lanes.list(ROSTER_LANES, TEST_PIN, { allowSaved: true })).toEqual([{ id: "lane-1", name: "old-name" }]);
    expect(resolveFirstFetch).not.toBeNull();

    // Invalidation lands BEFORE call #1 resolves.
    vi.useFakeTimers();
    try {
      for (const listener of tableListeners) listener(new Set(["lanes"]));
      await vi.advanceTimersByTimeAsync(300);
    } finally {
      vi.useRealTimers();
    }
    const invalidationsBeforeLateResolve = lifecycleEvents.length;

    // Call #1 resolves late with stale data: must NOT emit a bogus update or overwrite cache.
    resolveFirstFetch!([{ id: "lane-1", name: "stale-in-flight" }]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(lifecycleEvents.length).toBe(invalidationsBeforeLateResolve);
    expect(cache.peek({ machineKey: "env-1", projectId: "project-1", domain: "lanes", subKey: ROSTER_LANES_KEY })?.value)
      .toEqual([{ id: "lane-1", name: "old-name" }]);

    // Fresh fetch returns same-length array with a renamed lane (legacy bare array host).
    const fresh = await adapter.ade.lanes.list(ROSTER_LANES, TEST_PIN, { allowSaved: true });
    expect(fresh).toEqual([{ id: "lane-1", name: "renamed-same-length" }]);
    expect(cache.peek({ machineKey: "env-1", projectId: "project-1", domain: "lanes", subKey: ROSTER_LANES_KEY })?.value)
      .toEqual([{ id: "lane-1", name: "renamed-same-length" }]);
    adapter.dispose();
  });

  it("clears pendingForegroundResync when the tab hides again before the return ping resolves", async () => {
    const storage = new MemoryStorage();
    const env = await seedEnvironment(storage, "project-1");
    const visibility = new VisibilityHarness();
    let activeSocket: ScriptedSocket | null = null;
    vi.useFakeTimers();
    try {
      const client = new AdeSyncClient({
        storage,
        document: visibility.document,
        socketFactory: (url) => {
          const socket = new ScriptedSocket(url, (sock, envelope) => {
            if (envelope.type === "hello") {
              sock.serverSend({ type: "hello_ok", requestId: envelope.requestId, payload: makeHelloOk() });
            }
            // Deliberately hold heartbeat pong until we send it manually after re-hide.
          });
          activeSocket = socket;
          return socket;
        },
      });

      const connecting = client.connect(env.envId, SIGNED_IN_RELAY);
      await vi.advanceTimersByTimeAsync(10);
      await connecting;

      const resumed = vi.fn();
      client.onForegroundResumed(resumed);

      visibility.setVisibility("hidden");
      await vi.advanceTimersByTimeAsync(4_000);
      visibility.setVisibility("visible");
      await vi.advanceTimersByTimeAsync(50);

      // Hide again before pong arrives.
      visibility.setVisibility("hidden");
      activeSocket!.serverSend({ type: "heartbeat", payload: { kind: "pong", sentAt: "", dbVersion: 0 } });
      await vi.advanceTimersByTimeAsync(50);

      expect(resumed).not.toHaveBeenCalled();
      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  describe("small image upload", () => {
    const save = "chat.savePrivateTempAttachment";
    const legacySave = "chat.saveTempAttachment";
    const begin = "chat.beginTempFileAttachment";
    const oldHost = [legacySave, begin, "chat.appendTempFileAttachmentChunk", "chat.finishTempFileAttachment", "chat.abortTempFileAttachment"];
    const png = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
    type Command = { commandId: string; action: string; projectId: string };

    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    const answered = { path: "/a.png", mimeType: "image/png", byteLength: 8 };

    /** A host that lists `actions`; `answer` returns a save's result, null to lose the reply, or "drop" to lose the socket too. */
    async function openHost(actions: string[], answer: (nth: number) => object | null | "drop") {
      let reachable = true;
      let sockets = 0;
      const storage = new MemoryStorage();
      const env = await seedEnvironment(storage, "project-1");
      const commands: Command[] = [];
      const client = new AdeSyncClient({
        storage,
        document: null,
        socketFactory: (url) => (sockets += 1, new ScriptedSocket(url, (sock, envelope) => {
          if (!reachable) return sock.close(1006);
          if (envelope.type === "hello") {
            const base = makeHelloOk();
            const listed = actions.map((action) => ({ action, scope: "project", policy: { viewerAllowed: true } }));
            sock.serverSend({ type: "hello_ok", requestId: envelope.requestId, payload: {
              ...base, features: { ...base.features, commandRouting: { supportedActions: actions, actions: listed } },
            } });
          } else if (envelope.type === "heartbeat" && (envelope.payload as { kind?: string }).kind === "ping") {
            sock.serverSend({ type: "heartbeat", payload: { kind: "pong", sentAt: "", dbVersion: 0 } });
          } else if (envelope.type === "command" && [save, ...oldHost].includes((envelope.payload as Command).action)) {
            const { commandId, action, projectId } = envelope.payload as Command;
            commands.push({ commandId, action, projectId });
            const result = action === save ? answer(commands.length) : undefined;
            if (result === null) return;
            if (result === "drop") return sock.close(1006);
            sock.serverSend({ type: "command_result", requestId: envelope.requestId, payload: result
              ? { commandId, ok: true, result }
              : { commandId, ok: false, error: { code: "command_failed", message: "chunked route" } } });
          }
        })),
      });
      const connecting = client.connect(env.envId, SIGNED_IN_RELAY);
      await vi.advanceTimersByTimeAsync(10);
      await connecting;
      const adapter = createAdeWebAdapter(client);
      adapter.bindProject(TEST_PROJECT, "project-1");
      const stage = (bytes: number[], canRetry?: () => boolean, cancelled?: () => boolean, filename = "a.png") => {
        const result = adapter.ade.agentChat.stageBrowserAttachment!(
          { file: new File([new Uint8Array(bytes)], filename), filename, canRetry, cancelled }, TEST_PIN,
        );
        void result.catch(() => undefined);
        return result;
      };
      return {
        client, commands, stage,
        sockets: () => sockets,
        goOffline: () => { reachable = false; },
        reconnect: () => { client.disconnect(); return client.connect(env.envId, SIGNED_IN_RELAY); },
        openAnotherProject: () => adapter.bindProject({ ...TEST_PROJECT, rootPath: "/repos/other" }, "project-2"),
        close: () => { adapter.dispose(); client.disconnect(); },
      };
    }

    it("takes one command, and repeats its id when the reply is lost", async () => {
      const host = await openHost([save, ...oldHost], (nth) => (nth === 1 ? null : answered));
      const stored = host.stage(png, () => true);
      await vi.advanceTimersByTimeAsync(67_000);
      await expect(stored).resolves.toEqual(answered);
      expect(host.commands).toHaveLength(2);
      expect(host.commands[0]).toMatchObject({ action: save, projectId: "project-1" });
      expect(host.commands[1]).toEqual(host.commands[0]);
      host.close();
    });

    it("waits for a dropped link to come back, then repeats the same id once", async () => {
      const host = await openHost([save, ...oldHost], (nth) => (nth === 1 ? "drop" : answered));
      // As the composer does: no while its computer reads offline.
      const stored = host.stage(png, () => host.client.getStatus().readiness === "ready");
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(stored).resolves.toEqual(answered);
      expect(host.commands).toHaveLength(2);
      expect(host.commands[1]).toEqual(host.commands[0]);
      expect(host.sockets()).toBe(2);
      host.close();
    });

    type Host = Awaited<ReturnType<typeof openHost>>;
    it.each<[string, (host: Host, page: { cancelled: boolean; canRetry: boolean }) => unknown]>([
      ["the upload is cancelled", (_host, page) => { page.cancelled = true; }],
      ["the page no longer allows it", (_host, page) => { page.canRetry = false; }],
      ["someone disconnects and connects again", (host) => host.reconnect()],
      ["another project is opened", (host) => host.openAnotherProject()],
      ["the computer stays away", (host) => host.goOffline()],
    ])("sends nothing again when, during the wait, %s", async (_case, change) => {
      const host = await openHost([save, ...oldHost], (nth) => (nth === 1 ? "drop" : answered));
      const page = { cancelled: false, canRetry: true };
      let settled = false;
      const lost = host.stage(png, () => page.canRetry, () => page.cancelled);
      void lost.catch(() => undefined).then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(500);
      expect(host.commands).toHaveLength(1);
      void change(host, page);
      await vi.advanceTimersByTimeAsync(16_000);
      expect(settled).toBe(true);
      await expect(lost).rejects.toMatchObject({ code: "connection_lost_outcome_unknown" });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(host.commands).toHaveLength(1);
      host.close();
    });

    it.each([
      ["the host lists only the older save action", oldHost, png, "a.png"],
      ["the bytes are not what the name says", [save, ...oldHost], [1, 2, 3], "a.png"],
      ["the name is only an extension", [save, ...oldHost], png, ".png"],
    ])("goes in chunks when %s", async (_case, actions, bytes, filename) => {
      const host = await openHost(actions, () => { throw new Error("The single save ran."); });
      const chunked = host.stage(bytes, undefined, undefined, filename);
      await vi.advanceTimersByTimeAsync(10);
      await expect(chunked).rejects.toThrow("chunked route");
      expect(host.commands.map(({ action }) => action)).toEqual([begin]);
      host.close();
    });

    it.each([[undefined], [7]])("refuses an answer whose stored size is %s", async (byteLength) => {
      const host = await openHost([save, ...oldHost], () => ({ path: "/a.png", mimeType: "image/png", byteLength }));
      const short = host.stage(png);
      await vi.advanceTimersByTimeAsync(10);
      await expect(short).rejects.toThrow("Incomplete attachment upload.");
      host.close();
    });

    it("refuses a command id that is still waiting, and still answers the first caller", async () => {
      const host = await openHost([save, ...oldHost], (nth) => (nth === 1 ? null : { nth }));
      const first = host.client.sendCommand(save, {}, { commandId: "same", timeoutMs: 1_000 });
      const lost = expect(first).rejects.toMatchObject({ code: "timeout" });
      await expect(host.client.sendCommand(save, {}, { commandId: "same" })).rejects.toMatchObject({ code: "duplicate_command_id" });
      expect(host.commands).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_000);
      await lost;
      // Settled: the same id may go out again.
      await expect(host.client.sendCommand(save, {}, { commandId: "same" })).resolves.toEqual({ nth: 2 });
      host.close();
    });
  });

  it("scopes synthetic in-place switch invalidation in federated + standalone adapters without suppressing real, handoff, or reconnect refreshes", async () => {
    const storage = new MemoryStorage();
    const env = await seedEnvironment(storage, "project-1");
    const sent: Array<{ action: string; projectId: string | null }> = [];
    let sock: ScriptedSocket | null = null;
    let aiVersion = 1;
    let openOnReconnect = "project-1";
    const actions = ["lanes.list", "prs.list", "ai.getStatus"];
    const features = {
      ...makeHelloOk().features,
      projectSwitchInPlaceV1: true,
      commandRouting: {
        supportedActions: actions,
        actions: actions.map((action) => ({
          action,
          scope: action === "ai.getStatus" ? ("runtime" as const) : ("project" as const),
          policy: { viewerAllowed: true },
        })),
      },
    };
    const p1 = { id: "project-1", displayName: "One", rootPath: "/one", defaultBaseRef: "main", lastOpenedAt: "", laneCount: 1, isCached: true, isOpen: true, isAvailable: true };
    const p2 = { id: "project-2", displayName: "Two", rootPath: "/two", defaultBaseRef: "main", lastOpenedAt: "", laneCount: 1, isCached: true, isOpen: false, isAvailable: true };
    const makeProjects = (openId: string) => [p1, p2].map((p) => ({ ...p, isOpen: p.id === openId }));
    vi.useFakeTimers();
    try {
      const client = new AdeSyncClient({
        storage,
        document: null,
        socketFactory: (url) => {
          const s = new ScriptedSocket(url, (socket, envelope) => {
            if (envelope.type === "hello") {
              socket.serverSend({
                type: "hello_ok",
                requestId: envelope.requestId,
                payload: { ...makeHelloOk(), projects: makeProjects(openOnReconnect), features },
              });
            } else if (envelope.type === "project_switch_request") {
              const target = String((envelope.payload as { projectId?: string }).projectId ?? "");
              const proj = target === "project-2" ? { ...p2, isOpen: true } : { ...p1, isOpen: true };
              socket.serverSend({ type: "project_switch_result", requestId: envelope.requestId, payload: { ok: true, project: proj } });
              socket.serverSend({
                type: "project_host_changed",
                requestId: envelope.requestId,
                payload: { projectId: target, rootPath: proj.rootPath, serverDbSiteId: `site-${target}`, serverDbVersion: 3, features },
              });
            } else if (envelope.type === "command") {
              const payload = envelope.payload as { commandId?: string; action?: string; projectId?: string | null };
              const action = String(payload.action ?? "");
              const projectId = payload.projectId ?? envelope.projectId ?? null;
              sent.push({ action, projectId });
              const result = action === "ai.getStatus"
                ? { availableProviders: {}, version: aiVersion }
                : action === "prs.list"
                  ? { prs: [], signature: `prs-${projectId}` }
                  : { lanes: [], signature: `lanes-${projectId}` };
              socket.serverSend({ type: "command_result", requestId: envelope.requestId, payload: { commandId: String(payload.commandId ?? ""), ok: true, result } });
            }
          });
          sock = s;
          return s;
        },
      });
      const fakeAccount = {
        getSnapshot: () => ({ state: "signed_in", userId: "account-user-1", machines: [] }),
        subscribe: () => () => {},
        onMachinesChanged: () => () => {},
        onSessionCleared: () => () => {},
        getRelayBaseUrls: () => [],
        getAccessToken: async () => "tok",
        readAccountProjects: async () => ({ state: "ready", projects: [] }),
        peekLatestReleases: () => ({ stable: null, beta: null }),
        readLatestReleases: async () => ({ stable: null, beta: null }),
      };
      const manager = new WebMachineSessionManager(client, fakeAccount as never);
      manager.setRelayAccess(SIGNED_IN_RELAY);
      manager.replaceEnvironments([env]);
      const federated = createFederatedWebAdapter({ manager, accountClient: fakeAccount as never, accountKey: "account-user-1", fallbackClient: client });
      const connectP = manager.connectEnvironment(env.envId);
      await vi.advanceTimersByTimeAsync(10);
      await connectP;

      // 1. Prime project-1 ai.getStatus (v1), switch to project-2, then switch back via federated.openProject.
      const pin1 = await federated.openProject(env.envId, "project-1");
      expect(((await federated.ade.ai.getStatus({}, pin1)) as { version?: number }).version).toBe(1);
      const pin2 = await federated.openProject(env.envId, "project-2");
      let pinnedP1Prs = 0;
      let pinnedP1ChatResyncs = 0;
      const pinnedP1ChatEvents: string[] = [];
      let outgoingP2Lanes = 0;
      const stopPinned1 = federated.ade.prs.onEvent(() => { pinnedP1Prs += 1; }, pin1);
      const stopPinned1Chat = federated.ade.agentChat.onEvent(
        (event) => { pinnedP1ChatEvents.push(event.sessionId); },
        pin1,
        { onResync: () => { pinnedP1ChatResyncs += 1; } },
      );
      const stopOutgoing2 = federated.ade.lanes.onLifecycleEvent(() => { outgoingP2Lanes += 1; }, pin2);
      // While project-2 is active on the shared client, a foreign project-2 chat event never leaks into parked project-1.
      sock!.serverSend({
        type: "chat_event",
        projectId: "project-2",
        payload: { sessionId: "p2-chat", seq: 1, timestamp: new Date().toISOString(), event: { type: "text", text: "from p2" } },
      });
      await vi.advanceTimersByTimeAsync(10);
      expect(pinnedP1ChatEvents).toEqual([]);
      aiVersion = 2;
      sent.length = 0;

      await federated.openProject(env.envId, "project-1");
      expect(outgoingP2Lanes).toBe(0);
      expect(sent).toEqual([{ action: "prs.list", projectId: "project-1" }]);
      expect(pinnedP1Prs).toBe(1);
      // Returning to project-1 in-place triggers onResync on its mounted chat listener so retired streams converge.
      expect(pinnedP1ChatResyncs).toBe(1);
      stopPinned1Chat();

      // Post-switch mounted surface reads once (fresh ai.getStatus v2) with zero 250 ms duplicate wave.
      let postMountLanes = 0;
      const stopPostMount = federated.ade.lanes.onLifecycleEvent(() => { postMountLanes += 1; }, pin1);
      await federated.ade.lanes.list({ includeArchived: false, includeStatus: false }, pin1);
      expect(((await federated.ade.ai.getStatus({}, pin1)) as { version?: number }).version).toBe(2);
      await vi.advanceTimersByTimeAsync(350);
      expect(postMountLanes).toBe(0);
      expect(sent.filter((c) => c.action === "lanes.list")).toHaveLength(1);

      // 2. Real fullRefresh batch right after switch AND unscoped batch after unsolicited handoff are never dropped.
      sock!.serverSend({ type: "invalidation_batch", payload: { fromDbVersion: 3, toDbVersion: 4, tables: [], fullRefresh: true } });
      await vi.advanceTimersByTimeAsync(300);
      expect(postMountLanes).toBe(1);

      outgoingP2Lanes = 0;
      sock!.serverSend({ type: "project_host_changed", requestId: null, payload: { projectId: "project-2", rootPath: "/two", serverDbSiteId: "site-project-2", serverDbVersion: 4, features } });
      sock!.serverSend({ type: "invalidation_batch", payload: { fromDbVersion: 4, toDbVersion: 5, tables: ["lane_state_snapshots"], fullRefresh: false } });
      await vi.advanceTimersByTimeAsync(300);
      expect(outgoingP2Lanes).toBe(1);

      // 3. Reconnect never emits while readiness === "restoring" and refreshes once on "ready".
      const readinessOnInvalidation: string[] = [];
      const stopCheck = federated.ade.lanes.onLifecycleEvent(() => { readinessOnInvalidation.push(client.getStatus().readiness); }, pin1);
      openOnReconnect = "project-1";
      sock!.close(1006, "drop");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(readinessOnInvalidation).toEqual(["ready"]);
      // Host restarting on another project reasserts project-1 once ready (never while restoring).
      readinessOnInvalidation.length = 0;
      openOnReconnect = "project-2";
      sock!.close(1006, "drop-other");
      await vi.advanceTimersByTimeAsync(3_000);
      expect(readinessOnInvalidation.every((r) => r === "ready")).toBe(true);
      expect(readinessOnInvalidation.length).toBeGreaterThanOrEqual(1);

      // 4. Standalone project.switchToPath from unbound bindProject(null) resets caches & emits once.
      const standalone = createAdeWebAdapter(client, [p1, p2]);
      standalone.bindProject(null);
      aiVersion = 3;
      expect(((await standalone.ade.ai.getStatus()) as { version?: number }).version).toBe(3);
      let standaloneLanes = 0;
      standalone.ade.lanes.onLifecycleEvent(() => { standaloneLanes += 1; }, undefined as never);
      aiVersion = 4;
      const switched = await standalone.ade.project.switchToPath("/two");
      expect(standaloneLanes).toBe(1);
      await vi.advanceTimersByTimeAsync(350);
      expect(standaloneLanes).toBe(1);
      expect(switched?.rootPath).toBe("/two");
      expect(((await standalone.ade.ai.getStatus()) as { version?: number }).version).toBe(4);

      stopCheck();
      stopPostMount();
      stopPinned1();
      stopOutgoing2();
      standalone.dispose();
      federated.dispose();
      manager.dispose();
      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
