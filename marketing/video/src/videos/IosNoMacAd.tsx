import React from "react";
import { AbsoluteFill, Img, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import { Cursor } from "../kit/Cursor";
import { FONT } from "../kit/brand";
import { ease } from "../kit/timing";
import { AppIcon, C, CircleIn, clamp, CloudLogo, DOT, DOT_GAP, Head, HEAD_TRACK, HEAD_WEIGHT, mix, Ph, pointer, spr, SUB, TestFlightIcon, textW, tw, type Pt } from "./ios/base";
import { EndCard, Field, useFontsReady } from "./ios/End";
import { Hook } from "./ios/Hook";
import { Phone, SCREEN } from "./ios/Phone";
import { ADD_BUTTON, AppWindow, box, Bubble, CARD, CARD_ROW, CARD_SEND, frameAt, HOME, HomePage, MAC, macPt, onStage, Page, part, PhoneClip, ShipCard, SIM, WorkPage, type Rect } from "./ios/Real";

/**
 * "Build and ship iOS apps without a Mac". The opening and the result after
 * "Send to TestFlight" are drawn. Everything between is the real DAEX app: a
 * free model that writes a real app, Xcode on a DAEX Cloud Mac that builds it,
 * and that app in the iPhone simulator. All times are seconds. 60 fps, 16:9 and 1:1.
 */
const T = {
  hit: 0.32,
  push: 2.2,
  home: { type: 2.8, typeDur: 1.05, picker: 4.3, pick: 5.5, menu: 6.25, mac: 7.05, send: 8.2 },
  work: 8.34,
  chat: [8.34, 9.0, 9.45, 9.9, 10.35],
  open: 11.0,
  toMac: 12.55,
  lift: 16.35,
  taps: [17.35, 18.2, 19.05],
  wave: 20.0,
  ship: { bubble: 20.62, card: 20.98, row: 22.1, send: 22.9 },
  done: 23.1,
  end: 25.0,
};
/** The recorded phone fades in over the phone on the Mac's screen, before it leaves. */
const HAND = 0.2;
/** `mac.mp4` starts here. In it, Run is pressed at 3.05 s and the app opens at 4.6 s. */
const MAC_FROM = T.open - 0.2;
export const IOS_NO_MAC_SECONDS = 28.4;

type SceneProps = { t: number; W: number; H: number; wide: boolean };

export const IosNoMacAd: React.FC = () => {
  const ready = useFontsReady();
  const frame = useCurrentFrame();
  const { fps, width: W, height: H } = useVideoConfig();
  if (!ready) return null;
  const t = frame / fps;
  const wide = W > H;
  const p = { t, W, H, wide };
  return (
    <AbsoluteFill style={{ background: "#5b38ef", WebkitFontSmoothing: "antialiased" }}>
      {t < T.lift + 0.9 ? <Field from="#7f60ff" to="#5b38ef" /> : null}
      {t < T.push + 0.7 ? <Hook {...p} hitAt={T.hit} outAt={T.push} /> : null}
      {t >= T.push && t < T.lift + 0.9 ? <AppScene {...p} /> : null}
      {t >= T.lift - HAND && t < T.wave + 1.2 ? <PhoneScene {...p} /> : null}
      {t >= T.wave ? <ShipScene {...p} /> : null}
      {t >= T.end ? <EndScene {...p} /> : null}
    </AbsoluteFill>
  );
};

// ── 1. The app: the prompt, a free model, a cloud Mac, then the code and the build ──

const frames = (wide: boolean) => {
  const W = wide ? 1920 : 1080;
  const type = wide ? box(W, 1640, 856, 188) : box(W, 1000, 590, 330);
  const list = wide ? type : box(W, 1000, 640, 305);
  const chat = wide ? box(W, 899, 856, 188) : box(W, 866, 825, 226);
  const all = wide ? box(W, 1522, 856, 188) : box(W, 1000, 562, 350);
  const mac = wide ? box(W, 1371, 856, 188) : box(W, 1000, 624, 322);
  return {
    type: { box: type, app: part(type, wide ? 2 : 1.3, 640, 43) },
    list: { box: list, app: part(list, wide ? 1.76 : 1.3, 640, 206) },
    menu: { box: type, app: part(type, wide ? 1.9 : 1.2, 686, wide ? 129 : 120) },
    chat: { box: chat, app: { x: 0, y: 35, w: 576, h: (576 * chat.h) / chat.w } },
    all: { box: all, app: { x: 0, y: 0, w: 1280, h: (1280 * all.h) / all.w } },
    mac: { box: mac, app: { x: MAC.x + 1, y: MAC.y + 0.5, w: MAC.w - 2, h: ((MAC.w - 2) * mac.h) / mac.w } },
  };
};

const homeAt = (t: number, wide: boolean) => {
  const f = frames(wide);
  const k = T.home;
  // The last move is only the window's: it closes to the chat's shape, and the page stays where it is.
  return frameAt(t, [{ t: 0, ...f.type }, { t: k.picker - 0.1, dur: 0.7, ...f.list }, { t: k.menu - 0.5, dur: 0.75, ...f.menu }, { t: T.work - 0.04, dur: 0.6, box: f.chat.box, app: part(f.chat.box, f.menu.box.w / f.menu.app.w, 640, 129) }]);
};
const workAt = (t: number, wide: boolean) => {
  const f = frames(wide);
  return frameAt(t, [{ t: 0, ...f.chat }, { t: T.open, dur: 0.9, ...f.all }, { t: T.toMac, dur: 0.95, ...f.mac }]);
};

/** Small round logo tiles inside a headline. */
const OsMark: React.FC<{ name: string; size: number; p: number }> = ({ name, size, p }) => (
  <span style={{ width: size, height: size, borderRadius: size * 0.26, background: "#14101f", display: "inline-grid", placeItems: "center", transform: `scale(${p})`, boxShadow: "inset 0 0 0 1.5px rgba(255,255,255,0.16)" }}>
    <Img src={staticFile(`os/${name}.svg`)} style={{ width: size * 0.58, height: size * 0.58, filter: "brightness(0) invert(1)" }} />
  </span>
);

const WhereHead: React.FC<{ t: number; inAt: number; outAt: number; W: number; cy: number; wide: boolean }> = ({ t, inAt, outAt, W, cy, wide }) => {
  if (t < inAt || t > outAt + 0.4) return null;
  const size = wide ? 74 : 60;
  const q = tw(t, outAt, outAt + 0.26, ease.in);
  const word = (i: number) => (1 - tw(t, inAt + i * 0.045, inAt + i * 0.045 + 0.55, ease.out)) * 1.15 - q * 1.15;
  const lh = size * 1.3;
  const W1 = ({ i, children }: { i: number; children: React.ReactNode }) => (
    <span style={{ display: "inline-flex", height: lh, overflow: "hidden" }}><span style={{ display: "inline-flex", alignItems: "center", gap: size * 0.2, transform: `translateY(${word(i) * lh}px)` }}>{children}</span></span>
  );
  const mark = (i: number) => spr(t - inAt - 0.14 - i * 0.08, 2.4, 0.6);
  const own = <><W1 i={0}>Your own</W1><W1 i={1}><OsMark name="windows" size={size * 1.04} p={mark(0)} /><OsMark name="linux" size={size * 1.04} p={mark(1)} /></W1></>;
  const cloud = <><W1 i={2}>or a free cloud</W1><W1 i={3}><OsMark name="apple" size={size * 1.04} p={mark(2)} />Mac</W1></>;
  const row: React.CSSProperties = { display: "flex", justifyContent: "center", alignItems: "center", gap: size * 0.24 };
  return (
    <div style={{ position: "absolute", left: 0, width: W, top: cy, transform: "translateY(-50%)", fontFamily: FONT.sans, fontWeight: HEAD_WEIGHT, fontSize: size, letterSpacing: `${HEAD_TRACK}em`, color: "#fff", lineHeight: `${lh}px`, whiteSpace: "nowrap" }}>
      {wide ? <div style={row}>{own}{cloud}</div> : <><div style={row}>{own}</div><div style={row}>{cloud}</div></>}
    </div>
  );
};

const AppScene: React.FC<SceneProps> = ({ t, W, H, wide }) => {
  const k = T.home;
  const rise = tw(t, T.push + 0.02, T.push + 0.78, ease.inOut);
  const dy = (1 - rise) * (H - 110);
  const home = homeAt(t, wide);
  const work = workAt(t, wide);
  const homeOut = tw(t, T.work, T.work + 0.24, ease.inOut);
  const workIn = tw(t, T.work + 0.1, T.work + 0.36, ease.inOut);
  const v = t < T.work + 0.6 ? home.view : work.view;
  const at = pointer(t, [
    { t: 0, at: { x: 700, y: 405 } },
    { t: k.picker - 0.08, at: HOME.model, dur: 0.62 },
    { t: k.pick - 0.16, at: HOME.sol, dur: 0.6 },
    { t: k.menu - 0.1, at: HOME.computer, dur: 0.52 },
    { t: k.mac - 0.14, at: HOME.mac, dur: 0.46 },
    { t: k.send - 0.12, at: HOME.send, dur: 0.56 },
  ]);
  const click = [k.picker, k.pick, k.menu, k.mac, k.send].filter((x) => t >= x - 0.02).pop();
  const p = onStage(home.view, home.cam, at);
  const headY = wide ? 100 : 150;
  const big = wide ? 92 : 88;
  const cursor = tw(t, k.picker - 0.5, k.picker - 0.3) * (1 - tw(t, k.send + 0.12, k.send + 0.24));
  return (
    <AbsoluteFill style={{ isolation: "isolate" }}>
      <Head t={t} lines={["Pick a free model"]} inAt={T.push + 0.34} outAt={k.menu - 0.3} size={big} cx={W / 2} cy={headY} />
      <WhereHead t={t} inAt={k.menu - 0.02} outAt={T.work - 0.02} W={W} cy={headY} wide={wide} />
      <Head t={t} lines={["It writes the app"]} inAt={T.work + 0.24} outAt={T.toMac - 0.1} size={big} cx={W / 2} cy={headY} />
      <Head t={t} lines={wide ? ["And builds it on a real cloud Mac"] : ["And builds it", "on a real cloud Mac"]} inAt={T.toMac + 0.16} size={wide ? big : 80} cx={W / 2} cy={headY} />
      <AppWindow view={v} dy={dy}>
        <Page cam={home.cam} o={1 - homeOut}><HomePage t={t} k={k} /></Page>
        <Page cam={t < T.work + 0.6 ? { ...work.cam, x: 288 - v.w / 2 / work.cam.z } : work.cam} o={workIn}><WorkPage t={t} macFrom={MAC_FROM} chat={T.chat} bottom={t < T.toMac ? work.cam.y + work.view.h / work.cam.z : 720} open={tw(t, T.open + 0.1, T.open + 0.6, ease.inOut)} /></Page>
      </AppWindow>
      {cursor > 0 ? <div style={{ opacity: cursor }}><Cursor x={p.x} y={p.y} size={44} clickAge={click === undefined ? null : ((t - click) * 60) / 1.9} ring="#ffffff" /></div> : null}
    </AbsoluteFill>
  );
};

// ── 2. The iPhone: it leaves the Mac's screen, and the app runs ──

const PhoneScene: React.FC<SceneProps> = ({ t, W, H, wide }) => {
  const { fps } = useVideoConfig();
  const { view: v, cam } = workAt(99, wide);
  const mid = onStage(v, cam, macPt({ x: SIM.x + SIM.w / 2, y: SIM.y + SIM.h / 2 }));
  const h0 = SIM.h * MAC.k * cam.z;
  const go = tw(t, T.lift + 0.06, T.lift + 0.78, ease.inOut);
  const h1 = wide ? 940 : 800;
  const end: Pt = wide ? { x: 1392, y: H / 2 } : { x: W / 2, y: 640 };
  const s = mix(h0 / h1, 1, go);
  const c: Pt = { x: mix(mid.x, end.x, go), y: mix(mid.y, end.y, go) - Math.sin(Math.PI * go) * 26 };
  const kpt = h1 / SCREEN.h;
  const btn: Pt = { x: end.x + (ADD_BUTTON.x + 74 - SCREEN.w / 2) * kpt, y: end.y + (ADD_BUTTON.y + 4 - SCREEN.h / 2) * kpt };
  const at = pointer(t, [{ t: 0, at: { x: W * 0.98, y: H * 1.02 } }, { t: T.taps[0] - 0.1, at: btn, dur: 0.6 }]);
  const click = T.taps.filter((x) => t >= x - 0.02).pop();
  const headX = 112;
  const chip = spr(t - (T.lift + 0.78), 1.7, 0.75);
  return (
    <AbsoluteFill style={{ isolation: "isolate" }}>
      <CircleIn t={t} start={T.lift} dur={0.62} at={mid} w={W} h={H} lead={C.violet2}>
        <Field from="#35267a" to="#130e29" />
        <div style={{ position: "absolute", left: end.x, top: end.y }}>
          {[0, 1, 2].map((i) => {
            const r = (wide ? 330 : 300) + i * 140 + 40 * tw(t, T.taps[i], T.taps[i] + 0.5);
            return <div key={i} style={{ position: "absolute", left: -r, top: -r, width: r * 2, height: r * 2, borderRadius: "50%", background: "rgba(70,190,255,0.055)" }} />;
          })}
        </div>
      </CircleIn>
      {wide ? <Head t={t} lines={["Test it on", "a free cloud", "iPhone"]} inAt={T.lift + 0.42} size={132} cx={headX} cy={H / 2 - 46} align="left" /> : <Head t={t} lines={["Test it on a free cloud iPhone"]} inAt={T.lift + 0.42} size={71} cx={W / 2} cy={104} />}
      {wide ? (
        <div style={{ position: "absolute", left: headX + 4, top: H / 2 + 218, display: "flex", alignItems: "center", gap: 18, height: 74, padding: "0 32px 0 26px", borderRadius: 37, background: "rgba(124,92,255,0.24)", boxShadow: "inset 0 0 0 2px rgba(168,148,255,0.55)", fontFamily: FONT.sans, fontWeight: 600, fontSize: 32, letterSpacing: "-0.015em", color: "#fff", transform: `scale(${mix(0.6, 1, chip)})`, transformOrigin: "0% 50%", opacity: clamp(chip * 2) }}>
          <CloudLogo size={30} /> DAEX Cloud
        </div>
      ) : null}
      <div style={{ position: "absolute", left: 0, top: 0, transform: `translate(${c.x}px,${c.y}px) scale(${s})${go > 0 && go < 1 ? SUB : ""}`, opacity: tw(t, T.lift - HAND, T.lift, ease.inOut) }}>
        <div style={{ position: "absolute", left: (-SCREEN.w * kpt) / 2, top: -h1 / 2 }}><Phone h={h1}><PhoneClip from={Math.round((T.taps[0] - 1) * fps)} /></Phone></div>
      </div>
      <div style={{ opacity: tw(t, T.taps[0] - 0.62, T.taps[0] - 0.4) }}><Cursor x={at.x} y={at.y} size={46} clickAge={click === undefined ? null : ((t - click) * 60) / 1.9} ring="#ffffff" /></div>
    </AbsoluteFill>
  );
};

// ── 3. TestFlight: the app's water fills the frame, then the real card ──

const wavePath = (W: number, H: number, level: number, phase: number, amp: number) => {
  const top = H - (H + amp * 3.2) * level + amp * 1.6;
  let d = `M0 ${H}`;
  for (let x = 0; x <= W + 24; x += 24) {
    const turn = (x / W) * 2 * Math.PI;
    d += ` L${x} ${(top + amp * Math.sin(turn * 1.15 + phase) + amp * 0.4 * Math.sin(turn * 2.4 - phase * 1.3)).toFixed(1)}`;
  }
  return `${d} L${W + 24} ${H} Z`;
};

const ShipScene: React.FC<SceneProps> = ({ t, W, H, wide }) => {
  const k = T.ship;
  const rise = tw(t, T.wave, T.wave + 0.8, ease.inOut);
  const front = tw(t, T.wave - 0.001, T.wave + 0.7, ease.inOut);
  const phase = t * 3.1;
  const s = wide ? 2.34 : 1.84;
  const gone = tw(t, T.done, T.done + 0.3, ease.in);
  const cardIn = spr(t - k.card, 1.7, 0.8);
  const panelIn = spr(t - (T.wave + 0.42), 1.5, 0.84);
  const pad = wide ? 40 : 34;
  const bw = wide ? 720 : 690;
  const bh = (bw * 179) / 1109;
  const gap = wide ? 32 : 28;
  const cw = CARD.w * s;
  const panel = { x: W / 2 - cw / 2 - pad, y: wide ? 206 : 256, w: cw + pad * 2, h: pad * 2 + bh + gap + CARD.h * s };
  const x0 = panel.x + pad;
  const y0 = panel.y + pad + bh + gap;
  const at = pointer(t, [
    { t: 0, at: { x: W * 0.96, y: H * 1.04 } },
    { t: k.row - 0.1, at: { x: x0 + CARD_ROW.x * s, y: y0 + CARD_ROW.y * s }, dur: 0.6 },
    { t: k.send - 0.1, at: { x: x0 + CARD_SEND.x * s, y: y0 + CARD_SEND.y * s }, dur: 0.36 },
  ]);
  const click = [k.row, k.send].filter((x) => t >= x - 0.02).pop();
  const bubble = spr(t - k.bubble, 2, 0.72);
  return (
    <AbsoluteFill style={{ isolation: "isolate" }}>
      {rise < 1 ? <svg width={W} height={H} style={{ position: "absolute", inset: 0 }}><path d={wavePath(W, H, front, phase + 1.7, 34)} fill="#9be6ff" /></svg> : null}
      <AbsoluteFill style={{ isolation: "isolate", clipPath: rise < 1 ? `path("${wavePath(W, H, rise, phase, 30)}")` : undefined }}>
        <AbsoluteFill style={{ background: `linear-gradient(180deg, ${C.blueTop} 0%, #2597f0 46%, ${C.blueBottom} 100%)` }} />
        <Head t={t} lines={["Send it to TestFlight"]} inAt={T.wave + 0.34} outAt={T.done + 0.02} size={wide ? 100 : 92} cx={W / 2} cy={wide ? 108 : 146} dot="#ffffff" />
        <div style={{ position: "absolute", inset: 0, transformOrigin: `${W / 2}px ${H * 0.55}px`, transform: `translateY(${(1 - panelIn) * H}px) scale(${mix(1, 0.3, gone)})`, opacity: 1 - tw(t, T.done + 0.14, T.done + 0.28) }}>
          <div style={{ position: "absolute", left: panel.x, top: panel.y, width: panel.w, height: panel.h, borderRadius: 40, overflow: "hidden", background: "#0f0f10", boxShadow: "0 60px 130px -40px rgba(2,24,90,0.9), 0 0 0 1.5px rgba(255,255,255,0.18)" }}>
            <div style={{ position: "absolute", right: pad, top: pad, transform: `scale(${mix(0.5, 1, bubble)})`, transformOrigin: "100% 100%", opacity: clamp(bubble * 2.4) }}><Bubble w={bw} /></div>
            <div style={{ position: "absolute", left: pad, top: pad + bh + gap, transform: `translateY(${(1 - cardIn) * 220}px) scale(${s})`, transformOrigin: "0 0", width: CARD.w, height: CARD.h, fontFamily: FONT.sans, opacity: clamp(cardIn * 2) }}><ShipCard t={t} pickAt={k.row} sendAt={k.send} /></div>
          </div>
        </div>
        {t < T.done + 0.1 ? <div style={{ opacity: tw(t, k.row - 0.62, k.row - 0.4) }}><Cursor x={at.x} y={at.y} size={46} clickAge={click === undefined ? null : ((t - click) * 60) / 1.9} ring="#ffffff" /></div> : null}
        <Sent t={t} W={W} H={H} wide={wide} />
      </AbsoluteFill>
    </AbsoluteFill>
  );
};

const sentSpot = (W: number, H: number, wide: boolean) => {
  const size = wide ? 280 : 250;
  const gap = wide ? 250 : 170;
  return { size, gap, y: H * 0.55, left: W / 2 - gap / 2 - size / 2, right: W / 2 + gap / 2 + size / 2 };
};

/** Drawn: the app goes to TestFlight. */
const Sent: React.FC<SceneProps> = ({ t, W, H, wide }) => {
  if (t < T.done) return null;
  const s = sentSpot(W, H, wide);
  const a = spr(t - T.done - 0.12, 1.8, 0.66);
  const b = spr(t - T.done - 0.22, 1.8, 0.66);
  const ok = spr(t - T.done - 0.74, 2.3, 0.55);
  const n = 5;
  const inner = s.gap - 60;
  return (
    <>
      <Head t={t} lines={["No Mac needed"]} inAt={T.done + 0.24} size={wide ? 136 : 114} cx={W / 2} cy={wide ? 226 : 210} dot="#fff" />
      {Array.from({ length: n }, (_, i) => {
        const at = T.done + 0.36 + i * 0.07;
        const p = spr(t - at, 2.6, 0.6);
        const r = 11;
        return <div key={i} style={{ position: "absolute", left: W / 2 - inner / 2 + (i * inner) / (n - 1) - r, top: s.y - r, width: r * 2, height: r * 2, borderRadius: "50%", background: "#fff", transform: `scale(${p * (1 + 0.5 * Math.exp(-(((t - at - 0.32) / 0.09) ** 2)))})` }} />;
      })}
      <div style={{ position: "absolute", left: s.left - s.size / 2, top: s.y - s.size / 2, transform: `scale(${a})` }}><AppIcon size={s.size} /></div>
      <div style={{ position: "absolute", left: s.right - s.size / 2, top: s.y - s.size / 2, transform: `scale(${b})`, borderRadius: s.size * 0.235, boxShadow: `0 ${s.size * 0.12}px ${s.size * 0.34}px -${s.size * 0.06}px rgba(8,40,110,0.5), 0 0 0 5px rgba(255,255,255,0.9)` }}>
        <TestFlightIcon size={s.size} spin={mix(-160, 0, clamp(b))} />
        <div style={{ position: "absolute", right: -30, bottom: -30, width: 96, height: 96, borderRadius: 48, background: C.okFill, border: "7px solid #fff", boxSizing: "border-box", display: "grid", placeItems: "center", transform: `scale(${ok})` }}><Ph name="CheckBold" size={48} color="#fff" /></div>
      </div>
      {[{ x: s.left, name: "Your app", p: a }, { x: s.right, name: "TestFlight", p: b }].map((l) => (
        <div key={l.name} style={{ position: "absolute", left: l.x - 300, width: 600, top: s.y + s.size / 2 + 48, textAlign: "center", fontFamily: FONT.sans, fontWeight: 600, fontSize: 42, letterSpacing: "-0.02em", color: "#fff", opacity: clamp(l.p) }}>{l.name}</div>
      ))}
    </>
  );
};

// ── 4. The end card opens out of the tick on TestFlight's icon ──

const EndScene: React.FC<SceneProps> = (p) => {
  const s = sentSpot(p.W, p.H, p.wide);
  return <EndCard {...p} start={T.end} seconds={IOS_NO_MAC_SECONDS} from={{ x: s.right + s.size / 2 - 18, y: s.y + s.size / 2 - 18 }} />;
};
