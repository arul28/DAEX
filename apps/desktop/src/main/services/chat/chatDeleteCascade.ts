import type { AgentChatDeleteArgs, AgentChatDeleteResult } from "../../../shared/types/chat";
import { runWithConcurrency } from "../../../shared/concurrency";
import { getErrorMessage } from "../shared/utils";

/**
 * Deleting a chat deletes the subagents it started, at every depth. Work of
 * its own is never followed: a peer, a chat the person took over, a scout's or
 * the CTO's chat, and a chat that continues on another machine.
 */

/**
 * How long a delete waits for its subagents to go first; past it they finish
 * going behind it. Under the 30 s an iPhone waits for the whole delete.
 */
const SUBAGENTS_TIMEOUT_MS = 15_000;
/** Subagents deleted at the same time. */
const SUBAGENTS_AT_ONCE = 4;
/** A turn that is stopping can still start one more subagent, so the list is read again. */
const MAX_PASSES = 3;

type SpawnLineage = { orchestrationParentSessionId?: string | null; spawnKind?: string | null };

export type ChatDeleteCascadeDeps = {
  /** Chats and agent CLIs that may be this one's subagents; `lineageOf` decides. */
  candidatesOf(parentSessionId: string): Iterable<string>;
  /** Who started the chat, from its own state. Null when it is gone or going. */
  lineageOf(sessionId: string): SpawnLineage | null;
  /** The CTO's or a scout's chat, or one that continues on another machine. */
  isWorkOfItsOwn(sessionId: string): boolean;
  exists(sessionId: string): boolean;
  /** Names the parents of chats older than the lineage index. */
  indexLineage(): void;
  /** Deletes the one chat. */
  deleteChat(args: AgentChatDeleteArgs): Promise<AgentChatDeleteResult>;
  /** Runs before a subagent is deleted with its parent. */
  onSubagentGoing(sessionId: string): void;
  /** Stops the turn the chat is in, when it is in one. */
  stopTurn(sessionId: string): Promise<void>;
  /** One bounded wait; the work goes on by itself past it. */
  awaitStep(sessionId: string, step: string, work: Promise<unknown>, timeoutMs?: number): Promise<unknown>;
  /** Best effort, in the background: subagents of these deleted chats in other projects and on other machines. */
  deleteSubagentsElsewhere(parentSessionIds: string[]): void;
  logger: { warn(event: string, meta?: Record<string, unknown>): void };
};

export function createChatDeleteCascade(deps: ChatDeleteCascadeDeps) {
  /** Subagents being deleted with their parent: nothing gives one a new parent on its way out. */
  const goingWithParent = new Set<string>();
  const underWay = new Map<string, Promise<AgentChatDeleteResult>>();

  const subagentIdsOf = (parentSessionId: string): string[] =>
    [...new Set(deps.candidatesOf(parentSessionId))].filter((id) => {
      if (id === parentSessionId) return false;
      const lineage = deps.lineageOf(id);
      return lineage?.spawnKind === "subagent"
        && lineage.orchestrationParentSessionId?.trim() === parentSessionId
        && !deps.isWorkOfItsOwn(id);
    });

  /** Every subagent below the chat, by level: its own first, then theirs. */
  const levelsBelow = (rootSessionId: string): string[][] => {
    deps.indexLineage();
    const seen = new Set([rootSessionId]);
    const levels: string[][] = [];
    for (let level = [rootSessionId]; level.length;) {
      level = level.flatMap(subagentIdsOf).filter((id) => !seen.has(id) && Boolean(seen.add(id)));
      if (level.length) levels.push(level);
    }
    return levels;
  };

  /** Deletes the one chat; a second request for it joins the first. */
  const deleteOnce = (args: AgentChatDeleteArgs): Promise<AgentChatDeleteResult> => {
    const id = typeof args?.sessionId === "string" ? args.sessionId.trim() : "";
    const running = underWay.get(id);
    if (running) return running;
    const work = deps.deleteChat(args);
    if (!id) return work;
    underWay.set(id, work);
    const forget = (): void => { underWay.delete(id); };
    work.then(forget, forget);
    return work;
  };

  /**
   * Deletes every subagent below the chat, deepest first, so what is left when
   * one fails still has its parent. A failed one never stops the rest.
   */
  const deleteSubagentsBelow = async (rootSessionId: string): Promise<void> => {
    const gone: string[] = [];
    const tried = new Set<string>();
    for (let pass = 0; pass < MAX_PASSES; pass += 1) {
      const levels = levelsBelow(rootSessionId)
        .map((level) => level.filter((id) => !tried.has(id)))
        .filter((level) => level.length > 0);
      if (!levels.length) break;
      const ids = levels.flat();
      for (const id of ids) {
        tried.add(id);
        goingWithParent.add(id);
      }
      try {
        for (const level of levels.reverse()) {
          await runWithConcurrency(level, SUBAGENTS_AT_ONCE, async (id) => {
            deps.onSubagentGoing(id);
            try {
              await deleteOnce({ sessionId: id });
              gone.push(id);
            } catch (error) {
              deps.logger.warn("agent_chat.subagent_delete_failed", { sessionId: id, rootSessionId, error: getErrorMessage(error) });
            }
          });
        }
      } finally {
        for (const id of ids) goingWithParent.delete(id);
      }
    }
    // Here, not in the caller: a delete that stopped waiting still gets to these.
    if (gone.length) deps.deleteSubagentsElsewhere(gone);
  };

  return {
    /** Whether the chat is being deleted because its parent is. */
    isGoingWithParent: (sessionId: string): boolean => goingWithParent.has(sessionId),

    /**
     * The delete a person asks for: the chat, and every subagent below it. The
     * CTO's and a scout's chat keep theirs (the scout goes on in a new chat),
     * and so does the copy left by a chat that moved to another machine, which
     * its subagents still report to. Each deleted chat is in Recently deleted.
     */
    deleteSession: async (args: AgentChatDeleteArgs): Promise<AgentChatDeleteResult> => {
      const id = typeof args?.sessionId === "string" ? args.sessionId.trim() : "";
      if (!id || args.keepSubagents || !deps.exists(id) || deps.isWorkOfItsOwn(id)) return await deleteOnce(args);
      try {
        // Its own turn stops first, so it neither starts more nor reacts to the ones that go.
        if (subagentIdsOf(id).length > 0) await deps.awaitStep(id, "stop_with_subagents", deps.stopTurn(id));
      } catch (error) {
        deps.logger.warn("agent_chat.stop_before_delete_failed", { sessionId: id, error: getErrorMessage(error) });
      }
      try {
        await deps.awaitStep(id, "subagents", deleteSubagentsBelow(id), SUBAGENTS_TIMEOUT_MS);
      } catch (error) {
        deps.logger.warn("agent_chat.subagents_delete_failed", { sessionId: id, error: getErrorMessage(error) });
      }
      const result = await deleteOnce(args);
      deps.deleteSubagentsElsewhere([id]);
      return result;
    },

    /** Subagents here of chats deleted in another project of this machine. */
    deleteSubagentsOfDeletedParents: async (parentSessionIds: readonly string[]): Promise<void> => {
      for (const id of parentSessionIds) {
        if (!deps.exists(id)) await deleteSubagentsBelow(id);
      }
    },
  };
}
