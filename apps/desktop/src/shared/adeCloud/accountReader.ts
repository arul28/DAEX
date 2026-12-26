import { captureError } from "../sentry/capture";
import { isExpectedOutcome } from "../sentry/expectedFailure";
import { isTransientNetworkError } from "../fetchTransportFailure";
import { parseCodeHostRemote } from "../codeHost";
import type { AccountProjectListResult } from "../accountProject";
/**
 * The account reader for ADE Cloud: the answers a project tab bound to ADE
 * Cloud, or a lane pin of a cloud computer that is asleep or deleted, reads
 * with no computer awake.
 *
 * - The ADE account server answers what the cloud computers saved at rest
 *   (`GET /cloud/projects/overview`, the Git summaries).
 * - GitHub answers the files and the commits of a lane's branch, with the
 *   account's GitHub App sign-in (`shared/github/directClient.ts`).
 *
 * Reads only. A read never wakes a computer. An action this reader does not
 * answer is not handled, and the caller refuses it or sends it to the lane's
 * own computer. Isomorphic: the desktop main process and the web client run
 * the same code with their own clients.
 *
 * The request uses the desktop runtime vocabulary (`domain` + `action`, with
 * `args` or `arg`), as `preload.ts` sends it.
 */

import type { CloudApiClient } from "../cloudApiClient";
import { markExpected } from "../expectedError";
import { createAdeCloudIntegrationReads } from "./integrationReads";
import type { AdeCloudAccountCallFn } from "./accountCalls";
import type { CloudGitSummary, CloudLaneOverview, CloudProjectOverview } from "../../../../account-directory/src/cloud/contract";
import type {
  DiffChanges,
  FileChange,
  FileContent,
  FilesGitStatusEvent,
  FilesListTreeChildrenResult,
  FilesReadFileRangeResult,
  FilesWorkspace,
  FileTreeChangeStatus,
  FileTreeNode,
  GitCommitSummary,
  GitUpstreamSyncStatus,
  GithubDirectData,
  GithubDirectError,
  GithubDirectOp,
  GithubDirectRepoRef,
  GithubDirectRequest,
  GithubDirectRequestOptions,
  GithubDirectResult,
} from "../types";
import { BRAND } from "../brand";

/** The `window.ade.githubDirect.request` contract. */
export type AdeCloudGithubRequest = <O extends GithubDirectOp>(
  request: Extract<GithubDirectRequest, { op: O }>,
  options?: GithubDirectRequestOptions,
) => Promise<GithubDirectResult<GithubDirectData[O]>>;

type HostedRead = { origin: string; action: "refs" | "tree" | "file" | "commits"; ref?: string; path?: string; limit?: number; offset?: number };
type HostedData = {
  entries?: { name: string; type: string; hash: string }[];
  refs?: { name: string; hash: string }[];
  commits?: { hash: string; parents: string[]; message?: string; author?: { name?: string; date?: string } }[];
  file?: { size: number; content: string; tooLarge: boolean };
};

// Resolve the account row before requesting bytes. The caller supplies neither
// a URL nor a bearer token to the renderer.
export async function readHostedProject(input: HostedRead, list: AccountProjectListResult, base: string | null, token: string) {
  const ref = parseCodeHostRemote(input.origin);
  const project = list.projects.find((row) => row.storageKind === "daex" && row.repoKey === ref?.repoKey);
  if (!base || !token || !project || !/^ap_[a-f0-9]{32}$/.test(project.id) ||
      !["refs", "tree", "file", "commits"].includes(input.action)) throw new Error("Refresh your projects and try again.");
  const params = new URLSearchParams();
  for (const field of ["path", "ref", "limit", "offset"] as const) {
    if (input[field] != null) params.set(field, String(input[field]));
  }
  const response = await fetch(base + "/account/projects/" + project.id + "/" + input.action + "?" + params, {
    headers: { Authorization: "Bearer " + token }, signal: AbortSignal.timeout(15000), redirect: "error", cache: "no-store",
  });
  if (!response.ok) throw readFailure("Could not read this revision. Check project access and try again.");
  if (input.action !== "file") return await response.json() as HostedData;
  const bytes = new Uint8Array(await response.arrayBuffer());
  const tooLarge = bytes.length > TEXT_PREVIEW_MAX_BYTES;
  return { file: { size: bytes.length, tooLarge, content: tooLarge ? "" : base64OfBytes(bytes) } };
}

export type AdeCloudAccountReaderDeps = {
  hosted?: (input: HostedRead) => Promise<HostedData>;
  /** The account server's client; null while signed out. */
  cloud: () => Pick<CloudApiClient, "projectOverview" | "gitSummary"> | null;
  github: () => AdeCloudGithubRequest | null;
  /** Account calls (Linear and Jira reads). Optional: an older bridge has none. */
  accountCall?: () => AdeCloudAccountCallFn | null;
  /** This app can take the callback of Linear's browser sign-in (the desktop app; never the web). */
  takesLinearSignIn?: boolean;
  now?: () => number;
};

/** What a read is about. */
export type AdeCloudReadScope = {
  /** The project's repository address (`gitOriginUrl`). */
  origin: string | null;
  /** A lane pin of one cloud computer: its machine key. Null for the ADE Cloud tab itself. */
  machineKey: string | null;
};

export type AdeCloudReadRequest = { domain: string; action: string; args?: unknown; arg?: unknown };

export type AdeCloudReadAnswer = { handled: true; result: unknown } | { handled: false };

/** What a tab bound to ADE Cloud says for an action that needs a computer. */
export const ADE_CLOUD_NEEDS_LANE_SENTENCE =
  `${BRAND.CLOUD_NAME} runs this on a lane's own computer. Open a lane, or start one on ${BRAND.CLOUD_NAME}.`;

/** Workspace ids of cloud lanes in the Files tab: never the id of a real worktree. */
const WORKSPACE_PREFIX = "ade-cloud-lane:";
/** The workspace id's tail for the repository's default branch; never a lane id (lane ids hold no `~`). */
const DEFAULT_BRANCH_WORKSPACE = "~default";
const OVERVIEW_TTL_MS = 15_000;
const SUMMARY_TTL_MS = 15_000;
const FILE_CONTENT_TTL_MS = 30_000;
const TREE_PAGE_DEFAULT = 500;
/** Larger files open as "too large" instead of as text (GitHub gives 1 MB at most here). */
const TEXT_PREVIEW_MAX_BYTES = 1024 * 1024;

export function adeCloudWorkspaceId(laneId: string): string {
  return `${WORKSPACE_PREFIX}${laneId}`;
}

export function laneIdOfAdeCloudWorkspace(workspaceId: unknown): string | null {
  return typeof workspaceId === "string" && workspaceId.startsWith(WORKSPACE_PREFIX)
    ? workspaceId.slice(WORKSPACE_PREFIX.length) || null
    : null;
}

/** `owner` and `name` of a GitHub repository address; null for another host. */
export function githubRepoOfOrigin(origin: string | null | undefined): { owner: string; name: string } | null {
  const value = origin?.trim() ?? "";
  if (!value) return null;
  const match = /^(?:https?:\/\/|ssh:\/\/git@|git@)?(?:www\.)?github\.com[/:]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(value)
    ?? /^github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i.exec(value);
  return match ? { owner: match[1]!, name: match[2]! } : null;
}

/** The sentence a person reads for a GitHub read that failed. */
export function githubReadSentence(error: GithubDirectError): string {
  switch (error.kind) {
    case "not_connected":
      return `Connect GitHub to your ${BRAND.NAME} account to see this repository's files with no computer on.`;
    case "sign_in_expired":
      return `Your GitHub sign-in for ${BRAND.NAME} expired. Sign in to GitHub again in Settings.`;
    case "app_not_installed":
      return `${BRAND.NAME}'s GitHub App isn't installed for this repository's owner, so ${BRAND.NAME} can't read it with no computer on.`;
    case "repo_not_reachable":
      return error.sso
        ? `This organization needs a single sign-on session on GitHub before ${BRAND.NAME} can read it.`
        : `${BRAND.NAME} can't reach this repository on GitHub with your sign-in.`;
    case "rights_not_accepted":
      return `The repository's owner hasn't accepted ${BRAND.NAME}'s GitHub App rights yet.`;
    case "rate_limited":
      return `GitHub asked ${BRAND.NAME} to wait. Try again in a few minutes.`;
    case "not_found":
      return "GitHub has no such branch or file. Push the lane's branch to see it here.";
    default:
      return error.message || "GitHub didn't answer. Try again.";
  }
}

/** A file search of a lane at rest: it needs the lane's checkout. */
const ADE_CLOUD_SEARCH_NEEDS_COMPUTER_SENTENCE = "Searching this lane's files needs its computer. Send a message or run something in the lane to wake it.";
/** History past GitHub's first page of a lane at rest. */
const ADE_CLOUD_OLDER_COMMITS_SENTENCE = "Older commits of this lane show when its computer is on. Send a message or run something in the lane to wake it.";

function readFailure(message: string): Error {
  return markExpected(new Error(message), "network");
}

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function argsOf(request: AdeCloudReadRequest): Record<string, unknown> {
  return recordOf(request.args ?? request.arg);
}

function stringField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function laneIdOf(request: AdeCloudReadRequest): string | null {
  if (typeof request.arg === "string" && request.arg.trim()) return request.arg.trim();
  return stringField(argsOf(request), "laneId");
}

function changeStatusOf(status: string): FileTreeChangeStatus {
  const code = status.trim().toUpperCase();
  if (code.startsWith("A") || code === "??" || code === "U") return code === "??" ? "untracked" : "added";
  if (code.startsWith("D")) return "deleted";
  if (code.startsWith("R")) return "renamed";
  return "modified";
}

function fileChangeKind(status: string): FileChange["kind"] {
  const changed = changeStatusOf(status);
  return changed === "untracked" ? "untracked" : changed === "added" ? "added" : changed === "deleted" ? "deleted" : changed === "renamed" ? "renamed" : "modified";
}

function languageOf(path: string): string {
  const extension = path.split(".").pop()?.toLowerCase() ?? "";
  const known: Record<string, string> = {
    ts: "typescript", tsx: "typescriptreact", js: "javascript", jsx: "javascriptreact", mjs: "javascript", cjs: "javascript",
    json: "json", md: "markdown", mdx: "markdown", css: "css", scss: "scss", html: "html", yml: "yaml", yaml: "yaml",
    py: "python", rb: "ruby", go: "go", rs: "rust", swift: "swift", kt: "kotlin", java: "java", sh: "shell", sql: "sql",
    toml: "toml", xml: "xml", c: "c", h: "c", cpp: "cpp", cs: "csharp", php: "php",
  };
  return known[extension] ?? "plaintext";
}

/** Decode base64 to raw bytes, ignoring any whitespace GitHub inserts. */
function bytesOfBase64(base64: string): Uint8Array {
  const binary = atob(base64.replace(/\s+/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** Encode raw bytes to base64 in chunks so large slices never overflow the call stack. */
function base64OfBytes(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + CHUNK));
  }
  return btoa(binary);
}

/** Base64 to text; null when the bytes are not UTF-8 text. */
function textOfBase64(base64: string): string | null {
  try {
    const bytes = bytesOfBase64(base64);
    if (bytes.includes(0)) return null;
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

type Cached<T> = { at: number; value: Promise<T> };

export function createAdeCloudAccountReader(deps: AdeCloudAccountReaderDeps) {
  const now = deps.now ?? (() => Date.now());
  const overviews = new Map<string, Cached<CloudProjectOverview | null>>();
  const summaries = new Map<string, Cached<CloudGitSummary | null>>();
  const fileContents = new Map<string, Cached<GithubDirectData["getFileContent"]>>();
  /** Deduplicate Sentry captures across FilesWorkbench's bounded retry loop per origin. */
  const reportedHostedLaneOrigins = new Set<string>();
  // Linear and Jira reads of the account (`integrationReads.ts`); writes stay unhandled.
  const integrations = createAdeCloudIntegrationReads(() => deps.accountCall?.() ?? null, deps.takesLinearSignIn === true);

  /** One read in flight per key, kept a short while: every surface of a tab asks at once. */
  const cachedRead = <T>(cache: Map<string, Cached<T>>, key: string, ttlMs: number, run: () => Promise<T>): Promise<T> => {
    const hit = cache.get(key);
    if (hit && now() - hit.at < ttlMs) return hit.value;
    const value = run();
    cache.set(key, { at: now(), value });
    // A failed read is not kept: the next surface asks again.
    value.catch(() => {
      if (cache.get(key)?.value === value) cache.delete(key);
    });
    while (cache.size > 50) cache.delete(cache.keys().next().value as string);
    return value;
  };

  const overview = (origin: string): Promise<CloudProjectOverview | null> => {
    const cloud = deps.cloud();
    if (!cloud) return Promise.reject(readFailure(`Sign in to ${BRAND.NAME} to see this project's ${BRAND.CLOUD_NAME} lanes.`));
    return cachedRead(overviews, origin, OVERVIEW_TTL_MS, () => cloud.projectOverview(origin));
  };

  const lanesOf = async (scope: AdeCloudReadScope): Promise<CloudLaneOverview[]> => {
    // No repository address: the account can't say which lanes are this project's.
    if (!scope.origin) throw readFailure(`${BRAND.NAME} doesn't know this project's repository address, so it can't read its ${BRAND.CLOUD_NAME} lanes. Open the project on a computer once.`);
    const answer = await overview(scope.origin);
    const lanes = answer?.lanes ?? [];
    return scope.machineKey ? lanes.filter((lane) => lane.machineKey === scope.machineKey) : lanes;
  };

  const laneFor = async (scope: AdeCloudReadScope, laneId: string): Promise<CloudLaneOverview> => {
    const lane = (await lanesOf(scope)).find((entry) => entry.laneId === laneId);
    if (!lane) throw readFailure(`${BRAND.CLOUD_NAME} has no saved copy of this lane.`);
    return lane;
  };

  const summaryOf = (lane: CloudLaneOverview): Promise<CloudGitSummary | null> => {
    const cloud = deps.cloud();
    if (!cloud || !lane.machineKey) return Promise.resolve(null);
    const machineKey = lane.machineKey;
    return cachedRead(summaries, `${machineKey}\0${lane.laneId}`, SUMMARY_TTL_MS, () => cloud.gitSummary(machineKey, lane.laneId));
  };

  const hosted = (scope: AdeCloudReadScope) => {
    const origin = scope.origin;
    if (!origin || parseCodeHostRemote(origin)?.kind !== "daex") return null;
    return (input: Omit<HostedRead, "origin">) => {
      if (!deps.hosted) throw readFailure("Update the app to read this project.");
      return deps.hosted({ ...input, origin });
    };
  };
  const repository = (scope: AdeCloudReadScope) => hosted(scope)
    ? { owner: "daex", name: scope.origin! } : githubRepoOfOrigin(scope.origin);

  const github = async <O extends GithubDirectOp>(request: Extract<GithubDirectRequest, { op: O }>): Promise<GithubDirectData[O]> => {
    const send = deps.github();
    if (!send) throw readFailure(`This version of ${BRAND.NAME} can't read GitHub directly.`);
    const answer = await send<O>(request);
    if (!answer.ok) throw readFailure(githubReadSentence(answer.error));
    return answer.data;
  };

  /** The repository and the branch a lane's files are read at; a lane with no pushed branch has none. */
  const repoAt = async (scope: AdeCloudReadScope, laneId: string) => {
    const repo = repository(scope);
    if (!repo) throw readFailure(`${BRAND.NAME} needs the original computer to read this folder.`);
    const lane = await laneFor(scope, laneId);
    const summary = await summaryOf(lane).catch(() => null);
    const branch = lane.branch ?? summary?.branch ?? null;
    if (!branch) throw readFailure("This lane has no pushed branch yet. Its files show when its computer is on.");
    // A branch the computer never pushed is not on GitHub: say so, and read nothing.
    if (summary && !summary.upstream) {
      throw readFailure(`The branch ${branch} has not been pushed yet. Its files show when the lane's computer is on.`);
    }
    return { repo, lane, summary, branch };
  };

  /** A lane's repository and branch, or the default branch's (no ref: GitHub reads its default). */
  const refAt = async (scope: AdeCloudReadScope, laneId: string): Promise<{ repo: GithubDirectRepoRef; summary: CloudGitSummary | null; branch: string | undefined }> => {
    if (laneId !== DEFAULT_BRANCH_WORKSPACE) return await repoAt(scope, laneId);
    const repo = repository(scope);
    if (!repo) throw readFailure(`${BRAND.NAME} needs the original computer to read this folder.`);
    return { repo, summary: null, branch: undefined };
  };

  const workspaces = async (scope: AdeCloudReadScope): Promise<FilesWorkspace[]> => {
    const rawLanes = await lanesOf(scope).catch((error) => {
      if (!hosted(scope)) throw error;
      const transient = isTransientNetworkError(error);
      const expected = isExpectedOutcome(error);
      if (!expected && !transient) {
        const dedupeKey = scope.origin ?? "__unknown__";
        if (!reportedHostedLaneOrigins.has(dedupeKey)) {
          reportedHostedLaneOrigins.add(dedupeKey);
          if (reportedHostedLaneOrigins.size > 50) {
            reportedHostedLaneOrigins.delete(reportedHostedLaneOrigins.values().next().value as string);
          }
          captureError(new Error("Hosted workspace lane listing failed", { cause: error }), {
            tags: { area: "ade_cloud_account_reader", action: "list_workspaces" },
            fingerprint: ["ade_cloud", "hosted_workspace_lanes_failed"],
            handled: true,
          });
        }
      }
      // Surface the failure to Files instead of returning an empty lane list
      // that makes a failed read indistinguishable from zero lanes (ADE-WEB-1S).
      if (expected) throw error;
      const detail = transient
        ? "Couldn't load this project's lanes. Check your connection and try again."
        : (error instanceof Error && error.message.trim()
            ? error.message.trim()
            : "Couldn't load this project's lanes. Try again.");
      throw markExpected(new Error(detail, { cause: error }), "network");
    });
    if (scope.origin) reportedHostedLaneOrigins.delete(scope.origin);
    const lanes: FilesWorkspace[] = rawLanes
      .filter((lane) => lane.branch)
      .map((lane) => ({
        id: adeCloudWorkspaceId(lane.laneId),
        kind: "worktree" as const,
        laneId: lane.laneId,
        name: lane.laneName?.trim() || lane.branch || lane.laneId,
        branchRef: `refs/heads/${lane.branch}`,
        rootPath: "",
        isReadOnlyByDefault: true,
        mobileReadOnly: true,
      }));
    // The repository's default branch, read-only: a new repository with no lane yet still shows its files.
    if (!repository(scope)) return lanes;
    return [...lanes, {
      id: adeCloudWorkspaceId(DEFAULT_BRANCH_WORKSPACE),
      kind: "primary",
      laneId: null,
      name: "Default branch",
      rootPath: "",
      isReadOnlyByDefault: true,
      mobileReadOnly: true,
    }];
  };

  const changedByPath = (summary: CloudGitSummary | null): Map<string, FileTreeChangeStatus> =>
    new Map((summary?.changed ?? []).map((entry) => [entry.path, changeStatusOf(entry.status)]));

  const treeChildren = async (scope: AdeCloudReadScope, args: Record<string, unknown>): Promise<FilesListTreeChildrenResult> => {
    const laneId = laneIdOfAdeCloudWorkspace(args.workspaceId);
    const parentPath = (stringField(args, "parentPath") ?? "").replace(/^\/+|\/+$/g, "");
    const offset = typeof args.offset === "number" && args.offset > 0 ? Math.trunc(args.offset) : 0;
    const limit = typeof args.limit === "number" ? Math.min(2000, Math.max(1, Math.trunc(args.limit))) : TREE_PAGE_DEFAULT;
    if (!laneId) return { parentPath, children: [], offset, limit, total: 0, nextOffset: null };
    const { repo, summary, branch } = await refAt(scope, laneId);
    const read = hosted(scope);
    const entries = read ? ((await read({ action: "tree", path: parentPath, ref: branch })).entries ?? []).map((entry) => ({
      name: entry.name, path: [parentPath, entry.name].filter(Boolean).join("/"), kind: entry.type === "tree" ? "dir" : "file", size: undefined,
    })) : await github({ op: "listContents", params: { ...repo, path: parentPath, ref: branch } });
    const changed = changedByPath(summary);
    const changedDirs = new Set<string>();
    for (const path of changed.keys()) {
      const parts = path.split("/");
      for (let index = 1; index < parts.length; index += 1) changedDirs.add(parts.slice(0, index).join("/"));
    }
    const nodes: FileTreeNode[] = entries.map((entry) => {
      const directory = entry.kind === "dir";
      const status = changed.get(entry.path) ?? (directory && changedDirs.has(entry.path) ? "modified" : undefined);
      return {
        name: entry.name,
        path: entry.path,
        type: directory ? "directory" : "file",
        ...(directory ? { hasChildren: true } : { size: entry.size }),
        ...(status ? { changeStatus: status } : {}),
      };
    });
    const page = nodes.slice(offset, offset + limit);
    const next = offset + limit < nodes.length ? offset + limit : null;
    return { parentPath, children: page, offset, limit, total: nodes.length, nextOffset: next };
  };

  const readFile = async (scope: AdeCloudReadScope, args: Record<string, unknown>): Promise<FileContent> => {
    const laneId = laneIdOfAdeCloudWorkspace(args.workspaceId);
    const path = stringField(args, "path");
    if (!laneId || !path) throw readFailure(`${BRAND.CLOUD_NAME} can't find this file.`);
    const { repo, branch } = await refAt(scope, laneId);
    const read = hosted(scope);
    const file = read ? (await read({ action: "file", path, ref: branch })).file! : await github({ op: "getFileContent", params: { ...repo, path, ref: branch } });
    const languageId = languageOf(path);
    if (file.tooLarge || file.size > TEXT_PREVIEW_MAX_BYTES) {
      return { content: "", encoding: "utf-8", size: file.size, totalSize: file.size, languageId, isBinary: false, contentOmitted: true, omittedReason: "too_large" };
    }
    const text = textOfBase64(file.content);
    if (text == null) {
      return { content: "", encoding: "base64", size: file.size, totalSize: file.size, languageId, isBinary: true, previewKind: "binary", contentOmitted: true, omittedReason: "unsupported_binary" };
    }
    return { content: text, encoding: "utf-8", size: file.size, totalSize: file.size, languageId, isBinary: false, previewKind: "text" };
  };

  const readFileRange = async (scope: AdeCloudReadScope, args: Record<string, unknown>): Promise<FilesReadFileRangeResult> => {
    const laneId = laneIdOfAdeCloudWorkspace(args.workspaceId);
    const path = stringField(args, "path");
    if (!laneId || !path) throw readFailure(`${BRAND.CLOUD_NAME} can't find this file.`);
    const { repo, branch } = await refAt(scope, laneId);
    const rawOffset = typeof args.offset === "number" && Number.isFinite(args.offset) ? Math.max(0, Math.trunc(args.offset)) : 0;
    const rawLength = typeof args.length === "number" && Number.isFinite(args.length) ? Math.trunc(args.length) : 256 * 1024;
    const contentKey = `${repo.owner}/${repo.name}\0${branch ?? ""}\0${path}`;
    // Refresh on a new transfer starting at offset 0, then serve all subsequent
    // chunks from the same cached snapshot so a branch push mid-download can't
    // splice bytes from two versions of the file.
    if (rawOffset === 0) fileContents.delete(contentKey);
    const read = hosted(scope);
    const file = read ? (await read({ action: "file", path, ref: branch })).file! : await cachedRead(fileContents, contentKey, FILE_CONTENT_TTL_MS, () =>
      github({ op: "getFileContent", params: { ...repo, path, ref: branch } }),
    );
    if (file.tooLarge || (file.size > 0 && !file.content)) {
      throw readFailure("This file is too large to read while the cloud computer is asleep. Open the lane's chat to wake it.");
    }
    const bytes = file.content ? bytesOfBase64(file.content) : new Uint8Array(0);
    const totalSize = bytes.length;
    const length = Math.max(1, Math.min(512 * 1024, rawLength));
    const rangeStart = Math.min(rawOffset, totalSize);
    const rangeEnd = Math.min(rangeStart + length, totalSize);
    const slice = bytes.subarray(rangeStart, rangeEnd);
    const eof = rangeEnd >= totalSize;
    return {
      path,
      encoding: "base64",
      content: base64OfBytes(slice),
      rangeStart,
      rangeEnd,
      totalSize,
      nextOffset: eof ? null : rangeEnd,
      eof,
    };
  };

  const gitDecorations = async (scope: AdeCloudReadScope, args: Record<string, unknown>): Promise<FilesGitStatusEvent> => {
    const workspaceId = stringField(args, "workspaceId") ?? "";
    const laneId = laneIdOfAdeCloudWorkspace(workspaceId);
    if (!laneId || laneId === DEFAULT_BRANCH_WORKSPACE) return { workspaceId, files: [], directories: [] };
    const summary = await summaryOf(await laneFor(scope, laneId)).catch(() => null);
    const files = [...changedByPath(summary)].map(([path, changeStatus]) => ({ path, changeStatus }));
    return { workspaceId, files, directories: [], ...(summary?.truncated ? { truncated: true } : {}) };
  };

  const recentCommits = async (scope: AdeCloudReadScope, args: Record<string, unknown>): Promise<GitCommitSummary[]> => {
    const laneId = stringField(args, "laneId");
    const read = hosted(scope);
    if (read) {
      const branch = laneId && laneId !== DEFAULT_BRANCH_WORKSPACE && scope.machineKey ? (await repoAt(scope, laneId)).branch : undefined;
      const data = await read({ action: "commits", ref: branch, limit: Math.min(100, Number(args.limit) || 50), offset: Number(args.skip) || 0 });
      return (data.commits ?? []).map((c) => ({ sha: c.hash, shortSha: c.hash.slice(0, 7), parents: c.parents,
        authorName: c.author?.name ?? "", authoredAt: c.author?.date ?? "", subject: c.message?.split("\n")[0] ?? "", pushed: true }));
    }
    if (!laneId) return [];
    // Older pages need the lane's computer: GitHub's first page is what a resting lane shows.
    if (typeof args.skip === "number" && args.skip > 0) throw readFailure(ADE_CLOUD_OLDER_COMMITS_SENTENCE);
    const { repo, branch } = await repoAt(scope, laneId);
    const asked = typeof args.limit === "number" && args.limit > 0 ? Math.trunc(args.limit) : null;
    // GitHub sends 50 a page. Enough pages to fill the request (at most 2), so
    // a long history reads as "more" and its next page says why it stops.
    const maxPages = asked ? Math.min(2, Math.ceil(asked / 50)) : 1;
    const commits = await github({ op: "listCommits", params: { ...repo, ref: branch, maxPages } });
    const limit = asked ?? commits.length;
    return commits.slice(0, limit).map((commit) => ({
      sha: commit.sha,
      shortSha: commit.sha.slice(0, 7),
      parents: [],
      authorName: commit.authorName ?? commit.authorLogin ?? "",
      authoredAt: commit.authoredAt ?? "",
      subject: commit.message.split("\n")[0] ?? "",
      // GitHub has it, so it was pushed.
      pushed: true,
    }));
  };

  const syncStatus = async (scope: AdeCloudReadScope, laneId: string): Promise<GitUpstreamSyncStatus> => {
    const summary = await summaryOf(await laneFor(scope, laneId));
    if (!summary) throw readFailure(`${BRAND.CLOUD_NAME} has no saved Git state for this lane yet.`);
    const diverged = summary.ahead > 0 && summary.behind > 0;
    return {
      hasUpstream: Boolean(summary.upstream),
      upstreamState: summary.upstream ? "tracking" : "none",
      upstreamRef: summary.upstream,
      ahead: summary.ahead,
      behind: summary.behind,
      diverged,
      // The lane's computer decides a pull or a push; at rest there is nothing to do.
      recommendedAction: "none",
    };
  };

  const workingChanges = async (scope: AdeCloudReadScope, laneId: string): Promise<DiffChanges> => {
    const summary = await summaryOf(await laneFor(scope, laneId));
    if (!summary) throw readFailure(`${BRAND.CLOUD_NAME} has no saved Git state for this lane yet.`);
    return {
      unstaged: summary.changed.map((entry) => ({
        path: entry.path,
        kind: fileChangeKind(entry.status),
        additions: entry.added,
        deletions: entry.removed,
      })),
      staged: [],
    };
  };

  /**
   * The answer to one read, or `handled: false` when this reader does not
   * answer that action. Throws an expected error with a sentence for a read
   * it answers but cannot complete ("couldn't load", never a false empty).
   */
  const answer = async (scope: AdeCloudReadScope, request: AdeCloudReadRequest): Promise<AdeCloudReadAnswer> => {
    const key = `${request.domain}.${request.action}`;
    const args = argsOf(request);
    switch (key) {
      // The ADE Cloud tab has no lanes or sessions of its own: each cloud
      // lane comes from its own computer's saved copy (`cloudSavedChatsSync`).
      case "lane.list":
      case "session.list":
      case "chat.listSessions":
        return { handled: true, result: [] };
      case "file.listWorkspaces":
        return { handled: true, result: await workspaces(scope) };
      case "file.listTreeChildren":
        return { handled: true, result: await treeChildren(scope, args) };
      case "file.listTree": {
        const page = await treeChildren(scope, { ...args, parentPath: stringField(args, "parentPath") ?? "", limit: 2000 });
        return { handled: true, result: page.children };
      }
      case "file.readFile":
        return { handled: true, result: await readFile(scope, args) };
      case "file.readFileRange":
        return { handled: true, result: await readFileRange(scope, args) };
      case "file.refreshGitDecorations":
        return { handled: true, result: await gitDecorations(scope, args) };
      case "file.quickOpen":
      case "file.searchText":
        // A search needs the lane's checkout: say so, never "no matches".
        throw readFailure(ADE_CLOUD_SEARCH_NEEDS_COMPUTER_SENTENCE);
      case "git.listRefs":
      case "git.listBranches": {
        const read = hosted(scope);
        if (!read) return { handled: false };
        const refs = (await read({ action: "refs" })).refs ?? [];
        return { handled: true, result: key === "git.listRefs" ? refs : refs.filter((r) => r.name.startsWith("refs/heads/")).map((r) => r.name.slice(11)) };
      }
      case "git.listRecentCommits":
        return { handled: true, result: await recentCommits(scope, args) };
      case "git.getSyncStatus": {
        const laneId = laneIdOf(request);
        return laneId ? { handled: true, result: await syncStatus(scope, laneId) } : { handled: false };
      }
      case "diff.getChanges": {
        const laneId = laneIdOf(request);
        return laneId ? { handled: true, result: await workingChanges(scope, laneId) } : { handled: false };
      }
      default:
        return integrations.answer(scope, request);
    }
  };

  /** The project's ADE Cloud view, for a surface that shows it whole ("as of" times, lanes). */
  const readOverview = (origin: string) => overview(origin);

  /** Drops every kept read: a sign-out, an account switch, or a computer that saved again. */
  const clear = (): void => {
    overviews.clear();
    summaries.clear();
    fileContents.clear();
    reportedHostedLaneOrigins.clear();
  };

  return { answer, readOverview, laneSummary: (scope: AdeCloudReadScope, laneId: string) => laneFor(scope, laneId).then(summaryOf), clear };
}

export type AdeCloudAccountReader = ReturnType<typeof createAdeCloudAccountReader>;
