import { describe, expect, it } from "vitest";
import {
  AGENT_SPAWN_WINDOW_MS,
  MAX_AGENT_ACTIVE_FEATURE_LANES,
  MAX_AGENT_LANES_PER_HOUR,
  MAX_AGENT_SPAWN_DEPTH,
  MAX_AGENT_SPAWNS_PER_HOUR,
  MAX_LIVE_CHILDREN_PER_PARENT,
  MAX_LIVE_CHILDREN_PER_ROOT,
  checkAgentSpawn,
  createAgentLaneCreateGuard,
  createAgentSpawnBurstTracker,
  type AgentSpawnNode,
} from "./agentSpawnGuard";

// The guard is what stops agents from starting chats without end on any
// provider: these pin its limits through its one entry point.
describe("checkAgentSpawn", () => {
  const nowMs = Date.parse("2026-12-08T12:00:00.000Z");
  const check = (callerSessionId: string, nodes: AgentSpawnNode[], callerSpawnTimes: number[] = []) => {
    const parents = new Map(nodes.map((node) => [node.id, node.parentId]));
    return checkAgentSpawn({ callerSessionId, parentOf: (id) => parents.get(id) ?? null, nodes, callerSpawnTimes, nowMs });
  };

  it("allows spawns up to MAX_AGENT_SPAWN_DEPTH - 1 and refuses deeper recursion", () => {
    const chain: AgentSpawnNode[] = [];
    let parentId = "person";
    for (let depth = 1; depth <= MAX_AGENT_SPAWN_DEPTH - 1; depth += 1) {
      const id = `d${depth}`;
      chain.push({ id, parentId, live: true });
      parentId = id;
    }
    expect(check("person", chain)).toMatchObject({ ok: true, depth: 1 });
    expect(check(`d${MAX_AGENT_SPAWN_DEPTH - 2}`, chain)).toMatchObject({ ok: true, depth: MAX_AGENT_SPAWN_DEPTH - 1 });
    expect(check(`d${MAX_AGENT_SPAWN_DEPTH - 1}`, chain)).toMatchObject({ ok: false, reason: "depth" });
  });

  it("survives a loop in the parent links", () => {
    const loop: AgentSpawnNode[] = [
      { id: "a", parentId: "b", live: true },
      { id: "b", parentId: "a", live: true },
    ];
    expect(check("a", loop)).toMatchObject({ ok: true, depth: 2 });
  });

  it("refuses past the live children of one chat, and counts only live ones", () => {
    const live = Array.from({ length: MAX_LIVE_CHILDREN_PER_PARENT }, (_, index) => ({ id: `c${index}`, parentId: "person", live: true }));
    expect(check("person", live)).toMatchObject({ ok: false, reason: "live_children" });
    const settled = live.map((node, index) => (index === 0 ? { ...node, live: false } : node));
    expect(check("person", settled)).toMatchObject({ ok: true });
  });

  it("refuses past the live chats under one person's chat, across children", () => {
    const children: AgentSpawnNode[] = [
      { id: "lead-a", parentId: "person", live: false },
      { id: "lead-b", parentId: "person", live: false },
    ];
    const workers = Array.from({ length: MAX_LIVE_CHILDREN_PER_ROOT }, (_, index) => ({
      id: `w${index}`,
      parentId: index % 2 ? "lead-a" : "lead-b",
      live: true,
    }));
    expect(check("lead-a", [...children, ...workers])).toMatchObject({ ok: false, reason: "live_tree" });
  });

  it("refuses a burst of starts in the rolling hour, and forgets starts older than it", () => {
    const burst = Array.from({ length: MAX_AGENT_SPAWNS_PER_HOUR }, (_, index) => nowMs - index * 60_000);
    expect(check("person", [], burst)).toMatchObject({ ok: false, reason: "burst" });
    const old = burst.map((at) => at - AGENT_SPAWN_WINDOW_MS);
    expect(check("person", [], old)).toMatchObject({ ok: true });
  });

  it("counts in-flight project-wide lane creates so concurrent agents cannot overshoot the project ceiling", () => {
    const guard = createAgentLaneCreateGuard();
    const first = guard.reserve({ projectKey: "/repo", callerKey: "/repo\0chat-a", nowMs });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    // With 24 active feature lanes and 1 pending (self), the first caller fits.
    expect(first.reservation.checkProjectCapacity(MAX_AGENT_ACTIVE_FEATURE_LANES - 1)).toEqual({ ok: true });
    // A second concurrent agent sees the first reservation and is refused at 24 active.
    const second = guard.reserve({ projectKey: "/repo", callerKey: "/repo\0chat-b", nowMs });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.reservation.checkProjectCapacity(MAX_AGENT_ACTIVE_FEATURE_LANES - 1)).toMatchObject({
      ok: false,
      reason: "active_feature_lanes",
    });
    // Releasing both restores capacity cleanly.
    second.reservation.release();
    first.reservation.release();
    const retry = guard.reserve({ projectKey: "/repo", callerKey: "/repo\0chat-b", nowMs });
    expect(retry.ok).toBe(true);
    if (retry.ok) {
      expect(retry.reservation.checkProjectCapacity(MAX_AGENT_ACTIVE_FEATURE_LANES - 1)).toEqual({ ok: true });
      retry.reservation.release();
    }
  });

  it("keeps the hour's spawn and lane counts across a restart over the same store", () => {
    const values = new Map<string, unknown>();
    const db = {
      getJson: (key: string) => structuredClone(values.get(key) ?? null),
      setJson: (key: string, value: unknown) => { values.set(key, structuredClone(value)); },
    };
    const tracker = createAgentSpawnBurstTracker({ db });
    for (let index = 0; index < MAX_AGENT_SPAWNS_PER_HOUR; index += 1) tracker.note("chat-a", nowMs - index * 1_000);
    const lanes = createAgentLaneCreateGuard({ db });
    for (let index = 0; index < MAX_AGENT_LANES_PER_HOUR; index += 1) {
      const reserved = lanes.reserve({ projectKey: "/repo", callerKey: "/repo\0chat-a", nowMs });
      if (!reserved.ok) throw new Error(reserved.message);
      reserved.reservation.commit(nowMs);
    }

    // An app restart or update re-creates both over the same kv.
    const restartedTracker = createAgentSpawnBurstTracker({ db });
    expect(check("chat-a", [], restartedTracker.recent("chat-a", nowMs))).toMatchObject({ ok: false, reason: "burst" });
    expect(createAgentLaneCreateGuard({ db }).reserve({ projectKey: "/repo", callerKey: "/repo\0chat-a", nowMs }))
      .toMatchObject({ ok: false, reason: "lane_burst" });
    // The window still rolls: an hour later both are free again.
    expect(restartedTracker.recent("chat-a", nowMs + AGENT_SPAWN_WINDOW_MS)).toEqual([]);
  });
});
