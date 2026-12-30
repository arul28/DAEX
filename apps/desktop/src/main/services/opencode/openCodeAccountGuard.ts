import { decodeOpenCodeRegistryId, getModelById } from "../../../shared/modelRegistry";
import { isSafeIdentifier } from "../../../shared/safeIdentifier";
import { scrubString } from "../../../shared/sentry/scrub";
import type { OpenCodeAccountBlocker } from "../../../shared/types/config";
import type { ListSessionsArgs, TerminalSessionSummary } from "../../../shared/types/sessions";
import { deleteApiKey } from "../ai/apiKeyStore";
import { readOpenCodeDb, resolveAdeOpenCodeDbPath } from "./openCodeCredentials";

type ProjectSessions = {
  projectId: string;
  agentChatService?: {
    listBusyFacts(): { sessionId: string }[];
    getLiveWork(id: string): { turnActive: boolean; helpersWorking: boolean };
    getRunMetaLight(id: string): { provider: string; model: string; title?: string | null; laneId: string } | null;
  } | null;
  sessionService: { list(args: ListSessionsArgs): TerminalSessionSummary[] } | null;
  ptyService: { hasLivePty(id: string): boolean } | null;
};

function modelProvider(model: string | null | undefined): string | null {
  const value = model?.trim();
  if (!value) return null;
  const decoded = decodeOpenCodeRegistryId(value);
  if (decoded) return decoded.openCodeProviderId;
  // OpenCode models can also be literal provider/model references.
  const slash = value.indexOf("/");
  if (slash > 0) return value.slice(0, slash);
  const descriptor = getModelById(value);
  return descriptor?.openCodeProviderId ?? descriptor?.family ?? null;
}

// A live TUI can change models after launch. A missing target, a model-less
// session or a busy database cannot rule out any payer, even with --model.
const UNKNOWN_PROVIDER = "*";
function terminalProvider(row: TerminalSessionSummary): string {
  const target = row.resumeMetadata?.targetId;
  if (!target) return UNKNOWN_PROVIDER;
  return readOpenCodeDb(resolveAdeOpenCodeDbPath(), UNKNOWN_PROVIDER, (db) => {
    const model = db.prepare("SELECT json_extract(model, '$.providerID') AS provider FROM session_v2 WHERE id = ?")
      .get(target) as { provider?: unknown } | undefined;
    const provider = typeof model?.provider === "string" ? model.provider.trim() : "";
    return isSafeIdentifier(provider) ? provider : UNKNOWN_PROVIDER;
  });
}

/** Read live work, including automation, archived helpers and tracked CLI processes.
 * A chat's terminal row stays "running" between turns, so it cannot answer this. */
export function openCodeProjectSessions(project: ProjectSessions): OpenCodeAccountBlocker[] {
  const { agentChatService: chats, sessionService, ptyService, projectId } = project;
  const sessions: OpenCodeAccountBlocker[] = [];
  if (chats) {
    for (const { sessionId } of chats.listBusyFacts()) {
      const work = chats.getLiveWork(sessionId);
      if (!work.turnActive && !work.helpersWorking) continue;
      const chat = chats.getRunMetaLight(sessionId);
      if (chat?.provider !== "opencode") continue;
      const providerId = modelProvider(chat.model);
      if (providerId) sessions.push({
        providerId, kind: "chat", sessionId, label: chat.title || "OpenCode chat", laneId: chat.laneId, projectId,
      });
    }
  }
  if (sessionService && ptyService) {
    for (const row of sessionService.list({ toolTypes: ["opencode", "opencode-orchestrated"], openOnly: true, limit: null })) {
      if (row.toolType !== "opencode" && row.toolType !== "opencode-orchestrated") continue;
      if (row.authOnly || !row.tracked || !ptyService.hasLivePty(row.id)) continue;
      sessions.push({
        providerId: terminalProvider(row), kind: "cli", sessionId: row.id, label: row.title || "OpenCode CLI", laneId: row.laneId, projectId,
      });
    }
  }
  return sessions;
}

type SessionReader = () => readonly OpenCodeAccountBlocker[];
export type OpenCodeAccountGuardDeps = { readAccountSessions?: SessionReader };

// All the projects hosted by one brain share the same native OpenCode store.
const readers = new Set<SessionReader>();
export function registerOpenCodeAccountSessions(read: SessionReader): () => void {
  readers.add(read);
  return () => readers.delete(read);
}

export function openCodeAccountBlockers(deps: OpenCodeAccountGuardDeps, providerId?: string): OpenCodeAccountBlocker[] {
  const result = new Map<string, OpenCodeAccountBlocker>();
  const provider = providerId?.trim().toLowerCase();
  // Deduplicate before filtering. The caller's live view wins for its sessions.
  const sources = deps.readAccountSessions ? [...readers, deps.readAccountSessions] : readers;
  for (const read of sources) {
    for (const session of read()) {
      const { kind, sessionId, label, laneId, projectId } = session;
      result.set(`${kind}/${sessionId}`, {
        providerId: provider && session.providerId === UNKNOWN_PROVIDER ? provider : session.providerId,
        kind, sessionId, label: scrubString(label),
        ...(laneId ? { laneId } : {}), ...(projectId ? { projectId } : {}),
      });
    }
  }
  return [...result.values()].filter((row) => !provider || row.providerId.trim().toLowerCase() === provider);
}

type Refusal = { ok: false; error: string; blockers?: OpenCodeAccountBlocker[] };
type Reservation = { ok: true; release(): void; recheck(): Refusal | null };
const changing = new Map<string, boolean>();
const BUSY = "An account change is already in progress for this OpenCode provider. Wait for it to finish or cancel sign-in.";

/** Shared Settings removes only the default key. OpenCode's Disconnect also
 * removes sign-ins and holds its own reservation across that larger operation. */
export function deleteProviderApiKey(provider: string): void {
  const reservation = reserveOpenCodeAccountChange({}, provider);
  if (!reservation.ok) throw new Error(reservation.error);
  try {
    deleteApiKey(provider);
  } finally {
    reservation.release();
  }
}

/** A browser approval can activate a login at any time, before the next status poll. */
export function assertOpenCodeAccountStable(providerId: string): void {
  if (changing.get(providerId.trim().toLowerCase())) throw new Error(BUSY);
}

/** Reserve synchronously before any server await. Recheck just before a write, and
 * hold the reservation through OAuth completion or cancellation. Even a removal
 * of an inactive row must serialize with an activation of that same row. */
export function reserveOpenCodeAccountChange(
  deps: OpenCodeAccountGuardDeps,
  providerId: string,
  affectsPayer = true,
): Refusal | Reservation {
  // The API key store normalizes case. A differently cased key write must
  // not bypass a sign-in or a live session using the same provider.
  const provider = providerId.trim().toLowerCase();
  if (changing.has(provider)) return { ok: false, error: BUSY };
  const recheck = (): Refusal | null => {
    if (!affectsPayer) return null;
    let blockers: OpenCodeAccountBlocker[];
    try {
      blockers = openCodeAccountBlockers(deps, providerId);
    } catch {
      return { ok: false, error: "Could not check running OpenCode sessions. Try again before changing accounts." };
    }
    if (!blockers.length) return null;
    const names = blockers.map((row) => `${row.label} (${row.sessionId})`).join(", ");
    return { ok: false, blockers, error: `Finish or stop these OpenCode sessions before changing accounts. ${names}` };
  };
  const blocked = recheck();
  if (blocked) return blocked;
  changing.set(provider, affectsPayer);
  return { ok: true, recheck, release: () => changing.delete(provider) };
}
