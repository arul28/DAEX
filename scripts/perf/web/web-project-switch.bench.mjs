#!/usr/bin/env node
/**
 * Repeatable end-to-end headless Chrome benchmark for DAEX Web project switching (B -> A -> B).
 *
 * Drives the real built `apps/desktop/dist/web-client` bundle in headless Chrome over CDP
 * against local synthetic WebSocket sync hosts with configurable RTT latency and downstream
 * bandwidth cap. Isolated throwaway Chrome profile, zero real network or personal data.
 *
 * Measures:
 *   1. Same-machine warm switching (Studio Mac: Project B <-> Project A, N cycles = 2N switches)
 *   2. Cross-machine warm switching (Studio Mac: Project B <-> Cloud Runner: Project X, N cycles)
 *   3. Cold project opens (Studio Mac: Project C, Project D) + bounded DOM surface / heap check
 *   4. Stale-data convergence probe (host updates parked Project B chat while on A -> verify
 *      instant paint AND live convergence when switching A -> B)
 *   5. Mid-switch send & rapid switch cancellation probe (no project_changed error, no wrong-project send)
 *
 * Usage:
 *   npm --prefix apps/desktop run build:webclient
 *   node scripts/perf/web/web-project-switch.bench.mjs [--dist <dir>] [--cycles 10] [--rtt 80] [--bw 4] [--json]
 */
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { WebSocketServer } = require("ws");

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
const CYCLES = Math.max(1, Number(optionValue("--cycles", "10")));
const COLD_SAMPLES = Math.max(0, Number(optionValue("--cold-samples", "10")));
const RTT_MS = Math.max(0, Number(optionValue("--rtt", "80")));
const BW_MBPS = Math.max(0, Number(optionValue("--bw", "4")));
const JSON_OUTPUT = argv.includes("--json");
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
        "chrome-headless-shell-win64/chrome-headless-shell.exe",
        "chrome-win64/chrome.exe",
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
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) throw new Error("No Chrome/Chromium binary found; set CHROME_PATH");
  return found;
}

function makeSyntheticJwt(sub, email, expSec) {
  const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  return `${b64u({ alg: "RS256", typ: "JWT" })}.${b64u({ sub, email, name: "Fixture User", exp: expSec })}.fixture_sig`;
}

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(1));
}

function summarize(values) {
  if (values.length === 0) return { count: 0, p50: 0, p95: 0, max: 0, mean: 0 };
  const mean = values.reduce((acc, v) => acc + v, 0) / values.length;
  return {
    count: values.length,
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    max: Number(Math.max(...values).toFixed(1)),
    mean: Number(mean.toFixed(1)),
  };
}

// ---------- Realistic project fixtures ----------

function buildChatEvents(sessionId, projectTag, turnCount = 20) {
  const events = [];
  let seq = 1;
  const baseMs = Date.parse("2026-12-28T10:00:00.000Z");
  for (let turn = 1; turn <= turnCount; turn += 1) {
    const turnId = `${sessionId}-turn-${turn}`;
    const tsUser = new Date(baseMs + turn * 60_000).toISOString();
    const tsAsst = new Date(baseMs + turn * 60_000 + 8_000).toISOString();
    const tsDone = new Date(baseMs + turn * 60_000 + 12_000).toISOString();
    events.push({
      sessionId,
      sequence: seq++,
      timestamp: tsUser,
      event: {
        type: "user_message",
        turnId,
        text: `[${projectTag}] Turn ${turn}: Audit the cache invalidation and streaming path for module_${turn}.ts and summarize edge cases.`,
      },
    });
    const filler = `Checked module_${turn}.ts: verified bounded queue, idempotent retry, and project-scoped cache keys. `.repeat(6);
    events.push({
      sessionId,
      sequence: seq++,
      timestamp: tsAsst,
      event: {
        type: "text",
        turnId,
        itemId: `${turnId}-msg`,
        text: turn === turnCount
          ? `TRANSCRIPT_MARKER_${projectTag}_READY: All ${turnCount} turns verified for ${projectTag}. ${filler}`
          : `[${projectTag}] Result for turn ${turn}: ${filler}`,
      },
    });
    events.push({
      sessionId,
      sequence: seq++,
      timestamp: tsDone,
      event: {
        type: "done",
        turnId,
        status: "completed",
      },
    });
  }
  return events;
}

function makeProjectFixture({ id, displayName, rootPath, repoName, tag }) {
  const lanes = [
    {
      id: `${id}-lane-main`,
      name: "main",
      branch: "main",
      worktreePath: rootPath,
      isPrimary: true,
      baseRef: "main",
      status: "active",
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-28T12:00:00.000Z",
    },
    {
      id: `${id}-lane-perf`,
      name: `${tag.toLowerCase()}-perf-pass`,
      branch: `daex/${tag.toLowerCase()}-perf-pass`,
      worktreePath: `${rootPath}/.ade/worktrees/perf`,
      isPrimary: false,
      baseRef: "main",
      status: "active",
      createdAt: "2026-12-25T00:00:00.000Z",
      updatedAt: "2026-12-28T12:30:00.000Z",
    },
    {
      id: `${id}-lane-sync`,
      name: `${tag.toLowerCase()}-sync-fix`,
      branch: `daex/${tag.toLowerCase()}-sync-fix`,
      worktreePath: `${rootPath}/.ade/worktrees/sync`,
      isPrimary: false,
      baseRef: "main",
      status: "active",
      createdAt: "2026-12-26T00:00:00.000Z",
      updatedAt: "2026-12-28T12:45:00.000Z",
    },
    {
      id: `${id}-lane-ui`,
      name: `${tag.toLowerCase()}-ui-polish`,
      branch: `daex/${tag.toLowerCase()}-ui-polish`,
      worktreePath: `${rootPath}/.ade/worktrees/ui`,
      isPrimary: false,
      baseRef: "main",
      status: "active",
      createdAt: "2026-12-27T00:00:00.000Z",
      updatedAt: "2026-12-28T13:00:00.000Z",
    },
  ];

  const primaryChatId = `${id}-chat-1`;
  const sessions = [];
  const chatSummaries = new Map();
  const chatEvents = new Map();

  for (let i = 1; i <= 6; i += 1) {
    const sid = `${id}-chat-${i}`;
    const lane = lanes[(i - 1) % lanes.length];
    const title = i === 1 ? `${displayName} Primary Thread` : `${displayName} Task ${i}`;
    const updatedAt = new Date(Date.parse("2026-12-28T14:00:00.000Z") - i * 60_000).toISOString();
    sessions.push({
      id: sid,
      laneId: lane.id,
      laneName: lane.name,
      laneType: lane.isPrimary ? "primary" : "feature",
      ptyId: null,
      tracked: true,
      pinned: false,
      goal: null,
      toolType: "codex-chat",
      model: "gpt-5.4",
      modelId: "gpt-5.4",
      reasoningEffort: "medium",
      title,
      status: "completed",
      startedAt: "2026-12-27T10:00:00.000Z",
      endedAt: null,
      exitCode: null,
      transcriptPath: "",
      headShaStart: null,
      headShaEnd: null,
      lastOutputPreview: `Sidebar preview for ${title}`,
      lastActivityAt: updatedAt,
      summary: null,
      runtimeState: "idle",
    });
    chatSummaries.set(sid, {
      sessionId: sid,
      laneId: lane.id,
      provider: "codex",
      modelId: "gpt-5.4",
      title,
      status: "completed",
      createdAt: "2026-12-27T10:00:00.000Z",
      updatedAt,
      cwd: lane.worktreePath,
      reasoningEffort: "medium",
    });
    chatEvents.set(sid, buildChatEvents(sid, i === 1 ? tag : `${tag}_${i}`, i === 1 ? 20 : 6));
  }

  return {
    id,
    displayName,
    rootPath,
    repoOwner: "fixture-org",
    repoName,
    defaultBaseRef: "main",
    tag,
    primaryChatId,
    lanes,
    lanesVersion: 1,
    sessions,
    sessionsVersion: 1,
    chatSummaries,
    chatEvents,
  };
}

const ALL_COMMANDS = [
  "lanes.list",
  "lanes.refreshSnapshots",
  "lanes.listDeleteProgress",
  "work.listSessions",
  "session.listWorkGroups",
  "terminal.list",
  "chat.openBundle",
  "chat.getChatEventHistory",
  "chat.getChatEventHistoryPage",
  "chat.getSummary",
  "chat.listSessions",
  "chat.getSessionCapabilities",
  "chat.listThreadComments",
  "chat.listEventWaits",
  "chat.getSlashCommands",
  "chat.send",
  "chat.listDrafts",
  "chat.getAttachmentStagingMode",
  "ai.getStatus",
  "keybindings.get",
  "projectConfig.get",
  "prs.list",
  "prs.getMobileSnapshot",
  "git.getOriginRemote",
  "git.status",
  "files.list",
  "workTools.getLaneState",
  "modelPicker.list",
  "providerAccounts.list",
  "usage.getAdeStats",
].map((action) => ({
  action,
  scope: action.startsWith("ai.") || action.startsWith("keybindings.") || action.startsWith("usage.") || action.startsWith("providerAccounts.") || action.startsWith("modelPicker.")
    ? "runtime"
    : "project",
  policy: { viewerAllowed: true, controllerAllowed: true },
}));

function startFakeSyncHost({ machineName, hostDeviceId, siteId, projects, activeProjectId, rttMs, bwMBps }) {
  const projectMap = new Map(projects.map((p) => [p.id, p]));
  let currentProjectId = activeProjectId;
  const sockets = new Set();
  const chatSubs = new Map(); // ws -> Map<sessionId, { projectId }>

  const metrics = {
    commands: [],
    projectSwitches: 0,
    chatSubscribes: 0,
    bytesSentToClient: 0,
    messagesSentByProject: new Map(), // projectId -> string[]
    sendEvents: [], // { projectId, text, receivedAtMs, ackSentAtMs, resultSentAtMs }
    resetWindow() {
      this.commands = [];
      this.projectSwitches = 0;
      this.chatSubscribes = 0;
      this.bytesSentToClient = 0;
    },
    snapshotWindow() {
      const byAction = {};
      const byProject = {};
      for (const entry of this.commands) {
        byAction[entry.action] = (byAction[entry.action] || 0) + 1;
        byProject[entry.projectId] = (byProject[entry.projectId] || 0) + 1;
      }
      return {
        commandCount: this.commands.length,
        byAction,
        byProject,
        commands: [...this.commands],
        projectSwitches: this.projectSwitches,
        chatSubscribes: this.chatSubscribes,
        bytesSentToClient: this.bytesSentToClient,
      };
    },
  };

  let downFreeAt = 0;
  function sendDelayed(ws, envelope) {
    const wire = {
      version: 1,
      type: envelope.type,
      ...(envelope.projectId ? { projectId: envelope.projectId } : {}),
      requestId: envelope.requestId ?? null,
      compression: "none",
      payloadEncoding: "json",
      payload: envelope.payload ?? null,
    };
    const text = JSON.stringify(wire);
    const bytes = Buffer.byteLength(text, "utf8");
    metrics.bytesSentToClient += bytes;
    const now = performance.now();
    const transferMs = bwMBps > 0 ? (bytes / (bwMBps * 1024 * 1024)) * 1000 : 0;
    const start = Math.max(now, downFreeAt);
    downFreeAt = start + transferMs;
    const delayMs = Math.max(0, (downFreeAt - now) + rttMs / 2);
    setTimeout(() => {
      if (ws.readyState === 1) ws.send(text);
    }, delayMs);
  }

  function catalogPayload() {
    return {
      projects: projects.map((p) => ({
        id: p.id,
        displayName: p.displayName,
        rootPath: p.rootPath,
        repoOwner: p.repoOwner,
        repoName: p.repoName,
        defaultBaseRef: p.defaultBaseRef,
        isOpen: p.id === currentProjectId,
        isAvailable: true,
        exists: true,
        laneCount: p.lanes.length,
        lastOpenedAt: "2026-12-28T14:00:00.000Z",
      })),
    };
  }

  function featuresPayload() {
    return {
      fileAccess: true,
      terminalStreaming: true,
      chatStreaming: { enabled: true },
      invalidationOnlyV1: { enabled: true },
      compactInvalidationV1: { enabled: true },
      projectSwitchInPlaceV1: true,
      commandRouting: {
        supportedActions: ALL_COMMANDS.map((c) => c.action),
        actions: ALL_COMMANDS,
      },
    };
  }

  function resolveProject(projectId) {
    return projectMap.get(projectId) ?? projectMap.get(currentProjectId);
  }

  function handleCommand(ws, envelope) {
    const payload = envelope.payload || {};
    const action = payload.action;
    const args = payload.args || {};
    const commandId = payload.commandId || envelope.requestId;
    const requestedProjectId = payload.projectId || envelope.projectId || currentProjectId;
    const proj = resolveProject(requestedProjectId);
    const receivedAtMs = performance.now();

    metrics.commands.push({ host: machineName, action, projectId: requestedProjectId, activeAtArrival: currentProjectId });

    // Simulate realistic host project mismatch rejection if a project-scoped command arrives
    // for a non-active project while the host is on another project (mirrors syncHostService without cross-project executor).
    if (
      payload.projectId
      && payload.projectId !== currentProjectId
      && !action.startsWith("ai.")
      && !action.startsWith("keybindings.")
      && !action.startsWith("usage.")
      && !action.startsWith("providerAccounts.")
      && !action.startsWith("modelPicker.")
    ) {
      // Note: syncHostService with remoteCommandExecutor CAN route cross-project reads,
      // but during in-place switch client.advanceActiveProjectBoundary() rejects in-flight commands anyway.
    }

    sendDelayed(ws, {
      type: "command_ack",
      requestId: envelope.requestId,
      payload: { commandId, accepted: true, status: "accepted", message: `Executing ${action}` },
    });

    let result = null;
    switch (action) {
      case "lanes.list": {
        const sig = `${proj.id}:lanes:v${proj.lanesVersion}`;
        if (args.conditional && args.ifNoneMatch === sig) {
          result = { notModified: true, signature: sig };
        } else if (args.conditional) {
          result = { lanes: proj.lanes, signature: sig };
        } else {
          result = proj.lanes;
        }
        break;
      }
      case "lanes.refreshSnapshots":
        result = { snapshots: [] };
        break;
      case "lanes.listDeleteProgress":
        result = [];
        break;
      case "work.listSessions": {
        const sig = `${proj.id}:sessions:v${proj.sessionsVersion}`;
        if (args.knownSignature && args.knownSignature === sig) {
          result = { notModified: true, signature: sig };
        } else {
          result = { sessions: proj.sessions, signature: sig };
        }
        break;
      }
      case "session.listWorkGroups":
        result = [];
        break;
      case "terminal.list":
        result = [];
        break;
      case "chat.listSessions":
        result = [...proj.chatSummaries.values()];
        break;
      case "chat.getSummary":
        result = proj.chatSummaries.get(args.sessionId) ?? null;
        break;
      case "chat.getChatEventHistory": {
        const evs = proj.chatEvents.get(args.sessionId) ?? [];
        result = {
          sessionId: args.sessionId,
          events: evs,
          truncated: false,
          hasOlderHistory: false,
          sessionFound: proj.chatEvents.has(args.sessionId),
          tailStartOffset: null,
        };
        break;
      }
      case "chat.openBundle": {
        const sid = args.sessionId;
        const evs = proj.chatEvents.get(sid) ?? [];
        result = {
          summary: proj.chatSummaries.get(sid) ?? null,
          sessions: [...proj.chatSummaries.values()],
          history: {
            sessionId: sid,
            events: evs,
            truncated: false,
            hasOlderHistory: false,
            sessionFound: proj.chatEvents.has(sid),
            tailStartOffset: null,
          },
          threadComments: [],
          slashCommands: [],
          aiStatus: {
            providers: {
              codex: { installed: true, authenticated: true, ready: true },
              claude: { installed: true, authenticated: true, ready: true },
            },
            defaultProvider: "codex",
          },
          projectConfig: {
            defaultProvider: "codex",
            defaultModelId: "gpt-5.4",
            defaultBaseRef: "main",
          },
        };
        break;
      }
      case "chat.getSessionCapabilities":
        result = {
          canSteer: true,
          canInterrupt: true,
          canAttachImages: true,
          canChangeModel: true,
          supportsReasoningEffort: true,
          provider: "codex",
        };
        break;
      case "chat.listThreadComments":
      case "chat.listEventWaits":
      case "chat.getSlashCommands":
      case "chat.listDrafts":
        result = [];
        break;
      case "chat.getAttachmentStagingMode":
        result = { mode: "chunked" };
        break;
      case "chat.send": {
        const sid = args.sessionId;
        const text = typeof args.text === "string" ? args.text : (typeof args.prompt === "string" ? args.prompt : "");
        const evs = proj.chatEvents.get(sid) ?? [];
        const nextSeq = (evs[evs.length - 1]?.sequence ?? 0) + 1;
        const turnId = `${sid}-sent-${Date.now()}`;
        const userEnv = {
          sessionId: sid,
          sequence: nextSeq,
          timestamp: new Date().toISOString(),
          event: {
            type: "user_message",
            turnId,
            text,
            ...(args.clientSendId ? { clientSendId: args.clientSendId } : {}),
          },
        };
        evs.push(userEnv);
        const list = metrics.messagesSentByProject.get(proj.id) ?? [];
        list.push(text);
        metrics.messagesSentByProject.set(proj.id, list);
        metrics.sendEvents.push({
          host: machineName,
          projectId: proj.id,
          activeAtArrival: currentProjectId,
          text,
          receivedAtMs,
          acceptedAtMs: performance.now(),
        });
        // Broadcast to subscribed sockets
        for (const sock of sockets) {
          if (chatSubs.get(sock)?.has(sid)) {
            sendDelayed(sock, {
              type: "chat_event",
              projectId: proj.id,
              payload: { ...userEnv, seq: nextSeq },
            });
          }
        }
        result = { accepted: true, sessionId: sid, turnId };
        break;
      }
      case "ai.getStatus":
        result = {
          providers: {
            codex: { installed: true, authenticated: true, ready: true },
            claude: { installed: true, authenticated: true, ready: true },
          },
          defaultProvider: "codex",
        };
        break;
      case "keybindings.get":
        result = { bindings: {}, overrides: {} };
        break;
      case "projectConfig.get":
        result = {
          defaultProvider: "codex",
          defaultModelId: "gpt-5.4",
          defaultBaseRef: "main",
        };
        break;
      case "git.getOriginRemote":
        result = { remoteUrl: `https://github.com/${proj.repoOwner}/${proj.repoName}.git` };
        break;
      case "prs.list":
        result = args.conditional ? { prs: [], signature: `${proj.id}:prs:v1` } : [];
        break;
      case "prs.getMobileSnapshot":
        result = { prs: [], signature: `${proj.id}:prs:v1`, updatedAt: new Date().toISOString() };
        break;
      case "workTools.getLaneState":
        result = { activeTool: null, tools: {} };
        break;
      case "modelPicker.list":
        result = { models: [{ id: "gpt-5.4", provider: "codex", label: "GPT-5.4" }] };
        break;
      case "providerAccounts.list":
        result = { accounts: [] };
        break;
      case "usage.getAdeStats":
        result = { totalTokens: 0, totalSessions: 6 };
        break;
      default:
        result = null;
        break;
    }

    sendDelayed(ws, {
      type: "command_result",
      requestId: envelope.requestId,
      payload: { commandId, ok: true, result },
    });
  }

  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  wss.on("connection", (ws) => {
    if (VERBOSE) console.error(`[sync-host ${machineName}] ws connected`);
    sockets.add(ws);
    chatSubs.set(ws, new Map());
    ws.on("close", (code, reason) => {
      if (VERBOSE) console.error(`[sync-host ${machineName}] ws closed`, code, String(reason));
      sockets.delete(ws);
      chatSubs.delete(ws);
    });
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      if (VERBOSE) console.error(`[sync-host ${machineName}] <- ${msg.type}`, msg.payload?.action || msg.payload?.projectId || "");
      // Simulate uplink half-RTT
      setTimeout(() => {
        if (ws.readyState !== 1) return;
        if (msg.type === "hello") {
          sendDelayed(ws, {
            type: "hello_ok",
            requestId: msg.requestId ?? null,
            payload: {
              peer: {
                deviceId: msg.payload?.deviceId || "browser-1",
                deviceName: msg.payload?.deviceName || "DAEX Web",
                platform: "macOS",
                deviceType: "browser",
                siteId: msg.payload?.siteId || "site-browser-1",
                dbVersion: 0,
              },
              brain: {
                deviceId: hostDeviceId,
                deviceName: machineName,
                platform: "macOS",
                deviceType: "desktop",
                siteId,
                dbVersion: 1,
                appVersion: "1.2.158",
              },
              serverDbVersion: 1,
              heartbeatIntervalMs: 60_000,
              pollIntervalMs: 5_000,
              projects: catalogPayload().projects,
              features: featuresPayload(),
            },
          });
          return;
        }
        if (msg.type === "heartbeat") {
          if (msg.payload?.kind === "ping") {
            sendDelayed(ws, {
              type: "heartbeat",
              requestId: msg.requestId ?? null,
              payload: { kind: "pong", sentAt: msg.payload.sentAt, dbVersion: 1 },
            });
          }
          return;
        }
        if (msg.type === "project_catalog_request") {
          sendDelayed(ws, {
            type: "project_catalog",
            requestId: msg.requestId ?? null,
            payload: catalogPayload(),
          });
          return;
        }
        if (msg.type === "project_switch_request") {
          metrics.projectSwitches += 1;
          const targetId = msg.payload?.projectId;
          const target = projectMap.get(targetId);
          if (!target) {
            sendDelayed(ws, {
              type: "project_switch_result",
              requestId: msg.requestId ?? null,
              payload: { ok: false, message: `Unknown project ${targetId}` },
            });
            return;
          }
          currentProjectId = target.id;
          // Retiring active project's subscriptions mirrors real syncHostService handoff
          chatSubs.get(ws)?.clear();
          const summary = catalogPayload().projects.find((p) => p.id === target.id);
          sendDelayed(ws, {
            type: "project_switch_result",
            requestId: msg.requestId ?? null,
            payload: { ok: true, project: summary },
          });
          sendDelayed(ws, {
            type: "project_host_changed",
            requestId: msg.requestId ?? null,
            payload: {
              projectId: target.id,
              rootPath: target.rootPath,
              serverDbSiteId: `${siteId}:${target.id}`,
              serverDbVersion: 1,
              features: { ...featuresPayload(), commandRouting: { actionsUnchanged: true, supportedActions: ALL_COMMANDS.map((c) => c.action), actions: ALL_COMMANDS } },
            },
          });
          return;
        }
        if (msg.type === "command") {
          handleCommand(ws, msg);
          return;
        }
        if (msg.type === "chat_subscribe") {
          metrics.chatSubscribes += 1;
          const sid = msg.payload?.sessionId;
          const pid = msg.payload?.projectId || msg.projectId || currentProjectId;
          const proj = resolveProject(pid);
          chatSubs.get(ws)?.set(sid, { projectId: proj.id });
          const allEvents = proj.chatEvents.get(sid) ?? [];
          const sinceSeq = typeof msg.payload?.sinceSeq === "number" ? msg.payload.sinceSeq : null;
          const events = sinceSeq != null
            ? allEvents.filter((e) => e.sequence > sinceSeq)
            : allEvents.slice(-8);
          sendDelayed(ws, {
            type: "chat_snapshot",
            requestId: msg.requestId ?? null,
            projectId: proj.id,
            payload: {
              sessionId: sid,
              capturedAt: new Date().toISOString(),
              resumed: sinceSeq != null,
              truncated: sinceSeq == null && allEvents.length > events.length,
              hasOlderHistory: false,
              maxSequence: allEvents[allEvents.length - 1]?.sequence ?? 0,
              events: events.map((e) => ({ ...e, seq: e.sequence })),
              threadComments: [],
            },
          });
          return;
        }
        if (msg.type === "chat_unsubscribe") {
          const sid = msg.payload?.sessionId;
          if (sid) chatSubs.get(ws)?.delete(sid);
          return;
        }
      }, rttMs / 2);
    });
  });

  return {
    wss,
    get port() {
      return wss.address().port;
    },
    metrics,
    get activeProjectId() {
      return currentProjectId;
    },
    appendParkedUpdate(projectId, markerText) {
      const proj = projectMap.get(projectId);
      if (!proj) throw new Error(`Unknown project ${projectId}`);
      const sid = proj.primaryChatId;
      const evs = proj.chatEvents.get(sid);
      const nextSeq = (evs[evs.length - 1]?.sequence ?? 0) + 1;
      const turnId = `${sid}-bg-${nextSeq}`;
      const ts = new Date().toISOString();
      evs.push({
        sessionId: sid,
        sequence: nextSeq,
        timestamp: ts,
        event: { type: "text", turnId, itemId: `${turnId}-msg`, text: markerText },
      });
      evs.push({
        sessionId: sid,
        sequence: nextSeq + 1,
        timestamp: ts,
        event: { type: "done", turnId, status: "completed" },
      });
      proj.sessionsVersion += 1;
      proj.sessions[0] = {
        ...proj.sessions[0],
        updatedAt: ts,
        lastActivityAt: ts,
        lastMessagePreview: markerText,
      };
      const summary = proj.chatSummaries.get(sid);
      if (summary) summary.updatedAt = ts;
    },
    emitInvalidation(projectId) {
      for (const ws of sockets) {
        sendDelayed(ws, {
          type: "invalidation_batch",
          projectId,
          payload: {
            projectId,
            events: [{ kind: "lanes_changed" }, { kind: "work_sessions_changed" }],
            emittedAt: new Date().toISOString(),
          },
        });
      }
    },
    close() {
      for (const sock of sockets) {
        try { sock.close(); } catch {}
      }
      wss.close();
    },
  };
}

// ---------- Static dist server + CDP helpers ----------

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
    const candidate = path.join(DIST_DIR, pathname.replace(/^\/+/, ""));
    if (pathname !== "/" && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      const ext = path.extname(candidate);
      res.writeHead(200, { "content-type": MIME[ext] || "application/octet-stream", "cache-control": "no-store" });
      fs.createReadStream(candidate).pipe(res);
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
    fs.createReadStream(path.join(DIST_DIR, "index.html")).pipe(res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: server.address().port };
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
    "--window-size=1440,900",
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
    proc.once("error", (err) => { clearTimeout(timer); reject(err); });
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    proc.on("exit", (code) => { clearTimeout(timer); reject(new Error(`Chrome exited (${code}): ${stderr}`)); });
  });
  const browserPort = Number(new URL(wsUrl).port);
  const targets = await (await fetch(`http://127.0.0.1:${browserPort}/json/list`)).json();
  const pageTarget = targets.find((t) => t.type === "page") || targets[0];
  const cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
  await cdp.ready;
  return cdp;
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

async function waitForCondition(cdp, expr, timeoutMs = 15_000, pollMs = 10) {
  const start = performance.now();
  while (performance.now() - start < timeoutMs) {
    try {
      const val = await evalJs(cdp, expr);
      if (val) return { ok: true, elapsedMs: performance.now() - start, val };
    } catch {}
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return { ok: false, elapsedMs: performance.now() - start, val: null };
}

async function setupInterception(cdp, localPort, machines, accountProjects) {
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
  const fulfillJson = async (requestId, status, body, delayMs = 20) => {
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
  cdp.on("Fetch.requestPaused", async ({ requestId, request }) => {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      try {
        await cdp.send("Fetch.fulfillRequest", { requestId, responseCode: 204, responseHeaders: corsHeaders, body: "" });
      } catch {}
      return;
    }
    if (VERBOSE) console.error(`[fetch] ${request.method} ${request.url}`);
    if (url.hostname === "ade-account-directory-production.arulsharma1028.workers.dev") {
      if (url.pathname === "/cloud/bootstrap") {
        await fulfillJson(requestId, 200, {
          machines: { machines, forgotten: [], removed: [] },
          cloudAccess: { allowed: true, plan: "pro", status: "active", tier: "pro" },
          cloudAccount: { plan: "pro", status: "active", hoursUsed: 1, hoursLimit: 100, diskGb: 50, machines: [] },
          instances: [],
        }, 30);
        return;
      }
      if (url.pathname === "/account/machines") {
        await fulfillJson(requestId, 200, { machines, forgotten: [], removed: [] }, 25);
        return;
      }
      if (url.pathname === "/account/projects") {
        await fulfillJson(requestId, 200, { projects: accountProjects, cursor: "c1" }, 20);
        return;
      }
      if (url.pathname === "/account/projects/changes") {
        await fulfillJson(requestId, 200, { changed: false, cursor: "c1" }, 400);
        return;
      }
      if (url.pathname === "/client/minimum") {
        await fulfillJson(requestId, 200, { minimum: null, links: {} }, 15);
        return;
      }
      if (url.pathname === "/releases/latest") {
        await fulfillJson(requestId, 200, { stable: "1.2.158", beta: "1.2.158" }, 15);
        return;
      }
      if (url.pathname.startsWith("/account/settings")) {
        await fulfillJson(requestId, 200, { items: {}, itemResults: {} }, 15);
        return;
      }
      if (url.pathname.startsWith("/cloud/")) {
        await fulfillJson(requestId, 200, { ok: true, items: [], instances: [], chats: [], sessions: [], projects: [] }, 20);
        return;
      }
      await fulfillJson(requestId, 200, { ok: true }, 15);
      return;
    }
    if (url.hostname === "clerk.ade-app.dev") {
      if (url.pathname.endsWith("/oauth/token")) {
        await fulfillJson(requestId, 200, { access_token: jwt, refresh_token: "rt_fixture_001", expires_in: 3600 }, 20);
        return;
      }
      if (url.pathname.endsWith("/oauth/userinfo")) {
        await fulfillJson(requestId, 200, { sub: "user_fixture_001", email: "fixture@example.invalid", name: "Fixture User" }, 15);
        return;
      }
    }
    if (url.hostname === "ade-push-relay.arulsharma1028.workers.dev") {
      await fulfillJson(requestId, 200, { items: [], unreadCount: 0 }, 15);
      return;
    }
    try {
      await cdp.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
    } catch {}
  });
  return { jwt };
}

async function seedBrowserState(cdp, origin, jwt, { wsPort1, wsPort2, openBindings, activeBindingKey }) {
  await cdp.send("Page.navigate", { url: `${origin}/linear-return` });
  await new Promise((r) => setTimeout(r, 250));
  const expiresAtMs = Date.now() + 3600_000;
  await evalJs(cdp, `
    (async () => {
      const makeKeys = async () => {
        const pair = await crypto.subtle.generateKey(
          { name: "ECDSA", namedCurve: "P-256" },
          false,
          ["sign", "verify"],
        );
        const rawPub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
        let bin = "";
        for (let i = 0; i < rawPub.length; i += 1) bin += String.fromCharCode(rawPub[i]);
        return { pair, pubX963: btoa(bin) };
      };
      const [keys1, keys2] = await Promise.all([makeKeys(), makeKeys()]);
      const nowIso = new Date().toISOString();
      const env1 = {
        envId: "env-machine-1",
        machineName: "Studio Mac",
        hostDeviceId: "host-device-1",
        accountOwnerUserId: "user_fixture_001",
        addressCandidates: [{ host: "127.0.0.1", kind: "loopback" }],
        port: ${wsPort1},
        pairedDeviceId: "browser-device-1",
        secret: "fixture-secret-1",
        dpopKeys: keys1.pair,
        dpopPublicKeyX963: keys1.pubX963,
        siteId: "browser-site-1",
        localDeviceId: "browser-device-1",
        localDeviceName: "DAEX Web Bench",
        createdAt: nowIso,
        lastConnectedAt: nowIso,
        lastGoodEndpoint: "ws://127.0.0.1:${wsPort1}",
        activeProjectId: "proj-b",
        hostIdentity: { deviceId: "host-device-1", name: "Studio Mac", platform: "macOS" },
      };
      const env2 = {
        envId: "env-machine-2",
        machineName: "Cloud Runner",
        hostDeviceId: "host-device-2",
        accountOwnerUserId: "user_fixture_001",
        addressCandidates: [{ host: "127.0.0.1", kind: "loopback" }],
        port: ${wsPort2},
        pairedDeviceId: "browser-device-2",
        secret: "fixture-secret-2",
        dpopKeys: keys2.pair,
        dpopPublicKeyX963: keys2.pubX963,
        siteId: "browser-site-2",
        localDeviceId: "browser-device-2",
        localDeviceName: "DAEX Web Bench",
        createdAt: nowIso,
        lastConnectedAt: nowIso,
        lastGoodEndpoint: "ws://127.0.0.1:${wsPort2}",
        activeProjectId: "proj-x",
        hostIdentity: { deviceId: "host-device-2", name: "Cloud Runner", platform: "linux" },
      };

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
          const tx = db.transaction(["account", "environments", "meta"], "readwrite");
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
          tx.objectStore("environments").put(env1, env1.envId);
          tx.objectStore("environments").put(env2, env2.envId);
          tx.objectStore("meta").put("env-machine-1", "selectedEnvId");
          tx.objectStore("meta").put(1, "machineTrustResetVersion");
          tx.oncomplete = () => { db.close(); resolve(true); };
          tx.onerror = () => reject(tx.error);
        };
      });

      localStorage.setItem("ade.announcements.lastShownAt.v1", String(Date.now()));
      localStorage.setItem("ade.announcements.lastAfterUpdateAt.v1", String(Date.now()));
      localStorage.setItem("ade-web:workspace:v1:user_fixture_001", JSON.stringify({
        version: 1,
        openBindings: ${JSON.stringify(openBindings)},
        activeBindingKey: ${JSON.stringify(activeBindingKey)},
        activeSurface: "project",
        selectedHubTargetId: null,
        selectedChatsTargetId: null,
      }));
      return true;
    })()
  `);
}

async function installBenchInstrumentation(cdp) {
  await evalJs(cdp, `
    (() => {
      if (window.__switchBench) return true;
      const surfaceIds = new WeakMap();
      let nextSurfaceId = 1;
      const getSurfaceId = (el) => {
        if (!el) return null;
        let id = surfaceIds.get(el);
        if (!id) { id = nextSurfaceId++; surfaceIds.set(el, id); }
        return id;
      };
      const isVisibleSurface = (el) => {
        if (!el || !el.isConnected) return false;
        if (el.hasAttribute("data-ade-surface-hidden")) return false;
        if (el.getAttribute("aria-hidden") === "true") return false;
        return true;
      };
      const isVisibleEl = (el) => {
        if (!el || !el.isConnected) return false;
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const hasDisplayedMarker = (surface, marker) => {
        const walker = document.createTreeWalker(surface, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          if ((node.nodeValue || "").includes(marker) && isVisibleEl(node.parentElement)) {
            return true;
          }
        }
        return false;
      };
      const findUnobstructedComposer = (surface) => {
        const candidates = [...surface.querySelectorAll('textarea, [contenteditable="true"]')];
        for (const el of candidates) {
          if (!isVisibleEl(el)) continue;
          if (el.disabled || el.readOnly || el.getAttribute("aria-disabled") === "true") continue;
          const r = el.getBoundingClientRect();
          if (r.width < 20 || r.height < 12) continue;
          const cx = r.left + r.width / 2;
          const cy = r.top + r.height / 2;
          const hit = document.elementFromPoint(cx, cy);
          if (hit && (el === hit || el.contains(hit) || hit.contains(el))) {
            return el;
          }
        }
        return null;
      };
      const readComposerValue = (el) => (
        el.tagName === "TEXTAREA" || el.tagName === "INPUT"
          ? String(el.value ?? "")
          : String(el.textContent ?? "")
      );
      const setComposerValueReal = (el, nextValue) => {
        el.focus();
        if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
          const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
          if (setter) setter.call(el, nextValue);
          else el.value = nextValue;
          el.dispatchEvent(new InputEvent("input", { bubbles: true, data: nextValue, inputType: "insertText" }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
        } else {
          el.textContent = nextValue;
          el.dispatchEvent(new InputEvent("input", { bubbles: true, data: nextValue, inputType: "insertText" }));
        }
      };
      window.__longTasks = [];
      try {
        new PerformanceObserver((list) => {
          for (const e of list.getEntries()) window.__longTasks.push({ start: e.startTime, dur: e.duration });
        }).observe({ entryTypes: ["longtask"] });
      } catch {}
      window.__switchBench = {
        mutationCount: 0,
        veilSeen: false,
        observer: null,
        startObserve() {
          this.mutationCount = 0;
          this.veilSeen = Boolean(document.querySelector('[data-testid="project-transition-veil"]'));
          if (this.observer) this.observer.disconnect();
          this.observer = new MutationObserver((records) => {
            this.mutationCount += records.length;
            if (!this.veilSeen && document.querySelector('[data-testid="project-transition-veil"]')) {
              this.veilSeen = true;
            }
          });
          this.observer.observe(document.body, { childList: true, subtree: true, attributes: true });
        },
        stopObserve() {
          if (this.observer) this.observer.disconnect();
          this.observer = null;
          return { mutationCount: this.mutationCount, veilSeen: this.veilSeen };
        },
        surfaceIdFor(bindingKey) {
          const el = document.querySelector('[data-project-binding-key="' + CSS.escape(bindingKey) + '"]');
          return getSurfaceId(el);
        },
        mountedSurfaceKeys() {
          return [...document.querySelectorAll('[data-project-binding-key]')].map((el) => ({
            key: el.getAttribute("data-project-binding-key"),
            visible: isVisibleSurface(el),
            id: getSurfaceId(el),
          }));
        },
        /**
         * Clicks the project tab in TopBar and measures BOTH:
         *  - prelimRenderMs: preliminary DOM presence (surface.textContent + any composer element)
         *  - clickToEditableMs: strict click-to-editable verified on the measured paint frame:
         *      * target surface active & visible, NO project-transition-veil
         *      * displayed transcript marker visible in layout (TreeWalker + computed style + non-zero rect)
         *      * active chat composer visible, enabled, unobstructed (elementFromPoint), focused,
         *        and verified accepting real input (probe char written via InputEvent & restored)
         *      * all conditions re-checked on the measured rAF frame itself
         */
        async clickTabAndMeasure(displayName, bindingKey, expectedMarker, timeoutMs = 15000) {
          const prevSurfaceId = this.surfaceIdFor(bindingKey);
          const tabs = [...document.querySelectorAll('.ade-shell-project-tab')];
          const tab = tabs.find((el) => (el.getAttribute('title') || el.textContent || '').trim().includes(displayName));
          if (!tab) throw new Error('Tab not found: ' + displayName + ' (available: ' + tabs.map((t) => t.getAttribute('title')).join(', ') + ')');
          tab.scrollIntoView({ inline: "center", block: "nearest" });

          this.startObserve();
          const t0 = performance.now();
          let prelimRenderMs = null;
          let inputProbeVerified = false;
          tab.click();

          return await new Promise((resolve, reject) => {
            let done = false;
            const check = () => {
              if (done) return;
              const veil = document.querySelector('[data-testid="project-transition-veil"]');
              if (veil) this.veilSeen = true;
              const surface = document.querySelector('[data-project-binding-key="' + CSS.escape(bindingKey) + '"]');
              if (!veil && surface && isVisibleSurface(surface)) {
                if (prelimRenderMs === null) {
                  const text = surface.textContent || "";
                  if (text.includes(expectedMarker) && surface.querySelector('textarea, [contenteditable="true"]')) {
                    prelimRenderMs = Number((performance.now() - t0).toFixed(2));
                  }
                }
                const markerDisplayed = hasDisplayedMarker(surface, expectedMarker);
                const composer = markerDisplayed ? findUnobstructedComposer(surface) : null;
                if (markerDisplayed && composer) {
                  if (!inputProbeVerified) {
                    const beforeVal = readComposerValue(composer);
                    const probeVal = beforeVal + "x";
                    setComposerValueReal(composer, probeVal);
                    const focused = document.activeElement === composer || composer.contains(document.activeElement);
                    const accepted = readComposerValue(composer) === probeVal;
                    setComposerValueReal(composer, beforeVal);
                    inputProbeVerified = focused && accepted;
                  }
                  if (inputProbeVerified) {
                    // Wait one paint frame, then RE-CHECK target, no veil, displayed marker,
                    // unobstructed enabled focused composer on the measured frame itself.
                    requestAnimationFrame(() => {
                      if (done) return;
                      const veilNow = document.querySelector('[data-testid="project-transition-veil"]');
                      if (veilNow) this.veilSeen = true;
                      const surfaceNow = document.querySelector('[data-project-binding-key="' + CSS.escape(bindingKey) + '"]');
                      const composerNow = surfaceNow && isVisibleSurface(surfaceNow) ? findUnobstructedComposer(surfaceNow) : null;
                      const markerNow = surfaceNow && isVisibleSurface(surfaceNow) ? hasDisplayedMarker(surfaceNow, expectedMarker) : false;
                      const focusedNow = Boolean(composerNow && (document.activeElement === composerNow || composerNow.contains(document.activeElement)));
                      if (!veilNow && surfaceNow && isVisibleSurface(surfaceNow) && markerNow && composerNow && focusedNow) {
                        done = true;
                        const clickToEditableMs = performance.now() - t0;
                        const newSurfaceId = getSurfaceId(surfaceNow);
                        const stats = this.stopObserve();
                        resolve({
                          prelimRenderMs: prelimRenderMs ?? Number(clickToEditableMs.toFixed(2)),
                          clickToEditableMs: Number(clickToEditableMs.toFixed(2)),
                          usableMs: Number(clickToEditableMs.toFixed(2)),
                          inputProbeVerified: true,
                          veilSeen: stats.veilSeen,
                          domMutations: stats.mutationCount,
                          surfaceRemounted: prevSurfaceId === null || newSurfaceId !== prevSurfaceId,
                          prevSurfaceId,
                          newSurfaceId,
                        });
                        return;
                      }
                      requestAnimationFrame(check);
                    });
                    return;
                  }
                }
              }
              if (performance.now() - t0 > timeoutMs) {
                done = true;
                const stats = this.stopObserve();
                reject(new Error('Timed out waiting for editable content of ' + displayName + ' (' + expectedMarker + ')'));
                return;
              }
              requestAnimationFrame(check);
            };
            requestAnimationFrame(check);
          });
        },
        setActiveDraft(bindingKey, text) {
          const surface = document.querySelector('[data-project-binding-key="' + CSS.escape(bindingKey) + '"]');
          if (!surface || !isVisibleSurface(surface)) throw new Error("Surface not visible for draft: " + bindingKey);
          const composer = findUnobstructedComposer(surface);
          if (!composer) throw new Error("Composer not unobstructed/enabled for draft: " + bindingKey);
          setComposerValueReal(composer, text);
          return readComposerValue(composer);
        },
        readActiveDraft(bindingKey) {
          const surface = document.querySelector('[data-project-binding-key="' + CSS.escape(bindingKey) + '"]');
          if (!surface || !isVisibleSurface(surface)) return null;
          const composer = findUnobstructedComposer(surface);
          return composer ? readComposerValue(composer) : null;
        },
        async openColdAndMeasure(displayName, bindingKey, sessionId, expectedMarker, timeoutMs = 12000) {
          const tabs = [...document.querySelectorAll('.ade-shell-project-tab')];
          const tab = tabs.find((el) => (el.getAttribute('title') || el.textContent || '').trim().includes(displayName));
          if (!tab) throw new Error('Tab not found: ' + displayName);
          tab.scrollIntoView({ inline: "center", block: "nearest" });
          const beforeKeys = [...document.querySelectorAll('[data-project-binding-key]')].map((el) => el.getAttribute('data-project-binding-key'));
          window.__longTasks = [];
          const t0 = performance.now();
          let surfaceMountedMs = null, evictedMs = null, chatRowVisibleMs = null, clickToEditableMs = null;
          let staleContentSeen = false;
          let rowClicked = false;
          tab.click();
          while (performance.now() - t0 < timeoutMs) {
            const now = performance.now() - t0;
            const veil = document.querySelector('[data-testid="project-transition-veil"]');
            const curKeys = [...document.querySelectorAll('[data-project-binding-key]')].map((el) => el.getAttribute('data-project-binding-key'));
            const surface = document.querySelector('[data-project-binding-key="' + CSS.escape(bindingKey) + '"]');
            if (surface && isVisibleSurface(surface) && surfaceMountedMs == null) {
              surfaceMountedMs = now;
              const txt = surface.textContent || "";
              if (/TRANSCRIPT_MARKER_/.test(txt) && !txt.includes(expectedMarker)) staleContentSeen = true;
            }
            if (evictedMs == null && beforeKeys.some((k) => !curKeys.includes(k))) evictedMs = now;
            if (!veil && surface && isVisibleSurface(surface)) {
              const row = surface.querySelector('[data-session-row][data-session-id="' + CSS.escape(sessionId) + '"]')
                || surface.querySelector('[data-session-id="' + CSS.escape(sessionId) + '"]');
              if (row && isVisibleEl(row)) {
                if (chatRowVisibleMs == null) chatRowVisibleMs = now;
                if (!rowClicked) {
                  const target = row.querySelector('[role="button"], button') || row;
                  target.click();
                  rowClicked = true;
                }
              }
              if (rowClicked && hasDisplayedMarker(surface, expectedMarker)) {
                const composer = findUnobstructedComposer(surface);
                if (composer) {
                  const beforeVal = readComposerValue(composer);
                  setComposerValueReal(composer, beforeVal + "x");
                  const ok = (document.activeElement === composer || composer.contains(document.activeElement))
                    && readComposerValue(composer) === beforeVal + "x";
                  setComposerValueReal(composer, beforeVal);
                  if (ok) {
                    clickToEditableMs = performance.now() - t0;
                    break;
                  }
                }
              }
            }
            await new Promise((r) => requestAnimationFrame(r));
          }
          const longTasks = window.__longTasks.filter((t) => t.start >= t0);
          return {
            ok: clickToEditableMs != null,
            surfaceMountedMs: surfaceMountedMs == null ? null : Number(surfaceMountedMs.toFixed(1)),
            evictedMs: evictedMs == null ? null : Number(evictedMs.toFixed(1)),
            chatRowVisibleMs: chatRowVisibleMs == null ? null : Number(chatRowVisibleMs.toFixed(1)),
            clickToEditableMs: clickToEditableMs == null ? null : Number(clickToEditableMs.toFixed(1)),
            staleContentSeen,
            longTaskMaxMs: Number((longTasks.length ? Math.max(...longTasks.map((t) => t.dur)) : 0).toFixed(1)),
            longTaskSumMs: Number(longTasks.reduce((a, b) => a + b.dur, 0).toFixed(1)),
          };
        },
        async openChatRow(sessionId, expectedMarker, timeoutMs = 10000) {
          const t0 = performance.now();
          let clicked = false;
          while (performance.now() - t0 < timeoutMs) {
            const surfaces = [...document.querySelectorAll('[data-project-binding-key]')].filter(isVisibleSurface);
            const active = surfaces[0];
            if (active && !clicked) {
              const row = active.querySelector('[data-session-row][data-session-id="' + CSS.escape(sessionId) + '"]')
                || active.querySelector('[data-session-id="' + CSS.escape(sessionId) + '"]');
              if (row) {
                const target = row.querySelector('[role="button"], button') || row;
                target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, isPrimary: true }));
                target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
                target.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0, isPrimary: true }));
                target.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0 }));
                target.click();
                clicked = true;
              }
            }
            if (active && (active.textContent || "").includes(expectedMarker)) {
              return true;
            }
            await new Promise((r) => setTimeout(r, 40));
          }
          return false;
        },
      };
      return true;
    })()
  `);
}

async function waitHostQuiet(hosts, quietMs = 180, maxWaitMs = 4000) {
  const start = performance.now();
  let lastCount = hosts.reduce((acc, h) => acc + h.metrics.commands.length + h.metrics.projectSwitches + h.metrics.chatSubscribes, 0);
  let quietSince = performance.now();
  while (performance.now() - start < maxWaitMs) {
    await new Promise((r) => setTimeout(r, 25));
    const current = hosts.reduce((acc, h) => acc + h.metrics.commands.length + h.metrics.projectSwitches + h.metrics.chatSubscribes, 0);
    if (current !== lastCount) {
      lastCount = current;
      quietSince = performance.now();
    } else if (performance.now() - quietSince >= quietMs) {
      return Number((quietSince - start).toFixed(1));
    }
  }
  return Number((performance.now() - start).toFixed(1));
}

async function getPerfSnapshot(cdp) {
  const { metrics } = await cdp.send("Performance.getMetrics");
  const map = Object.fromEntries(metrics.map((m) => [m.name, m.value]));
  return {
    scriptMs: (map.ScriptDuration || 0) * 1000,
    layoutMs: (map.LayoutDuration || 0) * 1000,
    heapMB: (map.JSHeapUsedSize || 0) / (1024 * 1024),
    nodes: map.Nodes || 0,
  };
}

async function main() {
  const projA = makeProjectFixture({ id: "proj-a", displayName: "Alpha App", rootPath: "/Users/fixture/alpha-app", repoName: "alpha-app", tag: "ALPHA" });
  const projB = makeProjectFixture({ id: "proj-b", displayName: "Beta Service", rootPath: "/Users/fixture/beta-service", repoName: "beta-service", tag: "BETA" });
  const projX = makeProjectFixture({ id: "proj-x", displayName: "Cloud Repo", rootPath: "/home/runner/cloud-repo", repoName: "cloud-repo", tag: "CLOUDX" });
  // Same checkout rootPath on TWO different machines to prove zero path/store/draft/host collision
  const projSharedM1 = makeProjectFixture({ id: "proj-shared-m1", displayName: "Shared M1", rootPath: "/Users/fixture/shared-monorepo", repoName: "shared-path-m1", tag: "SHARED_M1" });
  const projSharedM2 = makeProjectFixture({ id: "proj-shared-m2", displayName: "Shared M2", rootPath: "/Users/fixture/shared-monorepo", repoName: "shared-path-m2", tag: "SHARED_M2" });

  const coldM1 = [];
  const coldM2 = [];
  for (let i = 1; i <= COLD_SAMPLES; i += 1) {
    const nn = String(i).padStart(2, "0");
    coldM1.push(makeProjectFixture({ id: `cold-m1-${nn}`, displayName: `Studio Cold ${nn}`, rootPath: `/Users/fixture/cold-m1-${nn}`, repoName: `cold-m1-${nn}`, tag: `CM1_${nn}` }));
    coldM2.push(makeProjectFixture({ id: `cold-m2-${nn}`, displayName: `Cloud Cold ${nn}`, rootPath: `/home/runner/cold-m2-${nn}`, repoName: `cold-m2-${nn}`, tag: `CM2_${nn}` }));
  }

  const host1 = startFakeSyncHost({
    machineName: "Studio Mac",
    hostDeviceId: "host-device-1",
    siteId: "host-site-1",
    projects: [projB, projA, projSharedM1, ...coldM1],
    activeProjectId: "proj-b",
    rttMs: RTT_MS,
    bwMBps: BW_MBPS,
  });
  const host2 = startFakeSyncHost({
    machineName: "Cloud Runner",
    hostDeviceId: "host-device-2",
    siteId: "host-site-2",
    projects: [projX, projSharedM2, ...coldM2],
    activeProjectId: "proj-x",
    rttMs: RTT_MS,
    bwMBps: BW_MBPS,
  });
  const allHosts = [host1, host2];

  const machines = [
    {
      machineKey: "mk-studio-mac",
      deviceId: "host-device-1",
      name: "Studio Mac",
      platform: "darwin",
      online: true,
      lastSeenAt: new Date().toISOString(),
    },
    {
      machineKey: "mk-cloud-runner",
      deviceId: "host-device-2",
      name: "Cloud Runner",
      platform: "linux",
      online: true,
      lastSeenAt: new Date().toISOString(),
    },
  ];
  const accountProjects = [projB, projA, projX, projSharedM1, projSharedM2, ...coldM1, ...coldM2].map((p) => ({
    id: `ap-${p.id}`,
    name: p.displayName,
    displayName: p.displayName,
    repoOwner: p.repoOwner,
    repoName: p.repoName,
    gitOriginUrl: `https://github.com/${p.repoOwner}/${p.repoName}`,
  }));

  const makeBinding = (targetId, runtimeName, p) => ({
    kind: "remote",
    key: `remote:${targetId}:${p.id}`,
    targetId,
    runtimeName,
    hostname: runtimeName,
    transport: "paired",
    projectId: p.id,
    rootPath: p.rootPath,
    displayName: p.displayName,
    gitOriginUrl: `https://github.com/${p.repoOwner}/${p.repoName}`,
    iconDataUrl: null,
  });

  const bindingB = makeBinding("env-machine-1", "Studio Mac", projB);
  const bindingA = makeBinding("env-machine-1", "Studio Mac", projA);
  const bindingX = makeBinding("env-machine-2", "Cloud Runner", projX);
  const bindingSharedM1 = makeBinding("env-machine-1", "Studio Mac", projSharedM1);
  const bindingSharedM2 = makeBinding("env-machine-2", "Cloud Runner", projSharedM2);
  const coldM1Bindings = coldM1.map((p) => makeBinding("env-machine-1", "Studio Mac", p));
  const coldM2Bindings = coldM2.map((p) => makeBinding("env-machine-2", "Cloud Runner", p));

  const chromeBin = resolveChromeBinary();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-web-switch-bench-"));
  const { server: staticServer, port: httpPort } = await startStaticServer();
  const origin = `http://127.0.0.1:${httpPort}`;
  const proc = launchChrome(chromeBin, profileDir);
  let cdp;

  try {
    cdp = await connectToChrome(proc);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Performance.enable");
    if (VERBOSE) {
      cdp.on("Runtime.consoleAPICalled", ({ type, args }) => {
        if (type === "error" || type === "warning") {
          console.error(`[browser ${type}]`, args.map((a) => a.value ?? a.description).join(" "));
        }
      });
    }

    const { jwt } = await setupInterception(cdp, httpPort, machines, accountProjects);
    await seedBrowserState(cdp, origin, jwt, {
      wsPort1: host1.port,
      wsPort2: host2.port,
      openBindings: [bindingB, bindingA, bindingX, bindingSharedM1, bindingSharedM2, ...coldM1Bindings, ...coldM2Bindings],
      activeBindingKey: bindingB.key,
    });

    // Boot onto Project B
    await cdp.send("Page.navigate", { url: `${origin}/work` });
    const booted = await waitForCondition(
      cdp,
      `Boolean(document.querySelector('[data-project-binding-key="${bindingB.key}"]') && !document.querySelector('[data-testid="project-transition-veil"]'))`,
      20_000,
    );
    if (!booted.ok) {
      const diag = await evalJs(cdp, `({ url: location.href, text: (document.body?.innerText || "").slice(0, 500) })`);
      throw new Error(`Failed to boot onto Project B: ${JSON.stringify(diag)}`);
    }

    await installBenchInstrumentation(cdp);

    // Open primary chat in Project B, Project A, and Project X once to warm them up
    const openedB = await evalJs(cdp, `window.__switchBench.openChatRow("proj-b-chat-1", "TRANSCRIPT_MARKER_BETA_READY")`);
    if (!openedB) throw new Error("Could not open primary chat in Project B");
    await waitHostQuiet(allHosts, 200);

    // Cold open Project A (first visit) and select its primary chat
    host1.metrics.resetWindow();
    const coldAStart = performance.now();
    await evalJs(cdp, `(() => {
      const tab = [...document.querySelectorAll('.ade-shell-project-tab')].find((el) => (el.getAttribute('title') || el.textContent || '').includes('Alpha App'));
      if (!tab) throw new Error('Alpha App tab missing');
      tab.click();
    })()`);
    const openedA = await evalJs(cdp, `window.__switchBench.openChatRow("proj-a-chat-1", "TRANSCRIPT_MARKER_ALPHA_READY")`);
    if (!openedA) throw new Error("Could not open primary chat in Project A");
    const coldAMs = Number((performance.now() - coldAStart).toFixed(1));
    await waitHostQuiet(allHosts, 200);
    const coldAWork = host1.metrics.snapshotWindow();

    // Cold open Project X on Machine 2 and select its primary chat
    host2.metrics.resetWindow();
    const coldXStart = performance.now();
    await evalJs(cdp, `(() => {
      const tab = [...document.querySelectorAll('.ade-shell-project-tab')].find((el) => (el.getAttribute('title') || el.textContent || '').includes('Cloud Repo'));
      if (!tab) throw new Error('Cloud Repo tab missing');
      tab.click();
    })()`);
    const openedX = await evalJs(cdp, `window.__switchBench.openChatRow("proj-x-chat-1", "TRANSCRIPT_MARKER_CLOUDX_READY")`);
    if (!openedX) throw new Error("Could not open primary chat in Project X");
    const coldXMs = Number((performance.now() - coldXStart).toFixed(1));
    await waitHostQuiet(allHosts, 200);
    const coldXWork = host2.metrics.snapshotWindow();

    // Return to Project B so we start cleanly on B for B -> A -> B
    await evalJs(cdp, `window.__switchBench.clickTabAndMeasure("Beta Service", "${bindingB.key}", "TRANSCRIPT_MARKER_BETA_READY")`);
    await waitHostQuiet(allHosts, 250);

    // ---------- Scenario 1: Same-Machine Warm Project Switching B -> A -> B ----------
    const sameMachineSamples = [];
    for (let cycle = 1; cycle <= CYCLES; cycle += 1) {
      for (const step of [
        { label: "B->A", name: "Alpha App", key: bindingA.key, projectId: "proj-a", marker: "TRANSCRIPT_MARKER_ALPHA_READY" },
        { label: "A->B", name: "Beta Service", key: bindingB.key, projectId: "proj-b", marker: "TRANSCRIPT_MARKER_BETA_READY" },
      ]) {
        host1.metrics.resetWindow();
        host2.metrics.resetWindow();
        const tClick = performance.now();
        const result = await evalJs(
          cdp,
          `window.__switchBench.clickTabAndMeasure(${JSON.stringify(step.name)}, ${JSON.stringify(step.key)}, ${JSON.stringify(step.marker)})`,
        );
        const quietAfterClickMs = await waitHostQuiet([host1], 180, 3000);
        const settledMs = Number(Math.max(result.clickToEditableMs, performance.now() - tClick - 180).toFixed(1));
        const work = host1.metrics.snapshotWindow();
        const wrongHostWork = host2.metrics.snapshotWindow();
        sameMachineSamples.push({
          cycle,
          direction: step.label,
          prelimRenderMs: result.prelimRenderMs,
          clickToEditableMs: result.clickToEditableMs,
          usableMs: result.clickToEditableMs,
          settledMs,
          veilSeen: result.veilSeen,
          surfaceRemounted: result.surfaceRemounted,
          domMutations: result.domMutations,
          wrongHostCommands: wrongHostWork.commandCount,
          ...work,
          quietAfterClickMs,
        });
      }
    }

    // ---------- Scenario 2: Cross-Machine Warm Project Switching M1:B -> M2:X -> M1:B ----------
    const crossMachineSamples = [];
    for (let cycle = 1; cycle <= CYCLES; cycle += 1) {
      for (const step of [
        { label: "M1:B->M2:X", name: "Cloud Repo", key: bindingX.key, host: "Cloud Runner", marker: "TRANSCRIPT_MARKER_CLOUDX_READY" },
        { label: "M2:X->M1:B", name: "Beta Service", key: bindingB.key, host: "Studio Mac", marker: "TRANSCRIPT_MARKER_BETA_READY" },
      ]) {
        host1.metrics.resetWindow();
        host2.metrics.resetWindow();
        const tClick = performance.now();
        const result = await evalJs(
          cdp,
          `window.__switchBench.clickTabAndMeasure(${JSON.stringify(step.name)}, ${JSON.stringify(step.key)}, ${JSON.stringify(step.marker)})`,
        );
        await waitHostQuiet(allHosts, 180, 3000);
        const settledMs = Number(Math.max(result.clickToEditableMs, performance.now() - tClick - 180).toFixed(1));
        const w1 = host1.metrics.snapshotWindow();
        const w2 = host2.metrics.snapshotWindow();
        const wrongHostCommands = step.host === "Cloud Runner" ? w1.commandCount : w2.commandCount;
        crossMachineSamples.push({
          cycle,
          direction: step.label,
          prelimRenderMs: result.prelimRenderMs,
          clickToEditableMs: result.clickToEditableMs,
          usableMs: result.clickToEditableMs,
          settledMs,
          veilSeen: result.veilSeen,
          surfaceRemounted: result.surfaceRemounted,
          domMutations: result.domMutations,
          wrongHostCommands,
          commandCount: w1.commandCount + w2.commandCount,
          projectSwitches: w1.projectSwitches + w2.projectSwitches,
          chatSubscribes: w1.chatSubscribes + w2.chatSubscribes,
          bytesSentToClient: w1.bytesSentToClient + w2.bytesSentToClient,
        });
      }
    }

    // ---------- Scenario 3: Stale-data convergence + Persisted Draft Correctness ----------
    await evalJs(cdp, `window.__switchBench.clickTabAndMeasure("Alpha App", "${bindingA.key}", "TRANSCRIPT_MARKER_ALPHA_READY")`);
    await waitHostQuiet([host1], 200);

    // Type a real draft in Alpha, switch to Beta, verify no bleed, type Beta draft, verify persistence both ways
    const draftA = `DRAFT_ALPHA_${Date.now()}`;
    const draftB = `DRAFT_BETA_${Date.now()}`;
    await evalJs(cdp, `window.__switchBench.setActiveDraft(${JSON.stringify(bindingA.key)}, ${JSON.stringify(draftA)})`);
    const liveMarker = `PARKED_UPDATE_CONVERGED_${Date.now()}`;
    host1.appendParkedUpdate("proj-b", liveMarker);
    const staleReturnStart = performance.now();
    const staleReturnInstant = await evalJs(
      cdp,
      `window.__switchBench.clickTabAndMeasure("Beta Service", "${bindingB.key}", "TRANSCRIPT_MARKER_BETA_READY")`,
    );
    const draftSeenOnBAfterA = await evalJs(cdp, `window.__switchBench.readActiveDraft(${JSON.stringify(bindingB.key)})`);
    const converged = await waitForCondition(
      cdp,
      `(() => {
        const el = document.querySelector('[data-project-binding-key="${bindingB.key}"]');
        return Boolean(el && !el.hasAttribute('data-ade-surface-hidden') && (el.textContent || '').includes(${JSON.stringify(liveMarker)}));
      })()`,
      6_000,
      20,
    );
    const staleConvergenceMs = Number((performance.now() - staleReturnStart).toFixed(1));
    await evalJs(cdp, `window.__switchBench.setActiveDraft(${JSON.stringify(bindingB.key)}, ${JSON.stringify(draftB)})`);
    await evalJs(cdp, `window.__switchBench.clickTabAndMeasure("Alpha App", "${bindingA.key}", "TRANSCRIPT_MARKER_ALPHA_READY")`);
    const draftASurvived = await evalJs(cdp, `window.__switchBench.readActiveDraft(${JSON.stringify(bindingA.key)})`);
    await evalJs(cdp, `window.__switchBench.setActiveDraft(${JSON.stringify(bindingA.key)}, "")`);
    await evalJs(cdp, `window.__switchBench.clickTabAndMeasure("Beta Service", "${bindingB.key}", "TRANSCRIPT_MARKER_BETA_READY")`);
    const draftBSurvived = await evalJs(cdp, `window.__switchBench.readActiveDraft(${JSON.stringify(bindingB.key)})`);
    await evalJs(cdp, `window.__switchBench.setActiveDraft(${JSON.stringify(bindingB.key)}, "")`);
    const persistedDraftsOk = draftSeenOnBAfterA === "" && draftASurvived === draftA && draftBSurvived === draftB;

    // ---------- Scenario 3b: Hidden-Tab Idle & Invalidation Audit ----------
    await waitHostQuiet(allHosts, 450);
    host1.metrics.resetWindow();
    host2.metrics.resetWindow();
    await new Promise((r) => setTimeout(r, 1200));
    const idleParkedCmds = [...host1.metrics.commands, ...host2.metrics.commands]
      .filter((c) => !(c.host === "Studio Mac" && c.projectId === "proj-b"))
      .map((c) => `${c.host}:${c.projectId}:${c.action}`);
    host1.metrics.resetWindow();
    host2.metrics.resetWindow();
    host1.emitInvalidation("proj-a");
    host2.emitInvalidation("proj-x");
    await new Promise((r) => setTimeout(r, 500));
    const parkedInvalidationCmds = [...host1.metrics.commands, ...host2.metrics.commands]
      .filter((c) => !(c.host === "Studio Mac" && c.projectId === "proj-b"))
      .map((c) => `${c.host}:${c.projectId}:${c.action}`);

    // ---------- Scenario 4: Mid-switch send (with host acceptance timing) & Rapid Switch Cancellation ----------
    await waitHostQuiet([host1], 200);
    host1.metrics.messagesSentByProject.clear();
    host1.metrics.sendEvents.length = 0;
    const midSwitchMarker = `MID_SWITCH_SEND_${Date.now()}`;
    const midSwitchClickStart = performance.now();
    const midSwitchSend = await evalJs(cdp, `
      (async () => {
        const tabs = [...document.querySelectorAll('.ade-shell-project-tab')];
        const tabA = tabs.find((el) => (el.getAttribute('title') || el.textContent || '').includes('Alpha App'));
        if (!tabA) return { ok: false, error: 'Alpha App tab missing' };
        tabA.scrollIntoView({ inline: "center", block: "nearest" });
        const tClick = performance.now();
        tabA.click();
        // Wait 5ms (well inside the ${RTT_MS}ms RTT switch window!) and fire a pinned send to Project A
        await new Promise((r) => setTimeout(r, 5));
        const tSend = performance.now();
        try {
          const res = await window.ade.agentChat.send(
            { sessionId: "proj-a-chat-1", prompt: ${JSON.stringify(midSwitchMarker)}, text: ${JSON.stringify(midSwitchMarker)} },
            ${JSON.stringify(bindingA)},
          );
          const tRes = performance.now();
          return {
            ok: true,
            res,
            clickToResultMs: Number((tRes - tClick).toFixed(1)),
            sendToResultMs: Number((tRes - tSend).toFixed(1)),
          };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      })()
    `);
    await waitHostQuiet([host1], 200);
    const sendEv = host1.metrics.sendEvents.find((e) => e.text === midSwitchMarker) ?? null;
    const clickToHostAcceptMs = sendEv ? Number((sendEv.acceptedAtMs - midSwitchClickStart).toFixed(1)) : null;
    const midSwitchLandedOnA = (host1.metrics.messagesSentByProject.get("proj-a") ?? []).includes(midSwitchMarker);
    const midSwitchLeakedToB = (host1.metrics.messagesSentByProject.get("proj-b") ?? []).includes(midSwitchMarker);

    // Rapid switch cancellation: A -> B -> A within 15ms while B's switch is still in flight
    const rapidCancel = await evalJs(cdp, `
      (async () => {
        const tabs = [...document.querySelectorAll('.ade-shell-project-tab')];
        const tabB = tabs.find((el) => (el.getAttribute('title') || el.textContent || '').includes('Beta Service'));
        const tabA = tabs.find((el) => (el.getAttribute('title') || el.textContent || '').includes('Alpha App'));
        if (!tabA || !tabB) return { ok: false, error: 'tabs missing' };
        tabB.click();
        await new Promise((r) => setTimeout(r, 15));
        tabA.click();
        return { ok: true };
      })()
    `);
    await waitHostQuiet([host1], 250);
    const rapidCancelState = await evalJs(cdp, `
      (() => {
        const visible = [...document.querySelectorAll('[data-project-binding-key]')].filter((el) => !el.hasAttribute('data-ade-surface-hidden'));
        return {
          visibleKeys: visible.map((el) => el.getAttribute('data-project-binding-key')),
          hasAlphaMarker: visible.some((el) => (el.textContent || '').includes('TRANSCRIPT_MARKER_ALPHA_READY')),
        };
      })()
    `);
    const rapidCancelHostProjectId = host1.activeProjectId;

    // ---------- Scenario 4b: Same Path, Different Machines Isolation ----------
    host1.metrics.resetWindow();
    host2.metrics.resetWindow();
    const sharedM1Open = await evalJs(cdp, `window.__switchBench.openColdAndMeasure("Shared M1", ${JSON.stringify(bindingSharedM1.key)}, "proj-shared-m1-chat-1", "TRANSCRIPT_MARKER_SHARED_M1_READY")`);
    await waitHostQuiet(allHosts, 200);
    await evalJs(cdp, `window.__switchBench.setActiveDraft(${JSON.stringify(bindingSharedM1.key)}, "SHARED_M1_DRAFT")`);
    const sharedM2Open = await evalJs(cdp, `window.__switchBench.openColdAndMeasure("Shared M2", ${JSON.stringify(bindingSharedM2.key)}, "proj-shared-m2-chat-1", "TRANSCRIPT_MARKER_SHARED_M2_READY")`);
    await waitHostQuiet(allHosts, 450);
    const sharedM2Draft = await evalJs(cdp, `window.__switchBench.readActiveDraft(${JSON.stringify(bindingSharedM2.key)})`);
    await evalJs(cdp, `window.__switchBench.setActiveDraft(${JSON.stringify(bindingSharedM2.key)}, "SHARED_M2_DRAFT")`);
    await waitHostQuiet(allHosts, 250);
    host1.metrics.resetWindow();
    host2.metrics.resetWindow();
    const sharedBackToM1 = await evalJs(cdp, `window.__switchBench.clickTabAndMeasure("Shared M1", ${JSON.stringify(bindingSharedM1.key)}, "TRANSCRIPT_MARKER_SHARED_M1_READY")`);
    const sharedM1DraftSurvived = await evalJs(cdp, `window.__switchBench.readActiveDraft(${JSON.stringify(bindingSharedM1.key)})`);
    await waitHostQuiet(allHosts, 250);
    const sharedWrongHostCmds = [
      ...host2.metrics.commands.filter((c) => c.projectId === "proj-shared-m1"),
      ...host1.metrics.commands.filter((c) => c.projectId === "proj-shared-m2"),
      ...host2.metrics.commands,
    ].map((c) => `${c.host}:${c.projectId}:${c.action}`);
    await evalJs(cdp, `window.__switchBench.setActiveDraft(${JSON.stringify(bindingSharedM1.key)}, "")`);
    const samePathDifferentMachinesDetails = {
      sharedM1OpenOk: sharedM1Open.ok,
      sharedM2OpenOk: sharedM2Open.ok,
      sharedM2Draft,
      sharedM1DraftSurvived,
      sharedWrongHostCmds,
      sharedBackToM1Editable: sharedBackToM1.inputProbeVerified,
    };
    const samePathDifferentMachinesOk = Boolean(
      sharedM1Open.ok
      && sharedM2Open.ok
      && sharedM2Draft === ""
      && sharedM1DraftSurvived === "SHARED_M1_DRAFT"
      && sharedWrongHostCmds.length === 0
      && sharedBackToM1.inputProbeVerified,
    );

    // ---------- Scenario 5: 10x Paired Cold Opens at Warm Cap + Bounds & Memory ----------
    const coldSameMachine = [];
    for (let i = 0; i < coldM1.length; i += 1) {
      const p = coldM1[i];
      const b = coldM1Bindings[i];
      host1.metrics.resetWindow();
      host2.metrics.resetWindow();
      const perfBefore = await getPerfSnapshot(cdp);
      const res = await evalJs(cdp, `window.__switchBench.openColdAndMeasure(${JSON.stringify(p.displayName)}, ${JSON.stringify(b.key)}, ${JSON.stringify(`${p.id}-chat-1`)}, ${JSON.stringify(`TRANSCRIPT_MARKER_${p.tag}_READY`)})`);
      await waitHostQuiet(allHosts, 180, 3000);
      const perfAfter = await getPerfSnapshot(cdp);
      const allCmds = [...host1.metrics.commands, ...host2.metrics.commands];
      const foreignCmds = allCmds.filter((c) => c.host !== "Studio Mac" || c.projectId !== p.id);
      coldSameMachine.push({
        name: p.displayName,
        ...res,
        scriptMs: Number((perfAfter.scriptMs - perfBefore.scriptMs).toFixed(1)),
        totalCmds: allCmds.length,
        foreignCmdCount: foreignCmds.length,
        foreignCmds: foreignCmds.map((c) => `${c.host}:${c.projectId}:${c.action}`),
      });
    }
    const coldCrossMachine = [];
    for (let i = 0; i < coldM2.length; i += 1) {
      const p = coldM2[i];
      const b = coldM2Bindings[i];
      host1.metrics.resetWindow();
      host2.metrics.resetWindow();
      const perfBefore = await getPerfSnapshot(cdp);
      const res = await evalJs(cdp, `window.__switchBench.openColdAndMeasure(${JSON.stringify(p.displayName)}, ${JSON.stringify(b.key)}, ${JSON.stringify(`${p.id}-chat-1`)}, ${JSON.stringify(`TRANSCRIPT_MARKER_${p.tag}_READY`)})`);
      await waitHostQuiet(allHosts, 180, 3000);
      const perfAfter = await getPerfSnapshot(cdp);
      const allCmds = [...host1.metrics.commands, ...host2.metrics.commands];
      const foreignCmds = allCmds.filter((c) => c.host !== "Cloud Runner" || c.projectId !== p.id);
      coldCrossMachine.push({
        name: p.displayName,
        ...res,
        scriptMs: Number((perfAfter.scriptMs - perfBefore.scriptMs).toFixed(1)),
        totalCmds: allCmds.length,
        foreignCmdCount: foreignCmds.length,
        foreignCmds: foreignCmds.map((c) => `${c.host}:${c.projectId}:${c.action}`),
      });
    }

    const perfMetrics = await cdp.send("Performance.getMetrics");
    const heapBytes = perfMetrics.metrics.find((m) => m.name === "JSHeapUsedSize")?.value ?? 0;
    const domNodes = perfMetrics.metrics.find((m) => m.name === "Nodes")?.value ?? 0;
    const finalMountedSurfaces = await evalJs(cdp, `window.__switchBench.mountedSurfaceKeys()`);

    // ---------- Scenario 6: Account Sign-Out / Surface Unmount Isolation ----------
    await evalJs(cdp, `(async () => { await window.ade?.account?.signOut?.(); })()`);
    const signedOutCleared = await waitForCondition(
      cdp,
      `document.querySelectorAll('[data-project-binding-key]').length === 0`,
      5_000,
      25,
    );
    const surfacesAfterSignOut = await evalJs(cdp, `document.querySelectorAll('[data-project-binding-key]').length`);

    const summarizeCold = (arr) => ({
      samples: arr.length,
      clickToEditableMs: summarize(arr.map((x) => x.clickToEditableMs).filter((v) => v != null)),
      surfaceMountedMs: summarize(arr.map((x) => x.surfaceMountedMs).filter((v) => v != null)),
      evictedMs: summarize(arr.map((x) => x.evictedMs).filter((v) => v != null)),
      scriptMs: summarize(arr.map((x) => x.scriptMs)),
      longTaskMaxMs: summarize(arr.map((x) => x.longTaskMaxMs)),
      avgCommands: arr.length ? Number((arr.reduce((a, b) => a + b.totalCmds, 0) / arr.length).toFixed(1)) : 0,
      totalForeignCommands: arr.reduce((a, b) => a + b.foreignCmdCount, 0),
      sampleForeignCommands: arr.flatMap((x) => x.foreignCmds).slice(0, 8),
      staleContentCount: arr.filter((x) => x.staleContentSeen).length,
    });

    const report = {
      config: { distDir: DIST_DIR, cycles: CYCLES, coldSamples: COLD_SAMPLES, rttMs: RTT_MS, bwMBps: BW_MBPS },
      coldBootstrapOpens: {
        alphaFirstVisitMs: coldAMs,
        alphaFirstVisitWork: coldAWork,
        cloudXFirstVisitMs: coldXMs,
        cloudXFirstVisitWork: coldXWork,
        sameMachineColdAtCap: summarizeCold(coldSameMachine),
        crossMachineColdAtCap: summarizeCold(coldCrossMachine),
      },
      sameMachineWarm: {
        switches: sameMachineSamples.length,
        prelimRenderMs: summarize(sameMachineSamples.map((s) => s.prelimRenderMs)),
        clickToEditableMs: summarize(sameMachineSamples.map((s) => s.clickToEditableMs)),
        usableMs: summarize(sameMachineSamples.map((s) => s.clickToEditableMs)),
        settledMs: summarize(sameMachineSamples.map((s) => s.settledMs)),
        veilSeenCount: sameMachineSamples.filter((s) => s.veilSeen).length,
        remountCount: sameMachineSamples.filter((s) => s.surfaceRemounted).length,
        wrongHostCommands: sameMachineSamples.reduce((a, s) => a + s.wrongHostCommands, 0),
        avgCommands: Number((sameMachineSamples.reduce((a, s) => a + s.commandCount, 0) / sameMachineSamples.length).toFixed(1)),
        avgProjectSwitches: Number((sameMachineSamples.reduce((a, s) => a + s.projectSwitches, 0) / sameMachineSamples.length).toFixed(2)),
        avgChatSubscribes: Number((sameMachineSamples.reduce((a, s) => a + s.chatSubscribes, 0) / sameMachineSamples.length).toFixed(2)),
        avgBytesFromHost: Math.round(sameMachineSamples.reduce((a, s) => a + s.bytesSentToClient, 0) / sameMachineSamples.length),
        avgDomMutations: Math.round(sameMachineSamples.reduce((a, s) => a + s.domMutations, 0) / sameMachineSamples.length),
        sampleActionBreakdown: sameMachineSamples[sameMachineSamples.length - 1]?.byAction ?? {},
      },
      crossMachineWarm: {
        switches: crossMachineSamples.length,
        prelimRenderMs: summarize(crossMachineSamples.map((s) => s.prelimRenderMs)),
        clickToEditableMs: summarize(crossMachineSamples.map((s) => s.clickToEditableMs)),
        usableMs: summarize(crossMachineSamples.map((s) => s.clickToEditableMs)),
        settledMs: summarize(crossMachineSamples.map((s) => s.settledMs)),
        veilSeenCount: crossMachineSamples.filter((s) => s.veilSeen).length,
        remountCount: crossMachineSamples.filter((s) => s.surfaceRemounted).length,
        wrongHostCommands: crossMachineSamples.reduce((a, s) => a + s.wrongHostCommands, 0),
        avgCommands: Number((crossMachineSamples.reduce((a, s) => a + s.commandCount, 0) / crossMachineSamples.length).toFixed(1)),
        avgProjectSwitches: Number((crossMachineSamples.reduce((a, s) => a + s.projectSwitches, 0) / crossMachineSamples.length).toFixed(2)),
        avgChatSubscribes: Number((crossMachineSamples.reduce((a, s) => a + s.chatSubscribes, 0) / crossMachineSamples.length).toFixed(2)),
        avgBytesFromHost: Math.round(crossMachineSamples.reduce((a, s) => a + s.bytesSentToClient, 0) / crossMachineSamples.length),
        avgDomMutations: Math.round(crossMachineSamples.reduce((a, s) => a + s.domMutations, 0) / crossMachineSamples.length),
      },
      staleConvergence: {
        prelimRenderMs: staleReturnInstant.prelimRenderMs,
        clickToEditableMs: staleReturnInstant.clickToEditableMs,
        veilSeen: staleReturnInstant.veilSeen,
        remounted: staleReturnInstant.surfaceRemounted,
        converged: converged.ok,
        dataConvergenceMs: staleConvergenceMs,
      },
      correctnessProbes: {
        persistedDraftsOk,
        samePathDifferentMachinesOk,
        samePathDifferentMachinesDetails,
        sharedWrongHostCmds: sharedWrongHostCmds.length,
        idleParkedCommands: idleParkedCmds,
        parkedInvalidationCommands: parkedInvalidationCmds,
        midSwitchSendOk: midSwitchSend.ok && midSwitchLandedOnA && !midSwitchLeakedToB,
        midSwitchSendError: midSwitchSend.error ?? null,
        midSwitchClickToHostAcceptMs: clickToHostAcceptMs,
        midSwitchClickToResultMs: midSwitchSend.clickToResultMs ?? null,
        midSwitchSendToResultMs: midSwitchSend.sendToResultMs ?? null,
        midSwitchLandedOnA,
        midSwitchLeakedToB,
        rapidCancelOk: rapidCancel.ok && rapidCancelState.visibleKeys.length === 1 && rapidCancelState.visibleKeys[0] === bindingA.key && rapidCancelState.hasAlphaMarker && rapidCancelHostProjectId === "proj-a",
        rapidCancelVisibleKeys: rapidCancelState.visibleKeys,
        rapidCancelHostProjectId,
        accountSignOutUnmountedAllSurfaces: signedOutCleared.ok && surfacesAfterSignOut === 0,
      },
      memoryAndBounds: {
        mountedSurfaceCountAtCap: finalMountedSurfaces.length,
        mountedSurfaces: finalMountedSurfaces,
        jsHeapUsedMB: Number((heapBytes / (1024 * 1024)).toFixed(1)),
        domNodes,
      },
    };

    if (JSON_OUTPUT) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log("=== DAEX Web Project Switching Benchmark (Tightened Audit) ===");
      console.log(`Config: dist=${DIST_DIR} | cycles=${CYCLES} (${CYCLES * 2} warm/mode) | coldSamples=${COLD_SAMPLES}/mode | rtt=${RTT_MS}ms | bw=${BW_MBPS}MB/s`);
      console.log("\n[1] Same-Machine Warm Switching (Studio Mac: B <-> A)");
      console.log(`  Prelim render:    p50=${report.sameMachineWarm.prelimRenderMs.p50}ms  p95=${report.sameMachineWarm.prelimRenderMs.p95}ms`);
      console.log(`  Click->Editable:  p50=${report.sameMachineWarm.clickToEditableMs.p50}ms  p95=${report.sameMachineWarm.clickToEditableMs.p95}ms  max=${report.sameMachineWarm.clickToEditableMs.max}ms  mean=${report.sameMachineWarm.clickToEditableMs.mean}ms`);
      console.log(`  Click->Settled:   p50=${report.sameMachineWarm.settledMs.p50}ms  p95=${report.sameMachineWarm.settledMs.p95}ms  max=${report.sameMachineWarm.settledMs.max}ms`);
      console.log(`  Veil: ${report.sameMachineWarm.veilSeenCount}/${report.sameMachineWarm.switches} | Remounts: ${report.sameMachineWarm.remountCount}/${report.sameMachineWarm.switches} | WrongHostCmds: ${report.sameMachineWarm.wrongHostCommands}`);
      console.log(`  Work/switch: cmds=${report.sameMachineWarm.avgCommands}  switches=${report.sameMachineWarm.avgProjectSwitches}  chatSubs=${report.sameMachineWarm.avgChatSubscribes}  bytes=${report.sameMachineWarm.avgBytesFromHost}  domMutations=${report.sameMachineWarm.avgDomMutations}`);
      console.log(`  Action breakdown (last switch):`, JSON.stringify(report.sameMachineWarm.sampleActionBreakdown));
      console.log("\n[2] Cross-Machine Warm Switching (Studio Mac: B <-> Cloud Runner: X)");
      console.log(`  Prelim render:    p50=${report.crossMachineWarm.prelimRenderMs.p50}ms  p95=${report.crossMachineWarm.prelimRenderMs.p95}ms`);
      console.log(`  Click->Editable:  p50=${report.crossMachineWarm.clickToEditableMs.p50}ms  p95=${report.crossMachineWarm.clickToEditableMs.p95}ms  max=${report.crossMachineWarm.clickToEditableMs.max}ms  mean=${report.crossMachineWarm.clickToEditableMs.mean}ms`);
      console.log(`  Click->Settled:   p50=${report.crossMachineWarm.settledMs.p50}ms  p95=${report.crossMachineWarm.settledMs.p95}ms  max=${report.crossMachineWarm.settledMs.max}ms`);
      console.log(`  Veil: ${report.crossMachineWarm.veilSeenCount}/${report.crossMachineWarm.switches} | Remounts: ${report.crossMachineWarm.remountCount}/${report.crossMachineWarm.switches} | WrongHostCmds: ${report.crossMachineWarm.wrongHostCommands}`);
      console.log(`  Work/switch: cmds=${report.crossMachineWarm.avgCommands}  switches=${report.crossMachineWarm.avgProjectSwitches}  chatSubs=${report.crossMachineWarm.avgChatSubscribes}  bytes=${report.crossMachineWarm.avgBytesFromHost}  domMutations=${report.crossMachineWarm.avgDomMutations}`);
      console.log("\n[3] Stale-Data Convergence & Persisted Drafts");
      console.log(`  Click->Editable=${report.staleConvergence.clickToEditableMs}ms (prelim=${report.staleConvergence.prelimRenderMs}ms) | veil=${report.staleConvergence.veilSeen} | remounted=${report.staleConvergence.remounted} | dataConvergence=${report.staleConvergence.dataConvergenceMs}ms (converged=${report.staleConvergence.converged})`);
      console.log(`  Persisted drafts A<->B: ok=${report.correctnessProbes.persistedDraftsOk}`);
      console.log("\n[4] Isolation, Hidden-Tab Audit & Correctness Probes");
      console.log(`  Hidden-tab idle 1.2s parked cmds: ${report.correctnessProbes.idleParkedCommands.length} (${JSON.stringify(report.correctnessProbes.idleParkedCommands)})`);
      console.log(`  Hidden-tab parked invalidation cmds: ${report.correctnessProbes.parkedInvalidationCommands.length} (${JSON.stringify(report.correctnessProbes.parkedInvalidationCommands)})`);
      console.log(`  Same path / different machines: ok=${report.correctnessProbes.samePathDifferentMachinesOk} (wrongHostCmds=${report.correctnessProbes.sharedWrongHostCmds})`);
      console.log(`  Mid-switch send: ok=${report.correctnessProbes.midSwitchSendOk} (hostAccept=${report.correctnessProbes.midSwitchClickToHostAcceptMs}ms, clickToResult=${report.correctnessProbes.midSwitchClickToResultMs}ms, sendToResult=${report.correctnessProbes.midSwitchSendToResultMs}ms, landedOnA=${report.correctnessProbes.midSwitchLandedOnA}, leakedToB=${report.correctnessProbes.midSwitchLeakedToB}${report.correctnessProbes.midSwitchSendError ? `, err=${report.correctnessProbes.midSwitchSendError}` : ""})`);
      console.log(`  Rapid A->B->A (15ms): ok=${report.correctnessProbes.rapidCancelOk} (visible=${report.correctnessProbes.rapidCancelVisibleKeys.join(",")}, hostActive=${report.correctnessProbes.rapidCancelHostProjectId})`);
      console.log(`  Sign-out unmounts all surfaces: ok=${report.correctnessProbes.accountSignOutUnmountedAllSurfaces}`);
      console.log("\n[5] Paired Cold Opens at Warm Cap & Bounded Memory");
      console.log(`  Same-Machine Cold (n=${report.coldBootstrapOpens.sameMachineColdAtCap.samples}): Click->Editable p50=${report.coldBootstrapOpens.sameMachineColdAtCap.clickToEditableMs.p50}ms p95=${report.coldBootstrapOpens.sameMachineColdAtCap.clickToEditableMs.p95}ms | surface=${report.coldBootstrapOpens.sameMachineColdAtCap.surfaceMountedMs.p50}ms | script=${report.coldBootstrapOpens.sameMachineColdAtCap.scriptMs.p50}ms | longTaskMax=${report.coldBootstrapOpens.sameMachineColdAtCap.longTaskMaxMs.p50}ms | cmds=${report.coldBootstrapOpens.sameMachineColdAtCap.avgCommands} | foreign=${report.coldBootstrapOpens.sameMachineColdAtCap.totalForeignCommands} | stale=${report.coldBootstrapOpens.sameMachineColdAtCap.staleContentCount}`);
      console.log(`  Cross-Machine Cold (n=${report.coldBootstrapOpens.crossMachineColdAtCap.samples}): Click->Editable p50=${report.coldBootstrapOpens.crossMachineColdAtCap.clickToEditableMs.p50}ms p95=${report.coldBootstrapOpens.crossMachineColdAtCap.clickToEditableMs.p95}ms | surface=${report.coldBootstrapOpens.crossMachineColdAtCap.surfaceMountedMs.p50}ms | script=${report.coldBootstrapOpens.crossMachineColdAtCap.scriptMs.p50}ms | longTaskMax=${report.coldBootstrapOpens.crossMachineColdAtCap.longTaskMaxMs.p50}ms | cmds=${report.coldBootstrapOpens.crossMachineColdAtCap.avgCommands} | foreign=${report.coldBootstrapOpens.crossMachineColdAtCap.totalForeignCommands} | stale=${report.coldBootstrapOpens.crossMachineColdAtCap.staleContentCount}`);
      console.log(`  Mounted surfaces at cap: ${report.memoryAndBounds.mountedSurfaceCountAtCap} | JS Heap: ${report.memoryAndBounds.jsHeapUsedMB} MB | DOM nodes: ${report.memoryAndBounds.domNodes}`);
    }
  } finally {
    try { cdp?.close(); } catch {}
    try { proc.kill("SIGTERM"); } catch {}
    staticServer.close();
    host1.close();
    host2.close();
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
