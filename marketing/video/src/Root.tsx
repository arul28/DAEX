import React from "react";
import { Composition } from "remotion";
import { LAUNCH_AD_FRAMES, LaunchAd } from "./videos/LaunchAd";
import { IOS_NO_MAC_SECONDS, IosNoMacAd } from "./videos/IosNoMacAd";
import { MAC_VM_FRAMES, MacVmAd } from "./videos/MacVmAd";

/** Every video in the kit. Add a feature video here (see README). */
export const Root: React.FC = () => (
  <>
    <Composition id="LaunchAd16x9" component={LaunchAd} durationInFrames={LAUNCH_AD_FRAMES} fps={30} width={1920} height={1080} />
    <Composition id="MacVm16x9" component={MacVmAd} durationInFrames={MAC_VM_FRAMES} fps={30} width={1920} height={1080} />
    <Composition id="LaunchAd1x1" component={LaunchAd} durationInFrames={LAUNCH_AD_FRAMES} fps={30} width={1080} height={1080} />
    <Composition id="IosNoMac16x9" component={IosNoMacAd} durationInFrames={Math.round(IOS_NO_MAC_SECONDS * 60)} fps={60} width={1920} height={1080} />
    <Composition id="IosNoMac1x1" component={IosNoMacAd} durationInFrames={Math.round(IOS_NO_MAC_SECONDS * 60)} fps={60} width={1080} height={1080} />
  </>
);
