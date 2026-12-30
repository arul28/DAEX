import React from "react";
import { Composition, registerRoot } from "remotion";
import { CLOUD_LINUX_SECONDS, CloudLinuxAd } from "./videos/CloudLinuxAd";

/** The Linux video on its own: it needs none of the launch ad's captures. */
const frames = Math.round(CLOUD_LINUX_SECONDS * 60);
registerRoot(() => (
  <>
    <Composition id="CloudLinux16x9" component={CloudLinuxAd} durationInFrames={frames} fps={60} width={1920} height={1080} />
    <Composition id="CloudLinux1x1" component={CloudLinuxAd} durationInFrames={frames} fps={60} width={1080} height={1080} />
  </>
));
