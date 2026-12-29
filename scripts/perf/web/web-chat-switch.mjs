#!/usr/bin/env node
/**
 * Repeatable end-to-end DAEX Web chat-switch & large-transcript-open benchmark.
 *
 * Drives the real built `apps/desktop/dist/web-client` bundle in headless Chrome
 * over CDP against two local fake DAEX sync hosts speaking the real wire protocol
 * (`hello` / `hello_ok`, `chat_subscribe`, `command` / `command_result`, live
 * `chat_event` streams) with configurable network RTT + downstream bandwidth.
 *
 * Measures click-to-usable-content (target message visible + no cold skeleton +
 * previous chat gone + interactive composer ready) across:
 *   1. Work — cold switches into medium/large/xl existing chats (10+ samples)
 *   2. Work — warm switches back to visited existing chats (10+ samples, quick + post-TTL)
 *   3. Work — rapid A -> B -> C switch correctness & latency
 *   4. Chats — cold switches into medium/large existing personal chats across 2 machines (10+ samples)
 *   5. Chats — warm switches back to visited personal chats (same-machine + cross-machine, 10+ samples)
 *   6. Chats — rapid A -> B -> C switch correctness & latency
 *
 * Usage:
 *   npm --prefix apps/desktop run build:webclient
 *   node scripts/perf/web/web-chat-switch.mjs [--rtt 90] [--bw 4] [--samples 10] [--dist <dir>] [--json]
 */
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "../../..");
const require = createRequire(path.join(repoRoot, "apps/desktop/package.json"));
const { WebSocketServer } = require("ws");

const argv = process.argv.slice(2);
function optionValue(name, fallback) {
  const index = argv.indexOf(name);
  if (index < 0) return fallback;
  const next = argv[index + 1];
  if (next === undefined || next.startsWith("--")) throw new Error(`${name} requires a value`);
  return next;
}

const DIST_DIR = path.resolve(optionValue("--dist", path.join(repoRoot, "apps/desktop/dist/web-client")));
const RTT_MS = Math.max(0, Number(optionValue("--rtt", "90")));
const BW_MBPS = Math.max(0, Number(optionValue("--bw", "4"))); // MB/s downstream; 0 = unlimited
const WARM_SAMPLES = Math.max(2, Number(optionValue("--samples", "20")));
const POST_TTL_WAIT_MS = Math.max(0, Number(optionValue("--post-ttl-wait-ms", "5500")));
const QUIET_WINDOW_MS = Math.max(180, Number(optionValue("--quiet-ms", String(Math.max(180, RTT_MS * 2)))));
const QUIET_MAX_WAIT_MS = Math.max(QUIET_WINDOW_MS, Number(optionValue("--quiet-max-ms", String(Math.max(1500, RTT_MS * 10)))));
const RUN_VERIFY = !argv.includes("--no-verify");
const JSON_OUT = argv.includes("--json");
const VERBOSE = argv.includes("--verbose");
const PROFILE = argv.includes("--profile");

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

function makeSyntheticJwt(sub, email, expSec) {
  const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  return `${b64u({ alg: "RS256", typ: "JWT" })}.${b64u({ sub, email, name: "Bench User", exp: expSec })}.bench_sig`;
}

// ---------------------------------------------------------------------------
// Realistic synthetic transcripts (deterministic across baseline & candidate)
// ---------------------------------------------------------------------------

function buildRealisticTranscript({ sessionId, title, turns, tier, baseMs, uniqueMarker }) {
  const events = [];
  let seq = 1;
  let offset = 0;
  const offsets = [];
  const push = (atMs, event) => {
    const env = {
      sessionId,
      sequence: seq++,
      timestamp: new Date(atMs).toISOString(),
      event,
    };
    const lineBytes = Buffer.byteLength(JSON.stringify(env), "utf8") + 1;
    offsets.push(offset);
    offset += lineBytes;
    events.push(env);
  };

  for (let t = 0; t < turns; t++) {
    const turnId = `${sessionId}-turn-${t + 1}`;
    const tMs = baseMs + t * 25_000;
    const isLast = t === turns - 1;
    const promptText = isLast
      ? `Final verification question for ${title}: confirm marker ${uniqueMarker} and summarize remaining latency bottlenecks.`
      : `Investigate step ${t + 1} in ${title}: trace chat hydration, virtualizer row keys, and relay scheduling across components/chat/AgentChatPane.tsx.`;

    push(tMs, {
      type: "user_message",
      turnId,
      messageId: `${turnId}-u`,
      text: promptText,
    });
    push(tMs + 100, {
      type: "status",
      turnId,
      turnStatus: "started",
      provider: "claude",
      model: "claude-sonnet-4-5",
    });

    // Reasoning + tool calls for realism
    if (tier !== "small") {
      push(tMs + 300, {
        type: "reasoning",
        turnId,
        itemId: `${turnId}-r1`,
        text: `Checking transcript pagination offsets, subscription snapshots, and cache invalidation boundaries for turn ${t + 1}. Ensuring account and machine pins stay isolated.`,
      });
      const toolCount = tier === "xl" ? 3 : 2;
      for (let k = 0; k < toolCount; k++) {
        const callId = `${turnId}-tc-${k + 1}`;
        push(tMs + 500 + k * 400, {
          type: "tool_call",
          turnId,
          itemId: callId,
          tool: k === 0 ? "Read" : "Bash",
          args: k === 0
            ? { file_path: `apps/desktop/src/renderer/components/chat/module_${(t + k) % 12}.ts`, offset: 1, limit: 180 }
            : { command: `npm --prefix apps/desktop run test -- chat_${t % 6}.test.ts` },
        });
        push(tMs + 700 + k * 400, {
          type: "tool_result",
          turnId,
          itemId: callId,
          tool: k === 0 ? "Read" : "Bash",
          result: `Result ${t + 1}.${k + 1}: inspected ${(t + 1) * 42} lines, verified cache key alignment and abort propagation.\n` +
            `  - state=${tier} seq=${seq} route=project-1\n`.repeat(tier === "xl" ? 8 : 3),
        });
      }
    }

    const codeBlock = [
      "```ts",
      `export function reconcileTurn_${t + 1}(cursor: number, rows: readonly string[]): number {`,
      `  const bounded = Math.max(0, Math.min(cursor, rows.length));`,
      `  let total = 0;`,
      `  for (let i = bounded; i < rows.length; i += 1) total += rows[i]!.length;`,
      `  return total;`,
      "}",
      "```",
    ].join("\n");

    const heavyCodeBlock = [
      "```tsx",
      `export function VirtualizedTranscriptWindow_${t + 1}({ rows, heights, scrollTop, viewport }: WindowProps) {`,
      `  const offsets = useMemo(() => {`,
      `    const out = new Array<number>(rows.length);`,
      `    let y = 0;`,
      `    for (let i = 0; i < rows.length; i += 1) {`,
      `      out[i] = y;`,
      `      y += (heights.get(rows[i]!.key) ?? 96) + 12;`,
      `    }`,
      `    return out;`,
      `  }, [rows, heights]);`,
      `  const start = binarySearchOffset(offsets, Math.max(0, scrollTop - viewport));`,
      `  const end = binarySearchOffset(offsets, scrollTop + viewport * 2);`,
      `  return rows.slice(start, end).map((row) => <Row key={row.key} row={row} />);`,
      "}",
      "```",
    ].join("\n");

    const tableBlock = [
      "| Stage | Cost (ms) | Notes |",
      "| --- | ---: | --- |",
      `| openBundle | ${42 + (t % 17)} | Single RTT history + summary |`,
      `| collapseRows | ${8 + (t % 9)} | Incremental context replay |`,
      `| renderRows | ${14 + (t % 11)} | Virtualized tail window |`,
      `| markdownParse | ${19 + (t % 13)} | AST + Shiki highlighting |`,
      `| layoutPaint | ${22 + (t % 15)} | ResizeObserver + anchor |`,
    ].join("\n");

    const longBody = tier === "heavy"
      ? [
          `### Turn ${t + 1} Deep Engineering Walkthrough (${title})`,
          "",
          `Analyzed end-to-end transcript hydration, virtualized row mounting, markdown parsing, and main-thread commit phases for **${title}** (turn ${t + 1}/${turns}).`,
          "",
          "#### Key Observations",
          "- Verified `chat_subscribe` snapshot overlap and `afterOffset` resume behavior under relay jitter.",
          "- Confirmed virtualized row heights stabilize before paint without layout thrash or scroll jumps.",
          "- Checked account-scoped and machine-scoped cache eviction under memory pressure and rapid switching.",
          "- Audited `AgentChatPane` mount/unmount lifecycle, `AgentChatMessageList` memoization, and `ThreadCommentLayer` geometry reads.",
          "",
          codeBlock,
          "",
          tableBlock,
          "",
          "#### Structural Implementation Notes",
          "When switching between existing chats with large transcripts, the critical path runs from pointer press through history hydration, row collapse/grouping, markdown rendering, and composer readiness. Every redundant full-transcript pass, unmemoized row cascade, or unnecessary pane remount directly adds to p50 and tail latency.",
          "",
          heavyCodeBlock,
          "",
          ...Array.from({ length: 4 }, (_, idx) => (
            `- **Check ${idx + 1}:** Verified invariant \`inv_${t}_${idx}\` across \`apps/desktop/src/renderer/components/chat/AgentChatPane.tsx\` and \`apps/desktop/src/renderer/webclient/adapter/agentChat.ts\`.`
          )),
          "",
          isLast ? `**Verified target marker:** \`${uniqueMarker}\` — heavy interactive checks ready.` : `Continuing to next check after turn ${t + 1}.`,
        ].join("\n")
      : tier === "xl"
      ? [
          `### Turn ${t + 1} Analysis (${title})`,
          "",
          `Reviewed transcript windowing, cache boundaries, and main-thread commit phases for **${title}** (turn ${t + 1}/${turns}).`,
          "",
          "- Verified `chat_subscribe` snapshot overlap and `afterOffset` resume behavior.",
          "- Confirmed virtualized row heights stabilize before paint without layout thrash.",
          "- Checked account-scoped and machine-scoped cache eviction under memory pressure.",
          "",
          codeBlock,
          "",
          tableBlock,
          "",
          isLast ? `**Verified target marker:** \`${uniqueMarker}\` — all interactive checks ready.` : `Continuing to next check after turn ${t + 1}.`,
        ].join("\n")
      : [
          `### Summary for turn ${t + 1} (${title})`,
          "",
          `Checked **${title}** hydration path and confirmed message ordering, composer readiness, and subscription cleanup.`,
          "",
          codeBlock,
          "",
          isLast ? `**Verified target marker:** \`${uniqueMarker}\` — ready for follow-up.` : `Proceeding with step ${t + 2}.`,
        ].join("\n");

    push(tMs + 2_000, {
      type: "text",
      turnId,
      messageId: `${turnId}-a`,
      text: longBody,
    });
    push(tMs + 2_500, {
      type: "done",
      turnId,
      status: "completed",
      usage: { inputTokens: 1200 + t * 40, outputTokens: 320 + t * 10 },
    });
  }

  return {
    sessionId,
    title,
    tier,
    uniqueMarker,
    events,
    offsets,
    totalBytes: offset,
    historyGeneration: 1,
    lastActivityAt: events.at(-1).timestamp,
  };
}

function sliceTail(transcript, maxEvents, maxBytes, afterOffset, historyGeneration) {
  const { events, offsets, totalBytes } = transcript;
  // Delta resume path when caller passes matching afterOffset + historyGeneration
  if (
    typeof afterOffset === "number"
    && typeof historyGeneration === "number"
    && historyGeneration === transcript.historyGeneration
    && afterOffset > 0
    && afterOffset <= totalBytes
  ) {
    // Include seam event (last event ending <= afterOffset) plus anything newer
    let startIdx = events.length - 1;
    for (let i = events.length - 1; i >= 0; i--) {
      if (offsets[i] < afterOffset) {
        startIdx = i;
        break;
      }
    }
    const delta = events.slice(startIdx);
    const deltaBytes = totalBytes - offsets[startIdx];
    if (delta.length <= (maxEvents || 512) && deltaBytes <= (maxBytes || 256 * 1024)) {
      return {
        sessionId: transcript.sessionId,
        events: delta,
        truncated: startIdx > 0,
        hasOlderHistory: startIdx > 0,
        tailStartOffset: startIdx > 0 ? offsets[startIdx] : 0,
        tailEndOffset: totalBytes,
        historyGeneration: transcript.historyGeneration,
        resumedFromOffset: afterOffset,
        sessionFound: true,
        capturedAt: new Date().toISOString(),
      };
    }
  }

  const eventCap = Math.max(1, Math.min(20_000, maxEvents || 512));
  const byteCap = Math.max(1024, Math.min(8 * 1024 * 1024, maxBytes || 256 * 1024));
  let start = Math.max(0, events.length - eventCap);
  let bytes = 0;
  for (let i = events.length - 1; i >= start; i--) {
    const evBytes = (i + 1 < offsets.length ? offsets[i + 1] : totalBytes) - offsets[i];
    if (i < events.length - 1 && bytes + evBytes > byteCap) {
      start = i + 1;
      break;
    }
    bytes += evBytes;
  }
  const sliced = events.slice(start);
  return {
    sessionId: transcript.sessionId,
    events: sliced,
    truncated: start > 0,
    hasOlderHistory: start > 0,
    tailStartOffset: start > 0 ? offsets[start] : 0,
    tailEndOffset: totalBytes,
    historyGeneration: transcript.historyGeneration,
    sessionFound: true,
    capturedAt: new Date().toISOString(),
  };
}

function sliceOlderPage(transcript, beforeOffset, maxBytes) {
  const { events, offsets, totalBytes } = transcript;
  const byteCap = Math.max(1024, Math.min(4 * 1024 * 1024, maxBytes || 256 * 1024));
  let end = events.length;
  for (let i = 0; i < events.length; i++) {
    if (offsets[i] >= beforeOffset) {
      end = i;
      break;
    }
  }
  if (end <= 0) {
    return {
      sessionId: transcript.sessionId,
      events: [],
      envelopeStartOffsets: [],
      startOffset: 0,
      hasMore: false,
      sessionFound: true,
      historyGeneration: transcript.historyGeneration,
    };
  }
  let bytes = 0;
  let start = end;
  for (let i = end - 1; i >= 0; i--) {
    const nextOff = i + 1 < offsets.length ? offsets[i + 1] : totalBytes;
    const evBytes = nextOff - offsets[i];
    if (start < end && bytes + evBytes > byteCap) break;
    bytes += evBytes;
    start = i;
  }
  return {
    sessionId: transcript.sessionId,
    events: events.slice(start, end),
    envelopeStartOffsets: offsets.slice(start, end),
    startOffset: offsets[start],
    hasMore: start > 0,
    sessionFound: true,
    historyGeneration: transcript.historyGeneration,
  };
}

// ---------------------------------------------------------------------------
// Build fixture datasets (Work chats + Personal chats across 2 machines)
// ---------------------------------------------------------------------------

function createFixtures() {
  const now = Date.now();
  const workChats = [];
  const workSpecs = [
    { id: "work-chat-01", title: "Alpha Auth Refactor", tier: "med", turns: 16 },
    { id: "work-chat-02", title: "Bravo Query Planner", tier: "heavy", turns: 35 },
    { id: "work-chat-03", title: "Charlie Sync Engine", tier: "xl", turns: 90 },
    { id: "work-chat-04", title: "Delta Web Virtualizer", tier: "heavy", turns: 40 },
    { id: "work-chat-05", title: "Echo Relay Backpressure", tier: "xl", turns: 95 },
    { id: "work-chat-06", title: "Foxtrot Composer Drafts", tier: "med", turns: 18 },
    { id: "work-chat-07", title: "Golf Transcript Pager", tier: "heavy", turns: 42 },
    { id: "work-chat-08", title: "Hotel Memory Bounds", tier: "xl", turns: 85 },
    { id: "work-chat-09", title: "India Cache Invalidation", tier: "heavy", turns: 38 },
    { id: "work-chat-10", title: "Juliet Thread Comments", tier: "med", turns: 20 },
    { id: "work-chat-11", title: "Kilo Stream Reconnect", tier: "heavy", turns: 45 },
    { id: "work-chat-12", title: "Lima Active Streamer", tier: "large", turns: 40, active: true },
  ];
  for (let i = 0; i < workSpecs.length; i++) {
    const spec = workSpecs[i];
    const marker = `MARKER_WORK_${String(i + 1).padStart(2, "0")}_${spec.tier.toUpperCase()}`;
    const tr = buildRealisticTranscript({
      sessionId: spec.id,
      title: spec.title,
      turns: spec.turns,
      tier: spec.tier,
      baseMs: now - (workSpecs.length - i) * 3_600_000,
      uniqueMarker: marker,
    });
    tr.active = Boolean(spec.active);
    workChats.push(tr);
  }

  const personalM1 = [];
  const personalM2 = [];
  const pSpecs1 = [
    { id: "p-m1-01", title: "M1 Architecture Notes", tier: "med", turns: 16 },
    { id: "p-m1-02", title: "M1 Large Design Review", tier: "heavy", turns: 36 },
    { id: "p-m1-03", title: "M1 Deep Perf Trace", tier: "xl", turns: 85 },
    { id: "p-m1-04", title: "M1 Incident Triage", tier: "heavy", turns: 40 },
    { id: "p-m1-05", title: "M1 Migration Plan", tier: "med", turns: 18 },
    { id: "p-m1-06", title: "M1 Release Checklist", tier: "heavy", turns: 42 },
  ];
  const pSpecs2 = [
    { id: "p-m2-01", title: "M2 Linux Build Debug", tier: "med", turns: 16 },
    { id: "p-m2-02", title: "M2 Worker Benchmark", tier: "heavy", turns: 38 },
    { id: "p-m2-03", title: "M2 Heavy Log Analysis", tier: "xl", turns: 82 },
    { id: "p-m2-04", title: "M2 Storage Tuning", tier: "heavy", turns: 36 },
    { id: "p-m2-05", title: "M2 CI Pipeline Audit", tier: "med", turns: 18 },
    { id: "p-m2-06", title: "M2 Memory Leak Hunt", tier: "heavy", turns: 40 },
  ];
  for (let i = 0; i < pSpecs1.length; i++) {
    const spec = pSpecs1[i];
    personalM1.push(buildRealisticTranscript({
      sessionId: spec.id,
      title: spec.title,
      turns: spec.turns,
      tier: spec.tier,
      baseMs: now - (12 - i * 2) * 3_600_000,
      uniqueMarker: `MARKER_PM1_${String(i + 1).padStart(2, "0")}_${spec.tier.toUpperCase()}`,
    }));
  }
  for (let i = 0; i < pSpecs2.length; i++) {
    const spec = pSpecs2[i];
    personalM2.push(buildRealisticTranscript({
      sessionId: spec.id,
      title: spec.title,
      turns: spec.turns,
      tier: spec.tier,
      baseMs: now - (11 - i * 2) * 3_600_000,
      uniqueMarker: `MARKER_PM2_${String(i + 1).padStart(2, "0")}_${spec.tier.toUpperCase()}`,
    }));
  }

  return { workChats, personalM1, personalM2 };
}

function makeChatSummary(tr, laneId = "lane-main") {
  return {
    sessionId: tr.sessionId,
    laneId,
    provider: "claude",
    model: "claude-sonnet-4-5",
    modelId: "claude-sonnet-4-5",
    title: tr.title,
    status: tr.active ? "active" : "idle",
    startedAt: tr.events[0]?.timestamp ?? tr.lastActivityAt,
    lastActivityAt: tr.lastActivityAt,
    endedAt: null,
    lastOutputPreview: tr.uniqueMarker,
    summary: tr.title,
    nextWakeAt: null,
  };
}

function makeWorkSessionSummary(tr, laneId = "lane-main") {
  return {
    id: tr.sessionId,
    laneId,
    toolType: "claude-chat",
    title: tr.title,
    status: tr.active ? "active" : "idle",
    startedAt: tr.events[0]?.timestamp ?? tr.lastActivityAt,
    lastActivityAt: tr.lastActivityAt,
    endedAt: null,
    model: "claude-sonnet-4-5",
    modelId: "claude-sonnet-4-5",
    provider: "claude",
    cwd: "/workspace/bench-repo",
  };
}

// ---------------------------------------------------------------------------
// Local fake DAEX sync host over WebSocket with realistic RTT + bandwidth
// ---------------------------------------------------------------------------

const SUPPORTED_ACTIONS = [
  "work.listSessions",
  "lanes.list",
  "lanes.getGitSummary",
  "projectConfig.get",
  "ai.getStatus",
  "chat.listSessions",
  "chat.getSummary",
  "chat.openBundle",
  "chat.getChatEventHistory",
  "chat.getChatEventHistoryPage",
  "chat.models",
  "chat.modelCatalog",
  "chat.getSlashCommands",
  "chat.getSessionCapabilities",
  "chat.listPendingInputs",
  "chat.listSubagents",
  "chat.listEventWaits",
  "chat.listScheduledWork",
  "chat.listThreadComments",
  "chat.getLaunchDefaults",
  "chat.getParallelLaunchState",
  "chat.listDrafts",
  "chat.getFastModeEnabled",
  "chat.getRootFullAccess",
  "chat.getContextUsage",
  "chat.getTeamBoard",
  "sessions.list",
  "sessions.get",
  "sessions.getDelta",
  "personalChats.list",
  "personalChats.getSummary",
  "personalChats.getEventHistory",
  "personalChats.getEventHistoryPage",
  "personalChats.models",
  "personalChats.modelCatalog",
  "personalChats.slashCommands",
  "personalChats.streamEvents",
  "personalChats.create",
  "personalChats.send",
  "computerUse.getSnapshot",
];

function createFakeSyncHost({
  hostDeviceId,
  machineName,
  projectSummary,
  workChats = [],
  personalChats = [],
  rttMs,
  bwMBps,
}) {
  const workMap = new Map(workChats.map((c) => [c.sessionId, c]));
  const personalMap = new Map(personalChats.map((c) => [c.sessionId, c]));
  const commentsBySession = new Map();
  const bundleCommentsOverride = new Map();
  let personalCreateDelayMs = 0;
  let personalCreateCounter = 0;
  let personalCreateStartedCount = 0;
  let personalCreateSettledCount = 0;
  const personalCreateListeners = new Set();
  const notifyPersonalCreate = () => {
    for (const fn of [...personalCreateListeners]) fn();
  };
  for (const idx of [0, 1, 3, 6, 9]) {
    const tr = workChats[idx];
    if (!tr) continue;
    const lastText = [...tr.events].reverse().find((e) => e.event?.type === "text");
    const messageId = lastText?.event?.messageId || `${tr.sessionId}-last`;
    commentsBySession.set(tr.sessionId, [
      {
        id: `tc-${tr.sessionId}-1`,
        sessionId: tr.sessionId,
        messageKey: `message:${messageId}`,
        messageExcerpt: `Turn summary (${tr.title})`,
        anchor: { kind: "text", quote: tr.uniqueMarker, prefix: "", suffix: "" },
        body: `INITIAL_COMMENT_${tr.sessionId}`,
        includeInNextSend: true,
        createdAt: tr.lastActivityAt,
        updatedAt: tr.lastActivityAt,
        revision: 1,
      },
    ]);
  }
  const getComments = (sid) => commentsBySession.get(sid) || [];
  const getBundleComments = (sid) => (bundleCommentsOverride.has(sid) ? bundleCommentsOverride.get(sid) : getComments(sid));

  const stats = {
    reset() {
      this.commands = 0;
      this.subscribes = 0;
      this.unsubscribes = 0;
      this.bytesOut = 0;
      this.liveBytesOut = 0;
      this.liveEventsOut = 0;
      this.byAction = {};
    },
    commands: 0,
    subscribes: 0,
    unsubscribes: 0,
    bytesOut: 0,
    liveBytesOut: 0,
    liveEventsOut: 0,
    inFlight: 0,
    lastActivityAt: 0,
    byAction: {},
  };

  let downFreeAt = 0;
  const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

  async function sendWithPipe(ws, envelope, options = {}) {
    const raw = JSON.stringify({
      version: 1,
      compression: "none",
      payloadEncoding: "json",
      ...envelope,
    });
    const bytes = Buffer.byteLength(raw, "utf8");
    if (options.isLiveEvent) {
      stats.liveBytesOut += bytes;
      stats.liveEventsOut += 1;
    } else {
      stats.bytesOut += bytes;
      stats.lastActivityAt = performance.now();
    }
    const now = performance.now();
    const start = Math.max(now, downFreeAt);
    const transferMs = bwMBps > 0 ? (bytes / (bwMBps * 1024 * 1024)) * 1000 : 0;
    downFreeAt = start + transferMs;
    const waitMs = (downFreeAt - now) + rttMs / 2;
    if (waitMs > 0) await sleep(waitMs);
    if (!options.isLiveEvent) stats.lastActivityAt = performance.now();
    if (ws.readyState === 1) ws.send(raw);
  }

  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const activeSockets = new Set();
  const chatSubs = new Map(); // sessionId -> Set<ws>

  const makeModel = (id, provider, family, groupKey, displayName, extra = {}) => ({
    id,
    provider,
    family,
    groupKey,
    label: displayName,
    displayName,
    available: extra.isAvailable ?? true,
    isAvailable: extra.isAvailable ?? true,
    supportsReasoning: extra.supportsReasoning ?? true,
    supportsTools: true,
    reasoningEfforts: extra.reasoningEfforts ?? [
      { effort: "low", label: "Low" },
      { effort: "medium", label: "Medium" },
      { effort: "high", label: "High" },
    ],
    ...extra,
  });
  const claudeModels = [
    makeModel("claude-sonnet-4-5", "claude", "anthropic", "claude", "Claude Sonnet 4.5"),
    makeModel("claude-opus-4-5", "claude", "anthropic", "claude", "Claude Opus 4.5"),
    makeModel("claude-haiku-4-5", "claude", "anthropic", "claude", "Claude Haiku 4.5", { supportsReasoning: false, reasoningEfforts: [] }),
    makeModel("claude-sonnet-4-6", "claude", "anthropic", "claude", "Claude Sonnet 4.6"),
    makeModel("claude-opus-4-6", "claude", "anthropic", "claude", "Claude Opus 4.6"),
    makeModel("claude-3-7-sonnet", "claude", "anthropic", "claude", "Claude 3.7 Sonnet"),
  ];
  const codexModels = [
    makeModel("gpt-5.4", "codex", "openai", "codex", "GPT-5.4", { serviceTiers: ["default", "fast"] }),
    makeModel("gpt-5.3-codex", "codex", "openai", "codex", "GPT-5.3 Codex", { serviceTiers: ["default", "fast"] }),
    makeModel("gpt-5.2-codex", "codex", "openai", "codex", "GPT-5.2 Codex"),
    makeModel("gpt-5.1-codex-mini", "codex", "openai", "codex", "GPT-5.1 Codex Mini"),
    makeModel("o4-mini", "codex", "openai", "codex", "o4-mini"),
    makeModel("gpt-4.1", "codex", "openai", "codex", "GPT-4.1", { supportsReasoning: false, reasoningEfforts: [] }),
  ];
  const cursorModels = [
    makeModel("cursor-composer-1", "cursor", "cursor", "cursor", "Cursor Composer 1", { cursorAvailability: { sdk: true, cli: true } }),
    makeModel("cursor-sonnet-4-5", "cursor", "cursor", "cursor", "Cursor Sonnet 4.5", { cursorAvailability: { sdk: true, cli: true } }),
    makeModel("cursor-opus-4-5", "cursor", "cursor", "cursor", "Cursor Opus 4.5", { cursorAvailability: { sdk: true, cli: true } }),
    makeModel("cursor-gpt-5", "cursor", "cursor", "cursor", "Cursor GPT-5", { cursorAvailability: { sdk: true, cli: false } }),
    makeModel("cursor-gemini-2.5", "cursor", "cursor", "cursor", "Cursor Gemini 2.5 Pro", { cursorAvailability: { sdk: true, cli: true } }),
    makeModel("cursor-fast-1", "cursor", "cursor", "cursor", "Cursor Fast", { cursorAvailability: { sdk: true, cli: true } }),
  ];
  const copilotModels = [
    makeModel("copilot/claude-sonnet-4.5", "copilot", "github-copilot", "copilot", "Copilot Claude Sonnet 4.5", { copilotCategory: "versatile", costTier: "1x", supportedContextTiers: ["128k", "200k"] }),
    makeModel("copilot/gpt-5.2", "copilot", "github-copilot", "copilot", "Copilot GPT-5.2", { copilotCategory: "versatile", costTier: "1x", supportedContextTiers: ["128k"] }),
    makeModel("copilot/o4-mini", "copilot", "github-copilot", "copilot", "Copilot o4-mini", { copilotCategory: "reasoning", costTier: "0.33x" }),
    makeModel("copilot/gemini-2.5-pro", "copilot", "github-copilot", "copilot", "Copilot Gemini 2.5 Pro", { copilotCategory: "versatile", costTier: "1x" }),
    makeModel("copilot/gpt-4.1", "copilot", "github-copilot", "copilot", "Copilot GPT-4.1", { copilotCategory: "fast", costTier: "0x" }),
    makeModel("copilot/claude-opus-4.5", "copilot", "github-copilot", "copilot", "Copilot Claude Opus 4.5", { copilotCategory: "powerful", costTier: "3x" }),
  ];
  const opencodeModels = [
    makeModel("opencode/deepseek-r1", "opencode", "opencode", "opencode", "DeepSeek R1"),
    makeModel("opencode/qwen-3-coder", "opencode", "opencode", "opencode", "Qwen 3 Coder"),
    makeModel("opencode/kimi-k2", "opencode", "opencode", "opencode", "Kimi K2"),
    makeModel("opencode/llama-4-maverick", "opencode", "opencode", "opencode", "Llama 4 Maverick"),
    makeModel("opencode/glm-4.5", "opencode", "opencode", "opencode", "GLM 4.5"),
    // Intentional duplicate ID across subsections to exercise duplicate-ID filtering/descriptors.
    makeModel("claude-sonnet-4-5", "opencode", "opencode", "opencode", "Claude Sonnet 4.5 (OpenCode)", { isAvailable: false }),
  ];
  const ollamaModels = [
    makeModel("ollama/qwen2.5-coder:32b", "ollama", "ollama", "ollama", "Qwen 2.5 Coder 32B"),
    makeModel("ollama/deepseek-r1:32b", "ollama", "ollama", "ollama", "DeepSeek R1 32B"),
    makeModel("ollama/llama3.3:70b", "ollama", "ollama", "ollama", "Llama 3.3 70B"),
    makeModel("ollama/devstral:24b", "ollama", "ollama", "ollama", "Devstral 24B"),
  ];
  const allCatalogModels = [
    ...claudeModels,
    ...codexModels,
    ...cursorModels,
    ...copilotModels,
    ...opencodeModels,
    ...ollamaModels,
  ];
  const makeCatalogGroup = (key, label, providerKey, family, models) => ({
    key,
    label,
    providers: [
      {
        key: providerKey,
        provider: providerKey,
        family,
        displayName: label,
        label,
        available: true,
        modelCount: models.length,
        subsections: [
          {
            key: `${providerKey}-main`,
            id: `${providerKey}-main`,
            label,
            models,
          },
        ],
      },
    ],
  });
  const modelCatalog = {
    groups: [
      makeCatalogGroup("claude", "Claude", "claude", "anthropic", claudeModels),
      makeCatalogGroup("codex", "Codex", "codex", "openai", codexModels),
      makeCatalogGroup("cursor", "Cursor", "cursor", "cursor", cursorModels),
      makeCatalogGroup("copilot", "Copilot", "copilot", "github-copilot", copilotModels),
      makeCatalogGroup("opencode", "OpenCode", "opencode", "opencode", opencodeModels),
      makeCatalogGroup("ollama", "Ollama", "ollama", "ollama", ollamaModels),
    ],
    fetchedAt: new Date().toISOString(),
    stale: false,
  };
  const realisticSlashCommands = [
    { name: "/clear", description: "Clear chat history", source: "builtin" },
    { name: "/compact", description: "Compact conversation context", source: "builtin" },
    { name: "/review", description: "Review local diff for correctness and risk", source: "skill" },
    { name: "/quality", description: "Run quality review pass on changed files", source: "skill" },
    { name: "/test", description: "Validate local contracts and run focused checks", source: "skill" },
    { name: "/ship", description: "Publish reviewed branch and monitor checks", source: "skill" },
    { name: "/plan", description: "Design a feature in structured rounds", source: "skill" },
    { name: "/context", description: "Inspect active feature area docs and perf skills", source: "skill" },
    { name: "/audit", description: "Trace error paths and edge cases in recent work", source: "skill" },
    { name: "/finalize", description: "Simplify code and run local validation gates", source: "skill" },
    { name: "/optimize", description: "Profile CPU, memory, IPC, and render hot paths", source: "skill" },
    { name: "/release", description: "Coordinate desktop, iOS, and web release checks", source: "skill" },
  ];

  function handleCommand(action, args) {
    switch (action) {
      case "work.listSessions":
        return {
          sessions: workChats.map((c) => makeWorkSessionSummary(c)),
          signature: `sig-work-${workChats.length}`,
        };
      case "sessions.list":
        return workChats.map((c) => makeWorkSessionSummary(c));
      case "sessions.get": {
        const tr = workMap.get(args.sessionId);
        return tr ? makeWorkSessionSummary(tr) : null;
      }
      case "sessions.getDelta":
        return { insertions: 12, deletions: 4 };
      case "lanes.list":
        return [
          {
            id: "lane-main",
            slug: "main",
            name: "main",
            branch: "main",
            branchRef: "refs/heads/main",
            baseRef: "main",
            headSha: "abcdef0123456789",
            worktreePath: "/workspace/bench-repo",
            isPrimary: true,
            status: "active",
            createdAt: new Date(Date.now() - 86_400_000).toISOString(),
          },
        ];
      case "lanes.getGitSummary":
        return { branch: "main", ahead: 0, behind: 0, dirtyCount: 0, stagedCount: 0, unstagedCount: 0, untrackedCount: 0 };
      case "projectConfig.get":
        return { sendOnEnter: true, baseRef: "main" };
      case "ai.getStatus":
        return {
          providers: {
            claude: { available: true, signedIn: true, cliInstalled: true, models: claudeModels },
            codex: { available: true, signedIn: true, cliInstalled: true, models: codexModels },
            cursor: { available: true, signedIn: true, cliInstalled: true, models: cursorModels },
            copilot: { available: true, signedIn: true, cliInstalled: true, models: copilotModels },
            opencode: { available: true, signedIn: true, cliInstalled: true, models: opencodeModels },
            ollama: { available: true, signedIn: true, cliInstalled: true, models: ollamaModels },
          },
        };
      case "chat.listSessions":
        return workChats.map((c) => makeChatSummary(c));
      case "chat.getSummary": {
        const tr = workMap.get(args.sessionId);
        return tr ? makeChatSummary(tr) : null;
      }
      case "chat.openBundle": {
        const tr = workMap.get(args.sessionId);
        const history = tr
          ? sliceTail(tr, args.maxEvents, args.maxBytes, args.afterOffset, args.historyGeneration)
          : { sessionId: args.sessionId, events: [], truncated: false, sessionFound: false };
        return {
          history,
          ...(args.includeSummary ? { summary: tr ? makeChatSummary(tr) : null } : {}),
          ...(args.includeThreadComments ? { threadComments: getBundleComments(args.sessionId) } : {}),
          ...(args.includeProjectConfig ? { projectConfig: { sendOnEnter: true, baseRef: "main" } } : {}),
        };
      }
      case "chat.getChatEventHistory": {
        const tr = workMap.get(args.sessionId);
        return tr
          ? sliceTail(tr, args.maxEvents, args.maxBytes, args.afterOffset, args.historyGeneration)
          : { sessionId: args.sessionId, events: [], truncated: false, sessionFound: false };
      }
      case "chat.getChatEventHistoryPage": {
        const tr = workMap.get(args.sessionId);
        return tr
          ? sliceOlderPage(tr, Number(args.beforeOffset || 0), Number(args.maxBytes || 256 * 1024))
          : { sessionId: args.sessionId, events: [], envelopeStartOffsets: [], startOffset: 0, hasMore: false, sessionFound: false };
      }
      case "chat.models":
        return allCatalogModels;
      case "chat.modelCatalog":
        return modelCatalog;
      case "chat.getSlashCommands":
        return realisticSlashCommands;
      case "chat.getSessionCapabilities":
        return { supportsSubagentInspection: false, supportsSubagentControl: false, supportsReviewMode: false, subagent: { supported: false } };
      case "chat.listPendingInputs":
        return { requests: [] };
      case "chat.listThreadComments":
        return getComments(args.sessionId);
      case "chat.listSubagents":
      case "chat.listEventWaits":
      case "chat.listScheduledWork":
      case "chat.listDrafts":
        return [];
      case "chat.getLaunchDefaults":
        return { version: 1, provider: "claude", modelId: "claude-sonnet-4-5", updatedAt: "2026-12-01T00:00:00.000Z" };
      case "chat.getParallelLaunchState":
      case "chat.getContextUsage":
      case "chat.getTeamBoard":
      case "computerUse.getSnapshot":
        return null;
      case "chat.getFastModeEnabled":
        return { enabled: false };
      case "chat.getRootFullAccess":
        return { applies: false, allowed: true };

      // Personal chats
      case "personalChats.list":
        return personalChats.map((c) => makeChatSummary(c, ""));
      case "personalChats.getSummary": {
        const tr = personalMap.get(args.sessionId);
        return tr ? makeChatSummary(tr, "") : null;
      }
      case "personalChats.getEventHistory": {
        const tr = personalMap.get(args.sessionId);
        return tr
          ? sliceTail(tr, args.maxEvents, args.maxBytes, args.afterOffset, args.historyGeneration)
          : { sessionId: args.sessionId, events: [], truncated: false, sessionFound: false };
      }
      case "personalChats.getEventHistoryPage": {
        const tr = personalMap.get(args.sessionId);
        return tr
          ? sliceOlderPage(tr, Number(args.beforeOffset || 0), Number(args.maxBytes || 256 * 1024))
          : { sessionId: args.sessionId, events: [], envelopeStartOffsets: [], startOffset: 0, hasMore: false, sessionFound: false };
      }
      case "personalChats.models":
        return allCatalogModels;
      case "personalChats.modelCatalog":
        return modelCatalog;
      case "personalChats.slashCommands":
        return realisticSlashCommands;
      case "personalChats.streamEvents":
        return { events: [], nextCursor: Number(args.cursor || 0), hasMore: false, eventEpoch: "epoch-1" };
      case "personalChats.create": {
        const id = `p-created-${++personalCreateCounter}`;
        const nowIso = new Date().toISOString();
        const tr = {
          sessionId: id,
          title: args.title || `Created Personal ${personalCreateCounter}`,
          tier: "med",
          uniqueMarker: `MARKER_CREATED_${personalCreateCounter}`,
          events: [],
          offsets: [],
          totalBytes: 0,
          historyGeneration: 1,
          lastActivityAt: nowIso,
        };
        personalChats.unshift(tr);
        personalMap.set(id, tr);
        return {
          id,
          sessionId: id,
          provider: args.provider || "claude",
          model: args.model || "claude-sonnet-4-5",
          title: tr.title,
          status: "idle",
          startedAt: nowIso,
          lastActivityAt: nowIso,
        };
      }
      case "personalChats.send": {
        const tr = personalMap.get(args.sessionId);
        if (tr) {
          const seq = tr.events.length + 1;
          const ev = {
            sessionId: args.sessionId,
            sequence: seq,
            timestamp: new Date().toISOString(),
            event: { type: "user_message", turnId: `t-${seq}`, messageId: `m-${seq}`, text: String(args.text || "") },
          };
          tr.offsets.push(tr.totalBytes);
          tr.totalBytes += Buffer.byteLength(JSON.stringify(ev), "utf8") + 1;
          tr.events.push(ev);
          tr.lastActivityAt = ev.timestamp;
        }
        return { ok: true, accepted: true };
      }
      default:
        return null;
    }
  }

    wss.on("connection", (ws) => {
    if (VERBOSE) console.error(`[ws:${hostDeviceId}] client connected`);
    activeSockets.add(ws);
    ws.on("close", () => {
      activeSockets.delete(ws);
      for (const set of chatSubs.values()) set.delete(ws);
    });
    ws.on("message", async (data) => {
      const env = JSON.parse(String(data));
      if (env.type === "hello") {
        if (VERBOSE) console.error(`[ws:${hostDeviceId}] hello received`);
        const descriptors = SUPPORTED_ACTIONS.map((action) => ({
          action,
          scope: action.startsWith("personalChats.") || action === "ai.getStatus" ? "runtime" : "project",
          policy: { viewerAllowed: true, readOnly: true },
        }));
        ws.send(JSON.stringify({
          version: 1,
          type: "hello_ok",
          requestId: env.requestId ?? "hello",
          compression: "none",
          payloadEncoding: "json",
          payload: {
            brain: {
              deviceId: hostDeviceId,
              deviceName: machineName,
              platform: hostDeviceId === "host-m1" ? "darwin" : "linux",
              deviceType: "desktop",
              siteId: `site-${hostDeviceId}`,
              dbVersion: 1,
            },
            hostDeviceId,
            hostName: machineName,
            siteId: `site-${hostDeviceId}`,
            dbVersion: 1,
            heartbeatIntervalMs: 25_000,
            projects: projectSummary ? [projectSummary] : [],
            features: {
              invalidationOnlyV1: { enabled: true },
              compactInvalidationV1: { enabled: true },
              projectSwitchInPlaceV1: { enabled: true },
              commandRouting: { actions: descriptors },
            },
          },
        }));
        return;
      }
      if (env.type === "heartbeat") {
        if (env.payload?.kind === "ping") {
          ws.send(JSON.stringify({
            version: 1,
            type: "heartbeat",
            requestId: env.requestId ?? null,
            compression: "none",
            payloadEncoding: "json",
            payload: { kind: "pong", sentAt: env.payload.sentAt, dbVersion: 1 },
          }));
        }
        return;
      }
      if (env.type === "project_catalog_request") {
        ws.send(JSON.stringify({
          version: 1,
          type: "project_catalog",
          requestId: env.requestId ?? null,
          compression: "none",
          payloadEncoding: "json",
          payload: { projects: projectSummary ? [projectSummary] : [] },
        }));
        return;
      }
      if (env.type === "chat_subscribe") {
        stats.subscribes += 1;
        stats.inFlight += 1;
        stats.lastActivityAt = performance.now();
        stats.byAction["chat_subscribe"] = (stats.byAction["chat_subscribe"] || 0) + 1;
        const sid = env.payload?.sessionId;
        if (sid) {
          if (!chatSubs.has(sid)) chatSubs.set(sid, new Set());
          chatSubs.get(sid).add(ws);
        }
        try {
          await sleep(rttMs / 2);
          const tr = workMap.get(sid) || personalMap.get(sid);
          const maxBytes = Number(env.payload?.maxBytes || 128 * 1024);
          const snap = tr
            ? sliceTail(tr, 20_000, maxBytes, null, null)
            : { sessionId: sid, events: [], truncated: false, tailStartOffset: 0, hasOlderHistory: false };
          await sendWithPipe(ws, {
            type: "chat_subscribe",
            requestId: env.requestId ?? null,
            projectId: env.projectId ?? null,
            payload: {
              sessionId: sid,
              capturedAt: new Date().toISOString(),
              truncated: snap.truncated,
              tailStartOffset: snap.tailStartOffset,
              hasOlderHistory: snap.hasOlderHistory,
              cursorKind: "byte",
              events: snap.events,
              threadComments: getComments(sid),
            },
          });
        } finally {
          stats.inFlight = Math.max(0, stats.inFlight - 1);
        }
        return;
      }
      if (env.type === "chat_unsubscribe") {
        stats.unsubscribes += 1;
        stats.byAction["chat_unsubscribe"] = (stats.byAction["chat_unsubscribe"] || 0) + 1;
        const sid = env.payload?.sessionId;
        if (sid) chatSubs.get(sid)?.delete(ws);
        return;
      }
      if (env.type === "command") {
        const { commandId, action, args } = env.payload || {};
        stats.commands += 1;
        stats.inFlight += 1;
        stats.lastActivityAt = performance.now();
        stats.byAction[action] = (stats.byAction[action] || 0) + 1;
        const isPersonalCreate = action === "personalChats.create";
        if (isPersonalCreate) {
          personalCreateStartedCount += 1;
          notifyPersonalCreate();
        }
        try {
          await sleep(rttMs / 2 + (isPersonalCreate ? personalCreateDelayMs : 0));
          const result = handleCommand(action, args || {});
          await sendWithPipe(ws, {
            type: "command_result",
            requestId: env.requestId ?? commandId,
            projectId: env.projectId ?? null,
            payload: {
              commandId,
              ok: true,
              result,
            },
          });
        } finally {
          stats.inFlight = Math.max(0, stats.inFlight - 1);
          if (isPersonalCreate) {
            personalCreateSettledCount += 1;
            notifyPersonalCreate();
          }
        }
      }
    });
  });

  // Periodic background live stream on active work chat (simulates active streaming session)
  let streamSeq = 100_000;
  const activeWork = workChats.find((c) => c.active);
  const streamTimer = activeWork ? setInterval(() => {
    const subs = chatSubs.get(activeWork.sessionId);
    if (!subs || subs.size === 0) return;
    const payload = {
      sessionId: activeWork.sessionId,
      sequence: ++streamSeq,
      timestamp: new Date().toISOString(),
      event: {
        type: "text",
        turnId: `${activeWork.sessionId}-live-turn`,
        messageId: `${activeWork.sessionId}-live-msg`,
        text: `Live streaming delta ${streamSeq} `,
      },
    };
    const env = {
      type: "chat_event",
      projectId: projectSummary?.id ?? null,
      requestId: null,
      payload,
    };
    for (const ws of subs) {
      if (ws.readyState === 1) void sendWithPipe(ws, env, { isLiveEvent: true });
    }
  }, 150) : null;

  function appendLiveTurn(sessionId, newMarker) {
    const tr = workMap.get(sessionId);
    if (!tr) return false;
    const seq = tr.events.at(-1).sequence + 1;
    const nowMs = Date.now();
    const turnId = `${sessionId}-evicted-turn-${seq}`;
    const toAdd = [
      { sessionId, sequence: seq, timestamp: new Date(nowMs).toISOString(), event: { type: "user_message", turnId, messageId: `${turnId}-u`, text: `Follow-up while unfollowed (${newMarker})` } },
      { sessionId, sequence: seq + 1, timestamp: new Date(nowMs + 50).toISOString(), event: { type: "text", turnId, messageId: `${turnId}-a`, text: `Updated reply while chat was evicted from retained subscriptions: **${newMarker}**` } },
      { sessionId, sequence: seq + 2, timestamp: new Date(nowMs + 100).toISOString(), event: { type: "done", turnId, status: "completed" } },
    ];
    for (const env of toAdd) {
      const lineBytes = Buffer.byteLength(JSON.stringify(env), "utf8") + 1;
      tr.offsets.push(tr.totalBytes);
      tr.totalBytes += lineBytes;
      tr.events.push(env);
    }
    tr.lastActivityAt = toAdd.at(-1).timestamp;
    tr.uniqueMarker = newMarker;
    return true;
  }

  return {
    wss,
    stats,
    appendLiveTurn,
    setComments(sessionId, list) {
      commentsBySession.set(sessionId, list);
    },
    setBundleCommentsOverride(sessionId, list) {
      if (list === undefined) bundleCommentsOverride.delete(sessionId);
      else bundleCommentsOverride.set(sessionId, list);
    },
    pushLiveTurnEvent(sessionId, newMarker) {
      const ok = appendLiveTurn(sessionId, newMarker);
      if (!ok) return false;
      const tr = workMap.get(sessionId);
      const subs = chatSubs.get(sessionId);
      if (tr && subs) {
        for (const ev of tr.events.slice(-3)) {
          const env = {
            type: "chat_event",
            projectId: projectSummary?.id ?? null,
            requestId: null,
            payload: ev,
          };
          for (const ws of subs) {
            if (ws.readyState === 1) void sendWithPipe(ws, env, { isLiveEvent: true });
          }
        }
      }
      return true;
    },
    catalogModelCount: allCatalogModels.length,
    slashCommandCount: realisticSlashCommands.length,
    setPersonalCreateDelayMs(ms) {
      personalCreateDelayMs = ms;
    },
    getPersonalCreateCounts() {
      return { started: personalCreateStartedCount, settled: personalCreateSettledCount };
    },
    onPersonalCreateChange(fn) {
      personalCreateListeners.add(fn);
      return () => personalCreateListeners.delete(fn);
    },
    ready: new Promise((resolve) => wss.once("listening", () => resolve(wss.address().port))),
    close: () => {
      if (streamTimer) clearInterval(streamTimer);
      for (const ws of activeSockets) try { ws.close(); } catch {}
      wss.close();
    },
  };
}

// ---------------------------------------------------------------------------
// Static server + CDP helper
// ---------------------------------------------------------------------------

function isPathWithinRoot(rootDir, candidatePath) {
  const normRoot = process.platform === "win32" ? rootDir.toLowerCase() : rootDir;
  const normCandidate = process.platform === "win32" ? candidatePath.toLowerCase() : candidatePath;
  const rel = path.relative(normRoot, normCandidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function startStaticServer() {
  const distRoot = fs.realpathSync(path.resolve(DIST_DIR));
  const indexHtmlPath = path.join(distRoot, "index.html");
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      res.end("Bad Request");
      return;
    }
    if (pathname.includes("\0") || pathname.includes("\\")) {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      res.end("Bad Request");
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
    const stripped = pathname.replace(/^\/+/, "");
    const segments = stripped.split("/").filter(Boolean);
    if (segments.some((seg) => seg === "..")) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }
    const staticCandidate = path.resolve(distRoot, stripped);
    if (!isPathWithinRoot(distRoot, staticCandidate)) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }
    if (pathname !== "/" && fs.existsSync(staticCandidate)) {
      let realCandidate;
      try {
        realCandidate = fs.realpathSync(staticCandidate);
      } catch {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("Not Found");
        return;
      }
      if (!isPathWithinRoot(distRoot, realCandidate)) {
        res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
        res.end("Forbidden");
        return;
      }
      if (fs.statSync(realCandidate).isFile()) {
        const ext = path.extname(realCandidate);
        res.writeHead(200, { "content-type": MIME[ext] || "application/octet-stream", "cache-control": "no-store" });
        fs.createReadStream(realCandidate).pipe(res);
        return;
      }
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
    fs.createReadStream(indexHtmlPath).pipe(res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: server.address().port };
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.closed = false;
    this.pending = new Map();
    this.listeners = new Map();
    const rejectAll = (reason) => {
      this.closed = true;
      for (const entry of this.pending.values()) {
        if (entry.timer) clearTimeout(entry.timer);
        entry.reject(reason);
      }
      this.pending.clear();
    };
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", (err) => {
        const error = err instanceof Error ? err : new Error("CDP WebSocket error");
        rejectAll(error);
        reject(error);
      }, { once: true });
    });
    this.ws.addEventListener("close", (event) => {
      rejectAll(new Error(`CDP WebSocket closed (code=${event?.code ?? "unknown"})`));
    });
    this.ws.addEventListener("error", () => {
      rejectAll(new Error("CDP WebSocket error"));
    });
    this.ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (timer) clearTimeout(timer);
        if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) ?? []) fn(msg.params);
      }
    });
  }
  send(method, params = {}, timeoutMs = 30_000) {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP WebSocket is not open for ${method}`));
    }
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            if (!this.pending.has(id)) return;
            this.pending.delete(id);
            reject(new Error(`CDP request timed out after ${timeoutMs}ms: ${method}`));
          }, timeoutMs)
        : null;
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        this.pending.delete(id);
        if (timer) clearTimeout(timer);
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
  close() {
    this.closed = true;
    try { this.ws.close(); } catch {}
  }
}

function launchChrome(chromeBin, profileDir) {
  return spawn(chromeBin, [
    "--headless=new",
    "--window-size=1440,900",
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

async function waitFor(cdp, expr, timeoutMs = 20_000, pollMs = 25) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const v = await evalJs(cdp, expr);
      if (v) return v;
    } catch {}
    await new Promise((r) => setTimeout(r, pollMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${expr.slice(0, 140)}`);
}

async function getPerfMetrics(cdp) {
  const { metrics } = await cdp.send("Performance.getMetrics");
  const m = Object.fromEntries(metrics.map((entry) => [entry.name, entry.value]));
  return {
    scriptMs: (m.ScriptDuration || 0) * 1000,
    layoutMs: (m.LayoutDuration || 0) * 1000,
    styleMs: (m.RecalcStyleDuration || 0) * 1000,
    taskMs: (m.TaskDuration || 0) * 1000,
    heapMB: (m.JSHeapUsedSize || 0) / (1024 * 1024),
  };
}

function summarize(name, samples) {
  const nums = (k) => samples.map((s) => s[k]).filter((v) => typeof v === "number" && Number.isFinite(v));
  const pct = (arr, p) => {
    if (!arr.length) return 0;
    const sorted = [...arr].sort((a, b) => a - b);
    // Nearest-rank percentile: for p95, index === max iff n < 20 (reported via p95IsMax).
    const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1));
    return Math.round(sorted[idx] * 10) / 10;
  };
  const sum = (arr) => Math.round(arr.reduce((a, b) => a + b, 0) * 10) / 10;
  const avg = (arr) => arr.length ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 10) / 10 : 0;

  const actionTotals = {};
  for (const s of samples) {
    for (const [k, v] of Object.entries(s.byAction || {})) {
      actionTotals[k] = (actionTotals[k] || 0) + v;
    }
  }

  return {
    scenario: name,
    samples: samples.length,
    p95IsMax: samples.length < 20,
    clickToMessageMs: { p50: pct(nums("clickToMessageMs"), 50), p95: pct(nums("clickToMessageMs"), 95), max: pct(nums("clickToMessageMs"), 100) },
    clickToInteractiveMs: { p50: pct(nums("clickToInteractiveMs"), 50), p95: pct(nums("clickToInteractiveMs"), 95), max: pct(nums("clickToInteractiveMs"), 100) },
    clickToTypedMs: { p50: pct(nums("clickToTypedMs"), 50), p95: pct(nums("clickToTypedMs"), 95), max: pct(nums("clickToTypedMs"), 100) },
    scriptMs: { p50: pct(nums("scriptMs"), 50), p95: pct(nums("scriptMs"), 95), avg: avg(nums("scriptMs")) },
    layoutStyleMs: { p50: pct(nums("layoutStyleMs"), 50), p95: pct(nums("layoutStyleMs"), 95) },
    worstLongTaskMs: { p50: pct(nums("worstLongTaskMs"), 50), max: pct(nums("worstLongTaskMs"), 100) },
    longTasksTotal: sum(nums("longTaskCount")),
    commandsTotal: sum(nums("commands")),
    subscribesTotal: sum(nums("subscribes")),
    bytesOutKBTotal: Math.round(sum(nums("bytesOut")) / 1024),
    liveBytesOutKBTotal: Math.round(sum(nums("liveBytesOut")) / 1024),
    inFlightAtCapTotal: sum(nums("inFlightAtCap")),
    heapEndMB: samples.length ? Math.round(samples.at(-1).heapMB * 10) / 10 : 0,
    byAction: actionTotals,
  };
}

async function waitForHostsQuiet(hosts, quietMs = QUIET_WINDOW_MS, maxWaitMs = QUIET_MAX_WAIT_MS) {
  const start = performance.now();
  while (performance.now() - start < maxWaitMs) {
    const anyInFlight = hosts.some((h) => h.stats.inFlight > 0);
    const lastActivity = Math.max(start, ...hosts.map((h) => h.stats.lastActivityAt || 0));
    if (!anyInFlight && performance.now() - lastActivity >= quietMs) {
      return { quietWaitMs: Math.round(performance.now() - start), inFlightAtCap: 0 };
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  const inFlightAtCap = hosts.reduce((acc, h) => acc + h.stats.inFlight, 0);
  return { quietWaitMs: Math.round(performance.now() - start), inFlightAtCap };
}

// ---------------------------------------------------------------------------
// Main benchmark runner
// ---------------------------------------------------------------------------

async function main() {
  const fixtures = createFixtures();
  const projectSummary = {
    id: "project-1",
    rootPath: "/workspace/bench-repo",
    displayName: "bench-repo",
    baseRef: "main",
    isOpen: true,
    lastOpenedAt: new Date().toISOString(),
  };

  const host1 = createFakeSyncHost({
    hostDeviceId: "host-m1",
    machineName: "Mac Studio",
    projectSummary,
    workChats: fixtures.workChats,
    personalChats: fixtures.personalM1,
    rttMs: RTT_MS,
    bwMBps: BW_MBPS,
  });
  const host2 = createFakeSyncHost({
    hostDeviceId: "host-m2",
    machineName: "Linux Box",
    projectSummary: null,
    workChats: [],
    personalChats: fixtures.personalM2,
    rttMs: RTT_MS,
    bwMBps: BW_MBPS,
  });
  const [wsPort1, wsPort2] = await Promise.all([host1.ready, host2.ready]);

  const { server, port: httpPort } = await startStaticServer();
  const origin = `http://127.0.0.1:${httpPort}`;
  const chromeBin = resolveChromeBinary();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-web-chat-bench-"));
  const proc = launchChrome(chromeBin, profileDir);
  let cdp;

  try {
    cdp = await connectToChrome(proc);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Performance.enable");
    cdp.on("Runtime.consoleAPICalled", (p) => {
      const txt = p.args.map((a) => a.value ?? a.description ?? "").join(" ");
      if (p.type === "error" || (VERBOSE && p.type === "warning")) console.error(`[chrome:${p.type}] ${txt}`);
    });

    const nowSec = Math.floor(Date.now() / 1000);
    const jwt = makeSyntheticJwt("user_bench_001", "bench@example.invalid", nowSec + 3600);
    const corsHeaders = [
      { name: "access-control-allow-origin", value: origin },
      { name: "access-control-allow-methods", value: "GET, POST, PUT, PATCH, DELETE, OPTIONS" },
      { name: "access-control-allow-headers", value: "authorization, content-type, accept, x-ade-correlation-id, x-ade-client, x-ade-client-version, if-none-match" },
      { name: "content-type", value: "application/json" },
      { name: "cache-control", value: "no-store" },
    ];
    const machinesPayload = {
      machines: [
        {
          machineKey: "mk-m1",
          deviceId: "host-m1",
          name: "Mac Studio",
          platform: "darwin",
          deviceType: "desktop",
          online: true,
          lastSeenAt: Date.now(),
          reachableEndpoints: [{ kind: "lan", host: "127.0.0.1", port: wsPort1 }],
        },
        {
          machineKey: "mk-m2",
          deviceId: "host-m2",
          name: "Linux Box",
          platform: "linux",
          deviceType: "desktop",
          online: true,
          lastSeenAt: Date.now(),
          reachableEndpoints: [{ kind: "lan", host: "127.0.0.1", port: wsPort2 }],
        },
      ],
      forgotten: [],
      removed: [],
    };

    const accountSettingsStore = new Map();
    const attentionSettingsStore = new Map();
    await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "https://*" }] });
    cdp.on("Fetch.requestPaused", async ({ requestId, request }) => {
      const url = new URL(request.url);
      if (VERBOSE && request.method !== "OPTIONS") console.error(`[https] ${request.method} ${url.hostname}${url.pathname}`);
      const fulfill = async (status, body) => {
        try {
          await cdp.send("Fetch.fulfillRequest", {
            requestId,
            responseCode: status,
            responseHeaders: corsHeaders,
            body: body === "" ? "" : Buffer.from(JSON.stringify(body)).toString("base64"),
          });
        } catch {}
      };
      if (request.method === "OPTIONS") return fulfill(204, "");
      if (url.hostname === "ade-account-directory-production.arulsharma1028.workers.dev") {
        if (url.pathname === "/cloud/bootstrap") {
          return fulfill(200, {
            machines: machinesPayload,
            cloudAccess: { allowed: true, plan: "free", status: "active", tier: "free" },
            cloudAccount: { plan: "free", status: "active", hoursUsed: 0, hoursLimit: 10, diskGb: 10, machines: [] },
            instances: [],
          });
        }
        if (url.pathname === "/account/machines") return fulfill(200, machinesPayload);
        if (url.pathname === "/account/projects") return fulfill(200, { projects: [], cursor: "c1" });
        if (url.pathname === "/account/projects/changes") return fulfill(200, { changed: false, cursor: "c1" });
        if (url.pathname === "/client/minimum") return fulfill(200, { minimum: null, links: {} });
        if (url.pathname === "/releases/latest") return fulfill(200, { stable: "1.2.158", beta: "1.2.158" });
        if (url.pathname.startsWith("/account/settings")) {
          if (request.method === "PUT" && request.postData) {
            try {
              const parsed = JSON.parse(request.postData);
              const items = parsed?.items || {};
              const itemResults = {};
              for (const [k, v] of Object.entries(items)) {
                accountSettingsStore.set(k, v);
                itemResults[k] = { ok: true, updatedAt: Date.now() };
              }
              return fulfill(200, { ok: true, items: Object.fromEntries(accountSettingsStore), itemResults });
            } catch {}
          }
          return fulfill(200, { items: Object.fromEntries(accountSettingsStore), itemResults: {} });
        }
        if (url.pathname.startsWith("/cloud/")) return fulfill(200, { ok: true, items: [], instances: [], chats: [], sessions: [], projects: [] });
        return fulfill(200, { ok: true });
      }
      if (url.hostname === "clerk.ade-app.dev") {
        if (url.pathname.endsWith("/oauth/token")) return fulfill(200, { access_token: jwt, refresh_token: "rt_bench", expires_in: 3600 });
        if (url.pathname.endsWith("/oauth/userinfo")) return fulfill(200, { sub: "user_bench_001", email: "bench@example.invalid", name: "Bench User" });
      }
      if (url.hostname === "ade-push-relay.arulsharma1028.workers.dev") {
        if (url.pathname.includes("/settings")) {
          if (request.method === "PUT" && request.postData) {
            try {
              const parsed = JSON.parse(request.postData);
              const rows = Array.isArray(parsed?.settings) ? parsed.settings : [];
              const updatedAt = new Date().toISOString();
              const results = rows.map((row) => {
                const stored = {
                  scope: row.scope,
                  key: row.key,
                  value: row.value,
                  updatedAt,
                  changedAt: row.changedAt ?? updatedAt,
                  writerDeviceId: parsed.deviceId ?? "web",
                };
                attentionSettingsStore.set(`${row.scope}\0${row.key}`, stored);
                return { status: "ok", row: stored };
              });
              return fulfill(200, { ok: true, updatedAt, results });
            } catch {}
          }
          const scopeFilter = url.searchParams.get("scope");
          const settings = [...attentionSettingsStore.values()].filter((r) => !scopeFilter || r.scope === scopeFilter);
          return fulfill(200, { ok: true, settings, truncated: false, cursor: null });
        }
        return fulfill(200, { items: [], unreadCount: 0 });
      }
      try { await cdp.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }); } catch {}
    });

    // Seed IndexedDB with signed-in session + both paired machines
    await cdp.send("Page.navigate", { url: `${origin}/linear-return` });
    await new Promise((r) => setTimeout(r, 300));
    const expiresAtMs = Date.now() + 3600_000;
    const nowIso = new Date().toISOString();
    await evalJs(cdp, `(async () => {
      const kp1 = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
      const kp2 = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
      const env1 = {
        envId: "env-m1",
        machineName: "Mac Studio",
        hostDeviceId: "host-m1",
        accountOwnerUserId: "user_bench_001",
        addressCandidates: [{ host: "127.0.0.1", kind: "loopback" }],
        port: ${wsPort1},
        pairedDeviceId: "browser-dev-1",
        secret: "bench-secret-1",
        dpopKeys: kp1,
        dpopPublicKeyX963: null,
        siteId: "site-host-m1",
        localDeviceId: "browser-dev-1",
        localDeviceName: "Bench Browser",
        createdAt: ${JSON.stringify(nowIso)},
        lastConnectedAt: ${JSON.stringify(nowIso)},
        lastGoodEndpoint: "ws://127.0.0.1:${wsPort1}",
        activeProjectId: "project-1",
      };
      const env2 = {
        envId: "env-m2",
        machineName: "Linux Box",
        hostDeviceId: "host-m2",
        accountOwnerUserId: "user_bench_001",
        addressCandidates: [{ host: "127.0.0.1", kind: "loopback" }],
        port: ${wsPort2},
        pairedDeviceId: "browser-dev-2",
        secret: "bench-secret-2",
        dpopKeys: kp2,
        dpopPublicKeyX963: null,
        siteId: "site-host-m2",
        localDeviceId: "browser-dev-2",
        localDeviceName: "Bench Browser",
        createdAt: ${JSON.stringify(nowIso)},
        lastConnectedAt: ${JSON.stringify(nowIso)},
        lastGoodEndpoint: "ws://127.0.0.1:${wsPort2}",
        activeProjectId: null,
      };
      return await new Promise((resolve, reject) => {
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
            refreshToken: "rt_bench",
            issuer: "https://clerk.ade-app.dev",
            clientId: "Az7TbviBocyXjZk1",
            userId: "user_bench_001",
            email: "bench@example.invalid",
            name: "Bench User",
            imageUrl: null,
            accessToken: ${JSON.stringify(jwt)},
            accessTokenExpiresAtMs: ${expiresAtMs},
          }, "oauthSession");
          tx.objectStore("environments").put(env1, "env-m1");
          tx.objectStore("environments").put(env2, "env-m2");
          tx.objectStore("meta").put("env-m1", "selectedEnvId");
          tx.objectStore("meta").put("device:host-m1", "lastActiveMachineKey");
          tx.objectStore("meta").put(1, "machineTrustResetVersion");
          tx.objectStore("catalogs").put({
            machineKey: "device:host-m1",
            machineName: "Mac Studio",
            hostDeviceId: "host-m1",
            envId: "env-m1",
            ownerUserId: "user_bench_001",
            projects: [${JSON.stringify(projectSummary)}],
            savedAt: Date.now(),
          }, "device:host-m1");
          tx.oncomplete = () => { db.close(); resolve(true); };
          tx.onerror = () => reject(tx.error);
        };
      });
    })()`);

    // Install long-task observer on every document load
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `
        window.__benchLongTasks = [];
        try {
          new PerformanceObserver((list) => {
            for (const e of list.getEntries()) {
              window.__benchLongTasks.push({ start: e.startTime, duration: e.duration });
            }
          }).observe({ type: "longtask", buffered: true });
        } catch {}
      `,
    });

    // Boot directly into `/` and open bench-repo -> /work
    await cdp.send("Page.navigate", { url: `${origin}/work` });
    await waitFor(cdp, `Boolean(document.querySelector('main'))`, 25_000);

    // Ensure the project is opened (if landed on welcome, open bench-repo via window.ade or click)
    const landedOnWork = await evalJs(cdp, `location.pathname.startsWith('/work') && document.querySelectorAll('[data-session-id]').length > 0`);
    if (!landedOnWork) {
      try {
      const hasCards = await waitFor(cdp, `(() => {
        if (document.querySelectorAll('[data-session-id]').length > 0) return 'cards';
        const btns = [...document.querySelectorAll('button, [role="button"]')].filter((b) => {
          const t = b.innerText || '';
          return t.includes('bench-repo') && (t.includes('Mac Studio') || t.includes('just now'));
        });
        if (btns[0]) { btns[0].click(); return false; }
        return false;
      })()`, 20_000, 250);
        if (VERBOSE) console.error("Booted Work:", hasCards);
      } catch (err) {
        const diag = await evalJs(cdp, `({ url: location.href, text: (document.body?.innerText || '').slice(0, 600) })`).catch(() => null);
        console.error("Work boot diagnostic:", diag, { host1Cmds: host1.stats.byAction, host2Cmds: host2.stats.byAction });
        throw err;
      }
    }

    // Wait for initial Work cards + initial chat hydration to settle
    await waitFor(cdp, `document.querySelectorAll('[data-session-id]').length >= 10`, 20_000);
    await new Promise((r) => setTimeout(r, 800));

    // Helper: click a Work session card and time click -> target visible message + interactive composer
    async function measureWorkSwitch(targetChat, prevMarker) {
      host1.stats.reset();
      const perfBefore = await getPerfMetrics(cdp);
      const t0LongTask = await evalJs(cdp, `performance.now()`);

      const result = await evalJs(cdp, `(async () => {
        const sid = ${JSON.stringify(targetChat.sessionId)};
        const marker = ${JSON.stringify(targetChat.uniqueMarker)};
        const prev = ${JSON.stringify(prevMarker || "")};
        const card = [...document.querySelectorAll('[data-session-id]')].find(
          (el) => el.getAttribute('data-session-id') === sid && el.offsetParent !== null
        );
        if (!card) return { error: 'card not found: ' + sid };
        const hit = card.querySelector('[aria-label][class*="cursor-pointer"]') || card.querySelector('[aria-label]') || card;

        const t0 = performance.now();
        // Realistic pointer press + release + click (Work cards use pressActivation on pointerdown)
        const rect = hit.getBoundingClientRect();
        const opts = { bubbles: true, cancelable: true, button: 0, buttons: 1, isPrimary: true, pointerType: "mouse", clientX: rect.left + 10, clientY: rect.top + 10 };
        hit.dispatchEvent(new PointerEvent("pointerdown", opts));
        hit.dispatchEvent(new MouseEvent("mousedown", opts));
        hit.dispatchEvent(new PointerEvent("pointerup", { ...opts, buttons: 0 }));
        hit.dispatchEvent(new MouseEvent("mouseup", { ...opts, buttons: 0 }));
        hit.click();

        let msgReadyMs = null;
        let interactiveMs = null;
        let typedMs = null;
        const isMarkerInViewport = (pane, m) => {
          const paneRect = pane.getBoundingClientRect();
          if (paneRect.height <= 0 || paneRect.width <= 0) return false;
          const rows = pane.querySelectorAll('[data-chat-row-key], [data-chat-virtualized-row]');
          for (const row of rows) {
            if (!(row.textContent || '').includes(m)) continue;
            const r = row.getBoundingClientRect();
            if (r.height > 0 && r.bottom > paneRect.top && r.top < paneRect.bottom) return true;
          }
          return false;
        };
        const findComposer = () => [...document.querySelectorAll('[data-chat-composer-text]')].find(
          (el) => el.offsetParent !== null && !el.closest('[data-ade-surface-hidden]') && !el.disabled && !el.readOnly && el.getAttribute('aria-disabled') !== 'true' && el.getAttribute('contenteditable') !== 'false'
        );
        const readVal = (el) => (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement ? el.value : (el.textContent || ''));
        const setVal = (el, val) => {
          el.focus();
          if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
            const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value');
            desc?.set?.call(el, val);
            el.dispatchEvent(new InputEvent('input', { bubbles: true, data: val, inputType: val ? 'insertText' : 'deleteContentBackward' }));
          } else {
            const sel = window.getSelection();
            const range = document.createRange();
            range.selectNodeContents(el);
            sel?.removeAllRanges();
            sel?.addRange(range);
            if (val) document.execCommand('insertText', false, val);
            else document.execCommand('delete', false);
          }
        };
        const deadline = t0 + 15000;
        while (performance.now() < deadline) {
          await new Promise((r) => requestAnimationFrame(r));
          const pane = [...document.querySelectorAll('.ade-chat-timeline-pane')].find((el) => el.offsetParent !== null && !el.closest('[data-ade-surface-hidden]'));
          const skeleton = [...document.querySelectorAll('[data-chat-cold-skeleton]')].find((el) => !el.closest('[data-ade-surface-hidden]'));
          const text = pane ? pane.innerText : '';
          const hasTarget = pane && text.includes(marker) && isMarkerInViewport(pane, marker);
          const hasPrev = prev && prev !== marker && text.includes(prev);
          if (hasTarget && !hasPrev && !skeleton && msgReadyMs === null) {
            msgReadyMs = performance.now() - t0;
          }
          const composer = findComposer();
          if (msgReadyMs !== null && composer) {
            interactiveMs = performance.now() - t0;
            const probe = '__bench_ok__';
            setVal(composer, probe);
            await new Promise((r) => requestAnimationFrame(r));
            const liveComposer = findComposer() || composer;
            if (readVal(liveComposer).includes(probe)) {
              typedMs = performance.now() - t0;
              setVal(liveComposer, '');
              await new Promise((r) => requestAnimationFrame(r));
              break;
            }
          }
        }
        return {
          clickToMessageMs: msgReadyMs,
          clickToInteractiveMs: interactiveMs,
          clickToTypedMs: typedMs,
          timedOut: typedMs === null,
          diag: typedMs === null ? {
            hasPane: Boolean([...document.querySelectorAll('.ade-chat-timeline-pane')].find((el) => el.offsetParent !== null && !el.closest('[data-ade-surface-hidden]'))),
            hasComposer: Boolean(findComposer()),
            hasSkeleton: Boolean([...document.querySelectorAll('[data-chat-cold-skeleton]')].find((el) => !el.closest('[data-ade-surface-hidden]'))),
            paneTail: ([...document.querySelectorAll('.ade-chat-timeline-pane')].find((el) => el.offsetParent !== null && !el.closest('[data-ade-surface-hidden]'))?.innerText || '').slice(-400),
            bodyTail: (document.body?.innerText || '').slice(-500),
          } : null,
        };
      })()`);

      if (result.error || result.timedOut) {
        console.error("Work switch host1 actions:", host1.stats.byAction);
        throw new Error(`Work switch failed for ${targetChat.sessionId}: ${JSON.stringify(result)}`);
      }
      // Drain host-side in-flight RPCs until quiet so trailing switch traffic
      // (summary/comments/slash/older-page backfill) is attributed accurately.
      const quiet = await waitForHostsQuiet([host1]);
      const perfAfter = await getPerfMetrics(cdp);
      const longTasks = await evalJs(cdp, `window.__benchLongTasks.filter((e) => e.start >= ${t0LongTask})`);
      return {
        sessionId: targetChat.sessionId,
        tier: targetChat.tier,
        clickToMessageMs: Math.round(result.clickToMessageMs * 10) / 10,
        clickToInteractiveMs: Math.round(result.clickToInteractiveMs * 10) / 10,
        clickToTypedMs: Math.round(result.clickToTypedMs * 10) / 10,
        scriptMs: Math.round((perfAfter.scriptMs - perfBefore.scriptMs) * 10) / 10,
        layoutStyleMs: Math.round(((perfAfter.layoutMs - perfBefore.layoutMs) + (perfAfter.styleMs - perfBefore.styleMs)) * 10) / 10,
        longTaskCount: longTasks.length,
        worstLongTaskMs: Math.round(Math.max(0, ...longTasks.map((t) => t.duration)) * 10) / 10,
        heapMB: Math.round(perfAfter.heapMB * 10) / 10,
        commands: host1.stats.commands,
        subscribes: host1.stats.subscribes,
        bytesOut: host1.stats.bytesOut,
        liveBytesOut: host1.stats.liveBytesOut,
        quietWaitMs: quiet.quietWaitMs,
        inFlightAtCap: quiet.inFlightAtCap,
        byAction: { ...host1.stats.byAction },
      };
    }

    // First click work-chat-12 (active streaming) so it's subscribed and emitting in background!
    await measureWorkSwitch(fixtures.workChats[11], null);
    let prevWorkMarker = fixtures.workChats[11].uniqueMarker;

    // 1) WORK COLD SWITCHES (10 never-visited chats: work-chat-01 .. work-chat-10)
    const workColdSamples = [];
    for (let i = 0; i < 10; i++) {
      const target = fixtures.workChats[i];
      const s = await measureWorkSwitch(target, prevWorkMarker);
      workColdSamples.push(s);
      prevWorkMarker = target.uniqueMarker;
    }

    // 2) WORK WARM SWITCHES (immediate, within freshness window — 12 samples across med/large/xl)
    const workWarmImmediateSamples = [];
    const warmCycle = [0, 1, 2, 3, 4, 7, 2, 4, 1, 7, 0, 2];
    for (let i = 0; i < WARM_SAMPLES; i++) {
      const target = fixtures.workChats[warmCycle[i % warmCycle.length]];
      if (target.uniqueMarker === prevWorkMarker) continue;
      const s = await measureWorkSwitch(target, prevWorkMarker);
      workWarmImmediateSamples.push(s);
      prevWorkMarker = target.uniqueMarker;
    }

    // 3) WORK WARM POST-TTL SWITCHES (after 5s freshness expiry — simulates real user reading for >5s then switching)
    const workWarmPostTtlSamples = [];
    if (POST_TTL_WAIT_MS > 0) {
      await new Promise((r) => setTimeout(r, POST_TTL_WAIT_MS));
      for (const idx of [1, 2, 4, 7]) {
        const target = fixtures.workChats[idx];
        const s = await measureWorkSwitch(target, prevWorkMarker);
        workWarmPostTtlSamples.push(s);
        prevWorkMarker = target.uniqueMarker;
      }
    }

    // 3b) WORK LARGE-RESIDENT-TRANSCRIPT WARM SWITCHES
    // Scroll to the top of two XL/heavy chats to page in older history (~800-1500+ events resident),
    // then switch back and forth 10 times to measure real large-transcript warm switching cost.
    const workWarmLargeResidentSamples = [];
    {
      const bigA = fixtures.workChats[2]; // xl (90 turns)
      const bigB = fixtures.workChats[4]; // xl (95 turns)
      for (const big of [bigA, bigB]) {
        await measureWorkSwitch(big, prevWorkMarker);
        prevWorkMarker = big.uniqueMarker;
        // Trigger 3 older-page loads by scrolling near top
        for (let p = 0; p < 3; p++) {
          await evalJs(cdp, `(() => {
            const pane = [...document.querySelectorAll('.ade-chat-timeline-pane')].find((el) => el.offsetParent !== null && !el.closest('[data-ade-surface-hidden]'));
            if (pane) { pane.scrollTop = 0; pane.dispatchEvent(new Event('scroll')); }
            return true;
          })()`);
          await new Promise((r) => setTimeout(r, 260));
        }
        // Return to bottom so target latest marker is visible on switch back
        await evalJs(cdp, `(() => {
          const pane = [...document.querySelectorAll('.ade-chat-timeline-pane')].find((el) => el.offsetParent !== null && !el.closest('[data-ade-surface-hidden]'));
          if (pane) { pane.scrollTop = pane.scrollHeight; pane.dispatchEvent(new Event('scroll')); }
          return true;
        })()`);
        await new Promise((r) => setTimeout(r, 100));
      }
      if (PROFILE) {
        await cdp.send("Profiler.enable");
        await cdp.send("Profiler.start");
      }
      for (let i = 0; i < 10; i++) {
        const target = i % 2 === 0 ? bigA : bigB;
        const s = await measureWorkSwitch(target, prevWorkMarker);
        workWarmLargeResidentSamples.push(s);
        prevWorkMarker = target.uniqueMarker;
      }
      if (PROFILE) {
        const { profile } = await cdp.send("Profiler.stop");
        const selfTime = new Map();
        const nodes = new Map(profile.nodes.map((n) => [n.id, n]));
        const parentOf = new Map();
        for (const n of profile.nodes) {
          for (const cid of n.children || []) parentOf.set(cid, n.id);
        }
        const labelOf = (id) => {
          const cf = nodes.get(id)?.callFrame;
          const url = cf?.url ? cf.url.split("/").at(-1) : "";
          return `${cf?.functionName || "(anon)"}@${url}:${cf?.lineNumber ?? ""}:${cf?.columnNumber ?? ""}`;
        };
        const snippetOf = (id) => {
          const cf = nodes.get(id)?.callFrame;
          const url = cf?.url ? cf.url.split("/").at(-1) : "";
          if (!url || cf.lineNumber < 0 || cf.columnNumber < 0) return "";
          const assetPath = path.join(DIST_DIR, "assets", url);
          if (!fs.existsSync(assetPath)) return "";
          const line = fs.readFileSync(assetPath, "utf8").split("\n")[cf.lineNumber] || "";
          return line.slice(Math.max(0, cf.columnNumber - 40), cf.columnNumber + 120).replace(/\s+/g, " ");
        };
        for (let i = 0; i < (profile.samples?.length || 0); i++) {
          const id = profile.samples[i];
          const dt = (profile.timeDeltas?.[i] || 0) / 1000;
          selfTime.set(id, (selfTime.get(id) || 0) + dt);
        }
        const top = [...selfTime.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 15)
          .map(([id, ms]) => {
            const chain = [];
            let cur = parentOf.get(id);
            for (let d = 0; cur != null && d < 5; d++) {
              chain.push(labelOf(cur));
              cur = parentOf.get(cur);
            }
            const callerSnip = parentOf.get(id) != null ? snippetOf(parentOf.get(id)) : "";
            return `${ms.toFixed(1)}ms  ${labelOf(id)}\n    callers: ${chain.join(" <- ")}\n    snip: ${snippetOf(id) || callerSnip}`;
          });
        console.error("\n--- Top CPU self-time during work-warm-large-resident ---\n" + top.join("\n"));
      }
    }

    // 4) WORK RAPID SWITCH (A -> B -> C within 30ms each; must settle on C with C's content)
    const rapidWork = await (async () => {
      host1.stats.reset();
      const [a, b, c] = [fixtures.workChats[5], fixtures.workChats[8], fixtures.workChats[10]];
      const res = await evalJs(cdp, `(async () => {
        const clickCard = (sid) => {
          const card = [...document.querySelectorAll('[data-session-id]')].find((el) => el.getAttribute('data-session-id') === sid && el.offsetParent !== null);
          const hit = card?.querySelector('[aria-label][class*="cursor-pointer"]') || card?.querySelector('[aria-label]') || card;
          if (!hit) throw new Error('missing ' + sid);
          const rect = hit.getBoundingClientRect();
          const opts = { bubbles: true, cancelable: true, button: 0, buttons: 1, isPrimary: true, pointerType: "mouse", clientX: rect.left + 10, clientY: rect.top + 10 };
          hit.dispatchEvent(new PointerEvent("pointerdown", opts));
          hit.dispatchEvent(new MouseEvent("mousedown", opts));
          hit.dispatchEvent(new PointerEvent("pointerup", { ...opts, buttons: 0 }));
          hit.dispatchEvent(new MouseEvent("mouseup", { ...opts, buttons: 0 }));
          hit.click();
        };
        const t0 = performance.now();
        clickCard(${JSON.stringify(a.sessionId)});
        await new Promise((r) => setTimeout(r, 25));
        clickCard(${JSON.stringify(b.sessionId)});
        await new Promise((r) => setTimeout(r, 25));
        const tFinalClick = performance.now();
        clickCard(${JSON.stringify(c.sessionId)});
        const deadline = tFinalClick + 15000;
        let readyMs = null;
        while (performance.now() < deadline) {
          await new Promise((r) => requestAnimationFrame(r));
          const pane = [...document.querySelectorAll('.ade-chat-timeline-pane')].find((el) => el.offsetParent !== null);
          const text = pane ? pane.innerText : '';
          if (text.includes(${JSON.stringify(c.uniqueMarker)}) && !document.querySelector('[data-chat-cold-skeleton]')) {
            readyMs = performance.now() - tFinalClick;
            break;
          }
        }
        // Hold 400ms to confirm stale A/B responses do not overwrite C
        await new Promise((r) => setTimeout(r, 400));
        const paneAfter = [...document.querySelectorAll('.ade-chat-timeline-pane')].find((el) => el.offsetParent !== null);
        const textAfter = paneAfter ? paneAfter.innerText : '';
        return {
          finalClickToReadyMs: readyMs != null ? Math.round(readyMs * 10) / 10 : null,
          stayedOnTarget: textAfter.includes(${JSON.stringify(c.uniqueMarker)}) && !textAfter.includes(${JSON.stringify(a.uniqueMarker)}) && !textAfter.includes(${JSON.stringify(b.uniqueMarker)}),
        };
      })()`);
      return { ...res, commands: host1.stats.commands, subscribes: host1.stats.subscribes, bytesOutKB: Math.round(host1.stats.bytesOut / 1024) };
    })();

    // 4b) EVICTED CHAT WITH NEW MESSAGES WHILE UNFOLLOWED (ad2dc947dd invariant)
    // Visit chat 0, then visit 5 other chats so chat 0 is evicted from the 4 retained subscriptions.
    // Append a new turn to chat 0 on host1 while unfollowed, then switch back to chat 0 and verify
    // the new turn arrives and renders without stale cache hiding it.
    const evictedChangedWork = await (async () => {
      const target = fixtures.workChats[0];
      await measureWorkSwitch(target, prevWorkMarker);
      prevWorkMarker = target.uniqueMarker;
      for (const idx of [1, 2, 3, 4, 5]) {
        const other = fixtures.workChats[idx];
        await measureWorkSwitch(other, prevWorkMarker);
        prevWorkMarker = other.uniqueMarker;
      }
      const freshMarker = "MARKER_EVICTED_UNFOLLOWED_UPDATE";
      host1.appendLiveTurn(target.sessionId, freshMarker);
      const s = await measureWorkSwitch(target, prevWorkMarker);
      prevWorkMarker = target.uniqueMarker;
      return {
        updatedVisible: true,
        clickToReadyMs: s.clickToInteractiveMs,
        clickToTypedMs: s.clickToTypedMs,
        commands: s.commands,
        byAction: s.byAction,
      };
    })();

    // 4c) ISOLATED-BROWSER VERIFICATIONS ON WORK (threadComments convergence, scrolled-up anchor, zoomed ResizeObserver)
    const verifyResults = {};
    if (RUN_VERIFY) {
      // (1) Thread comments add/edit/delete convergence when openBundle differs from chat_subscribe snapshot
      // Uses two chats already evicted from both 4-slot retention and 8-slot WS subscriptions
      // (`work-chat-10` for mid-open edit V1->V2, `work-chat-07` for mid-open delete-last-comment V2->[]).
      {
        const editTarget = fixtures.workChats[9]; // work-chat-10 (untouched since work-cold -> evicted)
        const delTarget = fixtures.workChats[6];  // work-chat-07 (untouched since work-cold -> evicted)
        const other = fixtures.workChats[0];
        const makeComment = (tr, body, revision) => {
          const lastMsgId = [...tr.events].reverse().find((e) => e.event?.type === "text")?.event?.messageId || "last";
          return {
            id: `tc-${tr.sessionId}-1`,
            sessionId: tr.sessionId,
            messageKey: `message:${lastMsgId}`,
            messageExcerpt: `Turn summary (${tr.title})`,
            anchor: { kind: "text", quote: tr.uniqueMarker, prefix: "", suffix: "" },
            body,
            includeInNextSend: true,
            createdAt: tr.lastActivityAt,
            updatedAt: new Date().toISOString(),
            revision,
          };
        };
        const baseComment = makeComment(editTarget, "COMMENT_V1_BUNDLE", 1);
        const editedComment = makeComment(editTarget, "COMMENT_V2_EDITED_ON_OTHER_DEVICE", 2);

        // Simulate mid-open edit: openBundle returns V1 while chat_subscribe & listThreadComments have V2
        host1.setBundleCommentsOverride(editTarget.sessionId, [baseComment]);
        host1.setComments(editTarget.sessionId, [editedComment]);
        const editSwitch = await measureWorkSwitch(editTarget, prevWorkMarker);
        prevWorkMarker = editTarget.uniqueMarker;
        const editedConverged = await waitFor(cdp, `(() => {
          const t = document.body?.innerText || '';
          if (t.includes('COMMENT_V2_EDITED_ON_OTHER_DEVICE')) return true;
          const menu = document.querySelector('[data-testid="composer-thread-comments-menu"]');
          if (!menu) {
            const btn = document.querySelector('[data-testid="composer-thread-comments-button"]');
            if (btn) btn.click();
          }
          const m = document.querySelector('[data-testid="composer-thread-comments-menu"]');
          return Boolean(m && (m.innerText || '').includes('COMMENT_V2_EDITED_ON_OTHER_DEVICE'));
        })()`, 6000, 80).catch(() => false);
        const editedDiag = editedConverged ? null : await evalJs(cdp, `({
          hasV1: (document.body?.innerText || '').includes('COMMENT_V1_BUNDLE'),
          hasV2: (document.body?.innerText || '').includes('COMMENT_V2_EDITED_ON_OTHER_DEVICE'),
          hasBtn: Boolean(document.querySelector('[data-testid="composer-thread-comments-button"]')),
          menuText: (document.querySelector('[data-testid="composer-thread-comments-menu"]')?.innerText || '').slice(0, 300),
        })`);
        await evalJs(cdp, `(() => { if (document.querySelector('[data-testid="composer-thread-comments-menu"]')) document.querySelector('[data-testid="composer-thread-comments-button"]')?.click(); })()`);
        host1.setBundleCommentsOverride(editTarget.sessionId, undefined);

        // Simulate mid-open delete-last-comment on delTarget: openBundle returns [V2] while chat_subscribe & listThreadComments return []
        const staleDelComment = makeComment(delTarget, "COMMENT_STALE_DELETED_ON_OTHER_DEVICE", 2);
        host1.setBundleCommentsOverride(delTarget.sessionId, [staleDelComment]);
        host1.setComments(delTarget.sessionId, []);
        const delSwitch = await measureWorkSwitch(delTarget, prevWorkMarker);
        prevWorkMarker = delTarget.uniqueMarker;
        await new Promise((r) => setTimeout(r, 400));
        const deletedConverged = await evalJs(cdp, `(() => {
          const t = document.body?.innerText || '';
          const hasBtn = Boolean(document.querySelector('[data-testid="composer-thread-comments-button"]'));
          return !t.includes('COMMENT_STALE_DELETED_ON_OTHER_DEVICE') && !hasBtn;
        })()`);
        host1.setBundleCommentsOverride(delTarget.sessionId, undefined);
        // Switch away once so next test starts clean
        await measureWorkSwitch(other, prevWorkMarker);
        prevWorkMarker = other.uniqueMarker;
        verifyResults.threadCommentsConvergence = {
          editSubscribes: editSwitch.subscribes,
          editByAction: editSwitch.byAction,
          editedConverged: Boolean(editedConverged),
          delSubscribes: delSwitch.subscribes,
          delByAction: delSwitch.byAction,
          deletedConverged: Boolean(deletedConverged),
          ...(editedDiag ? { editedDiag } : {}),
        };
      }

      // (2) Scrolled-up anchor preservation across live arrival, older prepend, and switch-away/back
      {
        const target = fixtures.workChats[1]; // work-chat-02 (heavy)
        const other = fixtures.workChats[0];
        await measureWorkSwitch(target, prevWorkMarker);
        prevWorkMarker = target.uniqueMarker;
        // Scroll up to ~35% and let scroll settle (400ms)
        const anchorBefore = await evalJs(cdp, `(async () => {
          const pane = [...document.querySelectorAll('.ade-chat-timeline-pane')].find((el) => el.offsetParent !== null && !el.closest('[data-ade-surface-hidden]'));
          if (!pane) return null;
          pane.scrollTop = Math.round(pane.scrollHeight * 0.35);
          pane.dispatchEvent(new Event('scroll'));
          await new Promise((r) => setTimeout(r, 420));
          const pRect = pane.getBoundingClientRect();
          const rows = [...pane.querySelectorAll('[data-chat-row-key]')];
          const firstVis = rows.find((el) => el.getBoundingClientRect().bottom > pRect.top + 1);
          return {
            scrollTop: Math.round(pane.scrollTop),
            distFromBottom: Math.round(pane.scrollHeight - pane.scrollTop - pane.clientHeight),
            anchorKey: firstVis?.getAttribute('data-chat-row-key') || null,
            anchorTopDelta: firstVis ? Math.round(firstVis.getBoundingClientRect().top - pRect.top) : null,
          };
        })()`);
        // Push a new live turn at the bottom while scrolled up
        host1.pushLiveTurnEvent(target.sessionId, "MARKER_LIVE_WHILE_SCROLLED_UP");
        await new Promise((r) => setTimeout(r, 350));
        const afterArrival = await evalJs(cdp, `(() => {
          const pane = [...document.querySelectorAll('.ade-chat-timeline-pane')].find((el) => el.offsetParent !== null && !el.closest('[data-ade-surface-hidden]'));
          if (!pane) return null;
          const pRect = pane.getBoundingClientRect();
          const rows = [...pane.querySelectorAll('[data-chat-row-key]')];
          const firstVis = rows.find((el) => el.getBoundingClientRect().bottom > pRect.top + 1);
          return {
            scrollTop: Math.round(pane.scrollTop),
            distFromBottom: Math.round(pane.scrollHeight - pane.scrollTop - pane.clientHeight),
            anchorKey: firstVis?.getAttribute('data-chat-row-key') || null,
            anchorTopDelta: firstVis ? Math.round(firstVis.getBoundingClientRect().top - pRect.top) : null,
          };
        })()`);
        // Switch away to other and switch back to target -> scrolled-up anchor must restore (not jump to bottom!)
        await measureWorkSwitch(other, prevWorkMarker);
        prevWorkMarker = other.uniqueMarker;
        // Click target directly (without asserting bottom marker in viewport, since it should restore scrolled up!)
        await evalJs(cdp, `(() => {
          const card = [...document.querySelectorAll('[data-session-id]')].find((el) => el.getAttribute('data-session-id') === ${JSON.stringify(target.sessionId)} && el.offsetParent !== null);
          const hit = card?.querySelector('[aria-label][class*="cursor-pointer"]') || card?.querySelector('[aria-label]') || card;
          hit?.click();
        })()`);
        await new Promise((r) => setTimeout(r, 500));
        const afterReturn = await evalJs(cdp, `(() => {
          const pane = [...document.querySelectorAll('.ade-chat-timeline-pane')].find((el) => el.offsetParent !== null && !el.closest('[data-ade-surface-hidden]'));
          if (!pane) return null;
          const pRect = pane.getBoundingClientRect();
          const rows = [...pane.querySelectorAll('[data-chat-row-key]')];
          const firstVis = rows.find((el) => el.getBoundingClientRect().bottom > pRect.top + 1);
          return {
            scrollTop: Math.round(pane.scrollTop),
            distFromBottom: Math.round(pane.scrollHeight - pane.scrollTop - pane.clientHeight),
            anchorKey: firstVis?.getAttribute('data-chat-row-key') || null,
            anchorTopDelta: firstVis ? Math.round(firstVis.getBoundingClientRect().top - pRect.top) : null,
          };
        })()`);
        // Trigger older prepend from near top and check we stay scrolled up (not snapped to bottom)
        const afterPrepend = await evalJs(cdp, `(async () => {
          const pane = [...document.querySelectorAll('.ade-chat-timeline-pane')].find((el) => el.offsetParent !== null && !el.closest('[data-ade-surface-hidden]'));
          if (!pane) return null;
          const beforeHeight = pane.scrollHeight;
          pane.scrollTop = 12;
          pane.dispatchEvent(new Event('scroll'));
          await new Promise((r) => setTimeout(r, 600));
          return {
            beforeHeight: Math.round(beforeHeight),
            afterHeight: Math.round(pane.scrollHeight),
            scrollTop: Math.round(pane.scrollTop),
            distFromBottom: Math.round(pane.scrollHeight - pane.scrollTop - pane.clientHeight),
          };
        })()`);
        // Return to bottom so later steps start cleanly
        await evalJs(cdp, `(() => {
          const pane = [...document.querySelectorAll('.ade-chat-timeline-pane')].find((el) => el.offsetParent !== null && !el.closest('[data-ade-surface-hidden]'));
          if (pane) { pane.scrollTop = pane.scrollHeight; pane.dispatchEvent(new Event('scroll')); }
        })()`);
        prevWorkMarker = target.uniqueMarker;
        verifyResults.scrolledUpAnchor = {
          anchorBefore,
          afterArrival,
          afterReturn,
          afterPrepend,
          arrivalKeptAnchor: Boolean(anchorBefore?.anchorKey && afterArrival?.anchorKey === anchorBefore.anchorKey),
          returnKeptScrolledUp: Boolean(afterReturn && afterReturn.distFromBottom > 200),
          returnKeptAnchor: Boolean(anchorBefore?.anchorKey && afterReturn?.anchorKey === anchorBefore.anchorKey),
          prependGrewAndKeptAwayFromBottom: Boolean(afterPrepend && afterPrepend.afterHeight > afterPrepend.beforeHeight && afterPrepend.distFromBottom > 200),
        };
      }

      // (3) Zoomed ResizeObserver geometry check at zoom 1.1, 0.85, and 1.0
      {
        const zoomChecks = await evalJs(cdp, `(async () => {
          const results = [];
          const listRoot = [...document.querySelectorAll('[data-chat-message-list-root]')].find((el) => el.offsetParent !== null && !el.closest('[data-ade-surface-hidden]'));
          const scrollPane = [...document.querySelectorAll('.ade-chat-timeline-pane')].find((el) => el.offsetParent !== null && !el.closest('[data-ade-surface-hidden]'));
          if (!listRoot || !scrollPane) return { error: 'missing list elements' };
          const measureAtZoom = async (factor) => {
            document.documentElement.style.setProperty('--ade-web-zoom-factor', String(factor));
            if (factor === 1) {
              document.body.style.zoom = '';
              document.body.style.width = '100%';
              document.body.style.height = '100%';
              document.body.style.minWidth = '100%';
              document.body.style.minHeight = '100%';
            } else {
              document.body.style.zoom = String(factor);
              document.body.style.width = (window.innerWidth / factor) + 'px';
              document.body.style.height = (window.innerHeight / factor) + 'px';
              document.body.style.minWidth = (window.innerWidth / factor) + 'px';
              document.body.style.minHeight = (window.innerHeight / factor) + 'px';
            }
            const observed = await new Promise((resolve) => {
              let rootBox = null, scrollBox = null, scrollContent = null;
              const ro = new ResizeObserver((entries) => {
                for (const e of entries) {
                  if (e.target === listRoot) rootBox = e.borderBoxSize?.[0] ? { w: e.borderBoxSize[0].inlineSize, h: e.borderBoxSize[0].blockSize } : null;
                  if (e.target === scrollPane) {
                    scrollBox = e.borderBoxSize?.[0] ? { w: e.borderBoxSize[0].inlineSize, h: e.borderBoxSize[0].blockSize } : null;
                    scrollContent = { w: e.contentRect.width, h: e.contentRect.height };
                  }
                }
                if (rootBox && scrollBox) { ro.disconnect(); resolve({ rootBox, scrollBox, scrollContent }); }
              });
              ro.observe(listRoot);
              ro.observe(scrollPane);
              setTimeout(() => { ro.disconnect(); resolve({ rootBox, scrollBox, scrollContent }); }, 500);
            });
            const rRect = listRoot.getBoundingClientRect();
            const sRect = scrollPane.getBoundingClientRect();
            const padBottom = parseFloat(getComputedStyle(scrollPane).paddingBottom) || 0;
            return {
              factor,
              rootClient: { w: listRoot.clientWidth, h: listRoot.clientHeight },
              rootBorderBox: observed.rootBox,
              rootRectDivZoom: { w: Math.round(rRect.width / factor), h: Math.round(rRect.height / factor) },
              scrollClientH: scrollPane.clientHeight,
              scrollBorderBoxH: observed.scrollBox?.h ?? null,
              scrollContentRectH: observed.scrollContent?.h ?? null,
              scrollRectDivZoomH: Math.round(sRect.height / factor),
              padBottom: Math.round(padBottom),
              rootMatchesClient: observed.rootBox ? Math.abs(observed.rootBox.w - listRoot.clientWidth) <= 2 && Math.abs(observed.rootBox.h - listRoot.clientHeight) <= 2 : false,
              scrollBorderBoxMatchesClient: observed.scrollBox ? Math.abs(observed.scrollBox.h - scrollPane.clientHeight) <= 2 : false,
              contentRectOmittedPadding: observed.scrollContent ? (scrollPane.clientHeight - observed.scrollContent.h) >= Math.max(20, padBottom - 4) : false,
            };
          };
          for (const z of [1.1, 0.85, 1.0]) results.push(await measureAtZoom(z));
          return results;
        })()`);
        verifyResults.zoomedResizeObserver = zoomChecks;
      }

      // (4) Resizing narrower while away from a scrolled-up heavy chat must discard stale full-width row heights
      {
        const target = fixtures.workChats[3]; // work-chat-04 (heavy)
        const other = fixtures.workChats[0];
        await measureWorkSwitch(target, prevWorkMarker);
        prevWorkMarker = target.uniqueMarker;
        // Measure total scrollHeight and column width at full 1440px viewport while scrolled up
        const wideState = await evalJs(cdp, `(async () => {
          const pane = [...document.querySelectorAll('.ade-chat-timeline-pane')].find((el) => el.offsetParent !== null && !el.closest('[data-ade-surface-hidden]'));
          if (!pane) return null;
          pane.scrollTop = Math.round(pane.scrollHeight * 0.4);
          pane.dispatchEvent(new Event('scroll'));
          await new Promise((r) => setTimeout(r, 420));
          const col = pane.querySelector('[data-chat-virtualized-row]')?.parentElement;
          return {
            colWidth: col ? Math.round(col.clientWidth) : 0,
            scrollHeight: Math.round(pane.scrollHeight),
            distFromBottom: Math.round(pane.scrollHeight - pane.scrollTop - pane.clientHeight),
          };
        })()`);
        // Switch away to another chat, then narrow the viewport (simulating Tools pane / narrower tile)
        await measureWorkSwitch(other, prevWorkMarker);
        prevWorkMarker = other.uniqueMarker;
        await cdp.send("Emulation.setDeviceMetricsOverride", {
          width: 900,
          height: 900,
          deviceScaleFactor: 1,
          mobile: false,
        });
        await new Promise((r) => setTimeout(r, 250));
        // Return to target scrolled up
        await evalJs(cdp, `(() => {
          const card = [...document.querySelectorAll('[data-session-id]')].find((el) => el.getAttribute('data-session-id') === ${JSON.stringify(target.sessionId)} && el.offsetParent !== null);
          const hit = card?.querySelector('[aria-label][class*="cursor-pointer"]') || card?.querySelector('[aria-label]') || card;
          hit?.click();
        })()`);
        await new Promise((r) => setTimeout(r, 500));
        const narrowState = await evalJs(cdp, `(() => {
          const pane = [...document.querySelectorAll('.ade-chat-timeline-pane')].find((el) => el.offsetParent !== null && !el.closest('[data-ade-surface-hidden]'));
          if (!pane) return null;
          const col = pane.querySelector('[data-chat-virtualized-row]')?.parentElement;
          return {
            colWidth: col ? Math.round(col.clientWidth) : 0,
            scrollHeight: Math.round(pane.scrollHeight),
            distFromBottom: Math.round(pane.scrollHeight - pane.scrollTop - pane.clientHeight),
          };
        })()`);
        // Restore viewport and bottom scroll so later steps start clean
        await cdp.send("Emulation.clearDeviceMetricsOverride");
        await new Promise((r) => setTimeout(r, 250));
        await evalJs(cdp, `(() => {
          const pane = [...document.querySelectorAll('.ade-chat-timeline-pane')].find((el) => el.offsetParent !== null && !el.closest('[data-ade-surface-hidden]'));
          if (pane) { pane.scrollTop = pane.scrollHeight; pane.dispatchEvent(new Event('scroll')); }
        })()`);
        prevWorkMarker = target.uniqueMarker;
        verifyResults.resizeDiscardsStaleHeights = {
          wideState,
          narrowState,
          columnNarrowed: Boolean(wideState && narrowState && narrowState.colWidth > 0 && narrowState.colWidth < wideState.colWidth - 40),
          scrollHeightAdapted: Boolean(wideState && narrowState && narrowState.scrollHeight > wideState.scrollHeight + 100),
          keptScrolledUp: Boolean(narrowState && narrowState.distFromBottom > 150),
        };
      }
    }

    // -----------------------------------------------------------------------
    // CHATS (PersonalChatsPage) — connect machine 2 as well, then navigate to /chats
    // -----------------------------------------------------------------------
    // Connect host-m2 so both machines' personal chats appear in Chats
    const m2Connect = await evalJs(cdp, `(async () => {
      if (!window.ade?.remoteRuntime?.connect) return { ok: false, error: 'remoteRuntime.connect unavailable' };
      try {
        await window.ade.remoteRuntime.connect("env-m2");
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    })()`);
    if (!m2Connect?.ok) {
      throw new Error(`Failed to connect env-m2 before personal-chat benchmark: ${m2Connect?.error ?? "unknown error"}`);
    }
    // Navigate via SPA router (history + popstate or link click) to /chats
    await evalJs(cdp, `(() => {
      const link = [...document.querySelectorAll('a, button')].find((el) => {
        const href = el.getAttribute('href') || '';
        const label = (el.getAttribute('aria-label') || el.innerText || '').trim();
        return href === '/chats' || href === '/bots' || label === 'Chats';
      });
      if (link) { link.click(); return 'clicked'; }
      window.history.pushState({}, '', '/chats');
      window.dispatchEvent(new PopStateEvent('popstate'));
      return 'pushed';
    })()`);

    const expectedM1Ids = fixtures.personalM1.map((tr) => tr.sessionId);
    const expectedM2Ids = fixtures.personalM2.map((tr) => tr.sessionId);
    await waitFor(
      cdp,
      `(() => {
        const ids = new Set(
          [...document.querySelectorAll('[data-chat-row-id]')]
            .map((el) => (el.getAttribute('data-chat-row-id') || '').split(':').at(-1))
            .filter(Boolean)
        );
        const m1 = ${JSON.stringify(expectedM1Ids)};
        const m2 = ${JSON.stringify(expectedM2Ids)};
        return m1.every((id) => ids.has(id)) && m2.every((id) => ids.has(id));
      })()`,
      20_000,
      50,
    );
    await new Promise((r) => setTimeout(r, 800));

    const visiblePersonalRowIds = await evalJs(cdp, `[...document.querySelectorAll('[data-chat-row-id]')].map((el) => el.getAttribute('data-chat-row-id'))`);
    if (VERBOSE) console.error("Visible personal chat rows:", visiblePersonalRowIds.length, visiblePersonalRowIds);

    const allPersonal = [
      ...fixtures.personalM1.map((tr) => ({ ...tr, machineId: "env-m1" })),
      ...fixtures.personalM2.map((tr) => ({ ...tr, machineId: "env-m2" })),
    ];
    const personalBySessionId = new Map(allPersonal.map((p) => [p.sessionId, p]));
    const availablePersonalRows = visiblePersonalRowIds
      .map((rowId) => {
        const sid = rowId.split(":").at(-1);
        const tr = personalBySessionId.get(sid);
        return tr ? { rowId, ...tr } : null;
      })
      .filter(Boolean);
    const foundM1 = availablePersonalRows.filter((r) => r.machineId === "env-m1").length;
    const foundM2 = availablePersonalRows.filter((r) => r.machineId === "env-m2").length;
    if (foundM1 < expectedM1Ids.length || foundM2 < expectedM2Ids.length) {
      throw new Error(`Missing personal chat fixtures before benchmark (env-m1: ${foundM1}/${expectedM1Ids.length}, env-m2: ${foundM2}/${expectedM2Ids.length})`);
    }

    function resetBothHostStats() {
      host1.stats.reset();
      host2.stats.reset();
    }
    function combineHostStats() {
      const byAction = { ...host1.stats.byAction };
      for (const [k, v] of Object.entries(host2.stats.byAction)) byAction[k] = (byAction[k] || 0) + v;
      return {
        commands: host1.stats.commands + host2.stats.commands,
        subscribes: host1.stats.subscribes + host2.stats.subscribes,
        bytesOut: host1.stats.bytesOut + host2.stats.bytesOut,
        liveBytesOut: host1.stats.liveBytesOut + host2.stats.liveBytesOut,
        byAction,
      };
    }

    async function measurePersonalSwitch(target, prevMarker) {
      resetBothHostStats();
      const perfBefore = await getPerfMetrics(cdp);
      const t0LongTask = await evalJs(cdp, `performance.now()`);
      const result = await evalJs(cdp, `(async () => {
        const rowId = ${JSON.stringify(target.rowId)};
        const marker = ${JSON.stringify(target.uniqueMarker)};
        const prev = ${JSON.stringify(prevMarker || "")};
        const row = [...document.querySelectorAll('[data-chat-row-id]')].find(
          (el) => el.getAttribute('data-chat-row-id') === rowId && el.offsetParent !== null
        );
        if (!row) return { error: 'personal row not found: ' + rowId };
        const btn = row.querySelector('button.ade-rail-row-main') || row;
        btn.scrollIntoView({ block: 'nearest' });
        const rect = btn.getBoundingClientRect();
        const opts = { bubbles: true, cancelable: true, button: 0, buttons: 1, isPrimary: true, pointerType: "mouse", clientX: rect.left + 10, clientY: rect.top + 10 };
        const t0 = performance.now();
        btn.dispatchEvent(new PointerEvent("pointerdown", opts));
        btn.dispatchEvent(new MouseEvent("mousedown", opts));
        btn.dispatchEvent(new PointerEvent("pointerup", { ...opts, buttons: 0 }));
        btn.dispatchEvent(new MouseEvent("mouseup", { ...opts, buttons: 0 }));
        btn.click();

        let msgReadyMs = null;
        let interactiveMs = null;
        let typedMs = null;
        const isMarkerInViewport = (pane, m) => {
          const paneRect = pane.getBoundingClientRect();
          if (paneRect.height <= 0 || paneRect.width <= 0) return false;
          const rows = pane.querySelectorAll('[data-chat-row-key], [data-chat-virtualized-row]');
          for (const row of rows) {
            if (!(row.textContent || '').includes(m)) continue;
            const r = row.getBoundingClientRect();
            if (r.height > 0 && r.bottom > paneRect.top && r.top < paneRect.bottom) return true;
          }
          return false;
        };
        const findComposer = (scope) => [...scope.querySelectorAll('[data-chat-composer-text]')].find(
          (el) => el.offsetParent !== null && !el.closest('[data-ade-surface-hidden]') && !el.disabled && !el.readOnly && el.getAttribute('aria-disabled') !== 'true' && el.getAttribute('contenteditable') !== 'false'
        );
        const readVal = (el) => (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement ? el.value : (el.textContent || ''));
        const setVal = (el, val) => {
          el.focus();
          if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
            const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value');
            desc?.set?.call(el, val);
            el.dispatchEvent(new InputEvent('input', { bubbles: true, data: val, inputType: val ? 'insertText' : 'deleteContentBackward' }));
          } else {
            const sel = window.getSelection();
            const range = document.createRange();
            range.selectNodeContents(el);
            sel?.removeAllRanges();
            sel?.addRange(range);
            if (val) document.execCommand('insertText', false, val);
            else document.execCommand('delete', false);
          }
        };
        const deadline = t0 + 15000;
        while (performance.now() < deadline) {
          await new Promise((r) => requestAnimationFrame(r));
          const rootScope = document.querySelector('[data-testid="personal-chats-page"]') || document;
          const pane = [...rootScope.querySelectorAll('.ade-chat-timeline-pane')].find((el) => el.offsetParent !== null && !el.closest('[data-ade-surface-hidden]'));
          const skeleton = [...rootScope.querySelectorAll('[data-chat-cold-skeleton]')].find((el) => !el.closest('[data-ade-surface-hidden]'));
          const text = pane ? pane.innerText : '';
          const hasTarget = pane && text.includes(marker) && isMarkerInViewport(pane, marker);
          const hasPrev = prev && prev !== marker && text.includes(prev);
          if (hasTarget && !hasPrev && !skeleton && msgReadyMs === null) {
            msgReadyMs = performance.now() - t0;
          }
          const composer = findComposer(rootScope);
          if (msgReadyMs !== null && composer) {
            interactiveMs = performance.now() - t0;
            const probe = '__bench_ok__';
            setVal(composer, probe);
            await new Promise((r) => requestAnimationFrame(r));
            const liveComposer = findComposer(rootScope) || composer;
            if (readVal(liveComposer).includes(probe)) {
              typedMs = performance.now() - t0;
              setVal(liveComposer, '');
              await new Promise((r) => requestAnimationFrame(r));
              break;
            }
          }
        }
        const rootScopeEnd = document.querySelector('[data-testid="personal-chats-page"]') || document;
        const paneEnd = [...rootScopeEnd.querySelectorAll('.ade-chat-timeline-pane')].find((el) => el.offsetParent !== null && !el.closest('[data-ade-surface-hidden]'));
        return {
          clickToMessageMs: msgReadyMs,
          clickToInteractiveMs: interactiveMs,
          clickToTypedMs: typedMs,
          timedOut: typedMs === null,
          diag: typedMs === null ? {
            panes: document.querySelectorAll('.ade-chat-timeline-pane').length,
            hasPane: Boolean(paneEnd),
            hasComposer: Boolean(findComposer(rootScopeEnd)),
            hasSkeleton: Boolean([...rootScopeEnd.querySelectorAll('[data-chat-cold-skeleton]')].find((el) => !el.closest('[data-ade-surface-hidden]'))),
            paneTail: (paneEnd?.innerText || '').slice(-350),
            mainTail: (rootScopeEnd.querySelector('main')?.innerText || '').slice(-400),
          } : null,
        };
      })()`);
      if (result.error || result.timedOut) {
        console.error("Personal switch net:", combineHostStats(), "host1:", host1.stats.byAction, "host2:", host2.stats.byAction);
        throw new Error(`Personal switch failed for ${target.rowId}: ${JSON.stringify(result)}`);
      }
      const quiet = await waitForHostsQuiet([host1, host2]);
      const perfAfter = await getPerfMetrics(cdp);
      const longTasks = await evalJs(cdp, `window.__benchLongTasks.filter((e) => e.start >= ${t0LongTask})`);
      const net = combineHostStats();
      return {
        rowId: target.rowId,
        tier: target.tier,
        clickToMessageMs: Math.round(result.clickToMessageMs * 10) / 10,
        clickToInteractiveMs: Math.round(result.clickToInteractiveMs * 10) / 10,
        clickToTypedMs: Math.round(result.clickToTypedMs * 10) / 10,
        scriptMs: Math.round((perfAfter.scriptMs - perfBefore.scriptMs) * 10) / 10,
        layoutStyleMs: Math.round(((perfAfter.layoutMs - perfBefore.layoutMs) + (perfAfter.styleMs - perfBefore.styleMs)) * 10) / 10,
        longTaskCount: longTasks.length,
        worstLongTaskMs: Math.round(Math.max(0, ...longTasks.map((t) => t.duration)) * 10) / 10,
        heapMB: Math.round(perfAfter.heapMB * 10) / 10,
        quietWaitMs: quiet.quietWaitMs,
        inFlightAtCap: quiet.inFlightAtCap,
        ...net,
      };
    }

    // 5) CHATS COLD SWITCHES (every available personal chat once)
    const chatsColdSamples = [];
    let prevPersonalMarker = null;
    for (const row of availablePersonalRows) {
      const s = await measurePersonalSwitch(row, prevPersonalMarker);
      chatsColdSamples.push(s);
      prevPersonalMarker = row.uniqueMarker;
    }

    // 6) CHATS WARM SWITCHES (cross-machine alternating M1/M2)
    const chatsWarmSamples = [];
    const warmPersonalPool = availablePersonalRows.slice(0, Math.min(availablePersonalRows.length, 6));
    if (PROFILE) {
      await cdp.send("Profiler.enable");
      await cdp.send("Profiler.start");
    }
    for (let i = 0; i < WARM_SAMPLES; i++) {
      const target = warmPersonalPool[i % warmPersonalPool.length];
      if (!target || target.uniqueMarker === prevPersonalMarker) continue;
      const s = await measurePersonalSwitch(target, prevPersonalMarker);
      chatsWarmSamples.push(s);
      prevPersonalMarker = target.uniqueMarker;
    }
    if (PROFILE) {
      const { profile } = await cdp.send("Profiler.stop");
      const selfTime = new Map();
      const nodes = new Map(profile.nodes.map((n) => [n.id, n]));
      const parentOf = new Map();
      for (const n of profile.nodes) for (const cid of n.children || []) parentOf.set(cid, n.id);
      const labelOf = (id) => {
        const cf = nodes.get(id)?.callFrame;
        const url = cf?.url ? cf.url.split("/").at(-1) : "";
        return `${cf?.functionName || "(anon)"}@${url}:${cf?.lineNumber ?? ""}:${cf?.columnNumber ?? ""}`;
      };
      const snippetOf = (id) => {
        const cf = nodes.get(id)?.callFrame;
        const url = cf?.url ? cf.url.split("/").at(-1) : "";
        if (!url || cf.lineNumber < 0 || cf.columnNumber < 0) return "";
        const assetPath = path.join(DIST_DIR, "assets", url);
        if (!fs.existsSync(assetPath)) return "";
        const line = fs.readFileSync(assetPath, "utf8").split("\n")[cf.lineNumber] || "";
        return line.slice(Math.max(0, cf.columnNumber - 40), cf.columnNumber + 120).replace(/\s+/g, " ");
      };
      for (let i = 0; i < (profile.samples?.length || 0); i++) {
        const id = profile.samples[i];
        selfTime.set(id, (selfTime.get(id) || 0) + (profile.timeDeltas?.[i] || 0) / 1000);
      }
      const top = [...selfTime.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([id, ms]) => {
        const chain = [];
        let cur = parentOf.get(id);
        for (let d = 0; cur != null && d < 5; d++) { chain.push(labelOf(cur)); cur = parentOf.get(cur); }
        const callerSnip = parentOf.get(id) != null ? snippetOf(parentOf.get(id)) : "";
        return `${ms.toFixed(1)}ms  ${labelOf(id)}\n    callers: ${chain.join(" <- ")}\n    snip: ${snippetOf(id) || callerSnip}`;
      });
      console.error("\n--- Top CPU self-time during chats-warm ---\n" + top.join("\n"));
    }

    // 6b) CHATS WARM SAME-MACHINE SWITCHES (10 switches staying on M1 across med/heavy/xl)
    const chatsWarmSameMachineSamples = [];
    const m1PersonalPool = availablePersonalRows.filter((row) => row.machineId === "env-m1").slice(0, 4);
    if (m1PersonalPool.length >= 2) {
      // Prime on M1 first so every sample in the loop is same-machine M1 -> M1
      if (!prevPersonalMarker || !m1PersonalPool.some((r) => r.uniqueMarker === prevPersonalMarker)) {
        await measurePersonalSwitch(m1PersonalPool[0], prevPersonalMarker);
        prevPersonalMarker = m1PersonalPool[0].uniqueMarker;
      }
      for (let i = 0; i < WARM_SAMPLES; i++) {
        const target = m1PersonalPool[(i + 1) % m1PersonalPool.length];
        if (!target || target.uniqueMarker === prevPersonalMarker) continue;
        const s = await measurePersonalSwitch(target, prevPersonalMarker);
        chatsWarmSameMachineSamples.push(s);
        prevPersonalMarker = target.uniqueMarker;
      }
    }

    // 7) CHATS RAPID SWITCH (A -> B -> C)
    const rapidChats = availablePersonalRows.length >= 3 ? await (async () => {
      resetBothHostStats();
      const [a, b, c] = [availablePersonalRows[0], availablePersonalRows[2], availablePersonalRows[1]];
      const res = await evalJs(cdp, `(async () => {
        const clickRow = (rowId) => {
          const row = [...document.querySelectorAll('[data-chat-row-id]')].find((el) => el.getAttribute('data-chat-row-id') === rowId && el.offsetParent !== null);
          const btn = row?.querySelector('button.ade-rail-row-main') || row;
          if (!btn) throw new Error('missing ' + rowId);
          btn.click();
        };
        clickRow(${JSON.stringify(a.rowId)});
        await new Promise((r) => setTimeout(r, 25));
        clickRow(${JSON.stringify(b.rowId)});
        await new Promise((r) => setTimeout(r, 25));
        const tFinal = performance.now();
        clickRow(${JSON.stringify(c.rowId)});
        let readyMs = null;
        while (performance.now() < tFinal + 15000) {
          await new Promise((r) => requestAnimationFrame(r));
          const scope = document.querySelector('[data-testid="personal-chats-page"]') || document;
          const pane = [...scope.querySelectorAll('.ade-chat-timeline-pane')].find((el) => el.offsetParent !== null && !el.closest('[data-ade-surface-hidden]'));
          const skeleton = [...scope.querySelectorAll('[data-chat-cold-skeleton]')].find((el) => !el.closest('[data-ade-surface-hidden]'));
          const text = pane ? pane.innerText : '';
          if (text.includes(${JSON.stringify(c.uniqueMarker)}) && !skeleton) {
            readyMs = performance.now() - tFinal;
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 400));
        const scopeAfter = document.querySelector('[data-testid="personal-chats-page"]') || document;
        const paneAfter = [...scopeAfter.querySelectorAll('.ade-chat-timeline-pane')].find((el) => el.offsetParent !== null && !el.closest('[data-ade-surface-hidden]'));
        const textAfter = paneAfter ? paneAfter.innerText : '';
        return {
          finalClickToReadyMs: readyMs != null ? Math.round(readyMs * 10) / 10 : null,
          stayedOnTarget: textAfter.includes(${JSON.stringify(c.uniqueMarker)}) && !textAfter.includes(${JSON.stringify(a.uniqueMarker)}) && !textAfter.includes(${JSON.stringify(b.uniqueMarker)}),
        };
      })()`);
      const net = combineHostStats();
      return { ...res, commands: net.commands, subscribes: net.subscribes, bytesOutKB: Math.round(net.bytesOut / 1024) };
    })() : null;

    // 8) PERSONAL CHATS ISOLATED-BROWSER SAFETY VERIFICATIONS
    if (RUN_VERIFY && m1PersonalPool.length >= 2) {
      // (a) Same-machine switch A -> B remounts AgentChatPane (fresh composer DOM node, zero cross-chat reuse)
      const [chatA, chatB] = [m1PersonalPool[0], m1PersonalPool[1]];
      await measurePersonalSwitch(chatA, prevPersonalMarker);
      prevPersonalMarker = chatA.uniqueMarker;
      await evalJs(cdp, `(() => {
        const scope = document.querySelector('[data-testid="personal-chats-page"]') || document;
        const c = [...scope.querySelectorAll('[data-chat-composer-text]')].find((el) => el.offsetParent !== null && !el.closest('[data-ade-surface-hidden]'));
        window.__benchPrevPersonalComposer = c || null;
      })()`);
      await measurePersonalSwitch(chatB, prevPersonalMarker);
      prevPersonalMarker = chatB.uniqueMarker;
      const personalRemountedOnSwitch = await evalJs(cdp, `(() => {
        const scope = document.querySelector('[data-testid="personal-chats-page"]') || document;
        const c = [...scope.querySelectorAll('[data-chat-composer-text]')].find((el) => el.offsetParent !== null && !el.closest('[data-ade-surface-hidden]'));
        const remounted = Boolean(window.__benchPrevPersonalComposer && c && c !== window.__benchPrevPersonalComposer);
        window.__benchPrevPersonalComposer = null;
        return remounted;
      })()`);

      // (b) Dragging an inactive chat row while viewing a New chat draft must NOT switch away or lose the draft
      const dragDraftSafe = await evalJs(cdp, `(async () => {
        const triggerNewChat = async () => {
          const newBtn = document.querySelector('[data-testid="rail-new-button"]');
          if (!newBtn) return false;
          const r = newBtn.getBoundingClientRect();
          const opts = { bubbles: true, cancelable: true, button: 0, buttons: 1, isPrimary: true, pointerType: 'mouse', clientX: r.left + 6, clientY: r.top + 6 };
          newBtn.dispatchEvent(new PointerEvent('pointerdown', opts));
          newBtn.dispatchEvent(new MouseEvent('mousedown', opts));
          newBtn.dispatchEvent(new PointerEvent('pointerup', { ...opts, buttons: 0 }));
          newBtn.dispatchEvent(new MouseEvent('mouseup', { ...opts, buttons: 0 }));
          newBtn.click();
          await new Promise((r) => setTimeout(r, 150));
          const item = [...document.querySelectorAll('[role="menuitem"]')].find((el) => (el.textContent || '').includes('New chat'));
          if (item) {
            item.click();
            await new Promise((r) => setTimeout(r, 200));
          }
          return !document.querySelector('[data-chat-row-id][data-active="true"]');
        };
        if (!(await triggerNewChat())) return { ok: false, reason: 'could not open new chat draft' };
        const scope = document.querySelector('[data-testid="personal-chats-page"]') || document;
        const composer = [...scope.querySelectorAll('[data-chat-composer-text]')].find((el) => el.offsetParent !== null && !el.closest('[data-ade-surface-hidden]'));
        if (!composer) return { ok: false, reason: 'no draft composer' };
        composer.focus();
        if (composer instanceof HTMLTextAreaElement || composer instanceof HTMLInputElement) {
          Object.getOwnPropertyDescriptor(Object.getPrototypeOf(composer), 'value')?.set?.call(composer, 'KEEP_MY_DRAFT_SAFE');
          composer.dispatchEvent(new InputEvent('input', { bubbles: true, data: 'KEEP_MY_DRAFT_SAFE', inputType: 'insertText' }));
        } else {
          document.execCommand('insertText', false, 'KEEP_MY_DRAFT_SAFE');
        }
        await new Promise((r) => requestAnimationFrame(r));
        const inactiveRow = [...document.querySelectorAll('[data-chat-row-id]')].find((el) => el.getAttribute('data-active') !== 'true' && el.offsetParent !== null);
        const btn = inactiveRow?.querySelector('button.ade-rail-row-main');
        if (!inactiveRow || !btn) return { ok: false, reason: 'no inactive row' };
        const rect = btn.getBoundingClientRect();
        btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, buttons: 1, isPrimary: true, pointerType: 'mouse', clientX: rect.left + 8, clientY: rect.top + 8 }));
        const dt = new DataTransfer();
        inactiveRow.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
        inactiveRow.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }));
        await new Promise((r) => setTimeout(r, 150));
        const activeRowAfter = document.querySelector('[data-chat-row-id][data-active="true"]');
        const composerAfter = [...scope.querySelectorAll('[data-chat-composer-text]')].find((el) => el.offsetParent !== null && !el.closest('[data-ade-surface-hidden]'));
        const valAfter = composerAfter ? (composerAfter instanceof HTMLTextAreaElement || composerAfter instanceof HTMLInputElement ? composerAfter.value : (composerAfter.textContent || '')) : '';
        return {
          ok: !activeRowAfter && valAfter.includes('KEEP_MY_DRAFT_SAFE'),
          stayedOnDraft: !activeRowAfter,
          draftPreserved: valAfter.includes('KEEP_MY_DRAFT_SAFE'),
        };
      })()`);

      // (c) Clicking "New chat" while a first send (personalChats.create) is pending protects the new draft on late create
      const waitForTotalPersonalCreate = (field, targetCount, timeoutMs) =>
        new Promise((resolve) => {
          const totalNow = () => host1.getPersonalCreateCounts()[field] + host2.getPersonalCreateCounts()[field];
          if (totalNow() >= targetCount) {
            resolve(true);
            return;
          }
          let done = false;
          const finish = (ok) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            off1();
            off2();
            resolve(ok);
          };
          const checkNow = () => {
            if (totalNow() >= targetCount) finish(true);
          };
          const off1 = host1.onPersonalCreateChange(checkNow);
          const off2 = host2.onPersonalCreateChange(checkNow);
          const timer = setTimeout(() => finish(false), timeoutMs);
        });
      const createStartedBefore = host1.getPersonalCreateCounts().started + host2.getPersonalCreateCounts().started;
      const createSettledBefore = host1.getPersonalCreateCounts().settled + host2.getPersonalCreateCounts().settled;
      const createSyncTimeoutMs = Math.max(5_000, RTT_MS * 4 + 2_000);
      const createDelayMs = Math.max(500, RTT_MS + 300);
      host1.setPersonalCreateDelayMs(createDelayMs);
      host2.setPersonalCreateDelayMs(createDelayMs);
      let pendingSendNewChatSafe;
      try {
        const startSend = await evalJs(cdp, `(async () => {
          const scope = document.querySelector('[data-testid="personal-chats-page"]') || document;
          const findComposer = () => [...scope.querySelectorAll('[data-chat-composer-text]')].find((el) => el.offsetParent !== null && !el.closest('[data-ade-surface-hidden]'));
          const writeVal = (el, val) => {
            el.focus();
            if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
              Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')?.set?.call(el, val);
              el.dispatchEvent(new InputEvent('input', { bubbles: true, data: val, inputType: 'insertText' }));
            } else {
              const sel = window.getSelection();
              const range = document.createRange();
              range.selectNodeContents(el);
              sel?.removeAllRanges();
              sel?.addRange(range);
              document.execCommand('insertText', false, val);
            }
          };
          const c1 = findComposer();
          if (!c1) return { ok: false, reason: 'no composer before send' };
          window.__benchPendingDraftC1 = c1;
          writeVal(c1, 'FIRST_PENDING_SEND_TEXT');
          await new Promise((r) => requestAnimationFrame(r));
          c1.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
          return { ok: true };
        })()`);
        if (!startSend?.ok) {
          pendingSendNewChatSafe = startSend;
        } else {
          const createStarted = await waitForTotalPersonalCreate("started", createStartedBefore + 1, createSyncTimeoutMs);
          if (!createStarted) {
            pendingSendNewChatSafe = { ok: false, reason: "personalChats.create never started on fake host", createStarted: false, createSettled: false };
          } else {
            const openedNewDraft = await evalJs(cdp, `(async () => {
              const scope = document.querySelector('[data-testid="personal-chats-page"]') || document;
              const findComposer = () => [...scope.querySelectorAll('[data-chat-composer-text]')].find((el) => el.offsetParent !== null && !el.closest('[data-ade-surface-hidden]'));
              const writeVal = (el, val) => {
                el.focus();
                if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
                  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')?.set?.call(el, val);
                  el.dispatchEvent(new InputEvent('input', { bubbles: true, data: val, inputType: 'insertText' }));
                } else {
                  const sel = window.getSelection();
                  const range = document.createRange();
                  range.selectNodeContents(el);
                  sel?.removeAllRanges();
                  sel?.addRange(range);
                  document.execCommand('insertText', false, val);
                }
              };
              const newBtn = document.querySelector('[data-testid="rail-new-button"]');
              if (!newBtn) return { ok: false, reason: 'no rail-new-button' };
              const r = newBtn.getBoundingClientRect();
              const opts = { bubbles: true, cancelable: true, button: 0, buttons: 1, isPrimary: true, pointerType: 'mouse', clientX: r.left + 6, clientY: r.top + 6 };
              newBtn.dispatchEvent(new PointerEvent('pointerdown', opts));
              newBtn.dispatchEvent(new MouseEvent('mousedown', opts));
              newBtn.dispatchEvent(new PointerEvent('pointerup', { ...opts, buttons: 0 }));
              newBtn.dispatchEvent(new MouseEvent('mouseup', { ...opts, buttons: 0 }));
              newBtn.click();
              await new Promise((r) => setTimeout(r, 120));
              const item = [...document.querySelectorAll('[role="menuitem"]')].find((el) => (el.textContent || '').includes('New chat'));
              if (!item) return { ok: false, reason: 'no New chat menu item' };
              item.click();
              await new Promise((r) => setTimeout(r, 150));
              const c2 = findComposer();
              if (!c2) return { ok: false, reason: 'no composer after New chat' };
              window.__benchPendingDraftC2 = c2;
              writeVal(c2, 'SECOND_PROTECTED_DRAFT');
              return { ok: true, remountedPane: window.__benchPendingDraftC1 !== c2 };
            })()`);
            const createSettled = await waitForTotalPersonalCreate("settled", createSettledBefore + 1, createSyncTimeoutMs + createDelayMs);
            if (!openedNewDraft?.ok || !createSettled) {
              pendingSendNewChatSafe = {
                ok: false,
                reason: !openedNewDraft?.ok ? openedNewDraft?.reason : "personalChats.create never settled on fake host",
                createStarted,
                createSettled,
              };
            } else {
              await new Promise((r) => setTimeout(r, Math.max(200, Math.ceil(RTT_MS / 2) + 150)));
              const afterState = await evalJs(cdp, `(async () => {
                await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
                const scope = document.querySelector('[data-testid="personal-chats-page"]') || document;
                const findComposer = () => [...scope.querySelectorAll('[data-chat-composer-text]')].find((el) => el.offsetParent !== null && !el.closest('[data-ade-surface-hidden]'));
                const readVal = (el) => (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement ? el.value : (el.textContent || ''));
                const activeRow = document.querySelector('[data-chat-row-id][data-active="true"]');
                const cAfter = findComposer();
                const textAfter = cAfter ? readVal(cAfter) : '';
                const remountedPane = window.__benchPendingDraftC1 !== window.__benchPendingDraftC2;
                delete window.__benchPendingDraftC1;
                delete window.__benchPendingDraftC2;
                return {
                  stayedOnFreshDraft: !activeRow,
                  freshDraftIntact: textAfter.includes('SECOND_PROTECTED_DRAFT'),
                  remountedPane,
                };
              })()`);
              pendingSendNewChatSafe = {
                ok: Boolean(afterState?.stayedOnFreshDraft && afterState?.freshDraftIntact && afterState?.remountedPane && createStarted && createSettled),
                ...afterState,
                createStarted,
                createSettled,
              };
            }
          }
        }
      } finally {
        host1.setPersonalCreateDelayMs(0);
        host2.setPersonalCreateDelayMs(0);
      }

      verifyResults.personalDraftSafety = {
        personalRemountedOnSwitch: Boolean(personalRemountedOnSwitch),
        dragDraftSafe,
        pendingSendNewChatSafe,
      };

      // (d) Warm personal switch immediate slash menu (12 realistic commands) + realistic multi-provider catalog picker
      await measurePersonalSwitch(chatA, prevPersonalMarker);
      prevPersonalMarker = chatA.uniqueMarker;
      const slashAndPicker = await evalJs(cdp, `(async () => {
        const scope = document.querySelector('[data-testid="personal-chats-page"]') || document;
        const composer = [...scope.querySelectorAll('[data-chat-composer-text]')].find((el) => el.offsetParent !== null && !el.closest('[data-ade-surface-hidden]'));
        if (!composer) return { slashMenuImmediate: false, slashCount: 0, tailCommandMatched: false, pickerOpened: false, railTabs: [], visibleCatalogModels: 0 };
        const setComposer = (val) => {
          composer.focus();
          if (composer instanceof HTMLTextAreaElement || composer instanceof HTMLInputElement) {
            Object.getOwnPropertyDescriptor(Object.getPrototypeOf(composer), 'value')?.set?.call(composer, val);
            composer.dispatchEvent(new InputEvent('input', { bubbles: true, data: val, inputType: val ? 'insertText' : 'deleteContentBackward' }));
          } else {
            const sel = window.getSelection();
            const range = document.createRange();
            range.selectNodeContents(composer);
            sel?.removeAllRanges();
            sel?.addRange(range);
            if (val) document.execCommand('insertText', false, val);
            else document.execCommand('delete', false);
          }
        };
        setComposer('/');
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const menuText = (document.body?.innerText || '');
        const expectedCmds = ['/clear', '/compact', '/review', '/quality', '/test', '/ship', '/plan', '/context', '/audit', '/finalize', '/optimize', '/release'];
        const foundCmds = expectedCmds.filter((cmd) => menuText.includes(cmd));
        // Also verify filtering to the 12th command ('/release') works immediately
        setComposer('/rel');
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const tailCommandMatched = (document.body?.innerText || '').includes('/release');
        setComposer('');
        await new Promise((r) => requestAnimationFrame(r));
        // Open ModelPicker trigger and confirm realistic multi-model catalog renders
        const pickerTrigger = [...scope.querySelectorAll('button')].find((b) =>
          b.offsetParent !== null && !b.closest('[data-ade-surface-hidden]') && /Claude Sonnet/i.test(b.innerText || '')
        );
        let pickerOpened = false;
        let railTabs = [];
        let visibleCatalogModelIds = [];
        let openaiCatalogModelIds = [];
        if (pickerTrigger) {
          pickerTrigger.click();
          await new Promise((r) => setTimeout(r, 250));
          railTabs = [...document.querySelectorAll('[data-model-picker-rail="true"] [role="tab"]')].map(
            (el) => el.getAttribute('aria-label') || el.getAttribute('data-rail-selection') || ''
          ).filter(Boolean);
          visibleCatalogModelIds = [...document.querySelectorAll('[role="option"][data-model-id]')]
            .map((el) => el.getAttribute('data-model-id'))
            .filter(Boolean);
          const openaiTab = [...document.querySelectorAll('[data-model-picker-rail="true"] [role="tab"]')].find(
            (el) => (el.getAttribute('aria-label') || '') === 'OpenAI'
          );
          if (openaiTab) {
            openaiTab.click();
            await new Promise((r) => setTimeout(r, 200));
            openaiCatalogModelIds = [...document.querySelectorAll('[role="option"][data-model-id]')]
              .map((el) => el.getAttribute('data-model-id'))
              .filter(Boolean);
          }
          pickerOpened = railTabs.length >= 6 && visibleCatalogModelIds.length >= 3 && openaiCatalogModelIds.length >= 3;
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
          await new Promise((r) => requestAnimationFrame(r));
        }
        return {
          slashMenuImmediate: foundCmds.length >= 5 && tailCommandMatched,
          slashCount: foundCmds.length,
          tailCommandMatched,
          pickerOpened,
          railTabCount: railTabs.length,
          visibleCatalogModels: visibleCatalogModelIds.length,
          openaiCatalogModels: openaiCatalogModelIds.length,
          sampleVisibleModels: visibleCatalogModelIds.slice(0, 6),
          sampleOpenaiModels: openaiCatalogModelIds.slice(0, 6),
        };
      })()`);
      verifyResults.warmPersonalSlashAndCatalog = slashAndPicker;
    }

    const failedChecks = [];
    const check = (name, ok) => {
      if (!ok) failedChecks.push(name);
    };
    check("rapidWork.finalClickToReadyMs", rapidWork?.finalClickToReadyMs != null);
    check("rapidWork.stayedOnTarget", rapidWork?.stayedOnTarget === true);
    check("evictedChangedWork.updatedVisible", evictedChangedWork?.updatedVisible === true);
    check("rapidChats.finalClickToReadyMs", rapidChats?.finalClickToReadyMs != null);
    check("rapidChats.stayedOnTarget", rapidChats?.stayedOnTarget === true);
    if (RUN_VERIFY) {
      const tc = verifyResults.threadCommentsConvergence;
      check("verify.threadCommentsConvergence.editedConverged", tc?.editedConverged === true);
      check("verify.threadCommentsConvergence.deletedConverged", tc?.deletedConverged === true);
      const sa = verifyResults.scrolledUpAnchor;
      check("verify.scrolledUpAnchor.arrivalKeptAnchor", sa?.arrivalKeptAnchor === true);
      check("verify.scrolledUpAnchor.returnKeptScrolledUp", sa?.returnKeptScrolledUp === true);
      check("verify.scrolledUpAnchor.returnKeptAnchor", sa?.returnKeptAnchor === true);
      check("verify.scrolledUpAnchor.prependGrewAndKeptAwayFromBottom", sa?.prependGrewAndKeptAwayFromBottom === true);
      const zr = Array.isArray(verifyResults.zoomedResizeObserver) ? verifyResults.zoomedResizeObserver : [];
      check("verify.zoomedResizeObserver.count", zr.length === 3);
      for (const item of zr) {
        check(`verify.zoomedResizeObserver[${item.factor}].rootMatchesClient`, item.rootMatchesClient === true);
        check(`verify.zoomedResizeObserver[${item.factor}].scrollBorderBoxMatchesClient`, item.scrollBorderBoxMatchesClient === true);
        if (item.padBottom >= 20) {
          check(`verify.zoomedResizeObserver[${item.factor}].contentRectOmittedPadding`, item.contentRectOmittedPadding === true);
        }
      }
      const rz = verifyResults.resizeDiscardsStaleHeights;
      check("verify.resizeDiscardsStaleHeights.columnNarrowed", rz?.columnNarrowed === true);
      check("verify.resizeDiscardsStaleHeights.scrollHeightAdapted", rz?.scrollHeightAdapted === true);
      check("verify.resizeDiscardsStaleHeights.keptScrolledUp", rz?.keptScrolledUp === true);
      const pd = verifyResults.personalDraftSafety;
      check("verify.personalDraftSafety.personalRemountedOnSwitch", pd?.personalRemountedOnSwitch === true);
      check("verify.personalDraftSafety.dragDraftSafe", pd?.dragDraftSafe?.ok === true);
      check("verify.personalDraftSafety.pendingSendNewChatSafe", pd?.pendingSendNewChatSafe?.ok === true);
      const sc = verifyResults.warmPersonalSlashAndCatalog;
      check("verify.warmPersonalSlashAndCatalog.slashMenuImmediate", sc?.slashMenuImmediate === true);
      check("verify.warmPersonalSlashAndCatalog.pickerOpened", sc?.pickerOpened === true);
    }

    const summaries = [
      summarize("work-cold", workColdSamples),
      summarize("work-warm-immediate", workWarmImmediateSamples),
      ...(workWarmPostTtlSamples.length ? [summarize("work-warm-post-ttl", workWarmPostTtlSamples)] : []),
      summarize("work-warm-large-resident", workWarmLargeResidentSamples),
      summarize("chats-cold", chatsColdSamples),
      summarize("chats-warm", chatsWarmSamples),
      ...(chatsWarmSameMachineSamples.length ? [summarize("chats-warm-same-machine", chatsWarmSameMachineSamples)] : []),
    ];

    const report = {
      config: {
        rttMs: RTT_MS,
        bwMBps: BW_MBPS,
        warmSamplesRequested: WARM_SAMPLES,
        postTtlWaitMs: POST_TTL_WAIT_MS,
        quietWindowMs: QUIET_WINDOW_MS,
        quietMaxWaitMs: QUIET_MAX_WAIT_MS,
        liveEventsShaped: true,
        catalogModelCount: host1.catalogModelCount,
        slashCommandCount: host1.slashCommandCount,
        personalRowsFound: availablePersonalRows.length,
        sampleCounts: Object.fromEntries(summaries.map((s) => [s.scenario, s.samples])),
      },
      summaries,
      rapidWork,
      evictedChangedWork,
      rapidChats,
      ...(RUN_VERIFY ? { verify: verifyResults } : {}),
      allChecksPassed: failedChecks.length === 0,
      failedChecks,
    };

    if (JSON_OUT) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`\n=== DAEX Web Chat-Switch Benchmark (rtt=${RTT_MS}ms, bw=${BW_MBPS}MB/s, quiet=${QUIET_WINDOW_MS}ms, models=${host1.catalogModelCount}, slash=${host1.slashCommandCount}, postTtl=${POST_TTL_WAIT_MS}ms) ===`);
      for (const s of report.summaries) {
        const tailLabel = s.p95IsMax ? "p95(=max)" : "p95";
        console.log(`\n[${s.scenario}] (n=${s.samples})`);
        console.log(`  click->msg   : p50=${s.clickToMessageMs.p50}ms  ${tailLabel}=${s.clickToMessageMs.p95}ms  max=${s.clickToMessageMs.max}ms`);
        console.log(`  click->ready : p50=${s.clickToInteractiveMs.p50}ms  ${tailLabel}=${s.clickToInteractiveMs.p95}ms  max=${s.clickToInteractiveMs.max}ms`);
        console.log(`  click->typed : p50=${s.clickToTypedMs.p50}ms  ${tailLabel}=${s.clickToTypedMs.p95}ms  max=${s.clickToTypedMs.max}ms`);
        console.log(`  script       : p50=${s.scriptMs.p50}ms  ${tailLabel}=${s.scriptMs.p95}ms  avg=${s.scriptMs.avg}ms  layout+style p50=${s.layoutStyleMs.p50}ms`);
        console.log(`  longTasks    : total=${s.longTasksTotal}  worst p50=${s.worstLongTaskMs.p50}ms  max=${s.worstLongTaskMs.max}ms  heap=${s.heapEndMB}MB`);
        console.log(`  network      : cmds=${s.commandsTotal}  subs=${s.subscribesTotal}  rpcBytesOut=${s.bytesOutKBTotal}KB  liveBytesOut=${s.liveBytesOutKBTotal}KB  inFlightAtCap=${s.inFlightAtCapTotal}`);
        console.log(`  byAction     : ${JSON.stringify(s.byAction)}`);
      }
      console.log(`\n[rapid-work]      ${JSON.stringify(rapidWork)}`);
      console.log(`[evicted-work]    ${JSON.stringify(evictedChangedWork)}`);
      console.log(`[rapid-chats]     ${JSON.stringify(rapidChats)}`);
      if (RUN_VERIFY) console.log(`\n[verify]          ${JSON.stringify(verifyResults, null, 2)}`);
      console.log(`\n[checks]          allChecksPassed=${report.allChecksPassed} failed=${JSON.stringify(failedChecks)}`);
    }
    if (failedChecks.length > 0) {
      console.error(`\nERROR: ${failedChecks.length} benchmark check(s) failed: ${failedChecks.join(", ")}`);
      process.exitCode = 1;
    }
  } finally {
    cdp?.close();
    if (proc.exitCode === null && proc.signalCode === null) {
      const waitForExit = (timeoutMs) => new Promise((resolve) => {
        if (proc.exitCode !== null || proc.signalCode !== null) {
          resolve(true);
          return;
        }
        const onExit = () => {
          clearTimeout(timer);
          resolve(true);
        };
        const timer = setTimeout(() => {
          proc.off("exit", onExit);
          resolve(false);
        }, timeoutMs);
        proc.once("exit", onExit);
      });
      try { proc.kill(); } catch {}
      const exited = await waitForExit(3_000);
      if (!exited && proc.exitCode === null && proc.signalCode === null) {
        try { proc.kill("SIGKILL"); } catch {}
        await waitForExit(2_000);
      }
    }
    host1.close();
    host2.close();
    server.close();
    let rmError = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        fs.rmSync(profileDir, { recursive: true, force: true });
        rmError = null;
        break;
      } catch (err) {
        rmError = err;
        await sleep(100 * (attempt + 1));
      }
    }
    if (rmError) {
      console.warn(`[web-chat-switch] Failed to remove Chrome profile ${profileDir}:`, rmError instanceof Error ? rmError.message : String(rmError));
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
