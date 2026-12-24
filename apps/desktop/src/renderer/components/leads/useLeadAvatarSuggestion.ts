import { useDeferredValue, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  buildLeadAvatarJevCriteria,
  lookupLeadCatalogItem,
  matchLeadPresetLocally,
  type LeadAvatarCatalogItem,
} from "../../../shared/lead";
import type { JevChoiceQuestion, JevDecideRequest, OpenProjectBinding } from "../../../shared/types";
import { selectActiveProjectStateKey, useAppStore } from "../../state/appStore";
import type { ComposerDraftStore } from "../chat/chatLiveEvents";
import { stripPendingAttachmentTokens } from "../chat/composerPendingAttachmentChip";
import { publishLeadDraftAvatar, type LeadDraftAvatar } from "./leadApi";

/** Typing has to pause this long before Jev is asked: about one call per thought. */
const LEAD_AVATAR_SETTLE_MS = 650;
const LEAD_AVATAR_MIN_CHARS = 8;
const LEAD_AVATAR_MAX_CHARS = 1_000;
const LEAD_AVATAR_MIN_CONFIDENCE = 0.5;
const LEAD_AVATAR_CACHE_MAX = 50;

/** `undefined` means Jev could not answer, so the same words may be asked about again. */
async function requestLeadAvatarSuggestion(
  state: string,
  pin: OpenProjectBinding,
): Promise<LeadAvatarCatalogItem | null | undefined> {
  const request: JevDecideRequest<{ avatar: JevChoiceQuestion }> = {
    feature: "lead_avatar",
    state,
    questions: {
      avatar: {
        type: "choice",
        instructions: "Choose the character that best stands for the main subject of this work. Prefer the specific subject (a product area, system or activity) over a general one.",
        criteria: buildLeadAvatarJevCriteria(),
      },
    },
    priority: "interactive",
  };
  try {
    const answer = (await window.ade.ai.jevDecide(request, pin))?.avatar;
    if (!answer || answer.type !== "choice") return undefined;
    return answer.confidence >= LEAD_AVATAR_MIN_CONFIDENCE ? lookupLeadCatalogItem(answer.choice) : null;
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
export function useLeadAvatarSuggestion({
  draftText,
  enabled,
  pin,
  pinKey,
}: {
  draftText: string;
  enabled: boolean;
  pin: OpenProjectBinding | null;
  pinKey: string | null;
}): LeadAvatarCatalogItem | null {
  const text = draftText.trim();
  const local = useMemo(() => (enabled ? matchLeadPresetLocally(text) : null), [enabled, text]);
  const localId = local?.spec.id ?? null;
  const [settled, setSettled] = useState<{ item: LeadAvatarCatalogItem; localId: string | null } | null>(null);
  const cacheRef = useRef(new Map<string, LeadAvatarCatalogItem | null>());

  useEffect(() => {
    if (!enabled || !text) {
      setSettled(null);
      return undefined;
    }
    if (!pin || Array.from(text).length < LEAD_AVATAR_MIN_CHARS) return undefined;
    const state = text.slice(0, LEAD_AVATAR_MAX_CHARS);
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
    // Pin identity is carried by pinKey so rebuilt pin objects don't restart a
    // pending suggestion for the same machine.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, localId, pinKey, text]);

  if (!enabled || !text) return null;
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
  const item = useLeadAvatarSuggestion({ draftText, enabled: true, pin, pinKey: pin?.key ?? null });
  const avatar = useMemo<LeadDraftAvatar | null>(
    () => (item ? { definition: item.spec, color: item.defaultColor, eyeColor: item.eyeColor ?? null } : null),
    [item],
  );
  const hasText = draftText.trim().length > 0;
  useEffect(() => {
    publishLeadDraftAvatar(scopeKey, avatar, hasText);
  }, [avatar, hasText, scopeKey]);
  return null;
}
