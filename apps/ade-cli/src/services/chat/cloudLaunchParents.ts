/**
 * The parent's side of a chat started on DAEX Cloud: what `machines.call` does
 * for a child on a machine that exists, done before the computer does. The
 * child's chat id is the launch id, so its report is accepted from the first
 * one; the computer's key is filled in once the launch has one.
 */
import { randomBytes } from "node:crypto";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { isPermissionLevel } from "../../../../desktop/src/shared/permissionLadder";
import { foreignCallerSessionId } from "../../../../desktop/src/shared/runtimeClientNames";
import type { CloudLaneLaunchParents } from "../../../../desktop/src/main/services/adeCloud/cloudLaunchParentGrant";
import { errorMessage } from "../account/machineBridge";
import type { CrossScopeChats } from "./crossScopeChats";

export function createCloudLaunchParents(deps: {
  chats: Pick<CrossScopeChats, "locateChat" | "recordRemoteChild" | "noteRemoteChildWorking" | "remoteChild" | "bindRemoteChild" | "reportForRemoteChild">;
  /** This machine on the account; null before it has an identity. */
  thisMachine(): Promise<{ deviceId: string; machineKey: string; name: string } | null>;
  logger?: { warn(event: string, meta?: Record<string, unknown>): void } | null;
}): CloudLaneLaunchParents {
  const { chats } = deps;
  /** Ends already reported, by launch and attempt: a finished launch is published more than once. */
  const reported = new Set<string>();
  /**
   * Pending links created before `service.start()` validates gitPreflight/model.
   * Committed to `remote-children.json` only once `launchChanged` (synchronous
   * `publish(record)` inside `service.start()`) or `link.started()` fires, so a
   * rejected `service.start()` never leaves a durable phantom `working: true` entry.
   */
  type PendingLinkRecord = Parameters<CrossScopeChats["recordRemoteChild"]>[0];
  const PENDING_LINK_TTL_MS = 5 * 60_000;
  const MAX_PENDING_LINKS = 64;
  const pendingLinks = new Map<string, { createdAt: number; record: PendingLinkRecord }>();

  const normalizeLaunchKey = (launchId: string): string => launchId.trim().toLowerCase();

  const prunePendingLinks = (): void => {
    const cutoff = Date.now() - PENDING_LINK_TTL_MS;
    for (const [key, entry] of pendingLinks) {
      if (entry.createdAt < cutoff) pendingLinks.delete(key);
    }
    while (pendingLinks.size >= MAX_PENDING_LINKS) {
      const oldest = pendingLinks.keys().next().value;
      if (oldest === undefined) break;
      pendingLinks.delete(oldest);
    }
  };

  const commitPendingLink = (launchId: string): void => {
    const key = normalizeLaunchKey(launchId);
    const pending = pendingLinks.get(key);
    if (!pending) return;
    pendingLinks.delete(key);
    chats.recordRemoteChild(pending.record);
  };

  return {
    async link({ launchId, parentChatSessionId, permissionLevel, args }) {
      const create = args.chat?.create;
      const machine = await deps.thisMachine();
      const parentSessionId = machine ? foreignCallerSessionId(machine.deviceId, parentChatSessionId) : null;
      const located = await chats.locateChat(parentChatSessionId, { boot: false });
      const service = located?.runtime.agentChatService;
      if (!create || !machine || !parentSessionId || !located || !service) return null;
      const spawnKind = create.spawnKind === "peer" ? "peer" : "subagent";
      const key = normalizeLaunchKey(launchId);
      // The same launch sent twice at once keeps the token the first one gave out.
      const known = chats.remoteChild(launchId);
      const pending = pendingLinks.get(key)?.record ?? null;
      const wakeToken = known?.parentChatSessionId === parentChatSessionId
        ? known.wakeToken
        : pending?.parentChatSessionId === parentChatSessionId
          ? pending.wakeToken
          : randomBytes(24).toString("base64url");
      // A computer that can't ask this one whether the parent is a Lead learns how it wants its reports.
      const childReportMode = located.runtime.sessionService.get(parentChatSessionId)?.lead?.childReportMode;
      prunePendingLinks();
      pendingLinks.set(key, {
        createdAt: Date.now(),
        record: {
          parentChatSessionId,
          parentScope: located.scope,
          childSessionId: launchId,
          machineKey: null,
          machineName: BRAND.CLOUD_NAME,
          cloud: true,
          ...(spawnKind === "peer" ? { peer: true } : {}),
          wakeToken,
        },
      });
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
          commitPendingLink(launchId);
          try {
            service.notifyRemoteChildSpawned({
              parentSessionId: parentChatSessionId,
              childSessionId: launchId,
              laneId: launch.laneId,
              label: launch.title || launch.laneName,
              spawnKind,
              provider: create.provider,
              model: create.modelId ?? create.model ?? null,
              reasoningEffort: create.reasoningEffort ?? null,
              machineName: BRAND.CLOUD_NAME,
            });
          } catch (error) {
            // The launch goes on, and its report still arrives.
            deps.logger?.warn("cloud_launch_parents.show_child_failed", { launchId, error: errorMessage(error) });
          }
        },
      };
    },

    launchChanged(launch, stoppedByParent) {
      commitPendingLink(launch.launchId);
      const child = chats.remoteChild(launch.launchId);
      if (!child?.cloud) return;
      const machineKey = launch.cloud?.machineKey;
      if (machineKey) chats.bindRemoteChild(launch.launchId, { machineKey, machineName: launch.laneName });
      // A retried failed/stopped launch returns to `phase === "running"` before its
      // agent starts: restore durable `working: true` so the parent counts it again.
      if (launch.phase === "running" && !launch.agentStarted) {
        chats.noteRemoteChildWorking(launch.launchId, true);
        return;
      }
      const failed = launch.phase === "failed";
      // Once its agent ran, the chat there reports for itself.
      if ((!failed && launch.phase !== "cancelled") || (launch.agentStarted && !launch.cloud?.computerGone)) return;
      const childTurnId = `launch:${launch.startedAt}`;
      const key = `${launch.launchId}\0${childTurnId}`;
      if (reported.has(key)) return;
      const title = launch.title || launch.laneName;
      const spawnKind = child.peer ? "peer" as const : "subagent" as const;
      const status = failed ? "failed" as const : "stopped" as const;
      const why = launch.error?.trim() || (failed ? "The launch failed." : "The launch was cancelled.");
      const summary = `It never started on ${BRAND.CLOUD_NAME}: ${why}`;
      const saved = chats.reportForRemoteChild({
        childSessionId: launch.launchId,
        childTitle: title,
        childProvider: "unknown",
        spawnKind,
        resultStatus: status,
        summary,
        wakeText: `The chat "${title}" you started did not start on ${BRAND.CLOUD_NAME}. ${why}\n(See its steps with: daex chat launch-status ${launch.launchId} --machine cloud)`,
        spawnCompletion: { childSessionId: launch.launchId, childTitle: title, spawnKind, status, childTurnId, summary },
        // The parent cancelled it itself: its card closes, and nothing wakes it.
        ...(stoppedByParent ? { routeQuietly: true } : {}),
      });
      if (saved) reported.add(key);
    },
  };
}
