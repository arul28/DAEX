import React from "react";
import { useCurrentFrame } from "remotion";
import { FONT } from "./brand";
import { ease, tween } from "./timing";

/**
 * A crisp caption: each line slides up out of a mask, then slides up and away.
 * No blur. `accent` words take the accent colour (or `accentGradient`). `\n` breaks lines.
 */
export const Caption: React.FC<{
  text: string;
  enter: number;
  exit?: number;
  size: number;
  color: string;
  accentColor: string;
  /** A CSS gradient painted through accent words (overrides accentColor). */
  accentGradient?: string;
  accent?: string[];
  weight?: number;
  align?: "center" | "left";
  /** Start fully shown (the first frame of the ad). */
  instant?: boolean;
}> = ({ text, enter, exit, size, color, accentColor, accentGradient, accent = [], weight = 640, align = "center", instant = false }) => {
  const frame = useCurrentFrame();
  const lines = text.split("\n");
  return (
    <div style={{ fontFamily: FONT.sans, fontWeight: weight, fontSize: size, lineHeight: 1.08, letterSpacing: "-0.04em", color, textAlign: align }}>
      {lines.map((line, li) => {
        const s = enter + li * 3;
        const pIn = instant ? 1 : tween(frame, [s, s + 13], [0, 1], ease.out);
        const pOut = exit === undefined ? 0 : tween(frame, [exit + li * 2, exit + li * 2 + 9], [0, 1], ease.in);
        return (
          <div key={li} style={{ overflow: "hidden", paddingBottom: size * 0.12, marginBottom: -size * 0.12 }}>
            <div style={{ transform: `translateY(${(1 - pIn) * 105 - pOut * 105}%)` }}>
              {line.split(" ").map((w, wi) => (
                <span
                  key={wi}
                  style={
                    accent.includes(w.replace(/[.,]/g, ""))
                      ? accentGradient
                        ? { backgroundImage: accentGradient, WebkitBackgroundClip: "text", backgroundClip: "text", color: "transparent" }
                        : { color: accentColor }
                      : undefined
                  }
                >
                  {w}
                  {wi < line.split(" ").length - 1 ? " " : ""}
                </span>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
};
