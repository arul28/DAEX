import React from "react";
import { Composition, registerRoot } from "remotion";
import { UPSTREAM_SECONDS, UpstreamAd } from "./videos/UpstreamAd";

/** The Upstream video on its own: it needs none of the launch ad's captures. */
const frames = Math.round(UPSTREAM_SECONDS * 60);
registerRoot(() => (
  <>
    <Composition id="Upstream16x9" component={UpstreamAd} durationInFrames={frames} fps={60} width={1920} height={1080} />
    <Composition id="Upstream1x1" component={UpstreamAd} durationInFrames={frames} fps={60} width={1080} height={1080} />
  </>
));
