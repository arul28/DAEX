import { useEffect, useMemo, useRef, useState } from "react";
import { BRAND } from "../../../../shared/brand";
import { cloudWorkLanesFromBackups, type CloudLaneWorkLane } from "../../../../shared/cloudLaneLife";
import type { OpenProjectBinding, PrSummary } from "../../../../shared/types";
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
  canKeepChats: boolean;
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
    canKeepChats: risk.canKeepChats === true,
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
export async function readLaneDeleteWork(target: LaneDeleteTarget): Promise<LaneDeleteWork> {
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

function choiceState(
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
      if (place.kind !== "local" && !sameRepositoryNow(target.origin, repository)) {
        return { on: false, fixed: "Open the lane's project first." };
      }
      return { on: wanted, fixed: null };
    case "keepChats":
      if (place.kind === "chats" && place.cantKeep) return { on: false, fixed: place.cantKeep };
      if (place.kind === "cloud" && place.borrowed) return { on: false, fixed: "The chat that borrowed it stays." };
      if (place.kind === "cloud" && place.onlyChats) return { on: true, fixed: "The chats that moved go. Any others stay." };
      if (place.kind === "gone") return { on: false, fixed: "Its computer is gone, so its chats go too." };
      if (place.kind === "local" && work && !work.unchecked && !work.canKeepChats) {
        return { on: false, fixed: `Update ${BRAND.NAME} on that computer to keep them.` };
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
  /** Its choices differ from the ones for every lane. */
  own: boolean;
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

function useLaneDeleteWork(targets: readonly LaneDeleteTarget[], active: boolean) {
  const [work, setWork] = useState<Readonly<Record<string, LaneDeleteWork>>>({});
  /** Goes up when the dialog closes, and for a lane read again: an older answer is dropped. */
  const reads = useRef(new Map<string, number>());
  const queue = useRef<Array<() => Promise<void>>>([]);
  const running = useRef(0);
  const next = () => {
    if (running.current >= READS_AT_ONCE) return;
    const read = queue.current.shift();
    if (!read) return;
    running.current += 1;
    void read().finally(() => {
      running.current -= 1;
      next();
    });
  };
  const read = (target: LaneDeleteTarget) => {
    const turn = (reads.current.get(target.key) ?? 0) + 1;
    reads.current.set(target.key, turn);
    const current = () => reads.current.get(target.key) === turn;
    queue.current.push(async () => {
      if (!current()) return;
      const answer = await readLaneDeleteWork(target);
      if (current()) setWork((known) => ({ ...known, [target.key]: answer }));
    });
    next();
  };
  const keys = active ? targets.map((target) => target.key).join("\n") : "";
  useEffect(() => {
    if (!active) {
      reads.current = new Map();
      queue.current = [];
      setWork({});
      return;
    }
    for (const target of targets) if (!reads.current.has(target.key)) read(target);
    // `targets` is rebuilt on each render; `keys` says when the lanes changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, keys]);
  useEffect(() => () => { reads.current = new Map(); queue.current = []; }, []);
  return {
    work,
    checkAgain: (target: LaneDeleteTarget) => {
      setWork(({ [target.key]: _old, ...others }) => others);
      read(target);
    },
  };
}

type Ticks = Readonly<Record<string, boolean>>;
type OwnChoices = Readonly<Record<string, Partial<LaneDeleteChoices>>>;

/** Only what differs from the shared choices is a lane's own: the rest follows them, also when they change later. */
function ownChoices(all: OwnChoices, shared: LaneDeleteChoices): OwnChoices {
  return Object.fromEntries(Object.entries(all).flatMap(([key, choices]) => {
    const differing = Object.entries(choices).filter(([choice, on]) => shared[choice as LaneDeleteChoice] !== on);
    return differing.length ? [[key, Object.fromEntries(differing)]] : [];
  }));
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
  const [shared, setShared] = useState<LaneDeleteChoices>({ ...DEFAULT_CHOICES, ...initial });
  const [own, setOwn] = useState<OwnChoices>({});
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
    setShared({ ...DEFAULT_CHOICES, ...initial });
    setOwn({});
    setTicks({});
    setCovered(new Set());
    setHeldOrder(null);
    // Only a close resets it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  const unordered = targets.map((target): LaneDeleteRow => {
    const known = work[target.key] ?? null;
    const wanted = { ...shared, ...own[target.key] };
    const state = (choice: LaneDeleteChoice) => choiceState(target, known, choice, wanted[choice], repository);
    const choices = { localBranch: state("localBranch"), githubBranch: state("githubBranch"), keepChats: state("keepChats") };
    const loss = known ? laneDeleteLoss(target, known, { ...wanted, localBranch: choices.localBranch.on }) : [];
    return {
      target,
      ticked: target.fixed?.ticked ?? ticks[target.key] ?? target.usedBy === null,
      work: known,
      choices,
      own: own[target.key] != null,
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
  const checking = picked.some((row) => row.work == null) || rows.some((row) => row.target.usedBy === undefined && !row.target.fixed);
  const holdOrder = () => setHeldOrder((held) => held ?? rows.map((row) => row.target.key));

  return {
    rows,
    picked,
    shared,
    setChoice: (choice, on, key) => {
      holdOrder();
      const nextShared = key ? shared : { ...shared, [choice]: on };
      setShared(nextShared);
      setOwn((all) => ownChoices(key ? { ...all, [key]: { ...all[key], [choice]: on } } : all, nextShared));
    },
    resetLane: (key) => setOwn(({ [key]: _own, ...others }) => others),
    setTicked: (key, on) => {
      holdOrder();
      setTicks((all) => ({ ...all, [key]: on }));
    },
    takeWork,
    setTakeWork: (on) => setCovered(new Set(on ? atRisk : [])),
    checkAgain: (key) => {
      const target = targets.find((entry) => entry.key === key);
      if (target) checkAgain(target);
    },
    checking,
    blocked: checking
      ? "Checking for work that is only here…"
      : picked.length === 0 && !mayBeEmpty
        ? "Tick a lane to delete"
        : atRisk.length > 0 && !takeWork
          ? "Tick the box above to delete this work too"
          : null,
    picks: () => picked.flatMap((row) => (row.work ? [{
      target: row.target,
      choices: { localBranch: row.choices.localBranch.on, githubBranch: row.choices.githubBranch.on, keepChats: row.choices.keepChats.on },
      work: row.work,
      takeWork: row.atRisk && takeWork,
      repositoryPin,
    }] : [])),
  };
}
