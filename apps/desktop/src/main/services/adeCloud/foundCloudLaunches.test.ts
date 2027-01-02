import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudLaunchRecord } from "../../../../../account-directory/src/cloud/contract";
import type { ChatLaunchEvent, ChatLaunchSnapshot } from "../../../shared/types";
import { REMOTE_TARGET_NOT_FOUND_MESSAGE } from "../../../shared/types/remoteRuntime";
import { createFoundCloudLaunches } from "./foundCloudLaunches";

const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined };

describe("launches other devices sent (foundCloudLaunches.ts)", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const ORIGIN = "github.com/acme/app";
  const PHONE = "11111111-1111-4111-8111-111111111111";
  const OWN = "22222222-2222-4222-8222-222222222222";
  const BINDING = { kind: "remote", key: "remote:box:p1", targetId: "box", projectId: "p1", rootPath: "/work/app", displayName: "app", runtimeName: "box" };

  /** What the account server answers for a launch another device sent. */
  function launchOnServer(launchId: string, over: Partial<CloudLaunchRecord> = {}): CloudLaunchRecord {
    return {
      launchId, kind: "chat", state: "running", laneId: launchId, laneName: "Fix it", sessionId: null, instanceId: "box-1", projectOrigin: ORIGIN,
      sizeId: "small", error: null, createdAt: 1, updatedAt: 1,
      request: { sizeId: "small", lane: { id: launchId, name: "Fix it" }, chat: { prompt: "Fix the login", provider: "claude", modelId: "claude-sonnet-5-6" } },
      stages: [["computer", "done"], ["join", "done"], ["clone", "done"], ["lane", "done"], ["environment", "running"], ["agent", "pending"]].map(([id, status]) => ({ id, status })),
      ...over,
    } as unknown as CloudLaunchRecord;
  }

  it.each(["throw", "reject"])("recovers a dropped stream but stops retrying a removed target (%s)", async (failure) => {
    let endStream = () => {};
    let attempts = 0;
    let latest: ChatLaunchSnapshot | undefined;
    const server = launchOnServer(PHONE);
    const found = createFoundCloudLaunches({
      creator: {
        directoryBaseUrl: () => "https://account.example",
        getAccountToken: async () => "token",
        getAccountUserId: () => "me",
        client: async () => ({ listInstances: async () => [{ id: "box-1", metadata: { ade_machine_key: "k1" } }], getAccount: async () => null }),
        fetch: async (url: string) => Response.json(url.includes("/messages") ? { messages: [] } : url.includes(PHONE) ? server : { launches: [server] }),
      } as never,
      logger: quiet,
      emit: (event) => { if (event.type === "launch-updated") latest = event.launch; },
      isOwn: () => false,
      connectMachine: async () => ({ ok: true, address: { kind: "remote", machineKey: "k1", targetId: "box", name: "box" } } as const),
      dropFiles: () => undefined,
      sameRepository: (a, b) => a === b,
      listProjects: async () => [{ projectId: "p1", rootPath: "/work/app", gitOriginUrl: `https://${ORIGIN}.git` }] as never,
      resolveBinding: async () => BINDING as never,
      callChatAction: async () => ({ ...latest, cloud: undefined, sequence: attempts + 1, laneCreated: true, phase: "running" }),
      subscribeChatLaunchEvents: (_binding, _listener, ended) => {
        attempts++;
        if (attempts === 2 || attempts === 4) {
          const error = new Error(attempts === 2 ? "Connection lost" : REMOTE_TARGET_NOT_FOUND_MESSAGE);
          if (failure === "throw") throw error;
          return Promise.reject(error);
        }
        endStream = ended;
        return Promise.resolve(() => undefined);
      },
      uploadAttachment: vi.fn(),
    });
    try {
      found.list(ORIGIN);
      await vi.advanceTimersByTimeAsync(100);
      expect(attempts).toBe(1);
      endStream();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(attempts).toBe(3);
      endStream();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(attempts).toBe(4);
      expect(found.owns(PHONE)).toBe(true);
    } finally {
      found.dispose();
    }
  });

  it("follows a start another device sent, reaches its computer after a failed setup only on a press, and keeps nothing for another account", async () => {
    let server = launchOnServer(PHONE);
    let user = "me";
    let sequence = 0;
    let computers = [{ id: "box-1", metadata: { ade_machine_key: "k1" } }];
    const cancels: Array<string | null> = [];
    const events: ChatLaunchEvent[] = [];
    const last = () => events.flatMap((event) => (event.type === "launch-updated" ? [event.launch] : [])).at(-1);
    const callChatAction = vi.fn(async (_binding: unknown, action: string) => (action === "getLaunch" && server.state === "running" ? null : {
      ...last()!, cloud: undefined, sequence: ++sequence, laneCreated: true, phase: action === "startLaunchNow" ? "running" : "failed",
    }) as unknown as ChatLaunchSnapshot);
    const connectMachine = vi.fn(async () => ({ ok: true, address: { kind: "remote", machineKey: "k1", targetId: "box", name: "box" } }) as const);
    const forgetMachineConnections = vi.fn();
    const dropFiles = vi.fn();
    const found = createFoundCloudLaunches({
      creator: {
        directoryBaseUrl: () => "https://account.example",
        getAccountToken: async () => "token",
        getAccountUserId: () => user,
        client: async () => ({ listInstances: async () => computers, getAccount: async () => null }),
        fetch: async (url: string, init?: RequestInit) => {
          const { pathname, searchParams } = new URL(url);
          if (init?.method === "DELETE") cancels.push(searchParams.get("deleteComputer"), searchParams.get("computer"));
          const body = pathname.endsWith("/messages") ? { messages: [] }
            : pathname.includes(PHONE) ? server
              : { launches: [server, launchOnServer(OWN), launchOnServer("33333333-3333-4333-8333-333333333333", { projectOrigin: "github.com/acme/other" })] };
          return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
        },
      } as never,
      logger: { info: () => undefined, warn: () => undefined },
      emit: (event) => events.push(event),
      isOwn: (launchId) => launchId === OWN,
      connectMachine,
      dropFiles,
      sameRepository: (a, b) => a === b,
      forgetMachineConnections,
      listProjects: async () => [{ projectId: "p1", rootPath: "/work/app", gitOriginUrl: `https://${ORIGIN}.git` }] as never,
      resolveBinding: async () => BINDING as never,
      callChatAction,
      subscribeChatLaunchEvents: async () => () => undefined,
      uploadAttachment: vi.fn(),
    });
    const failedSetup = (instanceId: string, updatedAt: number) => launchOnServer(PHONE, {
      state: "failed", updatedAt, instanceId, error: "npm ci failed",
      stages: launchOnServer(PHONE).stages.map((stage) => (stage.id === "environment" ? { ...stage, status: "failed", error: "npm ci failed" } : stage)),
    });

    // The list never waits for the account server: the launch comes as an event. This app's own launch and another project's don't.
    expect(found.list(ORIGIN)).toEqual([]);
    await vi.advanceTimersByTimeAsync(100);
    expect(found.list(ORIGIN)).toMatchObject([{ launchId: PHONE, phase: "running", prompt: { text: "Fix the login" } }]);
    expect(new Set(events.map((event) => (event.type === "launch-updated" ? event.launch.launchId : event.launchId)))).toEqual(new Set([PHONE]));
    expect(connectMachine).toHaveBeenLastCalledWith("k1", { background: true });

    // Its setup failed: said at once, and nothing reaches for the computer, which can sleep by now, until the person does.
    server = failedSetup("box-1", 2);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(last()).toMatchObject({ phase: "failed", laneCreated: true, cloud: { handedOff: false } });
    connectMachine.mockClear();
    found.lookAgain();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connectMachine).not.toHaveBeenCalled();
    await found.startNow({ launchId: PHONE });
    expect(connectMachine.mock.calls).toEqual([["k1", { background: false, forceWakeCheck: true }]]);
    expect(callChatAction).toHaveBeenLastCalledWith(BINDING, "startLaunchNow", { args: { launchId: PHONE } });
    expect(last()).toMatchObject({ phase: "running", cloud: { handedOff: true } });

    // It fails again, and the phone's Retry moves it to a new computer. The first one was kept for its work, so its connection stays.
    await found.retry({ launchId: PHONE });
    expect(last()).toMatchObject({ phase: "failed" });
    // Its computer can sleep by now: a press wakes it here too.
    connectMachine.mockClear();
    await found.retry({ launchId: PHONE });
    expect(connectMachine.mock.calls).toEqual([["k1", { background: false, forceWakeCheck: true }]]);
    computers = [...computers, { id: "box-2", metadata: { ade_machine_key: "k2" } }];
    server = failedSetup("box-2", 4);
    // A yes to delete the first computer's work, given on the old card, names that one: the server keeps the second one's.
    // The computer sleeps and answers nothing, so the server alone decides.
    callChatAction.mockRejectedValueOnce(new Error("The computer doesn't answer."));
    await found.cancel({ launchId: PHONE, deleteComputer: true });
    expect(cancels).toEqual(["1", "box-1"]);
    await vi.advanceTimersByTimeAsync(100);
    expect(forgetMachineConnections).not.toHaveBeenCalled();
    expect(dropFiles).toHaveBeenCalledWith(PHONE);

    // Another account signed in, in a terminal: nothing of the one before stays.
    user = "somebody else";
    expect(found.owns(PHONE)).toBe(false);
    expect(events.at(-1)).toEqual({ type: "launch-removed", launchId: PHONE });
    found.dispose();
  });

  it("a deleted lane of a started agent leaves no failure, and a failure without a computer gets a new one on Retry", async () => {
    // An older server called both failed; the answer it gives now is what counts.
    let server = launchOnServer(PHONE, { state: "failed", error: "The computer was deleted." });
    const starts: unknown[] = [];
    const events: ChatLaunchEvent[] = [];
    const last = () => events.flatMap((event) => (event.type === "launch-updated" ? [event.launch] : [])).at(-1);
    const callChatAction = vi.fn(async () => null);
    const found = createFoundCloudLaunches({
      creator: {
        directoryBaseUrl: () => "https://account.example",
        getAccountToken: async () => "token",
        getAccountUserId: () => "me",
        client: async () => ({ listInstances: async () => [], getAccount: async () => null }),
        fetch: async (url: string, init?: RequestInit) => {
          const { pathname } = new URL(url);
          if (init?.method === "POST") {
            starts.push(JSON.parse(String(init.body)));
            server = launchOnServer(PHONE, { state: "making", instanceId: null, updatedAt: 3, stages: [] });
          }
          const body = pathname.endsWith("/messages") ? { messages: [] } : pathname.includes(PHONE) || init?.method === "POST" ? server : { launches: server.state === "failed" ? [server] : [] };
          return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
        },
      } as never,
      logger: { info: () => undefined, warn: () => undefined },
      emit: (event) => events.push(event),
      isOwn: () => false,
      connectMachine: vi.fn(async () => ({ ok: false, reason: "gone" })) as never,
      dropFiles: () => undefined,
      sameRepository: (a, b) => a === b,
      forgetMachineConnections: () => undefined,
      listProjects: async () => [],
      resolveBinding: async () => BINDING as never,
      callChatAction,
      subscribeChatLaunchEvents: async () => () => undefined,
      uploadAttachment: vi.fn(),
    });
    found.list(ORIGIN);
    await vi.advanceTimersByTimeAsync(100);
    expect(last()).toMatchObject({ phase: "failed" });

    // Nobody deleted that computer, and no agent had started: Retry asks the server for a new one.
    server = launchOnServer(PHONE, { state: "failed", computerDeleted: true, updatedAt: 2 });
    found.lookAgain();
    await vi.advanceTimersByTimeAsync(60_000);
    await found.retry({ launchId: PHONE });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(starts).toMatchObject([{ retry: true, lane: { id: PHONE } }]);
    expect(last()).toMatchObject({ phase: "running" });

    // Its agent started, then its lane was deleted, with the setup still in the background.
    server = launchOnServer(PHONE, { state: "cancelled", computerDeleted: true, sessionId: PHONE, instanceId: "box-2", updatedAt: 4, stages: [{ id: "agent", status: "done" }] });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(last()).toMatchObject({ phase: "completed", error: null, cloud: { computerGone: true } });
    expect(last()?.stages.map((stage) => stage.status)).not.toContain("failed");
    expect(callChatAction).not.toHaveBeenCalled();
    found.dispose();
  });
});
