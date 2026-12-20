import type { ScreenControlAnnotationKind, ScreenControlBrakeCause, ScreenControlEndReason, ScreenControlSessionMode } from "../../../../shared/types/cuaScreenControl";
import type { ProductAnalyticsCapture } from "../../../../shared/types/productAnalytics";

/**
 * What screen control reports: closed words and numbers. Never screen text, a
 * label, an app's name, a goal or a position.
 */
export type ScreenControlTelemetry = {
  session(fact: { mode: ScreenControlSessionMode; reason: ScreenControlEndReason; durationMs: number; steps: number }): void;
  brake(fact: { mode: ScreenControlSessionMode; cause: ScreenControlBrakeCause; latencyUs: number | null }): void;
  annotation(mode: ScreenControlSessionMode, kind: ScreenControlAnnotationKind): void;
  /** A risky step's countdown, and whether it went on. */
  review(mode: ScreenControlSessionMode, allowed: boolean): void;
};

export function createScreenControlTelemetry(analytics: { captureInternal(input: ProductAnalyticsCapture): unknown }): ScreenControlTelemetry {
  // Drawings and countdowns are counted, and go out once with the session.
  const drawn = new Map<ScreenControlAnnotationKind, number>();
  let allowed = 0;
  let refused = 0;
  return {
    annotation(_mode, kind) {
      drawn.set(kind, (drawn.get(kind) ?? 0) + 1);
    },
    review(_mode, went) {
      if (went) allowed += 1;
      else refused += 1;
    },
    brake({ mode, cause, latencyUs }) {
      analytics.captureInternal({
        event: "screen_control_brake", surface: "api",
        properties: { screen_control_mode: mode, brake_cause: cause, ...(latencyUs != null ? { latency_ms: latencyUs / 1_000 } : {}) },
      });
    },
    session({ mode, reason, durationMs, steps }) {
      analytics.captureInternal({
        event: "screen_control_session", surface: "api",
        properties: {
          screen_control_mode: mode, screen_control_end_reason: reason, duration_ms: durationMs, step_count: steps,
          review_allowed_count: allowed, review_refused_count: refused,
        },
      });
      for (const [kind, count] of drawn) {
        analytics.captureInternal({
          event: "screen_control_annotation", surface: "api", properties: { screen_control_mode: mode, annotation_kind: kind, call_count: count },
        });
      }
      drawn.clear();
      allowed = 0;
      refused = 0;
    },
  };
}
