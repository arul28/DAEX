import React from "react";
import { Composition, registerRoot } from "remotion";
import { IOS_SYNC_SECONDS, IosSyncAd } from "./videos/IosSyncAd";

/** The iPhone video on its own: it needs none of the launch ad's captures. */
const frames = Math.round(IOS_SYNC_SECONDS * 60);
registerRoot(() => (
  <>
    <Composition id="IosSync16x9" component={IosSyncAd} durationInFrames={frames} fps={60} width={1920} height={1080} />
    <Composition id="IosSync1x1" component={IosSyncAd} durationInFrames={frames} fps={60} width={1080} height={1080} />
  </>
));
