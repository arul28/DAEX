import React from "react";
import { Img, staticFile } from "remotion";
import { mix } from "./motion";
import { AppWindow } from "../../videos/ios/Real";

export { AppWindow };
export type { View, Rect, Stop, Cam } from "../../videos/ios/Real";
export { frameAt, box, part, Page, onStage } from "../../videos/ios/Real";
/** A Mac: a screen with a thin frame, and the edge of its base. `w, h` is the screen. */
export const Mac: React.FC<{ w: number; h: number; children: React.ReactNode }> = ({ w, h, children }) => (
  <div style={{ position: "relative", width: w, height: h }}>
    <div style={{ position: "absolute", inset: -16, bottom: -20, borderRadius: "30px 30px 10px 10px", background: "#08070d", boxShadow: "0 0 0 2.5px #8d89a0, 0 50px 110px -30px rgba(50,10,0,0.7)" }} />
    <div style={{ position: "absolute", left: -w * 0.085, right: -w * 0.085, top: h + 18, height: 26, borderRadius: "4px 4px 26px 26px", background: "linear-gradient(180deg,#d9d6e4 0%,#a7a3b6 38%,#6c687c 100%)", boxShadow: "0 40px 60px -18px rgba(50,10,0,0.6)" }} />
    <div style={{ position: "absolute", left: w / 2 - w * 0.075, top: h + 18, width: w * 0.15, height: 10, borderRadius: "0 0 10px 10px", background: "#8b879b" }} />
    <div style={{ position: "absolute", inset: 0, borderRadius: 14, overflow: "hidden", background: "#000" }}>{children}</div>
  </div>
);

/** Height of the browser bar, in the app's points. */
export const BAR = 44;

/** The top of a window: traffic lights, and a browser tab once `bar` reaches 1. */
export const Browser: React.FC<{ bar: number }> = ({ bar }) => (
  <>
    {bar > 0 ? (
      <div style={{ position: "absolute", left: 0, top: 0, width: 800, height: BAR, transform: `translateY(${(bar - 1) * BAR}px)`, background: "#2b2739" }}>
        <div style={{ position: "absolute", left: 84, top: 8, width: 190, height: 36, borderRadius: "10px 10px 0 0", background: "#443d5e", display: "flex", alignItems: "center", gap: 9, padding: "0 14px", boxSizing: "border-box" }}>
          <Img src={staticFile("brand/mark-white.png")} style={{ height: 13, display: "block" }} />
          <span style={{ font: "560 14.5px Geist", color: "#fff", letterSpacing: "-0.01em" }}>DAEX</span>
        </div>
        <div style={{ position: "absolute", left: 292, top: 15, font: "400 21px/14px Geist", color: "rgba(255,255,255,0.55)" }}>+</div>
      </div>
    ) : null}
    {[18, 37, 56].map((x, i) => (
      <div key={x} style={{ position: "absolute", left: x, top: mix(11, 16, bar), width: 12.5, height: 12.5, borderRadius: 7, background: ["#ff5f57", "#febc2e", "#28c840"][i] }} />
    ))}
  </>
);
