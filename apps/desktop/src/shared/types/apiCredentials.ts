import type { WhereScope } from "../whereScope";

/** The account-wide native key is always the default credential. */
export type NativeKeyProvider = "anthropic" | "openai" | "antigravity-gemini" | "copilot" | "xai";

export const NATIVE_KEY_PROVIDERS: readonly NativeKeyProvider[] = ["anthropic", "openai", "antigravity-gemini", "copilot", "xai"];

export function isNativeKeyProvider(value: unknown): value is NativeKeyProvider {
  return typeof value === "string" && (NATIVE_KEY_PROVIDERS as readonly string[]).includes(value);
}
export type ProviderKeySettings = {
  /** Fallback for new chats on personal computers only. */
  useWhenSignedOut: boolean;
  /** Separate opt-in for new DAEX Cloud chats. Older records are manual only. */
  useForCloudChats?: boolean;
  keyVersion?: string;
  rejectedAt?: string | null;
  rejectedReason?: string | null;
};

export type ProviderKeyTestArgs = { provider: NativeKeyProvider; credentialId?: string };
export type ProviderKeyTestResult =
  | { ok: true; kind: "ok"; keyVersion: string }
  | { ok: false; kind: "invalid" | "quota" | "network" | "error"; message: string; keyVersion?: string };

/**
 * What `?connect=` on Settings › Providers › API keys opens: the OpenCode
 * Console editor, or the Add sheet of an agent's own key.
 */
export type ApiKeyConnectTarget = "opencode" | Exclude<NativeKeyProvider, "copilot">;
const API_KEY_CONNECT_TARGETS: readonly ApiKeyConnectTarget[] = ["opencode", "anthropic", "openai", "antigravity-gemini"];

export function parseApiKeyConnectTarget(value: string | null | undefined): ApiKeyConnectTarget | null {
  return API_KEY_CONNECT_TARGETS.find((target) => target === value) ?? null;
}

export function nativeKeyProvider(provider: string): NativeKeyProvider | null {
  if (provider === "claude") return "anthropic";
  if (provider === "codex") return "openai";
  if (provider === "copilot") return "copilot";
  if (provider === "grok" || provider === "xai") return "xai";
  return provider === "antigravity" ? "antigravity-gemini" : null;
}

/** Credential errors can contain secret values, including in provider-defined names. */
export function providerKeyErrorName(error: unknown): string {
  if (!(error instanceof Error)) return "unknown";
  switch (error.name) {
    case "SyntaxError":
    case "TypeError":
    case "AbortError":
    case "TimeoutError":
      return error.name;
    default:
      return "Error";
  }
}

/** Match only a provider error. A 401 alone can also mean a login expired. */
export function isInvalidProviderKey(text: string): boolean {
  return /\binvalid[ _-]api[ _-]?key\b|\bincorrect api key provided\b|\binvalid x-api-key\b|\bAPI_KEY_INVALID\b|\bapi key not valid\b|\brejected (?:the |this |your )?(?:[a-z]+ )?api key\b/i.test(text);
}

export const providerKeyMetadataKey = (provider: string) => "native-key-summary-" + provider;
export function readProviderKeySettings(
  raw: string | null | undefined,
  key?: { updatedAt?: string; keyRevision?: string } | null,
  metadata?: { updatedAt?: string } | null,
): ProviderKeySettings {
  let value: unknown;
  try {
    value = raw ? JSON.parse(raw) : {};
  } catch {
    throw new Error("Unreadable API key settings.");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Unreadable API key settings.");
  const row = value as Record<string, unknown>;
  // Old clients replace the secret without touching its companion row. Keep
  // the billing preference, but never apply another revision's test result.
  const revision = key?.keyRevision ?? key?.updatedAt;
  const stale = key?.keyRevision && typeof row.keyRevision === "string"
    ? row.keyRevision !== key.keyRevision
    : key?.updatedAt && (typeof row.keyUpdatedAt === "string"
      ? row.keyUpdatedAt !== key.updatedAt
      : metadata?.updatedAt && Date.parse(metadata.updatedAt) < Date.parse(key.updatedAt));
  const version = !stale && typeof row.keyVersion === "string" && row.keyVersion
    ? row.keyVersion : revision ? "vault:" + revision : undefined;
  return {
    useWhenSignedOut: row.useWhenSignedOut !== false,
    useForCloudChats: !stale && row.useForCloudChats === true,
    ...(version ? { keyVersion: version } : {}),
    rejectedAt: !stale && typeof row.rejectedAt === "string" ? row.rejectedAt : null,
    rejectedReason: !stale && typeof row.rejectedReason === "string" ? row.rejectedReason : null,
  };
}

export function providerKeyEligible(settings: Partial<ProviderKeySettings>, explicit = false): boolean {
  return !settings.rejectedAt && (explicit || settings.useWhenSignedOut !== false);
}

/** Availability on Cloud never grants automatic API billing. */
export function cloudProviderKeyEligible(settings: Partial<ProviderKeySettings>, explicit = false): boolean {
  return !settings.rejectedAt && (explicit || settings.useForCloudChats === true);
}

export type AccountProviderKeySummary = ProviderKeySettings & {
  /** A key exists, but this host cannot safely present it as a single editable key. */
  settingsIssue?: "unreadable" | "separate_cloud_key";
  /** Opaque account and revision check for a separate, replaceable Cloud slot. */
  cloudReplacementId?: string;
  /** Controls only the Cloud entry on the personal key's computer list. */
  personalCloudAccess?: { id: string; allowed: boolean };
  cloudSlotExcluded?: boolean;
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
type SharedProviderKeyWhereArgs = {
  useWhenSignedOut?: boolean;
  useForCloudChats?: boolean;
  /** Required when enabling Cloud billing for an existing key. */
  expectedKeyVersion?: string;
  provider: NativeKeyProvider;
  credentialId?: "default";
  where: WhereScope;
};
export type AccountProviderKeyWhereArgs = SharedProviderKeyWhereArgs
  | { provider: NativeKeyProvider; credentialId: "personal-cloud-access"; expectedAccessId: string; allowCloud: boolean };
export type AccountProviderKeySaveArgs =
  | (Omit<SharedProviderKeyWhereArgs, "expectedKeyVersion"> & { key: string; label?: string })
  // A distinct id makes an older host reject this request before any default-key write.
  | { provider: NativeKeyProvider; credentialId: "cloud-only"; expectedCloudReplacementId: string; key: string };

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
  /** Remove the account copy only. Explicit false confirms removal of a different device key too. */
  accountOnly?: boolean;
  provider: string;
  credentialId?: string;
};

// These aliases keep the argument names convenient for callers that describe
// the operation first while retaining the shared ApiCredential* naming.
export type StoreApiCredentialArgs = ApiCredentialStoreArgs;
export type ListApiCredentialsArgs = ApiCredentialListArgs;
export type GetApiCredentialArgs = ApiCredentialGetArgs;
export type RemoveApiCredentialArgs = ApiCredentialRemoveArgs;
