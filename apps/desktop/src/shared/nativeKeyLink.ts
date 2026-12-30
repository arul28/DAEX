import type { ApiFormat } from "./apiConnections";
import { isRecord } from "./guards";
import { isSafeIdentifier } from "./safeIdentifier";
import type { NativeKeyProvider } from "./types/apiCredentials";
import type { WhereScope } from "./whereScope";

export type NativeKeyRef = {
  // A Copilot PAT authenticates GitHub. It cannot be linked to another endpoint.
  provider: Exclude<NativeKeyProvider, "copilot" | "xai"> | "openrouter";
  credentialId: string;
  /** Account, vault slot and encrypted key revision, bound together by the relay. */
  revision: string;
};

export type NativeKeySource = { nativeKeyRef: NativeKeyRef; where: WhereScope };

const endpoints = {
  openai: { baseUrl: "https://api.openai.com/v1", format: "responses" },
  anthropic: { baseUrl: "https://api.anthropic.com/v1", format: "anthropic" },
  "antigravity-gemini": { baseUrl: "https://generativelanguage.googleapis.com/v1beta", format: "gemini" },
  openrouter: { baseUrl: "https://openrouter.ai/api/v1", format: "chat" },
} as const satisfies Record<NativeKeyRef["provider"], { baseUrl: string; format: ApiFormat }>;

export function nativeKeyEndpoint(provider: NativeKeyRef["provider"]) {
  return { ...endpoints[provider] };
}

function isProvider(value: unknown): value is NativeKeyRef["provider"] {
  return typeof value === "string" && Object.hasOwn(endpoints, value);
}

// Native harnesses only use the default slot. Pi also supports named OpenRouter
// credentials. A dedicated Cloud slot is never a general-purpose credential.
function validId(provider: NativeKeyRef["provider"], id: unknown): id is string {
  return id === "default" || (provider === "openrouter" && typeof id === "string"
    && id.length <= 128 && isSafeIdentifier(id) && !["default", "ade-cloud"].includes(id.toLowerCase()));
}

const revisionPattern = /^[a-f0-9]{64}$/;

export function parseNativeKeyRef(value: unknown): NativeKeyRef | null {
  if (!isRecord(value) || Object.keys(value).length !== 3) return null;
  const { provider, credentialId, revision } = value;
  if (!isProvider(provider) || !validId(provider, credentialId)
    || typeof revision !== "string" || !revisionPattern.test(revision)) return null;
  return { provider, credentialId, revision };
}

export function nativeKeyStorageKey({ provider, credentialId }: NativeKeyRef): string {
  return credentialId === "default" ? provider : provider + "#" + credentialId;
}

export function sameNativeKey(a: NativeKeyRef | undefined, b: NativeKeyRef | undefined): boolean {
  return a?.provider === b?.provider && a?.credentialId === b?.credentialId && a?.revision === b?.revision;
}

/** The relay and the reading machine can independently bind the same revision.
 * Never hash a key value or accept a label, tail or timestamp as a revision. */
export async function nativeKeyRefForVaultItem(
  accountId: string,
  key: string,
  keyRevision: string | undefined,
): Promise<NativeKeyRef | null> {
  const [provider, credentialId = "default"] = key.split("#");
  if (!accountId || !isProvider(provider) || !validId(provider, credentialId)
    || key !== (credentialId === "default" ? provider : provider + "#" + credentialId)
    || !keyRevision || !revisionPattern.test(keyRevision)) return null;
  const bytes = new TextEncoder().encode(JSON.stringify([accountId, provider, credentialId, keyRevision]));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const revision = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
  return { provider, credentialId, revision };
}
