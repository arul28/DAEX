import {
  ACCOUNT_PROJECT_ID_PATTERN,
  accountProjectStorageKind,
  type AccountProjectView,
} from "../../../shared/accountProject";
import { adeCloudBinding } from "../../../shared/adeCloud/binding";
import type { OpenProjectBinding } from "../../../shared/types";
import { repoSlugFromProjectName } from "../../lib/projectActions";
import { adeCloudProjectOf } from "../../state/adeCloudTabs";

/** A DAEX-hosted project the account itself publishes, on the web or with no own computer online: no computer has to be on. */
export type HostedPublishTarget = {
  accountProjectId: string;
  /** A repository name made from the project's name. */
  repoName: string;
  /** Names the project by its account id, so the publish never follows the tab in front. */
  binding: OpenProjectBinding;
};

/** The publish target of an account project, or null when DAEX does not host it. */
export function hostedPublishTargetFor(
  projectId: string | null | undefined,
  projects: readonly AccountProjectView[],
): HostedPublishTarget | null {
  if (!projectId || !ACCOUNT_PROJECT_ID_PATTERN.test(projectId)) return null;
  const project = projects.find((entry) => entry.id === projectId);
  if (!project || accountProjectStorageKind(project) !== "daex") return null;
  return {
    accountProjectId: project.id,
    repoName: repoSlugFromProjectName(project.displayName || project.name),
    binding: adeCloudBinding(adeCloudProjectOf(project)),
  };
}
