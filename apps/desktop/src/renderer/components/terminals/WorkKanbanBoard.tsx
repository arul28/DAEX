import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CheckCircle,
  Clock,
  DesktopTower,
  GitPullRequest,
  Moon,
  PencilSimple,
} from "@phosphor-icons/react";
import type { LaneSummary, PrSummary, TerminalSessionSummary } from "../../../shared/types";
import { cn } from "../ui/cn";
import { COLORS } from "../lanes/laneDesignTokens";
import { resolveLaneAccentColor } from "../../../shared/laneColorPalette";
import { relativeTimeCompact } from "../../lib/format";
import {
  WORK_BOARD_COLUMN_LABEL,
  WORK_BOARD_WAITING_REASON_LABEL,
  type WorkBoardColumn,
} from "../../../shared/types/chat";
import type { WorkBoardWaitingReason } from "./useWorkSessions";
import {
  defaultSessionLabel,
  primarySessionLabel,
  sessionActivityInstant,
} from "../../lib/sessions";
import {
  UNGROUPED_WORK_GROUP_KEY,
  buildSessionLivingBrief,
  resolveWorkGroupAccentColor,
  workGroupKey,
  type SessionLivingBrief,
  type SessionWorkGroup,
} from "../../../shared/workGroups";
import { laneDisplayName } from "../../../shared/laneDisplayName";
import { lanePrStateColor, lanePrStateLabel } from "../../lib/lanePrBadge";
import { LaneIcon } from "../ui/vcsIcons";
import { ToolLogo } from "./ToolLogos";
import { isEffectiveLeadSession } from "../leads/leadApi";
import { GRID_SESSION_DND_MIME } from "../../lib/workGrid";
import {
  WORK_GROUP_SESSION_DND_MIME,
  WorkGroupGlyph,
  clearWorkGroupDrag,
  getActiveWorkGroupDrag,
  startWorkGroupDrag,
} from "./WorkGroupUi";

/* ──────────────────────────────────────────────────────────────────────────
   The Work tab's KANBAN BOARD — crafted DAEX identity, zero clutter.

   - NO colored left border stripe on cards.
   - NO nested bordered boxes or uppercase kickers inside cards.
   - REAL DAEX visual language:
       • Lane icon + real lane accent color
       • Real PR status badge (#3127 Merged, #3142 Open)
       • Workstream Group glyph + accent color
       • Title + at most ONE concise deduplicated context line
       • Footer with real Provider logo + Model / Chat name, diff stats, machine,
         relative time, and 1-click Settle on clean merged PRs.
   - Clicking any card opens the full thread. Right-clicking opens the full
     session context menu. Dragging moves across Status columns or Groups.
   ────────────────────────────────────────────────────────────────────────── */

export const WORK_BOARD_DND_MIME = "application/x-ade-work-board-session";

export type WorkBoardMode = "status" | "groups";

const UNGROUPED_COLUMN_KEY = UNGROUPED_WORK_GROUP_KEY;

type BoardColumnSpec = {
  key: WorkBoardColumn;
  label: string;
  emptyHint: string;
  accent: string;
  droppable: boolean;
  hint: string;
};

export const WORK_BOARD_COLUMNS: readonly BoardColumnSpec[] = [
  {
    key: "needs_you",
    label: WORK_BOARD_COLUMN_LABEL.needs_you,
    emptyHint: "Nothing waiting on you",
    accent: COLORS.warning,
    droppable: true,
    hint: "Blocked on you",
  },
  {
    key: "working",
    label: WORK_BOARD_COLUMN_LABEL.working,
    emptyHint: "No active turns",
    accent: COLORS.info,
    droppable: true,
    hint: "An agent is mid-turn",
  },
  {
    key: "waiting",
    label: WORK_BOARD_COLUMN_LABEL.waiting,
    emptyHint: "Nothing parked",
    accent: COLORS.textMuted,
    droppable: false,
    hint: "Snoozed, or waiting on a scheduled wake or subagent",
  },
  {
    key: "done",
    label: WORK_BOARD_COLUMN_LABEL.done,
    emptyHint: "Nothing finished",
    accent: COLORS.success,
    droppable: true,
    hint: "Finished, idle, or settled",
  },
] as const;

export type WorkKanbanBoardCardContext = {
  lane?: Pick<LaneSummary, "name" | "branchRef" | "status" | "laneType" | "color"> | null;
  primaryPr?: Pick<PrSummary, "githubPrNumber" | "state" | "title" | "additions" | "deletions"> | null;
  machineName?: string | null;
  hasActiveWork?: boolean;
  nestedSubagents?: ReadonlyArray<{
    id: string;
    title: string;
    tone: "running" | "needs_you" | "done" | "muted";
    note?: string | null;
  }>;
};

export type WorkKanbanBoardProps = {
  buckets: Record<WorkBoardColumn, TerminalSessionSummary[]>;
  waitingReasons: ReadonlyMap<string, WorkBoardWaitingReason>;
  onMoveSession: (session: TerminalSessionSummary, column: WorkBoardColumn) => void;
  pulsingSessionIds?: ReadonlyMap<string, string>;
  selectedSessionId?: string | null;
  selectedSessionIds?: ReadonlySet<string>;
  workGroups?: readonly SessionWorkGroup[];
  cardContextFor?: (session: TerminalSessionSummary) => WorkKanbanBoardCardContext;
  onSelectSession?: (session: TerminalSessionSummary, event: React.MouseEvent | React.KeyboardEvent) => void;
  onContextMenuSession?: (session: TerminalSessionSummary, event: React.MouseEvent) => void;
  onAssignWorkGroup?: (session: TerminalSessionSummary, group: SessionWorkGroup | null) => void;
  onEditWorkGroup?: (group: SessionWorkGroup) => void;
  onSettleSessions?: (sessions: readonly TerminalSessionSummary[]) => void;
};

function formatCardModelLabel(session: TerminalSessionSummary): string {
  const rawModel = (session.model ?? "").trim();
  if (rawModel) {
    // Strip vendor prefixes like "anthropic/" or "openai/" for scannable card footers.
    const base = rawModel.includes("/") ? rawModel.split("/").pop() ?? rawModel : rawModel;
    return base.replace(/-\d{8}$/, "");
  }
  return defaultSessionLabel(session.toolType);
}

export function WorkKanbanBoard({
  buckets,
  waitingReasons,
  onMoveSession,
  pulsingSessionIds,
  selectedSessionId = null,
  selectedSessionIds,
  workGroups = [],
  cardContextFor,
  onSelectSession,
  onContextMenuSession,
  onAssignWorkGroup,
  onEditWorkGroup,
  onSettleSessions,
}: WorkKanbanBoardProps) {
  const [boardMode, setBoardMode] = useState<WorkBoardMode>("status");
  const [selectedGroupFilter, setSelectedGroupFilter] = useState<string | null>(null);
  const [dragOverColumn, setDragOverColumn] = useState<WorkBoardColumn | null>(null);
  const [dragOverGroupKey, setDragOverGroupKey] = useState<string | null>(null);

  const draggingRef = useRef<{
    sessionId: string;
    fromColumn: WorkBoardColumn;
    fromGroupKey: string;
  } | null>(null);

  const allBoardSessions = useMemo(() => {
    const out: TerminalSessionSummary[] = [];
    for (const column of WORK_BOARD_COLUMNS) {
      for (const session of buckets[column.key]) out.push(session);
    }
    return out;
  }, [buckets]);

  const sessionById = useMemo(() => {
    const map = new Map<string, TerminalSessionSummary>();
    for (const session of allBoardSessions) map.set(session.id, session);
    return map;
  }, [allBoardSessions]);

  const columnBySessionId = useMemo(() => {
    const map = new Map<string, WorkBoardColumn>();
    for (const column of WORK_BOARD_COLUMNS) {
      for (const session of buckets[column.key]) map.set(session.id, column.key);
    }
    return map;
  }, [buckets]);

  const cardDataBySessionId = useMemo(() => {
    const map = new Map<
      string,
      { ctx: WorkKanbanBoardCardContext | undefined; brief: SessionLivingBrief }
    >();
    for (const session of allBoardSessions) {
      const ctx = cardContextFor?.(session);
      const brief = buildSessionLivingBrief({
        session,
        lane: ctx?.lane ?? null,
        primaryPr: ctx?.primaryPr ?? null,
        nestedSubagents: ctx?.nestedSubagents,
        hasActiveWork: ctx?.hasActiveWork ?? false,
      });
      map.set(session.id, { ctx, brief });
    }
    return map;
  }, [allBoardSessions, cardContextFor]);

  const cleanMergedSessions = useMemo(() => {
    return allBoardSessions.filter((session) => {
      if (session.settledAt || isEffectiveLeadSession(session)) return false;
      return cardDataBySessionId.get(session.id)?.brief.followUp.kind === "clean_done";
    });
  }, [allBoardSessions, cardDataBySessionId]);

  const activeGroupFilter = useMemo(() => {
    if (!selectedGroupFilter) return null;
    if (selectedGroupFilter === UNGROUPED_COLUMN_KEY) return UNGROUPED_COLUMN_KEY;
    return workGroups.some((g) => workGroupKey(g) === selectedGroupFilter || g.id === selectedGroupFilter)
      ? selectedGroupFilter
      : null;
  }, [selectedGroupFilter, workGroups]);

  const filteredBuckets = useMemo(() => {
    if (!activeGroupFilter) return buckets;
    const match = (s: TerminalSessionSummary) =>
      activeGroupFilter === UNGROUPED_COLUMN_KEY
        ? !s.workGroup
        : Boolean(s.workGroup && (workGroupKey(s.workGroup) === activeGroupFilter || s.workGroup.id === activeGroupFilter));
    return {
      needs_you: buckets.needs_you.filter(match),
      working: buckets.working.filter(match),
      waiting: buckets.waiting.filter(match),
      done: buckets.done.filter(match),
    };
  }, [activeGroupFilter, buckets]);

  const groupColumns = useMemo(() => {
    const map = new Map<
      string,
      { group: SessionWorkGroup | null; key: string; label: string; accent: string; sessions: TerminalSessionSummary[] }
    >();
    for (const g of workGroups) {
      const canonicalKey = workGroupKey(g);
      if (map.has(canonicalKey)) continue;
      map.set(canonicalKey, {
        group: g,
        key: canonicalKey,
        label: g.name,
        accent: resolveWorkGroupAccentColor(g.color) ?? "var(--color-accent)",
        sessions: [],
      });
    }
    const ungrouped: TerminalSessionSummary[] = [];
    for (const session of allBoardSessions) {
      const g = session.workGroup;
      if (g) {
        const canonicalKey = workGroupKey(g);
        let col = map.get(canonicalKey);
        if (!col) {
          col = {
            group: g,
            key: canonicalKey,
            label: g.name,
            accent: resolveWorkGroupAccentColor(g.color) ?? "var(--color-accent)",
            sessions: [],
          };
          map.set(canonicalKey, col);
        }
        col.sessions.push(session);
      } else {
        ungrouped.push(session);
      }
    }
    const list = [...map.values()].sort((a, b) => a.label.localeCompare(b.label));
    list.push({
      group: null,
      key: UNGROUPED_COLUMN_KEY,
      label: "Ungrouped",
      accent: COLORS.textMuted,
      sessions: ungrouped,
    });
    return list;
  }, [allBoardSessions, workGroups]);

  const endDrag = useCallback(() => {
    draggingRef.current = null;
    setDragOverColumn(null);
    setDragOverGroupKey(null);
  }, []);

  const canAcceptStatusDrop = useCallback((column: BoardColumnSpec): boolean => {
    if (!column.droppable) return false;
    const dragging = draggingRef.current;
    return Boolean(dragging) && dragging?.fromColumn !== column.key;
  }, []);

  useEffect(() => {
    if (dragOverGroupKey === null && dragOverColumn === null) return undefined;
    const clear = () => {
      setDragOverGroupKey(null);
      setDragOverColumn(null);
    };
    window.addEventListener("dragend", clear, true);
    return () => window.removeEventListener("dragend", clear, true);
  }, [dragOverColumn, dragOverGroupKey]);

  const canAcceptGroupDrop = useCallback(
    (targetKey: string, externalSidebarDrag = false): boolean => {
      if (!onAssignWorkGroup) return false;
      const dragging = draggingRef.current;
      if (dragging) return dragging.fromGroupKey !== targetKey;
      if (!externalSidebarDrag) return false;
      const activeExternal = getActiveWorkGroupDrag();
      if (activeExternal) {
        const externalKey = activeExternal.currentGroupId ?? UNGROUPED_COLUMN_KEY;
        if (externalKey === targetKey) return false;
      }
      return true;
    },
    [onAssignWorkGroup],
  );

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden" data-testid="work-kanban-board">
      {/* Board top toolbar */}
      <div
        className="flex shrink-0 flex-wrap items-center gap-2.5 border-b border-fg/[0.06] px-3 py-2"
        data-testid="work-kanban-toolbar"
      >
        <div
          className="inline-flex shrink-0 items-center rounded-md border border-fg/[0.08] bg-fg/[0.03] p-0.5"
          role="group"
          aria-label="Board grouping"
        >
          <button
            type="button"
            onClick={() => setBoardMode("status")}
            data-testid="work-kanban-mode-status"
            className={cn(
              "rounded-[5px] px-2.5 py-0.5 text-[11.5px] font-medium transition-colors",
              boardMode === "status"
                ? "bg-fg/[0.11] text-fg"
                : "text-muted-fg/70 hover:text-fg/90",
            )}
          >
            Status
          </button>
          <button
            type="button"
            onClick={() => setBoardMode("groups")}
            data-testid="work-kanban-mode-groups"
            className={cn(
              "rounded-[5px] px-2.5 py-0.5 text-[11.5px] font-medium transition-colors",
              boardMode === "groups"
                ? "bg-fg/[0.11] text-fg"
                : "text-muted-fg/70 hover:text-fg/90",
            )}
          >
            Groups
          </button>
        </div>

        {/* Workstream group quick filter with real group icons */}
        {boardMode === "status" && workGroups.length > 0 ? (
          <div className="flex min-w-0 flex-wrap items-center gap-1" data-testid="work-kanban-group-pills">
            <button
              type="button"
              onClick={() => setSelectedGroupFilter(null)}
              className={cn(
                "rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors",
                activeGroupFilter === null
                  ? "bg-fg/[0.09] text-fg"
                  : "text-muted-fg/65 hover:bg-fg/[0.04] hover:text-fg/90",
              )}
            >
              All
            </button>
            {workGroups.map((group) => {
              const gKey = workGroupKey(group);
              const selected = activeGroupFilter === gKey || activeGroupFilter === group.id;
              return (
                <button
                  key={gKey}
                  type="button"
                  onClick={() => setSelectedGroupFilter(selected ? null : gKey)}
                  className={cn(
                    "inline-flex max-w-[11rem] items-center gap-1.5 rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors",
                    selected
                      ? "bg-fg/[0.10] text-fg"
                      : "text-muted-fg/70 hover:bg-fg/[0.04] hover:text-fg/90",
                  )}
                >
                  <WorkGroupGlyph icon={group.icon} color={group.color} size={11} />
                  <span className="truncate">{group.name}</span>
                </button>
              );
            })}
            <button
              type="button"
              onClick={() =>
                setSelectedGroupFilter(
                  activeGroupFilter === UNGROUPED_COLUMN_KEY ? null : UNGROUPED_COLUMN_KEY,
                )
              }
              className={cn(
                "rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors",
                activeGroupFilter === UNGROUPED_COLUMN_KEY
                  ? "bg-fg/[0.10] text-fg"
                  : "text-muted-fg/65 hover:bg-fg/[0.04] hover:text-fg/90",
              )}
            >
              Ungrouped
            </button>
          </div>
        ) : null}

        <div className="ml-auto flex shrink-0 items-center gap-2">
          {cleanMergedSessions.length > 0 && onSettleSessions ? (
            <button
              type="button"
              onClick={() => onSettleSessions(cleanMergedSessions)}
              data-testid="work-kanban-settle-clean-merged"
              className="inline-flex items-center gap-1.5 rounded-md border border-emerald-400/25 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-emerald-300 transition-colors hover:bg-emerald-500/20"
              title="Settle active chats whose linked PR merged cleanly"
            >
              <CheckCircle size={12} weight="fill" aria-hidden />
              <span>Settle {cleanMergedSessions.length} merged</span>
            </button>
          ) : null}
        </div>
      </div>

      {/* Board columns */}
      {boardMode === "status" ? (
        <div className="flex min-h-0 flex-1 items-stretch gap-2.5 overflow-x-auto overflow-y-hidden p-3">
          {WORK_BOARD_COLUMNS.map((column) => {
            const sessions = filteredBuckets[column.key];
            const active = dragOverColumn === column.key;
            return (
              <section
                key={column.key}
                tabIndex={0}
                role="region"
                aria-label={`${column.label}, ${sessions.length} ${sessions.length === 1 ? "session" : "sessions"}. ${column.hint}.`}
                data-testid={`work-board-column-${column.key}`}
                data-column-active={active ? "true" : undefined}
                className={cn(
                  "flex min-h-0 min-w-[14.5rem] flex-1 basis-0 flex-col rounded-xl border transition-colors duration-100",
                  "outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-accent)]",
                )}
                style={{
                  background: active
                    ? `color-mix(in srgb, ${column.accent} 6%, transparent)`
                    : "color-mix(in srgb, var(--color-fg) 1.5%, transparent)",
                  borderColor: active
                    ? `color-mix(in srgb, ${column.accent} 40%, transparent)`
                    : "color-mix(in srgb, var(--color-border) 48%, transparent)",
                }}
                onDragOver={(event) => {
                  if (!event.dataTransfer.types.includes(WORK_BOARD_DND_MIME)) return;
                  if (!canAcceptStatusDrop(column)) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = "move";
                  setDragOverColumn((previous) => (previous === column.key ? previous : column.key));
                }}
                onDragLeave={(event) => {
                  if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                  setDragOverColumn((previous) => (previous === column.key ? null : previous));
                }}
                onDrop={(event) => {
                  const sessionId = draggingRef.current?.sessionId
                    ?? event.dataTransfer.getData(WORK_BOARD_DND_MIME);
                  const accepted = canAcceptStatusDrop(column);
                  endDrag();
                  if (!accepted || !sessionId) return;
                  const session = sessionById.get(sessionId);
                  if (!session) return;
                  event.preventDefault();
                  onMoveSession(session, column.key);
                }}
              >
                <div
                  className="flex h-9 shrink-0 items-center gap-2 border-b border-fg/[0.06] px-3"
                  data-testid={`work-board-header-${column.key}`}
                  title={column.hint}
                >
                  <span
                    aria-hidden
                    className="h-2 w-2 shrink-0 rounded-full"
                    style={{ background: column.accent }}
                  />
                  <span className="min-w-0 flex-1 truncate text-[12px] font-semibold text-fg/90">
                    {column.label}
                  </span>
                  <span
                    className="shrink-0 font-mono text-[11px] tabular-nums text-muted-fg/55"
                    data-testid={`work-board-count-${column.key}`}
                  >
                    {sessions.length}
                  </span>
                </div>

                <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden p-2">
                  {sessions.length === 0 ? (
                    <p
                      className="px-1.5 py-2 text-[11.5px] text-muted-fg/45"
                      data-testid={`work-board-empty-${column.key}`}
                    >
                      {column.emptyHint}
                    </p>
                  ) : (
                    <div className="flex flex-col gap-2">
                      {sessions.map((session) => {
                        const data = cardDataBySessionId.get(session.id);
                        return (
                          <BoardSessionCard
                            key={session.id}
                            session={session}
                            column={column.key}
                            ctx={data?.ctx}
                            brief={data?.brief ?? null}
                            waitingReason={waitingReasons.get(session.id) ?? null}
                            pulsing={pulsingSessionIds?.has(session.id) ?? false}
                            selected={selectedSessionId === session.id}
                            multiSelected={selectedSessionIds?.has(session.id) ?? false}
                            showGroupInCard
                            showStatusInCard={false}
                            onSelect={onSelectSession ? (e) => onSelectSession(session, e) : undefined}
                            onContextMenu={onContextMenuSession ? (e) => onContextMenuSession(session, e) : undefined}
                            onQuickSettle={onSettleSessions ? () => onSettleSessions([session]) : undefined}
                            onDragStart={(sessionId) => {
                              draggingRef.current = {
                                sessionId,
                                fromColumn: column.key,
                                fromGroupKey: session.workGroup ? workGroupKey(session.workGroup) : UNGROUPED_COLUMN_KEY,
                              };
                            }}
                            onDragEnd={endDrag}
                          />
                        );
                      })}
                    </div>
                  )}
                  {active ? (
                    <div
                      aria-hidden
                      data-testid={`work-board-drop-indicator-${column.key}`}
                      className="mt-2 h-10 rounded-lg border border-dashed"
                      style={{
                        borderColor: `color-mix(in srgb, ${column.accent} 50%, transparent)`,
                        background: `color-mix(in srgb, ${column.accent} 7%, transparent)`,
                      }}
                    />
                  ) : null}
                </div>
              </section>
            );
          })}
        </div>
      ) : (
        <div
          className="flex min-h-0 flex-1 items-stretch gap-2.5 overflow-x-auto overflow-y-hidden p-3"
          data-testid="work-kanban-groups-grid"
        >
          {groupColumns.map((col) => {
            const active = dragOverGroupKey === col.key;
            return (
              <section
                key={col.key}
                tabIndex={0}
                role="region"
                aria-label={`${col.label}, ${col.sessions.length} ${col.sessions.length === 1 ? "session" : "sessions"}.`}
                data-testid={`work-board-group-column-${col.key}`}
                data-column-active={active ? "true" : undefined}
                className={cn(
                  "flex min-h-0 min-w-[15rem] flex-1 basis-0 flex-col rounded-xl border transition-colors duration-100",
                  "outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-accent)]",
                )}
                style={{
                  background: active
                    ? `color-mix(in srgb, ${col.accent} 7%, transparent)`
                    : "color-mix(in srgb, var(--color-fg) 1.5%, transparent)",
                  borderColor: active
                    ? `color-mix(in srgb, ${col.accent} 42%, transparent)`
                    : "color-mix(in srgb, var(--color-border) 48%, transparent)",
                }}
                onDragOver={(event) => {
                  const hasBoardMime = event.dataTransfer.types.includes(WORK_BOARD_DND_MIME);
                  const hasSidebarMime = event.dataTransfer.types.includes(WORK_GROUP_SESSION_DND_MIME);
                  if (!hasBoardMime && !hasSidebarMime) return;
                  if (!canAcceptGroupDrop(col.key, hasSidebarMime)) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = "move";
                  setDragOverGroupKey((previous) => (previous === col.key ? previous : col.key));
                }}
                onDragLeave={(event) => {
                  if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                  setDragOverGroupKey((previous) => (previous === col.key ? null : previous));
                }}
                onDrop={(event) => {
                  let sessionId = draggingRef.current?.sessionId
                    ?? event.dataTransfer.getData(WORK_BOARD_DND_MIME);
                  let fromExternalSidebar = false;
                  let externalCurrentGroupId: string | null | undefined;
                  if (!sessionId) {
                    const groupRaw = event.dataTransfer.getData(WORK_GROUP_SESSION_DND_MIME);
                    if (groupRaw) {
                      try {
                        const parsed = JSON.parse(groupRaw) as { sessionId?: string; currentGroupId?: string | null };
                        if (parsed?.sessionId) {
                          sessionId = parsed.sessionId;
                          fromExternalSidebar = true;
                          externalCurrentGroupId = parsed.currentGroupId ?? null;
                        }
                      } catch {
                        // Ignore malformed drop payloads.
                      }
                    }
                  }
                  const accepted = canAcceptGroupDrop(col.key, fromExternalSidebar);
                  endDrag();
                  if (!accepted || !sessionId || !onAssignWorkGroup) return;
                  const externalGroupKey = externalCurrentGroupId ?? UNGROUPED_COLUMN_KEY;
                  if (fromExternalSidebar && externalGroupKey === col.key) return;
                  const session = sessionById.get(sessionId);
                  if (!session) return;
                  event.preventDefault();
                  onAssignWorkGroup(session, col.group);
                }}
              >
                <div className="flex h-9 shrink-0 items-center gap-2 border-b border-fg/[0.06] px-3">
                  {col.group ? (
                    <WorkGroupGlyph icon={col.group.icon} color={col.group.color} size={14} />
                  ) : (
                    <span
                      aria-hidden
                      className="h-2 w-2 shrink-0 rounded-full bg-muted-fg/45"
                    />
                  )}
                  <span className="min-w-0 flex-1 truncate text-[12px] font-semibold text-fg/92">
                    {col.label}
                  </span>
                  {col.group && onEditWorkGroup ? (
                    <button
                      type="button"
                      onClick={() => onEditWorkGroup(col.group!)}
                      className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-fg/55 transition-colors hover:bg-fg/[0.08] hover:text-fg"
                      title={`Edit ${col.label}`}
                      aria-label={`Edit ${col.label}`}
                    >
                      <PencilSimple size={11} aria-hidden />
                    </button>
                  ) : null}
                  <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-fg/55">
                    {col.sessions.length}
                  </span>
                </div>

                <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden p-2">
                  {col.sessions.length === 0 ? (
                    <p className="px-1.5 py-2 text-[11.5px] text-muted-fg/45">
                      Drop a thread here
                    </p>
                  ) : (
                    <div className="flex flex-col gap-2">
                      {col.sessions.map((session) => {
                        const statusCol = columnBySessionId.get(session.id) ?? "done";
                        const data = cardDataBySessionId.get(session.id);
                        return (
                          <BoardSessionCard
                            key={session.id}
                            session={session}
                            column={statusCol}
                            ctx={data?.ctx}
                            brief={data?.brief ?? null}
                            waitingReason={waitingReasons.get(session.id) ?? null}
                            pulsing={pulsingSessionIds?.has(session.id) ?? false}
                            selected={selectedSessionId === session.id}
                            multiSelected={selectedSessionIds?.has(session.id) ?? false}
                            showGroupInCard={false}
                            showStatusInCard
                            onSelect={onSelectSession ? (e) => onSelectSession(session, e) : undefined}
                            onContextMenu={onContextMenuSession ? (e) => onContextMenuSession(session, e) : undefined}
                            onQuickSettle={onSettleSessions ? () => onSettleSessions([session]) : undefined}
                            onDragStart={(sessionId) => {
                              draggingRef.current = {
                                sessionId,
                                fromColumn: statusCol,
                                fromGroupKey: col.key,
                              };
                            }}
                            onDragEnd={endDrag}
                          />
                        );
                      })}
                    </div>
                  )}
                  {active ? (
                    <div
                      aria-hidden
                      className="mt-2 h-10 rounded-lg border border-dashed"
                      style={{
                        borderColor: `color-mix(in srgb, ${col.accent} 50%, transparent)`,
                        background: `color-mix(in srgb, ${col.accent} 7%, transparent)`,
                      }}
                    />
                  ) : null}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}

function BoardSessionCard({
  session,
  column,
  ctx,
  brief,
  waitingReason,
  pulsing,
  selected,
  multiSelected,
  showGroupInCard,
  showStatusInCard,
  onSelect,
  onContextMenu,
  onQuickSettle,
  onDragStart,
  onDragEnd,
}: {
  session: TerminalSessionSummary;
  column: WorkBoardColumn;
  ctx: WorkKanbanBoardCardContext | undefined;
  brief: SessionLivingBrief | null;
  waitingReason: WorkBoardWaitingReason | null;
  pulsing: boolean;
  selected: boolean;
  multiSelected: boolean;
  showGroupInCard: boolean;
  showStatusInCard: boolean;
  onSelect?: (event: React.MouseEvent | React.KeyboardEvent) => void;
  onContextMenu?: (event: React.MouseEvent) => void;
  onQuickSettle?: () => void;
  onDragStart: (sessionId: string) => void;
  onDragEnd: () => void;
}) {
  const [dragging, setDragging] = useState(false);
  const title = primarySessionLabel(session);
  const activityIso = sessionActivityInstant(session);
  const activityLabel = relativeTimeCompact(activityIso) || null;
  const lane = ctx?.lane ?? null;
  const primaryPr = ctx?.primaryPr ?? null;
  const laneLabel = lane ? laneDisplayName(lane) : null;
  const laneColor = resolveLaneAccentColor(lane);
  const modelLabel = formatCardModelLabel(session);
  const prColor = primaryPr ? lanePrStateColor(primaryPr.state) : null;

  // Exactly ONE concise context line — never repeating title/note/preview.
  const contextLine = useMemo<{
    kind: "waiting" | "activity" | "note";
    text: string;
    activityBadge?: string | null;
  } | null>(() => {
    const titleLower = title.trim().toLowerCase();
    const pick = (candidate: string | null | undefined): string | null => {
      const t = candidate?.trim();
      if (!t || t.toLowerCase() === titleLower) return null;
      return t;
    };
    if (brief?.waitingOnYou) {
      return { kind: "waiting", text: brief.waitingOnYou };
    }
    const activityBadge = brief?.activeTasks[0]?.label ?? null;
    const text = pick(brief?.liveNote) ?? pick(brief?.asked) ?? pick(brief?.latestOutput);
    if (activityBadge && text) {
      return { kind: "activity", text, activityBadge };
    }
    if (text) {
      return { kind: "note", text };
    }
    if (activityBadge) {
      return { kind: "activity", text: activityBadge };
    }
    return null;
  }, [brief, title]);

  const followUpKind = !session.settledAt ? brief?.followUp.kind ?? "none" : "none";
  const canQuickSettle = Boolean(onQuickSettle && followUpKind === "clean_done" && !isEffectiveLeadSession(session));

  const statusMeta = useMemo(() => {
    if (!showStatusInCard) return null;
    if (column === "needs_you") return { label: "Needs you", color: COLORS.warning };
    if (column === "working") return { label: "Working", color: COLORS.info };
    if (column === "waiting") return { label: "Waiting", color: COLORS.textMuted };
    return null;
  }, [column, showStatusInCard]);

  const hasPrDiff = Boolean(
    primaryPr && ((primaryPr.additions ?? 0) > 0 || (primaryPr.deletions ?? 0) > 0),
  );

  return (
    <div
      role="button"
      tabIndex={0}
      draggable
      data-testid={`work-board-card-${session.id}`}
      data-board-column={column}
      data-selected={selected || multiSelected ? "true" : undefined}
      aria-pressed={selected || multiSelected}
      data-dragging={dragging ? "true" : undefined}
      data-board-move-pending={pulsing ? "true" : undefined}
      onClick={(event) => onSelect?.(event)}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onSelect?.(event);
        }
      }}
      onContextMenu={(event) => onContextMenu?.(event)}
      onDragStart={(event) => {
        event.dataTransfer.setData(WORK_BOARD_DND_MIME, session.id);
        event.dataTransfer.setData(GRID_SESSION_DND_MIME, session.id);
        const currentGroupKey = session.workGroup ? workGroupKey(session.workGroup) : null;
        event.dataTransfer.setData(
          WORK_GROUP_SESSION_DND_MIME,
          JSON.stringify({
            sessionId: session.id,
            currentGroupId: currentGroupKey,
          }),
        );
        startWorkGroupDrag({
          sessionIds: [session.id],
          currentGroupId: currentGroupKey,
        });
        event.dataTransfer.effectAllowed = "copyMove";
        setDragging(true);
        onDragStart(session.id);
      }}
      onDragEnd={() => {
        clearWorkGroupDrag();
        setDragging(false);
        onDragEnd();
      }}
      className={cn(
        "group/board-card relative flex cursor-pointer flex-col gap-2 rounded-xl border p-3 text-left transition-colors duration-100",
        selected || multiSelected
          ? "border-[color-mix(in_srgb,var(--color-accent)_55%,transparent)] bg-[color-mix(in_srgb,var(--color-accent)_8%,transparent)]"
          : "border-fg/[0.08] bg-[color-mix(in_srgb,var(--color-fg)_2.5%,transparent)] hover:border-fg/[0.16] hover:bg-[color-mix(in_srgb,var(--color-fg)_4.5%,transparent)]",
        "outline-none focus-visible:border-[var(--color-accent)]",
        dragging && "opacity-45",
        pulsing && "animate-pulse",
      )}
    >
      {/* Row 1: Group glyph (Status mode) + Lane (in real lane accent) + PR pill */}
      <div className="flex items-center gap-1.5 text-[11px] leading-none">
        {showGroupInCard && session.workGroup && primaryPr ? (
          <span
            className="inline-flex shrink-0 items-center"
            title={`Group: ${session.workGroup.name}`}
          >
            <WorkGroupGlyph icon={session.workGroup.icon} color={session.workGroup.color} size={11} />
          </span>
        ) : null}

        {laneLabel ? (
          <span
            className="inline-flex min-w-0 shrink items-center gap-1 font-medium"
            style={{ color: laneColor ?? "var(--color-muted-fg)" }}
          >
            <LaneIcon size={11} weight="regular" className="shrink-0" />
            <span className="truncate">{laneLabel}</span>
          </span>
        ) : null}

        {showGroupInCard && session.workGroup && !primaryPr ? (
          <span className="inline-flex min-w-0 shrink items-center gap-1 text-muted-fg/70">
            <span aria-hidden className="text-muted-fg/35">·</span>
            <WorkGroupGlyph icon={session.workGroup.icon} color={session.workGroup.color} size={10} />
            <span className="truncate">{session.workGroup.name}</span>
          </span>
        ) : null}

        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          {followUpKind === "optional_followup" ? (
            <span
              className="rounded px-1.5 py-0.5 text-[9.5px] font-medium text-[var(--color-accent)] bg-[color-mix(in_srgb,var(--color-accent)_12%,transparent)]"
              title={brief?.followUp.label ?? "Optional follow-up"}
            >
              follow-up?
            </span>
          ) : null}
          {primaryPr && prColor ? (
            <span
              className="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums"
              style={{
                color: prColor,
                background: `color-mix(in srgb, ${prColor} 12%, transparent)`,
              }}
            >
              <span aria-hidden className="h-1.5 w-1.5 rounded-full" style={{ background: prColor }} />
              #{primaryPr.githubPrNumber} {lanePrStateLabel(primaryPr.state)}
            </span>
          ) : statusMeta ? (
            <span
              className="inline-flex items-center gap-1 text-[10.5px] font-medium"
              style={{ color: statusMeta.color }}
            >
              <span aria-hidden className="h-1.5 w-1.5 rounded-full" style={{ background: statusMeta.color }} />
              {statusMeta.label}
            </span>
          ) : null}
        </span>
      </div>

      {/* Row 2: Crisp title */}
      <div className="line-clamp-2 text-[13px] font-semibold leading-snug text-fg/95">
        {title}
      </div>

      {/* Row 3: Single concise context line (no nested boxes, no repetition) */}
      {contextLine ? (
        <p
          className={cn(
            "line-clamp-2 text-[12px] leading-relaxed",
            contextLine.kind === "waiting" ? "text-amber-200/90" : "text-muted-fg/80",
          )}
        >
          {contextLine.kind === "waiting" ? (
            <span aria-hidden className="mr-1.5 inline-block h-1.5 w-1.5 -translate-y-px rounded-full bg-amber-400" />
          ) : contextLine.kind === "activity" && contextLine.activityBadge ? (
            <span className="mr-1.5 inline-flex items-center gap-1 align-middle text-[10.5px] font-medium text-sky-400">
              <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-sky-400" />
              {contextLine.activityBadge}
              <span aria-hidden className="text-muted-fg/40">·</span>
            </span>
          ) : null}
          {contextLine.text}
        </p>
      ) : null}

      {/* Row 4: Model / Chat info + Machine + Diff + Time + Quick Settle */}
      <div className="mt-0.5 flex items-center gap-2 border-t border-fg/[0.06] pt-2 text-[11px] text-muted-fg/70">
        <span className="inline-flex min-w-0 shrink items-center gap-1.5">
          <ToolLogo toolType={session.toolType} size={15} className="shrink-0" />
          <span className="truncate font-medium text-fg/75">{modelLabel}</span>
        </span>

        {ctx?.machineName ? (
          <span className="inline-flex shrink-0 items-center gap-1 text-[10.5px] text-amber-400/85">
            <DesktopTower size={11} weight="duotone" aria-hidden />
            <span className="max-w-[5.5rem] truncate">{ctx.machineName}</span>
          </span>
        ) : null}

        {waitingReason ? (
          <span
            className="inline-flex shrink-0 items-center gap-1 text-[10.5px] text-muted-fg/70"
            data-testid={`work-board-waiting-${session.id}`}
          >
            {waitingReason === "snoozed" ? (
              <Moon size={10} weight="fill" aria-hidden />
            ) : waitingReason === "scheduled" || waitingReason === "subagent" ? (
              <Clock size={10} aria-hidden />
            ) : (
              <GitPullRequest size={10} aria-hidden />
            )}
            <span className="truncate">{WORK_BOARD_WAITING_REASON_LABEL[waitingReason]}</span>
          </span>
        ) : null}

        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          {hasPrDiff && primaryPr ? (
            <span className="font-mono text-[10px] tabular-nums">
              <span className="text-emerald-400/80">+{primaryPr.additions}</span>
              {" "}
              <span className="text-rose-400/80">-{primaryPr.deletions}</span>
            </span>
          ) : null}
          {canQuickSettle ? (
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                onQuickSettle?.();
              }}
              className="rounded border border-emerald-400/25 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300 transition-colors hover:bg-emerald-500/20"
            >
              Settle
            </button>
          ) : activityLabel ? (
            <span className="tabular-nums text-muted-fg/55" title={`Last activity ${activityIso}`}>
              {activityLabel}
            </span>
          ) : null}
        </span>
      </div>
    </div>
  );
}
