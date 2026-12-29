import { useState, type ReactNode } from "react";
import { ChatCircleText, CheckCircle, Circle, CircleNotch, ClockCountdown, MinusCircle, X, XCircle } from "@phosphor-icons/react";
import type { ChatEventWait } from "../../../shared/chatEventWait";
import { normalizeGithubUrl } from "../../../shared/routineEventFilter";
import { useMinuteClock } from "../../hooks/useMinuteClock";
import { formatDate } from "../../lib/format";
import { openExternalUrl } from "../../lib/openExternal";
import { cn } from "../ui/cn";
import { Banner } from "../ui/notice";
import {
  canCancelEventWait,
  eventWaitConditions,
  eventWaitNumberUrl,
  eventWaitProgress,
  eventWaitSentence,
  eventWaitStatus,
  eventWaitTime,
} from "./eventWaitPresentation";
import { panelCls, toneTextCls } from "./webhookSurface";

const RING_RADIUS = 6;
const RING_LENGTH = 2 * Math.PI * RING_RADIUS;

/**
 * A wait's state. While it waits it is a ring that fills as its PRs or issues
 * happen (empty for a wait one event ends), then the mark of how it ended.
 */
export function EventWaitGlyph({ wait, size = 16 }: { wait: ChatEventWait; size?: number }) {
  const status = eventWaitStatus(wait.status);
  const label = { role: "img", "aria-label": status.label } as const;
  const className = cn("shrink-0", toneTextCls[status.tone]);
  if (wait.status === "ready" || wait.status === "delivering") {
    return <CircleNotch {...label} size={size} weight="bold" className={cn(className, "ade-icon-spin")} />;
  }
  if (wait.status === "delivered") return <CheckCircle {...label} size={size} weight="fill" className={className} />;
  if (wait.status === "failed") return <XCircle {...label} size={size} weight="fill" className={className} />;
  if (wait.status === "expired") return <ClockCountdown {...label} size={size} className={className} />;
  if (wait.status !== "waiting") return <MinusCircle {...label} size={size} weight="fill" className={className} />;
  const progress = eventWaitProgress(wait);
  return (
    <svg {...label} width={size} height={size} viewBox="0 0 16 16" fill="none" strokeWidth={2} className="shrink-0">
      <circle cx={8} cy={8} r={RING_RADIUS} stroke="color-mix(in srgb, var(--color-fg) 24%, transparent)" />
      {progress && progress.done > 0 ? (
        <circle
          cx={8}
          cy={8}
          r={RING_RADIUS}
          stroke="var(--color-success)"
          strokeDasharray={`${(RING_LENGTH * progress.done) / progress.total} ${RING_LENGTH}`}
          transform="rotate(-90 8 8)"
          className="transition-[stroke-dasharray] duration-300 motion-reduce:transition-none"
        />
      ) : null}
    </svg>
  );
}

/** One wait as a row: press it for its details, or cancel it while it still waits. */
export function EventWaitRow({
  wait,
  nowMs,
  onPress,
  onCancel,
  cancelBlockedReason = null,
  selected,
  expanded,
  owner = null,
  chip = null,
  className,
}: {
  wait: ChatEventWait;
  nowMs: number;
  onPress: () => void;
  onCancel: () => void;
  /** Why it can't be cancelled right now (its computer is offline), or null. */
  cancelBlockedReason?: string | null;
  /** Set in a list with a details pane beside it. */
  selected?: boolean;
  /** Set where the details open under the row. */
  expanded?: boolean;
  /** The chat it wakes, where the row is not already inside that chat. */
  owner?: string | null;
  chip?: ReactNode;
  className?: string;
}) {
  const status = eventWaitStatus(wait.status);
  const progress = wait.status === "waiting" ? eventWaitProgress(wait) : null;
  const time = eventWaitTime(wait, nowMs);
  return (
    <div className={cn("flex min-w-0 items-start gap-1 pr-1.5", className)} data-event-wait={wait.id} data-event-wait-status={wait.status}>
      <button
        type="button"
        onClick={onPress}
        aria-current={selected ? "true" : undefined}
        aria-expanded={expanded}
        className="flex min-w-0 flex-1 items-start gap-2.5 rounded-[inherit] py-2.5 pl-3 pr-1 text-left outline-none focus-visible:ring-1 focus-visible:ring-accent/50"
      >
        <span className="mt-px flex"><EventWaitGlyph wait={wait} /></span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[12.5px] font-medium text-fg" title={wait.title}>{wait.title}</span>
          <span className="mt-0.5 line-clamp-2 break-words text-[11px] leading-snug text-muted-fg">{eventWaitSentence(wait)}</span>
          <span className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 text-[10.5px] text-muted-fg">
            <span className={cn("font-medium", toneTextCls[status.tone])}>
              {progress ? `${progress.done} of ${progress.total} done` : status.label}
            </span>
            {time ? (
              <span title={wait.status === "ready" ? undefined : formatDate(wait.status === "waiting" || wait.status === "expired" ? wait.expiresAt : wait.createdAt)}>{time}</span>
            ) : null}
            {owner ? (
              <span className="inline-flex min-w-0 items-center gap-1" title={`Wakes ${owner}`}>
                <ChatCircleText size={11} className="shrink-0" aria-hidden />
                <span className="truncate">{owner}</span>
              </span>
            ) : null}
            {chip}
          </span>
        </span>
      </button>
      {canCancelEventWait(wait) ? (
        <button
          type="button"
          onClick={onCancel}
          disabled={Boolean(cancelBlockedReason)}
          title={cancelBlockedReason ?? "Cancel wait"}
          aria-label={`Cancel wait: ${wait.title}`}
          className="mt-1.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-fg outline-none transition-colors hover:bg-fg/[0.06] hover:text-[var(--color-error)] focus-visible:ring-1 focus-visible:ring-accent/50 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <X size={12} weight="bold" />
        </button>
      ) : null}
    </div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 items-baseline gap-4 py-1">
      <dt className="w-28 shrink-0 text-[11px] text-muted-fg">{label}</dt>
      <dd className="min-w-0 flex-1 break-words text-[12px] text-fg/85">{children}</dd>
    </div>
  );
}

const NUMBER_CLS =
  "inline-flex h-6 items-center gap-1.5 rounded-md border border-fg/[0.08] bg-fg/[0.03] px-2 text-[11.5px] tabular-nums";

/** What a wait waits for, how far it is and what it tells its chat. */
export function EventWaitFacts({ wait }: { wait: ChatEventWait }) {
  const { note } = eventWaitStatus(wait.status);
  const progress = eventWaitProgress(wait);
  // A wait for "a PR" names the one that came, once it did.
  const named = Boolean(wait.numbers?.length);
  const numbers = named ? wait.numbers! : wait.matched;
  const noun = eventWaitConditions(wait.event).numbers ?? (wait.event.startsWith("github.pr_") ? "PR" : "issue");
  const numbersLabel = !named
    ? `The ${noun} that came`
    : progress
      ? `${progress.done} of ${progress.total} ${noun}s done`
      : numbers.length > 1 ? `Any one of these ${noun}s` : noun === "PR" ? "PR" : "Issue";
  return (
    <div className="space-y-3">
      {wait.error ? <p className={cn("break-words text-[12px] leading-relaxed", toneTextCls.crit)}>{wait.error}</p> : null}
      {wait.warning && (wait.status === "waiting" || wait.status === "expired") ? (
        <p className={cn("break-words text-[12px] leading-relaxed", toneTextCls.warn)}>{wait.warning}</p>
      ) : null}
      {note ? <p className="text-[12px] leading-relaxed text-fg/80">{note}</p> : null}
      {numbers.length ? (
        <div>
          <div className="text-[11px] text-muted-fg">{numbersLabel}</div>
          <ul className="mt-1.5 flex flex-wrap gap-1.5">
            {numbers.map((number) => {
              const done = wait.matched.includes(number);
              const url = eventWaitNumberUrl(wait, number);
              const content = (
                <>
                  {done
                    ? <CheckCircle size={13} weight="fill" className={toneTextCls.ok} aria-hidden />
                    : <Circle size={13} className="text-muted-fg" aria-hidden />}
                  #{number}
                </>
              );
              const label = `${noun} #${number}, ${done ? "done" : "not yet"}`;
              return (
                <li key={number}>
                  {url ? (
                    <button
                      type="button"
                      aria-label={`${label}. Open on GitHub`}
                      title="Open on GitHub"
                      onClick={() => openExternalUrl(url)}
                      className={cn(NUMBER_CLS, "text-fg outline-none transition-colors hover:border-fg/[0.18] hover:bg-fg/[0.06] focus-visible:ring-1 focus-visible:ring-accent/50")}
                    >
                      {content}
                    </button>
                  ) : (
                    <span className={cn(NUMBER_CLS, "text-fg")} role="img" aria-label={label}>{content}</span>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
      {wait.prompt ? (
        <div>
          <div className="text-[11px] text-muted-fg">Message to the chat</div>
          <p className="mt-1.5 max-h-60 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-fg/[0.06] bg-fg/[0.03] px-2.5 py-2 text-[12px] leading-relaxed text-fg/85">
            {wait.prompt}
          </p>
        </div>
      ) : null}
      <dl>
        {wait.repo ? <Fact label="Repository">{wait.repo}</Fact> : null}
        {wait.targetBranch ? <Fact label="Target branch">{wait.targetBranch}</Fact> : null}
        {wait.workflow ? <Fact label="Workflow">{wait.workflow}</Fact> : null}
        {wait.runId ? <Fact label="Run ID">#{wait.runId}</Fact> : null}
        {wait.branch ? <Fact label="Branch">{wait.branch}</Fact> : null}
        {wait.sha ? <Fact label="Commit">{wait.sha.slice(0, 12)}</Fact> : null}
        {wait.matchedRun ? (() => {
          const safeUrl = normalizeGithubUrl(wait.matchedRun.htmlUrl);
          const attemptSuffix = wait.matchedRun.runAttempt > 1 ? ` · attempt ${wait.matchedRun.runAttempt}` : "";
          const label = `#${wait.matchedRun.runId}${attemptSuffix}${wait.matchedRun.conclusion ? ` (${wait.matchedRun.conclusion})` : ""}`;
          return (
            <Fact label="Matched run">
              {safeUrl ? (
                <button
                  type="button"
                  onClick={() => openExternalUrl(safeUrl)}
                  className="underline decoration-fg/30 underline-offset-2 hover:decoration-fg"
                >
                  {label}
                </button>
              ) : label}
            </Fact>
          );
        })() : null}
        {wait.issue ? <Fact label="Linear issue">{wait.issue}</Fact> : null}
        {wait.state ? <Fact label="New status">{wait.state}</Fact> : null}
        <Fact label="Set up">{formatDate(wait.createdAt)}</Fact>
        {wait.status === "waiting" || wait.status === "expired" ? (
          <Fact label={wait.status === "expired" ? "Deadline" : "Expires"}>{formatDate(wait.expiresAt)}</Fact>
        ) : null}
      </dl>
    </div>
  );
}

/** The last read failed: say whether the rows on screen are old, and offer a retry. */
export function EventWaitsReadNotice({ hasRows, onRetry }: { hasRows: boolean; onRetry: () => void }) {
  return (
    <Banner layout="inline" model={{
      id: "active-waits-load",
      tone: "warning",
      title: "Couldn’t refresh event waits",
      detail: hasRows ? "Showing the last known progress." : undefined,
      actions: [{ label: "Try again", onClick: onRetry }],
    }} />
  );
}

/**
 * A chat's event waits as one compact panel. A press on a row opens its details
 * in place. A failed read keeps the last known rows and offers a retry,
 * even when there are no rows to show.
 */
export function EventWaitRows({
  waits,
  onCancel,
  onRetry,
}: {
  waits: ChatEventWait[];
  onCancel: (wait: ChatEventWait) => void;
  onRetry?: () => void;
}) {
  const nowMs = useMinuteClock(waits.length > 0);
  const [openId, setOpenId] = useState<string | null>(null);
  const warning = onRetry ? <EventWaitsReadNotice hasRows={waits.length > 0} onRetry={onRetry} /> : null;
  if (waits.length === 0) return warning;
  return (
    <>
      {warning}
      <ul className={cn(panelCls, "divide-y divide-[color-mix(in_srgb,var(--color-fg)_7%,transparent)]")} aria-label="Event waits">
        {waits.map((wait) => {
          const open = wait.id === openId;
          return (
            <li key={wait.id}>
              <EventWaitRow
                wait={wait}
                nowMs={nowMs}
                expanded={open}
                onPress={() => setOpenId(open ? null : wait.id)}
                onCancel={() => onCancel(wait)}
              />
              {open ? (
                // Under the title, past the state glyph.
                <div className="pb-3 pl-[38px] pr-3"><EventWaitFacts wait={wait} /></div>
              ) : null}
            </li>
          );
        })}
      </ul>
    </>
  );
}
