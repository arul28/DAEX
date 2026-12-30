import React from "react";
import { AbsoluteFill } from "remotion";
import { ease } from "../../kit/timing";
import { clamp, Head, tw } from "../ios/base";
import { Badge } from "./parts";

const AGENTS = [
  { logo: "claude-color", color: "#7db8ff", at: 0.66, amp: 0.1, f: 2.1, ph: 0.4, gap: 330 },
  { logo: "cursor", color: "#ff9d4d", at: 0.5, amp: 0.12, f: 1.7, ph: 2.2, gap: 260 },
  { logo: "codex-color", color: "#3fe0a4", at: 0.74, amp: 0.09, f: 2.4, ph: 3.6, gap: 300 },
  { logo: "gemini-color", color: "#ff86c6", at: 0.56, amp: 0.13, f: 1.9, ph: 5.0, gap: 380 },
  { logo: "opencode", color: "#37e2d0", at: 0.7, amp: 0.1, f: 2.2, ph: 1.4, gap: 280 },
  { logo: "grok", color: "#ffc93c", at: 0.46, amp: 0.13, f: 1.6, ph: 0, gap: 350 },
];

/**
 * The opening: one branch splits into six lanes, and six agents race along them.
 * Everything moves from frame 0, and each agent leaves its commits behind.
 */
export const Hook: React.FC<{ t: number; W: number; H: number; wide: boolean; outAt: number }> = ({ t, W, H, wide, outAt }) => {
  const y0 = wide ? 374 : 396;
  const step = wide ? 116 : 112;
  const size = wide ? 96 : 88;
  const mid = y0 + step * 2.5;
  const cam = 980 * t + 260 * t * t * 0.5;
  // World x 0 is the end of the trunk; at frame 0 it is a little inside the frame.
  const zero = W * (wide ? 0.1 : 0.06) - cam;
  const fan = wide ? 470 : 380;
  const out = tw(t, outAt, outAt + 0.68, ease.inOut);
  const exit = tw(t, outAt - 0.12, outAt + 0.42, ease.in);
  const line = 9;
  const ahead = wide ? 0.05 : 0;
  return (
    <AbsoluteFill style={{ transform: `translateY(${-out * (H + 160)}px)` }}>
      <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} style={{ position: "absolute", left: 0, top: 0, overflow: "visible" }}>
        <defs>
          {AGENTS.map((a) => (
            <linearGradient key={a.logo} id={`go-${a.logo}`} x1="0" y1="0" x2="1" y2="0"><stop offset="0" stopColor={a.color} stopOpacity="0" /><stop offset="1" stopColor={a.color} stopOpacity="0.6" /></linearGradient>
          ))}
        </defs>
        {AGENTS.map((a, i) => {
          const y = y0 + i * step;
          const x = W * (ahead + a.at + a.amp * Math.sin(a.f * t + a.ph)) + exit * W;
          return (
            <g key={a.logo}>
              {zero + fan > -40 ? <path d={`M${zero} ${mid} C${zero + fan * 0.52} ${mid} ${zero + fan * 0.42} ${y} ${zero + fan} ${y}`} fill="none" stroke={a.color} strokeWidth={line} strokeLinecap="round" /> : null}
              <rect x={Math.max(-20, zero + fan - 1)} y={y - line / 2} width={Math.max(0, x - Math.max(-20, zero + fan - 1))} height={line} fill={a.color} />
              <rect x={x - 300} y={y - size * 0.3} width={300} height={size * 0.6} fill={`url(#go-${a.logo})`} />
            </g>
          );
        })}
        {zero > -40 ? <><rect x={-20} y={mid - line * 0.7} width={Math.max(0, zero + 20)} height={line * 1.4} fill="#fff" /><circle cx={zero} cy={mid} r={21} fill="#fff" /><circle cx={zero} cy={mid} r={10} fill="#5b38ef" /></> : null}
        {AGENTS.map((a, i) => {
          const y = y0 + i * step;
          const x = W * (ahead + a.at + a.amp * Math.sin(a.f * t + a.ph)) + exit * W;
          const dots = [];
          for (let k = Math.max(0, Math.floor((-60 - zero - fan) / a.gap)); k < 60; k++) {
            const dx = zero + fan + 60 + k * a.gap + (i * 97) % 140;
            if (dx > x - size * 0.45) break;
            const p = clamp((x - size * 0.45 - dx) / 90);
            const s = p < 1 ? p * (1.5 - 0.5 * p) : 1;
            if (dx > -40) dots.push(<g key={k}><circle cx={dx} cy={y} r={19 * s} fill="#fff" /><circle cx={dx} cy={y} r={10 * s} fill={a.color} /></g>);
          }
          return <g key={a.logo}>{dots}</g>;
        })}
      </svg>
      {AGENTS.map((a, i) => {
        const x = W * (ahead + a.at + a.amp * Math.sin(a.f * t + a.ph)) + exit * W;
        const v = a.amp * a.f * Math.cos(a.f * t + a.ph);
        return <div key={a.logo} style={{ position: "absolute", left: 0, top: 0, transform: `translate(${x - size / 2}px,${y0 + i * step - size / 2}px) skewX(${-4 - v * 14 - exit * 14}deg)` }}><Badge logo={a.logo} size={size} /></div>;
      })}
      {wide ? <Head t={t} lines={["Run all your agents at once"]} inAt={-2} size={124} cx={W / 2} cy={178} dot="#fff" /> : <Head t={t} lines={["Run all your", "agents at once"]} inAt={-2} size={118} cx={W / 2} cy={178} dot="#fff" />}
    </AbsoluteFill>
  );
};
