import type { RecentlyInstalledUpdate, UpdateInterruptedChat } from "../../../shared/types";
import { readGlobalState, writeGlobalState, type GlobalState } from "../state/globalState";

/**
 * The `ade-state.json` records a fast-layer apply writes, kept apart from the
 * update state machine: the pending install a relaunch lands (workspace,
 * resumed chats, `automatic`), its rollback, and the installed record of a
 * renderer-only layer applied in place.
 */

export type FastLayerPendingSnapshot = Pick<
  GlobalState,
  "pendingInstallUpdate" | "recentlyInstalledUpdate" | "restoreUpdateWorkspaceOnLaunch"
>;

/** Records the pending install; returns what it replaced so a failed apply can restore it. */
export function writeFastLayerPendingInstall(args: {
  globalStatePath: string;
  fromVersion: string;
  targetVersion: string;
  releaseNotesUrl: string | null;
  requestedAt: string;
  requestedRemotely?: boolean;
  automatic: boolean;
  resumedChats?: UpdateInterruptedChat[];
  /** False for Install on Quit: the plain quit restores nothing. */
  restoreWorkspace: boolean;
}): FastLayerPendingSnapshot {
  const state = readGlobalState(args.globalStatePath);
  writeGlobalState(args.globalStatePath, {
    ...state,
    pendingInstallUpdate: {
      fromVersion: args.fromVersion,
      targetVersion: args.targetVersion,
      releaseNotesUrl: args.releaseNotesUrl,
      requestedAt: args.requestedAt,
      ...(args.requestedRemotely ? { requestedRemotely: true } : {}),
      ...(args.automatic ? { automatic: true } : {}),
      ...((args.resumedChats?.length ?? 0) > 0 ? { resumedChats: args.resumedChats } : {}),
    },
    recentlyInstalledUpdate: undefined,
    ...(args.restoreWorkspace ? { restoreUpdateWorkspaceOnLaunch: true } : {}),
  });
  return {
    pendingInstallUpdate: state.pendingInstallUpdate,
    recentlyInstalledUpdate: state.recentlyInstalledUpdate,
    restoreUpdateWorkspaceOnLaunch: state.restoreUpdateWorkspaceOnLaunch,
  };
}

export function restoreFastLayerPendingInstall(globalStatePath: string, previous: FastLayerPendingSnapshot): void {
  writeGlobalState(globalStatePath, { ...readGlobalState(globalStatePath), ...previous });
}

/**
 * The installed record of a renderer-only layer applied in place. It carries
 * `serviceUpdatedAt` because the Brain did not change, so the next launch must
 * not run the post-update service transaction against the new version.
 */
export function writeRendererLayerInstalledRecord(globalStatePath: string, installed: RecentlyInstalledUpdate): void {
  writeGlobalState(globalStatePath, {
    ...readGlobalState(globalStatePath),
    recentlyInstalledUpdate: { ...installed, serviceUpdatedAt: installed.serviceUpdatedAt ?? installed.installedAt },
  });
}
