import v8 from "node:v8";
import vm from "node:vm";
import type { AdeRuntime } from "../../bootstrap";
import { CALM_LOOP_SHARE, loopBusyShareSince, loopMark } from "../../../../desktop/src/main/services/power/wakeSettle";
import type { Logger } from "../../../../desktop/src/main/services/logging/logger";
import { brainLogPath } from "../projects/machineLayout";
import { createBrainLogger } from "./brainLogger";
import { setBrainLoopWatchdogDormant } from "./brainLoopWatchdog";
import { summarizeRuntimeActivity } from "./runtimeWorkSummary";

/**
 * Memory a brain gives back while nobody uses it.
 *
 * The brain keeps running after the app quits (phones, automations, sync and
 * chats need it), so what it holds then is what the machine pays for ADE with
 * no window open. Two stages, both for the clients that use this brain: a
 * desktop window, and a connection from another machine (a phone, another
 * computer, the web app, another machine's agents), which arrives as a
 * paired channel with a device id.
 *
 * 1. After the last desktop window leaves: each project's history for windows
 *    (`releaseHistory`), as before.
 * 2. After the last desktop window AND the last connection from another
 *    machine leave, with no chat running and no device on a project's sync
 *    host: each project database's statement cache, page cache and export
 *    thread (`AdeDb.releaseMemory`), each project's desktop helper
 *    (`ade-desktop-driver`) when no lane screen or recording uses it, the
 *    cached chat state files (`releaseIdleStateCaches`), then a
 *    full garbage collection that
 *    returns the freed heap pages to the system. V8 does not shrink an idle
 *    heap by itself: in a probe, an idle Node process kept every freed page
 *    for the whole minute, and one collection took it from 316 to 105 MB.
 *
 * Beside the two stages, idle agent processes: while no desktop window and no
 * other machine is connected (and no device is on a project's sync host), a
 * chat whose turn ended at least `UNATTENDED_AGENT_IDLE_MS` ago gives back its
 * provider process (`releaseUnattendedRuntimes`) instead of keeping it for the
 * full three-minute idle window. Nobody can read or answer it then, and each
 * process is a provider CLI or SDK worker of 100 to 500 MB. A running turn,
 * a pending approval and background work keep theirs. The next send resumes
 * the same conversation from a cold start.
 *
 * Nothing here stops a service or drops data: project scopes stay open (their
 * PR polling, automations, Linear ingress, push and sync host keep working),
 * and every dropped piece rebuilds on its next use. Stage 2 waits while a
 * chat runs, so a running turn never pays for rebuilt caches; it checks again
 * every 15 s until it runs or a client returns. It runs at most every ten
 * minutes, apart from the first time after a window left. On a DAEX Cloud
 * computer, every release here also waits two minutes after a wake
 * (`holdIdleReleaseAfterWake`).
 */

export type IdleMemorySources = {
  /** The project runtimes that are open now. */
  listRuntimes: () => AdeRuntime[];
};

// Long enough for a window reload or quick reconnect to cancel via
// `noteUserClientOpened`, short enough that quitting DAEX returns idle caches
// and V8 heap pages to the OS within ~3 s.
const RELEASE_DELAY_MS = 3_000;
const RETRY_WHILE_BUSY_MS = 15_000;
/**
 * Stage 2 runs at most this often, except the first time after a desktop
 * window left: a phone that opens and closes short channels in the
 * background must not cost a full collection each time.
 */
const MIN_IDLE_RELEASE_INTERVAL_MS = 10 * 60_000;
/**
 * How long a finished chat keeps its provider process once nobody is
 * connected. Long enough for a window reload, rapid desktop relaunch, or phone
 * reconnect to come back first; short enough that idle 150-500 MB provider
 * processes are reclaimed promptly once unattended.
 */
const UNATTENDED_AGENT_IDLE_MS = 15_000;
/** How often the unattended release looks again while a chat still runs. */
const UNATTENDED_AGENT_RECHECK_MS = 10_000;
/**
 * After the desktop quit, a turn that was kept running gives back its
 * provider process this soon after it ends (its done event committed, its
 * chat back to idle), not after the unattended release's 15 s idle wait and
 * 10 s recheck. Retried a few times, as a chat can read busy for a moment
 * after its done event.
 */
const QUIT_TURN_SETTLED_RELEASE_MS = [1_500, 4_000, 10_000] as const;
/**
 * The settling turn's own last events land a few milliseconds after its
 * settle (measured: about 7 ms), so activity this soon after the settle still
 * belongs to it; anything later (a new send) keeps its chat's process.
 */
const QUIT_TURN_SETTLE_TRAIL_MS = 250;
/** `ADE_BRAIN_IDLE_MEMORY_RELEASE=0` turns stage 2 off, for a comparison run. */
const IDLE_RELEASE_ENV = "ADE_BRAIN_IDLE_MEMORY_RELEASE";

/**
 * After a DAEX Cloud computer wakes, its links from before the sleep close
 * (dead in the sleep), so the brain reads "nobody is connected" while the
 * person who woke it reconnects or their queued message comes in. Its memory
 * also comes back slowly at first: a full collection that walks the heap took
 * 17.9 s right after a wake, and the released provider process had to start
 * cold for that message. Every release here (history, stage 2, unattended
 * agents) waits this long after a wake.
 */
const WAKE_HOLD_MS = 2 * 60_000;

/**
 * Stage 2 ends in a full collection that holds the main thread: about 0.5 s
 * on an idle 4-core DAEX Cloud computer, and 2.2 s measured in the minute
 * after a wake, when the links from before the sleep close (so the brain
 * reads "nobody is connected") while every overdue timer, the reconnecting
 * clients and the queued webhooks all run at once. It waits until the main
 * thread was calm (`CALM_LOOP_SHARE`) over a wait of exactly this long.
 */
const LOOP_PROBE_MS = 3_000;

let desktopClients = 0;
let remoteClients = 0;
let historyTimer: ReturnType<typeof setTimeout> | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let agentTimer: ReturnType<typeof setTimeout> | null = null;
let quitTurnTimer: ReturnType<typeof setTimeout> | null = null;
/** When the latest turn settled after the desktop quit (wall clock, as chat activity is). */
let quitTurnSettledAtMs = 0;
let latestSources: IdleMemorySources | null = null;
let lastIdleReleaseAtMs = Number.NEGATIVE_INFINITY;
let desktopQuitReleasedAtMs = Number.NEGATIVE_INFINITY;
let desktopLeftSinceIdleRelease = false;
/** Unattended agents went since the last Stage 2: their teardown left garbage, so the next one skips the ten-minute wait. */
let agentsReleasedSinceIdleRelease = false;
let wakeHoldUntilMs = 0;
/**
 * `performance.now()` when the last desktop window said it is quitting, until
 * any client connects again. Read by the clean idle exit
 * (`brainCleanIdleExit.ts`), the only thing that may end the brain after a quit.
 */
let desktopQuitNotedAtMs: number | null = null;
const desktopQuitListeners = new Set<() => void>();

export type BrainClientPresence = {
  desktopClients: number;
  remoteClients: number;
  desktopQuitNotedAtMs: number | null;
  wakeHoldLeftMs: number;
};

/** Who uses this brain now, for the clean idle exit's gate. */
export function readBrainClientPresence(): BrainClientPresence {
  return { desktopClients, remoteClients, desktopQuitNotedAtMs, wakeHoldLeftMs: wakeHoldLeftMs() };
}

function notifyDesktopQuitListeners(): void {
  for (const listener of [...desktopQuitListeners]) {
    try {
      listener();
    } catch {
      // A listener never blocks the quit's memory release or a disconnect.
    }
  }
}

/**
 * Told each time a desktop says it is quitting, again each time the last
 * client leaves while that quit still stands (a second socket of the quitting
 * app, a probe, or a phone closing after it), and when a turn that quit kept
 * running ends ({@link noteAgentTurnSettled}), so the clean idle exit looks
 * at once instead of at its next recheck. Returns the unsubscribe.
 */
export function onDesktopQuitNoted(listener: () => void): () => void {
  desktopQuitListeners.add(listener);
  return () => {
    desktopQuitListeners.delete(listener);
  };
}

/**
 * A cloud computer woke (or shows a sign of it): no idle release for
 * {@link WAKE_HOLD_MS}. Measured on the monotonic clock: a wake often steps
 * the wall clock, and a step back must not stretch the hold.
 */
export function holdIdleReleaseAfterWake(): void {
  wakeHoldUntilMs = Math.max(wakeHoldUntilMs, performance.now() + WAKE_HOLD_MS);
}

/** How long a release due now waits for a wake's hold; 0 when none holds. */
function wakeHoldLeftMs(): number {
  return Math.max(0, wakeHoldUntilMs - performance.now());
}

export type UserClientKind = "desktop" | "remote";

export function noteUserClientOpened(kind: UserClientKind): void {
  setBrainLoopWatchdogDormant(false);
  // Any client back (a relaunch, a reload, a phone) cancels a pending clean idle exit.
  desktopQuitNotedAtMs = null;
  if (kind === "desktop") {
    desktopClients += 1;
    if (historyTimer) clearTimeout(historyTimer);
    historyTimer = null;
  } else {
    remoteClients += 1;
  }
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
  if (agentTimer) clearTimeout(agentTimer);
  agentTimer = null;
  if (quitTurnTimer) clearTimeout(quitTurnTimer);
  quitTurnTimer = null;
}

/**
 * `sources` is null for a connection whose scopes end with it (a test
 * harness, an embedded runtime): it has no shared history to give back.
 */
export function noteUserClientClosed(kind: UserClientKind, sources: IdleMemorySources | null): void {
  if (kind === "desktop") desktopClients = Math.max(0, desktopClients - 1);
  else remoteClients = Math.max(0, remoteClients - 1);
  if (desktopQuitNotedAtMs != null && desktopClients === 0 && remoteClients === 0) notifyDesktopQuitListeners();
  if (!sources) return;
  if (desktopClients === 0 && remoteClients === 0) setBrainLoopWatchdogDormant(true);
  latestSources = sources;
  if (kind === "desktop" && desktopClients === 0 && Date.now() - desktopQuitReleasedAtMs >= 10_000) {
    desktopLeftSinceIdleRelease = true;
  }
  // Right after a wake the window that left is a link that died in the sleep: the
  // held unattended and stage 2 releases give these back later if it does not return.
  if (kind === "desktop" && desktopClients === 0 && wakeHoldLeftMs() === 0) {
    // Draft warmups exist only for an open desktop composer and hold no
    // conversation state; release them immediately when the last window leaves
    // so an app quit never leaves idle provider processes behind.
    for (const runtime of safeList(sources)) {
      try {
        runtime.agentChatService?.releaseAllDraftWarmups?.("desktop_closed");
      } catch {
        // Best-effort cleanup on client disconnect.
      }
      if (remoteClients === 0) {
        releaseDesktopHelpers(runtime);
      }
    }
  }
  if (kind === "desktop" && desktopClients === 0 && !historyTimer) scheduleHistoryRelease(RELEASE_DELAY_MS);
  if (desktopClients === 0 && remoteClients === 0 && !idleTimer) scheduleIdleRelease(RELEASE_DELAY_MS);
  if (desktopClients === 0 && remoteClients === 0 && !agentTimer) scheduleUnattendedAgentRelease(RELEASE_DELAY_MS);
}

export type DesktopQuittingReleaseResult = {
  releasedAgents: number;
  keptAgents: number;
  releasedMemory: boolean;
};

/**
 * The last desktop window is explicitly quitting (Cmd+Q / File -> Exit, never
 * a window reload). Immediately reclaim idle provider runtimes (0 ms grace
 * instead of waiting `UNATTENDED_AGENT_IDLE_MS`), draft warmups, desktop
 * helpers, retained history, SQLite caches, and V8 heap pages when no other
 * client or sync peer is connected. Active turns, pending approvals, provider
 * schedules, CLI sessions, and connected sync peers remain untouched.
 */
export function noteDesktopQuitting(sources: IdleMemorySources | null): DesktopQuittingReleaseResult {
  // A desktop quitting is what lets the clean idle exit consider leaving. The
  // count is not judged here: the quitting app can hold a second socket (a
  // probe) that closes a moment later. The exit itself needs no client at all
  // after its grace window, so any other live client still holds the brain.
  if (sources) {
    desktopQuitNotedAtMs = performance.now();
    notifyDesktopQuitListeners();
  }
  if (!sources || desktopClients > 1 || remoteClients > 0 || wakeHoldLeftMs() > 0) {
    return { releasedAgents: 0, keptAgents: 0, releasedMemory: false };
  }
  latestSources = sources;
  const runtimes = safeList(sources);
  for (const runtime of runtimes) {
    try {
      runtime.agentChatService?.releaseAllDraftWarmups?.("desktop_quit");
    } catch {
      // Best-effort cleanup on explicit desktop quit.
    }
    releaseDesktopHelpers(runtime);
  }
  if (anySyncDeviceConnected(runtimes)) {
    return { releasedAgents: 0, keptAgents: 0, releasedMemory: false };
  }

  const { released: releasedAgents, kept: keptAgents } = releaseAgents(runtimes, 0);
  if (releasedAgents > 0) {
    machineLogger()?.info("brain.desktop_quit_agents_released", {
      released: releasedAgents,
      kept: keptAgents,
    });
  }

  releaseHistory(sources);

  let releasedMemory = false;
  if (process.env[IDLE_RELEASE_ENV]?.trim() !== "0" && !anyChatRunning(runtimes)) {
    const now = Date.now();
    lastIdleReleaseAtMs = now;
    desktopQuitReleasedAtMs = now;
    desktopLeftSinceIdleRelease = false;
    agentsReleasedSinceIdleRelease = false;
    releaseIdleMemory(runtimes);
    releasedMemory = true;
  }
  return { releasedAgents, keptAgents, releasedMemory };
}

/** Nobody can read a reply: the desktop quit and no client of any kind came back. */
function desktopQuitUnattended(): boolean {
  return desktopQuitNotedAtMs != null && desktopClients === 0 && remoteClients === 0;
}

/**
 * A chat's turn reached a terminal state (completed, failed, interrupted).
 * When it was a turn the desktop quit kept running and nobody came back, its
 * provider process (and that process's own children, such as its MCP
 * servers) goes now, by the same guarded release as the quit itself, and the
 * clean idle exit looks again at once. Only a runtime quiet since the latest
 * settle (and its trailing events) goes: a send that arrived after it (a queued message released, a
 * scout's next ask, a child's report) stamps its chat's activity and keeps
 * it, as do a running turn, a pending approval, background work and a
 * provider-hosted schedule. A client that connects first cancels it.
 */
export function noteAgentTurnSettled(): void {
  if (!desktopQuitUnattended() || !latestSources) return;
  quitTurnSettledAtMs = Date.now();
  if (!quitTurnTimer) scheduleQuitTurnRelease(0);
}

function scheduleQuitTurnRelease(attempt: number): void {
  quitTurnTimer = setTimeout(() => {
    quitTurnTimer = null;
    if (!desktopQuitUnattended() || !latestSources) return;
    if (wakeHoldLeftMs() > 0) return;
    const runtimes = safeList(latestSources);
    if (anySyncDeviceConnected(runtimes)) return;
    const quietSinceSettleMs = Date.now() - quitTurnSettledAtMs - QUIT_TURN_SETTLE_TRAIL_MS;
    const { released, kept } = releaseAgents(runtimes, Math.max(0, quietSinceSettleMs));
    const lastAttempt = kept === 0 || attempt + 1 >= QUIT_TURN_SETTLED_RELEASE_MS.length;
    if (released > 0) {
      machineLogger()?.info("brain.quit_turn_agents_released", { released, kept, attempt });
      rearmIdleReleaseAfterAgents();
    }
    // The clean idle exit was held by the running turn: it looks again now
    // instead of at its next recheck. Not on a retry that changed nothing, so
    // a held exit keeps its own (slow) recheck pace.
    if (released > 0 || lastAttempt) notifyDesktopQuitListeners();
    if (!lastAttempt) scheduleQuitTurnRelease(attempt + 1);
  }, QUIT_TURN_SETTLED_RELEASE_MS[attempt]);
  quitTurnTimer.unref?.();
}

/**
 * Each runtime's unattended release of provider processes quiet for `idleMs`
 * (`agentChatService.releaseUnattendedRuntimes`). A scope mid-teardown counts
 * as kept: it keeps its processes until its own teardown, and the caller
 * looks again while anything was kept.
 */
function releaseAgents(runtimes: AdeRuntime[], idleMs: number): { released: number; kept: number } {
  let released = 0;
  let kept = 0;
  for (const runtime of runtimes) {
    try {
      const result = runtime.agentChatService?.releaseUnattendedRuntimes?.(idleMs);
      released += result?.released ?? 0;
      kept += result?.kept ?? 0;
    } catch {
      kept += 1;
    }
  }
  return { released, kept };
}

/**
 * Provider teardown frees runtime closures and buffers after stage 2 may
 * already have run: stage 2 again, with all its holds (no chat running, no
 * sync device, the wake hold, a calm main thread).
 */
function rearmIdleReleaseAfterAgents(): void {
  if (process.env[IDLE_RELEASE_ENV]?.trim() === "0") return;
  agentsReleasedSinceIdleRelease = true;
  if (idleTimer) clearTimeout(idleTimer);
  scheduleIdleRelease(LOOP_PROBE_MS);
}

/**
 * The clean idle exit is about to end the process: this module's own log
 * lines (`brain.quit_turn_agents_released`) are written now, not lost with
 * the batched write.
 */
export function flushBrainIdleMemoryLog(): void {
  brainLogger?.flushSync?.();
}

/**
 * Projects opened while no client is connected (the brain reopens the
 * projects of chats that were running when the last brain stopped). No
 * disconnect starts the unattended release then, so start it here; a client
 * that connects first stops it as usual.
 */
export function noteProjectsOpenedWithoutClient(sources: IdleMemorySources): void {
  latestSources = sources;
  if (desktopClients === 0 && remoteClients === 0 && !agentTimer) scheduleUnattendedAgentRelease(RELEASE_DELAY_MS);
}

/**
 * Release the provider processes of finished chats while nobody is connected.
 * A device on a project's sync host counts as connected (it reads chats
 * through the sync host, not through a channel). Any client that connects
 * stops it.
 *
 * The pass keeps looking while a project is open, because nothing else tells
 * this file that a chat started: a scheduled wake, an automation or a webhook
 * can run a chat with no window and no client, and that chat must get the same
 * release as one that was already open. With no project open nothing can start
 * a chat, so the timer stops there.
 */
function scheduleUnattendedAgentRelease(delayMs: number): void {
  agentTimer = setTimeout(() => {
    agentTimer = null;
    if (desktopClients > 0 || remoteClients > 0 || !latestSources) return;
    const holdMs = wakeHoldLeftMs();
    if (holdMs > 0) {
      scheduleUnattendedAgentRelease(holdMs);
      return;
    }
    const runtimes = safeList(latestSources);
    if (anySyncDeviceConnected(runtimes)) {
      scheduleUnattendedAgentRelease(UNATTENDED_AGENT_RECHECK_MS);
      return;
    }
    const { released, kept } = releaseAgents(runtimes, UNATTENDED_AGENT_IDLE_MS);
    if (released > 0) {
      machineLogger()?.info("brain.unattended_agents_released", { released, kept });
      rearmIdleReleaseAfterAgents();
    }
    // Look again while a project can still run a chat: the pass above also
    // frees a shared provider process (an OpenCode server, an ACP agent) that
    // the released chats held, and one released at the end of its hold goes at
    // the next pass.
    if (runtimes.length > 0) scheduleUnattendedAgentRelease(UNATTENDED_AGENT_RECHECK_MS);
  }, delayMs);
  agentTimer.unref?.();
}

function scheduleHistoryRelease(delayMs: number): void {
  historyTimer = setTimeout(() => {
    historyTimer = null;
    if (desktopClients > 0 || !latestSources) return;
    const holdMs = wakeHoldLeftMs();
    if (holdMs > 0) {
      scheduleHistoryRelease(holdMs);
      return;
    }
    releaseHistory(latestSources);
  }, delayMs);
  historyTimer.unref?.();
}

function scheduleIdleRelease(delayMs: number): void {
  const loopAtArm = loopMark();
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (desktopClients > 0 || remoteClients > 0 || !latestSources) return;
    if (process.env[IDLE_RELEASE_ENV]?.trim() === "0") return;
    const holdMs = wakeHoldLeftMs();
    if (holdMs > 0) {
      scheduleIdleRelease(holdMs);
      return;
    }
    // The history goes first when both are due at once.
    if (historyTimer) {
      clearTimeout(historyTimer);
      historyTimer = null;
      releaseHistory(latestSources);
    }
    const sinceLastMs = Date.now() - lastIdleReleaseAtMs;
    if (!desktopLeftSinceIdleRelease && !agentsReleasedSinceIdleRelease && sinceLastMs < MIN_IDLE_RELEASE_INTERVAL_MS) {
      scheduleIdleRelease(MIN_IDLE_RELEASE_INTERVAL_MS - sinceLastMs);
      return;
    }
    const runtimes = safeList(latestSources);
    if (anyChatRunning(runtimes) || anySyncDeviceConnected(runtimes)) {
      scheduleIdleRelease(RETRY_WHILE_BUSY_MS);
      return;
    }
    // Judge the main thread over one probe-long wait only: a longer one says
    // nothing about the last seconds, and a shorter one too little.
    if (delayMs !== LOOP_PROBE_MS) {
      scheduleIdleRelease(LOOP_PROBE_MS);
      return;
    }
    if (loopBusyShareSince(loopAtArm, LOOP_PROBE_MS / 2) >= CALM_LOOP_SHARE) {
      scheduleIdleRelease(RETRY_WHILE_BUSY_MS);
      return;
    }
    lastIdleReleaseAtMs = Date.now();
    desktopLeftSinceIdleRelease = false;
    agentsReleasedSinceIdleRelease = false;
    releaseIdleMemory(runtimes);
  }, delayMs);
  idleTimer.unref?.();
}

function safeList(sources: IdleMemorySources): AdeRuntime[] {
  try {
    return sources.listRuntimes();
  } catch {
    return [];
  }
}

function releaseHistory(sources: IdleMemorySources): void {
  for (const runtime of safeList(sources)) {
    try {
      runtime.agentChatService?.releaseQuietChatHistory?.();
      runtime.eventBuffer.releaseRetained?.();
    } catch {
      // Memory only: a scope mid-teardown keeps its history until it is gone.
    }
  }
}

function anyChatRunning(runtimes: AdeRuntime[]): boolean {
  return runtimes.some((runtime) => {
    try {
      const activity = summarizeRuntimeActivity(runtime);
      return activity.activeAgentTurns > 0
        || (activity.waitingOnPersonTurns ?? 0) > 0
        || (activity.activeAgentCliSessions ?? 0) > 0;
    } catch {
      // Unknown counts as running: the release waits for the next check.
      return true;
    }
  });
}

/** A phone or another computer on a project's sync host still reads through its export thread. */
function anySyncDeviceConnected(runtimes: AdeRuntime[]): boolean {
  return runtimes.some((runtime) => {
    try {
      return (runtime.syncService?.getHostService()?.getPeerStates().length ?? 0) > 0;
    } catch {
      return true;
    }
  });
}

function releaseIdleMemory(runtimes: AdeRuntime[]): void {
  const before = process.memoryUsage();
  let desktopHelpers = 0;
  for (const runtime of runtimes) {
    try {
      runtime.db.releaseMemory?.();
    } catch {
      // Memory only.
    }
    try {
      runtime.agentChatService?.releaseIdleStateCaches?.();
    } catch {
      // Memory only.
    }
    try {
      runtime.fileService?.releaseIdleCaches?.();
    } catch {
      // Memory only.
    }
    desktopHelpers += releaseDesktopHelpers(runtime);
  }
  const collection = collectGarbage();
  const after = process.memoryUsage();
  const mb = (bytes: number) => Math.round(bytes / 1048576);
  machineLogger()?.info("brain.idle_memory_released", {
    projects: runtimes.length,
    desktopHelpers,
    gc: collection.kind,
    gcMs: collection.ms,
    heapUsedMb: [mb(before.heapUsed), mb(after.heapUsed)],
    heapTotalMb: [mb(before.heapTotal), mb(after.heapTotal)],
    rssMb: [mb(before.rss), mb(after.rss)],
  });
}

/**
 * The project's `ade-desktop-driver` processes: the lane screen helper (Mac,
 * Windows and Linux Desktop) and App Control's window recorder (macOS). Once
 * a screen or recording starts the helper, it used to stay running until the
 * brain quit (about 55 MB on a reference Mac). Each stays while a lane screen,
 * a recording or a call still uses it, and the next call that needs one starts
 * it again. Returns how many stopped.
 */
function releaseDesktopHelpers(runtime: AdeRuntime): number {
  let released = 0;
  try {
    if (runtime.macDesktopService?.releaseIdleDriver()) released += 1;
  } catch {
    // Memory only: the helper stays.
  }
  try {
    if (runtime.appControlService?.releaseIdleHelpers()) released += 1;
  } catch {
    // Memory only.
  }
  return released;
}

let brainLogger: Logger | null | undefined;

/**
 * `brain.jsonl`: the release is a fact about the brain, not one project. Opened
 * lazily and once, like the other machine records (GitHub request accounting).
 */
function machineLogger(): Logger | null {
  if (brainLogger !== undefined) return brainLogger;
  try {
    brainLogger = createBrainLogger(brainLogPath());
  } catch {
    brainLogger = null;
  }
  return brainLogger;
}

type GcFunction = (options?: { type?: "major" | "minor"; execution?: "sync" | "async"; flavor?: "regular" | "last-resort" }) => void;
let gcFunction: GcFunction | null | undefined;

/**
 * V8's `gc`, without starting the brain with `--expose-gc` (its launch command
 * stays as installed). The flag is on only while one new context is made,
 * which is the only context that gets `gc`; no other code sees it.
 */
function resolveGc(): GcFunction | null {
  if (gcFunction !== undefined) return gcFunction;
  gcFunction = null;
  try {
    const exposed = (globalThis as { gc?: unknown }).gc;
    if (typeof exposed === "function") {
      gcFunction = exposed as GcFunction;
      return gcFunction;
    }
    v8.setFlagsFromString("--expose-gc");
    try {
      const fn = vm.runInNewContext("gc") as unknown;
      if (typeof fn === "function") gcFunction = fn as GcFunction;
    } finally {
      v8.setFlagsFromString("--no-expose-gc");
    }
  } catch {
    gcFunction = null;
  }
  return gcFunction;
}

/**
 * One full collection that also returns the freed pages ("last resort": it
 * repeats until nothing more frees and shrinks the heap). About 70 ms on a
 * 170 MB heap; it runs only with no client connected.
 */
function collectGarbage(): { kind: "last-resort" | "full" | "none"; ms: number } {
  const gc = resolveGc();
  if (!gc) return { kind: "none", ms: 0 };
  const started = performance.now();
  try {
    gc({ type: "major", execution: "sync", flavor: "last-resort" });
    return { kind: "last-resort", ms: Math.round(performance.now() - started) };
  } catch {
    try {
      gc();
      return { kind: "full", ms: Math.round(performance.now() - started) };
    } catch {
      return { kind: "none", ms: 0 };
    }
  }
}
