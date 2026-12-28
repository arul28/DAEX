import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createCloudLaneLaunchBrainHost,
  setCloudLaneLaunchParents,
  setCloudLaneLaunchTransport,
} from "../../../../desktop/src/main/services/adeCloud/cloudLaneLaunchBrainHost";
import {
  isCloudLaunchParentOrphaned,
  readCloudParentGrant,
  type CloudLaunchParentLinkResult,
} from "../../../../desktop/src/main/services/adeCloud/cloudLaunchParentGrant";
import { CloudDeclined } from "../../../../desktop/src/main/services/adeCloud/cloudAgentActions";
import { chatLaunchAlreadyStartedMessage, isChatLaunchAlreadyStartedMessage } from "../../../../desktop/src/shared/chatLaunch";
import { APPLE_PLAN_CARD_METADATA_KEY } from "../../../../desktop/src/shared/applePlan";
import { expectedErrorKind } from "../../../../desktop/src/shared/expectedError";
import { resolveAdeLayout } from "../../../../desktop/src/shared/adeLayout";
import { CloudApiError } from "../../../../desktop/src/shared/cloudApiClient";
import {
  configureExternalChatStore,
  rememberChildWakeToken,
  rememberExternalChat,
  type ExternalChildPendingInputEvent,
  type ExternalParentWake,
} from "../../../../desktop/src/main/services/chat/externalChats";
import type { ChatLaunchArgs } from "../../../../desktop/src/shared/types";
import { createMultiProjectRpcRequestHandler } from "../../multiProjectRpcServer";
import { createCloudLaunchCancel, isCloudLaunchAlreadyStartedError } from "./cloudLaunchCancel";
import { createCloudLaunchParents, type CloudLaunchParentLinkHandle } from "./cloudLaunchParents";
import { createCrossScopeChats, type CrossScopeChatsDeps } from "./crossScopeChats";

function expectLinked(result: CloudLaunchParentLinkResult | CloudLaunchParentLinkHandle | null): CloudLaunchParentLinkHandle {
  expect(result).not.toBeNull();
  expect(isCloudLaunchParentOrphaned(result)).toBe(false);
  return result as CloudLaunchParentLinkHandle;
}

/**
 * A chat here starts one on DAEX Cloud, whose computer does not exist yet.
 * Two brains, each with its own state, joined by a road that carries JSON as
 * the machine bridge does.
 */
const LAUNCH = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e";
const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const PARENT = "lead-1";
const thisMachine = async () => ({ deviceId: "device-here", machineKey: "key-here", name: "MacBook" });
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
  const runtime = { agentChatService: chat, sessionService: { get: (id: string) => (id === chatId ? {} : null) } };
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
  const parents = createCloudLaunchParents({ chats: here.service, thisMachine });
  return { here, cloud, parents, refused };
}

const launchArgs = (): ChatLaunchArgs => ({
  kind: "chat", mode: "background", launchId: LAUNCH,
  prompt: "Fix the restore", laneName: "Fix the restore", cloud: { sizeId: "small" },
  chat: {
    create: { provider: "codex", model: "gpt-5.6-sol", orchestrationParentSessionId: PARENT, spawnKind: "subagent" },
    message: { text: "Fix the restore" },
  },
} as unknown as ChatLaunchArgs);

async function linkedPair(args = launchArgs()) {
  const pair = machines();
  const link = expectLinked(await pair.parents.link({ launchId: LAUNCH, parentChatSessionId: PARENT, permissionLevel: "auto-edit", args }));
  link.started({ kind: args.kind, launchId: LAUNCH, laneId: "lane-1", laneName: "Fix the restore", title: "Fix the restore", phase: "running" } as never);
  // What the new computer's brain records from the launch (`cloudBootLaunch.ts`).
  rememberExternalChat(FOREIGN_PARENT, { scope: null, machineKey: link.grant.machineKey, machineName: "MacBook", permissionLevel: "auto-edit" });
  rememberChildWakeToken(LAUNCH, link.grant.wakeToken);
  return { ...pair, link };
}

const report = (): ExternalParentWake => ({
  parentSessionId: FOREIGN_PARENT, childSessionId: LAUNCH,
  childTitle: "Fix the restore", childProvider: "codex",
  spawnKind: "subagent", resultStatus: "completed", summary: "done",
  spawnCompletion: { childSessionId: LAUNCH, childTitle: "Fix the restore", spawnKind: "subagent", status: "completed", childTurnId: "turn-1" },
  wakeText: "Your subagent finished", childProjectRoot: "/projects/cloud",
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

it.each(["claude", "codex", "grok"])("links a %s Cloud CLI and updates the parent's sign-in card", async (provider) => {
  const terminal = provider === "claude" || provider === "codex";
  const cli = { spawnKind: "subagent", model: "opus", reasoningEffort: "high" } as const;
  const { here, parents, link } = await linkedPair({ ...launchArgs(), chat: undefined, kind: "cli", provider, cli: { ...cli, permissionMode: "default" } });
  expect(link.grant).toMatchObject({ parentSessionId: FOREIGN_PARENT, spawnKind: cli.spawnKind, wakeToken: expect.any(String) });
  expect(here.chat.notifyRemoteChildSpawned).toHaveBeenCalledWith(expect.objectContaining({
    parentSessionId: PARENT, childSessionId: LAUNCH, provider, ...cli,
  }));
  const launch = { launchId: LAUNCH, kind: "cli", phase: "running", laneName: "Fix", agentStarted: false };
  const update = (userCode: string | null, machineKey?: string, next = provider) => parents.launchChanged({
    ...launch, cloud: { instanceId: "vm", machineKey, signIn: userCode ? { provider: next, providerInstanceId: next === "claude" || next === "codex" ? `${next}-2` : undefined, userCode } : null },
  } as never, false);
  const waiting = () => here.service.router.collectExternalChildPendingInputs!(PARENT);
  const received = (count: number) => vi.waitFor(() => expect(here.chat.receiveExternalChildPendingInput).toHaveBeenCalledTimes(count));
  update("first");
  update("first");
  await received(1);
  if (terminal) expect(JSON.stringify(waiting())).not.toContain("first");
  else expect(waiting()).toMatchObject([{ request: { providerMetadata: {
    cliWaitSessionId: LAUNCH,
    cloudLaunchSignIn: { launchId: LAUNCH, instanceId: "vm", machineKey: null, laneName: "Fix", signIn: { userCode: "first" } },
  } } }]);
  update("PRIVATE-LOGIN-CODE", terminal ? "key-cloud" : undefined);
  const providerMetadata = terminal ? { claude_cloud_sign_in: { provider, instanceId: "vm", accountId: `${provider}-2`, machineKey: "key-cloud", launchId: LAUNCH } }
    : { cloudLaunchSignIn: { signIn: { userCode: "PRIVATE-LOGIN-CODE" } } };
  expect(waiting()).toMatchObject([{ request: { providerMetadata } }]);
  if (terminal) expect(JSON.stringify(waiting())).not.toContain("PRIVATE-LOGIN-CODE");
  await received(3);
  update("next", undefined, terminal ? "grok" : "codex");
  await received(5);
  expect(waiting()).toMatchObject([{ request: { providerMetadata: terminal
    ? { cloudLaunchSignIn: { signIn: { provider: "grok", userCode: "next" } } }
    : { claude_cloud_sign_in: { provider: "codex", instanceId: "vm" } } } }]);
  update(null);
  expect(waiting()).toEqual([]);
  await received(6);
});

const openCard = (childItemId: string, childTurnId: string, plainQuestion?: string): ExternalChildPendingInputEvent => ({
  kind: "open", parentSessionId: FOREIGN_PARENT, childSessionId: LAUNCH, childItemId, childTurnId,
  childProjectRoot: "/projects/cloud", eventKind: "tool_call", description: plainQuestion ?? "Proceed?",
  request: {
    requestId: childItemId, source: "codex", kind: "question", allowsFreeform: true, blocking: true, canProceedWithoutAnswer: false,
    questions: [
      { id: "q", question: plainQuestion ?? "Proceed?" },
      ...(!plainQuestion ? [{ id: "api_key", question: "API key?", isSecret: true }] : []),
    ],
  } as never,
});

it("a question on the cloud computer opens in the parent, is answered there, and closes there", async () => {
  const { here, cloud, refused } = await linkedPair();
  const card = openCard("ask-1", "turn-2", "Which branch?");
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
    response: { sessionId: PARENT, itemId: "mirrored", decision: "decline", answers: { q: "no", api_key: "sk-declined-secret" } },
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
  // "Where should iPhone work run?", asked in `turn-new`, waits past that turn's end.
  const devicePick = openCard("device-pick", "turn-new") as { request: object };
  Object.assign(devicePick.request, { blocking: false, providerMetadata: { [APPLE_PLAN_CARD_METADATA_KEY]: { v: 1 } } });
  cloud.service.router.mirrorChildPendingInput!(devicePick as ReturnType<typeof openCard>);
  // Child finishes a new turn `turn-new` (mismatched turnId) without pushing "resolved".
  const wakeNewTurn = report();
  wakeNewTurn.spawnCompletion = { ...wakeNewTurn.spawnCompletion, childTurnId: "turn-new" };
  cloud.service.router.route(wakeNewTurn);
  await cloud.service.pump();
  expect(here.service.router.collectExternalChildPendingInputs!(PARENT)).toEqual([expect.objectContaining({ childItemId: "device-pick" })]);
  const picked = { kind: "resolved", parentSessionId: FOREIGN_PARENT, childSessionId: LAUNCH, childItemId: "device-pick", resolution: "accepted" } as const;
  cloud.service.router.mirrorChildPendingInput!(picked);
  await vi.waitFor(() => expect(here.service.router.collectExternalChildPendingInputs!(PARENT)).toEqual([]));

  // Case 3: Child machine restarts (empty remoteCardSender state) and resolves a card still open on the remote parent.
  cloud.service.router.mirrorChildPendingInput!(openCard("ask-post-restart", "turn-restart"));
  await vi.waitFor(() => expect(here.service.router.collectExternalChildPendingInputs!(PARENT)).toHaveLength(1));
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
  const parents = createCloudLaunchParents({ chats: hereService, thisMachine });
  const link = expectLinked(await parents.link({ launchId: LAUNCH, parentChatSessionId: PARENT, permissionLevel: "auto-edit", args: launchArgs() }));
  link.started({ launchId: LAUNCH, laneId: "lane-1", laneName: "Fix the restore", title: "Fix the restore", phase: "running" } as never);

  const payload = wire({
    parentChatSessionId: PARENT,
    wakeToken: link.grant.wakeToken,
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
  const linkNorm = expectLinked(await parents.link({ launchId: upperId, parentChatSessionId: PARENT, permissionLevel: "auto-edit", args: launchArgs() }));
  linkNorm.started({ launchId: upperId, laneId: "lane-1", laneName: "Norm", title: "Norm", phase: "running" } as never);
  expect(here.service.remoteChild(normalizedId)).toMatchObject({ childSessionId: normalizedId, parentChatSessionId: PARENT });

  // (b) `discard()` deletes the uncommitted pending link immediately so a later launchChanged never commits it.
  const discardedId = "6f7a8b9c-0d1e-4f2a-9b3c-4d5e6f7a8b9c";
  const linkDiscard = expectLinked(await parents.link({ launchId: discardedId, parentChatSessionId: PARENT, permissionLevel: "auto-edit", args: launchArgs() }));
  linkDiscard.discard();
  parents.launchChanged({ launchId: discardedId, laneName: "Discarded", phase: "running", startedAt: 1 } as never, false);
  expect(here.service.remoteChild(discardedId)).toBeNull();

  // (c) Parent deleted mid-preflight via deleteSubagentsElsewhere discards the pending subagent link
  // and cancels the launch if it finishes preflight afterwards, without committing a phantom child.
  const orphanId = "7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d";
  const linkOrphan = expectLinked(await parents.link({ launchId: orphanId, parentChatSessionId: PARENT, permissionLevel: "auto-edit", args: launchArgs() }));
  here.service.router.deleteSubagentsElsewhere?.([PARENT]);
  parents.launchChanged({ launchId: orphanId, laneName: "Orphan", phase: "running", startedAt: 2 } as never, false);
  linkOrphan.started({ launchId: orphanId, laneId: "lane-o", laneName: "Orphan", title: "Orphan", phase: "running" } as never);
  await vi.waitFor(() => expect(cancelled).toEqual([{ launchId: orphanId, parentChatSessionId: PARENT }]));
  expect(here.service.remoteChild(orphanId)).toBeNull();
  expect(here.chat.notifyRemoteChildSpawned).toHaveBeenCalledTimes(1);

  // (d) Parent deleted while `link()` awaits `thisMachine()` returns `{ orphaned: true }`
  // and marks the normalized launchId orphaned so a fallback `launchChanged` still cancels it.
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
  expect(await linkPromise).toEqual({ orphaned: true });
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
  const link = expectLinked(await parents.link({ launchId: LAUNCH, ...ask }));
  await watched.link({ launchId: LATE, ...ask });
  expect(here.service.rebindRemoteChildrenParent(PARENT, "scout-1", { kind: "bots" })).toBe(0);

  parents.launchChanged({ launchId: LAUNCH, laneName: "Fix", phase: "running", startedAt: 1 } as never, false);
  expect(here.service.remoteChild(LAUNCH)).toMatchObject({ parentChatSessionId: "scout-1", parentScope: { kind: "bots" }, formerParents: [PARENT], wakeToken: link.grant.wakeToken });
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

function makeCloudLaunchHostFixture(
  recordsDir: string,
  startLaunch = vi.fn(),
  gitPreflight: ((originUrl: string) => Promise<{ ok: true; via: "public" }>) = vi.fn(),
) {
  setCloudLaneLaunchTransport({ call: vi.fn() });
  const host = createCloudLaneLaunchBrainHost({
    base: { api: () => ({ startLaunch }) as never, getAccountToken: async () => "tok" } as never,
    recordsDir,
    logger: { info: vi.fn(), warn: vi.fn() },
    gitPreflight,
  });
  const startSubagent = (launchId: string, parentId: string) => host.start({
    args: {
      ...launchArgs(),
      launchId,
      chat: { create: { provider: "codex", model: "gpt-5.6-sol", orchestrationParentSessionId: parentId, spawnKind: "subagent" }, message: { text: "Run" } },
    } as unknown as ChatLaunchArgs,
    originUrl: "https://github.com/acme/app.git",
    madeByChat: parentId,
    caller: { chatSessionId: parentId, permissionLevel: "auto-edit" },
  });
  return { host, startLaunch, gitPreflight, startSubagent };
}

it("honors pre-start requestedAt across Lead graduation (including unbooted botsScope) and fails closed if graduated Scout is gone", async () => {
  const scoutChat = { permissionLevelOf: (id: string) => (id === "scout-1" ? "auto-edit" : null), notifyRemoteChildSpawned: vi.fn(() => true) };
  let leadExists = true;
  const service = createCrossScopeChats({
    projectRegistry: { list: () => [{ projectId: "proj-1", rootPath: path.join(dir, "proj-grad-1") }] },
    scopeRegistry: {
      get: async () => ({ runtime: { agentChatService: { permissionLevelOf: () => null }, sessionService: { get: (id: string) => (leadExists && id === PARENT ? {} : null) } } as never }),
      getIfBooted: () => Promise.resolve({ runtime: { agentChatService: { permissionLevelOf: () => null }, sessionService: { get: (id: string) => (leadExists && id === PARENT ? {} : null) } } as never }),
      isOpenBlocked: () => false,
    },
    personalChatScope: null,
    botsScope: {
      stateRoot: path.join(dir, "bots"),
      runtimeForDelivery: async () => ({ agentChatService: scoutChat, sessionService: { get: (id: string) => (id === "scout-1" ? {} : null) } } as never),
      peekRuntime: () => Promise.resolve({ agentChatService: scoutChat, sessionService: { get: (id: string) => (id === "scout-1" ? {} : null) } } as never),
    },
    stateDir: path.join(dir, "grad-prestart"),
  });
  const parents = createCloudLaunchParents({
    chats: service,
    isParentDeleted: (id) => id === PARENT && !leadExists,
    thisMachine: async () => ({ deviceId: "device-here", machineKey: "key-here", name: "MacBook" }),
  });

  // Lead graduated AFTER requestedAt was stamped at cloud.lane_launch entry, BEFORE link() ran.
  const requestedAt = Date.now() - 1_000;
  service.rebindRemoteChildrenParent(PARENT, "scout-1", { kind: "bots" });
  leadExists = false;
  const link = expectLinked(await parents.link({ launchId: LAUNCH, parentChatSessionId: PARENT, permissionLevel: "auto-edit", args: launchArgs(), requestedAt }));
  link.started({ launchId: LAUNCH, laneId: "lane-1", laneName: "Fix", title: "Fix", phase: "running" } as never);
  expect(service.remoteChild(LAUNCH)).toMatchObject({ parentChatSessionId: "scout-1", parentScope: { kind: "bots" }, formerParents: [PARENT] });
  expect(scoutChat.notifyRemoteChildSpawned).toHaveBeenCalledWith(expect.objectContaining({ parentSessionId: "scout-1", childSessionId: LAUNCH }));

  // Graduation to an unbooted botsScope: boots botsScope and links; if the graduated Scout is gone, fails closed.
  let botsBooted = false;
  let scoutAlive = true;
  const unbootedBotsService = createCrossScopeChats({
    projectRegistry: { list: () => [] },
    scopeRegistry: { get: async () => { throw new Error("unused"); }, getIfBooted: () => null, isOpenBlocked: () => false },
    personalChatScope: null,
    botsScope: {
      stateRoot: path.join(dir, "bots-unbooted"),
      runtimeForDelivery: async () => {
        botsBooted = true;
        return {
          agentChatService: { permissionLevelOf: (id: string) => (scoutAlive && id === "scout-cold" ? "auto-edit" : null), notifyRemoteChildSpawned: vi.fn() },
          sessionService: { get: (id: string) => (scoutAlive && id === "scout-cold" ? {} : null) },
        } as never;
      },
      peekRuntime: () => null,
    },
    stateDir: path.join(dir, "grad-unbooted-bots"),
  });
  const unbootedBotsParents = createCloudLaunchParents({
    chats: unbootedBotsService,
    thisMachine: async () => ({ deviceId: "device-here", machineKey: "key-here", name: "MacBook" }),
  });
  const gradReqAt = Date.now() - 500;
  unbootedBotsService.rebindRemoteChildrenParent("lead-grad-cold", "scout-cold", { kind: "bots" });
  const coldBotsLink = expectLinked(await unbootedBotsParents.link({
    launchId: "4a5b6c7d-8e9f-4a0b-9c1d-2e3f4a5b6c7d", parentChatSessionId: "lead-grad-cold", permissionLevel: "auto-edit", args: launchArgs(), requestedAt: gradReqAt,
  }));
  expect(botsBooted).toBe(true);
  coldBotsLink.discard();
  scoutAlive = false;
  expect(await unbootedBotsParents.link({
    launchId: "5b6c7d8e-9f0a-4b1c-8d2e-3f4a5b6c7d8e", parentChatSessionId: "lead-grad-cold", permissionLevel: "auto-edit", args: launchArgs(), requestedAt: gradReqAt,
  })).toEqual({ orphaned: true });
});

it("boots unbooted on-disk parents while failing closed on deleted parents, stale transcripts, and locate errors before provisioning", async () => {
  const projectRoot = path.join(dir, "proj-unbooted-verify");
  const transcriptsDir = resolveAdeLayout(projectRoot).chatTranscriptsDir;
  fs.mkdirSync(transcriptsDir, { recursive: true });
  fs.writeFileSync(path.join(transcriptsDir, "transiently-unloaded-parent.jsonl"), "{}\n");
  fs.writeFileSync(path.join(transcriptsDir, "unbooted-on-disk-parent.jsonl"), "{}\n");
  let projectBooted = false;
  const service = createCrossScopeChats({
    projectRegistry: { list: () => [{ projectId: "proj-1", rootPath: projectRoot }] },
    scopeRegistry: {
      get: async () => {
        projectBooted = true;
        return {
          runtime: {
            agentChatService: { permissionLevelOf: (id: string) => (id === "unbooted-on-disk-parent" ? "auto-edit" : null), notifyRemoteChildSpawned: vi.fn(() => true) },
            sessionService: { get: (id: string) => (id === "unbooted-on-disk-parent" ? {} : null) },
          } as never,
        };
      },
      getIfBooted: () => null,
      isOpenBlocked: () => false,
    },
    personalChatScope: null,
    stateDir: path.join(dir, "unbooted-verify-state"),
  });
  const parents = createCloudLaunchParents({
    chats: service,
    thisMachine: async () => ({ deviceId: "device-here", machineKey: "key-here", name: "MacBook" }),
  });

  // Truly orphaned launch (parent deleted): host.start() aborts BEFORE calling gitPreflight or startLaunch.
  setCloudLaneLaunchParents(parents);
  const { startLaunch, gitPreflight, startSubagent } = makeCloudLaunchHostFixture(path.join(dir, "records-orphan"));
  parents.discardPendingForParents(["deleted-lead"]);
  const orphanError = await startSubagent("9c0d1e2f-3a4b-4c5d-8e6f-7a8b9c0d1e2f", "deleted-lead").catch((e: unknown) => e);
  expect(expectedErrorKind(orphanError)).toBe("user");
  expect(startLaunch).not.toHaveBeenCalled();
  expect(gitPreflight).not.toHaveBeenCalled();

  // Stale on-disk `.jsonl` (scope boots without the chat row): fails closed as `{ orphaned: true }`.
  const staleLaunchId = "1d2e3f4a-5b6c-4d7e-8f9a-0b1c2d3e4f5a";
  expect(await parents.link({ launchId: staleLaunchId, parentChatSessionId: "transiently-unloaded-parent", permissionLevel: "auto-edit", args: launchArgs() })).toEqual({ orphaned: true });
  const staleError = await startSubagent(staleLaunchId, "transiently-unloaded-parent").catch((e: unknown) => e);
  expect(expectedErrorKind(staleError)).toBe("user");
  expect(startLaunch).not.toHaveBeenCalled();

  // Present on disk in an unbooted project scope: boots via `locateChatBootingIfFound` and links cleanly.
  const bootedLink = expectLinked(await parents.link({ launchId: "2e3f4a5b-6c7d-4e8f-9a0b-1c2d3e4f5a6b", parentChatSessionId: "unbooted-on-disk-parent", permissionLevel: "auto-edit", args: launchArgs() }));
  expect(projectBooted).toBe(true);
  bootedLink.discard();

  // Missing from `findChat` on disk (genuinely deleted earlier / >5m ago): returns `{ orphaned: true }`.
  expect(await parents.link({ launchId: "3f4a5b6c-7d8e-4f9a-8b0c-1d2e3f4a5b6c", parentChatSessionId: "deleted-long-ago-parent", permissionLevel: "auto-edit", args: launchArgs() })).toEqual({ orphaned: true });

  // Locate/find error fails closed: logs structured warning, rejects link(), and host.start() aborts before provisioning.
  const warnLogger = { warn: vi.fn() };
  const failingParents = createCloudLaunchParents({
    chats: { ...service, locateChat: async () => null, locateChatBootingIfFound: async () => { throw new Error("EIO disk failure"); } },
    logger: warnLogger,
    thisMachine: async () => ({ deviceId: "device-here", machineKey: "key-here", name: "MacBook" }),
  });
  await expect(failingParents.link({ launchId: "6c7d8e9f-0a1b-4c2d-9e3f-4a5b6c7d8e9f", parentChatSessionId: "err-parent", permissionLevel: "auto-edit", args: launchArgs() })).rejects.toThrow(/EIO disk failure/);
  expect(warnLogger.warn).toHaveBeenCalledWith("cloud_launch_parents.locate_parent_failed", expect.objectContaining({ parentChatSessionId: "err-parent" }));
  setCloudLaneLaunchParents(failingParents);
  const locateErr = await startSubagent("6c7d8e9f-0a1b-4c2d-9e3f-4a5b6c7d8e9f", "err-parent").catch((e: unknown) => e);
  expect(expectedErrorKind(locateErr)).toBe("user");
  expect(startLaunch).not.toHaveBeenCalled();

  // Indeterminate (`undefined` — e.g. open-blocked project) rejects without marking the launch orphaned.
  const cancelIndet = vi.fn(async () => ({ cancelled: true }));
  const indetParents = createCloudLaunchParents({
    chats: { ...service, locateChat: async () => null, locateChatBootingIfFound: async () => undefined },
    cancelCloudLaunch: cancelIndet,
    thisMachine: async () => ({ deviceId: "device-here", machineKey: "key-here", name: "MacBook" }),
  });
  const indetId = "7d8e9f0a-1b2c-4d3e-8f4a-5b6c7d8e9f0a";
  await expect(indetParents.link({ launchId: indetId, parentChatSessionId: "blocked-parent", permissionLevel: "auto-edit", args: launchArgs() })).rejects.toThrow(/temporarily unavailable/i);
  indetParents.launchChanged({ launchId: indetId, laneName: "Indet", phase: "running", startedAt: 1 } as never, false);
  expect(cancelIndet).not.toHaveBeenCalled();
});

it("aborts host.start cleanly without persisting a record when the parent is deleted mid-gitPreflight", async () => {
  const service = createCrossScopeChats({
    projectRegistry: { list: () => [{ projectId: "proj-1", rootPath: path.join(dir, "proj-preflight") }] },
    scopeRegistry: {
      get: async () => ({ runtime: { agentChatService: { permissionLevelOf: () => "auto-edit", notifyRemoteChildSpawned: vi.fn() }, sessionService: { get: () => ({}) } } as never }),
      getIfBooted: () => Promise.resolve({ runtime: { agentChatService: { permissionLevelOf: () => "auto-edit", notifyRemoteChildSpawned: vi.fn() }, sessionService: { get: () => ({}) } } as never }),
      isOpenBlocked: () => false,
    },
    personalChatScope: null,
    stateDir: path.join(dir, "mid-preflight-state"),
  });
  const parents = createCloudLaunchParents({
    chats: service,
    thisMachine: async () => ({ deviceId: "device-here", machineKey: "key-here", name: "MacBook" }),
  });
  setCloudLaneLaunchParents(parents);
  let releasePreflight!: (value: { ok: true; via: "public" }) => void;
  const preflightRecordsDir = path.join(dir, "records-mid-preflight");
  const { startLaunch, startSubagent } = makeCloudLaunchHostFixture(
    preflightRecordsDir,
    vi.fn(),
    () => new Promise((resolve) => { releasePreflight = resolve; }),
  );
  const midPreflightId = "7d8e9f0a-1b2c-4d3e-8f4a-5b6c7d8e9f0a";
  const midPreflightPromise = startSubagent(midPreflightId, PARENT);
  await vi.waitFor(() => expect(releasePreflight).toBeTypeOf("function"));
  parents.discardPendingForParents([PARENT]);
  releasePreflight({ ok: true, via: "public" });
  const midPreflightErr = await midPreflightPromise.catch((e: unknown) => e);
  expect(expectedErrorKind(midPreflightErr)).toBe("user");
  expect(startLaunch).not.toHaveBeenCalled();
  expect(fs.existsSync(path.join(preflightRecordsDir, `${midPreflightId}.json`))).toBe(false);
  expect(service.remoteChild(midPreflightId)).toBeNull();
});

it("bails immediately on permanent Cloud cancel errors and falls through to remote chat delete when machineKey binds mid-cancel", async () => {
  for (const kind of ["chat", "cli", "lane"] as const) {
    const message = chatLaunchAlreadyStartedMessage(kind);
    expect(isChatLaunchAlreadyStartedMessage(message)).toBe(true);
    expect(isCloudLaunchAlreadyStartedError(new Error(message))).toBe(true);
  }
  const cases: Array<{ error: unknown; expectedLevel: "info" | "warn" }> = [
    { error: new Error(chatLaunchAlreadyStartedMessage("chat")), expectedLevel: "info" },
    { error: new CloudApiError("Conflict", "launch_started", 409), expectedLevel: "info" },
    { error: new CloudDeclined("This DAEX Cloud lane was started from another chat."), expectedLevel: "warn" },
    { error: new CloudApiError("Forbidden", "forbidden", 403), expectedLevel: "warn" },
  ];
  for (const { error: permanentError, expectedLevel } of cases) {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const cancelFn = vi.fn(async () => { throw permanentError; });
    const wrapped = createCloudLaunchCancel(cancelFn, logger);
    await expect(wrapped({ launchId: LAUNCH, parentChatSessionId: PARENT })).rejects.toBe(permanentError);
    expect(cancelFn).toHaveBeenCalledTimes(1);
    if (expectedLevel === "info") {
      expect(logger.info).toHaveBeenCalledWith("cloud_launch_cancel.permanent", expect.objectContaining({ launchId: LAUNCH }));
      expect(logger.warn).not.toHaveBeenCalled();
    } else {
      expect(logger.warn).toHaveBeenCalledWith("cloud_launch_cancel.permanent", expect.objectContaining({ launchId: LAUNCH }));
      expect(logger.info).not.toHaveBeenCalled();
    }
  }

  // Provisioning launch (`machineKey: null`) binds `machineKey` and starts mid-cancel:
  // both "already started" and non-already-started permanent cancel errors (e.g. CloudDeclined)
  // re-read `machineKey` and delete the started remote chat instead of leaking it.
  for (const [suffix, cancelError] of [
    ["already-started", new Error(chatLaunchAlreadyStartedMessage("chat"))],
    ["declined", new CloudDeclined("This DAEX Cloud lane was started from another chat.")],
  ] as const) {
    const remoteCalls: Array<{ method: string; action?: string; args?: Record<string, unknown> }> = [];
    let serviceRef!: ReturnType<typeof createCrossScopeChats>;
    const callRemote = vi.fn(async (input: { machineKey: string; method: string; params: Record<string, unknown> }) => {
      const argsObj = (input.params as { arguments?: { action?: string; args?: Record<string, unknown> } }).arguments;
      remoteCalls.push({ method: input.method, action: argsObj?.action, args: argsObj?.args });
      if (input.method === "chats.locate") return { scope: { kind: "project", projectId: "proj-cloud" } };
      if (argsObj?.action === "getSessionSummary") {
        return { structuredContent: { orchestrationParentSessionId: FOREIGN_PARENT, spawnKind: "subagent" } };
      }
      return { structuredContent: { deleted: true } };
    });
    const cancelCloudLaunch = createCloudLaunchCancel(async () => {
      serviceRef.bindRemoteChild(LAUNCH, { machineKey: "mk-started", machineName: "Cloud Box" });
      throw cancelError;
    });
    const here = brain(`here-fallthrough-${suffix}`, PARENT, { thisMachineKey: () => "key-here", callRemote, cancelCloudLaunch });
    serviceRef = here.service;
    serviceRef.recordRemoteChild({
      parentChatSessionId: PARENT,
      parentScope: { kind: "project", projectId: `here-fallthrough-${suffix}` },
      childSessionId: LAUNCH,
      machineKey: null,
      machineName: "DAEX Cloud",
      cloud: true,
      wakeToken: `tok-fallthrough-${suffix}`,
    });

    serviceRef.router.deleteSubagentsElsewhere?.([PARENT]);
    await vi.waitFor(() => expect(remoteCalls.some((c) => c.action === "deleteSession")).toBe(true));
    expect(remoteCalls.find((c) => c.action === "deleteSession")?.args).toEqual({
      sessionId: LAUNCH,
      onlyIfSubagentOf: FOREIGN_PARENT,
    });
    expect(serviceRef.countActiveRemoteChildren(PARENT)).toBe(0);
  }

  // Provisioning Cloud launch with bound `machineKey` cancels Cloud launch FIRST without calling `callRemote`.
  const boundCancel = vi.fn(async () => ({ launch: { launchId: LAUNCH, phase: "cancelled" } }));
  const boundCallRemote = vi.fn();
  const boundHere = brain("here-bound-prov-first", PARENT, {
    thisMachineKey: () => "key-here",
    callRemote: boundCallRemote,
    cancelCloudLaunch: boundCancel,
  });
  boundHere.service.recordRemoteChild({
    parentChatSessionId: PARENT,
    parentScope: { kind: "project", projectId: "here-bound-prov-first" },
    childSessionId: LAUNCH,
    machineKey: null,
    machineName: "DAEX Cloud",
    cloud: true,
    wakeToken: "tok-bound-first",
  });
  boundHere.service.bindRemoteChild(LAUNCH, { machineKey: "mk-cloning", machineName: "Cloning VM", started: false });
  boundHere.service.router.deleteSubagentsElsewhere?.([PARENT]);
  await vi.waitFor(() => expect(boundCancel).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(boundHere.service.countActiveRemoteChildren(PARENT)).toBe(0));
  expect(boundCallRemote).not.toHaveBeenCalled();

  // Started Cloud child whose first `callRemote` fails and whose `cancelCloudLaunch` throws a non-already-started
  // permanent error (CloudDeclined) still falls through to `deleteStartedRemoteChild`.
  let startedCallCount = 0;
  const startedRemoteCalls: Array<{ method: string; action?: string }> = [];
  const startedHere = brain("here-any-error-fallthrough", PARENT, {
    thisMachineKey: () => "key-here",
    callRemote: async (input) => {
      startedCallCount += 1;
      const action = (input.params as { arguments?: { action?: string } }).arguments?.action;
      startedRemoteCalls.push({ method: input.method, action });
      if (startedCallCount === 1) throw new Error("transient disconnect");
      if (input.method === "chats.locate") return { scope: { kind: "project", projectId: "proj-cloud" } };
      if (action === "getSessionSummary") {
        return { structuredContent: { orchestrationParentSessionId: FOREIGN_PARENT, spawnKind: "subagent" } };
      }
      return { structuredContent: { deleted: true } };
    },
    cancelCloudLaunch: createCloudLaunchCancel(async () => {
      throw new CloudDeclined("This DAEX Cloud lane was started from another chat.");
    }),
  });
  startedHere.service.recordRemoteChild({
    parentChatSessionId: PARENT,
    parentScope: { kind: "project", projectId: "here-any-error-fallthrough" },
    childSessionId: LAUNCH,
    machineKey: "mk-started",
    machineName: "Cloud Box",
    cloud: true,
    wakeToken: "tok-started-fallthrough",
  });
  startedHere.service.router.deleteSubagentsElsewhere?.([PARENT]);
  await vi.waitFor(() => expect(startedRemoteCalls.some((c) => c.action === "deleteSession")).toBe(true));
  expect(startedHere.service.countActiveRemoteChildren(PARENT)).toBe(0);
});

it("boots unbooted child project scopes on mirrored card answer after restart/sleep instead of destroying the card", async () => {
  const projectRoot = path.join(dir, "proj-restarted");
  const transcriptsDir = resolveAdeLayout(projectRoot).chatTranscriptsDir;
  fs.mkdirSync(transcriptsDir, { recursive: true });
  fs.writeFileSync(path.join(transcriptsDir, `${LAUNCH}.jsonl`), "{}\n");
  fs.writeFileSync(path.join(transcriptsDir, "local-child-cold.jsonl"), "{}\n");

  const respondToInput = vi.fn(async () => undefined);
  let booted = false;
  const runtime = {
    agentChatService: { permissionLevelOf: () => null, respondToInput },
    sessionService: { get: (id: string) => (id === LAUNCH || id === "local-child-cold" ? {} : null) },
  };
  const service = createCrossScopeChats({
    projectRegistry: { list: () => [{ projectId: "proj-restarted", rootPath: projectRoot }] },
    scopeRegistry: {
      get: async () => {
        booted = true;
        return { runtime: runtime as never };
      },
      getIfBooted: () => (booted ? Promise.resolve({ runtime: runtime as never }) : null),
      isOpenBlocked: () => false,
    },
    personalChatScope: null,
    stateDir: path.join(dir, "card-answer-boot"),
  });

  // 1. Remote card answer (`acceptRemoteCardAnswer`) boots unbooted child scope via `findChat`.
  rememberChildWakeToken(LAUNCH, "tok-boot-answer");
  expect(await service.acceptRemoteWake({
    parentChatSessionId: PARENT,
    wakeToken: "tok-boot-answer",
    cardAnswer: {
      childSessionId: LAUNCH,
      childItemId: "item-1",
      response: { decision: "accept", answers: { q: "yes" } },
    },
  })).toBe("delivered");
  expect(booted).toBe(true);
  expect(respondToInput).toHaveBeenCalledWith(expect.objectContaining({ sessionId: LAUNCH, itemId: "item-1", decision: "accept" }));

  // 2. Local cross-scope card answer (`respondToExternalChildPendingInput`) boots unbooted child scope.
  booted = false;
  respondToInput.mockClear();
  await service.router.respondToExternalChildPendingInput!({
    childProjectRoot: projectRoot,
    childSessionId: "local-child-cold",
    childItemId: "item-2",
    response: { sessionId: "scout-1", itemId: "mirrored", decision: "accept", responseText: "Go" },
  });
  expect(booted).toBe(true);
  expect(respondToInput).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "local-child-cold", itemId: "item-2", decision: "accept" }));
});

it("routes cross-machine spawn subagent_started onto the rebound Scout when caller Lead graduates mid-call", async () => {
  let oldLeadExists = true;
  const oldLeadChat = {
    permissionLevelOf: (id: string) => (oldLeadExists && id === PARENT ? "auto-edit" : null),
    remoteTurnIdOf: () => null,
    notifyRemoteChildSpawned: vi.fn(),
  };
  const scoutChat = {
    permissionLevelOf: (id: string) => (id === "scout-rpc" ? "auto-edit" : null),
    remoteTurnIdOf: () => null,
    notifyRemoteChildSpawned: vi.fn(),
  };
  const service = createCrossScopeChats({
    projectRegistry: { list: () => [{ projectId: "proj-1", rootPath: "/projects/proj-1" }] },
    scopeRegistry: {
      get: async () => ({ runtime: { agentChatService: oldLeadChat, sessionService: { get: (id: string) => (oldLeadExists && id === PARENT ? {} : null) } } as never }),
      getIfBooted: () => Promise.resolve({ runtime: { agentChatService: oldLeadChat, sessionService: { get: (id: string) => (oldLeadExists && id === PARENT ? {} : null) } } as never }),
      isOpenBlocked: () => false,
    },
    personalChatScope: null,
    botsScope: {
      stateRoot: path.join(dir, "bots-rpc"),
      runtimeForDelivery: async () => ({ agentChatService: scoutChat, sessionService: { get: (id: string) => (id === "scout-rpc" ? {} : null) } } as never),
      peekRuntime: () => Promise.resolve({ agentChatService: scoutChat, sessionService: { get: (id: string) => (id === "scout-rpc" ? {} : null) } } as never),
    },
    stateDir: path.join(dir, "rpc-grad"),
  });
  const bridgeCall = vi.fn(async () => {
    // Caller Lead graduates to Scout while remote spawn RPC is in flight.
    service.rebindRemoteChildrenParent(PARENT, "scout-rpc", { kind: "bots" });
    oldLeadExists = false;
    return {
      machine: { machineKey: "mk-remote", name: "Mac mini" },
      project: { projectId: "p-remote", rootPath: "/remote/app" },
      result: { structuredContent: { domain: "chat", action: "createSession", result: { id: "remote-child-1", laneId: "lane-r1", provider: "codex" } } },
    };
  });
  const handler = createMultiProjectRpcRequestHandler({
    serverVersion: "test",
    projectRegistry: { list: () => [] } as never,
    agentMachineBridge: { call: bridgeCall as never, listMachines: vi.fn() },
    crossScopeChats: service,
    getAccountUserId: () => "user-1",
  });
  try {
    await handler({ jsonrpc: "2.0", id: 1, method: "ade/initialize", params: { clientName: "ade-cli", identity: { role: "agent", chatSessionId: PARENT } } });
    await handler({
      jsonrpc: "2.0",
      id: 2,
      method: "machines.call",
      params: {
        machine: "Mac mini",
        scope: { kind: "anyProject" },
        request: {
          method: "ade/actions/call",
          params: {
            name: "run_ade_action",
            arguments: {
              domain: "chat",
              action: "createSession",
              args: { provider: "codex", orchestrationParentSessionId: PARENT, spawnKind: "subagent", title: "Remote worker" },
            },
          },
        },
      },
    });
    expect(service.remoteChild("remote-child-1")).toMatchObject({ parentChatSessionId: "scout-rpc", formerParents: [PARENT] });
    expect(scoutChat.notifyRemoteChildSpawned).toHaveBeenCalledWith(expect.objectContaining({ parentSessionId: "scout-rpc", childSessionId: "remote-child-1" }));
    expect(oldLeadChat.notifyRemoteChildSpawned).not.toHaveBeenCalled();

    // Parent deleted mid-call: cascade delete cleans up remote subagent; keepSubagents / Scout delete preserves it; peers always stay.
    let aliveParents = new Set(["lead-del", "scout-keep-del"]);
    const delLeadChat = { permissionLevelOf: (id: string) => (aliveParents.has(id) ? "auto-edit" : null), remoteTurnIdOf: () => null, notifyRemoteChildSpawned: vi.fn() };
    const cleanupCalls: Array<{ method: string; action?: string; args?: Record<string, unknown> }> = [];
    const delService = createCrossScopeChats({
      projectRegistry: { list: () => [{ projectId: "proj-del", rootPath: "/projects/proj-del" }] },
      scopeRegistry: {
        get: async () => ({ runtime: { agentChatService: delLeadChat, sessionService: { get: (id: string) => (aliveParents.has(id) ? {} : null) } } as never }),
        getIfBooted: () => Promise.resolve({ runtime: { agentChatService: delLeadChat, sessionService: { get: (id: string) => (aliveParents.has(id) ? {} : null) } } as never }),
        isOpenBlocked: () => false,
      },
      personalChatScope: null,
      callRemote: async (input) => {
        const argsObj = (input.params as { arguments?: { action?: string; args?: Record<string, unknown> } }).arguments;
        cleanupCalls.push({ method: input.method, action: argsObj?.action, args: argsObj?.args });
        if (input.method === "chats.locate") return { scope: { kind: "project", projectId: "p-remote" } };
        if (argsObj?.action === "getSessionSummary") return { structuredContent: { orchestrationParentSessionId: "remote:device-here:lead-del", spawnKind: "subagent" } };
        return { structuredContent: { deleted: true } };
      },
      stateDir: path.join(dir, "rpc-del-orphan"),
    });
    let nextRemoteChildId = "remote-child-orphan";
    let onBridgeCall = () => {
      aliveParents.delete("lead-del");
      delService.router.deleteSubagentsElsewhere?.(["lead-del"]);
    };
    const delBridgeCall = vi.fn(async () => {
      onBridgeCall();
      return {
        machine: { machineKey: "mk-remote", name: "Mac mini" },
        project: { projectId: "p-remote", rootPath: "/remote/app" },
        result: { structuredContent: { domain: "chat", action: "createSession", result: { id: nextRemoteChildId, laneId: "lane-r2", provider: "codex" } } },
      };
    });
    const delHandler = createMultiProjectRpcRequestHandler({
      serverVersion: "test", projectRegistry: { list: () => [] } as never,
      agentMachineBridge: { call: delBridgeCall as never, listMachines: vi.fn() }, crossScopeChats: delService, getAccountUserId: () => "user-1",
    });
    const sendSpawn = (rpc: typeof delHandler, id: number, parentId: string, spawnKind: "subagent" | "peer") => rpc({
      jsonrpc: "2.0", id, method: "machines.call",
      params: { machine: "Mac mini", scope: { kind: "anyProject" }, request: { method: "ade/actions/call", params: { name: "run_ade_action", arguments: { domain: "chat", action: "createSession", args: { provider: "codex", orchestrationParentSessionId: parentId, spawnKind, title: "Worker" } } } } },
    });
    try {
      await delHandler({ jsonrpc: "2.0", id: 1, method: "ade/initialize", params: { clientName: "ade-cli", identity: { role: "agent", chatSessionId: "lead-del" } } });
      await sendSpawn(delHandler, 2, "lead-del", "subagent");
      expect(delService.remoteChild("remote-child-orphan")).toBeNull();
      expect(delService.countActiveRemoteChildren("lead-del")).toBe(0);
      expect(delLeadChat.notifyRemoteChildSpawned).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(cleanupCalls.some((c) => c.action === "deleteSession")).toBe(true));
      expect(cleanupCalls.find((c) => c.action === "deleteSession")?.args).toEqual({ sessionId: "remote-child-orphan", onlyIfSubagentOf: "remote:device-here:lead-del" });

      // Peer whose parent was cascade-deleted still records its wake token and is NEVER deleted.
      cleanupCalls.length = 0;
      nextRemoteChildId = "remote-peer-kept";
      await sendSpawn(delHandler, 3, "lead-del", "peer");
      expect(delService.remoteChild("remote-peer-kept")).toMatchObject({ parentChatSessionId: "lead-del", peer: true });
      expect(cleanupCalls).toEqual([]);

      // Parent deleted with keep semantics (keepSubagents: true or individual Scout delete -> no deleteSubagentsElsewhere): preserves remote subagent!
      const keepHandler = createMultiProjectRpcRequestHandler({
        serverVersion: "test", projectRegistry: { list: () => [] } as never,
        agentMachineBridge: { call: delBridgeCall as never, listMachines: vi.fn() }, crossScopeChats: delService, getAccountUserId: () => "user-1",
      });
      try {
        nextRemoteChildId = "remote-child-preserved";
        onBridgeCall = () => {
          aliveParents.delete("scout-keep-del");
          delService.router.cancelProvisioningForDeletedParents?.(["scout-keep-del"]);
        };
        await keepHandler({ jsonrpc: "2.0", id: 1, method: "ade/initialize", params: { clientName: "ade-cli", identity: { role: "agent", chatSessionId: "scout-keep-del" } } });
        await sendSpawn(keepHandler, 2, "scout-keep-del", "subagent");
        expect(delService.remoteChild("remote-child-preserved")).toMatchObject({ parentChatSessionId: "scout-keep-del" });
        expect(cleanupCalls).toEqual([]);
      } finally {
        keepHandler.dispose();
      }
    } finally {
      delHandler.dispose();
    }

    // Disposed/closed scope mid-call (parent STILL alive on disk): boots via locateChatBootingIfFound and keeps live subagent!
    let scopeBooted = true;
    const disposedScopeChat = {
      permissionLevelOf: (id: string) => (id === "lead-disposed" ? "auto-edit" : null),
      remoteTurnIdOf: () => null,
      notifyRemoteChildSpawned: vi.fn(),
    };
    const disposedCallRemote = vi.fn();
    const disposedService = createCrossScopeChats({
      projectRegistry: { list: () => [{ projectId: "proj-disp", rootPath: "/projects/proj-disp" }] },
      scopeRegistry: {
        get: async () => {
          scopeBooted = true;
          return { runtime: { agentChatService: disposedScopeChat, sessionService: { get: (id: string) => (id === "lead-disposed" ? {} : null) } } as never };
        },
        getIfBooted: () => (scopeBooted
          ? Promise.resolve({ runtime: { agentChatService: disposedScopeChat, sessionService: { get: (id: string) => (id === "lead-disposed" ? {} : null) } } as never })
          : null),
        isOpenBlocked: () => false,
      },
      personalChatScope: null,
      callRemote: disposedCallRemote,
      stateDir: path.join(dir, "rpc-disposed-scope"),
    });
    const disposedHandler = createMultiProjectRpcRequestHandler({
      serverVersion: "test",
      projectRegistry: { list: () => [] } as never,
      agentMachineBridge: {
        call: vi.fn(async () => {
          // Project scope unloads mid-call while parent remains alive on disk.
          scopeBooted = false;
          return {
            machine: { machineKey: "mk-remote", name: "Mac mini" },
            project: { projectId: "p-remote", rootPath: "/remote/app" },
            result: { structuredContent: { domain: "chat", action: "createSession", result: { id: "remote-child-alive", laneId: "lane-r3", provider: "codex" } } },
          };
        }) as never,
        listMachines: vi.fn(),
      },
      crossScopeChats: disposedService,
      getAccountUserId: () => "user-1",
    });
    try {
      await disposedHandler({ jsonrpc: "2.0", id: 1, method: "ade/initialize", params: { clientName: "ade-cli", identity: { role: "agent", chatSessionId: "lead-disposed" } } });
      await sendSpawn(disposedHandler, 2, "lead-disposed", "subagent");
      expect(scopeBooted).toBe(true);
      expect(disposedService.remoteChild("remote-child-alive")).toMatchObject({ parentChatSessionId: "lead-disposed" });
      expect(disposedCallRemote).not.toHaveBeenCalled();
      expect(disposedScopeChat.notifyRemoteChildSpawned).toHaveBeenCalledWith(expect.objectContaining({ parentSessionId: "lead-disposed", childSessionId: "remote-child-alive" }));
    } finally {
      disposedHandler.dispose();
    }

    // Open-blocked or unbootable parent scope mid-call fails open (never deletes live remote subagent).
    for (const mode of ["open-blocked", "boot-error"] as const) {
      let midCallBooted = true;
      const failOpenCallRemote = vi.fn();
      const failOpenRuntime = { agentChatService: { permissionLevelOf: () => "auto-edit", remoteTurnIdOf: () => null, notifyRemoteChildSpawned: vi.fn() }, sessionService: { get: (id: string) => (id === `lead-${mode}` ? {} : null) } };
      const failOpenService = createCrossScopeChats({
        projectRegistry: { list: () => [{ projectId: `proj-${mode}`, rootPath: `/projects/${mode}` }] },
        scopeRegistry: { get: async () => { throw new Error("SQLite busy"); }, getIfBooted: () => (midCallBooted ? Promise.resolve({ runtime: failOpenRuntime as never }) : null), isOpenBlocked: () => mode === "open-blocked" && !midCallBooted },
        personalChatScope: null, callRemote: failOpenCallRemote, stateDir: path.join(dir, `rpc-${mode}`),
      });
      const failOpenHandler = createMultiProjectRpcRequestHandler({
        serverVersion: "test", projectRegistry: { list: () => [] } as never, crossScopeChats: failOpenService, getAccountUserId: () => "user-1",
        agentMachineBridge: {
          call: vi.fn(async () => {
            midCallBooted = false;
            return { machine: { machineKey: "mk-remote", name: "Mac mini" }, project: { projectId: "p-remote", rootPath: "/remote/app" }, result: { structuredContent: { domain: "chat", action: "createSession", result: { id: `child-${mode}`, laneId: "lane-r4", provider: "codex" } } } };
          }) as never,
          listMachines: vi.fn(),
        },
      });
      try {
        await failOpenHandler({ jsonrpc: "2.0", id: 1, method: "ade/initialize", params: { clientName: "ade-cli", identity: { role: "agent", chatSessionId: `lead-${mode}` } } });
        await sendSpawn(failOpenHandler, 2, `lead-${mode}`, "subagent");
        expect(failOpenService.remoteChild(`child-${mode}`)).toMatchObject({ parentChatSessionId: `lead-${mode}` });
        expect(failOpenCallRemote).not.toHaveBeenCalled();
      } finally {
        failOpenHandler.dispose();
      }
    }

    // Without callRemote transport, deleteOrphanedRemoteSubagent logs structured warning and returns "no_transport".
    const noTransportWarn = vi.fn();
    const noTransportService = createCrossScopeChats({
      projectRegistry: { list: () => [] },
      scopeRegistry: { get: async () => { throw new Error("unused"); }, getIfBooted: () => null, isOpenBlocked: () => false },
      personalChatScope: null,
      logger: { info: vi.fn(), warn: noTransportWarn },
      stateDir: path.join(dir, "rpc-no-transport"),
    });
    await expect(noTransportService.deleteOrphanedRemoteSubagent({ parentChatSessionId: "p", childSessionId: "c", machineKey: "mk" })).resolves.toBe("no_transport");
    expect(noTransportWarn).toHaveBeenCalledWith("cross_scope_chats.orphan_subagent_not_deleted", expect.objectContaining({ childSessionId: "c", outcome: "no_transport" }));
  } finally {
    handler.dispose();
  }
});

it("cancelProvisioningForDeletedParents cancels only provisioning Cloud launches, prunes mirrored cards, and never touches project or started chats", async () => {
  const cancelled: Array<{ launchId: string; parentChatSessionId: string }> = [];
  const callRemote = vi.fn();
  const deleteSubagentsOfDeletedParents = vi.fn(async () => undefined);
  let parentsRef: ReturnType<typeof createCloudLaunchParents> | null = null;
  const projectRuntime = {
    agentChatService: { deleteSubagentsOfDeletedParents },
    sessionService: { get: () => null },
  };
  const service = createCrossScopeChats({
    projectRegistry: { list: () => [{ projectId: "proj-1", rootPath: "/projects/proj-1" }] },
    scopeRegistry: {
      get: async () => ({ runtime: projectRuntime as never }),
      getIfBooted: () => Promise.resolve({ runtime: projectRuntime as never }),
      isOpenBlocked: () => false,
    },
    personalChatScope: null,
    callRemote,
    cancelCloudLaunch: async (input) => {
      cancelled.push(input);
      return { launch: { launchId: input.launchId, phase: "cancelled" } };
    },
    onDeleteParents: (ids) => { parentsRef?.discardPendingForParents(ids); },
    stateDir: path.join(dir, "scout-delete-provisioning"),
  });
  parentsRef = createCloudLaunchParents({
    chats: service,
    cancelCloudLaunch: async (input) => {
      cancelled.push(input);
      return { launch: { launchId: input.launchId, phase: "cancelled" } };
    },
    thisMachine: async () => ({ deviceId: "device-here", machineKey: "key-here", name: "MacBook" }),
  });

  // Record: unbound provisioning Cloud subagent (should cancel), bound still-provisioning Cloud subagent
  // (machineKey bound during clone before agentStarted — should cancel), started Cloud subagent (must stay),
  // peer (must stay), and active mirrored card (should prune).
  service.recordRemoteChild({
    parentChatSessionId: "scout-del",
    parentScope: { kind: "bots" },
    childSessionId: "prov-launch",
    machineKey: null,
    machineName: "DAEX Cloud",
    cloud: true,
    wakeToken: "tok-prov",
  });
  service.recordRemoteChild({
    parentChatSessionId: "scout-del",
    parentScope: { kind: "bots" },
    childSessionId: "bound-prov-launch",
    machineKey: null,
    machineName: "DAEX Cloud",
    cloud: true,
    wakeToken: "tok-bound-prov",
  });
  service.bindRemoteChild("bound-prov-launch", { machineKey: "mk-bound-prov", machineName: "Cloning Box", started: false });
  service.recordRemoteChild({
    parentChatSessionId: "scout-del",
    parentScope: { kind: "bots" },
    childSessionId: "started-launch",
    machineKey: "mk-started",
    machineName: "DAEX Cloud",
    cloud: true,
    wakeToken: "tok-started",
  });
  service.recordRemoteChild({
    parentChatSessionId: "scout-del",
    parentScope: { kind: "bots" },
    childSessionId: "peer-launch",
    machineKey: null,
    machineName: "DAEX Cloud",
    cloud: true,
    peer: true,
    wakeToken: "tok-peer",
  });
  service.router.mirrorChildPendingInput?.({
    kind: "open",
    parentSessionId: "scout-del",
    childSessionId: "local-child",
    childProjectRoot: "/projects/proj-1",
    childItemId: "item-open",
    eventKind: "tool_call",
    description: "Wait",
    request: { requestId: "item-open", itemId: "item-open", source: "codex", kind: "question", questions: [], allowsFreeform: true, blocking: true, canProceedWithoutAnswer: false },
  });
  expect(service.router.collectExternalChildPendingInputs?.("scout-del")).toHaveLength(1);

  service.router.cancelProvisioningForDeletedParents?.(["scout-del"]);
  await vi.waitFor(() => expect(cancelled).toEqual([
    { launchId: "prov-launch", parentChatSessionId: "scout-del" },
    { launchId: "bound-prov-launch", parentChatSessionId: "scout-del" },
  ]));
  expect(service.router.collectExternalChildPendingInputs?.("scout-del")).toEqual([]);
  expect(deleteSubagentsOfDeletedParents).not.toHaveBeenCalled();
  expect(callRemote).not.toHaveBeenCalled();
  expect(service.countActiveRemoteChildren("scout-del")).toBe(1); // started-launch remains untouched

  // Mid-cancel race: a provisioning launch that flips to `launch_started` mid-cancel falls through to remote subagent delete.
  const raceCalls: Array<{ method: string; action?: string }> = [];
  const raceService = createCrossScopeChats({
    projectRegistry: { list: () => [{ projectId: "proj-1", rootPath: "/projects/proj-1" }] },
    scopeRegistry: {
      get: async () => ({ runtime: projectRuntime as never }),
      getIfBooted: () => Promise.resolve({ runtime: projectRuntime as never }),
      isOpenBlocked: () => false,
    },
    personalChatScope: null,
    callRemote: async (input) => {
      const action = (input.params as { arguments?: { action?: string } }).arguments?.action;
      raceCalls.push({ method: input.method, action });
      if (input.method === "chats.locate") return { scope: { kind: "project", projectId: "proj-cloud" } };
      if (action === "getSessionSummary") {
        return { structuredContent: { orchestrationParentSessionId: "remote:device-here:scout-race", spawnKind: "subagent" } };
      }
      return { structuredContent: { deleted: true } };
    },
    cancelCloudLaunch: createCloudLaunchCancel(async () => {
      raceService.bindRemoteChild("race-launch", { machineKey: "mk-raced", machineName: "Cloud Box", started: true });
      throw new Error(chatLaunchAlreadyStartedMessage("chat"));
    }),
    stateDir: path.join(dir, "scout-delete-race"),
  });
  raceService.recordRemoteChild({
    parentChatSessionId: "scout-race",
    parentScope: { kind: "bots" },
    childSessionId: "race-launch",
    machineKey: null,
    machineName: "DAEX Cloud",
    cloud: true,
    wakeToken: "tok-race",
  });
  raceService.router.cancelProvisioningForDeletedParents?.(["scout-race"]);
  await vi.waitFor(() => expect(raceCalls.some((c) => c.action === "deleteSession")).toBe(true));
  expect(raceService.countActiveRemoteChildren("scout-race")).toBe(0);

  // Evicted launch record (`cancelCloudLaunch` returns null -> false): re-reads disk and falls through to remote delete.
  const evictedCalls: Array<{ method: string; action?: string }> = [];
  const evictedService = createCrossScopeChats({
    projectRegistry: { list: () => [{ projectId: "proj-1", rootPath: "/projects/proj-1" }] },
    scopeRegistry: {
      get: async () => ({ runtime: projectRuntime as never }),
      getIfBooted: () => Promise.resolve({ runtime: projectRuntime as never }),
      isOpenBlocked: () => false,
    },
    personalChatScope: null,
    callRemote: async (input) => {
      const action = (input.params as { arguments?: { action?: string } }).arguments?.action;
      evictedCalls.push({ method: input.method, action });
      if (input.method === "chats.locate") return { scope: { kind: "project", projectId: "proj-cloud" } };
      if (action === "getSessionSummary") {
        return { structuredContent: { orchestrationParentSessionId: "remote:device-here:scout-evicted", spawnKind: "subagent" } };
      }
      return { structuredContent: { deleted: true } };
    },
    cancelCloudLaunch: async () => {
      evictedService.bindRemoteChild("evicted-launch", { machineKey: "mk-evicted", machineName: "Cloud Box", started: true });
      return null;
    },
    stateDir: path.join(dir, "scout-delete-evicted"),
  });
  evictedService.recordRemoteChild({
    parentChatSessionId: "scout-evicted",
    parentScope: { kind: "bots" },
    childSessionId: "evicted-launch",
    machineKey: null,
    machineName: "DAEX Cloud",
    cloud: true,
    wakeToken: "tok-evicted",
  });
  evictedService.router.cancelProvisioningForDeletedParents?.(["scout-evicted"]);
  await vi.waitFor(() => expect(evictedCalls.some((c) => c.action === "deleteSession")).toBe(true));
  expect(evictedService.countActiveRemoteChildren("scout-evicted")).toBe(0);
});
