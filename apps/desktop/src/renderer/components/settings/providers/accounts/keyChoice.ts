/**
 * Whether new chats on a computer start on its API key, by the same order the
 * computer itself uses (`newChatKey` in the chat service): Smart balance first,
 * then the key a person chose, then a key that is the only way to sign in.
 */
import { isBaseProviderInstance, type ProviderInstance, type ProviderInstanceProvider, type ProviderInstanceSettings } from "../../../../../shared/types/providerInstances";
import { providerKeyEligible } from "../../../../../shared/types/apiCredentials";
import type { ProviderKeyState } from "../keys/useAccountProviderKeys";

export const SMART_BALANCE_BLOCKS_KEY = "Turn off Smart balance to use this API key for new chats.";

export type KeyChoice = {
  smartBalance: boolean;
  /** The computer has a key that new chats can use, picked or not. A key the provider refused is not one. */
  usable: boolean;
  /** New chats start on the key. */
  inUse: boolean;
  /** The key was chosen and this computer no longer has it: new chats stop until something else is chosen. */
  missing: boolean;
  /** The key was chosen and the provider refused it: new chats stop until it passes a test or something else is chosen. */
  rejected: boolean;
  /** New chats start nowhere: `missing` or `rejected`. No account is the one they use. */
  stopped: boolean;
};

export function keyChoice(
  provider: ProviderInstanceProvider,
  instances: readonly ProviderInstance[],
  settings: ProviderInstanceSettings,
  keys: Pick<ProviderKeyState, "saved" | "environment" | "loading" | "error" | "place">,
): KeyChoice {
  const smartBalance = provider !== "codex" && settings.smartBalance;
  const held = keys.saved?.here === true && !keys.saved.endpoint ? keys.saved : null;
  const usable = held !== null && providerKeyEligible(held, true);
  const chosen = keys.place.kind !== "cloud-computer" && !smartBalance && settings.preferApiKey === true;
  const base = instances.find((instance) => instance.isDefault);
  // A key login in Codex's own config is a saved login, so it goes first; one from the environment does not.
  const savedKeyLogin = base?.apiKeyLogin === true && keys.environment.length === 0;
  // On a cloud computer only the key's own Cloud setting starts new chats on it, also beside a subscription.
  const automatic = keys.place.kind === "cloud-computer" ? held !== null && held.where !== null && held.useForCloudChats : !smartBalance && !chosen && held !== null && providerKeyEligible(held)
    && !instances.some((instance) => instance.signedIn || instance.environmentLogin || instance.loginBroken)
    && (!base || isBaseProviderInstance(base)) && !savedKeyLogin;
  const missing = chosen && !held && !keys.loading && !keys.error;
  const rejected = chosen && held !== null && !usable;
  return { smartBalance, usable, inUse: usable && (chosen || automatic), missing, rejected, stopped: missing || rejected };
}

/** The logins on this computer that are not one of the registry's accounts: a key or a token set outside DAEX. */
export function outsideLogins(instances: readonly ProviderInstance[]): ProviderInstance[] {
  return instances.filter((instance) => instance.apiKeyLogin || instance.environmentLogin);
}
