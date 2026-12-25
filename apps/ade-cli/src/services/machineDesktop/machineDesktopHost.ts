/**
 * Machine Desktop host: private desktops on this machine for the owner's own
 * paired controller devices, with no project or lane.
 *
 * Each session is a machine-scoped synthetic seat owner (`mdesk-<hex>`) in a
 * desktop seat service of its own (`machineDesktopSeat.ts`), separate from
 * every project's lane screens and from the scouts' screens. It has its own
 * session files, no chat, no agent action domain and no proof filing. Windows
 * uses the installation's shared helper, with events routed to the owner of
 * each display. Only sync commands reach these sessions.
 *
 * Lifecycle is explicit: `start` makes a session, `stop` ends it. A backstop
 * ends a session nobody watches or controls for `idleTimeoutMs`, and the seat's
 * own display loss ends it too. A socket closing ends its streams and returns
 * its lease at once; the session itself keeps running.
 *
 * Isolation rules this file enforces (tests: `machineDesktopHost.test.ts`):
 * - A `private` session is never the user's screen. A Mac session must be a virtual display
 *   (never the primary display, never an offscreen region of the real screen);
 *   a Windows session must be the private seat (never the user's main desktop).
 *   Anything else is stopped and refused.
 * - `physical` (this computer's own screen) is another backend entirely
 *   (`machineDesktopPhysical.ts`): it needs the permission a person gave at the
 *   computer, one explicit target, and never touches the seat service. Only a
 *   caller the ingress marked `physicalScreen` (the owner's iPhone or iPad app)
 *   sees it, lists it, or reaches a physical session.
 * - Input needs the caller's own live lease, derived from the socket and the
 *   caller's token (`machine:<connectionId>:<token>`), never from the wire.
 *   Points are session-local and must be on the session's display; the host
 *   adds the display origin. Only whitelisted argument fields reach the seat.
 * - Window listings are always scoped to the session's own seat owner.
 * - A fitted size (`resolution: "fit"`, `machineDesktopFit.ts`) goes through the
 *   seat's sized start with the same private-seat rules, unattended; it never
 *   resizes a running display.
 * - Mac private seats support held presses. A physical Mac display can
 *   opt into unmodified left-button drags for the controlling phone.
 *   The native driver lifts on lease loss, idle, resize or shutdown.
 * - A sent file (`machineDesktopFileSend.ts`) comes only from the owner's iPhone
 *   or iPad app while it controls a private session, and goes only to the
 *   computer's one inbox folder. Nothing here opens it.
 *
 * Lifecycle: a start that loses its session part way (a stop, a shutdown, the
 * physical helper ending) stops its backend and refuses; brain shutdown first
 * refuses new starts, then waits briefly for the ones under way.
 */
import { randomBytes } from "node:crypto";
import type { Logger } from "../../../../desktop/src/main/services/logging/logger";
import type { MacDesktopRuntimeService } from "../../../../desktop/src/main/services/macDesktop/macDesktopService";
import type { MacDesktopSyncStreamSink } from "../../../../desktop/src/main/services/macDesktop/macDesktopSyncStream";
import type { MacDesktopEventPayload, MacDesktopLeaseState } from "../../../../desktop/src/shared/types/macDesktop";
import type { SyncMacDesktopStreamSubscribeResult } from "../../../../desktop/src/shared/types/sync";
import {
  MACHINE_DESKTOP_ERROR_CODES as CODES,
  MACHINE_DESKTOP_HELD_INPUT_KINDS,
  MACHINE_DESKTOP_INPUT_KINDS,
  MACHINE_DESKTOP_PROTOCOL_VERSION,
  type MachineDesktopCapabilities,
  type MachineDesktopEndedReason,
  type MachineDesktopFileBegin,
  type MachineDesktopFileProgress,
  type MachineDesktopInputKind,
  type MachineDesktopLease,
  type MachineDesktopPhysicalTargets,
  type MachineDesktopSession,
  type MachineDesktopWindowSummary,
} from "../../../../desktop/src/shared/types/machineDesktop";
import {
  cleanLabel, fail, finite, holderPrefix, inputArgs, isRecord, machineDesktopHolderId, text, type MachineDesktopCaller,
} from "./machineDesktopInput";
import { MachineDesktopError } from "./machineDesktopError";
import { createMachineDesktopFileSend, type MachineDesktopFileOwner } from "./machineDesktopFileSend";
import type { MachineDesktopInbox } from "./machineDesktopInbox";
import {
  MACHINE_DESKTOP_FIT_REFUSAL, WINDOWS_SIGN_IN_FIRST_CODE, machineDesktopFitPlatform, parseMacDisplaySize, parseMachineDesktopStartSize,
} from "./machineDesktopFit";
import { parsePhysicalTarget, type MachineDesktopPhysical, type MachineDesktopPhysicalGeometry } from "./machineDesktopPhysical";
import { privateDisplayRefusal, readMachineDesktopPrivateCapability } from "./machineDesktopSeatStatus";
import { leaseLiveAt, leaseView, sessionDisplay, sessionView, streamEndedFor, type SessionLease, type SessionRecord } from "./machineDesktopSession";

/** What the host needs from a desktop seat service (the lane screens' service, machine-scoped). */
export type MachineDesktopSeat = Pick<
  MacDesktopRuntimeService,
  | "getStatus" | "setupLinuxDesktop" | "start" | "startWithInitialSize" | "stop" | "getDisplay"
  | "listWindows" | "open" | "closeWindow" | "takeControl" | "returnControl" | "renewLease"
  | "click" | "move" | "scroll" | "type" | "press" | "drag" | "pointerButton" | "releaseInput"
  | "subscribe" | "dispose"
>;

/** The live-view fan-out over one seat (`createMacDesktopSyncStreamFor`). */
export type MachineDesktopStreamFanout = {
  subscribe(args: {
    laneId: string;
    subscriptionId: string;
    connectionId: string;
    viewerLabel?: string | null;
    acknowledgements?: boolean;
    highRefresh?: boolean;
    sink: MacDesktopSyncStreamSink;
  }): Promise<SyncMacDesktopStreamSubscribeResult>;
  unsubscribe(subscriptionId: string, connectionId?: string | null): { ok: boolean };
  releaseConnection(connectionId: string): void;
  dispose(): void;
};

export { MachineDesktopError, machineDesktopHolderId, type MachineDesktopCaller };

export const MACHINE_DESKTOP_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
/** The real screen is given back sooner when nobody watches it. */
export const MACHINE_DESKTOP_PHYSICAL_IDLE_TIMEOUT_MS = 2 * 60 * 1000;
export const MACHINE_DESKTOP_MAX_SESSIONS = 2;
const IDLE_SWEEP_MS = 30 * 1000;
/** How long brain shutdown waits for starts under way before stopping everything. */
const START_DRAIN_MS = 10 * 1000;
const ENDED_KEEP = 8;
const SUBSCRIPTION_ID_MAX = 128;
const TARGET_MAX = 2048;
const SESSION_ID_RE = /^mdesk-[0-9a-f]{16}$/;
const PHYSICAL_CALLER_REFUSAL = "This computer's own screen opens only from the DAEX app on your iPhone or iPad for now.";

export type MachineDesktopHostDeps = {
  platform?: NodeJS.Platform;
  /** Builds the machine's seat service; called once, on first need (loaded lazily). */
  createSeat: () => MachineDesktopSeat | Promise<MachineDesktopSeat>;
  createStream: (seat: MachineDesktopSeat) => MachineDesktopStreamFanout;
  /** This computer's own screen. Absent: it is never shared. */
  physical?: MachineDesktopPhysical | null;
  /** Where a file from the owner's phone goes. Absent: none is taken. */
  inbox?: MachineDesktopInbox | null;
  /** This machine's name, for the default session label. */
  machineLabel?: () => string | null;
  logger: Pick<Logger, "info" | "warn">;
  now?: () => number;
  setInterval?: (callback: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  idleTimeoutMs?: number;
  maxSessions?: number;
  newSessionId?: () => string;
};

/** What a private seat and the physical screen have in common. */
type SessionBackend = {
  stop(args: { laneId: string }): Promise<{ appsLeftOpen?: Array<{ appName: string }> }>;
  takeControl(args: { laneId: string; controllerId: string; controllerLabel: string; ownPointer?: boolean }): Promise<MacDesktopLeaseState>;
  renewLease(args: { laneId: string; holderId: string }): Promise<MacDesktopLeaseState | null>;
  returnControl(args: { laneId: string; controllerId: string }): Promise<MacDesktopLeaseState | null>;
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | null {
  const code = error instanceof Error ? (error as { code?: unknown }).code : null;
  return typeof code === "string" && code ? code : null;
}

export function createMachineDesktopHost(deps: MachineDesktopHostDeps) {
  const platform = deps.platform ?? process.platform;
  const now = deps.now ?? (() => Date.now());
  const idleTimeoutMs = deps.idleTimeoutMs ?? MACHINE_DESKTOP_IDLE_TIMEOUT_MS;
  const maxSessions = Math.max(1, deps.maxSessions ?? MACHINE_DESKTOP_MAX_SESSIONS);
  const newSessionId = deps.newSessionId ?? (() => `mdesk-${randomBytes(8).toString("hex")}`);
  const startInterval = deps.setInterval ?? ((callback: () => void, ms: number) => {
    const handle = setInterval(callback, ms);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  });
  const stopInterval = deps.clearInterval ?? ((handle: unknown) => clearInterval(handle as ReturnType<typeof setInterval>));

  const fileSend = deps.inbox ? createMachineDesktopFileSend({ inbox: deps.inbox, now, logger: deps.logger }) : null;
  const sessions = new Map<string, SessionRecord>();
  // A socket can close even before the seat's stream exists. Keep the key
  // reserved until subscribe settles so a retry cannot inherit its reader.
  const startingViewers = new Map<string, { session: SessionRecord; connectionId: string; subscriptionId: string; cancelled: boolean }>();
  const ended: SessionRecord[] = [];
  let seat: MachineDesktopSeat | null = null;
  let seatPromise: Promise<MachineDesktopSeat> | null = null;
  let installing: ReturnType<MachineDesktopSeat["setupLinuxDesktop"]> | null = null;
  let stream: MachineDesktopStreamFanout | null = null;
  let unsubscribeSeat: (() => void) | null = null;
  let sweepHandle: unknown = null;
  let disposed = false;
  /** Set at the top of `dispose`: no new start is taken from then on. */
  let disposing = false;
  const pendingStarts = new Set<Promise<unknown>>();

  const requireNotShuttingDown = (): void => {
    if (disposed || disposing) fail(CODES.unsupported, "This machine's desktop host has shut down.");
  };

  /** A start may run only while its session is still the registered, starting one. */
  const startStillCurrent = (session: SessionRecord): boolean =>
    !disposing && !disposed && sessions.get(session.id) === session && session.state === "starting";

  /** Runs a start, so shutdown can wait for it. */
  const trackStart = async <T>(run: () => Promise<T>): Promise<T> => {
    const work = run();
    const settled = work.then(() => undefined, () => undefined);
    pendingStarts.add(settled);
    try {
      return await work;
    } finally {
      pendingStarts.delete(settled);
    }
  };

  const ensureSeat = async (): Promise<MachineDesktopSeat> => {
    if (disposed) fail(CODES.unsupported, "This machine's desktop host has shut down.");
    if (seat) return seat;
    seatPromise ??= Promise.resolve()
      .then(() => deps.createSeat())
      .then((created) => {
        if (disposed) {
          created.dispose();
          fail(CODES.unsupported, "This machine's desktop host has shut down.");
        }
        seat = created;
        unsubscribeSeat = created.subscribe((event) => onSeatEvent(event));
        return created;
      })
      .catch((error: unknown) => {
        seatPromise = null;
        throw error;
      });
    return await seatPromise;
  };

  const ensureStream = async (): Promise<MachineDesktopStreamFanout> => {
    const current = await ensureSeat();
    if (!stream) stream = deps.createStream(current);
    return stream;
  };

  const physical = deps.physical ?? null;

  /** The backend a session's lease and stop go to. */
  const backendOf = async (session: SessionRecord): Promise<SessionBackend> =>
    session.kind === "physical" ? physicalOf() : await ensureSeat();

  const physicalOf = (): MachineDesktopPhysical =>
    physical ?? fail(CODES.physicalUnsupported, "This computer cannot share its own screen.");

  const currentStreamOf = (session: SessionRecord): MachineDesktopStreamFanout | null =>
    session.kind === "physical" ? physical?.stream ?? null : stream;

  const idleTimeoutOf = (session: SessionRecord): number =>
    session.kind === "physical" ? Math.min(idleTimeoutMs, MACHINE_DESKTOP_PHYSICAL_IDLE_TIMEOUT_MS) : idleTimeoutMs;

  const liveSessions = (): SessionRecord[] =>
    [...sessions.values()].filter((session) => session.state !== "ended");

  const leaseLive = (lease: SessionLease | null): lease is SessionLease =>
    leaseLiveAt(lease, now());

  const touch = (session: SessionRecord): void => {
    session.lastActivityMs = now();
  };

  const recordLease = (session: SessionRecord, lease: MacDesktopLeaseState | null): void => {
    fileSend?.controlChanged(session.id, lease?.holderId ?? null);
    // The driver lifts a held button when the lease moves; so does this record.
    if (session.heldBy && session.heldBy !== lease?.holderId) session.heldBy = null;
    if (!lease || !lease.holderId.startsWith("machine:")) {
      session.lease = null;
      return;
    }
    const expires = Date.parse(lease.expiresAt);
    session.lease = {
      holderId: lease.holderId,
      label: lease.holderLabel ?? null,
      expiresAtMs: Number.isFinite(expires) ? expires : now(),
    };
  };

  const endSession = (session: SessionRecord, reason: MachineDesktopEndedReason, error?: string | null): void => {
    if (session.state === "ended") return;
    session.state = "ended";
    session.endedReason = reason;
    if (error) session.error = error;
    session.lease = null;
    session.heldBy = null;
    fileSend?.controlChanged(session.id, null);
    for (const pending of startingViewers.values()) {
      if (pending.session !== session) continue;
      pending.cancelled = true;
      currentStreamOf(session)?.unsubscribe(pending.subscriptionId, pending.connectionId);
    }
    for (const { subscriptionId, connectionId } of session.subscriptions.values()) {
      currentStreamOf(session)?.unsubscribe(subscriptionId, connectionId);
    }
    session.subscriptions.clear();
    sessions.delete(session.id);
    ended.push(session);
    while (ended.length > ENDED_KEEP) ended.shift();
    deps.logger.info("machine_desktop.session_ended", { sessionId: session.id, reason });
    if (!liveSessions().length && sweepHandle != null) {
      stopInterval(sweepHandle);
      sweepHandle = null;
    }
  };

  const onSeatEvent = (event: MacDesktopEventPayload): void => {
    if (event.type === "display-destroyed") {
      const session = sessions.get(event.laneId);
      if (!session || session.state === "stopping" || session.state === "starting") return;
      endSession(session, event.reason === "idle" ? "idle" : event.reason === "driver_lost" ? "display_lost" : "stopped");
      return;
    }
    if (event.type === "lease-changed") {
      const session = sessions.get(event.laneId);
      if (session) recordLease(session, event.lease);
      return;
    }
    if (event.type === "display-created") {
      const session = sessions.get(event.display.laneId);
      if (session && session.state === "running") session.display = sessionDisplay(event.display);
    }
  };

  const sweep = (): void => {
    const at = now();
    fileSend?.sweep();
    for (const session of liveSessions()) {
      if (session.state !== "running") continue;
      if (session.subscriptions.size > 0 || leaseLive(session.lease)) continue;
      if (at - session.lastActivityMs < idleTimeoutOf(session)) continue;
      void stopSession(session, "idle").catch((error: unknown) => {
        deps.logger.warn("machine_desktop.idle_stop_failed", { sessionId: session.id, error: errorText(error) });
      });
    }
  };

  const ensureSweep = (): void => {
    if (sweepHandle == null) sweepHandle = startInterval(sweep, IDLE_SWEEP_MS);
  };

  /** This computer's own screen: only for a caller the ingress allowed it. */
  const canSeePhysical = (caller: MachineDesktopCaller): boolean =>
    caller.physicalScreen === true && physical?.allowsPairing(caller.accountOwnerUserId) !== false;

  const requirePhysicalCaller = (caller: MachineDesktopCaller): void => {
    if (!canSeePhysical(caller)) fail(CODES.physicalNotAllowed, PHYSICAL_CALLER_REFUSAL);
  };

  const visibleTo = (session: SessionRecord, caller: MachineDesktopCaller): boolean =>
    session.kind !== "physical" || canSeePhysical(caller);

  const requireSession = (
    caller: MachineDesktopCaller,
    sessionId: unknown,
    opts: { running?: boolean } = {},
  ): SessionRecord => {
    const id = text(sessionId);
    if (!id || !SESSION_ID_RE.test(id)) fail(CODES.invalidArgs, "sessionId is not a machine desktop session.");
    const session = sessions.get(id);
    if (!session) fail(CODES.sessionNotFound, "That desktop has ended.");
    if (!visibleTo(session, caller)) requirePhysicalCaller(caller);
    if (opts.running !== false && session.state !== "running") {
      fail(CODES.sessionNotFound, session.state === "starting" ? "That desktop is still starting." : "That desktop is stopping.");
    }
    return session;
  };

  /** Whether this holder controls the session now. */
  const controls = (session: SessionRecord, holderId: string): boolean =>
    sessions.get(session.id) === session && session.state === "running"
    && leaseLive(session.lease) && session.lease.holderId === holderId;

  const requireControl = (session: SessionRecord, holderId: string): void => {
    if (controls(session, holderId)) return;
    if (leaseLive(session.lease) && session.lease.holderId !== holderId) {
      fail(CODES.leaseHeld, "Someone else is controlling this desktop.");
    }
    fail(CODES.leaseRequired, "Take control of this desktop first.");
  };

  /** Every file call: the owner's iOS app, on a private desktop it controls now. */
  const fileCall = (caller: MachineDesktopCaller, payload: Record<string, unknown>) => {
    if (caller.sendFile !== true) {
      fail(CODES.fileUnsupported, "Files can be sent only from the DAEX app on your iPhone or iPad.");
    }
    const files = fileSend ?? fail(CODES.fileUnsupported, "This computer does not take files.");
    const session = requireSession(caller, payload.sessionId);
    if (session.kind !== "private") fail(CODES.fileUnsupported, "Files can be sent only to a private desktop.");
    const holderId = machineDesktopHolderId(caller, payload.controllerId);
    requireControl(session, holderId);
    touch(session);
    const owner: MachineDesktopFileOwner = { sessionId: session.id, holderId, stillAllowed: () => controls(session, holderId) };
    return { files, owner };
  };

  const view = (session: SessionRecord, caller: MachineDesktopCaller): MachineDesktopSession =>
    sessionView(session, caller, {
      platform,
      now: now(),
      idleTimeoutMs: idleTimeoutOf(session),
      physicalViewOnly: () => physical?.viewOnly() !== false,
      physicalDisplayMode: () => physical?.displayMode(session.id),
    });

  /** Opening apps and listing windows belong to a private desktop only. */
  const requirePrivate = (session: SessionRecord): void => {
    if (session.kind !== "private") fail(CODES.unsupported, "That works only on a private desktop, not on this computer's own screen.");
  };

  physical?.listen({
    ended: (id, reason, message) => {
      const session = sessions.get(id);
      if (session?.state === "running") endSession(session, reason, message);
      // The start reads this once the helper's answer is in, and refuses.
      else if (session?.state === "starting") session.endedWhileStarting = { reason, message };
      // A stop in progress reports its own end.
    },
    changed: (id, geometry) => {
      const session = sessions.get(id);
      if (session?.state === "running") recordPhysical(session, geometry);
    },
  });

  function recordPhysical(session: SessionRecord, geometry: MachineDesktopPhysicalGeometry): void {
    // Points stay target-local here: the helper maps them, because it alone
    // knows where the window is at the moment of the event.
    session.display = { width: geometry.width, height: geometry.height, scale: geometry.scale, origin: { x: 0, y: 0 } };
    session.locked = geometry.locked;
    if (geometry.locked || geometry.accessibilityGranted === false) session.lease = null;
    if (session.target) session.target = { ...session.target, name: geometry.name };
  }

  async function stopSession(session: SessionRecord, reason: MachineDesktopEndedReason): Promise<{ appsLeftOpen: string[] }> {
    if (session.state === "ended") return { appsLeftOpen: [] };
    session.state = "stopping";
    let appsLeftOpen: string[] = [];
    // A button someone still holds goes up before its display does.
    const heldBy = session.heldBy;
    session.heldBy = null;
    if (heldBy && session.kind === "private" && seat) {
      await seat.releaseInput({ laneId: session.id, controllerId: heldBy, silent: true }).catch((error: unknown) => {
        deps.logger.warn("machine_desktop.held_release_failed", { sessionId: session.id, error: errorText(error) });
      });
    }
    try {
      const result = await (await backendOf(session)).stop({ laneId: session.id });
      appsLeftOpen = (result.appsLeftOpen ?? []).map((app) => app.appName).filter(Boolean);
    } catch (error) {
      deps.logger.warn("machine_desktop.stop_failed", { sessionId: session.id, error: errorText(error) });
      endSession(session, "error", errorText(error));
      throw error;
    }
    endSession(session, reason);
    return { appsLeftOpen };
  }

  /** Private seats advertise held presses separately from a live physical display. */
  const takesHeldPress = (session: SessionRecord): boolean =>
    session.kind === "physical" ? physical?.liveDrag(session.id) === true
      : platform === "darwin" && typeof seat?.pointerButton === "function";

  const capabilitiesOf = async (caller: MachineDesktopCaller): Promise<MachineDesktopCapabilities> => {
    let privateCap: MachineDesktopCapabilities["private"];
    let heldPress = false;
    try {
      const service = await ensureSeat();
      heldPress = platform === "darwin" && typeof service.pointerButton === "function";
      privateCap = await readMachineDesktopPrivateCapability(service, platform, {
        sendFile: Boolean(fileSend && caller.sendFile === true),
      });
    } catch (error) {
      privateCap = { supported: false, reason: errorText(error) };
    }
    return {
      version: MACHINE_DESKTOP_PROTOCOL_VERSION,
      platform,
      private: privateCap,
      physical: physical && canSeePhysical(caller)
        ? await physical.capability()
        : {
            supported: false, optInRequired: true, enabled: false, control: false, expiresAt: null, targets: [],
            reason: physical ? PHYSICAL_CALLER_REFUSAL : "This computer cannot share its own screen.",
          },
      maxSessions,
      idleTimeoutMs,
      inputKinds: MACHINE_DESKTOP_INPUT_KINDS.filter((kind) =>
        heldPress || !(MACHINE_DESKTOP_HELD_INPUT_KINDS as readonly string[]).includes(kind)),
      sessions: liveSessions().filter((session) => visibleTo(session, caller)).map((session) => view(session, caller)),
    };
  };

  async function startPhysical(caller: MachineDesktopCaller, payload: Record<string, unknown>): Promise<MachineDesktopSession> {
    requireNotShuttingDown();
    requirePhysicalCaller(caller);
    const backend = physicalOf();
    const target = parsePhysicalTarget(payload.target);
    if (payload.open != null || (payload.resolution != null && (target.type !== "display" || payload.resolution !== "fit"))) {
      fail(CODES.invalidArgs, "Only a display can fit the viewer. Presets and open require a private desktop.");
    }
    const size = platform === "darwin" ? parseMacDisplaySize(payload) : parseMachineDesktopStartSize(payload);
    const id = newSessionId();
    if (!SESSION_ID_RE.test(id) || sessions.has(id)) fail(CODES.invalidArgs, "Could not make a session id.");
    const at = now();
    const session: SessionRecord = {
      id,
      kind: "physical",
      label: cleanLabel(payload.label) ?? `${cleanLabel(deps.machineLabel?.()) ?? "This computer"} screen`,
      state: "starting",
      createdAtMs: at,
      startedByDeviceId: caller.deviceId,
      lastActivityMs: at,
      display: null,
      lease: null,
      subscriptions: new Map(),
      target: { ...target, name: null },
    };
    sessions.set(id, session);
    ensureSweep();
    try {
      recordPhysical(session, await backend.start({
        id, target, viewerLabel: cleanLabel(payload.viewerLabel),
        ...(size.kind === "fit" ? { fit: size.size } : {}),
      }));
      // The helper may have ended, or the host begun to shut down, while it answered.
      const endedEarly = session.endedWhileStarting;
      if (endedEarly || !backend.isLive(id) || !startStillCurrent(session)) {
        await backend.stop({ laneId: id }).catch(() => undefined);
        const reason = endedEarly?.reason ?? (disposing || disposed ? "host_shutdown" : "error");
        const message = endedEarly?.message ?? "Screen sharing ended while it was starting.";
        endSession(session, reason, message);
        throw new MachineDesktopError(CODES.sessionNotFound, message);
      }
    } catch (error) {
      endSession(session, "error", errorText(error));
      throw error;
    }
    session.state = "running";
    touch(session);
    // The type of the target only: a window's title is the person's.
    deps.logger.info("machine_desktop.session_started", { sessionId: id, platform, kind: "physical", target: target.type });
    return view(session, caller);
  }

  async function startPrivate(caller: MachineDesktopCaller, payload: Record<string, unknown>): Promise<MachineDesktopSession> {
    requireNotShuttingDown();
    if (liveSessions().filter((session) => session.kind === "private").length >= maxSessions) {
      fail(CODES.sessionLimit, `This computer already has ${maxSessions} desktops open. Stop one first.`);
    }
    const size = parseMachineDesktopStartSize(payload);
    if (size.kind === "fit" && !machineDesktopFitPlatform(platform)) fail(CODES.fitUnsupported, MACHINE_DESKTOP_FIT_REFUSAL);
    const open = text(payload.open);
    if (open && open.length > TARGET_MAX) fail(CODES.invalidArgs, "open is too long.");
    const id = newSessionId();
    if (!SESSION_ID_RE.test(id) || sessions.has(id)) fail(CODES.invalidArgs, "Could not make a session id.");
    const label = cleanLabel(payload.label) ?? `${cleanLabel(deps.machineLabel?.()) ?? "This computer"} desktop`;
    const at = now();
    const session: SessionRecord = {
      id,
      kind: "private",
      label,
      state: "starting",
      createdAtMs: at,
      startedByDeviceId: caller.deviceId,
      lastActivityMs: at,
      display: null,
      lease: null,
      subscriptions: new Map(),
    };
    // Registered before the first await, so a second start counts it.
    sessions.set(id, session);
    ensureSweep();
    const shutDownRefusal = (): never => fail(CODES.unsupported, "This machine's desktop host has shut down.");
    let service: MachineDesktopSeat | null = null;
    try {
      service = await ensureSeat();
      if (!startStillCurrent(session)) shutDownRefusal();
      const seatArgs = {
        laneId: id,
        laneName: label,
        // Windows: the private seat only, never the user's main desktop.
        ...(platform === "win32" ? { seatMode: "private" as const, sharedDesktopConsent: false } : {}),
      };
      const startSized = service.startWithInitialSize;
      if (size.kind === "fit" && !startSized) fail(CODES.fitUnsupported, MACHINE_DESKTOP_FIT_REFUSAL);
      // A fitted start is unattended: nobody at the computer can answer a sign-in there.
      const status = size.kind === "fit" && startSized
        ? await startSized.call(service, seatArgs, size.size, { unattended: true })
        : await service.start({ ...seatArgs, ...(size.kind === "preset" ? { resolution: size.resolution } : {}) });
      // Shutdown began, or the session was ended, while the display came up.
      if (!startStillCurrent(session)) {
        await service.stop({ laneId: id }).catch(() => undefined);
        shutDownRefusal();
      }
      const refusal = privateDisplayRefusal(platform, status, status.display);
      if (refusal) {
        await service.stop({ laneId: id }).catch(() => undefined);
        fail(CODES.unsupported, refusal);
      }
      session.display = sessionDisplay(status.display);
      session.state = "running";
      touch(session);
    } catch (error) {
      const code = errorCode(error);
      endSession(session, disposing || disposed ? "host_shutdown" : "error", errorText(error));
      if (error instanceof MachineDesktopError) throw error;
      // A start that failed part way must not leave a display behind.
      await service?.stop({ laneId: id }).catch(() => undefined);
      if (code && /HELD/.test(code)) throw new MachineDesktopError(CODES.seatBusy, errorText(error));
      if (code === WINDOWS_SIGN_IN_FIRST_CODE) {
        // The seat's sentence (no saved password, or setup not done), without its code prefix.
        throw new MachineDesktopError(CODES.setupRequired, errorText(error).replace(/^[A-Z_]+:\s*/, ""));
      }
      throw error;
    }
    deps.logger.info("machine_desktop.session_started", { sessionId: id, platform });
    if (open && service) {
      try {
        await service.open({ laneId: id, target: open });
      } catch (error) {
        session.error = errorText(error);
      }
    }
    return view(session, caller);
  }

  // Concurrent shutdown callers wait for the same cleanup, including pending starts.
  let disposal: Promise<void> | undefined;
  async function disposeHost(): Promise<void> {
    disposing = true;
    if (pendingStarts.size) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        Promise.allSettled([...pendingStarts]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, START_DRAIN_MS);
          (timer as { unref?: () => void }).unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
    }
    const live = liveSessions();
    await Promise.allSettled(live.map(async (session) => await stopSession(session, "host_shutdown")));
    disposed = true;
    if (sweepHandle != null) stopInterval(sweepHandle);
    sweepHandle = null;
    await physical?.dispose();
    stream?.dispose();
    stream = null;
    unsubscribeSeat?.();
    unsubscribeSeat = null;
    seat?.dispose();
    seat = null;
  }

  return {
    async capabilities(caller: MachineDesktopCaller): Promise<MachineDesktopCapabilities> {
      return await capabilitiesOf(caller);
    },

    /**
     * Linux: installs what a private screen needs (Xvfb, a window manager, a
     * browser), the same install as a lane screen's setup, so a headless
     * machine with no project can get past `setupRequired`. Other hosts need
     * a person at the computer (macOS grants, Windows' admin step) and refuse.
     */
    async setup(caller: MachineDesktopCaller, payload: Record<string, unknown>): Promise<unknown> {
      if (payload.kind === "physical") {
        requireNotShuttingDown();
        requirePhysicalCaller(caller);
        const permission = payload.permission;
        if (payload.allowPrompt !== true || (permission !== "screenRecording" && permission !== "accessibility")) {
          fail(CODES.invalidArgs, "Choose a screen permission to request on the Mac.");
        }
        return await physicalOf().requestPermission(permission);
      }
      if (platform !== "linux") {
        fail(CODES.setupRequired, "This computer's desktop setup has to be done at the computer itself.");
      }
      const desktop = await ensureSeat();
      if (payload.allowPrompt !== true) return await desktop.setupLinuxDesktop({ allowPrompt: false });
      // A second phone or a reconnect can ask while apt is still running.
      // Share that installation, keeping read-only checks independent.
      if (installing) return await installing;
      installing = desktop.setupLinuxDesktop({ allowPrompt: true });
      try {
        return await installing;
      } finally {
        installing = null;
      }
    },

    /** The real displays and windows a physical session can show. Refuses while sharing is off. */
    async targets(caller: MachineDesktopCaller): Promise<MachineDesktopPhysicalTargets> {
      requirePhysicalCaller(caller);
      return await physicalOf().targets();
    },

    list(caller: MachineDesktopCaller): { sessions: MachineDesktopSession[] } {
      return { sessions: liveSessions().filter((session) => visibleTo(session, caller)).map((session) => view(session, caller)) };
    },

    status(caller: MachineDesktopCaller, payload: Record<string, unknown>): MachineDesktopSession {
      const id = text(payload.sessionId);
      const recent = id ? ended.find((session) => session.id === id) : undefined;
      if (recent) {
        if (!visibleTo(recent, caller)) requirePhysicalCaller(caller);
        return view(recent, caller);
      }
      return view(requireSession(caller, payload.sessionId, { running: false }), caller);
    },

    async start(caller: MachineDesktopCaller, payload: Record<string, unknown>): Promise<MachineDesktopSession> {
      const kind = payload.kind == null ? "private" : payload.kind;
      if (kind === "physical") return await trackStart(() => startPhysical(caller, payload));
      if (kind !== "private") fail(CODES.invalidArgs, "kind must be private or physical.");
      return await trackStart(() => startPrivate(caller, payload));
    },

    async stop(caller: MachineDesktopCaller, payload: Record<string, unknown>): Promise<{ ok: true; sessionId: string; appsLeftOpen: string[] }> {
      const session = requireSession(caller, payload.sessionId, { running: false });
      if (session.state === "starting") fail(CODES.sessionNotFound, "That desktop is still starting.");
      const { appsLeftOpen } = await stopSession(session, "stopped");
      return { ok: true, sessionId: session.id, appsLeftOpen };
    },

    async open(caller: MachineDesktopCaller, payload: Record<string, unknown>): Promise<{ ok: true }> {
      const session = requireSession(caller, payload.sessionId);
      requirePrivate(session);
      const target = text(payload.target);
      if (!target || target.length > TARGET_MAX) fail(CODES.invalidArgs, "open needs target.");
      touch(session);
      await (await ensureSeat()).open({ laneId: session.id, target });
      return { ok: true };
    },

    async windows(caller: MachineDesktopCaller, payload: Record<string, unknown>): Promise<{ windows: MachineDesktopWindowSummary[] }> {
      const session = requireSession(caller, payload.sessionId);
      requirePrivate(session);
      // Always the session's own owner: no owner would list the whole host screen.
      const windows = await (await ensureSeat()).listWindows({ laneId: session.id });
      return {
        windows: windows
          .filter((window) => window.laneId === session.id)
          .map((window) => ({ id: window.id, appName: window.appName ?? null, title: window.title ?? null })),
      };
    },

    async closeWindow(caller: MachineDesktopCaller, payload: Record<string, unknown>): Promise<{ ok: true }> {
      const session = requireSession(caller, payload.sessionId);
      requirePrivate(session);
      const windowId = finite(payload.windowId);
      if (windowId === null || !Number.isInteger(windowId)) fail(CODES.invalidArgs, "closeWindow needs windowId.");
      const owned = (await (await ensureSeat()).listWindows({ laneId: session.id })).some(
        (window) => window.id === windowId && window.laneId === session.id,
      );
      if (!owned) fail(CODES.invalidArgs, "That window is not on this desktop.");
      touch(session);
      await (await ensureSeat()).closeWindow({ laneId: session.id, windowId });
      return { ok: true };
    },

    async streamSubscribe(
      caller: MachineDesktopCaller,
      payload: Record<string, unknown>,
      sink: MacDesktopSyncStreamSink | undefined,
    ): Promise<SyncMacDesktopStreamSubscribeResult & { sessionId: string }> {
      if (!sink) fail(CODES.invalidArgs, "Watching needs a live sync connection.");
      const session = requireSession(caller, payload.sessionId);
      const subscriptionId = text(payload.subscriptionId);
      if (!subscriptionId || subscriptionId.length > SUBSCRIPTION_ID_MAX) {
        fail(CODES.invalidArgs, "subscriptionId must be at most 128 characters.");
      }
      const connectionId = sink.connectionId;
      const key = `${connectionId}\n${subscriptionId}`;
      const existing = session.subscriptions.get(key);
      let displayUnchanged = false;
      if (payload.displayMode !== undefined) {
        if (!existing || session.kind !== "physical" || (payload.displayMode !== "virtual" && payload.displayMode !== "shared")) {
          fail(CODES.invalidArgs, "Changing display mode needs an active display subscription.");
        }
        const holder = machineDesktopHolderId(caller, payload.controllerId);
        requireControl(session, holder);
        const parseSize = platform === "darwin" ? parseMacDisplaySize : parseMachineDesktopStartSize;
        const size = parseSize({
          resolution: payload.displayMode === "virtual" ? "fit" : undefined, fit: payload.fit,
        });
        const changed = await physicalOf().changeDisplay(
          session.id,
          subscriptionId,
          sink.connectionId,
          holder,
          size.kind === "fit" ? size.size : undefined,
        );
        displayUnchanged = changed.unchanged;
      }
      if (payload.localCursor !== undefined) {
        if (!existing || session.kind !== "physical" || typeof payload.localCursor !== "boolean") {
          fail(CODES.invalidArgs, "Cursor updates need an active screen subscription.");
        }
        const holder = machineDesktopHolderId(caller, payload.controllerId);
        requireControl(session, holder);
        await physicalOf().setLocalCursor(session.id, subscriptionId, sink, holder, payload.localCursor);
      }
      if (payload.systemAudioEnabled !== undefined) {
        // Change only an existing viewer on this connection. Never create a
        // subscription from a late unmute after the viewer has gone away.
        if (!existing || session.kind !== "physical" || typeof payload.systemAudioEnabled !== "boolean") {
          fail(CODES.invalidArgs, "System audio needs an active display subscription.");
        }
        const enabled = await physicalOf().setAudio(session.id, subscriptionId, sink, payload.systemAudioEnabled);
        existing.result.systemAudioEnabled = enabled;
      }
      if (existing) {
        if (session.kind === "physical") {
          existing.result.displayMode = physicalOf().displayMode(session.id);
          // The same subscription survives a fold. Its original dimensions
          // belong to the previous monitor, including on later audio updates.
          if (session.display) {
            existing.result.width = session.display.width;
            existing.result.height = session.display.height;
          }
        }
        return { ...existing.result, ...(displayUnchanged ? { displayUnchanged: true } : {}), sessionId: session.id };
      }
      if (startingViewers.has(key) || liveSessions().some((candidate) => candidate.subscriptions.has(key))) {
        fail(CODES.invalidArgs, "This screen subscription is already in use.");
      }
      const pending = { session, connectionId, subscriptionId, cancelled: false };
      startingViewers.set(key, pending);
      try {
        const stream = session.kind === "physical" ? physicalOf().stream : await ensureStream();
        if (pending.cancelled || session.state !== "running") {
          fail(CODES.sessionNotFound, "That desktop viewer has closed.");
        }
        const viewerLabel = cleanLabel(payload.viewerLabel);
        const result = await stream.subscribe({
          laneId: session.id,
          subscriptionId,
          connectionId,
          ...(viewerLabel ? { viewerLabel } : {}),
          ...(payload.acknowledgements === true ? { acknowledgements: true } : {}),
          highRefresh: session.kind === "physical" && payload.highRefresh === true,
          sink: {
            ...sink,
            sendEnded: (endedPayload) => {
              pending.cancelled = true;
              if (session.subscriptions.delete(key) && !session.subscriptions.size) touch(session);
              sink.sendEnded(streamEndedFor(session, endedPayload));
            },
          },
        });
        if (sessions.get(session.id) !== session || session.state !== "running") {
          stream.unsubscribe(subscriptionId, connectionId);
          fail(CODES.sessionNotFound, "That desktop has ended.");
        }
        if (session.kind === "physical") {
          result.displayMode = physicalOf().displayMode(session.id);
          if (physicalOf().audioAvailable(session.id)) result.systemAudioAvailable = true;
          if (physicalOf().canSetCursor(session.id)) result.canSetCursor = true;
          result.orderedInput = true;
          if (takesHeldPress(session)) result.liveDrag = true;
        }
        // A cancelled fan-out still resolves with its original start result.
        if (!pending.cancelled) {
          session.subscriptions.set(key, { connectionId, subscriptionId, result });
          touch(session);
        }
        return { ...result, sessionId: session.id };
      } finally {
        startingViewers.delete(key);
      }
    },

    streamUnsubscribe(caller: MachineDesktopCaller, payload: Record<string, unknown>): { ok: boolean } {
      const subscriptionId = text(payload.subscriptionId);
      if (!subscriptionId) fail(CODES.invalidArgs, "streamUnsubscribe needs subscriptionId.");
      const key = `${caller.connectionId}\n${subscriptionId}`;
      const pending = startingViewers.get(key);
      if (pending) {
        pending.cancelled = true;
        currentStreamOf(pending.session)?.unsubscribe(subscriptionId, caller.connectionId);
        return { ok: true };
      }
      const session = liveSessions().find((candidate) => candidate.subscriptions.has(key));
      // Only the subscribing socket may end it: the key includes the connection.
      if (!session) return { ok: false };
      const result = currentStreamOf(session)?.unsubscribe(subscriptionId, caller.connectionId) ?? { ok: false };
      session.subscriptions.delete(key);
      if (!session.subscriptions.size) {
        touch(session);
        // Explicit Stop retires the last physical share. Backgrounding,
        // switching targets and temporary desktops keep their existing lifecycle.
        if (payload.endIfLast === true && payload.sessionId === session.id && session.kind === "physical"
            && session.state === "running" && canSeePhysical(caller)
            && (!leaseLive(session.lease) || session.lease.holderId.startsWith(holderPrefix(caller.connectionId)))
            && ![...startingViewers.values()].some(viewer => viewer.session === session && !viewer.cancelled)) {
          void stopSession(session, "stopped").catch((error: unknown) => {
            deps.logger.warn("machine_desktop.last_viewer_stop_failed", { sessionId: session.id, error: errorText(error) });
          });
        }
      }
      return result;
    },

    async takeControl(caller: MachineDesktopCaller, payload: Record<string, unknown>): Promise<MachineDesktopLease | null> {
      const session = requireSession(caller, payload.sessionId);
      const holderId = machineDesktopHolderId(caller, payload.controllerId);
      const label = cleanLabel(payload.controllerLabel) ?? "Remote controller";
      let lease: MacDesktopLeaseState;
      try {
        lease = await (await backendOf(session)).takeControl({ laneId: session.id, controllerId: holderId, controllerLabel: label, ownPointer: false });
      } catch (error) {
        const code = errorCode(error);
        if (code && /HELD|HAS_CONTROL/.test(code)) throw new MachineDesktopError(CODES.leaseHeld, errorText(error));
        throw error;
      }
      recordLease(session, lease);
      touch(session);
      return leaseView(lease, holderId);
    },

    async renewLease(caller: MachineDesktopCaller, payload: Record<string, unknown>): Promise<MachineDesktopLease | null> {
      const session = requireSession(caller, payload.sessionId);
      const holderId = machineDesktopHolderId(caller, payload.controllerId);
      if (session.lease && session.lease.holderId !== holderId && leaseLive(session.lease)) {
        fail(CODES.leaseHeld, "Someone else is controlling this desktop.");
      }
      const lease = await (await backendOf(session)).renewLease({ laneId: session.id, holderId });
      if (lease) recordLease(session, lease);
      else if (session.lease?.holderId === holderId) session.lease = null;
      touch(session);
      return leaseView(lease, holderId);
    },

    async returnControl(caller: MachineDesktopCaller, payload: Record<string, unknown>): Promise<MachineDesktopLease | null> {
      const session = requireSession(caller, payload.sessionId);
      const holderId = machineDesktopHolderId(caller, payload.controllerId);
      const lease = await (await backendOf(session)).returnControl({ laneId: session.id, controllerId: holderId });
      if (!lease && session.lease?.holderId === holderId) session.lease = null;
      touch(session);
      return leaseView(lease, holderId);
    },

    async input(caller: MachineDesktopCaller, payload: Record<string, unknown>): Promise<unknown> {
      const session = requireSession(caller, payload.sessionId);
      const call = payload.call;
      if (!isRecord(call)) fail(CODES.invalidArgs, "input needs a call.");
      const kind = call.kind;
      if (typeof kind !== "string" || !(MACHINE_DESKTOP_INPUT_KINDS as readonly string[]).includes(kind)) {
        fail(CODES.invalidArgs, `input does not support '${String(kind)}'.`);
      }
      // Before the lease check, so a client learns at once to send one atomic drag.
      if ((MACHINE_DESKTOP_HELD_INPUT_KINDS as readonly string[]).includes(kind) && !takesHeldPress(session)) {
        fail(CODES.invalidArgs, `input does not support '${kind}'.`);
      }
      const raw = isRecord(call.args) ? call.args : {};
      if (session.kind === "physical" && (kind === "mouseDown" || kind === "mouseUp")
          && (raw.button !== "left" || (raw.modifiers != null && (!Array.isArray(raw.modifiers) || raw.modifiers.length)))) {
        fail(CODES.invalidArgs, "Live dragging only supports an unmodified left button.");
      }
      const holderId = machineDesktopHolderId(caller, raw.controllerId);
      const lease = session.lease;
      const mine = Boolean(lease && lease.holderId === holderId);
      if (kind === "releaseInput") {
        // The panic release: the last holder may always lift what it pressed.
        if (lease && !mine && leaseLive(lease)) fail(CODES.leaseHeld, "Someone else is controlling this desktop.");
      } else {
        requireControl(session, holderId);
      }
      const args = {
        ...inputArgs(session, kind as MachineDesktopInputKind, raw),
        laneId: session.id,
        controllerId: holderId,
        silent: true,
      };
      touch(session);
      if (session.kind === "physical") {
        const start = performance.now();
        const result = await physicalOf().input(kind as MachineDesktopInputKind, args);
        return payload.timing === true && isRecord(result)
          ? { ...result, hostInputMs: performance.now() - start, hostFinishedMs: performance.now() }
          : result;
      }
      const service = await ensureSeat();
      switch (kind as MachineDesktopInputKind) {
        case "move": return await service.move(args as unknown as Parameters<MachineDesktopSeat["move"]>[0]);
        case "scroll": return await service.scroll(args as unknown as Parameters<MachineDesktopSeat["scroll"]>[0]);
        case "type": return await service.type(args as unknown as Parameters<MachineDesktopSeat["type"]>[0]);
        case "press": return await service.press(args as unknown as Parameters<MachineDesktopSeat["press"]>[0]);
        // The driver lifts a held button before an atomic click or drag, and on a release.
        case "click":
          session.heldBy = null;
          return await service.click(args as unknown as Parameters<MachineDesktopSeat["click"]>[0]);
        case "drag":
          session.heldBy = null;
          return await service.drag(args as unknown as Parameters<MachineDesktopSeat["drag"]>[0]);
        case "releaseInput":
          session.heldBy = null;
          return await service.releaseInput(args as unknown as Parameters<MachineDesktopSeat["releaseInput"]>[0]);
        case "mouseDown":
        case "mouseUp": {
          const pointerButton = service.pointerButton;
          if (!pointerButton) fail(CODES.invalidArgs, `input does not support '${kind}'.`);
          const result = await pointerButton.call(service, args as unknown as Parameters<NonNullable<MachineDesktopSeat["pointerButton"]>>[0]);
          // Only a session that is still this one, and still this holder's, records a hold.
          session.heldBy = kind === "mouseDown" && sessions.get(session.id) === session && session.lease?.holderId === holderId
            ? holderId
            : null;
          return result;
        }
      }
    },

    /** Starts a file from the phone; a new one replaces this controller's unfinished one. */
    async fileBegin(caller: MachineDesktopCaller, payload: Record<string, unknown>): Promise<MachineDesktopFileBegin> {
      const { files, owner } = fileCall(caller, payload);
      return await files.begin(owner, payload);
    },

    async fileChunk(caller: MachineDesktopCaller, payload: Record<string, unknown>): Promise<MachineDesktopFileProgress> {
      const { files, owner } = fileCall(caller, payload);
      return await files.chunk(owner, payload);
    },

    fileCancel(caller: MachineDesktopCaller, payload: Record<string, unknown>): { ok: true } {
      const { files, owner } = fileCall(caller, payload);
      return files.cancel(owner, payload);
    },

    /** A sync socket closed: its streams end and its leases go back now, not at the TTL. */
    releaseConnection(connectionId: string): void {
      const id = text(connectionId);
      if (!id) return;
      for (const pending of startingViewers.values()) {
        if (pending.connectionId === id) pending.cancelled = true;
      }
      stream?.releaseConnection(id);
      physical?.stream.releaseConnection(id);
      for (const session of liveSessions()) {
        let changed = false;
        for (const [key, entry] of session.subscriptions) {
          if (entry.connectionId === id) {
            session.subscriptions.delete(key);
            changed = true;
          }
        }
        const lease = session.lease;
        // Returning the lease below makes the driver lift what this socket held.
        if (session.heldBy?.startsWith(holderPrefix(id))) session.heldBy = null;
        if (lease?.holderId.startsWith(holderPrefix(id))) {
          session.lease = null;
          fileSend?.controlChanged(session.id, null);
          changed = true;
          const backend: SessionBackend | null = session.kind === "physical" ? physical : seat;
          void backend?.returnControl({ laneId: session.id, controllerId: lease.holderId }).catch((error: unknown) => {
            deps.logger.warn("machine_desktop.connection_lease_release_failed", { sessionId: session.id, error: errorText(error) });
          });
        }
        if (changed) touch(session);
      }
    },

    dispose(): Promise<void> {
      return (disposal ??= disposeHost());
    },
  };
}

export type MachineDesktopHost = ReturnType<typeof createMachineDesktopHost>;
