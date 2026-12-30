/**
 * The DAEX launch ad (v8), on daex.dev's hero sky (`SkyStage`). Every machine
 * is shown inside the real DAEX app: a chat on the left, and the machine's
 * real recording in DAEX's own Screen pane on the right (capture/shots/launch.mjs
 * `macChat`, `linuxChat`; the recordings are a DAEX Cloud Mac and a DAEX Cloud
 * Linux machine, cut by scripts/cut-footage.sh).
 *
 *   0-92     logo and scouts, "Power up your agents with free Linux and macOS VMs."
 *   92-160   "Bring your own subscriptions."  12 coding agents, 200+ model providers
 *   160-300  "Give your agents a free Mac."    the chat builds the iOS app; the cloud Mac in the Screen pane
 *   296-392  "Your agents drive iPhone sims in the cloud."  push into the Simulator; the agent taps through the app
 *   392-500  "Unlimited Linux VMs for your agents."  the chat pays on the checkout; the cloud Linux desktop
 *   500-600  "Orchestrate agents across providers."  the lead message spins up GPT, Claude and DeepSeek threads
 *   600-676  "Even more tools for your agents."  a fly over the real Tools pane
 *   676-750  logo, scouts, "Free and open source.", "Try it free at daex.dev"
 */
import React from "react";
import { AbsoluteFill, Img, OffthreadVideo, Sequence, spring, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import agentsWide from "../../public/captures/dark-agents.json";
import agentsSq from "../../public/captures/dark-agents-sq.json";
import macChat from "../../public/captures/dark-mac-chat.json";
import linuxChat from "../../public/captures/dark-linux-chat.json";
import toolsChat from "../../public/captures/dark-tools-chat.json";
import { BRAND, FONT } from "../kit/brand";
import { SkyStage } from "../kit/SkyStage";
import { Cursor } from "../kit/Cursor";
import { Cutout, type PartsCapture } from "../kit/Cutout";
import { Icon, Wordmark, wordmarkWidth } from "../kit/Logo";
import { Headline, LightSweep } from "../kit/Motion";
import { THEMES } from "../kit/theme";
import { ease, keys, playhead, tween } from "../kit/timing";
import { loadFonts } from "../kit/fonts";

loadFonts();

export const LAUNCH_AD_FRAMES = 750;

const T = THEMES.dark;
const cap = (c: unknown) => c as PartsCapture;
const AGENTS = { wide: cap(agentsWide), sq: cap(agentsSq) };
type PageShot = { name: string; width: number; height: number; frames: number; marks: Record<string, { f: number; screen?: number[] }> };
const MAC_CHAT = macChat as unknown as PageShot;
const LINUX_CHAT = linuxChat as unknown as PageShot;
const TOOLS_CHAT = toolsChat as unknown as PageShot;
const ACCENT = ["free", "Free", "Mac.", "cloud.", "Linux", "VMs", "macOS", "subscriptions.", "providers.", "tools", "Orchestrate"];

/* ── Layout and motion helpers ───────────────────────────────────────── */

function useLayout() {
  const { width: W, height: H, fps } = useVideoConfig();
  const wide = W / H > 1.3;
  return { W, H, wide, cx: W / 2, fps };
}
type Layout = ReturnType<typeof useLayout>;

const springAt = (frame: number, start: number, fps: number, damping = 15, stiffness = 130) => spring({ frame: frame - start, fps, config: { damping, stiffness } });

const At: React.FC<{ x: number; y: number; scale?: number; rot?: number; opacity?: number; blur?: number; children: React.ReactNode }> = ({ x, y, scale = 1, rot = 0, opacity = 1, blur = 0, children }) =>
  opacity <= 0.001 ? null : (
    <div style={{ position: "absolute", left: x, top: y, transform: `scale(${scale}) rotate(${rot}deg)`, opacity: Math.min(1, opacity), filter: blur > 0.3 ? `blur(${blur}px)` : undefined }}>{children}</div>
  );

/* ── Scouts (apps/desktop/src/renderer/assets/bots) ──────────────────── */

export type Animal = "fox" | "owl" | "frog" | "penguin" | "bear" | "cat" | "koala";
type ScoutState = "idle" | "thinking" | "done" | "sig";
const SHEET = { cols: 6, frames: 36, fps: 18 };

export const Scout: React.FC<{ animal: Animal; state: ScoutState; t: number; size: number; fps: number }> = ({ animal, state, t, size, fps }) => {
  const loop = state === "idle" || state === "thinking";
  const raw = Math.floor((Math.max(0, t) * SHEET.fps) / fps);
  const i = loop ? raw % SHEET.frames : Math.min(SHEET.frames - 1, raw);
  return (
    <div
      style={{
        width: size,
        height: size,
        backgroundImage: `url(${staticFile(`scouts/${animal}-${state}.webp`)})`,
        backgroundSize: `${SHEET.cols * size}px ${SHEET.cols * size}px`,
        backgroundPosition: `-${(i % SHEET.cols) * size}px -${Math.floor(i / SHEET.cols) * size}px`,
        filter: "drop-shadow(0 10px 18px rgba(0,0,0,0.45))",
      }}
    />
  );
};

/** A scout rising from behind an edge at `top` (render before the thing it hides behind). */
const Peek: React.FC<{ animal: Animal; x: number; top: number; size: number; start: number; doneAt?: number; first?: ScoutState }> = ({ animal, x, top, size, start, doneAt, first = "thinking" }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  if (frame < start) return null;
  const up = springAt(frame, start, fps, 11, 120);
  const done = doneAt !== undefined && frame >= doneAt;
  const state: ScoutState = done ? "done" : first;
  const t = done ? frame - (doneAt as number) : frame - start;
  const bob = done ? 0 : Math.sin((frame - start) / 9) * 3;
  return (
    <div style={{ position: "absolute", left: x - size / 2, top: top - size * 0.74 + (1 - up) * size * 0.75 + bob }}>
      <Scout animal={animal} state={state} t={t} size={size} fps={fps} />
    </div>
  );
};

/* ── Words ───────────────────────────────────────────────────────────── */

const Words: React.FC<{ title: string; sub?: string; enter: number; exit: number; x: number; y: number; align: "left" | "center"; size: number; width: number }> = ({ title, sub, enter, exit, x, y, align, size, width }) => {
  const frame = useCurrentFrame();
  if (frame < enter - 1 || frame > exit + 14) return null;
  const subIn = tween(frame, [enter + 8, enter + 20], [0, 1]) * (1 - tween(frame, [exit, exit + 8], [0, 1], ease.in));
  return (
    <div style={{ position: "absolute", left: align === "center" ? x - width / 2 : x, top: y, width }}>
      <Headline text={title} accent={ACCENT} enter={enter} exit={exit} size={size} align={align} weight={720} stagger={1.6} />
      {sub ? (
        <div
          style={{
            marginTop: size * 0.26,
            fontFamily: FONT.sans,
            fontWeight: 560,
            fontSize: size * 0.38,
            lineHeight: 1.3,
            letterSpacing: "-0.015em",
            color: "rgba(233, 228, 255, 0.78)",
            textShadow: "0 2px 18px rgba(5,3,20,0.6)",
            textAlign: align,
            whiteSpace: "pre-line",
            opacity: subIn,
            transform: `translateY(${(1 - subIn) * 14}px)`,
            filter: `blur(${(1 - subIn) * 6}px)`,
          }}
        >
          {sub}
        </div>
      ) : null}
    </div>
  );
};

/* ── The real app window (a page capture: 2x JPEG frames of the whole renderer) ── */

/**
 * The real DAEX window at `k` display px per app CSS px, placed so that app
 * point `focus` sits at screen point (x, y). Animate `k` with a fixed focus to
 * push the camera in.
 */
const AppWindow: React.FC<{ shot: PageShot; f: number; k: number; x: number; y: number; focus: [number, number]; opacity?: number; tilt?: [number, number] }> = ({ shot, f, k, x, y, focus, opacity = 1, tilt }) => {
  if (opacity <= 0.001) return null;
  const fr = Math.max(0, Math.min(shot.frames - 1, Math.round(f)));
  return (
    <div style={{ position: "absolute", inset: 0, opacity: Math.min(1, opacity), perspective: tilt ? 2200 : undefined }}>
      <div
        style={{
          position: "absolute",
          left: x - focus[0] * k,
          top: y - focus[1] * k,
          width: shot.width * k,
          height: shot.height * k,
          borderRadius: 14 * k,
          overflow: "hidden",
          transformOrigin: `${focus[0] * k}px ${focus[1] * k}px`,
          transform: tilt ? `rotateX(${tilt[0]}deg) rotateY(${tilt[1]}deg)` : undefined,
          boxShadow: `0 ${40 * k}px ${110 * k}px rgba(4,2,16,0.7), 0 0 0 1px rgba(196,181,253,0.18), 0 0 ${140 * k}px rgba(124,58,237,0.35)`,
        }}
      >
        <Img src={staticFile(`captures/${shot.name}/${String(fr).padStart(4, "0")}.jpg`)} style={{ width: "100%", height: "100%", display: "block" }} />
      </div>
    </div>
  );
};

/* ── The logo lockup (hook and end card) ─────────────────────────────── */

const Lockup: React.FC<{ tile: number; t: number; scouts: boolean }> = ({ tile, t, scouts }) => {
  const { fps } = useVideoConfig();
  const wmH = tile * 0.46;
  const gap = tile * 0.22;
  const w = tile + gap + wordmarkWidth(wmH);
  const pop = springAt(t, -6, fps, 12, 140);
  const s = tile * 1.15;
  const cast: { animal: Animal; x: number; at: number; rot: number }[] = [
    { animal: "owl", x: -s * 0.86, at: 8, rot: -10 },
    { animal: "fox", x: 0, at: 3, rot: 0 },
    { animal: "frog", x: s * 0.86, at: 12, rot: 10 },
  ];
  return (
    <div style={{ position: "relative", width: 0, height: 0 }}>
      {scouts ? (
        // Clipped at the lockup's top so a rising scout never shows through the wordmark.
        <div style={{ position: "absolute", left: -w, width: w * 2, top: -tile * 0.5 - s * 1.3, height: s * 1.3 + tile * 0.1, overflow: "hidden" }}>
          {cast.map((c) => {
            const up = springAt(t, c.at, fps, 10, 120);
            if (t < c.at) return null;
            return (
              <div key={c.animal} style={{ position: "absolute", left: w + c.x - s / 2, top: s * 1.3 - s * 0.7 + (1 - up) * s * 0.9, transform: `rotate(${c.rot * up}deg)` }}>
                <Scout animal={c.animal} state="sig" t={t - c.at} size={s} fps={fps} />
              </div>
            );
          })}
        </div>
      ) : null}
      <div style={{ position: "absolute", left: -w / 2, top: -tile / 2, display: "flex", alignItems: "center", gap, transform: `scale(${0.8 + 0.2 * pop})`, opacity: Math.min(1, 0.35 + pop) }}>
        <Icon size={tile} shadow={`0 ${tile * 0.12}px ${tile * 0.4}px rgba(0,0,0,0.6), 0 0 ${tile * 0.6}px ${BRAND.accent}88, inset 0 0 0 1px rgba(255,255,255,0.12)`} />
        <Wordmark height={wmH} filter="none" blur={false} reveal={(i) => tween(t, [-8 + i * 2, 4 + i * 2], [0.3, 1], ease.out)} />
      </div>
    </div>
  );
};

/* ── Scene 1: the hook ───────────────────────────────────────────────── */

const Hook: React.FC = () => {
  const frame = useCurrentFrame();
  const L = useLayout();
  if (frame > 100) return null;
  const rise = tween(frame, [26, 42], [0, 1], ease.inOut);
  const tile = L.wide ? 190 : 160;
  const y0 = L.H * 0.56;
  const y1 = L.H * (L.wide ? 0.31 : 0.29);
  const out = tween(frame, [86, 96], [0, 1], ease.in);
  return (
    <>
      <At x={L.cx} y={y0 + (y1 - y0) * rise} scale={1 - 0.3 * rise} opacity={1 - out} blur={out * 8}>
        <Lockup tile={tile} t={frame} scouts />
      </At>
      <Words
        title={L.wide ? "Power up your agents\nwith free Linux and macOS VMs." : "Power up your agents\nwith free Linux\nand macOS VMs."}
        enter={36}
        exit={86}
        x={L.cx}
        y={L.H * (L.wide ? 0.5 : 0.47)}
        align="center"
        size={L.wide ? 100 : 76}
        width={L.W * 0.94}
      />
    </>
  );
};

/* ── Corner brand ────────────────────────────────────────────────────── */

const Corner: React.FC = () => {
  const frame = useCurrentFrame();
  const L = useLayout();
  const o = tween(frame, [94, 104], [0, 1]) * (1 - tween(frame, [672, 682], [0, 1]));
  if (o <= 0) return null;
  const s = L.wide ? 1 : 0.9;
  return (
    <>
      <div style={{ position: "absolute", left: 44 * s, top: 40 * s, display: "flex", alignItems: "center", gap: 12 * s, opacity: o }}>
        <Icon size={40 * s} shadow="0 4px 14px rgba(124, 58, 237, 0.35)" />
        <Wordmark height={21 * s} filter="none" blur={false} />
      </div>
      <div style={{ position: "absolute", right: 48 * s, top: 48 * s, fontFamily: FONT.mono, fontSize: 22 * s, color: "rgba(233,228,255,0.7)", letterSpacing: "0.02em", opacity: o * 0.9 }}>{BRAND.url}</div>
    </>
  );
};

/* ── Scene 2: bring your own subscriptions ───────────────────────────── */

/** daex.dev's agent and provider wall (apps/web/src/components/home/providers.tsx): the 12 agents first. */
const AGENT_MARKS: [string, boolean][] = [
  ["claude-color", false], ["codex-color", false], ["cursor", true], ["opencode", true], ["githubcopilot", true], ["droid", true],
  ["meta-color", false], ["grok", true], ["pi", true], ["devin", false], ["kimi-color", false], ["qwen-color", false],
];
const SOURCE_MARKS: [string, boolean][] = [
  ["openai", true], ["anthropic", true], ["gemini-color", false], ["deepseek-color", false], ["openrouter", true], ["mistral-color", false],
  ["xai", true], ["groq", true], ["ollama", true], ["bedrock-color", false], ["azure-color", false], ["vertexai-color", false],
  ["moonshot", true], ["zhipu-color", false], ["minimax-color", false], ["cohere-color", false], ["perplexity-color", false], ["together-color", false],
  ["fireworks-color", false], ["cerebras-color", false], ["huggingface-color", false], ["nvidia-color", false], ["deepinfra-color", false], ["lmstudio", true],
];

const Subscriptions: React.FC = () => {
  const frame = useCurrentFrame();
  const L = useLayout();
  if (frame < 90 || frame > 164) return null;
  const cols = L.wide ? 9 : 6;
  const rows = L.wide ? 3 : 5;
  const n = cols * rows;
  const marks = [...AGENT_MARKS, ...SOURCE_MARKS].slice(0, n - 1);
  const tile = L.wide ? 138 : 124;
  const gap = L.wide ? 22 : 22;
  const cy = L.H * (L.wide ? 0.62 : 0.6);
  const out = tween(frame, [150, 162], [0, 1], ease.in);
  const count = Math.round(keys(frame, [122, 142], [12, 200], ease.out));
  return (
    <>
      <Words title="Bring your own subscriptions." sub={`${AGENT_MARKS.length} coding agents. 200+ model providers.`} enter={94} exit={150} x={L.cx} y={L.H * (L.wide ? 0.11 : 0.1)} align="center" size={L.wide ? 92 : 70} width={L.W * 0.94} />
      {Array.from({ length: n }, (_, i) => {
        const col = i % cols;
        const row = Math.floor(i / cols);
        const x = L.cx + (col - (cols - 1) / 2) * (tile + gap);
        const y = cy + (row - (rows - 1) / 2) * (tile + gap);
        const agent = i < AGENT_MARKS.length;
        const start = agent ? 98 + i * 1.2 : 112 + (col + row) * 1.4;
        const p = springAt(frame, start, L.fps, 13, 170);
        const last = i === n - 1;
        const mark = marks[i];
        return (
          <At key={i} x={x} y={y + (1 - p) * 36 - out * 24} scale={(0.7 + 0.3 * p) * (1 - 0.06 * out)} opacity={p * 1.4 * (1 - out)} blur={out * 8}>
            <div
              style={{
                position: "absolute",
                left: -tile / 2,
                top: -tile / 2,
                width: tile,
                height: tile,
                borderRadius: tile * 0.26,
                background: last ? `linear-gradient(160deg, #8b5cf6 0%, ${BRAND.accent} 100%)` : agent ? "linear-gradient(160deg, rgba(42,34,74,0.92) 0%, rgba(20,17,36,0.92) 100%)" : "linear-gradient(160deg, rgba(28,24,46,0.8) 0%, rgba(16,14,28,0.8) 100%)",
                border: `1px solid ${agent || last ? "rgba(196,181,253,0.32)" : "rgba(196,181,253,0.14)"}`,
                boxShadow: last ? `0 18px 50px ${BRAND.accent}88, inset 0 1px 0 rgba(255,255,255,0.25)` : "0 16px 30px rgba(0,0,0,0.45), inset 0 1px 0 rgba(255,255,255,0.06)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              {last ? (
                <span style={{ fontFamily: FONT.sans, fontWeight: 760, fontSize: tile * 0.34, letterSpacing: "-0.04em", color: "#fff" }}>{count}+</span>
              ) : mark ? (
                <Img src={staticFile(`providers/${mark[0]}.svg`)} style={{ width: tile * 0.46, height: tile * 0.46, filter: mark[1] ? "invert(1)" : undefined, opacity: agent ? 1 : 0.85 }} />
              ) : null}
            </div>
          </At>
        );
      })}
    </>
  );
};

/* ── Scenes 3 and 4: the cloud Mac, then its Simulator ───────────────── */

/** The phone in the Mac recording (1440x900): the crop phone-beat.mp4 is cut from. */
const PHONE_CROP = { x: 1005, y: 89, w: 368, h: 728 };
const FOOT = { w: 1440, h: 900 };
const PHONE = { start: 300, rate: 1.2 };
const TAPS = [
  { s: 0.24, x: 129, y: 678 },
  { s: 1.2, x: 180, y: 678 },
  { s: 1.98, x: 282, y: 678 },
  { s: 2.88, x: 125, y: 163 },
];

const screenRect = (shot: PageShot) => shot.marks.screen.screen as [number, number, number, number];

function phoneGeo(L: Layout) {
  const h = L.wide ? L.H * 0.8 : L.H * 0.62;
  const w = h * (PHONE_CROP.w / PHONE_CROP.h);
  return { w, h, x: L.wide ? L.W * 0.71 : L.cx, y: L.wide ? L.H * 0.56 : L.H * 0.66 };
}

/** The phone's centre and height inside the app window (app CSS px). */
function phoneInApp(shot: PageShot) {
  const [sx, sy, sw, sh] = screenRect(shot);
  return { cx: sx + ((PHONE_CROP.x + PHONE_CROP.w / 2) / FOOT.w) * sw, cy: sy + ((PHONE_CROP.y + PHONE_CROP.h / 2) / FOOT.h) * sh, h: (PHONE_CROP.h / FOOT.h) * sh };
}

/** Where the app window sits in a machine scene: words on one side, the window on the other. */
function windowGeo(L: Layout, side: "right" | "left") {
  if (L.wide) return { k: 0.7, x: side === "right" ? L.W * 0.655 : L.W * 0.3, y: L.H * 0.56 };
  return { k: 0.6, x: L.cx, y: L.H * 0.68 };
}

const CloudMac: React.FC = () => {
  const frame = useCurrentFrame();
  const L = useLayout();
  if (frame < 156 || frame > 306) return null;
  const g = windowGeo(L, "right");
  const [sx, sy, sw, sh] = screenRect(MAC_CHAT);
  const ph = phoneInApp(MAC_CHAT);
  const pg = phoneGeo(L);
  const inP = springAt(frame, 160, L.fps, 16, 120);
  // Whole window first, a slow push toward the Screen pane, then into the Simulator.
  // A slow push while the words stay (the window never crosses them), then into the Simulator.
  const toScreen = tween(frame, [190, 272], [0, 1], ease.inOut);
  const toPhone = tween(frame, [272, 298], [0, 1], ease.inOut);
  // Wide: anchored on the window's left edge, so it grows to the right, away from the words.
  const anchor: [number, number] = L.wide ? [0, 500] : [800, 500];
  const anchorPos = L.wide ? { x: g.x - 800 * g.k, y: g.y } : { x: g.x, y: g.y };
  const kA = g.k * (1 + 0.08 * toScreen);
  const kAEnd = g.k * 1.08;
  const kPhone = pg.h / ph.h;
  // Into the phone: the phone's point travels to its spot while the zoom grows evenly (log scale).
  const p0 = { x: anchorPos.x + (ph.cx - anchor[0]) * kAEnd, y: anchorPos.y + (ph.cy - anchor[1]) * kAEnd };
  const phoneP = { x: p0.x + (pg.x - p0.x) * toPhone, y: p0.y + (pg.y - p0.y) * toPhone };
  const k = toPhone > 0 ? kAEnd * Math.pow(kPhone / kAEnd, toPhone) : kA;
  const focus: [number, number] = toPhone > 0 ? [ph.cx, ph.cy] : anchor;
  const pos = toPhone > 0 ? phoneP : anchorPos;
  const f = playhead(frame, 166, 292, 0, MAC_CHAT.frames - 1);
  const fade = 1 - tween(frame, [296, 304], [0, 1]);
  const windowTop = pos.y - focus[1] * k;
  const paneX = pos.x + (sx + sw * 0.8 - focus[0]) * k;
  return (
    <>
      <Words
        title={L.wide ? "Give your\nagents a\nfree Mac." : "Give your agents\na free Mac."}
        enter={164}
        exit={268}
        x={L.wide ? 96 : L.cx}
        y={L.wide ? L.H * 0.3 : L.H * 0.075}
        align={L.wide ? "left" : "center"}
        size={L.wide ? 104 : 74}
        width={L.wide ? 560 : L.W * 0.92}
      />
      <div style={{ position: "absolute", inset: 0, transform: `translateY(${(1 - inP) * 70}px)`, opacity: Math.min(1, inP * 1.3) * fade }}>
        <div style={{ opacity: 1 - tween(frame, [262, 274], [0, 1]) }}>
          <Peek animal="owl" x={paneX} top={windowTop} size={L.wide ? 230 : 190} start={178} doneAt={232} />
        </div>
        <AppWindow shot={MAC_CHAT} f={f} k={k} x={pos.x} y={pos.y} focus={focus} />
      </div>
    </>
  );
};

/** A violet ring where the agent tapped (over the real footage). */
const Tap: React.FC<{ x: number; y: number; age: number; size: number }> = ({ x, y, age, size }) => {
  if (age < 0 || age > 16) return null;
  const p = tween(age, [0, 16], [0, 1], ease.out);
  const r = size * (0.35 + 0.65 * p);
  return (
    <>
      <div style={{ position: "absolute", left: x - size * 0.22, top: y - size * 0.22, width: size * 0.44, height: size * 0.44, borderRadius: "50%", background: BRAND.violet, opacity: 0.55 * (1 - p) }} />
      <div style={{ position: "absolute", left: x - r, top: y - r, width: r * 2, height: r * 2, borderRadius: "50%", border: `3px solid ${BRAND.violetSoft}`, opacity: 1 - p }} />
    </>
  );
};

const CloudPhone: React.FC = () => {
  const frame = useCurrentFrame();
  const L = useLayout();
  if (frame < 294 || frame > 398) return null;
  const g = phoneGeo(L);
  const o = tween(frame, [296, 304], [0, 1]) * (1 - tween(frame, [382, 394], [0, 1], ease.in));
  const k = g.h / PHONE_CROP.h;
  const clipT = ((frame - PHONE.start) / L.fps) * PHONE.rate;
  return (
    <>
      <Words
        title={L.wide ? "Your agents\ndrive iPhone\nsims in the cloud." : "Your agents drive iPhone\nsims in the cloud."}
        enter={304}
        exit={380}
        x={L.wide ? 96 : L.cx}
        y={L.wide ? L.H * 0.3 : L.H * 0.075}
        align={L.wide ? "left" : "center"}
        size={L.wide ? 100 : 66}
        width={L.wide ? 860 : L.W * 0.94}
      />
      <div style={{ position: "absolute", inset: 0, opacity: o }}>
        <Peek animal="fox" x={g.x + g.w * 0.24} top={g.y - g.h / 2 + g.h * 0.012} size={L.wide ? 220 : 180} start={310} doneAt={370} first="idle" />
        <div style={{ position: "absolute", left: g.x - g.w / 2, top: g.y - g.h / 2, width: g.w, height: g.h, filter: `drop-shadow(0 30px 60px rgba(0,0,0,0.6)) drop-shadow(0 0 40px ${BRAND.accent}40)` }}>
          <Sequence from={PHONE.start} layout="none">
            <OffthreadVideo src={staticFile("footage/phone-beat.mp4")} playbackRate={PHONE.rate} muted style={{ width: "100%", height: "100%", display: "block", borderRadius: g.w * 0.17 }} />
          </Sequence>
          {frame < PHONE.start ? <Img src={staticFile("footage/phone-first.png")} style={{ position: "absolute", inset: 0, width: "100%", height: "100%", borderRadius: g.w * 0.17 }} /> : null}
          {TAPS.map((tp, i) => (
            <Tap key={i} x={tp.x * k} y={tp.y * k} age={((clipT - tp.s) * L.fps) / PHONE.rate} size={g.w * 0.26} />
          ))}
        </div>
      </div>
    </>
  );
};

/* ── Scene 5: the cloud Linux machine ────────────────────────────────── */

const CloudLinux: React.FC = () => {
  const frame = useCurrentFrame();
  const L = useLayout();
  if (frame < 388 || frame > 506) return null;
  const g = windowGeo(L, "left");
  const [sx, sy, sw, sh] = screenRect(LINUX_CHAT);
  const scr: [number, number] = [sx + sw / 2, sy + sh / 2];
  const inP = springAt(frame, 392, L.fps, 16, 120);
  const push = tween(frame, [404, 494], [0, 1], ease.inOut);
  const k = g.k + ((L.wide ? 0.9 : 0.8) - g.k) * push;
  const focus: [number, number] = [800 + (scr[0] - 120 - 800) * push, 500 + (scr[1] - 500) * push];
  const out = tween(frame, [490, 504], [0, 1], ease.in);
  const f = playhead(frame, 398, 486, 0, LINUX_CHAT.frames - 1);
  const windowTop = g.y - focus[1] * k;
  return (
    <>
      <Words
        title={L.wide ? "Unlimited\nLinux VMs\nfor your agents." : "Unlimited Linux VMs\nfor your agents."}
        enter={400}
        exit={488}
        x={L.wide ? 1180 : L.cx}
        y={L.wide ? L.H * 0.3 : L.H * 0.075}
        align={L.wide ? "left" : "center"}
        size={L.wide ? 86 : 70}
        width={L.wide ? 700 : L.W * 0.92}
      />
      <div style={{ position: "absolute", inset: 0, transform: `translateY(${(1 - inP) * 70 + out * 40}px)`, opacity: Math.min(1, inP * 1.3) * (1 - out), filter: out > 0.02 ? `blur(${out * 8}px)` : undefined }}>
        <Peek animal="frog" x={g.x + (sx + sw * 0.25 - focus[0]) * k} top={windowTop} size={L.wide ? 230 : 190} start={410} doneAt={470} />
        <AppWindow shot={LINUX_CHAT} f={f} k={k} x={g.x} y={g.y} focus={focus} />
      </div>
    </>
  );
};

/* ── Scene 6: one lead, three providers ──────────────────────────────── */

/** The last agents frame before the chat reflows (the "worked for" line lands above everything). */
function stableEnd(c: PartsCapture) {
  const a = c.parts.ask.rects;
  const y = a[30]?.[1];
  for (let i = 31; i < a.length; i += 1) if (a[i]?.[1] !== y) return i - 3;
  return a.length - 1;
}

/** The three subagents in the lead's message, in card order: GPT-6 Luna, Claude Haiku, DeepSeek. */
const THREADS: { mark: string; invert: boolean; tint: string }[] = [
  { mark: "openai", invert: true, tint: "#10a37f" },
  { mark: "claude-color", invert: false, tint: "#d97757" },
  { mark: "deepseek-color", invert: false, tint: "#4d6bfe" },
];

const Orchestrate: React.FC = () => {
  const frame = useCurrentFrame();
  const L = useLayout();
  if (frame < 496 || frame > 606) return null;
  const ac = L.wide ? AGENTS.wide : AGENTS.sq;
  const end = stableEnd(ac);
  const af = playhead(frame, 530, 590, 32, end);
  const out = tween(frame, [590, 604], [0, 1], ease.in);
  const askIn = springAt(frame, 502, L.fps, 15, 130);
  const kAsk = L.wide ? 1.85 : 1.85;
  const kCard = L.wide ? 1.75 : 1.5;
  const ask = { x: L.cx, y: L.H * (L.wide ? 0.38 : 0.34) };
  const askH = (L.wide ? 79 : 151) * kAsk;
  const cardW = (L.wide ? 302 : 426) * kCard;
  const cardH = 69 * kCard;
  const node = L.wide ? 124 : 92;
  const nodes = [0, 1, 2].map((i) => (L.wide ? { x: L.cx + (i - 1) * (cardW + 36), y: L.H * 0.6 } : { x: L.cx - cardW / 2 + node * 0.1, y: L.H * 0.56 + i * (cardH + 34) }));
  const cards = nodes.map((n) => (L.wide ? { x: n.x, y: n.y + node / 2 + 24 + cardH / 2 } : { x: n.x + node / 2 + 22 + cardW / 2, y: n.y }));
  const root = { x: ask.x, y: ask.y + askH / 2 - 6 };
  return (
    <AbsoluteFill style={{ opacity: 1 - out, transform: `translateY(${-out * 40}px)`, filter: out > 0.02 ? `blur(${out * 8}px)` : undefined }}>
      <Words title={L.wide ? "Orchestrate agents across providers." : "Orchestrate agents\nacross providers."} enter={500} exit={590} x={L.cx} y={L.H * (L.wide ? 0.1 : 0.075)} align="center" size={L.wide ? 86 : 66} width={L.W * 0.94} />
      <svg width="100%" height="100%" style={{ position: "absolute", inset: 0, overflow: "visible" }}>
        <defs>
          <filter id="thread-glow" x="-50%" y="-50%" width="200%" height="200%">
            <feGaussianBlur stdDeviation="6" result="b" />
            <feMerge>
              <feMergeNode in="b" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>
        {nodes.map((n, i) => {
          const d = L.wide
            ? `M ${root.x + (i - 1) * 120} ${root.y} C ${root.x + (i - 1) * 120} ${(root.y + n.y) / 2}, ${n.x} ${(root.y + n.y) / 2}, ${n.x} ${n.y - node / 2}`
            : `M ${root.x - 200 + i * 6} ${root.y} C ${root.x - 200} ${(root.y + n.y) / 2}, ${n.x} ${n.y - node * 1.2}, ${n.x} ${n.y - node / 2}`;
          const draw = tween(frame, [516 + i * 4, 534 + i * 4], [0, 1], ease.inOut);
          const run = tween(frame, [522 + i * 4, 546 + i * 4], [0, 1], ease.inOut);
          return (
            <g key={i}>
              <path d={d} pathLength={1} fill="none" stroke={THREADS[i].tint} strokeOpacity={0.85} strokeWidth={3} strokeLinecap="round" strokeDasharray="1 1" strokeDashoffset={1 - draw} />
              {run > 0 && run < 1 ? <path d={d} pathLength={1} fill="none" stroke="#fff" strokeWidth={6} strokeLinecap="round" strokeDasharray="0.1 1.2" strokeDashoffset={0.1 - run * 1.1} filter="url(#thread-glow)" /> : null}
            </g>
          );
        })}
      </svg>
      <At x={ask.x} y={ask.y + (1 - askIn) * 50} scale={0.92 + 0.08 * askIn} opacity={askIn * 1.4}>
        <Cutout capture={ac} part="ask" frame={Math.max(32, af)} k={kAsk} shadow={T.shadow} />
      </At>
      {nodes.map((n, i) => {
        const p = springAt(frame, 532 + i * 4, L.fps, 11, 160);
        const c = cards[i];
        const cp = springAt(frame, 546 + i * 5, L.fps, 14, 130);
        return (
          <React.Fragment key={i}>
            <At x={n.x} y={n.y} scale={0.4 + 0.6 * p} opacity={p * 1.4}>
              <div
                style={{
                  position: "absolute",
                  left: -node / 2,
                  top: -node / 2,
                  width: node,
                  height: node,
                  borderRadius: node * 0.28,
                  background: "linear-gradient(160deg, rgba(42,34,74,0.95), rgba(18,15,32,0.95))",
                  border: `1.5px solid ${THREADS[i].tint}aa`,
                  boxShadow: `0 0 ${node * 0.5}px ${THREADS[i].tint}66, 0 16px 30px rgba(0,0,0,0.5)`,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Img src={staticFile(`providers/${THREADS[i].mark}.svg`)} style={{ width: node * 0.52, height: node * 0.52, filter: THREADS[i].invert ? "invert(1)" : undefined }} />
              </div>
            </At>
            <At x={c.x} y={c.y + (1 - cp) * 30} scale={0.85 + 0.15 * cp} opacity={cp * 1.4}>
              <Cutout capture={ac} part={`card${i}`} frame={af} k={kCard} shadow={T.shadow} />
            </At>
          </React.Fragment>
        );
      })}
    </AbsoluteFill>
  );
};

/* ── Scene 7: the Tools pane, flown over ─────────────────────────────── */

const Tools: React.FC = () => {
  const frame = useCurrentFrame();
  const L = useLayout();
  if (frame < 596 || frame > 682) return null;
  const inP = springAt(frame, 600, L.fps, 16, 110);
  const fly = tween(frame, [600, 676], [0, 1], ease.inOut);
  const out = tween(frame, [664, 678], [0, 1], ease.in);
  // The pane's tiles sit at x 560-1600 of the app; glide from the top tiles to the bottom ones.
  const focus: [number, number] = [1080, 230 + fly * 520];
  const k = (L.wide ? 1.05 : 0.95) + 0.12 * fly;
  const tilt: [number, number] = [22 - 12 * fly, L.wide ? -14 + 10 * fly : -8 + 6 * fly];
  return (
    <>
      <Words title={L.wide ? "Even more tools for your agents." : "Even more tools\nfor your agents."} enter={602} exit={664} x={L.cx} y={L.H * (L.wide ? 0.07 : 0.06)} align="center" size={L.wide ? 86 : 68} width={L.W * 0.94} />
      <div style={{ position: "absolute", inset: 0, maskImage: L.wide ? "linear-gradient(to bottom, transparent 14%, black 30%, black 86%, transparent 100%)" : "linear-gradient(to bottom, transparent 20%, black 36%, black 86%, transparent 100%)", opacity: Math.min(1, inP * 1.3) * (1 - out), filter: out > 0.02 ? `blur(${out * 8}px)` : undefined }}>
        <AppWindow shot={TOOLS_CHAT} f={1} k={k} x={L.cx} y={L.H * 0.6 + (1 - inP) * 120} focus={focus} tilt={tilt} />
      </div>
    </>
  );
};

/* ── Scene 8: the end card ───────────────────────────────────────────── */

const END = 676;

/** The logo, "Free and open source." and the clicked CTA; `at` is the frame it starts (other videos reuse it). */
export const EndCard: React.FC<{ at?: number }> = ({ at = END }) => {
  const frame = useCurrentFrame();
  const L = useLayout();
  const t = frame - at;
  if (t < 0) return null;
  const tile = L.wide ? 180 : 150;
  const cy = L.H * (L.wide ? 0.44 : 0.42);
  const tagIn = tween(t, [16, 28], [0, 1], ease.out);
  const ctaIn = springAt(t, 20, L.fps, 14, 140);
  const ctaY = L.H * (L.wide ? 0.76 : 0.74);
  const ctaSize = L.wide ? 52 : 46;
  const clickAt = 50;
  const cursorIn = tween(t, [clickAt - 16, clickAt - 2], [0, 1], ease.inOut);
  const press = t >= clickAt && t < clickAt + 6 ? 0.96 : 1;
  const ctaRight = L.cx + ctaSize * 5.3;
  const curX = L.W * 0.86 + (ctaRight - L.W * 0.86) * cursorIn;
  const curY = L.H * 0.98 + (ctaY + ctaSize * 0.1 - L.H * 0.98) * cursorIn;
  return (
    <AbsoluteFill>
      <At x={L.cx} y={cy}>
        <Lockup tile={tile} t={t} scouts />
      </At>
      <div
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          top: cy + tile * 0.78,
          textAlign: "center",
          fontFamily: FONT.sans,
          fontWeight: 600,
          fontSize: L.wide ? 48 : 44,
          letterSpacing: "-0.02em",
          color: "rgba(233,228,255,0.82)",
          textShadow: "0 2px 18px rgba(5,3,20,0.6)",
          opacity: tagIn,
          transform: `translateY(${(1 - tagIn) * 20}px)`,
        }}
      >
        Free and open source.
      </div>
      <div style={{ position: "absolute", left: L.cx, top: ctaY, transform: `translate(-50%, -50%) scale(${(0.85 + 0.15 * ctaIn) * press})`, opacity: Math.min(1, ctaIn * 1.4) }}>
        <div
          style={{
            position: "relative",
            overflow: "hidden",
            padding: `${ctaSize * 0.46}px ${ctaSize * 0.95}px`,
            borderRadius: 999,
            background: `linear-gradient(180deg, #8b5cf6 0%, ${BRAND.accent} 100%)`,
            boxShadow: `0 18px 50px ${BRAND.accent}77, inset 0 1px 0 rgba(255,255,255,0.25)`,
            fontFamily: FONT.sans,
            fontWeight: 650,
            fontSize: ctaSize,
            letterSpacing: "-0.02em",
            color: "#fff",
            whiteSpace: "nowrap",
          }}
        >
          Try it free at daex.dev
          <LightSweep start={END + clickAt - 12} duration={20} strength={0.35} />
        </div>
      </div>
      {t >= clickAt - 16 ? (
        <div style={{ position: "absolute", inset: 0 }}>
          <Cursor x={curX} y={curY} size={L.wide ? 40 : 38} clickAge={t >= clickAt ? t - clickAt : null} ring={BRAND.violet} glow={false} />
        </div>
      ) : null}
    </AbsoluteFill>
  );
};

/* ── The ad ──────────────────────────────────────────────────────────── */

export const LaunchAd: React.FC = () => (
  <SkyStage>
    <Hook />
    <Subscriptions />
    <CloudMac />
    <CloudPhone />
    <CloudLinux />
    <Orchestrate />
    <Tools />
    <EndCard />
    <Corner />
  </SkyStage>
);
