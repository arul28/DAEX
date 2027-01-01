import { useCallback, useRef, useSyncExternalStore } from "react";
import type { CloudMachine } from "../../shared/adeCloud";
import type { CloudLaneMachine } from "../../shared/cloudLaneLaunch";
import { cloudComputerRestartOf, type CloudComputerRestart } from "../../shared/cloudComputerChange";
import { laneComputersOf, parseSavedLaneComputers, savedLaneComputers, type LaneComputer } from "../../shared/laneComputer";
import { sameMachineKey } from "../../shared/machineAddress";
import { accountScopedCopy } from "./accountScopedStorage";
import { CLOUD_MAC_NAME, cloudMacPhaseOf, type CloudMacPhase } from "../../shared/cloudMac";
import type { CloudComputerAction } from "../../../../account-directory/src/cloud/contract";
import { machineIdOfSlot, machineNameForBinding } from "../../shared/machineIdentity";
import { savedChatsMachineKey } from "../../shared/cloudSavedChats";
import { isAdeCloudTargetId } from "../../shared/adeCloud/binding";
import type { OpenProjectBinding } from "../../shared/types/core";
import { chatLaunchStore } from "./chatLaunchStore";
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
  /** Provider machine type & resources, for resolving the computer's live size after resizes. */
  machineType?: CloudMachine["type"];
  resources?: CloudMachine["resources"];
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
export type AdeCloudComputerId = { instanceId: string; machineKey: string | null; botId?: string; hasLane?: true; signedOut?: true; facts?: AdeCloudComputerFacts };

/** Who owns a borrowed DAEX Cloud runner computer: one legacy chat, or one lane. */
export type CloudRunnerOwner =
  | { kind: "chat"; chatId: string }
  | { kind: "lane"; laneId: string };

/** The owner a cloud machine's runner fields name, or null for every other computer. A lane owner is never exposed as a chat owner. */
export function cloudRunnerOwnerOf(machine: {
  runnerChatId?: string | null;
  runnerLaneId?: string | null;
}): CloudRunnerOwner | null {
  const laneId = machine.runnerLaneId?.trim();
  if (laneId) return { kind: "lane", laneId };
  const chatId = machine.runnerChatId?.trim();
  if (chatId) return { kind: "chat", chatId };
  return null;
}

/** Whether a cloud machine is a borrowed runner (owned by a chat or by a lane). */
export function isCloudRunnerMachine(machine: {
  runnerChatId?: string | null;
  runnerLaneId?: string | null;
}): boolean {
  return cloudRunnerOwnerOf(machine) != null;
}

/**
 * A borrowed DAEX Cloud runner computer. A legacy per-chat runner is owned by
 * `chatId` (`laneId` is null); a lane-owned runner is owned by `laneId`
 * (`chatId` is null, never faked). `runnerGeneration` changes on replacement.
 */
export type AdeCloudRunnerComputer = AdeCloudComputerFacts & {
  instanceId: string;
  /** The legacy per-chat owner; null when a lane owns this runner. */
  chatId: string | null;
  /** The lane owner; null for a legacy chat-owned runner. */
  laneId: string | null;
  name: string;
  projectOrigin: string | null;
  machineKey: string | null;
  /** The active instance generation for this owner and OS; null when the server didn't say. */
  runnerGeneration: number | null;
  /** The cloud computers the owning chat lives on, as the server said. */
  chatInstanceIds?: readonly string[];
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
    const { instanceId, machineKey, botId, hasLane } = entry as Record<string, unknown>;
    return typeof instanceId === "string" && instanceId
      ? [{
          instanceId,
          machineKey: typeof machineKey === "string" && machineKey ? machineKey : null,
          ...(typeof botId === "string" && botId.trim() ? { botId: botId.trim() } : {}),
          ...(hasLane === true ? { hasLane: true as const } : {}),
        }]
      : [];
  });
}

const VALID_CLOUD_MACHINE_STATES: ReadonlySet<string> = new Set([
  "running", "starting", "stopped", "error", "deleting",
]);

function runnerGenerationOf(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseSavedCloudRunners(raw: unknown): AdeCloudRunnerComputer[] {
  if (!Array.isArray(raw)) return [];
  const parsed = raw.flatMap((entry: unknown) => {
    if (!entry || typeof entry !== "object") return [];
    const row = entry as Record<string, unknown>;
    if (typeof row.instanceId !== "string" || !row.instanceId) return [];
    const rawLane = typeof row.laneId === "string" ? row.laneId : row.runnerLaneId;
    const laneId = typeof rawLane === "string" && rawLane.trim() ? rawLane.trim() : null;
    const rawChat = typeof row.chatId === "string" ? row.chatId : row.runnerChatId;
    const chatId = laneId ? null : typeof rawChat === "string" && rawChat.trim() ? rawChat.trim() : null;
    if (!laneId && !chatId) return [];
    // Never restore an awake state (`running`/`starting`) from localStorage before a
    // live read confirms the runner is still awake; otherwise a local chat could send
    // text to sponsored-card selection for a runner that already slept or was deleted.
    const savedState = typeof row.state === "string" && VALID_CLOUD_MACHINE_STATES.has(row.state)
      ? row.state as CloudMachine["state"]
      : "stopped";
    const state: CloudMachine["state"] = savedState === "running" || savedState === "starting" ? "stopped" : savedState;
    return [{
      instanceId: row.instanceId,
      chatId,
      laneId,
      name: typeof row.name === "string" && row.name.trim() ? row.name.trim() : ADE_CLOUD_NAME,
      projectOrigin: typeof row.projectOrigin === "string" ? row.projectOrigin : null,
      machineKey: typeof row.machineKey === "string" && row.machineKey ? row.machineKey : null,
      runnerGeneration: runnerGenerationOf(row.runnerGeneration),
      state,
      ...(row.os === "mac" ? { os: "mac" as const } : {}),
      ...(Array.isArray(row.chatInstanceIds) ? { chatInstanceIds: row.chatInstanceIds.filter((id): id is string => typeof id === "string") } : {}),
    }];
  });
  return activeRunnerGeneration(parsed);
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
  return [facts.state, facts.os ?? "", facts.macPhase ?? "", facts.machineType ?? "", facts.resources?.cpu ?? "", facts.resources?.memoryGb ?? "", facts.unsupported?.join(",") ?? "", facts.unavailable ? 1 : 0, facts.signedOut ? 1 : 0, facts.restart ?? "", facts.updateFailed ?? ""].join("\u0001");
}

function signature(
  computers: readonly AdeCloudLaneComputer[],
  cloudComputers: readonly AdeCloudComputerId[],
  runners: readonly AdeCloudRunnerComputer[],
): string {
  return [
    ...computers.map((computer) => [computer.instanceId, computer.laneId, computer.laneName, computer.projectOrigin ?? "", computer.machineKey ?? "", computer.state, computer.os ?? "", computer.macPhase ?? "", computer.unsupported?.join(",") ?? "", computer.unavailable ? 1 : 0, computer.signedOut ? 1 : 0, computer.restart ?? "", computer.updateFailed ?? "", computer.formerMachineKeys?.join(",") ?? ""].join("\u0001")),
    ...cloudComputers.map((computer) => `box\u0001${computer.instanceId}\u0001${computer.machineKey ?? ""}\u0001${computer.botId ?? ""}\u0001${computer.hasLane ? "lane" : ""}\u0001${computer.signedOut ? 1 : 0}\u0001${computer.facts ? factsSignature(computer.facts) : ""}`),
    ...runners.map((runner) => `run\u0001${runner.instanceId}\u0001${runner.chatId ?? ""}\u0001${runner.laneId ?? ""}\u0001${runner.runnerGeneration ?? ""}\u0001${runner.name}\u0001${runner.projectOrigin ?? ""}\u0001${runner.machineKey ?? ""}\u0001${runner.chatInstanceIds?.join(",") ?? "?"}\u0001${factsSignature(runner)}`),
  ].join("\u0002");
}

function factsOf(machine: CloudMachine): AdeCloudComputerFacts {
  const macPhase = machine.os === "mac" ? cloudMacPhaseOf(machine.mac, machine.status) : null;
  const restart = cloudComputerRestartOf(machine);
  return {
    state: machine.state,
    ...(machine.os === "mac" ? { os: "mac" as const } : {}),
    ...(macPhase ? { macPhase } : {}),
    ...(machine.type ? { machineType: machine.type } : {}),
    ...(machine.resources ? { resources: machine.resources } : {}),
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
      ...(machine.botId?.trim() ? { botId: machine.botId.trim() } : {}),
      ...((machine as CloudLaneMachine).lane ? { hasLane: true as const } : {}),
      ...(machine.signedOut ? { signedOut: true as const } : {}),
      ...(!(machine as CloudLaneMachine).lane && !cloudRunnerOwnerOf(machine) ? { facts: factsOf(machine) } : {}),
    }))
    .sort((a, b) => a.instanceId.localeCompare(b.instanceId));
  const runners: AdeCloudRunnerComputer[] = activeRunnerGeneration(machines.flatMap((machine): AdeCloudRunnerComputer[] => {
    const owner = cloudRunnerOwnerOf(machine);
    if (!owner) return [];
    return [{
      ...factsOf(machine),
      instanceId: machine.instanceId,
      chatId: owner.kind === "chat" ? owner.chatId : null,
      laneId: owner.kind === "lane" ? owner.laneId : null,
      name: machine.name?.trim() || (machine.os === "mac" ? CLOUD_MAC_NAME : ADE_CLOUD_NAME),
      projectOrigin: machine.runnerProjectOrigin ?? null,
      machineKey: machine.machineKey?.trim() || null,
      runnerGeneration: runnerGenerationOf(machine.runnerGeneration),
      ...(machine.runnerChatInstanceIds ? { chatInstanceIds: machine.runnerChatInstanceIds } : {}),
    }];
  }))
    .sort((a, b) => a.instanceId.localeCompare(b.instanceId));
  noteCloudLaneComputers(computers, cloudComputers, runners);
}

function noteCloudLaneComputers(
  computers: readonly AdeCloudLaneComputer[],
  cloudComputers: readonly AdeCloudComputerId[] = state.cloudComputers,
  runners: readonly AdeCloudRunnerComputer[] = state.runners,
  /** When the account's computers were read; a change this window makes itself is no read. */
  readAtMs: number | null = Date.now(),
): void {
  if (
    state.known
    && readAtMs !== null
    && cloudLaneIndexFresh(readAtMs)
    && signature(computers, cloudComputers, runners) === signature(state.computers, state.cloudComputers, state.runners)
  ) {
    // Same list and already fresh: extend the timestamp without redrawing listeners.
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
      laneId: r.laneId,
      runnerGeneration: r.runnerGeneration,
      name: r.name,
      projectOrigin: r.projectOrigin,
      machineKey: r.machineKey,
      state: r.state,
      ...(r.os ? { os: r.os } : {}),
      ...(r.chatInstanceIds ? { chatInstanceIds: r.chatInstanceIds } : {}),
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
  const key = machine.machineKey?.trim().toLowerCase() ?? "";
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
  const forgottenBefore = forgotten.size;
  const normalizedId = instanceId.trim().toLowerCase();
  if (normalizedId) forgotten.add(normalizedId);
  for (const key of [gone?.machineKey, machineKey]) {
    const normalizedKey = key?.trim().toLowerCase();
    if (normalizedKey) forgotten.add(normalizedKey);
  }
  const computers = state.computers.filter((computer) => computer.instanceId !== instanceId);
  const cloudComputers = state.cloudComputers.filter((computer) => computer.instanceId !== instanceId);
  // A chat that borrowed lives there no longer: a delete question counts only the computers that stay.
  const runners = state.runners.filter((runner) => runner.instanceId !== instanceId)
    .map((runner) => (runner.chatInstanceIds?.includes(instanceId) ? { ...runner, chatInstanceIds: runner.chatInstanceIds.filter((id) => id !== instanceId) } : runner));
  if (computers.length === state.computers.length && cloudComputers.length === state.cloudComputers.length
    && runners.length === state.runners.length && runners.every((runner, index) => runner === state.runners[index])) {
    if (forgotten.size !== forgottenBefore) {
      state = { ...state };
      emit();
    }
    return;
  }
  noteCloudLaneComputers(computers, cloudComputers, runners, state.readAtMs);
}

/** Whether this window read the account's computers itself: until then the index is the copy it kept. */
export function adeCloudLaneIndexRead(): boolean {
  return state.readAtMs !== null;
}

/** Timestamp (ms) of the last live cloud-computers read in this window, or null if none yet. */
export function adeCloudLaneIndexReadAtMs(): number | null {
  return state.readAtMs;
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

function runnerOsOf(runner: Pick<AdeCloudRunnerComputer, "os">): "linux" | "mac" {
  return runner.os === "mac" ? "mac" : "linux";
}

function runnerOwnerKeyOf(runner: AdeCloudRunnerComputer): string {
  if (runner.laneId) return `lane:${runner.laneId}`;
  if (runner.chatId) return `chat:${runner.chatId}`;
  return "";
}

/** One active generation per owner and OS: an older generation never stands beside the replacement. */
function activeRunnerGeneration(runners: readonly AdeCloudRunnerComputer[]): AdeCloudRunnerComputer[] {
  const groups = new Map<string, AdeCloudRunnerComputer[]>();
  for (const runner of runners) {
    const key = `${runnerOwnerKeyOf(runner)}\u0000${runnerOsOf(runner)}`;
    const group = groups.get(key);
    if (group) group.push(runner);
    else groups.set(key, [runner]);
  }
  const out: AdeCloudRunnerComputer[] = [];
  for (const group of groups.values()) {
    const generations = group.map((runner) => runner.runnerGeneration).filter((value): value is number => value != null);
    if (!generations.length) {
      out.push(...group);
      continue;
    }
    const newest = Math.max(...generations);
    out.push(...group.filter((runner) => runner.runnerGeneration === newest));
  }
  return out;
}

function sortCloudRunners(runners: readonly AdeCloudRunnerComputer[], preferLane = false): AdeCloudRunnerComputer[] {
  const ownerRank = (runner: AdeCloudRunnerComputer) => (runner.laneId != null ? 0 : 1);
  return runners.slice().sort(
    (a, b) => runnerPriority(a) - runnerPriority(b)
      || (preferLane ? ownerRank(a) - ownerRank(b) : 0)
      || ((a.os === "mac" ? 1 : 0) - (b.os === "mac" ? 1 : 0))
      || (b.runnerGeneration ?? -1) - (a.runnerGeneration ?? -1)
      || a.instanceId.localeCompare(b.instanceId),
  );
}

/** All live (non-deleting) legacy chat-owned DAEX Cloud runners owned by any chat in `chatIds`, running first. */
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
  const matching = runners.filter((runner) => runner.chatId != null && runner.laneId == null && ids.has(runner.chatId) && runner.state !== "deleting");
  if (!matching.length) return EMPTY_RUNNERS;
  return sortCloudRunners(activeRunnerGeneration(matching));
}

/** All live (non-deleting) legacy chat-owned DAEX Cloud runners owned by `chatId`, running first. */
export function cloudRunnersForChat(
  chatId: string | null | undefined,
  runners: readonly AdeCloudRunnerComputer[] = state.runners,
): readonly AdeCloudRunnerComputer[] {
  const id = chatId?.trim();
  if (!id) return EMPTY_RUNNERS;
  return cloudRunnersForChats([id], runners);
}

/** All live (non-deleting) lane-owned DAEX Cloud runners owned by any lane in `laneIds`, running first. */
export function cloudRunnersForLanes(
  laneIds: Iterable<string | null | undefined>,
  runners: readonly AdeCloudRunnerComputer[] = state.runners,
): readonly AdeCloudRunnerComputer[] {
  if (!runners.length) return EMPTY_RUNNERS;
  const ids = new Set<string>();
  for (const raw of laneIds) {
    const id = raw?.trim();
    if (id) ids.add(id);
  }
  if (ids.size === 0) return EMPTY_RUNNERS;
  const matching = runners.filter((runner) => runner.laneId != null && runner.chatId == null && ids.has(runner.laneId) && runner.state !== "deleting");
  if (!matching.length) return EMPTY_RUNNERS;
  return sortCloudRunners(activeRunnerGeneration(matching));
}

/** All live (non-deleting) lane-owned DAEX Cloud runners owned by `laneId`, running first. */
export function cloudRunnersForLane(
  laneId: string | null | undefined,
  runners: readonly AdeCloudRunnerComputer[] = state.runners,
): readonly AdeCloudRunnerComputer[] {
  const id = laneId?.trim();
  if (!id) return EMPTY_RUNNERS;
  return cloudRunnersForLanes([id], runners);
}

/**
 * All live (non-deleting) borrowed runners a session can see: its legacy
 * chat-owned runners and, only for a real lane id, its lane's shared runners.
 * Personal chats pass no lane: their internal workspace lane is never a lane
 * owner. One active generation per owner and OS is kept; the result is
 * deduplicated by instance id.
 */
export function cloudRunnersForSession(
  chatId: string | null | undefined,
  laneId: string | null | undefined,
  runners: readonly AdeCloudRunnerComputer[] = state.runners,
): readonly AdeCloudRunnerComputer[] {
  if (!runners.length) return EMPTY_RUNNERS;
  const chat = chatId?.trim() ?? "";
  const lane = laneId?.trim() ?? "";
  if (!chat && !lane) return EMPTY_RUNNERS;
  const byInstance = new Map<string, AdeCloudRunnerComputer>();
  for (const runner of runners) {
    if (runner.state === "deleting") continue;
    const ownedByChat = Boolean(chat && runner.chatId === chat && runner.laneId == null);
    const ownedByLane = Boolean(lane && runner.laneId === lane && runner.chatId == null);
    if (!ownedByChat && !ownedByLane) continue;
    byInstance.set(runner.instanceId, runner);
  }
  if (byInstance.size === 0) return EMPTY_RUNNERS;
  return sortCloudRunners(activeRunnerGeneration([...byInstance.values()]), true);
}

/** Inputs for choosing one borrowed runner for a sending session. */
export type ActiveCloudRunnerInput = {
  chatId?: string | null;
  /** The session's real lane id; null for a personal chat or a chat with no lane. */
  laneId?: string | null;
  /** The chat's or lane's own DAEX Cloud computer: a Cloud chat covers its own computer, never a runner. */
  ownCloudInstanceId?: string | null;
  /** Machine keys, most recently used first, so the runner this session used last wins. */
  recentMachineKeys?: readonly string[] | null;
};

/** Most recently used machine keys first, one per key (for `ActiveCloudRunnerInput.recentMachineKeys`). */
export function recentRunnerMachineKeys(
  remoteWork: readonly { machineKey?: string | null; lastStartedAt?: string | null }[] | null | undefined,
): string[] {
  if (!remoteWork?.length) return [];
  const ordered = remoteWork
    .map((use, index) => {
      const parsed = Date.parse(use.lastStartedAt ?? "");
      return { key: use.machineKey?.trim() ?? "", at: Number.isFinite(parsed) ? parsed : 0, index };
    })
    .filter((entry) => entry.key !== "")
    .sort((a, b) => b.at - a.at || a.index - b.index);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const { key } of ordered) {
    const normalized = key.toLowerCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(key);
  }
  return out;
}

/**
 * The one currently active (`running` or `starting`) borrowed runner a session
 * may use for Pricing v3: a legacy chat-owned runner or the real lane's runner.
 * Null when the session's own DAEX Cloud computer covers it, or when every
 * runner it can see is resting/stopped/errored. `recentMachineKeys` prefers the
 * runner most recently used by the session; the rest breaks ties stably.
 */
export function activeCloudRunnerForSession(
  input: ActiveCloudRunnerInput,
  runners?: readonly AdeCloudRunnerComputer[],
): AdeCloudRunnerComputer | null {
  // Require a live read in this window before treating the module's runner list
  // as active so stale localStorage copies can never trigger ads or send text.
  if (runners === undefined && state.readAtMs === null) return null;
  const ownCloudId = input.ownCloudInstanceId?.trim() ?? "";
  if (ownCloudId) return null;
  const live = cloudRunnersForSession(input.chatId, input.laneId, runners ?? state.runners)
    .filter((runner) => (runner.state === "running" || runner.state === "starting") && runner.instanceId !== ownCloudId);
  if (!live.length) return null;
  for (const key of input.recentMachineKeys ?? []) {
    const wanted = key?.trim();
    if (!wanted) continue;
    const used = live.find((runner) => runner.machineKey != null && sameMachineKey(runner.machineKey, wanted));
    if (used) return used;
  }
  return live[0] ?? null;
}

/**
 * The currently active (`running` or `starting`) legacy chat-owned DAEX Cloud
 * runner owned by `chatId`, or null when all runners are asleep/stopped/errored.
 */
export function activeCloudRunnerForChat(
  chatId: string | null | undefined,
  runners?: readonly AdeCloudRunnerComputer[],
): AdeCloudRunnerComputer | null {
  if (runners === undefined && state.readAtMs === null) return null;
  const live = cloudRunnersForChat(chatId, runners ?? state.runners);
  return live.find((runner) => runner.state === "running" || runner.state === "starting") ?? null;
}

/** The active (or sleeping) legacy chat-owned borrowed runner owned by `chatId`, preferring running over stopped. */
export function cloudRunnerForChat(
  chatId: string | null | undefined,
  runners: readonly AdeCloudRunnerComputer[] = state.runners,
): AdeCloudRunnerComputer | null {
  return cloudRunnersForChat(chatId, runners)[0] ?? null;
}

/** The active (or sleeping) runner visible to a session (legacy chat or real lane), preferring running over stopped. */
export function cloudRunnerForSession(
  chatId: string | null | undefined,
  laneId: string | null | undefined,
  runners: readonly AdeCloudRunnerComputer[] = state.runners,
): AdeCloudRunnerComputer | null {
  return cloudRunnersForSession(chatId, laneId, runners)[0] ?? null;
}

// Per-session referentially stable cache keyed on `state.runners` so `useSyncExternalStore`
// returns the exact same array reference when `state.runners` hasn't changed.
let runnersBySessionCacheSource: readonly AdeCloudRunnerComputer[] | null = null;
const runnersBySessionCache = new Map<string, readonly AdeCloudRunnerComputer[]>();

function cachedCloudRunnersForSession(chatId: string | null | undefined, laneId: string | null | undefined): readonly AdeCloudRunnerComputer[] {
  const chat = chatId?.trim() ?? "";
  const lane = laneId?.trim() ?? "";
  if (!chat && !lane) return EMPTY_RUNNERS;
  if (runnersBySessionCacheSource !== state.runners) {
    runnersBySessionCacheSource = state.runners;
    runnersBySessionCache.clear();
  }
  const key = `${chat}\u0000${lane}`;
  const hit = runnersBySessionCache.get(key);
  if (hit) return hit;
  const computed = cloudRunnersForSession(chat, lane, state.runners);
  runnersBySessionCache.set(key, computed);
  return computed;
}

/** Follows all live runners a session can borrow: its legacy chat runners and its real lane's runners. */
export function useCloudRunnersForSession(
  chatId: string | null | undefined,
  laneId: string | null | undefined,
): readonly AdeCloudRunnerComputer[] {
  const get = useCallback(() => cachedCloudRunnersForSession(chatId, laneId), [chatId, laneId]);
  const active = Boolean(chatId?.trim() || laneId?.trim());
  return useSyncExternalStore(
    active ? subscribeAdeCloudLaneComputers : NOOP_SUBSCRIBE,
    get,
    () => EMPTY_RUNNERS,
  );
}

/** Follows all live (non-deleting) legacy chat-owned borrowed DAEX Cloud runners owned by `chatId`. */
export function useCloudRunnersForChat(chatId: string | null | undefined): readonly AdeCloudRunnerComputer[] {
  return useCloudRunnersForSession(chatId, null);
}

/** Follows the currently active (`running`/`starting`) borrowed runner for a session (one target, own Cloud computer excluded). */
export function useActiveCloudRunnerForSession(input: ActiveCloudRunnerInput): AdeCloudRunnerComputer | null {
  const chatId = input.chatId ?? null;
  const laneId = input.laneId ?? null;
  const ownCloudInstanceId = input.ownCloudInstanceId ?? null;
  const recentKey = (input.recentMachineKeys ?? []).join("\u0001");
  const recentRef = useRef<readonly string[]>(input.recentMachineKeys ?? []);
  recentRef.current = input.recentMachineKeys ?? [];
  const get = useCallback(
    () => activeCloudRunnerForSession({ chatId, laneId, ownCloudInstanceId, recentMachineKeys: recentRef.current }),
    [chatId, laneId, ownCloudInstanceId, recentKey],
  );
  const active = Boolean(chatId?.trim() || laneId?.trim()) && !ownCloudInstanceId?.trim();
  return useSyncExternalStore(
    active ? subscribeAdeCloudLaneComputers : NOOP_SUBSCRIBE,
    get,
    () => null,
  );
}

/** Follows the currently active (`running`/`starting`) legacy chat-owned borrowed DAEX Cloud runner owned by `chatId`. */
export function useActiveCloudRunnerForChat(chatId: string | null | undefined): AdeCloudRunnerComputer | null {
  const get = useCallback(() => activeCloudRunnerForChat(chatId), [chatId]);
  return useSyncExternalStore(
    chatId ? subscribeAdeCloudLaneComputers : NOOP_SUBSCRIBE,
    get,
    () => null,
  );
}

/** Follows the legacy chat-owned borrowed DAEX Cloud runner owned by `chatId`, redrawing only when that chat's runner changes. */
export function useCloudRunnerForChat(chatId: string | null | undefined): AdeCloudRunnerComputer | null {
  const get = useCallback(() => cloudRunnerForChat(chatId), [chatId]);
  return useSyncExternalStore(
    chatId ? subscribeAdeCloudLaneComputers : NOOP_SUBSCRIBE,
    get,
    () => null,
  );
}

/** Follows the borrowed runner visible to a session (legacy chat or real lane), redrawing when its runner changes. */
export function useCloudRunnerForSession(
  chatId: string | null | undefined,
  laneId: string | null | undefined,
): AdeCloudRunnerComputer | null {
  const get = useCallback(() => cloudRunnerForSession(chatId, laneId), [chatId, laneId]);
  const active = Boolean(chatId?.trim() || laneId?.trim());
  return useSyncExternalStore(
    active ? subscribeAdeCloudLaneComputers : NOOP_SUBSCRIBE,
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

