import { randomUUID } from "node:crypto";
import { isRecord } from "../../../shared/guards";
import { isNativeKeyProvider, type NativeKeyProvider, type ProviderKeyTestResult } from "../../../shared/types/apiCredentials";
import { getApiCredentialKey, getApiCredentialSummary, updateLocalKeySettings, warnProviderKeyFailure } from "./apiKeyStore";
import { clearProviderApiKeyRejection, markProviderApiKeyRejected } from "./accountProviderKeys";

const endpoints = {
  anthropic: "https://api.anthropic.com/v1/models?limit=1",
  openai: "https://api.openai.com/v1/models",
  "antigravity-gemini": "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1",
  copilot: "https://api.github.com/copilot_internal/user",
  xai: "https://api.x.ai/v1/models",
};

function failure(message: string): ProviderKeyTestResult {
  return { ok: false, kind: "error", message };
}

async function probe(provider: NativeKeyProvider, key: string): Promise<"ok" | "invalid" | "quota" | "network" | "error"> {
  if (provider === "copilot" && key.startsWith("ghp_")) return "invalid";
  const headers: Record<string, string> = provider === "anthropic"
    ? { "x-api-key": key, "anthropic-version": "2023-06-01" }
    : provider === "openai"
      ? { Authorization: "Bearer " + key }
      : provider === "copilot"
        ? {
            Authorization: "Bearer " + key,
            Accept: "application/json",
            "X-Github-Api-Version": "2025-04-01",
            "User-Agent": "DAEX",
          }
        : provider === "xai"
          ? { Authorization: "Bearer " + key }
          : { "x-goog-api-key": key };
  try {
    const response = await fetch(endpoints[provider], { headers, signal: AbortSignal.timeout(8000), redirect: "error" });
    if (response.ok || response.status === 429) {
      await response.body?.cancel();
      return response.ok ? "ok" : "quota";
    }
    if (response.status >= 500 || response.status === 408) return "network";
    if (provider === "copilot" && response.status === 403) {
      if (response.headers.has("retry-after") || response.headers.get("x-ratelimit-remaining") === "0") {
        await response.body?.cancel();
        return "quota";
      }
      return /secondary rate limit|abuse/i.test(await response.text()) ? "quota" : "invalid";
    }
    if (provider === "copilot" && response.status === 401) {
      await response.body?.cancel();
      return "invalid";
    }
    const body = await response.json().catch((error: unknown) => {
      if (error instanceof SyntaxError) return null;
      throw error;
    });
    const error = body?.error;
    const code = [error?.code, error?.type, error?.status, error?.message,
      ...(Array.isArray(error?.details) ? error.details.map((d: { reason?: string }) => d?.reason) : [])].join(" ");
    if (/quota|rate.limit|resource_exhausted|credit balance|billing/i.test(code)) return "quota";
    if ([401, 403, 400].includes(response.status)
      && /invalid[ _-](?:x-api-key|api[ _-]?key)|api[ _-]?key[ _-](?:not valid|invalid)|incorrect api key|authentication_error/i.test(code)) return "invalid";
    if (response.status === 401 && !/permission|scope|access_denied/i.test(code)) return "invalid";
    return "error";
  } catch (error) {
    warnProviderKeyFailure("probe_network", error);
    return "network";
  }
}

/** Only stored native keys, only fixed first-party endpoints, no prompt or generation. */
export async function testProviderApiKey(input: unknown): Promise<ProviderKeyTestResult> {
  if (!isRecord(input) || !isNativeKeyProvider(input.provider)
    || (input.credentialId !== undefined && typeof input.credentialId !== "string")) {
    return failure("Choose a native provider key.");
  }
  const provider = input.provider as NativeKeyProvider;
  const credentialId = input.credentialId ?? "default";
  try {
    const local = getApiCredentialSummary(provider, credentialId);
    if (local?.source !== "store" || local.baseUrl) return failure("This native API key is unavailable here.");
    const key = getApiCredentialKey(provider, credentialId);
    if (!key) return failure("This key could not be read.");
    const keyVersion = local.keyVersion ?? randomUUID();
    if (!local.keyVersion && !updateLocalKeySettings(provider, credentialId, undefined, {
      keyVersion, useWhenSignedOut: local.useWhenSignedOut !== false, useForCloudChats: local.useForCloudChats === true,
    })) return failure("Refresh the key and try again.");
    const guard = { provider, credentialId, expectedKeyVersion: keyVersion };
    const kind = await probe(provider, key);
    if (kind === "network") return { ok: false, kind, message: "Could not reach the provider. Try again." };
    if (kind === "quota") return { ok: false, kind, message: "The provider reported a quota or rate limit." };
    if (kind === "error") return failure("The provider could not verify this key.");
    const message = provider === "copilot"
      ? key.startsWith("ghp_")
        ? "Classic GitHub tokens (ghp_) don't work with Copilot. Use a fine-grained token (github_pat_) with the Copilot Requests permission."
        : "GitHub rejected this Copilot token. Check that it is a fine-grained token with the Copilot Requests permission."
      : "The provider rejected this API key.";
    const applied = kind === "ok" ? await clearProviderApiKeyRejection(guard)
      : await markProviderApiKeyRejected({ ...guard, reason: message });
    if (!applied) return failure("The key changed or its status could not be saved. Refresh and try again.");
    return kind === "ok" ? { ok: true, kind, keyVersion } : { ok: false, kind, message, keyVersion };
  } catch (error) {
    warnProviderKeyFailure("probe_store", error);
    return failure("The key or its settings could not be read or saved.");
  }
}
