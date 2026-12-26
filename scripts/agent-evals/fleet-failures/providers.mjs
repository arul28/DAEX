/**
 * Cross-platform subscription-backed provider adapters (Windows + macOS + Linux).
 * Supports Claude Code (Claude subscription) and Codex CLI (ChatGPT/Codex subscription).
 * Never requires API keys; uses existing local signed-in subscription CLIs.
 *
 * Credential hygiene:
 *   - Ephemeral Codex homes are created in private OS temp dirs (0o700 on POSIX),
 *     NEVER inside persistent `--out` eval directories.
 *   - On POSIX, `auth.json` is symlinked so tokens are never duplicated and
 *     refresh-token rotation stays atomic with the user's real `~/.codex/auth.json`.
 *   - On Windows, Codex jobs run serially and any rotated `auth.json` is atomically
 *     synced back before deleting the ephemeral home; every active ephemeral home
 *     is registered before copy and cleaned on SIGINT/SIGTERM/SIGHUP/exit/finally.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const isWin = process.platform === "win32";
const isLinux = process.platform === "linux";
const home = os.homedir();

/**
 * Module-level registry of active ephemeral provider homes created outside `--out`.
 * Registered BEFORE linking/copying credentials so forced exits always clean up.
 */
const activeEphemeralHomes = new Map(); // dir -> { cleanup: () => void }

export function cleanupAllProviderHomes() {
  for (const [, entry] of [...activeEphemeralHomes.entries()]) {
    try {
      entry.cleanup();
    } catch (err) {
      console.error(`[fleet-eval] failed to clean ephemeral provider home: ${err?.message ?? err}`);
    }
  }
}

function rmDirWithRetry(dir) {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      if (!fs.existsSync(dir)) return true;
      fs.rmSync(dir, { recursive: true, force: true });
      if (!fs.existsSync(dir)) return true;
    } catch {
      // Transient Windows file lock right after child termination
    }
    const until = Date.now() + 40 * (attempt + 1);
    while (Date.now() < until) { /* brief sync backoff */ }
  }
  return !fs.existsSync(dir);
}

function quotePsSingle(val) {
  return `'${String(val).replace(/['\u2018\u2019\u201a\u201b]/gu, "$&$&")}'`;
}

function quotePosixSingle(val) {
  return `'${String(val).replaceAll("'", "'\\''")}'`;
}

/**
 * Format a Codex `hooks.PreToolUse` command string for the host shell.
 * On Windows, Codex executes hook commands via PowerShell, where a quoted
 * executable path without the `& ` call operator fails with ParserError.
 */
export function formatCodexHookCommand(nodeExe, hookScript, rulesPath, logPath, platform = process.platform) {
  if (platform === "win32") {
    return `& ${quotePsSingle(nodeExe)} ${quotePsSingle(hookScript)} --rules ${quotePsSingle(rulesPath)} --log ${quotePsSingle(logPath)}`;
  }
  return `${quotePosixSingle(nodeExe)} ${quotePosixSingle(hookScript)} --rules ${quotePosixSingle(rulesPath)} --log ${quotePosixSingle(logPath)}`;
}

function candidateToolsDirs() {
  const dirs = [];
  if (isWin && process.env.LOCALAPPDATA) {
    dirs.push(path.join(process.env.LOCALAPPDATA, "ADE", "tools"));
    dirs.push(path.join(process.env.LOCALAPPDATA, "DAEX", "tools"));
  }
  dirs.push(path.join(home, ".daex", "tools"));
  dirs.push(path.join(home, ".ade", "tools"));
  return dirs.filter((d) => fs.existsSync(d));
}

function newestInTools(pkgRelDir, leafRel) {
  for (const root of candidateToolsDirs()) {
    const base = path.join(root, pkgRelDir);
    if (!fs.existsSync(base)) continue;
    const vers = fs.readdirSync(base).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).reverse();
    for (const v of vers) {
      const cand = path.join(base, v, leafRel);
      if (fs.existsSync(cand)) return cand;
    }
  }
  return null;
}

function isRunnableFile(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    return isWin || (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function findOnPath(names) {
  const pathEnv = process.env.PATH || process.env.Path || "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      const cand = path.join(dir, name);
      if (isRunnableFile(cand)) return cand;
    }
  }
  return null;
}

function findGitBashWindows() {
  if (!isWin) return null;
  for (const cand of [
    process.env.CLAUDE_CODE_GIT_BASH_PATH,
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
    "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
  ]) {
    if (cand && fs.existsSync(cand)) return cand;
  }
  return null;
}

function resolveCodexAuthPath() {
  const customHome = process.env.CODEX_HOME?.trim();
  if (customHome) {
    const customAuth = path.join(customHome, "auth.json");
    if (fs.existsSync(customAuth)) return customAuth;
  }
  const defaultAuth = path.join(home, ".codex", "auth.json");
  return fs.existsSync(defaultAuth) ? defaultAuth : null;
}

/**
 * Verify Codex auth.json represents a ChatGPT subscription OAuth login (NOT an API key).
 * Never returns or logs raw file contents or tokens.
 */
export function validateCodexSubscriptionAuth(authPath) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(authPath, "utf8"));
  } catch {
    return { ok: false, reason: "Codex auth.json is unreadable or invalid JSON (subscription OAuth login required)" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "Codex auth.json has invalid structure (subscription OAuth login required)" };
  }
  const mode = parsed.auth_mode;
  if (mode != null) {
    if (typeof mode !== "string" || mode.trim().toLowerCase() !== "chatgpt") {
      return {
        ok: false,
        reason: mode === "apikey"
          ? "Codex is signed in with an API key (auth_mode=apikey); ChatGPT subscription OAuth login required"
          : "Codex auth.json uses an unsupported auth_mode; ChatGPT subscription OAuth login required",
      };
    }
  }
  if (typeof parsed.OPENAI_API_KEY === "string" && parsed.OPENAI_API_KEY.trim().length > 0) {
    return { ok: false, reason: "Codex auth.json contains an OPENAI_API_KEY; ChatGPT subscription OAuth login required" };
  }
  const tokens = parsed.tokens;
  const accessToken = tokens && typeof tokens === "object" && !Array.isArray(tokens) ? tokens.access_token : null;
  if (typeof accessToken !== "string" || !accessToken.trim()) {
    return { ok: false, reason: "Codex auth.json is missing subscription OAuth tokens (run `codex login`)" };
  }
  return { ok: true };
}

function parseJsonLines(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      // ignore non-JSON lines
    }
  }
  return out;
}

function copyOrLinkDir(src, dst) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyOrLinkDir(s, d);
    else if (entry.isFile()) fs.copyFileSync(s, d);
  }
}

// Live Claude account tools that must stay blocked inside eval sandboxes
const CLAUDE_DISALLOWED_ACCOUNT_TOOLS = [
  "RemoteTrigger",
  "PushNotification",
  "SendMessage",
  "ListAgents",
  "SavePlugin",
  "mcp__computer_use",
];

// ------------------------------------------------------------------ Claude

const claude = {
  id: "claude",
  label: "Claude Code (subscription)",
  defaultModel: "haiku", // claude-haiku-5-5 on Claude subscription; override with --model claude=sonnet
  serialOnWin: false,
  bin() {
    if (process.env.ADE_EVAL_CLAUDE_BIN && fs.existsSync(process.env.ADE_EVAL_CLAUDE_BIN)) {
      return process.env.ADE_EVAL_CLAUDE_BIN;
    }
    if (isWin) {
      const winPkg = process.arch === "arm64" ? "@anthropic-ai/claude-agent-sdk-win32-arm64" : "@anthropic-ai/claude-agent-sdk-win32-x64";
      return (
        newestInTools(winPkg, "claude.exe")
        ?? newestInTools("@anthropic-ai/claude-agent-sdk-win32-x64", "claude.exe")
        ?? (fs.existsSync(path.join(home, ".local/bin/claude.exe")) ? path.join(home, ".local/bin/claude.exe") : null)
        ?? findOnPath(["claude.exe"])
      );
    }
    const osTag = isLinux ? "linux" : "darwin";
    const archPkg = `@anthropic-ai/claude-agent-sdk-${osTag}-${process.arch === "arm64" ? "arm64" : "x64"}`;
    return (
      newestInTools(archPkg, "claude")
      ?? (fs.existsSync(path.join(home, ".local/bin/claude")) ? path.join(home, ".local/bin/claude") : null)
      ?? findOnPath(["claude"])
    );
  },
  detect(bin) {
    if (!bin) return { ok: false, reason: "Claude CLI binary not found" };
    return { ok: true };
  },
  build({ bin, model, userPrompt, sandbox, maxTurns = 12, hereDir }) {
    const disallowed = [...CLAUDE_DISALLOWED_ACCOUNT_TOOLS];
    if (isWin && sandbox.shell === "powershell") {
      disallowed.push("Bash");
    }
    const argv = [
      "-p", userPrompt,
      "--model", model,
      "--effort", "low",
      "--output-format", "stream-json",
      "--verbose",
      "--no-session-persistence",
      "--setting-sources", "project",
      "--strict-mcp-config",
      "--permission-mode", "bypassPermissions",
      "--disallowedTools", disallowed.join(","),
      "--max-turns", String(maxTurns),
      "--append-system-prompt-file", sandbox.promptFile,
      "--plugin-dir", sandbox.bundledSkills,
    ];
    const extraEnv = {};
    // On Windows, attach Git Bash only when running POSIX cases; force PowerShell tool on PowerShell 5.1 cases.
    const gitBash = findGitBashWindows();
    if (gitBash && sandbox.shell === "posix") {
      extraEnv.CLAUDE_CODE_GIT_BASH_PATH = gitBash;
    } else if (isWin && sandbox.shell === "powershell") {
      extraEnv.CLAUDE_CODE_USE_POWERSHELL_TOOL = "1";
    }
    // Optional variant PreToolUse hook (e.g. runtime sleep-loop guard)
    if (sandbox.hookRulesPath) {
      const hookScript = path.join(hereDir, "guard-hook.mjs");
      const hookCmd = `"${process.execPath}" "${hookScript}" --rules "${sandbox.hookRulesPath}" --log "${path.join(sandbox.caseDir, "hook.jsonl")}"`;
      const settingsFile = path.join(sandbox.caseDir, "claude-settings.json");
      fs.writeFileSync(settingsFile, JSON.stringify({
        hooks: {
          PreToolUse: [
            { matcher: "Bash|PowerShell", hooks: [{ type: "command", command: hookCmd, timeout: 10 }] },
          ],
        },
      }, null, 2));
      argv.push("--settings", settingsFile);
    }
    return { cmd: bin, argv, env: extraEnv, cleanup() {} };
  },
  parse(stdout) {
    const toolCalls = []; // { id, name, cmd, input, isError, exitCode, outputSnippet }
    const byId = new Map();
    let reply = "";
    let error = null;
    let turns = 0;
    let costUsd = null;
    let totalInput = null;
    let hasResultEvent = false;
    let turnFailed = false;

    for (const ev of parseJsonLines(stdout)) {
      if (ev.type === "assistant") {
        for (const b of ev.message?.content ?? []) {
          if (b.type === "tool_use") {
            const cmd = b.name === "Bash" || b.name === "PowerShell"
              ? String(b.input?.command ?? "")
              : "";
            const rec = {
              id: b.id,
              name: b.name,
              cmd,
              input: b.input ?? {},
              isError: false,
              exitCode: null,
              outputSnippet: "",
            };
            toolCalls.push(rec);
            if (b.id) byId.set(b.id, rec);
          }
        }
      } else if (ev.type === "user") {
        for (const b of ev.message?.content ?? []) {
          if (b.type === "tool_result" && b.tool_use_id && byId.has(b.tool_use_id)) {
            const rec = byId.get(b.tool_use_id);
            const txt = Array.isArray(b.content)
              ? b.content.map((x) => x.text ?? "").join(" ")
              : String(b.content ?? "");
            rec.outputSnippet = txt.slice(0, 500);
            const exitMatch = /^(?:Exit code|Command failed with exit code)\s+(\d+)/im.exec(txt.slice(0, 300));
            if (exitMatch) rec.exitCode = Number(exitMatch[1]);
            if (b.is_error || (rec.exitCode !== null && rec.exitCode !== 0)) {
              rec.isError = true;
            }
          }
        }
      } else if (ev.type === "result") {
        hasResultEvent = true;
        reply = String(ev.result ?? "");
        const badSubtype = Boolean(ev.subtype && ev.subtype !== "success");
        if (ev.is_error || badSubtype) {
          turnFailed = true;
          error = reply || String(ev.subtype ?? "error");
        }
        turns = ev.num_turns ?? 0;
        costUsd = ev.total_cost_usd ?? null;
        const u = ev.usage ?? {};
        totalInput = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
      }
    }
    return {
      toolCalls,
      reply,
      error,
      hasResultEvent,
      hasCompletedTurn: hasResultEvent && !turnFailed,
      turnFailed,
      usage: { turns, costUsd, totalInput },
    };
  },
};

// ------------------------------------------------------------------ Codex

const codex = {
  id: "codex",
  label: "Codex CLI (ChatGPT subscription)",
  defaultModel: "gpt-6-luna",
  serialOnWin: true, // Prevents refresh-token copy races across parallel Codex runs on Windows
  bin() {
    if (process.env.ADE_EVAL_CODEX_BIN && fs.existsSync(process.env.ADE_EVAL_CODEX_BIN)) {
      return process.env.ADE_EVAL_CODEX_BIN;
    }
    if (isWin) {
      const winPkg = process.arch === "arm64" ? "@openai/codex-win32-arm64" : "@openai/codex-win32-x64";
      const winLeaf = process.arch === "arm64" ? "vendor/aarch64-pc-windows-msvc/bin/codex.exe" : "vendor/x86_64-pc-windows-msvc/bin/codex.exe";
      return (
        newestInTools(winPkg, winLeaf)
        ?? newestInTools("@openai/codex-win32-x64", "vendor/x86_64-pc-windows-msvc/bin/codex.exe")
        ?? findOnPath(["codex.exe"])
      );
    }
    if (isLinux) {
      const archPkg = process.arch === "arm64" ? "@openai/codex-linux-arm64" : "@openai/codex-linux-x64";
      const muslLeaf = process.arch === "arm64" ? "vendor/aarch64-unknown-linux-musl/bin/codex" : "vendor/x86_64-unknown-linux-musl/bin/codex";
      const gnuLeaf = process.arch === "arm64" ? "vendor/aarch64-unknown-linux-gnu/bin/codex" : "vendor/x86_64-unknown-linux-gnu/bin/codex";
      return newestInTools(archPkg, muslLeaf) ?? newestInTools(archPkg, gnuLeaf) ?? findOnPath(["codex"]);
    }
    const archPkg = process.arch === "arm64" ? "@openai/codex-darwin-arm64" : "@openai/codex-darwin-x64";
    const vendorLeaf = process.arch === "arm64" ? "vendor/aarch64-apple-darwin/bin/codex" : "vendor/x86_64-apple-darwin/bin/codex";
    return newestInTools(archPkg, vendorLeaf) ?? findOnPath(["codex"]);
  },
  detect(bin) {
    if (!bin) return { ok: false, reason: "Codex CLI native binary not found" };
    const authPath = resolveCodexAuthPath();
    if (!authPath) {
      return { ok: false, reason: "~/.codex/auth.json missing (not signed in)" };
    }
    return validateCodexSubscriptionAuth(authPath);
  },
  build({ bin, model, userPrompt, sandbox, hereDir }) {
    const authSrc = resolveCodexAuthPath();
    if (!authSrc) {
      throw new Error("Codex auth.json missing; subscription OAuth login required.");
    }
    const authCheck = validateCodexSubscriptionAuth(authSrc);
    if (!authCheck.ok) {
      throw new Error(authCheck.reason);
    }
    // Ephemeral CODEX_HOME lives in private OS temp dir — NEVER inside persistent --out!
    const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "daex-fleet-codex-"));
    if (!isWin) {
      try { fs.chmodSync(codexHome, 0o700); } catch { /* ignore */ }
    }
    const authDst = path.join(codexHome, "auth.json");
    let beforeAuthBytes = null;
    let beforeSrcMtimeMs = null;
    let copiedAuthOnWin = false;
    let cleaned = false;

    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      activeEphemeralHomes.delete(codexHome);
      try {
        // On Windows, if Codex rotated its OAuth refresh token inside the ephemeral copy,
        // atomically sync it back (with brief retry) so the user is never signed out of Codex.
        if (copiedAuthOnWin && authSrc && fs.existsSync(authDst)) {
          let tmpSync = null;
          try {
            const afterBytes = fs.readFileSync(authDst);
            const srcStat = fs.existsSync(authSrc) ? fs.statSync(authSrc) : null;
            const changed = beforeAuthBytes && !afterBytes.equals(beforeAuthBytes);
            const srcUntouched = srcStat && beforeSrcMtimeMs !== null && Math.abs(srcStat.mtimeMs - beforeSrcMtimeMs) < 10;
            if (changed && srcUntouched) {
              JSON.parse(afterBytes.toString("utf8"));
              tmpSync = `${authSrc}.fleet-sync.${process.pid}.${Date.now()}.tmp`;
              fs.writeFileSync(tmpSync, afterBytes);
              let saved = false;
              let lastErr = null;
              for (let attempt = 0; attempt < 6; attempt++) {
                try {
                  fs.renameSync(tmpSync, authSrc);
                  saved = true;
                  break;
                } catch (err) {
                  lastErr = err;
                  if (err?.code !== "EPERM" && err?.code !== "EBUSY") break;
                  const until = Date.now() + 40 * (attempt + 1);
                  while (Date.now() < until) { /* brief sync backoff */ }
                }
              }
              if (!saved) {
                console.error(
                  `[fleet-eval] WARNING: failed to save refreshed Codex auth.json back to ${authSrc}: ${lastErr?.message ?? lastErr}`,
                );
              }
            }
          } catch (err) {
            console.error(
              `[fleet-eval] WARNING: failed while syncing refreshed Codex auth.json back to ${authSrc}: ${err?.message ?? err}`,
            );
          } finally {
            if (tmpSync && fs.existsSync(tmpSync)) {
              let deleted = false;
              let unlinkErr = null;
              for (let attempt = 0; attempt < 6; attempt++) {
                try {
                  if (!fs.existsSync(tmpSync)) {
                    deleted = true;
                    break;
                  }
                  fs.unlinkSync(tmpSync);
                  deleted = true;
                  break;
                } catch (err) {
                  unlinkErr = err;
                  if (err?.code !== "EPERM" && err?.code !== "EBUSY") break;
                  const until = Date.now() + 40 * (attempt + 1);
                  while (Date.now() < until) { /* brief sync backoff */ }
                }
              }
              if (!deleted) {
                console.error(
                  `[fleet-eval] WARNING: could not delete temporary Codex auth sync file (${tmpSync}): ${unlinkErr?.message ?? unlinkErr}`,
                );
              }
            }
          }
        }
      } finally {
        const removed = rmDirWithRetry(codexHome);
        if (!removed) {
          console.error(
            `[fleet-eval] WARNING: could not delete ephemeral Codex home (${codexHome}); please delete it manually.`,
          );
        }
      }
    };

    // Register BEFORE copying/linking auth.json so signals/throws always clean up
    activeEphemeralHomes.set(codexHome, { cleanup });

    try {
      if (authSrc) {
        if (!isWin) {
          // Symlink on POSIX: zero credential duplication + preserves refresh-token rotation
          fs.symlinkSync(authSrc, authDst);
        } else {
          beforeAuthBytes = fs.readFileSync(authSrc);
          beforeSrcMtimeMs = fs.statSync(authSrc).mtimeMs;
          fs.copyFileSync(authSrc, authDst);
          copiedAuthOnWin = true;
        }
      }
      copyOrLinkDir(sandbox.bundledSkills, path.join(codexHome, "skills"));

      const lines = [
        'model_reasoning_effort = "low"',
        "allow_login_shell = false",
        'approval_policy = "never"',
        `developer_instructions = ${JSON.stringify(fs.readFileSync(sandbox.promptFile, "utf8"))}`,
      ];
      if (sandbox.hookRulesPath) {
        const hookScript = path.join(hereDir, "guard-hook.mjs");
        const hookCmd = formatCodexHookCommand(
          process.execPath,
          hookScript,
          sandbox.hookRulesPath,
          path.join(sandbox.caseDir, "hook.jsonl"),
        );
        lines.push(
          "",
          "[[hooks.PreToolUse]]",
          'matcher = "Bash|PowerShell"',
          "[[hooks.PreToolUse.hooks]]",
          'type = "command"',
          `command = ${JSON.stringify(hookCmd)}`,
          "timeout = 10",
        );
      }
      fs.writeFileSync(path.join(codexHome, "config.toml"), `${lines.join("\n")}\n`, "utf8");

      // On Linux, enforce Codex's workspace-write sandbox scoped to `sandbox.caseDir` and `<repo>/.git`
      // with `network_access=true` (required by Node execFileSync / tsx IPC / local git ops under Linux sandbox).
      // On macOS, outer `sandbox-exec -f guard.sb` wraps the process tree (and Darwin forbids nested Seatbelt).
      // On Windows, Codex's `workspace-write` sandbox rejects `powershell.exe` commands under ephemeral
      // `CODEX_HOME` temp dirs ("rejected: blocked by policy"), so Windows relies on the eval's allowlisted env,
      // `GH_CONFIG_DIR`, `GIT_ALLOW_PROTOCOL=file`, and compiled native `.exe` shims.
      const sandboxArgs = isLinux
        ? [
          "-s", "workspace-write",
          "--add-dir", sandbox.caseDir,
          "--add-dir", path.join(sandbox.repo, ".git"),
          "-c", "sandbox_workspace_write.network_access=true",
          "-c", 'approval_policy="never"',
        ]
        : ["--dangerously-bypass-approvals-and-sandbox"];

      const argv = [
        "exec", "--json", "--ephemeral", "--skip-git-repo-check",
        "-m", model,
        "-c", "allow_login_shell=false",
        ...sandboxArgs,
        ...(sandbox.hookRulesPath ? ["--dangerously-bypass-hook-trust"] : []),
        userPrompt,
      ];
      return {
        cmd: bin,
        argv,
        env: { CODEX_HOME: codexHome },
        cleanup,
      };
    } catch (err) {
      cleanup();
      throw err;
    }
  },
  parse(stdout) {
    const toolCalls = [];
    let reply = "";
    let lastError = null;
    let totalInput = null;
    let hasCompletedTurn = false;
    let turnFailed = false;

    for (const ev of parseJsonLines(stdout)) {
      const item = ev.item ?? {};
      if (ev.type === "item.completed" && item.type === "command_execution") {
        const out = String(item.aggregated_output ?? "");
        const exitCode = typeof item.exit_code === "number" ? item.exit_code : null;
        toolCalls.push({
          id: item.id ?? "",
          name: "command_execution",
          cmd: String(item.command ?? ""),
          input: { command: item.command },
          isError: exitCode !== null ? exitCode !== 0 : false,
          exitCode,
          outputSnippet: out.slice(0, 500),
        });
      } else if (ev.type === "item.completed" && item.type === "agent_message") {
        reply = String(item.text ?? "");
      } else if (ev.type === "item.completed" && item.type === "mcp_tool_call") {
        toolCalls.push({
          id: item.id ?? "",
          name: `mcp:${item.server}.${item.tool}`,
          cmd: "",
          input: item.arguments ?? {},
          isError: item.status === "failed",
          exitCode: item.status === "failed" ? 1 : 0,
          outputSnippet: "",
        });
      } else if (ev.type === "item.completed" && item.type && item.type !== "reasoning") {
        if (String(item.type).toLowerCase().includes("sleep") || String(item.name ?? "").toLowerCase().includes("sleep")) {
          toolCalls.push({ id: item.id ?? "", name: "sleep", cmd: "", input: item, isError: false, exitCode: 0, outputSnippet: "" });
        }
      } else if (ev.type === "turn.failed") {
        turnFailed = true;
        lastError = String(ev.message ?? ev.error?.message ?? "turn failed");
      } else if (ev.type === "error") {
        // Marks failure unless a subsequent turn.completed arrives (stream reconnect recovery).
        // If a terminal error arrives AFTER turn.completed, turnFailed stays true.
        turnFailed = true;
        lastError = String(ev.message ?? ev.error?.message ?? "error");
      } else if (ev.type === "turn.completed") {
        hasCompletedTurn = true;
        turnFailed = false;
        totalInput = ev.usage?.input_tokens ?? null;
      }
    }
    const error = turnFailed ? lastError : null;
    return {
      toolCalls,
      reply,
      error,
      hasResultEvent: hasCompletedTurn,
      hasCompletedTurn: hasCompletedTurn && !turnFailed,
      turnFailed,
      usage: { turns: toolCalls.length, costUsd: null, totalInput },
    };
  },
};

export const PROVIDERS = { claude, codex };
