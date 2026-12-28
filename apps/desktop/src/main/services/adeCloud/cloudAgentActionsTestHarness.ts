import type { CloudAccountState, CloudAgentAlwaysAllowRule } from "../../../shared/adeCloud";
import { cloudCatalog } from "../../../../../account-directory/src/cloud/plans";
import type { PermissionLevel } from "../../../shared/permissionLadder";
import type { SessionWorkGroup } from "../../../shared/workGroups";
import { buildCloudAgentActionsBundle, type CloudAgentActionDeps, type CloudApproval, type CloudCallerIdentity } from "./cloudAgentActions";
import { createCloudExternalApprovalBroker } from "./cloudExternalApprovalBroker";

/** The DAEX Cloud Mac offer, as the catalog sends it. */
export const MAC_OFFER = {
  label: "Mac", cpu: 6, memoryGb: 8, driveGb: 20, creditMilliPerMinute: 500, stopAfterIdleMinutes: 5,
  startSeconds: { min: 20, max: 60 }, summary: "A macOS computer.", keeps: "Only its drive is kept.", providers: [],
};

export function setup(options: {
  level?: PermissionLevel | null;
  automation?: boolean;
  /** An automation that an agent saved runs the chat. */
  untrustedAutomation?: boolean;
  madeBy?: string;
  answer?: "yes" | "no" | "alternative" | "always_agent" | "always_project" | "always_all";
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
  /** Optional hooks invoked before resolving `permissionLevel` / `requestChatInput` (e.g. to advance fake clocks). */
  onPermissionLevel?: () => void;
  onRequestChatInput?: () => void;
  trackedCli?: boolean;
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
  const externalApprovals = options.withExternalApprovals ? createCloudExternalApprovalBroker() : null;
  const externalPushes: string[] = [];
  if (externalApprovals) {
    externalApprovals.registerHooks({
      isAvailable: () => true,
      onPush: (request) => externalPushes.push(request.id),
    });
  }
  const deps = {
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
      read: async () => ({ alwaysAllow: rules }),
      update: async (build) => {
        const next = build({ alwaysAllow: rules });
        if (next) {
          rules = next;
          ran.push("always_allow");
        }
        return { alwaysAllow: rules };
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
        deletedLanes: async () => [],
      }),
      client: async () => ({ listSavedChats: async () => ({ chats: [], nextCursor: null }) }),
      api: () => null,
    },
    approvals: {
      requestChatInput: async (card: { title: string; body: string; providerMetadata?: Record<string, unknown>; questions?: Array<{ options?: Array<{ label: string; value?: string; recommended?: boolean }> }> }) => {
        options.onRequestChatInput?.();
        cards.push(card.title);
        cardBodies.push(card.body);
        cardRequests.push(card);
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
      isTrackedCli: async () => options.trackedCli === true,
      isAutomationRun: async () => options.automation ?? false,
      runsInAutomation: async () => Boolean(options.automation || options.untrustedAutomation),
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
    externalApprovals,
    externalPushes,
  };
}

export const person: CloudApproval = { by: "person" };
export const agent: CloudApproval = { by: "agent", chatSessionId: "chat_1" };
