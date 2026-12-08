/**
 * The renderer's copy of the account-wide DAEX Router settings
 * (`shared/daexRouter.ts`: which apps Router may pick, and blocked models).
 *
 * The account owns the answer (one row in the account settings store, read and
 * written through `window.ade.router`); this is only what the Settings section
 * draws. It takes no machine scope: the same row holds on every computer, the
 * phone and a cloud lane. Same write-generation rule as `fastModePolicy.ts`: a
 * read that started before a write never lands over the person's choice, and a
 * write the store refused puts the previous value back.
 */

import { useSyncExternalStore } from "react";
import {
  DEFAULT_DAEX_ROUTER_SETTINGS,
  normalizeDaexRouterSettings,
  type DaexRouterSettings,
} from "../../shared/daexRouter";
import { registerAccountOwnedCache } from "../state/accountOwnedCaches";

let settings: DaexRouterSettings = DEFAULT_DAEX_ROUTER_SETTINGS;
/** False until the first read answered, so the section can say it is loading. */
let loaded = false;
const listeners = new Set<() => void>();
let hydrateInFlight: Promise<void> | null = null;
let writeGeneration = 0;
let writesInFlight = 0;

type Snapshot = { settings: DaexRouterSettings; loaded: boolean };
let snapshot: Snapshot = { settings, loaded };

function emit(): void {
  snapshot = { settings, loaded };
  for (const listener of listeners) listener();
}

function writeLocal(next: DaexRouterSettings): void {
  settings = next;
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): Snapshot {
  return snapshot;
}

// The account's answer: a sign-out or another account drops it, on screen too.
registerAccountOwnedCache("daexRouterSettings", () => {
  writeGeneration += 1;
  loaded = false;
  writeLocal(DEFAULT_DAEX_ROUTER_SETTINGS);
});

/** True when this build's bridge can read and write Router settings. */
export function daexRouterSettingsAvailable(): boolean {
  const api = window.ade?.router;
  return typeof api?.getSettings === "function" && typeof api?.setSettings === "function";
}

/** Re-read the account row. Best-effort: an unavailable bridge keeps the last answer. */
export async function refreshDaexRouterSettings(): Promise<void> {
  if (writesInFlight > 0) return;
  const getSettings = window.ade?.router?.getSettings;
  if (typeof getSettings !== "function") return;
  const generationAtStart = writeGeneration;
  try {
    const next = normalizeDaexRouterSettings(await getSettings());
    if (generationAtStart !== writeGeneration) return;
    loaded = true;
    writeLocal(next);
  } catch {
    // Keep the last answer; the next open or focus reads again.
  }
}

/** One coalesced read, for the section's mount or a window focus. */
export function hydrateDaexRouterSettings(): Promise<void> {
  if (hydrateInFlight) return hydrateInFlight;
  hydrateInFlight = refreshDaexRouterSettings().finally(() => {
    hydrateInFlight = null;
  });
  return hydrateInFlight;
}

/**
 * Save the settings for the account. Optimistic, then reverted when the store
 * refused. Returns the error to show, or null on success.
 */
export async function setDaexRouterSettings(next: DaexRouterSettings): Promise<string | null> {
  const setSettings = window.ade?.router?.setSettings;
  if (typeof setSettings !== "function") return "This version cannot save Router settings.";
  const normalized = normalizeDaexRouterSettings(next);
  const previous = settings;
  const generation = ++writeGeneration;
  writeLocal(normalized);
  writesInFlight += 1;
  try {
    const result = await setSettings(normalized);
    if (result?.ok) {
      if (generation === writeGeneration) loaded = true;
      return null;
    }
    if (generation === writeGeneration) writeLocal(previous);
    return result?.error ?? "The account did not take the change.";
  } catch (error) {
    if (generation === writeGeneration) writeLocal(previous);
    return error instanceof Error ? error.message : "The account did not take the change.";
  } finally {
    writesInFlight -= 1;
  }
}

/** Read-only subscription. The section does the I/O. */
export function useDaexRouterSettings(): Snapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
