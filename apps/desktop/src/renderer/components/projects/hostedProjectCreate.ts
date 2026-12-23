import { adeCloudBinding, openAdeCloudTabFor, type AdeCloudBindingProject } from "../../../shared/adeCloud/binding";
import { classifyCloudCreateFailure } from "../../onboarding/onboardingAnalytics";
import { createHostedProject, type CreateHostedProjectResult } from "../../lib/projectActions";
import { accountProjectListEpoch, noteAccountProjectChange } from "../../state/accountProjectListClient";
import { useAppStore } from "../../state/appStore";
import { captureInstantProjectCreated } from "../home/homeAnalytics";

/**
 * Makes a project DAEX keeps, measures it, and shows it in the account's list
 * at once. An answer for an account that signed out meanwhile is an error:
 * its project never joins the next account's list.
 */
export async function createHostedProjectTracked(args: {
  name: string;
  initialSeed: boolean;
  requestId?: string;
}): Promise<CreateHostedProjectResult> {
  const startedAt = Date.now();
  const epoch = accountProjectListEpoch();
  try {
    const created = await createHostedProject(args);
    captureInstantProjectCreated({ outcome: "completed", durationMs: Date.now() - startedAt });
    if (accountProjectListEpoch() !== epoch) throw new AccountChangedError();
    noteAccountProjectChange({ added: created.project });
    return created;
  } catch (error) {
    if (!(error instanceof AccountChangedError)) {
      captureInstantProjectCreated({
        outcome: "failed",
        durationMs: Date.now() - startedAt,
        reason: classifyCloudCreateFailure(error).reason,
      });
    }
    throw error;
  }
}

class AccountChangedError extends Error {
  constructor() {
    super("Your account changed while the project was made. Try again.");
  }
}

/** Opens a project just made on the account in its DAEX Cloud tab, and answers how the form's caller names it. */
export async function openCreatedCloudProject(project: AdeCloudBindingProject, fallbackName: string) {
  const store = useAppStore.getState();
  const requested = openAdeCloudTabFor(store.openRemoteProjectTabs, project);
  await store.openAdeCloudProject(requested);
  return {
    rootPath: adeCloudBinding(requested).rootPath,
    displayName: project.displayName || fallbackName,
    projectId: project.accountProjectId,
    alreadyOpened: true as const,
  };
}
