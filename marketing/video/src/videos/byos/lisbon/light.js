const STOPS = [
  {
    hour: 5.0,
    sky: ["#070d1f", "#101e3d", "#1d3158"],
    river: ["#142445", "#091229"],
    hills: ["#182747", "#121f3a"],
    tint: [0.27, 0.31, 0.48],
    sunColor: "#3d2846",
    sunGlow: "#261b3a",
    cloud: "#18274a",
    degrees: 17,
  },
  {
    hour: 5.7,
    sky: ["#131e42", "#2e3966", "#6b4f78"],
    river: ["#3c446b", "#182447"],
    hills: ["#333a5c", "#262e4d"],
    tint: [0.42, 0.43, 0.58],
    sunColor: "#c45b52",
    sunGlow: "#a8444a",
    cloud: "#5a5078",
    degrees: 17,
  },
  {
    hour: 6.5,
    sky: ["#2d4a8a", "#c96e7a", "#ffb678"],
    river: ["#d9937a", "#4a5d8a"],
    hills: ["#8f7282", "#656375"],
    tint: [0.88, 0.74, 0.68],
    sunColor: "#ffab6b",
    sunGlow: "#ff874d",
    cloud: "#ffd0b0",
    degrees: 18,
  },
  {
    hour: 9.0,
    sky: ["#267be6", "#74bbfa", "#d9effc"],
    river: ["#68b9eb", "#2472b8"],
    hills: ["#96c5e3", "#76b0a3"],
    tint: [0.98, 0.97, 0.96],
    sunColor: "#fff1be",
    sunGlow: "#ffe699",
    cloud: "#fffdf9",
    degrees: 21,
  },
  {
    hour: 13.0,
    sky: ["#1f7ff0", "#63b4fb", "#cdeaff"],
    river: ["#5bb4ea", "#1e6fb8"],
    hills: ["#8fc3e6", "#6fae9f"],
    tint: [1, 1, 1],
    sunColor: "#fff6cf",
    sunGlow: "#fff1b0",
    cloud: "#ffffff",
    degrees: 24,
  },
  {
    hour: 15.8,
    sky: ["#247be6", "#6eb2f2", "#dfeaf2"],
    river: ["#62b0e0", "#226db0"],
    hills: ["#94bfd9", "#74a896"],
    tint: [1, 0.98, 0.94],
    sunColor: "#fff0b8",
    sunGlow: "#ffe08c",
    cloud: "#fffbf2",
    degrees: 24,
  },
  {
    hour: 17.5,
    sky: ["#2c6ec7", "#8ca8d6", "#ffd596"],
    river: ["#cfa988", "#356699"],
    hills: ["#9e9cb0", "#7c8d80"],
    tint: [1, 0.87, 0.70],
    sunColor: "#ffe08a",
    sunGlow: "#ffbe55",
    cloud: "#ffedd0",
    degrees: 22,
  },
  {
    hour: 18.6,
    sky: ["#364d9c", "#c97a82", "#ffa861"],
    river: ["#e09169", "#424f82"],
    hills: ["#8c6b7d", "#635a6e"],
    tint: [0.96, 0.73, 0.58],
    sunColor: "#ffae52",
    sunGlow: "#ff7b33",
    cloud: "#ffbe91",
    degrees: 21,
  },
  {
    hour: 19.3,
    sky: ["#41296b", "#c9537b", "#ff8b42"],
    river: ["#d96b62", "#3a2e63"],
    hills: ["#6b456b", "#4c3657"],
    tint: [0.86, 0.56, 0.52],
    sunColor: "#ff7f3d",
    sunGlow: "#ff522e",
    cloud: "#ff8e70",
    degrees: 20,
  },
  {
    hour: 19.8,
    sky: ["#261f59", "#783c6e", "#cf5d59"],
    river: ["#8f4c63", "#23224d"],
    hills: ["#423059", "#2e2647"],
    tint: [0.62, 0.47, 0.58],
    sunColor: "#e64e39",
    sunGlow: "#cc3f3b",
    cloud: "#8a5472",
    degrees: 19,
  },
  {
    hour: 20.2,
    sky: ["#111c45", "#25376e", "#594b7a"],
    river: ["#334170", "#141f45"],
    hills: ["#252e54", "#1b2445"],
    tint: [0.42, 0.44, 0.62],
    sunColor: "#9c3548",
    sunGlow: "#7a2c44",
    cloud: "#3a406b",
    degrees: 19,
  },
  {
    hour: 21.5,
    sky: ["#070d1f", "#101e3d", "#1d3158"],
    river: ["#142445", "#091229"],
    hills: ["#182747", "#121f3a"],
    tint: [0.27, 0.31, 0.48],
    sunColor: "#3d2846",
    sunGlow: "#261b3a",
    cloud: "#18274a",
    degrees: 17,
  },
];

const SUNSET_DENOM = 1 - Math.cos((6.8 / 24) * Math.PI * 2);

const mix = (a, b, t) => a + (b - a) * t;

function smoothstep(a, b, x) {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

function hexToRgb(hex) {
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
}

function rgbToHex(rgb) {
  return "#" + rgb.map((c) => Math.max(0, Math.min(255, Math.round(c))).toString(16).padStart(2, "0")).join("");
}

function mixHex(a, b, t) {
  const ca = hexToRgb(a);
  const cb = hexToRgb(b);
  return rgbToHex([mix(ca[0], cb[0], t), mix(ca[1], cb[1], t), mix(ca[2], cb[2], t)]);
}

function findSegment(h) {
  const first = STOPS[0];
  const last = STOPS[STOPS.length - 1];
  if (h < first.hour || h >= last.hour) {
    const span = first.hour + 24 - last.hour;
    const offset = h >= last.hour ? h - last.hour : h + 24 - last.hour;
    return [last, first, offset / span];
  }
  for (let i = 0; i < STOPS.length - 1; i++) {
    const a = STOPS[i];
    const b = STOPS[i + 1];
    if (h >= a.hour && h <= b.hour) {
      return [a, b, (h - a.hour) / (b.hour - a.hour)];
    }
  }
  return [last, first, 0];
}

function sunPosition(h) {
  const angle = ((h - 13) / 24) * Math.PI * 2;
  const x = 0.79 - 0.09 * Math.sin(angle) - 0.02 * (1 - Math.cos(angle));
  const drop = Math.max(0, (1 - Math.cos(angle)) / SUNSET_DENOM);
  const y = 0.17 + 0.68 * Math.pow(drop, 1.8);
  return { x, y };
}

function windowsLevel(h) {
  if (h <= 5.5 || h >= 20.5) return 1;
  if (h < 7.0) return 1 - smoothstep(5.5, 7.0, h);
  if (h > 18.8) return smoothstep(18.8, 20.5, h);
  return 0;
}

function weatherLabel(h) {
  if (h >= 20.6 || h < 6.0) return "Clear night";
  if (h >= 18.6) return "Sunset";
  return "Sunny";
}

/** The light over the city: the colours of the sky and the river, and the tint on everything below. */
export function lightAt(hour) {
  const h = ((hour % 24) + 24) % 24;
  const [a, b, t] = findSegment(h);
  const pos = sunPosition(h);
  return {
    sky: a.sky.map((c, i) => mixHex(c, b.sky[i], t)),
    river: a.river.map((c, i) => mixHex(c, b.river[i], t)),
    hills: a.hills.map((c, i) => mixHex(c, b.hills[i], t)),
    tint: a.tint.map((v, i) => mix(v, b.tint[i], t)),
    windows: windowsLevel(h),
    sun: {
      x: pos.x,
      y: pos.y,
      color: mixHex(a.sunColor, b.sunColor, t),
      glow: mixHex(a.sunGlow, b.sunGlow, t),
    },
    cloud: mixHex(a.cloud, b.cloud, t),
    label: weatherLabel(h),
    degrees: Math.round(mix(a.degrees, b.degrees, t)),
  };
}
