import React, { useContext } from "react";
import { ease } from "../../kit/timing";
import { mix, tw, type Pt } from "../ios/base";
import { Density, useSnap } from "../sync/parts";
import { cut, HERO, Line, Shot, TYPE, type Cut } from "./parts";

/** The new-scout window of the app, 748 x 588. The face is not in the picture: it is the fox of the opening, which flies in. */
export const NEW = {
  w: 748,
  h: 588,
  card: { x: 23, y: 65, w: 349, h: 453 },
  face: { x: HERO.x, y: HERO.y, h: 71 },
  cloud: { x: 393, y: 90.34 },
  make: { x: 608, y: 552 },
};
export type MakeTimes = { type: number; lift: number; back: number; press: number };
export const NewScout: React.FC<{ t: number; k: MakeTimes }> = ({ t, k }) => {
  const letters = Math.floor((t - k.type) / 0.15) + 1;
  const name: Cut = t >= k.lift ? "n-name4" : letters >= 3 ? "n-name3" : letters === 2 ? "n-name2" : letters === 1 ? "n-name1" : "n-name0";
  const make: Cut = t >= k.press - 0.16 ? "n-btn2" : t >= k.type ? "n-btn1" : "n-btn0";
  return (
    <>
      <Shot n="n-all" />
      <Shot n={name} x={36} y={202} />
      <Shot n={make} x={564} y={530} />
      {t >= k.press && t < k.press + 0.3 ? <div style={{ position: "absolute", left: 571, top: 536.5, width: 75, height: 31, borderRadius: 16, background: "rgba(80,60,160,0.35)" }} /> : null}
    </>
  );
};

/**
 * Pip's page, 1182 x 452: the chat on the left, the panel with the live screen on
 * the right, as the app shows them. The camera of the ad moves over this one page.
 */
export const CHAT = { w: 572, h: 440 };
export const PANEL = { x: 572, w: 610, h: 452 };
export const LIVE = { x: 587, y: 110, w: 582, h: 327.375 };
export const PAGE_FACE = { x: 286, y: 162.1, h: 71.4 };
export const PILL_FACE = { x: 194.6, y: 28.2, h: 21 };
/** The errand in the chat. Until `home` it is a card in front of the page (ScoutsAd). */
export const BUBBLE = { x: 111, y: 78, w: 445, h: 59.5 };
export const SEND = { x: 528.4, y: 406.5 };
/** From a point on Pip's screen (1920 x 1080) to the page. */
export const liveAt = (p: Pt): Pt => ({ x: LIVE.x + (p.x * LIVE.w) / 1920, y: LIVE.y + (p.y * LIVE.w) / 1920 });

export type PageTimes = {
  type: number; typeDur: number; send: number; home: number; reply: number;
  tab: number; ink: number; select: number; shop: number; art: number; glossy: number; hundred: number; cart: number; place: number;
  order: number; done: number;
};
const BG = "#0f0f11";

const Prompt: React.FC<{ t: number; k: PageTimes }> = ({ t, k }) => {
  const typing = t >= k.type;
  const n = Math.floor(((t - k.type) / k.typeDur) * TYPE.length);
  const edge = n >= TYPE.length ? 400 : n <= 0 ? 19 : TYPE[n - 1] + 0.6;
  const sent = t >= k.send;
  const snap = useSnap();
  return (
    <div style={{ position: "absolute", left: snap(16), top: snap(340), width: 540, height: 87.333, borderRadius: 21, overflow: "hidden" }}>
      <Shot n={!typing || sent ? "c-wait" : "c-blank"} />
      {typing && !sent ? <div style={{ position: "absolute", left: 0, top: 0, width: edge, height: 46, overflow: "hidden" }}><Shot n="c-typed" /></div> : null}
      {typing && !sent && n < TYPE.length ? <div style={{ position: "absolute", left: edge + 0.8, top: 12.5, width: 1.1, height: 18, background: "#fff" }} /> : null}
    </div>
  );
};

const Chat: React.FC<{ t: number; k: PageTimes }> = ({ t, k }) => {
  const s = k.send;
  const gone = tw(t, s + 0.02, s + 0.24, ease.soft);
  const snap = useSnap();
  const head = tw(t, s + 0.1, s + 0.16);
  return (
    <>
      <Shot n="e-head" />
      <Shot n="h-chat" o={head} />
      {gone < 1 ? <div style={{ position: "absolute", inset: 0, opacity: 1 - gone, transform: gone > 0 ? `translateY(${-gone * 16}px)` : undefined }}><Shot n="e-hero" y={57} /></div> : null}
      {t >= k.home ? <div style={{ position: "absolute", left: snap(BUBBLE.x), top: snap(BUBBLE.y), width: BUBBLE.w, height: BUBBLE.h, borderRadius: 18, overflow: "hidden" }}><Shot n="b-ask" /></div> : null}
      <Line t={t} n="r-make" x={13} y={164} at={k.reply} />
      <Line t={t} n="r-order" x={13} y={212} at={k.order} />
      <Line t={t} n="r-done" x={13} y={260} at={k.done} />
      <Prompt t={t} k={k} />
    </>
  );
};

/** One window that opens on Pip's screen. */
const Opens: React.FC<{ t: number; at: number; children: React.ReactNode }> = ({ t, at, children }) => {
  const p = tw(t, at, at + 0.3, ease.out);
  if (p <= 0) return null;
  return <div style={{ position: "absolute", inset: 0, opacity: Math.min(1, p * 1.6), transform: p < 1 ? `scale(${mix(0.86, 1, p)})` : undefined }}>{children}</div>;
};
/** Pip's screen, in its own 1920 x 1080 pixels. */
export const Live: React.FC<{ t: number; k: PageTimes }> = ({ t, k }) => {
  const art = tw(t, k.art, k.art + 0.42, ease.out);
  const swap = (at: number) => tw(t, at + 0.03, at + 0.12, ease.soft);
  return (
    <>
      {t < k.ink + 0.4 ? <Shot n="l-desk" /> : null}
      {t < k.shop + 0.4 ? <Opens t={t} at={k.ink}><Shot n={t >= k.select ? "l-sel" : "l-ink"} /></Opens> : null}
      <Opens t={t} at={k.shop}>
        {t < k.art + 0.5 ? <Shot n="l-shop0" /> : null}
        {art > 0 && t < k.place + 0.4 ? <Shot n="l-shop1" style={{ clipPath: art < 1 ? `circle(${art * 640}px at 521px 640px)` : undefined }} /> : null}
        {t < k.place + 0.4 ? <Shot n="l-shop2" o={swap(k.glossy)} /> : null}
        {t < k.place + 0.4 ? <Shot n="l-shop3" o={swap(k.hundred)} /> : null}
        <Shot n="l-check" o={tw(t, k.cart + 0.18, k.cart + 0.24)} />
        <Shot n="l-thanks" o={tw(t, k.place + 0.18, k.place + 0.24)} />
      </Opens>
    </>
  );
};

const Panel: React.FC<{ t: number; k: PageTimes }> = ({ t, k }) => {
  const s = useContext(Density);
  const live = (LIVE.w * s) / 1920;
  const snap = useSnap();
  const left = snap(PANEL.x);
  return (
    <div style={{ position: "absolute", left, top: 0, width: PANEL.w, height: PANEL.h, background: "#0c0b10", overflow: "hidden" }}>
      <Shot n="s-top" />
      <Shot n="s-top-b" o={tw(t, k.tab, k.tab + 0.16, ease.soft)} />
      <div style={{ position: "absolute", left: 0, top: 0, width: 0.8, height: PANEL.h, background: "#22222c" }} />
      <div style={{ position: "absolute", left: snap(LIVE.x) - left, top: snap(LIVE.y), width: LIVE.w, height: LIVE.h, borderRadius: 10, overflow: "hidden", background: "#0c0b10", boxShadow: "0 0 0 1px #34343f" }}>
        <div style={{ position: "absolute", left: 0, top: 0, width: 1920, height: 1080, transformOrigin: "0 0", transform: `scale(${LIVE.w / 1920})` }}><Density.Provider value={live}><Live t={t} k={k} /></Density.Provider></div>
      </div>
    </div>
  );
};

export const PipPage: React.FC<{ t: number; k: PageTimes }> = ({ t, k }) => (
  <div style={{ position: "absolute", left: 0, top: 0, width: 1182, height: 452, background: BG }}>
    <Chat t={t} k={k} />
    <Panel t={t} k={k} />
  </div>
);

/** The purchase card. */
export const ASK = { w: cut("k-0").w, h: cut("k-0").h, yes: { x: 88, y: 105 }, send: { x: 561, y: 156 } };
export const AskCard: React.FC<{ t: number; yes: number; send: number }> = ({ t, yes, send }) => <Shot n={t >= send - 0.14 ? "k-3" : t >= yes + 0.03 ? "k-2" : t >= yes - 0.14 ? "k-1" : "k-0"} />;

/** The last lines of the chat, for the square video. */
export const ANSWER_H = 138;
export const Answer: React.FC<{ t: number; at: number }> = ({ t, at }) => (
  <div style={{ position: "absolute", left: 0, top: 0, width: 572, height: ANSWER_H, background: BG }}>
    <div style={{ position: "absolute", left: useSnap()(BUBBLE.x), top: useSnap()(14), width: BUBBLE.w, height: BUBBLE.h, borderRadius: 18, overflow: "hidden" }}><Shot n="b-ask" /></div>
    <Line t={t} n="r-done" x={13} y={92} at={at} />
  </div>
);
