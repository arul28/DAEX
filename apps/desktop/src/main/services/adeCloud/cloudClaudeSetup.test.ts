import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { encodeCloudSignIn } from "../../../shared/cloudSignIns";
import { cloudClaudeSetupToken, setCloudClaudeFirstRun } from "./cloudClaudeSetup";
import { setCloudClaudeSwitchReader } from "./cloudClaudeSwitch";

let dir = "";
const file = () => path.join(dir, ".claude.json");
const config = () => JSON.parse(fs.readFileSync(file(), "utf8"));
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-claude-")); });
afterEach(() => {
  setCloudClaudeSwitchReader(null);
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

it("gives an account its own setup token and never another account's", async () => {
  const token = (letter: string) => "sk-ant-oat01-" + letter.repeat(48);
  const items: Record<string, string> = {
    "cloud-claude-setup-v1": encodeCloudSignIn(token("m"), 1),
    "cloud-claude-setup-v1.claude-cloud-work1234": encodeCloudSignIn(token("w"), 1, "Work"),
  };
  const vault = { sync: async () => "ready", get: (_scope: string, _kind: string, key: string) => items[key] ?? null };
  const read = (instanceId?: string, env: NodeJS.ProcessEnv = {}) =>
    cloudClaudeSetupToken({ HOME: dir, CLAUDE_CONFIG_DIR: dir, ...env }, null, async () => vault, { instanceId });
  vi.stubEnv("ADE_CLOUD_INSTANCE_ID", "cloudbox01");
  setCloudClaudeSwitchReader(async () => ({ signIns: [{ id: "claude-setup", enabled: true }] }));
  expect(await read()).toBe(token("m"));
  expect(await read("claude")).toBe(token("m"));
  expect(await read("claude-cloud-work1234")).toBe(token("w"));
  expect(await read("claude-cloud-gone1234"), "no token saved").toBeNull();
  expect(await read("claude-3"), "an account with its own login").toBeNull();
  expect(await read("claude-cloud-work1234", { ANTHROPIC_API_KEY: "key" }), "a key comes first").toBeNull();
  setCloudClaudeSwitchReader(async () => ({ signIns: [{ id: "claude-setup", enabled: false }] }));
  expect(await read(), "switched off").toBeNull();
  setCloudClaudeSwitchReader(async () => ({ signIns: [{ id: "claude-setup", enabled: true }] }));
  vi.stubEnv("ADE_CLOUD_INSTANCE_ID", "");
  expect(await read(), "a personal computer").toBeNull();
});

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
