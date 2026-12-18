import { useEffect } from "react";
import { ShieldCheck } from "@phosphor-icons/react";

import { PRIVACY_CHANGES_URL } from "../../../shared/legalLinks";
import { openExternalUrl } from "../../lib/openExternal";
import { markPrivacyPolicyNoticeSeen, privacyPolicyNoticeSeen } from "../../lib/privacyPolicyNotice";
import { BRAND } from "../../../shared/brand";
import { dismissToast, READABLE_TOAST_DURATION_MS, showToast } from "./toast/toastStore";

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
      message: `It now lists everything ${BRAND.NAME} collects and where it goes, and adds sponsored cards on the ${BRAND.CLOUD_NAME} Free plan.`,
      durationMs: READABLE_TOAST_DURATION_MS,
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
