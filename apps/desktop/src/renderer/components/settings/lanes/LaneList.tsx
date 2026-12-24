import { laneDisplayName, PRIMARY_LANE_DISPLAY_NAME } from "../../../../shared/laneDisplayName";
import React from "react";
import { Archive, ArrowClockwise, ArrowSquareOut, CaretDown, CheckCircle, PushPin } from "@phosphor-icons/react";
import type { ProjectLaneHealth } from "../../../../shared/types/projectHealth";
import type { OpenProjectBinding } from "../../../../shared/types";
import { relativeWhen } from "../../../lib/format";
import { useStorageBytes } from "../storage/useStorageBytes";
import { useLaneReclaim } from "./useLaneReclaim";
import type { BulkLaneArchive, LaneSize, LaneSizeOf } from "./useBulkLaneArchive";
import {
  LANE_FILTERS,
  laneFilterMatches,
  laneNotSelectableReason,
  laneStaleReason,
  laneStatusPill,
  sortLanes,
  type LaneFilter,
} from "./laneListModel";

/** Rows shown before "Show N more". */
const INITIAL_ROWS = 12;

/**
 * Lanes & pull requests › Your lanes: every lane with its status, PR, last
 * activity and size, stale lanes first. Stale lanes that lose nothing when archived can be
 * selected and archived together; the rest go one at a time through the
 * existing archive confirm, which shows what would be lost.
 *
 * Every call goes to the machine that owns the project (`pin`).
 */
export function LaneList({
  lanes,
  staleAfterDays,
  sizeOf,
  archive,
  pin,
  onChanged,
}: {
  lanes: readonly ProjectLaneHealth[];
  staleAfterDays: number;
  sizeOf: LaneSizeOf;
  archive: BulkLaneArchive;
  pin: OpenProjectBinding | null;
  onChanged: () => void;
}) {
  const [filter, setFilter] = React.useState<LaneFilter>("all");
  const [selected, setSelected] = React.useState<ReadonlySet<string>>(() => new Set());
  const [expanded, setExpanded] = React.useState<string | null>(null);
  const [showAll, setShowAll] = React.useState(false);
  const reclaim = useLaneReclaim(pin, onChanged);
  const { bytes: storageBytes } = useStorageBytes();

  const sorted = React.useMemo(() => sortLanes(lanes), [lanes]);
  // Each tile counts exactly the lanes its filter shows.
  const counts = React.useMemo(
    () => Object.fromEntries(LANE_FILTERS.map((option) => [option.id, lanes.filter((lane) => laneFilterMatches(lane, option.id)).length])) as Record<LaneFilter, number>,
    [lanes],
  );
  const filtered = sorted.filter((lane) => laneFilterMatches(lane, filter));
  const visible = showAll ? filtered : filtered.slice(0, INITIAL_ROWS);
  const hidden = filtered.length - visible.length;

  // A lane that left the list (archived elsewhere, or by this page) drops out
  // of the selection too.
  React.useEffect(() => {
    setSelected((current) => {
      const live = new Set(lanes.filter((lane) => laneNotSelectableReason(lane) == null).map((lane) => lane.laneId));
      const next = new Set([...current].filter((id) => live.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [lanes]);

  const selectedLanes = lanes.filter((lane) => selected.has(lane.laneId));
  const selectedBytes = selectedLanes.reduce((sum, lane) => sum + (sizeOf(lane)?.bytes ?? 0), 0);
  const selectableStale = lanes.filter((lane) => lane.stale && laneNotSelectableReason(lane) == null);

  const toggle = (laneId: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(laneId)) next.delete(laneId);
      else next.add(laneId);
      return next;
    });
  };

  const archiveSelected = () => void archive.run(selectedLanes, sizeOf).then((ran) => { if (ran) setSelected(new Set()); });

  if (lanes.length === 0) {
    return <div className="ade-modern-muted">No lanes yet.</div>;
  }

  return (
    <div className="ade-lanes">
      <div className="ade-lanes-toolbar">
        <div className="ade-lanes-tiles" role="group" aria-label="Show lanes">
          {LANE_FILTERS.map((option) => (
            <button
              key={option.id}
              type="button"
              className="ade-lanes-tile"
              data-tone={option.id === "stale" && counts.stale > 0 ? "warn" : undefined}
              aria-pressed={filter === option.id}
              onClick={() => {
                setFilter(option.id);
                setShowAll(false);
              }}
            >
              <span className="ade-lanes-tile-count kit-num">{counts[option.id]}</span>
              <span className="ade-lanes-tile-label">{option.label}</span>
            </button>
          ))}
        </div>
        <div className="ade-lanes-toolbar-actions">
          {selected.size === 0 && selectableStale.length > 0 ? (
            <button
              type="button"
              className="ade-modern-btn"
              data-size="sm"
              title="Stale lanes with nothing to lose. The others need a look first (Archive…)."
              onClick={() => setSelected(new Set(selectableStale.map((lane) => lane.laneId)))}
            >
              Select {selectableStale.length} safe to archive
            </button>
          ) : null}
          {selected.size > 0 ? (
            <>
              <button type="button" className="ade-modern-btn" data-variant="ghost" data-size="sm" onClick={() => setSelected(new Set())}>
                Clear
              </button>
              <button
                type="button"
                className="ade-modern-btn"
                data-tone="primary"
                disabled={archive.running}
                onClick={archiveSelected}
              >
                {archive.running ? <ArrowClockwise size={13} className="animate-spin" /> : <Archive size={13} />}
                {`Archive ${selected.size === 1 ? "1 lane" : `${selected.size} lanes`}${selectedBytes > 0 ? ` · frees ${storageBytes(selectedBytes)}` : ""}`}
              </button>
            </>
          ) : null}
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="ade-modern-note" data-tone="ok">
          <CheckCircle size={14} weight="fill" />
          <span>{filter === "stale" ? "No stale lanes." : filter === "changes" ? "No lane has unsaved work." : "Nothing is running."}</span>
        </div>
      ) : (
        <ul className="ade-lanes-list" aria-label="Lanes">
          {/* Column names for the right-hand values; visual only, each row's
              cells already say what they are to a screen reader. */}
          <li className="ade-lanes-headrow" aria-hidden>
            <span />
            <span>Lane</span>
            <span>PR</span>
            <span className="ade-lanes-when">Updated</span>
            <span className="ade-lanes-size">Size</span>
            <span />
          </li>
          {visible.map((lane) => (
            <LaneRow
              key={lane.laneId}
              lane={lane}
              size={sizeOf(lane)}
              staleAfterDays={staleAfterDays}
              selected={selected.has(lane.laneId)}
              open={expanded === lane.laneId}
              onToggleOpen={() => setExpanded((current) => (current === lane.laneId ? null : lane.laneId))}
              onToggleSelect={() => toggle(lane.laneId)}
              onArchive={() => void reclaim.open(lane.laneId)}
            />
          ))}
        </ul>
      )}
      {hidden > 0 ? (
        <button type="button" className="ade-health-disclosure" onClick={() => setShowAll(true)}>
          <CaretDown size={11} weight="bold" className="ade-health-caret" />
          Show {hidden} more
        </button>
      ) : null}
      {reclaim.dialog}
    </div>
  );
}

function LaneRow({
  lane,
  size,
  staleAfterDays,
  selected,
  open,
  onToggleOpen,
  onToggleSelect,
  onArchive,
}: {
  lane: ProjectLaneHealth;
  size: LaneSize | null;
  staleAfterDays: number;
  selected: boolean;
  open: boolean;
  onToggleOpen: () => void;
  onToggleSelect: () => void;
  onArchive: () => void;
}) {
  const { measured } = useStorageBytes();
  const primary = lane.laneType === "primary";
  const blockedReason = laneNotSelectableReason(lane);
  const pill = laneStatusPill(lane);
  const detailsId = `lane-row-details-${lane.laneId}`;
  return (
    <li className="ade-lanes-row" data-stale={lane.stale ? "true" : undefined} data-open={open || undefined}>
      <div className="ade-lanes-row-main">
        <span className="ade-lanes-check">
          {primary ? (
            <PushPin size={13} weight="fill" aria-label={PRIMARY_LANE_DISPLAY_NAME} />
          ) : (
            <input
              type="checkbox"
              checked={selected}
              disabled={blockedReason != null}
              title={blockedReason ?? `Select ${lane.name}`}
              aria-label={blockedReason ? `${lane.name}: ${blockedReason}` : `Select ${lane.name}`}
              onChange={onToggleSelect}
            />
          )}
        </span>
        <button
          type="button"
          className="ade-lanes-row-toggle"
          aria-expanded={open}
          aria-controls={detailsId}
          onClick={onToggleOpen}
        >
          <span className="ade-lanes-name" title={laneDisplayName(lane)}>{laneDisplayName(lane)}</span>
          <span className="kit-tag" data-tone={pill.tone}>{pill.label}</span>
          {lane.runningSessions > 0 ? (
            <span className="kit-tag ade-lanes-running"><span className="kit-dot" data-state="accent" aria-hidden />Running</span>
          ) : null}
          {lane.stale && lane.dirty ? <span className="kit-tag" data-tone="warn">Changes</span> : null}
          {lane.stale && (lane.unpushedCommits ?? 0) > 0 ? <span className="kit-tag" data-tone="warn">Unpushed</span> : null}
        </button>
        <span className="ade-lanes-pr">
          {lane.pr ? (
            <span className="ade-lanes-pr-chip" data-state={lane.pr.state}>#{lane.pr.number} {lane.pr.state}</span>
          ) : null}
        </span>
        <span className="ade-lanes-when kit-num">{lane.lastActivityAt ? relativeWhen(lane.lastActivityAt) : "—"}</span>
        <span
          className="ade-lanes-size kit-num"
          title={!primary && size?.measuredAt ? `Measured ${relativeWhen(size.measuredAt)}` : undefined}
        >
          {primary ? "" : size ? measured(size.bytes, size.partial) : "—"}
        </span>
        <span className="ade-lanes-action">
          {!primary && blockedReason != null && lane.runningSessions === 0 ? (
            <button type="button" className="ade-modern-btn" data-size="sm" title="Shows what would be lost first" onClick={onArchive}>
              Archive…
            </button>
          ) : null}
        </span>
      </div>
      {open ? (
        <div className="ade-lanes-row-details" id={detailsId}>
          <dl className="ade-modern-facts">
            {lane.stale ? (
              <>
                <dt>Why stale</dt>
                <dd>{laneStaleReason(lane, staleAfterDays)}</dd>
              </>
            ) : null}
            <dt>Branch</dt>
            <dd className="ade-modern-path">{lane.branch ?? "No branch"}</dd>
            <dt>Folder</dt>
            <dd className="ade-modern-path" title={lane.worktreePath}>
              {lane.worktreePath}
              {lane.folderExists ? "" : " (missing)"}
            </dd>
            {lane.dirty != null || lane.unpushedCommits != null ? (
              <>
                <dt>Unsaved work</dt>
                <dd>
                  {[
                    lane.dirty ? `${lane.changedFileCount ?? "Some"} changed ${lane.changedFileCount === 1 ? "file" : "files"}` : null,
                    (lane.unpushedCommits ?? 0) > 0 ? `${lane.unpushedCommits} unpushed ${lane.unpushedCommits === 1 ? "commit" : "commits"}` : null,
                    lane.runningSessions > 0 ? `${lane.runningSessions} running ${lane.runningSessions === 1 ? "chat or terminal" : "chats or terminals"}` : null,
                  ].filter(Boolean).join(" · ") || "None"}
                </dd>
              </>
            ) : null}
            {lane.pr ? (
              <>
                <dt>Pull request</dt>
                <dd>
                  {lane.pr.url ? (
                    <button
                      type="button"
                      className="ade-modern-btn"
                      data-variant="link"
                      onClick={() => void window.ade.app.openExternal(lane.pr!.url!)}
                    >
                      #{lane.pr.number} {lane.pr.state}
                      <ArrowSquareOut size={11} style={{ marginLeft: 4 }} />
                    </button>
                  ) : `#${lane.pr.number} ${lane.pr.state}`}
                  {lane.pr.mergedAt ? <span className="ade-modern-muted"> · merged {relativeWhen(lane.pr.mergedAt)}</span> : null}
                </dd>
              </>
            ) : null}
          </dl>
          {!primary ? (
            <div>
              <button type="button" className="ade-modern-btn" data-size="sm" onClick={onArchive}>
                <Archive size={12} />
                Archive…
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}
