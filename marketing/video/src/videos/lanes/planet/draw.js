// Draws the merged planet for the video, from the code of the six agents. The files in this
// folder and in `layers/` are theirs; only this file is written for the video.
import { drawPlanet, view } from "./world.js";
import * as balloons from "./layers/balloons.js";
import * as clouds from "./layers/clouds.js";
import * as forest from "./layers/forest.js";
import * as night from "./layers/night-sky.js";
import * as rocket from "./layers/rocket.js";
import * as town from "./layers/town.js";

const LAYERS = { balloons, clouds, forest, "night-sky": night, rocket, town };

/** The planet's own view, with a size and a place that leave room for the headline. */
export function planetView(w, h, t, r, cy) {
  const v = view(w, h, t);
  const cx = w / 2;
  return {
    ...v, r, cx, cy,
    ground(a, up = 0) {
      const b = a + v.spin;
      return { x: cx + Math.sin(b) * (r + up), y: cy - Math.cos(b) * (r + up), turn: b };
    },
  };
}

let spare = null;
/** `parts`: how far each layer is merged, 0 to 1 (a spring can pass 1). A layer grows out of the planet. */
export function drawMerged(c, v, parts) {
  const order = Object.entries(LAYERS).filter(([name]) => (parts[name] ?? 0) > 0).sort((a, b) => a[1].z - b[1].z);
  const paint = ([name, layer]) => {
    const p = parts[name];
    if (p === 1) {
      c.save();
      layer.draw(c, v);
      c.restore();
      return;
    }
    spare ??= document.createElement("canvas");
    spare.width = v.w;
    spare.height = v.h;
    const s = spare.getContext("2d");
    // The sky fills the frame, so it only fades in.
    const k = layer.z < 0 ? 1 : 0.72 + 0.28 * p;
    s.translate(v.cx, v.cy);
    s.scale(k, k);
    s.translate(-v.cx, -v.cy);
    layer.draw(s, v);
    c.save();
    c.globalAlpha = Math.min(1, p * 2.4);
    c.drawImage(spare, 0, 0);
    c.restore();
  };
  c.clearRect(0, 0, v.w, v.h);
  for (const l of order) if (l[1].z < 0) paint(l);
  drawPlanet(c, v);
  for (const l of order) if (l[1].z >= 0) paint(l);
}
