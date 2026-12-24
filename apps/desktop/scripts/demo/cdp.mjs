/**
 * A small Chrome DevTools Protocol client for the demo film capture: start a
 * headless Chrome, open one page, send commands, and drive real input (the
 * pointer and the keyboard), so the app reacts exactly as it does to a person.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

function chromeCandidates() {
  if (process.env.CHROME_PATH) return [process.env.CHROME_PATH];
  if (process.platform === "win32") {
    const roots = [process.env.LOCALAPPDATA, process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"]].filter(Boolean);
    return roots.map((root) => path.join(root, "Google", "Chrome", "Application", "chrome.exe"));
  }
  if (process.platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ];
  }
  return ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium"];
}

function resolveChrome() {
  const chrome = chromeCandidates().find((candidate) => candidate === process.env.CHROME_PATH || existsSync(candidate));
  if (!chrome) throw new Error("Chrome was not found; set CHROME_PATH to its executable");
  return chrome;
}

export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function killBrowserTreeSync(child, signal = "SIGTERM") {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  if (process.platform === "win32") {
    if (typeof pid === "number" && pid > 0) {
      try {
        spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      } catch {
        // fall through to direct kill
      }
    }
    try { child.kill(signal); } catch {}
    return;
  }
  if (typeof pid === "number" && Number.isInteger(pid) && pid >= 2) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Group may already be gone; fall through to direct kill.
    }
  }
  try { child.kill(signal); } catch {}
}

export async function launchChrome({ width, height }) {
  const chromePath = resolveChrome();
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), "ade-film-chrome-"));
  const child = spawn(chromePath, [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    `--window-size=${width},${height}`,
    "--hide-scrollbars",
    "--mute-audio",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "about:blank",
  ], {
    stdio: ["ignore", "ignore", "pipe"],
    detached: process.platform !== "win32",
    windowsHide: true,
  });

  let closed = false;
  const emergencyCleanup = () => {
    if (closed) return;
    closed = true;
    killBrowserTreeSync(child, "SIGKILL");
    try { rmSync(profile, { recursive: true, force: true }); } catch {}
  };
  const onSignal = (signal) => {
    emergencyCleanup();
    process.exit(signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 129);
  };
  const signals = process.platform === "win32" ? ["SIGINT", "SIGTERM"] : ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const sig of signals) process.once(sig, onSignal);
  process.once("exit", emergencyCleanup);
  const detachHandlers = () => {
    for (const sig of signals) process.removeListener(sig, onSignal);
    process.removeListener("exit", emergencyCleanup);
  };

  const stopChildAndClean = async (client) => {
    if (closed) return;
    closed = true;
    detachHandlers();
    if (client) {
      try {
        await Promise.race([client.send("Browser.close"), wait(1_500)]);
      } catch {
        // Fall through to process-group termination below.
      }
    }
    if (child.exitCode === null && child.signalCode === null) {
      killBrowserTreeSync(child, "SIGTERM");
      await Promise.race([
        new Promise((resolve) => child.once("exit", resolve)),
        wait(2_000),
      ]);
    }
    if (child.exitCode === null && child.signalCode === null) {
      killBrowserTreeSync(child, "SIGKILL");
      await Promise.race([
        new Promise((resolve) => child.once("exit", resolve)),
        wait(1_000),
      ]);
    }
    await fs.rm(profile, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  };

  try {
    const port = await new Promise((resolve, reject) => {
      let buffer = "";
      const timer = setTimeout(() => {
        killBrowserTreeSync(child, "SIGKILL");
        reject(new Error("Chrome did not start"));
      }, 15_000);
      child.stderr.on("data", (chunk) => {
        buffer += chunk.toString();
        const match = buffer.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
        if (match) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      });
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("exit", () => {
        clearTimeout(timer);
        reject(new Error("Chrome exited"));
      });
    });
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const page = targets.find((target) => target.type === "page");
    const client = await connect(page.webSocketDebuggerUrl);
    return {
      client,
      close: () => stopChildAndClean(client),
    };
  } catch (error) {
    await stopChildAndClean(null);
    throw error;
  }
}

async function connect(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  let nextId = 1;
  const pending = new Map();
  const listeners = new Map();
  socket.addEventListener("message", (message) => {
    const data = JSON.parse(String(message.data));
    if (data.id && pending.has(data.id)) {
      const { resolve, reject } = pending.get(data.id);
      pending.delete(data.id);
      if (data.error) reject(new Error(`${data.error.message} ${data.error.data ?? ""}`));
      else resolve(data.result);
    } else if (data.method) {
      for (const listener of listeners.get(data.method) ?? []) listener(data.params);
    }
  });
  return {
    send(method, params = {}) {
      const id = nextId++;
      socket.send(JSON.stringify({ id, method, params }));
      return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    },
    on(method, listener) {
      listeners.set(method, [...(listeners.get(method) ?? []), listener]);
    },
  };
}

const KEYS = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Tab: { code: "Tab", keyCode: 9 },
  Escape: { code: "Escape", keyCode: 27 },
  Backspace: { code: "Backspace", keyCode: 8 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
};

/** Real input and page helpers on one CDP client. */
export function pageTools(client) {
  return {
    async evaluate(expression) {
      const result = await client.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
      return result.result.value;
    },
    async press(key) {
      const spec = KEYS[key];
      if (!spec) throw new Error(`unknown key ${key}`);
      const base = { key, code: spec.code, windowsVirtualKeyCode: spec.keyCode, nativeVirtualKeyCode: spec.keyCode };
      await client.send("Input.dispatchKeyEvent", { type: spec.text ? "keyDown" : "rawKeyDown", ...base, ...(spec.text ? { text: spec.text, unmodifiedText: spec.text } : {}) });
      await client.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
    },
    async typeChar(char) {
      const upper = char.toUpperCase();
      const keyCode = /[a-z0-9]/i.test(char) ? upper.charCodeAt(0) : char === " " ? 32 : 0;
      const base = { key: char, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode };
      await client.send("Input.dispatchKeyEvent", { type: "keyDown", ...base, text: char, unmodifiedText: char });
      await client.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
    },
    async mouse(type, x, y, { button = "none", clickCount = 0 } = {}) {
      await client.send("Input.dispatchMouseEvent", { type, x, y, button, clickCount, buttons: button === "left" ? 1 : button === "right" ? 2 : 0 });
    },
    async wheel(x, y, deltaY) {
      await client.send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: 0, deltaY });
    },
  };
}
