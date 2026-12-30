import React from "react";
import { Composition, registerRoot } from "remotion";
import { KIT_TEST_SECONDS, KitTest } from "./videos/kit-test/KitTest";

const frames = Math.round(KIT_TEST_SECONDS * 60);
registerRoot(() => (
  <>
    <Composition id="KitTest16x9" component={KitTest} durationInFrames={frames} fps={60} width={1920} height={1080} />
    <Composition id="KitTest1x1" component={KitTest} durationInFrames={frames} fps={60} width={1080} height={1080} />
  </>
));
