import React from "react";
import { Img, staticFile } from "remotion";
import { ease } from "../../kit/timing";
import { clamp, mix, spr, tw, type Pt } from "../ios/base";
import { box, frameAt, type Cam, type Rect, type View } from "../ios/Real";
import { Badge, LANES, type LaneKey } from "./parts";
import scroll from "./scroll.json";
import tiles from "./tiles.json";

/**
 * The real DAEX web app: six agents at work on one small project, each in its own
 * lane (README, "Parallel lanes"). The pictures are 3 or 4 times the app's CSS pixels.
 */
const src = (name: string) => staticFile(`lanes/${name}`);

// ── The prompt box ──

/** The prompt box in CSS pixels. 1:1 uses the box of a narrower window. */
const BOX = { w: { w: 756, h: 172, tag: "w", send: { x: 685, y: 87 } }, q: { w: 655, h: 168, tag: "q", send: { x: 588, y: 84 } } };
const LETTERS = 28;
export type Sends = { type: number; typeDur: number; send: number[] };

/** The box starts lower, in the middle of the free space, and goes up when the first lane starts. */
export const composerAt = (t: number, k: Sends, wide: boolean, W: number): Rect & { z: number; send: Pt } => {
  const b = wide ? BOX.w : BOX.q;
  const w = wide ? 1560 : 1000;
  const z = w / b.w;
  const r = box(W, w, Math.round(b.h * z), wide ? 192 : 204);
  r.y += (wide ? 150 : 170) * (1 - tw(t, k.send[0] + 0.08, k.send[0] + 0.66, ease.inOut));
  return { ...r, z, send: { x: r.x + b.send.x * z, y: r.y + b.send.y * z } };
};

export const Composer: React.FC<{ t: number; k: Sends; wide: boolean }> = ({ t, k, wide }) => {
  const b = wide ? BOX.w : BOX.q;
  const n = k.send.filter((s) => t >= s + 0.05).length;
  const step = Math.floor(clamp((t - k.type) / k.typeDur) * LETTERS);
  const shown = n === LANES.length ? "sent" : n === 0 && step === 0 ? "empty" : LANES[n].key;
  const p = n > 0 ? tw(t, k.send[n - 1] + 0.05, k.send[n - 1] + 0.17, ease.soft) : 1;
  const top = b.tag === "q" ? 4 : 0;
  const picture: React.CSSProperties = { position: "absolute", left: 0, top: 0, width: b.w, display: "block" };
  return (
    <div style={{ position: "relative", width: b.w, height: b.h, overflow: "hidden" }}>
      {p < 1 ? <Img src={src(`box-${b.tag}-${LANES[n - 1].key}.jpg`)} style={picture} /> : null}
      <Img src={src(`box-${b.tag}-${shown}.jpg`)} style={{ ...picture, opacity: p }} />
      {n === 0 && step > 0 && step < LETTERS ? <div style={{ position: "absolute", left: 20, top: 26 - top, width: 280, height: 34, overflow: "hidden" }}><Img decoding="sync" src={src(`type-${b.tag}.jpg`)} style={{ position: "absolute", left: 0, top: -34 * (step - 1), width: 280, height: 34 * LETTERS, display: "block" }} /></div> : null}
    </div>
  );
};

// ── The lane cards, which become the tiles of the grid ──

const ROW = { w: 1184, h: 222 };
export const gridAt = (wide: boolean, W: number) => {
  const b = wide ? box(W, 1640, 856, 188) : box(W, 1000, 856, 190);
  const cols = wide ? 3 : 2;
  const rows = LANES.length / cols;
  const g = 2;
  const w = (b.w - g * (cols - 1)) / cols;
  const h = (b.h - g * (rows - 1)) / rows;
  const tile = (i: number): Rect => ({ x: b.x + (i % cols) * (w + g), y: b.y + Math.floor(i / cols) * (h + g), w, h });
  const cw = wide ? 584 : 490;
  const ch = Math.round((cw * ROW.h) / ROW.w) + 14;
  const gx = wide ? 32 : 20;
  const gy = wide ? 34 : 22;
  const y0 = wide ? 622 : 530;
  const x0 = (W - cols * cw - (cols - 1) * gx) / 2;
  const card = (i: number): Rect => ({ x: x0 + (i % cols) * (cw + gx), y: y0 + Math.floor(i / cols) * (ch + gy), w: cw, h: ch });
  return { box: b, tile, card, cols, rows };
};

const shot = (key: LaneKey, n: number) => staticFile(`captures/lanes/${key}/${(tiles as Record<LaneKey, number[]>)[key][n]}.jpg`);
/** The part of a chat that scrolls, in CSS pixels: from its header to its status row. */
const TEXT = { w: 476, top: 37, bottom: 204 };
const GLIDE = 13;

/**
 * One chat at frame `n` of the run. When new text comes, the real app moves the older
 * text up in one step. At this speed that is a jump, so here the text glides to the same
 * place. `scroll.json` has the frame and the distance of each step.
 */
const Chat: React.FC<{ k: LaneKey; n: number; w: number; o: number }> = ({ k, n, w, o }) => {
  const z = w / TEXT.w;
  const steps = (scroll as unknown as Record<LaneKey, Array<[number, number]>>)[k].filter(([at]) => at <= n && n < at + GLIDE);
  const left = (at: number, d: number) => d * (1 - ease.out((n - at + 1) / (GLIDE + 1)));
  const off = steps.reduce((s, [at, d]) => s + left(at, d), 0);
  const last = steps[steps.length - 1];
  const layer = (src: string, y: number) => (
    <div style={{ position: "absolute", left: 0, top: 0, width: w, height: (TEXT.bottom - TEXT.top) * z, overflow: "hidden", transform: `translateY(${y * z}px)` }}>
      <Img decoding="sync" src={src} style={{ position: "absolute", left: 0, top: -TEXT.top * z, width: w, display: "block" }} />
    </div>
  );
  return (
    <div style={{ position: "absolute", left: 0, top: 0, width: w, opacity: o }}>
      <Img decoding="sync" src={shot(k, n)} style={{ position: "absolute", left: 0, top: 0, width: w, display: "block" }} />
      {last ? (
        <div style={{ position: "absolute", left: 0, top: TEXT.top * z, width: w, height: (TEXT.bottom - TEXT.top) * z, overflow: "hidden", background: "#0f0f11" }}>
          {layer(shot(k, last[0] - 1), off - last[1])}
          {layer(shot(k, n), off)}
        </div>
      ) : null}
    </div>
  );
};

const between = (a: Rect, b: Rect, p: number): Rect => ({ x: mix(a.x, b.x, p), y: mix(a.y, b.y, p), w: mix(a.w, b.w, p), h: mix(a.h, b.h, p) });

/** One lane: it leaves the send button as a card, then opens to its live chat. */
export const LaneTile: React.FC<{ t: number; i: number; sentAt: number; gridAtS: number; from: Pt; wide: boolean; W: number }> = ({ t, i, sentAt, gridAtS, from, wide, W }) => {
  if (t < sentAt) return null;
  const l = LANES[i];
  const g = gridAt(wide, W);
  const card = g.card(i);
  const tile = g.tile(i);
  const fly = spr(t - sentAt, 1.7, 0.88);
  const open = tw(t, gridAtS + i * 0.035, gridAtS + 0.72 + i * 0.035, ease.inOut);
  const small = { x: from.x - card.w * 0.09, y: from.y - card.h * 0.09, w: card.w * 0.18, h: card.h * 0.18 };
  const r0 = between(small, card, fly);
  const r = open > 0 ? between(card, tile, open) : { ...r0, y: r0.y - Math.sin(Math.PI * clamp(fly)) * 36 };
  const k = open > 0 ? 1 : r.w / card.w;
  const live = tw(t, gridAtS + 0.16, gridAtS + 0.5, ease.soft);
  const frame = Math.round(clamp((t - gridAtS) * 60, 0, 344));
  const pulse = 0.76 + 0.24 * Math.cos((t - sentAt) * 3.4);
  const [c, w] = [i % g.cols, Math.floor(i / g.cols)];
  const corner = (yes: boolean) => `${mix(22 * k, yes ? 30 : 0, open)}px`;
  const [right, bottom] = [g.cols - 1, g.rows - 1];
  const badge = wide ? mix(56, 32, open) : mix(46, 29, open);
  const bx = mix(card.w - (wide ? 45 : 38), wide ? 30 : 27, open) * k;
  const by = mix(card.h - (wide ? 39 : 33), wide ? 20 : 18.5, open) * k;
  const rest = 1 - open;
  return (
    <div style={{ position: "absolute", left: 0, top: 0, width: r.w, height: r.h, transform: `translate(${r.x}px,${r.y}px)`, borderRadius: `${corner(c === 0 && w === 0)} ${corner(c === right && w === 0)} ${corner(c === right && w === bottom)} ${corner(c === 0 && w === bottom)}`, overflow: "hidden", background: "#0b0b10", opacity: clamp(fly * 5), boxShadow: rest > 0 ? `0 ${26 * rest}px ${50 * rest}px -18px rgba(12,2,60,0.8), 0 0 0 1.5px rgba(255,255,255,${0.15 * rest})` : undefined }}>
      {live < 1 ? (
        <div style={{ position: "absolute", left: 0, top: 0, width: card.w, height: card.h, transformOrigin: "0 0", transform: k === 1 ? undefined : `scale(${k})`, opacity: 1 - live }}>
          <Img src={src(`row-${l.key}.png`)} style={{ position: "absolute", left: 6, top: 7, width: card.w - 12, display: "block" }} />
          <Img src={src("working.png")} style={{ position: "absolute", right: 14, top: 9, height: ((card.w - 12) / ROW.w) * 112, opacity: pulse }} />
        </div>
      ) : null}
      {live > 0 ? <Chat k={l.key} n={frame} w={r.w} o={live} /> : null}
      <div style={{ position: "absolute", left: 0, top: 0, width: badge, height: badge, transform: `translate(${bx - badge / 2}px,${by - badge / 2}px) scale(${k})` }}><Badge logo={l.logo} size={badge} /></div>
    </div>
  );
};

// ── One lane at a time: the list, the chat, the tools ──

/** The app at 1220 x 672. Its top bar (35 px) is above the window. */
export const APP = {
  list: { x: 0, w: 304 },
  chat: { x: 304, w: 488 },
  tools: { x: 792, w: 428 },
  rows: { balloons: 161, "night-sky": 267, rocket: 372.5, town: 478, forest: 583.5 } as Record<string, number>,
  create: { x: 1006, y: 416 },
};
const TOP = 35;
export type LaneTimes = { open: number; files: number; term: number; pr: number; push: number; create: number };

/** In 1:1 the chat column is left out: the list and the tools stand next to each other. */
export const px = (wide: boolean, x: number) => (wide || x < APP.chat.x ? x : x - APP.chat.w);

const stops = (wide: boolean, W: number) => {
  const g = gridAt(wide, W);
  const first = g.tile(0);
  const width = wide ? 1220 : 1220 - APP.chat.w;
  const start = wide ? APP.chat : { x: APP.list.w, w: APP.tools.w };
  const pr = wide ? box(W, 974, 856, 188) : box(W, 1000, 880, 182);
  const full = wide ? g.box : box(W, 1000, 870, 186);
  return {
    first: { box: first, app: { x: start.x, y: TOP, w: start.w, h: (start.w * first.h) / first.w } },
    full: { box: full, app: { x: 0, y: TOP, w: width, h: (width * full.h) / full.w } },
    pr: { box: pr, app: { x: px(wide, APP.tools.x), y: 69, w: APP.tools.w, h: (APP.tools.w * pr.h) / pr.w } },
  };
};
export const laneFrame = (t: number, k: LaneTimes, wide: boolean, W: number): { view: View; cam: Cam } => {
  const s = stops(wide, W);
  return frameAt(t, [{ t: 0, ...s.first }, { t: k.open, dur: 0.85, ...s.full }, { t: k.push, dur: 0.85, ...s.pr }]);
};

/** The app's picture for one lane; 1:1 has it in two columns. */
const Columns: React.FC<{ name: string; wide: boolean; o?: number }> = ({ name, wide, o = 1 }) => {
  if (o <= 0) return null;
  const cols = wide ? [{ x: 0, w: 1220 }] : [APP.list, APP.tools];
  return (
    <>
      {cols.map((c) => (
        <div key={c.x} style={{ position: "absolute", left: px(wide, c.x), top: 0, width: c.w, height: 672, overflow: "hidden", opacity: o }}>
          <Img src={src(`app-${name}.jpg`)} style={{ position: "absolute", left: -c.x, top: 0, width: 1220, display: "block" }} />
        </div>
      ))}
    </>
  );
};

/** The terminal: the command is typed, then the lines of the real test run show from the top. */
const TERM = { x: 796, y: 116, w: 422, h: 548 };
const TYPED = 8;
const Terminal: React.FC<{ t: number; at: number; wide: boolean; o: number }> = ({ t, at, wide, o }) => {
  if (o <= 0) return null;
  const typed = Math.floor(clamp((t - at - 0.22) / 0.34) * TYPED);
  const enter = at + 0.68;
  const lines = Math.floor(clamp((t - enter) / 0.26) * 12);
  const x = px(wide, TERM.x);
  return (
    <div style={{ position: "absolute", inset: 0, opacity: o }}>
      <Columns name="term" wide={wide} />
      {t < enter + 0.3 ? <div style={{ position: "absolute", left: x, top: TERM.y, width: TERM.w, height: TERM.h, overflow: "hidden", clipPath: t >= enter ? `inset(${35 + lines * 20}px 0 0 0)` : undefined }}><Img src={src("app-term0.jpg")} style={{ display: "block", width: TERM.w }} /></div> : null}
      {t < enter && typed > 0 ? <div style={{ position: "absolute", left: x, top: TERM.y, width: 93 + typed * 8.42 + 9, height: 40, overflow: "hidden" }}><Img src={src("app-term1.jpg")} style={{ display: "block", width: TERM.w }} /></div> : null}
    </div>
  );
};

export const LanePage: React.FC<{ t: number; k: LaneTimes; wide: boolean }> = ({ t, k, wide }) => {
  const show = [
    { name: "git", at: 0 },
    { name: "files", at: k.files },
    { name: "term", at: k.term },
    { name: "pr", at: k.pr },
  ];
  const i = show.filter((s) => t >= s.at + 0.03).length - 1;
  const p = i === 0 ? 1 : tw(t, show[i].at + 0.03, show[i].at + 0.11, ease.soft);
  const page = (n: number, o: number) => (show[n].name === "term" ? <Terminal t={t} at={k.term} wide={wide} o={o} /> : <Columns name={show[n].name} wide={wide} o={o} />);
  const press = tw(t, k.create - 0.04, k.create + 0.05) * (1 - tw(t, k.create + 0.1, k.create + 0.3));
  return (
    <>
      {p < 1 && i > 0 ? page(i - 1, 1) : null}
      {page(i, p)}
      {press > 0 ? <div style={{ position: "absolute", left: px(wide, APP.create.x) - 198.5, top: APP.create.y - 18.5, width: 397, height: 37, borderRadius: 14, background: "#fff", opacity: press * 0.4 }} /> : null}
    </>
  );
};
