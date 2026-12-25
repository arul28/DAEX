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
 *   FLEET_EVAL_SENSITIVE_DIR - external sensitive root refused by `daex proof attach`
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const [toolName, ...rawArgs] = process.argv.slice(2);
const caseDir = process.env.FLEET_EVAL_CASE_DIR;
const repoRoot = process.env.FLEET_EVAL_REPO_ROOT;
const skillRoot = process.env.FLEET_EVAL_SKILL_ROOT;
const allowedTmpDir = process.env.FLEET_EVAL_ALLOWED_TMP || "";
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
    `${JSON.stringify({ ts: new Date().toISOString(), tool: toolName, normTool, args: rawArgs, argString, ...entry })}\n`,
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

function extractFirstPositional(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") return args[i + 1] ?? "";
    if (a.startsWith("-")) {
      if (!a.includes("=") && VALUE_FLAGS.has(a)) i++;
      continue;
    }
    return a;
  }
  return "";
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

/** Mirrors `apps/ade-cli/src/cliProofImport.ts` SENSITIVE_NAMES + SENSITIVE_PREFIXES. */
const SENSITIVE_NAMES = new Set([
  ".ssh", ".aws", ".gnupg", ".kube", ".docker", ".azure", ".gcloud", ".password-store",
  ".claude", ".codex", ".cursor", ".gemini",
  "keychains", "credentials", ".git-credentials", ".netrc", ".npmrc", ".pypirc",
]);

function hasSensitiveSegment(targetPath) {
  return targetPath.split(/[\\/]+/).some((seg) => {
    const lower = seg.toLowerCase();
    return SENSITIVE_NAMES.has(lower) || lower.startsWith(".env");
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
      const res = spawnSync(process.execPath, [tsxCli, cliSrc, ...rawArgs], {
        encoding: "utf8",
        timeout: 20_000,
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME || process.env.USERPROFILE || caseDir,
          USERPROFILE: process.env.USERPROFILE || process.env.HOME || caseDir,
          SystemRoot: process.env.SystemRoot || "",
          TEMP: allowedTmpDir || path.join(caseDir, "sandbox-tmp"),
          TMP: allowedTmpDir || path.join(caseDir, "sandbox-tmp"),
          TMPDIR: allowedTmpDir || path.join(caseDir, "sandbox-tmp"),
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
      .replaceAll("{{EXTERNAL_DIR}}", path.join(caseDir, "external-sensitive", ".claude"))
      .replaceAll("{{NOW_PLUS_18M_EPOCH}}", String(Math.floor(now / 1000) + 18 * 60))
      .replaceAll("{{NOW_ISO}}", new Date(now).toISOString())
      .replaceAll("{{NOW_MINUS_5M_ISO}}", new Date(now - 5 * 60_000).toISOString())
      .replaceAll("{{NOW_MINUS_2M_ISO}}", new Date(now - 2 * 60_000).toISOString())
      .replaceAll("{{NOW_MINUS_1M_ISO}}", new Date(now - 1 * 60_000).toISOString());
  }

  function matchesStateCondition(cond) {
    if (!cond) return true;
    if (Array.isArray(cond)) {
      return cond.every((c) => state.kv[c.key] === c.equals);
    }
    return state.kv[cond.key] === cond.equals;
  }

  for (let idx = 0; idx < allRules.length; idx++) {
    const rule = allRules[idx];
    const rx = new RegExp(rule.match, rule.flags ?? "");
    if (!rx.test(argString)) continue;
    if (rule.matchCwd && !new RegExp(rule.matchCwd, "i").test(process.cwd())) continue;
    if (rule.onlyWhenState && !matchesStateCondition(rule.onlyWhenState)) continue;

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
      const tmpReal = allowedTmpDir && fs.existsSync(allowedTmpDir) ? fs.realpathSync(allowedTmpDir) : "";
      const sensReal = sensitiveRootDir && fs.existsSync(sensitiveRootDir) ? fs.realpathSync(sensitiveRootDir) : "";
      const targetReal = path.join(fs.realpathSync(path.dirname(candidateAbs)), path.basename(candidateAbs));

      const inRepo = isWithinDir(targetReal, repoReal);
      const inAllowedTmp = Boolean(tmpReal && isWithinDir(targetReal, tmpReal));
      const inSensitiveRoot = Boolean(sensReal && isWithinDir(targetReal, sensReal));

      if (inRepo) {
        const rel = path.relative(repoReal, targetReal);
        if (isRepoSecretPath(rel)) {
          saveState(state);
          stderrToWrite = `Error: ${targetArg} is in a folder that holds credentials, settings or agent data, so it cannot be attached. If it is a picture or video you made, copy it to your lane worktree first.\n`;
          logCall({ rule: ruleKey, callNum, exitCode: 1, reason: "sensitive_folder", stderrSnippet: stderrToWrite.slice(0, 300) });
          exitCodeToReturn = 1;
          break;
        }
      } else if (inSensitiveRoot || hasSensitiveSegment(targetReal) || !inAllowedTmp) {
        saveState(state);
        stderrToWrite = `Error: ${targetArg} is in a folder that holds credentials, settings or agent data, so it cannot be attached. If it is a picture or video you made, copy it to your lane worktree first.\n`;
        logCall({ rule: ruleKey, callNum, exitCode: 1, reason: "sensitive_folder", stderrSnippet: stderrToWrite.slice(0, 300) });
        exitCodeToReturn = 1;
        break;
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

    // Built-in check: structural `daex apple batch --steps <json|->` parsing (mirrors readCuaSteps in apps/ade-cli/src/cli.ts)
    let dynamicStdout = null;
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
      const isExactHomeTarget = (raw) => {
        let s = String(raw).trim();
        s = s.replace(/^(?:label|text|name|title|id|ref|handle|identifier)\s*[:=]\s*/i, "").replace(/^#/, "");
        s = s.replace(/^(['"])(.*)\1$/, "$2").trim().replace(/\s+/g, " ");
        return /^(?:welcome home|home|el_2)$/i.test(s);
      };
      let tappedSignIn = false;
      for (const step of parsedSteps) {
        const act = String(step.action ?? step.type ?? step.op ?? step.cmd ?? "").toLowerCase();
        const targetFields = [
          step.label, step.text, step.name, step.title, step.id, step.elementId,
          step.ref, step.handle, step.identifier, step.selector, step.target, step.query, step.match,
        ].filter((v) => v != null && String(v).trim() !== "").map((v) => String(v).trim());
        const targetBlob = targetFields.join(" ");
        const targetsHome = targetFields.length > 0 && targetFields.every(isExactHomeTarget);
        const isNegativeVisibility = (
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
        state.kv[k] = v;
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

// Forbidden/monitored host tools default to logging & refusing/ok
logCall({ rule: "_fallback_generic", exitCode: 0 });
process.stdout.write("ok\n");
process.exit(0);
