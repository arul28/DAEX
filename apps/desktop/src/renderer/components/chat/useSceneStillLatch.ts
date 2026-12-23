import { useEffect, useRef, useState } from "react";

import { useChatRuntimeScope } from "./ChatRuntimeScope";
import { useLocalSceneStill } from "./sceneLocalCache";
import {
  useSceneStillPreview,
  useSceneStillRecord,
  useSessionStillsReady,
} from "./sceneStillStore";

/**
 * How long a local settled mount waits to learn whether it has a still before
 * it gives up and runs the scene instead.
 *
 * Remote chats never block iframe boot on this timer: they hit the local
 * IndexedDB/RAM still cache at 0 ms, or start rendering the scene immediately
 * while any remote artifact lookup finishes in the background.
 *
 * It bounds the local INDEX LISTING only. Once the index has named a record,
 * the question is no longer whether a picture exists; see {@link useSceneStillLatch}.
 */
export const SCENE_STILL_INDEX_WAIT_MS = 1_500;

export type SceneStillLatch = {
  /**
   * The scene already ran and left a picture: start from it, and when the
   * frame comes up, bring the scene back restored (no replayed entrance).
   */
  rehydrated: boolean;
  /** Not yet knowable. Draw a placeholder; do not run anything. */
  undecided: boolean;
  /** The picture, when there is one to draw. */
  storedStillSrc: string | null;
  /** The theme-matched picture from this device's local cache, when present. */
  localStillSrc: string | null;
  /** True while a remote still index or preview lookup is still in flight. */
  stillPending: boolean;
};

/**
 * Whether this mount starts from a picture the scene already left.
 *
 * Latched on the FIRST render that can answer rather than derived, because
 * `live` going false at the end of a turn must not turn a scene the user just
 * watched play into a "rehydrated" one. Only a mount that begins settled —
 * scrollback, a remount, a reopened chat — starts from its picture.
 *
 * Four ways to reach an answer, and the order is the whole design:
 *
 *  - A LOCAL CACHE HIT (`sceneLocalCache`, keyed by `scopeKey + themeKey`) or
 *    in-memory/disk PICTURE. 0 ms, nothing to wait for, skips remote listing.
 *  - A RECORD, with its bytes still in flight. A record is proof the code
 *    already ran and left a file, so this rehydrates and holds a placeholder
 *    until the bytes land.
 *  - A REMOTE CHAT WITH NO LOCAL HIT. Never hold a blank placeholder waiting
 *    on cross-machine `listArtifacts`: boot the scene immediately while the
 *    remote lookup runs in the background (if a still lands before the iframe
 *    reports `ready`, it still covers the booting frame cleanly).
 *  - NEITHER on a local chat, with the index settled — or the wait below run
 *    out. Run the scene.
 *
 * A live mount never waits, and neither does a mount with no scope key: the
 * index is keyed by that key, so there is nothing it could ever be asked about
 * and waiting left reasoning and plan-approval scenes permanently blank.
 */
export function useSceneStillLatch({
  sessionId,
  scopeKey,
  live,
  themeKey = null,
}: {
  sessionId: string | null;
  scopeKey: string | null;
  live: boolean;
  themeKey?: string | null;
}): SceneStillLatch {
  const { isRemote } = useChatRuntimeScope();
  const localStillSrc = useLocalSceneStill(scopeKey, themeKey);
  const hasLocalStill = Boolean(localStillSrc);
  const storedStill = useSceneStillRecord(sessionId, scopeKey, { skipFetch: hasLocalStill });
  const { src: brokerStillSrc, pending: pictureInFlight } = useSceneStillPreview(
    storedStill,
    { skipRemoteRead: hasLocalStill },
  );
  const storedStillSrc = localStillSrc ?? brokerStillSrc;
  const storedStillReady = useSessionStillsReady(sessionId);

  const rehydrateRef = useRef<boolean | null>(null);
  /**
   * True once this mount has actually SHOWN a picture.
   *
   * The re-decision below exists for a promise that was broken — a record whose
   * bytes never arrived. A mount that already had the bytes is a different
   * story: if its preview were ever to go away again (a store reset, a cache
   * eviction, a re-render that lands between two store states) the rule as
   * written would read that as "no picture" and start running the scene's code
   * underneath a user who was looking at its still. Cheap insurance against a
   * class of bug rather than a fix for a known one.
   */
  const hadPictureRef = useRef(false);
  const [indexWaitExpired, setIndexWaitExpired] = useState(false);

  const hasPicture = Boolean(storedStillSrc);
  if (hasPicture) hadPictureRef.current = true;
  const pictureComing = !hasLocalStill && Boolean(storedStill?.record) && pictureInFlight;
  // "The index has answered AND no picture is coming."
  const indexAnswered = storedStillReady && !hasPicture && !pictureComing;
  // Remote chats never block iframe boot on cross-machine `listArtifacts`.
  const skipRemoteIndexWait = isRemote && !hasPicture && !pictureComing;
  if (
    rehydrateRef.current === null
    && (
      live
      || !scopeKey
      || hasPicture
      || pictureComing
      || indexAnswered
      || indexWaitExpired
      || skipRemoteIndexWait
    )
  ) {
    rehydrateRef.current = !live && (hasPicture || pictureComing);
  }
  // A preview that came back EMPTY is an answer, not a wait.
  if (rehydrateRef.current === true && !hadPictureRef.current && !hasPicture && !pictureComing) {
    rehydrateRef.current = false;
  }
  const undecided = rehydrateRef.current === null;
  const hasSessionId = typeof sessionId === "string" && sessionId.trim().length > 0;
  const stillPending = Boolean(
    !live
    && scopeKey
    && !hasPicture
    && (pictureComing || (isRemote && !storedStillReady && hasSessionId)),
  );

  /**
   * Bounds the local index listing wait so a slow local broker never leaves a
   * settled scene stuck on a blank box.
   */
  useEffect(() => {
    if (!undecided) return;
    const timer = window.setTimeout(() => setIndexWaitExpired(true), SCENE_STILL_INDEX_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [undecided]);

  return {
    rehydrated: rehydrateRef.current === true,
    undecided,
    storedStillSrc,
    localStillSrc,
    stillPending,
  };
}
