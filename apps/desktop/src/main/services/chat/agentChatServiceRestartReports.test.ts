import {
  type AgentChatEventEnvelope,
  SCHEDULE_TEST_START,
  claudeSdkCreateSessionCompat,
  claudeSdkResumeSessionCompat,
  createScheduledWorkDb,
  createService,
  flushAllQueuedTranscriptWrites,
  fs,
  installRealTranscriptParser,
  mockState,
  path,
  readPersistedChatState,
  tmpRoot,
  writePersistedChatState,
} from "./agentChatService.testHarness";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * A managed subagent a restart cut off while its turn ran. Its parent hears one
 * thing for that turn: the end of the turn that continued it, or that it
 * stopped. The provider, the project store and the clock are stand-ins.
 */
describe("a restart that cuts off a managed subagent", () => {
  const ends: Array<() => void> = [];
  afterEach(() => {
    for (const end of ends.splice(0)) end();
    vi.useRealTimers();
  });

  const processRegistry = (pid: number) => {
    const self = { pid, startedAt: `2026-07-10T08:00:0${pid}.000Z` };
    return { ...self, isProcessIdentityLive: (other: number) => other === pid, listLiveProcessIdentities: () => [self] };
  };
  const settle = async (ms = 100) => {
    for (let left = ms; left > 0; left -= 1_000) await vi.advanceTimersByTimeAsync(Math.min(left, 1_000));
    await flushAllQueuedTranscriptWrites();
    await vi.advanceTimersByTimeAsync(1);
  };

  async function cutOff(options: { spawnKind?: "subagent" | "peer"; children?: number } = {}) {
    vi.useFakeTimers();
    vi.setSystemTime(SCHEDULE_TEST_START);
    installRealTranscriptParser();
    const provider = { turn: "hang" as "hang" | "finish" | "fail", prompts: [] as string[] };
    let handles = 0;
    const makeHandle = (): any => {
      const sessionId = `sdk-restart-report-${handles++}`;
      let sent = false;
      return {
        sessionId,
        send: vi.fn(async (message: unknown) => { sent = true; provider.prompts.push(typeof message === "string" ? message : JSON.stringify(message)); }),
        close: vi.fn(),
        setPermissionMode: vi.fn(async () => undefined),
        stream: vi.fn(() => (async function* () {
          yield { type: "system", subtype: "init", session_id: sessionId, slash_commands: [] };
          if (!sent) return;
          if (provider.turn === "fail") {
            yield { type: "result", subtype: "error_during_execution", is_error: true, session_id: sessionId, errors: ["The provider stopped."], usage: { input_tokens: 1, output_tokens: 1 } };
            return;
          }
          yield { type: "assistant", message: { content: [{ type: "text", text: "Work." }], usage: { input_tokens: 1, output_tokens: 1 } } };
          if (provider.turn === "hang") await new Promise(() => undefined);
          yield { type: "result", subtype: "success", is_error: false, session_id: sessionId, usage: { input_tokens: 1, output_tokens: 1 } };
        })()),
      };
    };
    vi.mocked(claudeSdkCreateSessionCompat).mockImplementation(makeHandle);
    vi.mocked(claudeSdkResumeSessionCompat).mockImplementation(makeHandle);

    const store = createScheduledWorkDb();
    const host = { paused: false, continues: true, laneGone: false };
    let pid = 0;
    const brain = () => {
      pid += 1;
      const events: AgentChatEventEnvelope[] = [];
      const { projectConfigService: base, laneService } = createService() as any;
      const { service } = createService({
        db: store.db,
        processRegistry: processRegistry(pid),
        machineBrainPid: () => null,
        readContinueAfterRestart: () => host.continues,
        projectConfigService: {
          ...base,
          get: () => {
            const config = base.get();
            const ai = config.effective?.ai;
            return { ...config, effective: { ...config.effective, ai: { ...ai, chat: { ...ai?.chat, scheduledWorkPaused: host.paused } } } };
          },
        },
        laneService: {
          ...laneService,
          getLaneBaseAndBranch: (...args: unknown[]) => {
            if (host.laneGone) throw new Error("The lane is gone.");
            return laneService.getLaneBaseAndBranch(...args);
          },
        },
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      return { service, events };
    };

    const before = brain();
    const parent = await before.service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet", title: "Lead" });
    const children: string[] = [];
    for (let index = 0; index < (options.children ?? 1); index += 1) {
      const child = await before.service.createSession({
        laneId: "lane-1", provider: "claude", model: "sonnet", title: `Child ${index}`,
        orchestrationParentSessionId: parent.id, spawnKind: options.spawnKind ?? "subagent",
      });
      children.push(child.id);
      void before.service.sendMessage({
        sessionId: child.id,
        text: "Do the job.",
        metadata: { spawnDispatch: { parentSessionId: parent.id, dispatchedAt: new Date().toISOString() } },
      });
      await settle();
    }
    const childId = children[0]!;

    /** The brain goes away; its rows read as a restart leaves them. */
    const stop = async (stopped: { service: ReturnType<typeof createService>["service"] }) => {
      await stopped.service.disposeAll();
      await settle();
      for (const row of mockState.sessions.values() as Iterable<any>) {
        row.status = children.includes(row.id) ? "detached" : "completed";
        row.endedAt = new Date().toISOString();
      }
    };
    /** A new brain that loads the children, as its startup pass does. */
    const start = async (load = true) => {
      const next = brain();
      ends.push(() => next.service.forceDisposeAll());
      if (load) for (const id of children) await next.service.getChatTranscript({ sessionId: id });
      await vi.advanceTimersByTimeAsync(1);
      return next;
    };
    /** What the parent heard: a wake carries one report, and its siblings' (or a quiet one) are lines. */
    const reports = (events: AgentChatEventEnvelope[]) => events.flatMap(({ sessionId, event }) => {
      if (sessionId !== parent.id) return [];
      const report = event.type === "user_message" ? event.metadata?.spawnCompletion
        : event.type === "system_notice" && event.status === "spawn_completed" ? (event.detail as any)?.spawnCompletion
          : null;
      return report ? [`${children.indexOf(report.childSessionId)}:${report.status}`] : [];
    });
    const wakes = (events: AgentChatEventEnvelope[]) => events.filter(({ sessionId, event }) =>
      sessionId === parent.id && event.type === "status" && event.turnStatus === "started").length;
    const continueRow = (id = childId) => store.readState()?.schedules.find((row) => row.sessionId === id && row.source === "update_restart");
    return { provider, host, before, stop, start, parentId: parent.id, childId, children, reports, wakes, continueRow };
  }

  it("reports the continued turn only, once", async () => {
    const run = await cutOff();
    await run.stop(run.before);
    run.provider.turn = "finish";
    const { events } = await run.start();
    await settle(120_000);
    expect(run.reports(events)).toEqual(["0:completed"]);
  });

  it("reports a continued turn that fails as failed, with no stopped report beside it", async () => {
    const run = await cutOff();
    await run.stop(run.before);
    run.provider.turn = "fail";
    const { events } = await run.start();
    await settle(120_000);
    expect(run.reports(events)).toEqual(["0:failed"]);
  });

  it.each(["all scheduled work", "the child's scheduled work"])("reports the stop when %s is paused, starts nothing, and reports a later resume once", async (scope) => {
    const run = await cutOff();
    const all = scope === "all scheduled work";
    if (all) run.host.paused = true;
    else await run.before.service.setScheduledWorkPaused({ sessionId: run.childId, paused: true });
    await run.stop(run.before);
    run.provider.turn = "finish";
    run.provider.prompts.length = 0;
    const { service, events } = await run.start();
    await settle(120_000);
    expect(run.reports(events)).toEqual(["0:stopped"]);
    expect(run.continueRow()?.status).toBe("paused");
    const notices = events.flatMap(({ sessionId, event }) => sessionId === run.childId && event.type === "system_notice" ? [event.message] : []);
    expect(notices).toEqual([expect.stringContaining("Scheduled work is paused, so the agent waits.")]);
    expect(events.some((event) => event.sessionId === run.childId && event.event.type === "status" && event.event.turnStatus === "started")).toBe(false);

    // Paused again and lifted: the stop is not said twice.
    run.host.paused = false;
    if (all) await service.refreshScheduledWork();
    else await service.setScheduledWorkPaused({ sessionId: run.childId, paused: false });
    await settle(120_000);
    expect(run.reports(events)).toEqual(["0:stopped", "0:completed"]);
  });

  it("reports each child whose armed continue is paused or cancelled before it starts", async () => {
    const run = await cutOff({ children: 5 });
    await run.stop(run.before);
    run.provider.turn = "finish";
    const { service, events } = await run.start();
    await settle(1_000);
    // Three start at once; the others wait their turn.
    const waiting = run.children.filter((id) => run.continueRow(id)?.status === "scheduled");
    expect(waiting).toHaveLength(2);
    const [cancelled, paused] = waiting as [string, string];
    await service.cancelScheduledWork({ sessionId: cancelled, scheduleId: run.continueRow(cancelled)!.id });
    await service.setScheduledWorkPaused({ sessionId: paused, paused: true });
    await settle(180_000);
    const stopped = [cancelled, paused].map((id) => `${run.children.indexOf(id)}:stopped`);
    const finished = run.children.filter((id) => !waiting.includes(id)).map((id) => `${run.children.indexOf(id)}:completed`);
    expect(run.reports(events).sort()).toEqual([...stopped, ...finished].sort());
  });

  it("keeps a held stop through a second restart that pauses the continue", async () => {
    const run = await cutOff({ children: 4 });
    await run.stop(run.before);
    const first = await run.start();
    await settle(1_000);
    const waiting = run.children.find((id) => run.continueRow(id)?.status === "scheduled")!;
    expect(run.reports(first.events)).toEqual([]);
    await run.stop(first);
    run.host.paused = true;
    // Nobody opens the child: the paused row alone has to report it.
    const second = await run.start(false);
    await settle(120_000);
    expect(run.reports(second.events)).toEqual([`${run.children.indexOf(waiting)}:stopped`]);
  });

  it("lets the person's own message replace the continue: only its turn reports", async () => {
    const run = await cutOff({ children: 4 });
    await run.stop(run.before);
    run.provider.turn = "finish";
    const { service, events } = await run.start();
    await settle(1_000);
    const waiting = run.children.find((id) => run.continueRow(id)?.status === "scheduled")!;
    await service.sendMessage({ sessionId: waiting, text: "Do this instead." });
    await settle(120_000);
    expect(run.continueRow(waiting)?.status).toBe("cancelled");
    expect(run.reports(events).filter((report) => report.startsWith(`${run.children.indexOf(waiting)}:`)))
      .toEqual([`${run.children.indexOf(waiting)}:completed`]);
  });

  it("with the setting off, reports the stop and continues nothing", async () => {
    const run = await cutOff();
    run.host.continues = false;
    await run.stop(run.before);
    run.provider.turn = "finish";
    const { events } = await run.start();
    await settle(120_000);
    expect(run.reports(events)).toEqual(["0:stopped"]);
    expect(run.continueRow()).toBeUndefined();
  });

  it("says nothing more about a child the person stopped before the restart", async () => {
    const run = await cutOff();
    await run.before.service.interrupt({ sessionId: run.childId });
    run.provider.turn = "finish";
    await settle(5_000);
    expect(run.reports(run.before.events)).toEqual(["0:stopped"]);
    await run.stop(run.before);
    const { events } = await run.start();
    await settle(120_000);
    expect(run.reports(events)).toEqual([]);
  });

  it.each([
    ["archived", "archiveSession", 0],
    ["deleted", "deleteSession", 1],
  ] as const)("reports the held stop of an %s child, and wakes the parent only when it is gone for good", async (_name, end, wakeCount) => {
    const run = await cutOff();
    await run.stop(run.before);
    run.provider.turn = "finish";
    const { service, events } = await run.start(false);
    // Loads the child, which holds its stop for the continue, and ends it at once.
    void service.getChatTranscript({ sessionId: run.childId });
    await service[end]({ sessionId: run.childId });
    await settle(120_000);
    expect(run.reports(events)).toEqual(["0:stopped"]);
    expect(run.wakes(events)).toBe(wakeCount);
  });

  it("closes the card, and does not wake the former parent, when the person took the child over", async () => {
    const run = await cutOff();
    run.host.paused = true;
    run.before.service.setSpawnKind({ sessionId: run.childId, spawnKind: "peer" });
    await run.stop(run.before);
    const { events } = await run.start();
    await settle(120_000);
    expect(run.reports(events)).toEqual([]);
    expect(run.wakes(events)).toBe(0);
  });

  it.each(["the person", "the parent's own Stop"])("a waiting continue ended by %s starts nothing and reports the stop once", async (by) => {
    const run = await cutOff({ children: 4 });
    await run.stop(run.before);
    const { service, events } = await run.start();
    await settle(1_000);
    const waiting = run.children.find((id) => run.continueRow(id)?.status === "scheduled")!;
    const own = `${run.children.indexOf(waiting)}:stopped`;
    if (by === "the person") await service.interrupt({ sessionId: waiting });
    else await service.interrupt({ sessionId: run.parentId, mode: "stop_everything_and_children" });
    run.provider.turn = "finish";
    await settle(120_000);
    expect(run.continueRow(waiting)?.status).toBe("cancelled");
    expect(run.reports(events).filter((report) => report === own)).toEqual([own]);
    expect(events.some((event) => event.sessionId === waiting && event.event.type === "status" && event.event.turnStatus === "started")).toBe(false);
    expect(run.wakes(events) > 0).toBe(by === "the person");
  });

  it("reports the stop when the continue is refused before a turn starts", async () => {
    const run = await cutOff({ children: 4 });
    await run.stop(run.before);
    const { events } = await run.start();
    await settle(1_000);
    const waiting = run.children.find((id) => run.continueRow(id)?.status === "scheduled")!;
    run.host.laneGone = true;
    await settle(40_000);
    run.host.laneGone = false;
    await settle(60_000);
    expect(run.continueRow(waiting)).toMatchObject({ status: "done", outcomeSummary: expect.stringContaining("Not delivered") });
    expect(run.reports(events)).toEqual([`${run.children.indexOf(waiting)}:stopped`]);
  });

  it("leaves a child that waits on an approval waiting, with no report", async () => {
    const run = await cutOff();
    await run.stop(run.before);
    const file = path.join(tmpRoot, ".ade", "transcripts", "chat", `${run.childId}.jsonl`);
    const last = fs.readFileSync(file, "utf8").trim().split("\n").map((line: string) => JSON.parse(line)).filter((entry: any) => entry.event?.turnId).at(-1);
    fs.appendFileSync(file, `${JSON.stringify({
      ...last,
      sequence: last.sequence + 1,
      event: {
        type: "approval_request", itemId: "ask-1", kind: "command", description: "Run it?", turnId: last.event.turnId,
        detail: { request: { requestId: "ask-1", itemId: "ask-1", source: "claude", kind: "approval", title: "Run it?", questions: [], allowsFreeform: false, blocking: true, canProceedWithoutAnswer: false } },
      },
    })}\n`);
    writePersistedChatState(run.childId, { ...readPersistedChatState(run.childId), awaitingInput: true });
    const { events } = await run.start();
    await settle(120_000);
    expect(run.reports(events)).toEqual([]);
    expect(run.continueRow()).toBeUndefined();
  });

  it("reports the stop once the cap on continues in a row is reached", async () => {
    const run = await cutOff();
    let running = run.before;
    const heard: string[][] = [];
    for (let restart = 0; restart < 6 && !heard.flat().length; restart += 1) {
      await run.stop(running);
      running = await run.start();
      await settle(60_000);
      heard.push(run.reports(running.events));
    }
    expect(heard.length).toBeGreaterThan(1);
    expect(heard.at(-1)).toEqual(["0:stopped"]);
  });
});
