import type { Client } from "ssh2";
import type { WebContents } from "electron";
import net from "node:net";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  RemoteRuntimeConnectResult,
  RemoteRuntimeTarget,
} from "../../../shared/types/remoteRuntime";
import type { RuntimeRpcClient } from "./runtimeRpcClient";
import type { RemoteTargetRegistry } from "./remoteTargetRegistry";

const bootstrapRemoteRuntimeMock = vi.hoisted(() => vi.fn());
const bootstrapPairedRuntimeMock = vi.hoisted(() => vi.fn());
const ensureRemoteProjectMock = vi.hoisted(() => vi.fn());
const getSshHostKeyTrustForTargetMock = vi.hoisted(() => vi.fn());

vi.mock("electron", () => ({
  app: {
    getAppPath: () => "/mock/app",
  },
}));

vi.mock("./remoteBootstrap", () => ({
  bootstrapRemoteRuntime: bootstrapRemoteRuntimeMock,
  ensureRemoteProject: ensureRemoteProjectMock,
}));

vi.mock("./pairedRuntimeBootstrap", () => ({
  bootstrapPairedRuntime: bootstrapPairedRuntimeMock,
}));

vi.mock("./sshTransport", () => ({
  getSshHostKeyTrustForTarget: getSshHostKeyTrustForTargetMock,
}));

import { RemoteConnectionPool } from "./remoteConnectionPool";
import { REMOTE_RUNTIME_STREAM_EVENTS_TIMEOUT_MS } from "./pairedRuntimeRoutes";
import { RemoteLinkSilentError } from "./remoteLinkLiveness";
import { RemoteConnectionService } from "./remoteConnectionService";
import { RemoteRuntimeConnectError } from "../../../shared/types/remoteRuntime";
import {
  RemoteActionOutcomeUnknownError,
} from "./pairedRuntimeErrors";
import { LANE_GIT_WRITE_ACTION_TIMEOUT_MS } from "../git/gitTimeouts";
import {
  attachRemotePtyDataFilter,
  openRemotePtyDataFilter,
  setPtyDataSubscriptionsForSender,
  type RemotePtyDataFilter,
} from "../pty/ptyDataSubscriptions";

type DisconnectListener = (error: Error) => void;

type FakeRuntimeRpcClient = RuntimeRpcClient & {
  call: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  lastInboundAt: ReturnType<typeof vi.fn>;
  onQuietWhileWaiting: ReturnType<typeof vi.fn>;
  emitDisconnect(error?: Error): void;
  emitNotification(method: string, params: unknown): void;
  onDisconnect: ReturnType<typeof vi.fn>;
  onNotification: ReturnType<typeof vi.fn>;
};

type SshListener = (...args: unknown[]) => void;

type FakeSshClient = Client & {
  emitOnce(event: "close" | "error", ...args: unknown[]): void;
  destroy: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
  forwardOut: ReturnType<typeof vi.fn>;
  once: ReturnType<typeof vi.fn>;
};

const target: RemoteRuntimeTarget = {
  id: "target-1",
  name: "Remote",
  hostname: "remote.example.test",
  sshUser: "ade",
  port: 22,
  sshKeyPath: null,
  lastSeenArch: null,
  runtimeBinaryVersion: null,
  lastConnectedAt: null,
};

const pairedTarget: RemoteRuntimeTarget = {
  ...target,
  id: "paired-target-1",
  transport: "paired",
  pairedMachine: {
    hostIdentity: "host-1",
    machineKey: "machine-1",
  },
  sshUser: null,
  routes: [{
    hostname: "studio.local",
    port: 22,
    source: "manual",
    lastSucceededAt: null,
  }],
};

function connectResult(version: string): RemoteRuntimeConnectResult {
  return {
    target,
    arch: "linux-x64",
    version,
    capabilities: {
      projects: true,
      machineProjects: {
        browseDirectories: true,
        getDetail: true,
        getWorkSummary: true,
        getDefaultParentDir: true,
        create: true,
        clone: true,
        listMyGitHubRepos: true,
      },
    },
    projects: [],
  };
}

function createClient(): FakeRuntimeRpcClient {
  const listeners = new Set<DisconnectListener>();
  const notificationListeners = new Map<
    string,
    Set<(params: unknown) => void>
  >();
  const client = {
    call: vi.fn(),
    isClosed: vi.fn(() => false),
    lastInboundAt: vi.fn((): number | null => null),
    onQuietWhileWaiting: vi.fn((_quietMs: number, _callback: () => void) => () => {}),
    close: vi.fn(() => {
      for (const listener of [...listeners]) {
        listener(new Error("closed"));
      }
    }),
    onDisconnect: vi.fn((callback: DisconnectListener) => {
      listeners.add(callback);
      return () => {
        listeners.delete(callback);
      };
    }),
    onNotification: vi.fn(
      (method: string, callback: (params: unknown) => void) => {
        const existing =
          notificationListeners.get(method) ??
          new Set<(params: unknown) => void>();
        existing.add(callback);
        notificationListeners.set(method, existing);
        return () => {
          existing.delete(callback);
          if (existing.size === 0) {
            notificationListeners.delete(method);
          }
        };
      },
    ),
    emitDisconnect(error = new Error("lost")) {
      for (const listener of [...listeners]) {
        listener(error);
      }
    },
    emitNotification(method: string, params: unknown) {
      for (const listener of [...(notificationListeners.get(method) ?? [])]) {
        listener(params);
      }
    },
  };
  return client as unknown as FakeRuntimeRpcClient;
}

function createSsh(): FakeSshClient {
  const listeners = new Map<string, SshListener[]>();
  const fake = {} as {
    emitOnce?: FakeSshClient["emitOnce"];
    destroy?: ReturnType<typeof vi.fn>;
    end?: ReturnType<typeof vi.fn>;
    forwardOut?: ReturnType<typeof vi.fn>;
    once?: ReturnType<typeof vi.fn>;
  };
  fake.destroy = vi.fn();
  fake.end = vi.fn();
  fake.forwardOut = vi.fn((
    _sourceHost: string,
    _sourcePort: number,
    destinationHost: string,
    destinationPort: number,
    callback: (error: Error | undefined, stream?: net.Socket) => void,
  ) => {
    const stream = net.createConnection({ host: destinationHost, port: destinationPort });
    stream.once("connect", () => callback(undefined, stream));
    stream.once("error", (error) => callback(error));
  });
  fake.once = vi.fn((event: string, callback: SshListener): FakeSshClient => {
    const existing = listeners.get(event) ?? [];
    existing.push(callback);
    listeners.set(event, existing);
    return fake as unknown as FakeSshClient;
  });
  fake.emitOnce = (event: "close" | "error", ...args: unknown[]): void => {
    const callbacks = listeners.get(event) ?? [];
    listeners.delete(event);
    for (const callback of callbacks) {
      callback(...args);
    }
  };
  return fake as unknown as FakeSshClient;
}

describe("RemoteConnectionPool", () => {
  beforeEach(() => {
    bootstrapRemoteRuntimeMock.mockReset();
    bootstrapPairedRuntimeMock.mockReset();
    ensureRemoteProjectMock.mockReset();
    getSshHostKeyTrustForTargetMock.mockReset();
    getSshHostKeyTrustForTargetMock.mockResolvedValue({ state: "trusted" });
  });

  it("closes a manual Relay connection on sign-out and keeps direct reconnect eligible", async () => {
    const relayClient = createClient();
    const relayDispose = vi.fn();
    const directClient = createClient();
    const directDispose = vi.fn();
    bootstrapPairedRuntimeMock
      .mockResolvedValueOnce({
        client: relayClient,
        transport: { connection: { endpoint: "wss://relay.example/connect/machine-1", onEnvelope: () => () => {} } },
        portForwardClient: { ensureForward: vi.fn(), dispose: relayDispose },
        relayAccountOwnerUserId: "account-a",
        result: {
          ...connectResult("1.0.0"),
          target: pairedTarget,
          route: {
            kind: "relay",
            endpoint: "wss://relay.example/connect/machine-1",
            latencyMs: 2,
          },
        },
      })
      .mockResolvedValueOnce({
        client: directClient,
        transport: { connection: { endpoint: "ws://studio.local:8787/", onEnvelope: () => () => {} } },
        portForwardClient: { ensureForward: vi.fn(), dispose: directDispose },
        relayAccountOwnerUserId: null,
        result: {
          ...connectResult("1.0.0"),
          target: pairedTarget,
          route: {
            kind: "lan",
            endpoint: "ws://studio.local:8787/",
            latencyMs: 2,
          },
        },
      });

    let accountOwnerUserId: string | null = "account-a";
    const pool = new RemoteConnectionPool(
      {} as RemoteTargetRegistry,
      "1.0.0",
      undefined,
      {
        getAccountRelayProof: async () => accountOwnerUserId
          ? { userId: accountOwnerUserId, token: "account-token" }
          : null,
      },
    );
    await expect(pool.connect(pairedTarget, { initiatedBy: "user" })).resolves.toMatchObject({
      route: { kind: "relay" },
    });
    expect(pool.reconcileAccountRelayOwner("account-a")).toEqual([]);
    expect(relayClient.close).not.toHaveBeenCalled();

    accountOwnerUserId = null;
    expect(pool.reconcileAccountRelayOwner(null)).toEqual([pairedTarget.id]);
    await vi.waitFor(() => {
      expect(relayClient.close).toHaveBeenCalledTimes(1);
      expect(relayDispose).toHaveBeenCalledWith(false);
    });

    await expect(pool.connect(pairedTarget, { initiatedBy: "user" })).resolves.toMatchObject({
      route: { kind: "lan" },
    });
    expect(bootstrapPairedRuntimeMock).toHaveBeenCalledTimes(2);
    expect(directClient.close).not.toHaveBeenCalled();
  });

  it("closes a paired RPC transport exactly once when client failure evicts it", async () => {
    const client = createClient();
    const dispose = vi.fn();
    bootstrapPairedRuntimeMock.mockResolvedValueOnce({
      client,
      transport: { connection: { endpoint: "ws://studio.local:8787/", onEnvelope: () => () => {} } },
      portForwardClient: { ensureForward: vi.fn(), dispose },
      result: {
        ...connectResult("1.0.0"),
        target: pairedTarget,
        route: {
          kind: "lan",
          endpoint: "ws://studio.local:8787/",
          latencyMs: 2,
        },
      },
    });

    const pool = new RemoteConnectionPool({} as RemoteTargetRegistry, "1.0.0");
    const onEvicted = vi.fn();
    pool.onEntryEvicted(onEvicted);
    await pool.connect(pairedTarget, { initiatedBy: "user" });

    client.emitDisconnect(new Error("Remote ADE service connection failed: ECONNRESET"));
    await Promise.resolve();

    expect(client.close).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledWith(false);
    expect(onEvicted).toHaveBeenCalledTimes(1);

    await pool.disconnect(pairedTarget.id);
    expect(client.close).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("evicts cached entries after the RPC client disconnects", async () => {
    const firstClient = createClient();
    const firstSsh = createSsh();
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: firstClient,
      ssh: firstSsh,
      result: connectResult("1.0.0"),
    });
    const pool = new RemoteConnectionPool({} as RemoteTargetRegistry, "1.0.0");
    const onEvicted = vi.fn();
    pool.onEntryEvicted(onEvicted);

    await expect(pool.connect(target, { initiatedBy: "user" })).resolves.toMatchObject({
      version: "1.0.0",
    });
    firstClient.emitDisconnect(new Error("stream closed"));

    expect(firstSsh.end).toHaveBeenCalledTimes(1);
    expect(onEvicted).toHaveBeenCalledWith(target.id, expect.objectContaining({
      message: "stream closed",
    }));

    const secondClient = createClient();
    const secondSsh = createSsh();
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: secondClient,
      ssh: secondSsh,
      result: connectResult("1.0.1"),
    });

    await expect(pool.connect(target, { initiatedBy: "user" })).resolves.toMatchObject({
      version: "1.0.1",
    });
    expect(bootstrapRemoteRuntimeMock).toHaveBeenCalledTimes(2);
  });

  it("announces that a target's port forwards are gone on both teardown paths", async () => {
    // The browser's remote-origin registry and the preload's forward de-dupe
    // both key on a local port that dies with the transport, and the OS hands
    // that port straight back out. An explicit disconnect never notified
    // `onEntryEvicted`, so the notification cannot ride that hook — a
    // reconnected machine kept navigating to a port that had already moved.
    const firstClient = createClient();
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: firstClient,
      ssh: createSsh(),
      result: connectResult("1.0.0"),
    });
    const pool = new RemoteConnectionPool({} as RemoteTargetRegistry, "1.0.0");
    const onInvalidated = vi.fn();
    pool.onPortForwardsInvalidated(onInvalidated);

    await pool.connect(target, { initiatedBy: "user" });
    await pool.disconnect(target.id);
    expect(onInvalidated).toHaveBeenCalledWith(target.id);

    onInvalidated.mockClear();
    const secondClient = createClient();
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: secondClient,
      ssh: createSsh(),
      result: connectResult("1.0.0"),
    });
    await pool.connect(target, { initiatedBy: "user" });
    secondClient.emitDisconnect(new Error("stream closed"));
    await Promise.resolve();
    expect(onInvalidated).toHaveBeenCalledWith(target.id);
  });

  it("does not emit an eviction notification for intentional disconnects", async () => {
    const client = createClient();
    const ssh = createSsh();
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client,
      ssh,
      result: connectResult("1.0.0"),
    });
    const pool = new RemoteConnectionPool({} as RemoteTargetRegistry, "1.0.0");
    const onEvicted = vi.fn();
    pool.onEntryEvicted(onEvicted);

    await pool.connect(target, { initiatedBy: "user" });
    pool.disconnect(target.id);
    await Promise.resolve();

    expect(client.close).toHaveBeenCalledTimes(1);
    expect(ssh.end).toHaveBeenCalledTimes(1);
    expect(ssh.destroy).toHaveBeenCalledTimes(1);
    expect(onEvicted).not.toHaveBeenCalled();
  });

  it("reuses an in-flight bootstrap when reconnect follows disconnect", async () => {
    const client = createClient();
    const ssh = createSsh();
    type BootstrapResolve = (value: {
      client: RuntimeRpcClient;
      ssh: Client;
      result: RemoteRuntimeConnectResult;
    }) => void;
    let resolveBootstrap: BootstrapResolve | undefined;
    bootstrapRemoteRuntimeMock.mockReturnValueOnce(new Promise((resolve) => {
      resolveBootstrap = resolve;
    }));
    const pool = new RemoteConnectionPool({} as RemoteTargetRegistry, "1.0.0");

    const firstConnect = pool.connect(target, { initiatedBy: "user" });
    pool.disconnect(target.id);
    const secondConnect = pool.connect(target, { initiatedBy: "user" });

    expect(bootstrapRemoteRuntimeMock).toHaveBeenCalledTimes(1);
    const resolveBootstrapNow = resolveBootstrap as BootstrapResolve;
    resolveBootstrapNow({
      client,
      ssh,
      result: connectResult("1.0.0"),
    });

    await expect(firstConnect).resolves.toMatchObject({ version: "1.0.0" });
    await expect(secondConnect).resolves.toMatchObject({ version: "1.0.0" });
    expect(client.close).not.toHaveBeenCalled();
    expect(ssh.end).not.toHaveBeenCalled();
  });

  it("evicts cached entries and closes the RPC client after SSH closes", async () => {
    const firstClient = createClient();
    const firstSsh = createSsh();
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: firstClient,
      ssh: firstSsh,
      result: connectResult("1.0.0"),
    });
    const pool = new RemoteConnectionPool({} as RemoteTargetRegistry, "1.0.0");

    await pool.connect(target, { initiatedBy: "user" });
    firstSsh.emitOnce("close");

    expect(firstClient.close).toHaveBeenCalledTimes(1);
    expect(firstSsh.end).toHaveBeenCalledTimes(1);
    expect(firstSsh.destroy).toHaveBeenCalledTimes(1);

    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: createClient(),
      ssh: createSsh(),
      result: connectResult("1.0.1"),
    });

    await expect(pool.connect(target, { initiatedBy: "user" })).resolves.toMatchObject({
      version: "1.0.1",
    });
    expect(bootstrapRemoteRuntimeMock).toHaveBeenCalledTimes(2);
  });

  it("connects before streaming events and reconnects after disconnect", async () => {
    const firstClient = createClient();
    firstClient.call.mockResolvedValueOnce({
      ok: true,
      events: [
        {
          id: 1,
          timestamp: "2026-05-10T00:00:00.000Z",
          category: "runtime",
          payload: {},
        },
      ],
      nextCursor: 2,
      hasMore: false,
    });
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: firstClient,
      ssh: createSsh(),
      result: connectResult("1.0.0"),
    });
    const pool = new RemoteConnectionPool({} as RemoteTargetRegistry, "1.0.0");

    await expect(
      pool.streamEventsForTarget(target, "project-1", { cursor: 1, limit: 10 }),
    ).resolves.toMatchObject({
      nextCursor: 2,
      events: [{ id: 1, category: "runtime" }],
    });
    expect(firstClient.call).toHaveBeenCalledWith("ade/actions/call", expect.objectContaining({
      projectId: "project-1",
      name: "stream_events",
      arguments: {
        cursor: 1,
        limit: 10,
      },
    }), { timeoutMs: REMOTE_RUNTIME_STREAM_EVENTS_TIMEOUT_MS });

    firstClient.emitDisconnect(new Error("lost"));

    const secondClient = createClient();
    secondClient.call.mockResolvedValueOnce({
      ok: true,
      events: [],
      nextCursor: 2,
      hasMore: false,
    });
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: secondClient,
      ssh: createSsh(),
      result: connectResult("1.0.1"),
    });

    await expect(
      pool.streamEventsForTarget(target, "project-1", { cursor: 2 }),
    ).resolves.toMatchObject({
      nextCursor: 2,
      events: [],
    });
    expect(bootstrapRemoteRuntimeMock).toHaveBeenCalledTimes(2);
  });

  // Only a frame that arrives while the check runs proves the link: one from
  // before the fault (the old 12 s "recent traffic" shortcut) passed a link
  // that had gone silent.
  it.each([
    { name: "reconnects when the machine does not answer a ping", ping: "silent", trafficDuringCheck: false, reconnects: true },
    { name: "keeps the connection when the machine answers a ping", ping: "answers", trafficDuringCheck: false, reconnects: false },
    { name: "keeps the connection when data arrives while it checks", ping: "silent", trafficDuringCheck: true, reconnects: false },
  ] as const)("after a stream read times out, $name", async ({ ping, trafficDuringCheck, reconnects }) => {
    const streamTimeout = new Error(
      `Remote ADE service timed out waiting for method ade/actions/call (${REMOTE_RUNTIME_STREAM_EVENTS_TIMEOUT_MS}ms).`,
    );
    const firstClient = createClient();
    let pings = 0;
    // A frame that came before the check: it must not count.
    const before = Date.now() - 1_000;
    firstClient.lastInboundAt.mockImplementation(() => (trafficDuringCheck && pings > 0 ? Date.now() : before));
    firstClient.call.mockImplementation(async (method: string) => {
      if (method !== "ping") throw streamTimeout;
      pings += 1;
      if (ping === "answers") return { pong: true };
      throw new Error("Remote ADE service timed out waiting for method ping (8000ms).");
    });
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: firstClient,
      ssh: createSsh(),
      result: connectResult("1.0.0"),
    });

    const secondClient = createClient();
    secondClient.call.mockResolvedValueOnce({
      ok: true,
      events: [],
      nextCursor: 4,
      hasMore: false,
    });
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: secondClient,
      ssh: createSsh(),
      result: connectResult("1.0.1"),
    });

    const pool = new RemoteConnectionPool({ get: () => null } as unknown as RemoteTargetRegistry, "1.0.0");
    const onEvicted = vi.fn();
    pool.onEntryEvicted(onEvicted);
    const read = pool.streamEventsForTarget(target, "project-1", { cursor: 3 });

    if (reconnects) {
      await expect(read).resolves.toMatchObject({ nextCursor: 4, events: [] });
      expect(bootstrapRemoteRuntimeMock).toHaveBeenCalledTimes(2);
      expect(firstClient.close).toHaveBeenCalled();
      // The pool's own disconnect closes no socket the service hears about:
      // the silent link is reported, so the machine shows as reconnecting.
      expect(onEvicted).toHaveBeenCalledTimes(1);
      expect(onEvicted).toHaveBeenCalledWith(target.id, expect.any(RemoteLinkSilentError));
    } else {
      await expect(read).rejects.toBe(streamTimeout);
      expect(bootstrapRemoteRuntimeMock).toHaveBeenCalledTimes(1);
      expect(firstClient.close).not.toHaveBeenCalled();
      expect(onEvicted).not.toHaveBeenCalled();
    }
    expect(firstClient.call).toHaveBeenCalledWith(
      "ade/actions/call",
      expect.objectContaining({ name: "stream_events" }),
      { timeoutMs: REMOTE_RUNTIME_STREAM_EVENTS_TIMEOUT_MS },
    );
  });

  // A liveness ping uses the open connection only. With none (closed between a
  // check's two pings, or never opened) it fails as a closed connection and
  // dials nothing: a dial to a sleeping ADE Cloud computer would be a use of it.

  // A read waiting on a link where nothing arrives: the link is checked while
  // it waits, not after its 25 s budget. Down: the connection closes as a
  // closed socket does, the read goes out again on the redial, and the
  // service hears of the silent link. Answered: the read keeps waiting.
  it.each([
    { name: "a machine that answers nothing", answers: false },
    { name: "a machine that answers the ping", answers: true },
  ])("a read waiting on a silent link, $name", async ({ answers }) => {
    const firstClient = createClient();
    const watch: { quiet?: () => void } = {};
    firstClient.onQuietWhileWaiting.mockImplementation((_quietMs: number, callback: () => void) => {
      watch.quiet = callback;
      return () => {};
    });
    let failRead: (error: Error) => void = () => {};
    firstClient.call.mockImplementation((method: string) => {
      if (method === "ping") {
        return answers
          ? Promise.resolve({ pong: true })
          : Promise.reject(new Error("Remote ADE service timed out waiting for method ping (8000ms)."));
      }
      return new Promise((_, reject) => {
        failRead = reject;
      });
    });
    firstClient.close.mockImplementation((error: Error = new Error("Remote ADE service connection closed.")) => {
      failRead(error);
      firstClient.emitDisconnect(error);
    });
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({ client: firstClient, ssh: createSsh(), result: connectResult("1.0.0") });
    const secondClient = createClient();
    secondClient.call.mockResolvedValue({ ok: true });
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({ client: secondClient, ssh: createSsh(), result: connectResult("1.0.1") });
    const pool = new RemoteConnectionPool({ get: () => null } as unknown as RemoteTargetRegistry, "1.0.0");
    const onEvicted = vi.fn();
    pool.onEntryEvicted(onEvicted);

    const request = { domain: "computer_use_artifacts", action: "getOwnerSnapshot", args: {} };
    let settled = false;
    const read = pool.callActionForTarget(target, "project-1", request).finally(() => { settled = true; });
    await vi.waitFor(() => expect(firstClient.call).toHaveBeenCalledWith("ade/actions/call", expect.anything(), expect.anything()));
    expect(watch.quiet).toBeTypeOf("function");
    watch.quiet!();

    if (answers) {
      await new Promise((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
      expect(firstClient.close).not.toHaveBeenCalled();
      expect(onEvicted).not.toHaveBeenCalled();
      failRead(new Error("done"));
      await read.catch(() => {});
      return;
    }
    await expect(read).resolves.toMatchObject({ domain: request.domain, action: request.action });
    expect(bootstrapRemoteRuntimeMock).toHaveBeenCalledTimes(2);
    expect(onEvicted).toHaveBeenCalledTimes(1);
    expect(onEvicted).toHaveBeenCalledWith(target.id, expect.any(RemoteLinkSilentError));
  });

  it.each([
    { name: "reports an unknown outcome to a write", domain: "lane", action: "delete", retried: false },
    { name: "sends a read again on the new connection", domain: "computer_use_artifacts", action: "getOwnerSnapshot", retried: true },
  ])("when another call dropped the connection, $name", async ({ domain, action, retried }) => {
    const firstClient = createClient();
    let failDelete: (error: Error) => void = () => {};
    firstClient.call.mockImplementation((method: string, params: { name?: string }) => {
      if (method === "ping") return Promise.reject(new Error("Remote ADE service timed out waiting for method ping (15000ms)."));
      if (params?.name === "stream_events") {
        return Promise.reject(new Error(
          `Remote ADE service timed out waiting for method ade/actions/call (${REMOTE_RUNTIME_STREAM_EVENTS_TIMEOUT_MS}ms).`,
        ));
      }
      return new Promise((_, reject) => {
        failDelete = reject;
      });
    });
    firstClient.close.mockImplementation(() => failDelete(new Error("Remote ADE service connection closed.")));
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: firstClient,
      ssh: createSsh(),
      result: connectResult("1.0.0"),
    });
    const secondClient = createClient();
    secondClient.call.mockResolvedValue({ ok: true, events: [], nextCursor: 4, hasMore: false });
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: secondClient,
      ssh: createSsh(),
      result: connectResult("1.0.1"),
    });
    const pool = new RemoteConnectionPool({ get: () => null } as unknown as RemoteTargetRegistry, "1.0.0");

    const call = pool.callActionForTarget(target, "project-1", { domain, action, args: { laneId: "lane-1" } });
    await pool.streamEventsForTarget(target, "project-1", { cursor: 3 });

    if (retried) {
      await expect(call).resolves.toMatchObject({ domain, action });
      expect(bootstrapRemoteRuntimeMock).toHaveBeenCalledTimes(2);
    } else {
      await expect(call).rejects.toBeInstanceOf(RemoteActionOutcomeUnknownError);
    }
  });

  it("retries idempotent reads once when the connection closes during the request", async () => {
    const firstClient = createClient();
    const firstSsh = createSsh();
    firstClient.call.mockRejectedValueOnce(
      new Error("Remote runtime connection closed."),
    );
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: firstClient,
      ssh: firstSsh,
      result: connectResult("1.0.0"),
    });
    const secondClient = createClient();
    secondClient.call.mockResolvedValueOnce([
      {
        projectId: "project-1",
        rootPath: "/srv/app",
        displayName: "app",
        addedAt: 1,
        lastOpenedAt: 2,
        gitOriginUrl: null,
      },
    ]);
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: secondClient,
      ssh: createSsh(),
      result: connectResult("1.0.1"),
    });
    const pool = new RemoteConnectionPool({ get: () => null } as unknown as RemoteTargetRegistry, "1.0.0");

    await expect(pool.projectsForTarget(target)).resolves.toEqual([
      {
        projectId: "project-1",
        rootPath: "/srv/app",
        displayName: "app",
        addedAt: 1,
        lastOpenedAt: 2,
        gitOriginUrl: null,
      },
    ]);

    expect(firstSsh.end).toHaveBeenCalledTimes(1);
    expect(bootstrapRemoteRuntimeMock).toHaveBeenCalledTimes(2);
    // The same read, once on each connection.
    expect(firstClient.call.mock.calls.map(([method]) => method)).toEqual(["projects.list"]);
    expect(secondClient.call.mock.calls.map(([method]) => method)).toEqual(["projects.list"]);
  });

  it("propagates request timeouts without reconnecting or replaying retryable reads", async () => {
    const client = createClient();
    const ssh = createSsh();
    const timeout = new Error(
      "Remote ADE service timed out waiting for method projects.list (5000ms).",
    );
    client.call.mockRejectedValueOnce(timeout);
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client,
      ssh,
      result: connectResult("1.0.0"),
    });
    const pool = new RemoteConnectionPool({ get: () => null } as unknown as RemoteTargetRegistry, "1.0.0");

    await expect(pool.projectsForTarget(target)).rejects.toThrow(timeout.message);

    expect(bootstrapRemoteRuntimeMock).toHaveBeenCalledTimes(1);
    expect(client.call.mock.calls.map(([method]) => method)).toEqual(["projects.list"]);
    expect(client.close).not.toHaveBeenCalled();
    expect(ssh.end).not.toHaveBeenCalled();
  });

  it("backs off new SSH bootstraps after a connect failure", async () => {
    bootstrapRemoteRuntimeMock.mockRejectedValueOnce(
      new Error("kex_exchange_identification: read: Connection reset by peer"),
    );
    const pool = new RemoteConnectionPool({} as RemoteTargetRegistry, "1.0.0");

    await expect(pool.connect(target, { initiatedBy: "user" })).rejects.toThrow(
      /kex_exchange_identification/i,
    );
    await expect(pool.connect(target, { initiatedBy: "user" })).rejects.toThrow(/Retrying in \d+s/i);
    expect(bootstrapRemoteRuntimeMock).toHaveBeenCalledTimes(1);
  });

  it("lets an explicit connect bypass a stale bootstrap backoff", async () => {
    bootstrapRemoteRuntimeMock.mockRejectedValueOnce(
      new Error("kex_exchange_identification: read: Connection reset by peer"),
    );
    const pool = new RemoteConnectionPool({} as RemoteTargetRegistry, "1.0.0");

    await expect(pool.connect(target, { initiatedBy: "user" })).rejects.toThrow(
      /kex_exchange_identification/i,
    );
    await expect(pool.connect(target, { initiatedBy: "user" })).rejects.toThrow(/Retrying in \d+s/i);

    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: createClient(),
      ssh: createSsh(),
      result: connectResult("1.0.1"),
    });

    await expect(
      pool.connect(target, { bypassFailureBackoff: true, initiatedBy: "user" }),
    ).resolves.toMatchObject({ version: "1.0.1" });
    expect(bootstrapRemoteRuntimeMock).toHaveBeenCalledTimes(2);
  });

  it("dials once more for a person who joined a background dial that fails, but not after a refused key", async () => {
    let failDial!: (error: Error) => void;
    const hangingDial = () => new Promise<never>((_resolve, reject) => { failDial = reject; });
    const pool = new RemoteConnectionPool({ get: () => target } as unknown as RemoteTargetRegistry, "1.0.0");

    bootstrapRemoteRuntimeMock.mockImplementationOnce(hangingDial);
    const redial = pool.connect(target, { initiatedBy: "background" });
    const clicked = pool.connect(target, { bypassFailureBackoff: true, initiatedBy: "user" });
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: createClient(),
      ssh: createSsh(),
      result: connectResult("1.0.1"),
    });
    failDial(new Error("Timed out while waiting for handshake"));
    await expect(redial).rejects.toThrow(/handshake/);
    await expect(clicked).resolves.toMatchObject({ version: "1.0.1" });

    pool.disconnect(target.id);
    bootstrapRemoteRuntimeMock.mockClear();
    bootstrapRemoteRuntimeMock.mockImplementationOnce(hangingDial);
    const refused = [
      pool.connect(target, { bypassFailureBackoff: true, initiatedBy: "background" }),
      pool.connect(target, { bypassFailureBackoff: true, initiatedBy: "user" }),
    ];
    failDial(new RemoteRuntimeConnectError({ kind: "ssh_auth", message: "refused (ssh_auth)" }));
    for (const connect of refused) await expect(connect).rejects.toThrow(/refused/);
    expect(bootstrapRemoteRuntimeMock).toHaveBeenCalledTimes(1);
  });

  // A cloud computer dialed while it slept: the wake must not wait out that dial's backoff.
  it("ends a timed dial backoff when the machine wakes, but keeps a stop only the person can fix", async () => {
    bootstrapRemoteRuntimeMock.mockRejectedValueOnce(
      new Error("kex_exchange_identification: read: Connection reset by peer"),
    );
    const pool = new RemoteConnectionPool({} as RemoteTargetRegistry, "1.0.0");
    await expect(pool.connect(target, { initiatedBy: "background" })).rejects.toThrow(/kex_exchange_identification/i);
    await expect(pool.connect(target, { initiatedBy: "background" })).rejects.toThrow(/Retrying in \d+s/i);
    pool.clearRetryConnectFailure(target.id);
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: createClient(),
      ssh: createSsh(),
      result: connectResult("1.0.1"),
    });
    await expect(pool.connect(target, { initiatedBy: "background" })).resolves.toMatchObject({ version: "1.0.1" });

    bootstrapRemoteRuntimeMock.mockRejectedValueOnce(
      new RemoteRuntimeConnectError({ kind: "ssh_auth", message: "refused (ssh_auth)" }),
    );
    const stopped = new RemoteConnectionPool({} as RemoteTargetRegistry, "1.0.0");
    await expect(stopped.connect(target, { initiatedBy: "background" })).rejects.toThrow(/refused \(ssh_auth\)/);
    stopped.clearRetryConnectFailure(target.id);
    expect(stopped.needsUserAction(target.id)).toBe(true);
    await expect(stopped.connect(target, { initiatedBy: "background" })).rejects.toThrow(/failed recently/);
    expect(bootstrapRemoteRuntimeMock).toHaveBeenCalledTimes(3);
  });

  it.each(["ssh_auth", "host_key"] as const)(
    "stops dialing an SSH machine after a %s refusal until Try again or an edit",
    async (kind) => {
      bootstrapRemoteRuntimeMock.mockRejectedValue(
        new RemoteRuntimeConnectError({ kind, message: `refused (${kind})` }),
      );
      let saved = target;
      const registry = {
        get: (id: string) => (id === saved.id ? saved : null),
        list: () => [saved],
        save: (input: RemoteRuntimeTarget) => (saved = { ...saved, ...input }),
      } as unknown as RemoteTargetRegistry;
      const pool = new RemoteConnectionPool(registry, "1.0.0");
      const service = new RemoteConnectionService(registry, pool, {}, {} as never);
      const poll = () => service.callAction(target.id, "project-1", { domain: "ai", action: "getStatus" });

      await expect(poll()).rejects.toThrow(`refused (${kind})`);
      // Twenty more polls: none of them dials again.
      for (let index = 0; index < 20; index += 1) {
        await expect(poll()).rejects.toThrow(/won't retry on its own/);
      }
      expect(bootstrapRemoteRuntimeMock).toHaveBeenCalledTimes(1);
      expect(service.snapshot().connections[0]?.lastError).toMatch(/won't retry on its own/);
      expect(service.snapshot().connections[0]?.lastErrorInfo?.kind).toBe(kind);

      // Try again dials once.
      await expect(service.connect(target.id, { explicit: true })).rejects.toThrow(`refused (${kind})`);
      expect(bootstrapRemoteRuntimeMock).toHaveBeenCalledTimes(2);
      await expect(poll()).rejects.toThrow(/won't retry on its own/);
      expect(bootstrapRemoteRuntimeMock).toHaveBeenCalledTimes(2);

      // An edit (a new user or key) lets the next poll dial.
      service.saveTarget({ ...target, sshUser: "agent2" });
      await expect(poll()).rejects.toThrow(`refused (${kind})`);
      expect(bootstrapRemoteRuntimeMock).toHaveBeenCalledTimes(3);
      bootstrapRemoteRuntimeMock.mockReset();
    },
  );

  it("does not reconnect a retryable request after an explicit disconnect during the request", async () => {
    const firstClient = createClient();
    const firstSsh = createSsh();
    let rejectCall!: (error: Error) => void;
    firstClient.call.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectCall = reject;
        }),
    );
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: firstClient,
      ssh: firstSsh,
      result: connectResult("1.0.0"),
    });
    const pool = new RemoteConnectionPool(
      { get: () => null } as unknown as RemoteTargetRegistry,
      "1.0.0",
    );

    const pending = pool.callActionForTarget(target, "project-1", {
      domain: "lane",
      action: "list",
    });
    while (firstClient.call.mock.calls.length === 0) {
      await Promise.resolve();
    }
    pool.disconnect(target.id);
    rejectCall(new Error("Remote runtime connection closed."));

    await expect(pending).rejects.toThrow(/connection closed/i);
    expect(firstSsh.end).toHaveBeenCalledTimes(1);
    expect(bootstrapRemoteRuntimeMock).toHaveBeenCalledTimes(1);
  });

  it("does not replay non-idempotent machine calls after a connection interruption", async () => {
    const firstClient = createClient();
    firstClient.call.mockRejectedValueOnce(
      new Error("Remote ADE service connection closed."),
    );
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: firstClient,
      ssh: createSsh(),
      result: connectResult("1.0.0"),
    });
    const secondClient = createClient();
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: secondClient,
      ssh: createSsh(),
      result: connectResult("1.0.1"),
    });
    const pool = new RemoteConnectionPool({ get: () => null } as unknown as RemoteTargetRegistry, "1.0.0");

    await expect(
      pool.callMachineForTarget(
        target,
        "projects.clone",
        { url: "https://github.com/acme/app", parentDir: "/srv" },
        { retryOnConnectionError: false },
      ),
    ).rejects.toThrow(/retry the action/i);

    expect(bootstrapRemoteRuntimeMock).toHaveBeenCalledTimes(2);
    expect(firstClient.call).toHaveBeenCalledWith("projects.clone", {
      url: "https://github.com/acme/app",
      parentDir: "/srv",
    });
    expect(secondClient.call).not.toHaveBeenCalled();
  });

  it("reconnects after interrupted mutating actions and asks the caller to retry", async () => {
    const firstClient = createClient();
    firstClient.call.mockRejectedValueOnce(
      new Error("Remote runtime connection failed: channel closed"),
    );
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: firstClient,
      ssh: createSsh(),
      result: connectResult("1.0.0"),
    });
    const secondClient = createClient();
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: secondClient,
      ssh: createSsh(),
      result: connectResult("1.0.1"),
    });
    const pool = new RemoteConnectionPool({ get: () => null } as unknown as RemoteTargetRegistry, "1.0.0");

    await expect(
      pool.callActionForTarget(target, "project-1", {
        domain: "lane",
        action: "create",
        args: { name: "work" },
      }),
    ).rejects.toThrow(/retry the action/i);

    expect(bootstrapRemoteRuntimeMock).toHaveBeenCalledTimes(2);
    expect(firstClient.call).toHaveBeenCalledTimes(1);
    expect(firstClient.call).toHaveBeenCalledWith("ade/actions/call", expect.objectContaining({
      projectId: "project-1",
      name: "run_ade_action",
      arguments: {
        domain: "lane",
        action: "create",
        args: { name: "work" },
      },
    }), { timeoutMs: LANE_GIT_WRITE_ACTION_TIMEOUT_MS, waitWhileRunning: true, timeoutWithoutCheckMs: LANE_GIT_WRITE_ACTION_TIMEOUT_MS });
    expect(secondClient.call).not.toHaveBeenCalled();
  });

  it.each([
    { name: "a send with an id, to a brain that drops repeats", action: "sendMessage", capability: "clientSendDedupe", dedupes: true, args: { sessionId: "chat-1", text: "hello", clientSendId: "send-1" }, resent: true },
    { name: "a send with an id, to an older brain", action: "sendMessage", capability: "clientSendDedupe", dedupes: false, args: { sessionId: "chat-1", text: "hello", clientSendId: "send-1" }, resent: false },
    { name: "a send with no id", action: "sendMessage", capability: "clientSendDedupe", dedupes: true, args: { sessionId: "chat-1", text: "hello" }, resent: false },
    { name: "a thread comment with a clientId, to a brain that drops repeats", action: "createThreadComment", capability: "threadCommentClientDedupe", dedupes: true, args: { sessionId: "chat-1", clientId: "tc-1", body: "Please fix" }, resent: true },
    { name: "a thread comment with a clientId, to an older brain without threadCommentClientDedupe", action: "createThreadComment", capability: "threadCommentClientDedupe", dedupes: false, args: { sessionId: "chat-1", clientId: "tc-1", body: "Please fix" }, resent: false },
    { name: "a thread comment with no clientId", action: "createThreadComment", capability: "threadCommentClientDedupe", dedupes: true, args: { sessionId: "chat-1", body: "Please fix" }, resent: false },
  ] as const)("sends a chat message again after a drop only when a repeat is safe: $name", async ({ action, capability, dedupes, args, resent }) => {
    const withDedupe = (version: string): RemoteRuntimeConnectResult => {
      const result = connectResult(version);
      if (dedupes) result.capabilities![capability] = true;
      return result;
    };
    const firstClient = createClient();
    firstClient.call.mockRejectedValueOnce(new Error("Remote runtime connection failed: channel closed"));
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({ client: firstClient, ssh: createSsh(), result: withDedupe("1.0.0") });
    const secondClient = createClient();
    secondClient.call.mockResolvedValue({ ok: true, result: { accepted: true } });
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({ client: secondClient, ssh: createSsh(), result: withDedupe("1.0.1") });
    const pool = new RemoteConnectionPool({ get: () => null } as unknown as RemoteTargetRegistry, "1.0.0");

    const sent = pool.callActionForTarget(target, "project-1", { domain: "chat", action, args });

    if (resent) {
      await expect(sent).resolves.toMatchObject({ domain: "chat", action });
      // The same send, with the same id, on the new connection.
      expect(secondClient.call).toHaveBeenCalledTimes(1);
      const [method, params] = secondClient.call.mock.calls[0]!;
      expect(method).toBe("ade/actions/call");
      expect(params).toMatchObject({ arguments: { domain: "chat", action, args } });
    } else {
      await expect(sent).rejects.toBeInstanceOf(RemoteActionOutcomeUnknownError);
      expect(secondClient.call).not.toHaveBeenCalled();
    }
  });

  it("does not reconnect or replay a timed-out mutation", async () => {
    const client = createClient();
    const ssh = createSsh();
    const timeout = new Error(
      "Remote ADE service timed out waiting for method ade/actions/call (600000ms).",
    );
    client.call.mockRejectedValueOnce(timeout);
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client,
      ssh,
      result: connectResult("1.0.0"),
    });
    const pool = new RemoteConnectionPool(
      { get: () => null } as unknown as RemoteTargetRegistry,
      "1.0.0",
    );

    await expect(pool.callActionForTarget(target, "project-1", {
      domain: "lane",
      action: "create",
      args: { name: "work" },
    })).rejects.toThrow(timeout.message);

    expect(bootstrapRemoteRuntimeMock).toHaveBeenCalledTimes(1);
    expect(client.call).toHaveBeenCalledTimes(1);
    expect(client.call).toHaveBeenCalledWith("ade/actions/call", expect.objectContaining({
      projectId: "project-1",
      name: "run_ade_action",
      arguments: {
        domain: "lane",
        action: "create",
        args: { name: "work" },
      },
    }), { timeoutMs: LANE_GIT_WRITE_ACTION_TIMEOUT_MS, waitWhileRunning: true, timeoutWithoutCheckMs: LANE_GIT_WRITE_ACTION_TIMEOUT_MS });
    expect(client.close).not.toHaveBeenCalled();
    expect(ssh.end).not.toHaveBeenCalled();
  });

  it("blocks a handoff when the active transport differs from the route the user reviewed", async () => {
    const client = createClient();
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client,
      ssh: createSsh(),
      result: {
        ...connectResult("1.0.0"),
        route: { kind: "lan", endpoint: "studio.local:48888" },
      },
    });
    const pool = new RemoteConnectionPool({} as RemoteTargetRegistry, "1.0.0");

    await expect(pool.callActionForTarget(target, "project-1", {
      domain: "chat",
      action: "acceptCrossMachineHandoff",
      args: { capsule: {}, capsuleFingerprint: "a".repeat(64) },
      requiredRouteKind: "tailnet",
    })).rejects.toThrow(/route changed from 'tailnet' to 'lan'/i);

    expect(client.call.mock.calls.some(([method]) => method === "ade/actions/call")).toBe(false);
  });

  it("does not automatically replay destination acceptance after an interrupted connection", async () => {
    const firstClient = createClient();
    firstClient.call.mockRejectedValueOnce(new Error("Remote runtime connection failed: channel closed"));
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: firstClient,
      ssh: createSsh(),
      result: {
        ...connectResult("1.0.0"),
        route: { kind: "tailnet", endpoint: "100.64.0.2", latencyMs: 1 },
      },
    });
    const secondClient = createClient();
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: secondClient,
      ssh: createSsh(),
      result: {
        ...connectResult("1.0.1"),
        route: { kind: "relay", endpoint: "relay.example.test", latencyMs: 1 },
      },
    });
    const pool = new RemoteConnectionPool(
      { get: () => null } as unknown as RemoteTargetRegistry,
      "1.0.0",
    );

    await expect(pool.callActionForTarget(target, "project-1", {
      domain: "chat",
      action: "acceptCrossMachineHandoff",
      args: { capsule: {}, capsuleFingerprint: "a".repeat(64) },
      requiredRouteKind: "tailnet",
    })).rejects.toThrow(/retry the action/i);

    expect(firstClient.call.mock.calls.some(([method]) => method === "ade/actions/call")).toBe(true);
    expect(secondClient.call.mock.calls.some(([method]) => method === "ade/actions/call")).toBe(false);
  });

  it("preserves the unknown destination outcome when reconnecting also fails", async () => {
    const firstClient = createClient();
    firstClient.call.mockRejectedValueOnce(new Error("Remote runtime connection failed: channel closed"));
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: firstClient,
      ssh: createSsh(),
      result: {
        ...connectResult("1.0.0"),
        route: { kind: "tailnet", endpoint: "100.64.0.2", latencyMs: 1 },
      },
    });
    bootstrapRemoteRuntimeMock.mockRejectedValueOnce(
      new Error("Could not reach the paired ADE runtime over LAN, tailnet, or relay."),
    );
    const pool = new RemoteConnectionPool(
      { get: () => null } as unknown as RemoteTargetRegistry,
      "1.0.0",
    );

    await expect(pool.callActionForTarget(target, "project-1", {
      domain: "chat",
      action: "acceptCrossMachineHandoff",
      args: { capsule: {}, capsuleFingerprint: "a".repeat(64) },
      requiredRouteKind: "tailnet",
    })).rejects.toThrow(/could not reconnect.*check the destination/i);

    expect(firstClient.call.mock.calls.filter(([method]) => method === "ade/actions/call")).toHaveLength(1);
    expect(bootstrapRemoteRuntimeMock).toHaveBeenCalledTimes(2);
  });

  // The remote daemon runs the same async Stack merge the local one does, so a
  // remote pr.land needs the long-running transport budget instead of the
  // client default while GitHub keeps polling the merge.

  // A remote Mac runtime runs the same xcodebuild a local one does, and
  // xcodebuild alone is allowed 600s. Without a transport budget these actions
  // fell back to RuntimeRpcClient's 600s default and reported "Remote ADE
  // service timed out" while the remote build was still compiling.

  it("retries read-only project actions once after ECONNRESET", async () => {
    const firstClient = createClient();
    const firstSsh = createSsh();
    firstClient.call.mockRejectedValueOnce(
      new Error("read ECONNRESET"),
    );
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: firstClient,
      ssh: firstSsh,
      result: connectResult("1.0.0"),
    });
    const secondClient = createClient();
    secondClient.call.mockResolvedValueOnce({
      ok: true,
      domain: "lane",
      action: "list",
      result: [{ id: "lane-main" }],
      statusHints: { reconnected: true },
    });
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: secondClient,
      ssh: createSsh(),
      result: connectResult("1.0.1"),
    });
    const pool = new RemoteConnectionPool({ get: () => null } as unknown as RemoteTargetRegistry, "1.0.0");

    await expect(
      pool.callActionForTarget(target, "project-1", {
        domain: "lane",
        action: "list",
      }),
    ).resolves.toEqual({
      domain: "lane",
      action: "list",
      result: [{ id: "lane-main" }],
      statusHints: { reconnected: true },
    });

    expect(firstSsh.end).toHaveBeenCalledTimes(1);
    expect(bootstrapRemoteRuntimeMock).toHaveBeenCalledTimes(2);
    expect(firstClient.call).toHaveBeenCalledTimes(1);
    expect(firstClient.call).toHaveBeenCalledWith("ade/actions/call", expect.objectContaining({
      projectId: "project-1",
      name: "run_ade_action",
      arguments: {
        domain: "lane",
        action: "list",
      },
    }), { timeoutMs: 25_000 });
    expect(secondClient.call).toHaveBeenCalledTimes(1);
    expect(secondClient.call).toHaveBeenCalledWith("ade/actions/call", expect.objectContaining({
      projectId: "project-1",
      name: "run_ade_action",
      arguments: {
        domain: "lane",
        action: "list",
      },
    }), { timeoutMs: 25_000 });
  });

  it("retries file git decoration refresh once after ECONNRESET", async () => {
    const firstClient = createClient();
    const firstSsh = createSsh();
    firstClient.call.mockRejectedValueOnce(new Error("read ECONNRESET"));
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: firstClient,
      ssh: firstSsh,
      result: connectResult("1.0.0"),
    });
    const secondClient = createClient();
    secondClient.call.mockResolvedValueOnce({
      ok: true,
      domain: "file",
      action: "refreshGitDecorations",
      result: { workspaceId: "primary", files: [], directories: [] },
      statusHints: { reconnected: true },
    });
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: secondClient,
      ssh: createSsh(),
      result: connectResult("1.0.1"),
    });
    const pool = new RemoteConnectionPool({ get: () => null } as unknown as RemoteTargetRegistry, "1.0.0");

    await expect(
      pool.callActionForTarget(target, "project-1", {
        domain: "file",
        action: "refreshGitDecorations",
        args: { workspaceId: "primary", forceFresh: true },
      }),
    ).resolves.toEqual({
      domain: "file",
      action: "refreshGitDecorations",
      result: { workspaceId: "primary", files: [], directories: [] },
      statusHints: { reconnected: true },
    });

    expect(firstSsh.end).toHaveBeenCalledTimes(1);
    expect(bootstrapRemoteRuntimeMock).toHaveBeenCalledTimes(2);
    expect(secondClient.call).toHaveBeenCalledWith("ade/actions/call", expect.objectContaining({
      projectId: "project-1",
      name: "run_ade_action",
      arguments: {
        domain: "file",
        action: "refreshGitDecorations",
        args: { workspaceId: "primary", forceFresh: true },
      },
    }), { timeoutMs: 25_000 });
  });

  it("falls back to empty git decorations when an older runtime lacks that optional action", async () => {
    const client = createClient();
    client.call.mockRejectedValueOnce(new Error("Action 'file.refreshGitDecorations' is not callable."));
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client,
      ssh: createSsh(),
      result: connectResult("0.9.0"),
    });
    const pool = new RemoteConnectionPool({ get: () => null } as unknown as RemoteTargetRegistry, "1.0.0");

    await expect(
      pool.callActionForTarget(target, "project-1", {
        domain: "file",
        action: "refreshGitDecorations",
        args: { workspaceId: "primary", forceFresh: true },
      }),
    ).resolves.toEqual({
      domain: "file",
      action: "refreshGitDecorations",
      result: { workspaceId: "primary", files: [], directories: [] },
      statusHints: { optionalActionMissing: true },
    });

    await expect(
      pool.callActionForTarget(target, "project-1", {
        domain: "file",
        action: "refreshGitDecorations",
        args: { workspaceId: "primary", forceFresh: true },
      }),
    ).resolves.toEqual({
      domain: "file",
      action: "refreshGitDecorations",
      result: { workspaceId: "primary", files: [], directories: [] },
      statusHints: { optionalActionMissing: true },
    });

    expect(client.call).toHaveBeenCalledTimes(1);
    expect(client.call).toHaveBeenCalledWith("ade/actions/call", expect.objectContaining({
      projectId: "project-1",
      name: "run_ade_action",
      arguments: {
        domain: "file",
        action: "refreshGitDecorations",
        args: { workspaceId: "primary", forceFresh: true },
      },
    }), { timeoutMs: 25_000 });
  });

  it("reconnects before running a target-scoped action after the cached SSH session drops", async () => {
    const firstClient = createClient();
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: firstClient,
      ssh: createSsh(),
      result: connectResult("1.0.0"),
    });
    const pool = new RemoteConnectionPool({} as RemoteTargetRegistry, "1.0.0");

    await expect(pool.connect(target, { initiatedBy: "user" })).resolves.toMatchObject({
      version: "1.0.0",
    });
    firstClient.emitDisconnect(new Error("lost"));

    const secondClient = createClient();
    secondClient.call.mockResolvedValueOnce({
      ok: true,
      domain: "lane",
      action: "list",
      result: [{ id: "lane-main" }],
      statusHints: { reconnected: true },
    });
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: secondClient,
      ssh: createSsh(),
      result: connectResult("1.0.1"),
    });

    await expect(
      pool.callActionForTarget(target, "project-1", {
        domain: "lane",
        action: "list",
      }),
    ).resolves.toEqual({
      domain: "lane",
      action: "list",
      result: [{ id: "lane-main" }],
      statusHints: { reconnected: true },
    });

    expect(bootstrapRemoteRuntimeMock).toHaveBeenCalledTimes(2);
    expect(firstClient.call).not.toHaveBeenCalled();
    expect(secondClient.call).toHaveBeenCalledWith("ade/actions/call", expect.objectContaining({
      projectId: "project-1",
      name: "run_ade_action",
      arguments: {
        domain: "lane",
        action: "list",
      },
    }), { timeoutMs: 25_000 });
  });

  it("retries project-scoped sync reads once when the connection closes during the request", async () => {
    const firstClient = createClient();
    const firstSsh = createSsh();
    firstClient.call.mockRejectedValueOnce(
      new Error("Remote ADE service connection closed."),
    );
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: firstClient,
      ssh: firstSsh,
      result: connectResult("1.0.0"),
    });
    const secondClient = createClient();
    secondClient.call.mockResolvedValueOnce({
      pairingPin: "654321",
      connectedPeers: [{ id: "phone-1" }],
    });
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: secondClient,
      ssh: createSsh(),
      result: connectResult("1.0.1"),
    });
    const pool = new RemoteConnectionPool({ get: () => null } as unknown as RemoteTargetRegistry, "1.0.0");

    await expect(
      pool.callSyncForTarget(target, "project-1", "sync.getStatus", {
        includeTransferReadiness: true,
      }),
    ).resolves.toEqual({
      pairingPin: "654321",
      connectedPeers: [{ id: "phone-1" }],
    });

    expect(firstSsh.end).toHaveBeenCalledTimes(1);
    expect(bootstrapRemoteRuntimeMock).toHaveBeenCalledTimes(2);
    expect(firstClient.call).toHaveBeenCalledWith("sync.getStatus", {
      projectId: "project-1",
      includeTransferReadiness: true,
    }, { timeoutMs: 30_000 });
    expect(secondClient.call).toHaveBeenCalledWith("sync.getStatus", {
      projectId: "project-1",
      includeTransferReadiness: true,
    }, { timeoutMs: 30_000 });
  });

  it("does not retry mutating sync RPCs after a connection drop", async () => {
    const firstClient = createClient();
    const firstSsh = createSsh();
    firstClient.call.mockRejectedValueOnce(
      new Error("Remote ADE service connection closed."),
    );
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: firstClient,
      ssh: firstSsh,
      result: connectResult("1.0.0"),
    });
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client: createClient(),
      ssh: createSsh(),
      result: connectResult("1.0.1"),
    });
    const pool = new RemoteConnectionPool({ get: () => null } as unknown as RemoteTargetRegistry, "1.0.0");

    await expect(
      pool.callSyncForTarget(target, "project-1", "sync.connectToBrain", {
        host: "brain.local",
        port: 8765,
      }),
    ).rejects.toThrow(/connection was interrupted before DAEX could confirm the action result/i);

    expect(firstSsh.end).toHaveBeenCalledTimes(1);
    expect(bootstrapRemoteRuntimeMock).toHaveBeenCalledTimes(2);
    expect(firstClient.call).toHaveBeenCalledTimes(1);
    expect(firstClient.call).toHaveBeenCalledWith("sync.connectToBrain", {
      projectId: "project-1",
      host: "brain.local",
      port: 8765,
    }, { timeoutMs: 30_000 });
  });

  it("subscribes to runtime event notifications and unsubscribes on cleanup", async () => {
    const client = createClient();
    client.call.mockImplementation(async (method: string) => {
      if (method === "runtimeEvents.subscribe") {
        client.emitNotification("runtime/event", {
          subscriptionId: "runtime-events-7",
          projectId: "project-1",
          event: {
            id: 12,
            timestamp: "2026-05-10T12:00:00.000Z",
            category: "pty",
            payload: { type: "pty_data" },
          },
          eventEpoch: "epoch-remote-1",
        });
        client.emitNotification("runtime/event", {
          subscriptionId: "runtime-events-8",
          projectId: "project-1",
          event: {
            id: 13,
            timestamp: "2026-05-10T12:00:01.000Z",
            category: "runtime",
            payload: { type: "other_subscription" },
          },
          eventEpoch: "epoch-remote-1",
        });
        return {
          subscriptionId: "runtime-events-7",
          nextCursor: 13,
          hasMore: false,
          eventEpoch: "epoch-remote-1",
        };
      }
      if (method === "runtimeEvents.unsubscribe") {
        return { removed: true };
      }
      return null;
    });
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client,
      ssh: createSsh(),
      result: connectResult("1.0.0"),
    });
    const pool = new RemoteConnectionPool({} as RemoteTargetRegistry, "1.0.0");
    const onEvent = vi.fn();

    const cleanup = await pool.subscribeEventsForTarget(
      target,
      "project-1",
      {
        cursor: 5,
        limit: 10,
        category: "pty",
        replay: false,
      },
      onEvent,
    );

    expect(client.call).toHaveBeenCalledWith("runtimeEvents.subscribe", {
      projectId: "project-1",
      cursor: 5,
      limit: 10,
      category: "pty",
      replay: false,
    }, { timeoutMs: REMOTE_RUNTIME_STREAM_EVENTS_TIMEOUT_MS });
    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(onEvent).toHaveBeenCalledWith({
      id: 12,
      timestamp: "2026-05-10T12:00:00.000Z",
      category: "pty",
      payload: { type: "pty_data" },
    }, "epoch-remote-1");

    client.emitNotification("runtime/event", {
      subscriptionId: "runtime-events-7",
      projectId: "project-1",
      event: {
        id: 14,
        timestamp: "2026-05-10T12:00:02.000Z",
        category: "runtime",
        payload: { type: "live" },
      },
      eventEpoch: "epoch-remote-1",
    });
    expect(onEvent).toHaveBeenCalledTimes(2);

    cleanup();
    expect(client.call).toHaveBeenCalledWith("runtimeEvents.unsubscribe", {
      subscriptionId: "runtime-events-7",
    });
    client.emitNotification("runtime/event", {
      subscriptionId: "runtime-events-7",
      projectId: "project-1",
      event: {
        id: 15,
        timestamp: "2026-05-10T12:00:03.000Z",
        category: "runtime",
        payload: { type: "after_cleanup" },
      },
    });
    expect(onEvent).toHaveBeenCalledTimes(2);
  });

  it.each([
    { brainTakesList: true },
    { brainTakesList: false },
  ])("sends a window's terminal list only to a brain that takes one ($brainTakesList)", async ({ brainTakesList }) => {
    const client = createClient();
    client.call.mockImplementation(async (method: string) => {
      if (method === "runtimeEvents.subscribe") return { subscriptionId: "runtime-events-9", nextCursor: 0, hasMore: false };
      if (method === "ade/actions/call") return { events: [], nextCursor: 0, hasMore: false };
      return { applied: true };
    });
    const result = connectResult("1.0.0");
    if (brainTakesList && result.capabilities) result.capabilities = { ...result.capabilities, ptyDataFilter: true };
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({ client, ssh: createSsh(), result });
    const pool = new RemoteConnectionPool({} as RemoteTargetRegistry, "1.0.0");
    let shown: string[] | null = ["pty-a"];
    let ready = false;
    const filter: RemotePtyDataFilter = {
      current: () => shown,
      onChange: null,
      ready: Promise.resolve(),
      markReady: () => { ready = true; },
    };

    const cleanup = await pool.subscribeEventsForTarget(
      target, "project-1", { replay: false }, vi.fn(), undefined, undefined, { ptyDataFilter: filter },
    );
    shown = ["pty-a", "pty-b"];
    await filter.onChange?.(shown);
    await pool.streamEventsForTarget(target, "project-1", { cursor: 3, ptyDataIds: ["pty-a"] });

    const subscribeParams = client.call.mock.calls.find(([method]) => method === "runtimeEvents.subscribe")?.[1];
    const pollArgs = (client.call.mock.calls.find(([method]) => method === "ade/actions/call")?.[1] as { arguments: Record<string, unknown> }).arguments;
    const listChanges = client.call.mock.calls.filter(([method]) => method === "runtimeEvents.setPtyDataFilter");
    if (brainTakesList) {
      expect(subscribeParams).toMatchObject({ ptyDataIds: ["pty-a"] });
      expect(listChanges.map(([, params]) => params)).toEqual([
        { subscriptionId: "runtime-events-9", ptyDataIds: ["pty-a", "pty-b"] },
      ]);
      expect(pollArgs.ptyDataIds).toEqual(["pty-a"]);
      // A list change pushed while the subscription opened waits on `ready`.
      expect(ready).toBe(true);
    } else {
      // An older brain checks its params strictly in places: it gets none.
      expect(subscribeParams).not.toHaveProperty("ptyDataIds");
      expect(filter.onChange).toBeNull();
      expect(listChanges).toHaveLength(0);
      expect(pollArgs).not.toHaveProperty("ptyDataIds");
      // Nothing is filtered, so a waiting list push does not wait.
      expect(ready).toBe(true);
    }
    cleanup();
    expect(filter.onChange).toBeNull();
  });

  it.each([
    { brainTakesFilter: true },
    { brainTakesFilter: false },
  ])("sends chatSessionIds filter only to a brain advertising chatEventFilter ($brainTakesFilter)", async ({ brainTakesFilter }) => {
    const client = createClient();
    client.call.mockImplementation(async (method: string) => {
      if (method === "runtimeEvents.subscribe") return { subscriptionId: "runtime-events-12", nextCursor: 0, hasMore: false };
      return { applied: true };
    });
    const result = connectResult("1.0.0");
    if (brainTakesFilter && result.capabilities) result.capabilities = { ...result.capabilities, chatEventFilter: true };
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({ client, ssh: createSsh(), result });
    const pool = new RemoteConnectionPool({} as RemoteTargetRegistry, "1.0.0");
    let activeSessions: string[] | null = ["sess-a"];
    let ready = false;
    const chatFilter = {
      current: () => activeSessions,
      onChange: null as ((ids: string[] | null) => Promise<void>) | null,
      ready: Promise.resolve(),
      markReady: () => { ready = true; },
    };

    const cleanup = await pool.subscribeEventsForTarget(
      target, "project-1", { replay: false }, vi.fn(), undefined, undefined, { chatEventFilter: chatFilter },
    );
    activeSessions = ["sess-a", "sess-b"];
    await chatFilter.onChange?.(activeSessions);

    const subscribeParams = client.call.mock.calls.find(([method]) => method === "runtimeEvents.subscribe")?.[1];
    const filterChanges = client.call.mock.calls.filter(([method]) => method === "runtimeEvents.setChatEventFilter");
    if (brainTakesFilter) {
      expect(subscribeParams).toMatchObject({ chatSessionIds: ["sess-a"] });
      expect(filterChanges.map(([, params]) => params)).toEqual([
        { subscriptionId: "runtime-events-12", chatSessionIds: ["sess-a", "sess-b"] },
      ]);
      expect(ready).toBe(true);
    } else {
      expect(subscribeParams).not.toHaveProperty("chatSessionIds");
      expect(chatFilter.onChange).toBeNull();
      expect(filterChanges).toHaveLength(0);
      expect(ready).toBe(true);
    }
    cleanup();
    expect(chatFilter.onChange).toBeNull();
  });

  it("captures sender id before window destroy and invalidates filter signature after timeout/failure", async () => {
    let destroyed = false;
    const destroyListeners: Array<() => void> = [];
    const sender = {
      get id() {
        if (destroyed) throw new Error("Object has been destroyed");
        return 707;
      },
      once: (_event: string, listener: () => void) => {
        destroyListeners.push(listener);
      },
    } as unknown as WebContents;
    setPtyDataSubscriptionsForSender(sender, new Set(["pty-a"]));
    const opened = openRemotePtyDataFilter(sender, "local:/repo");
    const sentLists: Array<string[] | null> = [];
    let failNext = true;
    attachRemotePtyDataFilter(opened.filter, {
      initialPtyDataIds: ["pty-a"],
      isClosed: () => false,
      apply: async (ptyIds) => {
        sentLists.push(ptyIds);
        if (failNext) {
          failNext = false;
          throw new Error("RPC timeout");
        }
      },
    });
    await opened.filter.ready;
    // Failed/timed-out push of `[]` must invalidate the known server signature so
    // returning to `["pty-a"]` still sends the update rather than assuming the
    // brain never applied `[]`.
    await expect(opened.filter.onChange?.([])).rejects.toThrow("RPC timeout");
    await opened.filter.onChange?.(["pty-a"]);
    expect(sentLists).toEqual([[], ["pty-a"]]);

    // Window close destroys WebContents before cleanup runs; release() and
    // current() must never read `sender.id` lazily or throw.
    destroyed = true;
    for (const listener of destroyListeners) listener();
    expect(() => opened.filter.current()).not.toThrow();
    expect(() => opened.release()).not.toThrow();
  });

  it("applies unified light (8s / 15s slow) vs heavy (25s) read timeouts per action", async () => {
    const client = createClient();
    client.call.mockResolvedValue({
      domain: "lane",
      action: "list",
      result: [],
    });
    bootstrapRemoteRuntimeMock.mockResolvedValueOnce({
      client,
      ssh: createSsh(),
      result: connectResult("1.0.0"),
    });
    const pool = new RemoteConnectionPool({} as RemoteTargetRegistry, "1.0.0");
    let slow = false;
    pool.setSlowLinkReader(() => slow);

    // Light read on healthy link -> 8 s
    await pool.callActionForTarget(target, "project-1", { domain: "lane", action: "list", args: { includeStatus: false } });
    expect(client.call).toHaveBeenLastCalledWith("ade/actions/call", expect.anything(), { timeoutMs: 8_000 });

    // Light read on slow link -> 15 s
    slow = true;
    await pool.callActionForTarget(target, "project-1", { domain: "lane", action: "list", args: { includeStatus: false } });
    expect(client.call).toHaveBeenLastCalledWith("ade/actions/call", expect.anything(), { timeoutMs: 15_000 });

    // Heavy read (git status / lane status) -> 25 s
    slow = false;
    await pool.callActionForTarget(target, "project-1", { domain: "lane", action: "list", args: { includeStatus: true } });
    expect(client.call).toHaveBeenLastCalledWith("ade/actions/call", expect.anything(), { timeoutMs: 25_000 });

    await pool.callActionForTarget(target, "project-1", { domain: "pr", action: "listAll" });
    expect(client.call).toHaveBeenLastCalledWith("ade/actions/call", expect.anything(), { timeoutMs: 25_000 });
  });
});
