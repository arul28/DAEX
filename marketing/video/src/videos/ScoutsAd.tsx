import React from "react";
import { AbsoluteFill, Img, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import { Cursor } from "../kit/Cursor";
import { ease } from "../kit/timing";
import { C, CircleIn, clamp, Head, mix, pointer, spr, tw, type Pt } from "./ios/base";
import { EndCard, Field, useFontsReady } from "./ios/End";
import { AppWindow, frameAt, onStage, type Cam, type Rect, type Stop, type View } from "./ios/Real";
import { foxAt, HEADS, Hook } from "./scouts/Hook";
import { lastSticker, Lid } from "./scouts/Lid";
import { Answer, ANSWER_H, ASK, AskCard, BUBBLE, CHAT, LIVE, liveAt, NEW, NewScout, PAGE_FACE, PANEL, PILL_FACE, PipPage, SEND, type MakeTimes, type PageTimes } from "./scouts/Pages";
import { AgentPointer, cut, Line, Shot } from "./scouts/parts";
import { Density } from "./sync/parts";

/**
 * "Busy building? Send a Scout." The opening and the laptop are drawn. All windows
 * between them are the real DAEX app: one real scout, Pip, did one real errand on
 * its own cloud computer (the shop is a small demo shop on that computer). All
 * times are seconds. 60 fps, 16:9 and 1:1.
 */
const T = {
  push: 2.35,
  make: { type: 3.5, grow: 4.15, lift: 4.8, back: 6.45, press: 7.0 } as MakeTimes & { grow: number },
  page: 7.16,
  bubble: { back: 9.9, home: 10.3 },
  screen: 10.95,
  browser: 13.6,
  near: 14.35,
  options: 15.15,
  ask: { up: 17.6, yes: 19.45, send: 20.05 },
  done: 20.85,
  answer: 21.92,
  lid: 23.35,
  end: 25.25,
};
const K: PageTimes = { type: 7.8, typeDur: 0.85, send: 8.9, home: T.bubble.home, reply: 10.12, tab: 13.72, ink: 11.62, select: 12.55, shop: 13.85, art: 14.95, glossy: 15.75, hundred: 16.2, cart: 16.75, place: 20.72, order: 13, done: 21.5 };
export const SCOUTS_SECONDS = 28.4;
const MID = 612;

type SceneProps = { t: number; W: number; H: number; wide: boolean };
const headAt = (wide: boolean, W: number) => ({ cx: W / 2, cy: wide ? 98 : 100, size: wide ? 92 : 78 });
const centred = (W: number, w: number, h: number, cy = MID): Rect => ({ x: Math.round((W - w) / 2), y: Math.round(cy - h / 2), w: Math.round(w), h: Math.round(h) });
const fit = (W: number, app: Rect, z: number, cy = MID): { app: Rect; box: Rect } => {
  const b = centred(W, app.w * z, app.h * z, cy);
  return { app: { ...app, h: (b.h * app.w) / b.w }, box: b };
};

// ── The two pages and the camera on each ──

const FULL = { wide: 1.42, square: 1.36 };
const newFrame = (t: number, wide: boolean, W: number) => frameAt(t, [
  { t: 0, ...fit(W, NEW.card, 1.82) },
  { t: T.make.grow, dur: 0.6, ...fit(W, { x: 0, y: 0, w: NEW.w, h: NEW.h }, wide ? FULL.wide : FULL.square) },
]);
/** The right column of the shop, for the square video: all of it, and nothing of the picture beside it. */
const COLUMN = { x: 986, y: 232, w: 922, h: 830 };
const RESULT = { x: 986, y: 320, w: 922, h: 640 };
const onPage = (r: Rect): Rect => ({ ...liveAt(r), w: (r.w * LIVE.w) / 1920, h: (r.h * LIVE.w) / 1920 });
const ONE = 1920 / LIVE.w;
const pageStops = (wide: boolean, W: number): Stop[] => {
  const chat = { x: 0, y: 0, ...CHAT };
  const panel = { x: PANEL.x, y: 0, w: PANEL.w, h: PANEL.h };
  return wide
    ? [
        { t: 0, ...fit(W, chat, 1.9) },
        { t: T.screen, dur: 0.75, ...fit(W, panel, 1.86) },
        { t: T.near, dur: 0.6, ...fit(W, { ...LIVE }, 1500 / LIVE.w) },
        { t: T.done + 0.12, dur: 0.75, ...fit(W, { x: 0, y: 0, w: 1182, h: 452 }, 1.5, 584) },
      ]
    : [
        { t: 0, ...fit(W, chat, 1000 / CHAT.w) },
        { t: T.screen, dur: 0.75, ...fit(W, panel, 1000 / PANEL.w) },
        { t: T.options, dur: 0.55, ...fit(W, onPage(COLUMN), ONE) },
        { t: T.done + 0.12, dur: 0.7, ...fit(W, onPage(RESULT), ONE * 0.86, 473) },
      ];
};
const pageFrame = (t: number, wide: boolean, W: number) => frameAt(t, pageStops(wide, W));

const lerpView = (a: View, b: View, p: number): View => ({ x: mix(a.x, b.x, p), y: mix(a.y, b.y, p), w: mix(a.w, b.w, p), h: mix(a.h, b.h, p) });

/** The camera of a page inside the window. At rest the page is on whole pixels. */
const Under: React.FC<{ cam: Cam; k?: number; o?: number; children: React.ReactNode }> = ({ cam, k = 1, o = 1, children }) =>
  o <= 0 ? null : (
    <div style={{ position: "absolute", left: 0, top: 0, width: 0, height: 0, opacity: o, transformOrigin: "0 0", transform: `translate(${-cam.x * cam.z * k}px,${-cam.y * cam.z * k}px) scale(${cam.z * k})` }}>
      <Density.Provider value={cam.z * k}>{children}</Density.Provider>
    </div>
  );

/** The window of the app: the new-scout window becomes Pip's page. */
const windowAt = (t: number, wide: boolean, W: number) => {
  const n = newFrame(t, wide, W);
  const p = pageFrame(t, wide, W);
  const m = tw(t, T.page, T.page + 0.55, ease.inOut);
  return { n, p, m, view: lerpView(n.view, p.view, m) };
};

/** How dark the window is while a card is in front of it. */
const dimAt = (t: number, wide: boolean) => 0.5 * Math.max(
  tw(t, T.make.lift, T.make.lift + 0.3, ease.soft) * (1 - tw(t, T.make.back, T.make.back + 0.3, ease.soft)),
  tw(t, K.send + 0.1, K.send + 0.4, ease.soft) * (1 - tw(t, T.bubble.back, T.bubble.home, ease.soft)),
  tw(t, T.ask.up, T.ask.up + 0.35, ease.soft) * (1 - tw(t, T.ask.send + 0.12, T.ask.send + 0.42, ease.soft)),
  wide ? tw(t, T.answer, T.answer + 0.3, ease.soft) * 0.5 : 0,
);

const AppFrame: React.FC<SceneProps> = ({ t, W, H, wide }) => {
  const { n, p, m, view } = windowAt(t, wide, W);
  const rise = (1 - tw(t, T.push + 0.12, T.push + 0.85, ease.out)) * (H - 180);
  const dim = dimAt(t, wide);
  return (
    <AppWindow view={view} dy={rise}>
      {m > 0 ? <Under cam={p.cam} k={view.w / p.view.w}><PipPage t={t} k={K} /></Under> : null}
      {m < 1 ? <div style={{ position: "absolute", inset: 0, opacity: 1 - tw(m, 0.1, 0.7, ease.soft), background: "#19182f" }}><Under cam={n.cam} k={view.w / n.view.w}><NewScout t={t} k={T.make} /></Under></div> : null}
      {dim > 0 ? <div style={{ position: "absolute", inset: 0, background: "#05030f", opacity: dim }} /> : null}
    </AppWindow>
  );
};

/** The fox leaves its badge, stands in the new-scout window and on Pip's page, and goes to its small place beside the name. */
const Fox: React.FC<SceneProps> = ({ t, W, H, wide }) => {
  const gone = K.send + 0.62;
  if (t < T.push || t > gone + 0.12) return null;
  const { n, p } = windowAt(t, wide, W);
  const a = foxAt(wide);
  const b = onStage(n.view, n.cam, NEW.face);
  const c = onStage(p.view, p.cam, PAGE_FACE);
  const d = onStage(p.view, p.cam, PILL_FACE);
  const q1 = tw(t, T.push, T.push + 0.92, ease.inOut);
  const q2 = tw(t, T.page, T.page + 0.55, ease.inOut);
  const q3 = tw(t, K.send + 0.04, gone, ease.inOut);
  const x = mix(mix(mix(a.x, b.x, q1), c.x, q2), d.x, q3);
  const y = mix(mix(mix(a.y, b.y, q1), c.y, q2), d.y, q3);
  const h = mix(mix(mix(a.h, NEW.face.h * n.cam.z, q1), PAGE_FACE.h * p.cam.z, q2), PILL_FACE.h * p.cam.z, q3) * (1 + 0.42 * Math.sin(Math.PI * q1) + 0.12 * Math.sin(Math.PI * q2));
  const named = Math.max(0, t - T.make.type - 0.4);
  const nod = (mix(a.r, 0, q1) + 3.2 * Math.sin((t - T.push) * 2.6) * q1) * (1 - q3) + 9 * Math.exp(-named * 4) * Math.sin(named * 17);
  const dim = dimAt(t, wide);
  return <Img decoding="sync" src={staticFile(h > 200 ? "pip/head-fox.png" : "pip/fox-200.png")} style={{ position: "absolute", left: 0, top: 0, width: h * HEADS.fox.ar, height: h, opacity: 1 - tw(t, gone, gone + 0.1), transform: `translate(${x - (h * HEADS.fox.ar) / 2}px,${y - h / 2}px) rotate(${nod}deg)`, transformOrigin: "50% 78%", filter: dim > 0 ? `brightness(${1 - dim})` : undefined }} />;
};

// ── The cards that come forward ──

const CloudCard: React.FC<SceneProps> = ({ t, W, wide }) => {
  const { lift, back } = T.make;
  if (t < lift || t > back + 0.4) return null;
  const { view, cam } = newFrame(t, wide, W);
  const p = tw(t, lift, lift + 0.5, ease.inOut) * (1 - tw(t, back, back + 0.38, ease.inOut));
  const c = cut("n-cloud");
  const big = wide ? 3 : 2.95;
  const s = mix(cam.z, big, p);
  const a = onStage(view, cam, { x: NEW.cloud.x + c.w / 2, y: NEW.cloud.y + c.h / 2 });
  const x = mix(a.x, W / 2, p) - (c.w * s) / 2;
  const y = mix(a.y, MID, p) - (c.h * s) / 2;
  const at = p >= 1 ? { x: Math.round(x), y: Math.round(y) } : { x, y };
  return (
    <div style={{ position: "absolute", left: 0, top: 0, width: c.w, height: c.h, transformOrigin: "0 0", transform: `translate(${at.x}px,${at.y}px) scale(${s})`, borderRadius: 12, overflow: "hidden", background: "#262445", boxShadow: `0 ${16 * p}px ${32 * p}px -${6 * p}px rgba(6,1,30,${0.85 * p}), 0 0 0 ${0.7 * p}px rgba(150,140,255,0.55)` }}><Density.Provider value={s}><Shot n="n-cloud" /></Density.Provider></div>
  );
};

/** The errand comes forward out of the prompt box, and then goes to its place in the chat. */
const Errand: React.FC<SceneProps> = ({ t, W, wide }) => {
  if (t < K.send + 0.05 || t >= T.bubble.home) return null;
  const { view, cam } = pageFrame(t, wide, W);
  const up = spr(t - K.send - 0.05, 1.25, 0.84);
  const back = tw(t, T.bubble.back, T.bubble.home, ease.inOut);
  const big = wide ? 2.9 : 2.15;
  const s = mix(mix(cam.z * 0.86, big, up), cam.z, back);
  const from = onStage(view, cam, { x: 286, y: 362 });
  const home = onStage(view, cam, { x: BUBBLE.x + BUBBLE.w / 2, y: BUBBLE.y + BUBBLE.h / 2 });
  const x = mix(mix(from.x, W / 2, up), home.x, back) - (BUBBLE.w * s) / 2;
  const y = mix(mix(from.y, MID, up), home.y, back) - (BUBBLE.h * s) / 2;
  const at = up > 0.9995 && back === 0 ? { x: Math.round(x), y: Math.round(y) } : { x, y };
  const far = up * (1 - back);
  return <div style={{ position: "absolute", left: 0, top: 0, width: BUBBLE.w, height: BUBBLE.h, transformOrigin: "0 0", transform: `translate(${at.x}px,${at.y}px) scale(${s})`, borderRadius: 18, overflow: "hidden", opacity: tw(t, K.send + 0.05, K.send + 0.13), boxShadow: `0 ${18 * far}px ${34 * far}px -${6 * far}px rgba(4,1,24,${0.9 * far})` }}><Density.Provider value={s}><Shot n="b-ask" /></Density.Provider></div>;
};

/** The answer comes forward in the wide video, below the order. The square video has it in a window of its own. */
const Answered: React.FC<SceneProps> = ({ t, W, wide }) => {
  if (!wide || t < T.answer) return null;
  const { view, cam } = pageFrame(t, wide, W);
  const p = tw(t, T.answer, T.answer + 0.5, ease.inOut);
  const c = cut("r-done");
  const pad = 14;
  const [w, h] = [c.w + 2 * pad, c.h + 2 * pad];
  const s = mix(cam.z, 2.9, p);
  const a = onStage(view, cam, { x: 13 + c.w / 2, y: 260 + c.h / 2 });
  const x = mix(a.x, W / 2, p) - (w * s) / 2;
  const y = mix(a.y, 930, p) - (h * s) / 2;
  const at = p >= 1 ? { x: Math.round(x), y: Math.round(y) } : { x, y };
  return <div style={{ position: "absolute", left: 0, top: 0, width: w, height: h, transformOrigin: "0 0", transform: `translate(${at.x}px,${at.y}px) scale(${s})`, borderRadius: 16, overflow: "hidden", background: "#0f0f11", boxShadow: `0 ${16 * p}px ${32 * p}px -${6 * p}px rgba(0,16,10,${0.9 * p}), 0 0 0 ${0.8 * p}px rgba(255,255,255,0.4)` }}><Density.Provider value={s}><Line t={t} n="r-done" x={pad} y={pad} at={K.done} /></Density.Provider></div>;
};

const askAt = (t: number, wide: boolean, W: number, H: number) => {
  const s = wide ? 2 : 1.64;
  const up = spr(t - T.ask.up - 0.08, 1.35, 0.8);
  const q = tw(t, T.ask.send + 0.14, T.ask.send + 0.46, ease.in);
  const y = mix(H + 40, MID - (ASK.h * s) / 2, up) + q * (H - MID + (ASK.h * s) / 2 + 60);
  return { s, x: Math.round(W / 2 - (ASK.w * s) / 2), y: up > 0.9995 && q === 0 ? Math.round(MID - (ASK.h * s) / 2) : y };
};
const Ask: React.FC<SceneProps> = ({ t, W, H, wide }) => {
  if (t < T.ask.up || t > T.ask.send + 0.5) return null;
  const a = askAt(t, wide, W, H);
  return <div style={{ position: "absolute", left: 0, top: 0, width: ASK.w, height: ASK.h, transformOrigin: "0 0", transform: `translate(${a.x}px,${a.y}px) scale(${a.s})`, borderRadius: 25, overflow: "hidden", background: "#171240", boxShadow: "0 24px 44px -10px rgba(20,4,0,0.8), 0 0 0 1px rgba(255,255,255,0.3)" }}><Density.Provider value={a.s}><AskCard t={t} yes={T.ask.yes} send={T.ask.send} /></Density.Provider></div>;
};

/** The square video has the answer in its own window below the order. */
const Reply: React.FC<SceneProps> = ({ t, W, H, wide }) => {
  if (wide || t < T.done + 0.3) return null;
  const s = 1000 / 572;
  const h = Math.round(ANSWER_H * s);
  const top = 1036 - h;
  const p = spr(t - T.done - 0.34, 1.35, 0.82);
  return <div style={{ position: "absolute", left: 40, top: 0, width: 1000, height: h, borderRadius: 30, overflow: "hidden", transform: `translateY(${p > 0.9995 ? top : mix(H + 40, top, p)}px)`, boxShadow: "0 40px 90px -20px rgba(0,30,18,0.85), 0 0 0 2px rgba(255,255,255,0.22)" }}><div style={{ position: "absolute", left: 0, top: 0, width: 572, height: ANSWER_H, transformOrigin: "0 0", transform: `scale(${s})` }}><Density.Provider value={s}><Answer t={t} at={K.done} /></Density.Provider></div></div>;
};

// ── The two pointers: yours, and the scout's on its own screen ──

const Pointers: React.FC<SceneProps> = ({ t, W, H, wide }) => {
  const n = newFrame(T.make.press, wide, W);
  const e = pageFrame(K.send, wide, W);
  const a = askAt(T.ask.yes, wide, W, H);
  const off = { x: W / 2 + (wide ? 420 : 260), y: H + 60 };
  const mine: Array<{ t: number; at: Pt; dur?: number }> = [
    { t: 0, at: off },
    { t: T.make.press - 0.08, at: onStage(n.view, n.cam, NEW.make), dur: 0.6 },
    { t: K.type - 0.1, at: { x: W / 2 + (wide ? 380 : 330), y: 860 }, dur: 0.6 },
    { t: K.send - 0.08, at: onStage(e.view, e.cam, SEND), dur: 0.42 },
    { t: K.send + 0.85, at: off, dur: 0.6 },
    { t: T.ask.yes - 0.1, at: { x: a.x + ASK.yes.x * a.s, y: a.y + ASK.yes.y * a.s }, dur: 0.7 },
    { t: T.ask.send - 0.08, at: { x: a.x + ASK.send.x * a.s, y: a.y + ASK.send.y * a.s }, dur: 0.44 },
    { t: T.ask.send + 0.82, at: { x: W + 90, y: a.y + ASK.send.y * a.s + 50 }, dur: 0.5 },
  ];
  const cur = pointer(t, mine);
  const click = [T.make.press, K.send, T.ask.yes, T.ask.send].filter((x) => t >= x - 0.02).pop();
  const presses = [
    { t: K.select, at: { x: 1010, y: 700 }, dur: 0.55 },
    { t: K.art, at: { x: 545, y: 650 }, dur: 0.6 },
    { t: K.glossy, at: { x: 1470, y: 834 }, dur: wide ? 0.5 : 0.44 },
    { t: K.hundred, at: { x: 1470, y: 682 }, dur: 0.32 },
    { t: K.cart, at: { x: 1580, y: 956 }, dur: 0.38 },
    { t: K.place, at: { x: 1470, y: 930 }, dur: 0.4 },
  ];
  const its = pointer(t, [{ t: 0, at: { x: 1500, y: 930 } }, ...presses.map((x) => ({ ...x, t: x.t - 0.05 }))]);
  const f = pageFrame(t, wide, W);
  const s = onStage(f.view, f.cam, liveAt(its));
  const last = presses.filter((x) => t >= x.t - 0.02).pop();
  const seen = Math.max(
    tw(t, K.select - 0.62, K.select - 0.42) * (1 - tw(t, K.shop - 0.1, K.shop + 0.1)),
    tw(t, K.art - 0.6, K.art - 0.42) * (1 - tw(t, T.ask.up - 0.1, T.ask.up + 0.15)),
    tw(t, K.place - 0.4, K.place - 0.24) * (1 - tw(t, K.place + 0.3, K.place + 0.5)),
  );
  const size = clamp(f.cam.z * 26, 40, 64);
  const inside = s.x > f.view.x + 6 && s.x < f.view.x + f.view.w - 6;
  return (
    <>
      {inside ? <AgentPointer x={s.x} y={s.y} size={size} o={seen} press={last ? { age: Math.max(0, t - last.t), at: onStage(f.view, f.cam, liveAt(last.at)) } : null} /> : null}
      {cur.y < H + 40 && cur.x < W + 40 ? <Cursor x={cur.x} y={cur.y} size={44} clickAge={click === undefined ? null : ((t - click) * 60) / 1.9} ring="#ffffff" /> : null}
    </>
  );
};

const Story: React.FC<SceneProps> = (p) => {
  const { t, W, H, wide } = p;
  const h = headAt(wide, W);
  const at = { x: W / 2, y: MID };
  const fields = [
    { at: T.screen, a: "#45bdf7", b: "#156fe6" },
    { at: T.browser, a: "#f77fc0", b: "#cf3f98" },
    { at: T.ask.up, a: "#ffab45", b: "#e0690f" },
    { at: T.done, a: "#1fc98a", b: "#0b8a5e" },
  ];
  const heads = [
    { text: "Make your own Scout", from: T.push + 0.35, to: T.page + 0.1 },
    { text: "Give it an errand", from: T.page + 0.4, to: T.screen - 0.16 },
    { text: "It has its own screen", from: T.screen + 0.14, to: T.browser - 0.16 },
    { text: "And its own browser", from: T.browser + 0.14, to: T.ask.up - 0.16 },
    { text: "You approve the order", from: T.ask.up + 0.14, to: T.done - 0.16 },
    { text: "Errand done", from: T.done + 0.14, to: undefined },
  ];
  return (
    <AbsoluteFill>
      <Field from="#7f60ff" to="#5b38ef" />
      {fields.map((f) => <CircleIn key={f.at} t={t} start={f.at} dur={0.85} at={at} w={W} h={H} lead={C.lilac}><Field from={f.a} to={f.b} /></CircleIn>)}
      {heads.map((x) => <Head key={x.text} t={t} {...h} lines={[x.text]} inAt={x.from} outAt={x.to} dot="#fff" />)}
      <AppFrame {...p} />
      <Reply {...p} />
      <CloudCard {...p} />
      <Errand {...p} />
      <Answered {...p} />
      <Ask {...p} />
      <Pointers {...p} />
    </AbsoluteFill>
  );
};

export const ScoutsAd: React.FC = () => {
  const ready = useFontsReady();
  const frame = useCurrentFrame();
  const { fps, width: W, height: H } = useVideoConfig();
  if (!ready) return null;
  const t = frame / fps;
  const p = { t, W, H, wide: W > H };
  const fox = foxAt(p.wide);
  const page = pageFrame(T.lid, p.wide, W);
  const from = p.wide ? onStage(page.view, page.cam, liveAt({ x: 521, y: 640 })) : { x: W / 2, y: 500 };
  return (
    <AbsoluteFill style={{ background: "#5b38ef", WebkitFontSmoothing: "antialiased" }}>
      <Field from="#7f60ff" to="#5b38ef" />
      {t < T.push + 0.95 ? <Hook {...p} outAt={T.push} /> : null}
      <CircleIn t={t} start={T.push + 0.06} dur={0.8} at={fox} w={W} h={H} lead={C.lilac} mask>
        {t < T.lid + 0.95 ? <Story {...p} /> : null}
      </CircleIn>
      <Fox {...p} />
      <CircleIn t={t} start={T.lid} dur={0.8} at={from} w={W} h={H} lead={C.lilac}>
        <Field from="#7f60ff" to="#5b38ef" />
        <Head t={t} {...headAt(p.wide, W)} size={p.wide ? 104 : 92} cy={p.wide ? 112 : 124} lines={["You keep building"]} inAt={T.lid + 0.16} dot="#fff" />
        <Lid t={t - T.lid} W={W} wide={p.wide} />
      </CircleIn>
      <EndCard {...p} start={T.end} seconds={SCOUTS_SECONDS} from={lastSticker(W, p.wide)} note="Scouts are live now" handle="@daex_dev" />
    </AbsoluteFill>
  );
};
