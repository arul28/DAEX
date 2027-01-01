import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { resolveProjectAdeDir } from "../../../../desktop/src/shared/adeDirNames";
import type { Logger } from "../../../../desktop/src/main/services/logging/logger";
import { resolveHeadlessChromiumBinary } from "../../../../desktop/src/main/services/scenes/headlessScenePreviewRenderer";
import { CdpTimeoutError } from "../../../../desktop/src/main/services/shared/cdpClient";
import { DesktopBridgeUnavailableError } from "./desktopBridgeClient";
import { createLinuxBrowserTabs, supportsHeadlessBrowser } from "./linuxBrowserTabs";
import { launchLinuxChromium, type LinuxChromium, SUPERVISE } from "./linuxChromium";
import { createRemoteBrowserForwarder } from "./remoteBrowserForwarder";

const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger;
const linux = process.platform === "linux" && fs.existsSync("/usr/bin/python3");
const realBrowser = linux && process.getuid?.() !== 0 && !!resolveHeadlessChromiumBinary(process.env.ADE_HEADLESS_CHROMIUM);
const unavailable = async (): Promise<never> => { throw new DesktopBridgeUnavailableError("socket", "offline"); };
const caller = { chatSessionId: "chat", laneId: "lane" };

const roots: string[] = [];
let cliModule: Pick<typeof import("../../cli"), "runCli" | "startHeadlessRpcSocketServer"> | undefined;

beforeAll(async () => {
  if (!realBrowser) return;
  const { runCli, startHeadlessRpcSocketServer } = await import("../../cli");
  cliModule = { runCli, startHeadlessRpcSocketServer };
}, 30_000);

function fixture(base = os.tmpdir()) {
  const projectRoot = fs.mkdtempSync(path.join(base, "browser-contract-"));
  roots.push(projectRoot);
  vi.stubEnv("TMPDIR", projectRoot);
  vi.stubEnv("XDG_CONFIG_HOME", projectRoot);
  vi.stubEnv("ADE_DESKTOP_USER_DATA_PATH", "");
  vi.stubEnv("ADE_PACKAGE_CHANNEL", "");
  return projectRoot;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("Linux browser routing and lifecycle", () => {
  it("preserves desktop precedence and refuses fallback on policy errors or explicit tab targets", async () => {
    for (const platform of ["darwin", "win32"] as const) {
      expect(supportsHeadlessBrowser(platform, true, {})).toBe(false);
    }
    expect(supportsHeadlessBrowser("linux", false, { DISPLAY: ":1" })).toBe(false);
    expect(supportsHeadlessBrowser("linux", false, { WAYLAND_DISPLAY: "wayland-0" })).toBe(false);
    expect(supportsHeadlessBrowser("linux", false, {})).toBe(true);
    expect(supportsHeadlessBrowser("linux", true, { DISPLAY: ":99" })).toBe(true);
    const launch = vi.fn(async () => { throw new Error("unexpected launch"); });
    const headless = createLinuxBrowserTabs({ projectRoot: fixture(), logger, cloud: true, launch });
    const forwarder = createRemoteBrowserForwarder({ headless, logger, emitEvent() {}, desktopsConnected: () => false });
    const input = { ...caller, here: true, isolated: true, url: "localhost:3000" };
    try {
      await expect(forwarder.route(input, async () => ({ targetTabId: "desktop" }), "navigate")).resolves.toMatchObject({ targetTabId: "desktop" });
      await expect(forwarder.route(input, async () => { throw new Error("denied"); }, "navigate")).rejects.toThrow(/denied/);
      await expect(forwarder.route({ ...input, tabId: "someone-else" }, unavailable, "navigate")).rejects.toThrow();
      await expect(forwarder.route({ ...input, openPanel: true }, unavailable, "navigate")).rejects.toThrow(/panel/);
      await expect(forwarder.route({ ...input, url: "file:///etc/passwd" }, unavailable, "navigate")).rejects.toThrow();
      await expect(forwarder.route({ ...input, url: "http://169.254.169.254/" }, unavailable, "navigate")).rejects.toThrow();
      // When Chromium is unavailable, an automatic non-`--here` open falls through to the lane screen.
      const unavailableForwarder = createRemoteBrowserForwarder({
        headless: { ...headless, available: () => false },
        logger,
        emitEvent() {},
        desktopsConnected: () => false,
        openOnOwnScreen: async () => ({ nextStep: "use lane screen" }),
      });
      try {
        await expect(unavailableForwarder.route({ ...caller, url: "localhost:3000" }, unavailable, "navigate"))
          .resolves.toMatchObject({ status: "forwarded_to_desktop", nextStep: "use lane screen" });
      } finally {
        unavailableForwarder.dispose();
      }
      expect(launch).not.toHaveBeenCalled();
    } finally {
      forwarder.dispose();
    }
  });

  it("does not reopen after chat/lane teardown, an explicit refusal, or a disabled agent policy", async () => {
    const root = fixture();
    const launch = vi.fn(async () => { throw new Error("unexpected launch"); });
    for (const edge of ["chat", "lane", "refusal", "alpha", "policy"]) {
      const tabs = createLinuxBrowserTabs({ projectRoot: root, logger, cloud: true, launch });
      const forwarder = createRemoteBrowserForwarder({
        headless: tabs, logger, ackTimeoutMs: 10,
        emitEvent(payload) {
          const event = payload.event as { requestId: string };
          if (edge === "refusal") forwarder.acknowledgeRemoteRequest({ requestId: event.requestId, accepted: false });
        },
      });
      if (edge === "policy" || edge === "alpha") {
        if (edge === "alpha") vi.stubEnv("ADE_PACKAGE_CHANNEL", "alpha");
        else vi.stubEnv("ADE_DESKTOP_USER_DATA_PATH", root);
        const folder = edge === "alpha" ? path.join(root, "ade-desktop-alpha") : root;
        fs.mkdirSync(folder, { recursive: true });
        fs.writeFileSync(path.join(folder, "ade-state.json"), JSON.stringify({ builtInBrowserAgentAccess: { enabled: false } }));
      }
      try {
        const result = forwarder.route({ ...caller, url: "localhost:3000", here: edge === "policy" || edge === "alpha" }, unavailable, "navigate");
        if (edge === "chat") forwarder.chatBrowserLifecycle("chat", "ended");
        if (edge === "lane") void forwarder.releaseLaneTabs("lane");
        await expect(result).rejects.toThrow();
        expect(launch, edge).not.toHaveBeenCalled();
      } finally {
        forwarder.dispose();
      }
    }
  });

  it.skipIf(!linux)("survives non-waitable gVisor tasks on a live tick and bounds teardown with a stale task", () => {
    const root = fixture();
    const binary = path.join(root, "browser");
    fs.writeFileSync(binary, "#!/usr/bin/python3\nimport signal\nsignal.pause()\n", { mode: 0o700 });
    // Keep the real process group, subreaper and waitpid. Append a permanently
    // non-waitable task to procfs and deliver stdin EOF after one live tick.
    const probe = `
import builtins, io, os, select
real_open, real_kill = builtins.open, os.kill
stale = 2147483647
reads = ticks = 0
def proc_open(file, *args, **kwargs):
    global reads
    stream = real_open(file, *args, **kwargs)
    if str(file).endswith("/children"):
        reads += 1
        with stream: return io.StringIO(stream.read() + " " + str(stale))
    return stream
def checked_kill(pid, sig):
    assert pid != stale, "signalled a non-child"
    real_kill(pid, sig)
def tick(*args):
    global ticks
    ticks += 1
    return ([0] if ticks > 1 else [], [], [])
builtins.open, os.kill, select.select = proc_open, checked_kill, tick
`;
    const result = spawnSync("/usr/bin/python3", ["-I", "-c", probe + SUPERVISE + `
assert ticks == 2 and 2 <= reads < 500
assert browser.returncode is not None
`, binary], { encoding: "utf8", timeout: 6000 });
    expect(result.status, result.stderr || result.error?.message).toBe(0);
    expect(fs.readdirSync(root)).toEqual(["browser"]);
  });

  it.skipIf(!linux).each([false, true])("reports a redacted Chromium startup failure (cloud=%s)", async (cloud) => {
    const root = fixture();
    const binary = path.join(root, "fails");
    fs.writeFileSync(binary, `#!/bin/sh
printf '%04096d\\n' 0 >&2
echo "ChildProcessError: [Errno 10] No child processes password=private-test-value" >&2
exit 1
`, { mode: 0o700 });
    const result = launchLinuxChromium({ binary, cloud, signal: new AbortController().signal });
    await expect(result).rejects.toThrow(/ChildProcessError.*No child processes/);
    await expect(result).rejects.not.toThrow(/private-test-value/);
    expect(fs.readdirSync(root)).toEqual(["fails"]);
  });

  it.skipIf(!linux)("keeps the private endpoint out of a cancelled CDP handshake", async () => {
    const root = fixture();
    const abort = new AbortController();
    const server = http.createServer();
    server.once("upgrade", (_req, socket) => {
      abort.abort();
      socket.destroy();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const { port } = server.address() as { port: number };
      const binary = path.join(root, "browser");
      fs.writeFileSync(binary, `#!/usr/bin/python3
import signal, sys
print("DevTools listening on ws://127.0.0.1:${port}/devtools/browser/private-endpoint", file=sys.stderr)
signal.pause()
`, { mode: 0o700 });
      const result = launchLinuxChromium({ binary, cloud: true, signal: abort.signal });
      await expect(result).rejects.toThrow(/abort|cancel/i);
      await expect(result).rejects.not.toThrow(/private-endpoint|ws:\/\//);
      expect(fs.readdirSync(root)).toEqual(["browser"]);
    } finally {
      server.close();
    }
  });

  it.skipIf(!linux)("fails fast without Chromium and reaps a hung launch including an escaped helper", async () => {
    const root = fixture("/tmp");
    const options = { signal: new AbortController().signal, cloud: true };
    await expect(launchLinuxChromium({ ...options, binary: null })).rejects.toThrow(/install chromium/i);
    const binary = path.join(root, "hung");
    fs.writeFileSync(binary, `#!/usr/bin/python3
import os, signal, subprocess, sys
signal.signal(signal.SIGTERM, signal.SIG_IGN)
child = subprocess.Popen(["/bin/sleep", "120"], start_new_session=True)
os.mkdir(os.path.join(os.environ["TMPDIR"], "browser-scratch"))
with open(os.path.join(os.path.dirname(sys.argv[0]), "pids"), "w") as f: print(os.getpid(), child.pid, file=f)
signal.pause()
`, { mode: 0o700 });
    await expect(launchLinuxChromium({ ...options, binary, startupMs: 1000 })).rejects.toThrow(/timed out/i);
    for (const pid of fs.readFileSync(path.join(root, "pids"), "utf8").trim().split(" ")) {
      expect(fs.existsSync(`/proc/${pid}`)).toBe(false);
    }
    expect(fs.readdirSync(root).sort()).toEqual(["hung", "pids"]);
  });

  it.skipIf(!realBrowser)("opens and closes an isolated local CLI tab and confines its screenshot writes", async () => {
    const root = fixture();
    const projectRoot = path.join(root, "project");
    fs.mkdirSync(projectRoot);
    const socketPath = path.join(root, "runtime.sock");
    vi.stubEnv("ADE_PROJECT_ROOT", projectRoot);
    vi.stubEnv("ADE_WORKSPACE_ROOT", projectRoot);
    vi.stubEnv("ADE_RUNTIME_SOCKET_PATH", socketPath);
    vi.stubEnv("ADE_CHAT_SESSION_ID", caller.chatSessionId);
    vi.stubEnv("ADE_LANE_ID", caller.laneId);
    const { runCli, startHeadlessRpcSocketServer } = cliModule ?? await import("../../cli");
    const headless = createLinuxBrowserTabs({ projectRoot, logger, cloud: true });
    const forwarder = createRemoteBrowserForwarder({ headless, logger, emitEvent() {}, desktopsConnected: () => false });
    const stop = await startHeadlessRpcSocketServer({
      socketPath,
      createHandler: () => async (request) => {
        if (request.method === "ade/initialize") return { runtimeInfo: {
          projectRoot, version: process.env.ADE_CLI_VERSION || "0.0.0", defaultRole: "agent", pid: process.pid,
        } };
        if (request.method === "projects.add") return { projectId: "project", rootPath: projectRoot };
        if (request.method !== "ade/actions/call") throw new Error(request.method);
        const { action, domain, args } = (request.params as { arguments: { action: string; domain: string; args: object } }).arguments;
        return { domain, action, result: await forwarder.route({ ...args, ...caller }, unavailable, action) };
      },
    });
    const cli = (...args: string[]) => runCli(["--socket", "browser", ...args]);
    try {
      const status = () => forwarder.route({ ...caller, allMachines: true }, unavailable, "getStatus");
      expect(await status()).toMatchObject({ availability: "ready", tabs: [] });
      expect(headless.hasTabs(caller)).toBe(false);
      const open = await cli("open", "about:blank", "--here", "--isolated", "--json");
      const { targetTabId } = JSON.parse(open.output);
      expect(targetTabId).toBeTruthy();
      const capture = (file: string) => cli("screenshot", "--tab", targetTabId, "--out", file, "--text");
      const file = path.join(projectRoot, "shots", "inside.png");
      await capture(file);
      expect(fs.readFileSync(file).subarray(1, 4).toString()).toBe("PNG");
      fs.symlinkSync(root, path.join(projectRoot, "escape"));
      await expect(capture(path.join(projectRoot, "escape", "outside.png"))).rejects.toThrow();
      expect(fs.existsSync(path.join(root, "outside.png"))).toBe(false);
      await expect(capture("/proc/self/daex-test.png")).rejects.toThrow();
      expect((await cli("close", "--tab", targetTabId)).exitCode).toBe(0);
      expect(headless.hasTabs(caller)).toBe(false);
      expect(await status()).toMatchObject({ availability: "ready", tabs: [] });
    } finally {
      stop?.();
      forwarder.dispose();
    }
  }, 45_000);

  it.skipIf(!realBrowser)("navigates with a long agent TMPDIR and removes the short private profile on close", async () => {
    const projectRoot = fixture();
    const longDir = path.join(projectRoot, "ade-agent-tmp", "30-test-agent-01234567", "browser-contract-nested");
    fs.mkdirSync(longDir, { recursive: true });
    vi.stubEnv("TMPDIR", longDir);
    // Use the same sandboxed binary as production, even on runners with multiple browsers.
    let browser: LinuxChromium | undefined;
    const tabs = createLinuxBrowserTabs({
      projectRoot, logger, cloud: true,
      launch: async (args) => {
        browser = await launchLinuxChromium(args);
        return browser;
      },
    });
    const server = http.createServer((_req, res) => res.end("<title>Ready</title>"));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const url = "http://127.0.0.1:" + (server.address() as { port: number }).port + "/";
      const opened = await tabs.dispatch("navigate", { ...caller, url, isolated: true });
      expect(opened).toMatchObject({ url, title: "Ready" });
      // Inspect only this browser's profile, without scanning shared temporary directories.
      if (!browser) throw new Error("Navigation did not launch Chromium");
      const { processInfo } = await browser.client.send<{ processInfo: { type: string; id: number }[] }>("SystemInfo.getProcessInfo");
      const pid = processInfo.find((entry) => entry.type === "browser")?.id;
      if (!pid) throw new Error("CDP did not report the browser PID");
      const args = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
      expect(args).not.toContain("--no-sandbox");
      expect(args).toContain("--host-resolver-rules=MAP metadata.google.internal ~NOTFOUND, MAP metadata.goog ~NOTFOUND");
      const profile = args.find((arg) => arg.startsWith("--user-data-dir="))?.slice("--user-data-dir=".length);
      if (!profile) throw new Error("Chromium started without a private profile");
      expect(fs.statSync(profile).mode & 0o777).toBe(0o700);
      expect(fs.existsSync(path.join(profile, "DevToolsActivePort"))).toBe(true);
      const socket = fs.readlinkSync(path.join(profile, "SingletonSocket"));
      expect(socket.startsWith(profile + path.sep)).toBe(true);
      expect(Buffer.byteLength(socket)).toBeLessThan(70);
      await tabs.dispatch("closeTab", caller);
      expect(fs.existsSync(profile)).toBe(false);
      expect(fs.existsSync(socket)).toBe(false);
    } finally {
      tabs.dispose();
      server.close();
      await browser?.close();
    }
  });

  it.skipIf(!realBrowser)("removes its profile and reaps Chromium when the runtime dies without an exit handler", async () => {
    const root = fixture("/tmp");
    const entry = new URL("./linuxChromium.ts", import.meta.url).href;
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { launchLinuxChromium } from ${JSON.stringify(entry)};
      const { client } = await launchLinuxChromium({cloud:true, signal:new AbortController().signal});
      const { processInfo } = await client.send("SystemInfo.getProcessInfo");
      console.log(processInfo.map(p => p.id).join(" "));
    `], { stdio: ["ignore", "pipe", "inherit"] });
    try {
      const [line] = await Promise.race([once(child.stdout, "data"), once(child, "exit").then(() => { throw new Error("launch failed"); })]);
      const pids = String(line).trim().split(" ");
      expect(pids.length).toBeGreaterThan(1);
      child.kill("SIGKILL");
      await vi.waitFor(() => {
        for (const pid of pids) expect(fs.existsSync(`/proc/${pid}`)).toBe(false);
        expect(fs.readdirSync(root).filter((file) => file.startsWith("dc-"))).toHaveLength(0);
      }, { timeout: 5000 });
    } finally {
      if (child.exitCode == null && child.signalCode == null) child.kill("SIGKILL");
    }
  });

  it.skipIf(!realBrowser).each([true, false])("drives the initial redirected document through the forwarder (cloud=%s)", async (cloud) => {
    const projectRoot = fixture("/tmp");
    const server = http.createServer((req, res) => {
      if (req.url === "/") { res.writeHead(302, { Location: "/app" }).end(); return; }
      res.setHeader("Content-Type", "text/html");
      res.end(`<!doctype html><title>Test</title><input aria-label="City"><button onclick="this.textContent=prompt('name')+document.querySelector('input').value">Submit</button>
        <button id="icon"><img alt="Search" src="data:,"></button>
        <script>console.log("startup");console.warn("password=private-test-value");Promise.reject(Error("rejection"));history.replaceState({}, "", "/spa")</script>`);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = "http://127.0.0.1:" + (server.address() as { port: number }).port;
    const headless = createLinuxBrowserTabs({ projectRoot, logger, cloud });
    const forwarder = createRemoteBrowserForwarder({ headless, logger, emitEvent() {}, desktopsConnected: () => false });
    const run = async (method: string, input: Record<string, unknown> = {}) =>
      await forwarder.route({ ...caller, ...input }, unavailable, method) as Record<string, unknown>;
    try {
      const opened = await run("navigate", { url, here: true });
      const tabId = opened.targetTabId;
      expect(opened.url).toBe(url + "/spa");
      const observation = await run("observe", { tabId, includeScreenshot: false });
      expect(JSON.stringify(observation.diagnostics)).not.toContain("private-test-value");
      expect(observation.sessionId).toBeNull();
      const cache = path.join(resolveProjectAdeDir(projectRoot), "cache", "user-browser-observations");
      const [attachment] = fs.readdirSync(cache);
      expect(fs.readFileSync(path.join(cache, attachment, String(observation.id) + ".json"), "utf8")).not.toContain("private-test-value");
      expect(observation).toMatchObject({
        dom: { elements: expect.arrayContaining([expect.objectContaining({ label: "City" }), expect.objectContaining({ tagName: "button", label: "Search" })]) },
      });
      await expect(run("wait", { selector: "#missing", timeoutMs: 20 })).rejects.toThrow();
      await run("navigate", { tabId, url: url + "/spa#details" });
      expect(await run("goBack", { tabId })).toMatchObject({ url: url + "/spa" });
      expect(await run("fill", { selector: "input", value: "San" })).toMatchObject({
        session: null, observation: { sessionId: null },
      });
      await run("typeText", { text: " Diego" });
      await run("click", { selector: "button:first-of-type", dialogResponse: { accept: true, promptText: "City " } });
      expect(await run("readText")).toMatchObject({ text: "City San Diego", url: url + "/spa", title: "Test" });
      expect(await run("getConsoleLog")).toMatchObject({ entries: expect.arrayContaining([
        expect.objectContaining({ message: "startup" }), expect.objectContaining({ message: expect.stringContaining("rejection") }),
      ]) });
      expect(await run("getNetworkLog")).toMatchObject({ entries: expect.arrayContaining([expect.objectContaining({ status: 200, url: url + "/app" })]) });
      expect(await run("captureScreenshot")).toMatchObject({ dataUrl: expect.stringMatching(/^data:image\/png;base64,iVBOR/) });
      const proof = await run("observe", { includeDom: false, requireScreenshot: true });
      expect(fs.realpathSync(String(proof.filePath)).startsWith(projectRoot + path.sep)).toBe(true);
      expect(proof).toMatchObject({ chatSessionId: "chat", laneId: "lane" });
      await expect(run("switchTab", { tabId, openPanel: true })).rejects.toThrow(/panel/);
      await expect(run("showPanel", { tabId })).rejects.toThrow(/panel/);
      await expect(run("setEmulation", { tabId })).rejects.toThrow(/DAEX Desktop/);
      await expect(run("startHandoff", { tabId })).rejects.toThrow(/DAEX Desktop/);
      await expect(run("signin", { tabId })).rejects.toThrow(/DAEX Desktop/);
      await expect(run("endSession", { tabId })).rejects.toThrow(/--browser-session/);
      await expect(forwarder.route({ ...caller, label: "step" }, async () => ({ noted: true }), "noteDemoStep"))
        .resolves.toMatchObject({ noted: true });
      await forwarder.route({ ...caller, url }, async () => ({ targetTabId: "gui" }), "navigate");
      const desktop = async () => ({ activeTabId: "gui", tabs: [{ id: "gui" }] });
      expect(await forwarder.route({ ...caller, here: true }, desktop, "observe")).toMatchObject({ activeTabId: "gui" });
      expect(await forwarder.route({ ...caller, here: true, allMachines: true }, desktop, "getStatus")).toMatchObject({
        activeTabId: "gui", tabs: [{ id: "gui" }, { id: tabId }],
      });
      await run("switchTab", { tabId });
      const pending = run("wait", { tabId, selector: "input" });
      await forwarder.route({ ...caller, here: true, tabId: "gui" }, desktop, "switchTab");
      await pending;
      expect(await forwarder.route({ ...caller, here: true }, desktop, "observe")).toMatchObject({ activeTabId: "gui" });
      expect(await run("closeTab", { tabId })).toMatchObject({ tabs: [] });
      await expect(run("navigate", { url: "http://127.0.0.1:1", isolated: true })).rejects.toThrow();
      expect(fs.readdirSync(projectRoot).filter((name) => name.startsWith("dc-"))).toEqual([]);
    } finally {
      forwarder.dispose();
      server.close();
    }
  });

  it.skipIf(!realBrowser).each(["reject", "pending"])("keeps the DOM and tab when an optional accessibility lookup times out (%s)", async (mode) => {
    let lookupTimedOut = false;
    const tabs = createLinuxBrowserTabs({
      projectRoot: fixture("/tmp"), logger, cloud: true,
      async launch(args) {
        const browser = await launchLinuxChromium(args);
        const session = browser.client.session.bind(browser.client);
        browser.client.session = (id) => {
          const page = session(id);
          const send = page.send;
          page.send = (method, params) => {
            if (method !== "Accessibility.getPartialAXTree") return send(method, params);
            lookupTimedOut = true;
            if (mode === "pending") return new Promise<never>(() => {});
            return Promise.reject(new CdpTimeoutError("AX lookup timed out"));
          };
          return page;
        };
        return browser;
      },
    });
    const server = http.createServer((_req, res) => res.end('<button id="icon"><img alt="Search" src="data:,"></button>'));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const url = "http://127.0.0.1:" + (server.address() as { port: number }).port + "/";
      await tabs.dispatch("navigate", { ...caller, url });
      const observation = await tabs.dispatch("observe", { ...caller, includeScreenshot: false });
      expect(lookupTimedOut).toBe(true);
      expect(observation).toMatchObject({ dom: { elements: expect.arrayContaining([expect.objectContaining({ tagName: "button" })]) } });
      await tabs.dispatch("click", { ...caller, selector: "#icon" });
      await tabs.dispatch("closeTab", caller);
    } finally {
      tabs.dispose();
      server.close();
    }
  });

  it.skipIf(!realBrowser)("keeps a remote tab selected after an earlier headless command completes", async () => {
    const headless = createLinuxBrowserTabs({ projectRoot: fixture("/tmp"), logger, cloud: true });
    let finishRemoteWait!: () => void;
    const forwarder = createRemoteBrowserForwarder({
      headless, logger, resolveOrigin: () => ({ clientId: "studio", local: false }),
      emitEvent({ event }) {
        const { requestId, method } = event as { requestId: string; method: string };
        const reply = () => forwarder.replyRemoteCall({
          requestId, clientId: "studio", phase: "done", ok: true, desktopLabel: "Studio",
          result: method === "navigate" ? { targetTabId: "remote" } : { from: "remote" },
        });
        if (method === "wait") finishRemoteWait = reply;
        else reply();
      },
    });
    const run = async (method: string, input: Record<string, unknown> = {}) =>
      await forwarder.route({ ...caller, ...input }, unavailable, method) as Record<string, unknown>;
    try {
      await run("navigate", { url: "https://example.test" });
      const { targetTabId: tabId } = await run("createTab", { here: true });
      const pending = run("wait", { tabId, selector: "body" });
      await run("switchTab", { tabId: "remote" });
      await pending;
      expect(headless.has(caller)).toBe(false);
      expect(await run("observe")).toMatchObject({ from: "remote" });
      const remoteWait = run("wait", { tabId: "remote", selector: "body" });
      await run("switchTab", { tabId });
      finishRemoteWait();
      await remoteWait;
      expect(headless.has(caller)).toBe(true);
      expect(await run("readText")).toMatchObject({ tabId });
      await run("navigate", { tabId: "remote", url: "https://example.test/next" });
      expect(headless.has(caller)).toBe(false);
      expect(await run("observe")).toMatchObject({ from: "remote" });
      let rejectBridge!: () => void;
      const bridge = new Promise<never>((_, reject) => {
        rejectBridge = () => reject(new DesktopBridgeUnavailableError("socket", "offline"));
      });
      const opening = forwarder.route({ ...caller, here: true }, () => bridge, "createTab");
      await run("switchTab", { tabId: "remote" });
      rejectBridge();
      const opened = await opening as { targetTabId: string };
      expect(headless.has(caller)).toBe(false);
      expect(await run("observe")).toMatchObject({ from: "remote" });
      await run("closeTab", { tabId: opened.targetTabId });
      await run("closeTab", { tabId });
    } finally {
      forwarder.dispose();
    }
  });

  it.skipIf(!realBrowser)("keeps simultaneous isolated tabs, ports, cookies, sessions and teardown scoped to each owner", async () => {
    // Keep the fixture short so all profiles are created under this private root.
    const projectRoot = fixture("/tmp");
    const server = http.createServer((req, res) => {
      res.setHeader("Content-Type", "text/html");
      if (req.url === "/set") res.setHeader("Set-Cookie", "test=one");
      res.end(`<body>${req.headers.cookie ?? "fresh"}</body>`);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = "http://127.0.0.1:" + (server.address() as { port: number }).port;
    const tabs = createLinuxBrowserTabs({ projectRoot, logger, cloud: true });
    const forwarder = createRemoteBrowserForwarder({ headless: tabs, logger, emitEvent() {}, desktopsConnected: () => false });
    const run = async (method: string, input: Record<string, unknown> = {}) =>
      await forwarder.route({ ...caller, ...input }, unavailable, method) as Record<string, unknown>;
    const profiles = () => fs.readdirSync(projectRoot).filter((name) => name.startsWith("dc-"));
    try {
      const [first, second, other] = await Promise.all([
        run("navigate", { url: url + "/set", isolated: true }),
        run("navigate", { url, isolated: true }),
        run("navigate", { url, chatSessionId: "other" }),
      ]);
      expect(profiles()).toHaveLength(3);
      const ports = profiles().map((name) => fs.readFileSync(path.join(projectRoot, name, "DevToolsActivePort"), "utf8").split("\n")[0]);
      expect(new Set(ports).size).toBe(3);
      const listeners = fs.readFileSync("/proc/net/tcp", "utf8").trim().split("\n")
        .map((line) => line.trim().split(/\s+/)).filter((row) => row[3] === "0A").map((row) => row[1]);
      for (const port of ports) {
        expect(listeners).toContain("0100007F:" + Number(port).toString(16).toUpperCase().padStart(4, "0"));
      }
      const tabId = first.targetTabId;
      const { session } = await run("startSession", { tabId });
      const sessionId = (session as { id: string }).id;
      await run("navigate", { tabId, url });
      const observation = await run("observe", { sessionId, includeScreenshot: false });
      expect(observation.sessionId).toBe(sessionId);
      expect(await run("readText", { sessionId: observation.sessionId })).toMatchObject({ text: "test=one" });
      expect(await run("wait", { sessionId, selector: "body", includeScreenshot: false })).toMatchObject({
        session: { id: sessionId }, observation: { sessionId }, trace: { sessionId },
      });
      expect(await run("readText", { tabId: second.targetTabId })).toMatchObject({ text: "fresh" });
      await expect(run("readText", { sessionId, tabId: second.targetTabId })).rejects.toThrow();
      await expect(run("closeTab", { tabId: other.targetTabId })).rejects.toThrow();
      await run("closeTab", { tabId });
      await expect(run("readText", { sessionId })).rejects.toThrow();
      forwarder.chatBrowserLifecycle("chat", "ended");
      await vi.waitFor(() => expect(profiles()).toHaveLength(1), { timeout: 5000 });
      expect(await run("readText", { chatSessionId: "other" })).toMatchObject({ text: "fresh" });
      forwarder.dispose();
      await vi.waitFor(() => expect(profiles()).toHaveLength(0), { timeout: 5000 });
    } finally {
      forwarder.dispose();
      server.close();
    }
  });
});
