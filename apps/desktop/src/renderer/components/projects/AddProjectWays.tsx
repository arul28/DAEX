import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { CaretDown, CaretLeft, CaretRight, FolderOpen, Plus } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { connectGithubForCloud } from "../../lib/githubConnect";
import { BrandMark } from "../terminals/workToolBrandMarks";
import { ProjectGithubAvatar } from "./GithubRepoFields";
import "./projectFlow.css";

export type AddProjectPlace = {
  key: string;
  name: string;
  isLocal: boolean;
  /** A saved computer that is asleep or offline: shown, never picked. */
  offline?: boolean;
};

const doors = [
  { key: "new", label: "New project", Icon: Plus },
  { key: "open", label: "Open project", Icon: FolderOpen },
] as const;

type AddProjectDoor = typeof doors[number]["key"];
type OpenProjectSubdoor = "choose" | "github";

/** Keep both drafts mounted. Only the active panel participates in layout or tab order. */
export function AddProjectWays({
  repoForm,
  places,
  onPlaceChange,
  onOpenFolder,
  newProjectForm,
  onCancel,
}: {
  repoForm: (onBusyChange: (busy: boolean) => void) => ReactNode;
  places: readonly AddProjectPlace[];
  onPlaceChange: (key: string) => void;
  onOpenFolder: () => void;
  newProjectForm: (onBusyChange: (busy: boolean) => void, onGithubLoginChange: (login: string | null) => void) => ReactNode;
  onCancel: () => void;
}) {
  const id = useId();
  const [door, setDoor] = useState<AddProjectDoor>("new");
  const [openSubdoor, setOpenSubdoor] = useState<OpenProjectSubdoor>("choose");
  const [repoBusy, setRepoBusy] = useState(false);
  const [newBusy, setNewBusy] = useState(false);
  const [login, setLogin] = useState<string | null>(null);
  const busy = repoBusy || newBusy;
  const [sourceKey, setSourceKey] = useState<string | null>(null);
  const source = places.find((place) => !place.offline && place.key === sourceKey)
    ?? places.find((place) => !place.offline && place.isLocal)
    ?? places.find((place) => !place.offline);
  const githubCard = useRef<HTMLButtonElement>(null);
  const repoPanel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (source) onPlaceChange(source.key);
    // Only a change of the source computer moves the palette's place.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source?.key]);

  const showRepos = (show: boolean) => {
    setOpenSubdoor(show ? "github" : "choose");
    requestAnimationFrame(() => {
      if (show) repoPanel.current?.querySelector("input")?.focus();
      else githubCard.current?.focus();
    });
  };

  return (
    <div className="ade-project-ways" data-door={door}>
      <div
        className="ade-project-doors"
        role="tablist"
        aria-label="Add project"
        onKeyDown={(event) => {
          if (busy) return;
          const tabs = event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
          let index = door === "new" ? 0 : 1;
          switch (event.key) {
            case "ArrowLeft": index = (index + tabs.length - 1) % tabs.length; break;
            case "ArrowRight": index = (index + 1) % tabs.length; break;
            case "Home": index = 0; break;
            case "End": index = tabs.length - 1; break;
            default: return;
          }
          event.preventDefault();
          setDoor(doors[index]!.key);
          tabs[index]?.focus();
        }}
      >
        <span className="ade-project-doors-thumb" aria-hidden="true" />
        {doors.map(({ key, label, Icon }) => (
          <button
            key={key}
            id={`${id}-tab-${key}`}
            type="button"
            role="tab"
            aria-controls={`${id}-panel-${key}`}
            aria-selected={door === key}
            tabIndex={door === key ? 0 : -1}
            disabled={busy && door !== key}
            onClick={() => setDoor(key)}
          >
            <Icon size={14} weight={door === key ? "bold" : "regular"} aria-hidden />
            <span>{label}</span>
          </button>
        ))}
      </div>

      <div role="tabpanel" id={`${id}-panel-new`} aria-labelledby={`${id}-tab-new`} hidden={door !== "new"}>
        {newProjectForm(setNewBusy, setLogin)}
      </div>

      <div role="tabpanel" id={`${id}-panel-open`} aria-labelledby={`${id}-tab-open`} hidden={door !== "open"}>
        {openSubdoor === "choose" ? (
          <div className="ade-project-open">
            <div className="ade-project-open-list">
              <div className="ade-project-open-row">
                <button type="button" ref={githubCard} className="ade-project-open-trigger" onClick={() => showRepos(true)}>
                  <span className="ade-project-card-icon">
                    <BrandMark brand="github" size={20} />
                  </span>
                  <span className="ade-project-open-copy">
                    <strong>From GitHub</strong>
                    <small>Pick a repository or paste a URL</small>
                  </span>
                </button>
                <div className="ade-project-open-trailing">
                  {login ? (
                    <span className="ade-project-account">
                      <ProjectGithubAvatar login={login} />
                      <span className="truncate">{login}</span>
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="kit-btn ade-project-card-control"
                      data-size="sm"
                      onClick={() => connectGithubForCloud("repo_picker")}
                    >
                      Connect GitHub
                    </button>
                  )}
                  <CaretRight size={14} weight="bold" className="ade-project-open-chevron" aria-hidden />
                </div>
              </div>

              <div className="ade-project-open-row" data-disabled={!source || undefined}>
                <button type="button" className="ade-project-open-trigger" disabled={!source} onClick={onOpenFolder}>
                  <span className="ade-project-card-icon" data-tone="folder">
                    <FolderOpen size={20} weight="fill" aria-hidden />
                  </span>
                  <span className="ade-project-open-copy">
                    <strong>Open local folder</strong>
                    <small>{source ? "Choose a folder on your computer" : `Open ${BRAND.NAME} on the computer with the folder`}</small>
                  </span>
                </button>
                <div className="ade-project-open-trailing">
                  {source ? (
                    <span className="ade-project-source ade-project-card-control">
                      <select
                        aria-label="Computer"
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
                  ) : <span className="ade-project-account">No computer online</span>}
                  {source ? <CaretRight size={14} weight="bold" className="ade-project-open-chevron" aria-hidden /> : null}
                </div>
              </div>
            </div>
            <div className="ade-project-actions ade-project-footer">
              {source ? (
                <p>Folders without a GitHub remote stay on {source.isLocal ? "this computer" : source.name}.</p>
              ) : null}
              <button type="button" className="kit-btn" onClick={onCancel}>Cancel</button>
            </div>
          </div>
        ) : null}
        <div ref={repoPanel} hidden={openSubdoor !== "github"} className="ade-project-repo-browser">
          <h3>
            <button type="button" disabled={repoBusy} onClick={() => showRepos(false)} aria-label="Back from GitHub">
              <CaretLeft size={15} weight="bold" aria-hidden />
              From GitHub
            </button>
          </h3>
          {repoForm(setRepoBusy)}
        </div>
      </div>
    </div>
  );
}
