import { createProjectCopyService as createDesktopProjectCopyService } from "../../../../desktop/src/main/services/projects/projectCopyService";
import type { FeatureAnalytics } from "../../../../desktop/src/main/services/analytics/featureProductAnalytics";
import type { CloneProjectInput, CloneProjectResult } from "../../../../desktop/src/shared/types";
import { readAccountProjectListForRpc } from "./accountProjectSync";
import type { ProjectRegistry } from "./projectRegistry";

type Clone = (input: CloneProjectInput) => Promise<CloneProjectResult>;

export function createProjectCopyService(deps: {
  registry: ProjectRegistry;
  user: () => string | null;
  clone: Clone;
  refresh?: Clone;
  analytics?: FeatureAnalytics | null;
  logger?: { warn(event: string): void };
}) {
  return createDesktopProjectCopyService({
    ...deps,
    readAccountProjects: (home, owner) => readAccountProjectListForRpc(home, owner).projects,
  });
}
