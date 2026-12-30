import React, { useLayoutEffect, useRef } from "react";
import { Img, staticFile } from "remotion";
import { ease } from "../../kit/timing";
import { mix, tw } from "../ios/base";
import { cut, Rows, Shot, TYPE, useSnap, type Row } from "./parts";
import { POND, pondAt, type Tap } from "./pond/draw.js";

/** The moments of the one real chat. The phone and the window read the same times, so they always agree. */
export type ChatTimes = {
  open: number;
  ask: number;
  answer: { lift: number; tap: number };
  approve: { card: number; lift: number; tap: number };
  steer: { lift: number; type: number; typeDur: number; tap: number };
};

// ── The prompt box on the home page ──

export const HOME = { chip: { x: 150, y: 287 }, mac: { x: 262, y: 355 }, send: { x: 500, y: 247 } };
export type HomeTimes = { type: number; typeDur: number; menu: number; pick: number; send: number };
const TEXT = { x: 54, y: 191 };

/** The new-chat page, 600 points wide. It starts 40 points below the top of the app. */
export const HomePage: React.FC<{ t: number; k: HomeTimes }> = ({ t, k }) => {
  const n = Math.max(0, Math.min(TYPE.home.length, Math.ceil(((t - k.type) / k.typeDur) * TYPE.home.length)));
  const end = n === 0 ? TEXT.x + 2 : TYPE.home[n - 1] + 0.6;
  const menu = tw(t, k.menu, k.menu + 0.16, ease.soft);
  const picked = tw(t, k.pick + 0.04, k.pick + 0.2, ease.soft);
  return (
    <>
      <Shot n={n === 0 ? "h-empty" : "h-cloud"} />
      {n > 0 && n < TYPE.home.length ? <Shot n="h-blank" x={TEXT.x} y={TEXT.y} style={{ clipPath: `inset(0 0 0 ${end - TEXT.x}px)` }} /> : null}
      {t < k.menu && Math.floor((t - k.type) / 0.5) % 2 === 0 ? <div style={{ position: "absolute", left: end + 1, top: 195, width: 1.4, height: 18, background: "#fff" }} /> : null}
      <Shot n="h-cloud-menu" o={menu} />
      {t >= k.pick - 0.2 ? <Shot n="h-hover" /> : null}
      <Shot n="h-mac" o={picked} />
    </>
  );
};

// ── The chat on the Mac and on the web ──

const HEADER = 71;
const FOOT = 22;
/** The height of the browser's bar, in the app's points. */
export const BAR = 44;

/** The chat page, 800 points wide and `h` high, with the prompt box at its bottom. `bar`: 0 is the Mac app, 1 is a browser. */
export const WebChat: React.FC<{ t: number; k: ChatTimes; h: number; bar: number }> = ({ t, k, h, bar }) => {
  const a = k.answer.tap + 0.1;
  const b = k.approve.tap + 0.1;
  const c = k.steer.tap + 0.1;
  const rows: Row[] = [
    { n: "w-bubble", x: 490, y: 99, at: k.open + 0.1 },
    { n: "w-one", x: 0, y: 196, at: k.open + 0.62, wipe: true },
    { n: "w-wait", x: 0, y: 262, at: k.ask, swap: { n: "w-answered", at: a } },
    { n: "w-look", x: 0, y: 332, at: a + 0.25, wipe: true },
    { n: "w-make", x: 0, y: 392, at: a + 0.55, wipe: true },
    { n: "w-allow", x: 0, y: 458, at: k.approve.card, swap: { n: "w-accepted", at: b } },
    { n: "w-seven", x: 0, y: 523, at: b + 0.3, wipe: true },
    { n: "w-night", x: 610, y: 619, at: c },
  ];
  const snap = useSnap();
  const up = 287 * tw(t, k.approve.card - 0.34, k.approve.card + 0.1, ease.inOut) - 117 * tw(t, b, b + 0.4, ease.inOut) + 120 * tw(t, c - 0.05, c + 0.4, ease.inOut);
  const q = tw(t, k.ask, k.ask + 0.3, ease.out) * (1 - tw(t, a, a + 0.18, ease.soft));
  const w = tw(t, k.approve.card, k.approve.card + 0.2, ease.soft) * (1 - tw(t, b, b + 0.18, ease.soft));
  const y = bar * BAR;
  const inner = h - y;
  const card = (n: "w-card-q" | "w-card-a", o: number) => <Shot n={n} x={26} y={inner - FOOT - cut(n).h} o={o} style={{ borderRadius: 18, transform: o < 1 ? `translateY(${(1 - o) * 26}px)` : undefined }} />;
  return (
    <div style={{ position: "absolute", left: 0, top: 0, width: 800, height: h, background: "#0f0f11", overflow: "hidden" }}>
      <div style={{ position: "absolute", left: 0, top: 0, width: 800, height: inner, overflow: "hidden", transform: y > 0 ? `translateY(${snap(y)}px)` : undefined }}>
        <div style={{ position: "absolute", left: 0, top: 0, transform: `translateY(${-snap(up)}px)` }}><Rows t={t} rows={rows} /></div>
        <div style={{ position: "absolute", left: 0, top: inner - FOOT - 100, width: 800, height: FOOT + 100, background: "linear-gradient(180deg,rgba(15,15,17,0),#0f0f11 10%)" }} />
        <Shot n="w-comp" x={26} y={inner - FOOT - cut("w-comp").h} />
        {card("w-card-q", q)}
        {card("w-card-a", w)}
        <Shot n="w-head" />
      </div>
      <Browser bar={bar} />
    </div>
  );
};

/** The top of a window: only the three window buttons on the Mac, a browser's bar on the web. */
const Browser: React.FC<{ bar: number }> = ({ bar }) => (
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
    {[18, 37, 56].map((x, i) => <div key={x} style={{ position: "absolute", left: x, top: mix(11, 16, bar), width: 12.5, height: 12.5, borderRadius: 7, background: ["#ff5f57", "#febc2e", "#28c840"][i] }} />)}
  </>
);

// ── The same chat in the iPhone app ──

/** Where each card is on the phone's screen, in points. */
export const CARDS = {
  ask: { n: "p-card-q", x: 16, y: 413.33, r: 26 },
  allow: { n: "p-card-a", x: 16, y: 449, r: 20 },
  steer: { n: "p-steer", x: 15.67, y: 740, r: 27 },
} as const;
/** The buttons, in points from the top left of the card. */
export const SPOT = { ask: { x: 262, y: 92 }, allow: { x: 50, y: 252.7 }, steer: { x: 341.3, y: 64 } };

/** The chat, 402 x 874 points. A card that is in front of the phone is not here. */
export const PhoneChat: React.FC<{ t: number; k: ChatTimes }> = ({ t, k }) => {
  const a = k.answer.tap + 0.1;
  const b = k.approve.tap + 0.1;
  const c = k.steer.tap + 0.1;
  const rows: Row[] = [
    { n: "p-bubble", x: 120, y: 126, at: k.open - 9 },
    { n: "p-one", x: 12, y: 182, at: k.open - 9 },
    { n: "p-answered", x: 12, y: 213, at: a },
    { n: "p-look", x: 12, y: 265, at: a + 0.25, wipe: true },
    { n: "p-make", x: 12, y: 319, at: a + 0.55, wipe: true },
    { n: "p-run", x: 12, y: 357, at: k.approve.card - 0.1, swap: { n: "p-accepted", at: b } },
    { n: "p-seven", x: 12, y: 399, at: b + 0.3, wipe: true },
    { n: "p-night", x: 240, y: 531, at: c },
    { n: "p-now", x: 12, y: 598, at: c + 0.5, wipe: true },
  ];
  const card = (from: number, lift: number, x: (typeof CARDS)["ask" | "allow"]) => {
    const p = tw(t, from, from + 0.3, ease.out);
    return t < from || t >= lift ? null : <Shot n={x.n} x={x.x} y={x.y} o={p} style={{ borderRadius: x.r, transform: p < 1 ? `translateY(${(1 - p) * 30}px)` : undefined }} />;
  };
  const waits = (t >= k.ask && t < a) || (t >= k.approve.card && t < b);
  const typing = t >= k.steer.lift - 0.25 && t < k.steer.tap + 0.06;
  return (
    <>
      <Shot n="phone" />
      {waits ? <Shot n="p-comp-ask" x={12} y={784} /> : null}
      {typing ? <div style={{ position: "absolute", left: 0, top: 736, width: 402, height: 138, background: "#0f0f11" }} /> : null}
      <Rows t={t} rows={rows} />
      {card(k.ask, k.answer.lift, CARDS.ask)}
      {card(k.approve.card, k.approve.lift, CARDS.allow)}
      {typing && t < k.steer.lift ? <Shot n="p-steer-0" x={CARDS.steer.x} y={CARDS.steer.y} o={tw(t, k.steer.lift - 0.25, k.steer.lift - 0.05)} style={{ borderRadius: CARDS.steer.r }} /> : null}
    </>
  );
};

/** The prompt box on the phone, with its text as it is typed. */
export const SteerBox: React.FC<{ t: number; k: ChatTimes["steer"] }> = ({ t, k }) => {
  const n = Math.max(0, Math.min(TYPE.steer.length, Math.ceil(((t - k.type) / k.typeDur) * TYPE.steer.length)));
  const x = n === 0 ? 8.5 : TYPE.steer[n - 1] + 0.5;
  return (
    <>
      <Shot n="p-steer-0" />
      <Shot n="p-steer" style={{ clipPath: `inset(0 ${cut("p-steer").w - x}px 60px 0)` }} />
      <div style={{ position: "absolute", left: x + 0.8, top: 10, width: 2, height: 21, borderRadius: 1, background: "#8f7bff" }} />
    </>
  );
};

// ── Files, and the live view of the Mac ──

const SHEET = 58;
/** The Files tool comes up over the chat; the ± button shows the change. */
export const FilesSheet: React.FC<{ t: number; at: number; diff: number }> = ({ t, at, diff }) => {
  const p = tw(t, at, at + 0.5, ease.out);
  if (p <= 0) return null;
  const y = mix(874, SHEET, p);
  return (
    <>
      <div style={{ position: "absolute", inset: 0, background: "#000", opacity: p * 0.5 }} />
      <div style={{ position: "absolute", left: 0, top: 0, width: 402, height: 874 - SHEET, transform: `translateY(${y}px)`, borderRadius: "36px 36px 0 0", overflow: "hidden", background: "#0c0b10" }}>
        <Shot n="p-file" y={-SHEET} />
        <Shot n="p-diff" y={-SHEET} o={tw(t, diff, diff + 0.16, ease.soft)} />
      </div>
    </>
  );
};
/** The ± button, and the two lines that changed, in points on the screen. */
export const DIFF = { button: { x: 308, y: 100 }, lines: { x: 4, y: 542.67 } };

/** The live view, 874 x 402 points: the phone on its side. The Mac's screen is `VIEW`. */
export const VIEW = { x: 120.7, y: 46, w: 632.7, h: 356 };

/** The pond: the code of the four agents. */
export const Pond: React.FC<{ steps: number; taps: Tap[]; w: number; h: number; style?: React.CSSProperties }> = ({ steps, taps, w, h, style }) => {
  const ref = useRef<HTMLCanvasElement>(null);
  const W = Math.round(w);
  const H = Math.round(h);
  useLayoutEffect(() => {
    const c = ref.current?.getContext("2d");
    if (!c) return;
    c.setTransform(W / POND.w, 0, 0, H / POND.h, 0, 0);
    pondAt(steps, taps).draw(c);
  });
  return <canvas ref={ref} width={W} height={H} style={{ position: "absolute", width: W, height: H, display: "block", ...style }} />;
};

/** A Mac: a screen with a thin frame, and the edge of its base. `w, h` is the screen. */
export const Mac: React.FC<{ w: number; h: number; children: React.ReactNode }> = ({ w, h, children }) => (
  <div style={{ position: "relative", width: w, height: h }}>
    <div style={{ position: "absolute", inset: -16, bottom: -20, borderRadius: "30px 30px 10px 10px", background: "#08070d", boxShadow: "0 0 0 2.5px #8d89a0, 0 50px 110px -30px rgba(50,10,0,0.7)" }} />
    <div style={{ position: "absolute", left: -w * 0.085, right: -w * 0.085, top: h + 18, height: 26, borderRadius: "4px 4px 26px 26px", background: "linear-gradient(180deg,#d9d6e4 0%,#a7a3b6 38%,#6c687c 100%)", boxShadow: "0 40px 60px -18px rgba(50,10,0,0.6)" }} />
    <div style={{ position: "absolute", left: w / 2 - w * 0.075, top: h + 18, width: w * 0.15, height: 10, borderRadius: "0 0 10px 10px", background: "#8b879b" }} />
    <div style={{ position: "absolute", inset: 0, borderRadius: 14, overflow: "hidden", background: "#000" }}>{children}</div>
  </div>
);
