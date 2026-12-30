import React from "react";
import { Img, staticFile } from "remotion";
import { ease } from "../../kit/timing";
import { clamp, mix, spr, tw, type Pt } from "../ios/base";
import { GameDesktop } from "./Desktop";
import prompt from "./prompt.json";
import words from "./words.json";

/**
 * The real DAEX web app: stills of one real run on a free Small cloud computer
 * (README, "Free Linux computers"). Positions are the app's own CSS pixels; the
 * stills are three times that. Removed from the stills: the activity card, the
 * project tab, the account, all counts, the menu's larger sizes, and two tools
 * that a Small computer does not have.
 */
const src = (name: string) => staticFile(`linux/${name}`);
const At: React.FC<{ name: string; x: number; y: number; w: number; o?: number; style?: React.CSSProperties }> = ({ name, x, y, w, o = 1, style }) =>
  o <= 0 ? null : <Img decoding="sync" src={src(name)} style={{ position: "absolute", left: x, top: y, width: w, display: "block", opacity: o, ...style }} />;

// ── The home page, 1280 x 960: the prompt, the models, the computer ──

const HOME_TOP = 150;
const LIST = { x: 1159 / 3, y: 1459 / 3, w: 506, h: 360 };
const MENU = { x: 2029 / 3, y: 1574 / 3, w: 1121 / 3, h: 127 };
const inList = (x: number, y: number): Pt => ({ x: LIST.x + x / 3, y: LIST.y + y / 3 });
export const HOME = {
  model: { x: 458, y: 465 },
  openai: inList(89, 845),
  free: inList(89, 89),
  sol: inList(560, 945),
  computer: { x: 741, y: 506 },
  send: { x: 946, y: 465 },
};
/** The "Small" row of the menu, when the menu shows at `z` times its size. */
export const smallAt = (z: number) => ({ x: MENU.x + MENU.w - (MENU.w - 190) * z, y: MENU.y + 97 * z });

export type HomeTimes = { type: number; typeDur: number; picker: number; openai: number; free: number; pick: number; menu: number; small: number; send: number };

const List: React.FC<{ names: Array<{ name: string; at: number }>; t: number; p: number }> = ({ names, t, p }) => {
  if (p <= 0) return null;
  const i = names.reduce((n, v, j) => (t >= v.at ? j : n), 0);
  const q = i ? tw(t, names[i].at, names[i].at + 0.12, ease.soft) : 1;
  return (
    <div style={{ position: "absolute", left: LIST.x, top: LIST.y, width: LIST.w, height: LIST.h, borderRadius: "14px 14px 20px 20px", overflow: "hidden", opacity: p, transform: p < 1 ? `translateY(${(1 - p) * -10}px) scale(${mix(0.96, 1, p)})` : undefined, transformOrigin: "14% 0%", boxShadow: "0 26px 60px rgba(4,2,14,0.75)" }}>
      {q < 1 ? <At name={names[i - 1].name} x={0} y={0} w={LIST.w} /> : null}
      <At name={names[i].name} x={0} y={0} w={LIST.w} o={q} />
      <div style={{ position: "absolute", inset: 0, borderRadius: "14px 14px 20px 20px", boxShadow: "inset 0 -1px 0 rgba(255,255,255,0.13), inset 1px 0 0 rgba(255,255,255,0.09), inset -1px 0 0 rgba(255,255,255,0.09)" }} />
    </div>
  );
};

/** `menuZ` makes the computer menu larger, from its top right corner, so that a phone can show its words. */
export const HomePage: React.FC<{ t: number; k: HomeTimes; menuZ: number }> = ({ t, k, menuZ }) => {
  const steps = prompt.cuts.length - 1;
  const step = Math.min(steps, Math.max(0, Math.floor(((t - k.type) / k.typeDur) * steps)));
  const picked = t >= k.pick + 0.06;
  const list = tw(t, k.picker, k.picker + 0.22) * (1 - tw(t, k.pick + 0.05, k.pick + 0.17));
  const menu = tw(t, k.menu, k.menu + 0.22) * (1 - tw(t, k.small + 0.2, k.small + 0.34));
  const x = prompt.cuts[step];
  const caret = step > 0 && t < k.picker && (step < steps || Math.floor((t - k.type - k.typeDur) * 2.2) % 2 === 0);
  return (
    <>
      <At name={picked ? "home-picked.jpg" : step ? "home-on.jpg" : "home-empty.jpg"} x={0} y={HOME_TOP} w={1280} />
      <div style={{ position: "absolute", left: prompt.x, top: prompt.y, width: x, height: prompt.h, overflow: "hidden" }}><At name="prompt.png" x={0} y={0} w={prompt.w} /></div>
      {caret ? <div style={{ position: "absolute", left: prompt.x + x, top: prompt.y + 5.5, width: 1, height: 18, background: "#e8e8ec" }} /> : null}
      {t >= k.menu + 0.02 && t < k.small + 0.26 ? <At name="chip-open.jpg" x={2022 / 3} y={1468 / 3} w={406 / 3} /> : null}
      <List t={t} p={list} names={[{ name: "list-claude.png", at: 0 }, { name: "list-openai.png", at: k.openai + 0.04 }, { name: "list-free.png", at: k.free + 0.04 }, { name: "list-free-on.png", at: k.pick - 0.16 }]} />
      <At name={t >= k.small - 0.16 ? "menu-on.png" : "menu.png"} x={MENU.x} y={MENU.y} w={MENU.w} o={menu} style={{ borderRadius: 16, boxShadow: "0 24px 60px rgba(4,2,14,0.7)", transform: `translateY(${(1 - menu) * -10}px) scale(${menuZ * mix(0.96, 1, menu)})`, transformOrigin: "100% 0%" }} />
    </>
  );
};

// ── The work page, 1280 x 720: the chat, and its tools beside it ──

const PANE = 576;
const px = (v: number) => v / 3;
/** The cards of the tool grid: two columns, four rows. */
const CARDS = ["screen", "control", "terminal", "browser", "git", "pr", "issues", "files"];
const cardAt = (i: number): Pt => ({ x: px(i % 2 ? 2800 : 1768), y: px(633 + Math.floor(i / 2) * 378 - 378) });
const CARD = { w: 334, h: 118 };
/** Where the tool grid ends. */
export const GRID_END = 590;
/** Where the short tool panes end: below the last complete line of each. */
export const TOOL_END = 492;
export const WORK = {
  terminal: { x: cardAt(2).x + 150, y: cardAt(2).y + 58 },
  files: { x: 861, y: 53 },
  git: { x: 941, y: 53 },
  desktop: { x: 742, y: 53 },
};
/** The Linux screen in its tool pane. */
export const SCREEN = { x: px(1767), y: px(675), w: px(2034), h: px(1146) };

export type WorkTimes = { send: number; lines: number[]; open: number; terminal: number; files: number; git: number; desktop: number };

/** Chat rows in the order in which they came: the name, its top and its height. `ends`: where each word of each text line ends, because text comes word by word. */
type Row = { name: string; y: number; h: number; ends?: number[][] };
const ROWS: Row[] = [
  { name: "bubble", y: 100, h: 290 / 3 },
  { name: "l1", y: 676 / 3, h: 22, ends: words.l1 },
  { name: "l2", y: 286, h: 68 / 3, ends: words.l2 },
  { name: "l3", y: 347, h: 67 / 3, ends: words.l3 },
  { name: "l4", y: 408, h: 146 / 3, ends: words.l4 },
  { name: "cmd", y: 1474 / 3, h: 76 / 3 },
  { name: "opened", y: 1652 / 3, h: 62 / 3 },
];
const FOOT = 600;

const Chat: React.FC<{ t: number; k: WorkTimes; bottom: number }> = ({ t, k, bottom }) => {
  // The last rows need more room than the chat has above its prompt box: it scrolls.
  const need = ROWS.map((r) => r.y + r.h + 12 - (bottom - (720 - FOOT)));
  const scroll = ROWS.reduce((s, _, i) => mix(s, Math.max(s, need[i]), tw(t, k.lines[i] - 0.06, k.lines[i] + 0.34, ease.inOut)), 0);
  return (
    <>
      <div style={{ position: "absolute", left: 0, top: 0, width: PANE, height: 720, background: "#0f0f11" }} />
      <div style={{ position: "absolute", left: 0, top: 0, width: PANE, height: 720, transform: `translateY(${-Math.max(0, scroll)}px)` }}>
        {ROWS.map((r, i) => {
          const at = k.lines[i];
          if (t < at) return null;
          const p = spr(t - at, 2.4, 0.86);
          if (r.ends) {
            let n = Math.floor((t - at) * 30) + 1;
            const lh = r.h / r.ends.length;
            return r.ends.map((line, j) => {
              const shown = Math.min(line.length, n);
              n -= line.length;
              return shown <= 0 ? null : <div key={`${r.name}${j}`} style={{ position: "absolute", left: 0, top: r.y + j * lh, width: line[shown - 1], height: lh, overflow: "hidden" }}><At name={`chat-${r.name}.jpg`} x={0} y={-j * lh} w={PANE} /></div>;
            });
          }
          return <At key={r.name} name={`chat-${r.name}.jpg`} x={0} y={r.y} w={PANE} o={clamp(p * 1.6)} style={{ transform: `translateY(${(1 - p) * 22}px)` }} />;
        })}
      </div>
      <At name="chat-head.jpg" x={0} y={36} w={PANE} />
      <div style={{ position: "absolute", left: 0, top: bottom - (720 - FOOT), width: PANE, height: 720 - FOOT + 200, background: "#0f0f11" }} />
      <At name="chat-foot.jpg" x={0} y={bottom - (720 - FOOT)} w={PANE} />
    </>
  );
};

/** `npm test` in the lane's terminal: how far down it has printed, in the still's pixels. */
const PRINT = [
  [0, 380],
  [0.14, 440],
  [0.34, 612],
  [0.5, 791],
  [0.6, 911],
  [0.68, 975],
  [0.78, 1091],
  [0.88, 1212],
  [1.0, 1450],
];

const Terminal: React.FC<{ t: number; at: number }> = ({ t, at }) => {
  const y = PRINT.reduce((v, [a, b]) => (t >= at + a ? b : v), PRINT[0][1]) / 3;
  return (
    <>
      <At name="pane-terminal.jpg" x={0} y={71} w={704} />
      <div style={{ position: "absolute", left: 4, top: y, width: 696, height: 720 - y, background: "rgb(12,14,21)" }} />
    </>
  );
};

/** The tools beside the chat. `gameN`: the game's clock. */
const Tools: React.FC<{ t: number; k: WorkTimes; gameN: number }> = ({ t, k, gameN }) => {
  const tabs = [
    { name: "terminal", at: k.terminal },
    { name: "files", at: k.files },
    { name: "git", at: k.git },
    { name: "desktop", at: k.desktop },
  ];
  const i = tabs.reduce((n, v, j) => (t >= v.at + 0.05 ? j : n), -1);
  const pane = (j: number) => {
    const name = tabs[j].name;
    if (name === "terminal") return <Terminal t={t} at={k.terminal + 0.3} />;
    if (name !== "desktop") return <At name={`pane-${name}.jpg`} x={0} y={71} w={704} />;
    return (
      <>
        <At name="pane-desktop.jpg" x={0} y={71} w={704} />
        <div style={{ position: "absolute", left: SCREEN.x - PANE, top: SCREEN.y }}><GameDesktop n={gameN} w={SCREEN.w} /></div>
      </>
    );
  };
  const q = i < 0 ? 0 : tw(t, tabs[i].at + 0.05, tabs[i].at + 0.31, ease.out);
  const on = tw(t, k.terminal - 0.42, k.terminal - 0.2);
  return (
    <div style={{ position: "absolute", left: PANE, top: 0, width: 704, height: 720, overflow: "hidden", background: "#0f0f11" }}>
      {i < 0 || (i === 0 && q < 1) ? (
        <>
          <At name="grid-bg.jpg" x={0} y={71} w={704} />
          {CARDS.map((name, j) => {
            const p = spr(t - (k.open + 0.24 + j * 0.055), 2.1, 0.74);
            const a = cardAt(j);
            if (p <= 0) return null;
            return (
              <div key={name} style={{ position: "absolute", left: a.x - PANE, top: a.y, width: CARD.w, height: CARD.h, borderRadius: 15, opacity: clamp(p * 2), transform: Math.abs(1 - p) > 0.002 ? `translateY(${(1 - p) * 34}px) scale(${mix(0.9, 1, p)})` : undefined, boxShadow: name === "screen" ? "0 3px 16px rgba(196,92,140,0.36)" : name === "terminal" ? `0 3px 18px rgba(150,130,240,${0.4 * on})` : undefined }}>
                <At name={`card-${name}.png`} x={0} y={0} w={CARD.w} />
                {name === "terminal" ? <At name="card-terminal-on.png" x={0} y={0} w={CARD.w} o={on} /> : null}
              </div>
            );
          })}
        </>
      ) : null}
      {i > 0 && q < 1 ? pane(i - 1) : null}
      {i >= 0 ? <div style={{ position: "absolute", left: 0, top: 0, width: 704, height: 720, opacity: clamp(q * 1.5), transform: q < 1 ? `translateX(${(1 - q) * 46}px)` : undefined }}>{pane(i)}</div> : null}
      <At name={`tabs-${i < 0 ? "tools" : tabs[i].name}.jpg`} x={0} y={35} w={704} />
    </div>
  );
};

/** `bottom`: where the window ends, because the prompt box stays at the bottom of the window. */
export const WorkPage: React.FC<{ t: number; k: WorkTimes; bottom: number; gameN: number }> = ({ t, k, bottom, gameN }) => (
  <>
    <Chat t={t} k={k} bottom={bottom} />
    <Tools t={t} k={k} gameN={gameN} />
    <div style={{ position: "absolute", left: 0, top: 0, width: 1280, height: 36, background: "#0f0f11" }} />
  </>
);
