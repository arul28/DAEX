import { useSyncExternalStore } from "react";
import type { InstallPlatform } from "./installTargets";

/**
 * The visitor's desktop platform, so one button opens the right installer.
 * Linux desktops and Chromebooks (`X11`, `Linux`, `CrOS`) get the Linux
 * dialog; Android also says `Linux`, so it stays on the Mac default with
 * every other phone.
 */
export function guessPlatform(): InstallPlatform {
  if (typeof navigator === "undefined") return "mac";
  const userAgent = navigator.userAgent;
  if (/windows/i.test(userAgent)) return "windows";
  if (/x11|linux|cros/i.test(userAgent) && !/android/i.test(userAgent)) return "linux";
  return "mac";
}

/**
 * A phone or tablet, which cannot run DAEX itself: its Download button opens
 * the phone dialog (the iPhone app, the web app) instead of an installer.
 * iPadOS reports a Mac user agent, so a touch "Mac" is an iPad.
 */
export function guessPhone(): "ios" | "android" | null {
  if (typeof navigator === "undefined") return null;
  const userAgent = navigator.userAgent;
  if (/android/i.test(userAgent)) return "android";
  if (/iphone|ipad|ipod/i.test(userAgent)) return "ios";
  if (/macintosh/i.test(userAgent) && navigator.maxTouchPoints > 1) return "ios";
  return null;
}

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
