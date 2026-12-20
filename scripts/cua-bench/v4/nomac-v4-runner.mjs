#!/usr/bin/env node
// Chaos Engine v4 NoMac Cloud Mac Orchestrator:
// - Enforces native binary freshness gate (refuses stale `ade-notch-helper`!)
// - Packs real `LiveControlSession` + `createScreenControlService` + `runHybridCuaGoal` +
//   `CanaryChat.swift` + `os-chaos-monkey` + `receiver-oracle` + `human-chaos-sim` +
//   16 persistent multi-turn Chaos v4 sessions + procedural 4-axis fuzzer
// - Runs on EPHEMERAL NoMac Cloud Mac (`access.drive = "none"`), ALWAYS terminates in `finally`!
// - Pulls back honest `release-scorecard.json` + `release-scorecard.md` (strict first-attempt pass rate, 0 hidden reruns).
//
// Usage:
//   node scripts/cua-bench/v4/nomac-v4-runner.mjs --list
//   node scripts/cua-bench/v4/nomac-v4-runner.mjs --dry-run
//   "$DAEX_CLI_PATH" secrets exec --raw --timeout 35m --env nomac_key --env GEMINI_API_KEY -- \
//     node scripts/cua-bench/v4/nomac-v4-runner.mjs [--shard 1/3] [--fuzz 2] [--filter regex] [--out dir]

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { CHAOS_V4_SESSIONS, generateProceduralSession, V4_CATEGORIES } from "./chaos-v4-sessions.mjs";

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const BENCH_DIR = path.resolve(HERE, "..");
const REPO_ROOT = path.resolve(HERE, "../../..");
const HELPER_PATH = path.join(REPO_ROOT, "apps/desktop/resources/native/ade-notch-helper");
const NOTCH_SRC_DIR = path.join(REPO_ROOT, "apps/desktop/native/ADENotchHelper/Sources");
const NOMAC_API = "https://nomac.app/api/v1";

const log = (msg) => console.error(`[nomac-v4 ${new Date().toISOString()}] ${msg}`);

function parseArgs(argv) {
  const out = {
    list: false,
    dryRun: false,
    filter: "",
    category: "",
    fuzz: 0,
    seed: 20261217,
    shard: "",
    strategy: "motor-only",
    maxDuration: 1800,
    timeoutMs: 95_000,
    outDir: "",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--list") out.list = true;
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--filter" && argv[i + 1]) out.filter = argv[++i];
    else if (a === "--category" && argv[i + 1]) out.category = argv[++i];
    else if (a === "--fuzz" && argv[i + 1]) out.fuzz = Math.max(0, Math.min(30, Number(argv[++i]) || 0));
    else if (a === "--seed" && argv[i + 1]) out.seed = Number(argv[++i]) || 20261217;
    else if (a === "--shard" && argv[i + 1]) out.shard = argv[++i];
    else if (a === "--strategy" && argv[i + 1]) out.strategy = argv[++i];
    else if (a === "--max-duration" && argv[i + 1]) out.maxDuration = Math.max(300, Math.min(3600, Number(argv[++i]) || 1800));
    else if (a === "--timeout" && argv[i + 1]) out.timeoutMs = Math.max(20_000, Number(argv[++i]) || 95_000);
    else if (a === "--out" && argv[i + 1]) out.outDir = argv[++i];
  }
  return out;
}

function assertFreshNativeHelper() {
  if (!fs.existsSync(HELPER_PATH)) {
    throw new Error(`Missing compiled helper at ${HELPER_PATH}`);
  }
  const binMtime = fs.statSync(HELPER_PATH).mtimeMs;
  const newer = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith(".swift") && fs.statSync(full).mtimeMs > binMtime + 500) {
        newer.push(path.relative(REPO_ROOT, full));
      }
    }
  };
  if (fs.existsSync(NOTCH_SRC_DIR)) walk(NOTCH_SRC_DIR);
  if (newer.length > 0) {
    throw new Error(
      `PROVENANCE BLOCKED: ade-notch-helper is STALE! Swift sources newer than binary: ${newer.join(", ")}. Rebuild ade-notch-helper before running Chaos Engine v4!`,
    );
  }
  const sha = createHash("sha256").update(fs.readFileSync(HELPER_PATH)).digest("hex").slice(0, 16);
  log(`Provenance OK: ade-notch-helper fresh (sha256=${sha})`);
  return sha;
}

function selectSessions(opts) {
  let list = [...CHAOS_V4_SESSIONS];
  for (let i = 0; i < opts.fuzz; i++) list.push(generateProceduralSession(opts.seed + i * 7919));
  if (opts.category) {
    const wanted = new Set(opts.category.split(",").map((c) => c.trim().toLowerCase()).filter(Boolean));
    list = list.filter((s) => wanted.has(s.category));
  }
  if (opts.filter) {
    const re = new RegExp(opts.filter, "i");
    list = list.filter((s) => re.test(s.id) || re.test(s.title) || re.test(s.category));
  }
  if (/^\d+\/\d+$/.test(opts.shard)) {
    const [idx, total] = opts.shard.split("/").map(Number);
    list = list.filter((_, i) => i % total === idx - 1);
  }
  return list;
}

async function packV4Tarball(dryRun) {
  const helperSha = assertFreshNativeHelper();
  const esbuild = require(path.join(REPO_ROOT, "apps/desktop/node_modules/esbuild/lib/main.js"));
  const stageRoot = path.join("/Volumes/Dev/scratch", `cua-v4-stage-${process.pid}-${Date.now()}`);
  const bundleDir = path.join(stageRoot, "pkg");
  const tarPath = path.join(stageRoot, "cua-v4.tar.gz");
  fs.mkdirSync(path.join(bundleDir, "canary-app"), { recursive: true });

  try {
    const t0 = Date.now();
    const built = await esbuild.build({
      stdin: {
        contents: `
          export { createScreenControlService, invalidateActiveScreenControlForChat } from "./apps/desktop/src/main/services/cua/screenControl/screenControlService";
          export { LiveControlSession, classifyUserUtterance } from "./apps/desktop/src/main/services/cua/live/liveControlSession";
          export { runFastCuaGoal, formatWindowsSummary, formatBrowserTabsSummary, verifyBatchPostConditions } from "./apps/desktop/src/main/services/cua/live/fastCuaLoop";
          export { runSoloLiveCuaGoal } from "./apps/desktop/src/main/services/cua/live/soloLiveCuaLoop";
          export { runHybridCuaGoal } from "./apps/desktop/src/main/services/cua/live/cuaHybridOrchestrator";
          export { executeDirectVoiceTool, VOICE_FAST_SYSTEM_PROMPT, VOICE_FAST_TOOLS } from "./apps/desktop/src/main/services/cua/live/voiceFastTools";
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
    fs.writeFileSync(path.join(bundleDir, "cua-stack.mjs"), cuaStackCode, "utf8");
    fs.copyFileSync(HELPER_PATH, path.join(bundleDir, "ade-notch-helper"));
    fs.chmodSync(path.join(bundleDir, "ade-notch-helper"), 0o755);

    for (const f of ["chaos-web-server.mjs", "chaos-v3-apps.mjs", "bench-vision-helper.swift"]) {
      fs.copyFileSync(path.join(BENCH_DIR, f), path.join(bundleDir, f));
    }
    for (const f of [
      "receiver-oracle.mjs",
      "os-chaos-monkey.mjs",
      "human-chaos-sim.mjs",
      "chaos-v4-sessions.mjs",
      "session-invariants.mjs",
      "release-scorecard.mjs",
      "remote-v4-runner.mjs",
    ]) {
      fs.copyFileSync(path.join(HERE, f), path.join(bundleDir, f));
    }
    for (const f of ["CanaryChat.swift", "build-canary-app.mjs"]) {
      fs.copyFileSync(path.join(HERE, "canary-app", f), path.join(bundleDir, "canary-app", f));
    }

    if (dryRun) {
      for (const f of ["cua-stack.mjs", "remote-v4-runner.mjs", "chaos-v4-sessions.mjs", "os-chaos-monkey.mjs", "receiver-oracle.mjs", "session-invariants.mjs", "release-scorecard.mjs"]) {
        execFileSync(process.execPath, ["--check", path.join(bundleDir, f)], { stdio: "inherit" });
      }
    }

    execFileSync("/usr/bin/tar", ["-czf", tarPath, "-C", bundleDir, "."], { stdio: "inherit" });
    const tarBytes = fs.readFileSync(tarPath);
    log(`Packed Chaos v4 tarball in ${Date.now() - t0}ms: tar.gz=${(tarBytes.length / 1024).toFixed(0)}KB, helperSha=${helperSha}`);
    return { tarBytes, helperSha };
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
    try { parsed = JSON.parse(text); } catch { parsed = { raw: text.slice(0, 400) }; }
    return { status: res.status, body: parsed };
  }

  let jobCounter = 0;
  async function runJob(sessionId, label, script, { timeoutSeconds = 300, env, quiet = false } = {}) {
    jobCounter += 1;
    const t0 = Date.now();
    if (!quiet) log(`JOB [${jobCounter}] ${label}...`);
    let res = await call(
      "POST",
      `/mac/sessions/${encodeURIComponent(sessionId)}/jobs?wait=50`,
      { argv: ["/bin/bash", "-lc", script], timeout_seconds: timeoutSeconds, ...(env ? { env } : {}) },
      `cua-v4-${sessionId}-${jobCounter}`,
      70_000,
    );
    let job = res.body?.job ?? res.body;
    const deadline = Date.now() + (timeoutSeconds + 90) * 1000;
    while (res.status < 300 && typeof job?.exit_code !== "number" && typeof job?.id === "string" && Date.now() < deadline) {
      res = await call("GET", `/mac/sessions/${encodeURIComponent(sessionId)}/jobs/${encodeURIComponent(job.id)}?wait=40`, undefined, undefined, 60_000);
      job = res.body?.job ?? res.body;
    }
    if (!quiet) log(`JOB [${jobCounter}] ${label} done in ${((Date.now() - t0) / 1000).toFixed(1)}s (exit=${job?.exit_code ?? "none"})`);
    return { status: res.status, exitCode: job?.exit_code ?? null, stdout: String(job?.stdout ?? ""), stderr: String(job?.stderr ?? "") };
  }

  async function uploadBufferChunked(sessionId, buf, remoteFile) {
    const b64 = buf.toString("base64");
    const chunkSize = 24_000;
    const partsDir = "/tmp/cua-v4-parts";
    await runJob(sessionId, "prep upload", `rm -rf '${partsDir}' && mkdir -p '${partsDir}'`, { timeoutSeconds: 30, quiet: true });
    const chunks = [];
    for (let o = 0, i = 0; o < b64.length; o += chunkSize, i++) chunks.push({ i, data: b64.slice(o, o + chunkSize) });
    log(`Uploading ${(buf.length / 1024).toFixed(0)}KB tarball in ${chunks.length} chunks...`);
    let cursor = 0;
    const uploadOne = async (name, data) => {
      const r = await runJob(sessionId, `up ${name}`, `printf %s '${data}' > '${partsDir}/${name}'`, { timeoutSeconds: 60, quiet: true });
      if (r.status === 413 && data.length > 4_000) {
        const m = Math.floor(data.length / 2);
        await uploadOne(`${name}a`, data.slice(0, m));
        await uploadOne(`${name}b`, data.slice(m));
        return;
      }
      if (r.status >= 300 || r.exitCode !== 0) throw new Error(`Upload ${name} failed: ${r.stderr}`);
    };
    await Promise.all(
      Array.from({ length: Math.min(4, chunks.length) }, async () => {
        while (cursor < chunks.length) {
          const item = chunks[cursor++];
          await uploadOne(`p${String(item.i).padStart(5, "0")}`, item.data);
        }
      }),
    );
    const assem = await runJob(sessionId, "assemble tarball", `cat '${partsDir}'/p* | base64 -D > '${remoteFile}' && rm -rf '${partsDir}'`, { timeoutSeconds: 60 });
    if (assem.exitCode !== 0) throw new Error(`Assemble failed: ${assem.stderr}`);
  }

  async function downloadFileChunked(sessionId, remotePath) {
    const prep = await runJob(sessionId, "compress artifact", `gzip -c '${remotePath}' | base64 | tr -d '\\n' > /tmp/cua-v4-dl.b64 && wc -c < /tmp/cua-v4-dl.b64`, { timeoutSeconds: 30, quiet: true });
    if (prep.exitCode !== 0) throw new Error(`Missing remote artifact ${remotePath}: ${prep.stderr}`);
    const totalLen = Number(prep.stdout.trim());
    const pieces = [];
    for (let pos = 0; pos < totalLen; pos += 28_000) {
      const r = await runJob(sessionId, `dl ${pos}`, `dd if=/tmp/cua-v4-dl.b64 bs=1 skip=${pos} count=28000 2>/dev/null`, { timeoutSeconds: 30, quiet: true });
      if (r.exitCode !== 0) throw new Error(`Download failed at ${pos}: ${r.stderr}`);
      pieces.push(r.stdout);
    }
    return gunzipSync(Buffer.from(pieces.join(""), "base64")).toString("utf8");
  }

  return { call, runJob, uploadBufferChunked, downloadFileChunked };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const selected = selectSessions(opts);
  if (opts.list) {
    console.log(`Chaos Engine v4 (${selected.length} persistent sessions, categories=${V4_CATEGORIES.length}):\n`);
    for (const s of selected) console.log(`  - ${s.id} [${s.category}]${s.releaseBlocker ? " (BLOCKER)" : ""}: ${s.title}`);
    return;
  }
  if (selected.length === 0) {
    console.error("No Chaos v4 sessions matched filters.");
    process.exit(1);
  }

  const { tarBytes, helperSha } = await packV4Tarball(opts.dryRun);
  if (opts.dryRun) {
    console.log(`DRY-RUN OK! ${selected.length} v4 session(s), helperSha=${helperSha}, tar=${(tarBytes.length / 1024).toFixed(0)}KB`);
    return;
  }

  const nomacKey = (process.env.nomac_key || process.env.NOMAC_API_KEY || "").trim();
  const geminiKey = (process.env.GEMINI_API_KEY || "").trim();
  if (!nomacKey || !geminiKey) throw new Error("Both nomac_key and GEMINI_API_KEY are required.");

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
    })();
    return stopPromise;
  };

  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(sig, () => {
      void stopSession(sig).finally(() => process.exit(130));
    });
  }

  const bootStart = Date.now();
  log(`Starting ephemeral NoMac Cloud Mac for Chaos Engine v4 (${selected.length} sessions, shard=${opts.shard || "all"})...`);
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
    `cua-v4-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
  );
  sessionId = created.body?.session?.id ?? null;
  if (created.status >= 300 || !sessionId) throw new Error(`NoMac start failed: ${JSON.stringify(created.body)}`);

  try {
    let sess = created.body.session;
    while (sess?.state !== "ready") {
      if (!["queued", "provisioning", "starting"].includes(sess?.state)) {
        throw new Error(`NoMac failed to start: state=${sess?.state}`);
      }
      const poll = await nomac.call("GET", `/mac/sessions/${encodeURIComponent(sessionId)}?wait=25`, undefined, undefined, 40_000);
      sess = poll.body?.session;
    }
    log(`Cloud Mac ready in ${((Date.now() - bootStart) / 1000).toFixed(1)}s!`);

    await nomac.uploadBufferChunked(sessionId, tarBytes, "/tmp/cua-v4.tar.gz");
    const bootstrap = await nomac.runJob(
      sessionId,
      "extract + compile bench-vision-helper + CanaryChat.app",
      String.raw`
set -euo pipefail
rm -rf /tmp/cua-v4 && mkdir -p /tmp/cua-v4
tar -xzf /tmp/cua-v4.tar.gz -C /tmp/cua-v4
rm -f /tmp/cua-v4.tar.gz
chmod 755 /tmp/cua-v4/ade-notch-helper
swiftc -O /tmp/cua-v4/bench-vision-helper.swift -o /tmp/cua-v4/bench-vision-helper
node /tmp/cua-v4/canary-app/build-canary-app.mjs --out /tmp/cua-v4/CanaryChat.app
printf '{"id":"p0","op":"ping"}\n' | /tmp/cua-v4/bench-vision-helper
echo "V4_BOOTSTRAP_OK"
`,
      { timeoutSeconds: 180 },
    );
    if (bootstrap.exitCode !== 0) throw new Error(`Remote bootstrap failed:\n${bootstrap.stdout}\n${bootstrap.stderr}`);

    const jobTimeout = Math.min(opts.maxDuration - 60, Math.max(420, selected.length * 160));
    const runRes = await nomac.runJob(sessionId, `run ${selected.length} Chaos v4 sessions`, "node /tmp/cua-v4/remote-v4-runner.mjs", {
      timeoutSeconds: jobTimeout,
      env: {
        GEMINI_API_KEY: geminiKey,
        CUA_V4_FILTER: opts.filter,
        CUA_V4_CATEGORY: opts.category,
        CUA_V4_FUZZ: String(opts.fuzz),
        CUA_V4_SEED: String(opts.seed),
        CUA_V4_SHARD: opts.shard,
        CUA_V4_STRATEGY: opts.strategy,
        CUA_V4_TIMEOUT_MS: String(opts.timeoutMs),
      },
    });
    if (runRes.stdout) process.stderr.write(`${runRes.stdout.replace(/^/gm, "  | ")}\n`);
    if (runRes.stderr) process.stderr.write(`${runRes.stderr.replace(/^/gm, "  ! ")}\n`);

    const scJson = await nomac.downloadFileChunked(sessionId, "/tmp/cua-v4/release-scorecard.json");
    const scMd = await nomac.downloadFileChunked(sessionId, "/tmp/cua-v4/release-scorecard.md");
    const detailsJson = await nomac.downloadFileChunked(sessionId, "/tmp/cua-v4/v4-details.json").catch(() => "[]");

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const outDir = opts.outDir || path.join("/Volumes/Dev/scratch/cua-bench/v4-runs", stamp);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, "release-scorecard.json"), scJson, "utf8");
    fs.writeFileSync(path.join(outDir, "release-scorecard.md"), scMd, "utf8");
    fs.writeFileSync(path.join(outDir, "v4-details.json"), detailsJson, "utf8");
    console.log(scMd);
    console.log(`Saved JSON: ${path.join(outDir, "release-scorecard.json")}`);
  } finally {
    await stopSession("v4 bench complete");
  }
}

main().catch((err) => {
  console.error("NOMAC V4 FATAL:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
