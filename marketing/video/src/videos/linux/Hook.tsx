import React from "react";
import { AbsoluteFill, Img, staticFile } from "remotion";
import { FONT } from "../../kit/brand";
import { ease } from "../../kit/timing";
import { C, clamp, Head, mix, spr, tw } from "../ios/base";
import { DESK, Shot } from "./Desktop";

/** The desktops that pass on the monitor, and when each one comes in. */
const SHOWS = [
  { name: "wall", at: -1 },
  { name: "recipe", at: 0.42 },
  { name: "weather", at: 0.86 },
  { name: "piano", at: 1.3 },
  { name: "snake", at: 1.74 },
];

/** A monitor, drawn: its screen shows real Linux desktops. `w` is the screen's width. */
const Monitor: React.FC<{ t: number; w: number }> = ({ t, w }) => {
  const h = (w * DESK.h) / DESK.w;
  const b = w * 0.021;
  return (
    <div style={{ position: "relative", width: w + b * 2, height: h + b * 2 + w * 0.17 }}>
      <div style={{ position: "absolute", left: "50%", top: h + b, width: w * 0.2, height: w * 0.16, marginLeft: -w * 0.1, background: "linear-gradient(180deg,#6d6787 0%,#b9b4c8 46%,#dcd9e6 100%)", clipPath: "polygon(16% 0, 84% 0, 100% 100%, 0 100%)" }} />
      <div style={{ position: "absolute", left: "50%", top: h + b * 2 + w * 0.128, width: w * 0.36, height: w * 0.03, marginLeft: -w * 0.18, borderRadius: w * 0.012, background: "linear-gradient(180deg,#f2f0f7 0%,#aaa4bc 100%)", boxShadow: "0 34px 60px -14px rgba(10,0,60,0.8)" }} />
      <div style={{ position: "absolute", left: 0, top: 0, width: w + b * 2, height: h + b * 2, borderRadius: w * 0.036, background: "#0a0911", boxShadow: "0 60px 120px -34px rgba(10,0,60,0.85), inset 0 0 0 2px #4a4657" }}>
        <div style={{ position: "absolute", left: b, top: b, width: w, height: h, borderRadius: w * 0.017, overflow: "hidden", background: "#1a1238" }}>
          {SHOWS.map((s, i) => {
            const p = tw(t, s.at, s.at + 0.34, ease.inOut);
            const next = SHOWS[i + 1];
            const gone = next ? tw(t, next.at, next.at + 0.34, ease.inOut) : 0;
            return p <= 0 || gone >= 1 ? null : <div key={s.name} style={{ position: "absolute", left: 0, top: 0, transform: `translateX(${(1 - p - gone * 0.3) * w}px)` }}><Shot name={s.name} w={w} /></div>;
          })}
        </div>
      </div>
    </div>
  );
};

/** The FREE mark that DAEX puts on its free models. */
const Free: React.FC<{ size: number; turn: number }> = ({ size, turn }) => {
  const n = 14;
  const d = Array.from({ length: n * 2 }, (_, i) => {
    const r = i % 2 ? 84 : 98;
    const a = (i * Math.PI) / n;
    return `${i ? "L" : "M"}${(100 + r * Math.sin(a)).toFixed(2)} ${(100 - r * Math.cos(a)).toFixed(2)}`;
  }).join(" ");
  return (
    <div style={{ position: "relative", width: size, height: size, filter: `drop-shadow(0 ${size * 0.1}px ${size * 0.12}px rgba(12,2,60,0.5))` }}>
      <svg viewBox="-4 -4 208 208" width={size} height={size} style={{ display: "block", transform: `rotate(${turn}deg)` }}><path d={`${d} Z`} fill="#93d1ff" stroke="#93d1ff" strokeWidth="12" strokeLinejoin="round" /></svg>
      <div style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center", fontFamily: FONT.sans, fontWeight: 820, fontSize: size * 0.3, letterSpacing: "-0.03em", color: "#120f26" }}>FREE</div>
    </div>
  );
};

const Tile: React.FC<{ size: number; p: number; children: React.ReactNode }> = ({ size, p, children }) => (
  <div style={{ width: size, height: size, borderRadius: size * 0.235, background: "linear-gradient(160deg,#2a2540,#12101d)", boxShadow: `0 ${size * 0.16}px ${size * 0.36}px -${size * 0.1}px rgba(16,2,70,0.75), inset 0 0 0 1.5px rgba(255,255,255,0.14)`, display: "grid", placeItems: "center", transform: `translateY(${(1 - p) * 60}px) scale(${mix(0.3, 1, p)}) rotate(${(1 - p) * -24}deg)`, opacity: clamp(p * 3) }}>{children}</div>
);
const WHITE = "brightness(0) invert(1)";
const AGENTS = [
  { file: "claude-color", k: 0.58 },
  { file: "openai", k: 0.58, white: true },
  { file: "cursor", k: 0.56, white: true },
  { file: "gemini-color", k: 0.56 },
  { file: "deepseek-color", k: 0.62 },
];

/** The opening: Tux jumps in front of a Linux computer, and the FREE mark goes on it. */
export const Hook: React.FC<{ t: number; W: number; H: number; wide: boolean; landAt: number; outAt: number }> = ({ t, W, H, wide, landAt, outAt }) => {
  const mw = wide ? 716 : 640;
  const m = wide ? { x: 1474, y: 246 } : { x: 604, y: 306 };
  const mh = (mw * DESK.h) / DESK.w;
  const out = tw(t, outAt, outAt + 0.55, ease.inOut);
  // Tux: a jump from below the frame that is in the air at frame 0, then a landing that squashes.
  const th = wide ? 420 : 350;
  const tx = wide ? 1172 : 206;
  const floor = m.y + mh + mw * 0.21 + (wide ? 34 : 26);
  const u = clamp((t + 0.16) / (landAt + 0.16));
  const air = u < 1 ? 4 * u * (1 - u) * (wide ? 360 : 260) - (1 - u) * (H - floor + th * 0.55) : 0;
  const k = Math.max(0, t - landAt);
  const squash = u < 1 ? -0.07 * Math.sin(Math.PI * u) : 0.17 * Math.exp(-7.5 * k) * Math.cos(21 * k);
  const shake = k > 0 ? 13 * Math.exp(-8 * k) * Math.sin(30 * k) : 0;
  const hit = tw(t, landAt, landAt + 0.75, ease.out);
  const free = spr(t - (landAt + 0.24), 2.2, 0.55);
  const fs = wide ? 218 : 190;
  const f = wide ? { x: m.x + mw / 2 - 66, y: m.y + 6 } : { x: m.x + mw / 2 - 4, y: m.y + 44 };
  const tile = wide ? 122 : 108;
  const pop = (i: number) => spr(t - (landAt + 0.12 + i * 0.075), 2.3, 0.62);
  const drops = Array.from({ length: 14 }, (_, i) => {
    const a = -Math.PI * (0.04 + (0.92 * i) / 13) + ((i * 37) % 11) * 0.02;
    const v = (430 + ((i * 53) % 9) * 52) * (wide ? 1 : 0.7);
    return { x: tx + Math.cos(a) * v * k, y: floor - 24 + Math.sin(a) * v * k + 1250 * k * k, r: 8 + ((i * 29) % 7) * 2.8, c: i % 3 === 0 ? "#ffffff" : i % 3 === 1 ? "#ffcb2e" : C.lilac };
  });
  return (
    <AbsoluteFill style={{ transform: `translateY(${-out * (H + 160)}px)` }}>
      <div style={{ position: "absolute", left: m.x, top: m.y + mh / 2 }}>
        {[0, 1, 2].map((i) => {
          const r = (wide ? 430 : 380) + i * (wide ? 140 : 120) + hit * 46;
          return <div key={i} style={{ position: "absolute", left: -r, top: -r, width: r * 2, height: r * 2, borderRadius: "50%", background: "rgba(255,255,255,0.06)" }} />;
        })}
      </div>
      <div style={{ position: "absolute", left: m.x - mw * 0.521, top: m.y - mw * 0.021, transform: `translateY(${shake}px)` }}><Monitor t={t} w={mw} /></div>
      {k > 0 && k < 0.9 ? drops.map((d, i) => <div key={i} style={{ position: "absolute", left: d.x - d.r, top: d.y - d.r, width: d.r * 2, height: d.r * 2, borderRadius: "50%", background: d.c }} />) : null}
      {free > 0 ? <div style={{ position: "absolute", left: f.x - fs / 2, top: f.y - fs / 2, transform: `scale(${free}) rotate(${mix(-70, 11, clamp(free, 0, 1.2))}deg)` }}><Free size={fs} turn={t * 16} /></div> : null}
      <div style={{ position: "absolute", left: tx - (th * 216) / 256 / 2, top: floor - th, width: (th * 216) / 256, height: th, transform: `translateY(${-air}px) rotate(${(1 - u) * -9}deg) scale(${1 + squash * 0.8},${1 - squash})`, transformOrigin: "50% 100%", filter: "drop-shadow(0 26px 26px rgba(14,2,66,0.45))" }}>
        <Img decoding="sync" src={staticFile("os/tux.svg")} style={{ display: "block", width: "100%", height: "100%" }} />
      </div>
      {wide ? <Head t={t} lines={["Free Linux", "computers for", "your agents"]} inAt={-2} size={130} cx={104} cy={436} align="left" dot="#fff" /> : <Head t={t} lines={["Free Linux computers", "for your agents"]} inAt={-2} size={94} cx={W / 2} cy={150} dot="#fff" />}
      <div style={{ position: "absolute", left: wide ? 108 : W / 2 - (tile * 5 + 22 * 4) / 2, top: wide ? 742 : 908, display: "flex", gap: 22 }}>
        {AGENTS.map((a, i) => <Tile key={a.file} size={tile} p={pop(i)}><Img decoding="sync" src={staticFile(`providers/${a.file}.svg`)} style={{ width: tile * a.k, height: tile * a.k, filter: a.white ? WHITE : undefined }} /></Tile>)}
      </div>
    </AbsoluteFill>
  );
};
