import React from "react";
import { FONT } from "../../kit/brand";
import { ease } from "../../kit/timing";
import { mix, spr, tw, type Pt } from "../ios/base";
import { useSnap } from "../sync/parts";
import { cut, GEO, Line, Otter, Shot, type Cut } from "./parts";

type Box = { x: number; y: number; w: number; h: number };
const mid = (r: Box): Pt => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });
const Press: React.FC<{ t: number; at: number; r: Box; radius: number }> = ({ t, at, r, radius }) => {
  const p = tw(t, at - 0.03, at + 0.03) * (1 - tw(t, at + 0.1, at + 0.26));
  return p <= 0 ? null : <div style={{ position: "absolute", left: r.x, top: r.y, width: r.w, height: r.h, borderRadius: radius, background: "#1a0a00", opacity: 0.28 * p }} />;
};

// ── The otter speaks: three points, then its words ──

const Says: React.FC<{ t: number; n: Cut; says: Box; dots?: number; at: number }> = ({ t, n, says, dots, at }) => {
  const x = Math.floor(says.x) - 14;
  const y = Math.floor(says.y) - 6;
  const p = spr(t - at, 1.9, 0.62);
  const q = dots === undefined ? 0 : spr(t - dots, 2.1, 0.66) * (1 - tw(t, at - 0.05, at + 0.02));
  const foot = `${says.x - x}px ${says.y + says.h - y}px`;
  return (
    <>
      {q > 0 ? (
        <div style={{ position: "absolute", left: says.x, top: says.y + says.h - 61.6, width: 96, height: 61.6, borderRadius: 30, background: "#fbfdfc", boxShadow: "0 18px 40px rgba(2,8,11,0.34)", transform: `scale(${q})`, transformOrigin: "0% 100%", display: "flex", alignItems: "center", justifyContent: "center", gap: 8 }}>
          {[0, 1, 2].map((i) => <div key={i} style={{ width: 12, height: 12, borderRadius: 6, background: "#7f8b8f", transform: `translateY(${-6 * Math.max(0, Math.sin((t - (dots ?? 0) - i * 0.12) * 9))}px)` }} />)}
        </div>
      ) : null}
      {p > 0 ? (
        <div style={{ position: "absolute", left: x, top: y, width: cut(n).w, height: cut(n).h, transform: Math.abs(p - 1) > 0.0006 ? `scale(${p})` : undefined, transformOrigin: foot }}>
          <div style={{ position: "absolute", left: says.x - x, top: says.y - y, width: says.w, height: says.h, borderRadius: 30, boxShadow: "0 18px 40px rgba(2,8,11,0.34)" }} />
          <Shot n={n} />
        </div>
      ) : null}
    </>
  );
};

// ── 1. The first page of Upstream ──

const H = GEO.hero;
export const homeOtter = (wide: boolean) => ({ ...mid((wide ? H.hw : H.hs).otter), size: (wide ? H.hw : H.hs).otter.w });
export const homeStart = (wide: boolean) => mid((wide ? H.hw : H.hs).b1);
export type HomeTimes = { dots: number; says: number; press: number };
export const Home: React.FC<{ t: number; k: HomeTimes; wide: boolean }> = ({ t, k, wide }) => {
  const g = wide ? H.hw : H.hs;
  return (
    <>
      <Shot n={wide ? "hw" : "hs"} y={36} />
      <Press t={t} at={k.press} r={g.b1} radius={30} />
      <Says t={t} n={wide ? "hw-says" : "hs-says"} says={g.says} dots={k.dots} at={k.says} />
    </>
  );
};

// ── 2. The open issues, and the issue ──

const VIEW = { x: 27.39, y: 237.33, w: 373, h: 370.875 };
export const FRAME = { x: 401.39, y: 99.98, w: 631.22, h: 508.22 };
export const PANE = { x: 27.5, y: 100, w: 373, h: 383 };
const FIRST = 243.93;
/** Where the list stops: a complete row is at its top. */
const SCROLL = { wide: 622.71 - FIRST, square: 755.27 - FIRST };
export const ROW = (wide: boolean): Box => ({ ...GEO.row, y: GEO.row.y - (wide ? SCROLL.wide : SCROLL.square) });
export const CHIP = { x: 478, y: 540 };
export const LAUNCH = { x: 966, y: 580 };
/** The model list: where it opens in the page, and the row that the pointer takes. */
export const POP = { x: 417.75, y: 79.75, w: 504, h: 440, pick: { x: 197.9, y: 148.4 } };
export type TaskTimes = { scroll: number; stop: number; hover: number; press: number; chip: number; pick: number; launch: number };

export const Tasks: React.FC<{ t: number; k: TaskTimes; wide: boolean; popBack: number }> = ({ t, k, wide, popBack }) => {
  const snap = useSnap();
  const p = tw(t, k.scroll, k.stop, ease.inOut);
  const y = p * (wide ? SCROLL.wide : SCROLL.square);
  const list: Cut = t >= k.press ? "s-10" : t >= k.hover ? "s-hov" : "s-32";
  const chosen = t >= k.press;
  const open = t >= k.chip && t < popBack;
  const dock: Cut = t >= k.launch - 0.16 ? "dock2" : t >= k.pick ? "dock1" : open ? "dock-open" : "dock0";
  const narrow = !wide && t < k.press + 1.4;
  return (
    <>
      {narrow ? <Shot n="pane" x={PANE.x} y={PANE.y} /> : <Shot n={chosen ? "t-10" : "t-32"} y={46} />}
      {chosen && !narrow ? <Shot n={dock} x={403.39} y={515.12} /> : null}
      <Press t={t} at={k.launch} r={{ x: 915.61, y: 562, w: 101.6, h: 35.2 }} radius={9} />
      {wide || narrow ? (
        <div style={{ position: "absolute", left: snap(VIEW.x), top: snap(VIEW.y), width: VIEW.w, height: VIEW.h, overflow: "hidden" }}>
          <div style={{ position: "absolute", left: 0, top: 0, transform: `translateY(${p >= 1 ? -snap(y) : -y}px)` }}><Shot n={list} x={GEO.strip.x - VIEW.x} y={GEO.strip.y - VIEW.y} /></div>
        </div>
      ) : null}
    </>
  );
};

// ── 3 and 4. The chat ──

const BG = "#0f1417";
export const CHAT = { wide: { w: 780, run: 433, end: 428 }, square: { w: 480, run: 483, end: 428 } };
const Bubble: React.FC<{ t: number; n: Cut; at: number; x: number; y: number }> = ({ t, n, at, x, y }) => {
  const snap = useSnap();
  const p = spr(t - at, 1.7, 0.78);
  if (p <= 0) return null;
  const c = cut(n);
  return <div style={{ position: "absolute", left: snap(x), top: snap(y), width: c.w, height: c.h, borderRadius: 16, overflow: "hidden", opacity: tw(t, at, at + 0.1), transform: Math.abs(1 - p) > 0.0006 ? `translateY(${(1 - p) * 46}px) scale(${mix(0.86, 1, p)})` : undefined, transformOrigin: "100% 100%" }}><Shot n={n} /></div>;
};
export type RunTimes = { ask: number; one: number; two: number; working: number };
export const ChatRun: React.FC<{ t: number; k: RunTimes; wide: boolean }> = ({ t, k, wide }) => {
  const c = wide ? CHAT.wide : CHAT.square;
  const [ask, y] = wide ? [GEO["cw-ask"], [97, 160, 231.7, 285]] : [GEO["cs-ask"], [97, 186.5, 257.7, 332]];
  const n = (s: string) => `${wide ? "cw" : "cs"}-${s}` as Cut;
  const comp = wide ? GEO["cw-comp"] : GEO["cs-comp"];
  const alive = tw(t, k.working, k.working + 0.3);
  return (
    <div style={{ position: "absolute", left: 0, top: 0, width: c.w, height: c.run + 4, background: BG }}>
      <Shot n={n("head")} />
      <Bubble t={t} n={n("ask")} at={k.ask} x={ask[0] as number} y={y[0]} />
      <Line t={t} n={n("m1")} x={22} y={y[1]} at={k.one} />
      <Line t={t} n={n("m2")} x={22} y={y[2]} at={k.two} />
      <Shot n={n("working")} x={26} y={y[3]} o={alive * (0.72 + 0.28 * Math.cos((t - k.working) * 5))} />
      <Shot n={n("c2")} x={comp[0] as number} y={c.run - 111} />
    </div>
  );
};

export type EndTimes = { one: number; two: number; type: number; typeDur: number; send: number; done: number };
const LETTERS = [11, 17.6, 23.8, 27.3, 31, 38.6, 46.4, 54, 61.4, 65.2, 68.6, 72.6, 77];
export const sendAt = (wide: boolean): Pt => (wide ? { x: 726, y: 428 - 111 + 72.4 } : { x: 430.4, y: 428 - 111 + 72.4 });
export const ChatEnd: React.FC<{ t: number; k: EndTimes; wide: boolean }> = ({ t, k, wide }) => {
  const c = wide ? CHAT.wide : CHAT.square;
  const yes = wide ? GEO["cw-yes"] : GEO["cs-yes"];
  const comp = wide ? GEO["cw-comp"] : GEO["cs-comp"];
  const n = (s: string) => `${wide ? "cw" : "cs"}-${s}` as Cut;
  const snap = useSnap();
  const i = Math.floor(((t - k.type) / k.typeDur) * LETTERS.length);
  const typing = t >= k.type && t < k.send;
  const edge = 24 + (i >= LETTERS.length ? 80 : i <= 0 ? 0 : LETTERS[i - 1]);
  return (
    <div style={{ position: "absolute", left: 0, top: 0, width: c.w, height: c.end + 4, background: BG }}>
      <Shot n={n("head")} />
      <Line t={t} n={n("m3")} x={22} y={94} at={k.one} />
      <Line t={t} n={n("q")} x={22} y={156} at={k.two} />
      <Bubble t={t} n={n("yes")} at={k.send + 0.06} x={yes[0] as number} y={206} />
      <Line t={t} n={n("done")} x={22} y={270} at={k.done} />
      <div style={{ position: "absolute", left: snap(comp[0] as number), top: snap(c.end - 111), width: comp[1] as number, height: comp[2] as number }}>
        <Shot n={typing ? n("blank") : n("c0")} />
        {typing ? (
          i >= LETTERS.length ? <Shot n={n("c1")} /> : <>
            <div style={{ position: "absolute", left: 0, top: 0, width: edge, height: 46, overflow: "hidden" }}><Shot n={n("c1")} /></div>
            <div style={{ position: "absolute", left: edge + 1, top: 20, width: 1.2, height: 18, background: "#fff" }} />
          </>
        ) : null}
      </div>
    </div>
  );
};

/** The real change. Its new lines come one after the other. */
const NEW_Y = 240;
const LINES = 10;
const STEP = 19.75;
const grown = (t: number, at: number) => Math.min(LINES, Math.max(0, Math.floor((t - at) / 0.1) + 1));
const Grow: React.FC<{ t: number; at: number; empty: Cut; full: Cut; top: number }> = ({ t, at, empty, full, top }) => {
  const n = grown(t, at);
  const snap = useSnap();
  const c = cut(full);
  return (
    <>
      <Shot n={n >= LINES ? full : empty} />
      {n > 0 && n < LINES ? <div style={{ position: "absolute", left: 0, top: 0, width: c.w, height: snap(top + n * STEP), overflow: "hidden" }}><Shot n={full} /></div> : null}
    </>
  );
};
export const DIFF = { w: 792, h: 438.5 };
export const Diff: React.FC<{ t: number; at: number }> = ({ t, at }) => <Grow t={t} at={at} empty="diff0" full="diff1" top={NEW_Y} />;
export const Code: React.FC<{ t: number; at: number }> = ({ t, at }) => <Grow t={t} at={at} empty="code0" full="code1" top={NEW_Y - 40} />;

// ── The terminal: the same command before and after the change (real output of the project) ──

const CMD = "split-finance balances --group $GROUP";
const [ALEX, MAYA, SAM] = ["5e0c7a12-3f4b-4d8e-a1c6-90b7d2e8f315", "a94d1f68-c2e7-4b05-8f3a-6d17e5b0c942", "d37b85e0-6a19-4cf2-b7d4-21f8c36a9e07"];
const JSON_OUT = JSON.stringify([{ currency: "EUR", net: { [ALEX]: 8500, [MAYA]: -4250, [SAM]: -4250 }, settlements: [{ from: MAYA, to: ALEX, amount: 4250 }, { from: SAM, to: ALEX, amount: 4250 }] }], null, 2).split("\n");
const TABLE_OUT = ["MEMBER  BALANCE", "Alex    EUR +85.00", "Maya    EUR -42.50", "Sam     EUR -42.50", "", "Maya pays Alex EUR 42.50", "Sam pays Alex EUR 42.50"];
export const TERM = { wide: { w: 1220, h: 870 }, square: { w: 1000, h: 870 } };
export type TermTimes = { print: number; wipe: number; wiped: number };
export const Terminal: React.FC<{ t: number; k: TermTimes; wide: boolean }> = ({ t, k, wide }) => {
  const { w, h } = wide ? TERM.wide : TERM.square;
  const n = Math.floor((t - k.print) / 0.022);
  const p = tw(t, k.wipe, k.wiped, ease.inOut);
  const x = Math.round(mix(-190, w + 190, p));
  const big = wide ? { size: 56, lh: 80 } : { size: 38.5, lh: 80 };
  const mono: React.CSSProperties = { position: "absolute", fontFamily: FONT.mono, whiteSpace: "pre", fontVariantLigatures: "none" };
  const prompt = <><span style={{ color: "#5fe0a0" }}>$ </span>{CMD}</>;
  return (
    <div style={{ position: "absolute", left: 0, top: 0, width: w, height: h, background: "#0c0f16" }}>
      <div style={{ position: "absolute", inset: 0, clipPath: p > 0 ? `inset(0 0 0 ${Math.max(0, Math.min(w, x))}px)` : undefined }}>
        <div style={{ ...mono, left: 40, top: 70, fontSize: 25.5, lineHeight: "32.4px", color: "#aeb6c6" }}>
          <div style={{ color: "#fff" }}>{prompt}</div>
          {JSON_OUT.map((line, i) => <div key={i} style={{ height: 32.4, visibility: i <= n ? "visible" : "hidden" }}>{line}</div>)}
        </div>
      </div>
      {p > 0 ? (
        <div style={{ position: "absolute", inset: 0, background: "#0c1a1a", clipPath: p < 1 ? `inset(0 ${Math.max(0, w - Math.max(0, x))}px 0 0)` : undefined }}>
          <div style={{ ...mono, left: wide ? 70 : 42, top: 92, fontSize: big.size, lineHeight: `${big.lh}px`, color: "#fff" }}>
            <div style={{ color: "#8fb3ad", fontSize: wide ? 44 : 38.5 }}>{prompt}</div>
            {TABLE_OUT.map((line, i) => <div key={i} style={{ height: line ? big.lh : big.lh * 0.45, color: i === 0 ? "#5fe0a0" : "#fff", fontWeight: i === 0 ? 600 : 500 }}>{line}</div>)}
          </div>
        </div>
      ) : null}
      <div style={{ position: "absolute", left: 0, top: 0, width: w, height: 54, background: "#1a1e29", borderBottom: "1px solid rgba(255,255,255,0.1)" }}>
        {["#ff5f57", "#febc2e", "#28c840"].map((c, i) => <div key={c} style={{ position: "absolute", left: 26 + i * 30, top: 18, width: 18, height: 18, borderRadius: 9, background: c }} />)}
        <div style={{ position: "absolute", left: 0, right: 0, top: 0, lineHeight: "54px", textAlign: "center", fontFamily: FONT.sans, fontSize: 25, fontWeight: 560, color: "#c5cad8" }}>yoink-labs/split</div>
      </div>
      {p > 0 && p < 1 ? <div style={{ position: "absolute", left: x - 5, top: 54, width: 10, height: h - 54, background: "#fff", boxShadow: "0 0 50px 12px rgba(255,190,90,0.9)" }} /> : null}
      {p > 0 && p < 1 ? <Otter mood="done" age={0.62 + (t - k.wipe) * 0.7} x={x} y={h * 0.56} size={460} r={9 * Math.sin((t - k.wipe) * 9)} /> : null}
    </div>
  );
};

// ── 5. After the pull request ──

export const BLOCK: Pt = { x: GEO.block[0] + 8.1, y: GEO.block[1] + 12 };
export type ReviewTimes = { says: number; block: number };
export const Review: React.FC<{ t: number; k: ReviewTimes }> = ({ t, k }) => {
  const g = H.rw;
  const c = mid(g.otter);
  const [bx, by] = GEO.block;
  const b = cut("block");
  const drop = tw(t, k.block, k.block + 0.34, (x) => x * x);
  const on = Math.max(0, t - k.block - 0.34);
  const squash = on > 0 ? 0.32 * Math.exp(-on * 9) * Math.cos(on * 26) : 0;
  const glow = on > 0 ? Math.min(1, on * 8) : 0;
  return (
    <>
      <Shot n="rw" y={100} />
      <Otter mood={t >= k.says - 0.6 ? "done" : "idle"} age={t - k.says + 0.6} x={c.x} y={c.y} size={g.otter.w} />
      <Says t={t} n="rw-says" says={g.says} at={k.says} />
      {drop > 0 ? (
        <>
          {glow > 0 ? <div style={{ position: "absolute", left: BLOCK.x - 13, top: BLOCK.y - 150, width: 26, height: 156, borderRadius: 13, background: "linear-gradient(0deg, rgba(110,235,255,0.75), rgba(110,235,255,0))", opacity: glow * (0.45 + 0.4 * Math.exp(-on * 2.2)) }} /> : null}
          {[0, 0.2].map((d) => { const q = tw(on, d, d + 0.7, ease.out); return q > 0 && q < 1 ? <div key={d} style={{ position: "absolute", left: BLOCK.x - 60, top: BLOCK.y + 6 - 30, width: 120, height: 60, borderRadius: "50%", border: "2.4px solid #8beeff", opacity: 1 - q, transform: `scale(${q})` }} /> : null; })}
          <div style={{ position: "absolute", left: bx, top: by, width: b.w, height: b.h, transform: drop < 1 || Math.abs(squash) > 0.002 ? `translateY(${(drop - 1) * 210}px) scale(${1 + squash * 0.5},${1 - squash})` : undefined, transformOrigin: "50% 100%", filter: `brightness(${1 + 0.55 * glow})` }}><Shot n="block" /></div>
        </>
      ) : null}
    </>
  );
};
