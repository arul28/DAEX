import React, { useState } from "react";
import { Alarm, CheckCircle, CircleDashed, Plus, XCircle } from "@phosphor-icons/react";
import type { SessionLeadConfig } from "../../../shared/lead";
import { leadLineAtRest } from "../../../shared/leadRestLine";
import type { OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { primarySessionLabel } from "../../lib/sessions";
import { memoWithLatestHandlers } from "../../lib/stableIdentity";
import { SmartTooltip } from "../ui/SmartTooltip";
import { cn } from "../ui/cn";
import { LeadAvatar, deriveLeadAvatarState, useFreshlyDone } from "./LeadAvatar";
import type { LeadCrewSummary } from "./leadApi";

export type WorkLeadShelfItem = LeadCrewSummary & {
  session: TerminalSessionSummary;
  lead: SessionLeadConfig;
  binding?: OpenProjectBinding | null;
  machineName?: string | null;
  machineId?: string | null;
  prCount: number;
};

/** Two rows at the sidebar's usual width; the rest wait behind "Show N more". */
const SHELF_COLLAPSED_COUNT = 6;

function leadPreviewStatusLine(item: WorkLeadShelfItem): string {
  const prs = item.prCount > 0 ? ` · ${item.prCount} ${item.prCount === 1 ? "PR" : "PRs"}` : "";
  if (item.needsYou) {
    return item.activeCrewCount > 0 ? `Needs you · ${item.activeCrewCount} still working` : "Needs you";
  }
  if (item.isLeadRunning) {
    const activity = item.session.activityStatus?.value === "compacting" ? "Compacting…" : "Coordinating…";
    return item.activeCrewCount > 0 ? `${activity} · ${item.activeCrewCount} active` : activity;
  }
  if (item.activeCrewCount > 0) return `Monitoring · ${item.activeCrewCount} active${prs}`;
  if (item.hasFailed) return "Attention needed · Failed";
  if (item.isWaiting) return item.waitsFor ?? "Waiting";
  if (item.isDone) return `Done${prs}`;
  if (item.totalCrewCount > 0) {
    return `${item.totalCrewCount} ${item.totalCrewCount === 1 ? "thread" : "threads"} managed`;
  }
  return "Idle";
}

/** The sidebar's own color behind the mark: it cuts the mark out of the avatar and draws no edge. */
const BADGE_BACKING_CLASS = "absolute -bottom-1 -right-1 inline-flex rounded-full bg-[var(--work-session-sidebar-bg,var(--work-sidebar-bg))]";
/** Phosphor's circles fill four fifths of their box, so the backing shows about 2px round them. */
const BADGE_ICON_SIZE = 19;

/** The working icon (`CircleDashed`) drawn larger, with the number of crew at work inside. */
function CrewCountRing({ count }: { count: number }) {
  const text = count > 99 ? "99+" : String(count);
  return (
    <svg width={22} height={22} viewBox="0 0 22 22" aria-hidden className="block">
      <circle
        cx={11}
        cy={11}
        r={8.75}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.6}
        strokeLinecap="round"
        pathLength={80}
        strokeDasharray="4.4 5.6"
        strokeDashoffset={2.2}
      />
      <text
        x={11}
        y={11}
        dy="0.355em"
        textAnchor="middle"
        fill="currentColor"
        className="font-sans font-bold tabular-nums"
        fontSize={text.length === 1 ? 10.5 : text.length === 2 ? 8.5 : 6.5}
        letterSpacing={text.length > 1 ? -0.3 : undefined}
      >
        {text}
      </text>
    </svg>
  );
}

/** What the Lead or its crew does, in the Work rows' own status marks; nothing at rest. */
function LeadShelfBadge({ item }: { item: WorkLeadShelfItem }) {
  let label: string;
  let tone: string;
  let mark: React.ReactNode;
  if (item.needsYou) {
    label = "Needs you";
    tone = "text-amber-400";
    mark = <span className="m-0.5 h-2.5 w-2.5 rounded-full bg-current" />;
  } else if (item.activeCrewCount > 0) {
    label = `Working, ${item.activeCrewCount} active`;
    tone = "text-sky-400";
    mark = <CrewCountRing count={item.activeCrewCount} />;
  } else if (item.isLeadRunning) {
    label = "Working";
    tone = "text-sky-400";
    mark = <CircleDashed size={BADGE_ICON_SIZE} weight="bold" aria-hidden />;
  } else if (item.hasFailed) {
    label = "Failed";
    tone = "text-rose-400";
    mark = <XCircle size={BADGE_ICON_SIZE} weight="fill" aria-hidden />;
  } else if (item.isDone) {
    label = "Done";
    tone = "text-emerald-400";
    mark = <CheckCircle size={BADGE_ICON_SIZE} weight="fill" aria-hidden />;
  } else if (item.isWaiting) {
    label = "Waiting";
    tone = "text-muted-fg/70";
    mark = <Alarm size={BADGE_ICON_SIZE} weight="regular" aria-hidden />;
  } else {
    return null;
  }
  return (
    <span role="img" aria-label={label} className={cn(BADGE_BACKING_CLASS, tone)}>
      {mark}
    </span>
  );
}

type LeadShelfTileProps = {
  item: WorkLeadShelfItem;
  selected: boolean;
  multiSelected?: boolean;
  onSelect: (item: WorkLeadShelfItem, event: React.MouseEvent) => void;
  onContextMenu: (item: WorkLeadShelfItem, event: React.MouseEvent) => void;
};

const LeadShelfTile = memoWithLatestHandlers<LeadShelfTileProps>(function LeadShelfTile({
  item,
  selected,
  multiSelected = false,
  onSelect,
  onContextMenu,
}: LeadShelfTileProps) {
  const title = primarySessionLabel(item.session);
  const freshlyDone = useFreshlyDone(item.isDone, item.session.lastActivityAt);
  const { state, mood } = deriveLeadAvatarState({ ...item, isDone: freshlyDone });
  const highlighted = selected || multiSelected;
  const statusLine = item.machineName
    ? `${leadPreviewStatusLine(item)} · on ${item.machineName}`
    : leadPreviewStatusLine(item);
  // A saved copy's line is one to show already (`savedChatSession`).
  const note = item.isLeadRunning || item.session.cloudSavedCopy ? item.session.statusNote?.trim() || null : leadLineAtRest(item.session);
  const description = note && !statusLine.startsWith(note) ? `${statusLine} — ${note}` : statusLine;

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
        data-session-id={item.session.id}
        data-session-row-action=""
        data-lead-tile={item.session.id}
        data-selected={selected ? "true" : undefined}
        // Dedicated DOM channel for multi-selected tiles (kept separate from `data-selected` for the open chat).
        data-multi-selected={multiSelected ? "true" : undefined}
        aria-pressed={highlighted}
        onClick={(event) => onSelect(item, event)}
        onContextMenu={(event) => onContextMenu(item, event)}
        className={cn(
          "group relative flex w-full min-w-0 flex-col items-center gap-1.5 rounded-xl bg-transparent pb-0.5 pt-1 text-center outline-none transition-colors focus-visible:ring-1 focus-visible:ring-[var(--color-accent)]",
          multiSelected && "bg-fg/[0.06] ring-1 ring-accent/35",
        )}
      >
        <div className="relative flex items-center justify-center">
          <LeadAvatar
            lead={item.lead}
            seed={title || item.session.id}
            size={56}
            state={state}
            mood={mood}
          />
          <LeadShelfBadge item={item} />
        </div>
        <span
          className={cn(
            "line-clamp-2 max-w-full break-words rounded-md px-1.5 py-0.5 text-center text-[11px] font-medium leading-[1.25] transition-colors",
            highlighted ? "bg-fg/[0.10] text-fg" : "text-fg/80 group-hover:text-fg",
          )}
        >
          {title}
        </span>
      </button>
    </SmartTooltip>
  );
});

type WorkLeadsShelfProps = {
  items: readonly WorkLeadShelfItem[];
  selectedSessionId: string | null;
  selectedSessionIds?: ReadonlySet<string>;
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
  selectedSessionIds,
  onSelectLead,
  onContextMenuLead,
  onNewLead,
}: WorkLeadsShelfProps) {
  const [expanded, setExpanded] = useState(false);
  if (items.length === 0) return null;

  const collapsible = items.length > SHELF_COLLAPSED_COUNT;
  // The open Lead always shows, in the last tile when it would be hidden.
  const first = items.slice(0, SHELF_COLLAPSED_COUNT);
  const open = items.find((item) => item.session.id === selectedSessionId);
  const shown = !collapsible || expanded
    ? items
    : open && !first.includes(open) ? [...first.slice(0, -1), open] : first;

  const hiddenCount = items.length - SHELF_COLLAPSED_COUNT;
  let hiddenNeedsYouCount = 0;
  let hiddenFailedCount = 0;
  if (collapsible && !expanded) {
    const shownIds = new Set(shown.map((item) => item.session.id));
    for (const item of items) {
      if (shownIds.has(item.session.id)) continue;
      if (item.hasFailed) hiddenFailedCount += 1;
      else if (item.needsYou) hiddenNeedsYouCount += 1;
    }
  }
  const hiddenUrgentCount = hiddenFailedCount + hiddenNeedsYouCount;
  const moreAriaLabel = expanded
    ? "Show less"
    : hiddenUrgentCount > 0
      ? `Show ${hiddenCount} more (${[
          hiddenNeedsYouCount > 0 ? `${hiddenNeedsYouCount} ${hiddenNeedsYouCount === 1 ? "needs" : "need"} you` : null,
          hiddenFailedCount > 0 ? `${hiddenFailedCount} failed` : null,
        ].filter(Boolean).join(", ")})`
      : `Show ${hiddenCount} more`;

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
              onClick={onNewLead}
              aria-label="New Lead"
              data-testid="work-leads-shelf-new"
              className="inline-flex h-5 w-5 items-center justify-center rounded-md text-muted-fg/70 transition-colors hover:bg-fg/[0.06] hover:text-fg"
            >
              <Plus size={12} weight="bold" aria-hidden />
            </button>
          </SmartTooltip>
        ) : null}
      </div>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(74px,1fr))] items-start gap-2">
        {shown.map((item) => (
          <LeadShelfTile
            key={item.session.id}
            item={item}
            selected={selectedSessionId === item.session.id}
            multiSelected={Boolean(selectedSessionIds?.has(item.session.id))}
            onSelect={onSelectLead}
            onContextMenu={onContextMenuLead}
          />
        ))}
      </div>
      {collapsible ? (
        <button
          type="button"
          onClick={() => setExpanded(!expanded)}
          aria-expanded={expanded}
          aria-label={moreAriaLabel}
          data-testid="work-leads-shelf-more"
          className="mt-1.5 flex w-full items-center justify-center gap-1.5 rounded-md px-2 py-1 text-center text-[11px] text-muted-fg/70 transition-colors hover:bg-fg/[0.05] hover:text-fg"
        >
          <span>{expanded ? "Show less" : `Show ${hiddenCount} more`}</span>
          {!expanded && hiddenUrgentCount > 0 ? (
            <span
              data-testid="work-leads-shelf-more-attention"
              className="inline-flex items-center gap-1.5 rounded-full bg-fg/[0.06] px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums leading-none"
            >
              {hiddenNeedsYouCount > 0 ? (
                <span
                  className="inline-flex items-center gap-1 text-[var(--color-warning)]"
                  title={`${hiddenNeedsYouCount} hidden Lead${hiddenNeedsYouCount === 1 ? " needs" : "s need"} you`}
                >
                  <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-amber-400" />
                  {hiddenNeedsYouCount}
                </span>
              ) : null}
              {hiddenFailedCount > 0 ? (
                <span
                  className="inline-flex items-center gap-1 text-[var(--color-error)]"
                  title={`${hiddenFailedCount} hidden Lead${hiddenFailedCount === 1 ? "" : "s"} failed`}
                >
                  <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-rose-400" />
                  {hiddenFailedCount}
                </span>
              ) : null}
            </span>
          ) : null}
        </button>
      ) : null}
    </section>
  );
});
