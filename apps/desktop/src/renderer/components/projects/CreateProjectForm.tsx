import { useEffect } from "react";
import type {
  CreateProjectInput,
  CreateProjectResult,
  ProjectBrowseInput,
  ProjectBrowseResult,
} from "../../../shared/types";
import { NewProjectFields } from "./NewProjectFields";
import { useProjectCreation } from "./useProjectCreation";

export type CreateProjectFormProps = {
  onCancel: () => void;
  onCreated: (result: CreateProjectResult & { displayName: string; projectId?: string; alreadyOpened?: boolean }) => Promise<void> | void;
  /** Machine display name when creating on a remote computer. */
  machineName?: string;
  /** Target machineId when creating on a remote computer, or null for local desktop. */
  targetId?: string | null;
  /** When set, the computer cannot create a project right now. */
  unavailableReason?: string | null;
  getDefaultParentDir?: () => Promise<string>;
  browseDirectories?: (input: ProjectBrowseInput) => Promise<ProjectBrowseResult>;
  chooseDirectory?:
    | ((args: {
        title: string;
        defaultPath?: string;
      }) => Promise<string | null>)
    | null;
  createProject?: (
    input: CreateProjectInput,
  ) => Promise<CreateProjectResult & { projectId?: string }>;
  /** True while Create runs (until the project opens or the create fails). */
  onBusyChange?: (busy: boolean) => void;
  /** Share the same account and machine probe with the Open project card. */
  onGithubLoginChange?: (login: string | null) => void;
};

/**
 * Door 1 ("New project") form shared by AddProjectWays and standalone project-create.
 */
export function CreateProjectForm({
  onCancel,
  onCreated,
  machineName,
  targetId = null,
  unavailableReason = null,
  getDefaultParentDir,
  createProject,
  onBusyChange,
  onGithubLoginChange,
}: CreateProjectFormProps) {
  const state = useProjectCreation({
    targetId,
    machineName,
    unavailableReason,
    getDefaultParentDir,
    createProject,
    onCreated,
    onBusyChange,
  });

  useEffect(() => {
    onGithubLoginChange?.(state.githubConnected ? state.githubWriteLogin : null);
  }, [onGithubLoginChange, state.githubConnected, state.githubWriteLogin]);

  return (
    <NewProjectFields
      state={state}
      machineName={machineName}
      targetId={targetId}
      unavailableReason={unavailableReason}
      onCancel={onCancel}
    />
  );
}
