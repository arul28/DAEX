import { PaneStatusStrip, type PaneStripMessage } from "./PaneStatusStrip";

/** A live, quiet session has no line at all; the toolbar's dot says "live". */
export type AppControlStripMessage = PaneStripMessage;

export function AppControlStatusStrip({ message }: { message: AppControlStripMessage | null }) {
  return <PaneStatusStrip message={message} dismissLabel="Dismiss" />;
}
