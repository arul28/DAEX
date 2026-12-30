import React, { useContext } from "react";
import { Img, staticFile } from "remotion";
import { ease } from "../../kit/timing";
import { mix, tw, type Pt } from "../ios/base";
import { Density, useSnap } from "../sync/parts";
import P from "./parts.json";

/** The parts of the real pictures, at the app's own size in points (README, "The Scouts ad"). `l-` is Pip's live screen, in its own pixels. */
const { type, hero, ...cuts } = P;
export const TYPE = type;
export const HERO = hero;
export type Cut = keyof typeof cuts;
export const cut = (n: Cut) => cuts[n];

/** One part. It takes the picture that was made for this size, so the browser does not scale it at rest. */
export const Shot: React.FC<{ n: Cut; x?: number; y?: number; o?: number; style?: React.CSSProperties }> = ({ n, x = 0, y = 0, o = 1, style }) => {
  const s = useContext(Density);
  const snap = useSnap();
  if (o <= 0) return null;
  const d = cuts[n].d as Array<[number, string]>;
  const [size, file] = d.find((v) => v[0] >= s - 0.002) ?? d[d.length - 1];
  return <Img decoding="sync" src={staticFile(`pip/${file}`)} style={{ position: "absolute", left: snap(x), top: snap(y), width: Math.round(cuts[n].w * size) / size, height: Math.round(cuts[n].h * size) / size, display: "block", opacity: o, ...style }} />;
};

/** A line of the chat that arrives from left to right. */
export const Line: React.FC<{ t: number; n: Cut; x: number; y: number; at: number }> = ({ t, n, x, y, at }) => {
  const w = tw(t, at, at + 0.5, ease.soft);
  if (w <= 0) return null;
  const mask = w < 1 ? `linear-gradient(90deg,#000 ${w * 116 - 16}%,transparent ${w * 116}%)` : undefined;
  return <Shot n={n} x={x} y={y} style={{ maskImage: mask, WebkitMaskImage: mask }} />;
};

/** DAEX draws the pointer of an agent as a violet arrow (MacDesktopAgentCursor.tsx). `press` is its last click: the age in seconds, and the place. */
export const AgentPointer: React.FC<{ x: number; y: number; size: number; o: number; press: { age: number; at: Pt } | null }> = ({ x, y, size, o, press }) => {
  if (o <= 0) return null;
  const down = press && press.age < 0.2 ? 1 - 0.16 * Math.sin((press.age / 0.2) * Math.PI) : 1;
  const ring = press && press.age < 0.36 ? press.age / 0.36 : null;
  return (
    <div style={{ position: "absolute", left: 0, top: 0, width: 0, height: 0, opacity: o, transform: `translate(${x}px,${y}px)` }}>
      {ring !== null && press ? <div style={{ position: "absolute", left: press.at.x - x - size, top: press.at.y - y - size, width: size * 2, height: size * 2, borderRadius: "50%", border: `${size * 0.09}px solid #7c4dff`, opacity: 1 - ring, transform: `scale(${mix(0.3, 1, ease.out(ring))})` }} /> : null}
      <svg width={size} height={size} viewBox="0 0 256 256" style={{ position: "absolute", left: -size * 0.13, top: -size * 0.13, transform: `scale(${down})`, transformOrigin: "13% 13%", overflow: "visible", filter: `drop-shadow(0 ${size * 0.08}px ${size * 0.12}px rgba(20,0,80,0.45))` }}>
        <path d="M220.49,207.8,207.8,220.49a12,12,0,0,1-17,0l-56.57-56.57L115,214.08l-.13.33A15.84,15.84,0,0,1,100.26,224l-.78,0a15.82,15.82,0,0,1-14.41-11L32.8,52.92A15.95,15.95,0,0,1,52.92,32.8L213,85.07a16,16,0,0,1,1.41,29.8l-.33.13-50.16,19.27,56.57,56.56A12,12,0,0,1,220.49,207.8Z" fill="#7c4dff" stroke="#fff" strokeWidth={17} strokeLinejoin="round" paintOrder="stroke" />
      </svg>
    </div>
  );
};
