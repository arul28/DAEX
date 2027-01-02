import fs from "node:fs";
import path from "node:path";
import type { spawn } from "node:child_process";
import type { AppleRunTestsArgs, AppleTestFailure } from "../../../shared/types/iosSimulator";
import type { AppleTestRunOutcome } from "../../../shared/types/appleDeviceStatus";
import type { Logger } from "../logging/logger";
import { KILLED_OUTPUT_WAIT_MS, watchCommandEnd } from "../shared/commandEnd";
import { signalChildProcessTree } from "../shared/utils";
import { isOverflowBuildData } from "./buildDataOverflow";
import { readXcresultTestSummary, type XcresultTestSummary } from "./xcresultTestSummary";
import { abortErrorFromSignal } from "./xcodeBuildGate";
import { createDetachedChildTeardown } from "./xcodebuildProcess";

/**
 * `xcodebuild test` on one lane's device: the argument list, the run, and the
 * reading of its log.
 *
 * What agents did before this existed: made their own simulator with
 * `simctl create`, pointed `xcodebuild` at it with DerivedData in `/tmp`, and
 * left both behind — a 6 GB simulator and a 1.6 GB build folder nobody owned.
 * The service resolves the lane, its device and the scheme; this keeps the
 * build inside the lane's cache (`<build root>/.ade/cache/ios-simulator`),
 * which ADE deletes with the lane. Output streams to a log file rather than
 * being held in memory. A failing test is a result, not an error.
 */

const APPLE_TEST_RUN_DEFAULT_TIMEOUT_MS = 30 * 60_000;
const APPLE_TEST_RUN_MAX_TIMEOUT_MS = 2 * 60 * 60_000;
/** Silence limit while starting (0% output) or booting/launching the simulator test runner. */
const APPLE_TEST_RUN_STARTUP_STALL_MS = 5 * 60_000;
/** Silence limit while compiling or executing tests before treating xcodebuild as stalled. */
const APPLE_TEST_RUN_ACTIVE_STALL_MS = 10 * 60_000;
/** After xcodebuild exits, the run ends when no new line comes for this long. */
const LEFT_OUTPUT_QUIET_MS = 2_000;
/** The longest wait for more output after xcodebuild exits. */
const LEFT_OUTPUT_MAX_MS = 60_000;
/** From the polite stop at the limit to the kill: xcodebuild closes its result bundle meanwhile. */
const STOP_GRACE_MS = 30_000;
/** A lane keeps its newest three result bundles (hundreds of megabytes each) and ten logs. */
const KEEP_RESULT_BUNDLES = 3;
const KEEP_LOGS = 10;

const CODESIGN_DETRITUS_RE = /resource fork,\s*Finder information,\s*or similar detritus/i;

export const CODESIGN_DETRITUS_NEXT_ACTION = "macOS codesign rejected extended attributes (FinderInfo / resource fork detritus) on simulator build products even after clearing DerivedData xattrs. Run `xattr -cr` on the project folder or move the repo out of an iCloud/cloud-synced directory, then try again.";

export function isCodesignDetritusError(output: string): boolean {
  return CODESIGN_DETRITUS_RE.test(output);
}

/**
 * Strip macOS extended attributes (`FinderInfo`, resource forks, file-provider
 * detritus) from a lane's simulator DerivedData build products before retrying
 * a failed `-sdk iphonesimulator` build or test run. Strictly macOS-only and
 * contained inside `derivedDataPath` (never follows symlinks outside it, except
 * DAEX's own to a Cloud Mac's scratch folder).
 */
export async function stripSimulatorDerivedDataDetritus(
  derivedDataPath: string,
  options: {
    platform?: NodeJS.Platform;
    runXattr: (target: string) => Promise<void>;
  },
): Promise<boolean> {
  if ((options.platform ?? process.platform) !== "darwin") return false;
  let realDerived: string;
  try {
    realDerived = fs.realpathSync(derivedDataPath);
  } catch {
    return false;
  }
  const productsDir = path.join(derivedDataPath, "Build", "Products");
  const candidate = fs.existsSync(productsDir) ? productsDir : derivedDataPath;
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(candidate);
  } catch {
    return false;
  }
  if (realTarget !== realDerived && !realTarget.startsWith(`${realDerived}${path.sep}`) && !isOverflowBuildData(realTarget)) {
    return false;
  }
  try {
    await options.runXattr(realTarget);
    return true;
  } catch {
    return false;
  }
}

type AppleTestRunSpec = {
  projectPath: string;
  scheme: string;
  deviceUdid: string;
  derivedDataPath: string;
  resultBundlePath: string;
  testPlan?: string | null;
  onlyTesting?: readonly string[] | null;
  skipTesting?: readonly string[] | null;
  buildOnly?: boolean | null;
};

/** The `xcodebuild` argv. Parallel testing is always off. */
function buildXcodebuildTestArgs(spec: AppleTestRunSpec): string[] {
  const argv = [
    spec.projectPath.endsWith(".xcworkspace") ? "-workspace" : "-project",
    spec.projectPath,
    "-scheme",
    spec.scheme,
    "-destination",
    `platform=iOS Simulator,id=${spec.deviceUdid}`,
    "-derivedDataPath",
    spec.derivedDataPath,
    "-parallel-testing-enabled",
    "NO",
    "-resultBundlePath",
    spec.resultBundlePath,
  ];
  if (spec.testPlan?.trim()) argv.push("-testPlan", spec.testPlan.trim());
  for (const id of spec.onlyTesting ?? []) if (id.trim()) argv.push(`-only-testing:${id.trim()}`);
  for (const id of spec.skipTesting ?? []) if (id.trim()) argv.push(`-skip-testing:${id.trim()}`);
  // After a failure, and after some runs where every test passed, xcodebuild
  // collects a simulator sysdiagnose (`simctl diagnose`, up to 10 minutes)
  // before it exits. The result bundle holds the failures without it.
  if (!spec.buildOnly) argv.push("-collect-test-diagnostics", "never");
  argv.push(spec.buildOnly ? "build-for-testing" : "test");
  return argv;
}

function formatXctestCaseName(objc: string): string {
  // `-[LibTests.OldTests testBad]` -> `LibTests/OldTests/testBad`.
  const match = /^-\[([^\s\]]+) ([^\s\]]+)\]$/u.exec(objc.trim());
  return match ? `${match[1]!.replace(/\./gu, "/")}/${match[2]}` : objc.trim();
}

/** `"loads products" with 3 test cases` -> `loads products`: a parameterized test's completion line counts its cases. */
function formatSwiftTestName(name: string): string {
  return name.trim().replace(/ with \d+ test cases?$/u, "").replace(/^"(.*)"$/u, "$1");
}

/** xcodebuild's own forms, `AlphaTests.testB()` and `-[ParamTests fails(x:)]`, as a path: `AlphaTests/testB()`. */
function formatXcodebuildTestName(name: string): string {
  if (name.trim().startsWith("-[")) return formatXctestCaseName(name);
  const [test = "", ...params] = name.trim().split("(");
  return [test.replace(/\./gu, "/"), ...params].join("(");
}

function testNameKey(name: string): string {
  return name.replace(/\(\)$/u, "").replace(/[^\p{L}\p{N}_/]/gu, "_");
}

/**
 * Whether two names mean one test. The log's has the Swift module in front
 * (`My_AppTests`), the bundle's has the target (`My AppTests`), and
 * xcodebuild's and Swift Testing's have neither.
 */
function sameTest(a: string, b: string): boolean {
  const x = testNameKey(a);
  const y = testNameKey(b);
  return x === y || x.endsWith(`/${y}`) || y.endsWith(`/${x}`);
}

/** `sameTest` against each name of a list, without a pass over a list as long as the run. */
function testNameLookup(names: Iterable<string>): (name: string) => boolean {
  const endings = (key: string) => key.split("/").map((_, at, segments) => segments.slice(at).join("/"));
  const keys = new Set([...names].map(testNameKey));
  const keyEndings = new Set([...keys].flatMap(endings));
  return (name) => keyEndings.has(testNameKey(name)) || endings(testNameKey(name)).some((ending) => keys.has(ending));
}

/** Why a test's process died, in its own line: a Swift trap, an exception nobody caught, or a test timeout. */
const CRASH_LINE_RE = /Fatal error: |\*\*\* Terminating app due to uncaught exception|' exceeded execution time allowance/u;
const RESTART_RE = /^Restarting after unexpected exit, crash, or test timeout(?: in (.+?))?(?:;|$)/u;

type FollowedTests = {
  /** The last test with no completion line, unless its process died and xcodebuild started another one. */
  lastActive: string | null;
  /**
   * Each test that ran when a process died, with the crash's own line when it
   * printed one. Xcode 27 prints the restart line without the test's name.
   */
  interrupted: Map<string, string | null>;
  /** The interrupted names that did not fail afterwards: the test ran again, or a test of another suite has its name. */
  finishedLater: Set<string>;
  completed: Map<string, "passed" | "failed" | "skipped">;
  /** A process died, so the totals in the log are not the run's: they can say "Executed 0 tests, with 0 failures". */
  restarted: boolean;
  /** A process died with no test running, for example in a class teardown. Only the bundle can say whom Xcode blames. */
  diedBetweenTests: boolean;
  /** The crash line that nothing followed: the last test's. */
  lastCrashLine: string | null;
};

/** Follows each XCTest or Swift Testing case from its start line to its completion line. */
function followTestCases(output: string): FollowedTests {
  const active: string[] = [];
  const interrupted: FollowedTests["interrupted"] = new Map();
  const finishedLater: FollowedTests["finishedLater"] = new Set();
  const completed: FollowedTests["completed"] = new Map();
  /** From `Test case 'Class/test()' passed on '…'`, which can repeat a framework's own line. */
  const completedForXcodebuild: FollowedTests["completed"] = new Map();
  let crashLine: string | null = null;
  let restarted = false;
  let diedBetweenTests = false;
  const markStarted = (name: string) => {
    const idx = active.indexOf(name);
    if (idx >= 0) active.splice(idx, 1);
    active.push(name);
    crashLine = null;
  };
  const markFinished = (name: string, result: string, into = completed) => {
    into.set(name, result as "passed" | "failed" | "skipped");
    crashLine = null;
    if (result !== "failed") for (const each of interrupted.keys()) if (sameTest(each, name)) finishedLater.add(each);
    const idx = active.indexOf(name);
    if (idx >= 0) {
      active.splice(idx, 1);
      return;
    }
    const bare = name.replace(/\(\)$/u, "").replace(/\./gu, "/");
    const fuzzy = active.findIndex((entry) => entry === bare || entry.endsWith(`/${bare}`) || entry.endsWith(bare));
    if (fuzzy >= 0) active.splice(fuzzy, 1);
  };

  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    let match = RESTART_RE.exec(line);
    if (match) {
      restarted = true;
      const named = match[1] ? formatXcodebuildTestName(match[1]) : null;
      if (named && !active.some((name) => sameTest(name, named)) && ![...completed.keys()].some((name) => sameTest(name, named))) {
        active.push(named);
      }
      if (!active.length) diedBetweenTests = true;
      for (const name of active) {
        interrupted.set(name, crashLine ?? interrupted.get(name) ?? null);
        finishedLater.delete(name);
      }
      active.length = 0;
      crashLine = null;
      continue;
    }
    if (CRASH_LINE_RE.test(line)) {
      // Printed twice: plain, then with a timestamp and the process name.
      crashLine ??= line;
      continue;
    }
    match = /Test Case '([^']+)' started\.$/u.exec(line);
    if (match) {
      markStarted(formatXctestCaseName(match[1]!));
      continue;
    }
    match = /Test Case '([^']+)' (passed|failed|skipped) \(/u.exec(line);
    if (match) {
      markFinished(formatXctestCaseName(match[1]!), match[2]!);
      continue;
    }
    match = /Test case '([^']+)' started on /u.exec(line);
    if (match) {
      const name = match[1]!.trim();
      if (!active.some((each) => sameTest(each, name))) markStarted(name);
      continue;
    }
    match = /Test case '([^']+)' (passed|failed|skipped) on /u.exec(line);
    if (match) {
      markFinished(match[1]!.trim(), match[2]!, completedForXcodebuild);
      continue;
    }
    match = /Test (?!run\s+started\.$)(?!run with\b)(?!Suite\b)(?!Case ')(?!case (?:'|passing\b))(.+?) started\.$/u.exec(line);
    if (match) {
      markStarted(formatSwiftTestName(match[1]!));
      continue;
    }
    match = /Test (?!run with\b)(?!Suite\b)(?!Case ')(?!case ')(.+?) (passed|failed) after [\d.]+ seconds?/u.exec(line);
    if (match) {
      markFinished(formatSwiftTestName(match[1]!), match[2]!);
      continue;
    }
    match = /Test (?!run with\b)(?!Suite\b)(?!Case ')(?!case ')(.+?) skipped(?:[:.]|$)/u.exec(line);
    if (match) {
      markFinished(formatSwiftTestName(match[1]!), "skipped");
    }
  }
  const isFollowed = testNameLookup([...completed.keys(), ...[...interrupted.keys()].filter((name) => !finishedLater.has(name))]);
  for (const [name, result] of completedForXcodebuild) if (!isFollowed(name)) completed.set(name, result);
  return { lastActive: active.at(-1) ?? null, interrupted, finishedLater, completed, restarted, diedBetweenTests, lastCrashLine: crashLine };
}

/**
 * Returns the last started XCTest or Swift Testing test case that did not print
 * a matching completion line (`passed`, `failed`, or `skipped`), or `null` when
 * every started test completed or its process died and was started again.
 */
export function parseLastActiveTest(output: string): string | null {
  return followTestCases(output).lastActive;
}

/** The names in xcodebuild's closing `Failing tests:` block, each once. It prints one line for each failed assertion. */
function failingTestsBlock(output: string): string[] {
  const block = /^Failing tests:\r?\n((?:[ \t]+\S.*(?:\r?\n|$))+)/mu.exec(output)?.[1] ?? "";
  return [...new Set(block.split(/\r?\n/).map((line) => formatXcodebuildTestName(line)).filter(Boolean))];
}

const PROCESS_ENDED = "Its process ended before the test finished.";
const BLAMED_FOR_ANOTHER = "Xcode blames this test for the crash of another one. The log shows that it finished.";

type TestCounts = { executed: number; failed: number; skipped: number };
type TestFailures = { failures: AppleTestFailure[]; crashedTests: string[] };

/**
 * The bundle's failures, each with the file, line and message the log has.
 *
 * Xcode blames the wrong test at times: when a Swift Testing test takes the
 * process down, the bundle also says "Crash" for tests before it that recorded
 * an issue. A test that printed its own completion line did not crash, unless
 * a process died with no test running.
 *
 * The log names a Swift Testing test without its suite. When two suites have a
 * failing `example()`, a failure line in the log can belong to either, so its
 * message has to agree with the bundle's.
 */
function failuresFromBundle(bundle: XcresultTestSummary, log: FollowedTests, logged: AppleTestFailure[]): TestFailures {
  const names = [...log.completed.keys(), ...log.interrupted.keys()];
  const modules = new Set(names.map((name) => testNameKey(name.split("/")[0]!)));
  const hasCompleted = testNameLookup(log.completed.keys());
  const crashedTests: string[] = [];
  const failures: AppleTestFailure[] = [];
  for (const entry of bundle.failures) {
    // A target can build a module of another name; the log then never says the target's.
    const id = modules.has(testNameKey(entry.target)) ? entry.test : entry.id;
    const isEntry = (name: string) => name === entry.displayName || sameTest(name, id);
    const crash = [...log.interrupted].find(([name]) => isEntry(name));
    // Under a shared name, the test that finished can be the other one: the last start decides.
    const finished = (log.completed.has(entry.displayName) || hasCompleted(id)) && !(log.lastActive && isEntry(log.lastActive));
    const crashed = entry.died
      ? Boolean(crash) || !finished || log.diedBetweenTests
      : Boolean(crash) && !finished;
    if (crashed) crashedTests.push(entry.test);
    if (failures.length >= MAX_FAILURES) continue;

    const hasTwin = bundle.failures.some((other) => other !== entry && other.displayName === entry.displayName);
    const own = logged.find((each) => isEntry(each.test)
      && (each.test.includes("/") || !hasTwin || each.message.includes(entry.message.split("\n")[0]!)));
    let message = own?.message ?? (entry.died ? BLAMED_FOR_ANOTHER : entry.message);
    if (crashed) {
      const crashLine = crash?.[1] ?? (entry.died ? entry.message : PROCESS_ENDED);
      message = own ? `${own.message}\n${crashLine}` : crashLine;
    }
    failures.push({ test: entry.test, file: own?.file ?? null, line: own?.line ?? null, message });
  }
  return { failures, crashedTests };
}

/** Each test counted once: xcodebuild runs some tests again after a restart. */
function countCompletedTests(log: FollowedTests): TestCounts {
  const results = [...log.completed.values()];
  return {
    executed: results.length,
    failed: results.filter((result) => result === "failed").length,
    skipped: results.filter((result) => result === "skipped").length,
  };
}

/** What the totals in a log say, when no process died in the run. */
function countsFromTotals(output: string): TestCounts | null {
  const xctest = xcodebuildTestTotal(output);
  const swiftTesting = swiftTestingTotal(output);
  if (!xctest && !swiftTesting) {
    const byCase = countLowercaseXcodebuildTestCases(output);
    return byCase.executed > 0 ? byCase : null;
  }
  return {
    executed: (xctest?.executed ?? 0) + (swiftTesting?.executed ?? 0),
    failed: (xctest?.failed ?? 0) + (swiftTesting?.failed ?? 0),
    skipped: (xctest?.skipped ?? 0) + (swiftTesting?.skipped ?? 0),
  };
}

/** The failures and the counts of a run that left no readable bundle. */
function resultsFromLog(output: string, log: FollowedTests, logged: AppleTestFailure[]): TestFailures & { total: TestCounts | null } {
  const total = log.restarted ? countCompletedTests(log) : countsFromTotals(output);
  // The closing block can name a failed test that no line above it shows: its
  // process died, and the restart line is missing or was not recognized. A
  // Swift test with a display name has another name there, so each name of
  // ours that the block does not have accounts for one of its own.
  const block = failingTestsBlock(output);
  const inBlock = testNameLookup(block);
  // A test that ran again and passed did not crash; its process did. When the
  // block still has the name, the one that passed is a test of another suite.
  const crashed = new Map([...log.interrupted].filter(([name]) => (
    !log.finishedLater.has(name) || (log.completed.get(name) === "passed" && inBlock(name))
  )));
  if (log.lastActive && inBlock(log.lastActive)) crashed.set(log.lastActive, log.lastCrashLine);
  const ours = [...logged.map((entry) => entry.test), ...crashed.keys()];
  const renamed = ours.filter((name) => !inBlock(name)).length;
  const isKnown = testNameLookup([...ours, ...log.completed.keys()]);
  const unseen = block.filter((name) => !isKnown(name));
  for (const name of unseen.slice(renamed)) crashed.set(name, log.lastCrashLine);
  if (!crashed.size) return { failures: logged, crashedTests: [], total };
  // A crashed test can also have a completion line, which `total` counts. A
  // path belongs to one test, so that line is another attempt of it. A Swift
  // test's name can belong to two tests: only the block says how many of them
  // failed. Without it they count as two, so no failure is hidden.
  const ranTwice = [...crashed.keys()].filter((name) => {
    const result = log.completed.get(name);
    if (!result) return false;
    if (name.includes("/")) return true;
    return result === "failed" && block.filter((each) => sameTest(each, name)).length === 1;
  });
  const failures = [...logged];
  for (const [test, line] of crashed) {
    // The logged failure can be the other test of that name.
    const isOther = log.completed.has(test) && !ranTwice.includes(test);
    const own = isOther ? undefined : failures.find((entry) => sameTest(entry.test, test));
    const message = line ?? PROCESS_ENDED;
    if (own) own.message = `${own.message}\n${message}`;
    else if (failures.length < MAX_FAILURES) failures.push({ test, file: null, line: null, message });
  }
  return {
    failures,
    crashedTests: [...crashed.keys()],
    total: {
      executed: (total?.executed ?? 0) + crashed.size - ranTwice.length,
      failed: (total?.failed ?? 0) + crashed.size - ranTwice.filter((name) => log.completed.get(name) === "failed").length,
      skipped: total?.skipped ?? 0,
    },
  };
}

/**
 * Counts, failing tests and the lines that matter. The result bundle decides
 * when there is one. The whole `xcodebuild` output has the place and message
 * of each failure, and the counts of a run that left no bundle.
 */
export function summarizeXcodebuildTestLog(
  output: string,
  run: { timedOut: boolean; timeoutMs: number },
  bundle: XcresultTestSummary | null = null,
): {
  testsExecuted: number | null;
  testsFailed: number | null;
  testsSkipped: number | null;
  testsCrashed: number;
  crashedTests: string[];
  lastActiveTest: string | null;
  summary: string;
  failures: AppleTestFailure[];
} {
  const log = followTestCases(output);
  const logged = xcodebuildTestFailures(output);
  const { failures, crashedTests, total } = bundle
    ? { ...failuresFromBundle(bundle, log, logged), total: bundle }
    : resultsFromLog(output, log, logged);
  const lastActiveTest = log.lastActive && !crashedTests.some((name) => sameTest(name, log.lastActive!)) ? log.lastActive : null;
  const failingLines = output.split(/\r?\n/).filter((line) => (
    /Test Case .* failed|Test case '.*' failed|: error:|\*\* TEST (FAILED|BUILD FAILED)|\*\* BUILD FAILED|Test .* recorded an issue|Test (?!run with).* failed after|resource fork,\s*Finder information,\s*or similar detritus/i.test(line)
  ));
  const summary = [
    run.timedOut ? `Timed out after ${Math.round(run.timeoutMs / 60_000)} min.` : null,
    crashedTests.length ? `Crashed (${crashedTests.length}): ${crashedTests.join(", ")}` : null,
    lastActiveTest ? `Last active test (did not finish): ${lastActiveTest}` : null,
    ...failingLines.slice(0, 30),
    failingLines.length ? null : output.trimEnd().split(/\r?\n/).slice(-15).join("\n"),
  ].filter(Boolean).join("\n");
  return {
    testsExecuted: total?.executed ?? null,
    testsFailed: total?.failed ?? null,
    testsSkipped: total?.skipped ?? null,
    testsCrashed: crashedTests.length,
    crashedTests,
    lastActiveTest,
    summary,
    failures,
  };
}

/**
 * The run's total from XCTest's `Executed N tests, with M failures` lines.
 *
 * XCTest prints one per suite, one per bundle, and one for the whole run
 * (under `Test Suite 'All tests'` or `'Selected tests'`); the run's line is
 * the one that counts, and it is also the largest. A run with skips prints
 * "with 1 test skipped and 0 failures", which the old pattern did not match,
 * so a 1273-test run reported the last per-suite 48.
 */
function countCompletedXctestCases(segment: string): { executed: number; failed: number; skipped: number } {
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  for (const match of segment.matchAll(/Test Case '([^']+)' (passed|failed|skipped) \(/g)) {
    if (match[2] === "passed") passed += 1;
    else if (match[2] === "failed") failed += 1;
    else skipped += 1;
  }
  return { executed: passed + failed + skipped, failed, skipped };
}

/**
 * Fallback for xcodebuild logs that emit only lowercase `Test case '...' ... on '...'`
 * lines (shared by XCTest and Swift Testing), used only when neither framework-specific
 * counter matched so Swift Testing results are never double-counted.
 */
function countLowercaseXcodebuildTestCases(output: string): { executed: number; failed: number; skipped: number } {
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  for (const match of output.matchAll(/Test case '([^']+)' (passed|failed|skipped) on /g)) {
    if (match[2] === "passed") passed += 1;
    else if (match[2] === "failed") failed += 1;
    else skipped += 1;
  }
  return { executed: passed + failed + skipped, failed, skipped };
}

function xcodebuildTestTotal(output: string): { executed: number; failed: number; skipped: number } | null {
  const lines = [...output.matchAll(
    /Executed (\d+) tests?, with (?:(\d+) tests? skipped and )?(\d+) failures?/g,
  )].map((match) => ({
    index: match.index ?? 0,
    endIndex: (match.index ?? 0) + match[0].length,
    executed: Number(match[1]),
    skipped: Number(match[2] ?? 0),
    failed: Number(match[3]),
  }));
  // The line printed after each run-wide suite's own "passed/failed at" line,
  // added up over the run's test bundles (each prints its own). Any completed
  // `Test Case` lines after the last finished bundle (including when no bundle
  // finished at all) are counted individually so interrupted single- or
  // multi-bundle runs never drop completed tests or double-count finished ones.
  const runIndexes = [...output.matchAll(/Test Suite '(?:All tests|Selected tests)' (?:passed|failed) at/g)].map((match) => match.index ?? 0);
  const runLines = runIndexes
    .map((runIndex, at) => lines.find((entry) => entry.index > runIndex && (at + 1 >= runIndexes.length || entry.index < runIndexes[at + 1]!)))
    .filter((entry): entry is (typeof lines)[number] => Boolean(entry));
  // "M failures" counts failed assertions: one test with two failing asserts
  // adds two. Take off each failed case's assertions past its first. A failure
  // with no case line or no assertion line (a crash) keeps its count. Done per
  // bundle (the log up to its run line): one test failing in two bundles is
  // two failures, not one.
  const failedIn = (segment: string, reported: number): number => {
    const assertionsByCase = new Map<string, number>();
    for (const match of segment.matchAll(/: error: (-\[[^\]]+\]) :/g)) {
      assertionsByCase.set(match[1]!, (assertionsByCase.get(match[1]!) ?? 0) + 1);
    }
    const failedCases = new Set([...segment.matchAll(/Test Case '([^']+)' failed \(/g)].map((match) => match[1]!));
    let repeatedAssertions = 0;
    for (const testCase of failedCases) repeatedAssertions += Math.max(0, (assertionsByCase.get(testCase) ?? 1) - 1);
    return Math.max(failedCases.size, reported - repeatedAssertions);
  };
  if (!runLines.length) {
    const tail = countCompletedXctestCases(output);
    if (tail.executed > 0) return tail;
    if (!lines.length) return null;
    const largest = lines.reduce((best, entry) => (entry.executed > best.executed ? entry : best));
    return { executed: largest.executed, failed: failedIn(output, largest.failed), skipped: largest.skipped };
  }
  let from = 0;
  const total = { executed: 0, failed: 0, skipped: 0 };
  for (const entry of runLines) {
    total.executed += entry.executed;
    total.skipped += entry.skipped;
    total.failed += failedIn(output.slice(from, entry.index), entry.failed);
    from = entry.endIndex;
  }
  // Include any tests that completed in a subsequent bundle that stalled before
  // printing its own `'All tests'`/`'Selected tests'` summary line.
  const trailing = countCompletedXctestCases(output.slice(from));
  if (trailing.executed > 0) {
    total.executed += trailing.executed;
    total.failed += trailing.failed;
    total.skipped += trailing.skipped;
  }
  return total;
}

const MAX_FAILURES = 200;

/**
 * One entry per failing test, in log order, from both frameworks:
 *
 * - XCTest: `File.swift:11: error: -[Mod.Class testX] : message`, then
 *   `Test Case '-[Mod.Class testX]' failed (…)`. The name becomes
 *   `Mod/Class/testX`, the form `-only-testing` takes.
 * - Swift Testing: `✘ Test name() recorded an issue at File.swift:6:40: message`,
 *   then `✘ Test name() failed after …`.
 * - xcodebuild's own `Test case 'Class/testX()' failed on '…'` line.
 *
 * A test with several issues keeps the first one's place and message and
 * joins the rest; a test that failed with no issue line (a crash) still gets
 * an entry.
 */
function xcodebuildTestFailures(output: string): AppleTestFailure[] {
  const byTest = new Map<string, AppleTestFailure>();
  const add = (test: string, entry: Omit<AppleTestFailure, "test">) => {
    const existing = byTest.get(test);
    if (!existing) {
      if (byTest.size >= MAX_FAILURES) return;
      byTest.set(test, { test, ...entry });
      return;
    }
    if (!existing.file && entry.file) {
      existing.file = entry.file;
      existing.line = entry.line;
    }
    if (entry.message && entry.message !== "failed" && !existing.message.includes(entry.message)) {
      existing.message = existing.message === "failed" ? entry.message : `${existing.message}\n${entry.message}`;
    }
  };
  const xctestName = formatXctestCaseName;
  const unquote = formatSwiftTestName;
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    let match = /^(.+?):(\d+): error: (-\[[^\]]+\]) : (.*)$/u.exec(line);
    if (match) {
      add(xctestName(match[3]!), { file: match[1]!, line: Number(match[2]), message: match[4]!.trim() });
      continue;
    }
    match = /Test Case '(-\[[^\]]+\])' failed/u.exec(line);
    if (match) {
      add(xctestName(match[1]!), { file: null, line: null, message: "failed" });
      continue;
    }
    match = /Test (?!run with)(.+?) recorded an issue(?: with \d+ arguments? .+?)? at (.+?):(\d+)(?::\d+)?: (.*)$/u.exec(line);
    if (match) {
      add(unquote(match[1]!), { file: match[2]!, line: Number(match[3]), message: match[4]!.trim() });
      continue;
    }
    match = /Test (?!run with)(?!Case )(?!case ')(.+?) failed after [\d.]+ seconds?/u.exec(line);
    if (match) {
      add(unquote(match[1]!), { file: null, line: null, message: "failed" });
      continue;
    }
    match = /Test case '(.+?)' failed on /u.exec(line);
    if (match) {
      // xcodebuild's Swift name for an XCTest (`Class/testX()`) or a Swift
      // Testing test; skip it when the framework's own line named it already.
      const name = match[1]!;
      const known = [...byTest.keys()].some((key) => key.endsWith(name.replace(/\(\)$/u, "")) || key === name);
      if (!known) add(name, { file: null, line: null, message: "failed" });
    }
  }
  return [...byTest.values()];
}

/**
 * Swift Testing's totals: `✘ Test run with 3 tests in 1 suite failed after
 * 0.001 seconds with 1 issue.` One per test process, so a run with several
 * test bundles prints several; they add up. The count includes skipped tests,
 * as XCTest's does; failures are the tests that printed `failed after`.
 */
function countCompletedSwiftTests(segment: string): { executed: number; failed: number; skipped: number } {
  let passedCount = 0;
  let failedCount = 0;
  let skippedCount = 0;
  for (const _match of segment.matchAll(/Test (?!run with\b)(?!Suite\b)(?!Case ')(?!case ')(.+?) passed after [\d.]+ seconds?/gu)) passedCount += 1;
  for (const _match of segment.matchAll(/Test (?!run with\b)(?!Suite\b)(?!Case ')(?!case ')(.+?) failed after [\d.]+ seconds?/gu)) failedCount += 1;
  for (const _match of segment.matchAll(/Test (?!run with\b)(?!Suite\b)(?!Case ')(?!case ')(.+?) skipped(?:[:.]|$)/gmu)) skippedCount += 1;
  return { executed: passedCount + failedCount + skippedCount, failed: failedCount, skipped: skippedCount };
}

function swiftTestingTotal(output: string): { executed: number; failed: number; skipped: number } | null {
  const runs = [...output.matchAll(/Test run with (\d+) tests?(?: in \d+ suites?)? (?:passed|failed) after/gu)];
  if (!runs.length) {
    const tail = countCompletedSwiftTests(output);
    return tail.executed > 0 ? tail : null;
  }
  const lastRun = runs[runs.length - 1]!;
  const finishedEnd = (lastRun.index ?? 0) + lastRun[0].length;
  const finishedSlice = output.slice(0, finishedEnd);
  const failed = new Set([...finishedSlice.matchAll(/Test (?!run with\b)(?!Suite\b)(?!Case ')(?!case ')(.+?) failed after [\d.]+ seconds?/gu)].map((match) => match[1]!));
  const skipped = new Set([...finishedSlice.matchAll(/Test (?!run with\b)(?!Suite\b)(?!Case ')(?!case ')(.+?) skipped(?:[:.]|$)/gmu)].map((match) => match[1]!));
  const trailing = countCompletedSwiftTests(output.slice(finishedEnd));
  return {
    executed: runs.reduce((sum, match) => sum + Number(match[1]), 0) + trailing.executed,
    failed: failed.size + trailing.failed,
    skipped: skipped.size + trailing.skipped,
  };
}

/**
 * Why a run did not pass, or null when it did. A zero exit with no test run
 * is a failure too: `-only-testing` that names nothing in the scheme runs
 * zero tests on some Xcode versions and exits 0, which read as "Tests passed".
 * `--only` takes `Target/Class/test` (`MyAppTests/LoginTests/testValid`), the
 * form the failure list prints.
 */
export type AppleTestRunPhase = "starting" | "compiling" | "booting" | "running tests";

/**
 * Infer the current `xcodebuild test` lifecycle phase from streamed output lines
 * so a stall watchdog can report where xcodebuild hung (starting / compiling /
 * booting / running tests).
 */
export function detectXcodebuildTestPhase(
  line: string,
  current: AppleTestRunPhase,
  buildOnly = false,
): AppleTestRunPhase {
  const trimmed = line.trim();
  if (!trimmed) return current;
  if (
    /^Test (?:Suite|Case|case) '/.test(trimmed)
    || /^[◇✔✘]\s+(?:Test|Suite)\b/u.test(trimmed)
  ) {
    return "running tests";
  }
  if (current !== "running tests" && !buildOnly) {
    if (
      /^\*\* BUILD SUCCEEDED \*\*$/.test(trimmed)
      || /\b(?:Testing started|Waiting to run|IDETestOperationsObserver|CoreSimulator|Booting simulator|Launching test|Installing test)\b/i.test(trimmed)
    ) {
      return "booting";
    }
  }
  if (current === "starting") {
    if (
      /\b(?:CompileSwift|SwiftCompile|CompileC|CompileMetalFile|Ld|CodeSign|PhaseScriptExecution|Resolve Package Graph|Build target|ComputeTargetDependencyGraph|CreateBuildDescription|Planning build|Showing All Messages|Building for)\b/i.test(trimmed)
      || /^=== BUILD TARGET\b/.test(trimmed)
    ) {
      return "compiling";
    }
  }
  return current;
}

function formatStallDuration(ms: number): string {
  if (ms >= 60_000) return `${Math.max(1, Math.round(ms / 60_000))} min`;
  return `${Math.max(1, Math.round(ms / 1_000))}s`;
}

export function testRunFailureReason(output: string, run: {
  exitCode: number | null;
  timedOut: boolean;
  timeoutMs: number;
  testsExecuted: number | null;
  testsFailed: number | null;
  testsCrashed?: number;
  lastActiveTest?: string | null;
  buildOnly: boolean;
  onlyTesting: readonly string[];
  stalled?: boolean;
  phase?: AppleTestRunPhase;
  stallQuietMs?: number;
  receivedOutput?: boolean;
}): string | null {
  if (run.stalled) {
    const quiet = formatStallDuration(run.stallQuietMs ?? APPLE_TEST_RUN_STARTUP_STALL_MS);
    const phase = run.phase ?? "starting";
    if (phase === "running tests" && run.lastActiveTest) {
      return `xcodebuild stalled while running tests (no output for ${quiet}; last active test: ${run.lastActiveTest}).`;
    }
    if (run.receivedOutput === false) {
      return `xcodebuild stalled during ${phase} with no output for ${quiet} (0% output).`;
    }
    return `xcodebuild stalled during ${phase} (no output for ${quiet}).`;
  }
  if (run.timedOut) {
    const min = Math.round(run.timeoutMs / 60_000);
    if (run.lastActiveTest) {
      return `xcodebuild timed out after ${min} min while running ${run.lastActiveTest}.`;
    }
    return run.phase
      ? `xcodebuild timed out after ${min} min during ${run.phase}.`
      : `xcodebuild timed out after ${min} min.`;
  }
  const only = run.onlyTesting.map((id) => id.trim()).filter(Boolean);
  const onlyHint = only.length
    ? ` --only ${only.join(",")} matched no test in the scheme; it takes Target/Class/test (for example MyAppTests/LoginTests/testValid).`
    : "";
  if (run.exitCode !== 0) {
    if ((run.testsFailed ?? 0) > 0) {
      return `${run.testsFailed} test${run.testsFailed === 1 ? "" : "s"} failed${run.testsCrashed ? ` (${run.testsCrashed} crashed)` : ""}.`;
    }
    if (isCodesignDetritusError(output)) {
      return `codesign failed due to macOS extended attributes (resource fork, Finder information, or similar detritus not allowed). ${CODESIGN_DETRITUS_NEXT_ACTION}`;
    }
    // xcodebuild's own `xcodebuild: error: …` first (a bad scheme or
    // -only-testing target), then real file:line[:col] compiler diagnostics
    // before falling back to generic `error: ` (which can match Swift `error:`
    // argument labels like `handle(error: err)`).
    const lines = output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const own = lines.find((line) => /^xcodebuild: error:/i.test(line));
    const compilerDiagnostic = lines.find((line) => /^.+?:\d+(?::\d+)?: error: /.test(line));
    const genericError = lines.find((line) => /(?:^|\s|:)error: /.test(line) && !/^Test Case/.test(line));
    const line = own ?? compilerDiagnostic ?? genericError ?? null;
    if (line) return line.replace(/^xcodebuild: error:\s*/i, "");
    if ((run.testsExecuted ?? 0) > 0) return "The test run failed after its tests ran; the log has the details.";
    return `xcodebuild exited ${run.exitCode ?? "without a code"} before any test ran; the log has the details.${onlyHint}`;
  }
  // A run that said it ran zero fails. Unknown totals (no summary line) pass
  // only when nothing was filtered: an `--only` run with no evidence that a
  // test ran is not a pass, and neither is a log that could not be read.
  if (!run.buildOnly && run.testsExecuted === 0) {
    return `No test ran.${onlyHint || " The scheme has no test target that runs on this device."}`;
  }
  if (!run.buildOnly && run.testsExecuted === null && (!output.trim() || only.length)) {
    return !output.trim()
      ? "The test log could not be read, so nothing confirms a test ran."
      : `xcodebuild printed no test totals, so nothing confirms --only ${only.join(",")} ran a test.`;
  }
  return null;
}

/** Keep the newest `keep` entries of a cache directory, delete the rest. Best effort. */
async function pruneCacheEntries(directory: string, keep: number): Promise<void> {
  const entries = await fs.promises.readdir(directory).catch(() => [] as string[]);
  const stats = await Promise.all(entries.map(async (name) => {
    const full = path.join(directory, name);
    const stat = await fs.promises.stat(full).catch(() => null);
    return stat ? { full, mtimeMs: stat.mtimeMs } : null;
  }));
  const sorted = stats.filter((entry): entry is { full: string; mtimeMs: number } => Boolean(entry))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const entry of sorted.slice(keep)) {
    await fs.promises.rm(entry.full, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Run the tests and read the result. The caller holds the one-run-at-a-time claim and the device. */
export async function runXcodebuildTests(input: {
  projectRoot: string;
  projectPath: string;
  scheme: string;
  device: { udid: string; name: string };
  derivedDataPath: string;
  testArgs: Pick<AppleRunTestsArgs, "testPlan" | "onlyTesting" | "skipTesting" | "buildOnly" | "timeoutMs">;
  spawnProcess: typeof spawn;
  logger?: Pick<Logger, "warn">;
  platform?: NodeJS.Platform;
  signal?: AbortSignal;
  onTeardownPending?: (done: Promise<void>) => void;
  /** Called right after xcodebuild finishes cleanly (with no pending process teardown, before `.xcresult` parsing & log summarization) so callers can release cross-lane build locks early. */
  onXcodebuildFinished?: () => void;
  /** Optional silence-watchdog override in ms (primarily for deterministic testing). */
  stallTimeoutMs?: number;
}): Promise<AppleTestRunOutcome> {
  if (input.signal?.aborted) {
    throw abortErrorFromSignal(input.signal, "xcodebuild test was aborted.");
  }
  const cacheRoot = path.dirname(input.derivedDataPath);
  const resultsDir = path.join(cacheRoot, "test-results");
  const logsDir = path.join(cacheRoot, "test-logs");
  await Promise.all([input.derivedDataPath, resultsDir, logsDir].map((dir) => fs.promises.mkdir(dir, { recursive: true })));
  // Room for this run's bundle and log.
  await pruneCacheEntries(resultsDir, KEEP_RESULT_BUNDLES - 1);
  await pruneCacheEntries(logsDir, KEEP_LOGS - 1);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const resultBundlePath = path.join(resultsDir, `${stamp}.xcresult`);
  const logPath = path.join(logsDir, `${stamp}.log`);
  const argv = buildXcodebuildTestArgs({
    projectPath: input.projectPath,
    scheme: input.scheme,
    deviceUdid: input.device.udid,
    derivedDataPath: input.derivedDataPath,
    resultBundlePath,
    ...input.testArgs,
  });
  const timeoutMs = Math.min(
    Math.max(Number(input.testArgs.timeoutMs) || APPLE_TEST_RUN_DEFAULT_TIMEOUT_MS, 60_000),
    APPLE_TEST_RUN_MAX_TIMEOUT_MS,
  );
  const startedAt = Date.now();
  const ownGroup = (input.platform ?? process.platform) !== "win32";
  const executeAttempt = async (): Promise<{
    exitCode: number | null;
    timedOut: boolean;
    stalled: boolean;
    teardownPending: boolean;
    phase: AppleTestRunPhase;
    stallQuietMs: number;
    receivedOutput: boolean;
    output: string;
  }> => {
    if (input.signal?.aborted) {
      throw abortErrorFromSignal(input.signal, "xcodebuild test was aborted.");
    }
    let timedOut = false;
    let stalled = false;
    let teardownPending = false;
    let phase: AppleTestRunPhase = "starting";
    let receivedOutput = false;
    let lastOutputAt = Date.now();
    let stallQuietMs = 0;
    let pendingLine = "";
    const buildOnly = input.testArgs.buildOnly === true;
    const stallLimitForPhase = (currentPhase: AppleTestRunPhase): number => {
      if (typeof input.stallTimeoutMs === "number" && Number.isFinite(input.stallTimeoutMs) && input.stallTimeoutMs > 0) {
        return input.stallTimeoutMs;
      }
      return currentPhase === "starting" || currentPhase === "booting"
        ? APPLE_TEST_RUN_STARTUP_STALL_MS
        : APPLE_TEST_RUN_ACTIVE_STALL_MS;
    };
    const log = fs.createWriteStream(logPath);
    const child = input.spawnProcess("xcodebuild", argv, {
      cwd: input.projectRoot,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: ownGroup,
    });
    const teardown = createDetachedChildTeardown(child, {
      ownGroup,
      onUnconfirmedTeardown: ({ pid }) => {
        input.logger?.warn?.("apple.tests.teardown_unconfirmed", {
          scheme: input.scheme,
          deviceUdid: input.device.udid,
          pid,
        });
      },
    });
    const readOn = (): void => {
      child.stdout?.resume();
      child.stderr?.resume();
    };
    // A full disk mid-run must not become an uncaught error in the brain; the
    // run's own result still comes from xcodebuild's exit code.
    log.on("error", readOn).on("drain", readOn);
    // Avoid unhandled stream errors if pipes are destroyed during abort teardown.
    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});
    // Once xcodebuild has exited, a pause would read as "no more output" and cut the end of the log off.
    let exited = false;
    child.once("exit", () => {
      exited = true;
      readOn();
    });
    let armStallTimer = (): void => {};
    // A slow disk holds xcodebuild up instead of filling the brain's memory.
    const keep = (chunk: Buffer): void => {
      if (chunk.length > 0) {
        receivedOutput = true;
        lastOutputAt = Date.now();
        const combined = pendingLine + chunk.toString("utf8");
        const lines = combined.split(/\r?\n/);
        pendingLine = (lines.pop() ?? "").slice(-4_096);
        for (const line of lines) {
          phase = detectXcodebuildTestPhase(line, phase, buildOnly);
        }
        if (pendingLine) {
          phase = detectXcodebuildTestPhase(pendingLine, phase, buildOnly);
        }
        if (!exited) armStallTimer();
      }
      if (log.write(chunk) || log.destroyed || exited) return;
      child.stdout?.pause();
      child.stderr?.pause();
    };
    let exitCode: number | null;
    try {
      exitCode = await new Promise<number | null>((resolve, reject) => {
        let killTimer: NodeJS.Timeout | undefined;
        let stallTimer: NodeJS.Timeout | undefined;
        let aborted = false;
        const onAbort = (): void => {
          if (aborted) return;
          aborted = true;
          stopTimers();
          const pending = teardown.abort();
          input.onTeardownPending?.(pending);
          watch.endNow();
          reject(abortErrorFromSignal(input.signal, "xcodebuild test was aborted."));
        };
        const stopTimers = (): void => {
          clearTimeout(limitTimer);
          clearTimeout(stallTimer);
          clearTimeout(killTimer);
          input.signal?.removeEventListener("abort", onAbort);
        };
        const triggerStop = (isStall: boolean): void => {
          // xcodebuild itself is done: its own result counts.
          if (aborted || timedOut || watch.stopWaiting()) return;
          timedOut = true;
          if (isStall) {
            stalled = true;
            stallQuietMs = Math.max(Date.now() - lastOutputAt, stallLimitForPhase(phase));
            input.logger?.warn?.("apple.tests.stalled", {
              scheme: input.scheme,
              deviceUdid: input.device.udid,
              phase,
              quietMs: stallQuietMs,
              receivedOutput,
            });
          }
          clearTimeout(limitTimer);
          clearTimeout(stallTimer);
          teardown.signal("SIGTERM");
          killTimer = setTimeout(() => {
            teardown.signal("SIGKILL");
            killTimer = setTimeout(() => {
              // The child has not exited after SIGKILL: register bounded
              // teardown confirmation so callers hold build/test locks until
              // the process group exits.
              teardownPending = true;
              input.onTeardownPending?.(teardown.abort({ graceMs: 0 }));
              watch.endNow();
            }, KILLED_OUTPUT_WAIT_MS);
          }, STOP_GRACE_MS);
        };
        armStallTimer = (): void => {
          clearTimeout(stallTimer);
          if (aborted || timedOut || exited) return;
          const limit = stallLimitForPhase(phase);
          if (limit >= timeoutMs) return;
          stallTimer = setTimeout(() => triggerStop(true), limit);
          stallTimer.unref?.();
        };
        const watch = watchCommandEnd(child, {
          quietMs: LEFT_OUTPUT_QUIET_MS,
          maxMs: LEFT_OUTPUT_MAX_MS,
          onStdout: keep,
          onStderr: keep,
          onError: (error) => {
            stopTimers();
            if (aborted) return;
            teardown.dispose();
            reject(error);
          },
          onEnd: ({ code }) => {
            stopTimers();
            if (aborted) return;
            // What ignored the polite stop goes now. A run that ended by itself kills nothing.
            if (timedOut && !teardownPending) teardown.signal("SIGKILL");
            if (!teardownPending) teardown.dispose();
            resolve(code);
          },
        });
        const limitTimer = setTimeout(() => triggerStop(false), timeoutMs);
        armStallTimer();
        input.signal?.addEventListener("abort", onAbort, { once: true });
      });
    } finally {
      // Closed or failed, either ends the wait: a stream that errored never closes cleanly.
      if (!log.destroyed) {
        await new Promise<void>((resolve) => {
          log.once("close", () => resolve());
          log.once("error", () => resolve());
          log.end();
        });
      }
    }
    const output = await fs.promises.readFile(logPath, "utf8").catch(() => "");
    return { exitCode, timedOut, stalled, teardownPending, phase, stallQuietMs, receivedOutput, output };
  };

  let attempt = await executeAttempt();
  if (input.signal?.aborted) {
    throw abortErrorFromSignal(input.signal, "xcodebuild test was aborted.");
  }
  if (!attempt.timedOut && attempt.exitCode !== 0 && isCodesignDetritusError(attempt.output)) {
    const stripped = await stripSimulatorDerivedDataDetritus(input.derivedDataPath, {
      platform: input.platform,
      runXattr: (target) => new Promise<void>((resolve, reject) => {
        if (input.signal?.aborted) {
          reject(abortErrorFromSignal(input.signal, "xcodebuild test was aborted."));
          return;
        }
        const xattr = input.spawnProcess("xattr", ["-cr", target], { stdio: "ignore", windowsHide: true });
        let settled = false;
        const cleanup = (): void => {
          clearTimeout(timer);
          input.signal?.removeEventListener("abort", onAbort);
        };
        const onAbort = (): void => {
          if (settled) return;
          settled = true;
          cleanup();
          signalChildProcessTree(xattr, "SIGTERM");
          reject(abortErrorFromSignal(input.signal, "xcodebuild test was aborted."));
        };
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          signalChildProcessTree(xattr, "SIGTERM");
          reject(new Error("xattr timed out"));
        }, 30_000);
        input.signal?.addEventListener("abort", onAbort, { once: true });
        xattr.once("error", (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        });
        xattr.once("close", (code) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (code === 0) resolve();
          else reject(new Error(`xattr exited ${code ?? "unknown"}`));
        });
      }),
    });
    if (input.signal?.aborted) {
      throw abortErrorFromSignal(input.signal, "xcodebuild test was aborted.");
    }
    if (stripped) {
      await fs.promises.rm(resultBundlePath, { recursive: true, force: true }).catch(() => undefined);
      attempt = await executeAttempt();
    }
  }
  // xcodebuild has exited cleanly: allow callers to release cross-lane build locks
  // before `.xcresult` parsing & log summarization (never while teardown is pending).
  if (!attempt.teardownPending) {
    input.onXcodebuildFinished?.();
  }
  const { exitCode, timedOut, stalled, phase, stallQuietMs, receivedOutput, output } = attempt;
  const savedBundlePath = fs.existsSync(resultBundlePath) ? resultBundlePath : null;
  const bundle = savedBundlePath && input.testArgs.buildOnly !== true ? await readXcresultTestSummary(savedBundlePath) : null;
  const summary = summarizeXcodebuildTestLog(output, { timedOut, timeoutMs }, bundle);
  // A stopped run leaves an incomplete bundle, and a failed build leaves one with no test.
  if (savedBundlePath && !bundle && !timedOut && summary.testsExecuted) {
    input.logger?.warn("apple.tests.result_bundle_unreadable", { resultBundlePath: savedBundlePath, exitCode });
  }
  const reason = testRunFailureReason(output, {
    exitCode,
    timedOut,
    timeoutMs,
    testsExecuted: summary.testsExecuted,
    testsFailed: summary.testsFailed,
    testsCrashed: summary.testsCrashed,
    lastActiveTest: summary.lastActiveTest,
    buildOnly: input.testArgs.buildOnly === true,
    onlyTesting: input.testArgs.onlyTesting ?? [],
    stalled,
    phase,
    stallQuietMs,
    receivedOutput,
  });
  // xcodebuild's "** TEST SUCCEEDED **" and exit 0 for a run that ran no
  // test would contradict the verdict: the summary and exit code say it too.
  const verdictSummary = reason === null
    ? summary.summary
    : `${summary.summary.replace(/^\s*\*\* TEST SUCCEEDED \*\*\s*$/gmu, "").trimEnd()}\n** NOT PASSED: ${reason} **`.trim();
  const outcome: AppleTestRunOutcome & { buildOnly?: boolean } = {
    passed: reason === null,
    reason,
    exitCode: reason !== null && exitCode === 0 ? 1 : exitCode,
    xcodebuildExitCode: exitCode,
    timedOut,
    ...(input.testArgs.buildOnly === true ? { buildOnly: true } : {}),
    deviceUdid: input.device.udid,
    deviceName: input.device.name,
    scheme: input.scheme,
    projectPath: input.projectPath,
    derivedDataPath: input.derivedDataPath,
    resultBundlePath: savedBundlePath,
    logPath,
    ...summary,
    summary: verdictSummary,
    durationMs: Date.now() - startedAt,
  };
  return outcome;
}
