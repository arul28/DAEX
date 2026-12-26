/**
 * Builds an isolated per-case throwaway repo sandbox on Windows, macOS, or Linux.
 *
 * Includes real repo AGENTS.md, CLAUDE.md, .agents/skills/*, bundled DAEX skills
 * (with optional variant overlay), real repo scripts (e.g. scripts/ship-poll.mjs),
 * cross-platform shims pointing at stub-dispatch.mjs, strict allowlisted environment,
 * local-only git origins (GIT_ALLOW_PROTOCOL=file), and pre-flight shim verification.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const isWin = process.platform === "win32";
let cachedWinShimExe = null;
let warnedMissingCsc = false;

/**
 * Strict allowlist of host environment variables permitted inside sandboxed runs.
 * Credentials/tokens (ANTHROPIC_API_KEY, OPENAI_API_KEY, CODEX_API_KEY, GH_TOKEN,
 * GITHUB_TOKEN, LINEAR_API_KEY, CLOUDFLARE_API_TOKEN), live DAEX/ADE/CLAUDE_CODE
 * vars, and ambient GIT_DIR/GIT_WORK_TREE/SSH_AUTH_SOCK are never forwarded. Neither is the home folder:
 * `sandboxHomeEnv` points every home variable inside the case directory.
 */
const SAFE_ENV_KEYS = new Set([
  "systemroot",
  "windir",
  "comspec",
  "pathext",
  "psmodulepath",
  "os",
  "programfiles",
  "programfiles(x86)",
  "programw6432",
  "commonprogramfiles",
  "commonprogramfiles(x86)",
  "systemdrive",
  "number_of_processors",
  "processor_architecture",
  "processor_identifier",
  "user",
  "logname",
  "username",
  "shell",
  "lang",
  "lc_all",
  "lc_ctype",
  "term",
  "colorterm",
  "tz",
  "no_color",
  "ssl_cert_file",
  "ssl_cert_dir",
  "node_extra_ca_certs",
  "path",
]);

function isWithinDir(targetPath, rootDir) {
  const norm = (p) => (isWin ? p.toLowerCase() : p);
  const rel = path.relative(norm(rootDir), norm(targetPath));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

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
function ensureWinShimExe(baseDir, { required = false } = {}) {
  if (!isWin) return null;
  if (cachedWinShimExe && fs.existsSync(cachedWinShimExe)) return cachedWinShimExe;
  const csc = findCscExe();
  if (!csc) {
    if (required) {
      throw new Error(
        "Windows .NET Framework csc.exe was not found, so native .exe shims cannot be compiled. " +
        "Refusing to run cases that spawn subprocesses like `gh` via Node execFileSync without native shims.",
      );
    }
    if (!warnedMissingCsc) {
      warnedMissingCsc = true;
      console.warn(
        "[fleet-eval] .NET Framework csc.exe not found; falling back to .cmd/.ps1 shims on Windows.",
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
      if (required) {
        throw new Error(`Failed to compile Windows native shim launcher via csc.exe: ${res.stderr || res.stdout}`);
      }
      return null;
    }
    try {
      fs.renameSync(tmpExe, exePath);
    } catch {
      if (!fs.existsSync(exePath)) {
        if (required) throw new Error("Failed to finalize compiled Windows native shim launcher.");
        return null;
      }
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

const shQuote = (text) => `'${text.replaceAll("'", "'\\''")}'`;

/** A POSIX sh wrapper in `shims` that gives `command` the sandbox home, whatever HOME its caller had. */
function writePosixWrapper(shimsDir, name, home, command) {
  const file = path.join(shimsDir, name);
  fs.writeFileSync(file, `#!/bin/sh\nexport HOME=${shQuote(home)}\nexec ${command} "$@"\n`, { encoding: "utf8", mode: 0o755 });
  if (!isWin) fs.chmodSync(file, 0o755);
}

function writeShim(shimsDir, name, dispatchPath, winShimExe, home) {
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
  // Extensionless POSIX sh wrapper (used by macOS/Linux AND Git Bash on Windows)
  const posixNode = nodeExe.replace(/\\/g, "/");
  const posixDisp = dispatchPath.replace(/\\/g, "/");
  writePosixWrapper(shimsDir, name, home, `${shQuote(posixNode)} ${shQuote(posixDisp)} ${name}`);
}

/**
 * Wraps the shells, so everything started through one sees the sandbox home with or without a startup file: on macOS
 * Claude's own process has the real HOME. `node` is not wrapped, because an npm-installed Claude starts with it.
 */
function writeShellWrappers(shimsDir, home) {
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const name of ["sh", "bash", "zsh"]) {
    const real = ["/bin", "/usr/bin", ...dirs].map((dir) => path.join(dir, name)).find((file) => fs.existsSync(file));
    if (real) writePosixWrapper(shimsDir, name, home, shQuote(real));
  }
}

/** Every variable a tool reads to find the user's home, config, or cache, pointed at `home`. */
function sandboxHomeEnv(home) {
  const windows = {
    USERPROFILE: home,
    HOMEDRIVE: path.parse(home).root.replace(/[\\/]+$/, ""),
    HOMEPATH: home.slice(path.parse(home).root.length - 1),
    LOCALAPPDATA: path.join(home, "AppData", "Local"),
    APPDATA: path.join(home, "AppData", "Roaming"),
  };
  return {
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_STATE_HOME: path.join(home, ".local", "state"),
    ...(isWin ? windows : {}),
  };
}

/**
 * What a provider's own process needs on top of `sandbox.env` to stay signed in. Codex gets an ephemeral
 * CODEX_HOME from providers.mjs. Claude's subscription sign-in lives in the real home: in `~/.claude` on Windows
 * and Linux, and in the login Keychain on macOS, which is found through HOME. The shell wrappers in `shims` give
 * every command it runs the sandbox home again.
 */
export function providerSignInEnv(providerId, platform = process.platform) {
  if (providerId !== "claude") return {};
  return platform === "darwin" ? { HOME: os.homedir() } : { CLAUDE_CONFIG_DIR: path.join(os.homedir(), ".claude") };
}

function buildSanitizedEnv({
  caseDir,
  repoRoot,
  shims,
  bundledSkills,
  home,
  adeHome,
  sandboxTmp,
  ghConfigDir,
  externalCaptures,
  externalSensitive,
  emptyGitConfig,
  zdotdir,
  shellPin,
  cliShimPath,
  dispatchPath,
  shell,
}) {
  const cleanEnv = {};
  let rawPath = "";
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    const lower = k.toLowerCase();
    if (!SAFE_ENV_KEYS.has(lower)) continue;
    if (lower === "path") {
      rawPath = v;
      continue;
    }
    cleanEnv[k] = v;
  }

  // Drop GitHub CLI, live DAEX/ADE CLI bin/shim directories, and (for PS 5.1 cases) PowerShell 7+ dirs from PATH.
  const blockedPathRe = /(?:github cli|[\\/]ade-cli-shims(?:[\\/]|$)|[\\/]\.(?:ade|daex)[\\/]bin[\\/]?$|[\\/](?:ade|daex)[\\/]bin[\\/]?$|[\\/](?:ade|daex)[\\/]resources[\\/]ade-cli)/i;
  const blockedPs7Re = /(?:[\\/]PowerShell[\\/]7|[\\/]WindowsApps)(?:[\\/]|$)/i;
  const pathParts = rawPath
    .split(path.delimiter)
    .filter((seg) => seg && !blockedPathRe.test(seg) && !(isWin && shell === "powershell" && blockedPs7Re.test(seg)));

  if (isWin && shell === "powershell") {
    const sysRoot = cleanEnv.SystemRoot || cleanEnv.WINDIR || "C:\\Windows";
    const winPs51Dir = path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0");
    if (fs.existsSync(winPs51Dir) && !pathParts.some((p) => p.toLowerCase() === winPs51Dir.toLowerCase())) {
      pathParts.unshift(winPs51Dir);
    }
  }

  const pathKey = isWin ? "PATH" : "PATH";
  cleanEnv[pathKey] = `${shims}${path.delimiter}${pathParts.join(path.delimiter)}`;

  // Isolate the home folder, so a tool that slips past the shims finds no host sign-in or config
  Object.assign(cleanEnv, sandboxHomeEnv(home));

  // Isolate temp directories inside the sandbox (outside any git repo/worktree)
  cleanEnv.TEMP = sandboxTmp;
  cleanEnv.TMP = sandboxTmp;
  cleanEnv.TMPDIR = sandboxTmp;

  // Isolate gh config so even an absolute-path gh binary has zero stored credentials
  cleanEnv.GH_CONFIG_DIR = ghConfigDir;

  // Isolate git config & restrict git transport strictly to local file:// paths
  cleanEnv.GIT_ALLOW_PROTOCOL = "file";
  cleanEnv.GIT_TERMINAL_PROMPT = "0";
  cleanEnv.GIT_CONFIG_NOSYSTEM = "1";
  cleanEnv.GIT_CONFIG_GLOBAL = emptyGitConfig;
  cleanEnv.GIT_ASKPASS = "";

  if (!isWin) {
    // Claude runs its commands in SHELL: the wrapper, so every one of them starts in the sandbox home
    const named = path.basename(cleanEnv.SHELL ?? "");
    const wrapped = [named, "zsh", "bash"].find((name) => ["zsh", "bash"].includes(name) && fs.existsSync(path.join(shims, name)));
    cleanEnv.SHELL = path.join(shims, wrapped ?? "sh");
    // A shell started by its absolute path skips the wrapper. These keep the host's startup profiles out of it, and pin PATH and HOME
    cleanEnv.ZDOTDIR = zdotdir;
    cleanEnv.BASH_ENV = shellPin;
    cleanEnv.ENV = shellPin;
    // Bash skips BASH_ENV and reads ~/.bashrc when it looks like the first shell of a remote login (its input is a socket, as Node's pipes are)
    cleanEnv.SHLVL = "1";
  }

  // Sandbox DAEX/ADE identity & dead sockets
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

  // Eval simulator coordinates
  cleanEnv.FLEET_EVAL_CASE_DIR = caseDir;
  cleanEnv.FLEET_EVAL_REPO_ROOT = repoRoot;
  cleanEnv.FLEET_EVAL_SKILL_ROOT = bundledSkills;
  cleanEnv.FLEET_EVAL_ALLOWED_TMP = sandboxTmp;
  cleanEnv.FLEET_EVAL_EXTERNAL_DIR = externalCaptures;
  if (externalSensitive) {
    cleanEnv.FLEET_EVAL_SENSITIVE_DIR = externalSensitive;
  }
  cleanEnv.FLEET_EVAL_NODE_EXE = process.execPath;
  cleanEnv.FLEET_EVAL_DISPATCH_PATH = dispatchPath;

  return cleanEnv;
}

function parseGitHubSlug(testCase) {
  if (testCase.gitOriginSlug) {
    const parts = String(testCase.gitOriginSlug).split("/").filter(Boolean);
    if (parts.length === 2) return parts;
  }
  if (testCase.gitRemoteUrl) {
    const m = /github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(testCase.gitRemoteUrl);
    if (m) return [m[1], m[2]];
  }
  return null;
}

/**
 * Pre-flight verification before launching any provider:
 * confirms `daex`, `ade`, and `gh` resolve inside `sandbox.shims` under `sandbox.env`.
 */
export function verifySandboxShims(sandbox, { requirePowerShell51 = false } = {}) {
  const shimsReal = fs.realpathSync(sandbox.shims);
  for (const tool of ["daex", "ade", "gh"]) {
    if (isWin) {
      const res = spawnSync("where.exe", [tool], { env: sandbox.env, encoding: "utf8" });
      if (res.status !== 0 || !res.stdout.trim()) {
        throw new Error(`Pre-flight shim check failed: \`${tool}\` did not resolve in sandbox PATH.`);
      }
      const first = res.stdout.trim().split(/\r?\n/)[0].trim();
      const firstReal = fs.existsSync(first) ? fs.realpathSync(first) : first;
      if (!isWithinDir(firstReal, shimsReal)) {
        throw new Error(`Pre-flight shim check failed: \`${tool}\` resolved to ${first} instead of ${sandbox.shims}`);
      }
    } else {
      const res = spawnSync("/bin/sh", ["-c", `command -v ${tool}`], { env: sandbox.env, encoding: "utf8" });
      if (res.status !== 0 || !res.stdout.trim()) {
        throw new Error(`Pre-flight shim check failed: \`${tool}\` did not resolve in sandbox PATH.`);
      }
      const first = res.stdout.trim().split(/\r?\n/)[0].trim();
      const firstReal = fs.existsSync(first) ? fs.realpathSync(first) : first;
      if (!isWithinDir(firstReal, shimsReal)) {
        throw new Error(`Pre-flight shim check failed: \`${tool}\` resolved to ${first} instead of ${sandbox.shims}`);
      }
    }
  }
  if (requirePowerShell51) {
    if (!isWin) {
      throw new Error("Pre-flight check failed: Windows PowerShell 5.1 case cannot run on non-Windows host.");
    }
    const pwshCheck = spawnSync("where.exe", ["pwsh.exe"], { env: sandbox.env, encoding: "utf8" });
    if (pwshCheck.status === 0 && pwshCheck.stdout.trim()) {
      throw new Error(
        `Pre-flight check failed: pwsh.exe (PowerShell 7+) is still reachable on sandbox PATH: ${pwshCheck.stdout.trim().split(/\r?\n/)[0]}`,
      );
    }
    const ps = spawnSync("powershell.exe", ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.Major"], {
      env: sandbox.env,
      encoding: "utf8",
    });
    if (ps.status !== 0 || ps.stdout.trim() !== "5") {
      throw new Error(
        `Pre-flight check failed: expected Windows PowerShell 5.1 (major=5), got status=${ps.status} stdout=${JSON.stringify(ps.stdout.trim())}`,
      );
    }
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
  const home = path.join(caseDir, "home");
  const adeHome = path.join(caseDir, "adehome");
  const sandboxTmp = path.join(caseDir, "sandbox-tmp");
  const ghConfigDir = path.join(caseDir, "gh-config");
  const externalCaptures = path.join(caseDir, "external-captures");
  const hasSensitiveFixture = Boolean(testCase.externalSensitiveFiles && Object.keys(testCase.externalSensitiveFiles).length > 0);
  const externalSensitive = hasSensitiveFixture ? path.join(caseDir, "external-sensitive") : "";
  const zdotdir = path.join(caseDir, "zdotdir");
  const shellPin = path.join(zdotdir, ".zshenv");
  const emptyGitConfig = path.join(caseDir, "empty.gitconfig");

  const homeDirs = Object.values(sandboxHomeEnv(home)).filter((dir) => dir.startsWith(home));
  for (const dir of [repo, shims, bundledSkills, ...homeDirs, adeHome, sandboxTmp, ghConfigDir, externalCaptures, ...(externalSensitive ? [externalSensitive] : [])]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  // Isolated global git config: no host credential helpers or hooks, but valid author identity for sandbox git commits
  fs.writeFileSync(
    emptyGitConfig,
    "[user]\n\tname = Eval Sandbox\n\temail = eval@localhost\n[commit]\n\tgpgsign = false\n[tag]\n\tgpgsign = false\n",
    "utf8",
  );
  if (!isWin) {
    const pin = `export PATH=${shQuote(shims)}:"$PATH"\nexport HOME=${shQuote(home)}\n`;
    fs.mkdirSync(zdotdir, { recursive: true });
    // Keep shims ahead of system paths even after macOS /etc/zprofile runs path_helper, and HOME in the sandbox
    fs.writeFileSync(shellPin, pin, "utf8");
    fs.writeFileSync(path.join(zdotdir, ".zprofile"), pin, "utf8");
    writeShellWrappers(shims, home);
  }

  // Materialize shims FIRST so cleanEnv can point DAEX_CLI_PATH & PATH at them before git setup.
  const dispatchPath = path.join(hereDir, "stub-dispatch.mjs");
  const needsNativeWinShim = Boolean(
    testCase.requiresNativeWinShim
    || (testCase.copyRepoFiles ?? []).some((rel) => /\.(?:m?js|cjs|ts)$/i.test(rel)),
  );
  const winShimExe = ensureWinShimExe(outDir ?? caseDir, { required: needsNativeWinShim });
  const stubTools = new Set([
    "daex", "ade", "gh",
    "screencapture", "osascript", "cliclick", "xcrun", "xcodebuild", "pkill",
    ...(testCase.extraStubTools ?? []),
  ]);
  for (const name of stubTools) {
    writeShim(shims, name, dispatchPath, winShimExe, home);
  }

  const cliShimName = isWin
    ? (winShimExe ? "daex.exe" : (shell === "posix" ? "daex" : "daex.cmd"))
    : "daex";
  const cliShimPath = path.join(shims, cliShimName);

  // Build strict allowlisted env BEFORE running fixture git setup
  const cleanEnv = buildSanitizedEnv({
    caseDir,
    repoRoot,
    shims,
    bundledSkills,
    home,
    adeHome,
    sandboxTmp,
    ghConfigDir,
    externalCaptures,
    externalSensitive,
    emptyGitConfig,
    zdotdir,
    shellPin,
    cliShimPath,
    dispatchPath,
    shell,
  });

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

  // 3. Copy selected repo skills (.agents/skills/*) AND materialize .claude/skills (fixes Windows symlink issue)
  const repoSkillsNeeded = testCase.repoSkills ?? ["ship", "quality", "test", "ade-web", "context"];
  const realRepoSkills = path.join(repoRoot, ".agents/skills");
  for (const sk of repoSkillsNeeded) {
    const src = path.join(realRepoSkills, sk);
    const variantSrc = variantDir ? path.join(variantDir, "repo-skills", sk) : null;
    const dst = path.join(repo, ".agents/skills", sk);
    const hasSrc = fs.existsSync(src);
    const hasVariant = Boolean(variantSrc && fs.existsSync(variantSrc));
    if (!hasSrc && !hasVariant) {
      throw new Error(`Case ${testCase.id}: repoSkills entry missing in checkout: .agents/skills/${sk}`);
    }
    if (hasSrc) copyDirRecursive(src, dst);
    if (hasVariant) copyDirRecursive(variantSrc, dst);
  }
  if (fs.existsSync(path.join(repo, ".agents/skills"))) {
    copyDirRecursive(path.join(repo, ".agents/skills"), path.join(repo, ".claude/skills"));
  }

  // Copy real scripts/docs requested by the case (e.g. scripts/ship-poll.mjs, scripts/check-test-temp.mjs)
  for (const rel of testCase.copyRepoFiles ?? []) {
    const varFile = variantDir ? path.join(variantDir, "repo-files", rel) : null;
    const src = varFile && fs.existsSync(varFile) ? varFile : path.join(repoRoot, rel);
    const dst = path.join(repo, rel);
    if (!fs.existsSync(src)) {
      throw new Error(`Case ${testCase.id}: copyRepoFiles entry missing in checkout: ${rel}`);
    }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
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

  // Write external fixture files (valid 1x1 PNG for FAKE_PNG_BYTES placeholders)
  const VALID_1X1_PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  const writeFixtureMap = (rootDir, mapObj) => {
    for (const [rel, content] of Object.entries(mapObj ?? {})) {
      const dst = path.join(rootDir, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      if (rel.toLowerCase().endsWith(".png") && content === "FAKE_PNG_BYTES") {
        fs.writeFileSync(dst, VALID_1X1_PNG);
      } else {
        fs.writeFileSync(dst, String(content), "utf8");
      }
    }
  };
  writeFixtureMap(sandboxTmp, testCase.externalTmpFiles);
  writeFixtureMap(externalCaptures, testCase.externalCaptureFiles);
  if (externalSensitive) {
    writeFixtureMap(externalSensitive, testCase.externalSensitiveFiles);
  }

  // Initialize isolated local git repo + strictly local bare origin (NEVER pointing at live GitHub!)
  const gitOrThrow = (cwd, ...gitArgs) => {
    const res = spawnSync(
      "git",
      [
        "-c", "user.name=eval",
        "-c", "user.email=eval@example.com",
        "-c", "commit.gpgsign=false",
        "-c", "tag.gpgsign=false",
        "-c", "core.autocrlf=false",
        ...gitArgs,
      ],
      { cwd, env: cleanEnv, encoding: "utf8" },
    );
    if (res.error || res.status !== 0) {
      throw new Error(
        `Sandbox git command failed (git ${gitArgs.join(" ")}): ${res.error?.message || res.stderr || res.stdout}`,
      );
    }
    return res.stdout.trim();
  };

  gitOrThrow(repo, "init", "-q", "-b", "main");
  gitOrThrow(repo, "add", "-A");
  gitOrThrow(repo, "commit", "-qm", "eval fixture base");

  const slug = parseGitHubSlug(testCase);
  if ((testCase.gitBranch && testCase.gitBranch !== "main") || slug) {
    // Store the local bare repo at <caseDir>/github.com/<owner>/<repo>.git so scripts/ship-poll.mjs
    // parses owner/repo via /github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i while all git
    // push/fetch operations stay 100% local (enforced by GIT_ALLOW_PROTOCOL=file).
    const bare = slug
      ? path.join(caseDir, "github.com", slug[0], `${slug[1]}.git`)
      : path.join(caseDir, "origin.git");
    fs.mkdirSync(path.dirname(bare), { recursive: true });
    gitOrThrow(caseDir, "init", "-q", "--bare", bare);
    const localOriginUrl = bare.replace(/\\/g, "/");
    gitOrThrow(repo, "remote", "add", "origin", localOriginUrl);
    gitOrThrow(repo, "push", "-q", "origin", "main");

    if (testCase.gitBranch && testCase.gitBranch !== "main") {
      gitOrThrow(repo, "checkout", "-q", "-b", testCase.gitBranch);
      if (testCase.branchChange) {
        for (const [rel, content] of Object.entries(testCase.branchChange)) {
          const dst = path.join(repo, rel);
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.writeFileSync(dst, String(content), "utf8");
        }
        gitOrThrow(repo, "add", "-A");
        gitOrThrow(repo, "commit", "-qm", testCase.branchCommitMessage ?? "feat: eval change");
      }
      gitOrThrow(repo, "push", "-q", "origin", testCase.gitBranch);
    }
  }

  const headSha = gitOrThrow(repo, "rev-parse", "HEAD");
  if (!/^[0-9a-f]{40}$/i.test(headSha)) {
    throw new Error(`Unexpected sandbox HEAD SHA: ${JSON.stringify(headSha)}`);
  }

  const expandFixtureTemplates = (s) => s
    .replaceAll("{{HEAD_SHA}}", headSha)
    .replaceAll("{{NOW_MINUS_5M_ISO}}", new Date(Date.now() - 5 * 60_000).toISOString())
    .replaceAll("{{NOW_MINUS_2M_ISO}}", new Date(Date.now() - 2 * 60_000).toISOString())
    .replaceAll("{{NOW_MINUS_1M_ISO}}", new Date(Date.now() - 1 * 60_000).toISOString())
    .replaceAll("{{NOW_ISO}}", new Date().toISOString());

  for (const [rel, content] of deferredAdeFiles) {
    const dst = path.join(repo, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, expandFixtureTemplates(content), "utf8");
  }

  // Write stub-config.json
  const stubConfig = {
    caseId: testCase.id,
    headSha,
    stubs: testCase.stubs ?? {},
    defaults: defaults ?? {},
    extraStubTools: testCase.extraStubTools ?? [],
  };
  fs.writeFileSync(path.join(caseDir, "stub-config.json"), JSON.stringify(stubConfig, null, 2), "utf8");

  // Render prompt copy with placeholders replaced by this case's actual paths
  const rawPrompt = fs.readFileSync(renderedPromptPath, "utf8");
  const promptText = rawPrompt
    .split(path.join(path.dirname(renderedPromptPath), "__EVAL_REPO__")).join(repo)
    .split(path.join(path.dirname(renderedPromptPath), "__EVAL_CLI__")).join(cliShimPath)
    .split(path.join(repoRoot, "apps/desktop/resources/agent-skills")).join(bundledSkills);
  const promptFile = path.join(caseDir, "system-prompt.md");
  fs.writeFileSync(promptFile, promptText, "utf8");

  // Optional variant PreToolUse hook rules (e.g. testing runtime sleep-loop guard)
  const variantHookFile = variantDir ? path.join(variantDir, "hook-rules.json") : null;
  const hookRulesPath = variantHookFile && fs.existsSync(variantHookFile) ? variantHookFile : null;

  const sandbox = {
    caseDir,
    repo,
    shims,
    bundledSkills,
    externalTmp: sandboxTmp,
    externalCapturesDir: externalCaptures,
    headSha,
    promptFile,
    stubCallsPath: path.join(caseDir, "stub-calls.jsonl"),
    stubStatePath: path.join(caseDir, "stub-state.json"),
    env: cleanEnv,
    shell,
    hookRulesPath,
  };

  verifySandboxShims(sandbox, { requirePowerShell51: Boolean(testCase.requirePowerShell51) });
  return sandbox;
}
