import { useEffect, useRef } from "react";
import { cloudReferralOf, formatCloudHours, CLOUD_REFERRAL_REWARD_MILLI } from "../../../../shared/adeCloud";
import { cloudUnitWords } from "../../../../shared/cloudUnitWords";
import { BRAND } from "../../../../shared/brand";
import { captureInviteAnalytics } from "../../../lib/invitePill";
import { isAdeAvailable } from "../../../lib/adeAvailability";
import { clearPendingInvite, usePendingInviteCode } from "../../../lib/pendingInvite";
import { refreshCloudAccount, useCloudAccount } from "../../../state/cloudAccountStore";
import { showToast } from "../../app/toast/toastStore";

/**
 * Enters the invite held at sign-in (`pendingInvite.ts`: the sign-in card's
 * box, the web app's `?invite=`, an invite link on the clipboard) for the
 * account as soon as it is signed in and its DAEX Cloud account reads, then
 * forgets it. One toast says what happened. A failure to reach the server
 * keeps the code for the next launch; a refusal (already invited, past 30
 * days, your own code) is said once and dropped.
 */
export function PendingInviteRedeemer() {
  const code = usePendingInviteCode();
  const account = useCloudAccount(code != null);
  const tried = useRef<string | null>(null);

  useEffect(() => {
    if (!code || !account || tried.current === code) return;
    const referral = cloudReferralOf(account);
    if (!referral) return;
    const redeem = window.ade?.cloud?.redeemInvite;
    if (!isAdeAvailable(redeem)) return;
    tried.current = code;
    const { noun, scale } = cloudUnitWords(account);
    const reward = formatCloudHours(referral.rewardMilli || CLOUD_REFERRAL_REWARD_MILLI, scale);
    if (referral.hasReferrer) {
      // A code entered in Settings clears the held one first (`InviteCodeBox`), so this is an account invited before.
      clearPendingInvite();
      showToast({ tone: "info", title: "Your invite wasn't added", message: "This account already has an invite, so another one can't be added." });
      return;
    }
    if (!referral.canEnterCode) {
      clearPendingInvite();
      showToast({
        tone: "info",
        title: "Your invite wasn't added",
        message: "Invites can be added only in the first 30 days after an account is made.",
      });
      return;
    }
    void (async () => {
      try {
        const outcome = await redeem(code);
        clearPendingInvite();
        if (outcome.ok) {
          captureInviteAnalytics({ action: "invite_code_entered", outcome: "accepted_at_sign_in" });
          showToast({
            tone: "success",
            title: outcome.rewarded ? `You both got ${reward} free cloud ${noun}` : "Your invite is added",
            message: outcome.rewarded ? "They never expire." : `You and your friend both get ${reward} free cloud ${noun} when your first chat runs on ${BRAND.CLOUD_NAME}.`,
          });
          refreshCloudAccount();
        } else {
          captureInviteAnalytics({ action: "invite_code_entered", outcome: `refused_at_sign_in_${outcome.reason}` });
          // A refusal is the person's situation, not a bug: no error tone (it would offer "Report…").
          showToast({ tone: "warning", title: "Your invite wasn't added", message: outcome.message });
        }
      } catch {
        // No answer: keep the code; the next launch (or account read) tries again.
        tried.current = null;
      }
    })();
  }, [account, code]);

  return null;
}
