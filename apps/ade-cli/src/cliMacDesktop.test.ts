import { describe, expect, it } from "vitest";
import { buildCliPlan, parseCliArgs } from "./cli";
import { buildMacDesktopPlan } from "./cliMacDesktop";
import { localCuaCall } from "./lib/cliCua";

describe("cliMacDesktop", () => {
  it("keeps signed global screen coordinates through global and command flag parsing", () => {
    const parsed = parseCliArgs(["screen", "click", "--x", "-2513", "--y", "-400", "--text"]);
    const plan = buildCliPlan(parsed.command, parsed.options);
    expect(plan).toMatchObject({ kind: "execute", steps: [{ params: { arguments: { args: { x: -2513, y: -400 } } } }] });
  });

  it("rejects bare numeric click tokens that look like element map indexes (L-01)", () => {
    expect(localCuaCall(["screen", "click", "3"], "lane-1", "chat-1")).toBeNull();
    expect(() => buildMacDesktopPlan(["click", "3"])).toThrow(/bare numeric token '3'.*--handle.*--text "3"/);
    // Explicit --text "3" and handles are still allowed.
    const byText = buildMacDesktopPlan(["click", "--text", "3"]);
    expect(byText).toMatchObject({ kind: "execute", steps: [{ params: { arguments: { args: { text: "3" } } } }] });
    const byHandle = buildMacDesktopPlan(["click", "obs-abc:e:3"]);
    expect(byHandle).toMatchObject({ kind: "execute", steps: [{ params: { arguments: { args: { handle: "obs-abc:e:3" } } } }] });
  });

  it("parses negative positional x,y coordinate pairs without dropping them as flags (O-07)", () => {
    for (const verb of ["move", "hover"]) {
      const parsed = parseCliArgs(["screen", verb, "-120.5,+400.25", "--text"]);
      expect(buildCliPlan(parsed.command, parsed.options)).toMatchObject({
        steps: [{ params: { arguments: { args: { x: -120.5, y: 400.25 } } } }],
      });
      expect(() => buildMacDesktopPlan([verb, "1,2", "--x", "3", "--y", "4"])).toThrow();
      expect(() => buildMacDesktopPlan([verb, "-1,"])).toThrow();
    }
    const plan = buildMacDesktopPlan(["click", "-120,400"]);
    expect(plan).toMatchObject({ kind: "execute", steps: [{ params: { arguments: { args: { x: -120, y: 400 } } } }] });
  });

  it("does not misparse value flags placed before the subcommand as the subcommand name (N-03)", () => {
    const observed = buildMacDesktopPlan(["--window", "42", "observe"]);
    expect(observed).toMatchObject({ kind: "execute", label: "screen observe", steps: [{ params: { arguments: { args: { windowId: 42 } } } }] });
    for (const command of [["wait", "--gone", "Saving"], ["batch", "--steps", '[{"action":"wait","gone":"Saving"}]']]) {
      for (const scope of [["--window", "42"], ["--arg", "windowId=42"], ["--input-json", '{"windowId":42}']]) {
        const plan = buildMacDesktopPlan([...command, ...scope]);
        if (plan.kind !== "execute") throw new Error("Expected an executable wait.");
        const params = plan.steps[1].params;
        if (typeof params !== "function") throw new Error("Expected a capability check before dispatch.");
        expect(() => params({ status: {} })).toThrow(/--window/);
        expect(params({ status: { capabilities: ["wait.windowId"] } })).toMatchObject({
          arguments: { args: { windowId: 42, ...(command[0] === "wait" ? { gone: "Saving" } : { steps: [{ gone: "Saving" }] }) } },
        });
      }
    }
    expect(() => buildMacDesktopPlan(["--window", "42", "wait", "--gone", "Saving", "--arg", "windowId=43"])).toThrow();

    const dragged = buildMacDesktopPlan(["--duration-ms", "600", "--from-x", "10", "--from-y", "20", "--to-x", "100", "--to-y", "200", "drag"]);
    expect(dragged).toMatchObject({
      kind: "execute",
      label: "screen drag",
      steps: [{ params: { arguments: { args: { from: { x: 10, y: 20 }, to: { x: 100, y: 200 }, durationMs: 600 } } } }],
    });
  });

  it("parses polyline drag --path into one continuous drag payload (O-10)", () => {
    const plan = buildMacDesktopPlan(["drag", "--path", "10,20;50,60;90,20", "--duration-ms", "400"]);
    expect(plan).toMatchObject({
      kind: "execute",
      label: "screen drag",
      steps: [{
        params: {
          arguments: {
            args: {
              path: [{ x: 10, y: 20 }, { x: 50, y: 60 }, { x: 90, y: 20 }],
              durationMs: 400,
            },
          },
        },
      }],
    });
  });
});
