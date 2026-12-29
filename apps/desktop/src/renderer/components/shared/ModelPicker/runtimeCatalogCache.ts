import {
  MODEL_CATALOG_REFRESH_PROVIDERS,
  type AgentChatModelCatalog,
  type AgentChatModelCatalogRefreshProvider,
  type OpenProjectBinding,
} from "../../../../shared/types";
import type { ModelDescriptor, ProviderFamily } from "../../../../shared/modelRegistry";
import { registerAccountOwnedCache } from "../../../state/accountOwnedCaches";
import type { RuntimeCatalogModelDescriptor } from "./modelCatalog";

const REFRESH_PROVIDER_BY_FAMILY: Partial<Record<ProviderFamily, AgentChatModelCatalogRefreshProvider>> = {
  openai: "codex",
  opencode: "opencode",
  ollama: "ollama",
  lmstudio: "lmstudio",
  cursor: "cursor",
  pi: "pi",
  muse: "muse",
  factory: "droid",
  qwen: "qwen",
  moonshot: "kimi",
  xai: "grok",
  "github-copilot": "copilot",
  devin: "devin",
  antigravity: "antigravity",
};

export function refreshProviderForFamily(family: ProviderFamily): AgentChatModelCatalogRefreshProvider | null {
  return REFRESH_PROVIDER_BY_FAMILY[family] ?? null;
}

/** The family a refresh provider id belongs to (`kimi` -> `moonshot`), for its label. */
export function familyForRefreshProvider(provider: AgentChatModelCatalogRefreshProvider): ProviderFamily | null {
  for (const [family, candidate] of Object.entries(REFRESH_PROVIDER_BY_FAMILY)) {
    if (candidate === provider) return family as ProviderFamily;
  }
  return null;
}

const RUNTIME_CATALOG_REFRESH_TTL_MS = 30 * 60_000;
const RUNTIME_CATALOG_LOCAL_REFRESH_TTL_MS = 30_000;

/**
 * A runtime model catalog is a MACHINE fact, not a process fact: the ollama and
 * LM Studio endpoints it enumerates, the installed `cursor-agent`, and the
 * opencode inventory all live on whichever machine served `chat.modelCatalog`.
 * A Work tab shows chats from every machine on the account at once, so every
 * entry is keyed by the binding key of the machine it describes.
 *
 * `""` remains the bucket for surfaces that have no composer machine (Settings,
 * a picker mounted without a pin). Work composers must pass the prompt-box /
 * chat machine's binding key even when that machine is also the project tab —
 * collapsing those into `""` made every "same as tab" catalog share one drawer,
 * so switching the global tab poisoned the prompt box with another machine's
 * list (or Electron's static registry).
 */
export const DEFAULT_RUNTIME_CATALOG_SCOPE = "";

/** Runtime catalog bucket for the machine-owned personal Chats composer. */
export const PERSONAL_CHAT_CATALOG_SCOPE = "personal-chat";

/** Runtime catalog bucket for personal Chats on one machine target (local or remote pin). */
export function personalChatCatalogScopeKey(machineTargetKey: string): string {
  const trimmed = typeof machineTargetKey === "string" ? machineTargetKey.trim() : "";
  return `${PERSONAL_CHAT_CATALOG_SCOPE}|${trimmed || "local-machine"}`;
}

export function isPersonalChatCatalogScopeKey(scopeKey: string): boolean {
  return scopeKey === PERSONAL_CHAT_CATALOG_SCOPE
    || scopeKey.startsWith(`${PERSONAL_CHAT_CATALOG_SCOPE}|`);
}

type RuntimeCatalogScopeState = {
  catalog: AgentChatModelCatalog | null;
  providerRefreshedAt: Map<AgentChatModelCatalogRefreshProvider, number>;
  // Cursor freshness is per discovery source: an SDK-scoped refresh must not
  // mark the CLI surface fresh (a later Work-tab CLI picker would otherwise
  // short-circuit its force refresh for the TTL and miss CLI-only changes).
  cursorSourceRefreshedAt: Map<"sdk" | "cli", number>;
  // Descriptors parsed out of this machine's catalog. They live beside the
  // catalog rather than in a parallel registry so one cap and one eviction
  // govern both, and a dropped scope can never leave descriptors behind.
  descriptorsById: Map<string, ModelDescriptor>;
  // The last UNFILTERED parse of `catalog`, memoized for the read-only callers
  // that re-derive it per chat-pane mount. Beside the catalog for the same
  // reason as `descriptorsById`: one cap, one eviction, and a reset cannot
  // leave a parallel map holding descriptors for a machine this window dropped.
  // `registryGeneration` pins it to the registry it was built against.
  //
  // The memo matches on the catalog's OBJECT IDENTITY, so a catalog is immutable
  // for as long as it is remembered here. That holds today by construction —
  // one writer (`sharedCatalogFetch`) hands over whole snapshots straight from
  // IPC, and nothing in the renderer mutates a catalog's `groups`, `providers`
  // or `subsections` in place. Anything that starts editing a remembered
  // catalog instead of replacing it has to call `rememberRuntimeCatalog` again,
  // or this memo will keep serving the models and availability ids the catalog
  // had before the edit.
  parsedCatalog: {
    catalog: AgentChatModelCatalog;
    registryGeneration: number;
    models: RuntimeCatalogModelDescriptor[];
    availableModelIds: string[];
    hasDuplicateModelIds: boolean;
  } | null;
  // Identity of this bucket instance. A catalog fetch reserves the bucket and
  // remembers this value; a response that comes back after the bucket was
  // evicted or reset finds a different serial (or none) and is dropped instead
  // of resurrecting a machine the window has stopped tracking.
  serial: number;
  // The machine this bucket describes and the pin that reached it, so a
  // change on that machine (a provider set up in Settings) can find and
  // re-read every bucket for it. Null until a fetch names one.
  machine: string | null;
  pin: OpenProjectBinding | null;
  // Set when something on the machine changed after `catalog` was read. The
  // catalog stays visible; the next reader re-reads it.
  invalidated: boolean;
  // Goes up on every invalidation. A read remembers the value it started
  // under; one that started before an invalidation (a forced read in flight
  // when a sign-in lands) describes the machine as it was, so it neither
  // replaces the catalog nor clears `invalidated`, and later reads never
  // join it.
  invalidationGeneration: number;
  // Monotonic read ordering across concurrent or unmounted readers of the same
  // bucket: older cached reads lose to any newer write, older `refresh-stale`
  // reads lose to newer non-cached writes (not quick cached reopens), and only
  // a non-stale full forced read (no `refreshProvider`) blocks older forced
  // reads so a cached read or concurrent provider refresh cannot drop a refresh.
  nextReadSeq: number;
  appliedReadSeq: number;
  appliedRefreshReadSeq: number;
  appliedFullForceReadSeq: number;
  // Snapshot of `nextReadSeq` when a Cursor-refreshing write landed (`fence`)
  // and that write's own `readSeq` (`applied`). Overlapping unrelated writes
  // (`readSeq <= fence`) or older full-force writes (`readSeq < applied`) may
  // carry stale pre-refresh Cursor rows from an older host without `cursor:latest`.
  cursorWriteFenceSeq: number;
  cursorAppliedReadSeq: number;
  // Cursor sources authoritatively proved empty since the last invalidation or
  // non-empty write for that source. Used when an overlapping unrelated catalog
  // arrives after a scoped empty probe so emptied capabilities are stripped
  // while surviving opposite-source rows remain intact.
  cursorEmptiedSources: Set<"sdk" | "cli">;
};

// Scopes are bounded by the project bindings a window has open, so this cap is
// only a backstop against unbounded growth over a long-lived session.
const MAX_RUNTIME_CATALOG_SCOPES = 8;
const runtimeCatalogScopes = new Map<string, RuntimeCatalogScopeState>();
const sharedRuntimeCatalogRequests = new Map<string, Promise<SharedCatalogFetchResult>>();
let nextRuntimeCatalogScopeSerial = 1;

// ── Change signal ──────────────────────────────────────────────────────────
//
// Every surface that derives model rows from a bucket (the "@" menu, the
// picker, the effort control) re-reads when that bucket's version moves, so
// ANY load or invalidation for a machine reaches all of them, not only the
// surface that started it. Versions come from one counter and outlive their
// bucket, so an evicted-then-recreated bucket never repeats a version.
let runtimeCatalogVersionCounter = 0;
/** The version of the last change that every bucket reads (`setAccountModelDescriptors` with no scope). */
let everyScopeVersion = 0;
const runtimeCatalogVersions = new Map<string, number>();
const runtimeCatalogListeners = new Set<(scopeKey: string | null) => void>();

/** `null`: every bucket changed. */
function notifyRuntimeCatalogChanged(scopeKey: string | null): void {
  runtimeCatalogVersionCounter += 1;
  if (scopeKey === null) everyScopeVersion = runtimeCatalogVersionCounter;
  else runtimeCatalogVersions.set(scopeKey, runtimeCatalogVersionCounter);
  for (const listener of runtimeCatalogListeners) {
    try {
      listener(scopeKey);
    } catch (error) {
      // A listener's failure is its own; the other surfaces still hear the change.
      console.warn("[model-catalog] a catalog change listener threw", error);
    }
  }
}

/** This bucket's change version; moves on every catalog write or invalidation. */
export function runtimeCatalogScopeVersion(scopeKey: string): number {
  return Math.max(runtimeCatalogVersions.get(scopeKey) ?? 0, everyScopeVersion);
}

/** Hear every bucket change (the key that changed, or null when all did). Returns the unsubscribe. */
export function subscribeRuntimeCatalog(listener: (scopeKey: string | null) => void): () => void {
  runtimeCatalogListeners.add(listener);
  return () => {
    runtimeCatalogListeners.delete(listener);
  };
}

/**
 * Which machine a pin reaches. A remote pin names its computer; a local pin and
 * no pin are This computer (a Work composer always passes a pin, so a null pin
 * here is a Settings page or a picker with no machine).
 */
export function runtimeCatalogMachineForPin(pin: OpenProjectBinding | null | undefined): string {
  return pin?.kind === "remote" ? `remote:${pin.targetId}` : "this";
}

/** Remember which machine a bucket describes (and the pin that reaches it). */
export function noteRuntimeCatalogScopePin(scopeKey: string, pin: OpenProjectBinding | null | undefined): void {
  const scope = peekRuntimeCatalogScope(scopeKey);
  if (!scope) return;
  scope.machine = runtimeCatalogMachineForPin(pin);
  scope.pin = pin ?? null;
}

/**
 * Mark one bucket as out of date: something on its machine changed (a provider
 * installed, signed in, or got a key). The catalog stays on screen, every
 * provider's freshness is dropped so the next rail open re-reads it, and the
 * change signal tells every surface to look again.
 */
export function invalidateRuntimeCatalogScope(scopeKey: string): void {
  const scope = peekRuntimeCatalogScope(scopeKey);
  if (!scope) return;
  scope.invalidated = true;
  scope.invalidationGeneration += 1;
  scope.cursorWriteFenceSeq = 0;
  scope.cursorAppliedReadSeq = 0;
  scope.cursorEmptiedSources.clear();
  scope.providerRefreshedAt.clear();
  scope.cursorSourceRefreshedAt.clear();
  notifyRuntimeCatalogChanged(scopeKey);
}

/** How many times this bucket was invalidated; a read passes it back to {@link rememberRuntimeCatalog}. */
export function runtimeCatalogScopeInvalidationGeneration(scopeKey: string): number {
  return peekRuntimeCatalogScope(scopeKey)?.invalidationGeneration ?? 0;
}

/**
 * True when a reader should fetch this bucket again before trusting it: it has
 * no catalog, its machine changed since the catalog was read, or the host
 * itself marked the catalog stale (a provider set up from another window or
 * the CLI, which this window never heard about).
 */
export function runtimeCatalogScopeNeedsRefresh(scopeKey: string): boolean {
  const scope = peekRuntimeCatalogScope(scopeKey);
  return !scope?.catalog || scope.invalidated || scope.catalog.stale === true;
}

/**
 * The buckets this window holds for one machine, with the pin each was read
 * through. A bucket whose first read is still out (no catalog yet, but a read
 * named its machine) counts: that read may predate the change.
 */
export function runtimeCatalogScopesForMachine(
  pin: OpenProjectBinding | null | undefined,
): Array<{ scopeKey: string; pin: OpenProjectBinding | null }> {
  const machine = runtimeCatalogMachineForPin(pin);
  const matches: Array<{ scopeKey: string; pin: OpenProjectBinding | null }> = [];
  for (const [scopeKey, scope] of runtimeCatalogScopes) {
    if (!scope.catalog && scope.machine === null) continue;
    const sameKey = pin ? scopeKey === pin.key : scopeKey === DEFAULT_RUNTIME_CATALOG_SCOPE;
    if (sameKey || scope.machine === machine) {
      matches.push({ scopeKey, pin: scope.pin ?? (sameKey ? pin ?? null : null) });
    }
  }
  return matches;
}

function peekRuntimeCatalogScope(scopeKey: string): RuntimeCatalogScopeState | undefined {
  return runtimeCatalogScopes.get(scopeKey);
}

function runtimeCatalogScope(scopeKey: string): RuntimeCatalogScopeState {
  const existing = runtimeCatalogScopes.get(scopeKey);
  if (existing) return existing;
  for (const key of runtimeCatalogScopes.keys()) {
    if (runtimeCatalogScopes.size < MAX_RUNTIME_CATALOG_SCOPES) break;
    // Never evict the bound machine: it is the hottest bucket and the one every
    // unpinned surface reads, so dropping it would refetch the common case.
    if (key === DEFAULT_RUNTIME_CATALOG_SCOPE) continue;
    runtimeCatalogScopes.delete(key);
    // A bucket can be created during a render (a descriptor lookup), so the
    // eviction is announced after it rather than inside it.
    queueMicrotask(() => notifyRuntimeCatalogChanged(key));
  }
  const created: RuntimeCatalogScopeState = {
    catalog: null,
    parsedCatalog: null,
    providerRefreshedAt: new Map(),
    cursorSourceRefreshedAt: new Map(),
    descriptorsById: new Map(),
    serial: nextRuntimeCatalogScopeSerial++,
    machine: null,
    pin: null,
    invalidated: false,
    invalidationGeneration: 0,
    nextReadSeq: 0,
    appliedReadSeq: 0,
    appliedRefreshReadSeq: 0,
    appliedFullForceReadSeq: 0,
    cursorWriteFenceSeq: 0,
    cursorAppliedReadSeq: 0,
    cursorEmptiedSources: new Set(),
  };
  runtimeCatalogScopes.set(scopeKey, created);
  return created;
}

/**
 * Claim this machine's bucket before fetching its catalog, and return the token
 * the write must present. Reserving up front is what lets a late response tell
 * "my bucket is still here" apart from "my bucket was evicted and something
 * else now owns this key".
 */
export function reserveRuntimeCatalogScope(scopeKey: string): number {
  return runtimeCatalogScope(scopeKey).serial;
}

/**
 * Issue a monotonic read sequence for this bucket so concurrent or unmounted
 * readers resolving out of order cannot overwrite a newer catalog write.
 */
export function beginRuntimeCatalogRead(scopeKey: string): number {
  const scope = runtimeCatalogScope(scopeKey);
  scope.nextReadSeq += 1;
  return scope.nextReadSeq;
}

/** This machine's parsed descriptors, created on first write. */
export function runtimeCatalogScopeDescriptors(scopeKey: string): Map<string, ModelDescriptor> {
  return runtimeCatalogScope(scopeKey).descriptorsById;
}

/** This machine's parsed descriptors, or undefined when it has reported none. */
export function peekRuntimeCatalogScopeDescriptors(
  scopeKey: string,
): Map<string, ModelDescriptor> | undefined {
  return peekRuntimeCatalogScope(scopeKey)?.descriptorsById;
}

export function clearRuntimeCatalogScopeDescriptors(): void {
  for (const scope of runtimeCatalogScopes.values()) {
    scope.descriptorsById.clear();
    // The memoized parse IS those descriptors. Leaving it would hand the next
    // caller rows this function was asked to forget.
    scope.parsedCatalog = null;
  }
}

/** This scope's memoized unfiltered parse, or null when it has none. */
export function peekRuntimeCatalogScopeParse(
  scopeKey: string,
): RuntimeCatalogScopeState["parsedCatalog"] {
  return peekRuntimeCatalogScope(scopeKey)?.parsedCatalog ?? null;
}

/** Remember this scope's unfiltered parse. */
export function rememberRuntimeCatalogScopeParse(
  scopeKey: string,
  parsed: NonNullable<RuntimeCatalogScopeState["parsedCatalog"]>,
): void {
  runtimeCatalogScope(scopeKey).parsedCatalog = parsed;
}

// ── Models the account knows ───────────────────────────────────────────────
//
// Names and effort levels from the account server, for a model that no live
// catalog names. They are never a catalog: no freshness, no availability, and
// a live answer always wins. A bucket's own rows are what a DAEX Cloud
// computer saved before it went to sleep. The rows with no bucket are DAEX
// Cloud's list for every computer (`GET /cloud/models`).
const MAX_ACCOUNT_MODEL_SCOPES = 20;
const accountModels = new Map<string | null, { source: object; descriptors: ReadonlyMap<string, ModelDescriptor> }>();

/** `source`: the list the descriptors were made from. The same list again changes nothing (`accountModelsAreFrom`). */
export function setAccountModelDescriptors(scopeKey: string | null, source: object, descriptors: ReadonlyMap<string, ModelDescriptor>): void {
  accountModels.delete(scopeKey);
  accountModels.set(scopeKey, { source, descriptors });
  if (accountModels.size > MAX_ACCOUNT_MODEL_SCOPES) {
    for (const oldest of accountModels.keys()) {
      if (oldest === null) continue;
      accountModels.delete(oldest);
      break;
    }
  }
  notifyRuntimeCatalogChanged(scopeKey);
}

export function accountModelsAreFrom(scopeKey: string | null, source: object): boolean {
  return accountModels.get(scopeKey)?.source === source;
}

/** What this bucket's own computer saved for the model (null: DAEX Cloud's row for every computer). */
export function accountModelDescriptor(scopeKey: string | null, modelId: string): ModelDescriptor | undefined {
  return accountModels.get(scopeKey)?.descriptors.get(modelId);
}

/** A sign-out or another account: the rows were the last account's. */
export function clearAccountModelDescriptors(): void {
  if (!accountModels.size) return;
  accountModels.clear();
  notifyRuntimeCatalogChanged(null);
}

export function resetModelPickerRuntimeCatalogForTests(): void {
  accountModels.clear();
  runtimeCatalogScopes.clear();
  sharedRuntimeCatalogRequests.clear();
  runtimeCatalogVersions.clear();
}

registerAccountOwnedCache("runtimeCatalogScopes", () => {
  let dropped = false;
  for (const key of [...runtimeCatalogScopes.keys()]) {
    if (key === DEFAULT_RUNTIME_CATALOG_SCOPE) continue;
    runtimeCatalogScopes.delete(key);
    dropped = true;
  }
  for (const key of [...sharedRuntimeCatalogRequests.keys()]) {
    if (!key.startsWith(`${DEFAULT_RUNTIME_CATALOG_SCOPE}|`)) {
      sharedRuntimeCatalogRequests.delete(key);
    }
  }
  if (dropped) notifyRuntimeCatalogChanged(null);
});

export function getSharedRuntimeCatalog(
  scopeKey: string = DEFAULT_RUNTIME_CATALOG_SCOPE,
): AgentChatModelCatalog | null {
  return peekRuntimeCatalogScope(scopeKey)?.catalog ?? null;
}

function runtimeCatalogRefreshTtlMs(provider?: AgentChatModelCatalogRefreshProvider): number {
  return provider === "lmstudio" || provider === "ollama"
    ? RUNTIME_CATALOG_LOCAL_REFRESH_TTL_MS
    : RUNTIME_CATALOG_REFRESH_TTL_MS;
}

function catalogContainsRefreshProvider(
  catalog: AgentChatModelCatalog,
  provider: AgentChatModelCatalogRefreshProvider,
  cursorFlavor?: "sdk" | "cli",
): boolean {
  return (catalog.groups ?? []).some((group) => {
    const groupMatches = provider === "droid"
      ? group.key === "droid"
      : group.key === provider;
    if (!groupMatches) return false;
    // A cursor-flavored check must see rows the requesting surface can run:
    // an SDK-only refresh must not satisfy a CLI-surface freshness check.
    if (provider === "cursor" && cursorFlavor) {
      return (group.providers ?? []).some((entry) =>
        (entry.subsections ?? []).some((subsection) =>
          (subsection.models ?? []).some((model) => model.cursorAvailability?.[cursorFlavor] === true)));
    }
    return (group.providers ?? []).some((entry) => entry.modelCount > 0);
  });
}

function shouldMarkRefreshProviderFresh(
  catalog: AgentChatModelCatalog,
  provider: AgentChatModelCatalogRefreshProvider,
  cursorFlavor?: "sdk" | "cli",
): boolean {
  if (provider !== "cursor" && provider !== "copilot" && provider !== "codex") return true;
  return catalogContainsRefreshProvider(catalog, provider, cursorFlavor);
}

function markRuntimeCatalogProviderFresh(
  scopeKey: string,
  provider: AgentChatModelCatalogRefreshProvider,
  refreshedAt = Date.now(),
  cursorFlavor?: "sdk" | "cli",
): void {
  const scope = runtimeCatalogScope(scopeKey);
  if (provider === "cursor") {
    const sources: ("sdk" | "cli")[] = cursorFlavor ? [cursorFlavor] : ["sdk", "cli"];
    for (const source of sources) {
      // Without an explicit flavor (generic cached-reuse marking), only mark a
      // source fresh if the catalog actually carries rows it can run, so an
      // sdk-only catalog never marks the cli surface fresh.
      if (!cursorFlavor && scope.catalog && !catalogContainsRefreshProvider(scope.catalog, "cursor", source)) {
        continue;
      }
      scope.cursorSourceRefreshedAt.set(source, refreshedAt);
    }
    return;
  }
  scope.providerRefreshedAt.set(provider, refreshedAt);
}

export function runtimeCatalogProviderIsFresh(
  provider: AgentChatModelCatalogRefreshProvider,
  cursorFlavor?: "sdk" | "cli",
  scopeKey: string = DEFAULT_RUNTIME_CATALOG_SCOPE,
): boolean {
  const scope = peekRuntimeCatalogScope(scopeKey);
  if (!scope || scope.invalidated) return false;
  if (provider === "cursor") {
    if (!scope.catalog || !catalogContainsRefreshProvider(scope.catalog, provider, cursorFlavor)) {
      return false;
    }
    const sources: ("sdk" | "cli")[] = cursorFlavor ? [cursorFlavor] : ["sdk", "cli"];
    const ttl = runtimeCatalogRefreshTtlMs(provider);
    return sources.every((source) => {
      const at = scope.cursorSourceRefreshedAt.get(source);
      return Boolean(at && Date.now() - at <= ttl);
    });
  }
  if ((provider === "copilot" || provider === "codex") && (!scope.catalog || !catalogContainsRefreshProvider(scope.catalog, provider))) {
    return false;
  }
  const refreshedAt = scope.providerRefreshedAt.get(provider);
  return Boolean(refreshedAt && Date.now() - refreshedAt <= runtimeCatalogRefreshTtlMs(provider));
}

type CatalogCursorGroup = NonNullable<AgentChatModelCatalog["groups"]>[number];

/**
 * Strip capabilities for `emptiedSources` from a Cursor catalog group while
 * retaining verified rows backed by an unaffected source.
 */
function stripCursorGroupSources(
  cursorGroup: CatalogCursorGroup,
  emptiedSources: ReadonlySet<"sdk" | "cli">,
): CatalogCursorGroup | undefined {
  if (emptiedSources.has("sdk") && emptiedSources.has("cli")) return undefined;
  if (emptiedSources.size === 0) return cursorGroup;
  const removedSource: "sdk" | "cli" = emptiedSources.has("sdk") ? "sdk" : "cli";
  const survivingSource: "sdk" | "cli" = removedSource === "sdk" ? "cli" : "sdk";
  const survivingLabel = survivingSource === "cli" ? " (Cursor CLI)" : " (Cursor chat)";
  let changed = false;
  const nextProviders: CatalogCursorGroup["providers"] = [];
  for (const provider of cursorGroup.providers ?? []) {
    const nextSubsections: typeof provider.subsections = [];
    let modelCount = 0;
    for (const subsection of provider.subsections ?? []) {
      const nextModels: typeof subsection.models = [];
      for (const model of subsection.models ?? []) {
        if (model.cursorAvailability?.[survivingSource] !== true) {
          changed = true;
          continue;
        }
        const hadRemovedFlag = model.cursorAvailability?.[removedSource] === true;
        if (!hadRemovedFlag) {
          nextModels.push(model);
        } else {
          changed = true;
          const description =
            typeof model.description === "string" && model.description.endsWith(" (Cursor CLI + chat)")
              ? `${model.description.slice(0, -" (Cursor CLI + chat)".length)}${survivingLabel}`
              : model.description;
          nextModels.push({
            ...model,
            ...(description !== undefined ? { description } : {}),
            cursorAvailability: {
              sdk: survivingSource === "sdk",
              cli: survivingSource === "cli",
            },
          });
        }
      }
      if (nextModels.length > 0) {
        modelCount += nextModels.length;
        nextSubsections.push(
          nextModels.length === (subsection.models?.length ?? 0) && !changed
            ? subsection
            : { ...subsection, models: nextModels },
        );
      } else if ((subsection.models?.length ?? 0) > 0) {
        changed = true;
      }
    }
    if (nextSubsections.length > 0) {
      nextProviders.push(
        !changed && modelCount === provider.modelCount
          ? provider
          : { ...provider, modelCount, subsections: nextSubsections },
      );
    } else if ((provider.subsections?.length ?? 0) > 0) {
      changed = true;
    }
  }
  if (nextProviders.length === 0) return undefined;
  if (!changed) return cursorGroup;
  return { ...cursorGroup, providers: nextProviders };
}

function syncCatalogCursorGroup(
  catalog: AgentChatModelCatalog,
  existingCursorGroup: CatalogCursorGroup | undefined,
  emptiedSources: ReadonlySet<"sdk" | "cli">,
): AgentChatModelCatalog {
  const groups = catalog.groups ?? [];
  const idx = groups.findIndex((group) => group.key === "cursor");
  if (existingCursorGroup) {
    if (idx >= 0 && groups[idx] === existingCursorGroup) return catalog;
    const nextGroups = idx >= 0
      ? [...groups.slice(0, idx), existingCursorGroup, ...groups.slice(idx + 1)]
      : [...groups, existingCursorGroup];
    return { ...catalog, groups: nextGroups };
  }
  if (idx < 0) return catalog;
  // The newer Cursor write omitted the group (e.g. scoped empty SDK probe).
  // Remove only the emptied source(s) so verified opposite-source rows returned
  // by an updated host (or still valid on an older host) survive without
  // resurrecting emptied capabilities.
  const survivingGroup = emptiedSources.size > 0
    ? stripCursorGroupSources(groups[idx]!, emptiedSources)
    : undefined;
  if (!survivingGroup) {
    return { ...catalog, groups: [...groups.slice(0, idx), ...groups.slice(idx + 1)] };
  }
  if (survivingGroup === groups[idx]) return catalog;
  return { ...catalog, groups: [...groups.slice(0, idx), survivingGroup, ...groups.slice(idx + 1)] };
}

export function rememberRuntimeCatalog(
  catalog: AgentChatModelCatalog,
  args: {
    mode: "cached" | "refresh-stale" | "force";
    refreshProvider?: AgentChatModelCatalogRefreshProvider;
    cursorSource?: "sdk" | "cli";
    scopeKey?: string;
    /** Token from {@link reserveRuntimeCatalogScope}; omit to skip the check. */
    scopeSerial?: number;
    /** {@link runtimeCatalogScopeInvalidationGeneration} when the read started; omit to skip the check. */
    invalidationGeneration?: number;
    /** Token from {@link beginRuntimeCatalogRead}; an older read never overwrites a newer write. */
    readSeq?: number;
  },
): AgentChatModelCatalog {
  const scopeKey = args.scopeKey ?? DEFAULT_RUNTIME_CATALOG_SCOPE;
  if (args.scopeSerial !== undefined
    && peekRuntimeCatalogScope(scopeKey)?.serial !== args.scopeSerial) {
    // The bucket this response was fetched for is gone (evicted or reset).
    // Hand the catalog back for immediate display, but do not recreate the
    // bucket or overwrite whatever now owns this key.
    return catalog;
  }
  const scope = runtimeCatalogScope(scopeKey);
  // When returning the newer display catalog instead of an older/pre-invalidation
  // `refresh-stale` response, preserve `stale: true` if the caller's provider is
  // still unfresh so ModelPicker still runs its follow-up `force` read without
  // rolling back the displayed catalog.
  const displayPreservingRefreshNeed = (): AgentChatModelCatalog => {
    const display = scope.catalog ?? catalog;
    const needsRefresh =
      catalog.stale === true
      && args.mode === "refresh-stale"
      && (
        !args.refreshProvider
        || !runtimeCatalogProviderIsFresh(
          args.refreshProvider,
          args.refreshProvider === "cursor" ? args.cursorSource : undefined,
          scopeKey,
        )
      );
    return needsRefresh && display.stale !== true ? { ...display, stale: true } : display;
  };
  if (args.invalidationGeneration !== undefined && scope.invalidationGeneration !== args.invalidationGeneration) {
    // Read before the machine changed: it may be the very list the change
    // made out of date, and a newer read may already have landed. Keep the
    // bucket (and its `invalidated` mark) as it is.
    return displayPreservingRefreshNeed();
  }
  const blockingReadSeq = args.mode === "force"
    ? scope.appliedFullForceReadSeq
    : args.mode === "refresh-stale"
      ? scope.appliedRefreshReadSeq
      : scope.appliedReadSeq;
  if (args.readSeq !== undefined && args.readSeq < blockingReadSeq) {
    // A newer authoritative read already landed in this bucket: never roll back
    // to an older response.
    return displayPreservingRefreshNeed();
  }
  if (args.mode === "cached" && scope.catalog) {
    for (const provider of MODEL_CATALOG_REFRESH_PROVIDERS) {
      const providerFresh = provider === "cursor"
        ? runtimeCatalogProviderIsFresh("cursor", "sdk", scopeKey)
          || runtimeCatalogProviderIsFresh("cursor", "cli", scopeKey)
        : runtimeCatalogProviderIsFresh(provider, undefined, scopeKey);
      if (
        providerFresh
        && catalogContainsRefreshProvider(scope.catalog, provider)
        && !catalogContainsRefreshProvider(catalog, provider)
      ) {
        return scope.catalog;
      }
    }
  }

  const isFullForce = args.mode === "force" && !args.refreshProvider;
  const isCursorRefresh = args.refreshProvider === "cursor" && args.mode !== "cached";
  // When talking to an older host without `cursor:latest`, an overlapping
  // unrelated refresh (`readSeq <= cursorWriteFenceSeq`) can return the stale
  // `cursor:all` snapshot it read before a newer Cursor refresh finished. Keep
  // the newer Cursor group intact without discarding the unrelated provider's
  // own updated rows.
  const incomingHasCursor = (catalog.groups ?? []).some((group) => group.key === "cursor");
  let nextCatalog = catalog;
  const preserveNewerCursor =
    !isCursorRefresh
    && args.readSeq !== undefined
    && scope.catalog != null
    && (isFullForce
      ? args.readSeq < scope.cursorAppliedReadSeq
      : args.readSeq <= scope.cursorWriteFenceSeq);
  let restoredMissingCursor = false;
  if (preserveNewerCursor && scope.catalog) {
    const existingCursorGroup = (scope.catalog.groups ?? []).find((group) => group.key === "cursor");
    restoredMissingCursor = Boolean(existingCursorGroup) && !incomingHasCursor;
    nextCatalog = syncCatalogCursorGroup(catalog, existingCursorGroup, scope.cursorEmptiedSources);
  }

  scope.catalog = nextCatalog;
  if (args.readSeq !== undefined) {
    if (args.readSeq > scope.appliedReadSeq) {
      scope.appliedReadSeq = args.readSeq;
    }
    if (args.mode !== "cached" && args.readSeq > scope.appliedRefreshReadSeq) {
      scope.appliedRefreshReadSeq = args.readSeq;
    }
    if (
      isFullForce
      && nextCatalog.stale !== true
      && args.readSeq > scope.appliedFullForceReadSeq
    ) {
      scope.appliedFullForceReadSeq = args.readSeq;
    }
  }
  const cursorFlavor = args.refreshProvider === "cursor" ? args.cursorSource : undefined;
  const hasSdkRows = catalogContainsRefreshProvider(nextCatalog, "cursor", "sdk");
  const hasCliRows = catalogContainsRefreshProvider(nextCatalog, "cursor", "cli");
  if ((isCursorRefresh || isFullForce) && nextCatalog.stale !== true) {
    scope.cursorWriteFenceSeq = Math.max(scope.cursorWriteFenceSeq, scope.nextReadSeq);
    if (args.readSeq !== undefined && args.readSeq > scope.cursorAppliedReadSeq) {
      scope.cursorAppliedReadSeq = args.readSeq;
    }
    if (hasSdkRows) scope.cursorEmptiedSources.delete("sdk");
    if (hasCliRows) scope.cursorEmptiedSources.delete("cli");
    if (isCursorRefresh && cursorFlavor === "sdk") {
      if (!hasSdkRows) scope.cursorEmptiedSources.add("sdk");
    } else if (isCursorRefresh && cursorFlavor === "cli") {
      if (!hasCliRows) scope.cursorEmptiedSources.add("cli");
    } else if (!hasSdkRows && !hasCliRows) {
      scope.cursorEmptiedSources.add("sdk");
      scope.cursorEmptiedSources.add("cli");
    }
  }
  // A cached read, or a host answer it flags stale, can be the very list the
  // invalidation was about, so only a fresh answer clears the mark.
  if (args.mode !== "cached" && nextCatalog.stale !== true) scope.invalidated = false;
  // A single-source Cursor catalog drops rows exclusive to the other source,
  // an unscoped Cursor refresh cannot prove both sources were probed without
  // wire provenance (dual-capable rows match both), and any catalog missing a
  // source's rows (empty probe or disabled provider) drops that source's TTL.
  // When an overlapping unrelated response omitted Cursor without invalidation,
  // retain the newer Cursor group on screen but drop its freshness TTL so the
  // next picker open revalidates cheaply in case another window disabled it.
  if (isCursorRefresh) {
    if (cursorFlavor === "sdk") {
      scope.cursorSourceRefreshedAt.delete("cli");
    } else if (cursorFlavor === "cli") {
      scope.cursorSourceRefreshedAt.delete("sdk");
    } else {
      scope.cursorSourceRefreshedAt.clear();
    }
  } else if (restoredMissingCursor) {
    scope.cursorSourceRefreshedAt.clear();
  }
  if (!hasSdkRows) {
    scope.cursorSourceRefreshedAt.delete("sdk");
  }
  if (!hasCliRows) {
    scope.cursorSourceRefreshedAt.delete("cli");
  }
  if (nextCatalog.stale === true) {
    // A provider-scoped stale answer (e.g. Copilot failed to probe live) drops
    // only that provider's TTL without wiping unrelated providers' TTLs. A
    // global stale answer (no refreshProvider) clears all provider TTLs so the
    // next rail click re-checks with the host.
    if (args.refreshProvider === "cursor") {
      for (const source of cursorFlavor ? [cursorFlavor] : (["sdk", "cli"] as const)) {
        scope.cursorSourceRefreshedAt.delete(source);
      }
    } else if (args.refreshProvider) {
      scope.providerRefreshedAt.delete(args.refreshProvider);
    } else {
      scope.providerRefreshedAt.clear();
      scope.cursorSourceRefreshedAt.clear();
    }
  }
  notifyRuntimeCatalogChanged(scopeKey);
  // Cached catalogs can include ADE's static rows or a single-source Cursor
  // list without proving which Cursor source was probed, and a force response
  // marked `stale: true` means the host could not probe live. Only a non-stale
  // active answer for a provider may start its live-inventory TTL; for Cursor,
  // require an explicit `cursorFlavor` so an unscoped refresh overlapping a
  // single-source probe never certifies both sources from a dual-capable row.
  if (
    args.refreshProvider
    && args.mode !== "cached"
    && nextCatalog.stale !== true
    && (args.refreshProvider !== "cursor" || cursorFlavor !== undefined)
    && shouldMarkRefreshProviderFresh(nextCatalog, args.refreshProvider, cursorFlavor)
  ) {
    markRuntimeCatalogProviderFresh(scopeKey, args.refreshProvider, Date.now(), cursorFlavor);
  }
  return nextCatalog;
}

/**
 * What a shared catalog fetch produced.
 *
 * `unavailable` and `error` both hand back no catalog, but they are not the
 * same event: an older host with no bridge has nothing to report, while a
 * bridge that threw is a provider a caller may want to mark as failing.
 * Collapsing both to `null` is what would make a refresh error
 * indistinguishable from a host that never had the capability.
 */
export type SharedCatalogFetchResult =
  | { status: "ok"; catalog: AgentChatModelCatalog }
  | { status: "unavailable" }
  | { status: "error" };

export function getRuntimeCatalogRequest(key: string): Promise<SharedCatalogFetchResult> | undefined {
  return sharedRuntimeCatalogRequests.get(key);
}

export function setRuntimeCatalogRequest(
  key: string,
  request: Promise<SharedCatalogFetchResult>,
): void {
  sharedRuntimeCatalogRequests.set(key, request);
}

export function clearRuntimeCatalogRequest(
  key: string,
  request: Promise<SharedCatalogFetchResult>,
): void {
  if (sharedRuntimeCatalogRequests.get(key) === request) {
    sharedRuntimeCatalogRequests.delete(key);
  }
}
