import React from "react";
import { AbsoluteFill } from "remotion";
import { FONT } from "../../kit/brand";
import { ease } from "../../kit/timing";
import { clamp, Head, mix, spr, tw, type Pt } from "../ios/base";
import { GEO, hop, Otter } from "./parts";

/** The river of the opening. The water goes to the left, the otter swims against it. */
type Band = { y: number; a: number; l: number; v: number; ph: number };
const BANDS: Record<"far" | "back" | "mid" | "front", Band> = {
  far: { y: 676, a: 9, l: 620, v: 90, ph: 0.4 },
  back: { y: 734, a: 13, l: 760, v: 150, ph: 2.1 },
  mid: { y: 832, a: 17, l: 900, v: 230, ph: 4.2 },
  front: { y: 962, a: 20, l: 1080, v: 330, ph: 1.2 },
};
const TAU = Math.PI * 2;
const wave = (b: Band, x: number, t: number) => {
  const p = (TAU * (x + b.v * t)) / b.l + b.ph;
  return { y: b.y + b.a * Math.sin(p) + b.a * 0.4 * Math.sin(p * 2.3 + 1), slope: (TAU / b.l) * b.a * (Math.cos(p) + 0.92 * Math.cos(p * 2.3 + 1)) };
};

const Water: React.FC<{ b: Band; t: number; W: number; H: number; id: string; top: string; low: string; crest: number }> = ({ b, t, W, H, id, top, low, crest }) => {
  const pts: string[] = [];
  for (let x = -20; x <= W + 20; x += 20) pts.push(`${x},${wave(b, x, t).y.toFixed(2)}`);
  const line = `M${pts.join("L")}`;
  // Streaks that the water carries, each on its own line.
  const streaks = Array.from({ length: 7 }, (_, i) => {
    const span = W + 500;
    const len = 60 + ((i * 53) % 90);
    const x = ((((i * 397 + 120 - b.v * 1.12 * t) % span) + span) % span) - 200;
    return { x, y: wave(b, x, t).y + 34 + ((i * 29) % 58), len };
  });
  return (
    <svg width={W} height={H} style={{ position: "absolute", inset: 0 }}>
      <defs><linearGradient id={id} x1="0" y1={b.y - 20} x2="0" y2={b.y + 260} gradientUnits="userSpaceOnUse"><stop offset="0" stopColor={top} /><stop offset="1" stopColor={low} /></linearGradient></defs>
      <path d={`${line}L${W + 20},${H + 10}L-20,${H + 10}Z`} fill={`url(#${id})`} />
      <path d={line} fill="none" stroke="#fff" strokeOpacity={crest} strokeWidth={5} strokeLinecap="round" />
      {streaks.map((s, i) => <line key={i} x1={s.x} x2={s.x + s.len} y1={s.y} y2={s.y} stroke="#fff" strokeOpacity={crest * 0.5} strokeWidth={6} strokeLinecap="round" />)}
    </svg>
  );
};

/** An open issue, as a card. The titles are real issues of the project that the ad uses. */
export const IssueCard: React.FC<{ lines: string[]; id: string; w: number; hot?: boolean }> = ({ lines, id, w, hot }) => (
  <div style={{ position: "absolute", left: -w / 2, bottom: 0, width: w, boxSizing: "border-box", padding: "20px 26px 20px 22px", borderRadius: 26, background: hot ? "#fff" : "#17132e", color: hot ? "#14111f" : "#f4f2fb", boxShadow: `0 18px 34px -10px rgba(12,2,70,0.55), inset 0 0 0 1.5px rgba(255,255,255,0.16)`, fontFamily: FONT.sans, display: "flex", gap: 16 }}>
    <svg width={34} height={34} viewBox="0 0 24 24" style={{ flex: "none", marginTop: 3 }}><circle cx="12" cy="12" r="9" fill="none" stroke={hot ? "#1a9c4b" : "#3fd06e"} strokeWidth="2.6" /><circle cx="12" cy="12" r="3.4" fill={hot ? "#1a9c4b" : "#3fd06e"} /></svg>
    <div>
      {lines.map((x) => <div key={x} style={{ fontSize: 34, lineHeight: "41px", fontWeight: 580, letterSpacing: "-0.022em", whiteSpace: "nowrap" }}>{x}</div>)}
      <div style={{ fontFamily: FONT.mono, fontSize: 25, lineHeight: "34px", opacity: 0.6, marginTop: 3 }}>{id}</div>
    </div>
  </div>
);

const SIZE = 600;
/** The centre of the otter's picture while it swims, without the water's movement. */
const seat = (W: number): Pt => ({ x: W / 2, y: 752 });
const tops0 = GEO.tops[0];
const JUMP = 1.02;
const ON = JUMP + 0.46;
const DONE = ON - 0.62;

const swim = (t: number, W: number) => {
  const s = seat(W);
  const w = wave(BANDS.mid, s.x, t * 0.8);
  const k = Math.max(0, t - ON);
  const hit = k > 0 ? 30 * Math.exp(-k * 6) * Math.sin(k * 15) : 0;
  return { x: s.x + 7 * Math.sin(t * 2.4), y: s.y + (w.y - BANDS.mid.y) * 0.9 + hit, r: clamp(w.slope * 34, -4, 4) + 2.4 * Math.sin(t * 5), sq: k > 0 ? 0.07 * Math.exp(-k * 7) * Math.cos(k * 16) : 0 };
};
/** Where the otter is at the end of the opening, for its way into the app. */
export const otterAt = (t: number, W: number) => ({ ...swim(t, W), size: SIZE, age: t - DONE });

type Drift = { lines: string[]; id: string; w: number; x: number; band: keyof typeof BANDS; v: number; s: number };
const DRIFT: Drift[] = [
  { lines: ["Spanish localization"], id: "split #16", w: 420, x: 0.13, band: "back", v: 110, s: 0.84 },
  { lines: ["CLI: add shell completions"], id: "split #9", w: 520, x: 1.02, band: "back", v: 130, s: 0.84 },
  { lines: ["Support more currencies"], id: "split #8", w: 490, x: 0.2, band: "front", v: 210, s: 1 },
  { lines: ["Export a ledger as CSV"], id: "split #30", w: 474, x: 1.32, band: "front", v: 250, s: 1 },
];
const DRIFT_SQUARE: Record<string, number> = { "split #16": 0.08, "split #9": 1.12, "split #8": 0.16, "split #30": 1.62 };

const Floating: React.FC<{ d: Drift; t: number; W: number; wide: boolean }> = ({ d, t, W, wide }) => {
  const b = BANDS[d.band];
  const x = (wide ? d.x : DRIFT_SQUARE[d.id]) * W - d.v * t;
  const w = wave(b, x, t);
  return <div style={{ position: "absolute", left: 0, top: 0, width: 0, height: 0, transform: `translate(${x}px,${w.y + 26 * d.s}px) rotate(${clamp(w.slope * 40, -6, 6)}deg) scale(${d.s})` }}><IssueCard lines={d.lines} id={d.id} w={d.w} /></div>;
};

/** Drops that fly out of the water and fall back into it. Draw it behind the band that it comes from. */
const Splash: React.FC<{ t: number; at: number; x: number; y: number; n: number; w: number; p: number }> = ({ t, at, x, y, n, w, p }) => {
  const k = t - at;
  if (k <= 0 || k > 0.95) return null;
  return <>{Array.from({ length: n }, (_, i) => {
    const u = (i / (n - 1)) * 2 - 1;
    const late = ((i * 5) % 7) * 0.012;
    const q = Math.max(0, k - late);
    const up = (430 + ((i * 173) % 340) - 170 * u * u) * p;
    const r = 5 + ((i * 11) % 13);
    const dy = -up * q + 950 * q * q;
    return dy > 60 ? null : <div key={i} style={{ position: "absolute", left: -r, top: -r, width: 2 * r, height: 2 * r, borderRadius: "50%", background: i % 3 ? "#8fd0ff" : "#fff", transform: `translate(${x + u * w * (0.5 + 0.62 * q)}px,${y + dy}px)` }} />;
  })}</>;
};

/** The opening: real open issues float down the river. The otter swims against it, and one issue jumps on its head. */
export const Hook: React.FC<{ t: number; W: number; H: number; wide: boolean; outAt: number }> = ({ t, W, H, wide, outAt }) => {
  const o = swim(t, W);
  const age = t - DONE;
  // The card with the issue: it floats in from the right, and then it is on the head of the otter.
  const j = clamp((t - JUMP) / (ON - JUMP));
  const fx = W * (wide ? 0.98 : 1.24) - (wide ? 560 : 520) * Math.min(t, JUMP);
  const fw = wave(BANDS.front, fx, Math.min(t, JUMP));
  const head = { x: o.x, y: o.y - SIZE * (0.5 - tops0) - hop(age) * SIZE * tw(t, ON - 0.16, ON) + 13 };
  const card = { x: mix(fx, head.x, ease.soft(j)), y: mix(fw.y + 22, head.y, j) - 4 * j * (1 - j) * 210, r: mix(clamp(fw.slope * 40, -6, 6), -3 + 2.5 * Math.sin(t * 4), j) - 14 * Math.sin(Math.PI * j) };
  const lands = 1 + 0.1 * Math.exp(-Math.max(0, t - ON) * 8) * Math.sin(Math.max(0, t - ON) * 24);
  const ten = <div style={{ position: "absolute", left: 0, top: 0, width: 0, height: 0, transform: `translate(${card.x}px,${card.y}px) rotate(${card.r}deg) scale(${lands})` }}><IssueCard hot lines={["CLI: human-readable output", "for list commands"]} id="split #10" w={530} /></div>;
  const drift = (b: keyof typeof BANDS) => DRIFT.filter((d) => d.band === b).map((d) => <Floating key={d.id} d={d} t={t} W={W} wide={wide} />);
  const h = wide ? { size: 132, cy: 176 } : { size: 112, cy: 166 };
  return (
    <AbsoluteFill>
      <Water b={BANDS.far} t={t} W={W} H={H} id="w0" top="#5b48f5" low="#4a37e6" crest={0.22} />
      {drift("back")}
      <Water b={BANDS.back} t={t} W={W} H={H} id="w1" top="#4767ff" low="#3b52ee" crest={0.34} />
      <Splash t={t} at={ON - 0.02} x={o.x} y={BANDS.mid.y + 26} n={22} w={430} p={1.2} />
      {t < outAt ? <Otter mood={age >= 0 ? "done" : "idle"} age={age >= 0 ? age : t + 0.2} x={o.x} y={o.y} size={SIZE} r={o.r} sx={1 + o.sq} sy={1 - o.sq} /> : null}
      <Water b={BANDS.mid} t={t} W={W} H={H} id="w2" top="#3590ff" low="#2a74f2" crest={0.5} />
      {[0, 1].map((i) => { const k = (t * 0.9 + i * 0.5) % 1; const y = wave(BANDS.mid, o.x, t).y + 14; return <div key={i} style={{ position: "absolute", left: o.x - 208 - 100 * k, top: y - 8, width: 416 + 200 * k, height: 48 + 28 * k, borderRadius: "50%", border: "5px solid #fff", opacity: 0.42 * (1 - k), clipPath: "inset(45% -10% -10% -10%)" }} />; })}
      {drift("front")}
      {j <= 0 ? ten : null}
      <Splash t={t} at={JUMP - 0.02} x={fx} y={fw.y + 24} n={16} w={380} p={0.9} />
      <Water b={BANDS.front} t={t} W={W} H={H} id="w3" top="#22b0ff" low="#1a86f5" crest={0.62} />
      {j > 0 ? ten : null}
      <Head t={t} lines={["Your AI plan helps", "open source"]} inAt={-2} outAt={outAt - 0.06} size={h.size} cx={W / 2} cy={h.cy} dot="#fff" />
    </AbsoluteFill>
  );
};
