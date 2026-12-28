import { getAppDefaultModelDescriptor, getDefaultModelDescriptor, getModelById, resolveChatProviderForDescriptor, resolveModelAlias } from "./modelRegistry";

export const UNATTENDED_CLAUDE_NOTICE =
  "Standalone automations and always-on Scouts can’t use a Claude subscription. Use an Anthropic API key, Bedrock, Vertex AI, a custom endpoint or another provider.";

export const UNATTENDED_CODEX_NOTICE =
  "Standalone automations and always-on Scouts can’t use a ChatGPT or Codex subscription. Use an OpenAI API key, a custom endpoint or another provider.";

export function usesClaudeCode(modelId: string): boolean {
  const descriptor = getModelById(modelId) ?? resolveModelAlias(modelId);
  return !!descriptor && resolveChatProviderForDescriptor(descriptor).provider === "claude";
}

export function usesCodex(modelId: string): boolean {
  const descriptor = getModelById(modelId) ?? resolveModelAlias(modelId);
  return !!descriptor && resolveChatProviderForDescriptor(descriptor).provider === "codex";
}

export function unattendedSubscriptionNotice(modelId: string): string | null {
  if (usesClaudeCode(modelId)) return UNATTENDED_CLAUDE_NOTICE;
  if (usesCodex(modelId)) return UNATTENDED_CODEX_NOTICE;
  return null;
}

/** Never silently select a native Claude or Codex subscription account for new unattended work. */
export function defaultUnattendedModelId(): string {
  const preferred = getAppDefaultModelDescriptor();
  const preferredProvider = preferred ? resolveChatProviderForDescriptor(preferred).provider : null;
  if (preferred && preferredProvider !== "claude" && preferredProvider !== "codex") return preferred.id;
  return getDefaultModelDescriptor("grok")?.id
    ?? getDefaultModelDescriptor("kimi")?.id
    ?? getDefaultModelDescriptor("qwen")?.id
    ?? "xai/grok-4-6";
}
