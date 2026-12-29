import { useEffect, useState } from "react";

/** One timer for every clock on screen, so a list of rows redraws once a minute, not once a row. */
const ticks = new Set<() => void>();
let timer: number | undefined;

/**
 * Re-render once a minute while a relative time is on screen. `active` false
 * stops the tick; turning it on reads the clock again at once.
 */
export function useMinuteClock(active: boolean): number {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    const tick = () => setNowMs(Date.now());
    tick();
    ticks.add(tick);
    timer ??= window.setInterval(() => { for (const run of ticks) run(); }, 60_000);
    return () => {
      ticks.delete(tick);
      if (ticks.size > 0) return;
      window.clearInterval(timer);
      timer = undefined;
    };
  }, [active]);
  return nowMs;
}
