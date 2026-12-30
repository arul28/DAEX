import React from "react";
import { AbsoluteFill, Img, staticFile } from "remotion";
import { FONT } from "../../kit/brand";
import { ease } from "../../kit/timing";
import { PH } from "./icons";

/** Everything in this video runs on seconds, not frames: `t` is `frame / fps`. */
export const clamp = (v: number, a = 0, b = 1) => Math.max(a, Math.min(b, v));
export const mix = (a: number, b: number, p: number) => a + (b - a) * p;
export const tw = (t: number, a: number, b: number, easing: (x: number) => number = ease.out) => easing(clamp((t - a) / (b - a)));
/** A damped spring from 0 to 1, `t` seconds after its start. */
export const spr = (t: number, freq = 1.9, zeta = 0.8) => {
  if (t <= 0) return 0;
  const w = 2 * Math.PI * freq;
  const wd = w * Math.sqrt(1 - zeta * zeta);
  return 1 - Math.exp(-zeta * w * t) * (Math.cos(wd * t) + ((zeta * w) / wd) * Math.sin(wd * t));
};

export type Pt = { x: number; y: number };

/**
 * Text snaps to whole pixels vertically while its axes are straight, so a slow
 * move would step. A turn too small to see (0.03 px over the frame) stops that.
 * Do not use `will-change` for this: a capture can miss a layer that is not drawn yet.
 */
export const SUB = " rotate(0.002deg)";
const whole = (v: number) => Math.abs(v - Math.round(v)) < 0.012;
/** Moves by `x, y` in parts of a pixel; `left` and `top` would snap. */
export const move = (x: number, y: number) => (whole(x) && whole(y) ? `translate(${Math.round(x)}px,${Math.round(y)}px)` : `translate(${x}px,${y}px)${SUB}`);
export const place = (x: number, y: number): React.CSSProperties => ({ position: "absolute", left: 0, top: 0, transform: move(x, y), transformOrigin: "0 0" });

/** The website's colours (apps/web/src/styles/redesign.css), one flat field per scene. */
export const C = {
  paper: "#f7f6f2",
  ink: "#14111f",
  violet: "#6d4aff",
  violet2: "#7c5cff",
  lilac: "#c9b8ff",
  soft: "#e2d9ff",
  char: "#110f1a",
  night: "#1a1238",
  surface: "#18151f",
  text: "#f4f2fb",
  text2: "rgba(236,232,250,0.72)",
  text3: "rgba(236,232,250,0.5)",
  hair: "rgba(255,255,255,0.08)",
  hair2: "rgba(255,255,255,0.14)",
  ok: "#5ee39b",
  okFill: "#19b46a",
  blueTop: "#40c7f5",
  blueBottom: "#127bed",
};

export type PhName = keyof typeof PH;
export const Ph: React.FC<{ name: PhName; size: number; color?: string; style?: React.CSSProperties }> = ({ name, size, color = "currentColor", style }) => (
  <svg width={size} height={size} viewBox="0 0 256 256" fill={color} style={{ display: "block", flex: "none", ...style }} dangerouslySetInnerHTML={{ __html: PH[name] }} />
);

/** DAEX Cloud's mark (components/remoteTargets/cloudBrand.tsx). */
export const CloudLogo: React.FC<{ size: number }> = ({ size }) => (
  <svg width={size * 1.5} height={size} viewBox="1 3 30 20" style={{ display: "block", flex: "none", overflow: "visible" }}>
    <defs>
      <linearGradient id="cl" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stopColor="#c4b5fd" />
        <stop offset="55%" stopColor="#8b5cf6" />
        <stop offset="100%" stopColor="#db2777" />
      </linearGradient>
    </defs>
    <path d="M9 21H24A5.5 5.5 0 0 0 24.6 10.03A7.5 7.5 0 0 0 10.4 8.2A6.5 6.5 0 0 0 9 21Z" fill="url(#cl)" />
    <rect x="15" y="12.2" width="4.4" height="4.4" rx="0.9" fill="#ffd27a" />
  </svg>
);

/** Apple's TestFlight icon as the DAEX plan card draws it (ApplePlanCard.tsx). `spin` turns the blades. */
export const TestFlightIcon: React.FC<{ size: number; spin?: number }> = ({ size, spin = 0 }) => {
  const blade = "M32 32C28.6 27.4 28.4 19.6 32 14.6C35.6 19.6 35.4 27.4 32 32Z";
  return (
    <svg viewBox="0 0 64 64" width={size} height={size} style={{ display: "block", flex: "none" }}>
      <defs>
        <linearGradient id="tf" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#5fd3ff" />
          <stop offset="1" stopColor="#1668f2" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="14.5" fill="url(#tf)" />
      <circle cx="32" cy="32" r="19.5" fill="none" stroke="#fff" strokeOpacity="0.85" strokeWidth="2.6" />
      <g fill="#fff" transform={`rotate(${spin} 32 32)`}>
        <path d={blade} />
        <path d={blade} transform="rotate(120 32 32)" />
        <path d={blade} transform="rotate(240 32 32)" />
      </g>
      <circle cx="32" cy="32" r="3.4" fill="#1d7cf5" stroke="#fff" strokeWidth="2.2" />
    </svg>
  );
};

export const AppIcon: React.FC<{ size: number; shadow?: boolean; style?: React.CSSProperties }> = ({ size, shadow = true, style }) => (
  <Img
    src={staticFile("ios/refill-icon.png")}
    style={{ display: "block", flex: "none", width: size, height: size, borderRadius: size * 0.235, boxShadow: shadow ? `0 ${size * 0.12}px ${size * 0.34}px -${size * 0.06}px rgba(8,40,110,0.45)` : undefined, ...style }}
  />
);

/** Width of a run of Geist, for the few places that must know where a glyph sits. */
let ctx: CanvasRenderingContext2D | null = null;
export const textW = (text: string, size: number, weight: number, tracking = -0.04) => {
  ctx ??= document.createElement("canvas").getContext("2d");
  if (!ctx) return 0;
  ctx.font = `${weight} ${size}px Geist`;
  return ctx.measureText(text).width + text.length * tracking * size;
};

export const HEAD_TRACK = -0.042;
export const HEAD_WEIGHT = 640;
/** The round full stop that ends every headline and carries the cuts. */
export const DOT = 0.165;
export const DOT_GAP = 0.055;

/** Where a centred headline's full stop is, for a wipe that grows out of it. */
export const headDot = (lines: string[], size: number, cx: number, cy: number): Pt => {
  const last = lines[lines.length - 1];
  const w = textW(last, size, HEAD_WEIGHT, HEAD_TRACK) + (DOT_GAP + DOT) * size;
  const lh = size * 1.06;
  return { x: cx + w / 2 - (DOT * size) / 2, y: cy + (lines.length * lh) / 2 - lh * 0.5 + size * 0.36 - (DOT * size) / 2 - size * 0.005 };
};

/**
 * A headline: each word slides up from behind its own baseline, crisp, never
 * blurred. `cx, cy` is the centre of the block.
 */
export const Head: React.FC<{
  t: number;
  lines: string[];
  inAt: number;
  outAt?: number;
  size: number;
  cx: number;
  cy: number;
  color?: string;
  dot?: string;
  align?: "center" | "left";
  scale?: number;
  moving?: boolean;
  stagger?: number;
  dotScale?: number;
}> = ({ t, lines, inAt, outAt, size, cx, cy, color = "#fff", dot = C.lilac, align = "center", scale = 1, moving = false, stagger = 0.045, dotScale = 1 }) => {
  if (t < inAt || (outAt !== undefined && t > outAt + 0.45)) return null;
  const lh = size * 1.06;
  const total = lines.join(" ").split(" ").length;
  let i = 0;
  return (
    <div
      style={{
        position: "absolute",
        // Whole-pixel offsets, so the text is sharp at rest; the transform moves it in parts of a pixel.
        left: 0,
        top: 0,
        width: align === "center" ? 2400 : undefined,
        transform: `${move(cx - (align === "center" ? 1200 : 0), cy - Math.round((lines.length * lh) / 2))}${moving ? SUB : ""} scale(${scale})`,
        transformOrigin: `${align === "center" ? "1200px" : "0"} ${Math.round((lines.length * lh) / 2)}px`,
        fontFamily: FONT.sans,
        fontWeight: HEAD_WEIGHT,
        fontSize: size,
        letterSpacing: `${HEAD_TRACK}em`,
        lineHeight: `${lh}px`,
        color,
        whiteSpace: "nowrap",
      }}
    >
      {lines.map((line, li) => (
        <div key={li} style={{ display: "flex", justifyContent: align === "center" ? "center" : "flex-start", height: lh }}>
          {line.split(" ").map((word, wi, words) => {
            const k = i++;
            const p = tw(t, inAt + k * stagger, inAt + k * stagger + 0.62, ease.out);
            const q = outAt === undefined ? 0 : tw(t, outAt + k * 0.012, outAt + k * 0.012 + 0.26, ease.in);
            const isLast = k === total - 1;
            const dp = isLast ? spr(t - (inAt + total * stagger + 0.16), 2.6, 0.62) : 0;
            return (
              <span key={wi} style={{ display: "inline-flex", overflow: "hidden", height: lh * 1.24, marginTop: -lh * 0.12, paddingTop: lh * 0.12, paddingRight: isLast ? size * 0.05 : 0, marginRight: wi < words.length - 1 ? size * 0.235 : isLast ? -size * 0.05 : 0 }}>
                <span style={{ display: "inline-flex", transform: move(0, ((1 - p) * 1.12 - q * 1.12) * lh) }}>
                  {word}
                  {isLast ? (
                    <span style={{ position: "relative", width: size * DOT, height: size * DOT, marginLeft: size * DOT_GAP, marginTop: lh / 2 + size * 0.355 - size * DOT, borderRadius: "50%", background: dot, transform: `scale(${dp * dotScale})` }} />
                  ) : null}
                </span>
              </span>
            );
          })}
        </div>
      ))}
    </div>
  );
};

/**
 * A scene layer that opens as a growing circle from `at` (null `at`: open from the start).
 * `mask`: for a scene with much to draw. Chrome prepares only the part inside a clip, so a
 * capture can miss a part that the circle just opened; behind a mask it prepares all of it.
 */
export const CircleIn: React.FC<{ t: number; start: number; dur?: number; at: Pt; r0?: number; w: number; h: number; lead?: string; mask?: boolean; children: React.ReactNode }> = ({ t, start, dur = 0.72, at, r0 = 0, w, h, lead, mask, children }) => {
  if (t < start) return null;
  const far = Math.max(Math.hypot(at.x, at.y), Math.hypot(w - at.x, at.y), Math.hypot(at.x, h - at.y), Math.hypot(w - at.x, h - at.y)) + 4;
  const p = tw(t, start, start + dur, ease.inOut);
  const pl = tw(t, start - 0.001, start + dur * 0.86, ease.inOut);
  const open = p >= 1;
  const r = mix(r0, far, p);
  const hole = `radial-gradient(circle at ${at.x}px ${at.y}px, #000 ${Math.max(0, r - 0.6)}px, transparent ${r + 0.6}px)`;
  return (
    <>
      {lead && !open ? <AbsoluteFill style={{ background: lead, clipPath: `circle(${mix(r0, far, pl)}px at ${at.x}px ${at.y}px)` }} /> : null}
      <AbsoluteFill style={{ isolation: "isolate", ...(open ? {} : mask ? { maskImage: hole, WebkitMaskImage: hole } : { clipPath: `circle(${r}px at ${at.x}px ${at.y}px)` }) }}>{children}</AbsoluteFill>
    </>
  );
};

/** A DAEX panel at the app's own pixel sizes, drawn `s` times larger. `x, y` is its top left on the stage. */
export const Panel: React.FC<{ x: number; y: number; s: number; children: React.ReactNode; style?: React.CSSProperties }> = ({ x, y, s, children, style }) => (
  <div style={place(x, y)}>
    <div style={{ transform: `scale(${s})`, transformOrigin: "0 0", fontFamily: FONT.sans, color: C.text, ...style }}>{children}</div>
  </div>
);

/** A pointer path: rests at each stop, moves with one smooth curve between stops. */
export const pointer = (t: number, stops: Array<{ t: number; at: Pt; dur?: number }>): Pt => {
  let p = stops[0].at;
  for (let i = 1; i < stops.length; i++) {
    const { t: end, at, dur = 0.5 } = stops[i];
    const k = tw(t, end - dur, end, (x) => x * x * x * (x * (x * 6 - 15) + 10));
    if (k <= 0) break;
    const from = stops[i - 1].at;
    const bow = Math.min(46, Math.hypot(at.x - from.x, at.y - from.y) * 0.08) * Math.sin(Math.PI * k);
    p = { x: mix(from.x, at.x, k) + bow, y: mix(from.y, at.y, k) - bow * 0.4 };
  }
  return p;
};

export const Spinner: React.FC<{ t: number; size: number; color?: string; width?: number }> = ({ t, size, color = "#fff", width = 2 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" style={{ display: "block", flex: "none", transform: `rotate(${t * 400}deg)` }}>
    <circle cx="12" cy="12" r="9" fill="none" stroke={color} strokeOpacity="0.22" strokeWidth={width * 1.2} />
    <path d="M12 3a9 9 0 0 1 9 9" fill="none" stroke={color} strokeWidth={width * 1.2} strokeLinecap="round" />
  </svg>
);
