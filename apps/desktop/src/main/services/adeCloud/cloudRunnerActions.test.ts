import { describe, expect, it, vi } from "vitest";
import { cloudCatalog } from "../../../../../account-directory/src/cloud/plans";
import type { CloudTierId } from "../../../../../account-directory/src/cloud/contract";
import { buildCloudRunnerActions, type CloudRunnerActionDeps } from "./cloudRunnerActions";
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
