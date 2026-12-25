import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createCloudLaneLaunchBrainHost,
  setCloudLaneLaunchParents,
  setCloudLaneLaunchTransport,
} from "../../../../desktop/src/main/services/adeCloud/cloudLaneLaunchBrainHost";
import { readCloudParentGrant } from "../../../../desktop/src/main/services/adeCloud/cloudLaunchParentGrant";
import {
  configureExternalChatStore,
  rememberChildWakeToken,
  rememberExternalChat,
  type ExternalChildPendingInputEvent,
  type ExternalParentWake,
} from "../../../../desktop/src/main/services/chat/externalChats";
import type { ChatLaunchArgs } from "../../../../desktop/src/shared/types";
import { createCloudLaunchCancel } from "./cloudLaunchCancel";
import { createCloudLaunchParents } from "./cloudLaunchParents";
import { createCrossScopeChats, type CrossScopeChatsDeps } from "./crossScopeChats";

/**
 * A chat here starts one on DAEX Cloud, whose computer does not exist yet.
 * Two brains, each with its own state, joined by a road that carries JSON as
 * the machine bridge does.
 */
const LAUNCH = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e";
const PARENT = "lead-1";
const FOREIGN_PARENT = `remote:device-here:${PARENT}`;

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cloud-parents-"));
  configureExternalChatStore(path.join(dir, "external-chats.json"));
});
afterEach(() => {
  setCloudLaneLaunchParents(null);
  setCloudLaneLaunchTransport(null);
  configureExternalChatStore(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

function brain(name: string, chatId: string, deps: Partial<CrossScopeChatsDeps>) {
  const chat = {
    permissionLevelOf: (id: string) => (id === chatId ? "auto-edit" : null),
    deliverExternalChildCompletion: vi.fn(async (_wake: Record<string, unknown>) => "delivered"),
    receiveExternalChildPendingInput: vi.fn((_event: ExternalChildPendingInputEvent) => undefined),
    respondToInput: vi.fn(async (_args: Record<string, unknown>) => undefined),
    noteExternalParentUnreachable: vi.fn(),
    notifyRemoteChildSpawned: vi.fn(() => true),
  };
  const runtime = { agentChatService: chat, sessionService: { get: () => ({}) } };
  const stateDir = path.join(dir, name);
  const service = createCrossScopeChats({
    projectRegistry: { list: () => [{ projectId: name, rootPath: `/projects/${name}` }] },
    scopeRegistry: {
      get: async () => ({ runtime: runtime as never }),
      getIfBooted: () => Promise.resolve({ runtime: runtime as never }),
      isOpenBlocked: () => false,
    },
    personalChatScope: null,
    stateDir,
    ...deps,
  });
  return { chat, service, stateDir };
}

/** The parent's brain and the new computer's, each reaching the other by account machine key. */
function machines() {
  const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
  const refused: string[] = [];
  const here = brain("here", PARENT, {
    thisMachineKey: () => "key-here",
    deliverRemoteCard: async (machineKey, payload) => machineKey === "key-cloud" ? await cloud.service.acceptRemoteWake(wire(payload)) : "failed",
  });
  const toHere = async (machineKey: string, payload: unknown) => {
    const answer = machineKey === "key-here" ? await here.service.acceptRemoteWake(wire(payload)) : "failed" as const;
    if (answer !== "delivered") refused.push(answer);
    return answer;
  };
  const cloud = brain("cloud", LAUNCH, { thisMachineKey: () => "key-cloud", deliverRemote: toHere, deliverRemoteCard: toHere });
  const parents = createCloudLaunchParents({
    chats: here.service,
    thisMachine: async () => ({ deviceId: "device-here", machineKey: "key-here", name: "MacBook" }),
  });
  return { here, cloud, parents, refused };
}

const launchArgs = (): ChatLaunchArgs => ({
  kind: "chat",
  mode: "background",
  launchId: LAUNCH,
  prompt: "Fix the restore",
  laneName: "Fix the restore",
  cloud: { sizeId: "small" },
  chat: {
    create: { provider: "codex", model: "gpt-5.6-sol", orchestrationParentSessionId: PARENT, spawnKind: "subagent" },
    message: { text: "Fix the restore" },
  },
} as unknown as ChatLaunchArgs);

async function linkedPair() {
  const pair = machines();
  const link = await pair.parents.link({ launchId: LAUNCH, parentChatSessionId: PARENT, permissionLevel: "auto-edit", args: launchArgs() });
  link!.started({ launchId: LAUNCH, laneId: "lane-1", laneName: "Fix the restore", title: "Fix the restore", phase: "running" } as never);
  // What the new computer's brain records from the launch (`cloudBootLaunch.ts`).
  rememberExternalChat(FOREIGN_PARENT, { scope: null, machineKey: link!.grant.machineKey, machineName: "MacBook", permissionLevel: "auto-edit" });
  rememberChildWakeToken(LAUNCH, link!.grant.wakeToken);
  return { ...pair, link: link! };
}

const report = (): ExternalParentWake => ({
  parentSessionId: FOREIGN_PARENT,
  childSessionId: LAUNCH,
  childTitle: "Fix the restore",
  childProvider: "codex",
  spawnKind: "subagent",
  resultStatus: "completed",
  summary: "done",
  spawnCompletion: { childSessionId: LAUNCH, childTitle: "Fix the restore", spawnKind: "subagent", status: "completed", childTurnId: "turn-1" },
  wakeText: "Your subagent finished",
  childProjectRoot: "/projects/cloud",
});

it("a chat started on a computer that did not exist yet reports to its parent, and only with its own token", async () => {
  const { here, cloud } = await linkedPair();
  expect(here.service.remoteChild(LAUNCH)?.machineKey).toBeNull();

  const forged = { parentChatSessionId: PARENT, wakeToken: "not-the-token-it-was-given", fromMachineKey: "key-evil", wake: report() };
  expect(await here.service.acceptRemoteWake(forged)).toBe("refused");
  expect(here.service.remoteChild(LAUNCH)?.machineKey).toBeNull();

  expect(cloud.service.router.route(report())).toBe(true);
  await cloud.service.pump();
  expect(here.chat.deliverExternalChildCompletion).toHaveBeenCalledTimes(1);
  expect(here.chat.deliverExternalChildCompletion.mock.calls[0]![0]).toMatchObject({ parentSessionId: PARENT, childSessionId: LAUNCH });
  // The report said where it came from, and a restarted brain still knows.
  expect(here.service.remoteChild(LAUNCH)?.machineKey).toBe("key-cloud");
  const kept = JSON.parse(fs.readFileSync(path.join(here.stateDir, "remote-children.json"), "utf8"));
  expect(kept).toEqual([expect.objectContaining({ childSessionId: LAUNCH, machineKey: "key-cloud", cloud: true })]);
});

it("a question on the cloud computer opens in the parent, is answered there, and closes there", async () => {
  const { here, cloud, refused } = await linkedPair();
  const card: ExternalChildPendingInputEvent = {
    kind: "open",
    parentSessionId: FOREIGN_PARENT,
    childSessionId: LAUNCH,
    childProjectRoot: "/projects/cloud",
    childItemId: "ask-1",
    childTurnId: "turn-2",
    eventKind: "tool_call",
    description: "Which branch?",
    request: {
      requestId: "ask-1", source: "codex", kind: "question", allowsFreeform: true, blocking: true, canProceedWithoutAnswer: false,
      questions: [{ id: "q", question: "Which branch?" }],
    } as never,
  };
  cloud.service.router.mirrorChildPendingInput!(card);
  await vi.waitFor(() => expect(here.chat.receiveExternalChildPendingInput).toHaveBeenCalledTimes(1));
  expect(here.chat.receiveExternalChildPendingInput.mock.calls[0]![0]).toMatchObject({ kind: "open", parentSessionId: PARENT, childItemId: "ask-1" });
  // No folder of the other computer comes along, and a restarted parent runtime can read the card again.
  expect(here.service.router.collectExternalChildPendingInputs!(PARENT)).toEqual([expect.objectContaining({ childItemId: "ask-1", childProjectRoot: "" })]);

  // The report of its turn before, sent again while a Lead held it, leaves the new question open.
  cloud.service.router.route(report());
  await cloud.service.pump();
  expect(here.chat.deliverExternalChildCompletion).toHaveBeenCalledTimes(1);
  expect(here.service.router.collectExternalChildPendingInputs!(PARENT)).toHaveLength(1);

  const answer = { childProjectRoot: "", childSessionId: LAUNCH, childItemId: "ask-1", response: { sessionId: PARENT, itemId: "mirrored", answers: { q: "main" } } };
  await expect(here.service.router.respondToExternalChildPendingInput!({ ...answer, unattributed: true })).rejects.toThrow(/Only the person/);
  // An agent that is slow to take the answer can still refuse it: the card stays, and a second try joins the first.
  let refuse!: (error: Error) => void;
  cloud.chat.respondToInput.mockImplementationOnce(() => new Promise<never>((_resolve, reject) => { refuse = reject; }));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const slow = expect(here.service.router.respondToExternalChildPendingInput!(answer)).rejects.toThrow(/not confirmed your answer yet/);
    await vi.advanceTimersByTimeAsync(10_000);
    await slow;
  } finally {
    vi.useRealTimers();
  }
  expect(here.service.router.collectExternalChildPendingInputs!(PARENT)).toHaveLength(1);
  const again = expect(here.service.router.respondToExternalChildPendingInput!(answer)).rejects.toThrow(/refused it/);
  await new Promise((resolve) => setImmediate(resolve));
  refuse(new Error("The agent refused it."));
  await again;
  expect(cloud.chat.respondToInput).toHaveBeenCalledTimes(1);
  cloud.chat.respondToInput.mockClear();

  await here.service.router.respondToExternalChildPendingInput!(answer);
  expect(cloud.chat.respondToInput.mock.calls).toEqual([[{ sessionId: LAUNCH, itemId: "ask-1", answers: { q: "main" } }]]);
  // Nobody but the brain that started the chat may answer for the person.
  expect(await cloud.service.acceptRemoteWake({ parentChatSessionId: PARENT, wakeToken: "guessed-token-value", cardAnswer: { childSessionId: LAUNCH, childItemId: "ask-1", response: { decision: "accept" } } })).toBe("refused");
  expect(cloud.chat.respondToInput).toHaveBeenCalledTimes(1);

  cloud.service.router.mirrorChildPendingInput!({ kind: "resolved", parentSessionId: FOREIGN_PARENT, childSessionId: LAUNCH, childItemId: "ask-1", resolution: "accepted" });
  await vi.waitFor(() => expect(here.chat.receiveExternalChildPendingInput).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "resolved", resolution: "accepted" })));
  expect(here.service.router.collectExternalChildPendingInputs!(PARENT)).toEqual([]);
  expect(refused).toEqual([]);
});

it("a Lead made a scout keeps the child it started elsewhere: counted while at work, and reported to the scout after a restart", async () => {
  const { here, cloud } = await linkedPair();
  expect(here.service.router.countActiveRemoteChildren!(PARENT)).toBe(1);

  expect(here.service.rebindRemoteChildrenParent(PARENT, "scout-1", { kind: "bots" })).toBe(1);
  expect(here.service.countActiveRemoteChildren(PARENT)).toBe(0);
  expect(here.service.countActiveRemoteChildren("scout-1")).toBe(1);

  // The brain restarts. The child still names the chat that started it, which is gone.
  const scout = { permissionLevelOf: (id: string) => (id === "scout-1" ? "full-auto" : null), deliverExternalChildCompletion: vi.fn(async () => "delivered") };
  const scouts = Promise.resolve({ agentChatService: scout } as never);
  const restarted = brain("here", "nobody", {
    botsScope: { stateRoot: "/bots", runtimeForDelivery: () => scouts, peekRuntime: () => null },
  });
  const { parentSessionId: _p, childProjectRoot: _r, ...wake } = report();
  const sent = { parentChatSessionId: PARENT, wakeToken: here.service.remoteChild(LAUNCH)!.wakeToken, wake };
  expect(await restarted.service.acceptRemoteWake({ ...sent, parentChatSessionId: "someone-else" })).toBe("refused");
  expect(await restarted.service.acceptRemoteWake({ ...sent, wake: { ...wake, routeQuietly: true, spawnCompletion: { ...wake.spawnCompletion, quietProgress: true } } })).toBe("delivered");
  expect(restarted.service.countActiveRemoteChildren("scout-1")).toBe(1);
  expect(await restarted.service.acceptRemoteWake(sent)).toBe("delivered");
  expect(scout.deliverExternalChildCompletion).toHaveBeenLastCalledWith(expect.objectContaining({ parentSessionId: "scout-1", childSessionId: LAUNCH }));
  expect(restarted.service.countActiveRemoteChildren("scout-1")).toBe(0);
  cloud.service.stop();
});

it("the launch carries the parent's grant to the computer, and one that ends before its agent ran is reported", async () => {
  const { here, parents } = machines();
  setCloudLaneLaunchParents(parents);
  setCloudLaneLaunchTransport({ call: async () => ({ result: {} }) });
  const recordsDir = path.join(dir, "launches");
  const logger = { info: () => {}, warn: () => {} };
  // No cloud client at all: the launch fails at its first step.
  const host = createCloudLaneLaunchBrainHost({ base: { logger, client: () => null } as never, recordsDir, logger });
  const start = (launchId: string, parent: string) => {
    const args = launchArgs();
    args.launchId = launchId;
    args.chat!.create.orchestrationParentSessionId = parent;
    return host.start({ args, originUrl: "https://github.com/example/app.git", madeByChat: PARENT, caller: { chatSessionId: PARENT, permissionLevel: "auto-edit" } });
  };
  const sent = (launchId: string) => {
    const file = path.join(recordsDir, `${launchId}.json`);
    return { mode: fs.statSync(file).mode & 0o777, launch: JSON.parse(fs.readFileSync(file, "utf8")).launch };
  };

  await start(LAUNCH, PARENT);
  const { mode, launch } = sent(LAUNCH);
  expect(readCloudParentGrant(launch)).toMatchObject({ parentSessionId: FOREIGN_PARENT, machineKey: "key-here", permissionLevel: "auto-edit", spawnKind: "subagent" });
  if (process.platform !== "win32") expect(mode).toBe(0o600);
  expect(here.chat.notifyRemoteChildSpawned).toHaveBeenCalledTimes(1);

  await vi.waitFor(() => expect(here.chat.deliverExternalChildCompletion).toHaveBeenCalledTimes(1));
  expect(here.chat.deliverExternalChildCompletion.mock.calls[0]![0]).toMatchObject({ parentSessionId: PARENT, childSessionId: LAUNCH, resultStatus: "failed" });

  // A chat may give a child only to itself.
  const other = "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f";
  await start(other, "someone-else");
  expect(readCloudParentGrant(sent(other).launch)).toBeNull();
  expect(sent(other).launch.chat.create.orchestrationParentSessionId).toBeUndefined();
});

it("leaves no durable phantom working child when start() fails preflight, and restores working: true durably when a failed launch is retried", async () => {
  const { here, parents } = machines();
  setCloudLaneLaunchParents(parents);
  setCloudLaneLaunchTransport({ call: async () => ({ result: {} }) });
  const recordsDir = path.join(dir, "launches-durability");
  const logger = { info: () => {}, warn: () => {} };

  // (a) gitPreflight throws inside service.start() after parents.link(): must not leave working: true or any phantom row.
  let allowPreflight = false;
  let blockCreate: (() => void) | undefined;
  let createCalls = 0;
  const host = createCloudLaneLaunchBrainHost({
    base: {
      logger,
      client: () => {
        createCalls += 1;
        if (createCalls === 1) return null;
        return {
          createComputer: () => new Promise<never>((_resolve, reject) => {
            blockCreate = () => reject(new Error("stopped in test"));
          }),
        } as never;
      },
    } as never,
    recordsDir,
    logger,
    gitPreflight: async () => (allowPreflight
      ? { ok: true, via: "public" as const }
      : { ok: false, reason: "none" as const, message: "Connect GitHub before launching a private repo." }),
  });

  const failedStartId = "4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f7a";
  const failedArgs = launchArgs();
  failedArgs.launchId = failedStartId;
  await expect(host.start({
    args: failedArgs,
    originUrl: "https://github.com/example/private.git",
    madeByChat: PARENT,
    caller: { chatSessionId: PARENT, permissionLevel: "auto-edit" },
  })).rejects.toThrow(/Connect GitHub/);
  expect(here.service.countActiveRemoteChildren(PARENT)).toBe(0);
  expect(here.service.remoteChild(failedStartId)).toBeNull();
  const childrenFile = path.join(here.stateDir, "remote-children.json");
  expect(fs.existsSync(childrenFile)).toBe(false);

  // (b) A launch that starts, fails (working cleared to 0), and is then retried restores working: true durably.
  allowPreflight = true;
  await host.start({
    args: launchArgs(),
    originUrl: "https://github.com/example/app.git",
    madeByChat: PARENT,
    caller: { chatSessionId: PARENT, permissionLevel: "auto-edit" },
  });
  await vi.waitFor(() => expect(here.chat.deliverExternalChildCompletion).toHaveBeenCalledTimes(1));
  expect(here.service.countActiveRemoteChildren(PARENT)).toBe(0);
  const afterFail = JSON.parse(fs.readFileSync(childrenFile, "utf8")) as Array<{ childSessionId: string; working?: boolean }>;
  expect(afterFail).toEqual([expect.objectContaining({ childSessionId: LAUNCH })]);
  expect(afterFail[0]?.working).toBeUndefined();

  // Retrying the same failed launch via host.start() transitions phase back to "running" and restores working: true.
  await host.start({
    args: launchArgs(),
    originUrl: "https://github.com/example/app.git",
    madeByChat: PARENT,
    caller: { chatSessionId: PARENT, permissionLevel: "auto-edit" },
  });
  expect(here.service.countActiveRemoteChildren(PARENT)).toBe(1);
  const afterRetryDisk = JSON.parse(fs.readFileSync(childrenFile, "utf8")) as Array<{ childSessionId: string; working?: boolean }>;
  expect(afterRetryDisk).toEqual([expect.objectContaining({ childSessionId: LAUNCH, working: true })]);
  const reloaded = brain("here", PARENT, { stateDir: here.stateDir });
  expect(reloaded.service.countActiveRemoteChildren(PARENT)).toBe(1);
  if (blockCreate) blockCreate();
});

it("deterministically closes a remote mirrored card after child restart/sleep on delivered answer (redacting secrets) or forward turn end while keeping pending answers open", async () => {
  const { here, cloud } = await linkedPair();
  const openCard = (childItemId: string, childTurnId: string): ExternalChildPendingInputEvent => ({
    kind: "open",
    parentSessionId: FOREIGN_PARENT,
    childSessionId: LAUNCH,
    childProjectRoot: "/projects/cloud",
    childItemId,
    childTurnId,
    eventKind: "tool_call",
    description: "Proceed?",
    request: {
      requestId: childItemId, source: "codex", kind: "question", allowsFreeform: true, blocking: true, canProceedWithoutAnswer: false,
      questions: [
        { id: "q", question: "Proceed?" },
        { id: "api_key", question: "API key?", isSecret: true },
      ],
    } as never,
  });

  // Case 1: Child restarts/sleeps (respondToInput settles without pushing a "resolved" card back).
  cloud.service.router.mirrorChildPendingInput!(openCard("ask-restart", "opaque-turn-alpha"));
  await vi.waitFor(() => expect(here.service.router.collectExternalChildPendingInputs!(PARENT)).toHaveLength(1));
  await here.service.router.respondToExternalChildPendingInput!({
    childProjectRoot: "",
    childSessionId: LAUNCH,
    childItemId: "ask-restart",
    response: {
      sessionId: PARENT,
      itemId: "mirrored",
      decision: "accept",
      answers: { q: "yes", api_key: "sk-remote-secret-value" },
    },
  });
  // Even with no "resolved" push from the child, the card is deterministically closed on the Lead
  // with `isSecret: true` answers stripped before touching the durable transcript.
  expect(here.service.router.collectExternalChildPendingInputs!(PARENT)).toEqual([]);
  const acceptedEvent = here.chat.receiveExternalChildPendingInput.mock.calls.at(-1)![0] as Record<string, unknown>;
  expect(acceptedEvent).toMatchObject({
    kind: "resolved",
    parentSessionId: PARENT,
    childSessionId: LAUNCH,
    childItemId: "ask-restart",
    resolution: "accepted",
    answers: { q: "yes" },
  });
  expect(acceptedEvent.answers).not.toHaveProperty("api_key");

  // Case 1b: Decline/cancel must never attach answers on deterministic close.
  cloud.service.router.mirrorChildPendingInput!(openCard("ask-decline", "opaque-turn-beta"));
  await vi.waitFor(() => expect(here.service.router.collectExternalChildPendingInputs!(PARENT)).toHaveLength(1));
  await here.service.router.respondToExternalChildPendingInput!({
    childProjectRoot: "",
    childSessionId: LAUNCH,
    childItemId: "ask-decline",
    response: {
      sessionId: PARENT,
      itemId: "mirrored",
      decision: "decline",
      answers: { q: "no", api_key: "sk-declined-secret" },
    },
  });
  expect(here.service.router.collectExternalChildPendingInputs!(PARENT)).toEqual([]);
  const declinedEvent = here.chat.receiveExternalChildPendingInput.mock.calls.at(-1)![0] as Record<string, unknown>;
  expect(declinedEvent).toMatchObject({
    kind: "resolved",
    parentSessionId: PARENT,
    childSessionId: LAUNCH,
    childItemId: "ask-decline",
    resolution: "declined",
  });
  expect(declinedEvent).not.toHaveProperty("answers");

  // Case 2: Slow answer returns "pending" (stays open!), then child settles on a new opaque turnId and reports completion.
  cloud.service.router.mirrorChildPendingInput!(openCard("ask-slow", "turn-old"));
  await vi.waitFor(() => expect(here.service.router.collectExternalChildPendingInputs!(PARENT)).toHaveLength(1));
  let resolveSlow!: () => void;
  cloud.chat.respondToInput.mockImplementationOnce(() => new Promise<undefined>((resolve) => {
    resolveSlow = () => resolve(undefined);
  }));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const slow = expect(here.service.router.respondToExternalChildPendingInput!({
      childProjectRoot: "",
      childSessionId: LAUNCH,
      childItemId: "ask-slow",
      response: { sessionId: PARENT, itemId: "mirrored", answers: { q: "go" } },
    })).rejects.toThrow(/not confirmed your answer yet/);
    await vi.advanceTimersByTimeAsync(10_000);
    await slow;
  } finally {
    vi.useRealTimers();
  }
  expect(here.service.router.collectExternalChildPendingInputs!(PARENT)).toHaveLength(1);
  resolveSlow();
  // Child finishes a new turn `turn-new` (mismatched turnId) without pushing "resolved".
  const wakeNewTurn = report();
  wakeNewTurn.spawnCompletion = { ...wakeNewTurn.spawnCompletion, childTurnId: "turn-new" };
  cloud.service.router.route(wakeNewTurn);
  await cloud.service.pump();
  expect(here.service.router.collectExternalChildPendingInputs!(PARENT)).toEqual([]);

  // Case 3: Child machine restarts (empty remoteCardSender state) and resolves a card still open on the remote parent.
  cloud.service.router.mirrorChildPendingInput!(openCard("ask-post-restart", "turn-restart"));
  await vi.waitFor(() => expect(here.service.router.collectExternalChildPendingInputs!(PARENT)).toHaveLength(1));
  const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
  const restartedCloud = brain("cloud-restarted", LAUNCH, {
    thisMachineKey: () => "key-cloud",
    deliverRemoteCard: async (machineKey, payload) =>
      machineKey === "key-here" ? await here.service.acceptRemoteWake(wire(payload)) : "failed",
  });
  restartedCloud.service.router.mirrorChildPendingInput!({
    kind: "resolved",
    parentSessionId: FOREIGN_PARENT,
    childSessionId: LAUNCH,
    childItemId: "ask-post-restart",
    resolution: "cancelled",
  });
  await vi.waitFor(() => expect(here.chat.receiveExternalChildPendingInput).toHaveBeenLastCalledWith(
    expect.objectContaining({ kind: "resolved", childItemId: "ask-post-restart", resolution: "cancelled" }),
  ));
  expect(here.service.router.collectExternalChildPendingInputs!(PARENT)).toEqual([]);
  restartedCloud.service.stop();
  cloud.service.stop();
});

it("suppresses repeat pushes for live Leads and CTO/Scouts when accepted, and re-emits when cold/non-coordinator or after restart", async () => {
  const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
  let acceptsCards = false;
  // Raw `sessionService.get()` rows never carry `identityKey`; suppression must follow
  // `receiveExternalChildPendingInput`'s boolean return value, not `row.identityKey`.
  const parentRow = { id: PARENT, provider: "codex", lead: null };
  let totalCalls = 0;
  let acceptedCalls = 0;
  const makeParentRuntime = () => {
    const chat = {
      permissionLevelOf: (id: string) => (id === PARENT ? "auto-edit" : null),
      deliverExternalChildCompletion: vi.fn(async () => "delivered"),
      receiveExternalChildPendingInput: vi.fn((event: ExternalChildPendingInputEvent) => {
        if (event.kind !== "open") return true;
        totalCalls += 1;
        if (!acceptsCards) return false;
        acceptedCalls += 1;
        return true;
      }),
      respondToInput: vi.fn(async () => undefined),
      noteExternalParentUnreachable: vi.fn(),
      notifyRemoteChildSpawned: vi.fn(() => true),
    };
    return { chat, runtime: { agentChatService: chat, sessionService: { get: () => parentRow } } };
  };
  let currentParent = makeParentRuntime();
  const stateDir = path.join(dir, "promote-here");
  const hereService = createCrossScopeChats({
    projectRegistry: { list: () => [{ projectId: "here", rootPath: "/projects/here" }] },
    scopeRegistry: {
      get: async () => ({ runtime: currentParent.runtime as never }),
      getIfBooted: () => Promise.resolve({ runtime: currentParent.runtime as never }),
      isOpenBlocked: () => false,
    },
    personalChatScope: null,
    stateDir,
    thisMachineKey: () => "key-here",
  });
  const parents = createCloudLaunchParents({
    chats: hereService,
    thisMachine: async () => ({ deviceId: "device-here", machineKey: "key-here", name: "MacBook" }),
  });
  const link = await parents.link({ launchId: LAUNCH, parentChatSessionId: PARENT, permissionLevel: "auto-edit", args: launchArgs() });
  link!.started({ launchId: LAUNCH, laneId: "lane-1", laneName: "Fix the restore", title: "Fix the restore", phase: "running" } as never);

  const payload = wire({
    parentChatSessionId: PARENT,
    wakeToken: link!.grant.wakeToken,
    fromMachineKey: "key-cloud",
    card: {
      kind: "open",
      childSessionId: LAUNCH,
      childItemId: "ask-pre-lead",
      childTurnId: "turn-1",
      eventKind: "tool_call",
      description: "Which env?",
      request: {
        requestId: "ask-pre-lead", source: "codex", kind: "question", allowsFreeform: true, blocking: true, canProceedWithoutAnswer: false,
        questions: [{ id: "q", question: "Which env?" }],
      },
    },
    wake: { notice: "awaiting_user" },
  });

  // Push 1: cold/non-coordinator returns `false` -> not cached as shown, still retained for replay.
  expect(await hereService.acceptRemoteWake(payload)).toBe("delivered");
  expect(totalCalls).toBe(1);
  expect(acceptedCalls).toBe(0);
  expect(hereService.router.collectExternalChildPendingInputs!(PARENT)).toEqual([expect.objectContaining({ childItemId: "ask-pre-lead" })]);

  // Parent is a live CTO/Scout (raw row has no `lead` or `identityKey`, but `receiveExternalChildPendingInput` returns `true`).
  acceptsCards = true;
  expect(await hereService.acceptRemoteWake(payload)).toBe("delivered");
  expect(totalCalls).toBe(2);
  expect(acceptedCalls).toBe(1);

  // Repeat push on the same live runtime is suppressed (no duplicate call at all).
  expect(await hereService.acceptRemoteWake(payload)).toBe("delivered");
  expect(totalCalls).toBe(2);
  expect(acceptedCalls).toBe(1);

  // Parent runtime restarts (new runtime instance) -> repeat push re-emits cleanly onto the new runtime.
  currentParent = makeParentRuntime();
  expect(await hereService.acceptRemoteWake(payload)).toBe("delivered");
  expect(totalCalls).toBe(3);
  expect(acceptedCalls).toBe(2);
});

it("normalizes launchId in pendingLinks, drops discarded links immediately, and cancels orphaned launches when parent is deleted mid-preflight", async () => {
  const cancelled: Array<{ launchId: string; parentChatSessionId: string }> = [];
  let parentsRef: ReturnType<typeof createCloudLaunchParents> | null = null;
  const here = brain("here-discard", PARENT, {
    thisMachineKey: () => "key-here",
    onDeleteParents: (ids) => { parentsRef?.discardPendingForParents(ids); },
  });
  const parents = createCloudLaunchParents({
    chats: here.service,
    cancelCloudLaunch: async (input) => {
      cancelled.push(input);
      return { launch: { launchId: input.launchId, phase: "cancelled" } };
    },
    thisMachine: async () => ({ deviceId: "device-here", machineKey: "key-here", name: "MacBook" }),
  });
  parentsRef = parents;

  // (a) Uppercase launchId is normalized to lowercase on commit.
  const upperId = "5E6F7A8B-9C0D-4E1F-8A2B-3C4D5E6F7A8B";
  const normalizedId = upperId.toLowerCase();
  const linkNorm = await parents.link({ launchId: upperId, parentChatSessionId: PARENT, permissionLevel: "auto-edit", args: launchArgs() });
  linkNorm!.started({ launchId: upperId, laneId: "lane-1", laneName: "Norm", title: "Norm", phase: "running" } as never);
  expect(here.service.remoteChild(normalizedId)).toMatchObject({ childSessionId: normalizedId, parentChatSessionId: PARENT });

  // (b) `discard()` deletes the uncommitted pending link immediately so a later launchChanged never commits it.
  const discardedId = "6f7a8b9c-0d1e-4f2a-9b3c-4d5e6f7a8b9c";
  const linkDiscard = await parents.link({ launchId: discardedId, parentChatSessionId: PARENT, permissionLevel: "auto-edit", args: launchArgs() });
  linkDiscard!.discard();
  parents.launchChanged({ launchId: discardedId, laneName: "Discarded", phase: "running", startedAt: 1 } as never, false);
  expect(here.service.remoteChild(discardedId)).toBeNull();

  // (c) Parent deleted mid-preflight via deleteSubagentsElsewhere discards the pending subagent link
  // and cancels the launch if it finishes preflight afterwards, without committing a phantom child.
  const orphanId = "7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d";
  const linkOrphan = await parents.link({ launchId: orphanId, parentChatSessionId: PARENT, permissionLevel: "auto-edit", args: launchArgs() });
  here.service.router.deleteSubagentsElsewhere?.([PARENT]);
  parents.launchChanged({ launchId: orphanId, laneName: "Orphan", phase: "running", startedAt: 2 } as never, false);
  linkOrphan!.started({ launchId: orphanId, laneId: "lane-o", laneName: "Orphan", title: "Orphan", phase: "running" } as never);
  await vi.waitFor(() => expect(cancelled).toEqual([{ launchId: orphanId, parentChatSessionId: PARENT }]));
  expect(here.service.remoteChild(orphanId)).toBeNull();
  expect(here.chat.notifyRemoteChildSpawned).toHaveBeenCalledTimes(1);

  // (d) Parent deleted while `link()` awaits `thisMachine()` still marks the normalized launchId
  // orphaned so the first `launchChanged` cancels it instead of booting an unlinked Cloud computer.
  let resolveMachine!: (value: { deviceId: string; machineKey: string; name: string }) => void;
  const slowParents = createCloudLaunchParents({
    chats: here.service,
    cancelCloudLaunch: async (input) => {
      cancelled.push(input);
      return { launch: { launchId: input.launchId, phase: "cancelled" } };
    },
    thisMachine: () => new Promise((resolve) => { resolveMachine = resolve; }),
  });
  parentsRef = slowParents;
  const awaitOrphanId = "8B9C0D1E-2F3A-4B4C-9D5E-6F7A8B9C0D1E";
  const linkPromise = slowParents.link({ launchId: awaitOrphanId, parentChatSessionId: PARENT, permissionLevel: "auto-edit", args: launchArgs() });
  here.service.router.deleteSubagentsElsewhere?.([PARENT]);
  resolveMachine({ deviceId: "device-here", machineKey: "key-here", name: "MacBook" });
  expect(await linkPromise).toBeNull();
  slowParents.launchChanged({ launchId: awaitOrphanId, laneName: "AwaitOrphan", phase: "running", startedAt: 3 } as never, false);
  await vi.waitFor(() => expect(cancelled).toContainEqual({ launchId: awaitOrphanId.toLowerCase(), parentChatSessionId: PARENT }));
  expect(here.service.remoteChild(awaitOrphanId.toLowerCase())).toBeNull();
});

it("a Lead made a scout before its Cloud launch is recorded hands that launch to the scout", async () => {
  const { here, parents } = machines();
  const LATE = "3c4d5e6f-7a8b-4c9d-8e0f-2a3b4c5d6e7f";
  const cancelled: unknown[] = [];
  const watched = createCloudLaunchParents({
    chats: here.service,
    cancelCloudLaunch: async (input) => { cancelled.push(input); return {}; },
    thisMachine: async () => ({ deviceId: "device-here", machineKey: "key-here", name: "MacBook" }),
  });
  const ask = { parentChatSessionId: PARENT, permissionLevel: "auto-edit", args: launchArgs() };
  const link = await parents.link({ launchId: LAUNCH, ...ask });
  await watched.link({ launchId: LATE, ...ask });
  expect(here.service.rebindRemoteChildrenParent(PARENT, "scout-1", { kind: "bots" })).toBe(0);

  parents.launchChanged({ launchId: LAUNCH, laneName: "Fix", phase: "running", startedAt: 1 } as never, false);
  expect(here.service.remoteChild(LAUNCH)).toMatchObject({ parentChatSessionId: "scout-1", parentScope: { kind: "bots" }, formerParents: [PARENT], wakeToken: link!.grant.wakeToken });
  expect(here.service.countActiveRemoteChildren("scout-1")).toBe(1);

  // Deleting the scout stops the one still pending, asked as the chat that started it.
  expect(watched.discardPendingForParents(["scout-1"])).toEqual([LATE]);
  watched.launchChanged({ launchId: LATE, laneName: "Late", phase: "running", startedAt: 1 } as never, false);
  expect(cancelled).toEqual([{ launchId: LATE, parentChatSessionId: PARENT }]);
  expect(here.service.remoteChild(LATE)).toBeNull();
});

it("cancels an orphaned launch again until DAEX Cloud takes the cancel", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const here = brain("here-cancel-retry", PARENT, { thisMachineKey: () => "key-here" });
    const cancel = vi.fn(async (_input: { launchId: string; parentChatSessionId: string }): Promise<unknown> => ({ launch: { phase: "cancelled" } }));
    cancel.mockRejectedValueOnce(new Error("unreached")).mockRejectedValueOnce(new Error("unreached"));
    const parents = createCloudLaunchParents({
      chats: here.service,
      cancelCloudLaunch: createCloudLaunchCancel(cancel),
      thisMachine: async () => ({ deviceId: "device-here", machineKey: "key-here", name: "MacBook" }),
    });
    await parents.link({ launchId: LAUNCH, parentChatSessionId: PARENT, permissionLevel: "auto-edit", args: launchArgs() });
    parents.discardPendingForParents([PARENT]);
    parents.launchChanged({ launchId: LAUNCH, laneName: "Orphan", phase: "running", startedAt: 1 } as never, false);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(cancel.mock.calls).toEqual(Array.from({ length: 3 }, () => [{ launchId: LAUNCH, parentChatSessionId: PARENT }]));
    expect(here.service.remoteChild(LAUNCH)).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});
