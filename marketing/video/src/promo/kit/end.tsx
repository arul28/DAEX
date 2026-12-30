import React from "react";
import { FONT } from "../../kit/brand";
import { EndCard, useFontsReady } from "../../videos/ios/End";
import type { Pt } from "./motion";

export { useFontsReady };

/**
 * The twilight end card. `beta` adds a Beta line under the note, for a feature
 * that is not on the stable track.
 */
export const PromoEnd: React.FC<{
  t: number;
  W: number;
  H: number;
  wide: boolean;
  start: number;
  seconds: number;
  from: Pt;
  note?: string;
  handle?: string;
  beta?: boolean;
}> = ({ beta, note, ...rest }) => {
  const line = beta ? (note ? `${note}  ·  Beta` : "Beta") : note;
  return (
    <>
      <EndCard {...rest} note={line} handle={rest.handle ?? "@daex_dev"} />
      {beta ? (
        <div
          style={{
            position: "absolute",
            right: rest.wide ? 48 : 36,
            top: rest.wide ? 40 : 36,
            fontFamily: FONT.sans,
            fontWeight: 560,
            fontSize: rest.wide ? 28 : 26,
            letterSpacing: "-0.02em",
            color: "#fff",
            opacity: 0.92,
          }}
        >
          Beta
        </div>
      ) : null}
    </>
  );
};
