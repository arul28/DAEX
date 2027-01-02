import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { setCloudClaudeFirstRun } from "./cloudClaudeSetup";

let dir = "";
const file = () => path.join(dir, ".claude.json");
const config = () => JSON.parse(fs.readFileSync(file(), "utf8"));
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-claude-")); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

it("skips Claude's first-run screens for a saved token, and takes back only what it wrote", () => {
  const env = { CLAUDE_CONFIG_DIR: dir };
  fs.writeFileSync(file(), JSON.stringify({ projects: { "/repo": { history: ["hi"] } } }));
  setCloudClaudeFirstRun(env, true);
  expect(config()).toEqual({ projects: { "/repo": { history: ["hi"] } }, hasCompletedOnboarding: true });
  setCloudClaudeFirstRun(env, false);
  expect(config()).toEqual({ projects: { "/repo": { history: ["hi"] } }, hasCompletedOnboarding: false });

  // The person finished the first run on this computer: the switch going off leaves it finished.
  fs.writeFileSync(file(), JSON.stringify({ hasCompletedOnboarding: true }));
  setCloudClaudeFirstRun(env, true);
  setCloudClaudeFirstRun(env, false);
  expect(config()).toEqual({ hasCompletedOnboarding: true });

  fs.writeFileSync(file(), "{ half");
  setCloudClaudeFirstRun(env, true);
  expect(fs.readFileSync(file(), "utf8")).toBe("{ half");
});
