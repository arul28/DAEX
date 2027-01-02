#!/usr/bin/env node
/**
 * Standalone, isolated post-deploy continuity & reset reproduction for hosted DAEX Web.
 *
 * Drives the real built `apps/desktop/dist/web-client` bundle in headless Chrome over CDP
 * (Node 24+ built-in WebSocket, zero extra dependencies, zero real network or personal data).
 *
 * Fixture setup:
 *   - Serves `dist/web-client` from 127.0.0.1:<ephemeral> with `_worker.js` 404 semantics
 *     (`404 text/plain`, `Cache-Control: no-store`) for any `/assets/*` chunk not already
 *     loaded before the simulated Cloudflare Pages deploy cutover.
 *   - Intercepts every `https://*` request inside Chrome via CDP `Fetch.enable` and answers
 *     account-directory (`/cloud/bootstrap` 80 ms, `/account/machines` 60 ms,
 *     `/account/projects` 40 ms, `/account/projects/changes` 500 ms, `/client/minimum` 30 ms,
 *     `/releases/latest` 30 ms), Clerk token/userinfo (50 ms / 30 ms), and push-relay (30 ms)
 *     locally with a synthetic test identity (`user_fixture_001` / `fixture@example.invalid`).
 *   - Seeds IndexedDB (`ade-web-client`) inside an isolated throwaway Chrome profile that is
 *     deleted on exit. Never touches root `.ade`, `~/.ade`, or real credentials.
 *
 * Scenarios measured:
 *   1. Signed-in boot on `/` -> TTI, `Starting DAEX` card, `Checking your account…` flash,
 *      and pre-shell `LaunchGate` blank skeleton (`RouteLoadingFallback`).
 *   2. Deploy cutover while working (no user input) -> waits for `PostBootIdleOverlays`
 *      (`OnboardingBootstrap`, `FoundFeatureToasts`, `SurveyHost` 404s) and counts resets.
 *   3. Deploy cutover + `vite:preloadError` -> zero unexpected reload.
 *   4. Deploy cutover + unhandled background chunk rejection -> zero unexpected reload.
 *   4b. Explicit `"Show me around again"` (`ade:welcome-video:replay`) after idle
 *       `OnboardingBootstrap` 404 -> recovers via reload (outside `SilentErrorBoundary`).
 *   5. Deploy cutover + explicit SPA navigation to unloaded route `/upstream` (must recover).
 *   5b. Real dynamic `renderer-*.css` (`import("../../index.css")`) 404 during signed-in boot
 *       -> refuses unstyled mount and recovers via boot reload into styled workspace.
 *   6. Explicit `window.ade.account.signOut()` (must unmount `<main>` and show `launch-gate`).
 *
 * Usage:
 *   npm --prefix apps/desktop run build:webclient
 *   node scripts/perf/web/post-deploy-reset.mjs [--assert] [--dist <dir>]
 *     [--bootstrap-delay-ms 80] [--idle-wait-ms 5500] [--profile-dir <dir>]
 *
 * Environment: CHROME_PATH overrides Chrome / chrome-headless-shell discovery.
 */
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "../../..");
const argv = process.argv.slice(2);

function optionValue(name, fallback) {
  const index = argv.indexOf(name);
  if (index < 0) return fallback;
  const next = argv[index + 1];
  if (next === undefined || next.startsWith("--")) {
    throw new Error(`${name} requires a value`);
  }
  return next;
}

const DIST_DIR = path.resolve(optionValue("--dist", path.join(repoRoot, "apps/desktop/dist/web-client")));
const BOOTSTRAP_DELAY_MS = Math.max(0, Number(optionValue("--bootstrap-delay-ms", "80")));
const IDLE_WAIT_MS = Math.max(500, Number(optionValue("--idle-wait-ms", "5500")));
const ASSERT_MODE = argv.includes("--assert");
const PROFILE_PARENT = optionValue("--profile-dir", null);

if (!fs.existsSync(path.join(DIST_DIR, "index.html"))) {
  throw new Error(`Built web client not found at ${DIST_DIR}. Run: npm --prefix apps/desktop run build:webclient`);
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
};

function findPlaywrightChromium() {
  const cacheRoots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "ms-playwright"),
    path.join(os.homedir(), "Library/Caches/ms-playwright"),
    path.join(os.homedir(), ".cache/ms-playwright"),
  ].filter(Boolean);
  for (const root of cacheRoots) {
    if (!fs.existsSync(root)) continue;
    const dirs = fs.readdirSync(root)
      .filter((name) => name.startsWith("chromium_headless_shell-") || name.startsWith("chromium-"))
      .sort()
      .reverse();
    for (const dir of dirs) {
      const base = path.join(root, dir);
      for (const rel of [
        "chrome-headless-shell-win64/chrome-headless-shell.exe",
        "chrome-win64/chrome.exe",
        "chrome-headless-shell-mac-arm64/chrome-headless-shell",
        "chrome-headless-shell-mac-x64/chrome-headless-shell",
        "chrome-headless-shell-linux64/chrome-headless-shell",
        "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
        "chrome-linux/chrome",
      ]) {
        const candidate = path.join(base, rel);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  return null;
}

function resolveChromeBinary() {
  const windowsRoots = [process.env.LOCALAPPDATA, process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"]].filter(Boolean);
  const candidates = [
    process.env.CHROME_PATH,
    findPlaywrightChromium(),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ...windowsRoots.flatMap((root) => [
      path.join(root, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(root, "Chromium", "Application", "chrome.exe"),
    ]),
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) throw new Error("No Chrome/Chromium binary found; set CHROME_PATH");
  return found;
}

function createIsolatedProfileDir() {
  const base = PROFILE_PARENT ? path.resolve(PROFILE_PARENT) : os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, "ade-web-reset-repro-"));
}

function makeSyntheticJwt(sub, email, expSec) {
  const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  return `${b64u({ alg: "RS256", typ: "JWT" })}.${b64u({ sub, email, name: "Fixture User", exp: expSec })}.fixture_sig`;
}

async function startFixtureServer() {
  const state = {
    deployCutover: false,
    loadedAssetsBeforeCutover: new Set(),
    cutover404Assets: [],
    blockUnloadedAssets: false,
    idleOverlaysOnly: false,
    failNextCssPath: null,
    failedCssAssets: [],
    reloadCountForHtml: 0,
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
      if (pathname.includes("\0") || pathname.includes("\\") || pathname.split("/").includes("..")) throw new Error();
    } catch {
      res.writeHead(400).end();
      return;
    }

    if (pathname.startsWith("/_r")) {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ gravityMeasure: false }));
      return;
    }
    if (pathname.startsWith("/_t/")) {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ status: 1 }));
      return;
    }

    if (pathname.startsWith("/assets/")) {
      const filePath = path.join(DIST_DIR, pathname.slice(1));
      if (state.failNextCssPath && state.failNextCssPath.test(pathname)) {
        state.failedCssAssets.push(pathname);
        res.writeHead(404, {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        res.end("Not found\n");
        return;
      }
      if (
        state.deployCutover
        && state.blockUnloadedAssets
        && (!state.idleOverlaysOnly || /^\/assets\/(OnboardingBootstrap|FoundFeatureToasts|SurveyHost)-/.test(pathname))
        && !state.loadedAssetsBeforeCutover.has(pathname)
      ) {
        state.cutover404Assets.push(pathname);
        // Exact `_worker.js` response for chunks removed by a Cloudflare Pages deploy.
        res.writeHead(404, {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        res.end("Not found\n");
        return;
      }
      if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        res.writeHead(404, {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end("Not found\n");
        return;
      }
      if (!state.deployCutover || state.idleOverlaysOnly) {
        state.loadedAssetsBeforeCutover.add(pathname);
      }
      const ext = path.extname(filePath);
      res.writeHead(200, {
        "content-type": MIME[ext] || "application/octet-stream",
        "cache-control": "no-store",
      });
      fs.createReadStream(filePath).pipe(res);
      return;
    }

    const staticCandidate = path.join(DIST_DIR, pathname.replace(/^\/+/, ""));
    if (pathname !== "/" && fs.existsSync(staticCandidate) && fs.statSync(staticCandidate).isFile()) {
      const ext = path.extname(staticCandidate);
      res.writeHead(200, { "content-type": MIME[ext] || "application/octet-stream", "cache-control": "no-store" });
      fs.createReadStream(staticCandidate).pipe(res);
      return;
    }

    state.reloadCountForHtml += 1;
    // After a reload triggered by deploy cutover or injected CSS 404, serve the new build.
    if (state.deployCutover && state.reloadCountForHtml > 1) {
      state.blockUnloadedAssets = false;
    }
    if (state.failNextCssPath && state.reloadCountForHtml > 1) {
      state.failNextCssPath = null;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
    fs.createReadStream(path.join(DIST_DIR, "index.html")).pipe(res);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { server, port, state };
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", reject, { once: true });
    });
    this.ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) ?? []) fn(msg.params);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  on(method, fn) {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(fn);
    return () => set.delete(fn);
  }
  close() {
    try { this.ws.close(); } catch {}
  }
}

function launchChrome(chromeBin, profileDir) {
  return spawn(chromeBin, [
    "--headless=new",
    "--disable-gpu",
    "--disable-background-networking",
    "--no-first-run",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    `--user-data-dir=${profileDir}`,
    "--remote-debugging-port=0",
    "about:blank",
  ], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
}

async function connectToChrome(proc) {
  const wsUrl = await new Promise((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(() => reject(new Error(`Chrome startup timeout: ${stderr}`)), 15_000);
    proc.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (${code}): ${stderr}`));
    });
  });

  const browserPort = Number(new URL(wsUrl).port);
  const targets = await (await fetch(`http://127.0.0.1:${browserPort}/json/list`)).json();
  const pageTarget = targets.find((t) => t.type === "page") || targets[0];
  const cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
  await cdp.ready;
  return cdp;
}

async function setupInterception(cdp, localPort) {
  const nowSec = Math.floor(Date.now() / 1000);
  const jwt = makeSyntheticJwt("user_fixture_001", "fixture@example.invalid", nowSec + 3600);
  const origin = `http://127.0.0.1:${localPort}`;
  const corsHeaders = [
    { name: "access-control-allow-origin", value: origin },
    { name: "access-control-allow-methods", value: "GET, POST, PUT, PATCH, DELETE, OPTIONS" },
    { name: "access-control-allow-headers", value: "authorization, content-type, accept, x-ade-correlation-id, x-ade-client, x-ade-client-version, if-none-match" },
    { name: "content-type", value: "application/json" },
    { name: "cache-control", value: "no-store" },
  ];

  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "https://*" }] });

  const fulfillJson = async (requestId, status, body, delayMs = 0) => {
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    try {
      await cdp.send("Fetch.fulfillRequest", {
        requestId,
        responseCode: status,
        responseHeaders: corsHeaders,
        body: Buffer.from(JSON.stringify(body)).toString("base64"),
      });
    } catch {}
  };

  cdp.on("Fetch.requestPaused", async (params) => {
    const { requestId, request } = params;
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      try {
        await cdp.send("Fetch.fulfillRequest", {
          requestId,
          responseCode: 204,
          responseHeaders: corsHeaders,
          body: "",
        });
      } catch {}
      return;
    }

    if (url.hostname === "ade-account-directory-production.arulsharma1028.workers.dev") {
      if (url.pathname === "/cloud/bootstrap") {
        await fulfillJson(requestId, 200, {
          machines: { machines: [], forgotten: [], removed: [] },
          cloudAccess: { allowed: true, plan: "free", status: "active", tier: "free" },
          cloudAccount: { plan: "free", status: "active", hoursUsed: 0, hoursLimit: 10, diskGb: 10, machines: [] },
          instances: [],
        }, BOOTSTRAP_DELAY_MS);
        return;
      }
      if (url.pathname === "/account/machines") {
        await fulfillJson(requestId, 200, { machines: [], forgotten: [], removed: [] }, 60);
        return;
      }
      if (url.pathname === "/account/projects") {
        await fulfillJson(requestId, 200, { projects: [], cursor: "c1" }, 40);
        return;
      }
      if (url.pathname === "/account/projects/changes") {
        await fulfillJson(requestId, 200, { changed: false, cursor: "c1" }, 500);
        return;
      }
      if (url.pathname === "/client/minimum") {
        await fulfillJson(requestId, 200, { minimum: null, links: {} }, 30);
        return;
      }
      if (url.pathname === "/releases/latest") {
        await fulfillJson(requestId, 200, { stable: "1.2.158", beta: "1.2.158" }, 30);
        return;
      }
      if (url.pathname.startsWith("/cloud/")) {
        await fulfillJson(requestId, 200, { ok: true, items: [], instances: [], chats: [], sessions: [], projects: [] }, 40);
        return;
      }
      if (url.pathname.startsWith("/account/settings")) {
        await fulfillJson(requestId, 200, { items: {}, itemResults: {} }, 30);
        return;
      }
      await fulfillJson(requestId, 200, { ok: true }, 30);
      return;
    }

    if (url.hostname === "clerk.ade-app.dev") {
      if (url.pathname.endsWith("/oauth/token")) {
        await fulfillJson(requestId, 200, { access_token: jwt, refresh_token: "rt_fixture_001", expires_in: 3600 }, 50);
        return;
      }
      if (url.pathname.endsWith("/oauth/userinfo")) {
        await fulfillJson(requestId, 200, { sub: "user_fixture_001", email: "fixture@example.invalid", name: "Fixture User" }, 30);
        return;
      }
    }

    if (url.hostname === "ade-push-relay.arulsharma1028.workers.dev") {
      await fulfillJson(requestId, 200, { items: [], unreadCount: 0 }, 30);
      return;
    }

    // Block all other external traffic cleanly.
    try {
      await cdp.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
    } catch {}
  });

  return { jwt };
}

async function evalJs(cdp, expression) {
  const res = await cdp.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (res.exceptionDetails) {
    throw new Error(`Eval error: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description || ""}`);
  }
  return res.result?.value;
}

async function seedSignedInSession(cdp, origin, jwt) {
  await cdp.send("Page.navigate", { url: `${origin}/linear-return` });
  await new Promise((r) => setTimeout(r, 300));
  const expiresAtMs = Date.now() + 3600_000;
  await evalJs(cdp, `
    new Promise((resolve, reject) => {
      const req = indexedDB.open("ade-web-client", 3);
      req.onupgradeneeded = () => {
        const db = req.result;
        for (const name of ["environments", "secrets", "keys", "meta", "account", "catalogs"]) {
          if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
        }
      };
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction(["account", "meta"], "readwrite");
        tx.objectStore("account").put({
          version: 1,
          refreshToken: "rt_fixture_001",
          issuer: "https://clerk.ade-app.dev",
          clientId: "Az7TbviBocyXjZk1",
          userId: "user_fixture_001",
          email: "fixture@example.invalid",
          name: "Fixture User",
          imageUrl: null,
          accessToken: ${JSON.stringify(jwt)},
          accessTokenExpiresAtMs: ${expiresAtMs},
        }, "oauthSession");
        tx.oncomplete = () => { db.close(); resolve(true); };
        tx.onerror = () => reject(tx.error);
      };
    })
  `);
}

async function waitForCondition(cdp, expr, timeoutMs = 15_000, pollMs = 30) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const val = await evalJs(cdp, expr);
      if (val) return { ok: true, elapsedMs: Date.now() - start, val };
    } catch {}
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return { ok: false, elapsedMs: Date.now() - start, val: null };
}

async function main() {
  const chromeBin = resolveChromeBinary();
  const profileDir = createIsolatedProfileDir();
  const { server, port, state } = await startFixtureServer();
  const origin = `http://127.0.0.1:${port}`;
  const proc = launchChrome(chromeBin, profileDir);
  let cdp;
  let frameNavigations = 0;

  try {
    cdp = await connectToChrome(proc);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    const { jwt } = await setupInterception(cdp, port);

    cdp.on("Page.frameNavigated", (p) => {
      if (!p.frame.parentId) frameNavigations += 1;
    });

    await seedSignedInSession(cdp, origin, jwt);

    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `
        window.__reproEvents = [];
        window.__reproT0 = performance.now();
        const record = () => {
          const text = document.body?.innerText || "";
          const hasStartingCard = text.includes("Starting DAEX");
          const hasUpdatingCard = text.includes("Updating DAEX");
          const hasCheckingAccount = text.includes("Checking your account");
          const hasSkeleton = Boolean(document.querySelector('[aria-label="Loading tab"]'));
          const hasAppShell = Boolean(document.querySelector('main'));
          const key = [hasStartingCard, hasUpdatingCard, hasCheckingAccount, hasSkeleton, hasAppShell].join(",");
          const last = window.__reproEvents[window.__reproEvents.length - 1];
          if (!last || last.key !== key) {
            window.__reproEvents.push({
              t: Math.round(performance.now() - window.__reproT0),
              key,
              hasStartingCard,
              hasUpdatingCard,
              hasCheckingAccount,
              hasSkeleton,
              hasAppShell,
            });
          }
        };
        const obs = new MutationObserver(record);
        document.addEventListener("DOMContentLoaded", () => {
          record();
          obs.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
        });
      `,
    });

    // Scenario 1: Signed-in boot & visual phases on `/`
    frameNavigations = 0;
    const bootStart = Date.now();
    await cdp.send("Page.navigate", { url: `${origin}/` });
    const bootReady = await waitForCondition(
      cdp,
      `Boolean(document.querySelector('main') && !document.querySelector('[aria-label="Loading tab"]'))`,
      20_000,
    );
    const bootTtiMs = Date.now() - bootStart;
    const bootEvents = await evalJs(cdp, `window.__reproEvents`);
    const sawLaunchGateSkeletonBeforeShell = bootEvents.some((e) => e.hasSkeleton && !e.hasAppShell);

    // Scenario 2: Deploy cutover while working (no input) -> PostBootIdleOverlays 404s
    // The first <main> can precede the initial composer's downloads. Losing
    // those is a foreground failure, which would confound the idle check.
    const navsBeforeIdle = frameNavigations;
    state.idleOverlaysOnly = true;
    state.deployCutover = true;
    state.blockUnloadedAssets = true;
    await evalJs(cdp, `window.__workspaceSessionToken = "alive-session-1"`);
    const idleStart = Date.now();
    await new Promise((r) => setTimeout(r, IDLE_WAIT_MS));
    const afterIdleSessionAlive = await evalJs(cdp, `window.__workspaceSessionToken === "alive-session-1"`).catch(() => false);
    const afterIdleNavs = frameNavigations - navsBeforeIdle;
    const afterIdle404s = [...state.cutover404Assets];
    state.idleOverlaysOnly = false;
    if (!afterIdleSessionAlive) {
      await waitForCondition(
        cdp,
        `Boolean(document.querySelector('main') && !document.querySelector('[aria-label="Loading tab"]'))`,
        20_000,
      );
    }
    const afterIdleDisruptionMs = afterIdleSessionAlive ? 0 : (Date.now() - idleStart);

    // Scenario 3: Deploy cutover + vite:preloadError while working (hover / Shiki / optional import)
    state.deployCutover = true;
    state.blockUnloadedAssets = true;
    state.reloadCountForHtml = 1;
    await evalJs(cdp, `window.__workspaceSessionToken = "alive-session-2"`);
    const navsBeforePreload = frameNavigations;
    const preloadStart = Date.now();
    await evalJs(cdp, `(() => {
      const e = new Event("vite:preloadError", { cancelable: true });
      e.payload = new TypeError("Failed to fetch dynamically imported module: ${origin}/assets/ShikiGrammar-oldhash1.js");
      window.dispatchEvent(e);
      return true;
    })()`);
    await new Promise((r) => setTimeout(r, 1500));
    const afterPreloadSessionAlive = await evalJs(cdp, `window.__workspaceSessionToken === "alive-session-2"`).catch(() => false);
    const afterPreloadNavs = frameNavigations - navsBeforePreload;
    if (!afterPreloadSessionAlive) {
      await waitForCondition(
        cdp,
        `Boolean(document.querySelector('main') && !document.querySelector('[aria-label="Loading tab"]'))`,
        20_000,
      );
    }
    const afterPreloadDisruptionMs = afterPreloadSessionAlive ? 0 : (Date.now() - preloadStart);

    // Scenario 4: Deploy cutover + unhandled background dynamic-import rejection
    state.deployCutover = true;
    state.blockUnloadedAssets = true;
    state.reloadCountForHtml = 1;
    await evalJs(cdp, `window.__workspaceSessionToken = "alive-session-3"`);
    const navsBeforeUnhandled = frameNavigations;
    const unhandledStart = Date.now();
    await evalJs(cdp, `(() => {
      void import("${origin}/assets/useCloudMachines-oldhash2.js");
      return true;
    })()`);
    await new Promise((r) => setTimeout(r, 1500));
    const afterUnhandledSessionAlive = await evalJs(cdp, `window.__workspaceSessionToken === "alive-session-3"`).catch(() => false);
    const afterUnhandledNavs = frameNavigations - navsBeforeUnhandled;
    if (!afterUnhandledSessionAlive) {
      await waitForCondition(
        cdp,
        `Boolean(document.querySelector('main') && !document.querySelector('[aria-label="Loading tab"]'))`,
        20_000,
      );
    }
    const afterUnhandledDisruptionMs = afterUnhandledSessionAlive ? 0 : (Date.now() - unhandledStart);

    // Scenario 4b: Explicit "Show me around again" after idle OnboardingBootstrap 404 -> must recover via reload!
    await evalJs(cdp, `(() => { sessionStorage.clear(); window.name = ""; return true; })()`);
    state.deployCutover = true;
    state.blockUnloadedAssets = true;
    state.reloadCountForHtml = 1;
    state.cutover404Assets.length = 0;
    await evalJs(cdp, `window.__workspaceSessionToken = "alive-session-3b"`);
    const navsBeforeReplay = frameNavigations;
    const replayStart = Date.now();
    await evalJs(cdp, `(() => {
      window.dispatchEvent(new Event("ade:welcome-video:replay"));
      return true;
    })()`);
    const replayRecovered = await waitForCondition(
      cdp,
      `window.__workspaceSessionToken !== "alive-session-3b" && Boolean(document.querySelector('main') && !document.querySelector('[aria-label="Loading tab"]'))`,
      15_000,
    );
    const replayNavs = frameNavigations - navsBeforeReplay;
    const replayTtiMs = Date.now() - replayStart;

    // Scenario 5: Explicit navigation to unloaded route `/upstream` after deploy (must recover via reload)
    await evalJs(cdp, `(() => { sessionStorage.clear(); window.name = ""; return true; })()`);
    state.deployCutover = true;
    state.blockUnloadedAssets = true;
    state.reloadCountForHtml = 1;
    state.cutover404Assets.length = 0;
    await evalJs(cdp, `window.__workspaceSessionToken = "alive-session-4"`);
    const navsBeforeExplicit = frameNavigations;
    const explicitStart = Date.now();
    await evalJs(cdp, `(() => {
      window.history.pushState(null, "", "/upstream");
      window.dispatchEvent(new PopStateEvent("popstate"));
      return true;
    })()`);
    const explicitRecovered = await waitForCondition(
      cdp,
      `window.__workspaceSessionToken !== "alive-session-4" && Boolean(document.querySelector('main') && !document.querySelector('[aria-label="Loading tab"]'))`,
      15_000,
    );
    const explicitNavs = frameNavigations - navsBeforeExplicit;
    const explicitTtiMs = Date.now() - explicitStart;

    // Scenario 5b: Real failed `renderer-*.css` (`import("../../index.css")`) during signed-in boot -> must NOT open unstyled; must reload & style
    await evalJs(cdp, `(() => { sessionStorage.clear(); window.name = ""; return true; })()`);
    state.deployCutover = false;
    state.blockUnloadedAssets = false;
    state.reloadCountForHtml = 0;
    state.failedCssAssets.length = 0;
    state.failNextCssPath = /^\/assets\/renderer-[A-Za-z0-9_-]+\.css$/;
    const navsBeforeCssBoot = frameNavigations;
    const cssBootStart = Date.now();
    await cdp.send("Page.navigate", { url: `${origin}/` });
    // Expect 2 top-level navigations: initial boot (renderer.css 404 -> boot catch reloads) + recovered styled boot.
    const cssBootRecovered = await waitForCondition(
      cdp,
      `Boolean(document.querySelector('main') && !document.querySelector('[aria-label="Loading tab"]') && [...document.styleSheets].some((s) => (s.href || '').includes('/assets/renderer-') && s.cssRules.length > 0))`,
      15_000,
    );
    const cssBootNavs = frameNavigations - navsBeforeCssBoot;
    const cssBootMs = Date.now() - cssBootStart;

    // Scenario 6: Explicit sign-out must immediately unmount `<main>` and show `launch-gate`
    await evalJs(cdp, `window.ade.account.signOut()`);
    const signedOutGate = await waitForCondition(
      cdp,
      `Boolean(document.querySelector('[data-testid="launch-gate"][data-mode="web"]') && !document.querySelector('main'))`,
      5_000,
    );

    const report = {
      distDir: DIST_DIR,
      simulatedDelaysMs: {
        cloudBootstrap: BOOTSTRAP_DELAY_MS,
        accountMachines: 60,
        accountProjects: 40,
        projectChanges: 500,
        clerkToken: 50,
        idleWait: IDLE_WAIT_MS,
      },
      scenario1_boot: {
        ok: bootReady.ok,
        ttiMs: bootTtiMs,
        sawStartingCard: bootEvents.some((e) => e.hasStartingCard),
        sawCheckingAccountFlash: bootEvents.some((e) => e.hasCheckingAccount),
        sawLaunchGateSkeletonBeforeShell,
        sawBlankSkeleton: bootEvents.some((e) => e.hasSkeleton),
        phases: bootEvents,
      },
      scenario2_idleOverlaysAfterDeploy: {
        unexpectedResets: afterIdleNavs,
        sessionSurvived: afterIdleSessionAlive,
        cutover404Assets: afterIdle404s.slice(0, 10),
        cutover404Count: afterIdle404s.length,
        disruptionMs: afterIdleDisruptionMs,
      },
      scenario3_vitePreloadErrorWhileWorking: {
        unexpectedResets: afterPreloadNavs,
        sessionSurvived: afterPreloadSessionAlive,
        disruptionMs: afterPreloadDisruptionMs,
      },
      scenario4_unhandledBackgroundChunkReject: {
        unexpectedResets: afterUnhandledNavs,
        sessionSurvived: afterUnhandledSessionAlive,
        disruptionMs: afterUnhandledDisruptionMs,
      },
      scenario4b_explicitOnboardingReplayAfterIdle404: {
        reloadsTriggered: replayNavs,
        recovered: replayRecovered.ok,
        recoveryTtiMs: replayTtiMs,
      },
      scenario5_explicitRouteMissingChunkRecovery: {
        reloadsTriggered: explicitNavs,
        recovered: explicitRecovered.ok,
        recoveryTtiMs: explicitTtiMs,
        cutover404Count: state.cutover404Assets.length,
      },
      scenario5b_bootCss404Recovery: {
        failedCssAssets: [...state.failedCssAssets],
        navigations: cssBootNavs,
        recoveredStyled: cssBootRecovered.ok,
        recoveryMs: cssBootMs,
      },
      scenario6_explicitSignOutIsolation: {
        signInGateShownAndShellUnmounted: signedOutGate.ok,
        elapsedMs: signedOutGate.elapsedMs,
      },
      totalAvoidableResets: afterIdleNavs + afterPreloadNavs + afterUnhandledNavs,
    };

    console.log(JSON.stringify(report, null, 2));

    if (ASSERT_MODE) {
      const failures = [];
      if (!report.scenario1_boot.ok) failures.push("scenario1_boot did not reach interactive main");
      if (!afterIdle404s.length) failures.push("No idle import failed during the simulated deployment");
      if (!afterIdleSessionAlive || !afterPreloadSessionAlive || !afterUnhandledSessionAlive) failures.push("A background failure replaced the active document");
      if (report.scenario1_boot.sawLaunchGateSkeletonBeforeShell) failures.push("scenario1_boot showed pre-shell LaunchGate skeleton");
      if (report.totalAvoidableResets !== 0) failures.push(`expected 0 avoidable resets, got ${report.totalAvoidableResets}`);
      if (!report.scenario4b_explicitOnboardingReplayAfterIdle404.recovered || report.scenario4b_explicitOnboardingReplayAfterIdle404.reloadsTriggered !== 1) {
        failures.push("scenario4b explicit onboarding replay after idle 404 did not recover via reload");
      }
      if (!report.scenario5_explicitRouteMissingChunkRecovery.recovered || report.scenario5_explicitRouteMissingChunkRecovery.reloadsTriggered !== 1) {
        failures.push("scenario5 explicit route missing-chunk recovery failed");
      }
      if (!report.scenario5b_bootCss404Recovery.recoveredStyled || report.scenario5b_bootCss404Recovery.navigations < 2 || report.scenario5b_bootCss404Recovery.failedCssAssets.length === 0) {
        failures.push("scenario5b boot index.css 404 did not trigger reload recovery into styled workspace");
      }
      if (!report.scenario6_explicitSignOutIsolation.signInGateShownAndShellUnmounted) {
        failures.push("scenario6 explicit sign-out did not isolate shell behind launch-gate");
      }
      if (failures.length > 0) {
        console.error(`Assertions failed:\n- ${failures.join("\n- ")}`);
        process.exitCode = 1;
      }
    }
  } finally {
    cdp?.close();
    if (proc.pid && proc.exitCode === null && proc.signalCode === null) {
      const exited = new Promise((resolve) => proc.once("exit", resolve));
      proc.kill();
      await exited;
    }
    server.close();
    fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
