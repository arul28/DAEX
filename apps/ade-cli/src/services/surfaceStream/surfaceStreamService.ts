import type { LiveSurfaceUse } from "../../../../desktop/src/main/services/analytics/agentTurnProductAnalytics";
import {
  APPLE_STREAM_TICKET_TTL_MS,
  createAppleStreamRelay,
  type AppleStreamRelay,
  type AppleStreamSource,
  type AppleStreamUpstream,
} from "../../../../desktop/src/main/services/ios/appleStreamRelay";
import type { Logger } from "../../../../desktop/src/main/services/logging/logger";
import { withTimeout } from "../../../../desktop/src/main/services/shared/withTimeout";
import type { AppControlEventPayload, AppControlScreencastFrame, AppControlSession } from "../../../../desktop/src/shared/types/appControl";
import { LIVE_VIDEO_BITRATE_KBPS } from "../../../../desktop/src/shared/types/liveVideoBridge";
import {
  isSurfaceInputMessage,
  readSurfaceConfigRecord,
  SURFACE_CONTROL_TAKEN_CODE,
  SURFACE_INPUT_MESSAGE_MAX_BYTES,
  SURFACE_STREAM_FAILED_CODE,
  SURFACE_STREAM_JPEG_CODEC,
  type SurfaceControlGrant,
  type SurfaceStreamCodec,
  type SurfaceStreamKind,
  type SurfaceStreamTarget,
  type SurfaceStreamTicket,
} from "../../../../desktop/src/shared/types/surfaceStream";
import { JsonRpcErrorCode } from "../../jsonrpc";
import { JsonRpcResponseError } from "../../lib/jsonRpcClient";
import type { LiveVideoBridgeClient } from "../builtInBrowser/liveVideoBridgeClient";
import { laneSession } from "../sync/appControlSyncStreamSessions";
import type { AppControlSyncSource } from "../sync/appControlSyncStreamTypes";
import type { AppleStreamSocketRouter } from "../sync/appleStreamListenerRoute";
import { createAppControlLiveDriver } from "./appControlLiveDriver";
import { createSurfaceFeed, WATCHED, type SurfaceFeed } from "./surfaceFeed";
import { createSurfaceLiveInput, type SurfacePicture } from "./surfaceLiveInput";
import { createSurfaceLoopbackSocket } from "./surfaceLoopbackSocket";
import { messageOf, surfaceError, surfaceNotRunning, surfaceUnavailable, withSurfaceCodeInMessage } from "./surfaceStreamErrors";
import { desktopPeerId, peerDevice, readSurfaceGrantRequest, readSurfaceTarget, type SurfaceGrantRequest } from "./surfaceStreamRequests";
import { jpegRecords, openDesktopVideo, openJpegVideo, type SurfaceDemand, type SurfaceVideo } from "./surfaceVideo";

/**
 * Live video of App Control apps and browser tabs for a phone, the web client
 * and desktops, with a controller's input on the same socket.
 *
 * The device relay (`createAppleStreamRelay`) does the hard part unchanged:
 * single-use tickets, pacing, bitrate caps, late joiners and the tunnel route.
 * This service gives it surfaces instead of devices, reads the input messages
 * off each viewer's socket before the relay sees them, and decides who may
 * send them (`surfaceLiveInput.ts`).
 */

/** A video opened for a ticket nobody used closes after this. */
const PREPARED_TTL_MS = 10_000;
/** The relay refuses an expired ticket itself. Its viewer is forgotten a little later. */
const TICKET_FORGET_MS = APPLE_STREAM_TICKET_TTL_MS + 5_000;

/** A page that stopped answering must not keep control from the person who takes it. */
const COMMAND_SETTLE_MS = 3_000;

/** The relay and the input rules know a surface by one name. */
const surfaceKey = (target: SurfaceStreamTarget): string =>
  target.surface === "browser" ? `browser:${target.tabId}` : appControlKey(target.laneId);
const appControlKey = (laneId: string): string => `app-control:${laneId}`;

type AppTarget = { sessionId: string; endpoint: string };
type ViewerSocket = Parameters<AppleStreamSocketRouter["attach"]>[0];
type SurfaceCommand = {
  device: string | null;
  done: Promise<unknown>;
  /** Another device took control, or this one is not paired any more: if it still waits, it never runs. */
  dropped: boolean;
};
type TicketAsker = {
  /** The device that asks, as the host knows it. Only it may take control. */
  peerId: string | null;
  /** A desktop viewer: the ticket names this machine's own loopback socket. */
  loopback?: boolean;
};

export type SurfaceStreamService = ReturnType<typeof createSurfaceStreamService>;

export function createSurfaceStreamService(deps: {
  logger: Logger;
  appControl: Pick<AppControlSyncSource, "getStatus" | "subscribeEvents" | "getLatestFrame" | "click"> | null;
  /** The desktop app's encoder and browser. */
  bridge: LiveVideoBridgeClient;
  /** Whether a desktop answered lately. App Control skips a bridge that is not there. */
  desktopAttached: () => boolean;
  /** Whether the tab is one this project's browser shows. */
  browserTabOpen: (tabId: string) => Promise<boolean>;
  /** A person drives the lane's app: the lane's own screen, if it is on one, is in use. */
  noteAppControlUse?: (laneId: string) => void;
  /** A viewer was given a ticket for a video that runs. */
  onUse?: (surface: SurfaceStreamKind, use: LiveSurfaceUse) => void;
}) {
  const { logger, bridge } = deps;
  /** Each lane's connected app, kept current by App Control's own events. */
  const apps = new Map<string, AppTarget>();
  const feeds = new Map<string, SurfaceFeed>();
  /** The app session each App Control feed was opened for: its viewers' tickets name it. */
  const shownApps = new Map<string, string>();
  /** The app window each opened video shows. */
  const videoEndpoints = new WeakMap<SurfaceVideo, string>();
  const prepared = new Map<string, { video: Promise<SurfaceVideo>; timer: ReturnType<typeof setTimeout> }>();
  /** Feeds the relay asked for and has not read yet, by the url it was given. */
  const unread = new Map<string, SurfaceFeed>();
  const ticketViewers = new Map<string, { viewerId: string; key: string; peerId: string | null; timer: ReturnType<typeof setTimeout> }>();
  /** The viewers with an open socket, and the device each one is. */
  const openViewers = new Map<string, { peerId: string | null; socket: ViewerSocket }>();
  /** The input commands each surface still runs, and the device each came from. */
  const commands = new Map<string, Set<SurfaceCommand>>();
  /** Surfaces a device just took, until the commands of the other devices landed. */
  const landings = new Map<string, Promise<unknown>>();
  /** The newest open of each surface. One that finishes after it is nobody's. */
  const openTurns = new Map<string, number>();
  let lastTurn = 0;
  let nextFeedId = 0;
  let disposed = false;

  const laneOf = (key: string): string | null => (key.startsWith("app-control:") ? key.slice("app-control:".length) : null);
  const tabOf = (key: string): string => key.slice("browser:".length);

  /* ── What a surface is right now ──────────────────────────────────────── */

  const noteApp = (laneId: string, session: AppControlSession | null): AppTarget | null => {
    const target = session?.status === "connected" && session.cdpEndpoint
      ? { sessionId: session.id, endpoint: session.cdpEndpoint }
      : null;
    if (target) apps.set(laneId, target);
    else apps.delete(laneId);
    return target;
  };

  const readSession = async (laneId: string): Promise<AppControlSession | null> =>
    laneSession(await deps.appControl?.getStatus({ laneId }), laneId);

  /** App Control said something about the lane: follow its app to the new window, or end. */
  const followApp = (laneId: string, session: AppControlSession | null, stopped: boolean): void => {
    const key = appControlKey(laneId);
    const feed = feeds.get(key);
    if (!feed) {
      // Nobody watches yet. A video that is opening checks this, and so does its ticket.
      noteApp(laneId, session);
      return;
    }
    const before = apps.get(laneId);
    const target = noteApp(laneId, session);
    live.targetChanged(key);
    if (stopped) {
      feed.end(surfaceNotRunning("The app was closed."));
      return;
    }
    // A reload drops the connection for a moment, and the feed waits that out.
    if (!target) return;
    const shown = shownApps.get(key) ?? target.sessionId;
    shownApps.set(key, target.sessionId);
    // The viewers' tickets name the old app. A new one names this app, so
    // nobody drives it with control they took of the other.
    if (shown !== target.sessionId) feed.end(surfaceNotRunning("Another app opened in this lane."));
    else if (target.endpoint !== before?.endpoint) feed.retarget();
  };

  const unsubscribeEvents = deps.appControl?.subscribeEvents((event: AppControlEventPayload) => {
    if (!event.laneId) return;
    if (event.type === "session-started" || event.type === "session-updated") followApp(event.laneId, event.session, false);
    else if (event.type === "session-stopped") followApp(event.laneId, null, true);
  }) ?? null;

  /* ── Opening a surface's video ────────────────────────────────────────── */

  const openTabVideo = async (tabId: string, demand: SurfaceDemand): Promise<SurfaceVideo> => {
    let open: boolean;
    try {
      open = await deps.browserTabOpen(tabId);
    } catch (error) {
      logger.warn("surface_stream.browser_unreachable", { tabId, error: messageOf(error) });
      throw surfaceUnavailable();
    }
    if (!open) throw surfaceNotRunning("That browser tab is not open.");
    try {
      return await openDesktopVideo({ bridge, source: { kind: "tab", tabId }, demand });
    } catch (error) {
      logger.warn("surface_stream.browser_open_failed", { tabId, error: messageOf(error) });
      // An older desktop never will. Anything else is this moment's, and the viewer asks again.
      if (error instanceof JsonRpcResponseError && error.rpcCode === JsonRpcErrorCode.methodNotFound) throw surfaceUnavailable();
      throw surfaceError(SURFACE_STREAM_FAILED_CODE, "The tab's live video did not start.", "environment");
    }
  };

  const openVideo = async (key: string, demand: SurfaceDemand): Promise<SurfaceVideo> => {
    const laneId = laneOf(key);
    if (laneId == null) return await openTabVideo(tabOf(key), demand);
    const app = noteApp(laneId, await readSession(laneId));
    if (!app) throw surfaceNotRunning("No app is connected in this lane.");
    let video: SurfaceVideo | null = null;
    if (deps.desktopAttached()) {
      try {
        video = await openDesktopVideo({ bridge, source: { kind: "screencast", cdpUrl: app.endpoint }, demand });
      } catch (error) {
        // An older desktop, or one that just quit. The app's own pictures still work.
        logger.warn("surface_stream.encoder_unavailable", { laneId, error: messageOf(error) });
      }
    }
    video ??= await openJpegVideo(app.endpoint, demand);
    videoEndpoints.set(video, app.endpoint);
    return video;
  };

  /** The app may have moved to another window since: input goes there, so the picture must too. */
  const showsCurrentWindow = (key: string, video: SurfaceVideo): boolean => {
    const laneId = laneOf(key);
    return laneId == null || videoEndpoints.get(video) === apps.get(laneId)?.endpoint;
  };

  const takePrepared = (key: string): Promise<SurfaceVideo> | null => {
    const entry = prepared.get(key);
    if (!entry) return null;
    prepared.delete(key);
    clearTimeout(entry.timer);
    return entry.video;
  };

  /**
   * Opens the video while the ticket is made: a surface that cannot be shown
   * says so to the command, and one that can is running before the socket is.
   */
  const prepare = async (key: string): Promise<SurfaceStreamCodec> => {
    const running = feeds.get(key);
    if (running) return running.codec;
    let entry = prepared.get(key);
    if (!entry) {
      const video = openVideo(key, WATCHED);
      const timer = setTimeout(() => {
        void takePrepared(key)?.then((opened) => opened.close(), () => {});
      }, PREPARED_TTL_MS);
      timer.unref?.();
      entry = { video, timer };
      prepared.set(key, entry);
      video.catch(() => {
        if (prepared.get(key)?.video === video) takePrepared(key);
      });
    }
    return (await entry.video).codec;
  };

  const stillPicture = async (key: string) => {
    const laneId = laneOf(key);
    const frame: AppControlScreencastFrame | null = laneId ? await deps.appControl?.getLatestFrame?.({ laneId }) ?? null : null;
    if (!frame || frame.mimeType !== "image/jpeg") return null;
    return jpegRecords(Buffer.from(frame.data, "base64"), {
      codec: SURFACE_STREAM_JPEG_CODEC,
      width: frame.width,
      height: frame.height,
      annexB: false,
      viewportWidth: frame.viewportWidth ?? frame.width,
      viewportHeight: frame.viewportHeight ?? frame.height,
    });
  };

  const openSource = async (key: string): Promise<AppleStreamSource> => {
    lastTurn += 1;
    const turn = lastTurn;
    openTurns.set(key, turn);
    let video = await (takePrepared(key) ?? openVideo(key, WATCHED));
    while (!disposed && openTurns.get(key) === turn && !showsCurrentWindow(key, video)) {
      video.close();
      video = await openVideo(key, WATCHED);
    }
    if (disposed || openTurns.get(key) !== turn) {
      video.close();
      throw surfaceUnavailable();
    }
    openTurns.delete(key);
    const feed: SurfaceFeed = createSurfaceFeed({
      key,
      video,
      now: Date.now,
      open: (demand) => openVideo(key, demand),
      stillPicture: () => stillPicture(key),
      onClosed: () => {
        if (feeds.get(key) !== feed) return;
        feeds.delete(key);
        shownApps.delete(key);
      },
      debug: (event, data) => logger.debug(event, data),
    });
    feeds.get(key)?.end();
    feeds.set(key, feed);
    // A viewer that reconnects can take control before its video is open.
    feed.ask({ driven: live.controlled(key) });
    const app = apps.get(laneOf(key) ?? "");
    if (app) shownApps.set(key, app.sessionId);
    nextFeedId += 1;
    const url = `surface:${nextFeedId}`;
    unread.set(url, feed);
    return { url, token: "" };
  };

  const relay: AppleStreamRelay = createAppleStreamRelay({
    openSource: ({ laneId: key }) => openSource(key),
    closeSource: async ({ laneId: key }) => {
      // The relay closes the feed it reads. This is one it never got to read.
      for (const [url, feed] of unread) {
        if (feed.key !== key) continue;
        unread.delete(url);
        feed.close();
      }
    },
    connect: (source): AppleStreamUpstream => {
      const feed = unread.get(source.url);
      if (!feed) throw new Error("That live video is already being read.");
      unread.delete(source.url);
      return feed;
    },
    requestKeyframe: ({ laneId: key }) => {
      feeds.get(key)?.requestKeyframe();
      return { applied: true };
    },
    bitrateCapKbps: () => LIVE_VIDEO_BITRATE_KBPS,
    applyBitrateCap: ({ laneId: key, bitrateKbps }) => {
      const feed = feeds.get(key);
      feed?.ask({ bitrateKbps: bitrateKbps < LIVE_VIDEO_BITRATE_KBPS ? bitrateKbps : null });
      return feed ? { status: "applied", bitrateKbps } : { status: "noop" };
    },
    logger,
  });

  /* ── Live input ───────────────────────────────────────────────────────── */

  const appDriver = createAppControlLiveDriver({
    endpointFor: (laneId, sessionId) => {
      const app = apps.get(laneId);
      return app?.sessionId === sessionId ? app.endpoint : null;
    },
    clickHidden: deps.appControl?.click
      ? ({ laneId, sessionId, x, y }) => deps.appControl!.click!({ laneId, sessionId, x, y, coordinateSpace: "viewport" })
      : null,
    debug: (event, data) => logger.debug(event, data),
  });

  const live = createSurfaceLiveInput({
    now: Date.now,
    targetHolds: (key, target) => {
      const laneId = laneOf(key);
      return laneId == null ? tabOf(key) === target : apps.get(laneId)?.sessionId === target;
    },
    send: async (key, target, events, picture) => {
      const laneId = laneOf(key);
      if (laneId == null) {
        await bridge.input(target, events);
        return;
      }
      deps.noteAppControlUse?.(laneId);
      await appDriver.send(laneId, target, events, picture);
    },
    controlEnded: (key, target) => {
      feeds.get(key)?.ask({ driven: false });
      const laneId = laneOf(key);
      if (laneId != null) appDriver.end(laneId);
      else void bridge.endInput(target).catch(() => {});
    },
    warn: (event, data) => logger.warn(event, data),
  });

  /** The app window whose picture the relay's viewers get now. */
  const shownWindow = (key: string): string | null => {
    const shown = feeds.get(key)?.shown;
    return shown ? videoEndpoints.get(shown) ?? null : null;
  };

  /** Reads input off the viewer's socket, and notes which picture that input points at. */
  const tapped = (socket: ViewerSocket, viewerId: string, key: string): ViewerSocket => {
    let visible = true;
    let sent = 0;
    /** What the last config says of the pictures after it, until the first of them goes out. */
    let next: SurfacePicture | null = null;
    /** Pictures on their way: until the viewer acks one, it looks at the one before it. */
    const unseen: Array<{ record: number; picture: SurfacePicture }> = [];
    return {
      send(data) {
        if (typeof data !== "string") {
          sent += 1;
          const config = readSurfaceConfigRecord(data);
          if (config) {
            next = {
              viewportWidth: config.viewportWidth ?? 0,
              viewportHeight: config.viewportHeight ?? 0,
              window: shownWindow(key),
            };
            // There is nothing before the first one to point at.
            if (sent === 1) live.showed(viewerId, next);
          } else if (next) {
            unseen.push({ record: sent, picture: next });
            next = null;
          }
        }
        socket.send(data);
      },
      close: (code, reason) => socket.close(code, reason),
      get bufferedAmount() {
        return socket.bufferedAmount ?? 0;
      },
      on(event: string, listener: (...args: never[]) => void) {
        if (event !== "message") {
          socket.on(event as "close", listener as () => void);
          return;
        }
        // The relay listens only once it accepted the ticket, so this is the
        // first moment the socket is this viewer's.
        live.attached(viewerId, (note) => socket.send(JSON.stringify(note)));
        const forward = listener as unknown as (data: unknown, isBinary?: boolean) => void;
        socket.on("message", (data, isBinary) => {
          const message = isBinary === true ? null : parseMessage(data);
          if (!message) return;
          if (isSurfaceInputMessage(message)) {
            if (visible) live.onMessage(viewerId, message);
            return;
          }
          if (message.t === "ack" && typeof message.n === "number") {
            while (unseen.length && unseen[0]!.record <= message.n) live.showed(viewerId, unseen.shift()!.picture);
          } else if (message.t === "hidden") {
            visible = false;
            live.release(viewerId);
          } else if (message.t === "visible") {
            visible = true;
          }
          forward(data, isBinary);
        });
      },
    } as ViewerSocket;
  };

  const forgetTicket = (ticket: string): { viewerId: string; key: string; peerId: string | null } | null => {
    const entry = ticketViewers.get(ticket);
    if (!entry) return null;
    ticketViewers.delete(ticket);
    clearTimeout(entry.timer);
    return entry;
  };

  const router: AppleStreamSocketRouter = {
    ticketFromUrl: (url) => relay.ticketFromUrl(url),
    hasTicket: (ticket) => relay.hasTicket(ticket),
    async attach(socket, args) {
      // The relay refuses a ticket it does not know.
      if (!relay.hasTicket(args.ticket)) return await relay.attach(socket, args);
      const viewer = forgetTicket(args.ticket);
      if (!viewer) {
        // Its device was forgotten after it asked.
        socket.close(4401, "invalid stream ticket");
        return false;
      }
      const { viewerId, key, peerId } = viewer;
      openViewers.set(viewerId, { peerId, socket });
      const gone = (): void => {
        openViewers.delete(viewerId);
        live.forget(viewerId);
      };
      socket.on("close", gone);
      socket.on("error", gone);
      const accepted = await relay.attach(tapped(socket, viewerId, key), args);
      if (!accepted) gone();
      return accepted;
    },
  };

  const loopback = createSurfaceLoopbackSocket(router);

  /* ── What the commands call ───────────────────────────────────────────── */

  const ticket = async (target: SurfaceStreamTarget, asker: TicketAsker): Promise<SurfaceStreamTicket> => {
    if (target.surface === "app-control" && !deps.appControl) throw surfaceUnavailable();
    const key = surfaceKey(target);
    const codec = await prepare(key);
    const port = asker.loopback ? await loopback.port() : null;
    const issued = relay.issue({ laneId: key, codec, peerId: asker.peerId });
    live.register({ viewerId: issued.viewerId, key, peerId: asker.peerId });
    const timer = setTimeout(() => {
      const viewer = forgetTicket(issued.ticket);
      if (viewer) live.forget(viewer.viewerId);
    }, TICKET_FORGET_MS);
    timer.unref?.();
    ticketViewers.set(issued.ticket, { viewerId: issued.viewerId, key, peerId: asker.peerId, timer });
    deps.onUse?.(target.surface, codec === "h264" ? "viewed_video" : "viewed_pictures");
    return {
      url: port == null ? issued.url : `ws://127.0.0.1:${port}${issued.path}?token=${issued.token}`,
      path: issued.path,
      token: issued.token,
      ticket: issued.ticket,
      viewerId: issued.viewerId,
      expiresAt: issued.expiresAt,
      codec,
      ...(target.surface === "app-control" ? { sessionId: apps.get(target.laneId)?.sessionId ?? null } : {}),
    };
  };

  const controlTaken = () => surfaceError(SURFACE_CONTROL_TAKEN_CODE, "Another device has control.");

  const landOthersFirst = (key: string, device: string | null): void => {
    const earlier = [...commands.get(key) ?? []].filter((command) => command.device == null || command.device !== device);
    if (!earlier.length) return;
    for (const command of earlier) command.dropped = true;
    const landed = withTimeout(Promise.allSettled(earlier.map((command) => command.done)), COMMAND_SETTLE_MS);
    landings.set(key, landed);
    live.hold(key, landed);
    void landed.finally(() => {
      if (landings.get(key) === landed) landings.delete(key);
    });
  };

  /** One-input commands work while nobody has control, and for the device that has it. */
  const assertMayDrive = (key: string, device: string | null): void => {
    const controller = live.controllerOf(key);
    if (controller && (device == null || device !== peerDevice(controller.peerId))) {
      throw controlTaken();
    }
  };

  /** The caller has already checked that the asker is a controller. */
  const grant = async (target: SurfaceStreamTarget, request: SurfaceGrantRequest, peerId: string | null): Promise<SurfaceControlGrant> => {
    const { viewerId, renew } = request;
    const key = surfaceKey(target);
    if (request.revoke) return live.revoke({ viewerId, key, peerId });
    let app: AppTarget | null = null;
    if (target.surface === "app-control") {
      // Not only noted: when this is the first to see a new window, the picture must follow too.
      followApp(target.laneId, await readSession(target.laneId), false);
      app = apps.get(target.laneId) ?? null;
    }
    const driven = target.surface === "browser" ? target.tabId : app?.sessionId;
    if (!driven || (app && app.sessionId !== request.sessionId)) throw surfaceNotRunning("That app is not connected any more.");
    const device = peerDevice(peerId);
    const before = live.controllerOf(key);
    const granted = live.grant({ viewerId, key, target: driven, peerId, renew });
    // No other device gets a command in from here on. What one had already sent
    // lands before anything this device does.
    if (!before || device == null || peerDevice(before.peerId) !== device) landOthersFirst(key, device);
    feeds.get(key)?.ask({ driven: true });
    if (!renew) deps.onUse?.(target.surface, "took_control");
    return granted;
  };

  const desktopTarget = (input: Record<string, unknown>): SurfaceStreamTarget =>
    readSurfaceTarget(input.surface === "browser" ? "browser" : "app-control", input);

  return {
    router,
    ticket,
    grant,

    /**
     * Runs a command that carries one input (an older viewer, or one with no
     * video) or changes the app or the page under it. Refused while another
     * device has live control. With nobody in control they are as before.
     */
    async runCommand<T>(target: SurfaceStreamTarget, peerId: string | null, run: () => Promise<T>): Promise<T> {
      const key = surfaceKey(target);
      const device = peerDevice(peerId);
      assertMayDrive(key, device);
      const landing = landings.get(key);
      const command: SurfaceCommand = { device, done: Promise.resolve(), dropped: false };
      const done = landing
        ? landing.then(() => {
          if (command.dropped) throw controlTaken();
          return run();
        })
        : run();
      command.done = done;
      const running = commands.get(key) ?? new Set();
      commands.set(key, running.add(command));
      try {
        return await done;
      } finally {
        running.delete(command);
        if (!running.size) commands.delete(key);
      }
    },

    /** These devices are not paired any more: their passes, their open views and what they had waiting end now. */
    endDevices(deviceIds: readonly string[]): void {
      const ended = (peerId: string | null): boolean => {
        const device = peerDevice(peerId);
        return device != null && deviceIds.includes(device);
      };
      for (const [ticket, { viewerId, peerId }] of [...ticketViewers]) {
        if (!ended(peerId)) continue;
        forgetTicket(ticket);
        live.forget(viewerId);
      }
      for (const [viewerId, { peerId, socket }] of [...openViewers]) {
        if (!ended(peerId)) continue;
        live.forget(viewerId);
        socket.close(4003, "Pairing revoked");
      }
      for (const command of [...commands.values()].flatMap((running) => [...running])) {
        if (command.device != null && deviceIds.includes(command.device)) command.dropped = true;
      }
    },

    /** A desktop's ticket (`work_tools.surfaceStreamTicket`), for a loopback socket on this machine. */
    loopbackTicket: (input: Record<string, unknown>): Promise<SurfaceStreamTicket> =>
      withSurfaceCodeInMessage(async () => ticket(desktopTarget(input), { peerId: desktopPeerId(input), loopback: true })),
    loopbackGrant: (input: Record<string, unknown>): Promise<SurfaceControlGrant> =>
      withSurfaceCodeInMessage(async () => grant(desktopTarget(input), readSurfaceGrantRequest(input), desktopPeerId(input))),

    dispose(): void {
      if (disposed) return;
      disposed = true;
      unsubscribeEvents?.();
      for (const ticket of [...ticketViewers.keys()]) forgetTicket(ticket);
      live.dispose();
      relay.dispose();
      for (const key of [...prepared.keys()]) void takePrepared(key)?.then((video) => video.close(), () => {});
      for (const feed of [...feeds.values()]) feed.close();
      unread.clear();
      appDriver.dispose();
      bridge.dispose();
      loopback.close();
    },
  };
}

function parseMessage(data: unknown): Record<string, unknown> | null {
  const text = typeof data === "string"
    ? data
    : data instanceof Uint8Array
      ? Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8")
      : null;
  if (!text || Buffer.byteLength(text) > SURFACE_INPUT_MESSAGE_MAX_BYTES) return null;
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}
