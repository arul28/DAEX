import { noise } from "./scene.js";

const STAR_COUNT = 90;
const STAR_COLORS = ["#ffffff", "#ffffff", "#dceeff", "#fff3d6"];

function wrapHour(hour) {
  return ((hour % 24) + 24) % 24;
}

function smoothstep(a, b, x) {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

function nightFade(hour, riseStart, riseEnd, setStart, setEnd) {
  const h = wrapHour(hour);
  if (h >= riseEnd || h <= setStart) return 1;
  if (h > riseStart && h < riseEnd) return smoothstep(riseStart, riseEnd, h);
  if (h > setStart && h < setEnd) return 1 - smoothstep(setStart, setEnd, h);
  return 0;
}

function moonPosition(hour) {
  const dt = ((hour - 19.8) % 24 + 24) % 24;
  const x = 0.80 + (2.2 - dt) * 0.045;
  if (dt <= 2.2) {
    const s = dt / 2.2;
    return { x, y: 0.82 - 0.64 * Math.sin((s * Math.PI) / 2) };
  }
  if (dt <= 10.7) {
    const s = (dt - 2.2) / 8.5;
    return { x, y: 0.18 + 0.67 * (1 - Math.cos((s * Math.PI) / 2)) };
  }
  return { x, y: 1.2 };
}

/** Stars and moon over Lisbon, fading in as the sky grows dark. */
export function night(ctx, { w, h, u, t, hour, rain = 0 }) {
  const dim = 1 - 0.85 * rain;
  const starFade = nightFade(hour, 19.4, 21.3, 4.8, 6.2) * dim;
  const moonFade = nightFade(hour, 19.6, 21.0, 5.0, 6.4) * dim;
  if (starFade <= 0 && moonFade <= 0) return;

  if (starFade > 0) {
    for (let i = 0; i < STAR_COUNT; i++) {
      const x = noise(i * 1.7 + 3.1) * w;
      const y = (0.02 + noise(i * 2.3 + 47.3) * 0.7) * h;
      const bright = noise(i * 3.7 + 19.5);
      const r = (0.14 + bright * bright * 0.34) * u;
      const speed = 1.1 + noise(i * 5.1 + 7.2) * 2.4;
      const phase = noise(i * 6.3 + 29.4) * Math.PI * 2;
      const twinkle = 0.5 + 0.5 * Math.sin(t * speed + phase);
      const skyWeight = 1 - (y / (h * 0.78)) * 0.5;
      const alpha = starFade * skyWeight * (0.32 + 0.68 * twinkle);
      const color = STAR_COLORS[Math.floor(noise(i * 7.9 + 1.3) * STAR_COLORS.length)];

      if (bright > 0.84) {
        ctx.fillStyle = color;
        ctx.globalAlpha = alpha * 0.22;
        ctx.beginPath();
        ctx.arc(x, y, r * 3.1, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.fillStyle = color;
      ctx.globalAlpha = alpha;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  if (moonFade > 0) {
    const pos = moonPosition(hour);
    if (pos.y < 1.0) {
      const mx = pos.x * w;
      const my = pos.y * h;
      const r = 4.5 * u;

      const halo = ctx.createRadialGradient(mx, my, r * 0.5, mx, my, r * 5.4);
      halo.addColorStop(0, "rgba(226,238,255,0.42)");
      halo.addColorStop(0.28, "rgba(192,216,255,0.18)");
      halo.addColorStop(0.62, "rgba(150,185,245,0.05)");
      halo.addColorStop(1, "rgba(150,185,245,0)");
      ctx.globalAlpha = moonFade;
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(mx, my, r * 5.4, 0, Math.PI * 2);
      ctx.fill();

      const disc = ctx.createRadialGradient(mx - r * 0.25, my - r * 0.25, r * 0.1, mx, my, r);
      disc.addColorStop(0, "#fffef5");
      disc.addColorStop(0.75, "#f3f4ea");
      disc.addColorStop(1, "#dde4f2");
      ctx.fillStyle = disc;
      ctx.beginPath();
      ctx.arc(mx, my, r, 0, Math.PI * 2);
      ctx.fill();

      ctx.save();
      ctx.beginPath();
      ctx.arc(mx, my, r, 0, Math.PI * 2);
      ctx.clip();
      ctx.fillStyle = "#9aa7c2";
      ctx.globalAlpha = moonFade * 0.12;
      for (const [dx, dy, cr] of [[-0.28, -0.18, 0.3], [0.24, 0.15, 0.36], [-0.1, 0.35, 0.22], [0.32, -0.32, 0.2]]) {
        ctx.beginPath();
        ctx.arc(mx + dx * r, my + dy * r, cr * r, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }
  }
}

/** Soft moving reflections of the city lamps and the moon on the river at night. */
export function reflections(ctx, { w, h, u, t, hour, light, quayY }) {
  const lampStrength = light.windows;
  const moonFade = nightFade(hour, 19.6, 21.0, 5.0, 6.4);
  const moon = moonPosition(hour);
  const moonRise = Math.max(0, Math.min(1, (0.86 - moon.y) / 0.28));
  const moonStrength = moonFade * moonRise;
  if (lampStrength <= 0 && moonStrength <= 0) return;

  const top = quayY + 3 * u;
  const riverH = h - top;
  if (riverH <= 0) return;

  ctx.beginPath();
  ctx.rect(0, top, w, riverH);
  ctx.clip();

  if (lampStrength > 0) {
    for (let i = 0; i < 34; i++) {
      const x0 = (0.015 + noise(i * 4.3 + 12.1) * 0.565) * w;
      const stripW = (0.55 + noise(i * 2.9 + 31.7) * 1.15) * u;
      const stripH = (0.26 + noise(i * 5.7 + 7.4) * 0.64) * riverH;
      const speed = 1.1 + noise(i * 3.3 + 19.2) * 1.4;
      const phase = noise(i * 6.1 + 41.8) * Math.PI * 2;
      const sway = Math.sin(t * speed + phase) * 0.55 * u;
      const shimmer = 0.72 + 0.28 * Math.sin(t * (speed * 1.3) + phase * 1.7);
      const warm = noise(i * 8.3 + 2.5) > 0.45 ? "#ffd573" : "#ffbe5c";
      const x = x0 + sway;

      const grad = ctx.createLinearGradient(0, top, 0, top + stripH);
      grad.addColorStop(0, warm);
      grad.addColorStop(0.55, `${warm}88`);
      grad.addColorStop(1, `${warm}00`);
      ctx.fillStyle = grad;
      ctx.globalAlpha = lampStrength * shimmer * (0.08 + noise(i * 9.1) * 0.08);
      ctx.fillRect(x - stripW / 2, top, stripW, stripH);

      const segs = 5;
      for (let s = 0; s < segs; s++) {
        const frac = (s + 0.3) / segs;
        const sy = top + frac * stripH * 0.92;
        const segH = (stripH / segs) * 0.58;
        const sx = x0 + Math.sin(t * speed + phase + s * 1.35) * (0.4 + frac * 0.6) * u;
        const sw = stripW * (0.85 + frac * 0.45);
        ctx.fillStyle = warm;
        ctx.globalAlpha = lampStrength * (1 - frac * 0.82) * shimmer * 0.11;
        ctx.fillRect(sx - sw / 2, sy, sw, segH);
      }
    }
  }

  if (moonStrength > 0) {
    const mx = moon.x * w;
    const baseLen = riverH * 0.92;
    const glow = ctx.createLinearGradient(0, top, 0, top + baseLen);
    glow.addColorStop(0, "#fff4d9");
    glow.addColorStop(0.5, "#dce8ff88");
    glow.addColorStop(1, "#dce8ff00");
    ctx.fillStyle = glow;
    ctx.globalAlpha = moonStrength * 0.12;
    ctx.fillRect(mx - 4.2 * u, top, 8.4 * u, baseLen);

    for (let i = 0; i < 11; i++) {
      const spread = (noise(i * 3.1 + 70.4) - 0.5) * 7.5 * u;
      const stripW = (0.7 + noise(i * 4.7 + 88.1) * 1.5) * u;
      const stripH = (0.35 + noise(i * 2.3 + 55.9) * 0.6) * baseLen;
      const speed = 1.0 + noise(i * 5.9 + 13.7) * 1.3;
      const phase = noise(i * 7.1 + 21.3) * Math.PI * 2;
      const sway = Math.sin(t * speed + phase) * 0.85 * u;
      const shimmer = 0.68 + 0.32 * Math.sin(t * (speed * 1.2) + phase);

      const g = ctx.createLinearGradient(0, top, 0, top + stripH);
      g.addColorStop(0, "#fff4dc");
      g.addColorStop(0.6, "#e8f0ff80");
      g.addColorStop(1, "#e8f0ff00");
      ctx.fillStyle = g;
      ctx.globalAlpha = moonStrength * shimmer * (0.08 + (1 - Math.abs(spread) / (4.5 * u)) * 0.08);
      ctx.fillRect(mx + spread + sway - stripW / 2, top, stripW, stripH);
    }
  }
}
