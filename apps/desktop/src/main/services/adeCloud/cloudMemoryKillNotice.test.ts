import { describe, expect, it } from "vitest";
import { shellResultLooksKilled } from "./cloudMemoryKillNotice";

// Whether a killed shell command waits for the memory guard's report: a miss
// leaves the agent with a bare "Killed", a false match tells it a command that
// succeeded ran out of memory.
describe("shellResultLooksKilled", () => {
  it("reads a Killed line in an object result's own stderr", () => {
    const result = { stdout: "", stderr: "bash: line 1:  4242 Killed                  npx tsc -p .\n", exitCode: 137 };
    expect(shellResultLooksKilled(result, false)).toBe(true);
  });

  it("matches a failed tool call's error text", () => {
    expect(shellResultLooksKilled("Exit code 137\nKilled", true)).toBe(true);
  });

  it("never matches a command that succeeded but printed such text", () => {
    expect(shellResultLooksKilled({ stdout: "grep: exit code 137\nKilled\n", stderr: "", exitCode: 0 }, false)).toBe(false);
    expect(shellResultLooksKilled("docs say exit code 137 means Killed", false)).toBe(false);
  });
});
