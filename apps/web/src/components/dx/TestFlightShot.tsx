import { useId } from "react";

/** TestFlight's app icon: blue tile with white three-blade propeller in its ring. */
export function TestFlightIcon({ className }: { className?: string }) {
  const id = useId().replace(/[^a-zA-Z0-9]/g, "");
  const blade = "M32 32C28.6 27.4 28.4 19.6 32 14.6C35.6 19.6 35.4 27.4 32 32Z";
  return (
    <svg viewBox="0 0 64 64" className={className} aria-hidden focusable="false">
      <defs>
        <linearGradient id={`${id}tf`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#5fd3ff" />
          <stop offset="1" stopColor="#1668f2" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="14.5" fill={`url(#${id}tf)`} />
      <circle cx="32" cy="32" r="19.5" fill="none" stroke="#fff" strokeOpacity="0.85" strokeWidth="2.6" />
      <g fill="#fff">
        <path d={blade} />
        <path d={blade} transform="rotate(120 32 32)" />
        <path d={blade} transform="rotate(240 32 32)" />
      </g>
      <circle cx="32" cy="32" r="3.4" fill="#1d7cf5" stroke="#fff" strokeWidth="2.2" />
    </svg>
  );
}
