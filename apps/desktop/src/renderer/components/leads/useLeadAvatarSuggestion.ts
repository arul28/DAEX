import { useDeferredValue, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  LEAD_AVATAR_JEV_MAX_CHARS,
  buildLeadAvatarJevQuestion,
  matchLeadPresetLocally,
  resolveLeadAvatarJevChoice,
  type LeadAvatarCatalogItem,
} from "../../../shared/lead";
import type { JevChoiceQuestion, JevDecideRequest, OpenProjectBinding } from "../../../shared/types";
import { selectActiveProjectStateKey, useAppStore } from "../../state/appStore";
import type { ComposerDraftStore } from "../chat/chatLiveEvents";
import { stripPendingAttachmentTokens } from "../chat/composerPendingAttachmentChip";
import { publishLeadDraftAvatar, type LeadDraftAvatar } from "./leadDraft";

/** Typing has to pause this long before Jev is asked: about one call per thought. */
const LEAD_AVATAR_SETTLE_MS = 650;
const LEAD_AVATAR_MIN_CHARS = 8;
const LEAD_AVATAR_CACHE_MAX = 50;

/** `undefined` means Jev could not answer, so the same words may be asked about again. */
async function requestLeadAvatarSuggestion(
  state: string,
  pin: OpenProjectBinding,
): Promise<LeadAvatarCatalogItem | null | undefined> {
  const request: JevDecideRequest<{ avatar: JevChoiceQuestion }> = {
    feature: "lead_avatar",
    state,
    questions: { avatar: buildLeadAvatarJevQuestion() },
    priority: "interactive",
  };
  try {
    const answer = (await window.ade.ai.jevDecide(request, pin))?.avatar;
    return answer?.type === "choice" ? resolveLeadAvatarJevChoice(answer) : undefined;
  } catch {
    // Jev is optional: the local match stands.
    return undefined;
  }
}

/**
 * The catalog character that fits a new Lead's draft: matched from its words at
 * once, then settled by Jev when typing pauses. Null while nothing fits.
 *
 * Jev's pick holds while the person writes on, until the words point the local
 * match somewhere new. Without that it would flick back on every key.
 */
function useLeadAvatarSuggestion(
  draftText: string,
  pin: OpenProjectBinding | null,
): LeadAvatarCatalogItem | null {
  const text = draftText.trim();
  const local = useMemo(() => matchLeadPresetLocally(text), [text]);
  const localId = local?.spec.id ?? null;
  const [settled, setSettled] = useState<{ item: LeadAvatarCatalogItem; localId: string | null } | null>(null);
  const cacheRef = useRef(new Map<string, LeadAvatarCatalogItem | null>());

  useEffect(() => {
    if (!text) {
      setSettled(null);
      return undefined;
    }
    if (!pin || Array.from(text).length < LEAD_AVATAR_MIN_CHARS) return undefined;
    const state = text.slice(0, LEAD_AVATAR_JEV_MAX_CHARS);
    let cancelled = false;
    const settle = (item: LeadAvatarCatalogItem | null) => setSettled(item ? { item, localId } : null);
    if (cacheRef.current.has(state)) {
      settle(cacheRef.current.get(state) ?? null);
      return undefined;
    }
    const timer = window.setTimeout(() => {
      void requestLeadAvatarSuggestion(state, pin).then((item) => {
        if (item === undefined) return;
        if (cacheRef.current.size >= LEAD_AVATAR_CACHE_MAX) cacheRef.current.clear();
        cacheRef.current.set(state, item);
        if (!cancelled) settle(item);
      });
    }, LEAD_AVATAR_SETTLE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // A rebuilt pin object for the same machine must not restart a pending suggestion.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [localId, pin?.key, text]);

  if (!text) return null;
  return settled && settled.localId === localId ? settled.item : local;
}

/**
 * Publishes the avatar a Lead draft's words suggest, for the Lead pill and the
 * send. It draws nothing and reads the draft store itself, so typing renders
 * neither the composer's pane nor the page. Matching is deferred: a fast typist
 * never waits for it.
 */
export function LeadDraftAvatarPublisher({
  draftStore,
  pin,
}: {
  draftStore: Pick<ComposerDraftStore, "get" | "subscribe">;
  pin: OpenProjectBinding | null;
}): null {
  const scopeKey = useAppStore(selectActiveProjectStateKey);
  const draftText = useDeferredValue(
    useSyncExternalStore(draftStore.subscribe, () => stripPendingAttachmentTokens(draftStore.get())),
  );
  const item = useLeadAvatarSuggestion(draftText, pin);
  const avatar = useMemo<LeadDraftAvatar | null>(
    () => (item ? { definition: item.spec, color: item.defaultColor, eyeColor: item.eyeColor ?? null } : null),
    [item],
  );
  useEffect(() => {
    publishLeadDraftAvatar(scopeKey, avatar);
  }, [avatar, scopeKey]);
  return null;
}
