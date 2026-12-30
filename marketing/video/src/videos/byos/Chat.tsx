import React from "react";
import { ease } from "../../kit/timing";
import { mix, spr, tw, type Pt } from "../ios/base";
import { Density, useSnap } from "../sync/parts";
import { Lisbon } from "./Lisbon";
import { cut, GEO, Line, Scaled, Shot, type Cut } from "./parts";

/** The real chat and the real Browser pane of the app. The page in the pane is live. */
export type Who = "claude" | "gemini" | "free";
export type Turn = { who: Who; type: number; dur: number; send: number; work: number; says: number };
export type ChatTimes = { turns: Turn[]; switches: Array<{ at: number; to: Who }>; page: number; sky: [number, number]; rain: [number, number]; big: number };

/** The size of the panes on the stage, and how much larger than the app they are. */
export const PANES = {
  wide: { z: 1.8, w: 1780, h: 840, chat: { x: 0, y: 0, w: 936, h: 840 }, web: { x: 936, y: 0, w: 844, h: 840 }, bar: 469 as const },
  square: { z: 1000 / 520, w: 1000, h: 880, chat: { x: 0, y: 424, w: 1000, h: 456 }, web: { x: 0, y: 0, w: 1000, h: 424 }, bar: 520 as const },
};
const at = GEO.at as Record<string, number[]>;
const MSG = {
  wide: { top: 36, y: [48, 196.5, 345], gap: [13.5, 10] },
  square: { top: 0, y: [5, 135, 265], gap: [8, 2] },
};
const FOOT = 113;
const who = (t: number, k: ChatTimes): { now: Who; old: Who; p: number } => {
  let now: Who = k.turns[0].who;
  let old = now;
  let p = 1;
  for (const s of k.switches) if (t >= s.at) { old = now; now = s.to; p = tw(t, s.at, s.at + 0.28, ease.soft); }
  return { now, old, p };
};

/** One part that has a picture for each model: the bubbles and the prompt box take the colour of the model. */
const Tinted: React.FC<{ t: number; k: ChatTimes; n: "b0" | "b1" | "b2" | "box" | "blank" }> = ({ t, k, n }) => {
  const w = who(t, k);
  return <>{w.p < 1 ? <Shot n={`${w.old}-${n}` as Cut} /> : null}<Shot n={`${w.now}-${n}` as Cut} o={w.p} /></>;
};

const Glyph: React.FC<{ t: number }> = ({ t }) => {
  const g = GEO.glyph;
  const f = Math.floor(Math.max(0, t) * 20 + 0.001) % 80;
  return <svg viewBox={`${f * 32} 0 32 24`} width={g.w} height={g.h} fill="none" style={{ position: "absolute", left: g.x, top: g.y, color: GEO.svgColor }} dangerouslySetInnerHTML={{ __html: GEO.svg }} />;
};

const Composer: React.FC<{ t: number; k: ChatTimes }> = ({ t, k }) => {
  const snap = useSnap();
  const turn = k.turns.find((x) => t >= x.type && t < x.says + 0.1);
  if (!turn) return <Tinted t={t} k={k} n="box" />;
  const g = GEO[turn.who];
  const n = t >= turn.send ? 0 : Math.min(g.ch.length, Math.floor(((t - turn.type) / turn.dur) * g.ch.length) + 1);
  const x = n > 0 ? g.ch[n - 1] : 0;
  return (
    <>
      <Tinted t={t} k={k} n="blank" />
      {n > 0 ? (
        <>
          <div style={{ position: "absolute", left: snap(14), top: snap(10), width: snap(g.tx - 14 + x + 1), height: 30, overflow: "hidden" }}><Shot n={`${turn.who}-text` as Cut} /></div>
          <Shot n={`${turn.who}-hot` as Cut} x={270} y={44} />
          <div style={{ position: "absolute", left: snap(g.tx + x + 1.5), top: snap(g.ty + 1.5), width: snap(1.4), height: snap(18), background: "#fff" }} />
        </>
      ) : null}
      {t >= turn.send + 0.05 ? <Shot n={`${turn.who}-run` as Cut} x={209} y={46} /> : null}
    </>
  );
};

const Chat: React.FC<{ t: number; k: ChatTimes; wide: boolean; h: number }> = ({ t, k, wide, h }) => {
  const snap = useSnap();
  const m = wide ? MSG.wide : MSG.square;
  const bottom = h - FOOT;
  let scroll = 0;
  k.turns.forEach((x, i) => {
    const end = m.y[i] + at.b0[2] + m.gap[0] + at.r0[2] + m.gap[1] + at.d0[2] + 6;
    const to = wide ? Math.max(0, end - bottom) : m.y[i] - m.y[0];
    scroll = mix(scroll, to, tw(t, x.send, x.send + 0.42, ease.inOut));
  });
  return (
    <>
      <div style={{ position: "absolute", left: 0, top: m.top, width: 520, height: snap(bottom - m.top), overflow: "hidden" }}>
        <div style={{ position: "absolute", left: 0, top: -m.top, transform: `translateY(${-snap(scroll)}px)` }}>
          {k.turns.map((x, i) => {
            if (t < x.send) return null;
            const b = tw(t, x.send + 0.02, x.send + 0.44, ease.out);
            const y = m.y[i];
            const r = y + at.b0[2] + m.gap[0];
            const work = tw(t, x.work, x.work + 0.18) * (1 - tw(t, x.says - 0.12, x.says));
            return (
              <React.Fragment key={x.who}>
                <div style={{ position: "absolute", left: snap(at[`b${i}`][0]), top: snap(y), opacity: Math.min(1, b * 3), transform: b < 1 ? `translateY(${(1 - b) * 70}px)` : undefined }}><Tinted t={t} k={k} n={`b${i}` as "b0"} /></div>
                {work > 0 ? <div style={{ position: "absolute", left: snap(20), top: snap(r), opacity: work }}><Glyph t={t - x.work} /><Shot n="work" x={27} /></div> : null}
                <Line t={t} n={`r${i}` as Cut} x={at[`r${i}`][0]} y={r} at={x.says} />
                <Shot n={`d${i}` as Cut} x={at[`d${i}`][0]} y={r + at.r0[2] + m.gap[1]} o={tw(t, x.says + 0.22, x.says + 0.5, ease.soft)} />
              </React.Fragment>
            );
          })}
        </div>
      </div>
      {wide ? <Shot n="title" /> : null}
      <div style={{ position: "absolute", left: snap(at.box[0]), top: snap(bottom) }}><Composer t={t} k={k} /></div>
    </>
  );
};

const webAt = (t: number, k: ChatTimes, wide: boolean) => {
  const p = wide ? PANES.wide : PANES.square;
  const g = tw(t, k.big, k.big + 0.62, ease.inOut);
  return { g, x: mix(p.web.x, 0, g), y: 0, w: mix(p.web.w, p.w, g), h: mix(p.web.h, p.h, g) };
};

/** The Browser pane. Its bar is two pictures, so that the pane can become wider. */
const Web: React.FC<{ t: number; k: ChatTimes; wide: boolean }> = ({ t, k, wide }) => {
  const p = wide ? PANES.wide : PANES.square;
  const v = webAt(t, k, wide);
  const right = `br${p.bar}` as Cut;
  const edge = Math.round(8 * p.z);
  const top = Math.round(44 * p.z);
  const page = { w: v.w - 2 * edge, h: v.h - top - edge };
  const age = t - k.page;
  const p1 = tw(t, k.sky[0], k.sky[1], ease.inOut);
  return (
    <div style={{ position: "absolute", left: 0, top: 0, width: v.w, height: v.h, transform: `translate(${v.x}px,${v.y}px)`, background: "#0f0f11", overflow: "hidden" }}>
      <Scaled x={0} y={0} s={p.z}><Shot n={`bl${p.bar}` as Cut} /></Scaled>
      <Scaled x={v.w - Math.round(cut(right).w * p.z)} y={0} s={p.z}><Shot n={right} /></Scaled>
      <div style={{ position: "absolute", left: edge, top, width: page.w, height: page.h, borderRadius: 20, overflow: "hidden", background: "#17161c" }}>
        {age >= 0 ? <Lisbon w={page.w} h={page.h} t={age} hour={mix(13, 22, p1)} rain={tw(t, k.rain[0], k.rain[1], ease.soft)} age={age} /> : (
          <div style={{ position: "absolute", inset: 0, borderRadius: 20, boxShadow: "inset 0 0 0 1.5px rgba(255,255,255,0.12)" }} />
        )}
      </div>
      {v.g < 1 ? wide ? <div style={{ position: "absolute", left: 0, top: 0, width: 2, height: v.h, background: "rgba(255,255,255,0.1)" }} /> : <div style={{ position: "absolute", left: 0, top: v.h - 2, width: v.w, height: 2, background: "rgba(255,255,255,0.1)" }} /> : null}
    </div>
  );
};

/** The page of the window: the chat and the pane beside it. In pixels of the stage. */
export const Workspace: React.FC<{ t: number; k: ChatTimes; wide: boolean }> = ({ t, k, wide }) => {
  const p = wide ? PANES.wide : PANES.square;
  return (
    <>
      <div style={{ position: "absolute", inset: 0, background: "#0f0f11" }} />
      <Scaled x={p.chat.x} y={p.chat.y} s={p.z}><Chat t={t} k={k} wide={wide} h={p.chat.h / p.z} /></Scaled>
      <Web t={t} k={k} wide={wide} />
    </>
  );
};

/** Places in the window that the pointer goes to, in pixels from the corner of the window. */
export const spot = (wide: boolean, w: Who, what: "send" | "model"): Pt => {
  const p = wide ? PANES.wide : PANES.square;
  const g = GEO[w][what];
  return { x: p.chat.x + (at.box[0] + g[0]) * p.z, y: p.chat.y + p.chat.h + (g[1] - FOOT) * p.z };
};
export const bigSpot = (wide: boolean): Pt => {
  const p = wide ? PANES.wide : PANES.square;
  const from = wide ? GEO.max469 : GEO.max520;
  return { x: p.web.x + p.web.w - (p.bar - from) * p.z, y: 22 * p.z };
};

// ── The model list, that comes forward ──

export const LIST = { w: 504, h: 440 };
export type ListStep = { at: number; n: Cut };
export type ListTimes = { open: number; steps: ListStep[]; close: number; s: number; at: Pt; from: Pt; low: number };
export const listAt = (t: number, l: ListTimes) => {
  const p = tw(t, l.open + 0.03, l.open + 0.45, ease.inOut) * (1 - tw(t, l.close, l.close + 0.32, ease.inOut));
  const s = mix(l.low, l.s, p);
  return { p, s, x: mix(l.from.x + 0.36 * LIST.w * l.low, l.at.x, p), y: mix(l.from.y - 0.5 * LIST.h * l.low, l.at.y, p) };
};
/** A place in the list, on the stage, when the list is at rest. */
export const inList = (l: ListTimes, p: number[]): Pt => ({ x: Math.round(l.at.x - (LIST.w * l.s) / 2) + p[0] * l.s, y: Math.round(l.at.y - (LIST.h * l.s) / 2) + p[1] * l.s });
export const ModelList: React.FC<{ t: number; l: ListTimes }> = ({ t, l }) => {
  if (t < l.open + 0.03 || t > l.close + 0.32) return null;
  const a = listAt(t, l);
  const rest = a.p >= 1;
  const x = a.x - (LIST.w * a.s) / 2;
  const y = a.y - (LIST.h * a.s) / 2;
  const n = l.steps.reduce((c, x2) => (t >= x2.at ? x2.n : c), l.steps[0].n);
  return (
    <div style={{ position: "absolute", left: 0, top: 0, width: LIST.w, height: LIST.h, transformOrigin: "0 0", transform: `translate(${rest ? Math.round(x) : x}px,${rest ? Math.round(y) : y}px) scale(${a.s})`, borderRadius: 21, overflow: "hidden", background: "#12111a", opacity: Math.min(1, a.p * 5), boxShadow: `0 ${20 * a.p}px ${44 * a.p}px -8px rgba(4,1,24,0.9), 0 0 0 0.7px rgba(255,255,255,0.34)` }}>
      <Density.Provider value={a.s}><Shot n={n} /></Density.Provider>
    </div>
  );
};

/** The numbers of a counter roll down and stop at 0. */
export const Zero: React.FC<{ t: number; at: number; size: number; color: string }> = ({ t, at: from, size, color }) => {
  const lh = size * 0.92;
  const p = tw(t, from, from + 0.78, (x) => 1 - (1 - x) ** 3.2);
  const k = spr(t - from - 0.62, 2.6, 0.5);
  const digits = [8, 7, 6, 5, 4, 3, 2, 1, 0];
  const pos = p * (digits.length - 1);
  return (
    <div style={{ position: "relative", display: "inline-block", height: lh, width: size * 0.66, overflow: "hidden", verticalAlign: "top", transform: `scale(${1 + 0.05 * (1 - k) * (t > from + 0.62 ? 1 : 0)})`, maskImage: p < 1 ? "linear-gradient(180deg,transparent 0%,#000 16%,#000 84%,transparent 100%)" : undefined }}>
      {digits.map((d, i) => (Math.abs(i - pos) < 1.1 ? <div key={d} style={{ position: "absolute", left: 0, top: 0, width: "100%", textAlign: "center", lineHeight: `${lh}px`, height: lh, color, transform: `translateY(${(i - pos) * lh}px)` }}>{d}</div> : null))}
    </div>
  );
};
