import type { CloneProjectResult, OpenProjectBinding, ProjectBrowseInput, ProjectBrowseResult } from "./types";
import type { HostedCreateRequest, HostedCreateResponse } from "../../../account-directory/src/artifacts/contract";
import type { ResolvedProjectName } from "../main/services/projects/projectNaming";

export type CopyRequest = {
  requestId?: string;
  machineKey?: string | null;
  targetId?: string | null;
  accountProjectId?: string | null;
  source?: { accountProjectId: string } | { explicitCloneUrl: string };
  reason?: "run" | "move" | "copy" | "create" | "automation" | "agent" | "cli";
  projectName?: string | null;
  parentOverride?: string | null;
  exactDestination?: string | null;
};
export type CopyPlan = {
  placement: "registered" | "found" | "choose" | "clone" | "blocked";
  planId: string;
  expiresAt: number;
  displayPath: string;
  foundMatchPath: string | null;
  matches: string[];
  reason: string | null;
};
export type EnsureCopyRequest = {
  planId: string;
  requestId?: string;
  chosenMatch?: string | null;
  targetId?: string | null;
};
export type CopyStatus = {
  jobId: string;
  stage: "checking" | "copying" | "setting_up" | "needs_input" | "ready" | "failed" | "cancelled";
  sequence: number;
  displayPath: string;
  reason?: string;
  result?: CloneProjectResult & { projectId: string; displayName: string };
};
export type ProjectOperations = {
  createHosted(args: HostedCreateRequest): Promise<HostedCreateResponse>;
  nameFromPrompt(args: { prompt: string; modelId?: string | null }, pin?: OpenProjectBinding | null): Promise<ResolvedProjectName>;
  planCopy(req: CopyRequest): Promise<CopyPlan>;
  ensureCopy(req: EnsureCopyRequest): Promise<CopyStatus>;
  copyStatus(jobId: string): Promise<CopyStatus>;
  cancelCopy(jobId: string): Promise<CopyStatus>;
  getDefaultFolder(targetId?: string | null): Promise<string>;
  setDefaultFolder(dir: string | null, targetId?: string | null): Promise<string>;
  browseFolders(input: ProjectBrowseInput, targetId?: string | null): Promise<ProjectBrowseResult>;
};
export const COPY_ACTIONS = ["projects.planCopy", "projects.ensureCopy", "projects.copyStatus", "projects.cancelCopy",
  "projects.getDefaultFolder", "projects.setDefaultFolder", "projects.browseFolders"] as const;

// Keep routing separate from the opaque IDs. Never retry a lost target on the active tab.
export function copyOperations(call: <T>(method: string, args: object, target?: string | null) => Promise<T>):
  Omit<ProjectOperations, "createHosted" | "nameFromPrompt"> {
  const targets = new Map<string, string | null>();
  function remember(key: string, target?: string | null) {
    if (targets.size >= 1024) targets.delete(targets.keys().next().value!);
    targets.set(key, target ?? null);
  }
  return {
    async planCopy(req) {
      const plan = await call<CopyPlan>("projects.planCopy", req, req.targetId);
      remember(plan.planId, req.targetId);
      return plan;
    },
    async ensureCopy(req) {
      const target = targets.has(req.planId) ? targets.get(req.planId) : req.targetId;
      const job = await call<CopyStatus>("projects.ensureCopy", req, target);
      remember(job.jobId, target);
      return job;
    },
    copyStatus: (jobId) => call("projects.copyStatus", { jobId }, targets.get(jobId)),
    cancelCopy: (jobId) => call("projects.cancelCopy", { jobId }, targets.get(jobId)),
    getDefaultFolder: (target) => call("projects.getDefaultFolder", {}, target),
    setDefaultFolder: (dir, target) => call("projects.setDefaultFolder", { dir }, target),
    browseFolders: (input, target) => call("projects.browseFolders", input, target),
  };
}
