import React from "react";
import { Composition, registerRoot } from "remotion";
import { BYOS_SECONDS, ByosAd } from "./videos/ByosAd";

/** The "bring your own AI plan" video on its own: it needs none of the launch ad's captures. */
const frames = Math.round(BYOS_SECONDS * 60);
registerRoot(() => (
  <>
    <Composition id="Byos16x9" component={ByosAd} durationInFrames={frames} fps={60} width={1920} height={1080} />
    <Composition id="Byos1x1" component={ByosAd} durationInFrames={frames} fps={60} width={1080} height={1080} />
  </>
));
