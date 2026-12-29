import { useRef, type ReactNode } from "react";
import { Check, Hammer, WarningCircle, type Icon } from "@phosphor-icons/react";
import { useTicker } from "../../lib/ticker";
import { openUrlInAdeBrowser } from "../../lib/openExternal";
import { formatHoldDuration } from "../terminals/toolHoldUi";
import { Spinner } from "../ui/Spinner";
import type { DeviceToolId } from "./deviceTool";
import "./deviceBoot.css";

type DeviceLoadingStep = "booting" | "streaming";

/** The outline drawn while the device is not on screen yet. */
export type DeviceShape = "phone" | "tablet" | "watch" | "tv" | "headset";

/** An app being built for the device while it boots (or before its picture is up). */
export type DeviceBuildProgress = {
  /** "Building the app". */
  label: string;
  /** Epoch ms, on this computer's clock. */
  startedAt: number;
  /** What the build said last. */
  line: string | null;
  /** Its whole log. */
  logLink: string | null;
};

const STEP_MESSAGE: Record<DeviceLoadingStep, string> = {
  booting: "Booting device",
  streaming: "Connecting video",
};

/** A wait shorter than this needs no stopwatch; it is already over. */
const ELAPSED_AFTER_MS = 5_000;

type StepState = "done" | "active" | "waiting";

/** One line of the wait. The clock and the build's own words are not announced: they change every second. */
function BootStep({ state, label, elapsed, detail, action }: {
  state: StepState;
  label: string;
  elapsed?: ReactNode;
  detail?: string | null;
  action?: ReactNode;
}) {
  return (
    <li className="device-boot-step" data-step={state} aria-current={state === "active" ? "step" : undefined}>
      <span className="device-boot-step-icon" aria-hidden="true">
        {state === "active" ? <Spinner /> : state === "done" ? <Check size={12} weight="bold" /> : <span className="kit-dot" />}
      </span>
      <span className="min-w-0 truncate">
        {label}
        {state === "done" ? <span className="sr-only">, done</span> : null}
      </span>
      {action}
      {elapsed}
      {detail ? <p aria-live="off" className="device-boot-step-detail" title={detail}>{detail}</p> : null}
    </li>
  );
}

/**
 * The one screen between pressing Start and seeing the device: its outline
 * waking up where the live picture will be, and under it every step of the
 * wait in one card. An app that builds meanwhile is the first of those steps,
 * with its clock and its newest line, never a second box.
 *
 * A failure keeps the screen and replaces the steps with the sentence and the
 * one button worth pressing: the picker is not the answer to "the boot
 * failed", because the device the user chose is still the device they want.
 */
export function DeviceLoadingCard({
  tool,
  shape,
  mark: Mark,
  name,
  subtitle,
  step,
  dataState,
  slowAfterMs,
  slowSentence,
  build = null,
  failure,
}: {
  /** Names the card's `data-{tool}-loading-*` markers. */
  tool: DeviceToolId;
  shape: DeviceShape;
  /** What the device shows while it boots: its system's own mark. */
  mark: Icon;
  name: string;
  subtitle: string | null;
  step: DeviceLoadingStep;
  /** The value of `data-{tool}-loading-card` while the card waits. */
  dataState: string;
  /** Past this the wait stops looking normal, and the card says why. Null never says it. */
  slowAfterMs: number | null;
  slowSentence: string;
  build?: DeviceBuildProgress | null;
  /** Non-null turns the card into the failure state. */
  failure?: { sentence: string; onRetry: () => void } | null;
}) {
  // Counted from the mount, not the stage: the user pressed Start once, and a
  // counter that restarted when the boot handed over to the video step would
  // under-report exactly the waits worth reporting.
  const shownAt = useRef(Date.now()).current;
  const waiting = !failure;
  const now = useTicker(1_000, waiting);
  const elapsedMs = Math.max(0, now - shownAt);
  const slow = waiting && slowAfterMs != null && elapsedMs >= slowAfterMs;
  const clock = (ms: number, marker?: string) => (
    <span aria-hidden="true" className="device-boot-clock kit-num" {...(marker ? { [marker]: "" } : {})}>{formatHoldDuration(ms)}</span>
  );
  const elapsed = elapsedMs >= ELAPSED_AFTER_MS ? clock(elapsedMs, `data-${tool}-loading-elapsed`) : null;
  return (
    <div
      role={failure ? "alert" : "status"}
      {...{ [`data-${tool}-loading-card`]: failure ? "failed" : dataState }}
      className="device-boot ade-tool-picker-static"
    >
      <div className="device-boot-body">
        <div className="device-boot-device" data-shape={shape} data-idle={failure ? "" : undefined} aria-hidden="true">
          <div className="device-boot-screen">
            {failure ? <WarningCircle size={28} /> : build ? <Hammer size={28} weight="fill" /> : <Mark size={30} weight="fill" />}
            {failure ? null : <span className="device-boot-bar"><span /></span>}
          </div>
        </div>
        <div className="flex w-full min-w-0 flex-col gap-0.5 text-center">
          <p className="min-w-0 break-words text-[15px] font-medium leading-5 text-fg">{name}</p>
          {subtitle ? <p className="min-w-0 break-words text-[12px] leading-4 text-muted-fg">{subtitle}</p> : null}
        </div>
        <div className="kit-card w-full">
          {failure ? (
            <div className="flex flex-col items-center gap-3 px-4 py-3.5 text-center">
              <p className="min-w-0 max-w-full break-words text-[12.5px] leading-[18px] text-[var(--kit-crit)]">{failure.sentence}</p>
              <button type="button" className="kit-btn" data-size="sm" onClick={failure.onRetry}>Try again</button>
            </div>
          ) : (
            <ol className="device-boot-steps">
              {build ? (
                <BootStep
                  state="active"
                  label={build.label}
                  elapsed={clock(now - build.startedAt, `data-${tool}-build-elapsed`)}
                  detail={build.line}
                  action={build.logLink ? (
                    <button type="button" className="kit-btn kit-btn-ghost" data-size="xs" onClick={() => openUrlInAdeBrowser(build.logLink)}>Log</button>
                  ) : null}
                />
              ) : null}
              <BootStep
                state={step === "booting" ? "active" : "done"}
                label={step === "booting" ? STEP_MESSAGE.booting : "Device booted"}
                elapsed={step === "booting" ? elapsed : null}
              />
              <BootStep
                state={step === "streaming" ? "active" : "waiting"}
                label={STEP_MESSAGE.streaming}
                elapsed={step === "streaming" ? elapsed : null}
              />
            </ol>
          )}
          {slow ? (
            <p {...{ [`data-${tool}-loading-slow`]: "" }} className="device-boot-slow">{slowSentence}</p>
          ) : null}
        </div>
      </div>
    </div>
  );
}
