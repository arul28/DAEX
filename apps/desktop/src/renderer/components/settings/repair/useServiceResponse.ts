import { useEffect, useRef, useState } from "react";
import { machineScopePin } from "../../../../shared/machineScope";
import { THIS_MACHINE_NAME } from "../../../../shared/machineIdentity";
import { useDocumentVisible } from "../../../lib/useDocumentVisible";

/** One reading: how long the service took to answer, or null when it did not. */
type ServiceReading = { ms: number | null };

const KEPT = 9;
const FIRST_READINGS = 6;
const EVERY_MS = 3_000;
const NO_ANSWER_MS = 5_000;

/**
 * How fast this computer's background service answers one small request, read
 * while the page is on screen. It asks the service for one of its own saved
 * settings, so it measures the whole way there and back.
 */
export function useServiceResponse(): ServiceReading[] {
  const visible = useDocumentVisible();
  const [readings, setReadings] = useState<ServiceReading[]>([]);
  const count = useRef(0);
  useEffect(() => {
    if (!visible) return undefined;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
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
      count.current += 1;
      setReadings((current) => [...current.slice(1 - KEPT), { ms }]);
      timer = setTimeout(() => void read(), count.current < FIRST_READINGS ? 150 : EVERY_MS);
    };
    void read();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [visible]);
  return readings;
}

/** The middle of the answered readings, or null when the last ones got none. */
export function typicalResponseMs(readings: readonly ServiceReading[]): number | null {
  const recent = readings.flatMap((reading) => (reading.ms == null ? [] : [reading.ms])).sort((a, b) => a - b);
  return recent.length > 0 ? recent[Math.floor(recent.length / 2)]! : null;
}
