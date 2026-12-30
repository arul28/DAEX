import React, { useLayoutEffect, useRef } from "react";
import { continueRender, delayRender } from "remotion";
import { ease } from "../../kit/timing";
import { spr, tw } from "../ios/base";
import { lightAt } from "./lisbon/light.js";
import { drawScene, layers } from "./lisbon/scene.js";

/**
 * The page that the agents made: `lisbon/` is their code, unchanged. Claude Opus 5.6
 * made the city, Gemini 4 Neon the hours of the day, and DeepSeek V4.1 Flash the rain.
 * Only the first two seconds are the ad's own: each layer comes in on its own time.
 */
/** For each layer of `scene.js`: when it starts, how long it takes, and from where it comes (parts of the short side). */
const COMES: Array<[number, number, number, number]> = [
  [0, 0.4, 0, -100], // sky
  [0, 0, 0, 0], // night
  [0.18, 0.95, 0, 62], // sun
  [0.35, 0.9, -46, 0], // clouds
  [0, 0, 0, 0], // rain clouds
  [0.14, 0.55, 0, 24], // far hills
  [0.36, 0.8, 0, 52], // bridge
  [0.46, 0.85, 0, 60], // city
  [0.06, 0.45, 0, 26], // quay
  [0, 0.45, 0, 26], // river
  [0, 0, 0, 0], // reflections
  [0.8, 0.95, -70, 0], // tram
  [0, 0, 0, 0], // rain
  [0.7, 0.7, -60, 0], // words
];
export const BUILD = 1.8;

const build = (ctx: CanvasRenderingContext2D, w: number, h: number, t: number, hour: number, age: number) => {
  const u = Math.min(w * 0.82, h) / 100;
  const state = { w, h, u, t, hour, rain: 0, light: lightAt(hour), quayY: h * 0.8 };
  ctx.clearRect(0, 0, w, h);
  layers.forEach((layer, i) => {
    const [at, dur, dx, dy] = COMES[i];
    if (dur > 0 && age < at) return;
    const p = dur === 0 ? 1 : i === 7 || i === 6 ? spr((age - at) / 1, 1.05 / dur, 0.74) : tw(age, at, at + dur, ease.out);
    ctx.save();
    if (i === 2 && state.light.sun) {
      // The glow fills the full page, so the sun gets a lower place. A moved layer would show an edge.
      const { sun } = state.light;
      layer(ctx, { ...state, light: { ...state.light, sun: { ...sun, y: sun.y + ((dy * u) / h) * (1 - p) } } });
    } else {
      ctx.translate(dx * u * (1 - p), dy * (i === 0 ? h / 100 : u) * (1 - p));
      layer(ctx, state);
    }
    ctx.restore();
  });
};

export const Lisbon: React.FC<{ w: number; h: number; t: number; hour: number; rain: number; age: number }> = ({ w, h, t, hour, rain, age }) => {
  const ref = useRef<HTMLCanvasElement>(null);
  const W = Math.round(w);
  const H = Math.round(h);
  useLayoutEffect(() => {
    const ctx = ref.current?.getContext("2d");
    if (!ctx) return;
    const id = delayRender("lisbon");
    if (age < BUILD) build(ctx, W, H, t, hour, age);
    else drawScene(ctx, W, H, { t, hour, rain });
    // The thin line around the page. As an element above the canvas, Chrome loses it in some frames.
    ctx.strokeStyle = "rgba(255,255,255,0.12)";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.roundRect(0, 0, W, H, 20);
    ctx.stroke();
    // The browser needs a few turns before a picture has the new drawing.
    let n = 0;
    let raf = 0;
    const next = () => { if (++n >= 3) continueRender(id); else raf = requestAnimationFrame(next); };
    raf = requestAnimationFrame(next);
    return () => { cancelAnimationFrame(raf); continueRender(id); };
  }, [W, H, t, hour, rain, age]);
  return <canvas ref={ref} width={W} height={H} style={{ position: "absolute", left: 0, top: 0, width: W, height: H, display: "block" }} />;
};
