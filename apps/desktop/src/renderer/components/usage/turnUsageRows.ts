import { useCallback, useEffect, useState } from "react";
import type {
  AdeTurnUsageLedgerSummary,
  AdeTurnUsageSummaryRow,
  GetTurnUsageSummaryArgs,
} from "../../../shared/types";
import {
  formatTurnUsageShare,
  SCOUT_WORD,
  turnUsageRowRole,
  turnUsageRowTokens,
  turnUsageSessionKind,
  turnUsageSessionLabel,
  turnUsageSessionSubtitle,
  turnUsageTokenSplit,
} from "../../../shared/turnUsagePresentation";
import { buildDeeplink } from "../../../shared/deeplinks";
import { focusWorkSession, openChatInWork } from "../../lib/workSessionRequests";
import { navigateToAppTarget, openAdeDeeplink } from "../../lib/openExternal";
import { formatSpend, formatTokens } from "../../lib/format";
import { ensureBotsLoaded, useBotsById } from "../../state/botsStore";

export { formatTurnUsageShare, turnUsageRowTokens, turnUsageSessionKind, turnUsageSessionLabel, turnUsageSessionSubtitle };

/** Turns past the long-context tier, as a share of a chat's turns, worth a warning in the row's detail. */
const LONG_CONTEXT_MARK_SHARE = 0.25;
/** A computer's share of the tokens worth naming beside this one. */
const MACHINE_SPLIT_MIN_SHARE = 0.05;

/** The hover text for a row's numbers: its dollars, then its tokens split into fresh and cached. */
export function turnUsageRowNumbersTitle(row: AdeTurnUsageSummaryRow): string {
  const { fresh, cached } = turnUsageTokenSplit(row);
  const lines = [
    row.pricedTurns > 0 ? `${formatSpend(row.apiEquivalentUsd)} at API list prices` : "No list price for this model",
    `${formatTokens(turnUsageRowTokens(row))} tokens: ${formatTokens(fresh)} fresh, ${formatTokens(cached)} read from cache`,
    `${row.turns} ${row.turns === 1 ? "turn" : "turns"}`,
  ];
  const helpers = row.helperCalls ?? 0;
  if (helpers > 0) {
    lines.push(`${helpers} background helper ${helpers === 1 ? "call" : "calls"} (titles, suggestions, summaries)${row.helperUsd ? `: ${formatSpend(row.helperUsd)}` : ""}`);
  }
  return lines.join("\n");
}

/** One line of a usage row's expanded detail. */
export type TurnUsageRowDetail = { key: string; label: string; value: string; tone?: "warn" };

/**
 * What a usage row says when opened: who started it, what its turns cost and
 * why, its tokens and its helper calls, in words instead of marks.
 */
export function turnUsageRowDetails(row: AdeTurnUsageSummaryRow, target: Pick<TurnUsageRowTarget, "scoutName">): TurnUsageRowDetail[] {
  const details: TurnUsageRowDetail[] = [];
  const role = turnUsageRowRole(row);
  const via = row.rootSessionTitle?.trim() || row.parentSessionTitle?.trim() || null;
  if (role === "subagent" && via) details.push({ key: "via", label: "Started from", value: via });
  if (target.scoutName && (role === "subagent" || role === "chat")) details.push({ key: "scout", label: SCOUT_WORD, value: target.scoutName });
  const longTurns = row.longContextTurns ?? 0;
  const turnsText = `${row.turns} ${row.turns === 1 ? "turn" : "turns"}`;
  details.push(longTurns > 0
    ? {
        key: "turns",
        label: "Turns",
        value: `${turnsText} · ${longTurns} ran with a context past the long-context tier, where input costs about twice as much`,
        ...(row.turns > 0 && longTurns / row.turns > LONG_CONTEXT_MARK_SHARE ? { tone: "warn" as const } : {}),
      }
    : { key: "turns", label: "Turns", value: turnsText });
  const { fresh, cached } = turnUsageTokenSplit(row);
  details.push({ key: "tokens", label: "Tokens", value: `${formatTokens(fresh)} new · ${formatTokens(cached)} read from cache` });
  const helpers = row.helperCalls ?? 0;
  if (helpers > 0) {
    details.push({
      key: "helpers",
      label: "Helper calls",
      value: `${helpers} in the background (titles, suggestions, summaries)${row.helperUsd ? ` · ${formatSpend(row.helperUsd)}` : ""}`,
    });
  }
  if (row.model) details.push({ key: "model", label: "Model", value: row.model });
  return details;
}

/** Where a usage row goes when clicked, and the link it copies. */
export type TurnUsageRowTarget = {
  label: string;
  subtitle: string;
  /** The row's one-line kind for a compact list ("Subagent · acme-web"). */
  kind: string;
  /** The scout this row belongs to, when known. */
  scoutName: string | null;
  /** Whether opening the row goes to its scout's page rather than a chat. */
  opensScout: boolean;
  /** Null when nothing can open the row. */
  open: (() => void) | null;
  /** The shareable link, when one exists. */
  link: string | null;
};

/**
 * Resolves each usage row's name and click target. A scout's chat opens its
 * scout's page (its id from the ledger, else the scout whose chat it is); a
 * chat of the open project opens in Work; any other chat opens through its
 * owned link, in its own project.
 */
export function useTurnUsageRowTargets(): (row: AdeTurnUsageSummaryRow) => TurnUsageRowTarget {
  const bots = useBotsById();
  useEffect(() => {
    ensureBotsLoaded();
  }, []);
  return useCallback((row: AdeTurnUsageSummaryRow) => {
    const role = turnUsageRowRole(row);
    let scout = row.botId ? bots.get(row.botId) ?? null : null;
    if (!scout && (role === "scout" || role === "subagent" || row.projectKind === "scouts")) {
      const ids = new Set([row.sessionId, row.rootSessionId].filter(Boolean));
      for (const bot of bots.values()) {
        if (bot.status?.sessionId && ids.has(bot.status.sessionId)) {
          scout = bot;
          break;
        }
      }
    }
    const scoutName = scout?.name?.trim() || null;
    const botId = row.botId ?? scout?.id ?? null;
    const label = turnUsageSessionLabel(row, scoutName);
    const subtitle = turnUsageSessionSubtitle(row, scoutName);
    const scoutLink = botId && (role === "scout" || row.projectKind === "scouts")
      ? buildDeeplink({ kind: "bot", botId })
      : null;
    const link = scoutLink ?? row.link ?? null;
    // The project's own CTO has no scout id: its chat is on the CTO page, never in Work.
    const opensCto = !scoutLink && row.inProject === true && role === "scout";
    let open: (() => void) | null = null;
    if (scoutLink) open = () => openAdeDeeplink(scoutLink);
    else if (opensCto) open = () => navigateToAppTarget({ kind: "route", route: "/cto" });
    else if (row.inProject && row.sessionId) open = () => openTurnUsageSession(row);
    else if (row.link) {
      const owned = row.link;
      open = () => openAdeDeeplink(owned);
    }
    return { label, subtitle, kind: turnUsageSessionKind(row), scoutName, opensScout: scoutLink != null || opensCto, open, link };
  }, [bots]);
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
