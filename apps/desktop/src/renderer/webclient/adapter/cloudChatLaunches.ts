import { cloudCatalogOf } from "../../../shared/adeCloud";
import { createCloudChatLaunchHost, type CloudChatLaunchHost, type CloudChatLaunchHostDeps } from "../../../shared/cloudChatLaunchHost";
import { CloudApiError } from "../../../shared/cloudApiClient";
import { forwardSignalToSentry } from "../../../shared/sentry/logBridge";
import { askBeforeLeaving } from "../../lib/askBeforeLeaving";
import { createBackoffPoller } from "../../lib/backoffPoller";
import { captureCloudComputerCreate, classifyCloudCreateFailure } from "../../onboarding/onboardingAnalytics";
import { sameRepositoryNow } from "../../state/accountProjectListStore";
import { cloudAccountNow } from "../../state/cloudAccountStore";
import { pinKey } from "../../state/pinKey";
import { createLaunchFiles } from "./cloudChatLaunchFiles";

export type CloudChatLaunchDeps =
  & Pick<CloudChatLaunchHostDeps, "cloud" | "computers" | "connect" | "projectOn" | "brain" | "onComputersChanged" | "onStarted" | "onChatOpened">
  & Pick<Parameters<typeof createLaunchFiles>[0], "readImage" | "stageFile">;

/**
 * DAEX Cloud launches for DAEX Web. A browser tab has no main process to run
 * them, so it follows them itself (`shared/cloudChatLaunchHost.ts`). Here is
 * only what a tab has: its stores, its files and its counts.
 */
export function createCloudChatLaunches({ readImage, stageFile, ...deps }: CloudChatLaunchDeps): CloudChatLaunchHost {
  const host = createCloudChatLaunchHost({
    ...deps,
    files: (cloud) => createLaunchFiles({ readImage, stageFile, cloud }),
    sameRepository: sameRepositoryNow,
    samePin: (a, b) => pinKey(a) === pinKey(b),
    catalog: () => cloudCatalogOf(cloudAccountNow()),
    createPoller: createBackoffPoller,
    onStartFailed: (refusal) => captureCloudComputerCreate({ outcome: "failed", ...(refusal ? classifyCloudCreateFailure(refusal) : { reason: "start_failed" }) }),
    noteFailure: (step, error) => {
      console.warn(`[ade-web] cloud launch: ${step} failed`, error);
      const code = error instanceof CloudApiError ? error.code : null;
      forwardSignalToSentry("web.cloud_launch_step_failed", { step, code }, `cloud_launch_step_failed:${step}`, "info");
    },
  });
  const stopAsking = askBeforeLeaving(host.holdsMessages);
  return { ...host, dispose: () => { stopAsking(); host.dispose(); } };
}
