import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SURFACE_CONTROL_GRANT_TTL_MS,
  SURFACE_CONTROL_TAKEN_CODE,
  SURFACE_STREAM_VIEWER_UNKNOWN_CODE,
  type SurfaceInputEvent,
} from "../../../../desktop/src/shared/types/surfaceStream";
import { createSurfaceFeed } from "./surfaceFeed";
import { createSurfaceLiveInput } from "./surfaceLiveInput";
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
    const state = { target: "session-1", ended: [] as string[], page: null as Promise<void> | null };
    const live = createSurfaceLiveInput({
      now: () => Date.now(),
      targetHolds: (_key, target) => target === state.target,
      send: async (_key, target, events) => {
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
      setBitrate: () => true,
      close: () => {
        video.closed = true;
      },
      record: (byte: number) => handlers?.onRecord({ type: 2, keyframe: true, bytes: Uint8Array.of(byte) }),
      fail: () => handlers?.onEnd(new Error("late")),
    };
    return video;
  }

  it("keeps its reader through a new capture, and ignores what an old one still says", async () => {
    const [first, second, late] = [capture(), capture(), capture()];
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
    openNext(second);
    await settle();
    first.record(9);
    first.fail();
    second.record(2);
    await settle();
    expect(seen).toEqual([1, 2]);
    expect(open).toHaveBeenCalledTimes(1);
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
});
