import { ADE_FREE_MODELS, adeFreeModelById, callerKnowsAdeFreeModel } from "../../../desktop/src/shared/adeFreeModels";
import { freeModelEntry, getFreeModelDefaultIds, pickFreeDefaultModelId } from "../../../desktop/src/shared/freeModels";
import { modelOnlyRunsInOpenCode } from "../../../desktop/src/shared/harnessRoutes";
import { needsCloudConsoleKey } from "../../../desktop/src/shared/cloudConnectionRoute";
import {
  CLOUD_PREVIEW_MODELS,
  FREE_MODEL_FALLBACK_DEFAULT_ID,
  MODEL_PROVIDER_GROUPS,
  createDynamicOpenCodeModelDescriptor,
  encodeOpenCodeRegistryId,
  getDefaultModelDescriptor,
  getModelById,
  listModelDescriptorsForProvider,
  modelSupportsFastMode,
  type ModelDescriptor,
} from "../../../desktop/src/shared/modelRegistry";
import { readNewestSnapshot } from "../modelRegistry";
import { cloudConnectionModels } from "./apiConnections";
import { CLOUD_MODEL_ID, CLOUD_KNOWN_FREE_MODELS_QUERY, CLOUD_MODELS_FREE_QUERY, CLOUD_REMOTE_SIGN_IN, type CloudCatalogModel, type CloudCatalogProvider, type CloudModelCatalog } from "./contract";
import { offeredFreeModels } from "./freeModels";
import { readFreeConsent, yesNamesOtherProviders } from "./freeModelsConsent";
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
 * computer. Copilot and OpenCode Zen/Go also use daily listings below.
 * The list is for choosing a starting model. Only the target runtime can
 * report which restricted models and settings a provider account can use.
 *
 * OpenCode's group also lists the free models (`free` names their Free page
 * group and tag): the ADE Free Models, and OpenCode Zen's free tier as the
 * newest models.dev snapshot has it (Zen's free models come and go, so the
 * bundled list can't hold them). A model OpenCode stopped selling is in
 * neither: the snapshot's `listings` hold only the live ones, with the names
 * and effort levels a running OpenCode shows. Only a client that asks with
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
  return versionTag(JSON.stringify(providers));
}

function versionTag(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** A live listing from the models.dev registry snapshot. */
type SnapshotModel = { id: string; name?: string; efforts?: string[] };
type SnapshotListings = { go: SnapshotModel[]; zen: SnapshotModel[]; copilot: SnapshotModel[] };

function openCodeDescriptors(source: "opencode-go" | "opencode", models: readonly SnapshotModel[]): ModelDescriptor[] {
  return models.flatMap((model) => {
    const known = getModelById(encodeOpenCodeRegistryId(source, model.id));
    if (!known || known.deprecated) return [];
    return [model.name
      ? createDynamicOpenCodeModelDescriptor("", {
        openCodeProviderId: source,
        openCodeModelId: model.id,
        displayName: model.name,
        reasoningTiers: model.efforts ?? [],
      })
      : known];
  });
}

const isFreeZenModel = (model: SnapshotModel): boolean => modelOnlyRunsInOpenCode("opencode", model.id);

/**
 * Paid / subscription OpenCode models from the newest models.dev snapshot:
 * OpenCode Go (`opencode-go/*`) and paid OpenCode Zen (`opencode/*`, non-free).
 * Go always requires a Console key, even for model IDs ending in `-free`.
 * Listing a model does not establish the person's access to either plan.
 * The catalog describes both plans before a computer exists. Launch still
 * requires an explicit, eligible Console key and model for that plan. A
 * `-fast` model stays a row of its own, as a running OpenCode lists it.
 */
function openCodePaidDescriptors({ go, zen }: SnapshotListings): ModelDescriptor[] {
  return [
    ...openCodeDescriptors("opencode-go", go),
    ...openCodeDescriptors("opencode", zen.filter((model) => !isFreeZenModel(model))),
  ];
}

/**
 * The free models OpenCode's group adds: the ADE Free Models first, then
 * Zen's free ones from the snapshot, or ADE's own fallback free model when the
 * snapshot has none of them.
 */
function freeDescriptors({ zen }: SnapshotListings, withAdeFree: boolean): ModelDescriptor[] {
  const byId = (id: string): ModelDescriptor[] => {
    const descriptor = getModelById(id);
    return descriptor && !descriptor.deprecated ? [descriptor] : [];
  };
  const zenFree = openCodeDescriptors("opencode", zen.filter(isFreeZenModel));
  return [
    ...(withAdeFree ? ADE_FREE_MODELS.flatMap((model) => byId(model.id)) : []),
    ...(zenFree.length ? zenFree : byId(FREE_MODEL_FALLBACK_DEFAULT_ID)),
  ];
}

/**
 * Which free rows a list carries: `none` (an app that doesn't know them, the
 * list it always had), `zen` (OpenCode Zen's free models), `all` (Zen's and
 * the DAEX Free Models).
 */
type FreeRows = "none" | "zen" | "all";

function buildCatalog(listings: SnapshotListings, freeRows: FreeRows): CloudModelCatalog {
  const providers: CloudCatalogProvider[] = [];
  for (const provider of MODEL_PROVIDER_GROUPS) {
    const row = CLOUD_REMOTE_SIGN_IN.find((entry) => entry.provider === provider);
    if (!row) continue;
    // Only live listings below can introduce Console models, even on a warm worker.
    const bundled = (descriptor: ModelDescriptor) => !descriptor.deprecated && !isLocal(descriptor)
      && !needsCloudConsoleKey(provider, descriptor.id);
    const descriptors = listModelDescriptorsForProvider(provider).filter(bundled);
    const fallback = getDefaultModelDescriptor(provider);
    const usableFallback = fallback && bundled(fallback) ? fallback : null;
    // A provider whose list is its CLI's (such as Droid) still offers its starting model.
    if (usableFallback && !descriptors.some((descriptor) => descriptor.id === usableFallback.id)) descriptors.unshift(usableFallback);
    if (provider === "opencode") {
      for (const descriptor of openCodePaidDescriptors(listings)) {
        if (!descriptors.some((entry) => entry.id === descriptor.id)) descriptors.push(descriptor);
      }
      if (freeRows !== "none") {
        for (const descriptor of freeDescriptors(listings, freeRows === "all")) {
          if (!descriptors.some((entry) => entry.id === descriptor.id)) descriptors.push(descriptor);
        }
      }
    }
    const models = descriptors.map((descriptor) => modelOf(descriptor, freeRows !== "none"));
    for (const preview of CLOUD_PREVIEW_MODELS) {
      if (preview.provider !== provider || models.some((entry) => entry.id === preview.model.id)) continue;
      models.push({
        ...modelOf(preview.model, false),
        displayName: `${preview.model.displayName} · Access checked after sign-in`,
      });
    }
    if (provider === "copilot") {
      const seen = new Set(models.map((entry) => entry.id.toLowerCase()));
      for (const item of listings.copilot) {
        const slug = item.id.trim();
        if (!slug) continue;
        const id = `github-copilot/${slug}`;
        const key = id.toLowerCase();
        if (!CLOUD_MODEL_ID.test(id) || seen.has(key)) continue;
        seen.add(key);
        models.push({
          id,
          displayName: item.name?.trim() || slug,
          // Only the signed-in SDK can confirm which efforts this model accepts.
          // A new host cannot validate the public listing's tiers on first send.
          reasoningTiers: [],
          defaultReasoningEffort: null,
          fast: false,
        });
      }
    }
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

/** OpenCode Go, OpenCode Zen and GitHub Copilot live models in the newest models.dev snapshot, or null when it can't be read. */
async function snapshotListings(env: CloudDb): Promise<SnapshotListings | null> {
  try {
    const snapshot = await readNewestSnapshot(env.DB);
    // Prices include retired models. A missing channel has no verified listings.
    const modelsOf = (channel: "opencode-go" | "opencode" | "github-copilot"): SnapshotModel[] =>
      Object.entries(snapshot?.listings?.[channel] ?? {}).map(([id, { name, efforts }]) => ({ id, name, efforts }));
    return { go: modelsOf("opencode-go"), zen: modelsOf("opencode"), copilot: modelsOf("github-copilot") };
  } catch (error) {
    reportCloudFailure("cloud.models.snapshot_unreadable", { message: error instanceof Error ? error.message : "unknown" });
    return null;
  }
}

export async function cloudModelCatalog(env: CloudDb, freeRows: FreeRows, now = Date.now()): Promise<CloudModelCatalog> {
  if (!built || now >= built.until) {
    const snapshot = await snapshotListings(env);
    const listings = snapshot ?? { go: [], zen: [], copilot: [] };
    built = {
      catalogs: { none: buildCatalog(listings, "none"), zen: buildCatalog(listings, "zen"), all: buildCatalog(listings, "all") },
      until: now + (snapshot ? CATALOG_TTL_MS : CATALOG_RETRY_MS),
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
  const [options, custom] = await Promise.all([
    knowsFree ? freeRowsFor(env, userId) : { freeRows: "none" as const, offered: NONE_OFFERED },
    cloudConnectionModels(request, env),
  ]);
  const catalog = withKnownFreeModels(await cloudModelCatalog(env, options.freeRows), query.get(CLOUD_KNOWN_FREE_MODELS_QUERY), options.offered);
  if (!custom.length) return json(catalog);
  // Never mutate the catalog cached across accounts.
  const providers = catalog.providers.map(entry => entry.provider === "opencode"
    ? { ...entry, models: [...custom, ...entry.models] }
    : entry);
  const version = versionTag(catalog.version + JSON.stringify(custom.map(m => [m.id, m.displayName])));
  return json({ providers, version });
}

const NONE_OFFERED: ReadonlySet<string> = new Set();

/**
 * Zen's free rows always, and the DAEX Free Models while their switch
 * reaches the account. A switch that can't be read lists no DAEX Free Models:
 * the list still answers, with nothing the server would then refuse.
 */
async function freeRowsFor(env: GravityEnv, userId: string): Promise<{ freeRows: FreeRows; offered: ReadonlySet<string> }> {
  try {
    const now = Date.now();
    const [settings, consent] = await Promise.all([
      readCloudSettings(env),
      readFreeConsent(env, userId),
    ]);
    if (!(await inferenceReaches(env, userId, await inferenceSwitch(env, settings)))) return { freeRows: "zen", offered: NONE_OFFERED };
    // Keep paid-only upgrade descriptors in `/cloud/models` so Web/iOS can render `upgradeModelIds`
    // ("Included with Plus"); runnable lists (`/cloud/account` `modelIds` and `/cloud/free-models/v1/models`)
    // enforce the account's plan. Legacy v1 consent still withholds other-provider models.
    const allowOtherProviders = consent?.consent !== "granted" || yesNamesOtherProviders(consent);
    return {
      freeRows: "all",
      offered: new Set((await offeredFreeModels(env, userId, settings, now, undefined, { paidAccount: true, allowOtherProviders })).map((model) => model.alias)),
    };
  } catch (error) {
    reportCloudFailure("cloud.models.free_switch_unreadable", { message: error instanceof Error ? error.message : "unknown" });
    return { freeRows: "zen", offered: NONE_OFFERED };
  }
}
