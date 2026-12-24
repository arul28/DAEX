import { useCallback, useEffect, useState, type CSSProperties } from "react";
import { CaretDown, CaretRight, CircleNotch } from "@phosphor-icons/react";
import { SANS_FONT } from "../lanes/laneDesignTokens";
import { machineErrorText } from "../../lib/machineErrorText";
import { formatSubagentDurationMs } from "../../lib/format";
import { isAdeAvailable } from "../../lib/adeAvailability";
import type {
  RemoteRuntimeDoctorCheck,
  RemoteRuntimeDoctorFailure,
  RemoteRuntimeDoctorResult,
} from "../../../shared/types";
import {
  DiagnosisList,
  DiagnosisRow,
  DiagnosisSectionHead,
  DiagnosisVerdict,
  type DiagnosisState,
} from "./DiagnosisRows";
import { HostReachabilitySection } from "./HostReachabilityCheck";
import { HOST_STALL_NOTE_WINDOW_MS, HostStallNote } from "./HostStallNote";
import { recentHostStalls, recordHostStall } from "../../lib/hostStallToast";
import { BRAND } from "../../../shared/brand";
import "./connections.css";

const wrapStyle: CSSProperties = { gap: 14, padding: "14px 16px" };

function routeLabel(kind: RemoteRuntimeDoctorCheck["route"]): string {
  switch (kind) {
    case "lan":
      return "Local network";
    case "tailnet":
      return "Tailscale";
    case "relay":
      return "Relay";
    case "ssh":
      return "SSH";
    default:
      return kind;
  }
}

/** The failing part, in a few words, beside the route's raw error. */
function failureLabel(failure: RemoteRuntimeDoctorFailure | undefined): string | null {
  switch (failure) {
    case "host_offline":
      return "Not connected to the relay";
    case "no_network":
      return "This computer is offline";
    case "timeout":
      return "No answer in time";
    case "unreachable":
      return "Nothing answered";
    case "clock_skew":
      return "Clocks out of sync";
    case "pairing":
      return "Pairing out of date";
    case "authentication":
      return "Not signed in";
    case "identity":
      return "A different computer answered";
    case "capability":
    case "protocol":
      return `Different ${BRAND.NAME} version`;
    case "superseded":
      return "Another connection took over";
    default:
      return null;
  }
}

function formatStallTime(endedAt: number): string {
  const at = new Date(endedAt);
  const sameDay = at.toDateString() === new Date().toDateString();
  return at.toLocaleString(undefined, sameDay ? { hour: "numeric", minute: "2-digit" } : { weekday: "short", hour: "numeric", minute: "2-digit" });
}

/** The Connections list's own "Older" toggle, flush with the rows of this card. */
const unreachableToggleStyle: CSSProperties = { width: "auto", minHeight: 0, padding: "2px 0", justifySelf: "start" };

const DIAGNOSIS_STATE: Record<NonNullable<RemoteRuntimeDoctorResult["diagnosis"]>["tone"], DiagnosisState> = {
  success: "ok",
  warning: "warning",
  danger: "failed",
};

type ConnectionDoctorPanelProps = {
  /** Saved target id or discovered machine id, passed to runDoctor. */
  machineId: string;
  /** For the freeze note ("Studio froze for 12s"). */
  machineName?: string | null;
  /**
   * The machine is connected, so it can also be asked from its own side
   * whether other devices can reach it (relay, Tailscale, exit node, freezes).
   */
  connected?: boolean;
};

/**
 * Inline reachability probe. Runs the connection doctor for a machine: one
 * sentence on top saying whether it can be reached and what to do, then one
 * line per route (working ones first) with its latency or a two-word reason.
 * The raw error is in each row's tooltip. A connected machine also gets an
 * "On <machine>" section that asks the machine itself.
 */
export function ConnectionDoctorPanel({ machineId, machineName = null, connected = false }: ConnectionDoctorPanelProps) {
  // ADE Web has no way to ask a machine this over its connection yet, so the
  // section only shows where the call really exists.
  const remoteCheckCandidate = window.ade?.remoteRuntime?.checkReachability;
  const remoteCheck = isAdeAvailable(remoteCheckCandidate) ? remoteCheckCandidate : undefined;
  const checkRemote = useCallback(
    () => remoteCheck!(machineId),
    [remoteCheck, machineId],
  );
  const [result, setResult] = useState<RemoteRuntimeDoctorResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // Routes that failed while another one works: folded away until asked for.
  const [showUnreachable, setShowUnreachable] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setShowUnreachable(false);
    setLoading(true);
    setError(null);
    setResult(null);
    void (async () => {
      try {
        const next = await window.ade.remoteRuntime.runDoctor(machineId);
        if (cancelled) return;
        // The freeze this check found joins the machine's short history.
        recordHostStall([machineId], next.hostStall);
        setResult(next);
      } catch (err) {
        if (cancelled) return;
        setError(machineErrorText(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [machineId]);

  // The freeze the note above already tells is not listed again.
  const noted = result?.hostStall && Date.now() - result.hostStall.endedAt <= HOST_STALL_NOTE_WINDOW_MS ? result.hostStall : null;
  const pastStalls = recentHostStalls(machineId, { except: noted });
  const checks = result?.checks ?? null;
  // Working routes first.
  const okChecks = checks?.filter((check) => check.ok) ?? [];
  const failedChecks = checks?.filter((check) => !check.ok) ?? [];
  // With a working route, the failed ones are noise; with none, they are the
  // whole story, so they stay open.
  const foldUnreachable = okChecks.length > 0 && failedChecks.length > 0;
  const shownChecks = foldUnreachable && !showUnreachable ? okChecks : [...okChecks, ...failedChecks];
  const verdictState: DiagnosisState = result?.diagnosis
    ? DIAGNOSIS_STATE[result.diagnosis.tone]
    : okChecks.length > 0 ? "ok" : "failed";

  return (
    <div className="kit-card" style={wrapStyle}>
      {loading ? (
        <div style={{ display: "flex", alignItems: "center", gap: 10, color: "var(--kit-text-2)", fontFamily: SANS_FONT, fontSize: 12.5 }}>
          <CircleNotch size={16} weight="bold" className="animate-spin" />
          Testing each way to reach {machineName?.trim() || "this machine"}…
        </div>
      ) : null}

      {error ? <DiagnosisVerdict state="failed" title="The test couldn't run." fix={error} /> : null}

      {!loading && !error && result?.diagnosis ? (
        <DiagnosisVerdict state={verdictState} title={result.diagnosis.title} fix={result.diagnosis.fix} />
      ) : null}

      <HostStallNote stall={result?.hostStall} machineName={machineName} />

      {/* The last few freezes: one row each, time · cause · how long. */}
      {pastStalls.length > 0 ? (
        <div style={{ display: "grid", gap: 8 }}>
          <DiagnosisSectionHead label="Recent freezes" />
          <DiagnosisList label="Recent freezes">
            {pastStalls.map((stall) => (
              <DiagnosisRow
                key={stall.endedAt}
                state="warning"
                label={formatStallTime(stall.endedAt)}
                detail={stall.cause}
                meta={formatSubagentDurationMs(stall.durationMs)}
                tooltip={new Date(stall.endedAt).toLocaleString()}
              />
            ))}
          </DiagnosisList>
        </div>
      ) : null}

      {/* An empty route list under a verdict that already says why adds nothing. */}
      {!loading && !error && checks && (checks.length > 0 || !result?.diagnosis) ? (
        <div style={{ display: "grid", gap: 8 }}>
          <DiagnosisSectionHead label="Ways to reach it from here" />
          {shownChecks.length === 0 ? (
            <span style={{ color: "var(--kit-text-3)", fontFamily: SANS_FONT, fontSize: 12 }}>
              No routes to test for this machine.
            </span>
          ) : (
            <DiagnosisList label="Routes">
              {shownChecks.map((check, index) => {
                const failure = failureLabel(check.failure);
                return (
                  <DiagnosisRow
                    key={`${check.route}:${check.endpoint}:${index}`}
                    state={check.ok ? "ok" : "failed"}
                    label={routeLabel(check.route)}
                    detail={check.endpoint}
                    meta={check.ok
                      ? typeof check.latencyMs === "number" ? `${Math.round(check.latencyMs)} ms` : "Works"
                      : failure ?? "Failed"}
                    tooltip={[check.endpoint, check.error].filter(Boolean).join("\n")}
                  />
                );
              })}
            </DiagnosisList>
          )}
          {foldUnreachable ? (
            <button
              type="button"
              className="ade-cx-older-toggle"
              aria-expanded={showUnreachable}
              onClick={() => setShowUnreachable((open) => !open)}
              style={unreachableToggleStyle}
            >
              {showUnreachable ? <CaretDown size={11} weight="bold" aria-hidden /> : <CaretRight size={11} weight="bold" aria-hidden />}
              {showUnreachable
                ? "Hide unreachable routes"
                : `Show ${failedChecks.length} unreachable ${failedChecks.length === 1 ? "route" : "routes"}`}
            </button>
          ) : null}
        </div>
      ) : null}

      {connected && typeof remoteCheck === "function" ? (
        <div style={{ borderTop: "1px solid var(--kit-rule)", paddingTop: 12 }}>
          <HostReachabilitySection
            key={machineId}
            check={checkRemote}
            heading={`On ${machineName?.trim() || "this machine"}`}
            prompt="Ask it whether your other devices can reach it."
          />
        </div>
      ) : null}
    </div>
  );
}
