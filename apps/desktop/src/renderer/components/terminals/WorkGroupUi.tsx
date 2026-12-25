import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  ArrowUUpLeft,
  Bug,
  Check,
  CheckCircle,
  Cloud,
  Compass,
  Flame,
  Folder,
  Lightning,
  Palette,
  PencilSimple,
  Plus,
  Rocket,
  Shield,
  Sparkle,
  Stack,
  Trash,
  Wrench,
  type Icon as PhosphorIcon,
} from "@phosphor-icons/react";
import {
  WORK_GROUP_COLOR_HEX,
  WORK_GROUP_COLOR_KEYS,
  WORK_GROUP_ICON_KEYS,
  createSessionWorkGroupId,
  normalizeSessionWorkGroup,
  resolveWorkGroupAccentColor,
  type SessionWorkGroup,
  type WorkGroupColorKey,
  type WorkGroupIconKey,
} from "../../../shared/workGroups";
import type { OpenProjectBinding } from "../../../shared/types";
import { cn } from "../ui/cn";
import { ContextMenu, type ContextMenuEntry } from "../ui/ContextMenu";
import { Dialog } from "../ui/dialog";
import { showToast } from "../app/toast/toastStore";
import { personErrorText } from "../../lib/format";
import { cloudMachineKeyAtRest } from "../../state/cloudSavedChatsSync";
import { editSavedCloudSessions, editSavedWorkGroup } from "../../state/cloudSavedSessionEdits";

/** Drag-and-drop payload when moving a session card into/out of a Workstream Group. */
export const WORK_GROUP_SESSION_DND_MIME = "application/x-ade-work-group-session";
/** Drag-and-drop payload when moving an entire lane's active sessions into/out of a Workstream Group. */
export const WORK_GROUP_LANE_DND_MIME = "application/x-ade-work-group-lane";

export type WorkGroupDragPayload = {
  sessionId: string;
  currentGroupId?: string | null;
};

export type WorkGroupLaneDragPayload = {
  sessionIds: string[];
  currentGroupId?: string | null;
};

/**
 * In-flight Workstream Group drag state.
 *
 * Browsers hide `dataTransfer.getData()` during `dragover`, so targets read
 * this tiny store to decide immediately whether a drop is allowed (no self-drop
 * or same-group no-op) and what action label to show ("New group" vs "Add to …").
 */
export type ActiveWorkGroupDrag = {
  sessionIds: readonly string[];
  currentGroupId: string | null;
};

let activeWorkGroupDrag: ActiveWorkGroupDrag | null = null;
const activeDragListeners = new Set<() => void>();
let globalDragCleanupInstalled = false;

function notifyActiveDragListeners(): void {
  for (const listener of activeDragListeners) listener();
}

function subscribeActiveWorkGroupDrag(listener: () => void): () => void {
  activeDragListeners.add(listener);
  return () => {
    activeDragListeners.delete(listener);
  };
}

function getHasDraggedGroupedSession(): boolean {
  return activeWorkGroupDrag?.currentGroupId != null;
}

function getFalseServerSnapshot(): boolean {
  return false;
}

function ensureGlobalDragCleanup(): void {
  if (globalDragCleanupInstalled || typeof window === "undefined") return;
  globalDragCleanupInstalled = true;
  const clear = () => {
    if (activeWorkGroupDrag !== null) {
      activeWorkGroupDrag = null;
      notifyActiveDragListeners();
    }
  };
  const clearAfterDispatch = () => {
    // Defer past the synchronous `drop` dispatch so target `onDrop` handlers
    // still see `activeWorkGroupDrag` before cleanup runs. Capture the active
    // drag reference so a new drag started before the macrotask is not wiped.
    const captured = activeWorkGroupDrag;
    window.setTimeout(() => {
      if (activeWorkGroupDrag === captured && activeWorkGroupDrag !== null) {
        activeWorkGroupDrag = null;
        notifyActiveDragListeners();
      }
    }, 0);
  };
  window.addEventListener("dragend", clear, true);
  window.addEventListener("drop", clearAfterDispatch, true);
}

export function startWorkGroupDrag(drag: ActiveWorkGroupDrag): void {
  ensureGlobalDragCleanup();
  activeWorkGroupDrag = {
    sessionIds: drag.sessionIds,
    currentGroupId: drag.currentGroupId ?? null,
  };
  notifyActiveDragListeners();
}

export function clearWorkGroupDrag(): void {
  if (activeWorkGroupDrag === null) return;
  activeWorkGroupDrag = null;
  notifyActiveDragListeners();
}

export function getActiveWorkGroupDrag(): ActiveWorkGroupDrag | null {
  return activeWorkGroupDrag;
}

/** True only while a session or lane that already belongs to a group is being dragged. */
export function useHasDraggedGroupedSession(): boolean {
  return useSyncExternalStore(
    subscribeActiveWorkGroupDrag,
    getHasDraggedGroupedSession,
    getFalseServerSnapshot,
  );
}

export function hasWorkGroupDragMime(dt: DataTransfer): boolean {
  return dt.types.includes(WORK_GROUP_SESSION_DND_MIME) || dt.types.includes(WORK_GROUP_LANE_DND_MIME);
}

/**
 * Decide what dropping `drag` onto `targetSessionIds` (in `targetGroupId`) will
 * do, or `null` when the drop would be a self-drop or same-group no-op.
 */
export function resolveWorkGroupDropKind(
  drag: ActiveWorkGroupDrag | null,
  targetSessionIds: readonly string[],
  targetGroupId: string | null,
): "create" | "add" | null {
  if (!drag || drag.sessionIds.length === 0 || targetSessionIds.length === 0) return null;
  const draggedSet = new Set(drag.sessionIds);
  const hasDistinctTarget = targetSessionIds.some((id) => !draggedSet.has(id));
  if (!hasDistinctTarget) return null;
  if (targetGroupId) {
    return drag.currentGroupId === targetGroupId ? null : "add";
  }
  return "create";
}

/** Parse a session- or lane-level Workstream Group drag payload on `drop`. */
export function readWorkGroupDropPayload(dt: DataTransfer): ActiveWorkGroupDrag | null {
  const laneRaw = dt.getData(WORK_GROUP_LANE_DND_MIME);
  if (laneRaw) {
    try {
      const parsed = JSON.parse(laneRaw) as WorkGroupLaneDragPayload;
      if (Array.isArray(parsed?.sessionIds)) {
        const sessionIds = parsed.sessionIds.filter((id): id is string => typeof id === "string" && id.length > 0);
        if (sessionIds.length > 0) {
          return {
            sessionIds,
            currentGroupId: parsed.currentGroupId ?? null,
          };
        }
      }
    } catch {
      // Ignore malformed external drag payload.
    }
    return null;
  }
  const sessionRaw = dt.getData(WORK_GROUP_SESSION_DND_MIME);
  if (!sessionRaw) return null;
  try {
    const parsed = JSON.parse(sessionRaw) as WorkGroupDragPayload;
    if (typeof parsed?.sessionId === "string" && parsed.sessionId.length > 0) {
      return {
        sessionIds: [parsed.sessionId],
        currentGroupId: parsed.currentGroupId ?? null,
      };
    }
  } catch {
    // Ignore malformed external drag payload.
  }
  return null;
}

const ICON_COMPONENTS: Record<WorkGroupIconKey, PhosphorIcon> = {
  layers: Stack,
  shield: Shield,
  flame: Flame,
  palette: Palette,
  rocket: Rocket,
  bug: Bug,
  cloud: Cloud,
  wrench: Wrench,
  sparkle: Sparkle,
  compass: Compass,
  bolt: Lightning,
  folder: Folder,
};

export function WorkGroupGlyph({
  icon,
  color,
  size = 13,
  className,
}: {
  icon?: string | null;
  color?: string | null;
  size?: number;
  className?: string;
}) {
  const key = (icon && icon in ICON_COMPONENTS ? icon : "layers") as WorkGroupIconKey;
  const Icon = ICON_COMPONENTS[key];
  const hex = resolveWorkGroupAccentColor(color);
  return (
    <span
      className={cn("inline-flex shrink-0 items-center justify-center", className)}
      style={hex ? { color: hex } : undefined}
      aria-hidden
    >
      <Icon size={size} weight="duotone" />
    </span>
  );
}

export async function assignSessionWorkGroup(
  sessionId: string,
  group: SessionWorkGroup | null,
  binding?: OpenProjectBinding | null,
): Promise<boolean> {
  try {
    // A chat whose DAEX Cloud computer rests: the account keeps the change, and the computer makes it at its next wake.
    const restingKey = cloudMachineKeyAtRest(binding);
    if (restingKey) return (await editSavedCloudSessions(restingKey, [sessionId], { workGroup: group }, binding)).includes(sessionId);
    const api = window.ade?.sessions;
    if (!api?.setWorkGroup) return false;
    return await api.setWorkGroup(sessionId, group, binding ?? null);
  } catch (error) {
    showToast({
      tone: "error",
      title: group ? `Could not add to ${group.name}` : "Could not remove from group",
      message: personErrorText(error),
    });
    return false;
  }
}

async function runAcrossUniqueBindings(
  bindings: ReadonlyArray<OpenProjectBinding | null>,
  actionLabel: string,
  run: (pin: OpenProjectBinding | null) => Promise<number>,
): Promise<number> {
  const seen = new Set<string>();
  let total = 0;
  let firstError: unknown = null;
  let failed = 0;
  for (const pin of bindings) {
    const key = pin?.key ?? "__local__";
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      total += await run(pin ?? null);
    } catch (error) {
      failed += 1;
      if (!firstError) firstError = error;
      console.warn(`[WorkGroupUi] ${actionLabel} failed on target ${key}:`, error);
    }
  }
  if (failed > 0 && firstError) {
    showToast({
      tone: "error",
      title: `Could not ${actionLabel}`,
      message: personErrorText(firstError),
    });
  }
  return total;
}

export async function updateWorkGroupAcrossTargets(
  groupId: string,
  patch: { name?: string | null; icon?: string | null; color?: string | null },
  bindings: ReadonlyArray<OpenProjectBinding | null>,
): Promise<number> {
  const api = window.ade?.sessions;
  if (!api?.updateWorkGroup) return 0;
  return runAcrossUniqueBindings(bindings, "update workstream group", async (pin) => {
    const restingKey = cloudMachineKeyAtRest(pin);
    if (restingKey) {
      return await editSavedWorkGroup(restingKey, groupId, (group) => ({
        id: group.id,
        name: patch.name ?? group.name,
        icon: patch.icon !== undefined ? patch.icon : group.icon,
        color: patch.color !== undefined ? patch.color : group.color,
      }), pin);
    }
    const res = await api.updateWorkGroup(groupId, patch, pin);
    return res?.updated ?? 0;
  });
}

export async function dissolveWorkGroupAcrossTargets(
  groupId: string,
  bindings: ReadonlyArray<OpenProjectBinding | null>,
): Promise<number> {
  const api = window.ade?.sessions;
  if (!api?.dissolveWorkGroup) return 0;
  return runAcrossUniqueBindings(bindings, "ungroup threads", async (pin) => {
    const restingKey = cloudMachineKeyAtRest(pin);
    return restingKey ? await editSavedWorkGroup(restingKey, groupId, null, pin) : await api.dissolveWorkGroup(groupId, pin);
  });
}

export function WorkGroupEditDialog({
  open,
  mode,
  initialGroup,
  suggestedName,
  memberLabels,
  onClose,
  onSubmit,
}: {
  open: boolean;
  mode: "create" | "edit";
  initialGroup?: SessionWorkGroup | null;
  /** Optional pre-filled name when creating a group via drag-and-drop. */
  suggestedName?: string | null;
  /** Optional titles of chats joining this group, shown as a compact preview. */
  memberLabels?: readonly string[];
  onClose: () => void;
  onSubmit: (group: SessionWorkGroup) => void;
}) {
  const [name, setName] = useState(initialGroup?.name ?? suggestedName ?? "");
  const [icon, setIcon] = useState<string>(initialGroup?.icon ?? "layers");
  const [color, setColor] = useState<string>(initialGroup?.color ?? "indigo");
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const nextName = initialGroup?.name ?? suggestedName ?? "";
    setName(nextName);
    setIcon(initialGroup?.icon ?? "layers");
    setColor(initialGroup?.color ?? "indigo");
    const timer = window.setTimeout(() => {
      const input = inputRef.current;
      if (!input) return;
      input.focus();
      if (mode === "create" && nextName) {
        input.select();
      }
    }, 20);
    return () => window.clearTimeout(timer);
  }, [open, initialGroup, mode, suggestedName]);

  if (!open) return null;

  const trimmed = name.trim();
  const accentHex = resolveWorkGroupAccentColor(color) ?? "var(--color-accent)";
  const previewCount = memberLabels?.length ?? 0;
  const visibleMembers = memberLabels?.slice(0, 3) ?? [];
  const hiddenMemberCount = Math.max(0, previewCount - visibleMembers.length);

  const handleSave = (event: React.FormEvent) => {
    event.preventDefault();
    if (!trimmed) return;
    const id = mode === "edit" && initialGroup?.id
      ? initialGroup.id
      : createSessionWorkGroupId(trimmed);
    const normalized = normalizeSessionWorkGroup({ id, name: trimmed, icon, color });
    if (!normalized) return;
    onSubmit(normalized);
    onClose();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
      title={mode === "create" ? "New workstream group" : "Edit workstream group"}
      icon={<WorkGroupGlyph icon={icon} color={color} size={15} />}
      size="sm"
      width={384}
    >
      <form className="flex flex-col gap-3.5" onSubmit={handleSave}>
        {/* Live sidebar header preview */}
        <div
          className="flex flex-col gap-2 rounded-xl border px-3 py-2.5"
          style={{
            borderColor: `color-mix(in srgb, ${accentHex} 24%, var(--color-border))`,
            background: `color-mix(in srgb, ${accentHex} 5%, transparent)`,
          }}
        >
          <div className="flex items-center gap-2 text-[12px] font-semibold text-fg/95">
            <WorkGroupGlyph icon={icon} color={color} size={14} />
            <span className="min-w-0 flex-1 truncate">
              {trimmed || "Untitled group"}
            </span>
            {previewCount > 0 ? (
              <span className="shrink-0 font-mono text-[10.5px] font-medium tabular-nums text-muted-fg/70">
                {previewCount}
              </span>
            ) : null}
          </div>
          {visibleMembers.length > 0 ? (
            <div
              className="ml-1.5 flex flex-col gap-0.5 border-l pl-2.5 text-[11px] text-muted-fg/80"
              style={{
                borderColor: `color-mix(in srgb, ${accentHex} 34%, transparent)`,
              }}
            >
              {visibleMembers.map((label, idx) => (
                <div key={`${label}-${idx}`} className="truncate leading-snug">
                  {label}
                </div>
              ))}
              {hiddenMemberCount > 0 ? (
                <div className="text-[10.5px] text-muted-fg/55">
                  +{hiddenMemberCount} more {hiddenMemberCount === 1 ? "chat" : "chats"}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        <label className="block">
          <span className="mb-1.5 block text-[11px] font-medium text-muted-fg">Name</span>
          <input
            ref={inputRef}
            type="text"
            value={name}
            maxLength={80}
            placeholder="e.g. Sentry Triage, Cloud Cards, Release Prep"
            onChange={(event) => setName(event.target.value)}
            className="w-full rounded-lg border border-fg/[0.12] bg-fg/[0.03] px-3 py-2 text-[12.5px] text-fg outline-none transition-colors placeholder:text-muted-fg/45 focus:border-[var(--color-accent)] focus:bg-fg/[0.045]"
          />
        </label>

        <div>
          <span className="mb-1.5 block text-[11px] font-medium text-muted-fg">Icon</span>
          <div className="grid grid-cols-6 gap-1.5">
            {WORK_GROUP_ICON_KEYS.map((key) => {
              const active = icon === key;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => setIcon(key)}
                  aria-label={key}
                  aria-pressed={active}
                  className={cn(
                    "flex h-8 items-center justify-center rounded-lg border transition-colors",
                    active
                      ? "text-fg"
                      : "border-fg/[0.06] bg-fg/[0.025] text-muted-fg/75 hover:border-fg/[0.12] hover:bg-fg/[0.06] hover:text-fg",
                  )}
                  style={active
                    ? {
                        borderColor: `color-mix(in srgb, ${accentHex} 60%, transparent)`,
                        backgroundColor: `color-mix(in srgb, ${accentHex} 14%, transparent)`,
                      }
                    : undefined}
                >
                  <WorkGroupGlyph icon={key} color={active ? color : undefined} size={15} />
                </button>
              );
            })}
          </div>
        </div>

        <div>
          <span className="mb-1.5 block text-[11px] font-medium text-muted-fg">Color</span>
          <div className="flex flex-wrap items-center gap-2">
            {WORK_GROUP_COLOR_KEYS.map((key: WorkGroupColorKey) => {
              const active = color === key;
              const hex = WORK_GROUP_COLOR_HEX[key];
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => setColor(key)}
                  aria-label={key}
                  aria-pressed={active}
                  className={cn(
                    "flex h-6 w-6 items-center justify-center rounded-full transition-transform",
                    active ? "scale-110" : "opacity-85 hover:scale-105 hover:opacity-100",
                  )}
                  style={{
                    backgroundColor: hex,
                    boxShadow: active ? `0 0 0 2px var(--color-surface), 0 0 0 3.5px ${hex}` : "none",
                  }}
                >
                  {active ? <Check size={11} weight="bold" className="text-white" /> : null}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-fg/[0.1] px-3 py-1.5 text-[12px] font-medium text-muted-fg transition-colors hover:bg-fg/[0.05] hover:text-fg"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={!trimmed}
            className="inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-[12px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-40"
            style={{ backgroundColor: accentHex }}
          >
            {mode === "create" ? <Plus size={12} weight="bold" /> : null}
            {mode === "create" ? "Create group" : "Save changes"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

export function WorkGroupHeaderContextMenu({
  menu,
  onClose,
  onEdit,
  onSettleGroup,
  onUnsettleGroup,
  onDissolve,
}: {
  menu: { group: SessionWorkGroup; x: number; y: number; activeCount: number; settledCount?: number } | null;
  onClose: () => void;
  onEdit: (group: SessionWorkGroup) => void;
  onSettleGroup: (group: SessionWorkGroup) => void;
  onUnsettleGroup?: (group: SessionWorkGroup) => void;
  onDissolve: (group: SessionWorkGroup) => void;
}) {
  const entries = useMemo<ContextMenuEntry[]>(() => {
    if (!menu) return [];
    const list: ContextMenuEntry[] = [
      {
        kind: "item",
        key: "edit",
        label: "Rename / icon & color…",
        icon: PencilSimple,
        onSelect: () => onEdit(menu.group),
      },
    ];
    if (menu.activeCount > 0) {
      list.push({
        kind: "item",
        key: "settle-group",
        label: `Settle group (${menu.activeCount})`,
        icon: CheckCircle,
        onSelect: () => onSettleGroup(menu.group),
      });
    } else if ((menu.settledCount ?? 0) > 0 && onUnsettleGroup) {
      list.push({
        kind: "item",
        key: "unsettle-group",
        label: `Unsettle group (${menu.settledCount})`,
        icon: ArrowUUpLeft,
        onSelect: () => onUnsettleGroup(menu.group),
      });
    }
    list.push(
      { kind: "separator", key: "sep-dissolve" },
      {
        kind: "item",
        key: "dissolve",
        label: "Ungroup all threads",
        icon: Trash,
        danger: true,
        onSelect: () => onDissolve(menu.group),
      },
    );
    return list;
  }, [menu, onDissolve, onEdit, onSettleGroup, onUnsettleGroup]);

  return (
    <ContextMenu
      portal
      menu={menu ? { x: menu.x, y: menu.y } : null}
      entries={entries}
      onClose={onClose}
      label="Workstream group actions"
    />
  );
}
