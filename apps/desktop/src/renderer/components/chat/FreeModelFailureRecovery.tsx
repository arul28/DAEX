import type { ReactNode } from "react";
import { ADE_CLOUD_MACHINE_ID } from "../../../shared/adeCloud/binding";
import type { ChatErrorPresentation } from "../../../shared/chatErrorPresentation";
import { machineIdForBinding } from "../../../shared/machineIdentity";
import type { AgentChatEvent } from "../../../shared/types";
import { navigateToAppTarget } from "../../lib/openExternal";
import { isWebClientMode } from "../../lib/webClientMode";
import { ProviderLogo } from "../shared/ProviderLogos";
import { useChatRuntimeScope } from "./ChatRuntimeScope";
import { classifyFreeModelFailure } from "./freeModelFailure";
import { TurnFailureCard } from "./TurnFailureCard";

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
 * The card when a free model fails (especially on a person's first turn): what
 * happened in plain words, one click to another free model, and signing in to
 * a provider of their own in the strip under it.
 */
export function FreeModelFailureRecovery({
  onChangeModel,
  onRunRoutine,
  event,
  presentation,
  modelLabel,
  mark,
  daexDayUsed = false,
  repeatCount = 1,
  disabled,
  onTryAnotherFreeModel,
  onRetry,
}: {
  onChangeModel?: () => void;
  onRunRoutine?: (scheduleId: string) => Promise<string | null>;
  event: Extract<AgentChatEvent, { type: "error" }>;
  presentation: ChatErrorPresentation;
  modelLabel?: string | null;
  /** The model's own mark, or DAEX Free Models' when their day is used. */
  mark: ReactNode;
  /** The account's day of DAEX Free Models is used: `presentation` says so, with the time they reset. */
  daexDayUsed?: boolean;
  repeatCount?: number;
  disabled: boolean;
  onTryAnotherFreeModel?: () => void;
  onRetry?: () => Promise<string | null>;
}) {
  const routineId = typeof event.errorInfo === "object" ? event.errorInfo?.scheduledRoutineId : undefined;
  const scope = useChatRuntimeScope();
  const info = daexDayUsed
    ? { headline: presentation.title, summary: presentation.body }
    : classifyFreeModelFailure(event, modelLabel);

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
    <TurnFailureCard
      testId="free-model-failure-recovery"
      presentation={presentation}
      title={info.headline}
      body={info.summary}
      detailsIncludeTitle={!daexDayUsed}
      mark={mark}
      repeatCount={repeatCount}
      disabled={disabled}
      actions={onTryAnotherFreeModel ? [{
        label: "Try another free model",
        testId: "free-model-try-another",
        disabled,
        onClick: onTryAnotherFreeModel,
      }] : []}
      onRetry={onRetry}
      retryTestId="free-model-retry"
      // The free shortcut can pick a model that cannot run unattended.
      // A routine uses Run now, never a replay of the last chat message.
      {...(routineId ? {
        body: "To try sooner, change the model and choose Run now. Otherwise, the routine retries automatically.",
        actions: onChangeModel ? [{ label: "Change model", disabled, onClick: onChangeModel }] : [],
        retryLabel: "Run now",
        onRetry: onRunRoutine ? () => onRunRoutine(routineId) : undefined,
      } : {})}
      footer={(
        <>
          <span className="ade-tfc-foot-label">Or use your own</span>
          {SIGN_IN_PROVIDERS.map((provider) => (
            <button
              key={provider.id}
              type="button"
              className="kit-btn kit-btn-ghost"
              data-size="sm"
              data-testid={`free-model-signin-${provider.id}`}
              title={`Sign in with ${provider.label}`}
              aria-label={`Sign in with ${provider.label}`}
              onClick={() => openProviderSignIn(provider)}
            >
              <ProviderLogo family={provider.logoFamily} size={14} />
              {provider.label}
            </button>
          ))}
        </>
      )}
    />
  );
}
