import React, { useEffect, useMemo, useState } from "react";
import { CaretDown, CaretRight, Desktop, FolderOpen, GithubLogo, HardDrives } from "@phosphor-icons/react";
import type { CopyPlace } from "./accountProjectCopies";
import "./projectFlow.css";

export type AddProjectPlace = {
  key: string;
  name: string;
  isLocal: boolean;
  /** A saved computer that is asleep or offline: shown, never picked. */
  offline?: boolean;
};

type AddProjectDoor = "new" | "open";
type OpenProjectSubdoor = "choose" | "github" | "folder";

/** "this computer" mid-sentence, else the computer's name. */
function placeWord(place: AddProjectPlace): string {
  return place.isLocal ? "this computer" : place.name;
}

/**
 * 2-Door Add Project UX:
 * - Door 1: New project (default)
 * - Door 2: Open project -> From GitHub | Open local folder
 *
 * No "copy to machines" checkboxes anywhere. Both drafts stay mounted above
 * the door switch so switching between New and Open retains user input.
 */
export function AddProjectWays({
  repoForm,
  places,
  onPlaceChange,
  onOpenFolder,
  newProjectForm,
  onCancel,
  initialDoor = "new",
  initialOpenSubdoor = "choose",
}: {
  /** The GitHub repo form inside Open project -> From GitHub. */
  repoForm: (onBusyChange: (busy: boolean) => void) => React.ReactNode;
  /** Online & paired computers for Open local folder (empty on Web with no computers). */
  places: readonly AddProjectPlace[];
  /** The computer selected for Open local folder. */
  onPlaceChange: (key: string) => void;
  /** Opens the folder browser on the selected computer (no copy-to machine checkboxes). */
  onOpenFolder: (copyTo: CopyPlace[]) => void;
  /** Door 1: New project form. */
  newProjectForm: (onBusyChange: (busy: boolean) => void, copyTo: CopyPlace[]) => React.ReactNode;
  onCancel: () => void;
  initialDoor?: AddProjectDoor;
  initialOpenSubdoor?: OpenProjectSubdoor;
}) {
  const [door, setDoor] = useState<AddProjectDoor>(initialDoor);
  const [openSubdoor, setOpenSubdoor] = useState<OpenProjectSubdoor>(initialOpenSubdoor);
  const [repoBusy, setRepoBusy] = useState(false);
  const [newBusy, setNewBusy] = useState(false);
  const busy = repoBusy || newBusy;

  const onlinePlaces = useMemo(() => places.filter((place) => !place.offline), [places]);
  const [sourceKey, setSourceKey] = useState<string | null>(
    () => places.find((place) => place.isLocal && !place.offline)?.key ?? onlinePlaces[0]?.key ?? null,
  );
  const source = onlinePlaces.find((place) => place.key === sourceKey) ?? onlinePlaces[0] ?? null;

  useEffect(() => {
    if (source) onPlaceChange(source.key);
    // Only a change of the source computer moves the palette's place.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source?.key]);

  const SourceIcon = source?.isLocal ? Desktop : HardDrives;

  return (
    <div className="ade-project-form">
      <div
        className="kit-seg w-full"
        data-case="sentence"
        role="tablist"
        aria-label="Add project"
      >
        <button
          type="button"
          role="tab"
          className="flex-1"
          aria-selected={door === "new"}
          disabled={busy && door !== "new"}
          onClick={() => setDoor("new")}
        >
          New project
        </button>
        <button
          type="button"
          role="tab"
          className="flex-1"
          aria-selected={door === "open"}
          disabled={busy && door !== "open"}
          onClick={() => setDoor("open")}
        >
          Open project
        </button>
      </div>

      {/* Door 1: New project (kept mounted when switching doors) */}
      <div hidden={door !== "new"}>
        {newProjectForm(setNewBusy, [])}
      </div>

      {/* Door 2: Open project (kept mounted when switching doors) */}
      <div hidden={door !== "open"} className="flex flex-col gap-3">
        {openSubdoor === "choose" ? (
          <>
            <div className="kit-panel flex flex-col divide-y divide-fg/[0.06] overflow-hidden p-1">
              <button
                type="button"
                className="kit-row flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left"
                onClick={() => setOpenSubdoor("github")}
              >
                <span className="ade-project-well">
                  <GithubLogo size={16} weight="fill" aria-hidden />
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="text-[13px] font-medium text-fg">From GitHub</span>
                  <span className="text-[12px] text-muted-fg">
                    Browse your repositories or paste a GitHub URL.
                  </span>
                </span>
                <CaretRight size={14} className="shrink-0 text-muted-fg" aria-hidden />
              </button>

              <button
                type="button"
                className="kit-row flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left"
                onClick={() => {
                  if (onlinePlaces.length === 1 && source) {
                    onOpenFolder([]);
                    return;
                  }
                  setOpenSubdoor("folder");
                }}
              >
                <span className="ade-project-well" data-tone="folder">
                  <FolderOpen size={16} weight="duotone" aria-hidden />
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="text-[13px] font-medium text-fg">Open local folder</span>
                  <span className="text-[12px] text-muted-fg">
                    {onlinePlaces.length > 0
                      ? "Pick an existing folder on your computer."
                      : "Open DAEX on the computer with the folder."}
                  </span>
                </span>
                <CaretRight size={14} className="shrink-0 text-muted-fg" aria-hidden />
              </button>
            </div>
            <div className="ade-project-actions">
              <button type="button" className="kit-btn kit-btn-ghost" onClick={onCancel}>
                Cancel
              </button>
            </div>
          </>
        ) : null}

        <div hidden={openSubdoor !== "github"} className="flex flex-col gap-3">
          <div>
            <button
              type="button"
              className="kit-btn kit-btn-ghost"
              data-size="sm"
              disabled={repoBusy}
              onClick={() => setOpenSubdoor("choose")}
            >
              Back
            </button>
          </div>
          {repoForm(setRepoBusy)}
        </div>

        {openSubdoor === "folder" ? (
          <div className="flex flex-col gap-3">
            <div>
              <button
                type="button"
                className="kit-btn kit-btn-ghost"
                data-size="sm"
                onClick={() => setOpenSubdoor("choose")}
              >
                Back
              </button>
            </div>

            {onlinePlaces.length === 0 ? (
              <div className="kit-panel flex flex-col gap-1.5 p-3">
                <span className="text-[13px] font-medium text-fg">No computer is online</span>
                <span className="text-[12px] text-muted-fg">
                  Open DAEX on the computer with the folder to pick it here.
                </span>
              </div>
            ) : (
              <>
                {places.length > 1 && source ? (
                  <div className="flex flex-col gap-1">
                    <span className="ade-project-label" id="ade-open-folder-computer">
                      Computer
                    </span>
                    <span className="ade-project-source">
                      <SourceIcon size={15} weight="duotone" className="ade-project-source-icon" aria-hidden />
                      <select
                        aria-labelledby="ade-open-folder-computer"
                        value={source.key}
                        onChange={(event) => setSourceKey(event.target.value)}
                      >
                        {places.map((place) => (
                          <option key={place.key} value={place.key} disabled={place.offline}>
                            {place.offline ? `${place.name} (Offline)` : place.name}
                          </option>
                        ))}
                      </select>
                      <CaretDown size={12} weight="bold" className="ade-project-source-caret" aria-hidden />
                    </span>
                  </div>
                ) : null}
                <p className="m-0 text-[12px] text-muted-fg">
                  {source
                    ? `Folders without a GitHub remote stay only on ${placeWord(source)}. Publish to GitHub anytime to use them elsewhere.`
                    : "Choose a computer to browse its folders."}
                </p>
              </>
            )}

            <div className="ade-project-actions">
              <button type="button" className="kit-btn kit-btn-ghost" onClick={onCancel}>
                Cancel
              </button>
              <button
                type="button"
                className="kit-btn kit-btn-primary"
                disabled={!source}
                onClick={() => onOpenFolder([])}
              >
                {source && onlinePlaces.length > 1 ? `Choose folder on ${placeWord(source)}...` : "Choose folder..."}
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
