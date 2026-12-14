import React, { useState } from "react";
import { Desktop, FolderOpen, FolderPlus, GithubLogo, HardDrives } from "@phosphor-icons/react";
import "./projectFlow.css";

export type AddProjectPlace = { key: string; name: string; isLocal: boolean };

type AddProjectWay = "repo" | "folder" | "new";

const WAYS: ReadonlyArray<{ way: AddProjectWay; label: string; Icon: typeof GithubLogo; tone?: string }> = [
  { way: "repo", label: "GitHub repo", Icon: GithubLogo },
  { way: "folder", label: "Open folder", Icon: FolderOpen, tone: "folder" },
  { way: "new", label: "New project", Icon: FolderPlus },
];

/**
 * Add a project, one screen: first what to add (a GitHub repo, a folder
 * that is already on a computer, or a new empty project), then the
 * computers, in the same list for each. A repo can be cloned on several
 * computers (or none yet: the account keeps the project); a folder opens
 * from one, and a new project starts on one. The repo form stays mounted
 * while another way shows, so switching back keeps what was typed. Once Add
 * runs, the other ways lock: the add may still open the project and close
 * the dialog, which would drop anything typed there.
 */
export function AddProjectWays({
  repoForm,
  places,
  placeKey,
  onPlaceChange,
  onOpenFolder,
  newProjectForm,
  onCancel,
}: {
  /** The GitHub repo way: the repository and the computers to clone it on; it says while its add runs. */
  repoForm: (onBusyChange: (busy: boolean) => void) => React.ReactNode;
  /** This computer first, then each connected computer. */
  places: readonly AddProjectPlace[];
  placeKey: string;
  onPlaceChange: (key: string) => void;
  /** Opens the folder browser on the chosen computer. */
  onOpenFolder: () => void;
  /** The new project's name and folder, on the chosen computer. */
  newProjectForm: React.ReactNode;
  onCancel: () => void;
}) {
  const [way, setWay] = useState<AddProjectWay>("repo");
  const [repoBusy, setRepoBusy] = useState(false);
  return (
    <div className="ade-project-form">
      <div className="ade-project-ways" role="tablist" aria-label="What to add">
        {WAYS.map(({ way: option, label, Icon, tone }) => (
          <button
            key={option}
            type="button"
            role="tab"
            aria-selected={way === option}
            disabled={repoBusy && option !== way}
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
          <PlaceList label="Open on" places={places} placeKey={placeKey} onPlaceChange={onPlaceChange} />
          <div className="ade-project-actions">
            <button type="button" className="kit-btn" onClick={onCancel}>Cancel</button>
            <button type="button" className="kit-btn ade-project-primary" onClick={onOpenFolder}>Choose folder…</button>
          </div>
        </>
      ) : null}
      {way === "new" ? (
        <>
          <PlaceList label="Create on" places={places} placeKey={placeKey} onPlaceChange={onPlaceChange} />
          {newProjectForm}
        </>
      ) : null}
    </div>
  );
}

/** The computers as the repo form lists them, one to choose. */
function PlaceList({
  label,
  places,
  placeKey,
  onPlaceChange,
}: {
  label: string;
  places: readonly AddProjectPlace[];
  placeKey: string;
  onPlaceChange: (key: string) => void;
}) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <span className="ade-project-label">{label}</span>
      <div role="radiogroup" aria-label={label} className="ade-project-destinations">
        {places.map((place, index) => {
          const Icon = place.isLocal ? Desktop : HardDrives;
          return (
            <label
              key={place.key}
              className="kit-row ade-project-machine"
              style={{ cursor: "pointer", borderTop: index === 0 ? "none" : "1px solid var(--project-edge)" }}
            >
              <input
                type="radio"
                name="ade-project-place"
                className="ade-project-tick"
                checked={place.key === placeKey}
                onChange={() => onPlaceChange(place.key)}
              />
              <span className="ade-project-machine-name">
                <span className="ade-project-well" data-tone={place.isLocal ? "local" : "remote"} data-online="true" role="img" aria-label="Connected">
                  <Icon size={17} weight="duotone" aria-hidden />
                </span>
                <span className="truncate" title={place.name}>{place.name}</span>
              </span>
            </label>
          );
        })}
      </div>
    </div>
  );
}
