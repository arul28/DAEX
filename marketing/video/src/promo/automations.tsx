import React from "react";
import { Composition, registerRoot } from "remotion";
import { AUTOMATIONS_SECONDS, AutomationsAd } from "./videos/automations/AutomationsAd";

const frames = Math.round(AUTOMATIONS_SECONDS * 60);
registerRoot(() => (
  <>
    <Composition id="Automations16x9" component={AutomationsAd} durationInFrames={frames} fps={60} width={1920} height={1080} />
    <Composition id="Automations1x1" component={AutomationsAd} durationInFrames={frames} fps={60} width={1080} height={1080} />
  </>
));
