import React from "react";
import { Img, staticFile } from "remotion";
import type { Rect } from "./timing";

/** A shot filmed with `parts` (capture/lib.mjs): one transparent PNG per part per frame. */
export type PartsCapture = {
  name: string;
  scale: number;
  frames: number;
  cursor: [number, number, number][];
  marks: Record<string, { f: number; [k: string]: unknown }>;
  parts: Record<string, { box: Rect; rects: (Rect | null)[] }>;
};

export const partSrc = (shot: string, part: string, frame: number) => staticFile(`captures/${shot}/${part}/${String(frame).padStart(4, "0")}.png`);

/** The nearest frame at or before `f` (or after, if none) where the part exists. */
export function partFrame(capture: PartsCapture, part: string, f: number): number | null {
  const rects = capture.parts[part].rects;
  const clamped = Math.max(0, Math.min(capture.frames - 1, Math.round(f)));
  for (let i = clamped; i >= 0; i -= 1) if (rects[i]) return i;
  for (let i = clamped; i < rects.length; i += 1) if (rects[i]) return i;
  return null;
}

/**
 * One real component, cut out of the app with a transparent background, at
 * `k` display pixels per app CSS pixel. The element is centred on (0, 0) of the
 * parent, so a <Plane> places it. `anchor` picks which rect is centred: the
 * component's own rect at `anchorFrame` (steady while it grows) or the box.
 */
export const Cutout: React.FC<{
  capture: PartsCapture;
  part: string;
  frame: number;
  k: number;
  shadow?: string;
  anchorFrame?: number;
  children?: (geo: { left: number; top: number; k: number; box: Rect }) => React.ReactNode;
}> = ({ capture, part, frame, k, shadow, anchorFrame, children }) => {
  const f = partFrame(capture, part, frame);
  if (f === null) return null;
  const { box, rects } = capture.parts[part];
  const anchor = rects[anchorFrame ?? f] ?? rects[f] ?? box;
  // Position of the box's top-left so the anchor rect's centre sits at (0, 0).
  const left = (box[0] - (anchor[0] + anchor[2] / 2)) * k;
  const top = (box[1] - (anchor[1] + anchor[3] / 2)) * k;
  return (
    <div style={{ position: "relative", width: 0, height: 0 }}>
      <Img
        src={partSrc(capture.name, part, f)}
        style={{ position: "absolute", left, top, width: box[2] * k, height: box[3] * k, maxWidth: "none", filter: shadow }}
      />
      {children ? children({ left, top, k, box }) : null}
    </div>
  );
};
