import { expect, it } from "vitest";
import { buildCliPlan, parseCliArgs } from "./cli";

it("keeps signed global screen coordinates through global and command flag parsing", () => {
  const parsed = parseCliArgs(["screen", "click", "--x", "-2513", "--y", "-400", "--text"]);
  const plan = buildCliPlan(parsed.command, parsed.options);
  expect(plan).toMatchObject({ kind: "execute", steps: [{ params: { arguments: { args: { x: -2513, y: -400 } } } }] });
});
