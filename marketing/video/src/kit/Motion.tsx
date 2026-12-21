import React from "react";
import { AbsoluteFill, useCurrentFrame } from "remotion";
import { BRAND, FONT } from "./brand";
import { ease, tween } from "./timing";

/** A 3D space: children positioned by <Plane>. */
export const Space: React.FC<{ perspective?: number; children: React.ReactNode; style?: React.CSSProperties }> = ({ perspective = 1600, children, style }) => (
  <AbsoluteFill style={{ perspective, perspectiveOrigin: "50% 45%", ...style }}>{children}</AbsoluteFill>
);

/** A plane centred at (x, y) in a <Space>, with rotation, depth and scale. Blur is motion blur from the caller. */
export const Plane: React.FC<{
  x: number;
  y: number;
  z?: number;
  rx?: number;
  ry?: number;
  rz?: number;
  scale?: number;
  opacity?: number;
  blur?: number;
  children: React.ReactNode;
}> = ({ x, y, z = 0, rx = 0, ry = 0, rz = 0, scale = 1, opacity = 1, blur = 0, children }) => (
  <div
    style={{
      position: "absolute",
      left: x,
      top: y,
      transform: `translate(-50%, -50%) translateZ(${z}px) rotateX(${rx}deg) rotateY(${ry}deg) rotateZ(${rz}deg) scale(${scale})`,
      transformStyle: "preserve-3d",
      opacity,
      filter: blur > 0.2 ? `blur(${blur}px)` : undefined,
      willChange: "transform",
    }}
  >
    {children}
  </div>
);

/** A soft light band that crosses its parent once between `start` and `start + duration` (parent needs overflow hidden). */
export const LightSweep: React.FC<{ start: number; duration?: number; angle?: number; strength?: number }> = ({ start, duration = 22, angle = 20, strength = 0.35 }) => {
  const frame = useCurrentFrame();
  const p = tween(frame, [start, start + duration], [0, 1], ease.inOut);
  if (p <= 0 || p >= 1) return null;
  return (
    <div
      style={{
        position: "absolute",
        inset: "-50%",
        transform: `rotate(${angle}deg) translateX(${-60 + p * 120}%)`,
        background: `linear-gradient(90deg, rgba(255,255,255,0) 40%, rgba(255,255,255,${strength}) 50%, rgba(255,255,255,0) 60%)`,
        mixBlendMode: "screen",
        pointerEvents: "none",
        zIndex: 40,
      }}
    />
  );
};

type HeadlineProps = {
  text: string;
  /** Words drawn in violet. */
  accent?: string[];
  enter: number;
  exit?: number;
  size: number;
  align?: "left" | "center";
  maxWidth?: number;
  weight?: number;
  color?: string;
  stagger?: number;
};

/**
 * Kinetic headline: each word rises out of a blur, staggered; on exit the
 * words lift away into a blur. Big, tight Geist, readable in a muted feed.
 */
export const Headline: React.FC<HeadlineProps> = ({ text, accent = [], enter, exit, size, align = "left", maxWidth, weight = 700, color = BRAND.text, stagger = 2 }) => {
  const frame = useCurrentFrame();
  const lines = text.split("\n").map((line) => line.split(" "));
  let index = 0;
  return (
    <div style={{ fontFamily: FONT.sans, fontWeight: weight, fontSize: size, lineHeight: 1.0, letterSpacing: "-0.045em", color, textAlign: align, maxWidth }}>
      {lines.map((words, li) => (
        <div
          key={li}
          style={{ display: "flex", flexWrap: "wrap", justifyContent: align === "center" ? "center" : "flex-start", columnGap: size * 0.24, rowGap: size * 0.06 }}
        >
          {words.map((w) => {
            const i = index++;
            const s = enter + i * stagger;
            const pIn = tween(frame, [s, s + 10], [0, 1], ease.out);
            const pOut = exit === undefined ? 0 : tween(frame, [exit + i * 0.6, exit + i * 0.6 + 7], [0, 1], ease.in);
            const isAccent = accent.includes(w.replace(/[.,]/g, "")) || accent.includes(w);
            return (
              <span
                key={i}
                style={{
                  display: "inline-block",
                  opacity: pIn * (1 - pOut),
                  transform: `translateY(${(1 - pIn) * size * 0.45 - pOut * size * 0.35}px) scale(${0.96 + 0.04 * pIn})`,
                  filter: `blur(${(1 - pIn) * 14 + pOut * 12}px)`,
                  background: isAccent ? `linear-gradient(180deg, ${BRAND.violetSoft}, ${BRAND.violet})` : undefined,
                  WebkitBackgroundClip: isAccent ? "text" : undefined,
                  WebkitTextFillColor: isAccent ? "transparent" : undefined,
                  // Accent words glow; the rest lift off the sky with a soft shadow.
                  textShadow: isAccent ? undefined : `0 ${size * 0.06}px ${size * 0.4}px rgba(5, 3, 20, 0.55)`,
                  ...(isAccent ? { filter: `blur(${(1 - pIn) * 14 + pOut * 12}px) drop-shadow(0 0 ${size * 0.22}px rgba(167, 139, 250, 0.55))` } : {}),
                  paddingBottom: size * 0.08,
                }}
              >
                {w}
              </span>
            );
          })}
        </div>
      ))}
    </div>
  );
};

/** A small mono label (Geist Mono, uppercase, wide tracking) typed on with a violet block caret. */
export const MonoLine: React.FC<{ text: string; enter: number; exit?: number; size?: number; cps?: number; align?: "left" | "center"; color?: string }> = ({
  text,
  enter,
  exit,
  size = 26,
  cps = 1.6,
  align = "left",
  color = BRAND.muted,
}) => {
  const frame = useCurrentFrame();
  const n = Math.max(0, Math.min(text.length, Math.floor((frame - enter) * cps)));
  const out = exit === undefined ? 0 : tween(frame, [exit, exit + 7], [0, 1], ease.in);
  if (frame < enter) return null;
  const caretOn = n < text.length || Math.floor(frame / 8) % 2 === 0;
  return (
    <div
      style={{
        fontFamily: FONT.mono,
        fontSize: size,
        letterSpacing: "0.08em",
        textTransform: "uppercase",
        color,
        textAlign: align,
        opacity: 1 - out,
        filter: `blur(${out * 8}px)`,
        whiteSpace: "pre",
      }}
    >
      {text.slice(0, n)}
      <span style={{ display: "inline-block", width: size * 0.6, height: size * 1.05, marginLeft: 4, verticalAlign: "-0.15em", background: BRAND.violet, opacity: caretOn ? 1 : 0 }} />
    </div>
  );
};
