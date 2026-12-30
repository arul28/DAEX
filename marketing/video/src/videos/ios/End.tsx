import React, { useEffect, useState } from "react";
import { AbsoluteFill, continueRender, delayRender, Img, staticFile } from "remotion";
import { FONT } from "../../kit/brand";
import { Wordmark, wordmarkWidth } from "../../kit/Logo";
import { ease } from "../../kit/timing";
import { C, CircleIn, SUB, tw, type Pt } from "./base";

/** Loads Geist before the first frame; both real-footage ads use it. */
export const useFontsReady = () => {
  const [ready, setReady] = useState(false);
  const [handle] = useState(() => delayRender("geist"));
  useEffect(() => {
    const faces = [
      new FontFace("Geist", `url(${staticFile("fonts/Geist-Variable.woff2")}) format("woff2")`, { weight: "100 900" }),
      new FontFace("Geist Mono", `url(${staticFile("fonts/GeistMono-Variable.woff2")}) format("woff2")`, { weight: "100 900" }),
    ];
    void Promise.all(faces.map((f) => f.load())).then((all) => {
      all.forEach((f) => (document.fonts as unknown as { add: (face: FontFace) => void }).add(f));
      setReady(true);
      continueRender(handle);
    });
  }, [handle]);
  return ready;
};

/** The flat colour field behind a scene. */
export const Field: React.FC<{ from: string; to: string }> = ({ from, to }) => <AbsoluteFill style={{ background: `radial-gradient(120% 95% at 50% 18%, ${from} 0%, ${to} 100%)` }} />;

const MARK = 923 / 651;

/**
 * The end card: the wallpaper that DAEX Desktop opens with, and the plain white logo.
 * It opens as a circle out of `from`. `handle` stands beside the
 * address, and `note` is the line below them.
 */
export const EndCard: React.FC<{ t: number; W: number; H: number; wide: boolean; start: number; seconds: number; from: Pt; note?: string; handle?: string }> = ({ t, W, H, wide, start, seconds, from, note, handle }) => {
  const wm = wide ? 112 : 96;
  const mark = wm * 1.42;
  const gap = wm * 0.52;
  const lockW = mark * MARK + gap + wordmarkWidth(wm);
  const x0 = W / 2 - lockW / 2;
  const y = H * (wide ? 0.43 : 0.42);
  const o = start + 0.42;
  const draw = tw(t, o, o + 1.1, ease.inOut);
  const url = tw(t, o + 0.8, o + 1.6, ease.out);
  const noteIn = tw(t, o + 0.95, o + 1.75, ease.out);
  // The sky moves toward the viewer for the whole card, and slows down.
  const near = 1.13 - 0.1 * tw(t, start, seconds + 0.6, ease.soft);
  const mask = `linear-gradient(100deg, #000 ${draw * 130 - 30}%, transparent ${draw * 130}%)`;
  return (
    <CircleIn t={t} start={start} dur={0.8} at={from} w={W} h={H} lead={C.violet2}>
      <AbsoluteFill style={{ background: "#0b0a24" }}>
        <Img src={staticFile("brand/twilight-sky.webp")} style={{ position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "cover", objectPosition: "50% 76%", transform: `scale(${near})${SUB}`, transformOrigin: "50% 86%" }} />
      </AbsoluteFill>
      <Img src={staticFile("brand/mark-white.png")} style={{ position: "absolute", left: x0, top: y - mark / 2, height: mark, width: mark * MARK, WebkitMaskImage: draw < 1 ? mask : undefined, maskImage: draw < 1 ? mask : undefined }} />
      <div style={{ position: "absolute", left: x0 + mark * MARK + gap, top: y - wm / 2, overflow: "hidden", height: wm }}>
        <Wordmark height={wm} blur={false} reveal={(i) => tw(t, o + 0.42 + i * 0.07, o + 1.12 + i * 0.07, ease.out)} />
      </div>
      <div style={{ position: "absolute", left: 0, right: 0, top: y + mark / 2 + (wide ? 58 : 50), textAlign: "center", fontFamily: FONT.sans, fontWeight: 480, fontSize: wide ? 52 : 48, letterSpacing: "-0.012em", color: "#fff", opacity: url * 0.9, transform: `translateY(${(1 - url) * 18}px)${url < 1 ? SUB : ""}` }}>daex.dev{handle ? <><span style={{ display: "inline-block", width: 8, height: 8, borderRadius: "50%", background: "#fff", opacity: 0.6, margin: "0 30px", verticalAlign: "middle" }} />{handle}</> : null}</div>
      {note ? <div style={{ position: "absolute", left: 0, right: 0, top: y + mark / 2 + (wide ? 158 : 146), textAlign: "center", fontFamily: FONT.sans, fontWeight: 480, fontSize: wide ? 44 : 42, letterSpacing: "-0.012em", color: "#fff", opacity: noteIn * 0.9, transform: `translateY(${(1 - noteIn) * 18}px)${noteIn < 1 ? SUB : ""}` }}>{note}</div> : null}
    </CircleIn>
  );
};
