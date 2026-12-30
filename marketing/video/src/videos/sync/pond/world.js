import { palettes, timeOfDay } from "./palette.js";

/** The same numbers in the same order for each run. */
export const seeded = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

export const STEP = 1 / 60;

/**
 * The pond. `w`, `h`: its size in pixels. `t`: seconds. `u`: 1/100 of the short side,
 * the unit for all sizes. `taps`: each touch, `{ x, y, t }`. `lure`: the last touch of the
 * last 4 seconds, or null. The koi swim to it.
 */
export function createWorld(w, h, layers = []) {
  const world = { w, h, u: Math.min(w, h) / 100, t: 0, taps: [], lure: null, colors: palettes[timeOfDay], timeOfDay };
  const live = layers.map((make, i) => make(world, seeded(41 + i * 97))).sort((a, b) => a.z - b.z);
  return {
    world,
    tap(x, y) {
      world.taps.push({ x, y, t: world.t });
      if (world.taps.length > 24) world.taps.shift();
    },
    step() {
      world.t += STEP;
      const last = world.taps[world.taps.length - 1];
      world.lure = last && world.t - last.t < 4 ? last : null;
      for (const l of live) l.step?.(STEP);
    },
    draw(c) {
      water(c, world);
      for (const l of live) {
        c.save();
        l.draw(c);
        c.restore();
      }
    },
  };
}

function water(c, { w, h, t, u, colors, taps }) {
  const g = c.createRadialGradient(w * 0.42, h * 0.36, 0, w * 0.5, h * 0.5, Math.hypot(w, h) * 0.62);
  g.addColorStop(0, colors.light);
  g.addColorStop(0.42, colors.mid);
  g.addColorStop(1, colors.deep);
  c.fillStyle = g;
  c.fillRect(0, 0, w, h);
  // Soft light that moves on the floor of the pond.
  c.save();
  c.globalAlpha = 0.09;
  c.strokeStyle = colors.ring;
  c.lineCap = "round";
  for (let i = 0; i < 26; i++) {
    const x = ((i * 0.381966) % 1) * w;
    const y = ((i * 0.618034 + 0.13) % 1) * h;
    c.lineWidth = u * (1.1 + (i % 3) * 0.5);
    c.beginPath();
    for (let k = 0; k <= 12; k++) {
      const a = k / 12;
      const px = x + (a - 0.5) * u * (26 + (i % 5) * 7);
      const py = y + Math.sin(a * 5 + t * (0.5 + (i % 4) * 0.12) + i) * u * 2.6 + Math.sin(t * 0.3 + i * 2) * u * 2;
      k ? c.lineTo(px, py) : c.moveTo(px, py);
    }
    c.stroke();
  }
  c.restore();
  // One set of rings for each touch.
  c.save();
  c.strokeStyle = colors.ring;
  for (const tap of taps) {
    const age = t - tap.t;
    if (age > 3.2) continue;
    for (let k = 0; k < 4; k++) {
      const a = age - k * 0.24;
      if (a <= 0) continue;
      const fade = Math.max(0, 1 - a / 2.4);
      c.globalAlpha = fade * fade * 0.85;
      c.lineWidth = u * 1.1 * fade + 0.4;
      c.beginPath();
      c.arc(tap.x, tap.y, u * 30 * (1 - Math.exp(-a * 1.25)), 0, Math.PI * 2);
      c.stroke();
    }
  }
  c.restore();
}
