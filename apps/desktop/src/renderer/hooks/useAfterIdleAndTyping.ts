import { useEffect, useState } from "react";
import {
  scheduleAfterIdleAndTyping,
  type ScheduleAfterIdleOptions,
} from "../lib/composerTypingActivity";

/**
 * Shared post-boot idle window for non-urgent shell/app lazy overlays and
 * banners so cold launch paints, focuses, and accepts opening keystrokes before
 * secondary chunks mount.
 */
export const POST_BOOT_IDLE_OPTIONS: ScheduleAfterIdleOptions = {
  minDelayMs: 450,
  idleTimeoutMs: 700,
  typingQuietMs: 180,
};

/**
 * Flips to `true` once the initial paint, `minDelayMs`, an idle slice, and any
 * active composer keystroke burst have settled.
 */
export function useAfterIdleAndTyping(options: ScheduleAfterIdleOptions = POST_BOOT_IDLE_OPTIONS): boolean {
  const { minDelayMs, idleTimeoutMs, typingQuietMs, maxWaitMs } = options;
  const [ready, setReady] = useState(false);
  useEffect(() => {
    return scheduleAfterIdleAndTyping(() => setReady(true), {
      minDelayMs,
      idleTimeoutMs,
      typingQuietMs,
      maxWaitMs,
    });
  }, [idleTimeoutMs, maxWaitMs, minDelayMs, typingQuietMs]);
  return ready;
}
