import { palette } from "../palette.js";

// In front of the clouds, behind the rocket's orbit.
export const z = 25;

const balloons = [
  { x: -0.4, y: -1.55, stripes: [palette.accent, palette.wall[0], palette.roof[2]] },
  { x: 1.5, y: -0.05, stripes: [palette.roof[1], palette.moon[0], palette.roof[3]] },
  { x: -1.3, y: 1.1, stripes: [palette.leaf[2], palette.window, palette.roof[0]] },
];

function envelope(c, x, y, h, stripes) {
  const rx = h * 0.34;
  const ry = h * 0.4;
  c.save();
  c.beginPath();
  c.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
  c.clip();
  const n = 5;
  for (let i = 0; i < n; i += 1) {
    c.fillStyle = stripes[i % stripes.length];
    c.fillRect(x - rx + (rx * 2 * i) / n, y - ry, (rx * 2) / n + 0.6, ry * 2);
  }
  const light = c.createLinearGradient(x - rx, y, x + rx, y);
  light.addColorStop(0, "rgba(255,255,255,0.42)");
  light.addColorStop(0.42, "rgba(255,255,255,0)");
  light.addColorStop(1, "rgba(36,28,72,0.28)");
  c.fillStyle = light;
  c.fillRect(x - rx, y - ry, rx * 2, ry * 2);
  c.restore();
  // A small rounded crown so the top reads as cloth, not a flat stripe cut.
  c.beginPath();
  c.ellipse(x - rx * 0.18, y - ry * 0.42, rx * 0.42, ry * 0.22, -0.4, 0, Math.PI * 2);
  c.fillStyle = "rgba(255,255,255,0.22)";
  c.fill();
}

function basket(c, x, y, h) {
  const w = h * 0.2;
  const bh = h * 0.13;
  c.strokeStyle = palette.bark;
  c.lineWidth = Math.max(1, h * 0.012);
  c.beginPath();
  c.moveTo(x - h * 0.16, y + h * 0.28);
  c.lineTo(x - w * 0.72, y + h * 0.36);
  c.moveTo(x + h * 0.16, y + h * 0.28);
  c.lineTo(x + w * 0.72, y + h * 0.36);
  c.stroke();
  const body = c.createLinearGradient(x - w, y, x + w, y);
  body.addColorStop(0, "#c4895a");
  body.addColorStop(0.55, palette.bark);
  body.addColorStop(1, "#4a2e22");
  c.fillStyle = body;
  c.beginPath();
  c.roundRect(x - w, y + h * 0.36, w * 2, bh, h * 0.03);
  c.fill();
  c.fillStyle = "#e8c39a";
  c.fillRect(x - w * 0.72, y + h * 0.4, w * 0.18, bh * 0.72);
}

export function draw(c, v) {
  const { r } = v;
  balloons.forEach((b, i) => {
    const drift = Math.sin(v.t * 0.55 + i * 2.2) * 0.045;
    const bob = Math.cos(v.t * 0.7 + i * 1.4) * 0.04;
    const x = v.cx + (b.x + drift) * r;
    const y = v.cy + (b.y + bob) * r;
    const h = r * 0.5;
    c.save();
    c.translate(x, y);
    envelope(c, 0, -h * 0.08, h, b.stripes);
    basket(c, 0, -h * 0.08, h);
    c.restore();
  });
}
