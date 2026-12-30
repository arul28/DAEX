import React from "react";
import { AbsoluteFill, useCurrentFrame, useVideoConfig } from "remotion";
import { Cursor } from "../kit/Cursor";
import { ease } from "../kit/timing";
import { C, CircleIn, Head, mix, pointer, spr, tw, type Pt } from "./ios/base";
import { EndCard, Field, useFontsReady } from "./ios/End";
import { AppWindow, frameAt, onStage, type Cam, type Rect, type Stop, type View } from "./ios/Real";
import { Density } from "./sync/parts";
import { Hook, otterAt } from "./upstream/Hook";
import { BLOCK, CHAT, ChatEnd, ChatRun, CHIP, Code, Diff, DIFF, FRAME, Home, homeOtter, homeStart, LAUNCH, PANE, POP, Review, ROW, sendAt, Tasks, TERM, Terminal, type EndTimes, type HomeTimes, type ReviewTimes, type RunTimes, type TaskTimes, type TermTimes } from "./upstream/Pages";
import { cut, Otter, Shot } from "./upstream/parts";

/**
 * "Your AI plan helps open source." The opening is drawn. The windows are the real
 * DAEX app with the real open issues of a real project, and the change, the tests and
 * the terminal output are real. All times are seconds. 60 fps, 16:9 and 1:1.
 */
const T = {
  push: 2.35,
  tasks: 4.95,
  lift: 6.9,
  plan: 8.1,
  pop: { up: 9.05, back: 10.3, home: 10.62 },
  work: 11.3,
  diff: 13.35,
  term: 15.75,
  end1: 19.45,
  review: 22.25,
  end: 25.45,
};
const HOME: HomeTimes = { dots: 3.12, says: 3.62, press: 4.85 };
const TASK: TaskTimes = { scroll: 5.4, stop: 6.35, hover: 6.5, press: 6.8, chip: 9.0, pick: 10.2, launch: 11.18 };
const RUN: RunTimes = { ask: 11.62, one: 12.0, two: 12.5, working: 12.85 };
const TERMS: TermTimes = { print: 16.0, wipe: 17.25, wiped: 18.1 };
const LAST: EndTimes = { one: 19.72, two: 20.1, type: 20.55, typeDur: 0.42, send: 21.25, done: 21.55 };
const AFTER: ReviewTimes = { says: 22.62, block: 24.1 };
export const UPSTREAM_SECONDS = 28.4;
const MID = 612;

type SceneProps = { t: number; W: number; H: number; wide: boolean };
const headAt = (wide: boolean, W: number) => ({ cx: W / 2, cy: wide ? 98 : 100, size: wide ? 92 : 78 });
const centred = (W: number, w: number, h: number, cy = MID): Rect => ({ x: Math.round((W - w) / 2), y: Math.round(cy - h / 2), w: Math.round(w), h: Math.round(h) });
const fit = (W: number, app: Rect, z: number, cy = MID): { app: Rect; box: Rect } => {
  const b = centred(W, app.w * z, app.h * z, cy);
  return { app: { ...app, h: (b.h * app.w) / b.w }, box: b };
};

// ── The pages of the window, one after the other, and the camera on each ──

const MAP = { x: 30, y: 336, w: 626, h: 356 };
type Page = { from: number; stops: Stop[]; draw: (t: number) => React.ReactNode };
const pagesOf = (wide: boolean, W: number): Page[] => {
  const c = wide ? CHAT.wide : CHAT.square;
  const term = wide ? TERM.wide : TERM.square;
  const side = { x: FRAME.x + 1, y: FRAME.y + 1, w: FRAME.w - 2, h: FRAME.h - 2 };
  return [
    { from: 0, stops: [{ t: 0, ...(wide ? fit(W, { x: 0, y: 36, w: 640, h: 249 }, 2.5) : fit(W, { x: 0, y: 36, w: 480, h: 325 }, 1000 / 480)) }], draw: (t) => <Home t={t} k={HOME} wide={wide} /> },
    {
      from: T.tasks,
      stops: wide
        ? [{ t: 0, ...fit(W, { x: 0, y: 46, w: 1060, h: 572 }, 1.5) }, { t: T.plan - 0.12, dur: 0.75, ...fit(W, side, 1.72) }]
        : [{ t: 0, ...fit(W, PANE, 2.3) }, { t: T.plan - 0.12, dur: 0.75, ...fit(W, side, 1000 / 631.25) }],
      draw: (t) => <Tasks t={t} k={TASK} wide={wide} popBack={T.pop.home} />,
    },
    { from: T.work, stops: [{ t: 0, ...fit(W, { x: 0, y: 0, w: c.w, h: c.run }, wide ? 1.9 : 1.82) }], draw: (t) => <ChatRun t={t} k={RUN} wide={wide} /> },
    { from: T.term, stops: [{ t: 0, ...fit(W, { x: 0, y: 0, ...term }, 1) }], draw: (t) => <Terminal t={t} k={TERMS} wide={wide} /> },
    { from: T.end1, stops: [{ t: 0, ...fit(W, { x: 0, y: 0, w: c.w, h: c.end }, wide ? 2 : 2.05) }], draw: (t) => <ChatEnd t={t} k={LAST} wide={wide} /> },
    {
      from: T.review,
      stops: wide
        ? [{ t: 0, ...fit(W, { x: 0, y: 100, w: 652, h: 240 }, 2.4) }, { t: 23.55, dur: 0.68, ...fit(W, MAP, 1.88, 515) }]
        : [{ t: 0, ...fit(W, { x: 0, y: 100, w: 652, h: 592 }, 1.5) }, { t: 23.55, dur: 0.68, ...fit(W, MAP, 1.595, 529) }],
      draw: (t) => <Review t={t} k={AFTER} />,
    },
  ];
};
const PAGES = { wide: pagesOf(true, 1920), square: pagesOf(false, 1080) };
const pageFrame = (i: number, t: number, wide: boolean) => frameAt(t, (wide ? PAGES.wide : PAGES.square)[i].stops);
const lerpView = (a: View, b: View, p: number): View => ({ x: mix(a.x, b.x, p), y: mix(a.y, b.y, p), w: mix(a.w, b.w, p), h: mix(a.h, b.h, p) });
const MORPH = 0.5;

/** The camera of a page inside the window. At rest the page is on whole pixels. */
const Under: React.FC<{ cam: Cam; k?: number; children: React.ReactNode }> = ({ cam, k = 1, children }) => (
  <div style={{ position: "absolute", left: 0, top: 0, width: 0, height: 0, transformOrigin: "0 0", transform: `translate(${-cam.x * cam.z * k}px,${-cam.y * cam.z * k}px) scale(${cam.z * k})` }}>
    <Density.Provider value={cam.z * k}>{children}</Density.Provider>
  </div>
);

const span = (t: number, a: number, b: number, soft = 0.32) => tw(t, a, a + soft, ease.soft) * (1 - tw(t, b, b + soft, ease.soft));
/** How dark the window is while a card is in front of it. */
const dimAt = (t: number) => 0.55 * Math.max(span(t, T.lift, T.plan - 0.2), span(t, T.pop.up, T.pop.back), span(t, T.diff, T.term));

const AppFrame: React.FC<SceneProps> = ({ t, H, wide }) => {
  const pages = wide ? PAGES.wide : PAGES.square;
  const i = pages.reduce((n, p, j) => (t >= p.from ? j : n), 0);
  const now = pageFrame(i, t, wide);
  const old = i > 0 ? pageFrame(i - 1, t, wide) : now;
  const m = i > 0 ? tw(t, pages[i].from, pages[i].from + MORPH, ease.inOut) : 1;
  const view = m < 1 ? lerpView(old.view, now.view, m) : now.view;
  const rise = (1 - tw(t, T.push + 0.12, T.push + 0.85, ease.out)) * (H - 180);
  const dim = dimAt(t);
  return (
    <AppWindow view={view} dy={rise}>
      <div style={{ position: "absolute", inset: 0, background: "#0f1417" }} />
      <Under cam={now.cam} k={view.w / now.view.w}>{pages[i].draw(t)}</Under>
      {m < 1 ? <div style={{ position: "absolute", inset: 0, opacity: 1 - tw(m, 0.1, 0.7, ease.soft), background: "#0f1417" }}><Under cam={old.cam} k={view.w / old.view.w}>{pages[i - 1].draw(t)}</Under></div> : null}
      {dim > 0 ? <div style={{ position: "absolute", inset: 0, background: "#05030f", opacity: dim }} /> : null}
    </AppWindow>
  );
};

/** The otter leaves the river, shakes, and takes its place on the first page. */
const Swimmer: React.FC<SceneProps> = ({ t, W, wide }) => {
  if (t < T.push || t > T.tasks + 0.4) return null;
  const f = pageFrame(0, t, wide);
  const a = otterAt(T.push, W);
  const h = homeOtter(wide);
  const b = onStage(f.view, f.cam, h);
  const p = tw(t, T.push, T.push + 0.85, ease.inOut);
  const up = Math.sin(Math.PI * p);
  const shake = Math.sin((t - T.push) * 44) * 9 * tw(t, T.push + 0.12, T.push + 0.3) * (1 - tw(t, T.push + 0.5, T.push + 0.95));
  const m = tw(t, T.tasks, T.tasks + MORPH, ease.inOut);
  const g = t - HOME.press;
  const thinking = t >= HOME.dots - 0.1 && t < HOME.says;
  return <Otter mood={t < HOME.dots - 0.1 ? "done" : thinking ? "thinking" : "idle"} age={t < HOME.dots - 0.1 ? a.age + t - T.push : thinking ? t - HOME.dots + 0.45 : t - HOME.says} x={mix(a.x, b.x, p)} y={mix(a.y, b.y, p) - up * 120} size={mix(a.size, h.size * f.cam.z, p) * (1 + 0.16 * up)} r={mix(a.r, 0, p) + shake} sy={g > 0 && g < 0.3 ? 1 - 0.07 * Math.sin((g / 0.3) * Math.PI) : 1} o={1 - tw(m, 0.1, 0.6, ease.soft)} />;
};

// ── The cards that come forward ──

const Card: React.FC<{ x: number; y: number; w: number; h: number; s: number; r: number; far: number; o?: number; rest: boolean; bg?: string; children: React.ReactNode }> = ({ x, y, w, h, s, r, far, o = 1, rest, bg = "#0d1016", children }) => {
  const at = rest ? { x: Math.round(x - (w * s) / 2), y: Math.round(y - (h * s) / 2) } : { x: x - (w * s) / 2, y: y - (h * s) / 2 };
  return <div style={{ position: "absolute", left: 0, top: 0, width: w, height: h, transformOrigin: "0 0", transform: `translate(${at.x}px,${at.y}px) scale(${s})`, borderRadius: r, overflow: "hidden", opacity: o, background: bg, boxShadow: `0 ${16 * far}px ${32 * far}px -${6 * far}px rgba(6,1,30,${0.85 * far}), 0 0 0 ${0.6 * far}px rgba(255,255,255,0.35)` }}><Density.Provider value={s}>{children}</Density.Provider></div>;
};

/** The issue comes forward out of the list, and then becomes the page of the issue. */
const Issue: React.FC<SceneProps> = ({ t, W, wide }) => {
  const back = T.plan - 0.12;
  if (t < T.lift || t > back + 0.5) return null;
  const f = pageFrame(1, t, wide);
  const p = tw(t, T.lift, T.lift + 0.5, ease.inOut);
  const q = tw(t, back, back + 0.5, ease.inOut);
  const c = cut("row");
  const s = mix(mix(f.cam.z, wide ? 3.6 : 2.7, p), f.cam.z * 1.3, q);
  const a = onStage(f.view, f.cam, { x: ROW(wide).x + c.w / 2, y: ROW(wide).y + c.h / 2 });
  const b = onStage(f.view, f.cam, { x: 660, y: 186 });
  return <Card x={mix(mix(a.x, W / 2, p), b.x, q)} y={mix(mix(a.y, MID, p), b.y, q)} w={c.w} h={c.h} s={s} r={12} far={p * (1 - q)} o={1 - tw(q, 0.45, 1, ease.soft)} rest={p >= 1 && q <= 0} bg="#24272d"><Shot n="row" /></Card>;
};

const popAt = (t: number, W: number, wide: boolean) => {
  const f = pageFrame(1, t, wide);
  const p = tw(t, T.pop.up, T.pop.up + 0.42, ease.inOut) * (1 - tw(t, T.pop.back, T.pop.home, ease.inOut));
  const chip = onStage(f.view, f.cam, CHIP);
  const s = mix(f.cam.z * 0.3, wide ? 1.8 : 1.7, p);
  return { p, s, x: mix(chip.x + 0.5 * POP.w * s * (1 - p), W / 2, p), y: mix(chip.y - 0.5 * POP.h * s, MID, p) };
};
const Models: React.FC<SceneProps> = ({ t, W, wide }) => {
  if (t < T.pop.up || t > T.pop.home) return null;
  const a = popAt(t, W, wide);
  return <Card x={a.x} y={a.y} w={POP.w} h={POP.h} s={a.s} r={18} far={a.p} o={Math.min(1, a.p * 5)} rest={a.p >= 1} bg="#10131b"><Shot n={t >= TASK.pick - 0.2 ? "pop1" : "pop0"} /></Card>;
};

/** The panel of the change for the square video: its title, its files in two columns, its code. */
const Narrow: React.FC<{ t: number; at: number }> = ({ t, at }) => {
  const s = 1.66;
  const file = 1.85 / s;
  const head = 1.7 / s;
  const put = (x: number, y: number, z: number, node: React.ReactNode) => <div style={{ position: "absolute", left: Math.round(x * s) / s, top: Math.round(y * s) / s, width: 0, height: 0, transform: `scale(${z})`, transformOrigin: "0 0" }}><Density.Provider value={z * s}>{node}</Density.Provider></div>;
  return (
    <>
      {put(0, 5, head, <Shot n="dhl" />)}
      {put(550 - 100 * head, 5, head, <Shot n="dhr" />)}
      {[0, 1, 2, 3].map((i) => <React.Fragment key={i}>{put(i % 2 ? 278 : 0, 46 + (i > 1 ? 43 : 0), file, <Shot n={`file${i}` as "file0"} />)}</React.Fragment>)}
      <div style={{ position: "absolute", left: 0, top: Math.round(137.4 * s) / s, width: 550, height: 398 }}><Code t={t} at={at} /></div>
    </>
  );
};

/** The change comes up in front of the chat. The square video shows its files above its code. */
const Change: React.FC<SceneProps> = ({ t, W, H, wide }) => {
  if (t < T.diff || t > T.term + 0.5) return null;
  const at = T.diff + 0.42;
  const gone = tw(t, T.term - 0.04, T.term + 0.34, ease.in);
  const card = (i: number, w: number, h: number, s: number, x: number, y: number, r: number, node: React.ReactNode) => {
    const p = spr(t - T.diff - 0.04 - i * 0.05, 1.35, 0.82);
    const rest = p > 0.9995 && gone === 0;
    return <Card key={i} x={x} y={(rest ? y : mix(H + (h * s) / 2 + 40, y, p)) + gone * (H - y + (h * s) / 2 + 80)} w={w} h={h} s={s} r={r} far={1} rest={rest} bg="#0f1417">{node}</Card>;
  };
  if (wide) return card(0, DIFF.w, DIFF.h, 1.9, W / 2, MID, 16, <Diff t={t} at={at} />);
  return card(0, 550, 535.4, 1.66, W / 2, 164 + 444, 16, <Narrow t={t} at={at} />);
};

/** The pull request waits for its review: the last row of the app. */
const Waits: React.FC<SceneProps> = ({ t, W, H, wide }) => {
  const at = AFTER.block + 0.2;
  if (t < at) return null;
  const c = cut("wait");
  const s = wide ? 1.94 : 1.65;
  const y = wide ? 957 : 908;
  const p = spr(t - at, 1.35, 0.82);
  const rest = p > 0.9995;
  return <Card x={W / 2} y={rest ? y : mix(H + 160, y, p)} w={c.w} h={c.h} s={s} r={14} far={1} rest={rest}><Shot n="wait" /></Card>;
};

const Pointer: React.FC<SceneProps> = ({ t, W, H, wide }) => {
  const on = (i: number, at: number, p: Pt) => { const f = pageFrame(i, at, wide); return onStage(f.view, f.cam, p); };
  const off = { x: W / 2 + (wide ? 420 : 260), y: H + 60 };
  const row = ROW(wide);
  const pop = popAt(T.pop.up + 0.6, W, wide);
  const stops: Array<{ t: number; at: Pt; dur?: number }> = [
    { t: 0, at: off },
    { t: HOME.press - 0.1, at: on(0, HOME.press, homeStart(wide)), dur: 0.62 },
    { t: TASK.press - 0.12, at: on(1, TASK.press, { x: row.x + row.w * 0.62, y: row.y + row.h * 0.62 }), dur: 0.7 },
    { t: T.lift + 0.62, at: off, dur: 0.5 },
    { t: TASK.chip - 0.06, at: on(1, TASK.chip, CHIP), dur: 0.5 },
    { t: TASK.pick - 0.1, at: { x: pop.x + (POP.pick.x - POP.w / 2) * pop.s, y: pop.y + (POP.pick.y - POP.h / 2) * pop.s }, dur: 0.62 },
    { t: TASK.launch - 0.1, at: on(1, TASK.launch, LAUNCH), dur: 0.62 },
    { t: TASK.launch + 0.75, at: off, dur: 0.5 },
    { t: LAST.type - 0.1, at: off },
    { t: LAST.send - 0.08, at: on(4, LAST.send, sendAt(wide)), dur: 0.55 },
    { t: LAST.send + 0.8, at: off, dur: 0.55 },
  ];
  const cur = pointer(t, stops);
  const click = [HOME.press, TASK.press, TASK.chip, TASK.pick, TASK.launch, LAST.send].filter((x) => t >= x - 0.02).pop();
  return cur.y < H + 40 ? <Cursor x={cur.x} y={cur.y} size={44} clickAge={click === undefined ? null : ((t - click) * 60) / 1.9} ring="#ffffff" /> : null;
};

const Story: React.FC<SceneProps> = (p) => {
  const { t, W, H, wide } = p;
  const h = headAt(wide, W);
  const fields = [
    { at: T.tasks, a: "#45bdf7", b: "#156fe6" },
    { at: T.plan, a: "#f77fc0", b: "#cf3f98" },
    { at: T.work, a: "#7f60ff", b: "#5b38ef" },
    { at: T.term, a: "#ffab45", b: "#e0690f" },
    { at: T.end1, a: "#45bdf7", b: "#156fe6" },
    { at: T.review, a: "#1fc98a", b: "#0b8a5e" },
  ];
  const heads: Array<{ text: string; from: number; to?: number }> = [
    { text: "Meet DAEX Upstream", from: T.push + 0.35, to: T.tasks - 0.12 },
    { text: "Pick a real issue", from: T.tasks + 0.16, to: T.plan - 0.16 },
    { text: "Use your own AI plan", from: T.plan + 0.14, to: T.work - 0.16 },
    { text: "The agent does the work", from: T.work + 0.14, to: T.term - 0.16 },
    { text: "Before", from: T.term + 0.14, to: TERMS.wipe + 0.02 },
    { text: "After", from: TERMS.wipe + 0.36, to: T.end1 - 0.16 },
    { text: "You approve it", from: T.end1 + 0.14, to: T.review - 0.16 },
    { text: "Your fix is up for review", from: T.review + 0.14 },
  ];
  return (
    <AbsoluteFill>
      <Field from="#7f60ff" to="#5b38ef" />
      {fields.map((f) => <CircleIn key={f.at} t={t} start={f.at} dur={0.85} at={{ x: W / 2, y: MID }} w={W} h={H} lead={C.lilac}><Field from={f.a} to={f.b} /></CircleIn>)}
      {heads.map((x) => <Head key={x.text} t={t} {...h} lines={[x.text]} inAt={x.from} outAt={x.to} dot="#fff" />)}
      <AppFrame {...p} />
      <Issue {...p} />
      <Models {...p} />
      <Change {...p} />
      <Waits {...p} />
      <Pointer {...p} />
    </AbsoluteFill>
  );
};

export const UpstreamAd: React.FC = () => {
  const ready = useFontsReady();
  const frame = useCurrentFrame();
  const { fps, width: W, height: H } = useVideoConfig();
  if (!ready) return null;
  const t = frame / fps;
  const p = { t, W, H, wide: W > H };
  const from = otterAt(T.push, W);
  const last = pageFrame(5, T.end, p.wide);
  return (
    <AbsoluteFill style={{ background: "#5b38ef", WebkitFontSmoothing: "antialiased" }}>
      <Field from="#7f60ff" to="#5b38ef" />
      {t < T.push + 0.95 ? <Hook {...p} outAt={T.push} /> : null}
      <CircleIn t={t} start={T.push + 0.06} dur={0.8} at={{ x: from.x, y: from.y + 60 }} w={W} h={H} lead={C.lilac} mask>
        {t < T.end + 0.95 ? <Story {...p} /> : null}
      </CircleIn>
      <Swimmer {...p} />
      <EndCard {...p} start={T.end} seconds={UPSTREAM_SECONDS} from={onStage(last.view, last.cam, BLOCK)} note="Upstream is live now" handle="@daex_dev" />
    </AbsoluteFill>
  );
};
