import { FolderSimple } from "@phosphor-icons/react";
import { MiddleTruncatedPath, welcomeDisplayPath } from "./projectPathText";

export type CopyDestinationRowProps = {
  prefix?: "Copies to" | "Folder";
  path: string;
  loading?: boolean;
  foundMatchPath?: string | null;
  onUseFoundMatch?: () => void;
  onChange: () => void;
  disabled?: boolean;
};

export function CopyDestinationRow(props: CopyDestinationRowProps): React.ReactElement {
  const path = props.foundMatchPath || props.path;
  return (
    <div className="ade-project-copy-row flex min-w-0 flex-wrap items-center gap-2 text-xs text-[color:var(--kit-text-2)]" aria-live="polite">
      <FolderSimple size={15} className="shrink-0" aria-hidden />
      <span className={props.prefix === "Folder" && !props.loading && !props.foundMatchPath ? "sr-only" : undefined}>
        {props.loading ? "Checking folder..." : props.foundMatchPath ? "Found in" : props.prefix ?? "Copies to"}
      </span>
      {!props.loading && path && (
        <span className="min-w-0 flex-1 overflow-hidden font-mono" aria-label={path}>
          <MiddleTruncatedPath path={welcomeDisplayPath(path)} title={path} />
        </span>
      )}
      {props.foundMatchPath && props.onUseFoundMatch && <button type="button" className="kit-btn" data-size="sm"
        disabled={props.disabled} onClick={props.onUseFoundMatch}>Use this folder</button>}
      <button type="button" className="kit-btn kit-btn-ghost" data-size="sm" disabled={props.disabled || props.loading} onClick={props.onChange}>Change</button>
    </div>
  );
}

import { useState } from "react";
import { ProjectFolderPicker } from "./ProjectFolderPicker";
import type { CopyPlanState } from "./useCopyPlan";

export function PlannedDestination({ plan, machineName, targetId, disabled }: {
  plan: CopyPlanState & { matches?: string[] };
  machineName: string;
  targetId: string | null;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  if (plan.placement === "registered") return null;
  const path = plan.displayPath ?? "";
  const split = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return <div className="flex min-w-0 flex-col gap-2">
    <CopyDestinationRow path={path} foundMatchPath={plan.foundMatchPath} loading={plan.loading}
      disabled={disabled} onChange={() => setOpen(true)} />
    {plan.reason && <div role="status" className="text-xs text-[color:var(--kit-text-2)]">{plan.reason}
      <button className="kit-btn kit-btn-ghost" data-size="sm" type="button" onClick={plan.refresh}>Check again</button>
    </div>}
    {plan.placement === "choose" && plan.matches?.map((match) => (
      <button
        type="button"
        className="kit-btn"
        aria-pressed={plan.chosenMatch === match}
        key={match}
        disabled={disabled}
        onClick={() => plan.setChosenMatch(match)}
      >
        {welcomeDisplayPath(match)}
      </button>
    ))}
    <ProjectFolderPicker open={open} onOpenChange={setOpen} initialPath={path.slice(0, split + 1) || "~"} machineName={machineName}
      targetId={targetId} childFolderName={path.slice(split + 1)} onSelect={plan.setParentOverride} />
  </div>;
}
