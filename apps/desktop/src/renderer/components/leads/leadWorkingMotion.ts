import { getActivityGlyphStrip, GLYPH_CELL_H, GLYPH_CELL_W, GLYPH_FRAMES } from "../ui/daexActivityGlyph";

export const FOOTER_AVATAR_SIZE = 28;
const CYCLE_MS = 23_500;
const STEP_MS = 1000 / 120;
const SPEED = 32; // CSS pixels per second along the outline
const TAU = Math.PI * 2;
const SUBDIVISIONS = 4;
const SPIN_IN = 9230;
const SPIN_OUT = 12350;
const RAMP_MS = 720;

type Point = [number, number];
const clamp = (x: number) => Math.max(0, Math.min(1, x));
function ease(x: number) {
  const u = clamp(x);
  return u * u * (3 - 2 * u);
}
const mix = (a: number, b: number, u: number) => a + (b - a) * u;
const distance = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1]);

// Take the ribbon and the first fully formed petal from the working strip.
// Its single M/L stroke has corresponding vertices in every cell. Undo the
// strip's rotation so the footer can run its own uninterrupted two turns.
function glyph(frame: number, angle: number): Point[] {
  const stroke = getActivityGlyphStrip("working")[frame].strokes[0];
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return Array.from(stroke.d.matchAll(/[ML]([0-9.-]+) ([0-9.-]+)/g), (match) => {
    const x = (Number(match[1]) - GLYPH_CELL_W * (frame + 0.5)) * 3.36;
    const y = (Number(match[2]) - GLYPH_CELL_H / 2 - 0.6) * 3.36;
    return [50 + x * cos - y * sin, 50 + x * sin + y * cos];
  });
}

// Extra samples keep the original curves of the avatar during the long holds.
function subdivide(vertices: Point[]): Point[] {
  return Array.from({ length: (vertices.length - 1) * SUBDIVISIONS + 1 }, (_, i) => {
    const j = Math.min(vertices.length - 2, Math.floor(i / SUBDIVISIONS));
    const u = i / SUBDIVISIONS - j;
    const a = vertices[j];
    const b = vertices[j + 1];
    return [mix(a[0], b[0], u) - 50, mix(a[1], b[1], u) - 50];
  });
}

// Match the avatar's seam and winding to the ribbon to avoid twisting the face.
function avatarOutline(edge: SVGPathElement, ribbon: Point[]): Point[] | null {
  const length = edge.getTotalLength();
  if (!Number.isFinite(length) || !length) return null;
  const count = (ribbon.length - 1) * SUBDIVISIONS;
  const points = Array.from({ length: count }, (_, i): Point => {
    const p = edge.getPointAtLength(length * i / count);
    return [p.x, p.y];
  });
  let best = Infinity, start = 0, direction = 1;
  for (const sign of [-1, 1]) {
    for (let k = 0; k < count; k++) {
      let score = 0;
      for (let i = 0; i < ribbon.length; i++) {
        const p = points[(k + sign * i * SUBDIVISIONS + count) % count];
        score += (p[0] - ribbon[i][0]) ** 2 + (p[1] - ribbon[i][1]) ** 2;
      }
      if (score < best) {
        best = score;
        start = k;
        direction = sign;
      }
    }
  }
  return Array.from({ length: count + 1 }, (_, i) => points[(start + direction * i + count) % count]);
}

// Integrate smoothstep on the two 720 ms ramps. The middle turns at 300°/s.
function rotation(t: number) {
  const ramp = (u: number) => u ** 3 * (1 - 0.5 * u);
  const rate = TAU / 1200;
  if (t < SPIN_IN + RAMP_MS) return rate * RAMP_MS * ramp(clamp((t - SPIN_IN) / RAMP_MS));
  if (t < SPIN_OUT - RAMP_MS) return rate * (t - SPIN_IN - RAMP_MS / 2);
  return 2 * TAU - rate * RAMP_MS * ramp(clamp((SPIN_OUT - t) / RAMP_MS));
}

export function createLeadMotion(edge: SVGPathElement) {
  const ribbon = glyph(0, 0);
  const petal = glyph(Math.round(GLYPH_FRAMES * 0.30), -TAU * ease(0.18 / 0.78));
  if (ribbon.length < 2 || ribbon.length !== petal.length) return null;
  const avatar = avatarOutline(edge, ribbon);
  return avatar ? createSampler(avatar, subdivide(ribbon), subdivide(petal)) : null;
}

// Fixed substeps keep the light on the same trajectory at different display
// refresh rates. Only the final sample is painted. Points live for one frame.
function createSampler(avatar: Point[], logo: Point[], spinner: Point[]) {
  const count = avatar.length - 1;
  const points = avatar.map(([x, y]): Point => [x, y]);
  const arc = new Float64Array(count + 1);
  const scale = FOOTER_AVATAR_SIZE / 100;
  let length = 0, closed = false;
  let lift = 0, stretch = 1, morph = 0, fade = 1;

  // Reuse the same buffers for substeps and for the final on-screen outline.
  function shape(t: number) {
    morph = ease((t - 5000) / 1100) * ease((15200 - t) / 1100);
    const spin = ease((t - SPIN_IN) / RAMP_MS) * ease((SPIN_OUT - t) / RAMP_MS);
    const angle = rotation(t);
    const cos = Math.cos(angle), sin = Math.sin(angle);
    fade = ease((CYCLE_MS - t) / 650);
    const breath = (0.5 - 0.5 * Math.cos(t * Math.PI / 1290)) * fade * (1 - morph);
    stretch = 1 + 0.035 * breath;
    lift = -1.95 * breath;
    const blend = ease((morph - 0.06) / 0.94);
    for (let i = 0; i <= count; i++) {
      let [x, y] = avatar[i];
      if (blend > 0) {
        const dx = mix(logo[i][0], spinner[i][0], spin);
        const dy = mix(logo[i][1], spinner[i][1], spin);
        x = mix(x, 50 + dx * cos - dy * sin, blend);
        y = mix(y, 50 + dx * sin + dy * cos, blend);
      }
      points[i][0] = x * scale;
      points[i][1] = (85 + (y - 85) * stretch) * scale + lift;
      if (i) arc[i] = arc[i - 1] + distance(points[i - 1], points[i]);
    }
    length = arc[count];
    closed = distance(points[0], points[count]) < 0.005;
  }

  function indexAt(s: number) {
    let lo = 0, hi = count;
    while (hi > lo + 1) {
      const mid = (lo + hi) >> 1;
      if (arc[mid] <= s) lo = mid;
      else hi = mid;
    }
    return lo + clamp((s - arc[lo]) / (arc[hi] - arc[lo] || 1));
  }

  function locate(s: number): Point {
    const u = indexAt(s);
    const j = Math.min(count - 1, Math.floor(u));
    return [mix(points[j][0], points[j + 1][0], u - j), mix(points[j][1], points[j + 1][1], u - j)];
  }
  const wrap = (s: number) => ((s % length) + length) % length;
  shape(0);
  const initial = 0.842;
  let index = indexAt(initial * length);
  let position = locate(initial * length);
  let step = 0;

  // Carry the same point through deformation, then move forward by the
  // remaining distance after accounting for motion of the outline itself.
  function advance(t: number, dt: number) {
    shape(t);
    const i = Math.min(count - 1, Math.floor(index));
    const s = mix(arc[i], arc[i + 1], index - i);
    if (t >= SPIN_IN + RAMP_MS && t <= SPIN_OUT - RAMP_MS) return s;
    const [x, y] = locate(s);
    const a = locate(closed ? wrap(s - 0.13) : s - 0.13);
    const b = locate(closed ? wrap(s + 0.13) : s + 0.13);
    const d = distance(a, b) || 1;
    const dx = x - position[0], dy = y - position[1];
    const along = ((b[0] - a[0]) * dx + (b[1] - a[1]) * dy) / d;
    const normal = ((b[0] - a[0]) * dy - (b[1] - a[1]) * dx) / d;
    const forward = Math.sqrt(Math.max(0, (dt * SPEED / 1000) ** 2 - normal ** 2));
    return wrap(s + Math.max(0, forward - along));
  }

  return (elapsed: number) => {
    const t = elapsed % CYCLE_MS;
    if (t < step * STEP_MS) {
      shape(0);
      index = indexAt(initial * length);
      position = locate(initial * length);
      step = 0;
    }
    while ((step + 1) * STEP_MS <= t) {
      const s = advance(++step * STEP_MS, STEP_MS);
      index = indexAt(s);
      position = locate(s);
    }
    const s = advance(t, t - step * STEP_MS);
    // Finish fading out before either tip starts to rotate. Keep every
    // highlight hidden until the ribbon has completely re-formed.
    const light = ease((SPIN_IN - 110 - t) / 400) + ease((t - SPIN_OUT - 100) / 400);
    const opacity = 0.1 + ease(morph / 0.35) * (0.78 - 0.33 * ease((morph - 0.55) / 0.45));
    return {
      points, lift, stretch, morph, light,
      fade: elapsed < CYCLE_MS ? fade : fade * ease(t / 650),
      faceOpacity: 1 - ease(morph / 0.59),
      strokeOpacity: 1 - light * (1 - opacity),
      // Each end of the light band wraps independently across the open tips.
      highlight: (offset: number) => locate(wrap(s + offset)),
    };
  };
}
