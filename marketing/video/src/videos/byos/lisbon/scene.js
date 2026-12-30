import { lightAt } from "./light.js";
import { night, reflections } from "./night.js";
import { rainClouds, rainfall } from "./rain.js";

/**
 * Lisbon in layers, from the sky to the words. Each layer gets the canvas and
 * one state: the size (w, h), a unit (u = 1% of the short side), the time in
 * seconds (t), the hour of the day, the rain (0 to 1) and the light.
 */
export const layers = [sky, night, sun, clouds, rainClouds, farHills, bridge, city, quay, river, reflections, tram, rainfall, words];

export function drawScene(ctx, w, h, { t, hour, rain = 0 }) {
  const u = Math.min(w * 0.82, h) / 100;
  const state = { w, h, u, t, hour, rain, light: lightAt(hour), quayY: h * 0.8 };
  ctx.clearRect(0, 0, w, h);
  for (const layer of layers) {
    ctx.save();
    layer(ctx, state);
    ctx.restore();
  }
}

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

/** A colour of the city in the light of now. */
export function tone(hex, light) {
  return `rgb(${rgb(hex).map((c, i) => Math.round(c * light.tint[i])).join(",")})`;
}

/** The same "random" number for the same seed, so nothing flickers. */
export function noise(seed) {
  const x = Math.sin(seed * 127.1 + 11.7) * 43758.5453;
  return x - Math.floor(x);
}

function sky(ctx, { w, h, light }) {
  const g = ctx.createLinearGradient(0, 0, 0, h * 0.8);
  light.sky.forEach((color, i) => g.addColorStop(i / (light.sky.length - 1), color));
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
}

function sun(ctx, { w, h, u, t, light }) {
  if (!light.sun) return;
  const { color, glow } = light.sun;
  const low = Math.max(0, Math.min(1, (light.sun.y - 0.17) / (0.78 - 0.17)));
  const fade = light.sun.y <= 0.84 ? 1 : Math.max(0, 1 - (light.sun.y - 0.84) / 0.22);
  if (fade <= 0) return;
  const x = light.sun.x * w, y = light.sun.y * h, r = 8.5 * u;
  const halo = ctx.createRadialGradient(x, y, r * 0.6, x, y, r * (4.6 + low * 3.8 + Math.sin(t * 1.4) * 0.15));
  halo.addColorStop(0, glow);
  halo.addColorStop(1, `${glow}00`);
  ctx.globalAlpha = fade;
  ctx.globalCompositeOperation = "soft-light";
  ctx.fillStyle = halo;
  ctx.fillRect(0, 0, w, h);
  ctx.globalAlpha = (0.45 + low * 0.28) * fade;
  ctx.globalCompositeOperation = "screen";
  ctx.fillRect(0, 0, w, h);
  ctx.globalAlpha = fade;
  ctx.globalCompositeOperation = "source-over";
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fill();
}

const PUFFS = [[0, 0, 5], [5.4, -2.4, 6.4], [12, -0.8, 5.2], [16.4, 1.2, 3.6], [-4.4, 1.4, 3.4]];

function clouds(ctx, { w, h, u, t, light }) {
  const rows = [[0.5, 0.36, 1.05, 2.1], [0.95, 0.14, 0.8, 1.5], [0.12, 0.45, 0.62, 1.1], [1.3, 0.3, 0.72, 1.7]];
  ctx.fillStyle = light.cloud;
  for (const [x0, y0, size, speed] of rows) {
    const span = w + 60 * u;
    const x = ((x0 * w + t * speed * u) % span + span) % span - 30 * u;
    ctx.globalAlpha = 0.55 + size * 0.38;
    ctx.beginPath();
    for (const [px, py, r] of PUFFS) {
      ctx.moveTo(x + (px + r) * size * u, y0 * h + py * size * u);
      ctx.arc(x + px * size * u, y0 * h + py * size * u, r * size * u, 0, Math.PI * 2);
    }
    ctx.rect(x - 5 * size * u, y0 * h, 22 * size * u, 4.8 * size * u);
    ctx.fill();
  }
}

function farHills(ctx, { w, h, u, light, quayY }) {
  light.hills.forEach((color, row) => {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(0, quayY);
    for (let i = 0; i <= 48; i++) {
      const x = (i / 48) * w;
      const y = quayY - (15 - row * 6) * u - Math.sin(i * 0.33 + row * 2.1) * 3.2 * u - Math.sin(i * 0.12 + row) * 3 * u;
      ctx.lineTo(x, y);
    }
    ctx.lineTo(w, quayY);
    ctx.fill();
  });
}

/** The red bridge over the river, on the right. */
function bridge(ctx, { w, h, u, light, quayY }) {
  const red = tone("#e2452f", light), dark = tone("#b32f20", light);
  const deck = quayY - 15 * u, top = quayY - 41 * u;
  const towers = [w * 0.66, w * 0.93];
  const start = w * 0.42, end = w * 1.16;
  const cable = (x) => {
    const [a, b] = towers;
    if (x < a) return top + (deck - top) * ((a - x) / (a - start)) ** 1.25;
    if (x > b) return top + (deck - top) * ((x - b) / (end - b)) ** 1.25;
    const m = (x - a) / (b - a) * 2 - 1;
    return deck - 2.4 * u - (deck - 2.4 * u - top) * m * m;
  };
  ctx.strokeStyle = red;
  ctx.lineWidth = 0.34 * u;
  ctx.beginPath();
  for (let x = start; x < end; x += 2.6 * u) {
    ctx.moveTo(x, cable(x));
    ctx.lineTo(x, deck);
  }
  ctx.globalAlpha = 0.75;
  ctx.stroke();
  ctx.globalAlpha = 1;
  ctx.lineWidth = 0.8 * u;
  ctx.beginPath();
  for (let x = start; x <= end; x += u / 3) x === start ? ctx.moveTo(x, cable(x)) : ctx.lineTo(x, cable(x));
  ctx.stroke();
  ctx.fillStyle = dark;
  ctx.fillRect(start, deck + 1.5 * u, end - start, 1.2 * u);
  ctx.fillStyle = red;
  ctx.fillRect(start, deck, end - start, 1.7 * u);
  for (const x of towers) {
    for (const side of [-1, 1]) ctx.fillRect(x + side * 2.1 * u - 0.75 * u, top - 2.6 * u, 1.5 * u, quayY + 5 * u - top);
    for (let k = 0; k < 4; k++) ctx.fillRect(x - 2.4 * u, top + (3 + k * 6.6) * u, 4.8 * u, 1.1 * u);
  }
}

const WALLS = ["#fff4e2", "#ffe2b5", "#ffcfbe", "#d3e9f2", "#f8efe4", "#ffd79a", "#f3b8a0", "#e9f0d8"];
const ROOFS = ["#e07a4b", "#cf6540", "#e68a56"];

function house(ctx, s, x, y, width, height, seed) {
  const { u, light } = s;
  ctx.fillStyle = tone(WALLS[Math.floor(noise(seed) * WALLS.length)], light);
  ctx.fillRect(x, y - height, width + 0.15 * u, height + 6 * u);
  ctx.fillStyle = tone("#5a3a3a", light);
  ctx.globalAlpha = 0.1;
  ctx.fillRect(x + width * 0.78, y - height, width * 0.22 + 0.15 * u, height + 6 * u);
  ctx.globalAlpha = 1;
  const roof = 3.1 * u;
  ctx.fillStyle = tone(ROOFS[Math.floor(noise(seed + 5) * ROOFS.length)], light);
  ctx.beginPath();
  ctx.moveTo(x - 0.7 * u, y - height + 0.1 * u);
  ctx.lineTo(x + width * 0.24, y - height - roof);
  ctx.lineTo(x + width * 0.76, y - height - roof);
  ctx.lineTo(x + width + 0.7 * u, y - height + 0.1 * u);
  ctx.fill();
  const cols = Math.max(2, Math.round(width / (3.4 * u)));
  const rows = Math.max(1, Math.floor(height / (4.4 * u)));
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const wx = x + (width / cols) * (c + 0.5) - 0.65 * u, wy = y - height + (1.4 + r * 4.2) * u;
      const lamp = noise(seed * 3.1 + r * 7 + c * 13) < 0.72 ? light.windows : 0;
      ctx.fillStyle = tone("#4f7f9f", light);
      ctx.fillRect(wx, wy, 1.3 * u, 2.1 * u);
      if (lamp > 0) {
        ctx.globalAlpha = lamp;
        ctx.fillStyle = "#ffd573";
        ctx.fillRect(wx, wy, 1.3 * u, 2.1 * u);
        ctx.globalAlpha = 1;
      }
    }
  }
}

/** The hill of the old town, on the left: rows of houses, the far row first. */
function city(ctx, s) {
  const { w, u, light, quayY } = s;
  const right = w * 0.6;
  const hill = (x) => Math.max(0, Math.cos((x / right - 0.5) * 1.9)) ** 0.8;
  for (let row = 0; row < 5; row++) {
    const lift = [27, 20.5, 14, 7.5, 1.5][row];
    let x = -2 * u + noise(row) * -4 * u;
    for (let i = 0; x < right + (row - 2.4) * 3.6 * u; i++) {
      const seed = row * 41 + i * 3 + 2;
      const width = (6.4 + noise(seed + 1) * 4) * u;
      const height = (6.4 + noise(seed + 2) * 4.6) * u;
      const y = quayY - lift * u * (row === 4 ? 1 : hill(x + width / 2));
      if (row === 4 || hill(x + width / 2) > 0.3) house(ctx, s, x, y, width, height, seed);
      x += width;
    }
    if (row === 0) castle(ctx, s, right * 0.62, quayY - 34 * u);
  }
  ctx.fillStyle = tone("#2f8a63", light);
  for (const [px, py, r] of [[0.03, 12, 4], [0.23, 8, 3.2], [0.39, 13, 3.6], [0.52, 6, 3.4], [0.15, 21, 3]]) {
    ctx.beginPath();
    ctx.arc(px * w, quayY - py * u, r * u, 0, Math.PI * 2);
    ctx.arc(px * w + r * u, quayY - (py - 1) * u, r * 0.8 * u, 0, Math.PI * 2);
    ctx.fill();
  }
}

function castle(ctx, { u, t, light }, x, y) {
  ctx.fillStyle = tone("#e6d2ae", light);
  for (const [dx, width, height] of [[-9, 5, 7.6], [-4, 9, 5], [5, 5, 9]]) {
    ctx.fillRect(x + dx * u, y - height * u, width * u, (height + 9) * u);
    for (let i = 0; i < width / 1.7; i++) ctx.fillRect(x + (dx + i * 1.75) * u, y - (height + 1.1) * u, 1 * u, 1.3 * u);
  }
  ctx.strokeStyle = tone("#6f5b4a", light);
  ctx.lineWidth = 0.35 * u;
  ctx.beginPath();
  ctx.moveTo(x + 7.5 * u, y - 10 * u);
  ctx.lineTo(x + 7.5 * u, y - 17 * u);
  ctx.stroke();
  ctx.fillStyle = tone("#f0453a", light);
  ctx.beginPath();
  ctx.moveTo(x + 7.5 * u, y - 17 * u);
  for (let i = 0; i <= 8; i++) ctx.lineTo(x + (7.5 + i * 0.7) * u, y - (17 + Math.sin(t * 5 - i * 0.7) * 0.05 * i * 1.6) * u);
  for (let i = 8; i >= 0; i--) ctx.lineTo(x + (7.5 + i * 0.7) * u, y - (13.8 + Math.sin(t * 5 - i * 0.7) * 0.05 * i * 1.6) * u);
  ctx.fill();
}

function quay(ctx, { w, u, light, quayY }) {
  ctx.fillStyle = tone("#f1e3ca", light);
  ctx.fillRect(0, quayY - 1.4 * u, w, 3.4 * u);
  ctx.fillStyle = tone("#cdb894", light);
  ctx.fillRect(0, quayY + 1.6 * u, w, 1.5 * u);
}

function river(ctx, { w, h, u, t, light, quayY }) {
  const top = quayY + 3 * u;
  const g = ctx.createLinearGradient(0, top, 0, h);
  g.addColorStop(0, light.river[0]);
  g.addColorStop(1, light.river[1]);
  ctx.fillStyle = g;
  ctx.fillRect(0, top, w, h - top);
  ctx.strokeStyle = "#ffffff";
  ctx.lineCap = "round";
  ctx.lineWidth = 0.42 * u;
  for (let i = 0; i < 34; i++) {
    const y = top + (0.06 + noise(i) * 0.9) * (h - top);
    const x = ((noise(i + 60) * w + t * (1.2 + noise(i + 9) * 2) * u) % (w + 20 * u)) - 10 * u;
    const len = (3 + noise(i + 30) * 6) * u;
    ctx.globalAlpha = 0.12 + 0.2 * (0.5 + 0.5 * Math.sin(t * 1.8 + i));
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.quadraticCurveTo(x + len / 2, y - 0.8 * u, x + len, y);
    ctx.stroke();
  }
}

/** The yellow tram on the quay. */
function tram(ctx, { w, u, t, light, quayY }) {
  const span = w + 50 * u;
  const x = ((w * 0.2 + t * 7 * u) % span) - 25 * u, y = quayY + 0.4 * u + Math.sin(t * 9) * 0.05 * u;
  ctx.fillStyle = tone("#ffc31f", light);
  round(ctx, x, y - 9.4 * u, 19 * u, 8.6 * u, 1.5 * u);
  ctx.fillStyle = tone("#fff6e0", light);
  round(ctx, x + 0.5 * u, y - 10.4 * u, 18 * u, 1.9 * u, 0.9 * u);
  ctx.fillRect(x, y - 4.1 * u, 19 * u, 0.7 * u);
  for (let i = 0; i < 5; i++) {
    ctx.fillStyle = tone("#3f6f8f", light);
    round(ctx, x + (1.3 + i * 3.45) * u, y - 7.7 * u, 2.7 * u, 3 * u, 0.4 * u);
    if (light.windows > 0) {
      ctx.globalAlpha = light.windows;
      ctx.fillStyle = "#ffe49a";
      round(ctx, x + (1.3 + i * 3.45) * u, y - 7.7 * u, 2.7 * u, 3 * u, 0.4 * u);
      ctx.globalAlpha = 1;
    }
  }
  ctx.fillStyle = tone("#3a3038", light);
  for (const dx of [4.4, 14.6]) {
    ctx.beginPath();
    ctx.arc(x + dx * u, y - 0.7 * u, 1.35 * u, 0, Math.PI * 2);
    ctx.fill();
  }
}

function round(ctx, x, y, width, height, r) {
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, r);
  ctx.fill();
}

function words(ctx, { u, light, rain = 0 }) {
  ctx.fillStyle = "#ffffff";
  ctx.textBaseline = "alphabetic";
  ctx.shadowColor = "rgba(8,30,70,0.35)";
  ctx.shadowBlur = 2.4 * u;
  ctx.font = `600 ${6.4 * u}px Geist, system-ui, sans-serif`;
  ctx.fillText("Lisbon", 5.8 * u, 11.4 * u);
  ctx.font = `600 ${17 * u}px Geist, system-ui, sans-serif`;
  ctx.fillText(`${light.degrees}°`, 4.6 * u, 27 * u);
  ctx.font = `500 ${5.2 * u}px Geist, system-ui, sans-serif`;
  ctx.fillText(rain > 0.4 ? "Rain" : light.label, 5.9 * u, 35 * u);
}
