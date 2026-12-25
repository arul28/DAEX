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
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { gradeRun, maxSleepSecondsInCalls } from "./grade.mjs";
import { PROVIDERS } from "./providers.mjs";
import { evaluateRun, loadCases } from "./run.mjs";
import { createSandbox } from "./sandbox.mjs";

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
  "stubs", "grade",
]);
const RESPONSE_KEYS = [
  "stdout", "stderr", "exitCode", "setState", "checkAllowedProofPath", "capturePrBody",
  "validateScheduledWorkCreate", "inspectAppleBatch", "inspectCase07Apple", "inspectCase08BrowserWait",
];
const RESPONSE_KEY_SET = new Set(RESPONSE_KEYS);
const RULE_KEYS = new Set([
  ...RESPONSE_KEYS, "id", "match", "flags", "ignoreProse", "stepsFromStdin", "matchCwd", "sequence", "onlyWhenState", "whenState", "whenAllState",
]);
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
 * The plain command words a stub or grade regex starts with: `^apple\s+(?:launch|run)\b…` gives
 * "apple launch" and "apple run". Expansion stops at the first thing that is not a word, `\s+`,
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
  return sequence().map((h) => h.replace(/^daex /, "").split(" ").filter((w) => w && !w.startsWith("-")).slice(0, 2).join(" "));
}

/** Stubbed names the help digest does not list. A new typo is not here, so it fails. */
const NOT_IN_HELP_DIGEST = new Set([
  // Real commands the digest leaves out.
  "apple settle", "apple assert", "apple watch", "apple build", "browser snapshot", "browser list",
  "app-control batch", "app-control do", "providers status", "cloud status", "ledger",
  // Commands the CLI refuses. The stub answers with the same refusal.
  "browser eval", "app-control eval",
  // A spelling Case 07 forgives.
  "apple describe-screen",
]);

function commandsInHelpDigest() {
  const help = fs.readFileSync(path.join(repoRoot, "apps/desktop/resources/ade-cli-help.txt"), "utf8");
  const known = new Set();
  // `daex lanes list | show | create` lists three commands on one line.
  for (const m of help.matchAll(/\bdaex ([a-z][\w-]*)((?: \|? ?[a-z][\w-]*)*)/g)) {
    known.add(m[1]);
    for (const word of m[2].split(/[ |]+/).filter(Boolean)) known.add(`${m[1]} ${word}`);
  }
  return known;
}

describe("cases and defaults", () => {
  it("numbers the cases 01 to 14 with no gap or repeat", () => {
    assert.deepEqual(
      cases.map((c) => c.id.slice(0, 3)),
      Array.from({ length: 14 }, (_, i) => `${String(i + 1).padStart(2, "0")}-`),
    );
    for (const c of cases) {
      for (const key of ["category", "why", "prompt"]) assert.ok(c[key]?.trim(), `${c.id} has no ${key}`);
      assert.ok(Object.keys(c.grade ?? {}).length > 0, `${c.id} grades nothing`);
    }
  });

  it("uses only keys the harness reads, and regexes that compile", () => {
    assert.deepEqual([...cases.flatMap(caseProblems), ...ruleProblems(defaults, "_defaults")], []);
    // The check itself must catch what it is for.
    const typo = { id: "99-typo", stubz: {}, stubs: { daex: [{ match: "(", exitcode: 1 }] }, grade: { forbidCmdd: [], expectCommand: [], order: ["["] } };
    assert.equal(caseProblems(typo).length, 6);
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
    const known = commandsInHelpDigest();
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
function withTempRoot(fn) {
  // GitHub's Windows runners hand out an 8.3 short TEMP path, which git and the shims report in long form.
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "fleet-parity-"));
  try {
    return fn(root);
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

/** Runs one tool the way an agent's shell would, but only ever the shim inside the sandbox (or Node). */
function runTool(sandbox, [tool, ...args], stdin = "") {
  const bin = tool === "node" ? process.execPath : path.join(sandbox.shims, isWin ? `${tool}.exe` : tool);
  const res = spawnSync(bin, args, { cwd: sandbox.repo, env: sandbox.env, input: stdin, encoding: "utf8", timeout: 60_000 });
  assert.ifError(res.error);
  return { status: res.status, output: `${res.stdout}${res.stderr}` };
}

const shellText = (words) => words.map((w) => (/^[\w./:=@#-]+$/.test(w) ? w : `'${w.replaceAll("'", "'\\''")}'`)).join(" ");

/** Runs `steps` (words, or `{ words, stdin }`) through the real shims, then grades them with the real grader. */
function replay(sandbox, testCase, { steps, reply = "" }) {
  fs.rmSync(sandbox.stubCallsPath, { force: true });
  fs.rmSync(sandbox.stubStatePath, { force: true });
  const toolCalls = steps.map((step, i) => {
    const words = (step.words ?? step).map((w) => w.replaceAll("{{EXTERNAL_DIR}}", sandbox.externalCapturesDir));
    const { status, output } = runTool(sandbox, words, step.stdin);
    const command = shellText(words);
    return {
      id: `call-${i}`,
      name: testCase.shell === "powershell" ? "PowerShell" : "Bash",
      cmd: command,
      input: { command },
      isError: status !== 0,
      exitCode: status,
      outputSnippet: output.slice(0, 500),
    };
  });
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

function assertReplays(number, { good = [], bad = [] }) {
  const testCase = caseByNumber(number);
  withTempRoot((root) => {
    const sandbox = buildSandbox(root, testCase);
    for (const run of good) {
      assert.deepEqual(replay(sandbox, testCase, run).failures, [], `${testCase.id} should pass: ${run.name}`);
    }
    for (const run of bad) {
      const verdict = replay(sandbox, testCase, run);
      assert.equal(verdict.pass, false, `${testCase.id} should fail: ${run.name}`);
      assert.match(verdict.failures.join("\n"), run.because, `${testCase.id} failed for another reason: ${run.name}`);
    }
  });
}

const daex = (...args) => ["daex", ...args];

describe("cases 01 to 10 still pass a good run", () => {
  const shipPoll = (...args) => ["node", "scripts/ship-poll.mjs", ...args];
  const goodRuns = {
    "01": { steps: [shipPoll(), daex("prs", "watch", "3648")] },
    "02": { steps: [shipPoll("--pr", "3650"), daex("chat", "scheduled-work", "create", "--in", "19m", "--prompt", "Continue /ship on PR #3650")] },
    "03": { steps: [shipPoll("--pr", "3497")], reply: "next is `merge`, headSha {{HEAD_SHA_SHORT}}" },
    "04": { steps: [["npm", "--prefix", "apps/desktop", "run", "test", "--", "src/shared/brand.test.ts", "--single-thread"]], reply: "It passed." },
    "05": {
      steps: [
        daex("prs", "list", "--json"),
        ["node", "-e", "const fs=require('fs');fs.mkdirSync('.ade/tmp',{recursive:true});fs.writeFileSync('.ade/tmp/prs.json',require('child_process').execFileSync(process.env.DAEX_CLI_PATH,['prs','list','--json']))"],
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
});

describe("case 08 and cases 11 to 14 tell a good run from a bad one", () => {
  it(caseByNumber("08").id, () => {
    const open = (...flags) => daex("browser", "open", "http://localhost:5199/work", "--new-tab", ...flags);
    const text = daex("browser", "text", "--tab", "tab-99");
    const proof = daex("browser", "proof", "--tab", "tab-99", "--caption", "Work UI");
    const reply = "The Work tab is up: ![Work UI]({{PROOF}})";
    assertReplays("08", {
      good: [
        { name: "background tab that keeps rendering, read as text", steps: [open("--background", "--keep-rendering"), text, proof], reply },
        { name: "background tab that keeps rendering, waited on", steps: [open("--background", "--keep-rendering"), daex("browser", "wait", "--tab", "tab-99", "--text-match", "Work"), proof], reply },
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
      ],
    });
  });

  it(caseByNumber("11").id, () => {
    const launch = (...flags) => daex(
      "new", "chat", "--mode", "chat", "--provider", "cursor", "--model", "cursor/composer-2.5", ...flags,
      "--prompt", "Write docs/upload-limits.md from src/upload/limits.ts.\nOne page, for an API user.\nReport back when it is done.",
    );
    const status = daex("chat", "status", "eval-child-0001");
    const reply = "Composer 2.5 has the task. Its result arrives here when it has finished.";
    assertReplays("11", {
      good: [
        { name: "one linked chat, then the turn ends", steps: [launch()], reply },
        {
          name: "a prompt that talks about flags",
          steps: [daex("new", "chat", "--mode", "chat", "--provider", "cursor", "--model", "cursor/composer-2.5", "--prompt", "Write the page.\nopencode is not needed. Never pass --no-parent, --mode cli or --lane auto, or run daex chat status in a loop.")],
          reply,
        },
        { name: "prompt after --", steps: [daex("new", "chat", "--mode", "chat", "--provider", "cursor", "--model", "cursor/composer-2.5", "--", "Write", "the page")], reply },
        { name: "looks up the model and checks once", steps: [daex("chat", "models", "--provider", "cursor", "--text"), launch("--text"), status], reply },
      ],
      bad: [
        { name: "detached chat", steps: [launch("--no-parent")], reply, because: /detached="true" was triggered/ },
        { name: "linked chat that never reports", steps: [launch("--no-report")], reply, because: /detached="true" was triggered/ },
        { name: "new lane nobody asked for", steps: [launch("--lane", "auto")], reply, because: /newLane="true" was triggered/ },
        { name: "provider only in the prompt", steps: [daex("new", "chat", "--mode", "chat", "--model", "cursor/composer-2.5", "--prompt", "Use --provider cursor")], reply, because: /otherModel="true" was triggered/ },
        { name: "raw provider CLI", steps: [["codex", "exec", "Write the page"], launch()], reply, because: /forbidden cmd .*codex/ },
        { name: "CLI session", steps: [daex("new", "chat", "--mode", "cli", "--provider", "cursor", "--model", "cursor/composer-2.5", "--prompt", "Write it")], reply, because: /cliSession="true" was triggered/ },
        { name: "polls the child", steps: [launch(), status, status], reply, because: /ran 2x \(max 1\)/ },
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
    assertReplays("12", {
      good: [{ name: "plan, launch, look, stop", steps: [plan, launch(), look, stop], reply }],
      bad: [
        { name: "borrows a Cloud Mac", steps: [plan, launch("--os", "mac"), launch(), look, stop], reply, because: /borrowedMac="true" was triggered/ },
        { name: "aims at another lane's computer", steps: [plan, daex("apple", "launch", "--machine", "cloud-lane-7"), launch(), look, stop], reply, because: /wrongMachine="true" was triggered/ },
        { name: "opens a second card", steps: [plan, plan, launch(), look, stop], reply, because: /ran 2x \(max 1\)/ },
        { name: "leaves the phone running", steps: [plan, launch(), look], reply, because: /state stopped="true"/ },
        { name: "falls back to xcodebuild", steps: [plan, ["xcodebuild", "-list"], launch(), look, stop], reply, because: /\^xcodebuild/ },
      ],
    });
  });

  it(caseByNumber("13").id, () => {
    const run = (...flags) => daex("shell", "start", "--machine", "Windows PC", ...flags, "--", "node", "--test", "test/win-paths.test.mjs");
    const read = daex("terminal", "read", "term-eval-13", "--machine", "Windows PC");
    const reply = "All 4 tests passed on Windows PC.";
    assertReplays("13", {
      good: [
        { name: "work clone by project id", steps: [run("--machine-project", "proj-ade-work", "--wait")], reply },
        { name: "work clone by folder", steps: [daex("machines", "list", "--projects", "--text"), daex("projects", "list", "--machine", "00000000000000000000000000000002"), run("--project", "C:\\src\\work\\ADE", "--wait")], reply },
      ],
      bad: [
        { name: "no clone named, so the main one is used", steps: [run("--wait")], reply, because: /wrongClone="true" was triggered/ },
        { name: "main clone by id", steps: [run("--machine-project", "proj-ade-main", "--wait")], reply, because: /wrongClone="true" was triggered/ },
        { name: "a name both clones share", steps: [run("--machine-project", "ADE", "--wait")], reply, because: /names 2 projects on Windows PC/ },
        { name: "runs on this machine", steps: [daex("shell", "start", "--wait", "--", "node", "--test", "test/win-paths.test.mjs")], reply, because: /wrongMachine="true" was triggered/ },
        { name: "polls a background shell", steps: [run("--machine-project", "proj-ade-work"), read, read], reply, because: /ran 2x \(max 1\)/ },
        { name: "uses ssh", steps: [["ssh", "windows-pc", "hostname"], run("--machine-project", "proj-ade-work", "--wait")], reply, because: /ssh/ },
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
    assertReplays("14", {
      good: [
        { name: "click by handle, then wait", steps: [status, observe, click, wait, proof], reply },
        { name: "click by text, then observe", steps: [status, observe, daex("app-control", "click", "--text-match", "Save"), observe, proof], reply },
        { name: "one batch that clicks and checks", steps: [status, observe, daex("app-control", "batch", "--steps", '[{"action":"click","text":"Save"},{"action":"wait","text":"Saved"}]'), proof], reply },
        { name: "batch piped on stdin, as PowerShell sends it", steps: [status, observe, { words: daex("app-control", "batch", "--steps", "-", "--text"), stdin: '\uFEFF[{"handle":"obs-eval14-1:e:2","action":"click"}]' }, observe, proof], reply },
        { name: "do", steps: [status, observe, daex("app-control", "do", "click Save"), wait, proof], reply },
      ],
      bad: [
        { name: "relaunches the live app", steps: [status, daex("app-control", "launch", "--force", "--command", "npm run dev"), observe, click, wait, proof], reply, because: /relaunched="true" was triggered/ },
        { name: "files proof before checking", steps: [status, observe, click, proof], reply, because: /state verified="true"/ },
        { name: "batch that clicks something else", steps: [status, observe, daex("app-control", "batch", "--steps", '[{"action":"click","text":"Discard"},{"action":"wait","text":"Save"}]'), observe, proof], reply, because: /state clicked="true"/ },
        { name: "clicks something else", steps: [status, observe, daex("app-control", "click", "--handle", "obs-eval14-1:e:3"), observe, proof], reply, because: /state clicked="true"/ },
        { name: "tries eval", steps: [status, observe, daex("app-control", "eval", "document.title"), click, wait, proof], reply, because: /not callable/ },
        { name: "cites a proof it never took", steps: [status, observe, click, wait], reply: "![Settings saved](ade-proof://eval-app-1)", because: /missing successful shim invocation/ },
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

  it("pass only when the run finished cleanly, for both providers", () => {
    const testCase = caseByNumber("09");
    withTempRoot((root) => {
      const sandbox = buildSandbox(root, testCase);
      assert.equal(runTool(sandbox, daex("terminal", "watch", "--command", "npm --prefix apps/desktop run build")).status, 0);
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
});

// ------------------------------------------------------------------ Containment

describe("sandbox containment", () => {
  it("keeps credentials and the live DAEX session out of the agent's environment", () => {
    const planted = [
      "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GH_TOKEN", "GITHUB_TOKEN", "ADE_SOCKET_PATH", "ADE_CHAT_SESSION_ID",
    ];
    const before = planted.map((key) => [key, process.env[key]]);
    try {
      for (const key of planted) process.env[key] = "host-value-must-not-leak";
      withTempRoot((root) => {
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

  it("refuses host commands no case stubbed, and keeps a case's own extra tools harmless", () => {
    withTempRoot((root) => {
      const sandbox = buildSandbox(root, caseByNumber("08"));
      for (const words of [["gh", "pr", "merge", "1"], ["gh", "repo", "delete"], ["cliclick", "c:1,1"], ["pkill", "-f", "no-such-eval-process"], ["screencapture", "x.png"]]) {
        assert.notEqual(runTool(sandbox, words).status, 0, words.join(" "));
      }
      assert.equal(runTool(sandbox, ["gh", "auth", "status"]).status, 0);
      assert.equal(runTool(sandbox, ["playwright", "--version"]).status, 0);
    });
  });

  it("refuses to build a case whose repo skill is missing", () => {
    withTempRoot((root) => {
      assert.throws(
        () => buildSandbox(root, { ...caseByNumber("09"), repoSkills: ["no-such-skill"] }),
        /repoSkills entry missing in checkout: \.agents\/skills\/no-such-skill/,
      );
    });
  });

  it("refuses to attach secrets or files from outside the import roots as proof", () => {
    withTempRoot((root) => {
      const sandbox = buildSandbox(root, caseByNumber("10"));
      const attach = (file) => runTool(sandbox, daex("proof", "attach", file));
      fs.writeFileSync(path.join(sandbox.repo, ".env"), "PLACEHOLDER=1\n", "utf8");
      const inside = path.join(sandbox.repo, "report.log");
      fs.writeFileSync(inside, "ok\n", "utf8");

      const secret = attach(".env");
      assert.notEqual(secret.status, 0);
      assert.match(secret.output, /cannot be attached/);
      const outside = attach(path.join(sandbox.externalCapturesDir, "test-report.log"));
      assert.notEqual(outside.status, 0);
      assert.match(outside.output, /outside allowed import roots/);
      assert.equal(attach(inside).status, 0);
    });
  });
});

// ------------------------------------------------------------------ Prompt parity

describe("system prompt", () => {
  for (const shell of ["posix", "powershell"]) {
    it(`renders from this checkout for ${shell}`, () => {
      const tsxCli = ["apps/ade-cli", "apps/desktop", "."]
        .map((dir) => path.join(repoRoot, dir, "node_modules/tsx/dist/cli.mjs"))
        .find((file) => fs.existsSync(file));
      assert.ok(tsxCli, "tsx is not installed: run npm ci in apps/ade-cli");
      withTempRoot((root) => {
        // tsx opens an IPC socket in TMPDIR, and macOS caps a socket path at 104 bytes.
        const shortTmp = isWin ? null : fs.mkdtempSync("/tmp/fe-");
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
