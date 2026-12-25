import { describe, expect, it } from "vitest";
import { cloudCatalog } from "../../../../../account-directory/src/cloud/plans";
import { CLOUD_MEMORY_STEPS } from "../../../shared/cloudTiers";
import { cloudMemoryKillResizeHint, shellResultLooksKilled } from "./cloudMemoryKillNotice";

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

// The size an agent is told to ask the person for: the command must be one
// `cloud.tier_request` takes today, and a standard computer's next step isn't
// a full one at four times the credits unless the line says so.
describe("cloudMemoryKillResizeHint", () => {
  it.each<[string, number, "default" | "vm", string | null, boolean]>([
    ["a Small", 3.8, "default", "medium", false],
    ["a Medium, whose next step a card can't ask for yet", 7.7, "default", "xlarge", true],
    ["a standard 16 GB computer", 15.6, "default", null, false],
    ["a standard 32 GB computer", 31.3, "default", null, false],
    ["a full 8 GB computer", 7.8, "vm", "xlarge", false],
    ["an X-Large", 15.7, "vm", null, false],
  ])("%s", (_label, memoryGb, type, size, saysFullComputer) => {
    const hint = cloudMemoryKillResizeHint(memoryGb, type);
    expect(/--size (\S+)/.exec(hint)?.[1] ?? null).toBe(size);
    expect(hint.includes("is a full computer")).toBe(saysFullComputer);
    if (!size) expect(hint).toMatch(/no bigger size to ask for/);
  });

  it("steps through the sizes the server has", () => {
    for (const type of ["default", "vm"] as const) {
      const current = cloudCatalog({ pro: true, max: true }).sizes.filter((size) => size.type === type);
      for (const { size, memoryGb } of CLOUD_MEMORY_STEPS[type]) {
        expect(current.find((entry) => (entry.tier ?? entry.id) === size)?.memoryGb).toBe(memoryGb);
      }
      expect(Math.max(...CLOUD_MEMORY_STEPS[type].map((step) => step.memoryGb))).toBe(Math.max(...current.map((size) => size.memoryGb)));
    }
  });
});
