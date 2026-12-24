import { useCallback, useEffect, useState } from "react";
import { machineScopePin } from "../../../../shared/machineScope";
import { THIS_MACHINE_NAME } from "../../../../shared/machineIdentity";

/** One reading: how long the service took to answer, or null when it did not. */
type ServiceReading = { ms: number | null };

const SAMPLES = 5;
const SAMPLE_GAP_MS = 180;
const NO_ANSWER_MS = 5_000;

/**
 * How fast this computer's background service answers one small request:
 * takes a short burst of readings when the page opens (and on `recheck`),
 * then stops — never polls in the background.
 */
export function useServiceResponse(): { readings: ServiceReading[]; recheck: () => void } {
  const [readings, setReadings] = useState<ServiceReading[]>([]);
  const [run, setRun] = useState(0);
  const recheck = useCallback(() => {
    setReadings([]);
    setRun((current) => current + 1);
  }, []);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let taken = 0;
    const read = async () => {
      const startedAt = performance.now();
      let ms: number | null = null;
      try {
        await Promise.race([
          Promise.resolve().then(() => window.ade.ai.getContinueAfterRestart(machineScopePin({ kind: "this", name: THIS_MACHINE_NAME }))),
          new Promise((_, reject) => setTimeout(() => reject(new Error("no answer")), NO_ANSWER_MS)),
        ]);
        ms = performance.now() - startedAt;
      } catch {
        // No answer is a reading too.
      }
      if (stopped) return;
      taken += 1;
      setReadings((current) => [...current, { ms }]);
      if (taken < SAMPLES) {
        timer = setTimeout(() => void read(), SAMPLE_GAP_MS);
      }
    };
    void read();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [run]);
  return { readings, recheck };
}

/** The middle of the answered readings, or null when the last ones got none. */
export function typicalResponseMs(readings: readonly ServiceReading[]): number | null {
  const recent = readings.flatMap((reading) => (reading.ms == null ? [] : [reading.ms])).sort((a, b) => a - b);
  return recent.length > 0 ? recent[Math.floor(recent.length / 2)]! : null;
}
