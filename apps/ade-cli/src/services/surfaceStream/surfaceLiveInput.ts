import { LIVE_VIDEO_INPUT_BATCH_MAX } from "../../../../desktop/src/shared/types/liveVideoBridge";
import {
  readSurfaceInputEvent,
  SURFACE_CONTROL_GRANT_TTL_MS,
  SURFACE_CONTROL_TAKEN_CODE,
  SURFACE_STREAM_VIEWER_UNKNOWN_CODE,
  SURFACE_WHEEL_MAX_PICTURES,
  type SurfaceControlGrant,
  type SurfaceControlNote,
  type SurfaceInputEvent,
} from "../../../../desktop/src/shared/types/surfaceStream";
import { messageOf, surfaceError } from "./surfaceStreamErrors";

/**
 * Who may drive an App Control app or a browser tab over its stream socket,
 * and what reaches it.
 *
 * A stream ticket is a viewer's, and input is a controller's. So the socket
 * alone never drives anything: the controller-only sync command
 * (`appControl.controlGrant`, `workTools.browserControlGrant`) allows one
 * viewer for `SURFACE_CONTROL_GRANT_TTL_MS`, and every message checks that
 * grant again, with the target it was given for. One viewer drives a surface
 * at a time: a new grant ends the last one, and that viewer is told.
 *
 * A button never stays down: a closed socket, a hidden viewer, a revoked,
 * expired or taken grant and a changed target all lift it.
 *
 * Input goes out one batch at a time. What arrives while a batch is on its way
 * is folded (the newest move, the sum of the wheel turns), so a slow page gets
 * fewer, larger steps and not a queue of old ones.
 */

/** Messages a second one viewer may send, with a burst for a flick or fast typing. */
const MESSAGES_PER_SECOND = 240;
const MESSAGE_BURST = 480;
/** Events waiting for a page that stopped answering. */
const MAX_QUEUED_EVENTS = 256;

export type SurfaceLiveInputDeps = {
  now: () => number;
  /**
   * Whether `key` is still what the grant was given for (the same App Control
   * session, the same tab). Asked for every message.
   */
  targetHolds: (key: string, target: string) => boolean;
  /** Puts events into the surface, in order. Resolves when it can take more. */
  send: (key: string, target: string, events: SurfaceInputEvent[], picture: SurfacePicture | null) => Promise<unknown>;
  /** Nobody drives the surface any more. Everything held was lifted before. */
  controlEnded: (key: string, target: string) => void;
  warn: (event: string, data: Record<string, unknown>) => void;
};

/** What the viewer looks at, from the last config record it received: the page's size in CSS px. */
export type SurfacePicture = {
  viewportWidth: number;
  viewportHeight: number;
  /** The app window in the picture. Null for a browser tab, which has one. */
  window: string | null;
};

type SurfaceGrantArgs = {
  viewerId: string;
  key: string;
  /** What the grant is for. A surface that becomes another one ends it. */
  target: string;
  /** Who asks, as the host knows them. Must be who asked for the ticket. */
  peerId: string | null;
  /** Only keep a grant this viewer still has: one taken by another device stays taken. */
  renew: boolean;
};

type Grant = { target: string; expiresAtMs: number; timer: ReturnType<typeof setTimeout> };
type Viewer = {
  key: string;
  peerId: string | null;
  grant: Grant | null;
  /** The viewer's last grant went to another device, so a renewal must not take it back. */
  taken: boolean;
  held: boolean;
  tokens: number;
  tokensAt: number;
  picture: SurfacePicture | null;
  notify: ((note: SurfaceControlNote) => void) | null;
};
type Queued = { event: SurfaceInputEvent; viewer: Viewer; target: string; picture: SurfacePicture | null };
type Surface = {
  queue: Queued[];
  sending: boolean;
  /** What must land before any more input goes out. */
  holding: Promise<unknown> | null;
  /** The last batch did not arrive, and the log says so. */
  failing: boolean;
  controller: Viewer | null;
  endedTarget: string | null;
};

/** A button comes up. It is never dropped, whatever else is. */
function isLift(event: SurfaceInputEvent): boolean {
  return event.t === "ptr" && (event.p === "up" || event.p === "cancel");
}

function isMovement(event: SurfaceInputEvent): boolean {
  return event.t === "wheel" || (event.t === "ptr" && event.p === "move");
}

function sameModifiers(a: { m?: readonly string[] }, b: { m?: readonly string[] }): boolean {
  return (a.m ?? []).join() === (b.m ?? []).join();
}

/** `next` folded into `last`, or null when both must be sent. */
function folded(last: SurfaceInputEvent, next: SurfaceInputEvent): SurfaceInputEvent | null {
  if (last.t === "wheel" && next.t === "wheel" && sameModifiers(last, next)) {
    const dx = last.dx + next.dx;
    const dy = last.dy + next.dy;
    // The desktop reads each event again and cuts a longer turn short.
    return Math.max(Math.abs(dx), Math.abs(dy)) <= SURFACE_WHEEL_MAX_PICTURES ? { ...next, dx, dy } : null;
  }
  if (last.t === "ptr" && next.t === "ptr" && last.p === "move" && next.p === "move" && sameModifiers(last, next)) return next;
  return null;
}

export function createSurfaceLiveInput(deps: SurfaceLiveInputDeps) {
  const viewers = new Map<string, Viewer>();
  const surfaces = new Map<string, Surface>();

  const surfaceFor = (key: string): Surface => {
    let surface = surfaces.get(key);
    if (!surface) {
      surface = { queue: [], sending: false, holding: null, failing: false, controller: null, endedTarget: null };
      surfaces.set(key, surface);
    }
    return surface;
  };

  const pump = (key: string, surface: Surface): void => {
    if (surface.sending || surface.holding) return;
    const first = surface.queue[0];
    if (!first) {
      // Told only once the last lift has gone out, and not when somebody drives again.
      if (surface.endedTarget != null && !surface.controller) deps.controlEnded(key, surface.endedTarget);
      surface.endedTarget = null;
      if (!surface.controller) surfaces.delete(key);
      return;
    }
    // One batch is for one target and one picture.
    const count = surface.queue.findIndex((queued) => queued.target !== first.target || queued.picture !== first.picture);
    // Lifts are queued past the limit, and a batch over it is refused whole.
    const batch = surface.queue.splice(0, Math.min(LIVE_VIDEO_INPUT_BATCH_MAX, count < 0 ? surface.queue.length : count));
    surface.sending = true;
    void Promise.resolve()
      .then(() => deps.send(key, first.target, batch.map((queued) => queued.event), first.picture))
      .then(() => {
        surface.failing = false;
      }, (error: unknown) => {
        // Once for each outage: a moving pointer sends dozens of batches a second.
        if (!surface.failing) deps.warn("surface_stream.live_input_failed", { key, error: messageOf(error) });
        surface.failing = true;
      })
      .then(() => {
        surface.sending = false;
        pump(key, surface);
      });
  };

  const enqueue = (viewer: Viewer, target: string, event: SurfaceInputEvent): void => {
    const surface = surfaceFor(viewer.key);
    const last = surface.queue[surface.queue.length - 1];
    const fold = last && last.viewer === viewer && last.target === target && last.picture === viewer.picture
      ? folded(last.event, event)
      : null;
    if (fold) {
      last!.event = fold;
    } else {
      if (surface.queue.length >= MAX_QUEUED_EVENTS) {
        // A stopped page: old movement is worth nothing, a release always is.
        const stale = surface.queue.findIndex((queued) => isMovement(queued.event));
        if (stale >= 0) surface.queue.splice(stale, 1);
        else if (!isLift(event)) return;
      }
      surface.queue.push({ event, viewer, target, picture: viewer.picture });
    }
    pump(viewer.key, surface);
  };

  /** Lifts what the viewer holds. The rest of what it had waiting is dropped. */
  const lift = (viewer: Viewer, target: string): void => {
    const surface = surfaces.get(viewer.key);
    if (surface) surface.queue = surface.queue.filter((queued) => queued.viewer !== viewer || isLift(queued.event));
    if (!viewer.held) return;
    viewer.held = false;
    enqueue(viewer, target, { t: "ptr", p: "cancel" });
  };

  const endGrant = (viewer: Viewer, state: SurfaceControlNote["state"] | null): void => {
    const grant = viewer.grant;
    if (!grant) return;
    clearTimeout(grant.timer);
    viewer.grant = null;
    lift(viewer, grant.target);
    const surface = surfaceFor(viewer.key);
    if (surface.controller === viewer) surface.controller = null;
    surface.endedTarget = grant.target;
    pump(viewer.key, surface);
    if (!state) return;
    try {
      viewer.notify?.({ t: "control", state });
    } catch {
      // The socket is going away, and its close ends the viewer.
    }
  };

  /** The viewer's grant when it holds right now. One that does not is ended here. */
  const activeGrant = (viewer: Viewer): Grant | null => {
    const grant = viewer.grant;
    if (!grant) return null;
    if (grant.expiresAtMs > deps.now() && deps.targetHolds(viewer.key, grant.target)) return grant;
    endGrant(viewer, "ended");
    return null;
  };

  /** The viewer only when the id, the surface and the asking device all match. */
  const find = (args: { viewerId: string; key: string; peerId: string | null }): Viewer | null => {
    const viewer = viewers.get(args.viewerId);
    return viewer && viewer.key === args.key && viewer.peerId === args.peerId ? viewer : null;
  };

  const takeToken = (viewer: Viewer): boolean => {
    const at = deps.now();
    viewer.tokens = Math.min(MESSAGE_BURST, viewer.tokens + ((at - viewer.tokensAt) * MESSAGES_PER_SECOND) / 1_000);
    viewer.tokensAt = at;
    if (viewer.tokens < 1) return false;
    viewer.tokens -= 1;
    return true;
  };

  return {
    /** Names a ticket's viewer. It has no grant. */
    register(args: { viewerId: string; key: string; peerId: string | null }): void {
      viewers.set(args.viewerId, {
        key: args.key,
        peerId: args.peerId,
        grant: null,
        taken: false,
        held: false,
        tokens: MESSAGE_BURST,
        tokensAt: deps.now(),
        picture: null,
        notify: null,
      });
    },

    /** The viewer's socket is open: `notify` tells it when it lost control. */
    attached(viewerId: string, notify: (note: SurfaceControlNote) => void): void {
      const viewer = viewers.get(viewerId);
      if (viewer) viewer.notify = notify;
    },

    /** The picture its next input points at. */
    showed(viewerId: string, picture: SurfacePicture): void {
      const viewer = viewers.get(viewerId);
      if (viewer) viewer.picture = picture;
    },

    /** The ticket expired or the socket closed. */
    forget(viewerId: string): void {
      const viewer = viewers.get(viewerId);
      if (!viewer) return;
      viewers.delete(viewerId);
      viewer.notify = null;
      endGrant(viewer, null);
    },

    /** Lift what the viewer holds and keep its grant: it went hidden. */
    release(viewerId: string): void {
      const viewer = viewers.get(viewerId);
      if (viewer?.grant) lift(viewer, viewer.grant.target);
    },

    /** The caller has already checked that the asker is a controller. */
    grant(args: SurfaceGrantArgs): SurfaceControlGrant {
      const viewer = find(args);
      if (!viewer) {
        throw surfaceError(SURFACE_STREAM_VIEWER_UNKNOWN_CODE, "This live view is not open any more. Open it again to take control.");
      }
      const previous = surfaces.get(args.key)?.controller ?? null;
      // A viewer that reconnected renews under a new id: its own old socket is not another device.
      const otherDevice = previous != null && previous !== viewer && previous.peerId !== viewer.peerId;
      if (args.renew && !viewer.grant && (viewer.taken || otherDevice)) {
        throw surfaceError(SURFACE_CONTROL_TAKEN_CODE, "Another device took control.");
      }
      if (viewer.grant && viewer.grant.target !== args.target) endGrant(viewer, null);
      if (viewer.grant) clearTimeout(viewer.grant.timer);
      const surface = surfaceFor(args.key);
      surface.controller = viewer;
      if (previous && previous !== viewer) {
        previous.taken = true;
        endGrant(previous, "taken");
      }
      viewer.taken = false;
      const timer = setTimeout(() => {
        if (viewer.grant?.timer === timer) endGrant(viewer, "ended");
      }, SURFACE_CONTROL_GRANT_TTL_MS);
      timer.unref?.();
      viewer.grant = { target: args.target, expiresAtMs: deps.now() + SURFACE_CONTROL_GRANT_TTL_MS, timer };
      return { ok: true, expiresInMs: SURFACE_CONTROL_GRANT_TTL_MS };
    },

    /** Input for the surface waits until `landed`, in order. A viewer that loses its grant meanwhile loses what waits. */
    hold(key: string, landed: Promise<unknown>): void {
      const surface = surfaceFor(key);
      surface.holding = landed;
      void landed.finally(() => {
        if (surface.holding !== landed) return;
        surface.holding = null;
        pump(key, surface);
      });
    },

    /** Whether somebody has control of the surface. */
    controlled: (key: string): boolean => surfaces.get(key)?.controller != null,

    /** The device in control of the surface right now. Null for nobody. */
    controllerOf(key: string): { peerId: string | null } | null {
      const controller = surfaces.get(key)?.controller;
      return controller && activeGrant(controller) ? { peerId: controller.peerId } : null;
    },

    /** Ends the grant. A viewer that is gone has none, so that is a success too. */
    revoke(args: { viewerId: string; key: string; peerId: string | null }): SurfaceControlGrant {
      const viewer = find(args);
      if (viewer) endGrant(viewer, null);
      return { ok: true, expiresInMs: 0 };
    },

    /** The surface became another one, or went away: nobody's grant for it holds. */
    targetChanged(key: string): void {
      const controller = surfaces.get(key)?.controller;
      if (controller) activeGrant(controller);
    },

    /** An input message from the viewer's own socket. */
    onMessage(viewerId: string, message: Record<string, unknown>): void {
      const viewer = viewers.get(viewerId);
      if (!viewer) return;
      const event = readSurfaceInputEvent(message);
      if (!event) return;
      const lifts = isLift(event);
      if (!takeToken(viewer) && !lifts) return;
      const grant = activeGrant(viewer);
      if (!grant) return;
      if (lifts) {
        if (!viewer.held) return;
        viewer.held = false;
      } else if (event.t === "ptr" && event.p === "down") {
        viewer.held = true;
      }
      enqueue(viewer, grant.target, event);
    },

    dispose(): void {
      for (const viewer of viewers.values()) {
        viewer.notify = null;
        endGrant(viewer, null);
      }
      viewers.clear();
    },
  };
}
