/**
 * Shared transport resilience for in-app provider and integration sign-ins
 * across Electron desktop and the hosted web client.
 *
 * Switching to another app or browser tab to approve OAuth can suspend timers
 * and drop the WebSocket to the machine running the sign-in. None of those
 * transient transport hiccups mean the host's sign-in failed:
 * - `isTransientSignInError` composes DAEX's canonical transport/host-wake
 *   classifiers and separates transient disconnects from definitive host
 *   refusals (e.g. "no longer running", unsupported action, invalid code).
 * - `useSignInPoll` chains status reads without overlap, pauses while the tab
 *   is hidden, wakes immediately on `visibilitychange` (visible) / `online`,
 *   supports dynamic per-tick delays (e.g. GitHub device auth `slow_down`),
 *   and classifies thrown errors into transient reconnect vs permanent failure.
 * - `retryTransientSignInCall` retries an idempotent code-submit RPC across a
 *   brief reconnect window right after the user switches back from the browser.
 * - `useActiveSignInLock` / `useHasActiveSignIn` keeps Settings' machine page
 *   from replacing an open sign-in sheet with `MachineUnavailableNotice` or
 *   swapping web account panels during a brief reconnect flicker.
 */
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { stripAnsiSequences } from "../../../../shared/ansiStrip";
import { sameMachineKey } from "../../../../shared/machineAddress";
import { machineScopePin } from "../../../../shared/machineScope";
import type { AuthTerminalProvider, OpenProjectBinding } from "../../../../shared/types";
import { useSettingsMachineScope } from "../SettingsMachineScope";
import { plainErrorText } from "../../../lib/plainError";
import { connectMachine } from "../../../lib/machineConnect";
import { adeCloudLaneComputersNow } from "../../../state/adeCloudLaneIndex";
import { adeCloudLaneMachineKey } from "../../../state/adeCloudLaneWake";
import { rootAppStoreApi } from "../../../state/appStore";
import {
  isMachineNeedsUpdateError,
  isTurnInFlightError,
  isUnavailableOnConnectedHostMessage,
  isUnknownAdeActionMessage,
  isUnsupportedAdeActionError,
  parseCodedErrorMessage,
} from "../../../../shared/codedError";
import {
  isRelayHostOfflineError,
  isRemoteCallNotSentError,
  isRemoteConnectStoppedError,
  isRemoteMachineAwayError,
  isRemoteOutcomeUnknownError,
  isRuntimeTransportTimeoutError,
  mayStillBeRunning,
} from "../../../../shared/runtimeErrors";
import { isProjectHostTransportDrop, readHostUnavailableDetails } from "../../../../shared/syncHostRecoveryUi";

const PERMANENT_CODES = new Set([
  "invalid_grant",
  "action_not_callable",
  "action_not_exposed",
  "machine_needs_update",
  "unsupported_action",
  "unpaired",
  "not_found",
  "cancelled",
  "canceled",
]);

const TRANSIENT_CODES = new Set([
  "host_unavailable",
  "not_connected",
  "disconnected",
  "connection_lost_outcome_unknown",
  "restoration_missing",
  "relay_host_offline",
  "timeout",
  "network",
  "ETIMEDOUT",
  "ECONNRESET",
  "ECONNREFUSED",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
]);

const PERMANENT_MESSAGE_PATTERN = /no longer running|invalid_grant|cannot manage provider accounts|not paired with|sign-in was cancelled|sign-in was canceled/i;
const TRANSIENT_MESSAGE_PATTERN = /host_unavailable|not connected|connection lost|connection closed|connection reset|reconnecting|disconnected|offline|timed out|\btimeout\b|can['’]t reach|cannot reach|unreachable|failed to fetch|load failed|network ?error|websocket|\bsocket\b|status could not be read from that machine|code could not be sent to that machine/i;

/**
 * True when an error comes from a dropped/reconnecting link, host restart, or
 * network timeout rather than a definitive host refusal of the sign-in.
 */
export function isTransientSignInError(error: unknown): boolean {
  if (!error) return false;
  if (
    isUnsupportedAdeActionError(error)
    || isMachineNeedsUpdateError(error)
    || isTurnInFlightError(error)
    || isRemoteConnectStoppedError(error)
  ) {
    return false;
  }
  const parsed = parseCodedErrorMessage(error);
  const code = parsed.code ?? "";
  if (code && PERMANENT_CODES.has(code)) return false;
  if (isUnknownAdeActionMessage(parsed.message) || isUnavailableOnConnectedHostMessage(parsed.message)) {
    return false;
  }
  if (PERMANENT_MESSAGE_PATTERN.test(parsed.message)) return false;
  if (
    readHostUnavailableDetails(error) !== null
    || isProjectHostTransportDrop(error)
    || isRemoteMachineAwayError(error)
    || isRemoteCallNotSentError(error)
    || isRelayHostOfflineError(error)
    || mayStillBeRunning(error)
  ) {
    return true;
  }
  if (code && TRANSIENT_CODES.has(code)) return true;
  if (error instanceof Error && error.name === "AbortError") return true;
  return TRANSIENT_MESSAGE_PATTERN.test(parsed.message);
}

const OUTCOME_UNKNOWN_CODES = new Set([
  "connection_lost_outcome_unknown",
  "timeout",
  "ETIMEDOUT",
  "ECONNRESET",
  "EPIPE",
]);
const OUTCOME_UNKNOWN_MESSAGE_PATTERN = /timed out|\btimeout\b|connection lost|connection closed|connection reset|outcome unknown/i;

/**
 * True when a transient transport failure occurred BEFORE the write could
 * execute on the host (e.g. socket offline, host restarting, relay host
 * offline, pre-dial backoff), so retrying the write cannot duplicate a
 * completed code submission or consume a one-time OAuth exchange twice.
 */
export function isPreDispatchSignInError(error: unknown): boolean {
  if (!isTransientSignInError(error)) return false;
  if (isRemoteOutcomeUnknownError(error) || isRuntimeTransportTimeoutError(error) || mayStillBeRunning(error)) {
    return false;
  }
  const parsed = parseCodedErrorMessage(error);
  if (parsed.code && OUTCOME_UNKNOWN_CODES.has(parsed.code)) return false;
  if (OUTCOME_UNKNOWN_MESSAGE_PATTERN.test(parsed.message)) return false;
  return true;
}

/** Default backoff waits (ms) when retrying a pasted-code submit during reconnect. */
export const SUBMIT_RECONNECT_WAITS_MS: readonly number[] = [800, 1_500, 2_500, 3_500];

/**
 * Retries `fn` across pre-dispatch transport failures (such as pasting a code
 * the instant the user switches back from Safari while the WebSocket is still
 * offline/reconnecting). Outcome-unknown / mid-flight timeout errors are NOT
 * retried by default so a write that already reached the host is never repeated.
 */
export async function retryTransientSignInCall<T>(
  fn: () => Promise<T>,
  options?: {
    waitsMs?: readonly number[];
    isCancelled?: () => boolean;
    shouldRetry?: (error: unknown) => boolean;
    onRetry?: () => void;
  },
): Promise<T> {
  const waits = options?.waitsMs ?? SUBMIT_RECONNECT_WAITS_MS;
  const shouldRetry = options?.shouldRetry ?? isPreDispatchSignInError;
  for (let index = 0; ; index += 1) {
    try {
      return await fn();
    } catch (error) {
      if (index >= waits.length || options?.isCancelled?.() || !shouldRetry(error)) {
        throw error;
      }
      options?.onRetry?.();
      const waitMs = waits[index] ?? 0;
      if (waitMs > 0) {
        await new Promise<void>((resolve) => {
          globalThis.setTimeout(resolve, waitMs);
        });
      }
      if (options?.isCancelled?.()) throw error;
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Active sign-in mount lock (prevents Settings from unmounting an open sign-in
// sheet on a transient `machine.online` or web `ownOn` reconnect flicker).
// ─────────────────────────────────────────────────────────────────────────────

/** Running sign-in sheets per computer: the Settings machine scope each runs under. */
const activeSignIns = new Map<string, number>();
const activeSignInListeners = new Set<() => void>();

function notifyActiveSignInListeners(): void {
  for (const listener of activeSignInListeners) listener();
}

function subscribeActiveSignIn(listener: () => void): () => void {
  activeSignInListeners.add(listener);
  return () => {
    activeSignInListeners.delete(listener);
  };
}

/** Holds the active sign-in mount lock for this scope's computer while `active` is true. */
export function useActiveSignInLock(active: boolean): void {
  const { machineId } = useSettingsMachineScope();
  useEffect(() => {
    if (!active) return undefined;
    activeSignIns.set(machineId, (activeSignIns.get(machineId) ?? 0) + 1);
    notifyActiveSignInListeners();
    return () => {
      const left = (activeSignIns.get(machineId) ?? 1) - 1;
      if (left > 0) activeSignIns.set(machineId, left);
      else activeSignIns.delete(machineId);
      notifyActiveSignInListeners();
    };
  }, [active, machineId]);
}

/**
 * True while a Settings sign-in sheet is running: on `machineId` when given
 * (a provider page shows several computers' parts at once), else on any.
 */
export function useHasActiveSignIn(machineId?: string): boolean {
  const read = useCallback(
    () => (machineId === undefined ? activeSignIns.size > 0 : (activeSignIns.get(machineId) ?? 0) > 0),
    [machineId],
  );
  return useSyncExternalStore(subscribeActiveSignIn, read, () => false);
}

/**
 * Polls a live sign-in on `intervalMs` without overlap, pausing while the page
 * is hidden (user switched tabs/apps) and firing immediately when the page
 * becomes visible or comes back online.
 *
 * - Returning `"stop"` from `poll` signals the flow reached a terminal state
 *   (completed/failed/expired), stopping the loop immediately and skipping any
 *   pending `onTimeout` check on that tick.
 * - Returning `false` from `poll` signals a transient reconnect so the next
 *   tick uses `reconnectIntervalMs` and `onReconnecting?.(true)` fires.
 * - Returning a positive `number` overrides the next delay in milliseconds
 *   (e.g. GitHub device auth `slow_down` backoff) and marks the tick healthy.
 * - When `poll` throws: if `isTransientSignInError(err)` is true, the loop
 *   calls `onReconnecting?.(true)` and retries on `reconnectIntervalMs`;
 *   otherwise it calls `onReconnecting?.(false)` and `onError?.(err)` and stops
 *   scheduling further ticks so a permanent refusal can never spin forever.
 */
export function useSignInPoll({
  active,
  intervalMs,
  reconnectIntervalMs = 1_500,
  immediate = false,
  timeoutMs,
  onTimeout,
  poll,
  onReconnecting,
  onError,
}: {
  active: boolean;
  intervalMs: number;
  reconnectIntervalMs?: number;
  immediate?: boolean;
  /** Optional overall deadline. Never expires while the tab is hidden without first running a final visible poll on return. */
  timeoutMs?: number;
  onTimeout?: () => void;
  poll: () => Promise<"stop" | boolean | number | void> | "stop" | boolean | number | void;
  onReconnecting?: (reconnecting: boolean) => void;
  onError?: (error: unknown) => void;
}): void {
  const pollRef = useRef(poll);
  pollRef.current = poll;
  const onReconnectingRef = useRef(onReconnecting);
  onReconnectingRef.current = onReconnecting;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const onTimeoutRef = useRef(onTimeout);
  onTimeoutRef.current = onTimeout;

  useEffect(() => {
    if (!active) return undefined;
    let cancelled = false;
    let timer: ReturnType<typeof globalThis.setTimeout> | null = null;
    let inFlight = false;
    let rerunOnSettle = false;
    let stoppedByFatalError = false;
    const deadlineAt = timeoutMs && timeoutMs > 0 ? Date.now() + timeoutMs : null;

    const clearTimer = () => {
      if (timer != null) {
        globalThis.clearTimeout(timer);
        timer = null;
      }
    };

    const isHidden = () => typeof document !== "undefined" && document.hidden;

    const schedule = (delayMs: number) => {
      if (cancelled || stoppedByFatalError || isHidden()) return;
      clearTimer();
      timer = globalThis.setTimeout(() => {
        timer = null;
        void run();
      }, delayMs);
    };

    const run = async () => {
      if (cancelled || stoppedByFatalError || isHidden()) return;
      if (inFlight) {
        rerunOnSettle = true;
        return;
      }
      inFlight = true;
      const pastDeadline = deadlineAt !== null && Date.now() >= deadlineAt;
      let nextDelayMs = intervalMs;
      let settledCleanly = false;
      try {
        const result = await pollRef.current();
        if (cancelled) return;
        if (result === "stop") {
          stoppedByFatalError = true;
          onReconnectingRef.current?.(false);
          return;
        }
        if (result === false) {
          onReconnectingRef.current?.(true);
          nextDelayMs = reconnectIntervalMs;
        } else {
          settledCleanly = true;
          onReconnectingRef.current?.(false);
          if (typeof result === "number" && Number.isFinite(result) && result > 0) {
            nextDelayMs = result;
          }
        }
      } catch (err) {
        if (cancelled) return;
        if (isTransientSignInError(err)) {
          onReconnectingRef.current?.(true);
          nextDelayMs = reconnectIntervalMs;
        } else {
          stoppedByFatalError = true;
          onReconnectingRef.current?.(false);
          onErrorRef.current?.(err);
          return;
        }
      } finally {
        inFlight = false;
      }
      if (cancelled || stoppedByFatalError || isHidden()) return;
      // Only expire after at least one visible poll check ran past the
      // deadline, so a sign-in completed while the tab was hidden is never
      // discarded as timed out before we read the host's completed status.
      if (pastDeadline || (deadlineAt !== null && Date.now() >= deadlineAt && settledCleanly)) {
        stoppedByFatalError = true;
        onReconnectingRef.current?.(false);
        onTimeoutRef.current?.();
        return;
      }
      if (rerunOnSettle) {
        rerunOnSettle = false;
        void run();
        return;
      }
      schedule(nextDelayMs);
    };

    const wake = () => {
      if (cancelled || stoppedByFatalError || isHidden()) return;
      clearTimer();
      void run();
    };

    const onVisibilityChange = () => {
      if (isHidden()) {
        clearTimer();
      } else {
        wake();
      }
    };

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("online", wake);
    }

    if (!isHidden()) {
      if (immediate) void run();
      else schedule(intervalMs);
    }

    return () => {
      cancelled = true;
      clearTimer();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("online", wake);
      }
    };
  }, [active, immediate, intervalMs, reconnectIntervalMs, timeoutMs]);
}

// Work on the accumulated stream, never on individual packets. Claude prints
// a blank line or its next prompt after the link. Do not publish a partial URL.
export function claudeLoginUrl(output: string): string | null {
  const text = stripAnsiSequences(output).replace(/\r\n?/g, "\n");
  const lines = text.split("\n");
  for (let i = lines.length - 2; i >= 0; i--) {
    const start = lines[i]!.match(/https:\/\/[^\s<>"']*/i)?.[0];
    if (!start) continue;
    let link = start;
    let next = i + 1;
    while (next < lines.length && /^[\w%&+./=?#~:-]+$/.test(lines[next]!.trim())) {
      link += lines[next++]!.trim();
    }
    if (next >= lines.length || /%(?:[\da-f]?)$/i.test(link)) continue;
    try {
      const url = new URL(link);
      if (next === lines.length - 1 && !lines[next]!.trim()) continue;
      if (!url.username && !url.password && !url.port && /(^|\.)(claude\.ai|anthropic\.com)$/i.test(url.hostname)
        && url.search && /auth|login/i.test(url.pathname)) return link;
    } catch { /* Another output chunk may finish the link. */ }
  }
  return null;
}

const CODEX_DEVICE_CODE_EXACT = /^[A-Z0-9]{4}-[A-Z0-9]{4,6}$/;
const CODEX_DEVICE_CODE_ALL = /\b[A-Z0-9]{4}-[A-Z0-9]{4,6}\b/g;

// Work on the accumulated stream from `codex login --device-auth`. Only publish
// a URL or device code once a subsequent line completes it so wrapped or
// half-streamed tokens are never surfaced prematurely.
export function codexDeviceAuthPrompt(output: string): { url: string | null; code: string | null } {
  const normalized = output
    .replace(/\u001b\[\d*(?:;\d*)?[Hf]/g, "\n")
    .replace(/\u001b\[\d*[ABEFde]/g, "\n")
    .replace(/\u001b\[\d*[CDGa`]/g, " ");
  const text = stripAnsiSequences(normalized).replace(/\r\n?/g, "\n");
  const lines = text.split("\n");

  let url: string | null = null;
  for (let i = lines.length - 2; i >= 0; i--) {
    const start = lines[i]!.match(/https:\/\/[^\s<>"']*/i)?.[0];
    if (!start) continue;
    let link = start;
    let next = i + 1;
    while (next < lines.length) {
      const part = lines[next]!.trim();
      if (!part || CODEX_DEVICE_CODE_EXACT.test(part) || !/^[\w%&+./=?#~:-]+$/.test(part)) break;
      link += part;
      next++;
    }
    if (next >= lines.length || /%(?:[\da-f]?)$/i.test(link)) continue;
    if (next === lines.length - 1 && !lines[next]!.trim()) continue;
    link = link.replace(/[).,;\]]+$/, "");
    try {
      const parsed = new URL(link);
      if (!parsed.username && !parsed.password && !parsed.port
        && /(^|\.)(openai\.com|chatgpt\.com)$/i.test(parsed.hostname)
        && (/(?:device|auth|login|codex|oauth)/i.test(parsed.pathname) || parsed.hostname.toLowerCase().startsWith("auth."))) {
        url = parsed.toString();
        break;
      }
    } catch { /* Another output chunk may finish the link. */ }
  }

  let code: string | null = null;
  // Only inspect completed lines (terminated by a newline) so a partial code at
  // the end of the buffer is never published before its remaining characters arrive.
  const completed = lines.slice(0, -1).join("\n").replace(/https:\/\/[^\s<>"']+/gi, " ");
  const matches = completed.match(CODEX_DEVICE_CODE_ALL);
  if (matches?.length) {
    code = matches[matches.length - 1]!;
  } else if (url) {
    try {
      const param = new URL(url).searchParams.get("user_code")?.trim();
      if (param && CODEX_DEVICE_CODE_EXACT.test(param)) code = param;
    } catch { /* ignore */ }
  }

  return { url, code };
}

const CLOUD_ASLEEP_OR_BACKOFF_PATTERN = /REMOTE_CONNECT_BACKOFF|the computer is asleep|service connection failed recently/i;
const STALE_PROVIDER_ACCOUNT_PATTERN = /This (?:Claude|Codex) account is no longer available\./i;
const LEGACY_CLAUDE_ACCOUNT_ERROR_PATTERN = /Choose a Claude account on this computer\./i;
/** Codex names its device-code endpoint in network and server errors too; those are not a refusal. */
const CODEX_SETTINGS_HINT_EXCLUSION_PATTERN = /error sending request|connection|network|dns|certificate|timed? ?out|status:? (?:429|5\d\d)/i;
const CODEX_SETTINGS_HINT_SIGNAL_PATTERN = /device.?code|device.?auth|\b403\b|forbidden|disabled|security settings|not enabled|not allowed/i;
const CLI_NOISE_LINE_PATTERN = /^(?:[─━═│┃┌┐└┘├┤┬┴┼╭╮╰╯•·▪▫▸▹▻►⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏\s]+|https?:\/\/\S+|[A-Z0-9]{4}-[A-Z0-9]{4,6}|follow these steps.*|1\.\s*open.*|2\.\s*enter.*|enter this one-time code.*|device codes are a common phishing target.*|never share this code.*|continue only if.*|welcome to codex.*|openai.s command-line coding agent|successfully logged in.*|waiting for.*|press enter.*)$/i;

export function isCloudComputerAsleepOrBackoffError(error: unknown): boolean {
  if (!error) return false;
  const code = typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code ?? "") : "";
  if (code === "REMOTE_CONNECT_BACKOFF") return true;
  const message = error instanceof Error ? error.message : String(error);
  return CLOUD_ASLEEP_OR_BACKOFF_PATTERN.test(message);
}

/** True when `pin` targets a DAEX Cloud computer that is currently asleep/offline. */
export function isCloudPinSleeping(pin: OpenProjectBinding | null | undefined): boolean {
  if (pin?.kind !== "remote") return false;
  const machineKey = adeCloudLaneMachineKey(pin);
  if (!machineKey) return false;
  const entry = rootAppStoreApi.getState().crossMachineLanesByMachineId[pin.targetId];
  if (entry?.online === true) return false;
  const computer = adeCloudLaneComputersNow().find((item) => sameMachineKey(item.machineKey, machineKey));
  if (computer) return computer.state !== "running";
  return entry?.online === false;
}

/**
 * Wake a sleeping DAEX Cloud computer before starting an explicit user-triggered
 * sign-in, returning an updated remote pin once connected. No-op for local or
 * non-Cloud computers, and never called passively.
 */
export async function ensureCloudSignInComputerAwake(
  pin: OpenProjectBinding | null | undefined,
  options?: { forceWake?: boolean },
): Promise<OpenProjectBinding | null> {
  if (!pin || pin.kind !== "remote") return pin ?? null;
  const machineKey = adeCloudLaneMachineKey(pin);
  if (!machineKey) return pin;
  if (!options?.forceWake && !isCloudPinSleeping(pin)) return pin;
  const address = await connectMachine(machineKey);
  if (address.kind !== "remote") return pin;
  return machineScopePin(address);
}

export function isStaleProviderAccountError(error: unknown): boolean {
  if (!error) return false;
  const message = error instanceof Error ? error.message : String(error);
  return STALE_PROVIDER_ACCOUNT_PATTERN.test(message);
}

export function translateAuthTerminalStartError(
  provider: AuthTerminalProvider,
  error: unknown,
  fallback: string,
): string {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (provider === "codex" && (LEGACY_CLAUDE_ACCOUNT_ERROR_PATTERN.test(message) || isUnsupportedAdeActionError(error))) {
    return "That computer runs an older DAEX that can’t sign in to Codex here. Update DAEX on it, then try again.";
  }
  return plainErrorText(error, fallback);
}

/** Extract the last meaningful diagnostic line from ANSI terminal output on failure. */
export function lastMeaningfulCliErrorLine(output: string): string | null {
  const text = stripAnsiSequences(output).replace(/\r\n?/g, "\n");
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!.trim().replace(/\s+/g, " ");
    if (!line || line.length < 4) continue;
    if (CLI_NOISE_LINE_PATTERN.test(line)) continue;
    return line.length > 220 ? `${line.slice(0, 219)}…` : line;
  }
  return null;
}

/**
 * Show the ChatGPT security settings link ONLY when the Codex CLI itself
 * says that device-code sign-in was refused — never on a host error (sleep,
 * connection, older DAEX, stale account), a network error or a plain exit.
 */
export function isCodexDeviceSettingsHintRelevant(
  failureKind: "cli-exit" | "host-error",
  message: string,
): boolean {
  return failureKind === "cli-exit"
    && !CODEX_SETTINGS_HINT_EXCLUSION_PATTERN.test(message)
    && CODEX_SETTINGS_HINT_SIGNAL_PATTERN.test(message);
}
