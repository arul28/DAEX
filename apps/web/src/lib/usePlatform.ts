import { useSyncExternalStore } from "react";
import type { InstallPlatform } from "./installTargets";
import { guessPhone, guessPlatform } from "../components/home/SiteNav";

const subscribe = () => () => {};

/**
 * The visitor's computer, for the one download button. The prerendered page
 * and the first render in the browser say Mac; the real answer follows.
 */
export function usePlatform(): InstallPlatform {
  return useSyncExternalStore(subscribe, guessPlatform, () => "mac" as const);
}

/** A phone or tablet (null on a computer, and in the prerendered page). */
export function usePhone(): "ios" | "android" | null {
  return useSyncExternalStore(subscribe, guessPhone, () => null);
}

export const PLATFORM_NAMES: Record<InstallPlatform, string> = { mac: "macOS", windows: "Windows", linux: "Linux" };
