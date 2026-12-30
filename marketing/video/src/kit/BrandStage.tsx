import React from "react";
import { AbsoluteFill, useCurrentFrame } from "remotion";
import { BRAND } from "./brand";

/**
 * daex.dev's own look: near-black #0a0a0f lit by one deep violet glow from
 * above, a faint violet floor, and a vignette. The UI is the picture; the
 * stage only carries the brand colour.
 */
export const BrandStage: React.FC<{ children?: React.ReactNode }> = ({ children }) => {
  const frame = useCurrentFrame();
  const drift = Math.sin(frame / 80) * 5;
  const breathe = 0.9 + Math.sin(frame / 55) * 0.06;
  return (
    <AbsoluteFill style={{ backgroundColor: BRAND.bg, overflow: "hidden" }}>
      <AbsoluteFill style={{ opacity: breathe, background: `radial-gradient(62% 58% at ${50 + drift}% -10%, ${BRAND.glow} 0%, ${BRAND.glowDeep} 48%, rgba(10,10,15,0) 78%)` }} />
      <AbsoluteFill style={{ background: `radial-gradient(55% 34% at ${50 - drift}% 112%, ${BRAND.glowDeep} 0%, rgba(10,10,15,0) 72%)` }} />
      <AbsoluteFill style={{ background: "radial-gradient(130% 95% at 50% 45%, rgba(0,0,0,0) 58%, rgba(0,0,0,0.55) 100%)" }} />
      {children}
    </AbsoluteFill>
  );
};
