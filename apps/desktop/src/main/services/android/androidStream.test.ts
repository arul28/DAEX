import os from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createAndroidStreamHub, type AndroidStreamHub } from "./androidStream";
import type { ScrcpySessionHandlers } from "./scrcpyServer";
import type { ScrcpyVideoPacket } from "./scrcpyVideo";

// The scrcpy server process and adb are the wire this file stands in for: the
// test decides when a session's first packet comes, and reads what is sent.
const wire = vi.hoisted(() => ({ sessions: [] as Array<{ handlers: ScrcpySessionHandlers; sent: Buffer[] }> }));

vi.mock("./scrcpyServer", () => ({
  startScrcpySession: async (_options: unknown, handlers: ScrcpySessionHandlers) => {
    const session = { handlers, sent: [] as Buffer[] };
    wire.sessions.push(session);
    return {
      control: { send: async (messages: Buffer[]) => { session.sent.push(...messages); }, isOpen: () => true },
      stop: async () => { handlers.onEnd({ reason: "stopped", message: null, serverLog: [] }); },
    };
  },
}));
vi.mock("./adb", () => ({
  runAdb: async () => ({ stdout: Buffer.alloc(0), stderr: "", exitCode: 0 }),
  runAdbText: async () => "Physical size: 1080x2400\n",
}));

const SERIAL = "emulator-5554";
/** SPS and PPS of a 460x1024 picture, from scrcpy 5.0.1 on an API 34 phone. */
const CONFIG: ScrcpyVideoPacket = {
  kind: "packet",
  config: true,
  keyframe: false,
  ptsUs: null,
  data: Buffer.from("AAAAAWdCwCmNaB0CB75CAgICDwiEagAAAAFozgGoNcg=", "base64"),
};
const TOUCH_MESSAGE = 2;
/** The touch in the server's wire format: where, and the picture size that names. */
const touchesOf = (index: number) => wire.sessions[index]!.sent
  .filter((message) => message[0] === TOUCH_MESSAGE)
  .map((message) => ({
    x: message.readInt32BE(10),
    y: message.readInt32BE(14),
    picture: [message.readUInt16BE(18), message.readUInt16BE(20)],
  }));

describe("a touch after the video session restarted", () => {
  let release: (() => Promise<void>) | null = null;

  afterEach(async () => {
    await release?.();
    release = null;
    wire.sessions.length = 0;
  });

  // A new scrcpy server that gets a touch before its capture runs reads the
  // video position as device pixels: a tap at y 2000 came down at 0.43 of it.
  it.each<[string, (hub: AndroidStreamHub) => Promise<unknown>]>([
    ["a tap", (hub) => hub.sendTouch(SERIAL, { action: "down", x: 540, y: 1200 })],
    ["a gesture", async (hub) => (await hub.prepareTouch(SERIAL)).send({ action: "down", x: 540, y: 1200 })],
    ["the check that picks the stream or adb", async (hub) => {
      expect(await hub.touchReady(SERIAL)).toBe(true);
      expect(hub.sendLiveFingers(SERIAL, [{ action: "down", slot: 0, x: 0.5, y: 0.5 }])).toBe(true);
    }],
  ])("%s waits for the new session's first picture and names that picture's size", async (_name, touch) => {
    const hub = createAndroidStreamHub();
    release = hub.retain();
    const started = hub.startStream({ adbPath: "adb", serial: SERIAL, serverJarPath: os.devNull });
    await vi.waitFor(() => expect(wire.sessions).toHaveLength(1));
    wire.sessions[0]!.handlers.onPacket(CONFIG);
    await started;

    expect(await hub.recap(SERIAL, 1_000_000)).toBe(true);
    expect(wire.sessions).toHaveLength(2);
    let settled = false;
    const sent = touch(hub).finally(() => { settled = true; });
    // A live finger cannot wait: the stream refuses it, and the caller keeps it.
    expect(hub.sendLiveFingers(SERIAL, [{ action: "down", slot: 1, x: 0.5, y: 0.5 }])).toBe(false);
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    expect(wire.sessions.flatMap((_session, index) => touchesOf(index))).toEqual([]);

    wire.sessions[1]!.handlers.onPacket(CONFIG);
    await sent;
    expect(touchesOf(1)).toEqual([{ x: 230, y: 512, picture: [460, 1024] }]);
  });
});
