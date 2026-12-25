import { useEffect, useRef, useState } from "react";
import type { CloudSizeId } from "../../../shared/cloudTiers";

/** What a size picker shows: a Linux size, or the Mac (which keeps the Linux size beside it, for the way back). */
export type CloudSizePick = { sizeId: CloudSizeId | null; mac: boolean };

/**
 * A size picker's steps before they count. Stepping through the sizes to read
 * their prices must not change the size new lanes start on, so each step is a
 * preview: `commit` makes it the pick (a popover closing), `discard` goes back
 * to what was picked before (Escape). `apply` gets only a pick that differs.
 * `open` false (a picker its owner closed) commits too: what a closed picker
 * shows is always what is picked.
 */
export function useCloudSizePreview(current: CloudSizePick, apply: (pick: CloudSizePick) => void, open = true) {
  const [preview, setPreview] = useState<CloudSizePick | null>(null);
  // Escape and the close it causes are two calls in one event: the second must see the first.
  const latest = useRef<CloudSizePick | null>(null);
  const show = (pick: CloudSizePick | null) => {
    latest.current = pick;
    setPreview(pick);
  };
  const differs = (pick: CloudSizePick | null): pick is CloudSizePick =>
    pick != null && (pick.mac !== current.mac || (!pick.mac && pick.sizeId !== current.sizeId));
  const commit = () => {
    const pick = latest.current;
    show(null);
    if (differs(pick)) apply(pick);
  };
  const commitNow = useRef(commit);
  commitNow.current = commit;
  useEffect(() => {
    if (!open && latest.current) commitNow.current();
  }, [open]);
  return {
    shown: preview ?? current,
    /** A step was made that is not the pick yet. */
    changed: differs(preview),
    show,
    discard: () => show(null),
    commit,
  };
}
