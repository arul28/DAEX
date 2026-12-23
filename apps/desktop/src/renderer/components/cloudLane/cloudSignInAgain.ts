import { CLOUD_COMPUTER_SIGN_IN_LABEL } from "../../../shared/cloudMac";
import { BRAND } from "../../../shared/brand";
import { noteCloudPersonStart } from "../../state/cloudAdsSent";
import { openExternalUrl } from "../../lib/openExternal";
import { showToast, type ToastInput } from "../app/toast/toastStore";
import { callCloudMachineAction } from "../remoteTargets/useCloudBoxActions";
import { refreshCloudMachines } from "../remoteTargets/useCloudMachines";
import { holdCloudLanePendingPower } from "./cloudLanePendingPower";
import { forgetCloudComputerStatus } from "./useCloudComputerStatus";

const signingIn = new Map<string, Promise<boolean>>();

/**
 * "Sign in again" on a cloud computer that lost its DAEX sign-in: it wakes if
 * it rests, takes a new sign-in, and its DAEX restarts. Takes up to a few
 * minutes; its pill and row read "Signing in" until then. `phrase` names the
 * computer in a sentence ("Fix login's computer"). True once it is signed in;
 * a notice says how it went. Asked again meanwhile, it answers with the same one.
 */
export function signInCloudComputerAgain(instanceId: string, phrase: string): Promise<boolean> {
  const running = signingIn.get(instanceId);
  if (running) return running;
  const started = signIn(instanceId, phrase).finally(() => signingIn.delete(instanceId));
  signingIn.set(instanceId, started);
  return started;
}

async function signIn(instanceId: string, phrase: string): Promise<boolean> {
  const hold = holdCloudLanePendingPower(instanceId, "waking");
  if (!hold) return false;
  forgetCloudComputerStatus(instanceId);
  // The answer comes minutes after the click: one that needs the person stays until they close it.
  const tell = (toast: ToastInput) => showToast({ ...toast, id: `cloud-sign-in:${instanceId}`, replayMask: { title: true } });
  await noteCloudPersonStart(instanceId);
  const result = await callCloudMachineAction({ instanceId, action: "sign-in" });
  const approvalUrl = result?.ok ? result.approvalUrl : undefined;
  const signedIn = result?.ok === true && !approvalUrl;
  if (signedIn) hold.answered();
  else hold.release();
  if (approvalUrl) {
    openExternalUrl(approvalUrl);
    tell({
      tone: "info",
      title: `Approve the sign-in of ${phrase}`,
      message: result?.message,
      durationMs: 0,
      // A browser can block a page that opens this long after the click.
      actions: [{ label: "Open the page", onClick: () => openExternalUrl(approvalUrl) }],
    });
  } else if (signedIn) {
    tell({ tone: "success", title: `${phrase.charAt(0).toUpperCase()}${phrase.slice(1)} is signed in` });
  } else {
    tell({
      tone: "error",
      title: `Couldn't sign in ${phrase}`,
      message: result?.message || `This window can't reach ${BRAND.CLOUD_NAME}. Try it from the ${BRAND.NAME} desktop app.`,
      durationMs: 0,
      actions: [{ label: CLOUD_COMPUTER_SIGN_IN_LABEL, onClick: () => void signInCloudComputerAgain(instanceId, phrase) }],
    });
  }
  const listed = refreshCloudMachines();
  // What goes on from here (a connect, a message that waited) must not read it as signed out from the list before this.
  if (signedIn) await listed;
  return signedIn;
}
