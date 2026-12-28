import { useEffect, useState } from "react";
import { ArrowRight, ArrowUpRight, ChatCircleText, Cloud, DeviceMobile, Megaphone, Question } from "@phosphor-icons/react";
import type { CloudSponsoredSidebarContext } from "../../../../shared/adeCloud";
import { cloudRoutedCardLabel } from "../../../../shared/cloudAdPriceWords";
import { BRAND } from "../../../../shared/brand";
import { laneDisplayName } from "../../../../shared/laneDisplayName";
import { navigateToAppTarget, openExternalUrl } from "../../../lib/openExternal";
import { useCloudAccount } from "../../../state/cloudAccountStore";
import { Dialog } from "../../ui/dialog";
import { getActiveSponsoredChatContext } from "./sponsoredPrefetch";

/**
 * Consumer-facing "Why am I seeing this?" dialog & tiny `?` button shown on
 * every sponsored card. Uses DAEX's shared `<Dialog>` primitive (`docs/design/notices.md`)
 * so stacking, focus trapping, Escape handling, web zoom, and session replay stay uniform.
 */

export type SponsoredWhyContext =
  | { kind: "cloud"; chatId?: string | null; chatTitle?: string | null; laneId?: string | null; laneName?: string | null }
  | { kind: "runner"; chatId?: string | null; chatTitle?: string | null; laneId?: string | null; laneName?: string | null }
  | { kind: "phone"; chatId?: string | null; chatTitle?: string | null; laneId?: string | null; laneName?: string | null }
  | { kind: "timed"; chatId?: string | null; chatTitle?: string | null; laneId?: string | null; laneName?: string | null }
  | { kind: "routed"; chatId?: string | null; laneId?: string | null; laneName?: string | null; proved?: boolean }
  | { kind: "sidebar"; sidebar: CloudSponsoredSidebarContext; proved?: boolean }
  | { kind: "free_models"; chatId?: string | null; chatTitle?: string | null; laneId?: string | null; laneName?: string | null };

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

type SourceIconKind = "chat" | "cloud" | "phone";

type ModalCopy = {
  title: string;
  lead: string;
  sourceName: string;
  sourceStatus: string;
  sourceIcon: SourceIconKind;
  live?: boolean;
  controlsNote: string;
};

function modalCopyFor(context: SponsoredWhyContext, discountPct: number, timedMinutes: number): ModalCopy {
  const rateLabel = discountPct > 0 ? `${discountPct}% off` : "Ad-supported";
  const cloudControls = `Turn off anytime in Settings → ${BRAND.CLOUD_NAME}. Local chats using your own providers are always ad-free.`;

  switch (context.kind) {
    case "sidebar": {
      const s = context.sidebar;
      const lane = s.laneName ? laneDisplayName({ name: s.laneName }) : null;
      const count = s.count ?? 1;
      if (s.kind === "computer") {
        const extra = count > 1 ? ` (+${count - 1} more)` : "";
        const label = s.runnerChatId
          ? `${lane ?? `Borrowed ${BRAND.CLOUD_NAME} computer`}${extra}`
          : `${lane ?? `${BRAND.CLOUD_NAME} computer`}${extra}`;
        return {
          title: s.runnerChatId ? "Borrowed cloud computer" : "Background cloud lane",
          lead: "One quiet sidebar card keeps your running background cloud work on ad-supported pricing.",
          sourceName: label,
          sourceStatus: context.proved ? `Running · ${rateLabel}` : "Running",
          sourceIcon: "cloud",
          live: true,
          controlsNote: cloudControls,
        };
      }
      return {
        title: `${BRAND.CLOUD_NAME} iPhone`,
        lead: `One quiet sidebar card keeps your running ${BRAND.CLOUD_NAME} iPhone on ad-supported pricing.`,
        sourceName: `${BRAND.CLOUD_NAME} iPhone`,
        sourceStatus: context.proved ? `Live · ${rateLabel}` : "Live",
        sourceIcon: "phone",
        live: true,
        controlsNote: cloudControls,
      };
    }
    case "routed": {
      const lane = context.laneName ? laneDisplayName({ name: context.laneName }) : null;
      return {
        title: "Background cloud lane",
        lead: context.proved ? `${cloudRoutedCardLabel(lane)}.` : `This ad is for ${lane ?? "a lane started here"} on ${BRAND.CLOUD_NAME}.`,
        sourceName: lane ?? `${BRAND.CLOUD_NAME} lane`,
        sourceStatus: context.proved ? `Running · ${rateLabel}` : "Running",
        sourceIcon: "cloud",
        live: true,
        controlsNote: cloudControls,
      };
    }
    case "runner":
      return {
        title: "Borrowed cloud computer",
        lead: `Ads lower the credit rate on the borrowed ${BRAND.CLOUD_NAME} computer used by this chat.`,
        sourceName: context.chatTitle?.trim() || "This chat",
        sourceStatus: rateLabel,
        sourceIcon: "cloud",
        live: true,
        controlsNote: cloudControls,
      };
    case "phone":
      return {
        title: `${BRAND.CLOUD_NAME} iPhone`,
        lead: `Ads lower the credit rate on this ${BRAND.CLOUD_NAME} iPhone session.`,
        sourceName: context.chatTitle?.trim() || `${BRAND.CLOUD_NAME} iPhone`,
        sourceStatus: rateLabel,
        sourceIcon: "phone",
        live: true,
        controlsNote: cloudControls,
      };
    case "timed":
      return {
        title: "Long cloud run",
        lead: `Occasional cards during runs over ${timedMinutes} minutes keep this ${BRAND.CLOUD_NAME} session on ad-supported pricing.`,
        sourceName: context.chatTitle?.trim() || "This chat",
        sourceStatus: `Running · ${rateLabel}`,
        sourceIcon: "cloud",
        live: true,
        controlsNote: cloudControls,
      };
    case "free_models":
      return {
        title: `${BRAND.NAME} Free Models`,
        lead: `Ads pay for ${BRAND.NAME} Free Models so you can run them without an API key.`,
        sourceName: context.chatTitle?.trim() || `${BRAND.NAME} Free Models`,
        sourceStatus: "No credits used",
        sourceIcon: "chat",
        controlsNote: `Switch to your own provider anytime, or turn off ${BRAND.NAME} Free Models in Settings → ${BRAND.CLOUD_NAME}.`,
      };
    case "cloud":
    default:
      return {
        title: `${BRAND.CLOUD_NAME} computer`,
        lead: `Ads lower the credit rate on this ${BRAND.CLOUD_NAME} computer.`,
        sourceName: context.chatTitle?.trim() || "This chat",
        sourceStatus: rateLabel,
        sourceIcon: "cloud",
        controlsNote: cloudControls,
      };
  }
}

function SourceGlyph({ kind }: { kind: SourceIconKind }) {
  if (kind === "phone") return <DeviceMobile size={15} weight="duotone" aria-hidden />;
  if (kind === "cloud") return <Cloud size={15} weight="duotone" aria-hidden />;
  return <ChatCircleText size={15} weight="duotone" aria-hidden />;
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

  const discountPct = account?.pricing?.ads.discountPct ?? 0;
  const timedMinutes = Math.max(1, Math.round(account?.sponsoredCards?.timed?.everyMinutes ?? 15));
  const copy = modalCopyFor(context, discountPct, timedMinutes);

  const rawChatId = context.kind === "sidebar"
    ? (context.sidebar.runnerChatId ?? context.sidebar.chatId ?? null)
    : (context.chatId ?? null);
  const targetChatId = rawChatId && rawChatId !== "sidebar" && !rawChatId.startsWith("sidebar:") ? rawChatId : null;
  const targetLaneId = context.kind === "sidebar" ? null : (context.laneId ?? null);
  const currentChatId = getActiveSponsoredChatContext().chatId;
  const isCurrentChat = Boolean(targetChatId && currentChatId && targetChatId === currentChatId)
    || (!targetChatId && !targetLaneId && context.kind !== "sidebar" && context.kind !== "routed");
  const canNavigate = Boolean((targetChatId && !isCurrentChat) || (!targetChatId && targetLaneId));

  const openSource = () => {
    if (!canNavigate) return;
    closeSponsoredWhyModal();
    if (targetChatId) {
      navigateToAppTarget({ kind: "chat", sessionId: targetChatId, ...(targetLaneId ? { laneId: targetLaneId } : {}) });
    } else if (targetLaneId) {
      navigateToAppTarget({ kind: "work", laneId: targetLaneId });
    }
  };

  const openSettings = () => {
    closeSponsoredWhyModal();
    navigateToAppTarget({ kind: "settings", tab: "ade-cloud" });
  };

  const sourceInner = (
    <>
      <span className="ade-sponsored-why-source-icon" aria-hidden>
        <SourceGlyph kind={copy.sourceIcon} />
        {copy.live ? <i className="ade-sponsored-why-live-dot" /> : null}
      </span>
      <span className="ade-sponsored-why-source-main">
        <span className="ade-sponsored-why-source-name">{copy.sourceName}</span>
        <span className="ade-sponsored-why-source-meta">
          <span className="ade-sponsored-why-pill">{copy.sourceStatus}</span>
          {isCurrentChat ? <span className="ade-sponsored-why-pill ade-sponsored-why-pill--current">Current session</span> : null}
        </span>
      </span>
      {canNavigate ? (
        <span className="ade-sponsored-why-source-action">
          <span>{targetChatId ? "Open session" : "Open lane"}</span>
          <ArrowRight size={12} weight="bold" aria-hidden />
        </span>
      ) : null}
    </>
  );

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) closeSponsoredWhyModal();
      }}
      title={copy.title}
      titleContent={<div className="ade-sponsored-why-title">{copy.title}</div>}
      icon={<Megaphone size={16} weight="duotone" />}
      tone="accent"
      width={440}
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
        { label: "Done", variant: "solid", autoFocus: true, onClick: closeSponsoredWhyModal },
        { label: "Manage ads", variant: "secondary", onClick: openSettings },
      ]}
    >
      <div className="ade-sponsored-why-body">
        <p className="ade-sponsored-why-lead">{copy.lead}</p>
        <div className="ade-sponsored-why-source-wrap">
          <div className="ade-sponsored-why-box-label">From</div>
          {canNavigate ? (
            <button
              type="button"
              className="ade-sponsored-why-source ade-sponsored-why-source--link"
              data-testid="sponsored-why-source-link"
              onClick={openSource}
            >
              {sourceInner}
            </button>
          ) : (
            <div className="ade-sponsored-why-source" data-testid="sponsored-why-source">
              {sourceInner}
            </div>
          )}
        </div>
        <p className="ade-sponsored-why-controls">{copy.controlsNote}</p>
      </div>
    </Dialog>
  );
}
