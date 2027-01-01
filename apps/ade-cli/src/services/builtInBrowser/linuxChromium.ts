import { spawn } from "node:child_process";
import fs from "node:fs";
import type { Readable, Writable } from "node:stream";
import { isRecord } from "../../../../desktop/src/shared/agentObservationNormalizers";
import { AdeExpectedError, carryExpected } from "../../../../desktop/src/shared/expectedError";
import { redactBuiltInBrowserConsoleMessage } from "../../../../desktop/src/main/services/builtInBrowser/builtInBrowserCapabilities";
import type { Logger } from "../../../../desktop/src/main/services/logging/logger";
import { CdpClient } from "../../../../desktop/src/main/services/shared/cdpClient";
import { withDeadline } from "../../../../desktop/src/main/services/shared/withTimeout";
import { resolveHeadlessChromiumBinary } from "../../../../desktop/src/main/services/scenes/headlessScenePreviewRenderer";

// The brain can be killed without running any JS exit handlers. A private
// supervisor owns the profile and watches stdin for EOF, including SIGKILL of
// its parent. Become a Linux child subreaper before spawn: Chromium helpers
// can start new process groups and a container's PID 1 may not reap orphans.
// Only signal our own unreaped children, never a PID from a profile or argv.
export const SUPERVISE = String.raw`
import ctypes, os, select, signal, subprocess, sys, tempfile, time
if ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) != 0: # PR_SET_CHILD_SUBREAPER
    sys.exit("Cannot supervise Chromium children")

def private_profile():
    # Linux sun_path has 108 bytes including NUL. Leave room for /dc-XXXXXXXX
    # and Chromium's /org.chromium.Chromium.XXXXXX/SingletonSocket suffix.
    for root in (os.environ.get("TMPDIR"), "/tmp", "/var/tmp"):
        if not root or not os.path.isabs(root): continue
        root = os.path.realpath(root)
        if len(os.fsencode(root)) > 40: continue
        try: return tempfile.TemporaryDirectory(dir=root, prefix="dc-")
        except OSError: continue
    sys.exit("Chromium needs a writable /tmp, /var/tmp or TMPDIR with a path of at most 40 bytes.")

with private_profile() as profile:
    # Chromium also places singleton sockets and scratch files in TMPDIR.
    env = dict(os.environ, HOME=profile, XDG_CONFIG_HOME=profile, XDG_CACHE_HOME=profile, TMPDIR=profile)
    fds = (3, 4) if "--remote-debugging-pipe" in sys.argv else ()
    browser = subprocess.Popen([*sys.argv[1:], "--user-data-dir="+profile, "about:blank"],
        env=env, stdin=subprocess.DEVNULL, pass_fds=fds, start_new_session=True)
    for fd in fds: os.close(fd)
    children = "/proc/self/task/%d/children" % os.getpid()
    def reap_helpers(stopping=False):
        try:
            with open(children) as tasks: pids = tasks.read().split()
        except FileNotFoundError:
            return False
        for task in pids:
            pid = int(task)
            if pid == browser.pid: continue  # Only Popen reaps the group leader.
            try:
                # gVisor also lists threads and stale tasks. A zero result
                # proves this PID is our still-live, unreaped child.
                done, _ = os.waitpid(pid, os.WNOHANG)
                if stopping and not done: os.kill(pid, signal.SIGKILL)
            except (ChildProcessError, ProcessLookupError, FileNotFoundError):
                continue
        return bool(pids)

    def signal_group(sig):
        # start_new_session made the unreaped leader the owner of this PGID.
        try: os.killpg(browser.pid, sig)
        except ProcessLookupError: pass

    try:
        while browser.poll() is None:
            if select.select([0], [], [], 1)[0]: break
            reap_helpers()
        else:
            sys.exit("Chromium exited unexpectedly (status %d)" % browser.returncode)
    finally:
        if browser.returncode is None:
            signal_group(signal.SIGTERM)
            try: browser.wait(timeout=1)
            except subprocess.TimeoutExpired:
                signal_group(signal.SIGKILL)
        # Successive generations (including helpers in new sessions) are
        # adopted as their parents exit. Never block on a single task.
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline:
            browser.poll()
            if not reap_helpers(stopping=True) and browser.returncode is not None: break
            time.sleep(0.02)
`;

export type LinuxChromium = {
  client: CdpClient;
  close: () => Promise<void>;
};

function requireChromium(binary: string | null = resolveHeadlessChromiumBinary(process.env.ADE_HEADLESS_CHROMIUM)) {
  if (process.getuid?.() === 0) {
    throw new AdeExpectedError("Chromium could not start its sandbox. Run as a non-root user with the Chromium sandbox available.", "environment");
  }
  if (!binary || !binary.startsWith("/") || !fs.statSync(binary, { throwIfNoEntry: false })?.isFile()) {
    throw new AdeExpectedError("Install Chromium or Google Chrome on this Linux machine, or set DAEX_CHROMIUM_PATH to its executable.", "environment");
  }
  try {
    fs.accessSync(binary, fs.constants.X_OK);
    fs.accessSync("/usr/bin/python3", fs.constants.X_OK);
  } catch {
    throw new AdeExpectedError("Headless browsing needs an executable Chromium or Google Chrome and Python 3 on this Linux machine.", "environment");
  }
  return binary;
}

/** Check prerequisites without allocating a profile or starting a browser. */
export function linuxChromiumAvailable(): boolean {
  if (process.platform !== "linux" || process.getuid?.() === 0) return false;
  try {
    requireChromium();
    return true;
  } catch {
    return false;
  }
}

export async function launchLinuxChromium(args: {
  cloud: boolean;
  signal: AbortSignal;
  logger?: Pick<Logger, "warn">;
  binary?: string | null;
  startupMs?: number;
}): Promise<LinuxChromium> {
  args.signal.throwIfAborted();
  const binary = requireChromium(args.binary);

  const supervisor = spawn("/usr/bin/python3", [
    "-I", "-c", SUPERVISE, binary, "--headless=new", "--disable-dev-shm-usage",
    "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
    "--disable-extensions", "--disable-sync", "--password-store=basic", "--window-size=1280,800",
    "--host-resolver-rules=MAP metadata.google.internal ~NOTFOUND, MAP metadata.goog ~NOTFOUND",
    ...(args.cloud ? ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0"] : ["--remote-debugging-pipe"]),
  ], {
    detached: true,
    cwd: "/",
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", LANG: process.env.LANG, TMPDIR: process.env.TMPDIR },
    stdio: args.cloud ? ["pipe", "ignore", "pipe"] : ["pipe", "ignore", "pipe", "pipe", "pipe"],
  });
  let stderr = "";
  let started = false;
  let unexpectedDisconnect = false;
  // Never log page console output or the DevTools endpoint. Redact per
  // line so a noisy startup cannot push the final traceback past the cap.
  const redact = (line: string) => redactBuiltInBrowserConsoleMessage(line.replace(/(?:wss?|https?):\/\/\S+/gi, "[url]"));
  const diagnostic = () => stderr.split(/[\r\n]+/)
    .filter((line) => !/:CONSOLE\b|DevTools listening on/i.test(line))
    .filter((line) => !started || /^(?:\w+(?:Error|Exception):|Chromium exited unexpectedly)|:FATAL:/.test(line))
    .map(redact)
    .join(" ").replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(-1200);
  // A surviving helper may still hold inherited stderr or CDP pipes open.
  // Once the supervisor exits, allow buffered diagnostics to drain, then
  // close our ends so the child's "close" event cannot wait on that helper.
  let drain: NodeJS.Timeout | undefined;
  supervisor.once("exit", () => {
    drain = setTimeout(() => {
      for (const stream of supervisor.stdio) stream?.destroy();
    }, 250);
    drain.unref?.();
  });
  const ended = new Promise<void>((resolve) => supervisor.once("close", (code, signal) => {
    clearTimeout(drain);
    resolve();
    if (started && (unexpectedDisconnect || code !== 0)) {
      args.logger?.warn("built_in_browser.linux_chromium_exit", { code, signal, detail: diagnostic() });
    }
  }));
  const abort = new AbortController();
  const stop = () => {
    abort.abort();
    supervisor.stdin?.destroy();
  };
  args.signal.addEventListener("abort", stop, { once: true });
  void ended.then(() => args.signal.removeEventListener("abort", stop));
  const close = async () => {
    stop();
    await ended;
  };
  try {
    const exited = new Promise<never>((_, reject) => {
      supervisor.once("error", reject);
      void ended.then(() => reject(/sandbox|namespace/i.test(stderr)
        ? new AdeExpectedError("Chromium could not start its sandbox. Run as a non-root user with the Chromium sandbox available.", "environment")
        : new Error("Chromium exited before CDP was ready. Check the Linux Chromium installation and its shared libraries.")));
    });
    const ready = new Promise<CdpClient>((resolve) => {
      let connected = false;
      supervisor.stderr!.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-8192);
        if (connected || !args.cloud) return;
        const address = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[a-zA-Z0-9-]+)\r?\n/.exec(stderr);
        if (address) {
          connected = true;
          resolve(CdpClient.connect(address[1]!, { signal: abort.signal }));
        }
      });
      if (!args.cloud) {
        resolve(CdpClient.fromPipe(supervisor.stdio[3] as Writable, supervisor.stdio[4] as Readable));
      }
    });
    // A pipe exists at spawn, long before Chromium accepts commands. Ask
    // for target discovery, which also announces already-existing targets.
    const attached = ready.then(async (client) => {
      const page = new Promise<void>((resolve, reject) => {
        const off = client.on("Target.targetCreated", (event) => {
          const info = isRecord(event) && isRecord(event.targetInfo) ? event.targetInfo : null;
          if (info?.type === "page") { off(); resolve(); }
        });
        client.onClose(() => reject(new Error("Chromium closed during CDP startup. Check its sandbox and installation.")));
      });
      await Promise.all([page, client.send("Target.setDiscoverTargets", { discover: true })]);
      return client;
    });
    const client = await withDeadline(Promise.race([attached, exited]), args.startupMs ?? 15_000,
      () => new Error("Timed out starting Chromium's CDP connection."));
    client.onClose(() => {
      unexpectedDisconnect = !abort.signal.aborted;
      stop();
    });
    args.signal.throwIfAborted();
    started = true;
    return { client, close };
  } catch (error) {
    await close();
    args.signal.throwIfAborted();
    // Pipe EOF can win the race before stderr drains. Handshake errors
    // themselves can include the private endpoint, even with empty stderr.
    const detail = diagnostic();
    const message = redact(error instanceof Error ? error.message : String(error));
    throw carryExpected(error, new Error(detail ? `${message} ${detail}` : message));
  }
}
