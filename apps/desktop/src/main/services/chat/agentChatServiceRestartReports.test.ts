import {
  type AgentChatEventEnvelope,
  SCHEDULE_TEST_START,
  SCHEDULED_WORK_STATE_KEY,
  claudeSdkCreateSessionCompat,
  claudeSdkResumeSessionCompat,
  createScheduledWorkDb,
  createService,
  dedicatedTranscriptPath,
  flushAllQueuedTranscriptWrites,
  fs,
  installRealTranscriptParser,
  mockState,
  path,
  readPersistedChatState,
  storedWakeup,
  tmpRoot,
  waitForFakeTimers,
  writePersistedChatState,
  writeTestTranscriptEnvelopes,
} from "./agentChatService.testHarness";
import { gzipSync } from "node:zlib";
import * as transcript from "./chatTranscriptFileRead";
import { LEAD_WAKE_BATCH_HOLD_MS } from "./parentWakeBatcher";
import { STALE_RUNNING_SESSION_RESCAN_DELAY_MS } from "../sessions/sessionService";
import {
  BACKGROUND_WORK_LOST_RESUME_REASON,
  MAX_CONSECUTIVE_RESTART_RESUMES,
  updateResumeScheduleId,
} from "../../../shared/chatAutoResume";
import { createDefaultLeadConfig } from "../../../shared/lead";
import { readExternalParentWake, rememberExternalChat, rememberMovedParentWakeToken, setExternalParentRouter, type ExternalParentWake } from "./externalChats";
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
  const realImmediate = setImmediate;
  /** The clock is a stand-in and the files are not: let real reads and writes end before time goes on. */
  const filesIdle = async () => {
    do await new Promise<void>((resolve) => realImmediate(resolve));
    while (process.getActiveResourcesInfo().some((resource) => resource.startsWith("FSReq")));
  };
  const settle = async (ms = 100) => {
    for (let left = ms; left > 0; left -= 1_000) {
      await vi.advanceTimersByTimeAsync(Math.min(left, 1_000));
      await filesIdle();
    }
    await flushAllQueuedTranscriptWrites();
    await filesIdle();
    await vi.advanceTimersByTimeAsync(1);
  };

  async function cutOff(options: { spawnKind?: "subagent" | "peer"; children?: number; lead?: boolean } = {}) {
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
    const brain = (startupPasses = false) => {
      pid += 1;
      const events: AgentChatEventEnvelope[] = [];
      const { projectConfigService: base, laneService } = createService() as any;
      // The startup passes arm themselves only outside a test run.
      if (startupPasses) {
        vi.stubEnv("VITEST", "");
        vi.stubEnv("NODE_ENV", "development");
      }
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
      vi.unstubAllEnvs();
      return { service, events };
    };

    const before = brain();
    const parent = await before.service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet", title: "Lead" });
    const children: string[] = [];
    for (let index = 0; index < (options.children ?? 1); index += 1) {
      const child = await before.service.createSession({
        laneId: "lane-1", provider: "claude", model: "sonnet", title: `Child ${index}`,
        // Past the 25 a chat may run at once: children of earlier waves, linked in `stop`.
        ...(index < 25 ? { orchestrationParentSessionId: parent.id, spawnKind: options.spawnKind ?? "subagent" } : {}),
      });
      children.push(child.id);
      void before.service.sendMessage({
        sessionId: child.id,
        text: "Do the job.",
        ...(index < 25 ? { metadata: { spawnDispatch: { parentSessionId: parent.id, dispatchedAt: new Date().toISOString() } } } : {}),
      });
      await settle();
    }
    const childId = children[0]!;
    // Made a Lead after its children: a Lead takes at most 25 running ones.
    if (options.lead) await before.service.setSessionLead({ sessionId: parent.id, lead: createDefaultLeadConfig({ seed: parent.id }) } as any);

    /** The brain goes away; its rows read as a restart leaves them. */
    const stop = async (stopped: { service: ReturnType<typeof createService>["service"] }) => {
      await stopped.service.disposeAll();
      await settle();
      for (const row of mockState.sessions.values() as Iterable<any>) {
        row.status = children.includes(row.id) ? "detached" : "completed";
        row.endedAt = new Date().toISOString();
      }
      if (stopped !== before) return;
      for (const id of children.slice(25)) {
        writePersistedChatState(id, { ...readPersistedChatState(id), orchestrationParentSessionId: parent.id, spawnKind: "subagent", openTurn: true });
      }
    };
    /** A new brain. `load` opens the children; `startupPasses` leaves them to the brain itself. */
    const start = async (load = true, startupPasses = false) => {
      const next = brain(startupPasses);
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
    return { store, provider, host, before, stop, start, parentId: parent.id, childId, children, reports, wakes, continueRow };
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
    await service.getChatTranscript({ sessionId: run.childId });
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

  function appendApproval(file: string, sequence?: number) {
    const last = fs.readFileSync(file, "utf8").trim().split("\n").map((line: string) => JSON.parse(line)).filter((entry: any) => entry.event?.turnId).at(-1);
    fs.appendFileSync(file, `${JSON.stringify({
      ...last,
      sequence: sequence ?? last.sequence + 1,
      event: {
        type: "approval_request", itemId: "ask-1", kind: "command", description: "Run it?", turnId: last.event.turnId,
        detail: { request: { requestId: "ask-1", itemId: "ask-1", source: "claude", kind: "approval", title: "Run it?", questions: [], allowsFreeform: false, blocking: true, canProceedWithoutAnswer: false } },
      },
    })}\n`);
  }

  it("leaves a child that waits on an approval waiting, with no report", async () => {
    const run = await cutOff();
    await run.stop(run.before);
    const file = path.join(tmpRoot, ".ade", "transcripts", "chat", `${run.childId}.jsonl`);
    appendApproval(file);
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

  // Exercise the real chunk reader. Intervene after the read, before the
  // service decides whether these rows still belong to the selected chat.
  async function observeHydration(
    sessionId: string,
    afterRead?: (attempt: number, signal?: AbortSignal) => void | Promise<void>,
  ) {
    const real = await vi.importActual<typeof transcript>("./chatTranscriptFileRead");
    const sync = vi.spyOn(transcript, "readTranscriptFileSync");
    let reads = 0;
    const read = vi.spyOn(transcript, "readTranscriptFile").mockImplementation(async (file, id, options) => {
      const result = await real.readTranscriptFile(file, id, options);
      if (id === sessionId && !options?.lineMayMatch && options?.newestBytes == null) {
        reads += 1;
        await afterRead?.(reads, options?.signal);
      }
      return result;
    });
    ends.push(() => { read.mockRestore(); sync.mockRestore(); });
    return {
      reads: () => reads,
      blockingReads: () => sync.mock.calls.filter(([, id]) => id === sessionId).length,
    };
  }

  describe("opening a cold chat before the startup pass", () => {
    it.each(["cold", "foreground open", "read failure"])("repairs cold orphans without blocking on history: %s", async (scenario) => {
      const { service } = createService();
      const parent = await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet" });
      const createChild = () => service.createSession({
        laneId: "lane-1", provider: "claude", model: "sonnet",
        orchestrationParentSessionId: parent.id, spawnKind: "subagent",
      });
      const named = await createChild();
      const other = await createChild();
      await flushAllQueuedTranscriptWrites();
      service.forceDisposeAll();
      mockState.sessions.delete(parent.id);
      installRealTranscriptParser();
      for (const child of [named, other]) {
        writeTestTranscriptEnvelopes(child.id, [{
          sessionId: child.id, timestamp: new Date().toISOString(), sequence: 1,
          event: { type: "done", status: "completed", turnId: "reported" },
        }]);
      }
      const restarted = createService();
      let locked = scenario === "read failure";
      let opened = false;
      const observed = await observeHydration(named.id, async (attempt) => {
        if (locked) throw Object.assign(new Error("busy"), { code: "EBUSY" });
        if (scenario === "foreground open" && attempt === 1) {
          await restarted.service.getChatTranscript({ sessionId: named.id });
          opened = true;
        }
      });
      try {
        if (locked) {
          await restarted.service.listSessions(undefined, { sessionIds: [named.id] });
          expect(readPersistedChatState(named.id)).toMatchObject({
            spawnKind: "subagent", orchestrationParentSessionId: parent.id,
          });
          locked = false;
        }
        const rows = await restarted.service.listSessions(undefined, { sessionIds: [named.id] });
        expect(rows).toMatchObject([{ sessionId: named.id }]);
        expect(rows[0]?.orchestrationParentSessionId).toBeUndefined();
        expect(readPersistedChatState(other.id).orchestrationParentSessionId).toBeUndefined();
        expect(opened).toBe(scenario === "foreground open");
        expect(observed.blockingReads()).toBe(0);
        expect(vi.mocked(transcript.readTranscriptFileSync).mock.calls.some(([, id]) => id === other.id)).toBe(false);
      } finally {
        restarted.service.forceDisposeAll();
      }
    });

    it("repairs a detached turn exactly once for concurrent history readers", async () => {
      const run = await cutOff();
      await run.stop(run.before);
      const id = run.childId;
      const { service, events } = await run.start(false);
      const observed = await observeHydration(id);
      const snapshots = await Promise.all([service.getChatEventHistory(id), service.getChatEventHistory(id)]);
      const closed = events.filter(({ sessionId, event }) => sessionId === id && event.type === "done");
      expect(closed).toHaveLength(1);
      for (const snapshot of snapshots) {
        expect(snapshot.events.filter(({ event }) => event.type === "done")).toMatchObject([
          { sequence: closed[0]!.sequence, event: { status: "interrupted" } },
        ]);
      }
      expect(observed.blockingReads()).toBe(0);
      expect(observed.reads()).toBe(1);
    });

    it.each(["append", "plain replaces gzip", "locked"])(
      "keeps the saved approval and never blocks while opening history (%s)", async (mode) => {
        const run = await cutOff();
        await run.stop(run.before);
        const id = run.childId;
        const file = dedicatedTranscriptPath(id);
        const original = fs.readFileSync(file);
        if (mode === "plain replaces gzip") {
          fs.writeFileSync(file + ".gz", gzipSync(original));
          fs.unlinkSync(file);
        }
        writePersistedChatState(id, { ...readPersistedChatState(id), awaitingInput: true });
        const { service, events } = await run.start(false);
        const observed = await observeHydration(id, (attempt) => {
          if (mode === "locked") throw Object.assign(new Error("locked"), { code: "EBUSY" });
          if (attempt !== 1) return;
          if (mode === "plain replaces gzip") fs.writeFileSync(file, original);
          appendApproval(file, 1_000_000);
        });
        await service.getChatEventHistory(id);
        await settle();
        expect(observed.blockingReads()).toBe(0);
        expect(observed.reads()).toBeGreaterThan(0);
        expect(readPersistedChatState(id).awaitingInput).toBe(true);
        expect(run.continueRow()).toBeUndefined();
        if (mode !== "locked") {
          expect(events.find((entry) => entry.sessionId === id && entry.event.type === "done")?.sequence).toBeGreaterThan(1_000_000);
        }
      },
    );

    it.each(["abort", "delete", "dispose", "completed", "moving file"])(
      "does not commit a superseded recovery (%s)", async (mode) => {
        const run = await cutOff();
        await run.stop(run.before);
        const id = run.childId;
        const { service, events } = await run.start(false);
        const controller = new AbortController();
        const observed = await observeHydration(id, () => {
          if (mode === "moving file") throw new Error("chat_history_changed_during_read");
          if (mode === "abort") controller.abort();
          if (mode === "delete") mockState.sessions.delete(id);
          if (mode === "dispose") service.forceDisposeAll();
          if (mode === "completed") mockState.sessions.get(id)!.status = "completed";
        });
        const opening = service.getChatEventHistory(id, { signal: controller.signal });
        if (mode === "abort") await expect(opening).rejects.toMatchObject({ name: "AbortError" });
        else {
          const snapshot = await opening;
          if (mode === "delete" || mode === "dispose") expect(snapshot.sessionFound).toBe(false);
          else expect(snapshot.events.some(({ event }) => event.type === "user_message")).toBe(true);
        }
        expect(observed.blockingReads()).toBe(0);
        expect(observed.reads()).toBe(mode === "moving file" ? 2 : 1);
        if (mode === "delete") expect(mockState.sessions.has(id)).toBe(false);
        else expect(mockState.sessions.get(id)?.status).toBe(mode === "completed" ? "completed" : "detached");
        expect(events.filter((entry) => entry.sessionId === id)).toEqual([]);
        expect(run.continueRow()).toBeUndefined();
      },
    );

    it.each([true, false])("follows appends only outside hydration snapshots (snapshot=%s)", async (snapshot) => {
      const real = await vi.importActual<typeof transcript>("./chatTranscriptFileRead");
      const id = "growing-history";
      const file = dedicatedTranscriptPath(id);
      const row = (sequence: number) => ({
        sessionId: id, timestamp: new Date().toISOString(), sequence,
        event: { type: "user_message" as const, text: "message", turnId: "turn" },
      });
      writeTestTranscriptEnvelopes(id, [row(1)]);
      let appended = false;
      const read = await real.readTranscriptFile(file, id, {
        snapshot,
        lineMayMatch: () => {
          if (!appended) fs.appendFileSync(file, JSON.stringify(row(2)) + "\n");
          appended = true;
          return true;
        },
      });
      expect(read.envelopes.map((env) => env.sequence)).toEqual(snapshot ? [1] : [1, 2]);
    });

    it.each(["unchanged", "rewrite", "repeated rewrites"])("binds a rested parent's quiet card to its history generation (%s)", async (mode) => {
      const run = await cutOff();
      await run.stop(run.before);
      const id = run.parentId;
      const timestamp = new Date().toISOString();
      writeTestTranscriptEnvelopes(id, [
        { sessionId: id, timestamp, sequence: 1, event: {
          type: "turn_health", sourceSessionId: run.childId, turnId: "old-turn", provider: "claude", state: "stalled",
          supportedActions: ["wait"], reason: "no_output", message: "Quiet", detectedAt: timestamp,
          lastProgressAt: timestamp, turnStartedAt: timestamp, recoveryCount: 0, automaticRecoveryAttempted: false,
        } },
      ]);
      const { service } = await run.start(false);
      const observed = await observeHydration(id, (attempt) => {
        if (mode === "unchanged" || (mode === "rewrite" && attempt > 1)) return;
        const old = readPersistedChatState(id);
        writePersistedChatState(id, { ...old, historyGeneration: (old.historyGeneration ?? 1) * 10 });
        if (mode === "rewrite") {
          writeTestTranscriptEnvelopes(id, [{
            sessionId: id, timestamp, sequence: 2,
            event: { type: "user_message", text: "replacement", turnId: "new-turn" },
          }]);
        } else {
          fs.appendFileSync(dedicatedTranscriptPath(id), "\n");
        }
      });
      const history = await service.getChatEventHistory(id, mode === "unchanged" ? undefined : { afterOffset: 1, historyGeneration: 1 });
      expect(observed.blockingReads()).toBe(0);
      if (mode === "unchanged") {
        expect(history.events.filter(({ event }) => event.type === "turn_recovery")).toMatchObject([
          { event: { state: "recovered", sourceSessionId: run.childId, turnId: "old-turn" } },
        ]);
      } else if (mode === "rewrite") {
        expect(history.historyGeneration).toBe(10);
        expect(history.resumedFromOffset).toBeUndefined();
        expect(history.tailEndOffset).toBe(fs.statSync(dedicatedTranscriptPath(id)).size);
        expect(history.events.map(({ event }) => event)).toMatchObject([{ type: "user_message", text: "replacement" }]);
      } else {
        expect(history).toMatchObject({ sessionFound: true, unavailable: true, events: [] });
        expect(history.historyGeneration).toBeUndefined();
        expect(history.tailEndOffset).toBeUndefined();
      }
    });
  });

  describe("the startup report pass", () => {
    const childTurns = (run: Awaited<ReturnType<typeof cutOff>>, events: AgentChatEventEnvelope[]) => events.filter(({ sessionId, event }) =>
      run.children.includes(sessionId) && event.type === "status" && event.turnStatus === "started").length;
    const HOUR = 3_600_000;

    // Exercise the real chunk reader, holding its first result while the chat changes.
    async function suspendSweep(run: Awaited<ReturnType<typeof cutOff>>) {
      let release!: (error?: Error) => void;
      const gate = new Promise<void>((resolve, reject) => {
        release = (error) => error ? reject(error) : resolve();
      });
      let ready!: (signal: AbortSignal | undefined) => void;
      const started = new Promise<AbortSignal | undefined>((resolve) => { ready = resolve; });
      let sweepSignal: AbortSignal | undefined;
      let retried!: () => void;
      const retryRead = new Promise<void>((resolve) => { retried = resolve; });
      const { blockingReads } = await observeHydration(run.childId, async (_attempt, signal) => {
        // Only the same sweep can satisfy the retry or inherit the error.
        // A foreground read must be free to finish while the first result waits.
        if (signal) {
          if (!sweepSignal) {
            sweepSignal = signal;
            ready(sweepSignal);
            await gate;
          } else if (signal === sweepSignal) {
            retried();
            await gate;
          }
        }
      });
      ends.push(() => release());
      await settle(3_100);
      expect(blockingReads()).toBe(0);
      return { release, blockingReads, retryRead, signal: await started };
    }

    it.each(["unloaded", "already loaded", "foreground", "foreground page", "disposed", "archived"])(
      "recovers the detached turn once unless superseded (%s)", async (mode) => {
        const run = await cutOff();
        run.host.paused = true;
        await run.stop(run.before);
        const row = mockState.sessions.get(run.childId)!;
        const loaded = mode === "already loaded";
        if (loaded) row.status = "running"; // Opened before the dead owner's rescan.
        const { service, events } = await run.start(loaded, true);
        row.status = "detached";
        if (loaded) {
          // A private turn in the shared file must not become the parent's interrupted turn.
          fs.appendFileSync(dedicatedTranscriptPath(run.childId), JSON.stringify({
            sessionId: run.childId, timestamp: new Date().toISOString(), provenance: { targetKind: "codex_subagent" },
            event: { type: "status", turnStatus: "started", turnId: "private" },
          }) + "\n");
        }
        const pending = await suspendSweep(run);
        expect(run.continueRow()).toBeUndefined();
        const foreground = mode === "foreground" || mode === "foreground page";
        if (foreground) {
          if (mode === "foreground page") await service.getChatTranscriptPage({ sessionId: run.childId });
          else await service.getChatTranscript({ sessionId: run.childId });
          expect(row.status).toBe("running");
        }
        if (mode === "archived") row.archivedAt = new Date().toISOString();
        if (mode === "disposed") {
          service.forceDisposeAll();
          expect(pending.signal?.aborted).toBe(true);
        }
        pending.release();
        await settle(1_000);
        if (mode === "archived" || mode === "disposed") {
          expect(run.continueRow()).toBeUndefined();
          expect(events.filter((entry) => entry.sessionId === run.childId)).toEqual([]);
        } else {
          expect(run.continueRow()?.status).toBe("paused");
          const closed = events.filter(({ sessionId, event }) => sessionId === run.childId && event.type === "done");
          expect(closed).toHaveLength(1);
          expect(closed[0]?.event).not.toMatchObject({ turnId: "private" });
          if (!foreground) expect(run.reports(events)).toEqual(["0:stopped"]);
        }
        expect(pending.blockingReads()).toBe(0);
      },
    );

    it("reports the capped turn immediately, counting only visible human messages without rereading", async () => {
      const run = await cutOff();
      await run.stop(run.before);
      const id = run.childId;
      run.store.db.setJson(SCHEDULED_WORK_STATE_KEY, {
        version: 1, pausedSessionIds: [],
        schedules: [storedWakeup(id, {
          id: updateResumeScheduleId(id), source: "update_restart", status: "done", durable: true,
          lastFiredAt: Date.now(), terminalAt: Date.now(), restartResumeStreak: MAX_CONSECUTIVE_RESTART_RESUMES,
        })],
      });
      const file = dedicatedTranscriptPath(id);
      const turn = {
        sessionId: id, timestamp: new Date().toISOString(),
        event: { type: "user_message", text: "Follow up", turnId: "cut" },
      };
      const privateTurn = { ...turn, event: { ...turn.event, text: "Private" }, provenance: { targetKind: "subagent" } };
      fs.appendFileSync(file, `${JSON.stringify(turn)}\n${JSON.stringify(privateTurn)}\n`);
      const routed: ExternalParentWake[] = [];
      ends.push(setExternalParentRouter({ route: () => false, queueLocal: (wake) => { routed.push(wake); return true; } }));
      await run.start(false, true);
      const pending = await suspendSweep(run);
      pending.release();
      await settle(1_000);
      expect(pending.blockingReads()).toBe(0);
      expect(routed).toMatchObject([{
        parentSessionId: run.parentId,
        spawnCompletion: { childTurnId: "cut", status: "stopped", restartCut: true, humanMessageCount: 1 },
      }]);
    });

    it.each(["chat_history_changed_during_read", "compressed_history_changed"])(
      "defers a moving file after the retry instead of committing an empty recovery (%s)", async (reason) => {
        const run = await cutOff();
        await run.stop(run.before);
        const id = run.childId;
        const saved = readPersistedChatState(id);
        const { events } = await run.start(false, true);
        const pending = await suspendSweep(run);
        pending.release(new Error(reason));
        await pending.retryRead;
        await settle(1_000);
        expect(pending.blockingReads()).toBe(0);
        expect(mockState.sessions.get(id)?.status).toBe("detached");
        expect(readPersistedChatState(id).eventSequence).toBe(saved.eventSequence);
        expect(events.filter((entry) => entry.sessionId === id)).toEqual([]);
        expect(run.continueRow()).toBeUndefined();
      },
    );

    it.each(["missing", "locked"])("recovers a loaded chat's saved wake only on verified absence (%s)", async (mode) => {
      const run = await cutOff();
      await run.stop(run.before);
      run.host.paused = true;
      const id = run.childId;
      writePersistedChatState(id, { ...readPersistedChatState(id), backgroundLossWakePending: true });
      const row = mockState.sessions.get(id)!;
      row.status = "running";
      await run.start(true, true);
      row.status = "detached";
      if (mode === "missing") {
        await flushAllQueuedTranscriptWrites();
        const file = dedicatedTranscriptPath(id);
        fs.renameSync(file, file + ".moved");
        await settle(4_100);
        expect(row.status).toBe("running");
        expect(run.continueRow()).toMatchObject({ reason: BACKGROUND_WORK_LOST_RESUME_REASON, status: "paused" });
      } else {
        const pending = await suspendSweep(run);
        pending.release(Object.assign(new Error("locked"), { code: "EBUSY" }));
        await settle(1_000);
        expect(pending.blockingReads()).toBe(0);
        expect(row.status).toBe("detached");
        expect(run.continueRow()).toBeUndefined();
        expect(readPersistedChatState(id).backgroundLossWakePending).toBe(true);
      }
    });

    it.each(["append", "dedicated appears", "custom moves", "plain replaces gzip", "locked"])(
      "keeps a saved approval on restart when the transcript changes (%s)", async (mode) => {
        const run = await cutOff();
        await run.stop(run.before);
        const id = run.childId;
        const row = mockState.sessions.get(id)!;
        const file = dedicatedTranscriptPath(id);
        const original = fs.readFileSync(file);
        if (mode === "dedicated appears" || mode === "custom moves") {
          row.transcriptPath = file + ".legacy";
          fs.renameSync(file, row.transcriptPath);
        } else if (mode === "plain replaces gzip" || mode === "locked") {
          fs.writeFileSync(file + ".gz", gzipSync(original));
          fs.unlinkSync(file);
        }
        writePersistedChatState(id, { ...readPersistedChatState(id), awaitingInput: true });
        const { events } = await run.start(false, true);
        const pending = await suspendSweep(run);
        if (mode === "locked") {
          pending.release(Object.assign(new Error("locked"), { code: "EBUSY" }));
        } else {
          const next = mode === "custom moves" ? file + ".moved" : file;
          if (mode === "custom moves") row.transcriptPath = next;
          if (mode !== "append") fs.writeFileSync(next, original);
          appendApproval(next, 1_000_000);
          pending.release();
          await pending.retryRead;
        }
        await settle(1_000);
        expect(pending.blockingReads()).toBe(0);
        expect(row.status).toBe("running");
        expect(readPersistedChatState(id).awaitingInput).toBe(true);
        expect(run.continueRow()).toBeUndefined();
        if (mode !== "locked") {
          expect(events.find((entry) => entry.sessionId === id && entry.event.type === "done")?.sequence).toBeGreaterThan(1_000_000);
        }
      },
    );

    // Transcript reads use real I/O, but the yield between children uses the fake
    // clock. Keep the gathering window open until each sweep has delivered its cards.
    const waitForResults = (run: Awaited<ReturnType<typeof cutOff>>, events: AgentChatEventEnvelope[], count: number, steps: number) =>
      waitForFakeTimers(async () => {
        await filesIdle();
        const children = new Set(events.flatMap(({ sessionId, event }) =>
          sessionId === run.parentId && event.type === "subagent_result" ? [event.agentId] : []));
        expect(children.size).toBe(count);
      }, { realYield: true, stepMs: 1, steps });

    it.each([
      ["continuing is off", 40, (host: { continues: boolean }) => { host.continues = false; }, 0],
      ["the cut-off is too old to continue", 30, () => undefined, 7 * HOUR],
    ])("tells a Lead of every child in one wake and starts none when %s", async (_name, count, setUp, away) => {
      const run = await cutOff({ children: count, lead: true });
      setUp(run.host);
      await run.stop(run.before);
      vi.setSystemTime(Date.now() + away);
      run.provider.turn = "finish";
      const first = await run.start(false, true);
      // With recovery enabled even an old cutoff waits for the host's
      // final rescan. Advance only as far as the start of the report pass.
      await vi.advanceTimersByTimeAsync(3_000);
      if (run.host.continues) await vi.advanceTimersByTimeAsync(STALE_RUNNING_SESSION_RESCAN_DELAY_MS + 5_000 - 3_000);
      await waitForResults(run, first.events, count, 4_000);
      await settle(240_000);
      expect(run.reports(first.events).sort()).toEqual(run.children.map((_, index) => `${index}:stopped`).sort());
      expect(run.wakes(first.events)).toBe(1);
      expect(childTurns(run, first.events)).toBe(0);
      expect(run.children.some((id) => run.continueRow(id))).toBe(false);

      // The next restart has nothing left to say.
      await run.stop(first);
      const second = await run.start(false, true);
      await settle(240_000);
      expect(run.reports(second.events)).toEqual([]);
      expect(run.wakes(second.events)).toBe(0);
    });

    // A result card can arrive before the Lead finishes its turn. While the
    // Lead is busy the next batch stays held, even as the fake clock advances.
    const waitForSweep = async (
      run: Awaited<ReturnType<typeof cutOff>>, events: AgentChatEventEnvelope[], children: number, turns: number,
    ) => {
      await waitForResults(run, events, children, 4_000);
      await vi.advanceTimersByTimeAsync(LEAD_WAKE_BATCH_HOLD_MS);
      await waitForFakeTimers(async () => {
        await filesIdle();
        const completed = events.filter(({ sessionId, event }) =>
          sessionId === run.parentId && event.type === "status" && event.turnStatus === "completed");
        expect(completed).toHaveLength(turns);
      }, { realYield: true, stepMs: 10, steps: 4_000 });
    };

    it("tells a Lead of its paused children in one wake per recovery sweep", async () => {
      const run = await cutOff({ children: 30, lead: true });
      run.host.paused = true;
      await run.stop(run.before);
      run.provider.turn = "finish";
      const { events } = await run.start(false, true);
      const startupDelay = 3_000;
      await vi.advanceTimersByTimeAsync(startupDelay);
      const firstSweepStartedAt = Date.now();
      await waitForSweep(run, events, 25, 1);
      expect(run.wakes(events)).toBe(1);
      expect(run.reports(events)).toHaveLength(25);

      // The rescan timer starts when the first sweep finishes. Skip only to
      // its earliest start, then step through the remaining reads as above.
      const rescanDelay = Math.max(0, STALE_RUNNING_SESSION_RESCAN_DELAY_MS + 5_000 - startupDelay);
      await vi.advanceTimersByTimeAsync(Math.max(0, firstSweepStartedAt + rescanDelay - Date.now()));
      await waitForSweep(run, events, 30, 2);
      await settle(60_000);
      expect(run.reports(events).sort()).toEqual(run.children.map((_, index) => `${index}:stopped`).sort());
      expect(childTurns(run, events)).toBe(0);
      // The startup sweep recovers 25, and the other 5 two minutes later.
      expect(run.wakes(events)).toBe(2);
    });

    it.each(["continuing is off", "work is paused", "each child continued too often"])("does not wake a stopped Lead, and tells it after its next turn, when %s", async (why) => {
      const run = await cutOff({ children: 3, lead: true });
      if (why === "work is paused") run.host.paused = true;
      else if (why === "continuing is off") run.host.continues = false;
      void run.before.service.sendMessage({ sessionId: run.parentId, text: "Lead them." });
      await settle();
      await run.before.service.interrupt({ sessionId: run.parentId });
      await settle();
      let last = run.before;
      for (let restart = 0; why === "each child continued too often" && restart < 3; restart += 1) {
        await run.stop(last);
        last = await run.start(false, true);
        await settle(60_000);
        expect(childTurns(run, last.events)).toBe(3);
      }
      await run.stop(last);
      run.provider.turn = "finish";
      const { service, events } = await run.start(false, true);
      await settle(240_000);
      expect(run.reports(events)).toEqual([]);
      expect(run.wakes(events)).toBe(0);

      await service.sendMessage({ sessionId: run.parentId, text: "Go on." });
      // Wait for both the person's turn and the wake carrying the reports.
      await waitForSweep(run, events, run.children.length, 2);
      await settle(120_000);
      expect(run.reports(events).sort()).toEqual(["0:stopped", "1:stopped", "2:stopped"]);
      // The person's turn, and one wake for all three.
      expect(run.wakes(events)).toBe(2);
      expect(childTurns(run, events)).toBe(0);
    });

    it("leaves alone what is not a live Lead's cut-off child", async () => {
      const run = await cutOff({ children: 4, lead: true });
      run.host.continues = false;
      const [old, asks, taken] = run.children as [string, string, string];
      run.before.service.setSpawnKind({ sessionId: taken, spawnKind: "peer" });
      await run.stop(run.before);
      // Cut off by a version that kept no mark, and one that waits on the person.
      const { openTurn: _openTurn, ...unmarked } = readPersistedChatState(old);
      writePersistedChatState(old, unmarked);
      writePersistedChatState(asks, { ...readPersistedChatState(asks), awaitingInput: true });
      const { events } = await run.start(false, true);
      await settle(240_000);
      expect(run.reports(events)).toEqual(["3:stopped"]);
      expect(events.some(({ sessionId }) => [old, asks, taken].includes(sessionId))).toBe(false);
    });

    it.each(["archived", "no longer a Lead"])("tells nobody when the Lead is %s", async (gone) => {
      const run = await cutOff({ children: 2, lead: true });
      run.host.continues = false;
      if (gone === "archived") await run.before.service.archiveSession({ sessionId: run.parentId });
      else await run.before.service.setSessionLead({ sessionId: run.parentId, lead: null } as any);
      await run.stop(run.before);
      const { events } = await run.start(false, true);
      await settle(240_000);
      expect(events).toEqual([]);
    });

    it("keeps queued reports through another restart: one wake, each child once", async () => {
      const run = await cutOff({ children: 6, lead: true });
      run.host.continues = false;
      await run.stop(run.before);
      run.provider.turn = "finish";
      // The brain's durable outbox: saved first, delivered at once and after each restart until it lands.
      const outbox = new Map<string, string>();
      let service: Awaited<ReturnType<typeof run.start>>["service"];
      const deliver = async (key: string) => {
        const result = await service.deliverExternalChildCompletion(JSON.parse(outbox.get(key)!) as ExternalParentWake);
        if (result === "delivered") outbox.delete(key);
      };
      ends.push(setExternalParentRouter({
        route: () => false,
        queueLocal: (wake) => {
          const key = `${wake.childSessionId}:${wake.spawnCompletion.childTurnId}`;
          if (!outbox.has(key)) {
            outbox.set(key, JSON.stringify(wake));
            void deliver(key);
          }
          return true;
        },
      }));
      const first = await run.start(false, true);
      service = first.service;
      // Reported and queued, but the Lead's one wake is still being gathered.
      await settle(8_000);
      expect(outbox.size).toBe(6);
      expect(run.wakes(first.events)).toBe(0);
      await run.stop(first);

      const second = await run.start(false, true);
      service = second.service;
      for (const key of [...outbox.keys()]) await deliver(key);
      await settle(240_000);
      for (const key of [...outbox.keys()]) await deliver(key);
      expect(outbox.size).toBe(0);
      expect([...run.reports(first.events), ...run.reports(second.events)].sort()).toEqual(run.children.map((_, index) => `${index}:stopped`));
      expect(run.wakes(second.events)).toBe(1);
      expect(childTurns(run, second.events)).toBe(0);
    });

    it("stopping an unloaded managed child cancels any pending restart continue and prevents load from arming another", async () => {
      // Case 1: unloaded detached child where loading during Stop would arm a new continue.
      const run1 = await cutOff({ children: 1, lead: true });
      const child1 = run1.children[0]!;
      await run1.stop(run1.before);
      run1.host.continues = true;
      run1.provider.turn = "finish";
      const second1 = await run1.start(false, false);
      await second1.service.interrupt({ sessionId: child1 });
      await settle(240_000);
      expect(run1.continueRow(child1)).toBeUndefined();
      expect(childTurns(run1, second1.events)).toBe(0);
      expect(run1.reports(second1.events)).toEqual(["0:stopped"]);

      // Case 2: unloaded child already has a saved pending update_restart row from an earlier restart.
      const run2 = await cutOff({ children: 4, lead: true });
      await run2.stop(run2.before);
      run2.host.continues = true;
      const first2 = await run2.start(true, false);
      await settle(1_000);
      const waiting = run2.children.find((id) => run2.continueRow(id)?.status === "scheduled")!;
      expect(waiting).toBeTruthy();
      await run2.stop(first2);
      // Second brain: waiting child is unloaded while its saved update_restart row is pending;
      // Stop cancels that row and prevents load from re-arming, so unpausing never starts a turn.
      run2.host.paused = true;
      run2.provider.turn = "finish";
      const second2 = await run2.start(false, false);
      await second2.service.interrupt({ sessionId: waiting });
      run2.host.paused = false;
      await second2.service.refreshScheduledWork();
      await settle(240_000);
      expect(run2.continueRow(waiting)?.status).toBe("cancelled");
      expect(second2.events.some((e) => e.sessionId === waiting && e.event.type === "status" && e.event.turnStatus === "started")).toBe(false);
      expect(run2.reports(second2.events)).toContain(`${run2.children.indexOf(waiting)}:stopped`);
    });

    describe("of children whose recorded parent is elsewhere", () => {
      const parentElsewhere = "elsewhere-lead-1";
      const childrenOf = (run: Awaited<ReturnType<typeof cutOff>>, parentId: string) => {
        for (const id of run.children) writePersistedChatState(id, { ...readPersistedChatState(id), orchestrationParentSessionId: parentId });
      };
      const routeInto = (routed: ExternalParentWake[]) =>
        ends.push(setExternalParentRouter({ route: (wake) => { routed.push(wake); return true; }, queueLocal: () => false }));

      it.each([
        ["another project", { scope: { kind: "project", projectId: "other" } as const, machineKey: null, machineName: null }],
        ["another computer", { scope: null, machineKey: "machine:other", machineName: "Other" }],
      ])("sends each stop once to %s, for that side to decide, and continues no child", async (_name, where) => {
        const run = await cutOff({ children: 4 });
        run.host.continues = false;
        const taken = run.children[3]!;
        run.before.service.setSpawnKind({ sessionId: taken, spawnKind: "peer" });
        await run.stop(run.before);
        rememberExternalChat(parentElsewhere, { ...where, permissionLevel: null, childReportMode: "immediate" });
        childrenOf(run, parentElsewhere);
        const routed: ExternalParentWake[] = [];
        routeInto(routed);
        const first = await run.start(false, true);
        await settle(240_000);
        const cut = run.children.slice(0, 3);
        expect(routed.map((wake) => wake.childSessionId).sort()).toEqual([...cut].sort());
        for (const wake of routed) {
          expect(wake).toMatchObject({ parentSessionId: parentElsewhere, startupReport: true, routeQuietly: true, spawnCompletion: { status: "stopped", restartCut: true } });
        }
        expect(childTurns(run, first.events)).toBe(0);

        // A queued report wakes only for a stop that is still the child's last word, to the same parent.
        const stands = (service: typeof first.service, wake: ExternalParentWake) =>
          service.startupReportStands({ childSessionId: wake.childSessionId, childTurnId: wake.spawnCompletion.childTurnId! });
        expect(routed.map((wake) => stands(first.service, wake))).toEqual([true, true, true]);

        await run.stop(first);
        const second = await run.start(false, true);
        await settle(240_000);
        expect(routed).toHaveLength(3);
        expect(routed.map((wake) => stands(second.service, wake))).toEqual([true, true, true]);
        expect(childTurns(run, second.events)).toBe(0);
        const [works, takenLater, moved] = routed as [ExternalParentWake, ExternalParentWake, ExternalParentWake];
        run.provider.turn = "finish";
        await second.service.sendMessage({ sessionId: works.childSessionId, text: "Go on." });
        await settle(5_000);
        second.service.setSpawnKind({ sessionId: takenLater.childSessionId, spawnKind: "peer" });
        second.service.setParent({ sessionId: moved.childSessionId, parentSessionId: run.parentId });
        expect([works, takenLater, moved].map((wake) => stands(second.service, wake))).toEqual([false, false, false]);
      });

      it("sends nothing for a parent that no record names", async () => {
        const run = await cutOff({ children: 2 });
        run.host.continues = false;
        await run.stop(run.before);
        childrenOf(run, "unrecorded-parent");
        const routed: ExternalParentWake[] = [];
        routeInto(routed);
        const { events } = await run.start(false, true);
        await settle(240_000);
        expect(routed).toEqual([]);
        expect(events).toEqual([]);
      });
    });

    describe("received from elsewhere", () => {
      const stopOf = (parentSessionId: string, index = 0): ExternalParentWake => ({
        parentSessionId, childSessionId: `remote-child-${index}`, childTitle: `Child ${index}`, childProvider: "claude",
        spawnKind: "subagent", resultStatus: "stopped", summary: "Stopped before finishing.", wakeText: `Child ${index} stopped.`,
        spawnCompletion: { childSessionId: `remote-child-${index}`, childTitle: `Child ${index}`, spawnKind: "subagent", childTurnId: `turn-${index}`, status: "stopped", restartCut: true },
        childProjectRoot: "/elsewhere", routeQuietly: true, startupReport: true,
      });
      const heard = (events: AgentChatEventEnvelope[]) => events.flatMap(({ event }) => {
        const found = event.type === "user_message" ? event.metadata?.spawnCompletion
          : event.type === "system_notice" && event.status === "spawn_completed" ? (event.detail as any)?.spawnCompletion : null;
        return found ? [found.childSessionId as string] : [];
      }).sort();
      /** What the outbox does: asks again until it is delivered. */
      const send = async (service: Awaited<ReturnType<typeof cutOff>>["before"]["service"], wake: ExternalParentWake) => {
        const answer = service.deliverExternalChildCompletion(wake);
        await settle(1_000);
        return await answer;
      };

      it("wakes a live Lead once for all, and a repeat wakes nobody", async () => {
        const run = await cutOff({ children: 0, lead: true });
        run.provider.turn = "finish";
        const { service, events } = run.before;
        const wakes = [0, 1, 2].map((index) => stopOf(run.parentId, index));
        const first = Promise.all(wakes.map((wake) => service.deliverExternalChildCompletion(wake)));
        await settle(120_000);
        expect(await first).toEqual(["pending", "pending", "pending"]);
        expect(heard(events)).toEqual(["remote-child-0", "remote-child-1", "remote-child-2"]);
        expect(run.wakes(events)).toBe(1);
        for (const wake of wakes) expect(await send(service, wake)).toBe("delivered");
        await settle(60_000);
        expect(heard(events)).toHaveLength(3);
        expect(run.wakes(events)).toBe(1);
      });

      it("waits for a stopped Lead, also across its restart, and tells it after its next turn", async () => {
        const run = await cutOff({ children: 0, lead: true });
        void run.before.service.sendMessage({ sessionId: run.parentId, text: "Lead them." });
        await settle();
        await run.before.service.interrupt({ sessionId: run.parentId });
        await settle();
        expect(await send(run.before.service, stopOf(run.parentId))).toBe("pending");
        await run.stop(run.before);
        run.provider.turn = "finish";
        const { service, events } = await run.start(false);
        expect(await send(service, stopOf(run.parentId))).toBe("pending");
        expect(events).toEqual([]);

        await service.sendMessage({ sessionId: run.parentId, text: "Go on." });
        await settle(5_000);
        void service.deliverExternalChildCompletion(stopOf(run.parentId));
        await settle(60_000);
        expect(heard(events)).toEqual(["remote-child-0"]);
        expect(run.wakes(events)).toBe(2);
      });

      it("waits for a Lead that asks the person", async () => {
        const run = await cutOff({ children: 0, lead: true });
        await run.stop(run.before);
        writePersistedChatState(run.parentId, { ...readPersistedChatState(run.parentId), awaitingInput: true });
        const { service, events } = await run.start(false);
        expect(await send(service, stopOf(run.parentId))).toBe("pending");
        expect(events).toEqual([]);
      });

      it.each(["ordinary", "archived"])("closes the card and wakes nobody for an %s parent", async (kind) => {
        const run = await cutOff({ children: 0, lead: kind === "archived" });
        if (kind === "archived") await run.before.service.archiveSession({ sessionId: run.parentId });
        run.before.events.length = 0;
        expect(await send(run.before.service, stopOf(run.parentId))).toBe("delivered");
        await settle(60_000);
        expect(heard(run.before.events)).toEqual(["remote-child-0"]);
        expect(run.wakes(run.before.events)).toBe(0);
      });

      it("passes the stop on to a moved Lead's new computer, with its marks, once that is saved", async () => {
        const run = await cutOff({ children: 0, lead: true });
        const { service, events } = run.before;
        const target = { targetMachineKey: "mac-target", targetMachineName: "Other" };
        const move = (state: string) => run.store.db.setJson(`agent-chat-cross-machine-move:v1:${run.parentId}`, {
          request: { sourceSessionId: run.parentId, ...target, mode: "move" },
          record: { handoffId: "move-1", state, ...target, targetSessionId: "moved-lead", updatedAt: new Date().toISOString() },
        });
        rememberMovedParentWakeToken(run.parentId, "moved-lead", "token");
        const routed: ExternalParentWake[] = [];
        let saves = false;
        ends.push(setExternalParentRouter({ route: (wake) => { if (saves) routed.push(wake); return saves; } }));
        events.length = 0;
        move("sending");
        expect(await send(service, stopOf(run.parentId))).toBe("pending");
        move("continued");
        expect(await send(service, stopOf(run.parentId))).toBe("failed");
        expect(heard(events)).toEqual([]);
        saves = true;
        expect(await send(service, stopOf(run.parentId))).toBe("delivered");
        expect(routed.map((wake) => wake.parentSessionId)).toEqual(["remote:mac-target:moved-lead"]);
        expect(heard(events)).toEqual(["remote-child-0"]);
        expect(run.wakes(events)).toBe(0);

        // The other computer reads the marks, and only on a stop.
        expect(readExternalParentWake(routed[0])).toMatchObject({ routeQuietly: true, startupReport: true, spawnCompletion: { restartCut: true } });
        const finished = readExternalParentWake({ ...routed[0], resultStatus: "completed", spawnCompletion: { ...routed[0]!.spawnCompletion, status: "completed" } });
        expect([finished?.startupReport, finished?.spawnCompletion.restartCut]).toEqual([undefined, undefined]);
      });

      it("does not open an ordinary parent whose turn a restart cut off", async () => {
        const run = await cutOff({ children: 0 });
        await run.stop(run.before);
        for (const row of mockState.sessions.values() as Iterable<any>) row.status = "detached";
        const { service, events } = await run.start(false);
        expect(await send(service, stopOf(run.parentId))).toBe("pending");
        expect(events).toEqual([]);
      });

      it("answers that a deleted parent is gone", async () => {
        const run = await cutOff({ children: 0, lead: true });
        await run.before.service.deleteSession({ sessionId: run.parentId });
        run.before.events.length = 0;
        expect(await send(run.before.service, stopOf(run.parentId))).toBe("parent_gone");
        expect(run.wakes(run.before.events)).toBe(0);
      });
    });
  });
});
