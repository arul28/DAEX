import { PaneStatusStrip, type PaneStripMessage } from "./PaneStatusStrip";

/** Permission, input, recording and lost-video lines, each with the button that fixes it. */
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
