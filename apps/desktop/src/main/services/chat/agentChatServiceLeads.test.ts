import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type AgentChatEventEnvelope,
  claudeSdkCreateSessionCompat,
  claudeSdkResumeSessionCompat,
  createService,
  detectAllAuth,
  installRealTranscriptParser,
  mockState,
  waitForEvent,
  writeTestTranscriptEnvelopes,
} from "./agentChatService.testHarness";
import { resolveAdeLayout } from "../../../shared/adeLayout";
import { APPLE_PLAN_CARD_METADATA_KEY, APPLE_PLAN_REPLACED } from "../../../shared/applePlan";
import { createDefaultLeadConfig, LEAD_AVATAR_CATALOG } from "../../../shared/lead";
import { AdeExpectedError } from "../../../shared/expectedError";
import { openFreshKvDb } from "../../../test/freshKvDb";
import { createSessionService } from "../sessions/sessionService";
import { HELPER_PROMPT_OPENINGS } from "../shared/helperPrompts";
import { parseAgentChatCreateFields } from "./chatLaunchArgs";
import { rememberExternalChat, setExternalParentRouter, type ExternalChildPendingInputEvent } from "./externalChats";
import { createLeadAvatarLifecycle } from "./leadAvatarLifecycle";
import { mirroredChildCardItemId } from "./scoutMirroredChildCards";
import { describe, expect, it, vi } from "vitest";
import type * as ParentWakeBatcher from "./parentWakeBatcher";

/** Children whose report reached the real wake batcher, in order. */
const reportedChildren = vi.hoisted(() => [] as string[]);
vi.mock("./parentWakeBatcher", async (importOriginal) => {
  const original = await importOriginal<typeof ParentWakeBatcher>();
  return {
    ...original,
    createParentWakeBatcher: (deps: Parameters<typeof original.createParentWakeBatcher>[0]) => {
      const batcher = original.createParentWakeBatcher(deps);
      return {
        ...batcher,
        wake: (...args: Parameters<typeof batcher.wake>) => {
          const delivered = batcher.wake(...args);
          reportedChildren.push(args[1]);
          return delivered;
        },
      };
    },
  };
});

describe("DAEX Leads runtime contracts", () => {
  /** One entry per provider turn, in the order turns start: its text, or its messages as they are written. */
  type Reply = string | { text: string; tasks: Array<{ task_id: string; task_type: string }> } | (() => AsyncGenerator<string>);
  function mockClaudeReplies(replies: Reply[]): ReturnType<typeof vi.fn> {
    let replyIdx = 0;
    let sessionIdx = 0;
    const send = vi.fn().mockResolvedValue(undefined);
    const makeHandle = (needsWarmup: boolean) => {
      const sid = `sdk-lead-${sessionIdx++}`;
      let streamCall = 0;
      const stream = vi.fn(() => (async function* () {
        streamCall += 1;
        if (needsWarmup && streamCall === 1) {
          yield { type: "system", subtype: "init", session_id: sid, slash_commands: [] };
          yield { type: "result", usage: { input_tokens: 1, output_tokens: 1 } };
          return;
        }
        const idx = replyIdx++;
        const turn = replies[idx] ?? "Done.";
        const reply = typeof turn === "object" ? turn.text : turn;
        if (typeof turn === "object") {
          yield { type: "system", subtype: "background_tasks_changed", tasks: turn.tasks };
        }
        let part = 0;
        for await (const text of typeof reply === "string" ? [reply] : reply()) {
          const id = `msg-${sid}-${idx}-${part++}`;
          yield { type: "stream_event", event: { type: "message_start", message: { id } } };
          yield { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } };
          yield { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } };
        }
        yield { type: "result", usage: { input_tokens: 10, output_tokens: 5 } };
      })());
      return {
        send, stream, close: vi.fn(), sessionId: sid,
        setPermissionMode: vi.fn().mockResolvedValue(undefined),
      } as any;
    };
    vi.mocked(claudeSdkCreateSessionCompat).mockImplementation(() => makeHandle(true));
    vi.mocked(claudeSdkResumeSessionCompat).mockImplementation(() => makeHandle(false));
    return send;
  }

  it("persists Lead metadata via setSessionLead and skips auto Workstream Group creation for Lead children", async () => {
    mockClaudeReplies(["Ready."]);
    const { service, sessionService } = createService();
    const lead = await service.createSession({ laneId: "lane-1", provider: "claude", model: "opus", title: "Cloud reliability lead" });
    const config = createDefaultLeadConfig({ seed: lead.id, color: "#38bdf8", material: "glass" });

    const updated = await service.setSessionLead({ sessionId: lead.id, lead: config });
    expect(updated?.lead?.avatar.color).toBe("#38bdf8");
    expect(updated?.lead?.avatar.material).toBe("glass");
    expect(updated?.lead?.quietBackgroundWakes).toBe(true);
    expect(updated?.lead?.childReportMode).toBe("on_milestone");
    expect(sessionService.get(lead.id)?.lead?.avatar.color).toBe("#38bdf8");

    // Spawning a cross-lane child under a Lead must not auto-mint a Workstream Group.
    const child = await service.createSession({
      laneId: "lane-2",
      provider: "claude",
      model: "sonnet",
      title: "Fix PR #3750",
      orchestrationParentSessionId: lead.id,
      spawnKind: "subagent",
    });
    expect(sessionService.get(lead.id)?.workGroup ?? null).toBeNull();
    expect(sessionService.get(child.id)?.workGroup ?? null).toBeNull();

    // A Lead that is in a group keeps its new children in it.
    const setWorkGroup = vi.fn();
    Object.assign(sessionService, { setWorkGroup });
    sessionService.get(lead.id)!.workGroup = { id: "group-1", name: "Reliability" };
    const grouped = await service.createSession({
      laneId: "lane-2", provider: "claude", model: "sonnet", orchestrationParentSessionId: lead.id, spawnKind: "subagent",
    });
    expect(setWorkGroup.mock.calls).toEqual([[grouped.id, expect.objectContaining({ id: "group-1" })]]);

    // Demoting clears lead metadata cleanly.
    const demoted = await service.setSessionLead({ sessionId: lead.id, lead: null });
    expect(demoted?.lead).toBeNull();
  });

  it("groups a cross-lane child with its parent, unless the caller asks for no group or the parent is a personal chat", async () => {
    const { service, sessionService } = createService();
    const groups = new Map<string, unknown>();
    Object.assign(sessionService, {
      setWorkGroup: (id: string, group: unknown) => {
        groups.set(id, group);
        sessionService.get(id)!.workGroup = group as never;
      },
    });
    const claude = { provider: "claude" as const, model: "sonnet" };
    const parent = await service.createSession({ laneId: "lane-1", ...claude, title: "Billing" });
    const child = (workGroup?: unknown) => service.createSession({
      laneId: "lane-2", ...claude, orchestrationParentSessionId: parent.id, spawnKind: "peer",
      ...(workGroup === undefined ? {} : { workGroup: workGroup as never }),
    });

    // `null` leaves the child ungrouped and makes no group on the parent.
    await child(null);
    await expect(child("invalid")).rejects.toThrow(/Invalid workGroup/);
    expect(groups.size).toBe(0);

    const inherits = await child();
    expect(groups.get(parent.id)).toMatchObject({ name: "Billing" });
    expect(groups.get(inherits.id)).toEqual(groups.get(parent.id));

    // Also when the parent has a group already.
    const alone = await child(null);
    expect(groups.has(alone.id)).toBe(false);

    const personal = await service.createSession({ laneId: "lane-1", ...claude, surface: "personal" });
    expect(service.planWorkGroupForRemoteChild(personal.id)).toBeNull();
    expect(service.planWorkGroupForRemoteChild(parent.id)).toMatchObject({ createdForParent: false });
  });

  it("auto-quiets intermediate child turns for on_milestone Leads, wakes on --alert-parent and PR checks_passed (Claude + Codex), and preserves quiet-report, takeover, and external outbox", async () => {
    const events: AgentChatEventEnvelope[] = [];
    const activePrWatches = new Map<string, { count: number; githubPrNumber: number; startedAt: string; fingerprint: string }>();
    const holdAlert = deferred(), alertStarted = deferred(), holdQuiet = deferred(), quietStarted = deferred();
    const routedExternal: Array<{ parentSessionId: string; routeQuietly?: boolean; quietProgress?: boolean }> = [];
    mockClaudeReplies([
      "Reviewed bot comment; still waiting on CI.",
      async function* () { alertStarted.resolve(); await holdAlert.promise; yield "Shared auth failed on CI."; },
      "Lead acknowledged alert.",
      "PR #3750 checks passed and is ready to merge.",
      "Lead received ready-to-merge report.",
      "Ignored follow-up bot countdown notice.",
      async function* () { quietStarted.resolve(); await holdQuiet.promise; yield "Still waiting on human sign-off."; },
      "Taken-over peer PR #3750 checks passed.",
      "External lane PR #4102 checks passed.",
      "External lane saw follow-up comment.", "Lead received Codex ready-to-merge report.",
    ]);
    const { service } = createService({ onEvent: (env: AgentChatEventEnvelope) => events.push(env), listActivePrWatches: () => activePrWatches as any });
    const lead = await service.createSession({ laneId: "lane-1", provider: "claude", model: "opus", title: "Release lead" });
    await service.setSessionLead({ sessionId: lead.id, lead: createDefaultLeadConfig({ seed: lead.id, childReportMode: "on_milestone" }) });
    const spawnWatched = async (provider: "claude" | "codex", parentId: string, num: number) => {
      const s = await service.createSession({ laneId: "lane-2", provider, model: provider === "codex" ? "gpt-5.4" : "sonnet", title: `PR #${num}`, orchestrationParentSessionId: parentId, spawnKind: "subagent" });
      activePrWatches.set(s.id, { count: 1, githubPrNumber: num, startedAt: "2026-12-27T02:00:00.000Z", fingerprint: `pr-${num}-v1` }); return s;
    };
    const wakePr = (sessionId: string, num: number, mode: "watch" | "ship", checksPassed?: true) => service.messageSession({
      sessionId, kind: "wake", text: `Update on PR #${num}: ${checksPassed ? "All required checks passed." : "1 new comment."}`,
      metadata: { prWatchWake: { watchId: `w-${num}`, prId: `pr-${num}`, githubPrNumber: num, mode, ...(checksPassed ? { checksPassed: true as const } : {}), changeKinds: [checksPassed ? "checks_passed" as const : "remarks" as const], card: { cardId: `card-${num}`, variant: "pr_watch_wake" as const, state: "terminal" as const, title: `PR #${num}`, fallbackText: `PR #${num}` } } },
    });
    const waitDone = (id: string, n: number) => vi.waitFor(() => expect(eventsOf(events, id, "done")).toHaveLength(n), { timeout: 5_000 });
    const waitQuiet = (n: number) => vi.waitFor(() => expect(events.filter((e) => e.sessionId === lead.id && e.event.type === "system_notice" && (e.event as any).detail?.spawnCompletion?.quietProgress === true)).toHaveLength(n));
    const wakesFrom = (id: string) => eventsOf(events, lead.id, "user_message").filter((e) => e.metadata?.spawnCompletion?.childSessionId === id);

    // 1. Ordinary comment-only PR watch wake stays quiet under on_milestone.
    const child = await spawnWatched("claude", lead.id, 3750);
    await wakePr(child.id, 3750, "watch");
    await waitDone(child.id, 1); await waitQuiet(1); expect(eventsOf(events, lead.id, "done")).toHaveLength(0);

    // 2. --alert-parent overrides milestone quiet mode and wakes Lead immediately.
    const child2 = await spawnWatched("claude", lead.id, 3751);
    await service.sendMessage({ sessionId: child2.id, text: "Run CI" });
    await alertStarted.promise; expect(service.requestAlertParent(child2.id, "Shared auth broken")).toEqual({ armed: true }); holdAlert.resolve();
    await waitDone(lead.id, 1);
    expect(wakesFrom(child2.id)[0]?.metadata?.spawnCompletion?.summary).toContain("Shared auth broken");

    // 3-4. checks_passed wakes Lead ONCE while watch stays armed; follow-up comment stays quiet.
    await wakePr(child.id, 3750, "watch", true);
    await waitDone(child.id, 2); await waitDone(lead.id, 2);
    expect(wakesFrom(child.id)).toHaveLength(1);
    expect(wakesFrom(child.id)[0].metadata.spawnCompletion.summary).toContain("ready to merge"); expect(wakesFrom(child.id)[0].metadata.spawnCompletion.quietProgress).toBeUndefined();
    await wakePr(child.id, 3750, "watch");
    await waitDone(child.id, 3); await waitQuiet(2); expect(eventsOf(events, lead.id, "done")).toHaveLength(2);

    // 5-6. Explicit --quiet-report suppresses checks_passed; takeover (peer) never wakes Lead.
    await wakePr(child.id, 3750, "ship", true);
    await quietStarted.promise; expect(service.requestQuietReport(child.id, true)).toEqual({ armed: true }); holdQuiet.resolve();
    await waitDone(child.id, 4); await waitQuiet(3); expect(eventsOf(events, lead.id, "done")).toHaveLength(2);
    service.setSpawnKind({ sessionId: child.id, spawnKind: "peer" });
    await wakePr(child.id, 3750, "watch", true);
    await waitDone(child.id, 5); expect(eventsOf(events, lead.id, "done")).toHaveLength(2); expect(wakesFrom(child.id)).toHaveLength(1);

    // 7. Cross-machine / external on_milestone Lead via outbox router wakes on checks_passed and stays quiet on comment-only.
    const externalLeadId = "remote-lead-4102";
    rememberExternalChat(externalLeadId, { machineKey: "remote-mac", machineName: "Studio Mac", permissionLevel: "auto", childReportMode: "on_milestone" });
    setExternalParentRouter({ route: (wake) => { routedExternal.push({ parentSessionId: wake.parentSessionId, routeQuietly: wake.routeQuietly, quietProgress: wake.spawnCompletion.quietProgress }); return true; } });
    try {
      const extChild = await spawnWatched("claude", externalLeadId, 4102);
      await wakePr(extChild.id, 4102, "watch", true);
      await vi.waitFor(() => expect(routedExternal).toHaveLength(1));
      expect(routedExternal[0]).toEqual({ parentSessionId: externalLeadId, routeQuietly: undefined, quietProgress: undefined });
      await wakePr(extChild.id, 4102, "watch");
      await vi.waitFor(() => expect(routedExternal).toHaveLength(2));
      expect(routedExternal[1]).toEqual({ parentSessionId: externalLeadId, routeQuietly: true, quietProgress: true });
    } finally { setExternalParentRouter(null); }

    // 8. Real in-process Codex child (optimistic start + late turn-1 receipt during turn-2 optimistic start) wakes once on checks_passed, not on follow-up comment.
    const codexChild = await spawnWatched("codex", lead.id, 4103);
    const waitCodexStart = (turnId: string) => waitForEvent(events, (e): e is AgentChatEventEnvelope => e.sessionId === codexChild.id && e.event.type === "status" && e.event.turnStatus === "started" && e.event.turnId === turnId);
    const finishCodex = (turnId: string, text: string) => {
      mockState.emitCodexPayload({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { turnId, delta: text } });
      mockState.emitCodexPayload({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: turnId, status: "completed" } } });
    };
    try {
      await wakePr(codexChild.id, 4103, "watch"); await waitCodexStart("turn-1");
      mockState.delayedCodexMethods.add("turn/steer");
      const lateSteer = service.steer({ sessionId: codexChild.id, text: "Late note on turn-1" });
      await vi.waitFor(() => expect(mockState.pendingCodexResponses).toHaveLength(1));
      finishCodex("turn-1", "Reviewed Codex comment."); await waitDone(codexChild.id, 1); await waitQuiet(4);
      mockState.delayedCodexMethods.add("turn/start");
      const turn2Wake = wakePr(codexChild.id, 4103, "watch", true);
      await vi.waitFor(() => expect(mockState.pendingCodexResponses).toHaveLength(2));
      mockState.pendingCodexResponses.shift()!(); await lateSteer;
      mockState.emitCodexPayload({ jsonrpc: "2.0", method: "item/completed", params: { turnId: "turn-1", item: { id: "u-late-1", type: "userMessage", content: [{ type: "text", text: "Late note on turn-1" }] } } });
      await vi.waitFor(() => expect(eventsOf(events, codexChild.id, "user_message").some((e) => e.turnId === "turn-1" && e.deliveryState === "processed")).toBe(true));
      mockState.pendingCodexResponses.shift()!(); await turn2Wake; await waitCodexStart("turn-2");
      const codexEvs = events.filter((e) => e.sessionId === codexChild.id).map((e) => e.event);
      const optIdx = codexEvs.findIndex((e) => e.type === "user_message" && e.metadata?.prWatchWake?.checksPassed === true && !e.turnId);
      const lateIdx = codexEvs.findIndex((e) => e.type === "user_message" && e.turnId === "turn-1" && e.deliveryState === "processed");
      const start2Idx = codexEvs.findIndex((e) => e.type === "status" && e.turnStatus === "started" && e.turnId === "turn-2");
      expect(optIdx).toBeGreaterThan(-1); expect(lateIdx).toBeGreaterThan(optIdx); expect(start2Idx).toBeGreaterThan(lateIdx);
      finishCodex("turn-2", "Codex PR #4103 checks passed; ready to merge.");
      await waitDone(codexChild.id, 2); await waitDone(lead.id, 3);
      expect(wakesFrom(codexChild.id)).toHaveLength(1);
      expect(wakesFrom(codexChild.id)[0].metadata.spawnCompletion.summary).toContain("ready to merge"); expect(wakesFrom(codexChild.id)[0].metadata.spawnCompletion.quietProgress).toBeUndefined();
      mockState.delayedCodexMethods.clear();
      await wakePr(codexChild.id, 4103, "watch"); await waitCodexStart("turn-3");
      finishCodex("turn-3", "Follow-up bot comment ignored.");
      await waitDone(codexChild.id, 3); await waitQuiet(5); expect(eventsOf(events, lead.id, "done")).toHaveLength(3); expect(wakesFrom(codexChild.id)).toHaveLength(1);
    } finally { mockState.delayedCodexMethods.clear(); }
  });

  function deferred() { let resolve!: () => void; return { promise: new Promise<void>((done) => { resolve = done; }), resolve }; }

  async function createLead(service: ReturnType<typeof createService>["service"]): Promise<string> {
    const lead = createDefaultLeadConfig({ seed: "cloud-lead" });
    return (await service.createSession({ laneId: "lane-1", provider: "claude", model: "opus", title: "Cloud lead", lead })).id;
  }

  async function createChild(service: ReturnType<typeof createService>["service"], leadId: string, title: string): Promise<string> {
    const child = await service.createSession({
      laneId: "lane-2", provider: "claude", model: "sonnet", title, orchestrationParentSessionId: leadId, spawnKind: "subagent",
    });
    return child.id;
  }

  const eventsOf = (events: AgentChatEventEnvelope[], sessionId: string, type: string): any[] =>
    events.filter((e) => e.sessionId === sessionId && e.event.type === type).map((e) => e.event);

  /** Sends each text once the turn before it has ended. */
  async function talkThrough(service: ReturnType<typeof createService>["service"], events: AgentChatEventEnvelope[], sessionId: string, texts: string[]) {
    for (const text of texts) {
      const before = eventsOf(events, sessionId, "done").length;
      await service.sendMessage({ sessionId, text });
      await vi.waitFor(() => expect(eventsOf(events, sessionId, "done")).toHaveLength(before + 1));
    }
  }

  function createColdSession(
    sessionService: ReturnType<typeof createService>["sessionService"],
    id: string,
    asLead = true,
  ): void {
    sessionService.create({
      sessionId: id,
      laneId: "lane-1",
      ptyId: null,
      tracked: true,
      title: `Cold ${id}`,
      startedAt: "2026-12-24T00:00:00.000Z",
      transcriptPath: "",
      toolType: "claude-chat",
    });
    sessionService.get(id)!.status = "completed";
    if (asLead) sessionService.setLead(id, createDefaultLeadConfig({ seed: id }));
  }

  it("never cuts a Lead's running reply with child reports, and delivers them as one visible wake after it", async () => {
    const events: AgentChatEventEnvelope[] = [];
    const halfWritten = deferred();
    const finishReply = deferred();
    const finalAnswer = "Both fixes are in. The pump retry landed and the restore test passes.";
    const send = mockClaudeReplies([
      async function* () {
        yield "- First half of the bullet";
        halfWritten.resolve();
        await finishReply.promise;
        yield " and its second half.";
      },
      "Pump fixed.",
      "Restore fixed.",
      finalAnswer,
    ]);
    const { service, sessionService } = createService({ onEvent: (env: AgentChatEventEnvelope) => events.push(env) });
    const leadId = await createLead(service);
    const liveNotified: string[] = [];
    sessionService.notifyChanged = (id: string) => { liveNotified.push(id); };
    const childA = await createChild(service, leadId, "Pump");
    const childB = await createChild(service, leadId, "Restore");

    await service.sendMessage({ sessionId: leadId, text: "Fix the pump and the restore." });
    await halfWritten.promise;
    for (const child of [childA, childB]) {
      await service.sendMessage({ sessionId: child, text: "Go" });
      await waitForEvent(events, (e): e is AgentChatEventEnvelope => e.sessionId === child && e.event.type === "done");
    }
    // Both reports are in while the Lead is still writing.
    await vi.waitFor(() => expect(reportedChildren).toEqual(expect.arrayContaining([childA, childB])), { timeout: 5_000 });
    const relays = () => eventsOf(events, leadId, "user_message").filter((event) => event.metadata?.spawnCompletion);
    expect(relays()).toEqual([]);
    // A report from another machine is held too. Its sender is answered now
    // ("not yet"), and keeps its copy until the Lead has the report.
    const remoteReport = {
      parentSessionId: leadId,
      childSessionId: "cloud-child",
      childTitle: "Cloud",
      childProvider: "claude",
      spawnKind: "subagent" as const,
      resultStatus: "completed" as const,
      summary: "Cloud part done.",
      spawnCompletion: { childSessionId: "cloud-child", childTitle: "Cloud", spawnKind: "subagent" as const, status: "completed" as const, childTurnId: "turn-1" },
      wakeText: "Cloud part done.",
    };
    await expect(service.deliverExternalChildCompletion(remoteReport)).resolves.toBe("pending");
    await expect(service.deliverExternalChildCompletion(remoteReport)).resolves.toBe("pending");
    expect(relays()).toEqual([]);

    finishReply.resolve();
    await vi.waitFor(() => expect(eventsOf(events, leadId, "done")).toHaveLength(2), { timeout: 5_000 });

    const [firstDone, wakeDone] = eventsOf(events, leadId, "done");
    expect(relays()).toHaveLength(1);
    expect(relays()[0].metadata.leadRelay).toBe(true);
    expect(relays()[0].text).toContain("Pump fixed.");
    expect(relays()[0].text).toContain("Restore fixed.");
    expect(relays()[0].text.split("Cloud part done.")).toHaveLength(2);
    await expect(service.deliverExternalChildCompletion(remoteReport)).resolves.toBe("delivered");
    expect(relays()).toHaveLength(1);
    const leadOrder = events.filter((e) => e.sessionId === leadId).map((e) => e.event as any);
    const reply = leadOrder.filter((event) => event.type === "text" && event.turnId === firstDone.turnId);
    expect(reply.map((event) => event.text).join("")).toBe("- First half of the bullet and its second half.");
    expect(leadOrder.findIndex((event) => event.metadata?.spawnCompletion)).toBeGreaterThan(leadOrder.indexOf(firstDone));

    // The answer needs no command to reach the person.
    const answer = eventsOf(events, leadId, "text").filter((event) => event.turnId === wakeDone.turnId);
    expect(answer.map((event) => event.text).join("")).toBe(finalAnswer);
    expect(answer.every((event) => event.metadata?.leadInternal !== true)).toBe(true);
    expect(wakeDone.quiet).not.toBe(true);

    // Its job is told once; a wake adds only what is true now.
    const prompts = send.mock.calls.map(([message]) => JSON.stringify(message));
    expect(prompts.filter((prompt) => prompt.includes("You are a DAEX Lead"))).toHaveLength(1);
    expect(prompts.filter((prompt) => prompt.includes("None of your crew is running now"))).toHaveLength(1);
  });

  it("hides a background wake the Lead ends with no-reply, and refuses that on the user's own turn", async () => {
    const events: AgentChatEventEnvelope[] = [];
    let leadId = "";
    const outcomes: Array<{ silent: boolean; note?: string }> = [];
    const { service } = createService({ onEvent: (env: AgentChatEventEnvelope) => events.push(env) });
    const endSilently = () => outcomes.push(service.markLeadTurnSilent({ sessionId: leadId }));
    mockClaudeReplies([
      async function* () { yield "Working on it."; endSilently(); },
      "Step one is through.",
      async function* () { yield "Queued step two."; service.postLeadUserUpdate({ sessionId: leadId, text: "Step one shipped." }); endSilently(); yield "Noted."; },
      { text: "Everything passes.", tasks: [{ task_id: "watch", task_type: "monitor" }] },
      async function* () { yield `The mission is done. ${"Every check passes on the final build. ".repeat(6)}`; endSilently(); },
    ]);
    leadId = await createLead(service);

    await service.sendMessage({ sessionId: leadId, text: "How is it going?" });
    await vi.waitFor(() => expect(eventsOf(events, leadId, "done")).toHaveLength(1));
    expect(outcomes[0].silent).toBe(false);
    expect(outcomes[0].note).toContain("the user wrote in this turn");
    expect(eventsOf(events, leadId, "done")[0].quiet).not.toBe(true);
    expect(eventsOf(events, leadId, "text").some((event) => event.metadata?.leadInternal)).toBe(false);

    const child = await createChild(service, leadId, "Steps");
    await service.sendMessage({ sessionId: child, text: "Step one" });
    await vi.waitFor(() => expect(eventsOf(events, leadId, "done")).toHaveLength(2), { timeout: 5_000 });
    expect(outcomes[1]).toEqual({ silent: true });
    const quietDone = eventsOf(events, leadId, "done")[1];
    // An update shows and is news; it does not bring back the routine text around it.
    expect(quietDone).toMatchObject({ quiet: true, leadUpdated: true });
    const wakeTexts = eventsOf(events, leadId, "text").filter((event) => event.turnId === quietDone.turnId);
    expect(wakeTexts.find((event) => event.text.includes("Noted."))?.metadata?.leadInternal).toBe(true);
    // History merges the live ring with the file by payload: nothing may show twice.
    const history = (await service.getChatEventHistory(leadId)).events.map((entry) => entry.event as any);
    expect(history.filter((event) => event.type === "text" && event.turnId === quietDone.turnId)).toHaveLength(wakeTexts.length);

    // Only a passive monitor remains. A stray no-reply must leave the final answer visible.
    await service.sendMessage({ sessionId: child, text: "Step two" });
    await vi.waitFor(() => expect(eventsOf(events, leadId, "done")).toHaveLength(3), { timeout: 5_000 });
    expect(outcomes[2].silent).toBe(false);
    expect(eventsOf(events, leadId, "done")[2].quiet).not.toBe(true);
  });

  it("upgrades a Lead's avatar once from the conversation, and never over a look the person chose", async () => {
    vi.mocked(detectAllAuth).mockResolvedValue([{ type: "cli-subscription", cli: "claude", path: "/usr/local/bin/claude", authenticated: true, verified: true }] as any);
    const drawn = { ...LEAD_AVATAR_CATALOG[0].spec, id: "drawn-for-you", name: "Drawn" };
    const events: AgentChatEventEnvelope[] = [];
    mockClaudeReplies([]);
    const { service, sessionService, aiIntegrationService } = createService({ onEvent: (env: AgentChatEventEnvelope) => events.push(env) });
    const avatarRequests: string[] = [];
    let answer = deferred();
    aiIntegrationService.summarizeTerminal.mockImplementation((async (request: { prompt: string }) => {
      const base = { structuredOutput: null, provider: "claude", model: "anthropic/claude-haiku-4-5", sessionId: null, inputTokens: null, outputTokens: null, durationMs: 1 };
      if (!request.prompt.startsWith(HELPER_PROMPT_OPENINGS.leadAvatar)) return { ...base, text: "" };
      avatarRequests.push(request.prompt);
      await answer.promise;
      return { ...base, text: JSON.stringify({ ...drawn, color: "#22d3a6" }) };
    }) as any);
    const talk = (sessionId: string, texts: string[]) => talkThrough(service, events, sessionId, texts);
    const avatarOf = (sessionId: string) => sessionService.get(sessionId)!.lead!.avatar;
    const messages = ["Make cloud restores survive a reboot.", "Also cover the snapshot pump retries."];

    const leadId = await createLead(service);
    answer.resolve();
    await talk(leadId, messages.slice(0, 1));
    expect(avatarRequests).toHaveLength(0);
    await talk(leadId, messages.slice(1));
    await vi.waitFor(() => expect(avatarOf(leadId).definition?.id).toBe("drawn-for-you"));
    // No color was locked, so the model's own is used.
    expect(avatarOf(leadId).color).toBe("#22d3a6");
    expect(avatarOf(leadId).autoUpgradedAt).toBeTruthy();
    expect(avatarRequests[0]).toContain("snapshot pump");
    await talk(leadId, ["And write the runbook for it."]);
    expect(avatarRequests).toHaveLength(1);

    // Recolored while the model was still drawing: the new shape, in the person's color.
    answer = deferred();
    const pickedId = await createLead(service);
    await talk(pickedId, messages);
    await vi.waitFor(() => expect(avatarRequests).toHaveLength(2));
    const current = sessionService.get(pickedId)!.lead!;
    await service.setSessionLead({ sessionId: pickedId, lead: { ...current, avatar: { ...current.avatar, color: "#ff5470" } } });
    answer.resolve();
    await vi.waitFor(() => expect(avatarOf(pickedId).generating).toBeFalsy());
    expect(avatarOf(pickedId)).toMatchObject({ color: "#ff5470", manuallyCustomized: true });
    expect(avatarOf(pickedId).definition?.id).toBe("drawn-for-you");
    await talk(pickedId, ["One more thing about the restores."]);
    expect(avatarRequests).toHaveLength(2);

    // Another shape picked, or the chat demoted, while the model drew: the drawing is dropped.
    const drawDuring = async (change: () => Promise<unknown>) => {
      answer = deferred();
      const drawing = service.generateLeadAvatar({ sessionId: pickedId, prompt: "a cloud" });
      const requested = avatarRequests.length;
      await vi.waitFor(() => expect(avatarRequests.length).toBeGreaterThan(requested));
      await change();
      answer.resolve();
      await drawing;
    };
    const chosen = LEAD_AVATAR_CATALOG[1].spec;
    await drawDuring(async () => {
      const lead = sessionService.get(pickedId)!.lead!;
      await service.setSessionLead({ sessionId: pickedId, lead: { ...lead, avatar: { ...lead.avatar, definition: chosen } } });
      // Picking a manual shape cancels the in-flight draw immediately (no `generating: true` stamped over it).
      expect(avatarOf(pickedId).definition?.id).toBe(chosen.id);
      expect(avatarOf(pickedId).generating).toBeFalsy();
    });
    expect(avatarOf(pickedId).definition?.id).toBe(chosen.id);
    expect(avatarOf(pickedId).generating).toBeFalsy();
    await drawDuring(() => service.setSessionLead({ sessionId: pickedId, lead: null }));
    expect(sessionService.get(pickedId)!.lead).toBeNull();
    await service.generateLeadAvatar({ sessionId: pickedId, prompt: "a cloud" });
    expect(sessionService.get(pickedId)!.lead).toBeNull();
  });

  it("tries a failed automatic avatar once more on a later turn, then stops", async () => {
    vi.mocked(detectAllAuth).mockResolvedValue([{ type: "cli-subscription", cli: "claude", path: "/usr/local/bin/claude", authenticated: true, verified: true }] as any);
    const events: AgentChatEventEnvelope[] = [];
    mockClaudeReplies([]);
    const { service, sessionService, aiIntegrationService, logger } = createService({ onEvent: (env: AgentChatEventEnvelope) => events.push(env) });
    let avatarRequests = 0;
    aiIntegrationService.summarizeTerminal.mockImplementation((async (request: { prompt: string }) => {
      if (request.prompt.startsWith(HELPER_PROMPT_OPENINGS.leadAvatar)) avatarRequests += 1;
      return { structuredOutput: null, provider: "claude", model: "anthropic/claude-haiku-4-5", sessionId: null, inputTokens: null, outputTokens: null, durationMs: 1, text: "Sorry, no drawing." };
    }) as any);
    const fallbacks = () => vi.mocked(logger.warn).mock.calls
      .filter(([event]) => event === "agent_chat.lead_avatar_fallback")
      .map(([, fields]) => fields as unknown as Record<string, unknown>);
    const leadId = await createLead(service);
    const talk = (...texts: string[]) => talkThrough(service, events, leadId, texts);
    await talk("Make cloud restores survive a reboot.", "Also cover the snapshot pump retries.");
    await vi.waitFor(() => expect(fallbacks()).toHaveLength(1));
    await vi.waitFor(() => expect(sessionService.get(leadId)!.lead!.avatar.generating).toBeFalsy());
    await talk("And write the runbook for it.");
    await vi.waitFor(() => expect(fallbacks()).toHaveLength(2));
    await vi.waitFor(() => expect(sessionService.get(leadId)!.lead!.avatar.generating).toBeFalsy());
    await talk("Then open the pull request.", "Then tell me when it lands.");
    expect(avatarRequests).toBe(2);
    expect(fallbacks()).toMatchObject([{ attempt: 1, reason: "invalid_spec" }, { attempt: 2, reason: "invalid_spec" }]);
    expect(sessionService.get(leadId)!.lead!.avatar.autoUpgradedAt).toBeFalsy();
  });

  it("drops a Lead's old status line when the person opens a new turn, then writes a new one unless a newer message came or the agent cleared it", async () => {
    const events: AgentChatEventEnvelope[] = [];
    const lateLine = async function* () { written.resolve(); await new Promise(setImmediate); seen.push(sessionService.get(leadId)?.statusNote); sessionService.setStatusNote(leadId, "Old ask"); await service.steer({ sessionId: leadId, text: "And the CLI." }); yield "Done."; };
    mockClaudeReplies(["Done.", "Done.", "Done.", lateLine, "Done.", async function* () { sessionService.setStatusNote(leadId, null); yield "Cleared."; }]);
    const { service, sessionService, aiIntegrationService } = createService({ onEvent: (env: AgentChatEventEnvelope) => { events.push(env); if (env.event.type === "user_message" && env.event.deliveryState === "delivered") queueMicrotask(() => seen.push(sessionService.get(leadId)?.statusNote)); } });
    const leadId = await createLead(service);
    const child = await createChild(service, leadId, "Map");
    sessionService.setStatusNote(leadId, "architecture map done");
    await service.sendMessage({ sessionId: child, text: "Go" });
    await vi.waitFor(() => expect(eventsOf(events, leadId, "done")).toHaveLength(1), { timeout: 5_000 });
    expect(sessionService.get(leadId)?.statusNote).toBe("architecture map done");
    vi.mocked(detectAllAuth).mockResolvedValue([{ type: "cli-subscription", cli: "claude", path: "/usr/local/bin/claude", authenticated: true, verified: true }] as any);
    const [written, seen] = [deferred(), [] as unknown[]];
    const text = JSON.stringify({ chatTitle: "Audit", laneName: "Audit", statusLine: "Auditing the mobile app" });
    aiIntegrationService.summarizeTerminal.mockImplementation((() => written.promise.then(() => ({ text }))) as any);
    await talkThrough(service, events, leadId, ["Now do the same for the mobile app."]);
    await service.sendMessage({ sessionId: leadId, text: "And the web client." }).then(() => vi.waitFor(() => expect(seen).toEqual([null, null]))); // Neither the late line nor the one a steered message outdates.
    await vi.waitFor(() => expect(sessionService.get(leadId)?.statusNote).toBe("Auditing the mobile app"));
    await talkThrough(service, events, leadId, ["Drop your status line."]);
    const untitled = await service.createSession({ laneId: "lane-1", provider: "claude", model: "opus", lead: createDefaultLeadConfig({ seed: "new" }) });
    await service.sendMessage({ sessionId: untitled.id, text: "Audit the mobile app." });
    await vi.waitFor(() => expect(sessionService.get(untitled.id)?.statusNote).toBe("Auditing the mobile app"));
    expect(sessionService.get(leadId)?.statusNote).toBeNull(); // A rewrite would have landed before the later chat's line.
  });

  it("clears generating flag and falls back cleanly when generateLeadAvatar runs without an online helper", async () => {
    const { service, sessionService } = createService();
    const lead = await service.createSession({ laneId: "lane-1", provider: "claude", model: "opus", title: "Storage lead" });
    await service.setSessionLead({
      sessionId: lead.id,
      lead: createDefaultLeadConfig({ seed: lead.id }),
    });

    const result = await service.generateLeadAvatar({
      sessionId: lead.id,
      prompt: "stormy cloud",
      color: "#8b5cf6",
      material: "fluffy",
    });
    expect(result?.lead?.avatar.generating).toBeFalsy();
    expect(result?.lead?.avatar.color).toBe("#8b5cf6");
    expect(result?.lead?.avatar.material).toBe("fluffy");
    expect(result?.lead?.avatar.definition?.version).toBe(1);
    expect(sessionService.get(lead.id)?.lead?.avatar.generating).toBeFalsy();
  });

  it("starts an agent's Lead without a drawn avatar owed, on createSession and startLaunch parsing", async () => {
    mockClaudeReplies([]);
    const { service, sessionService } = createService();
    const config = createDefaultLeadConfig({ seed: "agent-attempt", generating: true });
    const plain = { avatar: { autoUpgradedAt: expect.any(String) } };

    const created = await service.createSession({
      laneId: "lane-1",
      provider: "claude",
      model: "sonnet",
      lead: config, runtimeActor: { kind: "agent", chatSessionId: "caller-chat" },
    });
    expect(sessionService.get(created.id)?.lead).toMatchObject(plain);
    expect(sessionService.get(created.id)?.lead?.avatar.generating).toBeUndefined();

    const ctoCreated = await service.createSession({
      laneId: "lane-1",
      provider: "claude",
      model: "sonnet",
      lead: config, runtimeActor: { kind: "cto" },
    });
    expect(sessionService.get(ctoCreated.id)?.lead).toMatchObject(plain);

    const parsedAgentLaunch = parseAgentChatCreateFields({
      provider: "claude",
      model: "sonnet",
      lead: config,
      runtimeActor: { kind: "agent", chatSessionId: "caller-chat" },
    });
    expect(parsedAgentLaunch.lead).toMatchObject(plain);

    const parsedCtoLaunch = parseAgentChatCreateFields({
      provider: "claude",
      model: "sonnet",
      lead: config,
      runtimeActor: { kind: "cto" },
    });
    expect(parsedCtoLaunch.lead).toMatchObject(plain);

    const parsedUserLaunch = parseAgentChatCreateFields({
      provider: "claude",
      model: "sonnet",
      lead: config,
    });
    expect(parsedUserLaunch.lead?.v).toBe(1);
  });

  it("rejects missing, archived, non-chat, personal, and CTO/Scout rows in setSessionLead without touching CTO cards", async () => {
    const events: AgentChatEventEnvelope[] = [];
    vi.mocked(claudeSdkCreateSessionCompat).mockImplementation(() => ({
      send: vi.fn().mockResolvedValue(undefined),
      stream: vi.fn(async function* () { return; }),
      close: vi.fn(),
      sessionId: "sdk-guard-test",
      setPermissionMode: vi.fn().mockResolvedValue(undefined),
    }) as any);
    const { service, sessionService } = createService({
      onEvent: (env: AgentChatEventEnvelope) => events.push(env),
    });
    const config = createDefaultLeadConfig({ seed: "guard-lead" });

    await expect(service.setSessionLead({ sessionId: "does-not-exist", lead: config })).rejects.toBeInstanceOf(AdeExpectedError);

    const archived = await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet" });
    sessionService.archiveSession(archived.id);
    await expect(service.setSessionLead({ sessionId: archived.id, lead: config })).rejects.toBeInstanceOf(AdeExpectedError);

    sessionService.create({
      sessionId: "shell-row",
      laneId: "lane-1",
      ptyId: null,
      tracked: false,
      title: "Shell",
      startedAt: "2026-12-24T00:00:00.000Z",
      transcriptPath: "/tmp/shell-row.log",
      toolType: "shell",
    });
    await expect(service.setSessionLead({ sessionId: "shell-row", lead: config })).rejects.toBeInstanceOf(AdeExpectedError);

    const personal = await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet", surface: "personal" });
    await expect(service.setSessionLead({ sessionId: personal.id, lead: config })).rejects.toBeInstanceOf(AdeExpectedError);

    const cto = await service.createSession({ laneId: "lane-1", provider: "claude", model: "opus", identityKey: "cto" });
    const callsBeforeChild = vi.mocked(claudeSdkCreateSessionCompat).mock.calls.length;
    const ctoChild = await service.createSession({
      laneId: "lane-2",
      provider: "claude",
      model: "sonnet",
      orchestrationParentSessionId: cto.id,
      spawnKind: "subagent",
    });
    await vi.waitFor(() => expect(vi.mocked(claudeSdkCreateSessionCompat).mock.calls.length).toBeGreaterThan(callsBeforeChild));
    const childOpts = vi.mocked(claudeSdkCreateSessionCompat).mock.calls.at(-1)?.[0] as {
      canUseTool?: (tool: string, input: Record<string, unknown>, opts: Record<string, unknown>) => Promise<unknown>;
    };
    const pendingAsk = childOpts.canUseTool!("AskUserQuestion", {
      questions: [{ question: "Proceed?", header: "Confirm", options: [{ label: "Yes" }, { label: "No" }], multiSelect: false }],
    }, { signal: new AbortController().signal, toolUseID: "cto-card-1" });
    await vi.waitFor(() => expect(
      events.some((e) => e.sessionId === ctoChild.id && e.event.type === "approval_request"),
    ).toBe(true));
    const ctoChildItemId = (events.find((e) => e.sessionId === ctoChild.id && e.event.type === "approval_request")!.event as { itemId: string }).itemId;
    const ctoMirroredId = mirroredChildCardItemId(ctoChild.id, ctoChildItemId);
    await vi.waitFor(() => expect(
      events.some((e) => e.sessionId === cto.id && e.event.type === "approval_request" && e.event.itemId === ctoMirroredId),
    ).toBe(true));

    // Demoting or promoting a CTO thread must reject AND must never cancel its mirrored cards.
    await expect(service.setSessionLead({ sessionId: cto.id, lead: null })).rejects.toBeInstanceOf(AdeExpectedError);
    await expect(service.setSessionLead({ sessionId: cto.id, lead: config })).rejects.toBeInstanceOf(AdeExpectedError);
    expect(events.some((e) => e.sessionId === cto.id && e.event.type === "pending_input_resolved")).toBe(false);
    expect(service.listPendingInputs({ sessionId: cto.id }).requests.map((r) => r.itemId))
      .toContain(ctoMirroredId);

    await service.respondToInput({ sessionId: ctoChild.id, itemId: ctoChildItemId, decision: "cancel" });
    await pendingAsk;
  });

  it("transfers mirrored child cards on setParent and cancels them on detach", async () => {
    const events: AgentChatEventEnvelope[] = [];
    vi.mocked(claudeSdkCreateSessionCompat).mockImplementation(() => ({
      send: vi.fn().mockResolvedValue(undefined),
      stream: vi.fn(async function* () { return; }),
      close: vi.fn(),
      sessionId: "sdk-mirror-lifecycle",
      setPermissionMode: vi.fn().mockResolvedValue(undefined),
    }) as any);
    const { service } = createService({ onEvent: (env: AgentChatEventEnvelope) => events.push(env) });

    const leadA = await createLead(service);
    const leadB = await createLead(service);
    const callsBeforeChild = vi.mocked(claudeSdkCreateSessionCompat).mock.calls.length;
    const child = await createChild(service, leadA, "Worker");
    await vi.waitFor(() => expect(vi.mocked(claudeSdkCreateSessionCompat).mock.calls.length).toBeGreaterThan(callsBeforeChild));
    const childOpts = vi.mocked(claudeSdkCreateSessionCompat).mock.calls.at(-1)?.[0] as {
      canUseTool?: (tool: string, input: Record<string, unknown>, opts: Record<string, unknown>) => Promise<unknown>;
    };
    const pendingAsk = childOpts.canUseTool!("AskUserQuestion", {
      questions: [{ question: "Which target?", header: "Target", options: [{ label: "Prod" }, { label: "Staging" }], multiSelect: false }],
    }, { signal: new AbortController().signal, toolUseID: "move-card-1" });
    await vi.waitFor(() => expect(
      events.some((e) => e.sessionId === child && e.event.type === "approval_request"),
    ).toBe(true));
    const moveItemId = (events.find((e) => e.sessionId === child && e.event.type === "approval_request")!.event as { itemId: string }).itemId;
    const cardId = mirroredChildCardItemId(child, moveItemId);
    await vi.waitFor(() => expect(
      events.some((e) => e.sessionId === leadA && e.event.type === "approval_request" && e.event.itemId === cardId),
    ).toBe(true));

    // "Where should iPhone work run?" does not hold the child up, but it shows here too. A question asked in passing does not.
    const where = "Where should iPhone work run?";
    const options = [{ id: "cloud-iphone", label: "DAEX Cloud iPhone", costKind: "credits" }];
    const plan = { v: 1, planId: "where:ios:1", intent: "preview", question: where, options, canRemember: false, rememberScopeLabel: "", defaultSpendCapMinutes: 30, where: { kind: "ios", scopes: ["chat"], defaultScope: "chat" } };
    const asked = [{ title: "By the way?", providerMetadata: {} }, { title: where, providerMetadata: { [APPLE_PLAN_CARD_METADATA_KEY]: plan } }].map((ask) =>
      service.requestChatInput({ ...ask, chatSessionId: child, body: ask.title, blocking: false, allowsFreeform: false, questions: [{ id: "apple_plan_option", question: ask.title }] }));
    const onLead = () => service.listPendingInputs({ sessionId: leadA }).requests.map((request) => request.title);
    expect(service.listPendingInputs({ sessionId: leadA }).requests.find((request) => request.title === where)?.providerMetadata).toMatchObject({ [APPLE_PLAN_CARD_METADATA_KEY]: { where: { helper: true, askerName: "Worker" } } });
    expect(onLead()).not.toContain("By the way?");
    const open = service.listPendingInputs({ sessionId: child }).requests.filter((request) => request.blocking === false);
    await Promise.all(open.map(({ itemId }) => service.respondToInput({ sessionId: child, itemId: itemId!, decision: "cancel" })));
    await Promise.all(asked);
    expect(onLead()).not.toContain(where);

    // Re-parenting cancels old Lead A's mirrored card and opens it on Lead B.
    service.setParent({ sessionId: child, parentSessionId: leadB });
    expect(events.some((e) => e.sessionId === leadA && e.event.type === "pending_input_resolved" && e.event.itemId === cardId && e.event.resolution === "cancelled")).toBe(true);
    expect(events.some((e) => e.sessionId === leadB && e.event.type === "approval_request" && e.event.itemId === cardId)).toBe(true);
    expect(service.listPendingInputs({ sessionId: leadB }).requests.map((r) => r.itemId)).toContain(cardId);

    // Detaching cancels Lead B's mirrored card.
    service.setParent({ sessionId: child, parentSessionId: null });
    expect(events.some((e) => e.sessionId === leadB && e.event.type === "pending_input_resolved" && e.event.itemId === cardId && e.event.resolution === "cancelled")).toBe(true);

    await service.respondToInput({ sessionId: child, itemId: moveItemId, decision: "cancel" });
    await pendingAsk;
  });

  it("backfills external mirrored cards on Lead promotion and closes them deterministically on answer", async () => {
    const events: AgentChatEventEnvelope[] = [];
    mockClaudeReplies([]);
    const { service } = createService({ onEvent: (env: AgentChatEventEnvelope) => events.push(env) });

    const candidate = await service.createSession({ laneId: "lane-1", provider: "claude", model: "opus", title: "Future lead" });
    const extCardId = mirroredChildCardItemId("remote-child-1", "ext-item-1");
    let externalCards = [{
      parentSessionId: candidate.id,
      childSessionId: "remote-child-1",
      childProjectRoot: "",
      childItemId: "ext-item-1",
      request: {
        requestId: extCardId,
        itemId: extCardId,
        source: "claude" as const,
        kind: "approval" as const,
        title: "Run deploy",
        description: "Run deploy",
        questions: [],
        allowsFreeform: false,
        blocking: true,
        canProceedWithoutAnswer: false,
        turnId: null,
      },
    }];
    const mirroredEvents: ExternalChildPendingInputEvent[] = [];
    const restoreRouter = setExternalParentRouter({
      route: () => true,
      externalChildCardParentIds: () => externalCards.map((c) => c.parentSessionId), collectExternalChildPendingInputs: (parentId) => externalCards.filter((c) => c.parentSessionId === parentId),
      mirrorChildPendingInput: (event) => {
        mirroredEvents.push(event);
        if (event.kind === "resolved") {
          externalCards = externalCards.filter((c) => !(c.childSessionId === event.childSessionId && c.childItemId === event.childItemId));
        }
      },
      // Simulate a restarted remote child that accepts cleanly without pushing back a separate `resolved` event.
      respondToExternalChildPendingInput: vi.fn().mockResolvedValue(undefined),
    });
    try {
      await service.setSessionLead({ sessionId: candidate.id, lead: createDefaultLeadConfig({ seed: candidate.id }) });
      expect(events.some((e) => e.sessionId === candidate.id && e.event.type === "approval_request" && e.event.itemId === extCardId)).toBe(true);
      const summary = await service.getSessionSummary(candidate.id);
      expect(summary?.pendingInputItemId).toBe(extCardId);

      await service.respondToInput({ sessionId: candidate.id, itemId: extCardId, decision: "accept" });
      expect(events.some((e) => e.sessionId === candidate.id && e.event.type === "pending_input_resolved" && e.event.itemId === extCardId && e.event.resolution === "accepted")).toBe(true);
      expect(mirroredEvents).toContainEqual(expect.objectContaining({ kind: "resolved", parentSessionId: candidate.id, childSessionId: "remote-child-1", childItemId: "ext-item-1", resolution: "accepted" }));
      expect(service.listPendingInputs({ sessionId: candidate.id }).requests).toEqual([]);
    } finally {
      restoreRouter();
    }
  });

  it("forwards child-side pending-input resolution to external parent when in-memory tracking is empty and fails closed on answers", async () => {
    installRealTranscriptParser();
    const events: AgentChatEventEnvelope[] = [];
    mockClaudeReplies(["Got it."]);
    const { service } = createService({ onEvent: (env: AgentChatEventEnvelope) => events.push(env) });
    const mirroredEvents: ExternalChildPendingInputEvent[] = [];
    const restoreRouter = setExternalParentRouter({
      route: () => true,
      mirrorChildPendingInput: (event) => { mirroredEvents.push(event); },
    });
    try {
      const foreignParent = "remote:mac-lead:lead-remote-1";
      rememberExternalChat(foreignParent, { scope: null, machineKey: "mac-lead", machineName: "Mac", permissionLevel: "full-auto" });
      const restartedChild = await service.createSession({
        laneId: "lane-2",
        provider: "claude",
        model: "sonnet",
        orchestrationParentSessionId: foreignParent,
        spawnKind: "subagent",
      });
      await service.respondToInput({ sessionId: restartedChild.id, itemId: "post-restart-card", decision: "cancel" });
      expect(mirroredEvents).toContainEqual(expect.objectContaining({
        kind: "resolved",
        parentSessionId: foreignParent,
        childSessionId: restartedChild.id,
        childItemId: "post-restart-card",
        resolution: "cancelled",
      }));

      // (a) Cold/reloaded resolution where `findKnownPendingInputRequest` has no
      // in-memory request fails closed and omits answers on the mirrored close,
      // even when the child's own `pending_input_resolved` carries answers.
      writeTestTranscriptEnvelopes(restartedChild.id, [{
        sequence: 1,
        timestamp: "2026-12-24T00:00:00.000Z",
        sessionId: restartedChild.id,
        event: {
          type: "approval_request",
          itemId: "cold-reloaded-card",
          kind: "tool_call",
          requestKind: "question",
          description: "Deploy target",
          detail: {
            request: {
              requestId: "cold-reloaded-card",
              itemId: "cold-reloaded-card",
              source: "claude",
              kind: "question",
              title: "Deploy target",
              description: "Deploy target",
              questions: [
                { id: "env", question: "Environment?" },
              ],
              allowsFreeform: true,
              blocking: true,
              canProceedWithoutAnswer: false,
              turnId: null,
            },
          },
        },
      }]);
      await service.respondToInput({
        sessionId: restartedChild.id,
        itemId: "cold-reloaded-card",
        decision: "accept",
        answers: { env: "prod" },
      });
      expect(eventsOf(events, restartedChild.id, "pending_input_resolved").find((e) => e.itemId === "cold-reloaded-card"))
        .toMatchObject({ resolution: "accepted", answers: { env: ["prod"] } });
      const coldResolved = mirroredEvents.find(
        (e): e is Extract<ExternalChildPendingInputEvent, { kind: "resolved" }> =>
          e.kind === "resolved" && e.childItemId === "cold-reloaded-card",
      );
      expect(coldResolved).toMatchObject({
        kind: "resolved",
        parentSessionId: foreignParent,
        childSessionId: restartedChild.id,
        childItemId: "cold-reloaded-card",
        resolution: "accepted",
      });
      expect(coldResolved?.answers).toBeUndefined();

      // (b) Non-accepted (`cancelled` with replaced-card answers, and `declined`) omit answers.
      const replacedAbort = new AbortController();
      const replacedPromise = service.requestChatInput({
        chatSessionId: restartedChild.id,
        title: "Replaceable ask",
        body: "Replaceable ask",
        signal: replacedAbort.signal,
        questions: [{ id: "api_key", question: "API key?", isSecret: true }, { id: "env", question: "Env?" }],
      });
      const replacedOpen = await waitForEvent(
        events,
        (e): e is AgentChatEventEnvelope => e.sessionId === restartedChild.id && e.event.type === "approval_request",
      );
      const replacedItemId = (replacedOpen.event as { itemId: string }).itemId;
      replacedAbort.abort(APPLE_PLAN_REPLACED);
      await replacedPromise;
      const replacedClosed = mirroredEvents.find(
        (e): e is Extract<ExternalChildPendingInputEvent, { kind: "resolved" }> =>
          e.kind === "resolved" && e.childItemId === replacedItemId,
      );
      expect(replacedClosed?.resolution).toBe("cancelled");
      expect(replacedClosed?.answers).toBeUndefined();

      const declinePromise = service.requestChatInput({
        chatSessionId: restartedChild.id,
        title: "Declinable ask",
        body: "Declinable ask",
        questions: [{ id: "api_key", question: "API key?", isSecret: true }, { id: "env", question: "Env?" }],
      });
      const declineOpen = await waitForEvent(
        events,
        (e): e is AgentChatEventEnvelope =>
          e.sessionId === restartedChild.id && e.event.type === "approval_request" && e.event.itemId !== replacedItemId,
      );
      const declineItemId = (declineOpen.event as { itemId: string }).itemId;
      await service.respondToInput({
        sessionId: restartedChild.id,
        itemId: declineItemId,
        decision: "decline",
        answers: { api_key: "sk-declined-secret", env: "prod" },
      });
      await declinePromise;
      const declinedClosed = mirroredEvents.find(
        (e): e is Extract<ExternalChildPendingInputEvent, { kind: "resolved" }> =>
          e.kind === "resolved" && e.childItemId === declineItemId,
      );
      expect(declinedClosed?.resolution).toBe("declined");
      expect(declinedClosed?.answers).toBeUndefined();
    } finally {
      restoreRouter();
    }
  });

  it("redacts isSecret answers and omits non-accepted answers on external mirrored cards", async () => {
    const events: AgentChatEventEnvelope[] = [];
    mockClaudeReplies([]);
    const { service, sessionService } = createService({ onEvent: (env: AgentChatEventEnvelope) => events.push(env) });
    const leadId = await createLead(service);
    const liveNotified: string[] = [];
    sessionService.notifyChanged = (id: string) => { liveNotified.push(id); };
    const plainChat = await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet" });
    const makeSecretRequest = (itemId: string) => ({
      requestId: itemId, itemId, source: "claude" as const, kind: "question" as const,
      title: "Deploy credentials", description: "Deploy credentials",
      questions: [{ id: "api_key", question: "API key?", isSecret: true }, { id: "env", question: "Environment?" }],
      allowsFreeform: true, blocking: true, canProceedWithoutAnswer: false, turnId: null,
    });
    const sendOpen = (parentSessionId: string, childItemId: string) => service.receiveExternalChildPendingInput({
      kind: "open", parentSessionId, childSessionId: "ext-child", childProjectRoot: "", childItemId,
      eventKind: "tool_call", requestKind: "question", description: "Deploy credentials",
      request: makeSecretRequest(mirroredChildCardItemId("ext-child", childItemId)),
    });
    const sendResolved = (parentSessionId: string, childItemId: string, resolution: "accepted" | "declined" | "cancelled") =>
      service.receiveExternalChildPendingInput({
        kind: "resolved", parentSessionId, childSessionId: "ext-child", childItemId, resolution,
        answers: { api_key: "sk-live-secret", env: "prod" },
      });

    // Non-Lead parent rejects mirrored external cards.
    expect(sendOpen(plainChat.id, "ignored-1")).toBe(false);
    // Live Lead resolving an unshown card still notifies so host-backed badges recompute without emitting a close envelope.
    liveNotified.length = 0;
    expect(sendResolved(leadId, "never-opened", "accepted")).toBe(false);
    expect(liveNotified).toContain(leadId);

    // 1. receiveExternalChildPendingInput accepted: keeps public answer, drops isSecret answer.
    const itemAccepted = mirroredChildCardItemId("ext-child", "secret-1");
    expect(sendOpen(leadId, "secret-1")).toBe(true);
    expect(sendResolved(leadId, "secret-1", "accepted")).toBe(true);
    const acceptedEvent = eventsOf(events, leadId, "pending_input_resolved").find((e) => e.itemId === itemAccepted);
    expect(acceptedEvent).toMatchObject({ resolution: "accepted", answers: { env: "prod" } });
    expect(acceptedEvent?.answers?.api_key).toBeUndefined();

    // 2. receiveExternalChildPendingInput declined/cancelled: omits answers outright.
    for (const [childItemId, resolution] of [["secret-dec", "declined"], ["secret-can", "cancelled"]] as const) {
      const mirroredId = mirroredChildCardItemId("ext-child", childItemId);
      expect(sendOpen(leadId, childItemId)).toBe(true);
      expect(sendResolved(leadId, childItemId, resolution)).toBe(true);
      const closed = eventsOf(events, leadId, "pending_input_resolved").find((e) => e.itemId === mirroredId);
      expect(closed?.resolution).toBe(resolution);
      expect(closed?.answers).toBeUndefined();
    }

    // 3. respondToInput on an external mirrored card: redacts isSecret on accept and omits answers on decline.
    const mirroredRouterEvents: ExternalChildPendingInputEvent[] = [];
    const respAcceptId = mirroredChildCardItemId("ext-child", "resp-accept");
    const respDeclineId = mirroredChildCardItemId("ext-child", "resp-decline");
    const routerCards = [
      { parentSessionId: leadId, childSessionId: "ext-child", childProjectRoot: "", childItemId: "resp-accept", request: makeSecretRequest(respAcceptId) },
      { parentSessionId: leadId, childSessionId: "ext-child", childProjectRoot: "", childItemId: "resp-decline", request: makeSecretRequest(respDeclineId) },
    ];
    const restoreRouter = setExternalParentRouter({
      route: () => true,
      collectExternalChildPendingInputs: (parentId) => routerCards.filter((c) => c.parentSessionId === parentId),
      mirrorChildPendingInput: (event) => { mirroredRouterEvents.push(event); },
      respondToExternalChildPendingInput: vi.fn().mockResolvedValue(undefined),
    });
    try {
      await service.respondToInput({ sessionId: leadId, itemId: respAcceptId, decision: "accept", answers: { api_key: "sk-live-secret", env: "staging" } });
      const respAccepted = eventsOf(events, leadId, "pending_input_resolved").find((e) => e.itemId === respAcceptId);
      expect(respAccepted).toMatchObject({ resolution: "accepted", answers: { env: "staging" } });
      expect(respAccepted?.answers?.api_key).toBeUndefined();
      expect(mirroredRouterEvents).toContainEqual(expect.objectContaining({ kind: "resolved", childItemId: "resp-accept", resolution: "accepted", answers: { env: "staging" } }));

      await service.respondToInput({ sessionId: leadId, itemId: respDeclineId, decision: "decline", answers: { api_key: "sk-live-secret", env: "staging" } });
      const respDeclined = eventsOf(events, leadId, "pending_input_resolved").find((e) => e.itemId === respDeclineId);
      expect(respDeclined?.resolution).toBe("declined");
      expect(respDeclined?.answers).toBeUndefined();
    } finally {
      restoreRouter();
    }
  });

  it("surfaces external mirrored child cards for a cold Lead in getChatEventHistory and listUnresolvedPendingInputEnvelopes", async () => {
    const events: AgentChatEventEnvelope[] = [];
    mockClaudeReplies([]);
    const { service, sessionService } = createService({ onEvent: (env: AgentChatEventEnvelope) => events.push(env) });
    const coldLeadId = "cold-lead-1";
    const coldLeadResolveId = "cold-lead-2";
    createColdSession(sessionService, coldLeadId, true);
    createColdSession(sessionService, coldLeadResolveId, true);

    const extCardId = mirroredChildCardItemId("remote-child-cold", "cold-item-1");
    const extCard2Id = mirroredChildCardItemId("remote-child-cold", "cold-item-2");
    const makeCard = (parentSessionId: string, childItemId: string, mirroredId: string) => ({
      parentSessionId, childSessionId: "remote-child-cold", childProjectRoot: "", childItemId,
      request: {
        requestId: mirroredId, itemId: mirroredId, source: "claude" as const, kind: "question" as const,
        title: "Approve migration",
        description: "Approve migration",
        questions: [
          { id: "api_key", question: "API key?", isSecret: true },
          { id: "env", question: "Environment?" },
        ],
        allowsFreeform: true, blocking: true, canProceedWithoutAnswer: false, turnId: null,
      },
    });
    const manager = "cold-cli-manager";
    createColdSession(sessionService, manager, false);
    const cliCard = makeCard(manager, "ask", mirroredChildCardItemId("remote-child-cold", "ask"));
    const marked = { ...cliCard, request: { ...cliCard.request, providerMetadata: { cliChildCard: true } } };
    let externalEntries = [
      makeCard(coldLeadId, "cold-item-1", extCardId),
      marked,
      makeCard(coldLeadResolveId, "cold-item-1", extCardId),
      makeCard(coldLeadResolveId, "cold-item-2", extCard2Id),
    ];
    const restoreRouter = setExternalParentRouter({
      route: () => true,
      collectExternalChildPendingInputs: (parentId) => externalEntries.filter((entry) => entry.parentSessionId === parentId),
    });
    try {
      const initial = await service.getChatEventHistory(manager);
      expect(initial.events).toContainEqual(expect.objectContaining({
        event: expect.objectContaining({ type: "approval_request", itemId: marked.request.itemId }),
      }));
      expect(service.receiveExternalChildPendingInput({
        ...marked, kind: "open", eventKind: "tool_call", description: marked.request.description,
      })).toBe(true);
      expect(service.listPendingInputs({ sessionId: manager }).requests).toMatchObject([{ itemId: marked.request.itemId }]);

      // Unhydrated (cold) Lead accepts live open pushes and also surfaces mirrored cards on read paths.
      expect(service.receiveExternalChildPendingInput({
        ...externalEntries[0]!, kind: "open", eventKind: "command", requestKind: "question", description: "Approve migration",
      })).toBe(true);

      const history = await service.getChatEventHistory(coldLeadId);
      expect(history.events.some((env) => env.event.type === "approval_request" && env.event.itemId === extCardId)).toBe(true);

      // A card only a read showed (never cached) still closes on the open page, once and without secrets.
      await service.getChatEventHistory(coldLeadResolveId);
      const settleShown = () => service.receiveExternalChildPendingInput({
        kind: "resolved",
        parentSessionId: coldLeadResolveId,
        childSessionId: "remote-child-cold",
        childItemId: "cold-item-2",
        resolution: "accepted",
        answers: { api_key: "sk-cold-secret", env: "prod" },
      });
      expect(settleShown()).toBe(true);
      expect(settleShown()).toBe(false);
      const shownClosed = eventsOf(events, coldLeadResolveId, "pending_input_resolved").filter((e) => e.itemId === extCard2Id);
      expect(shownClosed.map((e) => e.answers)).toEqual([{ env: "prod" }]);

      const unresolved = await service.listUnresolvedPendingInputEnvelopes(coldLeadId);
      expect(unresolved.envelopes.some((env) => env.event.type === "approval_request" && env.event.itemId === extCardId)).toBe(true);

      // Once archived, cold mirrored cards are no longer surfaced.
      sessionService.archiveSession(coldLeadId);
      const archivedHistory = await service.getChatEventHistory(coldLeadId);
      expect(archivedHistory.events.some((env) => env.event.type === "approval_request" && env.event.itemId === extCardId)).toBe(false);
      const archivedUnresolved = await service.listUnresolvedPendingInputEnvelopes(coldLeadId);
      expect(archivedUnresolved.envelopes.some((env) => env.event.type === "approval_request" && env.event.itemId === extCardId)).toBe(false);

      // Resolving a cached card while the Lead is still cold must clear the cache entry,
      // emit a sanitized close, and never cache unrelated sibling cards on lookup.
      expect(service.isUserOnlyPendingInput({ sessionId: coldLeadResolveId, itemId: extCardId })).toBe(false);
      externalEntries = [];
      expect(service.receiveExternalChildPendingInput({
        kind: "resolved",
        parentSessionId: coldLeadResolveId,
        childSessionId: "remote-child-cold",
        childItemId: "cold-item-1",
        resolution: "accepted",
        answers: { api_key: "sk-cold-secret", env: "prod" },
      })).toBe(true);
      const coldResolved = eventsOf(events, coldLeadResolveId, "pending_input_resolved").find((e) => e.itemId === extCardId);
      expect(coldResolved).toMatchObject({ resolution: "accepted", answers: { env: "prod" } });
      expect(coldResolved?.answers?.api_key).toBeUndefined();
      // Warming up the cold Lead afterwards must not resurrect either the resolved card or the sibling card.
      expect(service.listPendingInputs({ sessionId: coldLeadResolveId }).requests).toEqual([]);
    } finally {
      restoreRouter();
    }
  });

  it("resets leadWake.silent when a turn surfaces a question after no-reply so subsequent text stays visible", async () => {
    const events: AgentChatEventEnvelope[] = [];
    let leadId = "";
    let childId = "";
    const { service } = createService({ onEvent: (env: AgentChatEventEnvelope) => events.push(env) });
    let sessionIdx = 0;
    const canUseToolBySid = new Map<string, (tool: string, input: Record<string, unknown>, opts: Record<string, unknown>) => Promise<unknown>>();
    vi.mocked(claudeSdkCreateSessionCompat).mockImplementation((opts: any) => {
      const sid = `sdk-surfaced-${sessionIdx++}`;
      if (opts?.canUseTool) canUseToolBySid.set(sid, opts.canUseTool);
      let streamCall = 0;
      return {
        send: vi.fn().mockResolvedValue(undefined),
        stream: vi.fn(() => (async function* () {
          streamCall += 1;
          if (streamCall === 1) {
            yield { type: "system", subtype: "init", session_id: sid, slash_commands: [] };
            yield { type: "result", usage: { input_tokens: 1, output_tokens: 1 } };
            return;
          }
          if (eventsOf(events, childId, "done").length === 0) {
            yield { type: "stream_event", event: { type: "message_start", message: { id: "m-child" } } };
            yield { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } };
            yield { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Child done." } } };
            yield { type: "result", usage: { input_tokens: 1, output_tokens: 1 } };
            return;
          }
          // Lead wake turn: marks silent, then surfaces a question for the user, then writes visible text.
          expect(service.markLeadTurnSilent({ sessionId: leadId })).toEqual({ silent: true });
          const askPromise = canUseToolBySid.get(sid)!("AskUserQuestion", {
            questions: [{ question: "Approve rollback?", header: "Rollback", options: [{ label: "Yes" }, { label: "No" }], multiSelect: false }],
          }, { signal: new AbortController().signal, toolUseID: "lead-q-1" });
          await vi.waitFor(() => expect(events.some((e) => e.sessionId === leadId && e.event.type === "approval_request")).toBe(true));
          const leadQItemId = (events.find((e) => e.sessionId === leadId && e.event.type === "approval_request")!.event as { itemId: string }).itemId;
          await service.respondToInput({ sessionId: leadId, itemId: leadQItemId, decision: "accept", answers: { Rollback: "Yes" } });
          await askPromise;
          // Once surfaced, further no-reply is refused and subsequent text stays visible (not `leadInternal`).
          expect(service.markLeadTurnSilent({ sessionId: leadId }).silent).toBe(false);
          yield { type: "stream_event", event: { type: "message_start", message: { id: "m-after-q" } } };
          yield { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } };
          yield { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Need your help recovering." } } };
          yield { type: "result", usage: { input_tokens: 1, output_tokens: 1 } };
        })()),
        close: vi.fn(),
        sessionId: sid,
        setPermissionMode: vi.fn().mockResolvedValue(undefined),
      } as any;
    });
    leadId = await createLead(service);
    childId = await createChild(service, leadId, "Sub");

    await service.sendMessage({ sessionId: childId, text: "Run" });
    await vi.waitFor(() => expect(eventsOf(events, leadId, "done")).toHaveLength(1), { timeout: 5_000 });
    const afterQuestionText = eventsOf(events, leadId, "text").find((event) => event.text.includes("Need your help recovering."));
    expect(afterQuestionText).toBeTruthy();
    expect(afterQuestionText?.metadata?.leadInternal).not.toBe(true);
    expect(eventsOf(events, leadId, "done")[0].quiet).not.toBe(true);
  });

  it("does not read or write sessionService after disposal during in-flight avatar draw or starter pick", async () => {
    let disposed = false;
    const helperGate = deferred();
    const jevGate = deferred();
    const lead = createDefaultLeadConfig({ seed: "dispose-lead" });
    const row = { id: "lead-1", title: "Cloud work", lead } as any;
    const sessionService = {
      get: vi.fn(() => {
        if (disposed) throw new Error("DB closed after dispose");
        return row;
      }),
      setLead: vi.fn((_id: string, next: any) => {
        if (disposed) throw new Error("DB closed after dispose");
        row.lead = next;
        return row;
      }),
    };
    const lifecycle = createLeadAvatarLifecycle({
      sessionService,
      logger: { warn: vi.fn() },
      jevDecide: async () => {
        await jevGate.promise;
        return { kind: "ok", text: LEAD_AVATAR_CATALOG[0].spec.id } as any;
      },
      personMessages: () => ["Fix cloud restores"],
      resolveHelper: async () => {
        await helperGate.promise;
        return null;
      },
      isDisposed: () => disposed,
    });

    const drawPromise = lifecycle.generate({ sessionId: "lead-1", prompt: "a cloud" });
    lifecycle.settleLook("lead-1", { drawing: false });
    disposed = true;
    const getCallsAtDispose = sessionService.get.mock.calls.length;
    const setLeadCallsAtDispose = sessionService.setLead.mock.calls.length;
    expect(getCallsAtDispose).toBeGreaterThan(0);
    helperGate.resolve();
    jevGate.resolve();
    await expect(drawPromise).resolves.toBeNull();
    // Allow settleLook microtask chain to finish without throwing against the disposed sessionService.
    await Promise.resolve();
    await Promise.resolve();
    expect(sessionService.get).toHaveBeenCalledTimes(getCallsAtDispose);
    expect(sessionService.setLead).toHaveBeenCalledTimes(setLeadCallsAtDispose);
  });

  it("sessionService.setLead matches strictly by id and refuses archived or non-chat rows", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-lead-session-svc-"));
    fs.mkdirSync(path.join(projectRoot, ".ade", "artifacts"), { recursive: true });
    const db = await openFreshKvDb(path.join(projectRoot, ".ade", "ade.db"), { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as any);
    try {
      const now = "2026-03-17T00:00:00.000Z";
      db.run("insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at) values (?, ?, ?, ?, ?, ?)", ["p1", "/repo", "DAEX", "main", now, now]);
      db.run(
        `insert into lanes(id, project_id, name, description, lane_type, base_ref, branch_ref, worktree_path, attached_root_path, is_edit_protected, parent_lane_id, color, icon, tags_json, folder, status, created_at, archived_at)
         values (?, ?, ?, null, 'worktree', 'main', 'main', '/repo', null, 0, null, null, null, null, null, 'active', ?, null)`,
        ["lane-1", "p1", "Lane 1", now],
      );
      const sessionService = createSessionService({ db });
      const lead = createDefaultLeadConfig({ seed: "lead-guard" });
      sessionService.create({ sessionId: "chat-live", laneId: "lane-1", ptyId: null, tracked: true, title: "Live", startedAt: now, transcriptPath: "/tmp/a.log", toolType: "claude-chat", chatSessionId: "chat-live" });
      sessionService.create({ sessionId: "shell-attached", laneId: "lane-1", ptyId: null, tracked: false, title: "Shell", startedAt: now, transcriptPath: "/tmp/b.log", toolType: "shell", chatSessionId: "deleted-chat-id" });
      sessionService.archiveAttachedShellsForChat("deleted-chat-id");
      sessionService.create({ sessionId: "chat-archived", laneId: "lane-1", ptyId: null, tracked: true, title: "Archived", startedAt: now, transcriptPath: "/tmp/c.log", toolType: "codex-chat", chatSessionId: "chat-archived" });
      sessionService.archiveSession("chat-archived");

      expect(sessionService.setLead("deleted-chat-id", lead)).toBeNull();
      expect(sessionService.get("shell-attached")?.lead).toBeNull();
      expect(sessionService.setLead("shell-attached", lead)).toBeNull();
      expect(sessionService.setLead("chat-archived", lead)).toBeNull();
      expect(sessionService.setLead("chat-live", lead)?.lead?.v).toBe(1);
    } finally {
      db.close();
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("handles same-project mirrored cards on a cold Lead: live open, direct answer with secret redaction, cold promote/demote, and stale close notifications", async () => {
    const events: AgentChatEventEnvelope[] = [];
    const notifiedSessions: string[] = [];
    mockClaudeReplies([]);
    const { service, sessionService } = createService({ onEvent: (env: AgentChatEventEnvelope) => events.push(env) });
    sessionService.notifyChanged = (id: string) => { notifiedSessions.push(id); };
    Object.assign(sessionService, { setWorkGroup: vi.fn() });

    const coldLeadId = "cold-local-lead";
    createColdSession(sessionService, coldLeadId, true);
    const child = await service.createSession({
      laneId: "lane-2",
      provider: "claude",
      model: "sonnet",
      title: "Same-project subagent",
      orchestrationParentSessionId: coldLeadId,
      spawnKind: "subagent",
    });

    // 1. Live open on a cold local Lead emits approval_request and notifies the Lead row.
    const ask1Promise = service.requestChatInput({
      chatSessionId: child.id,
      title: "Deploy credentials",
      body: "Provide deploy credentials",
      questions: [
        { id: "api_key", question: "API key?", isSecret: true },
        { id: "env", question: "Environment?" },
      ],
    });
    const openEnv = await waitForEvent(
      events,
      (e): e is AgentChatEventEnvelope => e.sessionId === coldLeadId && e.event.type === "approval_request",
    );
    const mirroredItem1 = (openEnv.event as Extract<AgentChatEventEnvelope["event"], { type: "approval_request" }>).itemId;
    expect(notifiedSessions).toContain(coldLeadId);

    // 2. Answering directly in the cold Lead settles the child, closes the card with secret redacted, and notifies.
    notifiedSessions.length = 0;
    await service.respondToInput({
      sessionId: coldLeadId,
      itemId: mirroredItem1,
      decision: "accept",
      answers: { api_key: "sk-live-secret", env: "prod" },
    });
    const answer1 = await ask1Promise;
    expect(answer1.decision).toBe("accept");
    const closed1 = eventsOf(events, coldLeadId, "pending_input_resolved").find((e) => e.itemId === mirroredItem1);
    expect(closed1).toMatchObject({ resolution: "accepted", answers: { env: "prod" } });
    expect(closed1?.answers?.api_key).toBeUndefined();
    expect(notifiedSessions).toContain(coldLeadId);

    // 3. Cold promotion backfills an already-open same-project child card, and cold demotion closes it.
    const coldPromoteId = "cold-promote-lead";
    createColdSession(sessionService, coldPromoteId, false);
    const child2 = await service.createSession({
      laneId: "lane-2",
      provider: "claude",
      model: "sonnet",
      title: "Pre-promote child",
      orchestrationParentSessionId: coldPromoteId,
      spawnKind: "subagent",
    });
    const ask2Abort = new AbortController();
    const ask2Promise = service.requestChatInput({
      chatSessionId: child2.id,
      title: "Approve release",
      body: "Ship now?",
      signal: ask2Abort.signal,
      questions: [{ id: "ship", question: "Ship now?" }],
    });
    await waitForEvent(events, (e): e is AgentChatEventEnvelope => e.sessionId === child2.id && e.event.type === "approval_request");
    expect(events.some((e) => e.sessionId === coldPromoteId && e.event.type === "approval_request")).toBe(false);

    notifiedSessions.length = 0;
    await service.setSessionLead({ sessionId: coldPromoteId, lead: createDefaultLeadConfig({ seed: coldPromoteId }) });
    const backfilledOpen = events.find((e) => e.sessionId === coldPromoteId && e.event.type === "approval_request");
    expect(backfilledOpen).toBeTruthy();
    const mirroredItem2 = (backfilledOpen!.event as Extract<AgentChatEventEnvelope["event"], { type: "approval_request" }>).itemId;
    expect(notifiedSessions).toContain(coldPromoteId);

    notifiedSessions.length = 0;
    await service.setSessionLead({ sessionId: coldPromoteId, lead: null });
    expect(eventsOf(events, coldPromoteId, "pending_input_resolved").some((e) => e.itemId === mirroredItem2 && e.resolution === "cancelled")).toBe(true);
    expect(notifiedSessions).toContain(coldPromoteId);
    ask2Abort.abort();
    await ask2Promise;

    // 4. Stale same-project mirrored card answered on cold Lead closes card and notifies.
    notifiedSessions.length = 0;
    const staleItemId = mirroredChildCardItemId("missing-child", "stale-1");
    await expect(service.respondToInput({
      sessionId: coldLeadId,
      itemId: staleItemId,
      decision: "accept",
    })).rejects.toThrow(/no longer waiting/i);
    expect(eventsOf(events, coldLeadId, "pending_input_resolved").some((e) => e.itemId === staleItemId)).toBe(true);
    expect(notifiedSessions).toContain(coldLeadId);

    // 5. Cold Lead and cold Scout accept live external open/resolved cards, notifyChanged, and preserve persisted/prior Scout status.
    const coldRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cold-scout-status-"));
    const coldEvents: AgentChatEventEnvelope[] = [];
    const { service: coldSvc, sessionService: coldSessionSvc } = createService({
      projectRoot: coldRoot,
      onEvent: (env: AgentChatEventEnvelope) => coldEvents.push(env),
    });
    const coldNotified: string[] = [];
    coldSessionSvc.notifyChanged = (id: string) => { coldNotified.push(id); };
    const coldScoutId = "cold-external-scout";
    const coldScoutBotId = "bot_bbbbbbbbbbbbbbbbbbbbbbbbbb";
    const coldExtLeadId = "cold-external-lead";
    createColdSession(coldSessionSvc, coldExtLeadId, true);
    createColdSession(coldSessionSvc, coldScoutId, false);
    Object.assign(coldSessionSvc.get(coldScoutId)!, { identityKey: "cto", botId: coldScoutBotId });
    const chatSessionsDir = resolveAdeLayout(coldRoot).chatSessionsDir;
    fs.mkdirSync(chatSessionsDir, { recursive: true });
    const persistedReplyAt = "2026-12-24T00:05:00.000Z";
    fs.writeFileSync(path.join(chatSessionsDir, `${coldScoutId}.json`), JSON.stringify({
      version: 2, sessionId: coldScoutId, laneId: "lane-1", provider: "claude", model: "opus", identityKey: "cto", botId: coldScoutBotId,
      botLastReply: { seq: 11, at: persistedReplyAt },
    }));
    const botStatuses: Array<{ botId: string; needsYou: boolean; lastReplySeq: number; lastReplyAt: string | null; working: boolean; activity: string | null }> = [];
    const unsubBotStatus = coldSvc.onBotStatusChange((id, st) => botStatuses.push({
      botId: id, needsYou: st.needsYou, lastReplySeq: st.lastReplySeq, lastReplyAt: st.lastReplyAt, working: st.working, activity: st.activity,
    }));
    let externalLiveCards: Array<{ parentSessionId: string; childSessionId: string; childProjectRoot: string; childItemId: string; request: any }> = [];
    const restoreRouter = setExternalParentRouter({
      route: () => true,
      collectExternalChildPendingInputs: (parentId) => externalLiveCards.filter((c) => c.parentSessionId === parentId),
    });
    try {
      for (const targetParent of [coldExtLeadId, coldScoutId]) {
        const extItemId = `ext-item-${targetParent}`;
        const extReq = { requestId: extItemId, itemId: extItemId, source: "codex", kind: "question", allowsFreeform: true, blocking: true, canProceedWithoutAnswer: false, questions: [{ id: "q", question: "Continue?" }] } as any;
        externalLiveCards = [{ parentSessionId: targetParent, childSessionId: "remote-child-1", childProjectRoot: "", childItemId: extItemId, request: extReq }];
        coldNotified.length = 0;
        expect(coldSvc.receiveExternalChildPendingInput({ kind: "open", parentSessionId: targetParent, childSessionId: "remote-child-1", childProjectRoot: "", childItemId: extItemId, eventKind: "tool_call", description: "Continue?", request: extReq })).toBe(true);
        const mirroredExtId = mirroredChildCardItemId("remote-child-1", extItemId);
        expect(eventsOf(coldEvents, targetParent, "approval_request").some((e) => e.itemId === mirroredExtId)).toBe(true);
        expect(coldNotified).toContain(targetParent);
        if (targetParent === coldScoutId) {
          await vi.waitFor(() => expect(botStatuses.at(-1)).toEqual({
            botId: coldScoutBotId, needsYou: true, lastReplySeq: 11, lastReplyAt: persistedReplyAt, working: false, activity: null,
          }));
        }

        // Status summary reads and 260 replay reads across other cold parents must never evict a live push-received cold card.
        if (targetParent === coldExtLeadId) {
          await coldSvc.getSessionSummary(coldExtLeadId);
          for (let i = 0; i < 260; i += 1) {
            const otherId = `cold-other-${i}`;
            createColdSession(coldSessionSvc, otherId, true);
            const otherReq = { ...extReq, requestId: `r-${i}`, itemId: `r-${i}` };
            externalLiveCards = [externalLiveCards[0]!, { parentSessionId: otherId, childSessionId: "c-other", childProjectRoot: "", childItemId: `i-${i}`, request: otherReq }];
            await coldSvc.getChatEventHistory(otherId);
          }
        }

        externalLiveCards = [];
        coldNotified.length = 0;
        expect(coldSvc.receiveExternalChildPendingInput({ kind: "resolved", parentSessionId: targetParent, childSessionId: "remote-child-1", childItemId: extItemId, resolution: "accepted", answers: { q: "yes" } })).toBe(true);
        expect(eventsOf(coldEvents, targetParent, "pending_input_resolved").some((e) => e.itemId === mirroredExtId && e.resolution === "accepted")).toBe(true);
        expect(coldNotified).toContain(targetParent);
        if (targetParent === coldScoutId) {
          await vi.waitFor(() => expect(botStatuses.at(-1)).toEqual({
            botId: coldScoutBotId, needsYou: false, lastReplySeq: 11, lastReplyAt: persistedReplyAt, working: false, activity: null,
          }));
        }

        // Card discovered only via read-only summary (`remember: false`, no prior push) must still clear "Needs you" on resolve without a synthetic close envelope.
        const unshownItemId = `ext-summary-only-${targetParent}`;
        const unshownReq = { ...extReq, requestId: unshownItemId, itemId: unshownItemId };
        externalLiveCards = [{ parentSessionId: targetParent, childSessionId: "remote-child-2", childProjectRoot: "", childItemId: unshownItemId, request: unshownReq }];
        if (targetParent === coldExtLeadId) expect((await coldSvc.getSessionSummary(targetParent))?.pendingInputItemId).toBe(unshownItemId);
        else {
          // Drive cold Scout status to needsYou: true from activeMirroredCards before resolving unshownItemId.
          coldSvc.receiveExternalChildPendingInput({ kind: "resolved", parentSessionId: targetParent, childSessionId: "remote-child-2", childItemId: "unrelated", resolution: "cancelled" });
          await vi.waitFor(() => expect(botStatuses.at(-1)?.needsYou).toBe(true));
        }
        externalLiveCards = [];
        coldNotified.length = 0;
        const resolvedCountBefore = eventsOf(coldEvents, targetParent, "pending_input_resolved").length;
        expect(coldSvc.receiveExternalChildPendingInput({ kind: "resolved", parentSessionId: targetParent, childSessionId: "remote-child-2", childItemId: unshownItemId, resolution: "accepted" })).toBe(false);
        expect(eventsOf(coldEvents, targetParent, "pending_input_resolved")).toHaveLength(resolvedCountBefore);
        expect(coldNotified).toContain(targetParent);
        if (targetParent === coldExtLeadId) expect((await coldSvc.getSessionSummary(targetParent))?.pendingInputItemId).toBeUndefined();
        else await vi.waitFor(() => expect(botStatuses.at(-1)?.needsYou).toBe(false));
      }
    } finally {
      unsubBotStatus();
      restoreRouter();
      fs.rmSync(coldRoot, { recursive: true, force: true });
    }
  });

  it("deleteBotChats/Scout deleteSession cancel provisioning Cloud launches and listSubagentLinks stops settle cascades at nested Leads", async () => {
    mockClaudeReplies([]);
    const { service, sessionService } = createService();
    const botId = "bot_aaaaaaaaaaaaaaaaaaaaaaaaaa";
    const scoutSessionId = "scout-graduated-1";
    const singleScoutId = "scout-single-delete-1";
    for (const id of [scoutSessionId, singleScoutId]) {
      await service.restoreSavedCloudChat({ sessionId: id, laneId: "lane-1", modelId: "claude-opus-5-5", title: "Graduated Scout", envelopes: [], capsule: null, identity: { identityKey: "cto", botId } });
    }
    // A chat restored with its parent beside it goes on reporting there; one whose parent is elsewhere only stays under it.
    for (const [id, parentChatId, spawnKind] of [["parent-here", null, null], ["child-here", "parent-here", "subagent"], ["grandchild-here", "child-here", "subagent"], ["child-alone", "chat-elsewhere", "peer"], ["peer-unsaid", "chat-elsewhere", "peer"], ["peer-kept", "chat-elsewhere", "peer"]] as const) {
      await service.restoreSavedCloudChat({ sessionId: id, laneId: "lane-1", modelId: "claude-opus-5-5", title: "Child", envelopes: [], capsule: null, parentChatId, spawnKind: id.startsWith("peer") ? "peer" : parentChatId ? "subagent" : null, reportingTakenOver: id === "peer-kept" ? false : undefined });
      if (parentChatId) expect(await service.getSessionSummary(id)).toMatchObject({ orchestrationParentSessionId: parentChatId, spawnKind, ...(id === "peer-unsaid" ? { takeoverUnknown: true } : id === "peer-kept" ? { reportingTakenOver: false } : {}) });
    }
    // Settle/unsettle cascade stops at nested Leads while settling a Lead directly still reaches its own subagents.
    expect(await service.listSubagentLinks(["parent-here"])).toEqual([{ sessionId: "child-here", parentSessionId: "parent-here" }]);
    sessionService.setLead("child-here", createDefaultLeadConfig({ seed: "child-here" }));
    expect(await service.listSubagentLinks(["parent-here"])).toEqual([]);
    expect(await service.listSubagentLinks(["child-here"])).toEqual([{ sessionId: "grandchild-here", parentSessionId: "child-here" }]);
    const cancelProvisioning = vi.fn(), deleteElsewhere = vi.fn();
    const restoreRouter = setExternalParentRouter({ route: () => true, cancelProvisioningForDeletedParents: cancelProvisioning, deleteSubagentsElsewhere: deleteElsewhere });
    try {
      await service.deleteSession({ sessionId: singleScoutId });
      expect(cancelProvisioning).toHaveBeenCalledWith([singleScoutId]);
      expect(await service.deleteBotChats(botId)).toBe(1);
      expect(cancelProvisioning).toHaveBeenCalledWith([scoutSessionId]);
      expect(deleteElsewhere).not.toHaveBeenCalled();
    } finally {
      restoreRouter();
    }
  });
});
