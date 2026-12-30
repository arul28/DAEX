import React from "react";
import { AbsoluteFill, Img, staticFile } from "remotion";
import { ease } from "../../kit/timing";
import { clamp, Head, mix, spr, tw, type Pt } from "../ios/base";

/** The scouts of the app, each with the colours of its badge. `w / h` is the shape of its picture. */
export const HEADS = {
  fox: { ar: 0.863, disc: "#fff1d8", rim: "#ffbf4d" },
  owl: { ar: 0.988, disc: "#ff9a62", rim: "#ffd9a8" },
  penguin: { ar: 0.905, disc: "#8fdcff", rim: "#ffffff" },
  bear: { ar: 1.03, disc: "#ffc85c", rim: "#7a3b1d" },
  cat: { ar: 1.05, disc: "#ffd0e4", rim: "#ff6fa8" },
  frog: { ar: 1.07, disc: "#ffe27a", rim: "#1f9d57" },
  koala: { ar: 1.57, disc: "#c9f5da", rim: "#38b58a" },
  lion: { ar: 0.99, disc: "#b8e4ff", rim: "#2f7fe0" },
  monkey: { ar: 1.33, disc: "#d9ccff", rim: "#8f6bff" },
} as const;
export type Animal = keyof typeof HEADS;

/** A round embroidered badge: a woven disc, a thick stitched rim, and the scout's face. `sew` from 0 to 1 runs the thread around it. At `rest` the face has a picture in its exact size. */
export const MeritBadge: React.FC<{ n: Animal; size: number; sew: number; nod?: number; face?: boolean; rest?: boolean }> = ({ n, size, sew, nod = 0, face = true, rest = false }) => {
  const { ar, disc, rim } = HEADS[n];
  const r = 50;
  const fh = ar > 1.2 ? 58 : n === "fox" ? 76 : 68;
  const h = Math.round((size * fh) / 100);
  return (
    <div style={{ position: "absolute", left: -size / 2, top: -size / 2, width: size, height: size }}>
      <svg width={size} height={size} viewBox="0 0 100 100" style={{ position: "absolute", inset: 0, overflow: "visible" }}>
        <defs>
          <pattern id={`weave-${n}`} width="2.6" height="2.6" patternUnits="userSpaceOnUse" patternTransform="rotate(38)"><rect width="2.6" height="1.2" fill="#5a2c00" opacity="0.07" /></pattern>
          <radialGradient id={`shade-${n}`} cx="0.4" cy="0.3" r="0.8"><stop offset="0" stopColor="#fff" stopOpacity="0.5" /><stop offset="0.55" stopColor="#fff" stopOpacity="0" /><stop offset="1" stopColor="#3a1400" stopOpacity="0.18" /></radialGradient>
        </defs>
        <circle cx={r} cy={r} r={47} fill={disc} />
        <circle cx={r} cy={r} r={47} fill={`url(#weave-${n})`} />
        <circle cx={r} cy={r} r={47} fill={`url(#shade-${n})`} />
        <circle cx={r} cy={r} r={46.6} fill="none" stroke={rim} strokeWidth={6.6} />
        <circle cx={r} cy={r} r={46.6} fill="none" stroke="#2a0f00" strokeOpacity="0.2" strokeWidth={6.6} strokeDasharray="0.55 0.95" />
        <circle cx={r} cy={r} r={48.8} fill="none" stroke="#fff" strokeOpacity="0.35" strokeWidth={0.7} />
        <circle cx={r} cy={r} r={40} fill="none" stroke={rim} strokeWidth={1.1} strokeLinecap="round" strokeDasharray="3.1 2.13" opacity={0.95} style={{ clipPath: sew >= 1 ? undefined : `polygon(50% 50%, 50% -10%, ${Array.from({ length: 13 }, (_, i) => { const a = (i / 12) * sew * 2 * Math.PI; return `${50 + 90 * Math.sin(a)}% ${50 - 90 * Math.cos(a)}%`; }).join(", ")})` }} />
      </svg>
      {face ? <Img decoding="sync" src={staticFile(rest ? `pip/head-${n}-${h}.png` : `pip/head-${n}.png`)} style={{ position: "absolute", left: "50%", top: `${n === "fox" ? 54 : 50.5}%`, height: h, width: Math.round(h * ar), transform: `translate(-50%,-50%) rotate(${nod}deg)`, transformOrigin: "50% 80%", filter: `drop-shadow(0 ${size * 0.02}px ${size * 0.02}px rgba(60,20,0,0.35))` }} /> : null}
    </div>
  );
};

/** The sash: `w` wide, `len` long, its centre at 0, 0. */
const Sash: React.FC<{ w: number; len: number; slide: number }> = ({ w, len, slide }) => {
  const e = w * 0.075;
  const st = w * 0.0085;
  return (
    <svg width={w} height={len} viewBox={`0 0 ${w} ${len}`} style={{ position: "absolute", left: -w / 2, top: -len / 2, overflow: "visible" }}>
      <defs>
        <linearGradient id="sash" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stopColor="#2c1b92" /><stop offset="0.2" stopColor="#4630cb" /><stop offset="0.52" stopColor="#3925b4" /><stop offset="0.8" stopColor="#452fca" /><stop offset="1" stopColor="#27177f" /></linearGradient>
        <linearGradient id="edge" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stopColor="#8b6cff" /><stop offset="0.5" stopColor="#a78fff" /><stop offset="1" stopColor="#7a59f6" /></linearGradient>
        <pattern id="sash-twill" width="9" height="9" patternUnits="userSpaceOnUse" patternTransform={`translate(0 ${slide}) rotate(-32)`}><rect width="9" height="4" fill="#fff" opacity="0.05" /></pattern>
      </defs>
      <rect width={w} height={len} fill="url(#sash)" />
      <rect width={w} height={len} fill="url(#sash-twill)" />
      {[0, w - e].map((x) => <rect key={x} x={x} width={e} height={len} fill="url(#edge)" />)}
      {[e / 2, w - e / 2, e + w * 0.028, w - e - w * 0.028].map((x) => <line key={x} x1={x} x2={x} y1={0} y2={len} stroke="#ffbf73" strokeWidth={st} strokeLinecap="round" strokeDasharray={`${st * 3.4} ${st * 2.1}`} strokeDashoffset={-slide} />)}
    </svg>
  );
};

type Spot = { n: Animal; u: number; v: number; s: number; land: number; r: number };
const LAYOUT = {
  wide: { at: { x: 1466, y: 566 }, w: 470, turn: 24, spots: [
    { n: "owl", u: -446, v: -100, s: 188, land: -0.2, r: -8 }, { n: "bear", u: -446, v: 100, s: 188, land: -0.04, r: 9 },
    { n: "penguin", u: -246, v: -100, s: 188, land: 0.18, r: 7 }, { n: "frog", u: -246, v: 100, s: 188, land: 0.4, r: -7 },
    { n: "cat", u: 330, v: -100, s: 188, land: 0.62, r: -6 }, { n: "koala", u: 330, v: 100, s: 188, land: 0.84, r: 8 },
    { n: "fox", u: 42, v: 0, s: 372, land: 1.24, r: -3 },
  ] as Spot[] },
  square: { at: { x: 540, y: 716 }, w: 452, turn: 77, spots: [
    { n: "owl", u: 432, v: 95, s: 170, land: -0.2, r: -8 }, { n: "bear", u: 432, v: -95, s: 170, land: -0.06, r: 9 },
    { n: "penguin", u: 262, v: 95, s: 170, land: 0.12, r: 7 }, { n: "frog", u: 262, v: -95, s: 170, land: 0.3, r: -7 },
    { n: "lion", u: -262, v: 95, s: 170, land: 0.48, r: 7 }, { n: "cat", u: -262, v: -95, s: 170, land: 0.64, r: -6 },
    { n: "monkey", u: -432, v: 95, s: 170, land: 0.8, r: -7 }, { n: "koala", u: -432, v: -95, s: 170, land: 0.94, r: 8 },
    { n: "fox", u: 0, v: 0, s: 366, land: 1.24, r: -3 },
  ] as Spot[] },
};
const AIR = 0.42;

const where = (wide: boolean, s: Spot): Pt => {
  const L = LAYOUT[wide ? "wide" : "square"];
  const a = (L.turn * Math.PI) / 180;
  return { x: L.at.x + s.v * Math.cos(a) - s.u * Math.sin(a), y: L.at.y + s.v * Math.sin(a) + s.u * Math.cos(a) };
};
/** Where the face of the fox is, and how high it is, for the cut to the new-scout window. */
export const foxAt = (wide: boolean) => {
  const s = LAYOUT[wide ? "wide" : "square"].spots.find((x) => x.n === "fox")!;
  const p = where(wide, s);
  return { x: p.x, y: p.y + s.s * 0.04, h: s.s * 0.76, r: s.r };
};

/** The opening: badges fall on a scout sash, and the thread runs around each one. The fox comes last. */
export const Hook: React.FC<{ t: number; W: number; H: number; wide: boolean; outAt: number }> = ({ t, W, wide, outAt }) => {
  const L = LAYOUT[wide ? "wide" : "square"];
  const fox = foxAt(wide);
  // Each landing pushes the sash a little.
  const hit = L.spots.reduce((s, b) => {
    const k = t - b.land;
    return k <= 0 ? s : s + (b.n === "fox" ? 0.036 : 0.008) * Math.exp(-k * 8) * Math.sin(k * 24);
  }, 0);
  const settle = 1 - spr(t + 0.5, 0.9, 0.7);
  const away = tw(t, outAt, outAt + 0.8, ease.in);
  const slide = 26 * t;
  return (
    <AbsoluteFill>
      <AbsoluteFill style={{ transform: `scale(${1 - hit + away * 0.5})`, transformOrigin: `${fox.x}px ${fox.y}px` }}>
        {[0, 1, 2].map((i) => {
          const r = (wide ? 400 : 350) + i * (wide ? 170 : 140) + 10 * Math.sin(t * 2 + i);
          return <div key={i} style={{ position: "absolute", left: L.at.x - r, top: L.at.y - r, width: r * 2, height: r * 2, borderRadius: "50%", background: "rgba(255,255,255,0.055)" }} />;
        })}
        <div style={{ position: "absolute", left: 0, top: 0, width: 0, height: 0, transform: `translate(${L.at.x}px,${L.at.y}px) rotate(${L.turn + settle * 7}deg)`, filter: "drop-shadow(0 34px 50px rgba(14,2,70,0.6))" }}><Sash w={L.w} len={1700} slide={slide} /></div>
        {L.spots.map((b, i) => {
          const p = (t - (b.land - AIR)) / AIR;
          if (p <= 0) return null;
          const q = clamp(p) ** 1.7;
          const k = Math.max(0, t - b.land);
          const at = where(wide, b);
          // The badges come from the side that has no headline.
          const out = wide ? { x: at.x + (b.n === "fox" ? 210 : 330), y: at.y + (b.u < 0 ? -200 : 260) } : { x: at.x + (b.n === "fox" ? 0 : Math.sign(at.x - 540) * 190), y: at.y + (b.n === "fox" ? 420 : 470) };
          const flat = p < 1 ? 1 : 1 + 0.12 * Math.exp(-k * 9) * Math.sin(k * 26);
          const s = mix(b.n === "fox" ? 1.7 : 2.3, 1, q) * flat;
          const up = 1 - q;
          return (
            <div key={b.n} style={{ position: "absolute", left: 0, top: 0, width: 0, height: 0, opacity: clamp(p * 4) }}>
              <div style={{ position: "absolute", left: -b.s / 2, top: -b.s / 2, width: b.s, height: b.s, borderRadius: "50%", background: "#0c0436", opacity: 0.5 - 0.3 * up, transform: `translate(${mix(out.x, at.x, q) - 30 * up}px,${at.y + 9 + 170 * up}px) scale(${1.01 + up * 0.5})`, filter: `blur(${b.s * 0.05 + up * 26}px)` }} />
              <div style={{ position: "absolute", left: 0, top: 0, width: 0, height: 0, transform: `translate(${mix(out.x, at.x, q)}px,${mix(out.y, at.y, q)}px) rotate(${b.r + up * (i % 2 ? 70 : -70)}deg) scale(${s})` }}>
                <MeritBadge n={b.n} size={b.s} sew={tw(t, b.land + 0.04, b.land + (b.n === "fox" ? 0.6 : 0.44), ease.inOut)} nod={p < 1 ? 0 : 4.5 * Math.sin((t - b.land) * 3.1 + i) * tw(k, 0.1, 0.7)} face={!(b.n === "fox" && t >= outAt)} rest={p >= 1} />
              </div>
            </div>
          );
        })}
      </AbsoluteFill>
      {wide ? <Head t={t} lines={["Busy building?", "Send a Scout"]} inAt={-2} outAt={outAt - 0.06} size={132} cx={104} cy={540} align="left" dot="#fff" /> : <Head t={t} lines={["Busy building?", "Send a Scout"]} inAt={-2} outAt={outAt - 0.06} size={114} cx={W / 2} cy={158} dot="#fff" />}
    </AbsoluteFill>
  );
};
