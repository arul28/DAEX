import { AUTOMATION_AGENT_LAUNCHES } from "../adeActions/actionPolicy";
import { isRecord } from "../shared/utils";
import { AdeExpectedError } from "../../../shared/expectedError";
import { isHarnessPresetBody } from "../../../shared/harnessPresets";
import { decodeRoutePresetId, launchModelIdFor } from "../../../shared/harnessRoutes";
import { getDefaultModelDescriptor, getModelById, resolveModelAlias, resolveProviderGroupForModel, type ModelDescriptor } from "../../../shared/modelRegistry";
import type { ModelConfig } from "../../../shared/types";
import { createCredentialModelDescriptorBase } from "../chat/harnessPresetCredentialCatalog";
import { harnessPreflightEnv, resolveLaunchBrain } from "../chat/harnessPresetLaunch";
import { UNATTENDED_CLAUDE_NOTICE, UNATTENDED_CODEX_NOTICE, usesClaudeCode, usesCodex } from "../../../shared/unattendedModel";
import { unattendedSubscriptionTurnRefusal } from "../bots/unattendedClaude";

/** Drafts and handoffs identify their target by model before a session exists. */
export async function unattendedSubscriptionModelRefusal(modelId: string | undefined, projectRoot?: string): Promise<string | null> {
  if (!modelId) return null;
  if (usesClaudeCode(modelId)) return unattendedSubscriptionTurnRefusal("claude", process.env, projectRoot);
  if (usesCodex(modelId)) return unattendedSubscriptionTurnRefusal("codex", harnessPreflightEnv("codex"), projectRoot);
  return null;
}

/**
 * Resolve only the route the author selected. An unrelated key in the store
 * must never authorize a native subscription. The environment is for the
 * preflight only. Chat receives the ids and resolves them again at turn start.
 */
export function resolveAutomationModelRoute(config: ModelConfig | undefined, cliProvider?: string) {
  if (!config) return null;
  const modelId = config.modelId.trim();
  const presetId = config.presetId?.trim();
  // A provider-card row is named <harness>:<credential id>:<model>.
  // Older drafts retained that row id but dropped the picker selection.
  const legacy = !presetId && !config.credentialId ? /^(?:claude|codex):([^:]+):(.+)$/.exec(modelId) : null;
  const credentialId = config.credentialId?.trim() || legacy?.[1];
  if (!presetId && !credentialId) return null;
  if (presetId && credentialId) throw new AdeExpectedError("Choose either a custom provider or an API key.", "user");

  const base = getModelById(modelId) ?? resolveModelAlias(modelId);
  const harness = modelId.split(":", 1)[0];
  const prefix = harness + ":" + credentialId + ":";
  const catalogRow = credentialId && isHarnessPresetBody(harness) && modelId.startsWith(prefix);
  const provider = cliProvider || (catalogRow ? harness : base ? resolveProviderGroupForModel(base) : config.provider ?? "");
  const selection = presetId ? { presetId } : { credentialId };
  const plan = resolveLaunchBrain({ provider, ...selection }, { writeConfig: false });
  if (!plan) throw new AdeExpectedError("Choose a provider for this automation’s API key.", "user");
  if (plan.status === "unsupported") throw new AdeExpectedError(plan.unsupported, "user");

  const model = plan.model || (catalogRow ? modelId.slice(prefix.length) : base?.providerModelId ?? modelId);
  const descriptor: ModelDescriptor = base && resolveProviderGroupForModel(base) === plan.provider
    ? base
    : { ...createCredentialModelDescriptorBase(model, plan.provider), id: model };
  return { selection, descriptor, env: plan.env, codexConfigToml: plan.codexConfigToml };
}

/** The scheduler cannot resolve a Cloud key from its own machine's store.
 * Carry only explicit, portable references. A Cloud home has a narrower
 * registration format than a computer launching a Cloud lane. */
export function resolveCloudAutomationModelRoute(config: ModelConfig | undefined, destination: "home" | "lane", launchProvider?: string) {
  if (!config) return null;
  const modelId = config.modelId.trim();
  const presetId = config.presetId?.trim();
  const credentialId = config.credentialId?.trim();
  const unsupported = () => new AdeExpectedError("This setup belongs to one computer. Choose a key available on DAEX Cloud or another model.", "user");
  if (presetId) {
    const spec = decodeRoutePresetId(presetId);
    if (destination === "home" || credentialId || !spec || spec.source.kind === "account"
      || (launchProvider && spec.harness !== launchProvider)
      || (spec.source.kind === "key" && spec.source.credentialId !== "default")) throw unsupported();
    const model = launchModelIdFor(spec.harness, spec.source, spec.model);
    const descriptor = { ...createCredentialModelDescriptorBase(model, spec.harness), id: model };
    const key = spec.source.kind === "key" ? spec.source.provider : null;
    const keyProvider = key === "anthropic" ? "claude" : key === "openai" ? "codex" : key === "antigravity-gemini" ? "antigravity" : key === "xai" ? "grok" : null;
    return { selection: { presetId }, descriptor, keyProvider, env: {}, codexConfigToml: undefined };
  }
  // A legacy catalog row without a separate choice never authorizes billing.
  const row = /^(claude|codex):([^:]+):(.+)$/.exec(modelId);
  if (row && (row[2] !== "default" || credentialId !== "default")) throw unsupported();
  const id = row?.[3] ?? modelId;
  const base = getModelById(id) ?? resolveModelAlias(id);
  const provider: string | undefined = launchProvider || (base ? resolveProviderGroupForModel(base) : config.provider);
  if (row && row[1] !== provider) throw unsupported();
  if (!credentialId) {
    if (provider === "claude") throw new AdeExpectedError(UNATTENDED_CLAUDE_NOTICE, "user");
    if (provider === "codex") throw new AdeExpectedError(UNATTENDED_CODEX_NOTICE, "user");
    return null;
  }
  if (credentialId !== "default" || (provider !== "claude" && provider !== "codex" && provider !== "antigravity" && provider !== "grok")) throw unsupported();
  // A nested launch can specify the harness alone and let it choose its model.
  const descriptor = base ?? (launchProvider ? getDefaultModelDescriptor(provider) : undefined);
  if (!descriptor) throw unsupported();
  return { selection: { credentialId }, descriptor, keyProvider: provider, env: {}, codexConfigToml: undefined };
}

/** A Cloud key reference must never become the scheduler's own default
 * during a local test or a Linear agent run. */
export function usesCloudAutomationKey(config: ModelConfig | undefined): boolean {
  return Boolean(config?.credentialId || decodeRoutePresetId(config?.presetId)?.source.kind === "key");
}

export type AutomationSourceLookup = (sessionId: string) => { laneId: string; toolType: string | null } | null;

/** Locate the actual create payload, including positional actions and nested Cloud launches. */
export function automationChatAction(domain: string, action: string, args: unknown, lookup?: AutomationSourceLookup) {
  const input = Array.isArray(args) ? args[0] : args;
  if (!isRecord(input)) return null;
  const name = domain + "." + action;
  if (!AUTOMATION_AGENT_LAUNCHES.has(name)) return null;
  const cloud = name === "cloud.lane_launch";
  const launch = cloud && isRecord(input.launch) ? input.launch : input;
  const nested = cloud || name === "chat.startLaunch";
  if (nested && launch.kind === "lane") return null;
  const handoff = name === "chat.handoffSession";
  const cli = name === "chat.launchCli" || (nested && launch.kind === "cli");
  const create = name === "chat.createSessionAndSend" ? input.create
    : !nested ? input
    : cli ? launch.cli ?? {}
    : isRecord(launch.chat) ? launch.chat.create : null;
  if (!isRecord(create)) return null;
  const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
  const sourceId = handoff ? text(create.sourceSessionId) : "";
  const source = sourceId && !sourceId.includes("{{") ? lookup?.(sourceId) : null;
  const modelId = handoff ? text(create.targetModelId) : text(create.modelId) || text(create.model) || text(launch.modelId);
  const provider = handoff ? (!modelId && source?.toolType?.split("-")[0]) || ""
    : text(create.provider) || text(launch.provider);
  const config: ModelConfig = {
    modelId,
    ...(provider ? { provider } : {}),
    ...(!handoff && text(create.credentialId) ? { credentialId: text(create.credentialId) } : {}),
    ...(!handoff && text(create.presetId) ? { presetId: text(create.presetId) } : {}),
  };
  return {
    // Only the host knows whether a fork reuses an account or sends a summary.
    fork: handoff && create.mode === "fork",
    cliProvider: cli && provider ? provider : undefined,
    create, config, cloud, cli, launch: nested ? launch : create,
    provider,
    instanceId: handoff ? undefined : text(create.instanceId) || undefined,
    laneId: handoff ? text(create.targetLaneId) || source?.laneId || "" : text(create.laneId) || text(launch.laneId),
  };
}
