import { useEffect, useState } from "react";
import { ArrowUpRight, Megaphone, Question } from "@phosphor-icons/react";
import type { CloudSponsoredSidebarContext } from "../../../../shared/adeCloud";
import { BRAND } from "../../../../shared/brand";
import { laneDisplayName } from "../../../../shared/laneDisplayName";
import { navigateToAppTarget, openExternalUrl } from "../../../lib/openExternal";
import { useCloudAccount } from "../../../state/cloudAccountStore";
import { Dialog } from "../../ui/dialog";

/**
 * Consumer-facing "Why am I seeing this?" dialog & tiny `?` button shown on
 * every sponsored card. Uses DAEX's shared `<Dialog>` primitive (`docs/design/notices.md`)
 * so stacking, focus trapping, Escape handling, web zoom, and session replay stay uniform.
 */

export type SponsoredWhyContext =
  | { kind: "cloud"; chatTitle?: string | null }
  | { kind: "runner"; chatTitle?: string | null }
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
  item: { name: string; meta: string };
  /** One more fact about the item, under it. */
  note?: string;
  turnOff: string;
};

function modalCopyFor(context: SponsoredWhyContext, paidPlan: boolean, discountPct: number, timedMinutes: number): ModalCopy {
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
        const label = s.runnerChatId
          ? `${lane ?? `Borrowed ${BRAND.CLOUD_NAME} computer`}${extra}`
          : `${lane ?? `${BRAND.CLOUD_NAME} computer`}${extra}`;
        return {
          kicker: "Bottom-left sidebar card",
          title: `Your background ${BRAND.CLOUD_NAME} work is on ad-supported pricing`,
          lead: `You have ads turned on so ${BRAND.CLOUD_NAME} stays super affordable. Even while you work elsewhere, you have cloud compute running in the background — showing one quiet card here keeps it at ${discount} without interrupting your open chat.`,
          sectionLabel: s.runnerChatId ? "Borrowed cloud computer" : "Background cloud work",
          item: { name: label, meta: context.proved ? `Running · ${discount} active` : "Running · ad-supported pricing" },
          turnOff: localAndPlan,
        };
      }
      return {
        kicker: "Bottom-left sidebar card",
        title: `Your ${BRAND.CLOUD_NAME} iPhone is running on ad-supported pricing`,
        lead: `You have ads turned on to lower ${BRAND.CLOUD_NAME} iPhone costs. While your hosted iPhone runs in the background, showing one quiet card here keeps its ${discount} active.`,
        sectionLabel: "Active Cloud iPhone",
        item: { name: `${BRAND.CLOUD_NAME} iPhone`, meta: context.proved ? `Live · ${discount} active` : "Live · ad-supported pricing" },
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
        item: { name: lane ?? `${BRAND.CLOUD_NAME} lane`, meta: context.proved ? `${discount} active` : "Ad-supported pricing" },
        turnOff: localAndPlan,
      };
    }
    case "runner":
      return {
        kicker: `Borrowed ${BRAND.CLOUD_NAME} computer`,
        title: `This chat is running tools on ${BRAND.CLOUD_NAME} at ad-supported pricing`,
        lead: `Your chat stays local while its apps, screens, or builds run on a borrowed ${BRAND.CLOUD_NAME} computer. Because you have ads turned on, showing a card here keeps that cloud computer at ${discount} while you work in this chat.`,
        sectionLabel: "Borrowed cloud computer",
        item: { name: context.chatTitle?.trim() || "This chat", meta: `Borrowed computer · ${discount}` },
        turnOff: localAndPlan,
      };
    case "phone":
      return {
        kicker: `${BRAND.CLOUD_NAME} iPhone`,
        title: `This chat used the ${BRAND.CLOUD_NAME} iPhone on ad-supported pricing`,
        lead: `Running a hosted Mac and iOS Simulator in the cloud isn't cheap. Having ads on gives you ${discount} on your Cloud iPhone time, and showing a card here pays for that discount.`,
        sectionLabel: "Cloud iPhone session",
        item: { name: context.chatTitle?.trim() || "This chat", meta: `${BRAND.CLOUD_NAME} iPhone · ${discount}` },
        turnOff: localAndPlan,
      };
    case "timed":
      return {
        kicker: `Long cloud run (${timedMinutes}+ minutes)`,
        title: `Keeping a long ${BRAND.CLOUD_NAME} turn discounted`,
        lead: `This chat has been running on ad-supported ${BRAND.CLOUD_NAME} compute for over ${timedMinutes} minutes. Showing a card occasionally during long runs helps cover server costs so we can keep ${BRAND.CLOUD_NAME} as cheap as possible.`,
        sectionLabel: "Currently running",
        item: { name: context.chatTitle?.trim() || "This chat", meta: `${BRAND.CLOUD_NAME} · ${discount}` },
        turnOff: localAndPlan,
      };
    case "free_models":
      return {
        kicker: `${BRAND.NAME} Free Models`,
        title: `Ads pay for ${BRAND.NAME} Free Models so you don't have to`,
        lead: `This chat uses ${BRAND.NAME} Free Models — hosted AI models we provide with no API key or paid subscription required. Showing a sponsored card here helps pay for the model so we can keep offering them free.`,
        sectionLabel: "Model in this chat",
        item: { name: `${BRAND.NAME} Free Models`, meta: "Supported by ads · no credits used" },
        note: "If no ad can be served on your connection, some of these models pause until one can.",
        turnOff: `Switch this chat to your own provider, or turn ${BRAND.NAME} Free Models off in Settings → ${BRAND.CLOUD_NAME}. They have their own switch: the Ads switch there is for ${BRAND.CLOUD_NAME} prices and doesn't change these chats.`,
      };
    case "cloud":
    default:
      return {
        kicker: `${BRAND.CLOUD_NAME} chat`,
        title: `Sponsored cards keep ${BRAND.CLOUD_NAME} affordable`,
        lead: `This chat runs on a ${BRAND.CLOUD_NAME} computer with ads turned on. Ads help pay for the cloud server behind this chat — keeping Small computers free on the Free plan and giving ${discount} on larger computers.`,
        sectionLabel: "This chat",
        item: { name: context.chatTitle?.trim() || "This chat", meta: `${BRAND.CLOUD_NAME} computer · ad-supported pricing` },
        turnOff: localAndPlan,
      };
  }
}

/** App-level dialog host mounted once beside `DialogHost`. */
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

  if (!context) return null;

  const paidPlan = account?.plan === "paid" && account?.rules !== "free";
  const discountPct = account?.pricing?.ads.discountPct ?? 0;
  const timedMinutes = Math.max(1, Math.round(account?.sponsoredCards?.timed?.everyMinutes ?? 15));
  const copy = modalCopyFor(context, paidPlan, discountPct, timedMinutes);

  const openSettings = () => {
    closeSponsoredWhyModal();
    navigateToAppTarget({ kind: "settings", tab: "ade-cloud" });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) closeSponsoredWhyModal();
      }}
      title={copy.title}
      titleContent={
        <div>
          <div className="ade-sponsored-why-kicker">{copy.kicker}</div>
          <div className="ade-sponsored-why-title">{copy.title}</div>
        </div>
      }
      icon={<Megaphone size={16} weight="duotone" />}
      tone="accent"
      width={460}
      testId="sponsored-why-modal"
      footerStart={
        <button
          type="button"
          className="ade-sponsored-link"
          onClick={() => openExternalUrl("https://daex.dev/privacy#sponsored")}
        >
          How ad privacy works
          <ArrowUpRight size={11} weight="bold" aria-hidden />
        </button>
      }
      actions={[
        { label: "Got it", variant: "solid", autoFocus: true, onClick: closeSponsoredWhyModal },
        { label: "Manage ads in Settings", variant: "secondary", onClick: openSettings },
      ]}
    >
      <div className="ade-sponsored-why-body">
        <p className="ade-sponsored-why-lead">{copy.lead}</p>
        <div className="ade-sponsored-why-box">
          <div className="ade-sponsored-why-box-label">{copy.sectionLabel}</div>
          <div className="ade-sponsored-why-row">
            <span className="ade-sponsored-why-row-name">{copy.item.name}</span>
            <span className="ade-sponsored-why-row-meta">{copy.item.meta}</span>
          </div>
          {copy.note ? <p className="ade-sponsored-why-note">{copy.note}</p> : null}
        </div>
        <div className="ade-sponsored-why-turnoff">
          <div className="ade-sponsored-why-turnoff-title">Want to turn ads off? No problem.</div>
          <p className="ade-sponsored-why-turnoff-copy">{copy.turnOff}</p>
        </div>
      </div>
    </Dialog>
  );
}
