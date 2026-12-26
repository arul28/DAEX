import type { PaceVisual } from "./usageWindowFormat";

/**
 * The pace, said in words with a status dot: "Room to spare", "On pace",
 * "Using it fast", "Runs out early". Quiet sans text rather than a tinted mono
 * pill, which shouted the same weight as a warning on every healthy account.
 */
export function PacePill({ pace }: { pace: PaceVisual }) {
  return (
    <span className="usage-pace" data-tone={pace.tone} title={pace.detail}>
      <span className="kit-dot" data-state={PACE_DOT[pace.tone]} aria-hidden />
      {pace.label}
    </span>
  );
}

const PACE_DOT: Record<PaceVisual["tone"], "ok" | "warn" | "crit" | undefined> = {
  cool: "ok",
  calm: undefined,
  warm: "warn",
  hot: "crit",
};
