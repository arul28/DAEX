import { useEffect, useRef, useState } from "react";
import { useChatRuntimeScope } from "./ChatRuntimeScope";

const PREVIEW_RETRY_DELAYS_MS = [2_000, 8_000, 30_000] as const;

/**
 * Moves on when a failed preview should be read again: a few times on its own,
 * then when the machine or the page comes back. Not for a read the machine
 * refused (`isFinalImageReadError`). A tab that returns from the background
 * draws its tiles before the link does, and one failed read left the picture
 * blank for good.
 */
export function useImagePreviewRetry(failed: boolean): number {
  const { online } = useChatRuntimeScope();
  const [attempt, setAttempt] = useState(0);
  const autoRetriesRef = useRef(0);
  useEffect(() => {
    autoRetriesRef.current = 0;
  }, [online]);
  useEffect(() => {
    if (!failed || !online) return;
    const again = () => setAttempt((current) => current + 1);
    const delay = PREVIEW_RETRY_DELAYS_MS[autoRetriesRef.current];
    const timer = delay == null ? null : window.setTimeout(() => {
      autoRetriesRef.current += 1;
      again();
    }, delay);
    const onVisibility = () => {
      if (document.visibilityState !== "visible") return;
      autoRetriesRef.current = 0;
      again();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      if (timer != null) window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [failed, online]);
  return attempt;
}
