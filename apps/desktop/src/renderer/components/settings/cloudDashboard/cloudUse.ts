import { accountProjectOrigins, type AccountProjectView } from "../../../../shared/accountProject";
import type { CloudLaneWork } from "../../../../shared/adeCloud";
import { repositoryLabel } from "../../../../shared/codeHost";
import { cloudStatusCharged } from "../../../../shared/adeCloud";
import { normalizeGitRemoteIdentity } from "../../../../shared/crossMachineHandoff";
import { laneDisplayName } from "../../../../shared/laneDisplayName";
import type { SessionLeadConfig } from "../../../../shared/lead";
import { sameMachineKey } from "../../../../shared/machineAddress";
import { unwrapParentSessionId } from "../../../../shared/sessionSpawnNesting";
import type { ChatLaunchSnapshot } from "../../../../shared/types/chatLaunch";
import { reportedPrOf, type DashLane } from "./cloudDashboardModel";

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
  /** The account key of the computer that holds it; null when the window doesn't know which. */
  machineKey: string | null;
  /** It is listed by this very computer (whose own key can still be unread). */
  here: boolean;
  projectOrigin: string | null;
  /** Its history is saved in DAEX Cloud, so it opens with its computer asleep or gone. */
  saved: boolean;
};

export type CloudLanePr = { number: number; state: NonNullable<CloudLaneWork["prState"]> };
/** The pull request of a lane's current branch, on the computer that listed it. */
export type CloudLanePrFact = CloudLanePr & { laneId: string; machineKey: string | null; projectOrigin: string | null };

/** A lane's current pull request: an open one before a finished one, then the newest. Never the last touched: a comment on an old merged one changes that. */
function currentPr(a: CloudLanePr | null | undefined, b: CloudLanePr): CloudLanePr {
  const open = (pr: CloudLanePr) => pr.state === "open" || pr.state === "draft";
  if (!a) return b;
  if (open(a) !== open(b)) return open(a) ? a : b;
  return a.number > b.number ? a : b;
}

export type CloudUsers = {
  /** One for each chat and computer (a chat that moved has two), the freshest list first. */
  chats: readonly CloudChatFact[];
  /** Where a computer's list in this window has them. */
  prs: readonly CloudLanePrFact[];
  launches: readonly ChatLaunchSnapshot[];
  projects: readonly AccountProjectView[];
};

/** Where a name or an Open button goes (`openCloudUse`). */
export type CloudUseTarget =
  | { kind: "chat"; chatId: string; laneId: string | null; projectOrigin: string | null; machineKey: string | null; here: boolean; saved: boolean }
  /** A lane none of whose chats this window knows: its newest saved chat is looked up on the click. */
  | { kind: "lane"; laneId: string; machineKeys: readonly string[]; projectOrigin: string | null }
  | { kind: "scout"; botId: string };

export type CloudUseRow = {
  key: string;
  name: string;
  /** What it is: "Lane in acme/web", "Mac, used by this chat". */
  what: string;
  /** The project it works in, as a person knows it. */
  project: string | null;
  /** The pull request of its branch; a computer on an older DAEX says only the state. */
  pr: { number: number | null; state: CloudLanePr["state"] } | null;
  /** Its state of work, beside the pull request's icon: "#18 open", "not on GitHub yet", "#18 merged, safe to delete". */
  work: { text: string; tone: "ok" | "warn" | null } | null;
  /** A fresh check says a delete loses nothing, so its button is Delete. */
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

const chatKeyOf = (chatId: string): string => chatId.toLowerCase();

type ChatsById = ReadonlyMap<string, CloudChatFact>;

/**
 * Each chat once, as its freshest list has it, with what that one leaves out
 * from the others. Where it opens stays the first one's: a saved copy counts
 * only on the same computer.
 */
function mergeChats(facts: readonly CloudChatFact[]): Map<string, CloudChatFact> {
  const chats = new Map<string, CloudChatFact>();
  for (const chat of facts) {
    const key = chatKeyOf(chat.chatId);
    const known = chats.get(key);
    chats.set(key, known ? {
      ...known,
      title: known.title ?? chat.title,
      parentChatId: known.parentChatId ?? chat.parentChatId,
      lead: known.lead ?? chat.lead,
      updatedAtMs: Math.max(known.updatedAtMs, chat.updatedAtMs),
      saved: known.saved || (chat.saved && sameMachineKey(known.machineKey, chat.machineKey)),
    } : chat);
  }
  return chats;
}

/** The Lead a chat works for: itself, or the nearest one up its line of parents. */
function leadOf(chatId: string | null | undefined, chats: ChatsById): CloudChatFact | null {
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

/** Whether two origins can be one repository: a side that doesn't say, the same one, or two names of one account project. */
function sameRepository(a: string | null | undefined, b: string | null | undefined, projects: readonly AccountProjectView[]): boolean {
  const left = normalizeGitRemoteIdentity(a ?? null);
  const right = normalizeGitRemoteIdentity(b ?? null);
  if (!left || !right || left === right) return true;
  const project = accountProjectOfOrigin(left, projects);
  return project != null && accountProjectOrigins(project).includes(right);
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
  here: chat.here,
  saved: chat.saved,
});

/** The chat a launch reports to. A field of a newer DAEX; an older launch carries none. */
function launchParentOf(launch: ChatLaunchSnapshot): string | null {
  const parent = (launch as ChatLaunchSnapshot & { parentChatId?: unknown }).parentChatId;
  return typeof parent === "string" ? unwrapParentSessionId(parent) : null;
}

/** Proven by its computer's own check (`DashLane.safe`), and no list here shows another pull request on the lane's branch. */
const safeToDelete = (lane: DashLane, pr: CloudLanePr | null): boolean => lane.safe && (pr == null || pr.state === "merged");

function workOf(lane: DashLane, fact: CloudLanePr | null): Pick<CloudUseRow, "pr" | "work"> {
  const reported = fact ?? reportedPrOf(lane.work, lane.machine?.lane?.laneId);
  // A computer on an older DAEX says only the state.
  const state = reported === undefined ? lane.work?.prState ?? null : reported?.state ?? null;
  const pr = state ? { number: reported?.number ?? null, state } : null;
  const prText = pr ? (pr.number ? `#${pr.number} ${pr.state}` : `Pull request ${pr.state}`) : null;
  if (safeToDelete(lane, fact)) return { pr, work: { text: `${prText ?? "Pull request merged"}, safe to delete`, tone: "ok" } };
  if (lane.work?.unpushed) return { pr, work: { text: prText ? `${prText}, newer work not on GitHub` : "Not on GitHub yet", tone: null } };
  return { pr, work: prText ? { text: prText, tone: null } : null };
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
  const { launches, projects } = users;
  const chats = mergeChats(users.chats);
  // A lane's id is its own only on its computer: a fact is a lane's when the computer (or the one a move
  // replaced with it), the lane and the repository all agree.
  type LaneAt = { laneId: string; machineKeys: readonly string[]; origin: string | null };
  const factsOf = <Fact extends { laneId: string | null; machineKey: string | null; projectOrigin: string | null }>(facts: readonly Fact[], at: LaneAt): Fact[] =>
    at.machineKeys.flatMap((key) => facts.filter((fact) => fact.laneId === at.laneId && sameMachineKey(fact.machineKey, key) && sameRepository(fact.projectOrigin, at.origin, projects)));
  const chatsOf = (at: LaneAt): CloudChatFact[] => [...mergeChats(factsOf(users.chats, at)).values()]
    .sort((a, b) => Number(a.subagent) - Number(b.subagent) || b.updatedAtMs - a.updatedAtMs);
  const prOf = (at: LaneAt): CloudLanePr | null => factsOf(users.prs, at).reduce<CloudLanePr | null>(currentPr, null);
  const machineKeyOfComputer = new Map(lanes.flatMap((lane) => (lane.instanceId ? [[lane.instanceId, lane.machine?.machineKey ?? null] as const] : [])));
  const launchOfComputer = new Map(launches.flatMap((launch) => (launch.cloud?.instanceId ? [[launch.cloud.instanceId, launch] as const] : [])));
  const shownLanes: Array<{ laneId: string; origin: string | null }> = [];
  const shownLaunches = new Set<string>();

  const setupTarget = (launch: ChatLaunchSnapshot): CloudUseTarget => launch.sessionId
    ? { kind: "chat", chatId: launch.sessionId, laneId: launch.laneId, projectOrigin: launch.cloud?.projectOrigin ?? null, machineKey: launch.cloud?.machineKey ?? null, here: false, saved: false }
    : { kind: "lane", laneId: launch.laneId, machineKeys: launch.cloud?.machineKey ? [launch.cloud.machineKey] : [], projectOrigin: launch.cloud?.projectOrigin ?? null };
  const setupRow = (launch: ChatLaunchSnapshot, lane: DashLane | null): Placed => {
    shownLaunches.add(launch.launchId);
    shownLanes.push({ laneId: launch.laneId, origin: launch.cloud?.projectOrigin ?? null });
    const project = projectName(launch.cloud?.projectOrigin, projects);
    const failed = launch.phase === "failed";
    return {
      row: {
        key: lane?.key ?? `launch:${launch.launchId}`,
        name: launch.laneName || launch.title,
        what: project ? `Lane in ${project}` : "Lane",
        project,
        pr: null,
        work: failed ? { text: "Setup stopped", tone: "warn" } : null,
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
      const at: LaneAt = {
        laneId,
        origin,
        machineKeys: [machine ? machine.machineKey : lane.without?.formerMachineKey, ...(machine?.formerMachineKeys ?? [])].filter((key): key is string => Boolean(key)),
      };
      const own = chatsOf(at);
      const pr = lane.without ? null : prOf(at);
      const newest = own[0] ?? null;
      const project = projectName(origin ?? newest?.projectOrigin, projects);
      shownLanes.push({ laneId, origin });
      return {
        row: {
          key: lane.key,
          name: laneDisplayName(lane),
          what: project ? `Lane in ${project}` : "Lane",
          project,
          ...(lane.without ? { pr: null, work: null } : workOf(lane, pr)),
          safe: lane.instanceId != null && safeToDelete(lane, pr),
          target: newest
            ? { ...chatTarget(newest), projectOrigin: newest.projectOrigin ?? origin } as CloudUseTarget
            : { kind: "lane", laneId, machineKeys: at.machineKeys, projectOrigin: origin },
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
          project,
          pr: null,
          work: null,
          safe: false,
          target: chat
            ? { ...chatTarget(chat), projectOrigin: origin } as CloudUseTarget
            // The server names the cloud computer the chat lives on, which has its saved copy. One of the person's own is
            // not named: the app looks it up.
            : {
              kind: "chat",
              chatId: machine.runnerChatId,
              laneId: null,
              projectOrigin: origin,
              machineKey: machine.runnerChatInstanceIds?.map((id) => machineKeyOfComputer.get(id)).find(Boolean) ?? null,
              here: false,
              saved: Boolean(machine.runnerChatInstanceIds?.length),
            },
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
          project: null,
          pr: null,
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
      row: { key: lane.key, name: laneDisplayName(lane), what: "Made before each lane had its own computer", project: null, pr: null, work: null, safe: false, target: null, lane, setup: null },
      lead: null,
      group: "other",
    };
  });
  for (const launch of launches) {
    if (shownLaunches.has(launch.launchId)) continue;
    // Its computer is listed as its lane's already, or its lane is (kept, or on the computer before this one).
    if (launch.cloud?.instanceId && machineKeyOfComputer.has(launch.cloud.instanceId)) continue;
    if (shownLanes.some((lane) => lane.laneId === launch.laneId && sameRepository(lane.origin, launch.cloud?.projectOrigin, projects))) continue;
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

/** One place of the plan, as the shelf draws it. */
export type CloudPlace = { key: string | null; state: "running" | "asleep" | "busy" | "failed" | "free"; warn: boolean };

/** Whether its computer uses credits now, whatever else happens to it (a size change that waits, an update). */
export const laneCharged = (lane: DashLane): boolean => lane.machine != null && cloudStatusCharged(lane.machine.status);

/**
 * The plan's places in the rows' own order, then the free ones. The server
 * decides how many are taken (`total`): it counts a move once, so the computer
 * being replaced gives up its place, and one the list can't name still takes
 * its own. `awake` is the account's count of the ones that use credits.
 */
export function cloudPlaces(groups: readonly CloudUseGroup[], total: number, limit: number, awake: number): CloudPlace[] {
  const lanes = groups.flatMap((group) => group.rows).flatMap(({ key, lane }) => (lane?.instanceId ? [{ key, lane }] : []));
  const replaced = new Set(lanes.map(({ lane }) => lane.machine?.replacesInstanceId).filter(Boolean));
  const taken: CloudPlace[] = [];
  let extra = lanes.length - total;
  for (const { key, lane } of lanes) {
    if (extra > 0 && replaced.has(lane.instanceId!)) {
      extra -= 1;
      continue;
    }
    taken.push({ key, state: lane.state === "awake" ? "running" : lane.state === "asleep" ? "asleep" : lane.state === "failed" ? "failed" : "busy", warn: lane.idle != null });
  }
  let unnamedAwake = awake - lanes.filter(({ lane }) => laneCharged(lane)).length;
  while (taken.length < total) taken.push({ key: null, state: unnamedAwake-- > 0 ? "running" : "asleep", warn: false });
  while (taken.length < limit) taken.push({ key: null, state: "free", warn: false });
  return taken;
}

/** What stands together on the shelf: a Lead's computers, the other lanes', the borrowed ones. */
export type CloudBay = { key: string; group: CloudUseGroup | null; computers: Array<{ key: string; row: CloudUseRow | null; place: CloudPlace }> };

/** The plan's places as the shelf shows them: each group's computers together, the ones no list names after them, and how many places are free. */
export function cloudShelf(groups: readonly CloudUseGroup[], places: readonly CloudPlace[]): { bays: CloudBay[]; free: number } {
  const taken = new Map(places.flatMap((place) => (place.key ? [[place.key, place] as const] : [])));
  const bays: CloudBay[] = groups.map((group) => ({
    key: group.key,
    group,
    computers: group.rows.flatMap((row) => {
      const place = taken.get(row.key);
      return place ? [{ key: row.key, row, place }] : [];
    }),
  }));
  const unnamed = places.filter((place) => place.key == null && place.state !== "free");
  bays.push({ key: "unnamed", group: null, computers: unnamed.map((place, index) => ({ key: `unnamed-${index}`, row: null, place })) });
  return { bays: bays.filter((bay) => bay.computers.length), free: places.filter((place) => place.state === "free").length };
}
