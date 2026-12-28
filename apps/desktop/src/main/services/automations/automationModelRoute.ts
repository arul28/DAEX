import { readRecord } from "../../../shared/guards";
import { AUTOMATION_AGENT_LAUNCHES } from "../adeActions/actionPolicy";
import { AdeExpectedError } from "../../../shared/expectedError";
import { isHarnessPresetBody } from "../../../shared/harnessPresets";
import { getModelById, resolveModelAlias, resolveProviderGroupForModel, type ModelDescriptor } from "../../../shared/modelRegistry";
import type { ModelConfig } from "../../../shared/types";
import { createCredentialModelDescriptorBase } from "../chat/harnessPresetCredentialCatalog";
import { harnessPreflightEnv, resolveLaunchBrain } from "../chat/harnessPresetLaunch";
import { usesClaudeCode, usesCodex } from "../../../shared/unattendedModel";
import { unattendedSubscriptionRefusal } from "../bots/unattendedClaude";

/** Drafts and handoffs identify their target by model before a session exists. */
export function unattendedSubscriptionModelRefusal(modelId: string | undefined, projectRoot?: string): string | null {
  if (!modelId) return null;
  if (usesClaudeCode(modelId)) return unattendedSubscriptionRefusal("claude", process.env, projectRoot);
  if (usesCodex(modelId)) return unattendedSubscriptionRefusal("codex", harnessPreflightEnv("codex"), projectRoot);
  return null;
}

/**
 * Resolve only the route the author selected. An unrelated key in the store
 * must never authorize a native subscription. The environment is for the
 * preflight only. Chat receives the ids and resolves them again at turn start.
 */
export function resolveAutomationModelRoute(config: ModelConfig | undefined) {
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
  const provider = catalogRow ? harness : base ? resolveProviderGroupForModel(base) : config.provider ?? "";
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

export type AutomationSourceLookup = (sessionId: string) => { laneId: string; toolType: string | null } | null;

/** Read the same launch shape before save and again after resolving trigger placeholders. */
export function automationLaunchProblem(
  domain: string, action: string, args: unknown,
  root: (laneId?: string) => string,
  stamp?: { automationId: string; automationRunId: string },
  lookup?: AutomationSourceLookup,
): string | null {
  if (!AUTOMATION_AGENT_LAUNCHES.has(`${domain}.${action}`)) return null;
  const input = readRecord(Array.isArray(args) ? args[0] : args);
  if (!input) return null;
  const nested = action === "startLaunch";
  if (nested && input.kind === "lane") return null;
  const cli = action === "launchCli" || (nested && input.kind === "cli");
  const route = nested ? cli ? readRecord(input.cli) ?? {} : readRecord(readRecord(input.chat)?.create) : input;
  if (!route) return null;
  if (stamp) {
    if (nested && cli) input.cli = route;
    Object.assign(route, stamp, { surface: "automation" });
    if (nested) Object.assign(input, stamp, { surface: "automation" });
  }
  const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
  const model = text(action === "handoffSession" ? input.targetModelId : route.modelId ?? route.model ?? input.modelId);
  const handoff = action === "handoffSession";
  const sourceId = handoff ? text(input.sourceSessionId) : "";
  const source = sourceId && !sourceId.includes("{{") ? lookup?.(sourceId) : null;
  // An unnamed CLI handoff inherits its agent. The runtime checks the resolved model too.
  const provider = handoff
    ? (!model ? source?.toolType?.split("-")[0] : "")
    : text(nested && cli ? input.provider : route.provider ?? input.provider);
  const harness = provider === "claude" || usesClaudeCode(model) ? "claude"
    : provider === "codex" || usesCodex(model) ? "codex" : null;
  if (!harness) return null;
  const lane = handoff ? text(input.targetLaneId) || source?.laneId || "" : text(input.laneId);
  const cwd = root(nested || lane.includes("{{") ? undefined : lane);
  const plan = action === "handoffSession" ? null : resolveLaunchBrain({
    provider: harness, presetId: text(route.presetId), credentialId: text(route.credentialId),
  }, { writeConfig: false });
  if (plan?.status === "unsupported") return plan.unsupported;
  const selected = plan?.provider === harness ? plan : null;
  return unattendedSubscriptionRefusal(harness, harnessPreflightEnv(harness, selected?.env), cwd, {
    codexConfigToml: selected?.codexConfigToml,
  });
}
