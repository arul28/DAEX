import { laneDisplayName, sessionLaneDisplayName } from "../../../shared/laneDisplayName";
import { resolveLaneAccentColor } from "../../../shared/laneColorPalette";
import { machineNameForBinding } from "../../../shared/machineIdentity";
import { isNativeSubagentCopy } from "../../../shared/cloudSavedChats";
import { unwrapParentSessionId } from "../../../shared/sessionSpawnNesting";
import type { LaneSummary, OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { isHiddenFromWork } from "../../../shared/types/sessions";
import {
  adeCloudInstanceIdForMachine, adeCloudLaneComputerForMachine, adeCloudLaneIndexReadAtMs,
  type AdeCloudLaneComputer,
} from "../../state/adeCloudLaneIndex";
import { savedTerminalSession } from "../../state/cloudSavedTerminals";
import { isCloudChatPin, savedChatSession } from "../../state/cloudSavedChats";
import {
  cloudComputerGone, cloudMachineKeyAtRest, currentSavedChatsAccountGeneration, machineOnline,
} from "../../state/cloudSavedChatsSync";
import type { LeadCrossMachineSlice } from "./leadApi";

export type LeadRowChat = { session: TerminalSessionSummary; role: "lead" | "crew" | "other" };
export const parentOf = (session: TerminalSessionSummary) => unwrapParentSessionId(session.orchestrationParentSessionId);
export const isTerminal = ({ session }: LeadRowChat) => !session.toolType || session.toolType === "shell";

export type LeadSource = {
  pin: OpenProjectBinding;
  name: string;
  lanes: readonly LaneSummary[];
  sessions: readonly TerminalSessionSummary[];
  state: "live" | "asleep" | "gone" | "off" | "unavailable";
  cloud: AdeCloudLaneComputer | null;
  savedKey: string | null;
  generation: number;
};

export type LeadLaneRow = {
  key: string;
  laneId: string;
  laneName: string;
  branchRef: string | null;
  source: LeadSource;
  own: boolean;
  kind: "lane" | "cloud" | "chats" | "unknown";
  mark: Pick<LaneSummary, "emoji" | "icon"> & { color: string | null };
  chats: LeadRowChat[];
};

function sourceOf(pin: OpenProjectBinding, lanes: readonly LaneSummary[], sessions: readonly TerminalSessionSummary[], name?: string): LeadSource {
  const remote = pin.kind === "remote" ? pin : null;
  const cloud = remote && adeCloudLaneComputerForMachine(remote);
  const savedKey = cloudMachineKeyAtRest(pin);
  const asleep = cloud?.state === "asleep" || cloud?.state === "stopped";
  const connected = !remote || (!savedKey && machineOnline(remote.targetId));
  const cloudPin = remote && (isCloudChatPin(pin) || adeCloudInstanceIdForMachine(remote));
  const state = cloudComputerGone(pin) ? "gone"
    : asleep && adeCloudLaneIndexReadAtMs() != null ? "asleep"
    : cloudPin && (!connected || !cloud || cloud.state !== "running") ? "unavailable"
    : connected ? "live" : "off";
  return {
    pin, lanes, sessions, cloud, state, savedKey,
    name: name || machineNameForBinding(pin),
    generation: currentSavedChatsAccountGeneration(),
  };
}

/** One read per project binding. A second checkout on the same machine has its own roster. */
export function leadSources(
  tab: OpenProjectBinding | null,
  lanes: readonly LaneSummary[],
  sessions: readonly TerminalSessionSummary[],
  slices: Readonly<Record<string, LeadCrossMachineSlice>>,
): LeadSource[] {
  const byPin = new Map<string, LeadSource>();
  if (tab) byPin.set(tab.key, sourceOf(tab, lanes, sessions));
  for (const slice of Object.values(slices)) {
    if (!slice.binding || byPin.has(slice.binding.key)) continue;
    byPin.set(slice.binding.key, sourceOf(slice.binding, slice.lanes, slice.sessions, slice.machineName));
  }
  // During a wake the same computer can have both a saved pin and a real connection.
  const sources = [...byPin.values()];
  const live = new Set(sources.flatMap((source) => source.cloud && source.state === "live" ? [source.cloud.instanceId] : []));
  return sources.filter((source) => !source.cloud || source.state === "live" || !live.has(source.cloud.instanceId));
}

export function requireSource(source: LeadSource, now: readonly LeadSource[]): LeadSource {
  const current = now.find((entry) => entry.pin.key === source.pin.key);
  if (!current || current.pin.kind !== source.pin.kind
    || (current.pin.kind === "remote" && source.pin.kind === "remote" &&
      (current.pin.targetId !== source.pin.targetId || current.pin.projectId !== source.pin.projectId))
    || current.pin.rootPath !== source.pin.rootPath
    || source.generation !== current.generation || current.state !== source.state
    || current.cloud?.instanceId !== source.cloud?.instanceId || current.cloud?.laneId !== source.cloud?.laneId
    || current.savedKey !== source.savedKey || current.state === "unavailable" || current.state === "off") {
    throw new Error(`Can't verify ${source.name}. Check its connection and reopen Delete Lead.`);
  }
  return current;
}

export async function withinCheck<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("The computer didn't answer. Try again.")), 15_000);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

/** Saved rows are read from the account only. Never send a session list to a resting pin. */
async function readSessions(source: LeadSource): Promise<TerminalSessionSummary[]> {
  if (source.state === "live") {
    return window.ade.sessions.list({ limit: null, includeArchived: true }, source.pin, { authoritative: true });
  }
  const machineKey = source.savedKey ?? source.cloud?.machineKey;
  if (!machineKey) throw new Error(`Can't verify the saved chats on ${source.name}.`);
  const sessions: TerminalSessionSummary[] = [];
  const readPages = async (page: (cursor: string | null) => Promise<string | null>) => {
    const cursors = new Set<string>();
    for (let cursor = await page(null); cursor; cursor = await page(cursor)) {
      if (cursors.has(cursor)) throw new Error(`Couldn't finish reading saved chats on ${source.name}.`);
      cursors.add(cursor);
    }
  };
  await Promise.all([
    readPages(async (cursor) => {
      const page = await window.ade.cloud?.savedChats?.list({ machineKey, cursor });
      if (!page) throw new Error(`Can't read the saved chats on ${source.name}.`);
      for (const chat of page.chats) {
        if (chat.machineKey === machineKey && !isNativeSubagentCopy(chat)) sessions.push(savedChatSession(chat, source.state === "gone", true));
      }
      return page.nextCursor;
    }),
    readPages(async (cursor) => {
      const page = await window.ade.adeCloud?.savedSessions({ machineKey, cursor });
      if (!page) throw new Error(`Can't read saved terminals on ${source.name}.`);
      for (const item of page.sessions) if (item.machineKey === machineKey) sessions.push(savedTerminalSession(item));
      return page.nextCursor;
    }),
  ]);
  return sessions;
}

// Web coalesces concurrent list calls. A check must never join an earlier
// attempt's pending answer, including one our deadline already rejected.
const pending = new Map<string, Promise<TerminalSessionSummary[]>>();

export async function readLeadSource(source: LeadSource, current: () => readonly LeadSource[]) {
  requireSource(source, current());
  const key = source.pin.key;
  while (pending.has(key)) {
    await withinCheck(pending.get(key)!.catch(() => undefined));
    requireSource(source, current());
  }
  const request = readSessions(source);
  pending.set(key, request);
  const forget = () => { if (pending.get(key) === request) pending.delete(key); };
  void request.then(forget, forget);
  const answer = await withinCheck(request);
  const now = requireSource(source, current());
  // A live row can arrive while the list is in flight. Include it in the review,
  // but only the owning computer's answer can authorize an individual deletion.
  const sessions = new Map(now.sessions.map((session) => [session.id, session]));
  for (const session of answer) sessions.set(session.id, session);
  return { answer, source: { ...source, sessions: [...sessions.values()] } };
}

/** Follow only subagent edges. A chat taken over by a person starts another family. */
function descendantsOf(id: string, sources: readonly LeadSource[]): Set<string> {
  const children = new Map<string, string[]>();
  for (const { sessions } of sources) for (const session of sessions) {
    const parent = parentOf(session);
    if (!parent || session.spawnKind !== "subagent") continue;
    const list = children.get(parent);
    if (list) list.push(session.id);
    else children.set(parent, [session.id]);
  }
  const found = new Set<string>();
  const next = [id];
  while (next.length) {
    for (const child of children.get(next.pop()!) ?? []) {
      if (found.has(child)) continue;
      found.add(child);
      next.push(child);
    }
  }
  return found;
}

function visible(session: TerminalSessionSummary) {
  return !isHiddenFromWork(session) && (!session.chatSessionId || session.chatSessionId === session.id);
}

/** Keep the Lead's own lane. A cloud deletion encompasses the whole computer. */
export function buildLeadLaneRows(lead: TerminalSessionSummary, leadPin: OpenProjectBinding, sources: readonly LeadSource[]) {
  const crew = descendantsOf(lead.id, sources);
  const rows: LeadLaneRow[] = [];
  for (const source of sources) {
    const ownComputer = source.pin.key === leadPin.key;
    const groups = new Map<string, TerminalSessionSummary[]>();
    const whole = !ownComputer && source.cloud && source.state !== "gone"
      && !source.lanes.some((lane) => lane.id === source.cloud?.laneId && lane.laneType === "primary")
      && source.sessions.some((s) => crew.has(s.id) && s.laneId === source.cloud?.laneId);
    if (ownComputer) groups.set(lead.laneId, [lead]);
    for (const session of source.sessions) {
      if (session.id === lead.id || !visible(session)) continue;
      const laneId = whole ? source.cloud!.laneId : session.laneId;
      const group = groups.get(laneId);
      if (group) group.push(session);
      else groups.set(laneId, [session]);
    }
    for (const [laneId, group] of groups) {
      const own = ownComputer && laneId === lead.laneId;
      const helpers = group.filter((s) => crew.has(s.id));
      if (!own && !helpers.length) continue;
      const lane = source.lanes.find((item) => item.id === laneId);
      const first = group[0]!;
      const primary = (lane?.laneType ?? first.laneType) === "primary" && !whole;
      const kind = own || primary || source.state === "gone" ? "chats"
        : whole ? "cloud" : source.cloud || !lane ? "unknown" : "lane";
      const chats = group.flatMap((session): LeadRowChat[] => {
        const role = session.id === lead.id ? "lead" : crew.has(session.id) ? "crew" : "other";
        if (role === "other" && kind !== "lane" && kind !== "cloud") return [];
        return [{ session, role }];
      });
      rows.push({
        key: JSON.stringify([source.pin.key, laneId]),
        laneId, own, source, kind, chats,
        laneName: lane ? laneDisplayName(lane) : whole ? source.cloud!.laneName : sessionLaneDisplayName(first),
        branchRef: lane?.branchRef || null,
        mark: { emoji: lane?.emoji, icon: lane?.icon ?? null, color: resolveLaneAccentColor(lane ?? { laneType: first.laneType }) },
      });
    }
  }
  return rows.sort((a, b) => Number(b.own) - Number(a.own));
}
