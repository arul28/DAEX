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
  chats: Pick<CrossScopeChats, "locateChat" | "recordRemoteChild" | "remoteChild" | "bindRemoteChild" | "reportForRemoteChild">;
  /** This machine on the account; null before it has an identity. */
  thisMachine(): Promise<{ deviceId: string; machineKey: string; name: string } | null>;
  logger?: { warn(event: string, meta?: Record<string, unknown>): void } | null;
}): CloudLaneLaunchParents {
  const { chats } = deps;
  /** Ends already reported, by launch and attempt: a finished launch is published more than once. */
  const reported = new Set<string>();

  return {
    async link({ launchId, parentChatSessionId, permissionLevel, args }) {
      const create = args.chat?.create;
      const machine = await deps.thisMachine();
      const parentSessionId = machine ? foreignCallerSessionId(machine.deviceId, parentChatSessionId) : null;
      const located = await chats.locateChat(parentChatSessionId, { boot: false });
      const service = located?.runtime.agentChatService;
      if (!create || !machine || !parentSessionId || !located || !service) return null;
      const spawnKind = create.spawnKind === "peer" ? "peer" : "subagent";
      // The same launch sent twice at once keeps the token the first one gave out.
      const known = chats.remoteChild(launchId);
      const wakeToken = known?.parentChatSessionId === parentChatSessionId ? known.wakeToken : randomBytes(24).toString("base64url");
      // A computer that can't ask this one whether the parent is a Lead learns how it wants its reports.
      const childReportMode = located.runtime.sessionService.get(parentChatSessionId)?.lead?.childReportMode;
      const planned = create.workGroup ? null : service.planWorkGroupForRemoteChild(parentChatSessionId);
      chats.recordRemoteChild({
        parentChatSessionId,
        parentScope: located.scope,
        childSessionId: launchId,
        machineKey: null,
        machineName: BRAND.CLOUD_NAME,
        cloud: true,
        ...(spawnKind === "peer" ? { peer: true } : {}),
        wakeToken,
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
        workGroup: planned?.group ?? null,
        started(launch) {
          try {
            const sessions = located.runtime.sessionService;
            if (planned?.createdForParent && !sessions.get(parentChatSessionId)?.workGroup && !sessions.isManuallyUngrouped?.(parentChatSessionId)) {
              sessions.setWorkGroup(parentChatSessionId, planned.group);
            }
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
      const child = chats.remoteChild(launch.launchId);
      if (!child?.cloud) return;
      const machineKey = launch.cloud?.machineKey;
      if (machineKey) chats.bindRemoteChild(launch.launchId, { machineKey, machineName: launch.laneName });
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
