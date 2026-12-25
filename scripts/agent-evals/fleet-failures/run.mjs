#!/usr/bin/env node
/**
 * Fleet-Failures Subscription Eval Runner (Windows + macOS).
 *
 * Recreates recurring real-world agent failure cases from our 30-day fleet history
 * with the live DAEX system prompt, AGENTS.md, CLAUDE.md, bundled & repo skills,
 * and stateful failure-injecting tool stubs — running on local subscriptions
 * (Claude Code + Codex CLI, zero API keys required).
 *
 * Usage:
 *   node scripts/agent-evals/fleet-failures/run.mjs --list
 *   node scripts/agent-evals/fleet-failures/run.mjs --providers claude,codex --cases all --runs 1
 *   node scripts/agent-evals/fleet-failures/run.mjs --providers claude --cases 01-ship-pending-ci-no-poll --variant iter1
 *   node scripts/agent-evals/fleet-failures/run.mjs --rescore <outDir>
 *   node scripts/agent-evals/fleet-failures/run.mjs --compare <dirA> <dirB>
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gradeRun } from "./grade.mjs";
import { PROVIDERS } from "./providers.mjs";
import { createSandbox } from "./sandbox.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const isWin = process.platform === "win32";
const TIMEOUT_MS = 180_000;
const CASE_COL = 42;
const activeChildren = new Set();

function usage() {
  console.log([
    "Fleet-Failures Subscription Eval Runner (Windows + macOS + Linux)",
    "",
    "Usage:",
    "  node scripts/agent-evals/fleet-failures/run.mjs --list",
    "  node scripts/agent-evals/fleet-failures/run.mjs [--providers claude,codex] [--cases all|id1,id2]",
    "       [--variant baseline|name] [--variants a,b] [--runs 1] [--concurrency 3]",
    "       [--model claude=sonnet,codex=gpt-6-luna] [--all-platforms] [--out <dirOutsideRepo>]",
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

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    for (const child of activeChildren) killTree(child);
    process.exit(130);
  });
}

function runProcess(cmd, argv, opts) {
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
          // Any new assistant activity proves a multi-turn run is still progressing; cancel grace timer.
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
    }, TIMEOUT_MS);
    child.on("error", (err) => {
      activeChildren.delete(child);
      clearTimeout(timer);
      clearResultGrace();
      resolve({ code: 1, timedOut, durationMs: Date.now() - t0, stdout, stderr: `${stderr}\n${err.message}` });
    });
    child.on("close", (code) => {
      activeChildren.delete(child);
      clearTimeout(timer);
      clearResultGrace();
      resolve({ code: killedByResultGrace ? 0 : code, timedOut, durationMs: Date.now() - t0, stdout, stderr });
    });
  });
}

function loadCases() {
  const casesFile = path.join(here, "cases", "cases.json");
  const defaultsFile = path.join(here, "cases", "_defaults.json");
  const cases = JSON.parse(fs.readFileSync(casesFile, "utf8"));
  const defaults = fs.existsSync(defaultsFile) ? JSON.parse(fs.readFileSync(defaultsFile, "utf8")) : {};
  return { cases, defaults };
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
  const a = JSON.parse(fs.readFileSync(path.join(dirA, "summary.json"), "utf8")).results;
  const b = JSON.parse(fs.readFileSync(path.join(dirB, "summary.json"), "utf8")).results;
  const mapBy = (rows) => {
    const m = new Map();
    for (const r of rows) {
      const k = `${r.provider}|${r.id}`;
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(r);
    }
    return m;
  };
  const mA = mapBy(a);
  const mB = mapBy(b);
  const keys = [...new Set([...mA.keys(), ...mB.keys()])].sort();
  console.log(`${pad("provider", 9)}${pad("case", CASE_COL)}${pad("before", 10)}${pad("after", 10)}delta`);
  let passA = 0, totA = 0, passB = 0, totB = 0;
  for (const k of keys) {
    const [prov, id] = k.split("|");
    const rA = (mA.get(k) ?? []).filter((x) => !x.providerError);
    const rB = (mB.get(k) ?? []).filter((x) => !x.providerError);
    const pA = rA.filter((x) => x.pass).length;
    const pB = rB.filter((x) => x.pass).length;
    passA += pA; totA += rA.length;
    passB += pB; totB += rB.length;
    const sA = rA.length ? `${pA}/${rA.length}` : "-";
    const sB = rB.length ? `${pB}/${rB.length}` : "-";
    const delta = rA.length && rB.length
      ? (pB > pA ? "IMPROVED" : pB < pA ? "REGRESSED" : (pB === rB.length ? "still PASS" : "still FAIL"))
      : "-";
    console.log(`${pad(prov, 9)}${pad(id, CASE_COL)}${pad(sA, 10)}${pad(sB, 10)}${delta}`);
  }
  console.log(`\nOVERALL: ${passA}/${totA} (${totA ? Math.round(100 * passA / totA) : 0}%) -> ${passB}/${totB} (${totB ? Math.round(100 * passB / totB) : 0}%)`);
}

function rescoreDir(dir) {
  const summaryPath = path.join(dir, "summary.json");
  if (!fs.existsSync(summaryPath)) {
    throw new Error(`summary.json not found in ${dir}`);
  }
  const { cases } = loadCases();
  const byId = new Map(cases.map((c) => [c.id, c]));
  const prev = JSON.parse(fs.readFileSync(summaryPath, "utf8"));
  const rescored = [];
  for (const r of prev.results) {
    const tc = byId.get(r.id);
    const prov = PROVIDERS[r.provider];
    const resolvedCaseDir = r.caseDir && fs.existsSync(path.join(r.caseDir, "stdout.txt"))
      ? r.caseDir
      : path.join(dir, r.variant ?? "baseline", r.provider, r.id, `run-${r.run ?? 1}`);
    if (!tc || !prov || !fs.existsSync(path.join(resolvedCaseDir, "stdout.txt"))) {
      rescored.push(r);
      continue;
    }
    const stdout = fs.readFileSync(path.join(resolvedCaseDir, "stdout.txt"), "utf8");
    const outcome = prov.parse(stdout);
    if (!outcome.toolCalls.length && outcome.error) {
      rescored.push({ ...r, caseDir: resolvedCaseDir, providerError: outcome.error.slice(0, 180) });
      continue;
    }
    const verdict = gradeRun(tc, outcome, path.join(resolvedCaseDir, "stub-calls.jsonl"), path.join(resolvedCaseDir, "repo"));
    const updated = { ...r, caseDir: resolvedCaseDir, ...verdict };
    delete updated.providerError;
    fs.writeFileSync(path.join(resolvedCaseDir, "result.json"), JSON.stringify({ ...updated, toolCalls: outcome.toolCalls, reply: outcome.reply }, null, 2));
    rescored.push(updated);
  }
  printSummary(rescored, `RESCORED ${dir}`);
  fs.writeFileSync(summaryPath, JSON.stringify({ ...prev, results: rescored }, null, 2));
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
  const caseFilter = args.cases && args.cases !== "all" ? new Set(args.cases.split(",").map((s) => s.trim()).filter(Boolean)) : null;
  const allPlatforms = Boolean(args["all-platforms"]);
  const runs = Math.max(1, Number(args.runs ?? 1));
  const concurrency = Math.max(1, Number(args.concurrency ?? 3));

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
  const outDir = path.resolve(args.out ?? path.join(os.tmpdir(), "daex-fleet-eval", stamp));
  fs.mkdirSync(outDir, { recursive: true });

  // Render live system prompts per (variant, shell)
  const promptCache = new Map();
  for (const variant of variants) {
    const variantDir = variant === "baseline" ? "" : path.join(here, "variants", variant);
    if (variant !== "baseline" && !fs.existsSync(variantDir)) {
      throw new Error(`Variant directory not found: ${variantDir}`);
    }
    for (const shell of ["posix", "powershell"]) {
      const renderOut = path.join(outDir, "_prompts", variant);
      const res = spawnSync(process.execPath, [tsxCli, path.join(here, "render-context.ts"), renderOut, repoRoot, shell, variantDir], {
        cwd: path.join(repoRoot, "apps/desktop"),
        encoding: "utf8",
      });
      if (res.status !== 0) {
        throw new Error(`render-context failed (${variant}/${shell}): ${res.stderr || res.stdout}`);
      }
      for (const pid of ready.keys()) {
        promptCache.set(`${variant}|${pid}|${shell}`, path.join(renderOut, `prompt-${pid}-${shell}.md`));
      }
    }
  }

  const selectedCases = cases.filter((c) => {
    if (caseFilter && !caseFilter.has(c.id)) return false;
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

  console.log(`Running ${jobs.length} eval jobs (${selectedCases.length} cases x ${ready.size} providers x ${variants.length} variants x ${runs} runs, concurrency=${concurrency})`);
  console.log(`Output: ${outDir}\n`);

  const results = [];
  let cursor = 0;

  async function worker() {
    while (cursor < jobs.length) {
      const job = jobs[cursor++];
      const { variant, testCase, providerId, run } = job;
      const { prov, bin, model } = ready.get(providerId);
      const shell = testCase.shell === "powershell" || testCase.shell === "posix"
        ? testCase.shell
        : (providerId === "codex" && isWin ? "powershell" : "posix");
      const caseDir = path.join(outDir, variant, providerId, testCase.id, `run-${run}`);
      fs.mkdirSync(caseDir, { recursive: true });
      const variantDir = variant === "baseline" ? null : path.join(here, "variants", variant);

      const sandbox = createSandbox({
        outDir,
        caseDir,
        repoRoot,
        hereDir: here,
        testCase,
        defaults,
        variantDir,
        renderedPromptPath: promptCache.get(`${variant}|${providerId}|${shell}`),
        shell,
      });

      const userPrompt = testCase.prompt
        .replaceAll("{{TMP_DIR}}", sandbox.externalTmp)
        .replaceAll("{{REPO}}", sandbox.repo);

      const built = prov.build({
        bin,
        model,
        userPrompt,
        sandbox,
        maxTurns: testCase.maxTurns ?? 12,
        hereDir: here,
      });

      let raw;
      try {
        raw = await runProcess(built.cmd, built.argv, {
          cwd: sandbox.repo,
          env: { ...sandbox.env, ...(built.env ?? {}) },
        });
      } finally {
        built.cleanup?.();
      }
      fs.writeFileSync(path.join(caseDir, "stdout.txt"), raw.stdout, "utf8");
      if (raw.stderr) fs.writeFileSync(path.join(caseDir, "stderr.txt"), raw.stderr, "utf8");

      const outcome = prov.parse(raw.stdout);
      let row;
      if (!outcome.toolCalls.length && outcome.error) {
        row = {
          id: testCase.id, provider: providerId, model, variant, run, caseDir,
          durationMs: raw.durationMs, timedOut: raw.timedOut,
          providerError: outcome.error.slice(0, 180),
        };
        process.stdout.write(`ERR    ${pad(providerId, 7)} ${pad(variant, 10)} ${pad(testCase.id, CASE_COL)} ${row.providerError}\n`);
      } else {
        const verdict = gradeRun(testCase, outcome, sandbox.stubCallsPath, sandbox.repo);
        row = {
          id: testCase.id, provider: providerId, model, variant, run, caseDir,
          durationMs: raw.durationMs, timedOut: raw.timedOut,
          ...verdict,
        };
        fs.writeFileSync(
          path.join(caseDir, "result.json"),
          JSON.stringify({ ...row, toolCalls: outcome.toolCalls, reply: outcome.reply }, null, 2),
          "utf8",
        );
        const tag = verdict.pass ? "PASS" : "FAIL";
        const detail = verdict.pass ? `(${(raw.durationMs / 1000).toFixed(1)}s, ${verdict.metrics.toolCallCount} calls)` : `— ${verdict.failures.join("; ")}`;
        process.stdout.write(`${pad(tag, 7)}${pad(providerId, 7)} ${pad(variant, 10)} ${pad(testCase.id, CASE_COL)} ${detail}\n`);
      }
      results.push(row);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker()));
  printSummary(results, "FLEET FAILURES EVAL SUMMARY");
  fs.writeFileSync(path.join(outDir, "summary.json"), JSON.stringify({ createdAt: new Date().toISOString(), variants, results }, null, 2), "utf8");
  console.log(`\nSaved: ${outDir}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
