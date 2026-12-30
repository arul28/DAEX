import React from "react";
import { ease } from "../../kit/timing";
import { mix, tw } from "./motion";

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
