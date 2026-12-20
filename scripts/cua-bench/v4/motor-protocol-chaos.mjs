#!/usr/bin/env node
// ---------------------------------------------------------------------------
// Track 2 Local Deterministic Protocol Chaos Suite (Zero Network, Zero API Keys)
//
// Bundles and exercises the REAL:
//   - ClaudeWarmMotorClient
//   - CodexWarmMotorClient
//   - OpenCodeWarmMotorClient
//   - runHybridCuaGoal + verifyGoalCompletion
// against controllable local fake CLI child processes and an ephemeral local
// HTTP server, verifying all 12 protocol & verifier integrity invariants in <5s.
// ---------------------------------------------------------------------------

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../..");

function getScratchRoot() {
  const base = fs.existsSync("/Volumes/Dev")
    ? "/Volumes/Dev/scratch/cua-bench"
    : path.join(os.tmpdir(), "cua-bench");
  fs.mkdirSync(base, { recursive: true });
  return base;
}

async function loadBundledCuaModules(scratchRoot) {
  const esbuildPath = path.join(REPO_ROOT, "apps/desktop/node_modules/esbuild/lib/main.js");
  if (!fs.existsSync(esbuildPath)) {
    throw new Error(`Missing esbuild at ${esbuildPath}. Run npm ci in apps/desktop.`);
  }
  const esbuild = require(esbuildPath);
  const bundlePath = path.join(scratchRoot, "v4-proto-bundle.cjs");

  await esbuild.build({
    stdin: {
      contents: `
        export {
          ClaudeWarmMotorClient,
          CodexWarmMotorClient,
          AntigravityWarmMotorClient,
          OpenCodeWarmMotorClient,
          OpenCodeMotorClient,
          parseMotorJsonResponse,
        } from "./apps/desktop/src/main/services/cua/live/cuaMotorClients";
        export {
          CUA_VISION_HELPER_CATALOG,
          resolveCuaMotorRoute,
          authorizedMotorModeForRoute,
        } from "./apps/desktop/src/main/services/cua/live/cuaMotorPolicy";
        export { runHybridCuaGoal } from "./apps/desktop/src/main/services/cua/live/cuaHybridOrchestrator";
        export { verifyGoalCompletion } from "./apps/desktop/src/main/services/cua/live/fastCuaLoop";
      `,
      resolveDir: REPO_ROOT,
      loader: "ts",
    },
    bundle: true,
    outfile: bundlePath,
    platform: "node",
    format: "cjs",
    target: "node22",
    external: ["electron"],
  });

  delete require.cache[bundlePath];
  return { mod: require(bundlePath), bundlePath };
}

function writeExecutableScript(dir, name, content) {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, content, { encoding: "utf8", mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

const FAKE_CLAUDE_SCRIPT = `#!/usr/bin/env node
const readline = require("node:readline");
const holdCloseMs = Number(process.env.FAKE_HOLD_CLOSE_MS || 0);
let holdExitForPipe = false;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

function emit(obj) {
  try {
    process.stdout.write(JSON.stringify(obj) + "\\n");
  } catch {}
}

function extractText(msg) {
  const c = msg?.message?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c.filter((p) => p && p.type === "text" && typeof p.text === "string").map((p) => p.text).join("\\n");
  }
  return "";
}

rl.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const text = extractText(msg);

  // Warmup prompt
  if (text.includes('Reply "ok"')) {
    const delay = Number(process.env.FAKE_WARMUP_DELAY_MS || 220);
    setTimeout(() => emit({ type: "result", result: "ok" }), delay);
    return;
  }

  // Case 1: Fresh plan turn after/during warmup
  if (text.includes("TAG_TURN_1")) {
    setTimeout(() => {
      emit({ type: "result", result: JSON.stringify({ tool: "finish", ok: true, summary: "FRESH_PLAN_1:" + process.pid }) });
    }, 20);
    return;
  }
  if (text.includes("TAG_TURN_2")) {
    setTimeout(() => {
      emit({ type: "result", result: JSON.stringify({ tool: "finish", ok: true, summary: "FRESH_PLAN_2:" + process.pid }) });
    }, 15);
    return;
  }

  // Case 2: Request A slow, Request B fast
  if (text.includes("TAG_REQ_A_ABORT")) {
    setTimeout(() => {
      emit({ type: "result", result: JSON.stringify({ tool: "finish", ok: true, summary: "BLEED_FROM_A" }) });
    }, 350);
    return;
  }
  if (text.includes("TAG_REQ_B_ABORT")) {
    setTimeout(() => {
      emit({ type: "result", result: JSON.stringify({ tool: "finish", ok: true, summary: "CLEAN_REPLY_B" }) });
    }, 25);
    return;
  }

  // Case 3: Request A hangs, Request B takes longer than A's short timeout
  if (text.includes("TAG_REQ_A_HANG")) {
    // Never respond
    return;
  }
  if (text.includes("TAG_REQ_B_SURVIVE")) {
    setTimeout(() => {
      emit({ type: "result", result: JSON.stringify({ tool: "finish", ok: true, summary: "B_SURVIVED_A_TIMEOUT" }) });
    }, 170);
    return;
  }

  // Case 4: Unsolicited delayed result between turns
  if (text.includes("TAG_UNSOLICITED_T1")) {
    emit({ type: "result", result: JSON.stringify({ tool: "finish", ok: true, summary: "T1_LEGIT" }) });
    setTimeout(() => {
      emit({ type: "result", result: JSON.stringify({ tool: "finish", ok: true, summary: "STALE_UNSOLICITED_BLEED" }) });
    }, 30);
    return;
  }
  if (text.includes("TAG_UNSOLICITED_T2")) {
    setTimeout(() => {
      emit({ type: "result", result: JSON.stringify({ tool: "finish", ok: true, summary: "T2_FRESH_AFTER_QUARANTINE" }) });
    }, 35);
    return;
  }

  // Case 5: Duplicate result events back-to-back for one request
  if (text.includes("TAG_DUP_T1")) {
    process.stdout.write(
      JSON.stringify({ type: "result", result: JSON.stringify({ tool: "finish", ok: true, summary: "DUP_FIRST" }) }) + "\\n" +
      JSON.stringify({ type: "result", result: JSON.stringify({ tool: "finish", ok: true, summary: "DUP_SECOND_STALE" }) }) + "\\n"
    );
    return;
  }
  if (text.includes("TAG_DUP_T2")) {
    setTimeout(() => {
      emit({ type: "result", result: JSON.stringify({ tool: "finish", ok: true, summary: "DUP_T2_FRESH" }) });
    }, 20);
    return;
  }

  // Case 6: Old child closes late after replacement child starts
  if (text.includes("TAG_HOLD_OLD")) {
    // Wait for stdin EOF (close will happen after holdCloseMs)
    return;
  }
  if (text.includes("TAG_SURVIVE_OLD_CLOSE")) {
    setTimeout(() => {
      emit({ type: "result", result: JSON.stringify({ tool: "finish", ok: true, summary: "SURVIVED_OLD_CLOSE" }) });
    }, 200);
    return;
  }

  // Case 7: Truncated / corrupt JSON on stdout
  if (text.includes("TAG_CORRUPT_RECOVER")) {
    process.stdout.write('{"type":"result","result":\\n');
    process.stdout.write('NOT JSON AT ALL <<<\\n');
    process.stdout.write('[1, 2, 3]\\n');
    setTimeout(() => {
      emit({ type: "result", result: JSON.stringify({ tool: "finish", ok: true, summary: "RECOVERED_FROM_CORRUPT" }) });
    }, 15);
    return;
  }
  if (text.includes("TAG_CORRUPT_EOF")) {
    process.stdout.write('{"type":"result","result":"truncated\\n');
    setTimeout(() => process.exit(0), 15);
    return;
  }

  // Case 8: is_error: true with non-empty JSON-looking text
  if (text.includes("TAG_IS_ERROR")) {
    emit({
      type: "result",
      is_error: true,
      result: JSON.stringify({ tool: "finish", ok: true, summary: "SHOULD_NEVER_BE_PARSED" }),
    });
    return;
  }
  if (text.includes("TAG_AFTER_IS_ERROR")) {
    emit({ type: "result", result: JSON.stringify({ tool: "finish", ok: true, summary: "CLEAN_AFTER_ERROR" }) });
    return;
  }

  // Case 9: SIGKILL mid-turn and real EPIPE broken pipe
  if (text.includes("TAG_SIGKILL")) {
    setTimeout(() => process.kill(process.pid, "SIGKILL"), 15);
    return;
  }
  if (text.includes("TAG_CLOSE_STDIN_AFTER_OK")) {
    emit({ type: "result", result: JSON.stringify({ tool: "finish", ok: true, summary: "OK_BEFORE_PIPE_BREAK" }) });
    // Close stdin read-end while keeping process alive briefly so the next write hits EPIPE!
    holdExitForPipe = true;
    rl.close();
    try { process.stdin.destroy(); } catch {}
    try { require("node:fs").closeSync(0); } catch {}
    setTimeout(() => process.exit(0), 150);
    return;
  }
  if (text.includes("TAG_RECOVER_CRASH")) {
    emit({ type: "result", result: JSON.stringify({ tool: "finish", ok: true, summary: "RECOVERED_AFTER_CRASH" }) });
    return;
  }

  // Verifier isolation check
  if (text.includes("TAG_VERIFY_ISO")) {
    emit({
      type: "result",
      result: JSON.stringify({ tool: "verdict", complete: true, missing: [], impossible: false, summary: "VERIFY_PID:" + process.pid }),
    });
    return;
  }

  // Default fallback
  emit({ type: "result", result: JSON.stringify({ tool: "finish", ok: true, summary: "DEFAULT:" + process.pid }) });
});

rl.on("close", () => {
  if (holdExitForPipe) return;
  if (holdCloseMs > 0) {
    setTimeout(() => process.exit(0), holdCloseMs);
  } else {
    process.exit(0);
  }
});
`;

const FAKE_CODEX_SCRIPT = `#!/usr/bin/env node
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

function emit(obj) {
  try {
    process.stdout.write(JSON.stringify(obj) + "\\n");
  } catch {}
}

rl.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.method === "initialize") {
    emit({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "fake-codex" } } });
    return;
  }
  if (msg.method === "thread/start") {
    emit({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-" + process.pid } } });
    return;
  }
  if (msg.method === "turn/start") {
    const inputs = Array.isArray(msg.params?.input) ? msg.params.input : [];
    const text = inputs.filter((i) => i && i.type === "text").map((i) => i.text).join("\\n");
    if (text.includes("TAG_CODEX_BAD_ID")) {
      // Reply with a completely wrong JSON-RPC id (out-of-order / mismatched)!
      emit({ jsonrpc: "2.0", id: 99999, result: { turn: { id: "turn-bogus" } } });
      return;
    }
    const turnId = "turn-" + msg.id;
    emit({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId } } });
    setTimeout(() => {
      emit({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          item: {
            type: "agentMessage",
            text: JSON.stringify({ tool: "finish", ok: true, summary: "CODEX_CLEAN:" + process.pid }),
          },
        },
      });
      emit({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { turn: { id: turnId, status: "completed" } },
      });
    }, 15);
  }
});
`;

function makeTurnInput(prompt, extra = {}) {
  return {
    systemInstruction: "You are a test motor.",
    prompt,
    imagePath: "/dev/null",
    imageBase64: "AQID",
    imageMimeType: "image/jpeg",
    mode: "plan",
    ...extra,
  };
}

function makeFakeLook(tag) {
  return {
    ok: true,
    scope: "window",
    windowId: 101,
    owner: "TestApp",
    windowTitle: `Window ${tag}`,
    screenshotPath: "/dev/null",
    width: 1280,
    height: 800,
    windows: [{ windowId: 101, app: "TestApp", title: `Window ${tag}`, focused: true }],
  };
}

async function main() {
  const startedAt = Date.now();
  const scratchRoot = getScratchRoot();
  const fakeDir = path.join(scratchRoot, `fakes-${process.pid}-${Date.now()}`);
  fs.mkdirSync(fakeDir, { recursive: true });

  const clientsToDispose = [];
  const serversToClose = [];
  let bundlePathToClean = null;

  const trackClient = (c) => {
    clientsToDispose.push(c);
    return c;
  };

  try {
    const { mod, bundlePath } = await loadBundledCuaModules(scratchRoot);
    bundlePathToClean = bundlePath;
    const {
      ClaudeWarmMotorClient,
      CodexWarmMotorClient,
      OpenCodeWarmMotorClient,
      CUA_VISION_HELPER_CATALOG,
      runHybridCuaGoal,
    } = mod;

    const claudeEntry = CUA_VISION_HELPER_CATALOG.find((e) => e.provider === "claude");
    const codexEntry = CUA_VISION_HELPER_CATALOG.find((e) => e.provider === "codex");
    const opencodeEntry = CUA_VISION_HELPER_CATALOG.find((e) => e.provider === "opencode");
    assert.ok(claudeEntry && codexEntry && opencodeEntry, "Expected catalog entries for claude, codex, opencode");

    const fakeClaudeBin = writeExecutableScript(fakeDir, "fake-claude.cjs", FAKE_CLAUDE_SCRIPT);
    const fakeCodexBin = writeExecutableScript(fakeDir, "fake-codex.cjs", FAKE_CODEX_SCRIPT);

    const results = [];
    const runCase = async (num, name, fn) => {
      const t0 = Date.now();
      try {
        await fn();
        const ms = Date.now() - t0;
        results.push({ num, name, pass: true, ms });
        console.log(`PASS [${String(num).padStart(2, "0")}/12] (${ms}ms) ${name}`);
      } catch (err) {
        const ms = Date.now() - t0;
        results.push({ num, name, pass: false, ms, err });
        console.error(`FAIL [${String(num).padStart(2, "0")}/12] (${ms}ms) ${name}`);
        console.error(`  -> ${err instanceof Error ? err.stack || err.message : String(err)}`);
      }
    };

    // -----------------------------------------------------------------------
    // Case 1: Warmup overlapping first planTurn -> zero stale warmup "ok" bleed
    // -----------------------------------------------------------------------
    await runCase(1, "Warmup overlapping first planTurn -> fresh reply, zero warmup 'ok' bleed", async () => {
      const client = trackClient(
        new ClaudeWarmMotorClient(claudeEntry, {
          claudeBin: fakeClaudeBin,
          spawnArgs: [],
          turnTimeoutMs: 2_000,
          warmUpTimeoutMs: 2_000,
          env: { FAKE_WARMUP_DELAY_MS: "220" },
        }),
      );
      const warmupPromise = client.warmUp();
      await sleep(25);
      const res1 = await client.planTurn(makeTurnInput("TAG_TURN_1"));
      await warmupPromise;

      assert.equal(res1.functionCalls[0]?.name, "finish");
      assert.match(String(res1.functionCalls[0]?.args?.summary), /^FRESH_PLAN_1:/);
      assert.notEqual(res1.text.trim(), "ok", "Must not receive stale warmup 'ok'");
      assert.ok((res1.childGen ?? 0) >= 2, `Expected replacement childGen >= 2, got ${res1.childGen}`);
      assert.ok(res1.requestId, "Expected requestId telemetry");

      // Also verify warm reuse is preserved on turn 2 (same childGen, same PID!)
      const res2 = await client.planTurn(makeTurnInput("TAG_TURN_2"));
      assert.equal(res2.childGen, res1.childGen, "Warm process must be reused across sequential turns");
      assert.match(String(res2.functionCalls[0]?.args?.summary), /^FRESH_PLAN_2:/);

      // Bonus: verifier isolation uses a separate child process PID from planner
      const verifyRes = await client.planTurn(makeTurnInput("TAG_VERIFY_ISO", { mode: "verify" }));
      assert.equal(verifyRes.functionCalls[0]?.name, "verdict");
      const planPid = String(res1.functionCalls[0]?.args?.summary).split(":")[1];
      const verifyPid = String(verifyRes.functionCalls[0]?.args?.summary).split(":")[1];
      assert.notEqual(verifyPid, planPid, "Verifier must run in an isolated process from planner");
      client.dispose();
    });

    // -----------------------------------------------------------------------
    // Case 2: Request A aborted mid-flight + Request B starts immediately
    // -----------------------------------------------------------------------
    await runCase(2, "Request A aborted mid-flight + Request B immediate -> B gets B's reply, zero A bleed", async () => {
      const client = trackClient(
        new ClaudeWarmMotorClient(claudeEntry, { claudeBin: fakeClaudeBin, spawnArgs: [], turnTimeoutMs: 2_000 }),
      );
      const acA = new AbortController();
      const pA = client.planTurn(makeTurnInput("TAG_REQ_A_ABORT", { signal: acA.signal }));
      await sleep(20);
      acA.abort();
      const pB = client.planTurn(makeTurnInput("TAG_REQ_B_ABORT"));

      await assert.rejects(pA, /aborted/);
      const resB = await pB;
      assert.equal(resB.functionCalls[0]?.args?.summary, "CLEAN_REPLY_B");
      assert.ok(!resB.text.includes("BLEED_FROM_A"));
      assert.ok((resB.childGen ?? 0) >= 2);
      client.dispose();
    });

    // -----------------------------------------------------------------------
    // Case 3: Request A's short timeout expires AFTER Request B spawned replacement child
    // -----------------------------------------------------------------------
    await runCase(3, "Request A short timeout expires AFTER Request B spawns new child -> B survives cleanly", async () => {
      const client = trackClient(
        new ClaudeWarmMotorClient(claudeEntry, { claudeBin: fakeClaudeBin, spawnArgs: [], turnTimeoutMs: 2_000 }),
      );
      const acA = new AbortController();
      const pA = client.planTurn(makeTurnInput("TAG_REQ_A_HANG", { timeoutMs: 70, signal: acA.signal }));
      pA.catch(() => {});
      await sleep(20);

      // Start B (takes 170ms > A's 70ms timeout!). Also fire A's abort signal at t=95ms while B is running!
      const pB = client.planTurn(makeTurnInput("TAG_REQ_B_SURVIVE", { timeoutMs: 2_000 }));
      setTimeout(() => acA.abort(), 75);

      await assert.rejects(pA, /superseded|timeout|aborted|recycled/);
      const resB = await pB;
      assert.equal(resB.functionCalls[0]?.args?.summary, "B_SURVIVED_A_TIMEOUT");
      assert.equal(resB.childGen, 2);
      client.dispose();
    });

    // -----------------------------------------------------------------------
    // Case 4: Unsolicited delayed result arriving between turns -> quarantined
    // -----------------------------------------------------------------------
    await runCase(4, "Unsolicited delayed result between turns -> dropped & quarantined, next turn fresh", async () => {
      const client = trackClient(
        new ClaudeWarmMotorClient(claudeEntry, { claudeBin: fakeClaudeBin, spawnArgs: [], turnTimeoutMs: 2_000 }),
      );
      const res1 = await client.planTurn(makeTurnInput("TAG_UNSOLICITED_T1"));
      assert.equal(res1.functionCalls[0]?.args?.summary, "T1_LEGIT");
      assert.equal(res1.childGen, 1);

      // Wait for delayed unsolicited result (sent at 30ms) to arrive while idle
      await sleep(85);

      const res2 = await client.planTurn(makeTurnInput("TAG_UNSOLICITED_T2"));
      assert.equal(res2.functionCalls[0]?.args?.summary, "T2_FRESH_AFTER_QUARANTINE");
      assert.ok(!res2.text.includes("STALE_UNSOLICITED_BLEED"), "Must never consume stale unsolicited result");
      assert.ok((res2.childGen ?? 0) >= 2, `Expected quarantined child recycle (gen >= 2), got ${res2.childGen}`);
      assert.ok(res2.ms >= 20, `Expected real turn latency >= 20ms (never 0ms stale), got ${res2.ms}ms`);
      client.dispose();
    });

    // -----------------------------------------------------------------------
    // Case 5: Duplicate result events for one request -> 2nd dropped/quarantined
    // -----------------------------------------------------------------------
    await runCase(5, "Duplicate result events for one request -> second quarantined, never consumed by next turn", async () => {
      const client = trackClient(
        new ClaudeWarmMotorClient(claudeEntry, { claudeBin: fakeClaudeBin, spawnArgs: [], turnTimeoutMs: 2_000 }),
      );
      const res1 = await client.planTurn(makeTurnInput("TAG_DUP_T1"));
      assert.equal(res1.functionCalls[0]?.args?.summary, "DUP_FIRST");
      assert.equal(res1.childGen, 1);

      // Let stdout flush tick process the second line if not already handled
      await sleep(20);

      const res2 = await client.planTurn(makeTurnInput("TAG_DUP_T2"));
      assert.equal(res2.functionCalls[0]?.args?.summary, "DUP_T2_FRESH");
      assert.ok(!res2.text.includes("DUP_SECOND_STALE"));
      assert.ok((res2.childGen ?? 0) >= 2, `Expected child quarantine after duplicate result, got gen ${res2.childGen}`);
      client.dispose();
    });

    // -----------------------------------------------------------------------
    // Case 6: Old child close fires AFTER replacement child started
    // -----------------------------------------------------------------------
    await runCase(6, "Old child close fires AFTER replacement child started -> replacement unaffected", async () => {
      const client = trackClient(
        new ClaudeWarmMotorClient(claudeEntry, {
          claudeBin: fakeClaudeBin,
          spawnArgs: [],
          turnTimeoutMs: 2_000,
          env: { FAKE_HOLD_CLOSE_MS: "100" },
        }),
      );
      const acA = new AbortController();
      const pA = client.planTurn(makeTurnInput("TAG_HOLD_OLD", { signal: acA.signal }));
      pA.catch(() => {});
      await sleep(20);
      acA.abort(); // ends gen 1's stdin, but fake child holds exit for 100ms!

      // Immediately start B on gen 2 (takes 200ms -> gen 1 closes mid-flight at ~100ms!)
      const resB = await client.planTurn(makeTurnInput("TAG_SURVIVE_OLD_CLOSE"));
      await assert.rejects(pA, /aborted/);
      assert.equal(resB.functionCalls[0]?.args?.summary, "SURVIVED_OLD_CLOSE");
      assert.equal(resB.childGen, 2);
      client.dispose();
    });

    // -----------------------------------------------------------------------
    // Case 7: Truncated / corrupt JSON on stdout -> handled cleanly, no crash
    // -----------------------------------------------------------------------
    await runCase(7, "Truncated / corrupt JSON on stdout -> handled cleanly without crash", async () => {
      const client = trackClient(
        new ClaudeWarmMotorClient(claudeEntry, { claudeBin: fakeClaudeBin, spawnArgs: [], turnTimeoutMs: 2_000 }),
      );
      const res1 = await client.planTurn(makeTurnInput("TAG_CORRUPT_RECOVER"));
      assert.equal(res1.functionCalls[0]?.args?.summary, "RECOVERED_FROM_CORRUPT");

      // Also test truncated JSON followed by process EOF -> clean rejection + recovery
      await assert.rejects(client.planTurn(makeTurnInput("TAG_CORRUPT_EOF")), /claude_motor_closed/);
      const res2 = await client.planTurn(makeTurnInput("TAG_RECOVER_CRASH"));
      assert.equal(res2.functionCalls[0]?.args?.summary, "RECOVERED_AFTER_CRASH");
      client.dispose();
    });

    // -----------------------------------------------------------------------
    // Case 8: is_error: true with non-empty text -> throws claude_motor_cli_error & recycles
    // -----------------------------------------------------------------------
    await runCase(8, "is_error: true with non-empty text -> throws claude_motor_cli_error & recycles child", async () => {
      const client = trackClient(
        new ClaudeWarmMotorClient(claudeEntry, { claudeBin: fakeClaudeBin, spawnArgs: [], turnTimeoutMs: 2_000 }),
      );
      await assert.rejects(
        client.planTurn(makeTurnInput("TAG_IS_ERROR")),
        /claude_motor_cli_error/,
      );
      // Next turn must spawn a recycled child (childGen >= 2) and succeed
      const res2 = await client.planTurn(makeTurnInput("TAG_AFTER_IS_ERROR"));
      assert.equal(res2.functionCalls[0]?.args?.summary, "CLEAN_AFTER_ERROR");
      assert.ok((res2.childGen ?? 0) >= 2, `Expected recycled child gen >= 2, got ${res2.childGen}`);
      client.dispose();
    });

    // -----------------------------------------------------------------------
    // Case 9: Stdin broken pipe / child crash (SIGKILL) mid-turn -> rejects promptly & recovers
    // -----------------------------------------------------------------------
    await runCase(9, "Stdin broken pipe / SIGKILL crash mid-turn -> rejects promptly & recovers next turn", async () => {
      const client = trackClient(
        new ClaudeWarmMotorClient(claudeEntry, { claudeBin: fakeClaudeBin, spawnArgs: [], turnTimeoutMs: 5_000 }),
      );
      const t0 = Date.now();
      await assert.rejects(
        client.planTurn(makeTurnInput("TAG_SIGKILL")),
        /claude_motor_closed|claude_motor_stdin_error/,
      );
      assert.ok(Date.now() - t0 < 1_000, "SIGKILL crash must reject promptly without waiting for timeout");

      // Recover on next turn
      const rec1 = await client.planTurn(makeTurnInput("TAG_RECOVER_CRASH"));
      assert.equal(rec1.functionCalls[0]?.args?.summary, "RECOVERED_AFTER_CRASH");

      // Child closes stdin FD while alive -> immediate next write hits EPIPE, rejects promptly, and recovers!
      const preBreak = await client.planTurn(makeTurnInput("TAG_CLOSE_STDIN_AFTER_OK"));
      assert.equal(preBreak.functionCalls[0]?.args?.summary, "OK_BEFORE_PIPE_BREAK");
      await sleep(15);
      const tPipe = Date.now();
      await assert.rejects(
        client.planTurn(makeTurnInput("TAG_WRITE_INTO_EPIPE")),
        /claude_motor_stdin_error|claude_motor_closed/,
      );
      assert.ok(Date.now() - tPipe < 500, "EPIPE broken pipe must reject promptly");
      const rec2 = await client.planTurn(makeTurnInput("TAG_RECOVER_CRASH"));
      assert.equal(rec2.functionCalls[0]?.args?.summary, "RECOVERED_AFTER_CRASH");
      assert.ok((rec2.childGen ?? 0) > (preBreak.childGen ?? 0), "Expected new child generation after broken pipe");
      client.dispose();
    });

    // -----------------------------------------------------------------------
    // Case 10: Codex JSON-RPC ID mismatch / out-of-order reply -> rejected & quarantined
    // -----------------------------------------------------------------------
    await runCase(10, "Codex JSON-RPC ID mismatch / out-of-order reply -> rejected & quarantined", async () => {
      const codex = trackClient(
        new CodexWarmMotorClient(codexEntry, {
          codexBin: fakeCodexBin,
          spawnArgs: [],
          turnTimeoutMs: 3_000,
          rpcTimeoutMs: 2_000,
        }),
      );
      const t0 = Date.now();
      await assert.rejects(
        codex.planTurn(makeTurnInput("TAG_CODEX_BAD_ID")),
        /codex_rpc_id_mismatch/,
      );
      assert.ok(Date.now() - t0 < 1_000, "ID mismatch must reject promptly");

      // Next turn must spawn a clean replacement Codex child and succeed
      const res2 = await codex.planTurn(makeTurnInput("TAG_CODEX_GOOD"));
      assert.equal(res2.functionCalls[0]?.name, "finish");
      assert.match(String(res2.functionCalls[0]?.args?.summary), /^CODEX_CLEAN:/);
      assert.ok((res2.childGen ?? 0) >= 2, `Expected quarantined Codex child recycle (gen >= 2), got ${res2.childGen}`);
      codex.dispose();
    });

    // -----------------------------------------------------------------------
    // Case 11: OpenCode with caller AbortSignal still enforces timeout
    // -----------------------------------------------------------------------
    await runCase(11, "OpenCode with caller AbortSignal still enforces timeout", async () => {
      const pendingResponses = new Set();
      const server = http.createServer((req, res) => {
        if (req.method === "GET" && req.url === "/global/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.method === "POST" && req.url === "/session") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ id: "sess-chaos-1" }));
          return;
        }
        if (req.method === "POST" && req.url === "/session/sess-chaos-1/message") {
          let body = "";
          req.on("data", (c) => {
            body += c;
          });
          req.on("end", () => {
            if (body.includes("TAG_OPENCODE_HANG")) {
              // Deliberately hang forever until client aborts/times out
              pendingResponses.add(res);
              req.on("close", () => pendingResponses.delete(res));
              return;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                parts: [{ type: "text", text: JSON.stringify({ tool: "finish", ok: true, summary: "OPENCODE_OK" }) }],
              }),
            );
          });
          return;
        }
        res.writeHead(404);
        res.end();
      });
      serversToClose.push({ server, pendingResponses });

      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address();

      const oc = trackClient(
        new OpenCodeWarmMotorClient(opencodeEntry, {
          baseUrl: `http://127.0.0.1:${port}`,
          turnTimeoutMs: 120,
        }),
      );

      // Supply an active (non-aborted) caller AbortSignal — timeout MUST still fire at ~120ms!
      const callerAc = new AbortController();
      const t0 = Date.now();
      await assert.rejects(
        oc.planTurn(makeTurnInput("TAG_OPENCODE_HANG", { signal: callerAc.signal })),
        /opencode_motor_timeout/,
      );
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 1_500, `Expected timeout around 120ms, took ${elapsed}ms`);

      // Also verify caller abort still works cleanly
      const callerAc2 = new AbortController();
      setTimeout(() => callerAc2.abort(), 35);
      await assert.rejects(
        oc.planTurn(makeTurnInput("TAG_OPENCODE_HANG", { signal: callerAc2.signal })),
        /aborted/,
      );

      // Normal turn succeeds with requestId telemetry
      const okRes = await oc.planTurn(makeTurnInput("TAG_OPENCODE_OK", { signal: new AbortController().signal }));
      assert.equal(okRes.functionCalls[0]?.args?.summary, "OPENCODE_OK");
      assert.ok(okRes.requestId);
      oc.dispose();
    });

    // -----------------------------------------------------------------------
    // Case 12: runHybridCuaGoal verifier integrity, fail-closed, routing & journal
    // -----------------------------------------------------------------------
    await runCase(12, "runHybridCuaGoal: rejected audit + Tier-1 throw -> ok:false; impossible -> ok:false; fresh look + explicit routing", async () => {
      const dummyMotor = {
        id: "claude/claude-haiku-5-5",
        provider: "claude",
        model: "claude-haiku-5-5",
        label: "Fake Motor",
        warmUp: async () => {},
        planTurn: async () => {
          throw new Error("unexpected_direct_plan");
        },
        dispose: () => {},
      };

      // 12a: Auditor rejects Tier-0 (complete: false), then Tier-1 throws -> MUST return ok: false (NEVER fail-open!)
      const barriers12a = [];
      const res12a = await runHybridCuaGoal({
        goal: "Submit the form",
        geminiApiKey: "fake-tier0-key",
        motorClient: dummyMotor,
        authorizedMotorMode: "client",
        strategy: "hybrid",
        copilot: {
          look: async () => makeFakeLook("fresh"),
          batch: async () => ({ ok: true, results: [] }),
        },
        onBarrier: (ev) => {
          barriers12a.push(ev);
        },
        runTier0: async () => ({
          ok: true,
          verified: false,
          summary: "Tier-0 claimed done",
          turns: 2,
          totalMs: 40,
          finalLook: makeFakeLook("t0-final"),
          historyLines: ["Turn 1: typed text", "Turn 2: clicked button"],
        }),
        verifyGoal: async () => ({
          complete: false,
          impossible: false,
          missing: ["Submit button was never clicked"],
          summary: "Form not submitted",
          verifyLook: makeFakeLook("audit"),
          ms: 15,
          model: "claude/claude-haiku-5-5",
        }),
        runTier1: async () => {
          throw new Error("tier1_motor_exploded");
        },
      });
      assert.equal(res12a.ok, false, "MUST NOT fail-open when Tier-1 throws after auditor rejection");
      assert.equal(res12a.verified, false);
      assert.match(String(res12a.error), /tier1_motor_exploded/);
      assert.deepEqual(barriers12a, [
        "tier0.start",
        "tier0.done",
        "verifier.start",
        "verifier.done",
        "tier1.start",
        "tier1.done",
      ]);

      // 12b: Auditor returns impossible: true -> MUST return ok: false (NEVER fall through to ok: true!)
      let tier1CalledOnImpossible = false;
      const res12b = await runHybridCuaGoal({
        goal: "Click missing app",
        geminiApiKey: "fake-tier0-key",
        motorClient: dummyMotor,
        authorizedMotorMode: "client",
        strategy: "hybrid",
        copilot: {
          look: async () => makeFakeLook("fresh"),
          batch: async () => ({ ok: true, results: [] }),
        },
        runTier0: async () => ({
          ok: true,
          verified: false,
          summary: "Tier-0 claimed done",
          turns: 2,
          totalMs: 40,
          finalLook: makeFakeLook("t0-final"),
          historyLines: ["Turn 1: looked", "Turn 2: tried open"],
        }),
        verifyGoal: async () => ({
          complete: false,
          impossible: true,
          missing: ["Target app is not installed"],
          summary: "Goal impossible: target app not installed",
          verifyLook: makeFakeLook("audit-imp"),
          ms: 12,
          model: "claude/claude-haiku-5-5",
        }),
        runTier1: async () => {
          tier1CalledOnImpossible = true;
          return { ok: true, verified: true, summary: "should not run", turns: 1, totalMs: 1 };
        },
      });
      assert.equal(res12b.ok, false, "impossible: true MUST return ok: false");
      assert.equal(res12b.verified, false);
      assert.equal(tier1CalledOnImpossible, false, "Should not invoke Tier-1 when auditor marks goal impossible");
      assert.match(res12b.summary, /impossible/i);

      // 12c: Explicit routing — motorClient: null with geminiApiKey MUST NOT silently authorize Gemini Flash
      let sendToChatCalled = false;
      let tier1MotorCalled = false;
      const res12c = await runHybridCuaGoal({
        goal: "Do something",
        geminiApiKey: "fake-tier0-key",
        motorClient: null,
        strategy: "motor-only",
        sendToChatFallback: async () => {
          sendToChatCalled = true;
          return { ok: true, summary: "delegated_to_chat" };
        },
        copilot: {
          look: async () => makeFakeLook("x"),
          batch: async () => ({ ok: true, results: [] }),
        },
        runTier1: async () => {
          tier1MotorCalled = true;
          return { ok: true, verified: true, summary: "WRONG_GEMINI_FALLBACK", turns: 1, totalMs: 1 };
        },
      });
      assert.equal(sendToChatCalled, true, "motorClient: null must route to sendToChatFallback, not Gemini Flash");
      assert.equal(tier1MotorCalled, false, "Must not secretly fall back to Gemini Flash when motorClient is null");
      assert.equal(res12c.executedLayer, "tier2-chat");

      // 12d: Tier-0 throws mid-run -> captures FRESH look & passes execution journal to Tier-1
      const staleLook = makeFakeLook("STALE_INITIAL");
      const freshLook = makeFakeLook("FRESH_AFTER_CRASH");
      let lookCalls = 0;
      let capturedTier1Opts = null;
      const res12d = await runHybridCuaGoal({
        goal: "Fill form and save",
        geminiApiKey: "fake-tier0-key",
        motorClient: dummyMotor,
        authorizedMotorMode: "client",
        initialLook: staleLook,
        copilot: {
          look: async () => {
            lookCalls += 1;
            return freshLook;
          },
          batch: async () => ({ ok: true, results: [] }),
        },
        runTier0: async (t0Opts) => {
          t0Opts.onTrace?.({
            ts: new Date().toISOString(),
            runId: "t0",
            kind: "batch",
            data: { ops: ["click", "type"], app: "TestApp", windowId: 101, summary: "typed title" },
          });
          throw new Error("ws_disconnected_mid_turn");
        },
        runTier1: async (t1Opts) => {
          capturedTier1Opts = t1Opts;
          return { ok: true, verified: true, summary: "Tier-1 recovered", turns: 1, totalMs: 10, finalLook: freshLook };
        },
      });
      assert.equal(res12d.ok, true);
      assert.equal(lookCalls, 1, "Must capture a fresh look after Tier-0 throws");
      assert.equal(capturedTier1Opts?.initialLook?.windowTitle, "Window FRESH_AFTER_CRASH", "Must pass fresh look, never stale initialLook");
      assert.match(String(capturedTier1Opts?.recentContext), /EXECUTION JOURNAL/);
      assert.match(String(capturedTier1Opts?.recentContext), /typed title/);
      assert.ok((res12d.effects?.length ?? 0) >= 2, "Expected execution journal effects on HybridCuaRunResult");
    });

    const passed = results.filter((r) => r.pass).length;
    const totalMs = Date.now() - startedAt;
    console.log(`\nSummary: ${passed}/${results.length} PASS in ${totalMs}ms`);
    if (passed !== results.length) {
      process.exitCode = 1;
    }
  } finally {
    for (const c of clientsToDispose) {
      try {
        c.dispose();
      } catch {}
    }
    for (const { server, pendingResponses } of serversToClose) {
      for (const r of pendingResponses) {
        try {
          r.destroy();
        } catch {}
      }
      try {
        server.close();
      } catch {}
    }
    if (process.env.KEEP_SCRATCH !== "1") {
      try {
        fs.rmSync(fakeDir, { recursive: true, force: true });
      } catch {}
      if (bundlePathToClean) {
        try {
          fs.rmSync(bundlePathToClean, { force: true });
        } catch {}
      }
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
