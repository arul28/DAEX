#!/usr/bin/env node
/**
 * Repeatable end-to-end Work New Thread boot benchmark for hosted DAEX Web.
 *
 * Drives the real built `apps/desktop/dist/web-client` bundle in headless Chrome
 * over CDP against a local static server + synthetic local WebSocket sync host
 * + local HTTPS interception (zero external network, zero real credentials).
 *
 * Scenarios measured (default 10 samples at 100 ms WS RTT):
 *   1. work_cold_open_new_thread:
 *      Cold load `/work` directly onto New Thread -> time to focused usable
 *      composer with real models/auth ready (no "Loading models…") and work counts.
 *   2. work_click_new_from_chat:
 *      Cold load `/work` with a remembered session -> verify chat-first boot
 *      priority (`chat.openBundle` before `ai.getStatus`), then real mouse clicks
 *      on "+ New" (1 cold + N warm clicks).
 *   3. work_first_send_existing_lane:
 *      From the focused Work New Thread draft, type prompt and press Enter ->
 *      time to host accepting `chat.send`, real committed `[data-chat-row-key]`
 *      transcript row outside composer/optimistic UI, and first provider reply.
 *
 * Audit mode (`--audit`) additionally verifies:
 *   - Empty project cold open: immediate typing retained across hydration + send.
 *   - Populated project remembered-session restore + n=5 cold "+ New" clicks + send.
 *   - Early typing during delayed session restoration + return-to-New check.
 *   - Deep link `/work?sessionId=...` with no remembered chat preserves chat-first boot priority.
 *
 * Usage:
 *   npm --prefix apps/desktop run build:webclient
 *   node scripts/perf/web/web-work-new-thread.bench.mjs [--dist <dir>] [--rtt 100] [--samples 10] [--audit]
 */
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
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
const AUDIT_MODE = argv.includes("--audit");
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
const FIXTURE_LANE_ID = "lane-primary-1";
const FIXTURE_EXISTING_CHAT_ID = "chat-existing-1";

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
  const scratchParent = fs.existsSync("/Volumes/Dev") ? "/Volumes/Dev/scratch" : os.tmpdir();
  fs.mkdirSync(scratchParent, { recursive: true });
  return fs.mkdtempSync(path.join(scratchParent, "web-work-new-thread-bench-"));
}

function makeSyntheticJwt(sub, email, expSec) {
  const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  return `${b64u({ alg: "RS256", typ: "JWT" })}.${b64u({ sub, email, name: "Fixture User", exp: expSec })}.fixture_sig`;
}

async function startStaticServer() {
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
    const staticCandidate = path.join(DIST_DIR, pathname.replace(/^\/+/, ""));
    if (pathname !== "/" && fs.existsSync(staticCandidate) && fs.statSync(staticCandidate).isFile()) {
      const ext = path.extname(staticCandidate);
      res.writeHead(200, { "content-type": MIME[ext] || "application/octet-stream", "cache-control": "no-store" });
      fs.createReadStream(staticCandidate).pipe(res);
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
    fs.createReadStream(path.join(DIST_DIR, "index.html")).pipe(res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: server.address().port };
}

async function startSyntheticSyncHost({ rttMs }) {
  const nowIso = () => new Date().toISOString();
  const baseCreatedAt = new Date(Date.now() - 3600_000).toISOString();

  const state = {
    commandLog: [],
    subscribeLog: [],
    wireBytesOut: 0,
    wireBytesIn: 0,
    workSessions: new Map(),
    workEvents: new Map(),
    waiters: [],
    extraDelayByAction: new Map(),
  };

  function resetSessions({ emptyWork = false } = {}) {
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
    state.commandLog.length = 0;
    state.subscribeLog.length = 0;
    state.wireBytesOut = 0;
    state.wireBytesIn = 0;
  }

  function waitForHostAction(predicate, timeoutMs = 15_000, label = "host action") {
    const existing = state.commandLog.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        state.waiters = state.waiters.filter((w) => w.timer !== timer);
        reject(new Error(`Timeout waiting for ${label}`));
      }, timeoutMs);
      state.waiters.push({ predicate, resolve: (e) => { clearTimeout(timer); resolve(e); }, timer });
    });
  }

  function recordCommand(entry) {
    state.commandLog.push(entry);
    for (const w of [...state.waiters]) {
      if (w.predicate(entry)) {
        state.waiters = state.waiters.filter((x) => x !== w);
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

  const HOST_WORK_DELAY_MS = {
    "lanes.list": 15,
    "work.listSessions": 20,
    "ai.getStatus": 35,
    "chat.modelCatalog": 40,
    "chat.getLaunchDefaults": 15,
    "chat.getSlashCommands": 20,
    "chat.listSessions": 25,
    "chat.create": 20,
    "chat.send": 15,
  };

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

  function scheduleProviderTurnEvent(ws, sessionId) {
    setTimeout(() => {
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
      sendEnvelope(ws, { type: "chat_event", projectId: FIXTURE_PROJECT_ID, payload: assistantEvent });
      sendEnvelope(ws, { type: "chat_event", projectId: FIXTURE_PROJECT_ID, payload: doneEvent });
    }, PROVIDER_COLD_MS);
  }

  async function executeCommand(ws, action, args) {
    const hostDelay = (HOST_WORK_DELAY_MS[action] ?? 15) + (state.extraDelayByAction.get(action) ?? 0);
    if (hostDelay > 0) await sleep(hostDelay);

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
        sendEnvelope(ws, { type: "chat_event", projectId: FIXTURE_PROJECT_ID, payload: userEvent });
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
        return { url: "https://github.com/fixture-org/fixture-app.git", owner: "fixture-org", repo: "fixture-app" };
      case "git.getOpenPrForBranch":
        return null;
      case "git.status":
        return { branch: "main", dirty: false, ahead: 0, behind: 0, files: [] };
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

      const halfRtt = rttMs / 2;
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
          payload: { projects: projectsList, activeProjectId: FIXTURE_PROJECT_ID },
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
        const receivedAtMs = performance.now();
        try {
          const result = await executeCommand(ws, action, args ?? {});
          const completedAtMs = performance.now();
          recordCommand({ action, commandId, args: args ?? {}, receivedAtMs, completedAtMs, ok: true });
          if (halfRtt > 0) await sleep(halfRtt);
          sendEnvelope(ws, {
            type: "command_result",
            requestId: env.requestId,
            projectId: env.projectId ?? FIXTURE_PROJECT_ID,
            payload: { commandId, ok: true, result },
          });
        } catch (error) {
          const completedAtMs = performance.now();
          recordCommand({ action, commandId, args: args ?? {}, receivedAtMs, completedAtMs, ok: false });
          if (halfRtt > 0) await sleep(halfRtt);
          sendEnvelope(ws, {
            type: "command_result",
            requestId: env.requestId,
            projectId: env.projectId ?? FIXTURE_PROJECT_ID,
            payload: { commandId, ok: false, error: error instanceof Error ? error.message : String(error) },
          });
        }
      }
    });
  });

  return { wss, wsPort, state, clearMetrics, resetSessions, waitForHostAction, close: () => new Promise((r) => wss.close(r)) };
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
    if (!set) { set = new Set(); this.listeners.set(method, set); }
    set.add(fn);
    return () => set.delete(fn);
  }
  close() { try { this.ws.close(); } catch {} }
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

async function setupInterception(cdp, localPort, httpRttMs) {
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
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "https://*" }] });

  const fulfillJson = async (requestId, status, body, delayMs = 0) => {
    if (delayMs > 0) await sleep(delayMs);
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
    try { await cdp.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }); } catch {}
  });

  return { jwt, httpRequests, clearHttpRequests: () => { httpRequests.length = 0; } };
}

async function evalJs(cdp, expression) {
  const res = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (res.exceptionDetails) {
    throw new Error(`Eval error: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description || ""}`);
  }
  return res.result?.value;
}

async function waitForCondition(cdp, expr, timeoutMs = 20_000, pollMs = 15) {
  const start = performance.now();
  while (performance.now() - start < timeoutMs) {
    try {
      const value = await evalJs(cdp, expr);
      if (value) return { ok: true, elapsedMs: performance.now() - start, value };
    } catch {}
    await sleep(pollMs);
  }
  return { ok: false, elapsedMs: performance.now() - start, value: null };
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

async function seedBrowserState(cdp, origin, jwt, wsPort, { workActiveItemId = null }) {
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
            projects: [{
              id: ${JSON.stringify(FIXTURE_PROJECT_ID)},
              displayName: "Fixture App",
              rootPath: ${JSON.stringify(FIXTURE_PROJECT_ROOT)},
              defaultBaseRef: "main",
              repoOwner: "fixture-org",
              repoName: "fixture-app",
              isOpen: true,
              isAvailable: true,
              laneCount: 2,
              lastOpenedAt: ${JSON.stringify(new Date().toISOString())},
            }],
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
          openBindings: [${JSON.stringify(binding)}],
          activeBindingKey: ${JSON.stringify(bindingKey)},
          activeSurface: "project",
          selectedHubTargetId: ${JSON.stringify(FIXTURE_ENV_ID)},
          selectedChatsTargetId: ${JSON.stringify(FIXTURE_ENV_ID)},
        }),
      );
      if (${JSON.stringify(workActiveItemId)} !== null) {
        localStorage.setItem("ade.workViewState.v1", JSON.stringify({
          workViewByProject: {
            [${JSON.stringify(bindingKey)}]: {
              openItemIds: [${JSON.stringify(workActiveItemId)}],
              activeItemId: ${JSON.stringify(workActiveItemId)},
              selectedItemId: ${JSON.stringify(workActiveItemId)},
              draftKind: "chat",
              draftLaneId: ${JSON.stringify(FIXTURE_LANE_ID)},
              laneFilter: "all",
            },
          },
          laneWorkViewByScope: {},
        }));
      }
      return true;
    })()
  `);
}

function tallyCommands(commandLog) {
  const counts = {};
  for (const e of commandLog) counts[e.action] = (counts[e.action] ?? 0) + 1;
  return counts;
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

  try {
    cdp = await connectToChrome(proc);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Network.enable");
    const intercept = await setupInterception(cdp, staticSrv.port, HTTP_RTT_MS);

    const report = {
      config: { rttMs: RTT_MS, httpRttMs: HTTP_RTT_MS, providerColdMs: PROVIDER_COLD_MS, samples: SAMPLES, auditMode: AUDIT_MODE },
      scenarios: {},
    };

    if (AUDIT_MODE) {
      /* AUDIT 1: Empty project cold open -> typing retained across hydration -> Enter send -> committed row */
      {
        syncHost.resetSessions({ emptyWork: true });
        await seedBrowserState(cdp, origin, intercept.jwt, syncHost.wsPort, { workActiveItemId: null });
        syncHost.clearMetrics();
        intercept.clearHttpRequests();
        const navStart = performance.now();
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

        const aiStatusEntry = await syncHost.waitForHostAction((e) => e.action === "ai.getStatus", 15_000, "Audit 1 ai.getStatus");
        const modelsReady = await waitForCondition(cdp, `(() => {
          const root = document.querySelector('[data-work-draft-surface]');
          const text = root?.textContent || "";
          return Boolean(root && !text.includes("Loading models") && /Claude|Sonnet|Opus|GPT|Codex/i.test(text));
        })()`, 15_000, 15);
        if (!modelsReady.ok) throw new Error("Audit 1: models did not become ready on empty project");
        const bootToModelsAndAuthReadyMs = round(Math.max(performance.now() - navStart, aiStatusEntry.completedAtMs - navStart));

        const retainedVal = await evalJs(cdp, `(() => {
          const el = document.querySelector('[data-work-draft-surface] [data-chat-composer-text]');
          return el ? (el.value ?? el.textContent ?? '') : '';
        })()`);

        const sendStart = performance.now();
        const acceptPromise = syncHost.waitForHostAction((e) => e.action === "chat.send", 15_000, "Audit 1 chat.send");
        await evalJs(cdp, `document.querySelector('[data-work-draft-surface] [data-chat-composer-text]')?.focus()`);
        await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
        await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
        const accepted = await acceptPromise;
        const committed = await waitForCondition(cdp, committedWorkRowExpr(emptyPrompt), 10_000, 15);
        if (!committed.ok) throw new Error("Audit 1: committed transcript row did not appear on empty project");
        report.scenarios.audit_work_empty_project_typing_and_send = {
          bootToComposerMountedMs,
          bootToModelsAndAuthReadyMs,
          textRetainedAfterHydration: retainedVal.includes(emptyPrompt),
          sendAcceptMs: round(accepted.completedAtMs - sendStart),
          exactTextSent: accepted.args?.text === emptyPrompt,
          committedTranscriptRowVisible: committed.ok,
          hostWorkSessionCount: syncHost.state.workSessions.size,
        };
      }

      /* AUDIT 2: Populated project remembered-session restore (chat-first priority) + n=5 cold "+ New" clicks + send */
      {
        const coldClickSamples = [];
        let chatFirstPreserved = true;
        let chatFirstIndices = null;
        let populatedSendVerified = null;
        const coldCount = 5;
        for (let k = 0; k < coldCount; k += 1) {
          syncHost.resetSessions({ emptyWork: false });
          await seedBrowserState(cdp, origin, intercept.jwt, syncHost.wsPort, { workActiveItemId: FIXTURE_EXISTING_CHAT_ID });
          syncHost.clearMetrics();
          await cdp.send("Page.navigate", { url: `${origin}/work` });
          const onExisting = await waitForCondition(cdp, `(() => {
            const draft = document.querySelector('[data-work-draft-surface]');
            const parked = !draft || Boolean(draft.closest('[data-ade-surface-hidden]'));
            return parked && (document.body.textContent || '').includes('Summarize the project');
          })()`, 15_000, 15);
          if (!onExisting.ok) throw new Error(`Audit 2 run ${k}: remembered chat did not render`);
          if (k === 0) {
            const log = syncHost.state.commandLog;
            const histIdx = log.findIndex((e) => e.action === "chat.openBundle" || e.action === "chat.getChatEventHistory");
            const aiIdx = log.findIndex((e) => e.action === "ai.getStatus");
            chatFirstPreserved = histIdx >= 0 && (aiIdx === -1 || histIdx < aiIdx);
            chatFirstIndices = { histIdx, aiIdx };
          }
          await sleep(150);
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
            const acceptP = syncHost.waitForHostAction((e) => e.action === "chat.send", 15_000, "Audit 2 chat.send");
            await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
            await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
            const accepted = await acceptP;
            const committedRow = await waitForCondition(cdp, committedWorkRowExpr(prompt), 10_000, 15);
            if (!committedRow.ok) throw new Error("Audit 2: committed transcript row did not appear");
            populatedSendVerified = {
              retained,
              exactTextSent: accepted.args?.text === prompt,
              committedTranscriptRowVisible: committedRow.ok,
            };
          }
        }
        report.scenarios.audit_work_populated_history_and_cold_clicks = {
          chatFirstPreserved,
          chatFirstIndices,
          coldFirstClickMs: summarize(coldClickSamples),
          sendVerified: populatedSendVerified,
        };
      }

      /* AUDIT 3: Early typing before delayed session restoration + return-to-New classification */
      {
        syncHost.resetSessions({ emptyWork: false });
        for (const action of ["work.listSessions", "chat.listSessions", "chat.openBundle", "chat.getSummary"]) {
          syncHost.state.extraDelayByAction.set(action, 2500);
        }
        await seedBrowserState(cdp, origin, intercept.jwt, syncHost.wsPort, { workActiveItemId: FIXTURE_EXISTING_CHAT_ID });
        syncHost.clearMetrics();
        await cdp.send("Page.navigate", { url: `${origin}/work` });
        const draftShownEarly = await waitForCondition(cdp, `(() => {
          const root = document.querySelector('[data-work-draft-surface]');
          return Boolean(root && !root.closest('[data-ade-surface-hidden]') && root.querySelector('[data-chat-composer-text]'));
        })()`, 2200, 15);
        const earlyPrompt = "Typed before work.listSessions resolved";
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
        await syncHost.waitForHostAction((e) => e.action === "work.listSessions", 10_000, "Audit 3 work.listSessions");
        await sleep(350);
        const afterListState = await evalJs(cdp, `(() => {
          const root = document.querySelector('[data-work-draft-surface]');
          const stayedOnDraft = Boolean(root && !root.closest('[data-ade-surface-hidden]'));
          const el = root?.querySelector('[data-chat-composer-text]');
          const val = el ? (el.value ?? el.textContent ?? '') : '';
          return { stayedOnDraft, textRetainedOnScreen: val.includes(${JSON.stringify(earlyPrompt)}), draftValueAfterList: val };
        })()`);
        let textPresentAfterReturningToNew = afterListState.textRetainedOnScreen;
        if (draftShownEarly.ok && !afterListState.stayedOnDraft) {
          await cdpClickElement(cdp, `document.querySelector('button[aria-label="Start a new chat"], [data-tour="work.newSession"]')`);
          await waitForCondition(cdp, `(() => {
            const root = document.querySelector('[data-work-draft-surface]');
            return Boolean(root && !root.closest('[data-ade-surface-hidden]'));
          })()`, 5_000, 15);
          await sleep(100);
          const returnedVal = await evalJs(cdp, `(() => {
            const el = document.querySelector('[data-work-draft-surface] [data-chat-composer-text]');
            return el ? (el.value ?? el.textContent ?? '') : '';
          })()`);
          textPresentAfterReturningToNew = returnedVal.includes(earlyPrompt);
        }
        report.scenarios.audit_work_early_typing_while_existing_loads = {
          draftShownEarly: draftShownEarly.ok,
          typedBeforeList: valueRightAfterType.includes(earlyPrompt),
          stayedOnDraft: afterListState.stayedOnDraft,
          textRetainedOnScreen: afterListState.textRetainedOnScreen,
          textPresentAfterReturningToNew,
          classification: !draftShownEarly.ok
            ? "draft_not_shown_before_list"
            : afterListState.stayedOnDraft && afterListState.textRetainedOnScreen
              ? "claimed_draft_in_place"
              : textPresentAfterReturningToNew
                ? "temporarily_hidden_preserved_in_draft"
                : "genuinely_lost_input",
        };
      }

      /* AUDIT 4: Pending `/work?sessionId=chat-existing-1` deep link with NO remembered chat */
      {
        syncHost.resetSessions({ emptyWork: false });
        await seedBrowserState(cdp, origin, intercept.jwt, syncHost.wsPort, { workActiveItemId: null });
        syncHost.clearMetrics();
        await cdp.send("Page.navigate", { url: `${origin}/work?sessionId=${encodeURIComponent(FIXTURE_EXISTING_CHAT_ID)}` });
        const linkedOpened = await waitForCondition(cdp, `(() => {
          const draft = document.querySelector('[data-work-draft-surface]');
          const parked = !draft || Boolean(draft.closest('[data-ade-surface-hidden]'));
          return parked && (document.body.textContent || '').includes('Summarize the project');
        })()`, 15_000, 15);
        if (!linkedOpened.ok) throw new Error("Audit 4: /work?sessionId link did not open existing chat");
        await syncHost.waitForHostAction((e) => e.action === "ai.getStatus", 10_000, "Audit 4 ai.getStatus").catch(() => null);
        const log = syncHost.state.commandLog;
        const histIdx = log.findIndex((e) => e.action === "chat.openBundle" || e.action === "chat.getChatEventHistory");
        const aiIdx = log.findIndex((e) => e.action === "ai.getStatus");
        report.scenarios.audit_work_pending_session_link_boot_priority = {
          linkedOpened: linkedOpened.ok,
          histIdx,
          aiIdx,
          chatFirstPreservedOnSessionLink: histIdx >= 0 && (aiIdx === -1 || histIdx < aiIdx),
        };
      }

      console.log(JSON.stringify(report, null, 2));
      return;
    }

    /* SCENARIO 1: Cold Open directly onto Work New Thread (`/work`, n = SAMPLES) */
    {
      const coldBootToComposer = [];
      const coldBootToModelsAndAuth = [];
      const composerToModelsAndAuth = [];
      let firstRunWorkCounts = null;
      for (let i = 0; i < SAMPLES; i += 1) {
        syncHost.resetSessions();
        await seedBrowserState(cdp, origin, intercept.jwt, syncHost.wsPort, { workActiveItemId: null });
        syncHost.clearMetrics();
        intercept.clearHttpRequests();
        const navStart = performance.now();
        const aiStatusPromise = syncHost.waitForHostAction((e) => e.action === "ai.getStatus", 20_000, `Scenario 1 sample ${i} ai.getStatus`);
        const slashPromise = syncHost.waitForHostAction((e) => e.action === "chat.getSlashCommands", 20_000, `Scenario 1 sample ${i} chat.getSlashCommands`);
        await cdp.send("Page.navigate", { url: `${origin}/work` });

        const mounted = await waitForCondition(cdp, `(() => {
          const root = document.querySelector('[data-work-draft-surface]');
          return Boolean(root && !root.closest('[data-ade-surface-hidden]') && root.querySelector('[data-chat-composer-text]'));
        })()`, 20_000, 15);
        if (!mounted.ok) throw new Error(`Scenario 1 sample ${i}: draft composer did not mount`);
        const composerMountedAt = performance.now();

        const [aiStatusEntry, slashEntry] = await Promise.all([aiStatusPromise, slashPromise]);
        const usable = await waitForCondition(cdp, `(() => {
          const root = document.querySelector('[data-work-draft-surface]');
          if (!root || root.closest('[data-ade-surface-hidden]')) return false;
          const input = root.querySelector('[data-chat-composer-text]');
          if (!input) return false;
          const focused = document.activeElement === input || input.contains(document.activeElement);
          const text = root.textContent || "";
          return focused && !text.includes("Loading models") && /Claude|Sonnet|Opus|GPT|Codex/i.test(text);
        })()`, 20_000, 15);
        if (!usable.ok) throw new Error(`Scenario 1 sample ${i}: draft composer did not reach focused usable model-ready state`);

        const readyAt = Math.max(performance.now(), aiStatusEntry.completedAtMs, slashEntry.completedAtMs);
        coldBootToComposer.push(composerMountedAt - navStart);
        coldBootToModelsAndAuth.push(readyAt - navStart);
        composerToModelsAndAuth.push(readyAt - composerMountedAt);
        if (i === 0) {
          firstRunWorkCounts = {
            commandsTotal: syncHost.state.commandLog.length,
            commandsByAction: tallyCommands(syncHost.state.commandLog),
            httpRequests: intercept.httpRequests.length,
          };
        }
      }
      report.scenarios.work_cold_open_new_thread = {
        attemptedSamples: SAMPLES,
        passedSamples: coldBootToModelsAndAuth.length,
        failedSamples: SAMPLES - coldBootToModelsAndAuth.length,
        bootToComposerMountedMs: summarize(coldBootToComposer),
        bootToModelsAndAuthReadyMs: summarize(coldBootToModelsAndAuth),
        composerVisibleToModelsAndAuthMs: summarize(composerToModelsAndAuth),
        firstRunWorkCounts,
      };
    }

    /* SCENARIO 2 & 3: Remembered-session restore + Repeated "+ New" clicks + First Send */
    {
      syncHost.resetSessions();
      await seedBrowserState(cdp, origin, intercept.jwt, syncHost.wsPort, { workActiveItemId: FIXTURE_EXISTING_CHAT_ID });
      syncHost.clearMetrics();
      await cdp.send("Page.navigate", { url: `${origin}/work` });
      const existingLoaded = await waitForCondition(cdp, `(() => {
        const draft = document.querySelector('[data-work-draft-surface]');
        const parked = !draft || Boolean(draft.closest('[data-ade-surface-hidden]'));
        return parked && (document.body.textContent || '').includes('Summarize the project');
      })()`, 15_000, 15);
      if (!existingLoaded.ok) throw new Error("Scenario 2: remembered chat did not open");

      const bootLog = syncHost.state.commandLog;
      const histIdx = bootLog.findIndex((e) => e.action === "chat.openBundle" || e.action === "chat.getChatEventHistory");
      const aiIdx = bootLog.findIndex((e) => e.action === "ai.getStatus");
      const chatFirstPreserved = histIdx >= 0 && (aiIdx === -1 || histIdx < aiIdx);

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
        await sleep(60);
        const counts = { commandsTotal: syncHost.state.commandLog.length, commandsByAction: tallyCommands(syncHost.state.commandLog), httpRequests: intercept.httpRequests.length };
        if (i === 0) coldWorkCounts = counts;
        else if (i === 1) warmWorkCounts = counts;
      }

      report.scenarios.work_click_new_from_chat = {
        chatFirstPreserved,
        attemptedSamples: SAMPLES + 1,
        passedSamples: clickSamples.length,
        failedSamples: SAMPLES + 1 - clickSamples.length,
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
        intercept.clearHttpRequests();

        const t0 = performance.now();
        const acceptPromise = syncHost.waitForHostAction((e) => e.action === "chat.send", 15_000, `Scenario 3 sample ${i} chat.send`);
        await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
        await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });

        const accepted = await acceptPromise;
        sendAcceptMs.push(accepted.completedAtMs - t0);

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
            commandsTotal: syncHost.state.commandLog.length,
            commandsByAction: tallyCommands(syncHost.state.commandLog),
            httpRequests: intercept.httpRequests.length,
            subscribes: syncHost.state.subscribeLog.length,
          };
        }
      }

      report.scenarios.work_first_send_existing_lane = {
        attemptedSamples: SAMPLES,
        passedSamples: sendAcceptMs.length,
        failedSamples: SAMPLES - sendAcceptMs.length,
        enterToHostAcceptedMs: summarize(sendAcceptMs),
        enterToCommittedRowMs: summarize(sendRowMs),
        enterToFirstProviderReplyMs: summarize(sendReplyMs),
        firstSampleWorkCounts,
      };
    }

    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (cdp) cdp.close();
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
