import React from "react";
import { CaretDown, GitMerge, GitPullRequest } from "@phosphor-icons/react";
import type { OpenProjectBinding, PrSummary } from "../../../shared/types";
import {
  lanePrAggregateAttention,
  lanePrAttention,
  lanePrAttentionColor,
  lanePrStateColor,
  lanePrStateLabel,
  pickPrimaryPr,
} from "../../lib/lanePrBadge";
import { GitHubStackBadge } from "../prs/shared/GitHubStackBadge";
import { getPrCiDotColor, getPrReviewDotColor } from "../prs/shared/prVisuals";
import { GithubRateLimitLine } from "../prs/shared/GithubRateLimitNotice";
import { HoverCard } from "../ui/HoverCard";
import { PaneTooltip } from "../ui/PaneTooltip";
import { rowHoverSuppressProps } from "../ui/rowHoverSuppress";

function StatusDot({ color, title }: { color: string; title?: string }) {
  return (
    <span
      className="h-1.5 w-1.5 shrink-0 rounded-full"
      style={{ background: color }}
      title={title}
      aria-hidden
    />
  );
}

function prTitle(pr: PrSummary): string {
  return `Pull request #${pr.githubPrNumber} · ${lanePrStateLabel(pr.state)}${pr.title ? ` · ${pr.title}` : ""}`;
}

function checksStatusLabel(status: PrSummary["checksStatus"]): string {
  switch (status) {
    case "passing": return "CI passing";
    case "failing": return "CI failing";
    case "pending": return "CI running";
    case "not_run": return "CI not run";
    default: return "CI unavailable";
  }
}

function reviewStatusLabel(status: PrSummary["reviewStatus"]): string {
  switch (status) {
    case "approved": return "Review approved";
    case "changes_requested": return "Review changes requested";
    case "requested": return "Review requested";
    default: return "Review unavailable";
  }
}

/** A small link in a row of work, at the scale of the row's live status. */
const WORK_BADGE_CLASS =
  "-mr-1 inline-flex shrink-0 cursor-pointer items-center gap-1 rounded px-1 py-0.5 text-[11px] font-medium leading-none text-muted-fg/75 transition-colors hover:bg-fg/[0.08] hover:text-fg";

function handleActivateKeyDown(
  event: React.KeyboardEvent,
  onActivate: (event: React.SyntheticEvent) => void,
) {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    onActivate(event);
  }
}

export function PrStateGlyph({
  state,
  color,
  size = 11,
}: {
  state: PrSummary["state"];
  color: string;
  size?: number;
}) {
  const Icon = state === "merged" ? GitMerge : GitPullRequest;
  return <Icon size={size} weight="bold" className="shrink-0" style={{ color }} aria-hidden />;
}

/**
 * A small link in a row of work. It has its own one-line tooltip, and the
 * row's detail card stays away while the pointer is here: it opens what it
 * names, not the chat.
 */
export function WorkBadge({ role = "button", label, tooltip, onOpen, children }: {
  role?: "button" | "link";
  label: string;
  tooltip: string;
  onOpen: (event: React.SyntheticEvent) => void;
  children: React.ReactNode;
}) {
  return (
    <PaneTooltip label={tooltip} side="bottom" className="shrink-0">
      <span
        {...rowHoverSuppressProps}
        role={role}
        tabIndex={0}
        onClick={onOpen}
        onKeyDown={(event) => handleActivateKeyDown(event, onOpen)}
        className={WORK_BADGE_CLASS}
        aria-label={label}
      >
        {children}
      </span>
    </PaneTooltip>
  );
}

type BadgePr = Pick<PrSummary, "state" | "githubPrNumber" | "stack">;

function PrBadgeContent({
  pr,
  iconColor,
  labelColor,
  trailing,
}: {
  pr: BadgePr;
  iconColor: string;
  /** Null: the icon alone says the state. */
  labelColor: string | null;
  trailing?: React.ReactNode;
}) {
  return (
    <>
      <PrStateGlyph state={pr.state} color={iconColor} />
      <span className="tabular-nums">#{pr.githubPrNumber}</span>
      <GitHubStackBadge stack={pr.stack} compact bare />
      {labelColor ? <span style={{ color: labelColor }}>{lanePrStateLabel(pr.state)}</span> : null}
      {trailing}
    </>
  );
}

/** One pull request in a row of work: its number and how it stands. A click opens it. */
export function PrBadge({ pr, tooltip, bare = false, onOpen }: {
  pr: BadgePr;
  tooltip: string;
  /** Without the word of its state, beside a status that says more. */
  bare?: boolean;
  onOpen: (event: React.SyntheticEvent) => void;
}) {
  const color = lanePrStateColor(pr.state);
  const stackDescription = pr.stack
    ? `, position ${pr.stack.position} of ${pr.stack.size} in GitHub Stack #${pr.stack.number}`
    : "";
  return (
    <WorkBadge label={`Pull request #${pr.githubPrNumber}, ${lanePrStateLabel(pr.state)}${stackDescription}`} tooltip={tooltip} onOpen={onOpen}>
      <PrBadgeContent pr={pr} iconColor={color} labelColor={bare ? null : color} />
    </WorkBadge>
  );
}

/**
 * Compact lane PR indicator. Bare icon + number + status at the same 11px
 * scale as the row's live status label so all right-aligned row metadata shares
 * a single vertical edge; the hover fill uses a negative right margin so the
 * text never shifts or indents at rest.
 */
export function LanePrBadge({
  pr,
  prs,
  pin,
  onOpen,
  onOpenPill,
  onOpenList,
}: {
  pr: PrSummary;
  prs?: PrSummary[];
  /**
   * The machine the lane's PRs live on (null: this window's), for the
   * rate-limit line; undefined (an unreachable machine) shows none.
   */
  pin?: OpenProjectBinding | null;
  /** A PR row in the hover list. Opens the PRs tab. */
  onOpen: (pr: PrSummary) => void;
  /**
   * The primary PR trigger. Opens the PR in a chat's PR tool when the caller
   * has a chat to open it in; falls back to `onOpen` otherwise.
   */
  onOpenPill?: (pr: PrSummary) => void;
  /** Opens the PRs tab with this lane selected. The hover list's last row. */
  onOpenList?: () => void;
}) {
  const allPrs = prs && prs.length > 0 ? prs : [pr];
  const primaryPr = pickPrimaryPr(allPrs) ?? pr;
  const open = (event: React.SyntheticEvent, target: PrSummary) => {
    event.stopPropagation();
    onOpen(target);
  };
  const openPill = (event: React.SyntheticEvent) => {
    event.stopPropagation();
    if (onOpenPill) onOpenPill(primaryPr);
    else onOpen(primaryPr);
  };

  if (allPrs.length === 1) {
    return <PrBadge pr={primaryPr} tooltip={`Open PR #${primaryPr.githubPrNumber}`} onOpen={openPill} />;
  }

  const aggregate = lanePrAggregateAttention(allPrs);
  const aggregateColor = lanePrAttentionColor(aggregate);
  const canOpenList = typeof onOpenList === "function";
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1"
      title={`${allPrs.length} pull requests on this lane`}
    >
      <HoverCard
        className="inline-flex shrink-0 items-center gap-1"
        label={`Pull requests · ${allPrs.length}`}
        width={260}
        content={(
          <div className="overflow-hidden rounded-lg border border-fg/[0.10] bg-(color:--work-popover-bg) p-1.5 shadow-2xl shadow-black/30">
          <span className="block px-2 pb-1.5 pt-1 text-[9px] font-semibold uppercase tracking-[0.12em] text-muted-fg/45">
            Pull requests · {allPrs.length}
          </span>
          {pin !== undefined ? <GithubRateLimitLine pin={pin} className="block px-2 pb-1.5 text-[11px] leading-snug" /> : null}
          {allPrs.map((candidate) => {
            const attention = lanePrAttention(candidate);
            return (
              <span
                key={candidate.id}
                role="button"
                tabIndex={0}
                className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-fg/[0.06]"
                onClick={(event) => open(event, candidate)}
                onKeyDown={(event) => handleActivateKeyDown(event, (e) => open(e, candidate))}
                title={prTitle(candidate)}
              >
                <StatusDot color={lanePrAttentionColor(attention)} title={`${attention} attention`} />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5 text-[10px] font-semibold text-fg/80">
                    <span className="tabular-nums">#{candidate.githubPrNumber}</span>
                    <span style={{ color: lanePrStateColor(candidate.state) }}>{lanePrStateLabel(candidate.state)}</span>
                  </span>
                  <span className="block truncate text-[9px] text-muted-fg/55">{candidate.title || "Untitled pull request"}</span>
                </span>
                <span
                  className="flex shrink-0 items-center gap-1"
                  role="img"
                  aria-label={`${checksStatusLabel(candidate.checksStatus)}; ${reviewStatusLabel(candidate.reviewStatus)}`}
                >
                  <StatusDot
                    color={getPrCiDotColor({ checksStatus: candidate.checksStatus })}
                    title={`CI: ${candidate.checksStatus}`}
                  />
                  <StatusDot
                    color={getPrReviewDotColor({ reviewStatus: candidate.reviewStatus })}
                    title={`Review: ${candidate.reviewStatus}`}
                  />
                </span>
              </span>
            );
          })}
          {canOpenList ? (
            <span
              role="button"
              tabIndex={0}
              className="mt-0.5 flex cursor-pointer items-center rounded-md border-t border-fg/[0.06] px-2 pb-1 pt-1.5 text-[10px] text-muted-fg/60 transition-colors hover:bg-fg/[0.06] hover:text-fg/85"
              onClick={(event) => {
                event.stopPropagation();
                onOpenList?.();
              }}
              onKeyDown={(event) => handleActivateKeyDown(event, (e) => {
                e.stopPropagation();
                onOpenList?.();
              })}
            >
              Show all in Pull requests
            </span>
          ) : null}
          </div>
        )}
      >
        <span
          role="button"
          tabIndex={0}
          onClick={openPill}
          onKeyDown={(event) => handleActivateKeyDown(event, openPill)}
          className={WORK_BADGE_CLASS}
          aria-label={`${prTitle(primaryPr)}; ${allPrs.length - 1} other pull requests on this lane`}
          aria-haspopup="dialog"
        >
          <PrBadgeContent
            pr={primaryPr}
            iconColor={aggregateColor}
            labelColor={lanePrStateColor(primaryPr.state)}
            trailing={<CaretDown size={8} weight="bold" className="shrink-0 opacity-60" aria-hidden data-testid="lane-pr-badge-caret" />}
          />
        </span>
      </HoverCard>
    </span>
  );
}
