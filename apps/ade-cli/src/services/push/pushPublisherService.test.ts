import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_ATTENTION_PREFERENCES } from "../../../../desktop/src/shared/types/attention";
import type { AgentChatEventEnvelope } from "../../../../desktop/src/shared/types/chat";
import type { SyncRosterProject } from "../../../../desktop/src/shared/types/sync";
import type { PushDeviceRegistration, PushQuietHours } from "../../../../desktop/src/shared/types/push";
import {
  createPushRegistrationStore,
  type PushRegistrationStore,
  type StoredAttentionAcknowledgment,
  type StoredRemoteAttentionAcknowledgment,
  type StoredUserMessage,
} from "./pushRegistrationStore";
import { createPushRelayClient, PushRelayMachineRevokedError } from "./pushRelayClient";
import { createPushPublisherService } from "./pushPublisherService";

function alertDedupeKey(dedupeKey: string, deviceId = "dev-1"): string {
  return `alert-device:${deviceId.length}:${deviceId}:${dedupeKey}`;
}

describe("createPushPublisherService flush", () => {
  const device = {
    deviceId: "dev-1",
    apnsToken: "a".repeat(64),
    pushToStartToken: "b".repeat(64),
    bundleId: "com.ade.ios",
    apsEnvironment: "sandbox" as const,
    prefs: { enabled: true, liveActivitiesEnabled: true, mutedSessionIds: [] as string[], quietHours: null as PushQuietHours | null },
    updatedAt: "",
  };

  function makeHarness(
    deviceOverride: typeof device | Array<typeof device> = device,
    now?: () => number,
    options: {
      activityProtocol?: number | null;
      activityRosterProvider?: { buildSnapshot(): Promise<SyncRosterProject[]> } | null;
      lastPublishedRevisionById?: Record<string, number>;
      remoteAttentionAcknowledgments?: StoredRemoteAttentionAcknowledgment[];
      machineRevokedAt?: string | null;
      machineName?: string | (() => string);
      userMessages?: StoredUserMessage[];
    } = {},
  ) {
    const publish = vi.fn().mockResolvedValue({ ok: true });
    const publishAttention = vi.fn().mockResolvedValue(null);
    const acknowledgeAttention = vi.fn().mockResolvedValue(null);
    let accountOwnerId: string | null = "owner-a";
    const devices = Array.isArray(deviceOverride) ? [...deviceOverride] : [deviceOverride];
    const attentionAcknowledgments = new Map<string, StoredAttentionAcknowledgment>();
    const remoteAttentionAcknowledgments = new Map<string, StoredRemoteAttentionAcknowledgment>();
    for (const acknowledgment of options.remoteAttentionAcknowledgments ?? []) {
      remoteAttentionAcknowledgments.set(
        `${acknowledgment.accountOwnerId ?? ""}\u0000${acknowledgment.itemId}`,
        acknowledgment,
      );
    }
    let activityProtocol = options.activityProtocol ?? null;
    let activityRosterEpoch = 0;
    let lastPublishedActivityRevisions = {
      accountOwnerId: "owner-a" as string | null,
      revisions: { ...(options.lastPublishedRevisionById ?? {}) },
    };
    const attentionAcknowledgmentKey = (
      accountOwnerId: string | null,
      itemId: string,
    ) => `${accountOwnerId ?? ""}\u0000${itemId}`;
    let machineRevokedAt: string | null = options.machineRevokedAt ?? null;
    let userMessages = [...(options.userMessages ?? [])];
    const store = {
      hasRegisteredDevices: () => true,
      getOrCreateIdentity: () => ({ machineKey: "a".repeat(40), machineSecret: "secret" }),
      getStatusSnapshot: () => ({
        enabled: true,
        claimed: true,
        registeredDeviceCount: devices.length,
        lastPublishAt: null,
        lastPublishError: null,
        lastRelayContactAt: null,
        identityRecoveryError: null,
        previousMachineKeys: [] as string[],
        machineRevokedAt,
      }),
      isMachineRevoked: () => machineRevokedAt != null,
      recordMachineRevoked: (revokedAt?: string | null) => {
        if (machineRevokedAt) return;
        machineRevokedAt = revokedAt ?? new Date().toISOString();
      },
      clearMachineRevoked: () => {
        machineRevokedAt = null;
      },
      // The real store returns a new list each time, and stamps every write.
      listDevices: () => [...devices],
      getDevice: (deviceId: string) => devices.find((entry) => entry.deviceId === deviceId) ?? null,
      upsertDevice: (registration: PushDeviceRegistration) => {
        const existingIndex = devices.findIndex((entry) => entry.deviceId === registration.deviceId);
        const existing = existingIndex >= 0 ? devices[existingIndex] : null;
        const updated = {
          ...device,
          ...existing,
          ...registration,
          apnsToken: registration.apnsToken ?? existing?.apnsToken ?? null,
          pushToStartToken: registration.clearPushToStartToken
            ? null
            : registration.pushToStartToken ?? existing?.pushToStartToken ?? null,
          prefs: registration.prefs ?? existing?.prefs ?? device.prefs,
          updatedAt: new Date().toISOString(),
        } as typeof device;
        if (existingIndex >= 0) devices[existingIndex] = updated;
        else devices.push(updated);
        return updated;
      },
      removeDevice: (deviceId: string) => {
        const index = devices.findIndex((entry) => entry.deviceId === deviceId);
        if (index >= 0) devices.splice(index, 1);
      },
      recordPublishResult: vi.fn(),
      recordRelayContact: vi.fn(),
      recordAttentionAcknowledgments: (args: {
        items: Array<{ id: string; revision: number }>;
        accountOwnerId: string | null;
        seenAt: string;
        dismissedAt?: string | null;
        updatedAt: string;
      }) => {
        for (const item of args.items) {
          const key = attentionAcknowledgmentKey(args.accountOwnerId, item.id);
          attentionAcknowledgments.set(key, {
            itemId: item.id,
            accountOwnerId: args.accountOwnerId,
            sourceRevision: item.revision,
            seenAt: args.seenAt,
            dismissedAt:
              typeof args.dismissedAt === "string"
                ? args.dismissedAt
                : attentionAcknowledgments.get(key)?.dismissedAt ?? null,
            updatedAt: args.updatedAt,
            pendingRelaySync: true,
          });
        }
      },
      getAttentionAcknowledgment: (itemId: string, accountOwnerId: string | null) =>
        attentionAcknowledgments.get(
          attentionAcknowledgmentKey(accountOwnerId, itemId),
        ) ?? null,
      listPendingAttentionAcknowledgments: () =>
        [...attentionAcknowledgments.values()].filter((entry) => entry.pendingRelaySync),
      markAttentionAcknowledgmentsSynced: (
        acknowledgments: Array<{
          itemId: string;
          accountOwnerId: string | null;
          updatedAt: string;
        }>,
      ) => {
        for (const acknowledgment of acknowledgments) {
          const key = attentionAcknowledgmentKey(
            acknowledgment.accountOwnerId,
            acknowledgment.itemId,
          );
          const entry = attentionAcknowledgments.get(key);
          if (entry?.updatedAt === acknowledgment.updatedAt) {
            attentionAcknowledgments.set(key, {
            ...entry,
            pendingRelaySync: false,
            });
          }
        }
      },
      recordRemoteAttentionAcknowledgments: (args: {
        accountOwnerId: string | null;
        acknowledgments: Array<{
          itemId: string;
          sourceRevision: number;
          seenAt: string | null;
          dismissedAt: string | null;
        }>;
        updatedAt: string;
      }) => {
        for (const acknowledgment of args.acknowledgments) {
          const key = attentionAcknowledgmentKey(args.accountOwnerId, acknowledgment.itemId);
          remoteAttentionAcknowledgments.set(key, {
            ...acknowledgment,
            accountOwnerId: args.accountOwnerId,
            updatedAt: args.updatedAt,
          });
        }
      },
      listRemoteAttentionAcknowledgments: (ownerId?: string | null) =>
        [...remoteAttentionAcknowledgments.values()].filter((acknowledgment) =>
          ownerId === undefined || acknowledgment.accountOwnerId === ownerId),
      getActivityProtocol: () => activityProtocol,
      setActivityProtocol: (protocol: number | null) => {
        activityProtocol = protocol;
      },
      nextActivityRosterEpoch: vi.fn(() => {
        activityRosterEpoch += 1;
        return activityRosterEpoch;
      }),
      getLastPublishedActivityRevisions: () => ({
        accountOwnerId: lastPublishedActivityRevisions.accountOwnerId,
        revisions: { ...lastPublishedActivityRevisions.revisions },
      }),
      setLastPublishedActivityRevisions: (value: {
        accountOwnerId: string | null;
        revisions: Record<string, number>;
      }) => {
        lastPublishedActivityRevisions = {
          accountOwnerId: value.accountOwnerId,
          revisions: { ...value.revisions },
        };
      },
      listUserMessages: () => [...userMessages],
      setUserMessages: (messages: StoredUserMessage[]) => {
        userMessages = [...messages];
      },
    };
    const relayClient = {
      publish,
      publishAttention,
      acknowledgeAttention,
      claim: vi.fn().mockResolvedValue(undefined),
      registerDevice: vi.fn().mockResolvedValue(undefined),
      unregisterDevice: vi.fn().mockResolvedValue(undefined),
      health: vi.fn().mockResolvedValue({ ok: true, apnsConfigured: true }),
      baseUrl: "https://relay.test",
    };
    let chatCb: ((env: AgentChatEventEnvelope) => void) | null = null;
    const agentChatService = {
      subscribeToEvents: (cb: (env: AgentChatEventEnvelope) => void) => {
        chatCb = cb;
        return () => {};
      },
      getSessionSummary: vi.fn().mockResolvedValue({
        sessionId: "s-1",
        laneId: "auth-lane",
        title: "Fix login",
        model: "gpt-5",
        provider: "codex",
        status: "active",
        startedAt: "",
        endedAt: null,
        lastActivityAt: "",
        lastOutputPreview: null,
        summary: null,
      }),
    };
    const publisherLogger = {
      debug: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
    };
    const publisher = createPushPublisherService({
      logger: publisherLogger as never,
      store: store as never,
      relayClient: relayClient as never,
      machineName: options.machineName ?? "MacBook",
      getAccountMachineIdentity: () => ({
        machineKey: "b".repeat(32),
        deviceId: "desktop-device",
      }),
      getAccountOwnerId: () => accountOwnerId,
      now,
      flushDebounceMs: 2_000,
      promptFlushMs: 150,
      activityRosterProvider: options.activityRosterProvider,
    });
    const detach = publisher.attachSources("scope-1", {
      agentChatService: agentChatService as never,
      projectName: "ADE",
      projectRoot: "/projects/ADE",
      resolveLaneName: (laneId: string) => laneId,
    });
    return {
      publisher, publish, publishAttention, acknowledgeAttention,
      emit: (env: AgentChatEventEnvelope) => chatCb?.(env),
      store, relayClient, detach, agentChatService,
      attentionAcknowledgments,
      remoteAttentionAcknowledgments,
      publisherLogger,
      getLastPublishedActivityRevisions: () => ({
        accountOwnerId: lastPublishedActivityRevisions.accountOwnerId,
        revisions: { ...lastPublishedActivityRevisions.revisions },
      }),
      getAttentionAcknowledgment: (
        itemId: string,
        ownerId: string | null = accountOwnerId,
      ) => attentionAcknowledgments.get(
        attentionAcknowledgmentKey(ownerId, itemId),
      ) ?? null,
      setAccountOwnerId: (ownerId: string | null) => {
        accountOwnerId = ownerId;
      },
    };
  }

  const approval: AgentChatEventEnvelope = {
    sessionId: "s-1",
    timestamp: "",
    event: { type: "approval_request", itemId: "i-1", kind: "command", description: "Run tests" },
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-05T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("retries only failed alert phones while committing delivered and suppressed phones", async () => {
    const secondDevice = {
      ...device,
      deviceId: "dev-2",
      apnsToken: "c".repeat(64),
      pushToStartToken: "d".repeat(64),
    };
    const thirdDevice = {
      ...device,
      deviceId: "dev-3",
      apnsToken: "e".repeat(64),
      pushToStartToken: "f".repeat(64),
    };
    const { publisher, publish, emit, store } = makeHarness([device, secondDevice, thirdDevice]);
    publish
      .mockResolvedValueOnce({
        ok: true,
        delivered: 1,
        suppressed: 4,
        failed: 1,
        outcomes: [
          {
            deviceId: "dev-1",
            kind: "alert",
            delivered: true,
            suppressed: false,
            skipped: null,
          },
          {
            deviceId: "dev-2",
            kind: "alert",
            delivered: false,
            suppressed: true,
            skipped: null,
          },
          {
            deviceId: "dev-3",
            kind: "alert",
            delivered: false,
            suppressed: false,
            skipped: null,
          },
          {
            deviceId: "dev-1",
            kind: "liveactivity",
            delivered: false,
            suppressed: true,
            skipped: null,
          },
          {
            deviceId: "dev-2",
            kind: "liveactivity",
            delivered: false,
            suppressed: true,
            skipped: null,
          },
          {
            deviceId: "dev-3",
            kind: "liveactivity",
            delivered: false,
            suppressed: true,
            skipped: null,
          },
        ],
      })
      .mockResolvedValueOnce({
        ok: true,
        delivered: 1,
        suppressed: 0,
        failed: 0,
        outcomes: [
          {
            deviceId: "dev-3",
            kind: "alert",
            delivered: true,
            suppressed: false,
            skipped: null,
          },
        ],
      });

    await publisher.start();
    emit(approval);
    await vi.advanceTimersByTimeAsync(200);

    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0]?.[0].notifications).toEqual([
      expect.objectContaining({
        deviceIds: ["dev-1"],
        dedupeKey: alertDedupeKey("alert:s-1:approval:i-1", "dev-1"),
      }),
      expect.objectContaining({
        deviceIds: ["dev-2"],
        dedupeKey: alertDedupeKey("alert:s-1:approval:i-1", "dev-2"),
      }),
      expect.objectContaining({
        deviceIds: ["dev-3"],
        dedupeKey: alertDedupeKey("alert:s-1:approval:i-1", "dev-3"),
      }),
    ]);
    expect(store.recordPublishResult).toHaveBeenLastCalledWith(
      expect.objectContaining({ error: "relay failed 1 alert target" }),
    );

    await vi.advanceTimersByTimeAsync(30_000);

    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish.mock.calls[1]?.[0].notifications).toEqual([
      expect.objectContaining({
        deviceIds: ["dev-3"],
        dedupeKey: alertDedupeKey("alert:s-1:approval:i-1", "dev-3"),
      }),
    ]);
    expect(store.recordPublishResult).toHaveBeenLastCalledWith(
      { at: expect.any(String) },
    );

    await vi.advanceTimersByTimeAsync(30_000);
    expect(publish).toHaveBeenCalledTimes(2);

    publisher.dispose();
  });

  it("stops naming a phone that left through the relay, and keeps one that registered again meanwhile", async () => {
    const back = { ...device, deviceId: "dev-2", apnsToken: "c".repeat(64) };
    const { publisher, publish, emit, store } = makeHarness([{ ...device }, back]);
    publish.mockImplementation(async (payload) => {
      // dev-2 pairs again while this publish is on its way.
      store.upsertDevice(back);
      return {
        ok: true,
        delivered: 0,
        suppressed: 2,
        failed: 0,
        outcomes: (payload.notifications ?? []).map((item: { deviceIds?: string[] }) => ({
          deviceId: item.deviceIds?.[0], kind: "alert", delivered: false, suppressed: true, skipped: "not_registered",
        })),
      };
    });

    await publisher.start();
    emit(approval);
    await vi.advanceTimersByTimeAsync(200);

    expect(store.listDevices().map((entry) => entry.deviceId)).toEqual(["dev-2"]);
    publisher.dispose();
  });

  it("stops retrying an alert the relay keeps failing, and says so once", async () => {
    const { publisher, publish, emit, publisherLogger } = makeHarness();
    publish.mockResolvedValue({
      ok: true,
      delivered: 0,
      suppressed: 0,
      failed: 1,
      outcomes: [{ deviceId: "dev-1", kind: "alert", delivered: false, suppressed: false, skipped: null }],
    });

    await publisher.start();
    emit(approval);
    await vi.advanceTimersByTimeAsync(200);
    for (let retry = 0; retry < 40; retry += 1) await vi.advanceTimersByTimeAsync(30_000);

    // Bounded: a dead phone is not retried every 30 s forever.
    const sends = publish.mock.calls.filter((call) =>
      (call[0].notifications ?? []).some((item: { dedupeKey?: string }) =>
        item.dedupeKey === alertDedupeKey("alert:s-1:approval:i-1", "dev-1")));
    expect(sends).toHaveLength(20);
    const undelivered = publisherLogger.warn.mock.calls.filter(([event]) => event === "push.publish_undelivered");
    // The first failure and the give-up warn; the repeats in between do not.
    expect(undelivered).toHaveLength(2);
    expect(undelivered.at(-1)?.[1]).toMatchObject({ droppedAlerts: 1 });

    publisher.dispose();
  });

  it("keeps machine Attention acknowledgments durable and owner-fenced", async () => {
    const {
      publisher,
      emit,
      publishAttention,
      acknowledgeAttention,
      getAttentionAcknowledgment,
      setAccountOwnerId,
    } = makeHarness();
    emit(approval);

    const first = await publisher.getMachineAttentionSnapshot();
    expect(first.items).toHaveLength(1);
    const item = first.items[0]!;

    await publisher.acknowledgeMachineAttention({
      itemIds: [item.id],
      sourceRevisions: { [item.id]: item.revision },
      expectedAccountOwnerId: "owner-a",
      seenAt: "2026-07-05T12:00:01.000Z",
    });
    expect(getAttentionAcknowledgment(item.id, "owner-a")).toMatchObject({
      sourceRevision: item.revision,
      seenAt: "2026-07-05T12:00:01.000Z",
      pendingRelaySync: true,
    });
    expect(acknowledgeAttention).not.toHaveBeenCalled();
    await expect(publisher.getMachineAttentionSnapshot()).resolves.toMatchObject({
      items: [expect.objectContaining({
        id: item.id,
        seenAt: "2026-07-05T12:00:01.000Z",
      })],
    });

    publisher.handleSessionAttentionRequested("scope-1", {
      sessionId: "s-1",
      kind: "chat",
      title: "Fix login",
      message: "A newer question needs an answer.",
      laneId: "auth-lane",
    });
    const updated = (await publisher.getMachineAttentionSnapshot()).items[0]!;
    expect(updated).toMatchObject({
      id: item.id,
      seenAt: null,
    });
    expect(updated.revision).toBeGreaterThan(item.revision);
    // A stale source revision no longer rejects: seen/dismissed are monotonic
    // and idempotent, so the fence only ever manufactured failures on live
    // items (the row a running agent republishes every couple of seconds).
    await expect(publisher.acknowledgeMachineAttention({
      itemIds: [item.id],
      sourceRevisions: { [item.id]: item.revision },
      expectedAccountOwnerId: "owner-a",
    })).resolves.toEqual({ acknowledged: [item.id], skipped: [] });
    // The durable record still moves forward to the newest revision seen.
    expect(getAttentionAcknowledgment(item.id, "owner-a")?.sourceRevision)
      .toBe(updated.revision);

    // An id outside this machine's snapshot is skipped, not fatal — one unknown
    // id in a bulk "Clear all" must not reject the whole batch.
    await expect(publisher.acknowledgeMachineAttention({
      itemIds: ["agent:other-machine:unknown"],
      sourceRevisions: { "agent:other-machine:unknown": 1 },
      expectedAccountOwnerId: "owner-a",
    })).resolves.toEqual({ acknowledged: [], skipped: ["agent:other-machine:unknown"] });

    const current = (await publisher.getMachineAttentionSnapshot()).items[0]!;
    setAccountOwnerId("owner-b");
    await expect(publisher.acknowledgeMachineAttention({
      itemIds: [current.id],
      sourceRevisions: { [current.id]: current.revision },
      expectedAccountOwnerId: "owner-a",
    })).rejects.toThrow(/account changed/i);

    publishAttention.mockResolvedValue({ ok: true, revision: 9 });
    publisher.poke();
    await vi.advanceTimersByTimeAsync(2_500);
    expect(acknowledgeAttention).not.toHaveBeenCalled();
    expect(getAttentionAcknowledgment(item.id, "owner-a")?.pendingRelaySync).toBe(true);
    publisher.dispose();
  });

  it("reconciles a durable machine acknowledgment only after publishing its item", async () => {
    const {
      publisher,
      emit,
      publishAttention,
      acknowledgeAttention,
      getAttentionAcknowledgment,
    } = makeHarness();
    publishAttention.mockResolvedValue({ ok: true, revision: 1 });
    emit(approval);
    const item = (await publisher.getMachineAttentionSnapshot()).items[0]!;
    acknowledgeAttention.mockResolvedValue({ applied: [item.id], stale: [] });

    await publisher.acknowledgeMachineAttention({
      itemIds: [item.id],
      sourceRevisions: { [item.id]: item.revision },
      expectedAccountOwnerId: "owner-a",
      seenAt: "2026-07-05T12:00:01.000Z",
    });
    expect(acknowledgeAttention).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(200);

    expect(publishAttention).toHaveBeenCalledTimes(1);
    expect(acknowledgeAttention).toHaveBeenCalledWith({
      itemIds: [item.id],
      sourceRevisions: { [item.id]: item.revision },
      seenAt: "2026-07-05T12:00:01.000Z",
      expectedAccountOwnerId: "owner-a",
    });
    expect(getAttentionAcknowledgment(item.id, "owner-a")?.pendingRelaySync).toBe(false);
    publisher.dispose();
  });

  it("keeps relay-stale machine acknowledgments pending with their source fence", async () => {
    const {
      publisher,
      emit,
      publishAttention,
      acknowledgeAttention,
      getAttentionAcknowledgment,
    } = makeHarness(device, undefined, { activityProtocol: 2 });
    emit(approval);
    const item = (await publisher.getMachineAttentionSnapshot()).items[0]!;
    const refreshedRevision = item.revision + 1;
    publishAttention.mockResolvedValue({
      ok: true,
      protocol: 2,
      revision: 1,
      acks: [{
        itemId: item.id,
        sourceRevision: refreshedRevision,
        seenAt: null,
        dismissedAt: null,
      }],
    });
    acknowledgeAttention
      .mockResolvedValueOnce({ applied: [], stale: [item.id] })
      .mockResolvedValueOnce({ applied: [item.id], stale: [] });

    await publisher.acknowledgeMachineAttention({
      itemIds: [item.id],
      sourceRevisions: { [item.id]: item.revision },
      expectedAccountOwnerId: "owner-a",
      seenAt: "2026-07-05T12:00:01.000Z",
    });
    await vi.advanceTimersByTimeAsync(200);

    expect(acknowledgeAttention).toHaveBeenCalledWith(expect.objectContaining({
      itemIds: [item.id],
      sourceRevisions: { [item.id]: item.revision },
    }));
    expect(getAttentionAcknowledgment(item.id, "owner-a")?.pendingRelaySync).toBe(true);
    expect(publishAttention).toHaveBeenCalledTimes(1);

    publisher.poke();
    await vi.advanceTimersByTimeAsync(200);

    expect(acknowledgeAttention).toHaveBeenCalledTimes(2);
    expect(acknowledgeAttention.mock.calls[1]?.[0].sourceRevisions)
      .toEqual({ [item.id]: refreshedRevision });
    expect(getAttentionAcknowledgment(item.id, "owner-a")?.pendingRelaySync).toBe(false);
    publisher.dispose();
  });

  it("stops a multi-group acknowledgment reconcile when the account changes mid-flight", async () => {
    const {
      publisher,
      emit,
      publishAttention,
      acknowledgeAttention,
      getAttentionAcknowledgment,
      setAccountOwnerId,
    } = makeHarness();
    publishAttention.mockResolvedValue({ ok: true, revision: 1 });
    emit(approval);
    publisher.handleSessionAttentionRequested("scope-1", {
      sessionId: "s-2",
      kind: "chat",
      title: "Second question",
      message: "Choose a migration path.",
      laneId: "auth-lane",
    });
    const snapshot = await publisher.getMachineAttentionSnapshot();
    const first = snapshot.items.find((entry) => entry.id.includes(":s-1"))!;
    const second = snapshot.items.find((entry) => entry.id.includes(":s-2"))!;
    await publisher.acknowledgeMachineAttention({
      itemIds: [first.id],
      sourceRevisions: { [first.id]: first.revision },
      expectedAccountOwnerId: "owner-a",
      seenAt: "2026-07-05T12:00:01.000Z",
    });
    vi.setSystemTime(new Date("2026-07-05T12:00:02.000Z"));
    await publisher.acknowledgeMachineAttention({
      itemIds: [second.id],
      sourceRevisions: { [second.id]: second.revision },
      expectedAccountOwnerId: "owner-a",
      seenAt: "2026-07-05T12:00:02.000Z",
    });
    acknowledgeAttention.mockImplementationOnce(async () => {
      setAccountOwnerId("owner-b");
      return { applied: [first.id], stale: [] };
    });

    await vi.advanceTimersByTimeAsync(200);

    expect(acknowledgeAttention).toHaveBeenCalledTimes(1);
    expect(getAttentionAcknowledgment(first.id, "owner-a")?.pendingRelaySync).toBe(false);
    expect(getAttentionAcknowledgment(second.id, "owner-a")?.pendingRelaySync).toBe(true);
    publisher.dispose();
  });

  it("keeps the messages the relay already holds in a restart's first reconcile", async () => {
    const machineKey = "a".repeat(40);
    const sentAt = "2026-07-05T11:59:00.000Z";
    const storedMessage = (id: string): StoredUserMessage => ({
      id,
      sessionId: "s-1",
      scopeKey: "scope-1",
      title: "Deploy finished",
      body: "The deploy finished.",
      chatTitle: "Deploy chat",
      laneId: null,
      laneName: null,
      provider: "Codex",
      model: "gpt-5",
      sentAt,
      expiresAt: "2026-07-06T12:00:00.000Z",
    });
    const published = storedMessage("published-message");
    const unsent = storedMessage("never-published-message");
    const { publisher, publishAttention } = makeHarness(device, undefined, {
      activityProtocol: 2,
      activityRosterProvider: { buildSnapshot: vi.fn().mockResolvedValue([]) },
      // The persisted revision proves the relay accepted this message before.
      lastPublishedRevisionById: {
        [`message:${machineKey}:${published.id}`]: Date.parse(published.sentAt),
      },
      userMessages: [published, unsent],
    });
    publishAttention.mockResolvedValue({
      ok: true,
      protocol: 2,
      revision: 1,
      acks: [],
      features: ["message"],
    });

    await publisher.start();
    await vi.advanceTimersByTimeAsync(200);

    const [reconcile] = publishAttention.mock.calls[0];
    expect(reconcile.mode).toBe("reconcile");
    const ids = reconcile.items.map((item: { id: string }) => item.id);
    // A reconcile is authoritative: dropping a held message here would let the
    // relay tombstone it, and the message can never be republished.
    expect(ids).toContain(`message:${machineKey}:${published.id}`);
    // A message the relay never saw waits for the feature list instead.
    expect(ids).not.toContain(`message:${machineKey}:${unsent.id}`);
    publisher.dispose();
  });

  it("stops publishing for good once the relay reports the machine was revoked", async () => {
    const { publisher, publishAttention, emit, store, publisherLogger } = makeHarness(
      device,
      undefined,
      { activityProtocol: 2 },
    );
    publishAttention.mockRejectedValue(
      new PushRelayMachineRevokedError("publishAttention", "2026-07-05T11:00:00.000Z"),
    );

    emit({ sessionId: "s-1", timestamp: "", event: { type: "text", text: "working" } });
    await vi.advanceTimersByTimeAsync(2_500);
    expect(publishAttention).toHaveBeenCalledTimes(1);
    expect(publisherLogger.error).toHaveBeenCalledWith(
      "attention.machine_revoked",
      { revokedAt: "2026-07-05T11:00:00.000Z" },
    );
    expect(publisher.getMachineRevocation()).toEqual({
      revoked: true,
      revokedAt: "2026-07-05T11:00:00.000Z",
    });
    expect(store.getStatusSnapshot().machineRevokedAt).toBe("2026-07-05T11:00:00.000Z");

    // Terminal: no retry timer, and later events never resume the loop.
    publishAttention.mockClear();
    emit({ sessionId: "s-2", timestamp: "", event: { type: "text", text: "more" } });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(publishAttention).not.toHaveBeenCalled();
    publisher.dispose();
  });

  it("does not publish at all when the store already knows the machine is revoked", async () => {
    const { publisher, publishAttention, publish, emit } = makeHarness(device, undefined, {
      activityProtocol: 2,
      machineRevokedAt: "2026-07-01T00:00:00.000Z",
    });

    await publisher.start();
    emit({ sessionId: "s-1", timestamp: "", event: { type: "text", text: "working" } });
    await vi.advanceTimersByTimeAsync(120_000);

    expect(publishAttention).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    publisher.dispose();
  });

  it("stops the legacy publish loop when the relay revokes the machine there", async () => {
    const { publisher, publish, store, publisherLogger, emit } = makeHarness(device, undefined, {
      // No protocol-2 Activity: alerts and Live Activities go out on the legacy
      // machine-signed publish route, which the relay now gates server-side too.
      activityProtocol: null,
    });
    publish.mockRejectedValue(
      new PushRelayMachineRevokedError("publish", "2026-07-05T11:00:00.000Z"),
    );

    emit({ sessionId: "s-1", timestamp: "", event: { type: "text", text: "working" } });
    await vi.advanceTimersByTimeAsync(2_500);
    expect(publish).toHaveBeenCalledTimes(1);

    expect(publisher.getMachineRevocation()).toEqual({
      revoked: true,
      revokedAt: "2026-07-05T11:00:00.000Z",
    });
    expect(store.getStatusSnapshot().machineRevokedAt).toBe("2026-07-05T11:00:00.000Z");
    expect(publisherLogger.error).toHaveBeenCalledWith(
      "attention.machine_revoked",
      { revokedAt: "2026-07-05T11:00:00.000Z" },
    );

    // Terminal, not transient: no retry timer, and later events never resume it.
    publish.mockClear();
    emit({ sessionId: "s-2", timestamp: "", event: { type: "text", text: "more" } });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(publish).not.toHaveBeenCalled();

    // And a re-pair un-gates the legacy route too, without a restart.
    publish.mockResolvedValue({ ok: true });
    publisher.clearMachineRevocation();
    emit({ sessionId: "s-3", timestamp: "", event: { type: "text", text: "back" } });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(publish).toHaveBeenCalled();
    publisher.dispose();
  });

  it("resumes publishing without a restart once a re-pair clears the revocation", async () => {
    const { publisher, publishAttention, store, emit } = makeHarness(device, undefined, {
      activityProtocol: 2,
      machineRevokedAt: "2026-07-01T00:00:00.000Z",
    });

    await publisher.start();
    emit({ sessionId: "s-1", timestamp: "", event: { type: "text", text: "working" } });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(publishAttention).not.toHaveBeenCalled();

    // Both halves lift together: the durable flag a restart would re-read AND
    // the live gate this process holds. Clearing only the durable one would
    // leave the machine on the account roster but mute until a restart.
    publisher.clearMachineRevocation();
    expect(publisher.getMachineRevocation()).toEqual({ revoked: false, revokedAt: null });
    expect(store.isMachineRevoked()).toBe(false);
    expect(store.getStatusSnapshot().machineRevokedAt).toBeNull();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(publishAttention).toHaveBeenCalled();
    // The run that happened while the machine was gated is published, not lost.
    const items = (await publisher.getMachineAttentionSnapshot()).items;
    expect(items.map((item) => item.destination)).toContainEqual(
      expect.objectContaining({ sessionId: "s-1" }),
    );
    publisher.dispose();
  });

  it("keeps a CLI running across a relaunch until its final exit", async () => {
    const { publisher } = makeHarness(device, undefined, { activityProtocol: 2 });
    const cli = { laneId: "lane", sessionId: "cli", ptyId: "pty", exitCode: 0 };
    let exit!: (event: typeof cli & { relaunching?: boolean }) => void;
    publisher.attachSources("cli", {
      resolveCliSession: () => ({ title: "Work", status: "running", toolType: "codex" }),
      ptyService: { onExit: (listener) => { exit = listener; return () => {}; } },
    });
    await publisher.start();
    const phases = async () => (await publisher.getMachineAttentionSnapshot()).items.map((item) => item.phase);
    publisher.handleCliRuntimeSignal("cli", { ...cli, runtimeState: "running" });
    expect(await phases()).toEqual(["running"]);
    exit({ ...cli, relaunching: true });
    expect(await phases()).toEqual(["running"]);
    exit({ ...cli, ptyId: "replacement" });
    expect(await phases()).toEqual(["completed"]);
    publisher.dispose();
  });

  it("never publishes a failed turn as completed when its chat is at rest before it says so", async () => {
    const { publisher, publishAttention, emit, agentChatService } = makeHarness(device, undefined, {
      activityProtocol: 2,
    });
    const work = { turnActive: true, helpersWorking: false };
    Object.assign(agentChatService, { getLiveWork: () => ({ ...work }) });
    const publishedPhases = () => publishAttention.mock.calls
      .flatMap(([payload]) => payload.items as Array<{ phase: string }>)
      .map((item) => item.phase);

    await publisher.start();
    emit({ sessionId: "s-1", timestamp: "", event: { type: "text", text: "working", turnId: "t-1" } });
    // Silent for longer than any grace counted from the turn's last event.
    await vi.advanceTimersByTimeAsync(60_000);
    work.turnActive = false;
    // Both ways the chat is asked: a reader, and the flushes in between.
    expect((await publisher.getMachineAttentionSnapshot()).items.map((item) => item.phase)).toEqual(["running"]);
    await vi.advanceTimersByTimeAsync(5_000);
    emit({ sessionId: "s-1", timestamp: "", event: { type: "done", status: "failed", turnId: "t-1" } });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(publishedPhases()).toContain("running");
    expect(publishedPhases()).not.toContain("completed");
    expect(publishedPhases().at(-1)).toBe("failed");

    // A turn whose end never comes is still over once the chat rests.
    work.turnActive = true;
    emit({ sessionId: "s-1", timestamp: "", event: { type: "status", turnStatus: "started", turnId: "t-2" } });
    emit({ sessionId: "s-1", timestamp: "", event: { type: "text", text: "again", turnId: "t-2" } });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(publishedPhases().at(-1)).toBe("running");
    // One long tool can say nothing for hours, and the turn still runs.
    await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
    const [silent] = (await publisher.getMachineAttentionSnapshot()).items;
    expect(silent).toMatchObject({ phase: "running" });
    expect(Date.parse(silent!.expiresAt!)).toBeGreaterThan(Date.now());
    work.turnActive = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(publishedPhases().at(-1)).toBe("completed");
    publisher.dispose();
  });
});

describe("createPushRegistrationStore", () => {
  let dir: string;
  let filePath: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "push-store-"));
    filePath = path.join(dir, "secrets", "push-relay.json");
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("mints a stable 32-hex machineKey + 48-char secret on first access", () => {
    const store = createPushRegistrationStore({ filePath });
    const identity = store.getOrCreateIdentity();
    expect(identity.machineKey).toMatch(/^[0-9a-f]{32}$/);
    expect(identity.machineSecret).toHaveLength(48);
    // Stable across calls and reloads.
    expect(store.getOrCreateIdentity()).toEqual(identity);
    const reopened = createPushRegistrationStore({ filePath });
    expect(reopened.getOrCreateIdentity()).toEqual(identity);
  });

  it("repairs a schema-invalid file without rotating the machine key", () => {
    const original = createPushRegistrationStore({ filePath }).getOrCreateIdentity();
    // Same identity, wrecked body — the historical behaviour here was to mint a
    // brand-new machineKey, which permanently duplicates the account feed.
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        machineKey: original.machineKey,
        machineSecret: original.machineSecret,
        devices: "not-an-object",
      }),
    );
    const logger = { warn: vi.fn(), error: vi.fn() };
    const store = createPushRegistrationStore({ filePath, logger });

    expect(store.getOrCreateIdentity()).toEqual(original);
    expect(logger.warn).toHaveBeenCalledWith(
      "push.registration_file_repaired",
      expect.objectContaining({ filePath }),
    );
    expect(store.getStatusSnapshot().identityRecoveryError).toContain("repaired");
    expect(store.listPreviousMachineKeys()).toEqual([]);
  });

  it("quarantines an unsalvageable file and keeps the old key for a relay sweep", () => {
    const original = createPushRegistrationStore({ filePath }).getOrCreateIdentity();
    // The key survives but the signing secret does not: the identity cannot be
    // used, yet its relay rows still exist under the old key.
    fs.writeFileSync(
      filePath,
      JSON.stringify({ machineKey: original.machineKey, machineSecret: "too-short" }),
    );
    const logger = { warn: vi.fn(), error: vi.fn() };
    const store = createPushRegistrationStore({ filePath, logger });

    const replacement = store.getOrCreateIdentity();
    expect(replacement.machineKey).not.toBe(original.machineKey);
    expect(store.listPreviousMachineKeys()).toEqual([original.machineKey]);
    expect(logger.error).toHaveBeenCalledWith(
      "push.registration_identity_lost",
      expect.objectContaining({ salvagedMachineKeyCount: 1 }),
    );
    expect(store.getStatusSnapshot().identityRecoveryError).toContain("re-minted");
    // The damaged bytes are preserved, never silently clobbered.
    expect(fs.readdirSync(path.dirname(filePath)).some((name) => name.includes(".corrupt-")))
      .toBe(true);

    // Superseded keys are durable across reloads until the sweep clears them.
    const reopened = createPushRegistrationStore({ filePath });
    expect(reopened.listPreviousMachineKeys()).toEqual([original.machineKey]);
    reopened.clearPreviousMachineKeys([original.machineKey]);
    expect(reopened.listPreviousMachineKeys()).toEqual([]);
    expect(reopened.getStatusSnapshot().identityRecoveryError).toBeNull();
  });

  // A file that exists but cannot be read is not a missing file: minting over
  // it would orphan every paired phone. chmod has no effect on Windows, and
  // root reads anything.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps the identity when its file cannot be read, instead of minting over it",
    () => {
      const original = createPushRegistrationStore({ filePath }).getOrCreateIdentity();
      fs.chmodSync(filePath, 0o000);
      try {
        const store = createPushRegistrationStore({ filePath, logger: { warn: vi.fn(), error: vi.fn() } });
        expect(() => store.getOrCreateIdentity()).toThrow();
        expect(fs.readdirSync(path.dirname(filePath)).filter((name) => name.includes(".corrupt-"))).toEqual([]);
      } finally {
        fs.chmodSync(filePath, 0o600);
      }
      // Once readable again, the same identity the phones are paired to.
      expect(createPushRegistrationStore({ filePath }).getOrCreateIdentity()).toEqual(original);
    },
  );

  it("preserves a previously reported token when only the other token re-registers", () => {
    const store = createPushRegistrationStore({ filePath });
    store.upsertDevice({
      deviceId: "dev-1",
      bundleId: "com.ade.ios",
      apsEnvironment: "sandbox",
      apnsToken: "a".repeat(64),
    });
    store.upsertDevice({
      deviceId: "dev-1",
      bundleId: "com.ade.ios",
      apsEnvironment: "sandbox",
      pushToStartToken: "b".repeat(64),
    });
    const device = store.getDevice("dev-1");
    expect(device?.apnsToken).toBe("a".repeat(64));
    expect(device?.pushToStartToken).toBe("b".repeat(64));

    store.upsertDevice({
      deviceId: "dev-1",
      bundleId: "com.ade.ios",
      apsEnvironment: "sandbox",
    });
    expect(store.getDevice("dev-1")?.pushToStartToken).toBe("b".repeat(64));

    store.upsertDevice({
      deviceId: "dev-1",
      bundleId: "com.ade.ios",
      apsEnvironment: "sandbox",
      clearPushToStartToken: true,
    });
    expect(store.getDevice("dev-1")?.pushToStartToken).toBeNull();
    expect(store.getDevice("dev-1")?.apnsToken).toBe("a".repeat(64));
    expect(() => store.upsertDevice({
      deviceId: "dev-1",
      bundleId: "com.ade.ios",
      apsEnvironment: "sandbox",
      pushToStartToken: "c".repeat(64),
      clearPushToStartToken: true,
    })).toThrow("Cannot set and clear pushToStartToken together.");
  });

  it("persists revision-fenced machine Attention acknowledgments across reloads", async () => {
    const store = createPushRegistrationStore({ filePath });
    store.getOrCreateIdentity();
    store.recordAttentionAcknowledgments({
      items: [{ id: "agent:machine:session-1", revision: 7 }],
      accountOwnerId: "owner-a",
      seenAt: "2026-07-05T01:00:00.000Z",
      dismissedAt: "2026-07-05T01:01:00.000Z",
      updatedAt: "2026-07-05T01:01:00.000Z",
    });

    const reopened = createPushRegistrationStore({ filePath });
    expect(reopened.getAttentionAcknowledgment(
      "agent:machine:session-1",
      "owner-a",
    )).toMatchObject({
      sourceRevision: 7,
      accountOwnerId: "owner-a",
      seenAt: "2026-07-05T01:00:00.000Z",
      dismissedAt: "2026-07-05T01:01:00.000Z",
      pendingRelaySync: true,
    });
    expect(reopened.listPendingAttentionAcknowledgments()).toHaveLength(1);

    reopened.recordAttentionAcknowledgments({
      items: [{ id: "agent:machine:session-1", revision: 7 }],
      accountOwnerId: "owner-a",
      seenAt: "2026-07-05T01:02:00.000Z",
      updatedAt: "2026-07-05T01:02:00.000Z",
    });
    reopened.markAttentionAcknowledgmentsSynced([{
      itemId: "agent:machine:session-1",
      accountOwnerId: "owner-a",
      updatedAt: "2026-07-05T01:01:00.000Z",
    }]);
    expect(reopened.listPendingAttentionAcknowledgments()).toHaveLength(1);
    reopened.markAttentionAcknowledgmentsSynced([{
      itemId: "agent:machine:session-1",
      accountOwnerId: "owner-a",
      updatedAt: "2026-07-05T01:02:00.000Z",
    }]);
    await reopened.flush();
    expect(createPushRegistrationStore({ filePath }).listPendingAttentionAcknowledgments())
      .toEqual([]);
  });

  it("partitions durable Attention acknowledgments by account owner", () => {
    const store = createPushRegistrationStore({ filePath });
    store.getOrCreateIdentity();
    const item = { id: "agent:machine:shared-session", revision: 4 };
    store.recordAttentionAcknowledgments({
      items: [item],
      accountOwnerId: "owner-a",
      seenAt: "2026-07-05T01:00:00.000Z",
      updatedAt: "2026-07-05T01:00:00.000Z",
    });
    store.recordAttentionAcknowledgments({
      items: [item],
      accountOwnerId: "owner-b",
      seenAt: "2026-07-05T02:00:00.000Z",
      dismissedAt: "2026-07-05T02:00:00.000Z",
      updatedAt: "2026-07-05T02:00:00.000Z",
    });

    const reopened = createPushRegistrationStore({ filePath });
    expect(reopened.getAttentionAcknowledgment(item.id, "owner-a")).toMatchObject({
      seenAt: "2026-07-05T01:00:00.000Z",
      dismissedAt: null,
    });
    expect(reopened.getAttentionAcknowledgment(item.id, "owner-b")).toMatchObject({
      seenAt: "2026-07-05T02:00:00.000Z",
      dismissedAt: "2026-07-05T02:00:00.000Z",
    });
    expect(reopened.listPendingAttentionAcknowledgments()).toHaveLength(2);
  });

  it("persists protocol, roster epochs, remote acknowledgments, and revision floors", async () => {
    const store = createPushRegistrationStore({ filePath });
    store.getOrCreateIdentity();
    store.setActivityProtocol(2);
    expect(store.nextActivityRosterEpoch()).toBe(1);
    expect(store.nextActivityRosterEpoch()).toBe(2);
    store.recordRemoteAttentionAcknowledgments({
      accountOwnerId: "owner-a",
      acknowledgments: [{
        itemId: "agent:machine:session-1",
        sourceRevision: 9,
        seenAt: "2026-07-05T01:00:00.000Z",
        dismissedAt: "2026-07-05T01:01:00.000Z",
      }],
      updatedAt: "2026-07-05T01:01:00.000Z",
    });
    store.setLastPublishedActivityRevisions({
      accountOwnerId: "owner-a",
      revisions: { "agent:machine:session-1": 11 },
    });
    await store.flush();

    const reopened = createPushRegistrationStore({ filePath });
    expect(reopened.getActivityProtocol()).toBe(2);
    expect(reopened.nextActivityRosterEpoch()).toBe(3);
    expect(reopened.listRemoteAttentionAcknowledgments("owner-a")).toEqual([
      expect.objectContaining({
        itemId: "agent:machine:session-1",
        accountOwnerId: "owner-a",
        sourceRevision: 9,
        dismissedAt: "2026-07-05T01:01:00.000Z",
      }),
    ]);
    expect(reopened.listRemoteAttentionAcknowledgments("owner-b")).toEqual([]);
    expect(reopened.getLastPublishedActivityRevisions()).toEqual({
      accountOwnerId: "owner-a",
      revisions: { "agent:machine:session-1": 11 },
    });
  });

  it("never lets an in-flight async recordPublishResult write overwrite a newer synchronous mutation", async () => {
    const store = createPushRegistrationStore({ filePath });
    store.getOrCreateIdentity();
    store.recordPublishResult({ at: "2026-07-05T01:00:00.000Z" });
    // Immediately perform a synchronous durable mutation while the async write
    // from recordPublishResult is still queued/in-flight.
    store.upsertDevice({
      deviceId: "iphone-race-1",
      deviceName: "iPhone",
      apnsToken: "tok-race",
      pushToStartToken: null,
      bundleId: "com.daex.app",
      apsEnvironment: "sandbox",
      platform: "ios",
    });
    store.recordPublishResult({ at: "2026-07-05T01:01:00.000Z", error: null });
    await store.flush();

    const reopened = createPushRegistrationStore({ filePath });
    expect(reopened.hasRegisteredDevices()).toBe(true);
    expect(reopened.getStatusSnapshot()).toMatchObject({
      registeredDeviceCount: 1,
      lastPublishAt: "2026-07-05T01:01:00.000Z",
      lastPublishError: null,
    });
  });

  it("records machine revocation durably and only a re-pair clears it", () => {
    const store = createPushRegistrationStore({ filePath });
    expect(store.isMachineRevoked()).toBe(false);
    expect(store.getStatusSnapshot().machineRevokedAt).toBeNull();

    store.recordMachineRevoked("2026-07-05T11:00:00.000Z");
    // First writer wins: a retry storm must not keep moving the instant.
    store.recordMachineRevoked("2026-07-05T12:00:00.000Z");
    expect(store.getStatusSnapshot().machineRevokedAt).toBe("2026-07-05T11:00:00.000Z");

    // Durable — a brain restart must not resume publishing at a removed machine.
    const reopened = createPushRegistrationStore({ filePath });
    expect(reopened.isMachineRevoked()).toBe(true);
    reopened.clearMachineRevoked();
    expect(reopened.isMachineRevoked()).toBe(false);
    expect(createPushRegistrationStore({ filePath }).isMachineRevoked()).toBe(false);
  });
});

const MACHINE_KEY = "0123456789abcdef0123456789abcdef"; // gitleaks:allow — test fixture
const MACHINE_SECRET = "test-secret-abcdefghijklmnopqrstuvwxyz012345"; // gitleaks:allow — test fixture

/**
 * Independent re-implementation of the worker's canonical signing string
 * (apps/push-relay/src/relay.ts `buildSignatureBase` / `signPushRelayRequest`)
 * — the client's header must equal this for the relay to accept the call.
 */
function expectedSignature(secret: string, timestamp: string, method: string, pathname: string, body: string): string {
  const bodyHash = createHash("sha256").update(body, "utf8").digest("hex");
  const base = `${timestamp}.${method.toUpperCase()}.${pathname}.${bodyHash}`;
  return `sha256=${createHmac("sha256", secret).update(base, "utf8").digest("hex")}`;
}

function makeStore(overrides: Partial<PushRegistrationStore> = {}): PushRegistrationStore {
  let claimed = false;
  return {
    getOrCreateIdentity: () => ({ machineKey: MACHINE_KEY, machineSecret: MACHINE_SECRET }),
    isClaimed: () => claimed,
    markClaimed: () => {
      claimed = true;
    },
    ...overrides,
  } as unknown as PushRegistrationStore;
}

const logger = { debug: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() } as never;

describe("createPushRelayClient", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ ok: true }),
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-05T00:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("signs publish with the exact canonical string the relay verifies", async () => {
    const client = createPushRelayClient({ store: makeStore(), logger, baseUrl: "https://relay.test" });
    await client.publish({ notifications: [{ title: "hi", phase: "waiting" }] });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`https://relay.test/machines/${MACHINE_KEY}/publish`);
    expect(init.method).toBe("POST");
    const timestamp = init.headers["x-ade-push-timestamp"];
    expect(timestamp).toBe(String(Math.floor(Date.parse("2026-07-05T00:00:00.000Z") / 1000)));
    const pathname = new URL(url).pathname;
    expect(init.headers["x-ade-push-signature"]).toBe(
      expectedSignature(MACHINE_SECRET, timestamp, "POST", pathname, init.body),
    );
  });

  it("signs the percent-encoded device path so it matches the wire pathname", async () => {
    const client = createPushRelayClient({ store: makeStore(), logger, baseUrl: "https://relay.test" });
    await client.registerDevice({ deviceId: "dev:99", bundleId: "com.ade.ios", apsEnvironment: "sandbox", apnsToken: "a".repeat(64) });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain("/devices/dev%3A99");
    const pathname = new URL(url).pathname;
    expect(init.headers["x-ade-push-signature"]).toBe(
      expectedSignature(MACHINE_SECRET, init.headers["x-ade-push-timestamp"], "PUT", pathname, init.body),
    );
  });

  it("claims idempotently and never signs the claim call", async () => {
    const store = makeStore();
    const client = createPushRelayClient({ store, logger, baseUrl: "https://relay.test" });
    await client.claim();
    const [, init] = fetchMock.mock.calls[0];
    expect(init.headers["x-ade-push-signature"]).toBeUndefined();
    expect(store.isClaimed()).toBe(true);

    // Second claim is a no-op once the store records it as claimed.
    await client.claim();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("matches the cross-app golden signature vector (must equal apps/push-relay's)", () => {
    // Pinned in BOTH apps (see apps/push-relay/test/relay.test.ts). If either
    // side's canonical string drifts, exactly one of the two tests breaks.
    const signature = expectedSignature(
      "ade-parity-secret-0123456789abcdef0123456789", // gitleaks:allow — golden test vector
      "1751712000",
      "POST",
      "/machines/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/publish",
      '{"notifications":[{"title":"parity","phase":"waiting"}]}',
    );
    expect(signature).toBe("sha256=5c5c3a3081a0c6bec96c4191a88ab17b59382b902c6071672ea6d8daa30764f3"); // gitleaks:allow
  });

  it("claims a fresh machine before publishing Attention with both authorizations", async () => {
    const client = createPushRelayClient({
      store: makeStore(),
      logger,
      baseUrl: "https://relay.test",
      getAccountAccessToken: async () => "account-access-token",
      getAccountUserId: () => "account-a",
    });
    await client.publishAttention({
      machineName: "MacBook",
      fullSnapshot: true,
      items: [],
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [claimUrl, claimInit] = fetchMock.mock.calls[0];
    expect(claimUrl).toBe(`https://relay.test/machines/${MACHINE_KEY}/claim`);
    expect(claimInit.headers.authorization).toBeUndefined();
    expect(claimInit.headers["x-ade-push-signature"]).toBeUndefined();
    expect(JSON.parse(claimInit.body)).toEqual({ secret: MACHINE_SECRET });

    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe(`https://relay.test/machines/${MACHINE_KEY}/attention`);
    expect(init.headers.authorization).toBe("Bearer account-access-token");
    expect(init.headers["x-ade-push-signature"]).toBe(
      expectedSignature(
        MACHINE_SECRET,
        init.headers["x-ade-push-timestamp"],
        "POST",
        new URL(url).pathname,
        init.body,
      ),
    );
  });

  it("decodes the typed Activity publish result at the relay boundary", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        protocol: 2,
        revision: 19,
        acks: [{
          itemId: "agent:machine:session-1",
          sourceRevision: 7,
          seenAt: "2026-07-05T00:01:00.000Z",
          dismissedAt: null,
        }],
        upserted: 1,
        removed: 0,
        itemsTruncated: true,
      }),
    });
    const client = createPushRelayClient({
      store: makeStore({ isClaimed: () => true }),
      logger,
      baseUrl: "https://relay.test",
      getAccountAccessToken: async () => "account-access-token",
      getAccountUserId: () => "account-a",
    });

    const result = await client.publishAttention({
      machineName: "MacBook",
      mode: "delta",
      rosterEpoch: 1,
      items: [],
      tombstones: [],
    });

    expect(result?.protocol).toBe(2);
    expect(result?.acks).toEqual([expect.objectContaining({
      itemId: "agent:machine:session-1",
      sourceRevision: 7,
    })]);
    expect(result?.itemsTruncated).toBe(true);
  });

  it("rejects malformed Activity publish results", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        protocol: "2",
        acks: [{ itemId: "session-1", sourceRevision: "stale" }],
      }),
    });
    const client = createPushRelayClient({
      store: makeStore({ isClaimed: () => true }),
      logger,
      baseUrl: "https://relay.test",
      getAccountAccessToken: async () => "account-access-token",
      getAccountUserId: () => "account-a",
    });

    await expect(client.publishAttention({
      machineName: "MacBook",
      mode: "delta",
      rosterEpoch: 1,
      items: [],
      tombstones: [],
    })).rejects.toThrow(/invalid Activity publish result/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toContain("/attention");
  });

  it("binds incremental snapshot cursors to the authenticated stream", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        contractVersion: 1,
        streamId: "account-a",
        revision: 12,
        generatedAt: "2026-07-05T00:00:00.000Z",
        items: [],
        tombstones: [],
        machines: [],
      }),
    });
    const client = createPushRelayClient({
      store: makeStore(),
      logger,
      baseUrl: "https://relay.test",
      getAccountAccessToken: async () => "account-access-token",
      getAccountUserId: () => "account-a",
    });
    await client.getAttentionSnapshot(12, "account-a");

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      "https://relay.test/attention/account/snapshot?since=12&streamId=account-a&include=message",
    );
    expect(init.headers.authorization).toBe("Bearer account-access-token");
  });

  it("sends revision and owner fences and parses stale acknowledgments", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        revision: 19,
        applied: ["item-applied"],
        stale: ["item-stale"],
      }),
    });
    const client = createPushRelayClient({
      store: makeStore(),
      logger,
      baseUrl: "https://relay.test",
      getAccountAccessToken: async () => "account-access-token",
      getAccountUserId: () => "account-a",
    });

    await expect(client.acknowledgeAttention({
      itemIds: ["item-applied", "item-stale"],
      sourceRevisions: { "item-applied": 4, "item-stale": 7 },
      expectedAccountOwnerId: "account-a",
      seenAt: "2026-07-05T00:01:00.000Z",
    })).resolves.toEqual({
      applied: ["item-applied"],
      stale: ["item-stale"],
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://relay.test/attention/account/ack");
    expect(JSON.parse(init.body)).toEqual({
      itemIds: ["item-applied", "item-stale"],
      sourceRevisions: { "item-applied": 4, "item-stale": 7 },
      expectedAccountOwnerId: "account-a",
      seenAt: "2026-07-05T00:01:00.000Z",
    });
  });

  it("raises a revoked machine as a terminal error, not a publish failure", async () => {
    const client = createPushRelayClient({
      // Already claimed: the claim call would otherwise consume the mock.
      store: makeStore({ isClaimed: () => true }),
      logger,
      baseUrl: "https://relay.test",
      getAccountAccessToken: async () => "account-access-token",
      getAccountUserId: () => "account-a",
    });

    fetchMock.mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({ code: "machine_revoked", revokedAt: "2026-07-05T11:00:00.000Z" }),
    });
    await expect(client.publishAttention({
      machineName: "MacBook",
      mode: "presence",
      rosterEpoch: 1,
      items: [],
      tombstones: [],
    })).rejects.toBeInstanceOf(PushRelayMachineRevokedError);

    // A bare 403 (proxy, WAF) is NOT a revocation — it stays a normal failure.
    fetchMock.mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({ error: "forbidden" }),
    });
    await expect(client.publishAttention({
      machineName: "MacBook",
      mode: "presence",
      rosterEpoch: 1,
      items: [],
      tombstones: [],
    })).rejects.not.toBeInstanceOf(PushRelayMachineRevokedError);
  });

  it("raises a revoked machine on the legacy machine-signed routes too", async () => {
    const client = createPushRelayClient({
      store: makeStore({ isClaimed: () => true }),
      logger,
      baseUrl: "https://relay.test",
    });

    fetchMock.mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({ code: "machine_revoked", revokedAt: "2026-07-05T11:00:00.000Z" }),
    });
    // The legacy publish and live-activity-token routes are machine-signed, so
    // a removed machine still authenticates and the relay gates them by roster.
    // A generic request error here would be retried on every flush, forever.
    await expect(client.publish({ notifications: [] }))
      .rejects.toBeInstanceOf(PushRelayMachineRevokedError);
    await expect(client.reportLiveActivityToken({
      deviceId: "dev-1",
      activityId: "agent-runs",
      token: "t".repeat(64),
    })).rejects.toBeInstanceOf(PushRelayMachineRevokedError);
    await expect(client.publish({ notifications: [] }))
      .rejects.toMatchObject({ revokedAt: "2026-07-05T11:00:00.000Z" });

    // A bare 403 stays an ordinary, retryable failure on these routes as well.
    fetchMock.mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({ error: "forbidden" }),
    });
    await expect(client.publish({ notifications: [] }))
      .rejects.not.toBeInstanceOf(PushRelayMachineRevokedError);
  });

  it("retries one unauthorized account read with a forced fresh token", async () => {
    fetchMock
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({ ok: false, error: "unauthorized" }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          contractVersion: 1,
          streamId: "account-a",
          revision: 0,
          generatedAt: "2026-07-29T00:00:00.000Z",
          items: [],
          tombstones: [],
        }),
      });
    const getAccountAccessToken = vi.fn(
      async (options?: { forceRefresh?: boolean }) =>
        options?.forceRefresh ? "fresh-access-token" : "cached-access-token",
    );
    const client = createPushRelayClient({
      store: makeStore(),
      logger,
      baseUrl: "https://relay.test",
      getAccountAccessToken,
      getAccountUserId: () => "account-a",
    });

    await expect(client.getAttentionSnapshot()).resolves.toMatchObject({
      streamId: "account-a",
    });

    expect(getAccountAccessToken).toHaveBeenNthCalledWith(
      1,
      expect.not.objectContaining({ forceRefresh: true }),
    );
    expect(getAccountAccessToken).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ forceRefresh: true }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][1].headers.authorization).toBe("Bearer cached-access-token");
    expect(fetchMock.mock.calls[1][1].headers.authorization).toBe("Bearer fresh-access-token");
  });

  it("rejects an account snapshot response that resolves after the account changes", async () => {
    let currentAccountUserId: string | null = "account-a";
    let resolveResponse: (response: Response) => void = () => {};
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => {
      resolveResponse = resolve;
    }));
    const client = createPushRelayClient({
      store: makeStore(),
      logger,
      baseUrl: "https://relay.test",
      getAccountAccessToken: async () => "account-a-access-token",
      getAccountUserId: () => currentAccountUserId,
    });

    const snapshot = client.getAttentionSnapshot();
    await Promise.resolve();
    currentAccountUserId = "account-b";
    resolveResponse({
      ok: true,
      status: 200,
      json: async () => ({
        contractVersion: 1,
        streamId: "account-a",
        revision: 1,
        generatedAt: "2026-07-29T00:00:00.000Z",
        items: [],
        tombstones: [],
      }),
    } as Response);

    await expect(snapshot).rejects.toThrow(/account changed/i);
  });

  it("rejects a malformed successful Attention snapshot instead of trusting it", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, contractVersion: 1, items: "not-an-array" }),
    });
    const client = createPushRelayClient({
      store: makeStore(),
      logger,
      baseUrl: "https://relay.test",
      getAccountAccessToken: async () => "account-access-token",
      getAccountUserId: () => "account-a",
    });

    await expect(client.getAttentionSnapshot()).rejects.toThrow(
      /invalid Activity snapshot/i,
    );
  });

  it("does not retry an unauthorized account request after the account owner changes", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => ({ ok: false, error: "unauthorized" }),
    });
    let currentAccountUserId: string | null = "account-a";
    const getAccountAccessToken = vi.fn(
      async (options?: { forceRefresh?: boolean }) => {
        if (options?.forceRefresh) currentAccountUserId = "account-b";
        return options?.forceRefresh ? "account-b-access-token" : "account-a-access-token";
      },
    );
    const client = createPushRelayClient({
      store: makeStore(),
      logger,
      baseUrl: "https://relay.test",
      getAccountAccessToken,
      getAccountUserId: () => currentAccountUserId,
    });

    await expect(
      client.getAttentionPreferences("account-a"),
    ).rejects.toThrow(/account changed/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not authorize an account-A preference write with account B's refreshed token", async () => {
    let currentAccountUserId: string | null = "account-a";
    let resolveToken: (token: string | null) => void = () => {};
    const tokenPromise = new Promise<string | null>((resolve) => {
      resolveToken = resolve;
    });
    const client = createPushRelayClient({
      store: makeStore(),
      logger,
      baseUrl: "https://relay.test",
      getAccountAccessToken: () => tokenPromise,
      getAccountUserId: () => currentAccountUserId,
    });

    const write = client.putAttentionPreferences(
      "account-a",
      DEFAULT_ATTENTION_PREFERENCES,
    );
    await Promise.resolve();
    currentAccountUserId = "account-b";
    resolveToken("account-b-access-token");

    await expect(write).rejects.toThrow(/account changed/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not publish account-A work with account B's token after an account switch", async () => {
    let currentAccountUserId: string | null = "account-a";
    const client = createPushRelayClient({
      store: makeStore(),
      logger,
      baseUrl: "https://relay.test",
      getAccountAccessToken: async () => {
        currentAccountUserId = "account-b";
        return "account-b-access-token";
      },
      getAccountUserId: () => currentAccountUserId,
    });

    await expect(client.publishAttention({
      machineName: "MacBook",
      fullSnapshot: true,
      items: [],
    })).rejects.toThrow(/account changed/i);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `https://relay.test/machines/${MACHINE_KEY}/claim`,
    );
  });
});
