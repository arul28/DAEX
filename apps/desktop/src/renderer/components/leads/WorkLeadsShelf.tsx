import React, { useCallback } from "react";
import { Plus } from "@phosphor-icons/react";
import type { SessionLeadConfig } from "../../../shared/lead";
import type { OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { primarySessionLabel } from "../../lib/sessions";
import { memoWithLatestHandlers } from "../../lib/stableIdentity";
import { SmartTooltip } from "../ui/SmartTooltip";
import { cn } from "../ui/cn";
import { LeadAvatar, deriveLeadAvatarState, useFreshlyDone } from "./LeadAvatar";

export type WorkLeadShelfItem = {
  session: TerminalSessionSummary;
  lead: SessionLeadConfig;
  binding?: OpenProjectBinding | null;
  machineName?: string | null;
  machineId?: string | null;
  isLeadRunning: boolean;
  activeCrewCount: number;
  totalCrewCount: number;
  prCount: number;
  needsYou: boolean;
  hasFailed: boolean;
  isDone: boolean;
  /** Snoozed, or only watching a pull request or a monitor. */
  isWaiting: boolean;
};

function leadPreviewStatusLine(item: WorkLeadShelfItem): string {
  if (item.hasFailed) return "Attention needed · Failed";
  if (item.needsYou) return "Needs you";
  if (item.isLeadRunning) {
    return item.activeCrewCount > 0
      ? `Coordinating… · ${item.activeCrewCount} active`
      : "Coordinating…";
  }
  if (item.activeCrewCount > 0) {
    const parts = [`Monitoring · ${item.activeCrewCount} active`];
    if (item.prCount > 0) parts.push(`${item.prCount} ${item.prCount === 1 ? "PR" : "PRs"}`);
    return parts.join(" · ");
  }
  if (item.isWaiting) return "Waiting";
  if (item.isDone) {
    return item.prCount > 0
      ? `Done · ${item.prCount} ${item.prCount === 1 ? "PR" : "PRs"}`
      : "Done";
  }
  if (item.totalCrewCount > 0) {
    return `${item.totalCrewCount} ${item.totalCrewCount === 1 ? "thread" : "threads"} managed`;
  }
  return "Idle";
}

type LeadShelfTileProps = {
  item: WorkLeadShelfItem;
  selected: boolean;
  onSelect: (item: WorkLeadShelfItem, event: React.MouseEvent) => void;
  onContextMenu: (item: WorkLeadShelfItem, event: React.MouseEvent) => void;
};

const LeadShelfTile = memoWithLatestHandlers<LeadShelfTileProps>(function LeadShelfTile({
  item,
  selected,
  onSelect,
  onContextMenu,
}: LeadShelfTileProps) {
  const title = primarySessionLabel(item.session);
  const freshlyDone = useFreshlyDone(item.isDone, item.session.lastActivityAt);
  const { state, mood } = deriveLeadAvatarState({
    isLeadRunning: item.isLeadRunning,
    activeCrewCount: item.activeCrewCount,
    needsYou: item.needsYou,
    hasFailed: item.hasFailed,
    isDone: freshlyDone,
    isWaiting: item.isWaiting,
  });
  const statusLine = leadPreviewStatusLine(item);
  const note = item.session.statusNote?.trim() || null;
  const description = note ? `${statusLine} — ${note}` : statusLine;

  return (
    <SmartTooltip
      forceEnabled
      content={{
        label: title,
        description,
      }}
    >
      <button
        type="button"
        data-session-row={item.session.id}
        data-lead-tile={item.session.id}
        data-selected={selected ? "true" : undefined}
        aria-pressed={selected}
        onClick={(event) => onSelect(item, event)}
        onContextMenu={(event) => onContextMenu(item, event)}
        className="group relative flex w-full min-w-0 flex-col items-center gap-1.5 rounded-xl bg-transparent pb-0.5 pt-1 text-center outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-accent)]"
      >
        <div className="relative flex items-center justify-center">
          <LeadAvatar
            lead={item.lead}
            seed={title || item.session.id}
            size={56}
            state={state}
            mood={mood}
          />
          {item.hasFailed ? (
            <span
              aria-label="Failed"
              className="absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full bg-rose-400 ring-2 ring-[var(--work-session-sidebar-bg,var(--work-sidebar-bg))]"
            />
          ) : item.needsYou ? (
            <span
              aria-label="Needs you"
              className="absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full bg-amber-400 ring-2 ring-[var(--work-session-sidebar-bg,var(--work-sidebar-bg))]"
            />
          ) : item.activeCrewCount > 0 ? (
            <span
              aria-label={`${item.activeCrewCount} active crew`}
              className="absolute -bottom-0.5 -right-1 inline-flex h-[15px] min-w-[15px] items-center justify-center rounded-full bg-[color-mix(in_srgb,var(--color-bg)_75%,var(--color-fg)_25%)] px-1 font-mono text-[9px] font-semibold tabular-nums leading-none text-fg ring-2 ring-[var(--work-session-sidebar-bg,var(--work-sidebar-bg))]"
            >
              {item.activeCrewCount}
            </span>
          ) : item.isDone ? (
            <span
              aria-label="Done"
              className="absolute -bottom-0.5 -right-0.5 h-2 w-2 rounded-full bg-emerald-400/85 ring-2 ring-[var(--work-session-sidebar-bg,var(--work-sidebar-bg))]"
            />
          ) : null}
        </div>
        <span
          className={cn(
            "max-w-full truncate rounded-full px-2 py-0.5 text-[11.5px] leading-tight transition-colors",
            selected ? "bg-fg/[0.10] font-semibold text-fg" : "font-medium text-fg/80 group-hover:text-fg",
          )}
        >
          {title}
        </span>
      </button>
    </SmartTooltip>
  );
});

export type WorkLeadsShelfProps = {
  items: readonly WorkLeadShelfItem[];
  selectedSessionId: string | null;
  onSelectLead: (item: WorkLeadShelfItem, event: React.MouseEvent) => void;
  onContextMenuLead: (item: WorkLeadShelfItem, event: React.MouseEvent) => void;
  onNewLead?: () => void;
};

/**
 * Grok-Bot-inspired Leads-only top shelf for the Work sidebar.
 * Hidden completely when there are no active Leads in the project.
 */
export const WorkLeadsShelf = React.memo(function WorkLeadsShelf({
  items,
  selectedSessionId,
  onSelectLead,
  onContextMenuLead,
  onNewLead,
}: WorkLeadsShelfProps) {
  const handleNewLead = useCallback(() => {
    onNewLead?.();
  }, [onNewLead]);

  if (items.length === 0) return null;

  return (
    <section
      aria-label="Leads"
      data-testid="work-leads-shelf"
      className="mb-2.5 border-b border-fg/[0.06] px-1.5 pb-2.5"
    >
      <div className="mb-1.5 flex items-center justify-between px-1">
        <span className="font-sans text-[10px] font-medium uppercase tracking-[0.06em] text-muted-fg/65">
          Leads
        </span>
        {onNewLead ? (
          <SmartTooltip content={{ label: "New Lead", description: "Start a new Lead chat to coordinate threads." }}>
            <button
              type="button"
              onClick={handleNewLead}
              aria-label="New Lead"
              data-testid="work-leads-shelf-new"
              className="inline-flex h-5 w-5 items-center justify-center rounded-md text-muted-fg/70 transition-colors hover:bg-fg/[0.06] hover:text-fg"
            >
              <Plus size={12} weight="bold" aria-hidden />
            </button>
          </SmartTooltip>
        ) : null}
      </div>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(74px,1fr))] gap-2">
        {items.map((item) => (
          <LeadShelfTile
            key={item.session.id}
            item={item}
            selected={selectedSessionId === item.session.id}
            onSelect={onSelectLead}
            onContextMenu={onContextMenuLead}
          />
        ))}
      </div>
    </section>
  );
});
