import { useCallback, useSyncExternalStore } from "react";
import type { CloudMachine } from "../../shared/adeCloud";
import type { CloudLaneMachine } from "../../shared/cloudLaneLaunch";
import { cloudComputerRestartOf, type CloudComputerRestart } from "../../shared/cloudComputerChange";
import { laneComputersOf, parseSavedLaneComputers, savedLaneComputers, type LaneComputer } from "../../shared/laneComputer";
import { accountScopedCopy } from "./accountScopedStorage";
import { CLOUD_MAC_NAME, cloudMacPhaseOf, type CloudMacPhase } from "../../shared/cloudMac";
import type { CloudComputerAction } from "../../../../account-directory/src/cloud/contract";
import { machineIdOfSlot, machineNameForBinding } from "../../shared/machineIdentity";
import { savedChatsMachineKey } from "../../shared/cloudSavedChats";
import { isAdeCloudTargetId } from "../../shared/adeCloud/binding";
import type { OpenProjectBinding } from "../../shared/types/core";
import { chatLaunchStore } from "./chatLaunchStore";
import { BRAND } from "../../shared/brand";
import { ADE_CLOUD_NAME } from "../../shared/adeCloudMachine";
import { cloudConnectionMachineKey, isCloudConnectionTarget, subscribeCloudConnectionTargets } from "./cloudSavedChats";
import { registerAccountOwnedCache } from "./accountOwnedCaches";

/**
 * The account's ADE Cloud lane computers as last read, kept after the read's
 * surface closes and across a restart (this computer's storage, for the
 * account signed in here only; ADE Web keeps it in memory). It holds no
 * secret: lane names, ids, project origins and computer ids.
 *
 * Two readers need it without a read of their own:
 * - the composer's Run on menu, which opens with the last list in hand while
 *   the account's list is read again;
 * - a chat's machine chip, which says "ADE Cloud" for a chat on a cloud
 *   computer instead of the computer's own name.
 *
 * `useCloudMachines` fills it on every good read. Nothing here reads the
 * network or sets a timer.
 */

/** A lane and the computer it is on now (contract C3's `LaneComputer`). */
export type AdeCloudLaneComputer = LaneComputer;

const STORAGE_KEY = "ade.cloudLaneComputers.v1";
/** Where older builds kept every ADE Cloud computer's ids (now in the copy above). */
const LEGACY_CLOUD_COMPUTERS_STORAGE_KEY = "ade.cloudComputerIds.v1";

/** What a header's cloud pill shows of a computer that has no lane, as the account's list last read it. */
export type AdeCloudComputerFacts = {
  state: CloudMachine["state"];
  os?: "mac";
  macPhase?: CloudMacPhase;
  unsupported?: CloudComputerAction[];
  unavailable?: true;
  signedOut?: true;
  /** As on `LaneComputer`. */
  restart?: CloudComputerRestart;
  /** Its last image update failed (`LaneComputer.updateFailed`). */
  updateFailed?: string;
};

/**
 * An ADE Cloud computer as the account names it: its id on the provider and
 * its account key. `hasLane`: its metadata names a lane, also while the lane
 * index puts that lane on another computer (a move's new computer, the
 * computer of an older launch). `signedOut`: it lost its DAEX sign-in.
 * `facts`: only for a computer with no lane (a scout's), and never from the
 * saved copy.
 */
export type AdeCloudComputerId = { instanceId: string; machineKey: string | null; hasLane?: true; signedOut?: true; facts?: AdeCloudComputerFacts };

/** A borrowed DAEX Cloud runner computer owned by a chat (`runnerChatId`). */
export type AdeCloudRunnerComputer = AdeCloudComputerFacts & {
  instanceId: string;
  chatId: string;
  name: string;
  projectOrigin: string | null;
  machineKey: string | null;
};

export type AdeCloudIndexState = IndexState;
type IndexState = {
  computers: readonly AdeCloudLaneComputer[];
  /**
   * Every ADE Cloud computer of the last read, a lane computer or not: a
   * computer made without a lane is an ADE Cloud computer too (it sleeps and
   * wakes the same way).
   */
  cloudComputers: readonly AdeCloudComputerId[];
  /** Borrowed DAEX Cloud runner computers owned by local chats. */
  runners: readonly AdeCloudRunnerComputer[];
  /** True once a read (or the saved copy) filled it. */
  known: boolean;
  /** When a read in this window last filled it (the saved copy doesn't count), or null. */
  readAtMs: number | null;
};

/** How long a read of the account's computers is fresh enough to call a computer missing from it deleted. */
const FRESH_LANE_INDEX_MS = 10 * 60_000;

const EMPTY_INDEX: IndexState = { computers: [], cloudComputers: [], runners: [], known: false, readAtMs: null };
let state: IndexState = EMPTY_INDEX;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function parseSavedCloudComputers(raw: unknown): AdeCloudComputerId[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry: unknown) => {
    if (!entry || typeof entry !== "object") return [];
    const { instanceId, machineKey, hasLane } = entry as Record<string, unknown>;
    return typeof instanceId === "string" && instanceId
      ? [{
          instanceId,
          machineKey: typeof machineKey === "string" && machineKey ? machineKey : null,
          ...(hasLane === true ? { hasLane: true as const } : {}),
        }]
      : [];
  });
}

const VALID_CLOUD_MACHINE_STATES: ReadonlySet<string> = new Set([
  "running", "starting", "stopped", "error", "deleting",
]);

function parseSavedCloudRunners(raw: unknown): AdeCloudRunnerComputer[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry: unknown) => {
    if (!entry || typeof entry !== "object") return [];
    const row = entry as Record<string, unknown>;
    if (typeof row.instanceId !== "string" || !row.instanceId || typeof row.chatId !== "string" || !row.chatId) return [];
    // Never restore an awake state (`running`/`starting`) from localStorage before a
    // live read confirms the runner is still awake; otherwise a local chat could send
    // text to sponsored-card selection for a runner that already slept or was deleted.
    const savedState = typeof row.state === "string" && VALID_CLOUD_MACHINE_STATES.has(row.state)
      ? row.state as CloudMachine["state"]
      : "stopped";
    const state: CloudMachine["state"] = savedState === "running" || savedState === "starting" ? "stopped" : savedState;
    return [{
      instanceId: row.instanceId,
      chatId: row.chatId,
      name: typeof row.name === "string" && row.name.trim() ? row.name.trim() : ADE_CLOUD_NAME,
      projectOrigin: typeof row.projectOrigin === "string" ? row.projectOrigin : null,
      machineKey: typeof row.machineKey === "string" && row.machineKey ? row.machineKey : null,
      state,
      ...(row.os === "mac" ? { os: "mac" as const } : {}),
    }];
  });
}

// This computer's copy, for the account signed in here only (`accountScopedStorage.ts`):
// lane names and computer ids of one account never show for the next one, and ADE Web keeps none.
const saved = accountScopedCopy({
  key: STORAGE_KEY,
  restore: (value) => {
    // A read in this window already filled it: that list is newer.
    if (state.known || !value || typeof value !== "object") return;
    const row = value as Record<string, unknown>;
    state = {
      computers: parseSavedLaneComputers(row.computers),
      cloudComputers: parseSavedCloudComputers(row.cloudComputers),
      runners: parseSavedCloudRunners(row.runners),
      known: true,
      readAtMs: null,
    };
    emit();
  },
  forget: () => {
    state = EMPTY_INDEX;
    emit();
  },
});
// Which connections are cloud computers is part of the answer `isAdeCloudComputer`
// gives: a list that subscribes to the index folds a connection into ADE Cloud the
// moment the saved chats list names it (it notifies only on a change).
subscribeCloudConnectionTargets(() => {
  state = { ...state };
  emit();
});
// Older builds kept the account's computer ids apart, with no account named: dropped.
try {
  if (typeof window !== "undefined") window.localStorage.removeItem(LEGACY_CLOUD_COMPUTERS_STORAGE_KEY);
} catch {
  // Storage unavailable: nothing was kept.
}

function factsSignature(facts: AdeCloudComputerFacts): string {
  return [facts.state, facts.os ?? "", facts.macPhase ?? "", facts.unsupported?.join(",") ?? "", facts.unavailable ? 1 : 0, facts.signedOut ? 1 : 0, facts.restart ?? "", facts.updateFailed ?? ""].join("\u0001");
}

function signature(
  computers: readonly AdeCloudLaneComputer[],
  cloudComputers: readonly AdeCloudComputerId[],
  runners: readonly AdeCloudRunnerComputer[],
): string {
  return [
    ...computers.map((computer) => [computer.instanceId, computer.laneId, computer.laneName, computer.projectOrigin ?? "", computer.machineKey ?? "", computer.state, computer.os ?? "", computer.macPhase ?? "", computer.unsupported?.join(",") ?? "", computer.unavailable ? 1 : 0, computer.signedOut ? 1 : 0, computer.restart ?? "", computer.updateFailed ?? ""].join("\u0001")),
    ...cloudComputers.map((computer) => `box\u0001${computer.instanceId}\u0001${computer.machineKey ?? ""}\u0001${computer.hasLane ? "lane" : ""}\u0001${computer.signedOut ? 1 : 0}\u0001${computer.facts ? factsSignature(computer.facts) : ""}`),
    ...runners.map((runner) => `run\u0001${runner.instanceId}\u0001${runner.chatId}\u0001${runner.name}\u0001${runner.projectOrigin ?? ""}\u0001${runner.machineKey ?? ""}\u0001${factsSignature(runner)}`),
  ].join("\u0002");
}

function factsOf(machine: CloudMachine): AdeCloudComputerFacts {
  const macPhase = machine.os === "mac" ? cloudMacPhaseOf(machine.mac, machine.status) : null;
  const restart = cloudComputerRestartOf(machine);
  return {
    state: machine.state,
    ...(machine.os === "mac" ? { os: "mac" as const } : {}),
    ...(macPhase ? { macPhase } : {}),
    ...(machine.unsupported?.length ? { unsupported: machine.unsupported } : {}),
    ...(machine.unavailable ? { unavailable: true as const } : {}),
    ...(machine.signedOut ? { signedOut: true as const } : {}),
    ...(restart ? { restart } : {}),
    ...(machine.update?.state === "failed" ? { updateFailed: machine.update.error?.trim() || "The last update failed." } : {}),
  };
}

/** When this window first read that a computer restarts, by its id. Gone with the first read that says it doesn't. */
const restartSeenAtMs = new Map<string, number>();

/** Since when a computer restarts, as this window knows it: every chat on it counts from the same moment. */
export function cloudComputerRestartSeenAt(instanceId: string): number | null {
  return restartSeenAtMs.get(instanceId) ?? null;
}

function noteRestarts(machines: readonly CloudMachine[]): void {
  const restarting = new Set(machines.filter((machine) => cloudComputerRestartOf(machine)).map((machine) => machine.instanceId));
  for (const instanceId of restartSeenAtMs.keys()) if (!restarting.has(instanceId)) restartSeenAtMs.delete(instanceId);
  for (const instanceId of restarting) if (!restartSeenAtMs.has(instanceId)) restartSeenAtMs.set(instanceId, Date.now());
}

/** Records the account's computers of a good read: the lanes', the borrowed runners' and the ones with neither (a scout's). */
export function noteCloudLaneMachines(machines: readonly CloudMachine[]): void {
  noteRestarts(machines);
  // One computer per lane, the same rule as the main process's follower: while
  // a move runs, the lane stays on the old computer.
  const computers = laneComputersOf(machines as readonly CloudLaneMachine[])
    .sort((a, b) => a.laneName.localeCompare(b.laneName) || a.instanceId.localeCompare(b.instanceId));
  const cloudComputers = machines
    .map((machine): AdeCloudComputerId => ({
      instanceId: machine.instanceId,
      machineKey: machine.machineKey?.trim() || null,
      ...((machine as CloudLaneMachine).lane ? { hasLane: true as const } : {}),
      ...(machine.signedOut ? { signedOut: true as const } : {}),
      ...(!(machine as CloudLaneMachine).lane && !machine.runnerChatId ? { facts: factsOf(machine) } : {}),
    }))
    .sort((a, b) => a.instanceId.localeCompare(b.instanceId));
  const runners: AdeCloudRunnerComputer[] = machines
    .filter((machine) => Boolean(machine.runnerChatId))
    .map((machine): AdeCloudRunnerComputer => ({
      ...factsOf(machine),
      instanceId: machine.instanceId,
      chatId: machine.runnerChatId!,
      name: machine.name?.trim() || (machine.os === "mac" ? CLOUD_MAC_NAME : ADE_CLOUD_NAME),
      projectOrigin: machine.runnerProjectOrigin ?? null,
      machineKey: machine.machineKey?.trim() || null,
    }))
    .sort((a, b) => a.instanceId.localeCompare(b.instanceId));
  noteCloudLaneComputers(computers, cloudComputers, runners);
}

function noteCloudLaneComputers(
  computers: readonly AdeCloudLaneComputer[],
  cloudComputers: readonly AdeCloudComputerId[] = state.cloudComputers,
  runners: readonly AdeCloudRunnerComputer[] = state.runners,
): void {
  const readAtMs = Date.now();
  if (state.known && state.readAtMs !== null && signature(computers, cloudComputers, runners) === signature(state.computers, state.cloudComputers, state.runners)) {
    // Same list: fresher, but nothing for a listener to redraw.
    state = { ...state, readAtMs };
    return;
  }
  state = { computers, cloudComputers, runners, known: true, readAtMs };
  saved.save({
    computers: savedLaneComputers(computers),
    cloudComputers: cloudComputers.map(({ facts: _facts, ...computer }) => computer),
    runners: runners.map((r) => ({
      instanceId: r.instanceId,
      chatId: r.chatId,
      name: r.name,
      projectOrigin: r.projectOrigin,
      machineKey: r.machineKey,
      state: r.state,
      ...(r.os ? { os: r.os } : {}),
    })),
  });
  emit();
}

/**
 * DAEX Cloud computers this window deleted (`forgetCloudLaneComputer`), by id
 * and machine key: the machine lists can still show one as online for a while
 * after, under its own name, so a suggestion never offers it.
 */
const forgotten = new Set<string>();

registerAccountOwnedCache("cloud: forgotten lane computers", () => {
  forgotten.clear();
});

/** Whether a machine is a DAEX Cloud computer this window deleted (`forgetCloudLaneComputer`). */
export function isForgottenAdeCloudComputer(machine: { hostname?: string | null; machineKey?: string | null }): boolean {
  const host = machine.hostname?.trim().toLowerCase() ?? "";
  const key = machine.machineKey?.trim() ?? "";
  return (host !== "" && forgotten.has(host)) || (key !== "" && forgotten.has(key));
}

/** Whether a machine key refers to a DAEX Cloud computer that is currently resting (asleep/stopped/offline). */
export function isRestingAdeCloudMachine(machineKey: string | null | undefined, offline: boolean): boolean {
  const key = machineKey?.trim();
  if (!key) return false;
  const cloudLane = adeCloudLaneComputerForMachine({ machineKey: key });
  return Boolean(
    (cloudLane && cloudLane.state !== "running")
    || (offline && isAdeCloudComputer({ machineKey: key })),
  );
}

/**
 * Drops one lane computer at once, after this window freed or deleted it, so a
 * chat's chip and the machine lists stop naming it before the next read.
 */
export function forgetCloudLaneComputer(instanceId: string, machineKey: string | null = null): void {
  const gone = state.cloudComputers.find((computer) => computer.instanceId === instanceId);
  forgotten.add(instanceId.toLowerCase());
  for (const key of [gone?.machineKey, machineKey]) if (key?.trim()) forgotten.add(key.trim());
  const computers = state.computers.filter((computer) => computer.instanceId !== instanceId);
  const cloudComputers = state.cloudComputers.filter((computer) => computer.instanceId !== instanceId);
  const runners = state.runners.filter((runner) => runner.instanceId !== instanceId);
  if (computers.length === state.computers.length && cloudComputers.length === state.cloudComputers.length && runners.length === state.runners.length) return;
  noteCloudLaneComputers(computers, cloudComputers, runners);
}

/**
 * Whether a read (or this account's copy) filled the index. ADE Web keeps no
 * copy, so a page that just loaded knows no ADE Cloud computer yet: a miss
 * then says nothing about a machine.
 */
export function adeCloudLaneIndexKnown(): boolean {
  return state.known;
}

/** Hears each change of the lane computers (not a fresher read of the same list). */
export function subscribeAdeCloudLaneComputers(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const readState = () => state;

/** Every ADE Cloud computer of the last read, a lane computer or not, for code outside React. */
export function adeCloudCloudComputersNow(): readonly AdeCloudComputerId[] {
  return state.cloudComputers;
}

/** The lane computers as last read, for code outside React. */
export function adeCloudLaneComputersNow(): readonly AdeCloudLaneComputer[] {
  return state.computers;
}

/** The borrowed runner computers as last read, for code outside React. */
export function adeCloudRunnersNow(): readonly AdeCloudRunnerComputer[] {
  return state.runners;
}

/**
 * Whether this window read the account's computers in the last few minutes:
 * only then may a computer missing from the index be called deleted. The saved
 * copy from an earlier run, or an old read, can miss a computer made since.
 */
export function cloudLaneIndexFresh(nowMs: number = Date.now()): boolean {
  return state.readAtMs != null && nowMs - state.readAtMs < FRESH_LANE_INDEX_MS;
}

/** The lane computers as last read, and whether any read filled the list yet. */
export function useAdeCloudLaneComputers(): IndexState {
  return useSyncExternalStore(subscribeAdeCloudLaneComputers, readState, readState);
}

const NOOP_SUBSCRIBE = () => () => {};

/**
 * Subscribe to one lane's ADE Cloud computer ONLY while `active` is true.
 * Used by sidebar rows while a wake is in flight so non-waking rows pay zero
 * subscriptions, while a waking row flips from "Waking" to "Connecting" the
 * instant the computer reports `running` (matching the header popover's "Awake").
 * Returns the matched element reference directly so unrelated store updates do
 * not trigger a re-render.
 */
export function useCloudLaneComputerWhen(
  laneId: string | null | undefined,
  active: boolean,
): AdeCloudLaneComputer | null {
  const subscribe = active && laneId ? subscribeAdeCloudLaneComputers : NOOP_SUBSCRIBE;
  const getSnapshot = useCallback(
    (): AdeCloudLaneComputer | null => (
      active && laneId ? state.computers.find((entry) => entry.laneId === laneId) ?? null : null
    ),
    [active, laneId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * The ADE Cloud computer of one lane, or null for a lane that isn't on ADE
 * Cloud (or no lane). The chat header's cloud button and the chat's wake line
 * read the same answer, so one shows exactly when the other stands down.
 */
export function useCloudLaneComputer(laneId: string | null | undefined): AdeCloudLaneComputer | null {
  return useCloudLaneComputerWhen(laneId, true);
}

/** A chat's ADE Cloud lane, and its computer's ADE Cloud id once known. */
export type AdeCloudLaneOfBinding = {
  laneId: string;
  laneName: string;
  instanceId: string | null;
  /** A DAEX Cloud Mac (the index's, or the launch's while it makes one). */
  os?: "mac";
  /** What the server refuses on the computer (`LaneComputer.unsupported`). */
  unsupported?: LaneComputer["unsupported"];
  /** The computer lost its DAEX sign-in (`LaneComputer.signedOut`). */
  signedOut?: true;
};

/**
 * The ADE Cloud lane a chat's binding points at, or null for any other
 * machine. A lane computer's remote target carries the computer's id as its
 * host name; a launch made in this window also names its binding.
 */
export function adeCloudLaneForBinding(
  binding: OpenProjectBinding | null | undefined,
  computers: readonly AdeCloudLaneComputer[] = state.computers,
): AdeCloudLaneOfBinding | null {
  if (!binding || binding.kind !== "remote") return null;
  const computer = adeCloudLaneComputerForMachine({ hostname: binding.hostname, targetId: binding.targetId }, computers);
  if (computer) {
    return {
      laneId: computer.laneId,
      laneName: computer.laneName,
      instanceId: computer.instanceId,
      ...(computer.os ? { os: computer.os } : {}),
      ...(computer.unsupported?.length ? { unsupported: computer.unsupported } : {}),
      ...(computer.signedOut ? { signedOut: true as const } : {}),
    };
  }
  for (const entry of Object.values(chatLaunchStore.getState().entries)) {
    const cloud = entry.snapshot.cloud;
    if (cloud?.binding && cloud.binding.targetId === binding.targetId) {
      return { laneId: entry.snapshot.laneId, laneName: entry.snapshot.laneName, instanceId: cloud.instanceId ?? null, ...(cloud.os === "mac" ? { os: "mac" as const } : {}) };
    }
  }
  return null;
}

/** `adeCloudLaneForBinding` for a component: it follows the index as reads arrive. */
export function useAdeCloudLaneForBinding(binding: OpenProjectBinding | null | undefined): AdeCloudLaneOfBinding | null {
  const { computers } = useAdeCloudLaneComputers();
  return adeCloudLaneForBinding(binding, computers);
}

/**
 * The DAEX Cloud `instanceId` for any binding — lane cloud computers AND bare
 * cloud computers (CTO, Scouts, personal cloud boxes) — or null.
 */
export function adeCloudInstanceIdForBinding(
  binding: OpenProjectBinding | null | undefined,
  index: Pick<IndexState, "computers" | "cloudComputers"> = state,
): string | null {
  if (!binding) return null;
  const laneInstanceId = adeCloudLaneForBinding(binding, index.computers)?.instanceId ?? null;
  if (laneInstanceId) return laneInstanceId;
  if (binding.kind !== "remote") return null;
  return adeCloudInstanceIdForMachine({ hostname: binding.hostname, targetId: binding.targetId, machineKey: binding.targetId }, index);
}

/**
 * The DAEX Cloud `instanceId` for any binding — lane cloud computers AND bare
 * cloud computers (CTO, Scouts, personal cloud boxes) — or null. Follows the
 * index as reads arrive.
 */
export function useAdeCloudInstanceIdForBinding(binding: OpenProjectBinding | null | undefined): string | null {
  const index = useAdeCloudLaneComputers();
  return adeCloudInstanceIdForBinding(binding, index);
}

/** The OS of a known DAEX Cloud computer (`"mac"` or `"linux"`). */
export function adeCloudOsForInstanceId(
  instanceId: string | null | undefined,
  index: Pick<IndexState, "computers" | "cloudComputers" | "runners"> = state,
): "linux" | "mac" {
  const id = instanceId?.trim();
  if (!id) return "linux";
  const lane = index.computers.find((entry) => entry.instanceId === id);
  if (lane) return lane.os === "mac" ? "mac" : "linux";
  const box = index.cloudComputers.find((entry) => entry.instanceId === id);
  if (box?.facts?.os === "mac") return "mac";
  const runner = index.runners.find((entry) => entry.instanceId === id);
  if (runner?.os === "mac") return "mac";
  return "linux";
}

/** What the account's list last read of a computer with no lane (a scout's, `ChatPaneScope.cloudMachine`), or null. */
export function useAdeCloudFactsForMachine(machine: AdeCloudMachineRef | null | undefined): AdeCloudComputerFacts | null {
  const index = useAdeCloudLaneComputers();
  const instanceId = machine ? adeCloudInstanceIdForMachine(machine, index) : null;
  return (instanceId ? index.cloudComputers.find((computer) => computer.instanceId === instanceId)?.facts : null) ?? null;
}

/** The DAEX Cloud `instanceId` for a machine reference (`ChatPaneScope.cloudMachine`), or null. */
export function useAdeCloudInstanceIdForMachine(machine: AdeCloudMachineRef | null | undefined): string | null {
  const index = useAdeCloudLaneComputers();
  return machine ? adeCloudInstanceIdForMachine(machine, index) : null;
}

const EMPTY_RUNNERS: readonly AdeCloudRunnerComputer[] = [];

function runnerPriority(runner: AdeCloudRunnerComputer): number {
  if (runner.state === "running") return 0;
  if (runner.state === "starting") return 1;
  return 2;
}

/** All live (non-deleting) borrowed DAEX Cloud runners owned by any chat in `chatIds`, running first. */
export function cloudRunnersForChats(
  chatIds: Iterable<string | null | undefined>,
  runners: readonly AdeCloudRunnerComputer[] = state.runners,
): readonly AdeCloudRunnerComputer[] {
  if (!runners.length) return EMPTY_RUNNERS;
  const ids = new Set<string>();
  for (const raw of chatIds) {
    const id = raw?.trim();
    if (id) ids.add(id);
  }
  if (ids.size === 0) return EMPTY_RUNNERS;
  const matching = runners.filter((runner) => ids.has(runner.chatId) && runner.state !== "deleting");
  if (!matching.length) return EMPTY_RUNNERS;
  return matching.sort(
    (a, b) => runnerPriority(a) - runnerPriority(b)
      || ((a.os === "mac" ? 1 : 0) - (b.os === "mac" ? 1 : 0))
      || a.instanceId.localeCompare(b.instanceId),
  );
}

/** All live (non-deleting) borrowed DAEX Cloud runners owned by `chatId`, running first. */
export function cloudRunnersForChat(
  chatId: string | null | undefined,
  runners: readonly AdeCloudRunnerComputer[] = state.runners,
): readonly AdeCloudRunnerComputer[] {
  const id = chatId?.trim();
  if (!id) return EMPTY_RUNNERS;
  return cloudRunnersForChats([id], runners);
}

export type CloudRunnerDeleteSubject = "chat" | "chats" | "lane" | "lanes" | "scout" | "items";

const BORROWED_BY_PHRASE: Readonly<Record<CloudRunnerDeleteSubject, string>> = {
  chat: "this chat borrowed",
  chats: "these chats borrowed",
  lane: "this lane's chats borrowed",
  lanes: "these lanes' chats borrowed",
  scout: "this scout borrowed",
  items: "they borrowed",
};

/**
 * First-line warning for a delete confirm when deleting chats or lanes also
 * deletes borrowed DAEX Cloud computers. Null when none were borrowed.
 */
export function cloudRunnerDeleteSentence(
  runners: readonly Pick<AdeCloudRunnerComputer, "os">[],
  subject: CloudRunnerDeleteSubject,
): string | null {
  if (!runners.length) return null;
  const by = BORROWED_BY_PHRASE[subject];
  if (runners.length === 1) {
    const what = runners[0]!.os === "mac" ? `the ${CLOUD_MAC_NAME}` : `the ${BRAND.CLOUD_NAME} computer`;
    return `This also deletes ${what} ${by}. Anything saved only on it is gone.`;
  }
  const macCount = runners.filter((runner) => runner.os === "mac").length;
  const linuxCount = runners.length - macCount;
  const what = macCount === 1 && linuxCount === 1
    ? `the ${BRAND.CLOUD_NAME} computer and ${CLOUD_MAC_NAME}`
    : linuxCount === 0
      ? `the ${macCount} ${BRAND.CLOUD_NAME} Macs`
      : `the ${runners.length} ${BRAND.CLOUD_NAME} computers`;
  return `This also deletes ${what} ${by}. Anything saved only on them is gone.`;
}

/**
 * The currently active (`running` or `starting`) borrowed DAEX Cloud runner
 * owned by `chatId`, or null when all runners are asleep/stopped/errored.
 * Used for Pricing v3 ads & disclosure so a local chat NEVER discloses text
 * or sends ad proofs after its runner has gone to sleep.
 */
export function activeCloudRunnerForChat(
  chatId: string | null | undefined,
  runners?: readonly AdeCloudRunnerComputer[],
): AdeCloudRunnerComputer | null {
  // Require a live read in this window before treating the module's runner list
  // as active so stale localStorage copies can never trigger ads or send text.
  if (runners === undefined && state.readAtMs === null) return null;
  const live = cloudRunnersForChat(chatId, runners ?? state.runners);
  return live.find((runner) => runner.state === "running" || runner.state === "starting") ?? null;
}

/** The active (or sleeping) borrowed DAEX Cloud runner owned by `chatId`, preferring running over stopped. */
export function cloudRunnerForChat(
  chatId: string | null | undefined,
  runners: readonly AdeCloudRunnerComputer[] = state.runners,
): AdeCloudRunnerComputer | null {
  return cloudRunnersForChat(chatId, runners)[0] ?? null;
}

// Per-chat referentially stable cache keyed on `state.runners` so `useSyncExternalStore`
// returns the exact same array reference when `state.runners` hasn't changed.
let runnersByChatCacheSource: readonly AdeCloudRunnerComputer[] | null = null;
const runnersByChatCache = new Map<string, readonly AdeCloudRunnerComputer[]>();

function cachedCloudRunnersForChat(chatId: string | null | undefined): readonly AdeCloudRunnerComputer[] {
  const id = chatId?.trim();
  if (!id) return EMPTY_RUNNERS;
  if (runnersByChatCacheSource !== state.runners) {
    runnersByChatCacheSource = state.runners;
    runnersByChatCache.clear();
  }
  const hit = runnersByChatCache.get(id);
  if (hit) return hit;
  const computed = cloudRunnersForChat(id, state.runners);
  runnersByChatCache.set(id, computed);
  return computed;
}

/** Follows all live (non-deleting) borrowed DAEX Cloud runners owned by `chatId`. */
export function useCloudRunnersForChat(chatId: string | null | undefined): readonly AdeCloudRunnerComputer[] {
  const get = useCallback(() => cachedCloudRunnersForChat(chatId), [chatId]);
  return useSyncExternalStore(
    chatId ? subscribeAdeCloudLaneComputers : NOOP_SUBSCRIBE,
    get,
    () => EMPTY_RUNNERS,
  );
}

/** Follows the currently active (`running`/`starting`) borrowed DAEX Cloud runner owned by `chatId`. */
export function useActiveCloudRunnerForChat(chatId: string | null | undefined): AdeCloudRunnerComputer | null {
  const get = useCallback(() => activeCloudRunnerForChat(chatId), [chatId]);
  return useSyncExternalStore(
    chatId ? subscribeAdeCloudLaneComputers : NOOP_SUBSCRIBE,
    get,
    () => null,
  );
}

/** Follows the borrowed DAEX Cloud runner owned by `chatId`, redrawing only when that chat's runner changes. */
export function useCloudRunnerForChat(chatId: string | null | undefined): AdeCloudRunnerComputer | null {
  const get = useCallback(() => cloudRunnerForChat(chatId), [chatId]);
  return useSyncExternalStore(
    chatId ? subscribeAdeCloudLaneComputers : NOOP_SUBSCRIBE,
    get,
    () => null,
  );
}

/** Identifying fields any machine list or binding can pass to match an ADE Cloud computer. */
export type AdeCloudMachineRef = {
  hostname?: string | null;
  machineKey?: string | null;
  targetId?: string | null;
};

/**
 * The account keys a machine may go by. Lists name a machine by whatever id
 * they hold: its account key, a `cloud-saved:<key>` slice id, or its
 * connection's target id (which the saved chats list maps to the computer's
 * key, `cloudConnectionMachineKey`). Each is tried, so a caller that passes a
 * target id as `machineKey` still finds the computer.
 */
function accountKeysOf(machine: Pick<AdeCloudMachineRef, "machineKey" | "targetId">): string[] {
  const keys = new Set<string>();
  for (const [raw, isKey] of [[machine.machineKey, true], [machine.targetId, false]] as const) {
    const id = raw?.trim() ?? "";
    if (!id) continue;
    const slot = machineIdOfSlot(id);
    const saved = savedChatsMachineKey(slot);
    if (saved) keys.add(saved);
    else if (isKey) keys.add(slot);
    const connected = cloudConnectionMachineKey(id) ?? cloudConnectionMachineKey(slot);
    if (connected) keys.add(connected);
  }
  return [...keys];
}

function matchesComputer(
  computer: { instanceId: string; machineKey: string | null },
  host: string,
  keys: readonly string[],
): boolean {
  return (host !== "" && computer.instanceId.toLowerCase() === host)
    || (computer.machineKey != null && keys.includes(computer.machineKey));
}

/**
 * The ADE Cloud lane computer a machine stands for, by its remote host name
 * (a lane computer's target carries its ADE Cloud id), its machine key, or its
 * connection's id. A computer reached through the relay has the relay's host
 * name, so the account key its connection maps to decides.
 */
export function adeCloudLaneComputerForMachine(
  machine: AdeCloudMachineRef,
  computers: readonly AdeCloudLaneComputer[] = state.computers,
): AdeCloudLaneComputer | null {
  const host = machine.hostname?.trim().toLowerCase() ?? "";
  const keys = accountKeysOf(machine);
  if (!host && keys.length === 0) return null;
  return computers.find((computer) => matchesComputer(computer, host, keys)) ?? null;
}

/**
 * Whether a machine is an ADE Cloud lane computer: one the lane index puts a
 * lane on, or one whose metadata names a lane while the index keeps that lane
 * on another computer (a move's new computer, an older launch's). Such a
 * computer exists for its one lane; its main checkout is only the clone the
 * lane came from. A computer made without a lane is not one.
 */
export function isAdeCloudLaneComputerMachine(
  machine: AdeCloudMachineRef,
  computers: readonly AdeCloudLaneComputer[] = state.computers,
  cloudComputers: readonly AdeCloudComputerId[] = state.cloudComputers,
): boolean {
  const host = machine.hostname?.trim().toLowerCase() ?? "";
  const keys = accountKeysOf(machine);
  if (!host && keys.length === 0) return false;
  if (computers.some((computer) => matchesComputer(computer, host, keys))) return true;
  return cloudComputers.some((computer) => computer.hasLane === true && matchesComputer(computer, host, keys));
}

/**
 * Whether a machine is one of the account's ADE Cloud computers, with a lane
 * or not, asleep, awake or never connected here. ADE Cloud is one machine to
 * the person, so every list that names machines folds these into one "ADE
 * Cloud" entry; this is the test they share.
 *
 * Signs that need no index come first, so a list built before the account's
 * computers are read still folds them: the ADE Cloud target itself, a
 * `cloud-saved:` slice (only cloud computers save chats to the account), and a
 * connection the saved chats list names as a cloud computer's. Then the index:
 * the host name (the computer's ADE Cloud id), or any account key the machine
 * goes by (`accountKeysOf`). A React caller passes the index it subscribes to.
 */
export function isAdeCloudComputer(
  machine: AdeCloudMachineRef,
  index: Pick<IndexState, "computers" | "cloudComputers"> = state,
): boolean {
  for (const raw of [machine.machineKey, machine.targetId]) {
    const id = raw?.trim() ?? "";
    if (!id) continue;
    const slot = machineIdOfSlot(id);
    if (isAdeCloudTargetId(slot) || savedChatsMachineKey(slot) != null || isCloudConnectionTarget(id) || isCloudConnectionTarget(slot)) return true;
  }
  return adeCloudInstanceIdForMachine(machine, index) != null;
}

/** The ADE Cloud id of a machine that is one of the account's ADE Cloud computers; else null. */
export function adeCloudInstanceIdForMachine(
  machine: AdeCloudMachineRef,
  index: Pick<IndexState, "computers" | "cloudComputers"> = state,
): string | null {
  const host = machine.hostname?.trim().toLowerCase() ?? "";
  const keys = accountKeysOf(machine);
  if (!host && keys.length === 0) return null;
  const lane = index.computers.find((computer) => matchesComputer(computer, host, keys));
  if (lane) return lane.instanceId;
  return index.cloudComputers.find((computer) => matchesComputer(computer, host, keys))?.instanceId ?? null;
}

/**
 * The name a person sees for the machine a binding targets: "ADE Cloud" for
 * any of the account's ADE Cloud computers, else the machine's own (device)
 * name or "This computer" (`machineNameForBinding`). A label only: routing
 * keeps the binding itself.
 *
 * For code outside React and for event-time reads (a callback, a toast),
 * which read the index as it is then. A component that renders the label
 * uses `useMachineLabelForBinding`, or the label goes stale when the lane
 * computers are read after it rendered. The machine-row sibling is
 * `useMachineLabelForMachine` (`components/cloudLane`, apart from here
 * because it reads the app store, which imports this module).
 */
export function machineLabelForBinding(
  binding: OpenProjectBinding | null | undefined,
  computers: readonly AdeCloudLaneComputer[] = state.computers,
): string {
  if (adeCloudLaneForBinding(binding, computers)) return ADE_CLOUD_NAME;
  if (binding?.kind === "remote" && isAdeCloudComputer({ hostname: binding.hostname, targetId: binding.targetId }, { computers, cloudComputers: state.cloudComputers })) {
    return ADE_CLOUD_NAME;
  }
  return machineNameForBinding(binding);
}

/** `machineLabelForBinding` for a component: it follows the index as reads arrive. */
export function useMachineLabelForBinding(binding: OpenProjectBinding | null | undefined): string {
  const { computers } = useAdeCloudLaneComputers();
  return machineLabelForBinding(binding, computers);
}

/**
 * The name a person sees for a machine listed by host name or machine key
 * (account machine rows, machine pickers): "ADE Cloud" for any ADE Cloud
 * computer, else `name`.
 */
export function machineLabelForMachine(
  machine: AdeCloudMachineRef & { name: string },
  computers: readonly AdeCloudLaneComputer[] = state.computers,
): string {
  return adeCloudMachineLabel(machine, { computers, cloudComputers: state.cloudComputers }) ?? machine.name;
}

/**
 * What a machine row shows for an ADE Cloud computer: "ADE Cloud", with a
 * lane or not; else null (not ADE Cloud: the row keeps the machine's own
 * name). Never the instance id.
 */
export function adeCloudMachineLabel(
  machine: AdeCloudMachineRef,
  index: Pick<IndexState, "computers" | "cloudComputers"> = state,
): string | null {
  return isAdeCloudComputer(machine, index) ? ADE_CLOUD_NAME : null;
}

