import { captureProblem, isSentryActive } from "../../shared/sentry/capture";
import { createEventLimiter } from "../../shared/sentry/guardrails";

type ExitKind =
  | "pty_signal" | "pty_nonzero" | "pty_clean_exit"
  | "capture_crash_loop"
  | "transcribe_unsupported_cpu"
  | "transcribe_crash_loop"
  | `${"simulator" | "cursor" | "droid" | "pi"}_${"nonzero" | "signal"}`;

const limiter = createEventLimiter({ perFingerprintPerHour: 1, totalPerHour: 9 });

// Ignore orderly termination, including a terminal closing its process group.
// Negative spawn errnos are not process exits. Windows exceptions can be signed.
export function crashExit(code: unknown, signal: unknown): "signal" | "nonzero" | null {
  if (signal) {
    return typeof signal === "string" && /^(SIGABRT|SIGBUS|SIGFPE|SIGILL|SIGKILL|SIGSEGV|SIGTRAP)$/.test(signal)
      ? "signal" : null;
  }
  return typeof code === "number" && (code > 0 || code < -4095) && (code >>> 0) !== 0xc000013a
    ? "nonzero" : null;
}

// Only the parent reports. Never attach stderr, process ids, paths or requests.
export function reportChildExit(kind: ExitKind): void {
  try {
    if (process.env.ADE_RUNTIME_PROFILE === "embedded" || !isSentryActive() || !limiter.admit(kind)) return;
    captureProblem("DAEX child process exited unexpectedly", {
      tags: { daex_isolated: "child_failure", area: "brain", stage: "child_exit", failure_kind: kind },
      fingerprint: ["brain", "child_exit", kind],
    });
  } catch {
    // A broken reporter must not interrupt cleanup or recovery.
  }
}
