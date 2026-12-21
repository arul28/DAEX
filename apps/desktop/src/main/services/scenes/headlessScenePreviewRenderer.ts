/**
 * Sandboxed headless Chromium CDP fallback for `daex scene preview`.
 *
 * Used only when the DAEX desktop app is not attached (headless Linux/macOS/
 * Windows Brain). Renders the exact same `hostPage(...)` + `buildSceneDocument`
 * + `SCENE_CONTENT_SECURITY_POLICY` as Electron's `scenePreviewRenderer.ts`,
 * with belt-and-braces network & process isolation:
 *
 *  - serialized queue (1 render at a time);
 *  - fresh temp `--user-data-dir` per render, deleted in `finally`;
 *  - OS sandbox on by default (Linux container retry with `--no-sandbox` only
 *    if Chromium immediately exits with a sandbox init error);
 *  - network blocked at three layers: CSP (`connect-src 'none'`), Chromium
 *    flags (`--proxy-server=http://127.0.0.1:0` + `--host-resolver-rules`),
 *    and CDP `Fetch.enable` failing every non-`data:`/`about:`/`blob:` request
 *    with `BlockedByClient` and recording a `policy` problem;
 *  - hard deadline kills the entire Chromium process group so `while(true){}`
 *    can never hang or leak processes.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildSceneDocument } from "../../../shared/chatSceneDocument";
import { isSceneParseFailure, parseSceneFence } from "../../../shared/chatScene";
import { sceneUsesThree } from "../../../shared/chatSceneThree";
import {
  lintSceneSource,
  SCENE_PREVIEW_WIDTH,
  scenePreviewTheme,
  sceneSourceFromInput,
  type ScenePreviewProblem,
  type ScenePreviewRequest,
  type ScenePreviewResult,
} from "../../../shared/scenePreview";
import { resolveExecutableFromKnownLocations } from "../ai/cliExecutableResolver";
import type { Logger } from "../logging/logger";
import { CdpClient, type CdpCommandChannel } from "../shared/cdpClient";
import {
  dedupeProblems,
  hostPage,
  LATE_ERROR_GRACE_MS,
  MAX_CAPTURE_HEIGHT,
  MAX_PROBLEMS,
  PREVIEW_DEADLINE_MS,
  PREVIEW_HARD_DEADLINE_MS,
  resolveFontFaceCss,
  resolveThreeSource,
  type PreviewState,
} from "./scenePreviewDocument";

/** A cold first start on a busy machine takes over 10 s. The hard deadline still caps the whole render. */
const STARTUP_TIMEOUT_MS = 20_000;
const LINUX_SANDBOX_ERROR_PATTERN = /no usable sandbox|suid sandbox|setuid|user namespace|clone.*eperm|sandbox.*failed/i;

export type HeadlessScenePreviewDeps = {
  appPath: string;
  rendererDir: string;
  logger?: Logger | null;
  /** Optional explicit Chromium binary path (defaults to auto-discovery). */
  chromiumPath?: string | null;
  /** Override settle deadline (defaults to `PREVIEW_DEADLINE_MS`). */
  settleDeadlineMs?: number;
  /** Override hard kill deadline (defaults to `PREVIEW_HARD_DEADLINE_MS`). */
  hardDeadlineMs?: number;
  /** Optional temp root for per-render `--user-data-dir` (defaults to `os.tmpdir()`). */
  tempRoot?: string;
};

export type HeadlessScenePreviewer = {
  render(request: ScenePreviewRequest): Promise<ScenePreviewResult>;
  dispose(): void;
};

function existingFile(candidate: string | null | undefined): string | null {
  if (!candidate) return null;
  const trimmed = candidate.trim();
  if (!trimmed) return null;
  try {
    return fs.statSync(trimmed).isFile() ? trimmed : null;
  } catch {
    return null;
  }
}

/** Discovers a local Chromium/Chrome/Edge/Brave binary across Linux, macOS, and Windows. */
export function resolveHeadlessChromiumBinary(explicitPath?: string | null): string | null {
  const override = existingFile(explicitPath)
    ?? existingFile(process.env.DAEX_CHROMIUM_PATH)
    ?? existingFile(process.env.CHROME_PATH);
  if (override) return override;

  if (process.platform === "darwin") {
    const macCandidates = [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
    ];
    for (const candidate of macCandidates) {
      const hit = existingFile(candidate);
      if (hit) return hit;
    }
    for (const name of ["google-chrome", "chromium", "chromium-browser"]) {
      const resolved = resolveExecutableFromKnownLocations(name);
      if (resolved) return resolved.path;
    }
    return null;
  }

  if (process.platform === "win32") {
    const roots = [
      process.env.PROGRAMFILES,
      process.env["PROGRAMFILES(X86)"],
      process.env.LOCALAPPDATA,
    ].filter((entry): entry is string => Boolean(entry?.trim()));
    const suffixes = [
      path.join("Google", "Chrome", "Application", "chrome.exe"),
      path.join("Chromium", "Application", "chrome.exe"),
      path.join("Microsoft", "Edge", "Application", "msedge.exe"),
      path.join("BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
    ];
    for (const root of roots) {
      for (const suffix of suffixes) {
        const hit = existingFile(path.join(root, suffix));
        if (hit) return hit;
      }
    }
    for (const name of ["chrome", "chromium", "msedge"]) {
      const resolved = resolveExecutableFromKnownLocations(name);
      if (resolved) return resolved.path;
    }
    return null;
  }

  // Linux / POSIX
  for (const name of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "brave-browser", "microsoft-edge"]) {
    const resolved = resolveExecutableFromKnownLocations(name);
    if (resolved) return resolved.path;
  }
  const linuxCandidates = [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
    "/usr/local/bin/chromium",
  ];
  for (const candidate of linuxCandidates) {
    const hit = existingFile(candidate);
    if (hit) return hit;
  }
  return null;
}

function buildChromiumArgs(userDataDir: string, width: number, noSandbox: boolean): string[] {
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
    "--metrics-recording-only",
    "--mute-audio",
    "--hide-scrollbars",
    "--proxy-server=http://127.0.0.1:0",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost",
    "--use-gl=angle",
    "--use-angle=swiftshader",
    "--enable-unsafe-swiftshader",
    `--window-size=${width},800`,
    ...(noSandbox ? ["--no-sandbox"] : []),
    "about:blank",
  ];
}

function killProcessTree(child: ChildProcess | null): void {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], { windowsHide: true, timeout: 3_000 });
    } catch {
      // Fall back to direct kill below.
    }
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
  }
}

function waitForExit(child: ChildProcess | null, timeoutMs = 2_000): Promise<void> {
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

/** Resolves to the browser's DevTools WebSocket URL. */
function spawnHeadlessChromium(
  binaryPath: string,
  userDataDir: string,
  width: number,
  noSandbox: boolean,
  onSpawn: (child: ChildProcess) => void,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(binaryPath, buildChromiumArgs(userDataDir, width, noSandbox), {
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
      child.stderr?.off("data", onStderr);
      child.off("error", onError);
      child.off("exit", onExit);
      if (error || !wsUrl) {
        killProcessTree(child);
        reject(error ?? new Error("Headless Chromium did not report a DevTools WebSocket URL."));
        return;
      }
      resolve(wsUrl);
    };
    const timer = setTimeout(() => {
      finish(new Error(`Headless Chromium did not start within ${STARTUP_TIMEOUT_MS / 1000}s.${stderr ? ` (${stderr.trim().slice(-300)})` : ""}`));
    }, STARTUP_TIMEOUT_MS);
    timer.unref?.();

    const onStderr = (chunk: Buffer): void => {
      stderr += chunk.toString("utf8");
      if (stderr.length > 8_192) stderr = stderr.slice(-4_096);
      const match = /DevTools listening on (ws:\/\/[^\s\r\n]+)/u.exec(stderr);
      if (match) finish(null, match[1]!);
    };
    const onError = (error: Error): void => {
      finish(new Error(`Could not start headless Chromium (${binaryPath}): ${error.message}`));
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      const detail = stderr.trim().split(/\r?\n/u).slice(-5).join(" | ");
      finish(new Error(`Headless Chromium exited early (code=${code}, signal=${signal})${detail ? `: ${detail}` : ""}`));
    };
    child.stderr?.on("data", onStderr);
    child.once("error", onError);
    child.once("exit", onExit);
  });
}

async function launchHeadlessChromiumWithSandboxRetry(
  binaryPath: string,
  userDataDir: string,
  width: number,
  onSpawn: (child: ChildProcess) => void,
  logger?: Logger | null,
): Promise<string> {
  try {
    return await spawnHeadlessChromium(binaryPath, userDataDir, width, false, onSpawn);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (process.platform === "linux" && LINUX_SANDBOX_ERROR_PATTERN.test(message)) {
      logger?.warn("scene_preview.headless_linux_no_sandbox_retry", { reason: message.slice(0, 300) });
      return await spawnHeadlessChromium(binaryPath, userDataDir, width, true, onSpawn);
    }
    throw error;
  }
}

function isAllowedSceneUrl(url: string): boolean {
  return url.startsWith("data:") || url.startsWith("about:") || url.startsWith("blob:");
}

function formatConsoleArgs(args: unknown): string {
  if (!Array.isArray(args)) return "";
  return args
    .map((entry) => {
      if (!entry || typeof entry !== "object") return String(entry ?? "");
      const obj = entry as { value?: unknown; description?: unknown; unserializableValue?: unknown };
      if (typeof obj.value === "string") return obj.value;
      if (obj.value !== undefined) return String(obj.value);
      if (typeof obj.unserializableValue === "string") return obj.unserializableValue;
      if (typeof obj.description === "string") return obj.description;
      return "";
    })
    .filter(Boolean)
    .join(" ");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function createHeadlessScenePreviewer(deps: HeadlessScenePreviewDeps): HeadlessScenePreviewer {
  let busy: Promise<unknown> = Promise.resolve();
  let disposed = false;
  let activeChild: ChildProcess | null = null;

  const renderOnce = async (
    request: ScenePreviewRequest,
    holder: { child: ChildProcess | null; client: CdpClient | null; aborted: boolean },
  ): Promise<ScenePreviewResult> => {
    const source = sceneSourceFromInput(String(request.source ?? ""));
    const width = Math.round(Math.max(
      SCENE_PREVIEW_WIDTH.min,
      Math.min(SCENE_PREVIEW_WIDTH.max, Number(request.width) || SCENE_PREVIEW_WIDTH.default),
    ));
    const problems: ScenePreviewProblem[] = [...lintSceneSource(source)];
    const parsed = parseSceneFence(source);
    if (isSceneParseFailure(parsed)) {
      return {
        title: null,
        width,
        height: 0,
        readyMs: null,
        settledMs: null,
        screenshotBase64: null,
        problems: [...problems, { kind: "error", message: `The chat would show this as code, not a view: ${parsed.detail}` }],
      };
    }

    const binaryPath = resolveHeadlessChromiumBinary(deps.chromiumPath);
    if (!binaryPath) {
      throw new Error(
        "Headless scene preview requires Chrome or Chromium installed on this machine (or set DAEX_CHROMIUM_PATH).",
      );
    }

    const theme = scenePreviewTheme(request.theme);
    const nonce = randomUUID();
    const threeSource = sceneUsesThree(parsed.html) ? await resolveThreeSource(deps) : "";
    const sceneDocument = buildSceneDocument({
      html: parsed.html,
      title: parsed.title,
      theme,
      nonce,
      fontFaceCss: resolveFontFaceCss(deps),
      ...(threeSource ? { threeSource } : {}),
    });

    const tempRoot = deps.tempRoot ?? os.tmpdir();
    await fs.promises.mkdir(tempRoot, { recursive: true });
    const userDataDir = await fs.promises.mkdtemp(path.join(tempRoot, "ade-scene-preview-"));
    let child: ChildProcess | null = null;
    let client: CdpClient | null = null;

    const pushProblem = (kind: ScenePreviewProblem["kind"], message: string): void => {
      if (problems.length >= MAX_PROBLEMS) return;
      problems.push({ kind, message: message.slice(0, 500) });
    };

    try {
      if (holder.aborted || disposed) {
        throw new Error("Headless scene preview was cancelled.");
      }
      // Kept from the spawn on, so the hard deadline can stop a slow start too.
      const wsUrl = await launchHeadlessChromiumWithSandboxRetry(binaryPath, userDataDir, width, (spawned) => {
        child = spawned;
        holder.child = spawned;
        activeChild = spawned;
      }, deps.logger);
      if (holder.aborted || disposed) {
        throw new Error("Headless scene preview was cancelled.");
      }

      client = await CdpClient.connect(wsUrl, { timeoutMs: STARTUP_TIMEOUT_MS });
      holder.client = client;

      const targets = await client.send<{ targetInfos?: Array<{ targetId: string; type: string }> }>("Target.getTargets");
      let pageTargetId = targets.targetInfos?.find((entry) => entry.type === "page")?.targetId ?? null;
      if (!pageTargetId) {
        const created = await client.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
        pageTargetId = created.targetId;
      }

      // Deny popups: close any secondary page target opened by the scene.
      await client.send("Target.setDiscoverTargets", { discover: true }).catch(() => {});
      client.on("Target.targetCreated", (params) => {
        const info = (params as { targetInfo?: { targetId?: string; type?: string } } | null)?.targetInfo;
        if (info?.type === "page" && info.targetId && info.targetId !== pageTargetId) {
          void client?.send("Target.closeTarget", { targetId: info.targetId }).catch(() => {});
        }
      });

      const attached = await client.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId: pageTargetId,
        flatten: true,
      });
      const page: CdpCommandChannel = client.session(attached.sessionId);

      await Promise.all([
        page.send("Page.enable"),
        page.send("Runtime.enable"),
        page.send("Log.enable"),
        page.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }),
        client.send("Browser.resetPermissions").catch(() => {}),
      ]);

      page.on("Fetch.requestPaused", (params) => {
        const record = params as { requestId?: string; request?: { url?: string } } | null;
        const requestId = record?.requestId;
        if (!requestId) return;
        const url = String(record?.request?.url ?? "");
        if (isAllowedSceneUrl(url)) {
          void page.send("Fetch.continueRequest", { requestId }).catch(() => {});
          return;
        }
        pushProblem("policy", `Refused to load network request: ${url}`);
        void page.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }).catch(() => {});
      });

      const handleConsoleMessage = (level: string, message: string): void => {
        if (!message || /^Uncaught /.test(message) || /Electron Security Warning/.test(message)) return;
        if (level === "error" || level === "warning") {
          const kind = /Content Security Policy|Refused to/i.test(message) ? "policy" : "console";
          pushProblem(kind, message);
        }
      };

      page.on("Runtime.consoleAPICalled", (params) => {
        const record = params as { type?: string; args?: unknown } | null;
        const type = record?.type ?? "";
        const level = type === "error" || type === "assert" ? "error" : type === "warning" ? "warning" : "info";
        handleConsoleMessage(level, formatConsoleArgs(record?.args));
      });

      page.on("Log.entryAdded", (params) => {
        const entry = (params as { entry?: { level?: string; text?: string } } | null)?.entry;
        if (!entry?.text) return;
        handleConsoleMessage(entry.level ?? "info", entry.text);
      });

      await page.send("Emulation.setDeviceMetricsOverride", {
        width,
        height: 800,
        deviceScaleFactor: 1,
        mobile: false,
      });

      const html = hostPage(sceneDocument, width, theme.bg, nonce, request.data ?? null);
      const dataUrl = `data:text/html;charset=utf-8;base64,${Buffer.from(html, "utf8").toString("base64")}`;
      await page.send("Page.navigate", { url: dataUrl });

      const readState = async (): Promise<PreviewState | null> => {
        const evaluated = await page.send<{ result?: { value?: unknown } }>("Runtime.evaluate", {
          expression: "window.__scenePreview ? JSON.parse(JSON.stringify(window.__scenePreview)) : null",
          returnByValue: true,
        });
        const value = evaluated?.result?.value;
        return value && typeof value === "object" ? (value as PreviewState) : null;
      };

      const settleDeadlineMs = deps.settleDeadlineMs ?? PREVIEW_DEADLINE_MS;
      const deadline = Date.now() + settleDeadlineMs;
      let state = await readState();
      while ((!state || state.settledMs === null) && Date.now() < deadline && !holder.aborted) {
        await sleep(100);
        if (holder.aborted) break;
        state = await readState();
      }
      if (!holder.aborted) {
        await sleep(LATE_ERROR_GRACE_MS);
        state = (await readState()) ?? state;
      }

      const finalState: PreviewState = state ?? { readyMs: null, settledMs: null, height: 120, errors: [] };
      if (finalState.readyMs === null) {
        pushProblem("timeout", "The scene never finished loading (no ready).");
      } else if (finalState.settledMs === null) {
        pushProblem(
          "timeout",
          `The scene never settled within ${settleDeadlineMs / 1000}s: a script that never returns (an endless loop) or a page that never stops changing. In the chat it would sit blank or never get a still.`,
        );
      }
      for (const message of finalState.errors) {
        if (problems.length >= MAX_PROBLEMS) break;
        problems.push({ kind: /policy/i.test(message) ? "policy" : "error", message });
      }

      const height = Math.max(1, Math.min(MAX_CAPTURE_HEIGHT, finalState.height));
      await page.send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await page.send("Runtime.evaluate", {
        expression: "new Promise(function(r){requestAnimationFrame(function(){requestAnimationFrame(function(){r(true)})})})",
        awaitPromise: true,
        returnByValue: true,
      });
      const shot = await page.send<{ data?: string }>("Page.captureScreenshot", {
        format: "png",
        clip: { x: 0, y: 0, width, height, scale: 1 },
        captureBeyondViewport: true,
      });

      return {
        title: parsed.title,
        width,
        height: finalState.height,
        readyMs: finalState.readyMs,
        settledMs: finalState.settledMs,
        screenshotBase64: shot?.data || null,
        problems: dedupeProblems(problems),
      };
    } catch (error) {
      if (!holder.aborted) {
        deps.logger?.warn("scene.headless_preview_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      throw error;
    } finally {
      if (client) {
        await client.close().catch(() => {});
      }
      killProcessTree(child);
      await waitForExit(child, 2_000);
      if (activeChild === child) activeChild = null;
      await fs.promises.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
    }
  };

  const renderWithHardDeadline = async (request: ScenePreviewRequest): Promise<ScenePreviewResult> => {
    if (disposed) {
      throw new Error("The headless scene previewer has been disposed.");
    }
    const hardDeadlineMs = deps.hardDeadlineMs ?? PREVIEW_HARD_DEADLINE_MS;
    const holder: { child: ChildProcess | null; client: CdpClient | null; aborted: boolean } = {
      child: null,
      client: null,
      aborted: false,
    };
    let timer: ReturnType<typeof setTimeout> | null = null;
    const deadline = new Promise<ScenePreviewResult>((resolve) => {
      timer = setTimeout(() => {
        holder.aborted = true;
        void holder.client?.close().catch(() => {});
        killProcessTree(holder.child);
        resolve({
          title: null,
          width: Math.round(Math.max(
            SCENE_PREVIEW_WIDTH.min,
            Math.min(SCENE_PREVIEW_WIDTH.max, Number(request.width) || SCENE_PREVIEW_WIDTH.default),
          )),
          height: 0,
          readyMs: null,
          settledMs: null,
          screenshotBase64: null,
          problems: [{
            kind: "timeout",
            message: `The scene kept its page busy for ${hardDeadlineMs / 1000}s and was stopped. Look for an endless loop in its script.`,
          }],
        });
      }, hardDeadlineMs);
    });

    const renderPromise = renderOnce(request, holder);
    // Prevent unhandled rejection if the hard deadline wins the race and
    // renderOnce subsequently rejects on closed CDP / killed Chromium.
    void renderPromise.catch(() => undefined);
    try {
      return await Promise.race([renderPromise, deadline]);
    } finally {
      if (timer) clearTimeout(timer);
      if (holder.aborted) {
        // Bound the post-kill cleanup wait so an un-cancellable pre-spawn await
        // (such as a hung asset fetch) can never outlast the hard deadline.
        await Promise.race([renderPromise.catch(() => undefined), sleep(3_000)]);
      }
    }
  };

  return {
    render(request: ScenePreviewRequest): Promise<ScenePreviewResult> {
      if (disposed) {
        return Promise.reject(new Error("The headless scene previewer has been disposed."));
      }
      const run = busy.then(() => renderWithHardDeadline(request));
      busy = run.catch(() => undefined);
      return run;
    },
    dispose(): void {
      disposed = true;
      killProcessTree(activeChild);
      activeChild = null;
    },
  };
}
