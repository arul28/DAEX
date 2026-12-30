import { palette } from "../palette.js";

export const z = -20;

function hash(n) {
  const x = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
  return x - Math.floor(x);
}

function drawSparkle(c, x, y, size, color, alpha) {
  c.save();
  c.globalAlpha = alpha;
  c.fillStyle = color;
  c.beginPath();
  const inner = size * 0.28;
  for (let i = 0; i < 8; i += 1) {
    const a = (i * Math.PI) / 4;
    const rad = i % 2 === 0 ? size : inner;
    const px = x + Math.cos(a) * rad;
    const py = y + Math.sin(a) * rad;
    if (i === 0) c.moveTo(px, py);
    else c.lineTo(px, py);
  }
  c.closePath();
  c.fill();
  c.restore();
}

function drawBackground(c, v) {
  const { w, h, cx, cy, r } = v;
  const sky = c.createLinearGradient(0, 0, 0, h);
  sky.addColorStop(0, palette.night[0]);
  sky.addColorStop(0.55, palette.night[1]);
  sky.addColorStop(1, palette.night[2]);
  c.fillStyle = sky;
  c.fillRect(0, 0, w, h);

  // Soft nebula glows for depth.
  const nebulae = [
    { x: -1.1, y: 0.9, rad: 1.5, color: "rgba(92, 66, 178, 0.22)" },
    { x: 1.35, y: -0.85, rad: 1.4, color: "rgba(62, 108, 198, 0.18)" },
  ];
  for (const n of nebulae) {
    const nx = cx + n.x * r;
    const ny = cy + n.y * r;
    const nr = n.rad * r;
    const g = c.createRadialGradient(nx, ny, 0, nx, ny, nr);
    g.addColorStop(0, n.color);
    g.addColorStop(1, "rgba(29, 21, 82, 0)");
    c.fillStyle = g;
    c.beginPath();
    c.arc(nx, ny, nr, 0, Math.PI * 2);
    c.fill();
  }

  // Gentle atmospheric halo behind the planet.
  const haloR = r * 1.65;
  const halo = c.createRadialGradient(cx, cy, r * 0.85, cx, cy, haloR);
  halo.addColorStop(0, "rgba(116, 152, 255, 0.22)");
  halo.addColorStop(0.55, "rgba(74, 62, 168, 0.1)");
  halo.addColorStop(1, "rgba(29, 21, 82, 0)");
  c.fillStyle = halo;
  c.beginPath();
  c.arc(cx, cy, haloR, 0, Math.PI * 2);
  c.fill();
}

function drawStars(c, v) {
  const { w, h, r, t } = v;
  const starTints = [palette.star, palette.star, palette.star, "#dce8ff", "#ffe5ee"];
  const count = 96;

  for (let i = 0; i < count; i += 1) {
    const sx = hash(i * 3 + 1) * w;
    const sy = hash(i * 3 + 2) * h;
    const kind = hash(i * 3 + 3);
    const phase = hash(i * 5 + 7) * Math.PI * 2;
    const speed = 1.1 + hash(i * 5 + 11) * 1.9;
    const twinkle = 0.52 + 0.48 * Math.sin(t * speed + phase);
    const color = starTints[i % starTints.length];

    if (kind > 0.84) {
      const size = (0.022 + hash(i * 7 + 2) * 0.018) * r * (0.85 + 0.25 * twinkle);
      const glow = c.createRadialGradient(sx, sy, 0, sx, sy, size * 2.2);
      glow.addColorStop(0, "rgba(255, 244, 201, 0.35)");
      glow.addColorStop(1, "rgba(255, 244, 201, 0)");
      c.save();
      c.globalAlpha = twinkle;
      c.fillStyle = glow;
      c.beginPath();
      c.arc(sx, sy, size * 2.2, 0, Math.PI * 2);
      c.fill();
      c.restore();
      drawSparkle(c, sx, sy, size, color, 0.45 + 0.55 * twinkle);
    } else {
      const rad = (0.006 + hash(i * 7 + 5) * 0.011) * r;
      c.save();
      c.globalAlpha = 0.3 + 0.65 * twinkle;
      c.fillStyle = color;
      c.beginPath();
      c.arc(sx, sy, rad, 0, Math.PI * 2);
      c.fill();
      c.restore();
    }
  }
}

function drawMoon(c, v) {
  const { cx, cy, r, t } = v;
  const bobX = Math.sin(t * 0.35) * 0.025;
  const bobY = Math.cos(t * 0.45) * 0.035;
  const mx = cx + (-1.25 + bobX) * r;
  const my = cy + (-1.2 + bobY) * r;
  const mr = r * 0.31;

  // Soft breathing outer glow.
  const pulse = 1 + 0.04 * Math.sin(t * 0.9);
  const glowR = mr * 2.9 * pulse;
  const glow = c.createRadialGradient(mx, my, mr * 0.65, mx, my, glowR);
  glow.addColorStop(0, "rgba(255, 246, 218, 0.34)");
  glow.addColorStop(0.45, "rgba(255, 244, 201, 0.12)");
  glow.addColorStop(1, "rgba(255, 244, 201, 0)");
  c.fillStyle = glow;
  c.beginPath();
  c.arc(mx, my, glowR, 0, Math.PI * 2);
  c.fill();

  // Moon sphere with lit upper-left and shaded lower-right.
  c.save();
  c.beginPath();
  c.arc(mx, my, mr, 0, Math.PI * 2);
  const body = c.createRadialGradient(
    mx - mr * 0.32,
    my - mr * 0.34,
    mr * 0.1,
    mx,
    my,
    mr * 1.08,
  );
  body.addColorStop(0, palette.moon[0]);
  body.addColorStop(0.62, palette.moon[1]);
  body.addColorStop(1, "#cfb582");
  c.fillStyle = body;
  c.fill();
  c.clip();

  // Softly sculpted craters.
  const craters = [
    { x: -0.28, y: -0.18, rad: 0.21 },
    { x: 0.24, y: -0.32, rad: 0.14 },
    { x: 0.16, y: 0.22, rad: 0.25 },
    { x: -0.36, y: 0.34, rad: 0.13 },
    { x: -0.02, y: -0.48, rad: 0.1 },
    { x: 0.52, y: -0.02, rad: 0.12 },
  ];
  for (const cr of craters) {
    const crx = mx + cr.x * mr;
    const cry = my + cr.y * mr;
    const crr = cr.rad * mr;

    // Subtle lit rim on the lower-right of the crater depression.
    c.fillStyle = "rgba(255, 250, 232, 0.45)";
    c.beginPath();
    c.arc(crx + crr * 0.12, cry + crr * 0.12, crr, 0, Math.PI * 2);
    c.fill();

    // Shaded crater bowl.
    c.fillStyle = "rgba(186, 158, 108, 0.42)";
    c.beginPath();
    c.arc(crx, cry, crr, 0, Math.PI * 2);
    c.fill();

    // Inner softer shadow on the upper-left inside the crater.
    c.fillStyle = "rgba(156, 128, 86, 0.22)";
    c.beginPath();
    c.arc(crx - crr * 0.16, cry - crr * 0.16, crr * 0.72, 0, Math.PI * 2);
    c.fill();
  }

  // Soft ambient night shadow along the shaded right side.
  const shade = c.createRadialGradient(
    mx - mr * 0.42,
    my - mr * 0.42,
    mr * 0.55,
    mx - mr * 0.1,
    my - mr * 0.1,
    mr * 1.35,
  );
  shade.addColorStop(0, "rgba(29, 21, 82, 0)");
  shade.addColorStop(1, "rgba(29, 21, 82, 0.26)");
  c.fillStyle = shade;
  c.fillRect(mx - mr, my - mr, mr * 2, mr * 2);

  // Soft rim highlight on the lit upper-left.
  const rim = c.createRadialGradient(
    mx - mr * 0.48,
    my - mr * 0.48,
    0,
    mx - mr * 0.48,
    my - mr * 0.48,
    mr * 0.7,
  );
  rim.addColorStop(0, "rgba(255, 255, 245, 0.55)");
  rim.addColorStop(1, "rgba(255, 255, 245, 0)");
  c.fillStyle = rim;
  c.fillRect(mx - mr, my - mr, mr * 2, mr * 2);

  c.restore();
}

function drawShootingStar(c, v) {
  const { cx, cy, r, t } = v;
  const cycle = 7.2;
  const duration = 1.05;
  const localT = ((t % cycle) + cycle) % cycle;
  if (localT > duration) return;

  const id = Math.floor(t / cycle);
  const paths = [
    { x0: 1.55, y0: -1.65, dx: -1.45, dy: 0.72 },
    { x0: 0.45, y0: -1.85, dx: 1.35, dy: 0.68 },
    { x0: -0.25, y0: -1.75, dx: -1.35, dy: 0.8 },
    { x0: 1.7, y0: -0.95, dx: -1.4, dy: 0.62 },
  ];
  const path = paths[((id % paths.length) + paths.length) % paths.length];

  const u = localT / duration;
  const ease = 1 - Math.pow(1 - u, 2.2);
  const alpha = Math.sin(u * Math.PI);

  const headX = cx + (path.x0 + path.dx * ease) * r;
  const headY = cy + (path.y0 + path.dy * ease) * r;
  const tailFrac = Math.max(0, ease - 0.34);
  const tailX = cx + (path.x0 + path.dx * tailFrac) * r;
  const tailY = cy + (path.y0 + path.dy * tailFrac) * r;

  c.save();
  c.globalAlpha = alpha;

  const trail = c.createLinearGradient(tailX, tailY, headX, headY);
  trail.addColorStop(0, "rgba(255, 244, 201, 0)");
  trail.addColorStop(0.65, "rgba(255, 244, 201, 0.55)");
  trail.addColorStop(1, palette.star);

  c.strokeStyle = trail;
  c.lineWidth = r * 0.022;
  c.lineCap = "round";
  c.beginPath();
  c.moveTo(tailX, tailY);
  c.lineTo(headX, headY);
  c.stroke();

  const headGlow = c.createRadialGradient(headX, headY, 0, headX, headY, r * 0.09);
  headGlow.addColorStop(0, "rgba(255, 252, 235, 0.95)");
  headGlow.addColorStop(0.45, "rgba(255, 244, 201, 0.35)");
  headGlow.addColorStop(1, "rgba(255, 244, 201, 0)");
  c.fillStyle = headGlow;
  c.beginPath();
  c.arc(headX, headY, r * 0.09, 0, Math.PI * 2);
  c.fill();

  drawSparkle(c, headX, headY, r * 0.048, "#fffdf2", alpha);
  c.restore();
}

export function draw(c, v) {
  drawBackground(c, v);
  drawStars(c, v);
  drawShootingStar(c, v);
  drawMoon(c, v);
}
