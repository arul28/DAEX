import React from "react";
import { AbsoluteFill, useCurrentFrame, useVideoConfig } from "remotion";

/**
 * daex.dev's hero sky (apps/web/src/components/cloud/HeroSky.tsx), driven by
 * the frame instead of CSS animations: a dusk gradient, a violet and rose
 * horizon low in the frame, seeded stars that twinkle, a shooting star, slow
 * clouds drawn with the DAEX Cloud mark's outline, and a cloud bank along the
 * bottom. `horizon` moves the glow (0..1 of the height).
 */

/** The DAEX Cloud mark's outline (apps/web/src/components/cloud/CloudMark.tsx). */
const CLOUD_PATH = "M9 21H24A5.5 5.5 0 0 0 24.6 10.03A7.5 7.5 0 0 0 10.4 8.2A6.5 6.5 0 0 0 9 21Z";

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const STARS = (() => {
  const rand = seeded(3);
  return Array.from({ length: 90 }, () => ({ left: rand() * 100, top: rand() * 72, size: rand() < 0.18 ? 2.4 : 1.4, twinkle: rand() < 0.4, phase: rand() * Math.PI * 2 }));
})();

/** The hero's four drifting clouds: position and width as shares of the frame. */
const CLOUDS = [
  { left: -0.06, top: 0.05, width: 0.26, opacity: 0.55, speed: 0.9, flip: false },
  { left: 0.74, top: 0.12, width: 0.2, opacity: 0.45, speed: -0.7, flip: true },
  { left: 0.06, top: 0.46, width: 0.34, opacity: 0.38, speed: 0.6, flip: true },
  { left: 0.62, top: 0.52, width: 0.36, opacity: 0.46, speed: -0.8, flip: false },
];

const BANK_BACK = [16, 22, 18, 26, 20, 24, 17];
const BANK_FRONT = [20, 15, 24, 19, 27, 16, 22];

const Bank: React.FC<{ widths: number[]; fill: string; rim: number; bottom: number; shift: number; flipOdd?: boolean }> = ({ widths, fill, rim, bottom, shift, flipOdd }) => (
  <div style={{ position: "absolute", left: "-8%", right: "-8%", bottom, display: "flex", alignItems: "flex-end", justifyContent: "center", transform: `translateX(${shift}px)` }}>
    {widths.map((w, i) => (
      <svg key={i} viewBox="1 3 30 20" overflow="visible" preserveAspectRatio="none" style={{ width: `${w}%`, aspectRatio: "30 / 13", margin: "0 -2.5%", flexShrink: 0, transform: flipOdd && i % 2 ? "scaleX(-1)" : undefined }}>
        <path d={CLOUD_PATH} fill={fill} />
        <path d={CLOUD_PATH} fill="none" stroke="#efe7ff" strokeOpacity={rim} strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
      </svg>
    ))}
  </div>
);

export const SkyStage: React.FC<{ horizon?: number; children?: React.ReactNode }> = ({ horizon = 0.64, children }) => {
  const frame = useCurrentFrame();
  const { width: W, height: H, fps } = useVideoConfig();
  const t = frame / fps;
  const h = `${Math.round(horizon * 100)}%`;
  // A shooting star every 9 s, starting at 1.2 s.
  const shoot = ((t - 1.2) % 9) / 0.7;
  return (
    <AbsoluteFill style={{ backgroundColor: "#0a0a0f", overflow: "hidden" }}>
      <AbsoluteFill
        style={{
          background: [
            `radial-gradient(ellipse 70% 38% at 50% ${h}, rgba(139,92,246,0.42) 0%, rgba(139,92,246,0.12) 45%, transparent 75%)`,
            `radial-gradient(ellipse 30% 22% at 28% ${h}, rgba(219,39,119,0.20) 0%, transparent 70%)`,
            `radial-gradient(ellipse 28% 20% at 74% ${h}, rgba(255,210,122,0.12) 0%, transparent 70%)`,
            "linear-gradient(180deg, #07061a 0%, #0f0c2a 34%, #1a1240 62%, #0a0a0f 100%)",
          ].join(", "),
        }}
      />
      <AbsoluteFill style={{ height: "72%", maskImage: "linear-gradient(to bottom, black 40%, transparent)" }}>
        {STARS.map((s, i) => (
          <div
            key={i}
            style={{
              position: "absolute",
              left: `${s.left}%`,
              top: `${s.top}%`,
              width: s.size,
              height: s.size,
              borderRadius: "50%",
              background: "#fff",
              opacity: s.twinkle ? 0.25 + 0.65 * (0.5 + 0.5 * Math.sin(t * 1.4 + s.phase)) : 0.4,
            }}
          />
        ))}
      </AbsoluteFill>
      {shoot >= 0 && shoot <= 1 ? (
        <div
          style={{
            position: "absolute",
            left: W * 0.16 + shoot * 340,
            top: H * 0.09 + shoot * 150,
            width: 140,
            height: 1.5,
            borderRadius: 999,
            background: "linear-gradient(90deg, transparent, rgba(255,241,207,0.9))",
            transform: "rotate(24deg)",
            transformOrigin: "right center",
            opacity: Math.sin(shoot * Math.PI),
          }}
        />
      ) : null}
      <svg width="0" height="0" style={{ position: "absolute" }}>
        <defs>
          <linearGradient id="sky-cloud" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#d8ccff" stopOpacity="0.32" />
            <stop offset="45%" stopColor="#a78bfa" stopOpacity="0.14" />
            <stop offset="100%" stopColor="#a78bfa" stopOpacity="0" />
          </linearGradient>
          <linearGradient id="sky-bank-back" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#6b2f7d" />
            <stop offset="45%" stopColor="#2c1650" />
            <stop offset="100%" stopColor="#1a1138" />
          </linearGradient>
          <linearGradient id="sky-bank-front" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#4a3392" />
            <stop offset="40%" stopColor="#24184f" />
            <stop offset="100%" stopColor="#120e2a" />
          </linearGradient>
        </defs>
      </svg>
      {CLOUDS.map((c, i) => (
        <div key={i} style={{ position: "absolute", left: W * c.left + t * 14 * c.speed, top: H * c.top + Math.sin(t / 3 + i) * 4, width: W * c.width, opacity: c.opacity }}>
          <svg viewBox="1 3 30 20" overflow="visible" style={{ display: "block", width: "100%", transform: c.flip ? "scaleX(-1)" : undefined }}>
            <path d={CLOUD_PATH} fill="url(#sky-cloud)" />
          </svg>
        </div>
      ))}
      <div style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: H * 0.24, maskImage: "linear-gradient(to top, black 30%, transparent)", opacity: 0.9 }}>
        <div style={{ position: "absolute", left: "10%", right: "10%", bottom: "20%", height: "60%", borderRadius: "50%", background: "radial-gradient(ellipse at center, rgba(244,114,182,0.28), transparent 70%)" }} />
        <Bank widths={BANK_BACK} fill="url(#sky-bank-back)" rim={0.22} bottom={-H * 0.06} shift={Math.sin(t / 6) * 30} flipOdd />
        <Bank widths={BANK_FRONT} fill="url(#sky-bank-front)" rim={0.3} bottom={-H * 0.12} shift={0} />
      </div>
      {children}
    </AbsoluteFill>
  );
};
