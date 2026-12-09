import React, { useEffect, useMemo, useRef, useState } from "react";
import {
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
import { extractError } from "../../lib/format";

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
    const api = window.ade?.sessions;
    if (!api?.setWorkGroup) return false;
    return await api.setWorkGroup(sessionId, group, binding ?? null);
  } catch (error) {
    showToast({
      tone: "error",
      title: group ? `Could not add to ${group.name}` : "Could not remove from group",
      message: extractError(error),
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
      message: extractError(firstError),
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
  return runAcrossUniqueBindings(bindings, "ungroup threads", async (pin) => (
    await api.dissolveWorkGroup(groupId, pin)
  ));
}

export function WorkGroupEditDialog({
  open,
  mode,
  initialGroup,
  onClose,
  onSubmit,
}: {
  open: boolean;
  mode: "create" | "edit";
  initialGroup?: SessionWorkGroup | null;
  onClose: () => void;
  onSubmit: (group: SessionWorkGroup) => void;
}) {
  const [name, setName] = useState(initialGroup?.name ?? "");
  const [icon, setIcon] = useState<string>(initialGroup?.icon ?? "layers");
  const [color, setColor] = useState<string>(initialGroup?.color ?? "indigo");
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setName(initialGroup?.name ?? "");
    setIcon(initialGroup?.icon ?? "layers");
    setColor(initialGroup?.color ?? "indigo");
    const timer = window.setTimeout(() => inputRef.current?.focus(), 20);
    return () => window.clearTimeout(timer);
  }, [open, initialGroup]);

  if (!open) return null;

  const trimmed = name.trim();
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
      width={360}
    >
      <form className="flex flex-col" onSubmit={handleSave}>
        <label className="mb-3 block">
          <span className="mb-1 block text-[11px] font-medium text-muted-fg">Group name</span>
          <input
            ref={inputRef}
            type="text"
            value={name}
            maxLength={80}
            placeholder="e.g. Sentry Triage, Codex Quota, UI Polish"
            onChange={(event) => setName(event.target.value)}
            className="w-full rounded-lg border border-fg/[0.12] bg-fg/[0.03] px-2.5 py-1.5 text-[12.5px] text-fg outline-none transition-colors placeholder:text-muted-fg/45 focus:border-[var(--color-accent)]"
          />
        </label>

        <div className="mb-3">
          <span className="mb-1.5 block text-[11px] font-medium text-muted-fg">Icon</span>
          <div className="grid grid-cols-6 gap-1">
            {WORK_GROUP_ICON_KEYS.map((key) => {
              const active = icon === key;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => setIcon(key)}
                  aria-label={key}
                  className={cn(
                    "flex h-8 items-center justify-center rounded-lg border transition-colors",
                    active
                      ? "border-[var(--color-accent)] bg-[color-mix(in_srgb,var(--color-accent)_14%,transparent)]"
                      : "border-transparent bg-fg/[0.03] hover:bg-fg/[0.07]",
                  )}
                >
                  <WorkGroupGlyph icon={key} color={active ? color : undefined} size={15} />
                </button>
              );
            })}
          </div>
        </div>

        <div className="mb-4">
          <span className="mb-1.5 block text-[11px] font-medium text-muted-fg">Accent color</span>
          <div className="flex flex-wrap items-center gap-1.5">
            {WORK_GROUP_COLOR_KEYS.map((key: WorkGroupColorKey) => {
              const active = color === key;
              const hex = WORK_GROUP_COLOR_HEX[key];
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => setColor(key)}
                  aria-label={key}
                  className={cn(
                    "flex h-6 w-6 items-center justify-center rounded-full border-2 transition-transform",
                    active ? "scale-110 border-fg" : "border-transparent hover:scale-105",
                  )}
                  style={{ backgroundColor: hex }}
                >
                  {active ? <Check size={11} weight="bold" className="text-white" /> : null}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-fg/[0.1] px-3 py-1.5 text-[12px] text-muted-fg transition-colors hover:bg-fg/[0.05] hover:text-fg"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={!trimmed}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--color-accent)] px-3 py-1.5 text-[12px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-40"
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
  onDissolve,
}: {
  menu: { group: SessionWorkGroup; x: number; y: number; activeCount: number } | null;
  onClose: () => void;
  onEdit: (group: SessionWorkGroup) => void;
  onSettleGroup: (group: SessionWorkGroup) => void;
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
  }, [menu, onDissolve, onEdit, onSettleGroup]);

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
