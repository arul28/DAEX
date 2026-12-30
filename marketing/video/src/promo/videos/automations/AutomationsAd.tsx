import React from "react";
import { AbsoluteFill, Img, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import {
  CircleIn,
  Head,
  PromoCursor,
  PromoEnd,
  ROOT_BG,
  SceneField,
  layoutOf,
  pointer,
  useFontsReady,
} from "../../kit";
import { C, ease, move, tw } from "../../kit/motion";
import square from "./square.json";
import wide from "./wide.json";

export const AUTOMATIONS_SECONDS = 28.2;

const T = {
  setup: 3.05,
  click: 4.55,
  typed: 5.35,
  named: 6.85,
  trigger: 8.55,
  review: 11.15,
  agent: 14.05,
  payoff: 19.55,
  end: 24.25,
};

type Crop = { x: number; y: number; w: number; h: number };
type View = { x: number; y: number; w: number; h: number; s: number };
type Manifest = {
  width: number;
  frames: { type: number; live: number };
  liveCrops?: Crop[];
  clicks: { useTemplate: { x: number; y: number }; name: { x: number; y: number } };
  crops: {
    template: Crop;
    details: Crop;
    trigger: Crop;
    title: Crop;
    review: Crop;
    thread: Crop;
    threadLate: Crop;
    payoff: Crop;
  };
};

const src = (file: string) => staticFile(`promo/automations/${file}`);
const pad = (n: number) => String(n).padStart(4, "0");

const Lantern: React.FC<{ x: number; y: number; s: number; glow: number; hue: string }> = ({ x, y, s, glow, hue }) => (
  <div style={{ position: "absolute", left: 0, top: 0, width: 180 * s, height: 250 * s, transform: move(x, y), opacity: glow }}>
    <div style={{ position: "absolute", left: 86 * s, top: 0, width: 3 * s, height: 28 * s, background: "rgba(255,255,255,0.7)" }} />
    <div style={{ position: "absolute", left: 28 * s, top: 26 * s, width: 124 * s, height: 168 * s, borderRadius: "46% 46% 42% 42%", background: `radial-gradient(circle at 50% 42%, #fff6d8 0%, ${hue} 46%, #c45a18 100%)`, boxShadow: `0 0 ${48 * s}px ${hue}` }} />
    <div style={{ position: "absolute", left: 52 * s, top: 48 * s, width: 76 * s, height: 118 * s, borderRadius: "50%", background: "rgba(255,248,230,0.28)" }} />
    <div style={{ position: "absolute", left: 70 * s, top: 188 * s, width: 40 * s, height: 18 * s, borderRadius: 8, background: "#f3d7a2" }} />
  </div>
);

const Hook: React.FC<{ t: number; W: number; H: number; wide: boolean }> = ({ t, W, H, wide }) => {
  if (t > T.setup + 0.7) return null;
  const rise = tw(t, 0.05, 0.7, ease.out);
  const spots = wide
    ? [{ x: 90, y: 430, s: 2.15, hue: "#ffb15a" }, { x: 820, y: 560, s: 1.85, hue: "#ffd27a" }, { x: 1480, y: 410, s: 2.05, hue: "#ff9a62" }]
    : [{ x: 20, y: 520, s: 1.7, hue: "#ffb15a" }, { x: 390, y: 640, s: 1.5, hue: "#ffd27a" }, { x: 740, y: 530, s: 1.65, hue: "#ff9a62" }];
  return (
    <AbsoluteFill style={{ opacity: 1 - tw(t, T.setup, T.setup + 0.45, ease.in) }}>
      <SceneField name="violet" />
      {spots.map((spot, i) => (
        <Lantern key={spot.x} {...spot} y={spot.y + (1 - rise) * 36} glow={tw(t, 0.08 + i * 0.12, 0.55 + i * 0.12, ease.out)} />
      ))}
    </AbsoluteFill>
  );
};

const stageBox = (W: number, H: number, wide: boolean) => {
  const top = wide ? 176 : 196;
  const side = wide ? 48 : 28;
  return { top, side, maxW: W - side * 2, maxH: H - top - 28 };
};

const fitCrop = (crop: Crop, W: number, H: number, wide: boolean, maxH?: number): View => {
  const box = stageBox(W, H, wide);
  const s = Math.min(box.maxW / crop.w, (maxH ?? box.maxH) / crop.h);
  const w = Math.round(crop.w * s);
  const h = Math.round(crop.h * s);
  return { x: Math.round((W - w) / 2), y: Math.round(box.top + (box.maxH - h) / 2), w, h, s };
};

const fitStack = (crops: Crop[], W: number, H: number, wide: boolean): View[] => {
  const box = stageBox(W, H, wide);
  const gap = wide ? 28 : 22;
  const widest = Math.max(...crops.map((crop) => crop.w));
  let s = box.maxW / widest;
  const rawH = crops.reduce((sum, crop) => sum + crop.h * s, 0) + gap * (crops.length - 1);
  if (rawH > box.maxH) s *= box.maxH / rawH;
  const views = crops.map((crop) => ({ crop, s, w: crop.w * s, h: crop.h * s }));
  const used = views.reduce((sum, view) => sum + view.h, 0) + gap * (views.length - 1);
  let y = box.top + Math.max(0, (box.maxH - used) / 2);
  return views.map((view) => {
    const placed = { x: Math.round((W - view.w) / 2), y: Math.round(y), w: Math.round(view.w), h: Math.round(view.h), s: view.s };
    y += view.h + gap;
    return placed;
  });
};

const CropPic: React.FC<{ file: string; crop: Crop; fullW: number; view: View; radius?: number }> = ({ file, crop, fullW, view, radius = 28 }) => (
  <div style={{ position: "absolute", left: view.x, top: view.y, width: view.w, height: view.h, borderRadius: radius, overflow: "hidden", background: "#121018", boxShadow: "0 40px 90px -36px rgba(8,2,30,0.72), 0 0 0 1.5px rgba(255,255,255,0.16)" }}>
    <Img
      src={src(file)}
      style={{
        position: "absolute",
        left: 0,
        top: 0,
        width: fullW * view.s,
        height: "auto",
        transform: move(-crop.x * view.s, -crop.y * view.s),
        transformOrigin: "0 0",
        display: "block",
      }}
    />
  </div>
);

export const AutomationsAd: React.FC = () => {
  const ready = useFontsReady();
  const frame = useCurrentFrame();
  const { fps, width: W, height: H } = useVideoConfig();
  if (!ready) return null;
  const t = frame / fps;
  const L = layoutOf(W, H);
  const man = (L.wide ? wide : square) as Manifest;
  const cut = L.wide ? "wide" : "square";
  const crops = man.crops;

  const typeN = Math.max(1, man.frames.type || 1);
  const liveN = Math.max(1, man.frames.live || 1);
  const typeI = Math.min(typeN - 1, Math.max(0, Math.floor(tw(t, T.typed, T.named - 0.08, ease.soft) * (typeN - 1))));
  const liveI = Math.min(liveN - 1, Math.max(0, Math.floor(tw(t, T.agent + 0.2, T.payoff - 0.15, ease.soft) * (liveN - 1))));
  const liveLate = true;

  const setupFile = t < T.click + 0.48
    ? `${cut}/templates.png`
    : t < T.typed
      ? `${cut}/builder.png`
      : t < T.named
        ? `${cut}/type/${pad(typeI)}.png`
        : t < T.trigger
          ? `${cut}/type/${pad(typeN - 1)}.png`
          : `${cut}/builder-ready.png`;
  const setupCrop: Crop = t < T.click + 0.48 ? crops.template : t < T.trigger ? crops.details : crops.trigger;
  const setupView = fitCrop(setupCrop, W, H, L.wide);
  const reviewViews = fitStack([crops.title, crops.review], W, H, L.wide);
  const rawThread: Crop = man.liveCrops?.[liveI] ?? (liveLate ? crops.threadLate : crops.thread);
  const threadMaxH = L.wide ? 420 : 380;
  const threadCrop: Crop = rawThread.h <= threadMaxH ? rawThread : { x: rawThread.x, y: rawThread.y + rawThread.h - threadMaxH, w: rawThread.w, h: threadMaxH };
  const threadView = fitCrop(threadCrop, W, H, L.wide);
  const payoffView = fitCrop(crops.payoff, W, H, L.wide);

  const onCrop = (crop: Crop, view: View, x: number, y: number) => ({ x: view.x + (x - crop.x) * view.s, y: view.y + (y - crop.y) * view.s });
  const use = onCrop(crops.template, fitCrop(crops.template, W, H, L.wide), man.clicks.useTemplate.x, man.clicks.useTemplate.y);
  const name = onCrop(crops.details, fitCrop(crops.details, W, H, L.wide), man.clicks.name.x, man.clicks.name.y);
  const cur = pointer(t, [
    { t: 0, at: { x: W * 0.78, y: H - 48 } },
    { t: T.click - 0.04, at: use, dur: 0.55 },
    { t: T.typed - 0.06, at: name, dur: 0.48 },
  ]);
  const showPtr = (t > T.setup + 0.55 && t < T.click + 0.42) || (t > T.click + 0.55 && t < T.named - 0.05);
  const clickAt = t >= T.click && t < T.typed ? T.click : t >= T.typed - 0.02 && t < T.named ? T.typed - 0.02 : null;
  const head = L.wide ? L.head : { ...L.head, size: 64 };
  const mid = { x: W / 2, y: L.mid };

  return (
    <AbsoluteFill style={{ background: ROOT_BG, WebkitFontSmoothing: "antialiased" }}>
      <SceneField name="violet" />
      <Hook t={t} W={W} H={H} wide={L.wide} />
      <Head t={t} {...head} lines={L.wide ? ["A review can start the fix"] : ["A review can start", "the fix"]} inAt={0.18} outAt={T.setup - 0.12} dot="#fff" />

      <CircleIn t={t} start={T.setup} dur={0.72} at={mid} w={W} h={H} lead={C.lilac} mask>
        <SceneField name="blue" />
        <Head t={t} {...head} lines={["Save the rule once"]} inAt={T.setup + 0.16} outAt={T.review - 0.12} dot="#fff" />
        {t < T.review ? (
          <>
            <CropPic file={setupFile} crop={setupCrop} fullW={man.width} view={setupView} />
            {showPtr ? <PromoCursor x={cur.x} y={cur.y} clickAge={clickAt == null ? null : ((t - clickAt) * 60) / 1.9} /> : null}
          </>
        ) : null}

        <CircleIn t={t} start={T.review} dur={0.72} at={mid} w={W} h={H} lead={C.lilac} mask>
          <SceneField name="pink" />
          <Head t={t} {...head} lines={["The review starts the agent"]} inAt={T.review + 0.16} outAt={T.agent - 0.12} dot="#fff" />
          {t < T.agent ? (
            <>
              <CropPic file={`${cut}/pr.png`} crop={crops.title} fullW={man.width} view={reviewViews[0]} radius={24} />
              <CropPic file={`${cut}/pr.png`} crop={crops.review} fullW={man.width} view={reviewViews[1]} radius={24} />
            </>
          ) : null}

          <CircleIn t={t} start={T.agent} dur={0.72} at={mid} w={W} h={H} lead={C.lilac} mask>
            <SceneField name="green" />
            <Head t={t} {...head} lines={["The agent rewrites the copy"]} inAt={T.agent + 0.16} outAt={T.payoff - 0.12} dot="#fff" />
            {t < T.payoff ? <CropPic file={`${cut}/live/${pad(liveI)}.png`} crop={threadCrop} fullW={man.width} view={threadView} /> : null}

            <CircleIn t={t} start={T.payoff} dur={0.72} at={mid} w={W} h={H} lead={C.lilac} mask>
              <SceneField name="orange" />
              <Head t={t} {...head} lines={["The warmer copy is ready"]} inAt={T.payoff + 0.16} outAt={T.end - 0.08} dot="#fff" />
              {t < T.end ? <CropPic file={`${cut}/chat.png`} crop={crops.payoff} fullW={man.width} view={payoffView} /> : null}
            </CircleIn>
          </CircleIn>
        </CircleIn>
      </CircleIn>

      <PromoEnd t={t} W={W} H={H} wide={L.wide} start={T.end} seconds={AUTOMATIONS_SECONDS} from={mid} handle="@daex_dev" />
    </AbsoluteFill>
  );
};
