import { useState } from "react";
import { FolderPlus, FolderSimple } from "@phosphor-icons/react";
import { ProjectFolderPicker } from "./ProjectFolderPicker";
import { MiddleTruncatedPath, welcomeDisplayPath } from "./projectPathText";
import type { CopyPlanState } from "./useCopyPlan";
import "./projectFlow.css";

export type CopyDestinationRowProps = {
  prefix?: "Copies to" | "Folder" | "Uses";
  path: string;
  loading?: boolean;
  onChange: () => void;
  disabled?: boolean;
};

/** One line: a folder, where it is, and Change. */
export function CopyDestinationRow(props: CopyDestinationRowProps): React.ReactElement {
  return (
    <div className="ade-project-copy-row flex min-w-0 flex-wrap items-center gap-2 text-xs text-[color:var(--kit-text-2)]" aria-live="polite">
      <FolderSimple size={15} className="shrink-0" aria-hidden />
      <span className={props.prefix === "Folder" && !props.loading ? "sr-only" : "shrink-0"}>
        {props.loading ? "Checking folder..." : props.prefix ?? "Copies to"}
      </span>
      {!props.loading && props.path && (
        <span className="min-w-0 flex-1 overflow-hidden font-mono" aria-label={props.path}>
          <MiddleTruncatedPath path={welcomeDisplayPath(props.path)} title={props.path} />
        </span>
      )}
      <button type="button" className="kit-btn kit-btn-ghost" data-size="sm" disabled={props.disabled || props.loading} onClick={props.onChange}>Change</button>
    </div>
  );
}

/** The folder a pick for `plan` starts in: the parent of the folder it shows now. */
function splitPlanPath(path: string): { parent: string; child: string } {
  const split = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return { parent: path.slice(0, split + 1) || "~", child: path.slice(split + 1) };
}

/** The folder picker of a copy: the person picks the parent, the project keeps its folder name. */
function CopyParentPicker({ plan, machineName, targetId, open, onOpenChange }: {
  plan: CopyPlanState;
  machineName: string;
  targetId: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { parent, child } = splitPlanPath(plan.displayPath ?? "");
  return (
    <ProjectFolderPicker
      open={open}
      onOpenChange={onOpenChange}
      initialPath={parent}
      machineName={machineName}
      targetId={targetId}
      childFolderName={child}
      onSelect={plan.setParentOverride}
    />
  );
}

/**
 * Where a copy goes on one computer, as a recessed card. When the computer has
 * several folders of the project, a list to pick one of, with a new copy as
 * its last row.
 */
export function PlannedDestination({ plan, machineName, targetId, disabled }: {
  plan: CopyPlanState;
  machineName: string;
  targetId: string | null;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  if (plan.placement === "registered") return null;
  const choosing = plan.placement === "choose" && plan.matches.length > 0;
  return (
    <div className="ade-project-destination-group">
      {choosing ? (
        <div className="ade-project-matches" role="radiogroup" aria-label={`Project folders on ${machineName}`}>
          {plan.matches.map((match) => (
            <label key={match} className="ade-project-match">
              <input
                type="radio"
                name="project-copy-match"
                className="ade-project-match-dot"
                checked={plan.chosenMatch === match}
                disabled={disabled}
                onChange={() => plan.setChosenMatch(match)}
              />
              <FolderSimple size={15} aria-hidden />
              <span className="min-w-0 flex-1 overflow-hidden font-mono" aria-label={match}>
                <MiddleTruncatedPath path={welcomeDisplayPath(match)} title={match} />
              </span>
            </label>
          ))}
          <button type="button" className="ade-project-match" disabled={disabled} onClick={() => setOpen(true)}>
            <span className="ade-project-match-dot" aria-hidden />
            <FolderPlus size={15} aria-hidden />
            Copy to another folder...
          </button>
        </div>
      ) : (
        <div className="ade-project-destination">
          <CopyDestinationRow
            prefix={plan.placement === "found" ? "Uses" : "Copies to"}
            path={plan.foundMatchPath ?? plan.displayPath ?? ""}
            loading={plan.loading}
            disabled={disabled}
            onChange={() => setOpen(true)}
          />
        </div>
      )}
      {plan.reason ? (
        <p role="status" className="ade-project-preview">
          <span className="min-w-0 flex-1">{plan.reason}</span>
          <button className="kit-btn kit-btn-ghost" data-size="sm" type="button" disabled={disabled} onClick={plan.refresh}>Check again</button>
        </p>
      ) : null}
      <CopyParentPicker plan={plan} machineName={machineName} targetId={targetId} open={open} onOpenChange={setOpen} />
    </div>
  );
}
