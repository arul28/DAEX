import React, { useContext } from "react";
import { Img, staticFile } from "remotion";
import { ease } from "../../kit/timing";
import { DOT, DOT_GAP, HEAD_TRACK, HEAD_WEIGHT, mix, spr, textW, tw } from "../ios/base";
import { FONT } from "../../kit/brand";
import P from "./parts.json";

/** The parts of the real pictures, at the app's own size in points (README, "iPhone sync ad"). */
const { type, ...cuts } = P;
export const TYPE = type;
export type Cut = keyof typeof cuts;
export const cut = (n: Cut) => cuts[n];

/**
 * How much larger than the app's own size the parts around this are drawn. Each part
 * has a picture for each size at which it rests, so the browser does not have to scale
 * it: Chrome scales a large picture in two ways, and the text would flicker.
 */
export const Density = React.createContext(1);
/** A length in points that is on a whole pixel of the video. */
export const useSnap = () => {
  const s = useContext(Density);
  return (v: number) => Math.round(v * s) / s;
};
export const Shot: React.FC<{ n: Cut; x?: number; y?: number; o?: number; style?: React.CSSProperties }> = ({ n, x = 0, y = 0, o = 1, style }) => {
  const s = useContext(Density);
  const snap = useSnap();
  if (o <= 0) return null;
  const d = cuts[n].d as Array<[number, string]>;
  const [size, file] = d.find((v) => v[0] >= s - 0.002) ?? d[d.length - 1];
  return <Img decoding="sync" src={staticFile(`sync/${file}`)} style={{ position: "absolute", left: snap(x), top: snap(y), width: Math.round(cuts[n].w * size) / size, height: Math.round(cuts[n].h * size) / size, display: "block", opacity: o, ...style }} />;
};

/** One row of a chat. `swap`: the picture that takes its place later. `wipe`: the text arrives from left to right. */
export type Row = { n: Cut; x: number; y: number; at: number; swap?: { n: Cut; at: number }; wipe?: boolean };
export const Rows: React.FC<{ t: number; rows: Row[] }> = ({ t, rows }) => {
  const snap = useSnap();
  return <>
    {rows.map((r) => {
      const p = tw(t, r.at, r.at + 0.34, ease.out);
      if (p <= 0) return null;
      const q = r.swap ? tw(t, r.swap.at, r.swap.at + 0.18, ease.soft) : 0;
      const w = r.wipe ? tw(t, r.at, r.at + 0.42, ease.soft) : 1;
      const mask = w < 1 ? `linear-gradient(90deg,#000 ${w * 116 - 16}%,transparent ${w * 116}%)` : undefined;
      return (
        <div key={r.n} style={{ position: "absolute", left: snap(r.x), top: snap(r.y), opacity: r.wipe ? 1 : p, transform: p < 1 && !r.wipe ? `translateY(${(1 - p) * 14}px)` : undefined, width: cuts[r.n].w, height: cuts[r.n].h, maskImage: mask, WebkitMaskImage: mask }}>
          <Shot n={r.n} o={1 - q} />
          {r.swap ? <Shot n={r.swap.n} o={q} /> : null}
        </div>
      );
    })}
  </>;
};

/** A finger on glass: it comes down at `at`, then a ring opens. */
export const Touch: React.FC<{ t: number; at: number; x: number; y: number; size?: number; hold?: number }> = ({ t, at, x, y, size = 78, hold = 0.14 }) => {
  const p = tw(t, at - 0.34, at, ease.out);
  const q = tw(t, at + hold, at + hold + 0.26, ease.soft);
  const ring = tw(t, at, at + 0.6, ease.out);
  if (p <= 0 || (q >= 1 && ring >= 1)) return null;
  return (
    <div style={{ position: "absolute", left: 0, top: 0, width: 0, height: 0, transform: `translate(${x}px,${y}px)` }}>
      {ring > 0 && ring < 1 ? <div style={{ position: "absolute", left: -size, top: -size, width: size * 2, height: size * 2, borderRadius: "50%", border: "5px solid #fff", boxShadow: "0 0 0 2px rgba(40,18,120,0.35), inset 0 0 0 2px rgba(40,18,120,0.35)", opacity: 1 - ring, transform: `scale(${mix(0.4, 1.12, ring)})` }} /> : null}
      <div style={{ position: "absolute", left: -size / 2, top: -size / 2, width: size, height: size, borderRadius: "50%", background: "rgba(52,28,140,0.42)", boxShadow: "inset 0 0 0 5px #fff, 0 10px 26px rgba(10,2,48,0.55)", opacity: p * (1 - q), transform: `scale(${mix(1.7, t >= at ? 0.88 : 1, p) + q * 0.2})` }} />
    </div>
  );
};

/** A headline whose first word rolls, before a phrase that stays. */
export const RollFirst: React.FC<{ t: number; words: Array<{ at: number; text: string }>; fixed: string; outAt: number; W: number; cy: number; size: number }> = ({ t, words, fixed, outAt, W, cy, size }) => {
  const start = words[0].at;
  if (t < start || t > outAt + 0.45) return null;
  const lh = size * 1.3;
  const gap = size * 0.235;
  const width = (s: string) => textW(s, size, HEAD_WEIGHT, HEAD_TRACK);
  let w = width(words[0].text);
  words.slice(1).forEach((x) => (w = mix(w, width(x.text), tw(t, x.at, x.at + 0.42, ease.inOut))));
  const total = w + gap + width(fixed) + (DOT + DOT_GAP) * size;
  const q = tw(t, outAt, outAt + 0.26, ease.in);
  const text: React.CSSProperties = { position: "absolute", left: 0, top: 0, whiteSpace: "nowrap", display: "inline-flex" };
  return (
    <div style={{ position: "absolute", left: 0, top: 0, transform: `translate(${(W - total) / 2}px,${Math.round(cy - lh / 2)}px)`, height: lh, width: total + size, overflow: "hidden", fontFamily: FONT.sans, fontWeight: HEAD_WEIGHT, fontSize: size, letterSpacing: `${HEAD_TRACK}em`, lineHeight: `${lh}px`, color: "#fff" }}>
      {words.map((x, i) => {
        const p = i === 0 ? tw(t, x.at, x.at + 0.6, ease.out) : tw(t, x.at, x.at + 0.42, ease.inOut);
        const next = words[i + 1];
        const gone = next ? tw(t, next.at, next.at + 0.42, ease.inOut) : q;
        return p <= 0 || gone >= 1 ? null : <span key={x.text} style={{ ...text, transform: `translateY(${((1 - p) * 1.1 - gone * 1.1) * lh}px)` }}>{x.text}</span>;
      })}
      <span style={{ ...text, transform: `translate(${w + gap}px,${((1 - tw(t, start + 0.05, start + 0.65, ease.out)) * 1.1 - q * 1.1) * lh}px)` }}>
        {fixed}
        <span style={{ width: size * DOT, height: size * DOT, marginLeft: size * DOT_GAP, marginTop: lh / 2 + size * 0.355 - size * DOT, borderRadius: "50%", background: "#fff", transform: `scale(${spr(t - start - 0.3, 2.6, 0.62)})` }} />
      </span>
    </div>
  );
};
