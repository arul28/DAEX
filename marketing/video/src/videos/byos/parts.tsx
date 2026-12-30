import React, { useContext } from "react";
import { Img, staticFile } from "remotion";
import { ease } from "../../kit/timing";
import { tw } from "../ios/base";
import { Density, useSnap } from "../sync/parts";
import P from "./parts.json";

/** The parts of the real pictures, at the app's own size in points (README, "The bring-your-own-plan ad"). */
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
  return <Img decoding="sync" src={staticFile(`byos/${file}`)} style={{ position: "absolute", left: snap(x), top: snap(y), width: Math.round(cuts[n].w * size) / size, height: Math.round(cuts[n].h * size) / size, display: "block", opacity: o, ...style }} />;
};

/** A line of the chat that arrives from left to right. */
export const Line: React.FC<{ t: number; n: Cut; x: number; y: number; at: number }> = ({ t, n, x, y, at }) => {
  const w = tw(t, at, at + 0.5, ease.soft);
  if (w <= 0) return null;
  const mask = w < 1 ? `linear-gradient(90deg,#000 ${w * 116 - 16}%,transparent ${w * 116}%)` : undefined;
  return <Shot n={n} x={x} y={y} style={{ maskImage: mask, WebkitMaskImage: mask }} />;
};

/** A box of the app at `s` times its own size. At rest its corner is on a whole pixel. */
export const Scaled: React.FC<{ x: number; y: number; s: number; children: React.ReactNode }> = ({ x, y, s, children }) => (
  <div style={{ position: "absolute", left: 0, top: 0, width: 0, height: 0, transformOrigin: "0 0", transform: `translate(${x}px,${y}px) scale(${s})` }}>
    <Density.Provider value={s}>{children}</Density.Provider>
  </div>
);
