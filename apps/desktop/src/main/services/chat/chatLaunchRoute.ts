// ---------------------------------------------------------------------------
// A chat's launch route: the saved preset (or stored key) a chat runs through,
// and how a model or preset change moves the chat onto one or off one. Pure
// rules; the chat service applies them.
// ---------------------------------------------------------------------------

import { AdeExpectedError } from "../../../shared/expectedError";
import { decodeConnectionRoute, isConnectionRoute, savedOpenCodeConnection } from "../../../shared/connectionRoute";
import { assertNoOpenCodeSignInMove, isMoveKeyVersion, sameOpenCodeConnection } from "../../../shared/crossMachineHandoff";
import { matchesPresetAccount, normalizeHarnessPreset, presetLabel, presetSourceLabel, type HarnessPresetSource } from "../../../shared/harnessPresets";
import { decodeRoutePresetId, harnessRouteSourceKey, isRoutePresetId, launchModelIdFor } from "../../../shared/harnessRoutes";
import { isCopilotGithubUserId } from "../../../shared/types/copilotAccounts";
import type { AgentChatCrossMachineRoute, AgentChatProvider } from "../../../shared/types";
import { listHarnessRouteCatalog } from "./harnessRouteCatalog";
import { readHarnessPresetsFromMachine } from "./harnessPresetSettings";

/**
 * The source model's own ladder, when the runtime catalog still knows it.
 *
 * An older preset (or an ad-hoc route) may carry no saved `reasoningTiers`.
 * The catalog is a disk-cache read, so this only runs on that fallback path;
 * a missing source or model leaves the answer undefined, and the harness
 * allowlist remains the only filter.
 */
function catalogReasoningTiersFor(
  source: HarnessPresetSource,
  model: string,
  adeHome: string,
): string[] | undefined {
  try {
    const sourceKey = harnessRouteSourceKey(source);
    const row = listHarnessRouteCatalog({ adeHome }).sources
      .find((entry) => entry.key === sourceKey)
      ?.models.find((entry) => entry.id === model.trim());
    return row?.reasoningTiers?.length ? [...row.reasoningTiers] : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A preset's harness and the model its launch names, spelled the way the
 * composer sends it. Read from the same machine cache the launch reads; an
 * ad-hoc route id carries its spec in the id. Null when this machine has no
 * such preset.
 */
export function readPresetLaunchTarget(presetId: string, adeHome: string): {
  harness: AgentChatProvider;
  model: string;
  source: HarnessPresetSource;
  reasoningEffort?: string;
  reasoningTiers?: string[];
} | null {
  const route = isRoutePresetId(presetId);
  const saved = route
    ? null
    : readHarnessPresetsFromMachine(adeHome)?.find((preset) => preset.id === presetId) ?? null;
  const spec = route ? decodeRoutePresetId(presetId) : saved;
  if (!spec) return null;
  const model = spec.model.trim() ? launchModelIdFor(spec.harness, spec.source, spec.model) : "";
  const reasoningTiers = saved?.reasoningTiers?.length
    ? [...saved.reasoningTiers]
    : catalogReasoningTiersFor(spec.source, spec.model, adeHome);
  return {
    harness: spec.harness,
    model,
    source: spec.source,
    ...(spec.reasoningEffort?.trim() ? { reasoningEffort: spec.reasoningEffort.trim() } : {}),
    ...(reasoningTiers?.length ? { reasoningTiers } : {}),
  };
}

export type LaunchRouteTransition = {
  joinsPreset: boolean;
  leavesPreset: boolean;
  leavesCredential: boolean;
  /** What the chat has left, so persistence does not bring it back. */
  leftLaunchRoute: { preset: boolean; credential: boolean };
};

/**
 * A preset names the model it launches, and every launch reads the preset's
 * model over the row's. So a chat leaves its preset for another model (kept,
 * the row would name the new model while the chat ran the old one) or when
 * asked, and moves when another preset is named; the same model sent again (a
 * settings save) keeps it. A stored key only bills the launch, so it stays for
 * a model of the same provider and goes with a switch to another provider or
 * onto a preset.
 */
export function launchRouteTransition(args: {
  currentPresetId: string | null;
  hasCredential: boolean;
  /** The preset the update names, or null for a plain model. */
  nextPresetId: string | null;
  /** The update asked to leave the preset (`presetId: null`). */
  explicitLeave: boolean;
  /** The update names the model the chat already runs. */
  sameModel: boolean;
  providerChanged: boolean;
  previouslyLeft: { preset: boolean; credential: boolean } | undefined;
}): LaunchRouteTransition {
  const { currentPresetId, nextPresetId } = args;
  const joinsPreset = nextPresetId !== null && nextPresetId !== currentPresetId;
  const leavesPreset = currentPresetId !== null
    && currentPresetId !== nextPresetId
    && (nextPresetId !== null || args.explicitLeave || !args.sameModel);
  const leavesCredential = (args.providerChanged || joinsPreset) && args.hasCredential;
  return {
    joinsPreset,
    leavesPreset,
    leavesCredential,
    leftLaunchRoute: {
      preset: !joinsPreset && (leavesPreset || Boolean(args.previouslyLeft?.preset)),
      credential: leavesCredential || Boolean(args.previouslyLeft?.credential),
    },
  };
}

/**
 * What a chat moved to another machine keeps of its route, by the rule above:
 * a preset only for the same model (it names the model it launches), a stored
 * key or an account only for the same provider. Carry the workspace id,
 * never the machine-local instance id. Null when the chat has no
 * route of its own; `dropped` when it has one the move can't keep.
 */
export function crossMachineRouteFor(args: {
  source: {
    provider: string;
    model?: string | null;
    modelId?: string | null;
    presetId?: string | null;
    openCodeSelection?: import("../../../shared/connectionPreferences").ConnectionSelection;
    connectionKeyVersion?: string;
    githubUserId?: number;
    credentialId?: string | null;
    instanceId?: string | null;
  };
  accountIdentity: (provider: string, instanceId: string) => { email: string | null; accountId: string | null };
  targetProvider: string;
  targetModelId: string;
  adeHome: string;
}): AgentChatCrossMachineRoute | null {
  const { source } = args;
  const rawPresetId = source.presetId;
  const sameProvider = args.targetProvider === source.provider;
  // Cloud recovery carries a Console plan on its saved row. An ordinary
  // move capsule cannot represent a local OpenCode login or a paid plan.
  assertNoOpenCodeSignInMove(source);
  // Only legacy presets allow trimming. The direct decoder checks the exact wire spelling.
  if (typeof rawPresetId === "string" && isConnectionRoute(rawPresetId)) {
    const direct = decodeConnectionRoute(rawPresetId);
    if (!direct || source.credentialId || source.instanceId || !sameProvider || direct.harness !== source.provider
      || source.connectionKeyVersion !== undefined
      || direct.model !== args.targetModelId || (source.modelId != null && direct.model !== source.modelId)) {
      throw new AdeExpectedError("This move must keep the chat's API key, harness and model together.", "user");
    }
    return { label: "the selected API key", presetId: rawPresetId };
  }
  const presetId = rawPresetId?.trim();
  const credentialId = source.credentialId?.trim();
  const instanceId = source.instanceId?.trim();
  const keyVersion = source.connectionKeyVersion;
  if (keyVersion !== undefined) {
    const sourceModel = source.modelId || source.model;
    const openCode = source.provider === "opencode";
    if (presetId || instanceId || !isMoveKeyVersion(keyVersion)
      || (openCode ? credentialId || !savedOpenCodeConnection(sourceModel, keyVersion) : credentialId !== "default")) {
      throw new AdeExpectedError("This move must keep the chat's API key and model together.", "user");
    }
    if (openCode) {
      const label = "the selected OpenCode API key";
      return sameOpenCodeConnection(sourceModel, args.targetModelId, keyVersion)
        ? { label, connectionKeyVersion: keyVersion }
        : { label, dropped: true };
    }
  }
  const nativeAccount = (id: string, fromPreset?: Extract<HarnessPresetSource, { kind: "account" }>): AgentChatCrossMachineRoute => {
    const { email, accountId } = args.accountIdentity(source.provider, id);
    const label = `${source.provider === "claude" ? "Claude" : "Codex"} account · ${email ?? id}`.slice(0, 200);
    if (!sameProvider) return { label, dropped: true };
    if (fromPreset && ((!email && !accountId) || !matchesPresetAccount(fromPreset, { email, id: accountId }))) {
      throw new AdeExpectedError("Sign in to the preset’s original account before moving this chat.", "user");
    }
    return { label, account: { email, ...(accountId ? { accountId } : {}) } };
  };
  if (presetId) {
    const route = decodeRoutePresetId(presetId);
    const saved = route ? null : readHarnessPresetsFromMachine(args.adeHome)?.find((preset) => preset.id === presetId) ?? null;
    // Native account presets also contain machine-local ids. Resolve the
    // account they actually launch, which can differ from the chat default.
    const via = route?.source ?? saved?.source;
    if (via?.kind === "account" && via.provider === source.provider) {
      return nativeAccount(via.instanceId, via);
    }
    const label = route
      ? presetSourceLabel(route.source)
      : saved ? `${presetLabel(saved)} (${presetSourceLabel(saved.source)})` : "a saved Custom provider";
    if (source.modelId !== args.targetModelId) return { label, dropped: true };
    return { label, presetId, ...(saved ? { presetSnapshot: saved } : {}) };
  }
  if (credentialId) {
    const label = `API key · ${credentialId}`;
    return sameProvider
      ? { label, credentialId, ...(keyVersion !== undefined ? { connectionKeyVersion: keyVersion } : {}) }
      : { label, dropped: true };
  }
  if (instanceId && (source.provider === "claude" || source.provider === "codex")) {
    return nativeAccount(instanceId);
  }
  // A preset or token above is the payer. Without one, the pinned GitHub account is.
  if (source.provider === "copilot" && source.githubUserId !== undefined) {
    if (!isCopilotGithubUserId(source.githubUserId)) {
      throw new AdeExpectedError("This chat's GitHub account is invalid. Choose it again before moving the chat.", "user");
    }
    const label = "the selected GitHub account";
    return sameProvider ? { label, githubUserId: source.githubUserId } : { label, dropped: true };
  }
  return null;
}

/** A carried route as the destination trusts it: bounded ids, a valid preset snapshot, or null. */
export function readCrossMachineRoute(value: unknown): AgentChatCrossMachineRoute | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const text = (field: unknown, max: number): string | undefined =>
    typeof field === "string" && field.trim() && field.trim().length <= max ? field.trim() : undefined;
  const label = text(raw.label, 200);
  const rawPresetId = raw.presetId;
  if (typeof rawPresetId === "string" && isConnectionRoute(rawPresetId)) {
    if (!label || !decodeConnectionRoute(rawPresetId) || raw.credentialId || raw.account || raw.instanceId
      || raw.presetSnapshot || raw.dropped || raw.connectionKeyVersion !== undefined || raw.openCodeSelection !== undefined
      || raw.cloudKeyVersion !== undefined || raw.githubUserId !== undefined || raw.preferApiKey) {
      throw new AdeExpectedError("The saved API connection for this move is invalid. Start a new move.", "user");
    }
    return { label, presetId: rawPresetId };
  }
  const keyVersion = raw.connectionKeyVersion;
  if (keyVersion !== undefined && (!label || !isMoveKeyVersion(keyVersion) || raw.dropped || rawPresetId || raw.account
    || (raw.credentialId !== undefined && raw.credentialId !== "default"))) {
    throw new AdeExpectedError("The saved API key for this move is invalid. Start a new move.", "user");
  }
  const githubUserId = raw.githubUserId;
  if (githubUserId !== undefined && (!label || !isCopilotGithubUserId(githubUserId) || raw.dropped || rawPresetId || raw.account
    || raw.credentialId !== undefined || keyVersion !== undefined)) {
    throw new AdeExpectedError("The saved GitHub account for this move is invalid. Start a new move.", "user");
  }
  if (!label) return null;
  const presetId = text(rawPresetId, 2_000);
  const snapshot = presetId ? normalizeHarnessPreset(raw.presetSnapshot) : null;
  const credentialId = text(raw.credentialId, 200);
  const rawAccount = raw.account && typeof raw.account === "object"
    ? raw.account as Record<string, unknown>
    : null;
  const accountId = rawAccount ? text(rawAccount.accountId, 200) : undefined;
  const account = rawAccount
    ? { email: text(rawAccount.email, 320) ?? null, ...(accountId ? { accountId } : {}) }
    : null;
  return {
    label,
    ...(raw.dropped === true ? { dropped: true } : {}),
    ...(presetId ? { presetId } : {}),
    ...(snapshot && snapshot.id === presetId ? { presetSnapshot: snapshot } : {}),
    ...(credentialId ? { credentialId } : {}),
    ...(keyVersion !== undefined ? { connectionKeyVersion: keyVersion } : {}),
    ...(githubUserId !== undefined ? { githubUserId } : {}),
    ...(account ? { account } : {}),
  };
}

/**
 * The line a moved chat shows before its first turn: which sign-in it uses on
 * this machine, and why when that is not the one it used before.
 */
export function crossMachineRouteNotice(args: {
  route: AgentChatCrossMachineRoute;
  fromMachine: string;
  /** The route's account (by its email) is signed in here; only read when the route has one. */
  accountKept: boolean;
  /** The account the chat uses here instead, when it has one. */
  accountHere: string | null;
  /** Why the kept route can't run here (the send gate's reason), or null. */
  blockedReason: string | null;
}): { message: string; warning: boolean } {
  const { route, fromMachine: from } = args;
  if (route.dropped) {
    return { message: `This chat used ${route.label} on ${from}. The move changed its model, so it uses this machine's own sign-in here.`, warning: true };
  }
  if (route.account && !args.accountKept) {
    const here = args.accountHere ? `the account ${args.accountHere}` : "this machine's own sign-in";
    return { message: `This chat used ${route.label} on ${from}. That account isn't signed in on this machine, so it uses ${here} here.`, warning: true };
  }
  if (args.blockedReason) {
    return { message: `This chat uses ${route.label}, as on ${from}, but it can't run on this machine yet: ${args.blockedReason}`, warning: true };
  }
  return { message: `Uses ${route.label} here, as on ${from}.`, warning: false };
}
