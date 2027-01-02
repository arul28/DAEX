import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess, spawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import {
  isCodesignDetritusError,
  parseLastActiveTest,
  runXcodebuildTests,
  stripSimulatorDerivedDataDetritus,
  summarizeXcodebuildTestLog,
  testRunFailureReason,
} from "./appleTestRun";
import { parseXcresultTestSummary } from "./xcresultTestSummary";
import { formatAppleTests } from "../../../../../ade-cli/src/cliAppleFormat";

// `apple test` exits 1 exactly when this returns a reason: an agent reads the
// exit status to decide whether its change is verified.
describe("apple test pass/fail verdict", () => {
  const run = { exitCode: 0, timedOut: false, timeoutMs: 60_000, testsExecuted: 3, testsFailed: 0, buildOnly: false, onlyTesting: [] };

  it("fails a run where no test ran or xcodebuild refused, and names the real reason", () => {
    expect(testRunFailureReason("", run)).toBeNull();
    // `--only` that matches nothing: Xcode exits 0 with zero tests, which used to read "Tests passed".
    expect(testRunFailureReason("", { ...run, testsExecuted: 0, onlyTesting: ["NoSuch/test"] }))
      .toMatch(/^No test ran\. --only NoSuch\/test matched no test.*Target\/Class\/test/);
    const refused = "Build settings...\nxcodebuild: error: Failed to build workspace: Tests in the target “NoSuch” can't be run because “NoSuch” isn't a member of the specified test plan or scheme.\n";
    expect(testRunFailureReason(refused, { ...run, exitCode: 65, testsExecuted: null, onlyTesting: ["NoSuch/test"] }))
      .toMatch(/^Failed to build workspace: .*isn't a member of the specified test plan or scheme\.$/);
    expect(testRunFailureReason("", { ...run, exitCode: 65, testsFailed: 2 })).toBe("2 tests failed.");
    expect(testRunFailureReason("", { ...run, testsExecuted: 0, buildOnly: true })).toBeNull();
    const detritus = "CodeSign /tmp/App.app\n/tmp/App.app: resource fork, Finder information, or similar detritus not allowed\nCommand CodeSign failed with a nonzero exit code\n";
    expect(isCodesignDetritusError(detritus)).toBe(true);
    expect(testRunFailureReason(detritus, { ...run, exitCode: 65, testsExecuted: null })).toMatch(/detritus/i);
  });

  it("strips DerivedData build-product xattrs on macOS only and retries xcodebuild test once on detritus failure", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "apple-test-detritus-"));
    try {
      const derivedDataPath = path.join(root, ".ade", "cache", "ios-simulator", "DerivedData");
      const productsDir = path.join(derivedDataPath, "Build", "Products");
      fs.mkdirSync(productsDir, { recursive: true });
      const xattrTargets: string[] = [];
      expect(await stripSimulatorDerivedDataDetritus(derivedDataPath, {
        platform: "win32",
        runXattr: async (target) => { xattrTargets.push(target); },
      })).toBe(false);
      expect(xattrTargets).toEqual([]);

      const calls: Array<{ command: string; args: string[] }> = [];
      let xcodeAttempt = 0;
      const fakeSpawn = ((command: string, args: readonly string[] = []) => {
        calls.push({ command, args: [...args] });
        const child = new EventEmitter() as ChildProcess;
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        child.stdout = stdout;
        child.stderr = stderr;
        queueMicrotask(() => {
          if (command === "xcodebuild") {
            xcodeAttempt += 1;
            if (xcodeAttempt === 1) {
              stderr.end("App.app: resource fork, Finder information, or similar detritus not allowed\nCommand CodeSign failed\n");
              stdout.end();
              child.emit("close", 65);
            } else {
              stdout.end("Test Suite 'All tests' passed at 2026-12-17.\nExecuted 2 tests, with 0 failures\n** TEST SUCCEEDED **\n");
              stderr.end();
              child.emit("close", 0);
            }
          } else {
            stdout.end();
            stderr.end();
            child.emit("close", 0);
          }
        });
        return child;
      }) as unknown as typeof spawn;

      const result = await runXcodebuildTests({
        projectRoot: root,
        projectPath: "Demo.xcodeproj",
        scheme: "Demo",
        device: { udid: "SIM-1", name: "iPhone 16" },
        derivedDataPath,
        testArgs: {},
        spawnProcess: fakeSpawn,
        platform: "darwin",
      });
      expect(result.passed).toBe(true);
      expect(calls.map((c) => c.command)).toEqual(["xcodebuild", "xattr", "xcodebuild"]);
      expect(calls[1]?.args).toEqual(["-cr", fs.realpathSync(productsDir)]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("counts all completed tests across classes and tracks lastActiveTest when a run stalls before All tests finishes", () => {
    const stalledXctestLog = [
      "Test Suite 'All tests' started at 2026-12-19 10:00:00.000.",
      "Test Suite 'AuthTests' started at 2026-12-19 10:00:00.001.",
      "Test Case '-[AppTests.AuthTests testLogin]' started.",
      "Test Case '-[AppTests.AuthTests testLogin]' passed (0.012 seconds).",
      "Test Case '-[AppTests.AuthTests testLogout]' started.",
      "Test Case '-[AppTests.AuthTests testLogout]' passed (0.008 seconds).",
      "Test Suite 'AuthTests' passed at 2026-12-19 10:00:00.025.",
      "     Executed 2 tests, with 0 failures (0 unexpected) in 0.020 (0.024) seconds",
      "Test Suite 'BillingTests' started at 2026-12-19 10:00:00.030.",
      "Test Case '-[AppTests.BillingTests testPlan]' started.",
      "Test Case '-[AppTests.BillingTests testPlan]' failed (0.015 seconds).",
      "Test Case '-[AppTests.BillingTests testTrial]' started.",
      "Test Case '-[AppTests.BillingTests testTrial]' skipped (0.001 seconds).",
      "Test Case '-[AppTests.BillingTests testStoreKitPurchase]' started.",
    ].join("\n");

    const summary = summarizeXcodebuildTestLog(stalledXctestLog, { timedOut: true, timeoutMs: 30 * 60_000 });
    expect(summary.testsExecuted).toBe(4);
    expect(summary.testsFailed).toBe(1);
    expect(summary.testsSkipped).toBe(1);
    expect(summary.lastActiveTest).toBe("AppTests/BillingTests/testStoreKitPurchase");
    expect(summary.summary).toContain("Last active test (did not finish): AppTests/BillingTests/testStoreKitPurchase");

    const reason = testRunFailureReason(stalledXctestLog, {
      exitCode: null,
      timedOut: true,
      timeoutMs: 30 * 60_000,
      testsExecuted: summary.testsExecuted,
      testsFailed: summary.testsFailed,
      lastActiveTest: summary.lastActiveTest,
      buildOnly: false,
      onlyTesting: [],
    });
    expect(reason).toBe("xcodebuild timed out after 30 min while running AppTests/BillingTests/testStoreKitPurchase.");

    const formatted = formatAppleTests({
      passed: false,
      timedOut: true,
      reason,
      scheme: "App",
      deviceName: "iPhone 16",
      deviceUdid: "SIM-1",
      testsExecuted: summary.testsExecuted,
      testsFailed: summary.testsFailed,
      testsSkipped: summary.testsSkipped,
      lastActiveTest: summary.lastActiveTest,
      summary: summary.summary,
    });
    expect(formatted).toContain("4 run, 1 failed, 1 skipped");
    expect(formatted).toContain("Last active test (did not finish): AppTests/BillingTests/testStoreKitPurchase");

    // Multi-bundle interrupted run counts both the finished bundle AND completed cases from the stalled bundle.
    const multiBundleStalledLog = [
      "Test Suite 'All tests' passed at 2026-12-19 10:00:00.000.",
      "     Executed 10 tests, with 0 failures (0 unexpected) in 0.100 seconds",
      "Test Suite 'All tests' started at 2026-12-19 10:00:01.000.",
      "Test Case '-[UITests.PaywallTests testShowsOffer]' started.",
      "Test Case '-[UITests.PaywallTests testShowsOffer]' passed (0.050 seconds).",
      "Test Case '-[UITests.PaywallTests testRestore]' started.",
      "Test Case '-[UITests.PaywallTests testRestore]' failed (0.040 seconds).",
      "Test Case '-[UITests.PaywallTests testStoreKitHang]' started.",
    ].join("\n");
    const multiBundle = summarizeXcodebuildTestLog(multiBundleStalledLog, { timedOut: true, timeoutMs: 30 * 60_000 });
    expect(multiBundle.testsExecuted).toBe(12);
    expect(multiBundle.testsFailed).toBe(1);
    expect(multiBundle.lastActiveTest).toBe("UITests/PaywallTests/testStoreKitHang");

    // Swift Testing interrupted mid-test also counts completed cases and identifies the stalled test,
    // including after an earlier finished Swift Testing process.
    const stalledSwiftTestingLog = [
      "◇ Test run started.",
      '◇ Test "earlier" started.',
      '✔ Test "earlier" passed after 0.005 seconds.',
      "✔ Test run with 1 test in 1 suite passed after 0.006 seconds.",
      "◇ Test run started.",
      '◇ Test "loads products" started.',
      '✔ Test "loads products" passed after 0.010 seconds.',
      "Test case 'StoreTests/loads products' passed on 'iPhone 16' (0.010 seconds)",
      '◇ Test "restores receipt" started.',
      '✘ Test "restores receipt" failed after 0.020 seconds with 1 issue.',
      "Test case 'StoreTests/restores receipt' failed on 'iPhone 16' (0.020 seconds)",
      '◇ Test "awaits StoreKit dialog" started.',
    ].join("\n");
    const swiftSummary = summarizeXcodebuildTestLog(stalledSwiftTestingLog, { timedOut: true, timeoutMs: 10 * 60_000 });
    expect(swiftSummary.testsExecuted).toBe(3);
    expect(swiftSummary.testsFailed).toBe(1);
    expect(swiftSummary.lastActiveTest).toBe("awaits StoreKit dialog");

    // Completed runs (including `◇ Test run started.` headers) report null lastActiveTest.
    expect(parseLastActiveTest(`${stalledSwiftTestingLog}\n✔ Test "awaits StoreKit dialog" passed after 0.050 seconds.\n✔ Test run with 3 tests in 1 suite passed after 0.090 seconds.\n`)).toBeNull();
  });

  // Xcode 27.2 output, cut down. The restart line names no test, the last
  // totals count nothing, and the bundle also blames `two(x:)`, which finished,
  // recorded its place under other words, and ran again after the restart.
  it("counts every crashed test as a failure and names it, from the bundle or from the log alone", () => {
    const restart = "\nRestarting after unexpected exit, crash, or test timeout; summary will include totals from previous launches.\n";
    const failsTwo = [
      "◇ Test two(x:) started.",
      "◇ Test case passing 1 argument x → 2 to two(x:) started.",
      "✘ Test two(x:) recorded an issue with 1 argument x → 2 at GammaTests.swift:4:22: Expectation failed: x != 2",
      "✘ Test two(x:) with 3 test cases failed after 0.003 seconds with 1 issue.",
    ];
    const log = [
      "Test Suite 'All tests' started at 2026-12-20 21:05:07.792.",
      "Test Case '-[AppTests.AlphaTests testPasses]' started.",
      "Test Case '-[AppTests.AlphaTests testPasses]' passed (0.003 seconds).",
      "Test Case '-[AppTests.AlphaTests testCrashes]' started.",
      "AppTests/AlphaTests.swift:4: Fatal error: boom",
      "2026-12-20 21:05:07.801459-0500 xctest[67920:58856431] AppTests/AlphaTests.swift:4: Fatal error: boom",
      restart,
      "Test Suite 'Selected tests' passed at 2026-12-20 21:05:21.548.",
      "\t Executed 0 tests, with 0 failures (0 unexpected) in 0.000 (0.002) seconds",
      ...failsTwo,
      '◇ Test "named crash" started.',
      "AppTests/GammaTests.swift:5: Fatal error: boom 3",
      restart,
      ...failsTwo,
      "Test Suite 'Selected tests' passed at 2026-12-20 21:05:24.848.",
      "\t Executed 0 tests, with 0 failures (0 unexpected) in 0.000 (0.001) seconds",
      "✔ Test run with 0 tests in 0 suites passed after 0.002 seconds.",
      "Failing tests:",
      "\tAlphaTests.testCrashes()",
      "\t-[GammaTests two(x:)]",
      "\tGammaTests.three()",
      "\n** TEST FAILED **\n",
    ].join("\n");
    const failure = (id: string, testName: string, failureText: string, url = id) => ({
      testName, targetName: "AppTests", failureText, testIdentifierString: id, testIdentifierURL: `test://com.apple.xcode/App/AppTests/${url}`,
    });
    const bundle = parseXcresultTestSummary(JSON.stringify({
      result: "Failed", totalTestCount: 4, passedTests: 1, failedTests: 3, skippedTests: 0, expectedFailures: 0,
      testFailures: [
        failure("AlphaTests/testCrashes()", "testCrashes()", "Crash: xctest at static xctest.main()", "AlphaTests/testCrashes"),
        failure("GammaTests/three()", "named crash", "Crash: xctest at specialized static Runner"),
        failure("GammaTests/two(x:)", "two(x:)", "Crash: xctest at specialized static Runner"),
      ],
    }));
    const run = { timedOut: false, timeoutMs: 60_000 };
    const fromBundle = summarizeXcodebuildTestLog(log, run, bundle);
    const fromLog = summarizeXcodebuildTestLog(log, run);
    for (const result of [fromBundle, fromLog]) {
      expect(result).toMatchObject({ testsExecuted: 4, testsFailed: 3, testsCrashed: 2, lastActiveTest: null });
      expect(result.failures).toHaveLength(3);
      expect(result.failures).toContainEqual(expect.objectContaining({ file: "GammaTests.swift", line: 4 }));
      expect(testRunFailureReason(log, { ...run, ...result, exitCode: 65, buildOnly: false, onlyTesting: [] })).toBe("3 tests failed (2 crashed).");
      expect(formatAppleTests({ passed: false, ...result })).toContain("4 run, 3 failed (2 crashed), 0 skipped");
    }
    expect(fromBundle.crashedTests).toEqual(["AppTests/AlphaTests/testCrashes", "AppTests/GammaTests/three()"]);
    expect(fromLog.crashedTests).toEqual(["AppTests/AlphaTests/testCrashes", "named crash"]);

    // xcodebuild can repeat a framework's line under its own name: still one test.
    const repeated = `${log}\nTest case 'AlphaTests/testPasses()' passed on 'iPhone 17' (0.003 seconds)`;
    expect(summarizeXcodebuildTestLog(repeated, run).testsExecuted).toBe(4);

    // Two suites can share a test name, and Xcode can print no restart line:
    // the one that passed does not hide the other one's crash.
    const twins = ["◇ Test loads() started.", "✔ Test loads() passed after 0.001 seconds.", "◇ Test loads() started.", "AppTests/B.swift:3: Fatal error: boom"].join("\n");
    const twinBundle = parseXcresultTestSummary(JSON.stringify({
      result: "Failed", totalTestCount: 2, failedTests: 1, skippedTests: 0,
      testFailures: [failure("B/loads()", "loads()", "Crash: xctest at boom")],
    }));
    expect(summarizeXcodebuildTestLog(twins, run, twinBundle).crashedTests).toEqual(["AppTests/B/loads()"]);

    // Without a bundle, only what comes after the crash can say that the test finished.
    const logOnly = (...lines: string[]) => summarizeXcodebuildTestLog(lines.join("\n"), run);
    const [started, passed, , boom] = twins.split("\n") as [string, string, string, string];
    const crashedOnce = { testsExecuted: 2, testsFailed: 1, crashedTests: ["loads()"] };
    expect(logOnly(started, passed, started, boom, restart)).toMatchObject(crashedOnce);
    expect(logOnly(started, boom, restart, started, passed, "Failing tests:", "\tA.loads()")).toMatchObject(crashedOnce);
    expect(logOnly(started, boom, restart, "Test case 'A/loads()' passed on 'iPhone 17' (0.003 seconds)"))
      .toMatchObject({ testsExecuted: 1, testsFailed: 0, crashedTests: [] });
    // A test that crashed and then failed is one test with one failure.
    const retried = logOnly(
      "Test Case '-[AppTests.A testLoads]' started.", boom, restart,
      "Test Case '-[AppTests.A testLoads]' started.", "/x/A.swift:9: error: -[AppTests.A testLoads] : no product",
      "Test Case '-[AppTests.A testLoads]' failed (0.003 seconds).",
    );
    expect(retried).toMatchObject({ testsExecuted: 1, testsFailed: 1, crashedTests: ["AppTests/A/testLoads"] });
    expect(retried.failures).toEqual([expect.objectContaining({ line: 9, message: `no product\n${boom}` })]);

    // A build that failed leaves a bundle with no test in it: the log decides.
    expect(parseXcresultTestSummary(JSON.stringify({ result: "unknown", totalTestCount: 0, failedTests: 0, testFailures: [] }))).toBeNull();
  });

  it("aborts xcodebuild test immediately on AbortSignal, terminates the process group (SIGTERM -> SIGKILL), destroys pipes, and cleans up listeners", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "apple-test-abort-"));
    try {
      const derivedDataPath = path.join(root, ".ade", "cache", "ios-simulator", "DerivedData");
      const preAborted = new AbortController();
      preAborted.abort("cancelled before spawn");
      const neverSpawn = vi.fn();
      await expect(runXcodebuildTests({
        projectRoot: root,
        projectPath: "Demo.xcodeproj",
        scheme: "Demo",
        device: { udid: "SIM-1", name: "iPhone 16" },
        derivedDataPath,
        testArgs: {},
        spawnProcess: neverSpawn as unknown as typeof spawn,
        platform: "darwin",
        signal: preAborted.signal,
      })).rejects.toMatchObject({ name: "AbortError", message: "cancelled before spawn" });
      expect(neverSpawn).not.toHaveBeenCalled();

      // Mid-run abort: SIGTERM to detached process group, pipe destruction, immediate rejection, and SIGKILL escalation.
      vi.useFakeTimers();
      const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true as const);
      try {
        let spawnedChild!: ChildProcess;
        const fakeSpawn = vi.fn(() => {
          const child = new EventEmitter() as ChildProcess;
          child.stdout = new PassThrough();
          child.stderr = new PassThrough();
          Object.assign(child, { pid: 424242, exitCode: null, signalCode: null });
          child.kill = vi.fn(() => true) as unknown as ChildProcess["kill"];
          spawnedChild = child;
          return child;
        }) as unknown as typeof spawn;

        const controller = new AbortController();
        const runPromise = runXcodebuildTests({
          projectRoot: root,
          projectPath: "Demo.xcodeproj",
          scheme: "Demo",
          device: { udid: "SIM-1", name: "iPhone 16" },
          derivedDataPath,
          testArgs: {},
          spawnProcess: fakeSpawn,
          platform: "darwin",
          signal: controller.signal,
        });

        await vi.waitFor(() => expect(fakeSpawn).toHaveBeenCalledTimes(1));
        controller.abort("lane disposed");

        await expect(runPromise).rejects.toMatchObject({ name: "AbortError", message: "lane disposed" });
        expect(killSpy).toHaveBeenCalledWith(-424242, "SIGTERM");
        expect(spawnedChild.stdout?.destroyed).toBe(true);
        expect(spawnedChild.stderr?.destroyed).toBe(true);

        vi.advanceTimersByTime(5_000);
        expect(killSpy).toHaveBeenCalledWith(-424242, "SIGKILL");
      } finally {
        killSpy.mockRestore();
        vi.useRealTimers();
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("prefers file:line compiler diagnostics over Swift error: argument labels and formats buildOnly cleanly", () => {
    const logWithSwiftLabel = [
      "    handle(error: err)",
      "/Users/dev/App/ViewModel.swift:42:15: error: cannot find 'missingSymbol' in scope",
    ].join("\n");
    expect(testRunFailureReason(logWithSwiftLabel, {
      exitCode: 65,
      timedOut: false,
      timeoutMs: 60_000,
      testsExecuted: null,
      testsFailed: null,
      buildOnly: false,
      onlyTesting: [],
    })).toBe("/Users/dev/App/ViewModel.swift:42:15: error: cannot find 'missingSymbol' in scope");

    const buildOnlyFormatted = formatAppleTests({
      passed: true,
      buildOnly: true,
      testsExecuted: null,
      scheme: "App",
      deviceName: "iPhone 17 Pro",
      deviceUdid: "SIM-1",
    });
    expect(buildOnlyFormatted).toContain("Build for testing succeeded.");
    expect(buildOnlyFormatted).not.toContain("No test totals in the log.");
  });

  it("triggers the output-stall watchdog with phase diagnostic when xcodebuild hangs silently", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "apple-test-stall-"));
    try {
      const derivedDataPath = path.join(root, ".ade", "cache", "ios-simulator", "DerivedData");
      const warn = vi.fn();
      const fakeSpawn = vi.fn(() => {
        const child = new EventEmitter() as ChildProcess;
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        child.stdout = stdout;
        child.stderr = stderr;
        Object.assign(child, { pid: undefined, exitCode: null, signalCode: null });
        child.kill = vi.fn(() => {
          stdout.end();
          stderr.end();
          child.emit("close", null);
          return true;
        }) as unknown as ChildProcess["kill"];
        return child;
      }) as unknown as typeof spawn;

      const onFinished = vi.fn();
      const result = await runXcodebuildTests({
        projectRoot: root,
        projectPath: "Demo.xcodeproj",
        scheme: "Demo",
        device: { udid: "SIM-1", name: "iPhone 16" },
        derivedDataPath,
        testArgs: {},
        spawnProcess: fakeSpawn,
        logger: { warn },
        platform: "darwin",
        stallTimeoutMs: 40,
        onXcodebuildFinished: onFinished,
      });

      expect(result.passed).toBe(false);
      expect(result.timedOut).toBe(true);
      expect(result.reason).toMatch(/xcodebuild stalled during starting with no output.*0% output/);
      expect(onFinished).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith("apple.tests.stalled", expect.objectContaining({
        phase: "starting",
        receivedOutput: false,
      }));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
