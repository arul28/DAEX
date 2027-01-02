#!/usr/bin/env node
/**
 * Repeatable end-to-end Work New Thread boot benchmark for hosted DAEX Web.
 *
 * Drives the real built `apps/desktop/dist/web-client` bundle in headless Chrome
 * over CDP against a local static server + synthetic local WebSocket sync host
 * + local HTTPS interception (zero external network, zero real credentials).
 *
 * Methodology controls:
 *   - Strict request-arrival logging (`receivedAtMs`) recorded BEFORE the
 *     4-concurrent-read host semaphore and BEFORE host execution.
 *   - Realistic 4-concurrent-host-read limit with representative slow deferred
 *     reads (`prs.*`, `github.*`, `usage.*`, `git.*`, `ai.getStatus`,
 *     `chat.modelCatalog`, `chat.getSlashCommands`).
 *   - Browser-side receipt timestamps via CDP `Network.webSocketFrameReceived`
 *     (strictly after return half-RTT delivery), plus return half-RTT on pushed
 *     `chat_event` frames.
 *   - Matched elapsed-time window (8 s) traffic accounting (empty project,
 *     remembered chat, session deep link), and isolated `+ New` measurement
 *     after boot traffic settles.
 *   - Bounded CDP calls that reject immediately on disconnect/timeout, with
 *     guaranteed cleanup of Chrome, servers, and scratch profile dir.
 *
 * Usage:
 *   npm --prefix apps/desktop run build:webclient
 *   node scripts/perf/web/web-work-new-thread.bench.mjs [--dist <dir>] [--rtt 100] [--samples 10] [--audit]
 */
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "../../..");
const { WebSocketServer } = require(path.join(repoRoot, "apps/desktop/node_modules/ws"));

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
const RTT_MS = Math.max(0, Number(optionValue("--rtt", "100")));
const HTTP_RTT_MS = Math.max(0, Number(optionValue("--http-rtt", "70")));
const PROVIDER_COLD_MS = Math.max(0, Number(optionValue("--provider-cold-ms", "350")));
const SAMPLES = Math.max(1, Number(optionValue("--samples", "10")));
const WINDOW_MS = Math.max(2_000, Number(optionValue("--window-ms", "8000")));
const MAX_CONCURRENT_HOST_READS = 4;
const AUDIT_MODE = argv.includes("--audit");
const ASSERT_FIXES = argv.includes("--assert-fixes");
const VERBOSE = argv.includes("--verbose");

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

const FIXTURE_USER_ID = "user_fixture_001";
const FIXTURE_EMAIL = "fixture@example.test";
const FIXTURE_ENV_ID = "env-fixture-1";
const FIXTURE_HOST_DEVICE_ID = "host-fixture-1";
const FIXTURE_MACHINE_KEY = "machine-fixture-1";
const FIXTURE_PROJECT_ID = "proj-fixture-1";
const FIXTURE_PROJECT_ROOT = "/repos/fixture-app";
const FIXTURE_PROJECT_2_ID = "proj-fixture-2";
const FIXTURE_PROJECT_2_ROOT = "/repos/second-app";
const FIXTURE_LANE_ID = "lane-primary-1";
const FIXTURE_EXISTING_CHAT_ID = "chat-existing-1";

const DRAFT_ESSENTIAL_READS = new Set(["ai.getStatus", "chat.modelCatalog", "chat.getSlashCommands"]);
const DEFERRED_BOOT_READ_ENTRIES = [
  "usage.",
  "chat.modelCatalog",
  "chat.getSlashCommands",
  "chat.getParallelLaunchState",
  "modelPicker.",
  "ai.getStatus",
  "ai.listCursorCloudRepositories",
  "ai.cursorCloudFleet",
  "ai.getCursorCloudLaneSecretNames",
  "android.",
  "macDesktop.",
  "apple.",
  "computerUse.",
  "appControl.",
  "github.",
  "prs.",
  "jira.",
  "cto.",
  "archive.",
  "cloud.",
  "git.getOriginRemote",
  "git.getOpenPrForBranch",
];
function isDeferredBootReadAction(action) {
  return DEFERRED_BOOT_READ_ENTRIES.some((entry) => (entry.endsWith(".") ? action.startsWith(entry) : action === entry));
}
function isHeavyNonDraftDeferred(action) {
  return isDeferredBootReadAction(action) && !DRAFT_ESSENTIAL_READS.has(action);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
const round = (v) => Math.round(v * 10) / 10;

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return round(sorted[idx]);
}

function summarize(values) {
  if (!values.length) return { n: 0, min: 0, p50: 0, p95: 0, max: 0, mean: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    n: sorted.length,
    min: round(sorted[0]),
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    max: round(sorted[sorted.length - 1]),
    mean: round(sum / sorted.length),
  };
}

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
        "chrome-headless-shell-mac-arm64/chrome-headless-shell",
        "chrome-headless-shell-mac-x64/chrome-headless-shell",
        "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
        "chrome-headless-shell-linux64/chrome-headless-shell",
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
  const candidates = [
    process.env.CHROME_PATH,
    findPlaywrightChromium(),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
  ].filter(Boolean);
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) throw new Error("No Chrome/Chromium binary found; set CHROME_PATH");
  return found;
}

function createIsolatedProfileDir() {
  const scratchParent = path.join(repoRoot, ".ade", "tmp");
  fs.mkdirSync(scratchParent, { recursive: true });
  return fs.mkdtempSync(path.join(scratchParent, "web-work-new-thread-bench-"));
}

function makeSyntheticJwt(sub, email, expSec) {
  const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  return `${b64u({ alg: "RS256", typ: "JWT" })}.${b64u({ sub, email, name: "Fixture User", exp: expSec })}.fixture_sig`;
}

async function startStaticServer() {
  const throttle = { latencyMs: 0, bytesPerSec: 0 };
  const server = http.createServer(async (req, res) => {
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
    const staticCandidate = path.join(DIST_DIR, pathname.replace(/^\/+/, ""));
    const filePath = pathname !== "/" && fs.existsSync(staticCandidate) && fs.statSync(staticCandidate).isFile()
      ? staticCandidate
      : path.join(DIST_DIR, "index.html");
    const ext = path.extname(filePath);
    const data = fs.readFileSync(filePath);
    if ((ext === ".js" || ext === ".mjs" || ext === ".css") && (throttle.latencyMs > 0 || throttle.bytesPerSec > 0)) {
      const transferMs = throttle.bytesPerSec > 0 ? (data.byteLength / throttle.bytesPerSec) * 1000 : 0;
      await sleep(throttle.latencyMs + transferMs);
    }
    res.writeHead(200, { "content-type": MIME[ext] || "application/octet-stream", "cache-control": "no-store" });
    res.end(data);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: server.address().port, throttle };
}

/** Simple FIFO semaphore limiting concurrent host reads (matching DAEX host concurrency). */
function createSemaphore(limit) {
  let active = 0;
  let peakActive = 0;
  let queuedTotal = 0;
  const queue = [];
  return {
    async run(fn) {
      if (active >= limit) {
        queuedTotal += 1;
        await new Promise((resolve) => queue.push(resolve));
      }
      active += 1;
      if (active > peakActive) peakActive = active;
      try {
        return await fn();
      } finally {
        active -= 1;
        const next = queue.shift();
        if (next) next();
      }
    },
    stats() {
      return { limit, peakActive, queuedTotal };
    },
    resetStats() {
      peakActive = active;
      queuedTotal = 0;
    },
  };
}

async function startSyntheticSyncHost({ rttMs }) {
  const nowIso = () => new Date().toISOString();
  const baseCreatedAt = new Date(Date.now() - 3600_000).toISOString();
  const readSemaphore = createSemaphore(MAX_CONCURRENT_HOST_READS);

  const state = {
    rttMs,
    activeProjectId: FIXTURE_PROJECT_ID,
    sessionEpoch: 0,
    abortController: new AbortController(),
    arrivalLog: [],
    commandLog: [],
    subscribeLog: [],
    commandActionById: new Map(),
    commandMetaById: new Map(),
    wireBytesOut: 0,
    wireBytesIn: 0,
    workSessions: new Map(),
    workEvents: new Map(),
    arrivalWaiters: [],
    completionWaiters: [],
    extraDelayByAction: new Map(),
    pendingTimers: new Set(),
  };

  function clearPendingTimers() {
    for (const timer of state.pendingTimers) clearTimeout(timer);
    state.pendingTimers.clear();
  }

  function cancelPendingWaiters() {
    for (const w of state.arrivalWaiters) clearTimeout(w.timer);
    state.arrivalWaiters = [];
    for (const w of state.completionWaiters) clearTimeout(w.timer);
    state.completionWaiters = [];
  }

  function abortableSleep(ms, signal) {
    if (ms <= 0 || signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  function resetSessions({ emptyWork = false, rttMs: nextRtt = rttMs } = {}) {
    state.sessionEpoch += 1;
    state.abortController.abort();
    state.abortController = new AbortController();
    clearPendingTimers();
    state.rttMs = nextRtt;
    state.activeProjectId = FIXTURE_PROJECT_ID;
    state.workSessions.clear();
    state.workEvents.clear();
    state.extraDelayByAction.clear();
    if (!emptyWork) {
      state.workSessions.set(FIXTURE_EXISTING_CHAT_ID, {
        sessionId: FIXTURE_EXISTING_CHAT_ID,
        laneId: FIXTURE_LANE_ID,
        title: "Existing fixture chat",
        provider: "claude",
        model: "claude-sonnet-4-6",
        status: "idle",
        createdAt: baseCreatedAt,
        lastActivityAt: baseCreatedAt,
        claudePermissionMode: "acceptEdits",
        interactionMode: "code",
      });
      state.workEvents.set(FIXTURE_EXISTING_CHAT_ID, [
        {
          sessionId: FIXTURE_EXISTING_CHAT_ID,
          sequence: 1,
          timestamp: baseCreatedAt,
          event: { type: "user_message", text: "Summarize the project", displayText: "Summarize the project" },
        },
        {
          sessionId: FIXTURE_EXISTING_CHAT_ID,
          sequence: 2,
          timestamp: baseCreatedAt,
          event: { type: "text", text: "Ready to help with the codebase." },
        },
        {
          sessionId: FIXTURE_EXISTING_CHAT_ID,
          sequence: 3,
          timestamp: baseCreatedAt,
          event: { type: "done", status: "completed" },
        },
      ]);
    }
  }
  resetSessions();

  function clearMetrics() {
    cancelPendingWaiters();
    state.arrivalLog.length = 0;
    state.commandLog.length = 0;
    state.subscribeLog.length = 0;
    state.commandActionById.clear();
    state.commandMetaById.clear();
    state.wireBytesOut = 0;
    state.wireBytesIn = 0;
    readSemaphore.resetStats();
  }

  function waitForArrival(predicate, timeoutMs = 15_000, label = "host arrival") {
    const existing = state.arrivalLog.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        state.arrivalWaiters = state.arrivalWaiters.filter((w) => w.timer !== timer);
        reject(new Error(`Timeout waiting for ${label}`));
      }, timeoutMs);
      state.arrivalWaiters.push({ predicate, resolve: (e) => { clearTimeout(timer); resolve(e); }, timer });
    });
  }

  function waitForHostAction(predicate, timeoutMs = 15_000, label = "host completion") {
    const existing = state.commandLog.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        state.completionWaiters = state.completionWaiters.filter((w) => w.timer !== timer);
        reject(new Error(`Timeout waiting for ${label}`));
      }, timeoutMs);
      state.completionWaiters.push({ predicate, resolve: (e) => { clearTimeout(timer); resolve(e); }, timer });
    });
  }

  function recordArrival(entry) {
    state.arrivalLog.push(entry);
    if (entry.commandId) {
      state.commandActionById.set(entry.commandId, entry.action);
      state.commandMetaById.set(entry.commandId, {
        action: entry.action,
        args: entry.args ?? {},
        receivedAtMs: entry.receivedAtMs,
      });
    }
    for (const w of [...state.arrivalWaiters]) {
      if (w.predicate(entry)) {
        state.arrivalWaiters = state.arrivalWaiters.filter((x) => x !== w);
        w.resolve(entry);
      }
    }
  }

  function recordCompletion(entry) {
    state.commandLog.push(entry);
    for (const w of [...state.completionWaiters]) {
      if (w.predicate(entry)) {
        state.completionWaiters = state.completionWaiters.filter((x) => x !== w);
        w.resolve(entry);
      }
    }
  }

  const actions = [
    "lanes.list",
    "lanes.getNewLaneDefaults",
    "work.listSessions",
    "ai.getStatus",
    "projectConfig.get",
    "chat.listSessions",
    "chat.getSummary",
    "chat.create",
    "chat.send",
    "chat.delete",
    "chat.openBundle",
    "chat.getChatEventHistory",
    "chat.getChatEventHistoryPage",
    "chat.getLaunchDefaults",
    "chat.modelCatalog",
    "chat.models",
    "chat.getSlashCommands",
    "chat.getParallelLaunchState",
    "chat.getSessionCapabilities",
    "chat.listPendingInputs",
    "chat.listSubagents",
    "chat.listThreadComments",
    "chat.listScheduledWork",
    "chat.listEventWaits",
    "chat.getFastModeEnabled",
    "chat.startLaunch",
    "chat.listLaunches",
    "chat.warmupModel",
    "git.getOriginRemote",
    "git.getOpenPrForBranch",
    "git.status",
    "prs.list",
    "github.getStatus",
    "usage.getAdeStats",
    "usage.getSnapshot",
  ];

  const projectsList = [
    {
      id: FIXTURE_PROJECT_ID,
      displayName: "Fixture App",
      rootPath: FIXTURE_PROJECT_ROOT,
      defaultBaseRef: "main",
      repoOwner: "fixture-org",
      repoName: "fixture-app",
      isOpen: true,
      isAvailable: true,
      laneCount: 2,
      lastOpenedAt: baseCreatedAt,
    },
    {
      id: FIXTURE_PROJECT_2_ID,
      displayName: "Second App",
      rootPath: FIXTURE_PROJECT_2_ROOT,
      defaultBaseRef: "main",
      repoOwner: "fixture-org",
      repoName: "second-app",
      isOpen: true,
      isAvailable: true,
      laneCount: 1,
      lastOpenedAt: baseCreatedAt,
    },
  ];

  const lanesList = [
    {
      id: FIXTURE_LANE_ID,
      name: "Primary",
      laneType: "primary",
      branchRef: "main",
      baseRef: "main",
      worktreePath: FIXTURE_PROJECT_ROOT,
      status: "ready",
      archivedAt: null,
      createdAt: baseCreatedAt,
    },
    {
      id: "lane-feature-2",
      name: "Feature Auth",
      laneType: "worktree",
      branchRef: "feat/auth",
      baseRef: "main",
      worktreePath: `${FIXTURE_PROJECT_ROOT}/.ade/worktrees/feat-auth`,
      status: "ready",
      archivedAt: null,
      createdAt: baseCreatedAt,
    },
  ];

  const aiStatusPayload = {
    configured: true,
    defaultProvider: "claude",
    defaultModel: "anthropic/claude-sonnet-4-6",
    opencodeBinaryInstalled: false,
    providerConnections: {
      claude: { provider: "claude", installed: true, authAvailable: true, signedIn: true, accountEmail: FIXTURE_EMAIL, method: "oauth" },
      codex: { provider: "codex", installed: true, authAvailable: true, signedIn: true, accountEmail: FIXTURE_EMAIL, method: "oauth" },
      cursor: { provider: "cursor", installed: false, authAvailable: false, signedIn: false },
      droid: { provider: "droid", installed: false, authAvailable: false, signedIn: false },
      muse: { provider: "muse", installed: false, authAvailable: false, signedIn: false },
      devin: { provider: "devin", installed: false, authAvailable: false, signedIn: false },
    },
    freeModels: { nothingSignedIn: false, everSignedIn: true, preferredDefaultModelIds: [] },
  };

  const modelCatalogPayload = {
    fetchedAt: baseCreatedAt,
    stale: false,
    groups: [
      {
        key: "claude",
        displayName: "Claude",
        providers: [{
          key: "claude",
          displayName: "Claude",
          badgeColor: "#d97757",
          modelCount: 2,
          subsections: [{
            key: "recommended",
            label: "Recommended",
            models: [
              { id: "anthropic/claude-sonnet-4-6", runtimeModelId: "claude-sonnet-4-6", displayName: "Claude Sonnet 4.6", provider: "claude", providerKey: "claude", groupKey: "claude", isAvailable: true, connected: true },
              { id: "anthropic/claude-opus-4-6", runtimeModelId: "claude-opus-4-6", displayName: "Claude Opus 4.6", provider: "claude", providerKey: "claude", groupKey: "claude", isAvailable: true, connected: true },
            ],
          }],
        }],
      },
      {
        key: "codex",
        displayName: "Codex",
        providers: [{
          key: "codex",
          displayName: "Codex",
          badgeColor: "#10a37f",
          modelCount: 1,
          subsections: [{
            key: "recommended",
            label: "Recommended",
            models: [
              { id: "openai/gpt-5.4", runtimeModelId: "gpt-5.4", displayName: "GPT-5.4", provider: "codex", providerKey: "codex", groupKey: "codex", isAvailable: true, connected: true },
            ],
          }],
        }],
      },
    ],
  };

  const launchDefaultsPayload = {
    version: 1,
    provider: "claude",
    modelId: "anthropic/claude-sonnet-4-6",
    model: "claude-sonnet-4-6",
    reasoningEffort: null,
    fastMode: false,
    claudePermissionMode: "acceptEdits",
    interactionMode: "code",
    updatedAt: baseCreatedAt,
    fastModeAllowed: true,
  };

  function workSessionRows() {
    return [...state.workSessions.values()].map((s) => ({
      id: s.sessionId,
      laneId: s.laneId,
      laneName: lanesList.find((l) => l.id === s.laneId)?.name ?? "Primary",
      ptyId: null,
      tracked: true,
      pinned: false,
      goal: null,
      toolType: `${s.provider || "claude"}-chat`,
      title: s.title,
      status: "running",
      runtimeState: s.status === "active" ? "running" : "idle",
      startedAt: s.createdAt,
      lastActivityAt: s.lastActivityAt,
      provider: s.provider,
      model: s.model,
      kind: "chat",
    }));
  }

  // Realistic host work times: heavy deferred reads (PRs, GitHub, usage, git)
  // are noticeably slower so they contend meaningfully on the 4-slot semaphore.
  const HOST_WORK_DELAY_MS = {
    "lanes.list": 25,
    "work.listSessions": 30,
    "chat.openBundle": 35,
    "chat.getChatEventHistory": 30,
    "chat.getLaunchDefaults": 20,
    "chat.listSessions": 30,
    "chat.create": 20,
    "chat.send": 15,
    "ai.getStatus": 120,
    "chat.modelCatalog": 150,
    "chat.getSlashCommands": 90,
    "git.getOriginRemote": 250,
    "git.getOpenPrForBranch": 400,
    "usage.getAdeStats": 350,
    "usage.getSnapshot": 350,
    "prs.list": 450,
    "github.getStatus": 450,
  };

  const WRITE_ACTIONS = new Set(["chat.create", "chat.send", "chat.delete", "chat.startLaunch"]);

  function sendEnvelope(ws, env) {
    if (ws.readyState !== 1) return;
    const raw = JSON.stringify({
      version: 1,
      type: env.type,
      ...(env.projectId ? { projectId: env.projectId } : {}),
      requestId: env.requestId ?? null,
      compression: "none",
      payloadEncoding: "json",
      payload: env.payload ?? null,
    });
    state.wireBytesOut += Buffer.byteLength(raw);
    ws.send(raw);
  }

  function scheduleEventPush(ws, envelope, delayMs) {
    const halfRtt = state.rttMs / 2;
    const timer = setTimeout(() => {
      state.pendingTimers.delete(timer);
      sendEnvelope(ws, envelope);
    }, Math.max(0, delayMs + halfRtt));
    state.pendingTimers.add(timer);
  }

  function scheduleProviderTurnEvent(ws, sessionId) {
    const timer = setTimeout(() => {
      state.pendingTimers.delete(timer);
      const events = state.workEvents.get(sessionId);
      if (!events) return;
      const ts = nowIso();
      const assistantEvent = {
        sessionId,
        sequence: events.length + 1,
        timestamp: ts,
        event: { type: "text", text: "Acknowledged." },
      };
      const doneEvent = {
        sessionId,
        sequence: events.length + 2,
        timestamp: ts,
        event: { type: "done", status: "completed" },
      };
      events.push(assistantEvent, doneEvent);
      const s = state.workSessions.get(sessionId);
      if (s) { s.status = "idle"; s.lastActivityAt = ts; }
      scheduleEventPush(ws, { type: "chat_event", projectId: FIXTURE_PROJECT_ID, payload: assistantEvent }, 0);
      scheduleEventPush(ws, { type: "chat_event", projectId: FIXTURE_PROJECT_ID, payload: doneEvent }, 0);
    }, PROVIDER_COLD_MS);
    state.pendingTimers.add(timer);
  }

  async function executeCommand(ws, action, args, signal) {
    if (signal?.aborted) return null;
    const hostDelay = (HOST_WORK_DELAY_MS[action] ?? 15) + (state.extraDelayByAction.get(action) ?? 0);
    if (hostDelay > 0) await abortableSleep(hostDelay, signal);
    if (signal?.aborted) return null;

    switch (action) {
      case "lanes.list":
        return lanesList;
      case "lanes.getNewLaneDefaults":
        return { start: { on: "remote", ref: "main" }, branchPattern: "ade/{slug}" };
      case "work.listSessions":
        return workSessionRows();
      case "ai.getStatus":
        return aiStatusPayload;
      case "projectConfig.get":
        return {
          shared: { ai: { chat: { sendOnEnter: true } } },
          local: {},
          effective: { ai: { chat: { sendOnEnter: true } } },
          paths: { sharedPath: `${FIXTURE_PROJECT_ROOT}/.ade/config.json` },
        };
      case "chat.listSessions":
        return [...state.workSessions.values()];
      case "chat.getSummary":
        return state.workSessions.get(args.sessionId) ?? null;
      case "chat.getLaunchDefaults":
        return launchDefaultsPayload;
      case "chat.modelCatalog":
        return modelCatalogPayload;
      case "chat.models":
        return [
          { id: "claude-sonnet-4-6", displayName: "Claude Sonnet 4.6" },
          { id: "claude-opus-4-6", displayName: "Claude Opus 4.6" },
        ];
      case "chat.getSlashCommands":
        return [
          { name: "review", description: "Review local changes" },
          { name: "plan", description: "Draft an implementation plan" },
        ];
      case "chat.getParallelLaunchState":
        return null;
      case "chat.getSessionCapabilities":
        return { supportsSubagentInspection: false, supportsSubagentControl: false, supportsReviewMode: false };
      case "chat.listPendingInputs":
        return { requests: [] };
      case "chat.listSubagents":
      case "chat.listThreadComments":
      case "chat.listScheduledWork":
      case "chat.listEventWaits":
      case "chat.listLaunches":
        return [];
      case "chat.getFastModeEnabled":
        return { enabled: true };
      case "chat.warmupModel":
        return { ok: true };
      case "chat.create": {
        const sessionId = typeof args.sessionId === "string" && args.sessionId
          ? args.sessionId
          : `chat-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
        const ts = nowIso();
        const summary = {
          sessionId,
          id: sessionId,
          laneId: args.laneId ?? FIXTURE_LANE_ID,
          title: "New chat",
          provider: args.provider ?? "claude",
          model: args.model ?? "claude-sonnet-4-6",
          status: "idle",
          createdAt: ts,
          lastActivityAt: ts,
          claudePermissionMode: args.claudePermissionMode ?? "acceptEdits",
          interactionMode: args.interactionMode ?? "code",
        };
        state.workSessions.set(sessionId, summary);
        state.workEvents.set(sessionId, []);
        return summary;
      }
      case "chat.send": {
        const sessionId = args.sessionId;
        const summary = state.workSessions.get(sessionId);
        const ts = nowIso();
        if (summary) {
          summary.status = "active";
          summary.lastActivityAt = ts;
          summary.title = String(args.text ?? "New chat").slice(0, 48);
        }
        const events = state.workEvents.get(sessionId) ?? [];
        const userEvent = {
          sessionId,
          sequence: events.length + 1,
          timestamp: ts,
          event: {
            type: "user_message",
            text: args.text ?? "",
            displayText: args.displayText ?? args.text ?? "",
            clientSendId: args.clientSendId ?? undefined,
          },
        };
        events.push(userEvent);
        state.workEvents.set(sessionId, events);
        // Apply realistic return half-RTT delivery delay to pushed chat_event too
        scheduleEventPush(ws, { type: "chat_event", projectId: FIXTURE_PROJECT_ID, payload: userEvent }, 0);
        scheduleProviderTurnEvent(ws, sessionId);
        return { ok: true };
      }
      case "chat.delete":
        state.workSessions.delete(args.sessionId);
        state.workEvents.delete(args.sessionId);
        return { ok: true };
      case "chat.openBundle": {
        const sid = args.sessionId;
        const summary = state.workSessions.get(sid) ?? null;
        const events = state.workEvents.get(sid) ?? [];
        return {
          sessionId: sid,
          summary,
          history: { sessionId: sid, events, truncated: false, hasOlderHistory: false, sessionFound: Boolean(summary) },
          threadComments: [],
          pendingInputs: [],
          subagents: [],
          scheduledWork: [],
          eventWaits: [],
        };
      }
      case "chat.getChatEventHistory":
      case "chat.getChatEventHistoryPage": {
        const sid = args.sessionId;
        const events = state.workEvents.get(sid) ?? [];
        return { sessionId: sid, events, truncated: false, hasOlderHistory: false, sessionFound: state.workSessions.has(sid) };
      }
      case "git.getOriginRemote":
        return { url: "https://github.com/fixture-org/fixture-app.git", branch: "main" };
      case "git.getOpenPrForBranch":
        return null;
      case "git.status":
        return { branch: "main", dirty: false, ahead: 0, behind: 0, files: [] };
      case "prs.list":
        return [];
      case "github.getStatus":
        return { connected: false, authenticated: false };
      case "usage.getAdeStats":
      case "usage.getSnapshot":
        return null;
      default:
        return null;
    }
  }

  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((resolve) => wss.once("listening", resolve));
  const wsPort = wss.address().port;

  wss.on("connection", (ws) => {
    ws.on("message", async (raw) => {
      const text = typeof raw === "string" ? raw : raw.toString("utf8");
      state.wireBytesIn += Buffer.byteLength(text);
      let env;
      try { env = JSON.parse(text); } catch { return; }

      const halfRtt = state.rttMs / 2;
      if (halfRtt > 0) await sleep(halfRtt);

      if (env.type === "hello") {
        if (halfRtt > 0) await sleep(halfRtt);
        sendEnvelope(ws, {
          type: "hello_ok",
          requestId: env.requestId,
          projectId: FIXTURE_PROJECT_ID,
          payload: {
            peer: { deviceId: "browser-fixture-1", deviceName: "DAEX Web", platform: "macOS", deviceType: "browser", siteId: "site-fixture-1", dbVersion: 0 },
            brain: { deviceId: FIXTURE_HOST_DEVICE_ID, deviceName: "Studio Mac", platform: "macOS", deviceType: "desktop", siteId: "host-site-fixture-1", dbVersion: 1 },
            serverDbVersion: 1,
            heartbeatIntervalMs: 60_000,
            pollIntervalMs: 5_000,
            projects: projectsList,
            activeProjectId: FIXTURE_PROJECT_ID,
            features: {
              fileAccess: true,
              terminalStreaming: true,
              chatStreaming: { enabled: true },
              invalidationOnlyV1: { enabled: true },
              compactInvalidationV1: { enabled: true },
              projectSwitchInPlaceV1: { enabled: true },
              commandRouting: {
                supportedActions: actions,
                actions: actions.map((action) => ({ action, scope: "project", policy: { viewerAllowed: true } })),
              },
            },
          },
        });
        return;
      }

      if (env.type === "heartbeat" || env.type === "ping") {
        if (halfRtt > 0) await sleep(halfRtt);
        sendEnvelope(ws, { type: "heartbeat_ack", requestId: env.requestId, payload: {} });
        return;
      }

      if (env.type === "project_catalog_request") {
        if (halfRtt > 0) await sleep(halfRtt);
        sendEnvelope(ws, {
          type: "project_catalog",
          requestId: env.requestId,
          payload: { projects: projectsList, activeProjectId: state.activeProjectId },
        });
        return;
      }

      if (env.type === "project_switch_request") {
        const targetId = env.payload?.projectId ?? FIXTURE_PROJECT_2_ID;
        const proj = projectsList.find((p) => p.id === targetId) ?? projectsList[0];
        state.activeProjectId = proj.id;
        if (halfRtt > 0) await sleep(halfRtt);
        sendEnvelope(ws, {
          type: "project_switch_result",
          requestId: env.requestId,
          projectId: proj.id,
          payload: { ok: true, project: proj },
        });
        sendEnvelope(ws, {
          type: "project_host_changed",
          requestId: env.requestId,
          projectId: proj.id,
          payload: {
            projectId: proj.id,
            rootPath: proj.rootPath,
            serverDbSiteId: `host-site-${proj.id}`,
            serverDbVersion: 2,
            features: {
              fileAccess: true,
              terminalStreaming: true,
              chatStreaming: { enabled: true },
              invalidationOnlyV1: { enabled: true },
              compactInvalidationV1: { enabled: true },
              projectSwitchInPlaceV1: { enabled: true },
              commandRouting: {
                supportedActions: actions,
                actions: actions.map((action) => ({ action, scope: "project", policy: { viewerAllowed: true } })),
              },
            },
          },
        });
        return;
      }

      if (env.type === "chat_subscribe") {
        const sid = env.payload?.sessionId ?? "";
        state.subscribeLog.push({ atMs: performance.now(), sessionId: sid });
        const events = state.workEvents.get(sid) ?? [];
        if (halfRtt > 0) await sleep(halfRtt);
        sendEnvelope(ws, {
          type: "chat_subscribe",
          requestId: env.requestId,
          projectId: FIXTURE_PROJECT_ID,
          payload: {
            sessionId: sid,
            capturedAt: nowIso(),
            truncated: false,
            hasOlderHistory: false,
            resumed: false,
            events,
            threadComments: [],
          },
        });
        return;
      }

      if (env.type === "chat_unsubscribe") return;

      if (env.type === "command") {
        const { commandId, action, args } = env.payload ?? {};
        const epoch = state.sessionEpoch;
        const signal = state.abortController.signal;
        const receivedAtMs = performance.now();
        // Record arrival IMMEDIATELY before semaphore queuing or host work
        recordArrival({ action, commandId, args: args ?? {}, receivedAtMs });
        const runWork = () => executeCommand(ws, action, args ?? {}, signal);
        try {
          const result = WRITE_ACTIONS.has(action)
            ? await runWork()
            : await readSemaphore.run(runWork);
          if (signal.aborted || epoch !== state.sessionEpoch) return;
          const executedAtMs = performance.now();
          if (halfRtt > 0) await abortableSleep(halfRtt, signal);
          if (signal.aborted || epoch !== state.sessionEpoch) return;
          sendEnvelope(ws, {
            type: "command_result",
            requestId: env.requestId,
            projectId: env.projectId ?? FIXTURE_PROJECT_ID,
            payload: { commandId, ok: true, result },
          });
          recordCompletion({ action, commandId, args: args ?? {}, receivedAtMs, executedAtMs, sentAtMs: performance.now(), ok: true });
        } catch (error) {
          if (signal.aborted || epoch !== state.sessionEpoch) return;
          const executedAtMs = performance.now();
          if (halfRtt > 0) await abortableSleep(halfRtt, signal);
          if (signal.aborted || epoch !== state.sessionEpoch) return;
          sendEnvelope(ws, {
            type: "command_result",
            requestId: env.requestId,
            projectId: env.projectId ?? FIXTURE_PROJECT_ID,
            payload: { commandId, ok: false, error: error instanceof Error ? error.message : String(error) },
          });
          recordCompletion({ action, commandId, args: args ?? {}, receivedAtMs, executedAtMs, sentAtMs: performance.now(), ok: false });
        }
      }
    });
  });

  return {
    wss,
    wsPort,
    state,
    readSemaphore,
    clearMetrics,
    resetSessions,
    waitForArrival,
    waitForHostAction,
    close: () => {
      state.sessionEpoch += 1;
      state.abortController.abort();
      cancelPendingWaiters();
      clearPendingTimers();
      return new Promise((r) => wss.close(r));
    },
  };
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.closed = false;
    this.pending = new Map();
    this.listeners = new Map();
    this.closeListeners = new Set();
    const rejectAll = (reason) => {
      if (this.closed) return;
      this.closed = true;
      const err = reason instanceof Error ? reason : new Error(String(reason));
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      this.pending.clear();
      for (const fn of [...this.closeListeners]) {
        try { fn(err); } catch {}
      }
      this.closeListeners.clear();
    };
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", (ev) => {
        const err = new Error(`CDP socket error: ${ev.message || "connection failed"}`);
        rejectAll(err);
        reject(err);
      }, { once: true });
    });
    this.ws.addEventListener("close", () => rejectAll(new Error("CDP socket closed")));
    this.ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
        else entry.resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) ?? []) fn(msg.params);
      }
    });
  }
  send(method, params = {}, timeoutMs = 15_000) {
    if (this.closed || this.ws.readyState !== 1) {
      return Promise.reject(new Error(`CDP send(${method}) rejected: socket disconnected`));
    }
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`CDP send(${method}) timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }
  on(method, fn) {
    let set = this.listeners.get(method);
    if (!set) { set = new Set(); this.listeners.set(method, set); }
    set.add(fn);
    return () => set.delete(fn);
  }
  onClose(fn) {
    if (this.closed) {
      try { fn(new Error("CDP client already closed")); } catch {}
      return () => {};
    }
    this.closeListeners.add(fn);
    return () => this.closeListeners.delete(fn);
  }
  close() {
    this.closed = true;
    const err = new Error("CDP client closed");
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
    for (const fn of [...this.closeListeners]) {
      try { fn(err); } catch {}
    }
    this.closeListeners.clear();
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
    proc.once("error", (error) => { clearTimeout(timer); reject(error); });
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    proc.on("exit", (code) => { clearTimeout(timer); reject(new Error(`Chrome exited early (${code}): ${stderr}`)); });
  });
  const browserPort = Number(new URL(wsUrl).port);
  const targets = await (await fetch(`http://127.0.0.1:${browserPort}/json/list`)).json();
  const pageTarget = targets.find((t) => t.type === "page") || targets[0];
  const cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
  await cdp.ready;
  return cdp;
}

/** Browser-side WS dispatch + receipt tracker via CDP `Network.webSocketFrameSent` / `Network.webSocketFrameReceived`. */
function createBrowserReceiptTracker(cdp, syncHost) {
  const dispatches = [];
  const receipts = [];
  let waiters = [];
  cdp.on("Network.webSocketFrameSent", ({ timestamp, response }) => {
    const payloadData = response?.payloadData;
    if (typeof payloadData !== "string" || !payloadData.startsWith("{")) return;
    let msg;
    try { msg = JSON.parse(payloadData); } catch { return; }
    if (msg.type !== "command") return;
    const commandId = msg.payload?.commandId;
    const action = msg.payload?.action;
    if (!commandId || !action) return;
    dispatches.push({
      action,
      commandId,
      args: msg.payload?.args ?? {},
      browserDispatchedAtMs: typeof timestamp === "number" ? timestamp * 1000 : performance.now(),
      hostClockAtDispatchMs: performance.now(),
    });
  });
  cdp.on("Network.webSocketFrameReceived", ({ timestamp, response }) => {
    const payloadData = response?.payloadData;
    if (typeof payloadData !== "string" || !payloadData.startsWith("{")) return;
    let msg;
    try { msg = JSON.parse(payloadData); } catch { return; }
    if (msg.type !== "command_result") return;
    const commandId = msg.payload?.commandId;
    const meta = syncHost.state.commandMetaById.get(commandId);
    const action = meta?.action ?? syncHost.state.commandActionById.get(commandId);
    if (!action) return;
    const entry = {
      action,
      commandId,
      args: meta?.args ?? {},
      hostReceivedAtMs: meta?.receivedAtMs ?? null,
      ok: Boolean(msg.payload?.ok),
      browserReceivedAtMs: performance.now(),
      browserClockReceivedAtMs: typeof timestamp === "number" ? timestamp * 1000 : performance.now(),
    };
    receipts.push(entry);
    for (const w of [...waiters]) {
      if (w.predicate(entry)) {
        waiters = waiters.filter((x) => x !== w);
        w.resolve(entry);
      }
    }
  });
  cdp.onClose((err) => {
    for (const w of [...waiters]) {
      clearTimeout(w.timer);
      w.reject(err);
    }
    waiters = [];
  });
  return {
    dispatches,
    receipts,
    clear() {
      for (const w of waiters) clearTimeout(w.timer);
      waiters = [];
      dispatches.length = 0;
      receipts.length = 0;
    },
    waitForBrowserReceipt(predicate, timeoutMs = 20_000, label = "browser WS receipt") {
      if (cdp.closed) return Promise.reject(new Error(`CDP disconnected while waiting for ${label}`));
      const existing = receipts.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters = waiters.filter((w) => w.timer !== timer);
          reject(new Error(`Timeout waiting for ${label}`));
        }, timeoutMs);
        waiters.push({ predicate, resolve: (e) => { clearTimeout(timer); resolve(e); }, reject, timer });
      });
    },
  };
}

async function setupInterception(cdp, localPort, defaultHttpRttMs) {
  const nowSec = Math.floor(Date.now() / 1000);
  const jwt = makeSyntheticJwt(FIXTURE_USER_ID, FIXTURE_EMAIL, nowSec + 3600);
  const origin = `http://127.0.0.1:${localPort}`;
  const corsHeaders = [
    { name: "access-control-allow-origin", value: origin },
    { name: "access-control-allow-methods", value: "GET, POST, PUT, PATCH, DELETE, OPTIONS" },
    { name: "access-control-allow-headers", value: "authorization, content-type, accept, x-ade-correlation-id, x-ade-client, x-ade-client-version, if-none-match" },
    { name: "content-type", value: "application/json" },
    { name: "cache-control", value: "no-store" },
  ];

  const httpRequests = [];
  let httpRttMs = defaultHttpRttMs;
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "https://*" }] });

  const fulfillJson = async (requestId, status, body, delayMs = 0) => {
    if (delayMs > 0) await sleep(delayMs);
    if (cdp.closed) return;
    try {
      await cdp.send("Fetch.fulfillRequest", {
        requestId,
        responseCode: status,
        responseHeaders: corsHeaders,
        body: Buffer.from(JSON.stringify(body)).toString("base64"),
      });
    } catch {}
  };

  const machineRow = {
    machineKey: FIXTURE_MACHINE_KEY,
    deviceId: FIXTURE_HOST_DEVICE_ID,
    name: "Studio Mac",
    hostname: "studio-mac.local",
    platform: "darwin",
    arch: "arm64",
    online: true,
    lastSeenAt: new Date().toISOString(),
    sleepState: "awake",
  };

  cdp.on("Fetch.requestPaused", async ({ requestId, request }) => {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      const reqHeaders = request.headers?.["Access-Control-Request-Headers"]
        || request.headers?.["access-control-request-headers"]
        || "authorization, content-type, accept, x-ade-correlation-id, x-ade-client, x-ade-client-version, if-none-match";
      if (!cdp.closed) {
        try {
          await cdp.send("Fetch.fulfillRequest", {
            requestId,
            responseCode: 204,
            responseHeaders: [
              { name: "access-control-allow-origin", value: origin },
              { name: "access-control-allow-methods", value: "GET, POST, PUT, PATCH, DELETE, OPTIONS" },
              { name: "access-control-allow-headers", value: reqHeaders },
              { name: "access-control-max-age", value: "600" },
            ],
            body: "",
          });
        } catch {}
      }
      return;
    }
    httpRequests.push({ method: request.method, host: url.hostname, path: url.pathname, atMs: performance.now() });

    if (url.hostname === "ade-account-directory-production.arulsharma1028.workers.dev") {
      if (url.pathname === "/cloud/bootstrap") {
        await fulfillJson(requestId, 200, {
          machines: { machines: [machineRow], forgotten: [], removed: [] },
          cloudAccess: { allowed: true, plan: "free", status: "active", tier: "free" },
          cloudAccount: { plan: "free", status: "active", hoursUsed: 0, hoursLimit: 10, diskGb: 10, machines: [] },
          instances: [],
        }, httpRttMs);
        return;
      }
      if (url.pathname === "/account/machines") {
        await fulfillJson(requestId, 200, { machines: [machineRow], forgotten: [], removed: [] }, httpRttMs);
        return;
      }
      if (url.pathname === "/account/projects") {
        await fulfillJson(requestId, 200, { projects: [], cursor: "c1" }, Math.round(httpRttMs * 0.7));
        return;
      }
      if (url.pathname === "/account/projects/changes") {
        await fulfillJson(requestId, 200, { changed: false, cursor: "c1" }, 400);
        return;
      }
      if (url.pathname === "/client/minimum") {
        await fulfillJson(requestId, 200, { minimum: null, links: {} }, 25);
        return;
      }
      if (url.pathname === "/releases/latest") {
        await fulfillJson(requestId, 200, { stable: "1.2.158", beta: "1.2.158" }, 25);
        return;
      }
      if (url.pathname.startsWith("/cloud/launches")) {
        await fulfillJson(requestId, 200, { launches: [] }, httpRttMs);
        return;
      }
      if (url.pathname.startsWith("/cloud/")) {
        await fulfillJson(requestId, 200, { ok: true, items: [], instances: [], chats: [], sessions: [], projects: [], launches: [], signIns: [] }, httpRttMs);
        return;
      }
      await fulfillJson(requestId, 200, { ok: true }, Math.round(httpRttMs * 0.6));
      return;
    }

    if (url.hostname === "clerk.ade-app.dev") {
      if (url.pathname.endsWith("/oauth/token")) {
        await fulfillJson(requestId, 200, { access_token: jwt, refresh_token: "rt_fixture_001", expires_in: 3600 }, 40);
        return;
      }
      if (url.pathname.endsWith("/oauth/userinfo")) {
        await fulfillJson(requestId, 200, { sub: FIXTURE_USER_ID, email: FIXTURE_EMAIL, name: "Fixture User" }, 25);
        return;
      }
    }

    if (url.hostname === "ade-push-relay.arulsharma1028.workers.dev") {
      if (url.pathname.includes("/account/settings")) {
        if (request.method === "PUT") {
          await fulfillJson(requestId, 200, { ok: true, updatedAt: new Date().toISOString() }, httpRttMs);
          return;
        }
        await fulfillJson(requestId, 200, { ok: true, settings: [], truncated: false, cursor: null }, httpRttMs);
        return;
      }
      await fulfillJson(requestId, 200, { items: [], unreadCount: 0 }, 30);
      return;
    }

    if (VERBOSE) console.error(`[http blocked] ${request.method} ${request.url}`);
    if (!cdp.closed) {
      try { await cdp.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }); } catch {}
    }
  });

  return {
    jwt,
    httpRequests,
    clearHttpRequests: () => { httpRequests.length = 0; },
    setHttpRtt: (ms) => { httpRttMs = ms; },
  };
}

async function evalJs(cdp, expression) {
  const res = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, 10_000);
  if (res.exceptionDetails) {
    throw new Error(`Eval error: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description || ""}`);
  }
  return res.result?.value;
}

async function waitForCondition(cdp, expr, timeoutMs = 20_000, pollMs = 15) {
  const start = performance.now();
  while (performance.now() - start < timeoutMs) {
    if (cdp.closed) return { ok: false, elapsedMs: performance.now() - start, value: null, disconnected: true };
    try {
      const value = await evalJs(cdp, expr);
      if (value) return { ok: true, elapsedMs: performance.now() - start, value };
    } catch (err) {
      if (cdp.closed) return { ok: false, elapsedMs: performance.now() - start, value: null, disconnected: true, error: err.message };
    }
    await sleep(pollMs);
  }
  return { ok: false, elapsedMs: performance.now() - start, value: null };
}

async function dismissFloatingToastsForButton(cdp, selectorExpr) {
  await evalJs(cdp, `(() => {
    for (const toast of document.querySelectorAll('[role="status"][data-ade-floats-over-browser]')) {
      const close = toast.querySelector('button[aria-label*="Close"], button[aria-label*="Dismiss"], button');
      if (close) close.click();
    }
  })()`);
  await waitForCondition(cdp, `(() => {
    const btn = ${selectorExpr};
    if (!btn) return false;
    const r = btn.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return Boolean(hit && (hit === btn || btn.contains(hit)));
  })()`, 8_000, 50);
}

async function cdpClickElement(cdp, selectorExpr) {
  const box = await evalJs(cdp, `(() => {
    const el = ${selectorExpr};
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
  })()`);
  if (!box || box.w === 0 || box.h === 0) throw new Error(`Element not clickable: ${selectorExpr}`);
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y });
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button: "left", clickCount: 1 });
}

async function seedBrowserState(
  cdp,
  origin,
  jwt,
  wsPort,
  { workActiveItemId = null, workViewMode = "list", draftCloudTarget = null, includeSecondProject = false } = {},
) {
  await cdp.send("Page.navigate", { url: "about:blank" });
  await sleep(100);
  await cdp.send("Storage.clearDataForOrigin", { origin, storageTypes: "all" });
  await cdp.send("Page.navigate", { url: `${origin}/linear-return` });
  await sleep(180);
  const expiresAtMs = Date.now() + 3600_000;
  const bindingKey = `remote:${FIXTURE_ENV_ID}:${FIXTURE_PROJECT_ID}`;
  const binding = {
    kind: "remote",
    key: bindingKey,
    targetId: FIXTURE_ENV_ID,
    runtimeName: "Studio Mac",
    hostname: "studio-mac.local",
    transport: "paired",
    projectId: FIXTURE_PROJECT_ID,
    rootPath: FIXTURE_PROJECT_ROOT,
    displayName: "Fixture App",
    gitOriginUrl: "https://github.com/fixture-org/fixture-app",
  };
  const binding2Key = `remote:${FIXTURE_ENV_ID}:${FIXTURE_PROJECT_2_ID}`;
  const binding2 = {
    kind: "remote",
    key: binding2Key,
    targetId: FIXTURE_ENV_ID,
    runtimeName: "Studio Mac",
    hostname: "studio-mac.local",
    transport: "paired",
    projectId: FIXTURE_PROJECT_2_ID,
    rootPath: FIXTURE_PROJECT_2_ROOT,
    displayName: "Second App",
    gitOriginUrl: "https://github.com/fixture-org/second-app",
  };
  const openBindings = includeSecondProject ? [binding, binding2] : [binding];
  const catalogProjects = [
    {
      id: FIXTURE_PROJECT_ID,
      displayName: "Fixture App",
      rootPath: FIXTURE_PROJECT_ROOT,
      defaultBaseRef: "main",
      repoOwner: "fixture-org",
      repoName: "fixture-app",
      isOpen: true,
      isAvailable: true,
      laneCount: 2,
      lastOpenedAt: new Date().toISOString(),
    },
    ...(includeSecondProject ? [{
      id: FIXTURE_PROJECT_2_ID,
      displayName: "Second App",
      rootPath: FIXTURE_PROJECT_2_ROOT,
      defaultBaseRef: "main",
      repoOwner: "fixture-org",
      repoName: "second-app",
      isOpen: true,
      isAvailable: true,
      laneCount: 1,
      lastOpenedAt: new Date().toISOString(),
    }] : []),
  ];
  const seedWorkView = workActiveItemId !== null || workViewMode !== "list" || draftCloudTarget !== null;
  await evalJs(cdp, `
    (async () => {
      localStorage.clear();
      sessionStorage.clear();
      const dpopKeys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
      await new Promise((resolve, reject) => {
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
          const tx = db.transaction(["account", "environments", "meta", "catalogs"], "readwrite");
          tx.objectStore("account").put({
            version: 1,
            refreshToken: "rt_fixture_001",
            issuer: "https://clerk.ade-app.dev",
            clientId: "Az7TbviBocyXjZk1",
            userId: ${JSON.stringify(FIXTURE_USER_ID)},
            email: ${JSON.stringify(FIXTURE_EMAIL)},
            name: "Fixture User",
            imageUrl: null,
            accessToken: ${JSON.stringify(jwt)},
            accessTokenExpiresAtMs: ${expiresAtMs},
          }, "oauthSession");
          tx.objectStore("environments").put({
            envId: ${JSON.stringify(FIXTURE_ENV_ID)},
            machineName: "Studio Mac",
            hostDeviceId: ${JSON.stringify(FIXTURE_HOST_DEVICE_ID)},
            accountOwnerUserId: ${JSON.stringify(FIXTURE_USER_ID)},
            machineKeyUrl: null,
            relayUrl: null,
            addressCandidates: [{ host: "127.0.0.1", kind: "loopback" }],
            explicitWssEndpoints: [],
            port: ${wsPort},
            pairedDeviceId: "paired-browser-fixture-1",
            secret: "fixture-device-secret-1",
            dpopKeys,
            dpopPublicKeyX963: null,
            siteId: "site-fixture-1",
            localDeviceId: "browser-fixture-1",
            localDeviceName: "DAEX Web",
            createdAt: ${JSON.stringify(new Date().toISOString())},
            lastConnectedAt: ${JSON.stringify(new Date().toISOString())},
            lastGoodEndpoint: ${JSON.stringify(`ws://127.0.0.1:${wsPort}`)},
            activeProjectId: ${JSON.stringify(FIXTURE_PROJECT_ID)},
          }, ${JSON.stringify(FIXTURE_ENV_ID)});
          tx.objectStore("meta").put(1, "machineTrustResetVersion");
          tx.objectStore("meta").put(${JSON.stringify(FIXTURE_ENV_ID)}, "selectedEnvId");
          tx.objectStore("meta").put(${JSON.stringify(FIXTURE_HOST_DEVICE_ID)}, "lastActiveMachineKey");
          tx.objectStore("catalogs").put({
            machineKey: ${JSON.stringify(FIXTURE_HOST_DEVICE_ID)},
            machineName: "Studio Mac",
            hostDeviceId: ${JSON.stringify(FIXTURE_HOST_DEVICE_ID)},
            envId: ${JSON.stringify(FIXTURE_ENV_ID)},
            ownerUserId: ${JSON.stringify(FIXTURE_USER_ID)},
            projects: ${JSON.stringify(catalogProjects)},
            savedAt: Date.now(),
          }, ${JSON.stringify(FIXTURE_HOST_DEVICE_ID)});
          tx.oncomplete = () => { db.close(); resolve(true); };
          tx.onerror = () => reject(tx.error);
        };
      });
      localStorage.setItem(
        ${JSON.stringify(`ade-web:workspace:v1:${FIXTURE_USER_ID}`)},
        JSON.stringify({
          version: 1,
          openBindings: ${JSON.stringify(openBindings)},
          activeBindingKey: ${JSON.stringify(bindingKey)},
          activeSurface: "project",
          selectedHubTargetId: ${JSON.stringify(FIXTURE_ENV_ID)},
          selectedChatsTargetId: ${JSON.stringify(FIXTURE_ENV_ID)},
        }),
      );
      if (${JSON.stringify(seedWorkView)}) {
        const workViewByProject = {
          [${JSON.stringify(bindingKey)}]: {
            openItemIds: ${JSON.stringify(workActiveItemId !== null ? [workActiveItemId] : [])},
            activeItemId: ${JSON.stringify(workActiveItemId)},
            selectedItemId: ${JSON.stringify(workActiveItemId)},
            draftKind: "chat",
            draftLaneId: ${JSON.stringify(FIXTURE_LANE_ID)},
            draftCloudTarget: ${JSON.stringify(draftCloudTarget)},
            workViewMode: ${JSON.stringify(workViewMode)},
            laneFilter: "all",
          },
        };
        if (${JSON.stringify(includeSecondProject)}) {
          workViewByProject[${JSON.stringify(`remote:${FIXTURE_ENV_ID}:${FIXTURE_PROJECT_2_ID}`)}] = {
            openItemIds: [],
            activeItemId: null,
            selectedItemId: null,
            draftKind: "chat",
            draftLaneId: ${JSON.stringify(FIXTURE_LANE_ID)},
            draftCloudTarget: null,
            workViewMode: ${JSON.stringify(workViewMode)},
            laneFilter: "all",
          };
        }
        localStorage.setItem("ade.workViewState.v1", JSON.stringify({
          workViewByProject,
          laneWorkViewByScope: {},
        }));
      }
      return true;
    })()
  `);
}

function tallyByAction(entries) {
  const counts = {};
  for (const e of entries) counts[e.action] = (counts[e.action] ?? 0) + 1;
  return counts;
}

/**
 * Strict host-side + browser-side chat-first ordering assertion:
 * - Host-side: compares host arrival (`receivedAtMs`) against host history arrival
 *   and host history response send (`sentAtMs`).
 * - Browser-side (tracked separately on Chrome's own monotonic WS clock via CDP
 *   `webSocketFrameReceived` / `webSocketFrameSent`, matched by `commandId`):
 *   compares browser receipt of the history response against browser dispatch of
 *   every deferred read. Thus 10 ms host sent, 11 ms deferred host arrival, and
 *   20 ms browser receipt does NOT pass as browser-ordered if the browser
 *   dispatched the deferred read before 20 ms.
 * - Requires BOTH history and `ai.getStatus` to have succeeded (`ok: true`) AND
 *   BOTH `hostOrdered` and `browserOrdered` to hold.
 */
function evaluateChatFirstArrival(arrivalLog, completionLog, navStartMs, browserTrace) {
  const firstHistory = arrivalLog.find((e) => e.action === "chat.openBundle" || e.action === "chat.getChatEventHistory");
  const firstAi = arrivalLog.find((e) => e.action === "ai.getStatus");
  const firstDeferred = arrivalLog.find((e) => isDeferredBootReadAction(e.action));
  const historyCompletion = firstHistory
    ? completionLog.find((c) => c.commandId === firstHistory.commandId && c.ok)
    : null;
  const deferredBeforeHistory = firstHistory
    ? arrivalLog.filter((e) => isDeferredBootReadAction(e.action) && e.receivedAtMs < firstHistory.receivedAtMs).map((e) => e.action)
    : arrivalLog.filter((e) => isDeferredBootReadAction(e.action)).map((e) => e.action);
  const deferredBeforeHistorySent = historyCompletion
    ? arrivalLog.filter((e) => isDeferredBootReadAction(e.action) && e.receivedAtMs < historyCompletion.sentAtMs).map((e) => e.action)
    : arrivalLog.filter((e) => isDeferredBootReadAction(e.action)).map((e) => e.action);
  const historySucceeded = Boolean(historyCompletion);
  const aiSucceeded = Boolean(firstAi && completionLog.some((c) => c.commandId === firstAi.commandId && c.ok));
  const hostOrdered = Boolean(
    firstHistory
    && historyCompletion
    && firstDeferred
    && deferredBeforeHistory.length === 0
    && deferredBeforeHistorySent.length === 0
    && firstDeferred.receivedAtMs >= historyCompletion.sentAtMs,
  );

  const browserReceipts = browserTrace?.receipts ?? [];
  const browserDispatches = browserTrace?.dispatches ?? [];
  const browserHistoryReceipt = firstHistory
    ? browserReceipts.find((r) => r.commandId === firstHistory.commandId && r.ok)
    : null;
  const browserDeferredDispatches = browserDispatches.filter((d) => isDeferredBootReadAction(d.action));
  const firstBrowserDeferredDispatch = browserDeferredDispatches[0] ?? null;
  const browserDeferredBeforeHistoryReceipt = browserHistoryReceipt
    ? browserDeferredDispatches
        .filter((d) => d.browserDispatchedAtMs < browserHistoryReceipt.browserClockReceivedAtMs)
        .map((d) => d.action)
    : browserDeferredDispatches.map((d) => d.action);
  const browserDispatchAfterHistoryReceiptMs = (firstBrowserDeferredDispatch && browserHistoryReceipt)
    ? round(firstBrowserDeferredDispatch.browserDispatchedAtMs - browserHistoryReceipt.browserClockReceivedAtMs)
    : null;
  const browserOrdered = Boolean(
    browserHistoryReceipt
    && firstBrowserDeferredDispatch
    && browserDeferredBeforeHistoryReceipt.length === 0
    && firstBrowserDeferredDispatch.browserDispatchedAtMs >= browserHistoryReceipt.browserClockReceivedAtMs,
  );

  const chatFirstPreserved = Boolean(
    firstHistory
    && firstAi
    && firstDeferred
    && historySucceeded
    && aiSucceeded
    && hostOrdered
    && browserOrdered
    && firstHistory.receivedAtMs < firstAi.receivedAtMs
    && firstHistory.receivedAtMs < firstDeferred.receivedAtMs,
  );
  return {
    chatFirstPreserved,
    hostOrdered,
    browserOrdered,
    historyAction: firstHistory?.action ?? null,
    historyArrivalMs: firstHistory ? round(firstHistory.receivedAtMs - navStartMs) : null,
    historySentMs: historyCompletion ? round(historyCompletion.sentAtMs - navStartMs) : null,
    historySucceeded,
    firstDeferredAction: firstDeferred?.action ?? null,
    firstDeferredArrivalMs: firstDeferred ? round(firstDeferred.receivedAtMs - navStartMs) : null,
    deferredArrivedBeforeHistory: deferredBeforeHistory,
    deferredArrivedBeforeHistorySent: deferredBeforeHistorySent,
    browserHistoryReceiptTracked: Boolean(browserHistoryReceipt),
    browserFirstDeferredDispatchAction: firstBrowserDeferredDispatch?.action ?? null,
    browserDispatchAfterHistoryReceiptMs,
    browserDeferredDispatchedBeforeHistoryReceipt: browserDeferredBeforeHistoryReceipt,
    aiArrivalMs: firstAi ? round(firstAi.receivedAtMs - navStartMs) : null,
    aiSucceeded,
  };
}

function committedWorkRowExpr(promptText) {
  return `(() => {
    const draft = document.querySelector('[data-work-draft-surface]');
    const draftParked = !draft || Boolean(draft.closest('[data-ade-surface-hidden]'));
    if (!draftParked) return false;
    const lists = [...document.querySelectorAll('[data-chat-message-list-root]')]
      .filter((el) => !el.closest('[data-ade-surface-hidden]') && !el.closest('[data-work-draft-surface]'));
    return lists.some((list) => [...list.querySelectorAll('[data-chat-row-key]')].some((row) => {
      if (row.querySelector('[data-chat-composer-text]')) return false;
      if (row.querySelector('[data-testid="user-message-status"]')) return false;
      const key = row.getAttribute('data-chat-row-key') || '';
      if (key.includes('optimistic')) return false;
      return (row.textContent || '').includes(${JSON.stringify(promptText)});
    }));
  })()`;
}

async function runBench() {
  const chromeBin = resolveChromeBinary();
  const profileDir = createIsolatedProfileDir();
  const staticSrv = await startStaticServer();
  const syncHost = await startSyntheticSyncHost({ rttMs: RTT_MS });
  const origin = `http://127.0.0.1:${staticSrv.port}`;
  const proc = launchChrome(chromeBin, profileDir);
  let cdp = null;
  let receipts = null;

  try {
    cdp = await connectToChrome(proc);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Network.enable");
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
    const intercept = await setupInterception(cdp, staticSrv.port, HTTP_RTT_MS);
    receipts = createBrowserReceiptTracker(cdp, syncHost);

    const report = {
      config: {
        rttMs: RTT_MS,
        httpRttMs: HTTP_RTT_MS,
        providerColdMs: PROVIDER_COLD_MS,
        maxConcurrentHostReads: MAX_CONCURRENT_HOST_READS,
        matchedWindowMs: WINDOW_MS,
        samples: SAMPLES,
        auditMode: AUDIT_MODE,
      },
      limitations: [
        "Synthetic local WebSocket sync host and local HTTPS interception (no production traffic or real provider API calls).",
        "Cold browser loads reuse a single headless Chrome instance with Storage.clearDataForOrigin between runs.",
        "4-slot FIFO host read semaphore models host concurrency; real machines also vary with disk/git/SQLite contention.",
      ],
      scenarios: {},
    };

    if (AUDIT_MODE) {
      /* AUDIT 1: Empty project cold open -> typing retained across hydration -> Enter send -> committed row */
      {
        syncHost.resetSessions({ emptyWork: true });
        await seedBrowserState(cdp, origin, intercept.jwt, syncHost.wsPort, { workActiveItemId: null });
        syncHost.clearMetrics();
        receipts.clear();
        intercept.clearHttpRequests();
        const navStart = performance.now();
        const aiRxP = receipts.waitForBrowserReceipt((r) => r.action === "ai.getStatus" && r.ok, 15_000, "Audit 1 browser ai.getStatus");
        const catalogRxP = receipts.waitForBrowserReceipt((r) => r.action === "chat.modelCatalog" && r.ok, 15_000, "Audit 1 browser chat.modelCatalog");
        const slashRxP = receipts.waitForBrowserReceipt((r) => r.action === "chat.getSlashCommands" && r.ok, 15_000, "Audit 1 browser chat.getSlashCommands");
        await cdp.send("Page.navigate", { url: `${origin}/work` });

        const mounted = await waitForCondition(cdp, `(() => {
          const root = document.querySelector('[data-work-draft-surface]');
          return Boolean(root && !root.closest('[data-ade-surface-hidden]') && root.querySelector('[data-chat-composer-text]'));
        })()`, 15_000, 10);
        if (!mounted.ok) throw new Error("Audit 1: draft composer did not mount on empty project");
        const bootToComposerMountedMs = round(performance.now() - navStart);

        const emptyPrompt = "Empty project cold typed prompt retained across hydration";
        await evalJs(cdp, `document.querySelector('[data-work-draft-surface] [data-chat-composer-text]')?.focus()`);
        await cdp.send("Input.insertText", { text: emptyPrompt });

        const [aiRx, catalogRx, slashRx] = await Promise.all([aiRxP, catalogRxP, slashRxP]);
        const bootToBrowserReceiptMs = round(Math.max(aiRx.browserReceivedAtMs, catalogRx.browserReceivedAtMs, slashRx.browserReceivedAtMs) - navStart);
        const modelsReady = await waitForCondition(cdp, `(() => {
          const root = document.querySelector('[data-work-draft-surface]');
          const text = root?.textContent || "";
          return Boolean(root && !text.includes("Loading models") && /Claude|Sonnet|Opus|GPT|Codex/i.test(text));
        })()`, 15_000, 15);
        if (!modelsReady.ok) throw new Error("Audit 1: models did not become ready on empty project");
        const bootToAppliedReadyMs = round(performance.now() - navStart);

        const heavyArrivedBeforeReady = syncHost.state.arrivalLog.filter((e) => isHeavyNonDraftDeferred(e.action)).map((e) => e.action);
        const lanesAvailable = syncHost.state.commandLog.some((e) => e.action === "lanes.list" && e.ok);
        const sessionsAvailable = syncHost.state.commandLog.some((e) => e.action === "work.listSessions" && e.ok);
        if (!lanesAvailable || !sessionsAvailable) {
          throw new Error(`Audit 1: missing core reads (lanes=${lanesAvailable}, sessions=${sessionsAvailable})`);
        }

        const retainedVal = await evalJs(cdp, `(() => {
          const el = document.querySelector('[data-work-draft-surface] [data-chat-composer-text]');
          return el ? (el.value ?? el.textContent ?? '') : '';
        })()`);
        if (!retainedVal.includes(emptyPrompt)) {
          throw new Error(`Audit 1: typed text lost across hydration: ${JSON.stringify(retainedVal)}`);
        }

        const sendStart = performance.now();
        const acceptPromise = syncHost.waitForHostAction((e) => e.action === "chat.send" && e.ok, 15_000, "Audit 1 chat.send");
        await evalJs(cdp, `document.querySelector('[data-work-draft-surface] [data-chat-composer-text]')?.focus()`);
        await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
        await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
        const accepted = await acceptPromise;
        if (accepted.args?.text !== emptyPrompt) throw new Error(`Audit 1: exact text mismatch: ${JSON.stringify(accepted.args?.text)}`);
        const committed = await waitForCondition(cdp, committedWorkRowExpr(emptyPrompt), 10_000, 15);
        if (!committed.ok) throw new Error("Audit 1: committed transcript row did not appear on empty project");
        report.scenarios.audit_work_empty_project_typing_and_send = {
          bootToComposerMountedMs,
          bootToBrowserReceiptMs,
          bootToAppliedReadyMs,
          heavyDeferredArrivedBeforeDraftReady: heavyArrivedBeforeReady,
          lanesAvailable,
          sessionsAvailable,
          textRetainedAfterHydration: true,
          sendAcceptMs: round(accepted.executedAtMs - sendStart),
          exactTextSent: true,
          committedTranscriptRowVisible: true,
          hostWorkSessionCount: syncHost.state.workSessions.size,
        };
      }

      /* AUDIT 2: Populated project remembered-session restore (strict arrival order on EVERY run) + n=5 cold "+ New" clicks */
      {
        const coldClickSamples = [];
        const perRunChatFirst = [];
        let populatedSendVerified = null;
        const coldCount = 5;
        for (let k = 0; k < coldCount; k += 1) {
          syncHost.resetSessions({ emptyWork: false });
          await seedBrowserState(cdp, origin, intercept.jwt, syncHost.wsPort, { workActiveItemId: FIXTURE_EXISTING_CHAT_ID });
          syncHost.clearMetrics();
          receipts.clear();
          const navStart = performance.now();
          const aiRxP = receipts.waitForBrowserReceipt((r) => r.action === "ai.getStatus" && r.ok, 15_000, `Audit 2 run ${k} browser ai.getStatus`);
          const catalogRxP = receipts.waitForBrowserReceipt((r) => r.action === "chat.modelCatalog" && r.ok, 15_000, `Audit 2 run ${k} browser chat.modelCatalog`);
          const slashRxP = receipts.waitForBrowserReceipt((r) => r.action === "chat.getSlashCommands" && r.ok, 15_000, `Audit 2 run ${k} browser chat.getSlashCommands`);
          await cdp.send("Page.navigate", { url: `${origin}/work` });

          const onExisting = await waitForCondition(cdp, `(() => {
            const draft = document.querySelector('[data-work-draft-surface]');
            const parked = !draft || Boolean(draft.closest('[data-ade-surface-hidden]'));
            return parked && (document.body.textContent || '').includes('Summarize the project');
          })()`, 15_000, 15);
          if (!onExisting.ok) throw new Error(`Audit 2 run ${k}: remembered chat did not render`);
          // Require all boot reads to settle before asserting arrival order & isolated +New
          await Promise.all([aiRxP, catalogRxP, slashRxP]);
          const runPriority = evaluateChatFirstArrival(syncHost.state.arrivalLog, syncHost.state.commandLog, navStart, receipts);
          if (!runPriority.chatFirstPreserved) {
            throw new Error(`Audit 2 run ${k}: chat-first arrival priority failed: ${JSON.stringify(runPriority)}`);
          }
          perRunChatFirst.push(runPriority);
          await sleep(120);
          await dismissFloatingToastsForButton(cdp, `document.querySelector('button[aria-label="Start a new chat"], [data-tour="work.newSession"]')`);
          const t0 = performance.now();
          await cdpClickElement(cdp, `document.querySelector('button[aria-label="Start a new chat"], [data-tour="work.newSession"]')`);
          const coldReady = await waitForCondition(cdp, `(() => {
            const draft = document.querySelector('[data-work-draft-surface]');
            const visible = draft && !draft.closest('[data-ade-surface-hidden]');
            const input = visible ? draft.querySelector('[data-chat-composer-text]') : null;
            const focused = Boolean(input && (document.activeElement === input || input.contains(document.activeElement)));
            const text = draft ? (draft.textContent || '') : '';
            return Boolean(visible && input && focused && !text.includes('Loading models') && /Claude|Sonnet|Opus|GPT/i.test(text));
          })()`, 10_000, 10);
          if (!coldReady.ok) throw new Error(`Audit 2 run ${k}: cold New Chat click did not reach focused usable draft`);
          coldClickSamples.push(performance.now() - t0);
          if (k === coldCount - 1) {
            const prompt = "Populated project cold click prompt";
            await cdp.send("Input.insertText", { text: prompt });
            const retained = await evalJs(cdp, `(() => {
              const el = document.querySelector('[data-work-draft-surface] [data-chat-composer-text]');
              return (el ? (el.value ?? el.textContent ?? '') : '').includes(${JSON.stringify(prompt)});
            })()`);
            if (!retained) throw new Error("Audit 2: typed prompt not retained before send");
            const acceptP = syncHost.waitForHostAction((e) => e.action === "chat.send" && e.ok, 15_000, "Audit 2 chat.send");
            await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
            await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
            const accepted = await acceptP;
            if (accepted.args?.text !== prompt) throw new Error(`Audit 2: exact text mismatch: ${JSON.stringify(accepted.args?.text)}`);
            const committedRow = await waitForCondition(cdp, committedWorkRowExpr(prompt), 10_000, 15);
            if (!committedRow.ok) throw new Error("Audit 2: committed transcript row did not appear");
            populatedSendVerified = {
              retained: true,
              exactTextSent: true,
              committedTranscriptRowVisible: true,
            };
          }
        }
        report.scenarios.audit_work_populated_history_and_cold_clicks = {
          runsVerified: perRunChatFirst.length,
          allRunsChatFirstPreserved: perRunChatFirst.every((r) => r.chatFirstPreserved),
          firstRun: perRunChatFirst[0],
          coldFirstClickMs: summarize(coldClickSamples),
          sendVerified: populatedSendVerified,
        };
      }

      /* AUDIT 3: Early typing while remembered session S's list & history are delayed */
      {
        syncHost.resetSessions({ emptyWork: false });
        await seedBrowserState(cdp, origin, intercept.jwt, syncHost.wsPort, { workActiveItemId: FIXTURE_EXISTING_CHAT_ID });
        syncHost.clearMetrics();
        receipts.clear();
        for (const action of ["work.listSessions", "chat.listSessions", "chat.openBundle", "chat.getSummary"]) {
          syncHost.state.extraDelayByAction.set(action, 3000);
        }
        await cdp.send("Page.navigate", { url: `${origin}/work` });
        const draftShownEarly = await waitForCondition(cdp, `(() => {
          const root = document.querySelector('[data-work-draft-surface]');
          const el = root && !root.closest('[data-ade-surface-hidden]') ? root.querySelector('[data-chat-composer-text]') : null;
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        })()`, 2600, 15);
        const earlyPrompt = "Typed before remembered session S loaded";
        let valueRightAfterType = "";
        if (draftShownEarly.ok) {
          await cdpClickElement(cdp, `document.querySelector('[data-work-draft-surface] [data-chat-composer-text]')`);
          await evalJs(cdp, `document.querySelector('[data-work-draft-surface] [data-chat-composer-text]')?.focus()`);
          await cdp.send("Input.insertText", { text: earlyPrompt });
          await sleep(50);
          valueRightAfterType = await evalJs(cdp, `(() => {
            const el = document.querySelector('[data-work-draft-surface] [data-chat-composer-text]');
            return el ? (el.value ?? el.textContent ?? '') : '';
          })()`);
        }
        const listCompletedBeforeType = syncHost.state.commandLog.some((e) => e.action === "work.listSessions" && e.ok);
        await syncHost.waitForHostAction((e) => e.action === "work.listSessions" && e.ok, 12_000, "Audit 3 work.listSessions");
        await sleep(450);
        const afterListState = await evalJs(cdp, `(() => {
          const root = document.querySelector('[data-work-draft-surface]');
          const stayedOnDraft = Boolean(root && !root.closest('[data-ade-surface-hidden]'));
          const el = root?.querySelector('[data-chat-composer-text]');
          const val = el ? (el.value ?? el.textContent ?? '') : '';
          const stored = JSON.parse(localStorage.getItem('ade.workViewState.v1') || '{}');
          const view = Object.values(stored.workViewByProject || {})[0] || {};
          return {
            stayedOnDraft,
            textRetainedOnScreen: val.includes(${JSON.stringify(earlyPrompt)}),
            draftValueAfterList: val,
            storedActiveItemId: view.activeItemId ?? null,
            storedSelectedItemId: view.selectedItemId ?? null,
            existingTranscriptVisible: (document.body.textContent || '').includes('Summarize the project'),
          };
        })()`);
        const selectedIsDraft = afterListState.stayedOnDraft
          && afterListState.storedActiveItemId === null
          && afterListState.storedSelectedItemId === null
          && !afterListState.existingTranscriptVisible;
        const classification = !draftShownEarly.ok
          ? "draft_not_shown_before_list"
          : selectedIsDraft && afterListState.textRetainedOnScreen
            ? "claimed_draft_in_place"
            : "remembered_session_hijacked_or_lost_text";
        report.scenarios.audit_work_early_typing_while_existing_loads = {
          seededRememberedSessionId: FIXTURE_EXISTING_CHAT_ID,
          draftShownEarly: draftShownEarly.ok,
          typedBeforeList: valueRightAfterType.includes(earlyPrompt) && !listCompletedBeforeType,
          stayedOnDraft: afterListState.stayedOnDraft,
          selectedIsDraft,
          textRetainedOnScreen: afterListState.textRetainedOnScreen,
          storedActiveItemId: afterListState.storedActiveItemId,
          storedSelectedItemId: afterListState.storedSelectedItemId,
          classification,
        };
        if (classification !== "claimed_draft_in_place") {
          const arrivals = syncHost.state.arrivalLog.map((e) => `${e.action}@${round(e.receivedAtMs)}`);
          const completions = syncHost.state.commandLog.map((e) => `${e.action}@${round(e.sentAtMs)}`);
          throw new Error(`Audit 3 failed: expected claimed_draft_in_place for remembered S, got ${JSON.stringify(report.scenarios.audit_work_early_typing_while_existing_loads)} arrivals=${JSON.stringify(arrivals)} completions=${JSON.stringify(completions)}`);
        }
      }

      /* AUDIT 4: Pending `/work?sessionId=chat-existing-1` deep link (normal priority + delayed link superseded by explicit typing) */
      {
        // 4A: Normal deep link opens linked chat with chat-first boot priority
        syncHost.resetSessions({ emptyWork: false });
        await seedBrowserState(cdp, origin, intercept.jwt, syncHost.wsPort, { workActiveItemId: null });
        syncHost.clearMetrics();
        receipts.clear();
        const navStart = performance.now();
        const aiRxP = receipts.waitForBrowserReceipt((r) => r.action === "ai.getStatus" && r.ok, 15_000, "Audit 4A browser ai.getStatus");
        const catalogRxP = receipts.waitForBrowserReceipt((r) => r.action === "chat.modelCatalog" && r.ok, 15_000, "Audit 4A browser chat.modelCatalog");
        await cdp.send("Page.navigate", { url: `${origin}/work?sessionId=${encodeURIComponent(FIXTURE_EXISTING_CHAT_ID)}` });
        const linkedOpened = await waitForCondition(cdp, `(() => {
          const draft = document.querySelector('[data-work-draft-surface]');
          const parked = !draft || Boolean(draft.closest('[data-ade-surface-hidden]'));
          return parked && (document.body.textContent || '').includes('Summarize the project');
        })()`, 15_000, 15);
        if (!linkedOpened.ok) throw new Error("Audit 4A: /work?sessionId link did not open existing chat");
        await Promise.all([aiRxP, catalogRxP]);
        const linkPriority = evaluateChatFirstArrival(syncHost.state.arrivalLog, syncHost.state.commandLog, navStart, receipts);
        if (!linkPriority.chatFirstPreserved) {
          throw new Error(`Audit 4A: /work?sessionId chat-first arrival priority failed: ${JSON.stringify(linkPriority)}`);
        }

        // 4B: Delayed ordinary `/work?sessionId=&event=1` superseded by prompt typing ->
        // reopening SAME S in-page (same anchor `&event=1`, intermediate `+ New`, then different anchor `&event=2`)
        // MUST reach two distinct highlighted event rows!
        syncHost.resetSessions({ emptyWork: false });
        await seedBrowserState(cdp, origin, intercept.jwt, syncHost.wsPort, { workActiveItemId: null });
        syncHost.clearMetrics();
        receipts.clear();
        for (const action of ["work.listSessions", "chat.listSessions", "chat.openBundle", "chat.getSummary"]) {
          syncHost.state.extraDelayByAction.set(action, 3000);
        }
        await cdp.send("Page.navigate", { url: `${origin}/work?sessionId=${encodeURIComponent(FIXTURE_EXISTING_CHAT_ID)}&event=1` });
        const draftReadyBeforeLink = await waitForCondition(cdp, `(() => {
          const root = document.querySelector('[data-work-draft-surface]');
          const el = root && !root.closest('[data-ade-surface-hidden]') ? root.querySelector('[data-chat-composer-text]') : null;
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        })()`, 2600, 15);
        await evalJs(cdp, `window.__inPageReopenMarker = "alive"`);
        const linkTypedPrompt = "Explicit typing supersedes pending ordinary sessionId URL";
        if (draftReadyBeforeLink.ok) {
          await cdpClickElement(cdp, `document.querySelector('[data-work-draft-surface] [data-chat-composer-text]')`);
          await evalJs(cdp, `document.querySelector('[data-work-draft-surface] [data-chat-composer-text]')?.focus()`);
          await cdp.send("Input.insertText", { text: linkTypedPrompt });
          await sleep(80);
        }
        await syncHost.waitForHostAction((e) => e.action === "work.listSessions" && e.ok, 12_000, "Audit 4B work.listSessions");
        await sleep(500);
        const delayedLinkAfter = await evalJs(cdp, `(() => {
          const root = document.querySelector('[data-work-draft-surface]');
          const stayedOnDraft = Boolean(root && !root.closest('[data-ade-surface-hidden]'));
          const el = root?.querySelector('[data-chat-composer-text]');
          const val = el ? (el.value ?? el.textContent ?? '') : '';
          const focused = Boolean(el && (document.activeElement === el || el.contains(document.activeElement)));
          return {
            stayedOnDraft,
            focusedAfterList: focused,
            exactTextRetained: val.includes(${JSON.stringify(linkTypedPrompt)}),
            urlSearch: window.location.search,
            urlSessionParamCleared: !new URLSearchParams(window.location.search).get('sessionId'),
            existingTranscriptVisible: (document.body.textContent || '').includes('Summarize the project'),
          };
        })()`);
        // Clear artificial delays now that initial load settled, then test real in-page reopening of SAME S
        // at same anchor (&event=1 -> "Summarize the project"), intermediate + New, and different anchor (&event=2 -> "Ready to help with the codebase.")
        syncHost.state.extraDelayByAction.clear();
        await evalJs(cdp, `(() => {
          window.history.pushState({}, "", ${JSON.stringify(`/work?sessionId=${encodeURIComponent(FIXTURE_EXISTING_CHAT_ID)}&event=1`)});
          window.dispatchEvent(new PopStateEvent("popstate"));
        })()`);
        const reopenSameAnchor = await waitForCondition(cdp, `(() => {
          const draft = document.querySelector('[data-work-draft-surface]');
          const parked = !draft || Boolean(draft.closest('[data-ade-surface-hidden]'));
          const anchored = document.querySelector('[data-chat-anchored-row="true"]');
          return parked && Boolean(anchored && (anchored.textContent || '').includes('Summarize the project'));
        })()`, 4_000, 15);
        const sameAnchorRowText = reopenSameAnchor.ok
          ? await evalJs(cdp, `(document.querySelector('[data-chat-anchored-row="true"]')?.textContent || '').trim()`)
          : "";
        // Click + New back to draft and confirm intermediate draft actually renders before opening &event=2
        let intermediateNewDraftShown = false;
        if (reopenSameAnchor.ok) {
          const newBtnExpr4B = `document.querySelector('button[aria-label="Start a new chat"], [data-tour="work.newSession"]')`;
          await dismissFloatingToastsForButton(cdp, newBtnExpr4B);
          await cdpClickElement(cdp, newBtnExpr4B);
          const intermediateDraft = await waitForCondition(cdp, `(() => {
            const root = document.querySelector('[data-work-draft-surface]');
            const el = root && !root.closest('[data-ade-surface-hidden]') ? root.querySelector('[data-chat-composer-text]') : null;
            if (!el) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && !new URLSearchParams(window.location.search).get('sessionId');
          })()`, 4_000, 15);
          intermediateNewDraftShown = intermediateDraft.ok;
          if (intermediateNewDraftShown) {
            await sleep(100);
            await evalJs(cdp, `(() => {
              window.history.pushState({}, "", ${JSON.stringify(`/work?sessionId=${encodeURIComponent(FIXTURE_EXISTING_CHAT_ID)}&event=2`)});
              window.dispatchEvent(new PopStateEvent("popstate"));
            })()`);
          }
        }
        const reopenDifferentAnchor = intermediateNewDraftShown
          ? await waitForCondition(cdp, `(() => {
              const draft = document.querySelector('[data-work-draft-surface]');
              const parked = !draft || Boolean(draft.closest('[data-ade-surface-hidden]'));
              const anchored = document.querySelector('[data-chat-anchored-row="true"]');
              const text = anchored ? (anchored.textContent || '') : '';
              return parked && text.includes('Ready to help with the codebase.') && !text.includes('Summarize the project');
            })()`, 4_000, 15)
          : { ok: false };
        const differentAnchorRowText = reopenDifferentAnchor.ok
          ? await evalJs(cdp, `(document.querySelector('[data-chat-anchored-row="true"]')?.textContent || '').trim()`)
          : "";
        const distinctEventRowsReached = Boolean(
          reopenSameAnchor.ok
          && reopenDifferentAnchor.ok
          && sameAnchorRowText
          && differentAnchorRowText
          && sameAnchorRowText !== differentAnchorRowText,
        );
        const stayedInPage = await evalJs(cdp, `window.__inPageReopenMarker === "alive"`);

        // 4C: Non-prompt input (ModelPicker search) typed BEFORE hydration while `/work?sessionId=` is pending MUST NOT supersede the deep link!
        syncHost.resetSessions({ emptyWork: false });
        await seedBrowserState(cdp, origin, intercept.jwt, syncHost.wsPort, { workActiveItemId: null });
        syncHost.clearMetrics();
        receipts.clear();
        for (const action of ["work.listSessions", "chat.listSessions", "chat.openBundle", "chat.getSummary"]) {
          syncHost.state.extraDelayByAction.set(action, 3000);
        }
        await cdp.send("Page.navigate", { url: `${origin}/work?sessionId=${encodeURIComponent(FIXTURE_EXISTING_CHAT_ID)}` });
        const modelBtnReady4C = await waitForCondition(cdp, `(() => {
          const root = document.querySelector('[data-work-draft-surface]');
          if (!root || root.closest('[data-ade-surface-hidden]')) return false;
          const btn = root.querySelector('[data-model-picker-trigger="true"]');
          return Boolean(btn && btn.getBoundingClientRect().width > 20);
        })()`, 2400, 15);
        let typedInModelSearch = false;
        let modelSearchTypedBeforeHydration = false;
        if (modelBtnReady4C.ok) {
          await cdpClickElement(cdp, `document.querySelector('[data-work-draft-surface] [data-model-picker-trigger="true"]')`);
          const searchReady = await waitForCondition(cdp, `Boolean(document.querySelector('input[aria-label="Search models"], input[placeholder*="Search models"]'))`, 2000, 15);
          if (searchReady.ok) {
            await evalJs(cdp, `document.querySelector('input[aria-label="Search models"], input[placeholder*="Search models"]')?.focus()`);
            await cdp.send("Input.insertText", { text: "sonnet" });
            await sleep(50);
            typedInModelSearch = await evalJs(cdp, `(() => {
              const el = document.querySelector('input[aria-label="Search models"], input[placeholder*="Search models"]');
              return Boolean(el && (el.value || '').includes('sonnet'));
            })()`);
            const listDone4C = syncHost.state.commandLog.some((e) => e.action === "work.listSessions" && e.ok);
            const historyDone4C = syncHost.state.commandLog.some((e) => (e.action === "chat.openBundle" || e.action === "chat.getChatEventHistory") && e.ok);
            modelSearchTypedBeforeHydration = Boolean(typedInModelSearch && !listDone4C && !historyDone4C);
          }
        }
        const linkOpenedAfterModelSearch = await waitForCondition(cdp, `(() => {
          const draft = document.querySelector('[data-work-draft-surface]');
          const parked = !draft || Boolean(draft.closest('[data-ade-surface-hidden]'));
          return parked && (document.body.textContent || '').includes('Summarize the project');
        })()`, 12_000, 20);

        report.scenarios.audit_work_pending_session_link_boot_priority = {
          normal_deep_link: {
            linkedOpened: linkedOpened.ok,
            ...linkPriority,
          },
          delayed_deep_link_superseded_by_typing: {
            draftReadyBeforeLink: draftReadyBeforeLink.ok,
            ...delayedLinkAfter,
            stayedInPage,
            reopenSameSessionSameAnchorOk: reopenSameAnchor.ok,
            sameAnchorRowText,
            intermediateNewDraftShown,
            reopenSameSessionDifferentAnchorOk: reopenDifferentAnchor.ok,
            differentAnchorRowText,
            distinctEventRowsReached,
          },
          non_prompt_model_search_does_not_supersede_link: {
            modelBtnReady: modelBtnReady4C.ok,
            typedInModelSearch,
            modelSearchTypedBeforeHydration,
            linkedChatOpenedDespiteModelSearch: linkOpenedAfterModelSearch.ok,
          },
        };
      }

      /* AUDIT 5: Explicit `+ New` clicked while remembered chat's slow history read (5 s) is still pending.
         Waiters are armed BEFORE click with strict post-click host dispatch + browser receipt + non-old-session
         matching, and verify visible focused draft composer + applied model + /review slash menu while old
         history is STILL pending. */
      {
        syncHost.resetSessions({ emptyWork: false });
        await seedBrowserState(cdp, origin, intercept.jwt, syncHost.wsPort, { workActiveItemId: FIXTURE_EXISTING_CHAT_ID });
        syncHost.clearMetrics();
        receipts.clear();
        syncHost.state.extraDelayByAction.set("chat.openBundle", 5_000);
        syncHost.state.extraDelayByAction.set("chat.getChatEventHistory", 5_000);
        const histStartedP = syncHost.waitForArrival((e) => e.action === "chat.openBundle" || e.action === "chat.getChatEventHistory", 15_000, "Audit 5 slow history arrival");
        await cdp.send("Page.navigate", { url: `${origin}/work` });

        // Wait until the remembered chat's slow history read is genuinely in flight AND + New button is ready
        await histStartedP;
        const newBtnReady = await waitForCondition(cdp, `Boolean(document.querySelector('button[aria-label="Start a new chat"], [data-tour="work.newSession"]'))`, 5_000, 15);
        if (!newBtnReady.ok) throw new Error("Audit 5: + New button did not appear");
        await dismissFloatingToastsForButton(cdp, `document.querySelector('button[aria-label="Start a new chat"], [data-tour="work.newSession"]')`);

        // Record click boundary and arm waiters BEFORE clicking, requiring BOTH host dispatch AFTER click
        // (not already sent to host pre-click) AND browser receipt AFTER click, excluding old-session slash reads
        const clickStart = performance.now();
        const preClickHostCommandIds = new Set(syncHost.state.arrivalLog.map((e) => e.commandId));
        const preClickReceiptIds = new Set(receipts.receipts.map((r) => r.commandId));
        const isPostClickDraftReceipt = (action) => (r) => {
          if (r.action !== action || !r.ok) return false;
          if (preClickHostCommandIds.has(r.commandId) || preClickReceiptIds.has(r.commandId)) return false;
          if (r.hostReceivedAtMs == null || r.hostReceivedAtMs < clickStart) return false;
          if (r.browserReceivedAtMs < clickStart) return false;
          if (action === "chat.getSlashCommands" && r.args?.sessionId === FIXTURE_EXISTING_CHAT_ID) return false;
          return true;
        };
        const aiRxP = receipts.waitForBrowserReceipt(isPostClickDraftReceipt("ai.getStatus"), 15_000, "Audit 5 post-click browser ai.getStatus");
        const catalogRxP = receipts.waitForBrowserReceipt(isPostClickDraftReceipt("chat.modelCatalog"), 15_000, "Audit 5 post-click browser chat.modelCatalog");
        const slashRxP = receipts.waitForBrowserReceipt(isPostClickDraftReceipt("chat.getSlashCommands"), 15_000, "Audit 5 post-click draft chat.getSlashCommands");

        await cdpClickElement(cdp, `document.querySelector('button[aria-label="Start a new chat"], [data-tour="work.newSession"]')`);

        const [aiRx, catalogRx, slashRx] = await Promise.all([aiRxP, catalogRxP, slashRxP]);
        const clickToDraftReadsBrowserReceivedMs = round(Math.max(aiRx.browserReceivedAtMs, catalogRx.browserReceivedAtMs, slashRx.browserReceivedAtMs) - clickStart);

        const draftApplied = await waitForCondition(cdp, `(() => {
          const root = document.querySelector('[data-work-draft-surface]');
          if (!root || root.closest('[data-ade-surface-hidden]')) return false;
          const input = root.querySelector('[data-chat-composer-text]');
          if (!input) return false;
          const focused = document.activeElement === input || input.contains(document.activeElement);
          const modelTrigger = root.querySelector('[data-model-picker-trigger="true"]');
          const modelLabel = modelTrigger ? (modelTrigger.getAttribute('aria-label') || modelTrigger.textContent || '') : '';
          return focused && Boolean(modelTrigger) && !/Loading models/i.test(modelLabel) && /Claude|Sonnet|Opus|GPT|Codex/i.test(modelLabel) && !(root.textContent || "").includes("Loading models");
        })()`, 15_000, 15);
        if (!draftApplied.ok) throw new Error("Audit 5: visible focused draft with applied model did not render");
        const clickToAppliedReadyMs = round(performance.now() - clickStart);

        await cdp.send("Input.insertText", { text: "/" });
        const slashApplied = await waitForCondition(cdp, `(() => {
          return [...document.querySelectorAll('[data-menu-index]')].some((el) => (el.textContent || '').includes('/review'));
        })()`, 5_000, 15);
        if (!slashApplied.ok) throw new Error("Audit 5: /review slash command did not render in draft composer");
        const clickToSlashMenuAppliedMs = round(performance.now() - clickStart);

        const heavyDuringPendingHistory = syncHost.state.arrivalLog
          .filter((e) => isHeavyNonDraftDeferred(e.action))
          .map((e) => e.action);
        const historyStillPendingAtDraftReady = !syncHost.state.commandLog.some(
          (e) => e.action === "chat.openBundle" || e.action === "chat.getChatEventHistory",
        );
        report.scenarios.audit_deliberate_new_during_slow_history = {
          clickToDraftReadsBrowserReceivedMs,
          clickToAppliedReadyMs,
          clickToSlashMenuAppliedMs,
          hostDispatchedAfterClick: aiRx.hostReceivedAtMs >= clickStart && catalogRx.hostReceivedAtMs >= clickStart && slashRx.hostReceivedAtMs >= clickStart,
          visibleFocusedDraftWithModels: draftApplied.ok,
          slashMenuApplied: slashApplied.ok,
          historyStillPendingAtDraftReady,
          heavyDeferredArrivedWhileHistoryPending: heavyDuringPendingHistory,
          matchedCommandIds: {
            aiStatus: aiRx.commandId,
            aiStatusHostArrivalAfterClickMs: round(aiRx.hostReceivedAtMs - clickStart),
            modelCatalog: catalogRx.commandId,
            modelCatalogHostArrivalAfterClickMs: round(catalogRx.hostReceivedAtMs - clickStart),
            slashCommands: slashRx.commandId,
            slashCommandsHostArrivalAfterClickMs: round(slashRx.hostReceivedAtMs - clickStart),
            slashCommandsSessionIdArg: slashRx.args?.sessionId ?? null,
          },
        };
      }

      /* AUDIT 6: Matched 8-second window total traffic + leaving Work & project switching */
      {
        const matched = {};
        for (const [label, cfg] of [
          ["empty_project", { route: "/work", emptyWork: true, workActiveItemId: null }],
          ["remembered_chat", { route: "/work", emptyWork: false, workActiveItemId: FIXTURE_EXISTING_CHAT_ID }],
          ["session_link", { route: `/work?sessionId=${FIXTURE_EXISTING_CHAT_ID}`, emptyWork: false, workActiveItemId: null }],
        ]) {
          syncHost.resetSessions({ emptyWork: cfg.emptyWork });
          await seedBrowserState(cdp, origin, intercept.jwt, syncHost.wsPort, { workActiveItemId: cfg.workActiveItemId });
          syncHost.clearMetrics();
          receipts.clear();
          intercept.clearHttpRequests();
          const navStart = performance.now();
          await cdp.send("Page.navigate", { url: `${origin}${cfg.route}` });
          await sleep(WINDOW_MS);
          const firstHeavy = syncHost.state.arrivalLog.find((e) => isHeavyNonDraftDeferred(e.action));
          const firstAi = syncHost.state.arrivalLog.find((e) => e.action === "ai.getStatus");
          const priority = cfg.emptyWork ? null : evaluateChatFirstArrival(syncHost.state.arrivalLog, syncHost.state.commandLog, navStart, receipts);
          if (priority && !priority.chatFirstPreserved) {
            throw new Error(`Audit 6 (${label}): chat-first arrival priority failed: ${JSON.stringify(priority)}`);
          }
          matched[label] = {
            windowMs: WINDOW_MS,
            wsCommandArrivalsTotal: syncHost.state.arrivalLog.length,
            wsCommandsByAction: tallyByAction(syncHost.state.arrivalLog),
            httpRequestsTotal: intercept.httpRequests.length,
            wireBytesIn: syncHost.state.wireBytesIn,
            wireBytesOut: syncHost.state.wireBytesOut,
            semaphoreStats: syncHost.readSemaphore.stats(),
            firstAiArrivalMs: firstAi ? round(firstAi.receivedAtMs - navStart) : null,
            firstHeavyDeferredAction: firstHeavy?.action ?? null,
            firstHeavyDeferredArrivalMs: firstHeavy ? round(firstHeavy.receivedAtMs - navStart) : null,
            ...(priority ? { chatFirst: priority } : {}),
          };
        }

        // 6B: Partial draft release on /work, seed Project 1 draft text, then navigate away via real sidebar click (PRs / Scouts)
        syncHost.resetSessions({ emptyWork: true });
        await seedBrowserState(cdp, origin, intercept.jwt, syncHost.wsPort, { workActiveItemId: null, includeSecondProject: true });
        syncHost.clearMetrics();
        receipts.clear();
        const leaveNavStart = performance.now();
        const aiDraftP = receipts.waitForBrowserReceipt((r) => r.action === "ai.getStatus" && r.ok, 15_000, "Audit 6B draft ai.getStatus");
        const heavyAfterLeaveP = syncHost.waitForArrival((e) => isHeavyNonDraftDeferred(e.action), 10_000, "Audit 6B heavy deferred after leaving /work");
        await cdp.send("Page.navigate", { url: `${origin}/work` });
        await aiDraftP;
        const proj1DraftMarker = "Project 1 exclusive draft marker";
        const p1EditorReady = await waitForCondition(cdp, `(() => {
          const root = document.querySelector('[data-work-draft-surface]');
          const el = root && !root.closest('[data-ade-surface-hidden]') ? root.querySelector('[data-chat-composer-text]') : null;
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        })()`, 5_000, 15);
        let project1DraftMarkerLanded = false;
        if (p1EditorReady.ok) {
          await cdpClickElement(cdp, `document.querySelector('[data-work-draft-surface] [data-chat-composer-text]')`);
          await evalJs(cdp, `document.querySelector('[data-work-draft-surface] [data-chat-composer-text]')?.focus()`);
          await cdp.send("Input.insertText", { text: proj1DraftMarker });
          await sleep(60);
          project1DraftMarkerLanded = await evalJs(cdp, `(() => {
            const el = document.querySelector('[data-work-draft-surface] [data-chat-composer-text]');
            const val = el ? (el.value ?? el.textContent ?? '') : '';
            return val.includes(${JSON.stringify(proj1DraftMarker)});
          })()`);
        }
        const heavyBeforeLeave = syncHost.state.arrivalLog.filter((e) => isHeavyNonDraftDeferred(e.action)).map((e) => e.action);
        const leaveAt = performance.now();
        const navBtnExpr = `(() => {
          const btns = [...document.querySelectorAll('button, a')];
          return btns.find((el) => (el.textContent || '').trim() === 'PRs' || el.getAttribute('title') === 'PRs')
            || document.querySelector('.ade-project-sidebar-footer-scouts')
            || btns.find((el) => /Scouts|Bots/i.test(el.getAttribute('title') || el.textContent || ''))
            || null;
        })()`;
        await cdpClickElement(cdp, navBtnExpr);
        const leftWork = await waitForCondition(cdp, `window.location.pathname !== '/work'`, 5_000, 15);
        if (!leftWork.ok) throw new Error("Audit 6B: failed to navigate away from /work via sidebar click");
        const leftPath = await evalJs(cdp, `window.location.pathname`);
        const firstHeavyAfterLeave = await heavyAfterLeaveP;
        const heavyUnblockedAfterLeaveMs = round(firstHeavyAfterLeave.receivedAtMs - leaveAt);

        // 6C: Project switch from Project 1 to Project 2 MUST actually switch binding and show a clean distinct Project 2 editor (no bleed!)
        const expectedBinding2Key = `remote:${FIXTURE_ENV_ID}:${FIXTURE_PROJECT_2_ID}`;
        const proj2TabExpr = `(() => {
          const tabs = [...document.querySelectorAll('[data-project-tab-key], button, a, [role="tab"], [role="button"]')];
          return tabs.find((el) => (el.textContent || '').includes('Second App')) || null;
        })()`;
        const hasProj2Tab = await evalJs(cdp, `Boolean(${proj2TabExpr})`);
        let secondProjectClicked = false;
        if (hasProj2Tab) {
          await cdpClickElement(cdp, proj2TabExpr);
          secondProjectClicked = true;
        }
        const bindingSwitched = secondProjectClicked
          ? await waitForCondition(cdp, `(() => {
              const ws = JSON.parse(localStorage.getItem(${JSON.stringify(`ade-web:workspace:v1:${FIXTURE_USER_ID}`)}) || '{}');
              return ws.activeBindingKey === ${JSON.stringify(expectedBinding2Key)};
            })()`, 5_000, 20)
          : { ok: false };
        const workTabExpr = `(() => {
          const btns = [...document.querySelectorAll('button, a')];
          return btns.find((el) => (el.textContent || '').trim() === 'Work' || el.getAttribute('title') === 'Work') || null;
        })()`;
        const hasWorkBtn = await evalJs(cdp, `Boolean(${workTabExpr})`);
        let workClicked = false;
        if (hasWorkBtn) {
          await cdpClickElement(cdp, workTabExpr);
          workClicked = true;
        }
        const proj2Ready = await waitForCondition(cdp, `(() => {
          const root = document.querySelector('[data-work-draft-surface]');
          return Boolean(root && !root.closest('[data-ade-surface-hidden]') && root.querySelector('[data-chat-composer-text]'));
        })()`, 10_000, 15);
        const proj2Check = await evalJs(cdp, `(() => {
          const ws = JSON.parse(localStorage.getItem(${JSON.stringify(`ade-web:workspace:v1:${FIXTURE_USER_ID}`)}) || '{}');
          const el = document.querySelector('[data-work-draft-surface] [data-chat-composer-text]');
          const val = el ? (el.value ?? el.textContent ?? '') : '';
          return {
            activeBindingKey: ws.activeBindingKey ?? null,
            proj2DraftValue: val,
            project1DraftTextBledIntoProject2: val.includes(${JSON.stringify(proj1DraftMarker)}),
          };
        })()`);
        matched.leave_work_and_project_switch = {
          heavyBeforeLeave,
          leftToPath: leftPath,
          firstHeavyAfterLeaveAction: firstHeavyAfterLeave.action,
          heavyUnblockedAfterLeaveMs,
          totalElapsedFromNavMs: round(firstHeavyAfterLeave.receivedAtMs - leaveNavStart),
          project1DraftMarkerLanded,
          secondProjectClicked,
          bindingSwitchedToProject2: bindingSwitched.ok,
          workClicked,
          activeBindingKey: proj2Check.activeBindingKey,
          project2WorkDraftReady: proj2Ready.ok,
          project1DraftTextBledIntoProject2: proj2Check.project1DraftTextBledIntoProject2,
        };

        // 6D: Board mode omits WorkViewArea — Work->Work project-tab switch MUST NOT prematurely open
        // the boot gate, while leaving /work from Board to /files (which issues no new deferred read)
        // MUST immediately unblock already-queued heavy waiters via TerminalsPage (persistent route owner).
        syncHost.resetSessions({ emptyWork: true });
        await seedBrowserState(cdp, origin, intercept.jwt, syncHost.wsPort, {
          workActiveItemId: null,
          workViewMode: "board",
          includeSecondProject: true,
        });
        syncHost.clearMetrics();
        receipts.clear();
        const boardLeaveNavStart = performance.now();
        const boardHeavyAfterLeaveP = syncHost.waitForArrival(
          (e) => isHeavyNonDraftDeferred(e.action),
          10_000,
          "Audit 6D heavy deferred after leaving Board mode to /files",
        );
        await cdp.send("Page.navigate", { url: `${origin}/work` });
        const boardReady6D = await waitForCondition(cdp, `Boolean(document.querySelector('[data-testid="work-board-surface"]'))`, 10_000, 15);
        await syncHost.waitForHostAction((e) => e.action === "work.listSessions" && e.ok, 10_000, "Audit 6D work.listSessions");
        await sleep(200);
        const workViewAreaOmittedInBoard = await evalJs(cdp, `!document.querySelector('[data-work-draft-surface]')`);
        const boardDeferredBeforeTabSwitch = syncHost.state.arrivalLog
          .filter((e) => isDeferredBootReadAction(e.action))
          .map((e) => e.action);
        // Switch Project 1 (/work, Board) -> Project 2 (/work, Board): Project 1's TerminalsPage goes inactive
        // while staying on /work — gate MUST NOT open prematurely!
        await cdpClickElement(cdp, proj2TabExpr);
        const switchedToProj2OnWork = await waitForCondition(cdp, `(() => {
          const ws = JSON.parse(localStorage.getItem(${JSON.stringify(`ade-web:workspace:v1:${FIXTURE_USER_ID}`)}) || '{}');
          return ws.activeBindingKey === ${JSON.stringify(expectedBinding2Key)} && window.location.pathname === '/work';
        })()`, 5_000, 20);
        await sleep(250);
        const boardHeavyDeferredAfterWorkToWorkTabSwitch = syncHost.state.arrivalLog
          .filter((e) => isHeavyNonDraftDeferred(e.action))
          .map((e) => e.action);
        const boardDraftDeferredAfterWorkToWorkTabSwitch = syncHost.state.arrivalLog
          .filter((e) => isDeferredBootReadAction(e.action) && !isHeavyNonDraftDeferred(e.action))
          .map((e) => e.action);
        const workViewAreaStillOmittedInBoard = await evalJs(cdp, `!document.querySelector('[data-work-draft-surface]')`);
        const boardLeaveAt = performance.now();
        const filesBtnExpr = `(() => {
          const btns = [...document.querySelectorAll('button, a')];
          return btns.find((el) => (el.textContent || '').trim() === 'Files' || el.getAttribute('title') === 'Files') || null;
        })()`;
        await dismissFloatingToastsForButton(cdp, filesBtnExpr);
        await cdpClickElement(cdp, filesBtnExpr);
        const leftBoardToFiles = await waitForCondition(cdp, `window.location.pathname === '/files'`, 5_000, 15);
        const boardLeftPath = await evalJs(cdp, `window.location.pathname`);
        const firstBoardHeavyAfterLeave = await boardHeavyAfterLeaveP;
        const boardLeaveHeavyUnblockedMs = round(firstBoardHeavyAfterLeave.receivedAtMs - boardLeaveAt);
        matched.leave_work_from_board_to_files = {
          boardRendered: boardReady6D.ok,
          workViewAreaOmittedInBoard: Boolean(workViewAreaOmittedInBoard && workViewAreaStillOmittedInBoard),
          deferredBeforeLeave: boardDeferredBeforeTabSwitch,
          workToWorkTabSwitchStayedOnWork: switchedToProj2OnWork.ok,
          heavyDeferredAfterWorkToWorkTabSwitch: boardHeavyDeferredAfterWorkToWorkTabSwitch,
          draftDeferredAfterWorkToWorkTabSwitch: boardDraftDeferredAfterWorkToWorkTabSwitch,
          leftToPath: boardLeftPath,
          leftToFilesOk: leftBoardToFiles.ok,
          firstHeavyAfterLeaveAction: firstBoardHeavyAfterLeave.action,
          heavyUnblockedAfterLeaveMs: boardLeaveHeavyUnblockedMs,
          totalElapsedFromNavMs: round(firstBoardHeavyAfterLeave.receivedAtMs - boardLeaveNavStart),
        };
        report.scenarios.audit_matched_window_traffic = matched;
      }

      /* AUDIT 7: 150 ms WS/API RTT + throttled JS bundle loading (within and past the original 4 s NO_CHAT_MS cap) */
      {
        const slowResults = {};
        for (const [profile, chunkLatencyMs, bytesPerSec] of [
          ["slow_bundle_within_cap", 25, 8_000_000],
          ["very_slow_bundle_past_cap", 150, 1_800_000],
        ]) {
          slowResults[profile] = {};
          for (const [label, cfg] of [
            ["remembered_chat", { route: "/work", workActiveItemId: FIXTURE_EXISTING_CHAT_ID }],
            ["session_link", { route: `/work?sessionId=${FIXTURE_EXISTING_CHAT_ID}`, workActiveItemId: null }],
          ]) {
            staticSrv.throttle.latencyMs = chunkLatencyMs;
            staticSrv.throttle.bytesPerSec = bytesPerSec;
            intercept.setHttpRtt(150);
            syncHost.resetSessions({ emptyWork: false, rttMs: 150 });
            await seedBrowserState(cdp, origin, intercept.jwt, syncHost.wsPort, { workActiveItemId: cfg.workActiveItemId });
            syncHost.clearMetrics();
            receipts.clear();
            const navStart = performance.now();
            const aiRxP = receipts.waitForBrowserReceipt((r) => r.action === "ai.getStatus" && r.ok, 25_000, `Audit 7 ${profile}/${label} browser ai.getStatus`);
            const histRxP = receipts.waitForBrowserReceipt((r) => (r.action === "chat.openBundle" || r.action === "chat.getChatEventHistory") && r.ok, 25_000, `Audit 7 ${profile}/${label} browser history`);
            await cdp.send("Page.navigate", { url: `${origin}${cfg.route}` });
            await Promise.all([aiRxP, histRxP]);
            const result = evaluateChatFirstArrival(syncHost.state.arrivalLog, syncHost.state.commandLog, navStart, receipts);
            if (profile === "slow_bundle_within_cap" && !result.chatFirstPreserved) {
              throw new Error(`Audit 7 ${profile}/${label}: chat-first arrival failed: ${JSON.stringify(result)}`);
            }
            slowResults[profile][label] = result;
          }
        }
        staticSrv.throttle.latencyMs = 0;
        staticSrv.throttle.bytesPerSec = 0;
        intercept.setHttpRtt(HTTP_RTT_MS);
        report.scenarios.audit_slow_bundle_150rtt_chat_first = slowResults;
      }

      /* AUDIT 8: Board keyboard New (Mod+Shift+N) vs toolbar + automatic CLI fallback non-hijack */
      {
        // 8A: Board keyboard New (Cmd+Shift+O on macOS web / Ctrl+Shift+O elsewhere; web remaps Mod+Shift+N)
        syncHost.resetSessions({ emptyWork: false });
        await seedBrowserState(cdp, origin, intercept.jwt, syncHost.wsPort, {
          workActiveItemId: FIXTURE_EXISTING_CHAT_ID,
          workViewMode: "board",
        });
        syncHost.clearMetrics();
        receipts.clear();
        await cdp.send("Page.navigate", { url: `${origin}/work` });
        const boardVisible = await waitForCondition(cdp, `Boolean(document.querySelector('[data-testid="work-board-surface"]'))`, 15_000, 15);
        if (!boardVisible.ok) throw new Error("Audit 8A: Work board surface did not render");
        await sleep(250);
        const modMask = process.platform === "darwin" ? 4 | 8 : 2 | 8; // Meta+Shift on macOS, Ctrl+Shift elsewhere
        const t0 = performance.now();
        await cdp.send("Input.dispatchKeyEvent", {
          type: "keyDown",
          key: "O",
          code: "KeyO",
          modifiers: modMask,
          windowsVirtualKeyCode: 79,
          nativeVirtualKeyCode: 79,
        });
        await cdp.send("Input.dispatchKeyEvent", {
          type: "keyUp",
          key: "O",
          code: "KeyO",
          modifiers: modMask,
          windowsVirtualKeyCode: 79,
          nativeVirtualKeyCode: 79,
        });
        const boardKeyReady = await waitForCondition(cdp, `(() => {
          if (document.querySelector('[data-testid="work-board-surface"]')) return false;
          const draft = document.querySelector('[data-work-draft-surface]');
          const visible = draft && !draft.closest('[data-ade-surface-hidden]');
          const input = visible ? draft.querySelector('[data-chat-composer-text]') : null;
          const focused = Boolean(input && (document.activeElement === input || input.contains(document.activeElement)));
          const text = draft ? (draft.textContent || '') : '';
          return Boolean(visible && input && focused && !text.includes('Loading models') && /Claude|Sonnet|Opus|GPT/i.test(text));
        })()`, 4_000, 15);
        const boardKeyElapsedMs = round(performance.now() - t0);

        // 8B: Automatic CLI fallback on DAEX Cloud Claude draft must NOT hijack remembered chat S or preempt boot priority
        syncHost.resetSessions({ emptyWork: false });
        await seedBrowserState(cdp, origin, intercept.jwt, syncHost.wsPort, {
          workActiveItemId: FIXTURE_EXISTING_CHAT_ID,
          draftCloudTarget: { provider: "ade", laneId: null, sizeId: null },
        });
        syncHost.clearMetrics();
        receipts.clear();
        for (const action of ["work.listSessions", "chat.listSessions"]) {
          syncHost.state.extraDelayByAction.set(action, 1500);
        }
        const navStart8B = performance.now();
        const ai8BP = receipts.waitForBrowserReceipt((r) => r.action === "ai.getStatus" && r.ok, 15_000, "Audit 8B browser ai.getStatus");
        const hist8BP = receipts.waitForBrowserReceipt((r) => (r.action === "chat.openBundle" || r.action === "chat.getChatEventHistory") && r.ok, 6_000, "Audit 8B browser history");
        await cdp.send("Page.navigate", { url: `${origin}/work` });
        const [rememberedRestored8B, ai8BRes, hist8BRes] = await Promise.allSettled([
          waitForCondition(cdp, `(() => {
            const draft = document.querySelector('[data-work-draft-surface]');
            const parked = !draft || Boolean(draft.closest('[data-ade-surface-hidden]'));
            return parked && (document.body.textContent || '').includes('Summarize the project');
          })()`, 6_000, 15),
          ai8BP,
          hist8BP,
        ]);
        if (ai8BRes.status === "rejected") throw ai8BRes.reason;
        if (hist8BRes.status === "rejected" && ASSERT_FIXES) throw hist8BRes.reason;
        const hist8BTimedOut = hist8BRes.status === "rejected";
        const restoredOk8B = rememberedRestored8B.status === "fulfilled" && rememberedRestored8B.value.ok;
        const priority8B = evaluateChatFirstArrival(syncHost.state.arrivalLog, syncHost.state.commandLog, navStart8B, receipts);
        const autoFallbackState8B = await evalJs(cdp, `(() => {
          const stored = JSON.parse(localStorage.getItem('ade.workViewState.v1') || '{}');
          const view = Object.values(stored.workViewByProject || {})[0] || {};
          return {
            storedDraftKind: view.draftKind ?? null,
            storedActiveItemId: view.activeItemId ?? null,
            storedSelectedItemId: view.selectedItemId ?? null,
          };
        })()`);
        const automaticCliFallbackExecuted = autoFallbackState8B.storedDraftKind === "cli";

        report.scenarios.audit_board_keyboard_new_and_auto_cli_fallback = {
          board_keyboard_new: {
            boardRenderedFirst: boardVisible.ok,
            exitedBoardAndFocusedDraftWithModels: boardKeyReady.ok,
            elapsedMs: boardKeyElapsedMs,
          },
          automatic_cli_fallback_remembered_chat: {
            automaticCliFallbackExecuted,
            status: automaticCliFallbackExecuted ? "exercised" : "unverified",
            storedDraftKind: autoFallbackState8B.storedDraftKind,
            storedActiveItemId: autoFallbackState8B.storedActiveItemId,
            storedSelectedItemId: autoFallbackState8B.storedSelectedItemId,
            rememberedChatRestored: restoredOk8B,
            historyTimedOutBecauseHijacked: hist8BTimedOut,
            ...priority8B,
          },
        };
      }

      if (ASSERT_FIXES) {
        const a1 = report.scenarios.audit_work_empty_project_typing_and_send;
        if (a1.heavyDeferredArrivedBeforeDraftReady.length > 0) {
          throw new Error(`--assert-fixes Audit 1: heavy deferred reads arrived before draft ready: ${JSON.stringify(a1.heavyDeferredArrivedBeforeDraftReady)}`);
        }
        const a4b = report.scenarios.audit_work_pending_session_link_boot_priority.delayed_deep_link_superseded_by_typing;
        if (
          !a4b.stayedOnDraft
          || !a4b.exactTextRetained
          || !a4b.urlSessionParamCleared
          || a4b.existingTranscriptVisible
          || !a4b.stayedInPage
          || !a4b.reopenSameSessionSameAnchorOk
          || !a4b.intermediateNewDraftShown
          || !a4b.reopenSameSessionDifferentAnchorOk
          || !a4b.distinctEventRowsReached
        ) {
          throw new Error(`--assert-fixes Audit 4B failed: ${JSON.stringify(a4b)}`);
        }
        const a4c = report.scenarios.audit_work_pending_session_link_boot_priority.non_prompt_model_search_does_not_supersede_link;
        if (!a4c.typedInModelSearch || !a4c.modelSearchTypedBeforeHydration || !a4c.linkedChatOpenedDespiteModelSearch) {
          throw new Error(`--assert-fixes Audit 4C failed: ${JSON.stringify(a4c)}`);
        }
        const a5 = report.scenarios.audit_deliberate_new_during_slow_history;
        if (
          !a5.hostDispatchedAfterClick
          || !a5.visibleFocusedDraftWithModels
          || !a5.slashMenuApplied
          || !a5.historyStillPendingAtDraftReady
          || a5.heavyDeferredArrivedWhileHistoryPending.length > 0
        ) {
          throw new Error(`--assert-fixes Audit 5 failed: ${JSON.stringify(a5)}`);
        }
        const a6b = report.scenarios.audit_matched_window_traffic.leave_work_and_project_switch;
        if (
          a6b.heavyBeforeLeave.length > 0
          || a6b.totalElapsedFromNavMs >= 3500
          || !a6b.project1DraftMarkerLanded
          || !a6b.secondProjectClicked
          || !a6b.bindingSwitchedToProject2
          || !a6b.workClicked
          || !a6b.project2WorkDraftReady
          || a6b.project1DraftTextBledIntoProject2
        ) {
          throw new Error(`--assert-fixes Audit 6B/6C failed: ${JSON.stringify(a6b)}`);
        }
        const a6d = report.scenarios.audit_matched_window_traffic.leave_work_from_board_to_files;
        if (
          !a6d.boardRendered
          || !a6d.workViewAreaOmittedInBoard
          || a6d.deferredBeforeLeave.length > 0
          || !a6d.workToWorkTabSwitchStayedOnWork
          || a6d.heavyDeferredAfterWorkToWorkTabSwitch.length > 0
          || !a6d.leftToFilesOk
          || a6d.heavyUnblockedAfterLeaveMs >= 1500
          || a6d.totalElapsedFromNavMs >= 3500
        ) {
          throw new Error(`--assert-fixes Audit 6D (Board leave to /files) failed: ${JSON.stringify(a6d)}`);
        }
        const a8 = report.scenarios.audit_board_keyboard_new_and_auto_cli_fallback;
        if (
          !a8.board_keyboard_new.exitedBoardAndFocusedDraftWithModels
          || !a8.automatic_cli_fallback_remembered_chat.automaticCliFallbackExecuted
          || !a8.automatic_cli_fallback_remembered_chat.rememberedChatRestored
          || !a8.automatic_cli_fallback_remembered_chat.chatFirstPreserved
        ) {
          throw new Error(`--assert-fixes Audit 8 failed: ${JSON.stringify(a8)}`);
        }
      }

      console.log(JSON.stringify(report, null, 2));
      return;
    }

    /* SCENARIO 1: Cold Open directly onto Work New Thread (`/work`, n = SAMPLES) */
    {
      const coldBootToComposer = [];
      const coldBootToBrowserReceipt = [];
      const coldBootToAppliedReady = [];
      const coldBootToSlashMenuReady = [];
      const composerToBrowserReceipt = [];
      const composerToAppliedReady = [];
      const firstHeavyArrivals = [];
      let timeouts = 0;
      let lanesAvailableCount = 0;
      let sessionsAvailableCount = 0;
      let slashMenuVerifiedCount = 0;
      let firstRunReadinessSnapshot = null;

      for (let i = 0; i < SAMPLES; i += 1) {
        syncHost.resetSessions({ emptyWork: true });
        await seedBrowserState(cdp, origin, intercept.jwt, syncHost.wsPort, { workActiveItemId: null });
        syncHost.clearMetrics();
        receipts.clear();
        intercept.clearHttpRequests();
        const navStart = performance.now();
        const aiRxP = receipts.waitForBrowserReceipt((r) => r.action === "ai.getStatus" && r.ok, 20_000, `Scenario 1 sample ${i} browser ai.getStatus`);
        const catalogRxP = receipts.waitForBrowserReceipt((r) => r.action === "chat.modelCatalog" && r.ok, 20_000, `Scenario 1 sample ${i} browser chat.modelCatalog`);
        const slashRxP = receipts.waitForBrowserReceipt((r) => r.action === "chat.getSlashCommands" && r.ok, 20_000, `Scenario 1 sample ${i} browser chat.getSlashCommands`);
        await cdp.send("Page.navigate", { url: `${origin}/work` });

        try {
          const mounted = await waitForCondition(cdp, `(() => {
            const root = document.querySelector('[data-work-draft-surface]');
            return Boolean(root && !root.closest('[data-ade-surface-hidden]') && root.querySelector('[data-chat-composer-text]'));
          })()`, 20_000, 15);
          if (!mounted.ok) throw new Error(`Scenario 1 sample ${i}: draft composer did not mount`);
          const composerMountedAt = performance.now();

          const [aiRx, catalogRx, slashRx] = await Promise.all([aiRxP, catalogRxP, slashRxP]);
          const browserReceiptAt = Math.max(aiRx.browserReceivedAtMs, catalogRx.browserReceivedAtMs, slashRx.browserReceivedAtMs);

          const usable = await waitForCondition(cdp, `(() => {
            const root = document.querySelector('[data-work-draft-surface]');
            if (!root || root.closest('[data-ade-surface-hidden]')) return false;
            const input = root.querySelector('[data-chat-composer-text]');
            if (!input) return false;
            const focused = document.activeElement === input || input.contains(document.activeElement);
            const modelBtn = [...root.querySelectorAll('button')].some((b) => /Claude|Sonnet|Opus|GPT|Codex/i.test(b.textContent || '') && !/Loading models/i.test(b.textContent || ''));
            return focused && modelBtn && !(root.textContent || "").includes("Loading models");
          })()`, 20_000, 15);
          if (!usable.ok) throw new Error(`Scenario 1 sample ${i}: draft composer did not reach focused visible model state`);
          const appliedReadyAt = Math.max(performance.now(), browserReceiptAt);

          // Snapshot counts & heavy-read check AT readiness BEFORE any extra slash-menu interaction
          const lanesOk = syncHost.state.commandLog.some((e) => e.action === "lanes.list" && e.ok);
          const sessionsOk = syncHost.state.commandLog.some((e) => e.action === "work.listSessions" && e.ok);
          if (!lanesOk || !sessionsOk) {
            throw new Error(`Scenario 1 sample ${i}: missing core reads at readiness (lanes=${lanesOk}, sessions=${sessionsOk})`);
          }
          lanesAvailableCount += 1;
          sessionsAvailableCount += 1;
          const heavyAtReady = syncHost.state.arrivalLog.find((e) => isHeavyNonDraftDeferred(e.action));
          if (heavyAtReady) firstHeavyArrivals.push(heavyAtReady.action);

          if (i === 0) {
            firstRunReadinessSnapshot = {
              elapsedAtBrowserReceiptMs: round(browserReceiptAt - navStart),
              elapsedAtAppliedReadyMs: round(appliedReadyAt - navStart),
              wsCommandArrivalsThroughReadiness: syncHost.state.arrivalLog.length,
              wsCommandsByActionThroughReadiness: tallyByAction(syncHost.state.arrivalLog),
              httpRequestsThroughReadiness: intercept.httpRequests.length,
              semaphoreStats: syncHost.readSemaphore.stats(),
            };
          }

          // Verify composer-scoped /review slash command menu item on EVERY sample (measured separately AFTER snapshotting counts)
          await evalJs(cdp, `document.querySelector('[data-work-draft-surface] [data-chat-composer-text]')?.focus()`);
          await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "/", code: "Slash", text: "/", unmodifiedText: "/", windowsVirtualKeyCode: 191, nativeVirtualKeyCode: 191 });
          await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "/", code: "Slash", windowsVirtualKeyCode: 191, nativeVirtualKeyCode: 191 });
          const slashMenuOk = await waitForCondition(cdp, `(() => {
            return [...document.querySelectorAll('[data-menu-index]')].some((el) => (el.textContent || '').includes('/review'));
          })()`, 5_000, 15);
          if (!slashMenuOk.ok) {
            const dbg = await evalJs(cdp, `(() => {
              const items = [...document.querySelectorAll('[data-menu-index]')].map((el) => (el.textContent || '').slice(0, 60));
              const el = document.querySelector('[data-work-draft-surface] [data-chat-composer-text]');
              return { menuCount: items.length, items: items.slice(0, 5), inputVal: el ? (el.value ?? el.textContent ?? '') : null, hasBodyReview: (document.body.textContent || '').includes('/review') };
            })()`);
            throw new Error(`Scenario 1 sample ${i}: /review slash command did not render in composer: ${JSON.stringify(dbg)}`);
          }
          const slashMenuReadyAt = performance.now();
          slashMenuVerifiedCount += 1;

          coldBootToComposer.push(composerMountedAt - navStart);
          coldBootToBrowserReceipt.push(browserReceiptAt - navStart);
          coldBootToAppliedReady.push(appliedReadyAt - navStart);
          coldBootToSlashMenuReady.push(slashMenuReadyAt - navStart);
          composerToBrowserReceipt.push(browserReceiptAt - composerMountedAt);
          composerToAppliedReady.push(appliedReadyAt - composerMountedAt);
        } catch (err) {
          timeouts += 1;
          throw err;
        }
      }
      report.scenarios.work_cold_open_new_thread = {
        attemptedSamples: SAMPLES,
        passedSamples: coldBootToAppliedReady.length,
        failedSamples: SAMPLES - coldBootToAppliedReady.length,
        timeouts,
        lanesAvailableSamples: lanesAvailableCount,
        sessionsAvailableSamples: sessionsAvailableCount,
        slashMenuVerifiedSamples: slashMenuVerifiedCount,
        heavyDeferredArrivedBeforeDraftReadySamples: firstHeavyArrivals.length,
        bootToComposerMountedMs: summarize(coldBootToComposer),
        bootToBrowserReceiptMs: summarize(coldBootToBrowserReceipt),
        bootToAppliedReadyMs: summarize(coldBootToAppliedReady),
        bootToSlashMenuReadyMs: summarize(coldBootToSlashMenuReady),
        composerVisibleToBrowserReceiptMs: summarize(composerToBrowserReceipt),
        composerVisibleToAppliedReadyMs: summarize(composerToAppliedReady),
        firstRunReadinessSnapshot,
      };
    }

    /* SCENARIO 2 & 3: Remembered-session restore (strict arrival order) + Isolated "+ New" clicks + First Send */
    {
      syncHost.resetSessions({ emptyWork: false });
      await seedBrowserState(cdp, origin, intercept.jwt, syncHost.wsPort, { workActiveItemId: FIXTURE_EXISTING_CHAT_ID });
      syncHost.clearMetrics();
      receipts.clear();
      const navStart = performance.now();
      const aiRxP = receipts.waitForBrowserReceipt((r) => r.action === "ai.getStatus" && r.ok, 15_000, "Scenario 2 browser ai.getStatus");
      const catalogRxP = receipts.waitForBrowserReceipt((r) => r.action === "chat.modelCatalog" && r.ok, 15_000, "Scenario 2 browser chat.modelCatalog");
      const slashRxP = receipts.waitForBrowserReceipt((r) => r.action === "chat.getSlashCommands" && r.ok, 15_000, "Scenario 2 browser chat.getSlashCommands");
      await cdp.send("Page.navigate", { url: `${origin}/work` });

      const existingLoaded = await waitForCondition(cdp, `(() => {
        const draft = document.querySelector('[data-work-draft-surface]');
        const parked = !draft || Boolean(draft.closest('[data-ade-surface-hidden]'));
        return parked && (document.body.textContent || '').includes('Summarize the project');
      })()`, 15_000, 15);
      if (!existingLoaded.ok) throw new Error("Scenario 2: remembered chat did not open");

      // Wait for boot deferred reads to settle BEFORE isolating +New clicks
      await Promise.all([aiRxP, catalogRxP, slashRxP]);
      const chatFirstReport = evaluateChatFirstArrival(syncHost.state.arrivalLog, syncHost.state.commandLog, navStart, receipts);
      if (!chatFirstReport.chatFirstPreserved) {
        throw new Error(`Scenario 2: chat-first arrival priority failed: ${JSON.stringify(chatFirstReport)}`);
      }
      await sleep(300);
      await evalJs(cdp, `(() => {
        for (const toast of document.querySelectorAll('[role="status"][data-ade-floats-over-browser]')) {
          const close = toast.querySelector('button[aria-label*="Close"], button[aria-label*="Dismiss"], button');
          if (close) close.click();
        }
      })()`);
      await waitForCondition(cdp, `(() => {
        const btn = document.querySelector('button[aria-label="Start a new chat"], [data-tour="work.newSession"]');
        if (!btn) return false;
        const r = btn.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return Boolean(hit && (hit === btn || btn.contains(hit)));
      })()`, 8_000, 50);

      const clickSamples = [];
      let coldWorkCounts = null;
      let warmWorkCounts = null;
      for (let i = 0; i < SAMPLES + 1; i += 1) {
        if (i > 0) {
          await cdpClickElement(cdp, `document.querySelector('[data-session-row][data-session-id="chat-existing-1"] [data-session-row-action]') || [...document.querySelectorAll('[data-session-row-action]')].find((b) => /Existing fixture chat/i.test(b.textContent || '')) || null`);
          const backOnChat = await waitForCondition(cdp, `(() => {
            const draft = document.querySelector('[data-work-draft-surface]');
            const parked = !draft || Boolean(draft.closest('[data-ade-surface-hidden]'));
            return parked && (document.body.textContent || '').includes('Summarize the project');
          })()`, 10_000, 15);
          if (!backOnChat.ok) throw new Error(`Scenario 2 sample ${i}: failed to return to existing chat`);
        }
        await sleep(120);
        syncHost.clearMetrics();
        intercept.clearHttpRequests();
        const t0 = performance.now();
        await cdpClickElement(cdp, `document.querySelector('button[aria-label="Start a new chat"], [data-tour="work.newSession"]')`);
        const ready = await waitForCondition(cdp, `(() => {
          const draft = document.querySelector('[data-work-draft-surface]');
          const visible = draft && !draft.closest('[data-ade-surface-hidden]');
          const input = visible ? draft.querySelector('[data-chat-composer-text]') : null;
          const focused = Boolean(input && (document.activeElement === input || input.contains(document.activeElement)));
          const text = draft ? (draft.textContent || '') : '';
          return Boolean(visible && input && focused && !text.includes('Loading models') && /Claude|Sonnet|Opus|GPT/i.test(text));
        })()`, 10_000, 10);
        if (!ready.ok) throw new Error(`Scenario 2 sample ${i}: "+ New" click did not reach focused usable draft`);
        clickSamples.push(performance.now() - t0);
        await sleep(100);
        const counts = { commandsTotal: syncHost.state.arrivalLog.length, commandsByAction: tallyByAction(syncHost.state.arrivalLog), httpRequests: intercept.httpRequests.length };
        if (i === 0) coldWorkCounts = counts;
        else if (i === 1) warmWorkCounts = counts;
      }

      report.scenarios.work_click_new_from_chat = {
        ...chatFirstReport,
        attemptedSamples: SAMPLES + 1,
        passedSamples: clickSamples.length,
        failedSamples: SAMPLES + 1 - clickSamples.length,
        timeouts: 0,
        coldFirstClickMs: round(clickSamples[0]),
        warmClickToFocusedUsableMs: summarize(clickSamples.slice(1)),
        coldWorkCounts,
        warmWorkCounts,
      };

      /* SCENARIO 3: Work First Send on existing lane (n = SAMPLES) */
      const sendAcceptMs = [];
      const sendRowMs = [];
      const sendReplyMs = [];
      let firstSampleWorkCounts = null;
      for (let i = 0; i < SAMPLES; i += 1) {
        if (i > 0) {
          await cdpClickElement(cdp, `document.querySelector('button[aria-label="Start a new chat"], [data-tour="work.newSession"]')`);
          const backToDraft = await waitForCondition(cdp, `(() => {
            const draft = document.querySelector('[data-work-draft-surface]');
            const visible = draft && !draft.closest('[data-ade-surface-hidden]');
            const input = visible ? draft.querySelector('[data-chat-composer-text]') : null;
            return Boolean(visible && input && (document.activeElement === input || input.contains(document.activeElement)));
          })()`, 10_000, 10);
          if (!backToDraft.ok) throw new Error(`Scenario 3 sample ${i}: failed to reopen draft`);
        }
        const promptText = `Benchmark work prompt ${i + 1}`;
        await evalJs(cdp, `document.querySelector('[data-work-draft-surface] [data-chat-composer-text]')?.focus()`);
        await cdp.send("Input.insertText", { text: promptText });
        await sleep(60);
        syncHost.clearMetrics();
        receipts.clear();
        intercept.clearHttpRequests();

        const t0 = performance.now();
        const sendRxP = receipts.waitForBrowserReceipt((r) => r.action === "chat.send" && r.ok, 15_000, `Scenario 3 sample ${i} browser chat.send`);
        const acceptPromise = syncHost.waitForHostAction((e) => e.action === "chat.send" && e.ok, 15_000, `Scenario 3 sample ${i} host chat.send`);
        await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
        await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });

        const [accepted] = await Promise.all([acceptPromise, sendRxP]);
        sendAcceptMs.push(accepted.executedAtMs - t0);

        const committed = await waitForCondition(cdp, committedWorkRowExpr(promptText), 15_000, 15);
        if (!committed.ok) throw new Error(`Scenario 3 sample ${i}: committed transcript row did not appear`);
        sendRowMs.push(performance.now() - t0);

        const reply = await waitForCondition(cdp, `(() => {
          const lists = [...document.querySelectorAll('[data-chat-message-list-root]')].filter((el) => !el.closest('[data-ade-surface-hidden]'));
          return lists.some((list) => [...list.querySelectorAll('[data-chat-row-key]')].some((row) => (row.textContent || '').includes('Acknowledged.')));
        })()`, 15_000, 15);
        if (!reply.ok) throw new Error(`Scenario 3 sample ${i}: provider reply did not appear`);
        sendReplyMs.push(performance.now() - t0);

        if (i === 0) {
          await sleep(120);
          firstSampleWorkCounts = {
            commandsTotal: syncHost.state.arrivalLog.length,
            commandsByAction: tallyByAction(syncHost.state.arrivalLog),
            httpRequests: intercept.httpRequests.length,
            subscribes: syncHost.state.subscribeLog.length,
          };
        }
      }

      report.scenarios.work_first_send_existing_lane = {
        attemptedSamples: SAMPLES,
        passedSamples: sendAcceptMs.length,
        failedSamples: SAMPLES - sendAcceptMs.length,
        timeouts: 0,
        enterToHostAcceptedMs: summarize(sendAcceptMs),
        enterToCommittedRowMs: summarize(sendRowMs),
        enterToFirstProviderReplyMs: summarize(sendReplyMs),
        firstSampleWorkCounts,
      };
    }

    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (receipts) receipts.clear();
    if (cdp) cdp.close();
    if (process.platform === "win32" && proc.exitCode === null && proc.signalCode === null) {
      spawnSync("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    }
    try { proc.kill("SIGTERM"); } catch {}
    await Promise.race([new Promise((r) => proc.once("exit", r)), sleep(2_000)]);
    try { proc.kill("SIGKILL"); } catch {}
    await syncHost.close().catch(() => {});
    await new Promise((r) => staticSrv.server.close(r));
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
}

runBench().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
