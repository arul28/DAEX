import React, { useEffect, useState } from "react";
import { HardDrive } from "@phosphor-icons/react";
import { isUrgentDiskPressure, type DiskPressureSnapshot } from "../../../shared/types/storage";
import { SmartTooltip } from "../ui/SmartTooltip";
import { cn } from "../ui/cn";
import { THIS_MACHINE_NAME } from "../../../shared/machineIdentity";
import { useThisMachineIdentity } from "../../state/projectMachines";
import { localDiskRoute } from "../settings/storage/localDisk";
import { isAdeAvailable } from "../../lib/adeAvailability";
import { BRAND } from "../../../shared/brand";

const STORAGE_PRESSURE_SAMPLE_MS = 30_000;

function useStoragePressure(enabled: boolean): DiskPressureSnapshot | null {
  const [snapshot, setSnapshot] = useState<DiskPressureSnapshot | null>(null);

  useEffect(() => {
    // The hosted web client reads no disk pressure; a poll that always rejects
    // would only repeat on every tick and focus.
    if (!enabled || !isAdeAvailable(window.ade.storage?.getPressure)) {
      setSnapshot(null);
      return;
    }

    let cancelled = false;
    let requestVersion = 0;
    const refresh = () => {
      if (document.visibilityState !== "visible") return;
      const version = ++requestVersion;
      void window.ade.storage.getPressure().then((next) => {
        if (!cancelled && version === requestVersion) setSnapshot(next);
      }).catch(() => {
        if (!cancelled && version === requestVersion) setSnapshot(null);
      });
    };

    refresh();
    const interval = window.setInterval(refresh, STORAGE_PRESSURE_SAMPLE_MS);
    window.addEventListener("focus", refresh);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
      window.removeEventListener("focus", refresh);
    };
  }, [enabled]);

  return snapshot;
}

export function StoragePressureIndicator({ enabled, onNavigate }: { enabled: boolean; onNavigate: (route: string) => void }) {
  const snapshot = useStoragePressure(enabled);
  const visible = enabled && snapshot != null && snapshot.state !== "normal";
  const { name } = useThisMachineIdentity(visible);
  if (!visible) return null;

  const urgent = isUrgentDiskPressure(snapshot.state);
  const color = urgent ? "#F87171" : "#FBBF24";
  const computer = name ?? THIS_MACHINE_NAME;
  const label = urgent ? `${computer} is almost out of disk space` : `${computer} is running low on disk space`;
  const description = urgent
    ? `${BRAND.NAME} paused new agent work here to protect your chats and projects. Click to review disk space.`
    : "Click to review disk space on this computer.";

  return (
    <SmartTooltip
      forceEnabled
      side="bottom"
      content={{
        label,
        description,
      }}
      wrapperStyle={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
    >
      <button
        type="button"
        role="status"
        aria-label={`${label}. Review disk space`}
        title={label}
        data-ade-storage-pressure-state={snapshot.state}
        className={cn(
          "ade-shell-control inline-flex h-[24px] w-[24px] shrink-0 items-center justify-center rounded-md",
          "border transition-[background-color,color,border-color,box-shadow] duration-150",
        )}
        style={{
          color,
          borderColor: `${color}80`,
          background: `${color}1f`,
          boxShadow: urgent
            ? `0 0 0 1px ${color}44, 0 0 20px -6px ${color}`
            : `0 0 0 1px ${color}22, 0 0 16px -10px ${color}`,
          outline: "none",
        }}
        onClick={() => onNavigate(localDiskRoute())}
      >
        <HardDrive size={14} weight="fill" />
      </button>
    </SmartTooltip>
  );
}
