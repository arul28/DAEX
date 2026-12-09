import { useEffect, useRef } from "react";
import { APP_WILL_QUIT_EVENT } from "../../shared/appWillQuit";

/**
 * Run `save` when the window goes away or hides: on Quit (main's
 * `APP_WILL_QUIT_EVENT`, sent before the window is destroyed), on a page that
 * unloads (`beforeunload` / `pagehide`: a closed or reloaded window), and when
 * the document becomes hidden (`visibilitychange`). For a save that waits on a
 * short delay after typing; `save` must write synchronously to count on Quit.
 */
export function useSaveBeforeQuit(save: () => void): void {
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => {
    const run = () => saveRef.current();
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") saveRef.current();
    };
    window.addEventListener("beforeunload", run);
    window.addEventListener("pagehide", run);
    window.addEventListener(APP_WILL_QUIT_EVENT, run);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("beforeunload", run);
      window.removeEventListener("pagehide", run);
      window.removeEventListener(APP_WILL_QUIT_EVENT, run);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);
}
