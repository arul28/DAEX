import { cn } from "../ui/cn";

/**
 * DAEX Verify's mark: a chamfered precision seal with a clean check stroke.
 * Uses `currentColor` so it integrates natively across TopBar tabs, Home,
 * PR cards, and Verify views in every dark and light theme.
 */
export function VerifyMark({ size = 16, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden
      className={cn("shrink-0", className)}
    >
      <path
        d="M12 2.5 19.75 6.1v5.95c0 4.65-3.3 8.15-7.75 9.45-4.45-1.3-7.75-4.8-7.75-9.45V6.1L12 2.5Z"
        fill="currentColor"
        fillOpacity="0.11"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
      <path
        d="m8.6 12.15 2.35 2.35 4.7-5.1"
        stroke="currentColor"
        strokeWidth="1.85"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
