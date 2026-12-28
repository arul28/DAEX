import { getAppDefaultModelDescriptor, getDefaultModelDescriptor, getModelById, resolveModelAlias, resolveChatProviderForDescriptor } from "./modelRegistry";

export const UNATTENDED_CLAUDE_NOTICE =
  "Standalone automations and always-on Scouts can’t use a Claude subscription. Use an Anthropic API key, Bedrock, Vertex AI, a custom endpoint or another provider.";

export function usesClaudeCode(modelId: string): boolean {
  const descriptor = getModelById(modelId) ?? resolveModelAlias(modelId);
  return !!descriptor && resolveChatProviderForDescriptor(descriptor).provider === "claude";
}

/** Never silently select the native Claude account for new unattended work. */
export function defaultUnattendedModelId(): string {
  const preferred = getAppDefaultModelDescriptor();
  if (preferred && resolveChatProviderForDescriptor(preferred).provider !== "claude") return preferred.id;
  return getDefaultModelDescriptor("codex")?.id ?? "openai/gpt-6.3-astra";
}
