import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openRevylInput } from "./cloudPhoneRevylInput";

class FakeSocket {
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {}
  send(raw: string) { this.sent.push(JSON.parse(raw) as Record<string, unknown>); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.(); }
  drop(code = 1006) { this.readyState = 3; this.onclose?.({ code }); }
  /** What the phone was told: the action, and the fields that matter. */
  said() {
    return this.sent.map(({ event_type: _type, action, action_id: _id, client_sent_at_ms: _at, ...fields }) => [action, fields]);
  }
}

function setup(url: string | null = "wss://worker.revyl.ai/a", points = { width: 400, height: 800 }) {
  const sockets: FakeSocket[] = [];
  const frames: Array<() => void> = [];
  const on = { onEnded: vi.fn(), onLinkRefused: vi.fn(), onUnreachable: vi.fn() };
  const input = openRevylInput({
    url,
    points,
    ...on,
    deps: {
      openSocket: (to) => {
        const socket = new FakeSocket(to);
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
      requestFrame: (run) => frames.push(run),
      cancelFrame: (id) => { frames[id - 1] = () => {}; },
    },
  });
  return { input, sockets, on, frame: () => frames.splice(0).forEach((run) => run()) };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("a person's input on a directly played phone", () => {
  it("speaks the viewer page's protocol: one numbered STREAM message for each step", () => {
    const { input, sockets } = setup();
    sockets[0]!.open();
    input.pointer("begin", 10.4, 20.6);
    vi.advanceTimersByTime(80);
    input.pointer("end", 11, 21);
    expect(sockets[0]!.sent[0]).toEqual({
      event_type: "STREAM", action: "MANUAL_TOUCH_DOWN", action_id: 1, client_sent_at_ms: expect.any(Number), x: 10, y: 21,
    });
    expect(sockets[0]!.sent[1]).toMatchObject({ action: "MANUAL_TOUCH_UP", action_id: 2, x: 11, y: 21, gesture: "tap", duration_ms: 80 });
  });

  it("sends only the last move of a frame, keeps points on the screen, and names drags and long presses", () => {
    const { input, sockets, frame } = setup();
    sockets[0]!.open();
    input.pointer("begin", 100, 100);
    input.pointer("move", 120, 100);
    input.pointer("move", 9_000, -50);
    frame();
    input.pointer("end", 9_000, -50);
    input.pointer("begin", 5, 5);
    vi.advanceTimersByTime(600);
    input.pointer("end", 5, 5);
    expect(sockets[0]!.said()).toEqual([
      ["MANUAL_TOUCH_DOWN", { x: 100, y: 100 }],
      ["MANUAL_TOUCH_MOVE", { x: 400, y: 0 }],
      ["MANUAL_TOUCH_UP", { x: 400, y: 0, gesture: "drag", duration_ms: 0 }],
      ["MANUAL_TOUCH_DOWN", { x: 5, y: 5 }],
      ["MANUAL_TOUCH_UP", { x: 5, y: 5, gesture: "long_press", duration_ms: 600 }],
    ]);
  });

  it("types at the last tap: the first key at once, the rest together, and keys by name after them", () => {
    const { input, sockets } = setup();
    sockets[0]!.open();
    input.key("x");
    expect(sockets[0]!.sent).toEqual([]);
    input.pointer("begin", 50, 60);
    input.pointer("end", 50, 60);
    sockets[0]!.sent = [];
    for (const key of ["h", "e", "y"]) expect(input.key(key)).toBe(true);
    expect(input.key("Backspace")).toBe(true);
    expect(input.key("Tab")).toBe(false);
    input.home();
    const at = { x: 50, y: 60, incremental: true, skip_tap: true, clear_first: false };
    expect(sockets[0]!.said()).toEqual([
      ["MANUAL_INPUT", { ...at, value: "h" }],
      ["MANUAL_INPUT", { ...at, value: "ey" }],
      ["MANUAL_KEY", { x: 50, y: 60, key: "BACKSPACE" }],
      ["MANUAL_GO_HOME", {}],
    ]);
  });

  it("turns a wheel into one finger that lifts at the edge and when the wheel stops", () => {
    const { input, sockets } = setup();
    sockets[0]!.open();
    input.scroll(200, 60, 0, 30);
    input.scroll(200, 60, 0, 30);
    vi.advanceTimersByTime(100);
    expect(sockets[0]!.said().map(([action]) => action)).toEqual([
      "MANUAL_TOUCH_DOWN", "MANUAL_TOUCH_MOVE", "MANUAL_TOUCH_MOVE", "MANUAL_TOUCH_UP", "MANUAL_TOUCH_DOWN", "MANUAL_TOUCH_UP",
    ]);
  });

  it("holds the first taps while it connects, but not stale ones", () => {
    for (const [waitMs, expected] of [[500, 2], [3_000, 0]] as const) {
      const { input, sockets } = setup();
      input.pointer("begin", 10, 10);
      input.pointer("end", 10, 10);
      vi.advanceTimersByTime(waitMs);
      sockets[0]!.open();
      expect(sockets[0]!.sent).toHaveLength(expected);
    }
  });

  it("drops what waited for a lost connection and lifts the finger it left down", () => {
    const { input, sockets } = setup();
    sockets[0]!.open();
    input.pointer("begin", 30, 40);
    sockets[0]!.drop();
    input.pointer("move", 90, 90);
    input.pointer("end", 90, 90);
    input.pointer("begin", 1, 1);
    input.pointer("end", 1, 1);
    vi.advanceTimersByTime(500);
    sockets[1]!.open();
    expect(sockets[1]!.said()).toEqual([["MANUAL_TOUCH_UP", { x: 30, y: 40, gesture: "drag", duration_ms: 0 }]]);
  });

  it.each([4404, 4410])("ends on close code %s, and starts again only with a new link", (code) => {
    const { input, sockets, on } = setup();
    sockets[0]!.open();
    sockets[0]!.drop(code);
    vi.advanceTimersByTime(60_000);
    expect(on.onEnded).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(1);
    input.updateLink("wss://worker.revyl.ai/a", { width: 400, height: 800 });
    expect(sockets).toHaveLength(1);
    input.restart();
    expect(sockets).toHaveLength(2);
    sockets[1]!.drop(4404);
    input.updateLink("wss://worker.revyl.ai/b", { width: 400, height: 800 });
    expect(sockets).toHaveLength(3);
  });

  it("asks for a new link when this one is refused, and dials the new one", () => {
    const { input, sockets, on } = setup();
    sockets[0]!.open();
    sockets[0]!.drop(1008);
    expect(on.onLinkRefused).toHaveBeenCalledTimes(1);
    input.updateLink("wss://worker.revyl.ai/b", { width: 800, height: 400 });
    expect(sockets[1]!.url).toBe("wss://worker.revyl.ai/b");
    sockets[1]!.open();
    input.pointer("begin", 700, 700);
    expect(sockets[1]!.said()).toEqual([["MANUAL_TOUCH_DOWN", { x: 700, y: 400 }]]);
  });

  it("never sends the end of a gesture whose start was lost with a socket that did not open", () => {
    const { input, sockets } = setup();
    input.pointer("begin", 100, 100);
    sockets[0]!.drop();
    vi.advanceTimersByTime(500);
    sockets[1]!.open();
    input.pointer("move", 120, 120);
    input.pointer("end", 120, 120);
    vi.advanceTimersByTime(100);
    expect(sockets[1]!.said()).toEqual([]);
  });

  it("keeps an open socket when a newer link comes", () => {
    const { input, sockets } = setup();
    sockets[0]!.open();
    input.updateLink("wss://worker.revyl.ai/b", { width: 400, height: 800 });
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.readyState).toBe(1);
  });

  it("says so when no socket ever opens, and never dials for a link that only watches", () => {
    const refused = setup();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      refused.sockets.at(-1)!.drop();
      vi.advanceTimersByTime(5_000);
    }
    expect(refused.on.onUnreachable).toHaveBeenCalledTimes(1);
    expect(refused.sockets).toHaveLength(4);
    const watching = setup(null);
    watching.input.pointer("begin", 1, 1);
    expect(watching.input.key("a")).toBe(false);
    expect(watching.sockets).toHaveLength(0);
  });
});
