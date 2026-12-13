import { ArrowRight, FolderOpen, FolderPlus } from "@phosphor-icons/react";
import "./projectFlow.css";

export type AddProjectPlace = { key: string; name: string };

/**
 * The other ways to add a project, under Add project's form: open a folder
 * that is already on a computer, or start a new empty project. With other
 * computers connected, a picker says on which computer (the old first step
 * asked that before anything else).
 */
export function AddProjectMoreActions({
  places,
  placeKey,
  onPlaceChange,
  onOpenFolder,
  onCreate,
}: {
  /** This computer first, then each connected computer. */
  places: readonly AddProjectPlace[];
  placeKey: string;
  onPlaceChange: (key: string) => void;
  onOpenFolder: () => void;
  onCreate: () => void;
}) {
  return (
    <div className="ade-project-more">
      <button type="button" className="ade-project-link" onClick={onOpenFolder}>
        <span className="ade-project-well" data-tone="folder"><FolderOpen size={20} weight="duotone" aria-hidden /></span>
        <span>Open folder<small>Use an existing project</small></span>
        <ArrowRight size={14} aria-hidden />
      </button>
      <button type="button" className="ade-project-link" onClick={onCreate}>
        <span className="ade-project-well"><FolderPlus size={20} weight="duotone" aria-hidden /></span>
        <span>New project<small>Start with an empty folder</small></span>
        <ArrowRight size={14} aria-hidden />
      </button>
      {places.length > 1 ? (
        <label>
          On
          <select
            className="kit-input"
            value={placeKey}
            onChange={(event) => onPlaceChange(event.target.value)}
            aria-label="Computer for the folder or new project"
          >
            {places.map((place) => (
              <option key={place.key} value={place.key}>{place.name}</option>
            ))}
          </select>
        </label>
      ) : null}
    </div>
  );
}
