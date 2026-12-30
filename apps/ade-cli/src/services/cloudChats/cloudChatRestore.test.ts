import { withBrainIssueRecorder } from "../../test/brainIssueRecorder";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { CloudApiError } from "../../../../desktop/src/shared/cloudApiClient";
import type { CloudChatRowSettings } from "../../../../account-directory/src/cloud/contract";
import { createCloudChatMessageQueue } from "./cloudChatMessageQueue";
import { restoreCloudChat, restoreLaneChats, type CloudChatRestoreDeps } from "./cloudChatRestore";

/**
 * A deleted computer's CLI continues on a new computer. The account API is
 * faked (the network boundary); the order of the restore and the move is the
 * contract: the saved address moves only once the CLI runs here.
 */
describe("restoreCloudChat for a CLI", () => {
  const setup = (saved: { copy: boolean; moved?: boolean; moveFails?: boolean; failedReads?: number; activity?: string; screenRevision?: string; capsuleRevision?: string }) => {
    const capsuleBytes = gzipSync(Buffer.from(JSON.stringify({
      v: 1,
      cliHistoryRevision: saved.capsuleRevision,
      capsule: {
        version: 1,
        createdAt: "2026-07-01T00:02:00.000Z",
        source: { provider: "claude", title: "Fix the login page", workGroup: { id: "wg-old", name: "Old group" } },
        cli: { toolType: "claude", provider: "claude", continuation: "resume", conversation: { kind: "claude-jsonl" } },
      },
    })));
    const steps: string[] = [];
    const groups: unknown[] = [];
    const routes: unknown[] = [];
    const places: unknown[] = [];
    let failedReads = saved.failedReads ?? 0;
    const warnings: string[] = [];
    const api = {
      savedSession: async (machineKey: string) => {
        if (failedReads-- > 0) throw new Error("DAEX Cloud is busy.");
        return saved.copy && machineKey === (saved.moved ? "key-new" : "key-old")
          ? { session: {
            kind: "cli", toolType: "claude", title: "Fix the login page", cliRoute: { credentialId: "default", inheritedUnattended: true },
            workGroup: { id: "wg-1", name: "Group" }, parentChatId: "lead-1", spawnKind: "peer", startedAt: "2026-07-01T00:00:00.000Z", statusNote: "Reading",
            lastActivityAt: saved.activity ?? "2026-07-01T00:01:00.000Z", cliHistoryRevision: saved.screenRevision,
          }, format: "text", text: "$ ready\n" }
          : null;
      },
      capsuleManifest: async (machineKey: string) => (machineKey === "key-old"
        ? { sessionKind: "cli", bytes: capsuleBytes.byteLength, parts: 1 }
        : null),
      readCapsulePart: async () => capsuleBytes,
      moveSavedSession: async (fromMachineKey: string, sessionId: string, move: { toMachineKey: string; instanceId: string }) => {
        steps.push(`move ${fromMachineKey}/${sessionId} -> ${move.toMachineKey} by ${move.instanceId}`);
        if (saved.moveFails) throw new Error("ADE Cloud is busy.");
        return { moved: true };
      },
    };
    const deps = {
      api: api as never,
      instanceId: "newbox1234",
      machineKey: "key-new",
      logger: { info: () => {}, warn: (event: string) => warnings.push(event), error: () => {}, debug: () => {} } as never,
      restore: async () => { throw new Error("a CLI never restores as a chat"); },
      adopt: async () => true,
      hold: () => {},
      release: () => {},
      restoreCli: async (args) => {
        routes.push(args.cliRoute);
        groups.push(args.workGroup);
        places.push([args.parentChatId, args.spawnKind, args.startedAt, args.statusNote]);
        steps.push(`restore ${args.sessionId} ${args.capsule ? "with capsule" : "fresh"}`);
        return { sessionId: args.sessionId, restoredWith: "capsule" as const };
      },
    } satisfies CloudChatRestoreDeps;
    const args = { fromMachineKey: "key-old", chatId: "cli-1", laneId: "lane-1", modelId: null, prompt: "Go on.", clientMessageId: "m1", kind: "cli" as const };
    return { api, capsuleBytes, steps, groups, places, routes, warnings, run: () => restoreCloudChat(deps, args) };
  };

  it("never types into a fresh CLI after an unavailable or corrupt history, reporting only corruption", async () => {
    await withBrainIssueRecorder(async (issues) => {
      const busy = setup({ copy: true });
      busy.api.readCapsulePart = async () => { throw new Error("busy"); };
      await expect(busy.run()).rejects.toThrow();
      expect(busy.steps).toEqual([]);
      expect(issues).toEqual([]);
      const damaged = setup({ copy: true });
      damaged.api.readCapsulePart = async () => Buffer.alloc(damaged.capsuleBytes.length);
      await expect(damaged.run()).rejects.toThrow();
      expect(damaged.steps).toEqual([]);
      expect(issues).toEqual([["brain", "cloud_restore", "capsule_corrupt"]]);
    });
  });

  it("neither launches nor moves a CLI when a later screen survived a failed history upload", async () => {
    const screenRevision = "b".repeat(32);
    for (const pair of [
      { screenRevision, capsuleRevision: "a".repeat(32) },
      { screenRevision, capsuleRevision: "a".repeat(32), moved: true },
      { screenRevision },
      { activity: "2026-07-01T00:03:00.000Z" }, // Both saved by an older computer.
    ]) {
      const stale = setup({ copy: true, ...pair });
      await expect(stale.run()).rejects.toThrow();
      expect(stale.steps).toEqual([]);
    }
    const current = setup({ copy: true, screenRevision, capsuleRevision: screenRevision });
    expect(await current.run()).toMatchObject({ promptSent: true, moved: true });
  });

  it("moves the saved copy only after the CLI runs here, moves nothing for a capsule-only CLI, and keeps a running CLI when the move fails", async () => {
    const withCopy = setup({ copy: true });
    expect(await withCopy.run()).toMatchObject({ sessionId: "cli-1", promptSent: true, moved: true });
    expect(withCopy.routes).toEqual([{ credentialId: "default", inheritedUnattended: true }]);
    expect(withCopy.places).toEqual([["lead-1", "peer", "2026-07-01T00:00:00.000Z", "Reading"]]);
    expect(withCopy.steps).toEqual(["restore cli-1 with capsule", "move key-old/cli-1 -> key-new by newbox1234"]);

    // Its screen copy was pruned: the capsule alone restores it, and there is no copy to move.
    const capsuleOnly = setup({ copy: false });
    expect(await capsuleOnly.run()).toMatchObject({ sessionId: "cli-1", moved: false });
    expect(capsuleOnly.steps).toEqual(["restore cli-1 with capsule"]);

    // The CLI already runs: a refused move is logged, and the continue stands.
    const moveFails = setup({ copy: true, moveFails: true });
    expect(await moveFails.run()).toMatchObject({ sessionId: "cli-1", promptSent: true, moved: false });
    expect(moveFails.steps).toHaveLength(2);
    expect(moveFails.warnings).toEqual(["cloud.restore_move_failed"]);
  });

  it("never brings back the capsule's older Workstream Group when the saved copy can't be read", async () => {
    const unreadable = setup({ copy: true, failedReads: 2 });
    await expect(unreadable.run()).rejects.toThrow();
    expect(unreadable.steps).toEqual([]);
    // Read on the second try, or no copy there, so the capsule's own group stands.
    const groups: unknown[] = [];
    for (const saved of [{ copy: true, failedReads: 1 }, { copy: false }]) {
      const cli = setup(saved);
      await cli.run();
      groups.push(...cli.groups);
    }
    expect(groups).toEqual([{ id: "wg-1", name: "Group" }, undefined]);
  });
});

/**
 * A deleted computer's chat continues on a new computer with its fork
 * capsule only when the capsule is as new as the saved transcript, and the
 * capsule outlives a restore that fails: the move keeps it, and it goes
 * only once a restore used it.
 */
describe("restoreCloudChat for a chat", () => {
  const T1 = "2026-11-20T10:00:00.000Z";
  const T2 = "2026-11-20T10:05:00.000Z";
  const transcript = [
    { sessionId: "c1", timestamp: T1, sequence: 1, event: { type: "user_message", text: "Fix the footer." } },
    { sessionId: "c1", timestamp: T2, sequence: 2, event: { type: "done", status: "completed" } },
  ].map((envelope) => JSON.stringify(envelope)).join("\n");

  const setup = (
    transcriptEnd: { at: string | null; sequence: number | null } | undefined,
    failFirst: boolean,
    preflightChat?: CloudChatRestoreDeps["preflightChat"],
    settings?: CloudChatRowSettings,
    source?: { inheritedUnattended?: true; provider?: string },
  ) => {
    const capsuleBytes = gzipSync(Buffer.from(JSON.stringify({
      v: 1,
      capsule: { version: 1, source: { provider: "claude", title: "Footer", ...source }, target: { targetModelId: "claude-sonnet" }, forkTransport: { kind: "claude-jsonl" } },
      ...(transcriptEnd === undefined ? {} : { transcriptEnd }),
    })));
    const state = { copyAt: "key-old", capsuleAt: "key-old" as string | null, failures: failFirst ? 1 : 0 };
    const restores: Parameters<CloudChatRestoreDeps["restore"]>[0][] = [];
    const steps: string[] = [];
    const api = {
      savedChat: async ({ machineKey }: { machineKey: string }) => (machineKey === state.copyAt
        ? {
            chat: { chatId: "c1", machineKey, settings, lastSeq: 2, provider: source?.provider ?? "claude", model: settings?.modelId ?? "claude-sonnet", title: "Footer", forkedFrom: machineKey === "key-new" ? { machineKey: "key-old", chatId: "c1" } : null },
            parts: [{ seq: 1, text: transcript }], hasMore: false, nextBefore: null,
          }
        : null),
      capsuleManifest: async (machineKey: string) => (machineKey === state.capsuleAt ? { sessionKind: "chat", bytes: capsuleBytes.byteLength, parts: 1 } : null),
      readCapsulePart: async () => capsuleBytes,
      moveSavedChat: async (from: string, _chatId: string, move: { toMachineKey: string; keepCapsule?: boolean }) => {
        steps.push(`move ${from} -> ${move.toMachineKey}${move.keepCapsule ? ", capsule kept" : ""}`);
        state.copyAt = move.toMachineKey;
        return { moved: true, chat: { lastSeq: 2, settings, provider: source?.provider ?? "claude" } };
      },
      deleteCapsule: async (machineKey: string) => {
        steps.push(`delete capsule ${machineKey}`);
        state.capsuleAt = null;
        return { deleted: true };
      },
    };
    const deps = {
      api: api as never,
      instanceId: "newbox1234",
      machineKey: "key-new",
      logger: { info: () => {}, warn: () => {} },
      preflightChat,
      restore: async (args) => {
        restores.push(args);
        if (args.credentialId || args.presetId) steps.push(`sign-in ${args.credentialId ?? args.presetId}`);
        steps.push(`restore with ${args.capsule ? "capsule" : "replay"}`);
        if (state.failures-- > 0) throw new Error("The chat could not be made.");
        return { sessionId: "c1", restoredWith: args.capsule ? "capsule" as const : "replay" as const };
      },
      adopt: async () => true,
      hold: () => {},
      release: () => {},
    } satisfies CloudChatRestoreDeps;
    const args = { fromMachineKey: "key-old", chatId: "c1", laneId: "lane-1", modelId: null, prompt: "Go on.", clientMessageId: "m1", kind: "chat" as const };
    return { steps, state, restores, run: (modelId: string | null = null, credentialId?: string, connectionKeyVersion?: string) =>
      restoreCloudChat(deps, { ...args, modelId, credentialId, connectionKeyVersion }) };
  };

  it("restores a generic OpenCode chat only with the original key and a host that confirms it on every attempt", async () => {
    const modelId = "opencode/daex-11111111-1111-4111-8111-111111111111/vendor%2Fmodel";
    const settings = { modelId, connectionKeyVersion: "r1" };
    let checked: typeof settings | undefined;
    const chat = setup(undefined, true, async () => checked, settings, { provider: "opencode" });
    const restore = () => chat.run(modelId, undefined, "r1");
    await expect(restore()).rejects.toThrow();
    checked = settings;
    await expect(chat.run(modelId)).rejects.toThrow();
    await expect(chat.run(modelId, undefined, "r2")).rejects.toThrow();
    expect(chat.steps).toEqual([]);
    await expect(restore()).rejects.toThrow("could not be made");
    checked = { ...settings, connectionKeyVersion: "r2" };
    await expect(restore()).rejects.toThrow();
    expect(chat.restores).toHaveLength(1);
    checked = settings;
    await expect(restore()).resolves.toMatchObject({ restoredWith: "replay" });
    expect(chat.restores[1]).toMatchObject({ ...settings, capsule: null });
  });

  it.each(["current", "stale", "missing"])("keeps agent provenance but drops a different provider's key on restore with a %s capsule", async freshness => {
    const checked = vi.fn(async () => {});
    const missing = freshness === "missing";
    const chat = setup(freshness === "stale" ? { at: T1, sequence: 1 } : { at: T2, sequence: 2 }, false, checked,
      { credentialId: "default", ...(missing ? { inheritedUnattended: true } : {}) }, { inheritedUnattended: true });
    if (missing) chat.state.capsuleAt = null;
    await chat.run("openai/gpt-5.5");
    expect(checked).toHaveBeenCalledWith("openai/gpt-5.5", { inheritedUnattended: true });
    expect(chat.restores[0]).toMatchObject({ modelId: "openai/gpt-5.5", capsule: null, inheritedUnattended: true });
    expect(chat.restores[0]).not.toHaveProperty("credentialId");
  });

  it("uses a newly chosen key on the requested model, and keeps a key on a same-provider model change", async () => {
    const next = setup(undefined, false, undefined, { presetId: "custom" });
    await next.run("openai/gpt-5.5", "default");
    expect(next.restores[0]).toMatchObject({ modelId: "openai/gpt-5.5", credentialId: "default", capsule: null });
    expect(next.restores[0]).not.toHaveProperty("presetId");
    const same = setup(undefined, false, undefined, { credentialId: "default" });
    await same.run("anthropic/claude-opus-5");
    expect(same.restores[0]).toMatchObject({ modelId: "anthropic/claude-opus-5", credentialId: "default" });
  });

  it("checks the chosen key before moving a copy and keeps the same billing when the capsule is stale", async () => {
    const checked: unknown[] = [];
    const chat = setup({ at: T1, sequence: 1 }, false, async (model, route) => {
      checked.push([model, route]);
      if (route.credentialId !== "default") throw new Error("Missing key");
    }, { credentialId: "default" });
    await chat.run();
    expect(checked).toEqual([["claude-sonnet", { credentialId: "default" }]]);
    expect(chat.steps).toEqual(["move key-old -> key-new, capsule kept", "sign-in default", "restore with replay", "delete capsule key-old"]);
  });

  it("keeps a custom provider and refuses a device-only key before changing ownership", async () => {
    const custom = setup({ at: T2, sequence: 2 }, false, async (_, route) => {
      if (route.presetId !== "gateway") throw new Error("Lost custom provider");
    }, { presetId: "gateway" });
    await custom.run();
    expect(custom.steps).toContain("sign-in gateway");
    const local = setup(undefined, false, undefined, { requiresLocalKey: true });
    await expect(local.run()).rejects.toThrow(/original computer/);
    expect(local.steps).toEqual([]);
  });

  it("keeps the original saved chat and capsule when the destination refuses the model", async () => {
    const chat = setup({ at: T2, sequence: 2 }, false, async () => { throw new Error("CLI only"); });
    await expect(chat.run()).rejects.toThrow("CLI only");
    expect(chat.steps).toEqual([]);
  });

  it.each<[string, { at: string | null; sequence: number | null } | undefined, boolean, string[]]>([
    ["a capsule as new as the transcript resumes the agent, and goes once used", { at: T2, sequence: 2 }, false,
      ["move key-old -> key-new, capsule kept", "restore with capsule", "delete capsule key-old"]],
    ["a capsule made before the chat's last turn is not used: the transcript replays", { at: T1, sequence: 1 }, false,
      ["move key-old -> key-new, capsule kept", "restore with replay", "delete capsule key-old"]],
    ["a capsule made before the chat had a turn is not used", { at: null, sequence: null }, false,
      ["move key-old -> key-new, capsule kept", "restore with replay", "delete capsule key-old"]],
    ["an older ADE's capsule with no mark is used as before", undefined, false,
      ["move key-old -> key-new, capsule kept", "restore with capsule", "delete capsule key-old"]],
    ["a restore that fails keeps the capsule: the next try reads it where the copy moved from", { at: T2, sequence: 2 }, true,
      ["move key-old -> key-new, capsule kept", "restore with capsule", "restore with capsule", "delete capsule key-old"]],
  ])("%s", async (_label, transcriptEnd, failFirst, expected) => {
    const chat = setup(transcriptEnd, failFirst);
    if (failFirst) await expect(chat.run()).rejects.toThrow("could not be made");
    expect(await chat.run()).toMatchObject({ sessionId: "c1", moved: true });
    expect(chat.steps).toEqual(expected);
  });
});

/**
 * Contract C3: a lane that comes back on a new computer brings its chats whose
 * computer is gone, each with its own id, and leaves every other chat where it is.
 */
describe("restoreLaneChats", () => {
  it("restores the lane's chats from gone computers (newest copy, read over pages), skips live, own, other-lane, subagent and unreadable ones, and one a message brought back already", async () => {
    const gone = { state: "deleted", deletedAt: 1, reason: "freed" } as const;
    const row = (chatId: string, machineKey: string, laneId: string, updatedAt: number, computer: unknown) =>
      ({ chatId, machineKey, laneId, updatedAt, computer, model: "claude-sonnet", title: chatId, lastSeq: 1 });
    const pages = [
      { chats: [row("first", "key-old", "lane-1", 10, gone), row("first", "key-older", "lane-1", 5, gone), row("live", "key-live", "lane-1", 9, { state: "exists" })], nextCursor: "p2" },
      // Newer than the chat that it reports to: it still comes back after that one.
      { chats: [{ ...row("child", "key-old", "lane-1", 12, gone), parentChatId: "first" }, row("mine", "key-new", "lane-1", 8, gone), row("used", "key-old", "lane-1", 8, gone), row("other-lane", "key-old", "lane-2", 7, gone), row("cli", "key-old", "lane-1", 6, gone),
        // A subagent's transcript, saved beside its parent chat: never a chat of its own.
        { ...row("first:sub:a", "key-old", "lane-1", 11, gone), spawnKind: "native_subagent" }], nextCursor: null },
    ];
    const steps: string[] = [];
    const groups: unknown[] = [];
    const leads: unknown[] = [];
    const parents: unknown[] = [];
    const warnings: string[] = [];
    const api = {
      savedChats: async (args: { projectKey: string; cursor: string | null }) => {
        steps.push(`list ${args.projectKey} ${args.cursor ?? "first"}`);
        return pages[args.cursor ? 1 : 0];
      },
      // The CLI row has no saved transcript: it isn't restored as a chat.
      savedChat: async ({ machineKey, chatId }: { machineKey: string; chatId: string }) => (chatId === "cli"
        ? null
        : { chat: { ...row(chatId, machineKey, "lane-1", 10, gone), ...(chatId === "first" ? { workGroup: { id: "wg-1", name: "Group" }, lead: {} } : {}), ...(chatId === "child" ? { parentChatId: "first", spawnKind: "subagent" } : {}) }, parts: [{ seq: 1, text: "" }], hasMore: false, nextBefore: null }),
      capsuleManifest: async () => null,
      moveSavedChat: async (from: string, chatId: string, move: { toMachineKey: string }) => {
        steps.push(`move ${from}/${chatId} -> ${move.toMachineKey}`);
        return { moved: true, chat: { lastSeq: 1 } };
      },
      savedSession: async () => { throw new Error("a lane's chats never restore as a CLI"); },
    };
    const deps = {
      api: api as never,
      instanceId: "newbox1234",
      machineKey: "key-new",
      logger: { info: () => {}, warn: (event: string) => warnings.push(event) } as never,
      restore: async (args: { sessionId: string; laneId: string; workGroup?: unknown; lead?: unknown; parentChatId?: string | null; spawnKind?: string | null }) => {
        steps.push(`restore ${args.sessionId} in ${args.laneId}`);
        groups.push(args.workGroup);
        leads.push(args.lead);
        if (args.parentChatId) parents.push([args.sessionId, args.parentChatId, args.spawnKind]);
        return { sessionId: args.sessionId, restoredWith: "replay" as const };
      },
      adopt: async () => true,
      hold: () => {},
      release: () => {},
      restoreCli: async () => { throw new Error("a lane's chats never restore as a CLI"); },
    } satisfies CloudChatRestoreDeps;

    // A message restored this one after the list was read: restored again, its new turns would stand twice.
    await restoreCloudChat(deps, { fromMachineKey: "key-old", chatId: "used", laneId: "lane-1", modelId: null, prompt: "", clientMessageId: "m", kind: "chat" });
    steps.length = 0;
    expect(await restoreLaneChats(deps, { laneId: "lane-1", projectKey: "github.com/acme/widgets" })).toBe(2);
    expect(steps).toEqual([
      "list github.com/acme/widgets first",
      "list github.com/acme/widgets p2",
      "move key-old/first -> key-new",
      "restore first in lane-1",
      "move key-old/child -> key-new",
      "restore child in lane-1",
    ]);
    expect(parents).toEqual([["child", "first", "subagent"]]);
    // Each keeps the Workstream Group its copy names; one that names none leaves it to the capsule.
    expect(groups).toEqual([undefined, { id: "wg-1", name: "Group" }, undefined]);
    // A DAEX Lead stays one on its new computer.
    expect(leads).toEqual([undefined, {}, undefined]);
    expect(warnings).toEqual(["cloud.lane_chat_restore_failed"]);
  });
});

/**
 * A chat whose own computer is gone, sent to the live computer that has its
 * lane: two messages at the same moment, the second under the address the
 * first one's restore moves the chat to.
 */
describe("a queued message for a chat that is not here", () => {
  it.each([
    ["is restored into its lane once, then each message is sent once", "restores"],
    ["whose restore already runs gets the messages only after its history", "already runs"],
    ["whose lane a launch here still makes waits, and fails nothing", "lane not made"],
    ["whose restore fails gets no message: both can be sent again", "fails"],
  ])("%s", async (_label, how) => {
    const restoreFails = how === "fails";
    let laneMade = how !== "lane not made";
    const adeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-queue-restore-"));
    const steps: string[] = [];
    const here = new Set(["other-chat"]);
    const message = (messageId: string, machineKey: string) => ({
      messageId, machineKey, chatId: "c1", seq: 1, state: "queued", text: messageId, attachments: [], provider: null, modelId: null,
      createdAt: 1, updatedAt: 1, projectId: null, laneId: "lane-1", clientSendId: messageId, targetKind: "chat",
    });
    const api = {
      computerMessages: async () => [message("m1", "key-old"), message("m2", "key-new")],
      claimComputerMessage: async () => ({}),
      reportComputerMessage: async (_instance: string, messageId: string, report: { state: string }) => { steps.push(`${messageId} ${report.state}`); },
      savedChat: async ({ machineKey }: { machineKey: string }) => (machineKey === "key-old"
        ? { chat: { chatId: "c1", machineKey, lastSeq: 1, model: "claude-sonnet", title: null, forkedFrom: null }, parts: [{ seq: 1, text: "" }], hasMore: false, nextBefore: null }
        : null),
      capsuleManifest: async () => null,
      moveSavedChat: async () => ({ moved: true, chat: { lastSeq: 1 } }),
    } as never;
    const restore: CloudChatRestoreDeps = {
      api, instanceId: "newbox1234", machineKey: "key-new", logger: { info: () => {}, warn: () => {} },
      restore: async ({ sessionId, laneId }) => {
        if (restoreFails) {
          steps.push(`restore ${sessionId} in ${laneId}`);
          throw new Error("The chat could not be made.");
        }
        // The chat's row comes first, its history after.
        here.add(sessionId);
        for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
        steps.push(`restore ${sessionId} in ${laneId}`);
        return { sessionId, restoredWith: "replay" };
      },
      adopt: async () => true, hold: () => {}, release: () => {},
    };
    const queue = createCloudChatMessageQueue({
      instanceId: "newbox1234", adeHome, logger: { info: () => {}, warn: () => {} }, api: async () => api,
      locateChat: async ({ chatId }) => (here.has(chatId) ? { projectId: "p1", rootPath: adeHome } : null),
      restoreChat: async ({ chatId, machineKey, laneId }) => {
        if (!laneMade) return { wait: true };
        await restoreCloudChat(restore, { fromMachineKey: machineKey, chatId, laneId: laneId!, modelId: null, prompt: "", clientMessageId: "m", kind: "chat" });
        return { projectId: "p1", rootPath: adeHome };
      },
      chatRoute: async () => ({ provider: "claude" }),
      waitForChatIdle: async () => true,
      sendChatMessage: async (_project, sessionId, { text }) => { steps.push(`send ${text} to ${sessionId}`); },
    });
    try {
      if (!laneMade) {
        expect([await queue.drain("test"), steps]).toEqual([{ listed: 2, done: false }, []]);
        laneMade = true;
      }
      if (how === "already runs") {
        void restoreCloudChat(restore, { fromMachineKey: "key-old", chatId: "c1", laneId: "lane-1", modelId: null, prompt: "", clientMessageId: "lane", kind: "chat" });
        while (!here.has("c1")) await new Promise((resolve) => setImmediate(resolve));
      }
      expect(await queue.drain("test")).toEqual({ listed: 2, done: true });
    } finally {
      fs.rmSync(adeHome, { recursive: true, force: true });
    }
    expect([steps[0], steps.slice(1).sort()]).toEqual(["restore c1 in lane-1", restoreFails
      ? ["m1 failed", "m2 failed"]
      : ["m1 delivered", "m2 delivered", "send m1 to c1", "send m2 to c1"]]);
  });
});

it.each(["ready", "cancel", "timeout", "deferred", "held_for_sign_in", "settled", "ended", "fatal"])(
  "drains sleeping CLI prompts in sequence with individual claims and reports (%s)", async (scenario) => {
    const adeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cli-batch-"));
    const rows = [3, 1, 2].map((seq) => ({
      seq, messageId: String(seq), text: String(seq), state: "queued", machineKey: "m", chatId: "cli", targetKind: "cli",
    }));
    const claims = new Map<string, string>();
    const reports: string[] = [];
    const typed: string[] = [];
    let settle: ((submitted: boolean) => void) | undefined;
    let first = true;
    const api = {
      computerMessages: async () => rows.filter((row) => ["queued", "sending"].includes(row.state)),
      claimComputerMessage: async (_: string, id: string, claim: string) => {
        const row = rows.find((item) => item.messageId === id)!;
        if (claims.has(id)) expect(claims.get(id)).toBe(claim);
        claims.set(id, claim);
        if (id === "2" && first) {
          if (scenario === "timeout") throw new CloudApiError("timeout", "timeout", 408);
          if (scenario === "cancel") {
            row.state = "cancelled";
            throw new CloudApiError("taken", "message_taken", 409);
          }
        }
        row.state = "sending";
      },
      reportComputerMessage: async (_: string, id: string, report: { state: string; claimId: string }) => {
        expect(report.claimId).toBe(claims.get(id));
        reports.push(id + " " + report.state);
        rows.find((row) => row.messageId === id)!.state = report.state;
      },
    };
    const start = () => createCloudChatMessageQueue({
      instanceId: "computer", adeHome, logger: { info: () => {}, warn: () => {} }, api: async () => api as never,
      locateChat: async () => ({ projectId: "project", rootPath: adeHome }),
      sessionKind: async () => "cli", chatRoute: async () => ({ provider: "claude" }),
      waitForChatIdle: async () => true, sendChatMessage: async () => { throw new Error("unexpected chat"); },
      typeIntoCli: async (_, __, { text, onSignInSettled }) => {
        typed.push(text);
        if (scenario === "settled" && first) {
          settle = onSignInSettled;
          return "held_for_sign_in";
        }
        if (scenario === "fatal") throw new Error("CLI unavailable");
        if ((scenario === "deferred" || scenario === "held_for_sign_in") && first) return scenario;
        return scenario === "ended" ? "ended" : "delivered";
      },
    });
    try {
      vi.useFakeTimers();
      const queue = start();
      const restart = scenario === "held_for_sign_in";
      const retry = scenario === "timeout" || scenario === "deferred" || restart || scenario === "settled";
      expect((await queue.drain("wake")).done).toBe(!retry);
      if (restart) {
        expect(reports).toEqual([]);
        expect(rows.every((row) => row.state === "sending")).toBe(true);
        vi.clearAllTimers();
      }
      first = false;
      if (scenario === "settled") {
        settle!(true);
        // The whole batch must be durable before the next async list returns.
        expect(JSON.parse(fs.readFileSync(path.join(adeHome, "cloud/chat-messages.json"), "utf8")).sent).toEqual(["1", "2", "3"]);
      }
      if (retry) expect((await (restart ? start() : queue).drain("next")).done).toBe(true);
      const all = "1\n\n2\n\n3";
      expect(typed).toEqual(scenario === "cancel" ? ["1\n\n3"] : scenario === "timeout" ? ["1", "2\n\n3"]
        : scenario === "deferred" || restart ? [all, all] : [all]);
      const result = scenario === "ended" || scenario === "fatal" ? "failed" : "delivered";
      expect(reports).toEqual((scenario === "cancel" ? ["1", "3"] : ["1", "2", "3"]).map((id) => id + " " + result));
    } finally {
      vi.useRealTimers();
      fs.rmSync(adeHome, { recursive: true, force: true });
    }
  },
);
