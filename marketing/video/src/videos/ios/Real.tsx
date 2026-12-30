import React from "react";
import { AbsoluteFill, Freeze, Img, OffthreadVideo, Sequence, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import { ease } from "../../kit/timing";
import { mix, tw, type Pt } from "./base";

/**
 * The real DAEX web app: stills and recordings of one real run on a DAEX Cloud
 * Mac (README, "The real footage"). Positions are the app's own CSS pixels in a
 * 1280 x 720 window; the stills are three times that. The app's top bar (40 px)
 * is not in the home stills. Removed from the stills: the activity card, the
 * import banner, the project tab, the account and all counts.
 */
const src = (name: string) => staticFile(`ios/real/${name}`);
export const TOP = 40;

export type Cam = { x: number; y: number; z: number };
export type View = { x: number; y: number; w: number; h: number };
/** From a point in the app to the stage. */
export const onStage = (v: View, c: Cam, p: Pt): Pt => ({ x: v.x + (p.x - c.x) * c.z, y: v.y + (p.y - c.y) * c.z });

export type Rect = { x: number; y: number; w: number; h: number };
/** One stop of the camera: the part of the app that shows (`app`, CSS pixels), and the window on the stage that shows it. Both have the same shape. */
export type Stop = { t: number; dur?: number; app: Rect; box: Rect };

/**
 * The window and the camera at `t`. Each stop frames complete parts of the app,
 * so an edge of the window never cuts a component. The zoom changes by ratio and
 * the centre follows it, so one move has one speed. A stop is on whole pixels: on a
 * part of a pixel, Chrome draws small text a little different from frame to frame.
 */
export const frameAt = (t: number, stops: Stop[]): { view: View; cam: Cam } => {
  const read = (s: Stop) => {
    const z = s.box.w / s.app.w;
    return { z, x: (Math.round(s.app.x * z) + s.box.w / 2) / z, y: (Math.round(s.app.y * z) + s.box.h / 2) / z, box: s.box };
  };
  let c = read(stops[0]);
  for (let i = 1; i < stops.length; i++) {
    const { t: start, dur = 0.8 } = stops[i];
    const p = tw(t, start, start + dur, ease.inOut);
    if (p <= 0) break;
    const n = read(stops[i]);
    const z = c.z * (n.z / c.z) ** p;
    const q = Math.abs(n.z / c.z - 1) < 0.02 ? p : (1 - c.z / z) / (1 - c.z / n.z);
    c = { z, x: mix(c.x, n.x, q), y: mix(c.y, n.y, q), box: { x: mix(c.box.x, n.box.x, p), y: mix(c.box.y, n.box.y, p), w: mix(c.box.w, n.box.w, p), h: mix(c.box.h, n.box.h, p) } };
  }
  return { view: c.box, cam: { z: c.z, x: c.x - c.box.w / 2 / c.z, y: c.y - c.box.h / 2 / c.z } };
};

/** Where the window stands: its size, centred, with its top or its middle at `y`. */
export const box = (W: number, w: number, h: number, y: number): Rect => ({ x: Math.round((W - w) / 2), y, w, h });
/** A part of the app with the shape of `b`, at `z` times the app's own size. */
export const part = (b: Rect, z: number, x: number, y: number): Rect => ({ x: x - b.w / z / 2, y, w: b.w / z, h: b.h / z });

/** The app in a window. */
export const AppWindow: React.FC<{ view: View; dy?: number; children: React.ReactNode }> = ({ view, dy = 0, children }) => (
  <div style={{ position: "absolute", left: 0, top: 0, width: view.w, height: view.h, borderRadius: 30, overflow: "hidden", background: "#0f0f11", transform: `translate(${view.x}px,${view.y + dy}px)`, boxShadow: "0 60px 130px -40px rgba(10,2,48,0.85), 0 0 0 1.5px rgba(255,255,255,0.18)", isolation: "isolate" }}>{children}</div>
);
/** A page of the app behind the window, 1280 x 720. */
export const Page: React.FC<{ cam: Cam; o?: number; children: React.ReactNode }> = ({ cam, o = 1, children }) =>
  o <= 0 ? null : <div style={{ position: "absolute", left: 0, top: 0, width: 1280, height: 720, opacity: o, transformOrigin: "0 0", transform: `translate(${-cam.x * cam.z}px,${-cam.y * cam.z}px) scale(${cam.z})` }}>{children}</div>;

const Layer: React.FC<{ name: string; x: number; y: number; w: number; o?: number; pop?: number; origin?: string; shadow?: number }> = ({ name, x, y, w, o = 1, pop = 1, origin = "50% 0%", shadow }) =>
  o <= 0 ? null : (
    <Img src={src(name)} style={{ position: "absolute", left: x, top: y, width: w, display: "block", opacity: o, transform: pop < 1 ? `translateY(${(1 - pop) * -10}px) scale(${mix(0.96, 1, pop)})` : undefined, transformOrigin: origin, borderRadius: shadow, boxShadow: shadow ? "0 24px 60px rgba(4,2,14,0.7)" : undefined }} />
  );

/** The model list, from its top to its last free model. */
const Picker: React.FC<{ name: string; p: number }> = ({ name, p }) =>
  p <= 0 ? null : (
    <div style={{ position: "absolute", left: 394, top: 308, width: 506, height: 360, borderRadius: "14px 14px 20px 20px", overflow: "hidden", opacity: p, transform: p < 1 ? `translateY(${(1 - p) * -10}px) scale(${mix(0.96, 1, p)})` : undefined, transformOrigin: "12% 0%", boxShadow: "0 26px 60px rgba(4,2,14,0.75)" }}>
      <Img src={src(name)} style={{ display: "block", width: 506 }} />
      <div style={{ position: "absolute", inset: 0, borderRadius: "14px 14px 20px 20px", boxShadow: "inset 0 -1px 0 rgba(255,255,255,0.13), inset 1px 0 0 rgba(255,255,255,0.09), inset -1px 0 0 rgba(255,255,255,0.09)" }} />
    </div>
  );

// ── The home page: the prompt, the model, the computer ──

export const HOME = {
  model: { x: 461, y: 287 },
  sol: { x: 560, y: 623 },
  computer: { x: 781, y: 327 },
  mac: { x: 1026, y: 398 },
  send: { x: 947, y: 287 },
};
export type HomeTimes = { type: number; typeDur: number; picker: number; pick: number; menu: number; mac: number; send: number };
const STEPS = 18;

export const HomePage: React.FC<{ t: number; k: HomeTimes }> = ({ t, k }) => {
  const step = Math.min(STEPS, Math.max(0, Math.floor(((t - k.type) / k.typeDur) * STEPS)));
  const picked = t >= k.pick + 0.06;
  const picker = tw(t, k.picker, k.picker + 0.22) * (1 - tw(t, k.pick + 0.05, k.pick + 0.17));
  const hover = t >= k.pick - 0.16;
  const menu = tw(t, k.menu, k.menu + 0.22) * (1 - tw(t, k.send - 0.42, k.send - 0.3));
  const menuOpen = t >= k.menu + 0.02 && t < k.send - 0.36;
  const mac = t >= k.mac + 0.03;
  return (
    <>
      <Img src={src(picked ? "picked-clean.jpg" : "home-clean.jpg")} style={{ position: "absolute", left: 0, top: TOP, width: 1280, display: "block" }} />
      {step < STEPS ? <div style={{ position: "absolute", left: 290, top: 232, width: 280, height: 24, backgroundImage: `url(${src("typing.jpg")})`, backgroundSize: "280px 456px", backgroundPosition: `0 ${-24 * step}px` }} /> : null}
      <Picker name={hover ? "picker-hover-short.png" : "picker-short.png"} p={picker} />
      {menuOpen ? <Layer name={mac ? "chips-mac-open.jpg" : "chips-linux-open.jpg"} x={560} y={309} w={400} /> : mac ? <Layer name="chips-mac.jpg" x={560} y={309} w={400} /> : null}
      <Layer name={mac ? "menu-mac.png" : t >= k.mac - 0.14 ? "menu-hover.png" : "menu-linux.png"} x={2147 / 3} y={1040 / 3} w={374} o={menu} pop={menu} origin="20% 0%" shadow={18} />
    </>
  );
};

// ── The work page: the chat, and the cloud Mac beside it ──

/** The Mac's screen in the app: 1440 x 900 points. */
export const MAC = { x: 1767 / 3, y: 560 / 3, w: 1971 / 3, h: 1230 / 3, k: 1971 / 3 / 1440 };
export const macPt = (p: Pt): Pt => ({ x: MAC.x + p.x * MAC.k, y: MAC.y + p.y * MAC.k });
/** The simulator's phone screen on the Mac. */
export const SIM = { x: 1068, y: 145, w: 312, h: 680 };

/** The prompt box and the space around it, at the bottom of the chat. */
const FOOT = 600;
/** `open` 0: only the chat. 1: the Mac beside it shows too. `bottom`: where the window ends, because the prompt box stays at the bottom of the window. */
export const WorkPage: React.FC<{ t: number; macFrom: number; chat: number[]; open: number; bottom: number }> = ({ t, macFrom, chat, open, bottom }) => {
  const { fps } = useVideoConfig();
  const i = chat.reduce((n, at, j) => (t >= at ? j : n), 0);
  const p = tw(t, chat[i], chat[i] + 0.22);
  return (
    <>
      <Img src={src("work-clean.jpg")} style={{ position: "absolute", left: 0, top: 0, width: 1280, display: "block" }} />
      {[16, 33, 50].map((x, n) => <div key={x} style={{ position: "absolute", left: x, top: 11.5, width: 11.5, height: 11.5, borderRadius: 6, background: ["#ff5f57", "#febc2e", "#28c840"][n] }} />)}
      {i > 0 && p < 1 ? <Img src={src(`chat-${i - 1}.jpg`)} style={{ position: "absolute", left: 0, top: 67, width: 575 }} /> : null}
      <Img src={src(`chat-${i}.jpg`)} style={{ position: "absolute", left: 0, top: 67, width: 575, opacity: i === 0 ? 1 : p }} />
      {bottom < 720 ? <div style={{ position: "absolute", left: 0, top: FOOT, width: 575, height: 720 - FOOT, background: "#0f0f11" }} /> : null}
      <div style={{ position: "absolute", left: 0, top: 0, width: 575, height: 720 - FOOT, overflow: "hidden", transform: `translateY(${FOOT + bottom - 720}px)` }}><Img src={src("work-clean.jpg")} style={{ position: "absolute", left: 0, top: -FOOT, width: 1280, display: "block" }} /></div>
      <div style={{ position: "absolute", left: MAC.x, top: MAC.y, width: MAC.w, height: MAC.h, overflow: "hidden" }}>
        <Sequence from={Math.round(macFrom * fps)} layout="none">
          <OffthreadVideo src={src("mac.mp4")} muted style={{ position: "absolute", left: 0, top: 0, width: MAC.w, height: MAC.h }} />
        </Sequence>
      </div>
      {open < 1 ? <div style={{ position: "absolute", left: 576, top: 0, width: 704, height: 720, background: "#0f0f11", opacity: 1 - open }} /> : null}
    </>
  );
};

/** The app in the phone, recorded at the phone's own resolution. Before `from`, its first frame shows. */
export const PhoneClip: React.FC<{ from: number; name?: string }> = ({ from, name = "phone.mp4" }) => {
  const early = useCurrentFrame() < from;
  return (
    <AbsoluteFill>
      <Freeze frame={from} active={early}>
        <Sequence from={from} layout="none">
          <OffthreadVideo src={src(name)} muted style={{ position: "absolute", inset: 0, width: "100%", height: "100%", display: "block" }} />
        </Sequence>
      </Freeze>
    </AbsoluteFill>
  );
};
export const ADD_BUTTON = { x: 201, y: 795 };

// ── The TestFlight card ──

export const CARD = { w: 520, h: 244 };
export const CARD_ROW: Pt = { x: 300, y: 112 };
export const CARD_SEND: Pt = { x: 312, y: 201 };

/** The card's own rows and buttons, only the cloud row. Its button is live here; in the test it was off, since the demo app has no App Store page. */
export const ShipCard: React.FC<{ t: number; pickAt: number; sendAt: number }> = ({ t, pickAt, sendAt }) => {
  const sel = tw(t, pickAt, pickAt + 0.14);
  const press = t >= sendAt && t < sendAt + 0.13 ? 0.97 : 1;
  const hot = tw(t, pickAt + 0.04, pickAt + 0.22);
  return (
    <div style={{ position: "relative", width: CARD.w, height: CARD.h, borderRadius: 26, background: "rgb(23,21,30)", overflow: "hidden", boxShadow: "inset 0 0 0 1px rgb(49,47,55)" }}>
      <Img src={src("ship-title.jpg")} style={{ position: "absolute", left: 18, top: 21, width: 160 }} />
      <div style={{ position: "absolute", left: 20, top: 54, width: 480, height: 100, borderRadius: 18, overflow: "hidden" }}>
        <Img src={src("ship-row.jpg")} style={{ position: "absolute", left: 0, top: 0, width: 480 }} />
        <div style={{ position: "absolute", inset: 0, background: "rgba(124,92,255,0.13)", opacity: sel }} />
        <div style={{ position: "absolute", left: 440, top: 64.3, width: 23.4, height: 23.4, borderRadius: 12, overflow: "hidden", opacity: sel }}><Img src={src("ship-radio.jpg")} style={{ width: 23.4, display: "block" }} /></div>
        <div style={{ position: "absolute", inset: 0, borderRadius: 18, boxShadow: `inset 0 0 0 1px rgb(${mix(49, 104, sel)},${mix(47, 86, sel)},${mix(55, 190, sel)})` }} />
      </div>
      <div style={{ position: "absolute", left: 19.4, top: 179.4, width: 97.3, height: 43.3, borderRadius: 22, overflow: "hidden" }}><Img src={src("ship-not-now.jpg")} style={{ width: 97.3, display: "block" }} /></div>
      <div style={{ position: "absolute", left: 124.6, top: 180, width: 375, height: 42, borderRadius: 21, display: "grid", placeItems: "center", transform: `scale(${press})`, background: "#6d4aff", opacity: mix(0.36, 1, hot), boxShadow: `0 12px 30px -10px rgba(109,74,255,${0.9 * hot})` }} />
      <div style={{ position: "absolute", left: 124.6, top: 180, width: 375, height: 42, display: "grid", placeItems: "center", transform: `scale(${press})`, fontSize: 14.6, fontWeight: 620, letterSpacing: "0.002em", color: `rgba(255,255,255,${mix(0.62, 1, hot)})` }}>Send to TestFlight</div>
    </div>
  );
};

export const Bubble: React.FC<{ w: number }> = ({ w }) => <Img src={src("bubble.png")} style={{ display: "block", width: w }} />;
