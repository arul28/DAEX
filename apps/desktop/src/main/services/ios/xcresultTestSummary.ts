import { spawnAsync } from "../shared/childProcessTree";

/**
 * The verdict of a test run from its `.xcresult` bundle.
 *
 * The bundle counts a test whose process died as a failed test. The log does
 * not: after a crash xcodebuild starts the process again, and the totals it
 * prints then cover only the last start ("Executed 0 tests, with 0 failures").
 */

const READ_TIMEOUT_MS = 60_000;
const MAX_JSON_CHARS = 32 * 1024 * 1024;

/** Xcode's words for a test that did not end by itself (`XCTHarness`). */
const DIED_RE = /^(?:Crash: |Test crashed with signal |Test exceeded execution time allowance|The test runner (?:exited|crashed)|Lost connection to (?:the )?test )/u;

export type XcresultTestSummary = {
  /** Every test, skipped ones too, as the totals in the log count them. */
  executed: number;
  failed: number;
  skipped: number;
  failures: Array<{
    /** `Target/Class/test`, the form `-only-testing` takes. */
    test: string;
    target: string;
    /** `Class/test`. */
    id: string;
    /** The name a Swift Testing test has in the log: its display name, or `name()`. */
    displayName: string;
    message: string;
    died: boolean;
  }>;
};

/** Reads `xcresulttool get test-results summary`. Null when it is not that JSON or no test is in it. */
export function parseXcresultTestSummary(json: string): XcresultTestSummary | null {
  let root: Record<string, unknown>;
  try {
    root = JSON.parse(json) as Record<string, unknown>;
  } catch {
    return null;
  }
  const count = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
  const text = (value: unknown): string => (typeof value === "string" ? value : "");
  const executed = count(root?.totalTestCount);
  const failed = count(root?.failedTests);
  if (!executed || failed === null) return null;
  const entries = Array.isArray(root.testFailures) ? root.testFailures as Array<Record<string, unknown>> : [];
  return {
    executed,
    failed,
    skipped: count(root.skippedTests) ?? 0,
    failures: entries.map((entry) => {
      const identifier = text(entry.testIdentifierString) || text(entry.testName);
      // An XCTest's URL has no parentheses; a Swift Testing function keeps
      // them, and `-only-testing` needs them there.
      const url = text(entry.testIdentifierURL);
      const id = url && !url.endsWith("()") ? identifier.replace(/\(\)$/u, "") : identifier;
      const target = text(entry.targetName);
      const message = text(entry.failureText).trim();
      return {
        test: target ? `${target}/${id}` : id,
        target,
        id,
        displayName: text(entry.testName),
        message: message || "failed",
        died: DIED_RE.test(message),
      };
    }),
  };
}

/** Best effort: null when the bundle is missing, incomplete or unreadable, and the log decides then. */
export async function readXcresultTestSummary(resultBundlePath: string): Promise<XcresultTestSummary | null> {
  const read = await spawnAsync(
    "xcrun",
    ["xcresulttool", "get", "test-results", "summary", "--path", resultBundlePath, "--compact"],
    { timeout: READ_TIMEOUT_MS, maxOutputBytes: MAX_JSON_CHARS },
  );
  return read.status === 0 ? parseXcresultTestSummary(read.stdout) : null;
}
