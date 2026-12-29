import { useState } from "react";
import type { OpenProjectBinding } from "../../../../../shared/types";
import { DEFAULT_API_CREDENTIAL_ID, nativeKeyProvider } from "../../../../../shared/types/apiCredentials";
import { isWebClientMode } from "../../../../lib/webClientMode";
import { AddApiKeySheet, type ApiKeyDraft } from "./AddApiKeySheet";
import { ONLY_CLOUD, ProviderApiKeySheet } from "./ProviderApiKeySheet";
import { allProviderKeySpecs, resolveKeyEnvVar } from "./providerKeySpecs";
import { CLOUD_COMPUTER_PLACE, keyStartsChats, savedKeyIsHere, WHOLE_CLOUD_PLACE, type KeyPlace } from "./useAccountProviderKeys";
import { isCloudPin } from "../../../../state/cloudSavedChats";
import { isCloudPinSleeping } from "../signInTransport";

/**
 * Switch sheets in place. Saving a key never confirms a subscription.
 * `onSaved(here, automatic)`: whether the sign-in's computer has the key, and
 * whether chats there start on it without a person picking it.
 */
export function useSignInApiKey(provider: string, label: string, pin: OpenProjectBinding | null, onSaved: (here: boolean, automatic: boolean) => void, forCloud = false) {
  const [editing, setEditing] = useState<"computer" | "cloud" | null>(null);
  const spec = allProviderKeySpecs().find(row => row.provider === provider);
  const native = nativeKeyProvider(provider);
  const actions = spec ? [{
    label: native ? "Add API key" : "Use API key instead", variant: "link" as const,
    // A sleeping cloud computer is never asked: the key is for DAEX Cloud then.
    onClick: () => setEditing(forCloud || isCloudPinSleeping(pin) ? "cloud" : "computer"),
  }] : [];

  const save = async (draft: ApiKeyDraft) => {
    if (!spec) return;
    const name = spec.providerId ? draft.providerId : spec.credentialProvider;
    const envVar = resolveKeyEnvVar(spec, draft.baseUrl);
    const args = {
      // Always the default slot. A second key would sit unused beside the first.
      provider: name, credentialId: DEFAULT_API_CREDENTIAL_ID, key: draft.key, label: draft.label,
      ...(envVar ? { envVar } : {}),
      ...(draft.baseUrl ? { baseUrl: draft.baseUrl } : {}),
      ...(draft.protocol ? { protocol: draft.protocol } : {}),
      ...(draft.models.length ? { models: draft.models } : {}),
    };
    if (isWebClientMode()) {
      if (!window.ade.ai.addProviderApiKey) throw new Error("Update the connected computer to add a key.");
      await window.ade.ai.addProviderApiKey(args, pin);
    } else if (spec.legacyDefaultSlot) {
      await window.ade.ai.storeApiKey(name, draft.key, pin);
    } else {
      await window.ade.apiCredentials.store(args, pin);
    }
    onSaved(true, true);
  };
  const close = () => setEditing(null);
  const place: KeyPlace = editing === "cloud" ? WHOLE_CLOUD_PLACE : isCloudPin(pin) ? CLOUD_COMPUTER_PLACE : { kind: "computer", whereKey: null };
  const sheet = !editing || !spec ? null : native ? (
    <ProviderApiKeySheet
      provider={native} open pin={editing === "cloud" ? null : pin} defaultWhere={editing === "cloud" ? ONLY_CLOUD : undefined}
      onSaved={(saved) => onSaved(savedKeyIsHere(place, saved), keyStartsChats(place, saved))}
      onDeleted={() => onSaved(false, false)}
      onClose={close}
    />
  ) : (
    <AddApiKeySheet spec={spec} providerLabel={label} modelListPin={pin} onSave={save} onClose={close} />
  );
  return { actions, sheet };
}
