/**
 * Machine Desktop host: private desktops on this machine for the owner's own
 * paired controller devices, with no project or lane.
 *
 * Each session is a machine-scoped synthetic seat owner (`mdesk-<hex>`) in a
 * desktop seat service of its own (`machineDesktopSeat.ts`), separate from
 * every project's lane screens and from the scouts' screens: it has its own
 * helper process, its own helper home, no chat, no agent action domain and no
 * proof filing. Nothing outside the sync commands (`machineDesktopRemoteCommands.ts`)
 * holds a reference to it.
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
 *   computer, one explicit target, and never touches the seat service.
 * - Input needs the caller's own live lease, derived from the socket and the
 *   caller's token (`machine:<connectionId>:<token>`), never from the wire.
 *   Points are session-local and must be on the session's display; the host
 *   adds the display origin. Only whitelisted argument fields reach the seat.
 * - Window listings are always scoped to the session's own seat owner.
 */
import { randomBytes } from "node:crypto";
import type { Logger } from "../../../../desktop/src/main/services/logging/logger";
import type { MacDesktopRuntimeService } from "../../../../desktop/src/main/services/macDesktop/macDesktopService";
import type { MacDesktopSyncStreamSink } from "../../../../desktop/src/main/services/macDesktop/macDesktopSyncStream";
import type {
  MacDesktopDisplay,
  MacDesktopEventPayload,
  MacDesktopLeaseState,
  MacDesktopStatus,
} from "../../../../desktop/src/shared/types/macDesktop";
import type { SyncMacDesktopStreamSubscribeResult } from "../../../../desktop/src/shared/types/sync";
import {
  MACHINE_DESKTOP_ERROR_CODES as CODES,
  MACHINE_DESKTOP_INPUT_KINDS,
  MACHINE_DESKTOP_PROTOCOL_VERSION,
  type MachineDesktopCapabilities,
  type MachineDesktopEndedReason,
  type MachineDesktopInputKind,
  type MachineDesktopKind,
  type MachineDesktopLease,
  type MachineDesktopPhysicalTarget,
  type MachineDesktopPhysicalTargets,
  type MachineDesktopResolution,
  type MachineDesktopSession,
  type MachineDesktopSessionState,
  type MachineDesktopWindowSummary,
} from "../../../../desktop/src/shared/types/machineDesktop";

import { MachineDesktopError } from "./machineDesktopError";
import { parsePhysicalTarget, type MachineDesktopPhysical, type MachineDesktopPhysicalGeometry } from "./machineDesktopPhysical";

/** What the host needs from a desktop seat service (the lane screens' service, machine-scoped). */
export type MachineDesktopSeat = Pick<
  MacDesktopRuntimeService,
  | "getStatus"
  | "setupLinuxDesktop"
  | "start"
  | "stop"
  | "getDisplay"
  | "listWindows"
  | "open"
  | "closeWindow"
  | "takeControl"
  | "returnControl"
  | "renewLease"
  | "click"
  | "move"
  | "scroll"
  | "type"
  | "press"
  | "drag"
  | "releaseInput"
  | "subscribe"
  | "dispose"
>;

/** The live-view fan-out over one seat (`createMacDesktopSyncStreamFor`). */
export type MachineDesktopStreamFanout = {
  subscribe(args: {
    laneId: string;
    subscriptionId: string;
    connectionId: string;
    viewerLabel?: string | null;
    acknowledgements?: boolean;
    sink: MacDesktopSyncStreamSink;
  }): Promise<SyncMacDesktopStreamSubscribeResult>;
  unsubscribe(subscriptionId: string, connectionId?: string | null): { ok: boolean };
  releaseConnection(connectionId: string): void;
  dispose(): void;
};

/** Who is asking, as the sync host knows it (never the wire's claim). */
export type MachineDesktopCaller = {
  /** The socket's host-assigned stable id. */
  connectionId: string;
  /** The paired device's id from its verified hello, for `startedByYou`. */
  deviceId: string | null;
};

export { MachineDesktopError };

export const MACHINE_DESKTOP_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
/** The real screen is given back sooner when nobody watches it. */
export const MACHINE_DESKTOP_PHYSICAL_IDLE_TIMEOUT_MS = 2 * 60 * 1000;
export const MACHINE_DESKTOP_MAX_SESSIONS = 2;
const IDLE_SWEEP_MS = 30 * 1000;
const ENDED_KEEP = 8;
const LABEL_MAX = 64;
const TOKEN_MAX = 128;
const SUBSCRIPTION_ID_MAX = 128;
const TEXT_MAX_BYTES = 4 * 1024;
const TARGET_MAX = 2048;
const KEY_MAX = 64;
const SESSION_ID_RE = /^mdesk-[0-9a-f]{16}$/;
const MODIFIERS = new Set(["cmd", "command", "ctrl", "control", "alt", "opt", "option", "shift", "win", "super", "fn"]);
const SCROLL_DIRECTIONS = new Set(["up", "down", "left", "right"]);

export type MachineDesktopHostDeps = {
  platform?: NodeJS.Platform;
  /** Builds the machine's seat service; called once, on first need (loaded lazily). */
  createSeat: () => MachineDesktopSeat | Promise<MachineDesktopSeat>;
  createStream: (seat: MachineDesktopSeat) => MachineDesktopStreamFanout;
  /** This computer's own screen. Absent: it is never shared. */
  physical?: MachineDesktopPhysical | null;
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

type SessionLease = { holderId: string; label: string | null; expiresAtMs: number };

type SessionRecord = {
  id: string;
  kind: MachineDesktopKind;
  label: string;
  state: MachineDesktopSessionState;
  createdAtMs: number;
  startedByDeviceId: string | null;
  lastActivityMs: number;
  display: { width: number; height: number; scale: number | null; origin: { x: number; y: number } } | null;
  lease: SessionLease | null;
  /** key `${connectionId}\n${subscriptionId}` */
  subscriptions: Map<string, { connectionId: string; subscriptionId: string }>;
  endedReason?: MachineDesktopEndedReason;
  error?: string | null;
  /** Physical only. */
  target?: MachineDesktopPhysicalTarget & { name: string | null };
  locked?: boolean;
};

function fail(code: string, message: string): never {
  throw new MachineDesktopError(code, message);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | null {
  const code = error instanceof Error ? (error as { code?: unknown }).code : null;
  return typeof code === "string" && code ? code : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function cleanLabel(value: unknown): string | null {
  const raw = text(value);
  if (!raw) return null;
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return cleaned ? cleaned.slice(0, LABEL_MAX) : null;
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** The lease holder id for a caller's token on its socket. */
export function machineDesktopHolderId(caller: MachineDesktopCaller, token: unknown): string {
  const connectionId = text(caller.connectionId);
  if (!connectionId) fail(CODES.invalidArgs, "This needs a live sync connection.");
  const value = text(token);
  if (!value || value.length > TOKEN_MAX) fail(CODES.invalidArgs, "controllerId must be a token of at most 128 characters.");
  return `machine:${connectionId}:${value}`;
}

function holderPrefix(connectionId: string): string {
  return `machine:${connectionId}:`;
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

  const sessions = new Map<string, SessionRecord>();
  const ended: SessionRecord[] = [];
  let seat: MachineDesktopSeat | null = null;
  let seatPromise: Promise<MachineDesktopSeat> | null = null;
  let stream: MachineDesktopStreamFanout | null = null;
  let unsubscribeSeat: (() => void) | null = null;
  let sweepHandle: unknown = null;
  let disposed = false;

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
    Boolean(lease && lease.expiresAtMs > now());

  const touch = (session: SessionRecord): void => {
    session.lastActivityMs = now();
  };

  const recordLease = (session: SessionRecord, lease: MacDesktopLeaseState | null): void => {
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

  const recordDisplay = (session: SessionRecord, display: MacDesktopDisplay | null): void => {
    session.display = display
      ? {
          width: display.width,
          height: display.height,
          scale: finite(display.scale),
          origin: { x: display.origin?.x ?? 0, y: display.origin?.y ?? 0 },
        }
      : null;
  };

  const endSession = (session: SessionRecord, reason: MachineDesktopEndedReason, error?: string | null): void => {
    if (session.state === "ended") return;
    session.state = "ended";
    session.endedReason = reason;
    if (error) session.error = error;
    session.lease = null;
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
      if (session && session.state === "running") recordDisplay(session, event.display);
    }
  };

  const sweep = (): void => {
    const at = now();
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

  const requireSession = (sessionId: unknown, opts: { running?: boolean } = {}): SessionRecord => {
    const id = text(sessionId);
    if (!id || !SESSION_ID_RE.test(id)) fail(CODES.invalidArgs, "sessionId is not a machine desktop session.");
    const session = sessions.get(id);
    if (!session) fail(CODES.sessionNotFound, "That desktop has ended.");
    if (opts.running !== false && session.state !== "running") {
      fail(CODES.sessionNotFound, session.state === "starting" ? "That desktop is still starting." : "That desktop is stopping.");
    }
    return session;
  };

  const view = (session: SessionRecord, caller: MachineDesktopCaller): MachineDesktopSession => {
    const live = leaseLive(session.lease) ? session.lease : null;
    const idle = session.state === "running" && session.subscriptions.size === 0 && !live;
    return {
      sessionId: session.id,
      kind: session.kind,
      label: session.label,
      platform,
      state: session.state,
      display: session.display
        ? { width: session.display.width, height: session.display.height, scale: session.display.scale }
        : null,
      createdAt: new Date(session.createdAtMs).toISOString(),
      startedByYou: Boolean(caller.deviceId && session.startedByDeviceId === caller.deviceId),
      controller: {
        held: Boolean(live),
        byYou: Boolean(live && live.holderId.startsWith(holderPrefix(caller.connectionId))),
        label: live?.label ?? null,
        expiresAt: live ? new Date(live.expiresAtMs).toISOString() : null,
      },
      viewers: session.subscriptions.size,
      idleExpiresAt: idle ? new Date(session.lastActivityMs + idleTimeoutOf(session)).toISOString() : null,
      ...(session.endedReason ? { endedReason: session.endedReason } : {}),
      ...(session.error ? { error: session.error } : {}),
      ...(session.kind === "physical"
        ? {
            target: session.target,
            viewOnly: physical?.viewOnly() !== false,
            locked: session.locked === true,
          }
        : {}),
    };
  };

  /** Opening apps and listing windows belong to a private desktop only. */
  const requirePrivate = (session: SessionRecord): void => {
    if (session.kind !== "private") fail(CODES.unsupported, "That works only on a private desktop, not on this computer's own screen.");
  };

  physical?.listen({
    ended: (id, reason, message) => {
      const session = sessions.get(id);
      // A start or a stop in progress reports its own end.
      if (session?.state === "running") endSession(session, reason, message);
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
    if (geometry.locked) session.lease = null;
    if (session.target) session.target = { ...session.target, name: geometry.name };
  }

  const leaseView = (lease: MacDesktopLeaseState | null, holderId: string): MachineDesktopLease | null =>
    lease
      ? { holderIsYou: lease.holderId === holderId, label: lease.holderLabel ?? null, expiresAt: lease.expiresAt ?? null }
      : null;

  /**
   * The display must be the session's own: a Mac virtual display (not the
   * primary display, not an offscreen region of the real screen) or the
   * Windows private seat. Anything else is not a private desktop.
   */
  const privateDisplayRefusal = (status: MacDesktopStatus, display: MacDesktopDisplay | null): string | null => {
    if (!display) return "The desktop did not come up.";
    if (status.cloudMac) return "This Mac's screen is its own display, so it has no private desktop.";
    if (platform === "darwin" && display.mode !== "virtual") return "This Mac could not make a private display.";
    if (platform === "win32" && display.seatMode !== "private") return "This PC could not open its private desktop.";
    return null;
  };

  async function stopSession(session: SessionRecord, reason: MachineDesktopEndedReason): Promise<{ appsLeftOpen: string[] }> {
    if (session.state === "ended") return { appsLeftOpen: [] };
    session.state = "stopping";
    let appsLeftOpen: string[] = [];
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

  /** Session-local point → the seat's global point, or a refusal. */
  const globalPoint = (session: SessionRecord, value: unknown, name: string): { x: number; y: number } => {
    const display = session.display;
    if (!display) fail(CODES.sessionNotFound, "That desktop has no screen right now.");
    if (!isRecord(value)) fail(CODES.invalidArgs, `${name} needs x and y.`);
    const x = finite(value.x);
    const y = finite(value.y);
    if (x === null || y === null) fail(CODES.invalidArgs, `${name} needs x and y.`);
    if (x < 0 || y < 0 || x > display.width || y > display.height) {
      fail(CODES.pointOutside, `That point is outside the desktop (0–${display.width} × 0–${display.height}).`);
    }
    return { x: display.origin.x + x, y: display.origin.y + y };
  };

  const modifiersOf = (value: unknown): string[] | undefined => {
    if (value == null) return undefined;
    if (!Array.isArray(value) || value.length > 6) fail(CODES.invalidArgs, "modifiers must be a short list.");
    return value.map((entry) => {
      const name = typeof entry === "string" ? entry.trim().toLowerCase() : "";
      if (!MODIFIERS.has(name)) fail(CODES.invalidArgs, `Unknown modifier '${String(entry)}'.`);
      return name;
    });
  };

  /** Only these fields of a call ever reach the seat. */
  const inputArgs = (session: SessionRecord, kind: MachineDesktopInputKind, raw: Record<string, unknown>): Record<string, unknown> => {
    switch (kind) {
      case "click": {
        const point = globalPoint(session, raw, "click");
        const button = raw.button === "right" ? "right" : "left";
        const count = raw.count === 2 || raw.clickCount === 2 ? 2 : 1;
        return { ...point, button, count, mode: "real" };
      }
      case "move":
        return { ...globalPoint(session, raw, "move"), mode: "real" };
      case "scroll": {
        const point = globalPoint(session, raw, "scroll");
        const direction = typeof raw.direction === "string" ? raw.direction : "";
        if (!SCROLL_DIRECTIONS.has(direction)) fail(CODES.invalidArgs, "scroll needs direction up, down, left or right.");
        const amount = finite(raw.amount);
        return { ...point, direction, ...(amount !== null ? { amount: Math.max(1, Math.min(50, Math.round(amount))) } : {}), mode: "real" };
      }
      case "type": {
        const value = raw.text;
        if (typeof value !== "string" || !value.length) fail(CODES.invalidArgs, "type needs text.");
        if (Buffer.byteLength(value, "utf8") > TEXT_MAX_BYTES) fail(CODES.invalidArgs, "type text is limited to 4 KiB per call.");
        return { text: value, ...(raw.submit === true ? { submit: true } : {}), mode: "real" };
      }
      case "press": {
        const key = text(raw.key);
        if (!key || key.length > KEY_MAX) fail(CODES.invalidArgs, "press needs key.");
        const modifiers = modifiersOf(raw.modifiers);
        return { key, ...(modifiers?.length ? { modifiers } : {}), mode: "real" };
      }
      case "drag": {
        const from = globalPoint(session, raw.from, "drag.from");
        const to = globalPoint(session, raw.to, "drag.to");
        const durationMs = finite(raw.durationMs);
        return { from, to, ...(durationMs !== null ? { durationMs: Math.max(0, Math.min(5000, Math.round(durationMs))) } : {}), mode: "real" };
      }
      case "releaseInput":
        return raw.button === "right" ? { button: "right" } : {};
    }
  };

  const capabilitiesOf = async (caller: MachineDesktopCaller): Promise<MachineDesktopCapabilities> => {
    let privateCap: MachineDesktopCapabilities["private"];
    try {
      const status = await (await ensureSeat()).getStatus({ startDriver: false });
      const missingGrant = platform === "darwin"
        && (status.permissions?.screenRecording === "denied" || status.permissions?.accessibility === "denied");
      const setupRequired = status.seat?.setupDone === false || missingGrant;
      const reason = !status.supported
        ? status.unsupportedReason ?? "This computer has no private desktop."
        : status.seat?.privateAvailable === false
          ? status.seat.privateUnavailable ?? status.seat.nextStep ?? undefined
          : missingGrant
            ? "Allow Screen Recording and Accessibility for DAEX on this Mac first."
            : status.seat?.setupDone === false
              ? status.seat.nextStep ?? undefined
              : undefined;
      privateCap = {
        supported: status.supported,
        ...(reason ? { reason } : {}),
        ...(setupRequired ? { setupRequired: true } : {}),
      };
    } catch (error) {
      privateCap = { supported: false, reason: errorText(error) };
    }
    return {
      version: MACHINE_DESKTOP_PROTOCOL_VERSION,
      platform,
      private: privateCap,
      physical: physical
        ? await physical.capability()
        : {
            supported: false, optInRequired: true, enabled: false, control: false, expiresAt: null, targets: [],
            reason: "This computer cannot share its own screen.",
          },
      maxSessions,
      idleTimeoutMs,
      inputKinds: [...MACHINE_DESKTOP_INPUT_KINDS],
      sessions: liveSessions().map((session) => view(session, caller)),
    };
  };

  async function startPhysical(caller: MachineDesktopCaller, payload: Record<string, unknown>): Promise<MachineDesktopSession> {
    if (disposed) fail(CODES.unsupported, "This machine's desktop host has shut down.");
    const backend = physicalOf();
    const target = parsePhysicalTarget(payload.target);
    if (payload.resolution != null || payload.open != null) {
      fail(CODES.invalidArgs, "resolution and open are for a private desktop. This computer's own screen keeps its size and apps.");
    }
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
      recordPhysical(session, await backend.start({ id, target, viewerLabel: cleanLabel(payload.viewerLabel) }));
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
    async setup(_caller: MachineDesktopCaller, payload: Record<string, unknown>): Promise<unknown> {
      if (platform !== "linux") {
        fail(CODES.setupRequired, "This computer's desktop setup has to be done at the computer itself.");
      }
      return await (await ensureSeat()).setupLinuxDesktop({ allowPrompt: payload.allowPrompt !== false });
    },

    /** The real displays and windows a physical session can show. Refuses while sharing is off. */
    async targets(_caller: MachineDesktopCaller): Promise<MachineDesktopPhysicalTargets> {
      return await physicalOf().targets();
    },

    list(caller: MachineDesktopCaller): { sessions: MachineDesktopSession[] } {
      return { sessions: liveSessions().map((session) => view(session, caller)) };
    },

    status(caller: MachineDesktopCaller, payload: Record<string, unknown>): MachineDesktopSession {
      const id = text(payload.sessionId);
      const recent = id ? ended.find((session) => session.id === id) : undefined;
      if (recent) return view(recent, caller);
      return view(requireSession(payload.sessionId, { running: false }), caller);
    },

    async start(caller: MachineDesktopCaller, payload: Record<string, unknown>): Promise<MachineDesktopSession> {
      const kind = payload.kind == null ? "private" : payload.kind;
      if (kind === "physical") return await startPhysical(caller, payload);
      if (kind !== "private") fail(CODES.invalidArgs, "kind must be private or physical.");
      if (disposed) fail(CODES.unsupported, "This machine's desktop host has shut down.");
      if (liveSessions().filter((session) => session.kind === "private").length >= maxSessions) {
        fail(CODES.sessionLimit, `This computer already has ${maxSessions} desktops open. Stop one first.`);
      }
      const resolution: MachineDesktopResolution | null = payload.resolution === "1080p" || payload.resolution === "1440p"
        ? payload.resolution
        : null;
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
      let service: MachineDesktopSeat | null = null;
      try {
        service = await ensureSeat();
        const status = await service.start({
          laneId: id,
          laneName: label,
          ...(resolution ? { resolution } : {}),
          // Windows: the private seat only, never the user's main desktop.
          ...(platform === "win32" ? { seatMode: "private" as const, sharedDesktopConsent: false } : {}),
        });
        const refusal = privateDisplayRefusal(status, status.display);
        if (refusal) {
          await service.stop({ laneId: id }).catch(() => undefined);
          fail(CODES.unsupported, refusal);
        }
        recordDisplay(session, status.display);
        session.state = "running";
        touch(session);
      } catch (error) {
        const code = errorCode(error);
        endSession(session, "error", errorText(error));
        if (error instanceof MachineDesktopError) throw error;
        // A start that failed part way must not leave a display behind.
        await service?.stop({ laneId: id }).catch(() => undefined);
        if (code && /HELD/.test(code)) {
          throw new MachineDesktopError(CODES.seatBusy, errorText(error));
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
    },

    async stop(_caller: MachineDesktopCaller, payload: Record<string, unknown>): Promise<{ ok: true; sessionId: string; appsLeftOpen: string[] }> {
      const session = requireSession(payload.sessionId, { running: false });
      if (session.state === "starting") fail(CODES.sessionNotFound, "That desktop is still starting.");
      const { appsLeftOpen } = await stopSession(session, "stopped");
      return { ok: true, sessionId: session.id, appsLeftOpen };
    },

    async open(_caller: MachineDesktopCaller, payload: Record<string, unknown>): Promise<{ ok: true }> {
      const session = requireSession(payload.sessionId);
      requirePrivate(session);
      const target = text(payload.target);
      if (!target || target.length > TARGET_MAX) fail(CODES.invalidArgs, "open needs target.");
      touch(session);
      await (await ensureSeat()).open({ laneId: session.id, target });
      return { ok: true };
    },

    async windows(_caller: MachineDesktopCaller, payload: Record<string, unknown>): Promise<{ windows: MachineDesktopWindowSummary[] }> {
      const session = requireSession(payload.sessionId);
      requirePrivate(session);
      // Always the session's own owner: no owner would list the whole host screen.
      const windows = await (await ensureSeat()).listWindows({ laneId: session.id });
      return {
        windows: windows
          .filter((window) => window.laneId === session.id)
          .map((window) => ({ id: window.id, appName: window.appName ?? null, title: window.title ?? null })),
      };
    },

    async closeWindow(_caller: MachineDesktopCaller, payload: Record<string, unknown>): Promise<{ ok: true }> {
      const session = requireSession(payload.sessionId);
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
      _caller: MachineDesktopCaller,
      payload: Record<string, unknown>,
      sink: MacDesktopSyncStreamSink | undefined,
    ): Promise<SyncMacDesktopStreamSubscribeResult & { sessionId: string }> {
      if (!sink) fail(CODES.invalidArgs, "Watching needs a live sync connection.");
      const session = requireSession(payload.sessionId);
      const subscriptionId = text(payload.subscriptionId);
      if (!subscriptionId || subscriptionId.length > SUBSCRIPTION_ID_MAX) {
        fail(CODES.invalidArgs, "subscriptionId must be at most 128 characters.");
      }
      const connectionId = sink.connectionId;
      const key = `${connectionId}\n${subscriptionId}`;
      // The fan-out may end a stream itself (display gone, error): the viewer
      // count follows it.
      const tracked: MacDesktopSyncStreamSink = {
        ...sink,
        sendEnded: (endedPayload) => {
          session.subscriptions.delete(key);
          if (!session.subscriptions.size) touch(session);
          sink.sendEnded(endedPayload);
        },
      };
      const viewerLabel = cleanLabel(payload.viewerLabel);
      const result = await (session.kind === "physical" ? physicalOf().stream : await ensureStream()).subscribe({
        laneId: session.id,
        subscriptionId,
        connectionId,
        ...(viewerLabel ? { viewerLabel } : {}),
        ...(payload.acknowledgements === true ? { acknowledgements: true } : {}),
        sink: tracked,
      });
      if (sessions.get(session.id) !== session || session.state !== "running") {
        currentStreamOf(session)?.unsubscribe(subscriptionId, connectionId);
        fail(CODES.sessionNotFound, "That desktop has ended.");
      }
      session.subscriptions.set(key, { connectionId, subscriptionId });
      touch(session);
      return { ...result, sessionId: session.id };
    },

    streamUnsubscribe(caller: MachineDesktopCaller, payload: Record<string, unknown>): { ok: boolean } {
      const subscriptionId = text(payload.subscriptionId);
      if (!subscriptionId) fail(CODES.invalidArgs, "streamUnsubscribe needs subscriptionId.");
      const key = `${caller.connectionId}\n${subscriptionId}`;
      const session = liveSessions().find((candidate) => candidate.subscriptions.has(key));
      // Only the subscribing socket may end it: the key includes the connection.
      if (!session) return { ok: false };
      const result = currentStreamOf(session)?.unsubscribe(subscriptionId, caller.connectionId) ?? { ok: false };
      session.subscriptions.delete(key);
      if (!session.subscriptions.size) touch(session);
      return result;
    },

    async takeControl(caller: MachineDesktopCaller, payload: Record<string, unknown>): Promise<MachineDesktopLease | null> {
      const session = requireSession(payload.sessionId);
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
      const session = requireSession(payload.sessionId);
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
      const session = requireSession(payload.sessionId);
      const holderId = machineDesktopHolderId(caller, payload.controllerId);
      const lease = await (await backendOf(session)).returnControl({ laneId: session.id, controllerId: holderId });
      if (!lease && session.lease?.holderId === holderId) session.lease = null;
      touch(session);
      return leaseView(lease, holderId);
    },

    async input(caller: MachineDesktopCaller, payload: Record<string, unknown>): Promise<unknown> {
      const session = requireSession(payload.sessionId);
      const call = payload.call;
      if (!isRecord(call)) fail(CODES.invalidArgs, "input needs a call.");
      const kind = call.kind;
      if (typeof kind !== "string" || !(MACHINE_DESKTOP_INPUT_KINDS as readonly string[]).includes(kind)) {
        fail(CODES.invalidArgs, `input does not support '${String(kind)}'.`);
      }
      const raw = isRecord(call.args) ? call.args : {};
      const holderId = machineDesktopHolderId(caller, raw.controllerId);
      const lease = session.lease;
      const mine = Boolean(lease && lease.holderId === holderId);
      if (kind === "releaseInput") {
        // The panic release: the last holder may always lift what it pressed.
        if (lease && !mine && leaseLive(lease)) fail(CODES.leaseHeld, "Someone else is controlling this desktop.");
      } else if (!mine || !leaseLive(lease)) {
        if (lease && !mine && leaseLive(lease)) fail(CODES.leaseHeld, "Someone else is controlling this desktop.");
        fail(CODES.leaseRequired, "Take control of this desktop first.");
      }
      const args = {
        ...inputArgs(session, kind as MachineDesktopInputKind, raw),
        laneId: session.id,
        controllerId: holderId,
        silent: true,
      };
      touch(session);
      if (session.kind === "physical") return await physicalOf().input(kind as MachineDesktopInputKind, args);
      const service = await ensureSeat();
      switch (kind as MachineDesktopInputKind) {
        case "click": return await service.click(args as unknown as Parameters<MachineDesktopSeat["click"]>[0]);
        case "move": return await service.move(args as unknown as Parameters<MachineDesktopSeat["move"]>[0]);
        case "scroll": return await service.scroll(args as unknown as Parameters<MachineDesktopSeat["scroll"]>[0]);
        case "type": return await service.type(args as unknown as Parameters<MachineDesktopSeat["type"]>[0]);
        case "press": return await service.press(args as unknown as Parameters<MachineDesktopSeat["press"]>[0]);
        case "drag": return await service.drag(args as unknown as Parameters<MachineDesktopSeat["drag"]>[0]);
        case "releaseInput": return await service.releaseInput(args as unknown as Parameters<MachineDesktopSeat["releaseInput"]>[0]);
      }
    },

    /** A sync socket closed: its streams end and its leases go back now, not at the TTL. */
    releaseConnection(connectionId: string): void {
      const id = text(connectionId);
      if (!id) return;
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
        if (lease?.holderId.startsWith(holderPrefix(id))) {
          session.lease = null;
          changed = true;
          const backend: SessionBackend | null = session.kind === "physical" ? physical : seat;
          void backend?.returnControl({ laneId: session.id, controllerId: lease.holderId }).catch((error: unknown) => {
            deps.logger.warn("machine_desktop.connection_lease_release_failed", { sessionId: session.id, error: errorText(error) });
          });
        }
        if (changed) touch(session);
      }
    },

    /** Brain shutdown: every session ends (apps the sessions opened quit). */
    async dispose(): Promise<void> {
      if (disposed) return;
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
    },
  };
}

export type MachineDesktopHost = ReturnType<typeof createMachineDesktopHost>;
