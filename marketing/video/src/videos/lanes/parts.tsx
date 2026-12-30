import React from "react";
import { Img, staticFile } from "remotion";
import { FONT } from "../../kit/brand";
import { ease } from "../../kit/timing";
import { DOT, DOT_GAP, HEAD_TRACK, HEAD_WEIGHT, mix, spr, textW, tw } from "../ios/base";

/** The six lanes of the real run, in the order of the grid. `color` is the colour that DAEX gave to the lane. */
export const LANES = [
  { key: "forest", color: "#60a5fa", logo: "claude-color" },
  { key: "clouds", color: "#fb923c", logo: "codex-color" },
  { key: "town", color: "#34d399", logo: "githubcopilot" },
  { key: "rocket", color: "#2dd4bf", logo: "opencode" },
  { key: "night-sky", color: "#f472b6", logo: "gemini-color" },
  { key: "balloons", color: "#fbbf24", logo: "grok" },
] as const;
export type LaneKey = (typeof LANES)[number]["key"];
export const lane = (key: LaneKey) => LANES.find((l) => l.key === key) ?? LANES[0];

const ONE_COLOR = new Set(["cursor", "githubcopilot", "opencode", "grok"]);

/** An agent's logo on a dark tile. */
export const Badge: React.FC<{ logo: string; size: number; style?: React.CSSProperties }> = ({ logo, size, style }) => (
  <div style={{ width: size, height: size, borderRadius: size * 0.27, background: "linear-gradient(160deg,#2c2742,#12101d)", boxShadow: `0 ${size * 0.16}px ${size * 0.36}px -${size * 0.1}px rgba(16,2,70,0.75), inset 0 0 0 ${Math.max(1, size * 0.014)}px rgba(255,255,255,0.18)`, display: "grid", placeItems: "center", flex: "none", ...style }}>
    <Img decoding="sync" src={staticFile(`providers/${logo}.svg`)} style={{ width: size * 0.58, height: size * 0.58, display: "block", filter: ONE_COLOR.has(logo) ? "brightness(0) invert(1)" : undefined }} />
  </div>
);

/** DAEX's branch icon (Phosphor git-branch). */
export const Branch: React.FC<{ size: number; color: string }> = ({ size, color }) => (
  <svg width={size} height={size} viewBox="0 0 256 256" fill={color} style={{ display: "block", flex: "none" }}>
    <path d="M232 64a32 32 0 1 0-40 31v17a8 8 0 0 1-8 8H96a23.8 23.8 0 0 0-8 1.4V95a32 32 0 1 0-16 0v66a32 32 0 1 0 16 0v-17a8 8 0 0 1 8-8h88a24 24 0 0 0 24-24V95a32.1 32.1 0 0 0 24-31ZM64 64a16 16 0 1 1 16 16 16 16 0 0 1-16-16Zm32 128a16 16 0 1 1-16-16 16 16 0 0 1 16 16ZM200 80a16 16 0 1 1 16-16 16 16 0 0 1-16 16Z" />
  </svg>
);

/** A headline with one fixed word; the words after it roll. Each word ends with the round full stop. */
export const RollHead: React.FC<{ t: number; fixed: string; words: Array<{ at: number; text: string }>; outAt: number; W: number; cy: number; size: number; dot?: string }> = ({ t, fixed, words, outAt, W, cy, size, dot = "#fff" }) => {
  const start = words[0].at;
  if (t < start || t > outAt + 0.45) return null;
  const lh = size * 1.3;
  const gap = size * 0.235;
  const head = textW(fixed, size, HEAD_WEIGHT, HEAD_TRACK);
  const full = (s: string) => head + gap + textW(s, size, HEAD_WEIGHT, HEAD_TRACK) + (DOT + DOT_GAP) * size;
  let w = full(words[0].text);
  words.slice(1).forEach((x) => (w = mix(w, full(x.text), tw(t, x.at, x.at + 0.42, ease.inOut))));
  const q = tw(t, outAt, outAt + 0.26, ease.in);
  const text: React.CSSProperties = { position: "absolute", left: 0, top: 0, whiteSpace: "nowrap", display: "inline-flex" };
  return (
    <div style={{ position: "absolute", left: 0, top: 0, transform: `translate(${(W - w) / 2}px,${Math.round(cy - lh / 2)}px)`, height: lh, width: w + size, overflow: "hidden", fontFamily: FONT.sans, fontWeight: HEAD_WEIGHT, fontSize: size, letterSpacing: `${HEAD_TRACK}em`, lineHeight: `${lh}px`, color: "#fff" }}>
      <span style={{ ...text, transform: `translateY(${((1 - tw(t, start, start + 0.6, ease.out)) * 1.1 - q * 1.1) * lh}px)` }}>{fixed}</span>
      {words.map((x, i) => {
        // The word that leaves and the word that comes move as one strip, so they never touch.
        const p = i === 0 ? tw(t, x.at + 0.04, x.at + 0.58, ease.out) : tw(t, x.at, x.at + 0.42, ease.inOut);
        const next = words[i + 1];
        const gone = next ? tw(t, next.at, next.at + 0.42, ease.inOut) : q;
        if (p <= 0 || gone >= 1) return null;
        return (
          <span key={x.text} style={{ ...text, left: head + gap, transform: `translateY(${((1 - p) * 1.1 - gone * 1.1) * lh}px)` }}>
            {x.text}
            <span style={{ width: size * DOT, height: size * DOT, marginLeft: size * DOT_GAP, marginTop: lh / 2 + size * 0.355 - size * DOT, borderRadius: "50%", background: dot, transform: `scale(${spr(t - x.at - 0.24, 2.6, 0.62)})` }} />
          </span>
        );
      })}
    </div>
  );
};
