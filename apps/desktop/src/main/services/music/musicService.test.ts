import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { readPages } from "../../../shared/musicPages";
import type { MusicState } from "../../../shared/types/music";
import { arrangeQueue, ask, extendQueue, playedList, SONGS_AFTER } from "./appleQueue";
import { MusicHostError, type MusicHost, type MusicHostEvent } from "./musicHostProcess";
import { createMusicMakeWay } from "./musicMakeWay";
import { createMusicResumeFile } from "./musicResumeFile";
import { createMusicService, MUSIC_USER_TOKEN_KEY } from "./musicService";

/**
 * Apple Music's player is a child process that can crash, hang, or still be
 * starting when the user changes their mind. It is faked at that boundary.
 */
type FakeHost = MusicHost & {
  emit: (event: MusicHostEvent) => void;
  exit: (code: number) => void;
  commands: Array<{ cmd: string; params?: Record<string, unknown> }>;
  answers: Record<string, () => Promise<unknown>>;
  stopped: boolean;
};
const hosts: FakeHost[] = [];
/** What the next hosts answer to a command, by name. */
let answers: FakeHost["answers"] = {};

const song = (id: string) => ({
  id, type: "songs", title: `Song ${id}`, artist: "Artist", album: "Album", artwork: null, durationMs: 200_000, catalogId: id, isLibrary: false,
});
const QUEUE = { ids: ["1", "2", "3"], index: 1, position: 40, nowPlaying: song("2") };
const PLAYING = { ready: true, state: "playing", isPlaying: true, time: 40, duration: 200, queuePosition: 1, queueLength: 3, nowPlaying: song("2") };
const PAUSED = { ...PLAYING, state: "paused", isPlaying: false };

vi.mock("./musicHostProcess", async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  return {
    ...original,
    startMusicHost: () => {
      const events = new Set<(event: MusicHostEvent) => void>();
      const exits = new Set<(info: { code: number | null; signal: string | null }) => void>();
      const host: FakeHost = {
        pid: 1,
        ready: Promise.resolve({ browserPid: null, origin: null }),
        commands: [],
        answers: { ...answers },
        stopped: false,
        request: async <T,>(cmd: string, params?: Record<string, unknown>, timeoutMs = 30_000) => {
          host.commands.push({ cmd, params });
          const late = new Promise((_, reject) => setTimeout(() => reject(new MusicHostError("no answer", "timeout")), timeoutMs));
          return (await Promise.race([(host.answers[cmd] ?? (async () => undefined))(), late])) as T;
        },
        send: () => {},
        onEvent: (cb) => { events.add(cb); return () => events.delete(cb); },
        onExit: (cb) => { exits.add(cb); return () => exits.delete(cb); },
        stop: async () => { host.stopped = true; },
        emit: (event) => { for (const cb of events) cb(event); },
        exit: (code) => { for (const cb of exits) cb({ code, signal: null }); },
      };
      hosts.push(host);
      setTimeout(() => host.emit({ event: "loaded" }), 10);
      return host;
    },
  };
});

const service = (extra: Partial<Parameters<typeof createMusicService>[0]> = {}) => createMusicService({
  hostExecutable: process.execPath,
  isPackaged: false,
  userDataDir: "/fake",
  appVersion: () => "1.0.0",
  tokens: { get: async () => ({ token: "dev", expiresAt: Number.MAX_SAFE_INTEGER, source: "local" }) } as Parameters<typeof createMusicService>[0]["tokens"],
  credentials: { get: async (key) => (key === MUSIC_USER_TOKEN_KEY ? "user" : null), set: async () => {}, delete: async () => {} },
  broadcast: (_state: MusicState) => {},
  fetchImpl: async () => { throw new TypeError("offline"); },
  ...extra,
});

/**
 * Apple with one library playlist of `total` songs. It answers as it sometimes
 * does: a page of 25 where 100 were asked for, and "not found" once.
 */
const appleWithPlaylist = (total: number): typeof fetch => {
  let hiccups = 1;
  return async (input) => {
    const url = new URL(String(input));
    if (!url.pathname.endsWith("/tracks")) return Response.json({ data: [] });
    const offset = Number(url.searchParams.get("offset"));
    if (offset === 300 && hiccups-- > 0) return new Response("", { status: 404 });
    const count = Math.min(offset === 200 ? 25 : Number(url.searchParams.get("limit")), total - offset);
    return Response.json({
      data: Array.from({ length: count }, (_, i) => ({
        id: `i.${offset + i}`, type: "library-songs", attributes: { name: `Song ${offset + i}`, artistName: `Artist ${(offset + i) % 40}`, playParams: { catalogId: String(offset + i) } },
      })),
      next: offset + count < total ? `${url.pathname}?offset=${offset + count}` : undefined,
      meta: { total },
    });
  };
};
const range = (length: number) => Array.from({ length }, (_, i) => String(i));

/** A service whose player plays the second of three songs at 0:40. */
const playingService = async (music = service()) => {
  const played = music.command({ type: "playItems", ids: QUEUE.ids, index: 1 });
  await vi.advanceTimersByTimeAsync(50);
  expect(await played).toEqual({ ok: true });
  hosts[0]!.emit({ event: "queueChanged" });
  await vi.advanceTimersByTimeAsync(5_000);
  return music;
};
const press = async (music: ReturnType<typeof service>, type: "play" | "pause", waitMs = 100) => {
  const result = music.command({ type });
  await vi.advanceTimersByTimeAsync(waitMs);
  return result;
};
const restored = (host: FakeHost | undefined) => host?.commands.find((c) => c.cmd === "playItems")?.params;

beforeEach(() => {
  vi.useFakeTimers();
  answers = { playItems: async () => PLAYING, snapshot: async () => QUEUE, pause: async () => PAUSED, resume: async () => PLAYING, configure: async () => ({ ready: true, state: "none", isPlaying: false }) };
});
afterEach(() => {
  vi.useRealTimers();
  hosts.length = 0;
});

it("a player that does not answer Pause is stopped, and Play continues in a new one", async () => {
  const music = await playingService();
  hosts[0]!.answers.pause = () => new Promise(() => {});
  expect(await press(music, "pause", 3_100)).toEqual({ ok: true });
  expect(hosts[0]!.stopped).toBe(true);
  expect((await music.getState()).playback.isPlaying).toBe(false);

  expect(await press(music, "play")).toEqual({ ok: true });
  expect(restored(hosts[1])).toMatchObject({ ids: QUEUE.ids, index: 1, play: false });
  await music.dispose();
});

it("a player that crashes keeps the queue, also when it cannot be put back at once", async () => {
  const music = await playingService();
  hosts[0]!.exit(5);
  answers.playItems = async () => { throw new MusicHostError("NETWORK_ERROR", "NETWORK_ERROR"); };
  expect((await press(music, "play")).ok).toBe(false);
  hosts[1]!.answers.playItems = async () => PAUSED;
  expect(await press(music, "play")).toEqual({ ok: true });
  // Five seconds were played after the song was reported at 0:40.
  expect(restored(hosts[1])).toMatchObject({ ids: QUEUE.ids, index: 1 });
  expect(restored(hosts[1])!.position).toBeCloseTo(45, 0);
  expect(hosts[1]!.commands.at(-1)!.cmd).toBe("resume");
  await music.dispose();
});

it("Pause while the player still starts cancels the play", async () => {
  const music = service();
  const played = music.command({ type: "playItems", ids: ["1"] });
  await vi.advanceTimersByTimeAsync(2);
  expect(await press(music, "pause")).toEqual({ ok: true });
  expect(await played).toEqual({ ok: true });
  expect(hosts[0]!.commands.map((c) => c.cmd)).not.toContain("playItems");
  await music.dispose();
});

it("a long playlist comes whole and in Apple's order, also when a page is short or missing at first", async () => {
  const music = service({ fetchImpl: appleWithPlaylist(1_234) });
  const read = (async () => {
    const ids: Array<string | null> = [];
    const pages = readPages((offset, limit) => music.tracks({ kind: "playlist", id: "p.1", library: true, offset, limit }), 0);
    for await (const { page } of pages) ids.push(...page.items.map((item) => item.catalogId));
    return ids;
  })();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await read).toEqual(range(1_234));
  await music.dispose();
});

it("shuffle mixes the whole playlist, not the part around the song that was picked", async () => {
  const music = service({ fetchImpl: appleWithPlaylist(1_234) });
  let queue = QUEUE;
  answers.snapshot = async () => queue;
  answers.arrange = async () => ({ moved: false });
  const played = music.command({
    type: "playItems", ids: range(100), index: 50, shuffle: true, source: { kind: "playlist", id: "p.1", library: true }, more: 100,
  });
  await vi.advanceTimersByTimeAsync(50);
  expect(await played).toEqual({ ok: true });
  queue = { ...QUEUE, ids: restored(hosts[0])!.ids as string[], index: 0 };
  await vi.advanceTimersByTimeAsync(5_000);
  const next = (hosts[0]!.commands.find((c) => c.cmd === "arrange")!.params!.ids as string[]).slice(1).map(Number);
  expect(new Set(next).size).toBe(next.length);
  // Of 1,234 songs about 240 of these 299 come from after the hundred that the page had read.
  expect(next.filter((id) => id >= 100).length).toBeGreaterThan(200);
  expect(next.filter((id) => id >= 1_000).length).toBeGreaterThan(20);
  await music.dispose();
});

it.each([false, true])("a long list plays to its end, each song once and without the ones taken out (shuffle %s)", (shuffle) => {
  const list = playedList({ songs: range(1_000).map((id) => ({ id, artist: `Artist ${Number(id) % 40}` })) });
  let queue = arrangeQueue(list, { ids: ["0"], index: 0 }, shuffle, []);
  expect(queue.ids.length).toBe(SONGS_AFTER + 1);
  ask(list, ["500", "999"], "removed");
  queue = { ...queue, ids: queue.ids.filter((id) => id !== "500" && id !== "999") };
  const heard = ["0"];
  while (queue.index + 1 < queue.ids.length) {
    queue = { ...queue, index: queue.index + 1 };
    heard.push(queue.ids[queue.index]!);
    if (queue.ids.length - queue.index <= 20) queue = extendQueue(list, queue, false, heard) ?? queue;
  }
  const all = range(1_000).filter((id) => id !== "500" && id !== "999");
  expect(shuffle ? [...heard].sort((a, b) => Number(a) - Number(b)) : heard).toEqual(all);
  if (shuffle) expect(heard).not.toEqual(all);
});

it("the queue is still there after a restart, and Disconnect deletes it from the disk", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "music-resume-"));
  const file = path.join(dir, "resume.json");
  const first = await playingService(service({ resume: createMusicResumeFile(file) }));
  await first.command({ type: "shuffle", on: true });
  first.saveResume();
  await first.dispose();

  const second = service({ resume: createMusicResumeFile(file) });
  expect((await second.getState()).playback).toMatchObject({ isPlaying: false, nowPlaying: { title: "Song 2" } });
  expect(await press(second, "play")).toEqual({ ok: true });
  expect(restored(hosts[1])).toMatchObject({ ids: QUEUE.ids, index: 1, play: false });
  // Shuffle is on, and the songs are not mixed another time.
  await vi.advanceTimersByTimeAsync(5_000);
  expect(hosts[1]!.commands.map((c) => c.cmd)).not.toContain("arrange");

  const gone = second.disconnect();
  await vi.advanceTimersByTimeAsync(5_000);
  await gone;
  expect(fs.existsSync(file)).toBe(false);
  await second.dispose();

  // A queue file that cannot be deleted does not keep the sign-in on the disk.
  fs.mkdirSync(path.join(file, "in the way"), { recursive: true });
  const deleted: string[] = [];
  const third = service({
    resume: createMusicResumeFile(file),
    credentials: { get: async () => "user", set: async () => {}, delete: async (key) => { deleted.push(key); } },
  });
  await third.disconnect();
  expect(deleted).toContain(MUSIC_USER_TOKEN_KEY);
  await third.dispose();
  fs.rmSync(dir, { recursive: true });
});

/** A player that does what it is told, and reports it. */
const talk = () => {
  const player = { playing: true, starts: 0 };
  const way = createMusicMakeWay({
    enabled: () => true,
    isPlaying: () => player.playing,
    pause: async () => { player.playing = false; way.playerChanged(); },
    play: async () => { player.playing = true; player.starts += 1; way.playerChanged(); },
  });
  return { player, way };
};
/** The music waits a moment before it goes on. */
const AFTER = 1_000;

it("music is quiet for all of a call and a dictation, and goes on once, after the last of them", async () => {
  const { player, way } = talk();
  way.hold("call:1", true);
  expect(player.playing).toBe(false);
  way.hold("dictation", true);
  way.hold("call:1", false);
  await vi.advanceTimersByTimeAsync(AFTER);
  expect(player.playing).toBe(false);
  way.hold("dictation", false);
  // The call moved to another window.
  await vi.advanceTimersByTimeAsync(100);
  way.hold("call:2", true);
  await vi.advanceTimersByTimeAsync(AFTER);
  expect(player.playing).toBe(false);
  way.hold("call:2", false);
  await vi.advanceTimersByTimeAsync(AFTER);
  expect(player).toEqual({ playing: true, starts: 1 });
});

it.each<[string, (all: ReturnType<typeof talk>) => void]>([
  ["it was paused before", ({ player }) => { player.playing = false; }],
  ["the person touched it, or the computer went to sleep", ({ way }) => { way.hold("call", true); way.playerUsed(); }],
  ["a browser tab plays by now", ({ way }) => { way.hold("call", true); way.otherSound(); }],
  ["the tab started just after the call", ({ way }) => { way.hold("call", true); way.hold("call", false); way.otherSound(); }],
])("music does not start by itself after a call when %s", async (_why, before) => {
  const all = talk();
  before(all);
  all.way.hold("call", true);
  all.way.hold("call", false);
  await vi.advanceTimersByTimeAsync(AFTER);
  expect(all.player).toEqual({ playing: false, starts: 0 });
});

it("music the person starts during a call plays on, also from a media key", () => {
  const { player, way } = talk();
  way.hold("call", true);
  // The player answers the key itself: only its report comes.
  player.playing = true;
  way.playerChanged();
  way.playerChanged();
  expect(player.playing).toBe(true);
});
