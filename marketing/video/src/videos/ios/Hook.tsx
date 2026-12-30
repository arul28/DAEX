import React from "react";
import { AbsoluteFill, Img, staticFile } from "remotion";
import { Icon } from "../../kit/Logo";
import { ease } from "../../kit/timing";
import { C, clamp, Head, mix, spr, tw } from "./base";
import { Phone, SCREEN } from "./Phone";
import { PhoneClip } from "./Real";

const WHITE = "brightness(0) invert(1)";

/** A laptop, drawn: a dark screen with a mark on it, and its base. `w` is the screen's width. */
const Laptop: React.FC<{ w: number }> = ({ w }) => {
  const h = w * 0.64;
  return (
    <div style={{ position: "relative", width: w, height: h * 1.07 }}>
      <div style={{ position: "absolute", left: 0, top: 0, width: w, height: h, borderRadius: w * 0.035, background: "#08070d", boxShadow: "0 50px 110px -30px rgba(10,0,60,0.8), inset 0 0 0 2px #45414f" }}>
        <div style={{ position: "absolute", inset: w * 0.018, borderRadius: w * 0.02, background: "linear-gradient(150deg,#d9d6e4 0%,#a9a4bb 45%,#76708c 100%)", display: "grid", placeItems: "center", overflow: "hidden" }}>
          <Img src={staticFile("os/apple.svg")} style={{ width: w * 0.24, height: w * 0.24, filter: "drop-shadow(0 8px 22px rgba(40,30,80,0.4))" }} />
        </div>
      </div>
      <div style={{ position: "absolute", left: -w * 0.09, top: h - 2, width: w * 1.18, height: w * 0.044, borderRadius: `${w * 0.008}px ${w * 0.008}px ${w * 0.05}px ${w * 0.05}px`, background: "linear-gradient(180deg,#f2f0f7 0%,#b9b4c8 55%,#827c96 100%)" }}>
        <div style={{ position: "absolute", left: "42%", top: 0, width: "16%", height: "36%", borderRadius: "0 0 10px 10px", background: "#a49eb6" }} />
      </div>
    </div>
  );
};

const Tile: React.FC<{ size: number; p: number; children: React.ReactNode }> = ({ size, p, children }) => (
  <div style={{ width: size, height: size, borderRadius: size * 0.235, background: "linear-gradient(160deg,#2a2540,#12101d)", boxShadow: `0 ${size * 0.16}px ${size * 0.36}px -${size * 0.1}px rgba(16,2,70,0.75), inset 0 0 0 1.5px rgba(255,255,255,0.14)`, display: "grid", placeItems: "center", transform: `translateY(${(1 - p) * 60}px) scale(${mix(0.3, 1, p)}) rotate(${(1 - p) * -24}deg)`, opacity: clamp(p * 3) }}>{children}</div>
);

/** The opening: an iPhone with the app on it comes up and knocks the Mac out of the frame. */
export const Hook: React.FC<{ t: number; W: number; H: number; wide: boolean; hitAt: number; outAt: number }> = ({ t, W, H, wide, hitAt, outAt }) => {
  const cx = wide ? 1440 : 540;
  const cy = wide ? 542 : 662;
  const ph = wide ? 905 : 712;
  // Square: the phone hits the Mac in the middle, then moves aside for the logos.
  const px = wide ? cx : mix(cx, 778, tw(t, hitAt + 0.1, hitAt + 0.66, ease.inOut));
  const rise = spr(t - (hitAt - 0.2), 1.55, wide ? 0.78 : 0.86);
  const phoneY = mix(H + ph * 0.62, cy, rise);
  const k = Math.max(0, t - hitAt);
  // Wide: up and out over the empty corner. Square: out to the right, because the headline is above.
  const lap = wide
    ? { x: cx + 760 * k, y: 520 - 1500 * k - 700 * k * k, r: 150 * k + 120 * k * k, s: 1 + 0.35 * k }
    : { x: cx + 2100 * k, y: 690 - 480 * k + 900 * k * k, r: 125 * k, s: 1 + 0.2 * k };
  const hit = tw(t, hitAt, hitAt + 0.7, ease.out);
  const out = tw(t, outAt, outAt + 0.55, ease.inOut);
  const tile = wide ? 132 : 112;
  const pop = (i: number) => spr(t - (hitAt + 0.26 + i * 0.09), 2.3, 0.62);
  const drops = Array.from({ length: 14 }, (_, i) => {
    const a = -Math.PI * (0.04 + ((wide ? 0.5 : 0.92) * i) / 13) + ((i * 37) % 11) * 0.02;
    const v = (620 + ((i * 53) % 9) * 70) * (wide ? 1 : 0.7); // Square: the drops stay below the headline.
    return { x: cx + Math.cos(a) * v * k, y: cy - ph * 0.4 + Math.sin(a) * v * k + 1500 * k * k, r: 9 + ((i * 29) % 7) * 3.4, c: i % 3 === 0 ? "#ffffff" : i % 3 === 1 ? "#19dcff" : C.lilac };
  });
  const tiles = (
    <div style={{ position: "absolute", left: wide ? 116 : 76, top: wide ? 770 : 606, display: "flex", alignItems: "center", gap: tile * 0.17 }}>
      <Tile size={tile} p={pop(0)}><Img src={staticFile("os/windows.svg")} style={{ width: tile * 0.5, height: tile * 0.5, filter: WHITE }} /></Tile>
      <Tile size={tile} p={pop(1)}><Img src={staticFile("os/linux.svg")} style={{ width: tile * 0.6, height: tile * 0.6, filter: WHITE }} /></Tile>
      <svg width={tile * 0.34} height={tile * 0.34} viewBox="0 0 20 20" style={{ margin: `0 ${tile * 0.06}px`, transform: `scale(${pop(2)})` }}><path d="M10 2v16M2 10h16" stroke="#fff" strokeWidth="3.4" strokeLinecap="round" /></svg>
      <div style={{ transform: `translateY(${(1 - pop(3)) * 60}px) scale(${mix(0.3, 1, pop(3))})`, opacity: clamp(pop(3) * 3) }}><Icon size={tile} /></div>
    </div>
  );
  return (
    <AbsoluteFill style={{ transform: `translateY(${-out * (H + 160)}px)` }}>
      <div style={{ position: "absolute", left: px - 1, top: cy + (wide ? 58 : 48), width: 2, height: 2 }}>
        {[0, 1, 2].map((i) => {
          const r = (wide ? 330 : 280) + i * (wide ? 150 : 130) + hit * 60;
          return <div key={i} style={{ position: "absolute", left: -r, top: -r - (wide ? 60 : 40), width: r * 2, height: r * 2, borderRadius: "50%", background: "rgba(255,255,255,0.065)" }} />;
        })}
      </div>
      {k < 0.85 ? (
        <div style={{ position: "absolute", left: 0, top: 0, transform: `translate(${lap.x}px,${lap.y}px) rotate(${lap.r}deg) scale(${lap.s})` }}>
          <div style={{ transform: "translate(-50%,-50%)", width: "max-content" }}><Laptop w={wide ? 640 : 600} /></div>
        </div>
      ) : null}
      {k > 0 && k < 1.1 ? drops.map((d, i) => <div key={i} style={{ position: "absolute", left: d.x - d.r, top: d.y - d.r, width: d.r * 2, height: d.r * 2, borderRadius: "50%", background: d.c }} />) : null}
      <div style={{ position: "absolute", left: px - (SCREEN.w * ph) / SCREEN.h / 2, top: 0, transform: `translateY(${phoneY - ph / 2}px) rotate(${mix(-16, 5, rise)}deg)`, transformOrigin: "50% 50%" }}>
        <Phone h={ph}><PhoneClip from={0} name="phone-hook.mp4" /></Phone>
      </div>
      {wide ? <Head t={t} lines={["Build and ship", "iOS apps", "without a Mac"]} inAt={-2} size={138} cx={112} cy={440} align="left" dot="#fff" /> : <Head t={t} lines={["Build and ship iOS apps", "without a Mac"]} inAt={-2} size={88} cx={W / 2} cy={156} dot="#fff" />}
      {tiles}
    </AbsoluteFill>
  );
};
