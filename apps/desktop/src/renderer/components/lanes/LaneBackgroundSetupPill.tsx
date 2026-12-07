import { CircleNotch, WarningCircle } from "@phosphor-icons/react";
import { useTicker } from "../../lib/ticker";
import type { LaneBackgroundSetupState } from "../../state/chatLaunchStore";
import { StatusChip } from "../ui/notice";
import { cn } from "../ui/cn";

/** `Setup 2/5 · Desktop deps · 0:12`, from the background setup state and a clock reading. */
export function backgroundSetupLabel(setup: LaneBackgroundSetupState, nowMs: number): { label: string; detail: string | null } {
  if (setup.state === "failed") return { label: "Setup failed", detail: setup.failedLabel };
  const step = `Setup ${Math.min(setup.done + 1, setup.total)}/${setup.total}`;
  const sinceMs = setup.since ? Date.parse(setup.since) : Number.NaN;
  const elapsed = Number.isFinite(sinceMs) ? Math.max(0, Math.floor((nowMs - sinceMs) / 1000)) : null;
  const clock = elapsed != null ? `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, "0")}` : null;
  return { label: step, detail: [setup.currentLabel, clock].filter(Boolean).join(" · ") || null };
}

function backgroundSetupTooltip(setup: LaneBackgroundSetupState): string {
  if (setup.state === "failed") {
    return [
      `A background setup step failed${setup.failedLabel ? `: ${setup.failedLabel}` : ""}.`,
      setup.error ? setup.error.slice(0, 400) : null,
      "The agent was told. `daex lanes setup status` shows every step.",
    ].filter(Boolean).join(" ");
  }
  return `The lane template is still running ${setup.total - setup.done} background step(s). The agent works meanwhile and waits before builds or tests.`;
}

/**
 * A Work row's quiet word for background setup: text in the status slot's
 * hue, never a card. Ticks once a second only while setup runs.
 */
export function LaneBackgroundSetupRowPill({ setup, compact }: { setup: LaneBackgroundSetupState; compact?: boolean }) {
  const running = setup.state === "running";
  const nowMs = useTicker(1_000, running);
  const { label, detail } = backgroundSetupLabel(setup, nowMs);
  return (
    <span
      className={cn(
        "inline-flex min-w-0 shrink items-center gap-1 whitespace-nowrap",
        compact ? "text-[10px]" : "text-[11px]",
        running ? "text-muted-fg/55" : "text-amber-300/85",
      )}
      title={backgroundSetupTooltip(setup)}
      data-testid="session-background-setup"
      data-background-setup={setup.state}
    >
      {running
        ? <CircleNotch size={9} className="shrink-0 animate-spin" aria-hidden />
        : <WarningCircle size={10} weight="bold" className="shrink-0" aria-hidden />}
      <span className="shrink-0">{label}</span>
      {detail ? <span className="min-w-0 truncate text-muted-fg/40">· {detail}</span> : null}
    </span>
  );
}

/** The same state as a 22px chip on a chat's composer strip or a lane's header. */
export function LaneBackgroundSetupChip({ setup }: { setup: LaneBackgroundSetupState }) {
  const running = setup.state === "running";
  const nowMs = useTicker(1_000, running);
  const { label, detail } = backgroundSetupLabel(setup, nowMs);
  return (
    <StatusChip
      tone={running ? "neutral" : "warning"}
      icon={running
        ? <CircleNotch size={10} weight="bold" className="animate-spin" />
        : <WarningCircle size={10} weight="bold" />}
      label={label}
      detail={detail ?? undefined}
      tooltip={backgroundSetupTooltip(setup)}
      testId="lane-background-setup-chip"
      dataAttributes={{ "data-background-setup": setup.state }}
    />
  );
}
