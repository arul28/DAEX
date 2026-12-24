import React, { useCallback, useEffect, useState } from "react";
import { createDefaultLeadConfig } from "../../../shared/lead";
import type { OpenProjectBinding } from "../../../shared/types";
import { plainErrorText } from "../../lib/plainError";
import { showToast } from "../app/toast/toastStore";
import { LeadAvatar } from "./LeadAvatar";
import { isLeadApiAvailable, setSessionLead } from "./leadApi";

const PROMOTION_DISMISSED_PREFIX = "ade.lead.promotionDismissed.v1:";

function isPromotionDismissed(sessionId: string): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(`${PROMOTION_DISMISSED_PREFIX}${sessionId}`) === "1";
  } catch {
    return false;
  }
}

function dismissPromotion(sessionId: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(`${PROMOTION_DISMISSED_PREFIX}${sessionId}`, "1");
  } catch {
    // Best-effort persistence.
  }
}

export type LeadPromotionCardProps = {
  sessionId: string;
  sessionTitle: string;
  managedCount: number;
  binding?: OpenProjectBinding | null;
};

/**
 * Dismissible promotion card rendered above the composer when a non-Lead Work
 * chat manages >= 3 threads.
 */
export const LeadPromotionCard = React.memo(function LeadPromotionCard({
  sessionId,
  sessionTitle,
  managedCount,
  binding = null,
}: LeadPromotionCardProps) {
  const [dismissed, setDismissed] = useState(() => isPromotionDismissed(sessionId));
  const [promoting, setPromoting] = useState(false);

  useEffect(() => {
    setDismissed(isPromotionDismissed(sessionId));
    setPromoting(false);
  }, [sessionId]);

  const handleDismiss = useCallback(() => {
    dismissPromotion(sessionId);
    setDismissed(true);
  }, [sessionId]);

  const handlePromote = useCallback(async () => {
    if (promoting) return;
    setPromoting(true);
    try {
      await setSessionLead(
        {
          sessionId,
          lead: createDefaultLeadConfig({
            seed: sessionTitle || sessionId,
            generating: true,
          }),
          generateAvatar: true,
        },
        binding,
      );
    } catch (error) {
      setPromoting(false);
      showToast({
        title: "Couldn't promote to Lead",
        message: plainErrorText(error, "Please try again."),
        tone: "error",
      });
    }
  }, [binding, promoting, sessionId, sessionTitle]);

  if (dismissed || !isLeadApiAvailable()) return null;

  return (
    <div
      data-testid="lead-promotion-card"
      className="mx-3 mb-2 flex items-center gap-3 rounded-xl border border-fg/[0.08] bg-fg/[0.03] px-3 py-2.5"
    >
      <LeadAvatar seed={sessionTitle || sessionId} size={24} className="shrink-0" />
      <div className="min-w-0 flex-1">
        <div className="text-[12px] font-semibold text-fg">Turn into a Lead?</div>
        <div className="mt-0.5 text-[11px] leading-snug text-muted-fg/80">
          A Lead chat can coordinate your {managedCount} threads in one managed session and declutter your workspace.
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={handleDismiss}
          disabled={promoting}
          data-testid="lead-promotion-dismiss"
          className="kit-btn kit-btn-ghost text-[11px]"
          data-size="sm"
        >
          Not now
        </button>
        <button
          type="button"
          onClick={() => void handlePromote()}
          disabled={promoting}
          data-testid="lead-promotion-accept"
          className="kit-btn kit-btn-primary text-[11px]"
          data-size="sm"
        >
          {promoting ? "Promoting…" : "Make Lead"}
        </button>
      </div>
    </div>
  );
});
