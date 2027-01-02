import { useAppStore } from "../state/appStore";
import { isWebClientMode } from "./webClientMode";

/**
 * True on desktop Home with no project bound. An unpinned chat read has no
 * runtime to answer it there: it falls through to Electron, which refuses it.
 */
export function useDesktopHomeWithoutProject(): boolean {
  return useAppStore((state) => state.projectBinding === null) && !isWebClientMode();
}
