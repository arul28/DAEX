import type { AccountProjectView } from "../accountProjects/contract";

export const HOSTED_PATH = "/account/projects/hosted";
export const HOSTED_ACTIONS = ["git-token", "hosted-status", "publish-direct", "publish/start", "publish/freeze", "publish/switch",
  "publish/acknowledge-private-saves", "publish/abort", "publish/confirm-computer", "delete-hosted", "restore-hosted", "tree", "file", "commits", "refs"] as const;
export type HostedAction = typeof HOSTED_ACTIONS[number];
export type GitScope = "read" | "write";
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
export type HostedStatus = {
  state: HostedState; sizeBytes: number; repoCapBytes: number; accountUsedBytes: number;
  accountCapBytes: number; percentUsed: number; deleteAfterAt: number | null; publishMove?: PublishMove;
};
export const CREATION_GRACE_MS = 10 * 60_000;
export const GRACE_MS = 30 * 86_400_000;
export const GIT_ORIGIN = /^git(?:-dev)?\.ade-app\.dev\/p\/([a-z0-9]{24})$/;
/**
 * The first commit of a project that has none: no files, and the same bytes
 * wherever it is made. So it is the same commit on this server and on every
 * computer, and it never matters who makes it first.
 */
export const FIRST_COMMIT = {
  oid: "ba6291a54135aac78b1db52d1df014c8bfa2a433",
  text: "tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\nauthor DAEX <noreply@ade-app.dev> 1767225600 +0000\n"
    + "committer DAEX <noreply@ade-app.dev> 1767225600 +0000\n\nInitial commit\n",
} as const;
