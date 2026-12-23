import { useCallback, useEffect, useMemo, useState } from "react";
import type { CopyPlan, CopyRequest, CopyStatus } from "../../../shared/projectCopyPlan";
import { parseCodeHostRemote } from "../../../shared/codeHost";
import { codedError } from "../../../shared/codedError";
import { useAccountProjectList } from "../../state/useRepositoryCopies";
import { ipcErrorMessage } from "../../lib/format";

export type CopyPlanState = {
  loading: boolean;
  placement: "registered" | "found" | "choose" | "clone" | "blocked" | null;
  displayPath: string | null;
  foundMatchPath: string | null;
  planId: string | null;
  expiresAt: number | null;
  reason: string | null;
  matches: string[];
  chosenMatch: string | null;
  setChosenMatch: (match: string | null) => void;
  refresh: () => void;
  setParentOverride: (dir: string | null) => void;
  /** The parent folder the person picked, or null for the computer's own answer. */
  parentOverride: string | null;
  /** What the plan was asked with, so a send can ask again when the answer is late or too old. */
  request: CopyRequest | null;
};

type Options = {
  enabled: boolean;
  accountProjectId: string | null;
  machineKey: string | null;
  targetId: string | null;
  projectName?: string | null;
};

export function useCopyPlan(args: Options): CopyPlanState {
  return useDestination(args);
}

export function useDestination({ enabled, accountProjectId, machineKey, targetId, projectName, origin }: Options & { origin?: string | null }): CopyPlanState {
  const list = useAccountProjectList();
  const ref = parseCodeHostRemote(origin);
  const project = list.projects.find((row) => accountProjectId ? row.id === accountProjectId : row.repoKey === ref?.repoKey);
  const id = accountProjectId ?? project?.id ?? null;
  const url = !id && origin ? origin : null;
  const name = project?.name || (ref?.kind === "daex" ? undefined : projectName);
  const scope = JSON.stringify([id, url, targetId, machineKey, name]);
  const [choice, setChoice] = useState<{ scope: string; dir: string | null }>();
  const [selectedMatch, setSelectedMatch] = useState<{ planId: string; path: string } | null>(null);
  const [version, setVersion] = useState(0);
  const [answer, setAnswer] = useState<{ key: string; plan?: CopyPlan; error?: string }>();
  const dir = choice?.scope === scope ? choice.dir : null;
  const key = JSON.stringify([scope, dir, version, enabled]);
  const current = enabled && answer?.key === key ? answer : null;
  const request = useMemo<CopyRequest | null>(() => (id || url
    ? { machineKey, targetId, projectName: name, parentOverride: dir,
      source: id ? { accountProjectId: id } : { explicitCloneUrl: url! } }
    : null), [id, url, machineKey, targetId, name, dir]);
  useEffect(() => {
    if (!enabled || !request) return;
    const planCopy = window.ade?.projects?.planCopy;
    if (!planCopy) {
      setAnswer({ key, error: "Project copy is not available in this environment." });
      return;
    }
    let stale = false;
    void planCopy(request).then(
      (plan) => { if (!stale) setAnswer({ key, plan }); },
      (error) => { if (!stale) setAnswer({ key, error: ipcErrorMessage(error) }); },
    );
    return () => { stale = true; };
  }, [enabled, key, request]);
  const plan = current?.plan;
  const planId = plan?.planId ?? null;
  const chosenMatch = planId && selectedMatch?.planId === planId ? selectedMatch.path : null;
  const setChosenMatch = useCallback((match: string | null) => {
    if (!planId || !match) {
      setSelectedMatch(null);
      return;
    }
    setSelectedMatch({ planId, path: match });
  }, [planId]);
  return {
    loading: Boolean(enabled && (id || url) && !current),
    placement: plan?.placement ?? (current?.error ? "blocked" as const : null),
    displayPath: chosenMatch ?? plan?.displayPath ?? null,
    foundMatchPath: plan?.foundMatchPath ?? null,
    planId,
    expiresAt: plan?.expiresAt ?? null,
    reason: current?.error ?? plan?.reason ?? null,
    matches: plan?.matches ?? [],
    chosenMatch,
    setChosenMatch,
    refresh: useCallback(() => {
      setSelectedMatch(null);
      setVersion((v) => v + 1);
    }, []),
    setParentOverride: useCallback((next: string | null) => {
      setSelectedMatch(null);
      setChoice({ scope, dir: next });
    }, [scope]),
    parentOverride: dir,
    request,
  };
}

/** One run of a copy. `cancelled` ends it at its next step, also while the machine has not named its job yet. */
export type CopyRun = { cancelled: boolean; jobId: string | null };

function stopIfCancelled(run: CopyRun): void {
  if (run.cancelled) throw new Error("The copy was cancelled.");
}

/**
 * Starts the planned copy and follows it to its end. The machine's job id goes
 * to `run`. A run that was cancelled before the machine answered gives its late
 * job to `onLateJob`, which stops it on the machine.
 */
export async function ensurePlannedCopy(
  planId: string,
  targetId: string | null,
  chosenMatch: string | null,
  run: CopyRun,
  onLateJob: (jobId: string) => void,
) {
  const projectsApi = window.ade?.projects;
  if (!projectsApi?.ensureCopy || !projectsApi?.copyStatus) {
    throw new Error("Project copy is not available in this environment.");
  }
  stopIfCancelled(run);
  let status: CopyStatus = await projectsApi.ensureCopy({ planId, targetId, chosenMatch, requestId: crypto.randomUUID() });
  if (run.cancelled) onLateJob(status.jobId);
  else run.jobId = status.jobId;
  stopIfCancelled(run);
  while (["checking", "copying", "setting_up"].includes(status.stage)) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    stopIfCancelled(run);
    status = await projectsApi.copyStatus(status.jobId);
    stopIfCancelled(run);
  }
  if (!status.result || status.stage !== "ready") {
    const reason = status.reason || "Copy cancelled.";
    throw status.code ? codedError(reason, status.code) : new Error(reason);
  }
  return status.result;
}
