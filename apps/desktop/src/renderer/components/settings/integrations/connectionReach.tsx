import React from "react";
import { FolderSimple } from "@phosphor-icons/react";
import { BRAND } from "../../../../shared/brand";
import { repositoryTabCanUseAdeCloud } from "../../../../shared/repositoryTab";
import type { IntegrationCredentialStorage } from "../../../../shared/types/integrationCredentialStorage";
import { useCurrentProject } from "../../../lib/useCurrentProject";
import { useAccountProjectList } from "../../../state/accountProjectListStore";
import { useActiveRepositoryTab } from "../../../state/repositoryScope";
import { useSettingsMachineScope } from "../SettingsMachineScope";

/** Which computers a project's Linear or Jira connection reaches. */
export type ConnectionReach = {
  projectName: string;
  /** "on all your computers and DAEX Cloud", "on this computer only". Null while that is not known. */
  where: string | null;
  /** Why it is on one computer only, and what changes that. */
  why: string | null;
};

/**
 * Where the open project's connection is used. `storage` is what the computer
 * that answered says of the saved one; with nothing saved yet, the project and
 * the account say where a new one goes.
 */
export function useConnectionReach(storage: IntegrationCredentialStorage | null | undefined): ConnectionReach {
  const { name } = useCurrentProject();
  const tab = useActiveRepositoryTab();
  const account = useAccountProjectList();
  const { isThisMachine, machineName } = useSettingsMachineScope();
  const projectName = name ?? tab?.displayName ?? "this project";
  const reason = storage
    ? storage.storage === "device" ? storage.reason ?? "vault_unavailable" : null
    : tab?.kind === "this_computer_only" ? "no_remote"
      : account.state === "signed_out" ? "signed_out" : null;
  if (reason) {
    return {
      projectName,
      where: `on ${isThisMachine ? "this computer" : machineName} only`,
      why: reason === "no_remote"
        ? "The project has no Git remote."
        : reason === "signed_out"
          ? `Sign in to ${BRAND.NAME} to use it on your other computers.`
          : `${BRAND.NAME} can't reach your account there now.`,
    };
  }
  if (!storage && account.state === "unknown") return { projectName, where: null, why: null };
  return {
    projectName,
    where: tab && repositoryTabCanUseAdeCloud(tab)
      ? `on all your computers and ${BRAND.CLOUD_NAME}`
      : "on all your computers",
    why: null,
  };
}

/** The line at the top of a project integration's page: which project it is for, and where it is used. */
export function ConnectionReachLine({ reach, label }: { reach: ConnectionReach; label: string }) {
  return (
    <div className="ade-ig-project-context">
      <FolderSimple size={14} weight="bold" aria-hidden />
      <span>
        {label} for <strong>{reach.projectName}</strong>{reach.where ? `, ${reach.where}` : ""}.{reach.why ? ` ${reach.why}` : ""}
      </span>
    </div>
  );
}
