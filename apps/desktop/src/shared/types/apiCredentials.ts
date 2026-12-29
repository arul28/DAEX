/** The id used by the legacy one-key-per-provider store. */
export const DEFAULT_API_CREDENTIAL_ID = "default";

// agy reads exactly one credential per key method, always from the default slot.
export const ANTIGRAVITY_GEMINI_KEY_CREDENTIAL = "antigravity-gemini";
export const ANTIGRAVITY_AGENT_PLATFORM_KEY_CREDENTIAL = "antigravity-agent-platform";

export function isAntigravityKeyProvider(provider: string): boolean {
  const id = provider.trim().toLowerCase();
  return id === ANTIGRAVITY_GEMINI_KEY_CREDENTIAL || id === ANTIGRAVITY_AGENT_PLATFORM_KEY_CREDENTIAL;
}

/** A non-secret description of one provider credential. */
export type ApiCredentialSummary = {
  provider: string;
  credentialId: string;
  label: string;
  envVar?: string;
  baseUrl?: string;
  protocol?: "openai-compatible" | "openai-responses" | "anthropic";
  models?: string[];
  /** `host`: an SDK host's key, held in the runtime's memory for this run only. */
  source: "store" | "env" | "config" | "host";
  createdAt: string;
  updatedAt: string;
  maskedTail?: string;
};

export type ApiCredentialStoreArgs = {
  provider: string;
  credentialId?: string;
  label: string;
  key: string;
  envVar?: string;
  baseUrl?: string;
  protocol?: ApiCredentialSummary["protocol"];
  models?: string[];
  deviceOnly?: boolean;
};

export type ApiCredentialListArgs = {
  provider?: string;
};

export type ApiCredentialGetArgs = {
  provider: string;
  credentialId?: string;
};

export type ApiCredentialRemoveArgs = {
  provider: string;
  credentialId?: string;
};

// These aliases keep the argument names convenient for callers that describe
// the operation first while retaining the shared ApiCredential* naming.
export type StoreApiCredentialArgs = ApiCredentialStoreArgs;
export type ListApiCredentialsArgs = ApiCredentialListArgs;
export type GetApiCredentialArgs = ApiCredentialGetArgs;
export type RemoveApiCredentialArgs = ApiCredentialRemoveArgs;
