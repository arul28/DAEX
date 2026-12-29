import {
  type AgentChatEventEnvelope,
  claudeSdkCreateSessionCompat,
  claudeSdkResumeSessionCompat,
  createService,
  mockState,
  waitForEvent,
} from "./agentChatService.testHarness";
import { createDefaultLeadConfig } from "../../../shared/lead";
import type { AgentChatEvent } from "../../../shared/types/chat";
import { ACTIVE_PR_WATCHES_READ_FAILED } from "../prs/prChatWatchStore";
import { externalChatContext, readExternalParentWake, rememberExternalChat, setExternalParentRouter } from "./externalChats";
import { CHILD_REPORT_MAX_CHARS, boundChildReport, childReportCutNote } from "./childReportText";
import { leadNoReplyRunningNote, leadWakeEndsQuiet, newLeadWakeTurn, noteLeadNoReplyInvoked, stepLeadWakeTurn } from "./leadQuietTurn";
import { collapseChatTranscriptEvents, filterVisibleTranscriptRows, groupChatTranscriptRows } from "../../../renderer/components/chat/chatTranscriptRows";
import { leadTranscriptRows } from "../../../renderer/components/leads/leadTranscriptFolds";
import { describe, expect, it, vi } from "vitest";

function eventsOf(events: AgentChatEventEnvelope[], sessionId: string, type: string): Array<any> {
  return events.filter((e) => e.sessionId === sessionId && e.event.type === type).map((e) => e.event);
}

function deferred() {
  let resolve!: () => void;
  return { promise: new Promise<void>((done) => { resolve = done; }), resolve };
}

function mockClaudeStream(
  handler: (callIndex: number) => string | AsyncGenerator<any>,
) {
  let sidCounter = 0;
  let replyIndex = 0;
  const makeHandle = (needsWarmup: boolean) => {
    const sid = `sdk-lr-${sidCounter++}`;
    let streamCall = 0;
    return {
      send: vi.fn().mockResolvedValue(undefined),
      stream: vi.fn(() => (async function* () {
        streamCall += 1;
        if (needsWarmup && streamCall === 1) {
          yield { type: "system", subtype: "init", session_id: sid, slash_commands: [] };
          yield { type: "result", usage: { input_tokens: 1, output_tokens: 1 } };
          return;
        }
        const idx = replyIndex++;
        const reply = handler(idx);
        if (typeof reply === "string") {
          const id = `msg-${sid}-${idx}`;
          yield { type: "stream_event", event: { type: "message_start", message: { id } } };
          yield { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } };
          yield { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: reply } } };
          yield { type: "result", usage: { input_tokens: 10, output_tokens: 5 } };
        } else {
          for await (const ev of reply) yield ev;
        }
      })()),
      close: vi.fn(),
      sessionId: sid,
      setPermissionMode: vi.fn().mockResolvedValue(undefined),
    } as any;
  };
  vi.mocked(claudeSdkCreateSessionCompat).mockImplementation(() => makeHandle(true));
  vi.mocked(claudeSdkResumeSessionCompat).mockImplementation(() => makeHandle(false));
}

function textTurn(text: string, extraBefore: any[] = [], onStart?: () => Promise<void> | void) {
  return (async function* () {
    if (onStart) await onStart();
    for (const ev of extraBefore) yield ev;
    yield { type: "stream_event", event: { type: "message_start", message: { id: `m-${Math.random()}` } } };
    yield { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } };
    yield { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } };
    yield { type: "result", usage: { input_tokens: 10, output_tokens: 5 } };
  })();
}

describe("DAEX Lead milestone reporting provenance", () => {
  it("wakes on_milestone Leads for parent-directed work, human redirects, and background jobs/monitors despite existing watches or timers", async () => {
    const events: AgentChatEventEnvelope[] = [];
    const activePrWatches = new Map<string, { count: number; githubPrNumber: number; startedAt: string; fingerprint: string }>();
    let bgTasksForNextTurn: Array<{ task_id: string; task_type: string; description: string }> = [];
    mockClaudeStream(() => {
      const tasks = bgTasksForNextTurn;
      bgTasksForNextTurn = [];
      return tasks.length
        ? textTurn("Completed answer.", [{ type: "system", subtype: "background_tasks_changed", tasks }])
        : "Completed answer.";
    });

    const { service } = createService({
      onEvent: (env: AgentChatEventEnvelope) => events.push(env),
      listActivePrWatches: () => activePrWatches as any,
    });
    const lead = await service.createSession({ laneId: "lane-1", provider: "claude", model: "opus", title: "Lead" });
    await service.setSessionLead({ sessionId: lead.id, lead: createDefaultLeadConfig({ seed: lead.id, childReportMode: "on_milestone" }) });

    const spawnChild = (title: string, parentId = lead.id) => service.createSession({
      laneId: "lane-2", provider: "claude", model: "sonnet", title, orchestrationParentSessionId: parentId, spawnKind: "subagent",
    });
    const dispatchMeta = (parentId = lead.id) => ({ spawnDispatch: { parentSessionId: parentId, dispatchedAt: "2026-12-27T04:00:00.000Z" } });
    const wakesFor = (childId: string) =>
      eventsOf(events, lead.id, "user_message").filter((e) => e.metadata?.spawnCompletion?.childSessionId === childId);
    const waitLeadDone = (n: number) => vi.waitFor(() => expect(eventsOf(events, lead.id, "done")).toHaveLength(n), { timeout: 5_000 });

    // 1. Parent-directed follow-up beside an already-armed PR watch wakes Lead.
    const cPr = await spawnChild("C-pr");
    activePrWatches.set(cPr.id, { count: 1, githubPrNumber: 5001, startedAt: "2026-12-27T03:00:00.000Z", fingerprint: "pr-5001" });
    await service.messageSession({ sessionId: cPr.id, kind: "auto", text: "Audit auth.", metadata: dispatchMeta() });
    await waitLeadDone(1);
    expect(wakesFor(cPr.id)).toHaveLength(1);

    // 2. Parent-directed follow-up beside an already-armed future wakeup timer wakes Lead.
    const cTimer = await spawnChild("C-timer");
    await service.createScheduledWork({ sessionId: cTimer.id, delaySeconds: 600, prompt: "Check staging later" });
    await service.messageSession({ sessionId: cTimer.id, kind: "auto", text: "Summarize schema diff.", metadata: dispatchMeta() });
    await waitLeadDone(2);
    expect(wakesFor(cTimer.id)).toHaveLength(1);

    // 3. Passive background monitor never suppresses completed child answers.
    bgTasksForNextTurn = [{ task_id: "mon-1", task_type: "monitor", description: "Tail logs" }];
    const cMon = await spawnChild("C-monitor");
    await service.messageSession({ sessionId: cMon.id, kind: "auto", text: "Check logs.", metadata: dispatchMeta() });
    await vi.waitFor(() => expect(wakesFor(cMon.id)).toHaveLength(1), { timeout: 5_000 });

    // 4. Lingering background shell (local_bash) never suppresses completed child answers.
    bgTasksForNextTurn = [{ task_id: "bash-1", task_type: "local_bash", description: "Dev server" }];
    const cBash = await spawnChild("C-bash");
    await service.messageSession({ sessionId: cBash.id, kind: "auto", text: "Fix button.", metadata: dispatchMeta() });
    await vi.waitFor(() => expect(eventsOf(events, cBash.id, "done").length).toBeGreaterThanOrEqual(1), { timeout: 5_000 });
    const cBashTurn1Id = eventsOf(events, cBash.id, "done")[0].turnId;
    await vi.waitFor(() => expect(
      wakesFor(cBash.id).some((e) => e.metadata?.spawnCompletion?.childTurnId === cBashTurn1Id),
    ).toBe(true), { timeout: 5_000 });

    // 5. Human redirect on a subagent beside an armed PR watch wakes Lead with humanMessageCount.
    const cHuman = await spawnChild("C-human");
    activePrWatches.set(cHuman.id, { count: 1, githubPrNumber: 5009, startedAt: "2026-12-27T03:00:00.000Z", fingerprint: "pr-5009" });
    await service.sendMessage({ sessionId: cHuman.id, text: "Pivot to API v2 and tell Lead." });
    await vi.waitFor(() => expect(wakesFor(cHuman.id)).toHaveLength(1), { timeout: 5_000 });
    expect(wakesFor(cHuman.id)[0].metadata.spawnCompletion.humanMessageCount).toBe(1);

    // 6. Cross-machine / external on_milestone Lead outbox routes parent-directed completion non-quietly.
    const extLeadId = "remote-lead-reporting";
    const routed: Array<{ routeQuietly?: boolean; quietProgress?: boolean }> = [];
    rememberExternalChat(extLeadId, { machineKey: "m2", machineName: "Mac2", permissionLevel: "auto", childReportMode: "on_milestone" });
    setExternalParentRouter({ route: (wake) => { routed.push({ routeQuietly: wake.routeQuietly, quietProgress: wake.spawnCompletion.quietProgress }); return true; } });
    try {
      const cExt = await spawnChild("C-ext", extLeadId);
      activePrWatches.set(cExt.id, { count: 1, githubPrNumber: 5010, startedAt: "2026-12-27T03:00:00.000Z", fingerprint: "pr-5010" });
      await service.messageSession({ sessionId: cExt.id, kind: "auto", text: "Check logs.", metadata: dispatchMeta(extLeadId) });
      await vi.waitFor(() => expect(routed).toHaveLength(1));
      expect(routed[0]).toEqual({ routeQuietly: undefined, quietProgress: undefined });
    } finally {
      setExternalParentRouter(null);
    }
  });

  it("distinguishes arming a continuation and routine PR remarks from overlapping fired wakes, terminal watches, PR milestones, and explicit --quiet-report", async () => {
    const events: AgentChatEventEnvelope[] = [];
    const activePrWatches = new Map<string, { count: number; githubPrNumber: number; startedAt: string; fingerprint: string }>();
    const armPrAction = deferred();
    const armWakeAction = deferred();
    const rearmWakeAction = deferred();
    const holdExplicitQuiet = deferred();
    const explicitQuietStarted = deferred();
    let armTargetSessionId = "";
    let armWakeSessionId = "";
    let rearmWakeSessionId = "";

    const { service } = createService({
      onEvent: (env: AgentChatEventEnvelope) => events.push(env),
      listActivePrWatches: () => activePrWatches as any,
    });
    mockClaudeStream((idx) => {
      if (idx === 0) {
        return textTurn("Opened PR #5100 and armed watch.", [], async () => {
          await armPrAction.promise;
          activePrWatches.set(armTargetSessionId, { count: 1, githubPrNumber: 5100, startedAt: "2026-12-27T04:01:00.000Z", fingerprint: "pr-5100" });
        });
      }
      if (idx === 1) {
        return textTurn("Scheduled 10m check.", [], async () => {
          await armWakeAction.promise;
          await service.createScheduledWork({ sessionId: armWakeSessionId, delaySeconds: 600, prompt: "Check deploy" });
        });
      }
      if (idx === 2) {
        return textTurn("Still deploying; re-armed 5m check.", [], async () => {
          await rearmWakeAction.promise;
          await service.createScheduledWork({ sessionId: rearmWakeSessionId, delaySeconds: 300, prompt: "Check deploy again" });
        });
      }
      if (idx === 10) {
        return textTurn("Staying quiet explicitly.", [], async () => {
          explicitQuietStarted.resolve();
          await holdExplicitQuiet.promise;
        });
      }
      return "Done.";
    });

    const lead = await service.createSession({ laneId: "lane-1", provider: "claude", model: "opus", title: "Lead" });
    await service.setSessionLead({ sessionId: lead.id, lead: createDefaultLeadConfig({ seed: lead.id, childReportMode: "on_milestone" }) });
    const spawnChild = (title: string) => service.createSession({
      laneId: "lane-2", provider: "claude", model: "sonnet", title, orchestrationParentSessionId: lead.id, spawnKind: "subagent",
    });
    const dispatchMeta = { spawnDispatch: { parentSessionId: lead.id, dispatchedAt: "2026-12-27T04:00:00.000Z" } };
    const quietFor = (childId: string) =>
      events.filter((e) => e.sessionId === lead.id && e.event.type === "system_notice" && (e.event as any).detail?.spawnCompletion?.childSessionId === childId && (e.event as any).detail?.spawnCompletion?.quietProgress === true);
    const wakesFor = (childId: string) =>
      eventsOf(events, lead.id, "user_message").filter((e) => e.metadata?.spawnCompletion?.childSessionId === childId);
    const card = { cardId: "c", variant: "pr_watch_wake" as const, state: "terminal" as const, title: "PR", fallbackText: "PR" };

    // A. Arm turn (PR watch armed mid-turn) -> deliberate quiet.
    const cArmPr = await spawnChild("C-arm-pr");
    armTargetSessionId = cArmPr.id;
    armPrAction.resolve();
    await service.messageSession({ sessionId: cArmPr.id, kind: "auto", text: "Open PR and watch CI.", metadata: dispatchMeta });
    await vi.waitFor(() => expect(quietFor(cArmPr.id)).toHaveLength(1));
    expect(eventsOf(events, lead.id, "done")).toHaveLength(0);

    // B. Arm turn (future wakeup scheduled mid-turn) -> deliberate quiet.
    const cArmWake = await spawnChild("C-arm-wake");
    armWakeSessionId = cArmWake.id;
    armWakeAction.resolve();
    await service.messageSession({ sessionId: cArmWake.id, kind: "auto", text: "Start deploy and schedule check.", metadata: dispatchMeta });
    await vi.waitFor(() => expect(quietFor(cArmWake.id)).toHaveLength(1));

    // C. Fired scheduledWake that re-arms a NEW future wakeup -> deliberate quiet.
    const cRearm = await spawnChild("C-rearm-wake");
    rearmWakeSessionId = cRearm.id;
    rearmWakeAction.resolve();
    await service.messageSession({
      sessionId: cRearm.id, kind: "wake", text: "Check deploy",
      metadata: { scheduledWake: { scheduleId: "s-old", kind: "wakeup", firedAt: "2026-12-27T04:05:00.000Z", reason: "Check deploy" } },
    });
    await vi.waitFor(() => expect(quietFor(cRearm.id)).toHaveLength(1));
    expect(eventsOf(events, lead.id, "done")).toHaveLength(0);

    // D. Fired scheduledWake beside unrelated PR watch (no new timer armed) -> wakes Lead.
    const cOverlapPr = await spawnChild("C-overlap-pr");
    activePrWatches.set(cOverlapPr.id, { count: 1, githubPrNumber: 5101, startedAt: "2026-12-27T03:00:00.000Z", fingerprint: "pr-5101" });
    await service.messageSession({
      sessionId: cOverlapPr.id, kind: "wake", text: "One-shot check",
      metadata: { scheduledWake: { scheduleId: "s-1", kind: "wakeup", firedAt: "2026-12-27T04:05:00.000Z", reason: "Check" } },
    });
    await vi.waitFor(() => expect(eventsOf(events, lead.id, "done")).toHaveLength(1), { timeout: 5_000 });
    expect(wakesFor(cOverlapPr.id)).toHaveLength(1);

    // E. Fired scheduledWake #1 while future wakeup #2 remains armed -> wakes Lead.
    const cTwoTimers = await spawnChild("C-two-timers");
    await service.createScheduledWork({ sessionId: cTwoTimers.id, delaySeconds: 1800, prompt: "Later timer" });
    await service.messageSession({
      sessionId: cTwoTimers.id, kind: "wake", text: "Earlier timer",
      metadata: { scheduledWake: { scheduleId: "s-2a", kind: "wakeup", firedAt: "2026-12-27T04:05:00.000Z", reason: "Earlier" } },
    });
    await vi.waitFor(() => expect(eventsOf(events, lead.id, "done")).toHaveLength(2), { timeout: 5_000 });
    expect(wakesFor(cTwoTimers.id)).toHaveLength(1);

    // F. Fired terminalWatchWake beside unrelated PR watch -> wakes Lead.
    const cTerm = await spawnChild("C-term");
    activePrWatches.set(cTerm.id, { count: 1, githubPrNumber: 5102, startedAt: "2026-12-27T03:00:00.000Z", fingerprint: "pr-5102" });
    await service.messageSession({
      sessionId: cTerm.id, kind: "wake", text: "Build exited 0",
      metadata: { terminalWatchWake: { watchId: "tw-1", terminalId: "term-1", card: { ...card, variant: "terminal_watch_wake" } } },
    });
    await vi.waitFor(() => expect(eventsOf(events, lead.id, "done")).toHaveLength(3), { timeout: 5_000 });
    expect(wakesFor(cTerm.id)).toHaveLength(1);

    // G. PR watch remarks-only stays quiet; merged (with 2nd PR watch armed) and no_checks wake Lead.
    const cPrKinds = await spawnChild("C-pr-kinds");
    activePrWatches.set(cPrKinds.id, { count: 2, githubPrNumber: 5103, startedAt: "2026-12-27T03:00:00.000Z", fingerprint: "pr-5103+5104" });
    await service.messageSession({
      sessionId: cPrKinds.id, kind: "wake", text: "New comment",
      metadata: { prWatchWake: { watchId: "w-1", prId: "pr-5103", githubPrNumber: 5103, mode: "watch", changeKinds: ["remarks"], card } },
    });
    await vi.waitFor(() => expect(quietFor(cPrKinds.id)).toHaveLength(1));
    expect(eventsOf(events, lead.id, "done")).toHaveLength(3);

    // Explicit --quiet-report on a parent-directed follow-up beside an armed PR watch stays quiet.
    await service.messageSession({ sessionId: cPrKinds.id, kind: "auto", text: "Check status quietly.", metadata: dispatchMeta });
    await explicitQuietStarted.promise;
    expect(service.requestQuietReport(cPrKinds.id, true)).toEqual({ armed: true });
    holdExplicitQuiet.resolve();
    await vi.waitFor(() => expect(quietFor(cPrKinds.id)).toHaveLength(2));
    expect(eventsOf(events, lead.id, "done")).toHaveLength(3);

    // PR #5103 merges (watch count drops 2 -> 1, PR #5104 still watched) -> wakes Lead.
    activePrWatches.set(cPrKinds.id, { count: 1, githubPrNumber: 5104, startedAt: "2026-12-27T03:05:00.000Z", fingerprint: "pr-5104" });
    await service.messageSession({
      sessionId: cPrKinds.id, kind: "wake", text: "PR #5103 merged",
      metadata: { prWatchWake: { watchId: "w-1", prId: "pr-5103", githubPrNumber: 5103, mode: "watch", changeKinds: ["merged"], card } },
    });
    await vi.waitFor(() => expect(eventsOf(events, lead.id, "done")).toHaveLength(4), { timeout: 5_000 });
    expect(wakesFor(cPrKinds.id)).toHaveLength(1);
  });

  it("handles Codex optimistic starts: arm stays quiet, follow-up dispatch with late turn-1 receipt wakes once, remarks stay quiet, and human redirect wakes", async () => {
    const events: AgentChatEventEnvelope[] = [];
    const activePrWatches = new Map<string, { count: number; githubPrNumber: number; startedAt: string; fingerprint: string }>();
    mockClaudeStream(() => "Lead acknowledged Codex report.");
    const { service } = createService({
      onEvent: (env: AgentChatEventEnvelope) => events.push(env),
      listActivePrWatches: () => activePrWatches as any,
    });
    const lead = await service.createSession({ laneId: "lane-1", provider: "claude", model: "opus", title: "Lead" });
    await service.setSessionLead({ sessionId: lead.id, lead: createDefaultLeadConfig({ seed: lead.id, childReportMode: "on_milestone" }) });
    const codex = await service.createSession({ laneId: "lane-2", provider: "codex", model: "gpt-5.4", title: "Codex child", orchestrationParentSessionId: lead.id, spawnKind: "subagent" });
    const dispatchMeta = { spawnDispatch: { parentSessionId: lead.id, dispatchedAt: "2026-12-27T04:00:00.000Z" } };
    const waitStart = (turnId: string) => waitForEvent(events, (e): e is AgentChatEventEnvelope => e.sessionId === codex.id && e.event.type === "status" && e.event.turnStatus === "started" && e.event.turnId === turnId);
    const finishCodex = (turnId: string, text: string) => {
      mockState.emitCodexPayload({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { turnId, delta: text } });
      mockState.emitCodexPayload({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: turnId, status: "completed" } } });
    };
    const quietFor = () => events.filter((e) => e.sessionId === lead.id && e.event.type === "system_notice" && (e.event as any).detail?.spawnCompletion?.childSessionId === codex.id && (e.event as any).detail?.spawnCompletion?.quietProgress === true);
    const wakesFor = () => eventsOf(events, lead.id, "user_message").filter((e) => e.metadata?.spawnCompletion?.childSessionId === codex.id);

    try {
      // Turn 1: spawnDispatch arms a PR watch mid-turn -> deliberate quiet.
      await service.messageSession({ sessionId: codex.id, kind: "auto", text: "Open PR and watch CI.", metadata: dispatchMeta });
      await waitStart("turn-1");
      activePrWatches.set(codex.id, { count: 1, githubPrNumber: 5201, startedAt: "2026-12-27T04:00:00.000Z", fingerprint: "pr-5201" });
      mockState.delayedCodexMethods.add("turn/steer");
      const lateSteer = service.steer({ sessionId: codex.id, text: "Late note on turn-1" });
      await vi.waitFor(() => expect(mockState.pendingCodexResponses).toHaveLength(1));
      finishCodex("turn-1", "Opened PR #5201 and armed watch.");
      await vi.waitFor(() => expect(quietFor()).toHaveLength(1));
      expect(eventsOf(events, lead.id, "done")).toHaveLength(0);

      // Turn 2: Parent follow-up beside pre-existing PR watch, with late turn-1 receipt arriving during optimistic start -> wakes Lead ONCE.
      mockState.delayedCodexMethods.add("turn/start");
      const t2 = service.messageSession({ sessionId: codex.id, kind: "auto", text: "Also check flaky test.", metadata: dispatchMeta });
      await vi.waitFor(() => expect(mockState.pendingCodexResponses).toHaveLength(2));
      mockState.pendingCodexResponses.shift()!();
      await lateSteer;
      mockState.emitCodexPayload({ jsonrpc: "2.0", method: "item/completed", params: { turnId: "turn-1", item: { id: "u-late", type: "userMessage", content: [{ type: "text", text: "Late note on turn-1" }] } } });
      await vi.waitFor(() => expect(eventsOf(events, codex.id, "user_message").some((e) => e.turnId === "turn-1" && e.deliveryState === "processed")).toBe(true));
      mockState.pendingCodexResponses.shift()!();
      await t2;
      await waitStart("turn-2");
      finishCodex("turn-2", "Flaky test traced to timezone.");
      await vi.waitFor(() => expect(eventsOf(events, lead.id, "done")).toHaveLength(1), { timeout: 5_000 });
      expect(wakesFor()).toHaveLength(1);
      expect(wakesFor()[0].metadata.spawnCompletion.summary).toContain("timezone");

      // Turn 3: Routine PR watch remarks-only wake -> stays quiet.
      mockState.delayedCodexMethods.clear();
      await service.messageSession({
        sessionId: codex.id, kind: "wake", text: "1 new comment",
        metadata: { prWatchWake: { watchId: "w-5201", prId: "pr-5201", githubPrNumber: 5201, mode: "watch", changeKinds: ["remarks"], card: { cardId: "c-5201", variant: "pr_watch_wake", state: "terminal", title: "PR #5201", fallbackText: "Comment" } } },
      });
      await waitStart("turn-3");
      finishCodex("turn-3", "Replied to bot comment.");
      await vi.waitFor(() => expect(quietFor()).toHaveLength(2));
      expect(eventsOf(events, lead.id, "done")).toHaveLength(1);

      // Turn 4: Direct human message to Codex child while PR watch is armed -> wakes Lead with humanMessageCount = 1.
      await service.sendMessage({ sessionId: codex.id, text: "Switch target branch to release." });
      await waitStart("turn-4");
      finishCodex("turn-4", "Switched base branch per user.");
      await vi.waitFor(() => expect(eventsOf(events, lead.id, "done")).toHaveLength(2), { timeout: 5_000 });
      expect(wakesFor()).toHaveLength(2);
      expect(wakesFor()[1].metadata.spawnCompletion.humanMessageCount).toBe(1);
    } finally {
      mockState.delayedCodexMethods.clear();
    }
  });

  it("preserves failure, direct Stop, parent Stop, raised hand, peer takeover, and normal non-Lead parent reporting", async () => {
    const events: AgentChatEventEnvelope[] = [];
    const activePrWatches = new Map<string, { count: number; githubPrNumber: number; startedAt: string; fingerprint: string }>();
    const stopStarted = deferred(), holdStop = deferred();
    const pStopStarted = deferred(), holdPStop = deferred();
    mockClaudeStream((idx) => {
      if (idx === 0) {
        return (async function* () {
          yield { type: "result", is_error: true, errors: ["500 upstream error"], usage: { input_tokens: 1, output_tokens: 1 } };
        })();
      }
      if (idx === 2) {
        return (async function* () { stopStarted.resolve(); await holdStop.promise; })();
      }
      if (idx === 6) {
        return (async function* () { pStopStarted.resolve(); await holdPStop.promise; })();
      }
      return "Ack.";
    });
    const { service, sessionService } = createService({
      onEvent: (env: AgentChatEventEnvelope) => events.push(env),
      listActivePrWatches: () => activePrWatches as any,
    });
    const lead = await service.createSession({ laneId: "lane-1", provider: "claude", model: "opus", title: "Lead" });
    await service.setSessionLead({ sessionId: lead.id, lead: createDefaultLeadConfig({ seed: lead.id, childReportMode: "on_milestone" }) });
    const spawnWatched = async (parentId: string, title: string, num: number) => {
      const s = await service.createSession({ laneId: "lane-2", provider: "claude", model: "sonnet", title, orchestrationParentSessionId: parentId, spawnKind: "subagent" });
      activePrWatches.set(s.id, { count: 1, githubPrNumber: num, startedAt: "2026-12-27T03:00:00.000Z", fingerprint: `pr-${num}` });
      return s;
    };
    const wakesFor = (parentId: string, childId: string) =>
      eventsOf(events, parentId, "user_message").filter((e) => e.metadata?.spawnCompletion?.childSessionId === childId);

    // 1. Failure wakes Lead.
    const cFail = await spawnWatched(lead.id, "C-fail", 6001);
    await service.sendMessage({ sessionId: cFail.id, text: "Run." });
    await vi.waitFor(() => expect(eventsOf(events, lead.id, "done")).toHaveLength(1), { timeout: 5_000 });
    expect(wakesFor(lead.id, cFail.id)).toHaveLength(1);

    // 2. Direct child Stop wakes Lead.
    const cStop = await spawnWatched(lead.id, "C-stop", 6002);
    await service.sendMessage({ sessionId: cStop.id, text: "Long work." });
    await stopStarted.promise;
    await service.interrupt({ sessionId: cStop.id });
    holdStop.resolve();
    await vi.waitFor(() => expect(eventsOf(events, lead.id, "done")).toHaveLength(2), { timeout: 5_000 });
    expect(wakesFor(lead.id, cStop.id)).toHaveLength(1);

    // 3. Raised hand wakes Lead even on a routine PR watch turn.
    const cHand = await spawnWatched(lead.id, "C-hand", 6003);
    Object.assign(sessionService.get(cHand.id)!, { attentionRequestedAt: "2026-12-27T04:00:00.000Z", attentionSource: "agent_explicit", attentionMessage: "Need token" });
    await service.messageSession({
      sessionId: cHand.id, kind: "wake", text: "1 new comment",
      metadata: { prWatchWake: { watchId: "w-6003", prId: "pr-6003", githubPrNumber: 6003, mode: "watch", changeKinds: ["remarks"], card: { cardId: "c-6003", variant: "pr_watch_wake", state: "terminal", title: "PR", fallbackText: "PR" } } },
    });
    await vi.waitFor(() => expect(eventsOf(events, lead.id, "done")).toHaveLength(3), { timeout: 5_000 });
    expect(wakesFor(lead.id, cHand.id)).toHaveLength(1);

    // 4. Parent Stop cascading to child stays quiet.
    const cParentStop = await spawnWatched(lead.id, "C-pstop", 6004);
    await service.sendMessage({ sessionId: cParentStop.id, text: "Work." });
    await pStopStarted.promise;
    await service.interrupt({ sessionId: lead.id, mode: "stop_everything_and_children" });
    holdPStop.resolve();
    await vi.waitFor(() => expect(eventsOf(events, cParentStop.id, "done")).toHaveLength(1));
    expect(wakesFor(lead.id, cParentStop.id)).toHaveLength(0);

    // 5. Peer takeover never wakes Lead even on parent-directed turn.
    const cPeer = await spawnWatched(lead.id, "C-peer", 6005);
    service.setSpawnKind({ sessionId: cPeer.id, spawnKind: "peer" });
    await service.messageSession({ sessionId: cPeer.id, kind: "auto", text: "Check.", metadata: { spawnDispatch: { parentSessionId: lead.id, dispatchedAt: "2026-12-27T04:00:00.000Z" } } });
    await vi.waitFor(() => expect(eventsOf(events, cPeer.id, "done")).toHaveLength(1));
    expect(wakesFor(lead.id, cPeer.id)).toHaveLength(0);
    expect(eventsOf(events, lead.id, "done")).toHaveLength(3);

    // 6. Normal (non-Lead) parent chat keeps waking on every child completion, even routine PR watch remarks.
    const normalParent = await service.createSession({ laneId: "lane-1", provider: "claude", model: "opus", title: "Normal parent" });
    const normalChild = await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet", title: "Normal child", orchestrationParentSessionId: normalParent.id, spawnKind: "subagent" });
    activePrWatches.set(normalChild.id, { count: 1, githubPrNumber: 6006, startedAt: "2026-12-27T03:00:00.000Z", fingerprint: "pr-6006" });
    await service.messageSession({
      sessionId: normalChild.id, kind: "wake", text: "1 new comment",
      metadata: { prWatchWake: { watchId: "w-6006", prId: "pr-6006", githubPrNumber: 6006, mode: "watch", changeKinds: ["remarks"], card: { cardId: "c-6006", variant: "pr_watch_wake", state: "terminal", title: "PR", fallbackText: "PR" } } },
    });
    await vi.waitFor(() => expect(eventsOf(events, normalParent.id, "done")).toHaveLength(1), { timeout: 5_000 });
    expect(wakesFor(normalParent.id, normalChild.id)).toHaveLength(1);
  });

  it("wakes once on checks_failed, conflicting, mixed/unknown PR watch kinds, lost turn-start snapshots, other-watch swaps, and incidental gh: watch handoffs while keeping remarks-only quiet", async () => {
    const events: AgentChatEventEnvelope[] = [];
    const activePrWatches = new Map<string, {
      count: number;
      githubPrNumber: number;
      startedAt: string;
      fingerprint: string;
      watches?: Array<{ watchId: string; prId: string; githubPrNumber: number; repoOwner?: string; repoName?: string; startedAt: string }>;
    }>();
    const holdLost = deferred(), lostStarted = deferred();
    const holdCarry = deferred(), carryStarted = deferred();
    const holdOtherWatch = deferred(), otherWatchStarted = deferred();
    const holdQuietFail = deferred(), quietFailStarted = deferred();
    let lostChildId = "";
    let carryChildId = "";
    let otherWatchChildId = "";

    const { service } = createService({
      onEvent: (env: AgentChatEventEnvelope) => events.push(env),
      listActivePrWatches: () => activePrWatches as any,
    });
    mockClaudeStream((idx) => {
      if (idx === 9) {
        return textTurn("Staying quiet explicitly after pushing CI fix.", [], async () => {
          quietFailStarted.resolve();
          await holdQuietFail.promise;
        });
      }
      if (idx === 10) {
        return textTurn("Unwatched PR #7001 while PR #7002 stays active.", [], async () => {
          otherWatchStarted.resolve();
          await holdOtherWatch.promise;
          activePrWatches.set(otherWatchChildId, {
            count: 1,
            githubPrNumber: 7002,
            startedAt: "2026-12-27T03:05:00.000Z",
            fingerprint: "pr-7002",
            watches: [{ watchId: "w-7002", prId: "pr-7002", githubPrNumber: 7002, startedAt: "2026-12-27T03:05:00.000Z" }],
          });
        });
      }
      if (idx === 12) {
        return textTurn("Answered Lead while gh: watch was adopted onto local PR row.", [], async () => {
          carryStarted.resolve();
          await holdCarry.promise;
          activePrWatches.set(carryChildId, {
            count: 1,
            githubPrNumber: 7003,
            startedAt: "2026-12-27T03:00:00.000Z",
            fingerprint: "local-pr-7003",
            watches: [{ watchId: "w-local-7003", prId: "local-pr-7003", githubPrNumber: 7003, repoOwner: "acme", repoName: "widgets", startedAt: "2026-12-27T03:00:00.000Z" }],
          });
        });
      }
      if (idx === 14) {
        return textTurn("Replied to comment after turn-start snapshot was absent.", [], async () => {
          lostStarted.resolve();
          await holdLost.promise;
          service.setSpawnKind({ sessionId: lostChildId, spawnKind: "subagent" });
        });
      }
      return "Done.";
    });

    const lead = await service.createSession({ laneId: "lane-1", provider: "claude", model: "opus", title: "Lead" });
    await service.setSessionLead({ sessionId: lead.id, lead: createDefaultLeadConfig({ seed: lead.id, childReportMode: "on_milestone" }) });
    const spawnChild = (title: string, spawnKind: "subagent" | "peer" = "subagent") => service.createSession({
      laneId: "lane-2", provider: "claude", model: "sonnet", title, orchestrationParentSessionId: lead.id, spawnKind,
    });
    const card = { cardId: "c-7001", variant: "pr_watch_wake" as const, state: "terminal" as const, title: "PR", fallbackText: "PR" };
    const quietFor = (childId: string) =>
      events.filter((e) => e.sessionId === lead.id && e.event.type === "system_notice" && (e.event as any).detail?.spawnCompletion?.childSessionId === childId && (e.event as any).detail?.spawnCompletion?.quietProgress === true);
    const wakesFor = (childId: string) =>
      eventsOf(events, lead.id, "user_message").filter((e) => e.metadata?.spawnCompletion?.childSessionId === childId);

    const c = await spawnChild("C-pr-transitions");
    activePrWatches.set(c.id, {
      count: 1,
      githubPrNumber: 7001,
      startedAt: "2026-12-27T03:00:00.000Z",
      fingerprint: "pr-7001",
      watches: [{ watchId: "w-7001", prId: "pr-7001", githubPrNumber: 7001, startedAt: "2026-12-27T03:00:00.000Z" }],
    });

    // 1. remarks-only with known continuing watch stays quiet.
    await service.messageSession({
      sessionId: c.id, kind: "wake", text: "1 new comment",
      metadata: { prWatchWake: { watchId: "w-7001", prId: "pr-7001", githubPrNumber: 7001, mode: "watch", changeKinds: ["remarks"], card } },
    });
    await vi.waitFor(() => expect(quietFor(c.id)).toHaveLength(1));
    expect(eventsOf(events, lead.id, "done")).toHaveLength(0);

    // 2. checks_failed wakes Lead once.
    await service.messageSession({
      sessionId: c.id, kind: "wake", text: "CI failed",
      metadata: { prWatchWake: { watchId: "w-7001", prId: "pr-7001", githubPrNumber: 7001, mode: "watch", changeKinds: ["checks_failed"], card } },
    });
    await vi.waitFor(() => expect(eventsOf(events, lead.id, "done")).toHaveLength(1), { timeout: 5_000 });
    expect(wakesFor(c.id)).toHaveLength(1);

    // 3. conflicting wakes Lead once.
    await service.messageSession({
      sessionId: c.id, kind: "wake", text: "Merge conflicts",
      metadata: { prWatchWake: { watchId: "w-7001", prId: "pr-7001", githubPrNumber: 7001, mode: "watch", changeKinds: ["conflicting"], card } },
    });
    await vi.waitFor(() => expect(eventsOf(events, lead.id, "done")).toHaveLength(2), { timeout: 5_000 });
    expect(wakesFor(c.id)).toHaveLength(2);

    // 4. Mixed changes (remarks + checks_failed) wake Lead once.
    await service.messageSession({
      sessionId: c.id, kind: "wake", text: "Comment + failure",
      metadata: { prWatchWake: { watchId: "w-7001", prId: "pr-7001", githubPrNumber: 7001, mode: "watch", changeKinds: ["remarks", "checks_failed"], card } },
    });
    await vi.waitFor(() => expect(eventsOf(events, lead.id, "done")).toHaveLength(3), { timeout: 5_000 });
    expect(wakesFor(c.id)).toHaveLength(3);

    // 5. Unknown/missing changeKinds wakes Lead once.
    await service.messageSession({
      sessionId: c.id, kind: "wake", text: "Legacy PR wake without changeKinds",
      metadata: { prWatchWake: { watchId: "w-7001", prId: "pr-7001", githubPrNumber: 7001, mode: "watch", card } },
    });
    await vi.waitFor(() => expect(eventsOf(events, lead.id, "done")).toHaveLength(4), { timeout: 5_000 });
    expect(wakesFor(c.id)).toHaveLength(4);

    // 6. Explicit --quiet-report on checks_failed stays quiet.
    await service.messageSession({
      sessionId: c.id, kind: "wake", text: "CI failed, fixing quietly",
      metadata: { prWatchWake: { watchId: "w-7001", prId: "pr-7001", githubPrNumber: 7001, mode: "watch", changeKinds: ["checks_failed"], card } },
    });
    await quietFailStarted.promise;
    expect(service.requestQuietReport(c.id, true)).toEqual({ armed: true });
    holdQuietFail.resolve();
    await vi.waitFor(() => expect(quietFor(c.id)).toHaveLength(2));
    expect(eventsOf(events, lead.id, "done")).toHaveLength(4);

    // 7. remarks-only wake when THAT watch stops mid-turn while ANOTHER watch remains active wakes Lead.
    const cOther = await spawnChild("C-other-watch");
    otherWatchChildId = cOther.id;
    activePrWatches.set(cOther.id, {
      count: 2,
      githubPrNumber: 7001,
      startedAt: "2026-12-27T03:00:00.000Z",
      fingerprint: "pr-7001+7002",
      watches: [
        { watchId: "w-7001", prId: "pr-7001", githubPrNumber: 7001, startedAt: "2026-12-27T03:00:00.000Z" },
        { watchId: "w-7002", prId: "pr-7002", githubPrNumber: 7002, startedAt: "2026-12-27T03:05:00.000Z" },
      ],
    });
    const otherWake = service.messageSession({
      sessionId: cOther.id, kind: "wake", text: "Comment on PR #7001",
      metadata: { prWatchWake: { watchId: "w-7001", prId: "pr-7001", githubPrNumber: 7001, mode: "watch", changeKinds: ["remarks"], card } },
    });
    await otherWatchStarted.promise;
    holdOtherWatch.resolve();
    await otherWake;
    await vi.waitFor(() => expect(eventsOf(events, lead.id, "done")).toHaveLength(5), { timeout: 5_000 });
    expect(wakesFor(cOther.id)).toHaveLength(1);

    // 8. Incidental gh: -> local PR row handoff (same githubPrNumber + startedAt) mid-turn does not suppress a parent dispatch.
    const cCarry = await spawnChild("C-carry-watch");
    carryChildId = cCarry.id;
    activePrWatches.set(cCarry.id, {
      count: 1,
      githubPrNumber: 7003,
      startedAt: "2026-12-27T03:00:00.000Z",
      fingerprint: "gh:acme/widgets#7003",
      watches: [{ watchId: "w-gh-7003", prId: "gh:acme/widgets#7003", githubPrNumber: 7003, startedAt: "2026-12-27T03:00:00.000Z" }],
    });
    const carrySend = service.messageSession({
      sessionId: cCarry.id, kind: "auto", text: "Answer Lead question.",
      metadata: { spawnDispatch: { parentSessionId: lead.id, dispatchedAt: "2026-12-27T04:00:00.000Z" } },
    });
    await carryStarted.promise;
    holdCarry.resolve();
    await carrySend;
    await vi.waitFor(() => expect(eventsOf(events, lead.id, "done")).toHaveLength(6), { timeout: 5_000 });
    expect(wakesFor(cCarry.id)).toHaveLength(1);

    // 9. Lost/missing turn-start snapshot (peer promoted to subagent mid-turn) fails open and wakes Lead even on remarks-only.
    const cLost = await spawnChild("C-lost-snapshot", "peer");
    lostChildId = cLost.id;
    activePrWatches.set(cLost.id, {
      count: 1,
      githubPrNumber: 7004,
      startedAt: "2026-12-27T03:00:00.000Z",
      fingerprint: "pr-7004",
      watches: [{ watchId: "w-7004", prId: "pr-7004", githubPrNumber: 7004, startedAt: "2026-12-27T03:00:00.000Z" }],
    });
    const lostWake = service.messageSession({
      sessionId: cLost.id, kind: "wake", text: "1 new comment",
      metadata: { prWatchWake: { watchId: "w-7004", prId: "pr-7004", githubPrNumber: 7004, mode: "watch", changeKinds: ["remarks"], card } },
    });
    await lostStarted.promise;
    holdLost.resolve();
    await lostWake;
    await vi.waitFor(() => expect(eventsOf(events, lead.id, "done")).toHaveLength(7), { timeout: 5_000 });
    expect(wakesFor(cLost.id)).toHaveLength(1);
  });

  it("fails open when a turn-start continuation read fails and verifies quiet vs every-wake Lead prompts and lead-update surviving no-reply", async () => {
    const events: AgentChatEventEnvelope[] = [];
    const activePrWatches = new Map<string, {
      count: number;
      githubPrNumber: number;
      startedAt: string;
      fingerprint: string;
      watches: Array<{ watchId: string; prId: string; githubPrNumber: number; startedAt: string }>;
    }>();
    let failNextPrWatchRead = false;
    const sentPrompts: string[] = [];
    let quietLeadId = "";
    const makeTrackedHandle = (needsWarmup: boolean) => {
      let streamCall = 0;
      return {
        send: vi.fn(async (msg: unknown) => { sentPrompts.push(JSON.stringify(msg)); }),
        stream: vi.fn(() => (async function* () {
          streamCall += 1;
          if (needsWarmup && streamCall === 1) {
            yield { type: "system", subtype: "init", session_id: `sdk-read-${Math.random()}`, slash_commands: [] };
            yield { type: "result", usage: { input_tokens: 1, output_tokens: 1 } };
            return;
          }
          yield { type: "stream_event", event: { type: "message_start", message: { id: `m-${Math.random()}` } } };
          yield { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } };
          yield { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Checked and updated." } } };
          if (quietLeadId && sentPrompts.at(-1)?.includes("C-read-fail")) {
            service.postLeadUserUpdate({ sessionId: quietLeadId, text: "#7005 verified." });
            service.markLeadTurnSilent({ sessionId: quietLeadId });
          }
          yield { type: "result", usage: { input_tokens: 10, output_tokens: 5 } };
        })()),
        close: vi.fn(),
        sessionId: "sdk-read",
        setPermissionMode: vi.fn().mockResolvedValue(undefined),
      } as any;
    };
    vi.mocked(claudeSdkCreateSessionCompat).mockImplementation(() => makeTrackedHandle(true));
    vi.mocked(claudeSdkResumeSessionCompat).mockImplementation(() => makeTrackedHandle(false));

    const { service } = createService({
      onEvent: (env: AgentChatEventEnvelope) => events.push(env),
      listActivePrWatches: () => {
        if (failNextPrWatchRead) {
          failNextPrWatchRead = false;
          const empty = new Map();
          Object.defineProperty(empty, ACTIVE_PR_WATCHES_READ_FAILED, { value: true });
          return empty as any;
        }
        return activePrWatches as any;
      },
    });

    // 1. Failed turn-start PR watch read (ACTIVE_PR_WATCHES_READ_FAILED) must NOT make an already-armed watch look newly armed.
    const quietLead = await service.createSession({ laneId: "lane-1", provider: "claude", model: "opus", title: "Quiet Lead" });
    quietLeadId = quietLead.id;
    await service.setSessionLead({ sessionId: quietLead.id, lead: createDefaultLeadConfig({ seed: quietLead.id, childReportMode: "on_milestone", quietBackgroundWakes: true }) });
    const child = await service.createSession({ laneId: "lane-2", provider: "claude", model: "sonnet", title: "C-read-fail", orchestrationParentSessionId: quietLead.id, spawnKind: "subagent" });
    activePrWatches.set(child.id, {
      count: 1,
      githubPrNumber: 7005,
      startedAt: "2026-12-27T03:00:00.000Z",
      fingerprint: "pr-7005",
      watches: [{ watchId: "w-7005", prId: "pr-7005", githubPrNumber: 7005, startedAt: "2026-12-27T03:00:00.000Z" }],
    });
    failNextPrWatchRead = true;
    await service.messageSession({
      sessionId: child.id, kind: "auto", text: "Finished check.",
      metadata: { spawnDispatch: { parentSessionId: quietLead.id, dispatchedAt: "2026-12-27T04:00:00.000Z" } },
    });
    await vi.waitFor(() => expect(eventsOf(events, quietLead.id, "done")).toHaveLength(1), { timeout: 5_000 });
    // Quiet Lead path: receives Skip routine noise + lead-update guidance, and lead-update survives no-reply!
    const quietDone = eventsOf(events, quietLead.id, "done")[0];
    expect(quietDone).toMatchObject({ quiet: true, leadUpdated: true });
    const updateBubble = eventsOf(events, quietLead.id, "text").find((e) => e.metadata?.leadUserUpdate === true);
    expect(updateBubble?.text).toBe("#7005 verified.");
    expect(updateBubble?.metadata?.leadInternal).not.toBe(true);
    const quietPrompt = sentPrompts.find((p) => p.includes("Keep the user in the loop"));
    expect(quietPrompt).toContain("Skip routine noise.");
    expect(quietPrompt).toContain("daex chat lead-update");

    // 2. Every-wake Lead path (quietBackgroundWakes: false): keeps routine wakes short, never suggests no-reply on wake.
    const everyWakeLead = await service.createSession({ laneId: "lane-1", provider: "claude", model: "opus", title: "Every-wake Lead" });
    await service.setSessionLead({ sessionId: everyWakeLead.id, lead: createDefaultLeadConfig({ seed: everyWakeLead.id, childReportMode: "on_milestone", quietBackgroundWakes: false }) });
    const child2 = await service.createSession({ laneId: "lane-2", provider: "claude", model: "sonnet", title: "C-every", orchestrationParentSessionId: everyWakeLead.id, spawnKind: "subagent" });
    const promptsBefore = sentPrompts.length;
    await service.messageSession({
      sessionId: child2.id, kind: "auto", text: "Report status.",
      metadata: { spawnDispatch: { parentSessionId: everyWakeLead.id, dispatchedAt: "2026-12-27T04:00:00.000Z" } },
    });
    await vi.waitFor(() => expect(eventsOf(events, everyWakeLead.id, "done")).toHaveLength(1), { timeout: 5_000 });
    const everyWakeDone = eventsOf(events, everyWakeLead.id, "done")[0];
    expect(everyWakeDone.quiet).not.toBe(true);
    const everyWakePrompts = sentPrompts.slice(promptsBefore).filter((p) => p.includes("Keep the user in the loop"));
    expect(everyWakePrompts).toHaveLength(1);
    expect(everyWakePrompts[0]).toContain("Keep routine wakes short.");
    expect(everyWakePrompts[0]).not.toContain("Skip routine noise.");
    expect(everyWakePrompts[0]).not.toContain("DAEX Lead wake:");
  });

  it("preserves alert/quiet across queued messages, wakes on follow-up/mixed/exhausted/cross-repo/aborted-start turns, re-evaluates remote milestoneQuiet, and quiets nested Lead no-reply while crew runs", async () => {
    const events: AgentChatEventEnvelope[] = [];
    const activePrWatches = new Map<string, {
      count: number;
      githubPrNumber: number;
      startedAt: string;
      fingerprint: string;
      watches: Array<{ watchId: string; prId: string; githubPrNumber: number; repoOwner: string; repoName: string; startedAt: string }>;
    }>();
    const holdAlertTurn = deferred(), alertTurnStarted = deferred();
    const holdQuietTurn = deferred(), quietTurnStarted = deferred();
    const holdFollowupArm = deferred(), followupArmStarted = deferred();
    const holdExhausted = deferred(), exhaustedStarted = deferred();
    const holdNestedWorker = deferred(), nestedWorkerStarted = deferred();
    const holdLeadBFirst = deferred(), leadBFirstStarted = deferred();
    let followupChildId = "";
    let exhaustedChildId = "";
    let leadBId = "";

    const { service } = createService({
      onEvent: (env: AgentChatEventEnvelope) => events.push(env),
      listActivePrWatches: () => activePrWatches as any,
    });
    const sentPrompts: string[] = [];
    const makeHandle = (needsWarmup: boolean) => {
      let streamCall = 0;
      return {
        send: vi.fn(async (msg: unknown) => { sentPrompts.push(JSON.stringify(msg)); }),
        stream: vi.fn(() => (async function* () {
          streamCall += 1;
          if (needsWarmup && streamCall === 1) {
            yield { type: "system", subtype: "init", session_id: `sdk-g2-${Math.random()}`, slash_commands: [] };
            yield { type: "result", usage: { input_tokens: 1, output_tokens: 1 } };
            return;
          }
          const prompt = sentPrompts.at(-1) ?? "";
          let reply = "Done.";
          if (prompt.includes("ALERT_QUEUED_TURN")) {
            alertTurnStarted.resolve();
            await holdAlertTurn.promise;
            reply = "Blocked on migration.";
          } else if (prompt.includes("QUIET_QUEUED_TURN")) {
            quietTurnStarted.resolve();
            await holdQuietTurn.promise;
            reply = "Still watching quietly.";
          } else if (prompt.includes("FOLLOWUP_REARM_TURN")) {
            followupArmStarted.resolve();
            await holdFollowupArm.promise;
            await service.createScheduledWork({ sessionId: followupChildId, delaySeconds: 600, prompt: "Follow-up timer" });
            reply = "Answered Lead and scheduled timer.";
          } else if (prompt.includes("EXHAUSTED_SCHEDULE_TURN")) {
            exhaustedStarted.resolve();
            await holdExhausted.promise;
            await service.createScheduledWork({ sessionId: exhaustedChildId, delaySeconds: 600, prompt: "Backup timer" });
            reply = "Watch exhausted; scheduled backup.";
          } else if (prompt.includes("NESTED_WORKER_LONG")) {
            nestedWorkerStarted.resolve();
            await holdNestedWorker.promise;
            reply = "Worker 2 finished final check.";
          } else if (prompt.includes("NESTED_WORKER_FAST")) {
            reply = "Worker 1 intermediate done.";
          } else if (prompt.includes("Worker 1 intermediate done.") && leadBId) {
            leadBFirstStarted.resolve();
            await holdLeadBFirst.promise;
            expect(service.markLeadTurnSilent({ sessionId: leadBId })).toEqual({ silent: true });
            reply = "";
          } else if (prompt.includes("Worker 2 finished final check.")) {
            reply = "All nested workers verified.";
          }
          if (reply) {
            yield { type: "stream_event", event: { type: "message_start", message: { id: `m-${Math.random()}` } } };
            yield { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } };
            yield { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: reply } } };
          }
          yield { type: "result", usage: { input_tokens: 10, output_tokens: 5 } };
        })()),
        close: vi.fn(),
        sessionId: "sdk-g2",
        setPermissionMode: vi.fn().mockResolvedValue(undefined),
      } as any;
    };
    vi.mocked(claudeSdkCreateSessionCompat).mockImplementation(() => makeHandle(true));
    vi.mocked(claudeSdkResumeSessionCompat).mockImplementation(() => makeHandle(false));

    const leadA = await service.createSession({ laneId: "lane-1", provider: "claude", model: "opus", title: "Lead A" });
    await service.setSessionLead({ sessionId: leadA.id, lead: createDefaultLeadConfig({ seed: leadA.id, childReportMode: "on_milestone" }) });
    const dispatchMeta = (parentId = leadA.id) => ({ spawnDispatch: { parentSessionId: parentId, dispatchedAt: "2026-12-27T04:00:00.000Z" } });
    const wakesAt = (parentId: string, childId: string) =>
      eventsOf(events, parentId, "user_message").filter((e) => e.metadata?.spawnCompletion?.childSessionId === childId);
    const quietAt = (parentId: string, childId: string) =>
      events.filter((e) => e.sessionId === parentId && e.event.type === "system_notice" && (e.event as any).detail?.spawnCompletion?.childSessionId === childId && (e.event as any).detail?.spawnCompletion?.quietProgress === true);
    const card = { cardId: "c-g2", variant: "pr_watch_wake" as const, state: "terminal" as const, title: "PR", fallbackText: "PR" };

    // 1. Unrelated queued message must NOT clear active --alert-parent or --quiet-report.
    const cAlert = await service.createSession({ laneId: "lane-2", provider: "claude", model: "sonnet", title: "C-alert-q", orchestrationParentSessionId: leadA.id, spawnKind: "subagent" });
    activePrWatches.set(cAlert.id, { count: 1, githubPrNumber: 8001, startedAt: "2026-12-27T03:00:00.000Z", fingerprint: "pr-8001", watches: [{ watchId: "w-8001", prId: "pr-8001", githubPrNumber: 8001, repoOwner: "acme", repoName: "widgets", startedAt: "2026-12-27T03:00:00.000Z" }] });
    const alertTurn = service.messageSession({
      sessionId: cAlert.id, kind: "wake", text: "ALERT_QUEUED_TURN",
      metadata: { prWatchWake: { watchId: "w-8001", prId: "pr-8001", githubPrNumber: 8001, repoOwner: "acme", repoName: "widgets", mode: "watch", changeKinds: ["remarks"], card } },
    });
    await alertTurnStarted.promise;
    expect(service.requestAlertParent(cAlert.id, "Migration blocked")).toEqual({ armed: true });
    // Queue an unrelated message while the turn is running.
    await service.messageSession({ sessionId: cAlert.id, kind: "queue", text: "Later queued note" });
    holdAlertTurn.resolve();
    await alertTurn;
    // The queued turn can report first. Check the reason on the alert itself.
    await vi.waitFor(() => {
      const alert = wakesAt(leadA.id, cAlert.id).find((e) => e.metadata.spawnCompletion.alertParent === true);
      expect(alert).toBeDefined();
      expect(alert?.metadata.spawnCompletion.summary).toContain("Migration blocked");
    }, { timeout: 5_000 });

    const cQuiet = await service.createSession({ laneId: "lane-2", provider: "claude", model: "sonnet", title: "C-quiet-q", orchestrationParentSessionId: leadA.id, spawnKind: "subagent" });
    activePrWatches.set(cQuiet.id, { count: 1, githubPrNumber: 8002, startedAt: "2026-12-27T03:00:00.000Z", fingerprint: "pr-8002", watches: [{ watchId: "w-8002", prId: "pr-8002", githubPrNumber: 8002, repoOwner: "acme", repoName: "widgets", startedAt: "2026-12-27T03:00:00.000Z" }] });
    const quietTurn = service.messageSession({ sessionId: cQuiet.id, kind: "auto", text: "QUIET_QUEUED_TURN", metadata: dispatchMeta() });
    await quietTurnStarted.promise;
    expect(service.requestQuietReport(cQuiet.id, true)).toEqual({ armed: true });
    await service.messageSession({ sessionId: cQuiet.id, kind: "queue", text: "Queued parent follow-up", metadata: dispatchMeta() });
    holdQuietTurn.resolve();
    await quietTurn;
    await vi.waitFor(() => expect(quietAt(leadA.id, cQuiet.id)).toHaveLength(1), { timeout: 5_000 });

    // 2. Turn 2 direct parent follow-up wakes Lead even if it arms a new timer.
    const cFollow = await service.createSession({ laneId: "lane-2", provider: "claude", model: "sonnet", title: "C-followup", orchestrationParentSessionId: leadA.id, spawnKind: "subagent" });
    followupChildId = cFollow.id;
    await service.messageSession({ sessionId: cFollow.id, kind: "auto", text: "Initial task.", metadata: dispatchMeta() });
    await vi.waitFor(() => expect(wakesAt(leadA.id, cFollow.id)).toHaveLength(1), { timeout: 5_000 });
    const f2 = service.messageSession({ sessionId: cFollow.id, kind: "auto", text: "FOLLOWUP_REARM_TURN", metadata: dispatchMeta() });
    await followupArmStarted.promise;
    holdFollowupArm.resolve();
    await f2;
    await vi.waitFor(() => expect(wakesAt(leadA.id, cFollow.id)).toHaveLength(2), { timeout: 5_000 });

    // 3. Exhausted PR watch stop (changeKinds: ["remarks"], stopReason: "exhausted") wakes even when scheduling a new timer, and cross-repo identical PR number wakes.
    const cExh = await service.createSession({ laneId: "lane-2", provider: "claude", model: "sonnet", title: "C-exhausted", orchestrationParentSessionId: leadA.id, spawnKind: "subagent" });
    exhaustedChildId = cExh.id;
    const exhSend = service.messageSession({
      sessionId: cExh.id, kind: "wake", text: "EXHAUSTED_SCHEDULE_TURN",
      metadata: { prWatchWake: { watchId: "w-exh", prId: "gh:acme/repo-a#777", githubPrNumber: 777, repoOwner: "acme", repoName: "repo-a", mode: "watch", changeKinds: ["remarks"], stopReason: "exhausted", card } },
    });
    await exhaustedStarted.promise;
    holdExhausted.resolve();
    await exhSend;
    await vi.waitFor(() => expect(wakesAt(leadA.id, cExh.id)).toHaveLength(1), { timeout: 5_000 });

    const cXRepo = await service.createSession({ laneId: "lane-2", provider: "claude", model: "sonnet", title: "C-xrepo", orchestrationParentSessionId: leadA.id, spawnKind: "subagent" });
    activePrWatches.set(cXRepo.id, { count: 1, githubPrNumber: 777, startedAt: "2026-12-27T03:00:00.000Z", fingerprint: "gh:acme/repo-b#777", watches: [{ watchId: "w-b", prId: "gh:acme/repo-b#777", githubPrNumber: 777, repoOwner: "acme", repoName: "repo-b", startedAt: "2026-12-27T03:00:00.000Z" }] });
    await service.messageSession({
      sessionId: cXRepo.id, kind: "wake", text: "Comment on repo-a #777",
      metadata: { prWatchWake: { watchId: "w-a", prId: "gh:acme/repo-a#777", githubPrNumber: 777, repoOwner: "acme", repoName: "repo-a", mode: "watch", changeKinds: ["remarks"], card } },
    });
    await vi.waitFor(() => expect(wakesAt(leadA.id, cXRepo.id)).toHaveLength(1), { timeout: 5_000 });

    // 4. Stale turnId:null after Codex failed/aborted start does not make an existing PR watch look newly armed on the next turn.
    const cAbort = await service.createSession({ laneId: "lane-2", provider: "codex", model: "gpt-5.4", title: "C-codex-abort", orchestrationParentSessionId: leadA.id, spawnKind: "subagent" });
    try {
      mockState.codexResponseOverrides.set("turn/start", () => ({ error: { code: -32000, message: "aborted before start" } }));
      await service.messageSession({ sessionId: cAbort.id, kind: "auto", text: "Aborted opening", metadata: dispatchMeta() }).catch(() => {});
      await vi.waitFor(() => expect(eventsOf(events, cAbort.id, "done").length).toBeGreaterThanOrEqual(1), { timeout: 5_000 });
      mockState.codexResponseOverrides.delete("turn/start");
      // Now arm a pre-existing watch and run Turn 2 -> must wake Lead (stale turnId:null snapshot was cleared).
      activePrWatches.set(cAbort.id, { count: 1, githubPrNumber: 8009, startedAt: "2026-12-27T03:00:00.000Z", fingerprint: "pr-8009", watches: [{ watchId: "w-8009", prId: "pr-8009", githubPrNumber: 8009, repoOwner: "acme", repoName: "widgets", startedAt: "2026-12-27T03:00:00.000Z" }] });
      await service.messageSession({ sessionId: cAbort.id, kind: "auto", text: "Second turn after abort", metadata: dispatchMeta() });
      const startedAfterAbort = await waitForEvent(events, (e): e is AgentChatEventEnvelope => e.sessionId === cAbort.id && e.event.type === "status" && e.event.turnStatus === "started" && Boolean(e.event.turnId));
      const tAfter = (startedAfterAbort.event as any).turnId as string;
      mockState.emitCodexPayload({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { turnId: tAfter, delta: "Recovered answer." } });
      mockState.emitCodexPayload({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: tAfter, status: "completed" } } });
      await vi.waitFor(() => expect(wakesAt(leadA.id, cAbort.id).some((e) => e.metadata.spawnCompletion.summary?.includes("Recovered answer."))).toBe(true), { timeout: 5_000 });
    } finally {
      mockState.codexResponseOverrides.delete("turn/start");
      mockState.delayedCodexMethods.clear();
    }

    // 5. External transport preserves restartCut + milestoneQuiet; setSessionLead refreshes cache; receiver re-evaluates ONLY automatic milestoneQuiet.
    const parsedRestart = readExternalParentWake({
      childSessionId: "c-r", childTitle: "R", childProvider: "claude", spawnKind: "subagent", resultStatus: "stopped",
      summary: "Stopped.", wakeText: "Stopped.",
      spawnCompletion: { childSessionId: "c-r", childTitle: "R", spawnKind: "subagent", childTurnId: "t-r", status: "stopped", restartCut: true },
    });
    expect(parsedRestart?.spawnCompletion.restartCut).toBe(true);
    const parsedAutoQuiet = readExternalParentWake({
      childSessionId: "c-mq", childTitle: "MQ", childProvider: "claude", spawnKind: "subagent", resultStatus: "completed",
      summary: "Watched.", wakeText: "Watched.", routeQuietly: true,
      spawnCompletion: { childSessionId: "c-mq", childTitle: "MQ", spawnKind: "subagent", childTurnId: "t-mq", status: "completed", quietProgress: true, milestoneQuiet: true },
    });
    expect(parsedAutoQuiet?.spawnCompletion).toMatchObject({ quietProgress: true, milestoneQuiet: true });

    const remoteModeLead = await service.createSession({ laneId: "lane-1", provider: "claude", model: "opus", title: "Mode Switch Lead" });
    await service.setSessionLead({ sessionId: remoteModeLead.id, lead: createDefaultLeadConfig({ seed: remoteModeLead.id, childReportMode: "on_milestone" }) });
    rememberExternalChat(remoteModeLead.id, { scope: { kind: "project", projectId: "p1" }, machineKey: null, machineName: null, permissionLevel: "auto", childReportMode: "on_milestone" });
    // Still on_milestone -> automatic milestoneQuiet stays quiet.
    expect(await service.deliverExternalChildCompletion({ parentSessionId: remoteModeLead.id, ...parsedAutoQuiet! })).toBe("delivered");
    await vi.waitFor(() => expect(quietAt(remoteModeLead.id, "c-mq")).toHaveLength(1));
    expect(wakesAt(remoteModeLead.id, "c-mq")).toHaveLength(0);
    // Switch to immediate -> refreshes externalChatContext cache AND receiver wakes on automatic milestoneQuiet, while preserving explicit --quiet-report & parent Stop!
    await service.setSessionLead({ sessionId: remoteModeLead.id, lead: createDefaultLeadConfig({ seed: remoteModeLead.id, childReportMode: "immediate" }) });
    expect(externalChatContext(remoteModeLead.id)?.childReportMode).toBe("immediate");
    expect(await service.deliverExternalChildCompletion({
      parentSessionId: remoteModeLead.id, ...parsedAutoQuiet!,
      spawnCompletion: { ...parsedAutoQuiet!.spawnCompletion, childTurnId: "t-mq-2" },
    })).toBe("delivered");
    await vi.waitFor(() => expect(wakesAt(remoteModeLead.id, "c-mq")).toHaveLength(1), { timeout: 5_000 });
    expect(wakesAt(remoteModeLead.id, "c-mq")[0].metadata.spawnCompletion.quietProgress).toBeUndefined();
    expect(wakesAt(remoteModeLead.id, "c-mq")[0].metadata.spawnCompletion.milestoneQuiet).toBeUndefined();
    // Explicit --quiet-report (no milestoneQuiet) is NEVER overridden even after demoting Lead to plain chat.
    await service.setSessionLead({ sessionId: remoteModeLead.id, lead: null });
    expect(externalChatContext(remoteModeLead.id)?.childReportMode).toBe("immediate");
    expect(await service.deliverExternalChildCompletion({
      parentSessionId: remoteModeLead.id, childSessionId: "c-exp", childTitle: "Exp", childProvider: "claude",
      spawnKind: "subagent", resultStatus: "completed", summary: "Explicit quiet.", wakeText: "Explicit quiet.", routeQuietly: true,
      spawnCompletion: { childSessionId: "c-exp", childTitle: "Exp", spawnKind: "subagent", childTurnId: "t-exp", status: "completed", quietProgress: true },
    })).toBe("delivered");
    await vi.waitFor(() => expect(quietAt(remoteModeLead.id, "c-exp")).toHaveLength(1));
    expect(wakesAt(remoteModeLead.id, "c-exp")).toHaveLength(0);

    // 6. Nested Lead B explicitly no-replying on a child-completion-only turn while real worker C2 runs stays quiet to Lead A, then wakes Lead A on the final result.
    const leadB = await service.createSession({ laneId: "lane-2", provider: "claude", model: "opus", title: "Lead B", orchestrationParentSessionId: leadA.id, spawnKind: "subagent" });
    leadBId = leadB.id;
    await service.setSessionLead({ sessionId: leadB.id, lead: createDefaultLeadConfig({ seed: leadB.id, childReportMode: "immediate", quietBackgroundWakes: true }) });
    const wFast = await service.createSession({ laneId: "lane-2", provider: "claude", model: "sonnet", title: "W1", orchestrationParentSessionId: leadB.id, spawnKind: "subagent" });
    const wLong = await service.createSession({ laneId: "lane-2", provider: "claude", model: "sonnet", title: "W2", orchestrationParentSessionId: leadB.id, spawnKind: "subagent" });
    const longSend = service.messageSession({ sessionId: wLong.id, kind: "auto", text: "NESTED_WORKER_LONG", metadata: dispatchMeta(leadB.id) });
    await nestedWorkerStarted.promise;
    await service.messageSession({ sessionId: wFast.id, kind: "auto", text: "NESTED_WORKER_FAST", metadata: dispatchMeta(leadB.id) });
    await leadBFirstStarted.promise;
    holdLeadBFirst.resolve();
    await vi.waitFor(() => expect(quietAt(leadA.id, leadB.id)).toHaveLength(1), { timeout: 5_000 });
    expect(wakesAt(leadA.id, leadB.id)).toHaveLength(0);
    // Finish last worker -> Lead B finishes with final result -> wakes Lead A!
    holdNestedWorker.resolve();
    await longSend;
    await vi.waitFor(() => expect(wakesAt(leadA.id, leadB.id)).toHaveLength(1), { timeout: 5_000 });
    expect(wakesAt(leadA.id, leadB.id)[0].metadata.spawnCompletion.summary).toContain("All nested workers verified.");
  });
});

describe("bounded child reports and self-declared quiet Lead turns", () => {
  it("keeps short child reports verbatim and preserves key facts from the omitted start of long reports", () => {
    expect(boundChildReport("Short report.\n- item", { childSessionId: "child-short" })).toBe("Short report.\n- item");
    const cutNote = childReportCutNote("child-1", "turn-7");
    expect(cutNote).toContain("--limit 20 --max-chars 24000");
    expect(cutNote).toContain("turn-7");
    expect(cutNote).not.toContain("120000");
    expect(childReportCutNote("child-1")).not.toContain("turn");

    const prefix = [
      "Opened PR https://github.com/acme/widgets/pull/4170 and mentioned #4171.",
      "commit: 28d4e003",
      "head: abc1234",
      "Holding for user approval on deploy.",
      "FAIL src/widget.test.ts > renders widget",
      "Also mentioned #9999 in the omitted start.",
      ...Array.from({ length: 120 }, (_, i) => `Filler line ${i}: ${"detail ".repeat(12)}`),
    ];
    const tail = [
      "Final summary mentions #9999 again and commit abc1234.",
      "All checks pass.",
    ];
    const report = boundChildReport([...prefix, ...tail].join("\n"), { childSessionId: "child-long" });
    const factsIndex = report.indexOf("[Key facts from omitted start]");
    expect(factsIndex).toBeGreaterThan(report.indexOf("[The start of this reply was cut"));
    expect(factsIndex).toBeLessThan(report.indexOf("Final summary mentions #9999"));
    expect(report).toContain("https://github.com/acme/widgets/pull/4170");
    expect(report).toContain("#4171");
    expect(report).toContain("28d4e003");
    expect(report).toContain("Holding for user approval on deploy.");
    expect(report).toContain("FAIL src/widget.test.ts > renders widget");
    // Facts already in the kept tail are not repeated in the facts block.
    expect(report.split("#9999")).toHaveLength(2);
    expect(report.split("abc1234")).toHaveLength(2);
    expect(report.length).toBeLessThan(6_000);
    expect(report.length).toBeLessThanOrEqual(CHILD_REPORT_MAX_CHARS + cutNote.length + 2);

    const singleLine = `Opened https://github.com/acme/widgets/pull/5555. ${"filler ".repeat(45)}Holding for approval on release. ${"word ".repeat(900)}Closing line.`;
    const singleReport = boundChildReport(singleLine, { childSessionId: "child-single" });
    expect(singleReport).toContain("[Key facts from omitted start]");
    expect(singleReport).toContain("https://github.com/acme/widgets/pull/5555");
    expect(singleReport).toContain("Holding for approval on release.");
    expect(singleReport.length).toBeLessThanOrEqual(CHILD_REPORT_MAX_CHARS + childReportCutNote("child-single").length + 2);

    // SHA-256 digests, mixed error lines ("3 failed, 0 errors"), TypeError, and UUID turn-id budget stay lossless.
    const sha256 = "a".repeat(64);
    const edgeReport = boundChildReport([
      `sha256: ${sha256}`,
      "Vitest passed: 541 passed, 0 failed, no errors.",
      "Tests: 3 failed, 0 errors (TypeError: x is undefined)",
      "Waiting on you: pick A or B",
      ...Array.from({ length: 120 }, (_, i) => `Noise ${i}: ${"x".repeat(40)}`),
      "Tail done.",
    ].join("\n"), { childSessionId: "child-edge", childTurnId: "12345678-1234-1234-1234-1234567890ab" });
    expect(edgeReport).toContain(sha256);
    expect(edgeReport).toContain("Tests: 3 failed, 0 errors");
    expect(edgeReport).toContain("Waiting on you: pick A or B");
    expect(edgeReport).not.toContain("541 passed, 0 failed");
    expect(edgeReport.length).toBeLessThan(3_850);
    const tiny = boundChildReport("PR #1234\n" + "z".repeat(400), { childSessionId: "child-tiny", maxChars: 120 });
    expect(tiny.length).toBeLessThanOrEqual(120 + childReportCutNote("child-tiny").length + 2);
  });

  it("keeps code fences reopened after the key facts block", () => {
    const report = boundChildReport([
      "```ts",
      "// commit: deadbeef",
      "Holding for review of #4321.",
      ...Array.from({ length: 100 }, (_, i) => `const filler${i} = "${"x".repeat(40)}";`),
      "const kept = true;",
      "```",
    ].join("\n"), { childSessionId: "child-fence" });
    const factsIndex = report.indexOf("[Key facts from omitted start]");
    expect(factsIndex).toBeGreaterThan(-1);
    expect(report.indexOf("\n```ts\n")).toBeGreaterThan(factsIndex);
    expect(report).toContain("deadbeef");
    expect(report).toContain("#4321");
  });

  it("suppresses short self-declared no-reply prose only when fail-closed conditions hold", () => {
    const step = (wake: ReturnType<typeof newLeadWakeTurn>, event: Record<string, unknown>) => stepLeadWakeTurn(wake, event as any, "claude") as any;
    const quietFor = (text: string, hides = true, mutate?: (wake: ReturnType<typeof newLeadWakeTurn>) => void) => {
      const wake = newLeadWakeTurn();
      step(wake, { type: "text", text });
      mutate?.(wake);
      return leadWakeEndsQuiet(wake, () => hides);
    };

    expect(quietFor("No reply needed — delivered all 541/541 Vitest results to 28d4e003.")).toBe(true);
    expect(quietFor("No update due — PR #4171 is running CI under 28d4e003's watch.", true)).toBe(true);
    expect(quietFor("(no-reply)", true)).toBe(true);
    expect(quietFor("No reply needed — all green.", false)).toBe(false);
    // Fail closed on milestones, failures, blockers, asks, length, paragraphs, or explicit updates.
    for (const visible of [
      "No reply needed — PR #4170 merged.",
      "No reply needed — PR #4183 opened and is ready for review.",
      "No reply needed — build failed on Windows CI.",
      "No reply needed — CI is red on main.",
      "No reply needed — cannot push, permission denied.",
      "No reply needed — waiting for your approval to merge.",
      "No reply needed — should I merge PR #4170?",
      `No reply needed — ${"status ".repeat(50)}`,
      "No reply needed — first paragraph.\n\nSecond paragraph.",
    ]) {
      expect(quietFor(visible, true), visible).toBe(false);
    }
    expect(quietFor("No reply needed — all green.", true, (wake) => { wake.updated = true; })).toBe(false);
    expect(quietFor("No reply needed — all green.", true, (wake) => { wake.surfaced = true; })).toBe(false);

    // Whole-turn guard: a real report earlier in the turn is NEVER hidden by a trailing "No reply needed" / "(no-reply)".
    const realReportThenQuiet = newLeadWakeTurn();
    step(realReportThenQuiet, { type: "text", messageId: "m1", text: "Mission done. " + "Summary details. ".repeat(35) });
    step(realReportThenQuiet, { type: "text", messageId: "m2", text: "No reply needed — helpers are idle." });
    expect(leadWakeEndsQuiet(realReportThenQuiet, () => true)).toBe(false);

    const narratedQuiet = newLeadWakeTurn();
    step(narratedQuiet, { type: "text", messageId: "m1", text: "Checking child results." });
    step(narratedQuiet, { type: "text", messageId: "m2", text: "No reply needed — delivered results to worker." });
    expect(leadWakeEndsQuiet(narratedQuiet, () => true)).toBe(true);

    const lateRealReply = newLeadWakeTurn();
    step(lateRealReply, { type: "text", messageId: "m1", text: "No reply needed — checking." });
    step(lateRealReply, { type: "text", messageId: "m2", text: "PR #4171 merged into main." });
    expect(leadWakeEndsQuiet(lateRealReply, () => true)).toBe(false);

    // A question mark before a no-reply/reopen still blocks hiding short prose afterward.
    const reopened = newLeadWakeTurn();
    step(reopened, { type: "command", itemId: "npm test", command: "npm test", status: "running", output: "", cwd: "/" });
    step(reopened, { type: "text", text: "Which branch should I use?" });
    reopened.silent = true;
    step(reopened, { type: "command", itemId: "npm test", command: "npm test", status: "completed", output: "", cwd: "/" });
    expect(reopened.reopened).toBe(true);
    step(reopened, { type: "text", text: "No reply needed — all green." });
    expect(leadWakeEndsQuiet(reopened, () => true)).toBe(false);
  });

  it("keeps a silent turn closed when the command whose trailing no-reply ran exits, and reopens for real later work", () => {
    const step = (wake: ReturnType<typeof newLeadWakeTurn>, event: Record<string, unknown>) => stepLeadWakeTurn(wake, event as any, "claude") as any;
    const command = (status: string, id: string, text = id) => ({ type: "command", itemId: id, command: text, status, output: "", cwd: "/" });
    const compound = [
      'ps -axo pid,pcpu,command | rg "lane" || echo "NO_LEFTOVER_LANE_PROCS"',
      'daex ledger record "lane stuck" --key lane',
      "daex chat no-reply --session chat-1",
    ].join("\n");

    // Exact production shape: work, a ledger record and the trailing no-reply in one command.
    for (const text of [
      compound,
      'ps -axo pid,pcpu,command | rg "lane" && daex chat no-reply --session chat-1',
      'ps -axo pid,pcpu,command | rg "lane"; daex chat no-reply --session chat-1',
      `powershell -Command 'Get-Process; daex chat no-reply --session chat-1'`,
      'ps -axo pid,pcpu,command; daex chat no-reply --session chat-1\ndaex ledger record "lane stuck"',
      'ps -axo pid,pcpu,command; daex chat no-reply --session chat-1 && daex chat note "done"',
      ...(process.platform === "win32" ? [] : ["/bin/zsh -lc 'ps -axo pid; daex chat no-reply --session chat-1'"]),
    ]) {
      const wake = newLeadWakeTurn();
      step(wake, command("running", "invoker", text));
      wake.silent = true;
      noteLeadNoReplyInvoked(wake);
      // Only the invoking command is running: nothing is still coming.
      expect(leadNoReplyRunningNote(wake), text).toBeNull();
      // A provider repeating the command's text or only its output changes nothing.
      step(wake, command("running", "invoker", text));
      step(wake, command("running", "invoker", "command"));
      step(wake, command("completed", "invoker", text));
      expect(wake.silent, text).toBe(true);
      expect(wake.reopened, text).toBe(false);
      expect(step(wake, { type: "text", text: "Nothing to add." }).metadata?.leadInternal, text).toBe(true);
      expect(leadWakeEndsQuiet(wake, () => true), text).toBe(true);
    }

    // A provider whose later text shows work after the no-reply makes that work news.
    const revised = newLeadWakeTurn();
    step(revised, command("running", "parts", compound));
    revised.silent = true;
    noteLeadNoReplyInvoked(revised);
    step(revised, command("running", "parts", "daex chat no-reply && npm test"));
    step(revised, command("completed", "parts", "daex chat no-reply && npm test"));
    expect(revised.silent).toBe(false);
    expect(revised.reopened).toBe(true);
    const lateText = newLeadWakeTurn();
    step(lateText, command("running", "late", compound));
    lateText.silent = true;
    noteLeadNoReplyInvoked(lateText);
    step(lateText, command("completed", "late", "daex chat no-reply && npm test"));
    expect(lateText.silent).toBe(false);
    expect(lateText.reopened).toBe(true);

    // Output-only placeholder events on a known command do not make it unjudged.
    const outputDeltas = newLeadWakeTurn();
    step(outputDeltas, command("running", "npm test"));
    step(outputDeltas, command("running", "npm test", "command"));
    step(outputDeltas, command("running", "invoker", compound));
    outputDeltas.silent = true;
    noteLeadNoReplyInvoked(outputDeltas);
    expect(outputDeltas.runningWork.has("npm test")).toBe(true);
    expect(leadNoReplyRunningNote(outputDeltas)).not.toBeNull();
    step(outputDeltas, command("completed", "invoker", compound));
    expect(outputDeltas.silent).toBe(true);
    step(outputDeltas, command("completed", "npm test"));
    expect(outputDeltas.silent).toBe(false);
    expect(outputDeltas.reopened).toBe(true);

    // A status-only no-reply could be the caller: a parallel command ending in
    // no-reply is not claimed, so its completion stays news instead of hiding work.
    const ambiguousParallel = newLeadWakeTurn();
    step(ambiguousParallel, command("running", "tests-then-quiet", "npm test && daex chat no-reply --session chat-1"));
    step(ambiguousParallel, command("running", "status-no-reply", "daex chat no-reply --session chat-1"));
    ambiguousParallel.silent = true;
    noteLeadNoReplyInvoked(ambiguousParallel);
    expect(ambiguousParallel.runningWork.has("tests-then-quiet")).toBe(true);
    expect(leadNoReplyRunningNote(ambiguousParallel)).not.toBeNull();
    step(ambiguousParallel, command("completed", "tests-then-quiet", "npm test && daex chat no-reply --session chat-1"));
    expect(ambiguousParallel.silent).toBe(false);
    expect(ambiguousParallel.reopened).toBe(true);

    // Two running candidates are ambiguous too: nothing is swallowed.
    const ambiguousPair = newLeadWakeTurn();
    step(ambiguousPair, command("running", "quiet-a", "npm test && daex chat no-reply --session chat-1"));
    step(ambiguousPair, command("running", "quiet-b", compound));
    ambiguousPair.silent = true;
    noteLeadNoReplyInvoked(ambiguousPair);
    expect(ambiguousPair.runningWork.size).toBe(2);
    step(ambiguousPair, command("completed", "quiet-a", "npm test && daex chat no-reply --session chat-1"));
    expect(ambiguousPair.reopened).toBe(true);

    // Work started after the turn went silent is never claimed: its exit is news.
    const later = newLeadWakeTurn();
    step(later, command("running", "invoker", compound));
    later.silent = true;
    noteLeadNoReplyInvoked(later);
    step(later, command("completed", "invoker", compound));
    expect(later.silent).toBe(true);
    step(later, command("running", "later-work", "npm test && daex chat no-reply --session chat-1"));
    step(later, command("completed", "later-work", "npm test && daex chat no-reply --session chat-1"));
    expect(later.silent).toBe(false);
    expect(later.reopened).toBe(true);

    // A command whose running event had no text is still claimed when it is the
    // only candidate; its late compound text suppresses its own exit, while real
    // work from a textless command reopens.
    const lateCommandText = newLeadWakeTurn();
    step(lateCommandText, command("running", "unjudged", "command"));
    lateCommandText.silent = true;
    noteLeadNoReplyInvoked(lateCommandText);
    expect(leadNoReplyRunningNote(lateCommandText)).toBeNull();
    step(lateCommandText, command("completed", "unjudged", compound));
    expect(lateCommandText.silent).toBe(true);
    expect(lateCommandText.reopened).toBe(false);

    const textlessRealWork = newLeadWakeTurn();
    step(textlessRealWork, command("running", "unjudged", "command"));
    textlessRealWork.silent = true;
    noteLeadNoReplyInvoked(textlessRealWork);
    step(textlessRealWork, command("completed", "unjudged", "npm test"));
    expect(textlessRealWork.silent).toBe(false);
    expect(textlessRealWork.reopened).toBe(true);

    // A textless command alongside a trailing no-reply candidate is ambiguous:
    // the candidate is not claimed and its completion reopens.
    const textlessAmbiguity = newLeadWakeTurn();
    step(textlessAmbiguity, command("running", "candidate", "npm test && daex chat no-reply --session chat-1"));
    step(textlessAmbiguity, command("running", "unjudged", "command"));
    textlessAmbiguity.silent = true;
    noteLeadNoReplyInvoked(textlessAmbiguity);
    expect(textlessAmbiguity.runningWork.has("candidate")).toBe(true);
    step(textlessAmbiguity, command("completed", "candidate", "npm test && daex chat no-reply --session chat-1"));
    expect(textlessAmbiguity.silent).toBe(false);
    expect(textlessAmbiguity.reopened).toBe(true);

    // A second no-reply invocation while already silent claims its own command.
    const secondQuiet = newLeadWakeTurn();
    step(secondQuiet, command("running", "second", compound));
    secondQuiet.silent = true;
    noteLeadNoReplyInvoked(secondQuiet);
    expect(leadNoReplyRunningNote(secondQuiet)).toBeNull();
    step(secondQuiet, command("completed", "second", compound));
    expect(secondQuiet.silent).toBe(true);
    expect(secondQuiet.reopened).toBe(false);

    // Separate work already running when no-reply ran is news when it ends.
    const parallel = newLeadWakeTurn();
    step(parallel, command("running", "npm test"));
    step(parallel, command("running", "invoker", compound));
    parallel.silent = true;
    noteLeadNoReplyInvoked(parallel);
    expect(leadNoReplyRunningNote(parallel)).not.toBeNull();
    step(parallel, command("completed", "invoker", compound));
    expect(parallel.silent).toBe(true);
    expect(parallel.reopened).toBe(false);
    step(parallel, command("completed", "npm test"));
    expect(parallel.silent).toBe(false);
    expect(parallel.reopened).toBe(true);
    expect(step(parallel, { type: "text", text: "Tests failed." }).metadata?.leadInternal).toBeUndefined();

    // A running subagent stays work too.
    const helper = newLeadWakeTurn();
    step(helper, { type: "subagent_started", taskId: "task-1" });
    step(helper, command("running", "invoker", compound));
    helper.silent = true;
    noteLeadNoReplyInvoked(helper);
    expect(leadNoReplyRunningNote(helper)).not.toBeNull();
    step(helper, command("completed", "invoker", compound));
    expect(helper.silent).toBe(true);
    step(helper, { type: "subagent_result", taskId: "task-1", status: "completed" });
    expect(helper.silent).toBe(false);
    expect(helper.reopened).toBe(true);

    // Real work after the no-reply is not housekeeping, including another no-reply later.
    for (const text of [
      "daex chat no-reply && npm test",
      "daex chat no-reply; npm test",
      "daex chat no-reply\nnpm test",
      "daex chat no-reply && npm test && daex chat no-reply",
    ]) {
      const after = newLeadWakeTurn();
      step(after, command("running", "mixed", text));
      after.silent = true;
      noteLeadNoReplyInvoked(after);
      expect(leadNoReplyRunningNote(after), text).not.toBeNull();
      step(after, command("completed", "mixed", text));
      expect(after.silent, text).toBe(false);
      expect(after.reopened, text).toBe(true);
    }
  });

  it("keeps a background wake quiet when a compound command ending in no-reply exits, through the transcript fold", async () => {
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({ onEvent: (env: AgentChatEventEnvelope) => events.push(env) });
    const lead = await service.createSession({
      laneId: "lane-1",
      provider: "codex",
      model: "gpt-5.4",
      title: "Codex lead",
      lead: createDefaultLeadConfig({ seed: "codex-lead-quiet" }),
    });
    const compound = [
      'ps -axo pid,pcpu,command | rg "lane" || echo "NO_LEFTOVER_LANE_PROCS"',
      'daex ledger record "lane stuck" --key lane',
      `daex chat no-reply --session ${lead.id}`,
    ].join("\n");

    await service.messageSession({
      sessionId: lead.id,
      kind: "wake",
      text: "A background wake with nothing new.",
      metadata: { scheduledWake: { scheduleId: "wake-quiet", kind: "wakeup", firedAt: new Date().toISOString(), reason: "Check" } },
    });
    const started = await waitForEvent(events, (env): env is AgentChatEventEnvelope =>
      env.sessionId === lead.id
      && env.event.type === "status"
      && env.event.turnStatus === "started"
      && typeof env.event.turnId === "string"
      && env.event.turnId.length > 0);
    const turnId = (started.event as Extract<AgentChatEvent, { type: "status" }>).turnId!;
    const item = { id: "cmd-invoke", type: "commandExecution", command: compound, cwd: "/repo", status: "inProgress" };
    mockState.emitCodexPayload({ jsonrpc: "2.0", method: "item/started", params: { turnId, item } });
    await waitForEvent(events, (env): env is AgentChatEventEnvelope =>
      env.sessionId === lead.id && env.event.type === "command" && env.event.itemId === item.id);

    expect(service.markLeadTurnSilent({ sessionId: lead.id })).toEqual({ silent: true });

    mockState.emitCodexPayload({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { turnId, item: { ...item, status: "completed", exitCode: 0, aggregatedOutput: "NO_LEFTOVER_LANE_PROCS" } },
    });
    // A second quiet command while the turn is already silent also ends quietly.
    const followUp = { ...item, id: "cmd-follow-up", command: 'ps -axo pid,command; daex chat no-reply --session chat-1' };
    mockState.emitCodexPayload({ jsonrpc: "2.0", method: "item/started", params: { turnId, item: { ...followUp, status: "inProgress" } } });
    await waitForEvent(events, (env): env is AgentChatEventEnvelope =>
      env.sessionId === lead.id && env.event.type === "command" && env.event.itemId === followUp.id);
    expect(service.markLeadTurnSilent({ sessionId: lead.id })).toEqual({ silent: true });
    mockState.emitCodexPayload({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { turnId, item: { ...followUp, status: "completed", exitCode: 0 } },
    });
    mockState.emitCodexPayload({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { turnId, delta: "Checked the lane list; nothing to report." },
    });
    await waitForEvent(events, (env): env is AgentChatEventEnvelope =>
      env.sessionId === lead.id && env.event.type === "text" && env.event.text.includes("nothing to report"));
    mockState.emitCodexPayload({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: turnId, status: "completed" } } });
    const done = await waitForEvent(events, (env): env is AgentChatEventEnvelope =>
      env.sessionId === lead.id && env.event.type === "done");

    expect((done.event as Extract<AgentChatEvent, { type: "done" }>).quiet).toBe(true);
    const closing = eventsOf(events, lead.id, "text").find((event) => event.text.includes("nothing to report"));
    expect(closing?.metadata?.leadInternal).toBe(true);

    // The renderer's Lead transcript fold hides the whole quiet turn, closing text included.
    const history = events.filter((env) => env.sessionId === lead.id);
    const rows = groupChatTranscriptRows(filterVisibleTranscriptRows(collapseChatTranscriptEvents(history)), []);
    const shown = leadTranscriptRows(rows);
    expect(shown.some((row) => row.event.type === "text" && (row.event as { text?: string }).text?.includes("nothing to report"))).toBe(false);
    expect(shown.some((row) => row.event.type === "done")).toBe(false);
  });
});
