import { BRAND } from "../../../shared/brand";
import type { CloudSponsoredConsent } from "../../../shared/adeCloud";
import { cloudAccountGeneration, freeModelsForSend } from "../../state/cloudAccountStore";
import { showToast } from "../app/toast/toastStore";
import { askAdeFreeModelsConsentAnswer } from "../shared/ModelPicker/AdeFreeModelsConsentDialog";
import { askAdeFreeModelsUnlock } from "../shared/ModelPicker/AdeFreeModelsUnlockDialog";

/**
 * Only for a send to a DAEX Free Model. Missing state is never permission.
 * A consent refusal from the host overrides even a recently cached grant.
 * Only an explicit decline may select the draft's Zen fallback.
 */
export async function confirmFreeModelSend(
  stillWanted: () => boolean,
  reviewConsent = false,
): Promise<CloudSponsoredConsent | null> {
  const generation = cloudAccountGeneration();
  const current = () => generation === cloudAccountGeneration() && stillWanted();
  let free = await freeModelsForSend().catch(() => null);
  if (!current()) return null;
  if (!free?.available) {
    showToast({
      tone: "error",
      title: free ? `${BRAND.NAME} Free Models are unavailable here` : "Couldn't check Free Models access",
      message: free?.reason === "country" ? "Pick another model to send this message." : "Check your account and try again, or pick another model.",
    });
    return null;
  }
  if (free.locked) {
    free = await askAdeFreeModelsUnlock();
    if (!current() || !free?.available || free.locked) return null;
  }
  if (!reviewConsent && free.consent === "granted") return "granted";
  const answer = await askAdeFreeModelsConsentAnswer();
  return current() ? answer : null;
}
