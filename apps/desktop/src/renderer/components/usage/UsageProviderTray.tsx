import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { ArrowClockwise, GearSix } from "@phosphor-icons/react";
import type {
  AdeTurnUsageLedgerSummary,
  AdeTurnUsageSummaryRow,
  AiProviderConnectionStatus,
  UsageProvider,
  UsageProviderStatus,
  UsageSnapshot,
  UsageWindow,
} from "../../../shared/types";
import { usageProviderAccountUrl } from "../../../shared/types";
import { BRAND } from "../../../shared/brand";
import type { ThemeId } from "../../state/appStore";
import { cn } from "../ui/cn";
import { Banner } from "../ui/notice";
import { providerColor } from "./providerColors";
import { ProviderMark, UsageAccountRow } from "./UsageAccountRow";
import { USAGE_NUMERIC_CLASS, USAGE_TEXT } from "./usageDesign";
import {
  type AccountLimitRow,
  type UsageAccountView,
  buildAccountRows,
} from "./usageLimitModel";
import { humanizeProvider } from "./usageProviderNames";
import { openProviderSettings, providerSourceLine } from "./UsageProviderTile";
import type { UsageRefreshOutcome } from "./useUsageSnapshot";
import { formatUpdatedAge } from "./usageWindowFormat";
import { formatTokens } from "../../lib/format";
import { focusWorkSession, openChatInWork } from "../../lib/workSessionRequests";
import { navigateToAppTarget } from "../../lib/openExternal";

const STALE_READING_MS = 10 * 60_000;

function providerFreshness(
  status: UsageProviderStatus | null,
  accounts: readonly UsageAccountView[],
  provider: UsageProvider,
  nowMs: number,
): string | null {
  let at = Date.parse(status?.updatedAt ?? status?.lastSuccessAt ?? "");
  for (const account of accounts) {
    if (account.provider !== provider) continue;
    for (const machine of account.machines) {
      const checkedAt = Date.parse(machine.checkedAt ?? "");
      if (Number.isFinite(checkedAt) && !(checkedAt <= at)) at = checkedAt;
    }
  }
  if (!Number.isFinite(at) || nowMs - at < STALE_READING_MS) return null;
  return `Updated ${formatUpdatedAge(new Date(at).toISOString(), nowMs)}`;
}

function retryBlockedForMs(status: UsageProviderStatus, nowMs: number): number {
  if (status.errorKind !== "rate_limited") return 0;
  if (!status.nextRetryAt) return 0;
  const at = Date.parse(status.nextRetryAt);
  if (!Number.isFinite(at)) return 0;
  return Math.max(0, at - nowMs);
}

function formatWaitShort(ms: number): string {
  const minutes = Math.ceil(ms / 60_000);
  if (minutes <= 1) return "under a minute";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.ceil(minutes / 60);
  return `${hours}h`;
}

function ProviderStatusNotice({
  provider,
  status,
  hasReadings,
  nowMs,
  onRetry,
  onReconnect,
  onDismiss,
}: {
  provider: UsageProvider;
  status: UsageProviderStatus;
  hasReadings: boolean;
  nowMs: number;
  onRetry: () => Promise<UsageRefreshOutcome>;
  onReconnect: () => void;
  onDismiss: () => void;
}) {
  const [phase, setPhase] = useState<"idle" | "pending" | "failed" | "succeeded">("idle");
  const [failureDetail, setFailureDetail] = useState<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (phase !== "failed" && phase !== "succeeded") return;
    const timer = window.setTimeout(() => {
      if (mountedRef.current) setPhase("idle");
    }, 6_000);
    return () => window.clearTimeout(timer);
  }, [phase]);

  const unauthed = status.state === "unauthed";
  const blockedForMs = retryBlockedForMs(status, nowMs);
  const blocked = !unauthed && blockedForMs > 0;

  const message = status.message
    ?? (unauthed
      ? "Sign-in needed to read this provider's limits."
      : "Couldn't refresh this provider.");

  const handleRetry = useCallback(async () => {
    setPhase("pending");
    setFailureDetail(null);
    const outcome = await onRetry();
    if (!mountedRef.current) return;
    if (outcome.ok) {
      setPhase("succeeded");
    } else {
      setFailureDetail(outcome.error);
      setPhase("failed");
    }
  }, [onRetry]);

  const actionLabel = unauthed
    ? "Reconnect"
    : phase === "pending"
      ? "Retrying"
      : "Retry";

  const failureLine = !unauthed && !blocked && phase === "failed"
    ? (failureDetail && failureDetail !== message
      ? `Still failing: ${failureDetail}`
      : "Tried again just now — still failing.")
    : undefined;

  const outcomeLine = blocked ? (
    <span className={cn(USAGE_TEXT.detail, "text-muted-fg")}>
      Retries again in {formatWaitShort(blockedForMs)}.
    </span>
  ) : phase === "succeeded" ? (
    <span className={cn(USAGE_TEXT.detail, "text-muted-fg")}>Refreshed.</span>
  ) : undefined;

  return (
    <Banner
      layout="inline"
      model={{
        id: `usage-provider-status:${provider}:${status.state}`,
        tone: "warning",
        title: message,
        detail: hasReadings ? (
          <>
            Figures below are the last good reading, from{" "}
            {formatUpdatedAge(status.lastSuccessAt ?? status.updatedAt, nowMs)}.
          </>
        ) : undefined,
        actions: [
          unauthed
            ? {
                label: actionLabel,
                icon: <GearSix size={11} />,
                onClick: onReconnect,
              }
            : {
                label: actionLabel,
                icon: <ArrowClockwise size={11} />,
                onClick: () => void handleRetry(),
                busy: phase === "pending",
                disabled: blocked,
                title: blocked ? "Rate-limited — the next attempt runs on its own" : undefined,
              },
        ],
        dismiss: { onDismiss, title: "Dismiss until you open usage again", label: "Dismiss this warning" },
        extra: outcomeLine,
        error: failureLine,
      }}
    />
  );
}

function NoticeRow({
  message,
  actionLabel,
  onAction,
}: {
  message: string;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <Banner
      layout="inline"
      model={{
        id: `usage-notice:${message}`,
        tone: "neutral",
        title: message,
        actions: actionLabel && onAction
          ? [{ label: actionLabel, onClick: onAction }]
          : undefined,
      }}
    />
  );
}

function renderEmptyTrayFooter(
  dim: boolean,
  hasStatusNotice: boolean,
  dismissed: boolean,
  status: UsageProviderStatus | null,
  onReconnect: () => void,
) {
  if (dim) {
    if (hasStatusNotice || (dismissed && status && status.state !== "ok")) return null;
    return (
      <NoticeRow
        message={status?.message ?? "Not signed in"}
        actionLabel="Reconnect"
        onAction={onReconnect}
      />
    );
  }
  if (status?.state === "error") {
    if (hasStatusNotice) return null;
    return (
      <div className="usage-footnote px-1.5">
        {status.message ?? "Couldn't reach this provider — retrying"}
      </div>
    );
  }
  return <div className="usage-footnote px-1.5">Waiting for the first reading</div>;
}

// ---------------------------------------------------------------------------
// Where the usage went (shared with Settings → Usage)
// ---------------------------------------------------------------------------

/** Turns past the long-context tier, as a share of a chat's turns, that earn the `2× ctx` mark. */
const LONG_CONTEXT_MARK_SHARE = 0.25;
/** A computer's share of the tokens worth naming beside this one. */
const MACHINE_SPLIT_MIN_SHARE = 0.05;

export function turnUsageRowTotalTokens(row: Pick<AdeTurnUsageSummaryRow, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens">): number {
  return row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheWriteTokens;
}

export function formatUsageShare(share: number | null | undefined): string {
  const value = Number.isFinite(share) ? Math.max(0, Math.min(1, share!)) : 0;
  if (value > 0 && value < 0.01) return "<1%";
  return `${Math.round(value * 100)}%`;
}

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
  if (row.isSubagent) marks.push({ key: "subagent", label: "Subagent", title: "Started by another chat" });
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
export function turnUsageMachineSplitLine(machines: AdeTurnUsageLedgerSummary["machines"]): string | null {
  const listed = (machines ?? []).filter((machine) => machine.shareOfTokens >= MACHINE_SPLIT_MIN_SHARE);
  if (!listed.some((machine) => !machine.isLocal)) return null;
  const name = (machine: (typeof listed)[number]) => (machine.isLocal ? `${machine.machineName} (this one)` : machine.machineName);
  const [top, ...rest] = listed;
  const head = top!.shareOfTokens >= 0.5
    ? `Mostly on ${name(top!)} (${formatUsageShare(top!.shareOfTokens)})`
    : `${name(top!)} ${formatUsageShare(top!.shareOfTokens)}`;
  return [head, ...rest.slice(0, 2).map((machine) => `${name(machine)} ${formatUsageShare(machine.shareOfTokens)}`)].join(" · ");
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

const TRAY_TOP_SESSIONS = 4;

/**
 * The tray's "Top usage · 7d": which computers and which chats used this
 * provider. Read once when the tray opens, never on a collapsed popover.
 */
function ProviderUsageAttribution({ provider, onNavigate }: { provider: UsageProvider; onNavigate?: () => void }) {
  const canRead = typeof window.ade?.usage?.getTurnUsageSummary === "function";
  const [summary, setSummary] = useState<AdeTurnUsageLedgerSummary | null>(null);
  useEffect(() => {
    if (!canRead) return;
    let cancelled = false;
    window.ade.usage.getTurnUsageSummary!({ provider, days: 7, groupBy: "session", limit: TRAY_TOP_SESSIONS + 1 })
      .then((result) => {
        if (!cancelled) setSummary(result);
      })
      .catch(() => {
        if (!cancelled) setSummary(null);
      });
    return () => {
      cancelled = true;
    };
  }, [canRead, provider]);

  if (!summary?.available) return null;
  const machineLine = turnUsageMachineSplitLine(summary.machines);
  const rows = summary.rows.filter((row) => row.turns > 0).slice(0, TRAY_TOP_SESSIONS);
  if (!machineLine && rows.length === 0) return null;
  return (
    <div className="mx-1.5 mt-1 flex min-w-0 flex-col gap-px border-t border-[color:var(--kit-rule)] pt-1.5" data-usage-attribution={provider}>
      <div className="flex min-w-0 items-baseline gap-2 px-1.5">
        <span className={cn(USAGE_TEXT.micro, "font-medium text-fg")}>Top usage · 7d</span>
        {machineLine ? (
          <span className="min-w-0 truncate text-[10.5px] text-[color:var(--kit-text-3)]" title={machineLine}>{machineLine}</span>
        ) : null}
      </div>
      {rows.length === 0 ? (
        <div className="usage-footnote px-1.5">No {BRAND.NAME} chats on this computer used {humanizeProvider(provider)} in the last 7 days.</div>
      ) : rows.map((row) => {
        const label = turnUsageSessionLabel(row);
        const openable = Boolean(row.inProject && row.sessionId);
        const content = (
          <>
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="min-w-0 truncate text-[11.5px] text-fg">{label}</span>
              {turnUsageSessionMarks(row).map((mark) => (
                <span key={mark.key} className="kit-tag flex-none" data-tone={mark.tone} title={mark.title}>{mark.label}</span>
              ))}
            </span>
            <span className={cn(USAGE_NUMERIC_CLASS, "flex-none text-right text-[10.5px] text-[color:var(--kit-text-3)]")}>
              {row.turns} {row.turns === 1 ? "turn" : "turns"}
            </span>
            <span className={cn(USAGE_NUMERIC_CLASS, "flex-none text-right text-[11px] text-[color:var(--kit-text-2)]")}>
              {formatTokens(turnUsageRowTotalTokens(row))}
            </span>
            <span className={cn(USAGE_NUMERIC_CLASS, "w-8 flex-none text-right text-[11px] text-fg")}>
              {formatUsageShare(row.shareOfTokens)}
            </span>
          </>
        );
        const rowClass = "grid min-w-0 grid-cols-[minmax(0,1fr)_auto_auto_auto] items-center gap-2 rounded-md px-1.5 py-[3px] text-left";
        return openable ? (
          <button
            key={row.sessionId ?? label}
            type="button"
            className={cn(rowClass, "transition-colors duration-100 hover:bg-[color:var(--kit-hover)]")}
            title={`Open ${label}`}
            onClick={() => {
              onNavigate?.();
              openTurnUsageSession(row);
            }}
          >
            {content}
          </button>
        ) : (
          <div key={row.sessionId ?? label} className={rowClass}>{content}</div>
        );
      })}
    </div>
  );
}

export function ProviderDetailTray({
  id,
  provider,
  windows,
  accounts,
  connection,
  status,
  dismissed,
  messages,
  spendControlReached,
  theme,
  nowMs,
  reducedMotion,
  onDismissStatus,
  onRefresh,
  onNavigate,
}: {
  id: string;
  provider: UsageProvider;
  windows: UsageWindow[];
  accounts: UsageAccountView[];
  connection: AiProviderConnectionStatus | null;
  status: UsageProviderStatus | null;
  dismissed: boolean;
  messages: NonNullable<UsageSnapshot["providerMessages"]>;
  spendControlReached: boolean;
  theme: ThemeId;
  nowMs: number;
  reducedMotion: boolean;
  onDismissStatus: () => void;
  onRefresh: () => Promise<UsageRefreshOutcome>;
  onNavigate?: () => void;
}) {
  const providerLabel = humanizeProvider(provider);
  const brandColor = providerColor(provider, theme);
  const isAuthed = connection?.authAvailable !== false;
  const isUsageUnauthed = status?.state === "unauthed";
  const usageUrl = status?.accountUrl ?? usageProviderAccountUrl(provider);
  const sourceLine = providerSourceLine(status, nowMs);
  const freshness = providerFreshness(status, accounts, provider, nowMs);

  const retryProvider = useCallback(async (): Promise<UsageRefreshOutcome> => {
    const outcome = await onRefresh();
    if (!outcome.ok) return outcome;
    const nextStatus = outcome.snapshot?.providerStatus?.[provider] ?? null;
    if (nextStatus && nextStatus.state !== "ok") {
      return { ok: false, snapshot: outcome.snapshot, error: nextStatus.message ?? null };
    }
    return outcome;
  }, [onRefresh, provider]);

  const handleOpenSettings = useCallback(() => {
    openProviderSettings(provider, onNavigate);
  }, [onNavigate, provider]);

  const statusNotice = status && status.state !== "ok" && !dismissed
    ? (
      <ProviderStatusNotice
        provider={provider}
        status={status}
        hasReadings={windows.length > 0}
        nowMs={nowMs}
        onRetry={retryProvider}
        onReconnect={handleOpenSettings}
        onDismiss={onDismissStatus}
      />
    )
    : null;

  const rows = useMemo(
    () => buildAccountRows(provider, windows, accounts, nowMs),
    [provider, windows, accounts, nowMs],
  );
  const dim = windows.length === 0 && (!isAuthed || isUsageUnauthed);
  const identityRows: AccountLimitRow[] = rows.length > 0
    ? rows
    : statusNotice || dim
      ? []
      : [{ key: `${provider}:this-machine`, provider, account: null, cells: [] }];

  return (
    <div
      id={id}
      className="usage-bento-tray"
      data-provider-tray={provider}
      style={{ "--tile-brand": brandColor } as CSSProperties}
    >
      <div className="usage-bento-tray-head">
        <ProviderMark provider={provider} size={13} dim={dim} />
        <span className="usage-bento-tray-title">{providerLabel}</span>
        {rows.length > 1 ? (
          <span className="usage-provider-source">{rows.length} accounts</span>
        ) : freshness ? (
          <span className="usage-provider-source">{freshness}</span>
        ) : null}
      </div>

      <div className="usage-provider-body">
        {spendControlReached ? <NoticeRow message="Spending cap reached" /> : null}
        {statusNotice}
        {messages.slice(0, 1).map((message) => (
          <Banner
            key={message.id}
            layout="inline"
            model={{
              id: `usage-message:${message.id}`,
              tone: "info",
              title: message.kind === "headline" ? "Notice" : "Update",
              detail: message.message,
            }}
          />
        ))}
        {identityRows.map((row) => (
          <UsageAccountRow
            key={row.key}
            row={row}
            pin={null}
            providerTitle={sourceLine}
            fallbackAccountUrl={usageUrl}
            fallbackEmail={status?.accountEmail ?? null}
            nowMs={nowMs}
            reducedMotion={reducedMotion}
            dim={dim}
          />
        ))}
        {rows.length === 0
          ? renderEmptyTrayFooter(dim, Boolean(statusNotice), dismissed, status, handleOpenSettings)
          : null}
        {dim ? null : <ProviderUsageAttribution provider={provider} onNavigate={onNavigate} />}
      </div>
    </div>
  );
}
