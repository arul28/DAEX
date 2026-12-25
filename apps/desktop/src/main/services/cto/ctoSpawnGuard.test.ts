import { describe, expect, it } from "vitest";
import type { AgentChatSessionSummary } from "../../../shared/types/chat";
import { createCtoStallJudgeHost, suffixedKv, type CtoStallJudgeHostDeps } from "./ctoStallJudgeHost";
import { ctoChildReportRecorded, recordCtoChildReportDelivered } from "./ctoChildReports";
import {
  CTO_DUPLICATE_SPAWN_WINDOW_MS,
  MAX_AUTONOMOUS_SPAWNS_24H,
  MAX_AUTONOMOUS_SPAWNS_SINCE_HUMAN,
  MAX_CONCURRENT_CTO_HELPERS,
  MAX_CONCURRENT_CTO_SPAWNS,
  createCtoSpawnGuard,
  ctoSpawnRefusal,
  noteHumanMessageToCto,
  type CtoLiveChild,
  type CtoSpawnFacts,
  type CtoSpawnRequest,
} from "./ctoSpawnGuard";
import { MAX_CONSECUTIVE_UNATTENDED_NUDGES, createCtoStallJudge, type CtoChildFacts } from "./ctoStallJudge";

/**
 * The CTO runaway guards: emergency circuit breakers that stop genuinely
 * unapproved spawn storms and stall-nudge loops across brain restarts.
 */

function memoryKv() {
  const store = new Map<string, string>();
  return {
    store,
    getJson: (key: string) => (store.has(key) ? JSON.parse(store.get(key)!) : null),
    setJson: (key: string, value: unknown) => { store.set(key, JSON.stringify(value)); },
  };
}

const CTO = "cto-1";
const HOUR = 60 * 60_000;
const T0 = Date.parse("2026-12-08T00:00:00.000Z");

const work = (title: string, extra: Partial<CtoSpawnRequest> = {}): CtoSpawnRequest => ({
  tool: "spawnChat",
  title,
  modelId: "openai/gpt-6.2-sol",
  readOnlyHelper: false,
  remote: false,
  ...extra,
});

const child = (index: number, extra: Partial<CtoLiveChild> = {}): CtoLiveChild => ({
  sessionId: `child-${index}`,
  title: `Story ${index}`,
  laneId: `lane-${index}`,
  startedAtMs: T0,
  readOnlyHelper: false,
  ...extra,
});

const facts = (extra: Partial<CtoSpawnFacts> = {}): CtoSpawnFacts => ({
  liveChildren: [],
  liveLanes: [],
  personAskedThisTurn: false,
  ...extra,
});

describe("CTO spawn guard", () => {
  it("caps live CTO work chats and read-only helpers separately", () => {
    const guard = createCtoSpawnGuard({ db: memoryKv(), now: () => T0 });
    const full = Array.from({ length: MAX_CONCURRENT_CTO_SPAWNS }, (_, i) => child(i));
    const blocked = guard.check({ ctoSessionId: CTO, request: work("New story"), facts: facts({ liveChildren: full, personAskedThisTurn: true }) });
    expect(blocked.allowed).toBe(false);
    if (blocked.allowed) return;
    expect(blocked.reason).toBe("concurrent_limit");
    // The refusal the tool returns: structured, and says not to work around it.
    const refusal = ctoSpawnRefusal(blocked);
    expect(refusal).toMatchObject({ success: false, blockedByGuard: true, guardReason: "concurrent_limit" });
    expect(refusal.error).toMatch(/Do not retry/);
    expect(refusal.error).toMatch(/daex new chat/);

    // A helper still fits beside full workers, up to its own cap.
    const helper = work("Read the logs", { readOnlyHelper: true });
    expect(guard.check({ ctoSessionId: CTO, request: helper, facts: facts({ liveChildren: full, personAskedThisTurn: true }) }).allowed).toBe(true);
    const helpers = Array.from({ length: MAX_CONCURRENT_CTO_HELPERS }, (_, i) => child(100 + i, { readOnlyHelper: true }));
    const tooMany = guard.check({ ctoSessionId: CTO, request: helper, facts: facts({ liveChildren: helpers, personAskedThisTurn: true }) });
    expect(tooMany.allowed ? null : tooMany.reason).toBe("helper_limit");
  });

  it("counts lanes the CTO made with createLane until a chat runs in them", () => {
    const db = memoryKv();
    const guard = createCtoSpawnGuard({ db, now: () => T0 });
    const lanes = Array.from({ length: MAX_CONCURRENT_CTO_SPAWNS }, (_, i) => ({ id: `bare-${i}`, name: `Lane ${i}`, createdAtMs: T0 }));
    for (const lane of lanes) {
      guard.recordSpawn({ ctoSessionId: CTO, request: work(lane.name, { tool: "createLane" }), unattended: false, laneId: lane.id });
    }
    const decision = guard.check({ ctoSessionId: CTO, request: work("One more"), facts: facts({ liveLanes: lanes, personAskedThisTurn: true }) });
    expect(decision.allowed ? null : decision.reason).toBe("concurrent_limit");
    // Archived lanes no longer count.
    expect(guard.check({ ctoSessionId: CTO, request: work("One more"), facts: facts({ liveLanes: [], personAskedThisTurn: true }) }).allowed).toBe(true);
  });

  it("refuses a second live chat with the same title instead of spawning a duplicate", () => {
    const guard = createCtoSpawnGuard({ db: memoryKv(), now: () => T0 + CTO_DUPLICATE_SPAWN_WINDOW_MS / 2 });
    const live = [child(1, { title: "Fix: login bug", startedAtMs: T0 })];
    const decision = guard.check({ ctoSessionId: CTO, request: work("fix login-bug"), facts: facts({ liveChildren: live, personAskedThisTurn: true }) });
    expect(decision.allowed ? null : decision.reason).toBe("duplicate");
    if (!decision.allowed) expect(decision.message).toContain("child-1");
    // An old one (outside the window) is not a duplicate.
    const later = createCtoSpawnGuard({ db: memoryKv(), now: () => T0 + CTO_DUPLICATE_SPAWN_WINDOW_MS + 60_000 });
    expect(later.check({ ctoSessionId: CTO, request: work("fix login-bug"), facts: facts({ liveChildren: live, personAskedThisTurn: true }) }).allowed).toBe(true);
  });

  it("exempts a usage-limit-blocked child from duplicate blocking only when replacing with a different instanceId", () => {
    const db = memoryKv();
    const guard = createCtoSpawnGuard({ db, now: () => T0 + CTO_DUPLICATE_SPAWN_WINDOW_MS / 2 });
    guard.recordSpawn({
      ctoSessionId: CTO,
      request: work("Fix: login bug", { instanceId: "claude-acct-1" }),
      unattended: false,
      laneId: "lane-1",
      sessionId: "child-1",
    });
    const blockedChild = child(1, {
      title: "Fix: login bug",
      startedAtMs: T0,
      instanceId: "claude-acct-1",
      usageLimitBlocked: true,
    });
    const healthyChild = child(2, {
      title: "Fix: login bug",
      startedAtMs: T0,
      instanceId: "claude-acct-1",
      usageLimitBlocked: false,
    });

    // Different account instance is allowed to replace the usage-limit-blocked child (even with matching state.spawns).
    const replacement = guard.check({
      ctoSessionId: CTO,
      request: work("fix login-bug", { instanceId: "claude-acct-2" }),
      facts: facts({ liveChildren: [blockedChild], personAskedThisTurn: true }),
    });
    expect(replacement.allowed).toBe(true);

    // Same account instance stays blocked.
    const sameAccount = guard.check({
      ctoSessionId: CTO,
      request: work("fix login-bug", { instanceId: "CLAUDE-ACCT-1" }),
      facts: facts({ liveChildren: [blockedChild], personAskedThisTurn: true }),
    });
    expect(sameAccount.allowed ? null : sameAccount.reason).toBe("duplicate");

    // Omitting instanceId stays blocked.
    const noAccount = guard.check({
      ctoSessionId: CTO,
      request: work("fix login-bug"),
      facts: facts({ liveChildren: [blockedChild], personAskedThisTurn: true }),
    });
    expect(noAccount.allowed ? null : noAccount.reason).toBe("duplicate");

    // A usage-limit-blocked child without an instanceId does not bypass the duplicate guard.
    const unattributedBlocked = child(3, {
      title: "Fix: login bug",
      startedAtMs: T0,
      usageLimitBlocked: true,
    });
    const unattributedDecision = guard.check({
      ctoSessionId: CTO,
      request: work("fix login-bug", { instanceId: "claude-acct-2" }),
      facts: facts({ liveChildren: [unattributedBlocked], personAskedThisTurn: true }),
    });
    expect(unattributedDecision.allowed ? null : unattributedDecision.reason).toBe("duplicate");

    // A healthy child with the same title still blocks even when a different instanceId is passed.
    const healthyBlocked = guard.check({
      ctoSessionId: CTO,
      request: work("fix login-bug", { instanceId: "claude-acct-2" }),
      facts: facts({ liveChildren: [healthyChild], personAskedThisTurn: true }),
    });
    expect(healthyBlocked.allowed ? null : healthyBlocked.reason).toBe("duplicate");
  });

  it("caps unattended spawns since the person's last message, across a restart, and resets only on a person's message", () => {
    const db = memoryKv();
    let nowMs = T0;
    const spawnOnce = (guard: ReturnType<typeof createCtoSpawnGuard>, index: number) => {
      const decision = guard.check({ ctoSessionId: CTO, request: work(`Story ${index}`), facts: facts() });
      if (decision.allowed) guard.recordSpawn({ ctoSessionId: CTO, request: work(`Story ${index}`), unattended: decision.unattended, sessionId: `s-${index}` });
      return decision;
    };
    noteHumanMessageToCto(db, CTO, nowMs);
    nowMs += HOUR; // well past the attended window
    const first = createCtoSpawnGuard({ db, now: () => nowMs });
    for (let i = 0; i < MAX_AUTONOMOUS_SPAWNS_SINCE_HUMAN; i += 1) {
      nowMs += 1_000;
      expect(spawnOnce(first, i).allowed).toBe(true);
    }
    // A brain restart: a new guard on the same store still refuses.
    const restarted = createCtoSpawnGuard({ db, now: () => nowMs });
    const blocked = spawnOnce(restarted, 99);
    expect(blocked.allowed ? null : blocked.reason).toBe("autonomous_burst_limit");

    // Another scout's suffixed store is untouched.
    const otherScout = createCtoSpawnGuard({ db: suffixedKv(db, ":bot-2"), now: () => nowMs });
    expect(spawnOnce(otherScout, 100).allowed).toBe(true);

    // The person writes: the count starts again.
    restarted.noteHumanMessage(CTO, nowMs);
    expect(spawnOnce(restarted, 101).allowed).toBe(true);
  });

  it("caps unattended spawns over a rolling day even when the person keeps writing", () => {
    const db = memoryKv();
    let nowMs = T0;
    const guard = createCtoSpawnGuard({ db, now: () => nowMs });
    let spawned = 0;
    for (let i = 0; spawned < MAX_AUTONOMOUS_SPAWNS_24H; i += 1) {
      if (i % 3 === 0) guard.noteHumanMessage(CTO, nowMs);
      nowMs += 11 * 60_000; // each spawn lands outside the attended window
      const decision = guard.check({ ctoSessionId: CTO, request: work(`Story ${i}`), facts: facts() });
      expect(decision.allowed).toBe(true);
      guard.recordSpawn({ ctoSessionId: CTO, request: work(`Story ${i}`), unattended: true, sessionId: `s-${i}` });
      spawned += 1;
    }
    // Attended spawns must not evict unattended timestamps out of the 24h cap.
    guard.noteHumanMessage(CTO, nowMs);
    for (let j = 0; j < 25; j += 1) {
      nowMs += 1_000;
      guard.recordSpawn({ ctoSessionId: CTO, request: work(`Attended ${j}`), unattended: false, sessionId: `a-${j}` });
    }
    guard.noteHumanMessage(CTO, nowMs);
    nowMs += 11 * 60_000;
    const blocked = guard.check({ ctoSessionId: CTO, request: work("Story x"), facts: facts() });
    expect(blocked.allowed ? null : blocked.reason).toBe("autonomous_daily_limit");
    // A turn the person asked for is not unattended.
    expect(guard.check({ ctoSessionId: CTO, request: work("Story x"), facts: facts({ personAskedThisTurn: true }) }).allowed).toBe(true);
  });
});

describe("CTO child report markers", () => {
  it("keep a delivered report across a restart until the child moves again", () => {
    const db = memoryKv();
    const botDb = suffixedKv(db, ":bot");
    const movedAt = new Date(T0).toISOString();
    recordCtoChildReportDelivered(botDb, { ctoSessionId: CTO, childSessionId: "child-1", childTurnId: "turn-1", reportedAtMs: T0 + 1_000 });
    expect(ctoChildReportRecorded(botDb, { ctoSessionId: CTO, childSessionId: "child-1", movedAt })).toBe(true);
    // Another CTO, another scout's store, a newer move or another turn: not reported.
    expect(ctoChildReportRecorded(botDb, { ctoSessionId: "cto-2", childSessionId: "child-1", movedAt })).toBe(false);
    expect(ctoChildReportRecorded(db, { ctoSessionId: CTO, childSessionId: "child-1", movedAt })).toBe(false);
    expect(ctoChildReportRecorded(botDb, { ctoSessionId: CTO, childSessionId: "child-1", movedAt: new Date(T0 + 2_000).toISOString() })).toBe(false);
    expect(ctoChildReportRecorded(botDb, { ctoSessionId: CTO, childSessionId: "child-1", childTurnId: "turn-2", movedAt })).toBe(false);
  });
});

describe("CTO stall judge unattended circuit breaker", () => {
  it("rechecks supervision after a takeover even when the judge cached the original parent link", async () => {
    const db = memoryKv();
    db.setJson("cto:stall-nudges:v1", []);
    const idle = new Date(Date.now() - 10 * 60_000).toISOString();
    const seeded = { sessionId: "worker", orchestrationParentSessionId: CTO, spawnKind: "subagent" } as AgentChatSessionSummary;
    let current = { ...seeded, spawnKind: "peer" } as AgentChatSessionSummary;
    let runsElsewhere = false;
    const wakes: string[] = [];
    const host = createCtoStallJudgeHost({
      db, logger: { info() {}, warn() {} },
      listCtoChats: async () => [{ sessionId: CTO } as AgentChatSessionSummary],
      listChats: async () => [seeded],
      loadedChat: () => null, loadedChatIds: () => [], pendingRequests: () => [],
      sessionRow: () => ({ lastActivityAt: idle, startedAt: idle }) as ReturnType<CtoStallJudgeHostDeps["sessionRow"]>,
      summary: async () => current,
      prForLane: () => null, childReportDelivered: () => false,
      idleStateUnknownHere: (id) => runsElsewhere && id === "worker", ctoBusy: () => false,
      defaultTitle: () => "Worker",
      wakeCto: async (id) => { wakes.push(id); },
    });
    try {
      await host.judge.checkNow();
      current = { ...seeded, orchestrationParentSessionId: "other" };
      await host.judge.checkNow();
      expect(wakes).toEqual([]);
      // Another brain runs the worker, or it moved: its idle time here says nothing.
      current = seeded;
      runsElsewhere = true;
      await host.judge.checkNow();
      expect(wakes).toEqual([]);
      runsElsewhere = false;
      await host.judge.checkNow();
      expect(wakes).toEqual([CTO]);
    } finally {
      host.judge.dispose();
    }
  });

  it("stops waking the CTO after the unattended cap, survives restart, and resumes when the person writes", async () => {
    const db = memoryKv();
    db.setJson("cto:stall-nudges:v1", []); // not a first run: no baseline pass
    let nowMs = T0;
    let next = 0;
    const children: CtoChildFacts[] = [];
    const idleChild = (): CtoChildFacts => {
      next += 1;
      return {
        sessionId: `child-${next}`,
        title: `Story ${next}`,
        lastActivityAt: new Date(nowMs - 10 * 60_000).toISOString(),
        turnStartedAt: null,
        lastTurnFailedAt: null,
        ended: false,
        turnActive: false,
        awaitingInput: false,
        pendingKind: null,
        pendingText: null,
        pendingSeenAt: null,
        quietOnPurpose: false,
        lastTurnReported: false,
        pr: null,
        lastWords: null,
      };
    };
    const wakes: string[] = [];
    const makeJudge = () => createCtoStallJudge({
      db,
      listCtoSessionIds: async () => [CTO],
      readChildren: async () => children,
      readNeedChild: async () => null,
      ctoBusy: () => false,
      wakeCto: async (_cto, text) => { wakes.push(text); },
      ctoParentOf: () => null,
      isCtoSession: () => false,
      now: () => nowMs,
      setTimer: () => null,
      clearTimer: () => {},
    });
    let judge = makeJudge();
    const pass = async () => {
      nowMs += 3 * HOUR; // past any backoff gap
      children.splice(0, children.length, idleChild());
      await judge.checkNow();
    };

    for (let i = 0; i < MAX_CONSECUTIVE_UNATTENDED_NUDGES - 1; i += 1) await pass();
    judge = makeJudge(); // a brain restart keeps the count
    await pass();
    expect(wakes).toHaveLength(MAX_CONSECUTIVE_UNATTENDED_NUDGES);

    await pass();
    await pass();
    expect(wakes).toHaveLength(MAX_CONSECUTIVE_UNATTENDED_NUDGES);

    // Persisted pause survives a restart too.
    judge = makeJudge();
    await pass();
    expect(wakes).toHaveLength(MAX_CONSECUTIVE_UNATTENDED_NUDGES);

    judge.noteHumanActivity(CTO);
    await pass();
    expect(wakes).toHaveLength(MAX_CONSECUTIVE_UNATTENDED_NUDGES + 1);
  });
});
