import { getEventListeners } from "node:events";
import net from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SocketJsonRpcClient } from "../../cli";
import { connectWhileServiceStarts } from "./connectWhileServiceStarts";

const SOCKET_PATH = "/tmp/daex-abort-test.sock";
const LONG_WAIT_MS = 10 * 60_000;

/** A caller that can leave, and whether anything still listens for it. */
function startCaller() {
  const controller = new AbortController();
  const left = new Error("The caller left.");
  return {
    signal: controller.signal,
    left,
    leave: () => controller.abort(left),
    listeners: () => getEventListeners(controller.signal, "abort").length,
  };
}

/** Every dial from here on gets the socket `dial` makes: the OS seam. */
function onDial(dial: () => net.Socket) {
  return vi.spyOn(net, "createConnection").mockImplementation(dial);
}

function connectForRelay(signal: AbortSignal, reportMissing = false) {
  return SocketJsonRpcClient.connect(SOCKET_PATH, LONG_WAIT_MS, "test endpoint", { connectWindowMs: LONG_WAIT_MS, signal, reportMissing });
}

// A relay whose caller left must stop at once: these waits run for up to 90 s.
describe("reaching a brain for a caller that leaves", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["the first contact still says so", true],
    ["a later one just stops", false],
  ])("ends a dial that got no answer, and closes its socket: %s", async (_label, reportMissing) => {
    const caller = startCaller();
    const stalled = new net.Socket();
    onDial(() => stalled);

    const connecting = connectForRelay(caller.signal, reportMissing);
    caller.leave();

    const failure = expect(connecting).rejects;
    await (reportMissing ? failure.toThrow("test endpoint had not answered yet") : failure.toBe(caller.left));
    expect(stalled.destroyed).toBe(true);
    expect(caller.listeners()).toBe(0);
  });

  it.each([
    ["the first contact still says there is no brain", true],
    ["a brain that is only starting is no failure to report", false],
  ])("does not dial again when it leaves between two dials: %s", async (_label, reportMissing) => {
    const caller = startCaller();
    const missing = Object.assign(new Error("connect ENOENT"), { code: "ENOENT" });
    const dials = onDial(() => {
      const socket = new net.Socket();
      // Closed: the refused dial is over, and the wait before the next one runs.
      socket.once("close", caller.leave);
      return socket.destroy(missing);
    });

    const outcome = reportMissing ? missing : caller.left;
    await expect(connectForRelay(caller.signal, reportMissing)).rejects.toBe(outcome);
    expect(dials).toHaveBeenCalledTimes(1);
    expect(caller.listeners()).toBe(0);

    // Once it has left, only the first contact still looks, once.
    await expect(connectForRelay(caller.signal, reportMissing)).rejects.toBe(outcome);
    expect(dials).toHaveBeenCalledTimes(reportMissing ? 2 : 1);
    expect(caller.listeners()).toBe(0);
  });

  it("ends the wait for a service that is starting, without one more dial", async () => {
    const caller = startCaller();
    const connect = vi.fn(async () => {
      setImmediate(caller.leave);
      throw new Error("connect ENOENT");
    });
    const wait = () => connectWhileServiceStarts({
      install: { starting: true, message: "starting" },
      socketPath: SOCKET_PATH,
      connect,
      signal: caller.signal,
      waitMs: LONG_WAIT_MS,
      pollMs: LONG_WAIT_MS,
    });

    await expect(wait()).rejects.toBe(caller.left);
    expect(caller.listeners()).toBe(0);
    await expect(wait()).rejects.toBe(caller.left);
    expect(connect).toHaveBeenCalledTimes(1);
  });
});
