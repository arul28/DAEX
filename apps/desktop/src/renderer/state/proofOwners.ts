import type { ComputerUseArtifactView, OpenProjectBinding } from "../../shared/types";
import { sessionParentOrLauncherId } from "../../shared/sessionSpawnNesting";
import { registerAccountOwnedCache } from "./accountOwnedCaches";
import { accountReadStamp, isAccountReadCurrent } from "./accountScopedStorage";
import type { CrossMachineMachineLanes } from "./appStore";
import { withMachineTimeout } from "./projectMachines";

/**
 * Which of the person's computers holds a cited proof.
 *
 * An answer names a proof by id only. The record and the file are on the
 * computer that made it, and a Lead cites the proof of a helper that ran on
 * another one. The chat's own computer is asked first (`ChatProofCitation`).
 * Only when it has no such proof are the other computers with a copy of the
 * chat's project asked, through pinned reads that change no tab.
 *
 * - Only connected computers are asked: the caller passes no other.
 * - The computer that has the proof is kept for the account signed in, so the
 *   next render reads there at once and asks nobody else.
 */

/**
 * One connected computer with a copy of the project. A lower `tier` is asked
 * first. `link` names its connection: a new connection is asked again.
 */
export type ProofPeer = { pin: OpenProjectBinding; machineName: string; tier: number; link: string };

export type ProofOwner = { pin: OpenProjectBinding; machineName: string; artifact: ComputerUseArtifactView };

export type ProofOwnerSearch =
  | { status: "found"; owner: ProofOwner }
  /** Every computer answered, and none has the proof. */
  | { status: "absent" }
  /** These did not answer, so the proof may be there. */
  | { status: "unanswered"; machineNames: string[] };

type PeerAnswer = ProofOwner | "absent" | "unanswered";

const MAX_KEPT = 500;
/** A computer that said "no such proof" is not asked again for this long on the same connection. */
const ABSENT_KEPT_MS = 60_000;

const owners = new Map<string, ProofOwner>();
const absentAt = new Map<string, number>();
const pending = new Map<string, Promise<PeerAnswer>>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function keep<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > MAX_KEPT) map.delete(map.keys().next().value as string);
}

registerAccountOwnedCache("proof owners", () => {
  owners.clear();
  absentAt.clear();
  pending.clear();
  notify();
});

export function subscribeProofOwners(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The computer known to hold this proof, when it is not the chat's own. */
export function proofOwnerNow(artifactId: string): ProofOwner | null {
  return owners.get(artifactId) ?? null;
}

/** That computer was removed or paired again: its address leads nowhere, so the next look searches again. */
export function forgetProofOwner(owner: ProofOwner): void {
  if (owners.get(owner.artifact.id) !== owner) return;
  owners.delete(owner.artifact.id);
  notify();
}

/** The row for `artifactId`, when its file is there too. A copy can hold the record of a file that is gone. */
function readableRow(rows: readonly ComputerUseArtifactView[], artifactId: string): ComputerUseArtifactView | undefined {
  return rows.find((row) => row.id === artifactId && (row.availability ?? "available") === "available");
}

/** Its file did not load: asks that computer if it still has the proof, and forgets it when it says no. */
export async function recheckProofOwner(owner: ProofOwner): Promise<void> {
  const artifactId = owner.artifact.id;
  const rows = await window.ade.computerUse.listArtifacts({ artifactId, limit: 1 }, owner.pin).catch(() => null);
  if (rows && !readableRow(rows, artifactId)) forgetProofOwner(owner);
}

function askPeer(artifactId: string, peer: ProofPeer): Promise<PeerAnswer> {
  const key = `${peer.pin.key}\0${peer.link}\0${artifactId}`;
  const saidNoAt = absentAt.get(key);
  if (saidNoAt != null && Date.now() - saidNoAt < ABSENT_KEPT_MS) return Promise.resolve("absent");
  const running = pending.get(key);
  if (running) return running;
  const stamp = accountReadStamp();
  const read = (async (): Promise<PeerAnswer> => {
    const rows = await window.ade.computerUse.listArtifacts({ artifactId, limit: 1 }, peer.pin);
    // Another account signed in meanwhile: this answer is not theirs.
    if (!isAccountReadCurrent(stamp)) return "unanswered";
    const artifact = readableRow(rows, artifactId);
    if (!artifact) {
      keep(absentAt, key, Date.now());
      return "absent";
    }
    // A faster computer has it too: its picture is on screen, so it stays the owner.
    const held = owners.get(artifactId);
    if (held && held.pin.key !== peer.pin.key) return held;
    const owner: ProofOwner = { pin: peer.pin, machineName: peer.machineName, artifact };
    // Kept here, not by the search: an answer later than the timeout still counts.
    keep(owners, artifactId, owner);
    notify();
    return owner;
  })();
  const answer: Promise<PeerAnswer> = withMachineTimeout(read, peer.machineName)
    .catch((): PeerAnswer => "unanswered")
    .finally(() => {
      if (pending.get(key) === answer) pending.delete(key);
    });
  pending.set(key, answer);
  return answer;
}

/** The first computer that has the proof, without a wait for the slower ones; else every answer. */
function firstOwner(asked: ReadonlyArray<Promise<PeerAnswer>>): Promise<ProofOwner | PeerAnswer[]> {
  return new Promise((resolve) => {
    for (const answer of asked) {
      void answer.then((value) => {
        if (typeof value === "object") resolve(value);
      });
    }
    void Promise.all(asked).then(resolve as (answers: PeerAnswer[]) => void);
  });
}

/**
 * Asks `peers` for one proof, a tier at a time. Of the ordinary computers, one
 * that already holds another cited proof is asked first: proofs are together.
 * `stopped` true: the citation left the screen, so no further tier is asked.
 */
export async function findProofOwner(
  artifactId: string,
  peers: readonly ProofPeer[],
  stopped: () => boolean = () => false,
): Promise<ProofOwnerSearch> {
  const holders = new Set([...owners.values()].map((owner) => owner.pin.key));
  const tiers = new Map<number, ProofPeer[]>();
  for (const peer of peers) {
    const tier = peer.tier === 1 && holders.has(peer.pin.key) ? 0.5 : peer.tier;
    tiers.set(tier, [...(tiers.get(tier) ?? []), peer]);
  }
  const machineNames: string[] = [];
  const stamp = accountReadStamp();
  for (const tier of [...tiers.keys()].sort((a, b) => a - b)) {
    const known = proofOwnerNow(artifactId);
    if (known) return { status: "found", owner: known };
    // After an account change the other computers are no longer this search's to ask.
    if (stopped() || !isAccountReadCurrent(stamp)) break;
    const asked = tiers.get(tier)!;
    const result = await firstOwner(asked.map((peer) => askPeer(artifactId, peer)));
    if (!Array.isArray(result)) return { status: "found", owner: result as ProofOwner };
    result.forEach((answer, index) => {
      const name = asked[index]!.machineName;
      if (answer === "unanswered" && !machineNames.includes(name)) machineNames.push(name);
    });
  }
  return machineNames.length > 0 ? { status: "unanswered", machineNames } : { status: "absent" };
}

/**
 * The computers that hold a chat below `chatId`: its helpers, and theirs. By
 * union machine id, target id and account key, whichever a copy is listed under.
 */
export function helperMachineIds(
  chatId: string | null,
  byMachineId: Readonly<Record<string, CrossMachineMachineLanes>>,
): ReadonlySet<string> {
  const machines = new Set<string>();
  if (!chatId) return machines;
  const childrenOf = new Map<string, Array<{ id: string; machine: CrossMachineMachineLanes }>>();
  for (const machine of Object.values(byMachineId)) {
    for (const session of machine.sessions) {
      const parent = sessionParentOrLauncherId(session);
      if (!parent) continue;
      const children = childrenOf.get(parent);
      if (children) children.push({ id: session.id, machine });
      else childrenOf.set(parent, [{ id: session.id, machine }]);
    }
  }
  // A Set iterates what is added during the walk, and a cycle adds nothing new.
  const seen = new Set([chatId]);
  for (const id of seen) {
    for (const { id: childId, machine } of childrenOf.get(id) ?? []) {
      seen.add(childId);
      for (const name of [machine.machineId, machine.targetId, machine.accountMachineKey]) {
        if (name) machines.add(name);
      }
    }
  }
  return machines;
}
