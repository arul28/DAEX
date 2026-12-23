import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SURFACE_CONTROL_GRANT_TTL_MS,
  SURFACE_CONTROL_TAKEN_CODE,
  SURFACE_STREAM_VIEWER_UNKNOWN_CODE,
  type SurfaceInputEvent,
} from "../../../../desktop/src/shared/types/surfaceStream";
import { LIVE_VIDEO_INPUT_BATCH_MAX } from "../../../../desktop/src/shared/types/liveVideoBridge";
import { VIDEO_RECORD_TYPE_ACCESS_UNIT, VIDEO_RECORD_TYPE_CONFIG } from "../../../../desktop/src/shared/types/videoRecords";
import { createSurfaceFeed } from "./surfaceFeed";
import { createSurfaceLiveInput } from "./surfaceLiveInput";
import { createSurfaceStreamService } from "./surfaceStreamService";
import type { SurfaceVideo } from "./surfaceVideo";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const settle = () => vi.advanceTimersByTimeAsync(0);

describe("live input on a surface's stream socket", () => {
  const KEY = "app-control:lane-1";
  const down = { t: "ptr", p: "down", x: 0.5, y: 0.5, b: "left" };
  const move = (x: number) => ({ t: "ptr", p: "move", x, y: 0.5 });
  const up = { t: "ptr", p: "up", x: 0.5, y: 0.5, b: "left" };

  function surface() {
    const sent: Array<{ target: string; event: SurfaceInputEvent }> = [];
    const state = { target: "session-1", ended: [] as string[], page: null as Promise<void> | null, largestBatch: 0 };
    const live = createSurfaceLiveInput({
      now: () => Date.now(),
      targetHolds: (_key, target) => target === state.target,
      send: async (_key, target, events) => {
        state.largestBatch = Math.max(state.largestBatch, events.length);
        for (const event of events) sent.push({ target, event });
        await state.page;
      },
      controlEnded: (_key, target) => state.ended.push(target),
      warn: () => {},
    });
    const open = (viewerId: string, peerId: string) => {
      const notes: string[] = [];
      live.register({ viewerId, key: KEY, peerId });
      live.attached(viewerId, (note) => notes.push(note.state));
      return {
        notes,
        send: (message: Record<string, unknown>) => live.onMessage(viewerId, message),
        grant: (options: { renew?: boolean; peerId?: string } = {}) => live.grant({
          viewerId, key: KEY, target: "session-1", peerId: options.peerId ?? peerId, renew: options.renew === true,
        }),
      };
    };
    const phases = () => sent.map(({ event }) => (event.t === "ptr" ? event.p : event.t));
    return { live, state, sent, open, phases };
  }

  it("takes nothing from a socket without a grant, or a grant asked for by another device", async () => {
    const { sent, open } = surface();
    const phone = open("viewer-1", "phone");
    phone.send(down);
    expect(() => phone.grant({ peerId: "someone-else" })).toThrow(expect.objectContaining({ code: SURFACE_STREAM_VIEWER_UNKNOWN_CODE }));
    phone.send({ t: "text", s: "hello" });
    await settle();
    expect(sent).toEqual([]);
  });

  it("lifts a held button when the viewer hides, disconnects, loses its grant, or the app changes", async () => {
    const endings: Record<string, (s: ReturnType<typeof surface>) => void | Promise<unknown>> = {
      hidden: ({ live }) => live.release("viewer-1"),
      disconnected: ({ live }) => live.forget("viewer-1"),
      revoked: ({ live }) => void live.revoke({ viewerId: "viewer-1", key: KEY, peerId: "phone" }),
      expired: () => vi.advanceTimersByTimeAsync(SURFACE_CONTROL_GRANT_TTL_MS + 1),
      "another app": ({ live, state }) => {
        state.target = "session-2";
        live.targetChanged(KEY);
      },
    };
    for (const [name, endIt] of Object.entries(endings)) {
      const subject = surface();
      const phone = subject.open("viewer-1", "phone");
      phone.grant();
      phone.send(down);
      await settle();
      await endIt(subject);
      await settle();
      expect(subject.phases(), name).toEqual(["down", "cancel"]);
      // Always the app that was pressed, never the one that replaced it.
      expect(subject.sent.at(-1)?.target, name).toBe("session-1");
      if (name === "hidden") continue;
      phone.send(down);
      await settle();
      expect(subject.phases(), name).toEqual(["down", "cancel"]);
      expect(subject.state.ended, name).toEqual(["session-1"]);
    }
  });

  it("gives control to the newest device, and a renewal never takes it back", async () => {
    const { open, phases } = surface();
    const phone = open("viewer-1", "phone");
    const desktop = open("viewer-2", "desktop");
    phone.grant();
    phone.send(down);
    await settle();
    desktop.grant();
    await settle();
    expect(phone.notes).toEqual(["taken"]);
    expect(phases()).toEqual(["down", "cancel"]);

    expect(() => phone.grant({ renew: true })).toThrow(expect.objectContaining({ code: SURFACE_CONTROL_TAKEN_CODE }));
    // The same phone on a new socket still finds the desktop in control.
    const reconnected = open("viewer-3", "phone");
    expect(() => reconnected.grant({ renew: true })).toThrow(expect.objectContaining({ code: SURFACE_CONTROL_TAKEN_CODE }));
    phone.send(down);
    desktop.send(move(0.2));
    await settle();
    expect(phases()).toEqual(["down", "cancel", "move"]);
  });

  it("folds movement while a page is busy, and never drops the release", async () => {
    const { state, sent, open, phases } = surface();
    const phone = open("viewer-1", "phone");
    phone.grant();
    let answer = () => {};
    state.page = new Promise((resolve) => {
      answer = resolve;
    });
    phone.send(down);
    await settle();
    // Far more than a viewer may send at once, so the last ones are over its limit.
    for (let index = 0; index < 2_000; index += 1) phone.send(move(index / 2_000));
    phone.send(up);
    await settle();
    expect(phases()).toEqual(["down"]);
    state.page = null;
    answer();
    await settle();
    expect(phases()).toEqual(["down", "move", "up"]);
    const last = sent[1]?.event;
    expect(last?.t === "ptr" && "x" in last ? last.x : 1).toBeLessThan(0.3);

    // A full queue of keys, which cannot be folded: the release still goes out,
    // in batches the desktop takes.
    await vi.advanceTimersByTimeAsync(5_000);
    state.page = new Promise((resolve) => {
      answer = resolve;
    });
    phone.send(down);
    await settle();
    for (let index = 0; index < LIVE_VIDEO_INPUT_BATCH_MAX; index += 1) phone.send({ t: "key", k: "a" });
    phone.send(up);
    state.page = null;
    answer();
    await settle();
    expect(phases().at(-1)).toBe("up");
    expect(state.largestBatch).toBe(LIVE_VIDEO_INPUT_BATCH_MAX);
  });
});

describe("which devices reach a surface", () => {
  it("keeps the input commands of other devices out, and ends every view of a forgotten one", async () => {
    const TAB = { surface: "browser", tabId: "tab-1" } as const;
    const peer = (scope: string, device: string) => JSON.stringify([scope, device, "account-1"]);
    // The desktop's video body: open, and still.
    const desktop = http.createServer((_request, response) => response.writeHead(200).flushHeaders());
    await new Promise<void>((resolve) => desktop.listen(0, "127.0.0.1", resolve));
    const reached: string[] = [];
    const ok = async () => ({ ok: true });
    const service = createSurfaceStreamService({
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      appControl: null,
      bridge: {
        open: async () => ({ streamId: "stream-1", token: "token", url: `http://127.0.0.1:${(desktop.address() as AddressInfo).port}/` }),
        input: async (_tabId: string, events: readonly SurfaceInputEvent[]) => {
          reached.push(...events.map((event) => (event.t === "ptr" ? event.p : event.t)));
          return { ok: true };
        },
        keyframe: ok, rate: ok, close: ok, endInput: ok, dispose() {},
      } as unknown as Parameters<typeof createSurfaceStreamService>[0]["bridge"],
      desktopAttached: () => true,
      browserTabOpen: async () => true,
    });
    const attach = async (pass: { ticket: string; token: string }) => {
      const listeners: Array<(data: string) => void> = [];
      const closed: number[] = [];
      const accepted = await service.router.attach({
        send() {},
        close: (code: number) => closed.push(code),
        on: (event: string, listener: (data: string) => void) => {
          if (event === "message") listeners.push(listener);
        },
      } as unknown as Parameters<typeof service.router.attach>[0], pass);
      return { accepted, closed, send: (message: unknown) => listeners.forEach((listener) => listener(JSON.stringify(message))) };
    };
    try {
      const phonePass = await service.ticket(TAB, { peerId: peer("project-1", "phone") });
      const phone = await attach(phonePass);
      const tablet = await attach(await service.ticket(TAB, { peerId: peer("project-1", "tablet") }));
      const unused = await service.ticket(TAB, { peerId: peer("project-1", "phone") });
      const command = (peerId: string | null, done: Promise<void> = Promise.resolve()) => service.runCommand(TAB, peerId, () => done);

      // The tablet's last command was in before the phone took control: it
      // lands before the phone hears that it has it, and no later one gets in.
      const order: string[] = [];
      let land = () => {};
      const reload = command(peer("project-1", "tablet"), new Promise((resolve) => {
        land = resolve;
      })).then(() => order.push("reload"));
      const granted = service.grant(TAB, { viewerId: phonePass.viewerId, sessionId: null, renew: false, revoke: false }, peer("project-1", "phone"))
        .then(() => order.push("granted"));
      await settle();
      for (const other of [peer("project-1", "tablet"), "desktop:window-1", null]) {
        await expect(command(other)).rejects.toMatchObject({ code: SURFACE_CONTROL_TAKEN_CODE });
      }
      expect(order).toEqual([]);
      land();
      await Promise.all([reload, granted]);
      expect(order).toEqual(["reload", "granted"]);
      // The same phone, as another project's commands name it.
      await command(peer("project-2", "phone"));

      const press = { t: "ptr", p: "down", x: 0.5, y: 0.5 };
      phone.send(press);
      await settle();
      service.endDevices(["phone"]);
      phone.send(press);
      await settle();
      expect(reached).toEqual(["down", "cancel"]);
      expect(phone.closed).toEqual([4003]);
      expect(await attach(unused)).toMatchObject({ accepted: false, closed: [4401] });
      expect(tablet).toMatchObject({ accepted: true, closed: [] });
      await command(peer("project-1", "tablet"));
    } finally {
      service.dispose();
      desktop.closeAllConnections();
      desktop.close();
    }
  });
});

describe("a surface's video across captures", () => {
  function capture() {
    let handlers: Parameters<SurfaceVideo["start"]>[0] | null = null;
    const video = {
      codec: "h264" as const,
      closed: false,
      start: (next: Parameters<SurfaceVideo["start"]>[0]) => {
        handlers = next;
      },
      requestKeyframe: () => {},
      setDemand: () => {},
      close: () => {
        video.closed = true;
      },
      record: (byte: number) => handlers?.onRecord({ type: VIDEO_RECORD_TYPE_ACCESS_UNIT, keyframe: true, bytes: Uint8Array.of(byte) }),
      config: (byte: number) => handlers?.onRecord({ type: VIDEO_RECORD_TYPE_CONFIG, keyframe: false, bytes: Uint8Array.of(byte) }),
      fail: () => handlers?.onEnd(new Error("late")),
    };
    return video;
  }

  it("keeps its reader through a new capture, and ignores what an old one still says", async () => {
    const [first, stale, second, late] = [capture(), capture(), capture(), capture()];
    let openNext: (video: SurfaceVideo) => void = () => {};
    const open = vi.fn(async () => await new Promise<SurfaceVideo>((resolve) => {
      openNext = resolve;
    }));
    const seen: number[] = [];
    const ended = vi.fn();
    const feed = createSurfaceFeed({
      key: "browser:tab-1", video: first, open, stillPicture: async () => null, onClosed: () => {}, now: () => Date.now(), debug: () => {},
    });
    feed.onData((chunk) => seen.push(chunk[0]!));
    feed.onEnd(ended);
    first.record(1);

    feed.retarget();
    await settle();
    // The app moved again before that window's capture opened.
    feed.retarget();
    openNext(stale);
    await settle();
    expect(stale.closed).toBe(true);
    openNext(second);
    await settle();
    first.record(9);
    first.fail();
    second.record(2);
    await settle();
    expect(seen).toEqual([1, 2]);
    expect(open).toHaveBeenCalledTimes(2);
    expect(first.closed).toBe(true);

    // Closed while another capture was opening: that capture must not run on.
    feed.retarget();
    await settle();
    feed.close();
    openNext(late);
    await settle();
    expect(late.closed).toBe(true);
    expect(ended).not.toHaveBeenCalled();
  });

  it("shows a still for a window that draws nothing, and never in place of its video", async () => {
    const still = [
      { type: VIDEO_RECORD_TYPE_CONFIG, keyframe: false, bytes: Uint8Array.of(20) },
      { type: VIDEO_RECORD_TYPE_ACCESS_UNIT, keyframe: true, bytes: Uint8Array.of(21) },
    ];
    for (const drawsFirst of [true, false]) {
      const video = capture();
      const seen: number[] = [];
      let answer = () => {};
      const feed = createSurfaceFeed({
        key: "app-control:lane-1",
        video,
        open: async () => capture(),
        stillPicture: () => new Promise((resolve) => {
          answer = () => resolve(still);
        }),
        onClosed: () => {},
        now: () => Date.now(),
        debug: () => {},
      });
      feed.onData((chunk) => seen.push(chunk[0]!));
      feed.onEnd(() => {});
      video.config(1);
      await vi.advanceTimersByTimeAsync(5_000);
      if (drawsFirst) video.record(2);
      answer();
      await settle();
      if (!drawsFirst) video.record(2);
      // The encoder says its config once, so the feed says it again after a still.
      expect(seen).toEqual(drawsFirst ? [1, 2] : [1, 20, 21, 1, 2]);
      feed.close();
    }
  });
});
