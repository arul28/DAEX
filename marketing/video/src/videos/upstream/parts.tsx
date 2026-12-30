import React, { useContext } from "react";
import { Img, staticFile } from "remotion";
import { ease } from "../../kit/timing";
import { tw } from "../ios/base";
import { Density, useSnap } from "../sync/parts";
import P from "./parts.json";

/** The parts of the real pictures, at the app's own size in points (README, "The Upstream ad"). */
const { geo, ...cuts } = P;
export const GEO = geo;
export type Cut = keyof typeof cuts;
export const cut = (n: Cut) => cuts[n];

/** One part. It takes the picture that was made for this size, so the browser does not scale it at rest. */
export const Shot: React.FC<{ n: Cut; x?: number; y?: number; o?: number; style?: React.CSSProperties }> = ({ n, x = 0, y = 0, o = 1, style }) => {
  const s = useContext(Density);
  const snap = useSnap();
  if (o <= 0) return null;
  const d = cuts[n].d as Array<[number, string]>;
  const [size, file] = d.find((v) => v[0] >= s - 0.002) ?? d[d.length - 1];
  return <Img decoding="sync" src={staticFile(`upstream/${file}`)} style={{ position: "absolute", left: snap(x), top: snap(y), width: Math.round(cuts[n].w * size) / size, height: Math.round(cuts[n].h * size) / size, display: "block", opacity: o, ...style }} />;
};

/** A line of the chat that arrives from left to right. */
export const Line: React.FC<{ t: number; n: Cut; x: number; y: number; at: number }> = ({ t, n, x, y, at }) => {
  const w = tw(t, at, at + 0.5, ease.soft);
  if (w <= 0) return null;
  const mask = w < 1 ? `linear-gradient(90deg,#000 ${w * 116 - 16}%,transparent ${w * 116}%)` : undefined;
  return <Shot n={n} x={x} y={y} style={{ maskImage: mask, WebkitMaskImage: mask }} />;
};

export type Mood = "idle" | "thinking" | "done";
/** Upstream's otter, from the app's own 2 s loops, at 60 frames per second. `x, y` is the centre of its picture and `size` the side. */
export const Otter: React.FC<{ mood: Mood; age: number; x: number; y: number; size: number; r?: number; sx?: number; sy?: number; o?: number }> = ({ mood, age, x, y, size, r = 0, sx = 1, sy = 1, o = 1 }) => {
  const small = size * useContext(Density) < 252 ? "-s" : "";
  if (o <= 0) return null;
  const f = Math.floor(Math.max(0, age) * 60 + 0.001) % 120;
  return <Img decoding="sync" src={staticFile(`upstream/otter/${mood}${small}-${String(f).padStart(3, "0")}.webp`)} style={{ position: "absolute", left: 0, top: 0, width: size, height: size, opacity: o, transform: `translate(${x - size / 2}px,${y - size / 2}px) rotate(${r}deg) scale(${sx},${sy})`, transformOrigin: "50% 77%" }} />;
};
/** How far the otter's head goes up in the "done" loop, as a part of the side of its picture. */
export const hop = (age: number) => geo.tops[0] - geo.tops[Math.floor(Math.max(0, age) * 60 + 0.001) % 120];
