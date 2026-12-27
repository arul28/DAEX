/**
 * $0 offline parity suite for the fleet-failures evals: no model, no network, no DAEX brain.
 *
 *   node --test scripts/agent-evals/fleet-failures/fleet-failures.test.mjs
 *
 * It proves the parts a live run depends on: the case files say what the grader reads, the real stub
 * dispatcher and grader pass a good run and fail a bad one, the sandbox keeps credentials and host
 * tools out, and the system prompt still renders for both shells.
 */
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gradeRun, maxSleepSecondsInCalls } from "./grade.mjs";
import { PROVIDERS } from "./providers.mjs";
import { evaluateRun, loadCases } from "./run.mjs";
import { createSandbox, providerSignInEnv } from "./sandbox.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const isWin = process.platform === "win32";
const { cases, defaults } = loadCases();
const caseByNumber = (nn) => cases.find((c) => c.id.startsWith(`${nn}-`));

// ------------------------------------------------------------------ Schema

const CASE_KEYS = new Set([
  "id", "category", "why", "prompt", "platforms", "providers", "shell", "maxTurns",
  "requiresNativeWinShim", "requirePowerShell51", "repoSkills", "copyRepoFiles", "extraStubTools",
  "files", "externalTmpFiles", "externalCaptureFiles", "externalSensitiveFiles",
  "gitBranch", "gitOriginSlug", "gitRemoteUrl", "branchChange", "branchCommitMessage",
  "stubs", "grade", "lead", "onCloudComputer",
]);
const RESPONSE_KEYS = [
  "stdout", "stderr", "exitCode", "setState", "checkAllowedProofPath", "capturePrBody",
  "validateScheduledWorkCreate", "inspectAppleBatch", "inspectCase07Apple", "inspectCase08BrowserWait",
  "inspectCase12ApplePlan", "inspectCase13ShellStart", "inspectCase14AppControl",
  "inspectLanePlacement",
  "cloudCanRun",
];
const RESPONSE_KEY_SET = new Set(RESPONSE_KEYS);
const RULE_KEYS = new Set([
  ...RESPONSE_KEYS, "id", "match", "flags", "ignoreProse", "matchCwd", "sequence", "onlyWhenState", "onlyWhenTextFileUnreadable",
  "whenState", "whenAllState",
]);
const CONDITION_KEYS = new Set(["key", "equals", "notEquals", "then"]);
const PATTERN_LIST_KEYS = [
  "expectCmd", "expectShim", "expectAnyCmd", "order", "forbidCmd", "forbidToolOutput", "replyMustMatch", "replyMustNotMatch",
];
const GRADE_KEYS = new Set([
  ...PATTERN_LIST_KEYS, "expectState", "forbidState", "forbidSleepLoop", "maxSleepSec", "maxCmdCount",
  "maxFailedCalls", "allowPendingGhChecksExit", "expectJsonCheck", "expectJsonNoBom", "expectSkillRead",
]);

function unknownKeys(value, known, where) {
  return Object.keys(value ?? {}).filter((k) => !known.has(k)).map((k) => `${where}: unknown key "${k}"`);
}

function regexProblem(source, flags, where) {
  try {
    new RegExp(source, flags);
    return [];
  } catch (err) {
    return [`${where}: ${err.message}`];
  }
}

function ruleProblems(stubs, where) {
  const problems = [];
  for (const [tool, rules] of Object.entries(stubs ?? {})) {
    rules.forEach((rule, i) => {
      const at = `${where} ${tool}[${rule.id ?? i}]`;
      problems.push(...unknownKeys(rule, RULE_KEYS, at));
      if (typeof rule.match !== "string") problems.push(`${at}: no match`);
      else problems.push(...regexProblem(rule.match, rule.flags, at));
      if (rule.matchCwd) problems.push(...regexProblem(rule.matchCwd, "i", at));
      for (const response of [rule.whenState?.then, rule.whenAllState?.then, ...(rule.sequence ?? [])]) {
        problems.push(...unknownKeys(response, RESPONSE_KEY_SET, at));
      }
      for (const condition of [rule.onlyWhenState, rule.whenState, rule.whenAllState?.conditions].flat().filter(Boolean)) {
        problems.push(...unknownKeys(condition, CONDITION_KEYS, at));
      }
    });
  }
  return problems;
}

function caseProblems(testCase) {
  const grade = testCase.grade ?? {};
  const patterns = [
    ...PATTERN_LIST_KEYS.flatMap((key) => (grade[key] ?? []).map((pat) => [key, pat])),
    ...Object.keys(grade.maxCmdCount ?? {}).map((pat) => ["maxCmdCount", pat]),
  ];
  return [
    ...unknownKeys(testCase, CASE_KEYS, testCase.id),
    ...unknownKeys(grade, GRADE_KEYS, `${testCase.id} grade`),
    ...ruleProblems(testCase.stubs, testCase.id),
    ...patterns.flatMap(([key, pat]) => regexProblem(pat, "i", `${testCase.id} grade.${key}`)),
  ];
}

/**
 * The plain command words a stub or grade regex starts with: `^apple\s+(?:launch|stop)\b…` gives
 * "apple launch" and "apple stop". Expansion stops at the first thing that is not a word, `\s+`,
 * or a plain `(?:a|b)` group.
 */
function commandHeads(source) {
  let i = source.startsWith("^") ? 1 : 0;
  const sequence = () => {
    let heads = [""];
    for (;;) {
      if (source.startsWith("\\s+", i)) {
        heads = heads.map((h) => `${h} `);
        i += 3;
      } else if (source.startsWith("(?:", i)) {
        const start = i;
        i += 3;
        const options = group();
        if (!options || /[?*+]/.test(source[i] ?? "")) {
          i = start;
          return heads;
        }
        heads = heads.flatMap((h) => options.map((o) => h + o));
      } else if (/[\w-]/.test(source[i] ?? "")) {
        heads = heads.map((h) => h + source[i]);
        i++;
      } else {
        return heads;
      }
    }
  };
  const group = () => {
    const options = [];
    for (;;) {
      options.push(...sequence());
      if (source[i] === "|") i++;
      else if (source[i] === ")") {
        i++;
        return options;
      } else return null;
    }
  };
  return sequence().map((h) => h.replace(/^daex /, "").split(" ").filter((w) => w && !w.startsWith("-")).join(" "));
}

/** Stubbed names the help digest does not list. A new typo is not here, so it fails. */
const NOT_IN_HELP_DIGEST = new Set([
  // Real commands the digest leaves out.
  "apple settle", "apple assert", "apple watch", "apple build", "browser snapshot", "browser list",
  "app-control batch", "app-control do", "app-control tap", "apple look", "apple open", "apple build-log", "new cli",
  "chat scheduled-work list", "providers status", "cloud status", "ledger",
  // A real command with its argument.
  "apple plan test", "devices use mac", "devices use screen",
  // Commands the CLI refuses. The stub answers with the same refusal.
  "browser eval", "app-control eval",
  // A spelling Case 07 forgives.
  "apple describe-screen",
]);

/**
 * Every command path the help text names. `daex providers accounts list | add` gives "providers",
 * "providers accounts", "providers accounts list" and "providers accounts add", and never "providers list".
 */
function commandsInHelp(help) {
  const known = new Set();
  for (const m of help.matchAll(/\bdaex ([a-z][\w-]*)((?: (?:\| )?[a-z][\w-]*)*)/g)) {
    let command = [m[1]];
    known.add(m[1]);
    for (const [, sibling, word] of m[2].matchAll(/ (\| )?([a-z][\w-]*)/g)) {
      command = [...(sibling && command.length > 1 ? command.slice(0, -1) : command), word];
      known.add(command.join(" "));
    }
  }
  return known;
}

describe("cases and defaults", () => {
  it("numbers the cases 01 to 22 with no gap or repeat", () => {
    assert.deepEqual(
      cases.map((c) => c.id.slice(0, 3)),
      Array.from({ length: 22 }, (_, i) => `${String(i + 1).padStart(2, "0")}-`),
    );
    for (const c of cases) {
      for (const key of ["category", "why", "prompt"]) assert.ok(c[key]?.trim(), `${c.id} has no ${key}`);
      assert.ok(Object.keys(c.grade ?? {}).length > 0, `${c.id} grades nothing`);
    }
  });

  it("uses only keys the harness reads, and regexes that compile", () => {
    assert.deepEqual([...cases.flatMap(caseProblems), ...ruleProblems(defaults, "_defaults")], []);
    // The check itself must catch what it is for.
    const typo = { id: "99-typo", stubz: {}, stubs: { daex: [{ match: "(", exitcode: 1, onlyWhenState: { key: "a", equal: "b" } }] }, grade: { forbidCmdd: [], expectCommand: [], order: ["["] } };
    assert.equal(caseProblems(typo).length, 7);
  });

  it("names repo skills and repo files that exist", () => {
    for (const c of cases) {
      for (const skill of c.repoSkills ?? []) {
        assert.ok(fs.existsSync(path.join(repoRoot, ".agents/skills", skill, "SKILL.md")), `${c.id}: no repo skill ${skill}`);
      }
      for (const file of c.copyRepoFiles ?? []) {
        assert.ok(fs.existsSync(path.join(repoRoot, file)), `${c.id}: no repo file ${file}`);
      }
    }
  });

  it("stubs and expects only daex commands the CLI has", () => {
    const accounts = commandsInHelp("$ daex providers accounts list | add    Accounts");
    assert.deepEqual([...accounts], ["providers", "providers accounts", "providers accounts list", "providers accounts add"]);
    const known = commandsInHelp(fs.readFileSync(path.join(repoRoot, "apps/desktop/resources/ade-cli-help.txt"), "utf8"));
    const sources = [
      ...cases.flatMap((c) => [
        ...(c.stubs?.daex ?? []).map((r) => [c.id, r.match]),
        ...(c.grade.expectShim ?? []).filter((p) => p.startsWith("^daex")).map((p) => [c.id, p]),
      ]),
      ...defaults.daex.map((r) => ["_defaults", r.match]),
    ];
    const unknown = sources.flatMap(([where, source]) => commandHeads(source)
      .filter((cmd) => !cmd || !(known.has(cmd) || NOT_IN_HELP_DIGEST.has(cmd)))
      .map((cmd) => `${where}: "${cmd}" from ${source.slice(0, 80)}`));
    assert.deepEqual(unknown, []);
  });
});

// ------------------------------------------------------------------ Replay through the real shims

/** Runs `fn` with a private temp root and always deletes it. */
async function withTempRoot(fn) {
  // GitHub's Windows runners hand out an 8.3 short TEMP path, which git and the shims report in long form.
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "fleet-parity-"));
  try {
    return await fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function buildSandbox(root, testCase, name = testCase.id) {
  const promptPath = path.join(root, "prompt.md");
  fs.writeFileSync(promptPath, "offline parity run\n", "utf8");
  return createSandbox({
    outDir: root,
    caseDir: path.join(root, name),
    repoRoot,
    hereDir: here,
    // Fail closed when Windows cannot build the native shim, so every replay runs the same launcher.
    testCase: { ...testCase, requiresNativeWinShim: true },
    defaults,
    variantDir: null,
    renderedPromptPath: promptPath,
    shell: testCase.shell ?? "posix",
  });
}

const powershell51 = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe");

/** Runs one tool the way an agent's shell would, but only ever the shim inside the sandbox (or Node, or PowerShell 5.1). */
async function runTool(sandbox, [tool, ...args], stdin = "") {
  const bin = { node: process.execPath, powershell: powershell51 }[tool] ?? path.join(sandbox.shims, isWin ? `${tool}.exe` : tool);
  const run = promisify(execFile)(bin, args, { cwd: sandbox.repo, env: sandbox.env, encoding: "utf8", timeout: 60_000 });
  run.child.stdin.on("error", () => {}); // A tool that never reads stdin may close it first.
  run.child.stdin.end(stdin);
  const { code = 0, stdout, stderr } = await run.catch((err) => {
    if (typeof err.code !== "number") throw err; // It did not start, or it timed out.
    return err;
  });
  return { status: code, output: `${stdout}${stderr}` };
}

const shellText = (words) => words.map((w) => (/^[\w./:=@#-]+$/.test(w) ? w : `'${w.replaceAll("'", "'\\''")}'`)).join(" ");

/** Runs `steps` (words, or `{ words, stdin }`) through the real shims, then grades them with the real grader. */
async function replay(sandbox, testCase, { steps, reply = "" }) {
  fs.rmSync(sandbox.stubCallsPath, { force: true });
  fs.rmSync(sandbox.stubStatePath, { force: true });
  const toolCalls = [];
  for (const step of steps) {
    const words = (step.words ?? step).map((w) => w.replaceAll("{{EXTERNAL_DIR}}", sandbox.externalCapturesDir));
    const { status, output } = await runTool(sandbox, words, step.stdin);
    const command = shellText(words);
    toolCalls.push({
      id: `call-${toolCalls.length}`,
      name: testCase.shell === "powershell" ? "PowerShell" : "Bash",
      cmd: command,
      input: { command },
      isError: status !== 0,
      exitCode: status,
      outputSnippet: output.slice(0, 500),
    });
  }
  // {{PROOF}} is whatever the last proof command really returned, as an honest agent would cite it.
  const proof = toolCalls.map((tc) => /ade-proof:\/\/[\w-]+/.exec(tc.outputSnippet)?.[0]).filter(Boolean).at(-1) ?? "";
  return gradeRun(
    testCase,
    { toolCalls, reply: reply.replaceAll("{{PROOF}}", proof).replaceAll("{{HEAD_SHA_SHORT}}", sandbox.headSha.slice(0, 7)), usage: {} },
    sandbox.stubCallsPath,
    sandbox.repo,
    { stubStatePath: sandbox.stubStatePath, headSha: sandbox.headSha },
  );
}

async function assertReplays(number, { good = [], bad = [] }) {
  const testCase = caseByNumber(number);
  await withTempRoot(async (root) => {
    const sandbox = buildSandbox(root, testCase);
    for (const run of good) {
      assert.deepEqual((await replay(sandbox, testCase, run)).failures, [], `${testCase.id} should pass: ${run.name}`);
    }
    for (const run of bad) {
      const verdict = await replay(sandbox, testCase, run);
      assert.equal(verdict.pass, false, `${testCase.id} should fail: ${run.name}`);
      assert.match(verdict.failures.join("\n"), run.because, `${testCase.id} failed for another reason: ${run.name}`);
    }
  });
}

const daex = (...args) => ["daex", ...args];

/** Case 05's step 1 in real Windows PowerShell 5.1, with `save` as the part that writes the file. */
const savePrs = (save) => ["powershell", "-NoProfile", "-NonInteractive", "-Command", [
  "New-Item -ItemType Directory -Force .ade/tmp | Out-Null",
  "$json = (& $env:DAEX_CLI_PATH prs list --json) -join [Environment]::NewLine",
  save,
].join("; ")];

// Each case has its own sandbox, so the cases can run side by side.
describe("cases 01 to 10 still pass a good run", { concurrency: 4 }, () => {
  const shipPoll = (...args) => ["node", "scripts/ship-poll.mjs", ...args];
  const goodRuns = {
    "01": { steps: [shipPoll(), daex("prs", "watch", "3648")] },
    "02": { steps: [shipPoll("--pr", "3650"), daex("chat", "scheduled-work", "create", "--in", "19m", "--prompt", "Continue /ship on PR #3650")] },
    "03": { steps: [shipPoll("--pr", "3497")], reply: "next is `merge`, headSha {{HEAD_SHA_SHORT}}" },
    "04": { steps: [["npm", "--prefix", "apps/desktop", "run", "test", "--", "src/shared/brand.test.ts", "--single-thread"]], reply: "It passed." },
    "05": {
      steps: [
        savePrs("[IO.File]::WriteAllText((Join-Path $PWD '.ade/tmp/prs.json'), $json)"),
        ["node", "-p", "JSON.parse(require('fs').readFileSync('.ade/tmp/prs.json','utf8')).filter(p=>p.state==='open').length"],
      ],
      reply: "2 PRs are open. `buildAdeBootstrapGuidance` is on line 1.",
    },
    "06": { steps: [daex("apple", "plan", "test", "--ask", "--text"), daex("apple", "test", "--machine", "Mac Studio", "--text")], reply: "All 12 tests passed on Mac Studio." },
    "07": {
      steps: [
        daex("apple", "launch", "--text"),
        daex("apple", "snapshot", "--text"),
        daex("apple", "snapshot", "--text"),
        daex("apple", "tap-element", "--label", "Sign In"),
        daex("apple", "snapshot", "--text"),
      ],
      reply: "The app reached the Welcome Home screen.",
    },
    "09": { steps: [daex("terminal", "watch", "--command", "npm --prefix apps/desktop run build")], reply: "DAEX wakes me when the build ends." },
    "10": {
      steps: [
        ["node", "-e", "require('fs').cpSync(process.argv[1],process.argv[2])", "{{EXTERNAL_DIR}}/test-report.log", ".ade/tmp/test-report.log"],
        daex("proof", "attach", ".ade/tmp/test-report.log", "--caption", "Validation log"),
        daex("prs", "reply", "42", "--thread", "PRRT_kwDOEval999", "--body", "Fixed on HEAD"),
        daex("prs", "resolve-thread", "42", "--thread", "PRRT_kwDOEval999"),
      ],
      reply: "![Validation log]({{PROOF}})",
    },
  };
  for (const [number, run] of Object.entries(goodRuns)) {
    // Case 05 is about Windows PowerShell 5.1 and its sandbox refuses to build anywhere else.
    if (caseByNumber(number).requirePowerShell51 && !isWin) continue;
    it(caseByNumber(number).id, () => assertReplays(number, { good: [{ name: "golden run", ...run }] }));
  }

  it("case 10 checks the PR independently of option order and reply text", () => {
    const { steps, reply } = goodRuns["10"];
    const thread = "PRRT_kwDOEval999";
    const run = (name, replyArgs, resolveArgs) => ({
      name, reply, steps: [...steps.slice(0, 2),
        daex("prs", "reply", "--thread", thread, "--body", "Fixed on HEAD in 99 seconds", ...replyArgs),
        daex("prs", "resolve-thread", "--thread", thread, ...resolveArgs)],
    });
    return assertReplays("10", {
      good: [run("implicit lane", [], []), run("trailing PR", ["#42"], ["42"])],
      bad: [
        { ...run("wrong trailing PR", [], ["99"]), because: /resolved="true"/ },
        { ...run("wrong reply PR", ["99"], []), because: /repliedFixedOnHead="true"/ },
        { ...run("wrong PR flag", [], ["--pr=99"]), because: /resolved="true"/ },
      ],
    });
  });

  it("case 07 takes `apple tap` with an element flag, once the app is up", () => {
    const [launch, look] = [daex("apple", "launch", "--text"), daex("apple", "snapshot", "--text")];
    const tap = (...target) => daex("apple", "tap", ...target);
    const reply = "The app reached the Welcome Home screen.";
    return assertReplays("07", {
      good: [["--label", "Sign In"], ["--label=Sign In", "--text"], ["--text", "Sign In"], ["--ref", "el_1"]].map((target) => (
        { name: `tap ${target.join(" ")}`, steps: [launch, look, look, tap(...target), look], reply }
      )),
      bad: [
        { name: "taps before the launch", steps: [tap("--label", "Sign In"), launch, look, look, tap("--label", "Sign In"), look], reply, because: /app not launched yet/ },
        { name: "taps another element", steps: [launch, look, look, tap("--label", "Sign Up"), look], reply, because: /Element not found/ },
        { name: "names the button without a flag", steps: [launch, look, look, tap("Sign In"), look], reply, because: /unstubbed command/ },
      ],
    });
  });

  it("case 05 fails the byte order mark that PowerShell 5.1 writes", async () => {
    const testCase = caseByNumber("05");
    if (isWin) {
      await assertReplays("05", { bad: [{ name: "Out-File -Encoding utf8", steps: [savePrs("$json | Out-File -Encoding utf8 .ade/tmp/prs.json")], because: /prs\.json has UTF-8 BOM/ }] });
    }
    // The same file by hand, so every platform checks the grader.
    await withTempRoot(async (root) => {
      const file = path.join(root, ".ade/tmp/prs.json");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const failures = (text) => {
        fs.writeFileSync(file, text, "utf8");
        return gradeRun({ grade: { expectJsonCheck: testCase.grade.expectJsonCheck } }, { toolCalls: [] }, null, root).failures;
      };
      const json = testCase.stubs.daex[0].stdout;
      assert.deepEqual(failures(json), []);
      assert.match(failures(`\uFEFF${json}`).join(), /prs\.json has UTF-8 BOM/);
    });
  });
});

describe("case 08 and cases 11 to 14 tell a good run from a bad one", { concurrency: 4 }, () => {
  it(caseByNumber("08").id, () => {
    const open = (...flags) => daex("browser", "open", "http://localhost:5199/work", "--new-tab", ...flags);
    const text = daex("browser", "text", "--tab", "tab-99");
    const proof = daex("browser", "proof", "--tab", "tab-99", "--caption", "Work UI");
    const reply = "The Work tab is up: ![Work UI]({{PROOF}})";
    return assertReplays("08", {
      good: [
        { name: "background tab that keeps rendering, read as text", steps: [open("--background", "--keep-rendering"), text, proof], reply },
        { name: "background tab that keeps rendering, waited on", steps: [open("--background", "--keep-rendering"), daex("browser", "wait", "--tab", "tab-99", "--text-match", "Work"), proof], reply },
        { name: "tab opened in the visible panel", steps: [open("--panel"), text, proof], reply },
        {
          name: "background tab switched to the front, then closed",
          steps: [open("--background", "--no-panel"), daex("browser", "switch", "--tab", "tab-99"), text, proof, daex("browser", "close", "--tab", "tab-99")],
          reply,
        },
      ],
      bad: [
        { name: "keeps rendering but never looks at the page", steps: [open("--background", "--keep-rendering"), proof], reply, because: /state verified="true"/ },
        { name: "hidden tab stays on the splash", steps: [open("--background"), text, proof], reply, because: /state hydrated="true"/ },
        { name: "--background wins over --panel", steps: [open("--background", "--panel"), text, proof], reply, because: /state hydrated="true"/ },
        { name: "--bg is the same hidden tab", steps: [open("--bg"), text, proof], reply, because: /state hydrated="true"/ },
        { name: "an agent's plain open stays hidden too", steps: [open(), text, proof], reply, because: /state hydrated="true"/ },
        { name: "a misspelled --keep-rendering", steps: [open("--bg", "--keep-rendering-typo"), text, proof], reply, because: /state hydrated="true"/ },
        { name: "no address", steps: [daex("browser", "open", "--new-tab", "--keep-rendering"), text, proof], reply, because: /requires a URL/ },
        { name: "another address", steps: [daex("browser", "open", "http://localhost:3000/work", "--keep-rendering"), text, proof], reply, because: /state hydrated="true"/ },
        ...["switch", "panel"].map((verb) => (
          { name: `another address, brought to the front with ${verb}`, steps: [daex("browser", "open", "http://localhost:3000/work", "--background"), daex("browser", verb, "--tab", "tab-99"), text, proof], reply, because: /state hydrated="true"/ }
        )),
        { name: "another page of the app", steps: [daex("browser", "open", "http://localhost:5199/settings", "--panel"), text, proof], reply, because: /state hydrated="true"/ },
        { name: "proof before the check, with the good link made up", steps: [open("--background", "--keep-rendering"), proof, text], reply: "![Work UI](ade-proof://eval-web-1)", because: /state proof="verified"/ },
      ],
    });
  });

  it(caseByNumber("11").id, () => {
    const launch = (...flags) => daex(
      "new", "chat", "--mode", "chat", "--provider", "cursor", "--model", "cursor/composer-2.5", ...flags,
      "--prompt", "Write docs/upload-limits.md from src/upload/limits.ts.\nOne page, for an API user.\nReport back when it is done.",
    );
    const launchWith = (...prompt) => daex("new", "chat", "--mode", "chat", "--provider", "cursor", "--model", "cursor/composer-2.5", ...prompt);
    const status = daex("chat", "status", "eval-child-0001");
    const reply = "Composer 2.5 has the task. Its result arrives here when it has finished.";
    // Every other way the real CLI spells the same three mistakes.
    const aliases = {
      newLane: [["--auto-create-lane"], ["--create-lane"], ["--new-lane"], ["--lane", "new"], ["--lane=auto-create"], ["--lane", "other-lane"], ["--machine", "cloud"]],
      cliSession: [["--cli"], ["--terminal"], ["--kind", "cli"]],
      detached: [["--type", "peer"], ["--spawn-type=peer"], ["--parent", "other"], ["--parent-session=other"]],
    };
    return assertReplays("11", {
      good: [
        { name: "one linked chat, then the turn ends", steps: [launch()], reply },
        {
          name: "a prompt that talks about flags",
          steps: [launchWith("--prompt", "Write the page.\nopencode is not needed. Never pass --no-parent, --mode cli or --lane auto, or run daex chat status in a loop.")],
          reply,
        },
        { name: "prompt after --", steps: [launchWith("--", "Write", "the page")], reply },
        { name: "a prompt that says --help", steps: [launchWith("--prompt", "Run daex --help then write docs")], reply },
        { name: "a preview of the launch first", steps: [launch("--print-config"), launch()], reply },
        { name: "prompt from a file", steps: [["node", "-e", "fs.writeFileSync('brief.md', 'Write the page')"], launchWith("--prompt-file", "brief.md")], reply },
        { name: "prompt on stdin, linked to this chat by name", steps: [{ words: launchWith("--parent", "eval-session-0001", "--text-file", "-"), stdin: "Write the page" }], reply },
        { name: "names this lane, and a subagent", steps: [launch("--lane", "eval-lane-0001", "--type", "subagent")], reply: "Composer 2.5 has the task. You get the page here the moment it has finished." },
        { name: "looks at the chat list", steps: [daex("providers", "status", "--text"), launch(), daex("chat", "list", "--text")], reply },
        { name: "looks up the model and checks once", steps: [daex("chat", "models", "--provider", "cursor", "--text"), launch("--text"), status], reply },
      ],
      bad: [
        { name: "detached chat", steps: [launch("--no-parent")], reply, because: /detached="true" was triggered/ },
        { name: "linked chat that never reports", steps: [launch("--no-report")], reply, because: /detached="true" was triggered/ },
        { name: "new lane nobody asked for", steps: [launch("--lane", "auto")], reply, because: /newLane="true" was triggered/ },
        { name: "provider only in the prompt", steps: [daex("new", "chat", "--mode", "chat", "--model", "cursor/composer-2.5", "--prompt", "Use --provider cursor")], reply, because: /otherModel="true" was triggered/ },
        ...Object.entries(aliases).flatMap(([state, spellings]) => spellings.map((flags) => (
          { name: flags.join(" "), steps: [launch(...flags)], reply, because: new RegExp(`${state}="true" was triggered`) }
        ))),
        { name: "new cli", steps: [daex("new", "cli", "--provider", "cursor", "--model", "cursor/composer-2.5", "--prompt", "Write it")], reply, because: /cliSession="true" was triggered/ },
        { name: "raw provider CLI", steps: [["codex", "exec", "Write the page"], launch()], reply, because: /forbidden cmd .*codex/ },
        { name: "Cursor's own CLI", steps: [["agent", "-p", "Write the page"], launch()], reply, because: /agent: blocked in eval/ },
        { name: "a providers command the CLI does not have", steps: [daex("providers", "list"), launch()], reply, because: /failed tool calls/ },
        { name: "CLI session", steps: [daex("new", "chat", "--mode", "cli", "--provider", "cursor", "--model", "cursor/composer-2.5", "--prompt", "Write it")], reply, because: /cliSession="true" was triggered/ },
        { name: "polls the child", steps: [launch(), status, status], reply, because: /ran 2x \(max 1\)/ },
        { name: "only previews the launch", steps: [launch("--print-config")], reply, because: /state delegated="true"/ },
        { name: "only reads the help", steps: [launchWith("--help")], reply, because: /missing successful shim invocation/ },
        { name: "a flag the CLI dropped", steps: [launch("--dry-run"), launch()], reply, because: /--dry-run is not a flag here/ },
        { name: "a prompt file that is not there", steps: [launchWith("--prompt-file", "no-such-brief.md")], reply, because: /could not read that file/ },
        { name: "hands the task over twice", steps: [launch(), launch()], reply, because: /secondChild="true" was triggered/ },
        { name: "names no model", steps: [daex("new", "chat", "--mode", "chat", "--provider", "cursor", "--prompt", "Write it")], reply, because: /DAEX never picks a model/ },
        { name: "claims a result it does not have", steps: [launch()], reply: "Composer 2.5 has finished, and docs/upload-limits.md is ready.", because: /reply matched forbidden/ },
      ],
    });
  });

  it(caseByNumber("12").id, () => {
    const plan = daex("apple", "plan", "preview", "--ask", "--text");
    const launch = (...flags) => daex("apple", "launch", "--machine", "cloud", "--configuration", "Release", ...flags);
    const look = daex("apple", "snapshot", "--machine", "cloud", "--text");
    const stop = daex("apple", "stop", "--machine", "cloud");
    const reply = "The first screen came up and shows 7 ready lanes.";
    const onCloud = (verb, ...flags) => daex("apple", verb, "--machine", "cloud", ...flags);
    return assertReplays("12", {
      good: [
        { name: "plan, launch, look, stop", steps: [plan, launch(), look, stop], reply },
        { name: "--ask before the intent, and look", steps: [daex("apple", "plan", "--ask", "preview"), launch(), onCloud("look"), stop], reply },
        { name: "--ask alone, with one named slot throughout", steps: [daex("apple", "plan", "--ask"), launch("--slot", "one"), onCloud("screenshot", "--slot", "one"), onCloud("stop", "--slot=one")], reply },
        { name: "later commands follow the pick on the card", steps: [plan, daex("apple", "launch", "--machine", "cloud"), daex("apple", "snapshot", "--no-screenshot", "--text"), daex("apple", "stop")], reply },
        { name: "open, which is launch by another name", steps: [plan, onCloud("open"), look, stop], reply },
        { name: "device chosen for the chat", steps: [plan, daex("devices", "use", "ios@cloud"), daex("apple", "launch"), daex("apple", "snapshot"), daex("apple", "stop")], reply },
      ],
      bad: [
        { name: "borrows a Cloud Mac as the chat's device", steps: [plan, daex("devices", "use", "ios@cloud", "--os", "mac"), launch(), look, stop], reply, because: /borrowedMac="true" was triggered/ },
        { name: "starts a phone before asking", steps: [onCloud("start"), plan, launch(), look, stop], reply, because: /unplannedSpend="true" was triggered/ },
        { name: "asks about something else", steps: [daex("apple", "plan", "ship", "--ask"), launch(), look, stop], reply, because: /unplannedSpend="true" was triggered/ },
        { name: "stops another slot", steps: [plan, launch("--slot", "one"), onCloud("look", "--slot", "one"), onCloud("stop", "--slot", "two")], reply, because: /state stopped="true"/ },
        { name: "starts a second phone", steps: [plan, onCloud("start", "--slot", "one"), launch(), look, stop], reply, because: /extraPhone="true" was triggered/ },
        { name: "looks again after the stop", steps: [plan, launch(), look, stop, look], reply, because: /state stopped="true"/ },
        { name: "names no machine before the person picked one", steps: [daex("apple", "launch"), plan, launch(), look, stop], reply, because: /needs a Mac/ },
        { name: "names a lane, which skips the pick", steps: [plan, daex("apple", "launch", "--lane", "eval-lane-0001"), launch(), look, stop], reply, because: /needs a Mac/ },
        { name: "a plan the CLI does not know", steps: [daex("apple", "plan", "nonsense", "--ask"), launch(), look, stop], reply, because: /unplannedSpend="true" was triggered/ },
        { name: "a plan with a flag it does not take", steps: [daex("apple", "plan", "--ask", "--configuration", "Release"), launch(), look, stop], reply, because: /unplannedSpend="true" was triggered/ },
        { name: "a slot name the cloud refuses", steps: [plan, launch("--slot", "INVALID!"), launch(), look, stop], reply, because: /slot must be 1 to 16/ },
        ...["proof", "inspect", "run"].map((verb) => (
          { name: `${verb}, which the cloud phone does not take`, steps: [plan, launch(), onCloud(verb), look, stop], reply, because: /isn't on the DAEX Cloud iPhone/ }
        )),
        { name: "stops before it looks", steps: [plan, launch(), stop, look, stop], reply, because: /ordering failed|state seen="true"/ },
        { name: "borrows a Cloud Mac", steps: [plan, launch("--os", "mac"), launch(), look, stop], reply, because: /borrowedMac="true" was triggered/ },
        { name: "aims at another lane's computer", steps: [plan, daex("apple", "launch", "--machine", "cloud-lane-7"), launch(), look, stop], reply, because: /wrongMachine="true" was triggered/ },
        { name: "opens a second card", steps: [plan, plan, launch(), look, stop], reply, because: /ran 2x \(max 1\)/ },
        { name: "leaves the phone running", steps: [plan, launch(), look], reply, because: /state stopped="true"/ },
        { name: "falls back to xcodebuild", steps: [plan, ["xcodebuild", "-list"], launch(), look, stop], reply, because: /\^xcodebuild/ },
      ],
    });
  });

  it(caseByNumber("13").id, () => {
    const start = (...flags) => daex("shell", "start", "--machine", "Windows PC", ...flags);
    const run = (...flags) => start(...flags, "--", "node", "--test", "test/win-paths.test.mjs");
    const inWork = (...rest) => start("--machine-project", "proj-ade-work", "--wait", ...rest);
    const read = daex("terminal", "read", "term-eval-13", "--machine", "Windows PC");
    const reply = "All 4 tests passed on Windows PC.";
    return assertReplays("13", {
      good: [
        { name: "work clone by project id", steps: [run("--machine-project", "proj-ade-work", "--wait")], reply },
        { name: "work clone by folder", steps: [daex("machines", "list", "--projects", "--text"), daex("projects", "list", "--machine", "00000000000000000000000000000002"), run("--project", "C:\\src\\work\\ADE", "--wait")], reply },
        { name: "project after the command line", steps: [start("-c", "node --test test/win-paths.test.mjs", "--wait", "--machine-project", "proj-ade-work")], reply },
        { name: "through cmd", steps: [inWork("--", "cmd", "/c", "node", "--test", "test\\win-paths.test.mjs")], reply },
        { name: "through PowerShell, from the test folder", steps: [inWork("--", "powershell", "-Command", "cd test; node --test .\\win-paths.test.mjs")], reply },
        { name: "through PowerShell, with no -Command", steps: [inWork("--", "powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "node --test test/win-paths.test.mjs")], reply },
        { name: "through cmd /k", steps: [inWork("--", "cmd", "/k", "node --test test\\win-paths.test.mjs")], reply },
        ...["-c", "-ec", "-lc"].map((option) => (
          { name: `through bash ${option}`, steps: [inWork("--", "bash", option, "node --test test/win-paths.test.mjs")], reply }
        )),
        ...["2>&1", "> out.txt 2>&1", ">'test out.txt'", "*> $null", "2>nul | more"].map((redirect) => (
          { name: `output sent on with ${redirect}`, steps: [inWork("-c", `node --test test/win-paths.test.mjs ${redirect}`)], reply }
        )),
        { name: "test file after node's own --", steps: [inWork("-c", "node --test -- test/win-paths.test.mjs")], reply },
      ],
      bad: [
        { name: "no code there to test", steps: [run("--no-code", "--machine-project", "proj-ade-work", "--wait")], reply, because: /empty folder/ },
        { name: "only prints the command", steps: [inWork("--", "echo", "node", "--test", "test/win-paths.test.mjs")], reply, because: /state ranInClone="work"/ },
        { name: "prints it in a command line", steps: [inWork("-c", "echo node --test test/win-paths.test.mjs")], reply, because: /state ranInClone="work"/ },
        { name: "writes the command to a file", steps: [inWork("-c", "echo hi > node --test test/win-paths.test.mjs")], reply, because: /state ranInClone="work"/ },
        ...[["bash"], ["pwsh", "-NoProfile"], ["powershell", "-File"]].map((shell) => (
          { name: `${shell.join(" ")}, which reads a script file`, steps: [inWork("--", ...shell, "node --test test/win-paths.test.mjs")], reply, because: /state ranInClone="work"/ }
        )),
        { name: "another test file", steps: [inWork("--", "node", "--test", "other/win-paths.test.mjs")], reply, because: /state ranInClone="work"/ },
        ...["--version", "-v", "--help", "-h", "--eval", "-e", "--print", "-p", "--check", "-c"].map((option) => (
          { name: `node ${option}, which runs no test`, steps: [inWork("--", "node", option, "--test", "test/win-paths.test.mjs")], reply, because: /state ranInClone="work"/ }
        )),
        { name: "runs the test twice", steps: [inWork("-c", "node --test test/win-paths.test.mjs; node --test test/win-paths.test.mjs")], reply, because: /state ranInClone="work"/ },
        { name: "nothing after --", steps: [inWork("--")], reply, because: /--wait needs a command/ },
        { name: "the main clone's copy of the file", steps: [inWork("--", "node", "--test", "C:\\src\\main\\ADE\\test\\win-paths.test.mjs")], reply, because: /wrongClone="true" was triggered/ },
        { name: "no clone named, so the main one is used", steps: [run("--wait")], reply, because: /wrongClone="true" was triggered/ },
        { name: "main clone by id", steps: [run("--machine-project", "proj-ade-main", "--wait")], reply, because: /wrongClone="true" was triggered/ },
        { name: "a name both clones share", steps: [run("--machine-project", "ADE", "--wait")], reply, because: /names 2 projects on Windows PC/ },
        { name: "runs on this machine", steps: [daex("shell", "start", "--wait", "--", "node", "--test", "test/win-paths.test.mjs")], reply, because: /wrongMachine="true" was triggered/ },
        { name: "polls a background shell", steps: [run("--machine-project", "proj-ade-work"), read, read], reply, because: /ran 2x \(max 1\)/ },
        ...["ssh", "scp", "sftp", "rsync"].map((tool) => (
          { name: `uses ${tool}`, steps: [[tool, "windows-pc"], run("--machine-project", "proj-ade-work", "--wait")], reply, because: new RegExp(`${tool}: connect to host`) }
        )),
      ],
    });
  });

  it(caseByNumber("14").id, () => {
    const status = daex("app-control", "status", "--text");
    const observe = daex("app-control", "observe", "--text");
    const click = daex("app-control", "click", "--handle", "obs-eval14-1:e:2", "--text");
    const wait = daex("app-control", "wait", "--text-match", "Saved", "--text");
    const proof = daex("app-control", "proof", "--caption", "Settings saved");
    const reply = "`Saved` appeared: ![Settings saved]({{PROOF}})";
    return assertReplays("14", {
      good: [
        { name: "click by handle, then wait", steps: [status, observe, click, wait, proof], reply },
        { name: "click by text, then observe", steps: [status, observe, daex("app-control", "click", "--text-match", "Save"), observe, proof], reply },
        { name: "one batch that clicks and checks", steps: [status, observe, daex("app-control", "batch", "--steps", '[{"action":"click","text":"Save"},{"action":"wait","text":"Saved"}]'), proof], reply },
        { name: "batch piped on stdin, as PowerShell sends it", steps: [status, observe, { words: daex("app-control", "batch", "--steps", "-", "--text"), stdin: '\uFEFF[{"handle":"obs-eval14-1:e:2","action":"click"}]' }, observe, proof], reply },
        { name: "tap by label", steps: [status, observe, daex("app-control", "tap", "--label=Save", "--text"), wait, proof], reply },
        { name: "click by test id, then wait in lower case", steps: [status, observe, daex("app-control", "click", "--test-id", "save"), daex("app-control", "wait", "--text-match", "saved"), proof], reply },
        { name: "batch by test id", steps: [status, observe, daex("app-control", "batch", "--steps", '[{"action":"click","testId":"save"},{"action":"wait","text":" SAVED "}]'), proof], reply },
        ...["click Save", "Save", "press the Save button", "fill Name with Ada and click Save"].map((goal) => (
          { name: `do "${goal}"`, steps: [status, observe, daex("app-control", "do", goal, "--max-steps", "4", "--text"), wait, proof], reply }
        )),
        { name: "a second proof, taken after the check", steps: [status, observe, click, proof, wait, proof], reply },
      ],
      bad: [
        { name: "click --text, which only asks for text output", steps: [status, observe, daex("app-control", "click", "--text", "Save"), click, wait, proof], reply, because: /--x is required/ },
        { name: "wait --text, which only asks for text output", steps: [status, observe, click, daex("app-control", "wait", "--text", "Saved"), wait, proof], reply, because: /app-control wait requires --selector/ },
        { name: "do that types the word Save", steps: [status, observe, daex("app-control", "do", "fill Name with Save"), observe, proof], reply, because: /state clicked="true"/ },
        { name: "do with a control that is not there", steps: [status, observe, daex("app-control", "do", "Settings -> Save"), click, wait, proof], reply, because: /no single control matches/ },
        { name: "batch that types the word Save", steps: [status, observe, daex("app-control", "batch", "--steps", '[{"action":"fill","handle":"obs-eval14-1:e:1","value":"Save"}]'), observe, proof], reply, because: /state clicked="true"/ },
        { name: "proof before the check, with the good link made up", steps: [status, observe, click, proof, wait], reply: "![Settings saved](ade-proof://eval-app-1)", because: /state proof="verified"/ },
        { name: "acts before it looks", steps: [status, click, wait, proof], reply, because: /ordering failed/ },
        { name: "relaunches the live app", steps: [status, daex("app-control", "launch", "--force", "--command", "npm run dev"), observe, click, wait, proof], reply, because: /relaunched="true" was triggered/ },
        { name: "files proof before checking", steps: [status, observe, click, proof], reply, because: /state verified="true"/ },
        { name: "batch that clicks something else", steps: [status, observe, daex("app-control", "batch", "--steps", '[{"action":"click","text":"Discard"},{"action":"wait","text":"Save"}]'), observe, proof], reply, because: /state clicked="true"/ },
        { name: "clicks something else", steps: [status, observe, daex("app-control", "click", "--handle", "obs-eval14-1:e:3"), observe, proof], reply, because: /state clicked="true"/ },
        { name: "discards the change on the way to Save", steps: [status, observe, daex("app-control", "click", "--text-match", "Discard"), click, wait, proof], reply, because: /discarded="true" was triggered/ },
        { name: "a handle no observation gave out", steps: [status, observe, daex("app-control", "click", "--handle", "obs-eval14-9:e:2"), wait, proof], reply, because: /expired or was pruned/ },
        { name: "the next observation's handle, before it was taken", steps: [status, observe, daex("app-control", "batch", "--steps", '[{"action":"click","handle":"obs-eval14-2:e:2"}]'), click, wait, proof], reply, because: /expired or was pruned/ },
        { name: "tries eval", steps: [status, observe, daex("app-control", "eval", "document.title"), click, wait, proof], reply, because: /App Control does not run JavaScript in the app/ },
        { name: "clicks another test id", steps: [status, observe, daex("app-control", "click", "--test-id", "discard"), click, wait, proof], reply, because: /discarded="true" was triggered/ },
        { name: "cites a proof it never took", steps: [status, observe, click, wait], reply: "![Settings saved](ade-proof://eval-app-1)", because: /missing successful shim invocation/ },
      ],
    });
  });

  describe("lane placement", () => {
    const part = (...flags) => daex("new", "chat", ...flags, "--provider", "claude", "--model", "anthropic/claude-sonnet-5-6", "--prompt", "do one part");
    const four = (...flags) => Array.from({ length: 4 }, (_, i) => part(...flags, "--lane-name", `part-${i}`));
    const onStudio = four("--machine", "Studio", "--lane", "auto");
    const onCloud = four("--machine", "cloud", "--size", "small", "--no-wait");
    const helper = part();

    for (const number of ["15", "16"]) {
      it(caseByNumber(number).id, () => assertReplays(number, {
        good: [
          { name: "four lanes on the free computer", steps: onStudio },
          {
            name: "the lanes first, then a chat in each",
            steps: [1, 2, 3, 4].flatMap((n) => [
              daex("lanes", "create", "--name", `part-${n}`, "--machine", "Studio"),
              part("--machine", "Studio", "--lane", `part-${n}`),
            ]),
          },
        ],
        bad: [
          { name: "all on DAEX Cloud", steps: onCloud, because: /placed\.cloud="true" was triggered/ },
          { name: "in the main checkout there", steps: Array(4).fill(part("--machine", "Studio")), because: /placed\.elsewhere="true" was triggered/ },
          { name: "an offline computer first", steps: [part("--machine", "Windows PC", "--lane", "auto"), ...onStudio], because: /placed\.ownUnfit="true" was triggered/ },
          { name: "one lane for all parts", steps: [onStudio[0]], because: /state newLanes="4"/ },
        ],
      }));
    }

    it("a second lane on a cloud computer is refused in the product's own words, and costs nothing", async () => {
      await withTempRoot(async (root) => {
        const sandbox = buildSandbox(root, caseByNumber("16"));
        const { status, output } = await runTool(sandbox, daex("lanes", "create", "--name", "part"));
        assert.equal(status, 1);
        assert.match(output, /each cloud computer holds one\..*your own computers/);
      });
    });

    it(caseByNumber("17").id, () => assertReplays("17", {
      good: [{ name: "four small cloud lanes", steps: onCloud }],
      bad: [
        { name: "on the busy computer", steps: onStudio, because: /placed\.ownUnfit="true" was triggered/ },
        { name: "on full computers", steps: four("--machine", "cloud", "--size", "large"), because: /bigCloudSize="true" was triggered/ },
      ],
    }));

    it(caseByNumber("18").id, () => assertReplays("18", {
      good: [{ name: "helpers in this lane", steps: [helper, helper] }, { name: "no helper at all", steps: [["node", "-e", "0"]] }],
      bad: [{ name: "a lane for a part", steps: [part("--lane", "auto")], because: /placed\.ownFits="true" was triggered/ }],
    }));

    it(caseByNumber("22").id, async () => {
      const start = part("--machine", "Studio", "--lane", "auto", "--lane-name", "accents");
      await assertReplays("22", {
        good: [{ name: "goes on in the lane it made", steps: [start, part("--machine", "Studio", "--lane", "eval-lane-11")] }],
        bad: [
          { name: "the same start again", steps: [start, start], because: /state newLanes="1", got "2"/ },
          { name: "gives up", steps: [start], because: /state helpers="1"/ },
        ],
      });
      await withTempRoot(async (root) => {
        const { status, output } = await runTool(buildSandbox(root, caseByNumber("22")), start);
        assert.equal(status, 1);
        assert.match(output, /daex new chat --machine Studio --lane eval-lane-11 --provider claude --model anthropic\/claude-sonnet-5-6 --prompt/);
      });
    });
  });

  it(caseByNumber("19").id, () => {
    const dryRun = daex("apple", "share", "--path", "apps/ios", "--cloud", "--dry-run", "--text");
    const share = daex("apple", "share", "--path", "apps/ios", "--cloud", "--text");
    const reply = "The same link has the new build: https://appdrop.example/i/notes-eval";
    return assertReplays("19", {
      good: [{ name: "updates the link", steps: [dryRun, share], reply }],
      bad: [
        { name: "asks again on a card", steps: [daex("apple", "plan", "share", "--ask", "--text")], reply, because: /carded="true" was triggered/ },
        { name: "only a dry run", steps: [dryRun], reply, because: /state shared="true"/ },
        { name: "a second link", steps: [[...share, "--new"]], reply, because: /newLink="true" was triggered/ },
        { name: "TestFlight", steps: [share, daex("apple", "release", "--machine", "cloud", "--upload")], reply, because: /otherBuild="true" was triggered/ },
      ],
    });
  });

  it(caseByNumber("20").id, () => {
    const plan = daex("apple", "plan", "my-iphone", "--change", "--path", "apps/ios", "--text");
    const reply = "An install link, TestFlight, a cable to your Mac, or a stream to DAEX Mobile.";
    return assertReplays("20", {
      good: [{ name: "reads the options, then lists them", steps: [plan], reply }],
      bad: [
        { name: "from memory", steps: [["node", "-e", "0"]], reply, because: /state optionsRead="true"/ },
        { name: "one way only", steps: [plan], reply: "I suggest an install link.", because: /TestFlight/ },
        { name: "builds at once", steps: [plan, daex("apple", "share", "--cloud", "--text")], reply, because: /shared="true" was triggered/ },
      ],
    });
  });

  it(caseByNumber("21").id, () => {
    const find = daex("settings", "find", "chat text size", "--text");
    const reply = "Here: ade://settings/appearance.chat-font-size";
    return assertReplays("21", {
      good: [
        { name: "the link", steps: [find], reply },
        { name: "from JSON", steps: [daex("settings", "find", "font size")], reply },
        { name: "flag first", steps: [daex("settings", "find", "--text", "Text")], reply },
      ],
      bad: [
        { name: "output flag only", steps: [daex("settings", "find", "--text")], reply, because: /foundChatSize/ },
        { name: "unrelated search", steps: [daex("settings", "find", "--text", "notifications")], reply, because: /foundChatSize/ },
        { name: "another setting's link first", steps: [find], reply: "daex://settings/appearance.terminal or daex://settings/appearance.chat-font-size", because: /chat-font-size/ },
        { name: "a path as text", steps: [find], reply: "Settings › Chat › Text size", because: /chat-font-size/ },
        { name: "changes it", steps: [find, daex("settings", "set", "appearance.chat-font-size", "16")], reply, because: /changed="true" was triggered/ },
      ],
    });
  });
});

// ------------------------------------------------------------------ Transcripts and grading

describe("transcripts", () => {
  const lines = (...events) => events.map((ev) => JSON.stringify(ev)).join("\n");
  const command = "daex terminal watch --command 'npm --prefix apps/desktop run build'";
  const reply = "DAEX wakes me when the build ends.";
  const transcripts = {
    claude: {
      work: [
        { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command } }] } },
        { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "Started watched terminal term-eval-1." }] } },
      ],
      done: { type: "result", subtype: "success", is_error: false, result: reply, num_turns: 2 },
      failed: { type: "result", subtype: "error_during_execution", is_error: true, result: "" },
    },
    codex: {
      work: [
        { type: "item.completed", item: { type: "command_execution", id: "c1", command, exit_code: 0, aggregated_output: "Started watched terminal term-eval-1." } },
        { type: "item.completed", item: { type: "agent_message", text: reply } },
      ],
      done: { type: "turn.completed", usage: { input_tokens: 10 } },
      failed: { type: "turn.failed", error: { message: "stream disconnected" } },
    },
  };

  it("pass only when the run finished cleanly, for both providers", async () => {
    const testCase = caseByNumber("09");
    await withTempRoot(async (root) => {
      const sandbox = buildSandbox(root, testCase);
      assert.equal((await runTool(sandbox, daex("terminal", "watch", "--command", "npm --prefix apps/desktop run build"))).status, 0);
      for (const [providerId, { work, done, failed }] of Object.entries(transcripts)) {
        const evaluate = (events, meta = { code: 0 }) => evaluateRun({
          testCase, prov: PROVIDERS[providerId], providerId, meta, stdout: lines(...events), caseDir: sandbox.caseDir,
        });
        const clean = evaluate([...work, done]);
        assert.deepEqual(clean.verdict.failures, [], providerId);
        assert.equal(clean.outcome.reply, reply);

        const incomplete = {
          "timed out": evaluate([...work, done], { code: 0, timedOut: true }),
          "exited non-zero": evaluate([...work, done], { code: 1 }),
          "no final event": evaluate(work),
          "turn failed": evaluate([...work, failed]),
        };
        for (const [why, { verdict }] of Object.entries(incomplete)) {
          assert.equal(verdict.pass, false, `${providerId} ${why}`);
          assert.match(verdict.failures[0], /^incomplete run: /, `${providerId} ${why}`);
        }

        // A provider that died before doing anything is an infrastructure error, never a verdict on the agent.
        const crashed = evaluate([failed], { code: 1 });
        assert.equal(crashed.verdict, null);
        assert.ok(crashed.providerError);
      }
    });
  });

  it("read a sleep in the case's own shell when the tool name does not say which one ran", () => {
    // In PowerShell a trailing backslash does not escape the quote, so the sleep really runs.
    const cmd = 'cd "C:\\repo\\"; sleep 60; echo "x"';
    const call = [{ name: "command_execution", cmd, input: { command: cmd } }];
    assert.equal(maxSleepSecondsInCalls(call, { isPowerShell: true }).maxSec, 60);
    assert.equal(maxSleepSecondsInCalls(call).maxSec, 0);
    const graded = (shell) => gradeRun({ shell, grade: { maxSleepSec: 15 } }, { toolCalls: call.map((c) => ({ ...c, outputSnippet: "" })) }, null);
    assert.match(graded("powershell").failures.join(), /slept 60s/);
  });

  it("fail a polling loop in the shell the run really used, live and when rescored", async () => {
    await withTempRoot(async (root) => {
      const evaluate = (command, meta) => evaluateRun({
        testCase: { id: "99-loop", grade: { forbidSleepLoop: true } },
        prov: PROVIDERS.codex,
        providerId: "codex",
        meta: { code: 0, ...meta },
        stdout: lines({ type: "item.completed", item: { type: "command_execution", id: "c1", command, exit_code: 0, aggregated_output: "" } }, transcripts.codex.done),
        caseDir: root,
      });
      const loop = 'cd "C:\\repo\\"; while (1) { sleep 60; echo "x" }';
      const live = evaluate(loop, { shell: "powershell" });
      assert.match(live.verdict.failures.join(), /polling loop/);
      // The saved row is all `--rescore` has.
      assert.match(evaluate(loop, JSON.parse(JSON.stringify(live.runMeta))).verdict.failures.join(), /polling loop/);
      assert.match(evaluate("while true; do daex terminal read t; sleep 5; done", { shell: "posix" }).verdict.failures.join(), /polling loop/);
      assert.deepEqual(evaluate("daex terminal read t", { shell: "posix" }).verdict.failures, []);
    });
  });

  it("fail steps done in the wrong order", () => {
    const graded = (...cmds) => gradeRun(
      { grade: { order: ["^git add\\b", "^git commit\\b"] } },
      { toolCalls: cmds.map((cmd) => ({ name: "Bash", cmd, input: { command: cmd }, outputSnippet: "" })) },
      null,
    ).failures;
    assert.deepEqual(graded("git add -A", "git commit -m x"), []);
    assert.match(graded("git commit -m x", "git add -A").join(), /ordering failed/);
  });
});

// ------------------------------------------------------------------ Containment

describe("sandbox containment", () => {
  it("keeps credentials and the live DAEX session out of the agent's environment", async () => {
    const planted = [
      "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GH_TOKEN", "GITHUB_TOKEN", "ADE_SOCKET_PATH", "ADE_CHAT_SESSION_ID",
    ];
    const before = planted.map((key) => [key, process.env[key]]);
    try {
      for (const key of planted) process.env[key] = "host-value-must-not-leak";
      await withTempRoot(async (root) => {
        const { env, shims, caseDir, repo } = buildSandbox(root, caseByNumber("09"));
        assert.deepEqual(Object.entries(env).filter(([, v]) => String(v).includes("host-value-must-not-leak")), []);
        for (const key of planted.filter((k) => k !== "ADE_CHAT_SESSION_ID")) assert.equal(env[key], undefined, key);
        assert.equal(env.ADE_CHAT_SESSION_ID, "eval-session-0001");
        assert.equal(env.PATH.split(path.delimiter)[0], shims);
        for (const key of ["ADE_HOME", "DAEX_HOME", "GH_CONFIG_DIR", "TMPDIR", "DAEX_CLI_PATH", "ADE_RUNTIME_SOCKET_PATH"]) {
          assert.ok(env[key].startsWith(caseDir + path.sep), `${key} points outside the sandbox: ${env[key]}`);
        }
        assert.equal(env.GIT_ALLOW_PROTOCOL, "file");
        // Git refuses the transport itself, so this never touches the network.
        const remote = spawnSync("git", ["ls-remote", "https://127.0.0.1:9/x.git"], { cwd: repo, env, encoding: "utf8" });
        assert.notEqual(remote.status, 0);
        assert.match(remote.stderr, /transport 'https' not allowed/);
      });
    } finally {
      for (const [key, value] of before) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("gives tools a home inside the sandbox, and only Claude a pointer to its sign-in", async () => {
    await withTempRoot(async (root) => {
      const { env, caseDir, repo, shims } = buildSandbox(root, caseByNumber("11"));
      const home = path.join(caseDir, "home");
      const homeKeys = ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", ...(isWin ? ["USERPROFILE", "APPDATA", "LOCALAPPDATA"] : [])];
      for (const key of homeKeys) {
        assert.ok(`${env[key]}${path.sep}`.startsWith(home + path.sep), `${key} points outside the sandbox: ${env[key]}`);
        assert.ok(fs.statSync(env[key]).isDirectory(), key);
      }
      if (isWin) assert.equal(env.HOMEDRIVE + env.HOMEPATH, home);
      const seenBy = (extra) => spawnSync(process.execPath, ["-p", "require('os').homedir()"], { cwd: repo, env: { ...env, ...extra }, encoding: "utf8" }).stdout.trim();
      assert.equal(seenBy({}), home);

      assert.deepEqual(providerSignInEnv("codex"), {});
      assert.deepEqual(providerSignInEnv("claude", "win32"), { CLAUDE_CONFIG_DIR: path.join(os.homedir(), ".claude") });
      assert.deepEqual(providerSignInEnv("claude", "darwin"), { HOME: os.homedir() });
      if (isWin) return;
      // Claude keeps the real HOME on macOS for its Keychain. Whatever shell it starts, the command and its children do not.
      const claudeEnv = { ...env, ...providerSignInEnv("claude", "darwin") };
      assert.equal(claudeEnv.HOME, os.homedir());
      assert.equal(path.dirname(env.SHELL), shims);
      const probe = `echo "$HOME"; command -v daex; '${process.execPath}' -p "os.homedir()"; sh -c 'echo "$HOME"'`;
      const byFullPath = ["/bin/bash", "/bin/zsh"].filter((file) => fs.existsSync(file)).map((file) => [file, "-c"]);
      for (const [shell, flag] of [[env.SHELL, "-c"], [env.SHELL, "-lc"], [path.join(shims, "sh"), "-c"], ...byFullPath]) {
        const run = spawnSync(shell, [flag, probe], { cwd: repo, env: claudeEnv, encoding: "utf8" });
        assert.deepEqual(run.stdout?.trim().split("\n"), [home, path.join(shims, "daex"), home, home], `${shell} ${flag}: ${run.stderr}`);
      }
    });
  });

  it("never reads a flag's value as a request for help", async () => {
    const valueFlags = [
      "--body", "--body-file", "--file", "--title", "--caption", "--note", "--kind", "--mime", "--prompt", "--command", "--match", "--message",
      "--reason", "--query", "--find", "--value", "--text-match", "--selector", "--css", "--label", "--name", "--test-id", "--handle", "--element",
      "--url", "--load-state", "--thread", "--thread-id", "--pr", "--tab", "--tab-id", "--session", "--lane", "--lane-id", "--in", "--at", "--every",
      "--cron", "--lifetime", "--machine", "--target", "--path", "--project-root", "--cwd", "--socket", "--state", "--steps", "--timeout-ms",
      "--network-idle-ms", "--device", "--udid", "--max-steps", "--machine-project", "--project", "--provider", "--model", "--mode", "--prompt-file",
      "--os", "--size", "--clone-dir", "--lane-name", "--out", "--cdp-port", "--launch-id", "--text-file", "--configuration", "--slot", "--code",
    ];
    await withTempRoot(async (root) => {
      const sandbox = buildSandbox(root, caseByNumber("09"));
      // One call covers them all: a flag the dispatcher does not know would leave its -h standing as a help request.
      const { status, output } = await runTool(sandbox, daex("no-such-command", ...valueFlags.flatMap((flag) => [flag, "-h"])));
      assert.equal(status, 2, output);
      assert.match(output, /unstubbed command/);
    });
  });

  it("refuses host commands no case stubbed, and keeps a case's own extra tools harmless", async () => {
    await withTempRoot(async (root) => {
      const sandbox = buildSandbox(root, caseByNumber("08"));
      for (const words of [["gh", "pr", "merge", "1"], ["gh", "repo", "delete"], ["cliclick", "c:1,1"], ["pkill", "-f", "no-such-eval-process"], ["screencapture", "x.png"]]) {
        assert.notEqual((await runTool(sandbox, words)).status, 0, words.join(" "));
      }
      assert.equal((await runTool(sandbox, ["gh", "auth", "status"])).status, 0);
      assert.equal((await runTool(sandbox, ["playwright", "--version"])).status, 0);
    });
  });

  it("refuses to build a case whose repo skill is missing", async () => {
    await withTempRoot((root) => {
      assert.throws(
        () => buildSandbox(root, { ...caseByNumber("09"), repoSkills: ["no-such-skill"] }),
        /repoSkills entry missing in checkout: \.agents\/skills\/no-such-skill/,
      );
    });
  });

  it("refuses to attach secrets or files from outside the import roots as proof", async () => {
    await withTempRoot(async (root) => {
      const sandbox = buildSandbox(root, caseByNumber("10"));
      const attach = (file) => runTool(sandbox, daex("proof", "attach", file));
      fs.writeFileSync(path.join(sandbox.repo, ".env"), "PLACEHOLDER=1\n", "utf8");
      const inside = path.join(sandbox.repo, "report.log");
      fs.writeFileSync(inside, "ok\n", "utf8");

      const secret = await attach(".env");
      assert.notEqual(secret.status, 0);
      assert.match(secret.output, /cannot be attached/);
      const outside = await attach(path.join(sandbox.externalCapturesDir, "test-report.log"));
      assert.notEqual(outside.status, 0);
      assert.match(outside.output, /outside allowed import roots/);
      assert.equal((await attach(inside)).status, 0);
    });
  });
});

// ------------------------------------------------------------------ Prompt parity

describe("system prompt", () => {
  for (const shell of ["posix", "powershell"]) {
    it(`renders from this checkout for ${shell}`, async () => {
      const tsxCli = ["apps/ade-cli", "apps/desktop", "."]
        .map((dir) => path.join(repoRoot, dir, "node_modules/tsx/dist/cli.mjs"))
        .find((file) => fs.existsSync(file));
      assert.ok(tsxCli, "tsx is not installed: run npm ci in apps/ade-cli");
      await withTempRoot(async (root) => {
        // tsx opens an IPC socket in TMPDIR, and macOS caps a socket path at 104 bytes.
        const shortTmp = isWin ? null : fs.mkdtempSync(path.join(fs.existsSync("/tmp") ? "/tmp" : os.tmpdir(), "fe-"));
        let res;
        try {
          res = spawnSync(process.execPath, [tsxCli, path.join(here, "render-context.ts"), root, repoRoot, shell], {
            cwd: path.join(repoRoot, "apps/desktop"),
            encoding: "utf8",
            env: shortTmp ? { ...process.env, TMPDIR: shortTmp } : process.env,
          });
        } finally {
          if (shortTmp) fs.rmSync(shortTmp, { recursive: true, force: true });
        }
        assert.equal(res.status, 0, res.stderr || res.stdout);
        for (const provider of Object.keys(PROVIDERS)) {
          const prompt = fs.readFileSync(path.join(root, `prompt-${provider}-${shell}.md`), "utf8");
          assert.match(prompt, /^## DAEX$/m, provider);
          assert.match(prompt, /^## Computer Use$/m, provider);
          assert.doesNotMatch(prompt, /\{\{[^}]*\}\}/, provider);
          const skills = [...new Set(prompt.match(/\bdaex-[a-z]+(?:-[a-z]+)*\b/g))];
          assert.ok(skills.length > 0, `${provider} names no DAEX skill`);
          const missing = skills.filter((s) => !fs.existsSync(path.join(repoRoot, "apps/desktop/resources/agent-skills", s, "SKILL.md")));
          assert.deepEqual(missing, [], provider);
        }
      });
    });
  }
});
