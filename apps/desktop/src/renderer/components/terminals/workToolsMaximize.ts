import { createContext, useContext } from "react";

/**
 * The Work tools pane, blown up to the whole window.
 *
 * A tool's own "full screen" used to portal just its picture over the window,
 * so the tool tabs across the top vanished with it: the Mac Desktop went big
 * and the way back to Browser or Terminal went with it. Maximise is a state of
 * the PANE instead: the same header, the same tabs, the same tool, at window
 * size. Esc or the header button puts it back.
 *
 * Owned by the Work page (it hides the columns beside the pane) and provided
 * through `WorkSidebar`; a scout's side panel provides its own. Absent (null)
 * where there is no pane to maximise, such as a floating card, and a tool then
 * falls back to whatever it did before.
 */
export type WorkToolsMaximize = {
  maximized: boolean;
  setMaximized: (next: boolean) => void;
  /** False where the pane fills its window already (a scout's panel in a narrow window). */
  canMaximize?: boolean;
  /** False where a tool has no live preview card (a scout's panel): its row then has no toggle for one. */
  previewCard?: boolean;
  /** False where the pane's own rows have Take over and Done — hand back, so a screen's row does not repeat them. */
  screenTakeOver?: boolean;
};

export const WorkToolsMaximizeContext = createContext<WorkToolsMaximize | null>(null);

export function useWorkToolsMaximize(): WorkToolsMaximize | null {
  const pane = useContext(WorkToolsMaximizeContext);
  return pane?.canMaximize === false ? null : pane;
}

export function useScreenRowTakeOver(): boolean {
  return useContext(WorkToolsMaximizeContext)?.screenTakeOver !== false;
}

export function useWorkToolPreviewCard(): boolean {
  return useContext(WorkToolsMaximizeContext)?.previewCard !== false;
}
