import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  AgentChatModelCatalog,
  OpenProjectBinding,
  PersonalChatAction,
  PersonalChatActionArgs,
} from "../../../shared/types";
import type { ChatPaneScope } from "../chat/agentChatApi";
import {
  agentChatModelCatalogHasAvailableModels,
  descriptorsFromAgentChatModelCatalog,
  personalChatCatalogScopeKey,
  registerPersonalCatalogReader,
} from "../shared/ModelPicker/modelCatalog";
import {
  beginRuntimeCatalogRead,
  getSharedRuntimeCatalog,
  rememberRuntimeCatalog,
  reserveRuntimeCatalogScope,
  runtimeCatalogScopeInvalidationGeneration,
  runtimeCatalogScopeNeedsRefresh,
} from "../shared/ModelPicker/runtimeCatalogCache";
import { useRuntimeCatalogVersion } from "../shared/ModelPicker/useRuntimeCatalogVersion";
import { createPersonalAgentChatApi, personalCallResult, type PersonalChatsBridge } from "./personalAgentChatApi";
import { personalAttachmentBinding } from "./personalAttachmentMachine";
import { boundMachineIdFor, callPersonalOn, personalAgentChatApiFor } from "./personalChatMachines";
import { useAppStore } from "../../state/appStore";
import { isWebClientMode } from "../../lib/webClientMode";
import { BRAND } from "../../../shared/brand";
import { isAdeFreeModelId } from "../../../shared/adeFreeModels";
import { useCloudAccount } from "../../state/cloudAccountStore";
import { useAccountOwnedDropEpoch } from "../../state/accountOwnedCaches";
import { accountReadStamp, isAccountReadCurrent } from "../../state/accountScopedStorage";

/**
 * The machine's personal-chat bridge. Resolved per call, so a runtime without
 * personal chats surfaces as a call error in the page rather than a render crash.
 */
export function personalChatsBridge(): PersonalChatsBridge {
  const candidate = (window.ade as typeof window.ade & { personalChats?: PersonalChatsBridge }).personalChats;
  if (!candidate) throw new Error(`Personal chats are not available in this ${BRAND.NAME} runtime.`);
  return candidate;
}

export async function callPersonal<T, A extends PersonalChatAction = PersonalChatAction>(
  action: A,
  args?: PersonalChatActionArgs<A>,
): Promise<T> {
  const request = (args === undefined ? { action } : { action, args }) as Parameters<PersonalChatsBridge["call"]>[0];
  return personalCallResult<T>(await personalChatsBridge().call(request));
}

/**
 * The window's bound machine as a personal Chats catalog scope: the Browser
 * tab's docked chat, and the Chats page's handle on that dock. The Chats page
 * itself names each machine with `personalChatsMachineTargetKey`.
 */
export function resolvePersonalChatsCatalogTargetKey(
  projectBinding: OpenProjectBinding | null | undefined,
): string {
  return projectBinding?.kind === "remote" ? projectBinding.key : "local-machine";
}

export type PersonalChatPaneScope = {
  /** The one routing decision for a pane: every chat call goes to this machine's personal scope. */
  chatScope: ChatPaneScope;
  catalog: AgentChatModelCatalog | null;
  /** The personal catalog's models, registered under its scope key for the pane's model picker. */
  availableModelIds: string[];
  /** The catalog loaded and has no model: no connected provider. Never true while it is loading. */
  providerUnavailable: boolean;
};

/**
 * What an `AgentChatPane` needs to run a chat with no project: the personal
 * API scope and the personal model catalog, both for the machine `targetKey`
 * names. Shared by the Chats page and the Browser tab's docked chat, so the two
 * surfaces route and pick models the same way.
 *
 * `machineId` sends every call to that machine (the Chats page, which lists
 * every machine's chats); left out, calls go to the window's bound machine
 * (the Browser tab's dock). `targetKey` must change with it.
 *
 * The scope is rebuilt per machine so a switched window never keeps polling the
 * previous machine's stream; the catalog resets and reloads with it.
 */
export function usePersonalChatPaneScope(
  targetKey: string,
  options: {
    enabled?: boolean;
    machineId?: string | null;
    machineName?: string | null;
    onError?: (message: string) => void;
  } = {},
): PersonalChatPaneScope {
  const enabled = options.enabled ?? true;
  const machineId = options.machineId ?? null;
  const machineName = options.machineName ?? null;
  const machineIdRef = useRef(machineId);
  machineIdRef.current = machineId;
  const onErrorRef = useRef(options.onError);
  onErrorRef.current = options.onError;
  const personalCatalogScopeKey = personalChatCatalogScopeKey(targetKey);
  const personalCatalogScopeKeyRef = useRef(personalCatalogScopeKey);
  personalCatalogScopeKeyRef.current = personalCatalogScopeKey;
  const accountDropEpoch = useAccountOwnedDropEpoch();
  const accountDropEpochRef = useRef(accountDropEpoch);
  accountDropEpochRef.current = accountDropEpoch;
  // Bind held catalog state to (machine scope, account drop epoch) so switching
  // an idle personal draft from machine A -> B (or changing accounts) never
  // parses A's catalog under B's scope key before the effect settles.
  const [catalogState, setCatalogState] = useState<{
    scopeKey: string;
    dropEpoch: number;
    catalog: AgentChatModelCatalog | null;
  }>(() => ({
    scopeKey: personalCatalogScopeKey,
    dropEpoch: accountDropEpoch,
    catalog: getSharedRuntimeCatalog(personalCatalogScopeKey),
  }));
  const catalog = catalogState.scopeKey === personalCatalogScopeKey && catalogState.dropEpoch === accountDropEpoch
    ? catalogState.catalog
    : getSharedRuntimeCatalog(personalCatalogScopeKey);
  const generationRef = useRef(0);
  const requestSeqRef = useRef(0);

  // The window's machine when none is named (the Browser tab's dock shares the
  // Chats page's saved draft); a browser with no machine yet has none.
  const boundMachineId = useAppStore((state) => boundMachineIdFor(state.projectBinding));
  const attachmentMachineId = machineId
    ? enabled ? machineId : null
    : isWebClientMode() ? null : boundMachineId;

  const chatScope = useMemo<ChatPaneScope>(() => ({
    kind: "personal",
    agentChat: machineId
      ? personalAgentChatApiFor(machineId)
      : createPersonalAgentChatApi({
          call: (request) => personalChatsBridge().call(request),
          streamEvents: (request) => personalChatsBridge().streamEvents(request),
        }),
    modelCatalogScopeKey: personalCatalogScopeKey,
    machineName,
    attachmentBinding: attachmentMachineId ? personalAttachmentBinding(attachmentMachineId) : null,
    cloudMachine: machineId ? { machineKey: machineId, targetId: machineId } : null,
    openChatTarget: (sessionId) => (
      machineId
        ? { kind: "route", route: `/bots/chat/${encodeURIComponent(machineId)}/${encodeURIComponent(sessionId)}` }
        : { kind: "route", route: `/bots?chat=${encodeURIComponent(sessionId)}` }
    ),
  }), [attachmentMachineId, machineId, machineName, personalCatalogScopeKey]);

  /** The request id of the pane's own load while it runs; null once it settled. */
  const ownLoadInFlightRef = useRef<number | null>(null);

  const loadModelCatalog = useCallback(async (generation: number) => {
    const requestId = ++requestSeqRef.current;
    ownLoadInFlightRef.current = requestId;
    const scopeKey = personalCatalogScopeKeyRef.current;
    const dropEpochAtStart = accountDropEpochRef.current;
    const readStamp = accountReadStamp();
    const current = () => (
      generation === generationRef.current
      && requestId === requestSeqRef.current
      && scopeKey === personalCatalogScopeKeyRef.current
      && dropEpochAtStart === accountDropEpochRef.current
      && isAccountReadCurrent(readStamp)
    );
    const scopeSerial = reserveRuntimeCatalogScope(scopeKey);
    const invalidationGeneration = runtimeCatalogScopeInvalidationGeneration(scopeKey);
    const readSeq = beginRuntimeCatalogRead(scopeKey);
    const targetMachineId = machineIdRef.current;
    const readCatalog = (mode: "refresh-stale" | "force") => (targetMachineId
      ? callPersonalOn<AgentChatModelCatalog>(targetMachineId, "modelCatalog", { mode })
      : callPersonal<AgentChatModelCatalog>("modelCatalog", { mode }));
    try {
      let next = await readCatalog("refresh-stale");
      if (!current()) return;
      next = rememberRuntimeCatalog(next, {
        mode: "refresh-stale",
        scopeKey,
        scopeSerial,
        invalidationGeneration,
        readSeq,
      });
      setCatalogState({ scopeKey, dropEpoch: dropEpochAtStart, catalog: next });
      if (next.stale === true || !agentChatModelCatalogHasAvailableModels(next)) {
        const forceReadSeq = beginRuntimeCatalogRead(scopeKey);
        next = await readCatalog("force");
        if (current()) {
          next = rememberRuntimeCatalog(next, {
            mode: "force",
            scopeKey,
            scopeSerial,
            invalidationGeneration,
            readSeq: forceReadSeq,
          });
          setCatalogState({ scopeKey, dropEpoch: dropEpochAtStart, catalog: next });
        }
      }
    } catch (error) {
      // A load another answer replaced (a newer load, a Refresh the pane
      // took, unmount, or an account change) reports nothing.
      if (current()) throw error;
    } finally {
      if (ownLoadInFlightRef.current === requestId) ownLoadInFlightRef.current = null;
    }
  }, []);

  useEffect(() => {
    const generation = ++generationRef.current;
    requestSeqRef.current += 1;
    const readStamp = accountReadStamp();
    const cached = getSharedRuntimeCatalog(personalCatalogScopeKey);
    setCatalogState({ scopeKey: personalCatalogScopeKey, dropEpoch: accountDropEpoch, catalog: cached });
    if (
      enabled
      && !(
        cached
        && !runtimeCatalogScopeNeedsRefresh(personalCatalogScopeKey)
        && agentChatModelCatalogHasAvailableModels(cached)
      )
    ) {
      void loadModelCatalog(generation).catch((reason) => {
        if (generation !== generationRef.current || !isAccountReadCurrent(readStamp)) return;
        onErrorRef.current?.(reason instanceof Error ? reason.message : String(reason));
      });
    }
    return () => {
      // Invalidate any in-flight read on unmount, target change, or account
      // change so a late response never overwrites a newer reader's catalog.
      generationRef.current += 1;
      requestSeqRef.current += 1;
    };
  }, [accountDropEpoch, enabled, loadModelCatalog, personalCatalogScopeKey, targetKey]);

  // The picker's reads and Refresh for this bucket go to this pane's machine.
  // A layout effect, so it is registered before any child's ordinary effect
  // (the composer's first cached read) runs: React runs every layout effect in
  // the tree before the first passive one, while children's passive effects
  // run before this parent's.
  useLayoutEffect(() => {
    if (!enabled || !machineId) return;
    return registerPersonalCatalogReader(
      personalCatalogScopeKey,
      (args) => callPersonalOn<AgentChatModelCatalog>(machineId, "modelCatalog", args),
    );
  }, [enabled, machineId, personalCatalogScopeKey]);

  // A Refresh in the picker lands in the shared bucket for this machine; take
  // it, so the models it found are in this pane's list and can be picked.
  // Only a fresh list is taken, and taking it drops this pane's own load
  // still in flight: an older answer landing later must not undo it.
  const sharedCatalogVersion = useRuntimeCatalogVersion(personalCatalogScopeKey);
  const seenSharedVersionRef = useRef(sharedCatalogVersion);
  useEffect(() => {
    if (seenSharedVersionRef.current === sharedCatalogVersion) return;
    seenSharedVersionRef.current = sharedCatalogVersion;
    if (!enabled) return;
    // An invalidated or stale bucket is not a refreshed list: keep the pane's
    // own load, which may be the newer answer.
    if (runtimeCatalogScopeNeedsRefresh(personalCatalogScopeKey)) return;
    const shared = getSharedRuntimeCatalog(personalCatalogScopeKey);
    if (!shared) return;
    // A list with no usable model must not cancel the pane's own load still
    // running: that load forces a read for exactly that case. Once nothing is
    // loading, an empty fresh list is the current answer (the last provider
    // signed out) and is taken, so the pane stops offering those models.
    const ownLoadRunning = ownLoadInFlightRef.current !== null
      && ownLoadInFlightRef.current === requestSeqRef.current;
    if (ownLoadRunning && !agentChatModelCatalogHasAvailableModels(shared)) return;
    requestSeqRef.current += 1;
    setCatalogState({ scopeKey: personalCatalogScopeKey, dropEpoch: accountDropEpoch, catalog: shared });
  }, [accountDropEpoch, enabled, personalCatalogScopeKey, sharedCatalogVersion]);

  // ADE Free Models are the account's, not the machine catalog's (the picker
  // lists them from the account): once the person agreed, the page sends with
  // them too, so a picked one is never refused here.
  const freeModels = useCloudAccount(enabled)?.freeModels ?? null;
  const adeFreeIdsKey = freeModels?.available && freeModels.consent === "granted"
    ? freeModels.modelIds.filter(isAdeFreeModelId).join("\n")
    : "";
  const availableModelIds = useMemo(() => {
    const ids = catalog ? descriptorsFromAgentChatModelCatalog(catalog, undefined, personalCatalogScopeKey).availableModelIds : [];
    if (!adeFreeIdsKey) return ids;
    const merged = new Set(ids);
    for (const id of adeFreeIdsKey.split("\n")) merged.add(id);
    return [...merged];
  }, [adeFreeIdsKey, catalog, personalCatalogScopeKey]);

  return {
    chatScope,
    catalog,
    availableModelIds,
    providerUnavailable: catalog !== null && availableModelIds.length === 0,
  };
}
