import { useState } from "react";
import type { OpenProjectBinding } from "../../../../../shared/types";
import { DEFAULT_API_CREDENTIAL_ID, nativeKeyProvider } from "../../../../../shared/types/apiCredentials";
import { isWebClientMode } from "../../../../lib/webClientMode";
import { AddApiKeySheet, type ApiKeyDraft } from "./AddApiKeySheet";
import { ONLY_CLOUD, ProviderApiKeySheet, useSameTarget } from "./ProviderApiKeySheet";
import { allProviderKeySpecs, resolveKeyEnvVar } from "./providerKeySpecs";
import { CLOUD_COMPUTER_PLACE, keyStartsChats, savedKeyIsHere, WHOLE_CLOUD_PLACE, type KeyPlace } from "./useAccountProviderKeys";
import { isCloudPin } from "../../../../state/cloudSavedChats";
import { isCloudPinSleeping } from "../signInTransport";

/**
 * Switch sheets in place. Saving a key never confirms a subscription.
 * `onKeySaved(here, automatic)`: whether the sign-in's computer has the key, and
 * whether chats there start on it without a person picking it.
 */
export function useSignInApiKey(provider: string, label: string, pin: OpenProjectBinding | null, onKeySaved: (here: boolean, automatic: boolean) => void, forCloud = false) {
  const [editing, setEditing] = useState<{ place: "computer" | "cloud"; sameTarget: () => boolean } | null>(null);
  // What follows a save can start a sign-in: never on a computer or for an account that came after it.
  const sameTarget = useSameTarget(`${provider}:${pin?.key ?? ""}`);
  const onSaved = (here: boolean, automatic: boolean) => { if (sameTarget()) onKeySaved(here, automatic); };
  const spec = allProviderKeySpecs().find(row => row.provider === provider);
  const native = nativeKeyProvider(provider);
  const actions = spec ? [{
    label: native ? "Add API key" : "Use API key instead", variant: "link" as const,
    // A sleeping cloud computer is never asked: the key is for DAEX Cloud then.
    onClick: () => setEditing({ place: forCloud || isCloudPinSleeping(pin) ? "cloud" : "computer", sameTarget }),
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
  const inCloud = editing?.place === "cloud";
  const place: KeyPlace = inCloud ? WHOLE_CLOUD_PLACE : isCloudPin(pin) ? CLOUD_COMPUTER_PLACE : { kind: "computer", whereKey: null };
  const sheet = !editing || !spec ? null : native ? (
    <ProviderApiKeySheet
      provider={native} open pin={inCloud ? null : pin} defaultWhere={inCloud ? ONLY_CLOUD : undefined}
      onSaved={(saved) => onSaved(savedKeyIsHere(place, saved), keyStartsChats(place, saved))}
      onDeleted={() => onSaved(false, false)}
      onClose={close}
    />
  ) : !editing.sameTarget() ? null : ( // What was typed never goes to another computer or account.
    <AddApiKeySheet spec={spec} providerLabel={label} modelListPin={pin} onSave={save} onClose={close} />
  );
  return { actions, sheet };
}
