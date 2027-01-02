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
import { verifyConfigUsesSharedPorts, verifySandboxPolicy, verifyVisualProofPlan } from "../../../shared/verify/verifyPolicy";
import { defaultVerifyRepoConfig, pendingVerifySteps, type VerifyChatRole, type VerifyFinding, type VerifyRun, type VerifyRunAssignment } from "../../../shared/verify/verifyTypes";
import { prioritizeVerifyDiffFiles } from "./verifyDiff";
import { bootVerifyApp, detectVerifyEnvironment, pickIosRuntimeAndDevice } from "./verifyEnvironment";
import { dedupeCandidates, judgedFindings, judgeVerdictsIn, type VerifyCandidate } from "./verifyFindings";
import { VERIFY_DETECTIVE_CONCURRENCY, createStepBoard, runVerifyReview, type VerifyAgents } from "./verifyPipeline";
import { collectVerifyProofFiles, parseVerifyVisualProofSpec, prepareSafeProofDir, uploadVerifyProofMedia, type CapturedProofArtifact } from "./verifyProof";
import { isVerifyPortReserved, runVerifyCommand, verifyCommandEnv } from "./verifyWorkspace";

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

it("routes 3-way proofMode cleanly across auto, always, code_only, and fork sandboxes", () => {
  const webConfig = {
    ...defaultVerifyRepoConfig({ kind: "own_machine", machineKey: "m" }),
    environmentConfig: {
      ...defaultVerifyRepoConfig().environmentConfig,
      mode: "code_and_ui" as const,
      bootRecipe: { install: [], start: "npm run dev", smoke: [], port: 5173 },
    },
  };
  // `auto` boots the app for UI diffs, skips app boot for pure backend diffs unless prior scripted findings need rechecking.
  expect(verifyVisualProofPlan({ ...webConfig, proofMode: "auto" }, { runsCode: true, changedPaths: ["src/components/Checkout.tsx"], platform: "darwin" }))
    .toMatchObject({ bootApp: true, captureVisualProof: true, surface: "browser", runsLonger: true });
  expect(verifyVisualProofPlan({ ...webConfig, proofMode: "auto" }, { runsCode: true, changedPaths: ["src/server/db.ts", "README.md"], platform: "darwin" }))
    .toMatchObject({ bootApp: false, captureVisualProof: false, surface: null, runsLonger: false });
  expect(verifyVisualProofPlan({ ...webConfig, proofMode: "auto" }, { runsCode: true, changedPaths: ["src/server/db.ts"], platform: "darwin", hasPriorScripted: true }))
    .toMatchObject({ bootApp: true, captureVisualProof: false, surface: null, runsLonger: true });
  // `always` always boots the configured app even for non-UI file paths.
  expect(verifyVisualProofPlan({ ...webConfig, proofMode: "always" }, { runsCode: true, changedPaths: ["src/server/db.ts"], platform: "linux" }))
    .toMatchObject({ bootApp: true, captureVisualProof: true, surface: "browser", runsLonger: true });
  // `code_only` never boots the app even for UI changes.
  expect(verifyVisualProofPlan({ ...webConfig, proofMode: "code_only" }, { runsCode: true, changedPaths: ["src/components/Checkout.tsx"], platform: "darwin" }))
    .toMatchObject({ bootApp: false, captureVisualProof: false, surface: null, runsLonger: false });
  // Fork PRs never boot the app regardless of proofMode.
  expect(verifyVisualProofPlan({ ...webConfig, proofMode: "always" }, { runsCode: false, changedPaths: ["src/components/Checkout.tsx"], platform: "darwin" }))
    .toMatchObject({ bootApp: false, captureVisualProof: false, effectiveMode: "code_only" });
  // Capitalized web UI folders (`src/Components/Checkout.tsx`, `src/Views/Button.tsx`), server templates,
  // and real app routes under `docs/`/`tests/` stay Web UI and boot the app in `auto` mode.
  for (const webPath of [
    "src/Components/Checkout.tsx",
    "src/Views/Button.tsx",
    "app/views/cart/show.html.erb",
    "views/cart.ejs",
    "resources/views/cart.blade.php",
    "apps/web/app/docs/page.tsx",
    "src/pages/tests/index.tsx",
  ]) {
    expect(verifyVisualProofPlan({ ...webConfig, proofMode: "auto" }, { runsCode: true, changedPaths: [webPath], platform: "linux" }))
      .toMatchObject({ bootApp: true, captureVisualProof: true, surface: "browser", runsLonger: true });
  }
  // Portless non-iOS commands (like `node server.js` without a detected port) never route to `ios_simulator` on macOS.
  const portlessNodeConfig = {
    ...webConfig,
    environmentConfig: { ...webConfig.environmentConfig, bootRecipe: { install: [], start: "node server.js", smoke: [], port: null } },
  };
  expect(verifyVisualProofPlan({ ...portlessNodeConfig, proofMode: "always" }, { runsCode: true, changedPaths: ["src/server.js"], platform: "darwin" }))
    .toMatchObject({ bootApp: false, captureVisualProof: false, surface: null });
  // `always` boots the configured web app even when environmentConfig.mode is code_only and only Swift files changed.
  const codeOnlyWithWebRecipe = { ...webConfig, environmentConfig: { ...webConfig.environmentConfig, mode: "code_only" as const } };
  expect(verifyVisualProofPlan({ ...codeOnlyWithWebRecipe, proofMode: "always" }, { runsCode: true, changedPaths: ["apps/ios/ADE/Views/HomeView.swift"], platform: "darwin" }))
    .toMatchObject({ bootApp: true, captureVisualProof: true, surface: "browser", runsLonger: true });
  // Shared-port serialization stays active when code_and_ui or Docker Compose services exist, even in code_only proofMode.
  expect(verifyConfigUsesSharedPorts({ ...webConfig, proofMode: "code_only" }, false)).toBe(true);
  expect(verifyConfigUsesSharedPorts({
    ...codeOnlyWithWebRecipe,
    proofMode: "code_only",
    environmentConfig: { ...codeOnlyWithWebRecipe.environmentConfig, bootRecipe: { install: ["docker compose up -d"], start: null, smoke: [], port: null } },
  }, false)).toBe(true);
  // iOS UI changes on macOS NEVER capture unowned simulators when no simulator boot recipe is configured, and DO boot+route when one is.
  expect(verifyVisualProofPlan({ ...webConfig, proofMode: "auto" }, { runsCode: true, changedPaths: ["apps/ios/ADE/Views/HomeView.swift"], platform: "darwin" }))
    .toMatchObject({ bootApp: false, captureVisualProof: false, surface: null });
  const iosSimConfig = {
    ...webConfig,
    environmentConfig: { ...webConfig.environmentConfig, mode: "code_only" as const, bootRecipe: { install: [], start: "npx expo run:ios", smoke: [], port: null } },
  };
  expect(verifyVisualProofPlan({ ...iosSimConfig, proofMode: "auto" }, { runsCode: true, changedPaths: ["apps/ios/ADE/Views/HomeView.swift"], platform: "darwin" }))
    .toMatchObject({ bootApp: true, captureVisualProof: true, surface: "ios_simulator", runsLonger: true });
  expect(verifyVisualProofPlan({ ...iosSimConfig, proofMode: "auto" }, { runsCode: true, changedPaths: ["src/screens/Home.tsx"], platform: "darwin" }))
    .toMatchObject({ bootApp: true, captureVisualProof: true, surface: "ios_simulator", runsLonger: true });
  expect(verifyVisualProofPlan({ ...iosSimConfig, proofMode: "auto" }, { runsCode: true, changedPaths: ["lib/home.dart"], platform: "darwin" }))
    .toMatchObject({ bootApp: true, captureVisualProof: true, surface: "ios_simulator", runsLonger: true });
});

it("caps discovery concurrency and prioritizes production code ahead of tests, docs, and lockfiles", async () => {
  const ordered = prioritizeVerifyDiffFiles([
    { path: "package-lock.json" },
    { path: "docs/README.md" },
    { path: "src/auth.test.ts" },
    { path: "src/a_test.go" },
    { path: "src/test_account.py" },
    { path: "src/billing/license.ts" },
    { path: "Sources/Latest.swift" },
    { path: "Sources/Contest.swift" },
    { path: "apps/ios/ADETests/AuthTests.swift" },
    { path: "src/checkout.ts" },
  ]);
  expect(ordered.map((entry) => entry.path)).toEqual([
    "src/billing/license.ts",
    "Sources/Latest.swift",
    "Sources/Contest.swift",
    "src/checkout.ts",
    "src/auth.test.ts",
    "src/a_test.go",
    "src/test_account.py",
    "apps/ios/ADETests/AuthTests.swift",
    "package-lock.json",
    "docs/README.md",
  ]);

  // Create a multi-shard PR (8 files x 12 KB each -> 4 shards per lens = 12 discovery jobs) and assert peak active <= VERIFY_DETECTIVE_CONCURRENCY (4).
  for (let i = 0; i < 8; i += 1) {
    write(`mod${i}.cjs`, `exports.v${i} = ${JSON.stringify("a".repeat(12_000))};\n`);
  }
  git("add", ".");
  git("commit", "-qm", "large pr");
  const largeHead = git("rev-parse", "HEAD");
  const given = assignment();
  given.run.headSha = largeHead;

  let active = 0;
  let peak = 0;
  let totalDetectives = 0;
  const roles = new Map<string, VerifyChatRole>();
  const agents: VerifyAgents = {
    open: async (role) => { const id = `chat-${roles.size}`; roles.set(id, role); return id; },
    ask: async (id) => {
      if (roles.get(id) === "detective") {
        totalDetectives += 1;
        active += 1;
        peak = Math.max(peak, active);
        await Promise.resolve();
        await Promise.resolve();
        active -= 1;
      }
      return { text: "CHECKED sum.cjs", finished: true };
    },
  };
  await runVerifyReview(given, {
    projectRoot: repo, workDir: fs.mkdtempSync(path.join(root, "work-")), commits: { head: largeHead, base, target: base, refs: [] },
    agents, readSecrets: () => ({}), report: () => undefined, signal: new AbortController().signal, log: () => undefined,
  }, createStepBoard(() => undefined));
  expect(totalDetectives).toBeGreaterThan(VERIFY_DETECTIVE_CONCURRENCY);
  expect(peak).toBeLessThanOrEqual(VERIFY_DETECTIVE_CONCURRENCY);
}, 60_000);

it("cleans up booted app process and port lease on readiness failure or abort, and falls back safely on proof upload failure", async () => {
  // Choose an ephemeral free port, then boot a server whose /health returns 500 so tier 3 fails and must stop the server + release the port.
  const port = 20_000 + (process.pid % 15_000);
  const appDir = fs.mkdtempSync(path.join(root, "boot-fail-"));
  fs.writeFileSync(path.join(appDir, "server.cjs"), `
    const http = require("node:http");
    http.createServer((req, res) => {
      if (req.url === "/health") { res.writeHead(500); res.end("unhealthy"); return; }
      res.writeHead(200, { "content-type": "text/html" }); res.end("<h1>Hi</h1>");
    }).listen(Number(process.env.PORT), "127.0.0.1");
  `);
  const failedBoot = await bootVerifyApp({
    cwd: appDir,
    env: {},
    environment: {
      bootRecipe: { install: [], start: `${JSON.stringify(process.execPath)} server.cjs`, smoke: [], port },
      readyCheckUrl: `http://localhost:${port}/health`,
    },
    secrets: {},
    timeoutMs: 3_000,
  });
  expect(failedBoot.ok).toBe(false);
  expect(failedBoot.tiers.find((tier) => tier.tier === "health")?.status).toBe("failed");
  expect(isVerifyPortReserved(port)).toBe(false);

  // Slow-starting app that returns 503 for its first 6 /health requests still succeeds within timeoutMs,
  // and `runSmoke: false` keeps the app running even when a smoke command fails.
  const slowPort = port + 1;
  fs.writeFileSync(path.join(appDir, "slow-server.cjs"), `
    const http = require("node:http");
    let healthHits = 0;
    http.createServer((req, res) => {
      if (req.url === "/health") {
        healthHits += 1;
        res.writeHead(healthHits >= 6 ? 200 : 503);
        res.end(healthHits >= 6 ? "ok" : "warming");
        return;
      }
      res.writeHead(404); res.end("");
    }).listen(Number(process.env.PORT), "127.0.0.1");
  `);
  const slowBoot = await bootVerifyApp({
    cwd: appDir,
    env: {},
    environment: {
      bootRecipe: { install: [], start: `${JSON.stringify(process.execPath)} slow-server.cjs`, smoke: [`${JSON.stringify(process.execPath)} -e "process.exit(1)"`], port: slowPort },
      readyCheckUrl: `http://localhost:${slowPort}/health`,
    },
    secrets: {},
    timeoutMs: 12_000,
    runContentCheck: false,
    runSmoke: false,
  });
  try {
    expect(slowBoot.ok).toBe(true);
    expect(slowBoot.app?.isAlive?.()).toBe(true);
    expect(slowBoot.tiers.find((tier) => tier.tier === "content")?.status).toBe("skipped");
    expect(slowBoot.tiers.find((tier) => tier.tier === "health")?.status).toBe("passed");
    expect(slowBoot.tiers.find((tier) => tier.tier === "smoke")?.status).toBe("skipped");
  } finally {
    await slowBoot.app?.stop();
  }
  expect(isVerifyPortReserved(slowPort)).toBe(false);

  // iOS Simulator picker pairs the newest runtime ONLY with a supported iPhone (never legacy iPhone Xs Max on iOS 26).
  const picked = pickIosRuntimeAndDevice(
    JSON.stringify({
      runtimes: [{
        identifier: "com.apple.CoreSimulator.SimRuntime.iOS-26-0",
        version: "26.0",
        isAvailable: true,
        supportedDeviceTypes: [
          { identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-16", name: "iPhone 16" },
          { identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro", name: "iPhone 17 Pro" },
        ],
      }],
    }),
    JSON.stringify({
      devicetypes: [
        { identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-Xs-Max", name: "iPhone Xs Max" },
        { identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-16", name: "iPhone 16" },
        { identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro", name: "iPhone 17 Pro" },
      ],
    }),
  );
  expect(picked).toEqual({
    runtimeId: "com.apple.CoreSimulator.SimRuntime.iOS-26-0",
    deviceTypeId: "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro",
  });

  // Visual proof spec preserves spacebar press (" "), reduces loopback full URLs to relative paths,
  // rejects external URLs, and rejects invalid or >12 steps instead of silently dropping them.
  expect(parseVerifyVisualProofSpec({ path: "http://localhost:5173/cart?promo=1", steps: [{ kind: "press", key: " " }] }))
    .toMatchObject({ path: "/cart?promo=1", steps: [{ kind: "press", key: " " }] });
  expect(parseVerifyVisualProofSpec({ path: "https://evil.example/cart", steps: [] })).toBeNull();
  expect(parseVerifyVisualProofSpec({ path: "/", steps: [{ kind: "fill", selector: "#qty", value: 5 }] })).toBeNull();
  expect(parseVerifyVisualProofSpec({ path: "/", steps: Array.from({ length: 13 }, () => ({ kind: "wait", ms: 100 })) })).toBeNull();

  // Pre-aborted signal never leaks a port lease.
  const aborted = new AbortController();
  aborted.abort(new Error("cancelled"));
  const cancelledBoot = await bootVerifyApp({
    cwd: appDir,
    env: {},
    environment: { bootRecipe: { install: [], start: `${JSON.stringify(process.execPath)} server.cjs`, smoke: [], port }, readyCheckUrl: null },
    secrets: {},
    timeoutMs: 5_000,
    signal: aborted.signal,
  });
  expect(cancelledBoot.ok).toBe(false);
  expect(isVerifyPortReserved(port)).toBe(false);

  // Proof collection refuses spoofed extensions, symlinks, AND redirected proof directories (symlinked proofDir / parent).
  const workSandbox = fs.mkdtempSync(path.join(root, "proof-work-"));
  const proofDir = path.join(workSandbox, "proof", "c1", "script-head");
  expect(await prepareSafeProofDir(workSandbox, proofDir)).toBe(path.resolve(proofDir));
  const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const outsideDir = fs.mkdtempSync(path.join(root, "outside-media-"));
  const outsidePng = path.join(outsideDir, "outside.png");
  fs.writeFileSync(outsidePng, validPng);
  fs.writeFileSync(path.join(proofDir, "real-shot.png"), validPng);
  fs.writeFileSync(path.join(proofDir, "spoofed.png"), "not really a png");
  try { fs.symlinkSync(outsidePng, path.join(proofDir, "escape.png")); } catch { /* Windows without symlink privilege */ }
  const collected = await collectVerifyProofFiles(proofDir, { side: "head", trustedRoot: workSandbox, folders: [root] });
  expect(collected).toHaveLength(1);
  expect(collected[0]!.filePath.endsWith("real-shot.png")).toBe(true);
  // Script-saved media is withheld when configured project secrets were injected into the booted app.
  expect(await collectVerifyProofFiles(proofDir, { side: "head", trustedRoot: workSandbox, secrets: { API_KEY: "SUPER_SECRET_1234" } })).toEqual([]);

  const symlinkedProofDir = path.join(workSandbox, "proof", "c2", "linked");
  fs.mkdirSync(path.dirname(symlinkedProofDir), { recursive: true });
  let dirSymlinkCreated = false;
  try {
    fs.symlinkSync(outsideDir, symlinkedProofDir, process.platform === "win32" ? "junction" : "dir");
    dirSymlinkCreated = true;
  } catch { /* Windows without symlink privilege */ }
  if (dirSymlinkCreated) {
    expect(await collectVerifyProofFiles(symlinkedProofDir, { side: "head", trustedRoot: workSandbox })).toEqual([]);
    expect(await prepareSafeProofDir(workSandbox, symlinkedProofDir)).toBeNull();
    // Outside directory contents must remain completely untouched.
    expect(fs.existsSync(outsidePng)).toBe(true);
  }

  const warnings: string[] = [];
  const secondPng = path.join(proofDir, "second-shot.png");
  fs.writeFileSync(secondPng, Buffer.concat([validPng, Buffer.from([1])]));
  const thirdPng = path.join(proofDir, "third-shot.png");
  fs.writeFileSync(thirdPng, Buffer.concat([validPng, Buffer.from([2])]));
  const artifacts: CapturedProofArtifact[] = [
    { kind: "image", filePath: collected[0]!.filePath, contentType: "image/png", caption: `Fail at ${root} token=SUPER_SECRET_1234` },
  ];
  // Failing uploader decrements runBudget, fails fast after 2 consecutive errors, and never throws.
  let failAttempts = 0;
  const failBudget = { remaining: 10, consecutiveFailures: 0 };
  const failedUpload = await uploadVerifyProofMedia({
    artifacts: [
      ...artifacts,
      { kind: "image", filePath: secondPng, contentType: "image/png", caption: "second" },
      { kind: "image", filePath: thirdPng, contentType: "image/png", caption: "third" },
    ],
    uploader: async () => { failAttempts += 1; throw new Error("R2 unavailable (503)"); },
    runBudget: failBudget,
    folders: [root],
    secrets: { API_KEY: "SUPER_SECRET_1234" },
    log: (event) => warnings.push(event),
  });
  expect(failedUpload).toEqual([]);
  expect(failAttempts).toBe(2);
  expect(failBudget.remaining).toBe(8);
  expect(warnings).toContain("verify.proof_upload_failed");

  // Expired upload deadline skips remaining uploads immediately.
  let deadlineAttempts = 0;
  expect(await uploadVerifyProofMedia({
    artifacts,
    uploader: async () => { deadlineAttempts += 1; return "https://api.daex.dev/pr-proof/0123456789abcdef0123456789abcdef.png"; },
    deadlineMs: Date.now() - 100,
  })).toEqual([]);
  expect(deadlineAttempts).toBe(0);

  // Working uploader returns scrubbed caption + validated HTTPS URL, deduplicates identical same-side bytes,
  // and preserves both HEAD + BASE entries (reusing one upload) when HEAD and BASE produce identical bytes.
  let uploadCalls = 0;
  const okUpload = await uploadVerifyProofMedia({
    artifacts: [
      { ...artifacts[0]!, side: "head", caption: `HEAD: Fail at ${root} token=SUPER_SECRET_1234` },
      { ...artifacts[0]!, side: "head", caption: `HEAD dup` },
      { ...artifacts[0]!, side: "base", caption: `BASE: Baseline at ${root}` },
    ],
    uploader: async () => { uploadCalls += 1; return "https://api.daex.dev/pr-proof/0123456789abcdef0123456789abcdef.png"; },
    folders: [root],
    secrets: { API_KEY: "SUPER_SECRET_1234" },
  });
  expect(uploadCalls).toBe(1);
  expect(okUpload).toHaveLength(2);
  expect(okUpload[0]!.kind).toBe("image");
  expect(okUpload[0]!.url).toBe("https://api.daex.dev/pr-proof/0123456789abcdef0123456789abcdef.png");
  expect(okUpload[0]!.caption).toContain("<repo>");
  expect(okUpload[0]!.caption).not.toContain("SUPER_SECRET_1234");
  expect(okUpload[0]!.caption).not.toContain(root);
  expect(okUpload[1]!.caption).toContain("BASE:");
}, 30_000);

it("provides DAEX_VERIFY_PROOF_DIR during saved script replay and threads ownedSimulatorUdid through iOS capture + teardown", async () => {
  // 1. Saved prior finding whose repro script depends on DAEX_VERIFY_PROOF_DIR stays reproducible on replay.
  const givenReplay = assignment();
  givenReplay.priorFindings = [{
    id: "f_prior_proof_dir",
    title: "Saved script writes proof file",
    explanation: "Uses DAEX_VERIFY_PROOF_DIR",
    severity: "high",
    tier: "PROVEN",
    file: "sum.cjs",
    line: 1,
    inDiff: true,
    reproScript: {
      fileName: "replay-check.cjs",
      command: `${JSON.stringify(process.execPath)} replay-check.cjs`,
      content: `
        const fs = require("node:fs");
        const path = require("node:path");
        const dir = process.env.DAEX_VERIFY_PROOF_DIR;
        if (!dir) { console.log("DAEX_VERIFY_RESULT: missing"); process.exit(0); }
        fs.writeFileSync(path.join(dir, "check.txt"), "ok");
        console.log("DAEX_VERIFY_RESULT: bug");
      `,
    },
    proofMedia: [],
  }];
  const replayResult = await runVerifyReview(givenReplay, {
    projectRoot: repo,
    workDir: fs.mkdtempSync(path.join(root, "work-replay-")),
    commits: { head, base, target: base, refs: [] },
    agents: {
      open: async () => "chat-replay",
      ask: async () => ({ text: "CHECKED sum.cjs", finished: true }),
    },
    readSecrets: () => ({}),
    report: () => undefined,
    signal: new AbortController().signal,
    log: () => undefined,
  }, createStepBoard(() => undefined));
  expect(replayResult.rechecks).toContainEqual({ findingId: "f_prior_proof_dir", status: "still_failing" });

  // 2. Owned iOS Simulator boot seam supplies ownedSimulatorUdid to captureVisualProof and calls stop() in teardown.
  if (process.platform === "darwin") {
    write("AppView.swift", "import SwiftUI\nstruct AppView: View { var body: some View { Text(\"Broken\") } }\n");
    git("add", "AppView.swift");
    git("commit", "-qm", "ios view");
    const iosHead = git("rev-parse", "HEAD");
    const iosGiven = assignment();
    iosGiven.run.headSha = iosHead;
    iosGiven.config.proofMode = "always";
    iosGiven.config.environmentConfig = {
      ...iosGiven.config.environmentConfig,
      mode: "code_and_ui",
      bootRecipe: { install: [], start: "daex apple launch", smoke: [], port: null },
    };
    const fakeUdid = "11111111-2222-3333-4444-555555555555";
    let simBootCalls = 0;
    let simStopCalls = 0;
    const seenUdids: Array<string | null | undefined> = [];
    const roles = new Map<string, VerifyChatRole>();
    await runVerifyReview(iosGiven, {
      projectRoot: repo,
      workDir: fs.mkdtempSync(path.join(root, "work-ios-")),
      commits: { head: iosHead, base, target: base, refs: [] },
      agents: {
        open: async (role) => { const id = `ios-${roles.size}`; roles.set(id, role); return id; },
        ask: async (id) => {
          const role = roles.get(id);
          if (role === "detective") {
            return {
              text: `${JSON.stringify({ file: "AppView.swift", line: 2, severity: "high", title: "Broken text", explanation: "Shows Broken" })}\nCHECKED AppView.swift sum.cjs`,
              finished: true,
            };
          }
          if (role === "scientist") {
            return {
              text: JSON.stringify({
                verdict: "static",
                explanation: "Visible in iOS Simulator",
                visualProof: { surface: "ios_simulator", caption: "iOS broken label" },
              }),
              finished: true,
            };
          }
          return { text: JSON.stringify({ id: "unused", keep: false, reason: "NOT_A_BUG", severity: "medium" }), finished: true };
        },
      },
      readSecrets: () => ({}),
      report: () => undefined,
      bootIosSimulator: async () => {
        simBootCalls += 1;
        return {
          ok: true,
          simulator: {
            udid: fakeUdid,
            output: () => "booted",
            stop: async () => { simStopCalls += 1; },
          },
          detail: null,
        };
      },
      captureVisualProof: async (opts) => {
        seenUdids.push(opts.ownedSimulatorUdid);
        return { artifacts: [], pageText: "", consoleErrors: [], networkErrors: [], note: null };
      },
      signal: new AbortController().signal,
      log: () => undefined,
    }, createStepBoard(() => undefined));
    expect(simBootCalls).toBe(1);
    expect(simStopCalls).toBe(1);
    expect(seenUdids).toEqual([fakeUdid]);
  }
}, 30_000);
