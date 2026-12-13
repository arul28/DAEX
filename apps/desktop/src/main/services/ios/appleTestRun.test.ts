import { describe, expect, it } from "vitest";
import { testRunFailureReason } from "./appleTestRun";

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
  });
});
