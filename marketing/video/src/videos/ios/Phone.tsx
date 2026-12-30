import React from "react";
import { staticFile } from "remotion";

/** iPhone 18 Pro's screen, in points. */
export const SCREEN = { w: 402, h: 874 };
const BEZEL = 11;
const MASK = `url(${staticFile("ios/phone-mask.png")})`;

/** The phone: Apple's own screen mask (from the simulator's device type), a thin frame and its side keys. `h` is the screen's height. */
export const Phone: React.FC<{ h: number; children: React.ReactNode }> = ({ h, children }) => {
  const k = h / SCREEN.h;
  const w = SCREEN.w * k;
  const b = BEZEL * k;
  const key = (side: "left" | "right", top: number, len: number) => (
    <div style={{ position: "absolute", [side]: -b - 4.5 * k, top: top * k, width: 5 * k, height: len * k, borderRadius: 2 * k, background: "linear-gradient(90deg,#3d3b47,#6b6877)" }} />
  );
  return (
    <div style={{ position: "relative", width: w, height: h }}>
      {key("left", 168, 34)}
      {key("left", 232, 62)}
      {key("left", 308, 62)}
      {key("right", 250, 98)}
      <div style={{ position: "absolute", inset: -b - 2.4 * k, borderRadius: 74 * k, background: "linear-gradient(145deg,#8f8b9c 0%,#4a4756 24%,#2b2933 55%,#7a7687 100%)", boxShadow: `0 ${40 * k}px ${90 * k}px ${-24 * k}px rgba(2,0,16,0.85)` }} />
      <div style={{ position: "absolute", inset: -b, borderRadius: 71.6 * k, background: "#050409" }} />
      <div style={{ position: "absolute", inset: 0, overflow: "hidden", background: "#000", WebkitMaskImage: MASK, maskImage: MASK, WebkitMaskSize: "100% 100%", maskSize: "100% 100%" }}>
        {children}
      </div>
    </div>
  );
};
