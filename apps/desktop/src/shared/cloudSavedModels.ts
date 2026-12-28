import type { CloudAccountSignIn, CloudModelCatalog } from "./accountCloudLaunches";
import { apiModelMetadata, isOpenCodeApiConnectionProviderId, type ApiModelMetadata } from "./apiConnections";
import { readCloudMentionSnapshotModels, type CloudMentionSnapshot } from "./cloudMentionSnapshot";
import { MODEL_REGISTRY, decodeOpenCodeRegistryId, encodeOpenCodeRegistryId, getModelById, resolveProviderGroupForModel } from "./modelRegistry";
import type { AgentChatModelCatalogModel } from "./types/chat";

/**
 * The models of a DAEX Cloud computer that can't be asked, because it is
 * asleep or deleted.
 *
 * Before a computer rests it saves its model list with its `@` menu
 * (`cloudMentionSnapshot.ts`). That list is up to 250 KB, so a client reads it
 * in the compact form here (`GET /cloud/mentions/:machine?part=models`), and
 * merges it with the list DAEX Cloud has for every computer
 * (`GET /cloud/models`). The iPhone follows the same rules in Swift.
 */

/**
 * How the computer runs a model whose id does not say it: a model of a key
 * saved in DAEX (`claude:<key>:<model>`), or one that DAEX's registry lacks.
 */
export type CloudSavedModelRoute = {
  /** The saved key (`ModelDescriptor.credentialId`). Only its id: the key never leaves the computer. */
  c?: string;
  /** The provider that runs it (`ModelDescriptor.providerRoute`). */
  r?: string;
  /** The provider's own model id (`ModelDescriptor.providerModelId`). */
  m?: string;
};

/**
 * One model on the wire. Only its id when DAEX's own registry has the same
 * effort levels for it, else `[id, name, efforts]`, the efforts joined with
 * commas. A model that needs its route has it fourth; a client from before
 * the route reads the first three.
 */
export type CloudSavedModelCompact = string | [id: string, displayName: string, efforts: string, route?: CloudSavedModelRoute];

export type CloudSavedModelsCompact = {
  v: 1;
  /** When the computer saved the list, by its own clock. */
  savedAt: number;
  /** The computer may run more models than these. */
  truncated: boolean;
  /** The providers it asked for their models. Left out by an older computer. */
  asked?: string[];
  /**
   * By provider. OpenCode's models are one level deeper, by OpenCode's own
   * provider, and there `id` is OpenCode's own model id: `glm-5.4` under
   * `opencode-go` is `opencode/opencode-go/glm-5.4`, encoded as
   * `encodeOpenCodeRegistryId` does. Under `""` the ids are whole.
   */
  p: Record<string, CloudSavedModelCompact[] | Record<string, CloudSavedModelCompact[]>>;
};

export type CloudRestingModel = ApiModelMetadata & {
  id: string;
  /** The provider group: `claude`, `opencode`. */
  provider: string;
  /** OpenCode's own provider (`opencode-go`, `openrouter`). Null for a model that is not one of its own. */
  source: string | null;
  displayName: string;
  reasoningTiers: string[];
  /** The three below come from `CloudSavedModelRoute`. A pick without them would run in OpenCode, without the key. */
  credentialId?: string;
  providerRoute?: string;
  providerModelId?: string;
};

export type CloudSavedModels = Omit<CloudSavedModelsCompact, "v" | "p"> & { models: CloudRestingModel[] };

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value : undefined);

const openCodeSource = (provider: string, id: string): string | null =>
  provider === "opencode" ? decodeOpenCodeRegistryId(id)?.openCodeProviderId ?? null : null;

/** An OpenCode model's place on the wire. A key's own model (`opencode:<key>:<model>`) has no source, so its id stays whole. */
function openCodeWireId(id: string): { source: string; wireId: string } {
  const ref = decodeOpenCodeRegistryId(id);
  return ref && encodeOpenCodeRegistryId(ref.openCodeProviderId, ref.openCodeModelId) === id
    ? { source: ref.openCodeProviderId, wireId: ref.openCodeModelId }
    : { source: "", wireId: id };
}

/** The route of a model that `getModelById` can't describe. Null for every other model, so its row stays short. */
function wireRoute(model: AgentChatModelCatalogModel): CloudSavedModelRoute | null {
  const c = text(model.credentialId);
  if (!c && getModelById(model.id)) return null;
  const r = text(model.provider);
  const m = text(model.runtimeModelId);
  return c || r || m ? { ...(c ? { c } : {}), ...(r ? { r } : {}), ...(m ? { m } : {}) } : null;
}

/** A saved copy's models in the compact form. Null: the computer saved none (an older DAEX). */
export function compactCloudSavedModels(snapshot: Pick<CloudMentionSnapshot, "savedAt" | "models">): CloudSavedModelsCompact | null {
  if (!snapshot.models) return null;
  const { groups, truncated, asked } = snapshot.models;
  const registry = new Map(MODEL_REGISTRY.map((model) => [model.id, model]));
  const p = Object.create(null) as CloudSavedModelsCompact["p"];
  const seen = new Set<string>();
  for (const group of groups) {
    for (const provider of group.providers) {
      for (const model of provider.subsections.flatMap((subsection) => subsection.models)) {
        // A chat can't run a model that only Cursor's CLI has.
        if (seen.has(model.id) || model.cursorAvailability?.sdk === false) continue;
        seen.add(model.id);
        const efforts = (model.reasoningEfforts ?? []).map(({ effort }) => effort).join(",");
        const route = wireRoute(model);
        const row = (id: string): CloudSavedModelCompact => (route ? [id, model.displayName, efforts, route] : [id, model.displayName, efforts]);
        if (group.key === "opencode") {
          const { source, wireId } = openCodeWireId(model.id);
          const sources = (p.opencode ??= Object.create(null) as Record<string, CloudSavedModelCompact[]>) as Record<string, CloudSavedModelCompact[]>;
          (sources[source] ??= []).push(row(wireId));
          continue;
        }
        const known = registry.get(model.id);
        ((p[group.key] ??= []) as CloudSavedModelCompact[]).push(
          known && !route && known.displayName === model.displayName && (known.reasoningTiers ?? []).join(",") === efforts
            ? model.id
            : row(model.id),
        );
      }
    }
  }
  return { v: 1, savedAt: snapshot.savedAt, truncated, ...(asked ? { asked } : {}), p };
}

function expandModel(value: unknown, provider: string, source: string | null): CloudRestingModel[] {
  const [wireId, name, efforts, wire] = Array.isArray(value) ? value as unknown[] : [value];
  if (typeof wireId !== "string" || !wireId) return [];
  const id = source ? encodeOpenCodeRegistryId(source, wireId) : wireId;
  if (typeof name === "string" && name) {
    const route = record(wire);
    const [credentialId, providerRoute, providerModelId] = [text(route?.c), text(route?.r), text(route?.m)];
    return [{
      id,
      provider,
      source,
      displayName: name,
      reasoningTiers: typeof efforts === "string" && efforts ? efforts.split(",") : [],
      ...(credentialId ? { credentialId } : {}),
      ...(providerRoute ? { providerRoute } : {}),
      ...(providerModelId ? { providerModelId } : {}),
    }];
  }
  // A newer server can name a model that this build's registry does not have yet.
  const known = getModelById(id);
  return [{ id, provider, source, displayName: known?.displayName ?? id.slice(id.lastIndexOf("/") + 1), reasoningTiers: [...(known?.reasoningTiers ?? [])] }];
}

/**
 * A computer's saved models as rows, from the compact form or from the full
 * one: a server from before `part=models` answers the whole copy
 * (`{ savedAt, models: { groups } }`). Null when it is neither.
 */
export function expandCloudSavedModels(value: unknown): CloudSavedModels | null {
  const input = record(value);
  if (!input) return null;
  // Without a time, 0: every key the account saved then counts as newer than the list.
  const savedAt = typeof input.savedAt === "number" && Number.isFinite(input.savedAt) ? input.savedAt : 0;
  const providers = input.v === 1 ? record(input.p) : null;
  if (!providers) {
    const full = readCloudMentionSnapshotModels(input.groups ? input : input.models);
    return full ? expandCloudSavedModels(compactCloudSavedModels({ savedAt, models: full })) : null;
  }
  const models = Object.entries(providers).flatMap(([provider, entries]) => (Array.isArray(entries)
    ? entries.flatMap((entry) => expandModel(entry, provider, null))
    : Object.entries(record(entries) ?? {}).flatMap(([source, rows]) => (Array.isArray(rows) ? rows.flatMap((entry) => expandModel(entry, provider, source || null)) : []))));
  return {
    savedAt,
    truncated: input.truncated === true,
    ...(Array.isArray(input.asked) ? { asked: input.asked.filter((provider): provider is string => typeof provider === "string") } : {}),
    models,
  };
}

/** A row for a model that no list has: a chat's own model, or a preset's. */
function rowOfModelId(id: string): CloudRestingModel {
  const descriptor = getModelById(id);
  const provider = descriptor ? resolveProviderGroupForModel(descriptor) : id.split(/[/:]/, 1)[0]!;
  return {
    id,
    provider,
    source: openCodeSource(provider, id),
    displayName: descriptor?.displayName ?? id,
    reasoningTiers: [...(descriptor?.reasoningTiers ?? [])],
  };
}

/**
 * The models to offer for a chat whose computer can't be asked. For each
 * provider, and inside OpenCode for each of its own providers:
 *
 * 1. The saved list has rows: those.
 * 2. It has none: DAEX Cloud's rows (`GET /cloud/models`).
 * 3. The computer did not ask that provider, or its list was cut: both.
 * 4. The account saved a sign-in for that provider after the list: both.
 * 5. The chat's own model and its presets' models are always there.
 *
 * Never save the result as the computer's list: it is not what the computer said.
 */
export function mergeCloudRestingModels(args: {
  /** `expandCloudSavedModels`. Null: the computer saved no list, or it is not here yet. */
  saved: CloudSavedModels | null;
  catalog: Pick<CloudModelCatalog, "providers"> | null;
  /** `GET /cloud/sign-ins`. */
  signIns?: ReadonlyArray<Pick<CloudAccountSignIn, "providers" | "saved" | "savedAt">>;
  currentModelId: string | null;
  presetModelIds?: readonly string[];
}): CloudRestingModel[] {
  const { saved } = args;
  const cloudRows = (args.catalog?.providers ?? []).flatMap(({ provider, models }) => models.map((model): CloudRestingModel => ({
    id: model.id,
    provider,
    source: openCodeSource(provider, model.id),
    displayName: model.displayName,
    reasoningTiers: model.reasoningTiers,
    ...apiModelMetadata(model),
  })));

  // By provider, then by source: a provider's rows stay together, in DAEX Cloud's order.
  const slots = new Map<string, Map<string | null, { saved: CloudRestingModel[]; cloud: CloudRestingModel[] }>>();
  const slotOf = ({ provider, source }: CloudRestingModel) => {
    const sources = slots.get(provider) ?? new Map<string | null, { saved: CloudRestingModel[]; cloud: CloudRestingModel[] }>();
    slots.set(provider, sources);
    const slot = sources.get(source) ?? { saved: [], cloud: [] };
    sources.set(source, slot);
    return slot;
  };
  for (const row of cloudRows) slotOf(row).cloud.push(row);
  for (const row of saved?.models ?? []) {
    // A sleeping computer cannot tell us about a renamed or revoked key.
    if (args.catalog && isOpenCodeApiConnectionProviderId(row.source)) continue;
    slotOf(row).saved.push(row);
  }

  const savedMayLackSome = (provider: string): boolean => !saved
    || saved.truncated
    || !saved.asked?.includes(provider)
    || (args.signIns ?? []).some((signIn) => signIn.saved && signIn.savedAt != null && signIn.savedAt > saved.savedAt && signIn.providers.includes(provider));

  const merged = new Map<string, CloudRestingModel>();
  const add = (row: CloudRestingModel): void => {
    if (!merged.has(row.id)) merged.set(row.id, row);
  };
  for (const [provider, sources] of slots) {
    const both = savedMayLackSome(provider);
    for (const slot of sources.values()) {
      slot.saved.forEach(add);
      if (both || !slot.saved.length) slot.cloud.forEach(add);
    }
  }
  for (const id of [args.currentModelId, ...(args.presetModelIds ?? [])]) {
    // An alias of a listed model is that model.
    if (!id || merged.has(id) || merged.has(getModelById(id)?.id ?? id)) continue;
    add(cloudRows.find((row) => row.id === id) ?? rowOfModelId(id));
  }
  return [...merged.values()];
}
