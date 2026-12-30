import React, { useLayoutEffect, useRef } from "react";
import { AbsoluteFill, continueRender, delayRender } from "remotion";
import { FONT } from "../../kit/brand";
import { ease } from "../../kit/timing";
import { clamp, DOT, DOT_GAP, Head, HEAD_TRACK, HEAD_WEIGHT, mix, spr, textW, tw, type Pt } from "../ios/base";
import { Badge, Branch, lane, type LaneKey } from "./parts";
import { drawMerged, planetView } from "./planet/draw.js";

/** `at`: when each lane goes into the planet. The night sky is the wipe itself. */
export type MergeTimes = { start: number; at: Array<{ key: LaneKey; t: number }>; clean: number; end: number };

export const planetAt = (wide: boolean, W: number) => ({ x: W / 2, y: wide ? 660 : 698, r: wide ? 240 : 224 });

/** Where each branch waits before it goes in: an angle around the planet, from the top, in radians. */
const WAIT: Record<string, { a: number; from: number }> = {
  rocket: { a: 1.5, from: 1 },
  town: { a: -1.2, from: -1 },
  forest: { a: -1.76, from: -1 },
  clouds: { a: 0.8, from: 1 },
  balloons: { a: -1.2, from: -1 },
};

const Tag: React.FC<{ k: LaneKey; size: number }> = ({ k, size }) => {
  const l = lane(k);
  return (
    <div style={{ display: "inline-flex", alignItems: "center", gap: size * 0.3, height: size * 1.5, padding: `0 ${size * 0.62}px 0 ${size * 0.2}px`, borderRadius: size, background: "#100d1e", boxShadow: `0 0 0 ${size * 0.09}px ${l.color}, 0 ${size * 0.5}px ${size}px -${size * 0.3}px rgba(4,2,30,0.9)`, whiteSpace: "nowrap" }}>
      <Badge logo={l.logo} size={size * 1.16} style={{ borderRadius: "50%" }} />
      <Branch size={size * 0.74} color={l.color} />
      <span style={{ fontFamily: FONT.sans, fontWeight: 560, fontSize: size * 0.8, letterSpacing: "-0.02em", color: "#fff" }}>daex/{k}</span>
    </div>
  );
};

/**
 * All six branches go into `main`. The planet is not a picture: it is the code that
 * the six agents wrote, merged for real, and it draws every frame.
 */
export const MergeScene: React.FC<{ t: number; W: number; H: number; wide: boolean; k: MergeTimes; from: Pt }> = ({ t, W, H, wide, k, from }) => {
  const ref = useRef<HTMLCanvasElement>(null);
  const c = planetAt(wide, W);
  const lift = k.at.find((x) => x.key === "rocket")?.t ?? 0;
  useLayoutEffect(() => {
    const g = ref.current?.getContext("2d");
    if (!g) return;
    const parts: Record<string, number> = { "night-sky": 1 };
    for (const m of k.at) parts[m.key] = t < m.t ? 0 : t > m.t + 1.4 ? 1 : spr(t - m.t, 1.9, 0.5);
    // The rocket's own clock starts its launch at 1.
    drawMerged(g, planetView(W, H, t - lift + 0.92, c.r, c.y), parts);
    // Without this wait, Chrome can take the picture before the canvas and the labels on it show.
    const handle = delayRender("planet");
    let id = requestAnimationFrame(() => {
      id = requestAnimationFrame(() => {
        id = requestAnimationFrame(() => continueRender(handle));
      });
    });
    return () => {
      cancelAnimationFrame(id);
      continueRender(handle);
    };
  }, [t, W, H, c.r, c.y, k, lift]);
  const size = wide ? 52 : 40;
  const big = wide ? 104 : 96;
  const lines = ["Six agents", "Zero conflicts"];
  const wd = lines.map((l) => textW(l, big, HEAD_WEIGHT, HEAD_TRACK) + (DOT + DOT_GAP) * big);
  const space = big * 0.4;
  const x0 = (W - wd[0] - wd[1] - space) / 2;
  const bump = k.at.reduce((s, m) => s + Math.exp(-Math.max(0, t - m.t) * 7) * (t >= m.t ? Math.sin(Math.min(1, (t - m.t) * 9) * Math.PI) : 0), 0);
  const main = spr(t - k.start - 0.42, 2.1, 0.62);
  return (
    <AbsoluteFill style={{ background: "#141036", isolation: "isolate" }}>
      <canvas ref={ref} width={W} height={H} style={{ position: "absolute", left: 0, top: 0, width: W, height: H }} />
      <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} style={{ position: "absolute", left: 0, top: 0 }}>
        {k.at.map((m) => {
          const p = (t - m.t) / 0.7;
          return p > 0 && p < 1 ? <circle key={m.key} cx={c.x} cy={c.y} r={c.r * mix(0.98, 1.5, ease.out(p))} fill="none" stroke={lane(m.key).color} strokeWidth={14 * (1 - p)} opacity={1 - p} /> : null;
        })}
        {k.at.map((m) => {
          const s = WAIT[m.key];
          if (!s) return null;
          const head = tw(t, m.t - 0.95, m.t - 0.4, ease.out);
          const tail = tw(t, m.t - 0.12, m.t + 0.3, ease.inOut);
          if (head <= 0 || tail >= 1) return null;
          const edge = { x: c.x + Math.sin(s.a) * c.r, y: c.y - Math.cos(s.a) * c.r };
          const out = { x: s.from < 0 ? -20 : W + 20, y: edge.y };
          return <path key={m.key} d={`M${mix(out.x, edge.x, tail)} ${edge.y} L${mix(out.x, edge.x, head)} ${edge.y}`} stroke={lane(m.key).color} strokeWidth={10} strokeLinecap="round" />;
        })}
      </svg>
      <div style={{ position: "absolute", left: c.x, top: c.y, transform: `translate(-50%,-50%) scale(${main * (1 + bump * 0.09)})`, display: "inline-flex", alignItems: "center", gap: size * 0.28, height: size * 1.62, padding: `0 ${size * 0.62}px 0 ${size * 0.5}px`, borderRadius: size, background: "#fff", boxShadow: "0 18px 40px -12px rgba(6,20,60,0.6)", whiteSpace: "nowrap" }}>
        <Branch size={size * 0.86} color="#5b38ef" />
        <span style={{ fontFamily: FONT.sans, fontWeight: 620, fontSize: size * 0.98, letterSpacing: "-0.03em", color: "#17122b" }}>main</span>
      </div>
      {k.at.map((m) => {
        const s = WAIT[m.key];
        const night = !s;
        const come = tw(t, m.t - 0.95, m.t - 0.4, ease.out);
        const dive = tw(t, m.t - 0.24, m.t + 0.04, ease.in);
        if (come <= 0 || dive >= 1) return null;
        const a = s?.a ?? 0;
        const side = s?.from ?? 0;
        const half = wide ? 214 : 168;
        const wait = night ? { x: from.x, y: from.y } : { x: wide ? c.x + side * (Math.abs(Math.sin(a)) * c.r + half + 104) : c.x + side * (W / 2 - half - 20), y: c.y - Math.cos(a) * c.r };
        const x = mix(night ? wait.x : wait.x + side * (half * 2 + (wide ? 420 : 60)) * (1 - come), c.x, dive);
        const y = mix(wait.y, c.y, dive);
        const o = night ? clamp((t - k.start) * 8) : 1;
        return <div key={m.key} style={{ position: "absolute", left: 0, top: 0, opacity: o, transform: `translate(${x}px,${y}px) translate(-50%,-50%) scale(${(night ? spr(t - k.start, 2.2, 0.7) : 1) * mix(1, 0.2, dive)})` }}><Tag k={m.key} size={size} /></div>;
      })}
      {wide ? (
        <>
          <Head t={t} lines={[lines[0]]} inAt={k.start + 0.5} size={big} cx={mix(Math.round((W - wd[0]) / 2), Math.round(x0), tw(t, k.clean - 0.2, k.clean + 0.4, ease.inOut))} cy={124} align="left" dot="#fff" />
          <Head t={t} lines={[lines[1]]} inAt={k.clean + 0.08} size={big} cx={x0 + wd[0] + space} cy={124} align="left" dot="#fff" />
        </>
      ) : (
        <>
          <Head t={t} lines={[lines[0]]} inAt={k.start + 0.5} size={big} cx={W / 2} cy={100} dot="#fff" />
          <Head t={t} lines={[lines[1]]} inAt={k.clean} size={big} cx={W / 2} cy={204} dot="#fff" />
        </>
      )}
    </AbsoluteFill>
  );
};
