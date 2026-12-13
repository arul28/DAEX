import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { ArrowClockwise, GearSix } from "@phosphor-icons/react";
import type {
  AiProviderConnectionStatus,
  UsageProvider,
  UsageProviderStatus,
  UsageSnapshot,
  UsageWindow,
} from "../../../shared/types";
import { usageProviderAccountUrl } from "../../../shared/types";
import { BRAND } from "../../../shared/brand";
import { type ThemeId, useAppStore } from "../../state/appStore";
import { cn } from "../ui/cn";
import { Banner } from "../ui/notice";
import { providerColor } from "./providerColors";
import { ProviderMark, STALE_READING_MS, UsageAccountRow } from "./UsageAccountRow";
import { USAGE_NUMERIC_CLASS, USAGE_TEXT } from "./usageDesign";
import {
  type AccountLimitRow,
  type UsageAccountView,
  buildAccountRows,
} from "./usageLimitModel";
import { useUsageMachineName } from "./usageMachineNames";
import { humanizeProvider } from "./usageProviderNames";
import { openProviderSettings, providerSourceLine } from "./UsageProviderTile";
import type { UsageRefreshOutcome } from "./useUsageSnapshot";
import { formatUpdatedAge } from "./usageWindowFormat";
import { formatSpend } from "../../lib/format";
import {
  formatTurnUsageShare,
  turnUsageMachineSplitLine,
  turnUsageRowNumbersTitle,
  useTurnUsageRowTargets,
  useTurnUsageSummary,
} from "./turnUsageRows";
import { TurnUsageCopyLink } from "./TurnUsageCopyLink";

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

const TRAY_TOP_SESSIONS = 4;

/**
 * The tray's "Top usage · 7d": which computers and which chats used this
 * provider. Read once when the tray opens, never on a collapsed popover. The
 * chats are this computer's (the per-turn ledger is machine-local), ranked
 * and shared by API-equivalent dollars so the order and the percent agree.
 */
function ProviderUsageAttribution({ provider, onNavigate }: { provider: UsageProvider; onNavigate?: () => void }) {
  const machineName = useUsageMachineName();
  const targetOf = useTurnUsageRowTargets();
  const projectBindingKey = useAppStore(
    (state) => `${state.project?.rootPath ?? ""}:${state.projectBinding?.rootPath ?? ""}`,
  );
  const { summary } = useTurnUsageSummary({
    provider,
    days: 7,
    groupBy: "session",
    limit: TRAY_TOP_SESSIONS + 1,
  }, projectBindingKey, { clearOnReload: true });

  if (!summary?.available) return null;
  const machineLine = turnUsageMachineSplitLine(summary.machines, machineName);
  const rows = summary.rows.filter((row) => row.turns > 0 || (row.helperCalls ?? 0) > 0).slice(0, TRAY_TOP_SESSIONS);
  if (!machineLine && rows.length === 0) return null;
  return (
    <div className="mx-1.5 mt-1 flex min-w-0 flex-col gap-0.5 border-t border-[color:var(--kit-rule)] pt-2" data-usage-attribution={provider}>
      <div className="flex min-w-0 items-baseline gap-1.5">
        <span className={cn(USAGE_TEXT.micro, "flex-none whitespace-nowrap font-medium text-fg")}>Top usage · 7d</span>
        <span className="flex-none whitespace-nowrap text-[10.5px] text-[color:var(--kit-text-3)]">This computer</span>
        {machineLine ? (
          <span className="min-w-0 truncate text-[10.5px] text-[color:var(--kit-text-3)]" title={machineLine}>· {machineLine}</span>
        ) : null}
      </div>
      {rows.length === 0 ? (
        <div className="usage-footnote">No {BRAND.NAME} chats on this computer used {humanizeProvider(provider)} in the last 7 days.</div>
      ) : rows.map((row) => {
        const target = targetOf(row);
        const numbersTitle = turnUsageRowNumbersTitle(row);
        const content = (
          <>
            <span className="flex min-w-0 flex-col">
              <span className="min-w-0 truncate text-[12px] text-fg">{target.label}</span>
              <span className="min-w-0 truncate text-[10.5px] text-[color:var(--kit-text-3)]" title={target.subtitle || undefined}>{target.kind}</span>
            </span>
            <span className={cn(USAGE_NUMERIC_CLASS, "flex-none text-right text-[11.5px] text-[color:var(--kit-text-2)]")}>
              {row.pricedTurns > 0 ? formatSpend(row.apiEquivalentUsd) : "—"}
            </span>
            <span className={cn(USAGE_NUMERIC_CLASS, "w-9 flex-none text-right text-[11.5px] text-fg")}>
              {formatTurnUsageShare(row.shareOfUsd)}
            </span>
          </>
        );
        const rowClass = "grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-2 rounded-md px-1.5 py-1 text-left";
        const open = target.open;
        return (
          <div key={row.sessionId ?? target.label} className="group -mx-1.5 flex min-w-0 items-center gap-0.5">
            {open ? (
              <button
                type="button"
                className={cn(rowClass, "transition-colors duration-100 hover:bg-[color:var(--kit-hover)]")}
                title={`Open ${target.label}\n${numbersTitle}`}
                onClick={() => {
                  onNavigate?.();
                  open();
                }}
              >
                {content}
              </button>
            ) : (
              <div className={rowClass} title={numbersTitle}>{content}</div>
            )}
            {target.link ? <TurnUsageCopyLink link={target.link} label={target.label} /> : <span className="size-6 flex-none" aria-hidden />}
          </div>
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
  revealOnMount = false,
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
  /**
   * Bring the tray into view when it opens: the person expanded it, and a tile
   * near the bottom of the popover otherwise opens its accounts off screen.
   * Off for a tray an alert opened on its own, which must not move the popover.
   */
  revealOnMount?: boolean;
  onDismissStatus: () => void;
  onRefresh: () => Promise<UsageRefreshOutcome>;
  onNavigate?: () => void;
}) {
  const providerLabel = humanizeProvider(provider);
  const brandColor = providerColor(provider, theme);
  const trayRef = useRef<HTMLDivElement | null>(null);
  // Read once, at mount: a later prop change is the same tray, not a new open.
  const revealOnMountRef = useRef(revealOnMount);
  const reducedMotionRef = useRef(reducedMotion);
  useEffect(() => {
    if (!revealOnMountRef.current) return undefined;
    // After layout, so the tray's own height is known.
    const frame = window.requestAnimationFrame(() => {
      trayRef.current?.scrollIntoView?.({
        block: "nearest",
        behavior: reducedMotionRef.current ? "auto" : "smooth",
      });
    });
    return () => window.cancelAnimationFrame(frame);
  }, []);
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
      ref={trayRef}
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
            // The host's polled login names a row only when it is the one
            // row and the host sent no account for it; with two accounts it
            // would put one login's email on the other.
            fallbackEmail={identityRows.length === 1 && !row.account ? status?.accountEmail ?? null : null}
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
