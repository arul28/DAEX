import React, { useEffect, useMemo, useState } from "react";
import { Desktop, FolderOpen, FolderPlus, GithubLogo, HardDrives } from "@phosphor-icons/react";
import type { CopyPlace } from "./accountProjectCopies";
import "./projectFlow.css";

export type AddProjectPlace = { key: string; name: string; isLocal: boolean };

type AddProjectWay = "repo" | "folder" | "new";

const WAYS: ReadonlyArray<{ way: AddProjectWay; label: string; Icon: typeof GithubLogo; tone?: string }> = [
  { way: "repo", label: "GitHub repo", Icon: GithubLogo },
  { way: "folder", label: "Open folder", Icon: FolderOpen, tone: "folder" },
  { way: "new", label: "New project", Icon: FolderPlus },
];

/** "this computer" mid-sentence, else the computer's name. */
function placeWord(place: AddProjectPlace): string {
  return place.isLocal ? "this computer" : place.name;
}

/**
 * Add a project, one screen: first what to add (a GitHub repo, a folder
 * that is already on a computer, or a new empty project), then the computers.
 * A repo is cloned on each ticked computer (this computer is ticked to start;
 * it can be unticked). A folder or a new project shows two things: the one
 * computer that has it ("Folder is on", "Create on"), and the computers to
 * have it on, where that one is fixed and each other one can get a copy. The
 * copies come from GitHub: a folder with no GitHub repo, and a new project,
 * open Publish to GitHub first (`holdCopiesUntilPublished`).
 *
 * The repo form stays mounted while another way shows, so switching back
 * keeps what was typed. While an add or a create runs, the other ways and the
 * computers lock: it may still open the project and close the dialog, which
 * would drop anything changed meanwhile.
 */
export function AddProjectWays({
  repoForm,
  places,
  onPlaceChange,
  onOpenFolder,
  newProjectForm,
  onCancel,
}: {
  /** The GitHub repo way: the repository and the computers to clone it on; it says while its add runs. */
  repoForm: (onBusyChange: (busy: boolean) => void) => React.ReactNode;
  /** This computer first, then each connected computer. */
  places: readonly AddProjectPlace[];
  /** The computer the folder is on, or the new project is made on. */
  onPlaceChange: (key: string) => void;
  /** Opens the folder browser on the chosen computer; `copyTo` get a copy. */
  onOpenFolder: (copyTo: CopyPlace[]) => void;
  /** The new project's name and folder, on the chosen computer; `copyTo` get a copy once it is published. */
  newProjectForm: (onBusyChange: (busy: boolean) => void, copyTo: CopyPlace[]) => React.ReactNode;
  onCancel: () => void;
}) {
  const [way, setWay] = useState<AddProjectWay>("repo");
  const [repoBusy, setRepoBusy] = useState(false);
  const [newBusy, setNewBusy] = useState(false);
  const busy = repoBusy || newBusy;
  // Where the folder is (or the project is made): this computer to start.
  const [sourceKey, setSourceKey] = useState<string | null>(() => places.find((place) => place.isLocal)?.key ?? places[0]?.key ?? null);
  const [copyKeys, setCopyKeys] = useState<ReadonlySet<string>>(() => new Set());
  // A computer that disconnects leaves the list: the source falls back to the first one listed.
  const source = places.find((place) => place.key === sourceKey) ?? places[0] ?? null;
  const copyTo = useMemo<CopyPlace[]>(
    () => places
      .filter((place) => place.key !== source?.key && copyKeys.has(place.key))
      .map((place) => ({ targetId: place.isLocal ? null : place.key, name: place.name })),
    [places, source?.key, copyKeys],
  );
  useEffect(() => {
    if (source) onPlaceChange(source.key);
    // Only a change of the source computer moves the palette's place.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source?.key]);

  const toggleCopy = (key: string, on: boolean) => {
    setCopyKeys((current) => {
      const next = new Set(current);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  };
  const chooseSource = (key: string) => {
    setSourceKey(key);
    // The new source has the project: it is not also a copy.
    toggleCopy(key, false);
  };
  const computers = (kind: "folder" | "new") => (
    <SourceAndCopies
      sourceLabel={kind === "folder" ? "Folder is on" : "Create on"}
      sourceDetail={kind === "folder" ? "Has the folder" : "Made here"}
      copyDetail={kind === "folder" ? "Gets a copy" : "Gets a copy after Publish"}
      places={places}
      sourceKey={source?.key ?? null}
      onSource={chooseSource}
      copyKeys={copyKeys}
      onToggleCopy={toggleCopy}
      disabled={newBusy}
    />
  );

  return (
    <div className="ade-project-form">
      <div className="ade-project-ways" role="tablist" aria-label="What to add">
        {WAYS.map(({ way: option, label, Icon, tone }) => (
          <button
            key={option}
            type="button"
            role="tab"
            aria-selected={way === option}
            disabled={busy && option !== way}
            onClick={() => setWay(option)}
          >
            <span className="ade-project-well" data-tone={tone}><Icon size={16} weight={option === "repo" ? "fill" : "duotone"} aria-hidden /></span>
            {label}
          </button>
        ))}
      </div>
      <div hidden={way !== "repo"}>{repoForm(setRepoBusy)}</div>
      {way === "folder" ? (
        <>
          {computers("folder")}
          <div className="ade-project-actions">
            <button type="button" className="kit-btn" onClick={onCancel}>Cancel</button>
            <button type="button" className="kit-btn ade-project-primary" disabled={!source} onClick={() => onOpenFolder(copyTo)}>
              {source && places.length > 1 ? `Choose folder on ${placeWord(source)}…` : "Choose folder…"}
            </button>
          </div>
        </>
      ) : null}
      {way === "new" ? (
        <>
          {computers("new")}
          {source ? newProjectForm(setNewBusy, copyTo) : null}
        </>
      ) : null}
    </div>
  );
}

/**
 * The computer that has the project (one, picked above), then every computer
 * with what it gets: the source is ticked and fixed, each other one can be
 * ticked for a copy. One computer only: nothing to pick, nothing shows.
 */
function SourceAndCopies({
  sourceLabel,
  sourceDetail,
  copyDetail,
  places,
  sourceKey,
  onSource,
  copyKeys,
  onToggleCopy,
  disabled,
}: {
  sourceLabel: string;
  sourceDetail: string;
  copyDetail: string;
  places: readonly AddProjectPlace[];
  sourceKey: string | null;
  onSource: (key: string) => void;
  copyKeys: ReadonlySet<string>;
  onToggleCopy: (key: string, on: boolean) => void;
  disabled: boolean;
}) {
  if (places.length < 2) return null;
  const iconOf = (place: AddProjectPlace) => (place.isLocal ? Desktop : HardDrives);
  return (
    <>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <span className="ade-project-label">{sourceLabel}</span>
        <div
          className="ade-project-ways"
          role="radiogroup"
          aria-label={sourceLabel}
          style={{ gridTemplateColumns: `repeat(${Math.min(places.length, 3)}, minmax(0, 1fr))` }}
        >
          {places.map((place) => {
            const Icon = iconOf(place);
            return (
              <button
                key={place.key}
                type="button"
                role="radio"
                aria-checked={place.key === sourceKey}
                disabled={disabled}
                onClick={() => onSource(place.key)}
              >
                <span className="ade-project-well" data-tone={place.isLocal ? "local" : "remote"}><Icon size={16} weight="duotone" aria-hidden /></span>
                <span className="truncate" title={place.name}>{place.name}</span>
              </button>
            );
          })}
        </div>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <span className="ade-project-label">Have it on</span>
        <div role="group" aria-label="Have it on" className="ade-project-destinations">
          {places.map((place, index) => {
            const Icon = iconOf(place);
            const isSource = place.key === sourceKey;
            const ticked = isSource || copyKeys.has(place.key);
            return (
              <label
                key={place.key}
                className="kit-row ade-project-machine"
                style={{ cursor: disabled || isSource ? "default" : "pointer", borderTop: index === 0 ? "none" : "1px solid var(--project-edge)" }}
              >
                <input
                  type="checkbox"
                  className="ade-project-tick"
                  checked={ticked}
                  disabled={disabled || isSource}
                  aria-label={isSource ? `${place.name} has it` : `Put a copy on ${place.name}`}
                  onChange={(event) => onToggleCopy(place.key, event.target.checked)}
                />
                <span className="ade-project-machine-name">
                  <span className="ade-project-well" data-tone={place.isLocal ? "local" : "remote"} data-online="true" role="img" aria-label="Connected">
                    <Icon size={17} weight="duotone" aria-hidden />
                  </span>
                  <span className="truncate" title={place.name}>{place.name}</span>
                </span>
                <span className="ade-project-detail">{isSource ? sourceDetail : ticked ? copyDetail : ""}</span>
              </label>
            );
          })}
        </div>
      </div>
    </>
  );
}
