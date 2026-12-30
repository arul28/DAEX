// The empty planet, and the order in which the layers go on it.

/** Everything a layer needs. `t` is seconds; the planet turns slowly. */
export function view(w, h, t) {
  const r = Math.min(w, h) * 0.27;
  const cx = w / 2;
  const cy = h * 0.53;
  const spin = t * 0.1;
  return {
    w, h, t, r, cx, cy, spin,
    /** A point `up` above the ground. `a` is an angle on the planet, in radians. `turn` stands a thing upright there. */
    ground(a, up = 0) {
      const b = a + spin;
      return { x: cx + Math.sin(b) * (r + up), y: cy - Math.cos(b) * (r + up), turn: b };
    },
  };
}

/** A soft uneven shape. `seed` picks its outline. */
function blob(c, x, y, size, seed, color) {
  const n = 9;
  const point = (i) => {
    const a = (i / n) * Math.PI * 2;
    const d = size * (0.8 + 0.2 * Math.sin(i * 2.4 + seed * 1.9) + 0.08 * Math.cos(i * 4.1 + seed));
    return [x + Math.cos(a) * d * 1.18, y + Math.sin(a) * d * 0.82];
  };
  c.beginPath();
  for (let i = 0; i <= n; i += 1) {
    const [px, py] = point(i % n);
    const [qx, qy] = point((i + 1) % n);
    if (i === 0) c.moveTo((px + qx) / 2, (py + qy) / 2);
    else c.quadraticCurveTo(px, py, (px + qx) / 2, (py + qy) / 2);
  }
  c.closePath();
  c.fillStyle = color;
  c.fill();
}

export function drawPlanet(c, v) {
  const { cx, cy, r } = v;
  c.save();
  c.beginPath();
  c.arc(cx, cy, r, 0, Math.PI * 2);
  const g = c.createRadialGradient(cx - r * 0.35, cy - r * 0.45, r * 0.1, cx, cy, r * 1.05);
  g.addColorStop(0, "#a9ee9c");
  g.addColorStop(0.55, "#5fcb82");
  g.addColorStop(1, "#2b9a74");
  c.fillStyle = g;
  c.fill();
  c.clip();
  c.translate(cx, cy);
  c.rotate(v.spin);
  // Lakes and meadows, fixed to the ground.
  const water = (x, y, size, seed) => { blob(c, x * r, y * r, size * r * 1.12, seed, "#d8f7b0"); blob(c, x * r, y * r, size * r, seed, "#4fb4f0"); blob(c, x * r - size * r * 0.12, y * r - size * r * 0.14, size * r * 0.62, seed + 2, "#7fd0fb"); };
  const meadow = (x, y, size, seed) => { blob(c, x * r, y * r, size * r, seed, "#8fe08c"); blob(c, x * r - size * r * 0.1, y * r - size * r * 0.12, size * r * 0.6, seed + 1, "#b6f09b"); };
  meadow(0.34, -0.5, 0.3, 3);
  meadow(-0.36, 0.56, 0.32, 5);
  meadow(0.72, 0.02, 0.2, 1);
  water(-0.36, -0.22, 0.34, 0);
  water(0.36, 0.38, 0.36, 4);
  water(-0.86, 0.3, 0.2, 2);
  c.restore();
  // One soft shade on the side away from the light. It does not turn.
  c.save();
  c.beginPath();
  c.arc(cx, cy, r, 0, Math.PI * 2);
  c.clip();
  const s = c.createRadialGradient(cx - r * 0.4, cy - r * 0.5, r * 0.6, cx - r * 0.1, cy - r * 0.1, r * 1.35);
  s.addColorStop(0, "rgba(16,40,90,0)");
  s.addColorStop(1, "rgba(14,44,110,0.42)");
  c.fillStyle = s;
  c.fillRect(cx - r, cy - r, r * 2, r * 2);
  c.restore();
}

export function drawWorld(c, w, h, t, layers) {
  const v = view(w, h, t);
  const sky = c.createLinearGradient(0, 0, 0, h);
  sky.addColorStop(0, "#bfd6ff");
  sky.addColorStop(1, "#fbe6f3");
  c.fillStyle = sky;
  c.fillRect(0, 0, w, h);
  const order = [...layers].sort((a, b) => a.z - b.z);
  for (const layer of order) if (layer.z < 0) paint(c, v, layer);
  drawPlanet(c, v);
  for (const layer of order) if (layer.z >= 0) paint(c, v, layer);
}

function paint(c, v, layer) {
  c.save();
  layer.draw(c, v);
  c.restore();
}
