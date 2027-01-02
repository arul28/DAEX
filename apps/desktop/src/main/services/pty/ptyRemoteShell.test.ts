import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { IPty } from "node-pty";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { windowsCommandLineOverLimitMessage } from "../shared/processExecution";
import { createPtyService, remoteRunOnceShellLaunch } from "./ptyService";

type FakePty = IPty & { _emitter: EventEmitter };

function createFakePty(): FakePty {
  const emitter = new EventEmitter();
  return {
    pid: 4242,
    cols: 80,
    rows: 24,
    process: "shell",
    handleFlowControl: false,
    onData: (cb: (data: string) => void) => {
      emitter.on("data", cb);
      return { dispose: () => { emitter.off("data", cb); } };
    },
    onExit: (cb: (event: { exitCode: number; signal?: number }) => void) => {
      emitter.on("exit", cb);
      return { dispose: () => { emitter.off("exit", cb); } };
    },
    write: vi.fn(),
    resize: vi.fn(),
    clear: vi.fn(),
    kill: vi.fn(() => { emitter.emit("exit", { exitCode: 0 }); }),
    pause: vi.fn(),
    resume: vi.fn(),
    _emitter: emitter,
  } as unknown as FakePty;
}

describe("remote shell readTerminal monotonic cursors & Windows .ps1 staging", () => {
  let rootDir = "";

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-pty-remote-shell-"));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  function createHarness() {
    const projectRoot = path.join(rootDir, "repo");
    const transcriptsDir = path.join(rootDir, "transcripts");
    fs.mkdirSync(projectRoot, { recursive: true });
    fs.mkdirSync(transcriptsDir, { recursive: true });
    const sessionStore = new Map<string, Record<string, unknown>>();
    const createdPtys: FakePty[] = [];
    const spawnCalls: Array<{ file: string; args: string[] }> = [];
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const sessionService = {
      create: vi.fn((args: Record<string, unknown>) => {
        sessionStore.set(String(args.sessionId), {
          ...args,
          id: args.sessionId,
          status: "running",
          endedAt: null,
          exitCode: null,
          laneName: "Main",
        });
      }),
      end: vi.fn((args: { sessionId: string; status: string; exitCode: number | null; endedAt: string }) => {
        const row = sessionStore.get(args.sessionId);
        if (row) {
          row.status = args.status;
          row.exitCode = args.exitCode;
          row.endedAt = args.endedAt;
          row.ptyId = null;
        }
      }),
      get: vi.fn((id: string) => sessionStore.get(id) ?? null),
      list: vi.fn(() => Array.from(sessionStore.values())),
      updateMeta: vi.fn(),
      reattach: vi.fn(),
      setHeadShaStart: vi.fn(),
      setLastOutputPreview: vi.fn(),
      clearAttentionRequest: vi.fn(),
      setAttentionRequest: vi.fn(),
      touchActivity: vi.fn(),
      setSessionActivity: vi.fn(() => true),
      agentShells: { start: vi.fn(), stop: vi.fn(), sweepQuietly: vi.fn(), markAgentRelaunched: vi.fn(), markWatchedCommand: vi.fn(), markAgentLaunched: vi.fn() },
      readTranscriptTail: vi.fn(async (_transcriptPath: string, _maxBytes: number) => ""),
    };
    const laneService = {
      get: vi.fn(() => ({ id: "lane-1", name: "Main", worktreePath: projectRoot, laneType: "primary" })),
      getLaneBaseAndBranch: vi.fn(() => ({
        id: "lane-1",
        name: "Main",
        worktreePath: projectRoot,
        laneType: "primary",
        baseBranch: "main",
        branch: "main",
      })),
      list: vi.fn(async () => [{ id: "lane-1", name: "Main", worktreePath: projectRoot, laneType: "primary" }]),
    };
    const service = createPtyService({
      projectRoot,
      transcriptsDir,
      laneService: laneService as never,
      sessionService: sessionService as never,
      logger: logger as never,
      broadcastData: vi.fn(),
      broadcastExit: vi.fn(),
      loadPty: () => ({
        spawn: (file: string, args: string[]) => {
          spawnCalls.push({ file, args });
          const fake = createFakePty();
          createdPtys.push(fake);
          return fake;
        },
      }) as never,
    });
    return { service, sessionService, createdPtys, spawnCalls, projectRoot };
  }

  it("advances monotonic cursors cleanly past 220 KB across live polls and after exit", async () => {
    const { service, sessionService, createdPtys } = createHarness();
    const created = await service.create({
      laneId: "lane-1",
      title: "Large Output",
      cols: 80,
      rows: 24,
      chatSessionId: "chat-large",
    });
    const fakePty = createdPtys[0]!;
    const chunk1 = `A${"a".repeat(149_998)}1`;
    const chunk2 = `B${"b".repeat(149_998)}2`;
    const chunk3 = `C${"c".repeat(99_998)}3`;
    const chunk4 = "FINAL-AFTER-EXIT\n";
    let fullStream = "";
    sessionService.readTranscriptTail.mockImplementation(async (_p: string, maxBytes: number) => fullStream.slice(-maxBytes));

    fullStream += chunk1;
    fakePty._emitter.emit("data", chunk1);
    const r1 = await service.readTerminal({ terminalId: created.sessionId });
    expect(r1.data).toBe(chunk1);
    expect(r1.nextSince).toBe(150_000);
    expect(r1.truncated).toBe(false);
    expect(r1.droppedBytes).toBe(0);

    fullStream += chunk2;
    fakePty._emitter.emit("data", chunk2);
    const r2 = await service.readTerminal({ terminalId: created.sessionId, since: r1.nextSince });
    expect(r2.data).toBe(chunk2);
    expect(r2.nextSince).toBe(300_000);
    expect(r2.truncated).toBe(false);
    expect(r2.droppedBytes).toBe(0);

    fullStream += chunk3;
    fakePty._emitter.emit("data", chunk3);
    const r3 = await service.readTerminal({ terminalId: created.sessionId, since: r2.nextSince });
    expect(r3.data).toBe(chunk3);
    expect(r3.nextSince).toBe(400_000);
    expect(r3.truncated).toBe(false);
    expect(r3.droppedBytes).toBe(0);

    fullStream += chunk4;
    fakePty._emitter.emit("data", chunk4);
    fakePty._emitter.emit("exit", { exitCode: 0 });
    const r4 = await service.readTerminal({ terminalId: created.sessionId, since: r3.nextSince });
    expect(r4.data).toBe(chunk4);
    expect(r4.nextSince).toBe(400_000 + chunk4.length);
    expect(r4.truncated).toBe(false);
    expect(r4.droppedBytes).toBe(0);
    expect(r4.status).toBe("completed");

    // Requesting more than the 440 KB exited snapshot merges retained disk history.
    const big = await service.create({
      laneId: "lane-1",
      title: "Large Exited Scrollback",
      cols: 80,
      rows: 24,
      chatSessionId: "chat-big-exit",
    });
    const bigPty = createdPtys[1]!;
    const bigOutput = `HEAD${"m".repeat(599_992)}TAIL`;
    sessionService.readTranscriptTail.mockImplementation(async (_p: string, maxBytes: number) => bigOutput.slice(-maxBytes));
    bigPty._emitter.emit("data", bigOutput);
    bigPty._emitter.emit("exit", { exitCode: 0 });
    const fullExited = await service.readTerminal({ terminalId: big.sessionId, maxBytes: 700_000 });
    expect(fullExited.data).toHaveLength(600_000);
    expect(fullExited.data.startsWith("HEAD")).toBe(true);
    expect(fullExited.data.endsWith("TAIL")).toBe(true);
    expect(fullExited.nextSince).toBe(600_000);
    expect(fullExited.truncated).toBe(false);
    expect(fullExited.droppedBytes).toBe(0);
  });

  it("reports truncated and exact droppedBytes when a cursor falls behind the 2 MB live ring", async () => {
    const { service, sessionService, createdPtys } = createHarness();
    const created = await service.create({
      laneId: "lane-1",
      title: "Overflow",
      cols: 80,
      rows: 24,
      chatSessionId: "chat-overflow",
    });
    const fakePty = createdPtys[0]!;
    const burst = "x".repeat(2_100_000);
    sessionService.readTranscriptTail.mockResolvedValue(burst.slice(-220_000));
    fakePty._emitter.emit("data", burst);

    const first = await service.readTerminal({ terminalId: created.sessionId, since: 10_000, maxBytes: 1_000 });
    expect(first.truncated).toBe(true);
    expect(first.droppedBytes).toBe(90_000);
    expect(first.data).toHaveLength(1_000);
    expect(first.nextSince).toBe(101_000);

    const second = await service.readTerminal({ terminalId: created.sessionId, since: first.nextSince, maxBytes: 1_000 });
    expect(second.truncated).toBe(true);
    expect(second.droppedBytes).toBe(0);
    expect(second.data).toHaveLength(1_000);
    expect(second.nextSince).toBe(102_000);
  });

  it("does not duplicate output or overshoot nextSince when PTY emits data during an in-flight disk read", async () => {
    const { service, sessionService, createdPtys } = createHarness();
    const created = await service.create({
      laneId: "lane-1",
      title: "Concurrent Output",
      cols: 80,
      rows: 24,
      chatSessionId: "chat-concurrent",
    });
    const fakePty = createdPtys[0]!;
    let fullStream = "line-1\n";
    fakePty._emitter.emit("data", "line-1\n");

    let releaseDiskRead!: () => void;
    const diskReadGate = new Promise<void>((resolve) => { releaseDiskRead = resolve; });
    sessionService.readTranscriptTail.mockImplementationOnce(async () => {
      await diskReadGate;
      return fullStream;
    });

    const pendingRead = service.readTerminal({ terminalId: created.sessionId, since: 0 });
    // New output arrives on the live PTY while `readTranscriptTail` is awaiting disk I/O.
    fullStream += "line-2\n";
    fakePty._emitter.emit("data", "line-2\n");
    releaseDiskRead();

    const first = await pendingRead;
    expect(first.data).toBe("line-1\nline-2\n");
    expect(first.nextSince).toBe("line-1\nline-2\n".length);

    sessionService.readTranscriptTail.mockImplementation(async () => fullStream);
    fullStream += "line-3\n";
    fakePty._emitter.emit("data", "line-3\n");
    const second = await service.readTerminal({ terminalId: created.sessionId, since: first.nextSince });
    expect(second.data).toBe("line-3\n");
    expect(second.nextSince).toBe(fullStream.length);
  });

  it("stages large Windows PowerShell scripts (>8 KB) into a UTF-8 BOM .ps1 file and cleans it up on PTY exit", async () => {
    const { service, createdPtys } = createHarness();
    const longPayload = `hello-’curly’-é-${"z".repeat(13_000)}`;
    const launch = remoteRunOnceShellLaunch(
      { line: `Write-Output '${longPayload}'\nexit 7` },
      null,
      "win32",
    );
    const fileFlagIndex = launch.args.indexOf("-File");
    expect(launch.command).toBe("powershell.exe");
    expect(launch.args).not.toContain("-EncodedCommand");
    expect(fileFlagIndex).toBeGreaterThanOrEqual(0);
    const stagedPath = launch.args[fileFlagIndex + 1]!;
    expect(windowsCommandLineOverLimitMessage(launch.command, launch.args)).toBeNull();
    expect(fs.existsSync(stagedPath)).toBe(true);

    const written = fs.readFileSync(stagedPath, "utf8");
    expect(written.startsWith("\uFEFF")).toBe(true);
    expect(written).toContain("Remove-Item -LiteralPath $PSCommandPath -Force");
    expect(written).not.toContain("try {\r\n");
    expect(written).toContain(longPayload);

    // Passing the staged launch into ptyService.create registers it in cleanupPaths
    // so even an abrupt exit before PowerShell runs line 1 still unlinks it.
    await service.create({
      laneId: "lane-1",
      title: "Staged Remote Shell",
      cols: 80,
      rows: 24,
      command: launch.command,
      args: launch.args,
      env: launch.env,
    });
    createdPtys[0]!._emitter.emit("exit", { exitCode: 7 });
    expect(fs.existsSync(stagedPath)).toBe(false);
  });

  it("executes staged >13 KB Windows PowerShell scripts preserving Unicode, exit code, and self-cleanup", () => {
    const stagingDir = path.join(rootDir, "staged-live");
    const longPayload = `hello-’curly’-é-${"q".repeat(13_000)}`;
    const launch = remoteRunOnceShellLaunch(
      { argv: [process.execPath, "-e", "process.stdout.write(process.argv[1]); process.exit(7)", longPayload] },
      null,
      "win32",
      { stagingDir },
    );
    const fileFlagIndex = launch.args.indexOf("-File");
    const stagedPath = launch.args[fileFlagIndex + 1]!;
    expect(fs.existsSync(stagedPath)).toBe(true);

    // Verify top-level `param(...)` directives (including after block comments) are not preceded by Remove-Item.
    const paramLaunch = remoteRunOnceShellLaunch(
      { line: `<# doc comment #>\nparam()\nWrite-Output '${"p".repeat(10_000)}'` },
      null,
      "win32",
      { stagingDir },
    );
    const paramPath = paramLaunch.args[paramLaunch.args.indexOf("-File") + 1]!;
    expect(fs.readFileSync(paramPath, "utf8")).not.toContain("Remove-Item -LiteralPath $PSCommandPath");

    if (process.platform === "win32") {
      const result = spawnSync(launch.command, launch.args, {
        env: { ...process.env, ...launch.env },
        encoding: "utf8",
        windowsHide: true,
      });
      expect(result.status, result.stderr).toBe(7);
      expect(result.stdout).toBe(longPayload);
      expect(fs.existsSync(stagedPath)).toBe(false);

      // Terminating PowerShell errors on the last statement must keep exit code 1 (not 0).
      const errorLaunch = remoteRunOnceShellLaunch(
        { line: `$pad = '${"e".repeat(10_000)}'\n[int]::Parse('not-a-number')` },
        null,
        "win32",
        { stagingDir },
      );
      const errorPath = errorLaunch.args[errorLaunch.args.indexOf("-File") + 1]!;
      const errorResult = spawnSync(errorLaunch.command, errorLaunch.args, {
        env: { ...process.env, ...errorLaunch.env },
        encoding: "utf8",
        windowsHide: true,
      });
      expect(errorResult.status).toBe(1);
      expect(fs.existsSync(errorPath)).toBe(false);
    }
  });

  it("launches watchedCommand shells non-interactively so they exit with status and enter cleanup", async () => {
    const { service, sessionService, createdPtys, spawnCalls } = createHarness();
    const created = await service.create(
      {
        laneId: "lane-1",
        chatSessionId: "chat-watch",
        title: "npm test",
        startupCommand: "npm test",
        toolType: "shell",
        tracked: true,
        cols: 120,
        rows: 36,
      },
      { watchedCommand: true },
    );

    expect(sessionService.agentShells.markWatchedCommand).toHaveBeenCalledWith(created.sessionId, expect.any(String));
    expect(spawnCalls).toHaveLength(1);
    const spawned = spawnCalls[0]!;
    if (process.platform === "win32") {
      expect(spawned.args).toContain("-NonInteractive");
      expect(spawned.args.includes("-EncodedCommand") || spawned.args.includes("-File")).toBe(true);
    } else {
      expect(spawned.args).toContain("-c");
      expect(spawned.args).toContain("npm test");
    }
    // Must not type startupCommand into an interactive prompt after spawn.
    expect(createdPtys[0]!.write).not.toHaveBeenCalled();

    createdPtys[0]!._emitter.emit("exit", { exitCode: 0 });
    expect(sessionService.end).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: created.sessionId, status: "completed", exitCode: 0 }),
    );
  });
});
