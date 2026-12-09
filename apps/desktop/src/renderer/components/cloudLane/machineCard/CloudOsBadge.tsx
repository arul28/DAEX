import { useId } from "react";
import { BrandMark } from "../../terminals/workToolBrandMarks";
import type { CloudPhoneDevice } from "../../../../shared/cloudPhone";

/**
 * The Dusk machine card's OS marks: static SVG, no animation.
 *
 * Linux is DAEX's own geometric penguin (not a copy of any mascot artwork):
 * a glossy midnight body, a clean white belly and a lamp-gold beak and feet
 * that match the cloud's lit windows (`#ffd27a`). The outline mark it
 * replaces turned to line noise at small sizes; this one reads at 14px as a
 * solid shape (`PenguinGlyph`) and at 36px in full colour (`PenguinBadge`).
 */

/** The penguin in full colour, for the card's 36px hero badge. */
export function PenguinBadge({ size = 36, title }: { size?: number; title?: string }) {
  const id = `adecm-peng-${useId().replace(/[^A-Za-z0-9_-]/g, "")}`;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      role={title ? "img" : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
      focusable="false"
      style={{ display: "block", flexShrink: 0 }}
    >
      <defs>
        <linearGradient id={`${id}-body`} x1="0.2" y1="0" x2="0.8" y2="1">
          <stop offset="0%" stopColor="#4a4766" />
          <stop offset="45%" stopColor="#1f1c33" />
          <stop offset="100%" stopColor="#0d0b18" />
        </linearGradient>
        <linearGradient id={`${id}-gold`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#ffe6a8" />
          <stop offset="100%" stopColor="#f2a93b" />
        </linearGradient>
        <linearGradient id={`${id}-belly`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#ffffff" />
          <stop offset="100%" stopColor="#e6e1f5" />
        </linearGradient>
      </defs>
      {/* Feet first, so the body sits on them. */}
      <rect x="8.6" y="26.4" width="6.4" height="3" rx="1.5" fill={`url(#${id}-gold)`} />
      <rect x="17" y="26.4" width="6.4" height="3" rx="1.5" fill={`url(#${id}-gold)`} />
      {/* Body: one smooth drop, wider at the base. */}
      <path d="M16 2.6C11.2 2.6 8.4 6.6 8.4 11.6V20.2C8.4 24.6 11.6 27.6 16 27.6S23.6 24.6 23.6 20.2V11.6C23.6 6.6 20.8 2.6 16 2.6Z" fill={`url(#${id}-body)`} />
      {/* Flippers: short, tucked. */}
      <path d="M8.6 14.4C6.6 16 5.8 18.8 6.3 21.4C7.4 20.6 8.2 19.4 8.6 18Z" fill="#1a1729" />
      <path d="M23.4 14.4C25.4 16 26.2 18.8 25.7 21.4C24.6 20.6 23.8 19.4 23.4 18Z" fill="#1a1729" />
      {/* Belly. */}
      <path d="M16 10.2C12.9 10.2 11.2 13.6 11.2 17.6V20.4C11.2 23.4 13.2 25.4 16 25.4S20.8 23.4 20.8 20.4V17.6C20.8 13.6 19.1 10.2 16 10.2Z" fill={`url(#${id}-belly)`} />
      {/* Eyes: two round lights. */}
      <circle cx="13.6" cy="8.4" r="1.15" fill="#ffffff" />
      <circle cx="18.4" cy="8.4" r="1.15" fill="#ffffff" />
      <circle cx="13.85" cy="8.6" r="0.5" fill="#0d0b18" />
      <circle cx="18.15" cy="8.6" r="0.5" fill="#0d0b18" />
      {/* Beak: a small gold chevron. */}
      <path d="M14.2 10.6L16 12.4L17.8 10.6C17.3 10.1 16.7 9.9 16 9.9S14.7 10.1 14.2 10.6Z" fill={`url(#${id}-gold)`} />
      {/* A quiet gloss on the head. */}
      <path d="M11.4 6.2C12.2 4.8 13.6 4 15 3.8" fill="none" stroke="#ffffff" strokeOpacity="0.32" strokeWidth="0.8" strokeLinecap="round" />
    </svg>
  );
}

/** The penguin as a solid shape for 12–16px: body in `currentColor`, a white belly, gold beak and feet. */
export function PenguinGlyph({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" focusable="false" style={{ display: "block", flexShrink: 0 }}>
      <rect x="8.6" y="26" width="6.6" height="3.6" rx="1.8" fill="#ffc35c" />
      <rect x="16.8" y="26" width="6.6" height="3.6" rx="1.8" fill="#ffc35c" />
      <path d="M16 2.4C11 2.4 8 6.6 8 11.8V20.2C8 24.8 11.4 28 16 28S24 24.8 24 20.2V11.8C24 6.6 21 2.4 16 2.4Z" fill="currentColor" />
      <path d="M16 11C13.2 11 11.6 14.2 11.6 17.8V20.4C11.6 23.2 13.4 25 16 25S20.4 23.2 20.4 20.4V17.8C20.4 14.2 18.8 11 16 11Z" fill="#ffffff" fillOpacity="0.92" />
      <path d="M13.8 10.4L16 12.8L18.2 10.4C17.6 9.8 16.8 9.5 16 9.5S14.4 9.8 13.8 10.4Z" fill="#ffc35c" />
    </svg>
  );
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
  return os === "mac" ? <AppleGlyph size={size} /> : <PenguinGlyph size={size} />;
}
