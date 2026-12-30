/**
 * Browser point promo. Register both cuts here, not in src/Root.tsx.
 */
import React from "react";
import { Composition, registerRoot } from "remotion";
import { BROWSER_POINT_SECONDS, BrowserPoint } from "./videos/browser-point/BrowserPoint";

const frames = Math.round(BROWSER_POINT_SECONDS * 60);
registerRoot(() => (
  <>
    <Composition id="BrowserPoint16x9" component={BrowserPoint} durationInFrames={frames} fps={60} width={1920} height={1080} />
    <Composition id="BrowserPoint1x1" component={BrowserPoint} durationInFrames={frames} fps={60} width={1080} height={1080} />
  </>
));
