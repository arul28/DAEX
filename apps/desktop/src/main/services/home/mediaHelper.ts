import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

/**
 * The small program that says what the players on this computer do, and passes
 * commands on to them (`native/ADENowPlayingWin/src/main.cpp` has the
 * protocol). One process serves everyone who listens: the home page's Now
 * Playing widget, and the Music tab when it follows the Spotify app. It starts
 * with the first listener and stops after the last. It speaks only when
 * something changed; nothing here polls.
 */

/** One player, as the helper reports it. */
export type MediaSession = {
  id?: string;
  app?: string;
  name?: string | null;
  title?: string;
  artist?: string;
  album?: string;
  status?: string;
  positionMs?: number;
  durationMs?: number;
  updatedAtMs?: number;
  canPlay?: boolean;
  canPause?: boolean;
  canNext?: boolean;
  canPrevious?: boolean;
  canSeek?: boolean;
  canShuffle?: boolean;
  canRepeat?: boolean;
  shuffle?: boolean | null;
  repeat?: "none" | "track" | "list" | null;
  /** 0..1, where the player lets others read and set it. */
  volume?: number | null;
  artwork?: string | null;
  icon?: string | null;
};

export type MediaSnapshot = {
  /** Every player, the system's own idea of the current one first. */
  sessions: Array<MediaSession & { id: string }>;
  /** Why there are none, when the helper cannot run. */
  error?: string;
};

export type MediaCommand =
  | "play" | "pause" | "toggle" | "next" | "previous"
  | `seek:${number}` | "shuffle:on" | "shuffle:off" | "repeat:none" | "repeat:track" | "repeat:list" | `volume:${number}`;

type Logger = { warn: (event: string, data?: Record<string, unknown>) => void };

/** A player that hangs must not leave a pressed button waiting. */
const COMMAND_TIMEOUT_MS = 5_000;
/** A helper that dies while someone listens is started again, a few times. */
const RESTART_MS = [1_000, 10_000, 60_000];
/** One that ran this long works: when it dies, it gets all its tries again. */
const STEADY_MS = 60_000;

/** NDJSON lines from a stream, one callback per complete line. */
function onLines(stream: NodeJS.ReadableStream, handle: (line: string) => void) {
  let buffer = "";
  stream.setEncoding?.("utf8");
  stream.on("data", (chunk: string) => {
    buffer += chunk;
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) handle(line);
      index = buffer.indexOf("\n");
    }
    // A runaway line (a giant artwork) never grows without bound.
    if (buffer.length > 32 * 1024 * 1024) buffer = "";
  });
}

export function createMediaHelper(args: {
  /** The program, or null when this build has none. */
  executable: () => { file: string; args?: string[] } | null;
  logger?: Logger;
}) {
  const listeners = new Set<(snapshot: MediaSnapshot) => void>();
  let child: ChildProcessWithoutNullStreams | null = null;
  let latest: MediaSnapshot | null = null;
  let restarts = 0;
  let startedAt = 0;
  let restartTimer: NodeJS.Timeout | null = null;
  /** Commands the helper has not answered yet; it answers in order. */
  let waiting: Array<(ok: boolean) => void> = [];

  const publish = (snapshot: MediaSnapshot) => {
    latest = snapshot;
    for (const listener of listeners) listener(snapshot);
  };

  const ended = (from: ChildProcessWithoutNullStreams, error: string) => {
    if (child !== from) return;
    child = null;
    const unanswered = waiting;
    waiting = [];
    for (const answer of unanswered) answer(false);
    publish({ sessions: [], error });
    if (Date.now() - startedAt >= STEADY_MS) restarts = 0;
    const delay = RESTART_MS[restarts];
    if (delay === undefined || !listeners.size) return;
    restarts += 1;
    restartTimer = setTimeout(start, delay);
    restartTimer.unref?.();
  };

  function start() {
    restartTimer = null;
    if (child || !listeners.size) return;
    const program = args.executable();
    if (!program) {
      publish({ sessions: [], error: "The Now Playing helper is missing from this build." });
      return;
    }
    const running = spawn(program.file, program.args ?? [], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    child = running;
    startedAt = Date.now();
    // The helper sends artwork, icon and name only when they change; keep the last ones per player.
    const kept = new Map<string, Pick<MediaSession, "artwork" | "icon" | "name">>();
    running.on("error", (error) => {
      args.logger?.warn("home.now_playing.helper_error", { error: error.message });
      ended(running, "The Now Playing helper could not start.");
    });
    running.on("exit", (code) => {
      if (child === running) args.logger?.warn("home.now_playing.helper_exit", { code });
      ended(running, "The Now Playing helper stopped.");
    });
    // A command written to a helper that is just going away.
    running.stdin.on("error", () => {});
    running.stderr.resume();
    onLines(running.stdout, (line) => {
      if (child !== running) return;
      let message: { type?: string; sessions?: MediaSession[]; current?: string | null; message?: string; ok?: boolean };
      try {
        message = JSON.parse(line);
      } catch {
        return; // A partial or foreign line.
      }
      if (message.type === "result") {
        waiting.shift()?.(message.ok === true);
      } else if (message.type === "error") {
        args.logger?.warn("home.now_playing.helper_message", { message: message.message });
      } else if (message.type === "sessions" && Array.isArray(message.sessions)) {
        const sessions: MediaSnapshot["sessions"] = [];
        for (const raw of message.sessions) {
          const id = String(raw.id ?? raw.app ?? "");
          if (!id) continue;
          const before = kept.get(id);
          const pictures = {
            artwork: raw.artwork === undefined ? before?.artwork ?? null : raw.artwork,
            icon: raw.icon === undefined ? before?.icon ?? null : raw.icon,
            name: raw.name === undefined ? before?.name ?? null : raw.name,
          };
          kept.set(id, pictures);
          sessions.push({ ...raw, ...pictures, id });
        }
        for (const id of kept.keys()) if (!sessions.some((session) => session.id === id)) kept.delete(id);
        sessions.sort((a, b) => Number(b.id === message.current) - Number(a.id === message.current));
        publish({ sessions });
      }
    });
  }

  const stop = () => {
    if (restartTimer) clearTimeout(restartTimer);
    restartTimer = null;
    restarts = 0;
    latest = null;
    const running = child;
    child = null;
    const unanswered = waiting;
    waiting = [];
    for (const answer of unanswered) answer(false);
    if (!running) return;
    running.stdin.end("quit\n");
    // Closing stdin ends it; make sure.
    setTimeout(() => {
      if (running.exitCode == null) running.kill();
    }, 1500).unref?.();
  };

  /** Someone looks at it now: a helper that stopped starts at once, not at its next try. */
  const wake = () => {
    if (restartTimer) clearTimeout(restartTimer);
    start();
  };

  return {
    wake,
    /** Follow the players until the returned function is called. What is known already comes at once. */
    listen(listener: (snapshot: MediaSnapshot) => void): () => void {
      listeners.add(listener);
      if (latest) listener(latest);
      wake();
      return () => {
        if (listeners.delete(listener) && !listeners.size) stop();
      };
    },
    /** True when the player took it. Works only while someone listens. */
    command(command: MediaCommand, id: string): Promise<boolean> {
      const running = child;
      if (!running) return Promise.resolve(false);
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), COMMAND_TIMEOUT_MS);
        timer.unref?.();
        waiting.push((ok) => {
          clearTimeout(timer);
          resolve(ok);
        });
        running.stdin.write(`${command} ${id}\n`);
      });
    },
    dispose() {
      listeners.clear();
      stop();
    },
  };
}

export type MediaHelper = ReturnType<typeof createMediaHelper>;
