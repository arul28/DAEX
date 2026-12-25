/**
 * The physical side of Machine Desktop: one real display, or one app window,
 * of this computer, for the owner's paired controller devices.
 *
 * Nothing here has a path to or from the lane screens or the private machine
 * desktops: another helper process, another stream, another lease. The host
 * (`machineDesktopHost.ts`) decides who may call; this file decides whether the
 * person at this computer allowed it, again at every call and once a second
 * while a screen is shared.
 */
import type { Logger } from "../../../../desktop/src/main/services/logging/logger";
import { createVideoRecordSplitter } from "../../../../desktop/src/main/services/media/videoRecords";
import { createMacDesktopSyncStream, macDesktopSubscriptionKey, type MacDesktopSyncStreamSink } from "../../../../desktop/src/main/services/macDesktop/macDesktopSyncStream";
import { MAC_DESKTOP_LEASE_TTL_MS, type MacDesktopEventPayload, type MacDesktopLeaseState } from "../../../../desktop/src/shared/types/macDesktop";
import { VIDEO_RECORD_FLAG_KEYFRAME, VIDEO_RECORD_TYPE_CONFIG, VIDEO_RECORD_TYPE_SYSTEM_AUDIO } from "../../../../desktop/src/shared/types/videoRecords";
import {
  MACHINE_DESKTOP_ERROR_CODES as CODES,
  type MachineDesktopEndedReason,
  type MachineDesktopInputKind,
  type MachineDesktopFitSize,
  type MachineDesktopPhysicalCapability,
  type MachineDesktopPhysicalTarget,
  type MachineDesktopPhysicalTargets,
} from "../../../../desktop/src/shared/types/machineDesktop";
import { MachineDesktopError } from "./machineDesktopError";
import { effectivePhysicalConsent, type MachineDesktopPhysicalConsent } from "./machineDesktopPhysicalConsent";
import { PhysicalDriverError, type PhysicalDriver } from "./machineDesktopPhysicalDriver";

const CONSENT_CHECK_MS = 1_000;
const PROBE_KEEP_MS = 10_000;
const DEFAULT_FPS = 30;
const SCREEN_SHARING_SETTINGS = "Open DAEX → Connections → Phone → Screen Sharing on this computer.";

export type MachineDesktopPhysicalGeometry = {
  width: number;
  height: number;
  scale: number | null;
  name: string | null;
  locked: boolean;
  accessibilityGranted?: boolean;
};

export type MachineDesktopPhysicalDeps = {
  platform: NodeJS.Platform;
  /** This computer has the native helper. */
  available: () => boolean;
  consent: () => MachineDesktopPhysicalConsent | null;
  signedInUserId?: () => string | null;
  startDriver: () => Promise<PhysicalDriver>;
  logger: Logger;
  now?: () => number;
  setInterval?: (callback: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
};

type Live = {
  id: string;
  accountOwnerUserId?: string;
  driver: PhysicalDriver;
  fullDisplay: boolean;
  fit?: MachineDesktopFitSize;
  geometry: MachineDesktopPhysicalGeometry;
  lease: { holderId: string; label: string | null; grantedAtMs: number; expiresAtMs: number } | null;
  owners: Map<string, { fps: number | null; bitrateKbps: number | null } | null>;
  readers: Set<Reader>;
  lockGeneration: number;
  localCursor: { owner: string; holder: string } | null;
  cursorHidden: boolean;
  displayMode?: "virtual" | "shared";
  audioAvailable: boolean;
  audioOwners: Map<string, { sink: MacDesktopSyncStreamSink; subscriptionId: string; seq: number; start: number }>;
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
  reset?: () => void;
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
    ...(typeof result.accessibilityGranted === "boolean" ? { accessibilityGranted: result.accessibilityGranted } : {}),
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
  let requesting = false;
  let retryPromptAt = 0;
  // Fallback for older helpers that omit Accessibility from live geometry.
  let accessibilityGranted = false;
  let probe: { at: number; result: Promise<Record<string, unknown>> } | null = null;
  let onEnded: (id: string, reason: MachineDesktopEndedReason, message: string | null) => void = () => {};
  let onChanged: (id: string, geometry: MachineDesktopPhysicalGeometry) => void = () => {};

  const windows = deps.platform === "win32";
  // The Windows helper treats cmd as Ctrl for common shortcuts like Copy.
  // The system key (Win+D, etc.) must stay distinct.
  const systemKey = windows ? "win" : "cmd";
  const modifierNames: Record<string, string> = {
    cmd: "cmd", command: "cmd", win: systemKey, super: systemKey, meta: systemKey,
    ctrl: "ctrl", control: "ctrl", alt: "alt", opt: "alt", option: "alt", shift: "shift",
  };
  const supported = () => (deps.platform === "darwin" || windows) && deps.available();
  const requireSupported = (): void => {
    if (!supported()) refuse(CODES.physicalUnsupported, unsupportedReason());
  };

  const currentConsent = () => effectivePhysicalConsent(deps.consent(), deps.signedInUserId);
  const hasAccessibility = () => windows || (live?.geometry.accessibilityGranted ?? accessibilityGranted);

  const requireConsent = (control = false): MachineDesktopPhysicalConsent => {
    const consent = currentConsent();
    if (!consent) {
      refuse(CODES.physicalNotAllowed, `Screen sharing is off. ${SCREEN_SHARING_SETTINGS}`);
    }
    if (control && !consent.control) {
      refuse(CODES.physicalNotAllowed, `This computer only allows viewing. ${SCREEN_SHARING_SETTINGS} Choose View and Control.`);
    }
    return consent;
  };

  const unsupportedReason = (): string => windows || deps.platform === "darwin"
    ? "Screen sharing needs the desktop helper. Update DAEX on this computer."
    : "This platform does not support sharing the signed-in desktop.";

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
      session.audioOwners.clear();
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
    const consent = currentConsent();
    // The helper reads the same file and leaves by itself; this is for one that does not.
    // Disconnect existing viewers when a local grant changes to an account
    // grant, or when the owner switches accounts.
    if (!consent || consent.accountOwnerUserId !== session.accountOwnerUserId) {
      return endedByItself(session, "revoked", null);
    }
    if (!consent.systemAudio && session.audioOwners.size) {
      session.audioOwners.clear();
      void queued(session, () => stopAudio(session));
    }
    if (!consent.control && session.lease) {
      session.lease = null;
      void session.driver.request("physical.lease.clear").catch(() => undefined);
    }
    if (session.localCursor && !leaseState(session)) {
      session.localCursor = null;
      refreshCursor(session);
    }
  };

  /** One short-lived helper for a question outside a session. */
  const ask = async (op: string, fields?: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const driver = await deps.startDriver();
    try {
      if (windows && op === "physical.hello" && driver.initialHello) return driver.initialHello;
      return await driver.request(op, fields);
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
    const fps = tightest("fps") ?? DEFAULT_FPS;
    void session.driver.request("physical.stream.rate", {
      fps: caps.length > 1 ? Math.min(DEFAULT_FPS, fps) : fps,
      ...(bitrateKbps ? { bitrateKbps } : {}),
    }).catch(() => undefined);
  };

  const queued = <T>(session: Live, run: () => Promise<T>): Promise<T> => {
    const next = session.streamQueue.then(run, run);
    session.streamQueue = next.catch(() => undefined);
    return next;
  };

  // One encoder feeds every viewer. Suppress its cursor only for a sole
  // controller painting a local pointer. Never leave a spectator without one.
  const syncCursor = async (session: Live): Promise<void> => {
    if (!session.driver.canSetCursor || session.ended || session.ending || !session.streaming) return;
    const pref = session.localCursor;
    const hide = !!pref && session.owners.size === 1 && session.owners.has(pref.owner)
      && !session.geometry.locked && leaseState(session)?.holderId === pref.holder;
    if (hide === session.cursorHidden) return;
    try {
      await send(session, "physical.stream.cursor", { visible: !hide });
      session.cursorHidden = hide;
    } catch {
      deps.logger.warn("machine_desktop.cursor_update_failed", { hide });
    }
  };
  const refreshCursor = (session: Live): void => { void queued(session, () => syncCursor(session)); };

  const stopIfUnwatched = (session: Live): Promise<void> => queued(session, async () => {
    if (session.ended || session.ending || session.owners.size > 0 || !session.streaming) return;
    session.streaming = false;
    session.config = null;
    try {
      const result = await session.driver.request("physical.stream.stop");
      if (result.width != null && !session.ended) {
        session.geometry = geometryOf(result);
        if (session.displayMode) {
          session.displayMode = result.displayMode === "virtual" ? "virtual" : "shared";
        }
        onChanged(session.id, session.geometry);
      }
    } catch (error) {
      // Do not leave a display fitted with no viewers if the helper stopped answering.
      endedByItself(session, "error", "Could not stop screen sharing.");
      throw error;
    }
  });

  const stopAudio = async (session: Live): Promise<void> => {
    if (session.ended || session.ending || !session.streaming || session.audioOwners.size) return;
    try {
      const result = await send(session, "physical.stream.audio", { enabled: false });
      if (result.enabled !== false) throw new Error("System audio stop was not confirmed.");
    } catch {
      // Never leave an unconfirmed audio capture running after the last listener leaves.
      endedByItself(session, "error", "Could not stop system audio.");
    }
  };

  const stream = createMacDesktopSyncStream({
    inputClock: () => performance.now(),
    logger: deps.logger,
    startStream: async ({ laneId, ownerId }) => {
      requireConsent();
      const session = requireLive(laneId);
      session.owners.set(ownerId, null);
      try {
        await queued(session, async () => {
          if (session.streaming) return syncCursor(session);
          const fit = requireConsent().control && hasAccessibility() ? session.fit : undefined;
          try {
            const started = await send(session, "physical.stream.start", fit ? { fit } : {});
            session.geometry = geometryOf(started);
            session.displayMode = session.fullDisplay && (started.displayMode === "virtual" || started.displayMode === "shared")
              ? started.displayMode : undefined;
            session.audioAvailable = session.fullDisplay && started.systemAudioAvailable === true;
            session.streaming = true;
            await syncCursor(session);
            onChanged(session.id, session.geometry);
          } catch (error) {
            if (fit) endedByItself(session, "error", "Could not start the fitted screen.");
            throw error;
          }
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
      if (session.localCursor?.owner === ownerId) session.localCursor = null;
      refreshCursor(session);
      const listening = session.audioOwners.delete(ownerId);
      if (listening && !session.audioOwners.size) await queued(session, () => stopAudio(session));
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
        if (!session.readers.has(reader) || session.geometry.locked || !reader.awaitingKeyframe) return;
        if (session.config && !reader.configured) {
          reader.configured = true;
          reader.push(session.config);
        }
        void session.driver.request("physical.stream.keyframe").catch(() => undefined);
      });
      return {
        onChunk: (callback) => { onChunk = callback; },
        onReset: (callback) => { reader.reset = callback; },
        onEnd: (callback) => { onEnd = callback; },
        onError: () => {},
        close: () => { session.readers.delete(reader); },
      };
    },
  });

  const attachVideo = (session: Live): void => {
    const splitter = createVideoRecordSplitter();
    let partialGeneration = session.lockGeneration;
    session.driver.onVideo((chunk) => {
      if (session.ended) return;
      // Events and video come from different pipes. Finish parsing a packet
      // spanning a lock boundary to retain framing, but never forward it.
      const crossedLock = splitter.pendingBytes() > 0 && partialGeneration !== session.lockGeneration;
      let records;
      try {
        records = splitter.push(chunk);
        if (records.length || !crossedLock) partialGeneration = session.lockGeneration;
      } catch (error) {
        return endedByItself(session, "error", error instanceof Error ? error.message : String(error));
      }
      for (const record of records) {
        if (session.ending || session.ended) return;
        const isConfig = record.type === VIDEO_RECORD_TYPE_CONFIG;
        // The restarted helper may supply the new dimensions before its
        // unlock event. Keep only the metadata, never a slice pinning video.
        if (isConfig) session.config = Buffer.from(record.raw);
        if (session.geometry.locked || (crossedLock && record === records[0])) continue;
        if (record.type === VIDEO_RECORD_TYPE_SYSTEM_AUDIO) {
          const bytes = record.payload.length;
          if (!session.audioOwners.size || !bytes || bytes > 4800 || bytes % 2) continue;
          const consent = currentConsent();
          if (!consent || consent.accountOwnerUserId !== session.accountOwnerUserId) {
            return endedByItself(session, "revoked", null);
          }
          if (!consent.systemAudio) {
            session.audioOwners.clear();
            void queued(session, () => stopAudio(session));
            continue;
          }
          const data = record.payload.toString("base64");
          for (const listener of session.audioOwners.values()) {
            // No retries or video ack debt for stale sound.
            try {
              if (listener.sink.pendingBytes() >= 64 * 1024) continue;
              listener.sink.sendRecord({
                subscriptionId: listener.subscriptionId, kind: "audio", seq: listener.seq++, keyframe: false,
                timestampUs: Math.max(0, (now() - listener.start) * 1000), data,
              });
            } catch { /* Connection teardown releases this owner. */ }
          }
          continue;
        }
        const isKeyframe = !isConfig && (record.flags & VIDEO_RECORD_FLAG_KEYFRAME) !== 0;
        for (const reader of [...session.readers]) {
          if (isConfig) {
            reader.configured = true;
          } else if (reader.awaitingKeyframe) {
            if (!isKeyframe || !session.config) continue;
            if (!reader.configured) {
              reader.configured = true;
              reader.push(session.config);
            }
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
    if (!held && session.localCursor) {
      session.localCursor = null;
      refreshCursor(session);
    }
    const previous = session.lease;
    const at = now();
    const next = {
      holderId,
      label: label ?? previous?.label ?? null,
      grantedAtMs: held && previous ? previous.grantedAtMs : at,
      expiresAtMs: at + MAC_DESKTOP_LEASE_TTL_MS,
    };
    // Before the request, so a second device cannot take it in between.
    session.lease = next;
    try {
      // The label puts the controlling device's name on the notice at the Mac.
      // Display changes briefly reject other commands. Serialize renewals with
      // the resize and recheck the reservation after waiting for it.
      await queued(session, async () => {
        requireLive(session.id);
        if (session.lease !== next || !leaseState(session) ||
            requireConsent(true).accountOwnerUserId !== session.accountOwnerUserId) {
          refuse(CODES.leaseRequired, "Take control of this screen first.");
        }
        await send(session, "physical.lease.set", {
          holderId,
          expiresAtMs: next.expiresAtMs,
          ...(next.label ? { label: next.label } : {}),
        });
      });
    } catch (error) {
      if (session.lease === next) session.lease = null;
      throw error;
    }
    if (session.ended || session.lease !== next) refuse(CODES.sessionNotFound, "That screen is no longer shared.");
    const state = leaseState(session);
    if (!state) refuse(CODES.leaseRequired, "Take control of this screen first.");
    return state;
  };

  async function capability(): Promise<MachineDesktopPhysicalCapability> {
    const base = { optInRequired: true as const, enabled: false, control: false, expiresAt: null };
    if (!supported()) {
      return { ...base, supported: false, targets: [], reason: unsupportedReason() };
    }
    const consent = currentConsent();
    const on: MachineDesktopPhysicalCapability = {
      ...base,
      supported: true,
      enabled: !!consent,
      control: consent?.control === true,
      expiresAt: consent?.expiresAtMs ? new Date(consent.expiresAtMs).toISOString() : null,
      targets: windows ? ["display"] : ["display", "window"],
      ...(!consent ? { reason: `Screen sharing is off. ${SCREEN_SHARING_SETTINGS}` } : {}),
    };
    // Windows hello reports console availability without enumerating any targets.
    if (!consent && !windows) return on;
    if (!probe || now() - probe.at > PROBE_KEEP_MS) {
      const result = windows && live && !live.ended && !live.ending
        ? live.driver.request("physical.hello")
        : ask("physical.hello");
      probe = { at: now(), result };
    }
    const currentProbe = probe;
    try {
      const hello = await currentProbe.result;
      const available = on.control && hello.fitSupported === true ? {
        ...on, fitSupported: true as const,
        ...(!windows && hello.liveFitSupported === true ? { liveFitSupported: true as const } : {}),
      } : on;
      // A retry immediately after unlocking or returning to the console must see the change.
      if (probe === currentProbe && (hello.locked !== false || (windows && hello.inConsoleSession !== true))) probe = null;
      if (windows) {
        if (hello.inConsoleSession !== true) {
          return { ...on, control: false, targets: [], reason: "DAEX is running in a disconnected or remote session. Open DAEX on this PC’s console." };
        }
        if (hello.locked !== false) return { ...on, control: false, targets: [], reason: "This PC is locked. Unlock it at the PC first." };
        return available;
      }
      const permissions = (hello.permissions ?? {}) as { screenRecording?: unknown; accessibility?: unknown };
      if (hello.locked !== false) return { ...on, control: false, targets: [], reason: "That Mac is locked. Unlock it at the Mac first." };
      const needsAccessibility = permissions.accessibility !== "granted";
      if (probe === currentProbe) accessibilityGranted = !needsAccessibility;
      const missingPermissions: NonNullable<MachineDesktopPhysicalCapability["missingPermissions"]> = [];
      if (permissions.screenRecording !== "granted") missingPermissions.push("screenRecording");
      if (on.control && needsAccessibility) missingPermissions.push("accessibility");
      if (missingPermissions.length) {
        // A new helper sees newly granted Screen Recording. Do not cache a denial through the phone's retry window.
        if (probe === currentProbe) probe = null;
        const needsPicture = missingPermissions.includes("screenRecording");
        return {
          ...on, control: false, missingPermissions,
          canRequestPermissions: hello.canRequestPermissions === true,
          ...(needsPicture ? { setupRequired: true, targets: [] } : {}),
          reason: needsPicture
            ? "Allow Screen Recording for DAEX in System Settings on that Mac."
            : "You can watch. To control it, allow Accessibility for DAEX in System Settings on that Mac.",
        };
      }
      return available;
    } catch (error) {
      if (probe === currentProbe) probe = null;
      const failure = translated(error);
      return {
        ...on, control: false, targets: [],
        ...(failure instanceof MachineDesktopError && failure.code === CODES.physicalUnsupported ? { supported: false } : {}),
        reason: failure instanceof Error ? failure.message : String(failure),
      };
    }
  }

  return {
    stream,

    audioAvailable(id: string): boolean {
      return live?.id === id && live.audioAvailable && !live.ended && !live.ending && currentConsent()?.systemAudio === true;
    },

    async setAudio(id: string, subscriptionId: string, sink: MacDesktopSyncStreamSink, enabled: boolean): Promise<boolean> {
      const session = requireLive(id);
      const owner = macDesktopSubscriptionKey(sink.connectionId, subscriptionId);
      return queued(session, async () => {
        requireLive(id);
        if (!session.audioAvailable || !session.owners.has(owner)) refuse(CODES.invalidArgs, "System audio is unavailable.");
        if (!enabled) {
          if (session.audioOwners.delete(owner) && !session.audioOwners.size) await stopAudio(session);
          return false;
        }
        const grant = requireConsent();
        if (session.geometry.locked || !grant.systemAudio || grant.accountOwnerUserId !== session.accountOwnerUserId) {
          refuse(CODES.physicalNotAllowed, "Unlock the computer and enable system audio in Screen Sharing.");
        }
        if (session.audioOwners.has(owner)) return true;
        if (!session.audioOwners.size) {
          let answer: Record<string, unknown>;
          try {
            answer = await send(session, "physical.stream.audio", { enabled: true });
          } catch (error) {
            await stopAudio(session);
            throw error;
          }
          const consent = currentConsent();
          if (answer.enabled !== true || !session.owners.has(owner) || session.ended || session.ending ||
              session.geometry.locked || !consent?.systemAudio || consent.accountOwnerUserId !== session.accountOwnerUserId) {
            await stopAudio(session);
            refuse(CODES.physicalNotAllowed, "Could not start system audio.");
          }
        }
        session.audioOwners.set(owner, { sink, subscriptionId, seq: 0, start: now() });
        return true;
      });
    },

    displayMode(id: string): "virtual" | "shared" | undefined {
      return live?.id === id && !live.ended && live.streaming && live.owners.size > 0 ? live.displayMode : undefined;
    },

    async changeDisplay(
      id: string,
      subscriptionId: string,
      connectionId: string,
      holder: string,
      fit?: MachineDesktopFitSize,
    ): Promise<{ unchanged: boolean }> {
      const session = requireLive(id);
      const owner = macDesktopSubscriptionKey(connectionId, subscriptionId);
      return queued(session, async () => {
        requireLive(id);
        if (requireConsent(true).accountOwnerUserId !== session.accountOwnerUserId) {
          refuse(CODES.physicalNotAllowed, "Screen sharing access changed.");
        }
        if (!session.streaming || !session.displayMode || session.geometry.locked) {
          refuse(CODES.fitUnsupported, "This screen cannot change display modes.");
        }
        if (!session.owners.has(owner) || leaseState(session)?.holderId !== holder) {
          refuse(CODES.leaseRequired, "Take control to resize this display.");
        }
        if ((fit && session.displayMode === "virtual" && session.geometry.width === fit.width && session.geometry.height === fit.height) ||
            (!fit && session.displayMode === "shared")) {
          return { unchanged: true };
        }
        const next = await send(session, "physical.stream.display", { holderId: holder, ...(fit ? { fit } : {}) });
        requireLive(id);
        session.geometry = geometryOf(next);
        session.displayMode = next.displayMode === "virtual" ? "virtual" : "shared";
        // A Windows resize belongs to the current controller. Replaying it
        // at stream start would hit the old physical monitor fit path.
        session.fit = !windows && session.displayMode === "virtual" ? fit : undefined;
        onChanged(id, session.geometry);
        return { unchanged: next.displayUnchanged === true };
      });
    },

    async setLocalCursor(id: string, subscriptionId: string, sink: MacDesktopSyncStreamSink, holder: string, enabled: boolean): Promise<void> {
      const session = requireLive(id);
      const owner = macDesktopSubscriptionKey(sink.connectionId, subscriptionId);
      await queued(session, async () => {
        requireConsent(true);
        if (!session.owners.has(owner) || leaseState(session)?.holderId !== holder) {
          refuse(CODES.leaseRequired, "Take control to change the cursor.");
        }
        session.localCursor = enabled ? { owner, holder } : null;
        await syncCursor(session);
      });
    },

    /** What the host does when a session ends or changes by itself. */
    listen(listeners: { ended: typeof onEnded; changed: typeof onChanged }): void {
      onEnded = listeners.ended;
      onChanged = listeners.changed;
    },

    allowsPairing(owner: string | null | undefined): boolean {
      const scope = deps.consent()?.accountOwnerUserId;
      return !scope || (scope === owner && scope === deps.signedInUserId?.());
    },

    liveDrag: (id: string): boolean => live?.id === id && live.fullDisplay && live.streaming && live.driver.liveDrag === true,
    canSetCursor: (id: string): boolean => live?.id === id && live.driver.canSetCursor === true,

    viewOnly: (): boolean => !hasAccessibility() || currentConsent()?.control !== true,

    /** The session is still shared: its helper has not ended or begun to. */
    isLive: (id: string): boolean => Boolean(live && live.id === id && !live.ended && !live.ending),

    capability,

    async requestPermission(permission: "screenRecording" | "accessibility"): Promise<MachineDesktopPhysicalCapability> {
      requireSupported();
      if (deps.platform !== "darwin") refuse(CODES.physicalUnsupported, "This request needs a Mac.");
      requireConsent(permission === "accessibility");
      if (requesting || now() < retryPromptAt) refuse(CODES.setupRequired, "Check System Settings on the Mac.");
      requesting = true;
      try {
        probe = null;
        const current = await capability();
        if (!current.canRequestPermissions || !current.missingPermissions?.includes(permission)) return current;
        requireConsent(permission === "accessibility");
        retryPromptAt = now() + 5_000;
        await ask("physical.requestPermission", { permission, allowPrompt: true });
        probe = null;
        return await capability();
      } catch (error) {
        throw translated(error);
      } finally {
        requesting = false;
      }
    },

    async targets(): Promise<MachineDesktopPhysicalTargets> {
      requireSupported();
      requireConsent();
      try {
        // Windows can enumerate on the running helper. A fitted Mac needs its existing mirror mapping.
        const result = live && (windows || live.fit) && !live.ended && !live.ending
          ? await send(live, "physical.targets")
          : await ask("physical.targets");
        return {
          displays: (result.displays ?? []) as MachineDesktopPhysicalTargets["displays"],
          windows: windows ? [] : (result.windows ?? []) as MachineDesktopPhysicalTargets["windows"],
        };
      } catch (error) {
        throw translated(error);
      }
    },

    async start(args: { id: string; target: MachineDesktopPhysicalTarget; viewerLabel: string | null; fit?: MachineDesktopFitSize }): Promise<MachineDesktopPhysicalGeometry> {
      requireSupported();
      const { accountOwnerUserId } = requireConsent();
      if (windows && args.target.type !== "display") refuse(CODES.physicalUnsupported, "Choose a display on this PC.");
      // One that just ended may still be leaving.
      if (live?.ended || live?.ending) await shutDown(live);
      if (live) refuse(CODES.sessionLimit, "This computer's screen is already shared. Open that session, or stop it first.");
      let driver: PhysicalDriver;
      try {
        driver = await deps.startDriver();
      } catch (error) {
        throw translated(error);
      }
      if (live) {
        await driver.close();
        refuse(CODES.sessionLimit, "This computer's screen is already shared. Open that session, or stop it first.");
      }
      // A previous capability probe may predate a grant, or still be in flight.
      probe = null;
      const permissions = driver.initialHello?.permissions as { accessibility?: unknown } | undefined;
      if (!windows && permissions) accessibilityGranted = permissions.accessibility === "granted";
      const session: Live = {
        id: args.id,
        accountOwnerUserId,
        driver,
        fullDisplay: args.target.type === "display",
        fit: args.target.type === "display" && hasAccessibility() && currentConsent()?.control ? args.fit : undefined,
        geometry: { width: 0, height: 0, scale: null, name: null, locked: false },
        lease: null,
        owners: new Map(),
        readers: new Set(),
        lockGeneration: 0,
        localCursor: null,
        cursorHidden: false,
        audioAvailable: false,
        audioOwners: new Map(),
        config: null,
        streamQueue: Promise.resolve(),
        streaming: false,
        ending: false,
        ended: false,
      };
      live = session;
      driver.onEvent((event) => {
        if (session.ended) return;
        if (event.event === "physical.ended") {
          const reason = typeof event.reason === "string" ? event.reason : "";
          endedByItself(session, ENDED_REASONS[reason] ?? "error", typeof event.message === "string" ? event.message : null);
        } else if (event.event === "physical.changed") {
          const prev = session.geometry;
          const wasLocked = prev.locked;
          try {
            session.geometry = geometryOf(event);
          } catch {
            return;
          }
          // The Windows helper omits `displayMode` on `physical.changed` snapshots when
          // an unlocked monitor restores or resizes manually; treat any resize out of
          // virtual mode as returning to shared mode so status stays accurate.
          if (
            windows && session.displayMode && (
              event.displayMode === "shared"
              || session.geometry.locked
              || (session.displayMode === "virtual" && (prev.width !== session.geometry.width || prev.height !== session.geometry.height))
            )
          ) {
            session.displayMode = "shared";
          }
          const granted = session.geometry.accessibilityGranted;
          if (!windows && granted !== undefined && granted !== accessibilityGranted) {
            accessibilityGranted = granted;
            probe = null;
          }
          if (wasLocked !== session.geometry.locked) {
            probe = null;
            session.lockGeneration++;
            if (session.geometry.locked) {
              for (const reader of session.readers) {
                reader.configured = false;
                reader.awaitingKeyframe = true;
                reader.reset?.();
              }
            } else if (session.streaming && session.readers.size) {
              void session.driver.request("physical.stream.keyframe").catch(() => undefined);
            }
          }
          // Mirror the helper's lease loss on lock or Accessibility revocation.
          if (session.geometry.locked || session.geometry.accessibilityGranted === false) {
            session.lease = null;
            session.localCursor = null;
          }
          refreshCursor(session);
          onChanged(session.id, session.geometry);
        }
      });
      driver.onExit(() => endedByItself(session, currentConsent() ? "error" : "revoked", null));
      attachVideo(session);
      try {
        session.geometry = geometryOf(await send(session, "physical.open", {
          target: args.target,
          ...(args.viewerLabel ? { viewer: args.viewerLabel } : {}),
        }));
        if (requireConsent().accountOwnerUserId !== accountOwnerUserId) {
          refuse(CODES.physicalNotAllowed, "Screen sharing access changed. Open the screen again.");
        }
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
      session.localCursor = null;
      refreshCursor(session);
      // Send immediately. Mac accepts releases during a resize.
      // Windows processes the release when its resize finishes.
      await send(session, "physical.lease.clear");
      return leaseState(session);
    },

    /** `args` are the host's checked fields; points are target-local. */
    async input(kind: MachineDesktopInputKind, args: Record<string, unknown>): Promise<unknown> {
      const session = requireLive(String(args.laneId));
      if (kind !== "releaseInput") requireConsent(true);
      const { laneId: _laneId, controllerId, mode: _mode, silent: _silent, modifiers, ...fields } = args;
      const names = (modifiers as string[] | undefined)?.map((name) => modifierNames[name]
        ?? refuse(CODES.invalidArgs, `This computer cannot press '${name}' from here.`));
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
