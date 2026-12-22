import { parseCodeHostRemote } from "../../../shared/codeHost";
import { ensurePlannedCopy } from "../projects/useCopyPlan";
import { useAccountProjectList } from "../../state/useRepositoryCopies";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { githubRepoOf } from "../../../shared/cloudLaneLaunch";
import type { RemoteRuntimeConnectionStatus } from "../../../shared/types/remoteRuntime";
import { repoKeyForUrl } from "../projects/projectCopies";
import { ipcErrorMessage } from "../../lib/format";
import type { LaneMachineOption } from "../lanes/laneMachines";
import type { DraftMachineOption } from "./DraftMachinePicker";
import { BRAND } from "../../../shared/brand";
import { isWebClientMode } from "../../lib/webClientMode";
import { askToPublishToGitHub } from "../projects/accountProjectCopies";

const CLONE_ROW_PREFIX = "__ade_clone__:";
/** A machine that has the repository shows up among the picker's machines within a moment; past this it isn't coming. */
const SELECT_WAIT_MS = 20_000;

/** The machine (remote target id) a clone row stands for, or null for any other row. */
export function draftCloneRowTargetId(rowId: string): string | null {
  return rowId.startsWith(CLONE_ROW_PREFIX) ? rowId.slice(CLONE_ROW_PREFIX.length) : null;
}

type Busy = { targetId: string; name: string; phase: "cloning" | "selecting" };

/** `https://github.com/owner/repo.git` for a GitHub origin, else null: only GitHub repositories are set up on another machine. */
function githubCloneUrl(originUrl: string | null): { url: string; repoName: string; repoKey: string } | null {
  const repo = githubRepoOf(originUrl);
  if (!repo) return null;
  const url = `https://github.com/${repo.owner}/${repo.repo}.git`;
  const repoKey = repoKeyForUrl(url);
  return repoKey ? { url, repoName: repo.repo, repoKey } : null;
}

/**
 * Picker rows for machines that need one step before a chat can start there:
 * a connected machine of the person's own without this repository, "Clone the
 * project here". Picking it clones the repository there with that machine's
 * own Git sign-in (nothing travels from this computer), then selects it.
 *
 * No ADE Cloud computer gets a row of its own: ADE Cloud is one Run on entry
 * (`useAdeCloudDraft`), and the caller leaves cloud computers out of the
 * candidates.
 *
 * Every call goes to the picked machine's own connection (its target id).
 */
export function useDraftMachineSetup({
  enabled,
  originUrl,
  cloneCandidates,
  selectableMachineIds,
  connections,
  onMachineReady,
  onNotice,
}: {
  enabled: boolean;
  originUrl: string | null;
  /** Connected machines of the person's own without this repository (no ADE Cloud computer). */
  cloneCandidates: readonly LaneMachineOption[];
  /** The ids the picker can select right now. */
  selectableMachineIds: readonly string[];
  /** The connected machines: the clone dialog lists the projects already on its machine. */
  connections: readonly RemoteRuntimeConnectionStatus[];
  onMachineReady: (machineId: string) => void;
  onNotice: (notice: { message: string; kind: "hint" | "status" } | null) => void;
}) {
  // Stable for one origin, so the effects below don't restart on each render.
  const account = useAccountProjectList();
  const clone = useMemo(() => {
    const ref = parseCodeHostRemote(originUrl);
    if (!originUrl || ref?.kind !== "daex") return githubCloneUrl(originUrl);
    const row = account.projects.find((p) => p.repoKey === ref.repoKey);
    return row ? { url: originUrl, repoKey: ref.repoKey.slice(5), repoName: row.name } : null;
  }, [account, originUrl]);
  // No remote at all (desktop): Publish to GitHub makes one, and then the copy can clone.
  const canPublish = !clone && !originUrl?.trim() && !isWebClientMode();
  const [busy, setBusy] = useState<Busy | null>(null);
  /** Prepared (connected, repository there): selected as soon as the picker lists it. */
  const [pendingTargetId, setPendingTargetId] = useState<string | null>(null);
  const attemptRef = useRef(0);
  /**
   * The clone dialog for a machine with no copy yet: the person picks the
   * folder, the clone runs as the first step (`startCopyJob`), then the
   * machine is selected and, when asked, the draft is sent.
   */
  const [cloneDialog, setCloneDialog] = useState<{ targetId: string; name: string } | null>(null);
  /** The folders of the projects already on the clone dialog's machine (it suggests one beside them). */
  const cloneOtherPaths = useMemo(
    () => (cloneDialog
      ? connections.find((connection) => connection.target.id === cloneDialog.targetId)?.projects.flatMap((project) => (project.exists === false ? [] : [project.rootPath])) ?? []
      : []),
    [cloneDialog, connections],
  );
  const sendAfterRef = useRef<string | null>(null);

  const cloneRepository = useCallback(async (targetId: string, name: string, stillWanted: () => boolean) => {
    if (!clone) throw new Error("Publish this project from its original computer first.");
    const planCopy = window.ade?.projects?.planCopy;
    if (!planCopy) throw new Error("Project copy is not available in this environment.");
    setBusy({ targetId, name, phase: "cloning" });
    onNotice({ message: `Copying ${clone.repoName} to ${name}...`, kind: "status" });
    const plan = await planCopy({ source: { explicitCloneUrl: clone.url }, targetId, reason: "run" });
    if (!stillWanted()) return;
    await ensurePlannedCopy(plan.planId, targetId);
    if (stillWanted()) setBusy({ targetId, name, phase: "selecting" });
  }, [clone, onNotice]);

  const prepare = useCallback(async (targetId: string, name: string) => {
    const attempt = ++attemptRef.current;
    const stillWanted = () => attemptRef.current === attempt;
    setPendingTargetId(null);
    try {
      if (selectableMachineIds.includes(targetId)) {
        onNotice(null);
        onMachineReady(targetId);
        return;
      }
      await cloneRepository(targetId, name, stillWanted);
      if (stillWanted()) setPendingTargetId(targetId);
    } catch (error) {
      if (!stillWanted()) return;
      setBusy(null);
      onNotice({ message: ipcErrorMessage(error) || `${BRAND.NAME} couldn't set up ${name}.`, kind: "status" });
    }
  }, [cloneRepository, onMachineReady, onNotice, selectableMachineIds]);

  // A prepared machine: selected once the picker lists it.
  useEffect(() => {
    if (!pendingTargetId) return;
    if (selectableMachineIds.includes(pendingTargetId)) {
      setPendingTargetId(null);
      setBusy(null);
      onNotice(null);
      onMachineReady(pendingTargetId);
      return;
    }
    // A clone takes as long as it takes (a big repository, half a minute).
    if (busy?.phase === "cloning") return;
    const timer = window.setTimeout(() => {
      sendAfterRef.current = null;
      setPendingTargetId(null);
      setBusy(null);
      onNotice({ message: `${BRAND.NAME} set the machine up but couldn't offer it here. Open the picker again.`, kind: "status" });
    }, SELECT_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [busy?.phase, onMachineReady, onNotice, pendingTargetId, selectableMachineIds]);

  /** The person picked another machine, or the draft launched: stop following this one. */
  const abandon = useCallback(() => {
    attemptRef.current += 1;
    sendAfterRef.current = null;
    setPendingTargetId(null);
    setBusy(null);
  }, []);

  useEffect(() => {
    if (!enabled) abandon();
  }, [abandon, enabled]);

  /** The copy is there: select the machine once the picker lists it, then send. */
  const cloneDialogReady = useCallback((targetId: string, name: string, options: { send: boolean }) => {
    attemptRef.current += 1;
    sendAfterRef.current = options.send ? targetId : null;
    setCloneDialog(null);
    setBusy({ targetId, name, phase: "selecting" });
    setPendingTargetId(targetId);
  }, []);
  /** The machine the last clone dialog asked to send to, once (then cleared). */
  const takeSendAfter = useCallback((machineId: string): boolean => {
    if (sendAfterRef.current !== machineId) return false;
    sendAfterRef.current = null;
    return true;
  }, []);

  const rows = useMemo<DraftMachineOption[]>(() => {
    const busyDetail = (targetId: string) =>
      busy?.targetId === targetId ? (busy.phase === "cloning" ? "Cloning the project…" : "Opening…") : null;
    return cloneCandidates.map((option) => ({
      id: `${CLONE_ROW_PREFIX}${option.targetId}`,
      name: option.name,
      // Not on GitHub (desktop): the row opens Publish to GitHub, then the copy can clone.
      detail: busyDetail(option.targetId!) ?? (canPublish ? "Publish to GitHub first" : "No copy yet"),
      unavailableReason: clone || canPublish ? null : "Publish this project from its original computer first.",
    }));
  }, [busy, canPublish, clone, cloneCandidates]);

  /** Whether `rowId` is one of these rows; `choose` then starts its step. */
  const owns = useCallback((rowId: string) => rowId.startsWith(CLONE_ROW_PREFIX), []);
  const choose = useCallback((rowId: string) => {
    const targetId = rowId.slice(CLONE_ROW_PREFIX.length);
    const name = rows.find((row) => row.id === rowId)?.name ?? targetId;
    if (!clone && canPublish) {
      askToPublishToGitHub();
      return;
    }
    // A connected machine with no copy: the person picks the folder first.
    if (clone) {
      // A step still running for the last pick stops here.
      attemptRef.current += 1;
      setPendingTargetId(null);
      setBusy(null);
      setCloneDialog({ targetId, name });
      return;
    }
    void prepare(targetId, name);
  }, [canPublish, clone, prepare, rows]);

  return {
    rows,
    owns,
    choose,
    /** The clone dialog to show (a machine with no copy yet), with what it clones. */
    cloneDialog: cloneDialog && clone ? { ...cloneDialog, ...clone, otherProjectPaths: cloneOtherPaths } : null,
    closeCloneDialog: () => setCloneDialog(null),
    cloneDialogReady,
    takeSendAfter,
    abandon,
    /** The row to show as the choice while a step runs. */
    busyRowId: busy ? `${CLONE_ROW_PREFIX}${busy.targetId}` : null,
  };
}
