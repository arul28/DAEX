import React from "react";
import { AbsoluteFill, Img, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import { Cursor } from "../kit/Cursor";
import { FONT } from "../kit/brand";
import { ease } from "../kit/timing";
import { C, CircleIn, DOT, DOT_GAP, Head, HEAD_TRACK, HEAD_WEIGHT, mix, pointer, spr, textW, tw, type Pt } from "./ios/base";
import { EndCard, Field, useFontsReady } from "./ios/End";
import { AppWindow, box, frameAt, onStage, Page, part, type Rect } from "./ios/Real";
import { DESK, GameDesktop, Shot } from "./linux/Desktop";
import { Hook } from "./linux/Hook";
import { GRID_END, HOME, HomePage, SCREEN, smallAt, TOOL_END, WORK, WorkPage } from "./linux/Real";

/**
 * "Free Linux computers for your agents". The opening is drawn around real
 * desktops. After it, everything is the real DAEX app: a prompt, the person's own
 * models or a free one, a free Small Linux computer, the chat with its tools, and
 * that computer's screen. All times are seconds. 60 fps, 16:9 and 1:1.
 */
const T = {
  land: 0.3,
  push: 2.2,
  home: { type: 2.68, typeDur: 1.0, picker: 3.95, openai: 4.8, free: 5.7, pick: 6.7, menu: 7.45, small: 8.4, send: 9.05 },
  work: 9.2,
  app: { send: 9.05, lines: [9.24, 9.62, 10.05, 10.62, 11.1, 11.95, 12.35], open: 11.4, terminal: 13.35, files: 14.95, git: 15.95, desktop: 16.95 },
  wall: 20.95,
  end: 24.9,
};
/** The game's clock at `t`: the ball starts when the screen is almost at its full size. */
const gameN = (t: number) => Math.max(0, Math.round((t - T.app.desktop - 0.55) * 60));
export const CLOUD_LINUX_SECONDS = 28.4;

type SceneProps = { t: number; W: number; H: number; wide: boolean };

export const CloudLinuxAd: React.FC = () => {
  const ready = useFontsReady();
  const frame = useCurrentFrame();
  const { fps, width: W, height: H } = useVideoConfig();
  if (!ready) return null;
  const t = frame / fps;
  const p = { t, W, H, wide: W > H };
  const g = wallAt(p.wide, W, H);
  return (
    <AbsoluteFill style={{ background: "#5b38ef", WebkitFontSmoothing: "antialiased" }}>
      <Field from="#7f60ff" to="#5b38ef" />
      {t < T.push + 0.7 ? <Hook {...p} landAt={T.land} outAt={T.push} /> : null}
      {t >= T.push && t < T.wall ? <AppScene {...p} /> : null}
      {t >= T.wall ? <WallScene {...p} /> : null}
      <EndCard {...p} start={T.end} seconds={CLOUD_LINUX_SECONDS} from={g.game} note="Small Linux computers. The Free plan has 2 at a time, with ads." />
    </AbsoluteFill>
  );
};

// ── 1. The app: the prompt, the models, the computer, the chat, the tools, the screen ──

const frames = (wide: boolean) => {
  const W = wide ? 1920 : 1080;
  const type = wide ? box(W, 1640, 856, 188) : box(W, 1000, 590, 330);
  const list = wide ? type : box(W, 1000, 640, 305);
  const menu = wide ? box(W, 1640, 704, 222) : box(W, 1000, 482, 326);
  const chat = wide ? box(W, 899, 856, 188) : box(W, 866, 825, 226);
  const tools = wide ? box(W, 1640, 711, 242) : box(W, 1000, 788, 236);
  const tool = wide ? box(W, 1320, 856, 188) : box(W, 1000, 649, 292);
  const desk = wide ? box(W, 1522, 856, 188) : box(W, 1000, 562, 330);
  const top = 36;
  return {
    type: { box: type, app: part(type, wide ? 2 : 1.3, 640, wide ? 180 : 167) },
    list: { box: list, app: part(list, wide ? 1.76 : 1.3, 640, wide ? 379 : 377) },
    menu: { box: menu, app: part(menu, wide ? 2 : 1.25, 664.5, wide ? 372 : 374) },
    chat: { box: chat, app: { x: 0, y: top, w: 576, h: (576 * chat.h) / chat.w } },
    // 16:9 has room for the chat beside its tools. In 1:1 the window moves from the chat to the tools.
    tools: { box: tools, app: wide ? { x: 0, y: top, w: 1280, h: GRID_END - top } : { x: 577, y: top, w: 703, h: GRID_END - top } },
    tool: { box: tool, app: { x: 577, y: top, w: 703, h: TOOL_END - top } },
    desk: { box: desk, app: { x: SCREEN.x + 0.5, y: SCREEN.y + 0.4, w: SCREEN.w - 1, h: ((SCREEN.w - 1) * desk.h) / desk.w } },
  };
};

const homeAt = (t: number, wide: boolean) => {
  const f = frames(wide);
  const k = T.home;
  // The last move is only the window's: it closes to the chat's shape, and the page stays where it is.
  return frameAt(t, [{ t: 0, ...f.type }, { t: k.picker - 0.12, dur: 0.7, ...f.list }, { t: k.menu - 0.5, dur: 0.75, ...f.menu }, { t: T.work - 0.04, dur: 0.6, box: f.chat.box, app: part(f.chat.box, f.menu.box.w / f.menu.app.w, 664.5, f.menu.app.y) }]);
};
const workAt = (t: number, wide: boolean) => {
  const f = frames(wide);
  const k = T.app;
  return frameAt(t, [{ t: 0, ...f.chat }, { t: k.open, dur: 0.9, ...f.tools }, { t: k.terminal + 0.04, dur: 0.75, ...f.tool }, { t: k.desktop + 0.1, dur: 0.85, ...f.desk }]);
};

/** "Get a free Linux computer", with Tux before "Linux". */
const TuxHead: React.FC<{ t: number; inAt: number; outAt: number; W: number; cy: number; size: number }> = ({ t, inAt, outAt, W, cy, size }) => {
  if (t < inAt || t > outAt + 0.4) return null;
  const lh = size * 1.3;
  const q = tw(t, outAt, outAt + 0.26, ease.in);
  const y = (i: number) => ((1 - tw(t, inAt + i * 0.05, inAt + i * 0.05 + 0.6, ease.out)) * 1.15 - q * 1.15) * lh;
  const tux = spr(t - inAt - 0.2, 2.3, 0.55);
  const dot = spr(t - inAt - 0.46, 2.6, 0.62);
  const W1 = ({ i, children }: { i: number; children: React.ReactNode }) => (
    <span style={{ display: "inline-flex", height: lh, overflow: "hidden" }}><span style={{ display: "inline-flex", transform: `translateY(${y(i)}px)` }}>{children}</span></span>
  );
  return (
    <div style={{ position: "absolute", left: 0, width: W, top: cy, transform: "translateY(-50%)", display: "flex", justifyContent: "center", alignItems: "center", gap: size * 0.235, fontFamily: FONT.sans, fontWeight: HEAD_WEIGHT, fontSize: size, letterSpacing: `${HEAD_TRACK}em`, color: "#fff", lineHeight: `${lh}px`, whiteSpace: "nowrap" }}>
      <W1 i={0}>Get</W1><W1 i={1}>a</W1><W1 i={2}>free</W1>
      <span style={{ display: "inline-flex", transform: `scale(${tux * (1 - q)}) rotate(${(1 - tux) * -40}deg)`, transformOrigin: "50% 80%" }}><Img src={staticFile("os/tux.svg")} style={{ height: size * 1.16, width: (size * 1.16 * 216) / 256 }} /></span>
      <W1 i={3}>Linux</W1>
      <W1 i={4}>computer<span style={{ width: size * DOT, height: size * DOT, marginLeft: size * DOT_GAP, marginTop: lh / 2 + size * 0.355 - size * DOT, borderRadius: "50%", background: C.lilac, transform: `scale(${dot})` }} /></W1>
    </div>
  );
};

const AppScene: React.FC<SceneProps> = ({ t, W, H, wide }) => {
  const k = T.home;
  const a = T.app;
  const rise = tw(t, T.push + 0.02, T.push + 0.78, ease.inOut);
  const dy = (1 - rise) * (H - 110);
  const home = homeAt(t, wide);
  const work = workAt(t, wide);
  const homeOut = tw(t, T.work, T.work + 0.24, ease.inOut);
  const workIn = tw(t, T.work + 0.1, T.work + 0.36, ease.inOut);
  const atWork = t >= T.work + 0.6;
  const v = atWork ? work.view : home.view;
  const menuZ = wide ? 1.35 : 1.7;
  const homeP = pointer(t, [
    { t: 0, at: { x: 700, y: 585 } },
    { t: k.picker - 0.08, at: HOME.model, dur: 0.62 },
    { t: k.openai - 0.1, at: HOME.openai, dur: 0.5 },
    { t: k.free - 0.1, at: HOME.free, dur: 0.46 },
    { t: k.pick - 0.14, at: HOME.sol, dur: 0.54 },
    { t: k.menu - 0.1, at: HOME.computer, dur: 0.52 },
    { t: k.small - 0.14, at: smallAt(menuZ), dur: 0.5 },
    { t: k.send - 0.12, at: HOME.send, dur: 0.5 },
  ]);
  const workP = pointer(t, [
    { t: 0, at: { x: WORK.terminal.x + 250, y: WORK.terminal.y + 190 } },
    { t: a.terminal - 0.1, at: WORK.terminal, dur: 0.62 },
    { t: a.files - 0.1, at: WORK.files, dur: 0.56 },
    { t: a.git - 0.1, at: WORK.git, dur: 0.36 },
    { t: a.desktop - 0.1, at: WORK.desktop, dur: 0.46 },
  ]);
  const clicks = [k.picker, k.openai, k.free, k.pick, k.menu, k.small, k.send, a.terminal, a.files, a.git, a.desktop];
  const click = clicks.filter((x) => t >= x - 0.02).pop();
  const p = atWork ? onStage(work.view, work.cam, workP) : onStage(home.view, home.cam, homeP);
  const cursor = atWork ? tw(t, a.terminal - 0.8, a.terminal - 0.6) * (1 - tw(t, a.desktop + 0.16, a.desktop + 0.32)) : tw(t, k.picker - 0.5, k.picker - 0.3) * (1 - tw(t, k.send + 0.12, k.send + 0.24));
  const headY = wide ? 100 : 150;
  const big = wide ? 92 : 80;
  const head = { t, cx: W / 2, cy: headY, size: big };
  const tabs = workAt(a.desktop, wide);
  return (
    <AbsoluteFill style={{ isolation: "isolate" }}>
      <CircleIn t={t} start={a.desktop + 0.08} dur={0.95} at={onStage(tabs.view, tabs.cam, WORK.desktop)} w={W} h={H} lead={C.violet2}><Field from="#45bdf7" to="#156fe6" /></CircleIn>
      <Head {...head} lines={["Bring your own subscription"]} inAt={T.push + 0.34} outAt={k.free - 0.12} size={wide ? big : 76} />
      <Head {...head} lines={["Or use our free models"]} inAt={k.free + 0.12} outAt={k.menu - 0.3} />
      <TuxHead t={t} inAt={k.menu - 0.02} outAt={T.work - 0.02} W={W} cy={headY} size={wide ? big : 70} />
      <Head {...head} lines={["You get a full chat"]} inAt={T.work + 0.24} outAt={a.open - 0.08} />
      <Head {...head} lines={["With all the tools"]} inAt={a.open + 0.2} outAt={a.desktop - 0.06} />
      <Head {...head} lines={["And a full Linux desktop"]} inAt={a.desktop + 0.24} outAt={T.wall - 0.22} dot="#fff" />
      <AppWindow view={v} dy={dy}>
        <Page cam={home.cam} o={1 - homeOut}><HomePage t={t} k={k} menuZ={menuZ} /></Page>
        {workIn > 0 ? <Page cam={atWork ? work.cam : { ...work.cam, x: 288 - v.w / 2 / work.cam.z }} o={workIn}><WorkPage t={t} k={a} gameN={gameN(t)} bottom={t < a.terminal ? work.cam.y + work.view.h / work.cam.z : GRID_END} /></Page> : null}
      </AppWindow>
      {cursor > 0 ? <div style={{ opacity: cursor }}><Cursor x={p.x} y={p.y} size={44} clickAge={click === undefined ? null : ((t - click) * 60) / 1.9} ring="#ffffff" /></div> : null}
    </AbsoluteFill>
  );
};

// ── 2. The wall: the view goes back from one Linux desktop to twelve ──

const WIDE = ["snake", "weather", "tasks", "music", "recipe", "game", "planets", "plants", "piano", "stats", "chess", "wall"];
const SQUARE = ["snake", "weather", "tasks", "music", "game", "recipe", "planets", "plants", "piano", "stats", "chess", "wall"];

const wallAt = (wide: boolean, W: number, H: number) => {
  const names = wide ? WIDE : SQUARE;
  const cols = wide ? 4 : 3;
  const w = wide ? 376 : 316;
  const h = (w * DESK.h) / DESK.w;
  const gap = wide ? 28 : 20;
  const rows = names.length / cols;
  const all = { w: cols * w + (cols - 1) * gap, h: rows * h + (rows - 1) * gap };
  const x0 = (W - all.w) / 2;
  const y0 = wide ? 248 : 272;
  const cells: Array<Rect & { name: string }> = names.map((name, i) => ({ name, x: x0 + (i % cols) * (w + gap), y: y0 + Math.floor(i / cols) * (h + gap), w, h }));
  const c = cells.find((x) => x.name === "game") ?? cells[0];
  return { cells, w, h, game: { x: c.x + w / 2, y: c.y + h / 2 } as Pt };
};

const WallScene: React.FC<SceneProps> = ({ t, W, H, wide }) => {
  const g = wallAt(wide, W, H);
  const from = frames(wide).desk.box;
  const p = tw(t, T.wall, T.wall + 1.0, ease.inOut);
  const s = (from.w / g.w) ** (1 - p);
  // At rest the wall still comes a little nearer.
  const near = 1 + 0.035 * tw(t, T.wall + 0.6, T.end + 0.6, (x) => x * x * (3 - 2 * x));
  // The centre follows the zoom, so the game's desktop stays the same thing on its way to its place.
  const q = (s - 1) / (from.w / g.w - 1);
  const at = { x: mix(g.game.x, from.x + from.w / 2, q), y: mix(g.game.y, from.y + from.h / 2, q) };
  // The other desktops start outside the frame, and come to their places while the view goes back.
  const spread = mix(wide ? 1.22 : 1.6, 1, tw(t, T.wall, T.wall + 0.8, ease.inOut));
  const ring = 0.3 * tw(t, T.wall, T.wall + 0.4);
  const size = wide ? 92 : 84;
  const lines = ["Unlimited hours", "Unlimited chats"];
  const wd = lines.map((l) => textW(l, size, HEAD_WEIGHT, HEAD_TRACK) + (DOT + DOT_GAP) * size);
  const space = size * 0.42;
  const x0 = (W - wd[0] - wd[1] - space) / 2;
  return (
    <AbsoluteFill style={{ isolation: "isolate" }}>
      <Field from="#45bdf7" to="#156fe6" />
      <div style={{ position: "absolute", inset: 0, transformOrigin: `${W / 2}px ${wide ? 600 : 650}px`, transform: `scale(${near})` }}><div style={{ position: "absolute", left: 0, top: 0, transform: `translate(${at.x}px,${at.y}px) scale(${s})` }}>
        {g.cells.map((c) => {
          const r = c.name === "game" ? mix(30 / (from.w / g.w), 14, p) : 14;
          return (
            <div key={c.name} style={{ position: "absolute", left: 0, top: 0, width: c.w, height: c.h, transform: `translate(${(c.x + c.w / 2 - g.game.x) * spread - c.w / 2}px,${(c.y + c.h / 2 - g.game.y) * spread - c.h / 2}px)`, borderRadius: r, overflow: "hidden", background: "#1a1238", boxShadow: `0 22px 44px -16px rgba(3,20,84,0.75), 0 0 0 1px rgba(255,255,255,${ring})` }}>
              {c.name === "game" ? <GameDesktop n={gameN(t)} w={c.w} /> : <Shot name={c.name} w={c.w} />}
            </div>
          );
        })}
      </div></div>
      <Head t={t} lines={["And a full Linux desktop"]} inAt={T.app.desktop + 0.24} outAt={T.wall - 0.22} size={wide ? 92 : 80} cx={W / 2} cy={wide ? 100 : 150} dot="#fff" />
      {wide ? (
        <>
          <Head t={t} lines={[lines[0]]} inAt={T.wall + 0.66} size={size} cx={x0} cy={122} align="left" dot="#fff" />
          <Head t={t} lines={[lines[1]]} inAt={T.wall + 0.98} size={size} cx={x0 + wd[0] + space} cy={122} align="left" dot="#fff" />
        </>
      ) : (
        <>
          <Head t={t} lines={[lines[0]]} inAt={T.wall + 0.66} size={size} cx={W / 2} cy={92} dot="#fff" />
          <Head t={t} lines={[lines[1]]} inAt={T.wall + 0.98} size={size} cx={W / 2} cy={184} dot="#fff" />
        </>
      )}
    </AbsoluteFill>
  );
};
