import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle, CircleNotch, Desktop, HardDrives, XCircle } from "@phosphor-icons/react";
import type { AccountProjectView } from "../../../shared/accountProject";
import type { RecentProjectSummary } from "../../../shared/types";
import { extractError } from "../../lib/format";
import { captureError } from "../../../shared/sentry/capture";
import { isWebClientMode } from "../../lib/webClientMode";
import { useRemoteConnectionSnapshot } from "../../state/projectMachines";
import { useAccountMachines, useAccountStatus } from "../../lib/account";
import { useThisMachineKey } from "../../state/accountProjectListStore";
import { useAdeCloudLaneComputers } from "../../state/adeCloudLaneIndex";
import { useAccountMachineConnects } from "../remoteTargets/useAccountMachineConnects";
import { useAppStore } from "../../state/appStore";
import { useWithCatalogFolders } from "../../state/thisComputerCatalog";
import { showToast } from "../app/toast/toastStore";
import { Banner } from "../ui/notice";
import { CopyDestinationRow } from "./CopyDestinationRow";
import { ProjectFolderPicker } from "./ProjectFolderPicker";
import { useAddToAccount } from "./useAddToAccount";
import { COLORS, SANS_FONT } from "../lanes/laneDesignTokens";
import "./projectFlow.css";
import { RepoField } from "./AddProjectRepoField";
import {
  copyMachines,
  existingCopiesForRepo,
  existingCopyInProjects,
  expandRepoInput,
  isGitHubRepoUrl,
  joinMachinePath,
  repoKeyForUrl,
  readMachineDefaultParentDir,
  repoNameForUrl,
  type CopyMachine,
  type CopyOpenTarget,
  type ExistingCopy,
} from "./projectCopies";
import {
  copyJobKey,
  retryCopyJob,
  startCopyJob,
  useCopyJobs,
  watchCopyJobs,
  whenCopyJobReady,
  type CopyJob,
} from "./projectCopyJobs";
import { BRAND } from "../../../shared/brand";
import { THIS_MACHINE_ID } from "../../../shared/machineIdentity";

/**
 * Opens a copy in this window. Its repository tab shows that copy; nothing
 * moves the tab back to this computer's copy (S4).
 */
export async function openProjectCopy(target: CopyOpenTarget): Promise<void> {
  const store = useAppStore.getState();
  if (target.kind === "remote") {
    await store.switchRemoteProject(target.targetId, target.projectId);
    return;
  }
  await store.switchProjectToPath(target.rootPath, { skipWorktreeGate: true });
}

export type AddProjectFormProps = {
  /** Fills the repository, e.g. for another copy of a project that is open. */
  initialUrl?: string;
  /** Machines ticked at first. Left out: this computer on the desktop, none on the web. */
  initialMachineIds?: readonly string[];
  /**
   * Adding a copy of a project that is already open: the form opens the
   * ticked copy once it is there, in place of the project's tab.
   */
  opensCopy?: boolean;
  onCancel: () => void;
  /** The work is handed off (or done): the host may close. */
  onClose: () => void;
  /** Opens one copy of the project, once it is there. */
  onOpenProject: (target: CopyOpenTarget) => Promise<void>;
  /** Takes the project added to the account, in place of opening its tab. */
  onAdded?: (project: AccountProjectView) => void;
  /** True from Add until the add is done: it may still open a copy and close the host. */
  onBusyChange?: (busy: boolean) => void;
};

type RowState =
  | { kind: "job"; job: CopyJob }
  | { kind: "existing"; copy: ExistingCopy }
  /** A chosen machine that was not connected, connecting now. */
  | { kind: "connecting" }
  /** `connectError`: the last connect of this machine failed, and why. */
  | { kind: "available"; connectError: string | null };

/**
 * The key each row's tick and folder are kept under: the machine's account
 * key, which stays the same when its row turns from the account's entry
 * (`account:<key>`) into its connection (the target id) — the snapshot can
 * list the connection before the connect answers. Else (no account key, or
 * two saved connections of one machine) the row's id. `initialMachineIds` are
 * row ids, so a lookup also tries `machineId`.
 */
function rowKeysOf(machines: readonly CopyMachine[]): (machine: CopyMachine) => string {
  const counts = new Map<string, number>();
  for (const machine of machines) {
    if (machine.machineKey) counts.set(machine.machineKey, (counts.get(machine.machineKey) ?? 0) + 1);
  }
  return (machine) => (machine.machineKey && counts.get(machine.machineKey) === 1 ? `key:${machine.machineKey}` : machine.machineId);
}

/**
 * What Add needs from a computer it just connected, before cloning there: a
 * copy it already has (its project list may not have reached the snapshot
 * yet, and a clone over it fails), and its default folder (a clone with no
 * folder fails on ADE Web).
 */
async function readConnectedMachine(
  repoKey: string,
  machine: CopyMachine,
): Promise<{ copy: ExistingCopy | null; defaultParentDir: string | null }> {
  const targetId = machine.targetId;
  if (!targetId) return { copy: null, defaultParentDir: null };
  const [projects, defaultParentDir] = await Promise.all([
    Promise.resolve(window.ade?.remoteRuntime?.listProjects?.(targetId) ?? []).catch((error: unknown) => {
      // Unknown: the clone itself then says when a copy is there.
      captureError(error, { fingerprint: ["add-project", "list-projects-after-connect"], level: "warning", handled: true });
      return [];
    }),
    readMachineDefaultParentDir(targetId),
  ]);
  return { copy: existingCopyInProjects(repoKey, targetId, projects), defaultParentDir };
}

/** "A", "A and B", "A, B and C". */
function listNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** A machine's name mid-sentence: this computer reads "this computer". */
function machineLabel(machine: CopyMachine): string {
  return machine.isLocal ? "this computer" : machine.name;
}

/** Where an existing copy opens; null for another machine's copy with no project id. */
function existingTarget(machine: CopyMachine, copy: ExistingCopy): CopyOpenTarget | null {
  if (machine.isLocal) return { kind: "local", rootPath: copy.rootPath, displayName: copy.displayName };
  if (!machine.targetId || !copy.projectId) return null;
  return {
    kind: "remote",
    targetId: machine.targetId,
    projectId: copy.projectId,
    rootPath: copy.rootPath,
    displayName: copy.displayName,
  };
}

/** The one line under the list that says what Add will do; null when there is nothing to say. */
function addOutcomeLine(state: {
  repoChosen: boolean;
  submitted: boolean;
  waitingOn: string | null;
  localNeedsFolder: boolean;
  opensProjectTab: boolean;
  opensOnly: boolean;
  tickedNames: readonly string[];
}): string | null {
  if (state.waitingOn) return `Opens on ${state.waitingOn} when its copy is ready.`;
  if (!state.repoChosen || state.submitted || state.opensOnly) return null;
  if (state.localNeedsFolder) return "Choose a folder on this computer for the copy.";
  if (state.opensProjectTab) {
    return state.tickedNames.length > 0
      ? `Opens now. ${BRAND.NAME} clones it on ${listNames(state.tickedNames)} in the background.`
      : `Opens now. ${BRAND.NAME} clones it when you start work on a computer.`;
  }
  if (state.tickedNames.length === 0) return "Choose a computer for the clone.";
  return `Opens on ${state.tickedNames[0]} when its copy is ready.`;
}

/**
 * Add project: a repository, and optionally the computers to put a copy on.
 *
 * The project belongs to the account, not to a computer: Add puts it on the
 * account and opens its tab at once, with or without a copy. Each ticked
 * computer clones in the background, on its own (a failure on one never stops
 * the others), and the tab moves to the first copy that is there
 * (`useAdeCloudTabFollowsCopy`). A computer with no copy can still be picked
 * later, when work starts on it.
 *
 * Connected computers are listed, and so is every computer the account sees
 * awake that is not connected here (`copyMachines` with the account list).
 * Choosing one of those connects it (`window.ade.machines.connect`, which
 * pairs through the account like the Connections panel's Connect); Add waits
 * for a connect still running. The form never wakes a computer that is
 * asleep or off. Signed out (or an address only the cloning computer can read), and
 * when adding a copy of an open project (`opensCopy`), the form opens a copy
 * instead: the first ticked one once its clone ends, else one already there.
 */
export function AddProjectForm({
  initialUrl,
  initialMachineIds,
  opensCopy = false,
  onCancel,
  onClose,
  onOpenProject,
  onAdded,
  onBusyChange,
}: AddProjectFormProps) {
  const webMode = isWebClientMode();
  const { snapshot } = useRemoteConnectionSnapshot(true);
  const { status: accountStatus, loading: accountLoading } = useAccountStatus();
  const [recents, setRecents] = useState<readonly RecentProjectSummary[] | null>(null);
  const localProjects = useWithCatalogFolders(recents, true);
  const [urlInput, setUrlInput] = useState(initialUrl ?? "");
  /** By `rowKey` (or a row id from `initialMachineIds`). The desktop starts with this computer ticked; it can be unticked. */
  const [ticked, setTicked] = useState<Set<string>>(() => new Set(initialMachineIds ?? (webMode ? [] : [THIS_MACHINE_ID])));
  /** The parent folder of each row's copy, by `rowKey`. */
  const [parentByMachine, setParentByMachine] = useState<Record<string, string>>({});
  /** The `rowKey` of the row whose folder field is open. */
  const [editingRowKey, setEditingRowKey] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);
  /** The machine whose copy opens once its clone ends (no project tab to open). */
  const [waitingOnId, setWaitingOnId] = useState<string | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  /** A copy is opening: the form closes once it is open. */
  const [openingCopy, setOpeningCopy] = useState(false);
  /** Connects of chosen machines that were not connected, by account key. */
  const { states: connectStates, connect: connectKey } = useAccountMachineConnects();
  /** Add waits for chosen machines to connect. */
  const [connectingForAdd, setConnectingForAdd] = useState(false);
  const [signedOutFolderPickerOpen, setSignedOutFolderPickerOpen] = useState(false);
  const thisMachineKey = useThisMachineKey(!webMode);
  const accountMachines = useAccountMachines(true).machines;
  const cloudIndex = useAdeCloudLaneComputers();
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // One read of the recent projects, for this computer's copies.
  useEffect(() => {
    let cancelled = false;
    void window.ade.project
      .listRecent()
      .then((rows) => {
        if (!cancelled) setRecents(rows);
      })
      .catch((error: unknown) => {
        // No recents: the form still lists the machines, with no copy marked as there.
        captureError(error, { fingerprint: ["add-project", "list-recent"], level: "warning", handled: true });
        if (!cancelled) setRecents([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const repoUrl = expandRepoInput(urlInput);
  const urlValid = isGitHubRepoUrl(repoUrl);
  const repoKey = urlValid ? repoKeyForUrl(repoUrl) : null;
  const folderName = urlValid ? repoNameForUrl(repoUrl) : "";
  const { accountError, addingToAccount, canAddToAccount, addToAccount } = useAddToAccount({ folderName, onClose, onAdded });
  // Known signed out: the account cannot take the project, so the form puts
  // a copy on a computer and opens that. Unknown (still loading, or a client
  // that cannot say) counts as signed in; the add then says what went wrong.
  const knownSignedOut = typeof window.ade?.account?.status === "function"
    && !accountLoading
    && !accountStatus.signedIn;
  // The project opens on its tab (the account's), unless this form adds a
  // copy of a project that is already open.
  const opensProjectTab = canAddToAccount && !opensCopy && !knownSignedOut;

  useEffect(() => (repoKey ? watchCopyJobs(repoKey) : undefined), [repoKey]);
  const jobs = useCopyJobs(repoKey);
  const jobByMachine = useMemo(() => new Map(jobs.map((job) => [job.machine.machineId, job])), [jobs]);

  const existing = useMemo(
    () => existingCopiesForRepo(repoKey, { recents: localProjects ?? [], snapshot }),
    [localProjects, repoKey, snapshot],
  );
  // This computer first, then the connected computers as saved, then the
  // computers the account sees awake that are not connected here. One that is
  // neither is not listed, unless a clone or a connect this window started
  // there still has something to say.
  const machines = useMemo(() => {
    // The desktop lists its own account entry only once it knows its key, so
    // this computer never shows twice. ADE Cloud computers are not the person's own.
    const account = webMode || thisMachineKey
      ? { machines: accountMachines, thisMachineKey, cloudIndex }
      : null;
    const listed: CopyMachine[] = [];
    const seen = new Set<string>();
    for (const machine of copyMachines(snapshot, { includeLocal: !webMode, account })) {
      // Connected by this form, before the snapshot lists the connection.
      const connect = machine.machineKey ? connectStates[machine.machineKey] : undefined;
      const targetId = machine.targetId == null && connect?.status === "connected" ? connect.targetId : null;
      const row: CopyMachine = targetId ? { ...machine, machineId: targetId, targetId, online: true } : machine;
      if (seen.has(row.machineId)) continue;
      seen.add(row.machineId);
      if (row.online || row.accountOnline || jobByMachine.has(row.machineId) || connect) {
        listed.push(row);
      }
    }
    return listed;
  }, [accountMachines, cloudIndex, connectStates, jobByMachine, snapshot, thisMachineKey, webMode]);

  const rowKey = useMemo(() => rowKeysOf(machines), [machines]);
  // A row's key changes when a second saved connection of its machine comes
  // or goes: its tick and folder move with it, by the row's own id.
  const lastKeyByRow = useRef(new Map<string, string>());
  useEffect(() => {
    const moves: Array<[string, string]> = [];
    for (const machine of machines) {
      const key = rowKey(machine);
      const previous = lastKeyByRow.current.get(machine.machineId);
      if (previous && previous !== key) moves.push([previous, key]);
      lastKeyByRow.current.set(machine.machineId, key);
    }
    if (!moves.length) return;
    setTicked((current) => {
      let next: Set<string> | null = null;
      for (const [from, to] of moves) {
        if (!current.has(from)) continue;
        next ??= new Set(current);
        next.delete(from);
        next.add(to);
      }
      return next ?? current;
    });
    setParentByMachine((current) => {
      let next: Record<string, string> | null = null;
      for (const [from, to] of moves) {
        if (current[from] === undefined || current[to] !== undefined) continue;
        next ??= { ...current };
        next[to] = current[from];
        delete next[from];
      }
      return next ?? current;
    });
  }, [machines, rowKey]);
  const isTicked = (machine: CopyMachine) => ticked.has(rowKey(machine)) || ticked.has(machine.machineId);
  const folderOf = (machine: CopyMachine): string | undefined =>
    parentByMachine[rowKey(machine)] ?? parentByMachine[machine.machineId];
  const setFolder = (machine: CopyMachine, value: string) => {
    const key = rowKey(machine);
    setParentByMachine((current) => {
      const next = { ...current, [key]: value };
      if (machine.machineId !== key) delete next[machine.machineId];
      return next;
    });
  };
  const setTick = (machine: CopyMachine, next: boolean) => {
    const key = rowKey(machine);
    setTicked((current) => {
      const updated = new Set(current);
      updated.delete(key);
      updated.delete(machine.machineId);
      if (next) updated.add(key);
      return updated;
    });
  };

  const rowState = useCallback(
    (machine: CopyMachine): RowState => {
      const job = jobByMachine.get(machine.machineId);
      if (job) return { kind: "job", job };
      const copy = existing.get(machine.machineId);
      if (copy) return { kind: "existing", copy };
      if (!machine.isLocal && !machine.online && !machine.machineKey) {
        return { kind: "available", connectError: "Connect it from Connections first." };
      }
      const connect = machine.machineKey ? connectStates[machine.machineKey] : undefined;
      if (connect?.status === "connecting") return { kind: "connecting" };
      return { kind: "available", connectError: connect?.status === "failed" ? connect.reason : null };
    },
    [connectStates, existing, jobByMachine],
  );

  /**
   * Connects a chosen machine that is not connected; answers it as connected,
   * or null when the connect failed (its row then says why, and its tick
   * goes). One connect per machine at a time.
   */
  const connectRow = async (machine: CopyMachine): Promise<CopyMachine | null> => {
    if (!machine.machineKey) return null;
    const targetId = await connectKey(machine.machineKey, machine.name).done;
    if (!targetId) {
      if (mountedRef.current) setTick(machine, false);
      return null;
    }
    return { ...machine, machineId: targetId, targetId, online: true };
  };

  // The default folder of each machine, read once per machine, and only from
  // a machine that is connected: this form never dials one just to read it.
  const fetchedDefaultsRef = useRef(new Set<string>());
  const onlineTargetsKey = machines
    .filter((machine) => machine.online && !machine.isLocal)
    .map((machine) => machine.targetId)
    .join("|");
  useEffect(() => {
    const wanted = machines.filter((machine) =>
      machine.online
      && !fetchedDefaultsRef.current.has(machine.machineId)
      && (machine.isLocal || machine.targetId != null));
    for (const machine of wanted) {
      fetchedDefaultsRef.current.add(machine.machineId);
      const key = rowKey(machine);
      // A machine that cannot say uses its own default when it clones.
      void readMachineDefaultParentDir(machine.targetId).then((value) => {
        if (!mountedRef.current || !value) return;
        setParentByMachine((current) => (current[key] || current[machine.machineId] ? current : { ...current, [key]: value }));
      });
    }
    // Keyed on the connected machines, not the list object: a snapshot tick
    // that changes nothing must not read again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onlineTargetsKey]);

  // Door 2 ("From GitHub"): never show machine checklists on Add Project.
  // Signed-in adds directly to the account; signed-out Desktop shows one local folder.
  const showMachineChecklist = opensCopy;
  const signedOutLocalClone = !opensCopy && !opensProjectTab && !webMode;
  const localMachine = machines.find((machine) => machine.isLocal) ?? null;
  const localMachineFolder = localMachine ? (folderOf(localMachine) ?? "") : "";

  // A ticked row that is not connected (awake per the account, or still
  // connecting) is connected before its clone starts.
  const cloneableTicked = showMachineChecklist
    ? machines.filter((machine) => {
        if (!isTicked(machine)) return false;
        const kind = rowState(machine).kind;
        return kind === "available" || kind === "connecting";
      })
    : [];
  const tickedNames = cloneableTicked.map(machineLabel);
  const openNowTarget = (() => {
    for (const machine of machines) {
      if (!machine.online) continue;
      const state = rowState(machine);
      if (state.kind === "existing") {
        const target = existingTarget(machine, state.copy);
        if (target) return target;
      }
      if (state.kind === "job" && state.job.status === "ready" && state.job.result) return state.job.result;
    }
    return null;
  })();

  const localNeedsFolder = showMachineChecklist
    ? cloneableTicked.some((machine) => machine.isLocal && !folderOf(machine))
    : signedOutLocalClone
      ? (!localMachineFolder.trim() && openNowTarget == null)
      : false;

  // The wait ends when its clone fails: the row shows why, and its folder
  // can change before Retry. The ready callback still opens a retried copy.
  const waitingOnMachine = waitingOnId ? machines.find((machine) => machine.machineId === waitingOnId) ?? null : null;
  const waiting = waitingOnId != null && jobByMachine.get(waitingOnId)?.status !== "failed";
  const busy = addingToAccount || waiting || connectingForAdd;
  const canAdd = Boolean(repoKey)
    && folderName.length > 0
    && !localNeedsFolder
    && !busy
    && (opensProjectTab
      || (signedOutLocalClone && (localMachine != null || openNowTarget != null))
      || cloneableTicked.length > 0
      || openNowTarget != null);
  // With nothing to clone and a copy already there, Add only opens it.
  const opensOnly = !opensProjectTab
    && !signedOutLocalClone
    && cloneableTicked.length === 0
    && openNowTarget != null;

  /** `notice` is said once the copy opens: the form closes with it, so the person keeps it. */
  const openTarget = async (target: CopyOpenTarget, notice?: () => void) => {
    setOpeningCopy(true);
    try {
      await onOpenProject(target);
    } catch (error) {
      const message = extractError(error);
      if (mountedRef.current) {
        setWaitingOnId(null);
        setOpeningCopy(false);
        setOpenError(message);
      } else {
        showToast({ tone: "error", title: "Couldn't open the project", message });
      }
      return;
    }
    notice?.();
    if (mountedRef.current) onClose();
  };

  /**
   * Says when a copy is there, once the form is closed: the tab already moves
   * to the first copy, so the notice is for the others (and Open moves the
   * tab to that one).
   */
  const noteWhenReady = (key: string, machineName: string, repoName: string) => {
    whenCopyJobReady(key, (target) => {
      if (mountedRef.current) return;
      showToast({
        id: `project-copy-ready:${key}`,
        tone: "success",
        title: `${repoName} is ready on ${machineName}`,
        actions: [
          {
            label: "Open",
            onClick: () => {
              void onOpenProject(target).catch((error: unknown) => {
                showToast({ tone: "error", title: "Couldn't open the project", message: extractError(error) });
              });
            },
          },
        ],
      });
    });
  };

  /**
   * No project tab to open: open a copy. The first ticked one once its clone
   * ends (what the line under the list promised), else one already there.
   */
  const openCopyFallback = (started: readonly CopyMachine[], thereNow: CopyOpenTarget | null, notice?: () => void) => {
    const first = started[0];
    if (first && repoKey) {
      setWaitingOnId(first.machineId);
      whenCopyJobReady(copyJobKey(repoKey, first.machineId), (target) => {
        if (!mountedRef.current) return;
        void openTarget(target, notice);
      });
      return;
    }
    if (thereNow) void openTarget(thereNow, notice);
  };

  const handleAdd = async () => {
    if (!repoKey || !canAdd) return;
    setOpenError(null);
    if (!showMachineChecklist && !signedOutLocalClone) {
      setSubmitted(true);
      const added = await addToAccount(repoUrl, { openTab: true });
      if (added === "added" || added === "closed" || !mountedRef.current) return;
      setSubmitted(false);
      return;
    }
    if (signedOutLocalClone) {
      if (openNowTarget) {
        setSubmitted(true);
        await openTarget(openNowTarget);
        return;
      }
      if (!localMachine) return;
      const parentDir = localMachineFolder.trim() || null;
      startCopyJob({
        repoKey,
        url: repoUrl,
        name: folderName,
        parentDir,
        displayName: folderName,
        machine: { machineId: localMachine.machineId, name: localMachine.name, targetId: localMachine.targetId },
      });
      noteWhenReady(copyJobKey(repoKey, localMachine.machineId), machineLabel(localMachine), folderName);
      setSubmitted(true);
      openCopyFallback([localMachine], null);
      return;
    }
    // The folders as chosen now, by the row the person ticked.
    let chosen = cloneableTicked.map((machine) => ({ machine, parentDir: folderOf(machine) ?? null }));
    // A copy that is there now: on a connected computer, or found on one this add connected.
    let thereNow = openNowTarget;
    // Computers not connected yet, and ones this form connected (whose
    // project list and folder may not have arrived yet).
    const connectedByForm = (machine: CopyMachine) =>
      machine.machineKey != null && connectStates[machine.machineKey]?.status === "connected";
    const unconnected = chosen.filter(({ machine }) => !machine.isLocal && (!machine.online || connectedByForm(machine)));
    if (unconnected.length > 0) {
      setConnectingForAdd(true);
      const connected = await Promise.all(unconnected.map(async ({ machine }) => {
        const done = machine.online ? machine : await connectRow(machine);
        return done ? { machine: done, ...(await readConnectedMachine(repoKey, done)) } : null;
      }));
      if (!mountedRef.current) return;
      setConnectingForAdd(false);
      // A computer that did not connect says why on its row, and nothing is
      // added yet: the person sees it before choosing again.
      if (connected.some((entry) => entry == null)) return;
      const byChosenId = new Map(unconnected.map(({ machine }, index) => [machine.machineId, connected[index]!] as const));
      chosen = chosen.flatMap((entry) => {
        const done = byChosenId.get(entry.machine.machineId);
        if (!done) return [entry];
        // Its project list had not arrived when the person chose it: a copy
        // already there is opened, not cloned over.
        if (done.copy) {
          thereNow ??= existingTarget(done.machine, done.copy);
          return [];
        }
        // Its folder was not known before it connected: its default now.
        return [{ machine: done.machine, parentDir: entry.parentDir ?? done.defaultParentDir }];
      });
    }
    const started = chosen.map(({ machine }) => machine);
    for (const { machine, parentDir } of chosen) {
      startCopyJob({
        repoKey,
        url: repoUrl,
        name: folderName,
        parentDir,
        displayName: folderName,
        machine: { machineId: machine.machineId, name: machine.name, targetId: machine.targetId },
      });
      noteWhenReady(copyJobKey(repoKey, machine.machineId), machineLabel(machine), folderName);
    }
    setTicked(new Set());
    setSubmitted(true);

    let notice: (() => void) | undefined;
    if (opensProjectTab) {
      const added = await addToAccount(repoUrl, {
        openTab: true,
        // Signed out: the copies still open, as before the account kept projects.
        quietIfNoAccount: started.length > 0 || thereNow != null,
        ...(started.length > 0 ? { successMessage: `Cloning on ${listNames(started.map(machineLabel))}.` } : {}),
      });
      // Added: the tab is open and the form closed. Closed: another account
      // signed in, so nothing of this add opens. Otherwise open a copy.
      if (added === "added" || added === "closed" || !mountedRef.current) return;
      if (added === "failed") {
        // A copy opens and the form, with its error banner, closes: the error goes with the person.
        const repoName = folderName;
        notice = () => showToast({
          tone: "warning",
          title: `Opened ${repoName}, but couldn't add it to your account`,
          message: "Add it again from Add project to see it on your other computers.",
        });
      }
    } else if (canAddToAccount && !knownSignedOut) {
      // The account lists the project too; the copy does not wait for it.
      void addToAccount(repoUrl, { openTab: false });
    }
    openCopyFallback(started, thereNow, notice);
  };

  const chooseLocalFolder = async (machine: CopyMachine) => {
    const choose = window.ade.project.chooseDirectory;
    if (typeof choose !== "function") return;
    try {
      const picked = await choose({
        title: "Choose where the copy goes",
        defaultPath: folderOf(machine) || undefined,
      });
      if (picked) setFolder(machine, picked);
    } catch (error) {
      // The picker closing with an error leaves the folder as it was.
      captureError(error, { fingerprint: ["add-project", "choose-folder"], level: "warning", handled: true });
    }
  };

  const outcomeLine = addOutcomeLine({
    repoChosen: Boolean(repoKey),
    submitted,
    waitingOn: waiting && waitingOnMachine ? machineLabel(waitingOnMachine) : null,
    localNeedsFolder,
    opensProjectTab,
    opensOnly,
    tickedNames,
  });
  // The add was handed off, or a clone still runs: the form only closes now.
  const handedOff = submitted || jobs.some((job) => job.status === "cloning");
  // Only what can still close the form: the account add, the wait for a
  // clone, a connect, a copy opening. A failed add leaves none of them.
  const addPending = busy || openingCopy;
  useEffect(() => {
    onBusyChange?.(addPending);
  }, [addPending, onBusyChange]);
  let addLabel = opensCopy ? "Add copy" : !showMachineChecklist && !onAdded ? "Open project" : "Add project";
  if (connectingForAdd) addLabel = "Connecting...";
  else if (addingToAccount) addLabel = onAdded ? "Adding..." : "Opening...";
  else if (waiting) addLabel = "Cloning...";
  else if (opensOnly) addLabel = "Open";

  return (
    <div className="ade-project-form">
      <RepoField value={urlInput} onChange={setUrlInput} valid={urlValid} />

      {!showMachineChecklist && !signedOutLocalClone ? (
        <p style={{ margin: 0, fontSize: 12, fontFamily: SANS_FONT, color: COLORS.textMuted }}>
          Available on your devices. Files download when you start work.
        </p>
      ) : signedOutLocalClone ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <CopyDestinationRow
            prefix="Folder"
            path={localMachineFolder ? (folderName ? joinMachinePath(localMachineFolder, folderName) : localMachineFolder) : "~/Projects"}
            loading={localMachine != null && !localMachineFolder && openNowTarget == null}
            disabled={busy}
            onChange={() => {
              if (localMachine) setSignedOutFolderPickerOpen(true);
            }}
          />
          {localMachine ? (
            <ProjectFolderPicker
              open={signedOutFolderPickerOpen}
              onOpenChange={setSignedOutFolderPickerOpen}
              machineName={localMachine.name}
              targetId={null}
              initialPath={localMachineFolder || "~"}
              childFolderName={folderName || null}
              onSelect={(selectedPath) => {
                setFolder(localMachine, selectedPath);
                setSignedOutFolderPickerOpen(false);
              }}
            />
          ) : null}
        </div>
      ) : machines.length === 0 ? (
        // No computer connected (or none at all): the project goes on the
        // account, and ADE Cloud makes its copy at the first chat.
        <p style={{ margin: 0, fontSize: 12, fontFamily: SANS_FONT, color: COLORS.textMuted }}>
          {BRAND.CLOUD_NAME} clones the repo on your first message.
        </p>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
            <span className="ade-project-label">Clone on</span>
            {opensProjectTab ? (
              <span style={{ fontSize: 11, fontFamily: SANS_FONT, color: COLORS.textMuted }}>Optional</span>
            ) : null}
          </div>
          <div
            role="group"
            aria-label="Computers to put a copy on"
            className="ade-project-destinations"
          >
            {machines.map((machine, index) => (
              <MachineRow
                key={machine.machineId}
                machine={machine}
                first={index === 0}
                state={rowState(machine)}
                ticked={isTicked(machine)}
                repoName={folderName}
                folder={folderOf(machine) ?? ""}
                editing={editingRowKey === rowKey(machine)}
                locked={busy}
                onToggle={(next) => {
                  setTick(machine, next);
                  // Choosing a computer that is not connected connects it now.
                  if (next && !machine.isLocal && !machine.online) void connectRow(machine);
                }}
                onEditFolder={() => {
                  if (machine.isLocal) {
                    void chooseLocalFolder(machine);
                    return;
                  }
                  setEditingRowKey((current) => (current === rowKey(machine) ? null : rowKey(machine)));
                }}
                onFolderChange={(value) => setFolder(machine, value)}
                onRetry={(job) => {
                  // The folder the row shows now, which the person may have changed after the failure.
                  const folder = folderOf(machine)?.trim();
                  setEditingRowKey((current) => (current === rowKey(machine) ? null : current));
                  retryCopyJob(job.key, folder ? { parentDir: folder } : {});
                }}
              />
            ))}
          </div>
          {outcomeLine ? (
            <span aria-live="polite" style={{ fontSize: 11.5, fontFamily: SANS_FONT, color: COLORS.textMuted }}>
              {outcomeLine}
            </span>
          ) : null}
        </div>
      )}

      {accountError ? (
        <Banner
          layout="inline"
          model={{
            id: "add-project-account",
            tone: "error",
            title: `Couldn't add ${folderName || "the project"} to your account`,
            detail: accountError,
            report: { surface: "add-project", code: "account_add_failed", technicalDetail: accountError },
            actions: opensProjectTab
              ? [{ label: "Try again", onClick: () => void addToAccount(repoUrl, { openTab: true }) }]
              : [],
          }}
        />
      ) : null}

      {openError ? (
        <Banner
          layout="inline"
          model={{
            id: "add-project-open",
            tone: "error",
            title: "Couldn't open the project",
            detail: openError,
            report: { surface: "add-project", code: "open_failed", technicalDetail: openError },
          }}
        />
      ) : null}

      <div className="ade-project-actions">
        <button
          type="button"
          className="kit-btn"
          onClick={handedOff ? onClose : onCancel}
        >
          {handedOff ? "Close" : "Cancel"}
        </button>
        <button
          type="button"
          className="kit-btn ade-project-primary"
          disabled={!canAdd}
          onClick={() => void handleAdd()}
        >
          {addLabel}
        </button>
      </div>
    </div>
  );
}

function MachineRow({
  machine,
  first,
  state,
  ticked,
  repoName,
  folder,
  editing,
  locked,
  onToggle,
  onEditFolder,
  onFolderChange,
  onRetry,
}: {
  machine: CopyMachine;
  first: boolean;
  state: RowState;
  ticked: boolean;
  /** The folder the copy gets, once a repository is chosen; "" before. */
  repoName: string;
  /** The parent folder on that machine; "" while it is not known. */
  folder: string;
  editing: boolean;
  /** The add is running: the ticks and folders stay as they are. */
  locked: boolean;
  onToggle: (next: boolean) => void;
  onEditFolder: () => void;
  onFolderChange: (value: string) => void;
  onRetry: (job: CopyJob) => void;
}) {
  const glyph = (node: React.ReactNode) => (
    <span aria-hidden style={{ width: 16, display: "inline-flex", justifyContent: "center", flexShrink: 0 }}>{node}</span>
  );
  // Where the copy goes: the full path once the repository is known.
  const destination = folder ? (repoName ? joinMachinePath(folder, repoName) : folder) : "";
  const changeFolderButton = (
    <button
      type="button"
      className="kit-btn kit-btn-ghost"
      data-size="sm"
      aria-label={`Change folder on ${machine.name}`}
      aria-expanded={machine.isLocal ? undefined : editing}
      disabled={locked}
      onClick={(event) => {
        // Inside the row's label: the click changes the folder, not the tick.
        event.preventDefault();
        onEditFolder();
      }}
      style={{ flexShrink: 0 }}
    >
      Change…
    </button>
  );

  let lead: React.ReactNode;
  let detail: React.ReactNode;
  let trailing: React.ReactNode = null;
  switch (state.kind) {
    case "job": {
      const { job } = state;
      const where = job.parentDir && job.name ? joinMachinePath(job.parentDir, job.name) : destination;
      if (job.status !== "failed") {
        const cloning = job.status === "cloning";
        lead = glyph(cloning
          ? <CircleNotch size={13} weight="bold" className="animate-spin" />
          : <CheckCircle size={16} weight="fill" className="ade-project-ok" />);
        detail = (
          <span className="ade-project-detail" title={where || undefined}>
            {cloning ? "Cloning…" : "Ready"}
            {where ? <span className="font-mono"> {where}</span> : null}
          </span>
        );
      } else {
        lead = glyph(<XCircle size={14} weight="fill" color={COLORS.danger} />);
        detail = (
          <span className="ade-project-detail" style={{ color: COLORS.danger }} title={job.failure?.detail}>
            {job.failure?.reason ?? "Couldn't add the copy"}
            {folder.trim() && folder.trim() !== (job.parentDir ?? "") ? ` · Retry uses ${folder.trim()}` : null}
          </span>
        );
        // A retry calls the machine, so it waits until the machine is
        // connected again: only choosing a computer connects it. The folder
        // can change first (a folder that does not exist, no access).
        trailing = machine.online ? (
          <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
            {changeFolderButton}
            <button
              type="button"
              className="kit-btn"
              data-size="sm"
              aria-label={`Retry on ${machine.name}`}
              onClick={() => onRetry(job)}
            >
              Retry
            </button>
          </span>
        ) : null;
      }
      break;
    }
    case "connecting":
      lead = glyph(<CircleNotch size={13} weight="bold" className="animate-spin" />);
      detail = <span className="ade-project-detail">Connecting…</span>;
      break;
    case "existing":
      lead = glyph(<CheckCircle size={14} weight="regular" color={COLORS.textMuted} />);
      detail = (
        <span className="ade-project-detail" title={state.copy.rootPath}>
          Already here <span className="font-mono">{state.copy.rootPath}</span>
        </span>
      );
      break;
    case "available":
      lead = (
        <input
          type="checkbox"
          checked={ticked}
          disabled={locked}
          aria-label={`Put a copy on ${machine.name}`}
          onChange={(event) => onToggle(event.target.checked)}
          className="ade-project-tick"
        />
      );
      detail = state.connectError ? (
        <span className="ade-project-detail" style={{ color: COLORS.danger }} title={state.connectError}>
          {state.connectError}
        </span>
      ) : (
        <span className="ade-project-detail font-mono" title={destination || undefined}>
          {destination || "Default folder"}
        </span>
      );
      trailing = changeFolderButton;
      break;
  }

  const MachineIcon = machine.isLocal ? Desktop : HardDrives;
  const online = machine.online || machine.accountOnline;
  const name = (
    <span className="ade-project-machine-name">
      <span
        className="ade-project-well"
        data-tone={machine.isLocal ? "local" : "remote"}
        data-online={online ? "true" : "false"}
        role="img"
        aria-label={machine.online ? "Connected" : online ? "Online" : "Not connected"}
      >
        <MachineIcon size={17} weight="duotone" aria-hidden />
      </span>
      <span className="truncate" title={machine.name}>{machine.name}</span>
    </span>
  );
  // A row that can be ticked is one label: a click anywhere on it ticks it.
  const row = state.kind === "available" ? (
    <label className="kit-row ade-project-machine" style={{ cursor: locked ? "default" : "pointer" }}>
      {lead}
      {name}
      {detail}
      {trailing}
    </label>
  ) : (
    <div className="ade-project-machine" aria-live={state.kind === "job" || state.kind === "connecting" ? "polite" : undefined}>
      {lead}
      {name}
      {detail}
      {trailing}
    </div>
  );

  return (
    <div style={{ borderTop: first ? "none" : `1px solid ${COLORS.border}` }}>
      {row}
      {editing && (state.kind === "available" || (state.kind === "job" && state.job.status === "failed")) && !machine.isLocal ? (
        <div style={{ padding: "0 12px 10px 38px" }}>
          <input
            type="text"
            value={folder}
            autoFocus
            aria-label={`Folder on ${machine.name}`}
            placeholder={`Folder on ${machine.name}`}
            onChange={(event) => onFolderChange(event.target.value)}
            className="ade-project-input font-mono"
          />
        </div>
      ) : null}
    </div>
  );
}
