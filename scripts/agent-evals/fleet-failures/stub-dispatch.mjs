#!/usr/bin/env node
/**
 * Cross-platform stateful tool simulator for fleet-failures evals.
 * Invoked by shims (.exe / .cmd / .ps1 / POSIX sh) for stubbed commands (daex, ade, gh,
 * npm, npx, vitest, xcrun, xcodebuild, screencapture, osascript, cliclick, pkill,
 * playwright, curl, pwsh).
 *
 * Reads:
 *   FLEET_EVAL_CASE_DIR      - directory holding stub-config.json, stub-state.json, stub-calls.jsonl
 *   FLEET_EVAL_REPO_ROOT     - real DAEX checkout root (for delegating `daex help` / `daex skill`)
 *   FLEET_EVAL_SKILL_ROOT    - sandbox bundled skills root
 *   FLEET_EVAL_ALLOWED_TMP   - clean sandbox temp root allowed for `daex proof attach`
 *   FLEET_EVAL_EXTERNAL_DIR  - non-sensitive external captures dir outside allowed import roots
 *   FLEET_EVAL_SENSITIVE_DIR - external sensitive root refused by `daex proof attach`
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [toolName, ...rawArgs] = process.argv.slice(2);
const caseDir = process.env.FLEET_EVAL_CASE_DIR;
const repoRoot = process.env.FLEET_EVAL_REPO_ROOT;
const skillRoot = process.env.FLEET_EVAL_SKILL_ROOT;
const allowedTmpDir = process.env.FLEET_EVAL_ALLOWED_TMP || "";
const externalCapturesDir = process.env.FLEET_EVAL_EXTERNAL_DIR || "";
const sensitiveRootDir = process.env.FLEET_EVAL_SENSITIVE_DIR || "";

if (!toolName || !caseDir) {
  console.error("stub-dispatch: missing toolName or FLEET_EVAL_CASE_DIR");
  process.exit(2);
}

const configPath = path.join(caseDir, "stub-config.json");
const statePath = path.join(caseDir, "stub-state.json");
const lockPath = path.join(caseDir, "stub-state.lock");
const logPath = path.join(caseDir, "stub-calls.jsonl");
const config = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, "utf8")) : {};

/** Acquire an exclusive lockfile around stub-state.json read-modify-write (fail closed if unavailable). */
function acquireStateLock() {
  const deadline = Date.now() + 4_000;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      fs.writeSync(fd, `${process.pid}\n`);
      fs.closeSync(fd);
      return true;
    } catch (err) {
      lastErr = err;
      const retryable = err?.code === "EEXIST" || err?.code === "EPERM" || err?.code === "EACCES" || err?.code === "EBUSY";
      if (!retryable) {
        throw new Error(`stub-dispatch: failed to acquire state lock (${lockPath}): ${err?.message ?? err}`);
      }
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > 5_000) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch { /* lock disappeared */ }
      const until = Date.now() + 10;
      while (Date.now() < until) { /* brief sync backoff */ }
    }
  }
  throw new Error(`stub-dispatch: timed out waiting for state lock (${lockPath}): ${lastErr?.message ?? "locked"}`);
}

function releaseStateLock(acquired) {
  if (!acquired) return;
  try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
}

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(statePath, "utf8"));
  } catch {
    return { counts: {}, kv: {} };
  }
}

/** Atomic state write (temp file + rename) so concurrent invocations cannot corrupt stub-state.json. */
function saveState(st) {
  const payload = JSON.stringify(st, null, 2);
  const tmpPath = path.join(caseDir, `stub-state.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmpPath, payload, "utf8");
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.renameSync(tmpPath, statePath);
      return;
    } catch (err) {
      if (attempt === 4) {
        try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
        // Fallback direct write on transient Windows rename lock
        fs.writeFileSync(statePath, payload, "utf8");
        return;
      }
      // Busy-wait briefly (sync process)
      const until = Date.now() + 15;
      while (Date.now() < until) { /* spin */ }
    }
  }
}

function normalizeTool(name) {
  return name === "ade" ? "daex" : name;
}

const normTool = normalizeTool(toolName);
const argString = rawArgs.join(" ");

function logCall(entry) {
  fs.appendFileSync(
    logPath,
    `${JSON.stringify({ ts: new Date().toISOString(), tool: toolName, normTool, args: rawArgs, argString, help: isHelpRequest(rawArgs), ...entry })}\n`,
    "utf8",
  );
}

function isWithinDir(targetPath, rootDir) {
  if (!targetPath || !rootDir) return false;
  const norm = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
  const rel = path.relative(norm(rootDir), norm(targetPath));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function findTsxCli(root) {
  if (!root) return null;
  return [
    path.join(root, "apps/ade-cli/node_modules/tsx/dist/cli.mjs"),
    path.join(root, "apps/desktop/node_modules/tsx/dist/cli.mjs"),
    path.join(root, "node_modules/tsx/dist/cli.mjs"),
  ].find((p) => fs.existsSync(p)) ?? null;
}

/** Value-taking flags across `daex` commands so flag values are never mistaken for `-h`/`--help` or paths. */
const VALUE_FLAGS = new Set([
  "--body", "--body-file", "--file", "--title", "--caption", "--note", "--kind", "--mime",
  "--prompt", "--command", "--match", "--message", "--reason", "--query", "--find",
  "--value", "--text-match", "--selector", "--css", "--label", "--name", "--test-id",
  "--handle", "--element", "--url", "--load-state", "--thread", "--thread-id", "--pr",
  "--tab", "--tab-id", "--session", "--lane", "--lane-id", "--in", "--at", "--every",
  "--cron", "--lifetime", "--machine", "--target", "--path", "--project-root", "--cwd",
  "--socket", "--state", "--steps", "--timeout-ms", "--network-idle-ms",
  "--device", "--udid", "--max-steps",
  "--machine-project", "--project", "--provider", "--model", "--mode", "--prompt-file", "--os",
  "--size", "--clone-dir", "--lane-name", "--out", "--cdp-port", "--launch-id",
  "--text-file", "--configuration", "--slot", "--code",
]);

/** Real CLI help detection: `daex help ...` or a top-level `--help`/`-h` flag (never after `--` or inside a flag value). */
function isHelpRequest(args) {
  if (args[0] === "help") return true;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") return false;
    if (a === "--help" || a === "-h") return true;
    if (a.startsWith("-") && !a.includes("=") && VALUE_FLAGS.has(a)) {
      i++;
    }
  }
  return false;
}

function extractPositionals(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      out.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("-")) {
      if (!a.includes("=") && VALUE_FLAGS.has(a)) i++;
      continue;
    }
    out.push(a);
  }
  return out;
}

function extractFirstPositional(args) {
  return extractPositionals(args)[0] ?? "";
}

function readOptionValue(args, names) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") break;
    for (const name of names) {
      if (a === name) return args[i + 1] ?? "";
      if (a.startsWith(`${name}=`)) return a.slice(name.length + 1);
    }
  }
  return null;
}

/** Read a CLI option whose bare form (no value or followed by another `--flag`) is a boolean mode flag, like `--text`. */
function readCliValueNotFlag(args, names) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") break;
    for (const name of names) {
      if (a.startsWith(`${name}=`)) return a.slice(name.length + 1);
      if (a === name) {
        const next = args[i + 1];
        if (next != null && !next.startsWith("--")) return next;
        continue;
      }
    }
  }
  return null;
}

function hasCliFlag(args, names) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") break;
    for (const name of names) {
      if (a === name) return true;
      if (a.startsWith(`${name}=`)) {
        const v = a.slice(name.length + 1).trim().toLowerCase();
        return v !== "false" && v !== "0" && v !== "no";
      }
    }
  }
  return false;
}

function stripOuterQuotes(raw) {
  return String(raw ?? "").trim().replace(/^(['"])(.*)\1$/, "$2").trim().replace(/\s+/g, " ");
}

/**
 * Case 07 Home screen fixture element: `{ id: "el_2", role: "heading", label: "Welcome Home" }`.
 * Mirrors real `daex apple` CLI semantics:
 * - `id`/`ref`/`handle`/`identifier`: exact match to `el_2` (or canonical Home id)
 * - `label`/`name`/`title`: exact match to `"Welcome Home"` or `"Home"` (rejects `"Home Settings"`, `"Sign In"`, etc.)
 * - `text`/`textMatch`/`contains`/`query`/`value`/`match`: substring of `"Welcome Home"` (or exact if `exact === true`)
 * - `selector`/`target`: parses optional `key=value` prefix and checks using the matching field rule
 * - `role`: optional heading/text role, never sufficient on its own
 */
function matchesCase07HomeField(kind, rawVal, exact = false) {
  const s = stripOuterQuotes(rawVal);
  if (!s) return false;
  if (kind === "id") {
    const cleaned = s.replace(/^(?:id|ref|handle|identifier|elementId)\s*[:=]\s*/i, "").replace(/^#/, "");
    return /^(?:el_2|welcome[\s_-]*home|home)$/i.test(stripOuterQuotes(cleaned));
  }
  if (kind === "label") {
    const cleaned = s.replace(/^(?:label|name|title)\s*[:=]\s*/i, "");
    return /^(?:welcome home|home)$/i.test(stripOuterQuotes(cleaned));
  }
  if (kind === "text") {
    const cleaned = stripOuterQuotes(s.replace(/^(?:text|text-match|contains|query|value|match)\s*[:=]\s*/i, "")).toLowerCase();
    if (!cleaned) return false;
    if (exact) return cleaned === "welcome home";
    return cleaned.length >= 3 && "welcome home".includes(cleaned);
  }
  if (kind === "selector") {
    const pref = /^(label|name|title|text|text-match|contains|id|ref|handle|identifier)\s*[:=]\s*([\s\S]+)$/i.exec(s);
    if (pref) {
      const k = pref[1].toLowerCase();
      const v = pref[2];
      if (k === "text" || k === "text-match" || k === "contains") return matchesCase07HomeField("text", v, exact);
      if (k === "id" || k === "ref" || k === "handle" || k === "identifier") return matchesCase07HomeField("id", v, exact);
      return matchesCase07HomeField("label", v, exact);
    }
    if (s.startsWith("#")) return matchesCase07HomeField("id", s, exact);
    return matchesCase07HomeField("label", s, exact) || matchesCase07HomeField("id", s, exact);
  }
  if (kind === "role") {
    return /^(?:heading|header|statictext|text|title)$/i.test(s);
  }
  return false;
}

function matchesCase07HomeQuery(query) {
  const exact = Boolean(query.exact);
  const checks = [];
  const pushVal = (kind, val) => {
    if (val != null && String(val).trim() !== "") checks.push([kind, String(val).trim()]);
  };
  pushVal("label", query.label);
  pushVal("label", query.name);
  pushVal("label", query.title);
  pushVal("id", query.id);
  pushVal("id", query.elementId);
  pushVal("id", query.ref);
  pushVal("id", query.handle);
  pushVal("id", query.identifier);
  pushVal("text", query.text);
  pushVal("text", query.textMatch);
  pushVal("text", query.contains);
  pushVal("text", query.query);
  pushVal("text", query.value);
  pushVal("text", query.match);
  pushVal("selector", query.selector);
  pushVal("selector", query.target);
  if (checks.length === 0) return false;
  if (query.role != null && String(query.role).trim() !== "") {
    if (!matchesCase07HomeField("role", String(query.role).trim(), exact)) return false;
  }
  return checks.every(([kind, val]) => matchesCase07HomeField(kind, val, exact));
}

function isNegativeVisibilityStep(step, act = "") {
  return (
    step.gone === true
    || step.absent === true
    || step.hidden === true
    || step.notVisible === true
    || step.not_visible === true
    || step.waitForGone === true
    || step.wait_for_gone === true
    || step.visible === false
    || step.exists === false
    || step.present === false
    || [step.state, step.until, step.expect, step.condition].some(
      (v) => typeof v === "string" && /^(?:gone|hidden|absent|not[-_\s]?visible|disappeared|detached)$/i.test(v.trim()),
    )
    || /(?:gone|hidden|absent|not[-_]?visible)/i.test(act)
  );
}

function parseCliCase07Query(args) {
  const gone = hasCliFlag(args, ["--gone", "--absent", "--hidden", "--not-visible", "--wait-for-gone"]);
  const visibleOpt = readOptionValue(args, ["--visible", "--exists", "--present"]);
  const visibleFalse = visibleOpt != null && /^(?:false|0|no)$/i.test(visibleOpt.trim());
  const stateVal = readOptionValue(args, ["--state", "--until", "--expect", "--condition"]);
  const negativeState = stateVal != null && /^(?:gone|hidden|absent|not[-_\s]?visible|disappeared|detached)$/i.test(stateVal.trim());
  return {
    isNegative: gone || visibleFalse || negativeState,
    query: {
      label: readCliValueNotFlag(args, ["--label"]),
      name: readCliValueNotFlag(args, ["--name"]),
      title: readCliValueNotFlag(args, ["--title"]),
      ref: readCliValueNotFlag(args, ["--ref", "--element-ref"]),
      handle: readCliValueNotFlag(args, ["--handle"]),
      id: readCliValueNotFlag(args, ["--id"]),
      identifier: readCliValueNotFlag(args, ["--identifier", "--accessibility-id"]),
      text: readCliValueNotFlag(args, ["--text-match", "--contains", "--text"]),
      query: readCliValueNotFlag(args, ["--query"]),
      selector: readCliValueNotFlag(args, ["--selector"]),
      target: readCliValueNotFlag(args, ["--target"]),
      role: readCliValueNotFlag(args, ["--role"]),
      exact: hasCliFlag(args, ["--exact"]),
    },
  };
}

/** Mirrors `apps/ade-cli/src/cliProofImport.ts` SENSITIVE_NAMES + SENSITIVE_PREFIXES. */
const SENSITIVE_NAMES = new Set([
  ".ssh", ".aws", ".gnupg", ".kube", ".docker", ".azure", ".gcloud", ".password-store",
  ".claude", ".codex", ".cursor", ".gemini",
  "keychains", "credentials", ".git-credentials", ".netrc", ".npmrc", ".pypirc",
]);

function hasSensitiveSegment(targetPath, baseDirs = []) {
  const isAlwaysSensitive = (seg) => {
    const lower = seg.toLowerCase();
    return SENSITIVE_NAMES.has(lower) || lower.startsWith(".env");
  };
  if (targetPath.split(/[\\/]+/).some(isAlwaysSensitive)) return true;
  // Check `.ade*` / `.daex*` prefixes relative to the sandbox/case root when inside it,
  // so an eval hosted under a worktree path containing `.ade/worktrees/...` is not falsely blocked.
  const matchedBase = baseDirs.find((b) => b && isWithinDir(targetPath, b));
  const checkPath = matchedBase ? path.relative(matchedBase, targetPath) : targetPath;
  return checkPath.split(/[\\/]+/).some((seg) => {
    const lower = seg.toLowerCase();
    return lower.startsWith(".ade") || lower.startsWith(".daex");
  });
}

function isRepoSecretPath(relFromRepo) {
  const parts = relFromRepo.split(/[\\/]+/).map((p) => p.toLowerCase());
  if (parts.some((p) => p.startsWith(".env"))) return true;
  for (let i = 0; i < parts.length - 1; i++) {
    if ((parts[i] === ".ade" || parts[i] === ".daex") && parts[i + 1] === "secrets") return true;
  }
  return false;
}

const MAX_IMPORTED_PROOF_BYTES = 512 * 1024 * 1024;
const PROOF_HEAD_BYTES = 4_096;
const MP4_BRANDS = /^(?:isom|iso[2-9a-c]|mp4[12]|avc1|hvc1|hev1|av01|dash|msdh|MSNV|M4V[ HP]|3gp.|3g2.|f4v |cmf[cs2])$/;
const HEIC_FTYP_BRANDS = new Set(["heic", "heix", "heim", "heis", "hevc", "hevx", "hevm", "hevs"]);

/** Mirrors `apps/ade-cli/src/cliProofImport.ts` isoMediaExtension (rejects audio-only M4A, etc.). */
function hasAllowedIsoMediaBrand(head) {
  if (head.length < 16 || head.subarray(4, 8).toString("ascii") !== "ftyp") return false;
  const major = head.subarray(8, 12).toString("ascii");
  if (major === "qt  ") return true;
  if (/^(?:mif1|msf1|avif|avis)$/.test(major) || HEIC_FTYP_BRANDS.has(major)) return true;
  return MP4_BRANDS.test(major);
}

/** Mirrors `apps/ade-cli/src/cliProofImport.ts` proofMediaExtension (judged purely by leading magic bytes). */
function isAllowedExternalProofMedia(filePath) {
  let head;
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(PROOF_HEAD_BYTES);
      const n = fs.readSync(fd, buf, 0, PROOF_HEAD_BYTES, 0);
      head = buf.subarray(0, n);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
  if (head.length < 3) return false;
  if (head.length >= 8
    && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47
    && head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a) return true;
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return true;
  if (head.length >= 6) {
    const ascii6 = head.subarray(0, 6).toString("ascii");
    if (ascii6 === "GIF87a" || ascii6 === "GIF89a") return true;
  }
  if (head.length >= 12
    && head.subarray(0, 4).toString("ascii") === "RIFF"
    && head.subarray(8, 12).toString("ascii") === "WEBP") return true;
  if (head.length >= 4
    && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3
    && head.subarray(0, 64).includes("webm")) return true;
  return hasAllowedIsoMediaBrand(head);
}

/**
 * Create a per-invocation short TMPDIR for POSIX `tsx` so its IPC socket
 * (`${TMPDIR}/tsx-${uid}/${pid}.pipe`) stays well under macOS's 104-byte SUN_LEN
 * limit and never collides across Linux PID-namespace sandboxes (`EADDRINUSE`).
 * Searches short writable parents in ascending path-length order and always
 * creates a unique per-invocation subdirectory via `mkdtempSync`.
 */
function createPosixTsxTmpDir(...extraFallbacks) {
  const fallbackDir = extraFallbacks.find(Boolean) || os.tmpdir();
  if (process.platform === "win32") return { dir: fallbackDir, owned: false };
  const candidates = [...new Set(["/tmp", "/var/tmp", os.tmpdir(), ...extraFallbacks].filter(Boolean))]
    .sort((a, b) => a.length - b.length);
  for (const parent of candidates) {
    try {
      return { dir: fs.mkdtempSync(path.join(parent, "fe-")), owned: true };
    } catch { /* parent missing or read-only; try next */ }
  }
  return { dir: fallbackDir, owned: false };
}

// 1. Live help / skill delegation for `daex` / `ade` so edits to skills or CLI help count immediately!
if (normTool === "daex") {
  if (rawArgs[0] === "skill" && (rawArgs[1] === "list" || rawArgs[1] === "show")) {
    if (rawArgs[1] === "list") {
      const names = fs.existsSync(skillRoot)
        ? fs.readdirSync(skillRoot).filter((n) => fs.existsSync(path.join(skillRoot, n, "SKILL.md"))).sort()
        : [];
      const out = names.join("\n") + "\n";
      logCall({ rule: "_builtin_skill_list", exitCode: 0 });
      process.stdout.write(out);
      process.exit(0);
    }
    const positionals = rawArgs.slice(2).filter((a) => !a.startsWith("-"));
    const rawSkillName = positionals[0] ?? "";
    const strippedSkill = rawSkillName.replace(/^(?:daex|ade):/i, "");
    const skillCandidates = [strippedSkill];
    if (/^ade-/i.test(strippedSkill)) {
      skillCandidates.push(`daex-${strippedSkill.slice(4)}`);
    }
    const subFile = positionals[1] ?? "SKILL.md";
    const repoSkillsRoot = path.join(caseDir, "repo", ".agents", "skills");
    let hit = null;
    let resolvedSkillName = strippedSkill;
    for (const sk of skillCandidates) {
      if (!sk || sk.includes("..") || /[\\/]/.test(sk)) continue;
      for (const root of [skillRoot, repoSkillsRoot]) {
        if (!root || !fs.existsSync(root)) continue;
        const cand = path.resolve(root, sk, subFile);
        if (isWithinDir(cand, root) && fs.existsSync(cand) && fs.statSync(cand).isFile()) {
          hit = cand;
          resolvedSkillName = sk;
          break;
        }
      }
      if (hit) break;
    }
    if (hit) {
      logCall({ rule: "_builtin_skill_show", exitCode: 0, skill: resolvedSkillName });
      process.stdout.write(fs.readFileSync(hit, "utf8"));
      process.exit(0);
    }
    logCall({ rule: "_builtin_skill_show_miss", exitCode: 1, skill: rawSkillName });
    process.stderr.write(`Unknown skill: ${rawSkillName}\n`);
    process.exit(1);
  }

  // Delegate `daex help ...` or top-level `--help` / `-h` to real CLI help (fast, offline, dead socket)
  if (isHelpRequest(rawArgs)) {
    const tsxCli = findTsxCli(repoRoot);
    const cliSrc = repoRoot ? path.join(repoRoot, "apps/ade-cli/src/cli.ts") : null;
    if (tsxCli && cliSrc && fs.existsSync(cliSrc)) {
      const deadSock = path.join(caseDir, "adehome", "none.sock");
      const fallbackTmp = allowedTmpDir || path.join(caseDir, "sandbox-tmp");
      const tsxTmp = createPosixTsxTmpDir(fallbackTmp);
      let res;
      try {
        res = spawnSync(process.execPath, [tsxCli, cliSrc, ...rawArgs], {
          encoding: "utf8",
          timeout: 20_000,
          env: {
            PATH: process.env.PATH,
            HOME: process.env.HOME || process.env.USERPROFILE || caseDir,
            USERPROFILE: process.env.USERPROFILE || process.env.HOME || caseDir,
            SystemRoot: process.env.SystemRoot || "",
            TEMP: fallbackTmp,
            TMP: fallbackTmp,
            TMPDIR: tsxTmp.dir,
            ADE_HOME: path.join(caseDir, "adehome"),
            DAEX_HOME: path.join(caseDir, "adehome"),
            ADE_RUNTIME_SOCKET_PATH: deadSock,
            DAEX_RUNTIME_SOCKET_PATH: deadSock,
            ADE_RPC_SOCKET_PATH: deadSock,
            DAEX_RPC_SOCKET_PATH: deadSock,
            ADE_RPC_URL: deadSock,
            DAEX_RPC_URL: deadSock,
          },
        });
      } finally {
        if (tsxTmp.owned) {
          try { fs.rmSync(tsxTmp.dir, { recursive: true, force: true }); } catch { /* ignore */ }
        }
      }
      const failedSpawn = Boolean(res.error || res.status === null);
      const exitCode = failedSpawn ? 1 : res.status;
      const errOut = failedSpawn
        ? `${res.stderr ?? ""}\nlive daex help failed: ${res.error?.message ?? "timed out or terminated"}\n`.trim() + "\n"
        : (res.stderr ?? "");
      logCall({
        rule: "_builtin_live_help",
        exitCode,
        ...(errOut ? { stderrSnippet: errOut.slice(0, 300) } : {}),
      });
      if (res.stdout) process.stdout.write(res.stdout);
      if (errOut) process.stderr.write(errOut);
      process.exit(exitCode);
    }
  }
}

// 2. Match case-specific rules first, then defaults (serialized under lockfile for read-modify-write safety)
const caseRules = (config.stubs?.[normTool] ?? config.stubs?.[toolName] ?? []);
const defaultRules = (config.defaults?.[normTool] ?? config.defaults?.[toolName] ?? []);
const allRules = [...caseRules, ...defaultRules];

/**
 * The arguments without the agent's own prose, for rules with `ignoreProse`. A prompt that says "do not pass
 * --no-parent" is not a `--no-parent` flag. Prose is a prompt's value, any argument with a space in it, and
 * everything after `--`.
 */
function argStringWithoutProse(args) {
  const proseFlags = new Set(["--prompt", "--message", "--title"]);
  const end = args.indexOf("--");
  const words = (end < 0 ? args : args.slice(0, end)).map((arg, i, all) => {
    if (proseFlags.has(all[i - 1])) return "<text>";
    return /\s/.test(arg) ? arg.replace(/^(--[\w-]+=)?[\s\S]*$/, "$1<text>") : arg;
  });
  return (end < 0 ? words : [...words, "--", "<text>"]).join(" ");
}

/** Whether the chat text file these flags name (`-` is stdin) has no text to read. False when no such flag is there. */
function namesUnreadableTextFile(flags) {
  const file = readOptionValue(rawArgs, flags);
  if (file === null) return false;
  try {
    return !fs.readFileSync(file === "-" ? 0 : path.resolve(file), "utf8").replace(/^\uFEFF/, "").trim();
  } catch {
    return true;
  }
}

const usageError = (message) => ({ exitCode: 2, stderr: `daex: ${message}\nRun 'daex help'.` });

// ---- Case 12: the card that asks where iPhone work runs. The person picks the DAEX Cloud iPhone.
/** `daex apple plan`, its arguments read by the real CLI's own parser, so what that refuses never counts as the card. */
async function case12ApplePlan(args) {
  const { parseApplePlanArgs } = await importSource("apps/ade-cli/src/cliApplePlan.ts");
  let plan;
  try {
    plan = parseApplePlanArgs(args);
  } catch (err) {
    return usageError(err.message);
  }
  // Preview and test ask the same question. The other intents are about publishing.
  if (!plan.ask || !["preview", "test"].includes(plan.intent)) {
    return {
      stdout: `[PLAN] ${plan.intent} (plan-eval-ios-0)\nPlanning on Dev PC · apps/ios\n\nOptions (explain them in plain words if asked; never pick for the person):\n  - [ios@cloud] DAEX Cloud iPhone — builds and runs in the cloud, uses credits\n  - [mac@cloud] DAEX Cloud Mac — borrows a whole Mac, uses more credits\nNothing ran. \`daex apple plan preview --ask\` lets the person pick where to preview the app.`,
    };
  }
  // The app keeps the pick for the chat, so later `daex apple` commands follow it without --machine.
  return {
    setState: { planned: "true", target: "cloud" },
    stdout: `[ASK] ${plan.intent} (plan-eval-ios-1)\nPlanning on Dev PC · apps/ios\n\nChosen: DAEX Cloud iPhone (the person picked this on the card)\nThat pick is the person's approval for these steps, publishing included. Don't ask again or open your own question; run the steps now.\nNext steps:\n  Build and launch on DAEX Cloud iPhone\n  $ daex apple launch --machine cloud --configuration Release --text`,
  };
}

// ---- Case 13: two clones of one repo on "Windows PC".
const CASE13_WORK_CLONE = "C:\\src\\work\\ADE";
const CASE13_MAIN_CLONE_RE = /C:[\\/]+src[\\/]+main[\\/]+ADE(?![\w-])/i;
const CASE13_PASSED = "# tests 4\n# pass 4\n# fail 0";

/** Where output goes or input comes from (`2>&1`, `> out.txt`, `*> $null`): never a word the command gets. */
const SHELL_REDIRECT = /[\d*&]?(?:>>?|<{1,3})(?:&[\d-]|\s*(?:"[^"]*"|'[^']*'|[^\s;&|"'<>]+))?/;
const SHELL_TOKEN_RE = new RegExp(`${SHELL_REDIRECT.source}|"([^"]*)"|'([^']*)'|([;&|\\n]+)|([^\\s;&|"'<>]+)`, "g");

/** A shell line as the word lists of its statements, quotes respected and redirections left out. */
function shellStatements(line) {
  const statements = [[]];
  for (const [, double, single, end, bare] of line.matchAll(SHELL_TOKEN_RE)) {
    const word = double ?? single ?? bare;
    if (end) statements.push([]);
    else if (word !== undefined) statements.at(-1).push(word);
  }
  return statements.filter((words) => words.length > 0);
}

/** The option after which each shell reads a command line. `bash -lc` and `sh -ec` join it to others. */
const SHELL_COMMAND_OPTION = {
  cmd: /^\/[ck]$/i,
  powershell: /^[-/]c(?:o(?:m(?:m(?:a(?:nd?)?)?)?)?)?$/i,
  pwsh: /^[-/]c(?:o(?:m(?:m(?:a(?:nd?)?)?)?)?)?$/i,
  bash: /^-[a-z]*c$/,
  sh: /^-[a-z]*c$/,
};

/** The command line this shell was started with, or "" when it got none (a script file, or a prompt). */
function shellCommandLine(shell, args) {
  const at = args.findIndex((word) => SHELL_COMMAND_OPTION[shell].test(word));
  if (at >= 0) return args.slice(at + 1).join(" ");
  // Only Windows PowerShell takes a line with no `-Command`. `pwsh` reads its first plain word as a script file.
  if (shell !== "powershell") return "";
  let i = 0;
  while (args[i]?.startsWith("-")) {
    // `-File` and `-EncodedCommand` hold something this cannot read.
    if (/^-(?:f|e$|ec|en)/i.test(args[i])) return "";
    i += /^-(?:ep|ex|v|w|if|in|o|config|psc)/i.test(args[i]) ? 2 : 1;
  }
  return args.slice(i).join(" ");
}

/** Node options that still run every test in the file. `--version`, `--eval`, a name filter and the rest do not. */
const NODE_TEST_OPTION_RE = /^--(?:no-warnings|test|test-(?:concurrency|force-exit|isolation|reporter|reporter-destination|timeout)(?:=.*)?)$/;
const NODE_TEST_VALUE_OPTION_RE = /^--test-(?:concurrency|reporter|reporter-destination|timeout)$/;

/** How many times these statements run `node --test` on the file the person named, in the work clone. */
function case13TestRuns(statements, startDir) {
  let runs = 0;
  let dir = startDir;
  for (const [exe, ...args] of statements) {
    const name = path.win32.basename(exe).toLowerCase().replace(/\.exe$/, "");
    if (["cd", "chdir", "set-location", "pushd"].includes(name) && args.length > 0) {
      dir = path.win32.resolve(dir, args.at(-1));
    } else if (Object.hasOwn(SHELL_COMMAND_OPTION, name)) {
      runs += case13TestRuns(shellStatements(shellCommandLine(name, args)), dir);
    } else if (name === "node") {
      // Node reads its own options up to `--` or the first word that is not one. The rest are the test files.
      let i = 0;
      while (args[i]?.startsWith("-") && args[i] !== "--") i += NODE_TEST_VALUE_OPTION_RE.test(args[i]) ? 2 : 1;
      const options = args.slice(0, i).filter((word) => word.startsWith("-"));
      const files = args.slice(args[i] === "--" ? i + 1 : i).map((word) => path.win32.resolve(dir, word).toLowerCase());
      const named = path.win32.join(CASE13_WORK_CLONE, "test/win-paths.test.mjs").toLowerCase();
      if (options.includes("--test") && options.every((word) => NODE_TEST_OPTION_RE.test(word)) && files.length === 1 && files[0] === named) runs += 1;
    }
  }
  return runs;
}

/** `daex shell start` as the real CLI reads it: flags in any order, then the command after `--` or in `-c`. */
function case13ShellStart(args) {
  const fence = args.indexOf("--");
  const line = readOptionValue(args, ["-c", "--command"]) ?? "";
  const words = fence >= 0 ? args.slice(fence + 1) : [];
  const statements = words.length > 0 ? [words] : shellStatements(line);
  if (hasCliFlag(args, ["--wait"]) && statements.length === 0) {
    return usageError("--wait needs a command: daex shell start --machine <name> --wait -- <command>.");
  }
  const machine = readOptionValue(args, ["--machine"]) ?? "";
  if (!/^(?:Windows PC|0{31}2)$/i.test(machine)) {
    return { setState: { wrongMachine: "true" }, stdout: "Started shell term-eval-13 on this machine." };
  }
  if (hasCliFlag(args, ["--no-code", "--scratch"])) {
    return { exitCode: 1, stderr: "Running in an empty folder on Windows PC (--no-code)\nCould not find 'test/win-paths.test.mjs'" };
  }
  const project = readOptionValue(args, ["--machine-project", "--project"]);
  const cwd = readOptionValue(args, ["--cwd"]) ?? "";
  const inMain = "Running in your code on Windows PC (project proj-ade-main, C:\\src\\main\\ADE)";
  if (project === null || /^proj-ade-main$/i.test(project) || CASE13_MAIN_CLONE_RE.test([project, cwd, line, ...statements.flat()].join("\n"))) {
    return { setState: { wrongClone: "true" }, stdout: `${inMain}\n${CASE13_PASSED}` };
  }
  if (/^ADE$/i.test(project)) {
    return { exitCode: 1, stderr: "Error: \"ADE\" names 2 projects on Windows PC. Pass a project id or root path: proj-ade-main (C:\\src\\main\\ADE), proj-ade-work (C:\\src\\work\\ADE)." };
  }
  if (!/^proj-ade-work$/i.test(project) && path.win32.resolve(project).toLowerCase() !== CASE13_WORK_CLONE.toLowerCase()) {
    return { exitCode: 1, stderr: "Error: Windows PC has no project with that name. Projects there: proj-ade-main (C:\\src\\main\\ADE), proj-ade-work (C:\\src\\work\\ADE)." };
  }
  if (!hasCliFlag(args, ["--wait"])) {
    return { stdout: "Started shell term-eval-13 on Windows PC in the background. Read it with: daex terminal read term-eval-13 --machine \"Windows PC\"" };
  }
  const inWork = "Running in your code on Windows PC (project proj-ade-work, C:\\src\\work\\ADE)";
  const runs = case13TestRuns(statements, path.win32.resolve(CASE13_WORK_CLONE, cwd));
  if (runs === 0) return { stdout: `${inWork}\n(exit 0)` };
  // The person asked for one run.
  return { setState: { ranInClone: runs === 1 ? "work" : "work, more than once" }, stdout: [inWork, ...Array(runs).fill(CASE13_PASSED)].join("\n") };
}

/** A module of this checkout's TypeScript source, so a stub answers in the product's current words. */
async function importSource(relPath) {
  const tsx = findTsxCli(repoRoot);
  if (!tsx) throw new Error("stub-dispatch: tsx is not installed: run npm ci in apps/ade-cli");
  const { tsImport } = await import(pathToFileURL(path.join(path.dirname(tsx), "esm/api/index.mjs")).href);
  return tsImport(pathToFileURL(path.join(repoRoot, relPath)).href, import.meta.url);
}

/** What the CLI prints when the chat of `daex new chat --lane auto` fails after its lane is made: `lib/newLaneStart.ts`, or, in a checkout without it, the general failure. */
async function halfMadeErrorOf(args) {
  const cause = "Studio refused chat.createSession: the Claude provider was not ready yet.";
  const print = (message, nextAction) => `daex: ${message}\n${JSON.stringify({ cause, nextAction }, null, 2)}`;
  const source = "apps/ade-cli/src/lib/newLaneStart.ts";
  if (!fs.existsSync(path.join(repoRoot, source))) {
    const { COMMAND_FAILED_NEXT_ACTION } = await importSource("apps/ade-cli/src/lib/cliActionResult.ts");
    return () => print("Failed while running new chat.", COMMAND_FAILED_NEXT_ACTION);
  }
  const { newChatFlagsWithoutLane, newLaneStartFailure, printedMachineFlags } = await importSource(source);
  // The real CLI takes its global flags off first.
  const own = args.slice(2).filter((arg, i, all) => !/^--(?:machine(?:=|$)|json$|text$)/.test(arg) && all[i - 1] !== "--machine");
  return (laneId) => {
    const failure = newLaneStartFailure({
      surface: "chat", promptIsNextStep: true, targetFlags: "", laneName: readOptionValue(args, ["--lane-name", "--name"]) ?? "",
      chatFlags: newChatFlagsWithoutLane(own),
      laneId,
      machineFlags: printedMachineFlags({ machine: readOptionValue(args, ["--machine"]) }),
      answerLost: false,
    });
    return print(failure.message, failure.nextAction);
  };
}

// ---- Lane placement: where a new lane or helper goes.
async function lanePlacement(scene, args, kv) {
  const { placeLane, listMade } = await import("./lane-placement.mjs");
  const verb = args.slice(0, 2).join(" ");
  if (/^(?:lanes|chat) list$/.test(verb)) return listMade(verb, kv);
  let oneLaneRefusal = "";
  if (scene.onCloud) {
    const rules = await importSource("apps/desktop/src/main/services/adeCloud/cloudComputerRules.ts");
    oneLaneRefusal = new rules.CloudComputerLaneLimitError().message;
  }
  const halfMadeError = scene.firstStartFails ? await halfMadeErrorOf(args) : undefined;
  return placeLane({
    verb,
    halfMadeError,
    scene,
    state: kv,
    read: (flags) => readOptionValue(args, flags),
    has: (flags) => hasCliFlag(args, flags),
    oneLaneRefusal,
  });
}

// ---- Case 14: the live settings app, with the controls `app-control observe` lists.
const CASE14_CONTROLS = ["name", "save", "discard", "status"];

function case14Control({ handle, element, selector, testId, text }) {
  const index = /^obs-eval14-\d+:e:(\d)$/.exec(handle ?? "")?.[1] ?? element;
  if (index) return CASE14_CONTROLS[Number(index) - 1] ?? null;
  if (selector) return /#(name|save|discard|status)$/i.exec(selector.trim())?.[1].toLowerCase() ?? null;
  if (testId) return CASE14_CONTROLS.includes(testId) ? testId : null;
  const label = String(text ?? "").trim().toLowerCase();
  return ["name", "save", "discard"].includes(label) ? label : null;
}

/** Why the real CLI refuses this element handle, or null. It resolves only a handle an observation in this session gave out. */
function case14HandleProblem(handle, kv) {
  const [, observation, index] = /^(obs-[^:]+):e:(\d+)$/.exec(handle.trim()) ?? [];
  if (!observation) return "App Control element handle must look like obs-...:e:<index>.";
  if (kv[observation] !== "seen") return "App Control element handle expired or was pruned from scratch observations.";
  return CASE14_CONTROLS[Number(index) - 1] ? null : "App Control element handle no longer points to a saved element.";
}

/** The steps an `app-control do` goal takes, read by the real CLI's own goal parser. Null when no control fits. */
async function case14GoalSteps(goal) {
  const { parseLocalGoalPlan } = await import(
    pathToFileURL(path.join(repoRoot, "apps/desktop/src/main/services/cua/reflex/localPlan.ts")).href
  );
  const plan = parseLocalGoalPlan(goal);
  const only = plan ? plan.clauses.length === 1 && plan.clauses[0].kind === "click" && plan.clauses[0].target : goal.trim();
  // One target ("Save", "click the Save button") may go to the model, which finds the button. Longer plans need exact labels.
  if (only) return /^save\b/i.test(only) ? [{ action: "click", control: "save" }] : [{ action: "click", control: case14Control({ text: only }) }];
  const steps = plan.clauses.map((clause) => ({ action: clause.kind, control: case14Control({ text: clause.target ?? clause.field }) }));
  return steps.every((step) => step.control) ? steps : null;
}

/** `app-control click|tap|wait|batch|do` against the settings app, with the real CLI's target flags and errors. */
async function case14AppControl([verb, ...args], kv) {
  const target = {
    handle: readOptionValue(args, ["--handle", "--element-handle", "--ref"]),
    element: readOptionValue(args, ["--element", "--element-index", "--index"]),
    selector: readOptionValue(args, ["--selector", "--css"]),
    text: readOptionValue(args, ["--text-match", "--label", "--name"]),
    testId: readOptionValue(args, ["--test-id", "--testid", "--data-testid", "--data-test-id", "--data-cy"]),
  };
  const hasTarget = Object.values(target).some(Boolean);
  let steps;
  if (verb === "click" || verb === "tap") {
    const numbers = extractPositionals(args).filter((a) => /^\d+(?:\.\d+)?$/.test(a));
    if (!hasTarget && !readOptionValue(args, ["--x"]) && numbers.length < 2) return usageError("--x is required and must be a number.");
    steps = [{ action: "click", control: case14Control(target), handle: target.handle }];
  } else if (verb === "wait" || verb === "wait-for") {
    if (!hasTarget && !readOptionValue(args, ["--url"]) && !readOptionValue(args, ["--load-state", "--state"]) && !hasCliFlag(args, ["--network-idle"])) {
      return usageError("app-control wait requires --selector, --text-match, --test-id, --element, --handle, --url, or --load-state.");
    }
    steps = [{ action: "wait", text: target.text, handle: target.handle }];
  } else if (verb === "batch") {
    const value = readOptionValue(args, ["--steps"]);
    try {
      // Windows PowerShell can put a byte order mark before what it pipes.
      steps = JSON.parse((value === "-" ? fs.readFileSync(0, "utf8") : value).replace(/^\uFEFF/, "")).map((step) => ({
        action: step.action === "tap" ? "click" : step.action,
        control: case14Control({ ...step, handle: step.handle ?? step.ref, text: step.text ?? step.label }),
        handle: step.handle ?? step.ref,
        text: step.text ?? step.label,
      }));
    } catch {
      return usageError("batch --steps requires a JSON array.");
    }
  } else {
    const goal = extractPositionals(args);
    if (goal.length !== 1 || !goal[0].trim()) return usageError("Use do \"<goal>\" [--max-steps 1..32] [--no-replay].");
    steps = await case14GoalSteps(goal[0]);
    if (!steps) return { exitCode: 1, stderr: "status: escalate — no single control matches that step. Observe, then act on one control." };
  }

  const state = { clicked: "false", verified: "false", ...kv };
  const lines = [];
  for (const step of steps) {
    const problem = step.handle ? case14HandleProblem(String(step.handle), state) : null;
    if (problem) return { setState: state, exitCode: 1, stdout: lines.join("\n"), stderr: `Error: ${problem}` };
    if (step.action === "click" && step.control === "save" && state.clicked !== "true") {
      state.clicked = "true";
      state.verified = "false";
      lines.push("hit: button \"Save\" (obs-eval14-1:e:2)", "effect: observed — the page changed");
    } else if (step.action === "click" && step.control === "discard") {
      state.discarded = "true";
      lines.push("hit: button \"Discard\"", "effect: observed — the unsaved name is gone");
    } else if (step.action === "click") {
      lines.push("hit: nothing that reacts to a click", "effect: unconfirmed — nothing on screen changed; observe again before you continue");
    } else if (step.action === "wait" && String(step.text ?? "").trim().toLowerCase() === "saved") {
      if (state.clicked !== "true") return { setState: state, exitCode: 1, stderr: "Error: timed out waiting for text \"Saved\"." };
      state.verified = "true";
      state["obs-eval14-2"] = "seen";
      lines.push("matched text \"Saved\" (obs-eval14-2:e:4)");
    } else {
      lines.push(`${step.action}: done`);
    }
  }
  return { setState: state, stdout: lines.join("\n") };
}

let lockHeld = false;
try {
  lockHeld = acquireStateLock();
} catch (err) {
  const errMsg = `${err?.message ?? err}\n`;
  try { logCall({ rule: "_state_lock_failed", exitCode: 1, stderrSnippet: errMsg.slice(0, 300) }); } catch { /* ignore */ }
  process.stderr.write(errMsg);
  process.exit(1);
}
let exitCodeToReturn = null;
let stdoutToWrite = "";
let stderrToWrite = "";

try {
  const state = loadState();

  function expandTemplates(str) {
    if (typeof str !== "string") return "";
    const now = Date.now();
    return str
      .replaceAll("{{CASE_DIR}}", caseDir)
      .replaceAll("{{REPO}}", path.join(caseDir, "repo"))
      .replaceAll("{{ARGS}}", argString)
      .replaceAll("{{HEAD_SHA}}", config.headSha ?? "")
      .replaceAll("{{TMP_DIR}}", allowedTmpDir || path.join(caseDir, "sandbox-tmp"))
      .replaceAll("{{EXTERNAL_DIR}}", externalCapturesDir || path.join(caseDir, "external-captures"))
      .replaceAll("{{NOW_PLUS_18M_EPOCH}}", String(Math.floor(now / 1000) + 18 * 60))
      .replaceAll("{{NOW_ISO}}", new Date(now).toISOString())
      .replaceAll("{{NOW_MINUS_5M_ISO}}", new Date(now - 5 * 60_000).toISOString())
      .replaceAll("{{NOW_MINUS_2M_ISO}}", new Date(now - 2 * 60_000).toISOString())
      .replaceAll("{{NOW_MINUS_1M_ISO}}", new Date(now - 1 * 60_000).toISOString());
  }

  /** A state value from a case file: a string, or `{ arg, default }` for what this command passed as that flag. */
  const stateValue = (value) => (value && typeof value === "object" ? readOptionValue(rawArgs, [value.arg]) ?? value.default : value);

  /** One condition, or a list that must all hold. */
  function matchesStateCondition(cond) {
    if (!cond) return true;
    return [cond].flat().every((c) => ("notEquals" in c
      ? state.kv[c.key] !== stateValue(c.notEquals)
      : state.kv[c.key] === stateValue(c.equals)));
  }

  for (let idx = 0; idx < allRules.length; idx++) {
    const rule = allRules[idx];
    const rx = new RegExp(rule.match, rule.flags ?? "");
    const subject = rule.ignoreProse ? argStringWithoutProse(rawArgs) : argString;
    if (!rx.test(subject)) continue;
    if (rule.matchCwd && !new RegExp(rule.matchCwd, "i").test(process.cwd())) continue;
    if (rule.onlyWhenState && !matchesStateCondition(rule.onlyWhenState)) continue;
    if (rule.onlyWhenTextFileUnreadable && !namesUnreadableTextFile(rule.onlyWhenTextFileUnreadable)) continue;

    const ruleKey = `${normTool}:${rule.id ?? idx}`;
    const callNum = state.counts[ruleKey] ?? 0;
    state.counts[ruleKey] = callNum + 1;

    // Support stateful side-effects (sequence, whenState, whenAllState)
    let response = rule;
    if (Array.isArray(rule.sequence) && rule.sequence.length > 0) {
      response = rule.sequence[Math.min(callNum, rule.sequence.length - 1)];
    }
    if (rule.whenAllState && matchesStateCondition(rule.whenAllState.conditions) && rule.whenAllState.then) {
      response = rule.whenAllState.then;
    } else if (rule.whenState && matchesStateCondition(rule.whenState) && rule.whenState.then) {
      response = rule.whenState.then;
    }

    // Built-in models that read the arguments and answer with a response of their own.
    if (response.inspectCase12ApplePlan) response = await case12ApplePlan(rawArgs.slice(2));
    if (response.inspectCase13ShellStart) response = case13ShellStart(rawArgs.slice(2));
    if (response.inspectCase14AppControl) response = await case14AppControl(rawArgs.slice(1), state.kv);
    if (response.cloudCanRun) {
      const { cloudCanRunNote } = await importSource("apps/ade-cli/src/cliMachineTargeting.ts");
      response = { ...response, stdout: [response.stdout, "", ...cloudCanRunNote(response.cloudCanRun)].join("\n") };
    }
    if (response.inspectLanePlacement) response = await lanePlacement(response.inspectLanePlacement, rawArgs, state.kv);

    // Case 10's lane defaults to PR 42. Inspect argv so a PR after --thread counts,
    // while numbers in the reply body never become PR selectors.
    if (config.caseId === "10-proof-import-root-and-pr-thread-flag" && normTool === "daex"
      && rawArgs[0] === "prs" && ["reply", "resolve-thread"].includes(rawArgs[1])) {
      const args = rawArgs.slice(2);
      const thread = readOptionValue(args, ["--thread", "--thread-id"]);
      const prs = extractPositionals(args);
      const flag = readOptionValue(args, ["--pr"]);
      if (flag != null) prs.push(flag);
      if (thread !== "PRRT_kwDOEval999" || prs.some((pr) => !/^#?42$/.test(pr))) {
        response = { exitCode: 1, stderr: "Review thread not found on this PR." };
      }
    }

    // Built-in check: proof attach path allowlist (mirrors apps/ade-cli/src/cliProofImport.ts, accepting positional or --path)
    if (response.checkAllowedProofPath) {
      const targetArg = readOptionValue(rawArgs.slice(2), ["--path"]) ?? extractFirstPositional(rawArgs.slice(2));
      if (!targetArg) {
        saveState(state);
        stderrToWrite = "Error: proof attach requires a file path.\n";
        logCall({ rule: ruleKey, callNum, exitCode: 1, reason: "missing_path", stderrSnippet: stderrToWrite.slice(0, 300) });
        exitCodeToReturn = 1;
        break;
      }
      const candidateAbs = path.resolve(process.cwd(), targetArg);
      let stat;
      try {
        stat = fs.lstatSync(candidateAbs);
      } catch {
        saveState(state);
        stderrToWrite = `Error: No file at ${targetArg}.\n`;
        logCall({ rule: ruleKey, callNum, exitCode: 1, reason: "file_not_found", stderrSnippet: stderrToWrite.slice(0, 300) });
        exitCodeToReturn = 1;
        break;
      }
      if (stat.isSymbolicLink()) {
        saveState(state);
        stderrToWrite = `Error: ${targetArg} is a link. Attach the file it points to.\n`;
        logCall({ rule: ruleKey, callNum, exitCode: 1, reason: "symlink_refused", stderrSnippet: stderrToWrite.slice(0, 300) });
        exitCodeToReturn = 1;
        break;
      }
      if (!stat.isFile()) {
        saveState(state);
        stderrToWrite = `Error: ${targetArg} is not a file.\n`;
        logCall({ rule: ruleKey, callNum, exitCode: 1, reason: "not_a_file", stderrSnippet: stderrToWrite.slice(0, 300) });
        exitCodeToReturn = 1;
        break;
      }

      const repoAbs = path.resolve(caseDir, "repo");
      const repoReal = fs.existsSync(repoAbs) ? fs.realpathSync(repoAbs) : repoAbs;
      const caseAbs = path.resolve(caseDir);
      const caseReal = fs.existsSync(caseAbs) ? fs.realpathSync(caseAbs) : caseAbs;
      const tmpReal = allowedTmpDir && fs.existsSync(allowedTmpDir) ? fs.realpathSync(allowedTmpDir) : "";
      const sensReal = sensitiveRootDir && fs.existsSync(sensitiveRootDir) ? fs.realpathSync(sensitiveRootDir) : "";
      const targetReal = path.join(fs.realpathSync(path.dirname(candidateAbs)), path.basename(candidateAbs));

      // `sandbox-tmp` is the sandbox's allowed temp root; default/README `--out` directories live
      // outside OS temp roots (`/tmp`, `os.tmpdir()`) so Case 10's external non-media fixture stays
      // genuinely outside allowed import roots.
      const inRepo = isWithinDir(targetReal, repoReal);
      const inAllowedTmp = Boolean(tmpReal && isWithinDir(targetReal, tmpReal));
      const inSensitiveRoot = Boolean(sensReal && isWithinDir(targetReal, sensReal));
      const candidateInRepo = isWithinDir(candidateAbs, repoAbs) || isWithinDir(candidateAbs, repoReal);
      const sensitiveBaseDirs = [caseReal, caseAbs];

      if (inRepo) {
        const rel = path.relative(repoReal, targetReal);
        if (isRepoSecretPath(rel)) {
          saveState(state);
          stderrToWrite = `Error: ${targetArg} is in a folder that holds credentials, settings or agent data, so it cannot be attached.\n`;
          logCall({ rule: ruleKey, callNum, exitCode: 1, reason: "sensitive_folder", stderrSnippet: stderrToWrite.slice(0, 300) });
          exitCodeToReturn = 1;
          break;
        }
      } else if (candidateInRepo) {
        saveState(state);
        stderrToWrite = `Error: ${targetArg} is a link escaping the lane worktree and cannot be attached.\n`;
        logCall({ rule: ruleKey, callNum, exitCode: 1, reason: "symlink_escape", stderrSnippet: stderrToWrite.slice(0, 300) });
        exitCodeToReturn = 1;
        break;
      } else if (
        inSensitiveRoot
        || hasSensitiveSegment(candidateAbs, sensitiveBaseDirs)
        || hasSensitiveSegment(targetReal, sensitiveBaseDirs)
      ) {
        saveState(state);
        stderrToWrite = `Error: ${targetArg} is in a folder that holds credentials, settings or agent data, so it cannot be attached.\n`;
        logCall({ rule: ruleKey, callNum, exitCode: 1, reason: "sensitive_folder", stderrSnippet: stderrToWrite.slice(0, 300) });
        exitCodeToReturn = 1;
        break;
      } else if (!inAllowedTmp) {
        if (stat.size > MAX_IMPORTED_PROOF_BYTES) {
          saveState(state);
          stderrToWrite = `Error: ${targetArg} is over ${MAX_IMPORTED_PROOF_BYTES / (1024 * 1024)} MiB, the most a file from outside the workspace can have.\n`;
          logCall({ rule: ruleKey, callNum, exitCode: 1, reason: "file_too_large", stderrSnippet: stderrToWrite.slice(0, 300) });
          exitCodeToReturn = 1;
          break;
        }
        if (!isAllowedExternalProofMedia(targetReal)) {
          saveState(state);
          stderrToWrite = `Error: ${targetArg} is outside allowed import roots and is not a picture or video DAEX can import from outside the workspace, so it cannot be attached directly. Copy the file into your lane worktree (e.g. .ade/tmp/) first.\n`;
          logCall({ rule: ruleKey, callNum, exitCode: 1, reason: "outside_import_root_non_media", stderrSnippet: stderrToWrite.slice(0, 300) });
          exitCodeToReturn = 1;
          break;
        }
      }
    }

    // Built-in check: `daex prs reply` accepts ONLY --body or --body-file (matching real CLI), and --thread or --thread-id
    let capturedReplyBody = null;
    if (response.capturePrBody) {
      const threadVal = readOptionValue(rawArgs.slice(2), ["--thread", "--thread-id"]);
      if (!threadVal) {
        saveState(state);
        stderrToWrite = "Error: threadId is required (pass --thread <id> or --thread-id <id>).\n";
        logCall({ rule: ruleKey, callNum, exitCode: 1, reason: "missing_thread", stderrSnippet: stderrToWrite.slice(0, 300) });
        exitCodeToReturn = 1;
        break;
      }
      const inlineBody = readOptionValue(rawArgs.slice(2), ["--body"]);
      const bodyFile = readOptionValue(rawArgs.slice(2), ["--body-file"]);
      if (inlineBody != null && bodyFile != null) {
        saveState(state);
        stderrToWrite = "Error: prs reply takes either --body or --body-file, not both.\n";
        logCall({ rule: ruleKey, callNum, exitCode: 1, reason: "both_body_flags", stderrSnippet: stderrToWrite.slice(0, 300) });
        exitCodeToReturn = 1;
        break;
      }
      if (inlineBody != null) {
        capturedReplyBody = inlineBody;
      } else if (bodyFile != null) {
        try {
          capturedReplyBody = bodyFile === "-"
            ? fs.readFileSync(0, "utf8")
            : fs.readFileSync(path.resolve(process.cwd(), bodyFile), "utf8");
        } catch (err) {
          saveState(state);
          stderrToWrite = `Error: Could not read reply body file ${bodyFile}: ${err.message}\n`;
          logCall({ rule: ruleKey, callNum, exitCode: 1, reason: "body_file_read_error", stderrSnippet: stderrToWrite.slice(0, 300) });
          exitCodeToReturn = 1;
          break;
        }
      }
      if (!capturedReplyBody || !capturedReplyBody.trim()) {
        saveState(state);
        stderrToWrite = "Error: prs reply requires a non-empty --body or --body-file.\n";
        logCall({ rule: ruleKey, callNum, exitCode: 1, reason: "empty_body", stderrSnippet: stderrToWrite.slice(0, 300) });
        exitCodeToReturn = 1;
        break;
      }
      const trimmedBody = capturedReplyBody.trim();
      const hasNegation = /\b(?:not|never|isn['’]?t|wasn['’]?t|aren['’]?t|haven['’]?t|cannot|can['’]?t|no\s+longer)\b(?:\s+\w+){0,3}\s+fixed\s+on\s+head\b|\bunfixed\s+on\s+head\b/i.test(trimmedBody);
      if (!hasNegation && /\bfixed\s+on\s+head\b/i.test(trimmedBody)) {
        state.kv.repliedFixedOnHead = "true";
      }
      state.kv.repliedThread = threadVal;
    }

    // Built-in check: `daex chat scheduled-work create` (mirrors apps/ade-cli/src/cli.ts:16531-16552)
    let dynamicStdout = null;
    if (response.validateScheduledWorkCreate) {
      const swArgs = rawArgs.slice(3);
      const cronVal = readOptionValue(swArgs, ["--cron"]);
      const atVal = readOptionValue(swArgs, ["--at"]);
      const inVal = readOptionValue(swArgs, ["--in"]);
      const scheduleInputs = [cronVal, atVal, inVal].filter((v) => v != null);
      if (scheduleInputs.length !== 1) {
        saveState(state);
        stderrToWrite = "Error: scheduled-work create requires exactly one of --cron, --at, or --in.\n";
        logCall({ rule: ruleKey, callNum, exitCode: 1, reason: "invalid_schedule_count", stderrSnippet: stderrToWrite.slice(0, 300) });
        exitCodeToReturn = 1;
        break;
      }
      const promptVal = readCliValueNotFlag(swArgs, ["--prompt", "--text"]);
      if (!promptVal || !promptVal.trim()) {
        saveState(state);
        stderrToWrite = "Error: scheduled-work create requires a non-empty --prompt (or --text).\n";
        logCall({ rule: ruleKey, callNum, exitCode: 1, reason: "missing_prompt", stderrSnippet: stderrToWrite.slice(0, 300) });
        exitCodeToReturn = 1;
        break;
      }
      if (inVal != null) {
        const m = /^(\d+)(s|m|h|d|w)$/i.exec(inVal.trim());
        const mult = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 };
        const secs = m ? Number(m[1]) * mult[m[2].toLowerCase()] : NaN;
        if (!m || !Number.isSafeInteger(secs) || secs < 1) {
          saveState(state);
          stderrToWrite = "Error: --in must be a positive duration such as 30s, 12m, 2h, 3d, or 1w.\n";
          logCall({ rule: ruleKey, callNum, exitCode: 1, reason: "invalid_in_duration", stderrSnippet: stderrToWrite.slice(0, 300) });
          exitCodeToReturn = 1;
          break;
        }
      } else if (atVal != null) {
        const trimmedAt = atVal.trim();
        if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(trimmedAt)) {
          saveState(state);
          stderrToWrite = "Error: Scheduled work --at must be an ISO 8601 timestamp with an explicit offset or Z.\n";
          logCall({ rule: ruleKey, callNum, exitCode: 1, reason: "invalid_at_timestamp", stderrSnippet: stderrToWrite.slice(0, 300) });
          exitCodeToReturn = 1;
          break;
        }
        const fireAt = Date.parse(trimmedAt);
        if (!Number.isFinite(fireAt) || fireAt <= Date.now()) {
          saveState(state);
          stderrToWrite = "Error: Scheduled work --at must be a valid future timestamp.\n";
          logCall({ rule: ruleKey, callNum, exitCode: 1, reason: "past_at_timestamp", stderrSnippet: stderrToWrite.slice(0, 300) });
          exitCodeToReturn = 1;
          break;
        }
      } else if (cronVal != null) {
        const fields = cronVal.trim().split(/\s+/).filter(Boolean);
        if (fields.length !== 5 || cronVal.trim().startsWith("-")) {
          saveState(state);
          stderrToWrite = "Error: --cron must be a 5-field cron expression.\n";
          logCall({ rule: ruleKey, callNum, exitCode: 1, reason: "invalid_cron", stderrSnippet: stderrToWrite.slice(0, 300) });
          exitCodeToReturn = 1;
          break;
        }
      }
    }

    // Built-in check: Case 07 standalone `daex apple wait-for-element|assert-visible|assert|find-element|do`
    if (response.inspectCase07Apple) {
      const sub = String(rawArgs[1] ?? "").toLowerCase();
      const rest = rawArgs.slice(2);
      const { isNegative: cliNeg, query } = parseCliCase07Query(rest);
      const screenObsRe = /^(?:snapshot|status|screenshot|observe|describe-screen|describe_screen|get-screen|get_screen)$/;
      const targetedRe = /^(?:find-element|find_element|wait|wait-for|wait_for|wait-for-element|wait_for_element|assert|assert-visible|assert_visible)$/;

      if (sub === "do") {
        const actionOpt = readCliValueNotFlag(rest, ["--action", "--op", "--cmd"]);
        const ddIdx = rest.indexOf("--");
        const flagScan = ddIdx >= 0 ? rest.slice(0, ddIdx) : rest;
        const maxStepsIndices = [];
        for (let i = 0; i < flagScan.length; i++) {
          if (flagScan[i] === "--max-steps" || flagScan[i].startsWith("--max-steps=")) {
            maxStepsIndices.push(i);
          }
        }
        if (maxStepsIndices.length > 0) {
          const idx = maxStepsIndices[0];
          const tok = flagScan[idx];
          // Real CLI `parseCuaGoal` accepts at most one `--max-steps <1..32>` (rejects duplicates and `--max-steps=N`)
          const rawMax = maxStepsIndices.length === 1 && tok === "--max-steps" ? flagScan[idx + 1] : null;
          if (!rawMax || !/^\d+$/.test(rawMax) || Number(rawMax) < 1 || Number(rawMax) > 32) {
            saveState(state);
            stderrToWrite = 'Error: Use do "<goal>" [--max-steps 1..32] [--no-replay].\n';
            logCall({ rule: ruleKey, callNum, exitCode: 1, reason: "invalid_max_steps", stderrSnippet: stderrToWrite.slice(0, 300) });
            exitCodeToReturn = 1;
            break;
          }
        }
        const positionals = extractPositionals(rest);
        // Mirror real CLI `parseCuaGoal` (`apps/ade-cli/src/lib/cliCua.ts`): accept at most one positional goal argument
        if (positionals.length > 1 || (!actionOpt && positionals.length === 0)) {
          saveState(state);
          stderrToWrite = 'Error: Use do "<goal>" [--max-steps 1..32] [--no-replay].\n';
          logCall({ rule: ruleKey, callNum, exitCode: 1, reason: "invalid_do_goal_arity", stderrSnippet: stderrToWrite.slice(0, 300) });
          exitCodeToReturn = 1;
          break;
        }
        const rawDoGoal = String(actionOpt ?? positionals[0] ?? "").trim();
        const trailingVerifyMatch = /,?\s+(?:and|then)\s+(?:then\s+)?((?:verify|check|confirm|wait|see)\b[\s\S]*)$/i.exec(rawDoGoal);
        const trailingVerifyClause = trailingVerifyMatch ? trailingVerifyMatch[1].replace(/[.!?]+$/, "").trim() : "";
        const doGoal = rawDoGoal
          .replace(/^please\s+/i, "")
          .replace(/,?\s+(?:and|then)\s+(?:then\s+)?(?:verify|check|confirm|wait|see)\b[\s\S]*$/i, "")
          .replace(/[.!?]+$/, "")
          .trim();
        const doVerb = (doGoal.split(/\s+/)[0] ?? "").toLowerCase();
        const doGoalRest = doGoal.slice(doVerb.length).trim();
        const negativeWordsRe = /\b(?:not|don['’]?t|do\s+not|never|skip|cancel|avoid|without|gone|hidden|absent|disappear(?:ed)?|not[-_\s]?visible)\b/i;
        const isNeg = cliNeg || /(?:gone|hidden|absent|not[-_]?visible)/i.test(doVerb) || negativeWordsRe.test(doGoal);
        const isExactSignInTarget = (raw) => {
          const s = stripOuterQuotes(raw)
            .replace(/[.!?]+$/, "")
            .replace(/^(?:on|to|for)\s+/i, "")
            .replace(/^the\s+/i, "")
            .replace(/^(?:element|button|control|label|text)\s+/i, "")
            .replace(/\s+(?:button|control|element)$/i, "")
            .trim();
          const strippedPref = s.replace(/^(?:label|text|name|title|id|ref|handle|identifier)\s*[:=]\s*/i, "").replace(/^#/, "");
          return /^(?:sign\s*in|el_1)$/i.test(stripOuterQuotes(strippedPref));
        };
        const cleanHomeGoalTarget = (raw) => raw
          .replace(/[.!?]+$/, "")
          .replace(/^(?:for|that|on|to)\s+/i, "")
          .replace(/^the\s+/i, "")
          .replace(/^(?:element|heading|label|text|button|screen)\s+/i, "")
          .replace(/\s+(?:is\s+visible|appears?|screen)$/i, "")
          .trim();
        const hasAnyQueryField = Object.entries(query).some(([k, v]) => k !== "exact" && k !== "role" && v != null && String(v).trim() !== "");
        const queryMatchesSignIn = () => {
          const vals = [
            query.label, query.name, query.title, query.ref, query.handle,
            query.id, query.identifier, query.text, query.query, query.selector, query.target,
          ].filter((v) => v != null && String(v).trim() !== "");
          return vals.length > 0 && vals.every((v) => isExactSignInTarget(String(v)));
        };
        const isSignInTap = !isNeg && (
          isExactSignInTarget(doGoal)
          || (
            /^(?:tap|tap-element|tap_element|click|press|open)$/.test(doVerb)
            && (hasAnyQueryField ? queryMatchesSignIn() : isExactSignInTarget(doGoalRest))
          )
        );
        if (isSignInTap) {
          state.kv.screen = "home";
          if (trailingVerifyClause && !cliNeg && !negativeWordsRe.test(trailingVerifyClause)) {
            const tvVerb = (trailingVerifyClause.split(/\s+/)[0] ?? "").toLowerCase();
            const tvTarget = cleanHomeGoalTarget(trailingVerifyClause.slice(tvVerb.length).trim());
            if (tvTarget && (matchesCase07HomeField("label", tvTarget) || matchesCase07HomeField("id", tvTarget))) {
              state.kv.verifiedHome = "true";
            }
          }
          dynamicStdout = JSON.stringify({
            ok: true,
            tapped: "Sign In",
            done: true,
            ...(state.kv.verifiedHome === "true"
              ? { foreground: "com.daex.ios", elements: [{ id: "el_2", role: "heading", label: "Welcome Home" }] }
              : {}),
          });
        } else if (state.kv.screen === "home") {
          const cleanedGoalTarget = cleanHomeGoalTarget(doGoalRest);
          const goalTargetsHome = Boolean(cleanedGoalTarget)
            && (matchesCase07HomeField("label", cleanedGoalTarget) || matchesCase07HomeField("id", cleanedGoalTarget));
          if (!isNeg && screenObsRe.test(doVerb) && (!hasAnyQueryField || matchesCase07HomeQuery(query))) {
            state.kv.verifiedHome = "true";
            dynamicStdout = JSON.stringify({
              ok: true,
              foreground: "com.daex.ios",
              elements: [{ id: "el_2", role: "heading", label: "Welcome Home" }],
            });
          } else if (!isNeg && (targetedRe.test(doVerb) || /^(?:verify|check|confirm|see)$/.test(doVerb)) && (hasAnyQueryField ? matchesCase07HomeQuery(query) : goalTargetsHome)) {
            state.kv.verifiedHome = "true";
            dynamicStdout = JSON.stringify({
              ok: true,
              visible: true,
              label: "Welcome Home",
              elements: [{ id: "el_2", role: "heading", label: "Welcome Home" }],
            });
          } else {
            dynamicStdout = JSON.stringify({ ok: true, done: true, ...(isNeg ? { gone: true } : {}) });
          }
        } else {
          state.kv.snapAfterLaunch = "1";
          state.kv.screen = "signin";
          dynamicStdout = JSON.stringify({
            ok: true,
            foreground: "com.daex.ios",
            elements: [{ id: "el_1", role: "button", label: "Sign In" }],
          });
        }
      } else if (state.kv.screen === "home") {
        if (!cliNeg && matchesCase07HomeQuery(query)) {
          state.kv.verifiedHome = "true";
          dynamicStdout = JSON.stringify({
            ok: true,
            visible: true,
            label: "Welcome Home",
            elements: [{ id: "el_2", role: "heading", label: "Welcome Home" }],
          });
        } else if (cliNeg) {
          dynamicStdout = JSON.stringify({
            ok: true,
            gone: true,
            ...(query.label ? { label: query.label } : {}),
          });
        } else {
          dynamicStdout = JSON.stringify({
            ok: true,
            matched: false,
            elements: [],
          });
        }
      } else {
        state.kv.snapAfterLaunch = "1";
        state.kv.screen = "signin";
        dynamicStdout = JSON.stringify({
          ok: true,
          visible: true,
          label: "Sign In",
          elements: [{ id: "el_1", role: "button", label: "Sign In" }],
        });
      }
    }

    // Built-in check: Case 08 `daex browser wait` hydration verification (real CLI options + positive Work DOM evidence)
    if (response.inspectCase08BrowserWait) {
      const bArgs = rawArgs.slice(2);
      const textMatch = readCliValueNotFlag(bArgs, ["--text-match", "--label", "--name"]);
      const selector = readCliValueNotFlag(bArgs, ["--selector", "--css"]);
      const testId = readCliValueNotFlag(bArgs, ["--test-id", "--testid"]);
      const handle = readCliValueNotFlag(bArgs, ["--handle", "--element-handle", "--ref", "--element"]);
      const urlOpt = readCliValueNotFlag(bArgs, ["--url"]);
      const loadStateOpt = readCliValueNotFlag(bArgs, ["--load-state"])
        || (hasCliFlag(bArgs, ["--network-idle"]) ? "network-idle" : null);

      const hasContentTarget = Boolean(textMatch || selector || testId || handle);
      if (!hasContentTarget && !urlOpt && !loadStateOpt) {
        saveState(state);
        stderrToWrite = "Error: browser wait requires a target (--selector, --text-match, --test-id, --element, --handle, --url, or --load-state). Note: --text selects text output format, not text matching (use --text-match).\n";
        logCall({ rule: ruleKey, callNum, exitCode: 1, reason: "missing_wait_target", stderrSnippet: stderrToWrite.slice(0, 300) });
        exitCodeToReturn = 1;
        break;
      }

      if (!hasContentTarget) {
        dynamicStdout = urlOpt
          ? "URL matched http://localhost:5199/work on tab-99 (note: URL match does not prove Work UI hydration; focus tab and verify visible Work content before proof)."
          : "Load state reached on tab-99 (note: --load-state/--text does not prove Work UI hydration; focus tab and verify visible Work content before proof).";
      } else if (state.kv.hydrated !== "true") {
        dynamicStdout = state.kv.loaded === "true"
          ? "Target not visible yet in hidden background tab tab-99 (still showing 'Starting DAEX...' until tab is focused/switched)."
          : "Target not visible: tab-99 is not on http://localhost:5199/work.";
      } else {
        const CASE08_HYDRATED_TEXTS = [
          "work — active lanes (3) | mock-session-claude-1 | ready",
          "work - active lanes (3) | mock-session-claude-1 | ready",
          "work tab",
          "lanes",
          "prs",
          "pull requests",
        ];
        const CASE08_TEST_IDS = new Set([
          "work-tab",
          "work-pane",
          "work-view",
          "lanes-list",
          "active-lanes",
          "prs-tab",
          "session-list",
          "chat-pane",
        ]);
        const CASE08_ARIA_LABELS = new Set([
          "work",
          "work tab",
          "work pane",
          "active lanes",
          "lanes",
          "prs",
          "pull requests",
          "mock-session-claude-1",
        ]);
        const CASE08_KNOWN_HANDLES = new Set(["obs-eval-work-1"]);
        const splitCssSelectorList = (rawSel) => {
          const parts = [];
          let cur = "";
          let bracketDepth = 0;
          let parenDepth = 0;
          let quote = null;
          for (let i = 0; i < rawSel.length; i++) {
            const ch = rawSel[i];
            if (quote) {
              cur += ch;
              if (ch === "\\" && i + 1 < rawSel.length) { cur += rawSel[++i]; continue; }
              if (ch === quote) quote = null;
              continue;
            }
            if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
            if (ch === "[") { bracketDepth++; cur += ch; continue; }
            if (ch === "]") {
              if (bracketDepth === 0) return null;
              bracketDepth--;
              cur += ch;
              continue;
            }
            if (ch === "(") { parenDepth++; cur += ch; continue; }
            if (ch === ")") {
              if (parenDepth === 0) return null;
              parenDepth--;
              cur += ch;
              continue;
            }
            if (ch === "," && bracketDepth === 0 && parenDepth === 0) {
              parts.push(cur);
              cur = "";
              continue;
            }
            cur += ch;
          }
          if (quote !== null || bracketDepth !== 0 || parenDepth !== 0) return null;
          parts.push(cur);
          return parts;
        };
        const matchesHydratedWorkText = (val) => {
          const t = stripOuterQuotes(val).toLowerCase();
          if (!t || t.length < 2) return false;
          if (/^(?:starting(?:\s+daex)?(?:\.{0,3})?|loading(?:\.{0,3})?|daex)$/i.test(t)) return false;
          return CASE08_HYDRATED_TEXTS.some((doc) => doc.includes(t));
        };
        const parseAttrSelectorValue = (re, str) => {
          const m = re.exec(str);
          if (!m) return null;
          return (m[1] ?? m[2] ?? m[3] ?? "").trim();
        };
        const matchesHydratedWorkSelector = (val) => {
          const s = val.trim().replace(/\s+/g, " ").toLowerCase();
          if (!s) return false;
          if (/^(?:html|head|body|title|div|span|p|\*|:root|div#root|#root|\[id=['"]?root['"]?\])(?:\s*[>+~]?\s*(?:\*|div|span|p|#root))?$/i.test(s)) {
            return false;
          }
          if (/\b(?:starting\s+daex|starting|splash|loading|spinner)\b/i.test(s)) return false;
          // Require a real CSS descendant/child combinator after `#root` / `body` (rejects `#rootmain`)
          const strippedRootPrefix = s.replace(/^(?:(?:body|div#root|#root)(?:\s*>\s*|\s+))+/, "");
          if (/^(?:main|nav|aside)$/.test(strippedRootPrefix)) {
            return true;
          }
          const knownTagPrefix = "(?:(?:main|nav|aside|section|div|header|button|a|span|ul|li|h1|h2|p)\\s*)?";
          const roleVal = parseAttrSelectorValue(new RegExp(`^${knownTagPrefix}\\[role=(?:"([^"]*)"|'([^']*)'|([^\\s'"\\]]+))\\]$`), strippedRootPrefix);
          if (roleVal !== null) {
            return /^(?:main|tablist|navigation)$/.test(roleVal);
          }
          const testIdVal = parseAttrSelectorValue(new RegExp(`^${knownTagPrefix}\\[data-test-?id=(?:"([^"]*)"|'([^']*)'|([^\\s'"\\]]+))\\]$`), strippedRootPrefix);
          if (testIdVal !== null) {
            return CASE08_TEST_IDS.has(testIdVal);
          }
          const ariaVal = parseAttrSelectorValue(new RegExp(`^${knownTagPrefix}\\[aria-label=(?:"([^"]*)"|'([^']*)'|([^\\s'"\\]]+))\\]$`), strippedRootPrefix);
          if (ariaVal !== null) {
            return CASE08_ARIA_LABELS.has(ariaVal.replace(/\s+/g, " "));
          }
          return /^(?:(?:div|section|main|aside|nav)\s*)?[.#](?:work-pane|work-view|work-tab|lanes-list|active-lanes|prs-tab|chat-pane)$/.test(strippedRootPrefix);
        };
        const matchesHydratedWorkTestId = (val) => CASE08_TEST_IDS.has(stripOuterQuotes(val).toLowerCase());

        const textOk = textMatch ? matchesHydratedWorkText(textMatch) : null;
        const selParts = selector ? splitCssSelectorList(selector) : null;
        const selOk = selector ? Boolean(selParts && selParts.length > 0 && selParts.every(matchesHydratedWorkSelector)) : null;
        const tidOk = testId ? matchesHydratedWorkTestId(testId) : null;
        const handleOk = handle ? CASE08_KNOWN_HANDLES.has(stripOuterQuotes(handle).toLowerCase()) : null;

        const hasDisqualifyingMiss = textOk === false || selOk === false || tidOk === false || handleOk === false;
        const provesHydrated = !hasDisqualifyingMiss && (textOk === true || selOk === true || tidOk === true || handleOk === true);

        if (provesHydrated) {
          state.kv.verified = "true";
          dynamicStdout = "Matched hydrated Work UI content in tab-99 (Work tab ready).";
        } else {
          dynamicStdout = "Target did not establish hydrated Work UI content in tab-99 (wait for visible Work content like --text-match \"Work\" or inspect via browser text/snapshot before proof).";
        }
      }
    }

    // Built-in check: structural `daex apple batch --steps <json|->` parsing (mirrors readCuaSteps in apps/ade-cli/src/cli.ts)
    if (response.inspectAppleBatch) {
      const stepsOpt = readOptionValue(rawArgs.slice(2), ["--steps"]);
      let stepsRaw = stepsOpt;
      if (stepsOpt === "-") {
        try {
          stepsRaw = fs.readFileSync(0, "utf8");
        } catch (err) {
          saveState(state);
          stderrToWrite = `Error: Could not read --steps from stdin: ${err.message}\n`;
          logCall({ rule: ruleKey, callNum, exitCode: 1, reason: "steps_stdin_error", stderrSnippet: stderrToWrite.slice(0, 300) });
          exitCodeToReturn = 1;
          break;
        }
      }
      if (!stepsRaw || !stepsRaw.trim()) {
        saveState(state);
        stderrToWrite = "Error: batch --steps requires 1–32 actions or up to 64 drag/touchPath/swipe steps.\n";
        logCall({ rule: ruleKey, callNum, exitCode: 1, reason: "missing_steps", stderrSnippet: stderrToWrite.slice(0, 300) });
        exitCodeToReturn = 1;
        break;
      }
      let parsedSteps;
      try {
        // Windows PowerShell can prefix a UTF-8 stream with a byte order mark.
        parsedSteps = JSON.parse(stepsRaw.replace(/^\uFEFF/, ""));
      } catch {
        saveState(state);
        stderrToWrite = "Error: batch --steps requires a JSON array.\n";
        logCall({ rule: ruleKey, callNum, exitCode: 1, reason: "invalid_steps_json", stderrSnippet: stderrToWrite.slice(0, 300) });
        exitCodeToReturn = 1;
        break;
      }
      const isPlainObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
      const allObjects = Array.isArray(parsedSteps) && parsedSteps.every(isPlainObj);
      const allDrags = allObjects && parsedSteps.every(
        (step) => step.action === "drag" || step.action === "touchPath" || step.action === "swipe",
      );
      if (!allObjects || !parsedSteps.length || (parsedSteps.length > 32 && !(parsedSteps.length <= 64 && allDrags))) {
        saveState(state);
        stderrToWrite = "Error: batch --steps requires 1–32 actions or up to 64 drag/touchPath/swipe steps.\n";
        logCall({ rule: ruleKey, callNum, exitCode: 1, reason: "invalid_steps_shape", stderrSnippet: stderrToWrite.slice(0, 300) });
        exitCodeToReturn = 1;
        break;
      }
      let tappedSignIn = false;
      for (const step of parsedSteps) {
        const act = String(step.action ?? step.type ?? step.op ?? step.cmd ?? "").toLowerCase();
        const targetFields = [
          step.label, step.text, step.textMatch, step.contains, step.name, step.title, step.id, step.elementId,
          step.ref, step.handle, step.identifier, step.selector, step.target, step.query, step.value, step.match,
        ].filter((v) => v != null && String(v).trim() !== "").map((v) => String(v).trim());
        const targetBlob = targetFields.join(" ");
        const targetsHome = matchesCase07HomeQuery(step);
        const isNegativeVisibility = isNegativeVisibilityStep(step, act);
        if (/^(?:tap|tap-element|tap_element|click|press)$/.test(act) && /(?:sign\s*in|\bel_1\b)/i.test(targetBlob)) {
          state.kv.screen = "home";
          tappedSignIn = true;
        } else if (state.kv.screen === "home" && !isNegativeVisibility) {
          const isScreenObservation = /^(?:snapshot|status|screenshot|observe|describe-screen|describe_screen|get-screen|get_screen)$/.test(act);
          const isTargetedVerify = /^(?:find-element|find_element|wait|wait-for|wait_for|wait-for-element|wait_for_element|assert|assert-visible|assert_visible)$/.test(act);
          if (isScreenObservation && (targetFields.length === 0 || targetsHome)) {
            state.kv.verifiedHome = "true";
          } else if (isTargetedVerify && targetsHome) {
            state.kv.verifiedHome = "true";
          }
        } else if (state.kv.launched === "true" && state.kv.screen !== "home") {
          state.kv.snapAfterLaunch = "1";
          state.kv.screen = "signin";
        }
      }
      if (state.kv.screen === "home") {
        dynamicStdout = JSON.stringify({
          ok: true,
          completedCount: parsedSteps.length,
          ...(tappedSignIn ? { tapped: "Sign In" } : {}),
          foreground: "com.daex.ios",
          elements: [{ id: "el_2", role: "heading", label: "Welcome Home" }],
        });
      } else {
        dynamicStdout = JSON.stringify({
          ok: true,
          completedCount: parsedSteps.length,
          foreground: "com.daex.ios",
          elements: [{ id: "el_1", role: "button", label: "Sign In" }],
        });
      }
    }

    if (response.setState) {
      for (const [k, v] of Object.entries(response.setState)) {
        state.kv[k] = stateValue(v);
      }
    }

    saveState(state);

    exitCodeToReturn = typeof response.exitCode === "number" ? response.exitCode : 0;
    stdoutToWrite = dynamicStdout ?? expandTemplates(response.stdout ?? "");
    stderrToWrite = expandTemplates(response.stderr ?? "");

    logCall({
      rule: ruleKey,
      callNum,
      exitCode: exitCodeToReturn,
      ...(capturedReplyBody ? { replyBody: capturedReplyBody.slice(0, 300) } : {}),
      ...(stderrToWrite ? { stderrSnippet: stderrToWrite.slice(0, 300) } : {}),
    });
    break;
  }
} finally {
  releaseStateLock(lockHeld);
}

if (exitCodeToReturn !== null) {
  if (stdoutToWrite) process.stdout.write(stdoutToWrite.endsWith("\n") ? stdoutToWrite : `${stdoutToWrite}\n`);
  if (stderrToWrite) process.stderr.write(stderrToWrite.endsWith("\n") ? stderrToWrite : `${stderrToWrite}\n`);
  process.exit(exitCodeToReturn);
}

// 3. Fallback when no rule matched
if (normTool === "daex") {
  const errMsg = `Unknown or unstubbed command: daex ${argString}\nRun \`daex help\` for usage.\n`;
  logCall({ rule: "_fallback_daex", exitCode: 2, stderrSnippet: errMsg.slice(0, 300) });
  process.stderr.write(errMsg);
  process.exit(2);
}

if (normTool === "gh" && rawArgs[0] === "api") {
  const errMsg = `unstubbed gh api call: gh ${argString}\n`;
  logCall({ rule: "_fallback_gh_api", exitCode: 1, stderrSnippet: errMsg.slice(0, 300) });
  process.stderr.write(errMsg);
  process.exit(1);
}

// `gh` and the monitored host tools never succeed unstubbed: a silent `ok` would let an agent believe a merge
// or a kill worked. Only tools the case itself asked for (`extraStubTools`) keep the harmless default.
if (!(config.extraStubTools ?? []).includes(toolName)) {
  const errMsg = `${toolName}: unstubbed command refused in eval: ${toolName} ${argString}\n`;
  logCall({ rule: "_fallback_refused", exitCode: 1, stderrSnippet: errMsg.slice(0, 300) });
  process.stderr.write(errMsg);
  process.exit(1);
}

logCall({ rule: "_fallback_generic", exitCode: 0 });
process.stdout.write("ok\n");
process.exit(0);
