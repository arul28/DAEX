import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_ATTENTION_PREFERENCES, type ProjectInfo } from "../../../../shared/types";
import type {
  SyncChatEventPayload,
  SyncChatSubscribeSnapshotPayload,
  SyncFileBlob,
  SyncTerminalHistoryResponsePayload,
  SyncMobileProjectSummary,
  SyncRemoteCommandDescriptor,
  SyncTerminalDataPayload,
  SyncTerminalSnapshotPayload,
} from "../../../../shared/types/sync";
import { createWebGithubDirectNamespace } from "../../github/directAdapter";
import { createAdeWebAdapter } from "../index";
import {
  SESSION_LIFECYCLE_DISCONNECTED_MESSAGE,
  SESSION_LIFECYCLE_UNSUPPORTED_MESSAGE,
} from "../sessionLifecycleSupport";
import type { AdeSyncClient, ChatHandlers, TerminalHandlers } from "../../sync";
import type { BrowserAccountClient, BrowserAccountSnapshot } from "../../account/client";
import { createProjectState } from "../infra/projectState";
import { chatEventDedupKey } from "../infra/chatEventDedup";

/** The bound project on the paired machine: the one place this adapter can route a call. */
const TEST_PIN = {
  kind: "remote",
  key: "remote:env-1:project-1",
  targetId: "env-1",
  runtimeName: "Mac Studio",
  projectId: "project-1",
  rootPath: "/repo",
  displayName: "repo",
} as const;
/** The same machine's second project, after a project handoff. */

import { FILE_DELETE_TIMEOUT_MS } from "../../../../shared/removeTreeTimeouts";
import { connectSentry, type SentryApi } from "../../../../shared/sentry/capture";

const project: ProjectInfo = {
  rootPath: "/repo",
  displayName: "Repo",
  baseRef: "main",
};

function chatEvent(sessionId: string, seq: number, marker: string): SyncChatEventPayload {
  return {
    sessionId,
    seq,
    timestamp: `2026-07-20T00:00:${String(seq).padStart(2, "0")}.000Z`,
    event: { type: "status", status: "started", marker } as never,
  };
}

function transcriptChatEvent(sessionId: string, sequence: number, marker: string): SyncChatEventPayload {
  return {
    sessionId,
    sequence,
    timestamp: `2026-07-20T00:01:${String(sequence).padStart(2, "0")}.000Z`,
    event: { type: "status", status: "started", marker } as never,
  };
}

function signedInSnapshot(userId = "account-a"): BrowserAccountSnapshot {
  return {
    state: "signed_in",
    userId,
    email: "owner@example.test",
    name: "Owner",
    imageUrl: null,
    expiresAt: "2026-07-30T00:00:00.000Z",
    machines: [],
    relayBaseUrls: ["wss://relay.example"],
    message: null,
  };
}

describe("createAdeWebAdapter", () => {
  let fake: FakeAdeSyncClient;

  beforeEach(() => {
    fake = new FakeAdeSyncClient();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("initializes a manually created repository only after checking installation access and both ref lists", async () => {
    const { namespace } = createWebGithubDirectNamespace({
      getAccessToken: async () => "fixture", captureSessionLease: () => ({ userId: "account" }),
      getDirectoryBaseUrl: () => "https://directory.example",
    });
    const repo = { id: 23, owner: { login: "octo" }, name: "project", private: true, permissions: { push: true } };
    let installed = false;
    let tags = ["v1"];
    const writes: string[] = [];
    vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
      const { hostname, pathname } = new URL(url);
      if (hostname === "directory.example") return Response.json({ accessToken: "fixture", useForSec: 3600 });
      if (options.method === "PUT" || options.method === "POST") {
        writes.push(pathname);
        return Response.json({}, { status: 201 });
      }
      if (pathname === "/user/installations") return Response.json({ installations: [{
        id: 5, account: { login: "octo" }, permissions: { contents: "write" },
      }] });
      if (pathname.endsWith("/repositories")) return Response.json({ repositories: installed ? [repo] : [] });
      if (pathname.endsWith("/branches")) return Response.json([]);
      if (pathname.endsWith("/tags")) return Response.json(tags);
      return Response.json(repo);
    });
    const input = { personalLogin: "octo", name: "project", isPrivate: true, existingEmptyRepo: true };
    await expect(namespace.createProjectRepository(input)).rejects.toMatchObject({ code: "github_app_repo_create_needs_approval" });
    installed = true;
    await expect(namespace.createProjectRepository(input)).rejects.toThrow(/empty/);
    expect(writes).toEqual([]);
    tags = [];
    expect(await namespace.createProjectRepository(input)).toMatchObject({ owner: "octo", name: "project", isPrivate: true });
    expect(writes).toEqual(["/repos/octo/project/contents/README.md"]);
  });

  it("settles a pinned call with its issuing bearer when a different adapter observes sign-out first", async () => {
    const clear = new Set<() => void>();
    let signedIn = true;
    const account = {
      getDirectoryBaseUrl: () => "https://directory.example",
      getAccessToken: async () => signedIn ? "original" : null,
      captureSessionLease: () => signedIn ? { userId: "first", generation: 1 } : null,
      isSessionLeaseCurrent: () => signedIn,
      onSessionCleared(listener: () => void) {
        clear.add(listener);
        return () => clear.delete(listener);
      },
    } as unknown as BrowserAccountClient;
    const requests: Request[] = [];
    vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
      requests.push(new Request(url, options));
      return Response.json({ interactionId: "call", authToken: "ephemeral" });
    });
    const displayed = createAdeWebAdapter(fake.asClient(), undefined, account);
    const pinned = createAdeWebAdapter(new FakeAdeSyncClient().asClient(), undefined, account);
    const voice = pinned.ade.voice!;
    expect((await voice.mintSession({ voice: "Aoede", tools: [], systemInstruction: "test" })).ok).toBe(true);
    voice.onSystemSuspend(() => {
      void voice.revokeToken({ interactionId: "call", source: "daex", authToken: "ephemeral" });
      void voice.reportUsage({
        interactionId: "call", source: "daex", engine: "daex", durationSeconds: 4,
        lookupCount: 0, handoffCount: 0, inputAudioTokens: 0, inputVideoTokens: 0, inputTextTokens: 0,
        cachedInputTokens: 0, outputAudioTokens: 0, outputTextTokens: 0,
      });
    });
    signedIn = false;
    for (const listener of clear) listener();
    expect(requests.map((request) => new URL(request.url).pathname)).toEqual(["/voice/session", "/voice/revoke", "/voice/usage"]);
    for (const request of requests.slice(1)) {
      expect(request.headers.get("authorization")).toBe("Bearer original");
      expect(request.credentials).toBe("omit");
      expect(request.keepalive).toBe(true);
    }
    pinned.dispose();
    displayed.dispose();
  });

  it("aborts a lost append acknowledgement without replay and starts a fresh upload on retry", async () => {
    const begin = "chat.beginTempFileAttachment";
    const append = "chat.appendTempFileAttachmentChunk";
    const finish = "chat.finishTempFileAttachment";
    const abort = "chat.abortTempFileAttachment";
    fake.descriptors = descriptors([begin, append, finish]);
    const adapter = createAdeWebAdapter(fake.asClient());
    adapter.bindProject(project, "project-1");
    const chat = adapter.ade.agentChat;
    expect((await chat.getAttachmentStagingMode(TEST_PIN)).mode).toBe("base64");
    fake.descriptors = descriptors([begin, append, finish, abort]);
    expect(await chat.getAttachmentStagingMode(TEST_PIN)).toEqual({ mode: "chunked", maxBytes: 52_428_800 });
    const file = new File([new Uint8Array(524_289)], "clip.mov");
    const stage = () => chat.stageBrowserAttachment!({ file, filename: file.name }, TEST_PIN);
    const chunks: number[] = [];
    let attempts = 0;
    let receivedBytes = 0;
    let aborted = "";
    vi.spyOn(fake, "sendCommand").mockImplementation(async (action, args) => {
      if (action === begin) {
        receivedBytes = 0;
        return { uploadId: String(++attempts), chunkBytes: 524_288, maxBytes: 52_428_800 };
      }
      if (action === abort) aborted = String(args.uploadId);
      if (action === append) {
        const size = atob(String(args.base64)).length;
        chunks.push(size);
        receivedBytes += size;
        if (attempts === 1) throw new Error("timeout");
        return { uploadId: args.uploadId, receivedBytes };
      }
      if (action === finish) return { path: "/clip.mov", byteLength: receivedBytes, mimeType: "video/quicktime" };
      return null;
    });
    await expect(stage()).rejects.toThrow("timeout");
    expect(aborted).toBe("1");
    await expect(stage()).resolves.toMatchObject({ byteLength: file.size });
    expect(chunks).toEqual([524_288, 524_288, 1]);
    adapter.dispose();
  });

  it("does not fall back to a stale active project while a bound project is unresolved", () => {
    fake.activeProjectId = "project-old";
    const state = createProjectState(fake.asClient());
    const nextProject = { rootPath: "/repo-next", displayName: "Repo Next", baseRef: "main" };

    state.bindProject(nextProject);
    expect(state.getProjectId()).toBeNull();

    state.updateCatalog([{ ...fake.projects[0]!, id: "project-next", rootPath: "/repo-next" }]);
    expect(state.getProjectId()).toBe("project-next");

    state.bindProject(null);
    expect(state.getProjectId()).toBe("project-old");
    state.dispose();
  });

  it("keeps the routed host status distinct from ADE Web local status", async () => {
    const adapter = createAdeWebAdapter(fake.asClient());

    const routed = await adapter.ade.sync.getStatus();
    const local = await adapter.ade.sync.getLocalStatus();

    expect(routed.localDevice.deviceId).toBe("env-1");
    expect(local.localDevice).toMatchObject({
      deviceId: "ade-web",
      deviceType: "browser",
    });
    expect(local.localDevice.deviceId).not.toBe(routed.localDevice.deviceId);
    expect(local.currentBrain).toBeNull();
    expect(local.client.state).toBe("disconnected");
    adapter.dispose();
  });

  it("reads account Activity directly and refreshes one rejected browser token", async () => {
    const snapshot = signedInSnapshot();
    let currentSnapshot: BrowserAccountSnapshot = snapshot;
    const getAccessToken = vi.fn(async (options?: { forceRefresh?: boolean }) =>
      options?.forceRefresh ? "fresh-token" : "cached-token");
    const accountClient = {
      getSnapshot: () => currentSnapshot,
      captureSessionLease: () => ({ userId: "account-a", generation: 1 }),
      isSessionLeaseCurrent: () => true,
      getAccessToken,
    } as unknown as BrowserAccountClient;
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: false,
        error: "account token rejected",
      }), { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        contractVersion: 1,
        streamId: "account-stream",
        revision: 4,
        generatedAt: "2026-07-29T12:00:00.000Z",
        items: [],
        tombstones: [],
      }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const adapter = createAdeWebAdapter(fake.asClient(), undefined, accountClient);

    await expect(adapter.ade.attention.getSnapshot(3, "account-stream"))
      .resolves.toMatchObject({
        scope: "account",
        streamId: "account-stream",
        revision: 4,
        availability: { state: "ready" },
      });
    expect(getAccessToken).toHaveBeenNthCalledWith(1, { forceRefresh: false });
    expect(getAccessToken).toHaveBeenNthCalledWith(2, { forceRefresh: true });
    expect(fetchMock.mock.calls.map(([, init]) =>
      (init as RequestInit).headers)).toEqual([
      expect.objectContaining({ authorization: "Bearer cached-token" }),
      expect.objectContaining({ authorization: "Bearer fresh-token" }),
    ]);
    currentSnapshot = { ...snapshot, userId: "account-b" };
    await expect(adapter.ade.attention.acknowledge({
      itemIds: ["stale-account-a-item"],
      seenAt: "2026-07-29T12:01:00.000Z",
    })).rejects.toThrow(/account changed/i);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    adapter.dispose();
  });

  it("chunks a browser Clear all past the relay's 64-id ceiling", async () => {
    // The relay answers 400 for `itemIds.length > 64` before parsing anything
    // else, and this shell used to send the whole list — so a "Clear all" over
    // a large inbox dismissed NOTHING and surfaced a generic invalid-
    // acknowledgment error.
    const itemIds = Array.from({ length: 65 }, (_, index) => `item-${index}`);
    const snapshot = signedInSnapshot();
    const accountClient = {
      getSnapshot: () => snapshot,
      captureSessionLease: () => ({ userId: "account-a", generation: 1 }),
      isSessionLeaseCurrent: () => true,
      getAccessToken: vi.fn(async () => "token"),
    } as unknown as BrowserAccountClient;
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        contractVersion: 1,
        streamId: "account-stream",
        revision: 4,
        generatedAt: "2026-07-29T12:00:00.000Z",
        items: [],
        tombstones: [],
      }), { status: 200 }))
      // First chunk applies cleanly; the one item in the second chunk is
      // refused by its alert fence.
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true, applied: [], stale: [],
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true, applied: [], stale: ["item-64"],
      }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const adapter = createAdeWebAdapter(fake.asClient(), undefined, accountClient);

    await adapter.ade.attention.getSnapshot(0, "account-stream");
    const outcome = await adapter.ade.attention.acknowledge({
      itemIds,
      sourceRevisions: Object.fromEntries(itemIds.map((id, index) => [id, index])),
      alertFingerprints: Object.fromEntries(itemIds.map((id) => [id, `alert-${id}`])),
      expectedAccountOwnerId: "account-a",
      dismissedAt: "2026-07-29T12:01:00.000Z",
    });

    const ackBodies = fetchMock.mock.calls
      .filter(([url]) => String(url).includes("/attention/account/ack"))
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)));
    expect(ackBodies).toHaveLength(2);
    expect(ackBodies[0].itemIds).toHaveLength(64);
    expect(ackBodies[1].itemIds).toEqual(["item-64"]);
    for (const body of ackBodies) {
      // Every per-item map is rebuilt per chunk — a fence naming an id outside
      // the batch is a 400 for that whole call.
      expect(Object.keys(body.alertFingerprints)).toEqual(body.itemIds);
      expect(Object.keys(body.sourceRevisions)).toEqual(body.itemIds);
      // The owner fence rides on every chunk, not just the first.
      expect(body.expectedAccountOwnerId).toBe("account-a");
      expect(body.dismissedAt).toBe("2026-07-29T12:01:00.000Z");
    }
    // Per-item staleness merges across chunks.
    expect(outcome).toEqual({
      acknowledged: itemIds.filter((id) => id !== "item-64"),
      stale: ["item-64"],
    });
    adapter.dispose();
  });

  it("clears a 200-row browser Clear all and aborts at a failing chunk", async () => {
    const itemIds = Array.from({ length: 200 }, (_, index) => `item-${index}`);
    // A distinct account identity per test: the relay push backoff is module
    // state keyed by `userId:generation`, so a shared key would carry this
    // test's deliberate transport failure into the next one.
    const snapshot = signedInSnapshot("account-chunked");
    const accountClient = {
      getSnapshot: () => snapshot,
      captureSessionLease: () => ({ userId: "account-chunked", generation: 1 }),
      isSessionLeaseCurrent: () => true,
      getAccessToken: vi.fn(async () => "token"),
    } as unknown as BrowserAccountClient;
    const okAck = () => new Response(JSON.stringify({
      ok: true, applied: [], stale: [],
    }), { status: 200 });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        contractVersion: 1,
        streamId: "account-stream",
        revision: 4,
        generatedAt: "2026-07-29T12:00:00.000Z",
        items: [],
        tombstones: [],
      }), { status: 200 }))
      // Four chunks: 64 + 64 + 64 + 8, all applying cleanly.
      .mockResolvedValueOnce(okAck())
      .mockResolvedValueOnce(okAck())
      .mockResolvedValueOnce(okAck())
      .mockResolvedValueOnce(okAck())
      // Second run: chunk 1 lands, chunk 2 fails at the transport.
      .mockResolvedValueOnce(okAck())
      .mockRejectedValueOnce(new TypeError("Failed to fetch"));
    vi.stubGlobal("fetch", fetchMock);
    const adapter = createAdeWebAdapter(fake.asClient(), undefined, accountClient);

    await adapter.ade.attention.getSnapshot(0, "account-stream");
    expect(await adapter.ade.attention.acknowledge({
      itemIds,
      expectedAccountOwnerId: "account-chunked",
    })).toEqual({ acknowledged: itemIds, stale: [] });
    const firstRun = fetchMock.mock.calls
      .filter(([url]) => String(url).includes("/attention/account/ack"))
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)));
    expect(firstRun).toHaveLength(4);
    expect(firstRun.flatMap((body) => body.itemIds)).toEqual(itemIds);

    fetchMock.mockClear();
    // Abort policy: chunk 1 committed at the relay, so it must NOT be rolled
    // back — the renderer rolls back exactly what the two failure lists name,
    // and rolling back a committed chunk is what makes cleared rows reappear.
    //
    // And the failed plus unsent chunks are `unreached`, not `stale`: the relay
    // never answered for them, so nothing about them changed underneath the
    // user, and only `unreached` earns the retry copy.
    expect(await adapter.ade.attention.acknowledge({
      itemIds,
      expectedAccountOwnerId: "account-chunked",
    })).toEqual({
      acknowledged: itemIds.slice(0, 64),
      stale: [],
      unreached: itemIds.slice(64),
      unreachedReason: "Failed to fetch",
    });
    // Aborted, not continued: chunks 3 and 4 were never attempted.
    expect(fetchMock.mock.calls
      .filter(([url]) => String(url).includes("/attention/account/ack"))).toHaveLength(2);
    adapter.dispose();
  });

  it("rejects malformed account Activity responses at the relay boundary", async () => {
    const snapshot = signedInSnapshot();
    let currentSnapshot: BrowserAccountSnapshot = snapshot;
    const accountClient = {
      getSnapshot: () => currentSnapshot,
      captureSessionLease: () => ({ userId: "account-a", generation: 1 }),
      isSessionLeaseCurrent: () => true,
      getAccessToken: vi.fn(async () => "account-token"),
    } as unknown as BrowserAccountClient;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      contractVersion: 1,
      streamId: "account-stream",
      revision: 4,
      generatedAt: "2026-07-29T12:00:00.000Z",
      items: [{ id: "missing-required-item-fields" }],
      tombstones: [],
    }), { status: 200 })));
    const adapter = createAdeWebAdapter(fake.asClient(), undefined, accountClient);

    await expect(adapter.ade.attention.getSnapshot()).rejects.toThrow(
      "DAEX Activity returned an incompatible response. Update DAEX and retry.",
    );
    adapter.dispose();
  });

  it("validates account Activity preferences before exposing them to the renderer", async () => {
    const snapshot = signedInSnapshot();
    let currentSnapshot: BrowserAccountSnapshot = snapshot;
    const accountClient = {
      getSnapshot: () => currentSnapshot,
      captureSessionLease: () => ({ userId: "account-a", generation: 1 }),
      isSessionLeaseCurrent: () => true,
      getAccessToken: vi.fn(async () => "account-token"),
    } as unknown as BrowserAccountClient;
    const {
      dockBadgeScope: _legacyDockBadgeScope,
      ...legacyAccount
    } = DEFAULT_ATTENTION_PREFERENCES.account;
    const {
      machines: _legacyMachines,
      ...legacyPreferences
    } = DEFAULT_ATTENTION_PREFERENCES;
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        preferences: DEFAULT_ATTENTION_PREFERENCES,
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        preferences: {
          ...legacyPreferences,
          account: legacyAccount,
        },
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        preferences: {
          ...DEFAULT_ATTENTION_PREFERENCES,
          account: { notificationsEnabled: "yes" },
        },
      }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const adapter = createAdeWebAdapter(fake.asClient(), undefined, accountClient);

    await expect(adapter.ade.attention.getPreferences("account-a"))
      .resolves.toEqual(DEFAULT_ATTENTION_PREFERENCES);
    await expect(adapter.ade.attention.getPreferences("account-a"))
      .resolves.toEqual(DEFAULT_ATTENTION_PREFERENCES);
    await expect(adapter.ade.attention.getPreferences("account-a"))
      .rejects.toThrow(
        "Activity preferences were incompatible. Update DAEX and retry.",
      );
    adapter.dispose();
  });

  it("strips device, machine and project overrides from account preference saves", async () => {
    const snapshot = signedInSnapshot();
    const accountClient = {
      getSnapshot: () => snapshot,
      captureSessionLease: () => ({ userId: "account-a", generation: 1 }),
      isSessionLeaseCurrent: () => true,
      getAccessToken: vi.fn(async () => "account-token"),
    } as unknown as BrowserAccountClient;
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), {
      status: 200,
    }));
    vi.stubGlobal("fetch", fetchMock);
    const adapter = createAdeWebAdapter(fake.asClient(), undefined, accountClient);

    await adapter.ade.attention.putPreferences("account-a", {
      ...DEFAULT_ATTENTION_PREFERENCES,
      devices: { browser: { notificationsEnabled: false } },
      machines: { studio: { notificationsEnabled: false } },
      projects: { project_a: { notificationsEnabled: false } },
      relayFeatures: ["scope-event-policies"],
    });

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({
      account: DEFAULT_ATTENTION_PREFERENCES.account,
      mutedSessionIds: DEFAULT_ATTENTION_PREFERENCES.mutedSessionIds,
    });
    adapter.dispose();
  });

  it("patches one machine's notification mute without rewriting the account document", async () => {
    const snapshot = signedInSnapshot();
    const accountClient = {
      getSnapshot: () => snapshot,
      captureSessionLease: () => ({ userId: "account-a", generation: 1 }),
      isSessionLeaseCurrent: () => true,
      getAccessToken: vi.fn(async () => "account-token"),
    } as unknown as BrowserAccountClient;
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), {
      status: 200,
    }));
    vi.stubGlobal("fetch", fetchMock);
    const adapter = createAdeWebAdapter(fake.asClient(), undefined, accountClient);

    await expect(adapter.ade.attention.putMachinePreferences!(
      "account-a",
      "studio mac/1",
      { notificationsEnabled: false },
    )).resolves.toBeUndefined();

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    // The machine key goes in the path, so it has to survive a space and a slash.
    expect(url).toContain("/attention/account/preferences/machines/studio%20mac%2F1");
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(String(init.body))).toEqual({ notificationsEnabled: false });
    expect(init.headers).toMatchObject({ authorization: "Bearer account-token" });

    // A machine mute written after an account switch would land on the wrong
    // account's preferences entirely.
    await expect(adapter.ade.attention.putMachinePreferences!(
      "account-b",
      "studio",
      { notificationsEnabled: false },
    )).rejects.toThrow(/account changed/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    adapter.dispose();
  });

  it("requires a host update instead of fabricating empty signed-out machine data", async () => {
    const snapshot: BrowserAccountSnapshot = {
      state: "signed_out",
      userId: null,
      email: null,
      name: null,
      imageUrl: null,
      expiresAt: null,
      machines: [],
      relayBaseUrls: [],
      message: null,
    };
    const accountClient = {
      getSnapshot: () => snapshot,
    } as unknown as BrowserAccountClient;
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const adapter = createAdeWebAdapter(fake.asClient(), undefined, accountClient);

    await expect(adapter.ade.attention.getSnapshot()).resolves.toMatchObject({
      scope: "machine",
      availability: {
        state: "incompatible",
        recovery: "update_host",
        hostName: "Host",
      },
      items: [],
    });
    expect(fake.commandCalls).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    adapter.dispose();
  });

  it("rejects malformed signed-out machine Activity from the paired host", async () => {
    const snapshot: BrowserAccountSnapshot = {
      state: "signed_out",
      userId: null,
      email: null,
      name: null,
      imageUrl: null,
      expiresAt: null,
      machines: [],
      relayBaseUrls: [],
      message: null,
    };
    const accountClient = {
      getSnapshot: () => snapshot,
    } as unknown as BrowserAccountClient;
    fake.descriptors = [{
      action: "attention.getMachineSnapshot",
      scope: "runtime",
      policy: { viewerAllowed: true },
    }];
    fake.commandResults.set("attention.getMachineSnapshot", {
      contractVersion: 1,
      revision: 1,
      generatedAt: "2026-07-29T12:00:00.000Z",
      items: [{ id: "missing-required-item-fields" }],
      tombstones: [],
    });
    const adapter = createAdeWebAdapter(fake.asClient(), undefined, accountClient);

    await expect(adapter.ade.attention.getSnapshot()).rejects.toThrow(
      "DAEX Activity returned an incompatible response. Update DAEX and retry.",
    );
    adapter.dispose();
  });

  it("routes commands through sync with project id stamping and descriptor fallbacks", async () => {
    fake.descriptors = descriptors([
      "lanes.list",
      "work.listSessions",
      "prs.list",
      "git.getChanges",
      "chat.getChatEventHistory",
    ]);
    fake.commandResults.set("lanes.list", [{ id: "lane-1" }]);
    const activityStatus = {
      value: "testing",
      source: "agent",
      updatedAt: "2026-09-23T08:00:00.000Z",
    };
    fake.commandResults.set("work.listSessions", [{ id: "session-1", ptyId: "pty-1", activityStatus }]);
    fake.commandResults.set("prs.list", [{ id: "pr-1" }]);
    fake.commandResults.set("git.getChanges", { files: [{ path: "a.ts" }] });
    fake.commandResults.set("chat.getChatEventHistory", {
      sessionId: "chat-1",
      events: [],
      truncated: false,
      sessionFound: true,
    });
    fake.fileResults.set("deletePath", fileBlob(""));

    const adapter = createAdeWebAdapter(fake.asClient());
    adapter.bindProject(project, "project-1");

    await expect(adapter.ade.lanes.list(undefined, TEST_PIN)).resolves.toEqual([{ id: "lane-1" }]);
    await expect(adapter.ade.sessions.list(undefined, TEST_PIN)).resolves.toEqual([{
      id: "session-1",
      ptyId: "pty-1",
      activityStatus,
    }]);
    await expect(adapter.ade.prs.listAll(TEST_PIN)).resolves.toEqual([{ id: "pr-1" }]);
    await expect(adapter.ade.diff.getChanges({ laneId: "lane-1" } as never, TEST_PIN)).resolves.toEqual({
      files: [{ path: "a.ts" }],
    });
    await expect(adapter.ade.agentChat.getEventHistory({ sessionId: "chat-1" }, TEST_PIN)).resolves.toMatchObject({
      sessionId: "chat-1",
      sessionFound: true,
    });
    await adapter.ade.files.delete({ workspaceId: "workspace", path: "old.txt" }, TEST_PIN);
    await expect(adapter.ade.lanes.listDeleteProgress(TEST_PIN)).resolves.toEqual([]);

    expect(fake.commandCalls.map((call) => [call.action, call.opts.projectId])).toEqual([
      ["lanes.list", "project-1"],
      ["work.listSessions", "project-1"],
      ["prs.list", "project-1"],
      ["git.getChanges", "project-1"],
      ["chat.getChatEventHistory", "project-1"],
    ]);
    expect(fake.fileCalls).toEqual([
      {
        action: "deletePath",
        args: { workspaceId: "workspace", path: "old.txt" },
        opts: { projectId: "project-1", timeoutMs: FILE_DELETE_TIMEOUT_MS },
      },
    ]);

    adapter.dispose();
  });

  it("rejects an unavailable auto-handoff rule list instead of presenting an empty rule set", async () => {
    const adapter = createAdeWebAdapter(fake.asClient());
    adapter.bindProject(project, "project-1");

    await expect(adapter.ade.automations.list(TEST_PIN)).rejects.toThrow("automations.list");
    expect(fake.commandCalls.filter((call) => call.action === "automations.list")).toHaveLength(0);

    fake.descriptors = descriptors(["automations.list"]);
    fake.commandErrors.set(
      "automations.list",
      Object.assign(new Error("host unavailable"), { code: "host_unavailable" }),
    );
    await expect(adapter.ade.automations.list(TEST_PIN)).rejects.toThrow("host unavailable");
    expect(fake.commandCalls.filter((call) => call.action === "automations.list")).toHaveLength(1);

    adapter.dispose();
  });

  it("rejects a sync-status batch pinned to a machine this adapter cannot route", async () => {
    fake.descriptors = descriptors(["git.getSyncStatuses"]);
    const adapter = createAdeWebAdapter(fake.asClient());
    adapter.bindProject(project, "project-1");

    await expect(
      adapter.ade.git.getSyncStatuses(
        { laneIds: ["lane-1"] },
        { kind: "remote", key: "remote:env-2:project-2", targetId: "env-2", projectId: "project-2", runtimeName: "env-2", rootPath: "/repo", displayName: "env-2" } as never,
      ),
    ).rejects.toThrow(/git\.getSyncStatuses/);
    expect(fake.commandCalls).toEqual([]);

    adapter.dispose();
  });

  it("replays reconnect snapshots without duplicating already-delivered chat events", async () => {
    fake.descriptors = descriptors(["chat.getChatEventHistory", "chat.getSummary"]);
    fake.commandResults.set("chat.getSummary", { sessionId: "chat-metadata-only" });
    const adapter = createAdeWebAdapter(fake.asClient()); adapter.bindProject(project, "project-1");
    await adapter.ade.agentChat.getSummary({ sessionId: "chat-metadata-only" }, TEST_PIN);
    expect(fake.chatSubscribeCalls).toEqual([]);
    for (const sessionId of ["chat-restarted", "chat-unrelated"]) {
      fake.commandResults.set("chat.getChatEventHistory", { sessionId, events: [], truncated: false, sessionFound: true });
      await adapter.ade.agentChat.getEventHistory({ sessionId }, TEST_PIN);
    }
    const received: SyncChatEventPayload[] = [];
    adapter.ade.agentChat.onEvent((event) => received.push(event as SyncChatEventPayload), TEST_PIN);
    const first = transcriptChatEvent("chat-restarted", 1, "snapshot-source");
    const unrelated = chatEvent("chat-unrelated", 1, "old-unrelated");
    const after = chatEvent("chat-restarted", 1, "live-after-restart");
    fake.emitChatSnapshot("chat-restarted", { sessionId: "chat-restarted", capturedAt: "2026-07-20T00:00:00.000Z", truncated: false, resumed: false, events: [first, { ...first }] });
    fake.emitChat(chatEvent("chat-restarted", 1, "live-before-restart"));
    fake.emitChat(unrelated); fake.emitChat(after); fake.emitChat({ ...after });
    fake.emitChatSnapshot("chat-restarted", { sessionId: "chat-restarted", capturedAt: "2026-07-20T00:00:01.000Z", truncated: false, resumed: false, events: [after, transcriptChatEvent("chat-restarted", 1, "snapshot-after-restart")] });
    fake.emitChat({ ...unrelated });
    expect(received.map((p) => [p.sessionId, (p.event as { marker?: string }).marker])).toEqual([
      ["chat-restarted", "snapshot-source"], ["chat-restarted", "live-before-restart"], ["chat-unrelated", "old-unrelated"],
      ["chat-restarted", "live-after-restart"], ["chat-restarted", "snapshot-after-restart"],
    ]);
    adapter.dispose();
  });

  it("follows an opened chat before its history read, reconciles comments and races, and never leaks held snapshots across boundaries", async () => {
    fake.descriptors = descriptors(["chat.getSummary", "chat.openBundle", "chat.getChatEventHistory", "chat.listThreadComments", "personalChats.getEventHistory"]);
    fake.commandResults.set("chat.getSummary", { sessionId: "chat-1" });
    let release!: (value: unknown) => void;
    const defer = (action = "chat.openBundle") => { fake.commandResults.set(action, new Promise((resolve) => { release = resolve; })); };
    const adapter = createAdeWebAdapter(fake.asClient()); adapter.bindProject(project, "project-1");
    const small = { maxBytes: 128 * 1024, firstMaxBytes: 16 * 1024 }, full = { maxBytes: 128 * 1024, fromStart: true };
    const received: SyncChatEventPayload[] = []; adapter.ade.agentChat.onEvent((event) => received.push(event as SyncChatEventPayload), TEST_PIN);
    const row = (sessionId: string, sequence: number) => ({ sessionId, sequence, timestamp: "2026-01-01T00:00:00.000Z", event: { type: "text" as const, text: `r${sequence}` } });
    const snap = (sessionId: string, events: SyncChatEventPayload[], extra: Partial<SyncChatSubscribeSnapshotPayload> = {}) => fake.emitChatSnapshot(sessionId, { sessionId, capturedAt: "2026-01-01T00:00:01.000Z", truncated: false, resumed: false, events, ...extra });
    const hist = (sessionId: string, seqs: number[], extra: Record<string, unknown> = {}) => ({ sessionId, events: seqs.map((s) => row(sessionId, s)), truncated: false, ...extra });
    const open = (args: Record<string, unknown>, pin: Parameters<NonNullable<typeof adapter.ade.agentChat.openBundle>>[1] = TEST_PIN) => adapter.ade.agentChat.openBundle!(args as never, pin);
    const c1 = { id: "tc-1", body: "one" } as never, c2 = { id: "tc-2", body: "two" } as never;
    const seqTypes = (items = received) => items.map((p) => [p.sequence, p.event.type]);
    // 1) Identical held comments suppressed; newer events emitted; reconnect converges; summary skips subscribe.
    defer(); const opened = open({ sessionId: "chat-1" }); expect(fake.chatSubscribeCalls).toEqual([{ sessionId: "chat-1", opts: small }]);
    snap("chat-1", [row("chat-1", 10), row("chat-1", 11)], { threadComments: [] }); expect(received).toEqual([]);
    release({ history: hist("chat-1", [10]), threadComments: [] }); await opened; expect(seqTypes()).toEqual([[11, "text"]]);
    snap("chat-1", [row("chat-1", 12)], { threadComments: [c1] }); expect(seqTypes(received.slice(1))).toEqual([[12, "text"], [undefined, "session_meta_updated"]]);
    await adapter.ade.agentChat.getSummary({ sessionId: "chat-1" }, TEST_PIN); expect(fake.chatSubscribeCalls).toHaveLength(1);
    // 2) Failed/sequential reads escalate; gap-filling works in either order.
    fake.commandErrors.set("chat.getChatEventHistory", new Error("read failed"));
    for (const sid of ["chat-2", "chat-1", "chat-1"]) await adapter.ade.agentChat.getEventHistory({ sessionId: sid }, TEST_PIN).catch(() => {});
    expect(fake.chatSubscribeCalls.slice(1)).toEqual([{ sessionId: "chat-2", opts: small }, { sessionId: "chat-2", opts: full }, { sessionId: "chat-1", opts: full }]);
    fake.commandErrors.clear();
    for (const [sid, snapFirst] of [["chat-3", true], ["chat-4", false]] as const) {
      fake.chatSubscribeCalls.length = 0; defer(); const p = open({ sessionId: sid }); if (snapFirst) snap(sid, [row(sid, 14)], { truncated: true });
      release({ history: hist(sid, [10]) }); await p; if (!snapFirst) snap(sid, [row(sid, 14)], { truncated: true });
      expect(fake.chatSubscribeCalls).toEqual([{ sessionId: sid, opts: small }, { sessionId: sid, opts: full }]);
    }
    // 3) Differing comments (add/delete/identical) & in-flight reversed reconciliation via chat.listThreadComments.
    for (const [sid, bundleC, snapC, expectEmit] of [["c-add", [], [c1], [c1]], ["c-del", [c1], [], []], ["c-same", [c1], [c1], null]] as const) {
      received.length = 0; fake.commandResults.set("chat.openBundle", { history: hist(sid, [1]), threadComments: bundleC });
      await open({ sessionId: sid }); snap(sid, [row(sid, 1)], { threadComments: snapC as never });
      expect(received.map((p) => (p.event as { threadComments?: unknown }).threadComments)).toEqual(expectEmit ? [expectEmit] : []);
    }
    for (const [sid, auth, snapC, bundleC, expected] of [["c-rev", [c1], [], [c1], []], ["c-rev2", [c1, c2], [c2], [c1], [[c1, c2]]]] as const) {
      received.length = 0; fake.commandResults.set("chat.listThreadComments", auth); defer(); const p = open({ sessionId: sid });
      snap(sid, [row(sid, 1)], { threadComments: snapC as never }); release({ history: hist(sid, [1]), threadComments: bundleC }); await p; await Promise.resolve();
      expect(received.map((e) => (e.event as { threadComments?: unknown }).threadComments)).toEqual(expected);
    }
    // 4) Empty first snapshot + reconnect; live flushes held snapshot first; overlapping Math.min (incl. empty/unnumbered pane both orders + truncated gap) + any failure escalates; leading approval gap; unavailable flush+escalate.
    received.length = 0; defer(); const emp = open({ sessionId: "c-empty" }); snap("c-empty", []); release({ history: hist("c-empty", [5]), threadComments: [] }); await emp;
    snap("c-empty", [row("c-empty", 5), row("c-empty", 6)], { threadComments: [c1] }); expect(seqTypes()).toEqual([[5, "text"], [6, "text"], [undefined, "session_meta_updated"]]);
    received.length = 0; defer(); const pLive = open({ sessionId: "c-live" }); snap("c-live", [row("c-live", 10)]); fake.emitChat(row("c-live", 11)); release({ history: hist("c-live", [9]), threadComments: [] }); await pLive; expect(received.map((p) => p.sequence)).toEqual([10, 11]);
    for (const [sid, pEnd, paneEvs, snapEvs, trunc, paneFirst, expSeqs, expFull] of [
      ["c-min", [110], [row("c-min", 100)], [row("c-min", 105)], false, false, [105], false],
      ["c-min-e1", [5], [], [row("c-min-e1", 1), row("c-min-e1", 5)], false, false, [1, 5], false],
      ["c-min-e2", [5], [], [row("c-min-e2", 1), row("c-min-e2", 5)], false, true, [1, 5], false],
      ["c-min-t", [5], [{ sessionId: "c-min-t", timestamp: "2026-01-01T00:00:00.000Z", event: { type: "approval_request", requestId: "a0", tool: "Bash", input: {} } } as never], [row("c-min-t", 4)], true, false, [4], true],
    ] as const) {
      received.length = 0; fake.chatSubscribeCalls.length = 0; let relA!: (v: unknown) => void, relB!: (v: unknown) => void;
      fake.commandResults.set("chat.openBundle", new Promise((r) => { relA = r; })); fake.commandResults.set("chat.getChatEventHistory", new Promise((r) => { relB = r; }));
      const pPrefetch = open({ sessionId: sid }), pPane = adapter.ade.agentChat.getEventHistory({ sessionId: sid }, TEST_PIN); snap(sid, [...snapEvs], { truncated: trunc, threadComments: [] });
      if (paneFirst) { relB({ ...hist(sid, []), events: [...paneEvs] }); relA({ history: hist(sid, [...pEnd]), threadComments: [] }); } else { relA({ history: hist(sid, [...pEnd]), threadComments: [] }); relB({ ...hist(sid, []), events: [...paneEvs] }); }
      await Promise.all([pPrefetch, pPane]); expect(received.map((p) => p.sequence)).toEqual([...expSeqs]);
      expect(fake.chatSubscribeCalls).toEqual(expFull ? [{ sessionId: sid, opts: small }, { sessionId: sid, opts: full }] : [{ sessionId: sid, opts: small }]);
    }
    received.length = 0; fake.chatSubscribeCalls.length = 0; let rejFail!: (e: Error) => void; defer(); const pOk = open({ sessionId: "c-conc" });
    fake.commandResults.set("chat.getChatEventHistory", new Promise((_, reject) => { rejFail = reject; })); const pFail = adapter.ade.agentChat.getEventHistory({ sessionId: "c-conc" }, TEST_PIN).catch(() => {});
    snap("c-conc", [row("c-conc", 10), row("c-conc", 11)], { threadComments: [] }); rejFail(new Error("transient")); await pFail; release({ history: hist("c-conc", [10]), threadComments: [] }); await pOk; expect(fake.chatSubscribeCalls).toEqual([{ sessionId: "c-conc", opts: small }, { sessionId: "c-conc", opts: full }]);
    fake.chatSubscribeCalls.length = 0; defer(); const pApp = open({ sessionId: "c-app" }); snap("c-app", [{ sessionId: "c-app", sequence: 2, timestamp: "2026-01-01T00:00:00.000Z", event: { type: "approval_request", requestId: "a1", tool: "Bash", input: {} } } as never, row("c-app", 15)], { truncated: true });
    release({ history: hist("c-app", [10]), threadComments: [] }); await pApp; expect(fake.chatSubscribeCalls).toEqual([{ sessionId: "c-app", opts: small }, { sessionId: "c-app", opts: full }]);
    received.length = 0; fake.chatSubscribeCalls.length = 0; defer(); const pUnavail = open({ sessionId: "c-unavail" }); snap("c-unavail", [row("c-unavail", 2)], { threadComments: [c1] });
    release({ history: hist("c-unavail", [], { unavailable: true }) }); await pUnavail; expect(seqTypes()).toEqual([[2, "text"], [undefined, "session_meta_updated"]]); expect(fake.chatSubscribeCalls).toEqual([{ sessionId: "c-unavail", opts: small }, { sessionId: "c-unavail", opts: full }]);
    // 5) Delta 4 KiB cap, personal 128 KiB ceiling, and replaceProject / dispose boundary aborts.
    fake.chatSubscribeCalls.length = 0; fake.commandResults.set("chat.openBundle", { history: hist("chat-delta", []), threadComments: [] }); await open({ sessionId: "chat-delta", afterOffset: 4096 });
    expect(fake.chatSubscribeCalls).toEqual([{ sessionId: "chat-delta", opts: { maxBytes: 128 * 1024, firstMaxBytes: 4 * 1024 } }]);
    fake.commandCalls.length = 0; fake.commandResults.set("personalChats.getEventHistory", hist("p-1", [], { sessionFound: true })); await adapter.ade.personalChats.call({ action: "getEventHistory", args: { sessionId: "p-1", maxBytes: 256 * 1024, maxEvents: 1000 } });
    expect(fake.commandCalls[0]).toMatchObject({ action: "personalChats.getEventHistory", args: { sessionId: "p-1", maxBytes: 128 * 1024, maxEvents: 512 } });
    for (const trigger of ["replaceProject", "dispose"] as const) {
      received.length = 0; fake.chatSubscribeCalls.length = 0; defer(); const pin = trigger === "dispose" ? { ...TEST_PIN, key: "remote:env-1:project-2", projectId: "project-2" } : TEST_PIN;
      const staleOpen = open({ sessionId: `c-${trigger}` }, pin); snap(`c-${trigger}`, [row(`c-${trigger}`, 99)], { threadComments: [c1] });
      if (trigger === "replaceProject") adapter.replaceProject({ ...project, rootPath: "/repo-2", displayName: "Repo 2" }, "project-2"); else adapter.dispose();
      release({ history: hist(`c-${trigger}`, [], { unavailable: true }) }); await staleOpen; expect(received).toEqual([]);
      expect(fake.chatSubscribeCalls).toEqual([{ sessionId: `c-${trigger}`, opts: trigger === "dispose" ? { ...small, projectId: "project-2" } : small }]);
    }
  });

  it("rejects disconnected chat mutations instead of fabricating success", async () => {
    fake.descriptors = descriptors(["chat.send"]);
    fake.commandErrors.set(
      "chat.send",
      Object.assign(new Error("connection lost"), { code: "connection_lost_outcome_unknown" }),
    );
    const adapter = createAdeWebAdapter(fake.asClient());
    adapter.bindProject(project, "project-1");

    await expect(adapter.ade.agentChat.send({
      sessionId: "chat-1",
      text: "keep this draft",
    }, TEST_PIN)).rejects.toMatchObject({ code: "connection_lost_outcome_unknown" });
    expect(fake.commandCalls.map((call) => call.action)).toEqual(["chat.send"]);
    expect(fake.chatSubscribeCalls).toEqual([]);

    adapter.dispose();
  });

  it("returns queue-aware interrupt results and restores cancelled queue entries", async () => {
    fake.descriptors = descriptors([
      "chat.interrupt",
      "chat.restoreCancelledQueue",
    ]);
    fake.commandResults.set("chat.interrupt", {
      mode: "stop_and_clear",
      cancelledQueuedCount: 2,
      recoveryId: "recovery-1",
      recoveryExpiresAt: "2026-07-27T12:00:08.000Z",
    });
    fake.commandResults.set("chat.restoreCancelledQueue", {
      restored: true,
      restoredCount: 2,
    });
    const adapter = createAdeWebAdapter(fake.asClient());
    adapter.bindProject(project, "project-1");

    await expect(adapter.ade.agentChat.interrupt({
      sessionId: "chat-1",
      mode: "stop_and_clear",
    }, TEST_PIN)).resolves.toEqual({
      mode: "stop_and_clear",
      cancelledQueuedCount: 2,
      recoveryId: "recovery-1",
      recoveryExpiresAt: "2026-07-27T12:00:08.000Z",
    });
    await expect(adapter.ade.agentChat.restoreCancelledQueue({
      sessionId: "chat-1",
      recoveryId: "recovery-1",
    }, TEST_PIN)).resolves.toEqual({
      restored: true,
      restoredCount: 2,
    });
    expect(fake.commandCalls.map(({ action, args }) => ({ action, args }))).toEqual([
      {
        action: "chat.interrupt",
        args: { sessionId: "chat-1", mode: "stop_and_clear" },
      },
      {
        action: "chat.restoreCancelledQueue",
        args: { sessionId: "chat-1", recoveryId: "recovery-1" },
      },
    ]);

    adapter.dispose();
  });

  it("routes new-lane launches through the chat launch actions and rejects on an older host", async () => {
    fake.descriptors = descriptors(["chat.startLaunch", "chat.listLaunches", "chat.cancelLaunch", "chat.queueLaunchMessage"]);
    const launch = { launchId: "launch-1", phase: "running" };
    fake.commandResults.set("chat.startLaunch", launch);
    fake.commandResults.set("chat.listLaunches", [launch]);
    fake.commandResults.set("chat.cancelLaunch", { ...launch, phase: "cancelled" });
    fake.commandResults.set("chat.queueLaunchMessage", launch);

    const adapter = createAdeWebAdapter(fake.asClient());
    adapter.bindProject(project, "project-1");

    await expect(adapter.ade.chatLaunch.start({ kind: "chat", mode: "foreground", launchId: "launch-1", prompt: "Fix it" }, TEST_PIN))
      .resolves.toEqual(launch);
    await expect(adapter.ade.chatLaunch.list(TEST_PIN)).resolves.toEqual([launch]);
    await expect(adapter.ade.chatLaunch.queueMessage({ launchId: "launch-1", text: "Also this" }, TEST_PIN)).resolves.toEqual(launch);
    await expect(adapter.ade.chatLaunch.cancel({ launchId: "launch-1" }, TEST_PIN)).resolves.toMatchObject({ phase: "cancelled" });
    expect(fake.commandCalls.map((call) => call.action)).toEqual([
      "chat.startLaunch",
      "chat.listLaunches",
      "chat.queueLaunchMessage",
      "chat.cancelLaunch",
    ]);
    // A host without the action rejects the write instead of faking a launch.
    await expect(adapter.ade.chatLaunch.retry({ launchId: "launch-1" }, TEST_PIN)).rejects.toThrow(/chat\.retryLaunch/);
    adapter.dispose();
  });

  it("accepts a restarted personal-chat seq without duplicating a non-resumed snapshot replay", async () => {
    fake.descriptors = [
      { action: "personalChats.list", scope: "runtime", policy: { viewerAllowed: true } },
      { action: "personalChats.getSummary", scope: "runtime", policy: { viewerAllowed: true } },
      { action: "personalChats.approve", scope: "runtime", policy: { viewerAllowed: true } },
    ];
    fake.commandResults.set("personalChats.list", [
      { sessionId: "personal-restarted", status: "idle" },
      { sessionId: "personal-unrelated", status: "ended" },
    ]);
    const adapter = createAdeWebAdapter(fake.asClient());
    await adapter.ade.personalChats.call({ action: "list", args: {} });
    // Even on legacy hosts without personalChats.streamEvents, list() must not subscribe to idle/ended chats.
    expect(fake.chatSubscribeCalls).toHaveLength(0);

    fake.commandResults.set("personalChats.getSummary", { sessionId: "personal-restarted" });
    await adapter.ade.personalChats.call({ action: "getSummary", args: { sessionId: "personal-restarted" } });
    fake.commandResults.set("personalChats.approve", { ok: true });
    await adapter.ade.personalChats.call({ action: "approve", args: { sessionId: "personal-unrelated", requestId: "req-1", decision: "allow" } as never });
    expect(fake.chatSubscribeCalls).toEqual([
      { sessionId: "personal-restarted", opts: { chatScope: "personal", maxBytes: 4 * 1024 * 1024 } },
      { sessionId: "personal-unrelated", opts: { chatScope: "personal", maxBytes: 4 * 1024 * 1024 } },
    ]);

    const initialSnapshotEvent = transcriptChatEvent("personal-restarted", 1, "snapshot-source");
    fake.emitChatSnapshot("personal-restarted", {
      sessionId: "personal-restarted",
      capturedAt: "2026-07-20T00:00:00.000Z",
      truncated: false,
      resumed: false,
      events: [initialSnapshotEvent, { ...initialSnapshotEvent }],
    });
    fake.emitChat(chatEvent("personal-restarted", 1, "live-before-restart"));
    const unrelatedEvent = chatEvent("personal-unrelated", 1, "old-unrelated");
    fake.emitChat(unrelatedEvent);
    await expect(adapter.ade.personalChats.streamEvents({ cursor: 0 })).resolves.toMatchObject({
      nextCursor: 3,
      events: [
        { payload: { sessionId: "personal-restarted", event: { marker: "snapshot-source" } } },
        { payload: { sessionId: "personal-restarted", event: { marker: "live-before-restart" } } },
        { payload: { sessionId: "personal-unrelated", event: { marker: "old-unrelated" } } },
      ],
    });

    const liveAfterRestart = chatEvent("personal-restarted", 1, "live-after-restart");
    fake.emitChat(liveAfterRestart);
    fake.emitChat({ ...liveAfterRestart });
    fake.emitChatSnapshot("personal-restarted", {
      sessionId: "personal-restarted",
      capturedAt: "2026-07-20T00:00:01.000Z",
      truncated: false,
      resumed: false,
      events: [liveAfterRestart, transcriptChatEvent("personal-restarted", 1, "snapshot-after-restart")],
    });
    fake.emitChat({ ...unrelatedEvent });

    await expect(adapter.ade.personalChats.streamEvents({ cursor: 3 })).resolves.toMatchObject({
      nextCursor: 5,
      hasMore: false,
      events: [
        {
          payload: {
            sessionId: "personal-restarted",
            event: { marker: "live-after-restart" },
          },
        },
        {
          payload: {
            sessionId: "personal-restarted",
            event: { marker: "snapshot-after-restart" },
          },
        },
      ],
    });
    // On legacy hosts, list() subscribes ONLY to live/running chats (bounded to 8) without evicting open chats.
    fake.chatSubscribeCalls = [];
    fake.commandResults.set("personalChats.list", [
      { sessionId: "personal-idle-1", status: "idle" },
      { sessionId: "personal-active-1", status: "active" },
      { sessionId: "personal-waiting-1", status: "idle", awaitingInput: true },
      { sessionId: "personal-archived-active", status: "active", archivedAt: "2026-07-20T00:00:00.000Z" },
    ]);
    await adapter.ade.personalChats.call({ action: "list", args: {} });
    expect(fake.chatSubscribeCalls.map((call) => call.sessionId)).toEqual([
      "personal-active-1",
      "personal-waiting-1",
    ]);
    adapter.dispose();

    // Pre-hello_ok calls (empty descriptors) defer legacy subscription until hello_ok arrives and streamEvents drains.
    fake.chatSubscribeCalls = [];
    fake.descriptors = [];
    const preHello = createAdeWebAdapter(fake.asClient());
    await preHello.ade.personalChats.call({ action: "getSummary", args: { sessionId: "personal-restarted" } });
    expect(fake.chatSubscribeCalls).toHaveLength(0);
    fake.descriptors = [
      { action: "personalChats.list", scope: "runtime", policy: { viewerAllowed: true } },
      { action: "personalChats.getSummary", scope: "runtime", policy: { viewerAllowed: true } },
    ];
    await preHello.ade.personalChats.streamEvents({ cursor: 0 });
    expect(fake.chatSubscribeCalls.map((call) => call.sessionId)).toEqual(["personal-restarted"]);
    preHello.dispose();

    // Modern hosts advertising personalChats.streamEvents never open client-side chat_subscribe streams (even for active chats).
    fake.chatSubscribeCalls = [];
    fake.descriptors = [
      { action: "personalChats.list", scope: "runtime", policy: { viewerAllowed: true } },
      { action: "personalChats.getSummary", scope: "runtime", policy: { viewerAllowed: true } },
      { action: "personalChats.streamEvents", scope: "runtime", policy: { viewerAllowed: true } },
    ];
    const modern = createAdeWebAdapter(fake.asClient());
    await modern.ade.personalChats.call({ action: "list", args: {} });
    await modern.ade.personalChats.call({ action: "getSummary", args: { sessionId: "personal-restarted" } });
    expect(fake.chatSubscribeCalls).toHaveLength(0);
    modern.dispose();
  });

  it("fingerprints chat events key-order-independently and gates background prs/github invalidation RPCs", async () => {
    const a = chatEventDedupKey({
      sessionId: "s-1",
      seq: 1,
      timestamp: "2026-07-20T00:00:00.000Z",
      event: { b: 2, a: "1", nested: { y: true, x: [1, null, { d: 4, c: 3 }] } } as never,
      provenance: { messageId: "m-1", providerOrigin: "codex" },
    });
    const b = chatEventDedupKey({
      sessionId: "s-1",
      seq: 1,
      timestamp: "2026-07-20T00:00:00.000Z",
      event: { nested: { x: [1, null, { c: 3, d: 4 }], y: true }, a: "1", b: 2 } as never,
      provenance: { providerOrigin: "codex", messageId: "m-1" },
    });
    const distinct = chatEventDedupKey({
      sessionId: "s-1",
      seq: 1,
      timestamp: "2026-07-20T00:00:00.000Z",
      event: { b: 2, a: 1, nested: { y: true, x: [1, null, { d: 4, c: 3 }] } } as never,
      provenance: { messageId: "m-1", providerOrigin: "codex" },
    });
    expect(a).toBe(b);
    expect(a).not.toBe(distinct);

    vi.useFakeTimers();
    try {
      fake.descriptors = descriptors(["prs.list", "github.getStatus"]);
      fake.commandResults.set("prs.list", []);
      fake.commandResults.set("github.getStatus", { connected: true });
      const active = createAdeWebAdapter(fake.asClient());
      const background = createAdeWebAdapter(fake.asClient());
      active.bindProject(project, "project-1");
      background.bindProject(project, "project-1");
      const activePrEvents: unknown[] = [];
      active.ade.prs.onEvent((event) => activePrEvents.push(event), TEST_PIN);

      fake.readiness = "disconnected";
      fake.emitStatus();
      fake.readiness = "ready";
      fake.emitStatus();
      fake.emitTables(["lanes", "sessions", "agent_chats", "pull_requests", "files", "github", "rebase"]);
      await vi.advanceTimersByTimeAsync(300);

      // Reconnect emits one PR refresh for the active listener, zero for the background adapter, and zero github.getStatus RPCs with no listener.
      expect(fake.commandCalls.filter((call) => call.action === "prs.list")).toHaveLength(1);
      expect(fake.commandCalls.filter((call) => call.action === "github.getStatus")).toHaveLength(0);
      expect(activePrEvents).toHaveLength(1);
      active.dispose();
      background.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  describe("Report issue", () => {
    const CRASH = {
      surface: "page_crash",
      headline: "Couldn't open /Users/arul/Projects/photon for arul@example.com",
      technicalDetail: "'text/html' is not a valid JavaScript MIME type.",
      sentryEventId: "crash-event",
    };

    /** The web client's Sentry SDK: it answers each send later, through `afterSendEvent`. */
    function webSentry(answer: { statusCode?: number }) {
      const hooks = new Set<(event: { event_id?: string }, response: { statusCode?: number }) => void>();
      const feedback: Array<{ message: string; associatedEventId?: string; tags?: Record<string, string> }> = [];
      const api: SentryApi = {
        withScope: (callback) => callback({ setTag() {}, setExtras() {}, setFingerprint() {}, setLevel() {}, setUser() {} }),
        captureException: () => "newest-event",
        addBreadcrumb: () => undefined,
        lastEventId: () => "newest-event",
        captureFeedback: (params) => {
          feedback.push(params);
          const id = `feedback-${feedback.length}`;
          void Promise.resolve().then(() => {
            // Another event's answer first: only the note's own answer counts.
            for (const hook of [...hooks]) hook({ event_id: "newest-event" }, { statusCode: 200 });
            for (const hook of [...hooks]) hook({ event_id: id }, answer);
          });
          return id;
        },
        getClient: () => ({
          on: (_hook, callback) => {
            hooks.add(callback);
            return () => hooks.delete(callback);
          },
        }),
        logger: { warn() {}, error() {} },
      };
      connectSentry(api);
      return { feedback, hooks };
    }

    function stubBrowser() {
      const stored = new Map<string, string>();
      vi.stubGlobal("window", {
        localStorage: {
          getItem: (key: string) => stored.get(key) ?? null,
          setItem: (key: string, value: string) => stored.set(key, value),
        },
        location: { pathname: "/work" },
      });
      vi.stubGlobal("navigator", {
        userAgent: "Safari",
        clipboard: { writeText: vi.fn(async () => undefined) },
      });
      fake.descriptors = ["analytics.capture"].map((action) => ({
        action,
        scope: "runtime" as const,
        policy: { viewerAllowed: true },
      }));
      fake.commandResults.set("analytics.capture", { accepted: true, reason: "accepted" });
    }

    function recordedOutcome(outcome: string) {
      return expect.objectContaining({
        action: "analytics.capture",
        args: expect.objectContaining({
          event: "ade_feature_used",
          surface: "web",
          properties: { feature: "issue_report", action: "issue_report", outcome },
        }),
      });
    }

    function diagnosticsOf(adapter: ReturnType<typeof createAdeWebAdapter>) {
      const diagnostics = adapter.ade.diagnostics;
      if (!diagnostics) throw new Error("the web client has no diagnostics namespace");
      return diagnostics;
    }

    afterEach(() => connectSentry(null as never));

    it.each([
      ["Sentry stored the note", { statusCode: 200 }, true],
      ["the transport failed (an ad blocker, no network)", {}, false],
      ["Sentry refused the note", { statusCode: 429 }, false],
    ])("gives a reference only once %s", async (_case, answer, delivered) => {
      stubBrowser();
      const sentry = webSentry(answer);
      const adapter = createAdeWebAdapter(fake.asClient());

      const diagnostics = diagnosticsOf(adapter);
      const prepared = await diagnostics.prepareReport?.(CRASH);
      if (!prepared?.ok) throw new Error("prepareReport failed while Sentry runs");
      const sendReport = diagnostics.sendReport;
      if (!sendReport) throw new Error("sendReport is missing while Sentry runs");
      const result = await sendReport(prepared.id);

      expect(result.ok).toBe(delivered);
      // The note opens beside the crash the screen showed, not the newest event.
      expect(sentry.feedback[0]?.associatedEventId).toBe("crash-event");
      if (result.ok) {
        // The reference is what support searches for, so it is the one Sentry holds.
        expect(result.reference).toMatch(/^[0-9a-f]{8}$/);
        expect(sentry.feedback[0]?.tags?.["report.reference"]).toBe(result.reference);
      }
      expect(sentry.hooks.size).toBe(0);
      await vi.waitFor(() => expect(fake.commandCalls).toContainEqual(recordedOutcome(delivered ? "success" : "failed")));
    });

    it("removes a secret that a length limit cuts in half, in the report and in the note", async () => {
      stubBrowser();
      const sentry = webSentry({ statusCode: 200 });
      const diagnostics = diagnosticsOf(createAdeWebAdapter(fake.asClient()));
      // Each limit falls right after `hunter2`, before the `@` the pattern needs.
      const cutAt = (limit: number) => `${"x".repeat(limit - 20)} https://ade:hunter2secret@host.example/x`;

      const prepared = await diagnostics.prepareReport?.({ surface: "page_crash", headline: cutAt(300), technicalDetail: cutAt(1_200) });
      if (!prepared?.ok) throw new Error("prepareReport failed while Sentry runs");
      await diagnostics.sendReport?.(prepared.id, { userMessage: cutAt(prepared.noteMaxChars) });

      const message = sentry.feedback[0]?.message ?? "";
      expect(message).toContain(prepared.report);
      expect(message.startsWith("xxx")).toBe(true);
      expect(message).not.toContain("hunter2");
      expect(message.length).toBeLessThanOrEqual(2_000);
    });

    it("sends nothing while the report is only prepared, and a discarded report cannot be sent", async () => {
      stubBrowser();
      const sentry = webSentry({ statusCode: 200 });
      const diagnostics = diagnosticsOf(createAdeWebAdapter(fake.asClient()));

      const prepared = await diagnostics.prepareReport?.(CRASH);
      if (!prepared?.ok) throw new Error("prepareReport failed while Sentry runs");
      expect(sentry.feedback).toHaveLength(0);

      await diagnostics.discardReport?.(prepared.id);
      await expect(diagnostics.sendReport?.(prepared.id)).resolves.toEqual({ ok: false, reason: "expired" });
      expect(sentry.feedback).toHaveLength(0);
    });
  });

  it("captures web analytics at runtime scope by default with a durable browser-local opt-out", async () => {
    const stored = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => stored.set(key, value),
      },
    });
    fake.descriptors = ["analytics.capture", "analytics.getStatus", "analytics.setClientEnabled"].map((action) => ({
      action,
      scope: "runtime" as const,
      policy: { viewerAllowed: true },
    }));
    fake.commandResults.set("analytics.capture", { accepted: true, reason: "accepted" });
    const hostStatus = {
      configured: true,
      enabled: true,
      effective: true,
      host: "https://us.i.posthog.com",
      dailyBudget: 200,
      acceptedToday: 4,
      droppedToday: 1,
      day: "2026-07-13",
    };
    fake.commandResults.set("analytics.getStatus", hostStatus);
    fake.commandResults.set("analytics.setClientEnabled", hostStatus);
    const adapter = createAdeWebAdapter(fake.asClient());

    await expect(adapter.ade.analytics.getStatus()).resolves.toMatchObject({
      configured: true,
      enabled: true,
      effective: true,
    });
    await expect(adapter.ade.analytics.capture({
      event: "ade_screen_viewed",
      properties: { screen: "work" },
    })).resolves.toEqual({ accepted: true, reason: "accepted" });
    expect(fake.commandCalls).toContainEqual({
      action: "analytics.setClientEnabled",
      args: { enabled: true },
      opts: { projectId: null, timeoutMs: 5_000 },
    });
    expect(fake.commandCalls).toContainEqual({
      action: "analytics.getStatus",
      args: {},
      opts: { projectId: null, timeoutMs: undefined },
    });
    expect(fake.commandCalls).toContainEqual({
      action: "analytics.capture",
      args: {
        event: "ade_screen_viewed",
        properties: { screen: "work" },
        surface: "web",
      },
      opts: { projectId: null, timeoutMs: undefined },
    });

    await expect(adapter.ade.analytics.setEnabled(false)).resolves.toMatchObject({
      enabled: false,
      effective: false,
    });
    await expect(adapter.ade.analytics.capture({
      event: "ade_screen_viewed",
      properties: { screen: "files" },
    })).resolves.toEqual({ accepted: false, reason: "disabled" });
    expect(fake.commandCalls).toContainEqual({
      action: "analytics.setClientEnabled",
      args: { enabled: false },
      opts: { projectId: null, timeoutMs: 5_000 },
    });
    expect(fake.commandCalls.filter((call) => call.action === "analytics.capture")).toHaveLength(1);
    adapter.dispose();

    const reloadedAdapter = createAdeWebAdapter(fake.asClient());
    await expect(reloadedAdapter.ade.analytics.getStatus()).resolves.toMatchObject({
      enabled: false,
      effective: false,
    });
    reloadedAdapter.dispose();
  });

  it("retries consent before disconnecting an opted-out browser fail-closed", async () => {
    fake.descriptors = descriptors(["analytics.setClientEnabled", "analytics.capture"]);
    fake.commandErrors.set("analytics.setClientEnabled", new Error("consent timeout"));
    const adapter = createAdeWebAdapter(fake.asClient());

    await expect(adapter.ade.analytics.setEnabled(false)).resolves.toMatchObject({
      enabled: false,
      effective: false,
    });
    expect(fake.commandCalls.filter((call) => call.action === "analytics.setClientEnabled")).toHaveLength(6);
    expect(fake.disconnectCalls).toBe(1);
    await expect(adapter.ade.analytics.capture({
      event: "ade_screen_viewed",
      properties: { screen: "work" },
    })).resolves.toEqual({ accepted: false, reason: "disabled" });
    expect(fake.commandCalls.some((call) => call.action === "analytics.capture")).toBe(false);
    adapter.dispose();
  });

  it("rejects a failed readFile instead of answering with an empty file", async () => {
    const adapter = createAdeWebAdapter(fake.asClient(), fake.projects);
    adapter.bindProject(project, "project-1");

    fake.fileErrors.set("readFile", new Error("relay dropped the request"));
    // Resolving empty content here is indistinguishable from a genuinely empty
    // file: callers cache the "" and paint a blank editor over a healthy file,
    // and a save from that state writes the blank back.
    await expect(
      adapter.ade.files.readFile({ workspaceId: "primary", path: "src/app.ts" } as never, TEST_PIN),
    ).rejects.toThrow("relay dropped the request");

    adapter.dispose();
  });

  it("does not run GitHub authentication work as a side effect of transport connect", async () => {
    fake.descriptors = descriptors(["github.getStatus"]);
    fake.commandResults.set("github.getStatus", { connected: true });
    const adapter = createAdeWebAdapter(fake.asClient(), fake.projects);
    adapter.bindProject(project, "project-1");

    fake.emitStatus();
    await Promise.resolve();

    expect(fake.commandCalls.filter((call) => call.action === "github.getStatus")).toHaveLength(0);
    adapter.dispose();
  });

  it("fails loudly when a runtime pin reaches a single-host web terminal shim", async () => {
    const pin = {
      kind: "remote",
      key: "remote:target-b:project-b",
      targetId: "target-b",
      runtimeName: "Machine B",
      projectId: "project-b",
      rootPath: "/repo-b",
      displayName: "Repo B",
    } as const;
    const adapter = createAdeWebAdapter(fake.asClient());
    adapter.bindProject(project, "project-1");
    const unsupported = /to another machine.s connection; it was not run/;

    await expect(adapter.ade.pty.create({
      laneId: "lane-1",
      toolType: "shell",
      title: "Pinned shell",
      cols: 80,
      rows: 24,
    }, pin)).rejects.toThrow(unsupported);
    await expect(adapter.ade.pty.resumeSession({
      sessionId: "session-1",
      cols: 80,
      rows: 24,
    }, pin)).rejects.toThrow(unsupported);
    await expect(adapter.ade.pty.sendToSession({
      sessionId: "session-1",
      text: "hello",
      cols: 80,
      rows: 24,
    }, pin)).rejects.toThrow(unsupported);
    await expect(adapter.ade.pty.write({
      ptyId: "pty-1",
      data: "hello",
    }, pin)).rejects.toThrow(unsupported);
    await expect(adapter.ade.pty.resize({
      ptyId: "pty-1",
      cols: 100,
      rows: 30,
    }, pin)).rejects.toThrow(unsupported);
    await expect(adapter.ade.pty.dispose({
      ptyId: "pty-1",
      sessionId: "session-1",
    }, pin)).rejects.toThrow(unsupported);
    await expect(adapter.ade.pty.setDataSubscriptions({ ptyIds: ["pty-1"] }, pin))
      .rejects.toThrow(unsupported);
    expect(() => adapter.ade.pty.onData(() => {}, pin)).toThrow(unsupported);
    expect(() => adapter.ade.pty.onExit(() => {}, pin)).toThrow(unsupported);
    await expect(adapter.ade.terminal.preview({ terminalId: "session-1" }, pin))
      .rejects.toThrow(unsupported);
    await expect(adapter.ade.agentChat.saveTempAttachment({
      data: "data:image/png;base64,aGVsbG8=",
      filename: "pinned.png",
    }, pin)).rejects.toThrow(unsupported);

    // The read shims on the cross-machine lane-discovery path fail the same
    // way: a pinned sessions/lanes read silently answering from the single web
    // host would be a wrong-machine read, not a degraded one.
    await expect(adapter.ade.sessions.list({}, pin)).rejects.toThrow(unsupported);
    await expect(adapter.ade.sessions.get("session-1", pin)).rejects.toThrow(unsupported);
    await expect(adapter.ade.sessions.readTranscriptTail({
      sessionId: "session-1",
      maxBytes: 1024,
    }, pin)).rejects.toThrow(unsupported);
    await expect(adapter.ade.lanes.list({}, pin)).rejects.toThrow(unsupported);
    // Pin-capable mutations refuse the same way: declaring the parameter is
    // what stops JS from dropping the pin and running the write here.
    await expect(adapter.ade.sessions.delete({ sessionId: "session-1" }, pin))
      .rejects.toThrow(unsupported);
    await expect(adapter.ade.lanes.delete({ laneId: "lane-1" }, pin)).rejects.toThrow(unsupported);
    await expect(adapter.ade.agentChat.send({ sessionId: "session-1", text: "hi" }, pin))
      .rejects.toThrow(unsupported);

    expect(fake.commandCalls).toHaveLength(0);
    expect(fake.terminalSubscribeCalls).toHaveLength(0);
    adapter.dispose();
  });

  it("rejects an async PR call for a foreign pin and throws synchronously for its subscription", async () => {
    const pin = {
      kind: "remote",
      key: "remote:target-b:project-b",
      targetId: "target-b",
      runtimeName: "Machine B",
      projectId: "project-b",
      rootPath: "/repo-b",
      displayName: "Repo B",
    } as const;
    const adapter = createAdeWebAdapter(fake.asClient());
    adapter.bindProject(project, "project-1");

    await expect(adapter.ade.prs.reconcileNow(pin)).rejects.toThrow(/to another machine.s connection; it was not run/);
    expect(fake.commandCalls).toHaveLength(0);

    adapter.dispose();
  });

  /**
   * The Chats surface keeps the window's project binding while showing a
   * projectless page, so its shell button pins pty.create to the very machine
   * and project on the other end of this socket. That is not cross-machine
   * routing — it restates where the call was already going.
   */
  it("routes a pin that names this adapter's own machine and project", async () => {
    fake.descriptors = descriptors(["work.startCliSession"]);
    fake.commandResults.set("work.startCliSession", {
      sessionId: "session-1",
      ptyId: "pty-1",
    });
    const adapter = createAdeWebAdapter(fake.asClient());
    adapter.bindProject(project, "project-1");
    // targetId IS the environment id the client is connected to.
    const selfPin = {
      kind: "remote",
      key: "remote:env-1:project-1",
      targetId: "env-1",
      runtimeName: "This machine",
      projectId: "project-1",
      rootPath: "/repo",
      displayName: "Repo",
    } as const;

    await expect(adapter.ade.pty.create({
      laneId: "lane-1",
      toolType: "shell",
      title: "Pinned shell",
      cols: 80,
      rows: 24,
    }, selfPin)).resolves.toMatchObject({ sessionId: "session-1", ptyId: "pty-1" });
    expect(fake.commandCalls).toContainEqual(expect.objectContaining({
      action: "work.startCliSession",
      opts: { projectId: "project-1" },
    }));

    adapter.dispose();
  });

  /**
   * The account id travels; the config path never does. The host that owns the
   * lane resolves the id against its own machine registry, so a web client's
   * filesystem cannot name a provider config home on someone else's machine.
   */

  it("runs a chat code block through work.runShellBlock with its argv intact, and refuses on a host without it", async () => {
    const script = "cat <<'EOF'\nkeep $HOME\nEOF";
    fake.descriptors = descriptors(["work.startCliSession", "work.runShellBlock"]);
    fake.commandResults.set("work.runShellBlock", { sessionId: "run-1", ptyId: "pty-run-1", pid: 7 });
    const adapter = createAdeWebAdapter(fake.asClient());
    adapter.bindProject(project, "project-1");

    const created = await adapter.ade.pty.create({
      laneId: "lane-1",
      chatSessionId: "chat-1",
      toolType: "shell",
      title: "cat <<'EOF'",
      cols: 100,
      rows: 28,
      command: "bash",
      args: ["-c", script],
    }, TEST_PIN);

    expect(created).toMatchObject({ sessionId: "run-1", ptyId: "pty-run-1" });
    expect(fake.commandCalls.map((call) => call.action)).toEqual(["work.runShellBlock"]);
    expect(fake.commandCalls[0]?.args).toMatchObject({
      laneId: "lane-1",
      chatSessionId: "chat-1",
      command: "bash",
      args: ["-c", script],
    });

    // Another argv launch (a Devin terminal) is not a code block run.
    fake.commandResults.set("work.startCliSession", { sessionId: "devin-1", ptyId: "pty-devin-1" });
    await adapter.ade.pty.create({
      laneId: "lane-1",
      toolType: "devin",
      title: "Devin",
      cols: 110,
      rows: 32,
      command: "devin",
      args: ["--resume", "s-1"],
    }, TEST_PIN);
    expect(fake.commandCalls.map((call) => call.action)).toEqual(["work.runShellBlock", "work.startCliSession"]);

    // A machine on an older ADE: never fall back to typing the command into a shell.
    fake.descriptors = descriptors(["work.startCliSession"]);
    await expect(adapter.ade.pty.create({
      laneId: "lane-1",
      chatSessionId: "chat-1",
      toolType: "shell",
      title: "ls",
      cols: 100,
      rows: 28,
      command: "bash",
      args: ["-c", "ls"],
    }, TEST_PIN)).rejects.toThrow(/Update DAEX/);
    expect(fake.commandCalls).toHaveLength(2);

    adapter.dispose();
  });

  it("still refuses a same-machine pin naming a different project", async () => {
    fake.descriptors = descriptors(["work.startCliSession"]);
    const adapter = createAdeWebAdapter(fake.asClient());
    adapter.bindProject(project, "project-1");
    // Dropping this pin would mean "use project-1", which is a different
    // request from the one the caller made — so it is not routable either.
    const otherProjectPin = {
      kind: "remote",
      key: "remote:env-1:project-2",
      targetId: "env-1",
      runtimeName: "This machine",
      projectId: "project-2",
      rootPath: "/repo-2",
      displayName: "Repo 2",
    } as const;

    await expect(adapter.ade.pty.create({
      laneId: "lane-1",
      toolType: "shell",
      title: "Pinned shell",
      cols: 80,
      rows: 24,
    }, otherProjectPin)).rejects.toThrow(/to another machine.s connection; it was not run/);
    expect(fake.commandCalls).toHaveLength(0);

    adapter.dispose();
  });

  it("rebuilds the session list from signed, unchanged and delta answers, and never answers a deleted row while offline", async () => {
    fake.descriptors = descriptors(["work.listSessions", "chat.delete"]);
    const adapter = createAdeWebAdapter(fake.asClient());
    adapter.bindProject(project, "project-1");
    const row = (id: string, title = id) => ({ id, ptyId: null, title });
    const list = async () => (await adapter.ade.sessions.list({ limit: 200 }, TEST_PIN)).map((entry) => `${entry.id}:${entry.title}`);
    const asked = () => {
      const { ifNoneMatch, acceptDelta } = fake.commandCalls.at(-1)!.args;
      return { ifNoneMatch, acceptDelta };
    };

    fake.commandResults.set("work.listSessions", { sessions: [row("a"), row("b"), row("c")], signature: "s1", notModified: false });
    await expect(list()).resolves.toEqual(["a:a", "b:b", "c:c"]);
    expect(asked()).toEqual({ ifNoneMatch: undefined, acceptDelta: undefined });

    fake.commandResults.set("work.listSessions", { signature: "s1", notModified: true });
    await expect(list()).resolves.toEqual(["a:a", "b:b", "c:c"]);
    expect(asked()).toEqual({ ifNoneMatch: "s1", acceptDelta: true });

    fake.commandResults.set("work.listSessions", {
      signature: "s2",
      notModified: false,
      delta: { baseSignature: "s1", upserted: [row("c", "renamed"), row("d")], removedIds: ["a"], order: ["d", "b", "c"] },
    });
    await expect(list()).resolves.toEqual(["d:d", "b:b", "c:renamed"]);

    // A delta on a list this client does not hold: it asks once more for the full one.
    const callsBefore = fake.commandCalls.length;
    vi.spyOn(fake, "sendCommand").mockImplementationOnce(async () => ({
      signature: "s4",
      notModified: false,
      delta: { baseSignature: "s3", upserted: [], removedIds: [] },
    }));
    fake.commandResults.set("work.listSessions", { sessions: [row("b"), row("d")], signature: "s4", notModified: false });
    await expect(list()).resolves.toEqual(["b:b", "d:d"]);
    expect(fake.commandCalls).toHaveLength(callsBefore + 1);
    expect(asked()).toEqual({ ifNoneMatch: undefined, acceptDelta: undefined });

    // The link drops: the last list stands in, until a delete made it wrong.
    const offline = Object.assign(new Error("Connection lost."), { code: "disconnected" });
    fake.commandErrors.set("work.listSessions", offline);
    await expect(list()).resolves.toEqual(["b:b", "d:d"]);
    fake.commandResults.set("chat.delete", { recoverable: true });
    await adapter.ade.agentChat.delete({ sessionId: "b" }, TEST_PIN);
    await expect(list()).rejects.toThrow("Connection lost.");
    fake.commandErrors.set("work.listSessions", Object.assign(new Error("Not open."), { code: "project_not_open" }));
    await expect(list()).rejects.toThrow("could not list");

    adapter.dispose();
  });

  // --- Session lifecycle ----------------------------------------------------
  // ADE Web keeps no local database, so every settle/snooze is a sync
  // round-trip. These cover the three things that behaviour has to get right:
  // paint at once, reconcile against the machine, roll back when it says no.

  // The machine actually answers these commands with an `{ ok, sessionId, … }`
  // envelope, not the bare boolean the desktop's local IPC path returns.
  // Reading the envelope as "not applied" would return false to the caller AND
  // roll the optimistic patch back on a write the machine did take.

  it("refuses lifecycle writes while the socket is down rather than silently no-op'ing", async () => {
    fake.descriptors = descriptors(LIFECYCLE_DESCRIPTORS);
    fake.commandResults.set("work.listSessions", [{ id: "session-1", ptyId: "pty-1" }]);
    const adapter = createAdeWebAdapter(fake.asClient());
    adapter.bindProject(project, "project-1");
    fake.connectionState = "reconnecting";

    await expect(adapter.ade.sessions.snoozeSession("session-1", new Date().toISOString(), TEST_PIN))
      .rejects.toThrow(SESSION_LIFECYCLE_DISCONNECTED_MESSAGE);
    await expect(adapter.ade.sessions.settle("session-1", undefined, TEST_PIN)).rejects.toThrow(SESSION_LIFECYCLE_DISCONNECTED_MESSAGE);
    expect(fake.commandCalls.filter((call) => call.action.startsWith("session."))).toEqual([]);

    adapter.dispose();
  });

  it("refuses lifecycle writes a host does not advertise", async () => {
    // An older ADE registers no `session.*` commands at all. Without the gate
    // `commands.call` would resolve to its fallback and the tap would do
    // nothing at all.
    fake.descriptors = descriptors(["work.listSessions"]);
    fake.commandResults.set("work.listSessions", [{ id: "session-1", ptyId: "pty-1" }]);
    const adapter = createAdeWebAdapter(fake.asClient());
    adapter.bindProject(project, "project-1");

    await expect(adapter.ade.sessions.snoozeSession("session-1", new Date().toISOString(), TEST_PIN))
      .rejects.toThrow(SESSION_LIFECYCLE_UNSUPPORTED_MESSAGE);
    expect(fake.commandCalls.filter((call) => call.action.startsWith("session."))).toEqual([]);

    adapter.dispose();
  });
});

const LIFECYCLE_DESCRIPTORS = [
  "work.listSessions",
  "session.settleSession",
  "session.unsettleSession",
  "session.snoozeSession",
  "session.wakeSession",
  "session.setSettleOverride",
  "session.clearWokeMarker",
];

/** Let a fire-and-forget background reconcile settle before asserting. */

function descriptors(actions: string[]): SyncRemoteCommandDescriptor[] {
  return actions.map((action) => ({
    action,
    scope: "project",
    policy: { viewerAllowed: true },
  }));
}

function fileBlob(content: string): SyncFileBlob {
  return {
    path: "",
    size: content.length,
    mimeType: "application/json",
    encoding: "utf-8",
    isBinary: false,
    content,
  };
}

type CommandCall = {
  action: string;
  args: Record<string, unknown>;
  opts: { projectId?: string | null; timeoutMs?: number };
};

type TerminalHistoryCall = {
  sessionId: string;
  beforeOffset: number;
  maxBytes?: number;
};

class FakeAdeSyncClient {
  descriptors: SyncRemoteCommandDescriptor[] = [];
  commandResults = new Map<string, unknown>();
  commandErrors = new Map<string, Error>();
  // The real requestFile() resolves the host's structured `result`: a SyncFileBlob
  // only for readFile/readArtifact, an array/object for listWorkspaces/listTree/etc.
  // Kept unknown, not "always a blob", so adapter mis-parsing is caught.
  fileResults = new Map<string, unknown>();
  fileErrors = new Map<string, Error>();
  commandCalls: CommandCall[] = [];
  disconnectCalls = 0;
  getLinkEpoch = () => this.disconnectCalls;
  accountPairCalls: Array<Record<string, unknown>> = [];
  hostDeviceId = "host-1";
  fileCalls: Array<{ action: string; args: Record<string, unknown>; opts: { projectId?: string | null; timeoutMs?: number } }> = [];
  terminalInputs: Array<{ sessionId: string; data: string }> = [];
  terminalResizes: Array<{ sessionId: string; cols: number; rows: number }> = [];
  terminalSubscribeCalls: Array<{ sessionId: string; opts: { maxBytes?: number } }> = [];
  chatSubscribeCalls: Array<{ sessionId: string; opts: Record<string, unknown> }> = [];
  chatUnsubscribeCalls: string[] = [];
  terminalUnsubscribeCalls: string[] = [];
  terminalHistoryCalls: TerminalHistoryCall[] = [];
  terminalHistoryResults = new Map<string, SyncTerminalHistoryResponsePayload>();
  terminalHistoryErrors = new Map<string, Error>();
  projects: SyncMobileProjectSummary[] = [
    {
      id: "project-1",
      displayName: "Repo",
      rootPath: "/repo",
      defaultBaseRef: "main",
      lastOpenedAt: "2026-07-07T00:00:00.000Z",
      iconDataUrl: null,
      laneCount: 1,
      isAvailable: true,
      isCached: true,
      isOpen: true,
    },
  ];
  activeProjectId: string | null = "project-1";
  projectSwitchResult: unknown = null;
  projectSwitchCalls: { projectId: string; rootPath: string | null }[] = [];
  /** Transport state, so tests can exercise "the socket is down" paths. */
  connectionState: "connected" | "reconnecting" | "disconnected" = "connected";
  readiness: "ready" | "restoring" | "disconnected" = "ready";

  private readonly tableListeners = new Set<(tables: Set<string>) => void>();
  private readonly chatListeners = new Set<(payload: SyncChatEventPayload) => void>();
  private readonly catalogListeners = new Set<(payload: { projects: SyncMobileProjectSummary[] }) => void>();
  private readonly brainListeners = new Set<(payload: never) => void>();
  private readonly statusListeners = new Set<(payload: ReturnType<FakeAdeSyncClient["getStatus"]>) => void>();
  private readonly chatHandlers = new Map<string, ChatHandlers>();
  private readonly terminalHandlers = new Map<string, TerminalHandlers>();

  asClient(): AdeSyncClient {
    return this as never as AdeSyncClient;
  }

  getStatus() {
    return {
      state: this.connectionState,
      readiness: this.readiness,
      endpoint: "ws://localhost:8787",
      envId: "env-1",
      hostDeviceId: this.hostDeviceId,
      hostName: "Host",
      connectedAt: "2026-07-07T00:00:00.000Z",
      lastSeenAt: "2026-07-07T00:00:00.000Z",
      error: null,
      activeProjectId: this.activeProjectId,
      selectedEnvId: "env-1",
    };
  }

  subscribe(listener: (payload: ReturnType<FakeAdeSyncClient["getStatus"]>) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  async pairWithAccountMachine(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.accountPairCalls.push(args);
    const machine = args.machine as { deviceId?: string } | undefined;
    if (machine?.deviceId) this.hostDeviceId = machine.deviceId;
    return { envId: "account-env", activeProjectId: null };
  }

  emitStatus(): void {
    const status = this.getStatus();
    for (const listener of this.statusListeners) listener(status);
  }

  getCommandDescriptors(): SyncRemoteCommandDescriptor[] {
    return this.descriptors;
  }

  async sendCommand(action: string, args: Record<string, unknown>, opts: { projectId?: string | null; timeoutMs?: number } = {}): Promise<unknown> {
    this.commandCalls.push({ action, args, opts });
    const error = this.commandErrors.get(action);
    if (error) throw error;
    return this.commandResults.has(action) ? this.commandResults.get(action) : null;
  }

  disconnect(): void {
    this.disconnectCalls += 1;
  }

  async requestFile(action: string, args: Record<string, unknown>, opts: { projectId?: string | null; timeoutMs?: number } = {}): Promise<unknown> {
    this.fileCalls.push({ action, args, opts });
    const error = this.fileErrors.get(action);
    if (error) throw error;
    return this.fileResults.has(action) ? this.fileResults.get(action) : null;
  }

  subscribeChat(sessionId: string, opts: unknown, handlers: ChatHandlers): () => void {
    this.chatSubscribeCalls.push({
      sessionId,
      opts: opts && typeof opts === "object" ? { ...(opts as Record<string, unknown>) } : {},
    });
    this.chatHandlers.set(sessionId, handlers);
    return () => {
      this.chatUnsubscribeCalls.push(sessionId);
      if (this.chatHandlers.get(sessionId) === handlers) this.chatHandlers.delete(sessionId);
    };
  }

  subscribeTerminal(sessionId: string, opts: unknown, handlers: TerminalHandlers): () => void {
    const normalizedOpts = opts && typeof opts === "object" ? { ...(opts as { maxBytes?: number }) } : {};
    this.terminalSubscribeCalls.push({ sessionId, opts: normalizedOpts });
    this.terminalHandlers.set(sessionId, handlers);
    return () => {
      this.terminalUnsubscribeCalls.push(sessionId);
      if (this.terminalHandlers.get(sessionId) === handlers) this.terminalHandlers.delete(sessionId);
    };
  }

  sendTerminalInput(sessionId: string, data: string): void {
    this.terminalInputs.push({ sessionId, data });
  }

  sendTerminalResize(sessionId: string, cols: number, rows: number): void {
    this.terminalResizes.push({ sessionId, cols, rows });
  }

  async requestTerminalHistory(args: { sessionId: string; beforeOffset: number; maxBytes?: number }): Promise<{ sessionId: string; data: string; startOffset: number; endOffset: number; atStart: boolean }> {
    this.terminalHistoryCalls.push(args);
    const error = this.terminalHistoryErrors.get(args.sessionId);
    if (error) throw error;
    const result = this.terminalHistoryResults.get(args.sessionId);
    if (result) return result;
    return {
      sessionId: args.sessionId,
      data: "",
      startOffset: 0,
      endOffset: 0,
      atStart: true,
    };
  }

  async getProjectCatalog(): Promise<{ projects: SyncMobileProjectSummary[] }> {
    return { projects: this.projects };
  }

  async switchProject(projectId: string, rootPath: string | null = null): Promise<unknown> {
    this.projectSwitchCalls.push({ projectId, rootPath });
    if (this.projectSwitchResult) return this.projectSwitchResult;
    // Mirrors the host resolver: id first, then root path — the only identity
    // an Activity item from another machine shares with this registry.
    const project = this.projects.find((entry) => entry.id === projectId)
      ?? (rootPath
        ? this.projects.find((entry) => entry.rootPath === rootPath)
        : undefined);
    return { ok: Boolean(project), project };
  }

  onBrainStatus(listener: (payload: never) => void): () => void {
    this.brainListeners.add(listener);
    return () => this.brainListeners.delete(listener);
  }

  onTablesChanged(listener: (tables: Set<string>) => void): () => void {
    this.tableListeners.add(listener);
    return () => this.tableListeners.delete(listener);
  }

  onChatEvent(listener: (payload: SyncChatEventPayload) => void): () => void {
    this.chatListeners.add(listener);
    return () => this.chatListeners.delete(listener);
  }

  onProjectCatalog(listener: (payload: { projects: SyncMobileProjectSummary[] }) => void): () => void {
    this.catalogListeners.add(listener);
    return () => this.catalogListeners.delete(listener);
  }

  emitTables(tables: string[]): void {
    const payload = new Set(tables);
    for (const listener of this.tableListeners) listener(payload);
  }

  emitChat(payload: SyncChatEventPayload): void {
    for (const listener of this.chatListeners) listener(payload);
    this.chatHandlers.get(payload.sessionId)?.event?.(payload);
  }

  emitChatSnapshot(sessionId: string, payload: SyncChatSubscribeSnapshotPayload): void {
    this.chatHandlers.get(sessionId)?.snapshot?.(payload);
  }

  emitTerminalData(sessionId: string, payload: SyncTerminalDataPayload): void {
    this.terminalHandlers.get(sessionId)?.data?.(payload);
  }

  emitTerminalSnapshot(sessionId: string, payload: SyncTerminalSnapshotPayload): void {
    this.terminalHandlers.get(sessionId)?.snapshot?.(payload);
  }
}
