/**
 * Shared cross-platform DAEX CLI client, HTTP helper, latency statistics,
 * and Markdown report formatting for `scripts/cua-eval/`.
 *
 * Pure Node 24 ESM — zero external dependencies.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..", "..");
export const DEFAULT_LOCAL_CLI_CJS = path.join(REPO_ROOT, "apps", "ade-cli", "dist", "cli.cjs");

const INHERITED_SESSION_ENV_KEYS = [
  "ADE_SOCKET_PATH",
  "DAEX_SOCKET_PATH",
  "ADE_LANE_ID",
  "DAEX_LANE_ID",
  "ADE_CHAT_SESSION_ID",
  "DAEX_CHAT_SESSION_ID",
  "ADE_PARENT_CHAT_SESSION_ID",
  "DAEX_PARENT_CHAT_SESSION_ID",
  "ADE_CHAT_SCOPE",
  "DAEX_CHAT_SCOPE",
  "ADE_CALLER_ROOT",
  "DAEX_CALLER_ROOT",
  "ADE_PROJECT_ROOT",
  "DAEX_PROJECT_ROOT",
  "ADE_WORKSPACE_ROOT",
  "DAEX_WORKSPACE_ROOT",
];

/**
 * Resolves how to spawn the DAEX CLI cleanly across macOS, Windows, and Linux.
 * Prefers `--cli`, then the repo's built `apps/ade-cli/dist/cli.cjs` (which
 * executes directly under `process.execPath` with zero Windows `.cmd` quoting
 * hazards), then `DAEX_CLI_PATH`, then `daex` on PATH.
 */
export function resolveCliSpec(explicitCli = "") {
  const candidate = explicitCli?.trim()
    || (fs.existsSync(DEFAULT_LOCAL_CLI_CJS) ? DEFAULT_LOCAL_CLI_CJS : "")
    || process.env.DAEX_CLI_PATH?.trim()
    || "daex";

  const lower = candidate.toLowerCase();
  if (lower.endsWith(".cjs") || lower.endsWith(".mjs") || lower.endsWith(".js")) {
    const resolved = path.resolve(candidate);
    return { command: process.execPath, prefixArgs: [resolved], label: resolved, isNodeScript: true };
  }
  const resolvedCmd = /[\\/]/.test(candidate) ? path.resolve(candidate) : candidate;
  if (process.platform === "win32" && (lower.endsWith(".cmd") || lower.endsWith(".bat"))) {
    return { command: resolvedCmd, prefixArgs: [], label: resolvedCmd, isNodeScript: false, shell: true };
  }
  return { command: resolvedCmd, prefixArgs: [], label: resolvedCmd, isNodeScript: false };
}

/**
 * Builds child process env for CLI calls.
 * When targeting an explicit `--socket`, scrubs inherited parent agent session
 * env vars unless the caller explicitly provided `--lane` / `--chat-session`
 * or `--preserve-env`, so isolated desktop evaluations never leak the caller's
 * own chat/lane identifiers into the isolated target.
 */
export function buildCliEnv(options = {}) {
  const env = { ...process.env };
  const explicitSocket = Boolean(options.socketPath?.trim());
  if (explicitSocket && !options.preserveEnv) {
    for (const key of INHERITED_SESSION_ENV_KEYS) {
      delete env[key];
    }
  }
  if (options.adeHome?.trim()) {
    env.ADE_HOME = options.adeHome.trim();
  }
  if (options.projectRoot?.trim()) {
    env.ADE_PROJECT_ROOT = options.projectRoot.trim();
    env.DAEX_PROJECT_ROOT = options.projectRoot.trim();
  }
  if (options.laneId?.trim()) {
    env.ADE_LANE_ID = options.laneId.trim();
    env.DAEX_LANE_ID = options.laneId.trim();
  }
  if (options.chatSessionId?.trim()) {
    env.ADE_CHAT_SESSION_ID = options.chatSessionId.trim();
    env.DAEX_CHAT_SESSION_ID = options.chatSessionId.trim();
  }
  return env;
}

export function isRecord(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

/** Unwraps standard DAEX CLI JSON envelopes (`{ result: ... }`, `{ ok, ... }`). */
export function unwrapEnvelope(parsed) {
  if (!isRecord(parsed)) return parsed;
  if ("result" in parsed && isRecord(parsed.result)) return parsed.result;
  if ("data" in parsed && isRecord(parsed.data)) return parsed.data;
  return parsed;
}

export function extractErrorMessage(reply) {
  const candidates = [
    reply?.json?.error?.message,
    typeof reply?.json?.error === "string" ? reply.json.error : null,
    reply?.json?.message,
    reply?.json?.result?.error,
    reply?.json?.result?.reason,
    reply?.stderr,
    reply?.stdout,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c.trim();
  }
  return "";
}

/** Parses JSON from stdout, tolerating leading non-JSON diagnostic lines. */
export function parseCliJson(stdout) {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const arrStart = trimmed.indexOf("[");
    const idx = start >= 0 && arrStart >= 0 ? Math.min(start, arrStart) : Math.max(start, arrStart);
    if (idx > 0) {
      try {
        return JSON.parse(trimmed.slice(idx));
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * Executes one `daex` CLI command with `--json` and measures exact wall-clock
 * duration via `performance.now()`. Never throws on non-zero exit code.
 */
export function runDaex(options, args, { timeoutMs = 45_000, jsonFlag = true, stdinText = null } = {}) {
  const spec = options.cliSpec ?? resolveCliSpec(options.cli);
  const fullArgs = [...spec.prefixArgs];
  if (options.socketPath?.trim()) {
    fullArgs.push("--socket", options.socketPath.trim());
  }
  if (options.projectRoot?.trim()) {
    fullArgs.push("--project-root", options.projectRoot.trim());
  }
  fullArgs.push(...args);
  if (jsonFlag && !args.includes("--json") && !args.includes("--text")) {
    fullArgs.push("--json");
  }
  const env = buildCliEnv(options);
  const startedAt = performance.now();

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    const child = spawn(spec.command, fullArgs, {
      cwd: options.cwd ?? REPO_ROOT,
      env,
      shell: spec.shell === true,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });

    const finish = (code, signal = null, spawnError = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;
      const json = parseCliJson(stdout);
      const unwrapped = unwrapEnvelope(json);
      const errText = spawnError
        ? `${stderr}${stderr ? "\n" : ""}${spawnError.message}`
        : timedOut
          ? `${stderr}${stderr ? "\n" : ""}Command timed out after ${timeoutMs}ms`
          : stderr;
      resolve({
        ok: !timedOut && !spawnError && code === 0,
        code: timedOut ? 124 : (code ?? 1),
        signal,
        timedOut,
        durationMs,
        stdout,
        stderr: errText,
        json,
        data: unwrapped,
        args: fullArgs,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {}
      setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
      }, 1500).unref();
    }, timeoutMs);
    timer.unref();

    child.on("error", (err) => finish(1, null, err));
    child.on("close", (code, signal) => finish(code, signal, null));

    if (stdinText != null) {
      child.stdin.write(stdinText);
    }
    child.stdin.end();
  });
}

/**
 * Reliable loopback HTTP JSON helper using `Connection: close` so keep-alive
 * sockets never stall teardown or Windows/macOS loopback polling.
 */
export function httpJson(urlString, { method = "GET", body = null, timeoutMs = 10_000 } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const payload = body == null ? null : Buffer.from(JSON.stringify(body), "utf8");
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port || 80,
        path: `${url.pathname}${url.search}`,
        method,
        agent: false,
        headers: {
          Connection: "close",
          Accept: "application/json",
          ...(payload
            ? {
                "Content-Type": "application/json",
                "Content-Length": String(payload.length),
              }
            : {}),
        },
      },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { raw += chunk; });
        res.on("end", () => {
          let json = null;
          try { json = raw ? JSON.parse(raw) : null; } catch { json = null; }
          if ((res.statusCode ?? 500) >= 400) {
            reject(new Error(`HTTP ${res.statusCode} ${method} ${urlString}: ${raw.slice(0, 200)}`));
            return;
          }
          resolve({ status: res.statusCode ?? 200, json, raw });
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`HTTP timeout after ${timeoutMs}ms for ${method} ${urlString}`));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** Polls a predicate until truthy or deadline expires (event/ledger polling). */
export async function pollUntil(fn, { timeoutMs = 10_000, intervalMs = 50, label = "condition" } = {}) {
  const deadline = performance.now() + timeoutMs;
  let lastError = null;
  while (performance.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  const suffix = lastError ? ` (last error: ${lastError.message})` : "";
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms${suffix}`);
}

export function round2(n) {
  return Math.round(n * 100) / 100;
}

/** Computes median, p95, min, max, mean for numeric latency samples (in ms). */
export function computeLatencyStats(samples) {
  const clean = samples.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  if (!clean.length) {
    return { count: 0, minMs: null, medianMs: null, p95Ms: null, maxMs: null, meanMs: null };
  }
  const percentile = (p) => {
    if (clean.length === 1) return clean[0];
    const idx = (clean.length - 1) * p;
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    if (lo === hi) return clean[lo];
    return clean[lo] + (clean[hi] - clean[lo]) * (idx - lo);
  };
  const sum = clean.reduce((acc, v) => acc + v, 0);
  return {
    count: clean.length,
    minMs: round2(clean[0]),
    medianMs: round2(percentile(0.5)),
    p95Ms: round2(percentile(0.95)),
    maxMs: round2(clean[clean.length - 1]),
    meanMs: round2(sum / clean.length),
  };
}

export function markdownTable(headers, rows) {
  const escape = (cell) => String(cell ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
  const headerLine = `| ${headers.map(escape).join(" | ")} |`;
  const sepLine = `| ${headers.map(() => "---").join(" | ")} |`;
  const bodyLines = rows.map((row) => `| ${row.map(escape).join(" | ")} |`);
  return [headerLine, sepLine, ...bodyLines].join("\n");
}

export function formatMs(value) {
  return typeof value === "number" && Number.isFinite(value) ? `${value.toFixed(1)} ms` : "—";
}
