import { captureProblem } from "../../shared/sentry/capture";
import { forwardSignalToSentry } from "../../shared/sentry/logBridge";
import { BRAND } from "../../shared/brand";
import { parseCodedErrorMessage, STORAGE_FAULT_ERRNO_CODES, UNKNOWN_SYSTEM_ERRNO_PATTERN } from "../../shared/codedError";
import { expectedErrorKind } from "../../shared/expectedError";
import { isLocalRuntimeNotReady } from "../../shared/localRuntimeRootRefusal";
import { isRuntimeTransportTimeoutError } from "../../shared/runtimeErrors";
import type { LocalRuntimeStatus, RemoteRuntimeConnectionStatus } from "../../shared/types";

/**
 * Keeps trying a list's first load until it answers.
 *
 * Work's lists refresh on change events, and those only come once something
 * has loaded. A first load that failed (the machine was still restarting after
 * an update) left "No chats yet" on screen until ADE was reopened, with the
 * machine showing as connected the whole time. So a failed first load is
 * retried with a backoff, and at once when the tab's machine reconnects. A load
 * that works costs nothing here: no timer and no subscription start until one
 * fails, and all of it stops at the first success.
 *
 * Reads go through the tab's own binding, so the machine they ask is the
 * machine the list belongs to.
 */

const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000] as const;
/** Long enough that a machine restarting for an update is not reported as a bug. */
const REPORT_AFTER_FAILING_FOR_MS = 30_000;
/** Hard ceiling on suppressing local first-load timeout reports while a local brain repair is active. */
const MAX_LOCAL_REPAIR_SUPPRESSION_MS = 240_000;
/** Deterministic backend/DB failures (schema/IO/logic) report after one retry confirms it isn't a transient glitch. */
const REPORT_DETERMINISTIC_AFTER_ATTEMPTS = 2;
const ANALYTICS_DEDUPE_MS = 60 * 60 * 1_000;

export type FirstLoadSurface = "sessions" | "lanes";

export type SessionListTimeoutSource = "renderer_deadline" | "transport_timeout" | "other";

/** Dedicated error for the Work session list renderer read deadline. */
export class SessionListReadDeadlineError extends Error {
  constructor(message: string = "The session list read timed out.") {
    super(message);
    this.name = "SessionListReadDeadlineError";
  }
}

function classifySessionListTimeoutSource(error: unknown): SessionListTimeoutSource {
  if (error instanceof SessionListReadDeadlineError) return "renderer_deadline";
  if (isRuntimeTransportTimeoutError(error)) return "transport_timeout";
  return "other";
}

export type FirstLoadErrorClass =
  | "update_in_progress"
  | "project_switching"
  | "project_not_ready"
  | "connect_backoff"
  | "machine_unreachable"
  | "connection_lost"
  | "timeout"
  | "network"
  | "database_locked"
  | "storage_unreadable"
  | "database_schema"
  | "database_io"
  | "other";

export type FirstLoadFailureStatus = {
  /**
   * `"waiting"`: transient transport, restart, update, or lock wait where the
   * machine has not answered cleanly yet.
   * `"error"`: the machine answered with a deterministic backend/DB error
   * (never disguised as "Waiting for this machine to answer").
   */
  kind: "waiting" | "error";
  errorClass: FirstLoadErrorClass;
  /** Closed-vocabulary copy safe for UI display (never raw SQL or host addresses). */
  detail: string;
};

function captureFirstLoadOutcome(outcome: "completed" | "failed"): void {
  void window.ade?.analytics?.capture({
    event: "ade_feature_used",
    properties: { feature: "connections", action: "work_first_load", outcome },
    dedupeKey: `work_first_load:${outcome}`,
    minimumIntervalMs: ANALYTICS_DEDUPE_MS,
  }).catch(() => undefined);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? "");
}

function directErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "";
}

/**
 * A code DAEX authored. `macbook: refused` also parses as one, so it must be
 * snake_case. One in the message wins when it says more than the error's own:
 * the web client puts `command_failed` on every failure an older brain sends.
 */
function firstLoadErrorCode(error: unknown): string | null {
  const codes = [directErrorCode(error), parseCodedErrorMessage(errorText(error)).code ?? ""]
    .filter((code) => /^[a-z0-9]+(?:_[a-z0-9]+)+$/.test(code));
  return codes.find((code) => code in FIRST_LOAD_CLASS_BY_CODE)
    ?? codes.find((code) => code !== "command_failed")
    ?? null;
}

/** The brain's own verdicts (`KvDbOpenErrorCode`, `project_data_missing`): each is decided where the error's result code still exists. */
const FIRST_LOAD_CLASS_BY_CODE: Readonly<Record<string, FirstLoadErrorClass>> = {
  storage_read_failed: "storage_unreadable",
  storage_io_failed: "storage_unreadable",
  project_data_missing: "storage_unreadable",
  db_busy: "database_locked",
  db_integrity: "database_io",
  disk_full: "database_io",
};

/** SQLite I/O codes that mean damaged data or no memory, not a drive that stopped answering (`isSqliteIoError`). */
const SQLITE_IO_NOT_DRIVE_FAULT = /\bsqlite_ioerr_(?:short_read|nomem|data)\b/i;
const SQLITE_UNREADABLE = /\bsqlite_(?:ioerr|cantopen)(?:_[a-z]+)*\b|\bdisk i\/o error\b|\bunable to open database file\b/i;
const DRIVE_ERRNOS = [...STORAGE_FAULT_ERRNO_CODES].join("|");
/**
 * A file read the drive refused: as Node words it on every platform (`EIO: i/o
 * error, read`), or as the brain sends an internal error, with only its shape
 * (`internalErrorShape` in the brain's `jsonrpc.ts`). A socket fails with some
 * of the same errnos, and its syscall tells the two apart.
 */
const DRIVE_ERRNO = new RegExp(
  String.raw`\b(?:${DRIVE_ERRNOS}): |"errorCode":"(?:${DRIVE_ERRNOS})","syscall":"(?!connect|bind|listen|accept|getaddrinfo|send|recv|shutdown)`,
);
/** How Node words a socket's failure, behind any wrapper: `connect EHOSTDOWN 10.0.0.2:22`. A file's says `EIO: …, read`. */
const SOCKET_FAILURE = new RegExp(String.raw`\b[a-z]+ (?:${DRIVE_ERRNOS})\b(?!:)`);
/** `StorageNotAnsweringError` and `projectDataMissingMessage`, from a brain whose code did not cross. */
const STORAGE_SENTENCE = /\bcan't read .+ right now: it is not answering\.|\bThe project folder .+ isn't there\. Plug its drive in\b|\bdata for this project is missing from\b/;

function isDriveFailure(error: unknown, message: string): boolean {
  return SQLITE_UNREADABLE.test(message)
    || DRIVE_ERRNO.test(message)
    || UNKNOWN_SYSTEM_ERRNO_PATTERN.test(message)
    // The web client keeps the errno only as the error's code.
    || (STORAGE_FAULT_ERRNO_CODES.has(directErrorCode(error)) && !SOCKET_FAILURE.test(message));
}

/**
 * What kind of failure it was, from the brain's code, then ADE's own wordings.
 * The message itself stays off the report: an SSH failure names the address it
 * dialed, and a SQLite error names SQL fragments or paths.
 */
export function classifyFirstLoadError(error: unknown): FirstLoadErrorClass {
  // The throw site's own mark decides first, as it does in expectedFailure.ts.
  if (expectedErrorKind(error) === "network") return "network";
  const code = firstLoadErrorCode(error) ?? "";
  const byCode = FIRST_LOAD_CLASS_BY_CODE[code];
  if (byCode) return byCode;
  // Without the statement a failed query carries: its own words (`timeout_ms`) name no failure.
  const message = errorText(error).replace(/\s*\[sql=[\s\S]*$/, "");
  if (STORAGE_SENTENCE.test(message)) return "storage_unreadable";
  if (/applying an update/i.test(message)) return "update_in_progress";
  if (/project is switching/i.test(message)) return "project_switching";
  if (isLocalRuntimeNotReady(message)) return "project_not_ready";
  if (/connection failed recently/i.test(message)) return "connect_backoff";
  if (/can't reach|transport unavailable/i.test(message)) return "machine_unreachable";
  if (/service connection (?:closed|failed)/i.test(message)) return "connection_lost";
  if (/timed? out|timeout/i.test(message)) return "timeout";
  // A browser fetch that got no answer (ADE Web offline or on a dropped network),
  // or an older web client's unmarked lanes fallback (expectedFailure.ts keeps the text).
  if (
    /failed to fetch|networkerror|load failed|network request failed/i.test(message)
    || /^This machine didn't send this project's lanes\. Reconnect, or open the project again\.$/.test(message)
  ) {
    return "network";
  }
  if (/\bdatabase (?:table )?is (?:locked|busy)\b|\bsqlite_(?:busy|locked)(?:_[a-z]+)*\b/i.test(message)) return "database_locked";
  if (/\b(?:no such table|no such column|sqlite_schema)\b/i.test(message)) return "database_schema";
  if (
    SQLITE_IO_NOT_DRIVE_FAULT.test(message)
    // An older brain opens a project with this bare name only for damaged data:
    // its drive failures say `storage_io_failed`.
    || (code === "db_open_failed" && /\bsqlite_ioerr\b/.test(message))
    || /\b(?:sqlite_full|sqlite_corrupt|database disk image is malformed|no space left)\b/i.test(message)
  ) {
    return "database_io";
  }
  return isDriveFailure(error, message) ? "storage_unreadable" : "other";
}

const TRANSIENT_FIRST_LOAD_CLASSES: ReadonlySet<FirstLoadErrorClass> = new Set([
  "update_in_progress",
  "project_switching",
  "project_not_ready",
  "connect_backoff",
  "machine_unreachable",
  "connection_lost",
  "timeout",
  "network",
  "database_locked",
]);

/**
 * The computer's own state, however long it lasts: a drive that is unplugged,
 * asleep or behind a permission prompt, or another process holding the
 * database. Never an issue; the signal below and the main process's
 * `ipc.expected.*` line keep the record. Damaged data is `database_io`, and is
 * still reported.
 */
const ENVIRONMENT_FIRST_LOAD_CLASSES: ReadonlySet<FirstLoadErrorClass> = new Set([
  "storage_unreadable",
  "database_locked",
]);

function describeFirstLoadFailure(error: unknown, targetId: string | null): FirstLoadFailureStatus {
  const errorClass = classifyFirstLoadError(error);
  // Local database failures happen independently of network state; never mask
  // them behind "Waiting for this machine to answer" when offline.
  if (errorClass === "database_schema") {
    return {
      kind: "error",
      errorClass,
      detail: "This project's local database needs an update or restart before chats can load.",
    };
  }
  if (errorClass === "storage_unreadable") {
    return {
      kind: "error",
      errorClass,
      detail: `${BRAND.NAME} can't read this project's data. Check that the project's drive is connected and that ${BRAND.NAME} is allowed to use its folder. Your chats show up once it can be read.`,
    };
  }
  if (errorClass === "database_io") {
    return {
      kind: "error",
      errorClass,
      detail: "DAEX couldn't read this project's database on disk.",
    };
  }
  const errorCode = firstLoadErrorCode(error);
  const browserOffline = typeof navigator !== "undefined" && navigator.onLine === false;
  const reconnecting = Boolean(targetId) && errorCode === "not_connected";
  if (TRANSIENT_FIRST_LOAD_CLASSES.has(errorClass) || browserOffline || reconnecting) {
    return {
      kind: "waiting",
      errorClass,
      detail: "Your chats will show up as soon as it does",
    };
  }
  return {
    kind: "error",
    errorClass,
    detail: "This machine returned an error while loading chats.",
  };
}

async function readConnection(targetId: string | null): Promise<RemoteRuntimeConnectionStatus | null> {
  if (!targetId) return null;
  try {
    const snapshot = await window.ade.remoteRuntime.getConnectionSnapshot();
    return snapshot.connections.find((connection) => connection.target.id === targetId) ?? null;
  } catch {
    // The report goes without the connection details; the state reads as unknown.
    return null;
  }
}

async function readLocalRuntimeStatus(): Promise<LocalRuntimeStatus | null> {
  try {
    const info = await window.ade?.app?.getInfo?.();
    return info?.localRuntime ?? null;
  } catch {
    return null;
  }
}

export function isLocalBrainRepairActive(
  localRuntime: LocalRuntimeStatus | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  const repair = localRuntime?.repairing;
  if (!repair) return false;
  if (localRuntime.serviceInstall?.state === "failed") return false;
  const startedAtMs = Date.parse(repair.startedAt);
  const deadlineAtMs = Date.parse(repair.deadlineAt);
  if (!Number.isFinite(startedAtMs) || !Number.isFinite(deadlineAtMs)) return false;
  if (nowMs >= deadlineAtMs) return false;
  if (nowMs - startedAtMs > MAX_LOCAL_REPAIR_SUPPRESSION_MS) return false;
  return true;
}

export function runFirstLoadWithRetry(args: {
  surface: FirstLoadSurface;
  /** The machine the list is read from when that is not this computer. */
  targetId: string | null;
  load: (attempt: number) => Promise<unknown>;
  onRetryingChange?: (retrying: boolean) => void;
  onStatusChange?: (status: FirstLoadFailureStatus | null) => void;
  onRetryReady?: (retry: (() => void) | null) => void;
}): () => void {
  const { surface, targetId, load, onRetryingChange, onStatusChange, onRetryReady } = args;
  const bindingKind = targetId ? "remote" : "local";
  let cancelled = false;
  let loaded = false;
  let inFlight = false;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let wakeRequested = false;
  let firstFailedAtMs: number | null = null;
  let lastError: unknown = null;
  let waitingReported = false;
  let issueReported = false;
  let reportInFlight = false;
  let targetWasConnected = false;
  let stopWatching: (() => void) | null = null;

  const clearTimer = () => {
    if (timer != null) clearTimeout(timer);
    timer = null;
  };
  const stop = () => {
    clearTimer();
    stopWatching?.();
    stopWatching = null;
  };

  const details = async () => {
    const [connection, localRuntime] = await Promise.all([
      readConnection(targetId),
      targetId ? Promise.resolve(null) : readLocalRuntimeStatus(),
    ]);
    const localRepairActive = !targetId && isLocalBrainRepairActive(localRuntime);
    const errorSnapshot = lastError;
    const errorClass = classifyFirstLoadError(errorSnapshot);
    return {
      connection,
      localRuntime,
      localRepairActive,
      errorSnapshot,
      fields: {
        surface,
        bindingKind,
        attempts: attempt,
        failingMs: firstFailedAtMs == null ? 0 : Date.now() - firstFailedAtMs,
        windowUptimeMs: Math.round(performance.now()),
        errorCode: firstLoadErrorCode(errorSnapshot),
        errorClass,
        connectionState: connection?.state ?? localRuntime?.connectionState ?? null,
        // The same id as this machine's `remote.connect_failed` for that dial.
        correlationId: connection?.lastErrorInfo?.correlationId ?? connection?.route?.correlationId ?? null,
        failure: connection?.lastErrorInfo?.failure ?? null,
        routeKind: connection?.route?.kind ?? null,
        peerVersion: connection?.version ?? null,
        ...(!targetId && localRuntime ? {
          localRepairActive,
          localRepairReason: localRuntime.repairing?.reason ?? null,
          localServiceInstallState: localRuntime.serviceInstall?.state ?? null,
          localServiceHealthState: localRuntime.serviceHealth?.state ?? null,
        } : {}),
      },
    };
  };

  const reportStillFailing = async () => {
    const { connection, localRepairActive, errorSnapshot, fields } = await details();
    // It loaded, or its window went away, while the details were read.
    if (cancelled || loaded) return;
    if (!waitingReported) captureFirstLoadOutcome("failed");
    // A machine that is really offline, a brain mid-update, a drive that does
    // not answer, or a local brain actively inside its bounded repair window
    // is not a bug. One that is connected, or whose repair failed/expired,
    // should have answered by now, so a failure that persists past repair gets
    // its issue then.
    const offline = fields.errorClass === "network" || (typeof navigator !== "undefined" && navigator.onLine === false);
    // `not_connected` is the web sync client saying it is reconnecting to that
    // machine. The connection snapshot can still read "connected" for that
    // moment (ADE-WEB-B: every fetch failing, snapshot "connected"), so the
    // error's own code counts as the machine being away.
    const reconnecting = Boolean(targetId) && fields.errorCode === "not_connected";
    const repairingLocal = localRepairActive && TRANSIENT_FIRST_LOAD_CLASSES.has(fields.errorClass);
    if (
      fields.errorClass === "update_in_progress"
      || ENVIRONMENT_FIRST_LOAD_CLASSES.has(fields.errorClass)
      || repairingLocal
      || offline
      || reconnecting
      || (targetId && connection?.state !== "connected")
    ) {
      if (!waitingReported) forwardSignalToSentry("work.first_load_waiting", fields, surface);
      waitingReported = true;
      return;
    }
    issueReported = true;
    const extra = surface === "sessions" && bindingKind === "local" && fields.errorClass === "timeout"
      ? { ...fields, sessionListTimeoutSource: classifySessionListTimeoutSource(errorSnapshot) }
      : fields;
    captureProblem(`Work ${surface} list could not load`, {
      fingerprint: ["work", "first_load_failed", surface, bindingKind, fields.errorClass],
      tags: {
        "work.first_load": surface,
        "binding.kind": bindingKind,
        "first_load.error_class": fields.errorClass,
      },
      extra,
      handled: true,
    });
  };

  const reportRecovered = async () => {
    const { fields } = await details();
    captureFirstLoadOutcome("completed");
    forwardSignalToSentry("work.first_load_recovered", fields, surface, "info");
  };

  const attemptLoad = () => {
    clearTimer();
    if (cancelled || loaded || inFlight) return;
    // Hidden windows read nothing; the timer comes round again.
    if (attempt > 0 && document.visibilityState === "hidden") {
      scheduleRetry();
      return;
    }
    inFlight = true;
    attempt += 1;
    // Started in the caller's own tick, as a plain load would be.
    let pending: Promise<unknown>;
    try {
      pending = load(attempt);
    } catch (error) {
      pending = Promise.reject(error);
    }
    void pending.then(onLoaded, onFailed);
  };

  const scheduleRetry = () => {
    timer = setTimeout(attemptLoad, RETRY_DELAYS_MS[Math.min(attempt - 1, RETRY_DELAYS_MS.length - 1)]);
  };

  // A wake that lands during an attempt is held until that attempt ends.
  const wake = () => {
    if (inFlight) wakeRequested = true;
    else attemptLoad();
  };

  const watchForWakes = () => {
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") wake();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    const stopWatchingConnection = targetId
      ? window.ade?.remoteRuntime?.onConnectionSnapshotChanged?.((snapshot) => {
        const connected = snapshot.connections.some(
          (connection) => connection.target.id === targetId && connection.state === "connected",
        );
        const justConnected = connected && !targetWasConnected;
        targetWasConnected = connected;
        if (justConnected) wake();
      })
      : window.ade?.app?.onRuntimeStatusChanged?.((status) => {
        const connected = status.connectionState === "connected";
        const justConnected = connected && !targetWasConnected;
        targetWasConnected = connected;
        if (justConnected) wake();
      });
    stopWatching = () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      stopWatchingConnection?.();
    };
    // The attempt that just failed may have hung across the reconnect itself,
    // before anything was listening for it.
    if (targetId) {
      void readConnection(targetId).then((connection) => {
        if (cancelled || loaded || connection?.state !== "connected" || targetWasConnected) return;
        targetWasConnected = true;
        wake();
      });
    } else {
      void readLocalRuntimeStatus().then((localRuntime) => {
        if (cancelled || loaded || localRuntime?.connectionState !== "connected" || targetWasConnected) return;
        targetWasConnected = true;
        wake();
      });
    }
  };

  const onLoaded = () => {
    inFlight = false;
    wakeRequested = false;
    loaded = true;
    if (cancelled) return;
    stop();
    if (firstFailedAtMs == null) return;
    onRetryingChange?.(false);
    onStatusChange?.(null);
    onRetryReady?.(null);
    void reportRecovered().catch(() => undefined);
  };

  let lastStatusKey = "";
  const onFailed = (error: unknown) => {
    inFlight = false;
    if (cancelled) return;
    lastError = error;
    const status = describeFirstLoadFailure(error, targetId);
    const statusKey = `${status.kind}:${status.errorClass}`;
    if (firstFailedAtMs == null) {
      firstFailedAtMs = Date.now();
      onRetryingChange?.(true);
      onRetryReady?.(wake);
      watchForWakes();
    }
    if (statusKey !== lastStatusKey) {
      lastStatusKey = statusKey;
      onStatusChange?.(status);
    }
    const shouldReportNow = status.kind === "error"
      ? attempt >= REPORT_DETERMINISTIC_AFTER_ATTEMPTS
      : Date.now() - firstFailedAtMs >= REPORT_AFTER_FAILING_FOR_MS;
    if (!issueReported && !reportInFlight && shouldReportNow) {
      reportInFlight = true;
      void reportStillFailing()
        .catch(() => undefined)
        .finally(() => {
          reportInFlight = false;
        });
    }
    if (wakeRequested) {
      wakeRequested = false;
      attemptLoad();
      return;
    }
    scheduleRetry();
  };

  attemptLoad();
  return () => {
    cancelled = true;
    stop();
    if (firstFailedAtMs != null) {
      onRetryingChange?.(false);
      onStatusChange?.(null);
      onRetryReady?.(null);
    }
  };
}
