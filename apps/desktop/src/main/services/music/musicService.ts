import fs from "node:fs";

import type {
  MusicArtistRef,
  MusicArtistShelf,
  MusicCommand,
  MusicCommandResult,
  MusicConnectResult,
  MusicLibraryKind,
  MusicLibrarySort,
  MusicPage,
  MusicPlaybackState,
  MusicQueue,
  MusicRecent,
  MusicRepeatMode,
  MusicSearchResult,
  MusicSearchScope,
  MusicState,
} from "../../../shared/types/music";
import { musicPositionNow } from "../../../shared/types/music";
import { AppleMusicApiError, createAppleMusicApi } from "./appleMusicApi";
import type { PlayedList } from "./appleQueue";
import { createQueueFeeder } from "./appleQueueFeeder";
import { MusicTokenUnavailableError, type DeveloperTokenProvider } from "./musicDeveloperToken";
import { MusicHostError, startMusicHost, type MusicHost, type MusicHostEvent } from "./musicHostProcess";
import { PLAYBACK_STATES, toItem, toNowPlaying, type HostItem, type HostSnapshot, type HostState } from "./musicHostState";
import type { MusicResumeFile } from "./musicResumeFile";
import { clampVolume, type MusicVolumeMemory } from "./musicVolume";
import { BRAND } from "../../../shared/brand";

/**
 * The Music feature in the main process.
 *
 * - Browsing goes through `appleMusicApi` and never needs the player host.
 * - Playing needs the host. It starts on demand (the Music tab opens, or a play
 *   command arrives) and is unloaded after `IDLE_UNLOAD_MS` without playback.
 *   Unloading keeps a snapshot (queue ids, index, second); the next play
 *   relaunches the host and continues the same song at the same second. The
 *   snapshot is also in `musicResumeFile`, for the next launch of ADE.
 * - The order of the songs, shuffled or not, is ADE's (`appleQueue`).
 * - The Music-User-Token lives in `musicTokenStore`: one file in this app's
 *   user data, encrypted with safeStorage. It is read once, kept in memory,
 *   passed to the player on every start, and never logged. The player page
 *   deletes MusicKit's own saved copy, so nothing else keeps it.
 *
 * Nothing here blocks the main thread: the host is a child process on async
 * pipes, Apple calls are `fetch`, and the credential store is used through its
 * async methods.
 */

export const IDLE_UNLOAD_MS = 5 * 60_000;
/**
 * How far the host's position may drift from the renderers' interpolation
 * before it is pushed. MusicKit reports whole seconds, so a steady song already
 * differs from the interpolation by up to a second either way.
 */
const POSITION_DRIFT_S = 1.25;
/** How long a pause may take. After it the player is stopped: silence is what was asked for. */
const PAUSE_TIMEOUT_MS = 3_000;
/** How soon after a queue change it is read, for `lastQueue`. */
const QUEUE_READ_MS = 1_000;
export const MUSIC_USER_TOKEN_KEY = "music.appleMusic.userToken";
const AUTHORIZE_TIMEOUT_MS = 10 * 60_000;

type Logger = {
  info: (event: string, data?: Record<string, unknown>) => void;
  warn: (event: string, data?: Record<string, unknown>) => void;
};

type AsyncCredentialStore = {
  get: (key: string) => Promise<string | null>;
  set: (key: string, value: string) => Promise<void>;
  delete: (key: string) => Promise<void>;
};

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export type MusicService = ReturnType<typeof createMusicService>;

export function createMusicService(args: {
  /** Null when this platform has no player host (anything but Windows and macOS). */
  hostExecutable: string | null;
  isPackaged: boolean;
  userDataDir: string;
  /** Read at each host start: an update can replace the version while the app runs. */
  appVersion: () => string;
  tokens: DeveloperTokenProvider;
  credentials: AsyncCredentialStore;
  /**
   * Where the volume slider's position is kept between launches
   * (`musicProviderRouter`). Absent in tests: the volume then lives as long as
   * this service does.
   */
  volume?: MusicVolumeMemory;
  /** Where the queue is kept between launches. Absent in tests. */
  resume?: MusicResumeFile;
  broadcast: (state: MusicState) => void;
  logger?: Logger;
  idleUnloadMs?: number;
  fetchImpl?: typeof fetch;
}) {
  const idleUnloadMs = args.idleUnloadMs ?? IDLE_UNLOAD_MS;
  let userToken: string | null = null;
  let userTokenLoaded: Promise<void> | null = null;
  let host: MusicHost | null = null;
  let hostStarting: Promise<MusicHost> | null = null;
  /** A host on its way out. A new one must not open the same profile until it is gone. */
  let hostStopping: Promise<void> | null = null;
  let snapshot: HostSnapshot | null = null;
  let unloadTimer: NodeJS.Timeout | null = null;
  let busy = 0;
  /**
   * Moves when the player is closed on purpose (the tab closed, the provider
   * changed, sign-out). A play still on its way to the player then is dropped:
   * it would start music with no tab to stop it from, or next to Spotify.
   */
  let closeGen = 0;
  /** Moves with every new song and every pause: a play they overtook on its way to the player is dropped. */
  let playGen = 0;
  /** What the running player last said its queue is. A player that crashed or hangs cannot be asked. */
  let lastQueue: HostSnapshot | null = null;
  let queueReadTimer: NodeJS.Timeout | null = null;
  /** What a pick takes the place of, until its songs are in the player: a pick that fails gives it back. */
  let picks = 0;
  let replaced: { list: PlayedList | null; snapshot: HostSnapshot | null; playback: MusicState["playback"] } | null = null;
  /** A station that was put back: only the songs it had are in the player, and it goes on after them. */
  let stationAfter: string | null = null;
  let playbackErrors = 0;
  let disposed = false;
  let broadcastTimer: NodeJS.Timeout | null = null;

  const state: MusicState = {
    availability: args.hostExecutable ? "ready" : "unsupported",
    message: args.hostExecutable ? null : `Apple Music plays in ${BRAND.NAME} on Windows and macOS.`,
    authorized: false,
    connecting: false,
    host: { status: "stopped", pid: null, unloadAt: null },
    playback: {
      state: "none",
      isPlaying: false,
      position: 0,
      positionAt: Date.now(),
      duration: 0,
      nowPlaying: null,
      queuePosition: -1,
      queueLength: 0,
      shuffle: false,
      repeat: 0,
      // Where the slider was left: the host starts there (see `configure`).
      volume: clampVolume(args.volume?.get()) ?? 1,
    },
    queueRevision: 0,
  };

  const snapshotState = (): MusicState => JSON.parse(JSON.stringify(state)) as MusicState;

  // Coalesce bursts (MusicKit fires several events per transition) into one IPC message.
  const emit = () => {
    if (broadcastTimer) return;
    broadcastTimer = setTimeout(() => {
      broadcastTimer = null;
      if (!disposed) args.broadcast(snapshotState());
    }, 30);
  };

  const api = createAppleMusicApi({
    developerToken: async (options) => (await args.tokens.get(options)).token,
    userToken: () => userToken,
    onUserTokenRejected: () => {
      args.logger?.warn("music.user_token_rejected");
      void dropUserToken();
    },
    fetchImpl: args.fetchImpl,
  });

  const feeder = createQueueFeeder({
    api,
    host: () => host,
    playback: () => state.playback,
    stillShuffled: () => {
      state.playback.shuffle = true;
      emit();
    },
    logger: args.logger,
  });

  const loadUserToken = () => {
    userTokenLoaded ??= (async () => {
      try {
        userToken = (await args.credentials.get(MUSIC_USER_TOKEN_KEY))?.trim() || null;
      } catch (error) {
        args.logger?.warn("music.user_token_read_failed", { error: errorMessage(error) });
        userToken = null;
      }
      state.authorized = Boolean(userToken);
      emit();
    })();
    return userTokenLoaded;
  };

  const dropUserToken = async () => {
    userToken = null;
    state.authorized = false;
    api.clearCache();
    // A running player keeps the sign-in it started with, and would hand the
    // same rejected one back to the next Connect.
    host?.send({ cmd: "unauthorize" });
    emit();
    try {
      await args.credentials.delete(MUSIC_USER_TOKEN_KEY);
    } catch (error) {
      args.logger?.warn("music.user_token_delete_failed", { error: errorMessage(error) });
    }
  };

  const setUnavailable = (message: string) => {
    if (state.availability === "unsupported") return;
    state.availability = "unavailable";
    state.message = message;
    emit();
  };

  const checkAvailability = async (): Promise<void> => {
    if (!args.hostExecutable) return;
    if (!fs.existsSync(args.hostExecutable)) {
      setUnavailable(
        args.isPackaged
          ? `${BRAND.NAME}'s music player is missing from this install. Reinstall ${BRAND.NAME}.`
          : `The music player isn't built. Run \`npm run build:music-host:${process.platform === "darwin" ? "mac" : "win"}\` in apps/desktop.`,
      );
      return;
    }
    try {
      await args.tokens.get();
      if (state.availability !== "ready") {
        state.availability = "ready";
        state.message = null;
        emit();
      }
    } catch (error) {
      setUnavailable(error instanceof MusicTokenUnavailableError ? error.message : "Music couldn't start.");
    }
  };

  /**
   * Take the host's position when `force` says it is news (play/pause, a new
   * state, an explicit seek) or when it has drifted from what the renderers
   * interpolate. True when the position was re-anchored.
   */
  const reanchorPosition = (time: unknown, force: boolean): boolean => {
    if (typeof time !== "number") return false;
    const p = state.playback;
    if (!force && Math.abs(musicPositionNow(p) - time) <= POSITION_DRIFT_S) return false;
    p.position = time;
    p.positionAt = Date.now();
    return true;
  };

  const applyHostState = (s: HostState | null | undefined, options?: { positionIsNews?: boolean }) => {
    if (!s || s.ready === false) return;
    const p = state.playback;
    const prevState = p.state;
    const prevPlaying = p.isPlaying;
    const prevPosition = p.queuePosition;
    const prevRepeat = p.repeat;
    if (typeof s.state === "string") p.state = PLAYBACK_STATES.has(s.state as MusicPlaybackState) ? (s.state as MusicPlaybackState) : "none";
    if (typeof s.isPlaying === "boolean") p.isPlaying = s.isPlaying;
    // The next song plays, so the one that failed is no longer news.
    if (p.state === "playing" && state.message?.startsWith("Playback failed")) state.message = null;
    reanchorPosition(s.time, Boolean(options?.positionIsNews) || p.state !== prevState || p.isPlaying !== prevPlaying);
    if (typeof s.duration === "number" && s.duration > 0) p.duration = s.duration;
    if (typeof s.queuePosition === "number") p.queuePosition = s.queuePosition;
    if (typeof s.queueLength === "number") p.queueLength = s.queueLength;
    if (typeof s.repeat === "number") p.repeat = (s.repeat === 1 || s.repeat === 2 ? s.repeat : 0) as MusicRepeatMode;
    if (typeof s.volume === "number") p.volume = s.volume;
    if (s.nowPlaying !== undefined) {
      const next = toNowPlaying(s.nowPlaying);
      // MusicKit clears nowPlayingItem between tracks; keep the last one until a new one lands.
      if (next || p.state === "none" || p.state === "stopped") p.nowPlaying = next;
      if (next && (!p.duration || p.duration <= 0) && next.durationMs) p.duration = next.durationMs / 1000;
      const id = next && p.isPlaying ? next.catalogId ?? next.id : null;
      if (id) feeder.played(id);
    }
    if (typeof s.authorized === "boolean" && userToken) state.authorized = s.authorized;
    if (p.queuePosition !== prevPosition || p.repeat !== prevRepeat) feeder.giveMore();
    if (p.state === "completed" && prevState !== "completed" && stationAfter) {
      void command({ type: "playCollection", kind: "station", id: stationAfter });
    }
    scheduleIdleUnload();
    emit();
  };

  const scheduleIdleUnload = () => {
    const shouldArm = host !== null && !state.playback.isPlaying && !state.connecting && busy === 0;
    if (!shouldArm) {
      if (unloadTimer) clearTimeout(unloadTimer);
      unloadTimer = null;
      state.host.unloadAt = null;
      return;
    }
    if (unloadTimer) return;
    state.host.unloadAt = Date.now() + idleUnloadMs;
    unloadTimer = setTimeout(() => {
      unloadTimer = null;
      state.host.unloadAt = null;
      void unload("idle");
    }, idleUnloadMs);
    unloadTimer.unref?.();
  };

  const readQueueSoon = () => {
    if (queueReadTimer) return;
    queueReadTimer = setTimeout(() => {
      queueReadTimer = null;
      const h = host;
      if (!h) return;
      h.request<HostSnapshot>("snapshot", {}, 5_000).then((s) => {
        if (host !== h) return;
        lastQueue = s && s.ids.length > 0 && s.index >= 0 ? s : null;
        saveResume();
      }, () => {});
    }, QUEUE_READ_MS);
    queueReadTimer.unref?.();
  };

  /** The second the song was at when the computer went to sleep: the hours asleep were not played. */
  let sleptAt: number | null = null;

  /** `lastQueue` at the song and second the tab shows. */
  const snapshotWithoutPlayer = (): HostSnapshot | null => {
    const p = state.playback;
    if (!lastQueue || !p.nowPlaying) return null;
    const index = p.queuePosition >= 0 && p.queuePosition < lastQueue.ids.length ? p.queuePosition : lastQueue.index;
    return { ...lastQueue, index, position: sleptAt ?? musicPositionNow(p) };
  };

  /** Write what the next launch continues with. */
  const saveResume = () => {
    const queue = snapshot ?? snapshotWithoutPlayer();
    const nowPlaying = state.playback.nowPlaying ?? toNowPlaying(queue?.nowPlaying);
    if (!args.resume || !queue || !nowPlaying) return;
    args.resume.write({
      ids: queue.ids,
      index: queue.index,
      position: Math.round(queue.position),
      repeat: state.playback.repeat,
      shuffle: state.playback.shuffle,
      nowPlaying,
      list: feeder.list,
      heard: feeder.heard,
    });
  };

  let resumeRead = false;
  /** Show the song ADE was closed at, paused. The player starts when it is played. */
  const readResume = () => {
    if (resumeRead) return;
    resumeRead = true;
    const saved = args.resume?.read();
    if (!saved || host || hostStarting || snapshot || state.availability === "unsupported") return;
    const { nowPlaying } = saved;
    snapshot = {
      ids: saved.ids,
      index: saved.index,
      position: saved.position,
      nowPlaying: { ...nowPlaying, type: null, isLibrary: nowPlaying.library },
    };
    feeder.use(saved.list, saved.heard);
    state.playback = {
      ...state.playback,
      state: "paused",
      nowPlaying,
      position: saved.position,
      positionAt: Date.now(),
      duration: (nowPlaying.durationMs ?? 0) / 1000,
      queuePosition: saved.index,
      queueLength: saved.ids.length,
      shuffle: saved.shuffle,
      repeat: saved.repeat,
    };
    state.host = { status: "suspended", pid: null, unloadAt: null };
    emit();
  };

  const onHostEvent = (event: MusicHostEvent) => {
    switch (event.event) {
      case "state":
        applyHostState(event.state as HostState);
        break;
      case "time": {
        // The host ticks once a second while playing. Renderers interpolate the
        // position from `position` + `positionAt`, so a tick that agrees with
        // that is not news and is not pushed; one that does not (a stall, a
        // seek, a new duration, play/pause) re-anchors every window.
        const p = state.playback;
        let news = false;
        if (typeof event.duration === "number" && event.duration > 0 && event.duration !== p.duration) {
          p.duration = event.duration;
          news = true;
        }
        if (typeof event.isPlaying === "boolean" && event.isPlaying !== p.isPlaying) {
          p.isPlaying = event.isPlaying;
          scheduleIdleUnload();
          news = true;
        }
        if (reanchorPosition(event.time, news)) news = true;
        if (news) emit();
        break;
      }
      case "queueChanged":
        state.queueRevision += 1;
        readQueueSoon();
        emit();
        break;
      case "authorization":
        if (event.authorized === false && userToken) {
          args.logger?.info("music.unauthorized_by_player");
        }
        break;
      case "authWindow":
        args.logger?.info("music.auth_window", { state: event.state });
        break;
      case "playbackError":
        args.logger?.warn("music.playback_error", { error: String(event.error ?? "") });
        playbackErrors += 1;
        state.message = `Playback failed: ${String(event.error ?? "unknown error")}`;
        emit();
        break;
      case "loadFailed":
        state.message = "Couldn't load Apple's MusicKit. Check your connection.";
        emit();
        break;
      case "hostError":
        args.logger?.warn("music.host_error", { code: event.code, error: event.error });
        break;
      default:
        break;
    }
  };

  const waitForLoaded = (h: MusicHost) =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new MusicHostError("Apple's MusicKit didn't load in time.", "load_timeout"));
      }, 30_000);
      const off = h.onEvent((event) => {
        if (event.event === "loaded") {
          clearTimeout(timer);
          off();
          resolve();
        } else if (event.event === "loadFailed") {
          clearTimeout(timer);
          off();
          reject(new MusicHostError("Couldn't load Apple's MusicKit. Check your connection.", "load_failed"));
        }
      });
    });

  const ensureHost = async (): Promise<MusicHost> => {
    if (host) return host;
    if (hostStarting) return hostStarting;
    if (!args.hostExecutable) throw new Error(state.message ?? "Music isn't available on this computer.");
    hostStarting = (async () => {
      if (hostStopping) await hostStopping;
      await loadUserToken();
      await checkAvailability();
      if (state.availability !== "ready") throw new Error(state.message ?? "Music isn't available.");
      const developer = await args.tokens.get();
      state.host = { status: "starting", pid: null, unloadAt: null };
      emit();
      const startedAt = Date.now();
      const h = startMusicHost({
        executable: args.hostExecutable!,
        userDataDir: args.userDataDir,
        logger: args.logger,
        show: process.env.ADE_MUSIC_HOST_SHOW === "1",
      });
      const loaded = waitForLoaded(h);
      loaded.catch(() => {});
      h.onEvent(onHostEvent);
      h.onExit(({ code }) => {
        if (host !== h) return;
        host = null;
        if (unloadTimer) clearTimeout(unloadTimer);
        unloadTimer = null;
        state.connecting = false;
        if (code !== 0) snapshot ??= snapshotWithoutPlayer();
        lastQueue = null;
        state.playback.isPlaying = false;
        if (state.playback.state === "playing") state.playback.state = "paused";
        state.host = { status: snapshot ? "suspended" : code === 0 ? "stopped" : "failed", pid: null, unloadAt: null };
        if (code !== 0) state.message = "The music player closed unexpectedly. Press play to start it again.";
        emit();
      });
      try {
        await h.ready;
        await loaded;
        const configured = await h.request<HostState>("configure", {
          developerToken: developer.token,
          userToken: userToken ?? undefined,
          volume: state.playback.volume,
          repeat: state.playback.repeat,
          appBuild: args.appVersion(),
        });
        host = h;
        state.host = { status: "running", pid: h.pid, unloadAt: null };
        // The player runs, so why it last failed or closed is over.
        state.message = null;
        args.logger?.info("music.host_started", { pid: h.pid, ms: Date.now() - startedAt });
        applyHostState(configured);
        return h;
      } catch (error) {
        await stopHost(h, 1_000).catch(() => {});
        state.host = { status: snapshot ? "suspended" : "failed", pid: null, unloadAt: null };
        state.message = errorMessage(error);
        // The host refuses an OS it cannot run on (macOS before 14): the tab
        // says so and stops offering to play, like a platform with no host.
        if (error instanceof MusicHostError && error.code === "unsupported_os") state.availability = "unsupported";
        emit();
        throw error;
      }
    })();
    try {
      return await hostStarting;
    } finally {
      hostStarting = null;
    }
  };

  const stopHost = (h: MusicHost, graceMs?: number): Promise<void> => {
    const stopping = h.stop(graceMs).finally(() => {
      if (hostStopping === stopping) hostStopping = null;
    });
    hostStopping = stopping;
    return stopping;
  };

  /** Stop the running player. What to continue with is in `snapshot` by now. */
  const dropHost = async (h: MusicHost, reason: string, graceMs?: number) => {
    host = null;
    api.dropPages();
    lastQueue = null;
    if (unloadTimer) clearTimeout(unloadTimer);
    unloadTimer = null;
    const t0 = Date.now();
    await stopHost(h, graceMs);
    args.logger?.info("music.host_unloaded", { reason, ms: Date.now() - t0, kept: Boolean(snapshot) });
    state.playback.isPlaying = false;
    if (state.playback.state === "playing") state.playback.state = "paused";
    state.host = { status: snapshot ? "suspended" : "stopped", pid: null, unloadAt: null };
    saveResume();
    emit();
  };

  /**
   * Snapshot the queue (not on disconnect) and stop the host. `idle` is the
   * 5-minute unload, which gives way to anything in progress; `closed` is the
   * tab closing or the provider changing, which does not.
   */
  const unload = async (reason: "idle" | "closed" | "disconnect") => {
    const h = host;
    if (!h) return;
    if (reason === "idle" && (state.playback.isPlaying || busy > 0 || state.connecting)) {
      scheduleIdleUnload();
      return;
    }
    if (reason === "disconnect") {
      snapshot = null;
    } else if (!snapshot) {
      // A snapshot still here was not put back into this player yet: keep it.
      const kept = await h.request<HostSnapshot>("snapshot", {}, 5_000).then(
        (s) => (s && s.ids.length > 0 && s.index >= 0 ? s : null),
        () => snapshotWithoutPlayer(),
      );
      // Another unload got here first while this one waited for the snapshot.
      if (host !== h) return;
      // Play was pressed while it waited.
      if (reason === "idle" && (state.playback.isPlaying || busy > 0)) {
        scheduleIdleUnload();
        return;
      }
      snapshot = kept ?? snapshot;
    }
    await dropHost(h, reason);
  };

  /** Pause. A player that does not answer is stopped, and the next play starts a new one where it was. */
  const pausePlayer = async (h: MusicHost): Promise<HostState | undefined> => {
    try {
      return await h.request<HostState>("pause", {}, PAUSE_TIMEOUT_MS);
    } catch (error) {
      if (!(error instanceof MusicHostError && error.code === "timeout") || host !== h) throw error;
      args.logger?.warn("music.pause_unanswered");
      snapshot ??= snapshotWithoutPlayer();
      await dropHost(h, "unanswered", 300);
      return undefined;
    }
  };

  /** Put a kept queue back, paused. */
  const restoreQueue = (h: MusicHost, s: HostSnapshot): Promise<HostState> =>
    feeder.sendQueue(s, ({ ids, index }, songIsGone) =>
      h.request<HostState>("playItems", { ids, index, position: songIsGone ? 0 : s.position, play: false }));

  /** A pick did not get its songs into the player: DAEX has again what it had before. */
  const giveBack = () => {
    if (!replaced) return;
    const old = replaced;
    replaced = null;
    feeder.use(old.list);
    state.playback.shuffle = old.playback.shuffle;
    if (old.snapshot) {
      snapshot = old.snapshot;
      state.playback = { ...old.playback, volume: state.playback.volume };
    }
    emit();
  };

  // The restore in flight. Every caller waits for it, so a command sent while
  // the Music tab's warm-up is still putting the queue back runs after it, not
  // alongside it.
  let restoring: Promise<void> | null = null;

  /** A host that is running, with the unloaded queue put back if there was one. */
  const ensurePlayer = async (restore: boolean): Promise<MusicHost> => {
    const startedGen = closeGen;
    const h = await ensureHost();
    if (startedGen !== closeGen) throw new MusicHostError("The music player closed.", "exited");
    if (restoring) await restoring;
    if (restore && snapshot) {
      const s = snapshot;
      const run = (async () => {
        try {
          // The reply carries the song and the second it continues from.
          applyHostState(await restoreQueue(h, s));
          args.logger?.info("music.queue_restored", { items: s.ids.length, index: s.index, position: s.position });
          // Kept until the player has it, so closing meanwhile, or a network
          // that is not back yet, does not lose the queue.
          if (host === h && snapshot === s) snapshot = null;
          const { list } = feeder;
          stationAfter = list?.station ?? null;
          // Shuffle was pressed while there was no player, and no list to put in order.
          if (list?.source && Boolean(list.mix) !== state.playback.shuffle) {
            void feeder.changeOrder(h).catch((error) => args.logger?.warn("music.queue_order_failed", { error: errorMessage(error) }));
          }
        } catch (error) {
          args.logger?.warn("music.queue_restore_failed", { error: errorMessage(error) });
        }
      })();
      restoring = run;
      try {
        await run;
      } finally {
        if (restoring === run) restoring = null;
      }
    }
    return h;
  };

  const withBusy = async <T>(fn: () => Promise<T>): Promise<T> => {
    busy += 1;
    scheduleIdleUnload();
    try {
      return await fn();
    } finally {
      busy -= 1;
      scheduleIdleUnload();
    }
  };

  const command = async (cmd: MusicCommand): Promise<MusicCommandResult> => {
    const startedGen = closeGen;
    const fresh = cmd.type === "playItems" || cmd.type === "playCollection";
    const pausing = cmd.type === "pause" || (cmd.type === "toggle" && state.playback.isPlaying);
    if (fresh || pausing) playGen += 1;
    const startedPlay = playGen;
    const starts = fresh || (!pausing && (cmd.type === "play" || cmd.type === "toggle"));
    /** The player was closed, or a newer song or a pause came, while this one was on its way. */
    const overtaken = () => startedGen !== closeGen || (starts && startedPlay !== playGen);
    const startedErrors = playbackErrors;
    if (fresh) picks += 1;
    const pick = picks;
    /** The songs of a pick are in the player. */
    let loaded = false;
    try {
      return await withBusy(async () => {
        if (cmd.type === "pause" && !host) return { ok: true } as const;
        if (cmd.type === "volume" && !host) {
          state.playback.volume = clampVolume(cmd.value) ?? state.playback.volume;
          args.volume?.set(state.playback.volume);
          emit();
          return { ok: true } as const;
        }
        if (cmd.type === "shuffle") {
          state.playback.shuffle = cmd.on;
          emit();
          if (!host && !hostStarting) {
            if (snapshot) snapshot = { ...snapshot, ...feeder.inOrder(snapshot, cmd.on) };
            saveResume();
            return { ok: true } as const;
          }
        }
        // Before Connect, MusicKit plays catalog songs as 30-second previews.
        await loadUserToken();
        if (overtaken()) return { ok: true } as const;
        if (fresh) {
          replaced ??= { list: feeder.list, snapshot, playback: { ...state.playback } };
          snapshot = null;
        }
        const h = await ensurePlayer(!fresh);
        if (overtaken()) return { ok: true } as const;
        // Still kept: it could not be put back, and this would play nothing.
        if (snapshot && !fresh && !pausing && cmd.type !== "volume" && cmd.type !== "shuffle" && cmd.type !== "repeat") {
          throw new Error("Couldn't load the songs you played last. Check your connection and try again, or pick a song.");
        }
        let result: HostState | undefined;
        switch (cmd.type) {
          case "toggle":
            result = pausing ? await pausePlayer(h) : await h.request<HostState>("toggle");
            break;
          case "play":
            result = await h.request<HostState>("resume");
            break;
          case "pause":
            result = await pausePlayer(h);
            break;
          case "next":
            result = await h.request<HostState>("next");
            break;
          case "previous":
            result = await h.request<HostState>("prev");
            break;
          case "seek":
            result = await h.request<HostState>("seek", { position: cmd.position });
            break;
          case "volume":
            result = await h.request<HostState>("volume", { value: cmd.value });
            break;
          case "shuffle":
            await feeder.changeOrder(h);
            break;
          case "repeat":
            result = await h.request<HostState>("repeat", { mode: cmd.mode });
            state.playback.repeat = cmd.mode;
            feeder.giveMore();
            break;
          case "playAt":
            result = await h.request<HostState>("playAt", { index: cmd.index });
            break;
          case "playItems":
          case "playCollection":
            if (cmd.shuffle !== undefined) state.playback.shuffle = cmd.shuffle;
            result = await feeder.play(h, cmd, overtaken, () => {
              loaded = true;
              stationAfter = null;
            });
            if (overtaken()) return { ok: true } as const;
            break;
          case "playNext":
            await h.request("playNext", { ids: cmd.ids });
            feeder.asked(cmd.ids, "next");
            break;
          case "playLater":
            await h.request("playLater", { ids: cmd.ids });
            feeder.asked(cmd.ids, "last");
            break;
          case "editQueue": {
            const { edit } = cmd;
            const changed = await h.request<{ position: number; items: HostItem[]; song?: string }>("editQueue", edit);
            if (edit.op === "clear") stationAfter = null;
            feeder.edited(edit.op, changed);
            break;
          }
        }
        // Not one that came while this command ran: the player says yes to some plays that failed.
        if (startedErrors === playbackErrors && state.message?.startsWith("Playback failed")) state.message = null;
        // A seek's reply is the new position even when it is a small step.
        applyHostState(result, { positionIsNews: cmd.type === "seek" });
        // The host's reply carries the volume it now plays at; that is the
        // position to start from next time.
        if (cmd.type === "volume") args.volume?.set(state.playback.volume);
        return { ok: true } as const;
      });
    } catch (error) {
      // Closed under it: the player went away because it was told to.
      if (overtaken()) return { ok: true };
      args.logger?.warn("music.command_failed", { type: cmd.type, error: errorMessage(error) });
      return { ok: false, error: errorMessage(error) };
    } finally {
      if (loaded) replaced = null;
      else if (fresh && pick === picks) giveBack();
    }
  };

  const connect = async (): Promise<MusicConnectResult> => {
    if (state.connecting) return { ok: false, error: "A sign-in window is already open." };
    state.connecting = true;
    emit();
    const startedGen = closeGen;
    let h: MusicHost | null = null;
    let signedIn = false;
    try {
      h = await ensureHost();
      // MusicKit's promise can hang when the user closes Apple's window, so the
      // window closing (with no answer shortly after) also ends the wait.
      let offClosed: () => void = () => {};
      const closed = new Promise<{ cancelled: true }>((resolve) => {
        offClosed = h!.onEvent((event) => {
          if (event.event === "authWindow" && event.state === "closed") {
            setTimeout(() => resolve({ cancelled: true }), 2_500);
          }
        });
      });
      const outcome = await Promise.race([
        h.request<{ userToken: string | null; authorized: boolean }>("authorize", {}, AUTHORIZE_TIMEOUT_MS),
        closed,
      ]).finally(() => offClosed());
      if ("cancelled" in outcome) return { ok: false, error: "Sign-in was closed before it finished.", cancelled: true };
      if (!outcome.userToken) return { ok: false, error: "Apple Music didn't return a sign-in." };
      userToken = outcome.userToken;
      userTokenLoaded = Promise.resolve();
      await args.credentials.set(MUSIC_USER_TOKEN_KEY, outcome.userToken);
      api.clearCache();
      state.authorized = true;
      state.message = null;
      signedIn = true;
      args.logger?.info("music.connected");
      return { ok: true };
    } catch (error) {
      const message = errorMessage(error);
      // MusicKit rejects with AUTHORIZATION_ERROR / "Unauthorized" when the user cancels.
      // So does closing the tab (or switching to Spotify) under the sign-in.
      const cancelled = startedGen !== closeGen || /cancel|unauthori|AUTHORIZATION_ERROR/i.test(message);
      return { ok: false, error: cancelled ? "Sign-in was cancelled." : message, cancelled };
    } finally {
      // A sign-in that timed out or failed leaves Apple's window open; it would
      // sit there with nothing waiting on it.
      if (!signedIn && h === host) h?.send({ cmd: "closeAuth" });
      state.connecting = false;
      scheduleIdleUnload();
      emit();
    }
  };

  const disconnect = async () => {
    closeGen += 1;
    if (hostStarting) await hostStarting.catch(() => {});
    if (host) {
      try {
        await host.request("unauthorize", {}, 10_000);
      } catch {
        // The stored token goes regardless.
      }
    }
    await unload("disconnect");
    snapshot = null;
    replaced = null;
    feeder.use(null, []);
    args.resume?.clear();
    await dropUserToken();
    state.playback = { ...state.playback, nowPlaying: null, isPlaying: false, state: "none", position: 0, duration: 0, queueLength: 0, queuePosition: -1 };
    state.host = { status: "stopped", pid: null, unloadAt: null };
    emit();
  };

  const browse = async <T>(fn: () => Promise<T>): Promise<T> => {
    await loadUserToken();
    try {
      return await fn();
    } catch (error) {
      if (error instanceof AppleMusicApiError || error instanceof MusicTokenUnavailableError) {
        if (error instanceof MusicTokenUnavailableError) setUnavailable(error.message);
        throw new Error(error.message);
      }
      throw error;
    }
  };

  const queue = async (): Promise<MusicQueue> => {
    if (!host) {
      if (snapshot?.nowPlaying) return { position: 0, items: [toItem(snapshot.nowPlaying)], editable: false };
      return { position: -1, items: [], editable: false };
    }
    const q = await host.request<{ position: number; items: HostItem[]; editable?: boolean }>("queue");
    return { position: q.position, items: q.items.map(toItem), editable: q.editable !== false };
  };

  return {
    isPlaying: () => state.playback.isPlaying,
    getState: async (): Promise<MusicState> => {
      // From memory. The home page and the top tab read this at every launch,
      // also for people who never open Music, so it asks no server. `warm` does.
      await loadUserToken();
      readResume();
      return snapshotState();
    },
    /** The Music tab opened, or "Try again" was pressed: check that Music works, and get the player ready. */
    warm: async () => {
      if (!args.hostExecutable) return;
      const startedGen = closeGen;
      await loadUserToken();
      // Before the player starts: it would look as if it had nothing to continue with.
      readResume();
      if (!host || state.availability !== "ready") await checkAvailability();
      if (!userToken || state.availability !== "ready" || startedGen !== closeGen) return;
      try {
        // Put an unloaded queue back (paused) so the tab shows the song and
        // the second it will continue from, not MusicKit's empty start.
        await withBusy(() => ensurePlayer(true));
      } catch {
        // State carries the message.
      }
    },
    connect,
    disconnect,
    command,
    queue,
    search: (input: { term: string; scope: MusicSearchScope; limit?: number }): Promise<MusicSearchResult> =>
      browse(() => api.search(input)),
    library: (input: { kind: MusicLibraryKind; offset?: number; limit?: number; sort?: MusicLibrarySort }): Promise<MusicPage> =>
      browse(() => api.library(input)),
    home: () => browse(() => api.home()),
    recent: (): Promise<MusicRecent> => browse(() => api.recent()),
    tracks: (input: { kind: "album" | "playlist"; id: string; library: boolean; offset?: number; limit?: number }): Promise<MusicPage> =>
      browse(() => api.tracks(input)),
    artist: (ref: MusicArtistRef) => browse(() => api.artist(ref)),
    artistShelf: (input: { id: string; shelf: MusicArtistShelf; offset: number }) => browse(() => api.artistShelf(input)),
    rating: (input: { id: string; library: boolean }) => browse(() => api.rating(input)),
    charts: () => browse(() => api.charts()),
    account: () => browse(() => api.account()),
    /** The computer goes to sleep: pause, so it does not wake up playing into a dead audio output. */
    fellAsleep: () => {
      if (!host || !state.playback.isPlaying) return;
      sleptAt = musicPositionNow(state.playback);
      void command({ type: "pause" });
    },
    /** The computer woke: the player's audio output may be gone, so the next play starts a fresh one. */
    wokeUp: async () => {
      if (host && state.playback.isPlaying) await command({ type: "pause" });
      sleptAt = null;
      await unload("idle");
    },
    /** The OS credential store answered: a sign-in read before that came back empty. */
    secureStorageAnswered: () => {
      if (userToken || !userTokenLoaded) return;
      userTokenLoaded = null;
      void loadUserToken();
    },
    /** The Music tab closed: pause and unload now; the snapshot resumes it later. */
    unloadPlayer: async () => {
      closeGen += 1;
      // A player still starting would come up after this and stay.
      if (hostStarting) await hostStarting.catch(() => {});
      if (!host) return;
      try {
        // Asked for even when nothing plays yet: a play may be on its way.
        await host.request("pause", {}, 2_000);
      } catch {
        // Unloading stops it regardless.
      }
      state.playback.isPlaying = false;
      await unload("closed");
    },
    /** Bring Apple's sign-in window to the front (it can open behind ADE). */
    showSignIn: async () => {
      if (state.connecting) host?.send({ cmd: "showAuth" });
    },
    /** Close Apple's sign-in window; Connect then ends as cancelled. */
    cancelSignIn: async () => {
      if (state.connecting) host?.send({ cmd: "closeAuth" });
    },
    setRating: (input: { id: string; library: boolean; liked: boolean | null }) => browse(() => api.setRating(input)),
    /** ADE closes: keep the second the song is at. */
    saveResume,
    dispose: async () => {
      disposed = true;
      if (broadcastTimer) clearTimeout(broadcastTimer);
      if (unloadTimer) clearTimeout(unloadTimer);
      if (queueReadTimer) clearTimeout(queueReadTimer);
      const h = host;
      host = null;
      if (h) await stopHost(h, 2_000);
    },
  };
}
