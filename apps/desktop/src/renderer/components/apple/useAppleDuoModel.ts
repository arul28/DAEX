import { base64ToBytes } from "../../lib/base64";
import { observePageVisibility } from "../../lib/pageVisibility";
import { captureError } from "../../../shared/sentry/capture";
import { useEffect, useState, type MutableRefObject } from "react";
import type { Group } from "three";
import type { OpenProjectBinding } from "../../../shared/types";

/**
 * Apple's Duo model, loaded once per machine and kept for the window.
 *
 * The bytes come from the Xcode on the machine that owns the simulator
 * (`ios_simulator.getDuoModel`, pinned), so a laptop pinned to a desktop uses
 * the desktop's Xcode. Parsing ~6 MB of USDC is not free, so the prepared
 * model is cached per machine and every body clones it.
 */
const models = new Map<string, Promise<LoadedDuoModel>>();

type LoadedDuoModel = {
  model: Group | null;
  /** The bytes or the parser did not arrive, so another try can work. False once the bytes were read. */
  retry: boolean;
};

/**
 * Waits between the tries of an open pane. After the last one the pane asks
 * again only when the window is shown again or the machine reconnects, so an
 * Xcode with no Duo model is not asked for as long as the pane is open.
 */
const RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000] as const;

function loadFor(key: string, pin: OpenProjectBinding | null): Promise<LoadedDuoModel> {
  let pending = models.get(key);
  if (!pending) {
    pending = (async (): Promise<LoadedDuoModel> => {
      const result = await window.ade.iosSimulator.getDuoModel(pin);
      if (!result.base64) return { model: null, retry: true };
      const { loadDuoModel } = await import("./vendor/serve-sim/duoModel");
      const bytes = base64ToBytes(result.base64);
      // The same bytes fail the same way: do not send and parse them again
      // while this pane is open.
      return loadDuoModel(bytes.buffer).then(
        (model) => ({ model, retry: false }),
        (error: unknown) => {
          captureError(error, { fingerprint: ["apple", "duo_model_parse"], level: "warning", handled: true });
          return { model: null, retry: false };
        },
      );
    })().catch(() => ({ model: null, retry: true })).then((loaded) => {
      // Only a model is kept for the window. A miss is asked for again.
      if (!loaded.model) models.delete(key);
      return loaded;
    });
    models.set(key, pending);
  }
  return pending;
}

export function useAppleDuoModel({
  enabled,
  pinKey,
  runtimePinRef,
}: {
  enabled: boolean;
  pinKey: string | null;
  runtimePinRef: MutableRefObject<OpenProjectBinding>;
}): Group | null {
  const [model, setModel] = useState<Group | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const pin = runtimePinRef.current;
    let cancelled = false;
    let inFlight = false;
    /** The last try missed in a way that another try can fix. */
    let missed = false;
    let retries = 0;
    let timer: number | null = null;

    const load = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
      inFlight = true;
      void loadFor(pinKey ?? "local", pin).then((loaded) => {
        inFlight = false;
        if (cancelled) return;
        setModel(loaded.model);
        missed = !loaded.model && loaded.retry;
        const delay = missed ? RETRY_DELAYS_MS[retries] : undefined;
        if (delay === undefined) return;
        retries += 1;
        timer = window.setTimeout(load, delay);
      });
    };
    /** Something changed that can fix a miss: try now, with the waits from the start. */
    const retryNow = () => {
      if (!missed || inFlight) return;
      retries = 0;
      load();
    };

    load();
    const stopVisibility = observePageVisibility({ onHidden: () => {}, onVisible: retryNow });
    // Unknown until the first snapshot, which counts as a reconnect.
    let connected = false;
    const stopConnection = pin?.kind === "remote"
      ? window.ade.remoteRuntime?.onConnectionSnapshotChanged?.((snapshot) => {
        const wasConnected = connected;
        connected = snapshot.connections.some((entry) => entry.target.id === pin.targetId && entry.state === "connected");
        if (connected && !wasConnected) retryNow();
      })
      : undefined;
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
      stopVisibility();
      stopConnection?.();
    };
  }, [enabled, pinKey, runtimePinRef]);
  return enabled ? model : null;
}
