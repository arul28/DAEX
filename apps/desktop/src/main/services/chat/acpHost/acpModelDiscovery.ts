/**
 * Live model catalogs for the ACP providers (Qwen, Kimi, Grok, Devin, Antigravity).
 *
 * Every one of these providers decides its model list on its own server, per
 * account. ADE's curated rows for them are only the offline fallback: once the
 * provider has named its models, `modelRegistry` shows exactly that list (see
 * `hasLiveAcpModelCatalog`). This module is where the live list comes from
 * when no chat is open, and where it survives a restart.
 *
 * - **Sources.** A chat session's `session/new` reports the list as its
 *   `model` config option; the chat service hands it to
 *   `recordAcpSessionModelCatalog`. With no session, `warmAcpModelCatalog`
 *   asks the provider directly: Devin through `devin models list`, the others
 *   (Antigravity too) through a bare ACP `initialize` + `session/new`.
 *   Antigravity is read over ACP only: `agy acp` is Google's documented path
 *   for editors, while its headless `agy` commands are for scripting and CI
 *   (antigravity.google/docs/faq). The probe never sends a prompt, so it costs
 *   no quota, and it closes its session (`session/close`) and process.
 *   Closing does not delete, so agy's probes all reuse one saved session
 *   (`acpProbeSession.ts`; DAEX's import skips it, as it has no prompt).
 * - **Not on the passive read path.** A passive catalog read serves what is
 *   cached and, when the cache is older than the TTL, starts one background
 *   warm. Warms run one at a time, so a cold start spawns at most one CLI at
 *   once, and not in the first seconds of a launch (`launchQuiet.ts`).
 * - **A person's read waits.** A click on the provider's rail waits for a
 *   missing or old list (`refreshAcpModelCatalog`), so models appear right
 *   after a sign-in; the picker's Refresh asks again even when fresh. Both
 *   share the warm's spawn when one is already running.
 * - **A live session is the probe.** A chat that opened refreshed the cache, so
 *   a warm within the TTL finds it fresh and spawns nothing.
 * - **Persistence.** The last good list per provider lives in Electron
 *   `userData` (`acp-model-catalog-cache.json`), next to OpenCode's inventory
 *   cache. An old list is still served: the provider's last real answer beats
 *   the curated rows. It is only refreshed.
 */

import fs from "node:fs";
import path from "node:path";
import {
  createDynamicAcpModelDescriptor,
  getLiveAcpModelDescriptors,
  hasLiveAcpModelCatalog,
  mergeDynamicAcpModelDescriptors,
  modelRegistryGeneration,
  replaceDynamicAcpModelDescriptors,
  resolveAcpModelDescriptor,
  type AcpModelProviderGroup,
  type ModelDescriptor,
} from "../../../../shared/modelRegistry";
import type { Logger } from "../../logging/logger";
import { acpProbeConfigHome } from "../../ai/acpAuthProbe";
import { resolveAcpExecutable } from "../../ai/acpExecutables";
import { pinnedToolNotReadyError } from "../../ai/pinnedProviderTools";
import { prepareAcpProbeSpawnPlan } from "../../ai/acpProbeSpawnPlan";
import { mayAskProviderInBackground } from "../../tools/agentToolDemand";
import { ACP_HANDSHAKE_TIMEOUT_MS, createAcpConnection, initializeAcpConnection } from "./acpConnection";
import { ensureAcpProbeCwd, openAcpProbeSession } from "./acpProbeSession";
import { acpDialectFor } from "./acpDialects";
import { ACP_EFFORT_LADDER } from "./acpDialects/shared";
import { resolveAdeCacheFile } from "../../shared/adeCacheFile";
import { runAfterLaunchQuiet } from "../../shared/launchQuiet";
import { writeFileAtomicAsync } from "../../state/durableFile";
import { createFailureBackoff, type FailureBackoff } from "../../../../shared/failureBackoff";
import {
  ACP_METHOD,
  hasAcpSessionCapability,
  normalizeAcpConfigOptions,
} from "./acpProtocolTypes";

/** A list younger than this is fresh: no warm. */
const CATALOG_TTL_MS = 6 * 60 * 60_000;
/**
 * A failed warm is not retried on every read. Each failure in a row doubles
 * the wait, up to the catalog TTL: a provider that cannot sign in fails the
 * same way every time, and each attempt starts its CLI (Antigravity's opened
 * a keychain password dialog per start, every 5 minutes, all night).
 */
const RETRY_AFTER_FAILURE_MS = 5 * 60_000;
const PROBE_TIMEOUT_MS = 20_000;
/**
 * `initialize` waits as long as a chat's does: a cold start (an agent that
 * unpacks itself, a Windows virus scan of a fresh Node) took longer than 20 s
 * on real machines, and each such miss backed the list off for minutes.
 */
const PROBE_INITIALIZE_TIMEOUT_MS = ACP_HANDSHAKE_TIMEOUT_MS;
const CACHE_FILE_VERSION = 1;
/** A chat re-reporting the same list rewrites the file at most this often. */
const SESSION_REWRITE_MIN_MS = 30 * 60_000;

/** ADE's effort ladder, filtered to what an agent listed. */
export function acpAdvertisedReasoningTiers(values: readonly string[]): string[] {
  const offered = new Set(values.map((value) => value.trim().toLowerCase()));
  return ACP_EFFORT_LADDER.filter((tier) => offered.has(tier));
}

export type LiveAcpModelEntry = { id: string; name?: string | null };

/**
 * Turn a provider's live model list into registry rows.
 *
 * The effort option a session lists describes its current model only. So the
 * current model takes the listed efforts; any other model keeps what the
 * registry already holds for it (a curated row's researched tiers, or what it
 * had when it was current). A model with neither:
 * - Antigravity: no efforts (its models differ — an Orchestrator takes none —
 *   and `agy --effort` on such a model runs another model). Its dialect
 *   normally supplies `effortsByModel`, so this is the no-catalog fallback.
 * - Grok Build: wait for that model. Plans can fix the effort, and Max on
 *   a large-context beta says nothing about the other models in the list.
 * - Others: the session's listed efforts, the only evidence there is.
 *
 * `effortsByModel` is the exception that comes before all of that: a dialect
 * that reads each model's own levels from the entry call's model catalog
 * (Antigravity's `models.availableModels`) names every model at once, so no
 * model waits to be selected to get its picker. An empty list there is a known
 * answer ("this model takes no effort"), not a missing one.
 */
export function buildLiveAcpModelDescriptors(args: {
  provider: AcpModelProviderGroup;
  models: readonly LiveAcpModelEntry[];
  currentModelId?: string | null;
  advertisedEffortValues?: readonly string[];
  effortsByModel?: ReadonlyMap<string, readonly string[]>;
}): ModelDescriptor[] {
  const advertised = acpAdvertisedReasoningTiers(args.advertisedEffortValues ?? []);
  const seen = new Set<string>();
  const out: ModelDescriptor[] = [];
  for (const entry of args.models) {
    const modelId = entry.id.trim();
    if (!modelId || seen.has(modelId)) continue;
    seen.add(modelId);
    // Read before the merge replaces it.
    const learned = resolveAcpModelDescriptor(args.provider, modelId)?.reasoningTiers ?? [];
    const known = args.effortsByModel?.get(modelId);
    let reasoningTiers: string[];
    if (known) reasoningTiers = [...known];
    else if (modelId === args.currentModelId) reasoningTiers = advertised;
    else if (learned.length) reasoningTiers = [...learned];
    else reasoningTiers = args.provider === "antigravity" || args.provider === "grok" ? [] : advertised;
    const name = entry.name?.trim();
    const row = createDynamicAcpModelDescriptor(args.provider, modelId, {
      ...(name && name !== modelId ? { displayName: name } : {}),
      ...(reasoningTiers.length ? { reasoningTiers } : {}),
      ...(args.provider === "grok" && modelId === "grok-5-beta" ? { contextWindow: 256_000 } : {}),
      // These models accepted inline images in the ACP probes in grok.ts.
      ...(args.provider === "grok" && /^(?:grok-4\.6|grok-4\.7(?:-build-fast)?)$/.test(modelId)
        ? { capabilities: { vision: true } } : {}),
    });
    if (args.provider === "grok" && modelId === args.currentModelId && !reasoningTiers.length) {
      row.reasoningTiers = [];
    }
    out.push(row);
  }
  return out;
}

// ── Persistence ──────────────────────────────────────────────────────────────

type PersistedCatalog = { savedAt: number; models: ModelDescriptor[]; revision?: number };
type PersistedFile = { version: number; providers: Partial<Record<AcpModelProviderGroup, PersistedCatalog>> };

/**
 * A provider's saved list from before a change to how its rows are built is
 * dropped once, so the next read probes again. Antigravity 2: lists saved
 * earlier gave Claude and GPT-OSS the efforts of whichever model was current.
 * Antigravity 3: the list came from `agy models`, which named every model's
 * efforts. It now comes from `session/new` (ACP only); a revision 3 list is
 * kept, and its per-model efforts carry over into the next probe's rows.
 * Antigravity 4: each model's efforts come from the entry call's own catalog
 * (`models.availableModels`), so Claude Opus and Sonnet get their low/medium/
 * high pickers instead of none; a revision 3 list had them empty.
 * Grok 3: drop effort lists inferred from a different model.
 */
const CATALOG_REVISION: Partial<Record<AcpModelProviderGroup, number>> = { antigravity: 4, grok: 3 };
let fileMemo: PersistedFile | null = null;
let appliedFromDisk = false;

function cacheFilePath(): string {
  return resolveAdeCacheFile("acp-model-catalog-cache.json");
}

function isDescriptorFor(provider: AcpModelProviderGroup, value: unknown): value is ModelDescriptor {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === "string"
    && typeof record.displayName === "string"
    && typeof record.providerModelId === "string"
    && record.providerRoute === `${provider}-acp`
    && Boolean(record.capabilities && typeof record.capabilities === "object");
}

function parsePersistedFile(raw: string): PersistedFile {
  const empty: PersistedFile = { version: CACHE_FILE_VERSION, providers: {} };
  try {
    const parsed = JSON.parse(raw) as unknown;
    const record = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
    if (!record || record.version !== CACHE_FILE_VERSION || !record.providers || typeof record.providers !== "object") {
      return empty;
    }
    const providers: PersistedFile["providers"] = {};
    for (const [key, rawEntry] of Object.entries(record.providers as Record<string, unknown>)) {
      const provider = key as AcpModelProviderGroup;
      if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
      const entry = rawEntry as Record<string, unknown>;
      if (typeof entry.savedAt !== "number" || !Number.isFinite(entry.savedAt)) continue;
      if (!Array.isArray(entry.models)) continue;
      const revision = typeof entry.revision === "number" ? entry.revision : 1;
      if (revision < (CATALOG_REVISION[provider] ?? 1)) continue;
      const models = entry.models.filter((model): model is ModelDescriptor => isDescriptorFor(provider, model));
      if (models.length) providers[provider] = { savedAt: entry.savedAt, models, ...(revision > 1 ? { revision } : {}) };
    }
    return { version: CACHE_FILE_VERSION, providers };
  } catch {
    return empty;
  }
}

function readFile(): PersistedFile {
  if (fileMemo) return fileMemo;
  const empty: PersistedFile = { version: CACHE_FILE_VERSION, providers: {} };
  try {
    fileMemo = parsePersistedFile(fs.readFileSync(cacheFilePath(), "utf8"));
  } catch {
    fileMemo = empty;
  }
  return fileMemo;
}

async function readFileAsync(): Promise<PersistedFile> {
  if (fileMemo) return fileMemo;
  const empty: PersistedFile = { version: CACHE_FILE_VERSION, providers: {} };
  try {
    const parsed = parsePersistedFile(await fs.promises.readFile(cacheFilePath(), "utf8"));
    fileMemo ??= parsed;
  } catch {
    fileMemo ??= empty;
  }
  return fileMemo;
}

let pendingPersist: { filePath: string; payload: string } | null = null;
let persistLoop: Promise<void> | null = null;

function drainPersistQueue(): Promise<void> {
  if (persistLoop) return persistLoop;
  persistLoop = (async () => {
    while (pendingPersist) {
      const next = pendingPersist;
      pendingPersist = null;
      try {
        await fs.promises.mkdir(path.dirname(next.filePath), { recursive: true });
        await writeFileAtomicAsync(next.filePath, next.payload);
      } catch {
        // The in-memory registry already has the list; only the restart copy is lost.
      }
    }
  })().finally(() => {
    persistLoop = null;
    if (pendingPersist) void drainPersistQueue();
  });
  return persistLoop;
}

/**
 * `savedAt` is the age of the last COMPLETE list, and what the TTL counts
 * from. A partial update (a Devin session's families) keeps the age it had, so
 * the next complete probe still comes due.
 */
function persist(provider: AcpModelProviderGroup, models: ModelDescriptor[], savedAt = Date.now()): void {
  const current = readFile();
  const revision = CATALOG_REVISION[provider];
  const next: PersistedFile = {
    version: CACHE_FILE_VERSION,
    providers: { ...current.providers, [provider]: { savedAt, models, ...(revision ? { revision } : {}) } },
  };
  fileMemo = next;
  pendingPersist = { filePath: cacheFilePath(), payload: JSON.stringify(next) };
  void drainPersistQueue();
}

/** Wait for any queued async disk persistence to finish (for tests). */
export function flushPersistedAcpModelCatalogs(): Promise<void> {
  return pendingPersist ? drainPersistQueue() : (persistLoop ?? Promise.resolve());
}

/**
 * Put the persisted lists into the registry, once per process, for providers
 * that have no live list yet. Cheap after the first call.
 */
export function applyPersistedAcpModelCatalogs(): void {
  if (appliedFromDisk) return;
  appliedFromDisk = true;
  for (const [provider, entry] of Object.entries(readFile().providers) as Array<[AcpModelProviderGroup, PersistedCatalog]>) {
    if (!hasLiveAcpModelCatalog(provider)) replaceDynamicAcpModelDescriptors(provider, entry.models);
  }
}

/** Non-blocking counterpart to {@link applyPersistedAcpModelCatalogs} for async catalog reads. */
export async function applyPersistedAcpModelCatalogsAsync(): Promise<void> {
  if (appliedFromDisk) return;
  const loaded = await readFileAsync();
  if (appliedFromDisk) return;
  appliedFromDisk = true;
  for (const [provider, entry] of Object.entries(loaded.providers) as Array<[AcpModelProviderGroup, PersistedCatalog]>) {
    if (!hasLiveAcpModelCatalog(provider)) replaceDynamicAcpModelDescriptors(provider, entry.models);
  }
}

function signature(models: readonly ModelDescriptor[]): string {
  return JSON.stringify(models.map((model) => [model.id, model.displayName, model.reasoningTiers]));
}

/** The last report each provider's registry took, and the registry generation it left. */
const lastRecorded = new Map<AcpModelProviderGroup, { key: string; generation: number }>();

/**
 * Record what a chat session's agent reported, then persist it.
 *
 * A session's model option is the provider's complete list, so it replaces
 * what was there: a model the provider dropped, or one from another account,
 * leaves the picker. Devin is the exception: its sessions list model families
 * while `devin models list` lists the variants, so a Devin session is merged in
 * and does not count as a fresh complete list. An Antigravity chat's session
 * is what the probe would read, so it counts, and spares a probe session.
 */
export function recordAcpSessionModelCatalog(provider: AcpModelProviderGroup, descriptors: ModelDescriptor[]): void {
  if (!descriptors.length) return;
  applyPersistedAcpModelCatalogs();
  const saved = readFile().providers[provider];
  const partial = provider === "devin";
  const keepsAge = partial;
  // A resumed chat replays its history, and with it the same report thousands
  // of times in one burst; rebuilding the registry for each one froze a cloud
  // brain for 3 s (ADE-BRAIN-B9). A report is skipped only while the registry
  // is as this same report left it (a probe, a manifest or another chat's
  // report changes the generation) and the saved list would not be rewritten.
  const key = JSON.stringify(descriptors);
  const last = lastRecorded.get(provider);
  if (
    last?.key === key
    && last.generation === modelRegistryGeneration()
    && (keepsAge || (saved && Date.now() - saved.savedAt < SESSION_REWRITE_MIN_MS))
  ) return;
  if (partial) mergeDynamicAcpModelDescriptors(provider, descriptors);
  else replaceDynamicAcpModelDescriptors(provider, descriptors);
  lastRecorded.set(provider, { key, generation: modelRegistryGeneration() });
  const live = getLiveAcpModelDescriptors(provider);
  // An unchanged list is not written again: within 30 minutes of the last
  // complete list, and never for an update whose age does not move.
  if (saved && signature(saved.models) === signature(live) && (keepsAge || Date.now() - saved.savedAt < SESSION_REWRITE_MIN_MS)) return;
  persist(provider, live, keepsAge ? saved?.savedAt ?? 0 : Date.now());
}

/**
 * The provider's sign-in changed (signed out, or signed in again, possibly as
 * another account). Retire account-specific previews immediately. Other
 * providers retain their existing stale-while-refreshing behavior.
 */
export function markAcpModelCatalogStale(provider: AcpModelProviderGroup): void {
  // A discovery run that began before this belongs to the old sign-in: its
  // answer is dropped and no new request joins it (`runDiscovery`).
  signInGeneration.set(provider, acpCatalogSignInGeneration(provider) + 1);
  const saved = readFile().providers[provider];
  lastEmptyAt.delete(provider);
  lastRecorded.delete(provider);
  failureBackoff.delete(provider);
  if (provider === "grok" || provider === "antigravity") {
    replaceDynamicAcpModelDescriptors(provider, []);
    if (saved) persist(provider, [], 0);
  } else if (saved && saved.savedAt !== 0) persist(provider, saved.models, 0);
}

/** Replace a provider's list with a complete answer from the provider, and persist it. */
function recordProbedCatalog(provider: AcpModelProviderGroup, descriptors: ModelDescriptor[]): void {
  replaceDynamicAcpModelDescriptors(provider, descriptors);
  persist(provider, getLiveAcpModelDescriptors(provider));
}

// ── Discovery ────────────────────────────────────────────────────────────────

/** Spawn one ACP agent, open a session, read its model list, close. No prompt. */
async function probeAcpModels(provider: Exclude<AcpModelProviderGroup, "devin">, env: NodeJS.ProcessEnv): Promise<ModelDescriptor[]> {
  const dialect = acpDialectFor(provider);
  // A throwaway cwd: agents that keep a session record per cwd file the probe
  // away from every project.
  const cwd = await ensureAcpProbeCwd();
  // Discovery runs ADE's pinned copy once it is on this machine; it never
  // starts that download (a model list read must not fetch hundreds of MB).
  const executable = resolveAcpExecutable(provider, { env });
  if (executable.source === "fallback-command") throw pinnedToolNotReadyError(provider, dialect.displayName);
  const spawnPlan = await prepareAcpProbeSpawnPlan(provider, dialect.buildSpawnPlan({
    binaryPath: executable.path,
    ...(executable.args?.length ? { binaryArgs: executable.args } : {}),
    ...(executable.files ? { binaryFiles: executable.files } : {}),
    cwd,
    baseEnv: env,
    configHome: acpProbeConfigHome(provider, env),
  }));
  const connection = createAcpConnection({ dialect, spawnPlan });
  try {
    const init = await initializeAcpConnection({ connection, dialect, timeoutMs: PROBE_INITIALIZE_TIMEOUT_MS });
    const created = await openAcpProbeSession({
      connection,
      dialect,
      agentCapabilities: init.agentCapabilities,
      cwd,
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    const options = normalizeAcpConfigOptions(created?.configOptions);
    const modelOption = options.find((option) => option.id === (dialect.modelConfigOptionId ?? "model"));
    let models: LiveAcpModelEntry[] = (modelOption?.options ?? []).map((entry) => ({ id: entry.id, name: entry.name }));
    let currentModelId = typeof modelOption?.value === "string" ? modelOption.value : null;
    // The older `models` session field: every model variant with its own
    // effort levels (`claude-opus-5-5-high`), for an agent that lists models
    // there, and the per-model effort source for `dialect.modelEfforts`.
    const sessionModels = created?.models ?? null;
    const legacy = sessionModels as { availableModels?: unknown; currentModelId?: unknown } | null;
    if (!models.length && Array.isArray(legacy?.availableModels)) {
      models = legacy.availableModels.flatMap((entry) => {
        const row = entry as { modelId?: unknown; name?: unknown } | null;
        return row && typeof row.modelId === "string" && row.modelId.trim()
          ? [{ id: row.modelId, name: typeof row.name === "string" ? row.name : null }]
          : [];
      });
      currentModelId = typeof legacy?.currentModelId === "string" ? legacy.currentModelId : null;
    }
    // Every model's own effort levels, from the session's catalog (Antigravity
    // names them there because `thought_level` describes one model at a time).
    const effortsByModel = dialect.modelEfforts && models.length
      ? dialect.modelEfforts({ models: models.map((model) => model.id), sessionModels })
      : undefined;
    const effortConfigId = dialect.reasoningEffortOption?.configId;
    const effortOption = effortConfigId ? options.find((option) => option.id === effortConfigId) : undefined;
    const sessionId = typeof created?.sessionId === "string" ? created.sessionId : null;
    if (sessionId && hasAcpSessionCapability(init.agentCapabilities, "close")) {
      await connection.request(ACP_METHOD.sessionClose, { sessionId }, { timeoutMs: 5_000 }).catch(() => undefined);
    }
    return buildLiveAcpModelDescriptors({
      provider,
      models,
      currentModelId,
      advertisedEffortValues: (effortOption?.options ?? []).map((entry) => entry.id),
      ...(effortsByModel ? { effortsByModel } : {}),
    });
  } finally {
    connection.dispose("model discovery finished");
  }
}

async function discoverProviderModels(provider: AcpModelProviderGroup, env: NodeJS.ProcessEnv): Promise<ModelDescriptor[]> {
  if (provider === "devin") {
    // Loaded on use: this module sits under the chat service's import graph.
    const { discoverDevinModels } = await import("../../ai/devinModelsDiscovery");
    const executable = resolveAcpExecutable("devin", { env });
    if (executable.source === "fallback-command") throw pinnedToolNotReadyError("devin", "Devin");
    return discoverDevinModels({ binaryPath: executable.path });
  }
  return probeAcpModels(provider, env);
}

const inFlight = new Set<AcpModelProviderGroup>();
/** The discovery spawn running now, per provider. A warm and a refresh share it. */
const runningDiscovery = new Map<AcpModelProviderGroup, { generation: number; promise: Promise<boolean> }>();
/** Moves when a provider's sign-in changes (`markAcpModelCatalogStale`). */
const signInGeneration = new Map<AcpModelProviderGroup, number>();
export function acpCatalogSignInGeneration(provider: AcpModelProviderGroup): number {
  return signInGeneration.get(provider) ?? 0;
}
/** A discovery run is going that began under the current sign-in. */
function hasCurrentRun(provider: AcpModelProviderGroup): boolean {
  return runningDiscovery.get(provider)?.generation === acpCatalogSignInGeneration(provider);
}
const failureBackoff = new Map<AcpModelProviderGroup, FailureBackoff>();
function providerFailureBackoff(provider: AcpModelProviderGroup): FailureBackoff {
  let backoff = failureBackoff.get(provider);
  if (!backoff) {
    backoff = createFailureBackoff({ baseMs: RETRY_AFTER_FAILURE_MS, maxMs: CATALOG_TTL_MS });
    failureBackoff.set(provider, backoff);
  }
  return backoff;
}
/** A provider that answered with no model list (an Auto-only plan) is not asked again until the TTL. */
const lastEmptyAt = new Map<AcpModelProviderGroup, number>();
let queue: Promise<void> = Promise.resolve();

type DiscoveryOptions = { env?: NodeJS.ProcessEnv; logger?: Pick<Logger, "info" | "warn"> };

/** True when ADE's own copy of the provider is on this machine. Never downloads. */
function providerOnDisk(provider: AcpModelProviderGroup, options?: DiscoveryOptions): boolean {
  try {
    return resolveAcpExecutable(provider, { env: options?.env ?? process.env }).source !== "fallback-command";
  } catch (error) {
    options?.logger?.warn?.("ai.acp_model_discovery.resolve_failed", {
      provider,
      error: (error instanceof Error ? error.message : String(error)).slice(0, 300),
    });
    return false;
  }
}

/**
 * Ask the provider for its list once and record the answer. Joins a run that
 * is already going, so a warm and a refresh never start the CLI twice.
 * True when the provider named its models. Never throws.
 */
function runDiscovery(provider: AcpModelProviderGroup, options?: DiscoveryOptions): Promise<boolean> {
  // Requests under one sign-in share one run; a run from before a sign-in
  // change is not joined, so a Refresh after the change asks again.
  const generation = acpCatalogSignInGeneration(provider);
  const running = runningDiscovery.get(provider);
  if (running && running.generation === generation) return running.promise;
  const run = (async () => {
    try {
      const models = await discoverProviderModels(provider, options?.env ?? process.env);
      if (generation !== acpCatalogSignInGeneration(provider)) {
        // The sign-in changed while this run waited: its list may be the
        // previous account's, so it neither replaces the list nor clears the
        // old marker the change set.
        options?.logger?.info?.("ai.acp_model_discovery.superseded", { provider });
        return false;
      }
      if (!models.length) {
        // No list (an Auto-only plan with no model option, a signed-out CLI):
        // keep whatever is shown. Asking again every few minutes would start
        // the CLI and open a session each time for the same empty answer.
        lastEmptyAt.set(provider, Date.now());
        options?.logger?.warn?.("ai.acp_model_discovery.empty", { provider });
        return false;
      }
      recordProbedCatalog(provider, models);
      providerFailureBackoff(provider).reset();
      options?.logger?.info?.("ai.acp_model_discovery.ready", { provider, count: models.length });
      return true;
    } catch (error) {
      // A run from before a sign-in change does not back the new sign-in off.
      if (generation !== acpCatalogSignInGeneration(provider)) return false;
      const retryInMs = providerFailureBackoff(provider).recordFailure();
      options?.logger?.warn?.("ai.acp_model_discovery.failed", {
        provider,
        retryInMs,
        error: (error instanceof Error ? error.message : String(error)).slice(0, 300),
      });
      return false;
    }
  })().finally(() => {
    if (runningDiscovery.get(provider)?.promise === run) runningDiscovery.delete(provider);
  });
  runningDiscovery.set(provider, { generation, promise: run });
  return run;
}

/**
 * A person is looking at this provider's models (a click on its rail, the
 * picker's Refresh). Unlike a warm, it runs now, outside the launch-quiet
 * window and the one-at-a-time queue, and waits for the answer up to
 * `waitMs`; a slower answer still lands in the registry for the next read.
 *
 * Without `force` it asks only when a warm would: the list is missing or old
 * (a sign-in marks it old) and no failure or empty answer is backing it off.
 * With `force` (Refresh) it asks even then: the backoff keeps unattended
 * reads from starting the CLI over and over, not a person who asked.
 * Like a warm, it never downloads the provider. Never throws. True only when
 * the provider named its models now, so a caller knows a missing model is one
 * the account does not have, not one an old list misses.
 */
export async function refreshAcpModelCatalog(
  provider: AcpModelProviderGroup,
  options?: DiscoveryOptions & { waitMs?: number; force?: boolean },
): Promise<boolean> {
  await applyPersistedAcpModelCatalogsAsync();
  if (options?.force) {
    failureBackoff.delete(provider);
    lastEmptyAt.delete(provider);
  } else if (!hasCurrentRun(provider)) {
    const saved = (await readFileAsync()).providers[provider];
    if (saved && Date.now() - saved.savedAt < CATALOG_TTL_MS) return false;
    if (!providerFailureBackoff(provider).canAttempt()) return false;
    if (Date.now() - (lastEmptyAt.get(provider) ?? 0) < CATALOG_TTL_MS) return false;
  }
  if (!providerOnDisk(provider, options)) return false;
  const run = runDiscovery(provider, options);
  const waitMs = options?.waitMs ?? PROBE_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const listed = await Promise.race([
    run,
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), waitMs);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
  return listed;
}

/**
 * Refresh one provider's live list in the background when it is missing or
 * older than the TTL. Call for a signed-in provider. Only from ADE's copy
 * already on this machine: while it is not here yet (it downloads on first
 * use) this does nothing and counts no failure. Nor does it start a provider
 * this computer does not use (`mayAskProviderInBackground`). Never throws, never
 * blocks: the read that calls this serves the cache or the curated rows.
 */
export function warmAcpModelCatalog(
  provider: AcpModelProviderGroup,
  options?: DiscoveryOptions,
): void {
  if (!appliedFromDisk) {
    void applyPersistedAcpModelCatalogsAsync().then(() => {
      warmAcpModelCatalog(provider, options);
    });
    return;
  }
  const saved = readFile().providers[provider];
  if (saved && Date.now() - saved.savedAt < CATALOG_TTL_MS) return;
  if (inFlight.has(provider) || hasCurrentRun(provider)) return;
  if (!providerFailureBackoff(provider).canAttempt()) return;
  if (Date.now() - (lastEmptyAt.get(provider) ?? 0) < CATALOG_TTL_MS) return;
  if (!mayAskProviderInBackground(provider, options?.env)) return;
  // A model list read never downloads an agent; the curated rows stand in until it is here.
  if (!providerOnDisk(provider, options)) return;
  inFlight.add(provider);
  // One warm at a time, and none in the first seconds of a launch: each one
  // starts the provider's CLI (`launchQuiet.ts`).
  queue = queue.then(() => runAfterLaunchQuiet(async () => {
    // A chat or a refresh may have renewed the list while this warm waited its
    // turn, or failed or answered empty, which backs the provider off: check
    // again so a queued warm does not start the agent right after it.
    const latest = readFile().providers[provider];
    if (latest && Date.now() - latest.savedAt < CATALOG_TTL_MS) return;
    if (!hasCurrentRun(provider)) {
      if (!providerFailureBackoff(provider).canAttempt()) return;
      if (Date.now() - (lastEmptyAt.get(provider) ?? 0) < CATALOG_TTL_MS) return;
    }
    await runDiscovery(provider, options);
  })).finally(() => {
    inFlight.delete(provider);
  });
}
