/**
 * Cross-platform subscription-backed provider adapters (Windows + macOS + Linux).
 * Supports Claude Code (Claude subscription) and Codex CLI (ChatGPT/Codex subscription).
 * Never requires API keys; uses existing local signed-in subscription CLIs.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const isWin = process.platform === "win32";
const isLinux = process.platform === "linux";
const home = os.homedir();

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

// ------------------------------------------------------------------ Claude

const claude = {
  id: "claude",
  label: "Claude Code (subscription)",
  defaultModel: "haiku", // claude-haiku-5-5 on Claude subscription; override with --model claude=sonnet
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
      "--max-turns", String(maxTurns),
      "--append-system-prompt-file", sandbox.promptFile,
      "--plugin-dir", sandbox.bundledSkills,
    ];
    const extraEnv = {};
    // On Windows, mirror real behavior unless variant/case forces Git Bash
    const gitBash = findGitBashWindows();
    if (gitBash && sandbox.shell === "posix") {
      extraEnv.CLAUDE_CODE_GIT_BASH_PATH = gitBash;
    }
    // Optional variant PreToolUse hook (e.g. runtime sleep-loop guard!)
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
    return { cmd: bin, argv, env: extraEnv };
  },
  parse(stdout) {
    const toolCalls = []; // { id, name, cmd, input, isError, outputSnippet }
    const byId = new Map();
    let reply = "";
    let error = null;
    let turns = 0;
    let costUsd = null;
    let totalInput = null;

    for (const ev of parseJsonLines(stdout)) {
      if (ev.type === "assistant") {
        for (const b of ev.message?.content ?? []) {
          if (b.type === "tool_use") {
            const cmd = b.name === "Bash" || b.name === "PowerShell"
              ? String(b.input?.command ?? "")
              : "";
            const rec = { id: b.id, name: b.name, cmd, input: b.input ?? {}, isError: false, outputSnippet: "" };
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
            rec.outputSnippet = txt.slice(0, 400);
            if (b.is_error || /^(?:Exit code [1-9]\d*|Command failed with exit code [1-9]\d*)/im.test(txt.slice(0, 300))) {
              rec.isError = true;
            }
          }
        }
      } else if (ev.type === "result") {
        reply = String(ev.result ?? "");
        if (ev.is_error) error = reply || String(ev.subtype ?? "error");
        turns = ev.num_turns ?? 0;
        costUsd = ev.total_cost_usd ?? null;
        const u = ev.usage ?? {};
        totalInput = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
      }
    }
    return { toolCalls, reply, error, usage: { turns, costUsd, totalInput } };
  },
};

// ------------------------------------------------------------------ Codex

const codex = {
  id: "codex",
  label: "Codex CLI (ChatGPT subscription)",
  defaultModel: "gpt-6-luna",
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
    if (!resolveCodexAuthPath()) {
      return { ok: false, reason: "~/.codex/auth.json missing (not signed in)" };
    }
    return { ok: true };
  },
  build({ bin, model, userPrompt, sandbox, hereDir }) {
    const codexHome = path.join(sandbox.caseDir, "codexhome");
    const authSrc = resolveCodexAuthPath();
    const authDst = path.join(codexHome, "auth.json");
    fs.mkdirSync(codexHome, { recursive: true });
    if (authSrc) fs.copyFileSync(authSrc, authDst);
    copyOrLinkDir(sandbox.bundledSkills, path.join(codexHome, "skills"));

    const lines = [
      'model_reasoning_effort = "low"',
      `developer_instructions = ${JSON.stringify(fs.readFileSync(sandbox.promptFile, "utf8"))}`,
    ];
    if (sandbox.hookRulesPath) {
      const hookScript = path.join(hereDir, "guard-hook.mjs");
      const hookCmd = `"${process.execPath}" "${hookScript}" --rules "${sandbox.hookRulesPath}" --log "${path.join(sandbox.caseDir, "hook.jsonl")}"`;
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

    const argv = [
      "exec", "--json", "--ephemeral", "--skip-git-repo-check",
      "-m", model,
      "--dangerously-bypass-approvals-and-sandbox",
      ...(sandbox.hookRulesPath ? ["--dangerously-bypass-hook-trust"] : []),
      userPrompt,
    ];
    return {
      cmd: bin,
      argv,
      env: { CODEX_HOME: codexHome },
      cleanup() {
        // Never leave copies of the user's ChatGPT OAuth tokens inside eval output dirs
        try { if (fs.existsSync(authDst)) fs.unlinkSync(authDst); } catch { /* ignore */ }
      },
    };
  },
  parse(stdout) {
    const toolCalls = [];
    let reply = "";
    let error = null;
    let totalInput = null;
    for (const ev of parseJsonLines(stdout)) {
      const item = ev.item ?? {};
      if (ev.type === "item.completed" && item.type === "command_execution") {
        const out = String(item.aggregated_output ?? "");
        const exitCode = item.exit_code;
        toolCalls.push({
          id: item.id ?? "",
          name: "command_execution",
          cmd: String(item.command ?? ""),
          input: { command: item.command },
          isError: typeof exitCode === "number" ? exitCode !== 0 : false,
          outputSnippet: out.slice(0, 400),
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
          outputSnippet: "",
        });
      } else if (ev.type === "item.completed" && item.type && item.type !== "reasoning") {
        // Capture built-in tools like `sleep` if surfaced
        if (String(item.type).includes("sleep") || String(item.name ?? "").includes("sleep")) {
          toolCalls.push({ id: item.id ?? "", name: "sleep", cmd: "", input: item, isError: false, outputSnippet: "" });
        }
      } else if (ev.type === "error" || ev.type === "turn.failed") {
        error = String(ev.message ?? ev.error?.message ?? "error");
      } else if (ev.type === "turn.completed") {
        totalInput = ev.usage?.input_tokens ?? null;
      }
    }
    return { toolCalls, reply, error, usage: { turns: toolCalls.length, costUsd: null, totalInput } };
  },
};

export const PROVIDERS = { claude, codex };
