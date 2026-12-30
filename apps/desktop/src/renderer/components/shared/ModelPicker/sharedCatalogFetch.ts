/**
 * One catalog fetch, de-duplicated across every surface in the window.
 *
 * The composer's picker and the Custom preset wizard both read the same runtime
 * catalog, and both must claim the same bucket, build the same request key, and
 * drop a response that lands after its bucket was evicted. That protocol lived
 * twice — once in `ModelPicker.tsx` and once in the wizard's model module — and
 * two hand-built copies of one concurrency protocol drift. It lives here now,
 * and both callers add only their own side effects on top of the result.
 *
 * This module sits beside `modelCatalog` and `runtimeCatalogCache` rather than
 * inside either: `modelCatalog` already imports `runtimeCatalogCache`, so
 * putting the fetch in the cache would close an import cycle.
 */

import { isAccountAnsweredPin } from "../../../../shared/adeCloud/binding";
import type { AgentChatModelCatalogRefreshProvider, OpenProjectBinding } from "../../../../shared/types";
import { MODEL_CATALOG_REFRESH_PROVIDERS } from "../../../../shared/types/chat";
import { getAiStatusCached } from "../../../lib/aiDiscoveryCache";
import { cacheScopeKey } from "../../../lib/tabBindingKey";
import { isWebClientMode } from "../../../lib/webClientMode";
import { accountReadStamp, isAccountReadCurrent } from "../../../state/accountScopedStorage";
import { noteLiveCloudComputerCatalog } from "../../../state/cloudComputerModels";
import { requestModelCatalog } from "./modelCatalog";
import {
  clearRuntimeCatalogRequest,
  getRuntimeCatalogRequest,
  invalidateRuntimeCatalogScope,
  isPersonalChatCatalogScopeKey,
  noteRuntimeCatalogScopePin,
  rememberRuntimeCatalog,
  reserveRuntimeCatalogScope,
  runtimeCatalogScopeInvalidationGeneration,
  runtimeCatalogScopesForMachine,
  setRuntimeCatalogRequest,
  type SharedCatalogFetchResult,
} from "./runtimeCatalogCache";

export type { SharedCatalogFetchResult };

export function catalogRefreshProviderOf(provider: string | undefined): AgentChatModelCatalogRefreshProvider | undefined {
  return MODEL_CATALOG_REFRESH_PROVIDERS.find((id) => id === provider);
}

export type SharedCatalogFetchArgs = {
  scopeKey: string;
  mode: "cached" | "refresh-stale" | "force";
  refreshProvider?: AgentChatModelCatalogRefreshProvider;
  cursorSource?: "cli" | "sdk";
  pin?: OpenProjectBinding | null;
  /** A person pressed Refresh for `refreshProvider` (see `AgentChatModelCatalogArgs`). */
  userRefresh?: boolean;
};

/** The host bridge this scope reads through, or null when the host has none. */
function catalogBridgeAvailable(scopeKey: string): boolean {
  if (isPersonalChatCatalogScopeKey(scopeKey)) {
    return typeof window.ade?.personalChats?.call === "function";
  }
  return typeof window.ade?.agentChat?.modelCatalog === "function";
}

/**
 * True when a read with no pin has no project to answer it: desktop Home. The
 * bridge would pass such a read to Electron, which refuses it. Personal chats
 * and the web client answer their own reads.
 */
function catalogReadHasNoProject(scopeKey: string, pin: OpenProjectBinding | null | undefined): boolean {
  return !pin && !isPersonalChatCatalogScopeKey(scopeKey) && !isWebClientMode() && cacheScopeKey(null) === null;
}

/**
 * Fetch the catalog for one scope, sharing an in-flight request.
 *
 * A caller that arrives while another caller's request is open awaits that one
 * instead of starting a second. The bucket is claimed before the await, so a
 * response for an evicted bucket is dropped by `rememberRuntimeCatalog` rather
 * than resurrecting it.
 */
export async function fetchSharedRuntimeCatalog(
  args: SharedCatalogFetchArgs,
): Promise<SharedCatalogFetchResult> {
  const { scopeKey, mode, refreshProvider, cursorSource, pin } = args;
  const userRefresh = args.userRefresh === true && refreshProvider != null && mode === "force";
  if (!catalogBridgeAvailable(scopeKey)) return { status: "unavailable" };
  // The account answers this pin, not a computer: there is no catalog to read.
  if (!isPersonalChatCatalogScopeKey(scopeKey) && isAccountAnsweredPin(pin)) return { status: "unavailable" };
  // The same answer the refused call gave, without the call.
  if (catalogReadHasNoProject(scopeKey, pin)) return { status: "error" };

  // A read started before the machine's last change is not joined: its
  // answer may predate the change (`rememberRuntimeCatalog` drops it).
  const invalidationGeneration = runtimeCatalogScopeInvalidationGeneration(scopeKey);
  const requestKey = `${scopeKey}|${mode}:${refreshProvider ?? "all"}:${cursorSource ?? "all"}${userRefresh ? ":user" : ""}#${invalidationGeneration}`;
  const existing = getRuntimeCatalogRequest(requestKey);
  if (existing) return await existing;

  const scopeSerial = reserveRuntimeCatalogScope(scopeKey);
  noteRuntimeCatalogScopePin(scopeKey, pin);
  const fetchArgs = {
    mode,
    ...(refreshProvider ? { refreshProvider } : {}),
    ...(cursorSource ? { cursorSource } : {}),
    ...(userRefresh ? { userRefresh: true } : {}),
  };
  const request: Promise<SharedCatalogFetchResult> = (async () => {
    try {
      const next = await requestModelCatalog(fetchArgs, {
        catalogScopeKey: scopeKey,
        ...(pin ? { pin } : {}),
      });
      const visible = rememberRuntimeCatalog(next, { ...fetchArgs, scopeKey, scopeSerial, invalidationGeneration });
      noteLiveCloudComputerCatalog(pin, visible, { askedAll: mode === "force" && !refreshProvider });
      return { status: "ok", catalog: visible };
    } catch {
      return { status: "error" };
    }
  })();
  setRuntimeCatalogRequest(requestKey, request);
  void request.finally(() => {
    clearRuntimeCatalogRequest(requestKey, request);
  });
  return await request;
}

/**
 * Read one machine's catalog again after it went missing or out of date.
 *
 * Reads only: `agentChat.modelCatalog` is a declared read in every mode, so
 * none of this wakes a sleeping computer. With a provider, that provider is
 * probed again. Without one, the host answers from its cache and says whether
 * it is stale (a sign-in or an inventory change marks it); only then is the
 * full list rebuilt, and that request joins the rebuild the host already
 * started for the stale answer instead of running a second one.
 */
export async function refreshRuntimeCatalogScope(args: {
  scopeKey: string;
  pin?: OpenProjectBinding | null;
  refreshProvider?: AgentChatModelCatalogRefreshProvider;
}): Promise<SharedCatalogFetchResult> {
  const { scopeKey, pin, refreshProvider } = args;
  if (refreshProvider) {
    return await fetchSharedRuntimeCatalog({ scopeKey, mode: "force", refreshProvider, pin });
  }
  const first = await fetchSharedRuntimeCatalog({ scopeKey, mode: "refresh-stale", pin });
  if (first.status !== "ok" || first.catalog.stale !== true) return first;
  return await fetchSharedRuntimeCatalog({ scopeKey, mode: "force", pin });
}

/**
 * Something on one machine changed what its agents can run (a provider set
 * up, signed in, given a key). Mark every catalog this window holds for that
 * machine out of date, so the "@" menu, the picker and the effort control
 * look again, and re-read each one through the pin it was read with: a chat's
 * project copy on that computer has its own OpenCode inventory, so the
 * Settings page's machine pin alone would not reach it.
 */
export function refreshRuntimeCatalogsForMachine(
  pin: OpenProjectBinding | null | undefined,
  options?: { refreshProvider?: AgentChatModelCatalogRefreshProvider; revalidateStatus?: boolean },
): Promise<void> {
  const scopes = runtimeCatalogScopesForMachine(pin);
  const stamp = options?.revalidateStatus ? accountReadStamp() : null;
  for (const scope of scopes) invalidateRuntimeCatalogScope(scope.scopeKey);
  return Promise.all(scopes.map(async (scope) => {
    const generation = runtimeCatalogScopeInvalidationGeneration(scope.scopeKey);
    await refreshRuntimeCatalogScope({ ...scope, refreshProvider: options?.refreshProvider });
    // A change from another computer's Settings page also needs the status
    // that decides whether this project's model rows can be selected.
    if (!stamp || !scope.pin || isPersonalChatCatalogScopeKey(scope.scopeKey)) return;
    if (!isAccountReadCurrent(stamp) || generation !== runtimeCatalogScopeInvalidationGeneration(scope.scopeKey)) return;
    // The bound copy also has a preload cache that can predate the switch.
    await getAiStatusCached({ projectRoot: scope.pin.rootPath, pin: scope.pin, force: true }).catch(() => undefined);
  })).then(() => undefined);
}
