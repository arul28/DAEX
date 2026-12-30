import React from "react";
import { AbsoluteFill, useCurrentFrame, useVideoConfig } from "remotion";
import { Cursor } from "../kit/Cursor";
import { ease } from "../kit/timing";
import { C, CircleIn, Head, mix, pointer, tw, type Pt } from "./ios/base";
import { EndCard, Field, useFontsReady } from "./ios/End";
import { Phone } from "./ios/Phone";
import { AppWindow, type View } from "./ios/Real";
import { RollHead } from "./lanes/parts";
import { Hook } from "./sync/Hook";
import { cut, Density, RollFirst, Shot, Touch } from "./sync/parts";
import { BAR, CARDS, DIFF, FilesSheet, HOME, HomePage, Mac, PhoneChat, Pond, SPOT, SteerBox, VIEW, WebChat, type ChatTimes, type HomeTimes } from "./sync/Real";

/**
 * "Your agents, in your pocket". The opening is drawn. After it, everything in a
 * window or on the phone is the real DAEX app: one real chat, filmed at the same
 * time on the web and in the iPhone app. The pond is the real result: the code of
 * the four agents. All times are seconds. 60 fps, 16:9 and 1:1.
 */
const T = {
  push: 2.45,
  start: 2.86,
  home: { type: 3.42, typeDur: 0.8, menu: 4.62, pick: 5.3, send: 6.0 } as HomeTimes,
  same: { mac: 6.34, web: 7.55, phone: 8.5 },
  chat: { open: 6.14, ask: 7.0, answer: { lift: 9.78, tap: 11.08 }, approve: { card: 11.95, lift: 12.2, tap: 13.45 }, steer: { lift: 14.62, type: 14.98, typeDur: 0.6, tap: 15.98 } } as ChatTimes,
  check: { start: 17.35, sheet: 17.5, diff: 18.3, lift: 18.62, back: 20.3 },
  mac: { start: 20.55, taps: [22.0, 23.5] },
  end: 25.2,
};
export const IOS_SYNC_SECONDS = 28.4;
/** Where the finger touches the pond, from 0 to 1. */
const TAPS: Pt[] = [{ x: 0.27, y: 0.5 }, { x: 0.53, y: 0.33 }];

type SceneProps = { t: number; W: number; H: number; wide: boolean };
const headAt = (wide: boolean, W: number) => ({ cx: W / 2, cy: wide ? 98 : 100, size: wide ? 92 : 78 });
const MID = 612;

export const IosSyncAd: React.FC = () => {
  const ready = useFontsReady();
  const frame = useCurrentFrame();
  const { fps, width: W, height: H } = useVideoConfig();
  if (!ready) return null;
  const t = frame / fps;
  const p = { t, W, H, wide: W > H };
  const last = pondTouch(p.wide, W, 1);
  return (
    <AbsoluteFill style={{ background: "#5b38ef", WebkitFontSmoothing: "antialiased" }}>
      <Field from="#7f60ff" to="#5b38ef" />
      {t < T.start + 0.8 ? <Hook {...p} outAt={T.push} screen={<Density.Provider value={1.5}><Shot n="p-work" /></Density.Provider>} /> : null}
      <CircleIn t={t} start={T.start} dur={0.75} at={{ x: W / 2, y: MID }} w={W} h={H} lead={C.lilac} mask>
        {t < T.end + 0.9 ? <Story {...p} /> : null}
      </CircleIn>
      <EndCard {...p} start={T.end} seconds={IOS_SYNC_SECONDS} from={last} note="Now on the App Store" handle="@daex_dev" />
    </AbsoluteFill>
  );
};

/** The phone's screen in points; `Phone` gives it its size. */
const PhoneScreen: React.FC<{ children: React.ReactNode; k?: number }> = ({ children, k }) => {
  const s = k ?? 1;
  return <div style={{ position: "absolute", left: 0, top: 0, width: 402, height: 874, transformOrigin: "0 0", transform: `scale(${s})` }}><Density.Provider value={s}>{children}</Density.Provider></div>;
};

/** The phone: its centre, the height of its screen and its turn. */
const phoneAt = (t: number, wide: boolean, W: number) => {
  const h = wide ? 850 : 850;
  const inn = tw(t, T.same.phone, T.same.phone + 0.75, ease.out);
  const first = wide ? { x: 1480, h } : { x: 866, h: 782 };
  const mid = wide ? 0 : tw(t, T.chat.answer.lift - 0.12, T.chat.answer.lift + 0.44, ease.inOut);
  const centre = tw(t, T.check.start - 0.02, T.check.start + 0.6, ease.inOut);
  const turn = tw(t, T.mac.start + 0.02, T.mac.start + 0.78, ease.inOut);
  const side = sideAt(wide, W);
  let x = mix(first.x, W / 2, mid);
  x = mix(x, W / 2, centre);
  const size = mix(first.h, h, mid);
  return { x: mix(mix(W + 320, x, inn), side.x, turn), y: mix(MID, side.y, turn), h: mix(size, side.k * 874, turn), turn };
};
/** The phone on its side, in front of the Mac. */
const sideAt = (wide: boolean, W: number) => (wide ? { x: 1352, y: 800, k: 1.06 } : { x: W / 2, y: 832, k: 0.99 });
const macAt = (wide: boolean, W: number) => (wide ? { x: 168, y: 212, w: 1104, h: 621 } : { x: (W - 704) / 2, y: 184, w: 704, h: 396 });
const pondTouch = (wide: boolean, W: number, i: number): Pt => {
  const s = sideAt(wide, W);
  return { x: s.x + (VIEW.x + TAPS[i].x * VIEW.w - 437) * s.k, y: s.y + (VIEW.y + TAPS[i].y * VIEW.h - 201) * s.k };
};

const Story: React.FC<SceneProps> = (p) => {
  const { t, W, H, wide } = p;
  const h = headAt(wide, W);
  const ph = phoneAt(t, wide, W);
  const at = { x: ph.x, y: ph.y };
  const small = wide ? h.size : 74;
  const fields = [
    { at: T.chat.approve.lift - 0.2, a: "#45bdf7", b: "#156fe6" },
    { at: T.chat.steer.lift - 0.2, a: "#f77fc0", b: "#cf3f98" },
    { at: T.check.start, a: "#1fc98a", b: "#0b8a5e" },
    { at: T.mac.start, a: "#ffab45", b: "#e0690f" },
  ];
  return (
    <AbsoluteFill>
      <Field from="#7f60ff" to="#5b38ef" />
      {fields.map((f) => <CircleIn key={f.at} t={t} start={f.at} dur={0.85} at={at} w={W} h={H} lead={C.lilac}><Field from={f.a} to={f.b} /></CircleIn>)}
      <RollHead t={t} fixed="Start it" words={[{ at: T.start + 0.26, text: "in the cloud" }, { at: T.home.pick + 0.02, text: "on your Mac" }]} outAt={T.home.send + 0.02} W={W} cy={h.cy} size={wide ? 100 : 86} />
      <RollHead t={t} fixed="Same chat on" words={[{ at: T.same.mac, text: "your Mac" }, { at: T.same.web, text: "the web" }, { at: T.same.phone + 0.06, text: "your iPhone" }]} outAt={T.chat.answer.lift - 0.24} W={W} cy={h.cy} size={wide ? 100 : 82} />
      <RollFirst t={t} words={[{ at: T.chat.answer.lift + 0.02, text: "Answer" }, { at: T.chat.approve.lift - 0.14, text: "Approve" }, { at: T.chat.steer.lift - 0.14, text: "Steer" }]} fixed="from anywhere" outAt={T.check.start - 0.2} W={W} cy={h.cy} size={wide ? 100 : 82} />
      <Head t={t} {...h} lines={["Check every change"]} inAt={T.check.start + 0.12} outAt={T.mac.start - 0.16} dot="#fff" />
      <Head t={t} {...h} lines={["Even control your Mac"]} inAt={T.mac.start + 0.14} size={small} dot="#fff" />
      {t >= T.mac.start ? <MacBehind {...p} /> : null}
      <AppFrame {...p} />
      <ThePhone {...p} />
      <Lifted {...p} />
      <Fingers {...p} />
    </AbsoluteFill>
  );
};

// ── The window: the prompt box, then the chat on the Mac and on the web ──

/** The part of the home page in the window, and the window on the stage. The window grows when the list opens. */
const homeView = (t: number, wide: boolean, W: number) => {
  const p = tw(t, T.home.menu - 0.2, T.home.menu + 0.34, ease.inOut);
  const z = wide ? mix(2.4, 2, p) : mix(1.7, 1.667, p);
  const top = 84;
  const rows = mix(248, 416, p);
  const w = Math.round(600 * z);
  const h = Math.round(rows * z);
  return { view: { x: Math.round((W - w) / 2), y: Math.round(MID - h / 2), w, h }, z, top };
};
const centred = (W: number, w: number, h: number, cy = MID): View => ({ x: Math.round((W - w) / 2), y: Math.round(cy - h / 2), w, h });
const lerpView = (a: View, b: View, p: number): View => ({ x: mix(a.x, b.x, p), y: mix(a.y, b.y, p), w: mix(a.w, b.w, p), h: mix(a.h, b.h, p) });

const AppFrame: React.FC<SceneProps> = ({ t, W, H, wide }) => {
  const out = wide ? T.check.start : T.chat.answer.lift - 0.12;
  if (t > out + 0.6) return null;
  const home = homeView(t, wide, W);
  const page = 545;
  const big = wide ? 1160 : 1000;
  const mac = centred(W, big, Math.round((page * big) / 800));
  const web = centred(W, big, Math.round(((page + BAR) * big) / 800));
  const sideW = wide ? 1040 : 624;
  const side: View = { x: wide ? 76 : 34, y: Math.round(MID - ((page + BAR) * sideW) / 1600), w: sideW, h: Math.round(((page + BAR) * sideW) / 800) };
  const toChat = tw(t, T.home.send + 0.06, T.home.send + 0.5, ease.inOut);
  const bar = tw(t, T.same.web - 0.02, T.same.web + 0.44, ease.inOut);
  const aside = tw(t, T.same.phone - 0.02, T.same.phone + 0.62, ease.inOut);
  let v = lerpView(home.view, mac, toChat);
  v = lerpView(v, web, bar);
  v = lerpView(v, side, aside);
  const rise = (1 - tw(t, T.start + 0.1, T.start + 0.75, ease.out)) * 260;
  const gone = tw(t, out, out + 0.5, ease.in);
  const z = v.w / 800;
  const k = T.home;
  const chip = (p: Pt): Pt => ({ x: home.view.x + p.x * home.z, y: home.view.y + (p.y - home.top) * home.z });
  const cur = pointer(t, [
    { t: 0, at: { x: W / 2 + (wide ? 330 : 200), y: H - 40 } },
    { t: k.menu - 0.08, at: chip(HOME.chip), dur: 0.62 },
    { t: k.pick - 0.1, at: chip(HOME.mac), dur: 0.44 },
    { t: k.send - 0.08, at: chip(HOME.send), dur: 0.46 },
  ]);
  const show = tw(t, k.menu - 0.72, k.menu - 0.54) * (1 - tw(t, k.send + 0.14, k.send + 0.28));
  const click = [k.menu, k.pick, k.send].filter((x) => t >= x - 0.02).pop();
  return (
    <>
      <div style={{ position: "absolute", inset: 0, transform: gone > 0 ? `translateX(${-gone * (v.x + v.w + 120)}px)` : undefined }}>
        <AppWindow view={v} dy={rise}>
          {toChat > 0 ? <div style={{ position: "absolute", left: 0, top: 0, transformOrigin: "0 0", transform: `scale(${z})` }}><Density.Provider value={z}><WebChat t={t} k={T.chat} h={v.h / z} bar={bar} /></Density.Provider></div> : null}
          {toChat < 1 ? <div style={{ position: "absolute", left: 0, top: 0, width: v.w, height: v.h, opacity: 1 - tw(toChat, 0.1, 0.75, ease.soft), background: "#0f0e1a" }}><div style={{ position: "absolute", left: 0, top: 0, transformOrigin: "0 0", transform: `scale(${v.w / 600}) translateY(${-home.top}px)` }}><Density.Provider value={v.w / 600}><HomePage t={t} k={k} /></Density.Provider></div></div> : null}
        </AppWindow>
      </div>
      {show > 0 ? <div style={{ opacity: show }}><Cursor x={cur.x} y={cur.y} size={44} clickAge={click === undefined ? null : ((t - click) * 60) / 1.9} ring="#ffffff" /></div> : null}
    </>
  );
};

// ── The phone ──

const ThePhone: React.FC<SceneProps> = ({ t, W, wide }) => {
  if (t < T.same.phone) return null;
  const p = phoneAt(t, wide, W);
  const s = p.h / 874;
  const w = 402 * s;
  // At rest, the phone is on whole pixels.
  const next = phoneAt(t + 1 / 60, wide, W);
  const still = Math.abs(next.x - p.x) + Math.abs(next.y - p.y) + Math.abs(next.h - p.h) < 0.02;
  const live = tw(t, T.mac.start + 0.2, T.mac.start + 0.56, ease.soft);
  const dim = Math.max(...[T.chat.answer, T.chat.approve, T.chat.steer].map((x) => tw(t, x.lift, x.lift + 0.3, ease.soft) * (1 - tw(t, x.tap + 0.1, x.tap + 0.45, ease.soft))), tw(t, T.check.lift, T.check.lift + 0.3, ease.soft) * (1 - tw(t, T.check.back, T.check.back + 0.3, ease.soft)));
  return (
    <div style={{ position: "absolute", left: 0, top: 0, width: w, height: p.h, transform: `translate(${still ? Math.round(p.x - w / 2) : p.x - w / 2}px,${still ? Math.round(p.y - p.h / 2) : p.y - p.h / 2}px) rotate(${-90 * p.turn}deg)` }}>
      <Phone h={p.h}>
        <PhoneScreen k={s}>
          {live < 1 ? <PhoneChat t={t} k={T.chat} /> : null}
          {live < 1 ? <FilesSheet t={t} at={T.check.sheet} diff={T.check.diff} /> : null}
          {dim > 0 ? <div style={{ position: "absolute", inset: 0, background: "#000", opacity: dim * 0.42 }} /> : null}
        </PhoneScreen>
        {live > 0 ? (
          <div style={{ position: "absolute", left: w / 2 - p.h / 2, top: p.h / 2 - w / 2, width: p.h, height: w, background: "#000", opacity: live, transform: "rotate(90deg)" }}>
            <div style={{ position: "absolute", left: 0, top: 0, width: 874, height: 402, transformOrigin: "0 0", transform: `scale(${s})` }}><Density.Provider value={s}><Shot n="live-bar" /></Density.Provider></div>
            <div style={{ position: "absolute", left: VIEW.x * s, top: VIEW.y * s, width: VIEW.w * s, height: VIEW.h * s, overflow: "hidden" }}><LivePond t={t} w={VIEW.w * sideAt(wide, W).k} h={VIEW.h * sideAt(wide, W).k} z={s / sideAt(wide, W).k} /></div>
          </div>
        ) : null}
      </Phone>
    </div>
  );
};

const WARM = 5;
const LivePond: React.FC<{ t: number; w: number; h: number; z?: number }> = ({ t, w, h, z = 1 }) => {
  const step = (s: number) => Math.round((s - T.mac.start + WARM) * 60);
  return <Pond steps={step(t)} taps={T.mac.taps.map((s, i) => ({ step: step(s), ...TAPS[i] }))} w={w} h={h} style={z === 1 ? undefined : { transformOrigin: "0 0", transform: `scale(${z})` }} />;
};

const MacBehind: React.FC<SceneProps> = ({ t, W, H, wide }) => {
  const m = macAt(wide, W);
  const p = tw(t, T.mac.start + 0.16, T.mac.start + 0.95, ease.out);
  return <div style={{ position: "absolute", left: m.x, top: m.y, transform: p < 1 ? `translateY(${(1 - p) * (H - m.y + 40)}px)` : undefined }}><Mac w={m.w} h={m.h}><LivePond t={t} w={m.w} h={m.h} /></Mac></div>;
};

// ── The parts that come forward out of the phone ──

type Lift = { from: number; tap: number; back: number; n: { x: number; y: number; r: number }; w: number; h: number; s: number; cy: number };
const lifts = (wide: boolean) => {
  const s = wide ? 1.86 : 2.42;
  const box = (n: keyof typeof CARDS, tap: number, from: number): Lift => ({ from, tap, back: tap + 0.14, n: CARDS[n], w: cut(CARDS[n].n).w, h: cut(CARDS[n].n).h, s: n === "steer" ? s * 1.04 : s, cy: n === "steer" ? (wide ? 690 : 660) : MID });
  return { ask: box("ask", T.chat.answer.tap, T.chat.answer.lift), allow: box("allow", T.chat.approve.tap, T.chat.approve.lift), steer: box("steer", T.chat.steer.tap, T.chat.steer.lift) };
};
/** Where a lifted part is: its top left and its scale. */
const liftAt = (t: number, l: Lift, wide: boolean, W: number) => {
  const ph = phoneAt(t, wide, W);
  const s0 = ph.h / 874;
  const p = tw(t, l.from, l.from + 0.5, ease.inOut);
  const q = tw(t, l.back, l.back + 0.36, ease.inOut);
  const k = p * (1 - q);
  const s = mix(s0, l.s, k);
  const a = { x: ph.x - 201 * s0 + (l.n.x + l.w / 2) * s0, y: ph.y - ph.h / 2 + (l.n.y + l.h / 2) * s0 };
  return { x: mix(a.x, ph.x, k) - (l.w * s) / 2, y: mix(a.y, l.cy, k) - (l.h * s) / 2, s, k, o: 1 - tw(t, l.back + 0.16, l.back + 0.36, ease.soft), r: l.n.r };
};

const Lifted: React.FC<SceneProps> = ({ t, W, wide }) => {
  const L = lifts(wide);
  const box = (l: Lift, child: React.ReactNode) => {
    if (t < l.from || t > l.back + 0.36) return null;
    const v = liftAt(t, l, wide, W);
    return (
      <div style={{ position: "absolute", left: 0, top: 0, width: l.w, height: l.h, transformOrigin: "0 0", transform: v.k >= 1 ? `translate(${Math.round(v.x)}px,${Math.round(v.y)}px) scale(${v.s})` : `translate(${v.x}px,${v.y}px) scale(${v.s})`, opacity: v.o, borderRadius: v.r, overflow: "hidden", background: "#1b1830", boxShadow: `0 ${30 * v.k}px ${60 * v.k}px -${12 * v.k}px rgba(6,1,30,${0.85 * v.k}), 0 0 0 ${0.8 * v.k}px rgba(255,255,255,0.28)` }}><Density.Provider value={v.s}>{child}</Density.Provider></div>
    );
  };
  const press = (tap: number) => (t >= tap && t < tap + 0.3 ? 1 : 0);
  const d = T.check;
  const p = tw(t, d.lift, d.lift + 0.5, ease.inOut) * (1 - tw(t, d.back, d.back + 0.34, ease.inOut));
  const ph = phoneAt(t, wide, W);
  const s0 = ph.h / 874;
  const line = cut("p-lines");
  const s = mix(s0, wide ? 3.1 : 2.56, p);
  const from = { x: ph.x - 201 * s0 + (DIFF.lines.x + line.w / 2) * s0, y: ph.y - ph.h / 2 + (DIFF.lines.y + line.h / 2) * s0 };
  return (
    <>
      {box(L.ask, <><Shot n="p-card-q" />{press(T.chat.answer.tap) ? <div style={{ position: "absolute", left: 11.5, top: 61, width: 347, height: 61.5, borderRadius: 14, background: "rgba(109,74,255,0.2)", boxShadow: "inset 0 0 0 2.6px #6d4aff" }} /> : null}</>)}
      {box(L.allow, <><Shot n="p-card-a" />{press(T.chat.approve.tap) ? <div style={{ position: "absolute", left: 12, top: 231, width: 76, height: 44, borderRadius: 10, background: "rgba(255,255,255,0.28)" }} /> : null}</>)}
      {box(L.steer, <SteerBox t={t} k={T.chat.steer} />)}
      {t >= d.lift && t < d.back + 0.36 ? (
        <div style={{ position: "absolute", left: 0, top: 0, width: line.w, height: line.h, transformOrigin: "0 0", transform: `translate(${p === 1 ? Math.round(W / 2 - (line.w * s) / 2) : mix(from.x, W / 2, p) - (line.w * s) / 2}px,${p === 1 ? Math.round(MID - (line.h * s) / 2) : mix(from.y, MID, p) - (line.h * s) / 2}px) scale(${s})`, borderRadius: 7 * p, overflow: "hidden", background: "#0c0b10", boxShadow: `0 ${16 * p}px ${34 * p}px -${6 * p}px rgba(0,14,8,${0.9 * p}), 0 0 0 ${0.8 * p}px rgba(255,255,255,0.3)` }}><Density.Provider value={s}><Shot n="p-lines" /></Density.Provider></div>
      ) : null}
    </>
  );
};

const Fingers: React.FC<SceneProps> = ({ t, W, wide }) => {
  const L = lifts(wide);
  const on = (l: Lift, spot: Pt): Pt => {
    const v = liftAt(l.from + 0.6, l, wide, W);
    return { x: v.x + spot.x * v.s, y: v.y + spot.y * v.s };
  };
  const ph = phoneAt(T.check.diff, wide, W);
  const s0 = ph.h / 874;
  const touches: Array<{ at: number; p: Pt; size?: number; hold?: number }> = [
    { at: T.chat.answer.tap, p: on(L.ask, SPOT.ask) },
    { at: T.chat.approve.tap, p: on(L.allow, SPOT.allow) },
    { at: T.chat.steer.tap, p: on(L.steer, SPOT.steer) },
    { at: T.check.diff, p: { x: ph.x + (DIFF.button.x - 201) * s0, y: ph.y - ph.h / 2 + DIFF.button.y * s0 }, size: 62 },
    ...T.mac.taps.map((at, i) => ({ at, p: pondTouch(wide, W, i), size: 66, hold: 0.3 })),
  ];
  return <>{touches.map((x) => <Touch key={x.at} t={t} at={x.at} x={x.p.x} y={x.p.y} size={x.size} hold={x.hold} />)}</>;
};
