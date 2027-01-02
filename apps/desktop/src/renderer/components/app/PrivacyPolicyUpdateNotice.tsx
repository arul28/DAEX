import { useEffect } from "react";
import { ShieldCheck } from "@phosphor-icons/react";

import { BRAND } from "../../../shared/brand";
import { PRIVACY_CHANGES_URL } from "../../../shared/legalLinks";
import { openExternalUrl } from "../../lib/openExternal";
import { markPrivacyPolicyNoticeSeen, privacyPolicyNoticeSeen } from "../../lib/privacyPolicyNotice";
import { dismissToast, showToast } from "./toast/toastStore";

const PRIVACY_POLICY_TOAST_ID = "privacy-policy-updated";

/**
 * "We updated our Privacy Policy", once per policy version on this window's
 * origin, shown as a quiet non-blocking toast instead of competing with top
 * app banners. Any answer (read it, Got it, ×) counts as seen. It sends no
 * analytics event.
 */
export function PrivacyPolicyUpdateNotice(): null {
  useEffect(() => {
    if (privacyPolicyNoticeSeen()) return;
    showToast({
      id: PRIVACY_POLICY_TOAST_ID,
      tone: "info",
      icon: <ShieldCheck size={14} weight="bold" />,
      title: "We updated our Privacy Policy",
      message: `You can now connect Claude or ChatGPT once for all your ${BRAND.CLOUD_NAME} computers. ${BRAND.NAME} stores that sign-in only if you do. See all changes.`,
      durationMs: 0,
      actions: [
        {
          label: "Read what changed",
          variant: "solid",
          // For the ↗ glyph; `onClick` opens it and records the answer.
          href: PRIVACY_CHANGES_URL,
          onClick: () => {
            openExternalUrl(PRIVACY_CHANGES_URL);
            markPrivacyPolicyNoticeSeen();
          },
        },
        {
          label: "Got it",
          variant: "secondary",
          onClick: () => {
            markPrivacyPolicyNoticeSeen();
          },
        },
      ],
      onClose: markPrivacyPolicyNoticeSeen,
    });
    return () => dismissToast(PRIVACY_POLICY_TOAST_ID);
  }, []);

  return null;
}
