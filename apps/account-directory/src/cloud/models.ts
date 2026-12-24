import { ADE_FREE_MODELS, adeFreeModelById, callerKnowsAdeFreeModel } from "../../../desktop/src/shared/adeFreeModels";
import { freeModelEntry, getFreeModelDefaultIds, pickFreeDefaultModelId } from "../../../desktop/src/shared/freeModels";
import { modelOnlyRunsInOpenCode } from "../../../desktop/src/shared/harnessRoutes";
import {
  FREE_MODEL_FALLBACK_DEFAULT_ID,
  MODEL_PROVIDER_GROUPS,
  encodeOpenCodeRegistryId,
  getDefaultModelDescriptor,
  getModelById,
  listModelDescriptorsForProvider,
  modelSupportsFastMode,
  type ModelDescriptor,
} from "../../../desktop/src/shared/modelRegistry";
import { readNewestSnapshot } from "../modelRegistry";
import { CLOUD_KNOWN_FREE_MODELS_QUERY, CLOUD_MODELS_FREE_QUERY, CLOUD_REMOTE_SIGN_IN, type CloudCatalogModel, type CloudCatalogProvider, type CloudModelCatalog } from "./contract";
import { offeredFreeModels } from "./freeModels";
import type { GravityEnv } from "./gravity";
import { readCloudSettings } from "./settings";
import { inferenceReaches, inferenceSwitch } from "./sponsoredSwitch";
import { fail, json } from "./http";
import { reportCloudFailure, type CloudDb } from "./store";

/**
 * Models per provider for a client with no computer (`GET /cloud/models`):
 * the web and the phone show a model picker before any ADE Cloud computer
 * exists. The list is ADE's own (the desktop's `MODEL_REGISTRY` and its
 * bundled manifest, the offline list every picker starts from), bundled
 * into this Worker, so it moves with each deploy and never reads a
 * computer. Providers that list their models only once their CLI runs
 * (Pi, and more models for some others) show what ADE knows.
 *
 * OpenCode's group also lists the free models (`free` names their Free page
 * group and tag): the ADE Free Models, and OpenCode Zen's free tier as the
 * newest models.dev snapshot has it (Zen's free models come and go, so the
 * bundled list can't hold them). Only a client that asks with
 * `?freeModels=1` (`CLOUD_MODELS_FREE_QUERY`) gets free rows: an app released
 * before them gets the list it always had, with nothing it can't run. Of
 * those, the DAEX Free Models rows come only while their switch reaches the
 * account, and only the ones the client names (`CLOUD_KNOWN_FREE_MODELS_QUERY`); a client still shows them only when the account state has `freeModels`.
 * Free rows need no sign-in: Zen's need no key, and ADE Free Models run on
 * the account's own sign-in.
 */

/** A model that runs on the person's own machine (Ollama, LM Studio): never on an ADE Cloud computer. */
const isLocal = (descriptor: ModelDescriptor): boolean =>
  descriptor.family === "ollama" || descriptor.family === "lmstudio" || descriptor.authTypes.includes("local");

function modelOf(descriptor: ModelDescriptor, marksFree: boolean): CloudCatalogModel {
  const free = marksFree ? freeModelEntry({ id: descriptor.id }) : null;
  return {
    id: descriptor.id,
    displayName: descriptor.displayName,
    reasoningTiers: [...(descriptor.reasoningTiers ?? [])],
    defaultReasoningEffort: descriptor.defaultReasoningEffort ?? null,
    fast: modelSupportsFastMode(descriptor),
    ...(free ? { free: { source: free.source, badge: free.badge } } : {}),
  };
}

/** A short stable tag of the list, so a client can tell it changed. */
function versionOf(providers: CloudCatalogProvider[]): string {
  const text = JSON.stringify(providers);
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * Paid / subscription OpenCode models from the newest models.dev snapshot:
 * OpenCode Go (`opencode-go/*`) and paid OpenCode Zen (`opencode/*`, non-free).
 * Carried `opencode.ai` logins run both on DAEX Cloud computers, so web,
 * desktop and iPhone pickers can offer them before any computer exists.
 */
function openCodePaidDescriptors(openCodeGoIds: readonly string[], zenModelIds: readonly string[]): ModelDescriptor[] {
  const ids = [
    ...openCodeGoIds.map((id) => encodeOpenCodeRegistryId("opencode-go", id)),
    ...zenModelIds
      .filter((id) => !modelOnlyRunsInOpenCode("opencode", id))
      .map((id) => encodeOpenCodeRegistryId("opencode", id)),
  ];
  return [...new Set(ids)].flatMap((id) => {
    const descriptor = getModelById(id);
    return descriptor && !descriptor.deprecated && !isLocal(descriptor) ? [descriptor] : [];
  });
}

/**
 * The free models OpenCode's group adds: the ADE Free Models first, then
 * Zen's free ones from the snapshot's OpenCode Zen prices, and ADE's own
 * fallback free model when the snapshot has none of them.
 */
function freeDescriptors(zenModelIds: readonly string[], withAdeFree: boolean): ModelDescriptor[] {
  const ids = [
    ...(withAdeFree ? ADE_FREE_MODELS.map((model) => model.id) : []),
    ...zenModelIds.filter((id) => modelOnlyRunsInOpenCode("opencode", id)).map((id) => encodeOpenCodeRegistryId("opencode", id)),
    FREE_MODEL_FALLBACK_DEFAULT_ID,
  ];
  return [...new Set(ids)].flatMap((id) => {
    const descriptor = getModelById(id);
    return descriptor && !descriptor.deprecated ? [descriptor] : [];
  });
}

/**
 * Which free rows a list carries: `none` (an app that doesn't know them, the
 * list it always had), `zen` (OpenCode Zen's free models), `all` (Zen's and
 * the DAEX Free Models).
 */
type FreeRows = "none" | "zen" | "all";

function buildCatalog(openCodeGoIds: readonly string[], zenModelIds: readonly string[], freeRows: FreeRows): CloudModelCatalog {
  const providers: CloudCatalogProvider[] = [];
  for (const provider of MODEL_PROVIDER_GROUPS) {
    const row = CLOUD_REMOTE_SIGN_IN.find((entry) => entry.provider === provider);
    if (!row) continue;
    const descriptors = listModelDescriptorsForProvider(provider).filter((descriptor) => !descriptor.deprecated && !isLocal(descriptor));
    const fallback = getDefaultModelDescriptor(provider);
    const usableFallback = fallback && !isLocal(fallback) ? fallback : null;
    // A provider whose list is its CLI's (Cursor, Droid) still offers the model a chat there starts with.
    if (usableFallback && !descriptors.some((descriptor) => descriptor.id === usableFallback.id)) descriptors.unshift(usableFallback);
    if (provider === "opencode") {
      for (const descriptor of openCodePaidDescriptors(openCodeGoIds, zenModelIds)) {
        if (!descriptors.some((entry) => entry.id === descriptor.id)) descriptors.push(descriptor);
      }
      if (freeRows !== "none") {
        for (const descriptor of freeDescriptors(zenModelIds, freeRows === "all")) {
          if (!descriptors.some((entry) => entry.id === descriptor.id)) descriptors.push(descriptor);
        }
      }
    }
    const models = descriptors.map((descriptor) => modelOf(descriptor, freeRows !== "none"));
    providers.push({
      provider,
      label: row.label,
      remoteSignIn: row.remoteSignIn,
      // Never an ad-supported model: a person picks those themselves (`pickFreeDefaultModelId`).
      defaultModelId: usableFallback?.id
        ?? pickFreeDefaultModelId(models.filter((model) => model.free).map((model) => model.id), getFreeModelDefaultIds())
        ?? models.find((model) => !model.free)?.id
        ?? null,
      models,
    });
  }
  return { version: versionOf(providers), providers };
}

/** Rebuilt at most this often per Worker isolate: the bundled list moves with a deploy, Zen's free list with the daily snapshot. */
const CATALOG_TTL_MS = 10 * 60_000;
/** After a snapshot that can't be read, the next try. */
const CATALOG_RETRY_MS = 60_000;
let built: { catalogs: Record<FreeRows, CloudModelCatalog>; until: number } | null = null;

/** Clears the in-isolate catalog cache (for tests). */
export function resetCloudModelCatalogCache(): void {
  built = null;
}

/** OpenCode Go and OpenCode Zen model ids in the newest models.dev snapshot, or null when it can't be read. */
async function openCodeSnapshotIds(env: CloudDb): Promise<{ go: string[]; zen: string[] } | null> {
  try {
    const snapshot = await readNewestSnapshot(env.DB);
    return snapshot
      ? {
          go: Object.keys(snapshot.prices["opencode-go"] ?? {}),
          zen: Object.keys(snapshot.prices.opencode ?? {}),
        }
      : { go: [], zen: [] };
  } catch (error) {
    reportCloudFailure("cloud.models.snapshot_unreadable", { message: error instanceof Error ? error.message : "unknown" });
    return null;
  }
}

export async function cloudModelCatalog(env: CloudDb, freeRows: FreeRows, now = Date.now()): Promise<CloudModelCatalog> {
  if (!built || now >= built.until) {
    const snap = await openCodeSnapshotIds(env);
    const go = snap?.go ?? [];
    const zen = snap?.zen ?? [];
    built = {
      catalogs: { none: buildCatalog(go, zen, "none"), zen: buildCatalog(go, zen, "zen"), all: buildCatalog(go, zen, "all") },
      until: now + (snap ? CATALOG_TTL_MS : CATALOG_RETRY_MS),
    };
  }
  return built.catalogs[freeRows];
}

/**
 * The list without the DAEX Free Models the account isn't offered (`offered`),
 * or the client doesn't know: it would show one as any other model, with no
 * consent step.
 */
function withKnownFreeModels(catalog: CloudModelCatalog, knownAliases: string | null, offered: ReadonlySet<string>): CloudModelCatalog {
  const known = (model: CloudCatalogModel): boolean => {
    const free = adeFreeModelById(model.id);
    return !free || (offered.has(free.alias) && callerKnowsAdeFreeModel(free, knownAliases));
  };
  if (catalog.providers.every((provider) => provider.models.every(known))) return catalog;
  const providers = catalog.providers.map((provider) => ({ ...provider, models: provider.models.filter(known) }));
  return { version: versionOf(providers), providers };
}

/** `GET /cloud/models`: free rows only for a client that knows them, DAEX Free Models only where their switch reaches. */
export async function handleCloudModels(request: Request, env: GravityEnv, userId: string): Promise<Response> {
  if (request.method !== "GET") return fail("not_found", "DAEX Cloud has no such route.", 404);
  const query = new URL(request.url).searchParams;
  const knowsFree = query.get(CLOUD_MODELS_FREE_QUERY) === "1";
  const { freeRows, offered } = knowsFree ? await freeRowsFor(env, userId) : { freeRows: "none" as const, offered: NONE_OFFERED };
  return json(withKnownFreeModels(await cloudModelCatalog(env, freeRows), query.get(CLOUD_KNOWN_FREE_MODELS_QUERY), offered));
}

const NONE_OFFERED: ReadonlySet<string> = new Set();

/**
 * Zen's free rows always, and the DAEX Free Models while their switch
 * reaches the account. A switch that can't be read lists no DAEX Free Models:
 * the list still answers, with nothing the server would then refuse.
 */
async function freeRowsFor(env: GravityEnv, userId: string): Promise<{ freeRows: FreeRows; offered: ReadonlySet<string> }> {
  try {
    const settings = await readCloudSettings(env);
    if (!(await inferenceReaches(env, userId, await inferenceSwitch(env, settings)))) return { freeRows: "zen", offered: NONE_OFFERED };
    return { freeRows: "all", offered: new Set((await offeredFreeModels(env, userId, settings, Date.now())).map((model) => model.alias)) };
  } catch (error) {
    reportCloudFailure("cloud.models.free_switch_unreadable", { message: error instanceof Error ? error.message : "unknown" });
    return { freeRows: "zen", offered: NONE_OFFERED };
  }
}
