import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import type { AppControlEventPayload, AppControlSession } from "../../../../desktop/src/shared/types/appControl";
import {
  SURFACE_CONTROL_GRANT_TTL_MS,
  SURFACE_CONTROL_TAKEN_CODE,
  SURFACE_STREAM_VIEWER_UNKNOWN_CODE,
  type SurfaceInputEvent,
} from "../../../../desktop/src/shared/types/surfaceStream";
import { LIVE_VIDEO_INPUT_BATCH_MAX } from "../../../../desktop/src/shared/types/liveVideoBridge";
import { encodeVideoRecord, VIDEO_RECORD_TYPE_ACCESS_UNIT, VIDEO_RECORD_TYPE_CONFIG } from "../../../../desktop/src/shared/types/videoRecords";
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
      const tabletPass = await service.ticket(TAB, { peerId: peer("project-1", "tablet") });
      const tablet = await attach(tabletPass);
      const unused = await service.ticket(TAB, { peerId: peer("project-1", "phone") });
      const command = (peerId: string | null, done: Promise<void> = Promise.resolve()) => service.runCommand(TAB, peerId, () => done);
      const take = (viewerId: string, device: string) =>
        service.grant(TAB, { viewerId, sessionId: null, renew: false, revoke: false }, peer("project-1", device));
      let land = () => {};
      const landing = () => new Promise<void>((resolve) => {
        land = resolve;
      });

      const press = { t: "ptr", p: "down", x: 0.5, y: 0.5 };

      // The desktop's last command still runs. What the phone does waits for it,
      // and is dropped when the tablet takes control before it could go out, even
      // when the phone has control again by then.
      const earlier = command("desktop:window-1", landing());
      await take(phonePass.viewerId, "phone");
      phone.send(press);
      const late = expect(command(peer("project-1", "phone"))).rejects.toMatchObject({ code: SURFACE_CONTROL_TAKEN_CODE });
      await take(tabletPass.viewerId, "tablet");
      await take(phonePass.viewerId, "phone");
      land();
      await Promise.all([earlier, late]);
      await settle();
      expect(reached).toEqual(["cancel"]);
      await service.grant(TAB, { viewerId: phonePass.viewerId, sessionId: null, renew: false, revoke: true }, peer("project-1", "phone"));

      // The tablet's last command was in before the phone took control: it lands
      // before the click that took control, and no later one gets in.
      reached.length = 0;
      const reload = command(peer("project-1", "tablet"), landing()).then(() => reached.push("reload"));
      await take(phonePass.viewerId, "phone");
      phone.send(press);
      await settle();
      for (const other of [peer("project-1", "tablet"), "desktop:window-1", null]) {
        await expect(command(other)).rejects.toMatchObject({ code: SURFACE_CONTROL_TAKEN_CODE });
      }
      expect(reached).toEqual([]);
      land();
      await reload;
      await settle();
      expect(reached).toEqual(["reload", "down"]);
      // The same phone, as another project's commands name it.
      await command(peer("project-2", "phone"));

      service.endDevices(["phone"]);
      phone.send(press);
      await settle();
      expect(reached).toEqual(["reload", "down", "cancel"]);
      expect(phone.closed).toEqual([4003]);
      expect(await attach(unused)).toMatchObject({ accepted: false, closed: [4401] });
      expect(tablet).toMatchObject({ accepted: true, closed: [] });
      await command(peer("project-1", "tablet"));

      // A command that still waits when its device is forgotten never runs.
      const last = command("desktop:window-1", landing());
      await take(tabletPass.viewerId, "tablet");
      const orphan = expect(command(peer("project-1", "tablet"))).rejects.toMatchObject({ code: SURFACE_CONTROL_TAKEN_CODE });
      service.endDevices(["tablet"]);
      land();
      await Promise.all([last, orphan]);
    } finally {
      service.dispose();
      desktop.closeAllConnections();
      desktop.close();
    }
  });
});

describe("which window of an app a press reaches", () => {
  it("is the one in the picture the viewer has, and none while the app moved to another", async () => {
    vi.useRealTimers();
    const pressed: string[] = [];
    const appWindow = async (name: string) => {
      const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
      await new Promise((resolve) => server.once("listening", resolve));
      server.on("connection", (socket) => socket.on("message", (data) => {
        const { id, method, params } = JSON.parse(String(data)) as { id: number; method: string; params: { type?: string; x?: number } };
        if (method === "Input.dispatchMouseEvent") pressed.push(`${name} ${params.type} ${params.x}`);
        socket.send(JSON.stringify({ id, result: method === "Runtime.evaluate" ? { result: { value: "visible" } } : {} }));
      }));
      return { server, endpoint: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/${name}` };
    };
    const [first, second] = [await appWindow("first"), await appWindow("second")];
    // Each window's video body, by the window it was opened for.
    const bodies = new Map<string, http.ServerResponse>();
    const desktop = http.createServer((request, response) => {
      response.writeHead(200).flushHeaders();
      bodies.set(decodeURIComponent(request.url!.slice(1)), response);
    });
    await new Promise<void>((resolve) => desktop.listen(0, "127.0.0.1", resolve));
    const describePicture = async (endpoint: string) => {
      await vi.waitFor(() => expect(bodies.has(endpoint)).toBe(true));
      const config = { codec: "avc1.42E01F", width: 200, height: 100, annexB: true, viewportWidth: 200, viewportHeight: 100 };
      bodies.get(endpoint)!.write(encodeVideoRecord(VIDEO_RECORD_TYPE_CONFIG, new TextEncoder().encode(JSON.stringify(config))));
    };
    const draw = (endpoint: string) =>
      bodies.get(endpoint)!.write(encodeVideoRecord(VIDEO_RECORD_TYPE_ACCESS_UNIT, Uint8Array.of(1), { keyframe: true }));
    const app = { id: "session-1", laneId: "lane-1", status: "connected", cdpEndpoint: first.endpoint };
    let say: (event: AppControlEventPayload) => void = () => {};
    const ok = async () => ({ ok: true });
    const LANE = { surface: "app-control", laneId: "lane-1" } as const;
    const service = createSurfaceStreamService({
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      appControl: {
        getStatus: async () => ({ sessions: [app] }),
        subscribeEvents: (listener: typeof say) => {
          say = listener;
          return () => {};
        },
      } as unknown as Parameters<typeof createSurfaceStreamService>[0]["appControl"],
      bridge: {
        open: async ({ source }: { source: { cdpUrl: string } }) => ({
          streamId: "stream", token: "token", url: `http://127.0.0.1:${(desktop.address() as AddressInfo).port}/${encodeURIComponent(source.cdpUrl)}`,
        }),
        keyframe: ok, rate: ok, close: ok, endInput: ok, dispose() {},
      } as unknown as Parameters<typeof createSurfaceStreamService>[0]["bridge"],
      desktopAttached: () => true,
      browserTabOpen: async () => true,
    });
    try {
      const pass = await service.ticket(LANE, { peerId: "phone" });
      let received = 0;
      let hear = (_data: string): void => {};
      await service.router.attach({
        send: (data: unknown) => {
          if (typeof data !== "string") received += 1;
        },
        close() {},
        on: (event: string, listener: (data: string) => void) => {
          if (event === "message") hear = listener;
        },
      } as unknown as Parameters<typeof service.router.attach>[0], pass);
      const send = (message: unknown) => hear(JSON.stringify(message));
      const click = (x: number) => {
        send({ t: "ptr", p: "down", x, y: 0.5 });
        send({ t: "ptr", p: "up", x, y: 0.5 });
      };
      await describePicture(first.endpoint);
      draw(first.endpoint);
      await vi.waitFor(() => expect(received).toBe(2));
      await service.grant(LANE, { viewerId: pass.viewerId, sessionId: "session-1", renew: false, revoke: false }, "phone");
      send({ t: "ptr", p: "down", x: 0.1, y: 0.5 });
      await vi.waitFor(() => expect(pressed).toEqual(["first mousePressed 20"]));

      // The app opens its second window while the button is down.
      app.cdpEndpoint = second.endpoint;
      say({ type: "session-updated", laneId: "lane-1", session: app as unknown as AppControlSession } as AppControlEventPayload);
      send({ t: "ptr", p: "up", x: 0.1, y: 0.5 });
      click(0.2);
      await describePicture(second.endpoint);
      await vi.waitFor(() => expect(received).toBe(3));
      // This viewer knows the size of the new window's picture, and has none yet.
      send({ t: "ack", n: 3 });
      click(0.3);
      draw(second.endpoint);
      await vi.waitFor(() => expect(received).toBe(4));
      // Sent, but this viewer has not said that it has it.
      click(0.35);
      send({ t: "ack", n: 4 });
      click(0.4);
      await vi.waitFor(() => expect(pressed.at(-1)).toBe("second mouseReleased 80"));
      // The held button came up in its own window, off the page, so nothing was clicked.
      expect(pressed.filter((entry) => entry.startsWith("first"))).toHaveLength(2);
      expect(pressed.filter((entry) => entry.startsWith("second"))).toEqual(["second mousePressed 80", "second mouseReleased 80"]);
    } finally {
      service.dispose();
      desktop.closeAllConnections();
      desktop.close();
      for (const { server } of [first, second]) {
        for (const client of server.clients) client.terminate();
        server.close();
      }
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
