import { noise, tone } from "./scene.js";

const TAU = Math.PI * 2;
const wrap = (v, n) => ((v % n) + n) % n;

export function rainClouds(ctx, state) {
  const { w, u, t, rain, light } = state;
  if (rain <= 0) return;

  const margin = 24 * u;
  const span = w + margin * 2;
  const backColor = tone("#7f93b0", light);
  const frontColor = tone("#9db0c9", light);

  ctx.globalAlpha = rain * 0.9;

  for (let pass = 0; pass < 2; pass++) {
    const back = pass === 0;
    ctx.fillStyle = back ? backColor : frontColor;
    ctx.beginPath();

    for (let i = 0; i < 46; i++) {
      const isBack = noise(i + 811) < 0.5;
      if (isBack !== back) continue;

      const r = (7 + 7 * noise(i + 11)) * u;
      const speed = (1.5 + 3 * noise(i + 23)) * u;
      const x = wrap(noise(i + 1) * span + t * speed, span) - margin;
      const y = (-6 + 17 * noise(i + 37)) * u;

      ctx.moveTo(x + r, y);
      ctx.arc(x, y, r, 0, TAU);
    }
    ctx.fill();
  }
}

export function rainfall(ctx, state) {
  const { w, h, u, t, rain, quayY } = state;
  if (rain <= 0) return;

  ctx.fillStyle = "#0b2a5c";
  ctx.globalAlpha = 0.1 * rain;
  ctx.fillRect(0, 0, w, h);

  const slant = (12 * Math.PI) / 180;
  const sinA = Math.sin(slant);
  const cosA = Math.cos(slant);

  const depths = [
    { count: 80, len: 3, width: 0.16, alpha: 0.35, speed: 70 },
    { count: 80, len: 5, width: 0.24, alpha: 0.5, speed: 105 },
    { count: 80, len: 8, width: 0.36, alpha: 0.7, speed: 150 },
  ];

  const margin = 12 * u;
  const spanX = w + margin * 2;
  const spanY = h + margin * 2;

  ctx.strokeStyle = "#dcebff";
  ctx.lineCap = "round";

  for (let d = 0; d < depths.length; d++) {
    const depth = depths[d];
    const count = Math.round(depth.count * rain);
    const len = depth.len * u;
    const speed = depth.speed * u;

    ctx.lineWidth = depth.width * u;
    ctx.globalAlpha = depth.alpha * rain;
    ctx.beginPath();

    for (let i = 0; i < count; i++) {
      const seed = d * 1000 + i * 2;
      const x0 = noise(seed) * spanX;
      const y0 = noise(seed + 1) * spanY;
      const x = wrap(x0 - sinA * speed * t, spanX) - margin;
      const y = wrap(y0 + cosA * speed * t, spanY) - margin;

      ctx.moveTo(x + sinA * len, y - cosA * len);
      ctx.lineTo(x, y);
    }
    ctx.stroke();
  }

  const riverTop = quayY + 3 * u;
  const riverSpan = Math.max(0, h - riverTop);

  ctx.lineWidth = 0.18 * u;
  for (let i = 0; i < 44; i++) {
    const dur = 0.9 + 0.8 * noise(i + 401);
    const phase = t / dur + noise(i + 402);
    const cycle = Math.floor(phase);
    const f = phase - cycle;
    const seed = i + 100 * cycle;

    const x = (0.04 + 0.92 * noise(seed)) * w;
    const y = riverTop + (0.06 + 0.88 * noise(seed + 1)) * riverSpan;
    const rx = 1.7 * u * f;
    const ry = 0.42 * u * f;

    ctx.globalAlpha = 0.6 * rain * (1 - f) * Math.min(1, f * 12);
    ctx.beginPath();
    ctx.ellipse(x, y, rx, ry, 0, 0, TAU);
    ctx.stroke();
  }

  ctx.lineWidth = 0.22 * u;
  for (let i = 0; i < 26; i++) {
    const dur = 0.45 + 0.4 * noise(i + 701);
    const phase = t / dur + noise(i + 702);
    const cycle = Math.floor(phase);
    const f = phase - cycle;
    const seed = i + 200 * cycle + 5000;

    const x = (0.02 + 0.96 * noise(seed)) * w;
    const y0 = quayY - 1 * u;
    const height = 1.2 * u * f;
    const halfW = height * 0.55;

    ctx.globalAlpha = 0.7 * rain * (1 - f) * Math.min(1, f * 14);
    ctx.beginPath();
    ctx.moveTo(x - halfW, y0 - height);
    ctx.lineTo(x, y0);
    ctx.lineTo(x + halfW, y0 - height);
    ctx.stroke();
  }
}
