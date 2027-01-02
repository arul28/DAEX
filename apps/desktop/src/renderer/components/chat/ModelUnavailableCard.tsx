import { useState } from "react";
import { ArrowsClockwise, CaretDown, CaretUp, Swap } from "@phosphor-icons/react";
import type { ChatErrorPresentation } from "../../../shared/chatErrorPresentation";
import { ChatDetailsText, useChatTurnRetry } from "./chatCardPrimitives";
import { providerBrand } from "../settings/providers/providerBrand";
import { ProviderCardFrame } from "./providerCardFrame";
import "./providerSignInCard.css";

export function ModelUnavailableCard({
  provider, providerLabel, presentation, disabled, onChoose, onRetry, repeatCount,
}: {
  provider: string;
  providerLabel: string;
  presentation: ChatErrorPresentation;
  disabled: boolean;
  onChoose: () => void;
  onRetry?: () => Promise<string | null>;
  repeatCount: number;
}) {
  const [expanded, setExpanded] = useState(false);
  const { retryPending, retryError, retry } = useChatTurnRetry(onRetry);
  const Caret = expanded ? CaretUp : CaretDown;
  const busy = disabled || retryPending;
  return (
    <div className="ade-model-recovery w-full max-w-[520px]">
      <ProviderCardFrame
        brandId={provider}
        provider={provider}
        heading={providerLabel}
        testId="model-unavailable-card"
        tools={presentation.technicalDetail && (
          <button type="button" className="ade-psc-ghost" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            Details <Caret size={12} aria-hidden />
          </button>
        )}
      >
        <div className="py-1" role="status">
          <div className="text-[1.12em] font-semibold">
            {presentation.title}{repeatCount > 1 && <span className="ml-2 opacity-65">×{repeatCount}</span>}
          </div>
          <p className="mt-1 leading-normal opacity-80">{presentation.body} {presentation.nextAction}</p>
        </div>
        {expanded && presentation.technicalDetail && <ChatDetailsText text={presentation.technicalDetail} />}
        {retryError && <div role="alert" className="mt-1 text-[12px] text-[color:var(--kit-crit,var(--color-danger))]">{retryError}</div>}
        <div className="ade-psc-footer">
          {onRetry && (
            <button type="button" className="ade-psc-ghost" data-edge="start" disabled={busy} onClick={() => void retry()}>
              <ArrowsClockwise size={14} aria-hidden />{retryPending ? "Retrying…" : "Retry"}
            </button>
          )}
          <button type="button" className="ade-icc-primary ade-icc-primary-brand ade-psc-primary" data-neutral={providerBrand(provider).neutral ? "true" : undefined} disabled={busy} onClick={onChoose}>
            <Swap size={15} weight="bold" aria-hidden /> Choose model
          </button>
        </div>
      </ProviderCardFrame>
    </div>
  );
}
