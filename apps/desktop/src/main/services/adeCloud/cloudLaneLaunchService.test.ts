import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCloudLaneLaunchService, type CloudLaneLaunchDeps, type CloudLaneLaunchService } from "./cloudLaneLaunchService";
import { CLOUD_LAUNCH_UNKNOWN_SENTENCE } from "../../../shared/cloudLaunchCard";
import { LAUNCH_MESSAGE_UNSURE_SENTENCE } from "../../../shared/chatUserMessageStatus";
import { CANCEL_PIPELINE_WAIT_MS } from "./cloudLaneLaunchSteps";
import { REMOTE_TARGET_NOT_FOUND_MESSAGE } from "../../../shared/types/remoteRuntime";
import { createFoundCloudLaunches } from "./foundCloudLaunches";
import { CloudProviderError } from "./cloudProvider";
import HANDED_OFF_RECORD from "./__fixtures__/handedOffCloudLaunch.json";
import { encodeRoutePresetId } from "../../../shared/harnessRoutes";
import { CLOUD_COMPUTER_KEPT_CODE, CLOUD_LAUNCH_CANCELLED_COMPUTER_KEPT, type CloudLaunchRecord } from "../../../../../account-directory/src/cloud/contract";
import type { ChatLaunchEvent, ChatLaunchSnapshot } from "../../../shared/types";

const LAUNCH_ID = HANDED_OFF_RECORD.snapshot.launchId;
const INSTANCE_ID = HANDED_OFF_RECORD.snapshot.cloud.instanceId;
const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined };

const services: CloudLaneLaunchService[] = [];
afterEach(() => {
  for (const service of services.splice(0)) service.dispose();
});

/**
 * A launch already handed to its computer's brain, mid-setup (a real record:
 * the environment stage was running when that computer was deleted). `saved`:
 * what this app saved of it. `resumes`: this app starts now, and picks it up.
 */
function handedOffLaunch(
  getLaunch: () => Promise<unknown>,
  options: {
    creator?: Record<string, unknown>; emit?: (event: ChatLaunchEvent) => void; saved?: Partial<ChatLaunchSnapshot>; resumes?: boolean;
    /** What else the record holds; `recordsDir`: the folder of an earlier start of the app, with what that one left. */
    record?: Record<string, unknown>; recordsDir?: string; answers?: Record<string, () => Promise<unknown>>;
  } = {},
) {
  const recordsDir = options.recordsDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "cloud-lane-launch-"));
  if (!options.recordsDir) {
    fs.writeFileSync(path.join(recordsDir, `${LAUNCH_ID}.json`), JSON.stringify({ ...HANDED_OFF_RECORD, ...options.record, snapshot: { ...HANDED_OFF_RECORD.snapshot, ...options.saved } }));
  }
  const callChatAction = vi.fn(async (_binding: unknown, action: string, _args?: unknown) => {
    if (action === "getLaunch") return await getLaunch();
    if (options.answers?.[action]) return await options.answers[action]();
    throw new Error(`the computer is gone (${action})`);
  });
  const service = createCloudLaneLaunchService({
    recordsDir,
    logger: quiet,
    emit: options.emit ?? (() => undefined),
    // A list without the computer proves nothing, and nothing here asks for one to end a launch.
    creator: { client: async () => ({ listInstances: async () => [], getInstance: async () => { throw new CloudProviderError("Not on this account.", "not_found", 404); } }), directoryBaseUrl: () => null, ...options.creator },
    removeAccountMachine: async () => undefined,
    pairMachine: async (machineKey: string) => ({ targetId: machineKey }),
    connect: async () => true,
    listProjects: async () => [],
    resolveBinding: async () => HANDED_OFF_RECORD.snapshot.cloud.binding,
    callChatAction,
    subscribeChatLaunchEvents: async () => () => undefined,
    // Unless the case is about it, nothing resumes on its own here: each read below is the test's.
    resumeDelayMs: options.resumes ? 0 : 60 * 60_000,
  } as unknown as CloudLaneLaunchDeps);
  services.push(service);
  return { service, callChatAction, recordsDir };
}

const unreachable = async () => {
  throw new Error("connect ECONNREFUSED");
};

const AGENT_BEGAN = "The computer was deleted while its agent started.";
const GONE = { computerDeleted: true, computerDeletedBy: "other" as const };

/** DAEX Cloud's answer about the launch. `null`: it doesn't answer. `"unknown"`: it has no such launch any more. */
function serverSays(says: Partial<CloudLaunchRecord> | "unknown" | null, agent = "pending") {
  let server = {
    launchId: LAUNCH_ID, state: "running", kind: "chat", sizeId: "medium", projectOrigin: "github.com/arul28/ade", laneId: null, laneName: null,
    instanceId: INSTANCE_ID, request: null, approval: null, sessionId: agent === "pending" ? null : LAUNCH_ID, error: null, createdAt: 1, updatedAt: 1, expiresAt: 0,
    stages: [{ id: "agent", label: "Start the agent", status: agent }],
    ...(says && says !== "unknown" ? says : {}),
  };
  const starts: Array<Record<string, unknown>> = [];
  let started: () => void = () => undefined;
  const start = new Promise<void>((resolve) => { started = resolve; });
  const fetch = async (_url: string, init: { method: string; body?: string }) => {
    if (init.method === "POST" && init.body?.includes(LAUNCH_ID)) {
      starts.push(JSON.parse(init.body) as Record<string, unknown>);
      started();
    }
    if (says === null) return new Response("{}", { status: 503 });
    return says === "unknown" ? new Response("{}", { status: 404 }) : new Response(JSON.stringify(server), { status: 200 });
  };
  /** From now on the server says this. */
  const now = (next: Partial<CloudLaunchRecord>) => { server = { ...server, ...next, updatedAt: server.updatedAt + 1 } as typeof server; };
  return { creator: { directoryBaseUrl: () => "https://account.test", getAccountToken: async () => "token", fetch }, starts, start, now };
}

describe("a cloud lane launch whose computer does not answer", () => {
  it.each([
    ["the server doesn't answer: it goes on", null, "pending", { phase: "running", cloud: { checking: true } }],
    ["the server says that it runs: it goes on", {}, "pending", { phase: "running", cloud: { checking: true } }],
    ["nobody deleted the computer, and its agent had not started: a failure", { state: "failed", error: "Lost.", ...GONE }, "pending", { phase: "failed", error: "Lost.", cloud: { computerGone: true, retryRefused: false } }],
    ["an older server knows only its own state: that counts", { state: "failed", error: "Lost." }, "pending", { phase: "failed", error: "Lost." }],
    ["its agent had started, with a setup step still in the background: no failure", { state: "cancelled", ...GONE }, "done", { phase: "completed", error: null }],
    ["somebody deleted its lane before the agent started: no failure", { state: "cancelled", computerDeleted: true, computerDeletedBy: "person" }, "pending", { phase: "cancelled", error: null }],
    ["it was done: so it is here", { state: "done" }, "done", { phase: "completed", sessionId: LAUNCH_ID }],
  ] as const)("%s", async (_label, says, agent, expected) => {
    const { service } = handedOffLaunch(unreachable, { creator: serverSays(says as Partial<CloudLaunchRecord> | null, agent).creator });
    const snapshot = await service.get({ launchId: LAUNCH_ID });
    expect(snapshot).toMatchObject(expected);
    expect(snapshot?.stages.some((stage) => stage.status === "failed")).toBe(expected.phase === "failed");
  });

  it("follows the computer that a Retry on another device made, and ends nothing", async () => {
    const phases: string[] = [];
    const server = serverSays({ state: "making", instanceId: "another-one" });
    const { service } = handedOffLaunch(unreachable, { creator: server.creator, emit: (event) => { if (event.type === "launch-updated") phases.push(event.launch.phase); } });
    await service.get({ launchId: LAUNCH_ID });
    await vi.waitFor(async () => expect((await service.get({ launchId: LAUNCH_ID }))?.cloud?.instanceId).toBe("another-one"));
    expect(new Set(phases)).toEqual(new Set(["running"]));
    expect(server.starts.every((start) => start.retry !== true)).toBe(true);
  });

  it.each([
    ["no launch", (answer: (value: unknown) => void) => answer(null)],
    ["an error", (_answer: unknown, reject: (error: Error) => void) => reject(new Error("closed"))],
    ["an older state", (answer: (value: unknown) => void) => answer({ ...HANDED_OFF_RECORD.snapshot, phase: "failed", sequence: 1_000_000 })],
  ])("takes nothing from the computer before a Retry once the new one is followed: %s", async (_label, answerLate) => {
    let answer: (value: unknown) => void = () => undefined;
    let reject: (error: Error) => void = () => undefined;
    const lateRead = new Promise((resolve, fail) => { answer = resolve; reject = fail; });
    let reads = 0;
    const events: ChatLaunchEvent[] = [];
    const { service } = handedOffLaunch(async () => (++reads === 1 ? await lateRead : await unreachable()), {
      creator: serverSays({ state: "making", instanceId: "another-one" }).creator, emit: (event) => events.push(event),
    });
    const first = service.get({ launchId: LAUNCH_ID });
    await service.get({ launchId: LAUNCH_ID });
    await vi.waitFor(async () => expect((await service.get({ launchId: LAUNCH_ID }))?.cloud?.instanceId).toBe("another-one"));
    answerLate(answer, reject);
    await first;
    expect(await service.get({ launchId: LAUNCH_ID })).toMatchObject({ phase: "running", cloud: { instanceId: "another-one", handedOff: false } });
    expect(events.map((event) => event.type)).not.toContain("launch-removed");
  });

  it("stays ended when a read already out comes back, and Delete closes it without the computer", async () => {
    let answerLateRead: (value: unknown) => void = () => undefined;
    const lateRead = new Promise((resolve) => { answerLateRead = resolve; });
    let reads = 0;
    const { service, callChatAction } = handedOffLaunch(async () => (++reads === 1 ? await lateRead : await unreachable()), { creator: serverSays({ state: "failed", ...GONE }).creator });

    const first = service.get({ launchId: LAUNCH_ID });
    expect((await service.get({ launchId: LAUNCH_ID }))?.phase).toBe("failed");
    // The read that was out before the computer was found gone says "running".
    answerLateRead({ ...HANDED_OFF_RECORD.snapshot, sequence: HANDED_OFF_RECORD.snapshot.sequence + 10_000 });
    await first;
    expect((await service.get({ launchId: LAUNCH_ID }))?.phase).toBe("failed");

    const cancelled = await service.cancel({ launchId: LAUNCH_ID });
    expect(cancelled?.phase).toBe("cancelled");
    expect(callChatAction.mock.calls.map(([, action]) => action)).not.toContain("cancelLaunch");
  });
});

describe("a message that still waited when the app closed, on a computer that keeps the launch no more", () => {
  const waiting = (id: string) => ({ id, text: `Then do ${id}`, createdAt: "2026-11-16T01:10:00.000Z" });
  const withMessages = (...ids: string[]) => ({
    saved: { queuedMessages: ids.map(waiting) } as Partial<ChatLaunchSnapshot>, record: { pendingMessageIds: ids, triedMessageIds: [] }, resumes: true,
  });
  const dropped = async () => null;
  const never = () => new Promise<unknown>(() => undefined);
  const sentTo = (calls: { mock: { calls: unknown[][] } }, action: string) => calls.mock.calls.filter((call) => call[1] === action).map((call) => (call[2] as { args: { clientSendId: string } }).args.clientSendId);
  const done = () => serverSays({ state: "done" }, "done").creator;
  const queued = async (service: CloudLaneLaunchService) => (await service.get({ launchId: LAUNCH_ID }))?.queuedMessages.map(({ id, deliveryError }) => [id, deliveryError ?? null]);

  it("keeps it and its files while the server is silent, and sends it to the chat once, in order, when the server says done", async () => {
    const first = handedOffLaunch(dropped, { ...withMessages("a", "b"), creator: serverSays(null).creator });
    const copy = path.join(first.recordsDir, "files", LAUNCH_ID, "notes.txt");
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.writeFileSync(copy, "notes");
    await vi.waitFor(async () => expect((await first.service.get({ launchId: LAUNCH_ID }))?.cloud?.checking).toBe(true));
    expect(await queued(first.service)).toEqual([["a", null], ["b", null]]);
    first.service.dispose();

    const { recordsDir } = first;
    const second = handedOffLaunch(dropped, { recordsDir, resumes: true, creator: done(), answers: { sendMessage: async () => ({ ok: true }) } });
    expect(fs.existsSync(copy)).toBe(true);
    await vi.waitFor(async () => expect(await queued(second.service)).toEqual([]));
    expect(sentTo(second.callChatAction, "sendMessage")).toEqual(["a", "b"]);
    expect([first, second].flatMap(({ callChatAction }) => sentTo(callChatAction, "queueLaunchMessage"))).toEqual([]);
    second.service.dispose();
    expect(handedOffLaunch(dropped, { recordsDir }).service.list()).toEqual([]);
  });

  it.each([
    ["the chat has it: the next one goes", [{ event: { type: "user_message", text: "Then do a", clientSendId: "a" } }], [], ["b"]],
    ["the chat does not show it: the person decides, and nothing goes twice", [], [["a", LAUNCH_MESSAGE_UNSURE_SENTENCE], ["b", null]], []],
  ])("one that went out with no answer before the app closed: %s", async (_label, events, left, sent) => {
    const running = async () => ({ ...HANDED_OFF_RECORD.snapshot, phase: "completed", agentStarted: true, sessionCreated: true });
    const first = handedOffLaunch(running, { ...withMessages("a", "b"), creator: done(), answers: { queueLaunchMessage: never } });
    await vi.waitFor(() => expect(sentTo(first.callChatAction, "queueLaunchMessage")).toEqual(["a"]));
    first.service.dispose();
    // Two more starts of the app: neither sends it again.
    const starts = [0, 1].map(() => () => handedOffLaunch(dropped, {
      recordsDir: first.recordsDir, resumes: true, creator: done(), answers: { sendMessage: async () => ({ ok: true }), getChatEventHistory: async () => ({ events }) },
    }));
    const seen: string[] = [];
    for (const start of starts) {
      const { service, callChatAction } = start();
      await vi.waitFor(async () => expect(await queued(service) ?? []).toEqual(left));
      if (left.length) await vi.waitFor(() => expect(callChatAction.mock.calls.map((call) => call[1])).toContain("getChatEventHistory"));
      seen.push(...sentTo(callChatAction, "sendMessage"), ...sentTo(callChatAction, "queueLaunchMessage"));
      if (left.length && start === starts[1]) {
        // The person writes on: what waited behind it goes first.
        await service.queueMessage({ launchId: LAUNCH_ID, text: "Go on", clientSendId: "c" });
        await vi.waitFor(() => expect(sentTo(callChatAction, "sendMessage")).toEqual(["b", "c"]));
      }
      service.dispose();
    }
    expect(seen).toEqual(sent);
  });

  it.each([
    ["a first send goes to the chat", [], ["a"], []],
    ["one that went out before with no answer does not", ["a"], [], [["a", LAUNCH_MESSAGE_UNSURE_SENTENCE]]],
  ])("the launch expires there just before the send: %s", async (_label, tried, sent, left) => {
    let reads = 0;
    const setup = withMessages("a");
    const { service, callChatAction } = handedOffLaunch(async () => (++reads === 1 ? { ...HANDED_OFF_RECORD.snapshot, phase: "completed", agentStarted: true } : null), {
      ...setup, record: { ...setup.record, triedMessageIds: tried }, creator: done(),
      answers: { queueLaunchMessage: async () => { throw new Error(`Launch not found: ${LAUNCH_ID}`); }, sendMessage: async () => ({ ok: true }), getChatEventHistory: async () => ({ events: [] }) },
    });
    await vi.waitFor(() => expect(sentTo(callChatAction, "queueLaunchMessage")).toEqual(["a"]));
    await vi.waitFor(async () => expect(await queued(service)).toEqual(left));
    expect(sentTo(callChatAction, "sendMessage")).toEqual(sent);
  });
});

describe("a cloud lane launch that this app saved as failed", () => {
  const saved = { phase: "failed" as const, error: "The computer was deleted." };

  it("Retry asks the server for a new computer, and never the one that is gone", async () => {
    const server = serverSays({ state: "failed", ...GONE });
    const { service, callChatAction } = handedOffLaunch(unreachable, { creator: server.creator, saved });

    expect((await service.retry({ launchId: LAUNCH_ID }))?.phase).toBe("running");
    await server.start;

    expect(server.starts[0]).toMatchObject({ launchId: LAUNCH_ID, retry: true });
    expect(callChatAction.mock.calls.map(([, action]) => action)).not.toContain("retryLaunch");
  });

  // Each of these could run the prompt a second time.
  it.each([
    ["the agent had begun", { state: "failed", error: AGENT_BEGAN, ...GONE }, "failed", AGENT_BEGAN],
    ["the agent had begun, on a computer that is there", { state: "failed", error: "No model." }, "failed", "No model."],
    ["the launch expired on the server, which would start it from the beginning", "unknown", "pending", CLOUD_LAUNCH_UNKNOWN_SENTENCE],
    ["the server doesn't answer", null, "pending", "can't reach"],
  ] as const)("Retry says why, and starts nothing: %s", async (_label, says, agent, why) => {
    const server = serverSays(says as Partial<CloudLaunchRecord> | "unknown" | null, agent);
    const { service, callChatAction } = handedOffLaunch(unreachable, { creator: server.creator, saved });
    await expect(service.retry({ launchId: LAUNCH_ID })).rejects.toThrow(why);
    expect(server.starts).toEqual([]);
    expect(callChatAction).not.toHaveBeenCalled();
    if (says !== null) expect((await service.get({ launchId: LAUNCH_ID }))?.cloud?.retryRefused).toBe(true);
  });

  it.each([
    ["runs", { state: "running" }, "running", "running"],
    ["is done", { state: "done" }, "done", "completed"],
  ] as const)("Retry of a launch that another device resumed on the same computer sends nothing, and follows it: it %s", async (_label, says, agent, phase) => {
    const server = serverSays(says, agent);
    const { service, callChatAction } = handedOffLaunch(unreachable, { creator: server.creator, saved });
    expect(await service.retry({ launchId: LAUNCH_ID })).toMatchObject({ phase, error: null });
    expect(server.starts).toEqual([]);
    expect(callChatAction.mock.calls.map(([, action]) => action)).not.toContain("retryLaunch");
  });

  // The start's answer was lost, or its computer was not found in time: the app closed with a failure on the card.
  it.each([INSTANCE_ID, null])("picks up a launch that failed only here before the hand-off (computer %s), and never sends its prompt again", async (instanceId) => {
    vi.useFakeTimers();
    try {
      const server = serverSays({}, "running");
      const { service } = handedOffLaunch(unreachable, {
        creator: server.creator, resumes: true,
        saved: { ...saved, cloud: { ...HANDED_OFF_RECORD.snapshot.cloud, handedOff: false, binding: null, machineKey: null, instanceId } as never },
      });
      const card = async () => await service.get({ launchId: LAUNCH_ID });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await card()).toMatchObject({ phase: "running", error: null, startedAt: HANDED_OFF_RECORD.snapshot.startedAt, cloud: { instanceId: INSTANCE_ID } });
      // Its computer can't be found for a long time: that is no failure, and the server still ends it.
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(await card()).toMatchObject({ phase: "running", cloud: { checking: true } });
      server.now({ state: "failed", error: "Lost.", ...GONE, stages: [{ id: "agent", label: "", status: "pending" }] as never });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await card()).toMatchObject({ phase: "failed", error: "Lost.", cloud: { computerGone: true, retryRefused: false } });
      expect(server.starts).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("Retry after somebody deleted the lane on purpose starts nothing, and the failure goes", async () => {
    const server = serverSays({ state: "cancelled", computerDeleted: true, computerDeletedBy: "person" }, "done");
    const { service } = handedOffLaunch(unreachable, { creator: server.creator, saved });
    expect(await service.retry({ launchId: LAUNCH_ID })).toMatchObject({ phase: "completed", error: null });
    expect(server.starts).toEqual([]);
  });

  it.each([
    ["its agent had started: the failure goes", { state: "cancelled", ...GONE }, "done", "completed"],
    ["the server has no such launch any more: the card goes", "unknown", "pending", "removed"],
  ] as const)("asks the server once when the app starts: %s", async (_label, says, agent, outcome) => {
    const outcomes: string[] = [];
    handedOffLaunch(unreachable, {
      creator: serverSays(says as Partial<CloudLaunchRecord> | "unknown", agent).creator, saved, resumes: true,
      emit: (event) => outcomes.push(event.type === "launch-removed" ? "removed" : event.launch.phase),
    });
    await vi.waitFor(() => expect(outcomes).toEqual([outcome]));
  });
});

describe("a handed-off cloud lane launch whose setup moves its computer up", () => {
  it("shows the 16 GB computer a Medium became, though the nearest tier of both is Medium", async () => {
    const note = "Setup needed more than 8 GB, so DAEX moved this computer to 16 GB, which uses more credits.";
    const server = {
      launchId: LAUNCH_ID, state: "running", kind: "chat", sizeId: null, shapeId: "c-4x16", autoSize: null,
      autoSizeShape: { shapeId: "c-4x16", sizeId: "medium", why: "setup_memory", note },
      projectOrigin: "github.com/arul28/ade", instanceId: INSTANCE_ID, request: null, approval: null, sessionId: null, error: null, createdAt: 1, updatedAt: 1, expiresAt: 0, stages: [],
    };
    const computerRow = (launch: ChatLaunchSnapshot | undefined) => launch?.stages.find((stage) => stage.id === "computer")?.detail;
    let shown: (detail: string) => void = () => undefined;
    const published = new Promise<string>((resolve) => { shown = resolve; });
    const { service } = handedOffLaunch(async () => ({
      ...HANDED_OFF_RECORD.snapshot,
      sequence: HANDED_OFF_RECORD.snapshot.sequence + 1,
      stages: HANDED_OFF_RECORD.snapshot.stages.map((stage) => (stage.id === "environment" ? { ...stage, detail: note, autoSize: { why: "setup_memory", to: "c-4x16" } } : stage)),
    }), {
      creator: { directoryBaseUrl: () => "https://account.test", getAccountToken: async () => "token", fetch: async () => new Response(JSON.stringify(server), { status: 200 }) },
      emit: (event) => {
        const detail = computerRow((event as { launch?: ChatLaunchSnapshot }).launch);
        if (detail?.includes("16 GB")) shown(detail);
      },
    });

    // The one snapshot the brain sends: nothing after it would show the size later.
    await service.get({ launchId: LAUNCH_ID });

    expect(await published).toBe(`Standard · 4 CPU, 16 GB. ${note}`);
  });
});

describe("a cloud lane launch before the server has a record", () => {
  it.each(["retry delay", "token refresh"])("does not send another start after Cancel during a %s", async (wait) => {
    const waiting = Promise.withResolvers<void>();
    const cancelled = Promise.withResolvers<void>();
    const requests: string[] = [];
    const recordsDir = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-lane-launch-"));
    const service = createCloudLaneLaunchService({
      recordsDir,
      logger: quiet,
      emit: (event: ChatLaunchEvent) => {
        if (event.type === "launch-updated" && event.launch.phase === "cancelled") cancelled.resolve();
      },
      creator: {
        client: async () => ({ listInstances: async () => [] }),
        directoryBaseUrl: () => "https://account.test",
        getAccountToken: async (options?: { forceRefresh?: boolean }) => {
          if (options?.forceRefresh) {
            waiting.resolve();
            await cancelled.promise;
          }
          return "token";
        },
        fetch: async (_url: string, init: { method: string }) => {
          requests.push(init.method);
          if (init.method === "DELETE") return new Response(null, { status: 404 });
          return wait === "token refresh"
            ? Response.json({ code: "account_token_stale" }, { status: 401 })
            : new Response(null, { status: 503 });
        },
      },
      sleep: (ms: number) => {
        // Let Cancel wait for the pipeline and leave background cleanup parked.
        if (ms === CANCEL_PIPELINE_WAIT_MS) return new Promise<void>(() => {});
        waiting.resolve();
        return cancelled.promise;
      },
    } as unknown as CloudLaneLaunchDeps);
    try {
      await service.start({
        originUrl: "https://github.com/arul28/ADE.git",
        args: { launchId: LAUNCH_ID, kind: "lane", mode: "background", prompt: "", cloud: { sizeId: "small" } },
      });
      await waiting.promise;
      expect((await service.cancel({ launchId: LAUNCH_ID }))?.phase).toBe("cancelled");
      expect(requests).toEqual(["POST", "DELETE"]);
    } finally {
      service.dispose();
      fs.rmSync(recordsDir, { recursive: true, force: true });
    }
  });
});

describe("a cloud lane launch whose computer still clones", () => {
  // `kept`: someone used the computer and the person never chose to delete that work, so the server kept it,
  // and nothing here may delete it either. `deleteComputer`: the person's yes after that warning.
  it.each<[string, { deleteComputer: boolean; kept: boolean }]>([
    ["a cancel deletes the computer after the pairing lands", { deleteComputer: false, kept: false }],
    ["a cancel the server answers with a kept computer deletes nothing here", { deleteComputer: false, kept: true }],
    ["a cancel with the person's confirm asks the server to delete a used computer, and it goes", { deleteComputer: true, kept: false }],
  ])("pairs during the clone, finds the project only after it, and %s", async (_label, { deleteComputer, kept }) => {
    const recordsDir = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-lane-launch-"));
    // The same launch before its hand-off: in the account, its machine key read, still cloning.
    const stages = HANDED_OFF_RECORD.snapshot.stages.map((stage) => ({
      ...stage,
      ...(["computer", "join"].includes(stage.id)
        ? { startedAt: "2026-11-16T01:08:00.000Z" }
        : { status: stage.id === "clone" ? "running" : "pending", startedAt: null, endedAt: null, detail: null }),
    }));
    fs.writeFileSync(path.join(recordsDir, `${LAUNCH_ID}.json`), JSON.stringify({
      ...HANDED_OFF_RECORD,
      targetId: null,
      sequenceBase: 0,
      snapshot: { ...HANDED_OFF_RECORD.snapshot, stages, cloud: { ...HANDED_OFF_RECORD.snapshot.cloud, binding: null, handedOff: false } },
    }));
    const server = {
      launchId: LAUNCH_ID, state: "joined", kind: "chat", sizeId: "medium", projectOrigin: "github.com/arul28/ade", laneId: null, laneName: null,
      instanceId: INSTANCE_ID, request: null, approval: null, sessionId: null, error: null, createdAt: 1, updatedAt: 1, expiresAt: 0,
      stages: [{ id: "computer", status: "done" }, { id: "join", status: "done" }, { id: "clone", status: "running", detail: "arul28/ade" }],
    };
    let statusReads = 0;
    let afterReads: { count: number; resolve: () => void } | null = null;
    const cancelUrls: string[] = [];
    const fetch = vi.fn(async (url: string, init: { method: string }) => {
      if (init.method === "GET" && afterReads && ++statusReads >= afterReads.count) afterReads.resolve();
      if (init.method === "DELETE") cancelUrls.push(String(url));
      const cancelled = { ...server, state: "cancelled", ...(kept ? { keptComputerId: INSTANCE_ID, error: CLOUD_LAUNCH_CANCELLED_COMPUTER_KEPT } : {}) };
      return new Response(JSON.stringify(init.method === "DELETE" ? cancelled : server), { status: 200 });
    });
    const order: string[] = [];
    let release: () => void = () => undefined;
    let pairCalled: () => void = () => undefined;
    const pairing = new Promise<void>((resolve) => { pairCalled = resolve; });
    let deleted = false;
    const instance = () => ({ id: INSTANCE_ID, status: deleted ? "deleted" : "running", metadata: { ade_request_id: LAUNCH_ID } });
    const deps = {
      recordsDir,
      logger: quiet,
      // The pairing lands only a while after the cancel aborted the run, later than a cleanup that didn't wait for it.
      emit: (event: { type: string; launch?: { phase: string } }) => {
        if (event.launch?.phase === "cancelled") setTimeout(release, 50);
      },
      creator: {
        client: async () => ({
          getInstance: async () => instance(),
          listInstances: async () => [instance()],
          deleteInstance: async () => { deleted = true; },
        }),
        directoryBaseUrl: () => "https://account.test",
        getAccountToken: async () => "token",
        fetch,
      },
      removeAccountMachine: async () => undefined,
      forgetMachineConnections: vi.fn(() => { order.push("forgot"); }),
      pairMachine: vi.fn(async (machineKey: string) => {
        pairCalled();
        await new Promise<void>((resolve) => { release = resolve; });
        order.push("paired");
        return { targetId: machineKey };
      }),
      connect: async () => true,
      listProjects: vi.fn(async () => []),
      resolveBinding: vi.fn(),
      callChatAction: vi.fn(),
      subscribeChatLaunchEvents: async () => () => undefined,
      // Polls and retries go at once; a cancel waits for the run as long as it takes.
      sleep: (ms: number) => new Promise<void>((resolve) => { if (ms !== CANCEL_PIPELINE_WAIT_MS) setTimeout(resolve, 1); }),
      resumeDelayMs: 0,
    };
    const service = createCloudLaneLaunchService(deps as unknown as CloudLaneLaunchDeps);
    services.push(service);

    await pairing;
    // Several more reads of the server while the clone runs: its project is not looked for yet.
    await new Promise<void>((resolve) => { afterReads = { count: statusReads + 3, resolve }; });
    expect(deps.listProjects).not.toHaveBeenCalled();

    const cancelled = await service.cancel({ launchId: LAUNCH_ID, ...(deleteComputer ? { deleteComputer: true } : {}) });

    expect(cancelled?.phase).toBe("cancelled");
    expect(cancelUrls.map((url) => new URL(url).searchParams.get("deleteComputer"))).toEqual([deleteComputer ? "1" : null]);
    expect(deleted).toBe(!kept);
    if (kept) {
      // Still on the account and in the machine lists, and the cancel's note says so.
      expect(deps.forgetMachineConnections).not.toHaveBeenCalled();
      expect(cancelled?.cloud?.endNote).toContain(CLOUD_LAUNCH_CANCELLED_COMPUTER_KEPT);
    } else {
      expect(order).toEqual(["paired", "forgot"]);
    }
    expect(deps.listProjects).not.toHaveBeenCalled();
  });
});

describe("a cloud lane launch cancelled on another device", () => {
  // `kept`: someone used the computer and that cancel (the web, the phone) had no confirm, so the server kept it.
  it.each<[string, { kept: boolean }]>([
    ["deletes the computer it made", { kept: false }],
    ["keeps a computer the server kept, and its note says so", { kept: true }],
  ])("ends as a cancel with the server's end note, sends no cancel of its own, and %s", async (_label, { kept }) => {
    const recordsDir = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-lane-launch-"));
    const stages = HANDED_OFF_RECORD.snapshot.stages.map((stage) => ({
      ...stage,
      ...(["computer", "join"].includes(stage.id)
        ? { startedAt: "2026-11-16T01:08:00.000Z" }
        : { status: stage.id === "clone" ? "running" : "pending", startedAt: null, endedAt: null, detail: null }),
    }));
    fs.writeFileSync(path.join(recordsDir, `${LAUNCH_ID}.json`), JSON.stringify({
      ...HANDED_OFF_RECORD,
      targetId: null,
      sequenceBase: 0,
      snapshot: { ...HANDED_OFF_RECORD.snapshot, stages, cloud: { ...HANDED_OFF_RECORD.snapshot.cloud, binding: null, handedOff: false } },
    }));
    const server = {
      launchId: LAUNCH_ID, state: "joined", kind: "chat", sizeId: "medium", projectOrigin: "github.com/arul28/ade", laneId: null, laneName: null,
      instanceId: INSTANCE_ID, request: null, approval: null, sessionId: null, error: null, endNote: null as string | null, createdAt: 1, updatedAt: 1, expiresAt: 0,
      stages: [{ id: "computer", status: "done" }, { id: "join", status: "done" }, { id: "clone", status: "running", detail: "arul28/ade" }],
    };
    let reads = 0;
    const fetch = vi.fn(async (_url: string, init: { method: string }) => {
      // The phone cancels after a few reads: the server answers the cancel from then on.
      if (init.method === "GET" && ++reads === 3) {
        Object.assign(server, kept
          ? { state: "cancelled", endNote: "This wait used credits.", error: CLOUD_LAUNCH_CANCELLED_COMPUTER_KEPT, keptComputerId: INSTANCE_ID }
          : { state: "cancelled", endNote: "Nothing was charged for the wait." });
      }
      return new Response(JSON.stringify(server), { status: 200 });
    });
    let ended: (phase: string) => void = () => undefined;
    const end = new Promise<string>((resolve) => { ended = resolve; });
    let deleted = false;
    const instance = () => ({ id: INSTANCE_ID, status: deleted ? "deleted" : "running", metadata: { ade_request_id: LAUNCH_ID } });
    let cleaned: () => void = () => undefined;
    const cleanup = new Promise<void>((resolve) => { cleaned = resolve; });
    const service = createCloudLaneLaunchService({
      recordsDir,
      logger: {
        ...quiet,
        info: (event: string) => {
          if (event === "cloud_lane_launch.cancelled_computer_kept" || event === "cloud_lane_launch.computer_deleted") cleaned();
        },
      },
      emit: (event: { launch?: { phase: string } }) => {
        if (event.launch?.phase === "cancelled" || event.launch?.phase === "failed") ended(event.launch.phase);
      },
      creator: {
        client: async () => ({ getInstance: async () => instance(), listInstances: async () => [instance()], deleteInstance: async () => { deleted = true; } }),
        directoryBaseUrl: () => "https://account.test",
        getAccountToken: async () => "token",
        fetch,
      },
      removeAccountMachine: async () => undefined,
      forgetMachineConnections: () => undefined,
      pairMachine: async (machineKey: string) => ({ targetId: machineKey }),
      connect: async () => true,
      listProjects: async () => [],
      resolveBinding: vi.fn(),
      callChatAction: vi.fn(),
      subscribeChatLaunchEvents: async () => () => undefined,
      sleep: () => new Promise<void>((resolve) => { setTimeout(resolve, 1); }),
      resumeDelayMs: 0,
    } as unknown as CloudLaneLaunchDeps);
    services.push(service);

    expect(await end).toBe("cancelled");
    await cleanup;
    const snapshot = await service.get({ launchId: LAUNCH_ID });
    expect(snapshot).toMatchObject({
      phase: "cancelled",
      error: null,
      cloud: { endNote: kept ? `This wait used credits. ${CLOUD_LAUNCH_CANCELLED_COMPUTER_KEPT}` : "Nothing was charged for the wait." },
    });
    expect(deleted).toBe(!kept);
    expect(fetch.mock.calls.filter(([url, init]) => init.method === "DELETE" && String(url).includes(LAUNCH_ID))).toEqual([]);
  });
});

describe("a handed-off cloud lane launch cancelled here", () => {
  // This app last read the computer as unused; the server's cancel reads its use at that moment.
  it.each<[string, { kept: boolean; asleep?: boolean }]>([
    ["deletes the computer when the server kept nothing", { kept: false }],
    ["keeps a computer someone used since this app's last read, as the server says", { kept: true }],
    ["deletes a computer that sleeps after its launch failed", { kept: false, asleep: true }],
    ["keeps a computer that sleeps after its launch failed, as the server says", { kept: true, asleep: true }],
  ])("asks the server after the brain, and %s", async (_label, { kept, asleep }) => {
    const recordsDir = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-lane-launch-"));
    fs.writeFileSync(path.join(recordsDir, `${LAUNCH_ID}.json`), JSON.stringify({
      ...HANDED_OFF_RECORD,
      snapshot: {
        ...HANDED_OFF_RECORD.snapshot,
        ...(asleep ? { phase: "failed" } : {}),
        cloud: { ...HANDED_OFF_RECORD.snapshot.cloud, computerInUse: false },
      },
    }));
    const server = {
      launchId: LAUNCH_ID, state: "cancelled", kind: "chat", sizeId: "medium", projectOrigin: "github.com/arul28/ade", laneId: null, laneName: null,
      instanceId: INSTANCE_ID, request: null, approval: null, sessionId: null, createdAt: 1, updatedAt: 1, expiresAt: 0, stages: [],
      ...(kept ? { error: CLOUD_LAUNCH_CANCELLED_COMPUTER_KEPT, keptComputerId: INSTANCE_ID } : { error: null }),
    };
    const fetch = vi.fn(async (_url: string, _init: { method: string }) => new Response(JSON.stringify(server), { status: 200 }));
    let deleted = false;
    const instance = () => ({ id: INSTANCE_ID, status: deleted ? "deleted" : "running", metadata: { ade_request_id: LAUNCH_ID } });
    const callChatAction = vi.fn(async (_binding: unknown, action: string) => {
      if (action === "cancelLaunch" && !asleep) return { ...HANDED_OFF_RECORD.snapshot, phase: "cancelled" };
      throw new Error(`not here (${action})`);
    });
    const service = createCloudLaneLaunchService({
      recordsDir,
      logger: quiet,
      emit: () => undefined,
      creator: {
        client: async () => ({ getInstance: async () => instance(), listInstances: async () => [instance()], deleteInstance: async () => { deleted = true; } }),
        directoryBaseUrl: () => "https://account.test",
        getAccountToken: async () => "token",
        fetch,
      },
      removeAccountMachine: async () => undefined,
      forgetMachineConnections: () => undefined,
      pairMachine: async (machineKey: string) => ({ targetId: machineKey }),
      connect: async () => true,
      listProjects: async () => [],
      resolveBinding: async () => HANDED_OFF_RECORD.snapshot.cloud.binding,
      callChatAction,
      subscribeChatLaunchEvents: async () => () => undefined,
      sleep: () => new Promise<void>((resolve) => { setTimeout(resolve, 1); }),
      // Nothing resumes on its own here: the cancel below is the test's.
      resumeDelayMs: 60 * 60_000,
    } as unknown as CloudLaneLaunchDeps);
    services.push(service);

    const cancelled = await service.cancel({ launchId: LAUNCH_ID });

    expect(cancelled?.phase).toBe("cancelled");
    expect(fetch.mock.calls.filter(([url, init]) => init.method === "DELETE" && url.includes(LAUNCH_ID))).toHaveLength(1);
    expect(deleted).toBe(!kept);
    if (kept) expect(cancelled?.cloud?.endNote).toContain(CLOUD_LAUNCH_CANCELLED_COMPUTER_KEPT);
  });
});

describe("a cancel whose cleanup a quit left, when DAEX opens again", () => {
  // The cancel's server answer, read again now; then, when that says nothing of a keep, the computer's own delete.
  it.each<[string, { answer: "kept" | "cancelled" | "unavailable"; refusesDelete: boolean; deletes: boolean }]>([
    ["deletes the computer when the server kept nothing", { answer: "cancelled", refusesDelete: false, deletes: true }],
    ["keeps a computer the server kept meanwhile", { answer: "kept", refusesDelete: false, deletes: false }],
    ["keeps a computer whose delete the server refuses as kept, when its cancel answer can't be read", { answer: "unavailable", refusesDelete: true, deletes: false }],
  ])("%s", async (_label, { answer, refusesDelete, deletes }) => {
    const recordsDir = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-lane-launch-"));
    fs.writeFileSync(path.join(recordsDir, `${LAUNCH_ID}.json`), JSON.stringify({
      ...HANDED_OFF_RECORD,
      targetId: null,
      cleanupDone: false,
      snapshot: {
        ...HANDED_OFF_RECORD.snapshot,
        phase: "cancelled",
        cloud: { ...HANDED_OFF_RECORD.snapshot.cloud, binding: null, handedOff: false },
      },
    }));
    const server = {
      launchId: LAUNCH_ID, state: "cancelled", kind: "chat", sizeId: "medium", projectOrigin: "github.com/arul28/ade", laneId: null, laneName: null,
      instanceId: INSTANCE_ID, request: null, approval: null, sessionId: null, createdAt: 1, updatedAt: 1, expiresAt: 0, stages: [],
      ...(answer === "kept" ? { error: CLOUD_LAUNCH_CANCELLED_COMPUTER_KEPT, keptComputerId: INSTANCE_ID } : { error: null }),
    };
    const fetch = vi.fn(async () => answer === "unavailable"
      ? new Response(JSON.stringify({ error: { code: "unavailable", message: "Try again." } }), { status: 503 })
      : new Response(JSON.stringify(server), { status: 200 }));
    let deleted = false;
    const instance = () => ({ id: INSTANCE_ID, status: deleted ? "deleted" : "running", metadata: { ade_request_id: LAUNCH_ID } });
    let settled: (event: string) => void = () => undefined;
    const outcome = new Promise<string>((resolve) => { settled = resolve; });
    const service = createCloudLaneLaunchService({
      recordsDir,
      logger: {
        ...quiet,
        info: (event: string) => {
          if (event === "cloud_lane_launch.cancelled_computer_kept" || event === "cloud_lane_launch.computer_deleted") settled(event);
        },
        warn: (event: string) => {
          if (event === "cloud_lane_launch.cleanup_failed") settled(event);
        },
      },
      emit: () => undefined,
      creator: {
        client: async () => ({
          getInstance: async () => instance(),
          listInstances: async () => [instance()],
          deleteInstance: async () => {
            if (refusesDelete) throw new CloudProviderError(CLOUD_LAUNCH_CANCELLED_COMPUTER_KEPT, CLOUD_COMPUTER_KEPT_CODE, 409);
            deleted = true;
          },
        }),
        directoryBaseUrl: () => "https://account.test",
        getAccountToken: async () => "token",
        fetch,
      },
      removeAccountMachine: async () => undefined,
      forgetMachineConnections: () => undefined,
      pairMachine: async (machineKey: string) => ({ targetId: machineKey }),
      connect: async () => true,
      listProjects: async () => [],
      resolveBinding: vi.fn(),
      callChatAction: vi.fn(),
      subscribeChatLaunchEvents: async () => () => undefined,
      sleep: () => new Promise<void>((resolve) => { setTimeout(resolve, 1); }),
      resumeDelayMs: 0,
    } as unknown as CloudLaneLaunchDeps);
    services.push(service);

    expect(await outcome).toBe(deletes ? "cloud_lane_launch.computer_deleted" : "cloud_lane_launch.cancelled_computer_kept");
    expect(deleted).toBe(deletes);
    const snapshot = await service.get({ launchId: LAUNCH_ID });
    expect(snapshot?.error ?? null).toBeNull();
    if (!deletes) expect(snapshot?.cloud?.endNote).toContain(CLOUD_LAUNCH_CANCELLED_COMPUTER_KEPT);
  });
});

describe("a cloud chat launch's model", () => {
  /** Starts a chat launch with these create fields and returns the model its saved record carries to the server and the computer. */
  async function savedModel(create: Record<string, unknown>) {
    const recordsDir = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-lane-launch-"));
    const service = createCloudLaneLaunchService({
      recordsDir,
      logger: quiet,
      emit: () => undefined,
      // No account service: the pipeline stops at its first step, after the record is saved.
      creator: { client: async () => null, directoryBaseUrl: () => null, getAccountToken: async () => null },
      removeAccountMachine: async () => undefined,
      resumeDelayMs: 60 * 60_000,
    } as unknown as CloudLaneLaunchDeps);
    services.push(service);
    const launchId = "22222222-3333-4444-8555-666666666666";
    await service.start({
      originUrl: "https://github.com/arul28/ADE.git",
      args: {
        launchId,
        kind: "chat",
        mode: "background",
        prompt: "Reply with only: ok",
        cloud: { sizeId: "small" },
        chat: { create: { provider: "codex", surface: "work", ...create }, message: { text: "Reply with only: ok" } },
      },
    } as never);
    const saved = JSON.parse(fs.readFileSync(path.join(recordsDir, `${launchId}.json`), "utf8"));
    const chatCreate = saved.launch.chat.create;
    return { model: chatCreate.model ?? null, modelId: chatCreate.modelId ?? null };
  }

  it.each([
    ["no model", { model: "" }],
    ["a blank model", { model: "  ", modelId: " " }],
    // A Custom provider (or route) says where the model runs; the launch still names the model.
    ["a preset with no model", {
      model: "",
      presetId: encodeRoutePresetId({ harness: "codex", source: { kind: "subscription", provider: "codex" }, model: "openai/gpt-6-luna" }),
    }],
  ])("refuses %s: ADE never picks one", async (_label, create) => {
    await expect(savedModel(create)).rejects.toThrow(/Send model/);
  });

  it.each([
    ["a model", { model: "gpt-6-luna" }, { model: "gpt-6-luna", modelId: null }],
    ["a model id", { model: "", modelId: "openai/gpt-6-luna" }, { model: "", modelId: "openai/gpt-6-luna" }],
  ])("keeps %s as given", async (_label, create, expected) => {
    expect(await savedModel(create)).toEqual(expected);
  });
});

describe("renamed repository canonicalization on desktop cloud launch", () => {
  it("canonicalizes an old renamed GitHub origin to the live project's current address for preflight and launch state", async () => {
    const adeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-home-rename-"));
    const recordsDir = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-lane-launch-rename-"));
    const prevAdeHome = process.env.ADE_HOME;
    try {
      fs.writeFileSync(path.join(adeHome, "account-projects.json"), JSON.stringify({
        version: 1,
        userId: "user_test",
        cursor: 1,
        projects: {
          ap_daex: {
            id: "ap_daex",
            host: "github.com",
            repoId: 1154710805,
            repoKey: "repo:github.com/arul28/daex",
            owner: "arul28",
            name: "DAEX",
            defaultBranch: "main",
            addedAt: 1,
            removedAt: null,
            mergedInto: null,
            aliases: ["repo:github.com/arul28/ade", "repo:github.com/arul28/daex"],
            copies: [],
          },
          ap_idless: {
            id: "ap_idless",
            host: "github.com",
            repoId: null,
            repoKey: "repo:github.com/acme/sprockets",
            owner: "acme",
            name: "sprockets",
            defaultBranch: "main",
            addedAt: 1,
            removedAt: null,
            mergedInto: null,
            aliases: ["repo:github.com/acme/cogs", "repo:github.com/acme/sprockets"],
            copies: [],
          },
        },
        firstFill: null,
        fills: {},
        published: null,
        publishFailures: null,
        mainCheckouts: [],
        repoLookups: {},
      }), "utf8");
      process.env.ADE_HOME = adeHome;

      const preflightOrigins: string[] = [];
      const service = createCloudLaneLaunchService({
        recordsDir,
        logger: quiet,
        emit: () => undefined,
        creator: { client: async () => null, directoryBaseUrl: () => null, getAccountToken: async () => null },
        removeAccountMachine: async () => undefined,
        gitPreflight: async (originUrl: string) => {
          preflightOrigins.push(originUrl);
          return { ok: true, via: "github_app" };
        },
        resumeDelayMs: 60 * 60_000,
      } as unknown as CloudLaneLaunchDeps);
      services.push(service);

      const renamedLaunchId = "33333333-4444-4555-8666-777777777777";
      const renamedSnapshot = await service.start({
        originUrl: "https://github.com/arul28/ADE.git",
        args: {
          launchId: renamedLaunchId,
          kind: "lane",
          mode: "background",
          prompt: "",
          cloud: { sizeId: "small" },
        },
      } as never);
      expect(renamedSnapshot.cloud?.projectOrigin).toBe("github.com/arul28/daex");
      const savedRenamed = JSON.parse(fs.readFileSync(path.join(recordsDir, `${renamedLaunchId}.json`), "utf8"));
      expect(savedRenamed.project).toEqual({
        identity: "github.com/arul28/daex",
        cloneUrl: "https://github.com/arul28/daex.git",
        repoName: "daex",
      });
      expect(preflightOrigins[0]).toBe("https://github.com/arul28/daex.git");

      // An alias without a verified GitHub repoId stays exact.
      const idlessLaunchId = "44444444-5555-4666-8777-888888888888";
      const idlessSnapshot = await service.start({
        originUrl: "https://github.com/acme/cogs.git",
        args: {
          launchId: idlessLaunchId,
          kind: "lane",
          mode: "background",
          prompt: "",
          cloud: { sizeId: "small" },
        },
      } as never);
      expect(idlessSnapshot.cloud?.projectOrigin).toBe("github.com/acme/cogs");
      expect(preflightOrigins[1]).toBe("https://github.com/acme/cogs.git");
    } finally {
      if (prevAdeHome === undefined) delete process.env.ADE_HOME;
      else process.env.ADE_HOME = prevAdeHome;
      fs.rmSync(adeHome, { recursive: true, force: true });
      fs.rmSync(recordsDir, { recursive: true, force: true });
    }
  });

  it("adopts a server-canonicalized renamed origin so hand-off binds even before the local project list syncs the rename", async () => {
    const adeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-home-empty-"));
    const recordsDir = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-lane-launch-adopt-"));
    const prevAdeHome = process.env.ADE_HOME;
    try {
      // Empty ADE_HOME: desktop has no local knowledge that acme/widgets was renamed to acme/gadgets.
      process.env.ADE_HOME = adeHome;
      const launchId = "55555555-6666-4777-8888-999999999999";
      const laneId = "66666666-7777-4888-8999-aaaaaaaaaaaa";
      const instanceId = "inst-adopt-1";
      const machineKey = "mk-adopt-1";
      const serverLaunch = {
        launchId,
        state: "running",
        kind: "lane",
        sizeId: "small",
        projectOrigin: "github.com/acme/gadgets",
        laneId,
        laneName: "Renamed Launch",
        instanceId,
        request: { project: { origin: "github.com/acme/gadgets" } },
        approval: null,
        sessionId: null,
        error: null,
        endNote: null,
        createdAt: 1,
        updatedAt: 2,
        expiresAt: 0,
        stages: [
          { id: "computer", status: "done" },
          { id: "join", status: "done" },
          { id: "clone", status: "done", detail: "acme/gadgets" },
        ],
      };
      const fetch = vi.fn(async (url: string) => {
        if (url.includes("/cloud/status")) {
          return new Response(JSON.stringify({ plan: { id: "max" }, catalog: { sizes: [{ id: "small", tier: "small", type: "default", cpu: 2, memoryGb: 4, label: "Small", diskMaxGb: 12, multiplierMilli: 0 }] } }), { status: 200 });
        }
        if (url.includes("/cloud/launches")) {
          return new Response(JSON.stringify(serverLaunch), { status: 201 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      });

      let handedOff!: () => void;
      const done = new Promise<void>((resolve) => { handedOff = resolve; });
      const brainSnapshot = {
        ...HANDED_OFF_RECORD.snapshot,
        launchId,
        laneId,
        phase: "completed",
      };
      const service = createCloudLaneLaunchService({
        recordsDir,
        logger: quiet,
        emit: (event: { type: string; launch?: { cloud?: { handedOff?: boolean } } }) => {
          if (event.type === "launch-updated" && event.launch?.cloud?.handedOff) handedOff();
        },
        creator: {
          client: async () => ({
            getAccount: async () => ({ plan: { id: "max" }, catalog: { sizes: [{ id: "small", tier: "small", type: "default", cpu: 2, memoryGb: 4, label: "Small", diskMaxGb: 12, multiplierMilli: 0 }] } }),
            getInstance: async () => ({ id: instanceId, name: "Renamed Launch", status: "running", metadata: { ade_machine_key: machineKey, ade_launch_id: launchId } }),
            listInstances: async () => [{ id: instanceId, name: "Renamed Launch", status: "running", metadata: { ade_machine_key: machineKey, ade_launch_id: launchId } }],
            exec: async () => ({ stdout: `${machineKey}\n`, stderr: "", exitCode: 0 }),
            updateMetadata: async () => undefined,
            deleteInstance: async () => undefined,
          }),
          listAccountMachines: async () => ({
            machines: [{
              machineKey,
              name: "Renamed Launch",
              online: true,
              reachableEndpoints: [{ kind: "relay", url: `https://ade-tunnel-relay.arulsharma1028.workers.dev/connect/${machineKey}` }],
            }],
          }),
          renameMachine: async () => undefined,
          sleep: async () => undefined,
          directoryBaseUrl: () => "https://account.test",
          getAccountToken: async () => "token",
          fetch,
        },
        removeAccountMachine: async () => undefined,
        forgetMachineConnections: () => undefined,
        pairMachine: async (mk: string) => ({ targetId: mk }),
        connect: async () => true,
        listProjects: async () => [{
          projectId: "proj-gadgets",
          rootPath: "/home/node/Projects/gadgets",
          displayName: "gadgets",
          gitOriginUrl: "https://github.com/acme/gadgets.git",
          exists: true,
        }],
        resolveBinding: async (targetId: string, projectId: string, rootPath: string) => ({
          kind: "remote",
          key: `remote:${targetId}:${projectId}`,
          targetId,
          runtimeName: "Renamed Launch",
          transport: "paired",
          hostname: "relay.test",
          projectId,
          rootPath,
          displayName: "gadgets",
          gitOriginUrl: "https://github.com/acme/gadgets.git",
        }),
        callChatAction: async () => brainSnapshot,
        subscribeChatLaunchEvents: async () => () => undefined,
        sleep: async () => undefined,
        resumeDelayMs: 0,
      } as unknown as CloudLaneLaunchDeps);
      services.push(service);

      await service.start({
        originUrl: "https://github.com/acme/widgets.git",
        args: {
          launchId,
          laneId,
          kind: "lane",
          mode: "background",
          prompt: "",
          cloud: { sizeId: "small" },
        },
      } as never);

      await done;

      const snapshot = await service.get({ launchId });
      expect(snapshot?.cloud?.handedOff).toBe(true);
      expect(snapshot?.cloud?.projectOrigin).toBe("github.com/acme/gadgets");
      expect(snapshot?.cloud?.binding?.projectId).toBe("proj-gadgets");
      // Both the opening window's pre-rename origin and the canonical origin still find this launch.
      expect(service.list({ originUrl: "https://github.com/acme/widgets.git" }).map((item) => item.launchId)).toEqual([launchId]);
      expect(service.list({ originUrl: "https://github.com/acme/gadgets.git" }).map((item) => item.launchId)).toEqual([launchId]);
    } finally {
      if (prevAdeHome === undefined) delete process.env.ADE_HOME;
      else process.env.ADE_HOME = prevAdeHome;
      fs.rmSync(adeHome, { recursive: true, force: true });
      fs.rmSync(recordsDir, { recursive: true, force: true });
    }
  });
});

describe("desktop auto-approval for needs_approval cloud launches", () => {
  it("silently approves via /device/approve and hidden ticket window without surfacing a manual approvalUrl", async () => {
    const recordsDir = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-lane-launch-approve-"));
    try {
      const launchId = "44444444-5555-4666-8777-888888888888";
      const laneId = "55555555-6666-4777-8888-999999999999";
      const instanceId = "macapprove1234";
      const machineKey = "mk-mac-approve";
      const userCode = "L5LK-KCY2";
      let approved = false;
      const approveBodies: unknown[] = [];
      const fetch = vi.fn(async (input: string, init?: { method?: string; body?: string }) => {
        const url = new URL(input);
        if (url.pathname === "/device/approve" && init?.method === "POST") {
          approveBodies.push(JSON.parse(init.body ?? "{}"));
          return new Response(JSON.stringify({ url: "https://accounts.ade-app.dev/sign-in?__clerk_ticket=desktop-ticket" }), { status: 200 });
        }
        return new Response(JSON.stringify({
          launchId,
          state: approved ? "done" : "needs_approval",
          kind: "lane",
          os: "mac",
          sizeId: "small",
          projectOrigin: "github.com/acme/app",
          laneId,
          laneName: "Auto Approve Test",
          instanceId,
          request: null,
          approval: approved ? null : { url: `https://ade-app.dev/device?user_code=${userCode}`, userCode },
          sessionId: null,
          error: null,
          createdAt: 1,
          updatedAt: approved ? 2 : 1,
          expiresAt: 0,
          stages: approved
            ? [{ id: "computer", status: "done" }, { id: "join", status: "done" }, { id: "clone", status: "done", detail: "acme/app" }]
            : [{ id: "computer", status: "done" }],
        }), { status: 200 });
      });

      const windowCalls: Array<{ url: string; mode: string }> = [];
      const seenApprovalUrls: Array<string | null> = [];
      let handedOff!: () => void;
      const done = new Promise<void>((resolve) => { handedOff = resolve; });
      const service = createCloudLaneLaunchService({
        recordsDir,
        logger: quiet,
        emit: (event: { type: string; launch?: { cloud?: { approvalUrl?: string | null; handedOff?: boolean } } }) => {
          if (event.type === "launch-updated") {
            if (event.launch?.cloud?.approvalUrl) seenApprovalUrls.push(event.launch.cloud.approvalUrl);
            if (event.launch?.cloud?.handedOff) handedOff();
          }
        },
        creator: {
          client: async () => ({
            getAccount: async () => ({ plan: { id: "max" }, catalog: { sizes: [] } }),
            getInstance: async () => ({ id: instanceId, name: "Auto Approve Test", status: "running", metadata: { ade_machine_key: machineKey, ade_launch_id: launchId } }),
            listInstances: async () => [{ id: instanceId, name: "Auto Approve Test", status: "running", metadata: { ade_machine_key: machineKey, ade_launch_id: launchId } }],
            exec: async () => ({ stdout: `${machineKey}\n`, stderr: "", exitCode: 0 }),
            updateMetadata: async () => undefined,
            deleteInstance: async () => undefined,
          }),
          listAccountMachines: async () => ({
            machines: [{
              machineKey,
              name: "Auto Approve Test",
              online: true,
              reachableEndpoints: [{ kind: "relay", url: `https://ade-tunnel-relay.arulsharma1028.workers.dev/connect/${machineKey}` }],
            }],
          }),
          renameMachine: async () => undefined,
          approveInWindow: async (windowArgs: { url: string; mode: string }) => {
            windowCalls.push({ url: windowArgs.url, mode: windowArgs.mode });
            approved = true;
            return "signed_in" as const;
          },
          sleep: async () => undefined,
          directoryBaseUrl: () => "https://account.test",
          getAccountToken: async () => "token",
          fetch,
        },
        removeAccountMachine: async () => undefined,
        forgetMachineConnections: () => undefined,
        pairMachine: async (mk: string) => ({ targetId: mk }),
        connect: async () => true,
        listProjects: async () => [{
          projectId: "proj-app",
          rootPath: "/home/node/Projects/app",
          displayName: "app",
          gitOriginUrl: "https://github.com/acme/app.git",
          exists: true,
        }],
        resolveBinding: async (targetId: string, projectId: string, rootPath: string) => ({
          kind: "remote",
          key: `remote:${targetId}:${projectId}`,
          targetId,
          runtimeName: "Auto Approve Test",
          transport: "paired",
          hostname: "relay.test",
          projectId,
          rootPath,
          displayName: "app",
          gitOriginUrl: "https://github.com/acme/app.git",
        }),
        callChatAction: async () => ({ ...HANDED_OFF_RECORD.snapshot, launchId, laneId, phase: "completed" }),
        subscribeChatLaunchEvents: async () => () => undefined,
        sleep: async () => undefined,
        resumeDelayMs: 0,
      } as unknown as CloudLaneLaunchDeps);
      services.push(service);

      await service.start({
        originUrl: "https://github.com/acme/app.git",
        args: {
          launchId,
          laneId,
          kind: "lane",
          mode: "background",
          prompt: "",
          cloud: { sizeId: "small", os: "mac" },
        },
      } as never);

      await done;

      expect(approveBodies).toEqual([{ user_code: userCode }]);
      expect(windowCalls).toEqual([{ url: "https://accounts.ade-app.dev/sign-in?__clerk_ticket=desktop-ticket", mode: "ticket" }]);
      expect(seenApprovalUrls).toEqual([]);
    } finally {
      fs.rmSync(recordsDir, { recursive: true, force: true });
    }
  });

  it("refuses cross-account approval if the signed-in account changes and probes GET /device/approve instead of blind-retrying lost tickets", async () => {
    const recordsDir = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-lane-launch-approve-guard-"));
    try {
      const makeJwt = (sub: string) =>
        `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ sub })).toString("base64url")}.sig`;
      const launchId = "66666666-7777-4888-8999-aaaaaaaaaaaa";
      const laneId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
      const instanceId = "macguard1234";
      let accountId = "user_A";
      let codeIndex = 0;
      const codes = ["CODE-AC1", "CODE-PR2"];
      let postApproveCount = 0;
      let postCountAtCode1Fallback = -1;
      let getProbeCount = 0;
      let windowCount = 0;
      let finishLaunch = false;
      let switchedAfterStart = false;
      const seenCode2Details: string[] = [];
      const seenCode2ApprovalUrls: string[] = [];
      let resolveProbeSeen!: () => void;
      const probeSeen = new Promise<void>((resolve) => { resolveProbeSeen = resolve; });

      const fetch = vi.fn(async (input: string, init?: { method?: string }) => {
        const url = new URL(input);
        if (url.pathname === "/device/approve" && init?.method === "POST") {
          postApproveCount += 1;
          throw new Error("connection reset");
        }
        if (url.pathname === "/device/approve" && (!init?.method || init.method === "GET")) {
          getProbeCount += 1;
          return new Response(JSON.stringify({ status: "started", machine_name: null }), { status: 200 });
        }
        if (finishLaunch) {
          return new Response(JSON.stringify({
            launchId,
            state: "cancelled",
            kind: "lane",
            os: "mac",
            sizeId: "small",
            projectOrigin: "github.com/acme/app",
            laneId,
            laneName: "Guard Test",
            instanceId,
            request: null,
            approval: null,
            sessionId: null,
            error: null,
            endNote: "done",
            createdAt: 1,
            updatedAt: 99,
            expiresAt: 0,
            stages: [{ id: "computer", status: "done" }],
          }), { status: 200 });
        }
        // Simulate the user switching from user_A to user_B right after startLaunch authenticated as user_A.
        if (!switchedAfterStart && init?.method === "POST" && url.pathname === "/cloud/launches") {
          switchedAfterStart = true;
          accountId = "user_B";
        }
        const userCode = codes[codeIndex]!;
        return new Response(JSON.stringify({
          launchId,
          state: "needs_approval",
          kind: "lane",
          os: "mac",
          sizeId: "small",
          projectOrigin: "github.com/acme/app",
          laneId,
          laneName: "Guard Test",
          instanceId,
          request: null,
          approval: { url: `https://ade-app.dev/device?user_code=${userCode}`, userCode },
          sessionId: null,
          error: null,
          createdAt: 1,
          updatedAt: codeIndex + 1,
          expiresAt: 0,
          stages: [{ id: "computer", status: "done" }],
        }), { status: 200 });
      });

      let resolveCancelled!: () => void;
      const cancelled = new Promise<void>((resolve) => { resolveCancelled = resolve; });
      const service = createCloudLaneLaunchService({
        recordsDir,
        logger: quiet,
        emit: (event: { type: string; launch?: { phase?: string; stages?: Array<{ id: string; detail?: string | null }>; cloud?: { approvalUrl?: string | null } } }) => {
          if (event.type !== "launch-updated" || !event.launch) return;
          const joinDetail = event.launch.stages?.find((stage) => stage.id === "join")?.detail;
          if (event.launch.cloud?.approvalUrl?.includes("CODE-AC1") && codeIndex === 0) {
            postCountAtCode1Fallback = postApproveCount;
            // Switch back to owning account and advance to second code to verify transport probe path.
            accountId = "user_A";
            codeIndex = 1;
          }
          if (event.launch.cloud?.approvalUrl?.includes("CODE-PR2")) {
            seenCode2ApprovalUrls.push(event.launch.cloud.approvalUrl);
          }
          if (codeIndex === 1 && getProbeCount === 1 && joinDetail) {
            seenCode2Details.push(joinDetail);
            finishLaunch = true;
            resolveProbeSeen();
          }
          if (event.launch.phase === "cancelled") resolveCancelled();
        },
        creator: {
          client: async () => ({
            getAccount: async () => ({ plan: { id: "max" }, catalog: { sizes: [] } }),
            getInstance: async () => ({ id: instanceId, name: "Guard Test", status: "running", metadata: {} }),
            listInstances: async () => [],
            deleteInstance: async () => undefined,
          }),
          listAccountMachines: async () => ({ machines: [] }),
          renameMachine: async () => undefined,
          approveInWindow: async () => {
            windowCount += 1;
            return "signed_in" as const;
          },
          sleep: async () => undefined,
          directoryBaseUrl: () => "https://account.test",
          getAccountUserId: () => accountId,
          getAccountToken: async () => makeJwt(accountId),
          fetch,
        },
        removeAccountMachine: async () => undefined,
        forgetMachineConnections: () => undefined,
        pairMachine: async (mk: string) => ({ targetId: mk }),
        connect: async () => true,
        listProjects: async () => [],
        resolveBinding: async () => { throw new Error("not used"); },
        callChatAction: async () => { throw new Error("not used"); },
        subscribeChatLaunchEvents: async () => () => undefined,
        sleep: async () => undefined,
        resumeDelayMs: 0,
      } as unknown as CloudLaneLaunchDeps);
      services.push(service);

      await service.start({
        originUrl: "https://github.com/acme/app.git",
        args: {
          launchId,
          laneId,
          kind: "lane",
          mode: "background",
          prompt: "",
          cloud: { sizeId: "small", os: "mac" },
        },
      } as never);

      await probeSeen;
      await cancelled;

      // Code 1 (account switch) refused auto-approval without posting /device/approve;
      // Code 2 posted once, probed GET once (started), never blind-retried POST, and never exposed a dead approvalUrl.
      expect(postCountAtCode1Fallback).toBe(0);
      expect(postApproveCount).toBe(1);
      expect(getProbeCount).toBe(1);
      expect(windowCount).toBe(0);
      expect(seenCode2ApprovalUrls).toEqual([]);
      expect(seenCode2Details.length).toBeGreaterThan(0);
    } finally {
      fs.rmSync(recordsDir, { recursive: true, force: true });
    }
  });
});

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
