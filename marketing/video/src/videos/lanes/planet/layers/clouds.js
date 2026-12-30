import { palette } from "../palette.js";

export const z = 20;

function rain(c, t) {
  c.save();
  c.strokeStyle = palette.rain;
  c.lineCap = "round";
  for (let i = 0; i < 18; i++) {
    const phase = (t * (0.65 + (i % 4) * 0.06) + i * 0.618) % 1;
    const x = ((i * 7) % 18 - 8.5) * 0.035 - phase * 0.09;
    const y = 0.12 + phase * 0.72;
    c.globalAlpha = 0.8 * Math.sin(Math.PI * phase);
    c.lineWidth = 0.018 + (i % 3) * 0.004;
    c.beginPath();
    c.moveTo(x, y);
    c.lineTo(x - 0.01, y + 0.06 + (i % 3) * 0.013);
    c.stroke();
  }
  c.restore();
}

function cloud(c, v, x, y, width, phase, peak) {
  const size = width * v.r;
  const drift = 0.045 * Math.sin(v.t * 0.32 + phase);
  const bob = 0.018 * Math.cos(v.t * 0.51 + phase);
  c.save();
  c.translate(v.cx + (x + drift) * v.r, v.cy + (y + bob) * v.r);
  c.scale(size, size);
  if (phase === 0) rain(c, v.t);

  const [light, middle, shade] = palette.cloud;
  function puff(px, py, rx, ry) {
    const fill = c.createRadialGradient(px - rx * 0.38, py - ry * 0.5, 0, px, py, rx);
    fill.addColorStop(0, light);
    fill.addColorStop(0.62, middle);
    fill.addColorStop(1, shade);
    c.fillStyle = fill;
    c.beginPath();
    c.ellipse(px, py, rx, ry, 0, 0, Math.PI * 2);
    c.fill();
  }

  c.shadowColor = "rgba(29, 21, 82, 0.18)";
  c.shadowBlur = size * 0.07;
  c.shadowOffsetY = size * 0.04;
  puff(0, 0.08, 0.45, 0.14);
  c.shadowColor = "transparent";
  puff(0.32, 0.045, 0.18, 0.16);
  puff(-0.33, 0.06, 0.17, 0.15);
  puff(peak, -0.045, 0.235, 0.23);
  puff(0.09, 0.095, 0.21, 0.14);
  puff(-0.17, 0.09, 0.165, 0.13);
  c.restore();
}

export function draw(c, v) {
  cloud(c, v, 1.2, -1.2, 0.72, 0, -0.055);
  cloud(c, v, -1.5, 0.2, 0.49, 2, 0.065);
  cloud(c, v, 1.3, 1.15, 0.45, 4, -0.09);
}
