import React, { useMemo, useRef, useState } from "react";
import { BellSimple, Compass, Stack, X } from "@phosphor-icons/react";
import { createDefaultLeadConfig, DEFAULT_LEAD_DRAFT_AVATAR, type LeadAvatarConfig } from "../../../shared/lead";
import type { OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { publicAssetUrl } from "../../lib/publicAssetUrl";
import { primarySessionLabel } from "../../lib/sessions";
import { LeadAvatar } from "./LeadAvatar";
import { isLeadApiAvailable, promoteSessionToLead } from "./leadApi";
import "./leadPromotionCard.css";

const PROMOTION_DISMISSED_PREFIX = "ade.lead.promotionDismissed.v1:";

function isPromotionDismissed(sessionId: string): boolean {
  try {
    return window.localStorage.getItem(`${PROMOTION_DISMISSED_PREFIX}${sessionId}`) === "1";
  } catch {
    return false;
  }
}

/** Violet, indigo and cocoa sink into the night sky; coral stands out on it. */
const COLORS_LOST_ON_SKY: ReadonlySet<string> = new Set(["#8b5cf6", "#6366f1", "#a47148"]);
const SKY_SAFE_COLOR = "#ff5470";

/** The round fluffy blob on the card, in the color this chat's Lead would get. iOS: `workLeadPromotionPreview`. */
function promotionPreviewAvatar(seed: string): LeadAvatarConfig {
  const { avatar } = createDefaultLeadConfig({
    seed,
    material: "fluffy",
    definition: DEFAULT_LEAD_DRAFT_AVATAR.definition,
  });
  return COLORS_LOST_ON_SKY.has(avatar.color) ? { ...avatar, color: SKY_SAFE_COLOR } : avatar;
}

/**
 * Offers to make a chat a Lead, above its composer. The chat pane shows it from
 * `LEAD_PROMOTION_MANAGED_THRESHOLD` threads on. Key it by chat. The pane owns
 * `promoting`: the chat reads as a Lead at once, and the card has to outlast that.
 */
export const LeadPromotionCard = React.memo(function LeadPromotionCard({
  session,
  managedCount,
  binding = null,
  promoting,
  onPromotingChange,
  onFocusComposer,
}: {
  session: TerminalSessionSummary;
  managedCount: number;
  binding?: OpenProjectBinding | null;
  promoting: boolean;
  onPromotingChange: (sessionId: string, promoting: boolean) => void;
  /** Takes the keyboard focus when the card goes away under it. */
  onFocusComposer: () => void;
}) {
  const [dismissed, setDismissed] = useState(() => isPromotionDismissed(session.id));
  const [hovered, setHovered] = useState(false);
  const [ctaFocused, setCtaFocused] = useState(false);
  const ctaRef = useRef<HTMLButtonElement>(null);
  const seed = primarySessionLabel(session) || session.id;
  const avatar = useMemo(() => promotionPreviewAvatar(seed), [seed]);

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
    if (promoting) return;
    onPromotingChange(session.id, true);
    void promoteSessionToLead(session, binding)
      .then((promoted) => {
        if (promoted && ctaRef.current && document.activeElement === ctaRef.current) onFocusComposer();
      })
      .finally(() => onPromotingChange(session.id, false));
  };

  const threads = `${managedCount} ${managedCount === 1 ? "thread" : "threads"}`;
  const title = `Manage these ${threads} as a Lead`;

  return (
    <div
      className="ade-lead-promo"
      role="region"
      aria-label={title}
      data-testid="lead-promotion-card"
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
    >
      <span className="ade-lead-promo-sky" aria-hidden>
        <img src={publicAssetUrl("scenes/1920/twilight-sky.webp")} alt="" decoding="async" draggable={false} />
      </span>
      <div className="ade-lead-promo-row">
        <span className="ade-lead-promo-blob">
          <LeadAvatar avatar={avatar} size={52} mood={hovered || ctaFocused ? "happy" : "neutral"} generating={promoting} />
        </span>
        <div className="ade-lead-promo-words">
          <p className="ade-lead-promo-title">{title}</p>
          <p className="ade-lead-promo-detail">Built for longer tasks spanning multiple agents and threads.</p>
          <ul className="ade-lead-promo-perks">
            <li><Stack size={13} weight="bold" aria-hidden />Groups {threads}</li>
            <li><Compass size={13} weight="bold" aria-hidden />Tracks progress in one place</li>
            <li><BellSimple size={13} weight="bold" aria-hidden />Pings only when needed</li>
          </ul>
        </div>
        <button
          ref={ctaRef}
          type="button"
          className="ade-lead-promo-cta"
          // Not `disabled`: that would drop the keyboard focus while it works.
          aria-disabled={promoting}
          onClick={promote}
          onFocus={() => setCtaFocused(true)}
          onBlur={() => setCtaFocused(false)}
        >
          {promoting ? "Making Lead…" : "Make Lead"}
        </button>
      </div>
      <span className="sr-only" role="status">{promoting ? "Making Lead…" : ""}</span>
      <button type="button" className="ade-lead-promo-close" title="Not now" aria-label="Not now" disabled={promoting} onClick={dismiss}>
        <X size={13} weight="bold" aria-hidden />
      </button>
    </div>
  );
});
