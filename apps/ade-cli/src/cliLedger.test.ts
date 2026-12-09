import { describe, expect, it } from "vitest";
import { buildLedgerCliPlan, type LedgerPlanHelpers } from "./cliLedger";
import { firstStandalonePositional, readFlag, readValue } from "./cli";

function runPlan(argv: string[]) {
  const helpers: LedgerPlanHelpers = {
    firstStandalonePositional,
    readValue,
    readFlag,
    projectRoot: "/tmp/project",
    usageError: (message) => new Error(message),
  };
  return buildLedgerCliPlan([...argv], helpers);
}

describe("buildLedgerCliPlan", () => {
  it("parses 1-arg positional record/log, structured flags, -- literal text, -- flag values, and usage errors", () => {
    const oneArg = runPlan(["record", "daex prs create rejected --body-file"]);
    expect(oneArg.kind).toBe("execute");
    if (oneArg.kind === "execute") {
      expect(oneArg.steps[0]?.params.args).toMatchObject({
        summary: "daex prs create rejected --body-file",
      });
      expect(oneArg.steps[0]?.params.args).not.toHaveProperty("key");
      expect(oneArg.steps[0]?.params.args).not.toHaveProperty("category");
      expect(oneArg.steps[0]?.params.args).not.toHaveProperty("surface");
    }

    const logAlias = runPlan(["log", "Sidebar flickered", "--category", "app_ui", "--surface", "Work sidebar", "--severity", "annoying"]);
    expect(logAlias.kind).toBe("execute");
    if (logAlias.kind === "execute") {
      expect(logAlias.steps[0]?.params.args).toMatchObject({
        category: "app_ui",
        surface: "Work sidebar",
        severity: "annoying",
        summary: "Sidebar flickered",
      });
    }

    const withTerminator = runPlan(["record", "--category", "cli", "--", "--body-file", "flag", "failed"]);
    expect(withTerminator.kind).toBe("execute");
    if (withTerminator.kind === "execute") {
      expect(withTerminator.steps[0]?.params.args).toMatchObject({
        category: "cli",
        summary: "--body-file flag failed",
      });
    }

    // Passing literal "--" as a value to a value-carrying flag must not prematurely terminate option parsing
    const literalFlagValue = runPlan(["record", "--error", "--", "--category", "cli", "Escaped separator failed"]);
    expect(literalFlagValue.kind).toBe("execute");
    if (literalFlagValue.kind === "execute") {
      expect(literalFlagValue.steps[0]?.params.args).toMatchObject({
        commandOrError: "--",
        category: "cli",
        summary: "Escaped separator failed",
      });
    }

    expect(() => runPlan(["record"])).toThrow(/requires a summary/i);
    expect(() => runPlan(["record", "hello", "--unknown-flag"])).toThrow(/Unknown option/i);
  });
});
