import { LinuxLogo } from "@phosphor-icons/react";
import { BrandMark } from "../../terminals/workToolBrandMarks";
import type { CloudPhoneDevice } from "../../../../shared/cloudPhone";

/**
 * The Dusk machine card's OS marks: static SVG, no animation, all in
 * `currentColor` so the header band and the pill tint them.
 */

/** Linux's own mark (Tux, from the app's icon set), for a DAEX Cloud Linux computer. */
export function LinuxGlyph({ size = 14 }: { size?: number }) {
  return <LinuxLogo size={size} weight="fill" aria-hidden="true" focusable="false" style={{ display: "block", flexShrink: 0 }} />;
}

/** Apple's mark for a DAEX Cloud Mac, in `currentColor`. */
export function AppleGlyph({ size = 14 }: { size?: number }) {
  return <BrandMark brand="apple" size={size} color="currentColor" />;
}

/**
 * The Cloud iPhone's hardware as a crisp outline: iPhone, the taller Pro
 * Max, the foldable Duo (two panels and a hinge) and an iPad. `currentColor`.
 */
export function PhoneDeviceGlyph({ device, size = 14 }: { device: CloudPhoneDevice; size?: number }) {
  const common = { fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false" style={{ display: "block", flexShrink: 0 }}>
      {device === "ipad" ? (
        <>
          <rect x="3.5" y="3" width="17" height="18" rx="2.4" {...common} />
          <circle cx="12" cy="5.2" r="0.55" fill="currentColor" />
        </>
      ) : device === "iphone-duo" ? (
        <>
          <rect x="3" y="4.5" width="18" height="15" rx="2.4" {...common} />
          <path d="M12 5v14" {...common} strokeDasharray="1.4 1.6" />
          <rect x="6" y="6.2" width="3" height="0.9" rx="0.45" fill="currentColor" />
        </>
      ) : (
        <>
          <rect x={device === "iphone-pro-max" ? 6 : 6.5} y={device === "iphone-pro-max" ? 1.8 : 2.6} width={device === "iphone-pro-max" ? 12 : 11} height={device === "iphone-pro-max" ? 20.4 : 18.8} rx="2.8" {...common} />
          <rect x="10.2" y={device === "iphone-pro-max" ? 3.6 : 4.3} width="3.6" height="1.1" rx="0.55" fill="currentColor" />
        </>
      )}
    </svg>
  );
}

/** The OS mark the header pill and the card's badge share. */
export function CloudOsGlyph({ os, size = 14 }: { os: "linux" | "mac"; size?: number }) {
  return os === "mac" ? <AppleGlyph size={size} /> : <LinuxGlyph size={size} />;
}
