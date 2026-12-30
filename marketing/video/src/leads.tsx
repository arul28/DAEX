import React from "react";
import { Composition, registerRoot } from "remotion";
import { LEADS_SECONDS, LeadsAd } from "./videos/LeadsAd";

/** The "DAEX Leads" video on its own: it needs none of the launch ad's captures. */
const frames = Math.round(LEADS_SECONDS * 60);
registerRoot(() => (
  <>
    <Composition id="Leads16x9" component={LeadsAd} durationInFrames={frames} fps={60} width={1920} height={1080} />
    <Composition id="Leads1x1" component={LeadsAd} durationInFrames={frames} fps={60} width={1080} height={1080} />
  </>
));
