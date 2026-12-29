/**
 * Ask the machine a chat runs on to get the picked model's agent ready before
 * Send. A model pick and an `@` model mention are both a sign that the person
 * will use that agent soon, so its missing pinned tool starts to download in
 * the background (`ai.pinnedToolStatus` with `picked`; the machine joins a
 * download that already runs and does nothing when the copy is there).
 *
 * Fire and forget: an offline machine, an old host or a download that is
 * switched off changes nothing here. Send awaits the same download and shows
 * its own state.
 */
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import type { OpenProjectBinding } from "../../shared/types";
import { machineOnline, subscribeCloudConnectionOnline } from "../state/cloudSavedChatsSync";

/** `cli`: the model was picked for a terminal session (Cursor's CLI is its own download). */
export type PrefetchAgentTool = (provider: string | null | undefined, options?: { cli?: boolean }) => void;

/**
 * `chatKey` names the chat the box writes for (null for a draft): the picks of
 * one chat are never asked of another chat's machine. A remote `pin` that is
 * out of reach is never asked, because an ask must not wake it or wait for it.
 * `allowed` is the caller's own part of that: false when the machine rests or
 * does not exist yet.
 */
export function useAgentToolPrefetch(
  pin: OpenProjectBinding | null,
  chatKey: string | null,
  allowed = true,
): PrefetchAgentTool {
  const pinKey = pin?.key ?? null;
  const remoteTargetId = pin?.kind === "remote" ? pin.targetId : null;
  const reachable = useSyncExternalStore(
    subscribeCloudConnectionOnline,
    () => remoteTargetId == null || machineOnline(remoteTargetId),
  );
  const enabled = allowed && reachable;
  const latest = useRef({ pin, enabled });
  latest.current = { pin, enabled };
  /** Picks this composer made, asked again when its machine changes or comes back. */
  const picked = useRef(new Map<string, boolean>());

  const ask = useCallback((provider: string, cli: boolean) => {
    const scope = latest.current;
    if (!scope.enabled) return;
    void Promise.resolve(
      window.ade?.ai?.pinnedToolStatus?.({ provider, picked: true, ...(cli ? { cli: true } : {}) }, scope.pin),
    ).catch(() => undefined);
  }, []);

  // Before the replay below, so a switch of chat has nothing to replay.
  useEffect(() => {
    picked.current.clear();
  }, [chatKey]);

  useEffect(() => {
    if (!enabled) return;
    for (const [provider, cli] of picked.current) ask(provider, cli);
  }, [ask, enabled, pinKey]);

  return useCallback((provider, options) => {
    const id = provider?.trim();
    if (!id) return;
    const cli = options?.cli === true;
    picked.current.set(id, cli);
    ask(id, cli);
  }, [ask]);
}
