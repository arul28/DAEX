import { useEffect, useSyncExternalStore } from "react";
import type { CloudModelCatalog } from "../../shared/accountCloudLaunches";
import { connectionModelName, hasTestedApiKey, type ApiConnection } from "../../shared/apiConnections";
import { encodeOpenCodeRegistryId, listCuratedModelDescriptors } from "../../shared/modelRegistry";
import { whereAllowsMachine } from "../../shared/whereScope";
import { savedPlanNow } from "../lib/providerPlanSwitch";
import { rememberAccountModels } from "../components/shared/ModelPicker/modelCatalog";
import { clearAccountModelDescriptors } from "../components/shared/ModelPicker/runtimeCatalogCache";
import { isAdeAvailable } from "../lib/adeAvailability";
import { BRAND } from "../../shared/brand";
import { accountReadStamp, accountScopedKey, isAccountReadCurrent } from "./accountScopedStorage";
import { registerAccountOwnedCache, useAccountOwnedDropEpoch } from "./accountOwnedCaches";
import { isWebClientMode } from "../lib/webClientMode";

/**
 * The model list for a chat on ADE Cloud before any computer exists
 * (`GET /cloud/models?freeModels=1`). Account-specific rows include shared
 * API connections and DAEX Free Models. Keep the person's last pick too.
 */

type CatalogState = { catalog: CloudModelCatalog | null; error: string | null; loading: boolean };

let reloadAfterRead: "always" | readonly ApiConnection[] | null = null;
let state: CatalogState = { catalog: null, error: null, loading: false };
const listeners = new Set<() => void>();

function set(next: CatalogState): void {
  state = next;
  for (const listener of listeners) listener();
}

registerAccountOwnedCache("cloud: model catalog", () => {
  reloadAfterRead = null;
  clearAccountModelDescriptors();
  set({ catalog: null, error: null, loading: false });
});

/** ADE Web reads the account server itself; the desktop asks its main process, which holds the account sign-in. */
function catalogReader(): (() => Promise<CloudModelCatalog | null>) | null {
  if (typeof window === "undefined") return null;
  const web = window.ade?.cloudLaunches?.models;
  if (isAdeAvailable(web)) return web;
  const desktop = window.ade?.cloud?.modelCatalog;
  return isAdeAvailable(desktop) ? desktop : null;
}

// A different device can edit these rows. Compare with the actual catalog,
// which can predate even the first visit to Providers in this window.
function matchesConnections(catalog: CloudModelCatalog, rows: readonly ApiConnection[]): boolean {
  const models = catalog.providers.find(p => p.provider === "opencode")?.models ?? [];
  const cached = new Map(models.filter(m => m.id.startsWith("opencode/daex-")).map(m => [m.id, m]));
  for (const row of rows) {
    if (row.openCodeConsole || !whereAllowsMachine(row.where, null, true) || (row.harnesses && !row.harnesses.includes("opencode"))) continue;
    for (const model of row.models) {
      const id = encodeOpenCodeRegistryId("daex-" + row.id, model);
      const item = cached.get(id);
      if (!item || item.displayName !== connectionModelName(row, model) || item.apiConnectionName !== row.name
        || !!item.apiKeyTested !== hasTestedApiKey(row)) return false;
      cached.delete(id);
    }
  }
  return cached.size === 0;
}

/** Compare after a concurrent read settles. A local write always forces a fresh read. */
export function refreshCloudModelCatalog(rows?: readonly ApiConnection[]): void {
  if (state.loading) {
    if (reloadAfterRead !== "always") reloadAfterRead = rows ?? "always";
  } else if (state.catalog && (!rows || !matchesConnections(state.catalog, rows))) {
    void load();
  }
}

async function load(): Promise<void> {
  const read = catalogReader();
  if (state.loading) return;
  if (!read) {
    set({ ...state, error: `${BRAND.CLOUD_NAME} models are unavailable.` });
    return;
  }
  const stamp = accountReadStamp();
  set({ ...state, loading: true, error: null });
  try {
    const response = await read();
    if (!isAccountReadCurrent(stamp)) return;
    if (!response) throw new Error(`${BRAND.CLOUD_NAME} didn't list its models.`);
    // Older account servers may still return the retired agent.
    const catalog = { ...response, providers: response.providers.filter(({ provider }) => provider !== "cursor") };
    // The lists below carry ids only: a model this build does not know keeps the server's name and effort levels.
    rememberAccountModels(null, catalog.providers.flatMap(({ provider, models }) => models.map((model) => ({ ...model, provider }))));
    set({ catalog, error: null, loading: false });
  } catch (error) {
    if (!isAccountReadCurrent(stamp)) return;
    set({ ...state, error: error instanceof Error ? error.message : String(error), loading: false });
  } finally {
    if (reloadAfterRead && isAccountReadCurrent(stamp)) {
      const refresh = reloadAfterRead;
      reloadAfterRead = null;
      if (refresh === "always") void load();
      else refreshCloudModelCatalog(refresh);
    }
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const read = () => state;

const retryCatalog = () => void load();

export function useCloudModelCatalog(enabled: boolean): CatalogState & { retry: () => void } {
  const snapshot = useSyncExternalStore(subscribe, read, read);
  const dropEpoch = useAccountOwnedDropEpoch();
  useEffect(() => {
    // Each time a reader turns on or an account change clears the catalog,
    // re-fetch so mounted panels (e.g. AccountCloudProvidersPanel) recover.
    if (enabled && !state.catalog && !state.loading) void load();
  }, [dropEpoch, enabled]);
  return { ...snapshot, retry: retryCatalog };
}

const LAST_MODEL_KEY_BASE = "ade.cloudChat.lastModel.v1";

function lastModelStorageKey(): string | null {
  const scoped = accountScopedKey("cloudChat.lastModel.v1");
  if (scoped) return scoped;
  return isWebClientMode() ? null : LAST_MODEL_KEY_BASE;
}

export type CloudModelPick = { provider: string; modelId: string };

export function readLastCloudModel(): CloudModelPick | null {
  const storageKey = lastModelStorageKey();
  if (!storageKey) return null;
  try {
    const raw = window.localStorage.getItem(storageKey);
    const parsed = raw ? (JSON.parse(raw) as Partial<CloudModelPick>) : null;
    return parsed && typeof parsed.provider === "string" && typeof parsed.modelId === "string"
      ? { provider: parsed.provider, modelId: parsed.modelId }
      : null;
  } catch {
    return null;
  }
}

export function saveLastCloudModel(pick: CloudModelPick): void {
  const storageKey = lastModelStorageKey();
  if (!storageKey) return;
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(pick));
  } catch {
    // This browser's copy only.
  }
}

/** The pick to start on: the last one while the list still has it, else the first provider's default. */
export function defaultCloudModel(catalog: CloudModelCatalog | null): CloudModelPick | null {
  if (!catalog) return null;
  const last = readLastCloudModel();
  if (last) {
    const provider = catalog.providers.find((entry) => entry.provider === last.provider);
    if (provider?.models.some((model) => model.id === last.modelId)) return last;
  }
  // A Claude or ChatGPT subscription saved for every Cloud computer starts at
  // once. Then the providers that sign in on the cloud computer with a device
  // code or a pasted code; a key or desktop sign-in needs a step before.
  // `"terminal"` (Claude and Codex, nothing saved) comes last: while the plan
  // switch is off, such a sign-in can't run a chat there at all.
  const first = catalog.providers.find((entry) => savedPlanNow(entry.provider))
    ?? catalog.providers.find((entry) => entry.remoteSignIn === "device" || entry.remoteSignIn === "url_paste")
    ?? catalog.providers[0];
  // The default only when the list has it: the picker shows and sends the same model.
  const modelId = (first?.models.some((model) => model.id === first.defaultModelId) ? first.defaultModelId : null)
    ?? first?.models[0]?.id
    ?? null;
  return first && modelId ? { provider: first.provider, modelId } : null;
}

/**
 * Model ids a new DAEX Cloud draft may pick from, from `GET /cloud/models`.
 *
 * Every client (desktop, web, iPhone) reads the same server catalog so two
 * devices never disagree and local-only endpoints never leak onto DAEX Cloud.
 * If an older `account-directory` deploy returns no Antigravity rows yet,
 * fall back to this build's curated Antigravity rows until the Worker deploys.
 */
export function resolveAdeCloudDraftModelIds(
  catalog: CloudModelCatalog | null | undefined,
): string[] {
  if (!catalog) return [];
  const ids: string[] = [];
  for (const provider of catalog.providers) {
    if (provider.provider === "cursor") continue;
    if (provider.provider === "antigravity" && provider.models.length === 0) {
      // There is no target account yet. A local Antigravity login may have
      // access to previews the future Cloud computer won't have.
      for (const descriptor of listCuratedModelDescriptors("antigravity")) ids.push(descriptor.id);
      continue;
    }
    for (const model of provider.models) ids.push(model.id);
  }
  return [...new Set(ids)];
}
