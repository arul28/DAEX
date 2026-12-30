import React from "react";
import { AbsoluteFill, Img, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import { Cursor } from "../kit/Cursor";
import { FONT } from "../kit/brand";
import { ease } from "../kit/timing";
import film from "./leads/film.json";
import { Flight, Hook } from "./leads/Hook";
import { C, CircleIn, Head, HEAD_TRACK, HEAD_WEIGHT, mix, pointer, spr, textW, tw, type Pt } from "./ios/base";
import { EndCard, Field, useFontsReady } from "./ios/End";
import { AppWindow, type Rect } from "./ios/Real";

/**
 * "Talk to one Lead." The windows and the list of threads are the real DAEX app,
 * filmed frame by frame with a clock that the film script moves (README, "DAEX Leads").
 * The number of a picture is its frame in this video. All times are seconds.
 */
const T = { win: 2.5, split: 6.42, cloud: 10.42, city: 12.78, idea: 16.15, grow: 21.52, end: 25.75 };
export const LEADS_SECONDS = 28.7;
const MID = 612;
const Z = 2.2;
const CLICK = { lead: 3.75, send: 6.15, threads: 10.35, send2: 17.85, open: 21.44 };

type SceneProps = { t: number; f: number; W: number; H: number; wide: boolean };
const box = (W: number, w: number, h: number): Rect => ({ x: Math.round((W - w) / 2), y: Math.round(MID - h / 2), w, h });
const windowOf = (W: number, wide: boolean) => (wide ? box(W, 1716, 847) : box(W, 990, 880));
const headAt = (wide: boolean, W: number, text: string) => {
  const max = W - (wide ? 160 : 84);
  const size = wide ? 92 : 78;
  const w = textW(text, size, HEAD_WEIGHT, HEAD_TRACK) + size * 0.22;
  return { cx: W / 2, cy: wide ? 98 : 96, size: Math.floor(Math.min(size, (size * max) / w)) };
};
const clampF = (f: number, a: number, b: number) => Math.max(a, Math.min(b, f));
const shot = (dir: string, f: number, ext = "jpg") => staticFile(`leads/${dir}/${String(f).padStart(4, "0")}.${ext}`);

/** One picture of the app, 1:1 in the window. */
const App: React.FC<{ f: number; wide: boolean }> = ({ f, wide }) => <Img src={shot(wide ? "wide" : "sq", f)} style={{ position: "absolute", left: 0, top: 0, width: wide ? 1716 : 990, height: wide ? 847 : 880, display: "block" }} />;

/** The start page, then the chat comes up over it. */
const SENT = 6.24;
const Chat: React.FC<SceneProps> = ({ t, f, W, H, wide }) => {
  const v = windowOf(W, wide);
  const rise = (1 - tw(t, T.win + 0.1, T.win + 0.82, ease.out)) * (H - 180);
  const q = tw(t, SENT, SENT + 0.44, ease.inOut);
  return (
    <AppWindow view={v} dy={rise}>
      {q < 1 ? <div style={{ position: "absolute", inset: 0, transform: `translateY(${-0.28 * v.h * q}px)` }}><App f={clampF(f, 174, 371)} wide={wide} /></div> : null}
      {q > 0 ? <div style={{ position: "absolute", inset: 0, ...(q < 1 ? { transform: `translateY(${(1 - q) * v.h}px)`, boxShadow: "0 -30px 70px rgba(0,0,0,0.75)" } : {}) }}><App f={clampF(f, 408, 622)} wide={wide} /></div> : null}
    </AppWindow>
  );
};

/** The new idea and the answer. The messages of the answer push the messages before them up. */
const ANSWER = { at: 20.12, dur: 0.5, before: 1205, after: 1262 };
/** Where the app jumps to a new row: the first frame after the jump, its distance, and the empty space above the first row after it, in pixels (16:9, 1:1). */
const ROWS = [{ f: 1075, d: [117, 139], gap: [72, 48] }, { f: 1110, d: [101, 101], gap: [87, 118] }, { f: 1143, d: [29, 29], gap: [58, 89] }];
const Idea: React.FC<SceneProps> = ({ t, f, W, wide }) => {
  const v = windowOf(W, wide);
  const q = tw(t, ANSWER.at, ANSWER.at + ANSWER.dur, ease.inOut);
  // The part of the chat between the title bar and the prompt box.
  const top = 88;
  const h = (wide ? 596 : 628) - top;
  const part = (n: number, y: number) => <div key={n} style={{ position: "absolute", left: 0, top: 0, width: v.w, height: h, transform: `translateY(${y}px)`, overflow: "hidden" }}><div style={{ position: "absolute", left: 0, top: -top }}><App f={n} wide={wide} /></div></div>;
  // A new row moves the messages up in 0.3 s; the rows before it stay above the new ones.
  const row = ROWS.find((r) => f >= r.f && f < r.f + 18);
  const d = row ? row.d[wide ? 0 : 1] : 0;
  const low = row ? Math.round(d * (1 - ease.inOut((f - row.f + 1) / 19))) : 0;
  return (
    <AppWindow view={v}>
      <App f={q > 0 ? Math.max(ANSWER.after, Math.min(f, 1290)) : clampF(f, 972, ANSWER.before)} wide={wide} />
      {row && low > 0 ? (
        <div style={{ position: "absolute", left: 0, top, width: v.w, height: h, overflow: "hidden", background: "#0f0f11" }}>
          {part(f, low)}
          <div style={{ position: "absolute", left: 0, top: 0, width: v.w, height: low + row.gap[wide ? 0 : 1], overflow: "hidden", background: "#0f0f11" }}>{part(row.f - 1, low - d)}</div>
        </div>
      ) : null}
      {q > 0 && q < 1 ? <div style={{ position: "absolute", left: 0, top, width: v.w, height: h, overflow: "hidden", background: "#0f0f11" }}>{part(ANSWER.before, -q * h)}{part(ANSWER.after, (1 - q) * h)}</div> : null}
    </AppWindow>
  );
};

/** The list of the threads that the Lead manages. */
const LIST = { w: 653, h: 862, z: 2.25 };
const List: React.FC<SceneProps & { at: Pt; from: number }> = ({ t, f, at, from }) => {
  const n = clampF(f, 625, 1008);
  const rows = film.list[n - 624];
  const h = rows[1] * LIST.z;
  const p = spr(t - from, 1.7, 0.82);
  const rest = Math.abs(p - 1) < 0.0006;
  return (
    <div style={{ position: "absolute", left: 0, top: 0, width: LIST.w, height: h, borderRadius: 36, overflow: "hidden", background: "rgb(22,22,24)", boxShadow: "0 60px 110px -40px rgba(2,10,50,0.85), 0 0 0 1.5px rgba(255,255,255,0.18)", isolation: "isolate", transform: rest ? `translate(${at.x}px,${at.y}px)` : `translate(${at.x}px,${at.y + (1 - p) * 90}px) scale(${mix(0.86, 1, p)})`, transformOrigin: "50% 0%", opacity: Math.min(1, p * 2.4) }}>
      <div style={{ position: "absolute", left: 0, top: 0, width: LIST.w, height: Math.min(h, rows[0] * LIST.z - 3), borderRadius: "36px 36px 34px 34px", overflow: "hidden" }}>
        <Img src={shot("list", n)} style={{ position: "absolute", left: 0, top: 0, width: LIST.w, height: 864, display: "block" }} />
      </div>
    </div>
  );
};

const CLAUDE = "claude-color";
const GEMINI = "gemini-color";
const PARTS = [
  { text: "Downtown", logo: CLAUDE },
  { text: "Harbour", logo: GEMINI },
  { text: "Park", logo: CLAUDE },
  { text: "Old town", logo: GEMINI },
  { text: "Trains and cars", logo: CLAUDE },
];
/** The city that the agents build, with the name of the agent on each part. */
const Building: React.FC<SceneProps & { x: number; from: number; step: number }> = ({ t, f, wide, x, from, step }) => {
  const tags = wide ? film.tagsWide : film.tagsSq;
  const n = clampF(f, wide ? 640 : 774, 1012);
  // The plates fall from below the headline, so nothing crosses it.
  const soft = t < (wide ? 11.8 : 14.05) ? "linear-gradient(180deg, transparent 150px, #000 270px)" : undefined;
  return (
    <>
      <Img src={shot(wide ? "build-wide" : "build-sq", n, "webp")} style={{ position: "absolute", left: x, top: 0, width: wide ? 1120 : 1080, height: 1080, display: "block", maskImage: soft, WebkitMaskImage: soft }} />
      {PARTS.map((p, i) => {
        const q = spr(t - from - i * step, 2.1, 0.66);
        if (q <= 0) return null;
        const rest = Math.abs(q - 1) < 0.0006;
        return (
          <div key={p.text} style={{ position: "absolute", left: 0, top: 0, width: 0, height: 0, transform: `translate(${x + tags[i][0]}px,${tags[i][1]}px)` }}>
            <div style={{ position: "absolute", left: 0, bottom: 0, transform: `translateX(-50%) ${rest ? "" : `scale(${q})`}`, transformOrigin: "50% 100%", display: "flex", alignItems: "center", gap: 12, height: 62, padding: "0 24px 0 16px", borderRadius: 31, background: "#fff", boxShadow: "0 14px 26px -10px rgba(0,14,50,0.75)", fontFamily: FONT.sans, fontWeight: 640, fontSize: 35, letterSpacing: "-0.03em", color: C.ink, whiteSpace: "nowrap" }}>
              <Img src={staticFile(`providers/${p.logo}.svg`)} style={{ width: 36, height: 36, display: "block" }} />{p.text}
            </div>
          </div>
        );
      })}
    </>
  );
};

/** The picture in the answer opens to the full frame, and the city is alive. */
const City: React.FC<SceneProps> = ({ t, f, W, H, wide }) => {
  if (t < T.grow) return null;
  const v = windowOf(W, wide);
  const [x, y, w, h] = wide ? film.pictureWide : film.pictureSq;
  const a = { x: v.x + x * Z, y: v.y + y * Z, w: w * Z, h: h * Z };
  const q = tw(t, T.grow, T.grow + 0.8, ease.inOut);
  const s = mix(a.w / W, 1, q);
  const r = { x: mix(a.x, 0, q), y: mix(a.y, 0, q) };
  const n = clampF(f, 1284, 1590);
  if (q >= 1) return <Img src={shot(wide ? "final-wide" : "final-sq", n)} style={{ position: "absolute", left: 0, top: 0, width: W, height: H, display: "block" }} />;
  return (
    <>
      <AbsoluteFill style={{ background: "#07050f", opacity: 0.5 * q }} />
      <div style={{ position: "absolute", left: 0, top: 0, width: W, height: H, transformOrigin: "0 0", transform: `translate(${r.x}px,${r.y}px) scale(${s})`, borderRadius: (mix(35, 0, tw(q, 0.6, 1)) / s) , overflow: "hidden", boxShadow: `0 ${50 / s}px ${110 / s}px ${-30 / s}px rgba(0,0,0,0.7)` }}>
        <Img src={shot(wide ? "final-wide" : "final-sq", n)} style={{ position: "absolute", left: 0, top: 0, width: W, height: H, display: "block" }} />
      </div>
    </>
  );
};

const Pointer: React.FC<SceneProps> = ({ t, W, H, wide }) => {
  const v = windowOf(W, wide);
  const s = wide ? film.spotsWide : film.spotsSq;
  const on = (p: number[]): Pt => ({ x: v.x + p[0] * Z, y: v.y + p[1] * Z });
  const off = { x: W / 2 + (wide ? 300 : 240), y: H + 60 };
  const [x, y, w, h] = wide ? film.pictureWide : film.pictureSq;
  const cur = pointer(t, [
    { t: 0, at: off },
    { t: CLICK.lead - 0.12, at: on(s.lead), dur: 0.62 },
    { t: CLICK.lead + 0.95, at: { x: on(s.send1).x - (wide ? 90 : 60), y: on(s.send1).y + (wide ? 150 : 120) }, dur: 0.7 },
    { t: CLICK.send - 0.08, at: on(s.send1), dur: 0.42 },
    { t: CLICK.send + 0.95, at: off, dur: 0.7 },
    { t: CLICK.threads - 0.1, at: on(s.threads), dur: 0.72 },
    { t: CLICK.threads + 0.75, at: off, dur: 0.6 },
    { t: CLICK.send2 - 0.1, at: on(s.send2), dur: 0.7 },
    { t: CLICK.send2 + 0.95, at: off, dur: 0.7 },
    { t: CLICK.open - 0.08, at: on([x + w * 0.62, y + h * 0.6]), dur: 0.66 },
    { t: CLICK.open + 0.95, at: off, dur: 0.7 },
  ]);
  const click = [CLICK.lead, CLICK.send, CLICK.threads, CLICK.send2, CLICK.open].filter((k) => t >= k - 0.02).pop();
  return cur.y < H + 40 ? <Cursor x={cur.x} y={cur.y} size={44} clickAge={click === undefined ? null : ((t - click) * 60) / 1.9} ring="#ffffff" /> : null;
};

const Story: React.FC<SceneProps> = (p) => {
  const { t, W, H, wide } = p;
  const v = windowOf(W, wide);
  const mid = { x: W / 2, y: MID };
  const s = wide ? film.spotsWide : film.spotsSq;
  const press = { x: v.x + s.threads[0] * Z, y: v.y + s.threads[1] * Z };
  const heads: Array<{ text: string; from: number; to?: number }> = [
    { text: "Give your Lead one goal", from: T.win + 0.35, to: T.split - 0.12 },
    { text: "It splits up the work", from: T.split + 0.14, to: T.cloud - 0.14 },
    { text: "Cloud agents build in parallel", from: T.cloud + 0.18, to: T.idea - 0.14 },
    { text: "New idea? Just tell the Lead", from: T.idea + 0.18, to: 19.78 },
    { text: "You get one finished result", from: 20.0 },
  ];
  const listAt = wide ? { x: 92, y: MID - LIST.h / 2 } : { x: Math.round((W - LIST.w) / 2), y: MID - LIST.h / 2 };
  return (
    <AbsoluteFill>
      <Field from="#1fc98a" to="#0b8a5e" />
      <CircleIn t={t} start={T.split} dur={0.85} at={mid} w={W} h={H} lead={C.lilac}><Field from="#f77fc0" to="#cf3f98" /></CircleIn>
      {t < T.cloud + 0.95 ? <Chat {...p} /> : null}
      <CircleIn t={t} start={T.cloud} dur={0.8} at={press} w={W} h={H} lead={C.lilac} mask>
        <Field {...(wide ? { from: "#45bdf7", to: "#156fe6" } : { from: "#ffab45", to: "#e0690f" })} />
        {t < T.idea + 0.95 ? (wide ? <Building {...p} x={786} from={12.3} step={0.3} /> : null) : null}
        {t < (wide ? T.idea : T.city) + 0.95 ? <List {...p} at={listAt} from={T.cloud + 0.1} /> : null}
      </CircleIn>
      {wide ? null : (
        <CircleIn t={t} start={T.city} dur={0.8} at={mid} w={W} h={H} lead={C.lilac} mask>
          <Field from="#45bdf7" to="#156fe6" />
          {t < T.idea + 0.95 ? <Building {...p} x={0} from={14.05} step={0.2} /> : null}
        </CircleIn>
      )}
      <CircleIn t={t} start={T.idea} dur={0.8} at={mid} w={W} h={H} lead={C.lilac} mask>
        <Field from="#7f60ff" to="#5b38ef" />
        <Idea {...p} />
      </CircleIn>
      {heads.map((x) => <Head key={x.text} t={t} {...headAt(wide, W, x.text)} lines={[x.text]} inAt={x.from} outAt={x.to} dot="#fff" />)}
      <City {...p} />
      <Head t={t} {...headAt(wide, W, "One chat. Five agents. Done")} lines={["One chat. Five agents. Done"]} inAt={23.6} dot="#ffd65a" />
      <Pointer {...p} />
    </AbsoluteFill>
  );
};

export const LeadsAd: React.FC = () => {
  const ready = useFontsReady();
  const f = useCurrentFrame();
  const { fps, width: W, height: H } = useVideoConfig();
  if (!ready) return null;
  const t = f / fps;
  const p = { t, f, W, H, wide: W > H };
  const v = windowOf(W, p.wide);
  const tab = p.wide ? { x: 459.5, y: 50.8 } : { x: 294, y: 50.8 };
  return (
    <AbsoluteFill style={{ background: "#5b38ef", WebkitFontSmoothing: "antialiased" }}>
      <Field from="#7f60ff" to="#5b38ef" />
      {t < T.win + 0.95 ? <Hook {...p} outAt={T.win} /> : null}
      <CircleIn t={t} start={T.win + 0.04} dur={0.8} at={{ x: W / 2, y: 545 }} w={W} h={H} lead={C.lilac} mask>
        {t < T.end + 0.95 ? <Story {...p} /> : null}
      </CircleIn>
      <Flight {...p} at={T.win} to={{ x: v.x + tab.x * Z, y: v.y + tab.y * Z }} />
      <EndCard {...p} start={T.end} seconds={LEADS_SECONDS} from={{ x: W / 2, y: MID }} note="Coming next release" handle="@daex_dev" />
    </AbsoluteFill>
  );
};
