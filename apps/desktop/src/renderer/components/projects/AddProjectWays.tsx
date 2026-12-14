import React, { useEffect, useMemo, useState } from "react";
import { CaretDown, Check, Desktop, FolderOpen, FolderPlus, GithubLogo, HardDrives } from "@phosphor-icons/react";
import type { CopyPlace } from "./accountProjectCopies";
import "./projectFlow.css";

export type AddProjectPlace = {
  key: string;
  name: string;
  isLocal: boolean;
  /** A saved computer that is asleep or offline: shown, never picked. */
  offline?: boolean;
};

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
 * computer that has it ("Open folder from", "Create on"), and the other
 * computers, each ticked to get a copy ("Copy folder to"). The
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
  // A computer that disconnects goes offline: the source falls back to the first online one.
  const onlinePlaces = useMemo(() => places.filter((place) => !place.offline), [places]);
  const source = onlinePlaces.find((place) => place.key === sourceKey) ?? onlinePlaces[0] ?? null;
  const copyTo = useMemo<CopyPlace[]>(
    () => onlinePlaces
      .filter((place) => place.key !== source?.key && copyKeys.has(place.key))
      .map((place) => ({ targetId: place.isLocal ? null : place.key, name: place.name })),
    [onlinePlaces, source?.key, copyKeys],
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
      sourceLabel={kind === "folder" ? "Open folder from" : "Create on"}
      copyLabel={kind === "folder" ? "Copy folder to" : "Copy project to"}
      copyNote={kind === "folder" ? null : "after Publish"}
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
              {source && onlinePlaces.length > 1 ? `Choose folder on ${placeWord(source)}…` : "Choose folder…"}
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
 * Where the project is and where copies go, as two quiet lines: the computer
 * that has it (a menu), then each other computer as a chip to tick for a
 * copy. One computer only: nothing to pick, nothing shows.
 */
function SourceAndCopies({
  sourceLabel,
  copyLabel,
  copyNote,
  places,
  sourceKey,
  onSource,
  copyKeys,
  onToggleCopy,
  disabled,
}: {
  sourceLabel: string;
  copyLabel: string;
  /** Muted words after the chips (a new project's copies wait for Publish). */
  copyNote: string | null;
  places: readonly AddProjectPlace[];
  sourceKey: string | null;
  onSource: (key: string) => void;
  copyKeys: ReadonlySet<string>;
  onToggleCopy: (key: string, on: boolean) => void;
  disabled: boolean;
}) {
  if (places.length < 2) return null;
  const iconOf = (place: AddProjectPlace) => (place.isLocal ? Desktop : HardDrives);
  const source = places.find((place) => place.key === sourceKey && !place.offline)
    ?? places.find((place) => !place.offline)
    ?? places[0]!;
  const SourceIcon = iconOf(source);
  const others = places.filter((place) => place.key !== source.key);
  const anyCopy = others.some((place) => !place.offline && copyKeys.has(place.key));
  return (
    <div className="ade-project-route">
      <span className="ade-project-label" id="ade-project-route-from">{sourceLabel}</span>
      <span className="ade-project-source">
        <SourceIcon size={15} weight="duotone" className="ade-project-source-icon" aria-hidden />
        <select
          aria-labelledby="ade-project-route-from"
          value={source.key}
          disabled={disabled}
          onChange={(event) => onSource(event.target.value)}
        >
          {places.map((place) => (
            <option key={place.key} value={place.key} disabled={place.offline}>
              {place.offline ? `${place.name} (Offline)` : place.name}
            </option>
          ))}
        </select>
        <CaretDown size={12} weight="bold" className="ade-project-source-caret" aria-hidden />
      </span>
      <span className="ade-project-label" id="ade-project-route-to">{copyLabel}</span>
      <span className="ade-project-route-chips" role="group" aria-labelledby="ade-project-route-to">
        {others.map((place) => {
          const on = !place.offline && copyKeys.has(place.key);
          const Icon = iconOf(place);
          return (
            <button
              key={place.key}
              type="button"
              className="ade-project-chip"
              aria-pressed={on}
              disabled={disabled || place.offline}
              title={place.offline ? `${place.name} is offline` : place.name}
              onClick={() => onToggleCopy(place.key, !on)}
            >
              {on
                ? <Check size={13} weight="bold" className="ade-project-chip-mark" aria-hidden />
                : <Icon size={14} weight="duotone" aria-hidden />}
              <span className="truncate">{place.name}</span>
              {place.offline ? <span className="ade-project-route-note">Offline</span> : null}
            </button>
          );
        })}
        {copyNote && anyCopy ? <span className="ade-project-route-note">{copyNote}</span> : null}
      </span>
    </div>
  );
}
