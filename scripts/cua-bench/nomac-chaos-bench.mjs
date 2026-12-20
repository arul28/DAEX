#!/usr/bin/env node
// Fast, reusable NoMac Cloud Mac CUA Chaos Bench orchestrator.
//
// Packs DAEX's local `ade-notch-helper` + esbuild-bundled CUA stack
// (`fastCuaLoop`, `voiceFastTools`, `semanticResolver`, `fastVisualGrounder`, `screenControlService`)
// + `chaos-web-server.mjs` + `chaos-scenarios.mjs` + `remote-runner.mjs` + `bench-vision-helper.swift`
// into one compressed tarball, boots an EPHEMERAL NoMac Cloud Mac (`access.drive = "none"`,
// no label, zero persistent drive), passes `GEMINI_API_KEY` strictly via runtime job env
// (never saved to disk or logged), executes 39 real-macOS & web chaos scenarios, pulls back
// the full JSON + Markdown scorecard, and ALWAYS terminates & verifies the Cloud Mac stopped
// inside `finally` (and on SIGINT/SIGTERM/SIGHUP).
//
// Usage:
//   node scripts/cua-bench/nomac-chaos-bench.mjs --list
//   node scripts/cua-bench/nomac-chaos-bench.mjs --dry-run
//   "$DAEX_CLI_PATH" secrets exec --raw --timeout 30m --env nomac_key --env GEMINI_API_KEY -- \
//     node scripts/cua-bench/nomac-chaos-bench.mjs [--smoke] [--category web] [--filter safari] [--model auto-flash]

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { CHAOS_SCENARIOS, SCENARIO_CATEGORIES } from "./chaos-scenarios.mjs";
import { CHAOS_V2_SCENARIOS, V2_CATEGORIES } from "./chaos-v2-scenarios.mjs";
import { CHAOS_V3_SCENARIOS, V3_CATEGORIES } from "./chaos-v3-scenarios.mjs";
import { generateFuzzScenarios } from "./chaos-fuzzer.mjs";

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../..");
const HELPER_PATH = path.join(REPO_ROOT, "apps/desktop/resources/native/ade-notch-helper");
const NOMAC_API = "https://nomac.app/api/v1";

function parseArgs(argv) {
  const out = {
    list: false,
    dryRun: false,
    smoke: false,
    suite: "v1",
    fuzz: 0,
    seed: 20261217,
    filter: "",
    category: "",
    model: "auto-flash",
    maxDuration: 1800,
    outDir: "",
    scenarioTimeoutMs: 90_000,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--list") out.list = true;
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--smoke") out.smoke = true;
    else if (a === "--suite" && argv[i + 1]) out.suite = argv[++i].toLowerCase();
    else if (a === "--fuzz" && argv[i + 1]) out.fuzz = Math.max(0, Math.min(100, Number(argv[++i]) || 0));
    else if (a === "--seed" && argv[i + 1]) out.seed = Number(argv[++i]) || 20261217;
    else if (a === "--filter" && argv[i + 1]) out.filter = argv[++i];
    else if (a === "--category" && argv[i + 1]) out.category = argv[++i];
    else if (a === "--model" && argv[i + 1]) out.model = argv[++i];
    else if (a === "--max-duration" && argv[i + 1]) out.maxDuration = Math.max(300, Math.min(3600, Number(argv[++i]) || 1800));
    else if (a === "--timeout" && argv[i + 1]) out.scenarioTimeoutMs = Math.max(15_000, Number(argv[++i]) || 90_000);
    else if (a === "--out" && argv[i + 1]) out.outDir = argv[++i];
    else if (a === "--help" || a === "-h") {
      const allCats = [...SCENARIO_CATEGORIES, ...V2_CATEGORIES, ...V3_CATEGORIES, "fuzz"];
      console.log(`Usage: node scripts/cua-bench/nomac-chaos-bench.mjs [options]

Options:
  --list                 List scenarios for selected --suite / --fuzz and exit
  --dry-run              Bundle, Swift-typecheck, and pack tarball locally (0 NoMac cost)
  --suite <name>         v1 (${CHAOS_SCENARIOS.length}) | v2 (${CHAOS_V2_SCENARIOS.length}) | v3 (${CHAOS_V3_SCENARIOS.length}) | all (${CHAOS_SCENARIOS.length + CHAOS_V2_SCENARIOS.length + CHAOS_V3_SCENARIOS.length}) | fuzz (default: v1)
  --fuzz <N>             Append N procedurally generated chaos scenarios
  --seed <S>             PRNG seed for --fuzz (default: 20261217)
  --smoke                Run 4 fast smoke scenarios across native + web + tiling
  --category <name>      Filter by category (${allCats.join("|")})
  --filter <regex>       Filter scenarios by id/title regex
  --model <profile>      Tier profile: auto-flash (default) | auto-lite | fixed
  --max-duration <sec>   NoMac session max duration (300..3600, default 1800)
  --timeout <ms>         Per-scenario timeout in ms (default 90000)
  --out <dir>            Output directory for scorecard.json + scorecard.md`);
      process.exit(0);
    }
  }
  return out;
}

const log = (msg) => console.error(`[${new Date().toISOString()}] ${msg}`);

function selectScenarios(opts) {
  let list = [];
  if (opts.suite === "v1") list = [...CHAOS_SCENARIOS];
  else if (opts.suite === "v2") list = [...CHAOS_V2_SCENARIOS];
  else if (opts.suite === "v3") list = [...CHAOS_V3_SCENARIOS];
  else if (opts.suite === "all") list = [...CHAOS_SCENARIOS, ...CHAOS_V2_SCENARIOS, ...CHAOS_V3_SCENARIOS];
  else if (opts.suite === "fuzz") list = [];
  else list = [...CHAOS_SCENARIOS, ...CHAOS_V2_SCENARIOS, ...CHAOS_V3_SCENARIOS];
  if (opts.fuzz > 0) list.push(...generateFuzzScenarios(opts.fuzz, opts.seed));
  if (opts.smoke) list = list.filter((s) => s.smoke);
  if (opts.category) {
    const wanted = new Set(opts.category.split(",").map((c) => c.trim().toLowerCase()).filter(Boolean));
    list = list.filter((s) => wanted.has(s.category));
  }
  if (opts.filter) {
    const re = new RegExp(opts.filter, "i");
    list = list.filter((s) => re.test(s.id) || re.test(s.title) || re.test(s.category));
  }
  return list;
}

async function packBenchTarball(dryRun) {
  if (!fs.existsSync(HELPER_PATH)) {
    throw new Error(`Missing compiled helper at ${HELPER_PATH}. Build it first with apps/desktop/scripts/build-notch-helper.mjs.`);
  }
  const esbuildPath = path.join(REPO_ROOT, "apps/desktop/node_modules/esbuild/lib/main.js");
  if (!fs.existsSync(esbuildPath)) {
    throw new Error(`Missing esbuild at ${esbuildPath}. Run npm ci in apps/desktop.`);
  }
  const esbuild = require(esbuildPath);

  const stageRoot = path.join("/Volumes/Dev/scratch", `cua-bench-stage-${process.pid}-${Date.now()}`);
  const bundleDir = path.join(stageRoot, "pkg");
  const tarPath = path.join(stageRoot, "cua-bench.tar.gz");
  fs.mkdirSync(bundleDir, { recursive: true });

  try {
    const t0 = Date.now();
    const built = await esbuild.build({
      stdin: {
        contents: `
          export { createScreenControlService, invalidateActiveScreenControlForChat } from "./apps/desktop/src/main/services/cua/screenControl/screenControlService";
          export { runFastCuaGoal, formatWindowsSummary, verifyBatchPostConditions, normalizeKeyName } from "./apps/desktop/src/main/services/cua/live/fastCuaLoop";
          export { runSoloLiveCuaGoal } from "./apps/desktop/src/main/services/cua/live/soloLiveCuaLoop";
          export { runHybridCuaGoal } from "./apps/desktop/src/main/services/cua/live/cuaHybridOrchestrator";
          export { executeDirectVoiceTool, VOICE_FAST_SYSTEM_PROMPT, VOICE_FAST_TOOLS, normalizeDirectUrl } from "./apps/desktop/src/main/services/cua/live/voiceFastTools";
          export { resolveSemanticTarget } from "./apps/desktop/src/main/services/cua/live/semanticResolver";
          export { groundVisualPointFast, extractSingleClickTarget } from "./apps/desktop/src/main/services/cua/live/fastVisualGrounder";
        `,
        resolveDir: REPO_ROOT,
        loader: "ts",
      },
      bundle: true,
      write: false,
      platform: "node",
      format: "esm",
      target: "node22",
      external: ["electron"],
      minify: true,
    });

    const cuaStackCode = built.outputFiles[0].text;
    if (cuaStackCode.includes('from"electron"') || cuaStackCode.includes("from 'electron'")) {
      throw new Error("Bundled cua-stack.mjs unexpectedly references 'electron'!");
    }

    fs.writeFileSync(path.join(bundleDir, "cua-stack.mjs"), cuaStackCode, "utf8");
    fs.copyFileSync(HELPER_PATH, path.join(bundleDir, "ade-notch-helper"));
    fs.chmodSync(path.join(bundleDir, "ade-notch-helper"), 0o755);
    fs.copyFileSync(path.join(HERE, "chaos-web-server.mjs"), path.join(bundleDir, "chaos-web-server.mjs"));
    fs.copyFileSync(path.join(HERE, "chaos-v3-apps.mjs"), path.join(bundleDir, "chaos-v3-apps.mjs"));
    fs.copyFileSync(path.join(HERE, "chaos-scenarios.mjs"), path.join(bundleDir, "chaos-scenarios.mjs"));
    fs.copyFileSync(path.join(HERE, "chaos-v2-scenarios.mjs"), path.join(bundleDir, "chaos-v2-scenarios.mjs"));
    fs.copyFileSync(path.join(HERE, "chaos-v3-scenarios.mjs"), path.join(bundleDir, "chaos-v3-scenarios.mjs"));
    fs.copyFileSync(path.join(HERE, "chaos-fuzzer.mjs"), path.join(bundleDir, "chaos-fuzzer.mjs"));
    fs.copyFileSync(path.join(HERE, "remote-runner.mjs"), path.join(bundleDir, "remote-runner.mjs"));
    fs.copyFileSync(path.join(HERE, "bench-vision-helper.swift"), path.join(bundleDir, "bench-vision-helper.swift"));

    if (dryRun) {
      for (const f of ["cua-stack.mjs", "chaos-web-server.mjs", "chaos-v3-apps.mjs", "chaos-scenarios.mjs", "chaos-v2-scenarios.mjs", "chaos-v3-scenarios.mjs", "chaos-fuzzer.mjs", "remote-runner.mjs"]) {
        execFileSync(process.execPath, ["--check", path.join(bundleDir, f)], { stdio: "inherit" });
      }
      if (process.platform === "darwin") {
        execFileSync("/usr/bin/swiftc", ["-typecheck", path.join(bundleDir, "bench-vision-helper.swift")], { stdio: "inherit" });
      }
    }

    execFileSync("/usr/bin/tar", ["-czf", tarPath, "-C", bundleDir, "."], { stdio: "inherit" });
    const tarBytes = fs.readFileSync(tarPath);
    log(`Packed bench tarball in ${Date.now() - t0}ms: cua-stack=${(cuaStackCode.length / 1024).toFixed(0)}KB, tar.gz=${(tarBytes.length / 1024).toFixed(0)}KB`);
    return { tarBytes, cuaStackBytes: cuaStackCode.length };
  } finally {
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }
}

function createNomacClient(apiKey) {
  async function call(method, apiPath, body, idempotencyKey, timeoutMs = 70_000) {
    const res = await fetch(`${NOMAC_API}${apiPath}`, {
      method,
      headers: {
        authorization: `Bearer ${apiKey}`,
        accept: "application/json",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text.slice(0, 400) };
    }
    return { status: res.status, body: parsed };
  }

  let jobCounter = 0;
  async function runJob(sessionId, label, script, { timeoutSeconds = 300, env, quiet = false } = {}) {
    jobCounter += 1;
    const t0 = Date.now();
    if (!quiet) log(`JOB [${jobCounter}] ${label}...`);
    const payload = {
      argv: ["/bin/bash", "-lc", script],
      timeout_seconds: timeoutSeconds,
      ...(env && Object.keys(env).length > 0 ? { env } : {}),
    };
    let res = await call(
      "POST",
      `/mac/sessions/${encodeURIComponent(sessionId)}/jobs?wait=50`,
      payload,
      `cua-bench-${sessionId}-${jobCounter}`,
      70_000,
    );
    let job = res.body?.job ?? res.body;
    const deadline = Date.now() + (timeoutSeconds + 90) * 1000;
    while (res.status < 300 && typeof job?.exit_code !== "number" && typeof job?.id === "string" && Date.now() < deadline) {
      res = await call(
        "GET",
        `/mac/sessions/${encodeURIComponent(sessionId)}/jobs/${encodeURIComponent(job.id)}?wait=40`,
        undefined,
        undefined,
        60_000,
      );
      job = res.body?.job ?? res.body;
    }
    if (!quiet) {
      log(`JOB [${jobCounter}] ${label} done in ${((Date.now() - t0) / 1000).toFixed(1)}s (HTTP ${res.status}, exit=${job?.exit_code ?? "none"})`);
    }
    return {
      status: res.status,
      exitCode: job?.exit_code ?? null,
      stdout: String(job?.stdout ?? ""),
      stderr: String(job?.stderr ?? ""),
      raw: res.status >= 300 ? res.body : undefined,
    };
  }

  async function uploadBufferChunked(sessionId, buf, remoteFile) {
    const b64 = buf.toString("base64");
    // Stay well below NoMac's 64 KiB job payload limit (adaptive halving if 413 ever occurs).
    const chunkSize = 24_000;
    const partsDir = "/tmp/cua-bench-parts";
    const mk = await runJob(sessionId, "prepare upload dir", `rm -rf '${partsDir}' && mkdir -p '${partsDir}'`, {
      timeoutSeconds: 30,
      quiet: true,
    });
    if (mk.exitCode !== 0) throw new Error(`prepare upload dir failed: ${mk.stderr}`);

    const chunks = [];
    for (let offset = 0, index = 0; offset < b64.length; offset += chunkSize, index += 1) {
      chunks.push({ index, data: b64.slice(offset, offset + chunkSize) });
    }
    log(`Uploading ${(buf.length / 1024).toFixed(0)}KB tarball in ${chunks.length} parallel chunks (${(chunkSize / 1024).toFixed(0)}KB b64 each)...`);

    const uploadOne = async (partName, data) => {
      const r = await runJob(sessionId, `upload ${partName}`, `printf %s '${data}' > '${partsDir}/${partName}'`, {
        timeoutSeconds: 60,
        quiet: true,
      });
      if (r.status === 413 && data.length > 4_000) {
        const mid = Math.floor(data.length / 2);
        await uploadOne(`${partName}a`, data.slice(0, mid));
        await uploadOne(`${partName}b`, data.slice(mid));
        return;
      }
      if (r.status >= 300 || r.exitCode !== 0) {
        throw new Error(`Upload ${partName} failed (HTTP ${r.status}, exit=${r.exitCode}): ${r.stderr}`);
      }
    };

    const concurrency = 4;
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, chunks.length) }, async () => {
      while (cursor < chunks.length) {
        const item = chunks[cursor++];
        const partName = `p${String(item.index).padStart(5, "0")}`;
        await uploadOne(partName, item.data);
      }
    });
    await Promise.all(workers);

    const assemble = await runJob(
      sessionId,
      "assemble tarball",
      `cat '${partsDir}'/p* | base64 -D > '${remoteFile}' && rm -rf '${partsDir}' && ls -lh '${remoteFile}'`,
      { timeoutSeconds: 60 },
    );
    if (assemble.exitCode !== 0) throw new Error(`Assemble tarball failed: ${assemble.stderr}`);
  }

  async function downloadFileChunked(sessionId, remotePath) {
    const prep = await runJob(
      sessionId,
      "compress remote scorecard",
      `gzip -c '${remotePath}' | base64 | tr -d '\\n' > /tmp/cua-bench-dl.b64 && wc -c < /tmp/cua-bench-dl.b64`,
      { timeoutSeconds: 30, quiet: true },
    );
    if (prep.exitCode !== 0) throw new Error(`Failed reading ${remotePath}: ${prep.stderr}`);
    const totalLen = Number(prep.stdout.trim());
    const sliceLen = 28_000;
    const pieces = [];
    for (let pos = 0; pos < totalLen; pos += sliceLen) {
      const r = await runJob(
        sessionId,
        `download slice ${pos}`,
        `dd if=/tmp/cua-bench-dl.b64 bs=1 skip=${pos} count=${sliceLen} 2>/dev/null`,
        { timeoutSeconds: 30, quiet: true },
      );
      if (r.exitCode !== 0) throw new Error(`Download slice at ${pos} failed: ${r.stderr}`);
      pieces.push(r.stdout);
    }
    return gunzipSync(Buffer.from(pieces.join(""), "base64")).toString("utf8");
  }

  return { call, runJob, uploadBufferChunked, downloadFileChunked };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const selected = selectScenarios(opts);

  if (opts.list) {
    const allCats = [...SCENARIO_CATEGORIES, ...V2_CATEGORIES, ...V3_CATEGORIES, "fuzz"];
    console.log(`DAEX NoMac CUA Chaos Bench (suite=${opts.suite}, fuzz=${opts.fuzz}) — ${selected.length} scenarios:\n`);
    for (const cat of allCats) {
      const items = selected.filter((s) => s.category === cat);
      if (!items.length) continue;
      console.log(`## ${cat} (${items.length})`);
      for (const s of items) {
        console.log(`  - ${s.id}${s.smoke ? " [smoke]" : ""} (${s.kind}): ${s.title}`);
      }
      console.log("");
    }
    return;
  }

  if (selected.length === 0) {
    console.error("No scenarios matched the given --category / --filter / --smoke flags.");
    process.exit(1);
  }

  const { tarBytes } = await packBenchTarball(opts.dryRun);

  if (opts.dryRun) {
    console.log(`\nDRY-RUN OK! Selected ${selected.length} scenario(s), tarball=${(tarBytes.length / 1024).toFixed(0)}KB (~${Math.ceil((tarBytes.length * 4) / 3 / 24_000)} upload chunks).`);
    console.log("Ready-to-run commands:");
    console.log('  # 4-scenario smoke check (~2 min):');
    console.log('  "$DAEX_CLI_PATH" secrets exec --raw --timeout 15m --env nomac_key --env GEMINI_API_KEY -- node scripts/cua-bench/nomac-chaos-bench.mjs --smoke');
    console.log(`  # Full ${CHAOS_SCENARIOS.length}-scenario chaos bench (~15-20 min):`);
    console.log('  "$DAEX_CLI_PATH" secrets exec --raw --timeout 35m --env nomac_key --env GEMINI_API_KEY -- node scripts/cua-bench/nomac-chaos-bench.mjs');
    return;
  }

  const nomacKey = (process.env.nomac_key || process.env.NOMAC_API_KEY || "").trim();
  const geminiKey = (process.env.GEMINI_API_KEY || "").trim();
  if (!nomacKey) {
    console.error("ERROR: nomac_key / NOMAC_API_KEY missing in env. Wrap with `daex secrets exec --raw --env nomac_key --env GEMINI_API_KEY -- ...`.");
    process.exit(1);
  }
  if (!geminiKey) {
    console.error("ERROR: GEMINI_API_KEY missing in env.");
    process.exit(1);
  }

  const nomac = createNomacClient(nomacKey);
  let sessionId = null;
  let stopPromise = null;

  const stopSession = async (why) => {
    if (!sessionId) return;
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      log(`STOPPING ephemeral NoMac session ${sessionId} (${why})...`);
      for (let attempt = 1; attempt <= 5; attempt++) {
        const res = await nomac.call("DELETE", `/mac/sessions/${encodeURIComponent(sessionId)}?confirm=true`).catch(() => ({ status: 0 }));
        if (res.status < 300 || res.status === 404 || res.status === 410) break;
        await new Promise((r) => setTimeout(r, 2_000));
      }
      for (let i = 0; i < 30; i++) {
        const res = await nomac.call("GET", `/mac/sessions/${encodeURIComponent(sessionId)}`).catch(() => ({ status: 0, body: null }));
        const state = res.body?.session?.state;
        const live = ["queued", "provisioning", "starting", "ready", "stopping"].includes(state);
        if (res.status === 404 || res.status === 410 || (res.status === 200 && !live)) {
          log(`VERIFIED STOPPED: session=${sessionId} state=${state ?? "gone"} cost=${JSON.stringify(res.body?.session?.cost ?? null)}`);
          return;
        }
        await new Promise((r) => setTimeout(r, 3_000));
      }
      log(`WARNING: session ${sessionId} did not confirm stopped within 90s — inspect nomac.app!`);
    })();
    return stopPromise;
  };

  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(sig, () => {
      void stopSession(sig).finally(() => process.exit(130));
    });
  }

  const bootStart = Date.now();
  log(`Starting ephemeral NoMac Cloud Mac (access.drive="none", max=${opts.maxDuration}s, scenarios=${selected.length})...`);
  const created = await nomac.call(
    "POST",
    "/mac/sessions",
    {
      access: { drive: "none" },
      queue_seconds: 300,
      limits: {
        max_duration_seconds: opts.maxDuration,
        idle_timeout_seconds: Math.min(opts.maxDuration, 1800),
        spend_cap_microunits: String(Math.ceil(opts.maxDuration / 60) * 15_000),
      },
    },
    `cua-chaos-bench-${Date.now()}`,
  );

  sessionId = created.body?.session?.id ?? null;
  if (created.status >= 300 || !sessionId) {
    throw new Error(`NoMac start failed (HTTP ${created.status}): ${JSON.stringify(created.body)}`);
  }
  log(`Session ${sessionId} created (state=${created.body.session.state})`);

  try {
    let sess = created.body.session;
    while (sess?.state !== "ready") {
      if (!["queued", "provisioning", "starting"].includes(sess?.state)) {
        throw new Error(`NoMac session failed to start: state=${sess?.state} code=${sess?.failure_code ?? "none"}`);
      }
      if (Date.now() - bootStart > 6 * 60_000) {
        throw new Error("Timed out waiting 6m for NoMac Cloud Mac to become ready");
      }
      const poll = await nomac.call("GET", `/mac/sessions/${encodeURIComponent(sessionId)}?wait=25`, undefined, undefined, 40_000);
      sess = poll.body?.session;
    }
    log(`Cloud Mac ready in ${((Date.now() - bootStart) / 1000).toFixed(1)}s!`);

    await nomac.uploadBufferChunked(sessionId, tarBytes, "/tmp/cua-bench.tar.gz");

    const bootstrap = await nomac.runJob(
      sessionId,
      "extract + compile Swift Vision helper + verify helper",
      String.raw`
set -euo pipefail
rm -rf /tmp/cua-bench && mkdir -p /tmp/cua-bench
tar -xzf /tmp/cua-bench.tar.gz -C /tmp/cua-bench
rm -f /tmp/cua-bench.tar.gz
chmod 755 /tmp/cua-bench/ade-notch-helper
swiftc -O /tmp/cua-bench/bench-vision-helper.swift -o /tmp/cua-bench/bench-vision-helper
printf '{"id":"p0","op":"ping"}\n' | /tmp/cua-bench/bench-vision-helper
echo "BOOTSTRAP_OK"
`,
      { timeoutSeconds: 180 },
    );
    if (bootstrap.exitCode !== 0) {
      throw new Error(`Remote bootstrap failed:\n${bootstrap.stdout}\n${bootstrap.stderr}`);
    }

    const jobTimeout = Math.min(opts.maxDuration - 60, Math.max(300, selected.length * 80));
    const benchRun = await nomac.runJob(
      sessionId,
      `run ${selected.length} chaos scenarios`,
      "node /tmp/cua-bench/remote-runner.mjs",
      {
        timeoutSeconds: jobTimeout,
        env: {
          GEMINI_API_KEY: geminiKey,
          CUA_BENCH_SUITE: opts.suite,
          CUA_BENCH_FUZZ: String(opts.fuzz),
          CUA_BENCH_SEED: String(opts.seed),
          CUA_BENCH_FILTER: opts.filter,
          CUA_BENCH_CATEGORY: opts.category,
          CUA_BENCH_SMOKE: opts.smoke ? "1" : "0",
          CUA_BENCH_PROFILE: opts.model,
          CUA_BENCH_TIMEOUT_MS: String(opts.scenarioTimeoutMs),
        },
      },
    );
    if (benchRun.stdout) process.stderr.write(`${benchRun.stdout.replace(/^/gm, "  | ")}\n`);
    if (benchRun.stderr) process.stderr.write(`${benchRun.stderr.replace(/^/gm, "  ! ")}\n`);
    if (benchRun.exitCode !== 0) {
      throw new Error(`Remote benchmark exited with code ${benchRun.exitCode}`);
    }

    const scorecardJson = await nomac.downloadFileChunked(sessionId, "/tmp/cua-bench/scorecard.json");
    const scorecardMd = await nomac.downloadFileChunked(sessionId, "/tmp/cua-bench/scorecard.md");

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const outDir = opts.outDir || path.join("/Volumes/Dev/scratch/cua-bench-runs", stamp);
    fs.mkdirSync(outDir, { recursive: true });
    const jsonPath = path.join(outDir, "scorecard.json");
    const mdPath = path.join(outDir, "scorecard.md");
    fs.writeFileSync(jsonPath, scorecardJson, "utf8");
    fs.writeFileSync(mdPath, scorecardMd, "utf8");

    console.log(scorecardMd);
    console.log(`Saved JSON scorecard: ${jsonPath}`);
    console.log(`Saved Markdown scorecard: ${mdPath}`);
  } finally {
    await stopSession("bench complete");
  }
}

main().catch((err) => {
  console.error("BENCH FATAL:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
