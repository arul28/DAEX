import { useEffect, useMemo, useState } from "react";
import type { CloudLaneWorkState } from "../../../shared/cloudLaneLife";
import { laneDisplayName, sessionLaneDisplayName } from "../../../shared/laneDisplayName";
import { subagentKeepsParentBusy, unwrapParentSessionId } from "../../../shared/sessionSpawnNesting";
import type { LaneSummary, OpenProjectBinding, PrSummary, TerminalSessionSummary } from "../../../shared/types";
import { listSessionsCached } from "../../lib/sessionListCache";
import { canonicalInputFromSummary, sessionStatusBucket } from "../../lib/terminalAttention";
import type { AdeCloudLaneComputer } from "../../state/adeCloudLaneIndex";
import { cloudLaneComputerOfLane, cloudLaneWorkState } from "../cloudLane/cloudLaneActions";
import { boundMachineLanePrs, lanePrsForMachine } from "../terminals/useLanePrs";
import type { LeadManagedChildEntry } from "./leadApi";

export type LeadCleanupAction =
  | "release"
  | "delete_chats"
  | "archive_lane"
  | "delete_lane"
  | "sleep_cloud"
  | "delete_cloud";

export type LeadCleanupRow = {
  key: string;
  laneId: string;
  laneName: string;
  binding: OpenProjectBinding | null;
  machineName: string | null;
  /** The Lead's threads in this lane, or on this cloud computer. */
  threads: readonly TerminalSessionSummary[];
  /**
   * What happens to the place itself. Only a known `lane` that is neither the
   * main checkout nor the Lead's own may go; `unknown` can only be let go of.
   */
  kind: "lane" | "cloud" | "main_checkout" | "lead_lane" | "unknown";
  isDirty: boolean;
  isMerged: boolean;
  cloud: { instanceId: string; awake: boolean } | null;
};

/** One row per lane, or per cloud computer: what is done to it is done once, for all its threads. */
export function buildLeadCleanupRows({
  leadLaneId,
  children,
  cloudComputers,
  prsByLaneId,
}: {
  leadLaneId: string;
  children: readonly LeadManagedChildEntry[];
  cloudComputers: readonly AdeCloudLaneComputer[];
  prsByLaneId: Map<string, PrSummary[]>;
}): LeadCleanupRow[] {
  const byKey = new Map<string, LeadCleanupRow & { threads: TerminalSessionSummary[] }>();
  for (const { session, lane, binding, machineId, machineName } of children) {
    const cloudRef = cloudLaneComputerOfLane(binding, session.laneId, cloudComputers);
    const key = cloudRef ? `cloud:${cloudRef.instanceId}` : `${machineId ?? "local"}:${session.laneId}`;
    const known = byKey.get(key);
    if (known) {
      known.threads.push(session);
      continue;
    }
    const prs = machineId
      ? lanePrsForMachine(prsByLaneId, machineId, session.laneId)
      : boundMachineLanePrs(prsByLaneId, session.laneId);
    byKey.set(key, {
      key,
      laneId: session.laneId,
      laneName: lane ? laneDisplayName(lane) : sessionLaneDisplayName(session),
      binding,
      machineName,
      threads: [session],
      kind: rowKind(session, lane, leadLaneId, cloudRef != null),
      // A lane that never said is not clean.
      isDirty: lane?.status?.dirty !== false,
      isMerged: prs.some((pr) => pr.state === "merged") && prs.every((pr) => pr.state === "merged" || pr.state === "closed"),
      cloud: cloudRef
        ? {
            instanceId: cloudRef.instanceId,
            awake: cloudComputers.some((computer) => computer.instanceId === cloudRef.instanceId && computer.state === "running"),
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
): LeadCleanupRow["kind"] {
  if (session.laneId === leadLaneId) return "lead_lane";
  if ((lane?.laneType ?? session.laneType) === "primary") return "main_checkout";
  if (isCloud) return "cloud";
  return lane ? "lane" : "unknown";
}

export function leadCleanupActions(row: LeadCleanupRow): readonly LeadCleanupAction[] {
  switch (row.kind) {
    case "cloud":
      return row.cloud?.awake ? ["release", "sleep_cloud", "delete_cloud"] : ["release", "delete_cloud"];
    case "lane":
      return ["release", "archive_lane", "delete_lane"];
    case "main_checkout":
    case "lead_lane":
      return ["release", "delete_chats"];
    default:
      return ["release"];
  }
}

/** What the lane's own machine says is in it. The lists on screen leave out archived and older settled chats. */
export type LeadLaneCheck =
  | { state: "checking" | "failed" }
  | { state: "known"; running: number; outsiders: number };

/** Offered already picked only for work that is over: merged, clean, quiet, and the Lead's alone. */
export function laneIsFinished(row: LeadCleanupRow, check: LeadLaneCheck | undefined): boolean {
  return row.kind === "lane" && row.isMerged && !row.isDirty
    && check?.state === "known" && check.running === 0 && check.outsiders === 0;
}

function checkLane(
  sessions: readonly TerminalSessionSummary[],
  leadSessionId: string,
  threads: readonly TerminalSessionSummary[],
  nowMs: number,
): LeadLaneCheck {
  const crew = new Set([leadSessionId, ...threads.map((thread) => thread.id)]);
  const ownerOf = (session: TerminalSessionSummary) =>
    session.chatSessionId?.trim() || unwrapParentSessionId(session.orchestrationParentSessionId);
  // A thread's own subagents and shells are the crew's too, at any depth.
  for (let grew = true; grew;) {
    grew = false;
    for (const session of sessions) {
      const owner = ownerOf(session);
      if (!owner || crew.has(session.id) || !crew.has(owner)) continue;
      crew.add(session.id);
      grew = true;
    }
  }
  return {
    state: "known",
    outsiders: sessions.filter((session) => !crew.has(session.id)).length,
    running: sessions.filter((session) =>
      !session.chatSessionId
      && (subagentKeepsParentBusy(session, nowMs) || sessionStatusBucket(canonicalInputFromSummary(session, nowMs)) === "running"),
    ).length,
  };
}

/** Reads, once per lane while the dialog is open, what is in each lane that could be deleted. */
export function useLeadLaneChecks(
  leadSessionId: string,
  rows: readonly LeadCleanupRow[],
): Readonly<Record<string, LeadLaneCheck>> {
  const [checks, setChecks] = useState<Record<string, LeadLaneCheck>>({});
  // The threads belong to the key: one that joins the lane is not an outsider.
  const keys = rows.filter((row) => row.kind === "lane")
    .map((row) => `${row.key}:${row.threads.map((thread) => thread.id).join(",")}`).join("|");
  useEffect(() => {
    let cancelled = false;
    for (const row of rows) {
      if (row.kind !== "lane") continue;
      const settle = (check: LeadLaneCheck) => {
        if (!cancelled) setChecks((prev) => ({ ...prev, [row.key]: check }));
      };
      settle({ state: "checking" });
      if (!row.binding) {
        settle({ state: "failed" });
        continue;
      }
      listSessionsCached({ laneId: row.laneId, limit: null }, { force: true }, row.binding)
        .then((sessions) => settle(checkLane(sessions, leadSessionId, row.threads, Date.now())))
        .catch(() => settle({ state: "failed" }));
    }
    return () => {
      cancelled = true;
    };
    // `rows` is rebuilt on every session update; `keys` says when the lanes changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keys, leadSessionId]);
  return checks;
}

export type LeadCloudCheck = CloudLaneWorkState | "checking" | "failed";

/** Whether each cloud computer holds work that is not on GitHub. Never wakes one. */
export function useLeadCloudChecks(rows: readonly LeadCleanupRow[]): Readonly<Record<string, LeadCloudCheck>> {
  const [checks, setChecks] = useState<Record<string, LeadCloudCheck>>({});
  const ids = rows.flatMap((row) => (row.kind === "cloud" && row.cloud ? [row.cloud.instanceId] : [])).join("|");
  const instanceIds = useMemo(() => ids.split("|").filter(Boolean), [ids]);
  useEffect(() => {
    let cancelled = false;
    for (const instanceId of instanceIds) {
      const settle = (check: LeadCloudCheck) => {
        if (!cancelled) setChecks((prev) => ({ ...prev, [instanceId]: check }));
      };
      settle("checking");
      cloudLaneWorkState(instanceId).then(settle, () => settle("failed"));
    }
    return () => {
      cancelled = true;
    };
  }, [instanceIds]);
  return checks;
}
