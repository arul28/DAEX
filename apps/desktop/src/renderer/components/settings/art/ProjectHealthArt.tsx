import { Check, ExclamationMark, FolderSimple, HardDrive, HardDrives, X } from "@phosphor-icons/react";
import { SkyTile } from "./SettingsSky";

export type ProjectHealthArtState = "loading" | "unavailable" | "ok" | "warn" | "crit";

/**
 * This project's drive or folder on dark glass, with its live health/disk state
 * on the corner (omitted while loading or unavailable).
 */
export function ProjectHealthArt({
  driveInternal,
  hasDrive = true,
  state,
}: {
  driveInternal: boolean;
  hasDrive?: boolean;
  state: ProjectHealthArtState;
}) {
  const showBadge = state === "ok" || state === "warn" || state === "crit";
  return (
    <span aria-hidden>
      <SkyTile size={76} dim={state === "unavailable"}>
        {!hasDrive ? (
          <FolderSimple size={34} weight="duotone" />
        ) : driveInternal ? (
          <HardDrive size={34} weight="duotone" />
        ) : (
          <HardDrives size={34} weight="duotone" />
        )}
        {showBadge ? (
          <span className="ade-art-badge" data-state={state} style={{ right: -12, bottom: -10 }}>
            {state === "ok" ? (
              <Check size={18} weight="bold" />
            ) : state === "warn" ? (
              <ExclamationMark size={18} weight="bold" />
            ) : (
              <X size={17} weight="bold" />
            )}
          </span>
        ) : null}
      </SkyTile>
    </span>
  );
}
