import { useEffect, useMemo, useRef, useState } from "react";
import { BRAND } from "../../../../shared/brand";
import { cloudWorkLanesFromBackups, type CloudLaneWorkLane } from "../../../../shared/cloudLaneLife";
import type { OpenProjectBinding, PrSummary, TerminalSessionSummary } from "../../../../shared/types";
import { ipcErrorMessage } from "../../../lib/format";
import { sameRepositoryNow } from "../../../state/accountProjectListStore";
import { useActiveRepositoryReader } from "../../../state/repositoryScope";
import { cloudLaneUndoKept, cloudLaneWorkState } from "../../cloudLane/cloudLaneActions";
import { useLanePrsByLaneId } from "../../terminals/useLanePrs";
import { originUrlForBinding } from "../laneMachines";

/**
 * What a lane's delete does, one set of rules for every place that deletes a
 * lane: the lane menus, a batch, Delete Lead, Settings and the limit card. A
 * lane on this computer, on another one and on DAEX Cloud get the same choices
 * with the same defaults; a choice that can't apply stays in view and says why.
 *
 * `useLaneDelete` holds the choices, what each lane has that is nowhere else,
 * and the ticks. Call it in the component that owns the dialog's open flag: a
 * dialog's body is dropped while its page is parked.
 */

export type LaneDeleteChoice = "localBranch" | "githubBranch" | "keepChats";
export type LaneDeleteChoices = Record<LaneDeleteChoice, boolean>;

const DEFAULT_CHOICES: LaneDeleteChoices = { localBranch: true, githubBranch: false, keepChats: false };

export type LaneDeletePlace =
  /** A lane in a folder on a person's computer. `archived`: it goes only while it still is. */
  | { kind: "local"; pin: OpenProjectBinding | null; archived?: boolean }
  /** A lane on DAEX Cloud. `hasLane` false: a computer with no lane on it. `borrowed`: a chat borrowed it, so it has no lane and no chats of its own. `onlyChats`: the chats a move took with it. `pin`: the list its row is on. */
  | { kind: "cloud"; instanceId: string; hasLane: boolean; borrowed?: boolean; pin?: OpenProjectBinding | null; onlyChats?: readonly string[] }
  /** A DAEX Cloud lane whose computer is gone already. `remove` deletes what is left of it. `kept` false: only its chats are left. */
  | { kind: "gone"; kept: boolean; remove: () => Promise<LaneRemains> }
  /** A place that stays, such as the main checkout: only these chats go. `remove` deletes them, or lets go of them. */
  | { kind: "chats"; remove: (keepChats: boolean) => Promise<void>; cantKeep?: string };

/** What the delete of a lane with no computer left behind, or null when all of it went. */
export type LaneRemains = { stays: string | null };

/** One chat listed under a lane in Delete Lead. Individual ticks appear only when `onChange` is provided. */
export type LeadLaneChat = {
  session: TerminalSessionSummary;
  role: "lead" | "crew" | "other";
  checked: boolean;
  isNew?: boolean;
  done?: boolean;
  onChange?: (checked: boolean) => void;
};

/** Lead-only row details rendered inside the shared `LaneDeleteForm`. */
export type LeadLaneDetails = {
  own: boolean;
  mark?: { emoji?: string | null; icon?: string | null; color: string | null };
  computer?: string;
  still?: boolean;
  error?: string;
  done?: boolean;
  chats: readonly LeadLaneChat[];
};

export type LaneDeleteTarget = {
  /** Its row's key: two computers can hold the same lane id. */
  key: string;
  laneId: string;
  laneName: string;
  branchRef: string | null;
  place: LaneDeletePlace;
  /** The computer it is on, when that isn't plain. */
  machineName?: string | null;
  /** The repository of a DAEX Cloud lane: only a copy of the same one may delete its branch. */
  origin?: string | null;
  /** One line under its name, such as the chats a Lead has in it. */
  detail?: string | null;
  /** Chats of it that this window can't name, said while they go with it. */
  unseenChats?: string | null;
  /** Something else uses it: it is named and not ticked. `undefined` while that is read. */
  usedBy: string | null | undefined;
  /** Lets go of its chats when they are kept: they no longer belong to the Lead that goes. */
  releaseChats?: () => Promise<void>;
  /** Its tick can't be changed, and why. */
  fixed?: { ticked: boolean; why: string };
  /** Runs immediately before each destructive attempt (including a Cloud retry without a copy); throw to abort on change. */
  beforeDelete?: () => Promise<void>;
  /** Maximum session roster confirmed for a protected whole-lane Delete Lead request. */
  expectedSessionIds?: string[];
  /** Delete Lead row presentation: groups, mark, computer, failure/done state, and named chats. */
  leadDetails?: LeadLaneDetails;
};

/** What a lane holds that is nowhere else, as its own check read it. */
export type LaneDeleteWork = {
  lines: readonly CloudLaneWorkLane[];
  /** It couldn't be checked, so there may be work. */
  unchecked: boolean;
  message: string | null;
  /** DAEX keeps a copy of the work for 30 days. */
  copyKept: boolean;
  githubBranch: boolean | null;
  /** Exact local branch when the opener (for example History) could not read one. */
  checkedBranchRef?: string | null;
  canKeepChats: boolean;
  /** This DAEX can bind a GitHub branch delete to the lane's own remote branch. */
  canBindBranch?: boolean;
  /** This DAEX accepts checkedLeadLaneId and enforces expectedSessionIds on delete. */
  canBindSessions?: boolean;
  /** Chats and terminals the delete stops. */
  running: number;
  readAt: number;
  /** Commits only its folder holds: they are lost even when its branch stays. */
  folderOnlyCommits?: number;
  /** The rest a sleeping computer's saved work is from: it goes only while it still rests from it. */
  restedAt?: number;
  /** Its computer sleeps and only a wake could check it. A delete never wakes one to look, so another check says the same. */
  asleep?: boolean;
};

const UNKNOWN_WORK: Omit<LaneDeleteWork, "readAt"> = {
  lines: [],
  unchecked: true,
  message: null,
  copyKept: true,
  githubBranch: null,
  canKeepChats: false,
  canBindBranch: false,
  canBindSessions: false,
  running: 0,
};

async function readLocalWork(target: LaneDeleteTarget, pin: OpenProjectBinding | null): Promise<Omit<LaneDeleteWork, "readAt">> {
  if (!pin) return { ...UNKNOWN_WORK, message: "Its computer isn't connected." };
  const risk = await window.ade.lanes.getDeleteRisk({ laneId: target.laneId }, pin);
  const ahead = risk.unpushedCommitCount || (risk.hasUnpushedCommits ? 1 : 0);
  return {
    lines: risk.dirty || ahead ? [{
      kind: "lane",
      laneId: target.laneId,
      laneName: target.laneName,
      branchRef: risk.branchRef ?? "",
      primary: false,
      dirty: risk.dirty,
      ahead,
      ...(risk.changedFileCount ? { files: risk.changedFileCount } : {}),
      state: "unpushed",
      reason: risk.unpushedUnchecked ? "github_unreachable" : null,
    }] : [],
    unchecked: false,
    message: null,
    copyKept: true,
    githubBranch: risk.remoteBranchExists,
    checkedBranchRef: risk.branchRef,
    // Keeping chats needs a host that understands the protected delete request.
    canKeepChats: risk.canKeepChats === true && risk.canBindBranch === true,
    canBindBranch: risk.canBindBranch === true,
    canBindSessions: risk.canBindSessions === true,
    running: risk.activeChatCount + risk.activePtyCount,
    ...(risk.folderOnlyCommitCount ? { folderOnlyCommits: risk.folderOnlyCommitCount } : {}),
  };
}

async function readCloudWork(instanceId: string, hasLane: boolean): Promise<Omit<LaneDeleteWork, "readAt">> {
  const [work, undo] = await Promise.all([
    cloudLaneWorkState(instanceId),
    // Only a lane has the undo: a computer with none keeps no copy.
    hasLane ? cloudLaneUndoKept() : false,
  ]);
  return {
    lines: work.unpushedLanes,
    unchecked: work.unpushed == null || (work.unpushed && work.unpushedLanes.length === 0),
    message: work.message,
    copyKept: undo,
    githubBranch: null,
    canKeepChats: true,
    running: 0,
    ...(work.restedAt != null ? { restedAt: work.restedAt } : {}),
    ...(work.canWakeToCheck || work.macAtRest ? { asleep: true } : {}),
  };
}

async function readRemainingWork(laneId: string, kept: boolean): Promise<Omit<LaneDeleteWork, "readAt">> {
  // Its saved work, when it has any, stays in Settings.
  if (!kept) return { ...UNKNOWN_WORK, unchecked: false };
  const readBackups = window.ade.cloud?.laneBackups;
  // Not read is not "nothing saved".
  if (!readBackups) throw new Error(`Update ${BRAND.NAME} to see its saved work.`);
  const [backups, undo] = await Promise.all([readBackups(null), cloudLaneUndoKept()]);
  return {
    ...UNKNOWN_WORK,
    unchecked: false,
    lines: cloudWorkLanesFromBackups(backups.filter((backup) => backup.laneId === laneId)),
    copyKept: undo,
  };
}

/** Reads what a lane has that is nowhere else. A check that fails says so: the person is asked as if there were work. */
export async function readLaneDeleteWork(target: LaneDeleteTarget, options?: { throwOnReadError?: boolean }): Promise<LaneDeleteWork> {
  const { place } = target;
  try {
    const work = place.kind === "local"
      ? await readLocalWork(target, place.pin)
      : place.kind === "cloud"
        ? place.borrowed ? { ...UNKNOWN_WORK, unchecked: false } : await readCloudWork(place.instanceId, place.hasLane)
        : place.kind === "gone"
          ? await readRemainingWork(target.laneId, place.kept)
          : { ...UNKNOWN_WORK, unchecked: false, canKeepChats: true };
    return { ...work, readAt: Date.now() };
  } catch (error) {
    // Preserve a transport failure for the remote retry loop. A preview can
    // instead show an unchecked row with a readable reason.
    if (options?.throwOnReadError) throw error;
    console.warn("[lanes] checking a lane's work before its delete failed", error);
    return {
      ...UNKNOWN_WORK,
      copyKept: place.kind === "local" || await cloudLaneUndoKept(),
      message: ipcErrorMessage(error) || null,
      canKeepChats: place.kind === "cloud",
      readAt: Date.now(),
    };
  }
}

/** The work that goes for good with these choices: commits on a branch that stays are not lost. */
export function laneDeleteLoss(target: LaneDeleteTarget, work: LaneDeleteWork, choices: LaneDeleteChoices): readonly CloudLaneWorkLane[] {
  if (target.place.kind !== "local" || choices.localBranch) return work.lines;
  const ahead = work.folderOnlyCommits ?? 0;
  return work.lines.flatMap((line) => (line.dirty || ahead ? [{ ...line, ahead, reason: null }] : []));
}

/** A choice of one lane: whether it is on, and why the person can't change it. */
export type LaneDeleteChoiceState = { on: boolean; fixed: string | null };

export function laneDeleteChoiceState(
  target: LaneDeleteTarget,
  work: LaneDeleteWork | null,
  choice: LaneDeleteChoice,
  wanted: boolean,
  repository: string | null,
): LaneDeleteChoiceState {
  const { place } = target;
  switch (choice) {
    case "localBranch":
      if (place.kind === "chats") return { on: false, fixed: "It stays." };
      return place.kind === "local" ? { on: wanted, fixed: null } : { on: true, fixed: `On ${BRAND.CLOUD_NAME} it goes with the lane.` };
    case "githubBranch":
      if (place.kind === "chats") return { on: false, fixed: "It stays." };
      if (!target.branchRef) return { on: false, fixed: `${BRAND.NAME} doesn't know its branch.` };
      if (work?.githubBranch === false) return { on: false, fixed: "Not on GitHub." };
      if (place.kind === "local" && work?.canBindBranch !== true) {
        return {
          on: false,
          fixed: !work
            ? "Checking whether its GitHub branch can be deleted."
            : work.unchecked
              ? "Couldn't check whether its GitHub branch can be deleted."
              : `Update ${BRAND.NAME} on that computer to delete its GitHub branch.`,
        };
      }
      if (place.kind !== "local" && !sameRepositoryNow(target.origin, repository)) {
        return { on: false, fixed: "Open the lane's project first." };
      }
      return { on: wanted, fixed: null };
    case "keepChats":
      if (place.kind === "chats" && place.cantKeep) return { on: false, fixed: place.cantKeep };
      if (place.kind === "cloud" && place.borrowed) return { on: false, fixed: "The chat that borrowed it stays." };
      if (place.kind === "cloud" && place.onlyChats) return { on: true, fixed: "The chats that moved go. Any others stay." };
      if (place.kind === "gone") return { on: false, fixed: "Its computer is gone, so its chats go too." };
      if (place.kind === "local" && work?.canKeepChats !== true) {
        return {
          on: false,
          fixed: !work
            ? "Checking whether chats can be kept."
            : work.unchecked
              ? "Couldn't check whether that computer can keep chats."
              : `Update ${BRAND.NAME} on that computer to keep them.`,
        };
      }
      return { on: wanted, fixed: null };
  }
}

export function branchName(ref: string | null): string {
  return (ref ?? "").trim().replace(/^refs\/heads\//, "").replace(/^origin\//, "");
}

/** The open pull requests a branch's delete closes. */
function openPrsOf(target: LaneDeleteTarget, prs: readonly PrSummary[]): readonly PrSummary[] {
  const branch = branchName(target.branchRef);
  const byNumber = new Map<number, PrSummary>();
  for (const pr of prs) {
    if (pr.state !== "open" && pr.state !== "draft") continue;
    if (branch ? branchName(pr.headBranch) === branch : pr.laneId === target.laneId) byNumber.set(pr.githubPrNumber, pr);
  }
  return [...byNumber.values()];
}

export type LaneDeleteRow = {
  target: LaneDeleteTarget;
  ticked: boolean;
  /** Null while it is read. */
  work: LaneDeleteWork | null;
  choices: Record<LaneDeleteChoice, LaneDeleteChoiceState>;
  /** Its choices are frozen apart from the shared ones until explicitly reset. */
  own: boolean;
  /** Keep the chats was requested, but this local lane's check didn't prove it can keep them. */
  keepChatsUnavailable: boolean;
  loss: readonly CloudLaneWorkLane[];
  /** Something of it may be lost: work that is nowhere else, or a check that failed. */
  atRisk: boolean;
  openPrs: readonly PrSummary[];
};

/** One lane to delete, with everything already decided. */
export type LaneDeletePick = {
  target: LaneDeleteTarget;
  choices: LaneDeleteChoices;
  work: LaneDeleteWork;
  /** The person saw what only this lane has, and lets it go. */
  takeWork: boolean;
  /** The copy of the repository that deletes a DAEX Cloud lane's branch on GitHub. */
  repositoryPin: OpenProjectBinding | null;
};

export type LaneDeletePlan = {
  rows: readonly LaneDeleteRow[];
  picked: readonly LaneDeleteRow[];
  shared: LaneDeleteChoices;
  setChoice: (choice: LaneDeleteChoice, on: boolean, key?: string) => void;
  resetLane: (key: string) => void;
  setTicked: (key: string, on: boolean) => void;
  takeWork: boolean;
  setTakeWork: (on: boolean) => void;
  checkAgain: (key: string) => void;
  /** Why it can't start yet, or null. */
  blocked: string | null;
  checking: boolean;
  picks: () => LaneDeletePick[];
};

/** Reads at a time: a batch of twenty lanes doesn't start twenty git checks at once. */
const READS_AT_ONCE = 4;

/** Process-wide monotonic token so a slow read from before a close/reopen never collides with a new read. */
let nextLaneDeleteReadToken = 0;

export function laneDeleteTargetSignature(target: LaneDeleteTarget): string {
  const { place } = target;
  const pinSig = (pin: OpenProjectBinding | null | undefined) => (pin
    ? `${pin.kind}:${pin.key}:${pin.kind === "remote" ? `${pin.targetId}:${pin.projectId}` : pin.rootPath}`
    : "");
  const placeSig = place.kind === "local"
    ? `local\0${pinSig(place.pin)}\0${place.archived ? "1" : "0"}`
    : place.kind === "cloud"
      ? `cloud\0${place.instanceId}\0${place.hasLane ? "1" : "0"}\0${place.borrowed ? "1" : "0"}\0${pinSig(place.pin)}\0${place.onlyChats?.join("\x1f") ?? ""}`
      : place.kind === "gone"
        ? `gone\0${place.kept ? "1" : "0"}`
        : `chats\0${place.cantKeep ?? ""}`;
  return `${target.key}\0${target.laneId}\0${target.branchRef ?? ""}\0${target.origin ?? ""}\0${placeSig}`;
}

export function createLaneDeleteWorkController({
  reader = readLaneDeleteWork,
  onAnswer,
  onDrop,
  onClear,
}: {
  reader?: (target: LaneDeleteTarget) => Promise<LaneDeleteWork>;
  onAnswer: (key: string, answer: LaneDeleteWork) => void;
  onDrop: (keys: readonly string[]) => void;
  onClear: () => void;
}) {
  const reads = new Map<string, { token: number; signature: string }>();
  const queue: Array<{ current: () => boolean; run: () => Promise<void> }> = [];
  let runState = { running: 0 };
  let isActive = false;

  const next = (session = runState) => {
    while (queue.length && !queue[0]!.current()) queue.shift();
    if (session !== runState || session.running >= READS_AT_ONCE) return;
    const item = queue.shift();
    if (!item) return;
    session.running += 1;
    void item.run().finally(() => {
      session.running -= 1;
      next(session);
    });
  };

  const startRead = (target: LaneDeleteTarget, signature: string) => {
    const token = ++nextLaneDeleteReadToken;
    reads.set(target.key, { token, signature });
    const current = () => {
      if (!isActive) return false;
      const entry = reads.get(target.key);
      return entry != null && entry.token === token && entry.signature === signature;
    };
    queue.push({
      current,
      run: async () => {
        if (!current()) return;
        const answer = await reader(target);
        if (current()) onAnswer(target.key, answer);
      },
    });
    next();
  };

  return {
    sync: (targets: readonly LaneDeleteTarget[], active: boolean) => {
      if (!active) {
        isActive = false;
        reads.clear();
        queue.length = 0;
        runState = { running: 0 };
        onClear();
        return;
      }
      isActive = true;
      const nextSignatures = new Map<string, string>();
      for (const target of targets) nextSignatures.set(target.key, laneDeleteTargetSignature(target));
      const stale: string[] = [];
      for (const [key, entry] of [...reads.entries()]) {
        if (nextSignatures.get(key) !== entry.signature) {
          reads.delete(key);
          stale.push(key);
        }
      }
      if (stale.length) onDrop(stale);
      for (const target of targets) {
        const signature = nextSignatures.get(target.key)!;
        if (reads.get(target.key)?.signature !== signature) startRead(target, signature);
      }
    },
    checkAgain: (target: LaneDeleteTarget) => {
      if (!isActive) return;
      const signature = laneDeleteTargetSignature(target);
      onDrop([target.key]);
      startRead(target, signature);
    },
    dispose: () => {
      isActive = false;
      reads.clear();
      queue.length = 0;
      runState = { running: 0 };
    },
  };
}

function useLaneDeleteWork(targets: readonly LaneDeleteTarget[], active: boolean) {
  const [work, setWork] = useState<Readonly<Record<string, LaneDeleteWork>>>({});
  const controllerRef = useRef<ReturnType<typeof createLaneDeleteWorkController> | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createLaneDeleteWorkController({
      onAnswer: (key, answer) => setWork((known) => ({ ...known, [key]: answer })),
      onDrop: (keys) => setWork((known) => {
        let changed = false;
        const nextWork: Record<string, LaneDeleteWork> = { ...known };
        for (const key of keys) {
          if (key in nextWork) {
            delete nextWork[key];
            changed = true;
          }
        }
        return changed ? nextWork : known;
      }),
      onClear: () => setWork({}),
    });
  }
  const signatures = active ? targets.map(laneDeleteTargetSignature).join("\n") : "";
  useEffect(() => {
    controllerRef.current?.sync(targets, active);
    // `targets` is rebuilt on each render; `signatures` says when the lanes or their identities changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, signatures]);
  useEffect(() => () => { controllerRef.current?.dispose(); }, []);
  return {
    work,
    checkAgain: (target: LaneDeleteTarget) => controllerRef.current?.checkAgain(target),
  };
}

type Ticks = Readonly<Record<string, boolean>>;
type OwnChoices = Readonly<Record<string, LaneDeleteChoices>>;

export type LaneDeleteChoiceStateMap = {
  shared: LaneDeleteChoices;
  own: OwnChoices;
};

/**
 * Updates shared choices or freezes all three choices for one customized lane.
 * Shared edits never leak into a customized lane until the person explicitly resets it.
 */
export function applyLaneDeleteChoice(
  state: LaneDeleteChoiceStateMap,
  choice: LaneDeleteChoice,
  on: boolean,
  key?: string,
  baseChoices?: LaneDeleteChoices,
): LaneDeleteChoiceStateMap {
  if (!key) {
    return { shared: { ...state.shared, [choice]: on }, own: state.own };
  }
  const base = state.own[key] ?? baseChoices ?? state.shared;
  return {
    shared: state.shared,
    own: { ...state.own, [key]: { ...base, [choice]: on } },
  };
}

export function resetLaneDeleteChoice(state: LaneDeleteChoiceStateMap, key: string): LaneDeleteChoiceStateMap {
  if (!(key in state.own)) return state;
  const { [key]: _own, ...others } = state.own;
  return { shared: state.shared, own: others };
}

/** What a tick on "delete this work too" covers: more work found later needs a new one. */
function lossKeys(rows: readonly LaneDeleteRow[]): string[] {
  return rows.flatMap((row) => (row.atRisk
    ? row.loss.length
      ? row.loss.map((line) => `${row.target.key}\n${line.laneId}\n${line.dirty}\n${line.files ?? ""}\n${line.ahead}`)
      : [row.target.key]
    : []));
}

export function useLaneDelete({ targets, active, initial, mayBeEmpty = false }: {
  targets: readonly LaneDeleteTarget[];
  active: boolean;
  /** Choices the caller already asked for. */
  initial?: Partial<LaneDeleteChoices>;
  /** Something else goes with the lanes, so no lane has to be ticked. */
  mayBeEmpty?: boolean;
}): LaneDeletePlan {
  const [choiceStateMap, setChoiceStateMap] = useState<LaneDeleteChoiceStateMap>(() => ({
    shared: { ...DEFAULT_CHOICES, ...initial },
    own: {},
  }));
  const { shared, own } = choiceStateMap;
  const [ticks, setTicks] = useState<Ticks>({});
  const [covered, setCovered] = useState<ReadonlySet<string>>(new Set());
  /** The order of the list once the person touched it: rows don't move under the pointer. */
  const [heldOrder, setHeldOrder] = useState<readonly string[] | null>(null);
  const { work, checkAgain } = useLaneDeleteWork(targets, active);
  const repositoryPin = useActiveRepositoryReader(active);
  const repository = originUrlForBinding(repositoryPin);
  const prsByLane = useLanePrsByLaneId();
  const prs = useMemo(() => (active ? [...prsByLane.values()].flat() : []), [active, prsByLane]);

  useEffect(() => {
    if (active) return;
    setChoiceStateMap({ shared: { ...DEFAULT_CHOICES, ...initial }, own: {} });
    setTicks({});
    setCovered(new Set());
    setHeldOrder(null);
    // Only a close resets it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  const unordered = targets.map((original): LaneDeleteRow => {
    const known = work[original.key] ?? null;
    // Fill a missing branch before showing the choices. Never replace one already named.
    const target = original.place.kind === "local" && original.branchRef == null && known?.checkedBranchRef != null
      ? { ...original, branchRef: known.checkedBranchRef }
      : original;
    const wanted = own[target.key] ?? shared;
    const state = (choice: LaneDeleteChoice) => laneDeleteChoiceState(target, known, choice, wanted[choice], repository);
    const choices = { localBranch: state("localBranch"), githubBranch: state("githubBranch"), keepChats: state("keepChats") };
    const loss = known ? laneDeleteLoss(target, known, { ...wanted, localBranch: choices.localBranch.on }) : [];
    return {
      target,
      ticked: target.fixed?.ticked ?? ticks[target.key] ?? target.usedBy === null,
      work: known,
      choices,
      own: own[target.key] != null,
      keepChatsUnavailable: target.place.kind === "local" && wanted.keepChats && known != null && known.canKeepChats !== true,
      loss,
      atRisk: known != null && (known.unchecked || loss.length > 0),
      openPrs: openPrsOf(target, prs),
    };
  });
  const place = (row: LaneDeleteRow): number => {
    const held = heldOrder?.indexOf(row.target.key) ?? -1;
    if (held >= 0) return held;
    return (heldOrder?.length ?? 0) + (row.atRisk ? 0 : row.target.place.kind === "chats" ? 2 : 1);
  };
  const rows = [...unordered].sort((a, b) => place(a) - place(b));
  const picked = rows.filter((row) => row.ticked);
  const atRisk = lossKeys(picked);
  const takeWork = atRisk.length > 0 && atRisk.every((key) => covered.has(key));
  const blockedKeep = picked.filter((row) => row.keepChatsUnavailable);
  const blockedSessions = picked.filter(
    (row) => row.target.place.kind === "local"
      && row.target.expectedSessionIds !== undefined
      && row.work != null
      && (row.work.canBindSessions !== true || row.work.canBindBranch !== true),
  );
  const blockedSessionsText = (() => {
    if (!blockedSessions.length) return null;
    const outdated = blockedSessions.filter((row) => !row.work?.unchecked);
    if (outdated.length === 1) {
      const { target } = outdated[0]!;
      const rawPlace = target.leadDetails?.computer ?? target.machineName ?? "";
      const place = !rawPlace ? "that computer" : rawPlace === "This computer" ? "this computer" : rawPlace;
      return `Update ${BRAND.NAME} on ${place} to delete ${target.laneName}.`;
    }
    if (outdated.length > 1) {
      return `Update ${BRAND.NAME} on older computers to delete ${outdated.length} lanes.`;
    }
    return blockedSessions.length === 1
      ? `Couldn't confirm chats on ${blockedSessions[0]!.target.laneName}.`
      : `Couldn't confirm chats on ${blockedSessions.length} lanes.`;
  })();
  const checking = picked.some((row) => row.work == null) || rows.some((row) => row.target.usedBy === undefined && !row.target.fixed);
  const holdOrder = () => setHeldOrder((held) => held ?? rows.map((row) => row.target.key));

  return {
    rows,
    picked,
    shared,
    setChoice: (choice, on, key) => {
      holdOrder();
      const row = key ? rows.find((entry) => entry.target.key === key) : undefined;
      const baseChoices = row
        ? {
          localBranch: row.choices.localBranch.on,
          githubBranch: row.choices.githubBranch.on,
          keepChats: row.choices.keepChats.on || (row.target.place.kind === "local" && (own[row.target.key] ?? shared).keepChats),
        }
        : undefined;
      setChoiceStateMap((current) => applyLaneDeleteChoice(current, choice, on, key, baseChoices));
    },
    resetLane: (key) => setChoiceStateMap((current) => resetLaneDeleteChoice(current, key)),
    setTicked: (key, on) => {
      holdOrder();
      setTicks((all) => ({ ...all, [key]: on }));
    },
    takeWork,
    setTakeWork: (on) => setCovered(new Set(on ? atRisk : [])),
    checkAgain: (key) => {
      const target = targets.find((entry) => entry.key === key);
      if (!target) return;
      setCovered((prev) => {
        const next = [...prev].filter((entry) => entry !== key && !entry.startsWith(`${key}\n`));
        return next.length === prev.size ? prev : new Set(next);
      });
      checkAgain(target);
    },
    checking,
    blocked: checking
      ? "Checking for work that is only here…"
      : picked.length === 0 && !mayBeEmpty
        ? "Tick a lane to delete"
        : blockedSessionsText != null
          ? blockedSessionsText
          : blockedKeep.length > 0
            ? blockedKeep.length === 1
              ? `Can't confirm keeping chats for ${blockedKeep[0]!.target.laneName}`
              : `Can't confirm keeping chats for ${blockedKeep.length} lanes`
            : atRisk.length > 0 && !takeWork
              ? "Tick the box above to delete this work too"
              : null,
    picks: () => (blockedKeep.length > 0 || blockedSessions.length > 0 ? [] : picked.flatMap((row) => (row.work ? [{
      target: row.target,
      choices: { localBranch: row.choices.localBranch.on, githubBranch: row.choices.githubBranch.on, keepChats: row.choices.keepChats.on },
      work: row.work,
      takeWork: row.atRisk && takeWork,
      repositoryPin,
    }] : []))),
  };
}
