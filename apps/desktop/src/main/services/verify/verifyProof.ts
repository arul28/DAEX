/**
 * Live headless Chromium & owned iOS Simulator visual proof capture for DAEX Verify.
 *
 * Runs strictly inside the engine (never inside read-only agent chats):
 * - Drives a booted web app on loopback with DAEX's real headless Chromium over CDP with
 *   defense-in-depth network isolation (`--proxy-server=http://127.0.0.1:0` with loopback bypass,
 *   DNS host-resolver rules, `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`, and
 *   `Target.setAutoAttach` Fetch guards across iframes/workers/service-workers plus immediate
 *   popup closure before execution).
 * - Captures crisp PNG screenshots (before/after and paired HEAD vs BASE) and optional short
 *   H.264 MP4 (or WebM fallback) screencast recordings.
 * - On macOS, captures iOS Simulator screenshots/clips ONLY for an explicit Verify-owned simulator
 *   UDID (never auto-discovering arbitrary booted simulators belonging to other projects/lanes).
 * - Guarantees zero-leak teardown (screencast stop, pending frame drain, CDP close, Chromium
 *   process-tree kill, temp profile & frame dir deletion) in `finally` blocks even on abort.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveExecutableFromKnownLocationsAsync } from "../ai/cliExecutableResolver";
import {
  createBuiltInBrowserNetworkLog,
  redactUrlUserInfoAndQuery,
} from "../builtInBrowser/builtInBrowserCapabilities";
import { readTextSource, recordBrowserNetworkEvent } from "../builtInBrowser/builtInBrowserCdpPage";
import {
  CDP_NETWORK_FLOOD_MAX_PER_WINDOW,
  DiagnosticFloodGate,
} from "../builtInBrowser/builtInBrowserDiagnosticsGuard";
import { ffmpegHasEncoder } from "../computerUse/proofPlayableVideo";
import { resolveFfmpegTools, runFfmpeg } from "../demoVideo/ffmpegDemoEngine";
import { resolveHeadlessChromiumBinary } from "../scenes/headlessScenePreviewRenderer";
import { CdpClient, type CdpCommandChannel } from "../shared/cdpClient";
import { terminateProcessTreeAsync } from "../shared/processExecution";
import { runReapedCommand } from "../shared/runReapedCommand";
import {
  MAX_IMAGE_PROOF_BYTES,
  MAX_VIDEO_PROOF_BYTES,
  clampInt,
  hasValidMediaMagicBytes,
  isAllowedVerifyBrowserUrl,
  isValidSimulatorUdid,
  safeRelativePath,
  scrubVerifyProofCaption,
  scrubVerifyProofText,
  sensitiveVerifySecretValues,
  type CapturedProofArtifact,
  type VerifyVisualCaptureResult,
  type VerifyVisualProofSpec,
} from "./verifyProofMedia";

export {
  VERIFY_MAX_RUN_PROOF_UPLOADS,
  collectVerifyProofFiles,
  formatVerifyBrowserTrace,
  hasValidMediaMagicBytes,
  isAllowedVerifyBrowserUrl,
  isSafeProofDir,
  parseVerifyVisualProofSpec,
  prepareSafeProofDir,
  publicText,
  scrubVerifyProofCaption,
  scrubVerifyProofText,
  uploadVerifyProofMedia,
  type CapturedProofArtifact,
  type VerifyVisualAction,
  type VerifyVisualCaptureResult,
  type VerifyVisualProofSpec,
} from "./verifyProofMedia";

const STARTUP_TIMEOUT_MS = 20_000;
const DEFAULT_CAPTURE_TIMEOUT_MS = 35_000;
const MIN_CAPTURE_TIMEOUT_MS = 5_000;
const MAX_CAPTURE_TIMEOUT_MS = 60_000;
const MAX_VIDEO_FRAMES = 80;
const VIDEO_FPS = 4;
const VIDEO_MIN_FRAME_GAP_MS = Math.floor(1_000 / VIDEO_FPS);
const IOS_RECORD_SECONDS = 3;
const MAX_TRACE_ENTRIES = 25;
const LINUX_SANDBOX_ERROR_PATTERN = /running as root without --no-sandbox|no usable sandbox|suid sandbox|setuid|user namespace|clone.*eperm|sandbox.*failed/i;

type LogFn = (event: string, meta: Record<string, unknown>) => void;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

function parseLoopbackAppOrigin(appUrl: string): URL {
  const parsed = new URL(appUrl);
  const hostOk = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]" || parsed.hostname === "::1";
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !hostOk || parsed.username || parsed.password) {
    throw new Error("Visual proof capture only connects to a loopback app URL.");
  }
  return parsed;
}

function resolveAppNavigationUrl(appOriginUrl: URL, relativePath: string): string {
  const safePath = safeRelativePath(relativePath);
  if (!safePath) throw new Error("Visual proof path must stay relative to the app root.");
  const target = new URL(safePath, appOriginUrl);
  if (target.origin !== appOriginUrl.origin) throw new Error("Visual proof navigation must stay on the loopback app origin.");
  return target.href;
}

/* ---- Headless Chromium Process Management ---- */

function buildVerifyChromiumArgs(userDataDir: string, width: number, height: number, noSandbox: boolean): string[] {
  return [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-default-apps",
    "--disable-extensions",
    "--disable-sync",
    "--disable-translate",
    "--disable-dev-shm-usage",
    "--metrics-recording-only",
    "--mute-audio",
    "--hide-scrollbars",
    "--password-store=basic",
    // Blackhole all non-loopback network access (including IP literals, WebSockets, workers, popups, WebRTC UDP).
    "--proxy-server=http://127.0.0.1:0",
    "--proxy-bypass-list=localhost;127.0.0.1;[::1]",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1, EXCLUDE ::1",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--use-gl=angle",
    "--use-angle=swiftshader",
    "--enable-unsafe-swiftshader",
    `--window-size=${width},${height}`,
    ...(noSandbox ? ["--no-sandbox"] : []),
    "about:blank",
  ];
}

function waitForExit(child: ChildProcess | null, timeoutMs = 2_500): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.off("exit", finish);
      child.off("close", finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    child.once("exit", finish);
    child.once("close", finish);
  });
}

async function stopChildTree(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await terminateProcessTreeAsync(child, "SIGKILL").catch(() => undefined);
  await waitForExit(child, 2_500);
}

function spawnVerifyChromium(
  binaryPath: string,
  userDataDir: string,
  width: number,
  height: number,
  noSandbox: boolean,
  signal: AbortSignal,
  onSpawn: (child: ChildProcess) => void,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("Visual proof capture was cancelled."));
      return;
    }
    const child = spawn(binaryPath, buildVerifyChromiumArgs(userDataDir, width, height, noSandbox), {
      detached: process.platform !== "win32",
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    onSpawn(child);
    let settled = false;
    let stderr = "";
    const finish = (error: Error | null, wsUrl?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      child.stderr?.off("data", onStderr);
      child.off("error", onError);
      child.off("exit", onExit);
      if (error || !wsUrl) {
        void stopChildTree(child);
        reject(error ?? new Error("Headless Chromium did not report a DevTools WebSocket URL."));
        return;
      }
      resolve(wsUrl);
    };
    const onAbort = (): void => finish(new Error("Visual proof capture was cancelled."));
    signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => finish(new Error(`Headless Chromium did not start within ${STARTUP_TIMEOUT_MS / 1000}s.`)), STARTUP_TIMEOUT_MS);
    timer.unref?.();

    const onStderr = (chunk: Buffer): void => {
      stderr += chunk.toString("utf8");
      if (stderr.length > 8_192) stderr = stderr.slice(-4_096);
      const match = /DevTools listening on (ws:\/\/[^\s\r\n]+)/u.exec(stderr);
      if (match) finish(null, match[1]!);
    };
    const onError = (error: Error): void => finish(new Error(`Could not start headless Chromium: ${error.message}`));
    const onExit = (code: number | null, sig: NodeJS.Signals | null): void => {
      const detail = stderr.trim().split(/\r?\n/u).slice(-4).join(" | ");
      finish(new Error(`Headless Chromium exited early (code=${code}, signal=${sig})${detail ? `: ${detail}` : ""}`));
    };
    child.stderr?.on("data", onStderr);
    child.once("error", onError);
    child.once("exit", onExit);
  });
}

async function launchVerifyChromium(
  binaryPath: string,
  userDataDir: string,
  width: number,
  height: number,
  signal: AbortSignal,
  onSpawn: (child: ChildProcess) => void,
  log?: LogFn,
): Promise<string> {
  try {
    return await spawnVerifyChromium(binaryPath, userDataDir, width, height, false, signal, onSpawn);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!signal.aborted && process.platform === "linux" && LINUX_SANDBOX_ERROR_PATTERN.test(message)) {
      log?.("verify.chromium_no_sandbox_retry", { reason: message.slice(0, 300) });
      return await spawnVerifyChromium(binaryPath, userDataDir, width, height, true, signal, onSpawn);
    }
    throw error;
  }
}

/* ---- CDP Helpers ---- */

const unrefTimeout = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

const abortableSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted || ms <= 0) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal.addEventListener("abort", done, { once: true });
  });

const SPECIAL_KEYS: Readonly<Record<string, { code: string; key: string; keyCode: number; text?: string }>> = {
  Enter: { code: "Enter", key: "Enter", keyCode: 13, text: "\r" },
  Tab: { code: "Tab", key: "Tab", keyCode: 9 },
  Escape: { code: "Escape", key: "Escape", keyCode: 27 },
  Backspace: { code: "Backspace", key: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", key: "Delete", keyCode: 46 },
  Space: { code: "Space", key: " ", keyCode: 32, text: " " },
  " ": { code: "Space", key: " ", keyCode: 32, text: " " },
  ArrowUp: { code: "ArrowUp", key: "ArrowUp", keyCode: 38 },
  ArrowDown: { code: "ArrowDown", key: "ArrowDown", keyCode: 40 },
  ArrowLeft: { code: "ArrowLeft", key: "ArrowLeft", keyCode: 37 },
  ArrowRight: { code: "ArrowRight", key: "ArrowRight", keyCode: 39 },
};

function formatConsoleArgs(args: unknown): string {
  if (!Array.isArray(args)) return "";
  return args
    .map((entry) => {
      if (!isRecord(entry)) return String(entry ?? "");
      if (typeof entry.value === "string") return entry.value;
      if (entry.value !== undefined) return String(entry.value);
      if (typeof entry.unserializableValue === "string") return entry.unserializableValue;
      if (typeof entry.description === "string") return entry.description;
      return "";
    })
    .filter(Boolean)
    .join(" ");
}

function locateElementScript(selector: string): string {
  return `(() => {
    const selector = ${JSON.stringify(selector)};
    const findDeep = (root, depth) => {
      if (!root || depth > 5 || typeof root.querySelector !== "function") return null;
      try {
        const direct = root.querySelector(selector);
        if (direct) return direct;
      } catch (err) {
        return { error: "Invalid selector: " + String(err && err.message || err) };
      }
      for (const el of Array.from(root.querySelectorAll("*"))) {
        if (el.shadowRoot) {
          const hit = findDeep(el.shadowRoot, depth + 1);
          if (hit) return hit;
        }
      }
      return null;
    };
    const node = findDeep(document, 0);
    if (!node) return { found: false };
    if (node.error) return { found: false, error: node.error };
    if (typeof node.scrollIntoView === "function") {
      try { node.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); } catch {}
    }
    const rect = node.getBoundingClientRect ? node.getBoundingClientRect() : null;
    return { found: true, x: rect ? rect.left + rect.width / 2 : 0, y: rect ? rect.top + rect.height / 2 : 0, width: rect ? rect.width : 0, height: rect ? rect.height : 0 };
  })()`;
}

function fillElementScript(selector: string, value: string): string {
  return `(() => {
    const selector = ${JSON.stringify(selector)};
    const nextValue = ${JSON.stringify(value)};
    const findDeep = (root, depth) => {
      if (!root || depth > 5 || typeof root.querySelector !== "function") return null;
      try {
        const direct = root.querySelector(selector);
        if (direct) return direct;
      } catch { return null; }
      for (const el of Array.from(root.querySelectorAll("*"))) {
        if (el.shadowRoot) {
          const hit = findDeep(el.shadowRoot, depth + 1);
          if (hit) return hit;
        }
      }
      return null;
    };
    const el = findDeep(document, 0);
    if (!el) return { ok: false, error: "Element not found." };
    if (typeof el.focus === "function") el.focus();
    const tag = String(el.tagName || "").toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
      const proto = tag === "TEXTAREA" ? HTMLTextAreaElement.prototype : tag === "SELECT" ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(el, nextValue);
      else el.value = nextValue;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true };
    }
    if (el.isContentEditable) {
      el.textContent = nextValue;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      return { ok: true };
    }
    return { ok: false, error: "Element is not editable." };
  })()`;
}

async function waitForPageReady(page: CdpCommandChannel, signal: AbortSignal, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  // Wait for `document.readyState === "complete"` (bounded by 4s) so deferred / ES module scripts
  // on client-rendered apps (Vite/Next/CRA) load and hydrate before capturing screenshots.
  const loadDeadline = Math.min(deadline, Date.now() + 4_000);
  while (!signal.aborted && Date.now() < loadDeadline) {
    const res = await page
      .send<{ result?: { value?: string } }>("Runtime.evaluate", { expression: "document.readyState", returnByValue: true })
      .catch(() => null);
    if (res?.result?.value === "complete") break;
    await abortableSleep(100, signal);
  }
  // Then wait briefly (up to 2s) for visible rendered content so SPAs finish mounting `#root`.
  const paintDeadline = Math.min(deadline, Date.now() + 2_000);
  while (!signal.aborted && Date.now() < paintDeadline) {
    const res = await page
      .send<{ result?: { value?: boolean } }>("Runtime.evaluate", {
        expression: `Boolean((document.body?.innerText || "").trim().length > 0 || document.querySelector("img, svg, canvas, input, button, main, [role='main'], h1, h2, p"))`,
        returnByValue: true,
      })
      .catch(() => null);
    if (res?.result?.value) break;
    await abortableSleep(100, signal);
  }
  if (!signal.aborted) {
    await page
      .send("Runtime.evaluate", {
        expression: "new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))",
        awaitPromise: true,
        returnByValue: true,
      })
      .catch(() => undefined);
    await abortableSleep(150, signal);
  }
}

async function encodeScreencastVideo(
  framesDir: string,
  frameCount: number,
  outputBasePath: string,
  signal: AbortSignal,
  log?: LogFn,
): Promise<{ filePath: string; contentType: string } | null> {
  if (frameCount < 2 || signal.aborted) return null;
  // Prefer an ffmpeg with libx264 (plays on Desktop, Web, and iOS AVPlayer), checking local then DAEX's pinned build.
  const localFfmpeg = (await resolveExecutableFromKnownLocationsAsync("ffmpeg"))?.path ?? null;
  const localHasX264 = localFfmpeg ? await ffmpegHasEncoder(localFfmpeg, "libx264").catch(() => false) : false;
  const pinnedFfmpeg = !localHasX264 ? resolveFfmpegTools()?.ffmpegPath ?? null : null;
  const pinnedHasX264 = pinnedFfmpeg ? await ffmpegHasEncoder(pinnedFfmpeg, "libx264").catch(() => false) : false;

  let binaryPath: string | null = null;
  let useX264 = false;
  if (localHasX264 && localFfmpeg) {
    binaryPath = localFfmpeg;
    useX264 = true;
  } else if (pinnedHasX264 && pinnedFfmpeg) {
    binaryPath = pinnedFfmpeg;
    useX264 = true;
  } else if (localFfmpeg && (await ffmpegHasEncoder(localFfmpeg, "libvpx").catch(() => false))) {
    binaryPath = localFfmpeg;
  } else if (pinnedFfmpeg && (await ffmpegHasEncoder(pinnedFfmpeg, "libvpx").catch(() => false))) {
    binaryPath = pinnedFfmpeg;
  }
  if (!binaryPath) return null;

  const ext = useX264 ? ".mp4" : ".webm";
  const contentType = useX264 ? "video/mp4" : "video/webm";
  const outPath = `${outputBasePath}${ext}`;
  const inputPattern = path.join(framesDir, "frame-%04d.jpg");

  try {
    await runFfmpeg({
      binaryPath,
      args: [
        "-hide_banner", "-loglevel", "error", "-y",
        "-framerate", String(VIDEO_FPS), "-i", inputPattern,
        ...(useX264
          ? ["-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-pix_fmt", "yuv420p", "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2", "-movflags", "+faststart"]
          : ["-c:v", "libvpx", "-b:v", "1M", "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2"]),
        outPath,
      ],
      timeoutMs: 20_000,
      signal,
      logger: null,
      label: "verify-proof-video",
    });
    const stat = await fs.promises.stat(outPath).catch(() => null);
    if (!stat?.isFile() || stat.size === 0 || stat.size > MAX_VIDEO_PROOF_BYTES || !(await hasValidMediaMagicBytes(outPath, contentType))) {
      await fs.promises.rm(outPath, { force: true }).catch(() => undefined);
      return null;
    }
    return { filePath: outPath, contentType };
  } catch (error) {
    if (!signal.aborted) log?.("verify.video_encode_failed", { error: error instanceof Error ? error.message : String(error) });
    await fs.promises.rm(outPath, { force: true }).catch(() => undefined);
    return null;
  }
}

/* ---- Browser Visual Proof Capture ---- */

export async function captureBrowserVisualProof(options: {
  appUrl: string;
  spec: VerifyVisualProofSpec;
  outputDir: string;
  side: "head" | "base";
  folders?: readonly string[];
  secrets?: Readonly<Record<string, string>>;
  chromiumPath?: string | null;
  timeoutMs?: number;
  signal?: AbortSignal;
  log?: LogFn;
}): Promise<VerifyVisualCaptureResult> {
  const appOriginUrl = parseLoopbackAppOrigin(options.appUrl);
  const binaryPath = resolveHeadlessChromiumBinary(options.chromiumPath);
  if (!binaryPath) {
    return { artifacts: [], pageText: "", consoleErrors: [], networkErrors: [], note: "Headless Chromium is not installed on this computer." };
  }

  const timeoutMs = clampInt(options.timeoutMs, DEFAULT_CAPTURE_TIMEOUT_MS, MIN_CAPTURE_TIMEOUT_MS, MAX_CAPTURE_TIMEOUT_MS);
  const deadlineController = new AbortController();
  const timer = setTimeout(() => deadlineController.abort(new Error("Visual proof capture timed out.")), timeoutMs);
  timer.unref?.();
  const signal = options.signal ? AbortSignal.any([options.signal, deadlineController.signal]) : deadlineController.signal;

  await fs.promises.mkdir(options.outputDir, { recursive: true });
  const userDataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "daex-verify-chrome-"));
  const framesDir = options.spec.recordVideo ? await fs.promises.mkdtemp(path.join(os.tmpdir(), "daex-verify-frames-")) : null;

  let child: ChildProcess | null = null;
  let client: CdpClient | null = null;
  let page: CdpCommandChannel | null = null;
  let screencastActive = false;

  const scrub = (value: string) => scrubVerifyProofText(value, { folders: options.folders, secrets: options.secrets });
  const scrubCaption = (value: string) => scrubVerifyProofCaption(value, { folders: options.folders, secrets: options.secrets });

  const consoleErrors: string[] = [];
  const pushConsoleError = (msg: string): void => {
    if (!msg || consoleErrors.length >= MAX_TRACE_ENTRIES) return;
    const clean = scrub(msg).trim().slice(0, 400);
    if (clean && !consoleErrors.includes(clean)) consoleErrors.push(clean);
  };

  const networkLogState = {
    networkLoggingEnabled: true,
    networkLog: createBuiltInBrowserNetworkLog(),
    networkLogPending: new Map(),
    cdpNetworkFloodGate: new DiagnosticFloodGate({ maxPerWindow: CDP_NETWORK_FLOOD_MAX_PER_WINDOW }),
  };

  const onAbort = (): void => {
    void client?.close().catch(() => undefined);
    void stopChildTree(child);
  };
  signal.addEventListener("abort", onAbort, { once: true });

  const artifacts: CapturedProofArtifact[] = [];
  let pageText = "";
  let frameCount = 0;
  let lastFrameAt = 0;
  let pendingFrameWrite: Promise<void> = Promise.resolve();

  try {
    signal.throwIfAborted();
    const { width, height } = options.spec.viewport;
    const wsUrl = await launchVerifyChromium(binaryPath, userDataDir, width, height, signal, (spawned) => { child = spawned; }, options.log);
    signal.throwIfAborted();

    client = await CdpClient.connect(wsUrl, { timeoutMs: STARTUP_TIMEOUT_MS, signal });
    const activeClient = client;
    const targets = await activeClient.send<{ targetInfos?: Array<{ targetId: string; type: string }> }>("Target.getTargets");
    let pageTargetId = targets.targetInfos?.find((entry) => entry.type === "page")?.targetId ?? null;
    if (!pageTargetId) {
      const created = await activeClient.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
      pageTargetId = created.targetId;
    }

    const closeSecondaryPage = (targetInfo: unknown): boolean => {
      if (!isRecord(targetInfo)) return false;
      const id = typeof targetInfo.targetId === "string" ? targetInfo.targetId : null;
      if (targetInfo.type === "page" && id && id !== pageTargetId) {
        void activeClient.send("Target.closeTarget", { targetId: id }).catch(() => undefined);
        return true;
      }
      return false;
    };

    const guardFetch = async (channel: CdpCommandChannel): Promise<void> => {
      channel.on("Fetch.requestPaused", (params) => {
        if (!isRecord(params) || typeof params.requestId !== "string") return;
        const url = isRecord(params.request) && typeof params.request.url === "string" ? params.request.url : "";
        const allowed = isAllowedVerifyBrowserUrl(url);
        void channel
          .send(allowed ? "Fetch.continueRequest" : "Fetch.failRequest", {
            requestId: params.requestId,
            ...(!allowed ? { errorReason: "BlockedByClient" } : {}),
          })
          .catch(() => undefined);
      });
      await channel.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    };

    const onSubtargetAttached = (event: unknown): void => {
      if (!isRecord(event)) return;
      if (closeSecondaryPage(event.targetInfo)) return;
      const subSessionId = typeof event.sessionId === "string" ? event.sessionId : null;
      if (!subSessionId) return;
      const sub = activeClient.session(subSessionId);
      void (async () => {
        try {
          await guardFetch(sub);
        } catch {
          // Not every auxiliary target supports Fetch.
        } finally {
          if (event.waitingForDebugger === true) {
            await sub.send("Runtime.runIfWaitingForDebugger").catch(() => undefined);
          }
        }
      })();
    };

    activeClient.on("Target.targetCreated", (params) => {
      if (isRecord(params)) closeSecondaryPage(params.targetInfo);
    });
    activeClient.on("Target.attachedToTarget", onSubtargetAttached);
    await activeClient.send("Target.setDiscoverTargets", { discover: true }).catch(() => undefined);

    const attached = await activeClient.send<{ sessionId: string }>("Target.attachToTarget", { targetId: pageTargetId, flatten: true });
    page = activeClient.session(attached.sessionId);
    const activePage = page;
    activePage.on("Target.attachedToTarget", onSubtargetAttached);

    await Promise.all([
      activeClient.send("Browser.setDownloadBehavior", { behavior: "deny" }).catch(() => undefined),
      activeClient.send("Browser.resetPermissions").catch(() => undefined),
      activePage.send("Page.enable"),
      activePage.send("Runtime.enable"),
      activePage.send("Log.enable"),
      activePage.send("Network.enable"),
      guardFetch(activePage),
      activePage.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }),
      activeClient.send("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
        filter: [{ type: "page", exclude: false }, { type: "service_worker", exclude: false }, { type: "shared_worker", exclude: false }],
      }).catch(() => undefined),
    ]);

    activePage.on("Page.javascriptDialogOpening", (params) => {
      const type = isRecord(params) ? params.type : null;
      void activePage.send("Page.handleJavaScriptDialog", { accept: type === "alert" || type === "beforeunload" }).catch(() => undefined);
    });
    activePage.on("Runtime.consoleAPICalled", (params) => {
      if (!isRecord(params)) return;
      const type = typeof params.type === "string" ? params.type : "";
      if (type === "error" || type === "assert") pushConsoleError(formatConsoleArgs(params.args));
    });
    activePage.on("Runtime.exceptionThrown", (params) => {
      const details = isRecord(params) && isRecord(params.exceptionDetails) ? params.exceptionDetails : null;
      const exception = details && isRecord(details.exception) ? details.exception : null;
      const msg = (typeof exception?.description === "string" && exception.description)
        || (typeof details?.text === "string" && details.text)
        || "";
      if (msg) pushConsoleError(msg);
    });
    activePage.on("Log.entryAdded", (params) => {
      const entry = isRecord(params) && isRecord(params.entry) ? params.entry : null;
      if (entry?.level !== "error" || typeof entry.text !== "string") return;
      // Ignore network-block messages caused by Verify's own non-loopback Fetch guard (e.g. fonts/CDNs).
      if (/ERR_BLOCKED_BY_CLIENT/i.test(entry.text)) return;
      pushConsoleError(entry.text);
    });
    for (const method of ["Network.requestWillBeSent", "Network.responseReceived", "Network.loadingFinished", "Network.loadingFailed"]) {
      activePage.on(method, (event) => recordBrowserNetworkEvent(networkLogState, method, event));
    }

    await activePage.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });

    const capturePng = async (stage: "before" | "after", caption: string): Promise<void> => {
      signal.throwIfAborted();
      await activePage
        .send("Runtime.evaluate", {
          expression: "new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))",
          awaitPromise: true,
          returnByValue: true,
        })
        .catch(() => undefined);
      // Omit `clip` so CDP captures the current scrolled viewport (sized by setDeviceMetricsOverride),
      // rather than clamping to document origin (0, 0).
      const shot = await activePage.send<{ data?: string }>("Page.captureScreenshot", {
        format: "png",
      });
      if (!shot?.data) return;
      const bytes = Buffer.from(shot.data, "base64");
      if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_PROOF_BYTES) return;
      const filePath = path.join(options.outputDir, `${options.side}-${stage}.png`);
      await fs.promises.writeFile(filePath, bytes);
      artifacts.push({ kind: "image", filePath, contentType: "image/png", caption: scrubCaption(caption), side: options.side, stage });
    };

    const sensitiveValues = sensitiveVerifySecretValues(options.secrets);
    const pageContainsSecret = async (): Promise<boolean> => {
      if (!sensitiveValues.length) return false;
      const read = await activePage
        .send<{ result?: { value?: { ok?: boolean; text?: string } } }>("Runtime.evaluate", {
          expression: `(() => {
            const parts = [];
            const seen = new Set();
            const collectRoot = (root) => {
              if (!root || seen.has(root)) return;
              seen.add(root);
              // Use nodeType/tagName instead of instanceof so same-origin iframe realms are inspected too.
              if (root.nodeType === 9 && root.body && typeof root.body.innerText === "string") parts.push(root.body.innerText);
              else if (root.nodeType === 11 && typeof root.textContent === "string") parts.push(root.textContent);
              const nodes = root.querySelectorAll ? root.querySelectorAll("*") : [];
              for (const el of nodes) {
                const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
                if ((tag === "INPUT" || tag === "TEXTAREA") && typeof el.value === "string" && el.value) {
                  parts.push(el.value);
                }
                if (el.shadowRoot) collectRoot(el.shadowRoot);
                if (tag === "IFRAME") {
                  try {
                    if (el.contentDocument) collectRoot(el.contentDocument);
                  } catch { /* cross-origin iframe */ }
                }
              }
            };
            collectRoot(document);
            return { ok: true, text: parts.join("\\n") };
          })()`,
          returnByValue: true,
        })
        .catch(() => null);
      // Fail closed when project secrets are active and the DOM could not be inspected.
      if (!read?.result?.value?.ok) return true;
      const rendered = read.result.value.text ?? "";
      return Boolean(rendered && sensitiveValues.some((secret) => rendered.includes(secret)));
    };

    const discardArtifacts = async (): Promise<void> => {
      for (const item of artifacts.splice(0, artifacts.length)) {
        await fs.promises.rm(item.filePath, { force: true }).catch(() => undefined);
      }
    };

    const navigateAndWait = async (targetPath: string): Promise<string | null> => {
      const nav = await activePage.send<{ errorText?: string }>("Page.navigate", {
        url: resolveAppNavigationUrl(appOriginUrl, targetPath),
      });
      if (nav?.errorText) return nav.errorText;
      await waitForPageReady(activePage, signal);
      return null;
    };

    const locateWithRetry = async (
      selector: string,
      retryMs = 2_500,
    ): Promise<{ found?: boolean; x?: number; y?: number; width?: number; height?: number } | null> => {
      const deadline = Date.now() + retryMs;
      while (!signal.aborted) {
        const located = await activePage
          .send<{ result?: { value?: { found?: boolean; x?: number; y?: number; width?: number; height?: number } } }>(
            "Runtime.evaluate",
            { expression: locateElementScript(selector), returnByValue: true },
          )
          .catch(() => null);
        const box = located?.result?.value ?? null;
        if (box?.found) return box;
        if (Date.now() >= deadline) return box;
        await abortableSleep(120, signal);
      }
      return null;
    };

    const collectNetworkErrors = () => networkLogState.networkLog
      .list()
      .filter((entry) => {
        if (entry.error === null && (entry.status === null || entry.status < 400)) return false;
        // Exclude external requests intentionally blocked by Verify's own loopback-only Fetch guard.
        if (!isAllowedVerifyBrowserUrl(entry.url)) return false;
        if (entry.error && /BlockedByClient|ERR_BLOCKED_BY_CLIENT/i.test(entry.error)) return false;
        return true;
      })
      .slice(-MAX_TRACE_ENTRIES)
      .map((entry) => {
        const cleanUrl = redactUrlUserInfoAndQuery(entry.url);
        const status = entry.status !== null ? `HTTP ${entry.status}` : entry.error ?? "failed";
        return scrub(`${entry.method ?? "GET"} ${cleanUrl} -> ${status}`).slice(0, 300);
      });

    let deferredFrameData: string | null = null;
    const queueScreencastFrame = (data: string) => {
      if (!framesDir || signal.aborted || frameCount >= MAX_VIDEO_FRAMES) return;
      const index = ++frameCount;
      const framePath = path.join(framesDir, `frame-${String(index).padStart(4, "0")}.jpg`);
      pendingFrameWrite = pendingFrameWrite
        .then(() => fs.promises.writeFile(framePath, Buffer.from(data, "base64")))
        .catch((error: unknown) => {
          if (!signal.aborted) options.log?.("verify.screencast_frame_write_failed", { error: error instanceof Error ? error.message : String(error) });
        });
    };

    if (framesDir) {
      activePage.on("Page.screencastFrame", (params) => {
        if (!isRecord(params) || typeof params.sessionId !== "number" || typeof params.data !== "string") return;
        const sessionId = params.sessionId;
        const data = params.data;
        const now = Date.now();
        if (!signal.aborted && frameCount < MAX_VIDEO_FRAMES) {
          if (now - lastFrameAt >= VIDEO_MIN_FRAME_GAP_MS) {
            lastFrameAt = now;
            deferredFrameData = null;
            queueScreencastFrame(data);
          } else {
            // Keep the newest throttled frame so rapid final UI paints are flushed before encoding.
            deferredFrameData = data;
          }
        }
        void activePage.send("Page.screencastFrameAck", { sessionId }).catch(() => undefined);
      });
      await activePage
        .send("Page.startScreencast", { format: "jpeg", quality: 80, maxWidth: width, maxHeight: height, everyNthFrame: 1 })
        .then(() => { screencastActive = true; })
        .catch((error: unknown) => {
          options.log?.("verify.screencast_start_failed", { error: error instanceof Error ? error.message : String(error) });
        });
    }

    const initialNavError = await navigateAndWait(options.spec.path);
    if (initialNavError) {
      return {
        artifacts: [],
        pageText: "",
        consoleErrors,
        networkErrors: collectNetworkErrors(),
        note: `Navigation failed: ${scrub(initialNavError)}`,
      };
    }

    if (await pageContainsSecret()) {
      options.log?.("verify.visual_proof_secret_blocked", { side: options.side, stage: "before" });
      return {
        artifacts: [],
        pageText: "",
        consoleErrors,
        networkErrors: collectNetworkErrors(),
        note: "Visual proof skipped: rendered page contained a configured project secret.",
      };
    }

    const sideLabel = options.side === "head" ? "HEAD" : "BASE";
    const baseCaption = options.spec.caption || (options.side === "head" ? "Bug state" : "Baseline state");

    if (options.spec.captureBefore && options.spec.steps.length > 0) {
      await capturePng("before", `${sideLabel} (before): ${baseCaption}`);
    }

    let incompleteReason: string | null = null;
    let secretBlockedMidFlow = false;
    for (const step of options.spec.steps) {
      signal.throwIfAborted();
      if (step.kind === "goto") {
        const navError = await navigateAndWait(step.path);
        if (navError) {
          incompleteReason = `goto ${step.path} failed (${scrub(navError)})`;
          break;
        }
      } else if (step.kind === "click") {
        const box = await locateWithRetry(step.selector);
        if (!box?.found) {
          incompleteReason = `click target not found: ${step.selector}`;
          break;
        }
        const x = Math.max(1, Math.min(width - 1, Number(box.x) || 0));
        const y = Math.max(1, Math.min(height - 1, Number(box.y) || 0));
        if ((box.width ?? 0) > 0 && (box.height ?? 0) > 0) {
          await activePage.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
          await activePage.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
          await activePage.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
        } else {
          await activePage.send("Runtime.evaluate", { expression: `document.querySelector(${JSON.stringify(step.selector)})?.click()`, returnByValue: true });
        }
        await abortableSleep(200, signal);
      } else if (step.kind === "fill") {
        const box = await locateWithRetry(step.selector);
        if (!box?.found) {
          incompleteReason = `fill target not found: ${step.selector}`;
          break;
        }
        const filled = await activePage
          .send<{ result?: { value?: { ok?: boolean } } }>("Runtime.evaluate", {
            expression: fillElementScript(step.selector, step.value),
            returnByValue: true,
          })
          .catch(() => null);
        if (!filled?.result?.value?.ok) {
          incompleteReason = `fill failed for target: ${step.selector}`;
          break;
        }
        await abortableSleep(120, signal);
      } else if (step.kind === "press") {
        const special = SPECIAL_KEYS[step.key];
        const key = special?.key ?? step.key;
        const text = special?.text ?? (step.key.length === 1 ? step.key : undefined);
        await activePage.send("Input.dispatchKeyEvent", {
          type: text ? "keyDown" : "rawKeyDown",
          key,
          ...(special ? { code: special.code, windowsVirtualKeyCode: special.keyCode } : {}),
          ...(text ? { text, unmodifiedText: text } : {}),
        });
        await activePage.send("Input.dispatchKeyEvent", {
          type: "keyUp",
          key,
          ...(special ? { code: special.code, windowsVirtualKeyCode: special.keyCode } : {}),
        });
        await abortableSleep(120, signal);
      } else if (step.kind === "scroll") {
        await activePage.send("Runtime.evaluate", { expression: `window.scrollTo(${Number(step.x ?? 0)}, ${Number(step.y ?? 0)})`, returnByValue: true });
        await abortableSleep(100, signal);
      } else if (step.kind === "wait") {
        const waitLimit = Date.now() + (step.ms ?? (step.selector || step.text ? 4_000 : 400));
        if (!step.selector && !step.text) {
          await abortableSleep(step.ms ?? 400, signal);
        } else {
          let matched = false;
          while (!signal.aborted && Date.now() < waitLimit) {
            let selectorOk = !step.selector;
            if (step.selector) {
              const found = await activePage
                .send<{ result?: { value?: { found?: boolean } } }>("Runtime.evaluate", { expression: locateElementScript(step.selector), returnByValue: true })
                .catch(() => null);
              selectorOk = Boolean(found?.result?.value?.found);
            }
            let textOk = !step.text;
            if (step.text) {
              const read = await activePage
                .send<{ result?: { value?: { text?: string } } }>("Runtime.evaluate", { expression: readTextSource(null), returnByValue: true })
                .catch(() => null);
              textOk = Boolean(read?.result?.value?.text?.includes(step.text));
            }
            if (selectorOk && textOk) {
              matched = true;
              break;
            }
            await abortableSleep(120, signal);
          }
          if (!matched) {
            incompleteReason = `wait timed out for ${step.selector || step.text}`;
            break;
          }
        }
      }
      // Check for rendered secrets after EVERY step so screencast recordings cannot leak a secret
      // that appeared transiently on an intermediate page.
      if (await pageContainsSecret()) {
        secretBlockedMidFlow = true;
        break;
      }
    }

    if (secretBlockedMidFlow) {
      await discardArtifacts();
      options.log?.("verify.visual_proof_secret_blocked", { side: options.side, stage: "step" });
      return {
        artifacts: [],
        pageText: "",
        consoleErrors,
        networkErrors: collectNetworkErrors(),
        note: "Visual proof skipped: rendered page contained a configured project secret.",
      };
    }

    if (incompleteReason) {
      await discardArtifacts();
      return {
        artifacts: [],
        pageText: "",
        consoleErrors,
        networkErrors: collectNetworkErrors(),
        note: `Browser flow incomplete: ${scrub(incompleteReason)}`,
      };
    }

    await abortableSleep(200, signal);
    if (await pageContainsSecret()) {
      await discardArtifacts();
      options.log?.("verify.visual_proof_secret_blocked", { side: options.side, stage: "after" });
      return {
        artifacts: [],
        pageText: "",
        consoleErrors,
        networkErrors: collectNetworkErrors(),
        note: "Visual proof skipped: rendered page contained a configured project secret.",
      };
    }

    const afterCaption = options.spec.steps.length > 0 && options.spec.captureBefore
      ? `${sideLabel} (after): ${baseCaption}`
      : `${sideLabel}: ${baseCaption}`;
    await capturePng("after", afterCaption);

    if (screencastActive && framesDir) {
      await activePage.send("Page.stopScreencast").catch(() => undefined);
      screencastActive = false;
      if (deferredFrameData) {
        const finalFrame = deferredFrameData;
        deferredFrameData = null;
        queueScreencastFrame(finalFrame);
      }
      await pendingFrameWrite;
    }

    // Re-check AFTER the screenshot and screencast stop so a late async render during capture/recording
    // cannot sneak a project secret into the published PNG or MP4.
    if (await pageContainsSecret()) {
      await discardArtifacts();
      options.log?.("verify.visual_proof_secret_blocked", { side: options.side, stage: "post_capture" });
      return {
        artifacts: [],
        pageText: "",
        consoleErrors,
        networkErrors: collectNetworkErrors(),
        note: "Visual proof skipped: rendered page contained a configured project secret.",
      };
    }

    const readText = await activePage
      .send<{ result?: { value?: { text?: string } } }>("Runtime.evaluate", { expression: readTextSource(null), returnByValue: true })
      .catch(() => null);
    pageText = scrub(readText?.result?.value?.text ?? "").slice(0, 2_000);

    if (framesDir && frameCount >= 2) {
      const video = await encodeScreencastVideo(framesDir, frameCount, path.join(options.outputDir, `${options.side}-recording`), signal, options.log);
      if (video) {
        artifacts.push({
          kind: "video",
          filePath: video.filePath,
          contentType: video.contentType,
          caption: scrubCaption(`${sideLabel} recording: ${baseCaption}`),
          side: options.side,
          stage: "recording",
        });
      }
    }

    const networkErrors = collectNetworkErrors();

    return { artifacts, pageText, consoleErrors, networkErrors, note: null };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    if (screencastActive && page) {
      await Promise.race([page.send("Page.stopScreencast").catch(() => undefined), unrefTimeout(500)]);
    }
    if (client) {
      await Promise.race([client.close().catch(() => undefined), unrefTimeout(1_000)]);
    }
    await stopChildTree(child);
    // Drain in-flight frame writes before deleting framesDir (avoids Windows EBUSY handle leaks).
    await pendingFrameWrite.catch(() => undefined);
    await fs.promises.rm(userDataDir, { recursive: true, force: true, maxRetries: 3 }).catch((error: unknown) => {
      options.log?.("verify.proof_cleanup_failed", { target: "chrome_profile", error: error instanceof Error ? error.message : String(error) });
    });
    if (framesDir) {
      await fs.promises.rm(framesDir, { recursive: true, force: true, maxRetries: 3 }).catch((error: unknown) => {
        options.log?.("verify.proof_cleanup_failed", { target: "frames_dir", error: error instanceof Error ? error.message : String(error) });
      });
    }
  }
}

/* ---- Owned iOS Simulator Visual Proof Capture (macOS only) ---- */

async function recordIosSimulatorClip(
  udid: string,
  outputPath: string,
  seconds: number,
  signal?: AbortSignal,
  log?: LogFn,
): Promise<boolean> {
  if (signal?.aborted) return false;
  const child = spawn("xcrun", ["simctl", "io", udid, "recordVideo", "--codec=h264", "--force", outputPath], {
    detached: true,
    stdio: ["ignore", "ignore", "ignore"],
    windowsHide: true,
  });
  let spawnError: Error | null = null;
  child.once("error", (error) => {
    spawnError = error;
    log?.("verify.ios_record_spawn_failed", { error: error.message });
  });
  const onAbort = () => void terminateProcessTreeAsync(child, "SIGKILL");
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await abortableSleep(seconds * 1_000, signal ?? new AbortController().signal);
    if (!spawnError && !signal?.aborted && child.exitCode === null) {
      // Signal the detached process group so simctl (child of xcrun) finalizes the MP4 moov atom cleanly.
      try {
        if (typeof child.pid === "number") process.kill(-child.pid, "SIGINT");
        else child.kill("SIGINT");
      } catch {
        try { child.kill("SIGINT"); } catch { /* already gone */ }
      }
      await waitForExit(child, 4_000);
    }
    if (child.exitCode === null) await stopChildTree(child);
    if (spawnError || signal?.aborted) {
      await fs.promises.rm(outputPath, { force: true }).catch(() => undefined);
      return false;
    }
    const stat = await fs.promises.stat(outputPath).catch(() => null);
    return Boolean(stat?.isFile() && stat.size > 0 && stat.size <= MAX_VIDEO_PROOF_BYTES && (await hasValidMediaMagicBytes(outputPath, "video/mp4")));
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (child.exitCode === null) await stopChildTree(child);
  }
}

/**
 * Captures a screenshot (and optional short H.264 clip) from a Verify-owned macOS iOS Simulator.
 * Requires an explicit `ownedSimulatorUdid` provisioned for this run — never auto-discovers
 * arbitrary booted simulators on the developer's Mac.
 */
export async function captureIosSimulatorVisualProof(options: {
  ownedSimulatorUdid: string | null | undefined;
  spec: VerifyVisualProofSpec;
  outputDir: string;
  side: "head" | "base";
  folders?: readonly string[];
  secrets?: Readonly<Record<string, string>>;
  signal?: AbortSignal;
  log?: LogFn;
}): Promise<VerifyVisualCaptureResult> {
  if (process.platform !== "darwin") {
    return { artifacts: [], pageText: "", consoleErrors: [], networkErrors: [], note: "iOS Simulator proof requires macOS." };
  }
  if (!isValidSimulatorUdid(options.ownedSimulatorUdid)) {
    return {
      artifacts: [],
      pageText: "",
      consoleErrors: [],
      networkErrors: [],
      note: "iOS Simulator capture requires an explicit Verify-owned simulator UDID.",
    };
  }
  if (sensitiveVerifySecretValues(options.secrets).length > 0) {
    options.log?.("verify.ios_proof_withheld_secrets", { side: options.side });
    return {
      artifacts: [],
      pageText: "",
      consoleErrors: [],
      networkErrors: [],
      note: "Visual proof skipped: iOS Simulator capture is withheld when configured project secrets are injected.",
    };
  }
  const udid = options.ownedSimulatorUdid.trim();
  await fs.promises.mkdir(options.outputDir, { recursive: true });
  const sideLabel = options.side === "head" ? "HEAD" : "BASE";
  const baseCaption = options.spec.caption || (options.side === "head" ? "iOS bug state" : "iOS baseline state");
  const scrubCaption = (value: string) => scrubVerifyProofCaption(value, { folders: options.folders, secrets: options.secrets });

  const artifacts: CapturedProofArtifact[] = [];
  const screenshotPath = path.join(options.outputDir, `${options.side}-ios.png`);
  const shot = await runReapedCommand("xcrun", ["simctl", "io", udid, "screenshot", "--type=png", screenshotPath], {
    cwd: options.outputDir,
    timeoutMs: 15_000,
    maxBuffer: 1024 * 1024,
    ...(options.signal ? { signal: options.signal } : {}),
  }).catch((error: unknown) => {
    options.log?.("verify.ios_screenshot_failed", { error: error instanceof Error ? error.message : String(error) });
    return null;
  });
  if (shot?.exitCode === 0 && (await hasValidMediaMagicBytes(screenshotPath, "image/png"))) {
    const stat = await fs.promises.stat(screenshotPath).catch(() => null);
    if (stat?.isFile() && stat.size > 0 && stat.size <= MAX_IMAGE_PROOF_BYTES) {
      artifacts.push({
        kind: "image",
        filePath: screenshotPath,
        contentType: "image/png",
        caption: scrubCaption(`${sideLabel}: ${baseCaption}`),
        side: options.side,
        stage: "after",
      });
    }
  }
  if (options.spec.recordVideo && !options.signal?.aborted) {
    const videoPath = path.join(options.outputDir, `${options.side}-ios.mp4`);
    if (await recordIosSimulatorClip(udid, videoPath, IOS_RECORD_SECONDS, options.signal, options.log)) {
      artifacts.push({
        kind: "video",
        filePath: videoPath,
        contentType: "video/mp4",
        caption: scrubCaption(`${sideLabel} recording: ${baseCaption}`),
        side: options.side,
        stage: "recording",
      });
    }
  }
  return { artifacts, pageText: "", consoleErrors: [], networkErrors: [], note: null };
}

/** Dispatches live visual proof capture to headless Chromium or a Verify-owned macOS iOS Simulator. */
export async function captureVerifyVisualProof(options: {
  appUrl: string | null;
  ownedSimulatorUdid?: string | null;
  spec: VerifyVisualProofSpec;
  outputDir: string;
  side: "head" | "base";
  folders?: readonly string[];
  secrets?: Readonly<Record<string, string>>;
  chromiumPath?: string | null;
  timeoutMs?: number;
  signal?: AbortSignal;
  log?: LogFn;
}): Promise<VerifyVisualCaptureResult> {
  if (options.spec.surface === "ios_simulator") {
    return await captureIosSimulatorVisualProof({ ...options, ownedSimulatorUdid: options.ownedSimulatorUdid ?? null });
  }
  if (!options.appUrl) {
    return { artifacts: [], pageText: "", consoleErrors: [], networkErrors: [], note: "App URL was not available for browser proof." };
  }
  return await captureBrowserVisualProof({ ...options, appUrl: options.appUrl });
}
