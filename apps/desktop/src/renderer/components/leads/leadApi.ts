import { useSyncExternalStore } from "react";
import type {
  LeadAvatarMaterial,
  LeadAvatarSpec,
  SessionLeadConfig,
} from "../../../shared/lead";
import {
  isSessionSnoozed,
  type CanonicalSessionState,
  type SessionLiveness,
} from "../../../shared/sessionCanonicalState";
import { unwrapParentSessionId } from "../../../shared/sessionSpawnNesting";
import type {
  LaneSummary,
  OpenProjectBinding,
  TerminalSessionSummary,
} from "../../../shared/types";

export type LeadCrossMachineSlice = {
  machineId: string;
  machineName: string;
  binding?: OpenProjectBinding | null;
  lanes: readonly LaneSummary[];
  sessions: readonly TerminalSessionSummary[];
};

export type SetLeadArgs = {
  sessionId: string;
  lead: SessionLeadConfig | null;
  generateAvatar?: boolean;
  avatarPrompt?: string | null;
};

export type GenerateLeadAvatarArgs = {
  sessionId: string;
  prompt?: string | null;
  color?: string | null;
  material?: LeadAvatarMaterial | null;
};

type SessionsLeadApi = {
  setLead?: (
    args: SetLeadArgs,
    pin?: OpenProjectBinding | null,
  ) => Promise<TerminalSessionSummary | null>;
  generateLeadAvatar?: (
    args: GenerateLeadAvatarArgs,
    pin?: OpenProjectBinding | null,
  ) => Promise<TerminalSessionSummary | null>;
};

function getSessionsLeadApi(): SessionsLeadApi | null {
  if (typeof window === "undefined") return null;
  const sessions = window.ade?.sessions as (typeof window.ade.sessions & SessionsLeadApi) | undefined;
  return sessions ?? null;
}

export function isLeadApiAvailable(): boolean {
  return typeof getSessionsLeadApi()?.setLead === "function";
}

/* ── Optimistic Lead config overlay ──
 * Keeps swatch/material/shape clicks instant (0ms) while the IPC write
 * and `sessions:changed` push settle. Entries expire automatically if the
 * backend doesn't echo back within 15s (50s for a drawing, which the backend
 * gives 45s), or clear immediately on write failure.
 */

type OptimisticEntry = {
  lead: SessionLeadConfig | null;
  setAtMs: number;
  ttlMs: number;
};

const OPTIMISTIC_TTL_MS = 15_000;
/** Only for a drawing still under way: longer than the backend may take, so its ring never drops out early. */
const OPTIMISTIC_GENERATING_TTL_MS = 50_000;
const optimisticLeads = new Map<string, OptimisticEntry>();
const optimisticListeners = new Set<() => void>();
let optimisticVersion = 0;

function emitOptimisticLeads(): void {
  optimisticVersion += 1;
  for (const listener of optimisticListeners) listener();
}

function subscribeOptimisticLeads(listener: () => void): () => void {
  optimisticListeners.add(listener);
  return () => optimisticListeners.delete(listener);
}

function getOptimisticVersion(): number {
  return optimisticVersion;
}

export function setOptimisticLead(
  sessionId: string,
  lead: SessionLeadConfig | null,
  ttlMs = OPTIMISTIC_TTL_MS,
): void {
  if (!sessionId) return;
  optimisticLeads.set(sessionId, { lead, setAtMs: Date.now(), ttlMs });
  emitOptimisticLeads();
}

export function clearOptimisticLead(sessionId: string): void {
  if (!optimisticLeads.delete(sessionId)) return;
  emitOptimisticLeads();
}

export function resolveEffectiveLead(
  sessionId: string | null | undefined,
  persistedLead: SessionLeadConfig | null | undefined,
): SessionLeadConfig | null {
  const id = sessionId?.trim();
  if (!id) return persistedLead ?? null;
  const entry = optimisticLeads.get(id);
  if (!entry) return persistedLead ?? null;
  if (Date.now() - entry.setAtMs > entry.ttlMs) {
    optimisticLeads.delete(id);
    return persistedLead ?? null;
  }
  return entry.lead;
}

/** Subscribe to optimistic Lead updates for React components. */
export function useOptimisticLeadVersion(): number {
  return useSyncExternalStore(subscribeOptimisticLeads, getOptimisticVersion, getOptimisticVersion);
}

export function useEffectiveSessionLead(
  sessionId: string | null | undefined,
  persistedLead: SessionLeadConfig | null | undefined,
): SessionLeadConfig | null {
  useOptimisticLeadVersion();
  return resolveEffectiveLead(sessionId, persistedLead);
}

export async function setSessionLead(
  args: SetLeadArgs,
  pin?: OpenProjectBinding | null,
): Promise<TerminalSessionSummary | null> {
  const api = getSessionsLeadApi();
  if (typeof api?.setLead !== "function") {
    throw new Error("This version of DAEX doesn't support Leads yet.");
  }
  setOptimisticLead(args.sessionId, args.lead);
  try {
    const updated = await api.setLead(args, pin ?? null);
    if (updated) {
      setOptimisticLead(args.sessionId, updated.lead ?? null);
    } else {
      clearOptimisticLead(args.sessionId);
    }
    return updated ?? null;
  } catch (error) {
    clearOptimisticLead(args.sessionId);
    throw error;
  }
}

export async function generateSessionLeadAvatar(
  args: GenerateLeadAvatarArgs,
  pin?: OpenProjectBinding | null,
  currentLead?: SessionLeadConfig | null,
): Promise<TerminalSessionSummary | null> {
  const api = getSessionsLeadApi();
  if (typeof api?.generateLeadAvatar !== "function") {
    throw new Error("This version of DAEX doesn't support Lead avatar generation yet.");
  }
  if (currentLead) {
    setOptimisticLead(args.sessionId, {
      ...currentLead,
      avatar: {
        ...currentLead.avatar,
        ...(args.color ? { color: args.color } : {}),
        ...(args.material ? { material: args.material } : {}),
        ...(args.prompt !== undefined ? { prompt: args.prompt } : {}),
        generating: true,
      },
    }, OPTIMISTIC_GENERATING_TTL_MS);
  }
  try {
    const updated = await api.generateLeadAvatar(args, pin ?? null);
    if (updated) {
      setOptimisticLead(args.sessionId, updated.lead ?? null);
    } else {
      clearOptimisticLead(args.sessionId);
    }
    return updated ?? null;
  } catch (error) {
    clearOptimisticLead(args.sessionId);
    throw error;
  }
}

/**
 * A Lead at work, or one that only waits: snoozed, or resting on a watched pull
 * request or a monitor. The canonical phase calls a watch `running` too.
 */
export function leadWorkOrWait(
  session: Pick<TerminalSessionSummary, "snoozedUntil">,
  phase: CanonicalSessionState["phase"],
  liveness: SessionLiveness | null,
  nowMs: number,
): { isLeadRunning: boolean; isWaiting: boolean } {
  const watching = liveness === "pr_watch" || liveness === "monitoring";
  const isLeadRunning = (phase === "running" || phase === "starting") && !watching;
  return { isLeadRunning, isWaiting: !isLeadRunning && (watching || isSessionSnoozed(session, nowMs)) };
}

/* ── Cross-lane / cross-machine Lead crew discovery (store reads only, zero polling) ── */

export type LeadManagedChildEntry = {
  session: TerminalSessionSummary;
  lane: LaneSummary | null;
  binding: OpenProjectBinding | null;
  machineId: string | null;
  machineName: string | null;
};

export function collectLeadManagedChildren(args: {
  leadSessionId: string;
  localSessions: readonly TerminalSessionSummary[];
  localLanes: readonly LaneSummary[];
  localBinding?: OpenProjectBinding | null;
  crossMachineSlices?: Readonly<Record<string, LeadCrossMachineSlice>> | null;
}): LeadManagedChildEntry[] {
  const leadId = args.leadSessionId.trim();
  if (!leadId) return [];

  const localLaneById = new Map<string, LaneSummary>();
  for (const lane of args.localLanes) localLaneById.set(lane.id, lane);

  const byId = new Map<string, LeadManagedChildEntry>();

  const consider = (
    session: TerminalSessionSummary,
    lane: LaneSummary | null,
    binding: OpenProjectBinding | null,
    machineId: string | null,
    machineName: string | null,
  ) => {
    if (session.id === leadId || session.archivedAt) return;
    if (session.spawnKind !== "subagent") return;
    if (byId.has(session.id)) return;
    const parentId = unwrapParentSessionId(session.orchestrationParentSessionId);
    if (parentId !== leadId) return;
    byId.set(session.id, { session, lane, binding, machineId, machineName });
  };

  for (const session of args.localSessions) {
    consider(
      session,
      localLaneById.get(session.laneId) ?? null,
      args.localBinding ?? null,
      null,
      null,
    );
  }

  if (args.crossMachineSlices) {
    for (const slice of Object.values(args.crossMachineSlices)) {
      const sliceLaneById = new Map<string, LaneSummary>();
      for (const lane of slice.lanes) sliceLaneById.set(lane.id, lane);
      for (const session of slice.sessions) {
        consider(
          session,
          sliceLaneById.get(session.laneId) ?? null,
          slice.binding ?? null,
          slice.machineId,
          slice.machineName,
        );
      }
    }
  }

  return [...byId.values()].sort((a, b) =>
    a.session.startedAt < b.session.startedAt
      ? -1
      : a.session.startedAt > b.session.startedAt
        ? 1
        : a.session.id.localeCompare(b.session.id),
  );
}

/* ── Cross-component event bridge for opening Lead Customize from the header ── */

export const OPEN_LEAD_CUSTOMIZE_EVENT = "ade:lead:open-customize";

export type OpenLeadCustomizeDetail = {
  sessionId: string;
  anchor: { x: number; y: number };
  binding?: OpenProjectBinding | null;
};

export function requestOpenLeadCustomize(detail: OpenLeadCustomizeDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<OpenLeadCustomizeDetail>(OPEN_LEAD_CUSTOMIZE_EVENT, { detail }));
}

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
  /** The avatar the last words suggested: Send empties the box before its chat exists. */
  sendAvatar: LeadDraftAvatar | null;
};

const EMPTY_LEAD_DRAFT: LeadDraft = { isLead: false, avatar: null, sendAvatar: null };
const leadDrafts = new Map<string, LeadDraft>();
const leadDraftListeners = new Set<() => void>();

function readLeadDraft(scopeKey: string | null): LeadDraft {
  return leadDrafts.get(scopeKey ?? "") ?? EMPTY_LEAD_DRAFT;
}

function writeLeadDraft(scopeKey: string | null, patch: Partial<LeadDraft>): void {
  const current = readLeadDraft(scopeKey);
  const next = { ...current, ...patch };
  if (
    next.isLead === current.isLead
    && next.avatar === current.avatar
    && next.sendAvatar === current.sendAvatar
  ) return;
  leadDrafts.set(scopeKey ?? "", next);
  for (const listener of [...leadDraftListeners]) listener();
}

function subscribeLeadDrafts(listener: () => void): () => void {
  leadDraftListeners.add(listener);
  return () => leadDraftListeners.delete(listener);
}

export function setLeadDraftMode(scopeKey: string | null, isLead: boolean): void {
  writeLeadDraft(scopeKey, isLead ? { isLead } : EMPTY_LEAD_DRAFT);
}

/** `hasText` is false once the box is empty; what the last words suggested is then kept for the send. */
export function publishLeadDraftAvatar(
  scopeKey: string | null,
  avatar: LeadDraftAvatar | null,
  hasText: boolean,
): void {
  writeLeadDraft(scopeKey, hasText ? { avatar, sendAvatar: avatar } : { avatar });
}

/** Ends Lead mode for a draft whose chat now exists. Null when the draft was not a Lead. */
export function takeLeadDraft(scopeKey: string | null): { avatar: LeadDraftAvatar | null } | null {
  const draft = readLeadDraft(scopeKey);
  if (!draft.isLead) return null;
  setLeadDraftMode(scopeKey, false);
  return { avatar: draft.sendAvatar };
}

export function useLeadDraftMode(scopeKey: string | null): boolean {
  return useSyncExternalStore(subscribeLeadDrafts, () => readLeadDraft(scopeKey).isLead);
}

export function useLeadDraftAvatar(scopeKey: string | null): LeadDraftAvatar | null {
  return useSyncExternalStore(subscribeLeadDrafts, () => readLeadDraft(scopeKey).avatar);
}
