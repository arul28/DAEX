import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLOUD_LAUNCH_SIGN_IN_TIMED_OUT, type CloudLaunchRecord } from "../../../../../../account-directory/src/cloud/contract";
import { CloudApiError, type CloudApiClient } from "../../../../shared/cloudApiClient";
import { foundLaunchSnapshot } from "../../../../shared/cloudChatLaunchFound";
import { isCloudCliSignInLaunch, SERVER_LAUNCH_POLL_MS } from "../../../../shared/cloudLaunchCard";
import type { ChatLaunchEvent, ChatLaunchSnapshot, OpenProjectBinding } from "../../../../shared/types";
import { createCloudChatLaunches, type CloudChatLaunchDeps } from "../cloudChatLaunches";

const ORIGIN = "https://github.com/acme/app";
const LAUNCH_ID = "11111111-1111-4111-8111-111111111111";
const TAB = { kind: "remote", key: "cloud:acme", targetId: "cloud", projectId: "p", rootPath: "", runtimeName: "", displayName: "app", gitOriginUrl: ORIGIN } as OpenProjectBinding;
const COMPUTER = { ...TAB, key: "remote:box:p1", targetId: "box", projectId: "p1" } as Extract<OpenProjectBinding, { kind: "remote" }>;

function serverRecord(over: Partial<CloudLaunchRecord>): CloudLaunchRecord {
  const stage = (id: string, status: string) => ({ id, status });
  return {
    launchId: LAUNCH_ID, kind: "chat", state: "running", laneId: LAUNCH_ID, laneName: "Fix it", sessionId: null, instanceId: "box-1",
    projectOrigin: "github.com/acme/app", sizeId: "small", error: null, createdAt: 1, updatedAt: 1,
    stages: [stage("computer", "done"), stage("join", "done"), stage("clone", "done"), stage("lane", "running"), stage("agent", "pending")],
    ...over,
  } as unknown as CloudLaunchRecord;
}

const NEW_COMPUTER = { ...COMPUTER, key: "remote:box2:p1", targetId: "box2" };

let computers = [{ id: "box-1", metadata: { ade_machine_key: "k1" } }];

function host(
  cloud: Partial<CloudApiClient>,
  brainGet: () => ChatLaunchSnapshot | null,
  queueMessage = vi.fn(),
  overrides: Partial<CloudChatLaunchDeps["brain"]> = {},
) {
  const brain = {
    get: vi.fn(async () => brainGet()),
    queueMessage,
    list: vi.fn(async () => []),
    onEvent: vi.fn(() => () => {}),
    ...overrides,
  };
  return createCloudChatLaunches({
    cloud: () => cloud as CloudApiClient,
    computers: async () => computers,
    connect: async (machineKey: string) => (machineKey === "k1" ? COMPUTER : NEW_COMPUTER).targetId,
    projectOn: async (targetId: string) => (targetId === COMPUTER.targetId ? COMPUTER : NEW_COMPUTER),
    brain,
    readImage: vi.fn(),
    stageFile: vi.fn(),
  } as unknown as CloudChatLaunchDeps);
}

const START = {
  kind: "chat", mode: "foreground", launchId: LAUNCH_ID, laneId: LAUNCH_ID, laneName: "Fix it", prompt: "Fix it", modelId: "claude-sonnet-5-6", provider: "claude",
  chat: { create: { laneId: LAUNCH_ID, provider: "claude", model: "claude-sonnet-5-6", modelId: "claude-sonnet-5-6" }, message: { text: "Fix it" } },
  cloud: { sizeId: "small", originUrl: ORIGIN },
} as unknown as Parameters<ReturnType<typeof createCloudChatLaunches>["chatLaunch"]["start"]>[0];

describe("cloud launches in a browser tab", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    computers = [{ id: "box-1", metadata: { ade_machine_key: "k1" } }];
  });
  afterEach(() => { vi.useRealTimers(); });

  function failedCli(): CloudLaunchRecord {
    return serverRecord({
      kind: "lane", machineKey: "k1", state: "failed", retainedCliSignIn: { provider: "codex" },
      request: {
        kind: "lane", launchId: LAUNCH_ID, lane: { id: LAUNCH_ID, name: "Fix it" },
        sizeId: "small", project: { origin: ORIGIN },
        cli: { provider: "codex", modelId: "test-model", prompt: START.prompt },
      },
    });
  }

  it("follows another device's Retry through the gap between computers without transferring the login", async () => {
    const original = failedCli();
    let server = original;
    const done: ChatLaunchSnapshot = {
      ...foundLaunchSnapshot(original)!, cloud: undefined, phase: "completed",
      sessionId: LAUNCH_ID, agentStarted: true, sessionCreated: true, laneCreated: true,
    };
    const launches = host({
      launchStatus: async () => server, activeLaunches: async () => ({ launches: [server] }),
    } as unknown as Partial<CloudApiClient>, () => done);
    const get = () => launches.chatLaunch.get({ launchId: LAUNCH_ID }, TAB);
    try {
      await launches.find(TAB);
      server = { ...original, instanceId: "box-2", machineKey: "k2", updatedAt: 2 };
      expect((await get())?.cloud?.instanceId).toBe("box-1");
      server = { ...server, state: "making", instanceId: null, machineKey: null, retainedCliSignIn: undefined, updatedAt: 3 };
      const moving = await get();
      expect(moving).toMatchObject({ phase: "running", cloud: { instanceId: null, machineKey: null, binding: null } });
      expect(moving?.cloud?.retainedCliSignIn).toBeUndefined();
      server = { ...server, state: "running", instanceId: "box-2", machineKey: "k2", updatedAt: 4 };
      await vi.advanceTimersByTimeAsync(SERVER_LAUNCH_POLL_MS * 2);
      expect(launches.held(TAB)[0]).toMatchObject({
        phase: "completed", sessionId: LAUNCH_ID, cloud: { instanceId: "box-2", binding: { key: NEW_COMPUTER.key } },
      });
    } finally {
      launches.dispose();
    }
  });

  it("follows an acknowledged claim after a lost resume reply without replaying it or restoring stale sign-in", async () => {
    const original = failedCli();
    let server = original;
    const resume = vi.fn(async () => { throw new Error("reply lost"); });
    const brainGet = vi.fn(() => null);
    const launches = host({
      launchStatus: async () => server, activeLaunches: async () => ({ launches: [server] }),
    } as unknown as Partial<CloudApiClient>, brainGet, undefined, { resumeCloudCliSignIn: resume });
    const proceed = () => launches.chatLaunch.resumeCloudCliSignIn!({ launchId: LAUNCH_ID, laneId: LAUNCH_ID, instanceId: "box-1" }, COMPUTER);
    try {
      await launches.find(TAB);
      await expect(proceed()).rejects.toThrow();
      const claimed = { ...original, state: "running" as const, retainedCliSignIn: undefined, cliSignInResumedAt: 2, updatedAt: 2 };
      server = claimed;
      const card = await launches.chatLaunch.get({ launchId: LAUNCH_ID }, TAB);
      expect(card).toMatchObject({ phase: "running", sessionId: null, error: null });
      expect(card?.cloud?.retainedCliSignIn).toBeUndefined();
      await expect(proceed()).rejects.toThrow();
      server = { ...original, updatedAt: 3 };
      await vi.advanceTimersByTimeAsync(SERVER_LAUNCH_POLL_MS);
      expect(launches.held(TAB)[0]?.phase).toBe("running");
      server = { ...claimed, state: "done", sessionId: LAUNCH_ID, updatedAt: 4 };
      await vi.advanceTimersByTimeAsync(SERVER_LAUNCH_POLL_MS);
      expect(launches.held(TAB)[0]).toMatchObject({ phase: "completed", sessionId: LAUNCH_ID });
      expect(resume).toHaveBeenCalledTimes(1);
      expect(brainGet).not.toHaveBeenCalled();
    } finally {
      launches.dispose();
    }
  });

  it.each(["started", "found"])("keeps a %s CLI in Work through a late timeout report and hands off the same computer again", async (source) => {
    const provider = source === "started" ? "claude" : "codex";
    const cli = { provider, modelId: "test-model", prompt: START.prompt };
    let server = serverRecord({
      kind: "lane", machineKey: "k1",
      request: {
        kind: "lane", launchId: LAUNCH_ID, cli, lane: { id: LAUNCH_ID, name: "Fix it" },
        sizeId: "small", project: { origin: ORIGIN },
      },
    });
    const running: ChatLaunchSnapshot = { ...foundLaunchSnapshot(server)!, cloud: undefined, sequence: 7, laneCreated: true };
    const failed: ChatLaunchSnapshot = { ...running, phase: "failed", sequence: 8, error: CLOUD_LAUNCH_SIGN_IN_TIMED_OUT };
    const done: ChatLaunchSnapshot = { ...running, phase: "completed", sequence: 10, agentStarted: true, sessionCreated: true, sessionId: LAUNCH_ID };
    const streams: Array<(launch: ChatLaunchSnapshot) => void> = [];
    const off = vi.fn();
    const launchStatus = vi.fn(async () => server);
    const resume = vi.fn(async () => {
      // The old stream can see the session before the reply comes back.
      streams[0]!(done);
      return done;
    });
    const launches = host({
      startLaunch: async () => server, launchStatus, activeLaunches: async () => ({ launches: [server] }),
      launchMessages: async () => ({ messages: [] }),
    } as unknown as Partial<CloudApiClient>, () => running, undefined, {
      onEvent: (send) => {
        streams.push((launch) => send({ type: "launch-updated", launch }));
        return off;
      },
      resumeCloudCliSignIn: resume,
    });
    const card = () => launches.held(TAB)[0]!;
    try {
      if (source === "found") await launches.find(TAB);
      else await launches.chatLaunch.start({ ...START, ...cli, kind: "cli", chat: undefined }, TAB);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(card().cloud?.handedOff).toBe(true);
      launchStatus.mockClear();
      server = { ...server, state: "waiting_for_sign_in", updatedAt: 2 };
      streams[0]!(failed);
      streams[0]!(failed);
      streams[0]!(running);
      await vi.advanceTimersByTimeAsync(0);
      expect(isCloudCliSignInLaunch(card())).toBe(true);
      expect(card().cloud?.retainedCliSignIn).toBeUndefined();
      expect(launchStatus).toHaveBeenCalledTimes(1);

      server = { ...server, state: "failed", updatedAt: 3, error: failed.error, retainedCliSignIn: { provider } };
      await vi.advanceTimersByTimeAsync(SERVER_LAUNCH_POLL_MS);
      expect(card()).toMatchObject({ phase: "failed", laneCreated: true, cloud: { retainedCliSignIn: { provider } } });
      expect(launchStatus).toHaveBeenCalledTimes(2);
      const before = card().sequence;
      const proceed = () => launches.chatLaunch.resumeCloudCliSignIn!({ launchId: LAUNCH_ID, laneId: LAUNCH_ID, instanceId: "box-1" }, COMPUTER);
      const result = proceed();
      await expect(proceed()).rejects.toThrow();
      const resumed = await result;
      expect(resume).toHaveBeenCalledTimes(1);
      expect(resumed).toMatchObject({ phase: "completed", laneCreated: true, sessionId: LAUNCH_ID, agentStarted: true,
        cloud: { handedOff: true, binding: { key: COMPUTER.key } } });
      expect(resumed.cloud?.retainedCliSignIn).toBeUndefined();
      expect(resumed.sequence).toBeGreaterThan(before);
      expect(off).toHaveBeenCalledTimes(1);
      streams[0]!({ ...done, sequence: 99, laneName: "Stale" });
      streams[1]!(failed);
      streams[1]!(done);
      expect(card()).toEqual(resumed);
      streams[1]!({ ...done, sequence: 11, laneName: "Renamed" });
      expect(card().laneName).toBe("Renamed");
    } finally {
      launches.dispose();
    }
  });

  it("follows a launch the server calls running until its chat is there", async () => {
    // The computer reports `running` well before it names the chat.
    let server = serverRecord({});
    let brain: ChatLaunchSnapshot | null = null;
    const launchStatus = vi.fn(async () => server);
    const launches = host({ startLaunch: vi.fn(async () => server), launchStatus, activeLaunches: async () => ({ launches: [] }) } as unknown as Partial<CloudApiClient>, () => brain);
    const seen: ChatLaunchSnapshot[] = [];
    launches.chatLaunch.onEvent((event: ChatLaunchEvent) => { if (event.type === "launch-updated") seen.push(event.launch); }, TAB);

    const started = await launches.chatLaunch.start(START, TAB);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(seen.at(-1)).toMatchObject({ phase: "running", sessionCreated: false });

    brain = { ...started, cloud: undefined, sequence: 7, phase: "completed", laneCreated: true, sessionCreated: true, agentStarted: true } as unknown as ChatLaunchSnapshot;
    server = serverRecord({ sessionId: LAUNCH_ID, updatedAt: 2 });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(seen.at(-1)).toMatchObject({ phase: "completed", sessionCreated: true, cloud: { binding: { key: COMPUTER.key } } });

    // An ended launch is not read again.
    const reads = launchStatus.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(launchStatus).toHaveBeenCalledTimes(reads);
    launches.dispose();
  });

  it("gives the server the messages typed during the setup, so a closed tab doesn't lose them and no message is sent twice", async () => {
    const addLaunchMessage = vi.fn(async (_launchId: string, message: { messageId: string; text: string }) => (
      { ...message, seq: 2, state: "queued", createdAt: 1, updatedAt: 1 }
    ));
    let accept!: (record: CloudLaunchRecord) => void;
    let server = serverRecord({ state: "joining" });
    let brain: ChatLaunchSnapshot | null = null;
    const toComputer = vi.fn(async (_message: { text: string }) => brain);
    const launches = host({
      startLaunch: () => new Promise<CloudLaunchRecord>((resolve) => { accept = resolve; }),
      launchStatus: vi.fn(async () => server),
      activeLaunches: async () => ({ launches: [] }),
      addLaunchMessage,
      launchMessages: vi.fn(async () => ({ messages: ["one", "two", "three"].map((text, index) => ({ messageId: text, text, seq: index + 2, state: "delivered" })) })),
    } as unknown as Partial<CloudApiClient>, () => brain, toComputer);
    // As the composer sends it: what it shows is the text itself.
    const type = (text: string) => launches.chatLaunch.queueMessage({ launchId: LAUNCH_ID, text, displayText: text, clientSendId: text }, TAB);
    const started = await launches.chatLaunch.start(START, TAB);

    // The server doesn't have the launch yet: the first message waits for it.
    await type("one");
    expect(addLaunchMessage).not.toHaveBeenCalled();
    accept(serverRecord({ state: "joining" }));
    await vi.advanceTimersByTimeAsync(100);
    await type("two");
    expect(addLaunchMessage.mock.calls).toEqual([
      [LAUNCH_ID, { messageId: "one", text: "one" }],
      [LAUNCH_ID, { messageId: "two", text: "two" }],
    ]);

    // The server keeps this one, and its answer is lost. The computer gets only what the server doesn't send itself.
    addLaunchMessage.mockRejectedValueOnce(new CloudApiError("DAEX Cloud can't be reached.", "network", 0));
    await type("three");
    brain = { ...started, cloud: undefined, sequence: 7, laneCreated: true, sessionCreated: true } as unknown as ChatLaunchSnapshot;
    server = serverRecord({ sessionId: LAUNCH_ID, updatedAt: 2 });
    await vi.advanceTimersByTimeAsync(20_000);
    await type("four");
    expect(toComputer.mock.calls.map(([message]) => message.text)).toEqual(["four"]);
    launches.dispose();
  });

  it.each(["was kept and still answers", "is deleted"])("sends a waiting message once to the new computer of another device's Retry, and never to the one before, which %s", async (before) => {
    const kept = before !== "is deleted";
    let server = serverRecord({});
    let brain: ChatLaunchSnapshot | null = null;
    const toComputer = vi.fn(async (_message: { text: string }, _computer: OpenProjectBinding): Promise<ChatLaunchSnapshot | null> => { throw new Error("The computer is busy."); });
    const launches = host({
      startLaunch: vi.fn(async () => server),
      launchStatus: vi.fn(async () => server),
      activeLaunches: async () => ({ launches: [server] }),
      launchMessages: vi.fn(async () => ({ messages: [] })),
    } as unknown as Partial<CloudApiClient>, () => brain, toComputer);
    const started = await launches.chatLaunch.start(START, TAB);
    const onComputer = (over: object) => ({ ...started, cloud: undefined, laneCreated: true, ...over }) as unknown as ChatLaunchSnapshot;
    brain = onComputer({ sequence: 7, phase: kept ? "failed" : "running" });
    await vi.advanceTimersByTimeAsync(20_000);
    await launches.chatLaunch.queueMessage({ launchId: LAUNCH_ID, text: "more", clientSendId: "more" }, TAB);
    expect(toComputer).toHaveBeenCalled();

    // The Retry has no computer yet.
    toComputer.mockClear();
    toComputer.mockImplementation(async (_message, computer) => {
      if (!kept && computer.key === COMPUTER.key) throw new Error("The computer is gone.");
      return brain;
    });
    if (!kept) {
      brain = null;
      computers = [];
    }
    server = serverRecord({ state: "making", instanceId: null, stages: [], updatedAt: 2 });
    if (kept) await launches.chatLaunch.list(TAB);
    await vi.advanceTimersByTimeAsync(90_000);
    // Until this app sees the Retry it tries the computer it knows, and a deleted one takes nothing.
    if (kept) expect(toComputer).not.toHaveBeenCalled();
    expect(launches.held(TAB)).toMatchObject([{ phase: "running", cloud: { handedOff: false, binding: null }, queuedMessages: [{ id: "more" }] }]);

    // The new computer comes: it gets the message, once.
    toComputer.mockClear();
    computers = [...computers, { id: "box-2", metadata: { ade_machine_key: "k2" } }];
    server = serverRecord({ instanceId: "box-2", updatedAt: 3 });
    brain = onComputer({ sequence: 3, phase: "running" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(toComputer.mock.calls.map(([message, computer]) => [message.text, computer.key])).toEqual([["more", NEW_COMPUTER.key]]);
    expect(launches.held(TAB)).toMatchObject([{ queuedMessages: [] }]);
    launches.dispose();
  });

  it("keeps a launch whose computer can't be found, and one that misses a read of its computer, until the server ends it", async () => {
    let server = serverRecord({});
    let brain: ChatLaunchSnapshot | null = null;
    const startLaunch = vi.fn(async () => server);
    const launches = host({ startLaunch, launchStatus: vi.fn(async () => server), activeLaunches: async () => ({ launches: [] }), launchMessages: vi.fn(async () => ({ messages: [] })) } as unknown as Partial<CloudApiClient>, () => brain);
    const started = await launches.chatLaunch.start(START, TAB);
    const card = () => launches.held(TAB)[0];

    // Twenty minutes with no launch to find there: no failure.
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(card()).toMatchObject({ phase: "running", error: null, cloud: { handedOff: false, checking: true } });

    // Its project answers, and has no launch: the chat that the server names opens, and the setup is still followed.
    server = serverRecord({ sessionId: LAUNCH_ID, updatedAt: 2, stages: [{ id: "environment", status: "running" }, { id: "agent", status: "done" }] as never });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(card()).toMatchObject({ phase: "running", sessionCreated: true, agentStarted: true });

    // It answers: it is followed. Then it is silent, with its agent started and its setup still at work.
    brain = { ...started, cloud: undefined, sequence: 7, phase: "running", laneCreated: true, sessionCreated: true } as unknown as ChatLaunchSnapshot;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(card()).toMatchObject({ phase: "running", cloud: { handedOff: true, checking: false } });
    brain = null;
    await vi.advanceTimersByTimeAsync(90_000);
    expect(card()).toMatchObject({ phase: "running", cloud: { checking: true } });

    server = { ...server, state: "done", updatedAt: 3 } as CloudLaunchRecord;
    await vi.advanceTimersByTimeAsync(90_000);
    expect(card()).toMatchObject({ phase: "completed" });
    expect(startLaunch).toHaveBeenCalledTimes(1);
    launches.dispose();
  });

  it.each([
    ["finished", { state: "done", stages: [{ id: "agent", status: "done" }] }, "completed"],
    ["failed the same way", { state: "failed", error: "Lost.", stages: [{ id: "agent", status: "pending" }] }, "failed"],
  ])("takes the computer of another device's Retry that %s already, and nothing of the one before", async (_label, second, phase) => {
    let server = serverRecord({ state: "failed", error: "Lost.", computerDeleted: true, computerDeletedBy: "other", stages: [{ id: "agent", status: "pending" }] as never });
    const launches = host({ startLaunch: vi.fn(async () => server), launchStatus: vi.fn(async () => server), activeLaunches: async () => ({ launches: [server] }) } as unknown as Partial<CloudApiClient>, () => null);
    await launches.chatLaunch.start(START, TAB);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(launches.held(TAB)[0]).toMatchObject({ phase: "failed", cloud: { instanceId: "box-1", computerGone: true } });

    server = serverRecord({ ...second, instanceId: "box-2", updatedAt: 2 } as Partial<CloudLaunchRecord>);
    await launches.chatLaunch.list(TAB);
    await vi.advanceTimersByTimeAsync(5_000);
    const { cloud, ...card } = launches.held(TAB)[0]!;
    expect(card.phase).toBe(phase);
    expect(cloud).toMatchObject({ instanceId: "box-2", binding: null });
    expect(cloud!.computerGone ?? false).toBe(false);
    launches.dispose();
  });

  it("drops an account's launches at sign-out, and an answer for it that comes later", async () => {
    let answer!: (list: { launches: unknown[] }) => void;
    const launchStatus = vi.fn(async () => serverRecord({}));
    const launches = host({
      startLaunch: vi.fn(async () => serverRecord({})),
      launchStatus,
      activeLaunches: () => new Promise((resolve) => { answer = resolve; }),
    } as unknown as Partial<CloudApiClient>, () => null);
    const events: ChatLaunchEvent[] = [];
    launches.chatLaunch.onEvent((event: ChatLaunchEvent) => { events.push(event); }, TAB);

    await launches.chatLaunch.start(START, TAB);
    const list = launches.chatLaunch.list(TAB);
    launches.reset();
    expect(events.at(-1)).toEqual({ type: "launch-removed", launchId: LAUNCH_ID });

    launchStatus.mockClear();
    answer({ launches: [{ launchId: "late", kind: "chat", state: "running", projectOrigin: "github.com/acme/app" }] });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await list).toEqual([]);
    expect(launchStatus).not.toHaveBeenCalled();
    launches.dispose();
  });

  it("opens directly via server.sessionId fallback when brain.get stays null after the server reports done", async () => {
    let server = serverRecord({ state: "running", sessionId: null });
    const onChatOpened = vi.fn();
    const brain = {
      get: vi.fn(async () => null),
      queueMessage: vi.fn(),
      list: vi.fn(async () => []),
      onEvent: vi.fn(() => () => {}),
    };
    const launches = createCloudChatLaunches({
      cloud: () => ({
        startLaunch: vi.fn(async () => server),
        launchStatus: vi.fn(async () => server),
        activeLaunches: async () => ({ launches: [] }),
        launchMessages: vi.fn(async () => ({ messages: [] })),
      }) as unknown as CloudApiClient,
      computers: async () => computers,
      connect: async () => COMPUTER.targetId,
      projectOn: async () => COMPUTER,
      brain,
      readImage: vi.fn(),
      stageFile: vi.fn(),
      onChatOpened,
    } as unknown as CloudChatLaunchDeps);
    const seen: ChatLaunchSnapshot[] = [];
    launches.chatLaunch.onEvent((event: ChatLaunchEvent) => { if (event.type === "launch-updated") seen.push(event.launch); }, TAB);

    await launches.chatLaunch.start(START, TAB);
    server = serverRecord({ state: "done", sessionId: "chat-direct-1", updatedAt: 2 });
    await vi.advanceTimersByTimeAsync(20_000);

    expect(seen.at(-1)).toMatchObject({
      phase: "completed",
      sessionCreated: true,
      sessionId: "chat-direct-1",
      cloud: { binding: { key: COMPUTER.key } },
    });
    expect(onChatOpened).toHaveBeenCalledWith(expect.objectContaining({ outcome: "opened" }));
    launches.dispose();
  });
});
