import { palette } from "../palette.js";

export const z = 30;

const launchAngle = 1.15;
const orbitRadius = 1.55;
const tau = Math.PI * 2;

const clamp = (n) => Math.max(0, Math.min(1, n));
const ease = (n) => {
  const x = clamp(n);
  return x * x * (3 - 2 * x);
};

function circle(c, x, y, radius, color) {
  c.beginPath();
  c.arc(x, y, radius, 0, tau);
  c.fillStyle = color;
  c.fill();
}

function drawOrbit(c, v) {
  const { cx, cy, r } = v;
  c.save();
  c.fillStyle = "rgba(255,255,255,0.58)";
  for (let i = 0; i < 72; i += 1) {
    const a = (i / 72) * tau;
    c.beginPath();
    c.arc(cx + Math.sin(a) * r * orbitRadius, cy - Math.cos(a) * r * orbitRadius, r * 0.006, 0, tau);
    c.fill();
  }
  c.restore();
}

function drawPad(c, v) {
  const r = v.r;
  const p = v.ground(launchAngle, -r * 0.012);
  c.save();
  c.translate(p.x, p.y);
  c.rotate(p.turn);

  c.beginPath();
  c.ellipse(0, r * 0.025, r * 0.22, r * 0.052, 0, 0, tau);
  c.fillStyle = "rgba(24,50,74,0.2)";
  c.fill();

  c.fillStyle = palette.metal[2];
  c.beginPath();
  c.ellipse(0, 0, r * 0.19, r * 0.043, 0, 0, tau);
  c.fill();
  c.fillStyle = palette.metal[1];
  c.beginPath();
  c.ellipse(-r * 0.025, -r * 0.012, r * 0.15, r * 0.027, 0, 0, tau);
  c.fill();

  const tower = c.createLinearGradient(r * 0.12, 0, r * 0.18, 0);
  tower.addColorStop(0, palette.metal[0]);
  tower.addColorStop(1, palette.metal[2]);
  c.fillStyle = tower;
  c.beginPath();
  c.roundRect(r * 0.125, -r * 0.32, r * 0.045, r * 0.3, r * 0.016);
  c.fill();

  c.fillStyle = palette.metal[2];
  for (const y of [-0.27, -0.19, -0.11]) {
    c.beginPath();
    c.roundRect(r * 0.105, r * y, r * 0.085, r * 0.018, r * 0.008);
    c.fill();
  }
  c.beginPath();
  c.roundRect(r * 0.035, -r * 0.205, r * 0.105, r * 0.025, r * 0.01);
  c.fill();

  c.fillStyle = palette.metal[1];
  c.beginPath();
  c.roundRect(-r * 0.16, -r * 0.052, r * 0.31, r * 0.035, r * 0.014);
  c.fill();
  circle(c, r * 0.147, -r * 0.335, r * 0.022, palette.accent);
  circle(c, r * 0.141, -r * 0.341, r * 0.008, palette.roof[1]);
  c.restore();
}

function drawLaunchSmoke(c, v, elapsed) {
  if (elapsed <= 0 || elapsed >= 3.8) return;
  const r = v.r;
  const p = v.ground(launchAngle, -r * 0.005);
  const puffs = [-0.9, -0.55, -0.2, 0.15, 0.5, 0.85, -0.7, 0.7];
  c.save();
  c.translate(p.x, p.y);
  c.rotate(p.turn);
  for (let i = 0; i < puffs.length; i += 1) {
    const age = (elapsed - i * 0.09) / 1.9;
    if (age <= 0 || age >= 1) continue;
    const spread = puffs[i];
    const x = spread * r * (0.07 + age * 0.14);
    const y = r * (0.015 - age * 0.1 + Math.sin(i * 2.1) * 0.018);
    c.globalAlpha = (1 - age) * 0.55;
    circle(c, x, y, r * (0.035 + age * 0.055), i % 2 ? palette.cloud[1] : palette.cloud[0]);
  }
  c.restore();
}

function drawFlame(c, v) {
  const r = v.r;
  const length = r * (0.14 + Math.sin(v.t * 17) * 0.012 + Math.sin(v.t * 29) * 0.007);
  c.save();
  c.translate(0, r * 0.165);

  c.beginPath();
  c.moveTo(-r * 0.047, 0);
  c.bezierCurveTo(-r * 0.07, length * 0.35, -r * 0.025, length * 0.78, 0, length);
  c.bezierCurveTo(r * 0.035, length * 0.72, r * 0.066, length * 0.35, r * 0.047, 0);
  c.closePath();
  c.fillStyle = palette.flame[2];
  c.fill();

  c.beginPath();
  c.moveTo(-r * 0.031, 0);
  c.quadraticCurveTo(-r * 0.035, length * 0.45, 0, length * 0.78);
  c.quadraticCurveTo(r * 0.036, length * 0.4, r * 0.031, 0);
  c.closePath();
  c.fillStyle = palette.flame[1];
  c.fill();

  c.beginPath();
  c.moveTo(-r * 0.017, 0);
  c.quadraticCurveTo(-r * 0.014, length * 0.28, 0, length * 0.51);
  c.quadraticCurveTo(r * 0.018, length * 0.25, r * 0.017, 0);
  c.closePath();
  c.fillStyle = palette.flame[0];
  c.fill();
  c.restore();
}

function drawRocket(c, v, p, flying) {
  const r = v.r;
  c.save();
  c.translate(p.x, p.y);
  c.rotate(p.turn);

  if (flying) drawFlame(c, v);

  c.fillStyle = palette.metal[2];
  c.beginPath();
  c.moveTo(-r * 0.045, r * 0.135);
  c.lineTo(-r * 0.035, r * 0.205);
  c.quadraticCurveTo(0, r * 0.225, r * 0.035, r * 0.205);
  c.lineTo(r * 0.045, r * 0.135);
  c.closePath();
  c.fill();

  c.fillStyle = palette.roof[0];
  c.beginPath();
  c.moveTo(-r * 0.061, r * 0.035);
  c.bezierCurveTo(-r * 0.11, r * 0.075, -r * 0.14, r * 0.155, -r * 0.135, r * 0.205);
  c.quadraticCurveTo(-r * 0.09, r * 0.19, -r * 0.045, r * 0.14);
  c.closePath();
  c.fill();
  c.fillStyle = palette.accent;
  c.beginPath();
  c.moveTo(r * 0.061, r * 0.035);
  c.bezierCurveTo(r * 0.11, r * 0.075, r * 0.14, r * 0.155, r * 0.135, r * 0.205);
  c.quadraticCurveTo(r * 0.09, r * 0.19, r * 0.045, r * 0.14);
  c.closePath();
  c.fill();

  const body = c.createLinearGradient(-r * 0.08, 0, r * 0.08, 0);
  body.addColorStop(0, palette.metal[0]);
  body.addColorStop(0.52, palette.metal[1]);
  body.addColorStop(1, palette.metal[2]);
  c.beginPath();
  c.moveTo(0, -r * 0.21);
  c.bezierCurveTo(r * 0.065, -r * 0.155, r * 0.08, -r * 0.09, r * 0.08, -r * 0.035);
  c.lineTo(r * 0.08, r * 0.115);
  c.quadraticCurveTo(r * 0.08, r * 0.16, r * 0.048, r * 0.17);
  c.lineTo(-r * 0.048, r * 0.17);
  c.quadraticCurveTo(-r * 0.08, r * 0.16, -r * 0.08, r * 0.115);
  c.lineTo(-r * 0.08, -r * 0.035);
  c.bezierCurveTo(-r * 0.08, -r * 0.09, -r * 0.065, -r * 0.155, 0, -r * 0.21);
  c.closePath();
  c.fillStyle = body;
  c.fill();

  c.fillStyle = palette.accent;
  c.beginPath();
  c.moveTo(0, -r * 0.21);
  c.bezierCurveTo(r * 0.058, -r * 0.16, r * 0.075, -r * 0.105, r * 0.079, -r * 0.075);
  c.quadraticCurveTo(0, -r * 0.047, -r * 0.079, -r * 0.075);
  c.bezierCurveTo(-r * 0.075, -r * 0.105, -r * 0.058, -r * 0.16, 0, -r * 0.21);
  c.fill();

  circle(c, 0, -r * 0.015, r * 0.047, palette.metal[2]);
  circle(c, -r * 0.005, -r * 0.02, r * 0.033, palette.rain);
  circle(c, -r * 0.016, -r * 0.031, r * 0.011, palette.cloud[0]);

  c.fillStyle = palette.accent;
  c.beginPath();
  c.roundRect(-r * 0.078, r * 0.092, r * 0.156, r * 0.032, r * 0.012);
  c.fill();
  c.restore();
}

export function draw(c, v) {
  const elapsed = Math.max(0, v.t - 1);
  const ascent = ease(elapsed / 2.4);
  let p;

  if (v.t < 1) {
    p = v.ground(launchAngle, v.r * 0.24);
  } else {
    const a = launchAngle + v.spin + elapsed * 0.42 * ascent;
    const distance = v.r * (1.24 + (orbitRadius - 1.24) * ascent);
    p = {
      x: v.cx + Math.sin(a) * distance,
      y: v.cy - Math.cos(a) * distance,
      turn: a + Math.PI * 0.5 * ascent,
    };
  }

  drawOrbit(c, v);
  drawPad(c, v);
  drawLaunchSmoke(c, v, elapsed);
  drawRocket(c, v, p, v.t >= 1);
}
