import { Play, SpinnerGap } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { MediaLightbox } from "../ui/MediaLightbox";
import type { CloudSavedChatProofResult } from "../../../shared/cloudSavedChats";
import { savedChatLocation, savedChatLocationForSession } from "../../state/cloudSavedChats";
import { registerAccountOwnedCache, useAccountOwnedDropEpoch } from "../../state/accountOwnedCaches";
import { accountReadStamp, isAccountReadCurrent } from "../../state/accountScopedStorage";
import { readHelperSavedProof } from "../../state/savedChatHelpers";
import { Button } from "../ui/Button";
import { cn } from "../ui/cn";
import { useChatRuntimeScope } from "./ChatRuntimeScope";
import { chatMachineReach, useChatMachineWake } from "./useChatMachineWake";
import {
  proofImageDimensionsKey,
  rememberChatImageDimensions,
  reservedProofImageStyle,
} from "./chatImageDimensions";

/**
 * Proof an ADE Cloud computer saved with a chat's copy (`cloudProofSave.ts`,
 * soon after an answer cites it, and again before the computer rests): the
 * cited picture, or a still of a cited video. Read from the account
 * (`window.ade.cloud.savedChats.readProof`), so it never wakes the computer.
 * A cloud chat's picture is read here first, awake or not: viewing it never
 * wakes the computer or keeps it awake. A video plays only from the computer.
 */
export type SavedChatProofState =
  | { status: "off" }
  | { status: "loading" }
  | { status: "none" }
  | { status: "ready"; proof: CloudSavedChatProofResult };

/**
 * What answered, by saved copy and artifact. A "none" is asked again after
 * `NONE_KEPT_MS` (a later save may add it), and at once once the computer
 * rests or wakes (`tag`): the computer saves a cited picture a few seconds
 * after the turn, so a "none" read while it was awake is no answer for its rest.
 */
const answers = new Map<string, { at: number; proof: CloudSavedChatProofResult | null; tag: ReachTag }>();
type ReachTag = "up" | "rest";
const pending = new Map<string, Promise<CloudSavedChatProofResult | null>>();
const NONE_KEPT_MS = 5 * 60_000;
/** The pictures kept in memory, as data URL characters (about 40 MiB). The oldest go first. */
const KEPT_CHARS = 40 * 1024 * 1024;
let keptChars = 0;

registerAccountOwnedCache("cloud: saved proof pictures", () => {
  answers.clear();
  pending.clear();
  keptChars = 0;
});

function remember(key: string, proof: CloudSavedChatProofResult | null, tag: ReachTag): void {
  const old = answers.get(key);
  if (old?.proof) keptChars -= old.proof.dataUrl.length;
  answers.delete(key);
  answers.set(key, { at: Date.now(), proof, tag });
  if (proof) keptChars += proof.dataUrl.length;
  for (const [oldest, entry] of answers) {
    if (keptChars <= KEPT_CHARS || oldest === key) break;
    if (entry.proof) keptChars -= entry.proof.dataUrl.length;
    answers.delete(oldest);
  }
}

function cached(key: string, tag: ReachTag): { proof: CloudSavedChatProofResult | null } | null {
  const entry = answers.get(key);
  if (!entry) return null;
  if (!entry.proof && (entry.tag !== tag || Date.now() - entry.at > NONE_KEPT_MS)) return null;
  return entry;
}

/**
 * The saved copy of one cited proof, asked for only when `wanted` and the
 * chat's machine is an ADE Cloud computer (awake, asleep or gone). The
 * account machine key comes from the chat's own saved location, else from
 * the chat's own cloud computer, never from the tab's machine; an account
 * read, so no pin.
 */
export function useSavedChatProof(artifactId: string, wanted: boolean): SavedChatProofState {
  const scope = useChatRuntimeScope();
  const machine = useChatMachineWake();
  const reach = chatMachineReach(machine);
  const sessionId = scope.sessionId;
  const asked = wanted && sessionId != null && (reach != null || machine.cloud === true);
  const location = asked
    ? savedChatLocation(scope.pin, sessionId, () => false) ?? savedChatLocationForSession(sessionId)
    : null;
  const readProof = window.ade?.cloud?.savedChats?.readProof;
  // An awake computer's chats are not in the saved list (the live list owns
  // them): its copy is under the computer's own key and the chat's id.
  const machineKey = location?.readMachineKey ?? (asked ? machine.cloudMachineKey ?? null : null);
  const chatId = location?.chatId ?? (asked ? sessionId : null);
  const key = machineKey && chatId && readProof ? `${machineKey}\0${chatId}\0${artifactId}` : null;
  const tag: ReachTag = reach == null ? "up" : "rest";
  return useAccountProof(key, tag, () => readProof!({ machineKey: machineKey!, chatId: chatId!, artifactId }));
}

/**
 * The copy one of the chat's helpers saved, for a proof the chat's own places
 * don't have (`readHelperSavedProof`): asked for only when `wanted`, on any
 * machine the chat runs on. An account read, so no computer wakes.
 */
export function useHelperSavedProof(artifactId: string, wanted: boolean): SavedChatProofState {
  const sessionId = useChatRuntimeScope().sessionId;
  const readable = window.ade?.cloud?.savedChats?.readProof != null;
  const key = wanted && sessionId && readable ? `helpers\0${sessionId}\0${artifactId}` : null;
  return useAccountProof(key, "up", () => readHelperSavedProof(sessionId!, artifactId), HELPER_ASKED_AGAIN_MS);
}

/** A Lead can cite a picture moments before its helper's computer saved it: an open citation asks again after these waits. */
const HELPER_ASKED_AGAIN_MS = [15_000, 60_000] as const;
const NEVER_ASKED_AGAIN: readonly number[] = [];

/**
 * One account read, shared by every citation with the same `key` and kept in
 * `answers`; null reads nothing. A "none" is asked again after each wait of
 * `askAgainMs`, and stays "none" meanwhile.
 */
function useAccountProof(
  key: string | null,
  tag: ReachTag,
  read: () => Promise<CloudSavedChatProofResult | null>,
  askAgainMs: readonly number[] = NEVER_ASKED_AGAIN,
): SavedChatProofState {
  const accountEpoch = useAccountOwnedDropEpoch(key != null);
  const [answer, setAnswer] = useState<{ epoch: number; key: string; tag: ReachTag; proof: CloudSavedChatProofResult | null } | null>(null);
  // `key` names everything the read asks for, so the effect follows it alone.
  const readRef = useRef(read);
  readRef.current = read;
  const [again, setAgain] = useState({ epoch: accountEpoch, key, count: 0 });
  const count = again.epoch === accountEpoch && again.key === key ? again.count : 0;

  useEffect(() => {
    if (!key) return;
    const stamp = accountReadStamp();
    let cancelled = false;
    let timer: number | undefined;
    const show = (proof: CloudSavedChatProofResult | null) => {
      if (!isAccountReadCurrent(stamp)) return;
      setAnswer({ epoch: accountEpoch, key, tag, proof });
      const wait = askAgainMs[count];
      if (!proof && wait != null) timer = window.setTimeout(() => setAgain({ epoch: accountEpoch, key, count: count + 1 }), wait);
    };
    const stop = () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    const known = cached(key, tag);
    if (known && (known.proof || count === 0)) {
      show(known.proof);
      return stop;
    }
    let request = pending.get(key);
    if (!request) {
      // Only an answer is remembered ("none saved" included); a failed read shows
      // nothing now and is asked again the next time the citation shows.
      request = readRef.current()
        .then((proof) => {
          // Another account signed in meanwhile: this picture is not theirs.
          if (!isAccountReadCurrent(stamp)) return null;
          remember(key, proof, tag);
          return proof;
        }, (error: unknown) => {
          console.warn("[cloud] reading a saved proof failed", error instanceof Error ? error.message : String(error));
          return null;
        })
        .finally(() => {
          if (pending.get(key) === request) pending.delete(key);
        });
      pending.set(key, request);
    }
    void request.then((proof) => {
      if (!cancelled) show(proof);
    });
    return stop;
  }, [accountEpoch, askAgainMs, count, key, tag]);

  if (!key) return { status: "off" };
  const known = answer?.epoch === accountEpoch && answer.key === key && (answer.proof || answer.tag === tag)
    ? answer
    : cached(key, tag);
  if (!known) return { status: "loading" };
  return known.proof ? { status: "ready", proof: known.proof } : { status: "none" };
}

/**
 * The saved picture where the live proof would be. A video shows its still
 * with "Wake to play" while the computer sleeps; the video itself plays only
 * from the computer. A picture opens full size on a click. Spans only: it
 * sits inside a paragraph.
 */
export function SavedProofPicture({ artifactId, proof, label, compact = false, fromHelper = false, onWake }: {
  artifactId: string;
  proof: CloudSavedChatProofResult;
  label: string;
  compact?: boolean;
  /** A helper's copy (`useHelperSavedProof`): it says nothing of the chat's own computer. */
  fromHelper?: boolean;
  /** Wakes the chat's computer, then shows the live proof. Null when it can't wake (deleted). */
  onWake: (() => void) | null;
}) {
  const scope = useChatRuntimeScope();
  const machine = useChatMachineWake();
  const reach = chatMachineReach(machine);
  const [open, setOpen] = useState(false);
  const video = proof.source === "video";
  const mediaHeight = compact ? "max-h-[300px]" : "max-h-[440px]";
  const dimsKey = proofImageDimensionsKey(artifactId);
  const reservedStyle = reservedProofImageStyle(artifactId, compact);
  // An awake computer's picture shown from the account copy needs no note: it is the same picture.
  const note = fromHelper
    ? video ? "A still from the video. The video is on the computer of the chat that made it." : null
    : video
      ? reach === "gone"
        ? `A still from the video. The video was on ${scope.machineName}, which was deleted.`
        : `A still from the video, saved while ${scope.machineName} rests.`
      : reach === "gone"
        ? `Saved copy. ${scope.machineName} was deleted.`
        : reach != null
          ? `Saved copy, shown while ${scope.machineName} rests.`
          : null;
  const picture = (
    <img
      src={proof.dataUrl}
      alt={label}
      style={reservedStyle}
      onLoad={(event) => rememberChatImageDimensions(dimsKey, event.currentTarget.naturalWidth, event.currentTarget.naturalHeight)}
      className={cn("m-0 block h-auto max-w-full object-contain", mediaHeight)}
    />
  );
  return (
    <span data-saved-proof="" className="block min-w-0">
      <span className="relative block w-fit max-w-full overflow-hidden rounded-xl border border-fg/[0.07] bg-black/25">
        {video ? picture : (
          <button
            type="button"
            className="block max-w-full focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-violet-300/45"
            aria-label={`Enlarge ${label}`}
            onClick={() => setOpen(true)}
          >
            {picture}
          </button>
        )}
        {video && onWake && reach !== "gone" ? (
          <span className="absolute inset-0 flex items-center justify-center bg-black/30">
            <Button type="button" variant="outline" size="sm" casing="sentence" disabled={reach === "waking"} onClick={onWake}>
              {reach === "waking" ? <SpinnerGap size={14} className="animate-spin" aria-hidden /> : <Play size={14} weight="fill" aria-hidden />}
              {reach === "waking" ? (machine.mac ? "Starting…" : "Waking…") : reach == null ? "Play" : machine.mac ? "Start to play" : "Wake to play"}
            </Button>
          </span>
        ) : null}
      </span>
      {note ? (
        <span className="mt-1 block font-sans text-[length:calc(var(--chat-font-size)*10/14)] not-italic text-muted-fg/55">
          {note}
          {machine.error && reach === "asleep" ? ` ${machine.error}` : ""}
        </span>
      ) : null}
      {open && !video ? (
        <MediaLightbox src={proof.dataUrl} kind="image" title={label} onClose={() => setOpen(false)} />
      ) : null}
    </span>
  );
}
