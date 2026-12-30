import React from "react";
import { Composition, registerRoot } from "remotion";
import { TESTFLIGHT_SECONDS, TestflightAd } from "./videos/testflight-no-mac/TestflightAd";

const frames = Math.round(TESTFLIGHT_SECONDS * 60);
registerRoot(() => (
  <>
    <Composition id="Testflight16x9" component={TestflightAd} durationInFrames={frames} fps={60} width={1920} height={1080} />
    <Composition id="Testflight1x1" component={TestflightAd} durationInFrames={frames} fps={60} width={1080} height={1080} />
  </>
));
