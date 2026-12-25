import { PaneStatusStrip, type PaneStripMessage } from "./PaneStatusStrip";

/**
 * Not-answering, status, take-over, capture and refused-input lines. A missing
 * grant and lost video are not strip lines: the pane draws those elsewhere.
 */
export type MacDesktopStripMessage = Omit<PaneStripMessage, "tone" | "icon" | "busy"> & {
  tone: "error" | "notice";
};

export function MacDesktopStatusStrip({
  message,
  suffix,
}: {
  message: MacDesktopStripMessage | null;
  /** The pane draws no suffix; full screen draws `-fs`. */
  suffix: string;
}) {
  return <PaneStatusStrip message={message} dismissLabel="Dismiss this message" testIdSuffix={suffix} />;
}
