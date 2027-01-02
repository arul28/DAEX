/**
 * The parent's side of a chat started on DAEX Cloud: what `machines.call` does
 * for a child on a machine that exists, done before the computer does. The
 * child's chat id is the launch id, so its report is accepted from the first
 * one; the computer's key is filled in once the launch has one.
 */
import { buildMirroredChildPendingRequest, claudeCloudSignInRequest, cliChildWaitRequest } from "../../../../desktop/src/main/services/chat/scoutMirroredChildCards";
import { randomBytes } from "node:crypto";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { CLOUD_LAUNCH_UNKNOWN_SENTENCE } from "../../../../desktop/src/shared/cloudLaunchCard";
import { readRecord } from "../../../../desktop/src/shared/guards";
import { isPermissionLevel } from "../../../../desktop/src/shared/permissionLadder";
import { foreignCallerSessionId } from "../../../../desktop/src/shared/runtimeClientNames";
import type {
  CloudLaneLaunchParents,
  CloudLaunchParentLink,
  CloudLaunchParentOrphaned,
} from "../../../../desktop/src/main/services/adeCloud/cloudLaunchParentGrant";
import type { ChatLaunchSnapshot } from "../../../../desktop/src/shared/types";
import type { CloudLaunchRecord } from "../../../../account-directory/src/cloud/contract";
import { errorMessage } from "../account/machineBridge";
import type { CrossScopeChats } from "./crossScopeChats";

export type CloudLaunchParentLinkHandle = CloudLaunchParentLink & {
  /** Discards an uncommitted pending link immediately when `service.start()` fails before publishing. */
  discard(): void;
};

export type CloudLaunchParentsHandle = Omit<CloudLaneLaunchParents, "link"> & {
  link(input: Parameters<CloudLaneLaunchParents["link"]>[0]): Promise<CloudLaunchParentLinkHandle | CloudLaunchParentOrphaned | null>;
  /**
   * Discards uncommitted subagent pending links whose parent chat was deleted
   * mid-preflight, remembering them briefly so a launch that finishes preflight
   * afterwards is cancelled instead of committed as a phantom child.
   */
  discardPendingForParents(parentSessionIds: readonly string[]): string[];
  /** Asks DAEX Cloud about each child at work there: one whose computer is gone never reports, and its parent would wait for good. */
  checkLostComputers(): Promise<void>;
};

/** A launch is no longer followed once its agent runs, so its computer's end is asked for this often. Nothing runs without such a child. */
const LOST_COMPUTER_CHECK_MS = 5 * 60_000;

export function createCloudLaunchParents(deps: {
  chats: Pick<CrossScopeChats, "locateChat" | "recordRemoteChild" | "noteRemoteChildWorking" | "remoteChild" | "bindRemoteChild" | "reportForRemoteChild" | "parentReboundSince">
    & Partial<Pick<CrossScopeChats, "router" | "markRemoteChildStarted" | "findChat" | "locateChatBootingIfFound" | "workingCloudChildren" | "closeCardsOfLostChild">>;
  /** This machine on the account; null before it has an identity. */
  thisMachine(): Promise<{ deviceId: string; machineKey: string; name: string } | null>;
  /** Optional synchronous check for parents deleted mid-preflight. */
  isParentDeleted?: ((parentSessionId: string) => boolean) | null;
  /** Cancels an orphaned subagent launch whose parent was deleted mid-preflight. */
  cancelCloudLaunch?: ((input: { launchId: string; parentChatSessionId: string }) => Promise<unknown>) | null;
  /** A launch as DAEX Cloud has it now; null when it can't say. */
  launchStatus?: ((launchId: string) => Promise<CloudLaunchRecord | null>) | null;
  logger?: { warn(event: string, meta?: Record<string, unknown>): void } | null;
}): CloudLaunchParentsHandle {
  const { chats } = deps;
  /** Ends already reported, by launch and attempt: a finished launch is published more than once. */
  const reported = new Set<string>();
  const waitingForLogin = new Map<string, { parentSessionId: string; signature: string }>();
  /** Ends whose report could not be saved, by child: told again with the next check, unless the launch changes first. */
  const unsavedEnds = new Map<string, { launch: ChatLaunchSnapshot; stoppedByParent: boolean }>();
  /**
   * Pending links created before `service.start()` validates gitPreflight/model.
   * Committed to `remote-children.json` only once `launchChanged` (synchronous
   * `publish(record)` inside `service.start()`) or `link.started()` fires, so a
   * rejected `service.start()` never leaves a durable phantom `working: true` entry.
   */
  type PendingLinkRecord = Parameters<CrossScopeChats["recordRemoteChild"]>[0] & { requestedAt: number };
  type PendingLinkEntry = { createdAt: number; record: PendingLinkRecord };
  const PENDING_LINK_TTL_MS = 5 * 60_000;
  const MAX_PENDING_LINKS = 64;
  const MAX_DELETED_PARENTS = 256;
  const pendingLinks = new Map<string, PendingLinkEntry>();
  const deletedParents = new Map<string, number>();
  const orphanedPendingLaunches = new Map<string, { createdAt: number; parentChatSessionId: string }>();

  const normalizeLaunchKey = (launchId: string): string => launchId.trim().toLowerCase();

  const pruneBounded = <T>(
    map: Map<string, T>,
    maxSize: number,
    cutoff: number,
    timestampOf: (value: T) => number,
  ): void => {
    for (const [key, entry] of map) {
      if (timestampOf(entry) < cutoff) map.delete(key);
    }
    while (map.size > maxSize) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  };

  const pruneTracking = (now = Date.now(), pendingLimit = MAX_PENDING_LINKS): void => {
    const cutoff = now - PENDING_LINK_TTL_MS;
    pruneBounded(pendingLinks, pendingLimit, cutoff, (entry) => entry.createdAt);
    pruneBounded(orphanedPendingLaunches, MAX_PENDING_LINKS, cutoff, (entry) => entry.createdAt);
    pruneBounded(deletedParents, MAX_DELETED_PARENTS, cutoff, (at) => at);
  };

  const isParentDeleted = (parentSessionId: string): boolean => {
    const trimmed = parentSessionId.trim();
    if (!trimmed) return false;
    const deletedAt = deletedParents.get(trimmed);
    if (deletedAt !== undefined) {
      if (Date.now() - deletedAt <= PENDING_LINK_TTL_MS) return true;
      deletedParents.delete(trimmed);
    }
    return deps.isParentDeleted?.(trimmed) === true;
  };

  /** The chat a link asked for by `parentSessionId` belongs to now: a Lead made a scout since then is that scout. */
  const currentParentId = (parentSessionId: string, requestedAt: number): string =>
    chats.parentReboundSince(parentSessionId, requestedAt)?.to ?? parentSessionId;

  /** Finds that chat, booting its scope when requested, and repeats when graduation rebinds it mid-search. */
  const locateCurrentParent = async (
    parentSessionId: string,
    requestedAt: number,
    options?: { bootIfFound?: boolean },
  ) => {
    for (;;) {
      const rebound = chats.parentReboundSince(parentSessionId, requestedAt);
      const id = rebound?.to ?? parentSessionId;
      let located: Awaited<ReturnType<NonNullable<typeof chats.locateChatBootingIfFound>>> =
        await chats.locateChat(id, { boot: false, ...(rebound ? { hint: rebound.toScope } : {}) });
      if ((!located || !located.runtime.agentChatService) && options?.bootIfFound) {
        if (chats.locateChatBootingIfFound) {
          located = await chats.locateChatBootingIfFound(id, rebound?.toScope ?? null);
        } else if (chats.findChat) {
          const onDiskScope = await chats.findChat(id);
          if (onDiskScope) {
            located = await chats.locateChat(id, { boot: true, hint: onDiskScope });
          }
        }
      }
      if (currentParentId(parentSessionId, requestedAt) === id) return { id, located };
    }
  };

  const cancelOrphaned = (launchId: string, parentChatSessionId: string): void => {
    if (!deps.cancelCloudLaunch) return;
    void deps.cancelCloudLaunch({ launchId, parentChatSessionId }).catch((error: unknown) => {
      deps.logger?.warn("cloud_launch_parents.orphan_cancel_failed", {
        launchId,
        parentChatSessionId,
        error: errorMessage(error),
      });
    });
  };

  const commitPendingLink = (launchId: string): "committed" | "orphaned" | "missing" => {
    const key = normalizeLaunchKey(launchId);
    const orphaned = orphanedPendingLaunches.get(key);
    if (orphaned) {
      orphanedPendingLaunches.delete(key);
      pendingLinks.delete(key);
      cancelOrphaned(key, orphaned.parentChatSessionId);
      return "orphaned";
    }
    const pending = pendingLinks.get(key);
    if (!pending) return "missing";
    pendingLinks.delete(key);
    const { parentChatSessionId, requestedAt } = pending.record;
    if (!pending.record.peer && isParentDeleted(currentParentId(parentChatSessionId, requestedAt))) {
      // As the chat that started it: only that one may cancel it without asking.
      cancelOrphaned(key, parentChatSessionId);
      return "orphaned";
    }
    chats.recordRemoteChild(pending.record);
    return "committed";
  };

  /**
   * The child can't report any more. Once, and only while it still owes a report: the parent is told what it can do.
   * `by`: null when nobody can say who deleted the computer.
   */
  const reportGone = (childId: string, title: string, childTurnId: string, by: "person" | "other" | null, quietly: boolean): boolean => {
    chats.closeCardsOfLostChild?.(childId);
    const child = chats.remoteChild(childId);
    if (!child?.working) return false;
    const spawnKind = child.peer ? "peer" as const : "subagent" as const;
    const status = "stopped" as const;
    const summary = by === "person" ? "Its lane was deleted." : "Its computer is gone.";
    return chats.reportForRemoteChild({
      childSessionId: childId,
      childTitle: title,
      childProvider: "unknown",
      spawnKind,
      resultStatus: status,
      summary,
      wakeText: by === "person" ? `The lane of "${title}" was deleted.` : `The computer of "${title}" is gone. Check what it finished.`,
      spawnCompletion: { childSessionId: childId, childTitle: title, spawnKind, status, childTurnId, summary },
      ...(quietly ? { routeQuietly: true } : {}),
    });
  };

  const checkLostComputers = async (): Promise<void> => {
    for (const { launch, stoppedByParent } of [...unsavedEnds.values()]) handle.launchChanged(launch, stoppedByParent);
    if (!deps.launchStatus) return;
    for (const { childSessionId, machineName } of chats.workingCloudChildren?.() ?? []) {
      try {
        const launch = await deps.launchStatus(childSessionId);
        if (!launch?.computerDeletedBy) continue;
        reportGone(childSessionId, launch.laneName?.trim() || machineName, `launch-gone:${launch.updatedAt}`, launch.computerDeletedBy, false);
      } catch (error) {
        deps.logger?.warn("cloud_launch_parents.lost_check_failed", { launchId: childSessionId, error: errorMessage(error) });
      }
    }
  };
  setInterval(() => void checkLostComputers(), LOST_COMPUTER_CHECK_MS).unref();

  const handle: CloudLaunchParentsHandle = {
    checkLostComputers,

    async link({ launchId, parentChatSessionId, permissionLevel, args, requestedAt: askedAt }) {
      const requestedAt = typeof askedAt === "number" && Number.isFinite(askedAt) ? askedAt : Date.now();
      const create = args.chat?.create;
      const key = normalizeLaunchKey(launchId);
      const trimmedParentId = parentChatSessionId.trim();
      if ((!create && args.kind !== "cli") || !key || !trimmedParentId) return null;
      // A CLI launch can arrive from a host newer than this brain's launch schema.
      const cli = !create && "cli" in args ? readRecord(args.cli) : null;
      const spawnKind = (create?.spawnKind ?? cli?.spawnKind) === "peer" ? "peer" : "subagent";
      const markOrphaned = (): CloudLaunchParentOrphaned => {
        const now = Date.now();
        orphanedPendingLaunches.delete(key);
        orphanedPendingLaunches.set(key, { createdAt: now, parentChatSessionId: trimmedParentId });
        pruneTracking(now);
        return { orphaned: true };
      };
      const machine = await deps.thisMachine();
      if (spawnKind !== "peer" && isParentDeleted(currentParentId(trimmedParentId, requestedAt))) return markOrphaned();
      const parentSessionId = machine ? foreignCallerSessionId(machine.deviceId, trimmedParentId) : null;
      let parentId: string;
      let located: Awaited<ReturnType<typeof locateCurrentParent>>["located"];
      try {
        ({ id: parentId, located } = await locateCurrentParent(trimmedParentId, requestedAt, {
          bootIfFound: spawnKind !== "peer",
        }));
      } catch (error: unknown) {
        deps.logger?.warn("cloud_launch_parents.locate_parent_failed", {
          launchId: key,
          parentChatSessionId: currentParentId(trimmedParentId, requestedAt),
          error: errorMessage(error),
        });
        if (spawnKind !== "peer") {
          markOrphaned();
          throw error;
        }
        return null;
      }
      if (spawnKind !== "peer" && isParentDeleted(parentId)) {
        return markOrphaned();
      }
      if (located === undefined) {
        if (spawnKind !== "peer") {
          deps.logger?.warn("cloud_launch_parents.locate_parent_indeterminate", {
            launchId: key,
            parentChatSessionId: parentId,
          });
          throw new Error("Parent chat scope is temporarily unavailable.");
        }
        return null;
      }
      const service = located?.runtime.agentChatService;
      if (spawnKind !== "peer" && (!located || !service)) {
        return markOrphaned();
      }
      if (!machine || !parentSessionId || !located || !service) return null;
      // The same launch sent twice at once keeps the token the first one gave out.
      const known = chats.remoteChild(key) ?? chats.remoteChild(launchId);
      const pending = pendingLinks.get(key)?.record ?? null;
      const wakeToken = known && (known.parentChatSessionId === trimmedParentId || known.formerParents?.includes(trimmedParentId))
        ? known.wakeToken
        : pending?.parentChatSessionId === trimmedParentId
          ? pending.wakeToken
          : randomBytes(24).toString("base64url");
      // A computer that can't ask this one whether the parent is a Lead learns how it wants its reports.
      const childReportMode = located.runtime.sessionService.get(parentId)?.lead?.childReportMode;
      const createdAt = Date.now();
      pruneTracking(createdAt, MAX_PENDING_LINKS - 1);
      orphanedPendingLaunches.delete(key);
      const entry: PendingLinkEntry = {
        createdAt,
        record: {
          parentChatSessionId: trimmedParentId,
          parentScope: located.scope,
          childSessionId: key,
          machineKey: null,
          machineName: BRAND.CLOUD_NAME,
          cloud: true,
          ...(spawnKind === "peer" ? { peer: true } : {}),
          wakeToken,
          requestedAt,
        },
      };
      pendingLinks.set(key, entry);
      return {
        grant: {
          parentSessionId,
          machineKey: machine.machineKey,
          machineName: machine.name,
          permissionLevel: isPermissionLevel(permissionLevel) ? permissionLevel : null,
          wakeToken,
          spawnKind,
          ...(childReportMode ? { childReportMode } : {}),
        },
        started(launch) {
          const state = commitPendingLink(key);
          const shownIn = currentParentId(trimmedParentId, requestedAt);
          if (state === "orphaned" || (spawnKind !== "peer" && isParentDeleted(shownIn))) return;
          const show = (parentService: typeof service | null | undefined, parentSessionId: string): void => {
            parentService?.notifyRemoteChildSpawned({
              parentSessionId,
              childSessionId: key,
              laneId: launch.laneId,
              label: launch.title || launch.laneName,
              spawnKind,
              provider: create?.provider ?? args.provider ?? "codex",
              model: create ? create.modelId ?? create.model ?? null
                : typeof cli?.model === "string" ? cli.model : args.modelId ?? null,
              reasoningEffort: create ? create.reasoningEffort ?? null
                : typeof cli?.reasoningEffort === "string" ? cli.reasoningEffort : null,
              machineName: BRAND.CLOUD_NAME,
            });
          };
          const showFailed = (error: unknown): void => {
            // The launch goes on, and its report still arrives.
            deps.logger?.warn("cloud_launch_parents.show_child_failed", {
              launchId: key,
              parentChatSessionId: shownIn,
              error: errorMessage(error),
            });
          };
          if (shownIn !== parentId) {
            void locateCurrentParent(trimmedParentId, requestedAt, { bootIfFound: spawnKind !== "peer" })
              .then((found) => show(found.located?.runtime.agentChatService, found.id))
              .catch(showFailed);
            return;
          }
          try {
            show(service, parentId);
          } catch (error) {
            showFailed(error);
          }
        },
        discard() {
          if (pendingLinks.get(key) === entry) pendingLinks.delete(key);
          orphanedPendingLaunches.delete(key);
        },
        isOrphaned() {
          return orphanedPendingLaunches.has(key)
            || (spawnKind !== "peer" && isParentDeleted(currentParentId(trimmedParentId, requestedAt)));
        },
      };
    },

    discardPendingForParents(parentSessionIds) {
      const now = Date.now();
      pruneTracking(now);
      const parents = new Set(parentSessionIds.map((id) => id.trim()).filter(Boolean));
      if (!parents.size) return [];
      for (const id of parents) {
        deletedParents.delete(id);
        deletedParents.set(id, now);
      }
      const discarded: string[] = [];
      for (const [key, entry] of [...pendingLinks]) {
        if (entry.record.peer || !parents.has(currentParentId(entry.record.parentChatSessionId, entry.record.requestedAt))) continue;
        pendingLinks.delete(key);
        orphanedPendingLaunches.set(key, {
          createdAt: now,
          parentChatSessionId: entry.record.parentChatSessionId,
        });
        discarded.push(key);
      }
      pruneTracking(now);
      return discarded;
    },

    launchChanged(launch, stoppedByParent) {
      const key = normalizeLaunchKey(launch.launchId);
      if (commitPendingLink(key) === "orphaned") return;
      const child = chats.remoteChild(key) ?? chats.remoteChild(launch.launchId);
      if (!child?.cloud) return;
      const childId = child.childSessionId;
      // A Cloud child can need a login before its PTY or even its project
      // exists. The parent machine already has the launch and the link.
      const parentSessionId = child.parentChatSessionId;
      const childItemId = "cli-cloud-sign-in";
      const login = launch.cloud?.signIn;
      // Claude and Codex sign in on a private terminal. Only mirror routing information.
      const privateLogin = login?.provider === "claude" || login?.provider === "codex" || login?.kind === "terminal";
      const terminalProvider = login?.provider === "codex" ? "codex" : "claude";
      const terminal = privateLogin ? launch.cloud?.instanceId : null;
      const waiting = (launch.kind === "cli" || terminal) && launch.phase === "running" && !launch.agentStarted && login;
      const cloudLaunchSignIn = waiting && !privateLogin ? {
        launchId: launch.launchId,
        instanceId: launch.cloud?.instanceId ?? null,
        machineKey: launch.cloud?.machineKey ?? null,
        laneName: launch.laneName ?? null,
        signIn: waiting,
      } : null;
      const signature = JSON.stringify(cloudLaunchSignIn ?? [terminal, launch.cloud?.machineKey, login?.provider, login?.kind, login?.providerInstanceId, login?.expiresAt]);
      const previous = waitingForLogin.get(childId);
      const changed = previous?.parentSessionId !== parentSessionId || previous.signature !== signature;
      if (previous && (!waiting || changed)) {
        waitingForLogin.delete(childId);
        chats.router?.mirrorChildPendingInput?.({ kind: "resolved", parentSessionId: previous.parentSessionId, childSessionId: childId, childItemId, resolution: "cancelled" });
      }
      if (waiting && changed) {
        waitingForLogin.set(childId, { parentSessionId, signature });
        const title = terminal
          ? `Sign in to ${terminalProvider === "codex" ? "Codex" : "Claude"}`
          : "Sign in needed on DAEX Cloud";
        const request = terminal
          ? claudeCloudSignInRequest(terminal, { provider: terminalProvider, accountId: login?.providerInstanceId, itemId: childItemId, launchId: launch.launchId, machineKey: launch.cloud?.machineKey })
          : cliChildWaitRequest(childId, childItemId, title);
        chats.router?.mirrorChildPendingInput?.({
          kind: "open", parentSessionId, childSessionId: childId, childItemId, childProjectRoot: "",
          ...(child.peer ? { fromPeer: true } : {}),
          eventKind: "tool_call", requestKind: "structured_question", description: title,
          request: buildMirroredChildPendingRequest(childId, launch.title || launch.laneName, cloudLaunchSignIn
            ? { ...request, providerMetadata: { ...request.providerMetadata, cloudLaunchSignIn } }
            : request),
        });
      }
      // Only the launch as it is now is told.
      unsavedEnds.delete(childId);
      const machineKey = launch.cloud?.machineKey;
      const started = launch.agentStarted || launch.phase === "completed" || launch.phase === "cancelled";
      if (machineKey) chats.bindRemoteChild(childId, { machineKey, machineName: launch.laneName, started });
      else if (started) chats.markRemoteChildStarted?.(childId);
      // A retried failed/stopped launch returns to `phase === "running"` before its
      // agent starts: restore durable `working: true` so the parent counts it again.
      if (launch.phase === "running" && !launch.agentStarted) {
        chats.noteRemoteChildWorking(childId, true);
        return;
      }
      const failed = launch.phase === "failed";
      const childTurnId = `launch:${launch.startedAt}`;
      const reportKey = `${childId}\0${childTurnId}`;
      if (reported.has(reportKey)) return;
      const noteTold = (saved: boolean): void => {
        if (saved) reported.add(reportKey);
        else if (chats.remoteChild(childId)?.working) unsavedEnds.set(childId, { launch, stoppedByParent });
      };
      const title = launch.title || launch.laneName;
      const { computerGone, retryRefused, computerDeletedBy } = launch.cloud ?? {};
      // Its computer is gone and its agent may have worked, or a person deleted the lane: not a start that failed.
      // The same for a launch that the server no longer has.
      if (computerGone ? retryRefused || !failed : retryRefused && launch.error === CLOUD_LAUNCH_UNKNOWN_SENTENCE) {
        noteTold(reportGone(childId, title, childTurnId, computerDeletedBy ?? null, stoppedByParent));
        return;
      }
      // Once its agent ran, the chat there reports for itself.
      if (launch.agentStarted || launch.phase === "completed" || (!failed && launch.phase !== "cancelled")) return;
      // An app that starts again publishes an old failure again: its parent heard it.
      if (!child.working) return;
      const spawnKind = child.peer ? "peer" as const : "subagent" as const;
      const status = failed ? "failed" as const : "stopped" as const;
      const why = launch.error?.trim() || (failed ? "The launch failed." : "The launch was cancelled.");
      // Its agent began on a computer that is still there: it may have the prompt, so the parent looks first.
      const began = failed && retryRefused === true;
      const summary = `It ${began ? "stopped" : "never started"} on ${BRAND.CLOUD_NAME}: ${why}`;
      noteTold(chats.reportForRemoteChild({
        childSessionId: childId,
        childTitle: title,
        childProvider: "unknown",
        spawnKind,
        resultStatus: status,
        summary,
        wakeText: `The chat "${title}" you started ${began ? "stopped" : "did not start"} on ${BRAND.CLOUD_NAME}. ${why}${began ? " Check the chat before you send its prompt again." : ""}\n(See its steps with: daex chat launch-status ${childId} --machine cloud)`,
        spawnCompletion: { childSessionId: childId, childTitle: title, spawnKind, status, childTurnId, summary },
        // The parent cancelled it itself: its card closes, and nothing wakes the parent.
        ...(stoppedByParent ? { routeQuietly: true } : {}),
      }));
    },
  };
  return handle;
}
