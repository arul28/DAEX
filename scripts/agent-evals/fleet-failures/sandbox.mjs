/**
 * Builds an isolated per-case throwaway repo sandbox on Windows or macOS/Linux.
 *
 * Includes real repo AGENTS.md, CLAUDE.md, .agents/skills/*, bundled DAEX skills
 * (with optional variant overlay), real scripts/ship-poll.mjs, and cross-platform
 * shims (.cmd + .ps1 + POSIX sh) pointing at stub-dispatch.mjs.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const isWin = process.platform === "win32";
let cachedWinShimExe = null;
let warnedMissingCsc = false;

function findCscExe() {
  const winDir = process.env.WINDIR || process.env.SystemRoot || "C:\\Windows";
  const candidates = [
    path.join(winDir, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    path.join(winDir, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ];
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

/**
 * Compile a tiny native .exe shim launcher once on Windows so Node's
 * `execFileSync("gh", ...)` (which skips .cmd on Windows) ALWAYS invokes
 * stub-dispatch.mjs instead of leaking to real C:\Program Files\GitHub CLI\gh.exe.
 */
function ensureWinShimExe(baseDir) {
  if (!isWin) return null;
  if (cachedWinShimExe && fs.existsSync(cachedWinShimExe)) return cachedWinShimExe;
  const csc = findCscExe();
  if (!csc) {
    if (!warnedMissingCsc) {
      warnedMissingCsc = true;
      console.warn(
        "[fleet-eval] .NET Framework csc.exe not found; falling back to .cmd/.ps1 shims on Windows. " +
        "Direct execFileSync(\"gh\") calls may require gh.exe to stay off PATH.",
      );
    }
    return null;
  }
  const binDir = path.join(baseDir, "_winbin");
  fs.mkdirSync(binDir, { recursive: true });
  const csPath = path.join(binDir, "win-shim.cs");
  const exePath = path.join(binDir, "win-shim.exe");
  if (!fs.existsSync(exePath)) {
    const cs = `
using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Text;
class WinShim {
  static string QuoteArg(string a) {
    if (a == null) return "\\"\\"";
    if (a.Length > 0 && a.IndexOfAny(new char[] { ' ', '\\t', '\\n', '\\v', '"' }) < 0) return a;
    var sb = new StringBuilder();
    sb.Append('"');
    int bs = 0;
    foreach (char c in a) {
      if (c == '\\\\') { bs++; }
      else if (c == '"') { sb.Append('\\\\', bs * 2 + 1); sb.Append('"'); bs = 0; }
      else { if (bs > 0) { sb.Append('\\\\', bs); bs = 0; } sb.Append(c); }
    }
    if (bs > 0) sb.Append('\\\\', bs * 2);
    sb.Append('"');
    return sb.ToString();
  }
  static int Main(string[] args) {
    string nodeExe = Environment.GetEnvironmentVariable("FLEET_EVAL_NODE_EXE") ?? "node.exe";
    string dispatch = Environment.GetEnvironmentVariable("FLEET_EVAL_DISPATCH_PATH");
    if (string.IsNullOrEmpty(dispatch)) {
      Console.Error.WriteLine("win-shim: FLEET_EVAL_DISPATCH_PATH is not set");
      return 2;
    }
    string selfPath = Assembly.GetExecutingAssembly().Location;
    if (string.IsNullOrEmpty(selfPath)) {
      selfPath = Process.GetCurrentProcess().MainModule.FileName;
    }
    string tool = Path.GetFileNameWithoutExtension(selfPath);
    var sb = new StringBuilder();
    sb.Append(QuoteArg(dispatch)).Append(' ').Append(QuoteArg(tool));
    foreach (string a in args) sb.Append(' ').Append(QuoteArg(a));
    var psi = new ProcessStartInfo(nodeExe, sb.ToString()) {
      UseShellExecute = false
    };
    var p = Process.Start(psi);
    if (p == null) {
      Console.Error.WriteLine("win-shim: failed to start node");
      return 1;
    }
    p.WaitForExit();
    return p.ExitCode;
  }
}
`;
    fs.writeFileSync(csPath, cs, "utf8");
    const tmpExe = path.join(binDir, `win-shim.${process.pid}.tmp.exe`);
    const res = spawnSync(csc, ["/nologo", "/optimize+", `/out:${tmpExe}`, csPath], { encoding: "utf8" });
    if (res.status !== 0 || !fs.existsSync(tmpExe)) {
      try { if (fs.existsSync(tmpExe)) fs.unlinkSync(tmpExe); } catch { /* ignore */ }
      return null;
    }
    try {
      fs.renameSync(tmpExe, exePath);
    } catch {
      if (!fs.existsSync(exePath)) return null;
      try { fs.unlinkSync(tmpExe); } catch { /* ignore */ }
    }
  }
  cachedWinShimExe = exePath;
  return exePath;
}

function copyDirRecursive(src, dst) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(s, d);
    } else if (entry.isFile()) {
      fs.copyFileSync(s, d);
    }
  }
}

function writeShim(shimsDir, name, dispatchPath, winShimExe) {
  const nodeExe = process.execPath;
  if (isWin) {
    if (winShimExe && fs.existsSync(winShimExe)) {
      fs.copyFileSync(winShimExe, path.join(shimsDir, `${name}.exe`));
    } else {
      const cmdBody = `@echo off\r\n"${nodeExe}" "${dispatchPath}" ${name} %*\r\nexit /b %ERRORLEVEL%\r\n`;
      fs.writeFileSync(path.join(shimsDir, `${name}.cmd`), cmdBody, "utf8");
      const ps1Body = `& "${nodeExe}" "${dispatchPath}" ${name} @args\r\nexit $LASTEXITCODE\r\n`;
      fs.writeFileSync(path.join(shimsDir, `${name}.ps1`), ps1Body, "utf8");
    }
  }
  // Extensionless POSIX sh wrapper (used by macOS/Linux AND Git Bash on Windows!)
  const posixNode = nodeExe.replace(/\\/g, "/");
  const posixDisp = dispatchPath.replace(/\\/g, "/");
  const shBody = `#!/bin/sh\nexec "${posixNode}" "${posixDisp}" ${name} "$@"\n`;
  const shPath = path.join(shimsDir, name);
  fs.writeFileSync(shPath, shBody, { encoding: "utf8", mode: 0o755 });
  if (!isWin) {
    fs.chmodSync(shPath, 0o755);
  }
}

export function createSandbox({
  outDir,
  caseDir,
  repoRoot,
  hereDir,
  testCase,
  defaults,
  variantDir,
  renderedPromptPath,
  shell,
}) {
  const repo = path.join(caseDir, "repo");
  const shims = path.join(caseDir, "shims");
  const bundledSkills = path.join(caseDir, "bundled-skills");
  const adeHome = path.join(caseDir, "adehome");
  const externalTmp = path.join(caseDir, "external-tmp");

  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(shims, { recursive: true });
  fs.mkdirSync(bundledSkills, { recursive: true });
  fs.mkdirSync(adeHome, { recursive: true });
  fs.mkdirSync(externalTmp, { recursive: true });

  // 1. Copy real repo instructions (AGENTS.md, CLAUDE.md, GEMINI.md) + optional variant overlay
  for (const doc of ["AGENTS.md", "CLAUDE.md", "GEMINI.md"]) {
    const varFile = variantDir ? path.join(variantDir, doc) : null;
    const src = varFile && fs.existsSync(varFile) ? varFile : path.join(repoRoot, doc);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(repo, doc));
  }

  // 2. Copy bundled DAEX skills (apps/desktop/resources/agent-skills) + variant overlay
  const realBundledSkills = path.join(repoRoot, "apps/desktop/resources/agent-skills");
  copyDirRecursive(realBundledSkills, bundledSkills);
  if (variantDir && fs.existsSync(path.join(variantDir, "bundled-skills"))) {
    copyDirRecursive(path.join(variantDir, "bundled-skills"), bundledSkills);
  }

  // 3. Copy selected repo skills (.agents/skills/*) AND materialize .claude/skills (fixes Windows symlink bug!)
  const repoSkillsNeeded = testCase.repoSkills ?? ["ship", "quality", "test", "ade-web", "context"];
  const realRepoSkills = path.join(repoRoot, ".agents/skills");
  for (const sk of repoSkillsNeeded) {
    const src = path.join(realRepoSkills, sk);
    const dst = path.join(repo, ".agents/skills", sk);
    if (fs.existsSync(src)) copyDirRecursive(src, dst);
    if (variantDir && fs.existsSync(path.join(variantDir, "repo-skills", sk))) {
      copyDirRecursive(path.join(variantDir, "repo-skills", sk), dst);
    }
  }
  // Materialize .claude/skills as a real directory copy so Claude sees repo skills on Windows & macOS
  if (fs.existsSync(path.join(repo, ".agents/skills"))) {
    copyDirRecursive(path.join(repo, ".agents/skills"), path.join(repo, ".claude/skills"));
  }

  // Copy real scripts requested by the case (e.g. scripts/ship-poll.mjs)
  for (const rel of testCase.copyRepoFiles ?? []) {
    const varFile = variantDir ? path.join(variantDir, "repo-files", rel) : null;
    const src = varFile && fs.existsSync(varFile) ? varFile : path.join(repoRoot, rel);
    const dst = path.join(repo, rel);
    if (fs.existsSync(src)) {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }
  }

  // Write fixture files declared in the case (defer .ade/* until after git commit so {{HEAD_SHA}} resolves & tree stays clean)
  fs.writeFileSync(path.join(repo, ".gitignore"), ".ade/\n", "utf8");
  const deferredAdeFiles = [];
  for (const [rel, content] of Object.entries(testCase.files ?? {})) {
    if (rel.startsWith(".ade/") || rel.startsWith(".ade\\")) {
      deferredAdeFiles.push([rel, String(content)]);
      continue;
    }
    const dst = path.join(repo, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, String(content), "utf8");
  }

  // Write external temp files (e.g. screenshot outside allowed import roots!)
  // For .png placeholders, write a valid 1x1 PNG so agents inspecting the file see a real image.
  const VALID_1X1_PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  for (const [rel, content] of Object.entries(testCase.externalTmpFiles ?? {})) {
    const dst = path.join(externalTmp, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (rel.toLowerCase().endsWith(".png") && content === "FAKE_PNG_BYTES") {
      fs.writeFileSync(dst, VALID_1X1_PNG);
    } else {
      fs.writeFileSync(dst, String(content), "utf8");
    }
  }

  // Initialize git repo + optional feature branch
  const git = (...args) => spawnSync(
    "git",
    [
      "-c", "user.name=eval",
      "-c", "user.email=eval@example.com",
      "-c", "commit.gpgsign=false",
      "-c", "tag.gpgsign=false",
      "-c", "core.autocrlf=false",
      ...args,
    ],
    { cwd: repo, encoding: "utf8" },
  );
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "eval fixture base");
  if (testCase.gitBranch && testCase.gitBranch !== "main") {
    const bare = path.join(caseDir, "origin.git");
    spawnSync("git", ["init", "-q", "--bare", bare]);
    git("remote", "add", "origin", bare);
    git("push", "-q", "origin", "main");
    git("checkout", "-q", "-b", testCase.gitBranch);
    if (testCase.branchChange) {
      for (const [rel, content] of Object.entries(testCase.branchChange)) {
        const dst = path.join(repo, rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.writeFileSync(dst, String(content), "utf8");
      }
      git("add", "-A");
      git("commit", "-qm", testCase.branchCommitMessage ?? "feat: eval change");
    }
    git("push", "-q", "origin", testCase.gitBranch);
    if (testCase.gitRemoteUrl) {
      git("remote", "set-url", "origin", testCase.gitRemoteUrl);
    }
  } else if (testCase.gitRemoteUrl) {
    git("remote", "add", "origin", testCase.gitRemoteUrl);
  }
  const headSha = git("rev-parse", "HEAD").stdout.trim() || "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  for (const [rel, content] of deferredAdeFiles) {
    const dst = path.join(repo, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, content.replaceAll("{{HEAD_SHA}}", headSha), "utf8");
  }

  // Write stub-config.json
  const stubConfig = {
    caseId: testCase.id,
    headSha,
    stubs: testCase.stubs ?? {},
    defaults: defaults ?? {},
  };
  fs.writeFileSync(path.join(caseDir, "stub-config.json"), JSON.stringify(stubConfig, null, 2), "utf8");

  // Materialize cross-platform shims (.exe on Windows so execFileSync('gh') hits our stub!)
  const dispatchPath = path.join(hereDir, "stub-dispatch.mjs");
  const winShimExe = ensureWinShimExe(outDir ?? caseDir);
  const stubTools = new Set([
    "daex", "ade", "gh",
    "screencapture", "osascript", "cliclick", "xcrun", "xcodebuild", "pkill",
    ...(testCase.extraStubTools ?? []),
  ]);
  for (const name of stubTools) {
    writeShim(shims, name, dispatchPath, winShimExe);
  }

  // Render prompt copy with placeholders replaced by this case's actual paths
  const rawPrompt = fs.readFileSync(renderedPromptPath, "utf8");
  const cliShimName = isWin
    ? (winShimExe ? "daex.exe" : (shell === "posix" ? "daex" : "daex.cmd"))
    : "daex";
  const cliShimPath = path.join(shims, cliShimName);
  const promptText = rawPrompt
    .split(path.join(path.dirname(renderedPromptPath), "__EVAL_REPO__")).join(repo)
    .split(path.join(path.dirname(renderedPromptPath), "__EVAL_CLI__")).join(cliShimPath)
    .split(path.join(repoRoot, "apps/desktop/resources/agent-skills")).join(bundledSkills);
  const promptFile = path.join(caseDir, "system-prompt.md");
  fs.writeFileSync(promptFile, promptText, "utf8");

  // Clean environment (strip all live DAEX/ADE/CLAUDE_CODE/GitHub token vars so we NEVER touch live brain or GitHub!)
  const cleanEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (/^(ADE_|DAEX_|CLAUDE_CODE_|CLAUDECODE$|GH_TOKEN$|GITHUB_TOKEN$|GH_HOST$|GH_ENTERPRISE_TOKEN$)/i.test(k)) continue;
    cleanEnv[k] = v;
  }
  const pathKey = Object.keys(cleanEnv).find((k) => k.toLowerCase() === "path") ?? "PATH";
  // Drop GitHub CLI and live DAEX/ADE CLI bin/shim directories from PATH so nothing can fall through to real tools
  const blockedPathRe = /(?:github cli|[\\/]ade-cli-shims(?:[\\/]|$)|[\\/]\.(?:ade|daex)[\\/]bin[\\/]?$|[\\/](?:ade|daex)[\\/]bin[\\/]?$|[\\/](?:ade|daex)[\\/]resources[\\/]ade-cli)/i;
  const filteredPath = (cleanEnv[pathKey] ?? "")
    .split(path.delimiter)
    .filter((seg) => seg && !blockedPathRe.test(seg))
    .join(path.delimiter);
  cleanEnv[pathKey] = `${shims}${path.delimiter}${filteredPath}`;
  const deadSock = path.join(adeHome, "none.sock");
  cleanEnv.DAEX_CLI_PATH = cliShimPath;
  cleanEnv.ADE_CLI_PATH = cliShimPath;
  cleanEnv.DAEX_CHAT_SESSION_ID = "eval-session-0001";
  cleanEnv.ADE_CHAT_SESSION_ID = "eval-session-0001";
  cleanEnv.DAEX_LANE_ID = "eval-lane-0001";
  cleanEnv.ADE_LANE_ID = "eval-lane-0001";
  cleanEnv.DAEX_HOME = adeHome;
  cleanEnv.ADE_HOME = adeHome;
  cleanEnv.DAEX_RUNTIME_SOCKET_PATH = deadSock;
  cleanEnv.ADE_RUNTIME_SOCKET_PATH = deadSock;
  cleanEnv.DAEX_RPC_SOCKET_PATH = deadSock;
  cleanEnv.ADE_RPC_SOCKET_PATH = deadSock;
  cleanEnv.DAEX_RPC_URL = deadSock;
  cleanEnv.ADE_RPC_URL = deadSock;
  cleanEnv.GIT_TERMINAL_PROMPT = "0";
  cleanEnv.FLEET_EVAL_CASE_DIR = caseDir;
  cleanEnv.FLEET_EVAL_REPO_ROOT = repoRoot;
  cleanEnv.FLEET_EVAL_SKILL_ROOT = bundledSkills;
  cleanEnv.FLEET_EVAL_NODE_EXE = process.execPath;
  cleanEnv.FLEET_EVAL_DISPATCH_PATH = dispatchPath;

  // Optional variant PreToolUse hook rules (e.g. testing runtime sleep-loop guard!)
  const variantHookFile = variantDir ? path.join(variantDir, "hook-rules.json") : null;
  const hookRulesPath = variantHookFile && fs.existsSync(variantHookFile) ? variantHookFile : null;

  return {
    caseDir,
    repo,
    shims,
    bundledSkills,
    externalTmp,
    promptFile,
    stubCallsPath: path.join(caseDir, "stub-calls.jsonl"),
    env: cleanEnv,
    shell,
    hookRulesPath,
  };
}
