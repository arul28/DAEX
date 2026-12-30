const circle = Math.PI * 2;
const JOINTS = 44; // joints from the nose to the end of the tail fin
const REACH = 1.34; // the tail fin ends here; the body ends at 1
const PIVOT = 0.36; // the part of the body that `x`, `y` marks

const clamp = (v, low, high) => Math.max(low, Math.min(high, v));
const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a));
/** Half of the body width at `s`, from the nose (0) to the tail (1). */
const girth = (s) => 0.112 * Math.pow(Math.max(0, Math.sin(Math.PI * Math.pow(s, 0.6))), 0.8) + 0.02 * s;

// Orange patches: place along the body, place across it, length, width.
const coats = [
  [[0.1, 0, 0.085, 0.07], [0.4, 0.03, 0.14, 0.1], [0.76, -0.01, 0.1, 0.08]],
  [[0.26, -0.04, 0.16, 0.09], [0.66, 0.03, 0.13, 0.08]],
  [[0.12, 0.02, 0.09, 0.08], [0.55, 0, 0.22, 0.085]],
  [[0.34, 0.05, 0.12, 0.08], [0.52, -0.05, 0.12, 0.07], [0.86, 0, 0.08, 0.07]],
  [[0.09, 0, 0.06, 0.05], [0.31, -0.02, 0.09, 0.1], [0.58, 0.03, 0.1, 0.09], [0.82, 0, 0.06, 0.06]],
];

export default (world, random) => {
  const { w, h, u, timeOfDay } = world;
  const tone = {
    morning: { pale: "#fffaf0", shade: "#d9cdbd", orange: "#f47a32", deep: "#cf4a1c", fin: "255, 244, 228", shadow: "7, 35, 49" },
    golden: { pale: "#fff1da", shade: "#d8b893", orange: "#f0702a", deep: "#bf4118", fin: "255, 232, 200", shadow: "38, 32, 40" },
    night: { pale: "#e3eaf2", shade: "#93a8c0", orange: "#e87440", deep: "#a8432f", fin: "212, 228, 244", shadow: "2, 10, 28" },
  }[timeOfDay];

  const koi = Array.from({ length: 7 }, (_, i) => ({
    x: w * (0.16 + 0.68 * ((i * 0.618 + random() * 0.12) % 1)),
    y: h * (0.14 + 0.72 * ((i + 0.3 + random() * 0.4) / 7)),
    size: u * (15 + random() * 5),
    heading: random() * circle,
    turn: 0,
    speed: u * 6,
    pace: u * (5 + random() * 2),
    driftX: 0,
    driftY: 0,
    phase: random() * circle,
    mood: random() * circle,
    delay: random() * 0.3,
    ring: u * (i % 2 ? 15 : 24),
    patches: coats[i % coats.length].map((p) => [...p, random() * circle]),
    joints: Array.from({ length: JOINTS + 1 }, () => ({ x: 0, y: 0, a: 0 })),
  }));

  /** Bend the body: a wave that grows from head to tail, plus the curve of the turn. */
  function pose(f) {
    const bend = clamp(f.turn * 0.55, -1, 1);
    const wave = 0.32 + Math.min(0.16, (f.speed / u) * 0.005);
    const ds = (REACH / JOINTS) * f.size;
    let x = 0;
    let y = 0;
    f.joints.forEach((j, i) => {
      const s = (i / JOINTS) * REACH;
      j.a = f.heading - bend * (s - PIVOT) + wave * (0.12 + s * s) * Math.sin(f.phase - s * 4.6);
      if (i) {
        x -= Math.cos(j.a) * ds;
        y -= Math.sin(j.a) * ds;
      }
      j.x = x;
      j.y = y;
    });
    const p = f.joints[Math.round((PIVOT / REACH) * JOINTS)];
    const dx = f.x - p.x;
    const dy = f.y - p.y;
    for (const j of f.joints) {
      j.x += dx;
      j.y += dy;
    }
  }

  /** The point at `s` along the body and `off` to its side, in body lengths. */
  function at(f, s, off = 0) {
    const k = clamp((s / REACH) * JOINTS, 0, JOINTS);
    const i = Math.min(JOINTS - 1, Math.floor(k));
    const p = f.joints[i];
    const q = f.joints[i + 1];
    const m = k - i;
    const a = p.a + (q.a - p.a) * m;
    return [
      p.x + (q.x - p.x) * m - Math.sin(a) * off * f.size,
      p.y + (q.y - p.y) * m + Math.cos(a) * off * f.size,
    ];
  }

  /** A soft closed shape around the points. */
  function soft(c, points) {
    const n = points.length;
    c.beginPath();
    for (let i = 0; i <= n; i++) {
      const [x, y] = points[i % n];
      const [nx, ny] = points[(i + 1) % n];
      if (i) c.quadraticCurveTo(x, y, (x + nx) / 2, (y + ny) / 2);
      else c.moveTo((x + nx) / 2, (y + ny) / 2);
    }
    c.closePath();
  }

  function body(c, f) {
    const points = [];
    for (let i = 0; i <= 20; i++) {
      const s = Math.pow(i / 20, 1.5);
      points.push(at(f, s, girth(s)));
    }
    for (let i = 20; i > 0; i--) {
      const s = Math.pow(i / 20, 1.5);
      points.push(at(f, s, -girth(s)));
    }
    soft(c, points);
  }

  function sideFin(c, f, s, side, length) {
    const paddle = 0.02 * Math.sin(f.phase * 0.55 + side * 0.7 + s * 5);
    const edge = girth(s) * 0.75;
    c.beginPath();
    c.moveTo(...at(f, s, side * edge));
    c.quadraticCurveTo(
      ...at(f, s - length * 0.1, side * (edge + length * 0.75)),
      ...at(f, s + length * 0.6 + paddle, side * (edge + length + paddle)),
    );
    c.quadraticCurveTo(...at(f, s + length * 1.15, side * (edge + length * 0.65)), ...at(f, s + length * 0.55, side * edge));
    c.closePath();
  }

  function tailFin(c, f) {
    const fan = 0.115 + 0.018 * Math.sin(f.phase * 0.5);
    c.beginPath();
    c.moveTo(...at(f, 0.93, 0.02));
    c.quadraticCurveTo(...at(f, 1.08, 0.045), ...at(f, 1.32, fan));
    c.quadraticCurveTo(...at(f, 1.27, fan * 0.35), ...at(f, 1.18, 0));
    c.quadraticCurveTo(...at(f, 1.27, -fan * 0.35), ...at(f, 1.32, -fan));
    c.quadraticCurveTo(...at(f, 1.08, -0.045), ...at(f, 0.93, -0.02));
    c.closePath();
  }

  function eachFin(c, f, paint) {
    tailFin(c, f);
    paint();
    for (const side of [-1, 1]) {
      sideFin(c, f, 0.25, side, 0.13);
      paint();
      sideFin(c, f, 0.58, side, 0.07);
      paint();
    }
  }

  function line(c, f, from, to, off = 0) {
    c.beginPath();
    for (let i = 0; i <= 10; i++) {
      const p = at(f, from + ((to - from) * i) / 10, off);
      i ? c.lineTo(...p) : c.moveTo(...p);
    }
    c.stroke();
  }

  function shadow(c, f) {
    c.save();
    c.translate(2.2 * u, 3.6 * u);
    c.fillStyle = `rgba(${tone.shadow}, 0.09)`;
    eachFin(c, f, () => c.fill());
    // Wide, faint edges make the shadow soft.
    c.strokeStyle = `rgba(${tone.shadow}, 0.06)`;
    c.lineJoin = "round";
    body(c, f);
    for (const edge of [2.2, 1.1]) {
      c.lineWidth = edge * u;
      c.stroke();
    }
    c.fillStyle = `rgba(${tone.shadow}, 0.17)`;
    c.fill();
    c.restore();
  }

  function fish(c, f) {
    const L = f.size;
    c.lineCap = "round";
    c.lineJoin = "round";

    c.fillStyle = `rgba(${tone.fin}, 0.52)`;
    c.strokeStyle = `rgba(${tone.fin}, 0.4)`;
    c.lineWidth = L * 0.005;
    eachFin(c, f, () => {
      c.fill();
      c.stroke();
    });
    // Fine rays in the tail.
    for (const ray of [-0.8, -0.45, 0.45, 0.8]) {
      c.beginPath();
      c.moveTo(...at(f, 0.98, ray * 0.015));
      c.quadraticCurveTo(...at(f, 1.1, ray * 0.045), ...at(f, 1.25, ray * 0.095));
      c.stroke();
    }

    c.save();
    body(c, f);
    c.fillStyle = tone.pale;
    c.fill();
    c.clip();
    for (const [s, off, long, wide, seed] of f.patches) {
      for (const inner of [false, true]) {
        const grow = inner ? 0.78 : 1;
        const points = [];
        for (let i = 0; i < 14; i++) {
          const a = (i / 14) * circle;
          const r = grow * (1 + 0.13 * Math.sin(a * 3 + seed) + 0.07 * Math.sin(a * 5 - seed));
          points.push(at(f, clamp(s + Math.cos(a) * long * r, 0, 1.1), off + Math.sin(a) * wide * r));
        }
        soft(c, points);
        c.globalAlpha = inner ? 0.42 : 1;
        c.fillStyle = inner ? tone.deep : tone.orange;
        c.fill();
      }
    }
    // Round the body: darker sides, a light back.
    c.strokeStyle = tone.shade;
    body(c, f);
    for (const [wide, alpha] of [[0.075, 0.24], [0.035, 0.34]]) {
      c.globalAlpha = alpha;
      c.lineWidth = L * wide;
      c.stroke();
    }
    c.strokeStyle = "#ffffff";
    for (const [wide, alpha] of [[0.06, 0.1], [0.025, 0.16]]) {
      c.globalAlpha = alpha;
      c.lineWidth = L * wide;
      line(c, f, 0.14, 0.82, -0.025);
    }
    c.restore();

    // The fin on the back leans with the wave.
    const lean = 0.035 * Math.sin(f.phase - 2.4);
    c.beginPath();
    c.moveTo(...at(f, 0.34));
    c.quadraticCurveTo(...at(f, 0.46, lean + 0.028), ...at(f, 0.7, lean));
    c.quadraticCurveTo(...at(f, 0.5, lean - 0.02), ...at(f, 0.34));
    c.closePath();
    c.fillStyle = `rgba(${tone.fin}, 0.6)`;
    c.fill();

    c.strokeStyle = tone.shade;
    c.lineWidth = L * 0.008;
    for (const side of [-1, 1]) {
      c.beginPath();
      c.moveTo(...at(f, 0.025, side * 0.035));
      c.quadraticCurveTo(...at(f, 0.01, side * 0.07), ...at(f, 0.05, side * 0.092));
      c.stroke();
      c.fillStyle = "#1d2630";
      c.beginPath();
      c.arc(...at(f, 0.085, side * 0.062), L * 0.012, 0, circle);
      c.fill();
    }
  }

  /** Give room to the others: a gentle push and a small turn, found at three places on each body. */
  function room(f) {
    let x = 0;
    let y = 0;
    const gap = u * 8;
    for (const other of koi) {
      if (other === f || Math.hypot(other.x - f.x, other.y - f.y) > u * 34) continue;
      for (const a of [0.06, 0.45, 0.9]) {
        const [ax, ay] = at(f, a);
        for (const b of [0.06, 0.45, 0.9]) {
          const [bx, by] = at(other, b);
          const d = Math.hypot(ax - bx, ay - by) || 1;
          if (d >= gap) continue;
          x += ((ax - bx) / d) * (1 - d / gap);
          y += ((ay - by) / d) * (1 - d / gap);
        }
      }
    }
    const size = Math.max(1, Math.hypot(x, y));
    return [x / size, y / size];
  }

  function swim(f, dt) {
    const { t, lure } = world;
    let turn;
    let speed;
    if (lure && t - lure.t > f.delay) {
      const dx = lure.x - f.x;
      const dy = lure.y - f.y;
      const d = Math.hypot(dx, dy);
      // Straight to the touch from far away, then along the ring around it.
      const around = (Math.PI / 2) * clamp(1 - (d - f.ring) / f.ring, 0, 1.5);
      const miss = wrap(Math.atan2(dy, dx) + around - f.heading);
      turn = clamp(miss * 3, -2.5, 2.5);
      speed = (u * 9 + Math.min(u * 26, Math.max(0, d - f.ring) * 0.9)) * (0.45 + 0.55 * Math.max(0, Math.cos(miss)));
    } else {
      turn = 0.26 * Math.sin(t * 0.31 + f.mood) + 0.16 * Math.sin(t * 0.53 + f.mood * 2.3);
      speed = f.pace * (1 + 0.2 * Math.sin(t * 0.4 + f.mood));
      // Turn back in a wide curve before the edge.
      const edge = Math.min(f.x, w - f.x, f.y, h - f.y);
      const near = clamp(1 - (edge - u * 6) / (u * 16), 0, 1);
      const home = wrap(Math.atan2(h / 2 - f.y, w / 2 - f.x) - f.heading);
      turn += near * clamp(home, -0.9, 0.9);
    }
    const [px, py] = room(f);
    turn += 0.7 * (Math.cos(f.heading) * py - Math.sin(f.heading) * px);

    f.turn += (turn - f.turn) * Math.min(1, dt * 4);
    f.speed += (speed - f.speed) * Math.min(1, dt * 2.2);
    f.driftX += (px * u * 9 - f.driftX) * Math.min(1, dt * 4);
    f.driftY += (py * u * 9 - f.driftY) * Math.min(1, dt * 4);
    f.heading += f.turn * dt;
    f.x += (Math.cos(f.heading) * f.speed + f.driftX) * dt;
    f.y += (Math.sin(f.heading) * f.speed + f.driftY) * dt;
    f.phase += dt * (2 + (f.speed / u) * 0.24);
  }

  koi.forEach(pose);

  return {
    z: 20,
    step(dt) {
      for (const f of koi) swim(f, dt);
      koi.forEach(pose);
    },
    draw(c) {
      for (const f of koi) shadow(c, f);
      for (const f of koi) fish(c, f);
    },
  };
};
