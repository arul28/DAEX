import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { assertHarnessIsolationPaths, HARNESS_LAUNCH_ID_NAME, HARNESS_MARKER } from "../apps/desktop/src/main/harnessIsolation.ts";
import { prepareHarness } from "./dev-harness.mjs";
import {
  electronAppDataPath,
  laneSlugForWorktree,
  laneUserDataPath,
  listDevUserDataFolders,
  devDesktopUserDataFolder,
  prepareLaneUserData,
  pruneStaleDevUserData,
  removeIfStillStale,
  removeUnmarkedIfIdle,
  userDataInUse,
} from "./dev-user-data.mjs";
import {
  assertRuntimeProcess,
  canAutoStartRuntime,
  computeRuntimeBuildHash,
  detachedDevRuntimeEnv,
  devDesktopBridgeSocketPath,
  devRuntimeEnv,
  devRuntimeLogPath,
  ensureRuntime,
  isInterrupted,
  isPidAlive,
  resolveDevAppVersion,
  runtimeMismatchReason,
  resolveDefaultDevSocketPath,
  resolveDefaultFirstRunSocketPath,
  resolveDevRuntimeStartupTimeoutMs,
  resolveNpmInvocation,
  resolveDevSocketPath,
  resolveDevSpawnInvocation,
  resolveDetachedDevInvocation,
  printDevIsolationReport,
  repoRoot,
  run,
  runUntilInterrupted,
  shutdownRuntime,
  waitForStartedRuntime,
} from "./dev-shared.mjs";

test("uses a per-user Windows named pipe for the default dev runtime", () => {
  const alice = resolveDefaultDevSocketPath("win32", {
    USERDOMAIN: "ACME",
    USERNAME: "alice",
  });
  const bob = resolveDefaultDevSocketPath("win32", {
    USERDOMAIN: "ACME",
    USERNAME: "bob",
  });

  assert.match(alice, /^\\\\\.\\pipe\\ade-runtime-dev-[a-f0-9]{12}$/);
  assert.notEqual(alice, bob);
  assert.equal(resolveDevSocketPath(alice), alice);
});

test("keeps the Unix dev runtime socket unchanged", () => {
  assert.equal(resolveDefaultDevSocketPath("linux", {}), "/tmp/ade-runtime-dev.sock");
});

const WINDOWS_ENV = {
  USERDOMAIN: "ACME",
  USERNAME: "alice",
  TEMP: "C:\\Users\\alice\\AppData\\Local\\Temp",
  TMP: "C:\\Users\\alice\\AppData\\Local\\Temp",
};
const onWindows = (socket, env = WINDOWS_ENV) => resolveDevSocketPath(socket, "win32", env);

test("repairs every way a Windows shell mangles a named pipe", () => {
  for (const mangled of [
    "\\\\.\\pipe\\foo",
    "//./pipe/foo",
    "/./pipe/foo",
    "/pipe/foo",
    "C:\\pipe\\foo",
    "\\.\\pipe\\foo",
    "C:/Program Files/Git/pipe/foo",
    "C:\\Program Files\\Git\\.\\pipe\\foo",
    "D:\\tools\\Git\\pipe\\foo",
    "C:/Users/alice/scoop/apps/git/current/usr/pipe/foo",
    // Bash without quotes: `\\.\pipe\foo` and `\\\\.\\pipe\\foo` lose half or all of their backslashes.
    "\\.pipefoo",
    "\\.pipe\\foo",
    "\\\\.\\pipe\\foo\\",
    "//./pipe/foo/",
  ]) {
    assert.equal(onWindows(mangled), "\\\\.\\pipe\\foo", mangled);
  }
  // An install folder no rule knows by name, as the shell itself names it.
  for (const shell of [
    { EXEPATH: "D:\\apps\\bash\\usr\\bin" },
    { EXEPATH: "D:\\apps\\bash\\bin" },
    { WD: "D:\\apps\\bash\\usr\\bin\\" },
    { MSYS2_ROOT: "D:\\apps\\bash" },
    { MSYSTEM_PREFIX: "D:/apps/bash/mingw64" },
    { MSYSTEM_PREFIX: "/mingw64", PATH: "C:\\Windows;D:\\apps\\bash\\usr\\bin;D:\\tools" },
  ]) {
    assert.equal(onWindows("D:/apps/bash/pipe/foo", { ...WINDOWS_ENV, ...shell }), "\\\\.\\pipe\\foo", JSON.stringify(shell));
  }
  // A folder that only looks like the shell's is a file path, with a pipe named after the whole of it.
  assert.match(onWindows("D:/work/usr/pipe/foo"), /^\\\\\.\\pipe\\ade-runtime-[a-f0-9]{12}-foo-[a-f0-9]{8}$/);
  assert.equal(onWindows("//./pipe/a/b"), "\\\\.\\pipe\\a\\b");
  assert.equal(onWindows("//?/pipe/foo"), "\\\\?\\pipe\\foo");
  assert.equal(onWindows("tcp://127.0.0.1:9999"), "tcp://127.0.0.1:9999");
  // The CLI and the app know the scheme in lower case only.
  for (const platform of ["win32", "linux"]) {
    assert.equal(resolveDevSocketPath("TCP://127.0.0.1:9999", platform, WINDOWS_ENV), "tcp://127.0.0.1:9999");
  }
});

test("a Unix socket path is one pipe on Windows, whichever shell passed it", () => {
  const pipe = onWindows("/tmp/ade-runtime-lane.sock");
  assert.match(pipe, /^\\\\\.\\pipe\\ade-runtime-[a-f0-9]{12}-[A-Za-z0-9._-]+$/);
  // Git Bash rewrites /tmp to its real folder before Node sees it.
  assert.equal(onWindows("C:/Users/alice/AppData/Local/Temp/ade-runtime-lane.sock"), pipe);
  // The launcher hands the result to a child, which resolves it again.
  assert.equal(onWindows(pipe), pipe);
  assert.notEqual(onWindows("/tmp/ade-runtime-other.sock"), pipe);
  assert.notEqual(onWindows("/tmp/ade-runtime-lane.sock", { ...WINDOWS_ENV, USERNAME: "bob" }), pipe);
  const long = onWindows(`/tmp/${"x".repeat(400)}.sock`);
  assert.ok(long.length < 256, long);
  assert.notEqual(onWindows(`/tmp/${"x".repeat(401)}.sock`), long);

  assert.equal(resolveDevSocketPath("/tmp/ade-runtime-lane.sock", "linux", {}), "/tmp/ade-runtime-lane.sock");
});

test("a standard socket spelled out is the one a launch without --socket uses", () => {
  for (const [platform, env] of [["win32", WINDOWS_ENV], ["linux", {}]]) {
    const omitted = resolveDevSocketPath(null, platform, env);
    assert.equal(resolveDevSocketPath("/tmp/ade-runtime-dev.sock", platform, env), omitted);
    assert.equal(omitted, resolveDefaultDevSocketPath(platform, env));
    assert.equal(resolveDevSocketPath("/tmp/ade-runtime-first-run.sock", platform, env), resolveDefaultFirstRunSocketPath(platform, env));
  }
  assert.equal(onWindows("C:/Users/alice/AppData/Local/Temp/ade-runtime-dev.sock"), onWindows(null));
});

test("every runtime socket gets a bridge the desktop can listen on", () => {
  const bridge = (socket, platform) => devDesktopBridgeSocketPath(socket, platform, WINDOWS_ENV);
  for (const spelled of ["//./pipe/foo", "//./pipe/foo/", "\\\\.\\pipe\\foo\\", "\\.\\pipe\\foo"]) {
    assert.equal(bridge(spelled, "win32"), "\\\\.\\pipe\\foo-bridge", spelled);
  }
  // A TCP runtime's bridge is a local socket of its own, never `tcp://…-bridge.sock`.
  assert.match(bridge("tcp://127.0.0.1:9999", "linux"), /^\/tmp\/[^/]*127\.0\.0\.1[^/]*9999[^/]*\.sock$/);
  assert.match(bridge("tcp://127.0.0.1:9999", "win32"), /^\\\\\.\\pipe\\ade-runtime-/);
  for (const platform of ["win32", "linux"]) {
    for (const [one, other] of [
      ["tcp://127.0.0.1:9999", "tcp://127.0.0.1:9998"],
      ["tcp://[2001:db8::1:2]:8080", "tcp://[2001:db8:1::2]:8080"],
      ["tcp://a-b:1", "tcp://a--b:1"],
      [`tcp://${"x".repeat(60)}a:1`, `tcp://${"x".repeat(60)}b:1`],
    ]) {
      assert.notEqual(bridge(one, platform), bridge(other, platform), `${one} ${other}`);
      assert.ok(bridge(one, platform).length <= 103, bridge(one, platform));
    }
    assert.equal(bridge("tcp://LOCALHOST:1", platform), bridge("tcp://localhost:1", platform));
  }
});

test("the dev brain's log stays in the home it runs on", (t) => {
  const previous = process.env.ADE_HOME;
  t.after(() => {
    if (previous === undefined) delete process.env.ADE_HOME;
    else process.env.ADE_HOME = previous;
  });
  process.env.ADE_HOME = path.join(os.tmpdir(), "scratch-home");
  assert.equal(devRuntimeLogPath(), path.join(os.tmpdir(), "scratch-home", "runtime", "dev-runtime.out.log"));
});

test("allows additional startup time for a freshly rebuilt Windows runtime", () => {
  assert.equal(resolveDevRuntimeStartupTimeoutMs("win32"), 30_000);
  assert.equal(resolveDevRuntimeStartupTimeoutMs("linux"), 10_000);
});

test("runs Windows command shims through cmd.exe without using a shell string", () => {
  assert.deepEqual(
    resolveDevSpawnInvocation(
      "npm.cmd",
      ["--prefix", "apps/desktop", "run", "dev"],
      { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
      "win32",
    ),
    {
      command: "C:\\Windows\\System32\\cmd.exe",
      args: [
        "/d",
        "/s",
        "/c",
        "\"\"npm.cmd\" \"--prefix\" \"apps/desktop\" \"run\" \"dev\"\"",
      ],
      windowsVerbatimArguments: true,
    },
  );
});

test("runs native executables directly", () => {
  assert.deepEqual(
    resolveDevSpawnInvocation("node.exe", ["script.mjs"], {}, "win32"),
    {
      command: "node.exe",
      args: ["script.mjs"],
      windowsVerbatimArguments: false,
    },
  );
});

test("runs npm through its JavaScript entry point on Windows", () => {
  const npmCliPath = "C:\\Program Files\\nodejs\\node_modules\\corepack\\dist\\npm.js";
  assert.deepEqual(
    resolveNpmInvocation(
      ["--prefix", "apps/desktop", "run", "dev"],
      {
        platform: "win32",
        execPath: "C:\\Program Files\\nodejs\\node.exe",
        env: {},
        pathExists: (candidate) => candidate === npmCliPath,
      },
    ),
    {
      command: "C:\\Program Files\\nodejs\\node.exe",
      args: [
        npmCliPath,
        "--prefix",
        "apps/desktop",
        "run",
        "dev",
      ],
    },
  );
});

test("detached dev runtime does not inherit another runtime's shutdown controls", () => {
  const env = detachedDevRuntimeEnv(
    "\\\\.\\pipe\\ade-runtime-dev-test",
    "C:\\dev\\ADE",
    {
      ADE_RUNTIME_PARENT_PID: "1234",
      ADE_RUNTIME_IDLE_EXIT_MS: "5000",
      ADE_CHAT_SESSION_ID: "agent-chat",
      ADE_RUN_ID: "agent-run",
      ADE_STEP_ID: "agent-step",
      ADE_ATTEMPT_ID: "agent-attempt",
      ADE_OWNER_ID: "agent-owner",
      KEEP_ME: "yes",
    },
  );

  assert.equal(env.ADE_RUNTIME_PARENT_PID, undefined);
  // The inherited budget is dropped, not carried over. The detached dev brain
  // sets its own 20-minute default (DEV_RUNTIME_IDLE_EXIT_MS), so a caller's
  // arbitrary value can neither shorten nor lengthen its life.
  assert.equal(env.ADE_RUNTIME_IDLE_EXIT_MS, String(20 * 60 * 1000));
  assert.equal(env.ADE_CHAT_SESSION_ID, undefined);
  assert.equal(env.ADE_RUN_ID, undefined);
  assert.equal(env.ADE_STEP_ID, undefined);
  assert.equal(env.ADE_ATTEMPT_ID, undefined);
  assert.equal(env.ADE_OWNER_ID, undefined);
  assert.equal(env.KEEP_ME, "yes");
  assert.equal(env.ADE_RUNTIME_SOCKET_PATH, "\\\\.\\pipe\\ade-runtime-dev-test");
});

test("dev runtime env pairs a dev-only desktop bridge socket with the runtime socket", () => {
  const posix = devRuntimeEnv("/tmp/ade-runtime-x.sock", "/dev/ADE", {});
  assert.equal(posix.ADE_RUNTIME_SOCKET_PATH, "/tmp/ade-runtime-x.sock");
  assert.equal(posix.ADE_DESKTOP_BRIDGE_SOCKET_PATH, "/tmp/ade-runtime-x-bridge.sock");

  const windows = devRuntimeEnv("\\\\.\\pipe\\ade-runtime-dev-test", "C:\\dev\\ADE", {});
  assert.equal(windows.ADE_DESKTOP_BRIDGE_SOCKET_PATH, "\\\\.\\pipe\\ade-runtime-dev-test-bridge");
});

test("detached dev runtime keeps the cto role when launched from an agent shell", () => {
  // Observed live: a dev daemon spawned from an ADE agent terminal reported
  // defaultRole "agent" because the shell's session binding survived.
  const env = detachedDevRuntimeEnv(
    "/tmp/ade-runtime-dev-test.sock",
    "/dev/ADE",
    {
      ADE_DEFAULT_ROLE: "agent",
      ADE_CHAT_SESSION_ID: "agent-chat",
      ADE_PARENT_CHAT_SESSION_ID: "parent-chat",
      ADE_SPAWN_KIND: "subagent",
      ADE_BROWSER_ACTOR_TOKEN: "token",
      ADE_LANE_ID: "lane-1",
      ADE_PROJECT_ROOT: "/dev/ADE/.ade/worktrees/lane-1",
      ADE_WORKSPACE_ROOT: "/dev/ADE/.ade/worktrees/lane-1",
      ADE_HOME: "/Users/dev/.ade",
      CLAUDE_CONFIG_DIR: "/Users/dev/agent-home/provider-homes/claude/work",
      CODEX_HOME: "/Users/dev/.codex-custom",
      CLAUDECODE: "1",
      CLAUDE_CODE_ENTRYPOINT: "sdk-ts",
      ADE_PERF_RUN_ID: "perf-run-1",
      PATH: "/usr/bin",
    },
  );

  assert.equal(env.ADE_DEFAULT_ROLE, "cto");
  assert.equal(env.ADE_CHAT_SESSION_ID, undefined);
  assert.equal(env.ADE_PARENT_CHAT_SESSION_ID, undefined);
  assert.equal(env.ADE_SPAWN_KIND, undefined);
  assert.equal(env.ADE_BROWSER_ACTOR_TOKEN, undefined);
  assert.equal(env.ADE_LANE_ID, undefined);
  assert.equal(env.ADE_WORKSPACE_ROOT, undefined);
  // The daemon's own project root wins over the agent shell's worktree.
  assert.equal(env.ADE_PROJECT_ROOT, "/dev/ADE");
  assert.equal(env.CLAUDE_CONFIG_DIR, undefined);
  assert.equal(env.CODEX_HOME, "/Users/dev/.codex-custom");
  assert.equal(env.CLAUDECODE, undefined);
  assert.equal(env.CLAUDE_CODE_ENTRYPOINT, undefined);
  // Perf runs must still reach the daemon (chatTextProbe depends on it).
  assert.equal(env.ADE_PERF_RUN_ID, "perf-run-1");
  assert.equal(env.PATH, "/usr/bin");
});

/** A brain on a local TCP port that answers `runtimeInfo`, notes each method it is asked, and closes when told to shut down. */
async function startFakeBrain(t, runtimeInfo = {}) {
  const methods = [];
  const server = net.createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      while (true) {
        const lineEnd = buffer.indexOf("\n");
        if (lineEnd === -1) return;
        const line = buffer.slice(0, lineEnd).trim();
        buffer = buffer.slice(lineEnd + 1);
        if (!line) continue;
        const request = JSON.parse(line);
        methods.push(request.method);
        socket.write(`${JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          result: request.method === "ade/initialize"
            ? { runtimeInfo }
            : {},
        })}\n`);
        if (request.method === "shutdown") {
          socket.end();
          server.close();
        }
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const closed = new Promise((resolve) => server.once("close", resolve));
  t.after(() => {
    if (server.listening) server.close();
  });
  return { socketPath: `tcp://127.0.0.1:${server.address().port}`, methods, server, closed };
}

test("graceful dev runtime cleanup sends shutdown instead of hard exit", async (t) => {
  const brain = await startFakeBrain(t);
  await shutdownRuntime(brain.socketPath);
  await brain.closed;
  assert.deepEqual(brain.methods, ["ade/initialize", "shutdown"]);
});

test("an exclusive start neither uses nor stops a brain it did not start", async (t) => {
  // Its build and project are not this launch's, which any other start takes for a stale brain and stops.
  const brain = await startFakeBrain(t, { version: "0.0.1", pid: 4242 });
  await assert.rejects(ensureRuntime(brain.socketPath, null, { exclusive: true }), /already listening/);
  assert.deepEqual(brain.methods, []);

  // One that took the socket while this launch started its own answers with another pid.
  await assert.rejects(assertRuntimeProcess(brain.socketPath, 4243), /Another brain \(pid 4242\)/);
  await assert.rejects(assertRuntimeProcess(brain.socketPath, null), /Another brain/);
  assert.equal(await assertRuntimeProcess(brain.socketPath, 4242), 4242);
  assert.ok(!brain.methods.includes("shutdown"));
  assert.ok(brain.server.listening);
});

test("cleanup stops the brain it started, not one that took its socket since", async (t) => {
  const brain = await startFakeBrain(t, { pid: 4242 });
  await assert.rejects(shutdownRuntime(brain.socketPath, { pid: 4243 }), /now pid 4242, not 4243/);
  assert.deepEqual(brain.methods, ["ade/initialize"]);
  assert.ok(brain.server.listening);

  await shutdownRuntime(brain.socketPath, { pid: 4242 });
  await brain.closed;
  assert.deepEqual(brain.methods, ["ade/initialize", "ade/initialize", "shutdown"]);

  const unnamed = await startFakeBrain(t);
  await assert.rejects(shutdownRuntime(unnamed.socketPath, { pid: 4242 }), /now pid unknown/);
  assert.deepEqual(unnamed.methods, ["ade/initialize"]);
});

test("waiting for a started brain ends at one deadline, whatever stays silent", async (t) => {
  const brain = await startFakeBrain(t, { pid: 4242 });
  assert.equal(await waitForStartedRuntime(brain.socketPath, { brainPid: Promise.resolve(4242), timeoutMs: 5_000 }), 4242);
  assert.equal(await waitForStartedRuntime(brain.socketPath, { timeoutMs: 5_000 }), null);

  // The console host never names the brain under it.
  await assert.rejects(
    waitForStartedRuntime(brain.socketPath, { brainPid: new Promise(() => {}), timeoutMs: 100 }),
    /Timed out waiting to learn which process/,
  );
  // The brain takes the connection and never answers.
  const mute = net.createServer((socket) => socket.on("error", () => {}).resume());
  await new Promise((resolve) => mute.listen(0, "127.0.0.1", resolve));
  t.after(() => mute.close());
  await assert.rejects(
    waitForStartedRuntime(`tcp://127.0.0.1:${mute.address().port}`, { brainPid: 4242, timeoutMs: 100 }),
    /Timed out waiting for ADE dev runtime ade\/initialize/,
  );
});

test("stopping a launch ends the command it runs and what that started", async (t) => {
  const dir = tempDir("daex-dev-run-");
  const script = path.join(dir, "tree.cjs");
  // Both processes hold a connection, which closes when they are gone.
  fs.writeFileSync(script, `
    const [port, name] = process.argv.slice(2);
    require("node:net").connect(Number(port), "127.0.0.1").on("error", () => {}).write(name);
    if (name === "parent") require("node:child_process").spawn(process.execPath, [__filename, port, "child"], { stdio: "ignore" });
  `);
  const open = new Set();
  let onChange = () => {};
  const until = (done) => new Promise((resolve) => {
    onChange = () => { if (done()) resolve(); };
    onChange();
  });
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", (name) => {
      open.add(String(name));
      socket.once("close", () => { open.delete(String(name)); onChange(); });
      onChange();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());

  const events = new EventEmitter();
  const launch = runUntilInterrupted(
    (signal) => run(process.execPath, [script, String(server.address().port), "parent"], {}, { signal, graceMs: 200 }),
    { events, exit: () => assert.fail("one signal must not end the launcher itself") },
  );
  await until(() => open.size === 2);
  events.emit("SIGTERM");
  await assert.rejects(launch, isInterrupted);
  await until(() => open.size === 0);
  assert.equal(events.listenerCount("SIGTERM"), 0);

  // Stopped before it began: nothing starts.
  await assert.rejects(run(process.execPath, [script, "1", "parent"], {}, { signal: AbortSignal.abort() }), isInterrupted);
});

test("a Ctrl+C that ends the command first is a stop, and a command that fails by itself is not", async () => {
  const dir = tempDir("daex-dev-ctrl-c-");
  const [script, pidFile] = [path.join(dir, "command.cjs"), path.join(dir, "pid")];
  fs.writeFileSync(script, `
    require("node:fs").writeFileSync(process.argv[2], String(process.pid));
    if (process.argv[3] === "SIGINT") { setInterval(() => {}, 1000); process.kill(process.pid, "SIGINT"); }
    else process.exit(3);
  `);
  const command = (how, signal) => run(process.execPath, [script, pidFile, how], {}, { signal });

  const events = new EventEmitter();
  const launch = runUntilInterrupted((signal) => command("exit", signal), { events, exit: () => assert.fail("one signal") });
  const isGone = () => {
    const pid = fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, "utf8")) : 0;
    return pid > 0 && !isPidAlive(pid);
  };
  while (!isGone()) await new Promise(setImmediate);
  events.emit("SIGINT");
  await assert.rejects(launch, isInterrupted);

  await assert.rejects(command("exit", new AbortController().signal), /exited with code 3/);
  // Off Windows a command says that a signal ended it.
  if (process.platform !== "win32") await assert.rejects(command("SIGINT", new AbortController().signal), isInterrupted);

  // What a stop breaks in the launch is not a failure either.
  const broken = runUntilInterrupted((signal) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(new Error("socket closed")));
  }), { events });
  events.emit("SIGINT");
  await assert.rejects(broken, isInterrupted);
});

test("a second signal cleans up and leaves, and one Ctrl+C is one signal", async () => {
  const events = new EventEmitter();
  const seen = [];
  let end;
  const launch = runUntilInterrupted((signal) => {
    signal.addEventListener("abort", () => seen.push("aborted"));
    return new Promise((resolve) => { end = resolve; });
  }, { events, leaveNow: () => seen.push("cleaned up"), exit: (code) => seen.push(code) });
  events.emit("SIGINT");
  // npm passes on the Ctrl+C the terminal already sent.
  events.emit("SIGINT");
  assert.deepEqual(seen, ["aborted"]);
  events.emit("SIGTERM");
  assert.deepEqual(seen, ["aborted", "cleaned up", 130]);
  end();
  await launch;

  // Cleanup that fails still leaves.
  const codes = [];
  const failing = runUntilInterrupted(() => new Promise((resolve) => { end = resolve; }), {
    events,
    leaveNow: () => { throw new Error("busy"); },
    exit: (code) => codes.push(code),
  });
  events.emit("SIGINT");
  assert.throws(() => events.emit("SIGHUP"), /busy/);
  assert.deepEqual(codes, [130]);
  end();
  await failing;
});

test("an agent shell does not see a healthy cto daemon as stale", () => {
  // Regression: `runtimeMismatchReason` read the LAUNCHER's ADE_DEFAULT_ROLE
  // ("agent" in every ADE-hosted terminal) while the daemon's env is built from
  // the SANITIZED parent env (role stripped → "cto"). Every ensureRuntime()
  // therefore reported `default role cto != agent` and restarted a healthy
  // daemon — a shutdown/respawn loop on each dev command from an agent shell.
  const agentShellEnv = {
    ADE_DEFAULT_ROLE: "agent",
    ADE_CHAT_SESSION_ID: "agent-chat",
    PATH: "/usr/bin",
  };
  const healthyDaemon = {
    version: resolveDevAppVersion(),
    buildHash: computeRuntimeBuildHash(),
    defaultRole: "cto",
    projectRoot: null,
  };

  assert.equal(
    runtimeMismatchReason(healthyDaemon, { parentEnv: agentShellEnv }),
    null,
  );
  // The daemon env and the expectation are derived from the same sanitization.
  assert.equal(
    detachedDevRuntimeEnv("/tmp/ade-runtime-dev-test.sock", null, agentShellEnv)
      .ADE_DEFAULT_ROLE,
    "cto",
  );
  // A genuinely wrong role is still reported.
  assert.match(
    runtimeMismatchReason(
      { ...healthyDaemon, defaultRole: "agent" },
      { parentEnv: agentShellEnv },
    ) ?? "",
    /default role agent != cto/,
  );
});

test("isolation report names live sync only when this launch started the brain", () => {
  const previous = process.env.ADE_DEV_RUNTIME_SYNC;
  delete process.env.ADE_DEV_RUNTIME_SYNC;
  const chunks = [];
  const write = process.stdout.write;
  process.stdout.write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    printDevIsolationReport("/tmp/ade-runtime-dev.sock", "/work", { ownsRuntime: true });
    printDevIsolationReport("/tmp/ade-runtime-dev.sock", "/work", { ownsRuntime: false });
  } finally {
    process.stdout.write = write;
    if (previous === undefined) delete process.env.ADE_DEV_RUNTIME_SYNC;
    else process.env.ADE_DEV_RUNTIME_SYNC = previous;
  }
  const [owned, reused] = chunks.join("").split("[ade] dev isolation report").slice(1);
  assert.match(owned, /sync\s+: off \(--no-sync\)/);
  assert.doesNotMatch(owned, /left the process already on the socket/);
  assert.match(reused, /off \(--no-sync\) requested; this launch left the process already on the socket alone/);
});

test("only local runtimes may be auto-started or stopped", () => {
  assert.equal(canAutoStartRuntime("/tmp/ade-runtime-dev.sock"), true);
  assert.equal(canAutoStartRuntime("tcp://127.0.0.1:9999"), true);
  assert.equal(canAutoStartRuntime("tcp://localhost:9999"), true);
  assert.equal(canAutoStartRuntime("tcp://10.0.0.4:9999"), false);
  assert.equal(canAutoStartRuntime("tcp://runtime.internal:9999"), false);
});

test("a detached dev launch finds npm on Windows and hides the console", () => {
  const npmCliPath = "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js";
  const windows = resolveDetachedDevInvocation("npm", ["run", "dev:desktop"], {
    platform: "win32",
    execPath: "C:\\Program Files\\nodejs\\node.exe",
    env: {},
    pathExists: (candidate) => candidate === npmCliPath,
  });
  // Not a bare `npm`, which `spawn` cannot find without a shell on Windows.
  assert.equal(windows.command, "C:\\Program Files\\nodejs\\node.exe");
  assert.deepEqual(windows.args.slice(-2), ["run", "dev:desktop"]);
  assert.equal(windows.windowsHide, true);

  const batch = resolveDetachedDevInvocation("tool.cmd", ["--flag"], { platform: "win32", env: { ComSpec: "cmd.exe" } });
  assert.equal(batch.command, "cmd.exe");
  assert.equal(batch.windowsVerbatimArguments, true);

  const mac = resolveDetachedDevInvocation("npm", ["run", "dev:desktop"], { platform: "darwin" });
  assert.deepEqual(mac, { command: "npm", args: ["run", "dev:desktop"], windowsVerbatimArguments: false, windowsHide: true });
});

/* ── Per-lane dev user-data folders (scripts/dev-user-data.mjs) ──────────── */

const DAY_MS = 24 * 60 * 60 * 1000;
/** A pid that cannot be alive: above every platform's pid ceiling. */
const DEAD_PID = 999_999_999;

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function laneWorktree(projectRoot, name) {
  return path.join(projectRoot, ".ade", "worktrees", name);
}

function writeMarker(folder, marker) {
  fs.writeFileSync(path.join(folder, ".ade-dev-lane.json"), `${JSON.stringify(marker, null, 2)}\n`);
}

test("per-lane dev user data: the primary checkout keeps the shared folder, a lane gets its own", () => {
  const projectRoot = "/Users/dev/Projects/ADE";
  const laneRoot = laneWorktree(projectRoot, "my-lane-1234abcd");
  const appDataPath = tempDir("ade-dev-user-data-appdata-");

  assert.equal(laneSlugForWorktree(projectRoot), null);
  assert.equal(laneUserDataPath(projectRoot, appDataPath), null);
  assert.equal(prepareLaneUserData(projectRoot, { appDataPath }), null);

  assert.equal(laneSlugForWorktree(laneRoot), "my-lane-1234abcd");
  assert.equal(
    laneUserDataPath(laneRoot, appDataPath),
    path.join(appDataPath, "ade-desktop-dev-my-lane-1234abcd"),
  );
  assert.equal(
    prepareLaneUserData(laneRoot, { appDataPath }),
    path.join(appDataPath, "ade-desktop-dev-my-lane-1234abcd"),
  );

  const sharedFolder = path.join(appDataPath, "ade-desktop-dev");
  fs.mkdirSync(sharedFolder, { recursive: true });
  fs.writeFileSync(path.join(sharedFolder, "ade-state.json"), '{"recentProjects":["default"]}');
  const scratchHomeFolder = devDesktopUserDataFolder(projectRoot, {
    appDataPath,
    adeHome: "/Users/dev/.ade-agent-scratch",
    isDefaultHome: false,
  });
  const otherScratchHomeFolder = devDesktopUserDataFolder(projectRoot, {
    appDataPath,
    adeHome: "/Users/dev/.ade-test-scratch",
    isDefaultHome: false,
  });

  assert.ok(scratchHomeFolder);
  assert.notEqual(scratchHomeFolder, sharedFolder);
  assert.notEqual(scratchHomeFolder, otherScratchHomeFolder);
  assert.equal(fs.existsSync(path.join(scratchHomeFolder, "ade-state.json")), false);
});

test("per-lane dev user data: a long lane slug keeps its lane-id tail so two lanes never share a folder", () => {
  const projectRoot = "/Users/dev/Projects/ADE";
  const longName = `${"a".repeat(100)}-1111aaaa`;
  const otherName = `${"a".repeat(100)}-2222bbbb`;
  const slug = laneSlugForWorktree(laneWorktree(projectRoot, longName));
  const otherSlug = laneSlugForWorktree(laneWorktree(projectRoot, otherName));

  assert.ok(slug.length <= 80, `slug too long: ${slug.length}`);
  assert.ok(slug.endsWith("-1111aaaa"), `slug lost its lane-id tail: ${slug}`);
  assert.notEqual(slug, otherSlug);
});

test("per-lane dev user data: a new lane folder seeds ade-state.json from the shared folder once", () => {
  const projectRoot = "/Users/dev/Projects/ADE";
  const laneRoot = laneWorktree(projectRoot, "seed-lane-1111aaaa");
  const appDataPath = tempDir("ade-dev-user-data-seed-");
  fs.mkdirSync(path.join(appDataPath, "ade-desktop-dev"), { recursive: true });
  fs.writeFileSync(path.join(appDataPath, "ade-desktop-dev", "ade-state.json"), '{"seeded":true}');
  fs.writeFileSync(path.join(appDataPath, "ade-desktop-dev", "window-layout.json"), '{"ignored":true}');

  const folder = prepareLaneUserData(laneRoot, { appDataPath });
  assert.equal(fs.readFileSync(path.join(folder, "ade-state.json"), "utf8"), '{"seeded":true}');
  // Only the seeded files copy; other machine-local state starts fresh.
  assert.equal(fs.existsSync(path.join(folder, "window-layout.json")), false);
  // A second prepare does not overwrite the lane's own state.
  fs.writeFileSync(path.join(folder, "ade-state.json"), '{"seeded":false}');
  prepareLaneUserData(laneRoot, { appDataPath });
  assert.equal(fs.readFileSync(path.join(folder, "ade-state.json"), "utf8"), '{"seeded":false}');
});

test("per-lane dev user data: a held single-instance lock means the folder is in use", () => {
  const folder = tempDir("ade-dev-user-data-lock-");
  fs.symlinkSync(`devhost-${process.pid}`, path.join(folder, "SingletonLock"));
  assert.equal(userDataInUse(folder, "darwin"), true);

  // A symlink to `<host>-<pid>`: `existsSync` follows the dangling target.
  assert.equal(fs.lstatSync(path.join(folder, "SingletonLock")).isSymbolicLink(), true);
  fs.rmSync(path.join(folder, "SingletonLock"));
  fs.symlinkSync(`devhost-${DEAD_PID}`, path.join(folder, "SingletonLock"));
  assert.equal(userDataInUse(folder, "darwin"), false);
});

test("per-lane dev user data: prune removes a folder whose worktree is gone", () => {
  const appDataPath = tempDir("ade-dev-user-data-prune-");
  const folder = path.join(appDataPath, "ade-desktop-dev-gone-1111aaaa");
  fs.mkdirSync(folder, { recursive: true });
  writeMarker(folder, { worktreePath: laneWorktree("/p/ADE", "gone-1111aaaa"), lastUsedAt: new Date().toISOString() });

  const removed = pruneStaleDevUserData({ appDataPath });
  assert.equal(removed.length, 1);
  assert.equal(fs.existsSync(folder), false);
});

test("per-lane dev user data: prune leaves a folder whose launcher is still alive", () => {
  const appDataPath = tempDir("ade-dev-user-data-launcher-");
  const folder = path.join(appDataPath, "ade-desktop-dev-live-1111aaaa");
  fs.mkdirSync(folder, { recursive: true });
  // The worktree is gone, but the launcher that marked it is this process.
  writeMarker(folder, {
    worktreePath: laneWorktree("/p/ADE", "live-1111aaaa"),
    lastUsedAt: new Date().toISOString(),
    launcherPid: process.pid,
  });

  const entries = listDevUserDataFolders({ appDataPath });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].inUse, true);
  assert.equal(entries[0].stale, false);
  assert.deepEqual(pruneStaleDevUserData({ appDataPath }), []);
  assert.equal(fs.existsSync(folder), true);
});

test("per-lane dev user data: prune leaves a folder whose Electron lock is held", () => {
  const appDataPath = tempDir("ade-dev-user-data-held-");
  const folder = path.join(appDataPath, "ade-desktop-dev-held-1111aaaa");
  fs.mkdirSync(folder, { recursive: true });
  writeMarker(folder, { worktreePath: laneWorktree("/p/ADE", "held-1111aaaa"), lastUsedAt: new Date().toISOString() });
  fs.symlinkSync(`devhost-${process.pid}`, path.join(folder, "SingletonLock"));

  assert.deepEqual(pruneStaleDevUserData({ appDataPath }), []);
  assert.equal(fs.existsSync(folder), true);
});

test("per-lane dev user data: a folder re-stamped between list and delete is kept", () => {
  const appDataPath = tempDir("ade-dev-user-data-restamp-");
  const folder = path.join(appDataPath, "ade-desktop-dev-restamp-1111aaaa");
  const worktreePath = laneWorktree(appDataPath, "restamp-1111aaaa");
  fs.mkdirSync(folder, { recursive: true });
  fs.mkdirSync(worktreePath, { recursive: true });
  writeMarker(folder, { worktreePath, lastUsedAt: new Date(Date.now() - 31 * DAY_MS).toISOString() });
  // Stale on this read: the worktree exists but the folder is past the idle window.
  assert.equal(listDevUserDataFolders({ appDataPath })[0].stale, true);

  // A lane starts on it after the list: its launcher re-stamps the marker.
  writeMarker(folder, {
    worktreePath,
    lastUsedAt: new Date().toISOString(),
    launcherPid: DEAD_PID,
  });
  assert.equal(removeIfStillStale(folder), false);
  assert.equal(fs.existsSync(folder), true);
});

test("per-lane dev user data: a half-deleted folder is never listed or pruned", () => {
  const appDataPath = tempDir("ade-dev-user-data-deleting-");
  const folder = path.join(appDataPath, "ade-desktop-dev-x-1111aaaa.deleting-123-456");
  fs.mkdirSync(folder, { recursive: true });

  assert.deepEqual(listDevUserDataFolders({ appDataPath }), []);
  assert.equal(fs.existsSync(folder), true);
});

test("per-lane dev user data: an unmarked folder stamped before deletion is kept", () => {
  const appDataPath = tempDir("ade-dev-user-data-unmarked-");
  const idle = path.join(appDataPath, "ade-desktop-dev-idle-2222bbbb");
  fs.mkdirSync(idle, { recursive: true });
  // Unmarked and idle: the removal is the whole point of --include-unmarked.
  assert.equal(removeUnmarkedIfIdle(idle), true);
  assert.equal(fs.existsSync(idle), false);

  // A launcher stamps the folder after the list was read. The marker now makes
  // it not ours to remove, even though it carried none when listed.
  const stamped = path.join(appDataPath, "ade-desktop-dev-handmade-1111aaaa");
  fs.mkdirSync(stamped, { recursive: true });
  writeMarker(stamped, {
    worktreePath: laneWorktree("/p/ADE", "handmade-1111aaaa"),
    lastUsedAt: new Date().toISOString(),
  });
  assert.equal(removeUnmarkedIfIdle(stamped), false);
  assert.equal(fs.existsSync(stamped), true);
});

test("the harness runs only on scratch folders, never on a real DAEX home or app data", () => {
  const tmp = tempDir("daex-harness-paths-");
  const homeDir = path.join(tmp, "person");
  fs.mkdirSync(path.join(homeDir, ".daex"), { recursive: true });
  const scratch = path.join(tmp, "scratch");
  const check = (adeHome, userData, { env = {}, ...options } = {}) => assertHarnessIsolationPaths({
    env: {
      ADE_HOME: adeHome,
      ADE_DESKTOP_USER_DATA_PATH: userData,
      ADE_TOOLS_ROOT: path.join(scratch, "tools"),
      ADE_COMPILE_CACHE_DIR: path.join(scratch, "compile-cache"),
      ...env,
    },
    checkoutRoot: repoRoot,
    homeDirs: [homeDir],
    ...options,
  });

  // Neither folder has to exist yet.
  const good = { adeHome: path.join(scratch, "home"), userDataPath: path.join(scratch, "app") };
  assert.deepEqual(check(good.adeHome, good.userDataPath), good);

  assert.throws(() => check(undefined, good.userDataPath), /needs ADE_HOME/);
  assert.throws(() => check(good.adeHome, " "), /needs ADE_DESKTOP_USER_DATA_PATH/);
  assert.throws(() => check("scratch/home", good.userDataPath), /full path/);
  assert.throws(() => check(good.adeHome, good.userDataPath, { env: { ADE_TOOLS_ROOT: "" } }), /needs ADE_TOOLS_ROOT/);

  const linked = path.join(tmp, "linked");
  // A junction needs no rights on Windows; elsewhere this is a plain symlink.
  fs.symlinkSync(path.join(homeDir, ".daex"), linked, "junction");
  const appData = electronAppDataPath({ env: {}, homeDir });
  const refused = [
    ...[".ade", ".daex", ".ade-alpha", ".daex-alpha", ".daex-dev-first-run"].map((name) => path.join(homeDir, name)),
    path.join(homeDir, ".daex", "nested", "home"),
    linked,
    path.join(linked, "home"),
    homeDir,
    appData,
    path.join(appData, "ade-desktop-dev"),
    path.join(appData, "ade-desktop-alpha"),
    ...(process.platform === "linux" ? [] : [path.join(homeDir, ".DAEX", "home")]),
  ];
  for (const folder of refused) {
    assert.throws(() => check(folder, good.userDataPath), /refuses ADE_HOME/, folder);
    assert.throws(() => check(good.adeHome, folder), /refuses ADE_DESKTOP_USER_DATA_PATH/, folder);
    // The app reads `DAEX_X` over `ADE_X`, so a good `ADE_HOME` does not excuse it.
    assert.throws(() => check(good.adeHome, good.userDataPath, { env: { DAEX_HOME: folder } }), /refuses ADE_HOME/, folder);
  }
  assert.throws(() => check(path.join(repoRoot, "scratch"), good.userDataPath), /DAEX checkout/);

  // Compiled code: the folder Node itself reads, and DAEX's own in the user's cache folder.
  const caches = {
    win32: path.join(homeDir, "AppData", "Local", "ADE"),
    darwin: path.join(homeDir, "Library", "Caches", "ADE"),
  }[process.platform] ?? path.join(homeDir, ".cache", "ade");
  for (const folder of [path.join(homeDir, ".daex", "compile-cache"), path.join(caches, "compile-cache")]) {
    for (const name of ["NODE_COMPILE_CACHE", "ADE_COMPILE_CACHE_DIR", "DAEX_COMPILE_CACHE_DIR"]) {
      assert.throws(() => check(good.adeHome, good.userDataPath, { env: { [name]: folder } }), /Harness mode refuses/, `${name} ${folder}`);
    }
  }
  check(good.adeHome, good.userDataPath, { env: { NODE_COMPILE_CACHE: path.join(scratch, "compile-cache") } });

  // A brain's socket in a real home is that home's brain.
  const socketIn = (socket) => check(good.adeHome, good.userDataPath, { env: { ADE_RPC_SOCKET_PATH: socket } });
  assert.throws(() => socketIn(path.join(homeDir, ".daex", "sock", "ade.sock")), /refuses ADE_RPC_SOCKET_PATH/);
  assert.throws(() => socketIn(path.join(appData, "ade.sock")), /refuses ADE_RPC_SOCKET_PATH/);
  const hash = "0123456789abcdef";
  for (const pipe of [
    ...["stable", "beta", "alpha", "dev", "custom"].map((channel) => `\\\\.\\pipe\\ade-runtime-${channel}-${hash}`),
    `\\\\.\\pipe\\ade-desktop-bridge-stable-${hash}`,
    `//./PIPE/ADE-Runtime-Stable-${hash.toUpperCase()}`,
    `\\\\.\\pipe\\ade-runtime-stable-${hash}-1.2.154-beta.6-0a1b2c3d4e5f`,
    // Other ways to reach the same pipe on this computer.
    ...["localhost", "127.0.0.1", "SOME-PC", "?"].map((host) => `\\\\${host}\\pipe\\ade-runtime-stable-${hash}`),
    `\\\\.\\pipe\\x\\..\\ade-runtime-stable-${hash}\\`,
    // What a shell leaves of it, which the CLI repairs before it connects.
    `\\.pipeade-runtime-stable-${hash}`,
    `\\.\\pipe\\ade-runtime-stable-${hash}`,
    `/./pipe/ade-runtime-stable-${hash}`,
  ]) {
    // Only Windows turns one slash in front into a pipe.
    if (pipe.startsWith("/./") && process.platform !== "win32") continue;
    assert.throws(() => socketIn(pipe), /pipe of an installed DAEX/, pipe);
    assert.throws(() => check(good.adeHome, good.userDataPath, { env: { ADE_RPC_URL: pipe } }), /refuses ADE_RPC_URL/, pipe);
  }
  assert.throws(
    () => check(good.adeHome, good.userDataPath, { env: { ADE_RPC_URL: path.join(homeDir, ".daex", "sock", "ade.sock") } }),
    /refuses ADE_RPC_URL/,
  );
  const devPipes = ["/tmp/ade-runtime-dev.sock", "/tmp/ade-runtime-first-run.sock", `/tmp/ade-runtime-harness-${hash}.sock`]
    .map((socket) => onWindows(socket))
    .flatMap((pipe) => [pipe, devDesktopBridgeSocketPath(pipe, "win32", WINDOWS_ENV)]);
  for (const socket of [path.join(scratch, "ade.sock"), "tcp://127.0.0.1:1", ...devPipes]) socketIn(socket);
  // Electron's own answer counts too, wherever it is.
  const moved = path.join(tmp, "moved-app-data");
  assert.throws(() => check(good.adeHome, path.join(moved, "ade-desktop"), { appDataPath: moved }), /app data folder/);
});

test("the harness opens no project that leads to a person's DAEX database", (t) => {
  const tmp = fs.realpathSync.native(tempDir("daex-harness-project-"));
  const harnessRoot = path.join(tmp, "harness");
  const check = (project, launchId) => assertHarnessIsolationPaths({
    env: {
      [HARNESS_LAUNCH_ID_NAME]: launchId,
      ADE_HOME: path.join(harnessRoot, "home"),
      ADE_DESKTOP_USER_DATA_PATH: path.join(harnessRoot, "app"),
      ADE_TOOLS_ROOT: path.join(harnessRoot, "tools"),
      ADE_COMPILE_CACHE_DIR: path.join(harnessRoot, "compile-cache"),
      ADE_PROJECT_ROOT: project,
    },
    checkoutRoot: repoRoot,
  });
  const folder = (...parts) => {
    const dir = path.join(tmp, ...parts);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  const withDatabase = (project, home = ".ade") => {
    fs.mkdirSync(path.join(project, home), { recursive: true });
    fs.writeFileSync(path.join(project, home, "ade.db"), "");
    return project;
  };
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, stdio: "ignore" });

  const plain = withDatabase(folder("plain"), ".daex");
  const real = withDatabase(folder("real"));
  git(real, "init");
  git(real, "commit", "--allow-empty", "-m", "first");
  const linked = path.join(tmp, "linked");
  git(real, "worktree", "add", linked);
  const throwaway = folder("throwaway");
  git(throwaway, "init");

  check(throwaway);
  check(folder("empty"));
  for (const project of [plain, folder("plain", "src", "deep"), folder("real", ".ade", "worktrees", "lane"), folder("real", "src"), linked]) {
    assert.throws(() => check(project), /already keeps a database/, project);
  }
  assert.throws(() => check(path.join(repoRoot, "apps")), /DAEX checkout/);
  assert.throws(() => check(path.join(os.homedir(), ".daex")), /refuses ADE_PROJECT_ROOT/);
  assert.throws(() => check(path.join(tmp, "missing")), /does not exist/);

  // What a Git hook or a shell set for Git says nothing about the project.
  for (const [name, value] of [
    ["GIT_DIR", path.join(throwaway, ".git")],
    // With it, Git finds no checkout from a subfolder of this one.
    ["GIT_CEILING_DIRECTORIES", throwaway],
  ]) {
    const previous = process.env[name];
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
    process.env[name] = value;
    assert.throws(() => check(linked), /already keeps a database/, name);
    check(folder("throwaway", "src"));
  }

  const unreadable = folder("unreadable");
  fs.writeFileSync(path.join(unreadable, ".git"), `gitdir: ${path.join(tmp, "gone")}\n`);
  assert.throws(() => check(folder("unreadable", "src")), /Git could not read/);

  // A harness's own project opens again, but only in a folder a harness made.
  const own = withDatabase(folder("harness", "project"));
  assert.throws(() => check(own), /already keeps a database/);
  fs.writeFileSync(path.join(harnessRoot, HARNESS_MARKER), "{}");
  check(own);
  assert.throws(() => check(plain), /already keeps a database/);

  // So does one outside that passed when the running launch started: DAEX has made its database there since.
  const approve = (project) => fs.writeFileSync(
    path.join(harnessRoot, HARNESS_MARKER),
    JSON.stringify({ approvedProjectRoot: project, databases: [], launchId: "running" }),
  );
  withDatabase(throwaway);
  assert.throws(() => check(throwaway, "running"), /already keeps a database/);
  approve(throwaway);
  check(throwaway, "running");
  for (const launchId of [undefined, "", "another"]) assert.throws(() => check(throwaway, launchId), /already keeps a database/);
  // That folder only: neither one in it or beside it, nor one with a person's database above it.
  for (const other of [folder("throwaway", "src"), plain]) assert.throws(() => check(other, "running"), /already keeps a database/);
  const nested = withDatabase(folder("plain", "nested"));
  approve(nested);
  assert.throws(() => check(nested, "running"), /already keeps a database/);
  // A link put in its place leads to a project nobody approved.
  const swapped = path.join(tmp, "swapped");
  fs.symlinkSync(plain, swapped, "junction");
  approve(swapped);
  assert.throws(() => check(swapped, "running"), /already keeps a database/);
});

test("a harness launch keeps nothing of the shell's DAEX, and refuses what is not scratch", async () => {
  const tmp = tempDir("daex-harness-launch-");
  const harnessRoot = path.join(tmp, "root");
  const env = {
    PATH: "kept",
    ADE_DEV_NO_WATCH: "1",
    ADE_ACCOUNT_TOKEN: "secret",
    DAEX_ACCOUNT_TOKEN: "secret",
    DAEX_HOME: path.join(os.homedir(), ".daex"),
    ADE_PROJECT_ROOT: tmp,
    ADE_RPC_SOCKET_PATH: "/tmp/real.sock",
    ADE_DEV_RUNTIME_SYNC: "1",
    ADE_DEV_HARNESS: "1",
    // The terminal of an installed DAEX names the cache in the user's own folder.
    NODE_COMPILE_CACHE: path.join(os.homedir(), ".daex", "compile-cache"),
  };
  const harness = await prepareHarness({ harnessRoot, env });
  assert.deepEqual(env, {
    PATH: "kept",
    ADE_DEV_NO_WATCH: "1",
    ADE_DEV_ALLOW_ALT_HOME: "1",
    ADE_TOOLS_ROOT: path.join(harnessRoot, "tools"),
    ADE_COMPILE_CACHE_DIR: path.join(harnessRoot, "compile-cache"),
    NODE_COMPILE_CACHE: path.join(harnessRoot, "compile-cache"),
    ADE_HOME: path.join(harnessRoot, "home"),
    ADE_DESKTOP_USER_DATA_PATH: path.join(harnessRoot, "desktop-app"),
  });
  assert.equal(harness.projectRoot, path.join(harnessRoot, "project"));
  assert.equal(harness.home, true);

  const used = path.join(tmp, "used");
  fs.mkdirSync(path.join(used, ".ade"), { recursive: true });
  fs.writeFileSync(path.join(used, ".ade", "ade.db"), "");
  await assert.rejects(prepareHarness({ harnessRoot, projectRoot: used, env: {} }), /already keeps a database/);
  await assert.rejects(prepareHarness({ harnessRoot, projectRoot: path.join(repoRoot, "apps"), env: {} }), /DAEX checkout/);
  await assert.rejects(
    prepareHarness({ harnessRoot, socketPath: path.join(os.homedir(), ".ade", "sock", "ade.sock"), env: {} }),
    /refuses ADE_DEV_RUNTIME_SOCKET_PATH/,
  );
  // A folder with someone's files in it is not scratch.
  await assert.rejects(prepareHarness({ harnessRoot: used, env: {} }), /already holds files/);

  // An empty path is a mistake in a script, not a request for a folder that is deleted afterwards.
  await assert.rejects(prepareHarness({ harnessRoot: " ", env: {} }), /--harness-root requires a path/);
  await assert.rejects(prepareHarness({ harnessRoot, projectRoot: "", env: {} }), /--project-root requires a path/);
  assert.equal((await prepareHarness({ harnessRoot, socketPath: " ", env: {} })).socketPath, harness.socketPath);
  for (const flag of ["--harness-root", "--project-root", "--socket"]) {
    for (const spelled of [[`${flag}=`], [`${flag}= `], [flag]]) {
      const run = spawnSync(process.execPath, [path.join(repoRoot, "scripts", "dev-desktop.mjs"), "--harness", ...spelled], { encoding: "utf8" });
      assert.equal(run.status, 1, spelled[0]);
      assert.ok(run.stderr.includes(`${flag} requires a path.`), run.stderr);
    }
  }
});

test("a harness project passes again on every restart, inside its folder or not", async () => {
  const tmp = tempDir("daex-harness-restart-");
  const harnessRoot = path.join(tmp, "root");
  const outside = path.join(tmp, "throwaway");
  fs.mkdirSync(outside);
  // Not there yet: a harness makes a folder in its own root.
  const inside = path.join(harnessRoot, "projects", "one");
  const makeDatabase = (projectRoot) => {
    const file = path.join(projectRoot, ".ade", "ade.db");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Beside the old one first, so the file system cannot give both the same number.
    fs.writeFileSync(`${file}.new`, "");
    fs.renameSync(`${file}.new`, file);
  };
  const launch = async (projectRoot) => {
    const env = {};
    const harness = await prepareHarness({ harnessRoot, projectRoot, env });
    assert.equal(harness.projectRoot, projectRoot);
    return { ...harness, restart: () => assertHarnessIsolationPaths({ env: { ...env, ADE_PROJECT_ROOT: projectRoot }, checkoutRoot: repoRoot }) };
  };
  for (const projectRoot of [inside, outside]) {
    const first = await launch(projectRoot);
    // The brain opens the project before the first rebuild restarts Electron, which checks again.
    makeDatabase(projectRoot);
    first.restart();
    first.finish(true);
    (await launch(projectRoot)).finish(true);
  }
  // A folder in it is another project, with a database above it, and asking for one costs the first nothing.
  fs.mkdirSync(path.join(outside, "src"));
  await assert.rejects(launch(path.join(outside, "src")), /already keeps a database/);
  (await launch(outside)).finish(true);

  // Another database in its place is not the one the harness made.
  makeDatabase(outside);
  await assert.rejects(launch(outside), /already keeps a database/);
  // Nor is one made after a launch that failed before it had any.
  fs.rmSync(path.join(outside, ".ade"), { recursive: true });
  const failed = await launch(outside);
  failed.finish(false);
  makeDatabase(outside);
  assert.throws(() => failed.restart(), /already keeps a database/);
  await assert.rejects(launch(outside), /already keeps a database/);

  // Outside, it is a typing mistake. And a refused launch leaves nothing that makes the next one fail.
  await assert.rejects(prepareHarness({ harnessRoot, projectRoot: path.join(tmp, "missing"), env: {} }), /does not exist/);
  const refused = path.join(tmp, "refused");
  await assert.rejects(
    prepareHarness({
      harnessRoot: refused,
      projectRoot: path.join(refused, "one"),
      socketPath: path.join(os.homedir(), ".ade", "sock", "ade.sock"),
      env: {},
    }),
    /refuses ADE_DEV_RUNTIME_SOCKET_PATH/,
  );
  assert.equal(fs.existsSync(refused), false);
});

test("Electron's entry keeps a harness out of the user's compile cache", () => {
  const app = tempDir("daex-electron-entry-");
  fs.copyFileSync(path.join(repoRoot, "apps", "desktop", "electron.cjs"), path.join(app, "electron.cjs"));
  fs.mkdirSync(path.join(app, "dist", "main"), { recursive: true });
  fs.writeFileSync(
    path.join(app, "dist", "main", "bootShim.cjs"),
    'exports.bootDesktop = () => console.log(JSON.stringify(require("node:module").getCompileCacheDir() ?? null));\n',
  );
  const person = path.join(app, "person");
  const cacheOf = (env) => {
    const { NODE_COMPILE_CACHE: _cache, NODE_DISABLE_COMPILE_CACHE: _off, ...shell } = process.env;
    for (const name of Object.keys(shell)) if (/^(?:ADE|DAEX)_/i.test(name)) delete shell[name];
    const { stdout, stderr } = spawnSync(process.execPath, [path.join(app, "electron.cjs")], {
      encoding: "utf8",
      env: { ...shell, HOME: person, USERPROFILE: person, LOCALAPPDATA: path.join(person, "Local"), XDG_CACHE_HOME: path.join(person, ".cache"), ...env },
    });
    assert.equal(stderr, "");
    return JSON.parse(stdout);
  };
  const isIn = (dir, folder) => fs.realpathSync.native(dir).startsWith(fs.realpathSync.native(folder) + path.sep);

  const [one, two] = [path.join(app, "one"), path.join(app, "two")];
  // Not even a folder named for it: nothing has checked yet that it is scratch.
  for (const flag of ["ADE_DEV_HARNESS", "DAEX_DEV_HARNESS"]) {
    for (const env of [{}, { ADE_COMPILE_CACHE_DIR: one }, { DAEX_COMPILE_CACHE_DIR: two }]) {
      assert.equal(cacheOf({ [flag]: "1", ...env }), null, flag);
    }
  }
  for (const folder of [person, one, two]) assert.equal(fs.existsSync(folder), false, folder);
  assert.ok(isIn(cacheOf({ ADE_COMPILE_CACHE_DIR: one, DAEX_COMPILE_CACHE_DIR: two }), two));
  assert.ok(isIn(cacheOf({}), person));
});

test("the TypeScript 7 wrapper finds a hoisted compiler and keeps one build info per tsconfig", () => {
  const root = fs.realpathSync.native(tempDir("ade-ts7-sized-"));
  const web = path.join(root, "apps", "web");
  fs.mkdirSync(web, { recursive: true });
  fs.mkdirSync(path.join(root, "scripts"));
  for (const name of ["run-ts7-sized.mjs", "run-node-sized.mjs"]) {
    fs.copyFileSync(new URL(name, import.meta.url), path.join(root, "scripts", name));
  }
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ devDependencies: { "typescript-native": "7" } }));
  const tscIn = (cwd, ...args) => spawnSync(process.execPath, [path.join(root, "scripts", "run-ts7-sized.mjs"), ...args], {
    cwd,
    encoding: "utf8",
  });

  const missing = tscIn(web, "-p", "tsconfig.json");
  assert.equal(missing.status, 1);
  assert.ok(missing.stderr.includes(`Run npm install in ${root}.`), missing.stderr);

  // The Workers workspace's compiler is hoisted to the repo root.
  const bin = path.join(root, "node_modules", "typescript-native", "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "tsc"), "console.log(JSON.stringify(process.argv.slice(2)));\n");
  fs.writeFileSync(path.join(bin, "..", "package.json"), JSON.stringify({ type: "module" }));
  const argsOf = (...args) => JSON.parse(tscIn(web, ...args).stdout);
  const buildInfo = (...args) => {
    const passed = argsOf(...args);
    return path.basename(passed[passed.indexOf("--tsBuildInfoFile") + 1]);
  };
  assert.match(buildInfo("-p", "tsconfig.json"), /^apps-web__tsconfig-[a-f0-9]{8}\.tsbuildinfo$/);
  const api = buildInfo("--project=./api/tsconfig.json");
  assert.match(api, /^apps-web__api-tsconfig-[a-f0-9]{8}\.tsbuildinfo$/);
  assert.equal(buildInfo("-p", "api"), api);
  assert.notEqual(buildInfo("-p", "api-tsconfig.json"), api);
  // tsc takes no option written with `=`, and an explicit choice is the only one passed.
  assert.deepEqual(argsOf("--incremental=false"), ["--incremental", "false"]);
  assert.deepEqual(argsOf("--incremental=false", "--pretty=false", "--outDir=a=b"), ["--incremental", "false", "--pretty", "false", "--outDir", "a=b"]);
  assert.deepEqual(argsOf("--incremental", "--tsBuildInfoFile=x.tsbuildinfo"), ["--incremental", "--tsBuildInfoFile", "x.tsbuildinfo"]);
  // `tsc -b` refuses a build info file (TS5094), and these check no project.
  for (const flag of ["-b", "--build", "-v", "--version", "-h", "--help", "--all", "--init", "--showConfig"]) {
    assert.deepEqual(argsOf(flag), [flag]);
  }

  // Reached by a link from outside, it is the same project with the same compiler and build info.
  const linked = path.join(fs.realpathSync.native(tempDir("ade-ts7-linked-")), "web");
  fs.symlinkSync(web, linked, "junction");
  const viaLink = tscIn(linked, "-p", "tsconfig.json");
  assert.equal(viaLink.stdout, tscIn(web, "-p", "tsconfig.json").stdout, viaLink.stderr);
});
