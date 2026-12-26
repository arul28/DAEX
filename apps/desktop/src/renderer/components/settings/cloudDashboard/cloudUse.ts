import { accountProjectOrigins, type AccountProjectView } from "../../../../shared/accountProject";
import type { CloudLaneWork } from "../../../../shared/adeCloud";
import { repositoryLabel } from "../../../../shared/codeHost";
import { normalizeGitRemoteIdentity } from "../../../../shared/crossMachineHandoff";
import { laneDisplayName } from "../../../../shared/laneDisplayName";
import type { SessionLeadConfig } from "../../../../shared/lead";
import { unwrapParentSessionId } from "../../../../shared/sessionSpawnNesting";
import type { ChatLaunchSnapshot } from "../../../../shared/types/chatLaunch";
import type { DashLane } from "./cloudDashboardModel";

/**
 * What uses each computer of the plan (Settings › DAEX Cloud): the Lead, the
 * lane or the chat behind it, and where its link goes. Plain functions over
 * what the window already holds (`useCloudUsers`): nothing here reads.
 */

/** A chat as far as this window knows it. */
export type CloudChatFact = {
  chatId: string;
  title: string | null;
  laneId: string | null;
  parentChatId: string | null;
  lead: SessionLeadConfig | null;
  /** A thread another chat started for itself: a lane opens on its own chat before one of these. */
  subagent: boolean;
  updatedAtMs: number;
  /** The account key of the computer that holds it. */
  machineKey: string | null;
  projectOrigin: string | null;
  /** Its history is saved in DAEX Cloud, so it opens with its computer asleep or gone. */
  saved: boolean;
};

export type CloudLanePr = { number: number; state: NonNullable<CloudLaneWork["prState"]> };

/** A lane's current pull request: an open one before a finished one, then the newest. Never the last touched: a comment on an old merged one changes that. */
export function currentPr(a: CloudLanePr | null | undefined, b: CloudLanePr): CloudLanePr {
  const open = (pr: CloudLanePr) => pr.state === "open" || pr.state === "draft";
  if (!a) return b;
  if (open(a) !== open(b)) return open(a) ? a : b;
  return a.number > b.number ? a : b;
}

export type CloudUsers = {
  chats: ReadonlyMap<string, CloudChatFact>;
  /** A lane's newest pull request, where a computer's list in this window has it. */
  prs: ReadonlyMap<string, CloudLanePr>;
  launches: readonly ChatLaunchSnapshot[];
  projects: readonly AccountProjectView[];
};

/** Where a name or an Open button goes (`openCloudUse`). */
export type CloudUseTarget =
  | { kind: "chat"; chatId: string; laneId: string | null; projectOrigin: string | null; machineKey: string | null; saved: boolean }
  /** A lane none of whose chats this window knows: its newest saved chat is looked up on the click. */
  | { kind: "lane"; laneId: string; machineKey: string | null; projectOrigin: string | null }
  | { kind: "scout"; botId: string };

export type CloudUseRow = {
  key: string;
  name: string;
  /** What it is: "Lane in acme/web", "Mac, used by this chat". */
  what: string;
  /** Its state of work: "PR #18 open", "work not on GitHub yet", "safe to delete". */
  work: { text: string; tone: "ok" | "warn" | null } | null;
  /** Its work is merged and saved, so its button is Delete. */
  safe: boolean;
  target: CloudUseTarget | null;
  /** Its computer, or the lane kept without one; null while a lane's computer is still being made. */
  lane: DashLane | null;
  /** The setup of a lane that is not ready yet. */
  setup: "running" | "failed" | null;
};

export type CloudUseGroup = {
  key: string;
  kind: "lead" | "lanes" | "borrowed" | "scouts" | "other" | "kept";
  title: string;
  lead: { config: SessionLeadConfig; chatId: string; target: CloudUseTarget } | null;
  rows: CloudUseRow[];
};

const PARENT_STEPS_MAX = 16;

export const chatKeyOf = (chatId: string): string => chatId.toLowerCase();

/** The Lead a chat works for: itself, or the nearest one up its line of parents. */
function leadOf(chatId: string | null | undefined, chats: CloudUsers["chats"]): CloudChatFact | null {
  let id = unwrapParentSessionId(chatId);
  for (let step = 0; id && step < PARENT_STEPS_MAX; step += 1) {
    const chat = chats.get(chatKeyOf(id));
    if (!chat) return null;
    if (chat.lead) return chat;
    id = unwrapParentSessionId(chat.parentChatId);
  }
  return null;
}

export function accountProjectOfOrigin(origin: string | null | undefined, projects: readonly AccountProjectView[]): AccountProjectView | null {
  const key = normalizeGitRemoteIdentity(origin ?? null);
  return key ? projects.find((project) => accountProjectOrigins(project).includes(key)) ?? null : null;
}

/** The project as a person knows it: its name in the account, else its repository. */
function projectName(origin: string | null | undefined, projects: readonly AccountProjectView[]): string | null {
  const project = accountProjectOfOrigin(origin, projects);
  return project?.displayName?.trim() || project?.name.trim() || (origin ? repositoryLabel(normalizeGitRemoteIdentity(origin) ?? origin) : null);
}

const chatTarget = (chat: CloudChatFact): CloudUseTarget => ({
  kind: "chat",
  chatId: chat.chatId,
  laneId: chat.laneId,
  projectOrigin: chat.projectOrigin,
  machineKey: chat.machineKey,
  saved: chat.saved,
});

/** The chat a launch reports to. A field of a newer DAEX; an older launch carries none. */
function launchParentOf(launch: ChatLaunchSnapshot): string | null {
  const parent = (launch as ChatLaunchSnapshot & { parentChatId?: unknown }).parentChatId;
  return typeof parent === "string" ? unwrapParentSessionId(parent) : null;
}

/** Merged with nothing unpushed, as the computer last read it, and no newer pull request open on the lane. */
const safeToDelete = (lane: DashLane, pr: CloudLanePr | null): boolean => lane.safe === true && (pr == null || pr.state === "merged");

function workOf(lane: DashLane, pr: CloudLanePr | null): CloudUseRow["work"] {
  const state = pr?.state ?? lane.work?.prState ?? null;
  const number = pr?.number ?? lane.work?.prNumber ?? null;
  const prText = state ? `PR ${number ? `#${number} ` : ""}${state}` : null;
  if (safeToDelete(lane, pr)) return { text: `${prText ?? "PR merged"}, safe to delete`, tone: "ok" };
  if (lane.work?.unpushed) return { text: `${prText ? `${prText}, ` : ""}work not on GitHub yet`, tone: null };
  return prText ? { text: prText, tone: null } : null;
}

type Placed = { row: CloudUseRow; lead: CloudChatFact | null; group: Exclude<CloudUseGroup["kind"], "lead"> };

const GROUP_TITLE: Record<Placed["group"], string> = {
  lanes: "Lanes",
  borrowed: "Borrowed by a chat",
  scouts: "Scouts",
  other: "Other computers",
  kept: "Lanes without a computer",
};

/** Every computer and lane of the account under what uses it: each Lead, lanes on their own, borrowed ones, then the rest. */
export function cloudUseGroups(lanes: readonly DashLane[], users: CloudUsers): CloudUseGroup[] {
  const { chats, launches, projects } = users;
  const byLane = new Map<string, CloudChatFact[]>();
  for (const chat of chats.values()) {
    if (!chat.laneId) continue;
    const list = byLane.get(chat.laneId);
    if (list) list.push(chat);
    else byLane.set(chat.laneId, [chat]);
  }
  for (const list of byLane.values()) list.sort((a, b) => Number(a.subagent) - Number(b.subagent) || b.updatedAtMs - a.updatedAtMs);
  const launchOfComputer = new Map(launches.flatMap((launch) => (launch.cloud?.instanceId ? [[launch.cloud.instanceId, launch] as const] : [])));
  const shownLanes = new Set<string>();
  const shownLaunches = new Set<string>();

  const setupTarget = (launch: ChatLaunchSnapshot): CloudUseTarget => launch.sessionId
    ? { kind: "chat", chatId: launch.sessionId, laneId: launch.laneId, projectOrigin: launch.cloud?.projectOrigin ?? null, machineKey: launch.cloud?.machineKey ?? null, saved: false }
    : { kind: "lane", laneId: launch.laneId, machineKey: launch.cloud?.machineKey ?? null, projectOrigin: launch.cloud?.projectOrigin ?? null };
  const setupRow = (launch: ChatLaunchSnapshot, lane: DashLane | null): Placed => {
    shownLaunches.add(launch.launchId);
    shownLanes.add(launch.laneId);
    const project = projectName(launch.cloud?.projectOrigin, projects);
    const failed = launch.phase === "failed";
    return {
      row: {
        key: lane?.key ?? `launch:${launch.launchId}`,
        name: launch.laneName || launch.title,
        what: project ? `Lane in ${project}` : "Lane",
        work: failed ? { text: "setup stopped", tone: "warn" } : { text: "being set up", tone: null },
        safe: false,
        target: setupTarget(launch),
        lane,
        setup: failed ? "failed" : "running",
      },
      lead: leadOf(launchParentOf(launch), chats) ?? leadOf(launch.sessionId, chats),
      group: "lanes",
    };
  };

  const placed = lanes.map((lane): Placed => {
    const machine = lane.machine;
    const laneRef = machine?.lane ?? null;
    if (laneRef || lane.without) {
      const laneId = laneRef?.laneId ?? lane.without!.laneId;
      const origin = laneRef?.projectOrigin ?? lane.without?.projectOrigin ?? null;
      const own = byLane.get(laneId) ?? [];
      const newest = own[0] ?? null;
      const project = projectName(origin ?? newest?.projectOrigin, projects);
      shownLanes.add(laneId);
      return {
        row: {
          key: lane.key,
          name: laneDisplayName(lane),
          what: project ? `Lane in ${project}` : "Lane",
          work: lane.without ? null : workOf(lane, users.prs.get(laneId) ?? null),
          safe: lane.instanceId != null && safeToDelete(lane, users.prs.get(laneId) ?? null),
          target: newest
            ? { ...chatTarget(newest), projectOrigin: newest.projectOrigin ?? origin } as CloudUseTarget
            : { kind: "lane", laneId, machineKey: machine?.machineKey ?? null, projectOrigin: origin },
          lane,
          setup: null,
        },
        lead: lane.without ? null : own.find((chat) => chat.lead) ?? own.map((chat) => leadOf(chat.chatId, chats)).find(Boolean) ?? null,
        group: lane.without ? "kept" : "lanes",
      };
    }
    const launch = lane.instanceId ? launchOfComputer.get(lane.instanceId) : undefined;
    if (launch) return setupRow(launch, lane);
    if (machine?.runnerChatId) {
      const chat = chats.get(chatKeyOf(machine.runnerChatId)) ?? null;
      const origin = chat?.projectOrigin ?? machine.runnerProjectOrigin ?? null;
      const project = projectName(origin, projects);
      const title = chat?.title?.trim() || null;
      const kind = lane.isMac ? "Mac" : "Computer";
      return {
        row: {
          key: lane.key,
          name: title ?? (project ? `A chat in ${project}` : "A chat"),
          what: `${kind}, used by this chat${title && project ? ` in ${project}` : ""}`,
          work: null,
          safe: false,
          target: chat
            ? { ...chatTarget(chat), projectOrigin: origin } as CloudUseTarget
            // A chat that lives on a cloud computer has its saved copy; one of the person's own computers is found there.
            : { kind: "chat", chatId: machine.runnerChatId, laneId: null, projectOrigin: origin, machineKey: null, saved: Boolean(machine.runnerChatInstanceIds?.length) },
          lane,
          setup: null,
        },
        lead: leadOf(machine.runnerChatId, chats),
        group: "borrowed",
      };
    }
    if (machine?.botId) {
      return {
        row: {
          key: lane.key,
          name: machine.name?.split(" · ")[0]?.trim() || "Scout",
          what: "Computer, used by this scout",
          work: null,
          safe: false,
          target: { kind: "scout", botId: machine.botId },
          lane,
          setup: null,
        },
        lead: null,
        group: "scouts",
      };
    }
    return {
      row: { key: lane.key, name: laneDisplayName(lane), what: "Made before each lane had its own computer", work: null, safe: false, target: null, lane, setup: null },
      lead: null,
      group: "other",
    };
  });
  for (const launch of launches) {
    if (shownLaunches.has(launch.launchId) || shownLanes.has(launch.laneId)) continue;
    placed.push(setupRow(launch, null));
  }

  const groups = new Map<string, CloudUseGroup>();
  for (const { row, lead, group } of placed) {
    const key = lead ? `lead:${chatKeyOf(lead.chatId)}` : group;
    let entry = groups.get(key);
    if (!entry) {
      entry = {
        key,
        kind: lead ? "lead" : group,
        title: lead ? lead.title?.trim() || "Lead" : GROUP_TITLE[group],
        lead: lead ? { config: lead.lead!, chatId: lead.chatId, target: chatTarget(lead) } : null,
        rows: [],
      };
      groups.set(key, entry);
    }
    entry.rows.push(row);
  }
  const order: Record<CloudUseGroup["kind"], number> = { lead: 0, lanes: 1, borrowed: 2, scouts: 3, other: 4, kept: 5 };
  const busy = (group: CloudUseGroup) => group.rows.filter(rowRuns).length;
  const sorted = [...groups.values()].sort((a, b) => order[a.kind] - order[b.kind] || busy(b) - busy(a) || a.title.localeCompare(b.title));
  // "Lanes" beside a Lead's own reads as "all lanes": say that these are the others.
  if (sorted[0]?.kind === "lead") for (const group of sorted) if (group.kind === "lanes") group.title = "Other lanes";
  for (const group of sorted) {
    // A stable sort: `dashLanes` already has the latest used first.
    group.rows.sort((a, b) => rank(a) - rank(b));
  }
  return sorted;
}

const rowRuns = (row: CloudUseRow): boolean => row.setup === "running" || (row.lane != null && row.lane.state !== "asleep" && row.lane.state !== "none");
/** Warnings first (they have a date), then what runs, then what sleeps. */
const rank = (row: CloudUseRow): number => (row.lane?.idle ? 0 : rowRuns(row) ? 1 : 2);

/** One place of the plan, as the strip draws it. */
export type CloudPlace = { key: string | null; state: "running" | "asleep" | "busy" | "failed" | "free"; warn: boolean };

/**
 * The plan's places in the rows' own order, then the free ones. A computer the
 * list can't name still takes its place: `awake` is the account's own count of
 * the ones that run.
 */
export function cloudPlaces(groups: readonly CloudUseGroup[], total: number, limit: number, awake: number): CloudPlace[] {
  const taken = groups.flatMap((group) => group.rows).flatMap(({ key, lane }): CloudPlace[] => (lane?.instanceId
    ? [{ key, state: lane.state === "awake" ? "running" : lane.state === "asleep" ? "asleep" : lane.state === "failed" ? "failed" : "busy", warn: lane.idle != null }]
    : []));
  let unnamedAwake = awake - taken.filter((place) => place.state === "running" || place.state === "busy").length;
  while (taken.length < total) taken.push({ key: null, state: unnamedAwake-- > 0 ? "running" : "asleep", warn: false });
  while (taken.length < limit) taken.push({ key: null, state: "free", warn: false });
  return taken;
}
