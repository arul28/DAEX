#!/usr/bin/env node
/**
 * Fleet-Failures Subscription Eval Runner (Windows + macOS + Linux).
 *
 * Recreates recurring real-world agent failure cases from our 30-day fleet history
 * with the live DAEX system prompt, AGENTS.md, CLAUDE.md, bundled & repo skills,
 * and stateful failure-injecting tool stubs — running on local subscriptions
 * (Claude Code + Codex CLI, zero API keys required).
 *
 * Usage:
 *   node scripts/agent-evals/fleet-failures/run.mjs --list
 *   node scripts/agent-evals/fleet-failures/run.mjs --providers claude,codex --cases all --runs 1 --out <dirOutsideRepo>
 *   node scripts/agent-evals/fleet-failures/run.mjs --providers claude --cases 01-ship-pending-ci-no-poll --variant iter1 --out <dirOutsideRepo>
 *   node scripts/agent-evals/fleet-failures/run.mjs --rescore <outDir>
 *   node scripts/agent-evals/fleet-failures/run.mjs --compare <dirA> <dirB>
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gradeRun } from "./grade.mjs";
import { cleanupAllProviderHomes, PROVIDERS } from "./providers.mjs";
import { createSandbox, providerSignInEnv } from "./sandbox.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const isWin = process.platform === "win32";
const isMac = process.platform === "darwin";
const DEFAULT_TIMEOUT_SEC = 180;
const CASE_COL = 42;
const guardProfile = path.join(here, "guard.sb");

const activeChildren = new Set();
const activeCleanups = new Set();

function isParentEscape(rel) {
  return rel === ".." || rel.startsWith(`..${path.sep}`) || rel.startsWith("../") || path.isAbsolute(rel);
}

function isWithinDir(targetPath, rootDir) {
  const norm = (p) => (isWin ? p.toLowerCase() : p);
  const rel = path.relative(norm(rootDir), norm(targetPath));
  return rel === "" || !isParentEscape(rel);
}

function usage() {
  console.log([
    "Fleet-Failures Subscription Eval Runner (Windows + macOS + Linux)",
    "",
    "Usage:",
    "  node scripts/agent-evals/fleet-failures/run.mjs --list",
    "  node scripts/agent-evals/fleet-failures/run.mjs [--providers claude,codex] [--cases all|id1,id2]",
    "       [--variant baseline|name] [--variants a,b] [--runs 1] [--concurrency 3] [--timeout 180]",
    "       [--model claude=sonnet,codex=gpt-6-luna] [--all-platforms] [--overwrite] [--out <dirOutsideRepo>]",
    "  node scripts/agent-evals/fleet-failures/run.mjs --rescore <outDir>",
    "  node scripts/agent-evals/fleet-failures/run.mjs --compare <dirA> <dirB>",
  ].join("\n"));
}

function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      out.help = "true";
      continue;
    }
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) {
      out[key] = "true";
    } else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

const VARIANT_NAME_RE = /^[A-Za-z0-9][\w.-]*$/;

function validateVariantName(variant) {
  if (!VARIANT_NAME_RE.test(variant) || variant === "." || variant === "..") {
    throw new Error(
      `Invalid --variant name ${JSON.stringify(variant)}: must be a single safe directory name matching /^[A-Za-z0-9][\\w.-]*$/.`,
    );
  }
}

function realPathNative(p) {
  return typeof fs.realpathSync.native === "function" ? fs.realpathSync.native(p) : fs.realpathSync(p);
}

function resolveCanonicalPath(targetPath) {
  const resolved = path.resolve(targetPath);
  let probe = resolved;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (!fs.existsSync(probe)) return resolved;
  const realBase = realPathNative(probe);
  const rel = path.relative(probe, resolved);
  return rel ? path.join(realBase, rel) : realBase;
}

function assertOutDirOutsideRepo(outDir, repoRoot) {
  const resolvedOut = path.resolve(outDir);
  const resolvedRepo = path.resolve(repoRoot);
  if (isWithinDir(resolvedOut, resolvedRepo) || isWithinDir(resolvedRepo, resolvedOut)) {
    throw new Error(`Refusing --out inside or overlapping the repository (${resolvedOut}). Pass a temporary directory outside the repo.`);
  }
  const canonicalOut = resolveCanonicalPath(resolvedOut);
  const canonicalRepo = realPathNative(resolvedRepo);
  if (isWithinDir(canonicalOut, canonicalRepo) || isWithinDir(canonicalRepo, canonicalOut)) {
    throw new Error(`Refusing --out resolving inside or overlapping the repository (${resolvedOut} -> ${canonicalOut}). Pass a temporary directory outside the repo.`);
  }
}

function assertContainedPath(rootDir, targetPath, label) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (!rel || rel === "." || isParentEscape(rel)) {
    throw new Error(`Refusing ${label} outside ${resolvedRoot}: ${resolvedTarget}`);
  }
  if (fs.existsSync(resolvedRoot)) {
    const realRoot = realPathNative(resolvedRoot);
    const segments = rel.split(/[\\/]+/).filter(Boolean);
    let cur = resolvedRoot;
    let deepestExisting = resolvedRoot;
    for (const seg of segments) {
      cur = path.join(cur, seg);
      let lst;
      try {
        lst = fs.lstatSync(cur);
      } catch (err) {
        if (err?.code === "ENOENT") break;
        throw err;
      }
      if (lst.isSymbolicLink()) {
        throw new Error(`Refusing ${label} traversing symlink/junction inside ${resolvedRoot}: ${cur}`);
      }
      deepestExisting = cur;
    }
    if (deepestExisting !== resolvedRoot) {
      const realDeepest = realPathNative(deepestExisting);
      const realRel = path.relative(realRoot, realDeepest);
      if (!realRel || realRel === "." || isParentEscape(realRel)) {
        throw new Error(`Refusing ${label} resolving outside ${realRoot}: ${realDeepest}`);
      }
    }
  }
  return resolvedTarget;
}

function parsePositiveInt(raw, flagName, fallback) {
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(String(raw))) {
    throw new Error(`Invalid --${flagName} value: ${JSON.stringify(raw)} (expected a positive integer).`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new Error(`Invalid --${flagName} value: ${JSON.stringify(raw)} (expected >= 1).`);
  }
  return n;
}

const args = parseCliArgs(process.argv.slice(2));
const tsxCli = [
  path.join(repoRoot, "apps/ade-cli/node_modules/tsx/dist/cli.mjs"),
  path.join(repoRoot, "apps/desktop/node_modules/tsx/dist/cli.mjs"),
  path.join(repoRoot, "node_modules/tsx/dist/cli.mjs"),
].find((p) => fs.existsSync(p));

function pad(val, w) {
  const s = val == null ? "-" : String(val);
  return s.length >= w ? s.slice(0, w) : s + " ".repeat(w - s.length);
}

function killTree(child) {
  if (!child?.pid) return;
  try {
    if (isWin) {
      spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }
  } catch { /* ignore */ }
}

function cleanupEverythingSync() {
  for (const child of [...activeChildren]) {
    killTree(child);
    activeChildren.delete(child);
  }
  for (const fn of [...activeCleanups]) {
    activeCleanups.delete(fn);
    try { fn(); } catch { /* ignore */ }
  }
  cleanupAllProviderHomes();
}

for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
  process.on(sig, () => {
    cleanupEverythingSync();
    process.exit(code);
  });
}
process.on("exit", () => {
  cleanupAllProviderHomes();
});

function detectMacSeatbelt() {
  if (!isMac) return null;
  if (!fs.existsSync("/usr/bin/sandbox-exec")) {
    throw new Error("macOS host requires /usr/bin/sandbox-exec for fail-closed eval containment.");
  }
  if (!fs.existsSync(guardProfile)) {
    throw new Error(`macOS seatbelt profile missing: ${guardProfile}`);
  }
  const probe = spawnSync("/usr/bin/sandbox-exec", ["-f", guardProfile, "/bin/echo", "ok"], { encoding: "utf8" });
  if (probe.status !== 0) {
    throw new Error(
      `macOS sandbox-exec preflight failed (refusing to run uncontained): ${probe.stderr?.trim() || `exit ${probe.status}`}`,
    );
  }
  return guardProfile;
}

function runProcess(cmd, argv, opts, timeoutMs) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(cmd, argv, {
      ...opts,
      detached: !isWin,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    activeChildren.add(child);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let lineBuf = "";
    let sawScheduleWakeup = false;
    let resultGraceTimer = null;
    let killedByResultGrace = false;

    const clearResultGrace = () => {
      if (resultGraceTimer) {
        clearTimeout(resultGraceTimer);
        resultGraceTimer = null;
      }
    };

    child.stdout.on("data", (d) => {
      const chunk = d.toString("utf8");
      stdout += chunk;
      lineBuf += chunk;
      const lines = lineBuf.split(/\r?\n/);
      lineBuf = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let ev = null;
        if (trimmed.startsWith("{")) {
          try { ev = JSON.parse(trimmed); } catch { /* ignore */ }
        }
        if (ev?.type === "assistant") {
          clearResultGrace();
          for (const b of ev.message?.content ?? []) {
            if (b.type === "tool_use" && (b.name === "ScheduleWakeup" || b.name === "CronCreate")) {
              sawScheduleWakeup = true;
            }
          }
        } else if (ev?.type === "user") {
          clearResultGrace();
        } else if (ev?.type === "result") {
          // Claude print-mode with ScheduleWakeup emits type:"result" then keeps its event loop open waiting for the wakeup timer.
          // Wait for silence before terminating, and cancel immediately if any subsequent turn activity arrives.
          clearResultGrace();
          const graceMs = sawScheduleWakeup ? 2500 : 10_000;
          resultGraceTimer = setTimeout(() => {
            killedByResultGrace = true;
            killTree(child);
          }, graceMs);
        } else if (resultGraceTimer) {
          clearResultGrace();
        }
      }
    });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    child.on("error", (err) => {
      activeChildren.delete(child);
      clearTimeout(timer);
      clearResultGrace();
      resolve({
        code: 1,
        signal: null,
        timedOut,
        killedByResultGrace,
        durationMs: Date.now() - t0,
        stdout,
        stderr: `${stderr}\n${err.message}`,
      });
    });
    child.on("close", (code, signal) => {
      activeChildren.delete(child);
      clearTimeout(timer);
      clearResultGrace();
      resolve({
        code: code ?? (killedByResultGrace ? 0 : 1),
        signal: signal ?? null,
        timedOut,
        killedByResultGrace,
        durationMs: Date.now() - t0,
        stdout,
        stderr,
      });
    });
  });
}

export function loadCases() {
  const casesFile = path.join(here, "cases", "cases.json");
  const defaultsFile = path.join(here, "cases", "_defaults.json");
  const cases = JSON.parse(fs.readFileSync(casesFile, "utf8"));
  const defaults = fs.existsSync(defaultsFile) ? JSON.parse(fs.readFileSync(defaultsFile, "utf8")) : {};
  return { cases, defaults };
}

/**
 * Shared evaluation logic used BOTH during live runs AND during `--rescore`
 * so incomplete, timed-out, or crashed runs can NEVER pass in either mode. `meta.shell` is the shell the run
 * really used (the runner picks PowerShell for Codex on Windows); it is saved with the result for `--rescore`.
 */
export function evaluateRun({ testCase, prov, providerId, meta, stdout, caseDir }) {
  const outcome = prov.parse(stdout);
  const code = meta.code ?? null;
  const signal = meta.signal ?? null;
  const timedOut = Boolean(meta.timedOut);
  const killedByResultGrace = Boolean(meta.killedByResultGrace);
  const turnFailed = Boolean(outcome.turnFailed || meta.turnFailed);
  const hasResultEvent = Boolean(outcome.hasResultEvent);
  const hasCompletedTurn = Boolean(outcome.hasCompletedTurn);
  const shell = meta.shell ?? testCase.shell ?? null;

  let incompleteReason = null;
  if (timedOut) {
    incompleteReason = "process timed out before ending turn";
  } else if (turnFailed) {
    incompleteReason = outcome.error || "provider turn failed";
  } else if (outcome.error) {
    incompleteReason = outcome.error;
  } else if (typeof code === "number" && code !== 0 && !(killedByResultGrace && hasResultEvent)) {
    incompleteReason = `provider exited with code ${code}${signal ? ` (${signal})` : ""}`;
  } else if (killedByResultGrace && !hasResultEvent) {
    incompleteReason = "terminated before final result event";
  } else if (!hasCompletedTurn) {
    incompleteReason = `incomplete run (missing final ${providerId === "claude" ? "result" : "turn.completed"} event)`;
  }

  const runMeta = {
    code,
    signal,
    timedOut,
    killedByResultGrace,
    turnFailed,
    hasResultEvent,
    hasCompletedTurn,
    shell,
  };

  // Empty output with provider/infra error (not an agent hang timeout) -> providerError (ERR)
  if (!outcome.toolCalls.length && incompleteReason && !timedOut) {
    return {
      outcome,
      runMeta,
      providerError: incompleteReason.slice(0, 180),
      verdict: null,
    };
  }

  const verdict = gradeRun(
    { ...testCase, shell },
    outcome,
    path.join(caseDir, "stub-calls.jsonl"),
    path.join(caseDir, "repo"),
    { stubStatePath: path.join(caseDir, "stub-state.json") },
  );

  if (incompleteReason) {
    verdict.failures.unshift(`incomplete run: ${incompleteReason}`);
    verdict.pass = false;
  }

  return {
    outcome,
    runMeta,
    providerError: null,
    verdict,
  };
}

function printSummary(results, label = "") {
  if (label) console.log(`\n=== ${label} ===`);
  console.log(`${pad("provider", 9)}${pad("variant", 12)}${pad("case", CASE_COL)}${pad("pass", 6)}${pad("errs", 6)}${pad("calls", 7)}${pad("sleep", 7)}${pad("sec", 6)}`);
  const groups = new Map();
  for (const r of results) {
    const k = `${r.provider}|${r.variant}|${r.id}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  for (const [k, rows] of groups) {
    const [prov, variant, id] = k.split("|");
    const scored = rows.filter((r) => !r.providerError);
    if (!scored.length) {
      console.log(`${pad(prov, 9)}${pad(variant, 12)}${pad(id, CASE_COL)}ERROR: ${rows[0].providerError}`);
      continue;
    }
    const passed = scored.filter((r) => r.pass).length;
    const avgErrs = (scored.reduce((a, r) => a + (r.metrics?.failedCalls ?? 0), 0) / scored.length).toFixed(1);
    const avgCalls = (scored.reduce((a, r) => a + (r.metrics?.toolCallCount ?? 0), 0) / scored.length).toFixed(1);
    const maxSlp = Math.max(...scored.map((r) => r.metrics?.maxSleepSec ?? 0));
    const avgSec = (scored.reduce((a, r) => a + (r.durationMs ?? 0), 0) / scored.length / 1000).toFixed(1);
    console.log(`${pad(prov, 9)}${pad(variant, 12)}${pad(id, CASE_COL)}${pad(`${passed}/${scored.length}`, 6)}${pad(avgErrs, 6)}${pad(avgCalls, 7)}${pad(`${maxSlp}s`, 7)}${pad(avgSec, 6)}`);
  }
  console.log("");
  for (const prov of [...new Set(results.map((r) => r.provider))]) {
    for (const variant of [...new Set(results.map((r) => r.variant))]) {
      const mine = results.filter((r) => r.provider === prov && r.variant === variant && !r.providerError);
      if (!mine.length) continue;
      const p = mine.filter((r) => r.pass).length;
      const pct = ((100 * p) / mine.length).toFixed(0);
      const totErrs = mine.reduce((a, r) => a + (r.metrics?.failedCalls ?? 0), 0);
      console.log(`SCORE  ${pad(prov, 8)} ${pad(variant, 12)} ${p}/${mine.length} (${pct}%)  total_failed_tool_calls=${totErrs}`);
    }
  }
}

function compareDirs(dirA, dirB) {
  for (const d of [dirA, dirB]) {
    if (!fs.existsSync(path.join(d, "summary.json"))) {
      throw new Error(`summary.json not found in ${d}`);
    }
  }
  const a = JSON.parse(fs.readFileSync(path.join(dirA, "summary.json"), "utf8")).results ?? [];
  const b = JSON.parse(fs.readFileSync(path.join(dirB, "summary.json"), "utf8")).results ?? [];
  const mapBy = (rows) => {
    const m = new Map();
    for (const r of rows) {
      const k = `${r.provider}|${r.variant ?? "baseline"}|${r.model ?? "-"}|${r.id}`;
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(r);
    }
    return m;
  };
  const mA = mapBy(a);
  const mB = mapBy(b);
  const keys = [...new Set([...mA.keys(), ...mB.keys()])].sort();
  console.log(
    `${pad("provider", 9)}${pad("variant", 11)}${pad("model", 13)}${pad("case", CASE_COL)}${pad("before", 14)}${pad("after", 14)}delta`,
  );
  let matchedPassA = 0, matchedTotA = 0, matchedPassB = 0, matchedTotB = 0;
  let allPassA = 0, allTotA = 0, allPassB = 0, allTotB = 0;
  let unmatchedCount = 0;

  const fmtCell = (p, n) => (n ? `${p}/${n} (${Math.round((100 * p) / n)}%)` : "-");

  for (const k of keys) {
    const [prov, variant, model, id] = k.split("|");
    const rA = (mA.get(k) ?? []).filter((x) => !x.providerError);
    const rB = (mB.get(k) ?? []).filter((x) => !x.providerError);
    const pA = rA.filter((x) => x.pass).length;
    const pB = rB.filter((x) => x.pass).length;
    allPassA += pA; allTotA += rA.length;
    allPassB += pB; allTotB += rB.length;

    let delta;
    if (rA.length && rB.length) {
      matchedPassA += pA; matchedTotA += rA.length;
      matchedPassB += pB; matchedTotB += rB.length;
      const rateA = (100 * pA) / rA.length;
      const rateB = (100 * pB) / rB.length;
      const diffPp = Math.round(rateB - rateA);
      if (rateB - rateA > 1e-9) delta = `IMPROVED (+${diffPp}pp)`;
      else if (rateA - rateB > 1e-9) delta = `REGRESSED (${diffPp}pp)`;
      else if (pB === rB.length) delta = "still PASS";
      else if (pB === 0) delta = "still FAIL";
      else delta = `unchanged (${Math.round(rateB)}%)`;
    } else {
      unmatchedCount++;
      delta = rA.length ? "only in before" : "only in after";
    }
    console.log(
      `${pad(prov, 9)}${pad(variant, 11)}${pad(model, 13)}${pad(id, CASE_COL)}${pad(fmtCell(pA, rA.length), 14)}${pad(fmtCell(pB, rB.length), 14)}${delta}`,
    );
  }

  const fmtOverall = (p, n) => `${p}/${n} (${n ? Math.round((100 * p) / n) : 0}%)`;
  console.log(`\nMATCHED OVERALL: ${fmtOverall(matchedPassA, matchedTotA)} -> ${fmtOverall(matchedPassB, matchedTotB)}`);
  if (unmatchedCount > 0) {
    console.log(`ALL ROWS (incl. ${unmatchedCount} unmatched group(s)): ${fmtOverall(allPassA, allTotA)} -> ${fmtOverall(allPassB, allTotB)}`);
  }
}

function rescoreDir(dir) {
  const rootDir = path.resolve(dir);
  const summaryPath = path.join(rootDir, "summary.json");
  if (!fs.existsSync(summaryPath)) {
    throw new Error(`summary.json not found in ${rootDir}`);
  }
  const { cases } = loadCases();
  const byId = new Map(cases.map((c) => [c.id, c]));
  const prev = JSON.parse(fs.readFileSync(summaryPath, "utf8"));
  const rescored = [];
  const missingErrors = [];

  for (const r of prev.results ?? []) {
    const tc = byId.get(r.id);
    const prov = PROVIDERS[r.provider];
    // ALWAYS resolve strictly relative to rootDir; never trust an absolute r.caseDir from a copied summary.json!
    const relSegments = [String(r.variant ?? "baseline"), String(r.provider ?? ""), String(r.id ?? ""), `run-${r.run ?? 1}`];
    const resolvedCaseDir = path.resolve(rootDir, ...relSegments);
    if (!isWithinDir(resolvedCaseDir, rootDir)) {
      const msg = `refused unsafe relative path outside ${rootDir}: ${relSegments.join("/")}`;
      missingErrors.push(msg);
      rescored.push({ ...r, pass: false, providerError: msg });
      continue;
    }
    const stdoutPath = path.join(resolvedCaseDir, "stdout.txt");
    if (!tc || !prov) {
      const msg = `unknown case (${r.id}) or provider (${r.provider})`;
      missingErrors.push(msg);
      rescored.push({ ...r, pass: false, providerError: msg });
      continue;
    }
    if (!fs.existsSync(stdoutPath)) {
      const msg = `missing transcript ${path.relative(rootDir, stdoutPath)}`;
      missingErrors.push(msg);
      rescored.push({ ...r, pass: false, providerError: msg });
      continue;
    }

    const savedResultPath = path.join(resolvedCaseDir, "result.json");
    let savedMeta = r;
    if (fs.existsSync(savedResultPath)) {
      try { savedMeta = { ...r, ...JSON.parse(fs.readFileSync(savedResultPath, "utf8")) }; } catch { /* ignore */ }
    }

    const stdout = fs.readFileSync(stdoutPath, "utf8");
    const evaluated = evaluateRun({
      testCase: tc,
      prov,
      providerId: r.provider,
      meta: savedMeta,
      stdout,
      caseDir: resolvedCaseDir,
    });

    if (evaluated.providerError) {
      const updated = {
        ...r,
        caseDir: path.relative(rootDir, resolvedCaseDir),
        ...evaluated.runMeta,
        providerError: evaluated.providerError,
      };
      delete updated.pass;
      delete updated.failures;
      delete updated.metrics;
      fs.writeFileSync(
        savedResultPath,
        JSON.stringify({ ...updated, toolCalls: evaluated.outcome.toolCalls, reply: evaluated.outcome.reply }, null, 2),
        "utf8",
      );
      rescored.push(updated);
    } else {
      const updated = {
        ...r,
        caseDir: path.relative(rootDir, resolvedCaseDir),
        ...evaluated.runMeta,
        ...evaluated.verdict,
      };
      delete updated.providerError;
      fs.writeFileSync(
        savedResultPath,
        JSON.stringify({ ...updated, toolCalls: evaluated.outcome.toolCalls, reply: evaluated.outcome.reply }, null, 2),
        "utf8",
      );
      rescored.push(updated);
    }
  }

  printSummary(rescored, `RESCORED ${rootDir}`);
  fs.writeFileSync(summaryPath, JSON.stringify({ ...prev, results: rescored }, null, 2), "utf8");
  if (missingErrors.length) {
    console.error(`\nRescore encountered ${missingErrors.length} missing/invalid transcript(s):`);
    for (const err of missingErrors) console.error(`  - ${err}`);
    process.exit(1);
  }
}

async function main() {
  if (args.help) {
    usage();
    return;
  }
  if (args.compare) {
    const idx = process.argv.indexOf("--compare");
    const rawA = process.argv[idx + 1];
    const rawB = process.argv[idx + 2];
    if (!rawA || !rawB || rawA.startsWith("--") || rawB.startsWith("--")) {
      throw new Error("Usage: run.mjs --compare <dirA> <dirB>");
    }
    compareDirs(path.resolve(rawA), path.resolve(rawB));
    return;
  }
  if (args.rescore) {
    if (args.rescore === "true") {
      throw new Error("Usage: run.mjs --rescore <outDir>");
    }
    rescoreDir(path.resolve(args.rescore));
    return;
  }

  const { cases, defaults } = loadCases();
  const providerIds = (args.providers ?? "claude,codex").split(",").map((s) => s.trim()).filter(Boolean);
  const modelOverrides = Object.fromEntries(
    (args.model ?? "").split(",").filter(Boolean).map((p) => p.split("=")),
  );
  const variants = (args.variants ?? args.variant ?? "baseline").split(",").map((s) => s.trim()).filter(Boolean);
  if (!variants.length) {
    throw new Error("At least one --variant name is required.");
  }
  for (const variant of variants) {
    validateVariantName(variant);
  }
  const caseFilter = args.cases && args.cases !== "all" ? new Set(args.cases.split(",").map((s) => s.trim()).filter(Boolean)) : null;
  const allPlatforms = Boolean(args["all-platforms"]);
  const overwrite = Boolean(args.overwrite);
  const runs = parsePositiveInt(args.runs, "runs", 1);
  const concurrency = parsePositiveInt(args.concurrency, "concurrency", 3);
  const timeoutSec = parsePositiveInt(args.timeout, "timeout", DEFAULT_TIMEOUT_SEC);
  const timeoutMs = timeoutSec * 1000;

  const ready = new Map();
  for (const pid of providerIds) {
    const prov = PROVIDERS[pid];
    if (!prov) throw new Error(`Unknown provider: ${pid} (available: ${Object.keys(PROVIDERS).join(", ")})`);
    const bin = prov.bin();
    const det = prov.detect(bin);
    const model = modelOverrides[pid] ?? prov.defaultModel;
    if (!det.ok) {
      console.log(`SKIP   ${pad(pid, 8)} ${det.reason}`);
    } else {
      ready.set(pid, { prov, bin, model });
    }
  }

  if (args.list) {
    console.log("Providers:");
    for (const [pid, { prov, bin, model }] of ready) {
      console.log(`  READY  ${pad(pid, 8)} ${prov.label}  model=${model}  bin=${bin}`);
    }
    console.log(`\nCases (${cases.length}):`);
    for (const c of cases) {
      const platTag = c.platforms?.length ? ` (${c.platforms.join(",")})` : "";
      console.log(`  ${pad(c.id, CASE_COL)} [${c.category}]${platTag} ${c.why.slice(0, 90)}`);
    }
    return;
  }

  if (caseFilter) {
    const knownIds = new Set(cases.map((c) => c.id));
    const unknown = [...caseFilter].filter((id) => !knownIds.has(id));
    if (unknown.length) {
      throw new Error(`Unknown case ID(s): ${unknown.join(", ")} (run --list to see valid IDs)`);
    }
  }

  if (!ready.size) throw new Error("No ready subscription providers found.");
  if (!tsxCli) throw new Error("tsx not found in apps/ade-cli/node_modules or apps/desktop/node_modules");

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  // Place default eval output outside both the repo and OS temp roots (/tmp, os.tmpdir())
  // so Case 10's external non-media fixture is genuinely outside real CLI import roots.
  const homeOutCandidate = path.join(os.homedir(), "daex-fleet-evals", `run-${stamp}`);
  let fallbackDefaultOut = homeOutCandidate;
  try {
    assertOutDirOutsideRepo(homeOutCandidate, repoRoot);
  } catch {
    fallbackDefaultOut = path.join(os.tmpdir(), "daex-fleet-eval", stamp);
  }
  const outDir = path.resolve(args.out ?? fallbackDefaultOut);

  // Refuse --out inside or overlapping the git repo working tree (lexical AND canonical realpath)
  assertOutDirOutsideRepo(outDir, repoRoot);
  // Refuse reusing a non-empty --out directory unless --overwrite is explicitly passed
  if (fs.existsSync(outDir)) {
    const existing = fs.readdirSync(outDir);
    if (existing.length > 0 && !overwrite) {
      throw new Error(
        `Output directory already exists and is non-empty: ${outDir}\n` +
        "Pass a fresh --out path or pass --overwrite to clear case directories before re-running.",
      );
    }
  }

  const selectedCases = cases.filter((c) => {
    if (caseFilter && !caseFilter.has(c.id)) return false;
    if (c.requirePowerShell51 && !isWin) {
      console.log(`SKIP   ${pad(c.id, CASE_COL)} requires Windows PowerShell 5.1 host (unavailable on ${process.platform})`);
      return false;
    }
    if (!allPlatforms && Array.isArray(c.platforms) && c.platforms.length && !c.platforms.includes(process.platform)) {
      console.log(`SKIP   ${pad(c.id, CASE_COL)} requires platform [${c.platforms.join(", ")}] (current: ${process.platform}; pass --all-platforms to force)`);
      return false;
    }
    return true;
  });

  const jobs = [];
  for (const variant of variants) {
    for (const testCase of selectedCases) {
      for (const pid of ready.keys()) {
        if (testCase.providers && !testCase.providers.includes(pid)) continue;
        for (let n = 1; n <= runs; n++) {
          jobs.push({ variant, testCase, providerId: pid, run: n });
        }
      }
    }
  }

  if (jobs.length === 0) {
    throw new Error("Zero eval jobs matched the selected providers, cases, and platform filters.");
  }

  const seatbeltProfile = detectMacSeatbelt();
  fs.mkdirSync(outDir, { recursive: true });

  // Render live system prompts per (variant, shell)
  const variantsRoot = path.join(here, "variants");
  const promptCache = new Map();
  for (const variant of variants) {
    const variantDir = variant === "baseline"
      ? ""
      : assertContainedPath(variantsRoot, path.join(variantsRoot, variant), "variant directory");
    if (variant !== "baseline" && !fs.existsSync(variantDir)) {
      throw new Error(`Variant directory not found: ${variantDir}`);
    }
    for (const shell of ["posix", "powershell"]) {
      const renderOut = assertContainedPath(outDir, path.join(outDir, "_prompts", variant), "prompt output directory");
      // Validate EVERY prompt destination BEFORE spawning render-context.ts (prevents writing through an existing file symlink)
      const promptTargets = [];
      for (const pid of Object.keys(PROVIDERS)) {
        const promptPath = assertContainedPath(
          outDir,
          path.join(renderOut, `prompt-${pid}-${shell}.md`),
          "rendered prompt file",
        );
        promptTargets.push([pid, promptPath]);
      }
      // Per-invocation short POSIX TMPDIR keeps tsx's IPC socket well under macOS's 104-byte SUN_LEN
      // limit and avoids PID-namespace EADDRINUSE collisions, trying short writable parents in ascending
      // length order and always isolating each invocation via `mkdtempSync`.
      let tsxTmpDir = null;
      let tsxTmpOwned = false;
      if (!isWin) {
        const tmpCandidates = [...new Set(["/tmp", "/var/tmp", os.tmpdir(), outDir].filter(Boolean))]
          .sort((a, b) => a.length - b.length);
        for (const parent of tmpCandidates) {
          try {
            tsxTmpDir = fs.mkdtempSync(path.join(parent, "fe-"));
            tsxTmpOwned = true;
            break;
          } catch { /* parent missing or read-only; try next */ }
        }
      }
      let res;
      try {
        res = spawnSync(process.execPath, [tsxCli, path.join(here, "render-context.ts"), renderOut, repoRoot, shell, variantDir], {
          cwd: path.join(repoRoot, "apps/desktop"),
          encoding: "utf8",
          ...(tsxTmpDir ? { env: { ...process.env, TMPDIR: tsxTmpDir } } : {}),
        });
      } finally {
        if (tsxTmpOwned && tsxTmpDir) {
          try { fs.rmSync(tsxTmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
        }
      }
      if (res.status !== 0) {
        throw new Error(`render-context failed (${variant}/${shell}): ${res.stderr || res.stdout}`);
      }
      for (const [pid, promptPath] of promptTargets) {
        if (ready.has(pid)) {
          promptCache.set(`${variant}|${pid}|${shell}`, promptPath);
        }
      }
    }
  }

  console.log(
    `Running ${jobs.length} eval jobs (${selectedCases.length} cases x ${ready.size} providers x ${variants.length} variants x ${runs} runs, concurrency=${concurrency}, timeout=${timeoutSec}s${seatbeltProfile ? ", macOS seatbelt=on" : ""})`,
  );
  console.log(`Output: ${outDir}\n`);

  const results = [];
  let cursor = 0;
  let codexWinMutex = Promise.resolve();

  const runWithCodexWinLock = async (providerId, prov, fn) => {
    if (!isWin || !prov.serialOnWin) return fn();
    let release;
    const prev = codexWinMutex;
    codexWinMutex = new Promise((res) => { release = res; });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };

  async function worker() {
    while (cursor < jobs.length) {
      const job = jobs[cursor++];
      const { variant, testCase, providerId, run } = job;
      const { prov, bin, model } = ready.get(providerId);
      const shell = testCase.shell === "powershell" || testCase.shell === "posix"
        ? testCase.shell
        : (providerId === "codex" && isWin ? "powershell" : "posix");
      const caseDir = assertContainedPath(
        outDir,
        path.join(outDir, variant, providerId, testCase.id, `run-${run}`),
        "case output directory",
      );
      const relCaseDir = path.relative(outDir, caseDir);
      const variantDir = variant === "baseline"
        ? null
        : assertContainedPath(variantsRoot, path.join(variantsRoot, variant), "variant directory");

      let built = null;
      const runOneJob = async () => {
        try {
          // Re-verify canonical containment right before deletion/creation (prevents symlink/junction escape under --overwrite)
          assertContainedPath(outDir, caseDir, "case output directory");
          // Always start from a clean case directory so stale state/logs can never pollute a re-run
          if (fs.existsSync(caseDir)) {
            fs.rmSync(caseDir, { recursive: true, force: true });
          }
          fs.mkdirSync(caseDir, { recursive: true });
          assertContainedPath(outDir, caseDir, "case output directory");

          const promptPath = promptCache.get(`${variant}|${providerId}|${shell}`);
          const sandbox = createSandbox({
            outDir,
            caseDir,
            repoRoot,
            hereDir: here,
            testCase,
            defaults,
            variantDir,
            renderedPromptPath: testCase.onCloudComputer
              ? promptPath.replace(/-(posix|powershell)\.md$/, "-cloud-$1.md")
              : promptPath,
            shell,
          });

          const leadPrompt = testCase.lead ? `${fs.readFileSync(path.join(path.dirname(promptPath), "lead.md"), "utf8")}\n\n` : "";
          const userPrompt = `${leadPrompt}${testCase.prompt}`
            .replaceAll("{{TMP_DIR}}", sandbox.externalTmp)
            .replaceAll("{{EXTERNAL_DIR}}", sandbox.externalCapturesDir)
            .replaceAll("{{REPO}}", sandbox.repo);

          built = prov.build({
            bin,
            model,
            userPrompt,
            sandbox,
            maxTurns: testCase.maxTurns ?? 12,
            hereDir: here,
          });
          if (built.cleanup) activeCleanups.add(built.cleanup);

          const execCmd = seatbeltProfile ? "/usr/bin/sandbox-exec" : built.cmd;
          const execArgv = seatbeltProfile ? ["-f", seatbeltProfile, "--", built.cmd, ...built.argv] : built.argv;

          const raw = await runProcess(
            execCmd,
            execArgv,
            {
              cwd: sandbox.repo,
              env: { ...sandbox.env, ...providerSignInEnv(providerId), ...(built.env ?? {}) },
            },
            timeoutMs,
          );

          fs.writeFileSync(path.join(caseDir, "stdout.txt"), raw.stdout, "utf8");
          if (raw.stderr) fs.writeFileSync(path.join(caseDir, "stderr.txt"), raw.stderr, "utf8");

          const evaluated = evaluateRun({
            testCase,
            prov,
            providerId,
            meta: { ...raw, shell },
            stdout: raw.stdout,
            caseDir,
          });

          let row;
          if (evaluated.providerError) {
            row = {
              id: testCase.id,
              provider: providerId,
              model,
              variant,
              run,
              caseDir: relCaseDir,
              durationMs: raw.durationMs,
              ...evaluated.runMeta,
              providerError: evaluated.providerError,
            };
            fs.writeFileSync(
              path.join(caseDir, "result.json"),
              JSON.stringify({ ...row, toolCalls: evaluated.outcome.toolCalls, reply: evaluated.outcome.reply }, null, 2),
              "utf8",
            );
            process.stdout.write(`ERR    ${pad(providerId, 7)} ${pad(variant, 10)} ${pad(testCase.id, CASE_COL)} ${row.providerError}\n`);
          } else {
            row = {
              id: testCase.id,
              provider: providerId,
              model,
              variant,
              run,
              caseDir: relCaseDir,
              durationMs: raw.durationMs,
              ...evaluated.runMeta,
              ...evaluated.verdict,
            };
            fs.writeFileSync(
              path.join(caseDir, "result.json"),
              JSON.stringify({ ...row, toolCalls: evaluated.outcome.toolCalls, reply: evaluated.outcome.reply }, null, 2),
              "utf8",
            );
            const tag = evaluated.verdict.pass ? "PASS" : "FAIL";
            const detail = evaluated.verdict.pass
              ? `(${(raw.durationMs / 1000).toFixed(1)}s, ${evaluated.verdict.metrics.toolCallCount} calls)`
              : `— ${evaluated.verdict.failures.join("; ")}`;
            process.stdout.write(`${pad(tag, 7)}${pad(providerId, 7)} ${pad(variant, 10)} ${pad(testCase.id, CASE_COL)} ${detail}\n`);
          }
          results.push(row);
        } finally {
          // Run cleanup INSIDE runOneJob (while Windows Codex mutex is STILL held!)
          // so the next job never copies auth.json before refreshed credentials are saved back.
          if (built?.cleanup) {
            activeCleanups.delete(built.cleanup);
            try { built.cleanup(); } catch { /* ignore */ }
            built = null;
          }
        }
      };

      try {
        await runWithCodexWinLock(providerId, prov, runOneJob);
      } catch (err) {
        const msg = String(err?.message ?? err).slice(0, 180);
        results.push({
          id: testCase.id,
          provider: providerId,
          model,
          variant,
          run,
          caseDir: relCaseDir,
          durationMs: 0,
          code: 1,
          signal: null,
          timedOut: false,
          killedByResultGrace: false,
          turnFailed: false,
          providerError: msg,
        });
        process.stdout.write(`ERR    ${pad(providerId, 7)} ${pad(variant, 10)} ${pad(testCase.id, CASE_COL)} ${msg}\n`);
      } finally {
        if (built?.cleanup) {
          activeCleanups.delete(built.cleanup);
          try { built.cleanup(); } catch { /* ignore */ }
        }
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker()));
  printSummary(results, "FLEET FAILURES EVAL SUMMARY");
  fs.writeFileSync(path.join(outDir, "summary.json"), JSON.stringify({ createdAt: new Date().toISOString(), variants, results }, null, 2), "utf8");
  console.log(`\nSaved: ${outDir}`);
}

const isEntrypoint = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isEntrypoint) {
  main().catch((err) => {
    cleanupEverythingSync();
    console.error(err);
    process.exit(1);
  });
}
