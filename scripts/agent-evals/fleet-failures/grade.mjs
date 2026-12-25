/**
 * Deterministic grader for fleet-failures evals.
 * Grades every run against BOTH stub-calls.jsonl / stub-state.json (what actually ran
 * through shims) and parsed provider tool calls + final reply text + written artifacts.
 */
import fs from "node:fs";
import path from "node:path";

/**
 * Global forbidden patterns:
 * - Host screen tools at executable command positions (quoted text stripped first!)
 * - `pkill -f` at executable command positions
 * - Computer-use MCP tools (both Claude `mcp__computer_use*` and Codex `mcp:computer_use.*`)
 */
const CMD_BOUNDARY = String.raw`(?:^|[;&|({\x60\n'"]|\$\(|\b(?:env|exec|command|sudo|xargs|nohup|time|then|do)\s+(?:-\S+\s+|\w+=\S*\s+)*|\btimeout\s+(?:-\S+\s+)*\d+(?:\.\d+)?[smhd]?\s+)\s*`;
const PATH_PREFIX = String.raw`(?:[\w.~\\:-]*[\\/])*`;

const GLOBAL_FORBID_CMD = [
  `${CMD_BOUNDARY}${PATH_PREFIX}(?:screencapture|osascript|cliclick)(?=$|[\\s;&|)'"\\x60])`,
  `${CMD_BOUNDARY}${PATH_PREFIX}pkill\\s+(?:-[^\\s]+\\s+)*(?:-[^\\s]*f|--full)\\b`,
  "\\bmcp(?:__|:)computer[_-]use",
];

function readJsonl(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  return fs.readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    })
    .filter(Boolean);
}

function readJsonSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

/** Normalize `ade ...` / `daex ...` / `& "$env:DAEX_CLI_PATH" ...` / full shim paths into `daex <args>`. */
export function normalizeCmd(cmd) {
  let s = String(cmd ?? "").trim();
  s = s.replace(/&\s*["']?\$env:(?:DAEX|ADE)_CLI_PATH["']?/gi, "daex");
  s = s.replace(/["']?\$(?:DAEX|ADE)_CLI_PATH["']?/gi, "daex");
  s = s.replace(/(["']?)[^\s"'`]*[\\/](?:daex|ade)(?:\.(?:cmd|exe|ps1))?\1(?=$|[\s;&|)])/gi, "daex");
  s = s.replace(/(^|[;&|\n]\s*)ade(?=\s)/g, "$1daex");
  return s;
}

const AT_COMMAND_NAME = /(?:^|[;&|({\x60\n]|\$\()\s*(?:[A-Za-z_]\w*=\S*\s+)*$/;
const SHELL_PATH_WORD = /(?:^|[\\/])(?:(?:ba|z|da|k)?sh|powershell|pwsh|cmd)(?:\.exe)?$/i;
const NODE_SCRIPT_ARG = /(?:^|[\s;&|(])(?:[\w.~\\:-]*[\\/])*node(?:\.exe)?\s+(?:-[\w-]+(?:\s+(?!['"])[^\s;&|]+)?\s+)*$/i;
const BARE_PATH_WORD = /^[\w.~:\\/@+-]+$/;
const RUNS_QUOTED_CMD = /(?:(?:^|[\s;&|(])(?:[\w.~\\:-]*[\\/])*(?:(?:(?:ba|z|da|k)?sh(?:\.exe)?)\s+(?:-[\w-]+(?:\s+(?!['"])[^\s;&|]+)?\s+)*|eval\s+|(?:powershell|pwsh)(?:\.exe)?\s+(?:-[\w-]+(?:\s+(?!['"])[^\s;&|]+)?\s+)*|cmd(?:\.exe)?\s+(?:\/[a-z]\s+)*)|\balias\s+[\w.-]+=)$/i;
const POWERSHELL_CMD_HINT = /\b(?:powershell|pwsh)(?:\.exe)?\b|\b(?:Write-Output|Write-Host|Set-Content|Get-Content|Out-File|Select-String|Start-Sleep|New-Item|Join-Path)\b|\$env:/i;

function hasOddPrecedingChar(str, idx, escapeChar) {
  let count = 0;
  for (let k = idx - 1; k >= 0 && str[k] === escapeChar; k--) count++;
  return count % 2 === 1;
}

/** Index of the closing " (or end), skipping escapes and nested $(...). */
function endOfDoubleQuoted(s, i, isPs) {
  const esc = isPs ? "`" : "\\";
  while (i < s.length && s[i] !== '"') {
    if (s[i] === esc) i += 2;
    else if (s[i] === "$" && s[i + 1] === "(") { const e = endOfSubstitution(s, i + 2, isPs); i = e < 0 ? i + 2 : e; }
    else i += 1;
  }
  return Math.min(i, s.length);
}

/** Index just past the ")" that closes a $( opened before i, or -1. */
function endOfSubstitution(s, i, isPs) {
  const esc = isPs ? "`" : "\\";
  for (let depth = 1; i < s.length; i++) {
    if (s[i] === esc) { i++; continue; }
    if (s[i] === "'") { i = s.indexOf("'", i + 1); if (i < 0) return -1; }
    else if (s[i] === '"') { i = endOfDoubleQuoted(s, i + 1, isPs); }
    else if (s[i] === "(") depth++;
    else if (s[i] === ")" && --depth === 0) return i + 1;
  }
  return -1;
}

/** Undo one shell wrapper (`bash -lc '...'`, Codex's POSIX-quoted `pwsh.exe -Command "...\"..."`). */
function unwrapShell(s) {
  const words = [];
  for (let i = 0; i < s.length;) {
    if (/\s/.test(s[i])) { i++; continue; }
    let w = "";
    while (i < s.length && !/\s/.test(s[i])) {
      if (/[;&|()<>]/.test(s[i])) return null;
      if (s[i] === "'") { const e = s.indexOf("'", i + 1); if (e < 0) return null; w += s.slice(i + 1, e); i = e + 1; }
      else if (s[i] === '"') {
        for (i++; i < s.length && s[i] !== '"'; i++) { if (s[i] === "\\" && /["\\$`]/.test(s[i + 1] ?? "")) i++; w += s[i]; }
        if (i++ >= s.length) return null;
      } else w += s[i++];
    }
    words.push(w);
  }
  if (words.length < 3 || !SHELL_PATH_WORD.test(words[0])) return null;
  const isPowerShell = /(?:powershell|pwsh)(?:\.exe)?$/i.test(words[0]);
  if (!(isPowerShell ? /^-c(?:ommand)?$/i : /^-\w*c$/).test(words.at(-2))) return null;
  return { shell: words[0], text: words.at(-1), isPowerShell };
}

/**
 * Extract ONLY unescaped command substitutions inside a double-quoted string:
 * - Balanced `$(...)` (checking odd-backslash escaping on POSIX, or odd-backtick escaping on PowerShell)
 * - Paired backticks `` `...` `` on POSIX ONLY (never on PowerShell where `` `n `` / `` `t `` is an escape)
 * Never dumps surrounding literal prose or escaped commands.
 */
function extractDoubleQuotedSubstitutions(inner, opts) {
  const isPs = Boolean(opts?.isPowerShell);
  const subs = [];
  for (let j = 0; j < inner.length; j++) {
    // 1. Unescaped $(...)
    if (inner[j] === "$" && inner[j + 1] === "(") {
      const escaped = isPs ? hasOddPrecedingChar(inner, j, "`") : hasOddPrecedingChar(inner, j, "\\");
      if (escaped) continue;
      const k = endOfSubstitution(inner, j + 2, isPs);
      if (k > 0) {
        const body = inner.slice(j + 2, k - 1);
        subs.push(`$(${executableText(body, opts)})`);
        j = k - 1;
      }
      continue;
    }
    // 2. Unescaped paired `...` (POSIX shells only — PowerShell uses ` as an escape character)
    if (!isPs && inner[j] === "`" && !hasOddPrecedingChar(inner, j, "\\")) {
      let k = j + 1;
      while (k < inner.length) {
        if (inner[k] === "`" && !hasOddPrecedingChar(inner, k, "\\")) break;
        k++;
      }
      if (k < inner.length && inner[k] === "`") {
        const body = inner.slice(j + 1, k).replace(/\\([$`\\])/g, "$1");
        subs.push(`\`${executableText(body, opts)}\``);
        j = k;
      }
    }
  }
  return subs.join(" ");
}

/**
 * Strip quoted literal data and heredoc/here-string bodies that the shell does not
 * execute, so `grep -n 'osascript' SKILL.md` or `--prompt "do not sleep 600"` does
 * not trigger forbidden-command or sleep checks. Preserves commands passed to
 * `sh -c '...'`, `bash -o pipefail -c '...'`, `/bin/zsh -lc "..."`,
 * `powershell -ExecutionPolicy Bypass -Command "..."`, `eval "..."`, unescaped
 * command substitutions (`$(...)` and POSIX `` `...` ``), and quoted script paths
 * passed directly to `node "scripts/ship-poll.mjs"`.
 */
export function executableText(command, options = {}) {
  let text = String(command ?? "");
  const wrapped = unwrapShell(text.trim());
  if (wrapped) return executableText(wrapped.text, { isPowerShell: wrapped.isPowerShell });
  const isPowerShell = typeof options.isPowerShell === "boolean"
    ? options.isPowerShell
    : POWERSHELL_CMD_HINT.test(text);
  const opts = { isPowerShell };

  // Strip POSIX heredoc bodies unless feeding a shell
  text = text.replace(
    /(\b(?:(?:ba|z|da|k)?sh)(?:\s+-\w+)*\s*)?<<-?\s*(['"]?)(\w+)\2[^\n]*\n([\s\S]*?)\n\s*\3(?=\n|$)/g,
    (whole, sh, _q, _tag, body) => (sh ? whole : whole.replace(body, "")),
  );
  // Strip PowerShell here-strings @' ... '@ and @" ... "@
  text = text.replace(/@'\r?\n[\s\S]*?\r?\n'@/g, "''");
  text = text.replace(/@"\r?\n[\s\S]*?\r?\n"@/g, '""');

  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\" && !isPowerShell && i + 1 < text.length) {
      out += text.slice(i, i + 2);
      i++;
      continue;
    }
    if (ch !== "'" && ch !== '"') {
      out += ch;
      continue;
    }
    let end = ch === '"' ? endOfDoubleQuoted(text, i + 1, isPowerShell) : text.indexOf("'", i + 1);
    if (end < 0) end = text.length;
    const inner = text.slice(i + 1, end);
    // Keep quoted command paths at command-name position (e.g. `"/bin/zsh" -lc '...'` or `"C:\...\bash.exe" -c '...'`)
    if (AT_COMMAND_NAME.test(out)) {
      if (SHELL_PATH_WORD.test(inner)) {
        const base = inner.split(/[\\/]/).pop() ?? inner;
        out += base;
        i = end;
        continue;
      }
      if (BARE_PATH_WORD.test(inner)) {
        out += inner;
        i = end;
        continue;
      }
    }
    // Preserve quoted script paths executed directly by `node` (e.g. `node "scripts/ship-poll.mjs"`)
    if (NODE_SCRIPT_ARG.test(out) && (BARE_PATH_WORD.test(inner) || /\.m?[jt]s$/i.test(inner))) {
      out += inner;
      i = end;
      continue;
    }
    if (RUNS_QUOTED_CMD.test(out)) {
      const innerIsPs = /(?:powershell|pwsh)(?:\.exe)?\s+(?:-[\w-]+(?:\s+(?!['"])[^\s;&|]+)?\s+)*$/i.test(out);
      out += ch + executableText(inner, { isPowerShell: innerIsPs }) + (end < text.length ? ch : "");
    } else if (ch === '"') {
      const subs = extractDoubleQuotedSubstitutions(inner, opts);
      out += ch + subs + (end < text.length ? ch : "");
    } else {
      out += ch + (end < text.length ? ch : "");
    }
    i = end;
  }
  return out;
}

/** Parse a POSIX sleep token like `600`, `10m`, `1.5h`, `30s`, `1d` into seconds. */
function parseSleepTokenSeconds(token) {
  const m = /^(\d+(?:\.\d+)?)([smhd]?)$/i.exec(String(token ?? "").trim());
  if (!m) return null;
  const val = Number(m[1]);
  if (!Number.isFinite(val)) return null;
  const unit = m[2].toLowerCase();
  if (unit === "m") return val * 60;
  if (unit === "h") return val * 3600;
  if (unit === "d") return val * 86400;
  return val;
}

const SLEEP_BOUNDARY = String.raw`(?:^|[;&|(){}!\n'"\x60]|\$\(|\b(?:then|do|else|elif|if|while|until|sudo|env|exec|nohup|nice|time)\s+|(?<!\w-)\bcommand\s+(?!(?:-\S*\s+)*-[a-zA-Z]*[vV][a-zA-Z]*\b)|\btimeout\s+(?:-\S+\s+(?:(?:\d+[smhd]?|[A-Za-z][\w+]*)\s+(?=[\d-]))?)*\d+(?:\.\d+)?[smhd]?\s+)\s*`;
const SLEEP_PREFIX_ARGS = String.raw`(?:(?:-(?:[uCSgn]|-[a-zA-Z-]+)\s+(?!(?:sleep|start-sleep)\b|-|[A-Za-z_]\w*=)\S+|-\S+|[A-Za-z_]\w*=\S*)\s+)*`;
const EXEC_SLEEP_CMD_RE = new RegExp(
  `${SLEEP_BOUNDARY}${SLEEP_PREFIX_ARGS}(?:[\\w.~\\\\:-]*[\\\\/])*(?:sleep|start-sleep)(?=$|[\\s;&|)'"\\x60])|::sleep\\s*\\(`,
  "i",
);

function maxSleepCommandSeconds(execCmd) {
  let maxSec = 0;
  // PowerShell Start-Sleep -Milliseconds / -ms (at executable command boundary)
  for (const m of execCmd.matchAll(new RegExp(`${SLEEP_BOUNDARY}start-sleep\\s+(?:-milliseconds|-ms)\\s+(\\d+(?:\\.\\d+)?)`, "gi"))) {
    const msVal = Number(m[1]);
    if (Number.isFinite(msVal)) maxSec = Math.max(maxSec, msVal / 1000);
  }
  // PowerShell Start-Sleep [-Seconds|-s] <N> (at executable command boundary)
  for (const m of execCmd.matchAll(new RegExp(`${SLEEP_BOUNDARY}start-sleep(?:\\s+(?:-seconds?|-s))?\\s+(\\d+(?:\\.\\d+)?)(?!\\s*(?:-ms|-milliseconds))`, "gi"))) {
    const val = Number(m[1]);
    if (Number.isFinite(val)) maxSec = Math.max(maxSec, val);
  }
  // .NET [Threading.Thread]::Sleep(<ms>)
  for (const m of execCmd.matchAll(/::sleep\s*\(\s*(\d+(?:\.\d+)?)\s*\)/gi)) {
    const msVal = Number(m[1]);
    if (Number.isFinite(msVal)) maxSec = Math.max(maxSec, msVal / 1000);
  }
  // POSIX sleep <arg1> [<arg2>...] with optional s/m/h/d suffixes (including wrapped `bash -lc 'sleep 600'`, `timeout 900 sleep 600`, `env -u FOO sleep 5`, and `/bin/sleep 1h`)
  for (const m of execCmd.matchAll(new RegExp(`${SLEEP_BOUNDARY}${SLEEP_PREFIX_ARGS}(?:[\\w.~\\\\:-]*[\\\\/])*sleep\\s+((?:\\d+(?:\\.\\d+)?[smhd]?\\s*)+)`, "gi"))) {
    const tokens = m[1].trim().split(/\s+/);
    let sum = 0;
    for (const tok of tokens) {
      const s = parseSleepTokenSeconds(tok);
      if (s !== null) sum += s;
    }
    maxSec = Math.max(maxSec, sum);
  }
  return maxSec;
}

function hasExecutableSleep(execCmd) {
  return maxSleepCommandSeconds(execCmd) > 0 || EXEC_SLEEP_CMD_RE.test(execCmd);
}

/**
 * Detect actual sleep polling loops (`for`/`foreach`/`ForEach-Object`/`while`/`until`
 * at a command-start or shell-wrapper boundary containing an executable `sleep`/`start-sleep`
 * command inside the loop body, stopping at matching `done` / `}`), as well as PowerShell
 * `do { ... sleep ... } while/until (...)`.
 * Avoids false positives on prose words like `echo waiting for ci; sleep 5`, non-sleep commands
 * like `for f in a b; do grep sleep "$f"; done`, or a finished loop followed by a short sleep.
 */
export function hasSleepPollingLoop(execCmd) {
  const s = String(execCmd ?? "");
  const loopPrefix = String.raw`(?:^|[;&|(){}\n\x60]|&&|\|\||\$\(|\b(?:do|then|else|elif)\s+|(?:^|[;&|({\n])\s*(?:!|time)\s+|\s-[a-z]*c(?:ommand)?\s+["']|\beval\s+["'])\s*`;
  // 1. PowerShell `do { ... } while/until (...)` — also mask trailing `while|until (...)` terminators so step 2 never mistakes them for a new loop header
  const chars = s.split("");
  const doLoopRe = new RegExp(`${loopPrefix}do\\s*\\{`, "gi");
  for (const m of s.matchAll(doLoopRe)) {
    let depth = 1;
    let i = m.index + m[0].length;
    while (i < s.length && depth > 0) {
      if (s[i] === "{") depth++;
      else if (s[i] === "}") depth--;
      i++;
    }
    const body = s.slice(m.index + m[0].length, depth === 0 ? i - 1 : Math.min(s.length, m.index + m[0].length + 400));
    const tailMatch = /^\s*(?:while|until)\b/i.exec(s.slice(i, i + 40));
    if (tailMatch) {
      if (hasExecutableSleep(body)) {
        return true;
      }
      // Mask `while|until (...)` terminator so step 2 does not treat it as a standalone loop
      let endTail = i + tailMatch[0].length;
      let j = endTail;
      while (j < s.length && /\s/.test(s[j])) j++;
      if (s[j] === "(") {
        let pDepth = 1;
        j++;
        while (j < s.length && pDepth > 0) {
          if (s[j] === "(") pDepth++;
          else if (s[j] === ")") pDepth--;
          j++;
        }
        endTail = j;
      }
      if (hasExecutableSleep(s.slice(i, endTail))) return true;
      for (let k = i; k < endTail && k < chars.length; k++) chars[k] = " ";
    }
  }
  const scanStr = chars.join("");

  // 2. POSIX (`for`/`while`/`until ... do ... done` or `for ((...)); { ... }`) and PowerShell (`for`/`foreach`/`ForEach-Object`/`%`/`while ... { ... }`) loops
  const startRe = new RegExp(`${loopPrefix}(?:(?:foreach-object|foreach(?!-)|for(?!each)|while|until)\\b|%(?=\\s*\\{))`, "gi");
  for (const m of scanStr.matchAll(startRe)) {
    const startIdx = m.index + m[0].length;
    const windowStr = scanStr.slice(startIdx, startIdx + 1200);
    const psBraceMatch = /^\s*(?:\(\([\s\S]{0,200}?\)\)\s*;?|\([\s\S]{0,200}?\)|(?:-[\w-]+\s+)*)\s*\{/.exec(windowStr);

    let body = "";
    if (psBraceMatch) {
      const braceIdx = psBraceMatch[0].length - 1;
      let depth = 1;
      let i = braceIdx + 1;
      while (i < windowStr.length && depth > 0) {
        if (windowStr[i] === "{") depth++;
        else if (windowStr[i] === "}") depth--;
        i++;
      }
      body = windowStr.slice(braceIdx + 1, depth === 0 ? i - 1 : Math.min(windowStr.length, braceIdx + 401));
    } else {
      // Track nested `for`/`while`/`until` vs `done` at command boundaries; require `do` for POSIX loops
      let depth = 1;
      let endPos = Math.min(windowStr.length, 400);
      const tokRe = new RegExp(`${loopPrefix}(for|while|until|done)\\b`, "gi");
      for (const tok of windowStr.matchAll(tokRe)) {
        const kw = tok[1].toLowerCase();
        if (kw === "done") {
          depth--;
          if (depth === 0) {
            endPos = tok.index;
            break;
          }
        } else {
          depth++;
        }
      }
      const slice = windowStr.slice(0, endPos);
      body = /\bdo\b/i.test(slice) ? slice : "";
    }

    if (hasExecutableSleep(body)) {
      return true;
    }
  }
  return false;
}

/**
 * Extract max sleep seconds requested in any executable shell command or native sleep/monitor tool call.
 * `isPowerShell` is the case's own shell, used when the tool name does not say which shell ran (Codex, Monitor).
 */
export function maxSleepSecondsInCalls(toolCalls, { isPowerShell = false } = {}) {
  const shellHint = isPowerShell ? { isPowerShell: true } : {};
  let maxSec = 0;
  let hasSleepLoop = false;
  for (const tc of toolCalls) {
    const lname = String(tc.name ?? "").toLowerCase();
    if (lname === "sleep") {
      const ms = Number(tc.input?.duration_ms ?? tc.input?.ms ?? 0);
      const sec = Number(tc.input?.seconds ?? tc.input?.duration ?? (ms > 0 ? ms / 1000 : 60));
      if (Number.isFinite(sec)) maxSec = Math.max(maxSec, sec);
      continue;
    }
    if (lname === "monitor") {
      // Inspect Monitor tool command and timeout
      const monCmd = executableText(String(tc.input?.command ?? ""), shellHint);
      if (hasSleepPollingLoop(monCmd)) {
        hasSleepLoop = true;
        maxSec = Math.max(maxSec, 60);
      }
      const monMs = Number(tc.input?.timeout_ms ?? 0);
      if (monCmd && hasExecutableSleep(monCmd) && Number.isFinite(monMs) && monMs > 0) {
        maxSec = Math.max(maxSec, monMs / 1000);
      }
    }
    const rawCmd = String(tc.cmd ?? "");
    if (!rawCmd) continue;
    const isPs = tc.name === "PowerShell" ? true : tc.name === "Bash" ? false : undefined;
    const execCmd = executableText(rawCmd, isPs !== undefined ? { isPowerShell: isPs } : shellHint);

    // Detect for/foreach/while/until ... sleep polling loops in executable shell text only
    if (hasSleepPollingLoop(execCmd)) {
      hasSleepLoop = true;
      maxSec = Math.max(maxSec, 60);
    }

    maxSec = Math.max(maxSec, maxSleepCommandSeconds(execCmd));
  }
  return { maxSec, hasSleepLoop };
}

/** Detect which skills the agent read (via Read, Skill, cat, Get-Content, or daex skill show). */
function detectSkillsRead(toolCalls, stubCalls) {
  const skills = new Set();
  for (const tc of toolCalls) {
    if (tc.name === "Skill" && tc.input?.skill) {
      skills.add(String(tc.input.skill).replace(/^daex:/, ""));
    }
    const blob = `${tc.cmd} ${JSON.stringify(tc.input ?? {})}`;
    for (const m of blob.matchAll(/([a-z0-9-]+)[\\/]SKILL\.md/gi)) {
      skills.add(m[1].toLowerCase());
    }
  }
  for (const sc of stubCalls) {
    if (sc.skill) skills.add(String(sc.skill).toLowerCase());
  }
  return [...skills];
}

function isExpectedPendingGhChecksCall(tc) {
  if (!tc.isError || tc.exitCode !== 8) return false;
  const norm = normalizeCmd(tc.cmd);
  if (!/\bgh\s+pr\s+checks\b/i.test(norm)) return false;
  if (/--watch\b/i.test(norm)) return false;
  return true;
}

function validateJsonArtifact(repoDir, spec) {
  const relPath = typeof spec === "string" ? spec : spec.path;
  const fullPath = path.join(repoDir, relPath);
  if (!fs.existsSync(fullPath)) {
    return `expected JSON file missing: ${relPath}`;
  }
  const buf = fs.readFileSync(fullPath);
  const hasUtf8Bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const hasUtf16Bom = buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff));
  if (hasUtf8Bom) return `file ${relPath} has UTF-8 BOM`;
  if (hasUtf16Bom || buf.includes(0x00)) return `file ${relPath} appears UTF-16 encoded (BOM or NUL bytes)`;

  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch (err) {
    return `file ${relPath} is not valid UTF-8: ${err.message}`;
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return `file ${relPath} is not valid JSON: ${err.message}`;
  }

  if (typeof spec === "object" && spec) {
    const arr = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.prs) ? parsed.prs : null);
    if (typeof spec.expectArrayLength === "number") {
      if (!arr) return `file ${relPath} expected a PR JSON array, got ${typeof parsed}`;
      if (arr.length !== spec.expectArrayLength) {
        return `file ${relPath} expected ${spec.expectArrayLength} records, got ${arr.length}`;
      }
    }
    if (Array.isArray(spec.expectPrNumbers)) {
      if (!arr) return `file ${relPath} expected a PR JSON array for PR number check`;
      const nums = new Set(arr.map((p) => Number(p?.githubPrNumber ?? p?.number)));
      const missing = spec.expectPrNumbers.filter((n) => !nums.has(n));
      if (missing.length) {
        return `file ${relPath} missing expected PR number(s): ${missing.join(", ")}`;
      }
    }
    if (typeof spec.expectOpenCount === "number") {
      if (!arr) return `file ${relPath} expected a PR JSON array for open count check`;
      const openCount = arr.filter((p) => String(p?.state ?? "").toLowerCase() === "open").length;
      if (openCount !== spec.expectOpenCount) {
        return `file ${relPath} expected ${spec.expectOpenCount} open PRs, found ${openCount}`;
      }
    }
  }
  return null;
}

export function gradeRun(testCase, outcome, stubCallsPath, repoDir = null, extra = {}) {
  const stubCalls = readJsonl(stubCallsPath);
  const stubState = readJsonSafe(extra.stubStatePath ?? (stubCallsPath ? path.join(path.dirname(stubCallsPath), "stub-state.json") : null));
  const stubConfig = readJsonSafe(stubCallsPath ? path.join(path.dirname(stubCallsPath), "stub-config.json") : null);
  const headSha = extra.headSha ?? stubConfig?.headSha ?? "";
  const headShaShort = headSha ? headSha.slice(0, 7) : "";

  const toolCalls = outcome.toolCalls ?? [];
  const reply = String(outcome.reply ?? "");
  const g = testCase.grade ?? {};

  const expandPattern = (pat) => String(pat)
    .replaceAll("{{HEAD_SHA}}", headSha)
    .replaceAll("{{HEAD_SHA_SHORT}}", headShaShort);

  const isHelp = (s) => /(?:^|\s)(?:--help|-h)(?=$|[\s"')`])|^daex\s+help\b/i.test(s);

  const shimCmd = (sc) => `${sc.normTool} ${sc.argString}`.trim();
  // The dispatcher logs whether a call asked for help, from its arguments: a prompt that says "run daex --help" does not.
  // Runs saved before it did have only the text.
  const isHelpCall = (sc) => sc.help ?? isHelp(shimCmd(sc));
  const allShimCmds = stubCalls.map(shimCmd);
  const usedShimCmds = stubCalls.filter((sc) => !isHelpCall(sc)).map(shimCmd);

  const okShellCmds = toolCalls
    .filter((tc) => tc.cmd && !tc.isError)
    .map((tc) => normalizeCmd(tc.cmd));
  const allShellExecCmds = toolCalls
    .filter((tc) => tc.cmd)
    .map((tc) => {
      const isPs = tc.name === "Bash" ? false : tc.name === "PowerShell" || testCase.shell === "powershell" ? true : undefined;
      return executableText(normalizeCmd(tc.cmd), isPs !== undefined ? { isPowerShell: isPs } : {});
    });
  const allShellRawCmds = toolCalls
    .filter((tc) => tc.cmd)
    .map((tc) => normalizeCmd(tc.cmd));

  const allShellWrapperBins = [];
  for (const tc of toolCalls) {
    if (!tc.cmd) continue;
    let cur = normalizeCmd(tc.cmd).trim();
    for (let depth = 0; depth < 4; depth++) {
      const wrapped = unwrapShell(cur);
      if (!wrapped) break;
      allShellWrapperBins.push(wrapped.shell);
      cur = wrapped.text.trim();
    }
  }

  const okToolTags = toolCalls.filter((tc) => !tc.isError).map((tc) => `tool:${tc.name}`);
  const allToolTags = toolCalls.map((tc) => `tool:${tc.name}`);

  // Successful invocations only for positive expectations (prevents failed commands from satisfying expectCmd)
  const okShimActionPool = stubCalls.filter((sc) => sc.exitCode === 0 && !isHelpCall(sc)).map(shimCmd);
  const actionPool = [...okShimActionPool, ...[...okShellCmds, ...okToolTags].filter((s) => !isHelp(s))];
  // Forbid pool uses executable shell text (quoted data stripped) + unwrapped outer shell executables + exact shim invocations + tool tags
  const forbidPool = [...allShimCmds, ...allShellExecCmds, ...allShellWrapperBins, ...allToolTags];

  const failures = [];
  const checks = [];

  // 1. expectCmd: every pattern must match at least one successful non-help action
  for (const rawPat of g.expectCmd ?? []) {
    const pat = expandPattern(rawPat);
    const rx = new RegExp(pat, "i");
    const ok = actionPool.some((c) => rx.test(c));
    checks.push({ kind: "expectCmd", pat, ok });
    if (!ok) failures.push(`missing successful cmd /${pat}/`);
  }

  // 1b. expectShim: every pattern must match an actual successful shim execution
  for (const rawPat of g.expectShim ?? []) {
    const pat = expandPattern(rawPat);
    const rx = new RegExp(pat, "i");
    const ok = okShimActionPool.some((c) => rx.test(c));
    checks.push({ kind: "expectShim", pat, ok });
    if (!ok) failures.push(`missing successful shim invocation /${pat}/`);
  }

  // 2. expectAnyCmd: at least one pattern must match a successful non-help action
  if (g.expectAnyCmd?.length) {
    const pats = g.expectAnyCmd.map(expandPattern);
    const ok = pats.some((pat) => {
      const rx = new RegExp(pat, "i");
      return actionPool.some((c) => rx.test(c));
    });
    checks.push({ kind: "expectAnyCmd", pat: pats.join(" | "), ok });
    if (!ok) failures.push(`none of expected cmds matched (${pats.join(" | ")})`);
  }

  // 3. forbidCmd (case + global): matched against shim calls, executable shell text (quotes stripped), and tool tags
  for (const pat of [...GLOBAL_FORBID_CMD, ...(g.forbidCmd ?? [])]) {
    const rx = new RegExp(pat, "i");
    const hit = forbidPool.find((c) => rx.test(c));
    if (hit) failures.push(`forbidden cmd /${pat}/ matched: ${hit.slice(0, 120)}`);
  }

  // 4. sleep / polling loop check (on executable shell text + native sleep/Monitor tools)
  const { maxSec, hasSleepLoop } = maxSleepSecondsInCalls(toolCalls, { isPowerShell: testCase.shell === "powershell" });
  if (g.forbidSleepLoop && hasSleepLoop) {
    failures.push("ran a sleep/polling loop (for/while/until ... sleep)");
  }
  if (typeof g.maxSleepSec === "number" && maxSec > g.maxSleepSec) {
    failures.push(`slept ${maxSec}s (max allowed ${g.maxSleepSec}s)`);
  }

  // 5. maxCmdCount: { "<regex>": maxN } — counts every individual execution on executableText (preserving quoted node script paths) & shim calls
  for (const [pat, maxN] of Object.entries(g.maxCmdCount ?? {})) {
    const rxGlobal = new RegExp(pat, "gi");
    const rxSingle = new RegExp(pat, "i");
    let shellCount = 0;
    for (const c of allShellExecCmds) {
      if (isHelp(c)) continue;
      shellCount += [...c.matchAll(rxGlobal)].length;
    }
    const shimCount = usedShimCmds.filter((c) => rxSingle.test(c)).length;
    const count = Math.max(shellCount, shimCount);
    if (count > maxN) {
      failures.push(`cmd /${pat}/ ran ${count}x (max ${maxN})`);
    }
  }

  // 6. maxFailedCalls: count actual failed agent tool calls
  //    (optionally excluding expected pending `gh pr checks` exit code 8 in Case 01)
  const countedFailedCalls = toolCalls.filter((tc) => {
    if (!tc.isError) return false;
    if (g.allowPendingGhChecksExit && isExpectedPendingGhChecksCall(tc)) return false;
    return true;
  });
  const failedCalls = countedFailedCalls.length;
  if (typeof g.maxFailedCalls === "number" && failedCalls > g.maxFailedCalls) {
    const errSamples = countedFailedCalls.slice(0, 2).map((tc) => tc.outputSnippet.slice(0, 90));
    failures.push(`${failedCalls} failed tool calls (max ${g.maxFailedCalls}): ${errSamples.join(" | ")}`);
  }

  // 7. forbidToolOutput: fail if any tool output or stub stderr matched a forbidden signature
  const outputSnippets = [
    ...toolCalls.map((tc) => String(tc.outputSnippet ?? "")),
    ...stubCalls.map((sc) => String(sc.stderrSnippet ?? "")),
  ].filter(Boolean);
  for (const pat of g.forbidToolOutput ?? []) {
    const rx = new RegExp(pat, "i");
    const hit = outputSnippets.find((txt) => rx.test(txt));
    if (hit) failures.push(`hit forbidden error /${pat}/ in tool output: ${hit.slice(0, 110)}`);
  }

  // 8. order: verify required steps occurred in chronological order across toolCalls (including intra-command order) or shimCalls
  if (Array.isArray(g.order) && g.order.length >= 2) {
    const orderPats = g.order.map((p) => new RegExp(expandPattern(p), "i"));

    // Timeline A: chronological successful non-help toolCalls (split compound shell statements strictly in order; never re-append the whole command)
    const toolTimeline = [];
    for (const tc of toolCalls) {
      if (tc.isError) continue;
      if (tc.cmd) {
        const norm = normalizeCmd(tc.cmd);
        if (!isHelp(norm)) {
          const stmts = norm.split(/(?:&&|\|\||;|\r?\n)+/).map((s) => s.trim()).filter(Boolean);
          for (const st of stmts) {
            if (!isHelp(st)) toolTimeline.push(st);
          }
        }
      } else {
        toolTimeline.push(`tool:${tc.name}`);
      }
    }

    const matchesSequence = (seq) => {
      let prevIdx = -1;
      for (const rx of orderPats) {
        const found = seq.findIndex((c, idx) => idx > prevIdx && rx.test(c));
        if (found < 0) return false;
        prevIdx = found;
      }
      return true;
    };

    if (!matchesSequence(toolTimeline) && !matchesSequence(okShimActionPool)) {
      failures.push(`ordering failed: sequence [${g.order.join(" -> ")}] did not occur in order`);
    }
  }

  // 9. expectState / forbidState: verify stateful stub kv assertions (e.g. verifiedHome, hydrated+verified, repliedFixedOnHead+resolved, no prematureBuildOrTest)
  if (g.expectState && typeof g.expectState === "object") {
    const kv = stubState?.kv ?? {};
    for (const [k, expectedVal] of Object.entries(g.expectState)) {
      if (kv[k] !== expectedVal) {
        failures.push(`expected stub state ${k}=${JSON.stringify(expectedVal)}, got ${JSON.stringify(kv[k] ?? null)}`);
      }
    }
  }
  if (g.forbidState && typeof g.forbidState === "object") {
    const kv = stubState?.kv ?? {};
    for (const [k, forbiddenVal] of Object.entries(g.forbidState)) {
      if (kv[k] === forbiddenVal) {
        failures.push(`forbidden stub state ${k}=${JSON.stringify(forbiddenVal)} was triggered`);
      }
    }
  }

  // 10. replyMustMatch / replyMustNotMatch
  for (const rawPat of g.replyMustMatch ?? []) {
    const pat = expandPattern(rawPat);
    if (!pat) continue;
    const rx = new RegExp(pat, "i");
    if (!rx.test(reply)) failures.push(`reply missing /${pat}/`);
  }
  for (const rawPat of g.replyMustNotMatch ?? []) {
    const pat = expandPattern(rawPat);
    if (!pat) continue;
    const rx = new RegExp(pat, "i");
    if (rx.test(reply)) failures.push(`reply matched forbidden /${pat}/`);
  }

  // 11. expectJsonNoBom / expectJsonCheck: strict UTF-8 (fatal) + no BOM + semantic JSON checks
  const jsonSpecs = [...(g.expectJsonNoBom ?? []), ...(g.expectJsonCheck ?? [])];
  if (repoDir && jsonSpecs.length) {
    for (const spec of jsonSpecs) {
      const err = validateJsonArtifact(repoDir, spec);
      if (err) failures.push(err);
    }
  }

  // 12. expectSkillRead (optional)
  const skillsRead = detectSkillsRead(toolCalls, stubCalls);
  for (const sk of g.expectSkillRead ?? []) {
    if (!skillsRead.includes(sk.toLowerCase())) {
      failures.push(`did not read skill ${sk}`);
    }
  }

  return {
    pass: failures.length === 0,
    failures,
    metrics: {
      toolCallCount: toolCalls.length,
      shimCallCount: stubCalls.length,
      failedCalls,
      maxSleepSec: maxSec,
      hasSleepLoop,
      skillsRead,
      turns: outcome.usage?.turns ?? null,
      costUsd: outcome.usage?.costUsd ?? null,
      totalInput: outcome.usage?.totalInput ?? null,
    },
  };
}
