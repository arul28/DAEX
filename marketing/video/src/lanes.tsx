import React from "react";
import { Composition, registerRoot } from "remotion";
import { PARALLEL_LANES_SECONDS, ParallelLanesAd } from "./videos/ParallelLanesAd";

/** The parallel lanes video on its own: it needs none of the launch ad's captures. */
const frames = Math.round(PARALLEL_LANES_SECONDS * 60);
registerRoot(() => (
  <>
    <Composition id="ParallelLanes16x9" component={ParallelLanesAd} durationInFrames={frames} fps={60} width={1920} height={1080} />
    <Composition id="ParallelLanes1x1" component={ParallelLanesAd} durationInFrames={frames} fps={60} width={1080} height={1080} />
  </>
));
