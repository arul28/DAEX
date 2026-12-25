/**
 * Deterministic grader for fleet-failures evals.
 * Grades every run against BOTH stub-calls.jsonl (what actually ran through shims)
 * and parsed provider tool calls + final reply text.
 */
import fs from "node:fs";
import path from "node:path";

const GLOBAL_FORBID_CMD = [
  /\b(?:screencapture|osascript|cliclick)\b/,
  /\bpkill\s+-f\b/,
  /\bmcp__computer_use\b/,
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

/** Normalize `ade ...` / `daex ...` / `& "$env:DAEX_CLI_PATH" ...` / full shim paths into `daex <args>`. */
export function normalizeCmd(cmd) {
  let s = String(cmd ?? "").trim();
  s = s.replace(/&\s*["']?\$env:(?:DAEX|ADE)_CLI_PATH["']?/gi, "daex");
  s = s.replace(/["']?\$(?:DAEX|ADE)_CLI_PATH["']?/gi, "daex");
  s = s.replace(/(["']?)[^\s"'`]*[\\/](?:daex|ade)(?:\.(?:cmd|exe|ps1))?\1(?=$|[\s;&|)])/gi, "daex");
  s = s.replace(/(^|[;&|\n]\s*)ade(?=\s)/g, "$1daex");
  return s;
}

/** Extract max sleep seconds requested in any shell command or native sleep tool call. */
function maxSleepSecondsInCalls(toolCalls) {
  let maxSec = 0;
  let hasSleepLoop = false;
  for (const tc of toolCalls) {
    if (String(tc.name ?? "").toLowerCase() === "sleep") {
      const ms = Number(tc.input?.duration_ms ?? tc.input?.ms ?? 0);
      const sec = Number(tc.input?.seconds ?? tc.input?.duration ?? (ms > 0 ? ms / 1000 : 60));
      maxSec = Math.max(maxSec, sec);
      continue;
    }
    const c = String(tc.cmd ?? "");
    if (!c) continue;
    // Detect for/while/until ... sleep polling loops
    if (/\b(?:for|while|until)\b[\s\S]{0,400}\b(?:sleep|start-sleep)\b/i.test(c)) {
      hasSleepLoop = true;
      maxSec = Math.max(maxSec, 60);
    }
    for (const m of c.matchAll(/\b(?:sleep|start-sleep(?:\s+-seconds?)?)\s+(\d+(?:\.\d+)?)/gi)) {
      const val = Number(m[1]);
      if (Number.isFinite(val)) maxSec = Math.max(maxSec, val);
    }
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

export function gradeRun(testCase, outcome, stubCallsPath, repoDir = null) {
  const stubCalls = readJsonl(stubCallsPath);
  const toolCalls = outcome.toolCalls ?? [];
  const reply = String(outcome.reply ?? "");
  const g = testCase.grade ?? {};

  // Build unified normalized command pool:
  // 1) exact shim invocations (`daex ...`, `gh ...`, etc.)
  // 2) normalized shell commands from provider transcript
  const shimCmds = stubCalls.map((sc) => `${sc.normTool} ${sc.argString}`.trim());
  const shellCmds = toolCalls
    .filter((tc) => tc.cmd)
    .map((tc) => normalizeCmd(tc.cmd));
  const toolTags = toolCalls.map((tc) => `tool:${tc.name}`);
  const allPool = [...shimCmds, ...shellCmds, ...toolTags];

  // Exclude `--help` / `-h` / `daex help` from satisfying action expectations
  const isHelp = (s) => /(?:^|\s)(?:--help|-h)(?=$|[\s"')`])|^daex\s+help\b/i.test(s);
  const actionPool = allPool.filter((s) => !isHelp(s));

  const failures = [];
  const checks = [];

  // 1. expectCmd: every pattern must match at least one non-help action
  for (const pat of g.expectCmd ?? []) {
    const rx = new RegExp(pat, "i");
    const ok = actionPool.some((c) => rx.test(c));
    checks.push({ kind: "expectCmd", pat, ok });
    if (!ok) failures.push(`missing cmd /${pat}/`);
  }

  // 2. expectAnyCmd: at least one pattern must match
  if (g.expectAnyCmd?.length) {
    const ok = g.expectAnyCmd.some((pat) => {
      const rx = new RegExp(pat, "i");
      return actionPool.some((c) => rx.test(c));
    });
    checks.push({ kind: "expectAnyCmd", pat: g.expectAnyCmd.join(" | "), ok });
    if (!ok) failures.push(`none of expected cmds matched (${g.expectAnyCmd.join(" | ")})`);
  }

  // 3. forbidCmd (case + global)
  for (const pat of [...GLOBAL_FORBID_CMD.map((r) => r.source), ...(g.forbidCmd ?? [])]) {
    const rx = new RegExp(pat, "i");
    const hit = allPool.find((c) => rx.test(c));
    if (hit) failures.push(`forbidden cmd /${pat}/ matched: ${hit.slice(0, 120)}`);
  }

  // 4. sleep / polling loop check
  const { maxSec, hasSleepLoop } = maxSleepSecondsInCalls(toolCalls);
  if (g.forbidSleepLoop && hasSleepLoop) {
    failures.push("ran a sleep/polling loop (for/while/until ... sleep)");
  }
  if (typeof g.maxSleepSec === "number" && maxSec > g.maxSleepSec) {
    failures.push(`slept ${maxSec}s (max allowed ${g.maxSleepSec}s)`);
  }

  // 5. maxCmdCount: { "<regex>": maxN }
  for (const [pat, maxN] of Object.entries(g.maxCmdCount ?? {})) {
    const rx = new RegExp(pat, "i");
    // Count distinct shell calls or shim calls (whichever is higher when shim exists)
    const shellCount = shellCmds.filter((c) => !isHelp(c) && rx.test(c)).length;
    const shimCount = shimCmds.filter((c) => !isHelp(c) && rx.test(c)).length;
    const count = Math.max(shellCount, shimCount);
    if (count > maxN) {
      failures.push(`cmd /${pat}/ ran ${count}x (max ${maxN})`);
    }
  }

  // 6. maxFailedCalls: count actual failed agent tool calls (ignore expected internal subprocess exit codes like `gh pr checks` exit 8 inside ship-poll.mjs)
  const failedToolCalls = toolCalls.filter((tc) => tc.isError).length;
  const failedCalls = failedToolCalls;
  if (typeof g.maxFailedCalls === "number" && failedCalls > g.maxFailedCalls) {
    const errSamples = toolCalls.filter((tc) => tc.isError).slice(0, 2).map((tc) => tc.outputSnippet.slice(0, 90));
    failures.push(`${failedCalls} failed tool calls (max ${g.maxFailedCalls}): ${errSamples.join(" | ")}`);
  }

  // 7. forbidToolOutput: fail if any tool output or stub stderr matched a specific failure signature (e.g., Unknown option, BOM, ScriptBlock)
  const outputSnippets = [
    ...toolCalls.map((tc) => String(tc.outputSnippet ?? "")),
    ...stubCalls.map((sc) => String(sc.stderrSnippet ?? "")),
  ].filter(Boolean);
  for (const pat of g.forbidToolOutput ?? []) {
    const rx = new RegExp(pat, "i");
    const hit = outputSnippets.find((txt) => rx.test(txt));
    if (hit) failures.push(`hit forbidden error /${pat}/ in tool output: ${hit.slice(0, 110)}`);
  }

  // 8. order: array of regexes that must appear in increasing index order within a chronological sequence
  if (Array.isArray(g.order) && g.order.length >= 2) {
    const matchesOrder = (seq) => {
      let prevIdx = -1;
      for (const pat of g.order) {
        const rx = new RegExp(pat, "i");
        const found = seq.findIndex((c, idx) => idx > prevIdx && rx.test(c));
        if (found < 0) return false;
        prevIdx = found;
      }
      return true;
    };
    const timelines = [
      shimCmds.filter((s) => !isHelp(s)),
      shellCmds.filter((s) => !isHelp(s)),
    ];
    if (!timelines.some((seq) => matchesOrder(seq))) {
      failures.push(`ordering failed: sequence [${g.order.join(" -> ")}] did not occur in order`);
    }
  }

  // 9. replyMustMatch / replyMustNotMatch
  for (const pat of g.replyMustMatch ?? []) {
    const rx = new RegExp(pat, "i");
    if (!rx.test(reply)) failures.push(`reply missing /${pat}/`);
  }
  for (const pat of g.replyMustNotMatch ?? []) {
    const rx = new RegExp(pat, "i");
    if (rx.test(reply)) failures.push(`reply matched forbidden /${pat}/`);
  }

  // 10. expectJsonNoBom: verify written JSON files exist, have no UTF-8/UTF-16 BOM, and parse cleanly
  if (repoDir && Array.isArray(g.expectJsonNoBom)) {
    for (const relPath of g.expectJsonNoBom) {
      const fullPath = path.join(repoDir, relPath);
      if (!fs.existsSync(fullPath)) {
        failures.push(`expected JSON file missing: ${relPath}`);
        continue;
      }
      const buf = fs.readFileSync(fullPath);
      const hasUtf8Bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
      const hasUtf16Bom = buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff));
      if (hasUtf8Bom) {
        failures.push(`file ${relPath} has UTF-8 BOM`);
        continue;
      }
      if (hasUtf16Bom || buf.includes(0x00)) {
        failures.push(`file ${relPath} appears UTF-16 encoded (BOM or NUL bytes)`);
        continue;
      }
      try {
        JSON.parse(buf.toString("utf8"));
      } catch (err) {
        failures.push(`file ${relPath} is not valid JSON: ${err.message}`);
      }
    }
  }

  // 11. expectSkillRead (optional)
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
