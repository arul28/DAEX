import { useEffect, useRef, useState } from "react";
import type { OpenProjectBinding } from "../../../shared/types";
import type { AppleLaneDeviceOrigin } from "../../../shared/types/iosSimulator";
import { applePowerFromPhase, laneDeviceBooted } from "./appleDeviceState";
import { useDeviceMachinePin } from "./useDeviceMachinePin";
import { isWindowFocused, subscribeWindowFocus } from "../../lib/windowFocus";

/**
 * The tools grid card's one fact about the Apple tool: which device this lane
 * owns, and whether it is up.
 *
 * `deviceList` is the cheapest question in the Apple surface — it reads the
 * lanes DB row and one `simctl list`, not a helper round-trip — which is why
 * this polls it rather than `getStatus`. It polls rather than listens because
 * a device can be created on the CLI, on another chat's turn, or on a remote
 * Mac, none of which reach this renderer's event feed.
 *
 * Every `apple.device.state` event for the lane moves the card at once and
 * re-reads it, the same event the pane listens to. Shutting a device down
 * used to leave the card reading "Running" for up to a poll after the grid
 * came back, because the shutdown lands after the tab closes and only
 * "Starting" was taken from the event.
 */

const POLL_MS = 6_000;
const PUSH_BACKED_POLL_MS = 30_000;

function sameAppleLaneDeviceCard(
  a: AppleLaneDeviceCard | null,
  b: AppleLaneDeviceCard | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.name === b.name
    && a.state === b.state
    && a.laneId === b.laneId
    && a.udid === b.udid
    && a.origin === b.origin;
}

export type AppleLaneDeviceCard = {
  name: string;
  state: "starting" | "running" | "off";
  /**
   * The lane this reading belongs to.
   *
   * The card keeps its last value while the NEXT lane's read is in flight, so a
   * menu that acted on `name`/`udid` with the newly selected `laneId` could
   * delete or boot the wrong lane's device. Callers gate on
   * `card.laneId === laneId` before acting.
   */
  laneId: string;
  /** The lane's device udid. The menu boots it by name. */
  udid: string;
  /** `created` (and the older `clone`) is ADE's to delete; `attached` is the user's and only ever released. */
  origin: AppleLaneDeviceOrigin;
};

export function useAppleLaneDeviceCard(args: {
  laneId: string | null;
  runtimePin: OpenProjectBinding | null;
  enabled: boolean;
  /**
   * Bump to re-read now.
   *
   * The card normally learns about a change from the `apple.device.state`
   * event feed, but the hosted web client receives no Apple events — so the
   * card menu's own mutations request a fresh read instead of waiting out the
   * poll. Ignored when `enabled` is false.
   */
  refreshKey?: unknown;
}): AppleLaneDeviceCard | null {
  const { laneId, enabled: wanted, refreshKey } = args;
  // The lane's machine, the tab's copy included. No copy: no card, no call.
  const runtimePin = useDeviceMachinePin(args.runtimePin);
  const enabled = wanted && runtimePin != null;
  const [card, setCard] = useState<AppleLaneDeviceCard | null>(null);
  const [starting, setStarting] = useState(false);
  const [readNonce, setReadNonce] = useState(0);
  const pinRef = useRef(runtimePin);
  pinRef.current = runtimePin;

  // A lane switch during a boot must not leave the next lane showing
  // "starting" until an unrelated event arrives.
  useEffect(() => {
    setStarting(false);
  }, [enabled, laneId]);

  useEffect(() => {
    if (!enabled || !laneId) {
      setCard(null);
      return undefined;
    }
    let cancelled = false;
    let inFlight = false;
    const isVisibleAndFocused = () =>
      (typeof document === "undefined" || document.visibilityState === "visible")
      && isWindowFocused();
    let wasPaused = !isVisibleAndFocused();

    const read = async () => {
      if (inFlight || cancelled) return;
      const api = window.ade?.iosSimulator;
      const pin = pinRef.current;
      if (!api?.deviceList || !pin) {
        if (!cancelled) setCard(null);
        return;
      }
      inFlight = true;
      try {
        const listed = await api
          .deviceList({ laneId, installed: true }, pin)
          .catch(() => null);
        if (cancelled) return;
        const lane = listed?.lane ?? null;
        if (!lane) {
          setCard(null);
          return;
        }
        const next: AppleLaneDeviceCard = {
          name: lane.name,
          state: laneDeviceBooted(listed) ? "running" : "off",
          laneId: lane.laneId,
          udid: lane.udid,
          origin: lane.origin,
        };
        setCard((current) => (sameAppleLaneDeviceCard(current, next) ? current : next));
      } finally {
        inFlight = false;
      }
    };
    void read();
    const hasPushEvents = typeof window.ade?.iosSimulator?.onEvent === "function";
    const pollIntervalMs = hasPushEvents ? PUSH_BACKED_POLL_MS : POLL_MS;
    const timer = window.setInterval(() => {
      if (isVisibleAndFocused()) void read();
    }, pollIntervalMs);
    const onActiveChange = () => {
      const activeNow = isVisibleAndFocused();
      if (activeNow && wasPaused) {
        wasPaused = false;
        void read();
      } else if (!activeNow) {
        wasPaused = true;
      }
    };
    const unsubscribeFocus = subscribeWindowFocus(onActiveChange);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onActiveChange);
    }
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      unsubscribeFocus();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onActiveChange);
      }
    };
  }, [enabled, laneId, readNonce, refreshKey, runtimePin?.key]);

  useEffect(() => {
    if (!enabled || !laneId) return undefined;
    const unsubscribe = window.ade?.iosSimulator?.onEvent?.((event) => {
      if (event.type !== "apple.device.state") return;
      if (event.laneId && event.laneId !== laneId) return;
      setStarting(event.phase === "starting" || event.phase === "booted");
      // Power the card knows from the event itself, ahead of the re-read.
      const power = applePowerFromPhase(event.phase);
      if (power) {
        const state = power === "on" ? "running" : "off";
        setCard((current) => (current && current.state !== state ? { ...current, state } : current));
      }
      // Any phase can change what the lane holds or whether it is up
      // (`released` means the lane gave the device up); read it again now.
      setReadNonce((nonce) => nonce + 1);
    }, pinRef.current);
    return unsubscribe;
  }, [enabled, laneId, runtimePin?.key]);

  if (!card) return null;
  return starting && card.state !== "running" ? { ...card, state: "starting" } : card;
}

/**
 * The card only when it belongs to `laneId`, else null.
 *
 * The hook keeps its last reading while the next lane's read is in flight, and
 * the device verbs (`deviceStart`, `deviceDelete`) act on the LANE rather than
 * a udid — so acting on a card left over from the previous lane would boot or
 * delete the wrong lane's device. Callers that offer those verbs gate on this.
 */
export function appleLaneDeviceForLane(
  card: AppleLaneDeviceCard | null,
  laneId: string | null,
): AppleLaneDeviceCard | null {
  return card && laneId && card.laneId === laneId ? card : null;
}
