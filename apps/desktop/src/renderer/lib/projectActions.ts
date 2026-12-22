import type { AccountProjectStorageKind, AccountProjectView } from "../../shared/accountProject";
import { accountProjectStorageKind, projectOriginKind } from "../../shared/accountProject";
import { supportsPullRequests } from "../../shared/codeHost";
import type { OpenProjectBinding } from "../../shared/types";

/**
 * Renderer-side typed client wrappers for Track 2B's preload / web-adapter
 * seam methods (see stage2-seams.md) and pure capability helpers shared across
 * Track 2A UI surfaces.
 *
 * Keeps optional runtime feature checks in one place so components never scatter
 * unsafe casts, and degrades cleanly when talking to an older brain.
 */

export type LaneFinishClientResult =
  | {
      status: "merged";
      laneId: string;
      targetBranch: string;
      mergeCommitSha: string;
      parentMainSha: string;
      laneSha: string;
      primaryUpdated: boolean;
      primaryNeedsUpdate: boolean;
    }
  | {
      status: "already_merged";
      laneId: string;
      targetBranch: string;
      mergeCommitSha: string;
    }
  | {
      status: "conflict";
      laneId: string;
      targetBranch: string;
      conflictingFiles: string[];
    }
  | {
      status: "uncommitted_changes";
      laneId: string;
      files: string[];
    };

export type LaneUndoFinishClientResult =
  | {
      status: "undone";
      laneId: string;
      targetBranch: string;
      mergeCommitSha: string;
      undoCommitSha: string;
      primaryUpdated: boolean;
      primaryNeedsUpdate: boolean;
    }
  | {
      status: "conflict";
      laneId: string;
      targetBranch: string;
      mergeCommitSha: string;
      conflictingFiles: string[];
    };

export type CreateHostedProjectResult = {
  project: AccountProjectView;
  remoteUrl: string;
  cursor?: number;
};

export type NameFromPromptResult = {
  name: string;
  source?: "model" | "fallback";
  modelId?: string | null;
};

type AdeSeamNamespace = {
  lanes?: {
    finish?: (
      args: { laneId: string; commitMessage?: string; autoCommit?: boolean },
      pin?: OpenProjectBinding | null,
    ) => Promise<LaneFinishClientResult>;
    undoFinish?: (
      args: { laneId: string; mergeCommitSha?: string },
      pin?: OpenProjectBinding | null,
    ) => Promise<LaneUndoFinishClientResult>;
  };
  projects?: {
    createHosted?: (args: {
      name: string;
      defaultBranch?: string;
      initialSeed?: boolean;
      requestId?: string;
    }) => Promise<CreateHostedProjectResult>;
    nameFromPrompt?: (
      args: { prompt: string; modelId?: string | null },
      pin?: OpenProjectBinding | null,
    ) => Promise<NameFromPromptResult>;
    getDefaultFolder?: (targetId?: string | null) => Promise<{ path: string; isDefault?: boolean } | string | null>;
    setDefaultFolder?: (dir: string | null, targetId?: string | null) => Promise<{ path: string } | void>;
  };
};

function adeSeam(): AdeSeamNamespace | undefined {
  return (window as unknown as { ade?: AdeSeamNamespace }).ade;
}

const STOP_WORDS = new Set([
  "a", "an", "and", "app", "application", "build", "can", "code", "create", "for",
  "from", "help", "i", "in", "into", "is", "it", "let", "lets", "make", "me", "my",
  "new", "of", "on", "or", "please", "project", "simple", "small", "some", "start",
  "that", "the", "this", "to", "want", "we", "with", "would", "you",
]);

/** Deterministic sanitized slug fallback when naming helper is unavailable or times out. */
export function fallbackProjectNameFromPrompt(prompt: string): string {
  const cleaned = (prompt || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/[^A-Za-z0-9\s-]/g, " ");
  const words = cleaned
    .toLowerCase()
    .split(/\s+/)
    .map((word) => word.replace(/^-+|-+$/g, ""))
    .filter((word) => word.length >= 2 && /[a-z]/.test(word));
  const meaningful = words.filter((word) => !STOP_WORDS.has(word));
  const chosen = (meaningful.length >= 2 ? meaningful : words).slice(0, 4);
  const slug = chosen
    .join("-")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, 48)
    .replace(/-+$/g, "");
  if (!slug || slug.startsWith(".") || slug === "untitled" || slug === "project" || slug === "new-project") {
    return "untitled-project";
  }
  return slug;
}

/** Resolve a clean project name from an opening prompt with a 1.5s budget and deterministic fallback. */
export async function resolveHomeProjectName(args: {
  prompt: string;
  modelId?: string | null;
  pin?: OpenProjectBinding | null;
  timeoutMs?: number;
}): Promise<string> {
  const fallback = fallbackProjectNameFromPrompt(args.prompt);
  const fn = adeSeam()?.projects?.nameFromPrompt;
  if (typeof fn !== "function") return fallback;
  const timeoutMs = args.timeoutMs ?? 1_500;
  try {
    const result = await Promise.race<NameFromPromptResult | null>([
      fn({ prompt: args.prompt, modelId: args.modelId ?? null }, args.pin ?? undefined).catch(() => null),
      new Promise<null>((resolve) => {
        setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
    const name = result?.name?.trim();
    return name || fallback;
  } catch {
    return fallback;
  }
}

export async function createHostedProject(args: {
  name: string;
  defaultBranch?: string;
  initialSeed?: boolean;
  requestId?: string;
}): Promise<CreateHostedProjectResult> {
  const fn = adeSeam()?.projects?.createHosted;
  if (typeof fn !== "function") {
    throw new Error("Creating a private synced project requires updating DAEX.");
  }
  return fn(args);
}

export function canFinishLaneClient(): boolean {
  return typeof adeSeam()?.lanes?.finish === "function";
}

export async function finishLaneClient(
  args: { laneId: string; commitMessage?: string; autoCommit?: boolean },
  pin?: OpenProjectBinding | null,
): Promise<LaneFinishClientResult> {
  const fn = adeSeam()?.lanes?.finish;
  if (typeof fn !== "function") {
    throw new Error("Merge to main is not available on this computer yet. Update DAEX and try again.");
  }
  return fn(args, pin ?? undefined);
}

export async function undoFinishLaneClient(
  args: { laneId: string; mergeCommitSha?: string },
  pin?: OpenProjectBinding | null,
): Promise<LaneUndoFinishClientResult> {
  const fn = adeSeam()?.lanes?.undoFinish;
  if (typeof fn !== "function") {
    throw new Error("Undo merge is not available on this computer yet. Update DAEX and try again.");
  }
  return fn(args, pin ?? undefined);
}

export async function getDefaultProjectsFolder(targetId?: string | null): Promise<string | null> {
  const fn = adeSeam()?.projects?.getDefaultFolder;
  if (typeof fn !== "function") return null;
  try {
    const result = await fn(targetId ?? null);
    if (typeof result === "string") return result.trim() || null;
    return result?.path?.trim() || null;
  } catch {
    return null;
  }
}

/** Whether a project with the given git origin / account row supports GitHub pull requests. */
export function projectSupportsPullRequests(args: {
  gitOriginUrl?: string | null;
  accountProject?: Pick<AccountProjectView, "host" | "repoKey" | "storageKind"> | null;
  /** Explicit override from `useGithubProjectRemote` when already probed. */
  hasGitHubRemote?: boolean | null;
}): boolean {
  if (args.hasGitHubRemote === true) return true;
  if (args.accountProject) {
    return accountProjectStorageKind(args.accountProject) === "github";
  }
  if (args.gitOriginUrl) {
    return supportsPullRequests(args.gitOriginUrl);
  }
  if (args.hasGitHubRemote === false) return false;
  return false;
}

/** Classify a project's storage kind from an account row or git origin. */
export function resolveProjectStorageKind(args: {
  gitOriginUrl?: string | null;
  accountProject?: Pick<AccountProjectView, "host" | "repoKey" | "storageKind"> | null;
}): AccountProjectStorageKind {
  if (args.accountProject) return accountProjectStorageKind(args.accountProject);
  const kind = projectOriginKind(args.gitOriginUrl);
  if (kind === "github" || kind === "github_enterprise") return "github";
  if (kind === "daex") return "daex";
  return "local";
}

/** Friendly platform word for local-only copy ("Mac", "PC", or "computer"). */
export function localComputerNoun(): "Mac" | "PC" | "computer" {
  const platform = typeof navigator !== "undefined" ? `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`.toLowerCase() : "";
  if (platform.includes("mac")) return "Mac";
  if (platform.includes("win")) return "PC";
  return "computer";
}

/** Validate a repository name (shared between Add Project and Publish to GitHub). */
export function validateGithubRepoName(raw: string): string | null {
  const name = raw.trim();
  if (!name) return "Repository name is required.";
  if (name.length > 100) return "Repository name must be 100 characters or fewer.";
  if (name.startsWith(".") || name.includes("..")) return "Repository name cannot start with a dot or contain '..'.";
  if (!/^[A-Za-z0-9_.-]+$/.test(name)) {
    return "Use letters, numbers, hyphens, underscores, or dots.";
  }
  return null;
}

/** Validate a GitHub owner/org login (shared between Add Project and Publish to GitHub). */
export function validateGithubOwner(raw: string): string | null {
  const owner = raw.trim();
  if (!owner) return "Choose a GitHub owner.";
  if (owner.length > 39 || !/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(owner)) {
    return "Enter a valid GitHub username or organization.";
  }
  return null;
}

/** Convert an arbitrary project display name to a clean GitHub repository slug. */
export function repoSlugFromProjectName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, 100)
    .replace(/[.-]+$/g, "");
}
