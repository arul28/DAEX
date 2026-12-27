import { useEffect, useState } from "react";
import { laneDisplayName, sessionLaneDisplayName } from "../../../shared/laneDisplayName";
import { unwrapParentSessionId } from "../../../shared/sessionSpawnNesting";
import type { LaneSummary, OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { listSessionsCached } from "../../lib/sessionListCache";
import { primarySessionLabel } from "../../lib/sessions";
import type { AdeCloudLaneComputer } from "../../state/adeCloudLaneIndex";
import { cloudMachineKeyAtRest } from "../../state/cloudSavedChatsSync";
import { cloudLaneComputerOfLane } from "../cloudLane/cloudLaneActions";
import type { LeadManagedChildEntry } from "./leadApi";

/** One place the Lead has chats in: a lane, or a DAEX Cloud lane with its computer. */
export type LeadLaneRow = {
  key: string;
  laneId: string;
  laneName: string;
  branchRef: string | null;
  binding: OpenProjectBinding | null;
  machineName: string | null;
  /** The Lead's chats in it. */
  threads: readonly TerminalSessionSummary[];
  /**
   * Only a known `lane` or `cloud` lane that is neither the main checkout nor
   * the Lead's own may go; `unknown` can only be let go of.
   */
  kind: "lane" | "cloud" | "main_checkout" | "lead_lane" | "unknown";
  /** `asleep`: the account says that its computer is off, not only out of reach. */
  cloud: { instanceId: string; origin: string | null; asleep: boolean } | null;
};

/** One row per lane, or per cloud computer: what is done to it is done once, for all its chats. */
export function buildLeadLaneRows({ leadLaneId, children, cloudComputers }: {
  leadLaneId: string;
  children: readonly LeadManagedChildEntry[];
  cloudComputers: readonly AdeCloudLaneComputer[];
}): LeadLaneRow[] {
  const byKey = new Map<string, LeadLaneRow & { threads: TerminalSessionSummary[] }>();
  for (const { session, lane, binding, machineId, machineName } of children) {
    const cloudRef = cloudLaneComputerOfLane(binding, session.laneId, cloudComputers);
    const key = cloudRef ? `cloud:${cloudRef.instanceId}` : `${machineId ?? "local"}:${session.laneId}`;
    const known = byKey.get(key);
    if (known) {
      known.threads.push(session);
      continue;
    }
    const computer = cloudRef ? cloudComputers.find((entry) => entry.instanceId === cloudRef.instanceId) : null;
    byKey.set(key, {
      key,
      laneId: session.laneId,
      laneName: lane ? laneDisplayName(lane) : sessionLaneDisplayName(session),
      branchRef: lane?.branchRef ?? null,
      binding,
      machineName,
      threads: [session],
      kind: rowKind(session, lane, leadLaneId, cloudRef != null),
      cloud: cloudRef
        ? {
            instanceId: cloudRef.instanceId,
            origin: computer?.projectOrigin ?? null,
            asleep: computer?.state === "asleep" || computer?.state === "stopped",
          }
        : null,
    });
  }
  return [...byKey.values()];
}

function rowKind(
  session: TerminalSessionSummary,
  lane: LaneSummary | null,
  leadLaneId: string,
  isCloud: boolean,
): LeadLaneRow["kind"] {
  if (session.laneId === leadLaneId) return "lead_lane";
  if ((lane?.laneType ?? session.laneType) === "primary") return "main_checkout";
  if (isCloud) return "cloud";
  return lane ? "lane" : "unknown";
}

/** Who else uses a lane. `chatsRead` false: its computer didn't list its chats, so this window may know only some. */
type LeadLaneUse = { user: string | null; chatsRead: boolean };

/** Who else uses a lane, in one line; null when it is the Lead's alone. `known`: the sessions that can name another Lead. */
function usedByOthers(
  sessions: readonly TerminalSessionSummary[],
  leadSessionId: string,
  threads: readonly TerminalSessionSummary[],
  known: readonly TerminalSessionSummary[],
): string | null {
  const crew = new Set([leadSessionId, ...threads.map((thread) => thread.id)]);
  const parentOf = (session: TerminalSessionSummary) => unwrapParentSessionId(session.orchestrationParentSessionId);
  // A thread's own subagents and shells are the crew's too, at any depth.
  for (let grew = true; grew;) {
    grew = false;
    for (const session of sessions) {
      const owner = session.chatSessionId?.trim() || parentOf(session);
      if (!owner || crew.has(session.id) || !crew.has(owner)) continue;
      crew.add(session.id);
      grew = true;
    }
  }
  // A shell that ended uses nothing.
  const others = sessions.filter((session) => !crew.has(session.id) && !(session.toolType === "shell" && session.status !== "running"));
  if (!others.length) return null;
  const leads = new Map([...known, ...sessions].flatMap((session) => (session.lead ? [[session.id, session] as const] : [])));
  for (const session of others) {
    const lead = leads.get(session.id) ?? leads.get(parentOf(session) ?? "");
    if (lead) return `Also used by the Lead ${primarySessionLabel(lead)}.`;
  }
  return `Also used by ${primarySessionLabel(others[0]!)}${others.length > 1 ? ` and ${others.length - 1} more` : ""}.`;
}

/**
 * Who else uses each lane that could go: read once per lane while the dialog
 * is open, from the lane's own computer, because the lists on screen leave out
 * archived and older settled chats. A sleeping computer is not woken for it:
 * the sessions this window knows answer. `undefined` while it is read.
 */
export function useLeadLaneUsers(
  leadSessionId: string,
  rows: readonly LeadLaneRow[],
  known: readonly TerminalSessionSummary[],
): Readonly<Record<string, LeadLaneUse>> {
  const [users, setUsers] = useState<Record<string, LeadLaneUse>>({});
  const mayGo = rows.filter((row) => row.kind === "lane" || row.kind === "cloud");
  // The threads belong to the key: one that joins the lane is not an outsider.
  const keys = mayGo.map((row) => `${row.key}:${row.threads.map((thread) => thread.id).join(",")}`).join("|");
  useEffect(() => {
    let cancelled = false;
    // An answer from before the chats changed is no answer: the lane shows as checking until it is read again.
    setUsers({});
    const settle = (key: string, user: string | null, chatsRead: boolean) => {
      if (!cancelled) setUsers((all) => ({ ...all, [key]: { user, chatsRead } }));
    };
    for (const { key, laneId, binding, threads } of mayGo) {
      const from = (sessions: readonly TerminalSessionSummary[]) => usedByOthers(sessions, leadSessionId, threads, known);
      if (!binding) settle(key, "Its computer isn't connected, so who else uses it is unknown.", false);
      else if (cloudMachineKeyAtRest(binding)) settle(key, from(known.filter((session) => session.laneId === laneId)), false);
      else {
        listSessionsCached({ laneId, limit: null }, { force: true }, binding)
          .then((sessions) => settle(key, from(sessions), true))
          .catch((error) => {
            console.warn("[leads] checking who else uses a lane failed", error);
            settle(key, "Couldn't check who else uses it.", false);
          });
      }
    }
    return () => {
      cancelled = true;
    };
    // `rows` and `known` are rebuilt on every session update; `keys` says when the lanes changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keys, leadSessionId]);
  return users;
}
