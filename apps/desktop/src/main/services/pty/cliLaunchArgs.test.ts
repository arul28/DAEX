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
    ["Plan names the person", "plan", "", ["approvals_reviewer=user"]],
    ["Config names the person", "config-toml", "", ["approvals_reviewer=user"]],
    ["the person's own config decides", "default", '"approvals_reviewer" = "auto_review"\n', []],
    ["a config that names the person changes nothing", "default", 'approvals_reviewer = "user"\n', ["approvals_reviewer=user"]],
    ["a line inside a long text is not the setting", "default", 'developer_instructions = """\n[note]\n"approvals_reviewer" = "auto_review"\n""""\n', ["approvals_reviewer=user"]],
    ["Auto keeps Codex's reviewer", "auto", "", ["approvals_reviewer=auto_review"]],
    ["Full access asks nobody", "full-auto", "", []],
  ] as const)("%s", (_label, permissionMode, config, expected) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ade-codex-reviewer-"));
    homes.push(home);
    fs.writeFileSync(path.join(home, "config.toml"), config);
    const { command, args, startupCommand } = buildTrackedCliLaunchCommand({ provider: "codex", permissionMode, initialPrompt: "hi" });

    const launch = withCodexPersonReviewer({ directCommand: command!, directArgs: [...args, "approvals_reviewer=x"], startupCommand }, ["codex"], { CODEX_HOME: home });

    // The spawned command, and the line a shell fallback types. The bare
    // `approvals_reviewer=x` is a prompt: it sets nothing, so the flag stays.
    for (const line of [launch.directArgs.join(" "), launch.startupCommand]) {
      expect(line.match(/approvals_reviewer=\w{4,}/g) ?? []).toEqual(expected);
    }
  });
});
