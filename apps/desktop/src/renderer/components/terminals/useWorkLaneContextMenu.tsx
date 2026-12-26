import React, { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import type { LaneSummary, OpenProjectBinding } from "../../../shared/types";
import {
  useAppStore,
  useRootAppStore,
} from "../../state/appStore";
import { useLaneMenuActions } from "./useWorkLaneMenuGroups";
import { LaneContextMenu } from "../lanes/LaneContextMenu";
import { historyCommitsPath } from "../history/historyUrlHydration";
import { ForeignLaneContextMenu } from "./ForeignLaneContextMenu";
import { WorkManageLaneDialogHost } from "./WorkManageLaneDialogHost";
type MenuState = { laneId: string; x: number; y: number };
/**
 * Foreign menus can be opened on a machine that is offline, so the menu has to
 * know. It carries the machine ID rather than a captured `online` flag: a flag
 * read at right-click time would still say "online" in the one case that
 * matters, the machine dropping while the menu is open. Liveness is read from
 * the store on every render instead.
 */
type ForeignMenuState = {
  lane: LaneSummary;
  binding: OpenProjectBinding;
  machineName: string;
  machineId: string;
  x: number;
  y: number;
};
type ManagedLaneState = {
  laneId: string;
  lane?: LaneSummary;
  binding?: OpenProjectBinding;
};

export type LaneContextTrigger = (
  laneId: string,
  e: { preventDefault: () => void; clientX: number; clientY: number },
) => void;
export type ForeignLaneContextTrigger = (
  lane: LaneSummary,
  binding: OpenProjectBinding,
  machineName: string,
  machineId: string,
  e: { preventDefault: () => void; clientX: number; clientY: number },
) => void;

export function useWorkLaneContextMenu(options?: {
  /** Work-sidebar lane pin. Omitted by callers that have no pinning surface. */
  onToggleWorkPin?: (laneId: string) => void;
  workPinnedLaneIds?: string[];
}): {
  trigger: LaneContextTrigger;
  triggerForeign: ForeignLaneContextTrigger;
  menu: React.ReactNode;
} {
  const navigate = useNavigate();
  const lanes = useAppStore((s) => s.lanes);
  const [menuState, setMenuState] = useState<MenuState | null>(null);
  const [foreignMenuState, setForeignMenuState] = useState<ForeignMenuState | null>(null);
  const [managedLane, setManagedLane] = useState<ManagedLaneState | null>(null);
  // Read live, not captured: a machine that drops while its menu is open must
  // disable the actions that would now fail rather than keep offering them.
  const foreignMachineOnline = useRootAppStore((state) =>
    foreignMenuState
      ? state.crossMachineMetaByMachineId[foreignMenuState.machineId]?.online ?? false
      : false,
  );
  const foreignComputerGone = useRootAppStore((state) =>
    foreignMenuState
      ? state.crossMachineMetaByMachineId[foreignMenuState.machineId]?.computerGone === true
      : false,
  );
  const lanesById = useMemo(() => {
    const map = new Map<string, (typeof lanes)[number]>();
    for (const lane of lanes) map.set(lane.id, lane);
    return map;
  }, [lanes]);

  const visibleLaneIds = useMemo(() => {
    const id = menuState?.laneId;
    return id ? [id] : [];
  }, [menuState?.laneId]);

  const trigger = useCallback<LaneContextTrigger>((laneId, e) => {
    e.preventDefault();
    setForeignMenuState(null);
    setMenuState({ laneId, x: e.clientX, y: e.clientY });
  }, []);
  const triggerForeign = useCallback<ForeignLaneContextTrigger>((
    lane,
    binding,
    machineName,
    machineId,
    event,
  ) => {
    event.preventDefault();
    setMenuState(null);
    setForeignMenuState({
      lane,
      binding,
      machineName,
      machineId,
      x: event.clientX,
      y: event.clientY,
    });
  }, []);

  const close = useCallback(() => {
    setMenuState(null);
    setForeignMenuState(null);
  }, []);

  useEffect(() => {
    if (!menuState && !foreignMenuState) return;
    const onPointerDown = () => close();
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [close, foreignMenuState, menuState]);

  const openManageDialog = useCallback((laneId: string) => {
    setManagedLane({ laneId });
  }, []);
  const laneMenuActions = useLaneMenuActions({ close, onManageLane: openManageDialog });

  const menu = menuState || foreignMenuState || managedLane
    ? createPortal(
        <>
          {menuState ? (
            <LaneContextMenu
              laneContextMenu={menuState}
              lanesById={lanesById}
              visibleLaneIds={visibleLaneIds}
              onClose={close}
              {...laneMenuActions}
              onToggleWorkPin={options?.onToggleWorkPin}
              onOpenHistory={(id) => void navigate(historyCommitsPath(id))}
              workPinnedLaneIds={options?.workPinnedLaneIds}
            />
          ) : null}
          {foreignMenuState ? (
            <ForeignLaneContextMenu
              {...foreignMenuState}
              online={foreignMachineOnline}
              computerGone={foreignComputerGone}
              onClose={close}
              onManage={(lane) => setManagedLane({ laneId: lane.id, lane, binding: foreignMenuState.binding })}
              onToggleWorkPin={options?.onToggleWorkPin}
              workPinnedLaneIds={options?.workPinnedLaneIds}
            />
          ) : null}
          <WorkManageLaneDialogHost
            laneId={managedLane?.laneId ?? null}
            lane={managedLane?.lane}
            runtimePin={managedLane?.binding}
            onClose={() => setManagedLane(null)}
          />
        </>,
        document.body,
      )
    : null;

  return { trigger, triggerForeign, menu };
}
