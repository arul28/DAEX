import { describe, expect, it } from "vitest";
import type { UsageSnapshot } from "../../../shared/types/usage";
import { ctoChildReportRecorded, recordCtoChildReportDelivered } from "./ctoChildReports";
import {
  CTO_ACTIVITY_LOG_CAP,
  MAX_AUTONOMOUS_SPAWNS_24H,
  MAX_AUTONOMOUS_SPAWNS_SINCE_HUMAN,
  MAX_CONCURRENT_CTO_HELPERS,
  MAX_CONCURRENT_CTO_SPAWNS,
  appendCtoActivity,
  createCtoSpawnGuard,
  ctoSpawnRefusal,
  getCtoActivityLog,
  noteHumanMessageToCto,
  type CtoLiveChild,
  type CtoSpawnFacts,
  type CtoSpawnRequest,
} from "./ctoSpawnGuard";
import { MAX_CONSECUTIVE_UNATTENDED_NUDGES, createCtoStallJudge, type CtoChildFacts } from "./ctoStallJudge";

/**
 * The CTO runaway guards: a CTO left alone must not fan out chats and lanes,
 * wake itself forever on stall nudges, or drain the person's weekly quota.
 * All state is in the kv store, so each case also holds across a brain
 * restart (a new guard or judge on the same store).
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
  provider: "codex",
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
  usage: null,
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
    const guard = createCtoSpawnGuard({ db: memoryKv(), now: () => T0 + HOUR });
    const live = [child(1, { title: "Fix: login bug", startedAtMs: T0 })];
    const decision = guard.check({ ctoSessionId: CTO, request: work("fix login-bug"), facts: facts({ liveChildren: live, personAskedThisTurn: true }) });
    expect(decision.allowed ? null : decision.reason).toBe("duplicate");
    if (!decision.allowed) expect(decision.message).toContain("child-1");
    // An old one (outside the window) is not a duplicate.
    const later = createCtoSpawnGuard({ db: memoryKv(), now: () => T0 + 7 * HOUR });
    expect(later.check({ ctoSessionId: CTO, request: work("fix login-bug"), facts: facts({ liveChildren: live, personAskedThisTurn: true }) }).allowed).toBe(true);
  });

  it("caps unattended spawns since the person's last message, across a restart, and resets only on a person's message", () => {
    const db = memoryKv();
    let nowMs = T0;
    const spawnOnce = (guard: ReturnType<typeof createCtoSpawnGuard>, index: number) => {
      const decision = guard.check({ ctoSessionId: CTO, request: work(`Story ${index}`), facts: facts() });
      if (decision.allowed) guard.recordSpawn({ ctoSessionId: CTO, request: work(`Story ${index}`), unattended: decision.unattended, sessionId: `s-${index}` });
      return decision;
    };
    noteHumanMessageToCto(db, "", CTO, nowMs);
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
    const otherScout = createCtoSpawnGuard({ db, kvSuffix: ":bot-2", now: () => nowMs });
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
    guard.noteHumanMessage(CTO, nowMs);
    nowMs += 11 * 60_000;
    const blocked = guard.check({ ctoSessionId: CTO, request: work("Story x"), facts: facts() });
    expect(blocked.allowed ? null : blocked.reason).toBe("autonomous_daily_limit");
    // A turn the person asked for is not unattended.
    expect(guard.check({ ctoSessionId: CTO, request: work("Story x"), facts: facts({ personAskedThisTurn: true }) }).allowed).toBe(true);
  });

  it("refuses an unattended spawn on an account whose weekly quota is nearly used up", () => {
    const usage = {
      windows: [
        { provider: "codex", windowType: "weekly", accountId: "codex:work", percentUsed: 91, resetsAt: "2026-12-10T00:00:00.000Z", resetsInMs: 0 },
        { provider: "codex", windowType: "five_hour", accountId: "codex:work", percentUsed: 10, resetsAt: "2026-12-08T05:00:00.000Z", resetsInMs: 0 },
      ],
      accounts: [{ id: "codex:work", provider: "codex", instanceId: "work", machines: [] }],
    } as unknown as UsageSnapshot;
    const guard = createCtoSpawnGuard({ db: memoryKv(), now: () => T0 });
    const blocked = guard.check({ ctoSessionId: CTO, request: work("Story", { instanceId: "work" }), facts: facts({ usage }) });
    expect(blocked.allowed ? null : blocked.reason).toBe("quota_low");
    if (!blocked.allowed) expect(blocked.message).toContain("9% left");
    // The person asked for it this turn: their call.
    expect(guard.check({ ctoSessionId: CTO, request: work("Story", { instanceId: "work" }), facts: facts({ usage, personAskedThisTurn: true }) }).allowed).toBe(true);
    // Another provider's quota is not this chat's.
    expect(guard.check({ ctoSessionId: CTO, request: work("Story", { provider: "claude" }), facts: facts({ usage }) }).allowed).toBe(true);
  });

  it("logs every spawn allowed and refused, bounded", () => {
    const db = memoryKv();
    const guard = createCtoSpawnGuard({ db, now: () => T0 });
    guard.recordSpawn({ ctoSessionId: CTO, request: work("Story 1"), unattended: true, laneId: "lane-1", sessionId: "s-1" });
    guard.check({ ctoSessionId: CTO, request: work("Story 1"), facts: facts({ liveChildren: [child(1, { title: "Story 1" })] }) });
    const log = guard.activityLog({ ctoSessionId: CTO });
    expect(log.map((entry) => [entry.kind, entry.reason ?? null])).toEqual([["spawn_allowed", null], ["spawn_blocked", "duplicate"]]);
    expect(log[0]).toMatchObject({ title: "Story 1", laneId: "lane-1", sessionId: "s-1", modelId: "openai/gpt-6.2-sol", unattended: true });

    for (let i = 0; i < CTO_ACTIVITY_LOG_CAP + 20; i += 1) appendCtoActivity(db, "", { atMs: T0 + i, ctoSessionId: CTO, kind: "stall_nudge" });
    const bounded = getCtoActivityLog(db, "");
    expect(bounded).toHaveLength(CTO_ACTIVITY_LOG_CAP);
    expect(bounded.at(-1)?.atMs).toBe(T0 + CTO_ACTIVITY_LOG_CAP + 19);
  });
});

describe("CTO child report markers", () => {
  it("keep a delivered report across a restart until the child moves again", () => {
    const db = memoryKv();
    const movedAt = new Date(T0).toISOString();
    recordCtoChildReportDelivered(db, ":bot", { ctoSessionId: CTO, childSessionId: "child-1", childTurnId: "turn-1", reportedAtMs: T0 + 1_000 });
    expect(ctoChildReportRecorded(db, ":bot", { ctoSessionId: CTO, childSessionId: "child-1", movedAt })).toBe(true);
    // Another CTO, another scout's store, a newer move or another turn: not reported.
    expect(ctoChildReportRecorded(db, ":bot", { ctoSessionId: "cto-2", childSessionId: "child-1", movedAt })).toBe(false);
    expect(ctoChildReportRecorded(db, "", { ctoSessionId: CTO, childSessionId: "child-1", movedAt })).toBe(false);
    expect(ctoChildReportRecorded(db, ":bot", { ctoSessionId: CTO, childSessionId: "child-1", movedAt: new Date(T0 + 2_000).toISOString() })).toBe(false);
    expect(ctoChildReportRecorded(db, ":bot", { ctoSessionId: CTO, childSessionId: "child-1", childTurnId: "turn-2", movedAt })).toBe(false);
  });
});

describe("CTO stall judge unattended circuit breaker", () => {
  it("stops waking the CTO after the unattended cap, logs the pause, and resumes when the person writes", async () => {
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
    expect(judge.unattendedNudges(CTO)).toEqual({ count: MAX_CONSECUTIVE_UNATTENDED_NUDGES, paused: false });

    await pass();
    await pass();
    expect(wakes).toHaveLength(MAX_CONSECUTIVE_UNATTENDED_NUDGES);
    expect(judge.unattendedNudges(CTO).paused).toBe(true);
    const log = getCtoActivityLog(db, "");
    expect(log.filter((entry) => entry.kind === "stall_nudge")).toHaveLength(MAX_CONSECUTIVE_UNATTENDED_NUDGES);
    expect(log.filter((entry) => entry.kind === "stall_nudges_paused")).toHaveLength(1);

    judge.noteHumanActivity(CTO);
    await pass();
    expect(wakes).toHaveLength(MAX_CONSECUTIVE_UNATTENDED_NUDGES + 1);
  });
});
