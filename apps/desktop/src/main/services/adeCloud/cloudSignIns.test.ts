import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeCloudSignIn } from "../../../shared/cloudSignIns";
import { readCloudKeyToken } from "../providerLogins/providerLoginSyncShared";
import { cloudClaudeSetupToken, setCloudClaudeFirstRun } from "./cloudClaudeSetup";
import { codexPlanHomes, createCloudCodexPlans } from "./cloudCodexPlan";
import { setProviderPlanReader } from "./providerPlanSwitch";
import { applyCloudSignIns } from "./cloudSignInBoot";
import { buildCloudSignInActions } from "./cloudSignInActions";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const CLAUDE_TOKEN = `sk-ant-oat01-${"A".repeat(40)}`;

describe("Cloud Gemini key ownership", () => {
  function fixture(own: string | null) {
    const rows = new Map<string, string>();
    if (own) rows.set("provider_api_key/antigravity-gemini", own);
    const read = (kind: string, key: string) => rows.get(`${kind}/${key}`) ?? null;
    let failMirror = false;
    const saved: string[] = [];
    const actions = buildCloudSignInActions({
      onSaved: id => saved.push(id),
      vaults: () => (key, kind = "integration") => ({
        get: async () => ({ ok: true, value: read(kind, key) }),
        set: async value => {
          if (failMirror && kind === "provider_api_key") throw new Error("store unavailable");
          rows.set(`${kind}/${key}`, value);
          return true;
        },
        remove: async () => { rows.delete(`${kind}/${key}`); return true; },
      }),
    });
    return {
      save: (key: string) => actions.cloud_sign_in_save_key({ id: "antigravity", key }),
      remove: () => actions.cloud_sign_in_remove({ id: "antigravity" }),
      current: () => readCloudKeyToken("antigravity", read),
      setFailure: (fail: boolean) => { failMirror = fail; },
      saved,
    };
  }

  it.each([null, "computer-key", "replacement-test-key"])("removes a replaced Cloud key and preserves the original computer credential (%s)", async own => {
    const store = fixture(own);
    await store.save("first-test-key");
    expect(store.current()).toBe("first-test-key");
    await store.save("replacement-test-key");
    expect(store.current()).toBe("replacement-test-key");
    await store.remove();
    expect(store.current()).toBe(own);
  });

  it("rejects an unsuccessful mirror and lets a retry replace the shadowing key", async () => {
    const store = fixture(null);
    await store.save("first-test-key");
    store.setFailure(true);
    await expect(store.save("replacement-test-key")).rejects.toThrow(/couldn't save/);
    expect(store.saved).toEqual(["antigravity"]);
    expect(store.current()).toBe("first-test-key");
    store.setFailure(false);
    await store.save("replacement-test-key");
    expect(store.current()).toBe("replacement-test-key");
  });
});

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
    expect(applyCloudSignIns({ env: { ...env, HOME: homeDir } })).toBe(result);
    expect(fs.existsSync(authFile(homeDir))).toBe(false);
  });

  it("retires native Cloud provisioning keys before launch without creating or changing a Codex login", () => {
    const homeDir = home();
    const env = { ADE_HOST_INSTANCE_ID: "cloud:box1", OPENAI_API_KEY: "old-key", CODEX_API_KEY: "old-codex", ANTHROPIC_API_KEY: "old-claude", ANTHROPIC_AUTH_TOKEN: "old-token", ANTHROPIC_BASE_URL: "https://api.anthropic.com", GEMINI_API_KEY: "old-gemini", HOME: homeDir };
    expect(applyCloudSignIns({ env })).toBe("retired");
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(env.CODEX_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    const gateway = { HOME: homeDir, ADE_HOST_INSTANCE_ID: "cloud:box1", ANTHROPIC_AUTH_TOKEN: "gateway",
      ANTHROPIC_BASE_URL: "https://anthropic.example.invalid", OPENAI_BASE_URL: "https://gateway.example.invalid", OPENAI_API_KEY: "custom" };
    applyCloudSignIns({ env: gateway });
    expect(gateway.ANTHROPIC_AUTH_TOKEN).toBe("gateway");
    expect(gateway.OPENAI_API_KEY).toBe("custom");
    expect(fs.existsSync(authFile(homeDir))).toBe(false);
    fs.mkdirSync(path.dirname(authFile(homeDir)), { recursive: true });
    const login = JSON.stringify({ auth_mode: "chatgpt" });
    fs.writeFileSync(authFile(homeDir), login);
    applyCloudSignIns({ env: { ...env, OPENAI_API_KEY: "another-test-value" } });
    expect(fs.readFileSync(authFile(homeDir), "utf8")).toBe(login);
    const personal = { OPENAI_API_KEY: "local", GEMINI_API_KEY: "other" };
    applyCloudSignIns({ env: personal });
    expect(personal).toEqual({ OPENAI_API_KEY: "local", GEMINI_API_KEY: "other" });
  });
});

it("refuses pass capture and removes legacy records without reading their values", async () => {
  let legacy: string | null = CLAUDE_TOKEN;
  const reads: string[] = [];
  const passes = new Set(["claude-pass/0123456789ab", "claude-pass/corrupt"]);
  const actions = buildCloudSignInActions({
    vaults: () => (key) => ({
      get: async () => {
        reads.push(key);
        return { ok: true, value: key === "cloud-claude-token" ? legacy : null };
      },
      set: async () => { throw new Error("unexpected write"); },
      remove: async () => { if (key === "cloud-claude-token") legacy = null; return true; },
    }),
    passVault: () => ({
      list: () => [...passes].map((key) => ({ key, deleted: false })),
      remove: (key) => passes.delete(key),
    }),
  });
  await expect(actions.cloud_sign_in_start({ id: "claude" })).rejects.toThrow(/retired/);
  await expect(actions.cloud_sign_in_code({ code: "unused" })).rejects.toThrow(/retired/);
  await expect(actions.cloud_sign_in_keep()).rejects.toThrow(/retired/);
  await expect(actions.cloud_sign_in_save_key({ id: "claude", key: CLAUDE_TOKEN })).rejects.toThrow(/Claude/);
  const status = await actions.cloud_sign_in_status();
  expect(status.saved.some((entry) => entry.id === "claude")).toBe(false);
  expect(JSON.stringify(status)).not.toContain(CLAUDE_TOKEN);
  await actions.cloud_sign_in_remove({ id: "claude" });
  expect(passes.size).toBe(0);
  expect(legacy).toBeNull();
  expect(reads).not.toContain("cloud-claude-token");
});

describe("Claude setup tokens on a Cloud computer", () => {
  let dir = "";
  const file = () => path.join(dir, ".claude.json");
  const config = () => JSON.parse(fs.readFileSync(file(), "utf8"));
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-claude-"));
    tempDirs.push(dir);
  });
  afterEach(() => {
    setProviderPlanReader(null);
    vi.unstubAllEnvs();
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
    setProviderPlanReader(async () => ({ signIns: [{ id: "claude-setup", enabled: true }] }));
    expect(await read()).toBe(token("m"));
    expect(await read("claude")).toBe(token("m"));
    expect(await read("claude-cloud-work1234")).toBe(token("w"));
    expect(await read("claude-cloud-gone1234"), "no token saved").toBeNull();
    expect(await read("claude-3"), "an account with its own login").toBeNull();
    expect(await read("claude-cloud-work1234", { ANTHROPIC_API_KEY: "key" }), "a key comes first").toBeNull();
    setProviderPlanReader(async () => ({ signIns: [{ id: "claude-setup", enabled: false }] }));
    expect(await read(), "switched off").toBeNull();
    setProviderPlanReader(async () => ({ signIns: [{ id: "claude-setup", enabled: true }] }));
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
});

describe("ChatGPT sign-ins on a Cloud computer", () => {
  const HOUR = 3_600_000;
  function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-codex-"));
    tempDirs.push(root);
    let at = 1_000_000;
    let made = 0;
    let refuse: number | null = null;
    const asked: Array<{ id: string; rejected?: string }> = [];
    const signedOut = vi.fn();
    const plans = createCloudCodexPlans({
      now: () => at,
      onSignedOut: signedOut,
      fetchToken: async (id, rejected) => {
        asked.push({ id, ...(rejected ? { rejected } : {}) });
        if (refuse) throw Object.assign(new Error("refused"), { status: refuse });
        return { accessToken: `${id}-access-${++made}`, idToken: "id", chatgptAccountId: `chatgpt-${id}`, issuedAt: at, renewAt: at + HOUR, expiresAt: at + 2 * HOUR };
      },
    });
    const home = (name: string) => {
      const dir = path.join(root, name);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    };
    const read = (dir: string) => {
      const file = path.join(dir, "auth.json");
      return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) as { tokens: { access_token: string; refresh_token: string } } : null;
    };
    return { plans, asked, signedOut, home, read, pass: (ms: number) => { at += ms; }, refuseWith: (status: number | null) => { refuse = status; } };
  }

  it("never changes or removes a Codex login made on the computer", async () => {
    const { plans, asked, home, read } = fixture();
    const own = home("own");
    fs.writeFileSync(path.join(own, "auth.json"), JSON.stringify({ tokens: { access_token: "mine", refresh_token: "my-refresh" } }));
    // A ChatGPT token must never reach another provider's endpoint.
    const routed = home("routed");
    fs.writeFileSync(path.join(routed, "config.toml"), 'model_provider = "proxy"\n[model_providers.proxy]\nbase_url = "https://proxy.example/v1"\n');
    await plans.signIn([{ id: "codex-plan", home: own, savedAt: 1 }, { id: "codex-cloud-aaaaaaaa", home: routed, savedAt: 1 }]);
    expect(read(routed)).toBeNull();
    await plans.replaceRejected(own);
    await plans.signOut([own]);
    expect(read(own)?.tokens).toEqual({ access_token: "mine", refresh_token: "my-refresh" });
    expect(asked).toEqual([]);
  });

  it("gives each account its own token, renews it, and removes it when the account is gone or switched off", async () => {
    const { plans, asked, signedOut, home, read, pass, refuseWith } = fixture();
    const [main, added] = [home("main"), home("added")];
    const homes = codexPlanHomes({
      main: { id: "codex-plan", name: "", savedAt: 1 },
      accounts: [{ id: "codex-cloud-aaaaaaaa", name: "", savedAt: 1 }],
    }, main, () => added);
    await plans.signIn(homes);
    expect(read(main)?.tokens.access_token).toBe("codex-plan-access-1");
    expect(read(added)?.tokens.access_token).toBe("codex-cloud-aaaaaaaa-access-2");
    // The part that renews the sign-in never reaches this computer.
    expect(read(main)?.tokens.refresh_token).toBe("daex-cloud-managed");
    expect(asked.map(({ id }) => id)).toEqual(["codex-plan", "codex-cloud-aaaaaaaa"]);

    expect(await plans.renewDue()).toBe(false);
    pass(HOUR + 1);
    refuseWith(503);
    // A server that can't answer leaves a token that still works.
    expect(await plans.renewDue()).toBe(false);
    expect(read(main)?.tokens.access_token).toBe("codex-plan-access-1");
    expect(plans.usable(main)).toBe(true);
    pass(61_000);
    refuseWith(null);
    expect(await plans.renewDue()).toBe(true);
    expect(read(main)?.tokens.access_token).toBe("codex-plan-access-3");

    await plans.signOut([added]);
    expect(read(added)).toBeNull();
    expect(signedOut).not.toHaveBeenCalled();
    pass(HOUR + 1);
    refuseWith(410);
    expect(await plans.renewDue()).toBe(true);
    expect(read(main)).toBeNull();
    expect(signedOut.mock.calls).toEqual([["codex-plan"]]);
  });

  it("names the token ChatGPT refused when it asks for another", async () => {
    const { plans, asked, home, read } = fixture();
    const main = home("main");
    await plans.signIn([{ id: "codex-plan", home: main, savedAt: 1 }]);
    expect(await plans.replaceRejected(main)).toBe(true);
    expect(asked[1]).toEqual({ id: "codex-plan", rejected: createHash("sha256").update("codex-plan-access-1").digest("hex") });
    expect(read(main)?.tokens.access_token).toBe("codex-plan-access-2");
  });
});
