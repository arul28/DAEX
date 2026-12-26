import { useSyncExternalStore } from "react";
import {
  DEFAULT_LEAD_DRAFT_AVATAR,
  createDefaultLeadConfig,
  type LeadAvatarSpec,
  type SessionLeadConfig,
} from "../../../shared/lead";

/* ── The new-chat page's Lead draft ──
 * Whether the open draft starts a Lead, and the avatar its words suggest, per
 * project tab. A store of its own: the avatar changes while the person types,
 * and only the Lead pill may render for that, never the draft or its page.
 */

export type LeadDraftAvatar = {
  definition: LeadAvatarSpec;
  color: string;
  eyeColor: string | null;
};

type LeadDraft = {
  isLead: boolean;
  /** The avatar the words in the box suggest now. */
  avatar: LeadDraftAvatar | null;
  /** `promotedAt` of the Lead sent from this draft, one for every try; null until a send, and once a new Lead was asked for. */
  sentAt: string | null;
};

const EMPTY_LEAD_DRAFT: LeadDraft = { isLead: false, avatar: null, sentAt: null };
const LEAD_DRAFT_MODE_PREFIX = "ade.lead.draftMode.v1:";
const leadDrafts = new Map<string, LeadDraft>();
const leadDraftListeners = new Set<() => void>();

function readLeadDraft(scopeKey: string | null): LeadDraft {
  const key = scopeKey ?? "";
  const known = leadDrafts.get(key);
  if (known) return known;
  let isLead = false;
  try {
    // The draft's text comes back after a reload; what it starts does too.
    isLead = window.sessionStorage.getItem(LEAD_DRAFT_MODE_PREFIX + key) === "1";
  } catch {
    // No storage: a plain chat draft.
  }
  const draft = isLead ? { ...EMPTY_LEAD_DRAFT, isLead } : EMPTY_LEAD_DRAFT;
  leadDrafts.set(key, draft);
  return draft;
}

function writeLeadDraft(scopeKey: string | null, patch: Partial<LeadDraft>): void {
  const key = scopeKey ?? "";
  const current = readLeadDraft(scopeKey);
  const next = { ...current, ...patch };
  if (next.isLead === current.isLead && next.avatar === current.avatar && next.sentAt === current.sentAt) return;
  leadDrafts.set(key, next);
  if (next.isLead !== current.isLead) {
    try {
      if (next.isLead) window.sessionStorage.setItem(LEAD_DRAFT_MODE_PREFIX + key, "1");
      else window.sessionStorage.removeItem(LEAD_DRAFT_MODE_PREFIX + key);
    } catch {
      // Kept until the reload.
    }
  }
  for (const listener of [...leadDraftListeners]) listener();
}

function subscribeLeadDrafts(listener: () => void): () => void {
  leadDraftListeners.add(listener);
  return () => leadDraftListeners.delete(listener);
}

export function setLeadDraftMode(scopeKey: string | null, isLead: boolean): void {
  writeLeadDraft(scopeKey, isLead ? { isLead, sentAt: null } : EMPTY_LEAD_DRAFT);
}

export function publishLeadDraftAvatar(scopeKey: string | null, avatar: LeadDraftAvatar | null): void {
  writeLeadDraft(scopeKey, { avatar });
}

/** The Lead this draft becomes when it is sent now: it starts with the face its pill shows. */
export function sendLeadDraft(scopeKey: string | null): SessionLeadConfig {
  const draft = readLeadDraft(scopeKey);
  const avatar = draft.avatar ?? DEFAULT_LEAD_DRAFT_AVATAR;
  const lead = createDefaultLeadConfig({
    // A second press while the first is on its way sends the same Lead, so either one ends the draft.
    promotedAt: draft.sentAt ?? undefined,
    definition: avatar.definition,
    color: avatar.color,
    material: "fluffy",
  });
  const { eyeColor: _seedEyeColor, ...look } = lead.avatar;
  writeLeadDraft(scopeKey, { sentAt: lead.promotedAt });
  return { ...lead, avatar: { ...look, ...(avatar.eyeColor ? { eyeColor: avatar.eyeColor } : {}) } };
}

/** Ends Lead mode once `lead` is on its way. A Lead asked for since then stays. */
export function endLeadDraft(scopeKey: string | null, lead: SessionLeadConfig): void {
  if (readLeadDraft(scopeKey).sentAt === lead.promotedAt) setLeadDraftMode(scopeKey, false);
}

export function useLeadDraftMode(scopeKey: string | null): boolean {
  return useSyncExternalStore(subscribeLeadDrafts, () => readLeadDraft(scopeKey).isLead);
}

export function useLeadDraftAvatar(scopeKey: string | null): LeadDraftAvatar | null {
  return useSyncExternalStore(subscribeLeadDrafts, () => readLeadDraft(scopeKey).avatar);
}

/* ── The Lead a launch carries ──
 * A send works from a snapshot of the draft (`DraftLaunchSnapshot`), which
 * outlives the box it was read from. The Lead travels on it, so every way to
 * start the chat finds the same one.
 */

export type WithLaunchLead<T extends object> = T & { lead?: SessionLeadConfig | null };

export function launchLeadOf(snapshot: object | null | undefined): SessionLeadConfig | null {
  return (snapshot as WithLaunchLead<object> | null | undefined)?.lead ?? null;
}
