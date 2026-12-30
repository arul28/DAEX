import React from "react";
import { FONT } from "../../kit/brand";
import { ease } from "../../kit/timing";
import { DOT, DOT_GAP, HEAD_TRACK, HEAD_WEIGHT, mix, spr, textW, tw } from "./motion";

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
