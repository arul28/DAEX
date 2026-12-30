/**
 * OpenCode's own services, as ADE names and connects them.
 *
 * OpenCode 2.0 calls its model service "OpenCode Console"; users know it as
 * Zen, and the Console is only the account behind it. OpenCode Go has no
 * sign-in of its own: it comes with the opencode.ai account sign-in on the
 * `opencode` provider (`opencode auth login opencode`).
 */

export const OPENCODE_HOUSE_PROVIDER_IDS = ["opencode", "opencode-go"] as const;

export type OpenCodeHouseProviderId = (typeof OPENCODE_HOUSE_PROVIDER_IDS)[number];

const OPENCODE_HOUSE_PROVIDER_NAMES: Record<OpenCodeHouseProviderId, string> = {
  opencode: "OpenCode Zen",
  "opencode-go": "OpenCode Go",
};

/** The provider whose sign-in a provider uses, when it has none of its own. */
const OPENCODE_SIGN_IN_VIA: Partial<Record<string, OpenCodeHouseProviderId>> = {
  "opencode-go": "opencode",
};

export function isOpenCodeHouseProvider(providerId: string): providerId is OpenCodeHouseProviderId {
  return (OPENCODE_HOUSE_PROVIDER_IDS as readonly string[]).includes(providerId);
}

/** ADE's name for an OpenCode provider: a house service's own name, else OpenCode's. */
export function openCodeProviderDisplayName(providerId: string, openCodeName: string): string {
  return isOpenCodeHouseProvider(providerId) ? OPENCODE_HOUSE_PROVIDER_NAMES[providerId] : openCodeName;
}

/** ADE's name for a house service, or null for any other provider. */
export function openCodeHouseProviderName(providerId: string): string | null {
  return isOpenCodeHouseProvider(providerId) ? OPENCODE_HOUSE_PROVIDER_NAMES[providerId] : null;
}

/** The provider to sign in through, or null when a provider signs in itself. */
export function openCodeSignInViaProvider(providerId: string): OpenCodeHouseProviderId | null {
  return OPENCODE_SIGN_IN_VIA[providerId] ?? null;
}

/** Stable ADE id for an OpenCode-backed model: `opencode/<providerId>/<encodeURIComponent(modelId)>`. */
export function encodeOpenCodeRegistryId(openCodeProviderId: string, openCodeModelId: string): string {
  const p = openCodeProviderId.trim();
  const m = openCodeModelId.trim();
  return `opencode/${p}/${encodeURIComponent(m)}`;
}

export function decodeOpenCodeRegistryId(id: string): { openCodeProviderId: string; openCodeModelId: string } | null {
  const trimmed = id.trim();
  const prefix = "opencode/";
  if (!trimmed.toLowerCase().startsWith(prefix)) return null;
  const rest = trimmed.slice(prefix.length);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash >= rest.length - 1) return null;
  const providerId = rest.slice(0, slash);
  const encodedModel = rest.slice(slash + 1);
  try {
    const modelId = decodeURIComponent(encodedModel);
    if (!providerId.trim().length || !modelId.trim().length) return null;
    return { openCodeProviderId: providerId, openCodeModelId: modelId };
  } catch {
    return null;
  }
}

/**
 * Models a source only serves to one harness.
 *
 * OpenCode Zen's free tier answers "can only be used from within OpenCode" to
 * every other client, so offering it in Claude Code would be a combo that is
 * guaranteed to fail.
 *
 * A free-tier model usually spells `-free`, but not always: `big-pickle` was
 * measured (2026-10-15) with a one-token request on every protocol, and the
 * gateway answered the same "free tier can only be used from within OpenCode"
 * on all three. The measured ids below carry no suffix, so they are listed.
 */
const OPENCODE_ZEN_FREE_TIER_IDS: ReadonlySet<string> = new Set(["big-pickle"]);

export function isOpenCodeZenFreeModel(modelId: string): boolean {
  const id = modelId.trim().toLowerCase();
  return /-free$/.test(id) || OPENCODE_ZEN_FREE_TIER_IDS.has(id);
}
