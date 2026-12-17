import { useEffect, useRef } from "react";
import { parseCloudCode } from "../../../../../../account-directory/src/cloud/inviteCode";
import { cloudReferralOf } from "../../../../shared/adeCloud";
import { cloudUnitWords } from "../../../../shared/cloudUnitWords";
import { forwardSignalToSentry } from "../../../../shared/sentry/logBridge";
import { captureInviteAnalytics } from "../../../lib/invitePill";
import { isAdeAvailable } from "../../../lib/adeAvailability";
import { clearPendingInvite, pendingInviteCode, pendingInviteIsLinked, usePendingInviteCode } from "../../../lib/pendingInvite";
import { notePromo, promoNotice } from "../../../lib/promoNotices";
import { refreshCloudAccount, useCloudAccount } from "../../../state/cloudAccountStore";
import { showToast } from "../../app/toast/toastStore";
import { showInviteAddedToast, showPromoToast } from "./CloudInvite";

/**
 * Enters the code held at sign-in (`pendingInvite.ts`: the sign-in card's
 * box, the web app's `?invite=`, an invite link on the clipboard) for the
 * account as soon as it is signed in and its DAEX Cloud account reads, then
 * forgets it. One toast says what happened. The server checks every rule (one
 * code per account, past the window, a code that ended) and says why; a
 * failure to reach it keeps the code for the next account read.
 *
 * It also says, once, where the account's promo code stands: a code from an
 * ad's link is added on the server during sign-up, so this may be the first
 * this computer hears of it, and the credits land later ("+300 credits").
 */
export function PendingInviteRedeemer() {
  const code = usePendingInviteCode();
  const account = useCloudAccount();
  const tried = useRef<string | null>(null);

  useEffect(() => {
    const referral = cloudReferralOf(account);
    if (!account || !referral?.promo) return;
    const { promo } = referral;
    const said = promoNotice(referral.code, promo.code);
    if (said === promo.state) return;
    // Paid before this computer ever heard of it: old news, the balance shows it.
    if (promo.state === "paid" && said !== "pending") notePromo(referral.code, promo.code, "paid");
    else showPromoToast(promo, referral.code, cloudUnitWords(account).scale);
  }, [account]);

  useEffect(() => {
    // Nothing held: the same code held again later is tried again.
    if (!code) tried.current = null;
    if (!code || !account || tried.current === code) return;
    const referral = cloudReferralOf(account);
    if (!referral) return;
    const redeem = window.ade?.cloud?.redeemInvite;
    if (!isAdeAvailable(redeem)) return;
    tried.current = code;
    const isPromo = parseCloudCode(code)?.kind === "promo";
    if (
      // The person's own link, copied from the invite window before a sign-in: not an invite to them.
      parseCloudCode(referral.link)?.code === code
      // The site's links repeat an ad's code for 30 days: this account already has its answer.
      || (isPromo && pendingInviteIsLinked() && promoNotice(referral.code, code) !== null)
    ) {
      clearPendingInvite();
      return;
    }
    const { noun, scale } = cloudUnitWords(account);
    const keepForLater = (failure: string) => {
      // No answer: keep the code; the next account read tries again.
      tried.current = null;
      forwardSignalToSentry("cloud.invite_held_redeem_failed", { failure }, "cloud.invite_held_redeem_failed", "info");
    };
    void (async () => {
      try {
        const outcome = await redeem(code);
        // Desktop answers a failure to reach the server instead of throwing; too many tries this minute passes too.
        if (!outcome.ok && (outcome.reason === "unavailable" || outcome.reason === "rate_limited")) return keepForLater(outcome.reason);
        // The account's invite state changed either way.
        if (outcome.ok) refreshCloudAccount();
        // Signed out meanwhile and another invite held since: that one stays, and this answer isn't shown.
        if (pendingInviteCode() !== code) return;
        clearPendingInvite();
        if (outcome.ok) {
          captureInviteAnalytics({ action: "invite_code_entered", outcome: "accepted_at_sign_in" });
          showInviteAddedToast({ rewarded: outcome.rewarded, referral: outcome.referral, rewardMilli: outcome.referral?.rewardMilli ?? referral.rewardMilli, noun, scale });
        } else {
          captureInviteAnalytics({ action: "invite_code_entered", outcome: `refused_at_sign_in_${outcome.reason}` });
          if (isPromo) notePromo(referral.code, code, "not_added");
          showToast({ tone: "info", title: isPromo ? `Code ${code} wasn't added` : "Your invite wasn't added", message: outcome.message });
        }
      } catch {
        keepForLater("threw");
      }
    })();
  }, [account, code]);

  return null;
}
