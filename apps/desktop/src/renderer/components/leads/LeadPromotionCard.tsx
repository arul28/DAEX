import React, { useState } from "react";
import type { OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { primarySessionLabel } from "../../lib/sessions";
import { Banner } from "../ui/notice/Banner";
import { LeadAvatar } from "./LeadAvatar";
import { isLeadApiAvailable, promoteSessionToLead } from "./leadApi";

const PROMOTION_DISMISSED_PREFIX = "ade.lead.promotionDismissed.v1:";

function isPromotionDismissed(sessionId: string): boolean {
  try {
    return window.localStorage.getItem(`${PROMOTION_DISMISSED_PREFIX}${sessionId}`) === "1";
  } catch {
    return false;
  }
}

/**
 * Offers to make a chat a Lead, above its composer. The chat pane shows it from
 * `LEAD_PROMOTION_MANAGED_THRESHOLD` threads on. Key it by chat.
 */
export const LeadPromotionCard = React.memo(function LeadPromotionCard({
  session,
  managedCount,
  binding = null,
}: {
  session: TerminalSessionSummary;
  managedCount: number;
  binding?: OpenProjectBinding | null;
}) {
  const [dismissed, setDismissed] = useState(() => isPromotionDismissed(session.id));
  const [promoting, setPromoting] = useState(false);

  if (dismissed || !isLeadApiAvailable()) return null;

  const dismiss = () => {
    setDismissed(true);
    try {
      window.localStorage.setItem(`${PROMOTION_DISMISSED_PREFIX}${session.id}`, "1");
    } catch {
      // Hidden until the chat is opened again.
    }
  };
  const promote = () => {
    setPromoting(true);
    void promoteSessionToLead(session, binding).finally(() => setPromoting(false));
  };

  return (
    <Banner
      layout="inline"
      testId="lead-promotion-card"
      style={{ margin: "0 12px 8px" }}
      model={{
        id: `lead-promotion:${session.id}`,
        tone: "accent",
        icon: <LeadAvatar seed={primarySessionLabel(session) || session.id} size={20} />,
        title: "Turn into a Lead?",
        detail: `Let this chat run your ${managedCount} threads. They move under it, and you get one answer.`,
        actions: [
          { label: "Make Lead", onClick: promote, variant: "primary", busy: promoting, disabled: promoting },
        ],
        dismiss: { onDismiss: dismiss, title: "Not now", label: "Not now" },
      }}
    />
  );
});
