import { execFile } from "node:child_process";

import type { MediaCommand, MediaSession } from "./mediaHelper";

/**
 * The Spotify app on a Mac.
 *
 * Spotify tells every program when its song or its Play state changes
 * (`com.spotify.client.PlaybackStateChanged`). Listening needs no permission
 * and starts no process, so that is how DAEX follows it. The cover, shuffle,
 * repeat and volume are not in that message: one short AppleScript reads them,
 * once per song.
 *
 * AppleScript needs the person's permission ("DAEX wants access to control
 * Spotify"). macOS asks once, at the first script. So no script runs until the
 * person presses something here that needs it, and macOS remembers a no: then
 * only System Settings can change it.
 */

export const SPOTIFY_MAC_BUNDLE_ID = "com.spotify.client";
const CHANGED = "com.spotify.client.PlaybackStateChanged";

/** `ask`: macOS has not been asked yet. `refused`: the person said no there. */
export type SpotifyAccess = "ask" | "allowed" | "refused";

export type MacSpotifyReport = { session: MediaSession | null; access: SpotifyAccess };

const SCRIPT_TIMEOUT_MS = 5_000;
/** The first script waits while the person reads macOS's question. */
const ASK_TIMEOUT_MS = 180_000;
/** Between two albums Spotify says that it stopped, and up to 0.4 seconds later which song plays. */
const STOPPED_MS = 1_000;
/** macOS's error number for "the person did not allow this". */
const NOT_ALLOWED = /\(-1743\)/;

/** Between the fields of an answer: no song title has one. */
const SEPARATOR = "\u001f";

/**
 * Asks Spotify only while it runs: a script would start it. Every field Spotify
 * has taken out of its dictionary before, or could, has a `try` of its own.
 */
const READ = `
if application id "${SPOTIFY_MAC_BUNDLE_ID}" is not running then return "closed"
set f to character id 31
tell application id "${SPOTIFY_MAC_BUNDLE_ID}"
  set s to player state as text
  set v to ""
  set sh to ""
  set r to ""
  set p to ""
  set c to ""
  try
    set v to sound volume as text
  end try
  try
    set sh to shuffling as text
  end try
  try
    set r to repeating as text
  end try
  set o to s & f & v & f & sh & f & r
  if s is "stopped" then return o
  set t to current track
  try
    set p to player position as text
  end try
  try
    set c to artwork url of t
  end try
  return o & f & (id of t) & f & (name of t) & f & (artist of t) & f & (album of t) & f & p & f & (duration of t as text) & f & c
end tell`;

/** The first script starts Spotify when it is closed: macOS asks only about a program that runs. */
const START_AND_READ = `
if application id "${SPOTIFY_MAC_BUNDLE_ID}" is not running then
  do shell script "/usr/bin/open -g -b ${SPOTIFY_MAC_BUNDLE_ID}"
  repeat 40 times
    if application id "${SPOTIFY_MAC_BUNDLE_ID}" is running then exit repeat
    delay 0.25
  end repeat
end if
${READ}`;

/** The AppleScript for one command, or null for one Spotify does not know. The numbers are DAEX's own. */
function scriptFor(command: MediaCommand): string | null {
  const [verb, value] = command.split(":") as [string, string | undefined];
  switch (verb) {
    case "play": return "play";
    case "pause": return "pause";
    case "toggle": return "playpause";
    case "next": return "next track";
    case "previous": return "previous track";
    case "seek": return `set player position to ${(Math.max(0, Number(value) || 0) / 1000).toFixed(3)}`;
    case "volume": return `set sound volume to ${Math.round(Math.min(1, Math.max(0, Number(value) || 0)) * 100)}`;
    case "shuffle": return `set shuffling to ${value === "on"}`;
    // Spotify's dictionary knows only on and off.
    case "repeat": return value === "track" ? null : `set repeating to ${value === "list"}`;
    default: return null;
  }
}

/** AppleScript writes a number with the comma or the point the person's Mac uses. */
export const appleScriptNumber = (text: string | undefined): number => Number((text ?? "").replace(",", ".")) || 0;

const onOff = (text: string | undefined): boolean | null => (text === "true" ? true : text === "false" ? false : null);

export type OsascriptResult = { ok: true; out: string } | { ok: false; error: string };

function osascript(script: string, timeout: number): Promise<OsascriptResult> {
  return new Promise((resolve) => {
    execFile("/usr/bin/osascript", ["-e", script], { timeout, windowsHide: true }, (error, stdout, stderr) => {
      resolve(error ? { ok: false, error: String(stderr || error.message).trim() } : { ok: true, out: String(stdout).replace(/\n$/, "") });
    });
  });
}

export function createMacSpotify(args: {
  /** Electron's `systemPreferences.subscribeNotification` and its opposite. */
  subscribe: (name: string, listener: (info: Record<string, unknown>) => void) => number;
  unsubscribe: (id: number) => void;
  /** Calls back when any app on this Mac has quit, until the answer is called. */
  onAppQuit: (listener: () => void) => () => void;
  /** Whether a script worked before: macOS has asked, and the answer was yes. */
  remembered: { get: () => boolean; set: (allowed: boolean) => void };
  logger?: { warn: (event: string, data?: Record<string, unknown>) => void };
  run?: (script: string, timeoutMs: number) => Promise<OsascriptResult>;
  now?: () => number;
}) {
  const run = args.run ?? osascript;
  const now = args.now ?? Date.now;
  const listeners = new Set<(report: MacSpotifyReport) => void>();
  let access: SpotifyAccess = args.remembered.get() ? "allowed" : "ask";
  let session: MediaSession | null = null;
  let songId = "";
  let subscription: number | null = null;
  let stopQuits: (() => void) | null = null;
  let reading: Promise<void> | null = null;
  let readAgain = false;
  /** Moves with everything learned without a read: what a read that began before it brings is old. */
  let news = 0;
  /** Spotify said that it stopped; what it plays next cancels this. */
  let stopping: ReturnType<typeof setTimeout> | null = null;
  /** The kinds of failure that are in the log. */
  const logged = new Set<string>();

  const publish = () => {
    const report = { session, access };
    for (const listener of listeners) listener(report);
  };

  const setSession = (next: MediaSession | null, id = "") => {
    if (stopping) clearTimeout(stopping);
    stopping = null;
    session = next;
    songId = id;
  };

  const setAccess = (next: SpotifyAccess) => {
    if (access === next) return;
    access = next;
    try {
      args.remembered.set(next === "allowed");
    } catch {
      // The settings logged why. It counts until DAEX quits, and is learned again after that.
    }
  };

  /** Runs a script and learns from it whether macOS lets us. */
  const ask = async (script: string): Promise<OsascriptResult> => {
    const result = await run(script, access === "allowed" ? SCRIPT_TIMEOUT_MS : ASK_TIMEOUT_MS);
    // A script that found Spotify closed asked it nothing, so macOS did not ask the person either.
    if (result.ok && result.out && result.out !== "closed") setAccess("allowed");
    else if (!result.ok && NOT_ALLOWED.test(result.error)) setAccess("refused");
    else if (!result.ok) {
      // Only the number, once each: the text can have a song's title in it.
      const code = /\((-?\d+)\)\s*$/.exec(result.error)?.[1] ?? "no answer";
      if (!logged.has(code)) args.logger?.warn("music.spotify_script_failed", { code });
      logged.add(code);
    }
    return result;
  };

  const take = (out: string) => {
    const [state, volume, shuffle, repeat, id, title, artist, album, position, duration, artwork] = out.split(SEPARATOR);
    if ((state !== "playing" && state !== "paused") || !title) {
      if (!stopping || state === "closed") setSession(null);
      return;
    }
    const shuffling = onOff(shuffle);
    const repeating = onOff(repeat);
    setSession({
      app: SPOTIFY_MAC_BUNDLE_ID,
      title,
      artist: artist ?? "",
      album: album ?? "",
      status: state,
      positionMs: Math.round(appleScriptNumber(position) * 1000),
      durationMs: Math.round(appleScriptNumber(duration)),
      updatedAtMs: now(),
      canSeek: true,
      canShuffle: shuffling !== null,
      canRepeat: repeating !== null,
      shuffle: shuffling,
      repeat: repeating === null ? null : repeating ? "list" : "none",
      volume: volume ? Math.min(1, Math.max(0, appleScriptNumber(volume) / 100)) : null,
      artwork: artwork?.startsWith("https://") ? artwork : null,
    }, id);
  };

  /** One read at a time; what happened meanwhile is read after it. */
  const read = (script = READ): Promise<void> => {
    if (reading) {
      readAgain = true;
      return reading;
    }
    reading = (async () => {
      const before = news;
      const result = await ask(script);
      if (before !== news) readAgain = true;
      else if (result.ok) take(result.out);
      reading = null;
      if (listeners.size) publish();
      if (!readAgain) return;
      readAgain = false;
      if (access === "allowed") await read();
    })();
    return reading;
  };

  const onChanged = (info: Record<string, unknown>) => {
    news += 1;
    const text = (key: string) => (info[key] == null ? "" : String(info[key]));
    const state = text("Player State").toLowerCase();
    if ((state !== "playing" && state !== "paused") || !text("Name")) {
      if (session) stopping ??= setTimeout(() => {
        setSession(null);
        publish();
      }, STOPPED_MS);
      return;
    }
    const sameSong = Boolean(session) && songId === text("Track ID");
    const sameAlbum = text("Album") !== "" && session?.album === text("Album") && session.artist === text("Artist");
    setSession({
      ...session,
      app: SPOTIFY_MAC_BUNDLE_ID,
      title: text("Name"),
      artist: text("Artist"),
      album: text("Album"),
      status: state,
      positionMs: Math.round((Number(info["Playback Position"]) || 0) * 1000),
      durationMs: Math.round(Number(info.Duration) || 0),
      updatedAtMs: now(),
      canSeek: true,
      artwork: sameSong || sameAlbum ? session?.artwork ?? null : null,
    }, text("Track ID"));
    publish();
    if (!sameSong && access === "allowed") void read();
  };

  /** Spotify that crashed, or quit without a word, would stay on the screen as playing. */
  const onAppQuit = () => {
    if (session && access === "allowed") void read();
  };

  return {
    listen(listener: (report: MacSpotifyReport) => void): () => void {
      listeners.add(listener);
      listener({ session, access });
      if (subscription === null) {
        subscription = args.subscribe(CHANGED, onChanged);
        stopQuits = args.onAppQuit(onAppQuit);
      }
      if (access === "allowed") void read();
      return () => {
        if (!listeners.delete(listener) || listeners.size || subscription === null) return;
        args.unsubscribe(subscription);
        subscription = null;
        stopQuits?.();
        stopQuits = null;
        setSession(null);
      };
    },
    /** Shuffle, repeat and volume changed in Spotify itself come with no message: read when the person looks. */
    refresh: () => {
      if (access === "allowed" && listeners.size) void read();
    },
    /** The person pressed Connect: start Spotify, and let macOS ask. True when it is allowed. */
    async allow(): Promise<boolean> {
      if (reading) await reading;
      await read(START_AND_READ);
      return access === "allowed";
    },
    async command(command: MediaCommand): Promise<boolean> {
      const script = scriptFor(command);
      if (!script) return false;
      const first = access !== "allowed";
      const result = await ask(`if application id "${SPOTIFY_MAC_BUNDLE_ID}" is running then
  tell application id "${SPOTIFY_MAC_BUNDLE_ID}" to ${script}
  return "done"
end if`);
      if (!result.ok || result.out !== "done") {
        // What DAEX shows may be the reason: Spotify closed, or has another song.
        if (access === "allowed") void read();
        else if (listeners.size) publish();
        return false;
      }
      // It took the command, so it is so. Songs, and a Play or Pause that depends on
      // what was, come with Spotify's own message.
      news += 1;
      if (session) {
        const at = now();
        if (command === "play" || command === "pause") {
          const ran = session.status === "playing" ? at - (session.updatedAtMs ?? at) : 0;
          session = { ...session, status: command === "play" ? "playing" : "paused", positionMs: (session.positionMs ?? 0) + ran, updatedAtMs: at };
        } else if (command === "shuffle:on" || command === "shuffle:off") session = { ...session, shuffle: command === "shuffle:on" };
        else if (command.startsWith("repeat:")) session = { ...session, repeat: command === "repeat:list" ? "list" : "none" };
        else if (command.startsWith("volume:")) session = { ...session, volume: Number(command.slice(7)) };
        else if (command.startsWith("seek:")) session = { ...session, positionMs: Number(command.slice(5)), updatedAtMs: at };
      }
      if (first) void read();
      else if (listeners.size) publish();
      return true;
    },
  };
}

export type MacSpotify = ReturnType<typeof createMacSpotify>;
