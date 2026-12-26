import { useEffect, useRef, useState } from "react";
import type { CloudSizeId } from "../../../shared/cloudTiers";

/** What a size picker shows: a Linux size, or the Mac (which keeps the Linux size beside it, for the way back). */
export type CloudSizePick = { sizeId: CloudSizeId | null; mac: boolean };

/**
 * A size picker's steps before they count. Stepping through the sizes to read
 * their prices must not change the size new lanes start on, so each step is a
 * preview: only `commit` (the picker's "Use …" button, or Enter on the size)
 * makes it the pick, and `apply` gets only a pick that differs. Every other
 * end drops it: `discard` ("Keep …", Escape, a closing popover), `open` false
 * (a picker its owner closed), and a press outside the popover, given its
 * content as `popoverRef`. That last one at the press, not at the close it
 * causes: the popover closes only after the click, when the Send under it has
 * started, so the button must already show the size that Send makes.
 */
export function useCloudSizePreview(current: CloudSizePick, apply: (pick: CloudSizePick) => void, open = true) {
  const [preview, setPreview] = useState<CloudSizePick | null>(null);
  const changed = preview != null && (preview.mac !== current.mac || (!preview.mac && preview.sizeId !== current.sizeId));
  const discard = () => setPreview(null);
  const commit = () => {
    setPreview(null);
    if (preview && changed) apply(preview);
  };
  useEffect(() => {
    if (!open) setPreview(null);
  }, [open]);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const stepped = preview != null;
  useEffect(() => {
    if (!stepped) return;
    const onPress = (event: PointerEvent) => {
      const popover = popoverRef.current;
      if (popover && event.target instanceof Node && !popover.contains(event.target)) setPreview(null);
    };
    document.addEventListener("pointerdown", onPress, true);
    return () => document.removeEventListener("pointerdown", onPress, true);
  }, [stepped]);
  return {
    popoverRef,
    shown: preview ?? current,
    /** A step was made that is not the pick yet. */
    changed,
    show: setPreview as (pick: CloudSizePick) => void,
    discard,
    commit,
  };
}
