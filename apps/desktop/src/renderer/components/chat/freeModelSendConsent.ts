import { BRAND } from "../../../shared/brand";
import type { CloudSponsoredConsent } from "../../../shared/adeCloud";
import { cloudAccountGeneration, freeModelsForSend } from "../../state/cloudAccountStore";
import { showToast } from "../app/toast/toastStore";
import { askAdeFreeModelsConsentAnswer } from "../shared/ModelPicker/AdeFreeModelsConsentDialog";
import { askAdeFreeModelsUnlock } from "../shared/ModelPicker/AdeFreeModelsUnlockDialog";

/**
 * Only for a send to a DAEX Free Model. Missing state is never permission.
 * Where the account needs no yes first, its state already says `granted`.
 * "declined" sends nothing and picks no other model: the caller shows
 * `FreeModelsAdsOffCard`. A person who already said no isn't asked again at
 * each Send, only told. `reviewConsent` (Turn ads on, or a consent refusal from
 * the host, which overrides even a recently cached grant) always asks.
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
  if (!reviewConsent && free.consent) return free.consent;
  const answer = await askAdeFreeModelsConsentAnswer();
  return current() ? answer : null;
}
