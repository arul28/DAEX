import type { Server } from "node:http";
import { WebSocketServer } from "ws";
import {
  createAppleStreamRelay,
  type AppleStreamRelay,
  type AppleStreamSource,
  type AppleStreamUpstream,
} from "../../../../desktop/src/main/services/ios/appleStreamRelay";
import { codedError, encodeCodedErrorMessage } from "../../../../desktop/src/shared/codedError";
import { carryExpected, markExpected } from "../../../../desktop/src/shared/expectedError";
import type { Logger } from "../../../../desktop/src/main/services/logging/logger";
import { bindLoopbackServer } from "../../../../desktop/src/main/services/media/loopbackTokenServer";
import type { AppControlEventPayload, AppControlScreencastFrame, AppControlSession } from "../../../../desktop/src/shared/types/appControl";
import {
  isSurfaceInputMessage,
  SURFACE_INPUT_MESSAGE_MAX_BYTES,
  SURFACE_STREAM_JPEG_CODEC,
  SURFACE_STREAM_UNAVAILABLE_CODE,
  type SurfaceControlGrant,
  type SurfaceStreamTicket,
} from "../../../../desktop/src/shared/types/surfaceStream";
import type { LiveVideoBridgeClient } from "../builtInBrowser/liveVideoBridgeClient";
import { laneSession } from "../sync/appControlSyncStreamSessions";
import type { AppControlSyncSource } from "../sync/appControlSyncStreamTypes";
import { tryRouteAppleStreamSocket, type AppleStreamSocketRouter } from "../sync/appleStreamListenerRoute";
import { createAppControlLiveDriver } from "./appControlLiveDriver";
import { createSurfaceFeed, surfaceNotRunning, type SurfaceFeed } from "./surfaceFeed";
import { createSurfaceLiveInput } from "./surfaceLiveInput";
import { jpegRecords, openDesktopVideo, openJpegVideo, readSurfaceConfig, type SurfaceVideo } from "./surfaceVideo";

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

const MAX_FPS = 60;
const DEFAULT_MAX_LONG_EDGE = 1_600;
const MIN_LONG_EDGE = 320;
const MAX_LONG_EDGE = 2_560;
/** Text stays sharp at this for a 1600 px page. The relay's pacing lowers it on a slow link. */
const BITRATE_KBPS = 6_000;
/** A video opened for a ticket nobody used closes after this. */
const PREPARED_TTL_MS = 10_000;
const TICKET_TTL_SLACK_MS = 65_000;

const appControlKey = (laneId: string): string => `app-control:${laneId}`;
const browserKey = (tabId: string): string => `browser:${tabId}`;

type AppTarget = { sessionId: string; endpoint: string };
type ViewerSocket = Parameters<AppleStreamSocketRouter["attach"]>[0];
type TicketArgs = {
  maxLongEdge?: unknown;
  /** The device that asks, as the host knows it. Only it may take control. */
  peerId: string | null;
  /** A desktop viewer: the ticket names this machine's own loopback socket. */
  loopback?: boolean;
};
type GrantArgs = { viewerId: string; peerId: string | null; renew?: boolean; revoke?: boolean };

export type SurfaceStreamAppControl =
  & Pick<AppControlSyncSource, "getStatus" | "subscribeEvents" | "getLatestFrame" | "click">;

export type SurfaceStreamService = ReturnType<typeof createSurfaceStreamService>;

function clampLongEdge(value: unknown): number {
  const edge = typeof value === "number" && Number.isFinite(value) ? Math.round(value) : DEFAULT_MAX_LONG_EDGE;
  return Math.min(MAX_LONG_EDGE, Math.max(MIN_LONG_EDGE, edge));
}

export function createSurfaceStreamService(deps: {
  logger: Logger;
  appControl: SurfaceStreamAppControl | null;
  /** The desktop app's encoder and browser. Null on a runtime with no desktop surface. */
  bridge: LiveVideoBridgeClient | null;
  /** Whether a desktop answered lately. App Control skips a bridge that is not there. */
  desktopAttached: () => boolean;
  /** Whether the tab is one this project's browser shows. */
  browserTabOpen: (tabId: string) => Promise<boolean>;
  /** A person drives the lane's app: the lane's own screen, if it is on one, is in use. */
  noteAppControlUse?: (laneId: string) => void;
  onViewerOpened?: (surface: "app-control" | "browser", codec: "h264" | "jpeg") => void;
  now?: () => number;
}) {
  const { logger } = deps;
  const now = deps.now ?? Date.now;
  /** Each lane's connected app, kept current by App Control's own events. */
  const apps = new Map<string, AppTarget>();
  const feeds = new Map<string, SurfaceFeed>();
  /** The app session each App Control feed was opened for: its viewers' tickets name it. */
  const shownApps = new Map<string, string>();
  const prepared = new Map<string, { video: Promise<SurfaceVideo>; timer: ReturnType<typeof setTimeout> }>();
  /** Feeds the relay asked for and has not read yet, by the url it was given. */
  const unread = new Map<string, SurfaceFeed>();
  const ticketViewers = new Map<string, { viewerId: string; timer: ReturnType<typeof setTimeout> }>();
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

  const readApp = async (laneId: string): Promise<AppTarget | null> =>
    noteApp(laneId, laneSession(await deps.appControl?.getStatus({ laneId }), laneId));

  /** App Control said something about the lane: follow its app to the new window, or end. */
  const followApp = (laneId: string, session: AppControlSession | null, stopped: boolean): void => {
    const key = appControlKey(laneId);
    const feed = feeds.get(key);
    if (!feed) {
      // Nobody watches. The next ticket or grant reads it again.
      apps.delete(laneId);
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

  const openVideo = async (key: string, maxLongEdge: number, bitrateKbps: number): Promise<SurfaceVideo> => {
    const laneId = laneOf(key);
    const options = { maxFps: MAX_FPS, maxLongEdge, bitrateKbps };
    if (laneId == null) {
      const tabId = tabOf(key);
      if (!deps.bridge) throw surfaceUnavailable();
      if (!(await deps.browserTabOpen(tabId))) throw surfaceNotRunning("That browser tab is not open.");
      try {
        return await openDesktopVideo({ bridge: deps.bridge, source: { kind: "tab", tabId }, ...options });
      } catch (error) {
        logger.warn("surface_stream.browser_open_failed", { tabId, error: messageOf(error) });
        throw surfaceUnavailable();
      }
    }
    const app = await readApp(laneId);
    if (!app) throw surfaceNotRunning("No app is connected in this lane.");
    if (deps.bridge && deps.desktopAttached()) {
      try {
        return await openDesktopVideo({ bridge: deps.bridge, source: { kind: "screencast", cdpUrl: app.endpoint }, ...options });
      } catch (error) {
        // An older desktop, or one that just quit. The app's own pictures still work.
        logger.warn("surface_stream.encoder_unavailable", { laneId, error: messageOf(error) });
      }
    }
    return await openJpegVideo({ cdpUrl: app.endpoint, ...options });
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
  const prepare = async (key: string, maxLongEdge: number): Promise<"h264" | "jpeg"> => {
    const running = feeds.get(key);
    if (running) return running.codec;
    let entry = prepared.get(key);
    if (!entry) {
      const video = openVideo(key, maxLongEdge, BITRATE_KBPS);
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

  const openSource = async (key: string, maxLongEdge: number): Promise<AppleStreamSource> => {
    const video = await (takePrepared(key) ?? openVideo(key, maxLongEdge, BITRATE_KBPS));
    if (disposed) {
      video.close();
      throw surfaceUnavailable();
    }
    const feed: SurfaceFeed = createSurfaceFeed({
      key,
      video,
      now,
      open: (bitrateKbps) => openVideo(key, maxLongEdge, bitrateKbps ?? BITRATE_KBPS),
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
    const app = apps.get(laneOf(key) ?? "");
    if (app) shownApps.set(key, app.sessionId);
    nextFeedId += 1;
    const url = `surface:${nextFeedId}`;
    unread.set(url, feed);
    return { url, token: "" };
  };

  const relay: AppleStreamRelay = createAppleStreamRelay({
    openSource: ({ laneId: key, maxLongEdge }) => openSource(key, clampLongEdge(maxLongEdge)),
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
    bitrateCapKbps: () => BITRATE_KBPS,
    applyBitrateCap: ({ laneId: key, bitrateKbps }) =>
      feeds.get(key)?.setBitrate(bitrateKbps) ? { status: "applied", bitrateKbps } : { status: "noop" },
    logger,
    now,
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
    now,
    targetHolds: (key, target) => {
      const laneId = laneOf(key);
      return laneId == null ? tabOf(key) === target : apps.get(laneId)?.sessionId === target;
    },
    send: async (key, target, events, picture) => {
      const laneId = laneOf(key);
      if (laneId == null) {
        await deps.bridge?.input(target, events);
        return;
      }
      deps.noteAppControlUse?.(laneId);
      await appDriver.send(laneId, target, events, picture);
    },
    controlEnded: (key, target) => {
      const laneId = laneOf(key);
      if (laneId != null) appDriver.end(laneId);
      else void deps.bridge?.endInput(target).catch(() => {});
    },
    warn: (event, data) => logger.warn(event, data),
  });

  /** Reads input off the viewer's socket, and notes which picture it was last sent. */
  const tapped = (socket: ViewerSocket, viewerId: string): ViewerSocket => {
    let visible = true;
    return {
      send(data) {
        if (typeof data !== "string") {
          const config = readSurfaceConfig(data);
          if (config?.width && config.height) {
            live.showed(viewerId, {
              width: config.width,
              height: config.height,
              viewportWidth: config.viewportWidth ?? 0,
              viewportHeight: config.viewportHeight ?? 0,
            });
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
          if (message.t === "hidden") {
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

  const forgetTicket = (ticket: string): string | null => {
    const entry = ticketViewers.get(ticket);
    if (!entry) return null;
    ticketViewers.delete(ticket);
    clearTimeout(entry.timer);
    return entry.viewerId;
  };

  const router: AppleStreamSocketRouter = {
    ticketFromUrl: (url) => relay.ticketFromUrl(url),
    hasTicket: (ticket) => relay.hasTicket(ticket),
    async attach(socket, args) {
      const viewerId = relay.hasTicket(args.ticket) ? forgetTicket(args.ticket) : null;
      if (!viewerId) return await relay.attach(socket, args);
      const gone = (): void => live.forget(viewerId);
      socket.on("close", gone);
      socket.on("error", gone);
      const accepted = await relay.attach(tapped(socket, viewerId), args);
      if (!accepted) gone();
      return accepted;
    },
  };

  /* ── The desktops' own socket ─────────────────────────────────────────── */

  let loopback: Promise<{ server: Server; port: number }> | null = null;
  const loopbackPort = async (): Promise<number> => {
    loopback ??= (async () => {
      const bound = await bindLoopbackServer((_request, response) => {
        response.writeHead(404).end();
      }, { bindErrorMessage: "The live view could not open a loopback port." });
      const sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: SURFACE_INPUT_MESSAGE_MAX_BYTES });
      bound.server.on("upgrade", (request, socket, head) => {
        const ticket = router.ticketFromUrl(request.url ?? null);
        if (!ticket || !router.hasTicket?.(ticket)) {
          socket.destroy();
          return;
        }
        sockets.handleUpgrade(request, socket, head, (ws) => {
          tryRouteAppleStreamSocket(ws as unknown as Parameters<typeof tryRouteAppleStreamSocket>[0], request, router);
        });
      });
      bound.server.unref();
      return bound;
    })();
    loopback.catch(() => {
      loopback = null;
    });
    return (await loopback).port;
  };

  /* ── What the commands call ───────────────────────────────────────────── */

  const issue = async (surface: "app-control" | "browser", key: string, args: TicketArgs): Promise<SurfaceStreamTicket> => {
    const maxLongEdge = clampLongEdge(args.maxLongEdge);
    const codec = await prepare(key, maxLongEdge);
    const port = args.loopback ? await loopbackPort() : null;
    const ticket = relay.issue({ laneId: key, codec, maxLongEdge, peerId: args.peerId });
    live.register({ viewerId: ticket.viewerId, key, peerId: args.peerId });
    const timer = setTimeout(() => {
      const viewerId = forgetTicket(ticket.ticket);
      if (viewerId) live.forget(viewerId);
    }, TICKET_TTL_SLACK_MS);
    timer.unref?.();
    ticketViewers.set(ticket.ticket, { viewerId: ticket.viewerId, timer });
    deps.onViewerOpened?.(surface, codec);
    return {
      url: port == null ? ticket.url : `ws://127.0.0.1:${port}${ticket.path}?token=${ticket.token}`,
      path: ticket.path,
      token: ticket.token,
      ticket: ticket.ticket,
      viewerId: ticket.viewerId,
      expiresAt: ticket.expiresAt,
      codec,
    };
  };

  const control = (key: string, target: string, args: GrantArgs): SurfaceControlGrant =>
    live.grant({ viewerId: args.viewerId, key, target, peerId: args.peerId, renew: args.renew === true });

  const appControlTicket = async (args: TicketArgs & { laneId: string }): Promise<SurfaceStreamTicket> => {
    if (!deps.appControl) throw surfaceUnavailable();
    const ticket = await issue("app-control", appControlKey(args.laneId), args);
    return { ...ticket, sessionId: apps.get(args.laneId)?.sessionId ?? null };
  };

  const browserTicket = (args: TicketArgs & { tabId: string }): Promise<SurfaceStreamTicket> =>
    issue("browser", browserKey(args.tabId), args);

  const appControlGrant = async (args: GrantArgs & { laneId: string; sessionId: string }): Promise<SurfaceControlGrant> => {
    const key = appControlKey(args.laneId);
    if (args.revoke) return live.revoke({ viewerId: args.viewerId, key, peerId: args.peerId });
    const app = await readApp(args.laneId);
    if (!app || app.sessionId !== args.sessionId) throw surfaceNotRunning("That app is not connected any more.");
    return control(key, app.sessionId, args);
  };

  const browserGrant = async (args: GrantArgs & { tabId: string }): Promise<SurfaceControlGrant> => {
    const key = browserKey(args.tabId);
    if (args.revoke) return live.revoke({ viewerId: args.viewerId, key, peerId: args.peerId });
    return control(key, args.tabId, args);
  };

  return {
    router,
    appControlTicket,
    browserTicket,
    /** The caller of either grant has already checked that the asker is a controller. */
    appControlGrant,
    browserGrant,

    /** A desktop's ticket (`work_tools.surfaceStreamTicket`), for a loopback socket on this machine. */
    async loopbackTicket(input: Record<string, unknown>): Promise<SurfaceStreamTicket> {
      const args = { maxLongEdge: input.maxLongEdge, peerId: desktopPeer(input), loopback: true };
      return await withCodeInMessage(() => input.surface === "browser"
        ? browserTicket({ ...args, tabId: requiredText(input, "tabId") })
        : appControlTicket({ ...args, laneId: requiredText(input, "laneId") }));
    },

    async loopbackGrant(input: Record<string, unknown>): Promise<SurfaceControlGrant> {
      const args = {
        viewerId: requiredText(input, "viewerId"),
        peerId: desktopPeer(input),
        renew: input.renew === true,
        revoke: input.revoke === true,
      };
      return await withCodeInMessage(() => input.surface === "browser"
        ? browserGrant({ ...args, tabId: requiredText(input, "tabId") })
        : appControlGrant({
          ...args,
          laneId: requiredText(input, "laneId"),
          sessionId: args.revoke ? "" : requiredText(input, "sessionId"),
        }));
    },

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
      deps.bridge?.dispose();
      void loopback?.then(({ server }) => server.close(), () => {});
    },
  };
}

function requiredText(input: Record<string, unknown>, field: string): string {
  const value = input[field];
  if (typeof value === "string" && value.trim() && value.length <= 256) return value.trim();
  throw new Error(`The live view needs ${field}.`);
}

/** Tells one desktop window's viewer from another's, so a renewal never takes control back from it. */
function desktopPeer(input: Record<string, unknown>): string {
  return `desktop:${requiredText(input, "clientId")}`;
}

export function surfaceUnavailable(): Error & { code: string } {
  return markExpected(codedError("Live video is not available here.", SURFACE_STREAM_UNAVAILABLE_CODE), "environment");
}

/** A desktop hears an action's failure as its message alone, so the code goes in it. */
async function withCodeInMessage<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code !== "string" || !code.startsWith("SURFACE_")) throw error;
    throw carryExpected(error, codedError(encodeCodedErrorMessage(code, messageOf(error)), code));
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
