/**
 * What Settings › Providers derives from one computer's AI status, with no
 * state of its own: the OpenCode provider catalog, the local model servers,
 * where each API key comes from, and the API key store's notice.
 * `ProvidersSection` holds the state and calls these.
 */
import type { AiSettingsStatus, ProjectConfigSnapshot } from "../../../../shared/types";
import type { OpenCodeProviderAuthMethods } from "../../../../shared/types/config";
import { openCodeProviderDisplayName } from "../../../../shared/opencodeProviders";
import { getLocalProviderDefaultEndpoint, type LocalProviderFamily } from "../../../../shared/modelRegistry";
import { isOpenCodeApiConnectionProviderId } from "../../../../shared/apiConnections";
import { BRAND } from "../../../../shared/brand";
import type { ApiKeySource, OpenCodeProviderDetail } from "../OpenCodeProviderDetailModal";
import { prettifyProviderId } from "./providerUi";
import type { LocalProviderDraft, LocalRuntimeRow } from "./types";

type DetectedAuth = NonNullable<AiSettingsStatus["detectedAuth"]>;
type OpenCodeInventory = NonNullable<AiSettingsStatus["opencodeProviders"]>;

const KIMI_PROVIDER_ID = "kimi-for-coding";
// Providers that have a tile of their own on this page. OpenCode's inventory
// also reports them, and listing them again under OpenCode read as a second,
// half-empty copy ("devin · Connected · 0 models").
const OPENCODE_CATALOG_EXCLUDED_IDS = new Set(["cursor", "ollama", "lmstudio", "devin"]);

const LOCAL_PROVIDER_SPECS: Array<{
  provider: LocalProviderFamily;
  label: string;
  description: string;
}> = [
  { provider: "lmstudio", label: "LM Studio", description: "OpenAI-compatible local server" },
  { provider: "ollama", label: "Ollama", description: "OpenAI-compatible local server" },
];

const API_KEY_PROVIDERS: Array<{
  provider: string;
  label: string;
  envVar: string;
  placeholder: string;
}> = [
  { provider: "anthropic", label: "Anthropic", envVar: "ANTHROPIC_API_KEY", placeholder: "sk-ant-..." },
  { provider: "openai", label: "OpenAI", envVar: "OPENAI_API_KEY", placeholder: "sk-..." },
  { provider: "google", label: "Google AI", envVar: "GOOGLE_API_KEY", placeholder: "AIza..." },
  { provider: "mistral", label: "Mistral", envVar: "MISTRAL_API_KEY", placeholder: "mistral-..." },
  { provider: "deepseek", label: "DeepSeek", envVar: "DEEPSEEK_API_KEY", placeholder: "sk-..." },
  { provider: "xai", label: "xAI", envVar: "XAI_API_KEY", placeholder: "xai-..." },
  { provider: "groq", label: "Groq", envVar: "GROQ_API_KEY", placeholder: "gsk_..." },
  { provider: "together", label: "Together AI", envVar: "TOGETHER_API_KEY", placeholder: "tg_..." },
  { provider: "openrouter", label: "OpenRouter", envVar: "OPENROUTER_API_KEY", placeholder: "sk-or-..." },
  { provider: "moonshotai", label: "Moonshot AI", envVar: "MOONSHOT_API_KEY", placeholder: "sk-..." },
];

/** A provider's name in "Anthropic disconnected". */
export function apiKeyProviderLabel(provider: string): string {
  return API_KEY_PROVIDERS.find((row) => row.provider === provider)?.label
    ?? (provider === KIMI_PROVIDER_ID ? "Kimi for Coding" : prettifyProviderId(provider));
}

/** Each local server's form, from the project's saved config, else what the computer found. */
export function buildLocalProviderDrafts(
  snapshot: ProjectConfigSnapshot | null | undefined,
  status: AiSettingsStatus | null | undefined,
): Record<LocalProviderFamily, LocalProviderDraft> {
  const configured = snapshot?.effective.ai?.localProviders ?? {};
  return Object.fromEntries(
    LOCAL_PROVIDER_SPECS.map((spec) => {
      const runtimeConnection = status?.runtimeConnections?.[spec.provider];
      const providerConfig = configured[spec.provider];
      return [spec.provider, {
        enabled: providerConfig?.enabled ?? true,
        endpoint:
          (typeof providerConfig?.endpoint === "string" && providerConfig.endpoint.trim().length
            ? providerConfig.endpoint.trim()
            : runtimeConnection?.endpoint?.trim())
          ?? getLocalProviderDefaultEndpoint(spec.provider),
        autoDetect: providerConfig?.autoDetect ?? true,
        preferredModelId: typeof providerConfig?.preferredModelId === "string" ? providerConfig.preferredModelId : "",
      }];
    }),
  ) as Record<LocalProviderFamily, LocalProviderDraft>;
}

/** Where each provider's API key comes from: DAEX's store, the environment or a config file. */
export function apiKeySourcesOf(detectedAuth: DetectedAuth): Map<string, ApiKeySource> {
  const map = new Map<string, ApiKeySource>();
  const sourceForKey = (source: string | undefined): ApiKeySource | null =>
    source === "store" || source === "env" || source === "config" ? source : null;
  for (const entry of detectedAuth) {
    const source = sourceForKey(entry.source);
    if (entry.type === "api-key" && entry.provider && source) {
      map.set(entry.provider.toLowerCase(), source);
    } else if (entry.type === "openrouter" && source) {
      map.set("openrouter", source);
    }
  }
  return map;
}

/** LM Studio and Ollama: where each answers, its health and its models. */
export function localRuntimeRows(
  availableModelIds: readonly string[],
  runtimeConnections: NonNullable<AiSettingsStatus["runtimeConnections"]>,
  detectedAuth: DetectedAuth,
): LocalRuntimeRow[] {
  return LOCAL_PROVIDER_SPECS.map((spec) => {
    const runtimeConnection = runtimeConnections[spec.provider] ?? null;
    const detected = detectedAuth.find(
      (entry): entry is { type: "local"; provider: LocalProviderFamily; endpoint: string } =>
        entry.type === "local" && entry.provider === spec.provider,
    ) ?? null;
    const modelIds = runtimeConnection?.loadedModelIds?.length
      ? runtimeConnection.loadedModelIds.filter((rawId) => String(rawId ?? "").trim().startsWith(`${spec.provider}/`))
      : availableModelIds.filter((rawId) => String(rawId ?? "").trim().startsWith(`${spec.provider}/`));
    return {
      ...spec,
      endpoint: runtimeConnection?.endpoint ?? detected?.endpoint ?? getLocalProviderDefaultEndpoint(spec.provider),
      health: runtimeConnection?.health ?? null,
      blocker: runtimeConnection?.blocker ?? null,
      runtimeAvailable: runtimeConnection?.runtimeAvailable ?? false,
      detected,
      modelIds,
      hasModels: modelIds.length > 0,
    };
  });
}

/** What the page says about the API key store, or null when there is nothing to say. */
export function apiKeyStoreNoticeOf(store: AiSettingsStatus["apiKeyStore"]): { tone: "warning" | "info"; message: string } | null {
  const warning = (message: string) => ({ tone: "warning" as const, message });
  if (store?.legacyPlaintextDetected) {
    return warning(`Legacy plaintext API keys were detected in secrets/api-keys.json in this project's data folder. ${BRAND.NAME} now uses encrypted safeStorage, and plaintext keys are no longer loaded. Re-enter any keys you still need.`);
  }
  if (store?.macosKeychainError) {
    return warning(store.macosKeychainError);
  }
  // Until the OS credential store answers, ADE has not tried to read the
  // keys yet, so neither failure message below would be true.
  if (store?.secureStorageChecking) {
    return {
      tone: "info",
      message: `${BRAND.NAME} is waiting for the system keychain. Your saved API keys show here after you answer its prompt.`,
    };
  }
  if (store?.decryptionFailed) {
    if (store.macosKeychainAvailable) {
      return warning("An older encrypted API key file could not be decrypted from this app identity. New keys are stored in macOS Keychain; re-enter any missing keys.");
    }
    return warning("Encrypted API keys exist but could not be decrypted on this machine. Re-enter the affected keys to continue using them.");
  }
  if (store?.secureStorageAvailable === false) {
    return warning(`OS secure storage is unavailable, so ${BRAND.NAME} cannot persist API keys locally right now.`);
  }
  return null;
}

/** Unified OpenCode provider catalog: inventory + auth methods + known API key rows. */
export function openCodeCatalogOf(
  opencodeProviders: OpenCodeInventory,
  authMethods: OpenCodeProviderAuthMethods | null,
  hasKeyFor: (providerId: string) => boolean,
): OpenCodeProviderDetail[] {
  const byId = new Map<string, OpenCodeProviderDetail>();
  const inventoryById = new Map(
    opencodeProviders.map((p) => [p.id, p] as const),
  );
  const apiById = new Map(API_KEY_PROVIDERS.map((p) => [p.provider, p] as const));

  const upsert = (id: string, patch: Partial<OpenCodeProviderDetail> = {}) => {
    // Managed by the API connections card. The legacy key sheet would create
    // a different, machine-local credential under the same provider ID.
    if (OPENCODE_CATALOG_EXCLUDED_IDS.has(id) || isOpenCodeApiConnectionProviderId(id)) return;
    const apiSpec = apiById.get(id);
    const inventory = inventoryById.get(id);
    const prev = byId.get(id);
    const methods = patch.methods ?? prev?.methods ?? authMethods?.[id] ?? [];
    byId.set(id, {
      id,
      name: patch.name ?? prev?.name ?? inventory?.name ?? apiSpec?.label ?? prettifyProviderId(id),
      methods,
      connected: patch.connected ?? prev?.connected ?? inventory?.connected === true,
      signedIn: patch.signedIn ?? prev?.signedIn ?? inventory?.signedIn === true,
      hasKey: hasKeyFor(id) || Boolean(patch.credentialSource ?? prev?.credentialSource ?? inventory?.credentialSource),
      modelCount: patch.modelCount ?? prev?.modelCount ?? inventory?.modelCount,
      envVars: patch.envVars
        ?? prev?.envVars
        ?? (inventory?.envVars?.length ? inventory.envVars : undefined)
        ?? (apiSpec?.envVar ? [apiSpec.envVar] : undefined),
      credentialSource: patch.credentialSource
        ?? prev?.credentialSource
        ?? inventory?.credentialSource,
      verificationSupported: patch.verificationSupported
        ?? prev?.verificationSupported
        ?? (apiSpec ? true : undefined),
      envVar: patch.envVar
        ?? prev?.envVar
        ?? (inventory?.envVars?.length === 1 ? inventory.envVars[0] : undefined)
        ?? apiSpec?.envVar,
      placeholder: patch.placeholder ?? prev?.placeholder ?? apiSpec?.placeholder,
    });
  };

  for (const p of opencodeProviders) {
    upsert(p.id, {
      // The host names OpenCode's own services; a summary from an older
      // host still carries OpenCode's name for them.
      name: openCodeProviderDisplayName(p.id, p.name),
      modelCount: p.modelCount,
      connected: p.connected,
      signedIn: p.signedIn === true,
      envVars: p.envVars,
    });
  }
  for (const [id, methods] of Object.entries(authMethods ?? {})) {
    upsert(id, { methods });
  }
  for (const api of API_KEY_PROVIDERS) {
    upsert(api.provider, {
      name: api.label,
      envVar: api.envVar,
      envVars: [api.envVar],
      placeholder: api.placeholder,
    });
  }
  // Kimi for Coding is ADE's known API-key path; keep OpenCode-advertised methods if present.
  const kimiInventory = inventoryById.get(KIMI_PROVIDER_ID);
  upsert(KIMI_PROVIDER_ID, {
    name: "Kimi for Coding",
    envVar: "KIMI_API_KEY",
    envVars: ["KIMI_API_KEY"],
    placeholder: "sk-…",
    connected: kimiInventory?.connected === true || hasKeyFor(KIMI_PROVIDER_ID),
  });

  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The providers OpenCode reports as connected, or with a stored key: they stay
 * visible even with no models yet, so the user can inspect their status.
 */
export function connectedOpenCodeProvidersOf(catalog: readonly OpenCodeProviderDetail[]): OpenCodeProviderDetail[] {
  return catalog.filter((p) => p.connected || p.hasKey);
}

/** The well-known providers not connected yet, in the order the page suggests them. */
export function popularOpenCodeProvidersOf(
  catalog: readonly OpenCodeProviderDetail[],
  authMethods: OpenCodeProviderAuthMethods | null,
): OpenCodeProviderDetail[] {
  const byId = new Map(catalog.map((row) => [row.id, row] as const));
  const popularIds = [
    ...API_KEY_PROVIDERS.map((p) => p.provider),
    ...Object.keys(authMethods ?? {}).filter((id) => authMethods?.[id]?.some((m) => m.type === "oauth" || m.type === "cloud")),
    KIMI_PROVIDER_ID,
  ];
  const connectedIds = new Set(connectedOpenCodeProvidersOf(catalog).map((p) => p.id));
  const seen = new Set<string>();
  const list: OpenCodeProviderDetail[] = [];
  for (const id of popularIds) {
    if (seen.has(id) || connectedIds.has(id)) continue;
    seen.add(id);
    const row = byId.get(id);
    if (row) list.push(row);
  }
  return list;
}

/** The catalog filtered by the search box, the providers with the most models first. */
export function searchOpenCodeProviders(catalog: readonly OpenCodeProviderDetail[], search: string): OpenCodeProviderDetail[] {
  const query = search.trim().toLowerCase();
  return catalog
    .filter((p) => !query || p.id.toLowerCase().includes(query) || p.name.toLowerCase().includes(query))
    .sort((a, b) => (b.modelCount ?? 0) - (a.modelCount ?? 0));
}
