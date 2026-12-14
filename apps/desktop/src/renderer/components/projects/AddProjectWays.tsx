import React, { useEffect, useMemo, useState } from "react";
import { Desktop, FolderOpen, FolderPlus, GithubLogo, HardDrives } from "@phosphor-icons/react";
import { COLORS, SANS_FONT } from "../lanes/laneDesignTokens";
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

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function listNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * Add a project, one screen: first what to add (a GitHub repo, a folder
 * that is already on a computer, or a new empty project), then the
 * computers to have it on, ticked like a repo's copies (this computer is
 * ticked to start; it can be unticked). The project goes on the account;
 * each ticked computer gets a copy.
 *
 * A folder is read from the first ticked computer and the others clone it
 * from GitHub. A new project is made on the first ticked computer; the others
 * clone it once it is on GitHub (Publish opens for it). The repo form stays
 * mounted while another way shows, so switching back keeps what was typed.
 * While an add or a create runs, the other ways and the computers lock: it
 * may still open the project and close the dialog, which would drop anything
 * changed meanwhile.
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
  /** The first ticked computer: where the folder is read from and the new project made. */
  onPlaceChange: (key: string) => void;
  /** Opens the folder browser on the first ticked computer; `copyTo` are the others. */
  onOpenFolder: (copyTo: CopyPlace[]) => void;
  /** The new project's name and folder, on the first ticked computer; `copyTo` are the others. */
  newProjectForm: (onBusyChange: (busy: boolean) => void, copyTo: CopyPlace[]) => React.ReactNode;
  onCancel: () => void;
}) {
  const [way, setWay] = useState<AddProjectWay>("repo");
  const [repoBusy, setRepoBusy] = useState(false);
  const [newBusy, setNewBusy] = useState(false);
  const busy = repoBusy || newBusy;
  const [tickedKeys, setTickedKeys] = useState<ReadonlySet<string>>(() => {
    const local = places.find((place) => place.isLocal);
    return new Set(local ? [local.key] : []);
  });
  // A computer that disconnects leaves the list, and its tick with it.
  const ticked = useMemo(() => places.filter((place) => tickedKeys.has(place.key)), [places, tickedKeys]);
  const first = ticked[0] ?? null;
  const copyTo = useMemo<CopyPlace[]>(
    () => ticked.slice(1).map((place) => ({ targetId: place.isLocal ? null : place.key, name: place.name })),
    [ticked],
  );
  useEffect(() => {
    if (first) onPlaceChange(first.key);
    // Only a change of the first ticked computer moves the palette's place.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [first?.key]);

  const toggle = (key: string, on: boolean) => {
    setTickedKeys((current) => {
      const next = new Set(current);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  };
  const otherNames = ticked.slice(1).map(placeWord);
  const getsCopy = otherNames.length === 1 ? "gets a copy" : "get a copy";
  const placeList = (label: string) => (
    <PlaceList label={label} places={places} ticked={tickedKeys} onToggle={toggle} disabled={newBusy} />
  );
  const note = (text: string | null) => (text ? (
    <span aria-live="polite" style={{ fontSize: 11.5, fontFamily: SANS_FONT, color: COLORS.textMuted }}>{text}</span>
  ) : null);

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
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {placeList("Open on")}
            {note(first && otherNames.length > 0 ? `Pick the folder on ${placeWord(first)}. ${capitalize(listNames(otherNames))} ${getsCopy} from GitHub.` : null)}
          </div>
          <div className="ade-project-actions">
            <button type="button" className="kit-btn" onClick={onCancel}>Cancel</button>
            <button type="button" className="kit-btn ade-project-primary" disabled={!first} onClick={() => onOpenFolder(copyTo)}>
              Choose folder…
            </button>
          </div>
        </>
      ) : null}
      {way === "new" ? (
        <>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {placeList("Create on")}
            {note(first && otherNames.length > 0 ? `Made on ${placeWord(first)}. Publish it to GitHub and ${listNames(otherNames)} ${getsCopy}.` : null)}
          </div>
          {first ? newProjectForm(setNewBusy, copyTo) : (
            <div className="ade-project-actions">
              <button type="button" className="kit-btn" onClick={onCancel}>Cancel</button>
              <button type="button" className="kit-btn ade-project-primary" disabled>Create and open</button>
            </div>
          )}
        </>
      ) : null}
    </div>
  );
}

/** The computers as the repo form lists them, ticked to have the project. */
function PlaceList({
  label,
  places,
  ticked,
  onToggle,
  disabled,
}: {
  label: string;
  places: readonly AddProjectPlace[];
  ticked: ReadonlySet<string>;
  onToggle: (key: string, on: boolean) => void;
  disabled: boolean;
}) {
  return (
    <>
      <span className="ade-project-label">{label}</span>
      <div role="group" aria-label={label} className="ade-project-destinations">
        {places.map((place, index) => {
          const Icon = place.isLocal ? Desktop : HardDrives;
          return (
            <label
              key={place.key}
              className="kit-row ade-project-machine"
              style={{ cursor: disabled ? "default" : "pointer", borderTop: index === 0 ? "none" : "1px solid var(--project-edge)" }}
            >
              <input
                type="checkbox"
                className="ade-project-tick"
                checked={ticked.has(place.key)}
                disabled={disabled}
                aria-label={`Have it on ${place.name}`}
                onChange={(event) => onToggle(place.key, event.target.checked)}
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
    </>
  );
}
