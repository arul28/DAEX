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
 * where there is no pane to maximise, such as a floating card or a panel that
 * fills its window already, and a tool then falls back to whatever it did
 * before.
 */
export type WorkToolsMaximize = {
  maximized: boolean;
  setMaximized: (next: boolean) => void;
};

export const WorkToolsMaximizeContext = createContext<WorkToolsMaximize | null>(null);

export function useWorkToolsMaximize(): WorkToolsMaximize | null {
  return useContext(WorkToolsMaximizeContext);
}

/**
 * True where the panel around a tool has the tool's own rows (a scout's side
 * panel): Take over and Done — hand back are up there, and there is no live
 * preview card, so the tool's row repeats neither.
 */
export const ToolRowsAboveContext = createContext(false);

export function useToolRowsAbove(): boolean {
  return useContext(ToolRowsAboveContext);
}
