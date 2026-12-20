#!/usr/bin/env node
// Remote CUA Chaos Bench runner — executes inside the ephemeral NoMac Cloud Mac.
// Expects `cua-stack.mjs`, `ade-notch-helper`, `bench-vision-helper`, `chaos-web-server.mjs`,
// and `chaos-scenarios.mjs` in the same directory. Reads GEMINI_API_KEY strictly from env.

import { execFile, spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startChaosWebServer } from "./chaos-web-server.mjs";
import { CHAOS_SCENARIOS, resetDesktopBetweenScenarios } from "./chaos-scenarios.mjs";
import { CHAOS_V2_SCENARIOS } from "./chaos-v2-scenarios.mjs";
import { CHAOS_V3_SCENARIOS } from "./chaos-v3-scenarios.mjs";
import { generateFuzzScenarios } from "./chaos-fuzzer.mjs";

const execFileAsync = promisify(execFile);
const WORK_DIR = path.dirname(fileURLToPath(import.meta.url));
const NOTCH_HELPER = path.join(WORK_DIR, "ade-notch-helper");
const VISION_HELPER = path.join(WORK_DIR, "bench-vision-helper");
const CHAT_ID = "nomac-chaos-bench";
const GEMINI_API_BASE = "https://generativelanguage.googleapis.com";

function startVisionHelper() {
  const child = spawn(VISION_HELPER, [], { stdio: ["pipe", "pipe", "pipe"] });
  child.stderr.resume();
  let nextId = 0;
  const waiting = new Map();
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    try {
      const msg = JSON.parse(line);
      const fn = waiting.get(String(msg.id));
      if (fn) {
        waiting.delete(String(msg.id));
        fn(msg);
      }
    } catch {
      // ignore
    }
  });
  const ask = (payload, timeoutMs = 15_000) =>
    new Promise((resolve) => {
      const id = `v${++nextId}`;
      const timer = setTimeout(() => {
        waiting.delete(id);
        resolve({ id, ok: false, reason: "timeout" });
      }, timeoutMs);
      waiting.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ ...payload, id })}\n`);
    });

  return {
    async ping() {
      const r = await ask({ op: "ping" }, 5_000);
      return r.ok === true;
    },
    async ocr(filePath) {
      const r = await ask({ op: "ocr", path: filePath }, 15_000);
      if (r.ok) {
        return {
          ok: true,
          available: true,
          imgW: r.imgW,
          imgH: r.imgH,
          ocrMs: r.ocrMs,
          boxes: r.boxes,
        };
      }
      return { ok: false, available: true, reason: r.reason || "ocr_failed" };
    },
    async encodeImage(filePath, maxWidth = 1280, options) {
      const r = await ask(
        {
          op: "jpeg",
          path: filePath,
          maxWidth,
          quality: 0.72,
          ...(options?.marks?.length ? { marks: options.marks } : {}),
          ...(options?.crop ? { crop: options.crop } : {}),
        },
        15_000,
      );
      if (r.ok && r.base64) {
        return { mimeType: r.mimeType || "image/jpeg", base64: r.base64 };
      }
      const raw = await fs.promises.readFile(filePath);
      return { mimeType: "image/png", base64: raw.toString("base64") };
    },
    async imagesDiffer(beforePath, afterPath, beforeBytes) {
      const r = await ask(
        {
          op: "diff",
          beforePath,
          afterPath,
          ...(beforeBytes && beforeBytes.length > 0 ? { beforeBase64: beforeBytes.toString("base64") } : {}),
        },
        10_000,
      );
      return r.ok ? r.differ !== false : true;
    },
    dispose() {
      try {
        child.stdin.end();
      } catch {}
      setTimeout(() => child.kill("SIGKILL"), 400).unref();
    },
  };
}

// Headless native driver: spawns real `ade-notch-helper --screen-control-stage-v1` with an in-process
// virtual brake (no human on a headless cloud Mac; zero Input Monitoring / ade-capture-helper needed).
function createHeadlessStartNative() {
  return async (handlers) => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "daex-bench-copilot-"));
    const latchPath = path.join(folder, "latch");
    fs.writeFileSync(latchPath, Buffer.alloc(8), { mode: 0o600, flag: "wx" });
    const tag = randomInt(1, 2 ** 47);

    let ended = false;
    let nextId = 0;
    const waiting = new Map();
    const stageChild = spawn(NOTCH_HELPER, ["--screen-control-stage-v1"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    stageChild.stderr.resume();
    stageChild.stdin.on("error", () => {});

    const dispose = () => {
      if (ended) return;
      ended = true;
      for (const fn of [...waiting.values()]) fn({ ok: false, code: "not_started" });
      waiting.clear();
      try {
        if (!stageChild.stdin.destroyed) stageChild.stdin.end();
      } catch {}
      setTimeout(() => {
        if (stageChild.exitCode == null && stageChild.signalCode == null) stageChild.kill("SIGKILL");
      }, 1_000).unref();
      fs.rmSync(folder, { recursive: true, force: true });
    };

    const lost = () => {
      if (ended) return;
      dispose();
      handlers.onLost();
    };
    stageChild.once("error", lost);
    stageChild.once("close", lost);

    readline.createInterface({ input: stageChild.stdout }).on("line", (line) => {
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      if (ended || !ev || typeof ev !== "object") return;
      if (ev.type === "result") {
        const fn = waiting.get(String(ev.id));
        if (fn) {
          waiting.delete(String(ev.id));
          fn(ev);
        }
      } else if (typeof ev.type === "string") {
        handlers.onEvent(ev);
      }
    });

    const stage = (cmd) => {
      if (!ended && !stageChild.stdin.destroyed) {
        stageChild.stdin.write(`${JSON.stringify(cmd)}\n`);
      }
    };

    const ask = (cmd, timeoutMs = 15_000) =>
      new Promise((resolve) => {
        if (ended) return resolve({ ok: false, code: "not_started" });
        const id = `q${++nextId}`;
        const timer = setTimeout(() => {
          waiting.delete(id);
          resolve({ ok: false, code: "timeout" });
        }, timeoutMs);
        waiting.set(id, (reply) => {
          clearTimeout(timer);
          resolve(reply);
        });
        stage({ ...cmd, id });
      });

    // Virtual brake: immediately confirms armed with idleMs=10000 (> WATCHING_IDLE_MS=5s, < AWAY_MS=5m)
    const brake = (cmd) => {
      if (ended) return;
      if (cmd.type === "arm") {
        queueMicrotask(() => {
          if (!ended) handlers.onEvent({ type: "armed", epoch: cmd.epoch, idleMs: 10_000 });
        });
      }
    };

    stage({ type: "start", tag, latchPath, brakePid: process.pid });
    const screens = await ask({ type: "displays" }, 10_000);
    if (!screens.ok) {
      dispose();
      throw new Error(`ade-notch-helper displays failed: ${JSON.stringify(screens)}`);
    }
    return { folder, brake, stage, ask, dispose };
  };
}

async function runGeminiLiveWsTurn({ apiKey, model = "gemini-3.8-live", prompt, windowsSummary, frameBase64, voicePrompt, voiceTools, timeoutMs = 15_000 }) {
  const url = `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(apiKey)}`;
  const decls = voiceTools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }));
  return await new Promise((resolve, reject) => {
    let settled = false;
    const ws = new WebSocket(url);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { ws.close(); } catch {}
      reject(new Error("ws_live_timeout"));
    }, timeoutMs);
    const done = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch {}
      resolve(val);
    };
    const toolCalls = [];
    let replyText = "";
    const t0 = Date.now();
    ws.onopen = () => {
      const generationConfig = {
        responseModalities: ["AUDIO"],
        mediaResolution: "MEDIA_RESOLUTION_HIGH",
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Puck" } } },
        ...(model === "gemini-4-live" ? { thinkingConfig: { thinkingLevel: "MINIMAL" } } : {}),
      };
      ws.send(JSON.stringify({
        setup: {
          model: `models/${model}`,
          generationConfig,
          systemInstruction: { parts: [{ text: voicePrompt }] },
          tools: [{ functionDeclarations: decls }],
          outputAudioTranscription: {},
        },
      }));
    };
    ws.onmessage = async (ev) => {
      try {
        const raw = typeof ev.data === "string"
          ? ev.data
          : ev.data instanceof Blob
            ? await ev.data.text()
            : Buffer.from(ev.data).toString("utf8");
        const m = JSON.parse(raw);
        if (m.setupComplete) {
          if (frameBase64) {
            ws.send(JSON.stringify({ realtimeInput: { video: { mimeType: "image/jpeg", data: frameBase64 } } }));
          }
          const parts = [];
          if (windowsSummary) parts.push({ text: `[DESKTOP_STATE]\nWINDOWS_NOW:\n${windowsSummary}` });
          parts.push({ text: prompt });
          ws.send(JSON.stringify({ clientContent: { turns: [{ role: "user", parts }], turnComplete: true } }));
        } else if (m.toolCall?.functionCalls?.length) {
          for (const fc of m.toolCall.functionCalls) {
            toolCalls.push({ id: fc.id, name: fc.name, args: fc.args || {} });
          }
          done({ toolCalls, replyText: replyText.trim(), routerMs: Date.now() - t0 });
        } else if (m.serverContent?.outputTranscription?.text) {
          replyText += m.serverContent.outputTranscription.text;
        } else if (m.serverContent?.turnComplete) {
          done({ toolCalls, replyText: replyText.trim(), routerMs: Date.now() - t0 });
        }
      } catch (err) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      }
    };
    ws.onerror = () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error("ws_live_error"));
      }
    };
    ws.onclose = (ev) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`ws_live_closed_${ev.code}:${ev.reason || ""}`));
      }
    };
  });
}

async function runConversationalCheck(apiKey, goal, windowsSummary, voicePrompt, voiceTools) {
  const res = await runGeminiLiveWsTurn({
    apiKey,
    model: "gemini-3.8-live",
    prompt: goal,
    windowsSummary,
    voicePrompt,
    voiceTools,
  });
  return {
    toolCalls: res.toolCalls.map((c) => c.name),
    replyText: res.replyText,
  };
}

function inferPrimaryTier(traces, directTiers, kind) {
  if (kind === "conversational") return "CONV-NOOP";
  if (kind === "voice-ws-e2e" && directTiers.length > 0 && traces.length === 0) return `WS+${directTiers[0]}`;
  if (directTiers.length > 0 && traces.length === 0) return directTiers[0];
  const tiers = [];
  for (const t of traces) {
    const tier = t?.data?.tier;
    if (typeof tier === "string" && tier) tiers.push(tier);
  }
  if (tiers.includes("SOLO-LIVE") && (tiers.includes("T1") || tiers.includes("T2") || tiers.includes("T3"))) return "HYBRID(T0->T1)";
  if (tiers.includes("SOLO-LIVE")) return "SOLO-LIVE";
  if (tiers.includes("T3")) return "T3";
  if (tiers.includes("T2")) return "T2";
  if (tiers.includes("T1")) return "T1";
  if (tiers.includes("T0.5")) return "T0.5";
  if (tiers.includes("T0-SEM")) return "T0-SEM";
  if (tiers.includes("T0-WIN")) return "T0-WIN";
  if (tiers.includes("T0-NAV")) return "T0-NAV";
  if (tiers.includes("T0-INPUT")) return "T0-INPUT";
  if (directTiers.length > 0) return directTiers[0];
  return "UNKNOWN";
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]);
}

function renderMarkdownScorecard(report) {
  const lines = [];
  lines.push("# NoMac Cloud Mac CUA Chaos Bench Scorecard");
  lines.push("");
  lines.push(`- **Passed:** ${report.summary.passed}/${report.summary.total} (${report.summary.passRate}%)`);
  lines.push(`- **Profile:** \`${report.meta.profile}\` | **macOS:** ${report.meta.macos} | **Display:** ${report.meta.display}`);
  lines.push(`- **Latency:** p50 = **${report.summary.p50Ms}ms**, p95 = **${report.summary.p95Ms}ms**, total = ${(report.summary.totalMs / 1000).toFixed(1)}s`);
  lines.push("");
  lines.push("## Tier Breakdown");
  lines.push("| Tier | Count | Passed | Pass Rate | p50 ms |");
  lines.push("| --- | ---: | ---: | ---: | ---: |");
  for (const [tier, stats] of Object.entries(report.tierBreakdown)) {
    lines.push(`| ${tier} | ${stats.total} | ${stats.passed} | ${stats.passRate}% | ${stats.p50Ms} |`);
  }
  lines.push("");
  lines.push("## Category Breakdown");
  lines.push("| Category | Passed | Total | Pass Rate | p50 ms |");
  lines.push("| --- | ---: | ---: | ---: | ---: |");
  for (const [cat, stats] of Object.entries(report.categoryBreakdown)) {
    lines.push(`| ${cat} | ${stats.passed} | ${stats.total} | ${stats.passRate}% | ${stats.p50Ms} |`);
  }
  lines.push("");
  lines.push("## Scenario Results");
  lines.push("| # | Status | ID | Category | Tier | Turns | ms | Verification Detail |");
  lines.push("| ---: | :---: | --- | --- | --- | ---: | ---: | --- |");
  report.results.forEach((r, idx) => {
    const icon = r.pass ? "PASS" : "FAIL";
    const detail = String(r.verifyDetail || r.error || "").replace(/\|/g, "\\|").slice(0, 96);
    lines.push(`| ${idx + 1} | **${icon}** | \`${r.id}\` | ${r.category} | ${r.tier} | ${r.turns} | ${r.ms} | ${detail} |`);
  });
  const failures = report.results.filter((r) => !r.pass);
  if (failures.length > 0) {
    lines.push("");
    lines.push("## Failure Traces");
    for (const f of failures) {
      lines.push(`### \`${f.id}\` (${f.title})`);
      lines.push(`- **Verify:** ${f.verifyDetail}`);
      if (f.error) lines.push(`- **Error:** ${f.error}`);
      if (f.postCheckFailures?.length) lines.push(`- **Post-check failures:** ${f.postCheckFailures.join("; ")}`);
      lines.push(`- **Summary:** ${f.summary}`);
      if (f.traceTail?.length) {
        lines.push("```json");
        lines.push(JSON.stringify(f.traceTail, null, 2));
        lines.push("```");
      }
    }
  }
  return `${lines.join("\n")}\n`;
}

async function main() {
  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  if (!apiKey) {
    console.error("ERROR: GEMINI_API_KEY is missing in remote runtime env.");
    process.exit(1);
  }

  const cuaStack = await import(path.join(WORK_DIR, "cua-stack.mjs"));
  const {
    createScreenControlService,
    executeDirectVoiceTool,
    formatWindowsSummary,
    invalidateActiveScreenControlForChat,
    runFastCuaGoal,
    runHybridCuaGoal,
    runSoloLiveCuaGoal,
    VOICE_FAST_SYSTEM_PROMPT,
    VOICE_FAST_TOOLS,
  } = cuaStack;

  const FILTER = process.env.CUA_BENCH_FILTER || "";
  const CATEGORY = process.env.CUA_BENCH_CATEGORY || "";
  const SUITE = (process.env.CUA_BENCH_SUITE || "v1").toLowerCase();
  const FUZZ_COUNT = Number(process.env.CUA_BENCH_FUZZ || 0);
  const FUZZ_SEED = Number(process.env.CUA_BENCH_SEED || 20261217);
  const SMOKE = process.env.CUA_BENCH_SMOKE === "1";
  const TIER_PROFILE = process.env.CUA_BENCH_PROFILE || "auto-flash";
  const SCENARIO_TIMEOUT_MS = Number(process.env.CUA_BENCH_TIMEOUT_MS || 90_000);
  const runSelectedGoal = (goalOpts) =>
    TIER_PROFILE === "hybrid" || TIER_PROFILE === "hybrid-low"
      ? runHybridCuaGoal({
        ...goalOpts,
        geminiApiKey: goalOpts.apiKey,
        strategy: "hybrid",
        tier0ThinkingLevel: TIER_PROFILE === "hybrid-low" ? "LOW" : "MINIMAL",
      })
      : TIER_PROFILE === "solo-live" || TIER_PROFILE === "solo-live-low"
        ? runSoloLiveCuaGoal({
          ...goalOpts,
          model: "gemini-4-live",
          thinkingLevel: TIER_PROFILE === "solo-live-low" ? "LOW" : "MINIMAL",
          enableSetOfMarks: true,
        })
        : runFastCuaGoal({ ...goalOpts, enableSetOfMarks: true });

  let scenarios = [];
  if (SUITE === "v1") scenarios = [...CHAOS_SCENARIOS];
  else if (SUITE === "v2") scenarios = [...CHAOS_V2_SCENARIOS];
  else if (SUITE === "v3") scenarios = [...CHAOS_V3_SCENARIOS];
  else if (SUITE === "all") scenarios = [...CHAOS_SCENARIOS, ...CHAOS_V2_SCENARIOS, ...CHAOS_V3_SCENARIOS];
  else if (SUITE === "fuzz") scenarios = [];
  else scenarios = [...CHAOS_SCENARIOS, ...CHAOS_V2_SCENARIOS, ...CHAOS_V3_SCENARIOS];

  if (FUZZ_COUNT > 0) {
    scenarios.push(...generateFuzzScenarios(FUZZ_COUNT, FUZZ_SEED));
  }
  if (SMOKE) scenarios = scenarios.filter((s) => s.smoke);
  if (CATEGORY) {
    const set = new Set(CATEGORY.split(",").map((c) => c.trim().toLowerCase()).filter(Boolean));
    scenarios = scenarios.filter((s) => set.has(s.category));
  }
  if (FILTER) {
    const re = new RegExp(FILTER, "i");
    scenarios = scenarios.filter((s) => re.test(s.id) || re.test(s.title) || re.test(s.category));
  }

  const webServer = await startChaosWebServer(18741);
  const vision = startVisionHelper();
  if (!(await vision.ping())) {
    throw new Error("bench-vision-helper failed ping");
  }

  const activeHolds = new Map();
  let holdCounter = 1;
  const copilot = createScreenControlService({
    cloud: false,
    skipReview: true,
    isScout: (id) => id === CHAT_ID,
    inputOrigin: (id) => (id === CHAT_ID ? { source: "desktop", local: true, at: Date.now() } : null),
    startNative: createHeadlessStartNative(),
    ocr: (file) => vision.ocr(file),
    holds: {
      takeOver: ({ chatSessionId }) => {
        const holdId = `hold_${holdCounter++}`;
        activeHolds.set(holdId, { holdId, chatSessionId });
        return { holdId, chatSessionId, kind: "screen", laneId: null, startedAt: new Date().toISOString() };
      },
      handBack: ({ holdId }) => {
        activeHolds.delete(holdId);
        return { holdId, endedAt: new Date().toISOString() };
      },
      list: ({ chatSessionId }) => [...activeHolds.values()].filter((h) => h.chatSessionId === chatSessionId),
    },
  });

  const callCtx = { chatSessionId: CHAT_ID };
  copilot.noteTurnStarted(CHAT_ID);
  await copilot.start(callCtx, { mode: "drive" });

  const adapter = {
    look: (input) => copilot.look(callCtx, input),
    batch: (args) => copilot.batch(callCtx, args),
  };

  const initialLook = await adapter.look({ scope: "display" });
  const macosVersion = await execFileAsync("/usr/bin/sw_vers", ["-productVersion"])
    .then((r) => r.stdout.trim())
    .catch(() => "unknown");
  const displayStr = initialLook?.display
    ? `${initialLook.display.width}x${initialLook.display.height}`
    : `${initialLook?.width}x${initialLook?.height}`;
  console.log(`BENCH READY: macOS=${macosVersion} display=${displayStr} scenarios=${scenarios.length} profile=${TIER_PROFILE}`);

  const ctx = {
    baseUrl: webServer.baseUrl,
    getWebState: async () => webServer.getState(),
    getV3State: async () => webServer.getV3State(),
    resetWeb: async () => webServer.reset(),
    resetV3: async () => webServer.resetV3(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    async sh(cmd) {
      const { stdout } = await execFileAsync("/bin/bash", ["-lc", cmd], { timeout: 20_000 });
      return stdout;
    },
    async osascript(script) {
      const { stdout } = await execFileAsync("/usr/bin/osascript", ["-e", script], { timeout: 20_000 });
      return stdout;
    },
    look: () => adapter.look({ scope: "display" }),
    lastRun: null,
  };

  const results = [];
  const suiteStart = Date.now();

  try {
    for (let i = 0; i < scenarios.length; i++) {
      const sc = scenarios[i];
      const t0 = Date.now();
      const traces = [];
      const directTiers = [];
      let runMeta = { ok: false, verified: false, turns: 0, summary: "", error: "", postCheckFailures: [] };

      try {
        await resetDesktopBetweenScenarios(ctx);
        if (sc.setup) await sc.setup(ctx);

        const ctrl = new AbortController();
        const isMulti = sc.kind === "multi-turn" || sc.kind === "streaming-voice-ws";
        const timeoutMs = sc.timeoutMs || (isMulti ? Math.max(SCENARIO_TIMEOUT_MS, 180_000) : SCENARIO_TIMEOUT_MS);
        const timer = setTimeout(() => ctrl.abort("scenario_timeout"), timeoutMs);
        let stopAmbush = null;
        if (typeof sc.ambush === "function") {
          stopAmbush = await sc.ambush(ctx);
        }

        try {
          if (sc.kind === "voice-direct") {
            const tools = await sc.buildVoiceTools(ctx);
            let warmLook = null;
            for (const tool of tools) {
              const direct = await executeDirectVoiceTool({
                name: tool.name,
                args: tool.args,
                copilot: adapter,
                warmLook,
                imagesDiffer: (a, b, bytes) => vision.imagesDiffer(a, b, bytes),
              });
              if (direct.handled) {
                directTiers.push(direct.tier);
                warmLook = direct.finalLook;
                runMeta.ok = direct.ok;
                runMeta.verified = direct.verified;
                runMeta.turns += 1;
                runMeta.summary = direct.summary;
                if (direct.postCheckFailures?.length) runMeta.postCheckFailures.push(...direct.postCheckFailures);
              } else {
                const escalated = await runSelectedGoal({
                  goal: direct.escalateGoal,
                  apiKey,
                  tierProfile: TIER_PROFILE,
                  signal: ctrl.signal,
                  initialLook: direct.finalLook ?? undefined,
                  copilot: adapter,
                  encodeImage: (p, w, o) => vision.encodeImage(p, w, o),
                  imagesDiffer: (a, b, bytes) => vision.imagesDiffer(a, b, bytes),
                  onTrace: (ev) => traces.push(ev),
                });
                warmLook = escalated.finalLook ?? null;
                runMeta.ok = escalated.ok;
                runMeta.verified = escalated.verified;
                runMeta.turns += escalated.turns;
                runMeta.summary = escalated.summary;
                if (escalated.error) runMeta.error = escalated.error;
                if (escalated.postCheckFailures?.length) runMeta.postCheckFailures.push(...escalated.postCheckFailures);
              }
            }
          } else if (sc.kind === "multi-turn") {
            const recentLines = [];
            let lastApp = "";
            for (const turnSpec of sc.turns) {
              const r = await runSelectedGoal({
                goal: turnSpec.goal,
                apiKey,
                tierProfile: TIER_PROFILE,
                maxTurns: turnSpec.maxTurns ?? sc.maxTurns ?? 7,
                recentContext: recentLines.length ? recentLines.join("\n") : undefined,
                expectedApp: lastApp || undefined,
                signal: ctrl.signal,
                copilot: adapter,
                encodeImage: (p, w, o) => vision.encodeImage(p, w, o),
                imagesDiffer: (a, b, bytes) => vision.imagesDiffer(a, b, bytes),
                onTrace: (ev) => traces.push(ev),
              });
              const focused = r.finalLook?.windows?.find((w) => w.focused);
              if (focused?.app) lastApp = focused.app;
              recentLines.push(`"${turnSpec.goal}" -> ${r.ok ? "ok" : "FAILED"}: ${r.summary}`);
              runMeta.ok = r.ok;
              runMeta.verified = r.verified;
              runMeta.turns += r.turns;
              runMeta.summary = r.summary;
              if (r.error) runMeta.error = r.error;
              if (r.postCheckFailures?.length) runMeta.postCheckFailures.push(...r.postCheckFailures);
            }
          } else if (sc.kind === "streaming-voice-ws") {
            // Persistent multi-turn real Gemini Live WebSocket session simulating continuous streaming voice!
            const model = sc.voiceModel || "gemini-3.8-live";
            const url = `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(apiKey)}`;
            const decls = VOICE_FAST_TOOLS.map((t) => ({
              name: t.name,
              description: t.description,
              parameters: t.parameters,
            }));
            const ws = new WebSocket(url);
            const wsQueue = [];
            let wsWaiter = null;
            let wsClosed = false;
            ws.onmessage = async (ev) => {
              try {
                const raw = typeof ev.data === "string"
                  ? ev.data
                  : ev.data instanceof Blob
                    ? await ev.data.text()
                    : Buffer.from(ev.data).toString("utf8");
                const m = JSON.parse(raw);
                if (wsWaiter) {
                  const fn = wsWaiter;
                  wsWaiter = null;
                  fn(m);
                } else {
                  wsQueue.push(m);
                }
              } catch {}
            };
            ws.onclose = () => {
              wsClosed = true;
              if (wsWaiter) {
                const fn = wsWaiter;
                wsWaiter = null;
                fn(null);
              }
            };
            const nextWsMsg = (waitMs = 15_000) =>
              new Promise((resolve) => {
                if (wsQueue.length) return resolve(wsQueue.shift());
                if (wsClosed) return resolve(null);
                const tm = setTimeout(() => {
                  wsWaiter = null;
                  resolve(null);
                }, waitMs);
                wsWaiter = (m) => {
                  clearTimeout(tm);
                  resolve(m);
                };
              });
            try {
              await new Promise((res, rej) => {
                ws.onopen = () => res();
                ws.onerror = () => rej(new Error("streaming_ws_connect_error"));
              });
              ws.send(JSON.stringify({
                setup: {
                  model: `models/${model}`,
                  generationConfig: {
                    responseModalities: ["AUDIO"],
                    mediaResolution: "MEDIA_RESOLUTION_HIGH",
                    speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Puck" } } },
                    ...(model === "gemini-4-live" ? { thinkingConfig: { thinkingLevel: "MINIMAL" } } : {}),
                  },
                  systemInstruction: { parts: [{ text: VOICE_FAST_SYSTEM_PROMPT }] },
                  tools: [{ functionDeclarations: decls }],
                  outputAudioTranscription: {},
                  contextWindowCompression: { triggerTokens: "25000", slidingWindow: { targetTokens: "12000" } },
                },
              }));
              let setupOk = false;
              for (let k = 0; k < 10; k++) {
                const m = await nextWsMsg(10_000);
                if (!m) break;
                if (m.setupComplete) { setupOk = true; break; }
              }
              if (!setupOk) throw new Error("streaming_ws_setup_failed");

              runMeta.toolCalls = [];
              runMeta.turnToolCalls = [];
              const recentCtx = [];
              let warmLook = await adapter.look({ scope: "display" });
              for (const turnSpec of sc.turns) {
                const frame = await vision.encodeImage(warmLook.screenshotPath, 1280);
                ws.send(JSON.stringify({ realtimeInput: { video: { mimeType: "image/jpeg", data: frame.base64 } } }));
                ws.send(JSON.stringify({
                  clientContent: {
                    turns: [{
                      role: "user",
                      parts: [
                        { text: `[DESKTOP_STATE]\nWINDOWS_NOW:\n${formatWindowsSummary(warmLook)}` },
                        { text: turnSpec.prompt },
                      ],
                    }],
                    turnComplete: true,
                  },
                }));

                let calls = [];
                const deadline = Date.now() + 14_000;
                while (Date.now() < deadline) {
                  const m = await nextWsMsg(Math.max(500, deadline - Date.now()));
                  if (!m) break;
                  if (m.toolCall?.functionCalls?.length) {
                    calls = m.toolCall.functionCalls;
                    break;
                  }
                  if (m.serverContent?.turnComplete) break;
                }

                const fnResponses = [];
                const thisTurnCalls = [];
                for (const fc of calls) {
                  const name = String(fc.name || "");
                  const args = fc.args && typeof fc.args === "object" ? fc.args : {};
                  const callSig = `${name}(${JSON.stringify(args)})`;
                  runMeta.toolCalls.push(callSig);
                  thisTurnCalls.push(callSig);
                  if (name === "window_action" || name === "navigate_window" || name === "quick_act") {
                    const direct = await executeDirectVoiceTool({
                      name,
                      args,
                      copilot: adapter,
                      warmLook,
                      imagesDiffer: (a, b, bytes) => vision.imagesDiffer(a, b, bytes),
                    });
                    if (direct.finalLook) warmLook = direct.finalLook;
                    if (direct.handled) {
                      directTiers.push(direct.tier || "T0");
                      runMeta.ok = direct.ok;
                      runMeta.verified = direct.verified;
                      runMeta.turns += 1;
                      runMeta.summary = direct.summary;
                      recentCtx.push(`"${turnSpec.prompt}" -> ${direct.ok ? "ok" : "FAILED"}: ${direct.summary}`);
                      fnResponses.push({
                        id: fc.id,
                        name,
                        response: { ok: direct.ok, summary: direct.summary, WINDOWS_NOW: formatWindowsSummary(warmLook) },
                      });
                    } else {
                      const r = await runFastCuaGoal({
                        goal: direct.escalateGoal,
                        apiKey,
                        tierProfile: TIER_PROFILE,
                        maxTurns: turnSpec.maxTurns ?? sc.maxTurns ?? 20,
                        initialLook: direct.finalLook ?? warmLook,
                        recentContext: recentCtx.slice(-5).join("\n") || undefined,
                        signal: ctrl.signal,
                        copilot: adapter,
                        encodeImage: (p, w, o) => vision.encodeImage(p, w, o),
                        imagesDiffer: (a, b, bytes) => vision.imagesDiffer(a, b, bytes),
                        onTrace: (ev) => traces.push(ev),
                      });
                      if (r.finalLook) warmLook = r.finalLook;
                      runMeta.ok = r.ok;
                      runMeta.verified = r.verified;
                      runMeta.turns += r.turns;
                      runMeta.summary = r.summary;
                      recentCtx.push(`"${turnSpec.prompt}" -> ${r.ok ? "ok" : "FAILED"}: ${r.summary}`);
                      fnResponses.push({
                        id: fc.id,
                        name,
                        response: { ok: r.ok, summary: r.summary, WINDOWS_NOW: formatWindowsSummary(warmLook) },
                      });
                    }
                  } else if (name === "do_on_screen") {
                    const r = await runSelectedGoal({
                      goal: String(args.goal || turnSpec.prompt),
                      apiKey,
                      tierProfile: TIER_PROFILE,
                      maxTurns: turnSpec.maxTurns ?? sc.maxTurns ?? 20,
                      initialLook: warmLook,
                      recentContext: recentCtx.slice(-5).join("\n") || undefined,
                      signal: ctrl.signal,
                      copilot: adapter,
                      encodeImage: (p, w, o) => vision.encodeImage(p, w, o),
                      imagesDiffer: (a, b, bytes) => vision.imagesDiffer(a, b, bytes),
                      onTrace: (ev) => traces.push(ev),
                    });
                    if (r.finalLook) warmLook = r.finalLook;
                    runMeta.ok = r.ok;
                    runMeta.verified = r.verified;
                    runMeta.turns += r.turns;
                    runMeta.summary = r.summary;
                    recentCtx.push(`"${turnSpec.prompt}" -> ${r.ok ? "ok" : "FAILED"}: ${r.summary}`);
                    fnResponses.push({
                      id: fc.id,
                      name,
                      response: { ok: r.ok, summary: r.summary, WINDOWS_NOW: formatWindowsSummary(warmLook) },
                    });
                  } else {
                    fnResponses.push({ id: fc.id, name, response: { ok: true } });
                  }
                }
                runMeta.turnToolCalls.push(thisTurnCalls);
                // Refresh full display map before feeding toolResponse & advancing to the next spoken chunk!
                warmLook = await adapter.look({ scope: "display" });
                if (fnResponses.length > 0 && !wsClosed) {
                  const postFrame = await vision.encodeImage(warmLook.screenshotPath, 1280);
                  ws.send(JSON.stringify({ realtimeInput: { video: { mimeType: "image/jpeg", data: postFrame.base64 } } }));
                  ws.send(JSON.stringify({ toolResponse: { functionResponses: fnResponses } }));
                  // Drain assistant acknowledgment turnComplete before next spoken chunk
                  const ackDeadline = Date.now() + 6_000;
                  while (Date.now() < ackDeadline) {
                    const m = await nextWsMsg(Math.max(400, ackDeadline - Date.now()));
                    if (!m || m.serverContent?.turnComplete) break;
                  }
                }
              }
            } finally {
              try { ws.close(); } catch {}
            }
          } else if (sc.kind === "voice-ws-e2e") {
            const look = await adapter.look({ scope: "display" });
            const frame = await vision.encodeImage(look.screenshotPath, 1280);
            const wsTurn = await runGeminiLiveWsTurn({
              apiKey,
              model: sc.voiceModel || "gemini-3.8-live",
              prompt: sc.goal,
              windowsSummary: formatWindowsSummary(look),
              frameBase64: frame.base64,
              voicePrompt: VOICE_FAST_SYSTEM_PROMPT,
              voiceTools: VOICE_FAST_TOOLS,
            });
            runMeta.toolCalls = wsTurn.toolCalls.map((c) => `${c.name}(${JSON.stringify(c.args)})`);
            let warmLook = look;
            for (const call of wsTurn.toolCalls) {
              if (call.name === "window_action" || call.name === "navigate_window" || call.name === "quick_act") {
                const direct = await executeDirectVoiceTool({
                  name: call.name,
                  args: call.args,
                  copilot: adapter,
                  warmLook,
                  imagesDiffer: (a, b, bytes) => vision.imagesDiffer(a, b, bytes),
                });
                if (direct.finalLook) warmLook = direct.finalLook;
                if (direct.handled) {
                  directTiers.push(direct.tier || "T0");
                  runMeta.ok = direct.ok;
                  runMeta.verified = direct.verified;
                  runMeta.turns += 1;
                  runMeta.summary = direct.summary;
                } else {
                  const r = await runSelectedGoal({
                    goal: direct.escalateGoal,
                    apiKey,
                    tierProfile: TIER_PROFILE,
                    initialLook: direct.finalLook ?? undefined,
                    signal: ctrl.signal,
                    copilot: adapter,
                    encodeImage: (p, w, o) => vision.encodeImage(p, w, o),
                    imagesDiffer: (a, b, bytes) => vision.imagesDiffer(a, b, bytes),
                    onTrace: (ev) => traces.push(ev),
                  });
                  if (r.finalLook) warmLook = r.finalLook;
                  runMeta.ok = r.ok;
                  runMeta.verified = r.verified;
                  runMeta.turns += r.turns;
                  runMeta.summary = r.summary;
                }
              } else if (call.name === "do_on_screen") {
                const r = await runSelectedGoal({
                  goal: String(call.args?.goal || sc.goal),
                  apiKey,
                  tierProfile: TIER_PROFILE,
                  initialLook: warmLook,
                  signal: ctrl.signal,
                  copilot: adapter,
                  encodeImage: (p, w, o) => vision.encodeImage(p, w, o),
                  imagesDiffer: (a, b, bytes) => vision.imagesDiffer(a, b, bytes),
                  onTrace: (ev) => traces.push(ev),
                });
                if (r.finalLook) warmLook = r.finalLook;
                runMeta.ok = r.ok;
                runMeta.verified = r.verified;
                runMeta.turns += r.turns;
                runMeta.summary = r.summary;
              }
            }
          } else if (sc.kind === "conversational") {
            const look = await adapter.look({ scope: "display" });
            const conv = await runConversationalCheck(
              apiKey,
              sc.goal,
              formatWindowsSummary(look),
              VOICE_FAST_SYSTEM_PROMPT,
              VOICE_FAST_TOOLS,
            );
            runMeta = {
              ok: conv.toolCalls.length === 0,
              verified: conv.toolCalls.length === 0,
              turns: 1,
              summary: conv.replyText || "(no text)",
              toolCalls: conv.toolCalls,
              replyText: conv.replyText,
              postCheckFailures: [],
            };
          } else {
            const steerQueue = [];
            let steerTimer = null;
            if (sc.steerNote && typeof sc.steerAfterMs === "number") {
              steerTimer = setTimeout(() => steerQueue.push(sc.steerNote), sc.steerAfterMs);
            }
            let r;
            try {
              r = await runSelectedGoal({
                goal: sc.goal,
                apiKey,
                tierProfile: TIER_PROFILE,
                ...(sc.maxTurns ? { maxTurns: sc.maxTurns } : {}),
                ...(sc.steerNote ? { drainSteerNotes: () => (steerQueue.length ? steerQueue.splice(0, steerQueue.length) : []) } : {}),
                signal: ctrl.signal,
                copilot: adapter,
                encodeImage: (p, w, o) => vision.encodeImage(p, w, o),
                imagesDiffer: (a, b, bytes) => vision.imagesDiffer(a, b, bytes),
                onTrace: (ev) => traces.push(ev),
              });
            } finally {
              if (steerTimer) clearTimeout(steerTimer);
            }
            runMeta = {
              ok: r.ok,
              verified: r.verified,
              turns: r.turns,
              summary: r.summary,
              error: r.error || "",
              postCheckFailures: r.postCheckFailures || [],
            };
          }
        } finally {
          clearTimeout(timer);
          if (typeof stopAmbush === "function") {
            try { await stopAmbush(); } catch {}
          }
        }

        ctx.lastRun = runMeta;
        ctx.lastTraces = traces;
        await ctx.sleep(250);
        const verified = await sc.verify(ctx, runMeta);
        const ms = Date.now() - t0;
        const tier = inferPrimaryTier(traces, directTiers, sc.kind);
        const entry = {
          id: sc.id,
          category: sc.category,
          title: sc.title,
          kind: sc.kind,
          pass: Boolean(verified.pass),
          modelOk: Boolean(runMeta.ok),
          modelVerified: Boolean(runMeta.verified),
          tier,
          turns: runMeta.turns,
          ms,
          summary: runMeta.summary,
          verifyDetail: verified.detail,
          ...(runMeta.error ? { error: runMeta.error } : {}),
          ...(runMeta.postCheckFailures?.length ? { postCheckFailures: runMeta.postCheckFailures } : {}),
          ...(!verified.pass ? { traceTail: traces.slice(-8) } : {}),
        };
        results.push(entry);
        console.log(`[${String(i + 1).padStart(2, "0")}/${scenarios.length}] ${entry.pass ? "PASS" : "FAIL"} ${entry.id} (${entry.tier}, ${entry.turns}t, ${entry.ms}ms) — ${entry.verifyDetail}`);
      } catch (err) {
        invalidateActiveScreenControlForChat(CHAT_ID);
        const ms = Date.now() - t0;
        const msg = err instanceof Error ? err.message : String(err);
        const entry = {
          id: sc.id,
          category: sc.category,
          title: sc.title,
          kind: sc.kind,
          pass: false,
          modelOk: false,
          modelVerified: false,
          tier: inferPrimaryTier(traces, directTiers, sc.kind),
          turns: runMeta.turns,
          ms,
          summary: runMeta.summary || msg,
          verifyDetail: `Exception: ${msg}`,
          error: msg,
          traceTail: traces.slice(-8),
        };
        results.push(entry);
        console.log(`[${String(i + 1).padStart(2, "0")}/${scenarios.length}] FAIL ${entry.id} (EXCEPTION, ${ms}ms) — ${msg}`);
      } finally {
        if (sc.teardown) await sc.teardown(ctx).catch(() => {});
      }
    }
  } finally {
    await resetDesktopBetweenScenarios(ctx).catch(() => {});
    try { await Promise.resolve(copilot.stop(callCtx)); } catch {}
    try { copilot.dispose?.(); } catch {}
    vision.dispose();
    await webServer.close().catch(() => {});
  }

  const allMs = results.map((r) => r.ms).sort((a, b) => a - b);
  const passed = results.filter((r) => r.pass).length;
  const total = results.length;

  const groupStats = (keyFn) => {
    const map = {};
    for (const r of results) {
      const k = keyFn(r);
      if (!map[k]) map[k] = { total: 0, passed: 0, msList: [] };
      map[k].total += 1;
      if (r.pass) map[k].passed += 1;
      map[k].msList.push(r.ms);
    }
    const out = {};
    for (const [k, v] of Object.entries(map)) {
      v.msList.sort((a, b) => a - b);
      out[k] = {
        total: v.total,
        passed: v.passed,
        passRate: v.total ? Number(((v.passed / v.total) * 100).toFixed(1)) : 0,
        p50Ms: percentile(v.msList, 50),
      };
    }
    return out;
  };

  const report = {
    meta: {
      ts: new Date().toISOString(),
      macos: macosVersion,
      display: displayStr,
      profile: TIER_PROFILE,
      smoke: SMOKE,
      filter: FILTER,
      category: CATEGORY,
    },
    summary: {
      total,
      passed,
      failed: total - passed,
      passRate: total ? Number(((passed / total) * 100).toFixed(1)) : 0,
      p50Ms: percentile(allMs, 50),
      p95Ms: percentile(allMs, 95),
      totalMs: Date.now() - suiteStart,
    },
    tierBreakdown: groupStats((r) => r.tier),
    categoryBreakdown: groupStats((r) => r.category),
    results,
  };

  const md = renderMarkdownScorecard(report);
  fs.writeFileSync(path.join(WORK_DIR, "scorecard.json"), JSON.stringify(report, null, 2), "utf8");
  fs.writeFileSync(path.join(WORK_DIR, "scorecard.md"), md, "utf8");
  console.log(`\nSCORECARD_DONE passed=${passed}/${total} (${report.summary.passRate}%) p50=${report.summary.p50Ms}ms p95=${report.summary.p95Ms}ms`);
}

main().catch((err) => {
  console.error("REMOTE_RUNNER_FATAL:", err instanceof Error ? err.stack || err.message : String(err));
  process.exit(1);
});
