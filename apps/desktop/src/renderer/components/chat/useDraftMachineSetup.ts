import { useCallback, useEffect, useMemo, useState } from "react";
import { parseCodeHostRemote } from "../../../shared/codeHost";
import type { CopyPlan } from "../../../shared/projectCopyPlan";
import { BRAND } from "../../../shared/brand";
import { githubRepoOf } from "../../../shared/cloudLaneLaunch";
import type { RemoteRuntimeConnectionStatus } from "../../../shared/types/remoteRuntime";
import { ipcErrorMessage } from "../../lib/format";
import { arePathsEqual } from "../../lib/pathUtils";
import { isWebClientMode } from "../../lib/webClientMode";
import type { ChatLaunchCopyFirst } from "../../state/chatLaunchStore";
import { registerAccountOwnedCache, useAccountOwnedDropEpoch } from "../../state/accountOwnedCaches";
import { useAccountProjectList } from "../../state/useRepositoryCopies";
import type { LaneMachineOption } from "../lanes/laneMachines";
import { askToPublishToGitHub } from "../projects/accountProjectCopies";
import { repoKeyForUrl } from "../projects/projectCopies";
import { copyDestinationOf, sameCopyDestination, type CopyDestination } from "../projects/copyDestination";
import { useDestination, type CopyPlanState } from "../projects/useCopyPlan";
import type { DraftMachineOption } from "./DraftMachinePicker";

const CLONE_ROW_PREFIX = "__ade_clone__:";

/** The machine (remote target id) a clone row stands for, or null for any other row. */
export function draftCloneRowTargetId(rowId: string): string | null {
  return rowId.startsWith(CLONE_ROW_PREFIX) ? rowId.slice(CLONE_ROW_PREFIX.length) : null;
}

/** `https://github.com/owner/repo.git` for a GitHub origin, else null. */
function githubCloneUrl(originUrl: string | null): { url: string; repoName: string; repoKey: string } | null {
  const repo = githubRepoOf(originUrl);
  if (!repo) return null;
  const url = `https://github.com/${repo.owner}/${repo.repo}.git`;
  const repoKey = repoKeyForUrl(url);
  return repoKey ? { url, repoName: repo.repo, repoKey } : null;
}

type CopyPick = { targetId: string; name: string };

/** Each project's draft keeps its pick while its pane is away (another tab, a chat opened by a send). */
const picksByScope = new Map<string, CopyPick>();
// The picked computer belongs to the account that was signed in.
registerAccountOwnedCache("draftCopyPicks", () => picksByScope.clear());

/** The picked computer with no copy of the project, read before the rows so the caller knows its target. */
export function useDraftCopyPick(scopeKey: string) {
  const epoch = useAccountOwnedDropEpoch();
  const [saved, setSaved] = useState<{ scopeKey: string; epoch: number; pick: CopyPick | null }>(
    () => ({ scopeKey, epoch, pick: picksByScope.get(scopeKey) ?? null }),
  );
  const pick = saved.scopeKey === scopeKey && saved.epoch === epoch ? saved.pick : picksByScope.get(scopeKey) ?? null;
  const setPick = useCallback((next: CopyPick | null) => {
    if (next) picksByScope.set(scopeKey, next);
    else picksByScope.delete(scopeKey);
    setSaved({ scopeKey, epoch, pick: next });
  }, [epoch, scopeKey]);
  return { pick, setPick };
}

/** The picked computer has no copy of the project: where the copy goes when the draft is sent. */
export type DraftCopyDestination = {
  rowId: string;
  machine: { targetId: string; name: string };
  repoName: string;
  plan: CopyPlanState;
  /** The machine went away after the pick. The pick stays: a send never moves to another machine by itself. */
  offline: boolean;
};

/** What a send needs to copy the project first (`ChatLaunchCopyFirst` without its last step). */
export type DraftCopyStart = Omit<ChatLaunchCopyFirst, "finish"> & {
  originUrl: string;
  connection: RemoteRuntimeConnectionStatus;
};

export type DraftCopyAnswer =
  | { kind: "ready"; copy: DraftCopyStart }
  /** Several folders of the project are there and none is picked. */
  | { kind: "choose" }
  /** The computer names another folder now than the one the person agreed to. */
  | { kind: "changed" }
  | { kind: "blocked"; reason: string };

/**
 * Picker rows for connected machines of the person's own without this
 * repository ("Copies the project first"). A pick only selects the machine.
 * Send asks once where the copy goes, then the copy is the first step of the
 * lane's setup card, with that machine's own Git sign-in (nothing travels from this
 * computer).
 *
 * No ADE Cloud computer gets a row of its own: ADE Cloud is one Run on entry
 * (`useAdeCloudDraft`), and the caller leaves cloud computers out of the
 * candidates.
 *
 * Every call goes to the picked machine's own connection (its target id).
 */
export function useDraftMachineSetup({
  enabled,
  pick,
  setPick,
  originUrl,
  cloneCandidates,
  selectableMachineIds,
  connections,
  onMachineReady,
}: {
  enabled: boolean;
  /** From `useDraftCopyPick`. */
  pick: CopyPick | null;
  setPick: (pick: CopyPick | null) => void;
  originUrl: string | null;
  /** Connected machines of the person's own without this repository (no ADE Cloud computer). */
  cloneCandidates: readonly LaneMachineOption[];
  /** The ids the picker can select right now. */
  selectableMachineIds: readonly string[];
  connections: readonly RemoteRuntimeConnectionStatus[];
  /** The picked machine has the project now: it is an ordinary pick from here. */
  onMachineReady: (machineId: string) => void;
}) {
  const account = useAccountProjectList();
  const clone = useMemo(() => {
    const ref = parseCodeHostRemote(originUrl);
    if (!originUrl || ref?.kind !== "daex") return githubCloneUrl(originUrl);
    const row = account.projects.find((p) => p.repoKey === ref.repoKey);
    return row ? { url: originUrl, repoKey: ref.repoKey.slice(5), repoName: row.name } : null;
  }, [account, originUrl]);
  // No remote at all (desktop): Publish to GitHub makes one, and then the copy can clone.
  const canPublish = !clone && !originUrl?.trim() && !isWebClientMode();

  const connection = pick
    ? connections.find((entry) => entry.target.id === pick.targetId && entry.state === "connected") ?? null
    : null;
  // The folder can be asked for only while the machine is connected.
  const active = enabled && clone && connection ? pick : null;
  const plan = useDestination({
    enabled: active != null,
    accountProjectId: null,
    origin: clone?.url ?? null,
    projectName: clone?.repoName ?? null,
    machineKey: active?.targetId ?? null,
    targetId: active?.targetId ?? null,
  });

  // The project is there now (a send copied it, or the person did): an ordinary pick.
  const readyMachineId = enabled && pick && selectableMachineIds.includes(pick.targetId) ? pick.targetId : null;
  useEffect(() => {
    if (!readyMachineId) return;
    setPick(null);
    onMachineReady(readyMachineId);
  }, [onMachineReady, readyMachineId, setPick]);

  const rows = useMemo<DraftMachineOption[]>(() => {
    const listed: DraftMachineOption[] = cloneCandidates.map((option) => ({
      id: `${CLONE_ROW_PREFIX}${option.targetId}`,
      name: option.name,
      // Not on GitHub (desktop): the row opens Publish to GitHub, then the copy can clone.
      detail: canPublish ? "Publish to GitHub first" : "Copies the project first",
      unavailableReason: clone || canPublish ? null : "Publish this project from its original computer first.",
    }));
    const pickedRowId = pick ? `${CLONE_ROW_PREFIX}${pick.targetId}` : null;
    if (pick && pickedRowId && !connection && !listed.some((row) => row.id === pickedRowId)) {
      listed.push({ id: pickedRowId, name: pick.name, detail: "Offline", unavailableReason: `${pick.name} is offline.` });
    }
    return listed;
  }, [canPublish, clone, cloneCandidates, connection, pick]);

  /** Whether `rowId` is one of these rows. */
  const owns = useCallback((rowId: string) => rowId.startsWith(CLONE_ROW_PREFIX), []);
  /** Picks a row. False when the row did something else (it opened Publish to GitHub). */
  const choose = useCallback((rowId: string): boolean => {
    if (!clone) {
      if (canPublish) askToPublishToGitHub();
      return false;
    }
    const targetId = rowId.slice(CLONE_ROW_PREFIX.length);
    setPick({ targetId, name: rows.find((row) => row.id === rowId)?.name ?? targetId });
    return true;
  }, [canPublish, clone, rows, setPick]);
  /** The person picked another machine. */
  const clear = useCallback(() => setPick(null), [setPick]);

  /**
   * Where the copy goes, asked at Send: the plan on screen, or a new answer
   * when that one is late or too old. `agreed` is the folder the person said
   * yes to; another answer than that is asked again, never used.
   */
  const resolveForSend = useCallback(async (agreed: CopyDestination | null): Promise<DraftCopyAnswer> => {
    if (!active || !clone || !connection) {
      return { kind: "blocked", reason: `${pick?.name ?? "The selected computer"} is not connected. Choose another computer.` };
    }
    let answer: Pick<CopyPlan, "planId" | "displayPath" | "placement" | "expiresAt" | "reason" | "matches">;
    if (plan.planId && plan.placement && plan.expiresAt != null && plan.expiresAt > Date.now()) {
      answer = { planId: plan.planId, displayPath: plan.displayPath ?? "", placement: plan.placement, expiresAt: plan.expiresAt, reason: plan.reason, matches: plan.matches };
    } else {
      const planCopy = window.ade?.projects?.planCopy;
      if (!planCopy || !plan.request) return { kind: "blocked", reason: `This ${BRAND.NAME} can't copy projects. Update ${BRAND.NAME}, then send again.` };
      try {
        answer = await planCopy(plan.request);
      } catch (error) {
        return { kind: "blocked", reason: ipcErrorMessage(error) || `${BRAND.NAME} couldn't check the folder on ${active.name}.` };
      }
    }
    if (answer.placement === "blocked") {
      return { kind: "blocked", reason: answer.reason ?? `${BRAND.NAME} can't copy the project to ${active.name}.` };
    }
    // The picked folder counts only while the computer still finds it.
    const picked = plan.chosenMatch;
    const chosenMatch = answer.placement === "choose" && picked
      ? answer.matches.find((match) => arePathsEqual(match, picked)) ?? null
      : null;
    if (answer.placement === "choose" && !chosenMatch) {
      if (plan.planId !== answer.planId) plan.refresh();
      return { kind: "choose" };
    }
    const destination = copyDestinationOf(answer, chosenMatch);
    if (!destination || !agreed || !sameCopyDestination(agreed, destination)) {
      if (plan.planId !== answer.planId) plan.refresh();
      return { kind: "changed" };
    }
    return {
      kind: "ready",
      copy: {
        job: {
          repoKey: clone.repoKey,
          url: clone.url,
          name: clone.repoName,
          displayName: clone.repoName,
          parentDir: plan.parentOverride,
          planId: answer.planId,
          planExpiresAt: answer.expiresAt,
          request: plan.request,
          destination,
          chosenMatch,
          machine: { machineId: active.targetId, name: active.name, targetId: active.targetId },
        },
        found: answer.placement !== "clone",
        originUrl: clone.url,
        connection,
      },
    };
  }, [active, clone, connection, pick?.name, plan]);

  const destination = useMemo<DraftCopyDestination | null>(() => (enabled && pick
    ? {
      rowId: `${CLONE_ROW_PREFIX}${pick.targetId}`,
      machine: pick,
      repoName: clone?.repoName ?? "the project",
      plan,
      offline: connection == null,
    }
    : null), [clone?.repoName, connection, enabled, pick, plan]);

  return { rows, owns, choose, clear, destination, resolveForSend };
}
