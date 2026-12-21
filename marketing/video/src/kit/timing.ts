import { Easing, interpolate } from "remotion";

export const ease = {
  out: Easing.bezier(0.16, 1, 0.3, 1),
  inOut: Easing.bezier(0.65, 0, 0.35, 1),
  in: Easing.bezier(0.7, 0, 0.84, 0),
  soft: Easing.bezier(0.33, 1, 0.68, 1),
};

/** interpolate with clamping and an easing, the one call every animation here uses. */
export function tween(frame: number, [a, b]: [number, number], [from, to]: [number, number], easing = ease.out): number {
  return interpolate(frame, [a, b], [from, to], { extrapolateLeft: "clamp", extrapolateRight: "clamp", easing });
}

/** Many keyframes: frames ascending, values the same length. */
export function keys(frame: number, frames: number[], values: number[], easing = ease.inOut): number {
  return interpolate(frame, frames, values, { extrapolateLeft: "clamp", extrapolateRight: "clamp", easing });
}

export type Rect = [number, number, number, number];

/** Interpolates rects between keyframes (a camera over the app). */
export function rectAt(frame: number, frames: number[], rects: Rect[], easing = ease.inOut): Rect {
  return [0, 1, 2, 3].map((i) => keys(frame, frames, rects.map((r) => r[i]), easing)) as Rect;
}

/** Maps a composition frame to a capture frame: plays `from`..`to` of the capture over `start`..`end`. */
export function playhead(frame: number, start: number, end: number, from: number, to: number): number {
  return Math.round(interpolate(frame, [start, end], [from, to], { extrapolateLeft: "clamp", extrapolateRight: "clamp" }));
}
