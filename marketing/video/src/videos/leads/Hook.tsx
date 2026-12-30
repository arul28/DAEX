import React from "react";
import { AbsoluteFill, Img, staticFile } from "remotion";
import { FONT } from "../../kit/brand";
import { ease } from "../../kit/timing";
import { Head, mix, spr, tw, type Pt } from "../ios/base";

/** The opening: five agents that all ask you for something. Then one Lead comes in and takes them over. */
const AGENTS = [
  { logo: "claude-color", ask: "I'm stuck" },
  { logo: "codex-color", ask: "Which file?" },
  { logo: "gemini-color", ask: "Need input" },
  { logo: "cursor", ask: "Merge now?" },
  { logo: "deepseek-color", ask: "Try again?" },
];
/** When the Lead comes in, and when it stands. */
export const DROP = 1.06;
const LAND = DROP + 0.3;

type Geo = { disc: number; font: number; loose: Pt[]; lead: Pt; body: number; row: number; gap: number; head: { size: number; cy: number }; a: string[]; b: string[]; seat: number[] };
const geo = (W: number, wide: boolean): Geo =>
  wide
    ? { disc: 176, font: 46, loose: [{ x: 210, y: 560 }, { x: 560, y: 880 }, { x: 860, y: 570 }, { x: 1180, y: 890 }, { x: 1480, y: 560 }], lead: { x: W / 2, y: 545 }, body: 330, row: 900, gap: 330, head: { size: 150, cy: 220 }, a: ["Stop managing agents"], b: ["Talk to one Lead"], seat: [0, 1, 2, 3, 4] }
    : { disc: 144, font: 42, loose: [{ x: 150, y: 500 }, { x: 610, y: 470 }, { x: 330, y: 730 }, { x: 160, y: 950 }, { x: 690, y: 920 }], lead: { x: W / 2, y: 540 }, body: 300, row: 890, gap: 196, head: { size: 122, cy: 172 }, a: ["Stop managing", "agents"], b: ["Talk to", "one Lead"], seat: [0, 3, 2, 1, 4] };

/** The picture of the avatar is 1001 px wide; its body is 840 px wide. */
export const FACE = 1001 / 840;
export const Avatar: React.FC<{ t: number; x: number; y: number; body: number; sx?: number; sy?: number; o?: number }> = ({ t, x, y, body, sx = 1, sy = 1, o = 1 }) => {
  const f = Math.max(0, Math.min(199, Math.round((t - DROP) * 60)));
  const s = body * FACE;
  return <Img src={staticFile(`leads/avatar/${String(f).padStart(4, "0")}.webp`)} style={{ position: "absolute", left: 0, top: 0, width: s, height: s, opacity: o, transform: `translate(${x - s / 2}px,${y - s / 2}px) scale(${sx},${sy})`, transformOrigin: "50% 83%" }} />;
};

const seatOf = (g: Geo, i: number, W: number): Pt => ({ x: W / 2 + (g.seat[i] - 2) * g.gap, y: g.row });
const Tick: React.FC<{ size: number }> = ({ size }) => (
  <svg width={size} height={size} viewBox="0 0 40 40" style={{ display: "block" }}><circle cx="20" cy="20" r="20" fill="#19b46a" /><path d="M11.5 20.8l6 6 11-12.6" fill="none" stroke="#fff" strokeWidth="4.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
);

export const Hook: React.FC<{ t: number; W: number; wide: boolean; outAt: number }> = ({ t, W, wide, outAt }) => {
  const g = geo(W, wide);
  const tidy = AGENTS.map((_, i) => tw(t, LAND - 0.04 + Math.abs(g.seat[i] - 2) * 0.04, LAND + 0.5 + Math.abs(g.seat[i] - 2) * 0.04, ease.inOut));
  const at = AGENTS.map((_, i) => {
    const s = seatOf(g, i, W);
    const a = g.loose[i];
    const shake = 1 - tidy[i];
    return { x: mix(a.x, s.x, tidy[i]) + shake * 9 * Math.sin(t * 2.3 + i * 2), y: mix(a.y, s.y, tidy[i]) + shake * 12 * Math.sin(t * 2.9 + i * 1.3), r: shake * 5 * Math.sin(t * 2.6 + i * 1.9) };
  });
  // The Lead falls in and bounces one time.
  const fall = tw(t, DROP, LAND, ease.in);
  const hit = t - LAND;
  const squash = hit > 0 ? 0.16 * Math.exp(-hit * 7) * Math.cos(hit * 21) : -0.07 * fall;
  const lead = { x: g.lead.x, y: mix(-320, g.lead.y, fall) };
  const top = { x: g.lead.x, y: g.lead.y + g.body * 0.36 };
  return (
    <AbsoluteFill>
      <svg width={W} height={1080} style={{ position: "absolute", left: 0, top: 0 }}>
        {AGENTS.map((a, i) => {
          const q = tw(t, LAND + 0.42 + Math.abs(g.seat[i] - 2) * 0.05, LAND + 0.8 + Math.abs(g.seat[i] - 2) * 0.05, ease.inOut);
          if (q <= 0) return null;
          const e = { x: seatOf(g, i, W).x, y: g.row - g.disc / 2 };
          const mid = (top.y + e.y) / 2 + 12;
          const d = `M${top.x} ${top.y} C${top.x} ${mid + 24} ${e.x} ${mid - 24} ${e.x} ${e.y}`;
          return <path key={a.logo} d={d} fill="none" stroke="#fff" strokeOpacity={0.85} strokeWidth={8} strokeLinecap="round" pathLength={1} strokeDasharray="1 1" strokeDashoffset={1 - q} />;
        })}
      </svg>
      {AGENTS.map((a, i) => {
        const ask = i === 0 ? 1 : spr(t - (-0.6 + i * 0.16), 2.8, 0.6);
        const off = tw(t, LAND - 0.02 + i * 0.03, LAND + 0.18 + i * 0.03, ease.in);
        const ok = spr(t - (LAND + 0.86 + g.seat[i] * 0.075), 2.8, 0.58);
        const bump = 1 + 0.1 * Math.max(0, Math.sin((t * 1.5 + i * 0.37) * Math.PI * 2)) ** 6 * (1 - off);
        return (
          <div key={a.logo} style={{ position: "absolute", left: 0, top: 0, width: 0, height: 0, transform: `translate(${at[i].x}px,${at[i].y}px) rotate(${at[i].r}deg)` }}>
            <div style={{ position: "absolute", left: -g.disc / 2, top: -g.disc / 2, width: g.disc, height: g.disc, borderRadius: g.disc * 0.32, background: "#fff", boxShadow: "0 30px 50px -20px rgba(20,4,90,0.6)" }}>
              <Img src={staticFile(`providers/${a.logo}.svg`)} style={{ position: "absolute", left: g.disc * 0.23, top: g.disc * 0.23, width: g.disc * 0.54, height: g.disc * 0.54 }} />
            </div>
            {off < 1 ? (
              <div style={{ position: "absolute", left: g.disc * 0.3, top: -g.disc * 0.5 - g.font * 1.28, padding: `${g.font * 0.3}px ${g.font * 0.62}px`, borderRadius: `${g.font * 0.86}px ${g.font * 0.86}px ${g.font * 0.86}px 8px`, background: "linear-gradient(170deg,#ff6070,#e5263f)", color: "#fff", fontFamily: FONT.sans, fontWeight: 620, fontSize: g.font, lineHeight: 1.2, letterSpacing: "-0.03em", whiteSpace: "nowrap", boxShadow: "0 18px 34px -14px rgba(60,0,20,0.7)", transformOrigin: "0% 100%", transform: `scale(${Math.max(0, ask) * bump * (1 - off)})` }}>{a.ask}</div>
            ) : null}
            {ok > 0 ? <div style={{ position: "absolute", left: g.disc * 0.5 - g.disc * 0.24, top: -g.disc * 0.5 - g.disc * 0.14, transform: `scale(${ok})`, borderRadius: "50%", boxShadow: "0 0 0 7px #fff" }}><Tick size={g.disc * 0.38} /></div> : null}
          </div>
        );
      })}
      <Head t={t} lines={g.a} inAt={-2} outAt={DROP - 0.12} size={g.head.size} cx={W / 2} cy={g.head.cy} dot="#fff" />
      <Head t={t} lines={g.b} inAt={DROP + 0.12} outAt={outAt - 0.02} size={g.head.size} cx={W / 2} cy={g.head.cy} dot="#fff" />
      {t >= DROP && t < outAt ? <Avatar t={t} x={lead.x} y={lead.y} body={g.body} sx={1 + squash} sy={1 - squash} /> : null}
    </AbsoluteFill>
  );
};

/** The Lead leaves the opening and goes to its own tab in the app. */
export const Flight: React.FC<{ t: number; W: number; wide: boolean; at: number; to: Pt }> = ({ t, W, wide, at, to }) => {
  if (t < at || t > at + 0.98) return null;
  const g = geo(W, wide);
  const q = tw(t, at, at + 0.84, ease.inOut);
  const up = Math.sin(Math.PI * q);
  return <Avatar t={t} x={mix(g.lead.x, to.x, q) + up * (wide ? 90 : 60)} y={mix(g.lead.y, to.y, q) - up * 30} body={mix(g.body, 40, q)} o={1 - tw(t, at + 0.86, at + 0.97)} />;
};
