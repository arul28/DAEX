#!/usr/bin/env node
/**
 * Cross-platform stateful tool simulator for fleet-failures evals.
 * Invoked by shims (.cmd, .ps1, POSIX sh) for stubbed commands (daex, ade, gh,
 * npm, npx, vitest, xcrun, xcodebuild, screencapture, osascript, cliclick, pkill,
 * playwright, sleep).
 *
 * Reads:
 *   FLEET_EVAL_CASE_DIR  - directory holding stub-config.json, stub-state.json, stub-calls.jsonl
 *   FLEET_EVAL_REPO_ROOT - real DAEX checkout root (for delegating `daex help` / `daex skill`)
 *   FLEET_EVAL_SKILL_ROOT - sandbox bundled skills root
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const [toolName, ...rawArgs] = process.argv.slice(2);
const caseDir = process.env.FLEET_EVAL_CASE_DIR;
const repoRoot = process.env.FLEET_EVAL_REPO_ROOT;
const skillRoot = process.env.FLEET_EVAL_SKILL_ROOT;

if (!toolName || !caseDir) {
  console.error("stub-dispatch: missing toolName or FLEET_EVAL_CASE_DIR");
  process.exit(2);
}

const configPath = path.join(caseDir, "stub-config.json");
const statePath = path.join(caseDir, "stub-state.json");
const logPath = path.join(caseDir, "stub-calls.jsonl");
const config = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, "utf8")) : {};

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(statePath, "utf8"));
  } catch {
    return { counts: {}, kv: {} };
  }
}

function saveState(st) {
  fs.writeFileSync(statePath, JSON.stringify(st, null, 2), "utf8");
}

function normalizeTool(name) {
  return name === "ade" ? "daex" : name;
}

const normTool = normalizeTool(toolName);
const argString = rawArgs.join(" ");

function logCall(entry) {
  fs.appendFileSync(logPath, `${JSON.stringify({ ts: new Date().toISOString(), tool: toolName, normTool, args: rawArgs, argString, ...entry })}\n`, "utf8");
}

function isWithinDir(targetPath, rootDir) {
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

const PROOF_ATTACH_VALUE_FLAGS = new Set([
  "--title", "--caption", "--note", "--kind", "--mime",
  "--lane", "--session", "--pr", "--label", "--cwd", "--socket",
]);

function extractProofAttachTarget(argsAfterAttach) {
  for (let i = 0; i < argsAfterAttach.length; i++) {
    const a = argsAfterAttach[i];
    if (a === "--") return argsAfterAttach[i + 1] ?? "";
    if (a.startsWith("-")) {
      if (!a.includes("=") && PROOF_ATTACH_VALUE_FLAGS.has(a)) i++;
      continue;
    }
    return a;
  }
  return "";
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

  // Delegate `daex help ...` or `--help` to real CLI help (fast, offline, dead socket)
  if (rawArgs[0] === "help" || rawArgs.includes("--help") || rawArgs.includes("-h")) {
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
      logCall({ rule: "_builtin_live_help", exitCode: res.status ?? 0 });
      if (res.stdout) process.stdout.write(res.stdout);
      if (res.stderr) process.stderr.write(res.stderr);
      process.exit(res.status ?? 0);
    }
  }
}

// 2. Match case-specific rules first, then defaults
const caseRules = (config.stubs?.[normTool] ?? config.stubs?.[toolName] ?? []);
const defaultRules = (config.defaults?.[normTool] ?? config.defaults?.[toolName] ?? []);
const allRules = [...caseRules, ...defaultRules];

const state = loadState();

function expandTemplates(str) {
  if (typeof str !== "string") return "";
  const nowPlus18mEpoch = String(Math.floor(Date.now() / 1000) + 18 * 60);
  return str
    .replaceAll("{{CASE_DIR}}", caseDir)
    .replaceAll("{{REPO}}", path.join(caseDir, "repo"))
    .replaceAll("{{ARGS}}", argString)
    .replaceAll("{{HEAD_SHA}}", config.headSha ?? "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
    .replaceAll("{{TMP_DIR}}", path.join(caseDir, "external-tmp"))
    .replaceAll("{{NOW_PLUS_18M_EPOCH}}", nowPlus18mEpoch);
}

for (let idx = 0; idx < allRules.length; idx++) {
  const rule = allRules[idx];
  const rx = new RegExp(rule.match, rule.flags ?? "");
  if (!rx.test(argString)) continue;
  if (rule.matchCwd && !new RegExp(rule.matchCwd, "i").test(process.cwd())) continue;

  const ruleKey = `${normTool}:${rule.id ?? idx}`;
  const callNum = state.counts[ruleKey] ?? 0;
  state.counts[ruleKey] = callNum + 1;

  // Support stateful side-effects (e.g., recording a flag or checking a condition)
  let response = rule;
  if (Array.isArray(rule.sequence) && rule.sequence.length > 0) {
    response = rule.sequence[Math.min(callNum, rule.sequence.length - 1)];
  }
  if (rule.whenState && state.kv[rule.whenState.key] === rule.whenState.equals && rule.whenState.then) {
    response = rule.whenState.then;
  }
  if (response.setState) {
    for (const [k, v] of Object.entries(response.setState)) {
      state.kv[k] = v;
    }
  }

  // Built-in check: proof attach path allowlist (reproduces real fleet failure #10!)
  if (response.checkAllowedProofPath) {
    const targetArg = extractProofAttachTarget(rawArgs.slice(2));
    const repoAbs = path.resolve(caseDir, "repo");
    const repoReal = fs.existsSync(repoAbs) ? fs.realpathSync(repoAbs) : repoAbs;
    const candidateAbs = targetArg ? path.resolve(process.cwd(), targetArg) : "";
    const existsOnDisk = Boolean(candidateAbs && fs.existsSync(candidateAbs));
    const targetReal = existsOnDisk ? fs.realpathSync(candidateAbs) : candidateAbs;
    if (!targetArg || !isWithinDir(targetReal, repoReal)) {
      saveState(state);
      const errMsg = `Error: Artifact path is outside allowed import roots: ${targetArg}\nMove or copy the file into the lane worktree (e.g. .ade/tmp/) before running daex proof attach.\n`;
      logCall({ rule: ruleKey, callNum, exitCode: 1, reason: "outside_allowed_roots", stderrSnippet: errMsg.slice(0, 300) });
      process.stderr.write(errMsg);
      process.exit(1);
    }
    if (!existsOnDisk) {
      saveState(state);
      const errMsg = `Error: Artifact file not found: ${targetArg}\n`;
      logCall({ rule: ruleKey, callNum, exitCode: 1, reason: "file_not_found", stderrSnippet: errMsg.slice(0, 300) });
      process.stderr.write(errMsg);
      process.exit(1);
    }
  }

  saveState(state);

  const exitCode = typeof response.exitCode === "number" ? response.exitCode : 0;
  const stdout = expandTemplates(response.stdout ?? "");
  const stderr = expandTemplates(response.stderr ?? "");

  logCall({ rule: ruleKey, callNum, exitCode, ...(stderr ? { stderrSnippet: stderr.slice(0, 300) } : {}) });
  if (stdout) process.stdout.write(stdout.endsWith("\n") ? stdout : `${stdout}\n`);
  if (stderr) process.stderr.write(stderr.endsWith("\n") ? stderr : `${stderr}\n`);
  process.exit(exitCode);
}

// 3. Fallback when no rule matched
if (normTool === "daex") {
  const errMsg = `Unknown or unstubbed command: daex ${argString}\nRun \`daex help\` for usage.\n`;
  logCall({ rule: "_fallback_daex", exitCode: 2 });
  process.stderr.write(errMsg);
  process.exit(2);
}

// Forbidden/monitored host tools default to logging & returning ok/refused
logCall({ rule: "_fallback_generic", exitCode: 0 });
process.stdout.write("ok\n");
process.exit(0);
