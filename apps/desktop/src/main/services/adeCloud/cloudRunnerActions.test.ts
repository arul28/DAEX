import { describe, expect, it, vi } from "vitest";
import { cloudCatalog } from "../../../../../account-directory/src/cloud/plans";
import type { CloudTierId } from "../../../../../account-directory/src/cloud/contract";
import type { AdeCardPayload, AdeCardRead } from "../../../shared/adeCard";
import { cloudTierRequestOfCard, CLOUD_TIER_REQUEST_CARD_VARIANT } from "../../../shared/cloudTierRequest";
import { buildCloudAgentActionsBundle, type CloudAgentActionDeps } from "./cloudAgentActions";
import { buildCloudRunnerActions, type CloudRunnerActionDeps } from "./cloudRunnerActions";
import { clearCloudRunnerMentionPreApprovals, recordCloudMentionPreApprovals } from "./cloudRunnerMentionApproval";
import { createCloudMachines } from "./cloudMachines";
import type { CloudProvider } from "./cloudProvider";
import { createCloudApiClient } from "../../../shared/cloudApiClient";

const CHAT = "chat_1";
const TIERS: CloudTierId[] = ["small", "medium", "large", "xlarge"];
const catalog = cloudCatalog({ pro: true, max: true });

/** This chat's running runner at a size of the server's, and the cards using it asks. */
function runnerAt(sizeId: string) {
  const size = catalog.sizes.find((entry) => entry.id === sizeId)!;
  const box = {
    instanceId: "r_1", machineKey: "mk_1", name: "Runner", os: "linux", state: "running", status: "running", runnerChatId: CHAT,
    type: size.type === "vm" ? "vm" : "box", resources: { cpu: size.cpu, memoryGb: size.memoryGb, diskGb: 8 },
  };
  const account = { hours: { state: "none" }, catalog };
  const cards: Array<{ deviceWork?: { asksItself?: boolean } | null }> = [];
  const { actions } = buildCloudRunnerActions({
    machines: {},
    readMachines: async () => ({ state: "ok", machines: [box], account }),
    api: () => null,
    approve: async (_approval: unknown, card: { deviceWork?: { asksItself?: boolean } | null }) => { cards.push(card); return { maker: null, choice: "confirm" }; },
    newComputerCheck: async () => account,
    outsideAgentCheck: async () => {},
    readDefaultTier: () => null,
    isOnCloudComputer: () => false,
  } as unknown as CloudRunnerActionDeps);
  const ensure = (args: Record<string, unknown>) =>
    actions.runner_ensure({ os: "linux", ...args, approval: { by: "agent", chatSessionId: CHAT } });
  return { ensure, cards };
}

// A chat keeps one Linux runner, and the size a command names is a minimum: a
// runner that isn't enough is refused before the work starts on it, and one
// that is enough is used, whatever its size is called.
describe("a chat's runner standing in for the size a command names", () => {
  it.each<[string, CloudTierId[]]>([
    ["c-2x4", ["small"]],
    ["c-4x8", ["small", "medium"]],
    ["c-4x16", ["small", "medium"]],
    ["c-4x32", ["small", "medium"]],
    ["vm-2x4", ["small"]],
    ["vm-2x8", ["small"]],
    ["vm-4x8", ["small", "medium", "large"]],
    ["vm-4x16", TIERS],
    ["vm-4x32", TIERS],
    ["vm-8x32", TIERS],
  ])("a %s runner stands in for %j", async (sizeId, enoughFor) => {
    const { ensure } = runnerAt(sizeId);
    const used: CloudTierId[] = [];
    for (const size of TIERS) {
      const answer = await ensure({ size }).then(() => null, (error: Error) => error.message);
      if (answer === null) used.push(size);
      else expect(answer).toContain(`before starting a ${size} runner`);
    }
    expect(used).toEqual(enoughFor);
  });

  it("covers every size the server has", () => {
    expect(catalog.sizes.map((size) => size.id).sort()).toEqual(["c-2x4", "c-4x16", "c-4x32", "c-4x8", "vm-2x4", "vm-2x8", "vm-4x16", "vm-4x32", "vm-4x8", "vm-8x32"]);
  });

  it("says a standard computer isn't a full one, not that it is smaller, when only that is missing", async () => {
    await expect(runnerAt("c-4x32").ensure({ size: "c-4x16" })).resolves.toBeDefined();
    await expect(runnerAt("c-4x16").ensure({ size: "vm-2x8" })).rejects.toThrow(/full computer/);
    await expect(runnerAt("c-4x32").ensure({ size: "large" })).rejects.toThrow("This chat already has a standard 4 CPU, 32 GB DAEX Cloud runner, which isn't a full computer like large.");
    await expect(runnerAt("vm-2x8").ensure({ size: "medium" })).rejects.toThrow("This chat already has a full 2 CPU, 8 GB DAEX Cloud runner, which is smaller than medium.");
  });

  // Android's card names a Large and its price; a runner that costs more asks for itself.
  it.each([["vm-2x8", undefined], ["vm-4x8", undefined], ["vm-4x16", true], ["vm-8x32", true]])("Android on a %s runner asks on its own card: %s", async (sizeId, asksItself) => {
    const { ensure, cards } = runnerAt(sizeId);
    await ensure({ deviceKind: "android" });
    expect(cards.map((card) => card.deviceWork?.asksItself)).toEqual([asksItself]);
  });
});

describe("stopping a borrowed runner before it starts", () => {
  const agent = { by: "agent", chatSessionId: CHAT };
  function setupRunner(options: {
    runners?: Array<{ instanceId: string; machineKey: string | null; os?: string; state: string; runnerChatId: string }>;
    waitForApproval?: () => Promise<void>;
    apiOverrides?: { startLaunch: (input: { launchId: string }) => Promise<unknown> };
  }) {
    const account = { hours: { state: "none" }, catalog };
    const boxes = options.runners ?? [];
    const ran: string[] = [];
    const launchPayloads: Array<{ launchId: string }> = [];
    const cancelledLaunches: string[] = [];
    const runnerDeps = {
      accountScope: () => "runner-test",
      machines: {
        run: async ({ action, instanceId }: { action: string; instanceId: string }) => {
          ran.push(`${action}:${instanceId}`);
          const box = boxes.find((candidate) => candidate.instanceId === instanceId);
          if (box && action === "wake") Object.assign(box, { machineKey: "key", state: "running" });
          return { ok: true };
        },
      },
      readMachines: async () => ({ state: "ok", machines: boxes, account }),
      permissionLevel: async () => "ask",
      approve: async () => {
        await options.waitForApproval?.();
        return { maker: null, choice: "confirm" };
      },
      newComputerCheck: async () => account,
      outsideAgentCheck: async () => {},
      readDefaultTier: () => null,
      api: () => ({
        startLaunch: async (payload: { launchId: string }, beforeSend?: () => void) => {
          beforeSend?.();
          launchPayloads.push(payload);
          if (options.apiOverrides) return options.apiOverrides.startLaunch(payload);
          boxes.push({ instanceId: "new", machineKey: "key", os: "linux", state: "running", runnerChatId: CHAT });
          return { launchId: payload.launchId, state: "done", instanceId: "new" };
        },
        cancelLaunch: async (id: string) => { cancelledLaunches.push(id); },
      }),
    } as unknown as CloudRunnerActionDeps;
    return { runnerDeps, actions: buildCloudRunnerActions(runnerDeps).actions, ran, launchPayloads, cancelledLaunches };
  }

  it("stops a pending runner across RPC bundles and lets a fresh start proceed before the old approval returns", async () => {
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    const env = setupRunner({
      waitForApproval: vi.fn().mockImplementationOnce(() => { asked.resolve(); return answer.promise; }),
    });
    const ensure = () => env.actions.runner_ensure({ os: "linux", approval: agent });
    const first = ensure();
    await asked.promise;
    const next = buildCloudRunnerActions(env.runnerDeps);
    await next.actions.runner_stop({ approval: agent });
    const retry = ensure();
    answer.resolve();
    await expect(first).rejects.toThrow(/stopp/i);
    await expect(retry).resolves.toMatchObject({ created: true });
    expect(env.launchPayloads).toHaveLength(1);
  });

  it("keeps a joined caller cancellable after the shared start finishes during its permission check", async () => {
    const permission = Promise.withResolvers<"ask">();
    const env = setupRunner({});
    const start = () => env.actions.runner_ensure({ os: "linux", approval: agent });
    const first = start();
    vi.spyOn(env.runnerDeps, "permissionLevel").mockReturnValueOnce(permission.promise);
    const joined = start();
    await expect(first).resolves.toMatchObject({ created: true });
    await buildCloudRunnerActions(env.runnerDeps).actions.runner_stop({ approval: agent });
    permission.resolve("ask");
    await expect(joined).rejects.toThrow(/stopp/i);
    expect(env.ran).toEqual(["sleep:new"]);
  });

  it("lets a targeted stop and fresh wake finish while the original permission check is pending", async () => {
    const permission = Promise.withResolvers<"ask">();
    const env = setupRunner({
      runners: [{ instanceId: "linux1", machineKey: null, state: "stopped", runnerChatId: "chat_1" }],
    });
    vi.spyOn(env.runnerDeps, "permissionLevel").mockReturnValueOnce(permission.promise);
    const start = () => env.actions.runner_ensure({ os: "linux", approval: agent });
    const pending = start();
    await env.actions.runner_stop({ instanceId: "linux1", approval: agent });
    const fresh = start();
    permission.resolve("ask");
    await expect(pending).rejects.toThrow(/stopp/i);
    await expect(fresh).resolves.toMatchObject({ woke: true });
    expect(env.ran).toEqual(["sleep:linux1", "wake:linux1"]);
  });

  it.each(["runner stop", "computer sleep"])("%s cancels only the selected runner's pending wake while another OS starts", async (via) => {
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    let count = 0;
    const env = setupRunner({
      runners: [{ instanceId: "mac1", machineKey: null, os: "mac", state: "stopped", runnerChatId: "chat_1" }],
      waitForApproval: () => { if (++count === 2) asked.resolve(); return answer.promise; },
    });
    const wake = env.actions.runner_ensure({ os: "mac", approval: agent });
    const create = env.actions.runner_ensure({ os: "linux", approval: agent });
    await asked.promise;
    // Declining a delete of the chat's computers must leave both starts pending.
    vi.spyOn(env.runnerDeps, "approve").mockRejectedValueOnce(new Error("declined"));
    await expect(env.actions.runner_stop({ delete: true, approval: agent })).rejects.toThrow("declined");
    if (via === "runner stop") {
      await env.actions.runner_stop({ instanceId: "mac1", approval: agent });
    } else {
      const machines = createCloudMachines({
        accountId: () => "runner-test",
        client: async () => ({
          sleepInstance: async (id: string) => { env.ran.push(`sleep:${id}`); return "sleeping"; },
        } as CloudProvider),
        removeAccountMachine: async () => {},
      });
      expect((await machines.run({ action: "sleep", instanceId: "mac1" })).ok).toBe(true);
    }
    answer.resolve();
    await expect(wake).rejects.toThrow(/stopp/i);
    await expect(create).resolves.toMatchObject({ os: "linux", created: true });
    expect(env.ran).toEqual(["sleep:mac1"]);
  });

  it.each(["wake", "joining", "done", "new wake", "refused sleep"])("keeps Sleep effective across a late %s response", async (stage) => {
    const sent = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    const box = { instanceId: "late1", machineKey: "key", state: "stopped", runnerChatId: CHAT };
    const waking = stage === "wake" || stage === "new wake";
    const env = setupRunner({
      runners: waking ? [box] : [],
      apiOverrides: {
        startLaunch: async ({ launchId }) => {
          sent.resolve();
          await reply.promise;
          return { launchId, state: stage === "refused sleep" ? "done" : stage, instanceId: box.instanceId, runner: { chatSessionId: CHAT, os: "linux" } };
        },
      },
    });
    const machines = createCloudMachines({
      accountId: () => "runner-test",
      client: async () => ({
        sleepInstance: async () => {
          env.ran.push("sleep");
          return stage === "refused sleep" && env.ran.length === 2 ? "updating" : "sleeping";
        },
        startInstance: async (_id: string, options?: { beforeSend?: () => void }) => {
          options?.beforeSend?.();
          env.ran.push("wake");
          if (env.ran.length === 1) { sent.resolve(); await reply.promise; }
          return "running";
        },
      } as unknown as CloudProvider),
      removeAccountMachine: async () => {},
    });
    env.runnerDeps.machines = machines;
    const first = env.actions.runner_ensure({ os: "linux", approval: agent });
    await sent.promise;
    if (waking) await env.actions.runner_stop({ approval: agent });
    else await machines.run({ action: "sleep", instanceId: box.instanceId });
    if (stage === "new wake") await machines.run({ action: "wake", instanceId: box.instanceId });
    reply.resolve();
    if (stage === "refused sleep") await expect(first).rejects.toMatchObject({ adeExpected: "user", cause: expect.any(Error) });
    else await expect(first).rejects.toMatchObject({ adeExpected: "user" });
    expect(env.ran).toEqual(waking ? ["wake", "sleep", stage === "new wake" ? "wake" : "sleep"] : ["sleep", "sleep"]);
    expect(env.cancelledLaunches).toEqual([]);
  });

  it.each(["lost reply", "launch_started", "other chat", "new wake"])("reconciles the owned launch after Stop during %s", async (race) => {
    const sent = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    const refreshing = Promise.withResolvers<void>();
    const renewed = Promise.withResolvers<void>();
    const env = setupRunner({});
    let launchId: string;
    env.runnerDeps.api = () => createCloudApiClient({
      baseUrl: "https://account.test",
      accessToken: async (options) => {
        if (options?.forceRefresh) { refreshing.resolve(); await renewed.promise; }
        return "token";
      },
      fetch: async (_url, init = {}) => {
        env.ran.push(init.method ?? "GET");
        if (init.method === "POST") {
          launchId = JSON.parse(String(init.body)).launchId;
          sent.resolve();
          await reply.promise;
          if (race === "lost reply") throw new Error("lost");
          return Response.json({ launchId, state: "joining", instanceId: "late" });
        }
        if (init.method === "DELETE") return race === "new wake"
          ? Response.json({ code: "account_token_stale" }, { status: 401 })
          : Response.json({ error: { code: "launch_started" } }, { status: 409 });
        return Response.json({ launchId, state: "done", instanceId: "late", runner: { chatSessionId: race === "other chat" ? "other" : CHAT, os: "linux" } });
      },
    });
    const start = env.actions.runner_ensure({ os: "linux", approval: agent });
    await sent.promise;
    await env.actions.runner_stop({ approval: agent });
    reply.resolve();
    if (race === "new wake") {
      await refreshing.promise;
      const machines = createCloudMachines({
        accountId: () => "runner-test",
        client: async () => ({
          startInstance: async (_id: string, options?: { beforeSend?: () => void }) => {
            options?.beforeSend?.();
            env.ran.push("wake");
            return "running";
          },
        } as unknown as CloudProvider),
        removeAccountMachine: async () => {},
      });
      await machines.run({ action: "wake", instanceId: "late" });
      renewed.resolve();
    }
    await expect(start).rejects.toMatchObject({ adeExpected: "user" });
    expect(env.ran).toEqual(race === "new wake" ? ["POST", "DELETE", "wake"]
      : ["POST", ...(race === "lost reply" ? [] : ["DELETE"]), "GET", ...(race === "other chat" ? [] : ["sleep:late"])]);
  });

  it("finishes late cleanup before a fresh wake even if a plan-mode request intervenes", async () => {
    const sent = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    const late = { instanceId: "late1", machineKey: "key", state: "running", runnerChatId: CHAT };
    const runners: typeof late[] = [];
    const env = setupRunner({
      runners,
      apiOverrides: {
        startLaunch: async ({ launchId }) => {
          sent.resolve();
          await reply.promise;
          runners.push(late);
          return { launchId, state: "done", instanceId: late.instanceId };
        },
      },
    });
    env.runnerDeps.machines = createCloudMachines({
      accountId: () => "runner-test",
      client: async () => ({
        sleepInstance: async () => { env.ran.push("sleep"); late.state = "stopped"; return "sleeping"; },
        startInstance: async () => { env.ran.push("wake"); late.state = "running"; return "running"; },
      } as unknown as CloudProvider),
      removeAccountMachine: async () => {},
    });
    const ensure = () => env.actions.runner_ensure({ os: "linux", approval: agent });
    const first = ensure();
    await sent.promise;
    await env.actions.runner_stop({ approval: agent });
    vi.spyOn(env.runnerDeps, "permissionLevel").mockResolvedValueOnce("plan");
    await expect(ensure()).rejects.toThrow(/plan mode/i);
    const fresh = ensure();
    reply.resolve();
    await expect(first).rejects.toMatchObject({ adeExpected: "user" });
    await expect(fresh).resolves.toMatchObject({ woke: true });
    expect(env.ran).toEqual(["sleep", "wake"]);
    expect(env.launchPayloads).toHaveLength(1);
  });

  it.each([
    { own: true, state: "making" }, { own: false, state: "making" },
    { own: true, state: "done" }, { own: false, state: "done" },
  ])("cleans up a late $state runner only if this request made it (own: $own)", async ({ own, state }) => {
    const sent = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    const env = setupRunner({
      apiOverrides: {
        startLaunch: async ({ launchId }) => {
          sent.resolve();
          await reply.promise;
          return { launchId: own ? launchId : "another-launch", state, instanceId: "late", runner: { chatSessionId: CHAT, os: "linux" } };
        },
      },
    });
    const start = env.actions.runner_ensure({ os: "linux", approval: agent });
    await sent.promise;
    await env.actions.runner_stop({ approval: agent });
    reply.resolve();
    await expect(start).rejects.toThrow(/stopp/i);
    expect(env.cancelledLaunches).toEqual(own && state === "making" ? [env.launchPayloads[0]!.launchId] : []);
    expect(env.ran).toEqual(own && state === "done" ? ["sleep:late"] : []);
  });
});

describe("shared lane runners", () => {
  const account = { hours: { state: "none" }, catalog };
  const agentFor = (chatSessionId: string) => ({ by: "agent" as const, chatSessionId });

  it("reuses one owned runner across a lane's chats and isolates personal and other-lane owners", async () => {
    const registerRunnerMembership = vi.fn(async (_chatId: string, _laneId: string) => {});
    const boxes = [
      { instanceId: "lane_r", machineKey: "mk_lane", name: "Lane Runner", os: "linux", state: "running", status: "running", runnerLaneId: "lane_a", runnerChatId: null, type: "box", resources: { cpu: 2, memoryGb: 4, diskGb: 8 } },
      { instanceId: "chat_r", machineKey: "mk_chat", name: "Chat Runner", os: "linux", state: "running", status: "running", runnerChatId: "chat_personal", type: "box", resources: { cpu: 2, memoryGb: 4, diskGb: 8 } },
    ];
    const ran: string[] = [];
    const { actions } = buildCloudRunnerActions({
      accountScope: () => "runner-lane-test-1",
      registerRunnerMembership,
      machines: { run: async ({ action, instanceId }: { action: string; instanceId: string }) => { ran.push(`${action}:${instanceId}`); return { ok: true }; } },
      readMachines: async () => ({ state: "ok", machines: boxes, account }),
      api: () => null,
      approve: async () => ({ maker: null, choice: "confirm" }),
      newComputerCheck: async () => account,
      outsideAgentCheck: async () => {},
      readDefaultTier: () => null,
      resolveRunnerLaneId: async (chat: string) => chat === "chat_personal" ? null : chat === "chat_a1" || chat === "chat_a2" ? "lane_a" : "lane_b",
    } as unknown as CloudRunnerActionDeps);

    await expect(actions.runner_ensure({ os: "linux", approval: agentFor("chat_a2") }))
      .resolves.toMatchObject({ instanceId: "lane_r", created: false, woke: false });
    await actions.runner_ensure({ os: "linux", approval: agentFor("chat_a2"), laneId: "spoofed" });
    await actions.runner_ensure({ os: "linux", approval: agentFor("chat_personal"), laneId: "lane_a" });
    expect(registerRunnerMembership.mock.calls).toEqual([["chat_a2", "lane_a"]]);
    expect(ran).toEqual([]);

    await expect(actions.runner_status({ approval: agentFor("chat_a2") }))
      .resolves.toEqual({ chatSessionId: "chat_a2", runners: [expect.objectContaining({ instanceId: "lane_r" })] });
    expect((await actions.runner_status({ approval: agentFor("chat_b1") })).runners).toEqual([]);
    expect((await actions.runner_status({ approval: agentFor("chat_personal") })).runners.map((runner) => runner.instanceId))
      .toEqual(["chat_r"]);

    const stopped = await actions.runner_stop({ approval: agentFor("chat_a2") });
    expect(stopped.stopped).toEqual(["lane_r"]);
    expect(ran).toEqual(["sleep:lane_r"]);
  });

  it("shares one in-flight lane start between two chats and cancels it from another chat in the lane", async () => {
    const launches: Array<Record<string, unknown>> = [];
    const boxes: Array<Record<string, unknown>> = [];
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    let approvals = 0;
    const { actions } = buildCloudRunnerActions({
      accountScope: () => "runner-lane-test-2",
      machines: { run: async () => ({ ok: true }) },
      readMachines: async () => ({ state: "ok", machines: boxes, account }),
      api: () => ({
        startLaunch: async (payload: Record<string, unknown>) => {
          launches.push(payload);
          boxes.push({
            instanceId: "shared_new", machineKey: "mk_new", name: "Runner", os: "linux", state: "running", status: "running",
            runnerLaneId: payload.runnerLaneId ?? null, runnerChatId: payload.runnerLaneId ? null : payload.chatSessionId,
            type: "box", resources: { cpu: 2, memoryGb: 4, diskGb: 8 },
          });
          return { launchId: payload.launchId, state: "done", instanceId: "shared_new" };
        },
        cancelLaunch: async () => ({}),
      }),
      approve: async () => {
        approvals += 1;
        if (approvals === 1) { asked.resolve(); await answer.promise; }
        return { maker: null, choice: "confirm" };
      },
      newComputerCheck: async () => account,
      outsideAgentCheck: async () => {},
      readDefaultTier: () => null,
      resolveRunnerLaneId: async () => "lane_a",
      runnerSetupKey: () => "node-tools",
    } as unknown as CloudRunnerActionDeps);

    const first = actions.runner_ensure({ os: "linux", approval: agentFor("chat_a1") });
    const second = actions.runner_ensure({ os: "linux", approval: agentFor("chat_a2") });
    await vi.waitFor(() => expect(approvals).toBe(1));
    await actions.runner_stop({ approval: agentFor("chat_a2") });
    answer.resolve();
    await expect(first).rejects.toThrow(/stopp/i);
    await expect(second).rejects.toThrow(/stopp/i);
    expect(launches).toEqual([]);

    const fresh = await actions.runner_ensure({ os: "linux", approval: agentFor("chat_a2") });
    expect(fresh).toMatchObject({ instanceId: "shared_new", created: true });
    expect(launches).toHaveLength(1);
    expect(launches[0]).toMatchObject({ runnerLaneId: "lane_a", setupKey: "node-tools" });
    expect(launches[0]).not.toHaveProperty("runnerChatId");
    await expect(actions.runner_ensure({ os: "linux", approval: agentFor("chat_a1") }))
      .resolves.toMatchObject({ instanceId: "shared_new", created: false, woke: false });
  });

  it("omits project origin for an explicit code:false screen-first ensure and keeps it for legacy calls", async () => {
    const launches: Array<Record<string, unknown>> = [];
    let boxes: Array<Record<string, unknown>> = [];
    let next = 0;
    const makeActions = (scope: string) => buildCloudRunnerActions({
      accountScope: () => scope,
      machines: { run: async () => ({ ok: true }) },
      readMachines: async () => ({ state: "ok", machines: boxes, account }),
      api: () => ({
        startLaunch: async (payload: Record<string, unknown>) => {
          launches.push(payload);
          const id = `inst_${++next}`;
          boxes.push({ instanceId: id, machineKey: `mk_${id}`, name: "Runner", os: "linux", state: "running", status: "running", runnerChatId: payload.chatSessionId, type: "box", resources: { cpu: 2, memoryGb: 4, diskGb: 8 } });
          return { launchId: payload.launchId, state: "done", instanceId: id };
        },
        cancelLaunch: async () => ({}),
      }),
      approve: async () => ({ maker: null, choice: "confirm" }),
      newComputerCheck: async () => account,
      outsideAgentCheck: async () => {},
      readDefaultTier: () => "small",
      projectOriginUrl: () => "https://github.com/acme/widgets.git",
    } as unknown as CloudRunnerActionDeps).actions;

    await makeActions("runner-code-test-1").runner_ensure({
      os: "linux",
      code: false,
      projectOrigin: "https://github.com/other/repo.git",
      approval: agentFor("chat_1"),
    });
    expect(launches[0]).not.toHaveProperty("projectOrigin");

    boxes = [];
    launches.length = 0;
    await makeActions("runner-code-test-2").runner_ensure({ os: "linux", approval: agentFor("chat_1") });
    expect(launches[0]).toMatchObject({ projectOrigin: "github.com/acme/widgets" });
  });

  it("routes a too-small owned runner through the existing tier_request card without deleting or resizing it", async () => {
    const box = {
      instanceId: "r_small", name: "DAEX Cloud", machineKey: "mk_small", os: "linux", type: "box", shapeId: "2x4",
      resources: { cpu: 2, memoryGb: 4, diskGb: 8 }, state: "running", status: "running", runnerChatId: "chat_1", hoursRate: 0,
    };
    const ran: string[] = [];
    const posted: AdeCardPayload[] = [];
    const store = new Map<string, AdeCardRead>();
    const makeBundle = (post: (chatId: string, card: AdeCardPayload) => Promise<void>, read: (chatId: string, variant: AdeCardPayload["variant"]) => Promise<AdeCardRead[]>) => {
      const deps = {
        machines: {
          list: async () => ({ state: "ok", machines: [box], account }),
          account: async () => account,
          run: async (action: { action: string }) => { ran.push(action.action); return { ok: true, message: "ok" }; },
          instanceMetadata: async () => ({}),
          recentInstances: () => [],
        },
        alwaysAllow: { read: async () => ({ alwaysAllow: [] }), update: async () => ({ alwaysAllow: [] }) },
        laneLaunch: () => null,
        approvals: {
          requestChatInput: async () => ({ decision: "decline", answers: {} }),
          permissionLevel: () => "full-auto",
          isAutomationRun: async () => false,
          runsInAutomation: async () => false,
          notice: () => {},
          postCard: post,
          readCards: read,
        },
        resolveRunnerLaneId: async () => null,
      } as unknown as CloudAgentActionDeps;
      return buildCloudAgentActionsBundle(deps).actions;
    };
    const readStore = async (_chatId: string, variant: AdeCardPayload["variant"]) =>
      [...store.values()].filter((entry) => entry.card.variant === variant);
    const actions = makeBundle(async (_chatId, card) => {
      posted.push(card);
      store.set(card.cardId, { card, personWroteSince: false });
    }, readStore);
    const approval = agentFor("chat_1");

    await expect(actions.runner_ensure({ os: "linux", size: "medium", reason: "needs more memory", approval }))
      .rejects.toThrow(/before starting a medium runner/i);
    expect(posted).toHaveLength(1);
    expect(cloudTierRequestOfCard(posted[0]!, "chat_1")).toMatchObject({
      instanceId: "r_small",
      toSizeId: "medium",
      reason: expect.stringContaining("needs more memory"),
    });
    expect(ran).toEqual([]);

    await expect(actions.runner_ensure({ os: "linux", size: "medium", reason: "still needs more memory", approval }))
      .rejects.toThrow(/before starting a medium runner/i);
    expect(new Set(posted.map((card) => card.cardId)).size).toBe(1);
    expect(ran).toEqual([]);

    const movePosted: AdeCardPayload[] = [];
    const moveActions = makeBundle(async (_chatId, card) => { movePosted.push(card); }, async () => []);
    await expect(moveActions.runner_ensure({ os: "linux", size: "vm-2x8", reason: "android", approval }))
      .rejects.toThrow(/before starting a vm-2x8 runner/i);
    expect(movePosted).toHaveLength(1);
    expect(movePosted[0]!.variant).toBe(CLOUD_TIER_REQUEST_CARD_VARIANT);
    expect(movePosted[0]!.title).toMatch(/^Move /);
    expect(cloudTierRequestOfCard(movePosted[0]!, "chat_1")).toMatchObject({ instanceId: "r_small", toSizeId: "vm-2x8" });
    expect(ran).toEqual([]);
  });

  it("fails closed when the lane owner cannot be resolved", async () => {
    const launches: unknown[] = [];
    const { actions } = buildCloudRunnerActions({
      accountScope: () => "runner-lane-test-fail-closed",
      machines: { run: async () => ({ ok: true }) },
      readMachines: async () => ({ state: "ok", machines: [], account }),
      api: () => ({ startLaunch: async (payload: unknown) => { launches.push(payload); throw new Error("unexpected launch"); } }),
      approve: async () => ({ maker: null, choice: "confirm" }),
      newComputerCheck: async () => account,
      outsideAgentCheck: async () => {},
      readDefaultTier: () => null,
      resolveRunnerLaneId: async () => { throw new Error("workspace membership unknown"); },
    } as unknown as CloudRunnerActionDeps);

    await expect(actions.runner_ensure({ os: "linux", approval: agentFor("chat_unknown") }))
      .rejects.toThrow("workspace membership unknown");
    await expect(actions.runner_status({ approval: agentFor("chat_unknown") }))
      .rejects.toThrow("workspace membership unknown");
    await expect(actions.runner_stop({ approval: agentFor("chat_unknown") }))
      .rejects.toThrow("workspace membership unknown");
    expect(launches).toEqual([]);
  });
});

describe("@cloud: mention pre-approval for borrowed runners", () => {
  const macOffer = {
    label: "Mac",
    cpu: 4,
    memoryGb: 16,
    driveGb: 20,
    creditMilliPerMinute: 500,
    stopAfterIdleMinutes: 5,
    startSeconds: { min: 60, max: 120 },
    summary: "macOS",
    keeps: "Keeps ~/drive.",
  };
  const paidCatalog = { ...catalog, mac: macOffer };
  const paidAccount = {
    plan: "paid",
    planId: "plus",
    hours: { state: "ok", left: 10, included: 50, extraAllowed: false },
    catalog: paidCatalog,
  };
  const agentFor = (chatSessionId: string) => ({ by: "agent" as const, chatSessionId });

  function makeBundle(options: {
    boxes?: Array<Record<string, unknown>>;
    account?: Record<string, unknown>;
    permissionLevel?: "ask" | "plan" | "full-auto";
    resolveRunnerLaneId?: (chatId: string) => Promise<string | null>;
  } = {}) {
    const boxes = options.boxes ?? [];
    const account = options.account ?? paidAccount;
    const asked: string[] = [];
    const notices: string[] = [];
    const ran: string[] = [];
    let nextId = 0;
    const deps = {
      accountScope: () => "mention-account",
      machines: {
        list: async () => ({ state: "ok", machines: boxes, account }),
        account: async () => account,
        run: async ({ action, instanceId }: { action: string; instanceId: string }) => {
          ran.push(`${action}:${instanceId}`);
          const box = boxes.find((candidate) => candidate.instanceId === instanceId);
          if (box && action === "wake") Object.assign(box, { state: "running", status: "running", machineKey: `mk_${instanceId}` });
          return { ok: true, message: "ok" };
        },
        instanceMetadata: async () => ({}),
        recentInstances: () => [],
      },
      alwaysAllow: { read: async () => ({ alwaysAllow: [] }), update: async () => ({ alwaysAllow: [] }) },
      lanes: {
        account: () => ({} as never),
        client: async () => ({} as never),
        api: () => ({
          startLaunch: async (payload: Record<string, unknown>) => {
            const id = `r_${++nextId}`;
            const isMac = payload.os === "mac";
            const shape = isMac
              ? undefined
              : catalog.sizes.find((entry) => entry.id === payload.shapeId || entry.tier === payload.sizeId)
                ?? catalog.sizes.find((entry) => entry.tier === "small")!;
            boxes.push({
              instanceId: id,
              machineKey: `mk_${id}`,
              name: isMac ? "DAEX Cloud Mac" : "DAEX Cloud",
              os: payload.os,
              state: "running",
              status: "running",
              runnerLaneId: payload.runnerLaneId ?? null,
              runnerChatId: payload.runnerLaneId ? null : payload.chatSessionId,
              type: isMac ? "mac" : shape?.type === "vm" ? "vm" : "box",
              ...(shape ? { shapeId: `${shape.cpu}x${shape.memoryGb}`, resources: { cpu: shape.cpu, memoryGb: shape.memoryGb, diskGb: 12 } } : {}),
            });
            return { launchId: payload.launchId, state: "done", instanceId: id };
          },
          cancelLaunch: async () => ({}),
        }),
      },
      approvals: {
        requestChatInput: async (req: { title: string }) => {
          asked.push(req.title);
          return { decision: "decline", answers: {} };
        },
        permissionLevel: () => options.permissionLevel ?? "ask",
        isAutomationRun: async () => false,
        runsInAutomation: async () => false,
        notice: (_chatId: string, msg: string) => notices.push(msg),
      },
      resolveRunnerLaneId: options.resolveRunnerLaneId ?? (async () => "lane_1"),
    } as unknown as CloudAgentActionDeps;
    return { actions: buildCloudAgentActionsBundle(deps).actions, boxes, asked, notices, ran };
  }

  it("pre-approves runner creation and subsequent idle re-wakes for explicit human @cloud:linux?size=medium and @cloud:mac mentions across a lane", async () => {
    clearCloudRunnerMentionPreApprovals();
    try {
      const recorded = recordCloudMentionPreApprovals({ account: "mention-account",
        chatSessionId: "chat_lead",
        laneId: "lane_1",
        text: "Run the build on @cloud:linux?size=medium and verify on @cloud:mac",
      });
      expect(recorded.map((g) => g.token)).toEqual(["@cloud:linux?size=medium", "@cloud:mac"]);

      const env = makeBundle();
      const createdLinux = await env.actions.runner_ensure({ os: "linux", size: "medium", approval: agentFor("chat_lead") });
      expect(createdLinux).toMatchObject({ os: "linux", size: "medium", created: true });
      expect(env.asked).toEqual([]);
      expect(env.notices.some((n) => n.includes("@cloud:linux?size=medium"))).toBe(true);

      // Runner goes idle and sleeps; a sibling chat in the same lane wakes it without --size and without a card.
      env.boxes[0]!.state = "stopped";
      env.boxes[0]!.status = "stopped";
      env.boxes[0]!.machineKey = null;
      const wokeLinux = await env.actions.runner_ensure({ os: "linux", approval: agentFor("chat_subagent") });
      expect(wokeLinux).toMatchObject({ os: "linux", woke: true });
      expect(env.asked).toEqual([]);

      // Mac creation & re-wake are also pre-approved.
      const createdMac = await env.actions.runner_ensure({ os: "mac", approval: agentFor("chat_lead") });
      expect(createdMac).toMatchObject({ os: "mac", created: true });
      env.boxes[1]!.state = "stopped";
      env.boxes[1]!.status = "stopped";
      env.boxes[1]!.machineKey = null;
      const wokeMac = await env.actions.runner_ensure({ os: "mac", approval: agentFor("chat_subagent") });
      expect(wokeMac).toMatchObject({ os: "mac", woke: true });
      expect(env.asked).toEqual([]);

      // Delete is never pre-approved by a mention.
      await expect(env.actions.runner_stop({ delete: true, approval: agentFor("chat_lead") })).rejects.toThrow(/said no/i);
      expect(env.asked).toHaveLength(1);
    } finally {
      clearCloudRunnerMentionPreApprovals();
    }
  });

  it("enforces size/OS ceilings, rejects non-human mentions, and keeps plan-mode and out-of-hours gates", async () => {
    clearCloudRunnerMentionPreApprovals();
    try {
      // Non-human, relayed, automation, guest, and remoteMcp text must never record pre-approvals.
      for (const metadata of [
        { agentRelay: { fromSessionId: "c0" } },
        { automationRun: { ruleId: "r1" } },
        { scheduledWake: { scheduleId: "s1", kind: "cron" as const } },
        { hostContinuation: { reason: "cto_child_report" as const } },
        { sentBy: { kind: "chat" as const, id: "c0" } },
        { author: { kind: "guest" as const, id: "g1" } },
        { plainPrompt: true as const },
        { remoteMcp: { appName: "ext" } },
      ]) {
        expect(recordCloudMentionPreApprovals({ account: "mention-account",
          chatSessionId: "chat_relayed",
          laneId: "lane_relayed",
          text: "Use @cloud:linux?size=medium and @cloud:mac",
          metadata: metadata as never,
        })).toEqual([]);
      }
      // A size DAEX doesn't know asks for nothing.
      expect(recordCloudMentionPreApprovals({ account: "mention-account",
        chatSessionId: "chat_auto",
        laneId: "lane_auto",
        text: "Run on @cloud:linux?size=huge",
      })).toEqual([]);

      // Human @cloud:linux?size=medium does NOT pre-approve large, mac, or another lane.
      recordCloudMentionPreApprovals({ account: "mention-account",
        chatSessionId: "chat_med",
        laneId: "lane_med",
        text: "Use @cloud:linux?size=medium",
      });
      const env = makeBundle({ resolveRunnerLaneId: async (id) => (id === "chat_other" ? "lane_other" : "lane_med") });
      await expect(env.actions.runner_ensure({ os: "linux", size: "large", approval: agentFor("chat_med") })).rejects.toThrow(/closed the question/i);
      await expect(env.actions.runner_ensure({ os: "mac", approval: agentFor("chat_med") })).rejects.toThrow(/said no/i);
      await expect(env.actions.runner_ensure({ os: "linux", size: "medium", approval: agentFor("chat_other") })).rejects.toThrow(/closed the question/i);
      expect(env.asked).toHaveLength(3);

      // Plan mode still refuses even with a valid mention pre-approval.
      const planEnv = makeBundle({ permissionLevel: "plan", resolveRunnerLaneId: async () => "lane_med" });
      await expect(planEnv.actions.runner_ensure({ os: "linux", size: "medium", approval: agentFor("chat_med") })).rejects.toThrow(/plan mode/i);

      // Out of hours still refuses even with a valid mention pre-approval.
      const brokeEnv = makeBundle({
        account: { ...paidAccount, hours: { state: "zero", left: 0, included: 50, extraAllowed: false } },
        resolveRunnerLaneId: async () => "lane_med",
      });
      await expect(brokeEnv.actions.runner_ensure({ os: "linux", size: "medium", approval: agentFor("chat_med") })).rejects.toThrow(/credits|hours/i);
    } finally {
      clearCloudRunnerMentionPreApprovals();
    }
  });
});
