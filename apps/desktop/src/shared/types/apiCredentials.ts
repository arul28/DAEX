import type { WhereScope } from "../whereScope";

/** The account-wide native key is always the default credential. */
export type NativeKeyProvider = "anthropic" | "openai" | "antigravity-gemini";
export type ProviderKeySettings = {
  useWhenSignedOut: boolean;
  keyVersion?: string;
  rejectedAt?: string | null;
  rejectedReason?: string | null;
};

export type ProviderKeyTestArgs = { provider: NativeKeyProvider; credentialId?: string };
export type ProviderKeyTestResult =
  | { ok: true; kind: "ok"; keyVersion: string }
  | { ok: false; kind: "invalid" | "quota" | "network" | "error"; message: string; keyVersion?: string };

export function nativeKeyProvider(provider: string): NativeKeyProvider | null {
  if (provider === "claude") return "anthropic";
  if (provider === "codex") return "openai";
  return provider === "antigravity" ? "antigravity-gemini" : null;
}

export const providerKeyMetadataKey = (provider: string) => "native-key-summary-" + provider;
export function readProviderKeySettings(raw: string | null | undefined): ProviderKeySettings {
  let value: unknown;
  try {
    value = raw ? JSON.parse(raw) : {};
  } catch {
    throw new Error("Unreadable API key settings.");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Unreadable API key settings.");
  const row = value as Record<string, unknown>;
  return {
    useWhenSignedOut: row.useWhenSignedOut !== false,
    ...(typeof row.keyVersion === "string" && row.keyVersion ? { keyVersion: row.keyVersion } : {}),
    rejectedAt: typeof row.rejectedAt === "string" ? row.rejectedAt : null,
    rejectedReason: typeof row.rejectedReason === "string" ? row.rejectedReason : null,
  };
}

export function providerKeyEligible(settings: Partial<ProviderKeySettings>, explicit = false): boolean {
  return !settings.rejectedAt && (explicit || settings.useWhenSignedOut !== false);
}

export type AccountProviderKeySummary = ProviderKeySettings & {
  provider: NativeKeyProvider;
  credentialId: "default";
  label: string;
  maskedTail: string | null;
  where: WhereScope;
  availableHere: boolean;
  availableOnCloud: boolean;
  /** A different device-only default is in use on this computer. */
  localDiffers?: boolean;
  /** Masked tail of that local default, never the credential. */
  localKeyHint?: string | null;
};
export type AccountProviderKeyWhereArgs = {
  useWhenSignedOut?: boolean;
  provider: NativeKeyProvider;
  credentialId?: "default";
  where: WhereScope;
};
export type AccountProviderKeySaveArgs = AccountProviderKeyWhereArgs & { key: string; label?: string };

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
export type ApiCredentialSummary = Partial<ProviderKeySettings> & {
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

export type ApiCredentialRemoveResult = { removed: boolean; credentialId: string };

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
