import React from "react";
import { AbsoluteFill, useCurrentFrame, useVideoConfig } from "remotion";
import { BRAND } from "./brand";

/**
 * The dark DAEX stage: #0a0a0f with two slow violet glows, a faint
 * perspective floor grid for depth, film grain and a vignette.
 * `intensity` scales the glows (0..1.5); `grid` fades the floor in or out.
 */
export const Stage: React.FC<{ intensity?: number; grid?: number; children?: React.ReactNode }> = ({ intensity = 1, grid = 1, children }) => {
  const frame = useCurrentFrame();
  const { width, height } = useVideoConfig();
  const t = frame / 30;
  const g1x = 30 + Math.sin(t * 0.35) * 8;
  const g1y = 28 + Math.cos(t * 0.27) * 6;
  const g2x = 72 + Math.cos(t * 0.31) * 8;
  const g2y = 74 + Math.sin(t * 0.22) * 6;
  return (
    <AbsoluteFill style={{ backgroundColor: BRAND.bg, overflow: "hidden" }}>
      <AbsoluteFill
        style={{
          opacity: Math.min(1, intensity),
          background: `radial-gradient(55% 55% at ${g1x}% ${g1y}%, ${BRAND.glow}cc 0%, ${BRAND.glow}00 70%),
            radial-gradient(60% 60% at ${g2x}% ${g2y}%, ${BRAND.glowDeep} 0%, ${BRAND.glowDeep}00 70%),
            radial-gradient(40% 35% at 50% 108%, ${BRAND.accent}55 0%, ${BRAND.accent}00 70%)`,
        }}
      />
      {intensity > 1 ? (
        <AbsoluteFill style={{ opacity: intensity - 1, background: `radial-gradient(45% 45% at 50% 50%, ${BRAND.accent}55, ${BRAND.accent}00 70%)` }} />
      ) : null}
      {grid > 0 ? (
        <AbsoluteFill style={{ perspective: 900, opacity: 0.55 * grid }}>
          <div
            style={{
              position: "absolute",
              left: -width * 0.5,
              width: width * 2,
              top: height * 0.62,
              height: height * 1.2,
              transform: "rotateX(76deg)",
              transformOrigin: "50% 0%",
              backgroundImage: `linear-gradient(${BRAND.violet}22 1px, transparent 1px), linear-gradient(90deg, ${BRAND.violet}22 1px, transparent 1px)`,
              backgroundSize: "80px 80px",
              backgroundPosition: `0px ${(frame * 1.2) % 80}px`,
              maskImage: "linear-gradient(to bottom, rgba(0,0,0,0.9), rgba(0,0,0,0) 70%)",
              WebkitMaskImage: "linear-gradient(to bottom, rgba(0,0,0,0.9), rgba(0,0,0,0) 70%)",
            }}
          />
        </AbsoluteFill>
      ) : null}
      {children}
      <AbsoluteFill style={{ pointerEvents: "none", background: "radial-gradient(120% 90% at 50% 45%, rgba(0,0,0,0) 55%, rgba(0,0,0,0.55) 100%)" }} />
      <Grain />
    </AbsoluteFill>
  );
};

/** SVG film grain, re-seeded every other frame so it shimmers like real grain. */
const Grain: React.FC = () => {
  const frame = useCurrentFrame();
  const seed = Math.floor(frame / 2) % 50;
  return (
    <AbsoluteFill style={{ pointerEvents: "none", opacity: 0.07, mixBlendMode: "overlay" }}>
      <svg width="100%" height="100%">
        <filter id={`grain-${seed}`}>
          <feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" seed={seed} stitchTiles="stitch" />
          <feColorMatrix type="saturate" values="0" />
        </filter>
        <rect width="100%" height="100%" filter={`url(#grain-${seed})`} />
      </svg>
    </AbsoluteFill>
  );
};
