import type { CancelEventWaitArgs, ChatEventWait, CreatedEventWait, CreateEventWaitArgs, ListEventWaitsArgs } from "../../../shared/chatEventWait";
import { browserAttachmentUploader, supportsChunkedUploads } from "./attachmentUpload";
import type { DeletedChatListResult, DeletedChatRemoveResult, DeletedChatReopenResult } from "../../../shared/types/deletedChats";
import type { AgentCliTypeArgs, AgentCliTypeResult, ExternalSessionDetail, ResolveLaneBranchVarsResult } from "../../../shared/types";
import type { ChatMentionSuggestResult } from "../../../shared/types/chatMentions";
import type { ChatDeviceSourcesResult, ChatSetDeviceSourceArgs } from "../../../shared/types/deviceSources";
import type { DevicePickKind, DevicePickPanel, DevicePickSetArgs } from "../../../shared/devicePicks";
import type { SyncChatEventPayload } from "../../../shared/types/sync";
import type { AgentChatFallbackChainView } from "../../../shared/chatFallbackChain";
import { LEGACY_MAX_CHAT_ATTACHMENT_BYTES, MAX_CHAT_ATTACHMENT_BYTES } from "../../../shared/chatAttachmentLimits";
import type {
  AgentChatCancelDispatchedSteerResult,
  AgentChatCancelScheduledWorkResult,
  AgentChatCreateScheduledWorkResult,
  AgentChatDispatchSteerResult,
  AgentChatHandoffResult,
  AgentChatStartSideChatResult,
  AgentChatEndSideChatResult,
  AgentChatEventEnvelope,
  AgentChatInterruptResult,
  AgentChatLaunchCliResult,
  AgentChatMarkCrossMachineHandoffArgs,
  AgentChatCrossMachineHandoffOptionsResult,
  AgentChatCrossMachineHandoffRecord,
  AgentChatCrossMachineBatchMoveRecord,
  AgentChatCrossMachineBatchSourceChangedResult,
  AgentChatResolveCrossMachineBatchMoveApprovalArgs,
  AgentChatPreviewCrossMachineHandoffResult,
  AgentChatModelCatalog,
  AgentChatLaunchDefaults,
  AgentChatOpenBundleResult,
  AgentChatPrepareCrossMachineHandoffResult,
  AgentChatReloadClaudePluginsResult,
  AgentChatRegenerateSessionMetadataResult,
  AgentChatRespondToInputResult,
  AgentChatResumeUsageLimitNowResult,
  AgentChatContinueUsageLimitOnAlternateResult,
  AgentChatSwitchAccountResult,
  AgentChatRestoreCancelledQueueResult,
  AgentChatScheduledWorkItem,
  AgentChatSession,
  AgentChatSessionCapabilities,
  AgentChatSessionSummary,
  AgentChatSetScheduledWorkPausedResult,
  AgentChatSetScheduledWorkItemPausedResult,
  AgentChatRunScheduledWorkNowResult,
  AgentChatSteerResult,
  AutoLaneIdentitySuggestion,
  DraftClaimArgs,
  DraftCreateArgs,
  DraftDeleteArgs,
  DraftEntry,
  DraftUpdateArgs,
} from "../../../shared/types/chat";
import { deriveSmartLinkPreview } from "../../../shared/smartLinks";
import type {
  ChatThreadComment,
  ChatThreadCommentCreateArgs,
  ChatThreadCommentDeleteArgs,
  ChatThreadCommentListArgs,
  ChatThreadCommentUpdateArgs,
} from "../../../shared/threadComments";
import { NO_SUBAGENT_CAPABILITY } from "../../../shared/subagentCapabilities";
import type { AdapterInfra, AdeNamespace } from "./types";
import { UnsupportedRemoteCommandError, type CommandCallOptions } from "./infra/commandCaller";
import { openDomainScope, type DomainScope } from "./infra/domainReads";
import { requestFileBlob } from "./infra/fileBlob";
import { chatEventDedupKey } from "./infra/chatEventDedup";
import { chatSessionFromRemoteSummary } from "./infra/chatSessionShape";
import { whenReconnected } from "./infra/reconnect";
import { assertSendTaken } from "../../../shared/chatQueueFull";
import { assertWebRuntimePinRoutable, type RuntimePinArg } from "./runtimePinGuard";
import { BRAND } from "../../../shared/brand";

// The browser gets authoritative ordered history through
// chat.getChatEventHistory. chat_subscribe snapshots still matter as bounded
// reconnect recovery when the host cannot resume from the prior sequence.
// The adapter dedupes that replay, while the renderer inserts recovered rows
// chronologically rather than appending them after the real tail. Older
// history remains available through getChatEventHistoryPage on scrollback.
const WEB_CHAT_INITIAL_SNAPSHOT_MAX_BYTES = 128 * 1024;
// The snapshot of a chat whose history is read right after: that read brings
// the rows, so this only has to cover rows written while both are answered.
const WEB_CHAT_OPENING_SNAPSHOT_MAX_BYTES = 16 * 1024;
const WEB_CHAT_RESUME_SNAPSHOT_MAX_BYTES = 4 * 1024;
const WEB_CHAT_INITIAL_HISTORY_MAX_EVENTS = 512;
// Initial opening reads (`openBundle` and opening `getEventHistory` fallbacks
// that explicitly request it) use a 48 KiB tail for fast first paint; direct
// `getEventHistory` calls without `maxBytes` (send/steer delivery recovery and
// launch reconciliation) keep the 128 KiB ceiling so 48-128 KiB of trailing
// tool/assistant output does not hide a delivered user message or steer.
const WEB_CHAT_INITIAL_HISTORY_MAX_BYTES = 48 * 1024;
const WEB_CHAT_HISTORY_MAX_BYTES = 128 * 1024;
// Every older page is one round trip over the relay, and the renderer walks a
// long chat to its head one page at a time. The renderer asks for 256 KB, so
// the web client sends 512 KB pages whatever it asks for: a 2.7 MB chat takes
// 5 trips instead of 10.
const WEB_CHAT_HISTORY_PAGE_BYTES = 512 * 1024;
const WEB_CHAT_PROJECT_SUBSCRIPTION_LIMIT = 8;

type HeldSnapshotComments = {
  sessionId: string;
  timestamp: string;
  threadComments: ChatThreadComment[];
};

/**
 * An opened chat: coordinates the authoritative history read with its
 * companion small `chat_subscribe` snapshot so the snapshot neither races ahead
 * of `chat.openBundle` on the downstream pipe nor emits duplicate rows or a
 * redundant `session_meta_updated` when both carry identical `threadComments`.
 * Tracks active concurrent reads, empty-snapshot arrival, live comment updates,
 * and boundary aborts (replace / evict / projectBoundary / dispose).
 */
type ChatOpening = {
  snapshotStart: number | null;
  historyEnd: number | null;
  deliveredApprovalItemIds: Set<string>;
  activeReads: number;
  burstHadFailure: boolean;
  readStartedBeforeFollow: boolean;
  initialSnapshotSeen: boolean;
  initialSnapshotHandled: boolean;
  aborted: boolean;
  sawLiveThreadComments: boolean;
  bundledComments: ChatThreadComment[] | undefined;
  heldEvents: SyncChatEventPayload[];
  heldThreadComments: HeldSnapshotComments | null;
};

function sameThreadCommentLists(
  a: readonly ChatThreadComment[] | undefined,
  b: readonly ChatThreadComment[] | undefined,
): boolean {
  if (!a || !b) return false;
  if (a.length !== b.length) return false;
  if (a.length === 0) return true;
  for (let i = 0; i < a.length; i += 1) {
    if (JSON.stringify(a[i]) !== JSON.stringify(b[i])) return false;
  }
  return true;
}

/**
 * Chat writes that leave the session list as it is. Any other write can change
 * a row (its title, state, markers or place), so a list read before is old.
 */
const WRITES_WITHOUT_ROW: ReadonlySet<string> = new Set([
  "chat.warmupModel",
  "chat.saveTempAttachment",
  "chat.generateAutoLaneIdentity",
  "chat.setParallelLaunchState",
  "chat.setDeviceSource",
  "chat.setDevicePick",
  "chat.createDraft",
  "chat.updateDraft",
  "chat.deleteDraft",
  "chat.claimDraft",
  "chat.createThreadComment",
  "chat.updateThreadComment",
  "chat.deleteThreadComment",
  "chat.reactToMessage",
  "chat.syncGeminiVoiceState",
  // Reads that go out as writes, so a refusal reaches the caller.
  "chat.getFallbackChain",
  "chat.resolveBranchVars",
  "chat.validateCrossMachineSource",
]);

export function createAgentChatNamespace(infra: AdapterInfra): AdeNamespace<"agentChat"> {
  const { client, commands, events, state, terminalRegistry } = infra;
  const chatSubscriptions = new Map<string, () => void>();
  // Insertion-ordered Set gives O(1) dedupe + O(1) FIFO eviction at 500 keys.
  const deliveredEventSet = new Set<string>();
  let visibleSessionId: string | null = null;
  let disposed = false;
  // Follows that asked for a small first snapshot, named by their unsubscribe function.
  const smallFollows = new WeakMap<() => void, ChatOpening>();

  /**
   * Keeps a chat's title, model and lane for the first frame after a load. Its
   * rows are not kept here: `cloudTranscriptDiskCache` saves them, scrubbed.
   */
  function saveChatSummary(scope: DomainScope | null, summary: AgentChatSessionSummary | null | undefined): void {
    if (!disposed && summary?.sessionId) scope?.put("chatSummary", summary.sessionId, summary);
  }

  /** The host says that the chat is gone: its saved title must not come back after a load. */
  function dropMissingChat(scope: DomainScope | null, args: Record<string, unknown>, history: unknown): void {
    const answer = asRecord(history);
    const sessionId = stringField(args, "sessionId");
    if (sessionId && answer.sessionFound === false && answer.unavailable !== true) scope?.drop("chatSummary", sessionId);
  }

  function emitChatEvent(payload: SyncChatEventPayload): void {
    const key = chatEventDedupKey(payload);
    if (deliveredEventSet.has(key)) return;
    deliveredEventSet.add(key);
    while (deliveredEventSet.size > 500) {
      const oldest = deliveredEventSet.values().next().value;
      if (oldest === undefined) break;
      deliveredEventSet.delete(oldest);
    }
    // A listener reads again on these. That read must not join one sent
    // before the change: its answer is the old one.
    const { event } = payload;
    if (event.type === "session_meta_updated") {
      if (event.eventWaitsChanged) infra.commands.invalidateCache(["chat.listEventWaits"]);
      if (event.reasoningEffort !== undefined) infra.commands.invalidateCache(["chat.getSummary", "chat.listSessions"]);
    }
    events.emit("agentChatEvent", payload);
  }

  function abortFollow(unsubscribe: (() => void) | undefined): void {
    if (!unsubscribe) return;
    const opening = smallFollows.get(unsubscribe);
    if (!opening) return;
    opening.aborted = true;
    opening.heldEvents = [];
    opening.heldThreadComments = null;
  }

  function emitSnapshotThreadComments(
    fallbackSessionId: string,
    snapshotSessionId: string,
    timestamp: string,
    threadComments: ChatThreadComment[],
  ): void {
    events.emit("agentChatEvent", {
      sessionId: snapshotSessionId || fallbackSessionId,
      timestamp,
      event: {
        type: "session_meta_updated",
        threadComments,
      },
    });
  }

  /**
   * When an opening snapshot arrived while `openBundle` was still in flight AND
   * their `threadComments` differ, ordering between the two reads on the host
   * can be ambiguous (e.g., another device added or removed the last comment
   * mid-open, or a host processed subscribe before openBundle). Ask the host
   * for the authoritative comment list once so neither ordering can drop a
   * comment or resurrect a deleted one; fall back to the snapshot when the host
   * lacks `chat.listThreadComments` and openBundle went out first.
   */
  function reconcileOpeningThreadComments(
    sessionId: string,
    follow: () => void,
    opening: ChatOpening,
    heldComments: HeldSnapshotComments,
  ): void {
    const isStillActive = () => (
      !disposed
      && !opening.aborted
      && !opening.sawLiveThreadComments
      && chatSubscriptions.get(sessionId) === follow
    );
    if (!isStillActive()) return;
    if (!commands.hasAction("chat.listThreadComments")) {
      if (opening.readStartedBeforeFollow) {
        emitSnapshotThreadComments(
          sessionId,
          heldComments.sessionId,
          heldComments.timestamp,
          heldComments.threadComments,
        );
      }
      return;
    }
    void commands.call<unknown>(
      "chat.listThreadComments",
      { sessionId },
      { fallback: null, authoritative: true, retainLastRead: false },
    ).then((fresh) => {
      if (!isStillActive()) return;
      if (Array.isArray(fresh)) {
        if (!sameThreadCommentLists(opening.bundledComments, fresh as ChatThreadComment[])) {
          emitSnapshotThreadComments(
            sessionId,
            heldComments.sessionId,
            new Date().toISOString(),
            fresh as ChatThreadComment[],
          );
        }
        return;
      }
      if (opening.readStartedBeforeFollow) {
        emitSnapshotThreadComments(
          sessionId,
          heldComments.sessionId,
          heldComments.timestamp,
          heldComments.threadComments,
        );
      }
    }).catch(() => {
      if (!isStillActive() || !opening.readStartedBeforeFollow) return;
      emitSnapshotThreadComments(
        sessionId,
        heldComments.sessionId,
        heldComments.timestamp,
        heldComments.threadComments,
      );
    });
  }

  function ensureChatSubscription(
    sessionId: string | null | undefined,
    options: { visible?: boolean; historyFollows?: boolean; resumeDelta?: boolean } = {},
  ): void {
    if (!sessionId) return;
    if (options.visible) visibleSessionId = sessionId;
    const existingUnsubscribe = chatSubscriptions.get(sessionId);
    if (existingUnsubscribe) {
      if (typeof client.hasChatSubscription !== "function" || client.hasChatSubscription(sessionId)) {
        // Map insertion order is the LRU order. A selected/reused chat should
        // survive ahead of background chats visited earlier in this tab.
        chatSubscriptions.delete(sessionId);
        chatSubscriptions.set(sessionId, existingUnsubscribe);
        return;
      }
      // Client retired this stream during an in-place project switch; drop the
      // stale entry so we re-subscribe when returning to the project.
      abortFollow(existingUnsubscribe);
      chatSubscriptions.delete(sessionId);
    }
    const firstMaxBytes = options.historyFollows
      ? (options.resumeDelta ? WEB_CHAT_RESUME_SNAPSHOT_MAX_BYTES : WEB_CHAT_OPENING_SNAPSHOT_MAX_BYTES)
      : undefined;
    followChat(sessionId, firstMaxBytes ? { firstMaxBytes } : {});
  }

  function approvalEventItemId(payload: { event?: { type?: unknown; itemId?: unknown } }): string | null {
    const event = payload.event;
    if (!event || (event.type !== "approval_request" && event.type !== "structured_question")) return null;
    const itemId = typeof event.itemId === "string" ? event.itemId.trim() : "";
    return itemId || null;
  }

  function shouldSkipOpeningSnapshotRow(opening: ChatOpening, payload: SyncChatEventPayload): boolean {
    if (
      opening.historyEnd == null
      || typeof payload.sequence !== "number"
      || payload.sequence > opening.historyEnd
    ) {
      return false;
    }
    const itemId = approvalEventItemId(payload);
    if (itemId && !opening.deliveredApprovalItemIds.has(itemId)) {
      opening.deliveredApprovalItemIds.add(itemId);
      return false;
    }
    return true;
  }

  function followChat(sessionId: string, first: { firstMaxBytes?: number; fromStart?: boolean }): void {
    const replaced = chatSubscriptions.get(sessionId);
    if (replaced) abortFollow(replaced);
    chatSubscriptions.delete(sessionId);
    while (chatSubscriptions.size >= WEB_CHAT_PROJECT_SUBSCRIPTION_LIMIT) {
      const oldest = [...chatSubscriptions.entries()].find(([candidateId]) => (
        candidateId !== visibleSessionId
      ));
      // Preserve the hard bound even if future pinning rules ever make every
      // resident stream ineligible for eviction.
      if (!oldest) return;
      abortFollow(oldest[1]);
      chatSubscriptions.delete(oldest[0]);
      oldest[1]();
    }
    const opening: ChatOpening | null = first.firstMaxBytes
      ? {
          snapshotStart: null,
          historyEnd: null,
          deliveredApprovalItemIds: new Set<string>(),
          activeReads: 0,
          burstHadFailure: false,
          readStartedBeforeFollow: true,
          initialSnapshotSeen: false,
          initialSnapshotHandled: false,
          aborted: false,
          sawLiveThreadComments: false,
          bundledComments: undefined,
          heldEvents: [],
          heldThreadComments: null,
        }
      : null;
    const boundProjectId = state.getProjectId();
    const activeProjectId = client.getStatus().activeProjectId;
    const explicitProjectId = boundProjectId && activeProjectId && boundProjectId !== activeProjectId
      ? boundProjectId
      : undefined;
    let unsubscribe: () => void = () => {};
    unsubscribe = client.subscribeChat(
      sessionId,
      {
        maxBytes: WEB_CHAT_INITIAL_SNAPSHOT_MAX_BYTES,
        ...(explicitProjectId ? { projectId: explicitProjectId } : {}),
        ...first,
      },
      {
        // A non-resumed reconnect snapshot is the only payload carrying events
        // missed while the host was unavailable or its replay ring overflowed.
        // emitChatEvent removes overlap with already-delivered live rows; the
        // renderer's history merge preserves chronological transcript order.
        snapshot: (snapshot) => {
          if (disposed || opening?.aborted) return;
          if (opening && !opening.initialSnapshotHandled && !snapshot.resumed) {
            if (chatSubscriptions.get(sessionId) !== unsubscribe) {
              opening.aborted = true;
              opening.heldEvents = [];
              opening.heldThreadComments = null;
              return;
            }
            if (opening.initialSnapshotSeen) {
              // A second non-resumed snapshot arrived before the opening read
              // finished (disconnect + reconnect): drop the stale held first
              // snapshot and deliver this reconnect snapshot unconditionally.
              opening.initialSnapshotHandled = true;
              opening.heldEvents = [];
              opening.heldThreadComments = null;
            } else {
              opening.initialSnapshotSeen = true;
              if (opening.snapshotStart == null && snapshot.truncated) {
                // The host prepends older unresolved approval/question cards before the
                // byte-budgeted tail; skip them so an old approval never hides a real gap.
                const firstRow = snapshot.events.find((row) => (
                  typeof row.sequence === "number"
                  && row.event.type !== "approval_request"
                  && row.event.type !== "structured_question"
                ));
                opening.snapshotStart = firstRow
                  ? firstRow.sequenceStart ?? firstRow.sequence!
                  : typeof snapshot.maxSequence === "number" ? snapshot.maxSequence + 1 : null;
              }
              if (opening.activeReads > 0) {
                if (snapshot.events.length > 0) opening.heldEvents.push(...snapshot.events);
                if (Array.isArray(snapshot.threadComments)) {
                  opening.heldThreadComments = {
                    sessionId: snapshot.sessionId || sessionId,
                    timestamp: snapshot.capturedAt || new Date().toISOString(),
                    threadComments: snapshot.threadComments,
                  };
                }
                return;
              }
              opening.initialSnapshotHandled = true;
              for (const payload of snapshot.events) {
                if (shouldSkipOpeningSnapshotRow(opening, payload)) continue;
                emitChatEvent(payload);
              }
              // After `openBundle` settled, `syncHostService`'s subscribe ack
              // read `threadComments` right before sending, so a differing list
              // is newer and must converge; an identical list is suppressed.
              if (
                Array.isArray(snapshot.threadComments)
                && !opening.sawLiveThreadComments
                && !sameThreadCommentLists(opening.bundledComments, snapshot.threadComments)
              ) {
                const snapshotComments: HeldSnapshotComments = {
                  sessionId: snapshot.sessionId || sessionId,
                  timestamp: snapshot.capturedAt || new Date().toISOString(),
                  threadComments: snapshot.threadComments,
                };
                if (opening.bundledComments !== undefined && !opening.readStartedBeforeFollow) {
                  reconcileOpeningThreadComments(sessionId, unsubscribe, opening, snapshotComments);
                } else {
                  emitSnapshotThreadComments(
                    sessionId,
                    snapshotComments.sessionId,
                    snapshotComments.timestamp,
                    snapshotComments.threadComments,
                  );
                }
              }
              fillOpeningGap(sessionId, opening);
              return;
            }
          }
          snapshot.events.forEach((payload) => emitChatEvent(payload));
          // Comment mutations are transient on the host (never written to the
          // transcript log), so every subscribe/reconnect ack carries the
          // authoritative list. Emit directly so empty or unchanged-timestamp
          // snapshots still converge stale clients in zero extra RTTs.
          if (Array.isArray(snapshot.threadComments)) {
            emitSnapshotThreadComments(
              sessionId,
              snapshot.sessionId || sessionId,
              snapshot.capturedAt || new Date().toISOString(),
              snapshot.threadComments,
            );
          }
        },
      }
    );
    chatSubscriptions.set(sessionId, unsubscribe);
    if (opening) smallFollows.set(unsubscribe, opening);
  }

  /**
   * The computer answers the follow and the history read at the same time. When
   * the read ends first and many rows come before the follow starts, the small
   * snapshot does not reach back to the read's last row: ask for the full one.
   */
  function fillOpeningGap(sessionId: string, opening: ChatOpening): void {
    if (disposed || opening.aborted) return;
    const { snapshotStart, historyEnd } = opening;
    if (snapshotStart == null || historyEnd == null || snapshotStart <= historyEnd + 1) return;
    const follow = chatSubscriptions.get(sessionId);
    if (follow && smallFollows.get(follow) === opening) followChat(sessionId, { fromStart: true });
  }

  /**
   * Read a chat's history and follow it in the same turn. Sending the history
   * read synchronously right before `chat_subscribe` puts the authoritative
   * history first on the downstream pipe while still overlapping both in 1 RTT.
   * Any opening snapshot that arrives before the read finishes is held until
   * active reads settle, filtered against `historyEnd`, and compared against
   * `openBundle`'s `threadComments` so identical lists never trigger redundant
   * refreshes while differing lists always converge safely. A failed or
   * unavailable read flushes any held snapshot (while the follow is still live)
   * and escalates to the full snapshot.
   */
  async function followAndRead<T>(
    sessionId: string,
    read: () => Promise<T>,
    historyOf: (result: T) => unknown,
    options?: {
      bundledCommentsOf?: (result: T) => ChatThreadComment[] | undefined;
      resumeDelta?: boolean;
    },
  ): Promise<T> {
    const existingFollowBefore = chatSubscriptions.get(sessionId);
    const readPromise = read();
    ensureChatSubscription(sessionId, {
      visible: true,
      historyFollows: true,
      resumeDelta: options?.resumeDelta,
    });
    const follow = chatSubscriptions.get(sessionId);
    const opening = follow ? smallFollows.get(follow) : undefined;
    const createdFollow = Boolean(follow && follow !== existingFollowBefore);
    if (opening && !opening.aborted) {
      if (opening.activeReads === 0) {
        opening.burstHadFailure = false;
      }
      opening.activeReads += 1;
      if (!createdFollow) {
        // An existing follow may already have captured a snapshot before this
        // concurrent read started; mark ordering ambiguous if comments differ.
        opening.readStartedBeforeFollow = false;
      }
    }
    let gotHistory = false;
    try {
      const result = await readPromise;
      const history = asRecord(historyOf(result));
      gotHistory = Array.isArray(history.events) && history.unavailable !== true;
      if (gotHistory && opening) {
        const nextComments = options?.bundledCommentsOf?.(result);
        if (nextComments !== undefined) opening.bundledComments = nextComments;
        const historyEvents = history.events as AgentChatEventEnvelope[];
        for (const row of historyEvents) {
          const itemId = approvalEventItemId(row);
          if (itemId) opening.deliveredApprovalItemIds.add(itemId);
        }
        if (Array.isArray(history.pinnedEvents)) {
          for (const row of history.pinnedEvents as AgentChatEventEnvelope[]) {
            const itemId = approvalEventItemId(row);
            if (itemId) opening.deliveredApprovalItemIds.add(itemId);
          }
        }
        const lastRow = historyEvents.findLast((row) => typeof row.sequence === "number");
        // Host sequences start at 1, so a read with no numbered rows (empty or
        // unnumbered child approvals only) has effective end 0: count it toward
        // the burst min so overlapping reads never drop rows starting at 1 or
        // mask a truncated snapshot gap.
        const readEnd = lastRow?.sequence ?? 0;
        opening.historyEnd = opening.historyEnd == null
          ? readEnd
          : Math.min(opening.historyEnd, readEnd);
      } else if (opening) {
        opening.burstHadFailure = true;
      }
      return result;
    } catch (error) {
      if (opening) opening.burstHadFailure = true;
      throw error;
    } finally {
      if (opening) {
        opening.activeReads = Math.max(0, opening.activeReads - 1);
      }
      const isLiveFollow = Boolean(
        follow
        && !disposed
        && (!opening || !opening.aborted)
        && chatSubscriptions.get(sessionId) === follow,
      );
      if (opening && opening.activeReads === 0) {
        if (!isLiveFollow) {
          // Boundary changed (disposed, project switch, evicted, or replaced):
          // discard held payloads and never emit across boundaries.
          opening.heldEvents = [];
          opening.heldThreadComments = null;
        } else if (!opening.burstHadFailure) {
          if (opening.initialSnapshotSeen && !opening.initialSnapshotHandled) {
            opening.initialSnapshotHandled = true;
            const heldEvents = opening.heldEvents;
            opening.heldEvents = [];
            for (const payload of heldEvents) {
              if (shouldSkipOpeningSnapshotRow(opening, payload)) continue;
              emitChatEvent(payload);
            }
            const heldComments = opening.heldThreadComments;
            opening.heldThreadComments = null;
            if (heldComments && !opening.sawLiveThreadComments) {
              if (opening.bundledComments === undefined) {
                emitSnapshotThreadComments(
                  sessionId,
                  heldComments.sessionId,
                  heldComments.timestamp,
                  heldComments.threadComments,
                );
              } else if (!sameThreadCommentLists(opening.bundledComments, heldComments.threadComments)) {
                reconcileOpeningThreadComments(sessionId, follow!, opening, heldComments);
              }
            }
          }
          fillOpeningGap(sessionId, opening);
        } else {
          // Any read in this burst failed or returned unavailable: flush any
          // held snapshot events (if still on this follow) and escalate to the
          // full snapshot so a failed pane read is never masked by a sibling prefetch.
          if (opening.initialSnapshotSeen && !opening.initialSnapshotHandled) {
            opening.initialSnapshotHandled = true;
            const heldEvents = opening.heldEvents;
            opening.heldEvents = [];
            for (const payload of heldEvents) emitChatEvent(payload);
            const heldComments = opening.heldThreadComments;
            opening.heldThreadComments = null;
            if (heldComments && !opening.sawLiveThreadComments) {
              emitSnapshotThreadComments(
                sessionId,
                heldComments.sessionId,
                heldComments.timestamp,
                heldComments.threadComments,
              );
            }
          }
          if (smallFollows.has(follow!)) {
            followChat(sessionId, { fromStart: true });
          }
        }
      }
    }
  }

  function ensureFromResult(result: unknown): void {
    if (!result || typeof result !== "object") return;
    if (Array.isArray(result)) {
      for (const item of result) ensureFromResult(item);
      return;
    }
    const record = result as Record<string, unknown>;
    ensureChatSubscription(stringField(record, "sessionId") || stringField(record, "id"));
  }

  infra.addDispose(client.onChatEvent((payload) => {
    // Incoming events already belong to an explicit client subscription.
    // Re-subscribing here can replace a machine-scoped personal-chat
    // subscription for the same session id with a project-scoped one.
    // Adapters that neither own this session's subscription nor have any
    // mounted `agentChatEvent` listener (background/fallback adapters sharing
    // the same client) have nothing to deliver or deduplicate.
    if (!chatSubscriptions.has(payload.sessionId) && !events.hasListeners("agentChatEvent")) return;
    const follow = chatSubscriptions.get(payload.sessionId);
    const opening = follow ? smallFollows.get(follow) : undefined;
    if (opening && !opening.aborted) {
      // Flush held opening snapshot rows before a live event so a live row from
      // the same millisecond (or a live `done`) never overtakes earlier held rows.
      if (opening.heldEvents.length > 0) {
        const heldEvents = opening.heldEvents;
        opening.heldEvents = [];
        for (const held of heldEvents) emitChatEvent(held);
      }
      if (payload.event.type === "session_meta_updated" && Array.isArray(payload.event.threadComments)) {
        opening.sawLiveThreadComments = true;
      }
    }
    emitChatEvent(payload);
  }));

  if (typeof client.onActiveProjectChanged === "function") {
    infra.addDispose(client.onActiveProjectChanged(() => {
      if (typeof client.hasChatSubscription !== "function") return;
      for (const [sessionId, unsubscribe] of [...chatSubscriptions.entries()]) {
        if (!client.hasChatSubscription(sessionId)) {
          abortFollow(unsubscribe);
          chatSubscriptions.delete(sessionId);
        }
      }
    }));
  }

  infra.addDispose(() => {
    disposed = true;
    for (const unsubscribe of chatSubscriptions.values()) {
      abortFollow(unsubscribe);
      unsubscribe();
    }
    chatSubscriptions.clear();
  });

  infra.addDispose(events.on("projectBoundary", () => {
    for (const unsubscribe of chatSubscriptions.values()) {
      abortFollow(unsubscribe);
      unsubscribe();
    }
    chatSubscriptions.clear();
    visibleSessionId = null;
    deliveredEventSet.clear();
  }));

  // Only the capabilities read keeps its answer. Dropping every `chat.` read
  // here would also drop the last answers that stand in while the link is down.
  infra.addDispose(events.on("chatsInvalidated", () => {
    commands.invalidateCache(["chat.getSessionCapabilities"]);
  }));

  // A read carries a fallback; a mutation has none — its fallback could never
  // be resolved — so the two shapes stay disjoint at the wrapper too.
  const mutation = { idempotent: false } as const;
  const CAPABILITIES_READ_CACHE_TTL_MS = 15_000;
  async function write<T>(action: string, args: unknown): Promise<T> {
    const answer = await commands.call<T>(action, asRecord(args), mutation);
    if (!WRITES_WITHOUT_ROW.has(action)) events.emit("chatRowWritten", null);
    return answer;
  }
  function call<T>(action: string, args: unknown, fallback: T, idempotent = true, cacheTtlMs?: number): Promise<T> {
    return idempotent
      ? commands.call<T>(action, asRecord(args), cacheTtlMs ? { fallback, cacheTtlMs } : { fallback })
      : write<T>(action, args);
  }

  function callRequired<T>(
    action: string,
    args: unknown,
    capability: "Scheduled work" | "Chat history" | "Chat" | "Usage limit" | "Usage",
    idempotent: boolean,
  ): Promise<T> {
    if (!idempotent) return write<T>(action, args);
    return commands.call<T>(action, asRecord(args), {
      fallback: () => {
        throw new Error(`${capability} action '${action}' is unavailable on the connected ${BRAND.NAME} host.`);
      },
    });
  }

  function callRequiredRead<T>(action: string, args: unknown): Promise<T> {
    return callRequired<T>(action, args, "Chat history", true);
  }

  /** A large one-off read: not kept as the reconnect fallback (see `retainLastRead`). */
  function callLargeRead<T>(
    action: string,
    args: unknown,
    fallback: CommandCallOptions<T>["fallback"],
    joinInFlight?: false,
  ): Promise<T> {
    return commands.call<T>(action, asRecord(args), { fallback, retainLastRead: false, joinInFlight });
  }

  function callRequiredMutation<T>(action: string, args: unknown): Promise<T> {
    return callRequired<T>(action, args, "Chat", false);
  }

  /**
   * A chat's runtime pin names the machine the chat actually lives on. This
   * adapter speaks to exactly one machine, so every member the Electron
   * contract declares with a trailing pin must declare it here too — omitting
   * the parameter does not make the pin harmless, it makes JS discard it and
   * run the read or write against whichever host this adapter holds.
   *
   * The members below stay `async` so an unroutable pin rejects rather than
   * throwing synchronously out of the caller's expression; `onEvent` is the
   * exception, since a subscription has no promise to reject.
   */
  /**
   * An older host has no device-choice commands: that rejects as unsupported, so the tools pane keeps
   * picks to what this page shows (`chatDeviceSources.ts`). Before the host's hello nothing is known
   * yet, so that rejects as not connected, and the pane keeps what it had.
   */
  function requireDeviceSourceCommand(action: string): void {
    if (commands.hasAction(action)) return;
    if (commands.knowsActions()) throw new UnsupportedRemoteCommandError(action);
    throw new Error(`The machine this chat runs on hasn't connected yet; ${action} waits for it.`);
  }

  function guardPin(operation: string, pin: RuntimePinArg): void {
    assertWebRuntimePinRoutable(`agentChat.${operation}`, pin, infra);
  }

  // Typed, not cast: `AdeNamespace` compares every method implemented here
  // against the real `window.ade.agentChat` contract. The previous
  // `Record<string, unknown>` + `as` cast is what let `create`/`launch`
  // return the host's session SUMMARY (`sessionId`) where callers read an
  // `AgentChatSession` (`id`) — a mismatch TypeScript would have caught.
  const voiceActions = {
    geminiStart: "chat.startGeminiVoice",
    geminiTool: "chat.executeGeminiVoiceTool",
    geminiSync: "chat.syncGeminiVoiceState",
    geminiStop: "chat.stopGeminiVoice",
  };
  function voiceCommand<T>(key: keyof typeof voiceActions, args: unknown, pin: RuntimePinArg): Promise<T> {
    guardPin(key, pin);
    return write<T>(voiceActions[key], args);
  }
  const agentChat: AdeNamespace<"agentChat"> = {
    list: async (args?) => {
      // Session lists drive UI metadata only. Subscribing every result eagerly
      // replays each transcript tail and can block the selected chat's
      // hydration behind background sessions.
      const scope = openDomainScope(infra);
      const rows = await call<AgentChatSessionSummary[]>("chat.listSessions", args, []);
      if (Array.isArray(rows)) {
        for (const row of rows.slice(0, 24)) saveChatSummary(scope, row);
      }
      return rows;
    },
    getSummary: async (args, pin) => {
      guardPin("getSummary", pin);
      const scope = openDomainScope(infra);
      // No last good answer when the host is away: the pane holds its own, and
      // takes this one for what the chat's computer says now. Metadata reads
      // do not open a chat subscription (openBundle/getEventHistory/send own
      // live streams); subscribing here would replay 128 KiB tails for evicted
      // or background rows.
      const result = await commands.call<AgentChatSessionSummary | null>("chat.getSummary", asRecord(args), { fallback: null, retainLastRead: false, joinInFlight: false });
      saveChatSummary(scope, result);
      return result;
    },
    // Both answer with an AgentChatSessionSummary; every caller consumes an
    // AgentChatSession. Translate rather than pass through — see
    // `chatSessionFromRemoteSummary`.
    create: async (args, pin) => {
      guardPin("create", pin);
      const result = await callRequiredMutation<unknown>("chat.create", args);
      ensureFromResult(result);
      return chatSessionFromRemoteSummary(result);
    },
    launch: async (args) => {
      const result = await callRequiredMutation<unknown>("chat.launch", args);
      ensureFromResult(result);
      return chatSessionFromRemoteSummary(result);
    },
    launchCli: async (args) => {
      const result = await callRequiredMutation<AgentChatLaunchCliResult>("chat.launchCli", args);
      ensureFromResult(result);
      // The launch answers with ids, not a session summary; bind the pty so
      // terminal writes for this session resolve without waiting for a roster
      // read. (The previous `result.terminalSession` field never existed on
      // this type and registered `undefined` on every launch.)
      if (result?.sessionId && result?.ptyId) terminalRegistry.register(result.sessionId, result.ptyId);
      return result;
    },
    generateAutoLaneIdentity: async (args, pin) => {
      guardPin("generateAutoLaneIdentity", pin);
      return await callRequiredMutation<AutoLaneIdentitySuggestion>("chat.generateAutoLaneIdentity", args);
    },
    resolveBranchVars: async (args, pin) => {
      guardPin("resolveBranchVars", pin);
      return await callRequiredMutation<ResolveLaneBranchVarsResult>("chat.resolveBranchVars", args);
    },
    parallelLaunchState: {
      get: async (args: unknown, pin?: RuntimePinArg) => {
        guardPin("parallelLaunchState.get", pin);
        return await call("chat.getParallelLaunchState", args, null);
      },
      set: async (args: unknown, pin?: RuntimePinArg) => {
        guardPin("parallelLaunchState.set", pin);
        await call("chat.setParallelLaunchState", args, undefined, false);
      },
    },
    // The chat's device choice per kind (`ade devices use`), kept by its brain: without these the tools
    // pane can't see that a chat uses the ADE Cloud iPhone, and shows the lane's own simulator instead.
    getDeviceSources: async (args: { sessionId: string }, pin?: RuntimePinArg) => {
      guardPin("getDeviceSources", pin);
      requireDeviceSourceCommand("chat.getDeviceSources");
      return await callRequired<ChatDeviceSourcesResult>("chat.getDeviceSources", args, "Chat", true);
    },
    setDeviceSource: async (args: ChatSetDeviceSourceArgs, pin?: RuntimePinArg) => {
      guardPin("setDeviceSource", pin);
      requireDeviceSourceCommand("chat.setDeviceSource");
      return await callRequiredMutation<ChatDeviceSourcesResult>("chat.setDeviceSource", args);
    },
    getDevicePick: async (args: { sessionId: string; kind: DevicePickKind }, pin?: RuntimePinArg) => {
      guardPin("getDevicePick", pin);
      requireDeviceSourceCommand("chat.getDevicePick");
      return await callRequired<DevicePickPanel>("chat.getDevicePick", args, "Chat", true);
    },
    setDevicePick: async (args: DevicePickSetArgs, pin?: RuntimePinArg) => {
      guardPin("setDevicePick", pin);
      requireDeviceSourceCommand("chat.setDevicePick");
      return await callRequiredMutation<DevicePickPanel>("chat.setDevicePick", args);
    },
    getRootFullAccess: async (pin?: RuntimePinArg) => {
      guardPin("getRootFullAccess", pin);
      return await callRequired<{ applies: boolean; allowed: boolean }>("chat.getRootFullAccess", {}, "Chat", true);
    },
    setRootFullAccess: async (args: { allowed: boolean }, pin?: RuntimePinArg) => {
      guardPin("setRootFullAccess", pin);
      return await callRequiredMutation<{ applies: boolean; allowed: boolean }>("chat.setRootFullAccess", args);
    },
    fastModePolicy: {
      get: async () => {
        // A required read: an unavailable host must reach the caller's catch and
        // keep the last answer, not look like "the account has no row".
        const result = await callRequired<{ enabled?: boolean }>(
          "chat.getFastModeEnabled",
          {},
          "Chat",
          true,
        );
        return result?.enabled === true;
      },
      set: async (enabled: boolean) => {
        await call("chat.setFastModeEnabled", { enabled }, undefined, false);
        return enabled;
      },
    },
    drafts: {
      list: async (pin?: RuntimePinArg) => {
        guardPin("drafts.list", pin);
        const result = await call<unknown>("chat.listDrafts", {}, []);
        return Array.isArray(result) ? result as DraftEntry[] : [];
      },
      create: async (args: DraftCreateArgs, pin?: RuntimePinArg) => {
        guardPin("drafts.create", pin);
        return await callRequiredMutation<DraftEntry>("chat.createDraft", args);
      },
      delete: async (args: DraftDeleteArgs, pin?: RuntimePinArg) => {
        guardPin("drafts.delete", pin);
        return await callRequiredMutation<boolean>("chat.deleteDraft", args);
      },
      update: async (args: DraftUpdateArgs, pin?: RuntimePinArg) => {
        guardPin("drafts.update", pin);
        const result = await callRequiredMutation<DraftEntry | null>("chat.updateDraft", args);
        return (result ?? null) as DraftEntry | null;
      },
      claim: async (args: DraftClaimArgs, pin?: RuntimePinArg) => {
        guardPin("drafts.claim", pin);
        const result = await callRequiredMutation<DraftEntry | null>("chat.claimDraft", args);
        return (result ?? null) as DraftEntry | null;
      },
      sendNow: async (args: DraftDeleteArgs, pin?: RuntimePinArg) => {
        guardPin("drafts.sendNow", pin);
        return await callRequiredMutation<{ ok: boolean; error?: string }>("chat.sendDraftNow", args);
      },
    },
    threadComments: {
      list: async (args: ChatThreadCommentListArgs, pin?: RuntimePinArg) => {
        guardPin("threadComments.list", pin);
        // A cached list can resurrect sent comments. A fabricated empty
        // list can hide comments that the host deliberately held back.
        const result = await commands.call<unknown>("chat.listThreadComments", asRecord(args), {
          fallback: [], authoritative: true, retainLastRead: false,
        });
        if (!Array.isArray(result)) throw new Error("Invalid thread comment list.");
        return result as ChatThreadComment[];
      },
      create: async (args: ChatThreadCommentCreateArgs, pin?: RuntimePinArg) => {
        guardPin("threadComments.create", pin);
        return await callRequiredMutation<ChatThreadComment>("chat.createThreadComment", args);
      },
      update: async (args: ChatThreadCommentUpdateArgs, pin?: RuntimePinArg) => {
        guardPin("threadComments.update", pin);
        return await callRequiredMutation<ChatThreadComment>("chat.updateThreadComment", args);
      },
      delete: async (args: ChatThreadCommentDeleteArgs, pin?: RuntimePinArg) => {
        guardPin("threadComments.delete", pin);
        return await callRequiredMutation<{ deleted: boolean }>("chat.deleteThreadComment", args);
      },
    },
    handoff: async (args, pin) => {
      guardPin("handoff", pin);
      return await callRequiredMutation<AgentChatHandoffResult>("chat.handoff", args);
    },
    startSideChat: async (args, pin) => {
      guardPin("startSideChat", pin);
      return await callRequiredMutation<AgentChatStartSideChatResult>("chat.startSideChat", args);
    },
    endSideChat: async (args, pin) => {
      guardPin("endSideChat", pin);
      return await callRequiredMutation<AgentChatEndSideChatResult>("chat.endSideChat", args);
    },
    // The cross-machine handoff trio is a real sync command surface
    // (`chat.prepareCrossMachineHandoff` / `validateCrossMachineSource` /
    // `markCrossMachineHandoff` are all registered remote commands), so the web
    // client implements them rather than letting the fallback proxy answer
    // `undefined` — which made the handoff modal look like it had succeeded.
    // A host without them still fails loudly through `callRequired`.
    prepareCrossMachineHandoff: async (args, pin) => {
      guardPin("prepareCrossMachineHandoff", pin);
      return await callRequiredMutation<AgentChatPrepareCrossMachineHandoffResult>(
        "chat.prepareCrossMachineHandoff",
        args,
      );
    },
    validateCrossMachineSource: async (args, pin) => {
      guardPin("validateCrossMachineSource", pin);
      await callRequiredMutation<void>("chat.validateCrossMachineSource", args);
    },
    markCrossMachineHandoff: async (args: AgentChatMarkCrossMachineHandoffArgs, pin) => {
      guardPin("markCrossMachineHandoff", pin);
      await callRequiredMutation<void>("chat.markCrossMachineHandoff", args);
    },
    // The brain-owned move (registered `chat.*` remote commands). Reads are
    // idempotent; start/cancel/retry/approve/acknowledge are not replayed.
    getCrossMachineHandoffOptions: async (args, pin) => {
      guardPin("getCrossMachineHandoffOptions", pin);
      return await callRequiredRead<AgentChatCrossMachineHandoffOptionsResult>("chat.getCrossMachineHandoffOptions", args);
    },
    // Asks the destination through the source brain's own transport; a read,
    // so it is safe to repeat.
    previewCrossMachineHandoff: async (args, pin) => {
      guardPin("previewCrossMachineHandoff", pin);
      return await callRequiredRead<AgentChatPreviewCrossMachineHandoffResult>("chat.previewCrossMachineHandoff", args);
    },
    startCrossMachineHandoff: async (args, pin) => {
      guardPin("startCrossMachineHandoff", pin);
      return await callRequiredMutation<AgentChatCrossMachineHandoffRecord>("chat.startCrossMachineHandoff", args);
    },
    cancelCrossMachineHandoff: async (args, pin) => {
      guardPin("cancelCrossMachineHandoff", pin);
      return await callRequiredMutation<AgentChatCrossMachineHandoffRecord | null>("chat.cancelCrossMachineHandoff", args);
    },
    retryCrossMachineHandoff: async (args, pin) => {
      guardPin("retryCrossMachineHandoff", pin);
      return await callRequiredMutation<AgentChatCrossMachineHandoffRecord>("chat.retryCrossMachineHandoff", args);
    },
    resolveCrossMachineHandoffApproval: async (args, pin) => {
      guardPin("resolveCrossMachineHandoffApproval", pin);
      return await callRequiredMutation<AgentChatCrossMachineHandoffRecord | null>("chat.resolveCrossMachineHandoffApproval", args);
    },
    // "Move this lane to": the batch runs on the source brain the pin names.
    startCrossMachineBatchMove: async (args, pin) => {
      guardPin("startCrossMachineBatchMove", pin);
      return await callRequiredMutation<AgentChatCrossMachineBatchMoveRecord>("chat.startCrossMachineBatchMove", args);
    },
    getCrossMachineBatchMove: async (args, pin) => {
      guardPin("getCrossMachineBatchMove", pin);
      return await callRequiredRead<AgentChatCrossMachineBatchMoveRecord | null>("chat.getCrossMachineBatchMove", args);
    },
    crossMachineBatchSourceChanged: async (args, pin) => {
      guardPin("crossMachineBatchSourceChanged", pin);
      // Its answer decides a delete: only the host's answer now counts, never a kept one.
      return await commands.call<AgentChatCrossMachineBatchSourceChangedResult>(
        "chat.crossMachineBatchSourceChanged",
        asRecord(args),
        {
          fallback: () => {
            throw new Error(`Chat history action 'chat.crossMachineBatchSourceChanged' is unavailable on the connected ${BRAND.NAME} host.`);
          },
          authoritative: true,
          retainLastRead: false,
        },
      );
    },
    retryCrossMachineBatchMove: async (args, pin) => {
      guardPin("retryCrossMachineBatchMove", pin);
      return await callRequiredMutation<AgentChatCrossMachineBatchMoveRecord>("chat.retryCrossMachineBatchMove", args);
    },
    resolveCrossMachineBatchMoveApproval: async (args: AgentChatResolveCrossMachineBatchMoveApprovalArgs, pin) => {
      guardPin("resolveCrossMachineBatchMoveApproval", pin);
      return await callRequiredMutation<AgentChatCrossMachineBatchMoveRecord>("chat.resolveCrossMachineBatchMoveApproval", args);
    },
    acknowledgeCrossMachineHandoff: async (args, pin) => {
      guardPin("acknowledgeCrossMachineHandoff", pin);
      return await callRequiredMutation<AgentChatCrossMachineHandoffRecord | null>("chat.acknowledgeCrossMachineHandoff", args);
    },
    send: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("send", pin);
      // One id per send (`AgentChatSendArgs.clientSendId`): a retry of a message
      // the host already wrote is not sent twice.
      const record = asRecord(args);
      const stamped = record && typeof record.clientSendId !== "string"
        ? { ...record, clientSendId: crypto.randomUUID() }
        : args;
      const answer = await call<unknown>("chat.send", stamped, undefined, false);
      ensureChatSubscription(stringField(asRecord(args), "sessionId"));
      assertSendTaken(answer);
    },
    // The Work input box on the web: same contract as the desktop's runtime
    // action. The box keeps its own queue, so a busy CLI answers `deferred`
    // unless the caller asked the host to hold the text.
    typeIntoCli: async (args: AgentCliTypeArgs, pin?: RuntimePinArg): Promise<AgentCliTypeResult> => {
      guardPin("typeIntoCli", pin);
      // Typing a line at once is the old desktop terminal's path; ADE Web never had it.
      if (args.when === "now") throw new Error(`${BRAND.NAME} Web cannot type a line into a CLI at once. Send it from the CLI input box.`);
      const result = await callRequiredMutation<{ outcome?: AgentCliTypeResult["outcome"]; typedAtOnce?: boolean }>("chat.typeIntoCli", {
        sessionId: args.sessionId,
        text: args.text,
        ...(args.attachments?.length ? { attachments: args.attachments } : {}),
        holdUntilFree: args.holdUntilFree === true,
        ...(args.clientMessageId ? { clientMessageId: args.clientMessageId } : {}),
      });
      const outcome = result?.outcome;
      if (outcome !== "delivered" && outcome !== "deferred" && outcome !== "held" && outcome !== "ended") {
        throw new Error(`This ${BRAND.NAME} host cannot type into a CLI session yet. Update ${BRAND.NAME} on that computer.`);
      }
      return { outcome, ...(outcome === "delivered" && result?.typedAtOnce === true ? { typedAtOnce: true as const } : {}) };
    },
    steer: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("steer", pin);
      // Do NOT fabricate a queued success when chat.steer can't execute
      // (missing descriptor, disconnected/host_unavailable). A fake
      // `queued: true` would clear the draft and, for Send now, try to dispatch
      // a steer id that never existed — silently losing the message. Use an
      // unreachable-sentinel fallback and throw so the composer restores the
      // draft and surfaces the connection error instead.
      const UNSENT_SENTINEL = "__ade_steer_unsent__";
      const result = await call<AgentChatSteerResult>("chat.steer", args, {
        steerId: UNSENT_SENTINEL,
        queued: false,
      }, false);
      if (result.steerId === UNSENT_SENTINEL) {
        throw new Error(`Couldn't reach the ${BRAND.NAME} host to send this message. Check the connection and resend.`);
      }
      return result;
    },
    cancelSteer: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("cancelSteer", pin);
      // An unreachable host must not resolve: the message stays queued and the
      // agent still sends it, so a silent `undefined` reads as a cancellation
      // that never happened. Every other mutation here already throws.
      await callRequiredMutation("chat.cancelSteer", args);
    },
    editSteer: async (args: unknown) => {
      await callRequiredMutation("chat.editSteer", args);
    },
    moveSteer: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("moveSteer", pin);
      await callRequiredMutation("chat.moveSteer", args);
    },
    dispatchSteer: async (args, pin) => {
      guardPin("dispatchSteer", pin);
      return await callRequiredMutation<AgentChatDispatchSteerResult>("chat.dispatchSteer", args);
    },
    cancelDispatchedSteer: async (args, pin) => {
      guardPin("cancelDispatchedSteer", pin);
      return await callRequiredMutation<AgentChatCancelDispatchedSteerResult>(
        "chat.cancelDispatchedSteer",
        args,
      );
    },
    interrupt: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("interrupt", pin);
      return await call<AgentChatInterruptResult>(
        "chat.interrupt",
        args,
        { mode: "stop_and_clear", cancelledQueuedCount: 0 },
        false,
      );
    },
    restartSession: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("restartSession", pin);
      // A host without the action must fail loudly, not report "not restarted".
      return await callRequiredMutation("chat.restartSession", args);
    },
    // Recently deleted chats (Settings, and Reopen on a Work row).
    listDeleted: async (args, pin) => {
      guardPin("listDeleted", pin);
      return await callRequired<DeletedChatListResult>("chat.listDeleted", args ?? {}, "Chat history", true);
    },
    getDeletedDetail: async (args, pin) => {
      guardPin("getDeletedDetail", pin);
      // A transcript page: not kept as a reconnect answer once the preview closes.
      return await callLargeRead<ExternalSessionDetail>("chat.getDeletedDetail", args, () => {
        throw new Error(`Chat history action 'chat.getDeletedDetail' is unavailable on the connected ${BRAND.NAME} host.`);
      });
    },
    reopenDeleted: async (args, pin) => {
      guardPin("reopenDeleted", pin);
      return await callRequiredMutation<DeletedChatReopenResult>("chat.reopenDeleted", args);
    },
    removeDeleted: async (args, pin) => {
      guardPin("removeDeleted", pin);
      return await callRequiredMutation<DeletedChatRemoveResult>("chat.removeDeleted", args);
    },
    // The ways out of a stuck chat: each recovery button calls the chat's own
    // machine.
    recoverTurn: async (args, pin) => {
      guardPin("recoverTurn", pin);
      return await callRequiredMutation("chat.recoverTurn", args);
    },
    recoverCodexTurn: async (args, pin) => {
      guardPin("recoverCodexTurn", pin);
      return await callRequiredMutation("chat.recoverCodexTurn", args);
    },
    resolveUnprocessedMessage: async (args, pin) => {
      guardPin("resolveUnprocessedMessage", pin);
      return await callRequiredMutation("chat.resolveUnprocessedMessage", args);
    },
    reactToMessage: async (args, pin) => {
      guardPin("reactToMessage", pin);
      return await callRequiredMutation("chat.reactToMessage", args);
    },
    // Chats, lanes and terminals for the composer's @ menu.
    listMentionSuggestions: async (args, pin) => {
      guardPin("listMentionSuggestions", pin);
      return await callRequired<ChatMentionSuggestResult>("chat.listMentionSuggestions", args, "Chat", true);
    },
    stopTask: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("stopTask", pin);
      return await call(
        "chat.stopTask",
        args,
        { sessionId: "", taskId: "", stopped: false },
        false,
      );
    },
    backgroundCommand: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("backgroundCommand", pin);
      return await call(
        "chat.backgroundCommand",
        args,
        { sessionId: "", itemId: "", moved: false },
        false,
      );
    },
    restoreCancelledQueue: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("restoreCancelledQueue", pin);
      return await call<AgentChatRestoreCancelledQueueResult>(
        "chat.restoreCancelledQueue",
        args,
        { restored: false, restoredCount: 0 },
        false,
      );
    },
    approve: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("approve", pin);
      await call("chat.approve", args, undefined, false);
    },
    respondToInput: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("respondToInput", pin);
      return await call<AgentChatRespondToInputResult | void>("chat.respondToInput", args, undefined, false);
    },
    dismissPendingInput: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("dismissPendingInput", pin);
      await call("chat.dismissPendingInput", args, undefined, false);
    },
    launchDefaults: async (pin?: RuntimePinArg) => {
      guardPin("launchDefaults", pin);
      return await call<AgentChatLaunchDefaults | null>("chat.getLaunchDefaults", {}, null);
    },
    models: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("models", pin);
      return await call("chat.models", args, []);
    },
    modelCatalog: async (args?, pin?) => {
      // A catalog describes the machine that served it, so a foreign pin cannot
      // be answered from this adapter's single connection. The picker treats a
      // rejection as "no catalog" and falls back to the pin-scoped model list.
      guardPin("modelCatalog", pin);
      return await call<AgentChatModelCatalog>("chat.modelCatalog", args, {
        groups: [],
        fetchedAt: new Date(0).toISOString(),
        stale: true,
      });
    },
    archive: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("archive", pin);
      await call("chat.archive", args, undefined, false);
    },
    unarchive: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("unarchive", pin);
      await call("chat.unarchive", args, undefined, false);
    },
    delete: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("delete", pin);
      const scope = openDomainScope(infra);
      const result = await call<{ recoverable?: unknown } | null | undefined>("chat.delete", args, undefined, false);
      const deletedId = stringField(asRecord(args), "sessionId");
      if (deletedId) scope?.drop("chatSummary", deletedId);
      // An older machine sends no `recoverable`: the caller keeps its Undo.
      return typeof result?.recoverable === "boolean" ? { recoverable: result.recoverable } : null;
    },
    updateSession: async (args, pin) => {
      guardPin("updateSession", pin);
      return await callRequiredMutation<AgentChatSession>("chat.updateSession", args);
    },
    regenerateSessionMetadata: async (args, pin) => {
      guardPin("regenerateSessionMetadata", pin);
      return await callRequiredMutation<AgentChatRegenerateSessionMetadataResult>(
        "chat.regenerateSessionMetadata",
        args,
      );
    },
    createEventWait: async (args: CreateEventWaitArgs, pin?: RuntimePinArg) => {
      guardPin("createEventWait", pin);
      return await callRequiredMutation<CreatedEventWait>("chat.createEventWait", args);
    },
    listEventWaits: async (args: ListEventWaitsArgs | undefined, pin?: RuntimePinArg) => {
      guardPin("listEventWaits", pin);
      return await callRequired<ChatEventWait[]>("chat.listEventWaits", args, "Chat", true);
    },
    cancelEventWait: async (args: CancelEventWaitArgs, pin?: RuntimePinArg) => {
      guardPin("cancelEventWait", pin);
      return await callRequiredMutation<ChatEventWait>("chat.cancelEventWait", args);
    },
    createScheduledWork: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("createScheduledWork", pin);
      return await callRequired<AgentChatCreateScheduledWorkResult>(
        "chat.createScheduledWork", args, "Scheduled work", false,
      );
    },
    listScheduledWork: async (args?: unknown, pin?: RuntimePinArg) => {
      guardPin("listScheduledWork", pin);
      return await call<AgentChatScheduledWorkItem[]>("chat.listScheduledWork", args, []);
    },
    cancelScheduledWork: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("cancelScheduledWork", pin);
      return await callRequired<AgentChatCancelScheduledWorkResult>(
        "chat.cancelScheduledWork", args, "Scheduled work", false,
      );
    },
    resumeUsageLimitNow: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("resumeUsageLimitNow", pin);
      return await callRequired<AgentChatResumeUsageLimitNowResult>(
        "chat.resumeUsageLimitNow", args, "Usage limit", false,
      );
    },
    continueUsageLimitOnAlternate: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("continueUsageLimitOnAlternate", pin);
      return await callRequired<AgentChatContinueUsageLimitOnAlternateResult>(
        "chat.continueUsageLimitOnAlternate", args, "Usage limit", false,
      );
    },
    switchAccount: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("switchAccount", pin);
      return await callRequired<AgentChatSwitchAccountResult>(
        "chat.switchAccount", args, "Chat", false,
      );
    },
    getFallbackChain: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("getFallbackChain", pin);
      return await callRequired<AgentChatFallbackChainView>(
        "chat.getFallbackChain", args, "Chat", false,
      );
    },
    setFallbackChain: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("setFallbackChain", pin);
      return await callRequired<AgentChatFallbackChainView>(
        "chat.setFallbackChain", args, "Chat", false,
      );
    },
    setScheduledWorkItemPaused: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("setScheduledWorkItemPaused", pin);
      return await callRequired<AgentChatSetScheduledWorkItemPausedResult>(
        "chat.setScheduledWorkItemPaused", args, "Scheduled work", false,
      );
    },
    runScheduledWorkNow: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("runScheduledWorkNow", pin);
      return await callRequired<AgentChatRunScheduledWorkNowResult>(
        "chat.runScheduledWorkNow", args, "Scheduled work", false,
      );
    },
    setScheduledWorkPaused: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("setScheduledWorkPaused", pin);
      return await callRequired<AgentChatSetScheduledWorkPausedResult>(
        "chat.setScheduledWorkPaused", args, "Scheduled work", false,
      );
    },
    warmupModel: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("warmupModel", pin);
      await call("chat.warmupModel", args, undefined, false);
    },
    // The web client starts the provider on the first send, as before: a host
    // that predates draft warmups would refuse an unknown command.
    prewarmDraft: async (_args: unknown, pin?: RuntimePinArg) => {
      guardPin("prewarmDraft", pin);
      return { warming: false, reason: "unavailable" as const };
    },
    // No promise to reject: a subscription taking a foreign pin is asking for
    // another machine's event stream, and handing back this machine's stream
    // would be a silent mis-route, so the refusal is synchronous.
    onEvent: (listener, pin, options) => {
      guardPin("onEvent", pin);
      const removeEvents = events.on("agentChatEvent", listener as never);
      if (!options?.onResync) return removeEvents;
      // The snapshot a reconnect brings is bounded, so it can miss part of a
      // long gap; returning from a hibernated background tab can also miss
      // events if the socket stayed technically open while throttled.
      const removeReconnect = whenReconnected(client, options.onResync);
      const removeForeground = typeof client.onForegroundResumed === "function"
        ? client.onForegroundResumed(() => options.onResync?.())
        : () => {};
      return () => {
        removeForeground();
        removeReconnect();
        removeEvents();
      };
    },
    slashCommands: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("slashCommands", pin);
      return await call("chat.getSlashCommands", args, []);
    },
    reloadClaudePlugins: (args) =>
      callRequiredMutation<AgentChatReloadClaudePluginsResult>("chat.reloadClaudePlugins", args),
    setClaudeOutputStyle: (args) => callRequiredMutation<AgentChatSession>("chat.setClaudeOutputStyle", args),
    getSubagentTranscript: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("getSubagentTranscript", pin);
      return await call("chat.getSubagentTranscript", args, null);
    },
    getTeamBoard: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("getTeamBoard", pin);
      // This runs on the chat's own host (the pin routes it). A host whose
      // command list has no board is an older DAEX: say so, rather than
      // answer "no team", so the board can ask for an update there.
      if (commands.knowsActions() && !commands.hasAction("chat.getTeamBoard")) {
        throw new UnsupportedRemoteCommandError("chat.getTeamBoard");
      }
      // Each read has its own cursor: none is kept as a reconnect fallback
      // (the board hook keeps the board it shows).
      return await callLargeRead("chat.getTeamBoard", args, null);
    },
    getMainTranscript: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("getMainTranscript", pin);
      return await call("chat.getMainTranscript", args, null);
    },
    getContextUsage: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("getContextUsage", pin);
      return await call("chat.getContextUsage", args, null);
    },
    getClaudeUsage: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("getClaudeUsage", pin);
      return await callRequired("chat.getClaudeUsage", args, "Usage", true);
    },
    rewindFiles: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("rewindFiles", pin);
      return await call(
        "chat.rewindFiles",
        args,
        {
          canRewind: false,
          filesChanged: [],
          insertions: 0,
          deletions: 0,
          dryRun: true,
        },
        false
      );
    },
    fileSearch: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("fileSearch", pin);
      const record = asRecord(args);
      // Empty-query fileSearch is only a desktop quick-open index warm ping.
      // Over the web relay it would transfer a full file-request round-trip on
      // every thread switch and compete with chat history hydration.
      if (typeof record.query !== "string" || !record.query.trim()) return [];
      try {
        const blob = await requestFileBlob(client, infra.state, "quickOpen", record);
        return JSON.parse(blob.content);
      } catch {
        return [];
      }
    },
    getTurnFileDiff: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("getTurnFileDiff", pin);
      return await call("chat.getTurnFileDiff", args, null);
    },
    listSubagents: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("listSubagents", pin);
      return await call("chat.listSubagents", args, []);
    },
    listPendingInputs: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("listPendingInputs", pin);
      return await call("chat.listPendingInputs", args, { requests: [] });
    },
    getSessionCapabilities: async (args, pin) => {
      guardPin("getSessionCapabilities", pin);
      return await call<AgentChatSessionCapabilities>("chat.getSessionCapabilities", args, {
        supportsSubagentInspection: false,
        supportsSubagentControl: false,
        supportsReviewMode: false,
        subagent: NO_SUBAGENT_CAPABILITY,
      }, true, CAPABILITIES_READ_CACHE_TTL_MS);
    },
    saveTempAttachment: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("saveTempAttachment", pin);
      return await call("chat.saveTempAttachment", args, { path: "" }, false);
    },
    getAttachmentStagingMode: async (pin) => {
      guardPin("getAttachmentStagingMode", pin);
      return supportsChunkedUploads(infra)
        ? { mode: "chunked", maxBytes: MAX_CHAT_ATTACHMENT_BYTES }
        : { mode: "base64", maxBytes: LEGACY_MAX_CHAT_ATTACHMENT_BYTES };
    },
    stageBrowserAttachment: browserAttachmentUploader(infra),
    stageFileAttachment: async () => {
      throw new Error("Attachment upload is not available in the web client.");
    },
    getImageDataUrl: async (path: string, pin?: RuntimePinArg) => {
      guardPin("getImageDataUrl", pin);
      // Chat attachments live in `.ade/attachments`, outside the artifact
      // file-request jail. Use the chat command that owns those paths instead.
      return await callLargeRead<{ dataUrl: string }>("chat.getImageDataUrl", { path }, () => {
        // Reject, never `{ dataUrl: "" }`: the attachment reader caches a
        // resolved answer, so an empty one would outlive the reconnect.
        throw new Error(`Image previews are unavailable on the connected ${BRAND.NAME} host.`);
      });
    },
    resolveSmartLinkPreview: (args: unknown) => {
      const record = asRecord(args);
      const url = stringField(record, "url");
      return call("chat.resolveSmartLinkPreview", record, deriveSmartLinkPreview(url));
    },
    resolveSmartLinkImage: (args: { url: string }) =>
      call<{ dataUrl: string | null }>("chat.resolveSmartLinkImage", { url: args.url }, { dataUrl: null }),
    resolveSourceFavicons: (args: { domains: string[] }) =>
      call<{ icons: Record<string, string | null> }>("chat.resolveSourceFavicons", { domains: args.domains }, { icons: {} }),
    openBundle: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("openBundle", pin);
      // Before `hello_ok` delivers command descriptors, a missing action proves
      // nothing — return null so the caller falls back for this open without
      // permanently poisoning `openBundleUnsupportedPinKeys`.
      if (!commands.knowsActions()) return null;
      if (!commands.hasAction("chat.openBundle")) {
        throw new UnsupportedRemoteCommandError("chat.openBundle");
      }
      const record = asRecord(args);
      const scope = openDomainScope(infra);
      const bundle = await followAndRead(stringField(record, "sessionId"), () => commands.call<AgentChatOpenBundleResult | null>(
        "chat.openBundle",
        {
          ...record,
          maxEvents: boundedPositiveInteger(
            record.maxEvents,
            WEB_CHAT_INITIAL_HISTORY_MAX_EVENTS,
          ),
          maxBytes: boundedPositiveInteger(
            record.maxBytes,
            WEB_CHAT_INITIAL_HISTORY_MAX_BYTES,
          ),
        },
        // Its caller times the answer against its own send, so it takes no earlier one's.
        { fallback: null, retainLastRead: false, joinInFlight: false },
      ), (result) => result?.history, {
        bundledCommentsOf: (result) => (Array.isArray(result?.threadComments) ? result.threadComments : undefined),
        resumeDelta: typeof record.afterOffset === "number" && Number.isFinite(record.afterOffset),
      });
      saveChatSummary(scope, bundle?.summary);
      dropMissingChat(scope, record, bundle?.history);
      return bundle;
    },
    getEventHistory: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("getEventHistory", pin);
      const record = asRecord(args);
      // Foreground chat opens own the boot-priority gate as one logical open
      // in AgentChatPane, so stale fallbacks and background maintenance reads
      // never take priority from the active chat.
      const scope = openDomainScope(infra);
      const answer = await followAndRead(stringField(record, "sessionId"), () => callLargeRead(
        "chat.getChatEventHistory",
        {
          ...record,
          maxEvents: boundedPositiveInteger(
            record.maxEvents,
            WEB_CHAT_INITIAL_HISTORY_MAX_EVENTS,
          ),
          maxBytes: boundedPositiveInteger(
            record.maxBytes,
            WEB_CHAT_HISTORY_MAX_BYTES,
          ),
        },
        {
          // This fallback is only used when the host command could not be
          // reached or dispatched — i.e. the runtime is unreachable, NOT an
          // authoritative "no such session". Without `unavailable` the renderer
          // treats the bare `sessionFound: false` as authoritative and either
          // tombstones the chat or wipes the rendered transcript.
          sessionId: stringField(record, "sessionId"),
          events: [],
          truncated: false,
          sessionFound: false,
          unavailable: true,
        },
        false,
      ), (history) => history, {
        resumeDelta: typeof record.afterOffset === "number" && Number.isFinite(record.afterOffset),
      });
      dropMissingChat(scope, record, answer);
      return answer;
    },
    getEventHistoryPage: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("getEventHistoryPage", pin);
      const record = asRecord(args);
      ensureChatSubscription(stringField(record, "sessionId"), { visible: true });
      const historyPageAction = commands.hasAction("chat.getChatEventHistoryPage")
        ? "chat.getChatEventHistoryPage"
        : commands.hasAction("agentChat.getEventHistoryPage")
          ? "agentChat.getEventHistoryPage"
          : "chat.getChatEventHistoryPage";
      return await callLargeRead(
        historyPageAction,
        {
          ...record,
          maxBytes: WEB_CHAT_HISTORY_PAGE_BYTES,
        },
        () => {
          throw new Error(`Chat history action '${historyPageAction}' is unavailable on the connected ${BRAND.NAME} host.`);
        },
      );
    },
    // The host's sync commands (`chat.setGoal` ... `chat.clearGoal`).
    goal: {
      set: async (args: unknown, pin?: RuntimePinArg) => {
        guardPin("goal.set", pin);
        return await callRequiredMutation("chat.setGoal", args);
      },
      edit: async (args: unknown, pin?: RuntimePinArg) => {
        guardPin("goal.edit", pin);
        return await callRequiredMutation("chat.editGoal", args);
      },
      pause: async (args: unknown, pin?: RuntimePinArg) => {
        guardPin("goal.pause", pin);
        return await callRequiredMutation("chat.pauseGoal", args);
      },
      resume: async (args: unknown, pin?: RuntimePinArg) => {
        guardPin("goal.resume", pin);
        return await callRequiredMutation("chat.resumeGoal", args);
      },
      clear: async (args: unknown, pin?: RuntimePinArg) => {
        guardPin("goal.clear", pin);
        return await callRequiredMutation("chat.clearGoal", args);
      },
    },
    codex: {
      geminiStart: (args, pin) => voiceCommand("geminiStart", args, pin),
      geminiTool: (args, pin) => voiceCommand("geminiTool", args, pin),
      geminiSync: (args, pin) => voiceCommand("geminiSync", args, pin),
      geminiStop: (args, pin) => voiceCommand("geminiStop", args, pin),
      getGoal: async (args: unknown, pin?: RuntimePinArg) => {
        guardPin("codex.getGoal", pin);
        return await call("chat.codex.getGoal", args, null);
      },
      setGoalStatus: async (args: unknown, pin?: RuntimePinArg) => {
        guardPin("codex.setGoalStatus", pin);
        return await call("chat.codex.setGoalStatus", args, null, false);
      },
      // Experimental Codex voice is desktop-only while it is being evaluated.
      realtimeStart: async (): Promise<never> => {
        throw new Error("Codex voice is available in the desktop app only.");
      },
      realtimeStop: async () => {},
      realtimeState: async () => ({ status: "ended" as const, working: false, captions: [], handoffs: 0, error: null }),
      resetMemory: async (args: unknown, pin?: RuntimePinArg) => {
        guardPin("codex.resetMemory", pin);
        await call("chat.codex.resetMemory", args, undefined, false);
      },
      terminateBackgroundTerminal: async (args: unknown, pin?: RuntimePinArg) => {
        guardPin("codex.terminateBackgroundTerminal", pin);
        await call("chat.codex.terminateBackgroundTerminal", args, undefined, false);
      },
    },
  };

  return agentChat;
}

function boundedPositiveInteger(value: unknown, maximum: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return maximum;
  return Math.max(1, Math.min(maximum, Math.floor(value)));
}

function asRecord(args: unknown): Record<string, unknown> {
  return args && typeof args === "object" ? (args as Record<string, unknown>) : {};
}

function stringField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value : "";
}
