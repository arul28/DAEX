/**
 * The physical side of Machine Desktop: one real display, or one app window,
 * of this Mac, for the owner's paired controller devices.
 *
 * Nothing here has a path to or from the lane screens or the private machine
 * desktops: another helper process, another stream, another lease. The host
 * (`machineDesktopHost.ts`) decides who may call; this file decides whether the
 * person at this computer allowed it, again at every call and once a second
 * while a screen is shared. macOS only: the other platforms report why not.
 */
import type { Logger } from "../../../../desktop/src/main/services/logging/logger";
import { createVideoRecordSplitter } from "../../../../desktop/src/main/services/media/videoRecords";
import { createMacDesktopSyncStream } from "../../../../desktop/src/main/services/macDesktop/macDesktopSyncStream";
import { MAC_DESKTOP_LEASE_TTL_MS, type MacDesktopEventPayload, type MacDesktopLeaseState } from "../../../../desktop/src/shared/types/macDesktop";
import { VIDEO_RECORD_FLAG_KEYFRAME, VIDEO_RECORD_TYPE_CONFIG } from "../../../../desktop/src/shared/types/videoRecords";
import {
  MACHINE_DESKTOP_ERROR_CODES as CODES,
  type MachineDesktopEndedReason,
  type MachineDesktopInputKind,
  type MachineDesktopPhysicalCapability,
  type MachineDesktopPhysicalTarget,
  type MachineDesktopPhysicalTargets,
} from "../../../../desktop/src/shared/types/machineDesktop";
import { MachineDesktopError } from "./machineDesktopError";
import type { MachineDesktopPhysicalConsent } from "./machineDesktopPhysicalConsent";
import { PhysicalDriverError, type PhysicalDriver } from "./machineDesktopPhysicalDriver";

const CONSENT_CHECK_MS = 1_000;
const PROBE_KEEP_MS = 10_000;
const DEFAULT_FPS = 30;
const ENABLE_COMMAND = "daex machines share-screen on";

export type MachineDesktopPhysicalGeometry = {
  width: number;
  height: number;
  scale: number | null;
  name: string | null;
  locked: boolean;
};

export type MachineDesktopPhysicalDeps = {
  platform: NodeJS.Platform;
  /** This computer has the native helper. */
  available: () => boolean;
  consent: () => MachineDesktopPhysicalConsent | null;
  startDriver: () => Promise<PhysicalDriver>;
  logger: Logger;
  now?: () => number;
  setInterval?: (callback: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
};

type Live = {
  id: string;
  driver: PhysicalDriver;
  geometry: MachineDesktopPhysicalGeometry;
  lease: { holderId: string; label: string | null; grantedAtMs: number; expiresAtMs: number } | null;
  owners: Map<string, { fps: number | null; bitrateKbps: number | null } | null>;
  readers: Set<Reader>;
  config: Buffer | null;
  /** Stream starts and stops, one at a time. */
  streamQueue: Promise<unknown>;
  streaming: boolean;
  /** Ending by itself: the host is being told, the shutdown follows. */
  ending: boolean;
  ended: boolean;
};

type Reader = {
  push: (chunk: Buffer) => void;
  end: () => void;
  configured: boolean;
  awaitingKeyframe: boolean;
};

const DRIVER_CODES: Record<string, string> = {
  physical_not_allowed: CODES.physicalNotAllowed,
  physical_permission_required: CODES.setupRequired,
  physical_target_gone: CODES.targetNotFound,
  physical_target_covered: CODES.targetCovered,
  physical_point_outside: CODES.pointOutside,
  physical_locked: CODES.locked,
  physical_notice_unavailable: CODES.physicalUnsupported,
  unsupported: CODES.physicalUnsupported,
  exited: CODES.sessionNotFound,
  invalid_argument: CODES.invalidArgs,
  MAC_DESKTOP_INPUT_LEASE_REQUIRED: CODES.leaseRequired,
};

const ENDED_REASONS: Record<string, MachineDesktopEndedReason> = {
  revoked: "revoked",
  stopped_at_mac: "revoked",
  target_lost: "target_lost",
};

/** The driver's modifier names. A name it would silently drop changes the key, so those refuse. */
const MODIFIER_NAMES: Record<string, string> = {
  cmd: "cmd", command: "cmd", win: "cmd", super: "cmd",
  ctrl: "ctrl", control: "ctrl", alt: "alt", opt: "alt", option: "alt", shift: "shift",
};

function translated(error: unknown): unknown {
  if (!(error instanceof PhysicalDriverError)) return error;
  return new MachineDesktopError(DRIVER_CODES[error.code] ?? error.code, error.message);
}

function refuse(code: string, message: string): never {
  throw new MachineDesktopError(code, message);
}

function geometryOf(result: Record<string, unknown>): MachineDesktopPhysicalGeometry {
  const width = Number(result.width);
  const height = Number(result.height);
  if (!(width >= 1) || !(height >= 1)) refuse(CODES.targetNotFound, "That display or window has no size.");
  return {
    width,
    height,
    scale: typeof result.scale === "number" ? result.scale : null,
    name: typeof result.name === "string" ? result.name : null,
    locked: result.locked === true,
  };
}

export function parsePhysicalTarget(value: unknown): MachineDesktopPhysicalTarget {
  const record = (value ?? {}) as { type?: unknown; id?: unknown };
  const { type, id } = record;
  if ((type !== "display" && type !== "window") || typeof id !== "number" || !Number.isInteger(id) || id < 1 || id > 0xffff_ffff) {
    refuse(CODES.invalidArgs, "Choose a display or a window to share (target: { type, id }).");
  }
  return { type, id };
}

export function createMachineDesktopPhysical(deps: MachineDesktopPhysicalDeps) {
  const now = deps.now ?? (() => Date.now());
  const startInterval = deps.setInterval ?? ((callback: () => void, ms: number) => {
    const handle = setInterval(callback, ms);
    handle.unref?.();
    return handle;
  });
  const stopInterval = deps.clearInterval ?? ((handle: unknown) => clearInterval(handle as ReturnType<typeof setInterval>));
  const events = new Set<(event: MacDesktopEventPayload) => void>();
  let live: Live | null = null;
  let watch: unknown = null;
  let probe: { at: number; result: Promise<Record<string, unknown>> } | null = null;
  let onEnded: (id: string, reason: MachineDesktopEndedReason, message: string | null) => void = () => {};
  let onChanged: (id: string, geometry: MachineDesktopPhysicalGeometry) => void = () => {};

  const requireSupported = (): void => {
    if (deps.platform !== "darwin" || !deps.available()) refuse(CODES.physicalUnsupported, unsupportedReason());
  };

  const requireConsent = (control = false): MachineDesktopPhysicalConsent => {
    const consent = deps.consent();
    if (!consent) {
      refuse(CODES.physicalNotAllowed, `Sharing this computer's own screen is off. Turn it on at the computer: ${ENABLE_COMMAND}`);
    }
    if (control && !consent.control) {
      refuse(CODES.physicalNotAllowed, `This computer only allows viewing. Allow control at the computer: ${ENABLE_COMMAND} --control`);
    }
    return consent;
  };

  const unsupportedReason = (): string => (deps.platform === "darwin"
    ? "This Mac has no screen sharing helper. Reinstall or update DAEX on it."
    : "Sharing a computer's own screen works only on a Mac for now.");

  const requireLive = (id: string): Live => {
    if (!live || live.id !== id || live.ended || live.ending) refuse(CODES.sessionNotFound, "That screen is no longer shared.");
    return live;
  };

  const send = async (session: Live, op: string, fields?: Record<string, unknown>): Promise<Record<string, unknown>> => {
    try {
      return await session.driver.request(op, fields);
    } catch (error) {
      throw translated(error);
    }
  };

  /** Ends the streams and the process. Safe to call twice. */
  const shutDown = async (session: Live): Promise<void> => {
    if (!session.ended) {
      session.ended = true;
      session.lease = null;
      for (const listener of events) listener({ type: "display-destroyed", laneId: session.id, reason: "stopped" });
      for (const reader of [...session.readers]) reader.end();
      session.readers.clear();
      if (watch != null) stopInterval(watch);
      watch = null;
    }
    await session.driver.close();
    if (live === session) live = null;
  };

  const endedByItself = (session: Live, reason: MachineDesktopEndedReason, message: string | null): void => {
    if (session.ended || session.ending) return;
    // The host first, so its viewers' streams end with this reason (`revoked`,
    // `target_lost`), not as a bare "display destroyed".
    session.ending = true;
    try {
      onEnded(session.id, reason, message);
    } finally {
      void shutDown(session).catch((error: unknown) => {
        deps.logger.warn("machine_desktop.physical_close_failed", { error: error instanceof Error ? error.message : String(error) });
      });
    }
  };

  const checkConsent = (session: Live): void => {
    const consent = deps.consent();
    // The helper reads the same file and leaves by itself; this is for one that does not.
    if (!consent) return endedByItself(session, "revoked", null);
    if (!consent.control && session.lease) {
      session.lease = null;
      void session.driver.request("physical.lease.clear").catch(() => undefined);
    }
  };

  /** One short-lived helper for a question outside a session. */
  const ask = async (op: string): Promise<Record<string, unknown>> => {
    const driver = await deps.startDriver();
    try {
      return await driver.request(op);
    } finally {
      await driver.close();
    }
  };

  const applyRate = (session: Live): void => {
    const caps = [...session.owners.values()];
    // A viewer with no cap is not slowed down for one with a cap.
    const capped = caps.length > 0 && caps.every((cap) => cap !== null);
    const tightest = (key: "fps" | "bitrateKbps"): number | null => {
      const values = capped ? caps.flatMap((cap) => (cap?.[key] ? [cap[key]] : [])) : [];
      return values.length ? Math.min(...values) : null;
    };
    const bitrateKbps = tightest("bitrateKbps");
    void session.driver.request("physical.stream.rate", {
      fps: tightest("fps") ?? DEFAULT_FPS,
      ...(bitrateKbps ? { bitrateKbps } : {}),
    }).catch(() => undefined);
  };

  const queued = <T>(session: Live, run: () => Promise<T>): Promise<T> => {
    const next = session.streamQueue.then(run, run);
    session.streamQueue = next.catch(() => undefined);
    return next;
  };

  const stopIfUnwatched = (session: Live): Promise<void> => queued(session, async () => {
    if (session.ended || session.ending || session.owners.size > 0 || !session.streaming) return;
    session.streaming = false;
    session.config = null;
    await session.driver.request("physical.stream.stop");
  });

  const stream = createMacDesktopSyncStream({
    logger: deps.logger,
    startStream: async ({ laneId, ownerId }) => {
      requireConsent();
      const session = requireLive(laneId);
      session.owners.set(ownerId, null);
      try {
        await queued(session, async () => {
          if (session.streaming) return;
          session.geometry = geometryOf(await send(session, "physical.stream.start"));
          session.streaming = true;
        });
      } catch (error) {
        session.owners.delete(ownerId);
        throw error;
      }
      applyRate(session);
      return {
        url: `physical://${laneId}`,
        width: session.geometry.width,
        height: session.geometry.height,
        codec: null,
      };
    },
    releaseOwner: async (ownerId) => {
      const session = live;
      if (!session || !session.owners.delete(ownerId) || session.ended || session.ending) return;
      if (session.owners.size) applyRate(session);
      else await stopIfUnwatched(session);
    },
    subscribeEvents: (listener) => {
      events.add(listener);
      return () => events.delete(listener);
    },
    setStreamRateCap: ({ ownerId, fps, bitrateKbps }) => {
      const session = live;
      if (!session?.owners.has(ownerId)) return;
      session.owners.set(ownerId, fps === null && bitrateKbps === null ? null : { fps, bitrateKbps });
      applyRate(session);
    },
    requestKeyframe: (laneId) => {
      if (live?.id === laneId) void live.driver.request("physical.stream.keyframe").catch(() => undefined);
    },
    openReader: (url) => {
      const session = requireLive(new URL(url).hostname);
      let onChunk: (chunk: Buffer) => void = () => {};
      let onEnd: () => void = () => {};
      const reader: Reader = { push: (chunk) => onChunk(chunk), end: () => onEnd(), configured: false, awaitingKeyframe: true };
      session.readers.add(reader);
      // After the caller has set its handlers.
      setImmediate(() => {
        if (!session.readers.has(reader)) return;
        if (session.config && !reader.configured) {
          reader.configured = true;
          reader.push(session.config);
        }
        void session.driver.request("physical.stream.keyframe").catch(() => undefined);
      });
      return {
        onChunk: (callback) => { onChunk = callback; },
        onEnd: (callback) => { onEnd = callback; },
        onError: () => {},
        close: () => { session.readers.delete(reader); },
      };
    },
  });

  const attachVideo = (session: Live): void => {
    const splitter = createVideoRecordSplitter();
    session.driver.onVideo((chunk) => {
      if (session.ended) return;
      let records;
      try {
        records = splitter.push(chunk);
      } catch (error) {
        return endedByItself(session, "error", error instanceof Error ? error.message : String(error));
      }
      for (const record of records) {
        const isConfig = record.type === VIDEO_RECORD_TYPE_CONFIG;
        const isKeyframe = !isConfig && (record.flags & VIDEO_RECORD_FLAG_KEYFRAME) !== 0;
        if (isConfig) session.config = record.raw;
        for (const reader of [...session.readers]) {
          if (isConfig) {
            reader.configured = true;
          } else if (reader.awaitingKeyframe) {
            if (!isKeyframe || !reader.configured) continue;
            reader.awaitingKeyframe = false;
          }
          reader.push(record.raw);
        }
      }
    });
  };

  const leaseState = (session: Live): MacDesktopLeaseState | null => (session.lease && session.lease.expiresAtMs > now()
    ? {
        laneId: session.id,
        holder: "user",
        holderId: session.lease.holderId,
        holderLabel: session.lease.label,
        grantedAt: new Date(session.lease.grantedAtMs).toISOString(),
        expiresAt: new Date(session.lease.expiresAtMs).toISOString(),
      }
    : null);

  const setLease = async (session: Live, holderId: string, label: string | null): Promise<MacDesktopLeaseState> => {
    const held = leaseState(session);
    if (held && held.holderId !== holderId) refuse(CODES.leaseHeld, "Someone else is controlling this screen.");
    const previous = session.lease;
    const at = now();
    const next = {
      holderId,
      label: label ?? previous?.label ?? null,
      grantedAtMs: held ? previous!.grantedAtMs : at,
      expiresAtMs: at + MAC_DESKTOP_LEASE_TTL_MS,
    };
    // Before the request, so a second device cannot take it in between.
    session.lease = next;
    try {
      // The label puts the controlling device's name on the notice at the Mac.
      await send(session, "physical.lease.set", {
        holderId,
        expiresAtMs: next.expiresAtMs,
        ...(next.label ? { label: next.label } : {}),
      });
    } catch (error) {
      if (session.lease === next) session.lease = null;
      throw error;
    }
    if (session.ended || session.lease !== next) refuse(CODES.sessionNotFound, "That screen is no longer shared.");
    return leaseState(session)!;
  };

  return {
    stream,

    /** What the host does when a session ends or changes by itself. */
    listen(listeners: { ended: typeof onEnded; changed: typeof onChanged }): void {
      onEnded = listeners.ended;
      onChanged = listeners.changed;
    },

    viewOnly: (): boolean => deps.consent()?.control !== true,

    /** The session is still shared: its helper has not ended or begun to. */
    isLive: (id: string): boolean => Boolean(live && live.id === id && !live.ended && !live.ending),

    async capability(): Promise<MachineDesktopPhysicalCapability> {
      const base = { optInRequired: true as const, enabled: false, control: false, expiresAt: null };
      if (deps.platform !== "darwin" || !deps.available()) {
        return { ...base, supported: false, targets: [], reason: unsupportedReason() };
      }
      const consent = deps.consent();
      if (!consent) {
        return { ...base, supported: true, targets: ["display", "window"], reason: `Off. Turn it on at the computer: ${ENABLE_COMMAND}` };
      }
      const on: MachineDesktopPhysicalCapability = {
        supported: true,
        optInRequired: true,
        enabled: true,
        control: consent.control,
        expiresAt: consent.expiresAtMs === null ? null : new Date(consent.expiresAtMs).toISOString(),
        targets: ["display", "window"],
      };
      // The helper starts only once a person turned sharing on.
      if (!probe || now() - probe.at > PROBE_KEEP_MS) probe = { at: now(), result: ask("physical.hello") };
      try {
        const hello = await probe.result;
        const permissions = (hello.permissions ?? {}) as { screenRecording?: unknown; accessibility?: unknown };
        if (permissions.screenRecording !== "granted") {
          return { ...on, setupRequired: true, reason: "Allow Screen Recording for DAEX in System Settings on that Mac." };
        }
        if (hello.locked === true) return { ...on, reason: "That Mac is locked. Unlock it at the Mac first." };
        if (consent.control && permissions.accessibility !== "granted") {
          return { ...on, reason: "You can watch. To control it, allow Accessibility for DAEX in System Settings on that Mac." };
        }
        return on;
      } catch (error) {
        const failure = translated(error);
        return {
          ...on,
          ...(failure instanceof MachineDesktopError && failure.code === CODES.physicalUnsupported ? { supported: false, targets: [] } : {}),
          reason: failure instanceof Error ? failure.message : String(failure),
        };
      }
    },

    async targets(): Promise<MachineDesktopPhysicalTargets> {
      requireSupported();
      requireConsent();
      try {
        const result = await ask("physical.targets");
        return {
          displays: (result.displays ?? []) as MachineDesktopPhysicalTargets["displays"],
          windows: (result.windows ?? []) as MachineDesktopPhysicalTargets["windows"],
        };
      } catch (error) {
        throw translated(error);
      }
    },

    async start(args: { id: string; target: MachineDesktopPhysicalTarget; viewerLabel: string | null }): Promise<MachineDesktopPhysicalGeometry> {
      requireSupported();
      requireConsent();
      // One that just ended may still be leaving.
      if (live?.ended || live?.ending) await shutDown(live);
      if (live) refuse(CODES.sessionLimit, "This computer's screen is already shared. Open that session, or stop it first.");
      let driver: PhysicalDriver;
      try {
        driver = await deps.startDriver();
      } catch (error) {
        throw translated(error);
      }
      const session: Live = {
        id: args.id,
        driver,
        geometry: { width: 0, height: 0, scale: null, name: null, locked: false },
        lease: null,
        owners: new Map(),
        readers: new Set(),
        config: null,
        streamQueue: Promise.resolve(),
        streaming: false,
        ending: false,
        ended: false,
      };
      if (live) {
        await driver.close();
        refuse(CODES.sessionLimit, "This computer's screen is already shared. Open that session, or stop it first.");
      }
      live = session;
      driver.onEvent((event) => {
        if (session.ended) return;
        if (event.event === "physical.ended") {
          const reason = typeof event.reason === "string" ? event.reason : "";
          endedByItself(session, ENDED_REASONS[reason] ?? "error", typeof event.message === "string" ? event.message : null);
        } else if (event.event === "physical.changed") {
          try {
            session.geometry = geometryOf(event);
          } catch {
            return;
          }
          // The helper drops its lease when the Mac locks; so does this side.
          if (session.geometry.locked) session.lease = null;
          onChanged(session.id, session.geometry);
        }
      });
      driver.onExit(() => endedByItself(session, deps.consent() ? "error" : "revoked", null));
      attachVideo(session);
      try {
        session.geometry = geometryOf(await send(session, "physical.open", {
          target: args.target,
          ...(args.viewerLabel ? { viewer: args.viewerLabel } : {}),
        }));
        requireConsent();
        if (session.ended || session.ending) refuse(CODES.sessionNotFound, "Screen sharing ended.");
      } catch (error) {
        await shutDown(session);
        throw error;
      }
      const handle = startInterval(() => checkConsent(session), CONSENT_CHECK_MS);
      // Ended in between: no watch outlives it, and the host sees `isLive` false.
      if (session.ended || session.ending || live !== session) stopInterval(handle);
      else watch = handle;
      return session.geometry;
    },

    async stop(args: { laneId: string }): Promise<{ appsLeftOpen: never[] }> {
      if (live?.id === args.laneId) await shutDown(live);
      return { appsLeftOpen: [] };
    },

    async takeControl(args: { laneId: string; controllerId: string; controllerLabel: string | null }): Promise<MacDesktopLeaseState> {
      requireConsent(true);
      return await setLease(requireLive(args.laneId), args.controllerId, args.controllerLabel);
    },

    async renewLease(args: { laneId: string; holderId: string }): Promise<MacDesktopLeaseState | null> {
      requireConsent(true);
      const session = requireLive(args.laneId);
      if (leaseState(session)?.holderId !== args.holderId) return leaseState(session);
      return await setLease(session, args.holderId, null);
    },

    async returnControl(args: { laneId: string; controllerId: string }): Promise<MacDesktopLeaseState | null> {
      const session = requireLive(args.laneId);
      if (session.lease?.holderId !== args.controllerId) return leaseState(session);
      session.lease = null;
      await send(session, "physical.lease.clear");
      return leaseState(session);
    },

    /** `args` are the host's checked fields; points are target-local. */
    async input(kind: MachineDesktopInputKind, args: Record<string, unknown>): Promise<unknown> {
      const session = requireLive(String(args.laneId));
      if (kind !== "releaseInput") requireConsent(true);
      const { laneId: _laneId, controllerId, mode: _mode, silent: _silent, modifiers, ...fields } = args;
      const names = (modifiers as string[] | undefined)?.map((name) => MODIFIER_NAMES[name]
        ?? refuse(CODES.invalidArgs, `This Mac cannot press '${name}' from here.`));
      return await send(session, "physical.input", {
        ...fields,
        ...(names?.length ? { modifiers: names } : {}),
        kind,
        holderId: controllerId,
      });
    },

    async dispose(): Promise<void> {
      if (live) await shutDown(live);
      stream.dispose();
    },
  };
}

export type MachineDesktopPhysical = ReturnType<typeof createMachineDesktopPhysical>;
