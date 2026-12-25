import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  APPDROP_TRANSPARENT_NOTICE,
  buildAppDropVaultKey,
  createAppDropShareProvider,
  listZipEntries,
  scanEntitlementWarnings,
  stripMacMetadataFromZip,
  type AppDropVaultStore,
} from "./appDropShareProvider";

const tmpDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "daex-appdrop-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

/** Builds a minimal valid uncompressed (stored) ZIP buffer in pure Node. */
function makeStoredZip(entries: Array<{ name: string; content: Buffer | string }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const item of entries) {
    const nameBytes = Buffer.from(item.name, "utf8");
    const data = Buffer.isBuffer(item.content) ? item.content : Buffer.from(item.content, "utf8");

    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8); // store
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    nameBytes.copy(local, 30);

    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);

    locals.push(local, data);
    centrals.push(central);
    offset += local.length + data.length;
  }

  const centralDir = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralDir, eocd]);
}

const SAMPLE_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleDisplayName</key><string>PocketApp</string>
  <key>CFBundleIdentifier</key><string>dev.daex.pocketapp</string>
  <key>CFBundleVersion</key><string>12</string>
  <key>CFBundleShortVersionString</key><string>1.2.0</string>
</dict></plist>`;

function memoryVault(): { store: AppDropVaultStore; data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    store: {
      get: (key) => data.get(key) ?? null,
      set: (key, value) => {
        data.set(key, value);
      },
    },
  };
}

describe("appDropShareProvider contract", () => {
  it("strips __MACOSX/ and ._* metadata entries while preserving valid IPA entries", () => {
    const dirtyZip = makeStoredZip([
      { name: "Payload/PocketApp.app/Info.plist", content: SAMPLE_PLIST },
      { name: "__MACOSX/Payload/PocketApp.app/._Info.plist", content: "junk" },
      { name: "Payload/PocketApp.app/._AppIcon.png", content: "appledouble" },
    ]);

    const { buffer, removed } = stripMacMetadataFromZip(dirtyZip);
    expect(removed).toEqual([
      "__MACOSX/Payload/PocketApp.app/._Info.plist",
      "Payload/PocketApp.app/._AppIcon.png",
    ]);
    const remaining = listZipEntries(buffer).map((e) => e.name);
    expect(remaining).toEqual(["Payload/PocketApp.app/Info.plist"]);
  });

  it("uploads in chunks when IPA exceeds singlePutMaxBytes, saves manageKey in vault, and updates the same link on re-share", async () => {
    const dir = await makeTempDir();
    const ipaPath = path.join(dir, "App.ipa");
    // Build an IPA > 2.5 KiB with macOS junk so chunking (chunkBytes = 1024) + stripping both run.
    const ipaBytes = makeStoredZip([
      { name: "Payload/PocketApp.app/Info.plist", content: SAMPLE_PLIST },
      { name: "Payload/PocketApp.app/AppBinary", content: Buffer.alloc(2400, 0x41) },
      { name: "__MACOSX/._Info.plist", content: "junk" },
    ]);
    await fs.promises.writeFile(ipaPath, ipaBytes);

    const { store: vault, data: vaultData } = memoryVault();
    const calls: Array<{ method: string; url: string; auth: string | null; bodyBytes?: number }> = [];
    let uploadedChunks: Buffer[] = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const auth = headers.get("authorization");
      const bodyBuf = init?.body instanceof Uint8Array ? Buffer.from(init.body) : undefined;
      calls.push({ method, url, auth, bodyBytes: bodyBuf?.length });

      if (method === "POST" && url === "https://appdrop.test/api/drops") {
        const parsed = JSON.parse(String(init?.body)) as { label?: string; bundleId?: string };
        expect(parsed.label).toBe("feat/mobile-v2");
        expect(parsed.bundleId).toBe("dev.daex.pocketapp");
        return new Response(JSON.stringify({
          id: "k3m9x2p7qa",
          url: "https://appdrop.test/d/k3m9x2p7qa",
          uploadToken: "utok_create_1",
          manageKey: "mkey_secret_999",
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (method === "POST" && url === "https://appdrop.test/api/drops/k3m9x2p7qa/versions") {
        expect(auth).toBe("Bearer mkey_secret_999");
        return new Response(JSON.stringify({
          uploadToken: "utok_update_2",
          revision: 2,
          url: "https://appdrop.test/d/k3m9x2p7qa",
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (method === "PUT" && url.startsWith("https://appdrop.test/api/drops/k3m9x2p7qa/ipa")) {
        if (bodyBuf) uploadedChunks.push(bodyBuf);
        return new Response(JSON.stringify({ name: "PocketApp", size: ipaBytes.length, hasIcon: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "GET" && url === "https://appdrop.test/api/drops/k3m9x2p7qa/crashes") {
        expect(auth).toBe("Bearer mkey_secret_999");
        return new Response(JSON.stringify({
          crashes: [{ id: "cr1", name: "PocketApp-2026.ips", tester: "alice", date: "2026-12-11", appVersion: "1.2.0" }],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (method === "GET" && url === "https://appdrop.test/api/drops/k3m9x2p7qa/crashes/cr1") {
        expect(auth).toBe("Bearer mkey_secret_999");
        return new Response("{\"incident\":\"ok\"}", { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const provider = createAppDropShareProvider({
      origin: "https://appdrop.test",
      fetchImpl,
      vault,
      singlePutMaxBytes: 1024,
      chunkBytes: 1024,
      hardMaxBytes: 10 * 1024 * 1024,
    });

    const scopeKey = buildAppDropVaultKey(dir, "lane-1");

    // 1. First share creates drop, chunks the upload, and persists manageKey in vault.
    const first = await provider.share({ ipaPath, vaultScopeKey: scopeKey, label: "feat/mobile-v2" });
    expect(first.dropId).toBe("k3m9x2p7qa");
    expect(first.shareUrl).toBe("https://appdrop.test/d/k3m9x2p7qa");
    expect(first.updatedExisting).toBe(false);
    expect(first.strippedMacMetadataCount).toBe(1);
    expect(first.transparentNotice).toBe(APPDROP_TRANSPARENT_NOTICE);
    expect(first.iphoneSetupSteps.length).toBeGreaterThanOrEqual(3);

    const putUrls = calls.filter((c) => c.method === "PUT").map((c) => c.url);
    expect(putUrls.length).toBeGreaterThanOrEqual(3);
    expect(putUrls[0]).toContain("?part=1&parts=");
    expect(putUrls.at(-1)).toContain(`?part=${putUrls.length}&parts=${putUrls.length}&size=`);

    // Reassembled chunks must be a valid stripped ZIP with zero __MACOSX entries.
    const reassembled = Buffer.concat(uploadedChunks);
    expect(listZipEntries(reassembled).some((e) => e.name.includes("__MACOSX"))).toBe(false);

    // Vault persisted the manageKey.
    expect(vaultData.get(scopeKey)).toContain("mkey_secret_999");

    // 2. Second share reuses vault manageKey and updates the SAME link via /versions.
    uploadedChunks = [];
    const second = await provider.share({ ipaPath, vaultScopeKey: scopeKey, label: "feat/mobile-v2" });
    expect(second.updatedExisting).toBe(true);
    expect(second.revision).toBe(2);
    expect(second.shareUrl).toBe(first.shareUrl);
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/api/drops/k3m9x2p7qa/versions"))).toBe(true);

    // 3. Crash reports fetch reads manageKey from vault and writes safe ID-based .ips file cleanly,
    // and repeating the download into the same directory succeeds idempotently (no EEXIST).
    const crashOut = path.join(dir, "crashes");
    const crashRes = await provider.fetchCrashLogs!({ vaultScopeKey: scopeKey, outDir: crashOut });
    const expectedCrashPath = path.join(await fs.promises.realpath(crashOut), "crash-cr1.ips");
    expect(crashRes.crashes).toHaveLength(1);
    expect(crashRes.crashes[0]?.savedPath).toBe(expectedCrashPath);
    expect(await fs.promises.readFile(crashRes.crashes[0]!.savedPath!, "utf8")).toContain("incident");
    const crashResRepeat = await provider.fetchCrashLogs!({ vaultScopeKey: scopeKey, outDir: crashOut });
    expect(crashResRepeat.crashes[0]?.savedPath).toBe(expectedCrashPath);
  });

  it("refuses IPAs exceeding the hard 500 MB guard BEFORE making any network call", async () => {
    const dir = await makeTempDir();
    const ipaPath = path.join(dir, "Huge.ipa");
    await fs.promises.writeFile(ipaPath, Buffer.alloc(2048));

    let fetched = false;
    const provider = createAppDropShareProvider({
      origin: "https://appdrop.test",
      hardMaxBytes: 1024,
      fetchImpl: async () => {
        fetched = true;
        return new Response("should not run", { status: 500 });
      },
    });

    await expect(provider.share({ ipaPath })).rejects.toThrow(/ipa_too_large/);
    expect(fetched).toBe(false);
  });

  it("scans entitlements and IAP dependencies for free Apple ID warnings", async () => {
    const dir = await makeTempDir();
    await fs.promises.writeFile(
      path.join(dir, "package.json"),
      JSON.stringify({ dependencies: { "expo-notifications": "^0.30.0", "react-native-purchases": "^8.0.0" } }),
    );
    await fs.promises.writeFile(
      path.join(dir, "App.entitlements"),
      "<plist><dict><key>aps-environment</key><string>development</string><key>com.apple.security.application-groups</key><array/><key>com.apple.developer.icloud-container-identifiers</key><array/><key>com.apple.developer.associated-domains</key><array/><key>com.apple.developer.applesignin</key><array/></dict></plist>",
    );

    const ipa = makeStoredZip([
      { name: "Payload/PocketApp.app/Info.plist", content: SAMPLE_PLIST },
      { name: "Payload/PocketApp.app/PlugIns/HomeWidget.appex/Info.plist", content: SAMPLE_PLIST },
    ]);

    const warnings = await scanEntitlementWarnings({ ipaBuffer: ipa, projectRoot: dir });
    const kinds = warnings.map((w) => w.kind);
    expect(kinds).toEqual(["push", "iap", "signInWithApple", "associatedDomains", "appGroups", "widgets", "icloud"]);
  });

  it("serializes concurrent shares on the same vault scope, surfaces vault write refusals, and blocks keyless explicit updates", async () => {
    const dir = await makeTempDir();
    const ipaPath = path.join(dir, "App.ipa");
    const ipaBytes = makeStoredZip([{ name: "Payload/PocketApp.app/Info.plist", content: SAMPLE_PLIST }]);
    await fs.promises.writeFile(ipaPath, ipaBytes);

    const { store: vault } = memoryVault();
    let createCount = 0;
    let versionCount = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      if (method === "POST" && url === "https://appdrop.test/api/drops") {
        createCount += 1;
        await Promise.resolve();
        return new Response(JSON.stringify({
          id: "drop123456",
          url: "https://appdrop.test/d/drop123456",
          uploadToken: "utok_1",
          manageKey: "mkey_1",
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (method === "POST" && url === "https://appdrop.test/api/drops/drop123456/versions") {
        versionCount += 1;
        return new Response(JSON.stringify({
          uploadToken: "utok_2",
          revision: 2,
          url: "https://appdrop.test/d/drop123456",
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (method === "PUT") {
        return new Response(JSON.stringify({ name: "PocketApp", size: ipaBytes.length }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const scopeKey = buildAppDropVaultKey(dir, "concurrent-lane");
    const p1 = createAppDropShareProvider({ origin: "https://appdrop.test", fetchImpl, vault });
    const p2 = createAppDropShareProvider({ origin: "https://appdrop.test", fetchImpl, vault });

    const [r1, r2] = await Promise.all([
      p1.share({ ipaPath, vaultScopeKey: scopeKey }),
      p2.share({ ipaPath, vaultScopeKey: scopeKey }),
    ]);
    expect(createCount).toBe(1);
    expect(versionCount).toBe(1);
    expect(r1.dropId).toBe("drop123456");
    expect(r2.dropId).toBe("drop123456");
    expect(r2.updatedExisting).toBe(true);

    // Explicit updateLink without a manageKey must fail closed instead of creating a brand-new drop.
    const emptyVaultProvider = createAppDropShareProvider({ origin: "https://appdrop.test", fetchImpl });
    await expect(
      emptyVaultProvider.share({ ipaPath, updateLink: "https://appdrop.test/d/other99999" }),
    ).rejects.toThrow(/missing_manage_key/);

    // Vault write refusal (`false`) surfaces vaultSaveWarning instead of silently succeeding.
    const refusingVault: AppDropVaultStore = { get: () => null, set: () => false };
    const warnProvider = createAppDropShareProvider({ origin: "https://appdrop.test", fetchImpl, vault: refusingVault });
    const warned = await warnProvider.share({ ipaPath, vaultScopeKey: buildAppDropVaultKey(dir, "refuse-lane") });
    expect(warned.vaultSaveWarning).toContain("vault refused");

    // Transient vault read failures must fail closed instead of silently creating a duplicate drop.
    const failingReadVault: AppDropVaultStore = { get: () => { throw new Error("vault locked"); }, set: () => true };
    const failReadProvider = createAppDropShareProvider({ origin: "https://appdrop.test", fetchImpl, vault: failingReadVault });
    await expect(
      failReadProvider.share({ ipaPath, vaultScopeKey: buildAppDropVaultKey(dir, "locked-lane") }),
    ).rejects.toThrow(/Could not read saved AppDrop links/);

    // Sharing two different bundle IDs (A -> B -> A) from one lane preserves BOTH manageKeys.
    const plistB = SAMPLE_PLIST.replace("dev.daex.pocket", "dev.daex.companion");
    const ipaBPath = path.join(dir, "Companion.ipa");
    const ipaBBytes = makeStoredZip([{ name: "Payload/Companion.app/Info.plist", content: plistB }]);
    await fs.promises.writeFile(ipaBPath, ipaBBytes);
    const { store: multiVault } = memoryVault();
    let seq = 0;
    const multiFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      if (method === "POST" && url === "https://appdrop.test/api/drops") {
        seq += 1;
        return new Response(JSON.stringify({
          id: `drop00000${seq}`,
          url: `https://appdrop.test/d/drop00000${seq}`,
          uploadToken: `utok_${seq}`,
          manageKey: `mkey_${seq}`,
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (method === "POST" && url.endsWith("/versions")) {
        const dropId = /\/drops\/([^/]+)\/versions$/.exec(url)?.[1] ?? "";
        return new Response(JSON.stringify({
          uploadToken: "utok_upd",
          revision: 2,
          url: `https://appdrop.test/d/${dropId}`,
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (method === "PUT") return new Response(JSON.stringify({ size: 100 }), { status: 200 });
      return new Response("not found", { status: 404 });
    };
    const multiProvider = createAppDropShareProvider({ origin: "https://appdrop.test", fetchImpl: multiFetch, vault: multiVault });
    const multiScope = buildAppDropVaultKey(dir, "multi-app-lane");
    const a1 = await multiProvider.share({ ipaPath, vaultScopeKey: multiScope });
    const b1 = await multiProvider.share({ ipaPath: ipaBPath, vaultScopeKey: multiScope });
    const a2 = await multiProvider.share({ ipaPath, vaultScopeKey: multiScope });
    expect(a1.dropId).toBe("drop000001");
    expect(b1.dropId).toBe("drop000002");
    expect(a2.dropId).toBe("drop000001");
    expect(a2.updatedExisting).toBe(true);
  });

  it("rejects overlapping zip entry data ranges before reconstructing the sanitized archive", () => {
    // Build a 3-entry zip (2 kept + 1 __MACOSX) and alias entry 2's localOffset to entry 1's.
    const zip = makeStoredZip([
      { name: "Payload/PocketApp.app/Info.plist", content: SAMPLE_PLIST },
      { name: "Payload/PocketApp.app/Data.bin", content: "ABCDEFGH" },
      { name: "__MACOSX/._Info.plist", content: "junk" },
    ]);
    const entries = listZipEntries(zip);
    // Point second entry's localOffset in central directory at first entry's localOffset (overlap!).
    zip.writeUInt32LE(entries[0]!.localOffset, entries[1]!.centralOffset + 42);
    expect(() => stripMacMetadataFromZip(zip)).toThrow(/overlapping zip entries/);
  });
});

describe("appDropShareProvider: management keys, dry run and revoke", () => {
  it("never returns the manage key, keeps it on this computer when the account vault refuses, dry-runs offline, and revokes", async () => {
    const dir = await makeTempDir();
    const ipaPath = path.join(dir, "App.ipa");
    await fs.promises.writeFile(ipaPath, makeStoredZip([{ name: "Payload/PocketApp.app/Info.plist", content: SAMPLE_PLIST }]));
    const calls: Array<{ method: string; url: string }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      calls.push({ method, url });
      if (method === "POST" && url.endsWith("/api/drops")) {
        return new Response(JSON.stringify({ id: "drop777777", url: "https://appdrop.test/d/drop777777", uploadToken: "utok", manageKey: "mkey_fixture_777" }), { status: 200 });
      }
      if (method === "PUT") return new Response(JSON.stringify({ name: "PocketApp" }), { status: 200 });
      if (method === "DELETE") return new Response(null, { status: 204 });
      return new Response("not found", { status: 404 });
    };
    const refusing: AppDropVaultStore = { get: () => null, set: () => false };
    const { store: deviceVault, data: deviceData } = memoryVault();
    const provider = createAppDropShareProvider({ origin: "https://appdrop.test", fetchImpl, vault: refusing, deviceVault });
    const scopeKey = buildAppDropVaultKey(dir, "lane-a");

    const dry = await provider.dryRun!({ ipaPath, vaultScopeKey: scopeKey });
    expect(calls).toEqual([]);
    expect(dry).toMatchObject({ dryRun: true, linkAction: "create", ipa: { bundleId: "dev.daex.pocketapp" } });

    const shared = await provider.share({ ipaPath, vaultScopeKey: scopeKey });
    expect(JSON.stringify(shared)).not.toContain("mkey_fixture_777");
    expect(shared).not.toHaveProperty("recoveryManageUrl");
    expect(shared.manageKeySavedIn).toBe("this-computer");
    expect([...deviceData.values()].join("")).toContain("mkey_fixture_777");

    const again = await provider.dryRun!({ ipaPath, vaultScopeKey: scopeKey });
    expect(again).toMatchObject({ linkAction: "update", existingShareUrl: "https://appdrop.test/d/drop777777" });

    calls.length = 0;
    const preview = await provider.revoke!({ vaultScopeKey: scopeKey, dryRun: true });
    expect(calls).toEqual([]);
    expect(preview.revoked[0]).toMatchObject({ dropId: "drop777777", remote: "would-delete", forgotten: false });

    const revoked = await provider.revoke!({ vaultScopeKey: scopeKey });
    expect(calls).toEqual([{ method: "DELETE", url: "https://appdrop.test/api/drops/drop777777" }]);
    expect(revoked.revoked[0]).toMatchObject({ remote: "deleted", forgotten: true });
    expect(JSON.stringify(revoked)).not.toContain("mkey_fixture_777");
    expect([...deviceData.values()].join("")).not.toContain("mkey_fixture_777");
  });
});

describe("appDropShareProvider: saved links across stores", () => {
  it("revokes a named account link across lanes without exposing device links or widening --all", async () => {
    const account = memoryVault();
    const device = memoryVault();
    const seed = (dropId: string) => JSON.stringify({ dropId, manageKey: "fixture", shareUrl: `https://appdrop.test/d/${dropId}`, bundleId: "app", updatedAt: new Date().toISOString() });
    account.data.set("other", seed("drop123456"));
    device.data.set("other", seed("drop654321"));
    const provider = createAppDropShareProvider({
      origin: "https://appdrop.test",
      vault: { ...account.store, listKeys: () => ({ keys: [...account.data.keys()], incomplete: false }) },
      deviceVault: device.store,
      fetchImpl: async () => new Response(null, { status: 204 }),
    });
    const scope = { vaultScopeKey: "here" };
    expect((await provider.revoke({ ...scope, all: true })).revoked).toEqual([]);
    expect((await provider.revoke({ ...scope, linkOrId: "drop654321" })).revoked[0]?.remote).toBe("no-key");
    account.data.set("unreadable", "{");
    await expect(provider.revoke({ ...scope, linkOrId: "drop654321" })).rejects.toMatchObject({ code: "api_error" });
    const result = await provider.revoke({ ...scope, linkOrId: "https://appdrop.test/d/drop123456" });
    expect(result.revoked[0]).toMatchObject({ remote: "deleted", forgotten: true });
    expect(account.data.get("other")).not.toContain("fixture");
    expect(device.data.get("other")).toContain("fixture");
  });

  it("merges both stores, uses this computer's store when the account vault is full, and only reports keys removed once the write is accepted", async () => {
    const dir = await makeTempDir();
    const ipaPath = path.join(dir, "App.ipa");
    await fs.promises.writeFile(ipaPath, makeStoredZip([{ name: "Payload/PocketApp.app/Info.plist", content: SAMPLE_PLIST }]));
    const scopeKey = buildAppDropVaultKey(dir, "lane-b");
    const full: Record<string, unknown> = {};
    for (let index = 0; index < 20; index += 1) {
      full[`other.app.${index}`] = { dropId: `drop0000${String(index).padStart(2, "0")}`, manageKey: `k${index}`, shareUrl: `https://appdrop.test/d/drop0000${index}`, bundleId: `other.app.${index}`, appName: "Other", revision: 1, updatedAt: new Date(1_000 + index).toISOString() };
    }
    const { store: account, data: accountData } = memoryVault();
    accountData.set(scopeKey, JSON.stringify({ version: 2, latestBundleId: "other.app.19", records: full }));
    const { store: device, data: deviceData } = memoryVault();
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      if (method === "POST" && url.endsWith("/api/drops")) {
        return new Response(JSON.stringify({ id: "drop999999", url: "https://appdrop.test/d/drop999999", uploadToken: "u", manageKey: "mkey_fixture_new" }), { status: 200 });
      }
      if (method === "PUT") return new Response("{}", { status: 200 });
      if (method === "DELETE") return new Response(null, { status: 204 });
      return new Response("nope", { status: 404 });
    };
    const provider = createAppDropShareProvider({ origin: "https://appdrop.test", fetchImpl, vault: account, deviceVault: device });
    const shared = await provider.share({ ipaPath, vaultScopeKey: scopeKey });
    expect(shared.manageKeySavedIn).toBe("this-computer");
    expect(deviceData.get(scopeKey)).toContain("mkey_fixture_new");

    // The device record is found again although the account vault has 20 others.
    expect(await provider.dryRun!({ ipaPath, vaultScopeKey: scopeKey })).toMatchObject({ linkAction: "update", existingShareUrl: "https://appdrop.test/d/drop999999" });

    // The latest across both stores is the new app, and a refused write is not reported as removed.
    const refusingDevice: AppDropVaultStore = { get: (key) => deviceData.get(key) ?? null, set: () => false };
    const refusing = createAppDropShareProvider({ origin: "https://appdrop.test", fetchImpl, vault: account, deviceVault: refusingDevice });
    // A dry run with --forget removes nothing and so reports no refused removal.
    expect((await refusing.revoke!({ vaultScopeKey: scopeKey, dryRun: true, forget: true })).note).not.toMatch(/could not remove/);
    const result = await refusing.revoke!({ vaultScopeKey: scopeKey });
    expect(result.revoked).toEqual([expect.objectContaining({ dropId: "drop999999", remote: "deleted", forgotten: false })]);
    expect(result.note).toMatch(/could not remove/);
    await expect(refusing.revoke!({ vaultScopeKey: scopeKey, linkOrId: "  " })).rejects.toThrow(/empty/);
  });
});
