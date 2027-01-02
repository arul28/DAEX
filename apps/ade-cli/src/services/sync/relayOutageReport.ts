/**
 * One Sentry warning per real relay outage.
 *
 * The control socket redials quietly through ordinary drops, so a machine that
 * stays unreachable from the phone and other computers says nothing anywhere.
 * This reports an outage once it has lasted five minutes without a break, and
 * only while the machine wants relay: signed in, relay on, awake, not quitting,
 * and with a network. Asleep, offline, relay off or quitting time does not
 * count; the clock starts again after it. One event per outage (the next waits
 * for a reconnect), and at most one an hour per run.
 *
 * Not noisy across the fleet: only a run whose control socket opened at least
 * once reports (a machine behind a captive portal, a proxy or a firewall that
 * never reached relay says nothing), never a DAEX Cloud computer (a fleet of
 * them shares the relay, so one outage would report from each), and only
 * about one machine in four, chosen by a stable hash of its machine key.
 *
 * `check` rides an existing heartbeat (the tunnel client's account-status
 * tick); this file adds no timer of its own.
 */
import { DEFAULT_ADE_TUNNEL_RELAY_URL } from "../../../../desktop/src/shared/accountDirectory";
import { isExpectedOutcomeText } from "../../../../desktop/src/shared/sentry/expectedFailure";

export const RELAY_OUTAGE_REPORT_AFTER_MS = 5 * 60_000;
export const RELAY_OUTAGE_REPORT_MIN_INTERVAL_MS = 60 * 60_000;
/**
 * The heartbeat runs every few seconds. A longer gap between two checks means
 * the process was frozen (a sleep the power monitor has not reported yet), and
 * the time across it is not outage time.
 */
const FROZEN_GAP_MS = 30_000;
/** Failures that mean this machine has no route out, not that relay is down. */
const NO_ROUTE_FAILURE = /\b(ENOTFOUND|EAI_AGAIN|ENETUNREACH|ENETDOWN|EHOSTUNREACH)\b/;
/** One machine in this many reports (by its machine key's hash). */
export const RELAY_OUTAGE_SAMPLE_ONE_IN = 4;
/** Text the relay wrote: a close reason or an upgrade response body follows it. */
const RELAY_WRITTEN_FAILURE = /^Relay control (closed|upgrade failed)\b/;

export type RelayFailurePhase = "claim" | "create" | "dial" | "upgrade" | "socket" | "liveness" | "close";
type DownFacts = {
  phase?: RelayFailurePhase;
  closeCode: number | null;
  failure: string | null;
  relayUrl: string | null;
};

export type RelayOutageReport = {
  phase: RelayFailurePhase;
  outageMs: number;
  /** The last control close code, or null when the dial itself failed. */
  closeCode: number | null;
  /** A coarse failure kind (`ECONNREFUSED`, `http_503`, `closed`), never the message. */
  failureKind: string;
  /** The default relay's host name, "custom" for any other relay. */
  relayHost: string | null;
};

export type RelayOutageReporter = {
  /** A failure while the control link is down and this machine wants it up. */
  noteDown(facts: DownFacts): void;
  /** The control link opened: the outage is over and the next one may report. */
  noteUp(): void;
  /** Asleep, just woke, relay off, signed out, quitting: this time does not count. */
  pause(): void;
  /** The heartbeat: reports once the outage has lasted long enough. */
  check(): void;
};

// Never forward arbitrary uppercase tokens, server bodies or close reasons.
const NETWORK_CODE = /\b(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|ENETUNREACH|ENETDOWN|EHOSTUNREACH|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET)\b/;

export function relayFailureKind(closeCode: number | null, failure: string | null): string {
  const text = failure ?? "";
  const http = text.match(/^(?:Relay control upgrade failed with HTTP |Unexpected server response: |claim failed \()([1-5]\d\d)\b/);
  if (http) return `http_${http[1]}`;
  if (!RELAY_WRITTEN_FAILURE.test(text)) {
    const code = text.match(NETWORK_CODE);
    if (code) return code[1]!;
    if (/timed out|timeout/i.test(text)) return "timeout";
    if (/TLS|certificate|CERT_|SELF_SIGNED/i.test(text)) return "tls";
    if (/^relay (?:control (?:socket missed pong|unreachable)|end-to-end self-probe)/i.test(text)) return "liveness";
    if (text === "fetch failed") return "fetch";
  }
  return closeCode != null ? "closed" : "other";
}

function hostOf(relayUrl: string | null): string | null {
  if (!relayUrl) return null;
  try {
    // A self-hosted relay's name is the owner's own: only the default one is named.
    const host = new URL(relayUrl).host;
    return host === new URL(DEFAULT_ADE_TUNNEL_RELAY_URL).host ? host : "custom";
  } catch {
    return null;
  }
}

/** FNV-1a: the same machine key lands in the same sample on every run. */
function inSample(machineKey: string | null): boolean {
  if (!machineKey) return false;
  let hash = 0x811c9dc5;
  for (let index = 0; index < machineKey.length; index += 1) {
    hash ^= machineKey.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % RELAY_OUTAGE_SAMPLE_ONE_IN === 0;
}

export function createRelayOutageReporter(deps: {
  report(report: RelayOutageReport): void;
  /** False when the OS lists no network interface but loopback. */
  isNetworkUp(): boolean;
  /** This machine's relay key, for the sample; null when it has none. */
  machineKey(): string | null;
  /** This brain runs on a DAEX Cloud computer (`isAdeCloudComputer`). */
  isCloudComputer(): boolean;
  now?: () => number;
}): RelayOutageReporter {
  const now = deps.now ?? Date.now;
  /** The control socket opened at least once in this run. */
  let everUp = false;
  let downSinceMs: number | null = null;
  let reportedThisOutage = false;
  let lastReportAtMs: number | null = null;
  let lastCheckAtMs: number | null = null;
  let facts: DownFacts = {
    closeCode: null,
    failure: null,
    relayUrl: null,
  };

  return {
    noteDown(next) {
      facts = next;
      // A dial that found no route is this machine offline: that time does not count.
      if (NO_ROUTE_FAILURE.test(next.failure ?? "")) {
        downSinceMs = null;
        return;
      }
      downSinceMs ??= now();
    },
    noteUp() {
      everUp = true;
      downSinceMs = null;
      reportedThisOutage = false;
    },
    pause() {
      downSinceMs = null;
    },
    check() {
      const at = now();
      const previousCheckAtMs = lastCheckAtMs;
      lastCheckAtMs = at;
      if (downSinceMs == null || reportedThisOutage) return;
      if (previousCheckAtMs != null && at - previousCheckAtMs > FROZEN_GAP_MS) {
        downSinceMs = at;
        return;
      }
      if (at - downSinceMs < RELAY_OUTAGE_REPORT_AFTER_MS) return;
      if (!deps.isNetworkUp()) {
        downSinceMs = at;
        return;
      }
      if (facts.failure && isExpectedOutcomeText(facts.failure)) return;
      if (lastReportAtMs != null && at - lastReportAtMs < RELAY_OUTAGE_REPORT_MIN_INTERVAL_MS) return;
      // Never reached relay this run (a portal, proxy or firewall), a DAEX Cloud computer, or out of the sample.
      if (!everUp || deps.isCloudComputer() || !inSample(deps.machineKey())) return;
      reportedThisOutage = true;
      lastReportAtMs = at;
      deps.report({
        phase: facts.phase ?? (facts.closeCode == null ? "dial" : "close"),
        outageMs: at - downSinceMs,
        closeCode: facts.closeCode,
        failureKind: relayFailureKind(facts.closeCode, facts.failure),
        relayHost: hostOf(facts.relayUrl),
      });
    },
  };
}
