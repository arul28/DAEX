import { deriveDeterministicProjectName } from "../../shared/projectName";
import type { LaneFinishResult, LaneUndoFinishResult, OpenProjectBinding } from "../../shared/types";
import { reportQuietFailure } from "./quietFailure";

/**
 * The project and lane calls an older computer or web client may not have,
 * checked in one place, and the small rules the project forms share.
 */

export type CreateHostedProjectResult = Awaited<ReturnType<Window["ade"]["projects"]["createHosted"]>>;

/** Resolve a clean project name from an opening prompt with a 1.5s budget and deterministic fallback. */
export async function resolveHomeProjectName(args: {
  prompt: string;
  modelId?: string | null;
  pin?: OpenProjectBinding | null;
  timeoutMs?: number;
}): Promise<string> {
  const fallback = deriveDeterministicProjectName(args.prompt);
  const fn = window.ade?.projects?.nameFromPrompt;
  if (typeof fn !== "function") return fallback;
  const failed = (error: unknown) => {
    reportQuietFailure("project_flow", "name_from_prompt", error);
    return null;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      fn({ prompt: args.prompt, modelId: args.modelId ?? null }, args.pin ?? undefined).catch(failed),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), args.timeoutMs ?? 1_500);
      }),
    ]);
    return result?.name?.trim() || fallback;
  } catch (error) {
    failed(error);
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

export async function createHostedProject(args: {
  name: string;
  defaultBranch?: string;
  initialSeed?: boolean;
  requestId?: string;
}): Promise<CreateHostedProjectResult> {
  const fn = window.ade?.projects?.createHosted;
  if (typeof fn !== "function") {
    throw new Error("Creating a private synced project requires updating DAEX.");
  }
  return fn(args);
}

export function canFinishLaneClient(): boolean {
  return typeof window.ade?.lanes?.finish === "function";
}

export async function finishLaneClient(
  args: { laneId: string; commitMessage?: string; autoCommit?: boolean },
  pin?: OpenProjectBinding | null,
): Promise<LaneFinishResult> {
  const fn = window.ade?.lanes?.finish;
  if (typeof fn !== "function") {
    throw new Error("Merge to main is not available on this computer yet. Update DAEX and try again.");
  }
  return fn(args, pin ?? undefined);
}

export async function undoFinishLaneClient(
  args: { laneId: string; mergeCommitSha?: string },
  pin?: OpenProjectBinding | null,
): Promise<LaneUndoFinishResult> {
  const fn = window.ade?.lanes?.undoFinish;
  if (typeof fn !== "function") {
    throw new Error("Undo merge is not available on this computer yet. Update DAEX and try again.");
  }
  return fn(args, pin ?? undefined);
}

export async function getDefaultProjectsFolder(targetId?: string | null): Promise<string | null> {
  const fn = window.ade?.projects?.getDefaultFolder;
  if (typeof fn !== "function") return null;
  try {
    return (await fn(targetId ?? null))?.trim() || null;
  } catch (error) {
    reportQuietFailure("project_flow", "default_folder", error);
    return null;
  }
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
