/**
 * Copy this file to `src/promo/<slug>.tsx` and point it at your own video.
 * Do not register promo videos in `src/Root.tsx`.
 */
import React from "react";
import { Composition, registerRoot } from "remotion";
import { CLOUD_IPHONE_SECONDS, CloudIphone } from "./videos/cloud-iphone/CloudIphone";

const frames = Math.round(CLOUD_IPHONE_SECONDS * 60);
registerRoot(() => (
  <>
    <Composition id="CloudIphone16x9" component={CloudIphone} durationInFrames={frames} fps={60} width={1920} height={1080} />
    <Composition id="CloudIphone1x1" component={CloudIphone} durationInFrames={frames} fps={60} width={1080} height={1080} />
  </>
));
