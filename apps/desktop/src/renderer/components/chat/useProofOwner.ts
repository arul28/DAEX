import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { isAdeCloudBinding } from "../../../shared/adeCloud/binding";
import { savedChatsMachineKey } from "../../../shared/cloudSavedChats";
import { sameMachineKey } from "../../../shared/machineAddress";
import { sameBindingKey } from "../../lib/pathUtils";
import { useAccountOwnedDropEpoch } from "../../state/accountOwnedCaches";
import { rootAppStoreApi } from "../../state/appStore";
import { cloudConnectionMachineKey } from "../../state/cloudSavedChats";
import { machineOnline } from "../../state/cloudSavedChatsSync";
import { linkEpoch, linkReadyNow, useLinkEpochs, useRemoteConnectionSnapshot } from "../../state/projectMachines";
import {
  findProofOwner,
  helperMachineIds,
  proofOwnerNow,
  subscribeProofOwners,
  type ProofOwner,
  type ProofPeer,
} from "../../state/proofOwners";
import { copyMachineName, pinKeys, useRepositoryTabForBinding } from "../../state/repositoryScope";
import { useRepositoryCopies } from "../../state/useRepositoryCopies";
import { useChatRuntimeScope } from "./ChatRuntimeScope";

const subscribeNothing = () => () => undefined;

/** The other computer known to hold this proof; null while none is, or `wanted` is false. */
export function useKnownProofOwner(artifactId: string, wanted: boolean): ProofOwner | null {
  const read = () => (wanted ? proofOwnerNow(artifactId) : null);
  return useSyncExternalStore(wanted ? subscribeProofOwners : subscribeNothing, read, read);
}

/** What the person's other computers say of a proof the chat's own one doesn't have. */
export type ProofElsewhere =
  | { status: "searching" }
  /**
   * No connected computer has it. `helperNames` are computers not connected
   * now that ran a helper of this chat, `awayNames` the rest of them. Others
   * can have a copy that nobody knows of here (a project not on the account).
   */
  | { status: "absent"; helperNames: string[]; awayNames: string[] }
  | { status: "unanswered"; machineNames: string[]; retry: () => void };

export type ProofOwnerSearchOptions = {
  /**
   * False while the account's helper saved-proof read is still in flight:
   * connected own computers (such as a local or paired Mac helper) are asked
   * immediately without poking awake Cloud computers whose saved copy may
   * answer from the account. Sleeping Cloud computers are never asked either way.
   */
  allowCloudPeers?: boolean;
};

const nameList = (names: readonly string[], joiner: "and" | "or"): string =>
  names.length < 2 ? names[0] ?? "" : `${names.slice(0, -1).join(", ")} ${joiner} ${names[names.length - 1]}`;

/** What the citation says. */
export function proofElsewhereSentence(elsewhere: Exclude<ProofElsewhere, { status: "searching" }>): string {
  if (elsewhere.status === "unanswered") return `Couldn't load this proof from ${nameList(elsewhere.machineNames, "or")}.`;
  const { helperNames, awayNames } = elsewhere;
  if (helperNames.length > 0) {
    return `This proof may be on ${nameList(helperNames, "or")}, which is not connected. It shows here once that computer is back.`;
  }
  if (awayNames.length === 0) return "None of your connected computers has this proof.";
  const away = awayNames.length > 3 ? `${awayNames.length} computers` : nameList(awayNames, "and");
  return `None of your connected computers has this proof. ${away} ${awayNames.length > 1 ? "are" : "is"} not connected.`;
}

/**
 * Looks for a proof on the connected computers that have a copy of the chat's
 * project, once the chat's own computer has answered that it has none. A
 * computer that connects, or whose link comes back, is asked then; one that is
 * off or asleep is never asked and never woken. The found owner goes to
 * `useKnownProofOwner`, which draws the proof.
 */
export function useProofOwnerSearch(artifactId: string, options?: ProofOwnerSearchOptions): ProofElsewhere {
  const allowCloudPeers = options?.allowCloudPeers !== false;
  const scope = useChatRuntimeScope();
  const tab = useRepositoryTabForBinding(scope.binding);
  const copies = useRepositoryCopies(tab);
  const { loaded, snapshot } = useRemoteConnectionSnapshot(true);
  const accountEpoch = useAccountOwnedDropEpoch();
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((count) => count + 1), []);

  const { peers, away, unlisted } = useMemo(() => {
    const byMachineId = rootAppStoreApi.getState().crossMachineLanesByMachineId;
    const helpers = helperMachineIds(scope.sessionId, byMachineId);
    const helperKeysLower = new Set([...helpers].map((id) => id.toLowerCase()));
    const ownMachineKey = scope.pin?.kind === "remote"
      ? (savedChatsMachineKey(scope.pin.targetId) ?? cloudConnectionMachineKey(scope.pin.targetId))
      : null;
    const nextPeers: Array<Omit<ProofPeer, "link">> = [];
    const nextUnlisted: string[] = [];
    const nextAway: Array<{ name: string; helper: boolean }> = [];
    for (const copy of copies) {
      const pin = copy.address;
      // A connected computer can have several checkouts. Only fall back to
      // machine identity when one side has no address for a live checkout.
      const own = pin && scope.pin && !(scope.pin.kind === "remote" && savedChatsMachineKey(scope.pin.targetId))
        ? sameBindingKey(pin.key, scope.pin.key)
        : (scope.pin?.kind === "remote" && scope.pin.targetId === copy.machineId)
          || (ownMachineKey && sameMachineKey(copy.machineKey, ownMachineKey));
      if (own) continue;
      const helper = helperKeysLower.has(copy.machineId.toLowerCase())
        || (copy.machineKey != null && helperKeysLower.has(copy.machineKey.toLowerCase()));
      const name = pin ? copyMachineName(pin, copy.machineName) : copy.machineName;
      // A cloud computer that went to sleep can read as connected for a while.
      const asleep = pin?.kind === "remote"
        && copy.isAdeCloud
        && (byMachineId[pin.targetId]?.online === false || !machineOnline(pin.targetId));
      if (!copy.online || asleep) {
        if (!nextAway.some((entry) => entry.name === name)) nextAway.push({ name, helper });
      } else if (pin && !isAdeCloudBinding(pin)) {
        if (copy.isAdeCloud && !allowCloudPeers) continue;
        // A cloud computer last: its cited pictures are read from the account
        // first, and a read is work for a computer that wants to rest.
        nextPeers.push({ pin, machineName: name, tier: copy.isAdeCloud ? (helper ? 2 : 3) : (helper ? 0 : 1) });
      } else if (!pin && !nextUnlisted.includes(name)) {
        // Connected, and its project list is not here yet: it was not asked.
        const connection = snapshot?.connections.find((entry) => entry.target.id === copy.machineId);
        if (connection && !connection.projects?.length) nextUnlisted.push(name);
      }
    }
    return { peers: nextPeers, away: nextAway, unlisted: nextUnlisted };
  }, [allowCloudPeers, copies, scope.pin, scope.sessionId, snapshot]);

  const peersRef = useRef(peers);
  peersRef.current = peers;
  const targetIds = peers.flatMap(({ pin }) => (pin.kind === "remote" ? [pin.targetId] : []));
  const links = useLinkEpochs(targetIds);
  // Dropped and dialing again: asked when its link is back, or away once that fails.
  const reconnecting = targetIds.some((targetId) => !linkReadyNow(targetId));
  const askKey = [artifactId, accountEpoch, attempt, links, pinKeys(peers.map((peer) => peer.pin))].join("\n");
  const [answer, setAnswer] = useState<{ askKey: string; unanswered: string[] } | null>(null);

  useEffect(() => {
    if (!loaded) return;
    let stopped = false;
    const ready = peersRef.current.flatMap((peer) => {
      if (peer.pin.kind !== "remote") return [{ ...peer, link: "" }];
      return linkReadyNow(peer.pin.targetId) ? [{ ...peer, link: String(linkEpoch(peer.pin.targetId)) }] : [];
    });
    void findProofOwner(artifactId, ready, () => stopped).then((result) => {
      if (stopped || result.status === "found") return;
      setAnswer({ askKey, unanswered: result.status === "unanswered" ? result.machineNames : [] });
    });
    return () => {
      stopped = true;
    };
  }, [artifactId, askKey, loaded]);

  // The computers changed since the answer: they are asked again now.
  if (!loaded || answer?.askKey !== askKey) return { status: "searching" };
  if (reconnecting) return { status: "searching" };
  const unanswered = [...new Set([...answer.unanswered, ...unlisted])];
  if (unanswered.length > 0) return { status: "unanswered", machineNames: unanswered, retry };
  return {
    status: "absent",
    helperNames: away.filter((entry) => entry.helper).map((entry) => entry.name),
    awayNames: away.filter((entry) => !entry.helper).map((entry) => entry.name),
  };
}
