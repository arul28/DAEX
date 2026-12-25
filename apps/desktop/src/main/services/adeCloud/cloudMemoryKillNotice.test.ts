import { describe, expect, it } from "vitest";
import { cloudCatalogOf } from "../../../shared/adeCloud";
import { cloudOfferableSizes, cloudSizeOfWord, cloudSizeWithMoreMemory, cloudSizeWordOf, cloudTiers } from "../../../shared/cloudTiers";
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

// The size an agent is told to ask the person for: the command must name one
// the request then takes, and a standard computer's next step isn't a full one
// at several times the credits unless the line says so.
describe("cloudMemoryKillResizeHint", () => {
  it.each<[string, number, "default" | "vm"]>([
    ["a Small", 3.8, "default"],
    ["a Medium", 7.7, "default"],
    ["a standard 16 GB computer", 15.6, "default"],
    ["a standard 32 GB computer", 31.3, "default"],
    ["a full 8 GB computer", 7.8, "vm"],
    ["an X-Large", 15.7, "vm"],
    ["a full 32 GB computer", 31.3, "vm"],
  ])("%s asks for the next size there is, on today's sizes and once the server offers every one", (_label, memoryGb, type) => {
    const today = cloudCatalogOf(null);
    const offerable = new Set(cloudOfferableSizes(today).map((size) => size.shapeId as string));
    const every = { ...today, sizes: today.sizes.map((size) => ({ ...size, offered: offerable.has(size.id!) })) };
    const hint = cloudMemoryKillResizeHint(memoryGb, type);
    const asked = /--memory (\d+)/.exec(hint)?.[1] ?? null;
    for (const catalog of [today, every]) {
      const next = cloudSizeWithMoreMemory(type, memoryGb, cloudTiers(catalog));
      expect(asked && (cloudSizeOfWord(catalog, cloudSizeWordOf({ memoryGb: asked }), { type, memoryGb }).size?.id ?? null)).toBe(next?.id ?? null);
      if (next && next.type !== type) expect(hint).toContain("full computer");
      if (!next) expect(hint).toMatch(/no bigger size to ask for|doesn't offer one now/);
    }
  });
});
