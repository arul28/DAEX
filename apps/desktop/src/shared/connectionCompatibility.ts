import {
  API_FORMATS,
  apiBase,
  connectionBasePath,
  isLoopback,
  validConnectionModel,
  type ApiConnection,
  type ApiFormat,
} from "./apiConnections";
import type { ConnectionHarness } from "./connectionPreferences";
import { nativeKeyEndpoint, parseNativeKeyRef } from "./nativeKeyLink";
import { nativeKeyProvider } from "./types/apiCredentials";

export type ModelsByHarness = Partial<Record<"codex" | "claude", string[]>>;

type DirectEndpoint = {
  protocol: "anthropic" | "openai-chat" | "openai-responses";
  baseUrl: string;
};

const OPENROUTER_API = "https://openrouter.ai/api/v1";

/** Only this exact, normalized API base serves all three wire formats. */
export function isOpenRouterApi(baseUrl: string, format: ApiFormat): boolean {
  return baseUrl === OPENROUTER_API && (format === "chat" || format === "responses" || format === "anthropic");
}

/** The Copilot SDK appends /openai/v1 to a single Azure resource origin. */
export function isAzureOpenAIBaseUrl(baseUrl: string): boolean {
  return /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.openai\.azure\.com\/openai\/v1$/.test(baseUrl);
}

function connectionAddress(row: ApiConnection): URL | null {
  const url = apiBase(row.baseUrl);
  if (!url || !Object.hasOwn(API_FORMATS, row.format)) return null;
  url.pathname = connectionBasePath(url.pathname, row.format);
  return url;
}

// A name or a wire format alone cannot identify who receives the key.
function source(row: ApiConnection): { id: string; label: string } {
  if (row.openCodeConsole) return { id: "opencode-console", label: "OpenCode Console" };
  const address = connectionAddress(row);
  const base = address?.href;
  if (base && isOpenRouterApi(base, row.format)) return { id: "openrouter", label: "OpenRouter" };
  switch (base) {
    case "https://api.openai.com/v1": return { id: "openai", label: "OpenAI" };
    case "https://api.anthropic.com/v1": return { id: "anthropic", label: "Anthropic" };
    case "https://generativelanguage.googleapis.com/v1":
    case "https://generativelanguage.googleapis.com/v1beta":
    case "https://generativelanguage.googleapis.com/v1beta/openai":
      return { id: "antigravity-gemini", label: "Gemini" };
    case "https://api.deepseek.com/v1":
    case "https://api.deepseek.com/anthropic/v1": return { id: "deepseek", label: "DeepSeek" };
    case "https://api.x.ai/v1": return { id: "xai", label: "xAI" };
    case "https://api.groq.com/openai/v1": return { id: "groq", label: "Groq" };
    case "https://api.mistral.ai/v1": return { id: "mistral", label: "Mistral" };
    case "https://api.together.xyz/v1": return { id: "together", label: "Together AI" };
    case "https://api.moonshot.ai/v1":
    case "https://api.moonshot.ai/anthropic/v1": return { id: "moonshotai", label: "Moonshot AI" };
  }
  if (base && (row.format === "azure-chat" || row.format === "azure-responses") && isAzureOpenAIBaseUrl(base)) {
    return { id: "azure", label: "Azure OpenAI" };
  }
  if (address && isLoopback(address)) {
    if (row.format === "ollama") return { id: "ollama", label: "Ollama" };
    if (row.format === "lmstudio") return { id: "lmstudio", label: "LM Studio" };
  }
  return { id: `custom:${row.id}`, label: row.name };
}

export function connectionSourceId(row: ApiConnection): string {
  return source(row).id;
}

export function connectionSourceLabel(row: ApiConnection): string {
  return source(row).label;
}

/** Resolve only wire compatibility. Callers check harness opt-in, machine scope,
 * revision and billing separately. OpenCode uses its own registry adapters. */
function resolveDirect(
  row: ApiConnection,
  harness: ConnectionHarness,
  model?: string,
): DirectEndpoint | string | null {
  if (row.openCodeConsole && harness !== "opencode") return "Only OpenCode can use a Console key for Zen or Go.";
  if (row.nativeKeyRef !== undefined) {
    const ref = parseNativeKeyRef(row.nativeKeyRef);
    if (!ref) return "Choose the saved API key again to refresh this link.";
    if (nativeKeyProvider(harness) === ref.provider) {
      return "Use this agent’s native API key directly. The linked connection is for other agents.";
    }
    // Match the saved link before URL normalization, even for OpenCode.
    const endpoint = nativeKeyEndpoint(ref.provider);
    if (row.baseUrl !== endpoint.baseUrl || row.format !== endpoint.format) {
      return "Use the linked key’s original provider address and API format.";
    }
    if (row.headerNames.length) return "Remove custom headers to use a linked API key.";
  }
  if (harness === "antigravity") return "Google login or Gemini key only";
  const baseUrl = connectionAddress(row)?.href;
  if (!baseUrl) return "Check the API format and base URL.";
  if (model !== undefined && (!validConnectionModel(model) || !row.models.includes(model))) {
    return "Choose a model saved on this connection.";
  }
  // A catalog hint can only narrow the saved selection. A legacy or manually
  // entered model without a hint still needs every normal launch check.
  if (model !== undefined && (harness === "claude" || harness === "codex")) {
    const listed = row.modelsByHarness?.[harness];
    if (listed !== undefined && (!Array.isArray(listed) || !listed.includes(model))) {
      return "The provider doesn’t list this model for this agent. Refresh the list or choose another model.";
    }
  }
  if (harness === "opencode") return null;
  if (row.headerNames.length) return "Only OpenCode can send this connection’s custom headers.";
  if (!row.nativeKeyRef && !row.keyTail) return "Enter an API key to use this agent.";

  const openRouter = isOpenRouterApi(baseUrl, row.format);
  switch (harness) {
    case "codex":
      if (!openRouter && row.format !== "responses") return "Codex requires the OpenAI Responses API.";
      return { protocol: "openai-responses", baseUrl };
    case "copilot":
      if (row.format === "azure-chat" || row.format === "azure-responses") {
        if (!isAzureOpenAIBaseUrl(baseUrl)) {
          return "Use https://<resource>.openai.azure.com/openai/v1 for Copilot or choose OpenCode for this endpoint.";
        }
        return { protocol: row.format === "azure-chat" ? "openai-chat" : "openai-responses", baseUrl };
      }
      if (openRouter || row.format === "chat" || row.format === "ollama" || row.format === "lmstudio") {
        return { protocol: "openai-chat", baseUrl };
      }
      if (row.format === "responses") return { protocol: "openai-responses", baseUrl };
      if (row.format !== "anthropic") return "Copilot requires Chat Completions, Responses or Anthropic Messages.";
      break;
    case "claude":
      if (!openRouter && row.format !== "anthropic") return "Claude Code requires the Anthropic Messages API.";
      break;
    default:
      return "This harness cannot use an API connection.";
  }
  // Both clients append /v1/messages themselves. Never rewrite a different version.
  if (!baseUrl.endsWith("/v1")) return "Use an Anthropic Messages URL ending in /v1.";
  return { protocol: "anthropic", baseUrl: baseUrl.slice(0, -3) };
}

export function directConnectionReason(
  row: ApiConnection,
  harness: ConnectionHarness,
  mode: "chat" | "cli",
  model?: string,
): string | null {
  if (harness === "copilot" && mode !== "chat") return "Copilot can use external API keys only in chat.";
  const route = resolveDirect(row, harness, model);
  return typeof route === "string" ? route : null;
}

/** For non-OpenCode launches after checking directConnectionReason for the mode. */
export function directConnectionEndpoint(
  row: ApiConnection,
  harness: ConnectionHarness,
  model?: string,
): DirectEndpoint | null {
  const route = resolveDirect(row, harness, model);
  return typeof route === "string" ? null : route;
}
