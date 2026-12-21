import { useCallback, useEffect, useState } from "react";
import type { CopyPlan, CopyRequest, CopyStatus } from "../../../shared/projectCopyPlan";
import { parseCodeHostRemote } from "../../../shared/codeHost";
import { useAccountProjectList } from "../../state/useRepositoryCopies";
import { ipcErrorMessage } from "../../lib/format";

export type CopyPlanState = {
  loading: boolean;
  placement: "registered" | "found" | "choose" | "clone" | "blocked" | null;
  displayPath: string | null;
  foundMatchPath: string | null;
  planId: string | null;
  reason: string | null;
  refresh: () => void;
  setParentOverride: (dir: string | null) => void;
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

export function useDestination({ enabled, accountProjectId, machineKey, targetId, projectName, origin }: Options & { origin?: string | null }) {
  const list = useAccountProjectList();
  const ref = parseCodeHostRemote(origin);
  const project = list.projects.find((row) => accountProjectId ? row.id === accountProjectId : row.repoKey === ref?.repoKey);
  const id = accountProjectId ?? project?.id ?? null;
  const url = !id && origin ? origin : null;
  const name = project?.name || (ref?.kind === "daex" ? undefined : projectName);
  const scope = JSON.stringify([id, url, targetId, machineKey, name]);
  const [choice, setChoice] = useState<{ scope: string; dir: string | null }>();
  const [version, setVersion] = useState(0);
  const [answer, setAnswer] = useState<{ key: string; plan?: CopyPlan; error?: string }>();
  const dir = choice?.scope === scope ? choice.dir : null;
  const key = JSON.stringify([scope, dir, version, enabled]);
  const current = enabled && answer?.key === key ? answer : null;
  useEffect(() => {
    if (!enabled || (!id && !url)) return;
    let stale = false;
    const request: CopyRequest = { machineKey, targetId, projectName: name, parentOverride: dir,
      source: id ? { accountProjectId: id } : { explicitCloneUrl: url! } };
    void window.ade.projects.planCopy(request).then(
      (plan) => { if (!stale) setAnswer({ key, plan }); },
      (error) => { if (!stale) setAnswer({ key, error: ipcErrorMessage(error) }); },
    );
    return () => { stale = true; };
  }, [enabled, key, id, url, machineKey, targetId, name, dir]);
  const plan = current?.plan;
  return {
    loading: Boolean(enabled && (id || url) && !current),
    placement: plan?.placement ?? (current?.error ? "blocked" as const : null),
    displayPath: plan?.displayPath ?? null,
    foundMatchPath: plan?.foundMatchPath ?? null,
    planId: plan?.planId ?? null,
    reason: current?.error ?? plan?.reason ?? null,
    matches: plan?.matches ?? [],
    refresh: useCallback(() => setVersion((v) => v + 1), []),
    setParentOverride: useCallback((next: string | null) => setChoice({ scope, dir: next }), [scope]),
  };
}

export async function ensurePlannedCopy(planId: string, targetId: string | null, chosenMatch?: string | null) {
  let status: CopyStatus = await window.ade.projects.ensureCopy({ planId, targetId, chosenMatch, requestId: crypto.randomUUID() });
  while (["checking", "copying", "setting_up"].includes(status.stage)) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    status = await window.ade.projects.copyStatus(status.jobId);
  }
  if (!status.result || status.stage !== "ready") throw new Error(status.reason || "Copy cancelled.");
  return status.result;
}
