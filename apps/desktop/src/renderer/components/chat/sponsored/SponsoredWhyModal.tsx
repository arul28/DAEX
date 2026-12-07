import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowUpRight, Megaphone, Question, X } from "@phosphor-icons/react";
import type { CloudSponsoredSidebarContext } from "../../../../shared/adeCloud";
import { BRAND } from "../../../../shared/brand";
import { laneDisplayName } from "../../../../shared/laneDisplayName";
import { navigateToAppTarget, openExternalUrl } from "../../../lib/openExternal";
import { useCloudAccount } from "../../../state/cloudAccountStore";
import { Button } from "../../ui/Button";

/**
 * Consumer-facing "Why am I seeing this?" modal & tiny `?` button shown on
 * every sponsored card. Tailors its explanation to the exact placement and
 * active cloud service(s) on ad-supported pricing, explains how ads keep
 * DAEX affordable, and tells the person clearly how turning ads off works.
 */

export type SponsoredWhyContext =
  | { kind: "cloud"; chatTitle?: string | null }
  | { kind: "phone"; chatTitle?: string | null }
  | { kind: "timed"; chatTitle?: string | null }
  | { kind: "routed"; laneName?: string | null; proved?: boolean }
  | { kind: "sidebar"; sidebar: CloudSponsoredSidebarContext; proved?: boolean }
  | { kind: "free_models"; chatTitle?: string | null };

const listeners = new Set<(next: SponsoredWhyContext | null) => void>();
let currentWhy: SponsoredWhyContext | null = null;

export function openSponsoredWhyModal(context: SponsoredWhyContext): void {
  currentWhy = context;
  for (const listener of listeners) listener(currentWhy);
}

export function closeSponsoredWhyModal(): void {
  currentWhy = null;
  for (const listener of listeners) listener(null);
}

/** Tiny, quiet `?` button placed right beside the hide (`×`) button on every sponsored card. */
export function SponsoredWhyButton({
  context,
  className = "ade-sponsored-why",
}: {
  context: SponsoredWhyContext;
  className?: string;
}) {
  return (
    <button
      type="button"
      className={className}
      aria-label="Why am I seeing this sponsored card?"
      title="Why am I seeing this?"
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        openSponsoredWhyModal(context);
      }}
    >
      <Question size={11} weight="bold" aria-hidden />
    </button>
  );
}

type ModalCopy = {
  kicker: string;
  title: string;
  lead: string;
  sectionLabel: string;
  items: Array<{ name: string; meta: string }>;
  turnOff: string;
};

function modalCopyFor(context: SponsoredWhyContext, paidPlan: boolean, discountPct: number): ModalCopy {
  const discount = discountPct > 0 ? `${discountPct}% off` : "ad-supported pricing";
  const localAndPlan = paidPlan
    ? `You can turn ads off anytime in Settings → ${BRAND.CLOUD_NAME}. Using ${BRAND.NAME} on your own computer is always free with zero ads, and your Small cloud computers stay free on your plan — turning ads off simply switches bigger cloud computers and the Cloud iPhone from ${discount} to standard pricing.`
    : `You can turn ads off anytime in Settings → ${BRAND.CLOUD_NAME}. Using ${BRAND.NAME} on your own computer is always free with zero ads, and your monthly free credits still work — turning ads off simply switches Small cloud computers, bigger computers, and the Cloud iPhone from ad-supported pricing to standard credit rates.`;

  switch (context.kind) {
    case "sidebar": {
      const s = context.sidebar;
      const lane = s.laneName ? laneDisplayName({ name: s.laneName }) : null;
      const count = s.count ?? 1;
      if (s.kind === "computer") {
        const extra = count > 1 ? ` (+${count - 1} more running)` : "";
        return {
          kicker: "Bottom-left sidebar card",
          title: `Your background ${BRAND.CLOUD_NAME} work is on ad-supported pricing`,
          lead: `You have ads turned on so ${BRAND.CLOUD_NAME} stays super affordable. Even while you work elsewhere, you have cloud compute running in the background — showing one quiet card here keeps it at ${discount} without interrupting your open chat.`,
          sectionLabel: "Background cloud work",
          items: [{ name: `${lane ?? `${BRAND.CLOUD_NAME} computer`}${extra}`, meta: context.proved ? `Running · ${discount} active` : `Running · ad-supported pricing` }],
          turnOff: localAndPlan,
        };
      }
      if (s.kind === "phone") {
        return {
          kicker: "Bottom-left sidebar card",
          title: `Your ${BRAND.CLOUD_NAME} iPhone is running on ad-supported pricing`,
          lead: `You have ads turned on to lower ${BRAND.CLOUD_NAME} iPhone costs. While your hosted iPhone runs in the background, showing one quiet card here keeps its ${discount} active.`,
          sectionLabel: "Active Cloud iPhone",
          items: [{ name: `${BRAND.CLOUD_NAME} iPhone`, meta: context.proved ? `Live · ${discount} active` : `Live · ad-supported pricing` }],
          turnOff: localAndPlan,
        };
      }
      const unreadName = lane ?? (count > 1 ? `${count} unread cloud chats` : "Unread cloud chat");
      return {
        kicker: "Bottom-left sidebar card",
        title: `You have finished ${BRAND.CLOUD_NAME} work waiting in your sidebar`,
        lead: `You have ads turned on to help keep ${BRAND.CLOUD_NAME} cheap. You have recent finished cloud replies waiting for you in the sidebar, so we show one quiet card here while no other card is on screen.`,
        sectionLabel: "Waiting cloud replies",
        items: [{ name: unreadName, meta: count > 1 ? `${count} finished cloud chats · ad-supported pricing` : "Finished cloud reply · ad-supported pricing" }],
        turnOff: localAndPlan,
      };
    }
    case "routed": {
      const lane = context.laneName ? laneDisplayName({ name: context.laneName }) : null;
      return {
        kicker: "Local chat with a cloud lane",
        title: `This chat started a ${BRAND.CLOUD_NAME} lane in the background`,
        lead: `Your agent in this local chat spun up a ${BRAND.CLOUD_NAME} computer to do work for you. Because you have ads on for lower cloud pricing, showing a card here keeps that background cloud computer at ${discount} while you stay in this conversation.`,
        sectionLabel: "Cloud lane started by this chat",
        items: [{ name: lane ?? `${BRAND.CLOUD_NAME} lane`, meta: context.proved ? `${discount} active` : "Ad-supported pricing" }],
        turnOff: localAndPlan,
      };
    }
    case "phone":
      return {
        kicker: `${BRAND.CLOUD_NAME} iPhone`,
        title: `This chat used the ${BRAND.CLOUD_NAME} iPhone on ad-supported pricing`,
        lead: `Running a hosted Mac and iOS Simulator in the cloud isn't cheap. Having ads on gives you ${discount} on your Cloud iPhone time, and showing a card here pays for that discount.`,
        sectionLabel: "Cloud iPhone session",
        items: [{ name: context.chatTitle?.trim() || "This chat", meta: `${BRAND.CLOUD_NAME} iPhone · ${discount}` }],
        turnOff: localAndPlan,
      };
    case "timed":
      return {
        kicker: "Long cloud run (15+ minutes)",
        title: `Keeping a long ${BRAND.CLOUD_NAME} turn discounted`,
        lead: `This chat has been running on ad-supported ${BRAND.CLOUD_NAME} compute for over 15 minutes. Showing a card occasionally during long runs helps cover server costs so we can keep ${BRAND.CLOUD_NAME} as cheap as possible.`,
        sectionLabel: "Currently running",
        items: [{ name: context.chatTitle?.trim() || "This chat", meta: `${BRAND.CLOUD_NAME} · ${discount}` }],
        turnOff: localAndPlan,
      };
    case "free_models":
      return {
        kicker: `${BRAND.NAME} Free Models`,
        title: `Ads pay for ${BRAND.NAME} Free Models so you don't have to`,
        lead: `This chat uses ${BRAND.NAME} Free Models — hosted AI models we provide with no API key or paid subscription required. Showing a sponsored card here covers the model cost so we can keep offering them free.`,
        sectionLabel: "Model in this chat",
        items: [{ name: `${BRAND.NAME} Free Models`, meta: "100% ad-funded · no credits used" }],
        turnOff: `You can switch to your own provider or turn ads off anytime in Settings → ${BRAND.CLOUD_NAME}. Turning ads off turns off ${BRAND.NAME} Free Models, while your own API keys and subscriptions keep working with zero ads.`,
      };
    case "cloud":
    default:
      return {
        kicker: `${BRAND.CLOUD_NAME} chat`,
        title: `Sponsored cards keep ${BRAND.CLOUD_NAME} affordable`,
        lead: `This chat runs on a ${BRAND.CLOUD_NAME} computer with ads turned on. Ads help pay for the cloud server behind this chat — keeping Small computers free on the Free plan and giving ${discount} on larger computers.`,
        sectionLabel: "This chat",
        items: [{ name: context.chatTitle?.trim() || "This chat", meta: `${BRAND.CLOUD_NAME} computer · ad-supported pricing` }],
        turnOff: localAndPlan,
      };
  }
}

/** App-level modal host mounted once beside `DialogHost`. */
export function SponsoredWhyModalHost() {
  const [context, setContext] = useState<SponsoredWhyContext | null>(() => currentWhy);
  const account = useCloudAccount(context !== null);

  useEffect(() => {
    const onChange = (next: SponsoredWhyContext | null) => setContext(next);
    listeners.add(onChange);
    return () => {
      listeners.delete(onChange);
    };
  }, []);

  useEffect(() => {
    if (!context) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeSponsoredWhyModal();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [context]);

  if (!context || typeof document === "undefined") return null;

  const paidPlan = account?.plan === "paid";
  const discountPct = account?.pricing?.ads.discountPct ?? 20;
  const copy = modalCopyFor(context, paidPlan, discountPct);

  const openSettings = () => {
    closeSponsoredWhyModal();
    navigateToAppTarget({ kind: "settings", tab: "ade-cloud" });
  };

  return createPortal(
    <div
      className="ade-sponsored-why-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) closeSponsoredWhyModal();
      }}
    >
      <div
        className="ade-sponsored-why-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ade-sponsored-why-title"
        data-testid="sponsored-why-modal"
      >
        <div className="ade-sponsored-why-head">
          <span className="ade-sponsored-why-icon" aria-hidden>
            <Megaphone size={16} weight="duotone" />
          </span>
          <div className="ade-sponsored-why-head-text">
            <div className="ade-sponsored-why-kicker">{copy.kicker}</div>
            <h2 id="ade-sponsored-why-title" className="ade-sponsored-why-title">{copy.title}</h2>
          </div>
          <button
            type="button"
            className="ade-sponsored-hide"
            aria-label="Close"
            onClick={closeSponsoredWhyModal}
          >
            <X size={13} weight="bold" />
          </button>
        </div>

        <p className="ade-sponsored-why-lead">{copy.lead}</p>

        <div className="ade-sponsored-why-box">
          <div className="ade-sponsored-why-box-label">{copy.sectionLabel}</div>
          {copy.items.map((item) => (
            <div key={item.name} className="ade-sponsored-why-row">
              <span className="ade-sponsored-why-row-name">{item.name}</span>
              <span className="ade-sponsored-why-row-meta">{item.meta}</span>
            </div>
          ))}
        </div>

        <div className="ade-sponsored-why-turnoff">
          <div className="ade-sponsored-why-turnoff-title">Want to turn ads off? No problem.</div>
          <p className="ade-sponsored-why-turnoff-copy">{copy.turnOff}</p>
        </div>

        <div className="ade-sponsored-why-actions">
          <div className="ade-sponsored-why-btns">
            <Button size="sm" casing="sentence" variant="primary" onClick={closeSponsoredWhyModal}>
              Got it
            </Button>
            <Button size="sm" casing="sentence" variant="outline" onClick={openSettings}>
              Manage ads in Settings
            </Button>
          </div>
          <button
            type="button"
            className="ade-sponsored-link"
            onClick={() => openExternalUrl("https://daex.dev/privacy#sponsored")}
          >
            How ad privacy works
            <ArrowUpRight size={11} weight="bold" aria-hidden />
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
