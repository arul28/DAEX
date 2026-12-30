import React from "react";
import { BRAND } from "./brand";

/** A macOS-style pointer with a violet click ring. `clickAge`: frames since a click, or null. */
export const Cursor: React.FC<{ x: number; y: number; size?: number; clickAge?: number | null; ring?: string; glow?: boolean }> = ({ x, y, size = 30, clickAge = null, ring: ringColor = BRAND.violet, glow = true }) => {
  const press = clickAge === null || clickAge >= 9 ? 1 : clickAge < 2.5 ? 1 - 0.14 * Math.max(0, clickAge / 2.5) : 0.86 + 0.14 * ((clickAge - 2.5) / 6.5);
  const ring = clickAge !== null && clickAge >= 0 && clickAge < 12 ? clickAge / 12 : null;
  return (
    <div style={{ position: "absolute", left: 0, top: 0, width: 0, height: 0, zIndex: 50, transform: `translate(${x}px,${y}px)` }}>
      {ring !== null ? (
        <div
          style={{
            position: "absolute",
            left: -size * (0.4 + ring),
            top: -size * (0.4 + ring),
            width: size * 2 * (0.4 + ring),
            height: size * 2 * (0.4 + ring),
            borderRadius: "50%",
            border: `${Math.max(2, size / 10)}px solid ${ringColor}`,
            opacity: 1 - ring,
            boxShadow: glow ? `0 0 ${size}px ${BRAND.accent}` : undefined,
          }}
        />
      ) : null}
      <svg
        width={size}
        height={size * 1.45}
        viewBox="0 0 20 29"
        style={{ position: "absolute", left: -size * 0.12, top: -size * 0.06, transform: `scale(${press})`, transformOrigin: "10% 5%", filter: "drop-shadow(0 4px 8px rgba(0,0,0,0.55))" }}
      >
        <path d="M1.5 1.5 L1.5 23 L7 18 L10.8 26.8 L14.6 25.2 L10.9 16.6 L18 16.6 Z" fill="#0b0b10" stroke="#ffffff" strokeWidth="1.8" strokeLinejoin="round" />
      </svg>
    </div>
  );
};
