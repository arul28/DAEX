import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess, spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  isCodesignDetritusError,
  runXcodebuildTests,
  stripSimulatorDerivedDataDetritus,
  testRunFailureReason,
} from "./appleTestRun";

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
});
