import { useEffect, useRef } from "react";
import { useProjectPageShown } from "../../../lib/projectPageShown";
import { isWindowActive, subscribeWindowActive } from "../../../lib/windowFocus";

/** A quick look at another window is no reason to ask a service again. */
const MIN_GAP_MS = 20_000;

/**
 * Reads again when the person comes back to the window. A project's connection
 * belongs to the account: another window, another computer or a chat can change
 * it, and nothing tells this page.
 */
export function useRereadOnReturn(reread: () => void): void {
  const rereadRef = useRef(reread);
  rereadRef.current = reread;
  const shown = useProjectPageShown();
  useEffect(() => {
    if (!shown) return undefined;
    let readAt = Date.now();
    return subscribeWindowActive(() => {
      if (!isWindowActive() || Date.now() - readAt < MIN_GAP_MS) return;
      readAt = Date.now();
      rereadRef.current();
    });
  }, [shown]);
}
