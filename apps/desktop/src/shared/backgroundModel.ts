import { getAppDefaultModelDescriptor, getDefaultModelDescriptor, getModelById, resolveChatProviderForDescriptor, resolveModelAlias } from "./modelRegistry";

/** The provider whose own sign-in or key runs this model, or null for every other agent. */
export function nativeKeyedProviderOf(modelId: string): "claude" | "codex" | null {
  const descriptor = getModelById(modelId) ?? resolveModelAlias(modelId);
  const provider = descriptor ? resolveChatProviderForDescriptor(descriptor).provider : null;
  return provider === "claude" || provider === "codex" ? provider : null;
}

/**
 * The model a new automation or Scout starts on when nobody picked one: the
 * app's default, like any chat. Nobody is there to sign in on DAEX
 * Cloud and a Claude or ChatGPT plan may not be connected, so a job that runs
 * there starts on another agent.
 */
export function defaultBackgroundModelId(onCloud = false): string {
  const preferred = getAppDefaultModelDescriptor();
  if (preferred && (!onCloud || !nativeKeyedProviderOf(preferred.id))) return preferred.id;
  return getDefaultModelDescriptor("grok")?.id
    ?? getDefaultModelDescriptor("kimi")?.id
    ?? getDefaultModelDescriptor("qwen")?.id
    ?? "xai/grok-4-6";
}
