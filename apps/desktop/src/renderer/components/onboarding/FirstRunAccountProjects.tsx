import { useMemo } from "react";
import { ArrowRight, FolderSimple } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import type { AccountProjectView } from "../../../shared/accountProject";
import type { OnboardingProjectCandidate } from "../../../shared/types";
import { useAccountProjectListClient } from "../../state/accountProjectListClient";
import { useAccountProjectList, useThisMachineKey } from "../../state/useRepositoryCopies";

/** `owner/name`, with the host in front when it is not github.com. */
function repositoryLabel(project: AccountProjectView): string {
  const path = `${project.owner}/${project.name}`;
  return project.host === "github.com" ? path : `${project.host}/${path}`;
}

/**
 * The account's projects that setup can open here: made in DAEX Web, on the
 * phone or on another computer. Left out are the ones this computer already
 * has (a published copy, or a folder discovery found) and the ones that live
 * only on another computer, which nothing can copy.
 *
 * The launch gate covers the app's top bar, which keeps the list current
 * later, so this screen starts the list itself.
 */
export function useFirstRunAccountProjects(found: readonly OnboardingProjectCandidate[]): AccountProjectView[] {
  useAccountProjectListClient();
  const list = useAccountProjectList();
  const machineKey = useThisMachineKey(list.state === "ready");
  return useMemo(() => {
    if (list.state !== "ready") return [];
    const here = new Set(found.flatMap((project) => (project.repoLabel ? [project.repoLabel.toLowerCase()] : [])));
    return list.projects.filter((project) => (
      project.removedAt === null
      && project.mergedInto === null
      && project.storageKind !== "local"
      && !project.copies.some((copy) => copy.machineKey === machineKey)
      && !(project.storageKind === "github" && here.has(`${project.owner}/${project.name}`.toLowerCase()))
    ));
  }, [found, list, machineKey]);
}

/** "In your DAEX account": one row per project, and a press opens it. */
export function FirstRunAccountProjects({
  projects,
  disabled,
  onOpen,
}: {
  projects: readonly AccountProjectView[];
  disabled: boolean;
  onOpen: (project: AccountProjectView) => void;
}) {
  if (!projects.length) return null;
  return (
    <section className="ade-fr-list ade-fr-cloud" aria-label={`In your ${BRAND.NAME} account`} data-testid="first-run-account-projects">
      <div className="ade-fr-list-head">
        <span>In your {BRAND.NAME} account</span>
        <span>Copies here when you need it</span>
      </div>
      <div className="ade-fr-rows">
        {projects.map((project, index) => {
          const name = project.displayName?.trim() || project.name;
          return (
            <div key={project.id} className="ade-fr-row" style={{ animationDelay: `${Math.min(index, 6) * 22}ms` }}>
              <button
                type="button"
                className="ade-fr-row-main"
                aria-label={`Open ${name}`}
                disabled={disabled}
                onClick={() => onOpen(project)}
              >
                <span className="ade-fr-icon" aria-hidden="true">
                  {project.iconDataUrl
                    ? <img src={project.iconDataUrl} alt="" draggable={false} />
                    : <FolderSimple size={16} weight="duotone" />}
                </span>
                <span className="ade-fr-name">
                  <span className="ade-fr-name-main">{name}</span>
                  <span className="ade-fr-name-sub" data-plain={project.storageKind === "daex" ? "true" : undefined}>
                    {project.storageKind === "daex" ? "Synced privately" : repositoryLabel(project)}
                  </span>
                </span>
                <span className="ade-fr-open" aria-hidden="true">
                  Open
                  <ArrowRight size={12} weight="bold" />
                </span>
              </button>
            </div>
          );
        })}
      </div>
    </section>
  );
}
