import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildTrackedCliLaunchCommand } from "../../../shared/cliLaunch";
import { withCodexPersonReviewer } from "./cliLaunchArgs";

describe("who approves in a Codex terminal", () => {
  const homes: string[] = [];
  afterEach(() => {
    for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
  });

  // Codex 0.180 gives these approvals to its AI reviewer when nobody is named.
  it.each([
    ["Default names the person", "default", "", ["approvals_reviewer=user"]],
    ["Edit names the person", "edit", "", ["approvals_reviewer=user"]],
    ["the person's own config decides", "default", 'approvals_reviewer = "auto_review"\n', []],
    ["Auto keeps Codex's reviewer", "auto", "", ["approvals_reviewer=auto_review"]],
    ["Config mode passes nothing", "config-toml", "", []],
  ] as const)("%s", (_label, permissionMode, config, expected) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ade-codex-reviewer-"));
    homes.push(home);
    fs.writeFileSync(path.join(home, "config.toml"), config);
    const { command, args, startupCommand } = buildTrackedCliLaunchCommand({ provider: "codex", permissionMode, initialPrompt: "hi" });

    const launch = withCodexPersonReviewer({ directCommand: command!, directArgs: args, startupCommand }, ["codex"], { CODEX_HOME: home });

    // The spawned command, and the line a shell fallback types.
    for (const line of [launch.directArgs.join(" "), launch.startupCommand]) {
      expect(line.match(/approvals_reviewer=\w+/g) ?? []).toEqual(expected);
    }
  });
});
