import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startCopilotNative } from "./copilotNative";

const { spawn, remove, captureProblem } = vi.hoisted(() => ({
  spawn: vi.fn(),
  remove: vi.fn(),
  captureProblem: vi.fn(),
}));

vi.mock("../../native/nativeHelperPaths", () => ({ standaloneNativeHelperCandidates: () => [] }));
vi.mock("../../../../shared/sentry/capture", () => ({ captureProblem }));
vi.mock("node:child_process", () => ({ spawn }));
vi.mock("node:fs/promises", () => ({
  readFile: async () => Buffer.from("--copilot-brake-v1 --copilot-stage-v1"),
  rm: remove,
}));
vi.mock("node:fs", () => ({
  default: {
    mkdtempSync: () => "private-session-folder",
    writeFileSync: vi.fn(),
  },
}));

class Helper extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn();
  exitCode: number | null = null;
  signalCode: string | null = null;

  constructor(readonly pid: number | undefined, reply: (request: { type: string; id: string }) => object | undefined) {
    super();
    this.stdin.on("data", (chunk) => {
      const result = reply(JSON.parse(String(chunk)));
      if (result) this.stdout.write(JSON.stringify(result) + "\n");
    });
  }

  close() {
    this.exitCode = 0;
    this.emit("close", 0, null);
  }
}

function setup(options: { permissionDenied?: boolean; displaysFailed?: boolean; spawnFailed?: boolean } = {}) {
  const brake = new Helper(1001, () => ({
    type: "brake_ready", armable: !options.permissionDenied, reason: options.permissionDenied ? "input_monitoring_required" : undefined,
  }));
  const stage = new Helper(options.spawnFailed ? undefined : 1002, ({ type, id }) =>
    type === "displays" ? { type: "result", id, ok: !options.displaysFailed } : undefined);
  const handlers = { onEvent: vi.fn(), onLost: vi.fn() };
  spawn.mockReturnValueOnce(brake).mockImplementationOnce(() => {
    if (options.spawnFailed) queueMicrotask(() => stage.emit("error", new Error("spawn failed")));
    return stage;
  });
  return { brake, stage, handlers, start: () => startCopilotNative(handlers) };
}

beforeEach(() => {
  vi.useFakeTimers();
  spawn.mockReset();
  remove.mockReset().mockResolvedValue(undefined);
  captureProblem.mockReset();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

const locked = (code: string) => Object.assign(new Error("private-session-folder/latch"), { code });

describe("native screen control shutdown", () => {
  it("ends both inputs immediately and removes the shared latch only after both helpers close", async () => {
    const { start, brake, stage } = setup();
    const native = await start();
    const pending = native.ask({ type: "inspect" });
    native.dispose();
    native.dispose();
    expect(brake.stdin.writableEnded && stage.stdin.writableEnded).toBe(true);
    await expect(pending).resolves.toMatchObject({ ok: false, code: "not_started" });
    brake.close();
    await vi.advanceTimersByTimeAsync(1_499);
    expect(stage.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(stage.kill).toHaveBeenCalledWith("SIGKILL");
    expect(brake.kill).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    stage.close();
    await vi.runAllTimersAsync();
    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith(native.folder, expect.objectContaining({ recursive: true, force: true }));
  });

  it("notifies the host when a helper is lost and retries transient Windows locks after its sibling closes", async () => {
    remove.mockRejectedValueOnce(locked("EPERM")).mockRejectedValueOnce(locked("EBUSY"));
    const { start, stage, brake, handlers } = setup();
    await start();
    stage.close();
    expect(handlers.onLost).toHaveBeenCalledTimes(1);
    expect(brake.stdin.writableEnded).toBe(true);
    expect(remove).not.toHaveBeenCalled();
    brake.close();
    await vi.runAllTimersAsync();
    expect(remove).toHaveBeenCalledTimes(3);
    expect(handlers.onLost).toHaveBeenCalledTimes(1);
    expect(captureProblem).not.toHaveBeenCalled();
  });

  it("keeps the latch until a delayed helper finally closes after the shutdown deadline", async () => {
    const { start, brake, stage } = setup();
    const native = await start();
    native.dispose();
    brake.close();
    await vi.runAllTimersAsync();
    expect(captureProblem).toHaveBeenCalledTimes(1);
    expect(remove).not.toHaveBeenCalled();
    stage.close();
    await vi.runAllTimersAsync();
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it("handles a failed spawn without waiting for a nonexistent process", async () => {
    const { start, brake, stage, handlers } = setup({ spawnFailed: true });
    await expect(start()).rejects.toMatchObject({ code: "copilot_native_failed" });
    expect(handlers.onLost).toHaveBeenCalledTimes(1);
    expect(brake.stdin.writableEnded).toBe(true);
    brake.close();
    await vi.runAllTimersAsync();
    expect(stage.kill).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledTimes(1);
    expect(captureProblem).not.toHaveBeenCalled();
  });

  it.each([
    { options: { permissionDenied: true }, code: "copilot_permission_needed" },
    { options: { displaysFailed: true }, code: "copilot_native_failed" },
  ])("preserves the startup failure $code", async ({ options, code }) => {
    const { start, brake, stage } = setup(options);
    await expect(start()).rejects.toMatchObject({ code });
    expect(brake.stdin.writableEnded && stage.stdin.writableEnded).toBe(true);
    brake.close();
    stage.close();
    await vi.runAllTimersAsync();
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it("cleans up a partial launch without masking the spawn failure", async () => {
    const { start, brake } = setup();
    const error = new Error("spawn failed");
    spawn.mockReset().mockReturnValueOnce(brake).mockImplementationOnce(() => { throw error; });
    await expect(start()).rejects.toBe(error);
    expect(brake.stdin.writableEnded).toBe(true);
    expect(remove).not.toHaveBeenCalled();
    brake.close();
    await vi.runAllTimersAsync();
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it("bounds retries and reports permanent contention once without including paths", async () => {
    remove.mockRejectedValue(locked("EPERM"));
    const { start, brake, stage } = setup();
    const native = await start();
    native.dispose();
    brake.close();
    stage.close();
    await vi.runAllTimersAsync();
    expect(remove.mock.calls.length).toBeGreaterThan(1);
    expect(remove.mock.calls.length).toBeLessThanOrEqual(10);
    expect(captureProblem).toHaveBeenCalledTimes(1);
    expect(captureProblem.mock.calls[0][1]).toMatchObject({ level: "warning", handled: true, tags: { code: "EPERM" } });
    expect(JSON.stringify(captureProblem.mock.calls)).not.toContain(native.folder);
  });
});
