import { describe, expect, it, vi } from "vitest";
import type { AdeCardPayload, AdeCardRead } from "../../../shared/adeCard";
import { CLOUD_TIER_REQUEST_CARD_VARIANT, cloudTierRequestOfCard } from "../../../shared/cloudTierRequest";
import { cloudCatalog } from "../../../../../account-directory/src/cloud/plans";
import { agent, person, setup } from "./cloudAgentActionsTestHarness";

describe("borrowed runner resize and move approvals", () => {
  const runnerBox = (overrides: Record<string, unknown> = {}) => ({
    instanceId: "inst_1",
    name: "runner box",
    machineKey: "mk_1",
    os: "linux",
    type: "box",
    shapeId: "2x4",
    hoursRate: 0,
    state: "running",
    resources: { cpu: 2, memoryGb: 4, diskGb: 8 },
    runnerChatId: "chat_1",
    ...overrides,
  });
  const useRunner = (env: ReturnType<typeof setup>, runner: Record<string, unknown>) => {
    env.deps.machines.list = (async () => ({
      state: "ok",
      runningCount: 1,
      machines: [runner],
      account: { hours: { state: "none" }, catalog: cloudCatalog({ pro: true, max: true }) },
    })) as never;
  };

  it("routes an explicit cross-kind borrowed runner resize to the tier change card without resizing", async () => {
    const env = setup({ level: "ask", answer: "yes" });
    const posted: AdeCardPayload[] = [];
    const store = new Map<string, AdeCardRead>();
    env.deps.approvals!.postCard = async (_chatId, card) => {
      posted.push(card);
      store.set(card.cardId, { card, personWroteSince: false });
    };
    env.deps.approvals!.readCards = async () => [...store.values()];
    const runner = runnerBox();
    useRunner(env, runner);

    const result = await env.actions.resize!({ machine: "runner box", size: "large", approval: agent } as never) as { requested: boolean };
    expect(result.requested).toBe(true);
    expect(env.ran).toEqual([]);
    expect(env.cards).toEqual([]);
    expect(posted).toHaveLength(1);
    expect(posted[0]!.variant).toBe(CLOUD_TIER_REQUEST_CARD_VARIANT);
    expect(posted[0]!.title).toMatch(/^Move /);
    expect(cloudTierRequestOfCard(posted[0]!, "chat_1")).toMatchObject({
      instanceId: "inst_1",
      fromSizeId: "small",
      toSizeId: "large",
      reason: expect.stringContaining("cloud.resize"),
    });

    // Full to Standard works too, including a lane-owned runner (no chat owner).
    Reflect.deleteProperty(runner, "runnerChatId");
    Object.assign(runner, { runnerLaneId: "lane_1", type: "vm", shapeId: "4x8", resources: { cpu: 4, memoryGb: 8, diskGb: 20 } });
    const back = await env.actions.resize!({ machine: "runner box", size: "small", reason: "Docker isn't needed", approval: agent } as never) as { requested: boolean; message: string };
    expect(back.requested).toBe(true);
    expect(back.message).toContain("standard computer");
    const moveCard = posted.find((card) => cloudTierRequestOfCard(card, "chat_1")?.toSizeId === "small");
    expect(moveCard?.title).toMatch(/^Move /);
    expect(cloudTierRequestOfCard(moveCard!, "chat_1")).toMatchObject({
      instanceId: "inst_1",
      fromSizeId: "large",
      toSizeId: "small",
      reason: "Docker isn't needed",
    });
    expect(env.ran).toEqual([]);
  });

  it("keeps the normal approval flow for a same-kind borrowed runner resize", async () => {
    const env = setup({ level: "ask", answer: "yes" });
    const posted: AdeCardPayload[] = [];
    env.deps.approvals!.postCard = async (_chatId, card) => { posted.push(card); };
    env.deps.approvals!.readCards = async () => [];
    useRunner(env, runnerBox());

    await env.actions.resize!({ machine: "runner box", size: "medium", approval: agent } as never);
    expect(env.cards).toEqual(['Resize "runner box" to Medium']);
    expect(env.ran).toEqual(["resize"]);
    expect(posted).toEqual([]);
  });

  it("moves a borrowed runner across kinds for the person through the existing server move when available", async () => {
    const env = setup({});
    useRunner(env, runnerBox());
    const startMove = vi.fn(async (id: string, input: Record<string, unknown>) => ({
      moveId: input.moveId,
      sourceInstanceId: id,
      sourceName: "runner box",
      targetInstanceId: "inst_2",
      targetMachineKey: "mk_2",
      to: input.to,
      sizeId: input.sizeId ?? null,
      shapeId: input.shapeId,
      state: "done",
      message: "Moved.",
      approvalUrl: null,
      error: null,
      sourceDeleted: true,
      projects: [],
      createdAt: 1,
      updatedAt: 2,
    }));
    const readMove = vi.fn();
    env.deps.lanes!.client = async () => ({ startMove, readMove }) as never;

    const answer = await env.actions.resize!({ machine: "runner box", size: "large", approval: person } as never) as { ok: boolean; message: string };
    expect(answer).toMatchObject({ ok: true, blocker: null });
    expect(answer.message).toContain("Moved");
    expect(env.ran).toEqual([]);
    expect(env.cards).toEqual([]);
    expect(startMove).toHaveBeenCalledTimes(1);
    expect(startMove.mock.calls[0]![0]).toBe("inst_1");
    expect(startMove.mock.calls[0]![1]).toEqual(expect.objectContaining({
      to: "full", shapeId: "vm-4x8", sizeId: "large", origin: "person", timing: "now",
    }));

    env.deps.lanes!.client = async () => ({}) as never;
    await expect(env.actions.resize!({ machine: "runner box", size: "large", approval: person } as never))
      .rejects.toThrow(/can't move a borrowed runner/i);
    expect(env.ran).toEqual([]);
  });

  it("fences busy borrowed runners and keeps cross-kind agent authorization without a chat", async () => {
    const env = setup({ level: "ask", answer: "yes" });
    const posted: AdeCardPayload[] = [];
    env.deps.approvals!.postCard = async (_chatId, card) => { posted.push(card); };
    env.deps.approvals!.readCards = async () => [];
    const runner = runnerBox({ runnerBusy: true });
    useRunner(env, runner);

    await expect(env.actions.resize!({ machine: "runner box", size: "medium", approval: agent } as never)).rejects.toThrow(/changing size/i);
    await expect(env.actions.resize!({ machine: "runner box", size: "large", approval: agent } as never)).rejects.toThrow(/changing size/i);
    await expect(env.actions.tier_request!({ machine: "runner box", size: "large", reason: "x", approval: agent } as never)).rejects.toThrow(/changing size/i);
    expect(posted).toEqual([]);
    expect(env.cards).toEqual([]);
    expect(env.ran).toEqual([]);

    Reflect.deleteProperty(runner, "runnerBusy");
    env.deps.approvals!.permissionLevel = () => "plan";
    await expect(env.actions.resize!({ machine: "runner box", size: "large", approval: agent } as never)).rejects.toMatchObject({ code: "cloud_declined" });
    for (const approval of [
      { by: "agent" as const, chatSessionId: null, automation: true },
      { by: "agent" as const, chatSessionId: null, viaAdeMcp: true },
    ]) {
      await expect(env.actions.resize!({ machine: "runner box", size: "large", approval } as never)).rejects.toMatchObject({ code: "cloud_declined" });
    }
    expect(posted).toEqual([]);
    expect(env.ran).toEqual([]);

    // A lane-owned computer still uses the lane's own move path, not this runner shortcut.
    const lane = setup({ level: "ask", answer: "yes" });
    await expect(lane.actions.resize!({ machine: "lane box", size: "large", approval: agent } as never))
      .rejects.toThrow(/moves to a new computer/i);
    expect(lane.cards).toEqual([]);
    expect(lane.ran).toEqual([]);
  });
});
