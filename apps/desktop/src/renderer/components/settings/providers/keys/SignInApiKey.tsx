import { useState } from "react";
import type { OpenProjectBinding } from "../../../../../shared/types";
import { DEFAULT_API_CREDENTIAL_ID } from "../../../../../shared/types/apiCredentials";
import { isWebClientMode } from "../../../../lib/webClientMode";
import { AddApiKeySheet, type ApiKeyDraft } from "./AddApiKeySheet";
import { allProviderKeySpecs, resolveKeyEnvVar } from "./providerKeySpecs";

/** Switch sheets in place. Saving a key never confirms a subscription. */
export function useSignInApiKey(provider: string, label: string, pin: OpenProjectBinding | null, onSaved: () => void) {
  const [editing, setEditing] = useState(false);
  const spec = allProviderKeySpecs().find(row => row.provider === provider);
  const actions = spec ? [{
    label: "Use API key instead", variant: "link" as const, onClick: () => setEditing(true),
  }] : [];

  const save = async (draft: ApiKeyDraft) => {
    if (!spec) return;
    const name = spec.providerId ? draft.providerId : spec.credentialProvider;
    const envVar = resolveKeyEnvVar(spec, draft.baseUrl);
    const args = {
      provider: name, key: draft.key, label: draft.label,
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
      const store = window.ade.apiCredentials;
      const rows = await store.list({ provider: name }, pin);
      const hasDefault = rows.some(row => row.source === "store" && row.credentialId === DEFAULT_API_CREDENTIAL_ID);
      await store.store({ ...args, ...(!hasDefault ? { credentialId: DEFAULT_API_CREDENTIAL_ID } : {}) }, pin);
    }
    onSaved();
  };
  const sheet = editing && spec ? (
    <AddApiKeySheet spec={spec} providerLabel={label} modelListPin={pin} onSave={save} onClose={() => setEditing(false)} />
  ) : null;
  return { actions, sheet };
}
