import React from "react";
import { AbsoluteFill } from "remotion";
import type { VideoTheme } from "./theme";

/** A flat stage with one soft light from above. Nothing else: the UI is the picture. */
export const CleanStage: React.FC<{ theme: VideoTheme; children?: React.ReactNode }> = ({ theme, children }) => (
  <AbsoluteFill style={{ backgroundColor: theme.bg, overflow: "hidden" }}>
    <AbsoluteFill style={{ background: `radial-gradient(70% 60% at 50% 38%, ${theme.bgCenter} 0%, ${theme.bg} 100%)` }} />
    {children}
  </AbsoluteFill>
);
