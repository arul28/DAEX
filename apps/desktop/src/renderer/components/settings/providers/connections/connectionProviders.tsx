/**
 * The providers of the Add API key flow, and how a saved key is drawn: its
 * provider's mark, and the agents that can use it. The compatibility rules
 * are not here: they are in `shared/connectionCompatibility.ts`.
 */
import type { ReactNode } from "react";
import { API_FORMATS, apiBase, OPEN_CODE_CONSOLE_BASE_URL, openCodeConsoleModelSource, type ApiConnection, type ApiFormat } from "../../../../../shared/apiConnections";
import { connectionSourceId } from "../../../../../shared/connectionCompatibility";
import { CONNECTION_HARNESSES, type ConnectionHarness } from "../../../../../shared/connectionPreferences";
import { listCuratedModelDescriptors } from "../../../../../shared/modelRegistry";
import type { NativeKeyRef } from "../../../../../shared/nativeKeyLink";
import { Antigravity } from "../../../../lib/lobeIcons";
import { CONSOLE_PLAN_LABELS } from "../../../shared/ModelPicker/pickerConnections";
import { ProviderLogo } from "../../../shared/ProviderLogos";
import { ToolLogo } from "../../../terminals/ToolLogos";

export { modelLabel } from "../../../../lib/connectionModelLabel";

export type ConnectionProviderId =
  | "openai" | "anthropic" | "gemini" | "openrouter" | "deepseek" | "xai" | "mistral" | "groq" | "together" | "moonshotai"
  | "opencode-console" | "azure" | "ollama" | "lmstudio" | "custom";

export type ConnectionProvider = {
  id: ConnectionProviderId;
  label: string;
  /** One line on its tile. */
  hint: string;
  /** A `ProviderLogo` family; null draws a neutral glyph. */
  mark: string | null;
  format: ApiFormat;
  /** Empty: the person enters the address. */
  baseUrl: string;
  /** Where the person makes a key. */
  keyUrl?: string;
  /** `local`: the server runs on one of the person's computers. */
  kind: "hosted" | "address" | "local";
  group: "main" | "more";
};

export const CONNECTION_PROVIDERS: readonly ConnectionProvider[] = [
  { id: "openai", label: "OpenAI", hint: "GPT models", mark: "openai", format: "responses", baseUrl: API_FORMATS.responses.example, keyUrl: "https://platform.openai.com/api-keys", kind: "hosted", group: "main" },
  { id: "anthropic", label: "Anthropic", hint: "Claude models", mark: "anthropic", format: "anthropic", baseUrl: API_FORMATS.anthropic.example, keyUrl: "https://console.anthropic.com/settings/keys", kind: "hosted", group: "main" },
  { id: "openrouter", label: "OpenRouter", hint: "Many makers, one key", mark: "openrouter", format: "chat", baseUrl: "https://openrouter.ai/api/v1", keyUrl: "https://openrouter.ai/settings/keys", kind: "hosted", group: "main" },
  { id: "gemini", label: "Google Gemini", hint: "Gemini models", mark: "gemini", format: "gemini", baseUrl: API_FORMATS.gemini.example, keyUrl: "https://aistudio.google.com/apikey", kind: "hosted", group: "main" },
  { id: "deepseek", label: "DeepSeek", hint: "DeepSeek models", mark: "deepseek", format: "chat", baseUrl: "https://api.deepseek.com/v1", keyUrl: "https://platform.deepseek.com/api_keys", kind: "hosted", group: "more" },
  { id: "xai", label: "xAI", hint: "Grok models", mark: "xai", format: "chat", baseUrl: "https://api.x.ai/v1", keyUrl: "https://console.x.ai", kind: "hosted", group: "more" },
  { id: "mistral", label: "Mistral", hint: "Mistral models", mark: "mistral", format: "chat", baseUrl: "https://api.mistral.ai/v1", keyUrl: "https://console.mistral.ai/api-keys", kind: "hosted", group: "more" },
  { id: "groq", label: "Groq", hint: "Open models", mark: "groq", format: "chat", baseUrl: "https://api.groq.com/openai/v1", keyUrl: "https://console.groq.com/keys", kind: "hosted", group: "more" },
  { id: "together", label: "Together AI", hint: "Open models", mark: "together", format: "chat", baseUrl: "https://api.together.xyz/v1", keyUrl: "https://api.together.ai/settings/api-keys", kind: "hosted", group: "more" },
  { id: "moonshotai", label: "Moonshot AI", hint: "Kimi models", mark: "moonshotai", format: "chat", baseUrl: "https://api.moonshot.ai/v1", keyUrl: "https://platform.moonshot.ai/console/api-keys", kind: "hosted", group: "more" },
  { id: "opencode-console", label: "OpenCode Console", hint: "Zen and Go models", mark: "opencode", format: "chat", baseUrl: OPEN_CODE_CONSOLE_BASE_URL, keyUrl: "https://opencode.ai/auth", kind: "hosted", group: "more" },
  { id: "azure", label: "Azure OpenAI", hint: "Your deployments", mark: "azure", format: "azure-responses", baseUrl: "", kind: "address", group: "more" },
  { id: "ollama", label: "Ollama", hint: "On your computer", mark: "ollama", format: "ollama", baseUrl: API_FORMATS.ollama.example, kind: "local", group: "more" },
  { id: "lmstudio", label: "LM Studio", hint: "On your computer", mark: "lmstudio", format: "lmstudio", baseUrl: API_FORMATS.lmstudio.example, kind: "local", group: "more" },
  { id: "custom", label: "Custom endpoint", hint: "Any compatible API", mark: null, format: "chat", baseUrl: "", kind: "address", group: "more" },
];

export function connectionProvider(id: ConnectionProviderId): ConnectionProvider {
  return CONNECTION_PROVIDERS.find(entry => entry.id === id)!;
}

/** The provider a saved key belongs to. Its name and its API format don't identify who receives the key; its address does. */
export function providerOfConnection(row: ApiConnection): ConnectionProvider {
  // An ordinary key can have the same address. Only the marked one pays for Zen and Go.
  if (row.openCodeConsole) return connectionProvider("opencode-console");
  if (row.format.startsWith("azure-")) return connectionProvider("azure");
  const source = connectionSourceId(row);
  const id = source === "antigravity-gemini" ? "gemini" : source;
  return CONNECTION_PROVIDERS.find(entry => entry.id === id) ?? connectionProvider("custom");
}

export function ConnectionMark({ mark, name, size = 22 }: { mark: string | null; name: string; size?: number }) {
  return <>{mark ? <ProviderLogo family={mark} size={size} /> : Array.from(name.trim())[0]?.toUpperCase() ?? "?"}</>;
}

/** The plan a Console key's model bills, or null for a model it can't pay for. */
export function consolePlanLabel(model: string): string | null {
  const plan = openCodeConsoleModelSource(model);
  if (plan === "opencode-go") return "Go plan";
  return plan && CONSOLE_PLAN_LABELS[plan];
}

/** A second key of the same provider needs its own name in the model picker. */
export function freshConnectionName(label: string, taken: readonly string[]): string {
  const used = new Set(taken.map(name => name.trim().toLowerCase()));
  if (!used.has(label.toLowerCase())) return label;
  for (let n = 2; ; n += 1) if (!used.has(`${label} ${n}`.toLowerCase())) return `${label} ${n}`;
}

export const HARNESS_LABELS: Record<ConnectionHarness, string> = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  copilot: "Copilot",
  opencode: "OpenCode",
};

export function harnessMark(harness: ConnectionHarness, size: number): ReactNode {
  return harness === "antigravity"
    ? <Antigravity.Color size={size} />
    : <ToolLogo toolType={harness} size={size} appearance="provider-mark" />;
}

export type LinkedKeyProvider = NativeKeyRef["provider"];

/** A key an agent keeps for itself: which provider it is for, and which agent has it. A link to it is for the other agents. */
export const LINKED_KEYS: Record<LinkedKeyProvider, { provider: ConnectionProviderId; owner: string; harness: ConnectionHarness | null }> = {
  openai: { provider: "openai", owner: "Codex", harness: "codex" },
  anthropic: { provider: "anthropic", owner: "Claude Code", harness: "claude" },
  "antigravity-gemini": { provider: "gemini", owner: "Antigravity", harness: "antigravity" },
  openrouter: { provider: "openrouter", owner: "Pi", harness: null },
};

/** Which of the agent's keys a link uses. Pi can hold several, each billed on its own, so a named one says its name. */
export function linkedKeyLabel({ provider, credentialId }: NativeKeyRef): string {
  const { owner } = LINKED_KEYS[provider];
  return credentialId === "default" ? `${owner}’s key` : `${owner}’s “${credentialId}” key`;
}

/** Models DAEX knows for a provider. A linked key can't list the provider's own, because only the agent's store holds the secret. */
export function knownModels(provider: LinkedKeyProvider): string[] {
  return provider === "openai" || provider === "anthropic"
    ? listCuratedModelDescriptors(provider).map(model => model.providerModelId) : [];
}

/** A row from before keys had a list of agents is OpenCode's. */
export function connectionHarnesses(row: Pick<ApiConnection, "harnesses">): readonly ConnectionHarness[] {
  return row.harnesses ? CONNECTION_HARNESSES.filter(agent => row.harnesses!.includes(agent)) : ["opencode"];
}

/** Rows that can't answer a chat sort last in a provider's list. None is hidden: a name is only a guess. */
export function looksLikeChatModel(id: string): boolean {
  return !/(embed|whisper|tts|transcribe|dall-e|moderation|rerank|realtime|audio|imagen|veo|sora|babbage|davinci|-image)/i.test(id);
}

/** The address a key goes to, without its scheme. */
export function connectionHost(baseUrl: string): string | undefined {
  return apiBase(baseUrl)?.host;
}
