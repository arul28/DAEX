import { CircleNotch, WarningCircle } from "@phosphor-icons/react";
import { useTicker } from "../../lib/ticker";
import { useLaneBackgroundSetup, type LaneBackgroundSetupState } from "../../state/chatLaunchStore";
import { Banner, StatusChip } from "../ui/notice";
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
      "`daex lanes setup status` shows every step.",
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
      // Running, it says what the agent waits for and goes away by itself.
      hide={running ? undefined : { id: "background-setup", content: `${setup.launchId}:${setup.failedLabel ?? ""}` }}
      testId="lane-background-setup-chip"
      dataAttributes={{ "data-background-setup": setup.state }}
    />
  );
}

/**
 * A lane overview's word on its template's background setup: the chip while
 * steps run, an inline banner once one failed (a state of this pane, like the
 * build-output and catch-up notices beside it). Mount it only while the page
 * is active.
 */
export function LaneBackgroundSetupNotice({ laneId }: { laneId: string }) {
  const setup = useLaneBackgroundSetup(laneId);
  if (!setup) return null;
  if (setup.state === "running") return <div className="mt-1.5 flex"><LaneBackgroundSetupChip setup={setup} /></div>;
  return (
    <Banner
      layout="inline"
      testId="lane-background-setup-failed"
      style={{ margin: "0 -8px" }}
      model={{
        id: `lane-background-setup-failed:${laneId}`,
        tone: "warning",
        title: `Setup failed${setup.failedLabel ? `: ${setup.failedLabel}` : ""}`,
        // The command's own output stays out of the banner (it is the
        // template's tool talking, not a DAEX error to report): the chat's
        // setup card and daex lanes setup status show it.
        detail: "The lane works, but a background setup step did not finish. Builds or tests that need it may fail.",
        report: false,
      }}
    />
  );
}
