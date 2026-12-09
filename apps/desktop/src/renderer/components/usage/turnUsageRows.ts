import { useEffect, useState } from "react";
import type {
  AdeTurnUsageLedgerSummary,
  AdeTurnUsageSummaryRow,
  GetTurnUsageSummaryArgs,
} from "../../../shared/types";
import { formatTurnUsageShare, turnUsageRowTokens } from "../../../shared/turnUsagePresentation";
import { focusWorkSession, openChatInWork } from "../../lib/workSessionRequests";
import { navigateToAppTarget } from "../../lib/openExternal";

export { formatTurnUsageShare, turnUsageRowTokens };

/** Turns past the long-context tier, as a share of a chat's turns, that earn the `2× ctx` mark. */
const LONG_CONTEXT_MARK_SHARE = 0.25;
/** A computer's share of the tokens worth naming beside this one. */
const MACHINE_SPLIT_MIN_SHARE = 0.05;

/** A chat's name in a usage list: its title, else what kind of chat it was. */
export function turnUsageSessionLabel(row: AdeTurnUsageSummaryRow): string {
  if (row.sessionTitle) return row.sessionTitle;
  const shortId = (row.sessionId ?? "").slice(0, 8);
  const kind = row.identityKey === "cto"
    ? "CTO chat"
    : row.isSubagent
      ? "Subagent"
      : row.surface === "automation"
        ? "Automation run"
        : row.inProject
          ? "Untitled chat"
          : "Chat in another project";
  return shortId ? `${kind} · ${shortId}` : kind;
}

export type TurnUsageSessionMark = { key: string; label: string; title: string; tone?: "warn" };

/** The role and long-context marks a usage row shows beside a chat's name. */
export function turnUsageSessionMarks(row: AdeTurnUsageSummaryRow): TurnUsageSessionMark[] {
  const marks: TurnUsageSessionMark[] = [];
  if (row.identityKey === "cto") marks.push({ key: "cto", label: "CTO", title: "A scout's own chat" });
  if (row.isSubagent) {
    const parent = row.parentSessionTitle?.trim() || null;
    const shortParent = parent && parent.length > 22 ? `${parent.slice(0, 21)}…` : parent;
    marks.push({
      key: "subagent",
      label: shortParent ? `by ${shortParent}` : "Subagent",
      title: parent ? `Started by ${parent}` : "Started by another chat",
    });
  }
  if (row.surface === "automation") marks.push({ key: "automation", label: "Automation", title: "Run by an automation" });
  const longTurns = row.longContextTurns ?? 0;
  if (row.turns > 0 && longTurns / row.turns > LONG_CONTEXT_MARK_SHARE) {
    marks.push({
      key: "long-context",
      label: "2× ctx",
      tone: "warn",
      title: `${longTurns} of ${row.turns} turns ran past the long-context tier, where input costs about twice as much`,
    });
  }
  return marks;
}

/**
 * One line naming the computers behind a provider's tokens, or null when this
 * computer did nearly all of it (nothing to explain).
 */
export function turnUsageMachineSplitLine(
  machines: AdeTurnUsageLedgerSummary["machines"],
  resolveMachineName?: (machineKey: string | null | undefined, label: string) => string,
): string | null {
  const listed = (machines ?? []).filter((machine) => machine.shareOfTokens >= MACHINE_SPLIT_MIN_SHARE);
  if (!listed.some((machine) => !machine.isLocal)) return null;
  const name = (machine: (typeof listed)[number]) => {
    const label = resolveMachineName ? resolveMachineName(machine.machineKey, machine.machineName) : machine.machineName;
    return machine.isLocal ? `${label} (this one)` : label;
  };
  const [top, ...rest] = listed;
  const head = top!.shareOfTokens >= 0.5
    ? `Mostly on ${name(top!)} (${formatTurnUsageShare(top!.shareOfTokens)})`
    : `${name(top!)} ${formatTurnUsageShare(top!.shareOfTokens)}`;
  return [head, ...rest.slice(0, 2).map((machine) => `${name(machine)} ${formatTurnUsageShare(machine.shareOfTokens)}`)].join(" · ");
}

/** Opens a chat of the current project in Work. */
export function openTurnUsageSession(row: AdeTurnUsageSummaryRow): void {
  if (!row.sessionId || !row.inProject) return;
  if (row.laneId) {
    openChatInWork({ chatSessionId: row.sessionId, laneId: row.laneId }, null);
    return;
  }
  focusWorkSession(row.sessionId, null, null);
  navigateToAppTarget({ kind: "work" });
}

/** Shared fetch hook for `usage.getTurnUsageSummary` across the provider tray and Settings → Usage. */
export function useTurnUsageSummary(
  args: GetTurnUsageSummaryArgs,
  reloadKey?: unknown,
  options?: { clearOnReload?: boolean },
): {
  canRead: boolean;
  summary: AdeTurnUsageLedgerSummary | null;
  loading: boolean;
  failed: boolean;
} {
  const canRead = typeof window.ade?.usage?.getTurnUsageSummary === "function";
  const [summary, setSummary] = useState<AdeTurnUsageLedgerSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const { days, groupBy, recent, provider, accountId, sinceMs, limit } = args;
  const clearOnReload = options?.clearOnReload === true;

  useEffect(() => {
    if (!canRead) return;
    let cancelled = false;
    if (clearOnReload) setSummary(null);
    setLoading(true);
    setFailed(false);
    void window.ade.usage.getTurnUsageSummary!({
      ...(days != null ? { days } : {}),
      ...(groupBy ? { groupBy } : {}),
      ...(recent != null ? { recent } : {}),
      ...(provider ? { provider } : {}),
      ...(accountId ? { accountId } : {}),
      ...(sinceMs != null ? { sinceMs } : {}),
      ...(limit != null ? { limit } : {}),
    })
      .then((result) => {
        if (!cancelled) setSummary(result);
      })
      .catch(() => {
        if (!cancelled) {
          setSummary(null);
          setFailed(true);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [accountId, canRead, clearOnReload, days, groupBy, limit, provider, recent, reloadKey, sinceMs]);

  return { canRead, summary, loading, failed };
}
