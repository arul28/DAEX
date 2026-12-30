/**
 * Copy this file to `src/promo/<slug>.tsx` and point it at your own video.
 * Do not register promo videos in `src/Root.tsx`.
 */
import React from "react";
import { Composition, registerRoot } from "remotion";
import { KIT_TEST_SECONDS, KitTest } from "./videos/kit-test/KitTest";

const frames = Math.round(KIT_TEST_SECONDS * 60);
registerRoot(() => (
  <>
    <Composition id="Template16x9" component={KitTest} durationInFrames={frames} fps={60} width={1920} height={1080} />
    <Composition id="Template1x1" component={KitTest} durationInFrames={frames} fps={60} width={1080} height={1080} />
  </>
));
