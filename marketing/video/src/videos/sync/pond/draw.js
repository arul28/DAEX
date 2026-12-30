import { createWorld } from "./world.js";
import fireflies from "./layers/fireflies.js";
import koi from "./layers/koi.js";
import lanterns from "./layers/lanterns.js";
import lilyPads from "./layers/lily-pads.js";
import lotus from "./layers/lotus.js";

export const POND = { w: 1600, h: 900 };
let live = null;
let done = 0;

/** The pond after `steps` steps of 1/60 s. `taps`: `{ step, x, y }`, with `x` and `y` from 0 to 1. A tab that draws the frames in order only adds steps. */
export function pondAt(steps, taps) {
  if (!live || done > steps) {
    live = createWorld(POND.w, POND.h, [fireflies, koi, lanterns, lilyPads, lotus]);
    done = 0;
  }
  while (done < steps) {
    for (const tap of taps) if (tap.step === done) live.tap(tap.x * POND.w, tap.y * POND.h);
    live.step();
    done++;
  }
  return live;
}
