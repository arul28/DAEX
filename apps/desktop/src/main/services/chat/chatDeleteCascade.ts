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
  /**
   * True for a CTO/scout chat whose own deletion should cancel provisioning Cloud
   * launches and prune mirrored cards without cascading into project subagents.
   * False for moved-away cross-machine copies whose work continues elsewhere.
   */
  shouldCancelProvisioningOnOwnDelete?(sessionId: string): boolean;
  /**
   * True when this row is a moved-away local copy of a chat continuing on
   * another machine. Moved copies skip host mirrored-card pruning on delete so
   * `keepForwardingForDeletedMovedCopy` can still route answers to the live chat.
   */
  isCrossMachineMovedCopy?(sessionId: string): boolean;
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
  /** Best effort: cancel still-provisioning Cloud launches and prune mirrored cards for deleted CTO/scout chats. */
  cancelProvisioningForDeletedParents?(parentSessionIds: string[]): void;
  /** Best effort: prune host-level mirrored cards when a parent is deleted with `keepSubagents: true`. */
  pruneMirroredCardsForDeletedParents?(parentSessionIds: string[]): void;
  logger: { warn(event: string, meta?: Record<string, unknown>): void };
};

export function createChatDeleteCascade(deps: ChatDeleteCascadeDeps) {
  /** Subagents being deleted with their parent: nothing gives one a new parent on its way out. */
  const goingWithParent = new Set<string>();
  const underWay = new Map<string, Promise<AgentChatDeleteResult>>();

  /** Whether the chat is still this parent's subagent: read again before each delete, since a person may take it over meanwhile. */
  const isSubagentOf = (id: string, parentSessionId: string): boolean => {
    if (id === parentSessionId) return false;
    const lineage = deps.lineageOf(id);
    return lineage?.spawnKind === "subagent"
      && lineage.orchestrationParentSessionId?.trim() === parentSessionId
      && !deps.isWorkOfItsOwn(id);
  };

  const subagentIdsOf = (parentSessionId: string): string[] =>
    [...new Set(deps.candidatesOf(parentSessionId))].filter((id) => isSubagentOf(id, parentSessionId));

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

  /** Stops a chat's own turn, so it neither starts more subagents nor reacts to the ones that go. */
  const stopFirst = async (sessionId: string): Promise<void> => {
    try {
      await deps.awaitStep(sessionId, "stop_with_subagents", deps.stopTurn(sessionId));
    } catch (error) {
      deps.logger.warn("agent_chat.stop_before_delete_failed", { sessionId, error: getErrorMessage(error) });
    }
  };

  /**
   * Deletes every subagent below the chat. Each one stops, loses its own
   * subagents, then goes, so what is left when one fails still has its parent.
   * A failed one never stops the rest. `tried` also ends a cycle.
   */
  const deleteSubagentsBelow = async (parentSessionId: string, tried = new Set([parentSessionId])): Promise<void> => {
    for (let pass = 0; pass < MAX_PASSES; pass += 1) {
      const ids = subagentIdsOf(parentSessionId).filter((id) => !tried.has(id) && Boolean(tried.add(id)));
      if (!ids.length) return;
      // All of them now: one still waiting its turn must not get a new parent
      // when the delete above stops waiting and its parent goes first.
      for (const id of ids) goingWithParent.add(id);
      await runWithConcurrency(ids, SUBAGENTS_AT_ONCE, async (id) => {
        try {
          if (!isSubagentOf(id, parentSessionId)) return;
          deps.onSubagentGoing(id);
          await stopFirst(id);
          await deleteSubagentsBelow(id, tried);
          if (!isSubagentOf(id, parentSessionId)) return;
          await deleteOnce({ sessionId: id });
          // Here, not in the caller: a delete that stopped waiting still gets to these.
          deps.deleteSubagentsElsewhere([id]);
        } catch (error) {
          deps.logger.warn("agent_chat.subagent_delete_failed", { sessionId: id, parentSessionId, error: getErrorMessage(error) });
        } finally {
          goingWithParent.delete(id);
        }
      });
    }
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
      const expectedParent = args?.onlyIfSubagentOf?.trim();
      const released = (): boolean => Boolean(expectedParent) && !isSubagentOf(id, expectedParent!);
      if (released()) return { recoverable: false };
      const exists = Boolean(id) && deps.exists(id);
      const ownWork = exists && !args.keepSubagents && deps.isWorkOfItsOwn(id);
      if (!exists || args.keepSubagents || ownWork) {
        // Must be read before `deleteOnce` removes the session row / persisted state.
        // Cancelling is destructive (opt-in `=== true`); pruning is harmless cleanup
        // for non-cascade deletes, so a missing `isCrossMachineMovedCopy` dep prunes by default.
        const cancelProvisioning = ownWork && deps.shouldCancelProvisioningOnOwnDelete?.(id) === true;
        const pruneMirroredCards = exists
          && Boolean(args.keepSubagents)
          && deps.isCrossMachineMovedCopy?.(id) !== true;
        const result = await deleteOnce(args);
        if (cancelProvisioning) {
          try {
            deps.cancelProvisioningForDeletedParents?.([id]);
          } catch (error) {
            deps.logger.warn("agent_chat.cancel_provisioning_for_deleted_parents_failed", {
              sessionId: id,
              error: getErrorMessage(error),
            });
          }
        } else if (pruneMirroredCards) {
          try {
            deps.pruneMirroredCardsForDeletedParents?.([id]);
          } catch (error) {
            deps.logger.warn("agent_chat.prune_mirrored_cards_for_deleted_parents_failed", {
              sessionId: id,
              error: getErrorMessage(error),
            });
          }
        }
        return result;
      }
      deps.indexLineage();
      if (subagentIdsOf(id).length > 0) await stopFirst(id);
      try {
        await deps.awaitStep(id, "subagents", deleteSubagentsBelow(id), SUBAGENTS_TIMEOUT_MS);
      } catch (error) {
        deps.logger.warn("agent_chat.subagents_delete_failed", { sessionId: id, error: getErrorMessage(error) });
      }
      if (released()) return { recoverable: false };
      const result = await deleteOnce(args);
      deps.deleteSubagentsElsewhere([id]);
      return result;
    },

    /** Subagents here of chats deleted in another project of this machine. */
    deleteSubagentsOfDeletedParents: async (parentSessionIds: readonly string[]): Promise<void> => {
      deps.indexLineage();
      for (const id of parentSessionIds) {
        if (!deps.exists(id)) await deleteSubagentsBelow(id);
      }
    },
  };
}
