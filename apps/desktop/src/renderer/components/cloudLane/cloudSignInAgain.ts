import { CLOUD_COMPUTER_SIGN_IN_LABEL } from "../../../shared/cloudMac";
import { BRAND } from "../../../shared/brand";
import { noteCloudPersonStart } from "../../state/cloudAdsSent";
import { openExternalUrl } from "../../lib/openExternal";
import { showToast } from "../app/toast/toastStore";
import { callCloudMachineAction } from "../remoteTargets/useCloudBoxActions";
import { refreshCloudMachines } from "../remoteTargets/useCloudMachines";
import { holdCloudLanePendingPower } from "./cloudLanePendingPower";
import { forgetCloudComputerStatus } from "./useCloudComputerStatus";

/**
 * "Sign in again" on a cloud computer that lost its DAEX sign-in: it wakes if
 * it rests, takes a new sign-in, and its DAEX restarts. Takes up to a few
 * minutes; its pill and row read "Signing in" until then. `phrase` names the
 * computer in a sentence ("Fix login's computer").
 */
export async function signInCloudComputerAgain(instanceId: string, phrase: string): Promise<void> {
  const hold = holdCloudLanePendingPower(instanceId, "waking");
  if (!hold) return;
  forgetCloudComputerStatus(instanceId);
  try {
    await noteCloudPersonStart(instanceId);
    const result = await callCloudMachineAction({ instanceId, action: "sign-in" });
    if (result?.ok && result.approvalUrl) {
      openExternalUrl(result.approvalUrl);
      showToast({ tone: "info", title: `Approve the sign-in of ${phrase}`, message: result.message });
    } else if (result?.ok) {
      showToast({ tone: "success", title: `${phrase.charAt(0).toUpperCase()}${phrase.slice(1)} is signed in`, message: result.message });
    } else {
      showToast({
        tone: "warning",
        title: `Couldn't sign in ${phrase}`,
        message: result?.message || `This window can't reach ${BRAND.CLOUD_NAME}. Try it from the ${BRAND.NAME} desktop app.`,
        actions: [{ label: CLOUD_COMPUTER_SIGN_IN_LABEL, onClick: () => void signInCloudComputerAgain(instanceId, phrase) }],
      });
    }
  } finally {
    hold.release();
    refreshCloudMachines();
  }
}
