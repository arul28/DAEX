import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readCloudKeyToken } from "../providerLogins/providerLoginSyncShared";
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
