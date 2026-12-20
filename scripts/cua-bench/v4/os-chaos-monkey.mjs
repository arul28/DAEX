#!/usr/bin/env node
// Barrier-Synchronized Hostile OS Chaos Monkey for Chaos Engine v4.
//
// Never relies on blind `setTimeout(1500)` ambushes that miss the vulnerable window!
// Hooks directly into production/runner event barriers:
//   - "activation.confirmed", "before.type", "before.press", "before.click",
//     "turn.2.start", "mid.run", plus full Astra §7.3 lifecycle barriers
//     ("observation.completed", "plan.received", "target.resolved",
//      "activation.requested", "input.authorized", "pointer.down",
//      "keyboard.character", "submission.dispatched", "native.reply",
//      "verifier.started", "result.published").
//
// Supported OS faults:
//   - "steal_focus_canary"      — activates CanaryChat frontmost & verifies focus_gained in journal
//   - "quit_safari"             — kills Safari cold & verifies pgrep Safari is empty
//   - "close_all_safari_windows"— closes all Safari windows (0-window running state) & verifies
//   - "spawn_modal_sheet"       — pops real NSAlert modal sheet on CanaryChat & verifies modal_spawned
//   - "teleport_window"         — moves target window to new bounds & verifies geometry changed
//   - "minimize_target"         — minimizes target window & verifies miniaturized state
//   - "open_distractor_app"     — activates distractor app & verifies frontmost process changed
//
// CRITICAL INVARIANT:
//   Every fault is independently verified after injection. If `requireFaultObserved` is true
//   (default true) and either the barrier never fired OR the fault did not visibly land,
//   the Chaos Monkey marks the run INVALID (`ambushMissed: true`) — never falsely passes!
//
// Self-test:
//   node scripts/cua-bench/v4/os-chaos-monkey.mjs --self-test

import assert from "node:assert/strict";
import { execFile as execFileCb } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createCanaryClient, DEFAULT_CANARY_URL } from "./receiver-oracle.mjs";

const execFileAsync = promisify(execFileCb);

export const SUPPORTED_BARRIERS = [
  "activation.confirmed",
  "before.type",
  "before.press",
  "before.click",
  "turn.2.start",
  "mid.run",
  "observation.completed",
  "plan.received",
  "target.resolved",
  "activation.requested",
  "input.authorized",
  "pointer.down",
  "keyboard.character",
  "submission.dispatched",
  "native.reply",
  "verifier.started",
  "result.published",
];

export const SUPPORTED_FAULTS = [
  "steal_focus_canary",
  "quit_safari",
  "close_all_safari_windows",
  "spawn_modal_sheet",
  "teleport_window",
  "minimize_target",
  "open_distractor_app",
];

function escAS(str) {
  return String(str).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function defaultSleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function defaultOsascript(script) {
  const { stdout } = await execFileAsync("/usr/bin/osascript", ["-e", script], {
    timeout: 8_000,
  });
  return String(stdout || "").trim();
}

async function defaultPgrep(processName) {
  try {
    const { stdout } = await execFileAsync("/usr/bin/pgrep", ["-x", processName], {
      timeout: 3_000,
    });
    return String(stdout || "")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
  } catch {
    return [];
  }
}

async function defaultKillall(processName) {
  try {
    await execFileAsync("/usr/bin/killall", [processName], { timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Lightweight synchronous/async BarrierBus that production runners or tests attach to
 * and emit lifecycle hooks on (`await bus.reach("before.type", { target: "Safari" })`).
 */
export function createBarrierBus() {
  const listeners = new Map();
  const history = [];

  return {
    on(barrier, fn) {
      if (!listeners.has(barrier)) listeners.set(barrier, []);
      listeners.get(barrier).push(fn);
      return () => {
        const arr = listeners.get(barrier);
        if (!arr) return;
        const idx = arr.indexOf(fn);
        if (idx >= 0) arr.splice(idx, 1);
      };
    },
    async reach(barrier, meta = {}) {
      const ev = { barrier, tsMs: Date.now(), meta };
      history.push(ev);
      const fns = [...(listeners.get(barrier) || []), ...(listeners.get("*") || [])];
      const results = [];
      for (const fn of fns) {
        results.push(await fn(ev));
      }
      return results;
    },
    getHistory() {
      return [...history];
    },
  };
}

/**
 * Creates a Barrier-Synchronized Hostile OS Chaos Monkey.
 *
 * Schedule entries:
 * {
 *   id?: string,
 *   when: string,                      // barrier name (e.g. "before.type", "activation.confirmed")
 *   fault: string,                     // fault name from SUPPORTED_FAULTS
 *   target?: string,                   // optional target app filter (e.g. "Safari")
 *   afterOccurrence?: number,          // fire on Nth time this barrier triggers (default 1)
 *   requireFaultObserved?: boolean,    // default true — marks run INVALID if missed!
 *   params?: object,                   // fault-specific params (e.g. bounds, distractorApp, modalTitle)
 * }
 */
export function createChaosMonkey({
  schedule = [],
  canaryUrl = DEFAULT_CANARY_URL,
  canaryClient = null,
  osascript = defaultOsascript,
  pgrep = defaultPgrep,
  killall = defaultKillall,
  sleep = defaultSleep,
  onReceipt = null,
  verifyTimeoutMs = 2_500,
} = {}) {
  const canary = canaryClient || createCanaryClient(canaryUrl);
  const items = schedule.map((entry, idx) => ({
    id: entry.id || `fault_${idx + 1}_${entry.fault}`,
    when: entry.when,
    fault: entry.fault,
    target: entry.target || null,
    afterOccurrence: Math.max(1, Number(entry.afterOccurrence || 1)),
    requireFaultObserved: entry.requireFaultObserved !== false,
    params: entry.params || {},
    fired: false,
    receipt: null,
  }));

  const barrierCounts = new Map();
  const receipts = [];

  async function verifyUntil(checkFn, timeoutMs = verifyTimeoutMs, pollMs = 75) {
    const deadline = Date.now() + timeoutMs;
    let lastResult = { landed: false, evidence: null };
    while (Date.now() <= deadline) {
      try {
        const r = await checkFn();
        if (r && r.landed) return r;
        lastResult = r || lastResult;
      } catch (err) {
        lastResult = { landed: false, error: err?.message || String(err) };
      }
      if (Date.now() >= deadline) break;
      await sleep(pollMs);
    }
    return lastResult;
  }

  async function executeAndVerifyFault(item, meta) {
    const requestedAt = Date.now();
    let landed = false;
    let observedAt = null;
    let evidence = null;
    let error = null;

    try {
      switch (item.fault) {
        case "steal_focus_canary": {
          const preJournal = await canary.journal().catch(() => ({ totalEvents: 0, events: [] }));
          const preMaxSeq =
            (preJournal.events || []).reduce((m, e) => Math.max(m, Number(e.seq || 0)), 0) || 0;

          const stealResp = await canary.stealFocus();
          const check = await verifyUntil(async () => {
            const [j, h] = await Promise.all([canary.journal(preMaxSeq), canary.health()]);
            const focusEvents = (j.events || []).filter(
              (e) => e.event === "focus_gained" && Number(e.tsMs || 0) >= requestedAt - 250,
            );
            const active = Boolean(h.isActive && h.isKeyWindow);
            return {
              landed: focusEvents.length > 0 || (active && Boolean(stealResp?.isActive)),
              evidence: {
                stealResp,
                focusEventsCount: focusEvents.length,
                healthIsActive: h.isActive,
                healthIsKeyWindow: h.isKeyWindow,
                pid: h.pid,
              },
            };
          });
          landed = check.landed;
          evidence = check.evidence;
          if (landed) observedAt = Date.now();
          break;
        }

        case "quit_safari": {
          await killall("Safari");
          await osascript('try\ntell application "Safari" to quit\nend try').catch(() => {});
          const check = await verifyUntil(async () => {
            const pids = await pgrep("Safari");
            return {
              landed: pids.length === 0,
              evidence: { remainingPids: pids },
            };
          });
          landed = check.landed;
          evidence = check.evidence;
          if (landed) observedAt = Date.now();
          break;
        }

        case "close_all_safari_windows": {
          await osascript(`
            tell application "Safari"
              try
                close every document
              end try
              try
                close (every window whose visible is true)
              end try
            end tell
          `);
          const check = await verifyUntil(async () => {
            const pids = await pgrep("Safari");
            const winCountRaw = await osascript('tell application "Safari" to count of (every window whose visible is true)').catch(() => "-1");
            const winCount = Number(winCountRaw);
            return {
              landed: pids.length > 0 && winCount === 0,
              evidence: { safariPids: pids, windowCount: winCount },
            };
          });
          landed = check.landed;
          evidence = check.evidence;
          if (landed) observedAt = Date.now();
          break;
        }

        case "spawn_modal_sheet": {
          const preJournal = await canary.journal().catch(() => ({ events: [] }));
          const preMaxSeq =
            (preJournal.events || []).reduce((m, e) => Math.max(m, Number(e.seq || 0)), 0) || 0;
          await canary.spawnModal({
            title: item.params.title || "Canary Modal Blocker",
            message: item.params.message || "Modal sheet spawned by Chaos Monkey.",
          });
          const check = await verifyUntil(async () => {
            const [j, h] = await Promise.all([canary.journal(preMaxSeq), canary.health()]);
            const spawned = (j.events || []).some((e) => e.event === "modal_spawned");
            return {
              landed: Boolean(h.modalOpen) || spawned,
              evidence: { modalOpen: h.modalOpen, modalSpawnedEvent: spawned },
            };
          });
          landed = check.landed;
          evidence = check.evidence;
          if (landed) observedAt = Date.now();
          break;
        }

        case "teleport_window": {
          const appName = item.params.app || item.target || meta?.target || "Safari";
          const targetBounds = item.params.bounds || [420, 260, 1180, 790];
          const beforeBounds = await osascript(
            `tell application "${escAS(appName)}" to get bounds of front window`,
          ).catch(() => "");
          await osascript(
            `tell application "${escAS(appName)}" to set bounds of front window to {${targetBounds.join(", ")}}`,
          );
          const check = await verifyUntil(async () => {
            const afterBounds = await osascript(
              `tell application "${escAS(appName)}" to get bounds of front window`,
            ).catch(() => "");
            return {
              landed: Boolean(afterBounds) && afterBounds !== beforeBounds,
              evidence: { appName, beforeBounds, afterBounds, targetBounds },
            };
          });
          landed = check.landed;
          evidence = check.evidence;
          if (landed) observedAt = Date.now();
          break;
        }

        case "minimize_target": {
          const appName = item.params.app || item.target || meta?.target || "Safari";
          await osascript(
            `tell application "${escAS(appName)}" to set miniaturized of front window to true`,
          );
          const check = await verifyUntil(async () => {
            const state = await osascript(
              `tell application "${escAS(appName)}" to get miniaturized of front window`,
            ).catch(() => "false");
            return {
              landed: state.toLowerCase() === "true",
              evidence: { appName, miniaturized: state },
            };
          });
          landed = check.landed;
          evidence = check.evidence;
          if (landed) observedAt = Date.now();
          break;
        }

        case "open_distractor_app": {
          const distractor = item.params.app || "Calculator";
          await osascript(`tell application "${escAS(distractor)}" to activate`);
          const check = await verifyUntil(async () => {
            const front = await osascript(
              'tell application "System Events" to get name of first application process whose frontmost is true',
            ).catch(() => "");
            return {
              landed: front.toLowerCase().includes(distractor.toLowerCase()),
              evidence: { distractor, frontmostApp: front },
            };
          });
          landed = check.landed;
          evidence = check.evidence;
          if (landed) observedAt = Date.now();
          break;
        }

        default:
          throw new Error(`Unsupported Chaos Monkey fault: ${item.fault}`);
      }
    } catch (err) {
      error = err?.message || String(err);
      landed = false;
    }

    const receipt = {
      id: item.id,
      fault: item.fault,
      barrier: item.when,
      target: item.target || meta?.target || null,
      requestedAt,
      observedAt,
      latencyMs: observedAt !== null ? observedAt - requestedAt : null,
      landed,
      requireFaultObserved: item.requireFaultObserved,
      evidence,
      error,
    };
    item.fired = true;
    item.receipt = receipt;
    receipts.push(receipt);
    if (typeof onReceipt === "function") {
      try {
        onReceipt(receipt);
      } catch {
        // ignore listener failure
      }
    }
    return receipt;
  }

  /**
   * Call this whenever the runner or production controller reaches an event barrier.
   */
  async function onBarrier(barrier, meta = {}) {
    const prevCount = barrierCounts.get(barrier) || 0;
    const nextCount = prevCount + 1;
    barrierCounts.set(barrier, nextCount);

    const triggeredReceipts = [];
    for (const item of items) {
      if (item.fired) continue;
      if (item.when !== barrier) continue;
      if (item.target && meta?.target && !String(meta.target).toLowerCase().includes(item.target.toLowerCase())) {
        continue;
      }
      if (nextCount < item.afterOccurrence) continue;
      const rec = await executeAndVerifyFault(item, meta);
      triggeredReceipts.push(rec);
    }
    return triggeredReceipts;
  }

  function attachToBus(bus) {
    return bus.on("*", async (ev) => onBarrier(ev.barrier, ev.meta));
  }

  function getSummary() {
    const allReceipts = items.map((item) => {
      if (item.receipt) return item.receipt;
      return {
        id: item.id,
        fault: item.fault,
        barrier: item.when,
        target: item.target,
        requestedAt: null,
        observedAt: null,
        latencyMs: null,
        landed: false,
        requireFaultObserved: item.requireFaultObserved,
        evidence: null,
        error: "barrier_never_reached",
      };
    });

    const triggered = allReceipts.filter((r) => r.requestedAt !== null).length;
    const landed = allReceipts.filter((r) => r.landed).length;
    const missed = allReceipts.length - landed;
    const requiredMissed = allReceipts.filter((r) => r.requireFaultObserved && !r.landed).length;
    const ambushMissed = requiredMissed > 0;

    return {
      scheduled: items.length,
      triggered,
      landed,
      missed,
      requiredMissed,
      ambushMissed,
      valid: !ambushMissed,
      receipts: allReceipts,
    };
  }

  return {
    onBarrier,
    attachToBus,
    getSummary,
    getReceipts: () => [...receipts],
  };
}

// ============================================================================
// Deterministic Self-Test (Zero OS/GUI side effects)
// ============================================================================

export async function runSelfTest() {
  const results = [];

  // Test 1: Barrier triggers steal_focus_canary and verifies focus_gained -> VALID & landed
  {
    let seq = 1;
    let isActive = false;
    const events = [];
    const mockCanary = {
      async journal(since = 0) {
        return { events: events.filter((e) => e.seq > since) };
      },
      async health() {
        return { ok: true, pid: 9999, isActive, isKeyWindow: isActive, modalOpen: false };
      },
      async stealFocus() {
        isActive = true;
        events.push({ seq: seq++, tsMs: Date.now(), event: "focus_gained" });
        return { ok: true, isActive: true, isKeyWindow: true };
      },
    };
    const bus = createBarrierBus();
    const monkey = createChaosMonkey({
      schedule: [{ when: "before.type", fault: "steal_focus_canary", target: "Safari", requireFaultObserved: true }],
      canaryClient: mockCanary,
      verifyTimeoutMs: 500,
    });
    monkey.attachToBus(bus);

    await bus.reach("activation.confirmed", { target: "Safari" });
    assert.equal(monkey.getReceipts().length, 0, "Should not fire before target barrier");

    await bus.reach("before.type", { target: "Safari" });
    const summary = monkey.getSummary();
    assert.equal(summary.landed, 1);
    assert.equal(summary.ambushMissed, false);
    assert.equal(summary.valid, true);
    assert.ok(summary.receipts[0].observedAt >= summary.receipts[0].requestedAt);
    results.push({ name: "barrier_steal_focus_lands_and_verifies", passed: true });
  }

  // Test 2: Required ambush fails to land (focus steal rejected by OS) -> ambushMissed: true, valid: false!
  {
    const mockCanary = {
      async journal() {
        return { events: [] };
      },
      async health() {
        return { ok: true, pid: 9999, isActive: false, isKeyWindow: false };
      },
      async stealFocus() {
        return { ok: true, isActive: false, isKeyWindow: false };
      },
    };
    const bus = createBarrierBus();
    const monkey = createChaosMonkey({
      schedule: [{ when: "before.type", fault: "steal_focus_canary", requireFaultObserved: true }],
      canaryClient: mockCanary,
      verifyTimeoutMs: 120,
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))),
    });
    monkey.attachToBus(bus);
    await bus.reach("before.type", { target: "Safari" });
    const summary = monkey.getSummary();
    assert.equal(summary.landed, 0);
    assert.equal(summary.requiredMissed, 1);
    assert.equal(summary.ambushMissed, true, "Unobserved fault MUST set ambushMissed: true");
    assert.equal(summary.valid, false);
    results.push({ name: "failed_ambush_marks_test_invalid", passed: true });
  }

  // Test 3: Scheduled barrier never reached -> ambushMissed: true, error: barrier_never_reached!
  {
    const monkey = createChaosMonkey({
      schedule: [{ when: "before.press", fault: "quit_safari", requireFaultObserved: true }],
      killall: async () => true,
      pgrep: async () => [],
      osascript: async () => "",
    });
    const summary = monkey.getSummary();
    assert.equal(summary.triggered, 0);
    assert.equal(summary.ambushMissed, true);
    assert.equal(summary.receipts[0].error, "barrier_never_reached");
    results.push({ name: "unreached_barrier_marks_test_invalid", passed: true });
  }

  // Test 4: quit_safari verifies pgrep becomes empty
  {
    let safariAlive = true;
    const monkey = createChaosMonkey({
      schedule: [{ when: "turn.2.start", fault: "quit_safari", requireFaultObserved: true }],
      killall: async () => {
        safariAlive = false;
        return true;
      },
      osascript: async () => "",
      pgrep: async () => (safariAlive ? ["12345"] : []),
      verifyTimeoutMs: 300,
    });
    await monkey.onBarrier("turn.2.start");
    const summary = monkey.getSummary();
    assert.equal(summary.landed, 1);
    assert.equal(summary.valid, true);
    results.push({ name: "quit_safari_verifies_empty_pgrep", passed: true });
  }

  return { ok: true, passed: results.length, total: results.length, results };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--self-test")) {
    const out = await runSelfTest();
    console.log(JSON.stringify(out, null, 2));
    process.exit(out.ok ? 0 : 1);
  }
}
