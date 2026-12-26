import React, { useEffect, useState } from "react";
import type { DesktopStartupStep } from "../../../shared/ipc";

const STEP_LABELS = {
  service: "Updating services",
  restart: "Restarting services",
  verify: "Checking services",
  databases: "Checking databases",
  project: "Opening project",
  restore: "Restoring workspace",
} satisfies Record<DesktopStartupStep["kind"], string>;

/** No IPC or ticking clock on a normal launch. The line stays the same
 * height so the logo doesn't shift when a slow operation becomes visible. */
export function StartupProgress() {
  const [step, setStep] = useState<DesktopStartupStep | null>(null);
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    // The document clock survives hiding and remounting the splash.
    let unsubscribe: (() => void) | undefined;
    let clock: number | undefined;
    const tick = () => setSeconds(Math.floor(performance.now() / 1000));
    // Coalesce fast steps and give the initial snapshot a moment to arrive.
    let pending: number | undefined;
    let latest: DesktopStartupStep | null = null;
    const show = (next: DesktopStartupStep | null) => {
      latest = next;
      pending ??= window.setTimeout(() => {
        pending = undefined;
        setStep(latest);
        tick();
        clock ??= window.setInterval(tick, 1000);
      }, 150);
    };
    const delay = window.setTimeout(() => {
      show(null);
      unsubscribe = window.ade?.app?.onStartupStep?.(show);
    }, Math.max(0, 3000 - performance.now()));
    return () => {
      window.clearTimeout(delay);
      window.clearTimeout(pending);
      window.clearInterval(clock);
      unsubscribe?.();
    };
  }, []);

  const label = step ? STEP_LABELS[step.kind] : "Opening workspace";
  const restoringSeveral = step?.kind === "restore" && step.total > 1;
  return (
    <div className="flex h-5 items-center gap-2 text-xs text-muted-fg tabular-nums">
      <span role="status" aria-atomic="true">
        {seconds > 0 && (restoringSeveral
          ? "Restoring project " + step.current + " of " + step.total
          : label)}
      </span>
      {seconds >= 8 && (
        <span aria-hidden="true" className="flex items-center gap-2" title="Time since startup began">
          <span>·</span>
          {seconds}s
        </span>
      )}
    </div>
  );
}
