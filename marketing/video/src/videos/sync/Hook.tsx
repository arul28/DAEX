import React from "react";
import { AbsoluteFill } from "remotion";
import { ease } from "../../kit/timing";
import { clamp, Head, mix, spr, tw } from "../ios/base";
import { Phone, SCREEN } from "../ios/Phone";
import { Badge } from "../lanes/parts";

/** Each agent drops into the pocket: `land` is when. `x` is its place between the phone and the edge of the pocket, `peek` how far it looks out. */
const AGENTS = [
  { logo: "claude-color", land: 0.32, side: -1, x: 0.24, peek: 0.68, r: -10 },
  { logo: "codex-color", land: 0.56, side: 1, x: 0.25, peek: 0.66, r: 9 },
  { logo: "cursor", land: 0.82, side: -1, x: 0.66, peek: 0.5, r: -16 },
  { logo: "gemini-color", land: 1.06, side: 1, x: 0.67, peek: 0.48, r: 15 },
  { logo: "opencode", land: 1.32, side: -1, x: 0.46, peek: 1.36, r: 7 },
  { logo: "grok", land: 1.56, side: 1, x: 0.45, peek: 1.34, r: -8 },
] as const;

/** A jeans pocket, `w` wide. Its opening is at y = 0. */
const front = (w: number, h: number, inset = 0, top = 0) => {
  const i = inset;
  const r = w * 0.07;
  return `M${i} ${top} Q${w / 2} ${top + w * 0.05} ${w - i} ${top} L${w * 0.975 - i} ${h * 0.7 - i * 0.3} Q${w * 0.972 - i} ${h * 0.7 + r - i * 0.5} ${w * 0.9 - i * 0.8} ${h * 0.78 + r * 0.4 - i * 0.6} L${w / 2 + r} ${h - r * 0.45 - i * 1.1} Q${w / 2} ${h + r * 0.1 - i * 1.15} ${w / 2 - r} ${h - r * 0.45 - i * 1.1} L${w * 0.1 + i * 0.8} ${h * 0.78 + r * 0.4 - i * 0.6} Q${w * 0.028 + i} ${h * 0.7 + r - i * 0.5} ${w * 0.025 + i} ${h * 0.7 - i * 0.3} Z`;
};

const THREAD = "#ffbf73";

const Fabric: React.FC<{ w: number; h: number; back?: boolean }> = ({ w, h, back }) => (
  <svg width={w} height={h * 1.06} viewBox={`0 0 ${w} ${h * 1.06}`} style={{ position: "absolute", left: 0, top: 0, overflow: "visible" }}>
    <defs>
      <linearGradient id="denim" x1="0" y1="0" x2="0.25" y2="1"><stop offset="0" stopColor="#4a35d2" /><stop offset="0.55" stopColor="#3522ab" /><stop offset="1" stopColor="#26167f" /></linearGradient>
      <pattern id="twill" width="9" height="9" patternUnits="userSpaceOnUse" patternTransform="rotate(-32)"><rect width="9" height="4" fill="#fff" opacity="0.05" /></pattern>
      <radialGradient id="rivet" cx="0.35" cy="0.3" r="0.8"><stop offset="0" stopColor="#ffe2b8" /><stop offset="0.5" stopColor="#e39a4f" /><stop offset="1" stopColor="#8a4d22" /></radialGradient>
    </defs>
    {back ? (
      <path d={`M${w * 0.012} ${w * 0.02} Q${w / 2} ${-w * 0.075} ${w * 0.988} ${w * 0.02} L${w * 0.97} ${h * 0.4} L${w * 0.03} ${h * 0.4} Z`} fill="#160b56" stroke="#3a27b8" strokeWidth={w * 0.012} />
    ) : (
      <>
        <path d={front(w, h)} fill="url(#denim)" />
        <path d={front(w, h)} fill="url(#twill)" />
        <path d={`M0 0 Q${w / 2} ${w * 0.05} ${w} 0 L${w * 0.994} ${w * 0.118} Q${w / 2} ${w * 0.168} ${w * 0.006} ${w * 0.118} Z`} fill="#fff" opacity="0.06" />
        <path d={front(w, h, w * 0.026, w * 0.026)} fill="none" stroke={THREAD} strokeWidth={w * 0.0075} strokeDasharray={`${w * 0.026} ${w * 0.015}`} strokeLinecap="round" />
        <path d={`M${w * 0.03} ${w * 0.112} Q${w / 2} ${w * 0.162} ${w * 0.97} ${w * 0.112}`} fill="none" stroke={THREAD} strokeWidth={w * 0.0075} strokeDasharray={`${w * 0.026} ${w * 0.015}`} strokeLinecap="round" />
        {[0.072, 0.928].map((x) => <circle key={x} cx={w * x} cy={w * 0.075} r={w * 0.021} fill="url(#rivet)" />)}
      </>
    )}
  </svg>
);

/** The opening: an iPhone drops into a pocket, and the agents jump in after it. The camera then goes into the pocket. */
export const Hook: React.FC<{ t: number; W: number; H: number; wide: boolean; outAt: number; screen: React.ReactNode }> = ({ t, W, H, wide, outAt, screen }) => {
  const w = wide ? 820 : 800;
  const h = w * 1.08;
  const cx = wide ? 1462 : 540;
  const top = wide ? 590 : 716;
  const ph = wide ? 960 : 770;
  const pw = (SCREEN.w * ph) / SCREEN.h;
  const size = wide ? 112 : 112;
  // Each landing pushes the pocket down a little.
  const hits = [0.12, ...AGENTS.map((a) => a.land)];
  const bump = hits.reduce((s, at, i) => {
    const k = t - at;
    return k <= 0 ? s : s + (i === 0 ? 30 : 13) * Math.exp(-k * 7) * Math.sin(k * 21);
  }, 0);
  const drop = spr(t + 0.32, 1.35, 0.62);
  const phoneTop = mix(-ph * 0.72, top - ph * (wide ? 0.53 : 0.5), drop) + bump * 0.8;
  const zoom = tw(t, outAt, outAt + 0.62, ease.in);
  const k = 1 + zoom * 7;
  const sway = Math.sin(t * 1.7) * 0.8;
  const center = { x: cx, y: top + h * 0.42 };
  return (
    <AbsoluteFill>
      <AbsoluteFill style={{ transform: zoom > 0 ? `scale(${k})` : undefined, transformOrigin: `${center.x}px ${center.y}px` }}>
        {[0, 1, 2].map((i) => {
          const r = (wide ? 400 : 330) + i * (wide ? 170 : 140) + 10 * Math.sin(t * 2 + i);
          return <div key={i} style={{ position: "absolute", left: cx - r, top: top - r + 40, width: r * 2, height: r * 2, borderRadius: "50%", background: "rgba(255,255,255,0.055)" }} />;
        })}
        <div style={{ position: "absolute", left: cx - w / 2, top: 0, width: w, height: h, transform: `translateY(${top + bump}px)` }}><Fabric w={w} h={h} back /></div>
        <div style={{ position: "absolute", left: cx - pw / 2, top: 0, transform: `translateY(${phoneTop}px) rotate(${mix(-9, 3.5, drop) + sway}deg)`, transformOrigin: "50% 80%" }}><Phone h={ph}><div style={{ position: "absolute", left: 0, top: 0, width: SCREEN.w, height: SCREEN.h, transformOrigin: "0 0", transform: `scale(${ph / SCREEN.h})` }}>{screen}</div></Phone></div>
        {AGENTS.map((a) => {
          const end = { x: cx + a.side * (pw / 2 + 8 + (w / 2 - pw / 2 - 8) * a.x), y: top - size * (a.peek - 0.5) };
          const air = 0.86;
          const p = (t - (a.land - air)) / air;
          if (p < 0) return null;
          const q = clamp(p);
          // On the wide frame the left agents come from above, so they never cross the headline.
          const above = wide && a.side < 0;
          const start = above ? { x: end.x + 40, y: -size } : { x: cx + a.side * (wide ? 560 : 660), y: top - (wide ? 200 : 40) };
          const lift = above ? 0 : (wide ? 250 : 290) * 4 * q * (1 - q);
          const settle = Math.max(0, t - a.land);
          const hop = p < 1 ? 0 : -size * 0.3 * Math.exp(-settle * 6) * Math.abs(Math.sin(settle * 9));
          const x = mix(start.x, end.x, q);
          const y = mix(start.y, end.y, above ? q * q : q) - lift + hop + bump;
          return <div key={a.logo} style={{ position: "absolute", left: 0, top: 0, transform: `translate(${x - size / 2}px,${y - size / 2}px) rotate(${a.r + (1 - q) * a.side * 200 + sway * 2}deg)` }}><Badge logo={a.logo} size={size} /></div>;
        })}
        <div style={{ position: "absolute", left: cx - w / 2, top: 0, width: w, height: h, transform: `translateY(${top + bump}px)`, filter: "drop-shadow(0 40px 60px rgba(14,2,70,0.55))" }}><Fabric w={w} h={h} /></div>
      </AbsoluteFill>
      {wide ? <Head t={t} lines={["Your agents,", "in your pocket"]} inAt={-2} outAt={outAt - 0.06} size={132} cx={104} cy={500} align="left" dot="#fff" /> : <Head t={t} lines={["Your agents,", "in your pocket"]} inAt={-2} outAt={outAt - 0.06} size={112} cx={W / 2} cy={158} dot="#fff" />}
      {zoom > 0.6 ? <AbsoluteFill style={{ background: "#3120a2", opacity: clamp((zoom - 0.6) / 0.35) }} /> : null}
    </AbsoluteFill>
  );
};
