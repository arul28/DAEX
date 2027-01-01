import fs from "node:fs";
import path from "node:path";
import type { AdeRuntime } from "../../bootstrap";
import type { RuntimeActivitySummary } from "../../../../desktop/src/shared/types/core";
import { writeJsonAtomic } from "./atomicJson";

/**
 * The brain's clean idle exit: after the desktop app quits, a brain with
 * nothing to do and nobody who could reach it leaves, so the machine pays
 * 0 MB for DAEX instead of the ~115-145 MB an idle brain holds. The next
 * desktop launch, `daex` command or deeplink starts it again through the
 * service manager (the same path that wakes a stopped service today).
 *
 * The exit code is the whole contract with the supervisors:
 *
 * - `0` ({@link BRAIN_CLEAN_IDLE_EXIT_CODE}) only from this exit. launchd
 *   (`KeepAlive` = `{ SuccessfulExit: false }`), systemd
 *   (`RestartPreventExitStatus=0`), the Windows supervisor loop and the
 *   detached Linux supervisor all leave the brain stopped on it.
 * - {@link BRAIN_SUPERVISOR_RESTART_EXIT_CODE} (75, `EX_TEMPFAIL`) from every
 *   other orderly stop of a brain the service started: a stop signal, the
 *   `shutdown` request (Windows' cooperative restart, a desktop retiring an
 *   older brain), a lost socket, a memory-pressure or freshness restart. Each
 *   of those relied on the supervisor restarting a brain that exited, and
 *   still gets that.
 * - Crashes keep their own non-zero code (or signal), and restart as before.
 *
 * The windows and detached supervisors also require the sentinel
 * ({@link BRAIN_IDLE_EXIT_FILE}) naming the brain they just watched exit, so a
 * brain from before this change that exits 0 on a restart request is still
 * restarted. The macOS watchdog reads the same sentinel to leave a cleanly
 * exited brain alone instead of starting it again.
 *
 * Every condition below fails closed: a fact that cannot be read keeps the
 * brain running.
 */

export const BRAIN_CLEAN_IDLE_EXIT_CODE = 0;
/** `EX_TEMPFAIL` (sysexits.h): "try again later", i.e. restart me. */
export const BRAIN_SUPERVISOR_RESTART_EXIT_CODE = 75;

/**
 * How long after the desktop said it is quitting the brain waits before it
 * may leave: a window reload, a quick relaunch or a `daex` command right
 * after quit reconnects inside it and cancels the exit.
 */
export const BRAIN_CLEAN_IDLE_EXIT_GRACE_MS = 8_000;
/** How often a held exit looks again (a turn finishing, a terminal closing). */
export const BRAIN_CLEAN_IDLE_EXIT_RECHECK_MS = 30_000;
/**
 * A held exit waiting on a schedule (often hours away) or on an account
 * directory that could not answer looks again this rarely.
 */
export const BRAIN_CLEAN_IDLE_EXIT_SLOW_RECHECK_MS = 5 * 60_000;
/**
 * The longest the teardown after the decision may take before the brain exits
 * anyway, as a stop signal allows. Installers that find it mid-exit wait this
 * long at most (`awaitBrainCleanIdleExit`).
 */
export const BRAIN_CLEAN_IDLE_EXIT_FORCE_MS = 10_000;

/**
 * Written to the machine runtime dir when the brain decides on the clean idle
 * exit, before its teardown (so an installer can see a brain mid-exit);
 * cleared on every brain start. Supervisors also need exit code 0, which only
 * a finished teardown gives.
 */
export const BRAIN_IDLE_EXIT_FILE = "brain-idle-exit.json";

export type BrainIdleExitRecord = {
  pid: number;
  /** Wall-clock ms of the exit. */
  ts: number;
  reason: "clean_idle_exit";
};

export function brainIdleExitPath(runtimeDir: string): string {
  return path.join(runtimeDir, BRAIN_IDLE_EXIT_FILE);
}

export function writeBrainIdleExitRecord(runtimeDir: string, record: BrainIdleExitRecord): void {
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  writeJsonAtomic(brainIdleExitPath(runtimeDir), record, String(record.pid));
}

export function readBrainIdleExitRecord(runtimeDir: string): BrainIdleExitRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(brainIdleExitPath(runtimeDir), "utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const record = parsed as Partial<BrainIdleExitRecord>;
  const pid = Number(record.pid);
  const ts = Number(record.ts);
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(ts) || ts <= 0) return null;
  if (record.reason !== "clean_idle_exit") return null;
  return { pid, ts, reason: "clean_idle_exit" };
}

/**
 * A brain that starts is no longer cleanly exited: the watchdog judges it
 * again. Absent already is fine; any other failure throws, because a record
 * left behind keeps the watchdog from restarting this brain.
 */
export function clearBrainIdleExitRecord(runtimeDir: string): void {
  try {
    fs.unlinkSync(brainIdleExitPath(runtimeDir));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  }
}

/**
 * The exit code of a brain that finished in order. Only a brain the service
 * started exits {@link BRAIN_SUPERVISOR_RESTART_EXIT_CODE}: a hand-run
 * `daex serve`, an app's own brain and an embedded runtime have no supervisor
 * to read it and exit 0 as before. `supervised` null (the service manager did
 * not answer) is treated as supervised: a restart that was not needed costs a
 * start, a brain left down costs the person their phone and automations.
 */
export function brainOrderlyExitCode(args: { cleanIdleExit: boolean; supervised: boolean | null }): number {
  if (args.cleanIdleExit) return BRAIN_CLEAN_IDLE_EXIT_CODE;
  return args.supervised === false ? 0 : BRAIN_SUPERVISOR_RESTART_EXIT_CODE;
}

/**
 * Everything the gate reads. A `null` count or flag means it could not be
 * read, and holds the brain like a positive one.
 */
export type BrainCleanIdleExitFacts = {
  /** Started by this channel's launchd job, systemd unit or Windows supervisor. */
  supervised: boolean | null;
  embedded: boolean;
  /** A DAEX Cloud computer sleeps through its own rules; it never exits here. */
  cloudComputer: boolean;
  /** `performance.now()` when the last desktop said it is quitting; null when none did since a client last came. */
  desktopQuitNotedAtMs: number | null;
  nowMs: number;
  desktopClients: number;
  remoteClients: number;
  /** Any open connection on the brain's endpoints (a `daex` command, a window, a test). */
  openConnections: boolean;
  wakeHoldLeftMs: number;
  /** `readMachineRuntimeActivitySummary().idle` (turns, pending approvals, terminals, lane setups, PR watches, recordings). */
  activityIdle: boolean | null;
  activeAgentCliSessions: number | null;
  /** Soonest chat schedule, automation, wait, webhook wake or PR deadline; null when none. */
  nextScheduledWakeAtMs: number | null;
  /** The schedule read failed or timed out. */
  scheduledWakeUnknown: boolean;
  activeRemoteRuns: number | null;
  /** The loop watchdog's current command is `idle` (no tracked RPC in flight). */
  commandIdle: boolean;
  /** A device on any project's sync host right now. */
  syncPeersConnected: boolean | null;
  /** Phones and computers paired to this machine (`sync-paired-devices.json`). */
  pairedDevices: number | null;
  /** Signed in to a DAEX account. Alone it holds nothing: the account's other machines decide ({@link accountOtherMachines}). */
  accountSignedIn: boolean | null;
  /**
   * Signed in only: the account's machines other than this one (other
   * computers and DAEX Cloud computers) in a fresh account-directory answer.
   * 0 only when the directory answered and lists nothing but this machine;
   * null when it could not be asked, answered anything but a list, or this
   * machine's key is unknown. 0 also when it was never asked: not signed in,
   * or an earlier fact already holds the brain (that fact is the one reported).
   */
  accountOtherMachines: number | null;
  /**
   * Lane shares and share links this machine hosts in any registered project,
   * open or not (`LANE_SHARE_HOSTED_COUNT_SQL`): their guests reach it over the relay. 0 also
   * when never read (an earlier fact already holds the brain).
   */
  laneShares: number | null;
  /** Enabled automation rules that run here, in any booted project, personal chats or the scouts scope. */
  automations: number | null;
  /** Unlike a saved rule, a chat wait can expire without a client reconnecting. */
  eventWaits?: number | null;
  /** A booted project's Linear rules or Linear agent want events. */
  linearIngress: boolean | null;
  scouts: number | null;
  updateInFlight: boolean;
};

export type BrainCleanIdleExitDecision =
  | { exit: true }
  | { exit: false; blocker: BrainCleanIdleExitBlocker; retry: boolean };

/**
 * The product-analytics outcome of one quit (`brain_idle_exit`, feature
 * "updates"): the exit, or the coarse reason that kept the brain running.
 * Null for a transient hold (a client, a wake, an update, the grace window)
 * and for a brain that was never a candidate (embedded, unsupervised, cloud).
 */
export type BrainIdleExitAnalyticsOutcome =
  | "completed"
  | "hold_account_unknown"
  | "hold_other_devices"
  | "hold_devices"
  | "hold_automations"
  | "hold_work"
  | "hold_schedule";

export function brainIdleExitAnalyticsOutcome(blocker: BrainCleanIdleExitBlocker): BrainIdleExitAnalyticsOutcome | null {
  switch (blocker) {
    case "account_unknown": return "hold_account_unknown";
    case "account_other_devices":
    case "lane_shares": return "hold_other_devices";
    case "paired_devices":
    case "sync_peer_connected": return "hold_devices";
    case "automations":
    case "linear_ingress":
    case "scouts": return "hold_automations";
    case "work_running":
    case "remote_run": return "hold_work";
    case "scheduled_wake": return "hold_schedule";
    default: return null;
  }
}

/** How long a held exit waits before it looks again. */
function recheckDelayMs(blocker: BrainCleanIdleExitBlocker, recheckMs: number): number {
  // An account that could not be read (the directory offline or slow, the
  // stored session unreadable) is read again rarely: a directory look is a
  // network request. A hosted share changes over days (a link row ageing
  // out), and each look reads every project's database.
  return blocker === "scheduled_wake" || blocker === "account_unknown" || blocker === "lane_shares"
    ? Math.max(recheckMs, BRAIN_CLEAN_IDLE_EXIT_SLOW_RECHECK_MS)
    : recheckMs;
}

export type BrainCleanIdleExitBlocker =
  | "not_supervised"
  | "embedded"
  | "cloud_computer"
  | "no_desktop_quit"
  | "grace"
  | "client_connected"
  | "wake_hold"
  | "update_in_flight"
  | "work_running"
  | "scheduled_wake"
  | "remote_run"
  | "sync_peer_connected"
  | "paired_devices"
  /** Signed in, and the account's machine list (or the sign-in itself) could not be read. */
  | "account_unknown"
  /** Signed in, and the account has another computer or DAEX Cloud computer that reaches this one. */
  | "account_other_devices"
  | "lane_shares"
  | "automations"
  | "linear_ingress"
  | "scouts"
  /** The record could not be written; without it every supervisor would restart the brain. */
  | "exit_failed";

/**
 * Pure: whether the brain may make its clean idle exit now. `retry` false
 * means the brain stops polling: who it is, or a confirmed reason to stay
 * (another machine on the account, a pairing, an automation, a scout), which only a client can
 * change; an unreadable one is retried. The last client leaving still wakes one more look. `retry` true
 * means look again later (work finishing, a client leaving).
 */
export function decideBrainCleanIdleExit(facts: BrainCleanIdleExitFacts): BrainCleanIdleExitDecision {
  const hold = (blocker: BrainCleanIdleExitBlocker, retry = true): BrainCleanIdleExitDecision => ({ exit: false, blocker, retry });
  // Who the brain is: these never change for this process.
  if (facts.embedded) return hold("embedded", false);
  if (facts.cloudComputer) return hold("cloud_computer", false);
  if (facts.supervised !== true) return hold("not_supervised", false);
  // The quit itself.
  if (facts.desktopQuitNotedAtMs == null) return hold("no_desktop_quit", false);
  if (facts.nowMs - facts.desktopQuitNotedAtMs < BRAIN_CLEAN_IDLE_EXIT_GRACE_MS) return hold("grace");
  if (facts.desktopClients > 0 || facts.remoteClients > 0 || facts.openConnections) return hold("client_connected");
  if (facts.wakeHoldLeftMs > 0) return hold("wake_hold");
  if (facts.updateInFlight) return hold("update_in_flight");
  // Who could reach it after it left: kept alive for them. A confirmed setting
  // stops the polling (an idle machine with another device must not wake
  // every 30 s to re-read it); a value that could not be read is looked at
  // again. A signed-in account alone no longer holds: only another machine
  // on it (a computer, a DAEX Cloud computer), a paired device (every phone,
  // browser or computer that ever connected here, by pairing or by account,
  // has a pairing record) or a lane share can reach this one.
  if (facts.accountSignedIn == null) return hold("account_unknown");
  if (facts.accountSignedIn) {
    if (facts.accountOtherMachines == null) return hold("account_unknown");
    if (facts.accountOtherMachines !== 0) return hold("account_other_devices", false);
  }
  if (facts.pairedDevices !== 0) return hold("paired_devices", facts.pairedDevices == null);
  // Always looked at again: a link row ages out (or is adopted) with no
  // client event to wake the check.
  if (facts.laneShares !== 0) return hold("lane_shares");
  if (facts.syncPeersConnected !== false) return hold("sync_peer_connected");
  // What would stop running.
  if (facts.automations !== 0) return hold("automations", facts.automations == null);
  if (facts.eventWaits !== undefined && facts.eventWaits !== 0) return hold("scheduled_wake");
  if (facts.linearIngress !== false) return hold("linear_ingress", facts.linearIngress == null);
  if (facts.scouts !== 0) return hold("scouts", facts.scouts == null);
  if (facts.activityIdle !== true || facts.activeAgentCliSessions !== 0) return hold("work_running");
  if (facts.activeRemoteRuns !== 0 || !facts.commandIdle) return hold("remote_run");
  if (facts.scheduledWakeUnknown || facts.nextScheduledWakeAtMs != null) return hold("scheduled_wake");
  return { exit: true };
}

/** What the brain hands the gate to read its facts from (`cli.ts` wires them). */
export type BrainCleanIdleExitFactSources = {
  supervised: () => boolean | null;
  embedded: boolean;
  cloudComputer: () => boolean;
  presence: () => Pick<BrainCleanIdleExitFacts, "desktopClients" | "remoteClients" | "desktopQuitNotedAtMs" | "wakeHoldLeftMs">;
  openConnections: () => boolean;
  /** Wait for already booting personal chats and scouts before reading activity. */
  bootedRuntimes: () => Promise<AdeRuntime[]>;
  /** Sample projects synchronously with their blockers after the activity read. */
  readyProjectRuntimes: () => AdeRuntime[];
  /** `readMachineRuntimeActivitySummary` with the schedules read. */
  readActivity: () => Promise<RuntimeActivitySummary>;
  activeRemoteRuns: () => number;
  commandIdle: () => boolean;
  pairedDevices: () => number | null;
  /** Signed in to a DAEX account; null when the credential store could not be read. */
  accountSignedIn: () => boolean | null;
  /**
   * Signed in only: the account's machines other than this one
   * (`accountOtherMachines.ts`); null when unknown. Asked only after
   * every local fact is clear, so a held exit makes no request.
   */
  accountOtherMachines: () => Promise<number | null>;
  /** Lane shares and share links hosted across every registered project (`headlessHostedLaneShares.ts`); rejects when unknown. Read only when it decides. */
  hostedLaneShares: () => Promise<number>;
  /** Null when the scouts could not be started (unknown). */
  scouts: () => number | null;
  updateInFlight: () => boolean;
  /** Told when a fact could not be read (it then holds the brain). */
  onReadFailed?: (fact: string, error: unknown) => void;
};

export async function readBrainCleanIdleExitFacts(sources: BrainCleanIdleExitFactSources): Promise<BrainCleanIdleExitFacts> {
  /** A read that throws is unknown, which the gate treats like a positive answer. */
  const readOrNull = <T>(fact: string, read: () => T): T | null => {
    try {
      return read();
    } catch (error) {
      sources.onReadFailed?.(fact, error);
      return null;
    }
  };
  /** Sums a per-runtime count; any runtime that cannot answer makes the total unknown. */
  const perRuntime = (fact: string, read: (runtime: AdeRuntime) => number): number | null => {
    if (!runtimes) return null;
    let total = 0;
    for (const runtime of runtimes) {
      const count = readOrNull(fact, () => read(runtime));
      if (count == null) return null;
      total += count;
    }
    return total;
  };
  const presence = sources.presence();
  const otherRuntimes = await sources.bootedRuntimes().catch((error: unknown): AdeRuntime[] | null => {
    sources.onReadFailed?.("runtimes", error);
    return null;
  });
  const activity = await sources.readActivity().catch((error: unknown) => {
    sources.onReadFailed?.("activity", error);
    return null;
  });
  const runtimes = otherRuntimes && readOrNull("runtimes", () => [...sources.readyProjectRuntimes(), ...otherRuntimes]);
  const peers = perRuntime("sync_peers", (runtime) => runtime.syncService?.getHostService()?.getPeerStates().length ?? 0);
  const linear = perRuntime("linear_ingress", (runtime) => (runtime.linearIngressService?.wantsEvents() ? 1 : 0));
  const facts: BrainCleanIdleExitFacts = {
    supervised: sources.supervised(),
    embedded: sources.embedded,
    cloudComputer: sources.cloudComputer(),
    ...presence,
    nowMs: performance.now(),
    openConnections: sources.openConnections(),
    activityIdle: activity ? activity.idle : null,
    activeAgentCliSessions: activity ? activity.activeAgentCliSessions ?? 0 : null,
    nextScheduledWakeAtMs: activity?.nextScheduledWakeAtMs ?? null,
    // An idle summary always reads the schedules (a failed read reports "now");
    // no summary at all leaves them unknown.
    scheduledWakeUnknown: activity == null,
    activeRemoteRuns: readOrNull("remote_runs", sources.activeRemoteRuns),
    commandIdle: sources.commandIdle(),
    syncPeersConnected: peers == null ? null : peers > 0,
    pairedDevices: readOrNull("paired_devices", sources.pairedDevices),
    accountSignedIn: readOrNull("account", sources.accountSignedIn),
    // Filled in below, and only when it decides the exit.
    accountOtherMachines: 0,
    // Filled in below, and only when it decides the exit.
    laneShares: 0,
    eventWaits: perRuntime("event_waits", (runtime) => Number(runtime.automationService?.eventWaits?.hasActive() ?? false)),
    automations: perRuntime("automations", (runtime) => (runtime.automationService?.list() ?? [])
      .filter((rule) => rule.enabled !== false && rule.runsHere !== false).length),
    linearIngress: linear == null ? null : linear > 0,
    scouts: readOrNull("scouts", sources.scouts),
    updateInFlight: sources.updateInFlight(),
  };
  // Hosted shares are a database read per registered project, and the account
  // directory a network request: each is asked only when it decides the exit,
  // so a held exit (a turn running, a paired phone) asks neither.
  if (decideBrainCleanIdleExit(facts).exit) {
    facts.laneShares = await sources.hostedLaneShares().catch((error: unknown) => {
      sources.onReadFailed?.("lane_shares", error);
      return null;
    });
  }
  if (facts.accountSignedIn === true && decideBrainCleanIdleExit(facts).exit) {
    facts.accountOtherMachines = await sources.accountOtherMachines().catch((error: unknown) => {
      sources.onReadFailed?.("account_machines", error);
      return null;
    });
  }
  return facts;
}

/**
 * Drives the gate: armed by each desktop quit, it waits out the grace window,
 * then asks {@link decideBrainCleanIdleExit} and looks again every
 * {@link BRAIN_CLEAN_IDLE_EXIT_RECHECK_MS} while a held condition can still
 * clear (a turn finishing). The last client leaving after a quit wakes it at
 * once (still after the grace window), so a second socket of the quitting app
 * never delays the exit. A client that connects disarms it
 * (`desktopQuitNotedAtMs` goes null, which the next look reads). Calls
 * `onExit` at most once, unless it declines (returns false). Returns the stop.
 */
export function startBrainCleanIdleExitMonitor(args: {
  readFacts: () => Promise<BrainCleanIdleExitFacts>;
  onDesktopQuitNoted: (listener: () => void) => () => void;
  /** `performance.now()` of the standing desktop quit, or null. */
  readQuitNotedAtMs: () => number | null;
  /** Starts the exit; false when it could not (the brain stays and looks again). */
  onExit: () => boolean;
  /**
   * Synchronous last look right before `onExit`: the fact reads await, and a
   * client that connected meanwhile must still cancel the exit.
   */
  stillClear: () => boolean;
  logger: { info: (event: string, fields?: Record<string, unknown>) => void };
  /** Told once per quit: the exit, or the first lasting reason it was held. */
  report?: (outcome: BrainIdleExitAnalyticsOutcome) => void;
  recheckMs?: number;
  now?: () => number;
}): () => void {
  const recheckMs = args.recheckMs ?? BRAIN_CLEAN_IDLE_EXIT_RECHECK_MS;
  const now = args.now ?? (() => performance.now());
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let exited = false;
  let checking = false;
  /** A wake-up that arrived while a look was running: look again right after it. */
  let lookAgain = false;
  let lastBlocker: string | null = null;
  /** The quit (its timestamp) already reported, so one quit is one event. */
  let reportedQuitAtMs: number | null = null;
  const reportOnce = (outcome: BrainIdleExitAnalyticsOutcome | null): void => {
    const quitAt = args.readQuitNotedAtMs();
    if (!outcome || quitAt == null || quitAt === reportedQuitAtMs) return;
    reportedQuitAtMs = quitAt;
    try {
      args.report?.(outcome);
    } catch {
      // Analytics never changes the exit.
    }
  };
  const graceLeftMs = (): number | null => {
    const notedAt = args.readQuitNotedAtMs();
    return notedAt == null ? null : Math.max(0, BRAIN_CLEAN_IDLE_EXIT_GRACE_MS - (now() - notedAt));
  };
  const schedule = (delayMs: number): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void check();
    }, Math.max(0, delayMs));
    timer.unref?.();
  };
  const check = async (): Promise<void> => {
    if (stopped || exited) return;
    if (checking) {
      lookAgain = true;
      return;
    }
    checking = true;
    lookAgain = false;
    let decision: BrainCleanIdleExitDecision;
    let decidedQuitAtMs: number | null = null;
    try {
      const facts = await args.readFacts();
      decidedQuitAtMs = facts.desktopQuitNotedAtMs;
      decision = decideBrainCleanIdleExit(facts);
    } catch {
      decision = { exit: false, blocker: "work_running", retry: true };
    } finally {
      checking = false;
    }
    if (stopped || exited) return;
    // A newer quit (a client came, quit and left while the facts were read)
    // gets its own full grace window first.
    if (decision.exit && args.readQuitNotedAtMs() !== decidedQuitAtMs) lookAgain = true;
    else if (decision.exit && !args.stillClear()) {
      decision = { exit: false, blocker: "client_connected", retry: true };
    }
    if (decision.exit && !lookAgain) {
      args.logger.info("brain.clean_idle_exit", {});
      if (args.onExit()) {
        reportOnce("completed");
        exited = true;
        return;
      }
      decision = { exit: false, blocker: "exit_failed", retry: true };
    }
    if (decision.exit) {
      schedule(graceLeftMs() ?? 0);
      return;
    }
    reportOnce(brainIdleExitAnalyticsOutcome(decision.blocker));
    if (decision.blocker !== lastBlocker) {
      lastBlocker = decision.blocker;
      // Once per change, so a held exit explains itself in brain.jsonl without a line every 30 s.
      if (decision.blocker !== "grace") args.logger.info("brain.clean_idle_exit_held", { blocker: decision.blocker });
    }
    if (lookAgain) {
      schedule(graceLeftMs() ?? 0);
      return;
    }
    if (!decision.retry) return;
    schedule(decision.blocker === "grace" ? (graceLeftMs() ?? 0) + 50 : recheckDelayMs(decision.blocker, recheckMs));
  };
  const arm = (): void => {
    if (stopped || exited) return;
    const left = graceLeftMs();
    if (left == null) return;
    lastBlocker = null;
    if (checking) {
      lookAgain = true;
      return;
    }
    schedule(left);
  };
  const unsubscribe = args.onDesktopQuitNoted(arm);
  // A desktop can connect and quit while the brain is still starting, before
  // this subscription exists: that quit still counts.
  arm();
  return () => {
    stopped = true;
    unsubscribe();
    if (timer) clearTimeout(timer);
    timer = null;
  };
}

/**
 * For an installer that finds the service's brain running but not answering:
 * when that brain is the one making the clean idle exit (the record names it;
 * the brain writes it before its teardown), wait for it to go instead of
 * stopping it, so a desktop or `daex` command arriving mid-exit starts the
 * next brain the moment this one is gone. Polls every `pollMs` (100 ms), up to
 * `timeoutMs` (the exit's own 10 s cap plus margin). Returns whether it was
 * such a brain; the caller then re-reads the service state.
 */
export async function awaitBrainCleanIdleExit(args: {
  runtimeDir: string;
  pid: number | null | undefined;
  isAlive: (pid: number) => boolean;
  sleep: (ms: number) => Promise<void>;
  timeoutMs?: number;
  pollMs?: number;
  now?: () => number;
}): Promise<boolean> {
  if (!args.pid || readBrainIdleExitRecord(args.runtimeDir)?.pid !== args.pid) return false;
  const now = args.now ?? Date.now;
  const deadline = now() + (args.timeoutMs ?? BRAIN_CLEAN_IDLE_EXIT_FORCE_MS + 2_000);
  while (args.isAlive(args.pid) && now() < deadline) await args.sleep(args.pollMs ?? 100);
  return true;
}
