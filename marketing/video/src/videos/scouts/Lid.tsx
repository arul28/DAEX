import React from "react";
import { AbsoluteFill, Img, staticFile } from "remotion";
import { ease } from "../../kit/timing";
import { clamp, mix, spr, tw, type Pt } from "../ios/base";

const AR = 0.877;
/** The stickers on the lid: place from 0 to 1, height, turn, and when each one lands. Each has a picture in its size at rest. */
const STICKERS = [
  { x: 0.13, y: 0.2, h: 210, r: -14, at: 0.42 },
  { x: 0.88, y: 0.19, h: 196, r: 13, at: 0.5 },
  { x: 0.34, y: 0.83, h: 200, r: 9, at: 0.58 },
  { x: 0.63, y: 0.15, h: 170, r: -8, at: 0.65 },
  { x: 0.12, y: 0.6, h: 220, r: 11, at: 0.72 },
  { x: 0.37, y: 0.16, h: 178, r: 16, at: 0.79 },
  { x: 0.57, y: 0.86, h: 172, r: -17, at: 0.86 },
  { x: 0.81, y: 0.67, h: 330, r: -7, at: 1.12 },
];

/** Where the last sticker is, for the circle of the end card. */
export const lastSticker = (W: number, wide: boolean): Pt => {
  const l = lid(W, wide);
  return { x: l.x + STICKERS[7].x * l.w, y: l.y + STICKERS[7].y * l.h };
};
const lid = (W: number, wide: boolean) => (wide ? { x: (W - 1160) / 2, y: 226, w: 1160, h: 744, k: 1.08 } : { x: (W - 940) / 2, y: 268, w: 940, h: 640, k: 0.92 });

/** The payoff: a closed laptop, and the stickers go on it. */
export const Lid: React.FC<{ t: number; W: number; wide: boolean }> = ({ t, W, wide }) => {
  const L = lid(W, wide);
  const inn = spr(t - 0.02, 1.25, 0.82);
  const hit = STICKERS.reduce((s, b, i) => (t <= b.at ? s : s + (i === 7 ? 0.016 : 0.004) * Math.exp(-(t - b.at) * 9) * Math.sin((t - b.at) * 26)), 0);
  const shine = tw(t, 1.3, 2.1, ease.inOut);
  const mark = Math.round(L.h * 0.17);
  return (
    <AbsoluteFill>
      <div style={{ position: "absolute", left: L.x, top: L.y, width: L.w, height: L.h, transform: `translateY(${(1 - inn) * 760}px) rotate(${mix(5, 0, inn)}deg) scale(${1 - hit})`, borderRadius: 46, background: "linear-gradient(155deg,#3d3757 0%,#272240 42%,#1a1630 100%)", boxShadow: "0 70px 120px -40px rgba(10,2,48,0.9), 0 0 0 2px rgba(255,255,255,0.16), inset 0 3px 0 rgba(255,255,255,0.22), inset 0 -10px 26px rgba(0,0,0,0.4)" }}>
        <div style={{ position: "absolute", left: "32%", right: "32%", bottom: 0, height: 9, borderRadius: "9px 9px 0 0", background: "#0f0c1e" }} />
        <Img src={staticFile(`pip/mark-${mark}.png`)} style={{ position: "absolute", left: Math.round(L.w * 0.49 - (mark * 923) / 1302), top: Math.round(L.h * 0.47 - mark / 2), height: mark, width: Math.round((mark * 923) / 651) }} />
        {STICKERS.map((s, i) => {
          const p = (t - (s.at - 0.26)) / 0.26;
          if (p <= 0) return null;
          const q = clamp(p) ** 1.8;
          const k = Math.max(0, t - s.at);
          const h = Math.round(s.h * L.k);
          const w = Math.round(h * AR);
          const z = mix(1.9, 1, q) * (p < 1 ? 1 : 1 + 0.07 * Math.exp(-k * 11) * Math.sin(k * 30));
          return (
            <div key={i} style={{ position: "absolute", left: Math.round(s.x * L.w - w / 2), top: Math.round(s.y * L.h - h / 2), width: w, height: h, opacity: clamp(p * 9), transform: `translate(${(1 - q) * (i % 2 ? 120 : -120)}px,${(1 - q) * 240}px) rotate(${s.r + (1 - q) * (i % 2 ? 26 : -26)}deg) scale(${z})` }}>
              <Img decoding="sync" src={staticFile(p < 1 ? "pip/sticker.png" : `pip/sticker-${h}.png`)} style={{ display: "block", width: "100%", height: "100%", filter: `drop-shadow(0 ${mix(60, 5, q)}px ${mix(40, 5, q)}px rgba(4,0,24,0.5))` }} />
            </div>
          );
        })}
        <div style={{ position: "absolute", inset: 0, borderRadius: 46, overflow: "hidden" }}>
          {shine > 0 && shine < 1 ? <div style={{ position: "absolute", top: "-30%", height: "160%", width: L.w * 0.2, left: mix(-0.35, 1.2, shine) * L.w, transform: "rotate(18deg)", background: "linear-gradient(90deg,transparent,rgba(255,255,255,0.26),transparent)" }} /> : null}
        </div>
      </div>
    </AbsoluteFill>
  );
};
