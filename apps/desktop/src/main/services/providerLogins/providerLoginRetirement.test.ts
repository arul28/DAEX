import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAccountVaultStore, type AccountVaultRelay } from "../../../../../ade-cli/src/services/account/accountVaultStore";
import { createTestDirectoryLink } from "../../../test/symlinks";
import { applyQwenKey, emptyAppliedState, readAppliedState, removeApplied, writeAppliedState, type AppliedEntry } from "./providerLoginApply";
import { shortHash } from "./providerLoginPayload";
import { createProviderLoginSync } from "./providerLoginSync";

const USER = "user_retire";

describe("provider login retirement cleanup", () => {
  let root: string;
  let home: string;
  let adeDir: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-login-retire-"));
    home = path.join(root, "home");
    adeDir = path.join(root, "ade");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(adeDir, { recursive: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function makeSync(opts: { cloudAccess?: () => Promise<"ready" | "unreadable">; cloudComputer?: boolean } = {}) {
    const relay = {
      getAccountVault: vi.fn(async () => ({ items: [], cursor: null, truncated: false })),
      putAccountVault: vi.fn(async (items: unknown[]) => ({ updatedAt: new Date().toISOString(), results: items.map(() => ({ status: "written" })) })),
      deleteAccountVaultItem: vi.fn(async () => true),
    };
    const vault = createAccountVaultStore({
      adeDir,
      relay: relay as unknown as AccountVaultRelay,
      getAccountUserId: () => USER,
      getDeviceId: () => "device-a",
    });
    await vault.sync();
    const settingValues = new Map<string, unknown>();
    return createProviderLoginSync({
      adeDir,
      staticOff: null,
      vault: () => vault,
      settings: () => ({
        get: (_scope: string, key: string) => settingValues.get(key),
        set: (_scope: string, key: string, value: unknown) => (settingValues.set(key, value), true),
      }),
      accountUserId: () => USER,
      machine: () => ({ machineKey: "machine-a", deviceId: "device-a", label: "test", platform: "linux" }),
      cloudAccess: opts.cloudAccess ?? (async () => "ready"),
      cloudComputer: opts.cloudComputer ?? false,
      logger: { info: () => {}, warn: () => {} },
      env: { HOME: home },
      homeDir: home,
      platform: "linux",
    });
  }

  function proxyEntry(files: Array<{ abs: string; data: string }>): AppliedEntry {
    return {
      provider: "proxy",
      source: "proxy/123456789abc.base",
      contentHash: "legacy-proxy",
      accessOnly: true,
      renewalSafe: true,
      appliedAt: Date.now(),
      loginHashes: ["legacy-proxy"],
      files: files.map((file) => ({ abs: file.abs, hash: shortHash(file.data) })),
    };
  }

  it.each(["proxy", "auth"] as const)("refuses to follow a symlinked %s directory during retired proxy cleanup", async (linkTarget) => {
    const external = path.join(root, "external-auth");
    fs.mkdirSync(external, { recursive: true });
    const data = JSON.stringify({ access_token: "ext-tok" });
    const realExternalFile = path.join(external, "acct.json");
    fs.writeFileSync(realExternalFile, data);

    if (linkTarget === "proxy") {
      const externalProxy = path.join(root, "external-proxy");
      fs.mkdirSync(path.join(externalProxy, "auth"), { recursive: true });
      fs.writeFileSync(path.join(externalProxy, "auth", "acct.json"), data);
      createTestDirectoryLink(externalProxy, path.join(adeDir, "proxy"));
    } else {
      fs.mkdirSync(path.join(adeDir, "proxy"), { recursive: true });
      createTestDirectoryLink(external, path.join(adeDir, "proxy", "auth"));
    }

    const linkedFile = path.join(adeDir, "proxy", "auth", "acct.json");
    const state = emptyAppliedState(USER);
    state.applied.proxy = proxyEntry([{ abs: linkedFile, data }]);
    writeAppliedState(adeDir, state);

    const sync = await makeSync({ cloudAccess: async () => "unreadable" });
    await sync.pass();

    // Symlink target must stay intact; only the stale tracking mark leaves.
    expect(fs.existsSync(linkedFile)).toBe(true);
    expect(fs.readFileSync(linkedFile, "utf8")).toBe(data);
    expect(readAppliedState(adeDir)?.applied.proxy).toBeUndefined();
  });

  it("cleans up only DAEX-owned Qwen settings after an interrupted key replacement", async () => {
    const ctx = { env: { HOME: home }, homeDir: home, platform: process.platform, cloudComputer: true };
    const state = emptyAppliedState(USER);
    const persist = (entry: AppliedEntry) => {
      state.applied.qwen = entry;
      writeAppliedState(adeDir, state);
      return true;
    };
    const first = applyQwenKey("key:qwen", "first", ctx, null, 1, persist);
    if (!first.ok || !first.entry.qwen) throw new Error("Missing Qwen settings");
    persist(first.entry);
    const file = first.entry.qwen.path;
    const before = fs.readFileSync(file, "utf8");
    expect(applyQwenKey("key:qwen", "next", ctx, first.entry, 2, () => false).ok).toBe(false);
    expect(fs.readFileSync(file, "utf8")).toBe(before);

    // Simulate a restart between the settings rename and the final ownership save.
    expect(applyQwenKey("key:qwen", "next", ctx, first.entry, 3, persist).ok).toBe(true);
    const after = fs.readFileSync(file, "utf8");
    expect(JSON.parse(after).env.DASHSCOPE_API_KEY).toBe("next");
    const recovered = readAppliedState(adeDir)!.applied.qwen;
    for (const settings of [after, before]) {
      fs.writeFileSync(file, settings);
      await removeApplied(recovered, home, adeDir);
      expect(JSON.parse(fs.readFileSync(file, "utf8")).env?.DASHSCOPE_API_KEY).toBeUndefined();
    }
    const local = JSON.parse(after);
    local.env.DASHSCOPE_API_KEY = "personal";
    fs.writeFileSync(file, JSON.stringify(local));
    await removeApplied(recovered, home, adeDir);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(local);
  });

  it("restricts retired proxy deletion to direct regular auth JSON files under adeDir/proxy/auth", async () => {
    const proxyAuth = path.join(adeDir, "proxy", "auth");
    fs.mkdirSync(proxyAuth, { recursive: true });
    const directData = JSON.stringify({ access_token: "direct" });
    const borrowedData = JSON.stringify({ access_token: "borrowed" });
    const outsideData = JSON.stringify({ access_token: "outside" });
    const directFile = path.join(proxyAuth, "legacy.json");
    const borrowedFile = path.join(proxyAuth, "ade-borrow-grok.json");
    const outsideFile = path.join(adeDir, "outside.json");
    fs.writeFileSync(directFile, directData);
    fs.writeFileSync(borrowedFile, borrowedData);
    fs.writeFileSync(outsideFile, outsideData);

    const result = await removeApplied(
      proxyEntry([
        { abs: directFile, data: directData },
        { abs: borrowedFile, data: borrowedData },
        { abs: outsideFile, data: outsideData },
      ]),
      home,
      adeDir,
    );

    expect(result.kept).toBe(2);
    expect(fs.existsSync(directFile)).toBe(false);
    expect(fs.existsSync(borrowedFile)).toBe(true);
    expect(fs.existsSync(outsideFile)).toBe(true);
  });

  it("cleans up pre-rename ~/.ade proxy paths and ignores non-directory proxy paths without throwing", async () => {
    const proxyAuth = path.join(adeDir, "proxy", "auth");
    fs.mkdirSync(proxyAuth, { recursive: true });
    const legacyHomeLink = path.join(root, ".ade-legacy");
    createTestDirectoryLink(adeDir, legacyHomeLink);
    const data = JSON.stringify({ access_token: "pre-rename" });
    const realFile = path.join(proxyAuth, "acct.json");
    fs.writeFileSync(realFile, data);

    const viaLegacy = path.join(legacyHomeLink, "proxy", "auth", "acct.json");
    const renamedResult = await removeApplied(proxyEntry([{ abs: viaLegacy, data }]), home, adeDir);
    expect(renamedResult.kept).toBe(0);
    expect(fs.existsSync(realFile)).toBe(false);

    // A regular file at adeDir/proxy must not throw ENOTDIR during cleanup.
    fs.rmSync(path.join(adeDir, "proxy"), { recursive: true, force: true });
    fs.writeFileSync(path.join(adeDir, "proxy"), "not-a-dir");
    const nonDirResult = await removeApplied(proxyEntry([{ abs: realFile, data }]), home, adeDir);
    expect(nonDirResult.kept).toBe(1);
    expect(fs.readFileSync(path.join(adeDir, "proxy"), "utf8")).toBe("not-a-dir");
  });

  it("removes unchanged legacy proxy files while preserving edited files on an own computer", async () => {
    const proxyAuth = path.join(adeDir, "proxy", "auth");
    fs.mkdirSync(proxyAuth, { recursive: true });
    const unchangedOriginal = JSON.stringify({ access_token: "unchanged" });
    const editedOriginal = JSON.stringify({ access_token: "edited-before" });
    const editedAfter = JSON.stringify({ access_token: "edited-by-user" });
    const unchangedFile = path.join(proxyAuth, "a.json");
    const editedFile = path.join(proxyAuth, "b.json");
    fs.writeFileSync(unchangedFile, unchangedOriginal);
    fs.writeFileSync(editedFile, editedAfter);

    const state = emptyAppliedState(USER);
    state.applied.proxy = proxyEntry([
      { abs: unchangedFile, data: unchangedOriginal },
      { abs: editedFile, data: editedOriginal },
    ]);
    writeAppliedState(adeDir, state);

    const sync = await makeSync({ cloudComputer: false });
    await sync.pass();

    expect(fs.existsSync(unchangedFile)).toBe(false);
    expect(fs.readFileSync(editedFile, "utf8")).toBe(editedAfter);
    expect(readAppliedState(adeDir)?.applied.proxy).toBeUndefined();
  });

  it("continues offline retired proxy cleanup when Codex file deletion throws", async () => {
    const codexFile = path.join(home, ".codex", "auth.json");
    const proxyAuth = path.join(adeDir, "proxy", "auth");
    fs.mkdirSync(path.dirname(codexFile), { recursive: true });
    fs.mkdirSync(proxyAuth, { recursive: true });
    const codexData = JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "codex-tok" } });
    const proxyData = JSON.stringify({ access_token: "proxy-tok" });
    const proxyFile = path.join(proxyAuth, "legacy.json");
    fs.writeFileSync(codexFile, codexData);
    fs.writeFileSync(proxyFile, proxyData);

    const state = emptyAppliedState(USER);
    state.applied.codex = {
      provider: "codex",
      source: "codex/123456789abc.base",
      contentHash: "legacy-codex",
      accessOnly: true,
      renewalSafe: true,
      appliedAt: Date.now(),
      loginHashes: ["legacy-codex"],
      files: [{ abs: codexFile, hash: shortHash(codexData) }],
    };
    state.applied.proxy = proxyEntry([{ abs: proxyFile, data: proxyData }]);
    writeAppliedState(adeDir, state);

    const realRmSync = fs.rmSync.bind(fs);
    const spy = vi.spyOn(fs, "rmSync").mockImplementation(((target: fs.PathLike, options?: fs.RmOptions) => {
      if (path.resolve(String(target)) === path.resolve(codexFile)) {
        throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
      }
      return realRmSync(target, options);
    }) as typeof fs.rmSync);

    const sync = await makeSync({ cloudAccess: async () => "unreadable" });
    await sync.pass();
    spy.mockRestore();

    // Codex mark stays for retry, while proxy cleanup still completed in the same pass.
    expect(fs.existsSync(codexFile)).toBe(true);
    expect(readAppliedState(adeDir)?.applied.codex).toBeDefined();
    expect(fs.existsSync(proxyFile)).toBe(false);
    expect(readAppliedState(adeDir)?.applied.proxy).toBeUndefined();
  });
});
