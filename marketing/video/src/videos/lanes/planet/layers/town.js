import { palette } from "../palette.js";

export const z = 12;

// Houses: angle, width, wall height, roof height, wall colour, roof colour, chimney side (0 none).
const houses = [
  [-0.6, 0.15, 0.15, 0.1, 0, 0, 1],
  [-0.45, 0.13, 0.13, 0.09, 1, 2, 0],
  [-0.31, 0.15, 0.16, 0.1, 3, 1, -1],
  [-0.15, 0.13, 0.14, 0.11, 2, 3, 0],
  [0.15, 0.14, 0.15, 0.1, 0, 2, 1],
  [0.3, 0.13, 0.13, 0.09, 3, 0, 0],
  [0.45, 0.15, 0.16, 0.11, 1, 3, -1],
  [0.6, 0.13, 0.14, 0.09, 2, 1, 0],
];
const lamps = [-0.69, -0.235, -0.075, 0.075, 0.235, 0.69];

const shade = (hex, k) => {
  const n = parseInt(hex.slice(1), 16);
  const f = (s) => Math.max(0, Math.min(255, Math.round(((n >> s) & 255) * k)));
  return `rgb(${f(16)},${f(8)},${f(0)})`;
};

function rounded(c, x, y, w, h, rad) {
  const q = Math.min(rad, w / 2, h / 2);
  c.beginPath();
  c.moveTo(x + q, y);
  c.lineTo(x + w - q, y);
  c.quadraticCurveTo(x + w, y, x + w, y + q);
  c.lineTo(x + w, y + h - q);
  c.quadraticCurveTo(x + w, y + h, x + w - q, y + h);
  c.lineTo(x + q, y + h);
  c.quadraticCurveTo(x, y + h, x, y + h - q);
  c.lineTo(x, y + q);
  c.quadraticCurveTo(x, y, x + q, y);
  c.closePath();
}

function groundShadow(c, w, r) {
  c.fillStyle = "rgba(20,60,70,0.18)";
  c.beginPath();
  c.ellipse(w * 0.08, 0, w * 0.62, r * 0.025, 0, 0, Math.PI * 2);
  c.fill();
}

function glowWindow(c, x, y, w, h, r, flicker) {
  const g = c.createRadialGradient(x + w / 2, y + h / 2, 0, x + w / 2, y + h / 2, w * 1.6);
  g.addColorStop(0, `rgba(255,216,107,${0.45 * flicker})`);
  g.addColorStop(1, "rgba(255,216,107,0)");
  c.fillStyle = g;
  c.fillRect(x - w, y - h, w * 3, h * 3);
  rounded(c, x, y, w, h, r * 0.008);
  c.fillStyle = palette.window;
  c.fill();
  c.fillStyle = "rgba(255,255,255,0.45)";
  rounded(c, x + w * 0.12, y + h * 0.12, w * 0.3, h * 0.35, r * 0.004);
  c.fill();
}

function smoke(c, x, y, r, t, seed) {
  for (let i = 0; i < 4; i += 1) {
    const p = (t * 0.35 + i / 4 + seed * 0.13) % 1;
    const rise = p * r * 0.22;
    const drift = Math.sin(p * 3 + seed) * r * 0.03 + p * r * 0.05;
    const size = r * (0.014 + p * 0.03);
    c.fillStyle = `rgba(240,240,250,${0.55 * (1 - p)})`;
    c.beginPath();
    c.arc(x + drift, y - rise, size, 0, Math.PI * 2);
    c.fill();
  }
}

function house(c, v, h, i) {
  const { r, t } = v;
  const [a, wk, hk, rk, wc, rc, chim] = h;
  const w = wk * r, wh = hk * r, rh = rk * r;
  const wall = palette.wall[wc], roof = palette.roof[rc];
  const g = v.ground(a, -r * 0.015);
  c.save();
  c.translate(g.x, g.y);
  c.rotate(g.turn);
  groundShadow(c, w, r);
  const top = -wh;
  // Chimney behind the roof.
  if (chim) {
    const cx = chim * w * 0.25;
    rounded(c, cx - r * 0.012, top - rh * 0.9, r * 0.024, rh * 0.7, r * 0.004);
    c.fillStyle = shade(roof, 0.7);
    c.fill();
    smoke(c, cx, top - rh * 0.95, r, t, i);
  }
  // Walls: lit left, shaded right.
  rounded(c, -w / 2, top, w, wh + r * 0.015, r * 0.012);
  c.fillStyle = wall;
  c.fill();
  c.fillStyle = shade(wall, 0.86);
  c.fillRect(w * 0.12, top + r * 0.004, w * 0.38 - r * 0.004, wh + r * 0.006);
  // Roof: two slopes, soft eaves.
  const eave = w * 0.1;
  c.beginPath();
  c.moveTo(-w / 2 - eave, top + r * 0.006);
  c.quadraticCurveTo(-w * 0.1, top - rh * 0.7, 0, top - rh);
  c.lineTo(0, top + r * 0.006);
  c.closePath();
  c.fillStyle = roof;
  c.fill();
  c.beginPath();
  c.moveTo(w / 2 + eave, top + r * 0.006);
  c.quadraticCurveTo(w * 0.1, top - rh * 0.7, 0, top - rh);
  c.lineTo(0, top + r * 0.006);
  c.closePath();
  c.fillStyle = shade(roof, 0.78);
  c.fill();
  c.fillStyle = "rgba(20,30,60,0.12)";
  c.fillRect(-w / 2, top, w, r * 0.012);
  // Door and windows.
  const dw = w * 0.22, dh = wh * 0.5;
  rounded(c, -dw / 2 - w * 0.12, -dh + r * 0.015, dw, dh, dw * 0.45);
  c.fillStyle = shade(roof, 0.6);
  c.fill();
  const flicker = 0.8 + 0.2 * Math.sin(t * 2.3 + i * 1.7);
  const ww = w * 0.2, wwh = wh * 0.3;
  glowWindow(c, w * 0.12, top + wh * 0.22, ww, wwh, r, flicker);
  if (w > r * 0.14) glowWindow(c, -w * 0.4, top + wh * 0.22, ww * 0.8, wwh, r, flicker);
  c.restore();
}

function tower(c, v) {
  const { r, t } = v;
  const g = v.ground(0, -r * 0.015);
  const w = r * 0.12, h = r * 0.34, rh = r * 0.13;
  c.save();
  c.translate(g.x, g.y);
  c.rotate(g.turn);
  groundShadow(c, w * 1.2, r);
  const top = -h;
  rounded(c, -w / 2, top, w, h + r * 0.015, r * 0.012);
  c.fillStyle = palette.wall[1];
  c.fill();
  c.fillStyle = shade(palette.wall[1], 0.85);
  c.fillRect(w * 0.1, top + r * 0.004, w * 0.4 - r * 0.004, h + r * 0.006);
  // Base band and door.
  c.fillStyle = shade(palette.wall[2], 0.95);
  c.fillRect(-w / 2, -h * 0.1, w, h * 0.1 + r * 0.015);
  rounded(c, -w * 0.18, -h * 0.28 + r * 0.015, w * 0.36, h * 0.28, w * 0.18);
  c.fillStyle = shade(palette.roof[2], 0.6);
  c.fill();
  glowWindow(c, -w * 0.12, -h * 0.55, w * 0.24, h * 0.13, r, 0.9 + 0.1 * Math.sin(t * 1.9));
  // Spire.
  c.beginPath();
  c.moveTo(-w / 2 - r * 0.012, top + r * 0.006);
  c.quadraticCurveTo(-w * 0.08, top - rh * 0.6, 0, top - rh);
  c.lineTo(0, top + r * 0.006);
  c.closePath();
  c.fillStyle = palette.roof[2];
  c.fill();
  c.beginPath();
  c.moveTo(w / 2 + r * 0.012, top + r * 0.006);
  c.quadraticCurveTo(w * 0.08, top - rh * 0.6, 0, top - rh);
  c.lineTo(0, top + r * 0.006);
  c.closePath();
  c.fillStyle = shade(palette.roof[2], 0.75);
  c.fill();
  c.fillStyle = palette.accent;
  c.beginPath();
  c.arc(0, top - rh, r * 0.012, 0, Math.PI * 2);
  c.fill();
  // Clock face with turning hands.
  const cy = top + w * 0.5, cr = w * 0.33;
  c.fillStyle = shade(palette.wall[2], 0.9);
  c.beginPath();
  c.arc(0, cy, cr * 1.15, 0, Math.PI * 2);
  c.fill();
  c.fillStyle = palette.metal[0];
  c.beginPath();
  c.arc(0, cy, cr, 0, Math.PI * 2);
  c.fill();
  c.fillStyle = palette.metal[2];
  for (let k = 0; k < 12; k += 1) {
    const q = (k / 12) * Math.PI * 2;
    c.beginPath();
    c.arc(Math.sin(q) * cr * 0.78, cy - Math.cos(q) * cr * 0.78, cr * 0.06, 0, Math.PI * 2);
    c.fill();
  }
  c.strokeStyle = palette.night[1];
  c.lineCap = "round";
  const hand = (ang, len, wid) => {
    c.lineWidth = wid;
    c.beginPath();
    c.moveTo(0, cy);
    c.lineTo(Math.sin(ang) * len, cy - Math.cos(ang) * len);
    c.stroke();
  };
  hand(t * 0.05, cr * 0.5, r * 0.009);
  hand(t * 0.6, cr * 0.75, r * 0.006);
  c.fillStyle = palette.accent;
  c.beginPath();
  c.arc(0, cy, r * 0.007, 0, Math.PI * 2);
  c.fill();
  c.restore();
}

function lamp(c, v, a, i) {
  const { r, t } = v;
  const g = v.ground(a, -r * 0.01);
  const h = r * 0.13;
  c.save();
  c.translate(g.x, g.y);
  c.rotate(g.turn);
  rounded(c, -r * 0.006, -h, r * 0.012, h + r * 0.01, r * 0.004);
  c.fillStyle = palette.night[2];
  c.fill();
  c.fillStyle = shade(palette.night[2], 1.4);
  c.fillRect(-r * 0.006, -h, r * 0.005, h);
  const pulse = 0.85 + 0.15 * Math.sin(t * 2 + i * 2.1);
  const glow = c.createRadialGradient(0, -h - r * 0.01, 0, 0, -h - r * 0.01, r * 0.06);
  glow.addColorStop(0, `rgba(255,230,140,${0.7 * pulse})`);
  glow.addColorStop(1, "rgba(255,230,140,0)");
  c.fillStyle = glow;
  c.beginPath();
  c.arc(0, -h - r * 0.01, r * 0.06, 0, Math.PI * 2);
  c.fill();
  c.fillStyle = palette.flame[0];
  c.beginPath();
  c.arc(0, -h - r * 0.01, r * 0.016, 0, Math.PI * 2);
  c.fill();
  c.fillStyle = palette.night[2];
  rounded(c, -r * 0.018, -h - r * 0.03, r * 0.036, r * 0.01, r * 0.004);
  c.fill();
  c.restore();
}

export function draw(c, v) {
  houses.forEach((h, i) => house(c, v, h, i));
  tower(c, v);
  lamps.forEach((a, i) => lamp(c, v, a, i));
}
