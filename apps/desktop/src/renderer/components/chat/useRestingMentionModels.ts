import { useCallback, useMemo, useRef, useState } from "react";
import { cloudMentionSnapshotCatalog } from "../../../shared/cloudMentionSnapshot";
import type { OpenProjectBinding } from "../../../shared/types";
import { resolveAdeCloudDraftModelIds, useCloudModelCatalog } from "../../state/cloudModelCatalog";
import {
  getSharedRuntimeCatalog,
  noteRuntimeCatalogScopePin,
  rememberRuntimeCatalog,
} from "../shared/ModelPicker/runtimeCatalogCache";
import { restingMentionSnapshot } from "./cloudMentionSnapshotCache";

/**
 * The "@" menu's models while the chat's DAEX Cloud computer can't be asked.
 *
 * A window knows a computer's models only from a read it made while that
 * computer was awake, so on another device, or after a restart of the app,
 * "@neon" found nothing. The computer saves its model list before it rests
 * (`cloudMentionSnapshot.ts`), and that copy goes where its live answer would
 * go (`runtimeCatalogCache`). With no copy (an older DAEX, a deleted
 * computer) the menu offers the models DAEX Cloud lists for every computer,
 * and says that some may be missing.
 */
export function useRestingMentionModels(args: {
  sessionId: string | null;
  /** The chat's computer is asleep or deleted. */
  away: boolean;
  scopeKey: string;
  pin: OpenProjectBinding | null;
  /** The computer's models as this window knows them. */
  knownIds: string[];
}): {
  ids: string[];
  /** Null while the computer can be asked itself. Answers whether the list is whole. */
  readSaved: (() => Promise<boolean>) | null;
} {
  const { sessionId, away, scopeKey, pin, knownIds } = args;
  const pinRef = useRef(pin);
  pinRef.current = pin;
  // The chat whose computer saved no list.
  const [unsavedFor, setUnsavedFor] = useState<string | null>(null);
  const usesCloudList = away && sessionId != null && unsavedFor === sessionId;
  const cloudCatalog = useCloudModelCatalog(usesCloudList).catalog;

  const read = useCallback(async (): Promise<boolean> => {
    if (!sessionId) return false;
    // The person can open another computer's chat during the read.
    const readPin = pinRef.current;
    const saved = (await restingMentionSnapshot(sessionId, { waitMs: null }))?.snapshot ?? null;
    const catalog = saved ? cloudMentionSnapshotCatalog(saved) : null;
    const held = getSharedRuntimeCatalog(scopeKey);
    // An empty list is a read that found no computer to ask.
    const known = held?.groups.length ? held : null;
    if (!saved || !catalog) {
      if (!known) setUnsavedFor(sessionId);
      return known != null;
    }
    setUnsavedFor((chat) => (chat === sessionId ? null : chat));
    // A list cut to fit its copy never takes the place of a whole one.
    if (!known || (Date.parse(known.fetchedAt) < saved.savedAt && !saved.models?.truncated)) {
      rememberRuntimeCatalog(catalog, { mode: "cached", scopeKey });
      noteRuntimeCatalogScopePin(scopeKey, readPin);
    }
    return saved.models?.truncated !== true;
  }, [scopeKey, sessionId]);

  const ids = useMemo(
    () => (usesCloudList && cloudCatalog ? [...new Set([...knownIds, ...resolveAdeCloudDraftModelIds(cloudCatalog)])] : knownIds),
    [cloudCatalog, knownIds, usesCloudList],
  );
  return { ids, readSaved: away && sessionId ? read : null };
}
