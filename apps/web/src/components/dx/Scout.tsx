import { useEffect, useRef, useState } from "react";
import { cn } from "../../lib/cn";

export type ScoutAnimal = "owl" | "fox" | "penguin" | "bunny";
export type ScoutState = "idle" | "thinking" | "done";

/** The app's 160 px sheets: 6 x 6 frames, a 2 s loop (`assets/bots/manifest.json`). */
const COLS = 6;
const FRAMES = 36;
const LOOP_MS = 2000;

const sheetUrl = (animal: ScoutAnimal, state: ScoutState) => `/images/redesign/scouts/${animal}-${state}.webp`;

/** Decodes a sheet once; later calls share the same promise. */
const decoded = new Map<string, Promise<void>>();
function decodeSheet(url: string): Promise<void> {
  let ready = decoded.get(url);
  if (!ready) {
    const img = new Image();
    img.src = url;
    ready = img.decode().catch(() => undefined);
    decoded.set(url, ready);
  }
  return ready;
}

/**
 * A DAEX Scout, the same art the desktop and iPhone apps ship
 * (`apps/desktop/src/renderer/assets/bots`). With `play` it runs the sheet
 * for its `state`: idle and thinking loop; done plays once, then idle
 * loops, as in the app. One clock picks the frame, so the column and the
 * row always change together, and the still stays on screen until the
 * sheet has decoded. Reduced motion keeps the still.
 */
export function Scout({ animal, size, play, state = "idle", className }: { animal: ScoutAnimal; size: number; play?: boolean; state?: ScoutState; className?: string }) {
  const sheetRef = useRef<HTMLSpanElement>(null);
  // After a done sheet has played once, the idle loop takes over.
  const [shown, setShown] = useState<ScoutState>(state);
  // The sheet on screen; a new one replaces it only once it has decoded, so a state change never flashes the still.
  const [ready, setReady] = useState<{ url: string; state: ScoutState } | null>(null);
  const url = sheetUrl(animal, shown);

  useEffect(() => setShown(state), [state]);

  useEffect(() => {
    if (!play) return;
    let live = true;
    void decodeSheet(url).then(() => live && setReady({ url, state: shown }));
    return () => {
      live = false;
    };
  }, [play, url, shown]);

  useEffect(() => {
    const el = sheetRef.current;
    if (!play || !ready || !el) return;
    let raf = 0;
    let last = -1;
    const start = performance.now();
    const once = ready.state === "done";
    const tick = (now: number) => {
      const elapsed = now - start;
      if (once && elapsed >= LOOP_MS) {
        setShown("idle");
        return;
      }
      const frame = Math.min(FRAMES - 1, Math.floor(((elapsed % LOOP_MS) / LOOP_MS) * FRAMES));
      if (frame !== last) {
        last = frame;
        el.style.backgroundPosition = `${-(frame % COLS) * size}px ${-Math.floor(frame / COLS) * size}px`;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [play, ready, size]);

  const on = Boolean(play && ready);
  return (
    <span aria-hidden className={cn("relative block select-none", className)} style={{ width: size, height: size }}>
      <img src={`/images/redesign/scouts/${animal}.webp`} alt="" width={size} height={size} loading="eager" decoding="async" className={cn("absolute inset-0 h-full w-full", on && "invisible")} />
      {ready && (
        <span
          ref={sheetRef}
          className={cn("absolute inset-0 bg-no-repeat", !on && "invisible")}
          style={{ backgroundImage: `url(${ready.url})`, backgroundSize: `${COLS * size}px ${COLS * size}px` }}
        />
      )}
    </span>
  );
}
