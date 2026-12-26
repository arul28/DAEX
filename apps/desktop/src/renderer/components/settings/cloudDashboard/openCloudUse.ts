import { githubRepoOf } from "../../../../shared/cloudLaneLaunch";
import { buildDeeplink, type DeeplinkEnvelope } from "../../../../shared/deeplinks";
import { sameMachineKey } from "../../../../shared/machineAddress";
import { captureError } from "../../../../shared/sentry/capture";
import { navigateToAppTarget, openAdeDeeplink } from "../../../lib/openExternal";
import { readAccountProjectList, thisMachineKeyNow } from "../../../state/accountProjectListStore";
import { scoutRoute } from "../../bots/useMainScout";
import { accountProjectOfOrigin, type CloudUseTarget } from "./cloudUse";

/** The repository a link names, so an app that shows another project offers to switch. */
function envelopeOf(origin: string | null): DeeplinkEnvelope | undefined {
  const repo = githubRepoOf(origin);
  return repo ? { repoOwner: repo.owner, repoName: repo.repo } : undefined;
}

/**
 * Opens what uses a computer. Every way in goes through the app's own
 * navigation, on the desktop and on the web, and none wakes a computer:
 *
 * - a chat with a saved copy opens from it on its repository (in place when
 *   the tab shows it, else on the repository's DAEX Cloud tab), awake, asleep
 *   or gone;
 * - a chat on a computer this window knows opens there: that computer says
 *   which project holds it. One whose computer is not known is looked up, never
 *   assumed to be on this one;
 * - a lane opens on its newest saved chat, else as a lane link.
 */
export async function openCloudUse(target: CloudUseTarget): Promise<void> {
  if (target.kind === "scout") {
    navigateToAppTarget({ kind: "route", route: scoutRoute(target.botId) });
    return;
  }
  if (target.kind === "lane") {
    const chat = await newestSavedChatOfLane(target.laneId, target.machineKeys);
    if (chat && openSavedChat({ chatId: chat.chatId, laneId: target.laneId, projectOrigin: chat.projectKey ?? target.projectOrigin, machineKey: chat.machineKey })) return;
    navigateToAppTarget({ kind: "lane", laneId: target.laneId, envelope: envelopeOf(target.projectOrigin) ?? null });
    return;
  }
  const envelope = envelopeOf(target.projectOrigin);
  if (target.saved) {
    // A repository the account's list does not name yet: the app looks the saved copy up itself.
    if (!openSavedChat(target)) navigateToAppTarget({ kind: "work", sessionId: target.chatId, laneId: target.laneId, envelope: envelope ?? null, accountMachineKey: target.machineKey });
    return;
  }
  const machineKey = target.machineKey ?? (target.here ? thisMachineKeyNow() : null);
  if (machineKey) {
    // No lane in the link: the chat names it, and a link refuses a lane id that is not a UUID.
    openAdeDeeplink(buildDeeplink({
      kind: "session",
      sessionId: target.chatId,
      ...(envelope ? { envelope } : {}),
      accountMachineKey: machineKey,
    }, { form: "ade" }));
    return;
  }
  navigateToAppTarget({ kind: "work", sessionId: target.chatId, laneId: target.laneId, envelope: envelope ?? null });
}

/** False when the account's list names no project for its repository: another way in is tried then. */
function openSavedChat(chat: { chatId: string; laneId: string | null; projectOrigin: string | null; machineKey: string | null }): boolean {
  const project = accountProjectOfOrigin(chat.projectOrigin, readAccountProjectList().projects);
  if (!project) return false;
  navigateToAppTarget({
    kind: "account-project",
    accountProjectId: project.id,
    name: project.name,
    reason: "no-copy",
    savedCopy: true,
    sessionId: chat.chatId,
    laneId: chat.laneId,
    projectKey: chat.projectOrigin,
    accountMachineKey: chat.machineKey,
  });
  return true;
}

/** Only on the lane's own computers (`machineKeys`, the one it is on now first): another one can have a lane with the same id. */
async function newestSavedChatOfLane(laneId: string, machineKeys: readonly string[]) {
  const list = window.ade.cloud?.savedChats?.list;
  if (typeof list !== "function") return null;
  try {
    for (const machineKey of machineKeys) {
      // An older server ignores `laneId` and answers every lane's.
      const answer = await list({ machineKey, laneId, limit: 20 });
      const chat = answer?.chats.find((entry) => entry.laneId === laneId && sameMachineKey(entry.machineKey, machineKey));
      if (chat) return chat;
    }
    return null;
  } catch (error) {
    captureError(error, { fingerprint: ["cloud-dashboard", "lane-chat-lookup"], level: "warning", handled: true });
    return null;
  }
}
