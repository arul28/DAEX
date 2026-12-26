import { adeCloudAccountProjectId, isAdeCloudBinding } from "../../../shared/adeCloud/binding";
import { encodeCodedErrorMessage } from "../../../shared/codedError";
import type { OpenProjectBinding, PublishProjectInput, PublishProjectResult } from "../../../shared/types";
import { isWebClientMode } from "../../lib/webClientMode";
import { noteAccountProjectChange } from "../../state/accountProjectListClient";

/**
 * Publishes a project to GitHub: on the computer `pin` names, or, when `pin`
 * is a project on DAEX Cloud, through the account with no computer. On the web
 * `publishCurrentProject` itself asks the account.
 */
export async function publishProject(input: PublishProjectInput, pin: OpenProjectBinding): Promise<PublishProjectResult> {
  const accountPublish = window.ade.project.accountPublish;
  if (isWebClientMode() || !isAdeCloudBinding(pin) || !accountPublish) {
    return await window.ade.github.publishCurrentProject(input, pin);
  }
  const answer = await accountPublish(adeCloudAccountProjectId(pin.projectId), input);
  if (answer.project) noteAccountProjectChange({ added: answer.project });
  if (answer.ok) return answer.result;
  const { code, message, manageUrl, githubNewUrl } = answer;
  throw Object.assign(new Error(encodeCodedErrorMessage(code, message)), { code, manageUrl, githubNewUrl });
}
