import React from "react";
import { Img, staticFile } from "remotion";
import { BRAND } from "./brand";
import { Cursor } from "./Cursor";
import type { Rect } from "./timing";

/** A shot's JSON, as `capture/lib.mjs` writes it. */
export type Capture = {
  name: string;
  width: number;
  height: number;
  scale: number;
  frames: number;
  cursor: [number, number, number][];
  marks: Record<string, { f: number; [k: string]: unknown }>;
};

export const captureSrc = (shot: string, frame: number) => staticFile(`captures/${shot}/${String(frame).padStart(4, "0")}.jpg`);

/** The display size of `crop` fitted into maxW x maxH. */
export function fit(crop: Rect, maxW: number, maxH: number): { w: number; h: number; k: number } {
  const k = Math.min(maxW / crop[2], maxH / crop[3]);
  return { w: crop[2] * k, h: crop[3] * k, k };
}

export type Tap = { x: number; y: number; at: number };

/**
 * One crop of a captured frame of the real app, at display size.
 * `crop` is in the app's CSS pixels; the frame files are `scale`x.
 * `cursor` draws the recorded pointer (the headless capture has none);
 * `taps` draw touch ripples at app coordinates (`at` is a capture frame).
 */
export const CapturePanel: React.FC<{
  capture: Capture;
  frame: number;
  crop: Rect;
  width: number;
  height?: number;
  radius?: number;
  border?: boolean;
  glow?: number;
  cursor?: boolean;
  taps?: Tap[];
  children?: React.ReactNode;
  style?: React.CSSProperties;
}> = ({ capture, frame, crop, width, height, radius = 18, border = true, glow = 1, cursor = false, taps = [], children, style }) => {
  const f = Math.max(0, Math.min(capture.frames - 1, Math.round(frame)));
  const k = width / crop[2];
  const h = height ?? crop[3] * k;
  const pointer = capture.cursor[f];
  return (
    <div
      style={{
        position: "relative",
        width,
        height: h,
        borderRadius: radius,
        overflow: "hidden",
        background: BRAND.bg,
        boxShadow: [
          border ? `0 0 0 1px ${BRAND.violet}33` : null,
          `0 40px 120px rgba(0,0,0,0.65)`,
          glow > 0 ? `0 0 ${90 * glow}px ${BRAND.accent}${Math.round(Math.min(1, glow) * 0x40).toString(16).padStart(2, "0")}` : null,
        ]
          .filter(Boolean)
          .join(", "),
        ...style,
      }}
    >
      <Img
        src={captureSrc(capture.name, f)}
        style={{ position: "absolute", left: -crop[0] * k, top: -crop[1] * k, width: capture.width * k, height: capture.height * k, maxWidth: "none" }}
      />
      {taps.map((t, i) => {
        const age = f - t.at;
        if (age < 0 || age > 12) return null;
        const p = age / 12;
        return (
          <div
            key={i}
            style={{
              position: "absolute",
              left: (t.x - crop[0]) * k,
              top: (t.y - crop[1]) * k,
              width: 90 * k * 0.5 * (0.4 + p),
              height: 90 * k * 0.5 * (0.4 + p),
              transform: "translate(-50%, -50%)",
              borderRadius: "50%",
              background: `rgba(255,255,255,${0.45 * (1 - p)})`,
              border: `2px solid rgba(255,255,255,${0.8 * (1 - p)})`,
            }}
          />
        );
      })}
      {cursor && pointer && pointer[2] & 1 ? (
        <Cursor x={(pointer[0] - crop[0]) * k} y={(pointer[1] - crop[1]) * k} size={Math.max(22, Math.min(46, 26 * k))} clickAge={clickAge(capture, f)} />
      ) : null}
      {children}
    </div>
  );
};

/** Frames since the last recorded click, or null. */
function clickAge(capture: Capture, f: number): number | null {
  for (let i = f; i >= Math.max(0, f - 10); i -= 1) {
    if (capture.cursor[i] && capture.cursor[i][2] & 2) return f - i;
  }
  return null;
}
