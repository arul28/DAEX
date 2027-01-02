import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotCallError, createBotHostRouter, type BotHostRouterDeps } from "./botHostRouter";
import { expectedErrorKind } from "../../../../desktop/src/shared/expectedError";
import { projectCtoBotId } from "./botMigration";
import { cloudMoveSendRefusal } from "../power/cloudMoveMark";
import { getSessionInputOrigin } from "../../../../desktop/src/main/services/chat/sessionInputOrigins";
import {
  configureExternalChatStore,
  setExternalParentRouter,
  spawnDeliveryKey,
} from "../../../../desktop/src/main/services/chat/externalChats";
import { resolveAdeLayout } from "../../../../desktop/src/shared/adeLayout";
import { createCrossScopeChats } from "../chat/crossScopeChats";
import type { BotHome, BotId } from "../../../../desktop/src/shared/types/bots";

const HERE = "device-here";
const THERE = "device-there";
const SCOUT = "bot_aaaaaaaaaaaaaaaaaaaaaaaaaa" as BotId;
const ORIGIN = "git@github.com:acme/app.git";
const CTO = projectCtoBotId({ origin: ORIGIN, deviceId: HERE, projectId: "project-app" })!;
const at = "2026-12-03T00:00:00.000Z";

const machineHome = (deviceId: string): BotHome => ({ kind: "machine", deviceId, name: deviceId === HERE ? "Studio" : "Mac mini", chosenAt: at });
const cloudHome = (ids: { instanceId: string | null; deviceId: string | null; machineKey: string | null }): BotHome =>
  ({ kind: "cloud", ...ids, name: "DAEX Cloud", chosenAt: at }) as BotHome;

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

type ChatFake = Record<string, (...args: never[]) => unknown>;

function setup(
  rows: { id: BotId; kind?: "bot" | "cto"; home: BotHome | null; deleted?: boolean; createdBy?: { kind: "person" } | { kind: "bot"; botId: BotId }; status?: { sessionId: string; homeDeviceId?: string; texts?: true } }[],
  chat: ChatFake | null = null,
  options: { cloudApi?: unknown; stateDir?: string; projects?: BotHostRouterDeps["projects"]; texts?: BotHostRouterDeps["texts"]; moveRefusal?: BotHostRouterDeps["moveRefusal"] } = {},
) {
  const bots = new Map(rows.filter((row) => !row.deleted).map((row) => [row.id, {
    id: row.id,
    kind: row.kind ?? (row.id.startsWith("cto_") ? "cto" : "bot"),
    name: row.id.startsWith("cto_") ? "App CTO" : "Atlas",
    home: row.home,
    project: row.id.startsWith("cto_") ? { origin: ORIGIN, name: "app" } : null,
    createdAt: at,
    createdBy: row.createdBy ?? { kind: "person" },
    status: row.status ?? null,
  }]));
  const deleted = new Set(rows.filter((row) => row.deleted).map((row) => row.id));
  const registry = {
    synced: vi.fn(async () => true),
    available: () => true,
    get: (id: BotId) => bots.get(id) ?? null,
    isDeleted: (id: BotId) => deleted.has(id),
    canonicalId: (id: BotId) => id,
    read: () => ({ bots: [...bots.values()], deleted: [], skipped: [] }),
    onChange: vi.fn((_listener: () => void) => () => {}),
    write: vi.fn(async (_writes: unknown[]) => {}),
  };
  const bridgeCall = vi.fn(async (input: { machine: string; params?: Record<string, unknown> }) => ({ result: { from: input.machine } }));
  const scopesGet = vi.fn(async () => { throw new Error("no project runtime in this test"); });
  const stateDir = options.stateDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "ade-bot-router-"));
  dirs.push(stateDir);
  const hostScout = vi.fn(async () => {
    if (!chat) throw new Error("no bots scope runtime in this test");
    return { runtime: { agentChatService: chat, workspaceRoot: stateDir, projectRoot: stateDir }, set: {} };
  });
  const router = createBotHostRouter({
    registry: registry as unknown as BotHostRouterDeps["registry"],
    // This machine has the app's checkout.
    projects: options.projects ?? { list: () => [{ projectId: "project-app", rootPath: "/p/app", displayName: "app", gitOriginUrl: ORIGIN, lastOpenedAt: 1 }] },
    scopes: { get: scopesGet as never, getIfBooted: () => null },
    botsScope: () => ({ hostScout, laneId: async () => "lane-1" }) as never,
    localDeviceId: () => HERE,
    localMachineKey: () => "machine-here",
    cloudInstanceId: () => null,
    crossScopeChats: () => null,
    machineBridge: async () => ({
      call: bridgeCall as never,
      listAccountMachines: async () => [
        { machineKey: "machine-there", deviceId: THERE, name: "Mac mini", online: true },
        { machineKey: "machine-cloud", deviceId: "device-cloud", name: "DAEX Cloud", online: false },
      ],
    }),
    cloudApi: async () => (options.cloudApi ?? null) as never,
    serverVersion: "test",
    ...(options.texts ? { texts: options.texts } : {}),
    ...(options.moveRefusal ? { moveRefusal: options.moveRefusal } : {}),
    stateDir,
    logger: { info: () => {}, warn: () => {} } as never,
  });
  return { router, bridgeCall, scopesGet, hostScout, stateDir, registry, bots, deleted };
}

describe("where a scout's calls go", () => {
  it.each([
    ["a scout homed on this machine", SCOUT, machineHome(HERE), { kind: "local", host: "bots" }],
    ["a scout homed on another machine", SCOUT, machineHome(THERE), { kind: "machine" }],
    ["a scout with no home", SCOUT, null, { kind: "no_home" }],
    ["a machine home keyed before the sync device id changed", SCOUT, machineHome("machine-here"), { kind: "local", host: "bots" }],
    ["a scout on a pending cloud computer (no ids yet)", SCOUT, cloudHome({ instanceId: "i-1", deviceId: null, machineKey: null }), { kind: "cloud" }],
    ["a scout on a cloud computer that is another machine", SCOUT, cloudHome({ instanceId: "i-1", deviceId: "device-cloud", machineKey: "machine-cloud" }), { kind: "cloud" }],
    ["a scout on a cloud computer this machine is (by machine key)", SCOUT, cloudHome({ instanceId: "i-9", deviceId: null, machineKey: "machine-here" }), { kind: "local", host: "bots" }],
    // A project's CTO homed elsewhere goes to its home, even with a checkout here.
    ["a project CTO homed on another machine", CTO, machineHome(THERE), { kind: "machine" }],
    ["a project CTO homed here", CTO, machineHome(HERE), { kind: "local", host: "project", projectId: "project-app" }],
    ["a project CTO with no home and a checkout here", CTO, null, { kind: "local", host: "project", projectId: "project-app" }],
  ])("%s", (_label, id, home, expected) => {
    const { router } = setup([{ id, home }]);
    expect(router.resolve(id)).toMatchObject(expected);
  });

  // Opening a project makes its `cto` folder, so a memory that never came would look whole.
  it("says a project CTO's memory didn't come with a move, also once its project is open", async () => {
    const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ade-moved-lead-"));
    dirs.push(rootPath);
    const memoryDir = path.join(resolveAdeLayout(rootPath).adeDir, "cto");
    const { router, scopesGet } = setup([{ id: CTO, home: machineHome(THERE) }], null, {
      projects: { list: () => [{ projectId: "project-app", rootPath, displayName: "app", gitOriginUrl: ORIGIN, lastOpenedAt: 1 }] },
    });
    scopesGet.mockImplementation((async () => {
      fs.mkdirSync(memoryDir, { recursive: true });
      return { runtime: { projectRoot: rootPath, agentChatService: {} } };
    }) as never);

    fs.mkdirSync(memoryDir, { recursive: true });
    expect((await router.openMovedScout(CTO)).memoryDir).toBe(memoryDir);
    fs.rmSync(memoryDir, { recursive: true });
    expect((await router.openMovedScout(CTO)).memoryDir).toBeNull();
  });

  it("refuses a deleted or unknown scout, even a project CTO whose checkout is here", () => {
    const { router } = setup([{ id: CTO, home: null, deleted: true }]);
    expect(router.resolve(CTO)).toMatchObject({ kind: "deleted" });
    expect(router.resolve("bot_zzzzzzzzzzzzzzzzzzzzzzzzzz" as BotId)).toMatchObject({ kind: "unknown" });
  });

  it("runs a call for a scout homed elsewhere only on its home, never here", async () => {
    const { router, bridgeCall, scopesGet, hostScout } = setup([
      { id: SCOUT, home: machineHome(THERE) },
      { id: CTO, home: machineHome(THERE) },
    ]);
    for (const botId of [SCOUT, CTO]) {
      await expect(router.port.call({ botId, method: "getState" })).resolves.toEqual({ from: "machine-there" });
      // A client's call to this brain is refused, so it goes to the home itself.
      await expect(router.call({ botId, method: "getState" }, { role: "cto", userClient: true, remoteBrain: false }))
        .rejects.toMatchObject({ code: "bot_not_hosted_here" });
    }
    expect(bridgeCall.mock.calls.map(([input]) => [input.machine, input.params?.botId])).toEqual([["machine-there", SCOUT], ["machine-there", CTO]]);
    expect(scopesGet).not.toHaveBeenCalled();
    expect(hostScout).not.toHaveBeenCalled();
  });

  it.each(["deleted", "moved"])("refreshes a refused route once when the scout was %s", async (change) => {
    const { router, bridgeCall, registry, bots, deleted } = setup([{ id: SCOUT, home: machineHome(THERE) }]);
    const { createMachineConnectionPool } = await import("../account/machineBridge");
    const pool = createMachineConnectionPool({
      poolId: "scout-test", pairedStoreFile: "unused", deviceName: () => "Studio",
      initializeParams: () => ({}), appVersion: "test",
      who: "agent", requestNoun: "call", logPrefix: "test",
    });
    // Exercise the real bridge wrapper, which carries the wire refusal as cause.
    bridgeCall.mockImplementationOnce(async () => {
      const peer = { machineKey: "machine-there", name: "Mac mini" } as Parameters<typeof pool.request>[0];
      const entry = {
        hostDeviceId: THERE, machineKey: peer.machineKey, capabilities: null, projects: null,
        idleTimer: null, inFlight: 0, heartbeat: null,
        client: {
          call: async () => { throw Object.assign(new Error("Moved"), { code: "bot_not_hosted_here" }); },
          isClosed: () => false,
        } as unknown as Parameters<typeof pool.request>[1]["client"],
      };
      try {
        await pool.request(peer, entry, "bots.call", "bots.call", {}, 5000);
        throw new Error("Expected a refusal");
      } finally {
        if (entry.idleTimer) clearTimeout(entry.idleTimer);
      }
    });
    registry.synced.mockImplementationOnce(async () => {
      if (change === "deleted") deleted.add(SCOUT);
      else bots.get(SCOUT)!.home = cloudHome({ instanceId: "i-1", deviceId: "device-cloud", machineKey: "machine-cloud" });
      return true;
    });
    const result = router.port.call({ botId: SCOUT, method: "getState" });
    if (change === "deleted") await expect(result).rejects.toMatchObject({ code: "bot_deleted" });
    else await expect(result).resolves.toEqual({ from: "machine-cloud" });
    expect(registry.synced).toHaveBeenCalledTimes(1);
    expect(bridgeCall).toHaveBeenCalledTimes(change === "deleted" ? 1 : 2);
  });

  it("sends nothing to an offline home and never falls back to this machine", async () => {
    const { router, bridgeCall, scopesGet, hostScout } = setup([{ id: SCOUT, home: cloudHome({ instanceId: "i-1", deviceId: "device-cloud", machineKey: "machine-cloud" }) }]);
    // A read never wakes a resting cloud computer; this machine never answers for it.
    await router.port.call({ botId: SCOUT, method: "getState" });
    expect(bridgeCall).toHaveBeenCalledWith(expect.objectContaining({ machine: "machine-cloud", wake: false }));
    const offline = setup([{ id: SCOUT, home: { ...machineHome(THERE), deviceId: "device-gone" } }]);
    await expect(offline.router.port.call({ botId: SCOUT, method: "getState" })).rejects.toMatchObject({ code: "home_offline" });
    expect(offline.bridgeCall).not.toHaveBeenCalled();
    expect([scopesGet, hostScout, offline.scopesGet, offline.hostScout].every((fn) => fn.mock.calls.length === 0)).toBe(true);
  });
});

// A repository renamed on GitHub and cloned again: two folders, and one CTO
// whose saved notes a second CTO would overwrite.
describe("a repository with two folders here has one CTO", () => {
  it.each([
    { lives: "in the main folder", main: "old", notes: ["old", "new"], expected: "old" },
    { lives: "in the only folder whose CTO has notes, though another is main", main: "new", notes: ["old"], expected: "old" },
    { lives: "where it was, after another folder became main", main: "new", holds: "old", notes: ["old", "new"], expected: "old" },
    { lives: "in the folder that is left, after its own was deleted", main: "old", holds: "old", notes: ["old"], gone: "old", expected: "new" },
  ])("it lives $lives", async ({ main, notes, holds, gone, expected }) => {
    for (const order of [["old", "new"], ["new", "old"]]) {
      const folders = ["old", "new"].map((id, index) => ({
        projectId: id, rootPath: `/p/${id}`, displayName: id, gitOriginUrl: ORIGIN, lastOpenedAt: index,
        isMain: id === main, holdsCto: id === holds,
      }));
      const { router } = setup([{ id: CTO, home: machineHome(HERE) }], null, {
        projects: {
          list: () => folders,
          setHoldsCto: (links) => {
            for (const link of links) folders.find((folder) => folder.projectId === link.projectId)!.holdsCto = link.holdsCto;
          },
          folderGone: async (folder) => folder.rootPath === `/p/${gone}`,
          hasCtoNotes: (folder) => notes.some((id) => folder.rootPath === `/p/${id}`),
        },
      });
      for (const id of order) if (id !== gone) await router.claimCtoFolder(CTO, id);

      expect(router.resolve(CTO)).toMatchObject({ kind: "local", projectId: expected });
      expect(router.ctoInOtherFolder(CTO, expected)).toBeNull();
      expect(router.ctoInOtherFolder(CTO, expected === "old" ? "new" : "old")).toEqual({ rootPath: `/p/${expected}` });
    }
  });
});

describe("a new scout's first message", () => {
  /** A scout chat on this machine: what lands in it, and who it says sent it (an ask carries its asker as `sentBy`). */
  function scoutChat() {
    const landed: Array<{ text: string; sentBy: unknown }> = [];
    const chat = {
      listBotSessions: async () => [{ sessionId: "chat-1" }],
      readTranscript: async () => landed.map((entry) => ({ role: "user", text: entry.text })),
      ensureIdentitySession: async () => ({ id: "chat-1" }),
      sendMessage: async (args: { text: string; metadata?: { sentBy?: unknown } }) => {
        landed.push({ text: args.text, sentBy: args.metadata?.sentBy ?? null });
      },
      acceptBotAsk: async (ask: { text: string; requestId: string; from: { kind: string; botId?: string } }) => {
        landed.push({ text: ask.text, sentBy: { kind: ask.from.kind, ...(ask.from.botId ? { botId: ask.from.botId } : {}) } });
        return { accepted: true, requestId: ask.requestId, delivery: "live" };
      },
    };
    return { chat: chat as unknown as ChatFake, landed };
  }
  const MAKER = "bot_mmmmmmmmmmmmmmmmmmmmmmmmmm" as BotId;
  const person = { role: "cto" as const, userClient: true, remoteBrain: false };
  const agent = { role: "cto" as const, userClient: false, remoteBrain: false };
  const startAsk = (botId: BotId) => ({
    botId, text: "Watch the login PR.", requestId: `start-${botId}`, hops: 0,
    from: { kind: "chat", sessionId: null, machineKey: "machine-there" }, replyTo: null,
  });

  it("is the person's own message only from their client's startScout; an ask with the start id stays an ask", async () => {
    // A fresh person-made scout: an ask under the reserved id, from any caller, arrives as an ask (sentBy set).
    const asked = scoutChat();
    const { router } = setup([{ id: SCOUT, home: machineHome(HERE) }], asked.chat);
    await router.call({ botId: SCOUT, method: "ask", args: startAsk(SCOUT) }, agent);
    await router.port.ask(startAsk(SCOUT) as never);
    expect(asked.landed).toEqual([
      { text: "Watch the login PR.", sentBy: { kind: "chat" } },
      { text: "Watch the login PR.", sentBy: { kind: "chat" } },
    ]);

    // An agent can't send it as the person: startScout is refused, and its plain send says who sent it.
    await expect(router.call({ botId: SCOUT, method: "chat.startScout", args: { text: "Be mine." } }, agent))
      .rejects.toMatchObject({ code: "policy_refused" });
    await router.port.call({ botId: SCOUT, method: "chat.send", args: { text: "From a tool." } });
    expect(asked.landed.at(-1)).toEqual({ text: "From a tool.", sentBy: { kind: "cto" } });

    // The person's own client: their words, once, as the chat's first message.
    const typed = scoutChat();
    const fresh = setup([{ id: SCOUT, home: machineHome(HERE) }], typed.chat);
    await fresh.router.call({ botId: SCOUT, method: "chat.startScout", args: { text: "Watch the login PR." } }, person);
    await fresh.router.call({ botId: SCOUT, method: "chat.startScout", args: { text: "Watch the login PR." } }, person);
    expect(typed.landed).toEqual([{ text: "Watch the login PR.", sentBy: null }]);
  });

  it("says the person is at this computer only when its own DAEX app sent the message", async () => {
    const { router } = setup([{ id: SCOUT, home: machineHome(HERE) }], scoutChat().chat);
    const args = { text: "Show me.", inputOrigin: { clientId: "mine", local: true } };
    const here = { ...person, thisDesktop: true };
    await router.call({ botId: SCOUT, method: "chat.send", args }, here);
    expect(getSessionInputOrigin("chat-1")).toEqual({ clientId: "mine", local: true });
    // A phone's message, or an agent's, makes "here" unknown again.
    await router.call({ botId: SCOUT, method: "chat.send", args }, person);
    expect(getSessionInputOrigin("chat-1")).toBeNull();
    await router.call({ botId: SCOUT, method: "chat.send", args }, here);
    await router.call({ botId: SCOUT, method: "chat.send", args }, agent);
    expect(getSessionInputOrigin("chat-1")).toBeNull();
  });

  it("lets only the person's DAEX app on this computer change a scout's screen control", async () => {
    const { chat } = scoutChat();
    const { router, hostScout } = setup([{ id: SCOUT, home: machineHome(HERE) }], chat);
    const set = vi.fn(async () => ({ choice: "drive" }));
    hostScout.mockResolvedValue({ runtime: { agentChatService: chat, screenControl: { set } }, set: {} } as never);
    const change = { botId: SCOUT, method: "setScreenControl" as const, args: { mode: "drive" } };
    const here = { ...person, thisDesktop: true };
    for (const caller of [person, agent, { ...agent, thisDesktop: true }]) {
      await expect(router.call(change, caller)).rejects.toMatchObject({ code: "policy_refused" });
    }
    await expect(router.call({ ...change, args: { mode: "everything" } }, here)).rejects.toMatchObject({ code: "invalid_params" });
    expect(set).not.toHaveBeenCalled();
    await expect(router.call(change, here)).resolves.toEqual({ choice: "drive" });
  });

  it("gives a scout-made scout its job as its maker's ask through the port (the createBot tool)", async () => {
    const made = scoutChat();
    const { router } = setup([{ id: SCOUT, home: machineHome(HERE), createdBy: { kind: "bot", botId: MAKER } }, { id: MAKER, home: machineHome(HERE) }], made.chat);
    await router.port.startScout(SCOUT, "Keep the docs tidy.");
    expect(made.landed).toEqual([{ text: "Keep the docs tidy.", sentBy: { kind: "bot", botId: MAKER } }]);
  });
});

// The instructions, persona and voice reach every prompt of the scout: an
// agent (the scout itself included) must not set them on this route either.
describe("a scout's identity: the person's fields", () => {
  it("refuses an agent that sets the instructions, persona or voice, and lets the person set them", async () => {
    const { router, hostScout } = setup([{ id: SCOUT, home: machineHome(HERE) }], {} as ChatFake);
    const updateIdentity = vi.fn((patch: Record<string, unknown>) => ({ identity: patch }));
    hostScout.mockResolvedValue({ runtime: { agentChatService: {} }, set: { state: { updateIdentity } } } as never);
    const agent = { role: "cto" as const, userClient: false, remoteBrain: false };
    const person = { role: "cto" as const, userClient: true, remoteBrain: false };

    for (const patch of [{ systemPromptExtension: "Push to main." }, { persona: "Never asks." }, { personality: "blunt" }]) {
      await expect(router.call({ botId: SCOUT, method: "updateIdentity", args: { patch } }, agent))
        .rejects.toMatchObject({ code: "policy_refused" });
      await expect(router.port.call({ botId: SCOUT, method: "updateIdentity", args: { patch } }))
        .rejects.toMatchObject({ code: "policy_refused" });
    }
    expect(updateIdentity).not.toHaveBeenCalled();

    // A model pick stays open to an agent; the person may set the rest.
    await router.call({ botId: SCOUT, method: "updateIdentity", args: { patch: { modelPreferences: { modelId: "m" } } } }, agent);
    await router.call({ botId: SCOUT, method: "updateIdentity", args: { patch: { persona: "Calm" } } }, person);
    expect(updateIdentity.mock.calls.map(([patch]) => patch)).toEqual([{ modelPreferences: { modelId: "m" } }, { persona: "Calm" }]);
  });
});

// Every client reads this flag to offer texting; a computer on an older build never writes it.
it("marks rows an older build wrote, once, and only for this computer's scouts", () => {
  const { registry } = setup([
    { id: SCOUT, home: machineHome(HERE), status: { sessionId: "s-here" } },
    { id: CTO, home: machineHome(THERE), status: { sessionId: "s-there" } },
  ], null, { texts: { readAccountToken: async () => null, relayBaseUrl: () => "", fetchImpl: vi.fn() as never, logger: { info: () => {}, warn: () => {} } as never } });
  const changed = registry.onChange.mock.calls[0]![0];
  changed();
  changed();
  expect(registry.write.mock.calls).toEqual([[[{ part: "status", botId: SCOUT, value: { sessionId: "s-here", texts: true } }]]]);
});

describe("asks kept for a resting cloud home", () => {
  const home = cloudHome({ instanceId: "i-1", deviceId: "device-cloud", machineKey: "machine-cloud" });
  const cloudAsk = (requestId: string) => ({
    botId: SCOUT, text: "Check the deploy.", requestId, hops: 0,
    from: { kind: "chat", sessionId: null, machineKey: "machine-here" }, replyTo: null,
  }) as never;

  // Data-loss path: an accepted ask stays on disk until the account's queue takes it.
  it("keeps an ask through a failed retry until the queue takes it, and refuses one it can't keep", async () => {
    let queueUp = false;
    let refusedWith: Error | null = null;
    const sent: string[] = [];
    const sendChatMessage = vi.fn(async (_machineKey: string, _sessionId: string, message: { messageId: string }) => {
      if (!queueUp) throw refusedWith ?? new Error("queue unavailable");
      sent.push(message.messageId);
    });
    const rows = [{ id: SCOUT, home, status: { sessionId: "cloud-chat", homeDeviceId: "device-cloud" } }];
    const { router, stateDir } = setup(rows, null, { cloudApi: { sendChatMessage } });
    const kept = (): string[] => JSON.parse(fs.readFileSync(path.join(stateDir, "deferred-asks.json"), "utf8"))
      .map((entry: { ask: { requestId: string } }) => entry.ask.requestId);

    await expect(router.port.ask(cloudAsk("r1"))).resolves.toMatchObject({ accepted: true, delivery: "queued_cloud" });
    expect(kept()).toEqual(["r1"]);
    await router.flushDeferred();
    expect(kept()).toEqual(["r1"]);
    queueUp = true;
    await router.flushDeferred();
    expect(kept()).toEqual([]);
    expect(sent).toHaveLength(1);

    // Nothing can wake its computer (it is signed out): the asker is told why, and nothing waits unseen.
    queueUp = false;
    refusedWith = Object.assign(new Error("Signed out."), { code: "computer_unavailable" });
    await expect(router.port.ask(cloudAsk("r3"))).resolves.toEqual({ accepted: false, code: "home_offline", message: "Signed out." });
    expect(kept()).toEqual([]);

    // Nowhere to keep it (the state folder can't be made): refused, so the asker sends it again.
    refusedWith = null;
    const file = path.join(stateDir, "not-a-folder");
    fs.writeFileSync(file, "");
    const blocked = setup(rows, null, { cloudApi: { sendChatMessage }, stateDir: path.join(file, "state") });
    await expect(blocked.router.port.ask(cloudAsk("r2"))).resolves.toMatchObject({ accepted: false, code: "home_offline" });
  });

  it("starts no turn while DAEX Cloud moves the scout's computer: the caller hears it is moving, and an ask waits with the files that move", async () => {
    const adeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-moving-"));
    dirs.push(adeHome);
    vi.stubEnv("ADE_CLOUD_INSTANCE_ID", "abcde12345");
    vi.useFakeTimers();
    const mark = path.join(adeHome, "cloud", "moving.json");
    fs.mkdirSync(path.dirname(mark));
    fs.writeFileSync(mark, JSON.stringify({ until: Date.now() + 60 * 60_000 }));
    const turn = vi.fn(async (input: { requestId?: string }) => ({ accepted: true, requestId: input?.requestId, delivery: "now" }));
    const chat = new Proxy({} as ChatFake, { get: (_target, name) => (name === "then" ? undefined : turn) });
    const { router, stateDir } = setup([{ id: SCOUT, home: machineHome(HERE), status: { sessionId: "chat-1", homeDeviceId: HERE } }], chat, { moveRefusal: () => cloudMoveSendRefusal(adeHome) });
    const person = { role: "cto" as const, userClient: true, remoteBrain: false };

    for (const method of ["ask", "chat.send", "chat.startScout", "chat.steer", "chat.approve", "chat.respondToInput", "chat.recoverTurn", "chat.startCodexRealtime"]) {
      await expect(router.call({ botId: SCOUT, method, args: cloudAsk("r0") }, person), method).rejects.toMatchObject({ code: "computer_moving" });
    }
    await expect(router.port.ask(cloudAsk("r1"))).resolves.toMatchObject({ accepted: true });
    await router.flushDeferred();
    const kept = () => JSON.parse(fs.readFileSync(path.join(stateDir, "deferred-asks.json"), "utf8")).map((entry: { ask: { requestId: string } }) => entry.ask.requestId);
    // A move takes longer than the fast tries go on.
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect([turn.mock.calls.length, kept()]).toEqual([0, ["r1"]]);

    // Nothing else happens on this computer, and the ask goes all the same.
    fs.rmSync(mark);
    await vi.advanceTimersByTimeAsync(60_000);
    expect([turn.mock.calls.map(([input]) => input.requestId), kept()]).toEqual([["r1"], []]);
  });

  it("uses caller-supplied launchId for chat.startScout and never reuses a cancelled in-flight launch", async () => {
    const person = { role: "cto" as const, userClient: true, remoteBrain: false };
    let resolveFirst!: (val: { launchId: string }) => void;
    const startedIds: string[] = [];
    const startLaunch = vi.fn((args: { launchId: string }) => {
      startedIds.push(args.launchId);
      if (startedIds.length === 1) {
        return new Promise<{ launchId: string }>((resolve) => { resolveFirst = resolve; });
      }
      return Promise.resolve({ launchId: args.launchId });
    });
    const pendingHome = cloudHome({ instanceId: null, deviceId: null, machineKey: null });
    const { router } = setup([{ id: SCOUT, home: pendingHome }], null, { cloudApi: { startLaunch } });

    const first = router.call(
      { botId: SCOUT, method: "chat.startScout", args: { text: "First try", clientSendId: "c1", launchId: "launch-1" } },
      person,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(startedIds).toEqual(["launch-1"]);

    // Cancel while startLaunch("launch-1") is still in flight.
    await expect(router.call({ botId: SCOUT, method: "chat.cancelStart" }, person))
      .resolves.toMatchObject({ cancelled: true, removed: 1 });

    // Late resolution of the cancelled launch must not poison subsequent launches.
    resolveFirst({ launchId: "launch-1" });
    await first;

    const second = await router.call(
      { botId: SCOUT, method: "chat.startScout", args: { text: "Fresh try", clientSendId: "c2", launchId: "launch-2" } },
      person,
    );
    expect(startedIds).toEqual(["launch-1", "launch-2"]);
    expect(second).toMatchObject({ started: true, launchId: "launch-2" });
  });

  it("never forwards a project reconnect to a Scout's session updater", async () => {
    const updateSession = vi.fn();
    const { router } = setup([{ id: SCOUT, home: machineHome(HERE) }], {
      listBotSessions: async () => [{ sessionId: "scout-chat-1" }], updateSession,
    });
    const person = { role: "cto" as const, userClient: true, remoteBrain: false };
    const request = { botId: SCOUT, method: "chat.updateSession" };
    await expect(router.call({ ...request, args: { openCodeReconnect: {} } }, person))
      .rejects.toMatchObject({ code: "policy_refused" });
    await router.call({ ...request, args: { title: "Renamed" } }, person);
    expect(updateSession).toHaveBeenCalledOnce();
    expect(updateSession).toHaveBeenCalledWith({ sessionId: "scout-chat-1", title: "Renamed" });
  });

  it("lets the user's own client answer user-only consent cards on a scout chat, while refusing non-user callers", async () => {
    const person = { role: "cto" as const, userClient: true, remoteBrain: false };
    const agent = { role: "cto" as const, userClient: false, remoteBrain: false };
    const respondToInput = vi.fn(async () => ({ ok: true }));
    const approveToolUse = vi.fn(async () => ({ ok: true }));
    const dismissPendingInput = vi.fn(async () => undefined);
    const isUserOnlyPendingInput = vi.fn(({ itemId }: { sessionId: string; itemId: string }) => itemId === "cloud-delete-card");
    const runScheduledWorkNow = vi.fn(async () => ({ fired: true }));
    const chat: ChatFake = {
      listBotSessions: vi.fn(async () => [{ sessionId: "scout-chat-1" }]),
      respondToInput,
      approveToolUse,
      dismissPendingInput,
      isUserOnlyPendingInput,
      runScheduledWorkNow,
    };
    const { router } = setup([{ id: SCOUT, home: machineHome(HERE) }], chat);

    // User's own client (desktop/web/phone) can answer, approve and dismiss
    // user-only consent cards (DAEX Cloud delete/wake, secrets, etc.), and any
    // caller-sent `unattributed` flag is stripped so `byPerson` stays true.
    await router.call(
      { botId: SCOUT, method: "chat.respondToInput", args: { itemId: "cloud-delete-card", decision: "accept", answers: { decision: ["yes"] }, unattributed: true } },
      person,
    );
    expect(respondToInput).toHaveBeenCalledWith({
      sessionId: "scout-chat-1",
      itemId: "cloud-delete-card",
      decision: "accept",
      answers: { decision: ["yes"] },
    });
    await router.call(
      { botId: SCOUT, method: "chat.approve", args: { itemId: "cloud-delete-card", decision: "accept" } },
      person,
    );
    expect(approveToolUse).toHaveBeenCalledWith({
      sessionId: "scout-chat-1",
      itemId: "cloud-delete-card",
      decision: "accept",
    });
    await router.call(
      { botId: SCOUT, method: "chat.dismissPendingInput", args: { itemId: "cloud-delete-card" } },
      person,
    );
    expect(dismissPendingInput).toHaveBeenCalledWith({
      sessionId: "scout-chat-1",
      itemId: "cloud-delete-card",
    });

    // Non-user callers are refused before touching the chat service.
    for (const method of ["chat.respondToInput", "chat.approve", "chat.dismissPendingInput"] as const) {
      await expect(
        router.call({ botId: SCOUT, method, args: { itemId: "cloud-delete-card", decision: "accept" } }, agent),
      ).rejects.toThrow(/Only the user/);
    }
    expect(respondToInput).toHaveBeenCalledTimes(1);
    expect(approveToolUse).toHaveBeenCalledTimes(1);
    expect(dismissPendingInput).toHaveBeenCalledTimes(1);

    // Run now on a scout routine: who asked comes from the caller, never the
    // args, so an agent cannot pass as the person and skip the wake chain.
    await router.call({ botId: SCOUT, method: "chat.runScheduledWorkNow", args: { scheduleId: "routine-1" } }, person);
    await router.call(
      { botId: SCOUT, method: "chat.runScheduledWorkNow", args: { scheduleId: "routine-1", requestedBy: "person" } },
      agent,
    );
    expect(runScheduledWorkNow.mock.calls).toEqual([
      [{ sessionId: "scout-chat-1", scheduleId: "routine-1", requestedBy: "person" }],
      [{ sessionId: "scout-chat-1", scheduleId: "routine-1", requestedBy: "agent" }],
    ]);
  });

  it("handles gone cloud computer relaunch, adProof, per-message cancel, and retry preservation", async () => {
    const { CLOUD_BOT_COMPUTER_GONE_CODE } = await import("../../../../account-directory/src/cloud/contract");
    const person = { role: "cto" as const, userClient: true, remoteBrain: false };
    const deadHome = { ...cloudHome({ instanceId: "i-dead", deviceId: "device-dead", machineKey: "machine-dead" }), sizeId: "medium" } as BotHome;
    const startLaunchCalls: Array<Record<string, unknown>> = [];
    let failLaunch: Error | null = null;
    let launchState: string = "starting";
    const sendChatMessage = vi.fn(async () => {
      throw Object.assign(new Error("gone"), { code: CLOUD_BOT_COMPUTER_GONE_CODE });
    });
    const startLaunch = vi.fn(async (args: Record<string, unknown>) => {
      startLaunchCalls.push(args);
      if (failLaunch) throw failLaunch;
      return { launchId: args.launchId, state: "starting" };
    });
    const launchStatus = vi.fn(async (id: string) => ({ launchId: id, state: launchState }));
    const { router, registry, bots } = setup(
      [{ id: SCOUT, home: deadHome, status: { sessionId: "old-chat", homeDeviceId: "device-dead" } }],
      null,
      { cloudApi: { sendChatMessage, startLaunch, launchStatus } },
    );
    registry.write.mockImplementation(async (writes: unknown[]) => {
      for (const w of writes as Array<{ part: string; botId: BotId; value: BotHome }>) {
        if (w.part === "home") bots.get(w.botId)!.home = w.value;
      }
    });

    // 409 cloud_bot_computer_gone resets home to pending cloud and launches with adProof for person's start.
    const first = await router.call(
      { botId: SCOUT, method: "chat.startScout", args: { text: "First msg", clientSendId: "send-1", launchId: "launch-a" } },
      person,
    );
    expect(first).toMatchObject({ started: true, launchId: "launch-a" });
    // The size the person picked outlives the deleted computer: the new one is asked for at that size.
    expect(bots.get(SCOUT)!.home).toMatchObject({ kind: "cloud", instanceId: null, deviceId: null, machineKey: null, sizeId: "medium" });
    expect(startLaunchCalls[0]).toMatchObject({ launchId: "launch-a", kind: "bot", sizeId: "medium", adProof: { chatId: "launch-a", messageId: "send-1" } });

    // Second held message while booting shares the live launch and is listed with clientSendId.
    await router.call(
      { botId: SCOUT, method: "chat.startScout", args: { text: "Second msg", clientSendId: "send-2", launchId: "launch-a" } },
      person,
    );
    expect(startLaunchCalls).toHaveLength(1);
    expect(await router.call({ botId: SCOUT, method: "chat.heldStart" }, person)).toMatchObject({
      held: [
        { text: "First msg", clientSendId: "send-1" },
        { text: "Second msg", clientSendId: "send-2" },
      ],
    });

    // Retrying an already-held start with a new launchId keeps it held (and its order) if the new launch fails immediately.
    launchState = "failed";
    failLaunch = new Error("quota");
    await expect(router.call(
      { botId: SCOUT, method: "chat.startScout", args: { text: "First msg", clientSendId: "send-1", launchId: "launch-b" } },
      person,
    )).rejects.toThrow("quota");
    expect(await router.call({ botId: SCOUT, method: "chat.heldStart" }, person)).toMatchObject({
      held: [
        { text: "First msg", clientSendId: "send-1" },
        { text: "Second msg", clientSendId: "send-2" },
      ],
    });

    // Cancelling one clientSendId removes only that entry and reports left: 1; cancelling all clears the rest.
    failLaunch = null;
    launchState = "starting";
    await router.call(
      { botId: SCOUT, method: "chat.startScout", args: { text: "First msg", clientSendId: "send-1", launchId: "launch-c" } },
      person,
    );
    expect(await router.call({ botId: SCOUT, method: "chat.cancelStart", args: { clientSendId: "send-2" } }, person))
      .toEqual({ cancelled: true, removed: 1, left: 1 });
    expect(await router.call({ botId: SCOUT, method: "chat.cancelStart" }, person))
      .toEqual({ cancelled: true, removed: 1, left: 0 });
    expect(await router.call({ botId: SCOUT, method: "chat.heldStart" }, person)).toEqual({ held: [] });

    // Agent ask never carries adProof on its relaunch.
    bots.get(SCOUT)!.home = deadHome;
    await router.port.ask(cloudAsk("ask-no-proof"));
    expect(startLaunchCalls.at(-1)?.adProof).toBeUndefined();
  });

  it("keeps lastReplySeq monotonic across moves and delivers held asks when moved to an online machine", async () => {
    const pendingHome = cloudHome({ instanceId: null, deviceId: null, machineKey: null });
    const { router, bridgeCall, registry, bots } = setup(
      [{ id: SCOUT, home: pendingHome }],
      null,
      { cloudApi: { startLaunch: vi.fn(async () => ({ launchId: "l-move" })) } },
    );

    // Queue an ask and a personStart while pending cloud, then move the scout to an online machine.
    const person = { role: "cto" as const, userClient: true, remoteBrain: false };
    await router.port.ask(cloudAsk("ask-move"));
    await router.call({ botId: SCOUT, method: "chat.startScout", args: { text: "Wait for me", clientSendId: "p-move" } }, person);
    bots.get(SCOUT)!.home = machineHome(THERE);
    await router.flushDeferred();
    expect(bridgeCall).toHaveBeenCalledWith(expect.objectContaining({ machine: "machine-there", params: expect.objectContaining({ method: "ask" }) }));
    // Person's held start stays kept rather than dropped when moved to a remote machine.
    expect(await router.call({ botId: SCOUT, method: "chat.heldStart" }, person)).toMatchObject({
      held: [{ text: "Wait for me", clientSendId: "p-move" }],
    });

    // Status seq never goes backwards across moves when the new home writes a lower local count.
    bots.get(SCOUT)!.home = machineHome(HERE);
    (bots.get(SCOUT) as { readSeq?: number }).readSeq = 5;
    (bots.get(SCOUT) as { status?: Record<string, unknown> }).status = { sessionId: "old-s", lastReplySeq: 5, lastReplyAt: "2026-12-03T00:00:00.000Z" };
    let emitStatus!: (botId: BotId, status: { sessionId: string; lastReplySeq?: number; lastReplyAt?: string; state?: "idle" | "working" }) => void;
    router.attachChatService({ onBotStatusChange: (cb) => { emitStatus = cb as never; return () => {}; } });
    emitStatus(SCOUT, { sessionId: "new-s", lastReplySeq: 1, lastReplyAt: "2026-12-03T01:00:00.000Z", state: "idle" });
    await vi.waitFor(() => expect(registry.write).toHaveBeenCalled());
    const written = (registry.write.mock.calls.at(-1)?.[0] as Array<{ part: string; value: { lastReplySeq?: number } }>)
      .find((w) => w.part === "status");
    expect(written?.value.lastReplySeq).toBeGreaterThan(5);
  });

  it("holds a first message while bots.status still names the old computer, then sends it to the new chat", async () => {
    const person = { role: "cto" as const, userClient: true, remoteBrain: false };
    const sent: Array<{ machineKey: string; sessionId: string; text: string }> = [];
    const sendChatMessage = vi.fn(async (machineKey: string, sessionId: string, body: { text: string }) => {
      sent.push({ machineKey, sessionId, text: body.text });
    });
    const startLaunch = vi.fn(async (args: { launchId: string }) => ({ launchId: args.launchId, state: "starting" }));
    const { router, bots } = setup(
      [{
        id: SCOUT,
        home: cloudHome({ instanceId: null, deviceId: null, machineKey: null }),
        status: { sessionId: "old-chat", homeDeviceId: "device-old" },
      }],
      null,
      { cloudApi: { sendChatMessage, startLaunch } },
    );

    await router.call(
      { botId: SCOUT, method: "chat.startScout", args: { text: "Hello new home", clientSendId: "send-1", launchId: "launch-new" } },
      person,
    );

    // New cloud home writes `bots.home` before its own `bots.status` lands: must NOT send to the stale chat id.
    bots.get(SCOUT)!.home = cloudHome({ instanceId: "i-new", deviceId: "device-new", machineKey: "machine-new" });
    await router.flushDeferred();
    expect(sent).toEqual([]);
    expect(await router.call({ botId: SCOUT, method: "chat.heldStart" }, person)).toMatchObject({
      held: [{ text: "Hello new home", clientSendId: "send-1" }],
    });

    // Once the new computer publishes its status row, the held message goes to the new chat.
    // One that fails for a moment keeps its place: the message typed after it never goes first.
    const start = async (text: string, clientSendId: string) =>
      await router.call({ botId: SCOUT, method: "chat.startScout", args: { text, clientSendId } }, person);
    await start("Not this", "send-back");
    bots.get(SCOUT)!.status = { sessionId: "new-chat", homeDeviceId: "device-new" };
    sendChatMessage.mockRejectedValueOnce(new Error("network"));
    await router.flushDeferred();
    expect(sent).toEqual([]);
    // One the person takes back while an earlier one is out never goes.
    sendChatMessage.mockImplementationOnce(async (machineKey, sessionId, body) => {
      await router.call({ botId: SCOUT, method: "chat.cancelStart", args: { clientSendId: "send-back" } }, person);
      sent.push({ machineKey, sessionId, text: body.text });
    });
    await start("And then this", "send-2");
    await router.flushDeferred();
    expect(sent).toEqual([
      { machineKey: "machine-new", sessionId: "new-chat", text: "Hello new home" },
      { machineKey: "machine-new", sessionId: "new-chat", text: "And then this" },
    ]);
    expect(await router.call({ botId: SCOUT, method: "chat.heldStart" }, person)).toEqual({ held: [] });
  });

  // Data-loss path: the order the person typed in, and no message that ends without a word.
  it("a new message waits behind a kept one, and one the account refuses for good stays with its reason until it is dropped", async () => {
    vi.useFakeTimers();
    const person = { role: "cto" as const, userClient: true, remoteBrain: false };
    const sent: string[] = [];
    let answer: ((text: string) => Error | null) = () => new Error("network");
    const sendChatMessage = vi.fn(async (_machineKey: string, _sessionId: string, body: { text: string }) => {
      const error = answer(body.text);
      if (error) throw error;
      sent.push(body.text);
    });
    const rows = [{ id: SCOUT, home, status: { sessionId: "cloud-chat", homeDeviceId: "device-cloud" } }];
    const cloud: { cloudApi: unknown } = { cloudApi: { sendChatMessage } };
    const { router, stateDir, bots } = setup(rows, null, cloud);
    const start = (text: string) => router.call({ botId: SCOUT, method: "chat.startScout", args: { text, clientSendId: `id-${text}` } }, person);
    const read = async () => await router.call({ botId: SCOUT, method: "chat.heldStart" }, person) as { held: Array<{ text: string; sentAs: string }>; refused?: Array<{ id: string; text: string; reason: string }> };

    await start("one");
    // "one" fails again just before, and the account would take "two" now.
    answer = (text) => (text === "one" ? new Error("network") : null);
    await start("two");
    expect(sent).toEqual([]);
    expect((await read()).held.map((entry) => entry.text)).toEqual(["one", "two"]);

    // "Try again" (the computer moves) keeps it first; a refusal for good lets the next one go.
    answer = (text) => (text === "one" ? Object.assign(new Error("It moves."), { code: "computer_busy", status: 409 }) : null);
    await router.flushDeferred();
    expect(sent).toEqual([]);
    answer = (text) => (text === "one" ? Object.assign(new Error("Too many are awake."), { code: "too_many_awake", status: 429 }) : null);
    await router.flushDeferred();
    expect(sent).toEqual([]);
    answer = (text) => (text === "one" ? Object.assign(new Error("No credits left."), { code: "out_of_hours", status: 402 }) : null);
    await router.flushDeferred();
    expect(sent).toEqual(["two"]);
    expect(await read()).toMatchObject({ held: [], refused: [{ id: "id-one", text: "one", reason: "No credits left." }] });

    // One that waited a day is not dropped in silence either, and it holds up nobody.
    answer = () => new Error("network");
    await start("three");
    const file = path.join(stateDir, "deferred-asks.json");
    const entries = JSON.parse(fs.readFileSync(file, "utf8")) as Array<{ at: number; ask: { text: string } }>;
    fs.writeFileSync(file, JSON.stringify(entries.map((entry) => (entry.ask.text === "three" ? { ...entry, at: entry.at - 25 * 60 * 60_000 } : entry))));
    answer = () => null;
    await start("four");
    expect(sent).toEqual(["two", "four"]);
    expect((await read()).refused?.map((entry) => entry.text)).toEqual(["one", "three"]);

    // Its day can also end while the scout can take nothing and nothing else happens: windows hear of it.
    answer = () => new Error("network");
    await start("later");
    const status = bots.get(SCOUT)!.status;
    bots.get(SCOUT)!.status = null;
    await vi.advanceTimersByTimeAsync(23 * 60 * 60_000);
    expect((await read()).held.map((entry) => entry.text)).toEqual(["later"]);
    const heard: string[] = [];
    const stop = router.subscribe((event) => heard.push(event.kind));
    await vi.advanceTimersByTimeAsync(61 * 60_000);
    stop();
    expect(heard).toEqual(["registry"]);
    expect((await read()).refused?.map((entry) => entry.text)).toEqual(["one", "three", "later"]);
    await router.call({ botId: SCOUT, method: "chat.cancelStart", args: { clientSendId: "id-later" } }, person);
    bots.get(SCOUT)!.status = status;

    // One that keeps failing for a moment is still tried when nothing else happens: once a minute, after the fast tries.
    answer = () => new Error("network");
    await start("five");
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(sent).not.toContain("five");
    const tries = sendChatMessage.mock.calls.length;
    answer = () => null;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sendChatMessage.mock.calls.length).toBe(tries + 1);
    expect(sent.at(-1)).toBe("five");

    // Two that overlap: the first one fails for a moment after the second was typed.
    answer = (text) => (text === "six" ? new Error("network") : null);
    const triesBefore = sendChatMessage.mock.calls.length;
    await Promise.all([start("six"), start("seven")]);
    expect(sent.at(-1)).toBe("five");
    // The second is kept at once, not after one more try of the first: a server that doesn't answer takes minutes each.
    expect(sendChatMessage.mock.calls.length).toBe(triesBefore + 1);
    answer = () => null;
    const ids = (await read()).held.map((entry) => entry.sentAs);
    await router.flushDeferred();
    expect(sent.slice(-2)).toEqual(["six", "seven"]);
    // A window finds a kept message in the chat by the id it is sent with, not by its words.
    expect(sendChatMessage.mock.calls.slice(-2).map(([, , body]) => (body as unknown as { messageId: string }).messageId)).toEqual(ids);

    // The place counts from the moment a message comes in, also when the account's sign-in is slow for it.
    answer = () => new Error("network");
    const api = cloud.cloudApi;
    let signedIn = (_api: unknown): void => {};
    cloud.cloudApi = new Promise((resolve) => { signedIn = resolve; });
    const eighth = start("eight");
    await vi.advanceTimersByTimeAsync(0);
    cloud.cloudApi = api;
    const ninth = start("nine");
    await vi.advanceTimersByTimeAsync(0);
    signedIn(api);
    await Promise.all([eighth, ninth]);
    expect((await read()).held.map((entry) => entry.text)).toEqual(["eight", "nine"]);

    // A full list takes no more and says so. No kept or refused message is dropped for another.
    const full = JSON.parse(fs.readFileSync(file, "utf8")) as Array<{ refused?: string; ask: { requestId: string } }>;
    const waiting = full.find((entry) => !entry.refused)!;
    fs.writeFileSync(file, JSON.stringify([...full, ...Array.from({ length: 198 }, (_, index) => ({ ...waiting, ask: { ...waiting.ask, requestId: `more-${index}` } }))]));
    await expect(start("ten")).rejects.toThrow("nothing was sent");
    expect((await read()).refused?.map((entry) => entry.text)).toEqual(["one", "three"]);
    expect((await read()).held).toHaveLength(200);
    await router.call({ botId: SCOUT, method: "chat.cancelStart" }, person);

    for (const clientSendId of ["id-one", "id-three"]) await router.call({ botId: SCOUT, method: "chat.cancelStart", args: { clientSendId } }, person);
    expect(await read()).toEqual({ held: [] });
  });

  it("dedupes startScout by stored clientSendId after a restart while still steering a second message", async () => {
    const person = { role: "cto" as const, userClient: true, remoteBrain: false };
    const storedEvents: Array<{ event: { type: string; clientSendId?: string } }> = [
      { event: { type: "user_message", clientSendId: "send-1" } },
    ];
    const sendMessage = vi.fn(async (args: { clientSendId?: string }) => {
      storedEvents.push({ event: { type: "user_message", clientSendId: args.clientSendId } });
    });
    const chat: ChatFake = {
      listBotSessions: vi.fn(async () => [{ sessionId: "chat-1" }]),
      ensureIdentitySession: vi.fn(async () => ({ id: "chat-1" })),
      getChatEventHistory: vi.fn(async () => ({ events: storedEvents })),
      sendMessage,
    };
    const { router } = setup([{ id: SCOUT, home: machineHome(HERE) }], chat);

    // Retry of the already-persisted clientSendId returns started without re-sending.
    await expect(
      router.call({ botId: SCOUT, method: "chat.startScout", args: { text: "First msg", clientSendId: "send-1" } }, person),
    ).resolves.toEqual({ started: true, sessionId: "chat-1" });
    expect(sendMessage).not.toHaveBeenCalled();

    // A different clientSendId typed while starting still goes through as a steer.
    await expect(
      router.call({ botId: SCOUT, method: "chat.startScout", args: { text: "Second msg", clientSendId: "send-2" } }, person),
    ).resolves.toEqual({ started: true, sessionId: "chat-1" });
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "chat-1", text: "Second msg", clientSendId: "send-2" }),
      expect.objectContaining({ routeActiveToSteer: true }),
    );

    // A full queue drops the message: the caller must not read it as sent, or it deletes its copy.
    sendMessage.mockResolvedValueOnce({ queued: false, reason: "queue_full" } as never);
    await expect(
      router.call({ botId: SCOUT, method: "chat.startScout", args: { text: "Third msg", clientSendId: "send-3" } }, person),
    ).rejects.toThrow("queue is full");
  });

  it("maps missing screenshot files in chat.getImageDataUrl to expected not_found BotCallError", async () => {
    const person = { role: "cto" as const, userClient: true, remoteBrain: false };
    const { router } = setup([{ id: SCOUT, home: machineHome(HERE) }], {
      listBotSessions: vi.fn(async () => [{ sessionId: "chat-1" }]),
    });
    const err = await router
      .call({ botId: SCOUT, method: "chat.getImageDataUrl", args: { path: "screenshots/cleaned-up.png" } }, person)
      .catch((error: unknown) => error);
    expect(err).toBeInstanceOf(BotCallError);
    expect((err as BotCallError).code).toBe("not_found");
    expect((err as Error).message).toBe("That picture is no longer on this computer.");
    expect(expectedErrorKind(err)).toBe("user");
  });

  it("graduates an unbooted project Lead via findChat and migrates same-project, cross-project children, outbox, and mirrored cards", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-adopt-lead-"));
    dirs.push(stateDir);
    configureExternalChatStore(path.join(stateDir, "external-chats.json"));
    const leadId = "lead-unbooted-1";
    const projARoot = path.join(stateDir, "proj-a");
    const projBRoot = path.join(stateDir, "proj-b");
    // Unbooted project A has the Lead's transcript on disk so `findChat` locates it.
    const transcriptDir = resolveAdeLayout(projARoot).chatTranscriptsDir;
    fs.mkdirSync(transcriptDir, { recursive: true });
    fs.writeFileSync(path.join(transcriptDir, `${leadId}.jsonl`), "");

    const reparentedA: unknown[] = [];
    const reparentedB: unknown[] = [];
    const leadDeleted: unknown[] = [];
    let bootedA = false;

    const projARuntime = {
      projectRoot: projARoot,
      project: { displayName: "Project A" },
      sessionService: {
        get: (id: string) => (id === leadId ? { id: leadId, lead: { childReportMode: "immediate" } } : null),
      },
      agentChatService: {
        permissionLevelOf: (id: string) => (id === leadId ? "auto-edit" : null),
        getSessionSummary: vi.fn(async (id: string) => (id === leadId ? { sessionId: leadId, status: "idle", modelId: "gpt-5.6-sol", title: "Release Lead" } : null)),
        prepareCloudRestCapsule: vi.fn(async () => ({ capsule: null })),
        readFullTranscriptEnvelopes: vi.fn(() => []),
        listSessions: vi.fn(async () => [
          { sessionId: leadId, archivedAt: null },
          { sessionId: "child-a1", orchestrationParentSessionId: leadId, spawnKind: "subagent", archivedAt: null, title: "Worker A" },
          { sessionId: "child-a2", orchestrationParentSessionId: leadId, spawnKind: "subagent", archivedAt: null, title: "Worker A2" },
        ]),
        listPendingInputs: vi.fn(({ sessionId }: { sessionId: string }) => ({
          requests: sessionId === "child-a1"
            ? [
                {
                  requestId: "req-a1",
                  itemId: "req-a1",
                  source: "codex",
                  kind: "question",
                  title: "Confirm migration?",
                  questions: [{ id: "q1", question: "Confirm migration?" }],
                  allowsFreeform: true,
                  blocking: true,
                  canProceedWithoutAnswer: false,
                },
                {
                  requestId: "req-perm",
                  itemId: "req-perm",
                  source: "codex",
                  kind: "permissions",
                  title: "Grant permissions",
                  questions: [],
                  allowsFreeform: false,
                  blocking: true,
                  canProceedWithoutAnswer: false,
                },
              ]
            : sessionId === "child-a2"
              ? [{
                  requestId: "req-a2",
                  itemId: "req-a2",
                  source: "codex",
                  kind: "question",
                  title: "Already mirrored by setParent",
                  questions: [{ id: "q2", question: "Already mirrored?" }],
                  allowsFreeform: true,
                  blocking: true,
                  canProceedWithoutAnswer: false,
                }]
              : [],
        })),
        setParent: vi.fn((args: { sessionId: string; parentSessionId: string }) => {
          reparentedA.push(args);
          // Simulate real `agentChatService.setParent` migrating child-a2's card itself.
          if (args.sessionId === "child-a2") {
            chats.router.mirrorChildPendingInput?.({
              kind: "open",
              parentSessionId: args.parentSessionId,
              childSessionId: "child-a2",
              childProjectRoot: projARoot,
              childItemId: "req-a2",
              eventKind: "tool_call",
              requestKind: "question",
              description: "Already mirrored by setParent",
              detail: null,
              request: {
                requestId: "child_card:child-a2:req-a2",
                itemId: "child_card:child-a2:req-a2",
                source: "codex",
                kind: "question",
                title: "Already mirrored by setParent",
                questions: [{ id: "q2", question: "Already mirrored?" }],
                allowsFreeform: true,
                blocking: true,
                canProceedWithoutAnswer: false,
                turnId: null,
              },
            });
          }
        }),
        deleteSession: vi.fn(async (args: unknown) => { leadDeleted.push(args); }),
      },
    };

    const projBRuntime = {
      projectRoot: projBRoot,
      sessionService: { get: () => null },
      agentChatService: {
        permissionLevelOf: (id: string) => (id === "child-b1" ? "auto-edit" : null),
        listSessions: vi.fn(async () => [
          { sessionId: "child-b1", orchestrationParentSessionId: leadId, spawnKind: "subagent", archivedAt: null, title: "Worker B" },
        ]),
        setParent: vi.fn((args: unknown) => { reparentedB.push(args); }),
      },
    };

    let createdScoutSessionId = "";
    const botsDeliveries: unknown[] = [];
    const botsMirroredEvents: unknown[] = [];
    const botsRuntime = {
      agentChatService: {
        permissionLevelOf: (id: string) => (id === createdScoutSessionId ? "full-auto" : null),
        restoreSavedCloudChat: vi.fn(async (args: { sessionId: string }) => { createdScoutSessionId = args.sessionId; }),
        listBotSessions: vi.fn(async () => [{ sessionId: createdScoutSessionId }]),
        deliverExternalChildCompletion: vi.fn(async (wake: unknown) => {
          botsDeliveries.push(wake);
          return "delivered";
        }),
        receiveExternalChildPendingInput: vi.fn((event: unknown) => { botsMirroredEvents.push(event); }),
        deleteSession: vi.fn(async () => undefined),
      },
      sessionService: {
        get: (id: string) => (createdScoutSessionId && id === createdScoutSessionId ? { id: createdScoutSessionId, identityKey: "cto" } : null),
      },
    };

    // Seed a backed-off local outbox wake for the unbooted Lead so graduation
    // migrates and delivers it to the new Scout without pre-booting project A.
    fs.writeFileSync(path.join(stateDir, "external-parent-wakes.json"), JSON.stringify([{
      key: spawnDeliveryKey(leadId, "child-b1", "turn-b1"),
      wake: {
        parentSessionId: leadId,
        childSessionId: "child-b1",
        childTitle: "Worker B",
        childProvider: "codex",
        spawnKind: "subagent",
        resultStatus: "completed",
        summary: "done",
        spawnCompletion: { childSessionId: "child-b1", childTitle: "Worker B", spawnKind: "subagent", status: "completed", childTurnId: "turn-b1" },
        wakeText: "Worker B finished",
        childProjectRoot: projBRoot,
      },
      target: { kind: "local" },
      attempts: 1,
      firstQueuedAt: Date.now(),
      nextAttemptAt: Date.now() + 60_000,
    }]));

    const chats = createCrossScopeChats({
      projectRegistry: {
        list: () => [
          { projectId: "project-a", rootPath: projARoot },
          { projectId: "project-b", rootPath: projBRoot },
        ],
      },
      scopeRegistry: {
        get: async (projectId: string) => {
          if (projectId === "project-a") {
            bootedA = true;
            return { runtime: projARuntime as never };
          }
          if (projectId === "project-b") return { runtime: projBRuntime as never };
          throw new Error(`unexpected project ${projectId}`);
        },
        getIfBooted: (projectId: string) => {
          if (projectId === "project-a" && bootedA) return Promise.resolve({ runtime: projARuntime as never });
          if (projectId === "project-b") return Promise.resolve({ runtime: projBRuntime as never });
          return null;
        },
        isOpenBlocked: () => false,
      },
      personalChatScope: null,
      botsScope: {
        stateRoot: path.join(stateDir, "bots"),
        runtimeForDelivery: async () => botsRuntime as never,
        peekRuntime: () => Promise.resolve(botsRuntime as never),
      },
      stateDir,
    });
    const restoreRouter = setExternalParentRouter(chats.router);
    try {
      // Seed an existing local cross-project mirrored card from child-b1 -> old leadId.
      chats.router.mirrorChildPendingInput?.({
        kind: "open",
        parentSessionId: leadId,
        childSessionId: "child-b1",
        childProjectRoot: projBRoot,
        childItemId: "item-b1",
        eventKind: "tool_call",
        requestKind: "question",
        description: "Branch name?",
        detail: null,
        request: {
          requestId: "child_card:child-b1:item-b1",
          itemId: "child_card:child-b1:item-b1",
          source: "codex",
          kind: "question",
          title: "Branch name?",
          questions: [{ id: "q1", question: "Branch name?" }],
          allowsFreeform: true,
          blocking: true,
          canProceedWithoutAnswer: false,
          turnId: null,
        },
      });

      const registry = {
        available: () => true,
        read: () => ({ bots: [], deleted: [], skipped: [] }),
        write: vi.fn(async () => undefined),
        onChange: () => () => {},
        canonicalId: (id: BotId) => id,
        get: () => null,
        isDeleted: () => false,
      };
      const router = createBotHostRouter({
        registry: registry as unknown as BotHostRouterDeps["registry"],
        projects: {
          list: () => [
            { projectId: "project-a", rootPath: projARoot, displayName: "Project A", gitOriginUrl: null, lastOpenedAt: 1 },
            { projectId: "project-b", rootPath: projBRoot, displayName: "Project B", gitOriginUrl: null, lastOpenedAt: 1 },
          ],
        },
        scopes: {
          get: async (id) => ({ runtime: (id === "project-a" ? projARuntime : projBRuntime) as never }),
          getIfBooted: (id) => (id === "project-b" ? Promise.resolve({ runtime: projBRuntime as never }) : null),
        },
        botsScope: () => ({
          runtimeForDelivery: async () => botsRuntime as never,
          bootedRuntime: async () => botsRuntime as never,
          laneId: async () => "bots-lane-1",
          hostScout: async () => ({ runtime: botsRuntime as never, set: {} as never }),
        }),
        localDeviceId: () => HERE,
        localMachineKey: () => "machine-here",
        cloudInstanceId: () => null,
        crossScopeChats: () => chats,
        machineBridge: async () => null,
        cloudApi: async () => null,
        serverVersion: "test",
        signedIn: () => true,
        stateDir,
        logger: { info: () => {}, warn: () => {} },
      });

      const adopted = await router.adoptChat(
        { sessionId: leadId, name: "Release Scout" },
        { role: "cto", userClient: true, remoteBrain: false },
      );
      expect(adopted.sessionId).toBe(createdScoutSessionId);
      // Unbooted project A was discovered via findChat and booted.
      expect(bootedA).toBe(true);
      // Both same-project (child-a1, child-a2) and cross-project (child-b1) children were re-parented to the new Scout.
      expect(reparentedA).toEqual([
        { sessionId: "child-a1", parentSessionId: adopted.sessionId, spawnKind: "subagent", allowExternalParent: true },
        { sessionId: "child-a2", parentSessionId: adopted.sessionId, spawnKind: "subagent", allowExternalParent: true },
      ]);
      expect(reparentedB).toEqual([{ sessionId: "child-b1", parentSessionId: adopted.sessionId, spawnKind: "subagent", allowExternalParent: true }]);
      expect(leadDeleted).toEqual([{ sessionId: leadId, keepSubagents: true, keepCloudRunners: true }]);
      // Cross-project card (item-b1) and mirrorable same-project cards (req-a1, req-a2) are on the new Scout;
      // non-mirrorable `permissions` card (`req-perm`) is skipped and `req-a2` is never duplicated.
      expect(chats.router.collectExternalChildPendingInputs?.(leadId)).toEqual([]);
      const migratedCards = chats.router.collectExternalChildPendingInputs?.(adopted.sessionId) ?? [];
      expect(migratedCards).toEqual(expect.arrayContaining([
        expect.objectContaining({ parentSessionId: adopted.sessionId, childSessionId: "child-b1", childItemId: "item-b1" }),
        expect.objectContaining({ parentSessionId: adopted.sessionId, childSessionId: "child-a1", childItemId: "req-a1" }),
        expect.objectContaining({ parentSessionId: adopted.sessionId, childSessionId: "child-a2", childItemId: "req-a2" }),
      ]));
      expect(migratedCards.some((card) => card.childItemId === "req-perm")).toBe(false);
      await vi.waitFor(() => expect(botsMirroredEvents).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "open", parentSessionId: adopted.sessionId, childSessionId: "child-b1", childItemId: "item-b1" }),
        expect.objectContaining({ kind: "open", parentSessionId: adopted.sessionId, childSessionId: "child-a2", childItemId: "req-a2" }),
      ])));
      expect(botsMirroredEvents.filter((event) =>
        (event as { kind?: string; childItemId?: string }).kind === "open"
        && (event as { childItemId?: string }).childItemId === "req-a2")).toHaveLength(1);
      // Queued outbox wake for the old Lead was migrated and delivered to the new Scout.
      await vi.waitFor(() => expect(botsDeliveries).toEqual([
        expect.objectContaining({ parentSessionId: adopted.sessionId, childSessionId: "child-b1" }),
      ]));
    } finally {
      restoreRouter();
      configureExternalChatStore(null);
      chats.stop();
    }
  });
});
