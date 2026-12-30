import React from "react";
import { AbsoluteFill, Img, staticFile } from "remotion";
import { FONT } from "../../kit/brand";
import { ease } from "../../kit/timing";
import { Head, mix, spr, tw, type Pt } from "../ios/base";

/** The opening: four AI plans that are already paid, and the second bill on top of each. The second bills fall off. */
export const PLANS = [
  { name: "Claude", logo: "claude-color" },
  { name: "Codex", logo: "codex-color" },
  { name: "Cursor", logo: "cursor" },
  { name: "Gemini", logo: "gemini-color" },
];
const SLAM = [-1, -0.8, 0.16, 0.42];
const FALL = 1.18;

type Size = { w: number; h: number; logo: number; name: number; pill: number; r: number; dx: number };
export const sizeOf = (wide: boolean): Size => (wide ? { w: 384, h: 436, logo: 148, name: 60, pill: 37, r: 46, dx: 34 } : { w: 454, h: 340, logo: 112, name: 54, pill: 36, r: 44, dx: 24 });
const seat = (i: number, W: number, wide: boolean): Pt => {
  const s = sizeOf(wide);
  return wide ? { x: W / 2 + (i - 1.5) * (s.w + 40) - 10, y: 690 } : { x: W / 2 + ((i % 2) - 0.5) * (s.w + 40) - 6, y: 680 + (i < 2 ? -0.5 : 0.5) * (s.h + 34) };
};
/** Where a plan is, and how it is turned, `t` seconds after the start. */
export const planAt = (i: number, t: number, W: number, wide: boolean) => {
  const p = seat(i, W, wide);
  const hit = SLAM[i] > 0 && t > SLAM[i] ? 16 * Math.exp(-(t - SLAM[i]) * 9) * Math.sin((t - SLAM[i]) * 26) : 0;
  const free = t - FALL - i * 0.07;
  const hop = free > 0 ? -34 * Math.sin(Math.min(1, free / 0.42) * Math.PI) : 0;
  return { x: p.x, y: p.y + 6 * Math.sin(t * 2.1 + i * 1.4) + hit + hop, r: 1.1 * Math.sin(t * 1.7 + i * 2.1) };
};
/** The centre of the logo on a plan, from the centre of the plan. */
export const logoOff = (wide: boolean) => { const s = sizeOf(wide); return -s.h / 2 + (wide ? 44 : 30) + s.logo / 2; };

const Face: React.FC<{ i: number; wide: boolean; again?: boolean; logo?: boolean }> = ({ i, wide, again, logo = true }) => {
  const s = sizeOf(wide);
  const p = PLANS[i];
  return (
    <div style={{ position: "absolute", left: -s.w / 2, top: -s.h / 2, width: s.w, height: s.h, borderRadius: s.r, background: again ? "linear-gradient(160deg,#ff5d6c,#e5263f)" : "#fff", boxShadow: "0 34px 60px -22px rgba(20,4,90,0.6), inset 0 0 0 1.5px rgba(255,255,255,0.28)", fontFamily: FONT.sans, textAlign: "center" }}>
      {logo ? <Img src={staticFile(again && i === 1 ? "byos/codex-white.svg" : `providers/${p.logo}.svg`)} style={{ position: "absolute", left: (s.w - s.logo) / 2, top: wide ? 44 : 30, width: s.logo, height: s.logo, filter: again ? "brightness(0) invert(1)" : undefined, opacity: again ? 0.95 : 1 }} /> : null}
      <div style={{ position: "absolute", left: 0, right: 0, top: wide ? 216 : 154, fontSize: s.name, lineHeight: `${s.name * 1.2}px`, fontWeight: 640, letterSpacing: "-0.035em", color: again ? "#fff" : "#14111f" }}>{p.name}</div>
      <div style={{ position: "absolute", left: "50%", top: wide ? 318 : 240, transform: "translateX(-50%)", whiteSpace: "nowrap", padding: `${s.pill * 0.32}px ${s.pill * 0.78}px`, borderRadius: 99, fontSize: s.pill, lineHeight: 1.2, fontWeight: 600, letterSpacing: "-0.02em", background: again ? "rgba(70,0,14,0.42)" : "#dff7e8", color: again ? "#fff" : "#0c7a45" }}>{again ? "Paid again" : "Already paid"}</div>
    </div>
  );
};

export const Hook: React.FC<{ t: number; W: number; H: number; wide: boolean; outAt: number }> = ({ t, W, H, wide, outAt }) => {
  const s = sizeOf(wide);
  const h = wide ? { size: 150, cy: 226, lines: ["Stop paying twice for AI"] } : { size: 118, cy: 164, lines: ["Stop paying twice", "for AI"] };
  return (
    <AbsoluteFill>
      {PLANS.map((p, i) => {
        const a = planAt(i, t, W, wide);
        return <div key={p.name} style={{ position: "absolute", left: 0, top: 0, width: 0, height: 0, transform: `translate(${a.x}px,${a.y}px) rotate(${a.r}deg)` }}><Face i={i} wide={wide} logo={t < outAt} /></div>;
      })}
      {PLANS.map((p, i) => {
        const age = t - SLAM[i];
        if (age < 0) return null;
        const a = planAt(i, t, W, wide);
        const q = tw(age, 0, 0.2, ease.in);
        const k = Math.max(0, t - FALL - i * 0.07);
        const y = 0.5 * 5200 * k * k - 520 * k;
        const x = (i % 2 ? 150 : -120) * k;
        if (y > H) return null;
        const tilt = [5, 7, 4.5, 6.5][i];
        return <div key={p.name} style={{ position: "absolute", left: 0, top: 0, width: 0, height: 0, opacity: Math.min(1, age * 16), transform: `translate(${a.x + s.dx + x}px,${a.y + s.dx * 1.15 + y - (1 - q) * 240}px) rotate(${mix(-10, tilt, q) + a.r + (i % 2 ? 70 : -80) * k}deg) scale(${mix(1.5, 1, q)})` }}><Face i={i} wide={wide} again /></div>;
      })}
      <Head t={t} lines={h.lines} inAt={-2} outAt={outAt - 0.04} size={h.size} cx={W / 2} cy={h.cy} dot="#fff" />
    </AbsoluteFill>
  );
};

/** The logos leave the plans and go to their tiles in the app. */
export const Logos: React.FC<{ t: number; W: number; wide: boolean; at: number; to: Array<{ x: number; y: number; size: number } | null> }> = ({ t, W, wide, at, to }) => {
  if (t < at || t > at + 1.15) return null;
  const s = sizeOf(wide);
  return <>{PLANS.map((p, i) => {
    const a = planAt(i, t, W, wide);
    const b = to[i];
    const q = tw(t, at + i * 0.05, at + 0.72 + i * 0.05, ease.inOut);
    const up = Math.sin(Math.PI * q);
    const size = mix(s.logo, b?.size ?? 40, q) * (1 + 0.25 * up);
    const x = mix(a.x, b?.x ?? W / 2, q);
    const y = mix(a.y + logoOff(wide), b?.y ?? 560, q) - 90 * up;
    const o = b ? 1 - tw(t, at + 0.84 + i * 0.05, at + 0.98 + i * 0.05) : 1 - tw(q, 0.5, 0.9);
    return o <= 0 ? null : <div key={p.name} style={{ position: "absolute", left: 0, top: 0, width: 0, height: 0, opacity: o, transform: `translate(${x}px,${y}px) rotate(${a.r * (1 - q) + 14 * up * (i % 2 ? 1 : -1)}deg)` }}>
      <div style={{ position: "absolute", left: -size * 0.62, top: -size * 0.62, width: size * 1.24, height: size * 1.24, borderRadius: size * 0.34, background: "#fff", opacity: Math.min(1, spr(t - at, 3, 0.8)) * (1 - tw(q, 0.72, 0.98)) }} />
      <Img src={staticFile(`providers/${p.logo}.svg`)} style={{ position: "absolute", left: -size / 2, top: -size / 2, width: size, height: size }} />
    </div>;
  })}</>;
};
