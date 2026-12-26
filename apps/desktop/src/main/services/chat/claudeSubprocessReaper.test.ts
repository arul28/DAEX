import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { brainRestartCause, brainRunEndpointKey, crashedBrain, recordBrainRunStart } from "../runtime/brainUnplannedRestart";
import { createClaudeSubprocessReaper, parseEtimeSeconds } from "./claudeSubprocessReaper";

/**
 * The Windows tree kill runs `taskkill` through `execFile`, the process
 * boundary. Every other test gets the real one; the Windows test captures each
 * call so it can decide when the tree kill finishes.
 */
const taskkill = vi.hoisted(() => ({
  capture: null as null | Array<{ args: string[]; done: (error: Error | null, stdout?: string) => void }>,
}));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: ((command: string, args: string[], options: unknown, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
      if (!taskkill.capture) return (actual.execFile as unknown as (...params: unknown[]) => unknown)(command, args, options, callback);
      taskkill.capture.push({ args, done: (error, stdout = "") => callback(error, stdout, error ? "Access is denied." : "") });
      return undefined;
    }) as unknown as typeof actual.execFile,
  };
});

/** What the Windows process list (`ade-port-scan.exe processes`) prints. */
const windowsProcesses = vi.hoisted(() => ({ rows: [] as Array<{ pid: number; ppid: number; started: number }> }));
vi.mock("../devServers/windowsPortScan", () => ({
  runWindowsPortScan: async () => windowsProcesses.rows,
  windowsNativePortScanAvailable: () => true,
}));

function createLogger() {
  return {
    debug: vi.fn(),
    warn: vi.fn(),
  };
}

function createProcess(pid: number) {
  const emitter = new EventEmitter();
  const killedWith: string[] = [];
  const child = {
    pid,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    killed: false,
    exitCode: null as number | null,
    kill: vi.fn((signal: NodeJS.Signals) => {
      killedWith.push(signal);
      if (signal === "SIGKILL") {
        child.killed = true;
      }
      return true;
    }),
    on: emitter.on.bind(emitter),
    once: emitter.once.bind(emitter),
    off: emitter.off.bind(emitter),
    setMaxListeners: emitter.setMaxListeners.bind(emitter),
    emitExit: () => {
      child.exitCode = 0;
      emitter.emit("exit", 0, null);
    },
    emitError: () => {
      emitter.emit("error", new Error("spawn failed"));
    },
    killedWith,
  };
  return child;
}

afterEach(() => {
  vi.useRealTimers();
});

/**
 * `etime` is the only start-time column macOS and Linux `ps` format the same
 * way, and it now gates a destructive group kill: misreading it as "younger
 * than the record" refuses a real orphan, misreading it the other way accepts a
 * recycled pid.
 */
describe("parseEtimeSeconds", () => {
  it.each([
    ["05:23", 323],
    ["1:05:23", 3_923],
    ["10-12:10:58", 907_858],
    ["00:00", 0],
    ["119:59:59", 431_999],
    [" 03:07 ", 187],
  ])("parses %s", (raw, expected) => {
    expect(parseEtimeSeconds(raw as string)).toBe(expected);
  });

  it.each(["", "garbage", "12", "1:2:3:4", "-05:23"])("refuses %s", (raw) => {
    expect(parseEtimeSeconds(raw)).toBeNull();
  });
});

// These cover the POSIX signal path, which is why each reaper is pinned to
// "darwin": on Windows there are no signals, and the reaper kills the whole
// process tree with taskkill instead.
describe("createClaudeSubprocessReaper", () => {
  it("registers and unregisters Claude subprocesses on exit", () => {
    const logger = createLogger();
    const reaper = createClaudeSubprocessReaper({ logger, platform: "darwin" });
    const child = createProcess(1234);

    reaper.register(child, {
      sessionId: "chat-1",
      sdkSessionId: "sdk-1",
      laneId: "lane-1",
      cwd: "/tmp/lane",
    }, "claude", ["--output-format", "stream-json"]);

    expect(reaper.liveRecords()).toEqual([
      expect.objectContaining({
        pid: 1234,
        sessionId: "chat-1",
        sdkSessionId: "sdk-1",
        laneId: "lane-1",
        cwd: "/tmp/lane",
        command: "claude",
      }),
    ]);

    child.emitExit();

    expect(reaper.liveRecords()).toEqual([]);
    expect(logger.debug).toHaveBeenCalledWith("agent_chat.claude_subprocess_unregistered", expect.objectContaining({
      pid: 1234,
      reason: "exit",
    }));
  });

  it("reports a chat's stderr tail scrubbed, without the rest of a line whose secret prefix was cut", () => {
    // The tail goes to Sentry with a runtime-failed report. A cut that lands
    // inside a line must not leave a secret's value behind without the
    // `api_key=` prefix the scrubber recognizes it by.
    const child = Object.assign(createProcess(4321), { stderr: new PassThrough() });
    const reaper = createClaudeSubprocessReaper({
      logger: createLogger(),
      platform: "darwin",
      spawnProcess: vi.fn(() => child) as any,
    });
    reaper.spawnClaudeCodeProcess({
      command: "/bin/claude",
      args: [],
      cwd: "/tmp/lane",
      env: {},
      signal: new AbortController().signal,
    }, { sessionId: "chat-tail", sdkSessionId: null, laneId: "lane-1", cwd: "/tmp/lane" });

    child.stderr.write(`starting\n${"x".repeat(4_100)}api_key=`);
    child.stderr.write("CUTSECRETVALUE0123456789\nAuthorization: Bearer abcdefghijklmnopqrstuvwxyz0123\n");
    child.stderr.write("provider refused the request\n");

    const tail = reaper.stderrTail("chat-tail") ?? "";
    expect(tail).toContain("provider refused the request");
    expect(tail).not.toContain("CUTSECRETVALUE");
    expect(tail).not.toContain("abcdefghijklmnopqrstuvwxyz0123");
    expect(reaper.stderrTail("chat-unknown")).toBeNull();

    // A private key spans lines. Its body goes whether the key arrives whole
    // or the kept buffer cut its BEGIN line off (only the body and END remain).
    const keyBody = [
      "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7",
      "Zb1kq2vXyLm9TfP0nQe8sR3uWcYdHaJ4oG6iE5tKxN7MlBpVrSgU",
    ];
    const keyTail = (sessionId: string, written: string): string => {
      const keyChild = Object.assign(createProcess(4322), { stderr: new PassThrough() });
      const keyReaper = createClaudeSubprocessReaper({
        logger: createLogger(),
        platform: "darwin",
        spawnProcess: vi.fn(() => keyChild) as any,
      });
      keyReaper.spawnClaudeCodeProcess({
        command: "/bin/claude",
        args: [],
        cwd: "/tmp/lane",
        env: {},
        signal: new AbortController().signal,
      }, { sessionId, sdkSessionId: null, laneId: "lane-1", cwd: "/tmp/lane" });
      keyChild.stderr.write(written);
      return keyReaper.stderrTail(sessionId) ?? "";
    };
    // Built at runtime so the source holds no key-shaped block for secret scanners.
    const pemMarker = (edge: "BEGIN" | "END") => `-----${edge} PRIVATE KEY-----`;
    const keyLines = `${keyBody.join("\n")}\n${pemMarker("END")}\nafter the key\n`;
    const filler = `${"A".repeat(60)}\n`.repeat(70);
    for (const keptTail of [
      keyTail("chat-key", `before the key\n${pemMarker("BEGIN")}\n${keyLines}`),
      keyTail("chat-key-cut", `${pemMarker("BEGIN")}\n${filler}${keyLines}`),
    ]) {
      expect(keptTail).toContain("after the key");
      for (const bodyLine of [...keyBody, "A".repeat(60)]) expect(keptTail).not.toContain(bodyLine);
    }
    // A key longer than the kept buffer that has not ended yet: the cut took
    // its BEGIN line and no END has come, so nothing marks the body as a key.
    const openKeyTail = keyTail("chat-key-open", `before the key\n${pemMarker("BEGIN")}\n${`${keyBody.join("\n")}\n`.repeat(50)}`);
    for (const bodyLine of keyBody) expect(openKeyTail).not.toContain(bodyLine);
  });

  it("spawns through the hook and records process metadata", () => {
    const logger = createLogger();
    const child = createProcess(5678);
    const spawnProcess = vi.fn(() => child);
    const reaper = createClaudeSubprocessReaper({
      logger,
      platform: "darwin",
      spawnProcess: spawnProcess as any,
    });

    const spawned = reaper.spawnClaudeCodeProcess({
      command: "/bin/claude",
      args: ["--model", "sonnet"],
      cwd: "/tmp/lane",
      env: { FOO: "bar" },
      signal: new AbortController().signal,
    }, {
      sessionId: "chat-2",
      sdkSessionId: null,
      laneId: "lane-2",
      cwd: "/tmp/lane",
    });

    expect(spawned).toBe(child);
    expect(spawnProcess).toHaveBeenCalledWith("/bin/claude", ["--model", "sonnet"], expect.objectContaining({
      cwd: "/tmp/lane",
      env: { FOO: "bar" },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      // POSIX only: the child has to lead its own process group or the reaper
      // can never reach its MCP servers.
      detached: true,
    }));
    expect(reaper.liveRecords()).toEqual([
      expect.objectContaining({
        pid: 5678,
        sessionId: "chat-2",
        laneId: "lane-2",
      }),
    ]);
  });

  it("hands Claude its MCP servers in a private file, never on the command line", () => {
    // The SDK passes every MCP server, with its headers and env values, as one
    // inline `--mcp-config` argument: any process can read a command line, and
    // the registry wrote it to disk. The secret must reach Claude only through
    // a file only this user can read, gone once the process exits.
    const adeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-mcp-config-"));
    const previousHome = process.env.ADE_HOME;
    process.env.ADE_HOME = adeHome;
    try {
      const child = createProcess(5679);
      const spawnProcess = vi.fn(() => child);
      const reaper = createClaudeSubprocessReaper({ logger: createLogger(), platform: "darwin", spawnProcess: spawnProcess as any });
      const config = JSON.stringify({ mcpServers: { docs: { type: "http", url: "https://mcp.example/mcp", headers: { Authorization: "Bearer SECRET-1" } } } });

      reaper.spawnClaudeCodeProcess({
        command: "/bin/claude",
        args: ["--mcp-config", config, "--model", "sonnet"],
        cwd: "/tmp/lane",
        env: {},
        signal: new AbortController().signal,
      }, { sessionId: "chat-3", sdkSessionId: null, laneId: "lane-3", cwd: "/tmp/lane" });

      const spawnedArgs = (spawnProcess.mock.calls[0] as unknown as [string, string[]])[1];
      expect(spawnedArgs.join(" ")).not.toContain("SECRET-1");
      expect(JSON.stringify(reaper.liveRecords())).not.toContain("SECRET-1");
      const configPath = spawnedArgs[spawnedArgs.indexOf("--mcp-config") + 1]!;
      expect(configPath.startsWith(path.join(adeHome, "mcp-launch", "chat"))).toBe(true);
      expect(fs.readFileSync(configPath, "utf8")).toBe(config);
      // POSIX mode bits; Windows gets an owner-only ACL instead.
      if (process.platform !== "win32") expect(fs.statSync(configPath).mode & 0o077).toBe(0);
      expect(spawnedArgs.slice(-2)).toEqual(["--model", "sonnet"]);

      child.emitExit();
      expect(fs.existsSync(configPath)).toBe(false);
    } finally {
      if (previousHome === undefined) delete process.env.ADE_HOME;
      else process.env.ADE_HOME = previousHome;
      fs.rmSync(adeHome, { recursive: true, force: true });
    }
  });

  it("signals the whole process group for a child ADE spawned detached", () => {
    // A Claude SDK process owns 2-4 MCP servers, each with children. Signalling
    // the single pid leaves all of them running and holding their memory, and a
    // later SIGKILL of the leader orphans them permanently. This is the POSIX
    // half of the tree kill Windows already gets from `taskkill /T /F`.
    vi.useFakeTimers();
    const logger = createLogger();
    const child = createProcess(7001);
    const processKill = vi.fn(() => true);
    const reaper = createClaudeSubprocessReaper({
      logger,
      platform: "darwin",
      killGraceMs: 25,
      processKill,
      spawnProcess: (() => child) as any,
      registryPath: null,
    });

    reaper.spawnClaudeCodeProcess({
      command: "/bin/claude",
      args: [],
      cwd: "/tmp/lane",
      env: {},
      signal: new AbortController().signal,
    }, { sessionId: "chat-group", sdkSessionId: null, laneId: "lane-1", cwd: "/tmp/lane" });

    reaper.reapForSession("chat-group", "ended_session");
    expect(processKill).toHaveBeenCalledWith(-7001, "SIGTERM");
    // The group signal succeeded, so the leader is not signalled a second time.
    expect(child.killedWith).toEqual([]);

    vi.advanceTimersByTime(25);
    expect(processKill).toHaveBeenCalledWith(-7001, "SIGKILL");
  });

  it("falls back to the child and then the bare pid when the group signal fails", () => {
    vi.useFakeTimers();
    const logger = createLogger();
    const child = createProcess(7002);
    const processKill = vi.fn((pid: number) => {
      if (pid < 0) throw new Error("ESRCH");
      return true;
    });
    const reaper = createClaudeSubprocessReaper({
      logger,
      platform: "darwin",
      killGraceMs: 25,
      processKill,
      spawnProcess: (() => child) as any,
      registryPath: null,
    });
    reaper.spawnClaudeCodeProcess({
      command: "/bin/claude",
      args: [],
      cwd: "/tmp/lane",
      env: {},
      signal: new AbortController().signal,
    }, { sessionId: "chat-fallback", sdkSessionId: null, laneId: "lane-1", cwd: "/tmp/lane" });

    reaper.reapForSession("chat-fallback", "ended_session");
    expect(child.killedWith).toEqual(["SIGTERM"]);
  });

  it("signals the group for a stale registry record that ps reports as a group leader", () => {
    vi.useFakeTimers();
    const logger = createLogger();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-claude-reaper-pgid-"));
    const registryPath = path.join(dir, "registry.json");
    fs.writeFileSync(registryPath, JSON.stringify([
      {
        pid: 4321,
        ownerPid: 999_002,
        sessionId: "chat-orphan-group",
        laneId: "lane-orphan",
        cwd: "/tmp/lane",
        command: "claude",
        args: [],
        createdAt: new Date().toISOString(),
      },
    ]));
    const alive = new Set([4321]);
    const processKill = vi.fn((pid: number, signal?: NodeJS.Signals | 0) => {
      if (signal === 0) {
        if (!alive.has(pid)) throw new Error("missing");
        return true;
      }
      return true;
    });

    createClaudeSubprocessReaper({
      logger,
      platform: "darwin",
      killGraceMs: 25,
      registryPath,
      processKill,
      // No live handle exists for a stale record, so `ps` is the only way to
      // learn both that the pid is still ours and that it leads a group.
      readProcessInfo: () => ({ pgid: 4321, elapsedSeconds: 120, command: "/bin/claude --model sonnet" }),
    });

    expect(processKill).toHaveBeenCalledWith(-4321, "SIGTERM");
  });

  it("refuses a stale registry pid that ps says is somebody else's process", () => {
    const logger = createLogger();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-claude-reaper-reuse-"));
    const registryPath = path.join(dir, "registry.json");
    fs.writeFileSync(registryPath, JSON.stringify([
      {
        pid: 4322,
        ownerPid: 999_003,
        sessionId: "chat-reused",
        laneId: "lane-orphan",
        cwd: "/tmp/lane",
        command: "claude",
        args: [],
        createdAt: new Date().toISOString(),
      },
    ]));
    const alive = new Set([4322]);
    const processKill = vi.fn((pid: number, signal?: NodeJS.Signals | 0) => {
      // The owning ADE process is gone; only the orphaned pid answers.
      if (signal === 0 && !alive.has(pid)) throw new Error("missing");
      return true;
    });

    createClaudeSubprocessReaper({
      logger,
      platform: "darwin",
      registryPath,
      processKill,
      readProcessInfo: () => ({ pgid: 4322, elapsedSeconds: 120, command: "/usr/bin/postgres -D /var/db" }),
    });

    expect(processKill).not.toHaveBeenCalledWith(4322, "SIGTERM");
    expect(processKill).not.toHaveBeenCalledWith(-4322, "SIGTERM");
    expect(logger.warn).toHaveBeenCalledWith(
      "agent_chat.claude_subprocess_pid_reused",
      expect.objectContaining({ pid: 4322 }),
    );
  });

  it("never signals its own pid, even when the record matches perfectly", () => {
    // `reapStaleRegistry` skips records whose OWNER is us, never records whose
    // subject pid is. After a crash-and-fast-restart the OS can hand our own new
    // pid to a seconds-old record — and we spawn detached, so we would look like
    // a matching group leader and force-kill our own process group.
    const logger = createLogger();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-claude-reaper-self-"));
    const registryPath = path.join(dir, "registry.json");
    fs.writeFileSync(registryPath, JSON.stringify([
      {
        pid: process.pid,
        ownerPid: 999_006,
        sessionId: "chat-self",
        laneId: "lane-orphan",
        cwd: "/tmp/lane",
        command: "claude",
        args: [],
        createdAt: new Date().toISOString(),
      },
    ]));
    const processKill = vi.fn((pid: number, signal?: NodeJS.Signals | 0) => {
      if (signal === 0 && pid === 999_006) throw new Error("missing");
      return true;
    });

    createClaudeSubprocessReaper({
      logger,
      platform: "darwin",
      registryPath,
      processKill,
      readProcessInfo: () => ({ pgid: process.pid, elapsedSeconds: 5, command: "/bin/claude" }),
    });

    expect(processKill).not.toHaveBeenCalledWith(process.pid, "SIGTERM");
    expect(processKill).not.toHaveBeenCalledWith(-process.pid, "SIGTERM");
  });

  it("refuses a stale registry pid whose only match is an interpreter name", () => {
    // The SDK spawns `node <cli.js>` whenever the Claude CLI is not directly
    // spawnable, so the recorded command is often the interpreter. Accepting on
    // `node` means every node process on the machine looks like us.
    const logger = createLogger();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-claude-reaper-generic-"));
    const registryPath = path.join(dir, "registry.json");
    fs.writeFileSync(registryPath, JSON.stringify([
      {
        pid: 4325,
        ownerPid: 999_007,
        sessionId: "chat-generic",
        laneId: "lane-orphan",
        cwd: "/tmp/lane",
        command: "/usr/local/bin/node",
        args: ["--enable-source-maps"],
        createdAt: new Date(Date.now() - 60 * 60_000).toISOString(),
      },
    ]));
    const alive = new Set([4325]);
    const processKill = vi.fn((pid: number, signal?: NodeJS.Signals | 0) => {
      if (signal === 0 && !alive.has(pid)) throw new Error("missing");
      return true;
    });

    createClaudeSubprocessReaper({
      logger,
      platform: "darwin",
      registryPath,
      processKill,
      readProcessInfo: () => ({ pgid: 4325, elapsedSeconds: 7_200, command: "/usr/local/bin/node /srv/unrelated/server.js" }),
    });

    expect(processKill).not.toHaveBeenCalledWith(4325, "SIGTERM");
    expect(processKill).not.toHaveBeenCalledWith(-4325, "SIGTERM");
    expect(logger.warn).toHaveBeenCalledWith(
      "agent_chat.claude_subprocess_pid_reused",
      expect.objectContaining({ pid: 4325 }),
    );
  });

  it("refuses to signal its own pid on Windows too", () => {
    // The guard sits before the platform split on purpose: `taskkill /T /F` on
    // our own pid takes down ADE's whole tree, which is worse than the POSIX
    // group kill it also prevents.
    const logger = createLogger();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-claude-reaper-self-win-"));
    const registryPath = path.join(dir, "registry.json");
    fs.writeFileSync(registryPath, JSON.stringify([
      {
        pid: process.pid,
        ownerPid: 999_008,
        sessionId: "chat-self-win",
        laneId: "lane-orphan",
        cwd: "C:\\lane",
        command: "claude.exe",
        args: [],
        createdAt: new Date().toISOString(),
      },
    ]));
    const processKill = vi.fn((pid: number, signal?: NodeJS.Signals | 0) => {
      if (signal === 0 && pid === 999_008) throw new Error("missing");
      return true;
    });

    createClaudeSubprocessReaper({
      logger,
      platform: "win32",
      registryPath,
      processKill,
    });

    expect(logger.warn).not.toHaveBeenCalledWith(
      "agent_chat.claude_subprocess_terminate",
      expect.objectContaining({ pid: process.pid }),
    );
    expect(JSON.parse(fs.readFileSync(registryPath, "utf8"))).toEqual([]);
  });

  it("refuses a stale registry pid that started AFTER the record was written", () => {
    // The command line can match by coincidence — the user's own `claude` CLI
    // is the likeliest collider on an ADE machine — so identity also has to
    // account for time. A pid younger than its record was handed out after we
    // wrote the record down and cannot be the process it describes.
    const logger = createLogger();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-claude-reaper-age-"));
    const registryPath = path.join(dir, "registry.json");
    fs.writeFileSync(registryPath, JSON.stringify([
      {
        pid: 4323,
        ownerPid: 999_004,
        sessionId: "chat-recycled",
        laneId: "lane-orphan",
        cwd: "/tmp/lane",
        command: "claude",
        args: [],
        createdAt: new Date(Date.now() - 60 * 60_000).toISOString(),
      },
    ]));
    const alive = new Set([4323]);
    const processKill = vi.fn((pid: number, signal?: NodeJS.Signals | 0) => {
      if (signal === 0 && !alive.has(pid)) throw new Error("missing");
      return true;
    });

    createClaudeSubprocessReaper({
      logger,
      platform: "darwin",
      registryPath,
      processKill,
      // Looks exactly like us by argv, but has only been alive 30 seconds
      // against an hour-old record.
      readProcessInfo: () => ({ pgid: 4323, elapsedSeconds: 30, command: "/bin/claude --model sonnet" }),
    });

    expect(processKill).not.toHaveBeenCalledWith(4323, "SIGTERM");
    expect(processKill).not.toHaveBeenCalledWith(-4323, "SIGTERM");
    expect(logger.warn).toHaveBeenCalledWith(
      "agent_chat.claude_subprocess_pid_reused",
      expect.objectContaining({ pid: 4323 }),
    );
  });

  it("re-checks identity before escalating a stale registry pid to SIGKILL", () => {
    // The pid can be recycled inside the grace window — which is the exact
    // hazard the identity check exists for — so reusing the decision made
    // `killGraceMs` ago would aim a forced GROUP kill at the new owner.
    vi.useFakeTimers();
    const logger = createLogger();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-claude-reaper-escalate-"));
    const registryPath = path.join(dir, "registry.json");
    fs.writeFileSync(registryPath, JSON.stringify([
      {
        pid: 4324,
        ownerPid: 999_005,
        sessionId: "chat-escalate",
        laneId: "lane-orphan",
        cwd: "/tmp/lane",
        command: "claude",
        args: [],
        createdAt: new Date(Date.now() - 60 * 60_000).toISOString(),
      },
    ]));
    const alive = new Set([4324]);
    const processKill = vi.fn((pid: number, signal?: NodeJS.Signals | 0) => {
      if (signal === 0 && !alive.has(pid)) throw new Error("missing");
      return true;
    });
    let probes = 0;
    createClaudeSubprocessReaper({
      logger,
      platform: "darwin",
      killGraceMs: 25,
      registryPath,
      processKill,
      readProcessInfo: () => {
        probes += 1;
        return probes === 1
          ? { pgid: 4324, elapsedSeconds: 4_000, command: "/bin/claude --model sonnet" }
          // Recycled during the grace window: same pid, brand new process.
          : { pgid: 4324, elapsedSeconds: 1, command: "/usr/bin/postgres -D /var/db" };
      },
    });

    expect(processKill).toHaveBeenCalledWith(-4324, "SIGTERM");
    vi.advanceTimersByTime(25);
    expect(processKill).not.toHaveBeenCalledWith(-4324, "SIGKILL");
    expect(processKill).not.toHaveBeenCalledWith(4324, "SIGKILL");
  });

  it("does not detach on Windows, and kills the tree before the leader on both signals", async () => {
    // `detached` on Windows means "own console window", which is both wrong and
    // unnecessary: `taskkill /T /F` walks the tree by parent link. The leader is
    // signalled only after the tree kill finishes, because once the leader is
    // gone `taskkill /T` can no longer find its children. The escalation walks
    // the tree too — a bare SIGKILL on the leader orphans a surviving tree.
    vi.useFakeTimers();
    taskkill.capture = [];
    try {
      const logger = createLogger();
      const child = createProcess(7100);
      const spawnProcess = vi.fn(() => child);
      const reaper = createClaudeSubprocessReaper({
        logger,
        platform: "win32",
        killGraceMs: 25,
        spawnProcess: spawnProcess as any,
        registryPath: null,
      });

      reaper.spawnClaudeCodeProcess({
        command: "C:\\Program Files\\claude\\claude.exe",
        args: [],
        cwd: "C:\\lane",
        env: {},
        signal: new AbortController().signal,
      }, { sessionId: "chat-win", sdkSessionId: null, laneId: "lane-1", cwd: "C:\\lane" });

      expect(spawnProcess).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({
        detached: false,
        windowsHide: true,
      }));

      reaper.reapForSession("chat-win", "ended_session");
      expect(taskkill.capture.map((call) => call.args)).toEqual([["/PID", "7100", "/T", "/F"]]);
      // The tree first: the leader waits for taskkill to finish.
      expect(child.killedWith).toEqual([]);
      taskkill.capture[0]!.done(null);
      await vi.advanceTimersByTimeAsync(0);
      expect(child.killedWith).toEqual(["SIGTERM"]);

      // Still alive after the grace: the tree is walked again, and a taskkill
      // that fails is logged and does not spare the leader.
      await vi.advanceTimersByTimeAsync(25);
      expect(taskkill.capture.map((call) => call.args)).toEqual([["/PID", "7100", "/T", "/F"], ["/PID", "7100", "/T", "/F"]]);
      expect(child.killedWith).toEqual(["SIGTERM"]);
      taskkill.capture[1]!.done(Object.assign(new Error("Command failed"), { code: 5 }));
      await vi.advanceTimersByTimeAsync(0);
      expect(child.killedWith).toEqual(["SIGTERM", "SIGKILL"]);
      expect(logger.warn).toHaveBeenCalledWith(
        "agent_chat.claude_subprocess_taskkill_failed",
        expect.objectContaining({ pid: 7100, sessionId: "chat-win" }),
      );
    } finally {
      taskkill.capture = null;
    }
  });

  it("does not signal a Windows leader that exited while its tree was being killed", async () => {
    // The pid may be reused by then: the exit guard is read again after the
    // tree kill, not before it.
    vi.useFakeTimers();
    taskkill.capture = [];
    try {
      const child = createProcess(7200);
      const reaper = createClaudeSubprocessReaper({
        logger: createLogger(),
        platform: "win32",
        killGraceMs: 25,
        spawnProcess: vi.fn(() => child) as any,
        registryPath: null,
      });
      reaper.spawnClaudeCodeProcess({
        command: "claude.exe",
        args: [],
        cwd: "C:\\lane",
        env: {},
        signal: new AbortController().signal,
      }, { sessionId: "chat-win", sdkSessionId: null, laneId: "lane-1", cwd: "C:\\lane" });

      reaper.reapForSession("chat-win", "ended_session");
      expect(taskkill.capture).toHaveLength(1);
      child.emitExit();
      taskkill.capture[0]!.done(null);
      await vi.advanceTimersByTimeAsync(25);
      expect(child.killedWith).toEqual([]);
      // An exited leader is not escalated either.
      expect(taskkill.capture).toHaveLength(1);
    } finally {
      taskkill.capture = null;
    }
  });

  it("terminates live subprocesses and escalates to SIGKILL after the grace period", () => {
    vi.useFakeTimers();
    const logger = createLogger();
    const child = createProcess(2468);
    const reaper = createClaudeSubprocessReaper({
      logger,
      platform: "darwin",
      killGraceMs: 25,
    });
    reaper.register(child, {
      sessionId: "chat-3",
      laneId: "lane-3",
      cwd: "/tmp/lane",
    }, "claude", []);

    reaper.reapAll("shutdown");

    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(child.killedWith).toEqual(["SIGTERM"]);

    vi.advanceTimersByTime(25);

    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    expect(child.killedWith).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("reapForSession terminates only the matching session's live subprocesses", () => {
    vi.useFakeTimers();
    const logger = createLogger();
    const matchingChild = createProcess(2469);
    const otherChild = createProcess(2470);
    const reaper = createClaudeSubprocessReaper({
      logger,
      platform: "darwin",
      killGraceMs: 25,
    });
    reaper.register(matchingChild, {
      sessionId: "chat-matching",
      laneId: "lane-1",
      cwd: "/tmp/lane-1",
    }, "claude", []);
    reaper.register(otherChild, {
      sessionId: "chat-other",
      laneId: "lane-2",
      cwd: "/tmp/lane-2",
    }, "claude", []);

    reaper.reapForSession("chat-matching", "ended_session");

    expect(matchingChild.killedWith).toEqual(["SIGTERM"]);
    expect(otherChild.killedWith).toEqual([]);
    expect(reaper.liveRecords().map((record) => record.sessionId)).toEqual([
      "chat-matching",
      "chat-other",
    ]);

    vi.advanceTimersByTime(25);

    expect(matchingChild.killedWith).toEqual(["SIGTERM", "SIGKILL"]);
    expect(otherChild.killedWith).toEqual([]);
  });

  it("escalates to SIGKILL for a hung child even though killed=true after SIGTERM", () => {
    // Node sets child.killed as soon as ANY signal is delivered — it does NOT
    // mean the process exited. A hung child must still get the escalation.
    vi.useFakeTimers();
    const logger = createLogger();
    const child = createProcess(9911);
    child.kill = vi.fn((signal: NodeJS.Signals) => {
      child.killedWith.push(signal);
      child.killed = true; // Node-faithful: true after the first delivered signal.
      return true;
    });
    const reaper = createClaudeSubprocessReaper({ logger, platform: "darwin", killGraceMs: 25 });
    reaper.register(child, {
      sessionId: "chat-hung",
      laneId: "lane-1",
      cwd: "/tmp/lane-1",
    }, "claude", []);

    reaper.reapForSession("chat-hung", "ended_session");
    expect(child.killedWith).toEqual(["SIGTERM"]);

    vi.advanceTimersByTime(25);
    expect(child.killedWith).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("reaps subprocesses left behind by a crashed ADE owner", () => {
    vi.useFakeTimers();
    const logger = createLogger();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-claude-reaper-"));
    const registryPath = path.join(dir, "registry.json");
    fs.writeFileSync(registryPath, JSON.stringify([
      {
        pid: 3456,
        ownerPid: 999_001,
        sessionId: "chat-orphan",
        sdkSessionId: "sdk-orphan",
        laneId: "lane-orphan",
        cwd: "/tmp/lane",
        command: "claude",
        args: [],
        createdAt: new Date().toISOString(),
      },
    ]));
    const alive = new Set([3456]);
    const processKill = vi.fn((pid: number, signal?: NodeJS.Signals | 0) => {
      if (signal === 0) {
        if (!alive.has(pid)) throw new Error("missing");
        return true;
      }
      if (signal === "SIGKILL") alive.delete(pid);
      return true;
    });

    createClaudeSubprocessReaper({
      logger,
      platform: "darwin",
      killGraceMs: 25,
      registryPath,
      processKill,
      // Not a group leader (a record written before ADE spawned detached), so
      // the reaper falls back to signalling the bare pid.
      readProcessInfo: () => ({ pgid: 999_001, elapsedSeconds: 120, command: "/bin/claude" }),
    });

    expect(processKill).toHaveBeenCalledWith(999_001, 0);
    expect(processKill).toHaveBeenCalledWith(3456, "SIGTERM");

    vi.advanceTimersByTime(25);

    expect(processKill).toHaveBeenCalledWith(3456, "SIGKILL");
    expect(JSON.parse(fs.readFileSync(registryPath, "utf8"))).toEqual([]);
  });

  it.each([
    ["stops a Claude that outlived its brain", -500, [["/PID", "7300", "/T", "/F"]]],
    ["leaves a younger program that has its pid now", 5_000, []],
    ["leaves a program that Windows gives no start time for", null, []],
    ["leaves a program that Windows does not name", -500, [], new Error("timed out")],
  ])("on Windows %s", async (_label, startedAfterMs, killed, tasklistError: Error | null = null) => {
    const marksItself = tasklistError != null;
    const createdAt = Date.parse("2026-12-24T10:00:00.000Z");
    const registryPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ade-claude-reaper-")), "registry.json");
    const record = {
      pid: 7300, ownerPid: 999_001, sessionId: "chat-1", laneId: "lane-1", cwd: "C:\\lane",
      command: "claude.exe", args: [], createdAt: new Date(createdAt).toISOString(),
    };
    fs.writeFileSync(registryPath, JSON.stringify([record]));
    windowsProcesses.rows = startedAfterMs == null ? [] : [{ pid: 7300, ppid: 1, started: createdAt + startedAfterMs }];
    taskkill.capture = [];
    vi.useFakeTimers();
    try {
      const reaper = createClaudeSubprocessReaper({
        logger: createLogger(),
        platform: "win32",
        registryPath,
        processKill: (pid) => {
          if (pid !== 7300) throw new Error("missing");
          return true;
        },
        crashedOwner: () => (marksItself ? { pid: 999_001, lived: { fromMs: createdAt, untilMs: createdAt + 60_000 } } : null),
      });
      // The mark for the orphan cleanup: from this reaper, or meanwhile from the one of another open project.
      const marked = { ...record, goneSinceMs: Date.now(), ownerAliveUntilMs: createdAt + 60_000 };
      if (marksItself) {
        // First a new Claude gets the pid: no DAEX on this computer may stop that one from the old record.
        const next = createProcess(7300);
        reaper.register(next, { sessionId: "chat-new", laneId: "lane-1", cwd: "C:\\lane" }, "claude.exe", []);
        expect(JSON.parse(fs.readFileSync(registryPath, "utf8"))[0]).toEqual({ ...record, goneSinceMs: Date.now() });
        next.emitExit();
      } else {
        fs.writeFileSync(registryPath, JSON.stringify([marked]));
      }
      // `node.exe` proves nothing: a shim's Claude and the person's own program both run as it.
      taskkill.capture.shift()!.done(tasklistError, '"node.exe","7300","Console","1","12,345 K"');
      await vi.advanceTimersByTimeAsync(0);
      expect(taskkill.capture.map(({ args }) => args)).toEqual(killed);
      expect(JSON.parse(fs.readFileSync(registryPath, "utf8"))).toEqual(killed.length > 0 ? [] : [marked]);
    } finally {
      taskkill.capture = null;
    }
  });

  it.each([
    ["after a brain crash, only what the dead Claude itself started", 999_001, [["/PID", "4001", "/T", "/F"]]],
    ["nothing when that brain did not crash (an update may run there)", null, []],
  ])("on Windows stops %s", async (_label, crashedPid, killed) => {
    const startedAt = Date.parse("2026-12-24T10:00:00.000Z");
    const aliveUntilMs = startedAt + 60_000;
    const registryPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ade-claude-reaper-")), "registry.json");
    fs.writeFileSync(registryPath, JSON.stringify([{
      pid: 3456, ownerPid: 999_001, sessionId: "chat-orphan", laneId: "lane-1", cwd: "C:\\lane",
      command: "claude.exe", args: [], createdAt: new Date(startedAt).toISOString(),
    }]));
    windowsProcesses.rows = [
      { pid: 4001, ppid: 3456, started: startedAt + 5_000 },
      { pid: 4002, ppid: 4001, started: startedAt + 6_000 },
      // Another process held the pid before or after Claude did.
      { pid: 4003, ppid: 3456, started: startedAt - 1 },
      { pid: 4004, ppid: 3456, started: aliveUntilMs + 1 },
      // The program that has the pid now took it right after the crash: its children are its own.
      { pid: 3456, ppid: 1, started: aliveUntilMs - 1_000 },
      { pid: 4006, ppid: 3456, started: aliveUntilMs - 500 },
      // This brain runs below a process Claude started.
      { pid: 4005, ppid: 3456, started: startedAt + 7_000 },
      { pid: process.pid, ppid: 4005, started: startedAt + 8_000 },
    ];
    taskkill.capture = [];
    vi.useFakeTimers();
    try {
      const openProject = () => createClaudeSubprocessReaper({
        logger: createLogger(),
        platform: "win32",
        registryPath,
        processKill: () => { throw new Error("missing"); },
        crashedOwner: () => (crashedPid ? { pid: crashedPid, lived: { fromMs: startedAt, untilMs: aliveUntilMs } } : null),
      });
      const projects = [openProject()];
      // A new Claude gets the dead one's pid, and ends: the record of the dead one stays.
      const next = createProcess(3456);
      projects[0]!.register(next, { sessionId: "chat-new", laneId: "lane-1", cwd: "C:\\lane" }, "claude.exe", []);
      next.emitExit();
      // An installer that ended the brain by force replaces this one first.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(taskkill.capture).toEqual([]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(taskkill.capture.map((call) => call.args)).toEqual(killed);

      // The chat's wakes wait for the end of it: its agent must not find a command that then stops.
      // Its project can also open while another one's reaper does the cleanup.
      projects.push(openProject());
      const waits = () => projects.map((reaper) => reaper.stopsLeftoversOf("chat-orphan"));
      expect(waits()).toEqual([crashedPid != null, crashedPid != null]);
      for (const { done } of taskkill.capture) done(null);
      await vi.advanceTimersByTimeAsync(0);
      expect(waits()).toEqual([false, false]);

      // Kept for the brain that knows how its owner ended: another channel can start first.
      expect(JSON.parse(fs.readFileSync(registryPath, "utf8"))).toHaveLength(crashedPid ? 0 : 1);
    } finally {
      vi.useRealTimers();
      taskkill.capture = null;
    }
  });

  // The moment of a crash is on no disk: only the last sign of life before it, and the next start after it.
  it.each([
    { name: "a heartbeat, then a restart in seconds", sign: "heartbeat", orphanMs: 10_000, restartMs: 12_000, strangerMs: 12_001, stops: true },
    { name: "a heartbeat, then hours down", sign: "heartbeat", orphanMs: 17_000, restartMs: 7_200_000, strangerMs: 60_000, stops: true },
    { name: "no heartbeat (its own socket), then a restart in seconds", sign: "registry", orphanMs: 10_000, restartMs: 12_000, strangerMs: 12_001, stops: true },
    { name: "no heartbeat (its own socket), then hours down", sign: "registry", orphanMs: 32_000, restartMs: 7_200_000, strangerMs: 60_000, stops: true },
    { name: "its own freeze, then hours down", sign: "freeze", orphanMs: 17_000, restartMs: 7_200_000, strangerMs: 60_000, stops: true },
    { name: "no heartbeat, and signs of other brains for hours", sign: "registry", others: true, orphanMs: 10_000, restartMs: 7_200_000, strangerMs: 60_000, stops: true },
    { name: "no sign of life at all", sign: "none", orphanMs: 10_000, restartMs: 12_000, strangerMs: 12_001, stops: false },
  ])("on Windows stops what Claude started until the brain crashed, after $name", async ({ sign, others, orphanMs, restartMs, strangerMs, stops }) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-claude-reaper-"));
    const registryPath = path.join(dir, "registry.json");
    const socketPath = path.join(dir, "ade.sock");
    const brainPid = 987_654_321;
    const brainStartedAt = Date.parse("2026-12-24T10:00:00.000Z");
    const lastSignAt = brainStartedAt + 3_600_000;
    const iso = (ms: number) => new Date(ms).toISOString();
    fs.mkdirSync(path.join(dir, "brain-run"));
    fs.writeFileSync(
      path.join(dir, "brain-run", `${brainRunEndpointKey(socketPath)}.json`),
      JSON.stringify({ pid: brainPid, startedAt: iso(brainStartedAt), build: "b1" }),
    );
    const claude = (pid: number, sessionId: string, createdAt: number) => ({
      pid, ownerPid: brainPid, sessionId, laneId: "lane-1", cwd: "C:\\lane", command: "claude.exe", args: [], createdAt: iso(createdAt),
    });
    fs.writeFileSync(registryPath, JSON.stringify([
      claude(3456, "chat-orphan", brainStartedAt + 60_000),
      // An earlier brain had the same pid.
      claude(3457, "chat-earlier", brainStartedAt - 60_000),
      // Gone for longer than its record is kept.
      { ...claude(3458, "chat-dropped", brainStartedAt + 60_000), goneSinceMs: Date.now() - 7_200_000 },
    ]));
    windowsProcesses.rows = [
      { pid: 4001, ppid: 3456, started: brainStartedAt + 61_000 },
      // The next sign was late, and the crash came before it.
      { pid: 4002, ppid: 3456, started: lastSignAt + orphanMs },
      // Its parent got the pid after the crash, and is gone too.
      { pid: 4003, ppid: 3456, started: lastSignAt + strangerMs },
      { pid: 4004, ppid: 3457, started: brainStartedAt + 60_000 },
    ];
    taskkill.capture = [];
    vi.useFakeTimers();
    const uptime = vi.spyOn(os, "uptime").mockReturnValue(7 * 24 * 3_600);
    try {
      const othersSignAt = lastSignAt + restartMs - 1_000;
      recordBrainRunStart({
        runtimeDir: dir,
        socketPath,
        build: "b1",
        writeOwnRecord: false,
        nowMs: lastSignAt + restartMs,
        causeFacts: {
          currentVersion: "1.0.0",
          // Else a brain with the same pid wrote the heartbeat, a later or an earlier one. Any brain of this home writes the freeze.
          lastHeartbeat: others
            ? { pid: brainPid, ts: othersSignAt, startedAt: lastSignAt + 90_000 }
            : sign === "heartbeat"
              ? { pid: brainPid, ts: lastSignAt, startedAt: brainStartedAt - 2_000 }
              : { pid: brainPid, ts: brainStartedAt - 1_000, startedAt: brainStartedAt - 3_600_000 },
          wedge: others
            ? { pid: brainPid - 1, atMs: othersSignAt, freezeCause: "self" }
            : sign === "freeze" ? { pid: brainPid, atMs: lastSignAt, freezeCause: "self" } : null,
          memoryPressure: null,
          updateRequest: null,
          diskGrow: null,
        },
      });
      // The words of the restart take any freeze: a watchdog outside the brain names no pid.
      if (others) expect(brainRestartCause()?.kind).toBe("service_restarted_by_watchdog");
      const seen = (lastSeenMs: number) => ({
        pid: brainPid, role: "ade-serve-daemon", projectRoot: null, startedAt: iso(lastSeenMs - 1_000), lastSeen: iso(lastSeenMs),
      });
      const processRegistry = {
        heartbeatIntervalMs: 30_000,
        // The newest first, as the table gives them. An earlier brain had the same pid.
        listAllProcesses: () => [
          { ...seen(othersSignAt), pid: process.pid },
          ...(others ? [seen(othersSignAt)] : []),
          ...(sign === "registry" ? [seen(lastSignAt)] : []),
          seen(brainStartedAt - 3_600_000),
        ],
      };
      const reaper = createClaudeSubprocessReaper({
        logger: createLogger(),
        platform: "win32",
        registryPath,
        processKill: () => { throw new Error("missing"); },
        crashedOwner: () => crashedBrain(processRegistry),
      });

      // A chat waits only for a cleanup that can find something.
      expect(reaper.stopsLeftoversOf("chat-orphan")).toBe(stops);
      expect(["chat-earlier", "chat-dropped"].filter(reaper.stopsLeftoversOf)).toEqual([]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(taskkill.capture.map(({ args }) => args[1])).toEqual(stops ? ["4001", "4002"] : []);
      for (const { done } of taskkill.capture) done(null);
      await vi.advanceTimersByTimeAsync(0);
      expect(reaper.stopsLeftoversOf("chat-orphan")).toBe(false);
    } finally {
      uptime.mockRestore();
      vi.useRealTimers();
      taskkill.capture = null;
    }
  });
});
