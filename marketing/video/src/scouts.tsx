import React from "react";
import { Composition, registerRoot } from "remotion";
import { SCOUTS_SECONDS, ScoutsAd } from "./videos/ScoutsAd";

/** The Scouts video on its own: it needs none of the launch ad's captures. */
const frames = Math.round(SCOUTS_SECONDS * 60);
registerRoot(() => (
  <>
    <Composition id="Scouts16x9" component={ScoutsAd} durationInFrames={frames} fps={60} width={1920} height={1080} />
    <Composition id="Scouts1x1" component={ScoutsAd} durationInFrames={frames} fps={60} width={1080} height={1080} />
  </>
));
