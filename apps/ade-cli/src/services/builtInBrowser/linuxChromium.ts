import { spawn } from "node:child_process";
import fs from "node:fs";
import type { Readable, Writable } from "node:stream";
import { CdpClient } from "../../../../desktop/src/main/services/shared/cdpClient";
import { withDeadline } from "../../../../desktop/src/main/services/shared/withTimeout";
import { resolveHeadlessChromiumBinary } from "../../../../desktop/src/main/services/scenes/headlessScenePreviewRenderer";

// The brain can be killed without running any JS exit handlers. A private
// supervisor owns the profile and watches stdin for EOF, including SIGKILL of
// its parent. Become a Linux child subreaper before spawn: Chromium helpers
// can start new process groups and a container's PID 1 may not reap orphans.
// Only signal our own unreaped children, never a PID from a profile or argv.
const SUPERVISE = String.raw`
import ctypes, os, select, signal, subprocess, sys, tempfile
if ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) != 0: # PR_SET_CHILD_SUBREAPER
    sys.exit("Cannot supervise Chromium children")
with tempfile.TemporaryDirectory(prefix="daex-chromium-") as profile:
    os.environ.update(HOME=profile, XDG_CONFIG_HOME=profile, XDG_CACHE_HOME=profile)
    fds = (3, 4) if "--remote-debugging-pipe" in sys.argv else ()
    browser = subprocess.Popen([*sys.argv[1:], "--user-data-dir="+profile, "about:blank"],
        stdin=subprocess.DEVNULL, pass_fds=fds, start_new_session=True)
    for fd in fds: os.close(fd)
    children = "/proc/self/task/%d/children" % os.getpid()
    try:
        while browser.poll() is None and not select.select([0], [], [], 1)[0]:
            # Reap helpers that exited before the main browser.
            for pid in open(children).read().split():
                if int(pid) != browser.pid: os.waitpid(int(pid), os.WNOHANG)
    finally:
        if browser.poll() is None:
            browser.terminate()
            try: browser.wait(timeout=1)
            except subprocess.TimeoutExpired:
                browser.kill()
                browser.wait()
        # Each orphaned generation is reparented to us as its parent exits.
        while True:
            pids = open(children).read().split()
            if not pids: break
            for pid in pids:
                try: os.kill(int(pid), signal.SIGKILL)
                except ProcessLookupError: pass
            for pid in pids: os.waitpid(int(pid), 0)
`;

export type LinuxChromium = {
  client: CdpClient;
  close: () => Promise<void>;
};

export async function launchLinuxChromium(args: {
  cloud: boolean;
  signal: AbortSignal;
  binary?: string | null;
  startupMs?: number;
}): Promise<LinuxChromium> {
  args.signal.throwIfAborted();
  const binary = args.binary === undefined
    ? resolveHeadlessChromiumBinary(process.env.ADE_HEADLESS_CHROMIUM)
    : args.binary;
  if (!binary || !binary.startsWith("/") || !fs.statSync(binary, { throwIfNoEntry: false })?.isFile()) {
    throw new Error("Install Chromium or Google Chrome on this Linux machine, or set DAEX_CHROMIUM_PATH to its executable.");
  }
  try {
    fs.accessSync(binary, fs.constants.X_OK);
    fs.accessSync("/usr/bin/python3", fs.constants.X_OK);
  } catch {
    throw new Error("Headless browsing needs an executable Chromium or Google Chrome and Python 3 on this Linux machine.");
  }

  const supervisor = spawn("/usr/bin/python3", [
    "-I", "-c", SUPERVISE, binary, "--headless=new", "--disable-dev-shm-usage",
    "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
    "--disable-extensions", "--disable-sync", "--password-store=basic", "--window-size=1280,800",
    ...(args.cloud ? ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0"] : ["--remote-debugging-pipe"]),
  ], {
    detached: true,
    cwd: "/",
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", LANG: process.env.LANG, TMPDIR: process.env.TMPDIR },
    stdio: args.cloud ? ["pipe", "ignore", "pipe"] : ["pipe", "ignore", "pipe", "pipe", "pipe"],
  });
  const ended = new Promise<void>((resolve) => supervisor.once("close", () => resolve()));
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
    let stderr = "";
    const exited = new Promise<never>((_, reject) => {
      supervisor.once("error", reject);
      void ended.then(() => reject(new Error(/sandbox|namespace/i.test(stderr)
        ? "Chromium could not start its sandbox. Run as a non-root user with the Chromium sandbox available."
        : "Chromium exited before CDP was ready. Check the Linux Chromium installation and its shared libraries.")));
    });
    const ready = new Promise<CdpClient>((resolve) => {
      let connected = false;
      supervisor.stderr!.on("data", (chunk: Buffer) => {
        if (connected) return;
        stderr = (stderr + chunk.toString()).slice(-8192);
        const address = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[a-zA-Z0-9-]+)\r?\n/.exec(stderr);
        if (args.cloud && address) {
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
          const info = (event as { targetInfo?: { type?: string } })?.targetInfo;
          if (info?.type === "page") { off(); resolve(); }
        });
        client.onClose(() => reject(new Error("Chromium closed during CDP startup. Check its sandbox and installation.")));
      });
      await Promise.all([page, client.send("Target.setDiscoverTargets", { discover: true })]);
      return client;
    });
    const client = await withDeadline(Promise.race([attached, exited]), args.startupMs ?? 15_000,
      () => new Error("Timed out starting Chromium's CDP connection."));
    client.onClose(stop);
    args.signal.throwIfAborted();
    return { client, close };
  } catch (error) {
    await close();
    throw error;
  }
}
