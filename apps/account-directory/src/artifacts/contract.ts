import type { AccountProjectView } from "../accountProjects/contract";

export const HOSTED_PATH = "/account/projects/hosted";
export const HOSTED_ACTIONS = ["git-token", "hosted-status", "publish-direct", "publish/start", "publish/freeze", "publish/switch",
  "publish/acknowledge-private-saves", "publish/abort", "publish/confirm-computer", "delete-hosted", "restore-hosted", "tree", "file", "commits", "refs"] as const;
export type HostedAction = typeof HOSTED_ACTIONS[number];
export type GitScope = "read" | "write";
export type GitTokenRequest = { machineKey: string; scope: GitScope };
export type GitTokenResponse = { token: string; scope: GitScope; expiresAt: number; useForSec: number; remoteUrl: string };
export function validHostedRequestId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_:-]{1,128}$/.test(value);
}
export type HostedCreateRequest = { requestId?: string; name: string; defaultBranch?: string; initialSeed?: boolean };
export type HostedCreateResponse = { project: AccountProjectView; remoteUrl: string; cursor: number };
export type HostedState = "active" | "frozen_for_publish" | "pending_delete" | "published_locked" | "deleted";
export type PublishTarget = { targetOwner: string; targetName: string; targetPrivate?: boolean };
export type PublishMove = PublishTarget & {
  moveId: string; state: "checking" | "frozen" | "switched" | "aborted";
  sourceManifest?: Record<string, string> | null; privateSaveRefs?: string[]; retainedPrivateSaves?: string[];
};
export type PublishSwitch = { moveId: string; targetRepoId: number; verifiedRefs?: Record<string, string>; fastForwardedFrom?: Record<string, string> };
export type HostedStatus = {
  state: HostedState; sizeBytes: number; repoCapBytes: number; accountUsedBytes: number;
  accountCapBytes: number; percentUsed: number; deleteAfterAt: number | null; publishMove?: PublishMove;
};
export type ReaderQuery = { ref?: string; path?: string; limit?: number; offset?: number; cursor?: string };
export const GRACE_MS = 30 * 86_400_000;
export const GIT_ORIGIN = /^git(?:-dev)?\.ade-app\.dev\/p\/([a-z0-9]{24})$/;
