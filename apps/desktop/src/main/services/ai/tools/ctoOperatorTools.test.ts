import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { createCtoOperatorTools, type CtoOperatorToolDeps } from "./ctoOperatorTools";
import { AGENT_CHAT_PERMISSION_MODE_VALUES } from "../../../../shared/types/chat";
import { createCtoSpawnGuard, MAX_CONCURRENT_CTO_SPAWNS } from "../../cto/ctoSpawnGuard";
import { getMachineProviderInstanceStore } from "../../../../../../ade-cli/src/services/providerInstances/providerInstanceStore";

// Mock async execFile on node:child_process (and keep off-thread spawn disabled
// in this unit suite so Windows and POSIX exercise the same deterministic path).
const execFileSyncMock = vi.fn();
vi.mock("../../shared/offThreadSpawn", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    offThreadSpawnEnabled: () => false,
  };
});
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    execFile: (cmd: unknown, argv: unknown, opts: unknown, cb: (err: unknown, stdout?: string) => void) => {
      try {
        const out = execFileSyncMock(cmd, argv, opts);
        queueMicrotask(() => cb(null, typeof out === "string" ? out : ""));
      } catch (error) {
        queueMicrotask(() => cb(error));
      }
    },
  };
});

const baseSession = {
  id: "chat-1",
  laneId: "lane-1",
  provider: "codex",
  model: "gpt-5",
  modelId: "openai/gpt-5-chat-latest",
  status: "idle",
  createdAt: "2026-03-16T00:00:00.000Z",
  lastActivityAt: "2026-03-16T00:00:00.000Z",
} as const;

function buildDeps(overrides: Partial<CtoOperatorToolDeps> = {}): CtoOperatorToolDeps {
  return {
    currentSessionId: "cto-current",
    logger: { warn: vi.fn() },
    defaultLaneId: "lane-1",
    defaultReasoningEffort: "medium",
    resolveExecutionLane: vi.fn().mockResolvedValue("lane-1"),
    laneService: {
      list: vi.fn().mockResolvedValue([]),
      create: vi.fn(),
    } as any,
    prService: null,
    fileService: null,
    sessionService: {
      updateMeta: vi.fn(),
    } as any,
    issueTracker: null,
    listChats: vi.fn().mockResolvedValue([]),
    getChatStatus: vi.fn().mockResolvedValue(null),
    getChatTranscript: vi.fn().mockResolvedValue({
      sessionId: "chat-1",
      entries: [{ role: "user", text: "status?", timestamp: "2026-03-16T00:00:00.000Z" }],
      truncated: false,
      totalEntries: 1,
    }),
    steerChat: vi.fn().mockResolvedValue({ steerId: "steer-1", queued: true }),
    cancelSteer: vi.fn().mockResolvedValue(undefined),
    listSubagents: vi.fn().mockResolvedValue([]),
    approveToolUse: vi.fn().mockResolvedValue(undefined),
    createChat: vi.fn().mockResolvedValue(baseSession),
    updateChatSession: vi.fn().mockResolvedValue(baseSession),
    sendChatMessage: vi.fn().mockResolvedValue(undefined),
    interruptChat: vi.fn().mockResolvedValue(undefined),
    ensureCtoSession: vi.fn().mockResolvedValue({ ...baseSession, id: "cto-session" }),
    ...overrides,
  };
}

describe("createCtoOperatorTools", () => {

  // A scout is changed only from a turn the person typed: a routine, a wake,
  // a webhook or another scout's ask must not rename or re-brain one.
  it.each([
    { personTyped: false, writes: 0 },
    { personTyped: true, writes: 1 },
  ])("updateBot writes the registry only in a turn the person typed ($personTyped)", async ({ personTyped, writes }) => {
    const scout = {
      v: 1, id: "bot_aaaaaaaaaaaaaaaaaaaaaaaaaa", kind: "bot", name: "Research",
      look: { animal: "fox", color: "sky" }, createdAt: "2026-12-01T00:00:00.000Z", createdBy: { kind: "person" },
      project: null, home: null, brain: null, muted: false, status: null, readSeq: 0,
    };
    const write = vi.fn().mockResolvedValue(undefined);
    const tools = createCtoOperatorTools(buildDeps({
      bots: {
        selfBotId: () => "bot_bbbbbbbbbbbbbbbbbbbbbbbbbb",
        list: vi.fn().mockResolvedValue([scout]),
        write,
        ask: vi.fn(),
        personAskedThisTurn: () => personTyped,
      } as any,
    }));

    const result = await (tools.updateBot as any).execute({ changes: [{ botId: scout.id, name: "Market Watch" }] });

    expect(result.success).toBe(personTyped);
    expect(write).toHaveBeenCalledTimes(writes);
    if (writes) expect(write.mock.calls[0]![0]).toEqual([expect.objectContaining({ part: "bot", botId: scout.id, value: expect.objectContaining({ name: "Market Watch" }) })]);
  });

  it("refuses to pop a stash, named lane or not", async () => {
    const gitService = {
      listStashes: vi.fn().mockResolvedValue([
        { oid: "oid-3", ref: "stash@{3}", subject: "feature/lane: latest branch stash", createdAt: "2026-03-16T00:00:00.000Z" },
      ]),
      stashPop: vi.fn().mockResolvedValue({ operationId: "stash-pop" }),
    };
    const deps = buildDeps({ gitService: gitService as any });
    const tools = createCtoOperatorTools(deps);

    const result = await (tools.gitStashPop as any).execute({ laneId: "lane-1" });

    expect(gitService.listStashes).not.toHaveBeenCalled();
    expect(gitService.stashPop).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.error).toContain("does not write repository code");
  });

  it("refuses a named stash ref before looking it up", async () => {
    const gitService = {
      listStashes: vi.fn().mockResolvedValue([
        { oid: "oid-3", ref: "stash@{3}", subject: "feature/lane: latest branch stash", createdAt: "2026-03-16T00:00:00.000Z" },
      ]),
      stashPop: vi.fn(),
    };
    const deps = buildDeps({ gitService: gitService as any });
    const tools = createCtoOperatorTools(deps);

    await expect((tools.gitStashPop as any).execute({ laneId: "lane-1", stashRef: "stash@{0}" }))
      .resolves.toMatchObject({ success: false });

    expect(gitService.listStashes).not.toHaveBeenCalled();
    expect(gitService.stashPop).not.toHaveBeenCalled();
  });

  // The CTO session is pinned to the project's primary lane, so `defaultLaneId`
  // IS primary. A mutating git call with the lane omitted used to mean "write to
  // the primary worktree" — the thing lanes exist to prevent.
  describe("mutating git tools refuse to default the lane", () => {
    const MUTATIONS: Array<[string, Record<string, unknown>]> = [
      ["gitCommit", { message: "wip" }],
      ["gitPush", {}],
      ["gitPull", {}],
      ["gitUndoLastHeadChange", {}],
      ["gitRedoLastHeadChange", {}],
      ["gitStashPush", {}],
      ["gitStashPop", {}],
      ["gitCheckoutBranch", { branch: "feature" }],
      ["gitRebaseContinue", {}],
      ["gitRebaseAbort", {}],
      ["gitMergeAbort", {}],
    ];

    it.each(MUTATIONS)("%s errors instead of falling back to the CTO's lane", async (toolName, args) => {
      const gitService = {
        commit: vi.fn(), push: vi.fn(), pull: vi.fn(),
        undoLastHeadChange: vi.fn(), redoLastHeadChange: vi.fn(),
        stashPush: vi.fn(), stashPop: vi.fn(), listStashes: vi.fn().mockResolvedValue([]),
        checkoutBranch: vi.fn(), rebaseContinue: vi.fn(), rebaseAbort: vi.fn(), mergeAbort: vi.fn(),
      };
      const deps = buildDeps({ gitService: gitService as any });
      const tools = createCtoOperatorTools(deps);

      const result = await (tools[toolName] as any).execute(args);

      expect(result.success).toBe(false);
      expect(result.error).toContain("needs an explicit laneId");
      for (const [name, call] of Object.entries(gitService)) {
        expect(call, `${name} must not run without an explicit lane`).not.toHaveBeenCalled();
      }
    });

    it("refuses the mutation even when the lane is named", async () => {
      const gitService = { commit: vi.fn().mockResolvedValue({ operationId: "commit-1" }) };
      const deps = buildDeps({ gitService: gitService as any });
      const tools = createCtoOperatorTools(deps);

      const result = await (tools.gitCommit as any).execute({ laneId: "lane-9", message: "real work" });

      expect(gitService.commit).not.toHaveBeenCalled();
      expect(result.success).toBe(false);
      expect(result.error).toContain("does not write repository code");
    });

  });

  // These four were wired to `undefined`, so they were advertised in the prompt
  // manifest and registered on every transport but could only ever answer
  // "not available" — the same defect the live-registration work exists to fix.
  describe("supervision tools reach their real implementations", () => {
    it("steers, cancels and interrupts a chat on the machine named, with the live mode there too", async () => {
      const studio = { machineId: "studio-id", name: "Studio", isThisMachine: false };
      const runAction = vi.fn(async (_target: unknown, call: { action: string }) => (
        call.action === "steer" ? { steerId: "steer-9", queued: false } : null
      ));
      const deps = buildDeps({
        crossMachine: {
          homeMachine: () => ({ machineId: "home-id", name: "Home", isThisMachine: true }),
          resolveMachine: vi.fn(async () => studio),
          listMachines: vi.fn(),
          runAction,
          listActions: vi.fn(),
          peekRoster: () => null,
        } as any,
      });
      const tools = createCtoOperatorTools(deps);

      const steered = await (tools.steerChat as any).execute({ sessionId: "chat-7", instruction: "stop", machine: "Studio" });
      const cancelled = await (tools.cancelSteer as any).execute({ sessionId: "chat-7", steerId: "steer-9", machine: "Studio" });
      const interrupted = await (tools.interruptChat as any).execute({ sessionId: "chat-7", machine: "Studio" });

      expect(runAction.mock.calls.map(([target, call]) => [(target as typeof studio).machineId, call])).toEqual([
        ["studio-id", { domain: "chat", action: "steer", args: { sessionId: "chat-7", text: "stop", dispatchMode: "inline", metadata: { sentBy: { kind: "cto", sessionId: "cto-current" } } }, callerChatSessionId: "cto-current" }],
        ["studio-id", { domain: "chat", action: "cancelSteer", args: { sessionId: "chat-7", steerId: "steer-9" }, callerChatSessionId: "cto-current" }],
        ["studio-id", { domain: "chat", action: "interrupt", args: { sessionId: "chat-7" }, callerChatSessionId: "cto-current" }],
      ]);
      expect(deps.steerChat).not.toHaveBeenCalled();
      expect(deps.interruptChat).not.toHaveBeenCalled();
      expect(steered).toMatchObject({ success: true, machineId: "studio-id", steerId: "steer-9", delivery: "live" });
      expect(cancelled).toMatchObject({ success: true, machineId: "studio-id" });
      expect(interrupted).toMatchObject({ success: true, machineId: "studio-id" });
    });

    it("cancelSteer requires the steerId the underlying API needs", async () => {
      const deps = buildDeps();
      const tools = createCtoOperatorTools(deps);

      const result = await (tools.cancelSteer as any).execute({ sessionId: "chat-7", steerId: "steer-1" });

      expect(deps.cancelSteer).toHaveBeenCalledWith({ sessionId: "chat-7", steerId: "steer-1" });
      expect(result).toMatchObject({ success: true, sessionId: "chat-7" });
    });

    it("approveToolUse maps toolUseId onto the service's itemId", async () => {
      const deps = buildDeps();
      const tools = createCtoOperatorTools(deps);

      const result = await (tools.approveToolUse as any).execute({
        sessionId: "chat-7", toolUseId: "item-3", decision: "accept",
      });

      expect(deps.approveToolUse).toHaveBeenCalledWith({
        sessionId: "chat-7", toolUseId: "item-3", decision: "accept",
      });
      expect(result).toMatchObject({ success: true });
    });

  });

  it("rejects a missing lane at the schema layer, not just at execute()", () => {
    const tools = createCtoOperatorTools(buildDeps());

    // The model reads the schema as the contract. Enforcement that lives only
    // in execute() lets it call, fail, and burn a turn.
    for (const name of ["gitCommit", "gitPush", "gitPull", "gitUndoLastHeadChange", "gitMergeAbort"]) {
      const parsed = (tools[name] as any).inputSchema.safeParse({ message: "x", branch: "y" });
      expect(parsed.success, `${name} must require laneId`).toBe(false);
    }

    // Read-only inspection still accepts an omitted lane.
    expect((tools.gitStatus as any).inputSchema.safeParse({}).success).toBe(true);
  });

  // ── Chat tools ──────────────────────────────────────────────────

  describe("chat tools", () => {

    it("omits permissionMode entirely when spawnChat is not given one", async () => {
      const deps = buildDeps();
      const tools = createCtoOperatorTools(deps);

      await (tools.spawnChat as any).execute({ title: "Default worker", modelId: "openai/gpt-5.6-sol" });

      // A substituted default here would be persisted as a real selection and
      // pin the spawned chat to it. Absence has to stay absent.
      expect(deps.createChat).toHaveBeenCalledWith(
        expect.not.objectContaining({ permissionMode: expect.anything() }),
      );
    });

    it("refuses spawnChat and createLane through the spawn guard without creating anything, and counts real spawns", async () => {
      const store = new Map<string, unknown>();
      const db = { getJson: (key: string) => store.get(key) ?? null, setJson: (key: string, value: unknown) => { store.set(key, value); } };
      const spawnGuard = createCtoSpawnGuard({ db });
      const nowIso = new Date().toISOString();
      const liveChildren = Array.from({ length: MAX_CONCURRENT_CTO_SPAWNS }, (_, i) => ({
        sessionId: `child-${i}`,
        laneId: `lane-c${i}`,
        provider: "codex",
        title: `Story ${i}`,
        status: "active",
        startedAt: nowIso,
        endedAt: null,
        lastActivityAt: nowIso,
        orchestrationParentSessionId: "cto-current",
      }));
      const deps = buildDeps({
        spawnGuard,
        listChats: vi.fn().mockResolvedValue(liveChildren),
        laneService: { list: vi.fn().mockResolvedValue([]), create: vi.fn() } as any,
      });
      const tools = createCtoOperatorTools(deps);

      const refused = await (tools.spawnChat as any).execute({ title: "Story 99", modelId: "openai/gpt-5.6-sol" });
      expect(refused).toMatchObject({ success: false, blockedByGuard: true, guardReason: "concurrent_limit" });
      expect(deps.createChat).not.toHaveBeenCalled();
      const refusedLane = await (tools.createLane as any).execute({ name: "Story 99" });
      expect(refusedLane).toMatchObject({ success: false, blockedByGuard: true });
      expect(deps.laneService.create).not.toHaveBeenCalled();

      // With room, the spawn runs and is recorded so a live twin is blocked.
      (deps.listChats as any).mockResolvedValue([]);
      const spawned = await (tools.spawnChat as any).execute({ title: "Story 99", modelId: "openai/gpt-5.6-sol" });
      expect(spawned.success).toBe(true);
      (deps.listChats as any).mockResolvedValue([{
        sessionId: spawned.sessionId,
        laneId: spawned.laneId,
        provider: "codex",
        title: "Story 99",
        status: "active",
        startedAt: nowIso,
        endedAt: null,
        lastActivityAt: nowIso,
        orchestrationParentSessionId: "cto-current",
      }]);
      const duplicate = await (tools.spawnChat as any).execute({ title: "Story 99", modelId: "openai/gpt-5.6-sol" });
      expect(duplicate).toMatchObject({ success: false, blockedByGuard: true, guardReason: "duplicate" });
    });

    it("knows the account of a chat stopped at its limit by any name the new chat would run on it with", async () => {
      const accounts = getMachineProviderInstanceStore();
      const [limited, other, copy] = ["Limited", "Other", "Copy"].map((label) => accounts.create({ provider: "claude", label }).instance);
      for (const [account, email] of [
        [limited, "limited@example.com"],
        [other, "other@example.com"],
        [copy, "limited@example.com"],
      ] as const) {
        fs.mkdirSync(account!.configHome, { recursive: true });
        fs.writeFileSync(path.join(account!.configHome, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: email } }));
      }
      await accounts.refreshAccounts("claude");
      const previousDefault = accounts.getDefault("claude").id;
      accounts.setDefault(limited!.id);
      try {
        const nowIso = new Date().toISOString();
        const child = {
          sessionId: "child-limited",
          laneId: "lane-limited",
          provider: "claude",
          instanceId: limited!.id,
          title: "Fix the bug",
          status: "idle",
          startedAt: nowIso,
          endedAt: null,
          lastActivityAt: nowIso,
          orchestrationParentSessionId: "cto-current",
          usageLimitParkedUntil: nowIso,
        };
        const deps = buildDeps({
          crossMachine: {
            homeMachine: () => ({ machineId: "home-id", name: "Home", isThisMachine: true }),
            resolveMachine: vi.fn(async () => ({ machineId: "studio-id", name: "Studio", isThisMachine: false })),
          } as any,
          listChats: vi.fn().mockResolvedValue([child]),
        });
        // A guard of its own each time: one that let a chat start refuses the next one for that alone.
        const spawn = (instanceId: string, machine?: string) => (createCtoOperatorTools({
          ...deps,
          spawnGuard: createCtoSpawnGuard({ db: null }),
        }).spawnChat as any).execute({ title: "Fix the bug", modelId: "anthropic/claude-sonnet-5", instanceId, machine });

        // The account itself, its email, a copy of its login, and an account that is gone (the default takes its place).
        for (const instanceId of [limited!.id, "limited@example.com", copy!.id, "removed-account"]) {
          expect(await spawn(instanceId), instanceId).toMatchObject({ success: false, guardReason: "duplicate" });
        }
        // The email is the same login on another machine.
        expect(await spawn("limited@example.com", "Studio")).toMatchObject({ success: false, guardReason: "duplicate" });
        expect(deps.resolveExecutionLane).not.toHaveBeenCalled();
        expect(deps.createChat).not.toHaveBeenCalled();

        // Another account takes the work over, also by its email. An email nobody holds here is for the chat's start to refuse.
        for (const instanceId of ["other@example.com", "nobody@example.com"]) {
          expect(await spawn(instanceId), instanceId).toMatchObject({ success: true });
        }

        // Stopped on the copy: the login itself is at that limit too.
        child.instanceId = copy!.id;
        expect(await spawn(limited!.id)).toMatchObject({ success: false, guardReason: "duplicate" });
        // Stopped on an account that is gone: the limit was that one's, so the default takes over.
        child.instanceId = "removed-account";
        expect(await spawn(limited!.id)).toMatchObject({ success: true });
      } finally {
        accounts.setDefault(previousDefault);
        for (const account of [copy, other, limited]) accounts.remove(account!.id);
      }
    });

    it("lets only a read-only helper run on the main checkout", async () => {
      const deps = buildDeps({
        resolveExecutionLane: vi.fn(async ({ requestedLaneId }) => requestedLaneId ?? "lane-fresh"),
        laneService: {
          list: vi.fn().mockResolvedValue([
            { id: "lane-main", laneType: "primary" },
            { id: "lane-work", laneType: "worktree" },
          ]),
          create: vi.fn(),
        } as any,
      });
      const tools = createCtoOperatorTools(deps);
      const modelId = "openai/gpt-5.6-sol";

      for (const permissionMode of [undefined, "edit", "full-auto"] as const) {
        const refused = await (tools.spawnChat as any).execute({ modelId, laneId: "lane-main", permissionMode });
        expect(refused.success, String(permissionMode)).toBe(false);
      }
      expect(deps.createChat).not.toHaveBeenCalled();

      await (tools.spawnChat as any).execute({ modelId, laneId: "lane-main", permissionMode: "plan" });
      await (tools.spawnChat as any).execute({ modelId, laneId: "lane-work", permissionMode: "full-auto" });
      await (tools.spawnChat as any).execute({ modelId });
      // A read-only helper (`permissionMode: "plan"`) omitting laneId reuses the scout's own lane instead of creating a worktree.
      await (tools.spawnChat as any).execute({ modelId, permissionMode: "plan" });
      expect((deps.createChat as any).mock.calls.map(([args]: any[]) => [args.laneId, args.permissionMode ?? null])).toEqual([
        ["lane-main", "plan"],
        ["lane-work", "full-auto"],
        ["lane-fresh", null],
        ["lane-1", "plan"],
      ]);
    });

    it("lets a projectless scout start and manage local read-only background helpers without a project while isolating other scouts", async () => {
      // Chats carry lineage in their summary, tracked CLIs in their row.
      const nativeRows = new Map<string, any>([
        ["other-scout-chat", { id: "other-scout-chat" }],
        ["helper-1", { id: "helper-1" }],
        ["helper-cli", { id: "helper-cli", tracked: true, toolType: "codex", orchestrationParentSessionId: "cto-current" }],
      ]);
      const summaries = new Map<string, any>([
        ["other-scout-chat", { sessionId: "other-scout-chat", orchestrationParentSessionId: "scout-b", status: "idle" }],
        ["helper-1", { sessionId: "helper-1", orchestrationParentSessionId: "cto-current", status: "idle" }],
      ]);
      const deps = buildDeps({
        hasRuntimeProject: false,
        scoutProject: () => null,
        defaultLaneId: "bots-primary",
        sessionService: {
          get: vi.fn((id: string) => nativeRows.get(id) ?? null),
        } as any,
        listChats: vi.fn().mockResolvedValue([
          { sessionId: "helper-1", orchestrationParentSessionId: "cto-current", laneId: "bots-primary", status: "idle" },
          { sessionId: "other-scout-chat", orchestrationParentSessionId: "scout-b", laneId: "bots-primary", status: "idle" },
        ]),
        createChat: vi.fn().mockResolvedValue({
          id: "helper-1",
          laneId: "bots-primary",
          provider: "codex",
          model: "gpt-5.6-sol",
          modelId: "openai/gpt-5.6-sol",
          permissionMode: "plan",
          spawnKind: "subagent",
        }),
        getChatStatus: vi.fn(async (id: string) => summaries.get(id) ?? null),
        getTurnStatus: vi.fn(async (sessionId: string) => ({ sessionId, phase: "running" as const, queuedMessageCount: 0, subagents: [] })),
        getChatTranscript: vi.fn().mockResolvedValue({ entries: [{ role: "assistant", text: "All clear." }] }),
      });
      const tools = createCtoOperatorTools(deps);

      // Write-capable spawnChat without a project still refuses.
      const refusedWrite = await (tools.spawnChat as any).execute({ modelId: "openai/gpt-5.6-sol", title: "Edit repo" });
      expect(refusedWrite.success).toBe(false);
      expect(String(refusedWrite.error)).toContain("pass project");

      // Read-only background helper succeeds locally on the bots-scope lane without calling resolveExecutionLane.
      const spawned = await (tools.spawnChat as any).execute({
        modelId: "openai/gpt-5.6-sol",
        permissionMode: "plan",
        title: "Check logs",
        initialPrompt: "Inspect the error log.",
      });
      expect(spawned.success).toBe(true);
      expect(deps.resolveExecutionLane).not.toHaveBeenCalled();
      expect(deps.createChat).toHaveBeenCalledWith(expect.objectContaining({
        laneId: "bots-primary",
        permissionMode: "plan",
        orchestrationParentSessionId: "cto-current",
      }));

      // The scout can list, inspect, read, message, steer, and interrupt its own local helper without naming a project.
      const listed = await (tools.listChats as any).execute({});
      expect(listed.success).toBe(true);
      expect(listed.chats.map((c: any) => c.sessionId)).toEqual(["helper-1"]);

      const status = await (tools.getChatStatus as any).execute({ sessionId: "helper-1" });
      expect(status.success).toBe(true);
      const transcript = await (tools.getChatTranscript as any).execute({ sessionId: "helper-1" });
      expect(transcript.success).toBe(true);
      const sent = await (tools.sendChatMessage as any).execute({ sessionId: "helper-1", text: "Also check stderr." });
      expect(sent.success).toBe(true);
      const interrupted = await (tools.interruptChat as any).execute({ sessionId: "helper-1" });
      expect(interrupted.success).toBe(true);

      const cli = { sessionId: "helper-cli" };
      expect(await tools.getChatStatus!.execute(cli as never)).toMatchObject({ success: true, session: { phase: "running" } });
      expect(await tools.sendChatMessage!.execute({ ...cli, text: "Check" } as never)).toMatchObject({ success: true });
      expect(await tools.steerChat!.execute({ ...cli, instruction: "Check" } as never)).toMatchObject({ success: true });
      expect(await tools.interruptChat!.execute(cli as never)).toMatchObject({ success: true });

      // Another scout's chat in the same bots scope is NOT reachable locally.
      const otherStatus = await (tools.getChatStatus as any).execute({ sessionId: "other-scout-chat" });
      expect(otherStatus.success).toBe(false);
      expect(String(otherStatus.error)).toContain("pass project");
    });

    it("accepts only the two spawn kinds at the schema layer, defaulting to subagent", () => {
      const tools = createCtoOperatorTools(buildDeps());

      const modelId = "openai/gpt-5.6-sol";
      expect((tools.spawnChat as any).inputSchema.safeParse({ modelId }).data.spawnKind).toBe("subagent");
      expect((tools.spawnChat as any).inputSchema.safeParse({ modelId, spawnKind: "peer" }).success).toBe(true);
      expect((tools.spawnChat as any).inputSchema.safeParse({ modelId, spawnKind: "none" }).success).toBe(false);
    });

    it("exposes the complete ADE permission contract at the schema layer", () => {
      const tools = createCtoOperatorTools(buildDeps());

      // The model reads the schema as the contract; values that fail deeper in
      // the stack burn a turn. Keep this in lockstep with AgentChatPermissionMode
      // and the ADE RPC spawnChat action.
      const modelId = "openai/gpt-5.6-sol";
      for (const permissionMode of AGENT_CHAT_PERMISSION_MODE_VALUES) {
        expect((tools.spawnChat as any).inputSchema.safeParse({ modelId, permissionMode }).success).toBe(true);
      }
      expect((tools.spawnChat as any).inputSchema.safeParse({ modelId, droidPermissionMode: "auto-high" }).success).toBe(true);
      expect((tools.spawnChat as any).inputSchema.safeParse({ modelId, permissionMode: "yolo" }).success).toBe(false);
      expect((tools.spawnChat as any).inputSchema.safeParse({ modelId }).success).toBe(true);
      // ADE never picks the model: the schema requires one.
      expect((tools.spawnChat as any).inputSchema.safeParse({}).success).toBe(false);
    });

  });

  // ── searchCodebase tool ─────────────────────────────────────────
  describe("searchCodebase tool (execFileSync-backed rg)", () => {
    beforeEach(() => {
      execFileSyncMock.mockReset();
    });

    function getTool() {
      const deps = buildDeps();
      const tools = createCtoOperatorTools(deps);
      const tool = tools.searchCodebase as any;
      expect(tool, "searchCodebase tool must be registered").toBeTruthy();
      return tool;
    }

    it("passes dangerous shell characters through argv verbatim (execFileSync avoids shell injection)", async () => {
      execFileSyncMock.mockReturnValue("");
      const tool = getTool();
      const evil = "foo; rm -rf / && echo pwned `whoami` $(id)";

      await tool.execute({ pattern: evil, contextLines: 0 });

      const [cmd, argv] = execFileSyncMock.mock.calls[0];
      expect(cmd, "must call rg directly, not through a shell").toBe("rg");
      expect(Array.isArray(argv), "argv must be an array (no shell string)").toBe(true);
      const sep = (argv as string[]).indexOf("--");
      const sentPattern = (argv as string[])[sep + 1];
      expect(sentPattern, "dangerous chars must be passed through as a literal argv element").toBe(evil);
      // Make sure no arg was concatenated into a shell string.
      for (const a of argv as string[]) {
        expect(typeof a).toBe("string");
      }
    });
  });

  it("routes generic machine actions by owner, confirms simulate, and refuses secret results", async () => {
    const home = { machineId: "home-id", name: "Home", isThisMachine: true };
    const studio = { machineId: "studio-id", name: "Studio", isThisMachine: false };
    const runAction = vi.fn(async () => ({ lanes: [] }));
    const requestApproval = vi.fn(async () => ({ approved: false, reason: "Not yet" }));
    const crossMachine = {
      homeMachine: () => home,
      resolveMachine: vi.fn(async (query: string) => query === "Studio" ? studio : home),
      listMachines: vi.fn(async () => ({ state: "ok", projectOrigin: null, machines: [] })),
      runAction,
      listActions: vi.fn(async () => ({ count: 0, actions: [] })),
      peekRoster: () => null,
    };
    const tools = createCtoOperatorTools(buildDeps({
      crossMachine: crossMachine as any,
      requestApproval,
    }));

    const onHome = await tools.runMachineAction!.execute({ domain: "lane", action: "list" } as never) as any;
    const onStudio = await tools.runMachineAction!.execute({
      machine: "Studio",
      domain: "lane",
      action: "list",
    } as never) as any;
    const secret = await tools.runMachineAction!.execute({
      domain: "account_vault",
      action: "get",
    } as never) as any;
    const simulated = await tools.runMachineAction!.execute({
      machine: "Studio",
      domain: "automation_planner",
      action: "simulate",
      purpose: "try the new automation",
    } as never) as any;

    expect(onHome).toMatchObject({ success: true, machineId: "home-id", isThisMachine: true, readOnly: true });
    expect(onStudio).toMatchObject({ success: true, machineId: "studio-id", isThisMachine: false, readOnly: true });
    expect(secret).toMatchObject({ success: false });
    expect(runAction).toHaveBeenCalledTimes(2);
    expect(requestApproval).toHaveBeenCalledTimes(1);
    expect(simulated).toMatchObject({ success: false, error: "Declined by the user: Not yet" });
  });

  it("gates runMachineAction directly from ADE_ACTION_ACCESS, fails closed on writes/unknown, and asks for sensitive personal reads", async () => {
    const home = { machineId: "home-id", name: "MacBook", isThisMachine: true };
    const win = { machineId: "win-id", name: "windows", isThisMachine: false };
    const runAction = vi.fn(async () => ({ ok: true }));
    const requestApproval = vi.fn(async () => ({ approved: true }));
    const crossMachine = {
      homeMachine: () => home,
      resolveMachine: vi.fn(async (query: string) => query === "windows" ? win : home),
      listMachines: vi.fn(async () => ({ state: "ok", projectOrigin: null, machines: [] })),
      runAction,
      listActions: vi.fn(async () => ({ count: 0, actions: [] })),
      peekRoster: () => null,
    };
    const tools = createCtoOperatorTools(buildDeps({
      crossMachine: crossMachine as any,
      requestApproval,
    }));

    // Declared reads without a read-verb prefix run straight away with no approval card.
    const agStatus = await tools.runMachineAction!.execute({
      machine: "windows",
      domain: "ai",
      action: "antigravitySignInStatus",
    } as never) as any;
    const cliStatus = await tools.runMachineAction!.execute({
      machine: "windows",
      domain: "ai",
      action: "cliLoginStatus",
    } as never) as any;
    expect(agStatus).toMatchObject({ success: true, readOnly: true });
    expect(cliStatus).toMatchObject({ success: true, readOnly: true });
    expect(requestApproval).not.toHaveBeenCalled();

    // Declared writes whose names start with a read verb still require approval.
    const portLease = await tools.runMachineAction!.execute({
      machine: "windows",
      domain: "lane",
      action: "portGetLease",
    } as never) as any;
    const webhookList = await tools.runMachineAction!.execute({
      machine: "windows",
      domain: "automations",
      action: "webhookList",
    } as never) as any;
    const unknownAction = await tools.runMachineAction!.execute({
      machine: "windows",
      domain: "future_domain",
      action: "getSomethingNew",
    } as never) as any;
    expect(portLease).toMatchObject({ success: false, error: expect.stringContaining("changes something") });
    expect(webhookList).toMatchObject({ success: false, error: expect.stringContaining("changes something") });
    expect(unknownAction).toMatchObject({ success: false, error: expect.stringContaining("changes something") });

    // Sensitive personal-data reads still ask with "Access on <machine>" and report readOnly: true.
    const textsMissingPurpose = await tools.runMachineAction!.execute({
      machine: "windows",
      domain: "messages",
      action: "recent",
    } as never) as any;
    expect(textsMissingPurpose).toMatchObject({ success: false, error: expect.stringContaining("personal data") });

    const textsApproved = await tools.runMachineAction!.execute({
      machine: "windows",
      domain: "messages",
      action: "recent",
      purpose: "check for the verification code",
    } as never) as any;
    expect(textsApproved).toMatchObject({ success: true, readOnly: true });
    expect(requestApproval).toHaveBeenCalledWith(expect.objectContaining({
      title: "Access on windows",
    }));

    // Cloud and Cloud iPhone self-approved actions delegate to their own approval
    // gate on the home machine with callerChatSessionId — no double confirmDestructive card.
    requestApproval.mockClear();
    runAction.mockClear();
    const cloudWake = await tools.runMachineAction!.execute({
      machine: "windows",
      domain: "cloud",
      action: "wake",
      args: { machine: "inst_1" },
    } as never) as any;
    const phoneStart = await tools.runMachineAction!.execute({
      domain: "cloud_phone",
      action: "start",
      args: { device: "iphone" },
    } as never) as any;
    expect(cloudWake).toMatchObject({ success: true, isThisMachine: true });
    expect(phoneStart).toMatchObject({ success: true, isThisMachine: true });
    expect(requestApproval).not.toHaveBeenCalled();
    expect(runAction).toHaveBeenNthCalledWith(1, home, expect.objectContaining({
      domain: "cloud",
      action: "wake",
      callerChatSessionId: "cto-current",
    }));
    expect(runAction).toHaveBeenNthCalledWith(2, home, expect.objectContaining({
      domain: "cloud_phone",
      action: "start",
      callerChatSessionId: "cto-current",
    }));
    // DAEX Cloud approval verbs get a tool deadline that outlives the 5-minute approval card.
    expect(tools.runMachineAction!.budgetMs).toBeTypeOf("function");
    const cloudDeleteBudget = (tools.runMachineAction!.budgetMs as (args: unknown) => number)({
      domain: "cloud",
      action: "delete",
    });
    expect(cloudDeleteBudget).toBeGreaterThan(5 * 60_000);

    // Machine-local cloud actions (`cloud.clear_caches`, `cloud_phone.installApp`) on a remote machine
    // stay on the selected remote machine so they read its files/caches, and confirm once at home.
    requestApproval.mockClear();
    runAction.mockClear();
    const remoteCaches = await tools.runMachineAction!.execute({
      machine: "windows",
      domain: "cloud",
      action: "clear_caches",
      purpose: "free disk space on windows",
    } as never) as any;
    const remoteInstall = await tools.runMachineAction!.execute({
      machine: "windows",
      domain: "cloud_phone",
      action: "installApp",
      args: { appPath: "/tmp/App.app" },
      purpose: "install the iOS Simulator build from windows",
    } as never) as any;
    expect(remoteCaches).toMatchObject({ success: true, isThisMachine: false });
    expect(remoteInstall).toMatchObject({ success: true, isThisMachine: false });
    expect(requestApproval).toHaveBeenCalledTimes(2);
    expect(runAction).toHaveBeenNthCalledWith(1, expect.objectContaining({ isThisMachine: false }), expect.objectContaining({ domain: "cloud", action: "clear_caches" }));
    expect(runAction).toHaveBeenNthCalledWith(2, expect.objectContaining({ isThisMachine: false }), expect.objectContaining({ domain: "cloud_phone", action: "installApp", args: { appPath: "/tmp/App.app" } }));
  });

  it("switches reporting on its own child chat with no card, and still asks for any other chat", async () => {
    const studio = { machineId: "studio-id", name: "Studio", isThisMachine: false };
    // A child started from the home machine stores the CTO under its foreign id there.
    const cto = "remote:home-device:cto-current";
    const parents: Record<string, Record<string, unknown>> = {
      "own-child": { orchestrationParentSessionId: cto },
      // An older chat the person took over kept only the banner timestamp.
      "own-taken-over": { orchestrationParentSessionId: cto, spawnKind: "peer", subagentTakeoverPromptShownAt: "2026-12-01T00:00:00.000Z" },
      // Only a foreign id names the CTO on another machine.
      "local-id-child": { orchestrationParentSessionId: "cto-current" },
      "other-child": { orchestrationParentSessionId: "someone-else" },
    };
    const runAction = vi.fn(async (_target: unknown, call: { action: string; args?: { sessionId?: string } }) =>
      call.args?.sessionId === "remote-cli" ? (call.action === "getTurnStatus" ? { sessionId: "remote-cli", phase: "blocked" } : null) :
      call.action === "getSessionSummary" ? { sessionId: call.args?.sessionId, ...parents[call.args?.sessionId ?? ""] } : { ok: true });
    const requestApproval = vi.fn(async () => ({ approved: false, reason: "No" }));
    const tools = createCtoOperatorTools(buildDeps({
      crossMachine: {
        homeMachine: () => studio,
        resolveMachine: vi.fn(async () => studio),
        listMachines: vi.fn(async () => ({ state: "ok", projectOrigin: null, machines: [] })),
        runAction,
        listActions: vi.fn(async () => ({ count: 0, actions: [] })),
        peekRoster: () => null,
      } as any,
      requestApproval,
    }));
    expect(await tools.getChatStatus!.execute({ sessionId: "remote-cli", machine: "Studio" } as never))
      .toMatchObject({ success: true, session: { phase: "blocked" } });
    const setSpawnKind = (sessionId: string, spawnKind: string, purpose?: string) => tools.runMachineAction!.execute({
      machine: "Studio",
      domain: "chat",
      action: "setSpawnKind",
      // The release marker is the tool's to set, never the model's.
      args: { sessionId, spawnKind, actingAgentSessionId: "forged" },
      ...(purpose ? { purpose } : {}),
    } as never) as Promise<any>;

    expect(await setSpawnKind("own-child", "peer")).toMatchObject({ success: true });
    expect(await setSpawnKind("own-child", "subagent")).toMatchObject({ success: true });
    expect(requestApproval).not.toHaveBeenCalled();
    expect(runAction).toHaveBeenCalledWith(studio, expect.objectContaining({
      action: "setSpawnKind", args: { sessionId: "own-child", spawnKind: "peer", actingAgentSessionId: cto },
    }));
    expect(runAction).toHaveBeenCalledWith(studio, expect.objectContaining({
      action: "setSpawnKind", args: { sessionId: "own-child", spawnKind: "subagent", actingAgentSessionId: cto },
    }));

    // Another parent's chat, or reports back on for a chat marked taken over: the card as before.
    expect(await setSpawnKind("other-child", "peer")).toMatchObject({ success: false, error: expect.stringContaining("changes something") });
    expect(await setSpawnKind("other-child", "peer", "stop its reports")).toMatchObject({ success: false, error: "Declined by the user: No" });
    expect(await setSpawnKind("own-taken-over", "subagent", "turn its reports back on")).toMatchObject({ success: false });
    expect(await setSpawnKind("local-id-child", "peer", "stop its reports")).toMatchObject({ success: false });
    expect(requestApproval).toHaveBeenCalledTimes(3);
    expect(runAction).not.toHaveBeenCalledWith(studio, expect.objectContaining({ args: expect.objectContaining({ sessionId: "other-child", spawnKind: "peer" }) }));
  });

});
