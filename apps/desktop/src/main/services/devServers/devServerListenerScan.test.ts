import { execFile } from "node:child_process";
import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileOffThread, type OffThreadExecResult } from "../shared/offThreadSpawn";
import { listeningPidsOnPort, scanListeningProcesses, type ProcessLocation } from "./devServerListenerScan";

vi.mock("node:child_process", () => ({ execFile: vi.fn() }));
vi.mock("../shared/offThreadSpawn", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../shared/offThreadSpawn")>();
  return { ...actual, execFileOffThread: vi.fn() };
});

type ExecCallback = (error: (Error & { code?: number | string }) | null, stdout: string) => void;

describe("scanListeningProcesses on Linux off-thread lsof", () => {
  let platformSpy: { mockRestore(): void };
  let readFileSpy: { mockRestore(): void; mockResolvedValueOnce(value: string): unknown };

  beforeEach(() => {
    platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    readFileSpy = vi.spyOn(fs.promises, "readFile").mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" })) as unknown as typeof readFileSpy;
    vi.mocked(execFile).mockReset();
    vi.mocked(execFileOffThread).mockReset();
    delete process.env.ADE_DISABLE_OFF_THREAD_SPAWN;
  });

  afterEach(() => {
    platformSpy.mockRestore();
    readFileSpy.mockRestore();
    delete process.env.ADE_DISABLE_OFF_THREAD_SPAWN;
  });

  it("routes Linux listener and cwd lsof scans off-thread, preserves limits, and reuses cached locations", async () => {
    const offThread = vi.mocked(execFileOffThread);
    offThread
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: "p101\ncnode\nn127.0.0.1:3000\np202\ncvite\nn*:5173\n",
        stderr: "",
        error: null,
      })
      .mockResolvedValueOnce({
        exitCode: 1,
        stdout: "p202\nn/srv/lane-two\n",
        stderr: "lsof: WARNING: stat error",
        error: null,
      });
    readFileSpy.mockResolvedValueOnce("PATH=/usr/bin\0ADE_CHAT_SESSION_ID=chat-202\0");

    const knownLocations = new Map<number, ProcessLocation>([
      [101, { cwd: "/srv/lane-one", commandLine: null, chatSessionId: "chat-101" }],
    ]);
    const result = await scanListeningProcesses({ platform: "linux", knownLocations });

    expect(vi.mocked(execFile)).not.toHaveBeenCalled();
    expect(offThread).toHaveBeenCalledTimes(2);
    expect(offThread).toHaveBeenNthCalledWith(1, "lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pcn"], {
      timeoutMs: 4_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    expect(offThread).toHaveBeenNthCalledWith(2, "lsof", ["-a", "-d", "cwd", "-F", "pn", "-p", "202"], {
      timeoutMs: 4_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    expect(result).not.toBeNull();
    expect(result!.sockets).toEqual([
      { pid: 101, port: 3000, command: "node" },
      { pid: 202, port: 5173, command: "vite" },
    ]);
    expect(result!.locations.get(101)).toEqual({ cwd: "/srv/lane-one", commandLine: null, chatSessionId: "chat-101" });
    expect(result!.locations.get(202)).toEqual({ cwd: "/srv/lane-two", commandLine: null, chatSessionId: "chat-202" });
  });

  it("keeps usable stdout on ordinary nonzero exit 1", async () => {
    vi.mocked(execFileOffThread).mockResolvedValueOnce({
      exitCode: 1,
      stdout: "p303\ncnode\nn*:4000\n",
      stderr: "lsof: permission denied",
      error: null,
    });
    const knownLocations = new Map<number, ProcessLocation>([
      [303, { cwd: "/srv/lane-three", commandLine: null, chatSessionId: null }],
    ]);

    const result = await scanListeningProcesses({ platform: "linux", knownLocations });

    expect(result?.sockets).toEqual([{ pid: 303, port: 4000, command: "node" }]);
    expect(vi.mocked(execFile)).not.toHaveBeenCalled();
  });

  it.each<{ label: string; outcome: OffThreadExecResult<string> }>([
    { label: "empty exit 1", outcome: { exitCode: 1, stdout: "", stderr: "", error: null } },
    {
      label: "timeout with partial stdout",
      outcome: { exitCode: null, stdout: "p101\ncnode\nn*:3000\n", stderr: "", error: new Error("lsof timed out"), timedOut: true },
    },
    {
      label: "maxBuffer overflow with partial stdout",
      outcome: { exitCode: null, stdout: "p101\ncnode\nn*:3000\n", stderr: "", error: new Error("lsof output exceeded maxBuffer") },
    },
    {
      label: "signal exit with partial stdout",
      outcome: { exitCode: null, stdout: "p101\ncnode\nn*:3000\n", stderr: "", error: null },
    },
    {
      label: "missing lsof executable",
      outcome: { exitCode: null, stdout: "", stderr: "", error: Object.assign(new Error("spawn lsof ENOENT"), { code: "ENOENT" }) },
    },
  ])("returns null without direct retry on $label", async ({ outcome }) => {
    vi.mocked(execFileOffThread).mockResolvedValueOnce(outcome);

    const result = await scanListeningProcesses({ platform: "linux" });

    expect(result).toBeNull();
    expect(vi.mocked(execFileOffThread)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(execFile)).not.toHaveBeenCalled();
  });

  it("drops truncated cwd output on timeout while keeping cached locations and sockets", async () => {
    vi.mocked(execFileOffThread)
      .mockResolvedValueOnce({ exitCode: 0, stdout: "p101\ncnode\nn*:3000\np202\ncnode\nn*:3001\n", stderr: "", error: null })
      .mockResolvedValueOnce({ exitCode: null, stdout: "p202\nn/srv/truncated\n", stderr: "", error: new Error("lsof timed out"), timedOut: true });
    const knownLocations = new Map<number, ProcessLocation>([
      [101, { cwd: "/srv/cached", commandLine: null, chatSessionId: null }],
    ]);

    const result = await scanListeningProcesses({ platform: "linux", knownLocations });

    expect(result?.sockets).toHaveLength(2);
    expect(result?.locations.get(101)?.cwd).toBe("/srv/cached");
    expect(result?.locations.has(202)).toBe(false);
    expect(vi.mocked(execFile)).not.toHaveBeenCalled();
  });

  it("honors ADE_DISABLE_OFF_THREAD_SPAWN=1 and leaves listeningPidsOnPort direct with numeric exit 1", async () => {
    process.env.ADE_DISABLE_OFF_THREAD_SPAWN = "1";
    vi.mocked(execFile).mockImplementationOnce(((_cmd: string, _args: string[], _opts: unknown, cb: ExecCallback) => {
      queueMicrotask(() => cb(null, "p404\ncnode\nn*:8080\n"));
    }) as never);
    const knownLocations = new Map<number, ProcessLocation>([
      [404, { cwd: "/srv/direct", commandLine: null, chatSessionId: null }],
    ]);

    const scanned = await scanListeningProcesses({ platform: "linux", knownLocations });

    expect(scanned?.sockets).toEqual([{ pid: 404, port: 8080, command: "node" }]);
    expect(vi.mocked(execFileOffThread)).not.toHaveBeenCalled();

    // Even with off-thread enabled on Linux, listeningPidsOnPort stays direct so exit code 1 means empty [].
    delete process.env.ADE_DISABLE_OFF_THREAD_SPAWN;
    vi.mocked(execFile).mockImplementationOnce(((_cmd: string, _args: string[], _opts: unknown, cb: ExecCallback) => {
      queueMicrotask(() => cb(Object.assign(new Error("exit 1"), { code: 1 }), ""));
    }) as never);

    expect(await listeningPidsOnPort(8080, "linux")).toEqual([]);
    expect(vi.mocked(execFileOffThread)).not.toHaveBeenCalled();
  });
});
