import { newCloudLaunchId } from "../../../shared/accountCloudLaunches";
import type { CloudSizeId } from "../../../shared/cloudTiers";
import { upstreamChatRoute } from "../../../shared/upstreamRoutes";
import { runAccountCall } from "../../lib/adeCloudAccountRead";
import { extractError } from "../../lib/format";
import { ensureHarnessPresetOnBrain } from "../../lib/harnessPresetAccountSync";
import { buildGitHubLaunchIssue, issueAdeCloudLaunchArgs } from "../../lib/linearBatchLaunch";
import { rootAppStoreApi } from "../../state/appStore";
import { refreshCloudAccount } from "../../state/cloudAccountStore";
import { startAdeCloudLaunch } from "../chat/launch/adeCloudLaunch";
import type { GitHubIssueDetail } from "../issues/githubIssueStore";
import { resolveHarnessLaunchTarget } from "../settings/harnesses/harnessLaunchTarget";
import type { SessionLaunchModelConfig } from "../shared/SessionLaunchModelControls";
import { upstreamBinding } from "./upstreamStore";

/**
 * Starts the task: the issue is this person's from here on, and a DAEX Cloud
 * computer gets a lane and a chat with this message and the issue. It is the
 * launch every issue has in DAEX, for a repository that is not the person's
 * project, so its chat opens here and no project tab does. Answers why it
 * could not, or null.
 */
export async function launchUpstreamTask(input: {
  repo: string;
  issue: GitHubIssueDetail;
  text: string;
  config: SessionLaunchModelConfig;
  cloud: { sizeId: CloudSizeId; sizePicked: boolean; os: "linux" | "mac" };
  /** False once the person left the page: nothing starts then. */
  here: () => boolean;
  navigate: (route: string) => void;
}): Promise<string | null> {
  const { repo, issue, text, cloud } = input;
  const { nativeControls, ...config } = input.config;
  const { number } = issue;
  try {
    const launchIssue = buildGitHubLaunchIssue(issue);
    if (!launchIssue) return `#${number} is a pull request, not an issue.`;
    await ensureHarnessPresetOnBrain(config.presetId, { targetsAnotherMachine: true });
    const preset = resolveHarnessLaunchTarget(config.presetId, rootAppStoreApi.getState().harnessPresets);
    if (config.presetId && !preset) return "This custom provider is gone. Pick another model.";

    // The task, its lane, its launch and its first chat have one id. The issue is
    // taken for it before anything starts, so two people don't start the same one.
    const launchId = newCloudLaunchId();
    // Validate the complete route before reserving the issue.
    const args = issueAdeCloudLaunchArgs({
      issue: launchIssue,
      config: {
        ...config,
        kickoffPrompt: text,
        // Its own name: from a fork, the branch alone says whose pull request it is.
        branchOverride: `${launchIssue.branchName}-${launchId.slice(0, 8)}`,
        nativeControls,
        presetLaunch: preset ? { presetId: preset.presetId, harness: preset.harness, model: preset.launchModelId } : null,
      },
    }, { launchId, laneId: launchId });
    if (!input.here()) return "You left the page before the task started. Launch it again.";
    const taken = await runAccountCall({ call: "upstreamStart", repo, number, launchId });
    if (!taken) return "This version of the app can't start a task. Update it, then launch again.";
    if (!taken.ok) return taken.message;
    if (!input.here()) return "You left the page before the task started. Launch it again.";
    // The card in the chat follows it from here, with its own Retry and Cancel.
    void startAdeCloudLaunch({
      args: { ...args, mode: "foreground" },
      sizeId: cloud.sizeId,
      sizeChoice: cloud.sizePicked ? "picked" : "default",
      os: cloud.os,
      originUrl: `https://github.com/${repo}`,
      binding: upstreamBinding(repo),
    });
    // The account's list of Upstream chats sends every click on this one here.
    refreshCloudAccount();
    input.navigate(upstreamChatRoute({ repo, number, laneId: launchId }));
    return null;
  } catch (error) {
    return extractError(error);
  }
}
