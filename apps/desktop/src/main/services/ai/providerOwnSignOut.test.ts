import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ANTIGRAVITY_LOGIN_CARRY_RETIRED } from "../../../shared/cloudSignIns";
import { emptyAppliedState, readAppliedState, writeAppliedState } from "../providerLogins/providerLoginApply";
import { shortHash } from "../providerLogins/providerLoginPayload";
import { createProviderLoginSync } from "../providerLogins/providerLoginSync";
import { readCliLaunchSignIn } from "../pty/cliSignInGate";
import {
  antigravityCliDir, antigravityKeyringReadsQuietly, inspectAntigravityCredentials, invalidateAntigravityAuthCache,
  peekAntigravityKeyringPresent, probeAntigravityKeyringStatus,
} from "./antigravityAuth";
import { signOutOfOwnLogin } from "./providerOwnSignOut";

const { command, env } = vi.hoisted(() => ({ command: vi.fn(), env: {} as NodeJS.ProcessEnv }));
vi.mock("../shared/offThreadSpawn", async (original) => ({
  ...await original<typeof import("../shared/offThreadSpawn")>(),
  execFileAuto: command,
}));
vi.mock("../shared/hostRuntimeEnv", () => ({ userProcessEnv: () => env }));

describe("Antigravity local sign-out", () => {
  const platform = process.platform;
  let home: string;
  let dir: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-sign-out-"));
    vi.spyOn(os, "homedir").mockReturnValue(home);
    dir = antigravityCliDir();
    fs.mkdirSync(dir, { recursive: true });
    invalidateAntigravityAuthCache();
    command.mockReset();
  });
  afterEach(() => {
    Object.defineProperty(process, "platform", { value: platform });
    delete env.DBUS_SESSION_BUS_ADDRESS;
    vi.restoreAllMocks();
    invalidateAntigravityAuthCache();
    fs.rmSync(home, { recursive: true, force: true });
  });

  function cloudKeyFixture() {
    const adeDir = path.join(home, "daex");
    const brain: NodeJS.ProcessEnv = { HOME: home };
    let key: string | null = "test-cloud-gemini";
    const sync = createProviderLoginSync({
      adeDir, cloudComputer: true, homeDir: home, env: brain, platform: "darwin", staticOff: null,
      accountUserId: () => "user", cloudAccess: async () => "ready",
      machine: () => ({ machineKey: "machine", deviceId: "device", label: "here", platform: "darwin" }),
      logger: { info: vi.fn(), warn: vi.fn() },
      settings: () => ({ get: () => undefined }),
      vault: () => ({
        list: () => [], set: vi.fn(), remove: vi.fn(), health: () => ({ state: "ok" }), startPeriodicSync: () => () => {},
        get: (_, kind, id) => kind === "provider_api_key" && id === "antigravity-gemini" ? key : null,
      }),
    });
    const file = path.join(dir, "settings.json");
    const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
    command.mockResolvedValue({ exitCode: 44, stdout: "" });
    return { adeDir, brain, file, read, pass: () => sync.pass(["antigravity"]), remove: () => { key = null; } };
  }

  it("never installs a saved Cloud key over agy's own settings or into a shared environment", async () => {
    const { adeDir, brain, file, read, pass, remove } = cloudKeyFixture();
    fs.writeFileSync(file, "{broken");
    await pass();
    expect(fs.readFileSync(file, "utf8")).toBe("{broken");
    expect(brain.GEMINI_API_KEY).toBeUndefined();
    const settings = { theme: "light", auth: { other: "kept" } };
    fs.writeFileSync(file, JSON.stringify(settings));
    await pass();
    await pass();
    expect(read()).toEqual(settings);
    expect(brain.GEMINI_API_KEY).toBeUndefined();
    expect(readAppliedState(adeDir)?.applied.antigravity).toBeUndefined();
    remove();
    await pass();
    expect(read()).toEqual(settings);
    expect(brain.GEMINI_API_KEY).toBeUndefined();
  });

  it.each(["absent", "locked", "file", "unified", "keyring"])(
    "retires only the legacy Gemini selector and env even when the native login is %s", async store => {
      const { adeDir, brain, file, read, pass } = cloudKeyFixture();
      const applied = emptyAppliedState("user");
      const contentHash = shortHash("test-cloud-gemini");
      applied.applied.antigravity = {
        provider: "antigravity", source: "key:antigravity", contentHash, appliedAt: Date.now(),
        accessOnly: false, renewalSafe: true, loginHashes: [], files: [],
        antigravity: { path: file, createdAuth: false, previousType: "oauth-personal" },
      };
      applied.env.GEMINI_API_KEY = contentHash;
      brain.GEMINI_API_KEY = "test-cloud-gemini";
      writeAppliedState(adeDir, applied);
      fs.writeFileSync(file, JSON.stringify({ theme: "dark", auth: { type: "gemini-api-key", other: "kept" } }));
      const token = path.join(dir, "antigravity-oauth-token" + (store === "unified" ? "-unified" : ""));
      if (store === "keyring") command.mockResolvedValue({ exitCode: 0, stdout: "" });
      if (store === "locked") command.mockResolvedValue({ timedOut: true });
      if (store === "file" || store === "unified") fs.writeFileSync(token, "native");
      await pass();
      await pass();
      expect(read()).toEqual({ theme: "dark", auth: { type: "oauth-personal", other: "kept" } });
      expect(brain.GEMINI_API_KEY).toBeUndefined();
      expect(readAppliedState(adeDir)?.applied.antigravity).toBeUndefined();
      if (store === "file" || store === "unified") expect(fs.readFileSync(token, "utf8")).toBe("native");
    },
  );

  it.each([
    { cloudComputer: true, changed: false, enabled: true },
    { cloudComputer: false, changed: false, enabled: true },
    { cloudComputer: false, changed: true, enabled: true },
    { cloudComputer: false, changed: false, enabled: false },
    { cloudComputer: false, changed: true, enabled: false },
  ])("retires only hash-matched legacy copies (Cloud $cloudComputer, replaced $changed, enabled $enabled)", async ({ cloudComputer, changed, enabled }) => {
    const adeDir = path.join(home, "daex");
    const key = "antigravity/0123456789ab.personal";
    const token = path.join(dir, "antigravity-oauth-token");
    const legacy = JSON.stringify({ token: { refresh_token: "copied" } });
    const native = JSON.stringify({ token: { refresh_token: "native" } });
    fs.writeFileSync(token, changed ? native : legacy);
    fs.writeFileSync(token + "-unified", native);
    const applied = emptyAppliedState("user");
    applied.applied.antigravity = {
      provider: "antigravity", source: key, contentHash: "legacy", appliedAt: Date.now(),
      accessOnly: false, renewalSafe: true, loginHashes: [], files: [{ abs: token, hash: shortHash(legacy) }],
    };
    writeAppliedState(adeDir, applied);
    const remove = vi.fn(() => true);
    const set = vi.fn(() => true);
    const info = vi.fn();
    const sync = createProviderLoginSync({
      adeDir, cloudComputer, homeDir: home, env: { HOME: home }, staticOff: null,
      accountUserId: () => "user", cloudAccess: async () => "ready", signOutOfOwnLogin,
      machine: () => ({ machineKey: "machine", deviceId: "device", label: "here", platform: "linux" }),
      logger: { info, warn: vi.fn() },
      settings: () => ({ get: () => ({ v: 1, enabled, inUse: { antigravity: key } }), set }),
      vault: () => ({
        list: () => [{ scope: "all", kind: "provider_login", key, readable: false, withheld: true, updatedAt: new Date().toISOString(), refreshOwner: null }],
        get: () => null, set, remove, health: () => ({ state: "ok" }), startPeriodicSync: () => () => {},
      }),
    });
    await expect(sync.setCloud({ key, on: true })).rejects.toThrow(ANTIGRAVITY_LOGIN_CARRY_RETIRED);
    await sync.pass(["antigravity"]);
    const status = await sync.setOnComputer({ provider: "antigravity", key, on: false });
    expect(status.signIns).toEqual([]);
    expect(status.cloud.inUse.antigravity).toBeUndefined();
    expect(remove).toHaveBeenCalledWith("all", "provider_login", key);
    expect(set).not.toHaveBeenCalled();
    expect(readAppliedState(adeDir)?.applied.antigravity).toBeUndefined();
    expect(fs.existsSync(token)).toBe(changed);
    if (changed) {
      expect(fs.readFileSync(token, "utf8")).toBe(native);
      expect(info).toHaveBeenCalledWith("provider_login.retired_copy_kept", { provider: "antigravity", place: "antigravity", kept: 1 });
    }
    expect(fs.readFileSync(token + "-unified", "utf8")).toBe(native);
    expect(command).not.toHaveBeenCalled();
  });

  it("removes both headless file stores, keeping settings and other files intact", async () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    for (const file of ["settings.json", "antigravity-oauth-token", "antigravity-oauth-token-unified", "other"]) {
      fs.writeFileSync(path.join(dir, file), "{}");
    }
    expect(await probeAntigravityKeyringStatus({})).toBe("unavailable");
    expect(await signOutOfOwnLogin("antigravity")).toEqual({ next: null });
    expect(fs.readdirSync(dir).sort()).toEqual(["other", "settings.json"]);
    expect(await signOutOfOwnLogin("antigravity")).toBeNull();
    expect(command).not.toHaveBeenCalled();
  });

  it.each([
    { reason: "ServiceUnknown", exitCode: 1, stderr: "GDBus.Error:org.freedesktop.DBus.Error.ServiceUnknown: no service" },
    { reason: "NameHasNoOwner", exitCode: 1, stderr: "GDBus.Error:org.freedesktop.DBus.Error.NameHasNoOwner: no owner" },
  ])("signs out of the file store on Linux with a bus but no Secret Service ($reason)", async (reply) => {
    Object.defineProperty(process, "platform", { value: "linux" });
    env.DBUS_SESSION_BUS_ADDRESS = "fixture";
    command.mockResolvedValue(reply);
    expect(await probeAntigravityKeyringStatus(env)).toBe("unavailable");
    fs.writeFileSync(path.join(dir, "antigravity-oauth-token"), "native");
    fs.writeFileSync(path.join(dir, "antigravity-oauth-token-unified"), "native");
    expect(await signOutOfOwnLogin("antigravity")).toEqual({ next: null });
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(await readCliLaunchSignIn("antigravity", env)).toBe("signed-out");
  });

  it.each([["antigravity-unified"], ["antigravity"], ["antigravity-unified", "antigravity"]])(
    "recognizes the macOS %s login after an earlier absence and signs out of all its copies",
    async (...users) => {
      Object.defineProperty(process, "platform", { value: "darwin" });
      const entries = new Set(["another-app"]);
      command.mockImplementation(async (program: string, args: string[]) => {
        expect(program).toBe("/usr/bin/security");
        const [operation, , , , account] = args;
        expect(args).toEqual([operation, "-s", "gemini", "-a", account]);
        const found = operation === "delete-generic-password" ? entries.delete(account!) : entries.has(account!);
        return { exitCode: found ? 0 : 44, stdout: "" };
      });
      expect(await antigravityKeyringReadsQuietly({ fresh: true })).toBe(false);
      for (const user of users) entries.add(user);
      invalidateAntigravityAuthCache();
      expect(await inspectAntigravityCredentials({})).toMatchObject({ authenticated: true, effectiveMethod: "oauth-personal" });
      expect(await readCliLaunchSignIn("antigravity", env)).toBe("signed-in");
      fs.writeFileSync(path.join(dir, "antigravity-oauth-token-unified"), "mirror");
      expect(await signOutOfOwnLogin("antigravity")).toEqual({ next: null });
      expect(fs.readdirSync(dir)).toEqual([]);
      expect([...entries]).toEqual(["another-app"]);
      expect(peekAntigravityKeyringPresent()).toBeNull();
      expect(await readCliLaunchSignIn("antigravity", env)).toBe("signed-out");
    },
  );

  it("keeps a locked keyring unknown and refuses to report a successful sign-out", async () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    command.mockResolvedValue({ exitCode: 1, stdout: "" });
    expect(await inspectAntigravityCredentials({})).toMatchObject({ authUnknown: true });
    expect(await antigravityKeyringReadsQuietly({ fresh: true })).toBe(false);
    expect(await readCliLaunchSignIn("antigravity", {})).toBe("unknown");
    const sync = createProviderLoginSync({
      adeDir: path.join(home, "daex"), cloudComputer: false, staticOff: "sync_off", signOutOfOwnLogin,
      vault: () => null, settings: () => null, machine: () => null, accountUserId: () => null,
      cloudAccess: async () => "signed_out", logger: { info: vi.fn(), warn: vi.fn() },
    });
    const status = await sync.setOnComputer({ provider: "antigravity", on: false });
    expect(status.change).toMatchObject({ result: "failed", message: expect.stringMatching(/locked.*Unlock/) });
    expect(status.providers.find(row => row.provider === "antigravity")?.ownLogin).toMatchObject({ authUnknown: true, signedIn: false });
    fs.writeFileSync(path.join(dir, "antigravity-oauth-token-unified"), JSON.stringify({
      id_token_email: "person@example.test", refresh_token: "never-export",
    }));
    command.mockClear();
    const summary = await sync.status("antigravity");
    expect(command).not.toHaveBeenCalled();
    expect(summary.providers[0]?.ownLogin).toEqual({
      signedIn: true, account: "person@example.test", effectiveMethod: "oauth-personal", authUnknown: false,
    });
    expect(JSON.stringify(summary)).not.toContain("never-export");
  });

  it.each([
    { reason: "missing gdbus", exitCode: null, error: Object.assign(new Error("spawn gdbus ENOENT"), { code: "ENOENT" }) },
    { reason: "locked", exitCode: 0, stdout: "(@ao [], [objectpath '/org/freedesktop/secrets/collection/login/1'])" },
    { reason: "denied", exitCode: 1, stderr: "org.freedesktop.DBus.Error.AccessDenied" },
    { reason: "timeout", exitCode: null, timedOut: true, stderr: "org.freedesktop.DBus.Error.ServiceUnknown" },
  ])("preserves the file store when the Linux keyring is unreadable ($reason)", async (reply) => {
    Object.defineProperty(process, "platform", { value: "linux" });
    env.DBUS_SESSION_BUS_ADDRESS = "fixture";
    command.mockResolvedValue(reply);
    expect(await probeAntigravityKeyringStatus(env)).toBe("unreadable");
    expect(peekAntigravityKeyringPresent()).toBeNull();
    expect(await readCliLaunchSignIn("antigravity", env)).toBe("unknown");
    const file = path.join(dir, "antigravity-oauth-token");
    fs.writeFileSync(file, "native");
    await expect(signOutOfOwnLogin("antigravity")).rejects.toThrow(/gdbus/);
    expect(fs.readFileSync(file, "utf8")).toBe("native");
  });
});
