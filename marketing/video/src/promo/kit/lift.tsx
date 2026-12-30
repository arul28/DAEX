import React from "react";
import { ease } from "../../kit/timing";
import { mix, tw } from "./motion";

export type LiftRect = { x: number; y: number; w: number; h: number; r: number };

/**
 * Where a lifted card is. `from` is when it comes forward, `back` when it returns.
 * Scale at rest is 1.86 on 16:9 and 2.42 on 1:1, matching the iOS sync ad.
 */
export const liftAt = (
  t: number,
  from: number,
  back: number,
  origin: { x: number; y: number; s: number },
  card: LiftRect,
  dest: { x: number; y: number; s: number },
) => {
  const p = tw(t, from, from + 0.5, ease.inOut);
  const q = tw(t, back, back + 0.36, ease.inOut);
  const k = p * (1 - q);
  const s = mix(origin.s, dest.s, k);
  const a = { x: origin.x + (card.x + card.w / 2) * origin.s, y: origin.y + (card.y + card.h / 2) * origin.s };
  return {
    x: mix(a.x, dest.x, k) - (card.w * s) / 2,
    y: mix(a.y, dest.y, k) - (card.h * s) / 2,
    s,
    k,
    o: 1 - tw(t, back + 0.16, back + 0.36, ease.soft),
    r: card.r,
  };
};

/** A card that comes forward out of a window or a phone. */
export const LiftCard: React.FC<{
  t: number;
  from: number;
  back: number;
  origin: { x: number; y: number; s: number };
  card: LiftRect;
  dest: { x: number; y: number; s: number };
  children: React.ReactNode;
}> = ({ t, from, back, origin, card, dest, children }) => {
  if (t < from || t > back + 0.36) return null;
  const v = liftAt(t, from, back, origin, card, dest);
  return (
    <div
      style={{
        position: "absolute",
        left: 0,
        top: 0,
        width: card.w,
        height: card.h,
        transformOrigin: "0 0",
        transform: v.k >= 1 ? `translate(${Math.round(v.x)}px,${Math.round(v.y)}px) scale(${v.s})` : `translate(${v.x}px,${v.y}px) scale(${v.s})`,
        opacity: v.o,
        borderRadius: v.r,
        overflow: "hidden",
        background: "#1b1830",
        boxShadow: `0 ${30 * v.k}px ${60 * v.k}px -${12 * v.k}px rgba(6,1,30,${0.85 * v.k}), 0 0 0 ${0.8 * v.k}px rgba(255,255,255,0.28)`,
      }}
    >
      {children}
    </div>
  );
};

/** Dim a phone or window behind a lifted card. 0.42 matches the reference. */
export const dimBehind = (t: number, from: number, back: number) =>
  tw(t, from, from + 0.3, ease.soft) * (1 - tw(t, back, back + 0.3, ease.soft)) * 0.42;
