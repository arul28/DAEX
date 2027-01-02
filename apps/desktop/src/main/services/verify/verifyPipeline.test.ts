/**
 * A whole review against a real repository, with the agents' answers given. What is "proven" is posted
 * on somebody's pull request as a fact, and a script runs on the person's computer, so the contracts are:
 * only four agreeing runs prove a bug, a fork's code is never run, and the judge can't wave a proven bug away.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LaneTemplate } from "../../../shared/types";
import { verifySandboxPolicy } from "../../../shared/verify/verifyPolicy";
import { defaultVerifyRepoConfig, pendingVerifySteps, type VerifyChatRole, type VerifyFinding, type VerifyRun, type VerifyRunAssignment } from "../../../shared/verify/verifyTypes";
import { detectVerifyEnvironment } from "./verifyEnvironment";
import { dedupeCandidates, judgedFindings, judgeVerdictsIn, type VerifyCandidate } from "./verifyFindings";
import { createStepBoard, runVerifyReview, type VerifyAgents } from "./verifyPipeline";
import { runVerifyCommand, verifyCommandEnv } from "./verifyWorkspace";

let root: string;
let repo: string;
let base: string;
let head: string;
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "core.autocrlf=false", "-c", "core.safecrlf=false", ...args], { cwd: repo, encoding: "utf8" }).trim();
const write = (file: string, text: string) => fs.writeFileSync(path.join(repo, file), text);

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "daex-verify-"));
  repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git("init", "-q", "-b", "main");
  write("sum.cjs", "exports.sum = (list) => list.reduce((a, b) => a + b, 0);\nexports.old = () => 1;\n");
  fs.writeFileSync(path.join(repo, ".gitignore"), "cache\n");
  git("add", ".");
  git("commit", "-qm", "base");
  base = git("rev-parse", "HEAD");
  write("sum.cjs", "exports.sum = (list) => list.reduce((a, b) => a + b);\nexports.old = () => 1;\n");
  git("commit", "-qam", "head");
  head = git("rev-parse", "HEAD");
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });

const suspect = JSON.stringify({ file: "sum.cjs", line: 1, severity: "high", title: "Summing an empty list throws", explanation: "reduce has no first value." });
/** A script that says `bug` when `wrong` holds, and leaves a file behind so that a test can count its runs. */
const script = (wrong: string, after = "") => JSON.stringify({
  verdict: "repro", explanation: "It throws.", fileName: "check.cjs", command: "node check.cjs",
  content: `const { sum, old } = require("./sum.cjs");\nrequire("fs").appendFileSync(${JSON.stringify(path.join(root, "ran"))}, "x");\nlet threw = false;\ntry { sum([]); } catch { threw = true; }\nconsole.log("DAEX_VERIFY_RESULT:", ${wrong} ? "bug" : "ok");\n${after}`,
});
const runsOfScript = () => (fs.existsSync(path.join(root, "ran")) ? fs.readFileSync(path.join(root, "ran"), "utf8").length : 0);

function assignment(change: Partial<VerifyRunAssignment> = {}, isFork = false): VerifyRunAssignment {
  const config = defaultVerifyRepoConfig({ kind: "own_machine", machineKey: "m" });
  const run: VerifyRun = {
    id: "run-1", repo: "kite/app", prNumber: 7, prTitle: "Change", prUrl: "", author: "ada", isFork, headSha: head, baseSha: base, headRef: "f", baseRef: "main", trigger: "push", status: "running",
    steps: pendingVerifySteps(), chats: [], target: config.computeConfig.target, machineKey: "m", laneId: null, rechecks: [], publish: null, creditsMilli: 0, error: null, supersededBy: null,
    createdAt: 0, startedAt: 0, endedAt: null, updatedAt: 0,
  };
  return { run, config, sandbox: verifySandboxPolicy(config, run), priorFindings: [], lastReviewedSha: null, lastReviewedBaseSha: base, ...change };
}

async function review(given: VerifyRunAssignment, answers: Partial<Record<VerifyChatRole, (prompt: string) => string>>) {
  const roles = new Map<string, VerifyChatRole>();
  const inTime = (text: string) => !text.includes("OUT OF TIME");
  const agents: VerifyAgents = {
    open: async (role) => { const id = `chat-${roles.size}`; roles.set(id, role); return id; },
    ask: async (id, prompt) => { const text = answers[roles.get(id)!]?.(prompt) ?? ""; return { text, finished: inTime(text) }; },
  };
  const result = await runVerifyReview(given, {
    projectRoot: repo, workDir: fs.mkdtempSync(path.join(root, "work-")), commits: { head, base, target: base, refs: [] }, agents, readSecrets: () => ({}), report: () => undefined, signal: new AbortController().signal, log: () => undefined,
  }, createStepBoard(() => undefined));
  return { ...result, roles: [...roles.values()] };
}
/** The judge's line for each id it was shown. */
const judge = (line: object) => (prompt: string) => [...prompt.matchAll(/^id: (\S+)$/gm)].map(([, id]) => JSON.stringify({ id, ...line })).join("\n");

it("proves a bug with four runs, counts it once, and keeps it though the judge calls it rare", async () => {
  const result = await review(assignment(), { detective: () => `CHECKED sum.cjs\n${suspect}`, scientist: () => script("threw"), judge: judge({ keep: false, reason: "UNLIKELY" }) });
  expect(result.roles.filter((role) => role === "detective")).toHaveLength(3);
  expect(result.roles.filter((role) => role === "scientist")).toHaveLength(1);
  expect(runsOfScript()).toBe(4);
  expect(result.findings).toMatchObject([{ tier: "PROVEN", file: "sum.cjs", line: 1, inDiff: true }]);
  expect(result.findings[0]!.headOutput).toContain("bug");
  expect(result.findings[0]!.baseOutput).toContain("ok");
  // Nothing ran in the person's own checkout.
  expect(git("status", "--porcelain")).toBe("");
}, 60_000);

it("drops a bug that was there before, and one its script does not show", async () => {
  const answers = { detective: () => suspect, judge: judge({ keep: true, reason: "REAL" }) };
  expect((await review(assignment(), { ...answers, scientist: () => script("old() === 1") })).findings).toEqual([]);
  expect((await review(assignment(), { ...answers, scientist: () => script("false") })).findings).toEqual([]);
  // A script that crashed after it spoke, or said both, proves nothing: the bug is only what the judge read.
  for (const after of ["process.exit(3);", 'console.log("DAEX_VERIFY_RESULT: ok");']) {
    expect((await review(assignment(), { ...answers, scientist: () => script("threw", after) })).findings).toMatchObject([{ tier: "VERIFIED_STATIC" }]);
  }
}, 60_000);

it("starts each run without what the one before cached, and finds a new bug where an earlier one was fixed", async () => {
  const cached = JSON.parse(script("threw && !cached")) as { fileName: string; content: string; command: string };
  const content = `const cached = require("fs").existsSync("cache");\nrequire("fs").writeFileSync("cache", "x");\n${cached.content}`;
  const fixed = JSON.parse(script("false")) as typeof cached;
  const earlier: VerifyFinding = { id: "gone", tier: "PROVEN", severity: "high", file: "sum.cjs", line: 1, inDiff: true, title: JSON.parse(suspect).title, explanation: "", reproScript: { fileName: fixed.fileName, content: fixed.content, command: fixed.command } };
  const result = await review(assignment({ priorFindings: [earlier] }), { detective: () => suspect, scientist: () => JSON.stringify({ ...cached, content }), judge: judge({ keep: true, reason: "REAL" }) });
  expect(result.rechecks).toEqual([{ findingId: "gone", status: "fixed" }]);
  expect(result.findings).toMatchObject([{ tier: "PROVEN", title: earlier.title }]);
  expect(result.findings[0]!.id).not.toBe("gone");
}, 60_000);

it("runs nothing of a fork, whatever the agent hands over, and marks an earlier bug fixed only when its script says so", async () => {
  const fork = await review(assignment({}, true), { detective: () => suspect, scientist: () => script("threw"), judge: judge({ keep: true, reason: "REAL" }) });
  expect(runsOfScript()).toBe(0);
  expect(fork.findings).toMatchObject([{ tier: "VERIFIED_STATIC" }]);

  const earlier = (id: string, wrong: string): VerifyFinding => {
    const { fileName, content, command } = JSON.parse(script(wrong));
    return { id, tier: "PROVEN", severity: "high", file: "sum.cjs", line: 1, inDiff: true, title: id, explanation: "", reproScript: { fileName, content, command } };
  };
  const again = await review(assignment({ priorFindings: [earlier("open", "threw"), earlier("gone", "false")], lastReviewedSha: head }), {});
  expect(again.roles).toEqual([]);
  expect(again.rechecks).toEqual([{ findingId: "open", status: "still_failing" }, { findingId: "gone", status: "fixed" }]);
  expect(again.findings.map((finding) => finding.id)).toEqual(["open"]);
  // A script that names code which is gone says nothing, and then only the judge's FIXED closes the bug.
  const moved = { ...earlier("moved", "false"), reproScript: { fileName: "check.cjs", content: 'require("./gone.cjs");', command: "node check.cjs" } };
  for (const [reason, status] of [["UNREALISTIC_CALLER", "unknown"], ["FIXED", "fixed"]]) {
    const judged = await review(assignment({ priorFindings: [moved], lastReviewedSha: head }), { judge: judge({ keep: false, reason }) });
    expect(judged.rechecks).toEqual([{ findingId: "moved", status }]);
  }
  // A bug that was only read and is proven now, in another file, stays one bug: with its id, so its thread, and with the proof.
  const read: VerifyFinding = { id: "read", tier: "VERIFIED_STATIC", severity: "high", file: "total.cjs", line: 9, inDiff: false, title: "The total of an empty cart throws", explanation: "" };
  const sameBug = (copy: "earlier" | "new") => (prompt: string) => {
    const fresh = [...prompt.matchAll(/^id: (\S+)$/gm)].map(([, id]) => id!).find((id) => id !== "read")!;
    const [stays, goes] = copy === "earlier" ? [fresh, "read"] : ["read", fresh];
    return [{ id: stays, keep: true, reason: "REAL" }, { id: goes, keep: false, reason: "DUPLICATE", of: stays }].map((line) => JSON.stringify(line)).join("\n");
  };
  for (const copy of ["earlier", "new"] as const) {
    const merged = await review(assignment({ priorFindings: [read] }), { detective: () => suspect, scientist: () => script("threw"), judge: sameBug(copy) });
    expect(merged.findings).toMatchObject([{ id: "read", tier: "PROVEN", file: "sum.cjs" }]);
    expect(merged.rechecks).toEqual([{ findingId: "read", status: "still_failing" }]);
  }
  // With dependencies that don't install, "ok" may only mean that there was nothing to look at.
  const broken = assignment({ priorFindings: [earlier("gone", "false")], lastReviewedSha: head });
  broken.config.environmentConfig.bootRecipe = { install: ["exit 1"], start: null, smoke: [], port: null };
  expect((await review(broken, { judge: judge({ keep: false, reason: "FIXED" }) })).rechecks).toEqual([{ findingId: "gone", status: "unknown" }]);
}, 60_000);

it("does not call a review done when the judge leaves a bug out, and reads a file that was only moved", async () => {
  const other = JSON.stringify({ file: "sum.cjs", line: 2, severity: "high", title: "Old answers with one", explanation: "The caller wants none." });
  const answers = { detective: () => `CHECKED sum.cjs\n${suspect}\n${other}`, scientist: () => '{"verdict":"static","explanation":"Read."}' };
  const stepOf = (result: Awaited<ReturnType<typeof review>>) => result.steps.find((step) => step.id === "judge")?.status;
  const yes = judge({ keep: true, reason: "REAL" });
  const silent = await review(assignment(), { ...answers, judge: (prompt) => yes(prompt).split("\n")[0]!.replace(/"id":"[^"]+"/, `"id":"${[...prompt.matchAll(/^id: (\S+)$/gm)][0]![1]}"`) });
  // Asked again about the one it left out, it answers.
  expect([stepOf(silent), silent.findings.length]).toEqual(["done", 2]);
  const first = { id: "" };
  const never = await review(assignment(), { ...answers, judge: (prompt) => { first.id ||= /^id: (\S+)$/m.exec(prompt)![1]!; return JSON.stringify({ id: first.id, keep: false, reason: "NOT_A_BUG" }); } });
  expect([stepOf(never), never.findings]).toEqual(["failed", []]);
  expect(stepOf(await review(assignment(), { ...answers, judge: (prompt) => `${yes(prompt)}\nOUT OF TIME` }))).toBe("failed");
  // More suspicions than the judge can be asked about: dropping all it saw does not make the review clean.
  const many = Array.from({ length: 31 }, (_, at) => JSON.stringify({ file: `other${at}.cjs`, line: 1, severity: "high", title: "It throws", explanation: "On an empty list." })).join("\n");
  const flooded = await review(assignment(), { ...answers, detective: () => `CHECKED sum.cjs\n${many}`, judge: judge({ keep: false, reason: "NOT_A_BUG" }) });
  expect([stepOf(flooded), flooded.steps.find((step) => step.id === "detectives")?.status, flooded.findings]).toEqual(["done", "failed", []]);

  git("mv", "sum.cjs", "moved.cjs");
  git("commit", "-qm", "move");
  const moved = assignment({ lastReviewedSha: head });
  moved.run.headSha = head = git("rev-parse", "HEAD");
  const seen: string[] = [];
  await review(moved, { detective: (prompt) => { seen.push(prompt); return "CHECKED moved.cjs"; } });
  expect(seen.length && seen.every((prompt) => prompt.includes("moved.cjs"))).toBe(true);
  // Nothing new since the last review, but the target branch was wound back: what it held then may be in the pull request now.
  const detective = vi.fn(() => "CHECKED moved.cjs");
  await review(assignment({ lastReviewedSha: head }), { detective });
  expect(detective).not.toHaveBeenCalled();
  await review(assignment({ lastReviewedSha: head, lastReviewedBaseSha: head }), { detective });
  expect(detective).toHaveBeenCalled();
}, 60_000);

it("does not call reviewers done that were stopped before they wrote down their bugs", async () => {
  const stateOf = async (detective: (prompt: string) => string) => (await review(assignment(), { detective })).steps.find((step) => step.id === "detectives")?.status;
  expect(await stateOf(() => "CHECKED sum.cjs\nOUT OF TIME")).toBe("failed");
  let turns = 0;
  expect(await stateOf(() => (turns++ < 3 ? "CHECKED sum.cjs\nOUT OF TIME" : "Nothing found."))).toBe("done");
  // One read the file; the other two had no time to, and say so only by not naming it.
  turns = 0;
  expect(await stateOf(() => ["CHECKED sum.cjs", "OUT OF TIME", "OUT OF TIME"][turns++] ?? "Nothing found.")).toBe("failed");
});

it("proposes a lane template's command so that the shell passes each word on as it is", async () => {
  const template = { name: "t", dependencies: [{ command: ["node", "-e", "console.log(process.argv[1])", "a&b|c"] }] } as unknown as LaneTemplate;
  const command = detectVerifyEnvironment(repo, template).bootRecipe!.install[0]!;
  expect((await runVerifyCommand(command, { cwd: repo, timeoutMs: 20_000 })).stdout.trim()).toBe("a&b|c");
});

it("puts the same bug together across reviewers and keeps two bugs on one line apart", () => {
  const candidate = (id: string, line: number, title: string, explanation: string, severity: VerifyCandidate["severity"] = "medium"): VerifyCandidate => ({ id, file: "a.ts", line, title, explanation, severity, votes: 1 });
  const kept = dedupeCandidates([
    candidate("1", 40, "Restore drops the table when the backup is empty", "rows[0] is undefined"),
    candidate("2", 43, "An empty backup makes restore drop the table", "rows[0] is undefined, so the insert throws after the drop", "critical"),
    candidate("3", 41, "Lock stays held after a timeout", "release() is skipped by the early exit"),
  ]);
  expect(kept).toMatchObject([{ id: "1", votes: 2, severity: "critical" }, { id: "3", votes: 1 }]);
});

it("lets the judge drop a proven bug only for a named reason, and needs its yes for one that was only read", () => {
  const finding = (id: string, tier: VerifyFinding["tier"]): VerifyFinding => ({ id, tier, severity: "high", file: "a.ts", line: 1, inDiff: true, title: id, explanation: "" });
  const all = [finding("rare", "PROVEN"), finding("meant", "PROVEN"), finding("read", "VERIFIED_STATIC"), finding("silent", "VERIFIED_STATIC")];
  const said = judgeVerdictsIn('{"id":"rare","keep":false,"reason":"too rare"}\n{"id":"meant","keep":false,"reason":"intended behavior"}\n{"id":"read","keep":true,"reason":"REAL"}');
  expect(judgedFindings(all, said).kept.map((entry) => entry.id)).toEqual(["rare", "read"]);
  expect(judgedFindings(all, new Map()).kept.map((entry) => entry.id)).toEqual(["rare", "meant"]);
  // The same bug twice is shown once, but never not at all: not for reports that name each other, one that is dropped, or one that was only read.
  const copies = (...lines: string[]) => judgedFindings(all, judgeVerdictsIn(lines.join("\n"))).kept.map((entry) => entry.id);
  const copy = (id: string, of: string) => JSON.stringify({ id, keep: false, reason: "DUPLICATE", of });
  const yes = (id: string) => JSON.stringify({ id, keep: true, reason: "REAL" });
  expect(copies(copy("rare", "meant"), yes("meant"))).toEqual(["meant"]);
  expect(copies(copy("rare", "meant"), copy("meant", "rare"))).toEqual(["rare"]);
  expect(copies(copy("read", "silent"), copy("silent", "read"), copy("rare", "meant"), yes("meant"))).toEqual(["meant", "read"]);
  expect(copies(copy("read", "rare"), copy("rare", "read"))).toEqual(["rare", "meant"]);
  expect(copies(copy("rare", "silent"), copy("silent", "meant"), yes("meant"))).toEqual(["meant"]);
  // An earlier bug finds its new report through a copy too, and the other way round.
  for (const lines of [[copy("old", "read"), copy("read", "rare"), yes("rare")], [copy("rare", "read"), copy("read", "old"), yes("old")]]) {
    const { kept, renewed } = judgedFindings(all, judgeVerdictsIn(lines.join("\n")), [finding("old", "VERIFIED_STATIC")]);
    expect(kept.map((entry) => entry.id)).toEqual(["meant"]);
    expect([...renewed]).toMatchObject([["old", { id: "old", tier: "PROVEN", title: "rare" }]]);
  }
  expect(copies(copy("rare", "meant"), '{"id":"meant","keep":false,"reason":"INTENDED_BEHAVIOR"}')).toEqual(["rare"]);
  expect(copies(copy("rare", "read"), yes("read"), copy("meant", "nobody"))).toEqual(["rare", "meant", "read"]);
});

it("hides this computer's keys and sign-ins from code under review", () => {
  const env = verifyCommandEnv({ PORT: "1" }, { PATH: "/bin", GITHUB_TOKEN: "x", ANTHROPIC_API_KEY: "x", MY_PASSWORD: "x", ADE_MACHINE_KEY: "x", REDIS_URL: "x", DB_PASS: "x", HTTPS_PROXY: "http://me:x@proxy:1", "ProgramFiles(x86)": "P", JAVA_HOME: "/java" });
  expect(Object.values(env).join()).not.toContain("me:x");
  expect(env).toMatchObject({ PATH: "/bin", "ProgramFiles(x86)": "P", JAVA_HOME: "/java", PORT: "1", GIT_TERMINAL_PROMPT: "0" });
  expect(Object.values(env)).not.toContain("x");
});
