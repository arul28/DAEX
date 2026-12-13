import { useCallback, useEffect, useRef, useState } from "react";
import { useReducedMotion } from "../../lib/scrollFrame";

/**
 * An index that steps through `count` items on its own while the element is
 * on screen, until the visitor picks one. Reduced motion never steps.
 */
export function useAutoCycle<T extends HTMLElement>(count: number, intervalMs: number) {
  const ref = useRef<T>(null);
  const [index, setIndex] = useState(0);
  const [auto, setAuto] = useState(true);
  const [visible, setVisible] = useState(false);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const node = ref.current;
    if (!node || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(([entry]) => setVisible(Boolean(entry?.isIntersecting)), { threshold: 0.35 });
    io.observe(node);
    return () => io.disconnect();
  }, []);

  const still = useReducedMotion();
  const running = auto && visible && !still;

  useEffect(() => {
    if (!running) return;
    const timer = window.setTimeout(() => {
      setIndex((value) => (value + 1) % count);
      setTick((value) => value + 1);
    }, intervalMs);
    return () => window.clearTimeout(timer);
  }, [running, index, count, intervalMs]);

  const pick = useCallback((next: number) => {
    setAuto(false);
    setIndex(next);
    setTick((value) => value + 1);
  }, []);

  return { ref, index, pick, running, tick };
}
