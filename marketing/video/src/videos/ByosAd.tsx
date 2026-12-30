import React from "react";
import { AbsoluteFill, Img, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import { Cursor } from "../kit/Cursor";
import { FONT } from "../kit/brand";
import { ease } from "../kit/timing";
import { bigSpot, inList, ModelList, PANES, spot, Workspace, Zero, type ChatTimes, type ListTimes } from "./byos/Chat";
import { Hook, Logos } from "./byos/Hook";
import { GEO, Scaled, Shot, type Cut } from "./byos/parts";
import { C, CircleIn, Head, HEAD_TRACK, HEAD_WEIGHT, mix, pointer, spr, textW, tw, type Pt } from "./ios/base";
import { EndCard, Field, useFontsReady } from "./ios/End";
import { AppWindow, type Rect } from "./ios/Real";

/**
 * "Stop paying twice for AI." The opening is drawn. The windows are the real parts of
 * the DAEX app, and the page in the Browser pane is live: three models made it, one
 * after the other. All times are seconds. 60 fps, 16:9 and 1:1.
 */
const T = { push: 2.4, many: 5.95, zero: 8.0, chat: 9.75, free: 17.95, rain: 20.85, big: 23.6, end: 25.8 };
export const BYOS_SECONDS = 28.7;
const MID = 612;
const PICK = [15.02, 20.42];
const CHAT: ChatTimes = {
  turns: [
    { who: "claude", type: 10.3, dur: 0.62, send: 11.12, work: 11.32, says: 12.85 },
    { who: "gemini", type: 15.42, dur: 0.62, send: 16.2, work: 16.38, says: 17.3 },
    { who: "free", type: 21.1, dur: 0.26, send: 21.56, work: 21.72, says: 22.6 },
  ],
  switches: [{ at: PICK[0] + 0.06, to: "gemini" }, { at: PICK[1] + 0.06, to: "free" }],
  page: 11.6,
  sky: [16.45, 17.8],
  rain: [21.88, 22.8],
  big: T.big,
};

type SceneProps = { t: number; W: number; H: number; wide: boolean };
const box = (W: number, w: number, h: number): Rect => ({ x: Math.round((W - w) / 2), y: Math.round(MID - h / 2), w: Math.round(w), h: Math.round(h) });
const headAt = (wide: boolean, W: number, text: string) => {
  const max = W - (wide ? 160 : 84);
  const size = wide ? 92 : 78;
  const w = textW(text, size, HEAD_WEIGHT, HEAD_TRACK) + size * 0.22;
  return { cx: W / 2, cy: wide ? 98 : 96, size: Math.floor(Math.min(size, (size * max) / w)) };
};

// ── The three pages of the window ──

const PLANS = { wide: { k: "pw" as const, z: 1.8 }, square: { k: "ps" as const, z: 1000 / 594 } };
const GRID = { wide: { k: "gw", z: 1.9, w: 902, h: 1055.8125, rows: 20 }, square: { k: "gs", z: 1000 / 604, w: 604, h: 1584, rows: 21 } };
const windowOf = (page: 0 | 1 | 2, W: number, wide: boolean) => {
  if (page === 2) { const p = wide ? PANES.wide : PANES.square; return box(W, p.w, p.h); }
  if (page === 1) { const g = wide ? GRID.wide : GRID.square; return box(W, g.w * g.z, wide ? 848 : 880); }
  return wide ? box(W, 988 * 1.8, 848) : box(W, 1000, 880);
};
const OPEN = T.push + 0.78;
const badge = (i: number, wide: boolean) => OPEN + i * (wide ? 0.125 : 0.14);

const Plans: React.FC<SceneProps> = ({ t, W, wide }) => {
  const { k, z } = wide ? PLANS.wide : PLANS.square;
  const rows = GEO[k];
  const v = windowOf(0, W, wide);
  const last = rows[rows.length - 1];
  const far = Math.round((last[1] + last[3] + 22) * z - v.h);
  const y = -far * tw(t, wide ? 4.15 : 3.75, wide ? 4.95 : 5.1, wide ? ease.inOut : even);
  return (
    <Scaled x={0} y={Number.isInteger(y) ? y : Math.round(y * 100) / 100} s={z}>
      <Shot n={k} />
      {rows.map((r, i) => {
        const p = spr(t - badge(i, wide), 2.4, 0.62);
        if (p <= 0) return null;
        const b = `${k}-b${i}` as Cut;
        return (
          <React.Fragment key={i}>
            <Shot n={`${k}-s${i}` as Cut} x={r[0] + 58} y={r[1] + 35} o={tw(t, badge(i, wide), badge(i, wide) + 0.3)} />
            <div style={{ position: "absolute", left: 0, top: 0, transform: p > 0.999 && p < 1.001 ? undefined : `scale(${mix(0.6, 1, p)})`, transformOrigin: `${r[4] + 42}px ${r[5] + 16}px`, opacity: Math.min(1, p * 2) }}><Shot n={b} x={r[4]} y={r[5]} /></div>
          </React.Fragment>
        );
      })}
    </Scaled>
  );
};

const even = (x: number) => x * x * (3 - 2 * x);
const Grid: React.FC<SceneProps> = ({ t, wide }) => {
  const g = wide ? GRID.wide : GRID.square;
  // Below a quarter of a row for each frame: a faster list seems to jump back.
  const y = -Math.round(g.rows * 88 * g.z) * tw(t, T.many + 0.34, T.zero + 0.5, even);
  return <Scaled x={0} y={y} s={g.z}>{[0, 1, 2].map((i) => <Shot key={i} n={`${g.k}${i}` as Cut} y={i * g.h} />)}</Scaled>;
};

/** The next page comes up over the page before it. */
const inPage = (t: number, a: number) => tw(t, a, a + 0.56, ease.inOut);
const lists = (W: number, wide: boolean): [ListTimes, ListTimes] => {
  const v = windowOf(2, W, wide);
  const from = (w: "claude" | "gemini") => { const p = spot(wide, w, "model"); return { x: v.x + p.x, y: v.y + p.y - 20 }; };
  const z = (wide ? PANES.wide : PANES.square).z;
  return [
    { open: 13.42, close: PICK[0] + 0.1, s: 1.8, low: z * 0.3, from: from("claude"), at: { x: wide ? v.x + 468 : W / 2, y: MID }, steps: [{ at: 0, n: "m-claude" }, { at: 13.98, n: "m-openai" }, { at: 14.5, n: "m-gemini" }, { at: PICK[0] - 0.16, n: "m-gemini-hov" }] },
    { open: 18.28, close: PICK[1] + 0.1, s: 1.7, low: z * 0.3, from: from("gemini"), at: { x: W / 2, y: 578 }, steps: [{ at: 0, n: "m-gemini-top" }, { at: 18.98, n: "m-free" }, { at: PICK[1] - 0.2, n: "m-free-hov" }] },
  ];
};
const span = (t: number, a: number, b: number, soft = 0.32) => tw(t, a, a + soft, ease.soft) * (1 - tw(t, b, b + soft, ease.soft));

const AppFrame: React.FC<SceneProps> = (p) => {
  const { t, W, H, wide } = p;
  const page = t < T.many ? 0 : t < T.chat ? 1 : 2;
  const v = windowOf(page as 0 | 1 | 2, W, wide);
  const old = page > 0 ? windowOf((page - 1) as 0 | 1, W, wide) : v;
  const start = page === 1 ? T.many : T.chat;
  const m = page > 0 ? tw(t, start, start + 0.45, ease.inOut) : 1;
  const view = m < 1 ? { x: mix(old.x, v.x, m), y: mix(old.y, v.y, m), w: mix(old.w, v.w, m), h: mix(old.h, v.h, m) } : v;
  const rise = (1 - tw(t, T.push + 0.12, T.push + 0.85, ease.out)) * (H - 180);
  const q = page > 0 ? inPage(t, start) : 1;
  const l = lists(W, wide);
  const dim = Math.max(0.5 * span(t, l[0].open, l[0].close, 0.3) * (wide ? 0.4 : 1), 0.62 * span(t, l[1].open, l[1].close, 0.3));
  const under = 0.8 * tw(t, T.zero, T.zero + 0.3, ease.soft);
  const draw = (n: number) => (n === 0 ? <Plans {...p} /> : n === 1 ? (
    <>
      <Grid {...p} />
      {under > 0 ? <div style={{ position: "absolute", inset: 0, background: "#07050f", opacity: under }} /> : null}
      <div style={{ position: "absolute", left: 0, top: 0, width: W, transform: `translate(${-view.x}px,${-view.y}px)` }}><Markup {...p} /></div>
    </>
  ) : <Workspace t={t} k={CHAT} wide={wide} />);
  return (
    <AppWindow view={view} dy={rise}>
      <div style={{ position: "absolute", inset: 0, background: "#121116" }} />
      {q < 1 ? <div style={{ position: "absolute", inset: 0, transform: `translateY(${-0.3 * view.h * q}px)` }}>{draw(page - 1)}</div> : null}
      <div style={{ position: "absolute", inset: 0, ...(q < 1 ? { transform: `translateY(${(1 - q) * view.h}px)`, background: "#121116", boxShadow: "0 -30px 70px rgba(0,0,0,0.75), 0 -1.5px 0 rgba(255,255,255,0.16)" } : {}) }}>{draw(page)}</div>
      {dim > 0 ? <div style={{ position: "absolute", inset: 0, background: "#07050f", opacity: dim }} /> : null}
    </AppWindow>
  );
};

/** "0% markup", over the providers. */
const Markup: React.FC<SceneProps> = ({ t, W, wide }) => {
  const at = T.zero + 0.06;
  if (t < at) return null;
  const p = tw(t, at, at + 0.36, ease.out);
  const q = tw(t, at + 0.34, at + 0.86, ease.out);
  const size = wide ? 460 : 430;
  const low = wide ? 158 : 150;
  return (
    <div style={{ position: "absolute", left: 0, top: MID - (size * 0.92 + low * 1.16) / 2 - 6, width: W, textAlign: "center", fontFamily: FONT.sans, fontWeight: 680, letterSpacing: "-0.05em", color: "#fff", opacity: Math.min(1, p * 2), transform: `scale(${mix(0.86, 1, p)})` }}>
      <div style={{ fontSize: size, height: size * 0.92, lineHeight: `${size * 0.92}px`, whiteSpace: "nowrap" }}><Zero t={t} at={at} size={size} color="#ffd65a" /><span style={{ color: "#ffd65a", display: "inline-block", verticalAlign: "top" }}>%</span></div>
      <div style={{ overflow: "hidden", height: low * 1.24, fontSize: low, lineHeight: `${low * 1.2}px`, fontWeight: 640, letterSpacing: "-0.042em" }}><div style={{ transform: `translateY(${(1 - q) * 110}%)` }}>markup</div></div>
    </div>
  );
};

/** The small line below the list of free models. */
const Small: React.FC<SceneProps> = ({ t, W, wide }) => {
  const at = 18.72;
  const out = tw(t, PICK[1] + 0.12, PICK[1] + 0.34, ease.in);
  if (t < at || out >= 1) return null;
  const p = spr(t - at, 1.7, 0.8);
  const rest = Math.abs(p - 1) < 0.0006 && out === 0;
  return (
    <div style={{ position: "absolute", left: 0, top: 976, width: W, display: "flex", justifyContent: "center", opacity: Math.min(1, p * 2) * (1 - out), transform: rest ? undefined : `translateY(${(1 - p) * 60 + out * 30}px)` }}>
      <div style={{ padding: "13px 32px", borderRadius: 99, background: "#0b3d2b", boxShadow: "0 14px 30px -10px rgba(0,20,10,0.7), inset 0 0 0 1.5px rgba(255,255,255,0.22)", color: "#fff", fontFamily: FONT.sans, fontWeight: 560, fontSize: wide ? 38 : 36, lineHeight: "46px", letterSpacing: "-0.018em", whiteSpace: "nowrap" }}>Supported by ads. US, Canada, UK and Australia</div>
    </div>
  );
};

/** Who made which part of the page: the last word of the story. */
const Makers: React.FC<SceneProps> = ({ t, W, H, wide }) => {
  const v = windowOf(2, W, wide);
  const items = [{ logo: "claude-color", text: "City" }, { logo: "gemini-color", text: "Sky" }, { logo: "deepseek-color", text: "Rain" }];
  const at = T.big + 0.62;
  // In the page before they are in the picture, or Chrome loses the first one for a frame.
  if (t < T.big + 0.2) return null;
  return (
    <div style={{ position: "absolute", left: 0, top: v.y + v.h - (wide ? 134 : 146), width: W, display: "flex", justifyContent: "center", gap: wide ? 34 : 22 }}>
      {items.map((x, i) => {
        const p = spr(t - at - i * 0.13, 1.6, 0.72);
        const rest = Math.abs(p - 1) < 0.0006;
        return (
          <div key={x.text} style={{ display: "flex", alignItems: "center", gap: 18, height: 88, padding: "0 38px 0 26px", borderRadius: 44, background: "#fff", boxShadow: "0 20px 40px -14px rgba(0,4,30,0.8)", fontFamily: FONT.sans, fontWeight: 640, fontSize: 48, letterSpacing: "-0.035em", color: "#14111f", transform: rest ? undefined : `translateY(${(1 - p) * (H - v.y - v.h + 160)}px)` }}>
            <Img src={staticFile(`providers/${x.logo}.svg`)} style={{ width: 52, height: 52, display: "block" }} />{x.text}
          </div>
        );
      })}
    </div>
  );
};

const Pointer: React.FC<SceneProps> = ({ t, W, H, wide }) => {
  const v = windowOf(2, W, wide);
  const on = (p: Pt): Pt => ({ x: v.x + p.x, y: v.y + p.y });
  const off = { x: W / 2 + (wide ? 300 : 240), y: H + 60 };
  const [a, b] = lists(W, wide);
  const R = GEO.rail;
  const row = (l: ListTimes, p: number[]) => inList(l, [p[0] + 60, p[1] + 8]);
  const stops: Array<{ t: number; at: Pt; dur?: number }> = [
    { t: 0, at: off },
    { t: CHAT.turns[0].send - 0.06, at: on(spot(wide, "claude", "send")), dur: 0.62 },
    { t: a.open - 0.08, at: on(spot(wide, "claude", "model")), dur: 0.7 },
    { t: 13.98 - 0.06, at: inList(a, R.openai), dur: 0.42 },
    { t: 14.5 - 0.06, at: inList(a, R.gemini), dur: 0.36 },
    { t: PICK[0] - 0.1, at: row(a, GEO.row.gemini), dur: 0.38 },
    { t: CHAT.turns[1].send - 0.06, at: on(spot(wide, "gemini", "send")), dur: 0.7 },
    { t: b.open - 0.08, at: on(spot(wide, "gemini", "model")), dur: 0.7 },
    { t: 18.98 - 0.08, at: inList(b, R.free), dur: 0.5 },
    { t: PICK[1] - 0.14, at: row(b, GEO.row.free), dur: 0.7 },
    { t: CHAT.turns[2].send - 0.06, at: on(spot(wide, "free", "send")), dur: 0.62 },
    { t: T.big - 0.1, at: on(bigSpot(wide)), dur: 0.72 },
    { t: T.big + 0.95, at: off, dur: 0.7 },
  ];
  const cur = pointer(t, stops);
  const click = [CHAT.turns[0].send, a.open, 13.98, 14.5, PICK[0], CHAT.turns[1].send, b.open, 18.98, PICK[1], CHAT.turns[2].send, T.big].filter((x) => t >= x - 0.02).pop();
  return cur.y < H + 40 ? <Cursor x={cur.x} y={cur.y} size={44} clickAge={click === undefined ? null : ((t - click) * 60) / 1.9} ring="#ffffff" /> : null;
};

const Story: React.FC<SceneProps> = (p) => {
  const { t, W, H, wide } = p;
  const fields = [
    { at: T.many, a: "#f77fc0", b: "#cf3f98" },
    { at: T.zero, a: "#ffab45", b: "#e0690f" },
    { at: T.chat, a: "#7f60ff", b: "#5b38ef" },
    { at: T.free, a: "#1fc98a", b: "#0b8a5e" },
    { at: T.rain, a: "#45bdf7", b: "#156fe6" },
  ];
  const heads: Array<{ text: string; from: number; to?: number }> = [
    { text: "Bring your own AI plans", from: T.push + 0.35, to: T.many - 0.14 },
    { text: "200+ model providers", from: T.many + 0.14, to: T.chat - 0.16 },
    { text: "Switch models in one chat", from: T.chat + 0.16, to: T.free - 0.16 },
    { text: "No AI plan? Start free", from: T.free + 0.14, to: T.rain - 0.16 },
    { text: "Free Models do real work", from: T.rain + 0.14, to: T.big - 0.02 },
    { text: "Every model. One workspace", from: T.big + 0.3 },
  ];
  const l = lists(W, wide);
  return (
    <AbsoluteFill>
      <Field from="#45bdf7" to="#156fe6" />
      {fields.map((f) => <CircleIn key={f.at} t={t} start={f.at} dur={0.85} at={{ x: W / 2, y: MID }} w={W} h={H} lead={C.lilac}><Field from={f.a} to={f.b} /></CircleIn>)}
      {heads.map((x) => <Head key={x.text} t={t} {...headAt(wide, W, x.text)} lines={[x.text]} inAt={x.from} outAt={x.to} dot="#fff" />)}
      <AppFrame {...p} />
      <ModelList t={t} l={l[0]} />
      <ModelList t={t} l={l[1]} />
      <Small {...p} />
      <Makers {...p} />
      <Pointer {...p} />
    </AbsoluteFill>
  );
};

export const ByosAd: React.FC = () => {
  const ready = useFontsReady();
  const frame = useCurrentFrame();
  const { fps, width: W, height: H } = useVideoConfig();
  if (!ready) return null;
  const t = frame / fps;
  const p = { t, W, H, wide: W > H };
  const v = windowOf(0, W, p.wide);
  const { k, z } = p.wide ? PLANS.wide : PLANS.square;
  // The logos of the plans go to the first three tiles.
  const to = [0, 1, 2].map((i) => { const r = GEO[k][i]; return { x: v.x + (r[0] + 32) * z, y: v.y + (r[1] + r[3] / 2) * z, size: 33 * z }; });
  return (
    <AbsoluteFill style={{ background: "#5b38ef", WebkitFontSmoothing: "antialiased" }}>
      <Field from="#7f60ff" to="#5b38ef" />
      {t < T.push + 0.95 ? <Hook {...p} outAt={T.push} /> : null}
      <CircleIn t={t} start={T.push + 0.06} dur={0.8} at={{ x: W / 2, y: MID }} w={W} h={H} lead={C.lilac} mask>
        {t < T.end + 0.95 ? <Story {...p} /> : null}
      </CircleIn>
      <Logos t={t} W={W} wide={p.wide} at={T.push} to={[...to, null]} />
      <EndCard {...p} start={T.end} seconds={BYOS_SECONDS} from={{ x: W / 2, y: MID }} note="Bring your plan, or start free" handle="@daex_dev" />
    </AbsoluteFill>
  );
};
