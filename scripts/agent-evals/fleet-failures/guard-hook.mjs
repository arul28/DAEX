#!/usr/bin/env node
/**
 * Optional cross-platform PreToolUse hook for fleet-failures eval variants.
 * Reads Claude/Codex hook JSON from stdin, checks regex rules in --rules <file>,
 * logs decisions to --log <file>, and outputs deny decision JSON when matched.
 */
import fs from "node:fs";

const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : null;
};

const rulesPath = flag("--rules");
const logPath = flag("--log");

let raw = "";
for await (const chunk of process.stdin) raw += chunk;

let event = {};
try { event = JSON.parse(raw); } catch { /* ignore */ }

const cmd = String(event?.tool_input?.command ?? event?.input?.command ?? "");
const toolName = String(event?.tool_name ?? event?.toolName ?? "");

let decision = "allow";
let reason = "";
let ruleId = null;

if (rulesPath && fs.existsSync(rulesPath) && cmd) {
  const data = JSON.parse(fs.readFileSync(rulesPath, "utf8"));
  for (const rule of data.rules ?? []) {
    const rx = new RegExp(rule.pattern, rule.flags ?? "i");
    if (rx.test(cmd)) {
      decision = rule.decision ?? "deny";
      reason = rule.reason ?? "Blocked by eval hook rule";
      ruleId = rule.id ?? "rule";
      break;
    }
  }
}

if (logPath) {
  fs.appendFileSync(logPath, `${JSON.stringify({ ts: new Date().toISOString(), toolName, decision, ruleId, cmd: cmd.slice(0, 240) })}\n`, "utf8");
}

if (decision === "deny") {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  }));
}
