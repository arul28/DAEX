import { useState } from "react";
import { ArrowsClockwise, CaretDown, CaretRight, Sparkle, WarningCircle } from "@phosphor-icons/react";
import { ADE_CLOUD_MACHINE_ID } from "../../../shared/adeCloud/binding";
import type { ChatErrorPresentation } from "../../../shared/chatErrorPresentation";
import { machineIdForBinding } from "../../../shared/machineIdentity";
import type { AgentChatEvent } from "../../../shared/types";
import { navigateToAppTarget } from "../../lib/openExternal";
import { isWebClientMode } from "../../lib/webClientMode";
import { ProviderLogo } from "../shared/ProviderLogos";
import { noticeTone } from "../ui/notice";
import { useChatRuntimeScope } from "./ChatRuntimeScope";
import {
  CHAT_QUIET_LINK_CLASS as LINK_CLASS,
  ChatCard,
  ChatDetailsText,
  formatChatErrorDetails,
  useChatTurnRetry,
} from "./chatCardPrimitives";
import { classifyFreeModelFailure } from "./freeModelFailure";

const SIGN_IN_PROVIDERS: ReadonlyArray<{
  id: "claude" | "codex" | "openrouter";
  label: string;
  logoFamily: string;
  desktopEntryId: string;
}> = [
  { id: "claude", label: "Claude", logoFamily: "claude", desktopEntryId: "agents.provider.claude" },
  { id: "codex", label: "Codex", logoFamily: "codex", desktopEntryId: "agents.provider.codex" },
  { id: "openrouter", label: "OpenRouter", logoFamily: "openrouter", desktopEntryId: "agents.provider.opencode" },
];

/**
 * Friendly inline recovery card rendered when a free model fails (especially
 * on a user's first turn): plain-English explanation, 1-click "Try another
 * free model", and direct sign-in shortcuts for Claude, Codex, and OpenRouter.
 */
export function FreeModelFailureRecovery({
  event,
  presentation,
  modelLabel,
  repeatCount = 1,
  disabled,
  onTryAnotherFreeModel,
  onRetry,
}: {
  event: Extract<AgentChatEvent, { type: "error" }>;
  presentation: ChatErrorPresentation;
  modelLabel?: string | null;
  repeatCount?: number;
  disabled: boolean;
  onTryAnotherFreeModel?: () => void;
  onRetry?: () => Promise<string | null>;
}) {
  const scope = useChatRuntimeScope();
  const { retryPending, retryError, retry } = useChatTurnRetry(onRetry);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [switchedModel, setSwitchedModel] = useState(false);

  const info = classifyFreeModelFailure(event, modelLabel);
  const tone = noticeTone("warning");
  const details = formatChatErrorDetails(presentation, { includeTitle: true });

  const openProviderSignIn = (provider: (typeof SIGN_IN_PROVIDERS)[number]) => {
    const binding = scope?.homeBinding ?? scope?.binding ?? null;
    const machineId = machineIdForBinding(binding);
    if (isWebClientMode()) {
      // Desktop provider pages (`agents.provider.*`) are `web: "hidden"`. On
      // Web, route Claude/Codex on a connected computer to `agents.accounts`,
      // and OpenRouter or DAEX Cloud chats to `integrations.ade-cloud-sign-ins`.
      const hasOwnMachine = Boolean(machineId && machineId !== ADE_CLOUD_MACHINE_ID);
      const entryId = provider.id !== "openrouter" && hasOwnMachine
        ? "agents.accounts"
        : "integrations.ade-cloud-sign-ins";
      navigateToAppTarget({
        kind: "settings",
        entryId,
        ...(entryId === "agents.accounts" ? { machineId } : {}),
      });
      return;
    }
    navigateToAppTarget({
      kind: "settings",
      entryId: provider.desktopEntryId,
      machineId,
    });
  };

  return (
    <ChatCard
      skin="bordered"
      tone="warn"
      data-testid="free-model-failure-recovery"
      className="my-1.5 border-amber-400/25 bg-amber-400/[0.045] px-3.5 py-3 font-sans text-[length:calc(var(--chat-font-size)*12/14)]"
    >
      <div className="flex items-start gap-2.5">
        <WarningCircle
          size={16}
          weight="fill"
          aria-hidden
          className="mt-0.5 shrink-0"
          style={{ color: tone.color }}
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="font-semibold text-fg">{info.headline}</span>
            {repeatCount > 1 ? (
              <span
                className="rounded-full bg-fg/10 px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-fg/70"
                title={`Failed the same way ${repeatCount} times`}
              >
                ×{repeatCount}
              </span>
            ) : null}
          </div>
          <p className="mt-1 text-[length:calc(var(--chat-font-size)*11.5/14)] leading-relaxed text-muted-fg">
            {info.summary}
          </p>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            {onTryAnotherFreeModel ? (
              <button
                type="button"
                className="kit-btn kit-btn-primary inline-flex items-center gap-1.5"
                data-size="sm"
                data-testid="free-model-try-another"
                disabled={disabled}
                onClick={() => {
                  onTryAnotherFreeModel();
                  setSwitchedModel(true);
                }}
              >
                <Sparkle size={13} weight="fill" aria-hidden />
                <span>Try another free model</span>
              </button>
            ) : null}

            {onRetry ? (
              <button
                type="button"
                className="kit-btn inline-flex items-center gap-1.5"
                data-size="sm"
                data-testid="free-model-retry"
                disabled={disabled || retryPending}
                onClick={() => { void retry(); }}
              >
                <ArrowsClockwise size={13} aria-hidden />
                <span>{retryPending ? "Retrying…" : "Retry"}</span>
              </button>
            ) : null}

            {details ? (
              <button
                type="button"
                className={`${LINK_CLASS} inline-flex items-center gap-0.5`}
                aria-expanded={detailsOpen}
                onClick={() => setDetailsOpen((open) => !open)}
              >
                {detailsOpen ? <CaretDown size={11} aria-hidden /> : <CaretRight size={11} aria-hidden />}
                <span>Details</span>
              </button>
            ) : null}
          </div>

          {switchedModel ? (
            <p
              role="status"
              className="mt-2 text-[length:calc(var(--chat-font-size)*11/14)] text-fg/75"
            >
              Switched to another free model in the composer{onRetry ? " — click Retry to resend." : "."}
            </p>
          ) : null}

          <div className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-fg/[0.08] pt-2.5">
            <span className="mr-1 text-[length:calc(var(--chat-font-size)*11/14)] text-muted-fg">
              Sign in with:
            </span>
            {SIGN_IN_PROVIDERS.map((provider) => (
              <button
                key={provider.id}
                type="button"
                className="kit-btn kit-btn-ghost inline-flex items-center gap-1.5"
                data-size="sm"
                data-testid={`free-model-signin-${provider.id}`}
                onClick={() => openProviderSignIn(provider)}
              >
                <ProviderLogo family={provider.logoFamily} size={13} />
                <span>{provider.label}</span>
              </button>
            ))}
          </div>

          {retryError ? (
            <p
              role="alert"
              className="mt-2 text-[length:calc(var(--chat-font-size)*11/14)]"
              style={{ color: noticeTone("error").text }}
            >
              {retryError}
            </p>
          ) : null}

          {detailsOpen && details ? <ChatDetailsText text={details} className="mt-2" /> : null}
        </div>
      </div>
    </ChatCard>
  );
}
