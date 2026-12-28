import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyCloudSignIns } from "./cloudSignInBoot";
import { buildCloudSignInActions } from "./cloudSignInActions";
import { claudePassSignedInHere, withClaudePassEnv } from "../claudePass/claudePassLaunch";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const CLAUDE_TOKEN = `sk-ant-oat01-${"A".repeat(40)}`;

describe("applyCloudSignIns", () => {
  function home(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cloud-boot-"));
    tempDirs.push(dir);
    return dir;
  }
  const authFile = (homeDir: string) => path.join(homeDir, ".codex", "auth.json");

  it.each([
    ["not an ADE Cloud box", { OPENAI_API_KEY: "openai-test-value" }, "not_cloud"],
    ["no OpenAI key", { ADE_HOST_INSTANCE_ID: "cloud:box1" }, "no_key"],
  ] as const)("writes no Codex sign-in on %s", (_label, env, result) => {
    const homeDir = home();
    expect(applyCloudSignIns({ env: { ...env, HOME: homeDir }, homeDir })).toBe(result);
    expect(fs.existsSync(authFile(homeDir))).toBe(false);
  });

  it("writes Codex's API-key sign-in once on a box, private, and never over one already there", () => {
    const homeDir = home();
    const env = { ADE_HOST_INSTANCE_ID: "cloud:box1", OPENAI_API_KEY: " openai-test-value ", HOME: homeDir };
    expect(applyCloudSignIns({ env, homeDir })).toBe("wrote_codex_auth");
    expect(JSON.parse(fs.readFileSync(authFile(homeDir), "utf8"))).toEqual({ auth_mode: "apikey", OPENAI_API_KEY: "openai-test-value" });
    if (process.platform !== "win32") expect(fs.statSync(authFile(homeDir)).mode & 0o777).toBe(0o600);

    // A sign-in made on the machine since then is the person's, and it wins.
    fs.writeFileSync(authFile(homeDir), "{\"auth_mode\":\"chatgpt\"}\n");
    expect(applyCloudSignIns({ env: { ...env, OPENAI_API_KEY: "another-test-value" }, homeDir })).toBe("kept_existing");
    expect(fs.readFileSync(authFile(homeDir), "utf8")).toBe("{\"auth_mode\":\"chatgpt\"}\n");
  });
});

it("refuses pass capture, keeps legacy records removable and never lends a token to a launch", async () => {
  let legacy: string | null = CLAUDE_TOKEN;
  const passes = new Set(["claude-pass/0123456789ab", "claude-pass/corrupt"]);
  const actions = buildCloudSignInActions({
    vaults: () => (key) => ({
      get: async () => ({ ok: true, value: key === "cloud-claude-token" ? legacy : null }),
      set: async () => { throw new Error("unexpected write"); },
      remove: async () => { if (key === "cloud-claude-token") legacy = null; return true; },
    }),
    passVault: () => ({
      list: () => [...passes].map((key) => ({ key, deleted: false })),
      get: () => CLAUDE_TOKEN,
      remove: (key) => passes.delete(key),
    }),
    accountId: () => "user",
    localAccounts: () => [],
    usageSnapshot: async () => null,
  });
  await expect(actions.cloud_sign_in_start({ id: "claude" })).rejects.toThrow(/retired/);
  const status = await actions.cloud_sign_in_status();
  expect(status.passes?.length).toBeGreaterThan(0);
  expect(JSON.stringify(status)).not.toContain(CLAUDE_TOKEN);
  const env = { ANTHROPIC_BASE_URL: "https://example.org" };
  expect(withClaudePassEnv(env)).toBe(env);
  expect(claudePassSignedInHere()).toBe(false);
  await actions.cloud_sign_in_remove({ id: "claude" });
  expect(passes.size).toBe(0);
  expect(legacy).toBeNull();
});
