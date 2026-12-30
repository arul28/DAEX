import React from "react";
import { Composition, registerRoot } from "remotion";
import { IOS_NO_MAC_SECONDS, IosNoMacAd } from "./videos/IosNoMacAd";

/** The iOS video on its own: it needs none of the launch ad's captures. */
const frames = Math.round(IOS_NO_MAC_SECONDS * 60);
registerRoot(() => (
  <>
    <Composition id="IosNoMac16x9" component={IosNoMacAd} durationInFrames={frames} fps={60} width={1920} height={1080} />
    <Composition id="IosNoMac1x1" component={IosNoMacAd} durationInFrames={frames} fps={60} width={1080} height={1080} />
  </>
));
