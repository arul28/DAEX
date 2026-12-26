import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdeCardPayload, AdeCardRead } from "../../../shared/adeCard";
import type { CloudAccountState, CloudAgentAlwaysAllowRule } from "../../../shared/adeCloud";
import { CLOUD_LANE_APPROVAL_METADATA_KEY, type CloudLaneApprovalCardMetadata } from "../../../shared/cloudLaneApprovalCard";
import { cloudCatalog } from "../../../../../account-directory/src/cloud/plans";
import { createDefaultLeadConfig } from "../../../shared/lead";
import type { PermissionLevel } from "../../../shared/permissionLadder";
import type { SessionWorkGroup } from "../../../shared/workGroups";
import { CLOUD_MAC_NAME } from "../../../shared/cloudMac";
import { buildCloudAgentActionsBundle, type CloudAgentActionDeps, type CloudApproval, type CloudCallerIdentity } from "./cloudAgentActions";
import { createCloudExternalApprovalBroker } from "./cloudExternalApprovalBroker";

/**
 * Who may let an agent spend the account's hours or delete a machine. The person
 * decides: a new computer asks them on a card, a full-auto chat's too, unless
 * they always allowed it. An automation they saved never asks for a start.
 * Else, with nobody to ask the answer is no, also for deleting a machine the
 * agent didn't make, and while ADE can't read the account's hours.
 */
/** The DAEX Cloud Mac offer, as the catalog sends it. */
const MAC_OFFER = {
  label: "Mac", cpu: 6, memoryGb: 8, driveGb: 20, creditMilliPerMinute: 500, stopAfterIdleMinutes: 5,
  startSeconds: { min: 20, max: 60 }, summary: "A macOS computer.", keeps: "Only its drive is kept.", providers: [],
};

describe("ADE Cloud agent actions: approvals", () => {
  let accounts = 0;
  function setup(options: {
    level?: PermissionLevel | null;
    automation?: boolean;
    madeBy?: string;
    answer?: "yes" | "no" | "never" | "alternative" | "always_agent" | "always_project" | "always_all";
    /** Whether the person clicked the card (`byPerson: true` by default in tests when answering always-allow). */
    byPerson?: boolean;
    /** The account's saved always-allow rules. */
    alwaysAllow?: readonly CloudAgentAlwaysAllowRule[];
    /** Caller identity resolver (e.g. a scout with a canonical botId). */
    callerIdentity?: (chatSessionId: string) => CloudCallerIdentity | null;
    /** Workstream Group planned for a cloud child launch. */
    plannedWorkGroup?: { group: SessionWorkGroup; createdForParent: boolean } | null;
    /** Override the phase returned by `host.start` (e.g. "failed"). */
    startPhase?: "running" | "failed" | "cancelled";
    /** Override `created` returned by `host.start` (e.g. race with an earlier start). */
    startCreated?: boolean;
    spendUnreadable?: boolean;
    /** A lane launch this brain holds, already in this phase. */
    launchPhase?: "failed" | "running";
    noCredits?: boolean;
    /** The size that launch was started with, and the one first asked for when the server moved it up since. */
    savedSize?: string;
    askedSize?: string;
    /** How that size was chosen. */
    savedChoice?: "default" | "picked";
    /** The catalog offers the DAEX Cloud Mac (`catalog.mac`). */
    macOffered?: boolean;
    /** That launch was started on a Mac. */
    savedOs?: "mac";
    /** Override the test box's state, OS or shape (for wake tests). */
    boxState?: "asleep" | "running" | "starting" | "stopped";
    boxOs?: "linux" | "mac";
    boxShape?: string;
    /** The computer lost its DAEX sign-in. */
    signedOut?: true;
    /** Attach a real native out-of-chat approval broker (desktop modal + phone push). */
    withExternalApprovals?: boolean;
    /** The person's saved "no" to agents on Linux computers. */
    linuxRefusedAt?: number;
    /** Optional hooks invoked before resolving `permissionLevel` / `requestChatInput` (e.g. to advance fake clocks). */
    onPermissionLevel?: () => void;
    onRequestChatInput?: () => void;
    /** Holds each card open until the test answers it, like a person who is away. */
    answerLater?: true;
  } = {}) {
    const ran: string[] = [];
    const cards: string[] = [];
    const cardBodies: string[] = [];
    const cardRequests: Array<{ title: string; body: string; providerMetadata?: Record<string, unknown>; questions?: Array<{ options?: Array<{ label: string; value?: string; recommended?: boolean }> }> }> = [];
    const notices: string[] = [];
    /** Lane work checks: each may wake an asleep computer, which uses hours. */
    const checks: string[] = [];
    const starts: Array<{ args: { cloud?: unknown; chat?: { create?: Record<string, unknown> } }; requestedAt?: number }> = [];
    const parentWorkGroupsSet: Array<{ chatSessionId: string; group: SessionWorkGroup }> = [];
    const workGroupPlanCalls: Array<{ chatSessionId: string; originUrl: string | null }> = [];
    let rules: CloudAgentAlwaysAllowRule[] = [...(options.alwaysAllow ?? [])];
    let linuxRefusedAt: number | null = options.linuxRefusedAt ?? null;
    // The account's one question is shared by every action bundle of one account in a brain.
    const accountScope = `account_${(accounts += 1)}`;
    const box = {
      instanceId: "inst_1",
      name: "lane box",
      machineKey: "mk_1",
      type: "box",
      shapeId: options.boxShape ?? "4x8",
      hoursRate: 1,
      state: options.boxState ?? "asleep",
      ...(options.boxOs ? { os: options.boxOs } : {}),
      ...(options.signedOut ? { signedOut: true as const } : {}),
      lane: { laneId: "lane_1", laneName: "Fix login", projectOrigin: "github.com/acme/widgets" },
    };
    const accountState = options.macOffered
      ? { hours: { state: "none" }, catalog: { ...cloudCatalog({ pro: false, max: false }), mac: MAC_OFFER } }
      : { hours: { state: options.noCredits ? "zero" : "none" } };
    const open: Array<{ chatSessionId: string; answer(choice: string | null, byPerson?: boolean, size?: string): void }> = [];
    const told: string[] = [];
    const externalApprovals = options.withExternalApprovals ? createCloudExternalApprovalBroker() : null;
    const externalPushes: string[] = [];
    if (externalApprovals) {
      externalApprovals.registerHooks({
        isAvailable: () => true,
        onPush: (request) => externalPushes.push(request.id),
      });
    }
    const deps = {
      accountScope: () => accountScope,
      machines: {
        list: async () => ({ state: "ok", machines: [box], account: options.spendUnreadable ? null : accountState }),
        account: async () => {
          if (options.spendUnreadable) throw new Error("ADE Cloud account read timed out");
          return accountState as unknown as CloudAccountState;
        },
        run: async (action: { action: string }) => {
          ran.push(action.action);
          return { ok: true };
        },
        instanceMetadata: async () => (options.madeBy ? { ade_made_by_chat: options.madeBy } : {}),
        recentInstances: () => [],
      },
      alwaysAllow: {
        read: async () => ({ alwaysAllow: rules, linuxRefusedAt }),
        update: async (build) => {
          const next = build({ alwaysAllow: rules, linuxRefusedAt });
          if (next) {
            rules = next.alwaysAllow;
            if (next.linuxRefusedAt !== undefined) linuxRefusedAt = next.linuxRefusedAt;
            ran.push("always_allow");
          }
          return { alwaysAllow: rules, linuxRefusedAt };
        },
      } satisfies CloudAgentActionDeps["alwaysAllow"],
      laneLaunch: () => ({
        status: async (launchId: string) => (options.launchPhase
          ? { launch: { launchId, kind: "chat", phase: options.launchPhase, cloud: { handedOff: false, sizeId: options.savedSize ?? "small", sizeChoice: options.savedChoice, ...(options.askedSize ? { askedSize: { sizeId: options.askedSize } } : {}), ...(options.savedOs ? { os: options.savedOs } : {}) } }, madeByChat: "chat_1" }
          : null),
        start: async (input: { args: { cloud?: unknown; chat?: { create?: Record<string, unknown> } }; requestedAt?: number }) => {
          starts.push(input);
          ran.push("lane_launch");
          return {
            status: { launch: { phase: options.startPhase ?? "running" } },
            created: options.startCreated ?? !options.launchPhase,
          };
        },
      }),
      // The computer's grower: an 8 GB disk growing to 16 GB.
      diskGrow: () => ({
        growToFit: async () => ({ state: "growing", fromGb: 8, toGb: 16, message: "growing" }),
      }),
      // A lane's account side: its computer, its work (all on GitHub), its delete and its free.
      lanes: {
        account: () => ({
          readInstance: async () => ({ id: "inst_1", metadata: options.madeBy ? { ade_made_by_chat: options.madeBy } : {} }),
          workState: async ({ instanceId }: { instanceId: string }) => {
            checks.push(instanceId);
            return { unpushed: false, unpushedLanes: [], message: null };
          },
          deleteLane: async () => {
            ran.push("lane_delete");
            return { ok: true, message: "Deleted.", chatsKept: false };
          },
          freeLane: async () => {
            ran.push("lane_free");
            return { ok: true, message: "Kept for later.", lane: null };
          },
          lanesWithoutComputer: async () => [],
        }),
        client: async () => ({ listSavedChats: async () => ({ chats: [], nextCursor: null }) }),
        api: () => null,
      },
      approvals: {
        ...(options.answerLater
          ? {
              cloudUse: {
                rootOf: async (id: string) => id,
                turnOf: async () => "turn_1",
                canTell: async () => true,
                tell: async (id: string, note: string) => { told.push(`${id}: ${note}`); },
                note: async (id: string, note: string) => { told.push(`${id} (later): ${note}`); },
                closeStale: async () => undefined,
              },
            }
          : {}),
        requestChatInput: async (card: { chatSessionId: string; signal?: AbortSignal; title: string; body: string; providerMetadata?: Record<string, unknown>; questions?: Array<{ options?: Array<{ label: string; value?: string; recommended?: boolean }> }> }) => {
          options.onRequestChatInput?.();
          cards.push(card.title);
          cardBodies.push(card.body);
          cardRequests.push(card);
          if (options.answerLater) {
            return await new Promise((resolve) => {
              card.signal?.addEventListener("abort", () => resolve({ decision: "cancel", answers: {} }));
              open.push({
                chatSessionId: card.chatSessionId,
                answer: (choice, byPerson = true, size) => resolve(choice
                  ? { decision: "accept", answers: { decision: [choice], ...(size ? { size: [size] } : {}) }, ...(byPerson ? { byPerson } : {}) }
                  : { decision: "decline", answers: {}, byPerson: true }),
              });
            });
          }
          return {
            decision: "accept",
            answers: { decision: [options.answer ?? "no"] },
            ...(options.byPerson === false ? {} : { byPerson: true }),
          };
        },
        permissionLevel: () => {
          options.onPermissionLevel?.();
          return options.level ?? null;
        },
        callerIdentity: async (chatSessionId: string) => options.callerIdentity?.(chatSessionId) ?? { kind: "chat", id: chatSessionId, label: "Fix login chat" },
        isAutomationRun: async () => options.automation ?? false,
        planWorkGroup: async (chatSessionId: string, opts: { originUrl: string | null }) => {
          workGroupPlanCalls.push({ chatSessionId, originUrl: opts.originUrl });
          return options.plannedWorkGroup ?? null;
        },
        setParentWorkGroup: async (chatSessionId: string, group: SessionWorkGroup) => {
          parentWorkGroupsSet.push({ chatSessionId, group });
        },
        notice: (_chatSessionId: string, message: string) => {
          notices.push(message);
        },
      },
      ...(externalApprovals ? { externalApprovals } : {}),
    } as unknown as CloudAgentActionDeps;
    const bundle = buildCloudAgentActionsBundle(deps);
    return {
      actions: bundle.actions,
      approvePhoneStart: bundle.approvePhoneStart,
      deps,
      ran,
      cards,
      cardBodies,
      cardRequests,
      notices,
      starts,
      checks,
      parentWorkGroupsSet,
      workGroupPlanCalls,
      getRules: () => rules,
      getRefusedAt: () => linuxRefusedAt,
      cloudUseHost: bundle.cloudUseHost,
      open,
      told,
      externalApprovals,
      externalPushes,
    };
  }

  const person: CloudApproval = { by: "person" };
  const agent: CloudApproval = { by: "agent", chatSessionId: "chat_1" };
  const shell: CloudApproval = { by: "agent", chatSessionId: null };
  const rule: CloudApproval = { by: "agent", chatSessionId: null, automation: true };
  const allLinux: CloudAgentAlwaysAllowRule = { id: "all:linux", scope: "all", os: "linux", target: null, label: null, createdAt: 1 };
  const allMac: CloudAgentAlwaysAllowRule = { id: "all:mac", scope: "all", os: "mac", target: null, label: null, createdAt: 1 };
  const macLaunchArgs = {
    originUrl: "https://github.com/acme/widgets.git",
    launch: { launchId: "4c7c2f4e-9a51-4d0e-8c1a-3f6b2d9e7a10", kind: "lane", laneName: "Fix login", cloud: { os: "mac" } },
  };
  const laneLaunchArgs = {
    originUrl: "https://github.com/acme/widgets.git",
    launch: { launchId: "0b7c2f4e-9a51-4d0e-8c1a-3f6b2d9e7a10", kind: "lane", laneName: "Fix login", cloud: { sizeId: "small" } },
  };
  const mediumLaunchArgs = { ...laneLaunchArgs, launch: { ...laneLaunchArgs.launch, cloud: { sizeId: "medium" } } };

  it.each([
    // A size change and a delete of a machine this chat didn't make are the person's alone: a full-auto chat
    // asks them on a card; an automation run or an ADE MCP app has nobody to ask, so it is refused with no card.
    ["a full-auto chat asks the person on a card to change a computer's size", agent, { level: "full-auto" }, "resize", { machine: "lane box", shape: "4x8" }, null, 1],
    ["an automation run may not change a computer's size", { by: "agent", chatSessionId: null, automation: true }, {}, "resize", { machine: "lane box", shape: "4x8" }, null, 0],
    ["an app on ADE MCP may not change a computer's size", { by: "agent", chatSessionId: null, viaAdeMcp: true }, {}, "resize", { machine: "lane box", shape: "4x8" }, null, 0],
    ["a full-auto chat asks the person on a card to delete a machine it didn't make", agent, { level: "full-auto", madeBy: "chat_other" }, "delete", { machine: "inst_1" }, null, 1],
    ["the person's yes on that card deletes it", agent, { level: "full-auto", madeBy: "chat_other", answer: "yes" }, "delete", { machine: "inst_1" }, "delete", 1],
    ["an automation run may not delete a machine it didn't make", { by: "agent", chatSessionId: null, automation: true }, { madeBy: "chat_other" }, "delete", { machine: "inst_1" }, null, 0],
    ["a full-auto agent deletes the machine its chat made", agent, { level: "full-auto", madeBy: "chat_1" }, "delete", { machine: "inst_1" }, "delete", 0],
    ["a full-auto chat asks the person on a card to sign in a resting computer, though it may wake one alone", agent, { level: "full-auto", signedOut: true }, "computer_sign_in", { machine: "inst_1" }, null, 1],
    ["the person's yes on that card signs it in", agent, { level: "full-auto", signedOut: true, answer: "yes" }, "computer_sign_in", { machine: "inst_1" }, "sign-in", 1],
    ["plan mode changes nothing", agent, { level: "plan" }, "resize", { machine: "lane box", shape: "4x8" }, null, 0],
    ["a shell with no chat is refused", shell, {}, "delete", { machine: "inst_1" }, null, 0],
    ["an attended agent asks, and no stops it", agent, { level: "ask", answer: "no" }, "delete", { machine: "inst_1" }, null, 1],
    ["an attended agent asks, and yes runs it", agent, { level: "ask", answer: "yes" }, "resize", { machine: "lane box", shape: "4x8" }, "resize", 1],
    // A new computer is the person's yes too, a full-auto chat's included. An automation never asks: its own computer,
    // its Mac and one more that its chat agent starts all go ahead, because the person saved it.
    ["a full-auto chat asks the person on a card to start a computer", agent, { level: "full-auto" }, "lane_launch", laneLaunchArgs, null, 1],
    ["the person's yes on that card starts it", agent, { level: "full-auto", answer: "yes" }, "lane_launch", laneLaunchArgs, "lane_launch", 1],
    ["an automation's own computer starts with no card", rule, {}, "lane_launch", mediumLaunchArgs, "lane_launch", 0],
    ["with credits ADE can't read, an automation starts none", rule, { spendUnreadable: true }, "lane_launch", mediumLaunchArgs, null, 0],
    ["an automation's chat agent starts one more with no card", agent, { automation: true }, "lane_launch", laneLaunchArgs, "lane_launch", 0],
    // The same launch id again on a failed launch makes it a new computer: the gates of a first start, now.
    ["a full-auto chat's retry of a failed launch asks on a card", agent, { level: "full-auto", launchPhase: "failed" }, "lane_launch", laneLaunchArgs, null, 1],
    ["a retry needs no first message: the launch has its own", person, { launchPhase: "failed" }, "lane_launch", { ...laneLaunchArgs, launch: { launchId: laneLaunchArgs.launch.launchId, kind: "chat" } }, "lane_launch", 0],
    ["a launch still running is only read again, asking nothing", agent, { level: "full-auto", launchPhase: "running" }, "lane_launch", laneLaunchArgs, "lane_launch", 0],
    // Deleting a lane (`ade cloud lanes delete`): a delete like any other. One card offers Delete lane, Keep for later and Cancel.
    ["a full-auto chat asks the person on a card to delete a lane whose computer it didn't make", agent, { level: "full-auto", madeBy: "chat_other" }, "lane_delete", { lane: "Fix login" }, null, 1],
    ["the person's Keep for later on that card frees the computer and deletes nothing", agent, { level: "ask", answer: "alternative" }, "lane_delete", { lane: "Fix login" }, "lane_free", 1],
    ["a full-auto agent asks the person even for a lane whose computer its chat made (its saved chats go too)", agent, { level: "full-auto", madeBy: "chat_1" }, "lane_delete", { lane: "Fix login" }, null, 1],
    ["an automation run may not delete a lane whose computer it didn't make", { by: "agent", chatSessionId: null, automation: true }, { madeBy: "chat_other" }, "lane_delete", { lane: "Fix login" }, null, 0],
    ["a shell with no chat may not delete a lane", shell, {}, "lane_delete", { lane: "Fix login" }, null, 0],
    // A failed Mac launch starts again as a Mac.
    ["a full-auto chat asks the person on a card to start a Mac", agent, { level: "full-auto", macOffered: true }, "lane_launch", macLaunchArgs, null, 1],
    ["the person's yes on that card starts the Mac", agent, { level: "full-auto", macOffered: true, answer: "yes" }, "lane_launch", macLaunchArgs, "lane_launch", 1],
    ["a full-auto agent's retry of a failed Mac launch asks the person again", agent, { level: "full-auto", macOffered: true, launchPhase: "failed", savedOs: "mac" }, "lane_launch", laneLaunchArgs, null, 1],
    ["an automation starts a Mac with no card", rule, { macOffered: true }, "lane_launch", macLaunchArgs, "lane_launch", 0],
  ] as const)("%s", async (_label, approval, options, verb, args, expectedRun, expectedCards) => {
    const { actions, ran, cards, checks } = setup(options);
    const call = (actions as unknown as Record<string, (args: unknown) => Promise<unknown>>)[verb]!({ ...args, approval });
    if (expectedRun) {
      await expect(call).resolves.toBeTruthy();
      expect(ran).toEqual([expectedRun]);
    } else {
      await expect(call).rejects.toMatchObject({ code: "cloud_declined" });
      expect(ran).toEqual([]);
    }
    expect(cards).toHaveLength(expectedCards);
    // A lane's work check runs only for the card a person reads: never for a caller ADE refuses or answers alone.
    expect(checks).toHaveLength(verb === "lane_delete" ? expectedCards : 0);
  });

  // The server starts such a Retry at the size first asked for when there are no credits for the bigger one.
  it.each([
    ["a Small that setup had moved up to Medium starts again with no credits", "default", "small", true],
    ["a Medium somebody picked doesn't", "picked", undefined, false],
  ] as const)("a Retry of a failed launch: %s", async (_label, savedChoice, askedSize, starts) => {
    const { actions, ran, cardBodies } = setup({ level: "full-auto", answer: "yes", noCredits: true, launchPhase: "failed", savedSize: "medium", savedChoice, askedSize });
    const call = actions.lane_launch!({ ...laneLaunchArgs, approval: agent } as never);
    await (starts ? expect(call).resolves.toBeTruthy() : expect(call).rejects.toThrow(/credits/));
    expect(ran).toEqual(starts ? ["lane_launch"] : []);
    expect(cardBodies).toEqual(starts ? [expect.stringContaining("Small computer")] : []);
  });

  // `large` named 4 CPU and 16 GB of either kind before sizes had names of their own. Read as today's Large, an older
  // command would halve an X-Large's memory; whatever does lower it says so where the person decides.
  it.each([
    ["the older `large` never lowers an X-Large's memory", 16, { shape: "large" }, null, null],
    ["the older `large` on a Large gives 16 GB", 8, { shape: "large" }, "4x16", null],
    ["the older `4x8` on an X-Large says the memory goes down", 16, { shape: "4x8" }, "4x8", /memory goes down from 16 GB to 8 GB/],
    ["the size Large on an X-Large says the memory goes down", 16, { size: "large" }, "4x8", /memory goes down from 16 GB to 8 GB/],
  ] as const)("resize: %s", async (_label, memoryGb, asked, expected, says) => {
    const { actions, deps, cardBodies } = setup({ level: "ask", answer: "yes" });
    const shapes: string[] = [];
    const list = await deps.machines.list();
    Object.assign(deps.machines, {
      list: async () => ({ ...list, machines: list.machines.map((box) => ({ ...box, type: "vm", shapeId: `4x${memoryGb}`, resources: { cpu: 4, memoryGb, diskGb: 20 } })) }),
      run: async (action: { shape: string }) => {
        shapes.push(action.shape);
        return { ok: true, message: "Resizing." };
      },
    });
    const call = actions.resize!({ machine: "lane box", ...asked, approval: agent } as never) as Promise<{ message: string }>;
    if (!expected) {
      await expect(call).rejects.toThrow(/already X-Large/);
      expect([shapes, cardBodies]).toEqual([[], []]);
      return;
    }
    const { message } = await call;
    expect(shapes).toEqual([expected]);
    for (const text of [cardBodies[0]!, message]) {
      if (says) expect(text).toMatch(says);
      else expect(text).not.toMatch(/goes down/);
    }
  });

  // Only the start that names a Mac makes one: a launch without `os` goes to Linux, whatever the person saved.
  it.each([
    ["a launch that names a Mac starts a Mac", macLaunchArgs, "mac"],
    ["a launch without os starts Linux", laneLaunchArgs, undefined],
  ] as const)("%s", async (_label, args, os) => {
    const { actions, starts } = setup({ macOffered: true });

    await actions.lane_launch!({ ...args, approval: person } as never);

    expect(starts).toHaveLength(1);
    expect((starts[0]!.args.cloud as { os?: string }).os).toBe(os);
  });

  // Nobody watches a cloud lane an agent starts: its chat must not stop at a prompt its starter never had.
  // A level the starter named stays, and a starter that asks first gives nothing more.
  it.each([
    ["a full-auto chat's cloud chat runs at full auto", "full-auto", {}, { permissionMode: "full-auto", claudePermissionMode: "bypassPermissions" }],
    ["an Auto chat's cloud chat runs on Auto", "auto", {}, { permissionMode: "auto", claudePermissionMode: "auto" }],
    ["the access it names stays", "full-auto", { permissionMode: "plan" }, { permissionMode: "plan", claudePermissionMode: undefined }],
    ["a chat that asks first gives no more than the default", "ask", {}, { permissionMode: undefined, claudePermissionMode: undefined }],
  ] as const)("%s", async (_label, level, named, expected) => {
    const { actions, starts } = setup({ level, answer: "yes" });
    const launch = {
      ...laneLaunchArgs.launch,
      kind: "chat",
      prompt: "Fix it",
      chat: { create: { provider: "claude", model: "claude-opus-5-5", ...named }, message: { text: "Fix it" } },
    };

    await actions.lane_launch!({ ...laneLaunchArgs, launch, approval: agent } as never);

    const { create } = (starts[0]!.args as unknown as { chat: { create: Record<string, unknown> } }).chat;
    expect({ permissionMode: create.permissionMode, claudePermissionMode: create.claudePermissionMode }).toEqual(expected);
  });

  it("strips chat.create.lead for non-person callers, preserves it for person callers, and captures requestedAt before pre-start awaits", async () => {
    const leadConfig = createDefaultLeadConfig({ seed: "cloud-lead-authz" });
    const makeLaunch = () => ({
      ...laneLaunchArgs,
      launch: {
        ...laneLaunchArgs.launch,
        kind: "chat",
        prompt: "Coordinate release",
        chat: {
          create: { provider: "claude", model: "claude-opus-5-5", lead: leadConfig },
          message: { text: "Coordinate release" },
        },
      },
    });

    // Person caller preserves `lead`.
    const personEnv = setup();
    await personEnv.actions.lane_launch!({ ...makeLaunch(), approval: person } as never);
    expect(personEnv.starts[0]!.args.chat?.create?.lead).toEqual(leadConfig);

    // Agent, automation, and CLI callers strip `lead` even after approval.
    for (const nonPerson of [
      agent,
      rule,
      { by: "agent", chatSessionId: null, viaCli: true } as CloudApproval,
    ]) {
      const env = setup({ level: "full-auto", answer: "yes", withExternalApprovals: true });
      const call = env.actions.lane_launch!({ ...makeLaunch(), approval: nonPerson } as never);
      if (nonPerson.by === "agent" && nonPerson.viaCli) {
        const pending = await vi.waitFor(() => {
          const list = env.externalApprovals!.listPending();
          expect(list).toHaveLength(1);
          return list[0]!;
        });
        env.externalApprovals!.respond(pending.id, { decision: "accept" });
      }
      await call;
      expect(env.starts[0]!.args.chat?.create).not.toHaveProperty("lead");
    }

    // `requestedAt` is stamped BEFORE async pre-start awaits (permissionLevel / approval card / planWorkGroup).
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_700_000_000_000);
    try {
      const env = setup({
        level: "full-auto",
        answer: "yes",
        onPermissionLevel: () => { vi.advanceTimersByTime(5_000); },
        onRequestChatInput: () => { vi.advanceTimersByTime(10_000); },
      });
      await env.actions.lane_launch!({ ...makeLaunch(), approval: agent } as never);
      expect(env.starts).toHaveLength(1);
      expect(Date.now()).toBeGreaterThanOrEqual(1_700_000_015_000);
      expect(env.starts[0]!.requestedAt).toBe(1_700_000_000_000);
    } finally {
      vi.useRealTimers();
    }
  });

  describe("cloud lane launch Workstream Group propagation", () => {
    const inheritedGroup: SessionWorkGroup = { id: "grp_cloud_perf", name: "Cloud & Repo Perf", icon: "layers" };
    const mintedGroup: SessionWorkGroup = { id: "grp_auto_parent", name: "Parent Chat", icon: "layers" };
    const explicitGroup: SessionWorkGroup = { id: "grp_explicit", name: "Explicit Group" };
    const chatLaunchWith = (createExtra: Record<string, unknown> = {}, extraLaunch: Record<string, unknown> = {}) => ({
      ...laneLaunchArgs,
      launch: {
        ...laneLaunchArgs.launch,
        kind: "chat",
        prompt: "Audit cloud",
        ...extraLaunch,
        chat: {
          create: { provider: "claude", model: "claude-opus-5-6", ...createExtra },
          message: { text: "Audit cloud" },
        },
      },
    });

    it("propagates the caller's Workstream Group on Linux and Mac launches and persists newly minted groups only after start succeeds", async () => {
      // Existing group on parent: propagates to cloud launch without rewriting parent.
      const existing = setup({ level: "full-auto", answer: "yes", plannedWorkGroup: { group: inheritedGroup, createdForParent: false } });
      await existing.actions.lane_launch!({ ...chatLaunchWith(), approval: agent } as never);
      expect(existing.starts[0]!.args.chat?.create?.workGroup).toEqual(inheritedGroup);
      expect(existing.parentWorkGroupsSet).toEqual([]);
      expect(existing.workGroupPlanCalls).toEqual([{ chatSessionId: "chat_1", originUrl: "https://github.com/acme/widgets.git" }]);

      // Auto-minted group on Mac launch: propagates and persists on parent once created.
      const macAuto = setup({ level: "full-auto", answer: "yes", macOffered: true, plannedWorkGroup: { group: mintedGroup, createdForParent: true } });
      await macAuto.actions.lane_launch!({ ...chatLaunchWith({}, { cloud: { os: "mac" } }), approval: agent } as never);
      expect(macAuto.starts[0]!.args.chat?.create?.workGroup).toEqual(mintedGroup);
      expect(macAuto.parentWorkGroupsSet).toEqual([{ chatSessionId: "chat_1", group: mintedGroup }]);

      // Declined approval or failed/raced start never mutates the parent chat.
      const declined = setup({ level: "full-auto", answer: "no", plannedWorkGroup: { group: mintedGroup, createdForParent: true } });
      await expect(declined.actions.lane_launch!({ ...chatLaunchWith(), approval: agent } as never)).rejects.toMatchObject({ code: "cloud_declined" });
      expect(declined.workGroupPlanCalls).toEqual([]);
      expect(declined.parentWorkGroupsSet).toEqual([]);

      const failedStart = setup({ level: "full-auto", answer: "yes", startPhase: "failed", plannedWorkGroup: { group: mintedGroup, createdForParent: true } });
      await failedStart.actions.lane_launch!({ ...chatLaunchWith(), approval: agent } as never);
      expect(failedStart.parentWorkGroupsSet).toEqual([]);

      const racedStart = setup({ level: "full-auto", answer: "yes", startCreated: false, plannedWorkGroup: { group: mintedGroup, createdForParent: true } });
      await racedStart.actions.lane_launch!({ ...chatLaunchWith(), approval: agent } as never);
      expect(racedStart.parentWorkGroupsSet).toEqual([]);
    });

    it("honors --no-parent, explicit workGroup overrides, explicit ungrouping, retries, automations, and lane-only launches", async () => {
      // --no-parent strips the control flag and skips Workstream Group inheritance.
      const noParent = setup({ level: "full-auto", answer: "yes", plannedWorkGroup: { group: inheritedGroup, createdForParent: false } });
      await noParent.actions.lane_launch!({ ...chatLaunchWith({ noParent: true }), approval: agent } as never);
      expect(noParent.starts[0]!.args.chat?.create?.workGroup).toBeUndefined();
      expect(noParent.starts[0]!.args.chat?.create?.noParent).toBeUndefined();
      expect(noParent.workGroupPlanCalls).toEqual([]);

      // Explicit workGroup wins and does not call planWorkGroup.
      const explicit = setup({ level: "full-auto", answer: "yes", plannedWorkGroup: { group: inheritedGroup, createdForParent: true } });
      await explicit.actions.lane_launch!({ ...chatLaunchWith({ workGroup: { id: " grp_explicit ", name: " Explicit Group " } }), approval: agent } as never);
      expect(explicit.starts[0]!.args.chat?.create?.workGroup).toEqual(explicitGroup);
      expect(explicit.workGroupPlanCalls).toEqual([]);
      expect(explicit.parentWorkGroupsSet).toEqual([]);

      // Explicit workGroup: null opts out of inheritance.
      const ungrouped = setup({ level: "full-auto", answer: "yes", plannedWorkGroup: { group: inheritedGroup, createdForParent: false } });
      await ungrouped.actions.lane_launch!({ ...chatLaunchWith({ workGroup: null }), approval: agent } as never);
      expect(ungrouped.starts[0]!.args.chat?.create?.workGroup).toBeUndefined();
      expect(ungrouped.workGroupPlanCalls).toEqual([]);

      // Retries of existing failed launches and automation runs do not re-plan or mutate parent.
      const retry = setup({ level: "full-auto", answer: "yes", launchPhase: "failed", plannedWorkGroup: { group: mintedGroup, createdForParent: true } });
      await retry.actions.lane_launch!({ ...chatLaunchWith(), approval: agent } as never);
      expect(retry.workGroupPlanCalls).toEqual([]);
      expect(retry.parentWorkGroupsSet).toEqual([]);

      const autoRun = setup({ level: "full-auto", automation: true, plannedWorkGroup: { group: mintedGroup, createdForParent: true } });
      await autoRun.actions.lane_launch!({ ...chatLaunchWith(), approval: agent } as never);
      expect(autoRun.starts[0]!.args.chat?.create?.workGroup).toBeUndefined();
      expect(autoRun.workGroupPlanCalls).toEqual([]);

      const laneOnly = setup({ level: "full-auto", answer: "yes", plannedWorkGroup: { group: mintedGroup, createdForParent: true } });
      await laneOnly.actions.lane_launch!({ ...laneLaunchArgs, launch: { ...laneLaunchArgs.launch, kind: "lane" }, approval: agent } as never);
      expect(laneOnly.workGroupPlanCalls).toEqual([]);

      // Malformed non-null workGroup fails loudly instead of silently inheriting the caller's group.
      const malformed = setup({ level: "full-auto", answer: "yes", plannedWorkGroup: { group: inheritedGroup, createdForParent: false } });
      await expect(malformed.actions.lane_launch!({ ...chatLaunchWith({ workGroup: { name: "Missing id" } }), approval: agent } as never))
        .rejects.toThrow(/Invalid workGroup/i);
      expect(malformed.workGroupPlanCalls).toEqual([]);
    });

    it("serializes parallel cloud launches from an ungrouped parent across rebuilt action bundles so both share one minted Workstream Group", async () => {
      let parentGroup: SessionWorkGroup | null = null;
      let parentTitle = "Initial title";
      let firstStartEntered!: () => void;
      const firstStarted = new Promise<void>((resolve) => { firstStartEntered = resolve; });
      let releaseFirstStart!: () => void;
      const firstStartWaiting = new Promise<void>((resolve) => { releaseFirstStart = resolve; });
      const starts: Array<{ launchId: string; workGroup: unknown }> = [];
      const base = setup({ level: "full-auto", answer: "yes" });
      let startCalls = 0;
      const deps: CloudAgentActionDeps = {
        ...base.deps,
        accountScope: () => "acct_parallel_wg",
        laneLaunch: () => ({
          status: async () => null,
          cancel: async () => null,
          start: async (input) => {
            startCalls += 1;
            const currentCall = startCalls;
            starts.push({
              launchId: input.args.launchId,
              workGroup: input.args.chat?.create?.workGroup,
            });
            if (currentCall === 1) {
              // Parent gets retitled while the first start is still in flight.
              parentTitle = "Better AI title";
              firstStartEntered();
              await firstStartWaiting;
            }
            return {
              status: { launch: { launchId: input.args.launchId, phase: "running" } } as never,
              created: true,
            };
          },
        }),
        approvals: {
          ...base.deps.approvals!,
          planWorkGroup: async () => {
            if (parentGroup) return { group: parentGroup, createdForParent: false };
            const id = parentTitle === "Initial title" ? "grp_initial_1" : "grp_better_2";
            return { group: { id, name: parentTitle, icon: "layers" }, createdForParent: true };
          },
          setParentWorkGroup: async (_chatId, group) => {
            if (!parentGroup) parentGroup = group;
          },
        },
      };
      // Each RPC call builds a fresh bundle; serialization must hold across bundles.
      const bundleA = buildCloudAgentActionsBundle(deps);
      const bundleB = buildCloudAgentActionsBundle(deps);
      const first = bundleA.actions.lane_launch!({
        ...chatLaunchWith({}, { launchId: "11111111-1111-4111-8111-111111111111" }),
        approval: agent,
      } as never);
      await firstStarted;
      const second = bundleB.actions.lane_launch!({
        ...chatLaunchWith({}, { launchId: "22222222-2222-4222-8222-222222222222" }),
        approval: agent,
      } as never);
      // Let the second launch finish approval and block on the queue before releasing the first start.
      await new Promise<void>((resolve) => setImmediate(resolve));
      releaseFirstStart();
      await Promise.all([first, second]);

      expect(starts).toHaveLength(2);
      expect(parentGroup).toEqual({ id: "grp_initial_1", name: "Initial title", icon: "layers" });
      expect(starts[0]!.workGroup).toEqual(parentGroup);
      expect(starts[1]!.workGroup).toEqual(parentGroup);
    });
  });

  describe("always-allow options on cloud lane approval cards", () => {
    beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"], now: new Date("2031-04-01T12:00:00Z") }));
    afterEach(() => void vi.useRealTimers());

    it("offers one-time start plus 3 always-allow choices, on a Mac's card saves chat rule on person click, and skips the card on the next start", async () => {
      const { actions, cards, cardRequests, getRules } = setup({ level: "ask", answer: "always_agent", macOffered: true });

      await actions.lane_launch!({ ...macLaunchArgs, approval: agent } as never);
      expect(cards).toHaveLength(1);
      const meta = cardRequests[0]!.providerMetadata?.[CLOUD_LANE_APPROVAL_METADATA_KEY] as CloudLaneApprovalCardMetadata;
      expect(meta.os).toBe("mac");
      expect(meta.confirmLabel).toBe("Start the Mac");
      expect(meta.alwaysAllowOptions.map((o) => o.value)).toEqual(["always_agent", "always_project", "always_all"]);
      // Backwards-compatible options stay on questions[0] with one-time yes recommended.
      expect(cardRequests[0]!.questions?.[0]?.options?.[0]).toMatchObject({ value: "yes", recommended: true });
      expect(getRules()).toEqual([
        expect.objectContaining({ id: "chat:mac:chat_1", scope: "chat", os: "mac", target: "chat_1" }),
      ]);

      // Next start in the same chat goes through with NO card.
      await actions.lane_launch!({
        ...macLaunchArgs,
        launch: { ...macLaunchArgs.launch, launchId: "2b7c2f4e-9a51-4d0e-8c1a-3f6b2d9e7a10" },
        approval: agent,
      } as never);
      expect(cards).toHaveLength(1);

      // A child or other chat does NOT inherit chat_1's "this chat" grant.
      await expect(actions.lane_launch!({
        ...macLaunchArgs,
        launch: { ...macLaunchArgs.launch, launchId: "3b7c2f4e-9a51-4d0e-8c1a-3f6b2d9e7a10" },
        approval: { by: "agent", chatSessionId: "child_chat_2" },
      } as never)).resolves.toBeTruthy();
      expect(cards).toHaveLength(2);
    });

    it("for a scout, always_agent saves canonical botId so the scout skips the card on another chat/machine", async () => {
      const { actions, cards, getRules } = setup({
        level: "ask",
        answer: "always_agent",
        macOffered: true,
        callerIdentity: () => ({ kind: "scout", id: "bot_aaaaaaaaaaaaaaaaaaaaaaaaaa", label: "Ops Scout" }),
      });

      await actions.lane_launch!({ ...macLaunchArgs, approval: { by: "agent", chatSessionId: "scout_chat_mac1" } } as never);
      expect(cards).toHaveLength(1);
      expect(getRules()).toEqual([
        expect.objectContaining({ id: "scout:mac:bot_aaaaaaaaaaaaaaaaaaaaaaaaaa", scope: "scout", os: "mac", label: "Ops Scout" }),
      ]);

      // Same scout on another machine (different chatSessionId, same canonical botId) skips the card.
      await actions.lane_launch!({
        ...macLaunchArgs,
        launch: { ...macLaunchArgs.launch, launchId: "4b7c2f4e-9a51-4d0e-8c1a-3f6b2d9e7a10" },
        approval: { by: "agent", chatSessionId: "scout_chat_mac2" },
      } as never);
      expect(cards).toHaveLength(1);
    });

    it("always_project matches by normalized repository across different remote URL spellings and excludes other repos", async () => {
      const { actions, cards, deps } = setup({
        level: "ask",
        answer: "no",
        alwaysAllow: [{ id: "project:linux:github.com/acme/widgets", scope: "project", os: "linux", target: "github.com/acme/widgets", label: "acme/widgets", createdAt: 1 }],
      });

      // Different chat, SSH remote spelling of the same repo -> goes through with no card.
      await actions.lane_launch!({
        ...laneLaunchArgs,
        originUrl: "git@github.com:Acme/Widgets.git",
        approval: { by: "agent", chatSessionId: "chat_other" },
      } as never);
      expect(cards).toHaveLength(0);

      // Different repo -> asks on a card (and declines because answer is "no").
      await expect(actions.lane_launch!({
        ...laneLaunchArgs,
        originUrl: "https://github.com/acme/other-repo.git",
        launch: { ...laneLaunchArgs.launch, launchId: "5b7c2f4e-9a51-4d0e-8c1a-3f6b2d9e7a10" },
        approval: { by: "agent", chatSessionId: "chat_other" },
      } as never)).rejects.toMatchObject({ code: "cloud_declined" });
      expect(cards).toHaveLength(1);

      // The repository was renamed after the yes: it counts only once this computer proved the old address.
      const renamed = {
        ...laneLaunchArgs,
        originUrl: "https://github.com/acme/gadgets.git",
        launch: { ...laneLaunchArgs.launch, launchId: "5b7c2f4e-9a51-4d0e-8c1a-3f6b2d9e7a11" },
        approval: { by: "agent", chatSessionId: "chat_third" },
      } as never;
      deps.repositoryAddresses = (address) => [address];
      await expect(actions.lane_launch!(renamed)).rejects.toMatchObject({ code: "cloud_declined" });
      expect(cards).toHaveLength(2);
      deps.repositoryAddresses = (address) => [address, "github.com/acme/widgets"];
      await actions.lane_launch!(renamed);
      expect(cards).toHaveLength(2);
    });

    it("Linux always_all never silently allows Mac starts, outside DAEX MCP apps, or deletes/resizes/bare computers", async () => {
      const { actions, cards } = setup({ level: "ask", answer: "no", macOffered: true, alwaysAllow: [allLinux] });

      // Linux lane in normal chat -> goes through.
      await actions.lane_launch!({ ...laneLaunchArgs, approval: agent } as never);
      expect(cards).toHaveLength(0);

      // Mac lane -> STILL asks on a card!
      await expect(actions.lane_launch!({ ...macLaunchArgs, approval: agent } as never)).rejects.toMatchObject({ code: "cloud_declined" });
      expect(cards).toHaveLength(1);

      // Outside DAEX MCP app -> NOT covered by "all agents in DAEX": declined with no card here.
      await expect(actions.lane_launch!({
        ...laneLaunchArgs,
        launch: { ...laneLaunchArgs.launch, launchId: "6b7c2f4e-9a51-4d0e-8c1a-3f6b2d9e7a10" },
        approval: { by: "agent", chatSessionId: null, viaAdeMcp: true },
      } as never)).rejects.toMatchObject({ code: "cloud_declined" });
      expect(cards).toHaveLength(1);

      // Resize -> STILL asks on a card.
      await expect(actions.resize!({ machine: "lane box", shape: "4x8", approval: agent } as never)).rejects.toMatchObject({ code: "cloud_declined" });
      expect(cards).toHaveLength(2);
    });

    it("an always-allowed start asks on a card, with the reason, while ADE can't read the credits", async () => {
      const { actions, cards, cardRequests } = setup({ level: "ask", answer: "yes", spendUnreadable: true, alwaysAllow: [allLinux] });
      await actions.lane_launch!({ ...mediumLaunchArgs, approval: agent } as never);
      expect(cards).toHaveLength(1);
      const meta = cardRequests[0]!.providerMetadata?.[CLOUD_LANE_APPROVAL_METADATA_KEY] as CloudLaneApprovalCardMetadata;
      expect(meta.limitNotice).toContain("couldn't verify");
      expect(meta.alwaysAllowOptions).toEqual([]);
    });

    it("refuses saving an always-allow rule without byPerson: true, and refuses non-person callers widening alwaysAllow via set_limits", async () => {
      const spoofed = setup({ level: "ask", answer: "always_all", byPerson: false });
      await expect(spoofed.actions.lane_launch!({ ...laneLaunchArgs, approval: agent } as never)).rejects.toMatchObject({ code: "cloud_declined" });
      expect(spoofed.getRules()).toEqual([]);

      for (const caller of [agent, { by: "agent", chatSessionId: null, automation: true }, { by: "agent", chatSessionId: null, viaAdeMcp: true }, shell] as CloudApproval[]) {
        const env = setup({ level: "full-auto" });
        await expect(env.actions.set_limits!({ alwaysAllow: [allLinux], approval: caller } as never)).rejects.toMatchObject({ code: "cloud_declined" });
        expect(env.getRules()).toEqual([]);
      }

      // Tightening (removing an existing rule) is allowed, and person callers can save.
      const tighten = setup({ level: "full-auto", alwaysAllow: [allMac] });
      await expect(tighten.actions.set_limits!({ alwaysAllow: [{ ...allMac, createdAt: allMac.createdAt + 1 }], approval: agent } as never)).rejects.toMatchObject({ code: "cloud_declined" });
      await expect(tighten.actions.set_limits!({ alwaysAllow: [], approval: agent } as never)).resolves.toMatchObject({ alwaysAllow: [] });
    });

    it("DAEX Cloud iPhone asks in a normal chat with its own iphone kind (separate from Linux and Mac)", async () => {
      // Having both Linux and Mac always-allow rules does NOT bypass the Cloud iPhone card.
      const { approvePhoneStart, cards, cardRequests, getRules } = setup({
        level: "ask",
        answer: "always_project",
        alwaysAllow: [allLinux, allMac],
      });

      await approvePhoneStart({
        approval: agent,
        device: "iphone",
        projectOrigin: "https://github.com/acme/widgets.git",
      });

      expect(cards).toEqual(["Start the DAEX Cloud iPhone"]);
      const meta = cardRequests[0]!.providerMetadata?.[CLOUD_LANE_APPROVAL_METADATA_KEY] as CloudLaneApprovalCardMetadata;
      expect(meta.os).toBe("iphone");
      expect(meta.confirmLabel).toBe("Start the iPhone");
      expect(meta.specsLine).toContain("5 credits a minute");
      expect(meta.alwaysAllowNote).toContain("5 credits/min");
      expect(getRules()).toContainEqual(
        expect.objectContaining({ id: "project:iphone:github.com/acme/widgets", scope: "project", os: "iphone" }),
      );

      // Second start in the same repo goes through with NO card.
      await approvePhoneStart({
        approval: { by: "agent", chatSessionId: "chat_2" },
        device: "iphone",
        projectOrigin: "git@github.com:acme/widgets.git",
      });
      expect(cards).toHaveLength(1);

      // Full-auto chat / scout still asks for Cloud iPhone unless an iphone rule matches; an automation starts it with no card.
      const fullAutoPhone = setup({ level: "full-auto", answer: "yes" });
      await fullAutoPhone.approvePhoneStart({ approval: agent, device: "iphone" });
      expect(fullAutoPhone.cards).toEqual(["Start the DAEX Cloud iPhone"]);

      const autoPhone = setup({ automation: true });
      await autoPhone.approvePhoneStart({ approval: { by: "agent", chatSessionId: null, automation: true }, device: "iphone" });
      expect(autoPhone.cards).toEqual([]);
    });

    it("refuses an already assigned lane before approval or a second launch", async () => {
      const { actions, starts, cards } = setup({ boxState: "asleep" });
      await expect(actions.lane_start!({ lane: "Fix login", approval: agent } as never)).rejects.toMatchObject({ adeExpected: "user" });
      expect(starts).toHaveLength(0);
      expect(cards).toHaveLength(0);
    });

    it("cloud.wake checks approval, always-allow rules, Mac rules, and skips cards when already running", async () => {
      // Normal chat waking a sleeping Linux box asks on a card, saves always-allow, and skips the next wake.
      const normal = setup({ level: "ask", answer: "always_all", boxState: "asleep" });
      await normal.actions.wake!({ machine: "lane box", approval: agent } as never);
      expect(normal.cards).toEqual(["Can agents use DAEX Cloud?"]);
      expect(normal.ran).toEqual(["always_allow", "wake"]);
      await normal.actions.wake!({ machine: "lane box", approval: { by: "agent", chatSessionId: "chat_2" } } as never);
      expect(normal.cards).toHaveLength(1);
      expect(normal.ran).toEqual(["always_allow", "wake", "wake"]);

      // Sleeping Mac box asks with Mac confirm label & Pricing v3 rate even in a full-auto chat.
      const macWake = setup({ level: "full-auto", macOffered: true, boxState: "asleep", boxOs: "mac", answer: "yes" });
      await macWake.actions.wake!({ machine: "lane box", approval: agent } as never);
      expect(macWake.cards).toEqual(['Wake "lane box" (DAEX Cloud Mac)']);
      const macMeta = macWake.cardRequests[0]!.providerMetadata?.[CLOUD_LANE_APPROVAL_METADATA_KEY] as CloudLaneApprovalCardMetadata;
      expect(macMeta.os).toBe("mac");
      expect(macMeta.confirmLabel).toBe("Wake the Mac");
      expect(macMeta.specsLine).toContain("5 credits a minute");

      // Already running box skips the approval card, but plan mode still declines.
      const running = setup({ level: "ask", boxState: "running" });
      await running.actions.wake!({ machine: "lane box", approval: agent } as never);
      expect(running.cards).toEqual([]);
      expect(running.ran).toEqual(["wake"]);

      const runningPlan = setup({ level: "plan", boxState: "running" });
      await expect(runningPlan.actions.wake!({ machine: "lane box", approval: agent } as never)).rejects.toMatchObject({ code: "cloud_declined" });
      expect(runningPlan.ran).toEqual([]);

      // Person wakes with no card.
      const personWake = setup({ boxState: "asleep", boxOs: "mac" });
      await personWake.actions.wake!({ machine: "lane box", approval: person } as never);
      expect(personWake.cards).toEqual([]);
      expect(personWake.ran).toEqual(["wake"]);
    });

    it("saving a rule refuses fallback overwrites, retries once on limits_changed, and warns at the 100-rule cap", async () => {
      // 1) Refuses saving over a fallback read so the account's rules are never wiped.
      const fallbackEnv = setup({ level: "ask", answer: "always_all" });
      const built = vi.fn();
      fallbackEnv.deps.alwaysAllow.update = async (build) => {
        built(build({ alwaysAllow: [], fallback: true }));
        return { alwaysAllow: [] };
      };
      await fallbackEnv.actions.lane_launch!({ ...laneLaunchArgs, approval: agent } as never);
      expect(built).not.toHaveBeenCalled();
      expect(fallbackEnv.notices.some((n) => n.includes("couldn't save"))).toBe(true);

      // 2) Retries on limits_changed against the newer list without resurrecting removed rules.
      let serverRules: CloudAgentAlwaysAllowRule[] = [
        { id: "chat:linux:old-chat", scope: "chat", os: "linux", target: "old-chat", label: "Old", createdAt: 1 },
      ];
      let attempts = 0;
      const atomicEnv = setup({ level: "ask", answer: "always_all", alwaysAllow: serverRules });
      atomicEnv.deps.alwaysAllow.update = async (build) => {
        attempts += 1;
        const next = build({ alwaysAllow: serverRules });
        if (attempts === 1) {
          // Another device removed the rule before the retry.
          serverRules = [];
          throw Object.assign(new Error("changed"), { code: "limits_changed" });
        }
        serverRules = next?.alwaysAllow ?? serverRules;
        return { alwaysAllow: serverRules };
      };
      await atomicEnv.actions.lane_launch!({ ...laneLaunchArgs, approval: agent } as never);
      expect(attempts).toBe(2);
      expect(serverRules.map((r) => r.id)).toEqual(["all:linux"]);

      // 3) At the 100-rule cap, the yes for every agent takes the place of the Linux rules it covers.
      const fullRules: CloudAgentAlwaysAllowRule[] = Array.from({ length: 100 }, (_, i) => ({
        id: `chat:linux:chat-${i}`, scope: "chat", os: "linux", target: `chat-${i}`, label: `Chat ${i}`, createdAt: i + 1,
      }));
      const fullEnv = setup({ level: "ask", answer: "always_all", alwaysAllow: fullRules });
      await fullEnv.actions.lane_launch!({ ...laneLaunchArgs, approval: agent } as never);
      expect(fullEnv.ran).toEqual(["always_allow", "lane_launch"]);
      expect(fullEnv.getRules().map((rule) => rule.id)).toEqual(["all:linux"]);
      // Mac rules make no room for it: the yes counts for this start only, and no rule goes.
      const macRules = fullRules.map((rule) => ({ ...rule, id: `chat:mac:${rule.target}`, os: "mac" as const }));
      const macEnv = setup({ level: "ask", answer: "always_all", alwaysAllow: macRules });
      await macEnv.actions.lane_launch!({ ...laneLaunchArgs, approval: agent } as never);
      expect([macEnv.ran, macEnv.getRules(), macEnv.notices.length]).toEqual([["lane_launch"], macRules, 1]);
    });

    it("cloud.wake matches project always-allow against the lane's own repo, never the calling brain's repo", async () => {
      // Calling brain is in github.com/acme/other-repo, while the lane box belongs to github.com/acme/widgets.
      const otherRepoRule: CloudAgentAlwaysAllowRule = { id: "project:linux:github.com/acme/other-repo", scope: "project", os: "linux", target: "github.com/acme/other-repo", label: "acme/other-repo", createdAt: 1 };
      const env = setup({ level: "ask", answer: "yes", boxState: "asleep", alwaysAllow: [otherRepoRule] }); env.deps.projectOriginUrl = () => "https://github.com/acme/other-repo.git";
      await env.actions.wake!({ machine: "lane box", approval: agent } as never);
      // Must NOT match the calling brain's repo rule — must ask.
      expect(env.cards).toEqual(["Can agents use DAEX Cloud?"]);
    });
  });

  describe("the account's one question about its Linux computers", () => {
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    const from = (chatSessionId: string, laneName = "Fix login") => ({ ...laneLaunchArgs, launch: { ...laneLaunchArgs.launch, laneName }, approval: { by: "agent", chatSessionId } }) as never;
    /** Starts a lane as `chat`'s agent and lets its short wait on the card pass. */
    const startAndWait = async (env: ReturnType<typeof setup>, chat: string, laneName?: string): Promise<string> => {
      const start = env.actions.lane_launch!(from(chat, laneName)).then(() => "started", (error: Error) => error.message);
      await vi.advanceTimersByTimeAsync(25_000);
      return await start;
    };

    it("an open question holds nobody: the start ends without a computer, and one yes answers every chat", async () => {
      const env = setup({ level: "ask", answerLater: true });
      expect(await startAndWait(env, "chat_1")).toContain("Nothing started yet");
      expect(await startAndWait(env, "chat_2")).toContain("Nothing started yet");
      // Asked again in the same chat: the same open card, answered at once.
      expect(await env.actions.lane_launch!(from("chat_1")).then(() => "", (error: Error) => error.message)).toContain("the question is open");
      expect(env.open.map((card) => card.chatSessionId)).toEqual(["chat_1", "chat_2"]);

      env.open[0]!.answer("always_all", true, "medium");
      await vi.advanceTimersByTimeAsync(0);
      expect(env.getRules().map((rule) => rule.id)).toEqual(["all:linux"]);
      expect(env.told.map((line) => line.split(":")[0]).sort()).toEqual(["chat_1", "chat_2"]);
      // The late yes starts nothing by itself: the agent runs its command again, with no card, at the size the person picked for it.
      expect(env.ran).toEqual(["always_allow"]);
      await env.actions.lane_launch!(from("chat_1"));
      expect(env.starts[0]!.args.cloud).toMatchObject({ sizeId: "medium", sizeChoice: "picked" });
      expect(env.ran).toEqual(["always_allow", "lane_launch"]);
      expect(env.cards).toHaveLength(2);
    });

    it("a no takes the Linux rules out for older apps, refuses every agent with no card, and only the person's own words let one ask again", async () => {
      const chatRule: CloudAgentAlwaysAllowRule = { id: "chat:linux:chat_9", scope: "chat", os: "linux", target: "chat_9", label: null, createdAt: 1 };
      const env = setup({ level: "ask", answer: "never", alwaysAllow: [chatRule, allMac] });
      await expect(env.actions.lane_launch!(from("chat_1"))).rejects.toMatchObject({ code: "cloud_declined", saidNo: true });
      expect(env.getRules().map((rule) => rule.id)).toEqual(["all:mac"]);
      expect(env.getRefusedAt()).toBe(Date.now());
      for (const approval of [{ by: "agent", chatSessionId: "chat_9" }, { by: "agent", chatSessionId: null, viaAdeMcp: true }]) {
        await expect(env.actions.lane_launch!({ ...laneLaunchArgs, approval } as never)).rejects.toMatchObject({ code: "cloud_declined" });
      }
      // An agent can't take the no away, nor make it older than a rule.
      for (const linuxRefusedAt of [null, 1]) await expect(env.actions.set_limits!({ alwaysAllow: [allMac], linuxRefusedAt, approval: agent } as never)).rejects.toMatchObject({ code: "cloud_declined" });
      // Nor does Settings, when it still shows the list from before the no.
      await expect(env.actions.set_limits!({ alwaysAllow: [chatRule], linuxRefusedAt: null, base: { alwaysAllow: [chatRule, allMac], linuxRefusedAt: null }, approval: person } as never)).rejects.toMatchObject({ code: "limits_changed" });
      expect([env.cards.length, env.ran]).toEqual([1, ["always_allow"]]);
      await vi.advanceTimersByTimeAsync(1_000);
      env.cloudUseHost.onPersonMessage("chat_1", "OK, use the cloud for this one");
      await vi.advanceTimersByTimeAsync(0);
      await expect(env.actions.lane_launch!(from("chat_1"))).rejects.toMatchObject({ code: "cloud_declined" });
      expect(env.cards).toHaveLength(2);
    });

    it("only this time covers one start; a closed card or an answer nobody clicked saves nothing", async () => {
      const env = setup({ level: "ask", answerLater: true });
      // Two starts at once: one click is one computer, and the other start gets its own card.
      const both = Promise.allSettled([env.actions.lane_launch!(from("chat_1")), env.actions.lane_launch!(from("chat_1"))]);
      await vi.advanceTimersByTimeAsync(1);
      env.open[0]!.answer("yes");
      await vi.advanceTimersByTimeAsync(25_000);
      expect((await both).map((start) => start.status).sort()).toEqual(["fulfilled", "rejected"]);
      env.open[1]!.answer("yes"); await vi.advanceTimersByTimeAsync(0);
      // That late yes is for its own start: another lane asks, and leaves it there.
      expect(await startAndWait(env, "chat_1", "Other work")).toContain("Nothing started yet");
      await env.actions.lane_launch!(from("chat_1"));
      expect(env.ran).toEqual(["lane_launch", "lane_launch"]);
      env.open[2]!.answer("always_all", false);
      await startAndWait(env, "chat_2");
      env.open[3]!.answer(null); await vi.advanceTimersByTimeAsync(0);
      expect(await startAndWait(env, "chat_2")).toContain("without an answer");
      // A yes to this account's card is no yes for the account signed in since.
      await startAndWait(env, "chat_3");
      env.deps.accountScope = () => "another account"; env.open[4]!.answer("always_all"); await vi.advanceTimersByTimeAsync(0);
      expect([env.getRules(), env.getRefusedAt(), env.ran, env.cards.length]).toEqual([[], null, ["lane_launch", "lane_launch"], 5]);
      // A no after a late yes ends that yes: words about the cloud bring a new card, not a computer.
      await startAndWait(env, "chat_4");
      env.open[5]!.answer("yes"); await vi.advanceTimersByTimeAsync(1);
      await env.actions.set_limits!({ alwaysAllow: [], linuxRefusedAt: Date.now(), approval: person } as never); await vi.advanceTimersByTimeAsync(1);
      env.cloudUseHost.onPersonMessage("chat_4", "Is the cloud any good?"); expect(await startAndWait(env, "chat_4")).toContain("Nothing started yet");
    });

    it("a card a restart left open gives way to a newer answer, and else saves its own", async () => {
      const env = setup({ level: "ask", answerLater: true });
      await startAndWait(env, "chat_1");
      const request = { ...env.cardRequests[0]!, blocking: false } as never;
      const click = () => env.cloudUseHost.answerAfterRestart("chat_1", request, { decision: ["always_all"] }, true);
      // The person said no in Settings: a yes on the old card changes nothing, and the card closes by itself.
      await env.actions.set_limits!({ alwaysAllow: [], linuxRefusedAt: Date.now(), approval: person } as never);
      expect([await click(), env.getRules(), env.getRefusedAt()]).toEqual(["elsewhere", [], Date.now()]); env.told.length = 0;
      env.cloudUseHost.onRestoredCard("chat_1", request, () => true); await vi.advanceTimersByTimeAsync(1);
      expect(env.told).toEqual([expect.stringMatching(/^chat_1: The person said agents use only/)]);
      // Settings back at "Ask me each time": the question still stands, so the click counts.
      await env.actions.set_limits!({ alwaysAllow: [], linuxRefusedAt: null, approval: person } as never);
      expect(await click()).toBeUndefined();
      expect(env.getRules().map((rule) => rule.id)).toEqual(["all:linux"]);
    });
  });

  describe("terminal CLI and DAEX MCP cloud launches + native external approvals", () => {
    const cliCaller: CloudApproval = { by: "agent", chatSessionId: null, viaCli: true };
    const mcp: CloudApproval = { by: "agent", chatSessionId: null, viaAdeMcp: true };

    it("unverified chatless agent without viaCli or viaAdeMcp stays fail-closed refused", async () => {
      const env = setup({ withExternalApprovals: true });
      await expect(env.actions.lane_launch!({ ...laneLaunchArgs, launch: { ...laneLaunchArgs.launch, launchId: "0e7b5289-14c5-4e70-8d15-294dbc545c1e", cloud: { sizeId: "xlarge" } }, approval: shell } as never)).rejects.toThrow(/no chat/i);
      expect(env.ran).toEqual([]);
    });

    it("a terminal start runs with no card under an always-allow rule, and is refused without one when no native approver is there", async () => {
      const allowed = setup({ alwaysAllow: [allLinux] });
      await allowed.actions.lane_launch!({ ...mediumLaunchArgs, approval: cliCaller } as never);
      expect(allowed.ran).toEqual(["lane_launch"]);

      const refused = setup();
      await expect(refused.actions.lane_launch!({ ...mediumLaunchArgs, approval: cliCaller } as never)).rejects.toMatchObject({ code: "cloud_declined" });
      expect(refused.ran).toEqual([]);
    });

    it("terminal CLI start waits on a native external approval card for the person's yes", async () => {
      const env = setup({ withExternalApprovals: true });
      const pendingLaunch = env.actions.lane_launch!({ ...laneLaunchArgs, launch: { ...laneLaunchArgs.launch, launchId: "4e7b5289-14c5-4e70-8d15-294dbc545c1e", cloud: { sizeId: "xlarge" } }, approval: cliCaller } as never);

      await vi.waitFor(() => {
        expect(env.externalApprovals!.listPending()).toHaveLength(1);
      });
      const pending = await env.actions.pending_approvals!({ approval: person } as never) as { approvals: Array<{ id: string; caller: string; launchId?: string | null }> };
      expect(pending.approvals).toHaveLength(1);
      expect(pending.approvals[0]!.caller).toBe("cli");
      expect(pending.approvals[0]!.launchId).toBe("4e7b5289-14c5-4e70-8d15-294dbc545c1e");
      expect(env.externalPushes).toEqual([pending.approvals[0]!.id]);

      const answer = await env.actions.respond_approval!({
        id: pending.approvals[0]!.id,
        decision: "accept",
        choice: "yes",
        approval: person,
      } as never) as { resolved: boolean };
      expect(answer.resolved).toBe(true);
      await pendingLaunch;
      expect(env.ran).toEqual(["lane_launch"]);
      expect(env.externalApprovals!.listPending()).toHaveLength(0);
    });

    it("no always-allow rule starts a Mac from a terminal or a DAEX MCP app, and the native card for MCP offers none", async () => {
      for (const approval of [cliCaller, mcp]) {
        const env = setup({ macOffered: true, alwaysAllow: [allMac] });
        await expect(env.actions.lane_launch!({ ...macLaunchArgs, approval } as never)).rejects.toMatchObject({ code: "cloud_declined" });
        expect(env.ran).toEqual([]);
      }

      const askMcp = setup({ macOffered: true, withExternalApprovals: true });
      const pendingMcp = askMcp.actions.lane_launch!({ ...macLaunchArgs, launch: { ...macLaunchArgs.launch, launchId: "6e7b5289-14c5-4e70-8d15-294dbc545c1e" }, approval: mcp } as never);
      await vi.waitFor(() => {
        expect(askMcp.externalApprovals!.listPending()).toHaveLength(1);
      });
      const card = askMcp.externalApprovals!.listPending()[0]!;
      expect(card.caller).toBe("mcp");
      // DAEX MCP never matches always-allow rules, so the card must not offer them.
      expect(card.laneCard?.alwaysAllowOptions).toEqual([]);
      await askMcp.actions.respond_approval!({ id: card.id, decision: "decline", approval: person } as never);
      await expect(pendingMcp).rejects.toMatchObject({ code: "cloud_declined" });
      expect(askMcp.ran).toEqual([]);
    });

    it("non-person callers cannot call respond_approval to self-approve native cards", async () => {
      const env = setup({ withExternalApprovals: true });
      const pendingLaunch = env.actions.lane_launch!({ ...laneLaunchArgs, launch: { ...laneLaunchArgs.launch, launchId: "7e7b5289-14c5-4e70-8d15-294dbc545c1e", cloud: { sizeId: "medium" } }, approval: cliCaller } as never);
      await vi.waitFor(() => {
        expect(env.externalApprovals!.listPending()).toHaveLength(1);
      });
      const card = env.externalApprovals!.listPending()[0]!;
      await expect(env.actions.respond_approval!({ id: card.id, decision: "accept", approval: mcp } as never)).rejects.toThrow();
      await env.actions.respond_approval!({ id: card.id, decision: "decline", approval: person } as never);
      await expect(pendingLaunch).rejects.toMatchObject({ code: "cloud_declined" });
    });
  });

  describe("borrowed DAEX Cloud runners (runner_ensure / runner_stop)", () => {
    function setupRunner(options: Parameters<typeof setup>[0] & {
      runners?: Array<{
        instanceId: string;
        machineKey: string | null;
        os?: "linux" | "mac";
        state: "running" | "stopped" | "starting" | "error";
        shapeId?: string;
        type?: "box" | "vm";
        cpu?: number;
        memoryGb?: number;
        runnerChatId: string;
      }>;
      savedDefaultTier?: "small" | "medium" | "large" | "xlarge";
      macAdCreditMilliPerMinute?: number;
      pricing?: Record<string, unknown>;
      chatEnded?: (chatSessionId: string) => boolean;
      devicePicks?: CloudAgentActionDeps["devicePicks"];
      apiOverrides?: {
        startLaunch?: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
        launchStatus?: (launchId: string) => Promise<Record<string, unknown>>;
        cancelLaunch?: (launchId: string) => Promise<{ keptComputerId?: string | null }>;
      };
    } = {}) {
      const env = setup(options);
      const launchPayloads: Array<Record<string, unknown>> = [];
      const cancelledLaunches: string[] = [];
      const machinesList: Array<Record<string, unknown>> = (options.runners ?? []).map((runner) => ({
        instanceId: runner.instanceId,
        name: runner.os === "mac" ? CLOUD_MAC_NAME : "DAEX Cloud",
        machineKey: runner.machineKey,
        os: runner.os ?? "linux",
        type: runner.type ?? "box",
        shapeId: runner.shapeId ?? "2x4",
        cpu: runner.cpu ?? 2,
        memoryGb: runner.memoryGb ?? 4,
        hoursRate: runner.shapeId === "2x4" || !runner.shapeId ? 0 : 1,
        state: runner.state,
        status: runner.state,
        runnerChatId: runner.runnerChatId,
      }));
      const macOffer = options.macAdCreditMilliPerMinute != null
        ? { ...MAC_OFFER, adCreditMilliPerMinute: options.macAdCreditMilliPerMinute }
        : MAC_OFFER;
      const accountState = {
        hours: { state: "none" },
        catalog: options.macOffered
          ? { ...cloudCatalog({ pro: false, max: false }), mac: macOffer }
          : cloudCatalog({ pro: false, max: false }),
        ...(options.pricing ? { pricing: options.pricing } : {}),
      };
      const runnerDeps: CloudAgentActionDeps = {
        ...env.deps,
        ...(options.savedDefaultTier ? { savedDefaultTier: () => options.savedDefaultTier } : {}),
        ...(options.chatEnded ? { chatEnded: options.chatEnded } : {}),
        ...(options.devicePicks ? { devicePicks: options.devicePicks } : {}),
        machines: {
          ...env.deps.machines,
          list: async () => ({ state: "ok", runningCount: machinesList.filter((m) => m.state === "running").length, machines: machinesList, account: accountState }) as never,
          account: async () => accountState as unknown as CloudAccountState,
          run: async (action: { action: string; instanceId?: string; machineKey?: string | null }) => {
            env.ran.push(`${action.action}:${action.instanceId ?? ""}:${action.machineKey ?? ""}`);
            if (action.action === "wake") {
              const target = machinesList.find((m) => m.instanceId === action.instanceId);
              if (target) {
                target.state = "running";
                target.status = "running";
                target.machineKey = target.machineKey ?? "mk_woken";
              }
            }
            return { ok: true, message: "ok" } as never;
          },
        },
        lanes: {
          ...env.deps.lanes!,
          api: () => ({
            startLaunch: async (payload: Record<string, unknown>) => {
              launchPayloads.push(payload);
              if (options.apiOverrides?.startLaunch) return await options.apiOverrides.startLaunch(payload);
              machinesList.push({
                instanceId: "inst_runner_new",
                name: String(payload.name ?? "DAEX Cloud"),
                machineKey: "mk_runner_new",
                os: payload.os ?? "linux",
                type: payload.sizeId === "large" || payload.sizeId === "xlarge" ? "vm" : "box",
                shapeId: payload.sizeId === "medium" ? "4x8" : "2x4",
                cpu: payload.sizeId === "medium" ? 4 : 2,
                memoryGb: payload.sizeId === "medium" ? 8 : 4,
                hoursRate: payload.sizeId === "medium" ? 1 : 0,
                state: "running",
                status: "running",
                runnerChatId: payload.chatSessionId,
              });
              return { launchId: payload.launchId, state: "done", instanceId: "inst_runner_new" };
            },
            launchStatus: async (launchId: string) => (
              options.apiOverrides?.launchStatus
                ? await options.apiOverrides.launchStatus(launchId)
                : { launchId, state: "done", instanceId: "inst_runner_new" }
            ),
            cancelLaunch: async (launchId: string) => {
              cancelledLaunches.push(launchId);
              return options.apiOverrides?.cancelLaunch ? await options.apiOverrides.cancelLaunch(launchId) : {};
            },
          }) as never,
        },
      };
      const bundle = buildCloudAgentActionsBundle(runnerDeps);
      return { ...env, actions: bundle.actions, launchPayloads, cancelledLaunches };
    }

    it("requires approval to start a new paid runner and blocks start when declined", async () => {
      const declined = setupRunner({ level: "ask", answer: "no" });
      await expect(declined.actions.runner_ensure({ os: "linux", size: "medium", approval: agent })).rejects.toMatchObject({ code: "cloud_declined" });
      expect(declined.cards).toHaveLength(1);
      expect(declined.launchPayloads).toEqual([]);

      const approved = setupRunner({ level: "ask", answer: "yes" });
      const res = await approved.actions.runner_ensure({ os: "linux", approval: agent }) as { instanceId: string; machineKey: string; created: boolean };
      expect(approved.cards).toHaveLength(1);
      expect(res).toEqual(expect.objectContaining({ instanceId: "inst_runner_new", machineKey: "mk_runner_new", created: true }));
      // Default Linux size follows saved default, else Small (never silently Medium).
      expect(approved.launchPayloads[0]).toEqual(expect.objectContaining({
        kind: "runner",
        sizeId: "small",
        madeBy: expect.objectContaining({ kind: "agent", chatSessionId: "chat_1" }),
      }));
    });

    it("blocks runner_ensure and runner_stop in plan mode, and gates permanent runner delete on approval", async () => {
      const planEnv = setupRunner({
        level: "plan",
        runners: [{ instanceId: "r_1", machineKey: "mk_r1", state: "running", runnerChatId: "chat_1" }],
      });
      await expect(planEnv.actions.runner_ensure({ os: "linux", approval: agent })).rejects.toMatchObject({ code: "cloud_declined" });
      await expect(planEnv.actions.runner_stop({ delete: false, approval: agent })).rejects.toMatchObject({ code: "cloud_declined" });
      expect(planEnv.ran).toEqual([]);

      const delDeclined = setupRunner({
        level: "ask",
        answer: "no",
        runners: [{ instanceId: "r_1", machineKey: "mk_r1", state: "running", runnerChatId: "chat_1" }],
      });
      await expect(delDeclined.actions.runner_stop({ delete: true, approval: agent })).rejects.toMatchObject({ code: "cloud_declined" });
      expect(delDeclined.cards).toHaveLength(1);
      expect(delDeclined.ran).toEqual([]);

      const delApproved = setupRunner({
        level: "ask",
        answer: "yes",
        runners: [{ instanceId: "r_1", machineKey: "mk_r1", state: "running", runnerChatId: "chat_1" }],
      });
      const deleted = await delApproved.actions.runner_stop({ delete: true, approval: agent }) as { deleted: boolean; stopped: string[] };
      expect(deleted.deleted).toBe(true);
      expect(deleted.stopped).toEqual(["r_1"]);
      expect(delApproved.ran).toEqual(["delete:r_1:mk_r1"]);
    });

    it("refuses a runner of its own OS on DAEX Cloud and lends the other OS at full price", async () => {
      const setupWithAds = (options: Parameters<typeof setupRunner>[0] = {}) => setupRunner({
        level: "ask",
        answer: "yes",
        macOffered: true,
        macAdCreditMilliPerMinute: 400,
        pricing: {
          creditScale: 10,
          ads: { available: true, on: true, startsOn: true, noticeSeen: true, discountPct: 20, windowMinutes: 30 },
          computers: [],
          phone: null,
        },
        ...options,
      });
      const priceLine = (env: ReturnType<typeof setupRunner>) =>
        (env.cardRequests[0]?.providerMetadata?.[CLOUD_LANE_APPROVAL_METADATA_KEY] as CloudLaneApprovalCardMetadata).specsLine;
      const prev = process.env.ADE_CLOUD_INSTANCE_ID;
      try {
        // On a cloud Linux computer: a Mac only, at its price with no ads, to start or to wake.
        process.env.ADE_CLOUD_INSTANCE_ID = "abcde12345";
        const onLinux = setupWithAds();
        await expect(onLinux.actions.runner_ensure({ os: "linux", approval: agent })).rejects.toThrow(/already runs on DAEX Cloud/i);
        expect(onLinux.launchPayloads).toEqual([]);
        await expect(onLinux.actions.runner_ensure({ os: "mac", approval: agent })).resolves.toMatchObject({ os: "mac", created: true });
        expect(priceLine(onLinux)).toContain("5 credits a minute");
        expect(priceLine(onLinux)).not.toContain("4 credits");

        const asleep = setupWithAds({
          runners: [{ instanceId: "mac_asleep", machineKey: "mk_mac_1", os: "mac", state: "stopped", runnerChatId: "chat_1" }],
        });
        await asleep.actions.runner_ensure({ os: "mac", approval: agent });
        expect(priceLine(asleep)).toContain("5 credits a minute");
        expect(priceLine(asleep)).not.toContain("4 credits");

        // The person's device pick already said yes: no second card.
        const picked = setupWithAds({
          answer: "no",
          devicePicks: async () => ({ authorize: async () => ({ picked: true }), resolve: () => null }) as never,
        });
        await expect(picked.actions.runner_ensure({ os: "mac", deviceKind: "ios", approval: agent })).resolves.toMatchObject({ created: true });
        expect(picked.cards).toEqual([]);

        // On a cloud Mac: Linux only.
        process.env.ADE_CLOUD_INSTANCE_ID = `mac${"0123456789abcdef".repeat(2)}`;
        const onMac = setupWithAds();
        await expect(onMac.actions.runner_ensure({ os: "mac", approval: agent })).rejects.toThrow(/already runs on DAEX Cloud/i);
        expect(onMac.launchPayloads).toEqual([]);
        await expect(onMac.actions.runner_ensure({ os: "linux", size: "medium", approval: agent })).resolves.toMatchObject({ os: "linux", created: true });
        expect(priceLine(onMac)).toContain("10 credits an hour");
        expect(priceLine(onMac)).not.toContain("with ads");

        // On the person's own computer the ads still discount it.
        delete process.env.ADE_CLOUD_INSTANCE_ID;
        const onOwnComputer = setupWithAds();
        await onOwnComputer.actions.runner_ensure({ os: "mac", approval: agent });
        expect(priceLine(onOwnComputer)).toContain("4 credits a minute with ads");
      } finally {
        if (prev === undefined) delete process.env.ADE_CLOUD_INSTANCE_ID;
        else process.env.ADE_CLOUD_INSTANCE_ID = prev;
      }
    });

    it("cancels a launch in progress when the chat ends", async () => {
      let ended = false;
      const pollEnv = setupRunner({
        level: "ask",
        answer: "yes",
        chatEnded: () => ended,
        apiOverrides: {
          startLaunch: async (payload) => {
            ended = true;
            return { launchId: payload.launchId, state: "making", instanceId: null };
          },
        },
      });
      await expect(pollEnv.actions.runner_ensure({ os: "linux", approval: agent })).rejects.toThrow(/chat ended/i);
      expect(pollEnv.cancelledLaunches).toHaveLength(1);
      expect(pollEnv.ran).toEqual([]);
    });
  });

  it("skips queueing a late post-resize online wake when the user already resumed the chat", async () => {
    const { buildCloudTierRequestActions } = await import("./cloudTierRequestActions");
    const { buildCloudTierRequestCard, cloudTierRequestToldOfCard } = await import("../../../shared/cloudTierRequest");
    const requestId = "req_late_wake";
    const asked = { instanceId: "inst_1", computerName: "DAEX Cloud Approval Flow", fromSizeId: "medium", toSizeId: "xlarge", toLabel: "X-Large", reason: "Needs more memory", chatSessionId: "chat_1" } as const;
    const specs = { from: "Medium", rate: "2×" };
    let storedCard = buildCloudTierRequestCard({ ...asked, requestId, ownComputer: true }, specs);
    // What the card says was told while the agent is being told: a crash then must leave it untold.
    const saidToldMeanwhile: Array<string | null> = [];
    let writesMeanwhile = false;
    let personWroteSince = false;
    const tellAgent = vi.fn(async () => {
      saidToldMeanwhile.push(cloudTierRequestToldOfCard(storedCard));
      personWroteSince = writesMeanwhile;
    });
    const notices: string[] = [];
    const notes: string[] = [];
    const { actions } = buildCloudTierRequestActions({
      resolveMachine: async () => { throw new Error("unused"); },
      logger: {},
      approvals: {
        requestChatInput: async () => ({ decision: "decline", answers: {} }),
        permissionLevel: () => null,
        isAutomationRun: async () => false,
        notice: (_id, message) => { notices.push(message); },
        noteForNextTurn: vi.fn(async (_id: string, note: string) => { notes.push(note); }).mockRejectedValueOnce(new Error("The chat can't be reached.")),
        readCards: async () => [{ card: storedCard, personWroteSince }],
        postCard: async (_id, card) => { storedCard = card; personWroteSince = false; },
        tellAgent,
        chatResumedSince: async () => true,
      },
    });

    // A note that the chat didn't take fails, and the next report tells it.
    const report = () => actions.tier_request_answer({ chatSessionId: "chat_1", requestId, answer: "idle", outcome: "online" });
    await expect(report()).rejects.toThrow(/reached/);
    expect(cloudTierRequestToldOfCard(storedCard)).toBeNull();
    await expect(report()).resolves.toEqual({ answered: true, toldAgent: true });
    await expect(report()).resolves.toEqual({ answered: true, toldAgent: false });
    expect(tellAgent).not.toHaveBeenCalled();
    expect(cloudTierRequestToldOfCard(storedCard)).toBe("idle:online");
    expect(notices).toEqual(["DAEX Cloud Approval Flow now runs at X-Large."]);
    // The notice is the person's: the agent learns it with its next message.
    expect(notes).toEqual([expect.stringContaining("X-Large")]);

    // Another computer's change: what the person wrote here meanwhile says nothing about its end.
    storedCard = buildCloudTierRequestCard({ ...asked, requestId: "req_normal_wake" }, specs);
    const woke = await actions.tier_request_answer({
      chatSessionId: "chat_1",
      requestId: "req_normal_wake",
      answer: "idle",
      outcome: "online",
    });
    expect(woke).toEqual({ answered: true, toldAgent: true });
    expect(tellAgent).toHaveBeenCalledTimes(1);
    expect(saidToldMeanwhile).toEqual([null]);
    expect(cloudTierRequestToldOfCard(storedCard)).toBe("idle:online");

    // Two screens keep the size while the person writes: the agent is told once, and what they wrote stays the newest.
    storedCard = buildCloudTierRequestCard({ ...asked, requestId: "req_two_screens" }, specs);
    writesMeanwhile = true;
    const keep = () => actions.tier_request_answer({ chatSessionId: "chat_1", requestId: "req_two_screens", answer: "dismiss" });
    await expect(Promise.all([keep(), keep()])).resolves.toEqual([{ answered: true, toldAgent: true }, { answered: true, toldAgent: false }]);
    expect(tellAgent).toHaveBeenCalledTimes(2);
    expect(personWroteSince).toBe(true);
  });

  it("keeps one open size request per computer, and lets one answer end them all", async () => {
    const { buildCloudTierRequestActions } = await import("./cloudTierRequestActions");
    const { buildCloudTierRequestCard, cloudTierRequestAnswerOfCard, cloudTierRequestCardId } = await import("../../../shared/cloudTierRequest");
    // The chat's transcript: each card's newest emit, in the order first posted.
    const transcript = new Map<string, AdeCardRead>();
    const postCard = async (_chatId: string, card: AdeCardPayload) => {
      await Promise.resolve();
      transcript.set(card.cardId, { card: { ...card, updatedAt: new Date().toISOString() }, personWroteSince: false });
    };
    const told: string[] = [];
    const box = { instanceId: "inst_1", name: "lane box", type: "box", shapeId: "2x4", state: "running", lane: { laneName: "Fix login" } };
    const { actions } = buildCloudTierRequestActions({
      resolveMachine: async () => ({
        box,
        all: { state: "ok", machines: [box], account: { hours: { state: "none" }, catalog: cloudCatalog({ pro: true, max: true }) } },
      }) as unknown as Awaited<ReturnType<Parameters<typeof buildCloudTierRequestActions>[0]["resolveMachine"]>>,
      logger: {},
      approvals: {
        requestChatInput: async () => ({ decision: "decline", answers: {} }),
        permissionLevel: () => null,
        isAutomationRun: async () => false,
        notice: () => undefined,
        readCards: async () => [...transcript.values()],
        postCard,
        tellAgent: async (_chatId, message) => {
          await whileTelling?.();
          if (chatUnreachable) throw new Error("The chat can't be reached.");
          told.push(message);
        },
      },
    });
    let chatUnreachable = false;
    let whileTelling: (() => Promise<unknown>) | null = null;
    const open = () => [...transcript.values()].filter(({ card }) => !cloudTierRequestAnswerOfCard(card)).map(({ card }) => card.cardId);
    const ask = (size: string, reason = "Ran out of memory") => actions.tier_request({ size, reason, approval: agent });

    // Two at once, and a later one with another reason: one card, which says the newest reason.
    const [first, second] = await Promise.all([ask("large"), ask("large")]);
    const again = await ask("large", "The tests need more");
    expect([second.requestId, again.requestId]).toEqual([first.requestId, first.requestId]);
    expect(transcript.size).toBe(1);
    expect(JSON.stringify([...transcript.values()])).toContain("The tests need more");

    // Another size replaces it, and a late report about the old one leaves the new one open.
    const bigger = await ask("xlarge");
    expect(open()).toEqual([cloudTierRequestCardId(bigger.requestId)]);
    await actions.tier_request_answer({ chatSessionId: "chat_1", requestId: first.requestId, answer: "now", outcome: "failed" });
    expect(open()).toEqual([cloudTierRequestCardId(bigger.requestId)]);
    told.length = 0;

    // One no closes every open card, and the agent hears it once. A change that stops after it changes nothing.
    const leftOpen = buildCloudTierRequestCard(
      { requestId: "req_older", instanceId: "inst_1", computerName: "Fix login", fromSizeId: null, toSizeId: "xlarge", toLabel: "X-Large", reason: "Older", chatSessionId: "chat_1" },
      { from: null, rate: null },
    );
    const answered = [...transcript];
    transcript.clear();
    await postCard("chat_1", leftOpen);
    for (const [cardId, read] of answered) transcript.set(cardId, read);
    await actions.tier_request_answer({ chatSessionId: "chat_1", requestId: bigger.requestId, answer: "dismiss" });
    expect(open()).toEqual([]);
    await actions.tier_request_answer({ chatSessionId: "chat_1", requestId: "req_older", answer: "dismiss" });
    await actions.tier_request_answer({ chatSessionId: "chat_1", requestId: bigger.requestId, answer: "idle", outcome: "failed" });
    expect(told).toHaveLength(1);

    // The no stands for a repeat until the person writes in the chat again, also over a card an older DAEX left open behind it.
    await postCard("chat_1", leftOpen);
    await expect(ask("xlarge")).resolves.toMatchObject({ requested: false, requestId: bigger.requestId, message: told[0] });
    expect(open()).toEqual([]);
    for (const read of transcript.values()) read.personWroteSince = true;
    let last = await ask("xlarge");
    expect(last.requested).toBe(true);
    expect(open()).toEqual([cloudTierRequestCardId(last.requestId)]);

    // A no the agent never heard asks again. After a yes, a no from a screen that still shows the card changes nothing.
    const answerLast = (answer: string) => actions.tier_request_answer({ chatSessionId: "chat_1", requestId: last.requestId, answer });
    chatUnreachable = true;
    await expect(answerLast("dismiss")).rejects.toThrow(/reached/);
    expect(open()).toEqual([cloudTierRequestCardId(last.requestId)]);

    // The agent asks while that no is on its way. For the same size it hears the no, so the no stands; for another one, the new card alone is open.
    let repeated: Promise<unknown> | null = null;
    whileTelling = async () => { repeated = ask("xlarge"); };
    await expect(answerLast("dismiss")).resolves.toEqual({ answered: true, toldAgent: true });
    await expect(repeated).resolves.toMatchObject({ requested: false });
    expect(open()).toEqual([]);
    for (const read of transcript.values()) read.personWroteSince = true;
    const old = await ask("xlarge");
    let replacedBy = "";
    whileTelling = async () => { replacedBy = (await ask("large")).requestId; };
    await expect(actions.tier_request_answer({ chatSessionId: "chat_1", requestId: old.requestId, answer: "dismiss" })).rejects.toThrow(/reached/);
    expect(open()).toEqual([cloudTierRequestCardId(replacedBy)]);
    whileTelling = null;
    chatUnreachable = false;
    await actions.tier_request_answer({ chatSessionId: "chat_1", requestId: replacedBy, answer: "dismiss" });
    told.length = 1;
    last = await ask("xlarge");
    await answerLast("now");
    await expect(answerLast("dismiss")).resolves.toEqual({ answered: true, toldAgent: false });
    expect(cloudTierRequestAnswerOfCard(transcript.get(cloudTierRequestCardId(last.requestId))!.card)).toMatchObject({ answer: "now" });
    expect(told).toHaveLength(1);
  });
});
