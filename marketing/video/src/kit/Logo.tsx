import React from "react";
import { AbsoluteFill, Img, spring, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import { BRAND, FONT } from "./brand";
import { Cursor } from "./Cursor";
import { LightSweep } from "./Motion";
import { ease, tween } from "./timing";

/** Wordmark letters cut from the real logo (apps/web/public/logo.png): pixel widths at 165 px tall. */
const LETTERS = [120, 135, 117, 132];
const LETTER_GAP = [0, 9, 20, 13];

/** The real DAEX icon built from its two layers (violet glass tile + white æ glyph), the same pair the macOS icon uses. */
export const Icon: React.FC<{ size: number; glyphReveal?: number; glow?: number; sweepAt?: number; shadow?: string }> = ({ size, glyphReveal = 1, glow = 0, sweepAt, shadow }) => (
  <div
    style={{
      position: "relative",
      width: size,
      height: size,
      borderRadius: size * 0.225,
      overflow: "hidden",
      boxShadow: shadow ?? `0 ${size * 0.12}px ${size * 0.4}px rgba(0,0,0,0.6), 0 0 ${size * 0.6 * glow}px ${BRAND.accent}aa, inset 0 0 0 1px rgba(255,255,255,0.12)`,
    }}
  >
    <Img src={staticFile("brand/icon-background.png")} style={{ position: "absolute", inset: 0, width: "100%", height: "100%" }} />
    <Img
      src={staticFile("brand/icon-glyph.png")}
      style={{
        position: "absolute",
        inset: 0,
        width: "100%",
        height: "100%",
        clipPath: `inset(0 ${(1 - glyphReveal) * 100}% 0 0)`,
        filter: glow > 0 ? `drop-shadow(0 0 ${size * 0.06 * glow}px rgba(255,255,255,0.9))` : undefined,
      }}
    />
    <div style={{ position: "absolute", inset: 0, borderRadius: size * 0.225, background: "linear-gradient(160deg, rgba(255,255,255,0.18), rgba(255,255,255,0) 40%)" }} />
    {sweepAt !== undefined ? <LightSweep start={sweepAt} duration={20} angle={25} strength={0.55} /> : null}
  </div>
);

/** The wordmark from the real logo, letter by letter. `reveal(i)` gives each letter's 0..1 entrance. */
export const Wordmark: React.FC<{ height: number; reveal?: (i: number) => number; filter?: string; blur?: boolean }> = ({ height, reveal = () => 1, filter, blur = true }) => {
  const k = height / 165;
  return (
    <div style={{ display: "flex", alignItems: "flex-end", height }}>
      {LETTERS.map((w, i) => {
        const p = reveal(i);
        return (
          <Img
            key={i}
            src={staticFile(`brand/letter-${i}.png`)}
            style={{
              width: w * k,
              height,
              marginLeft: LETTER_GAP[i] * k,
              opacity: p,
              transform: `translateY(${(1 - p) * height * 0.5}px)`,
              filter: [filter && filter !== "none" ? filter : null, blur ? `blur(${(1 - p) * 10}px)` : null].filter(Boolean).join(" ") || undefined,
            }}
          />
        );
      })}
    </div>
  );
};

export const wordmarkWidth = (height: number) => (LETTERS.reduce((a, b) => a + b, 0) + LETTER_GAP.reduce((a, b) => a + b, 0)) * (height / 165);

/** The small persistent mark in a corner (X asks for branding throughout), with the URL in the other top corner. */
export const CornerMark: React.FC<{ opacity: number; scale?: number; url?: string }> = ({ opacity, scale = 1, url = BRAND.url }) => (
  <>
    <div style={{ position: "absolute", left: 48 * scale, top: 44 * scale, display: "flex", alignItems: "center", gap: 14 * scale, opacity }}>
      <Icon size={46 * scale} />
      <Wordmark height={24 * scale} />
    </div>
    {url ? (
      <div
        style={{
          position: "absolute",
          right: 52 * scale,
          top: 50 * scale,
          fontFamily: FONT.mono,
          fontSize: 24 * scale,
          letterSpacing: "0.04em",
          color: BRAND.violetSoft,
          opacity: opacity * 0.9,
          padding: `${8 * scale}px ${16 * scale}px`,
          borderRadius: 999,
          border: `1px solid ${BRAND.violet}55`,
          background: "rgba(124,58,237,0.12)",
        }}
      >
        {url}
      </div>
    ) : null}
  </>
);

/**
 * The end card: the glass tile springs in, the æ draws on with a glow and a
 * light sweep, the wordmark rises letter by letter, then the CTA pill and a
 * pointer that clicks it. Held long enough to read the URL.
 * `t` is the local frame (0 = start of the outro).
 */
export const LogoOutro: React.FC<{ t: number; cta?: string }> = ({ t, cta = "Try it free at daex.dev" }) => {
  const { width, height, fps } = useVideoConfig();
  const wide = width / height > 1.3;
  const tile = wide ? 230 : 210;
  const wmH = tile * 0.5;
  const wmW = wordmarkWidth(wmH);
  const gap = tile * 0.24;
  const lockW = tile + gap + wmW;
  const cy = height * (wide ? 0.4 : 0.42);

  const pop = spring({ frame: t - 2, fps, config: { damping: 13, stiffness: 120, mass: 0.9 } });
  const slide = tween(t, [16, 34], [0, 1], ease.inOut);
  const tileX = width / 2 - (lockW / 2 - tile / 2) * slide;
  const glyph = tween(t, [9, 27], [0, 1], ease.inOut);
  const glow = tween(t, [10, 24], [0, 1.4], ease.out) - tween(t, [26, 50], [0, 1.0], ease.inOut);
  const wmLeft = width / 2 - lockW / 2 + tile + gap;

  const ctaIn = tween(t, [40, 56], [0, 1], ease.out);
  const ctaY = height * (wide ? 0.68 : 0.67);
  const ctaSize = wide ? 60 : 54;
  const press = t >= 82 && t < 88 ? 0.965 : 1;
  const cursorIn = tween(t, [58, 80], [0, 1], ease.inOut);
  const cursorX = width * 0.86 + (width / 2 + ctaSize * 5.5 - width * 0.86) * cursorIn;
  const cursorY = height * 0.95 + (ctaY + ctaSize * 0.25 - height * 0.95) * cursorIn;
  const clickAge = t >= 80 ? t - 80 : null;
  const cursorOut = tween(t, [96, 106], [1, 0], ease.in);

  return (
    <AbsoluteFill>
      <AbsoluteFill style={{ perspective: 1200 }}>
        <div
          style={{
            position: "absolute",
            left: tileX,
            top: cy,
            transform: `translate(-50%, -50%) rotateY(${(1 - pop) * 38}deg) rotateX(${(1 - pop) * 16}deg) scale(${0.55 + 0.45 * pop})`,
            opacity: Math.min(1, pop * 1.6),
            filter: `blur(${Math.max(0, (1 - pop) * 10)}px)`,
          }}
        >
          <Icon size={tile} glyphReveal={glyph} glow={Math.max(0, glow)} sweepAt={30} />
        </div>
      </AbsoluteFill>
      <div style={{ position: "absolute", left: wmLeft, top: cy - wmH / 2 }}>
        <Wordmark height={wmH} reveal={(i) => tween(t, [24 + i * 3, 36 + i * 3], [0, 1], ease.out)} />
      </div>
      <div
        style={{
          position: "absolute",
          left: width / 2,
          top: ctaY,
          transform: `translate(-50%, -50%) translateY(${(1 - ctaIn) * 40}px) scale(${press})`,
          opacity: ctaIn,
          filter: `blur(${(1 - ctaIn) * 10}px)`,
        }}
      >
        <div
          style={{
            position: "relative",
            overflow: "hidden",
            padding: `${ctaSize * 0.5}px ${ctaSize * 1.05}px`,
            borderRadius: 999,
            background: `linear-gradient(135deg, ${BRAND.accent}, #9461f7 55%, ${BRAND.violet})`,
            boxShadow: `0 20px 60px ${BRAND.accent}88, 0 0 0 1px rgba(255,255,255,0.18) inset`,
            fontFamily: FONT.sans,
            fontWeight: 650,
            fontSize: ctaSize,
            letterSpacing: "-0.02em",
            color: "#ffffff",
            whiteSpace: "nowrap",
          }}
        >
          {cta}
          <LightSweep start={62} duration={22} strength={0.45} />
        </div>
      </div>
      {t >= 58 && cursorOut > 0 ? (
        <div style={{ position: "absolute", inset: 0, opacity: cursorOut }}>
          <Cursor x={cursorX} y={cursorY} size={wide ? 40 : 38} clickAge={clickAge} />
        </div>
      ) : null}
    </AbsoluteFill>
  );
};
