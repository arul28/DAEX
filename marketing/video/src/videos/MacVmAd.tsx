import React from "react";
import { AbsoluteFill, Img, OffthreadVideo, Sequence, interpolate, staticFile, useCurrentFrame, useVideoConfig, Easing } from "remotion";
import { Headline } from "../kit/Motion";
import { Scout, type Animal } from "./LaunchAd";
import { CornerMark, Icon, Wordmark } from "../kit/Logo";
import { BRAND } from "../kit/brand";
import { spring } from "remotion";
import { FONT } from "../kit/brand";

/**
 * "Free macOS VMs for your cloud agents": one floating screen over a sea of
 * clouds at dusk. The sky is a 4K plate (Higgsfield, `public/world/sky-4k.jpg`)
 * moved in two parallax layers; every screen is a real DAEX capture, drawn
 * sharp in CSS 3D. Scenes:
 *   hook → subscriptions → a full Mac → iPhone sims → watch from anywhere → end card
 */

export const MAC_VM_FRAMES = 694;

const ease = Easing.bezier(0.45, 0, 0.2, 1);
const tw = (f: number, a: number, b: number, from = 0, to = 1, e = ease) =>
  interpolate(f, [a, b], [from, to], { extrapolateLeft: "clamp", extrapolateRight: "clamp", easing: e });

const SCREEN = { w: 1600, h: 1000 }; // capture size in CSS px

/**
 * A smooth path through keys (monotone cubic, Fritsch-Carlson): the value
 * keeps moving through each key instead of easing to a stop there, so one
 * camera move with several waypoints reads as one move. Holds at the ends.
 */
function path(keys: [number, number][], f: number): number {
  const n = keys.length;
  if (f <= keys[0][0]) return keys[0][1];
  if (f >= keys[n - 1][0]) return keys[n - 1][1];
  const d: number[] = [];
  for (let i = 0; i < n - 1; i += 1) d.push((keys[i + 1][1] - keys[i][1]) / (keys[i + 1][0] - keys[i][0]));
  const m: number[] = [d[0]];
  for (let i = 1; i < n - 1; i += 1) m.push(d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2);
  m.push(d[n - 2]);
  for (let i = 0; i < n - 1; i += 1) {
    if (d[i] === 0) { m[i] = 0; m[i + 1] = 0; continue; }
    const a = m[i] / d[i];
    const b = m[i + 1] / d[i];
    const h = a * a + b * b;
    if (h > 9) { const t = 3 / Math.sqrt(h); m[i] = t * a * d[i]; m[i + 1] = t * b * d[i]; }
  }
  let i = 0;
  while (f > keys[i + 1][0]) i += 1;
  const [x0, y0] = keys[i];
  const [x1, y1] = keys[i + 1];
  const hh = x1 - x0;
  const t = (f - x0) / hh;
  const t2 = t * t;
  const t3 = t2 * t;
  return (2 * t3 - 3 * t2 + 1) * y0 + (t3 - 2 * t2 + t) * hh * m[i] + (-2 * t3 + 3 * t2) * y1 + (t3 - t2) * hh * m[i + 1];
}
const cap = (name: string, i: number, n: number) => `captures/${name}/${String(Math.max(0, Math.min(n - 1, Math.round(i)))).padStart(4, "0")}.jpg`;
const CHAT_N = 78; // dark-xcode-chat: the agent runs the app from Xcode on the cloud Mac
const PICK_N = 95; // dark-providers: the model picker, provider by provider
const MAIN = cap("dark-xcode-chat", CHAT_N - 1, CHAT_N);

/** What the main screen shows at frame f. */
const screenAt = (f: number) => {
  if (f >= 194) return cap("dark-xcode-chat", (f - 194) * 0.42, CHAT_N);
  if (f >= 110) return cap("dark-xcode-chat", 40, CHAT_N);
  return cap("dark-xcode-chat", 6 + f * 0.31, CHAT_N);
};

/* ── The sky: one plate, two layers moving at different speeds ───────── */

const Sky: React.FC<{ push: number; pan: number }> = ({ push, pan }) => {
  const frame = useCurrentFrame();
  const { width: W, height: H } = useVideoConfig();
  const drift = frame * 0.06;
  const layer = (scale: number, dx: number, dy: number, mask?: string) => (
    <Img
      src={staticFile("world/sky-4k.jpg")}
      style={{
        position: "absolute",
        left: "50%",
        top: "50%",
        width: W * 1.0,
        height: (W * 2294) / 4096,
        transform: `translate(-50%, -50%) translate(${dx}px, ${dy}px) scale(${scale})`,
        transformOrigin: "50% 62%",
        maskImage: mask,
        WebkitMaskImage: mask,
      }}
    />
  );
  return (
    <AbsoluteFill style={{ backgroundColor: "#140f33", overflow: "hidden" }}>
      {layer(1.06 + push * 0.08, -pan * 30 - drift * 0.4, H * 0.03)}
      {/* The cloud sea, cut from the same plate, travels faster: depth. */}
      {layer(1.1 + push * 0.22, -pan * 90 - drift, H * 0.03 + push * 26, "linear-gradient(to bottom, transparent 54%, black 68%)")}
      <AbsoluteFill style={{ background: "radial-gradient(ellipse 80% 70% at 50% 45%, transparent 55%, rgba(8,5,24,0.55) 100%)" }} />
    </AbsoluteFill>
  );
};

/* ── Device frames ───────────────────────────────────────────────────── */

const Glass: React.FC<{ w: number; h: number; radius: number; children: React.ReactNode; glow?: number }> = ({ w, h, radius, children, glow = 1 }) => (
  <div
    style={{
      position: "relative",
      width: w,
      height: h,
      borderRadius: radius,
      padding: radius * 0.45,
      background: "linear-gradient(160deg, #1b1830 0%, #0b0a14 60%)",
      boxShadow: [
        "inset 0 0 0 1px rgba(255,255,255,0.12)",
        "inset 0 1px 0 rgba(255,255,255,0.22)",
        `0 ${h * 0.06}px ${h * 0.16}px rgba(6,3,22,0.55)`,
        `0 0 ${h * 0.22}px rgba(139,92,246,${0.35 * glow})`,
      ].join(", "),
    }}
  >
    <div style={{ position: "relative", width: "100%", height: "100%", borderRadius: radius * 0.6, overflow: "hidden" }}>
      {children}
      <div style={{ position: "absolute", inset: 0, background: "linear-gradient(118deg, rgba(255,255,255,0.10) 0%, rgba(255,255,255,0.03) 28%, transparent 42%)", pointerEvents: "none" }} />
    </div>
  </div>
);

const Phone: React.FC<{ w: number; children: React.ReactNode; landscape?: boolean; soft?: boolean }> = ({ w, children, landscape, soft }) => {
  // w is the short side; a landscape phone lies on its side (island on the left).
  const h = w * 2.06;
  return (
    <div
      style={{
        width: landscape ? h : w,
        height: landscape ? w : h,
        borderRadius: w * 0.17,
        padding: w * 0.014,
        background: "linear-gradient(145deg, #8a8496 0%, #3a3644 22%, #1c1a22 55%, #6d6878 100%)",
        boxShadow: soft ? `0 0 ${w * 0.35}px rgba(139,92,246,0.28)` : `0 ${w * 0.12}px ${w * 0.3}px rgba(6,3,22,0.6), 0 0 ${w * 0.4}px rgba(139,92,246,0.3)`,
      }}
    >
      <div style={{ position: "relative", width: "100%", height: "100%", borderRadius: w * 0.157, background: "#000", padding: w * 0.032 }}>
        <div style={{ position: "relative", width: "100%", height: "100%", borderRadius: w * 0.125, overflow: "hidden" }}>
          {children}
          <div style={landscape
            ? { position: "absolute", top: "50%", left: w * 0.035, height: w * 0.3, width: w * 0.088, marginTop: -w * 0.15, borderRadius: w, background: "#000" }
            : { position: "absolute", left: "50%", top: w * 0.035, width: w * 0.3, height: w * 0.088, marginLeft: -w * 0.15, borderRadius: w, background: "#000" }} />
          <div style={{ position: "absolute", inset: 0, background: "linear-gradient(120deg, rgba(255,255,255,0.12), transparent 38%)" }} />
        </div>
      </div>
    </div>
  );
};

const Laptop: React.FC<{ w: number; children: React.ReactNode }> = ({ w, children }) => {
  const sh = w * 0.64;
  return (
    <div style={{ width: w * 1.16, display: "flex", flexDirection: "column", alignItems: "center" }}>
      <div style={{ width: w, height: sh, borderRadius: `${w * 0.03}px ${w * 0.03}px ${w * 0.008}px ${w * 0.008}px`, background: "#0c0c10", padding: w * 0.018, boxShadow: "inset 0 0 0 1px rgba(255,255,255,0.12)" }}>
        <div style={{ position: "relative", width: "100%", height: "100%", borderRadius: w * 0.01, overflow: "hidden" }}>
          {children}
          <div style={{ position: "absolute", inset: 0, background: "linear-gradient(118deg, rgba(255,255,255,0.08), transparent 40%)" }} />
        </div>
      </div>
      <div style={{ width: w * 1.16, height: w * 0.028, borderRadius: `0 0 ${w * 0.03}px ${w * 0.03}px`, background: "linear-gradient(180deg, #d9d6e2 0%, #9c98a8 55%, #5b5866 100%)", boxShadow: `0 ${w * 0.05}px ${w * 0.12}px rgba(6,3,22,0.6)`, position: "relative" }}>
        <div style={{ position: "absolute", left: "50%", top: 0, width: w * 0.16, height: w * 0.009, marginLeft: -w * 0.08, borderRadius: `0 0 ${w * 0.01}px ${w * 0.01}px`, background: "#7d7a88" }} />
      </div>
    </div>
  );
};

const Browser: React.FC<{ w: number; children: React.ReactNode }> = ({ w, children }) => {
  const bar = w * 0.045;
  return (
    <div style={{ width: w, borderRadius: w * 0.014, overflow: "hidden", background: "#16141f", boxShadow: `inset 0 0 0 1px rgba(255,255,255,0.12), 0 ${w * 0.05}px ${w * 0.12}px rgba(6,3,22,0.55)` }}>
      <div style={{ height: bar, display: "flex", alignItems: "center", gap: w * 0.008, padding: `0 ${w * 0.014}px` }}>
        {["#ff5f57", "#febc2e", "#28c840"].map((c) => (
          <div key={c} style={{ width: bar * 0.26, height: bar * 0.26, borderRadius: "50%", background: c }} />
        ))}
        <div style={{ marginLeft: w * 0.02, height: bar * 0.62, padding: `0 ${w * 0.014}px`, borderRadius: bar * 0.2, background: "#24212f", display: "flex", alignItems: "center", gap: w * 0.007 }}>
          <Img src={staticFile("brand/icon-macos-release.png")} style={{ width: bar * 0.38, height: bar * 0.38 }} />
          <span style={{ fontFamily: FONT.sans, fontWeight: 560, fontSize: bar * 0.32, color: "rgba(236,233,250,0.9)" }}>DAEX</span>
        </div>
      </div>
      <div style={{ width: w, height: (w * SCREEN.h) / SCREEN.w }}>{children}</div>
    </div>
  );
};

const Shot: React.FC<{ src: string }> = ({ src }) => <Img src={staticFile(src)} style={{ width: "100%", height: "100%", display: "block", objectFit: "cover" }} />;

/* ── Words ───────────────────────────────────────────────────────────── */

const Words: React.FC<{ title: string; enter: number; exit: number; size?: number; y?: number; sub?: string }> = ({ title, enter, exit, size = 92, y = 92, sub }) => {
  const frame = useCurrentFrame();
  const { width: W } = useVideoConfig();
  if (frame < enter - 1 || frame > exit + 14) return null;
  const subIn = tw(frame, enter + 10, enter + 22) * (1 - tw(frame, exit, exit + 8));
  return (
    <div style={{ position: "absolute", left: W * 0.08, right: W * 0.08, top: y }}>
      <Headline text={title} accent={["macOS", "Mac", "subscriptions", "iPhone", "anywhere"]} enter={enter} exit={exit} size={size} align="center" weight={720} stagger={1.6} />
      {sub ? (
        <div style={{ marginTop: size * 0.22, textAlign: "center", fontFamily: FONT.sans, fontWeight: 560, fontSize: size * 0.36, color: "rgba(236,232,255,0.8)", textShadow: "0 2px 18px rgba(5,3,20,0.6)", opacity: subIn }}>{sub}</div>
      ) : null}
    </div>
  );
};

/* ── The film ───────────────────────────────────────────────────────── */

export const MacVmAd: React.FC = () => {
  const frame = useCurrentFrame();
  const { width: W, height: H } = useVideoConfig();

  // Camera: how far we have pushed toward the screen (0 wide .. 1 close) and a sideways pan.
  const push = tw(frame, 0, 120, 0, 0.55) + tw(frame, 170, 260, 0, 0.25) + tw(frame, 330, 400, 0, 0.2) - tw(frame, 440, 500, 0, 1.0);
  const pan = tw(frame, 90, 200, 0, -0.6) + tw(frame, 200, 330, 0, 1.2) - tw(frame, 330, 440, 0, 0.6);

  // The main screen's camera: zoom k, the capture point held at the frame's centre, yaw and pitch.
  // Capture CSS px: prompt ~(420,135), chat steps ~(230,300), pane controls ~(1150,150), Xcode Run ~(884,213), Simulator ~(1457,453).
  // The Mac scene moves one way only: the chat → Xcode's Run button (clicked ~frame 221) → the pane's controls → the Simulator.
  const k = path([[0, 2.1], [40, 1.95], [84, 1.55], [104, 1.18], [110, 1.17], [136, 0.62], [182, 0.62], [222, 1.3], [266, 2.15], [300, 2.0], [362, 2.05], [428, 2.4]], frame);
  const focusX = path([[0, 360], [40, 520], [84, 720], [104, 880], [110, 884], [136, 800], [182, 800], [222, 640], [266, 884], [300, 1150], [362, 1250], [428, 1380]], frame);
  const focusY = path([[0, 150], [40, 240], [84, 330], [104, 420], [110, 425], [136, 500], [182, 500], [222, 390], [266, 250], [300, 240], [362, 430], [428, 440]], frame);
  const yaw = path([[0, 14], [84, 2], [110, -3], [194, 0], [222, -8], [300, 0], [428, 0]], frame);
  const pitch = path([[0, 8], [80, 4], [110, 3], [194, 2], [222, 4], [266, -4], [344, 0], [428, 0]], frame);
  const mainOut = tw(frame, 420, 434);
  const cy = H * (0.7 - tw(frame, 60, 104, 0, 0.1) - tw(frame, 362, 428, 0, 0.03));
  // Keep the window covering the frame's right edge when the camera is close on the Simulator (no sky gap).
  const anchorX = Math.max(W / 2, W - (SCREEN.w - focusX) * k + 24 * k);
  // A dark band behind the words while the camera is close on the UI.
  const band = 1 - tw(frame, 104, 116) + tw(frame, 192, 208) * (1 - tw(frame, 420, 434));

  return (
    <AbsoluteFill style={{ fontFamily: FONT.sans }}>
      <Sky push={push} pan={pan} />

      {/* Glow on the clouds under the screen. */}
      {frame < 484 ? (
        <div style={{ position: "absolute", left: W / 2 - W * 0.35 * k, top: H * 0.78, width: W * 0.7 * k, height: H * 0.16 * k, borderRadius: "50%", background: "radial-gradient(ellipse, rgba(196,168,255,0.45), transparent 70%)", mixBlendMode: "screen", opacity: 1 - mainOut }} />
      ) : null}

      {/* The main screen. */}
      {frame < 436 ? (
        <div style={{ position: "absolute", inset: 0, perspective: 2600, opacity: 1 - mainOut, filter: `blur(${pickIn(frame) * 5}px) brightness(${1 - pickIn(frame) * 0.6})` }}>
          <div
            style={{
              position: "absolute",
              left: anchorX - focusX * k,
              top: cy - focusY * k,
              transformOrigin: `${focusX * k}px ${focusY * k}px`,
              transform: `rotateY(${yaw}deg) rotateX(${pitch}deg)`,
            }}
          >
            <Glass w={SCREEN.w * k} h={SCREEN.h * k} radius={22 * k}>
              <Shot src={screenAt(frame)} />
            </Glass>
          </div>
        </div>
      ) : null}

      <div style={{ position: "absolute", left: 0, right: 0, top: 0, height: H * 0.5, background: "linear-gradient(180deg, rgba(10,6,30,0.97) 0%, rgba(10,6,30,0.9) 42%, transparent 100%)", opacity: band }} />

      {/* Bring your own subscriptions: the real model picker, cut out, stepping through providers. */}
      <Sequence from={110} durationInFrames={86}>
        <Picker />
      </Sequence>

      {/* iPhone sims: the real DAEX app in the Simulator, sharp, tilted in the sky. */}
      <Sequence from={416} durationInFrames={72}>
        <PhoneBeat from={simOnScreen(420, W, H)} />
      </Sequence>

      {/* Watch it from anywhere. */}
      <Sequence from={474} durationInFrames={140}>
        <Anywhere />
      </Sequence>

      <Words title={"Free macOS VMs\nfor your cloud agents."} enter={6} exit={100} size={96} y={H * 0.1} />
      <Words title={"Bring your own subscriptions."} enter={114} exit={188} size={88} y={H * 0.08} />
      <Words title={"A full Mac your agents control."} enter={200} exit={370} size={88} y={H * 0.07} />
      <Words title={"iPhone sims included."} enter={374} exit={472} size={96} y={H * 0.1} />
      <Words title={"Watch it from anywhere."} enter={480} exit={606} size={92} y={H * 0.07} />

      {frame < 616 ? <CornerMark opacity={tw(frame, 4, 16) * (1 - tw(frame, 608, 616))} scale={0.82} url="" /> : null}
      <Sequence from={614}>
        <BigEnd />
      </Sequence>
    </AbsoluteFill>
  );
};

const pickIn = (f: number) => tw(f, 110, 126) * (1 - tw(f, 180, 194));

/** Where the Simulator (capture CSS ~(1457,453), ~194 px wide) sits on screen at frame f of the main camera, for the hand-off to the phone footage. */
const simOnScreen = (f: number, W: number, H: number) => {
  const k = path([[362, 2.05], [428, 2.4]], f);
  const fx = path([[362, 1250], [428, 1380]], f);
  const fy = path([[362, 430], [428, 440]], f);
  const ax = Math.max(W / 2, W - (SCREEN.w - fx) * k + 24 * k);
  const cy = H * (0.6 - path([[362, 0], [428, 0.03]], f));
  const pad = 22 * k * 0.45; // the glass frame's inset
  return { x: ax + pad + (1457 - fx) * k, y: cy + pad + (457 - fy) * k, w: 194 * k };
};

const Picker: React.FC = () => {
  const f = useCurrentFrame();
  const { width: W, height: H } = useVideoConfig();
  const inn = tw(f, 0, 16);
  const out = tw(f, 76, 90);
  const z = 1.32; // CSS px of the capture → frame px
  const w = 770 * z;
  const h = 640 * z;
  const i = Math.max(0, Math.min(PICK_N - 1, Math.round(f * 1.05)));
  return (
    <div style={{ position: "absolute", inset: 0, perspective: 2200, opacity: inn * (1 - out) }}>
      <div
        style={{
          position: "absolute",
          left: W / 2 - w / 2,
          top: H * 0.17 + (1 - inn) * 60,
          width: w,
          height: h,
          transform: `rotateX(${(1 - inn) * 12 + 3}deg) rotateY(${-6 + f * 0.08}deg) scale(${0.94 + inn * 0.06})`,
        }}
      >
        {/* The popover's own glass is see-through; give it a dark backing like the app's. */}
        <div style={{ position: "absolute", left: 133 * z, top: 117 * z, width: 503 * z, height: 440 * z, borderRadius: 18 * z, background: "rgba(14,12,24,0.94)", boxShadow: `0 ${30 * z}px ${80 * z}px rgba(6,3,22,0.6), 0 0 ${90 * z}px rgba(139,92,246,0.35)` }} />
        <div style={{ position: "absolute", left: 24 * z, top: 24 * z, width: 722 * z, height: 90 * z, borderRadius: 20 * z, background: "rgba(14,12,24,0.9)", boxShadow: `0 ${20 * z}px ${60 * z}px rgba(6,3,22,0.5)` }} />
        <Img src={staticFile(`captures/dark-providers/picker/${String(i).padStart(4, "0")}.png`)} style={{ position: "absolute", inset: 0, width: "100%", height: "100%" }} />
      </div>
    </div>
  );
};

const PhoneBeat: React.FC<{ from: { x: number; y: number; w: number } }> = ({ from }) => {
  const f = useCurrentFrame();
  const { width: W, height: H } = useVideoConfig();
  const inn = tw(f, 0, 10);
  const move = tw(f, 6, 34);
  const w = from.w + (380 - from.w) * move;
  const x = from.x + (W * 0.5 - from.x) * move;
  const y = from.y + (H * 0.58 - from.y) * move;
  return (
    <div style={{ position: "absolute", inset: 0, perspective: 2000, opacity: inn * (1 - tw(f, 60, 72)) }}>
      <div style={{ position: "absolute", left: x - w / 2, top: y - w * 1.03, transform: `rotateY(${-8 * move}deg) rotateX(${2 * move}deg)` }}>
        <Phone w={w}>
          <OffthreadVideo src={staticFile("footage/phone-beat.mp4")} muted style={{ width: "100%", height: "100%", objectFit: "cover" }} />
        </Phone>
      </div>
    </div>
  );
};

const Label: React.FC<{ title: string; icons?: string[]; sub?: string; o: number }> = ({ title, icons = [], sub, o }) => (
  <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 8, opacity: o, transform: `translateY(${(1 - o) * 14}px)` }}>
    <div style={{ display: "flex", alignItems: "center", gap: 14, fontFamily: FONT.sans, fontWeight: 700, fontSize: 40, letterSpacing: "-0.02em", color: "#fff", textShadow: "0 2px 18px rgba(5,3,20,0.7)" }}>
      {icons.map((i) => (
        <Img key={i} src={staticFile(`os/${i}.svg`)} style={{ width: 32, height: 32, filter: "drop-shadow(0 2px 8px rgba(5,3,20,0.6))" }} />
      ))}
      <span>{title}</span>
    </div>
    {sub ? <div style={{ fontFamily: FONT.sans, fontWeight: 560, fontSize: 25, color: "rgba(236,232,255,0.8)", textShadow: "0 2px 14px rgba(5,3,20,0.7)" }}>{sub}</div> : null}
  </div>
);

const Anywhere: React.FC = () => {
  const f = useCurrentFrame();
  const { width: W, height: H } = useVideoConfig();
  const at = (d: number) => tw(f, d, d + 20);
  const rise = (d: number) => (1 - at(d)) * 70;
  const lab = (d: number) => tw(f, d + 12, d + 26);
  const push = interpolate(f, [0, 130], [0.97, 1.03]);
  const base = H * 0.72; // every device stands on this line
  const bw = W * 0.31;
  const bh = bw * (0.045 + SCREEN.h / SCREEN.w);
  const lw = W * 0.37;
  const lh = lw * 0.668;
  const pw = W * 0.12;
  const ph = pw * 2.06;
  const col = (x: number, w: number, h: number, d: number, label: React.ReactNode, child: React.ReactNode) => (
    <div style={{ position: "absolute", left: x, top: base - h + rise(d), width: w, opacity: at(d) }}>
      <div style={{ position: "absolute", left: "8%", right: "8%", top: h - 10, height: 40, borderRadius: "50%", background: "radial-gradient(ellipse, rgba(10,6,30,0.55), transparent 70%)" }} />
      {child}
      <div style={{ position: "absolute", left: -60, right: -60, top: h + 26 }}>{label}</div>
    </div>
  );
  return (
    <div style={{ position: "absolute", inset: 0, transform: `scale(${push})`, transformOrigin: "50% 60%" }}>
      {col(W * 0.03, bw, bh, 8, <Label title="Web" sub="Any browser" o={lab(8)} />, (
        <Browser w={bw}>
          <Shot src={cap("dark-xcode-chat", 55, CHAT_N)} />
        </Browser>
      ))}
      {col(W * 0.36, lw * 1.16, lh, 0, <Label title="Desktop" icons={["apple", "windows", "linux"]} sub="macOS, Windows and Linux" o={lab(0)} />, (
        <Laptop w={lw}>
          <Shot src={MAIN} />
        </Laptop>
      ))}
      {col(W * 0.83, pw, ph, 16, <Label title="iPhone" sub="The DAEX app" o={lab(16)} />, (
        <Phone w={pw} soft>
          <Shot src="world/phone-chat.png" />
        </Phone>
      ))}
    </div>
  );
};

/** The end card: a big DAEX tile with the three scouts peeking over its top edge, then the wordmark and CTA. */
const BigEnd: React.FC = () => {
  const t = useCurrentFrame();
  const { width: W, height: H, fps } = useVideoConfig();
  const tile = 330;
  const cx = W / 2;
  const tileTop = H * 0.27;
  const pop = spring({ frame: t, fps, config: { damping: 13, stiffness: 140 } });
  const s = tile * 0.56; // three scouts side by side, all inside the tile's width; the fox drawn last, in front
  const cast: { animal: Animal; x: number; at: number; rot: number }[] = [
    { animal: "owl", x: -tile * 0.31, at: 8, rot: -6 },
    { animal: "frog", x: tile * 0.31, at: 12, rot: 6 },
    { animal: "fox", x: 0, at: 4, rot: 0 },
  ];
  const wordIn = tw(t, 10, 24);
  const tagIn = tw(t, 18, 30);
  const ctaIn = spring({ frame: t - 22, fps, config: { damping: 14, stiffness: 140 } });
  const ctaY = H * 0.86;
  const clickAt = 52;
  const cursorIn = tw(t, clickAt - 16, clickAt - 2);
  const press = t >= clickAt && t < clickAt + 6 ? 0.96 : 1;
  const curX = W * 0.86 + (cx + 215 - W * 0.86) * cursorIn;
  const curY = H * 0.99 + (ctaY + 6 - H * 0.99) * cursorIn;
  return (
    <AbsoluteFill>
      {/* Scouts rise from behind the tile: clipped at its top edge, so they peek over it. */}
      <div style={{ position: "absolute", left: cx - tile, width: tile * 2, top: tileTop - s * 1.2, height: s * 1.2 + tile * 0.4, overflow: "hidden" }}>
        {cast.map((c) => {
          if (t < c.at) return null;
          const up = spring({ frame: t - c.at, fps, config: { damping: 10, stiffness: 120 } });
          return (
            <div key={c.animal} style={{ position: "absolute", left: tile + c.x - s / 2, top: s * 1.2 - s * 0.62 + (1 - up) * s * 1.1, transform: `rotate(${c.rot * up}deg)` }}>
              <Scout animal={c.animal} state="sig" t={t - c.at} size={s} fps={fps} />
            </div>
          );
        })}
      </div>
      <div style={{ position: "absolute", left: cx - tile / 2, top: tileTop, transform: `scale(${0.8 + 0.2 * pop})`, opacity: Math.min(1, 0.3 + pop) }}>
        <Icon size={tile} shadow={`0 ${tile * 0.12}px ${tile * 0.4}px rgba(0,0,0,0.6), 0 0 ${tile * 0.7}px ${BRAND.accent}99, inset 0 0 0 1px rgba(255,255,255,0.14)`} />
      </div>
      <div style={{ position: "absolute", left: 0, right: 0, top: tileTop + tile + 30, display: "flex", justifyContent: "center", opacity: wordIn, transform: `translateY(${(1 - wordIn) * 16}px)` }}>
        <Wordmark height={70} filter="none" blur={false} />
      </div>
      <div style={{ position: "absolute", left: 0, right: 0, top: tileTop + tile + 124, textAlign: "center", fontFamily: FONT.sans, fontWeight: 600, fontSize: 40, letterSpacing: "-0.02em", color: "rgba(236,232,255,0.85)", textShadow: "0 2px 18px rgba(5,3,20,0.6)", opacity: tagIn }}>
        Free and open source.
      </div>
      <div style={{ position: "absolute", left: cx, top: ctaY, transform: `translate(-50%, -50%) scale(${(0.85 + 0.15 * ctaIn) * press})`, opacity: Math.min(1, ctaIn * 1.4) }}>
        <div style={{ padding: "18px 40px", borderRadius: 999, background: "linear-gradient(180deg, #8b5cf6, #6d28d9)", boxShadow: "0 14px 40px rgba(76,29,149,0.55), inset 0 1px 0 rgba(255,255,255,0.3)", fontFamily: FONT.sans, fontWeight: 700, fontSize: 44, color: "#fff", letterSpacing: "-0.02em", whiteSpace: "nowrap" }}>
          Try it free at daex.dev
        </div>
      </div>
      {cursorIn > 0 ? (
        <svg width="40" height="48" viewBox="0 0 20 24" style={{ position: "absolute", left: curX, top: curY, opacity: cursorIn, filter: "drop-shadow(0 3px 6px rgba(0,0,0,0.5))" }}>
          <path d="M2 1 L2 19 L6.5 14.8 L9.6 22 L12.6 20.7 L9.6 13.8 L15.6 13.6 Z" fill="#fff" stroke="#111" strokeWidth="1.2" strokeLinejoin="round" />
        </svg>
      ) : null}
    </AbsoluteFill>
  );
};
