import { palette } from "../palette.js";

export const z = 10;

const FROM = 1.5;
const TO = 5.4;
const TAU = Math.PI * 2;

// Four tones each: shade, body, lit side, highlight.
const [deep, dark, mid, light] = palette.leaf;
const TONES = {
  green: [deep, dark, mid, light],
  fresh: [dark, mid, "#74d07f", "#b9f0a0"],
  pine: ["#145a4a", deep, dark, "#5cc58a"],
  teal: ["#17665f", "#22897a", "#3fb09a", "#8be0c4"],
  lime: ["#5a9f3f", "#83c653", "#abe06c", "#dcf7a0"],
  pink: ["#d9668f", "#f48fb1", "#ffb5cb", "#ffe0ea"],
  gold: ["#d9782f", "#f79d3e", "#ffbf5c", "#ffe3a0"],
};
const PETALS = [palette.accent, "#ffffff", palette.window, "#b79bff", "#ff9ec4"];

/** A fixed number from 0 to 1 for each index. */
function hash(i, salt = 0) {
  const n = Math.sin(i * 127.1 + salt * 311.7 + 17.3) * 43758.5453;
  return n - Math.floor(n);
}

// From here on, one unit is the planet's radius, and y goes up as negative.

function circles(c, color, list, dx = 0, dy = 0, k = 1) {
  c.fillStyle = color;
  c.beginPath();
  for (const [x, y, s] of list) {
    c.moveTo(x + dx + s * k, y + dy);
    c.arc(x + dx, y + dy, s * k, 0, TAU);
  }
  c.fill();
}

function oval(c, color, x, y, rx, ry, turn = 0) {
  c.fillStyle = color;
  c.beginPath();
  c.ellipse(x, y, rx, ry, turn, 0, TAU);
  c.fill();
}

function shadow(c, width) {
  oval(c, "rgba(12,58,62,0.13)", width * 0.3, 0, width * 1.25, width * 0.27);
  oval(c, "rgba(12,58,62,0.2)", width * 0.18, 0, width * 0.85, width * 0.18);
}

function trunk(c, width, height, body = palette.bark, lit = "#93664a") {
  const shape = (left, right) => {
    c.beginPath();
    c.moveTo(left * 1.5, 0.004);
    c.quadraticCurveTo(left * 0.8, -height * 0.25, left * 0.7, -height);
    c.lineTo(right * 0.7, -height);
    c.quadraticCurveTo(right * 0.8, -height * 0.25, right * 1.5, 0.004);
    c.quadraticCurveTo((left + right) / 2, 0.014, left * 1.5, 0.004);
    c.fill();
  };
  c.fillStyle = body;
  shape(-width, width);
  c.fillStyle = lit;
  shape(-width, -width * 0.1);
}

/** A crown of soft puffs: each tone is smaller and nearer the light. */
function crown(c, tone, puffs) {
  circles(c, tone[0], puffs);
  circles(c, tone[1], puffs, -0.008, -0.007, 0.89);
  circles(c, tone[2], puffs, -0.017, -0.016, 0.72);
  circles(c, tone[3], puffs.filter((_, i) => i % 3 !== 1), -0.028, -0.029, 0.24);
}

const OAK = [[-0.058, -0.135, 0.046], [0.056, -0.132, 0.048], [0, -0.13, 0.05], [-0.034, -0.19, 0.05], [0.036, -0.188, 0.05], [0, -0.236, 0.046]];
const ROUND = [[-0.03, -0.155, 0.055], [0.032, -0.15, 0.053], [0.002, -0.205, 0.06]];

function oak(c, tone, lean) {
  trunk(c, 0.016, 0.13);
  c.rotate(lean);
  crown(c, tone, OAK);
}

function roundTree(c, tone, lean, i) {
  trunk(c, 0.012, 0.13);
  c.rotate(lean);
  crown(c, tone, ROUND);
  if (i % 2) {
    // Fruit.
    for (const [x, y] of [[-0.045, -0.135], [0.018, -0.13], [0.052, -0.165], [-0.012, -0.175], [0.024, -0.215]]) {
      oval(c, "#c9354f", x + 0.001, y + 0.001, 0.0095, 0.0095);
      oval(c, palette.accent, x - 0.001, y - 0.001, 0.008, 0.008);
      oval(c, "#ffc2c4", x - 0.004, y - 0.004, 0.0025, 0.0025);
    }
  }
}

/** One soft skirt of a pine. `side` 0 is all of it, -1 only the lit left. */
function skirt(c, top, bottom, half, side) {
  const right = side ? -half * 0.08 : half;
  c.beginPath();
  c.moveTo(0, top);
  c.quadraticCurveTo(-half * 0.35, (top + bottom) / 2, -half * 0.93, bottom - 0.014);
  c.quadraticCurveTo(-half * 1.08, bottom + 0.002, -half * 0.78, bottom + 0.004);
  c.quadraticCurveTo(-half * 0.3, bottom + 0.02, right * (side ? 1 : 0.3), bottom + 0.012);
  if (side) c.quadraticCurveTo(-half * 0.25, (top + bottom) / 2, 0, top);
  else {
    c.quadraticCurveTo(half * 0.6, bottom + 0.012, half * 0.78, bottom + 0.004);
    c.quadraticCurveTo(half * 1.08, bottom + 0.002, half * 0.93, bottom - 0.014);
    c.quadraticCurveTo(half * 0.35, (top + bottom) / 2, 0, top);
  }
  c.fill();
}

function pine(c, tone, lean) {
  trunk(c, 0.014, 0.07);
  const tiers = [[-0.17, -0.05, 0.088], [-0.225, -0.108, 0.073], [-0.275, -0.165, 0.057], [-0.32, -0.222, 0.04]];
  tiers.forEach(([top, bottom, half], n) => {
    c.rotate(lean * 0.4);
    c.fillStyle = tone[1];
    skirt(c, top, bottom, half, 0);
    c.save();
    c.clip();
    c.fillStyle = tone[2];
    skirt(c, top, bottom, half, -1);
    oval(c, tone[3], -half * 0.52, bottom - 0.021, half * 0.2, 0.0055, -0.75);
    if (tiers[n + 1]) {
      // The tier above shades this one.
      const [nextTop, nextBottom, nextHalf] = tiers[n + 1];
      c.fillStyle = "rgba(8,48,52,0.25)";
      skirt(c, nextTop + 0.02, nextBottom + 0.014, nextHalf, 0);
    }
    c.restore();
  });
}

function poplar(c, tone, lean) {
  trunk(c, 0.011, 0.08);
  c.rotate(lean);
  const leaf = (color, x, y, w, h) => {
    c.fillStyle = color;
    c.beginPath();
    c.moveTo(x, y - h);
    c.bezierCurveTo(x + w * 0.9, y - h * 0.75, x + w * 1.5, y, x, y);
    c.bezierCurveTo(x - w * 1.5, y, x - w * 0.9, y - h * 0.75, x, y - h);
    c.fill();
  };
  leaf(tone[0], 0, -0.04, 0.055, 0.29);
  leaf(tone[1], -0.005, -0.047, 0.045, 0.272);
  leaf(tone[2], -0.013, -0.07, 0.028, 0.22);
  leaf(tone[3], -0.02, -0.14, 0.009, 0.11);
}

function birch(c, tone, lean) {
  trunk(c, 0.011, 0.17, "#cfd3dc", "#ffffff");
  for (const [x, y, w] of [[-0.004, -0.03, 0.005], [0.004, -0.052, 0.004], [-0.003, -0.076, 0.004], [0.003, -0.095, 0.004]]) oval(c, "#5b5566", x, y, w, 0.0022);
  c.rotate(lean);
  crown(c, tone, [[-0.034, -0.145, 0.034], [0.036, -0.155, 0.035], [0, -0.17, 0.042], [-0.022, -0.212, 0.038], [0.024, -0.22, 0.035], [0, -0.262, 0.031]]);
}

function bush(c, tone, lean, i) {
  c.rotate(lean * 0.5);
  crown(c, tone, [[-0.045, -0.022, 0.03], [0.045, -0.022, 0.03], [0, -0.038, 0.042]]);
  if (i % 3 === 0) return;
  const color = i % 3 === 1 ? palette.accent : "#ffffff";
  for (const [x, y] of [[-0.05, -0.024], [-0.012, -0.024], [0.03, -0.03], [0.008, -0.058], [0.056, -0.016]]) {
    oval(c, color, x, y, 0.0075, 0.0075);
    oval(c, i % 3 === 1 ? "#ffc2c4" : palette.window, x - 0.0015, y - 0.0015, 0.003, 0.003);
  }
}

function flower(c, x, height, color, lean) {
  c.save();
  c.translate(x, 0);
  c.rotate(lean * 2.5);
  c.fillStyle = dark;
  c.fillRect(-0.002, -height, 0.004, height);
  oval(c, mid, 0.008, -height * 0.35, 0.009, 0.004, -0.6);
  oval(c, mid, -0.008, -height * 0.45, 0.009, 0.004, 0.6);
  for (let p = 0; p < 5; p += 1) {
    const a = (p / 5) * TAU - Math.PI / 2;
    oval(c, color, Math.cos(a) * 0.0095, -height + Math.sin(a) * 0.0095, 0.0085, 0.0085);
  }
  oval(c, color === palette.window ? "#ff9d3c" : palette.window, 0, -height, 0.0065, 0.0065);
  c.restore();
}

function flowers(c, i, lean) {
  for (let n = 0; n < 4; n += 1) {
    flower(c, (n - 1.5) * 0.029, 0.04 + hash(i, n + 20) * 0.025, PETALS[(i + (n % 2) * 2) % PETALS.length], lean);
  }
}

function mushroom(c, x, s) {
  c.save();
  c.translate(x, 0);
  c.scale(s, s);
  oval(c, "#e2cdb4", 0.002, -0.014, 0.01, 0.017);
  oval(c, "#fff3e2", -0.002, -0.014, 0.0075, 0.016);
  const cap = (color, dx, w, h) => {
    c.fillStyle = color;
    c.beginPath();
    c.ellipse(dx, -0.025, w, h, 0, Math.PI, TAU);
    c.quadraticCurveTo(dx, -0.017, dx - w, -0.025);
    c.fill();
  };
  cap("#d23c50", 0, 0.028, 0.027);
  cap(palette.accent, -0.004, 0.022, 0.023);
  oval(c, "#fff", -0.01, -0.036, 0.005, 0.004);
  oval(c, "#fff", 0.005, -0.043, 0.004, 0.0032);
  oval(c, "#fff", 0.015, -0.031, 0.0035, 0.003);
  c.restore();
}

function grass(c, lean) {
  for (let n = -2; n <= 2; n += 1) {
    c.fillStyle = n < 0 ? light : mid;
    c.beginPath();
    c.moveTo(n * 0.007 - 0.005, 0);
    c.quadraticCurveTo(n * 0.009, -0.02, n * 0.014 + lean * 0.12, -0.044 + Math.abs(n) * 0.007);
    c.quadraticCurveTo(n * 0.009 + 0.004, -0.015, n * 0.007 + 0.005, 0);
    c.fill();
  }
}

function butterfly(c, color, t) {
  const open = 0.35 + 0.65 * Math.abs(Math.sin(t * 7));
  for (const side of [-1, 1]) {
    oval(c, color, side * 0.012 * open, -0.006, 0.013 * open, 0.012, side * 0.5);
    oval(c, "#ffffff", side * 0.012 * open, -0.007, 0.005 * open, 0.005);
    oval(c, color, side * 0.009 * open, 0.008, 0.009 * open, 0.008);
  }
  oval(c, "#4a3560", 0, 0, 0.0025, 0.012);
}

// The kinds repeat in a fixed, mixed order.
const BACK = [[pine, "pine"], [oak, "green"], [poplar, "teal"], [pine, "teal"], [roundTree, "pink"], [pine, "pine"], [birch, "lime"], [oak, "teal"], [pine, "pine"], [oak, "gold"], [poplar, "green"]];
const FRONT = [[roundTree, "fresh"], [pine, "teal"], [oak, "pink"], [birch, "lime"], [pine, "pine"], [roundTree, "green"], [oak, "fresh"], [birch, "gold"], [poplar, "fresh"]];

/** Trees from one end of the forest to the other, a little uneven. */
function row(count, kinds, salt, up, low, high) {
  const from = FROM + 0.1;
  const step = (TO - 0.1 - from) / (count - 1);
  return Array.from({ length: count }, (_, i) => {
    const inside = i > 0 && i < count - 1;
    const [draw, tone] = kinds[i % kinds.length];
    return {
      draw, tone: TONES[tone], i,
      a: from + step * (i + (inside ? (hash(i, salt) - 0.5) * 0.5 : 0)),
      up: up - hash(i, salt + 1) * 0.025,
      size: low + hash(i, salt + 2) * (high - low),
    };
  });
}

const backRow = row(35, BACK, 1, -0.034, 0.95, 1.18);
const frontRow = row(27, FRONT, 5, -0.075, 0.74, 0.94);
const UNDER = 46;

/** The mossy floor, with a wavy inner edge that thins out at both ends. */
function floor(c, v, depth, color) {
  const steps = 90;
  c.beginPath();
  for (let i = 0; i <= steps; i += 1) {
    const p = v.ground(FROM + ((TO - FROM) * i) / steps, v.r * 0.004);
    if (i === 0) c.moveTo(p.x, p.y);
    else c.lineTo(p.x, p.y);
  }
  for (let i = steps; i >= 0; i -= 1) {
    const k = i / steps;
    const ends = Math.min(1, Math.sin(k * Math.PI) * 3.2);
    const wave = 1 + 0.13 * Math.sin(k * 41) + 0.08 * Math.sin(k * 67 + 1);
    const p = v.ground(FROM + (TO - FROM) * k, -v.r * depth * ends * wave);
    c.lineTo(p.x, p.y);
  }
  c.closePath();
  c.fillStyle = color;
  c.fill();
}

export function draw(c, v) {
  const { t, r } = v;
  const stand = (a, up, size, paint) => {
    const p = v.ground(a, up * r);
    c.save();
    c.translate(p.x, p.y);
    c.rotate(p.turn);
    c.scale(r * size, r * size);
    paint();
    c.restore();
  };
  // A breeze that travels round the planet.
  const breeze = (a, i) => Math.sin(t * 1.1 - a * 3) * 0.022 + Math.sin(t * 2.3 + i * 1.7) * 0.008;
  const tree = (o) => stand(o.a, o.up, o.size, () => {
    shadow(c, 0.075);
    o.draw(c, o.tone, breeze(o.a, o.i), o.i);
  });

  floor(c, v, 0.235, "#6fd286");
  floor(c, v, 0.205, "#46b377");
  // The same soft shade as the planet, away from the light.
  const shade = c.createRadialGradient(v.cx - r * 0.4, v.cy - r * 0.5, r * 0.6, v.cx - r * 0.1, v.cy - r * 0.1, r * 1.35);
  shade.addColorStop(0, "rgba(16,40,90,0)");
  shade.addColorStop(1, "rgba(14,44,110,0.36)");
  floor(c, v, 0.235, shade);

  backRow.forEach(tree);
  frontRow.forEach(tree);

  // Bushes, flowers, mushrooms and grass in front of the trees.
  const tones = [TONES.fresh, TONES.green, TONES.lime, TONES.teal];
  for (let i = 0; i < UNDER; i += 1) {
    const a = FROM + 0.09 + ((TO - FROM - 0.18) * (i + (hash(i, 9) - 0.5) * 0.4)) / (UNDER - 1);
    const edge = Math.min(1, (a - FROM) * 4, (TO - a) * 4);
    const up = -(0.05 + 0.09 * edge + hash(i, 10) * 0.035);
    const lean = breeze(a, i);
    stand(a, up, 0.95 + hash(i, 11) * 0.3, () => {
      const kind = i % 5;
      if (kind === 0 || kind === 3) {
        shadow(c, 0.06);
        bush(c, tones[(i * 3) % 4], lean, i);
      } else if (kind === 4 && i % 2) {
        shadow(c, 0.034);
        mushroom(c, 0.02, 0.85);
        mushroom(c, -0.017, 1.25);
      } else {
        grass(c, lean);
        flowers(c, i, lean);
      }
    });
  }

  // A few butterflies over the flowers.
  for (let i = 0; i < 6; i += 1) {
    const a = 1.85 + i * 0.62 + Math.sin(t * 0.5 + i * 2) * 0.07;
    stand(a, -0.05 + Math.sin(t * 0.9 + i * 1.3) * 0.03, 1.15, () => {
      c.rotate(Math.sin(t * 0.7 + i) * 0.4);
      butterfly(c, ["#ffb03a", "#b79bff", "#ff9ec4"][i % 3], t + i * 0.37);
    });
  }
}
