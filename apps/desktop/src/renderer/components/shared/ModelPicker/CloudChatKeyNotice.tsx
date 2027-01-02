import { useProviderPlan } from "../../../lib/providerPlanSwitch";
import type { CloudKeyStatus } from "../../../lib/readCloudKeys";
import { useCallback, useEffect, useState } from "react";
import { BRAND } from "../../../../shared/brand";
import { useAccountScope } from "../../../state/accountScopedStorage";
import { Banner } from "../../ui/notice/Banner";
import { ProviderLogo } from "../ProviderLogos";
import type { UnattendedProvider } from "../UnattendedSignIn";

const COPY: Record<UnattendedProvider, { agent: string; plan: string; key: string }> = {
  claude: { agent: "Claude", plan: "Claude", key: "Anthropic API key" },
  codex: { agent: "Codex", plan: "ChatGPT", key: "OpenAI API key" },
};

export type CloudChatKeyState = {
  provider: UnattendedProvider;
  /** A new chat already starts on this key; there is nothing to choose. */
  isDefault: boolean;
  /** The saved key can be chosen for a pick. */
  status: CloudKeyStatus;
  canUse: boolean;
  /** The person chose the key for the next model they pick here. */
  chosen: boolean;
};

const NONE: readonly UnattendedProvider[] = [];

/**
 * The providers whose saved key goes with the next pick. The choice belongs to
 * one open picker: it ends when `scope` (the computer or a key) or the account
 * changes, and closing the picker unmounts it.
 */
export function useCloudKeyChoice(scope: string) {
  const account = useAccountScope();
  const owner = JSON.stringify([account, scope]);
  const [choice, setChoice] = useState<{ owner: string; providers: readonly UnattendedProvider[] } | null>(null);
  const chosen = choice?.owner === owner ? choice.providers : NONE;
  const choosing = chosen.length > 0;
  // Dropped, not only hidden: going back to the first computer must ask again.
  useEffect(() => () => setChoice(null), [owner]);
  useEffect(() => {
    if (!choosing) return undefined;
    // A key replaced by another one keeps the same status, so listen for the change itself.
    return window.ade?.cloud?.onCloudSignInChanged?.(() => setChoice(null));
  }, [choosing]);
  const setChosen = useCallback((provider: UnattendedProvider, on: boolean) => {
    setChoice((current) => {
      const others = (current?.owner === owner ? current.providers : NONE).filter((entry) => entry !== provider);
      return { owner, providers: on ? [...others, provider] : others };
    });
  }, [owner]);
  return { chosen, setChosen };
}

function noticeText({ provider, isDefault, status, canUse, chosen }: CloudChatKeyState, claudePlanInChat: boolean): string {
  const { agent, plan, key } = COPY[provider];
  if (claudePlanInChat && provider === "claude" && !chosen && !isDefault) return `Use your Claude subscription on ${BRAND.CLOUD_NAME}. API usage is billed separately.`;
  if (status === "rejected") return `Check or replace the ${key} before using it in Chat. Your ${plan} plan works in the CLI.`;
  if (status === "loading") return `Checking for a saved ${key}…`;
  if (status === "unknown") return `Couldn’t check the ${key}. Your ${plan} plan works in the CLI.`;
  if (status === "elsewhere") return `This ${key} isn’t available on ${BRAND.CLOUD_NAME}. Your ${plan} plan works in the CLI.`;
  if (isDefault) return `${agent} runs on your ${key}, billed separately.`;
  if (chosen) return `The next ${agent} model you pick uses your ${key}, billed separately.`;
  const planLine = `On ${BRAND.CLOUD_NAME}, ${plan} plans work in the CLI.`;
  return canUse
    ? `${planLine} Chat can use your API key, billed separately.`
    : `${planLine} Chat needs an API key. Pick a model to add one.`;
}

/** Above a Cloud chat picker's models: one line for each provider in the list. */
export function CloudChatKeyNotice({ states, onChoose }: {
  states: readonly CloudChatKeyState[];
  onChoose: (provider: UnattendedProvider, on: boolean) => void;
}) {
  const { enabled: claudePlanInChat } = useProviderPlan("claude");
  if (states.length === 0) return null;
  return (
    <div data-cloud-key-notice="true" className="mx-2.5 mb-2 grid shrink-0 gap-1">
      {states.map((state) => {
        const { provider, chosen } = state;
        return (
          <Banner
            key={provider}
            layout="inline"
            model={{
              id: `cloud-chat-key-${provider}`,
              tone: chosen || state.isDefault ? "accent" : "neutral",
              icon: <ProviderLogo family={provider === "claude" ? "anthropic" : "openai"} size={14} />,
              title: noticeText(state, claudePlanInChat),
              actions: state.canUse && !state.isDefault ? [{
                label: chosen ? "Cancel" : "Use key",
                ariaLabel: chosen ? `Don’t use ${COPY[provider].key}` : `Use ${COPY[provider].key}`,
                variant: chosen ? "secondary" : "primary",
                onClick: () => onChoose(provider, !chosen),
              }] : undefined,
            }}
          />
        );
      })}
    </div>
  );
}
