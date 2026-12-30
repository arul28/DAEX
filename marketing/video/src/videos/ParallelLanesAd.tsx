import React from "react";
import { AbsoluteFill, useCurrentFrame, useVideoConfig } from "remotion";
import { Cursor } from "../kit/Cursor";
import { ease } from "../kit/timing";
import { C, CircleIn, Head, pointer, tw, type Pt } from "./ios/base";
import { EndCard, Field, useFontsReady } from "./ios/End";
import { AppWindow, onStage, Page } from "./ios/Real";
import { Hook } from "./lanes/Hook";
import { MergeScene, planetAt, type MergeTimes } from "./lanes/Merge";
import { LANES, RollHead } from "./lanes/parts";
import { APP, Composer, composerAt, gridAt, laneFrame, LanePage, LaneTile, px, type LaneTimes, type Sends } from "./lanes/Real";

/**
 * "Run all your agents at once". The opening is drawn. After it, everything in a
 * window is the real DAEX app: six prompts, six agents at work at the same time,
 * then one lane after the other. The planet is the real result: the code of the six
 * agents, merged. All times are seconds. 60 fps, 16:9 and 1:1.
 */
const MERGE = 20.3;
const T = {
  push: 2.45,
  box: { type: 2.98, typeDur: 0.62, send: [4.0, 4.66, 5.18, 5.6, 5.94, 6.24] } as Sends,
  grid: 7.1,
  same: 9.95,
  lane: { open: 12.5, files: 14.55, term: 16.1, pr: 18.05, push: 18.5, create: 20.18 } as LaneTimes,
  merge: { start: MERGE, at: [{ key: "night-sky", t: 21.05 }, { key: "rocket", t: 21.72 }, { key: "town", t: 22.12 }, { key: "forest", t: 22.54 }, { key: "clouds", t: 22.94 }, { key: "balloons", t: 23.38 }], clean: 23.46, end: 25.1 } as MergeTimes,
  end: 25.1,
};
export const PARALLEL_LANES_SECONDS = 28.4;

type SceneProps = { t: number; W: number; H: number; wide: boolean };

export const ParallelLanesAd: React.FC = () => {
  const ready = useFontsReady();
  const frame = useCurrentFrame();
  const { fps, width: W, height: H } = useVideoConfig();
  if (!ready) return null;
  const t = frame / fps;
  const p = { t, W, H, wide: W > H };
  const planet = planetAt(p.wide, W);
  const f = laneFrame(T.lane.create, T.lane, p.wide, W);
  const button = onStage(f.view, f.cam, createAt(p.wide));
  return (
    <AbsoluteFill style={{ background: "#5b38ef", WebkitFontSmoothing: "antialiased" }}>
      <Field from="#7f60ff" to="#5b38ef" />
      {t < T.push + 0.7 ? <Hook {...p} outAt={T.push} /> : null}
      {t >= T.push && t < T.lane.open + 0.85 ? <RunScene {...p} /> : null}
      {t >= T.lane.open && t < T.merge.start + 0.85 ? <LaneScene {...p} /> : null}
      <CircleIn t={t} start={T.merge.start} dur={0.85} at={button} w={W} h={H} lead="#c9a8ff" mask>
        {t < T.end + 0.9 ? <MergeScene {...p} k={T.merge} from={button} /> : null}
      </CircleIn>
      <EndCard {...p} start={T.end} seconds={PARALLEL_LANES_SECONDS} from={{ x: planet.x, y: planet.y }} handle="@daex_dev" />
    </AbsoluteFill>
  );
};

/** Where the pointer presses "Create pull request": beside the words, so they stay readable. */
const createAt = (wide: boolean): Pt => ({ x: px(wide, APP.create.x) + 84, y: APP.create.y + 2 });

const headAt = (wide: boolean, W: number) => ({ cx: W / 2, cy: wide ? 98 : 100, size: wide ? 92 : 78 });

// ── 1. Six prompts, six lanes, six agents at the same time ──

const RunScene: React.FC<SceneProps> = ({ t, W, H, wide }) => {
  const k = T.box;
  const c = composerAt(t, k, wide, W);
  const sendAt = (s: number) => composerAt(s, k, wide, W).send;
  const g = gridAt(wide, W);
  const dy = (1 - tw(t, T.push + 0.02, T.push + 0.72, ease.inOut)) * (H - 110);
  const leave = tw(t, T.grid - 0.06, T.grid + 0.3, ease.in);
  const plate = tw(t, T.grid + 0.6, T.grid + 0.84, ease.soft);
  const tile = g.tile(0);
  const last = k.send[k.send.length - 1];
  const at = pointer(t, [
    { t: 0, at: { x: c.send.x - (wide ? 330 : 210), y: c.send.y + 330 } },
    { t: k.send[0] - 0.12, at: c.send, dur: 0.62 },
    { t: T.lane.open - 0.12, at: { x: tile.x + tile.w * 0.56, y: tile.y + tile.h * 0.6 }, dur: 0.6 },
  ]);
  const cursor = t < T.grid ? tw(t, k.send[0] - 0.66, k.send[0] - 0.48) * (1 - tw(t, last + 0.2, last + 0.34)) : tw(t, T.lane.open - 0.72, T.lane.open - 0.54) * (1 - tw(t, T.lane.open + 0.12, T.lane.open + 0.24));
  const click = [...k.send, T.lane.open - 0.02].filter((x) => t >= x - 0.02).pop();
  const head = { t, ...headAt(wide, W) };
  return (
    <AbsoluteFill style={{ isolation: "isolate" }}>
      <Head {...head} lines={["Each agent gets its own lane"]} inAt={T.push + 0.34} outAt={T.grid - 0.12} size={wide ? head.size : 74} />
      <Head {...head} lines={["They work side by side"]} inAt={T.grid + 0.16} outAt={T.same - 0.14} />
      <Head {...head} lines={["On the same project"]} inAt={T.same + 0.12} outAt={T.lane.open - 0.16} />
      {leave < 1 ? (
        <div style={{ position: "absolute", inset: 0, opacity: 1 - leave, transform: leave > 0 ? `translateY(${-leave * 70}px)` : undefined }}>
          <AppWindow view={c} dy={dy}><div style={{ transform: `scale(${c.z})`, transformOrigin: "0 0" }}><Composer t={t} k={k} wide={wide} /></div></AppWindow>
        </div>
      ) : null}
      {plate > 0 ? <div style={{ position: "absolute", left: g.box.x, top: g.box.y, width: g.box.w, height: g.box.h, borderRadius: 30, background: "#2a2933", opacity: plate, boxShadow: "0 60px 130px -40px rgba(10,2,48,0.85), 0 0 0 1.5px rgba(255,255,255,0.18)" }} /> : null}
      {LANES.map((l, i) => <LaneTile key={l.key} t={t} i={i} sentAt={k.send[i] + 0.04} gridAtS={T.grid} from={sendAt(k.send[i])} wide={wide} W={W} />)}
      {cursor > 0 ? <div style={{ opacity: cursor }}><Cursor x={at.x} y={at.y} size={44} clickAge={click === undefined ? null : ((t - click) * 60) / 1.9} ring="#ffffff" /></div> : null}
    </AbsoluteFill>
  );
};

// ── 2. One lane after the other: the branch, the files, the terminal, the pull request ──

const LaneScene: React.FC<SceneProps> = ({ t, W, H, wide }) => {
  const k = T.lane;
  const f = laneFrame(t, k, wide, W);
  const row = (key: string): Pt => ({ x: 178, y: APP.rows[key] });
  const p = pointer(t, [
    { t: 0, at: { x: 238, y: 640 } },
    { t: k.files - 0.1, at: row("town"), dur: 0.55 },
    { t: k.term - 0.1, at: row("balloons"), dur: 0.62 },
    { t: k.pr - 0.1, at: row("night-sky"), dur: 0.5 },
    { t: k.create - 0.14, at: createAt(wide), dur: 0.72 },
  ]);
  const at = onStage(f.view, f.cam, p);
  const clicks = [k.files, k.term, k.pr, k.create];
  const click = clicks.filter((x) => t >= x - 0.02).pop();
  const cursor = tw(t, k.files - 0.7, k.files - 0.5) * (1 - tw(t, k.pr + 0.2, k.pr + 0.34) * (1 - tw(t, k.create - 0.7, k.create - 0.5)));
  const opened = laneFrame(k.open + 1, k, wide, W);
  const from = (key: string) => onStage(opened.view, opened.cam, row(key));
  const tile = gridAt(wide, W).tile(0);
  const fields = [
    { at: k.open + 0.02, from: { x: tile.x + tile.w * 0.56, y: tile.y + tile.h * 0.6 }, a: "#45bdf7", b: "#156fe6" },
    { at: k.files + 0.04, from: from("town"), a: "#1fc98a", b: "#0b8a5e" },
    { at: k.term + 0.04, from: from("balloons"), a: "#ff9d2e", b: "#d9640a" },
    { at: k.pr + 0.04, from: from("night-sky"), a: "#f77fc0", b: "#cf3f98" },
  ];
  const appIn = tw(t, k.open, k.open + 0.2, ease.soft);
  const h = headAt(wide, W);
  return (
    <AbsoluteFill style={{ isolation: "isolate" }}>
      {fields.map((x) => <CircleIn key={x.at} t={t} start={x.at} dur={0.9} at={x.from} w={W} h={H} lead={C.lilac}><Field from={x.a} to={x.b} /></CircleIn>)}
      <RollHead t={t} fixed="Its own" words={[{ at: k.open + 0.24, text: "branch" }, { at: k.files + 0.08, text: "worktree" }, { at: k.term + 0.08, text: "terminal" }, { at: k.pr + 0.08, text: "pull request" }]} outAt={T.merge.start + 1} W={W} cy={h.cy} size={wide ? 100 : 92} />
      <div style={{ opacity: appIn }}><AppWindow view={f.view}><Page cam={f.cam}><LanePage t={t} k={k} wide={wide} /></Page></AppWindow></div>
      {cursor > 0 ? <div style={{ opacity: cursor }}><Cursor x={at.x} y={at.y} size={44} clickAge={click === undefined ? null : ((t - click) * 60) / 1.9} ring="#ffffff" /></div> : null}
    </AbsoluteFill>
  );
};
