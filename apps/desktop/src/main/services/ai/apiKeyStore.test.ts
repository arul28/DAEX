import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spawnSyncMock = vi.hoisted(() => vi.fn());
const safeStorageState = vi.hoisted(() => ({
  available: false,
  decrypted: "{}",
  encrypted: Buffer.from("encrypted"),
}));

vi.mock("node:child_process", () => ({
  spawnSync: (...args: unknown[]) => spawnSyncMock(...args),
}));

vi.mock("electron", () => ({
  default: {
    safeStorage: {
      isEncryptionAvailable: () => safeStorageState.available,
      decryptString: () => safeStorageState.decrypted,
      encryptString: () => safeStorageState.encrypted,
    },
  },
  safeStorage: {
    isEncryptionAvailable: () => safeStorageState.available,
    decryptString: () => safeStorageState.decrypted,
    encryptString: () => safeStorageState.encrypted,
  },
}));

const originalPlatform = process.platform;
const originalEnv = { ...process.env };

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", {
    value,
    configurable: true,
  });
}

function securityArg(args: string[], flag: string): string {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] ?? "" : "";
}

function securityAccountsFor(command: string): string[] {
  return spawnSyncMock.mock.calls
    .map((call) => (call[1] as string[]).map(String))
    .filter((args) => args[0] === command)
    .map((args) => securityArg(args, "-a"));
}

function securityCommandCalls(command: string): string[][] {
  return spawnSyncMock.mock.calls
    .map((call) => (call[1] as string[]).map(String))
    .filter((args) => args[0] === command);
}

function installSecurityMock(
  keychain: Map<string, string>,
  options: { failProviderIndexWrites?: boolean } = {},
): void {
  spawnSyncMock.mockImplementation((_command: string, rawArgs: string[]) => {
    const args = rawArgs.map(String);
    const command = args[0];
    const account = securityArg(args, "-a");
    if (command === "find-generic-password") {
      if (!keychain.has(account)) {
        return {
          status: 44,
          stdout: "",
          stderr: "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.",
        };
      }
      return {
        status: 0,
        stdout: `${keychain.get(account) ?? ""}\n`,
        stderr: "",
      };
    }
    if (command === "add-generic-password") {
      if (options.failProviderIndexWrites && account === "__ade_provider_index__") {
        return { status: 1, stdout: "", stderr: "provider index write failed" };
      }
      keychain.set(account, securityArg(args, "-w"));
      return { status: 0, stdout: "", stderr: "" };
    }
    if (command === "delete-generic-password") {
      if (!keychain.has(account)) {
        return {
          status: 44,
          stdout: "",
          stderr: "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.",
        };
      }
      keychain.delete(account);
      return { status: 0, stdout: "", stderr: "" };
    }
    return { status: 1, stdout: "", stderr: `unexpected security command ${command}` };
  });
}

async function loadStoreModule() {
  vi.resetModules();
  const mod = await import("./apiKeyStore");
  mod.__setSafeStorageForTests({
    isEncryptionAvailable: () => safeStorageState.available,
    decryptString: () => safeStorageState.decrypted,
    encryptString: () => safeStorageState.encrypted,
  } as never);
  return mod;
}

class MemoryCredentialStore {
  readonly values = new Map<string, string>();

  async get(key: string) { return this.getSync(key); }
  async set(key: string, value: string) { this.setSync(key, value); }
  async delete(key: string) { this.deleteSync(key); }
  getSync(key: string) { return this.values.get(key) ?? null; }
  setSync(key: string, value: string) { this.values.set(key, value); }
  deleteSync(key: string) { this.values.delete(key); }
}

function accountStoreOptions(vault: object) {
  return { credentialStore: new MemoryCredentialStore(), getAccountVault: () => vault as never, getAccountUserId: () => "owner" };
}

function createVaultMock(syncStatus: "ready" | null = null) {
  return {
    list: vi.fn(async () => ({ ok: true, value: [] })),
    get: vi.fn(async () => ({ ok: true, value: null })),
    set: vi.fn(async () => ({ ok: true, value: null })),
    remove: vi.fn(async () => ({ ok: true, value: null })),
    sync: vi.fn(async () => ({ ok: true, value: syncStatus })),
  };
}

describe("apiKeyStore", () => {
  let tempRoot: string;
  let keychain: Map<string, string>;

  beforeEach(() => {
    spawnSyncMock.mockReset();
    safeStorageState.available = false;
    safeStorageState.decrypted = "{}";
    safeStorageState.encrypted = Buffer.from("encrypted");
    keychain = new Map();
    installSecurityMock(keychain);

    process.env = { ...originalEnv, ADE_API_KEY_STORE_FORCE_KEYCHAIN: "1" };
    delete process.env.ADE_API_KEY_STORE_DISABLE_KEYCHAIN;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.CURSOR_API_KEY;
    setPlatform("darwin");
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-api-key-store-"));
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    process.env = { ...originalEnv };
    setPlatform(originalPlatform);
    vi.resetModules();
  });

  it("stores Cursor keys in safeStorage without writing secrets to macOS Keychain argv", async () => {
    safeStorageState.available = true;
    safeStorageState.decrypted = "{}";
    const store = await loadStoreModule();
    store.initApiKeyStore(tempRoot);

    store.storeApiKey("cursor", " crsr_test_key ");

    expect(store.getApiKey("cursor")).toBe("crsr_test_key");
    expect(store.listStoredProviders()).toContain("cursor");
    expect(keychain.has("cursor")).toBe(false);
    expect(securityCommandCalls("add-generic-password")).toEqual([]);
    expect(fs.existsSync(path.join(tempRoot, ".daex", "secrets", "api-keys.v1.bin"))).toBe(true);
  });

  it("migrates legacy Keychain keys into safeStorage without writing back to Keychain", async () => {
    safeStorageState.available = true;
    safeStorageState.decrypted = "{}";
    keychain.set("__ade_provider_index__", JSON.stringify(["cursor"]));
    keychain.set("cursor", "crsr_keychain_key");
    const store = await loadStoreModule();
    store.initApiKeyStore(tempRoot);

    expect(store.getApiKey("cursor")).toBe("crsr_keychain_key");
    expect(store.listStoredProviders()).toContain("cursor");
    expect(securityCommandCalls("add-generic-password")).toEqual([]);
    expect(fs.existsSync(path.join(tempRoot, ".daex", "secrets", "api-keys.v1.bin"))).toBe(true);
  });

  it("updates safeStorage and deletes any stale legacy Keychain copy", async () => {
    safeStorageState.available = true;
    safeStorageState.decrypted = "{}";
    keychain.set("__ade_provider_index__", JSON.stringify(["cursor"]));
    keychain.set("cursor", "crsr_old_key");
    const store = await loadStoreModule();
    store.initApiKeyStore(tempRoot);

    store.storeApiKey("cursor", "crsr_new_key");

    expect(store.getApiKey("cursor")).toBe("crsr_new_key");
    expect(keychain.has("cursor")).toBe(false);
    expect(securityCommandCalls("add-generic-password")).toEqual([]);
    expect(store.getApiKeyStoreStatus().macosKeychainError).toBeNull();
  });

  it("removes a deleted legacy Keychain key from memory and the active encrypted store", async () => {
    safeStorageState.available = true;
    safeStorageState.decrypted = "{}";
    keychain.set("__ade_provider_index__", JSON.stringify(["cursor"]));
    keychain.set("cursor", "crsr_test_key");
    const store = await loadStoreModule();
    store.initApiKeyStore(tempRoot);

    expect(store.getApiKey("cursor")).toBe("crsr_test_key");

    store.deleteApiKey("cursor");

    expect(store.getApiKey("cursor")).toBeNull();
    expect(store.listStoredProviders()).not.toContain("cursor");
    expect(keychain.has("cursor")).toBe(false);
    expect(securityCommandCalls("add-generic-password")).toEqual([]);
  });

  it("keeps a decryptable legacy safeStorage blob as the active store", async () => {
    const secretsDir = path.join(tempRoot, ".ade", "secrets");
    fs.mkdirSync(secretsDir, { recursive: true });
    fs.writeFileSync(path.join(secretsDir, "api-keys.v1.bin"), Buffer.from("old-encrypted"));
    safeStorageState.available = true;
    safeStorageState.decrypted = JSON.stringify({
      cursor: "crsr_old_key",
      openai: "openai_old_key",
    });

    const store = await loadStoreModule();
    store.initApiKeyStore(tempRoot);

    expect(store.getApiKey("cursor")).toBe("crsr_old_key");
    expect(store.getApiKey("openai")).toBe("openai_old_key");
    expect(keychain.has("cursor")).toBe(false);
    expect(keychain.has("openai")).toBe(false);
    expect(securityCommandCalls("add-generic-password")).toEqual([]);
  });

  it("preserves an existing encrypted-store value over a stale Keychain migration fallback", async () => {
    keychain.set("cursor", "crsr_stale_key");
    const secretsDir = path.join(tempRoot, ".ade", "secrets");
    fs.mkdirSync(secretsDir, { recursive: true });
    fs.writeFileSync(path.join(secretsDir, "api-keys.v1.bin"), Buffer.from("old-encrypted"));
    safeStorageState.available = true;
    safeStorageState.decrypted = JSON.stringify({ cursor: "crsr_current_key" });

    const store = await loadStoreModule();
    store.initApiKeyStore(tempRoot);

    expect(store.getApiKey("cursor")).toBe("crsr_current_key");
    expect(keychain.get("cursor")).toBe("crsr_stale_key");
    expect(securityCommandCalls("add-generic-password")).toEqual([]);
  });

  it("keeps Keychain keys usable when the old encrypted blob cannot be decrypted", async () => {
    keychain.set("__ade_provider_index__", JSON.stringify(["cursor"]));
    keychain.set("cursor", "crsr_keychain_key");
    const secretsDir = path.join(tempRoot, ".ade", "secrets");
    fs.mkdirSync(secretsDir, { recursive: true });
    fs.writeFileSync(path.join(secretsDir, "api-keys.v1.bin"), Buffer.from("unreadable"));
    safeStorageState.available = false;

    const store = await loadStoreModule();
    store.initApiKeyStore(tempRoot);

    expect(store.getApiKey("cursor")).toBe("crsr_keychain_key");
    expect(store.getApiKeyStoreStatus()).toMatchObject({
      secureStorageAvailable: false,
      macosKeychainAvailable: true,
      decryptionFailed: true,
    });
  });

  describe("after the safeStorage key is lost", () => {
    const storePath = () => path.join(tempRoot, ".daex", "secrets", "api-keys.v1.bin");
    const copies = () => fs.readdirSync(path.dirname(storePath()))
      .filter((name) => name.startsWith("api-keys.v1.bin.quarantined-"))
      .sort();
    const copyAt = (iso: string) => `${storePath()}.quarantined-${iso.replace(/[:.]/g, "-")}`;
    const lostKeyStorage = (available: () => boolean) => ({
      isEncryptionAvailable: available,
      encryptString: (text: string) => Buffer.from(`new:${text}`),
      decryptString: (data: Buffer) => {
        const text = data.toString();
        if (!text.startsWith("new:")) throw new Error("Error while decrypting the ciphertext");
        return text.slice("new:".length);
      },
    });
    const openStore = async (available = true) => {
      const store = await loadStoreModule();
      store.__setSafeStorageForTests(lostKeyStorage(() => available) as never);
      store.initApiKeyStore(tempRoot);
      return store;
    };
    const firstAt = "2026-01-01T00:00:00.000Z";
    let original: Buffer;

    beforeEach(() => {
      process.env.ADE_API_KEY_STORE_DISABLE_KEYCHAIN = "1";
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(firstAt));
      fs.mkdirSync(path.dirname(storePath()), { recursive: true });
      original = Buffer.from("ciphertext sealed with the lost key");
      fs.writeFileSync(storePath(), original);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("keeps the unreadable store once, then saves keys that read back", async () => {
      // Overwriting with no copy threw away every saved key for good, even if
      // the OS key came back later.
      const store = await openStore();
      expect(store.getApiKey("openai")).toBeNull();
      expect(store.getApiKeyStoreStatus().decryptionFailed).toBe(true);

      store.storeApiKey("openai", "sk-new");
      expect(copies()).toHaveLength(1);
      expect(fs.readFileSync(copyAt(firstAt)).equals(original)).toBe(true);
      expect(fs.readFileSync(storePath()).toString()).toContain("sk-new");
      expect(store.getApiKeyStoreStatus().decryptionFailed).toBe(false);

      vi.setSystemTime(new Date("2026-01-01T00:00:01.000Z"));
      store.storeApiKey("anthropic", "sk-ant-new");
      expect(copies()).toHaveLength(1);
      expect(fs.readFileSync(copyAt(firstAt)).equals(original)).toBe(true);

      const reopened = await openStore();
      expect(reopened.getApiKey("openai")).toBe("sk-new");
      expect(reopened.getApiKey("anthropic")).toBe("sk-ant-new");
      expect(reopened.getApiKeyStoreStatus().decryptionFailed).toBe(false);
    });

    it("copies the same unreadable bytes once across failed writes, and other bytes again", async () => {
      // The write fails after the copy, twice: the same bytes get one copy.
      const store = await openStore();
      const realWrite = fs.writeFileSync;
      const spy = vi.spyOn(fs, "writeFileSync").mockImplementation((file, ...rest) => {
        if (file === storePath()) throw new Error("disk full");
        return (realWrite as (...args: unknown[]) => void)(file, ...rest);
      });
      expect(() => store.storeApiKey("openai", "sk-new")).toThrow();
      vi.setSystemTime(new Date("2026-01-01T00:00:01.000Z"));
      expect(() => store.storeApiKey("openai", "sk-new")).toThrow();
      spy.mockRestore();
      expect(copies()).toHaveLength(1);
      expect(fs.readFileSync(storePath()).equals(original)).toBe(true);

      const other = Buffer.from("a different unreadable store");
      fs.writeFileSync(storePath(), other);
      const secondAt = "2026-01-01T00:00:02.000Z";
      vi.setSystemTime(new Date(secondAt));
      const reopened = await openStore();
      reopened.storeApiKey("openai", "sk-new");
      expect(copies()).toHaveLength(2);
      expect(fs.readFileSync(copyAt(firstAt)).equals(original)).toBe(true);
      expect(fs.readFileSync(copyAt(secondAt)).equals(other)).toBe(true);
    });

    it.each([
      {
        name: "secure storage is unavailable",
        available: false,
        arrange: () => {},
        error: /secure storage is unavailable/,
        expectedCopies: 0,
      },
      {
        name: "the copy cannot be made",
        available: true,
        // A folder in the copy's place: the copy fails, so the write must too.
        arrange: () => fs.mkdirSync(copyAt(firstAt)),
        error: /could not set aside/,
        expectedCopies: 1,
      },
    ])("leaves the store untouched when $name", async ({ available, arrange, error, expectedCopies }) => {
      arrange();
      const store = await openStore(available);

      expect(() => store.storeApiKey("openai", "sk-new")).toThrow(error);

      expect(fs.readFileSync(storePath()).equals(original)).toBe(true);
      expect(copies()).toHaveLength(expectedCopies);
      expect(store.getApiKeyStoreStatus().decryptionFailed).toBe(true);
    });
  });

  it("uses the Keychain provider index instead of probing every known provider on cold load", async () => {
    keychain.set("__ade_provider_index__", JSON.stringify(["cursor"]));
    keychain.set("cursor", "crsr_keychain_key");

    const store = await loadStoreModule();
    store.initApiKeyStore(tempRoot);

    expect(store.getApiKey("cursor")).toBe("crsr_keychain_key");
    expect(store.listStoredProviders()).toEqual(["cursor"]);
    expect(securityAccountsFor("find-generic-password")).toEqual([
      "__ade_provider_index__",
      "cursor",
    ]);
  });

  it("reads an unindexed Keychain provider on demand without scanning unrelated providers", async () => {
    keychain.set("cursor", "crsr_unindexed_key");

    const store = await loadStoreModule();
    store.initApiKeyStore(tempRoot);

    expect(store.getApiKey("cursor")).toBe("crsr_unindexed_key");
    expect(store.listStoredProviders()).toEqual(["cursor"]);
    expect(securityAccountsFor("find-generic-password")).toEqual([
      "__ade_provider_index__",
      "cursor",
    ]);
    expect(securityCommandCalls("add-generic-password")).toEqual([]);
  });

  it("migrates legacy safeStorage API keys into a provided credential store once", async () => {
    delete process.env.OPENAI_API_KEY;
    const secretsDir = path.join(tempRoot, ".ade", "secrets");
    fs.mkdirSync(secretsDir, { recursive: true });
    fs.writeFileSync(path.join(secretsDir, "api-keys.v1.bin"), Buffer.from("old-encrypted"));
    safeStorageState.available = true;
    safeStorageState.decrypted = JSON.stringify({
      cursor: "crsr_old_key",
      openai: "openai_old_key",
    });
    const credentialStore = new MemoryCredentialStore();
    const store = await loadStoreModule();

    store.initApiKeyStore(tempRoot, { credentialStore });

    expect(store.getApiKey("cursor")).toBe("crsr_old_key");
    expect(store.getApiKey("openai")).toBe("openai_old_key");
    expect(credentialStore.values.get("ai.api_key.cursor.v1")).toBe("crsr_old_key");
    expect(credentialStore.values.get("ai.api_key.openai.v1")).toBe("openai_old_key");

    store.deleteApiKey("openai");
    store.initApiKeyStore(tempRoot, { credentialStore });

    expect(store.getApiKey("openai")).toBeNull();
    expect(store.listStoredProviders()).toEqual(["cursor"]);
  });

  it("migrates legacy Keychain API keys into a provided credential store", async () => {
    keychain.set("__ade_provider_index__", JSON.stringify(["cursor"]));
    keychain.set("cursor", "crsr_keychain_key");
    const credentialStore = new MemoryCredentialStore();
    const store = await loadStoreModule();

    store.initApiKeyStore(tempRoot, { credentialStore });

    expect(store.getApiKey("cursor")).toBe("crsr_keychain_key");
    expect(credentialStore.values.get("ai.api_key.cursor.v1")).toBe("crsr_keychain_key");
    expect(JSON.parse(credentialStore.values.get("ai.api_key.index.v1") ?? "[]")).toEqual(["cursor"]);

    store.deleteApiKey("cursor");
    store.initApiKeyStore(tempRoot, { credentialStore });

    expect(store.getApiKey("cursor")).toBeNull();
  });

  it("stores, lists, returns, and deletes API keys through a provided credential store", async () => {
    delete process.env.OPENAI_API_KEY;
    const credentialStore = new MemoryCredentialStore();
    const store = await loadStoreModule();
    store.initApiKeyStore(tempRoot, { credentialStore });

    store.storeApiKey(" OpenAI ", " sk-test-key ");
    store.storeApiKey("CURSOR", " crsr_test_key ");

    expect(store.getApiKey("openai")).toBe("sk-test-key");
    expect(store.getAllApiKeys()).toEqual({
      cursor: "crsr_test_key",
      openai: "sk-test-key",
    });
    expect(store.listStoredProviders().sort()).toEqual(["cursor", "openai"]);
    expect(credentialStore.values.get("ai.api_key.openai.v1")).toBe("sk-test-key");
    expect(credentialStore.values.get("ai.api_key.cursor.v1")).toBe("crsr_test_key");
    expect(JSON.parse(credentialStore.values.get("ai.api_key.index.v1") ?? "[]")).toEqual(["cursor", "openai"]);
    expect(keychain.size).toBe(0);

    store.deleteApiKey("OPENAI");

    expect(store.getApiKey("openai")).toBeNull();
    expect(store.getAllApiKeys()).toEqual({ cursor: "crsr_test_key" });
    expect(store.listStoredProviders()).toEqual(["cursor"]);
    expect(credentialStore.values.has("ai.api_key.openai.v1")).toBe(false);
    expect(JSON.parse(credentialStore.values.get("ai.api_key.index.v1") ?? "[]")).toEqual(["cursor"]);
  });

  it("synthesizes a default credential summary from the legacy provider index", async () => {
    delete process.env.OPENAI_API_KEY;
    const credentialStore = new MemoryCredentialStore();
    credentialStore.setSync("ai.api_key.index.v1", JSON.stringify(["openai"]));
    credentialStore.setSync("ai.api_key.openai.v1", "sk-legacy-key");
    const store = await loadStoreModule();
    store.initApiKeyStore(tempRoot, { credentialStore });

    expect(store.getApiCredentialKey("openai", "default")).toBe("sk-legacy-key");
    expect(store.getApiCredentialSummary("openai", "default")).toEqual(expect.objectContaining({
      provider: "openai",
      credentialId: "default",
      source: "store",
      maskedTail: "••••-key",
    }));
    expect(JSON.parse(credentialStore.values.get("ai.api_credentials.index.v1") ?? "[]")).toEqual([
      expect.objectContaining({ provider: "openai", credentialId: "default" }),
    ]);
  });

  it.each(["antigravity-gemini", "antigravity-agent-platform"])("keeps explicit %s credentials separate from default replacements", async provider => {
    const store = await loadStoreModule();
    store.initApiKeyStore(tempRoot, { credentialStore: new MemoryCredentialStore() });
    const save = (key: string, credentialId?: string) => store.storeApiCredential({ provider, label: "Test", key, credentialId });

    expect(save("own-first")).toBe("default");
    expect(save("cloud-first", "ade-cloud")).toBe("ade-cloud");
    expect(save("cloud-next", "ade-cloud")).toBe("ade-cloud");
    expect(store.getApiCredentialKey(provider)).toBe("own-first");
    expect(save("own-next")).toBe("default");
    expect(store.getApiCredentialKey(provider)).toBe("own-next");
    expect(store.getApiCredentialKey(provider, "ade-cloud")).toBe("cloud-next");
    expect(store.listApiCredentials(provider)).toHaveLength(2);
  });

  it("stores and removes a second credential without exposing its secret in metadata", async () => {
    delete process.env.OPENAI_API_KEY;
    const credentialStore = new MemoryCredentialStore();
    const store = await loadStoreModule();
    store.initApiKeyStore(tempRoot, { credentialStore });

    store.storeApiKey("openai", "sk-default-secret");
    const credentialId = store.storeApiCredential({
      provider: " OpenAI ",
      label: "Open Router",
      key: "sk-secondary-secret",
      baseUrl: "https://openrouter.ai/api/v1",
      protocol: "openai-compatible",
      models: ["openai/gpt-4o", " openai/gpt-4o "],
    });

    expect(credentialId).toMatch(/^open-router-[0-9a-f]{6}$/);
    expect(store.getApiCredentialKey("openai", credentialId)).toBe("sk-secondary-secret");
    expect(store.getApiKey("openai")).toBe("sk-default-secret");
    expect(store.listStoredProviders()).toEqual(["openai"]);
    expect(store.getAllApiKeys()).toEqual({ openai: "sk-default-secret" });
    expect(store.getApiCredentialSummary("openai", credentialId)).toEqual(expect.objectContaining({
      provider: "openai",
      credentialId,
      label: "Open Router",
      baseUrl: "https://openrouter.ai/api/v1",
      protocol: "openai-compatible",
      models: ["openai/gpt-4o"],
      source: "store",
      maskedTail: "••••cret",
    }));
    const metadata = credentialStore.values.get("ai.api_credentials.index.v1") ?? "";
    expect(metadata).toContain("openrouter.ai");
    expect(JSON.parse(credentialStore.values.get("ai.api_key.index.v1") ?? "[]")).toEqual(["openai"]);
    expect(metadata).not.toContain("sk-secondary-secret");
    expect(metadata).not.toContain("sk-default-secret");
    expect(credentialStore.values.get(`ai.api_key.openai#${credentialId}.v1`)).toBe("sk-secondary-secret");

    store.removeApiCredential("openai", credentialId);

    expect(store.getApiCredentialKey("openai", credentialId)).toBeNull();
    expect(store.getApiCredentialSummary("openai", credentialId)).toBeNull();
    expect(store.getApiKey("openai")).toBe("sk-default-secret");
    expect(credentialStore.values.has(`ai.api_key.openai#${credentialId}.v1`)).toBe(false);
  });

  it("keeps gateway credentials out of both vault writes and default-key migration", async () => {
    const store = await loadStoreModule();
    const vault = createVaultMock();
    store.initApiKeyStore(tempRoot, accountStoreOptions(vault));
    for (const provider of ["anthropic", "openai", "antigravity-gemini"]) {
      store.storeApiKey(provider, "native", { deviceOnly: true });
      const id = store.storeApiCredential({ provider, credentialId: "default", label: "Gateway",
        key: "gateway", baseUrl: "https://gateway.example", deviceOnly: false });
      expect(id).not.toBe("default");
      expect(store.getApiCredentialKey(provider, id)).toBe("gateway");
      expect(store.getAllApiKeys()[provider]).toBe("native");
    }
    expect(vault.set).not.toHaveBeenCalled();
  });

  // A key found in plain text (`local.yaml`) leaves the file only on
  // `stored` or `already_stored`, so those two must mean the provider's
  // default credential holds that very key.
  it.each([
    { label: "no default yet", setDefault: null, other: null, outcome: "stored", defaultAfter: "sk-from-file" },
    { label: "the same key as the default", setDefault: "sk-from-file", other: null, outcome: "already_stored", defaultAfter: "sk-from-file" },
    { label: "a different default", setDefault: "sk-chosen-in-settings", other: null, outcome: "conflict", defaultAfter: "sk-chosen-in-settings" },
    { label: "the same key on another credential only", setDefault: null, other: "sk-from-file", outcome: "stored", defaultAfter: "sk-from-file" },
  ])("adopts a plain-text key with $label as $outcome", async ({ setDefault, other, outcome, defaultAfter }) => {
    delete process.env.OPENAI_API_KEY;
    const credentialStore = new MemoryCredentialStore();
    const store = await loadStoreModule();
    store.initApiKeyStore(tempRoot, { credentialStore });
    if (setDefault) store.storeApiKey("openai", setDefault);
    if (other) store.storeApiCredential({ provider: "openai", label: "Work", key: other });

    expect(store.adoptPlaintextApiKey("openai", " sk-from-file ")).toBe(outcome);
    expect(store.getApiCredentialKey("openai", "default")).toBe(defaultAfter);
  });

  it("only reports a credential removal that actually removed something", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const analytics = { captureInternal: (input: unknown) => { captured.push(input as Record<string, unknown>); } };
    const credentialStore = new MemoryCredentialStore();
    const store = await loadStoreModule();
    store.initApiKeyStore(tempRoot, { credentialStore, analytics });

    // Removing what was never stored is a no-op, not a completed removal:
    // capturing it would inflate the funnel with phantom events.
    store.removeApiCredential("openai", "never-stored");
    expect(captured).toEqual([]);

    store.storeApiKey("openai", "sk-real-secret");
    store.removeApiCredential("openai");
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({
      properties: { feature: "api_credentials", action: "credential_removed", outcome: "completed" },
    });

    // The cleanup is idempotent, so a second remove must stay silent.
    store.removeApiCredential("openai");
    expect(captured).toHaveLength(1);
  });

  it("exports one canonical storage key so other packages cannot re-derive it", async () => {
    const store = await loadStoreModule();
    expect(store.credentialStorageKey("OpenAI")).toBe("openai");
    expect(store.credentialStorageKey("openai", "open-router-a1b2c3")).toBe("openai#open-router-a1b2c3");
    // Unsafe or separator-bearing ids resolve to no key at all rather than to
    // a key that would address a different credential.
    expect(store.credentialStorageKey("openai", "a#b")).toBe("");
    expect(store.credentialStorageKey("openai", "../escape")).toBe("");
    expect(store.credentialStorageKey("", "default")).toBe("");
    expect(store.API_CREDENTIALS_INDEX_KEY).toBe("ai.api_credentials.index.v1");
  });

  it("rejects credential ids that collide case-insensitively for one provider", async () => {
    delete process.env.OPENAI_API_KEY;
    const credentialStore = new MemoryCredentialStore();
    const store = await loadStoreModule();
    store.initApiKeyStore(tempRoot, { credentialStore });

    store.storeApiCredential({
      provider: "openai",
      credentialId: "Work",
      label: "Work",
      key: "sk-work",
    });

    expect(() => store.storeApiCredential({
      provider: "OPENAI",
      credentialId: "work",
      label: "Another Work",
      key: "sk-another-work",
    })).toThrow(/case-insensitive/);
    expect(store.getApiCredentialKey("openai", "Work")).toBe("sk-work");
  });


  it("attributes environment fallback only to the default credential", async () => {
    process.env.OPENAI_API_KEY = "sk-from-env";
    const credentialStore = new MemoryCredentialStore();
    const store = await loadStoreModule();
    store.initApiKeyStore(tempRoot, { credentialStore });

    expect(store.listApiCredentials("openai")).toEqual([
      expect.objectContaining({
        provider: "openai",
        credentialId: "default",
        source: "env",
        envVar: "OPENAI_API_KEY",
      }),
    ]);
    expect(store.getApiCredentialSummary("openai", "default")?.source).toBe("env");
    expect(store.getApiCredentialSummary("openai", "alternate")).toBeNull();
  });

  it("does not treat malformed credential migration metadata as a decryption failure", async () => {
    const credentialStore = new MemoryCredentialStore();
    credentialStore.setSync("ai.api_key.index.v1", JSON.stringify(["cursor"]));
    credentialStore.setSync("ai.api_key.cursor.v1", "crsr_test_key");
    credentialStore.setSync("ai.credentials.legacy_projects_migrated.v1", "{broken-json");
    const store = await loadStoreModule();

    store.initApiKeyStore(tempRoot, { credentialStore });

    expect(store.getApiKey("cursor")).toBe("crsr_test_key");
    expect(store.getApiKeyStoreStatus()).toMatchObject({
      decryptionFailed: false,
    });
  });

  it("reads an unindexed credential-store provider on demand and updates the index", async () => {
    const credentialStore = new MemoryCredentialStore();
    credentialStore.setSync("ai.api_key.openai.v1", "sk-unindexed-key");
    const store = await loadStoreModule();
    store.initApiKeyStore(tempRoot, { credentialStore });

    expect(store.listStoredProviders()).toEqual([]);
    expect(store.getApiKey("OPENAI")).toBe("sk-unindexed-key");

    expect(store.listStoredProviders()).toEqual(["openai"]);
    expect(JSON.parse(credentialStore.values.get("ai.api_key.index.v1") ?? "[]")).toEqual(["openai"]);
  });

  it("deletes from memory without throwing when persistent secure storage is unavailable", async () => {
    safeStorageState.available = true;
    safeStorageState.decrypted = "{}";
    const store = await loadStoreModule();
    store.initApiKeyStore(tempRoot);
    store.storeApiKey("cursor", "crsr_test_key");

    safeStorageState.available = false;
    process.env.ADE_API_KEY_STORE_DISABLE_KEYCHAIN = "1";

    expect(() => store.deleteApiKey("cursor")).not.toThrow();
    expect(store.getApiKey("cursor")).toBeNull();
    expect(store.listStoredProviders()).toEqual([]);
  });

  it("can use the ADE CLI encrypted credential store without persisting the raw key", async () => {
    process.env.ADE_API_KEY_STORE_DISABLE_KEYCHAIN = "1";
    const credentialsPath = path.join(tempRoot, "credentials.json.enc");
    const machineKeyPath = path.join(tempRoot, ".machine-key");
    const { EncryptedFileCredentialStore } = await import("../../../../../ade-cli/src/services/credentials/credentialStore");
    const credentialStore = new EncryptedFileCredentialStore({ credentialsPath, machineKeyPath });
    const store = await loadStoreModule();
    store.initApiKeyStore(tempRoot, { credentialStore });

    store.storeApiKey("OpenAI", "sk-raw-secret-value");

    expect(store.getApiKey("openai")).toBe("sk-raw-secret-value");
    expect(store.listStoredProviders()).toEqual(["openai"]);
    const persisted = fs.readFileSync(credentialsPath, "utf8");
    expect(persisted).toContain("ciphertext");
    expect(persisted).not.toContain("sk-raw-secret-value");
    expect(fs.existsSync(path.join(tempRoot, ".ade", "secrets", "api-keys.v1.bin"))).toBe(false);
    expect(store.getApiKeyStoreStatus()).toMatchObject({
      secureStorageAvailable: true,
      encryptedStorePath: null,
      decryptionFailed: false,
    });
  });

  it("writes a provider API key to the account vault without waiting for it", async () => {
    const credentialStore = new MemoryCredentialStore();
    const vault = createVaultMock();
    const store = await loadStoreModule();
    store.initApiKeyStore(tempRoot, {
      credentialStore,
      getAccountVault: () => vault as never,
    });

    store.storeApiKey(" OpenAI ", " sk-account-key ");

    expect(store.getApiKey("openai")).toBe("sk-account-key");
    expect(vault.set).toHaveBeenCalledWith("all", "provider_api_key", "openai", "sk-account-key");
  });

  it("skips account-vault writes for device-only provider keys", async () => {
    const credentialStore = new MemoryCredentialStore();
    const vault = createVaultMock();
    const store = await loadStoreModule();
    store.initApiKeyStore(tempRoot, {
      credentialStore,
      getAccountVault: () => vault as never,
    });

    store.storeApiKey("cursor", "crsr-device-key", { deviceOnly: true });

    expect(store.getApiKey("cursor")).toBe("crsr-device-key");
    expect(vault.set).not.toHaveBeenCalled();
  });


  it("hydrates only provider keys missing from the local store", async () => {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.OPENAI_API_KEY;
    const credentialStore = new MemoryCredentialStore();
    credentialStore.setSync("ai.api_key.index.v1", JSON.stringify(["openai"]));
    credentialStore.setSync("ai.api_key.openai.v1", "sk-local-key");
    const vault = createVaultMock();
    vault.list.mockResolvedValue({
      ok: true,
      value: [
        { scope: "all", kind: "provider_api_key", key: "anthropic", value: null, updatedAt: "now" },
        { scope: "all", kind: "provider_api_key", key: "openai", value: "sk-vault-stale", updatedAt: "now" },
      ],
    } as never);
    vault.get.mockResolvedValueOnce({ ok: true, value: "sk-vault-key" } as never);
    const store = await loadStoreModule();
    store.initApiKeyStore(tempRoot, {
      credentialStore,
      getAccountVault: () => vault as never,
      getAccountUserId: () => "account-a",
    });

    await store.hydrateApiKeysFromVault();

    expect(store.getApiKey("anthropic")).toBe("sk-vault-key");
    expect(store.getApiKeyProvenance("anthropic")).toEqual({
      source: "account",
      accountUserId: "account-a",
    });
    expect(store.getApiKey("openai")).toBe("sk-local-key");
    expect(vault.get).toHaveBeenCalledWith("all", "provider_api_key", "anthropic");
    expect(vault.set).not.toHaveBeenCalled();
  });

  it("returns and logs case-insensitive credential collisions without replacing the local key", async () => {
    const credentialStore = new MemoryCredentialStore();
    const vault = createVaultMock();
    const logger = { info: vi.fn(), warn: vi.fn() };
    vault.list.mockResolvedValue({
      ok: true,
      value: [{ scope: "all", kind: "provider_api_key", key: "openai#work", value: "sk-vault", updatedAt: "now" }],
    } as never);
    const store = await loadStoreModule();
    store.initApiKeyStore(tempRoot, {
      credentialStore,
      getAccountVault: () => vault as never,
      getAccountUserId: () => "account-a",
      logger,
    });
    store.storeApiCredential({
      provider: "openai",
      credentialId: "Work",
      label: "Work",
      key: "sk-local",
      deviceOnly: true,
    });

    const result = await store.hydrateApiKeysFromVault();

    expect(result.collisions).toEqual([{
      provider: "openai",
      credentialId: "work",
      existingCredentialId: "Work",
      storageKey: "openai#work",
    }]);
    expect(store.getApiCredentialKey("openai", "Work")).toBe("sk-local");
    expect(logger.warn).toHaveBeenCalledWith("ai.api_key_vault_sync_failed", expect.objectContaining({
      operation: "hydrate",
      provider: "openai#work",
      error: "credential id collides case-insensitively with an existing local credential; skipped",
    }));
  });


  it("removes a provider API key from both local storage and the account vault", async () => {
    const credentialStore = new MemoryCredentialStore();
    const vault = createVaultMock();
    const store = await loadStoreModule();
    store.initApiKeyStore(tempRoot, {
      credentialStore,
      getAccountVault: () => vault as never,
    });
    store.storeApiKey("openai", "sk-account-key");
    vault.set.mockClear();

    store.deleteApiKey("openai");

    expect(store.getApiKey("openai")).toBeNull();
    expect(vault.remove).toHaveBeenCalledWith("all", "provider_api_key", "openai");
  });

  it("keeps local API-key operations synchronous and logs an unavailable vault failure", async () => {
    const credentialStore = new MemoryCredentialStore();
    const vault = createVaultMock();
    const logger = { info: vi.fn(), warn: vi.fn() };
    vault.set.mockRejectedValueOnce(new Error("runtime unavailable"));
    const store = await loadStoreModule();
    store.initApiKeyStore(tempRoot, {
      credentialStore,
      getAccountVault: () => vault as never,
      logger,
    });

    expect(() => store.storeApiKey("openai", "sk-local-key")).not.toThrow();
    expect(store.getApiKey("openai")).toBe("sk-local-key");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(logger.warn).toHaveBeenCalledWith("ai.api_key_vault_sync_failed", expect.objectContaining({
      operation: "set",
      provider: "openai",
    }));

    const unavailable = await loadStoreModule();
    unavailable.initApiKeyStore(tempRoot, { credentialStore });
    await expect(unavailable.hydrateApiKeysFromVault()).resolves.toEqual({ collisions: [] });
  });

  it("reaches a Cloud-only key after desktop project bind without mirroring device writes or crossing accounts", async () => {
    const store = await loadStoreModule();
    const keys = await import("./accountProviderKeys");
    const { createAccountVaultBridge } = await import("../account/accountVaultBridge");
    let root: string | null = null;
    let owner = "owner";
    let change: "close" | "switch" | null = null;
    const bridge = createAccountVaultBridge({
      getRootPath: () => root,
      getPool: () => ({
        async callActionForRoot(_root, { action }) {
          if (action === "sync") return { result: "ready" };
          if (action === "list") {
            if (change === "switch") owner = "other";
            if (change === "close") root = null;
            return { result: [{
              scope: "all", kind: "provider_api_key", key: "anthropic", updatedAt: "now",
              where: { mode: "only", machines: ["__ade_cloud__"] }, withheld: true,
            }] };
          }
          return { result: null };
        },
      }),
    });
    const get = vi.spyOn(bridge, "get");
    const set = vi.spyOn(bridge, "set");
    store.initApiKeyStore(tempRoot, {
      credentialStore: new MemoryCredentialStore(), providerKeyVault: bridge, getAccountUserId: () => owner,
    });
    await expect(keys.listAccountProviderApiKeys()).rejects.toMatchObject({ code: "host_unavailable" });
    root = tempRoot;
    store.storeApiKey("cursor", "fixture-device-only");
    expect(await keys.listAccountProviderApiKeys()).toMatchObject([{ provider: "anthropic", availableHere: false, availableOnCloud: true }]);
    expect(get).not.toHaveBeenCalledWith("all", "provider_api_key", "anthropic");
    expect(set).not.toHaveBeenCalled();
    change = "close";
    await expect(keys.listAccountProviderApiKeys()).rejects.toMatchObject({ code: "host_unavailable" });
    root = tempRoot;
    change = "switch";
    await expect(keys.listAccountProviderApiKeys()).rejects.toThrow();
  });

  it.each(["anthropic", "openai", "antigravity-gemini"] as const)("scopes %s without exposing, re-pasting or retaining an excluded key", async provider => {
    const store = await loadStoreModule();
    const keys = await import("./accountProviderKeys");
    const cloud = { mode: "only", machines: ["__ade_cloud__"] };
    const everywhere = { mode: "everywhere", machines: [] };
    const values = new Map<string, string>();
    let where = cloud;
    let keyRevision = "first";
    let refreshOwner: string | undefined;
    const vault = {
      ...createVaultMock("ready"),
      list: async () => ({ ok: true, value: [{
        scope: "all", kind: "provider_api_key", key: provider, where, keyRevision, refreshOwner,
        withheld: where.mode === "only", readable: where.mode !== "only", updatedAt: "now",
      }] }),
      set: vi.fn(async (_scope, _kind, key, value, options) => {
        values.set(key, value);
        if (options.where) where = options.where;
        if (key === provider) refreshOwner = options.refreshOwner;
        return { ok: true };
      }),
      get: vi.fn(async (_scope, kind, key) => {
        if (where.mode === "only" && kind === "provider_api_key") throw new Error("withheld");
        return { ok: true, value: values.get(key) };
      }),
      setWhere: vi.fn(async (_items, change) => {
        where = change.where.mode === "only" ? cloud : everywhere;
        return { ok: true, value: "ok" };
      }),
    };
    store.initApiKeyStore(tempRoot, accountStoreOptions(vault));
    const key = "test-private-value-1234";
    await expect(keys.saveAccountProviderApiKey({ provider, where: { mode: "bad" }, key })).rejects.toMatchObject({ code: "invalid_where" });
    expect(vault.set).not.toHaveBeenCalled();
    const saved = await keys.saveAccountProviderApiKey({ provider, label: "Studio", key, where: cloud });
    expect(saved).toEqual({ useWhenSignedOut: true, useForCloudChats: false, keyVersion: expect.any(String), rejectedAt: null, rejectedReason: null, provider, credentialId: "default", label: "Studio", maskedTail: "••••1234",
      where: cloud, availableHere: false, availableOnCloud: true });
    expect(store.getApiKey(provider)).toBeNull();
    expect(vault.get.mock.calls.some(call => call[1] === "provider_api_key")).toBe(false);
    expect(JSON.stringify(await keys.listAccountProviderApiKeys())).not.toContain(key);
    const enable = { provider, where: everywhere, useWhenSignedOut: false, useForCloudChats: true };
    await expect(keys.setProviderApiKeyWhere(enable)).rejects.toMatchObject({ code: "account_change_failed" });
    expect(vault.setWhere).not.toHaveBeenCalled();
    const managed = await keys.setProviderApiKeyWhere({ ...enable, expectedKeyVersion: saved.keyVersion });
    expect(managed).toMatchObject({ availableHere: true, useWhenSignedOut: false, useForCloudChats: true, keyVersion: saved.keyVersion });
    expect(store.getApiCredentialSummary(provider)?.useWhenSignedOut).toBe(false);
    expect(store.getApiCredentialSummary(provider)?.useForCloudChats).toBe(true);
    const guard = { provider, expectedKeyVersion: managed.keyVersion! };
    expect(await keys.markProviderApiKeyRejected({ ...guard, reason: "invalid" })).toBe(true);
    expect((await keys.listAccountProviderApiKeys())[0].rejectedAt).toBeTruthy();
    expect(await keys.clearProviderApiKeyRejection(guard)).toBe(true);
    const replacement = await keys.saveAccountProviderApiKey({ provider, where: everywhere, key, useWhenSignedOut: false });
    expect(replacement).toMatchObject({ rejectedAt: null, useWhenSignedOut: false, useForCloudChats: false });
    expect(replacement.keyVersion).not.toBe(saved.keyVersion);
    // A stale settings sheet cannot move or opt in the replacement.
    await expect(keys.setProviderApiKeyWhere({ ...enable, where: cloud, expectedKeyVersion: saved.keyVersion }))
      .rejects.toMatchObject({ code: "account_change_failed" });
    expect(await keys.listAccountProviderApiKeys()).toMatchObject([{ where: everywhere, useForCloudChats: false }]);
    expect(await keys.markProviderApiKeyRejected({ ...guard, reason: "late" })).toBe(false);
    expect(store.getApiKey(provider)).toBe(key);
    expect(await keys.markProviderApiKeyRejected({ provider, expectedKeyVersion: replacement.keyVersion!, reason: "invalid" })).toBe(true);
    keyRevision = "older-client-replaced-key";
    values.set(provider, "rotated-key");
    await store.hydrateApiKeysFromVault();
    expect(store.getApiKey(provider)).toBe("rotated-key");
    const rotated = (await keys.listAccountProviderApiKeys())[0];
    expect(rotated).toMatchObject({ rejectedAt: null, rejectedReason: null, useWhenSignedOut: false });
    expect(rotated.keyVersion).not.toBe(replacement.keyVersion);
    expect(store.getApiCredentialSummary(provider)?.keyVersion).toBe(rotated.keyVersion);
    expect(await keys.markProviderApiKeyRejected({ provider, expectedKeyVersion: replacement.keyVersion!, reason: "late" })).toBe(false);
    await keys.setProviderApiKeyWhere({ provider, where: cloud });
    expect(store.getApiKey(provider)).toBeNull();
    expect(vault.set).toHaveBeenCalledTimes(8);
    expect(vault.remove).not.toHaveBeenCalled();
    // A replacement may also land during the relay scope update. No test
    // or plaintext read of this Cloud-only key is needed to refuse consent.
    keyRevision = "a".repeat(64);
    const [current] = await keys.listAccountProviderApiKeys();
    vault.setWhere.mockImplementationOnce(async () => {
      keyRevision = "b".repeat(64);
      return { ok: true, value: "ok" };
    });
    const optIn = { provider, where: cloud, useForCloudChats: true };
    await expect(keys.setProviderApiKeyWhere({ ...optIn, expectedKeyVersion: current.keyVersion }))
      .rejects.toMatchObject({ code: "account_change_failed" });
    const [latest] = await keys.listAccountProviderApiKeys();
    expect(latest.useForCloudChats).toBe(false);
    expect(await keys.setProviderApiKeyWhere({ ...optIn, expectedKeyVersion: latest.keyVersion }))
      .toMatchObject({ availableHere: false, useForCloudChats: true });
    expect(await keys.setProviderApiKeyWhere({ provider, where: cloud, useForCloudChats: false }))
      .toMatchObject({ useForCloudChats: false });
    // Another writer won between the key upload and the consent write.
    vault.set.mockImplementationOnce(async () => ({ ok: true }));
    await expect(keys.saveAccountProviderApiKey({ ...optIn, key })).rejects.toMatchObject({ code: "account_change_failed" });
    expect((await keys.listAccountProviderApiKeys())[0].useForCloudChats).toBe(false);
    expect(await keys.saveAccountProviderApiKey({ ...optIn, key })).toMatchObject({ useForCloudChats: true });
  });

  it.each(["anthropic", "openai", "antigravity-gemini"] as const)("persists only confirmed %s failures and fences a late probe", async provider => {
    const store = await loadStoreModule();
    const { testProviderApiKey } = await import("./testProviderApiKey");
    const credentialStore = new MemoryCredentialStore();
    const logger = { info: vi.fn(), warn: vi.fn() };
    store.initApiKeyStore(tempRoot, { credentialStore, logger });
    const save = (key: string) => store.storeApiCredential({ provider, credentialId: "default", key, label: "Test", deviceOnly: true });
    const secret = "sample-native-key";
    save(secret);
    const summary = () => store.getApiCredentialSummary(provider)!;
    const keyVersion = summary().keyVersion;
    const send = vi.spyOn(globalThis, "fetch");
    try {
      for (const [status, kind] of [[429, "quota"], [403, "error"], [503, "network"]] as const) {
        send.mockResolvedValueOnce(Response.json({ error: { message: secret } }, { status }));
        const result = await testProviderApiKey({ provider });
        expect(result).toMatchObject({ ok: false, kind });
        expect(JSON.stringify(result)).not.toContain(secret);
        expect(summary().rejectedAt).toBeNull();
      }
      send.mockRejectedValueOnce(new Error(secret));
      expect(await testProviderApiKey({ provider })).toMatchObject({ kind: "network" });
      expect(logger.warn).toHaveBeenCalledWith("ai.provider_key_failure", { reason: "probe_network", name: "Error" });
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(secret);
      expect(summary().rejectedAt).toBeNull();
      send.mockResolvedValueOnce(Response.json({ error: { code: "invalid_api_key", message: secret } }, { status: 403 }));
      expect(await testProviderApiKey({ provider })).toMatchObject({ ok: false, kind: "invalid", keyVersion });
      store.initApiKeyStore(tempRoot, { credentialStore });
      expect(summary().rejectedAt).toBeTruthy();
      expect(JSON.stringify(summary())).not.toContain(secret);
      send.mockResolvedValueOnce(Response.json({ data: [] }));
      expect(await testProviderApiKey({ provider })).toEqual({ ok: true, kind: "ok", keyVersion });
      expect(summary().rejectedAt).toBeNull();
      let finish!: (response: Response) => void;
      send.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
      const stale = testProviderApiKey({ provider });
      save("different-native-key");
      finish(Response.json({}, { status: 401 }));
      expect(await stale).toMatchObject({ kind: "error" });
      expect(summary().keyVersion).not.toBe(keyVersion);
      expect(summary().rejectedAt).toBeNull();
    } finally {
      send.mockRestore();
    }
  });

  it("keeps an everywhere key out of hydration and summaries on a separate computer", async () => {
    const store = await loadStoreModule();
    const machine = await import("../../../../../ade-cli/src/services/sync/syncCloudRelayStore");
    const keys = await import("./accountProviderKeys");
    const scope = vi.spyOn(machine, "readRelayMachineScope").mockReturnValue({ machineKey: "this-machine", keptSeparate: true });
    try {
      const vault = {
        ...createVaultMock("ready"),
        list: async () => ({ ok: true, value: [{
          scope: "all", kind: "provider_api_key", key: "openai", readable: true,
          where: { mode: "everywhere", machines: [] },
        }] }),
      };
      store.initApiKeyStore(tempRoot, accountStoreOptions(vault));
      await store.hydrateApiKeysFromVault();
      expect(store.getApiKey("openai")).toBeNull();
      expect(await keys.listAccountProviderApiKeys()).toMatchObject([{ availableHere: false, availableOnCloud: true }]);
      expect(vault.get).not.toHaveBeenCalledWith("all", "provider_api_key", "openai");
      store.storeApiCredential({ provider: "openai", credentialId: "default", key: "local-only", label: "Local" });
      await store.hydrateApiKeysFromVault();
      expect(vault.set).not.toHaveBeenCalled();
      expect(store.getApiKey("openai")).toBe("local-only");
      expect(store.getApiKeyProvenance("openai").source).toBe("device");
    } finally {
      scope.mockRestore();
    }
  });

  it("isolates an unreadable provider description from other account keys", async () => {
    const store = await loadStoreModule();
    const keys = await import("./accountProviderKeys");
    const vault = {
      ...createVaultMock("ready"),
      list: async () => ({ ok: true, value: ["anthropic", "openai"].map(key => ({
        scope: "all", kind: "provider_api_key", key, withheld: true,
      })) }),
      get: async (_scope: string, _kind: string, key: string) => ({ ok: true, value: key.endsWith("openai") ? "{" : null }),
    };
    store.initApiKeyStore(tempRoot, accountStoreOptions(vault));
    expect(await keys.listAccountProviderApiKeys()).toMatchObject([
      { provider: "anthropic" }, { provider: "openai", settingsIssue: "unreadable", availableOnCloud: false },
    ]);
  });

  it.each([true, undefined])("preserves the differing device key on account deletion (accountOnly %s)", async accountOnly => {
    const store = await loadStoreModule();
    const keys = await import("./accountProviderKeys");
    let deleted = false;
    const vault = {
      ...createVaultMock("ready"),
      remove: async () => { deleted = true; return { ok: true }; },
      list: async () => ({ ok: true, value: deleted ? [] : [{
        scope: "all", kind: "provider_api_key", key: "anthropic", value: "account-1234",
      }] }),
    };
    store.initApiKeyStore(tempRoot, accountStoreOptions(vault));
    store.storeApiCredential({ provider: "anthropic", credentialId: "default", key: "device-1234", label: "Local", deviceOnly: true });
    await store.hydrateApiKeysFromVault();
    expect(store.getApiKey("anthropic")).toBe("device-1234");
    const rows = await keys.listAccountProviderApiKeys();
    expect(rows).toMatchObject([{ availableHere: true, localDiffers: true, localKeyHint: "••••1234", maskedTail: "••••1234" }]);
    expect(JSON.stringify(rows)).not.toMatch(/device-1234|account-1234/);
    expect(await keys.removeProviderApiKey("anthropic", "default", accountOnly)).toEqual({ removed: true, credentialId: "default" });
    expect(deleted).toBe(true);
    expect(store.getApiKey("anthropic")).toBe("device-1234");
  });

  it.each(["openai", "antigravity-gemini"] as const)("uses and rejects only the selected %s Cloud generation, then honors revocation", async provider => {
    process.env.ADE_CLOUD_INSTANCE_ID = "1234abc567";
    const store = await loadStoreModule();
    const keys = await import("./accountProviderKeys");
    const dedicated = provider + "#ade-cloud";
    const description = "native-key-summary-" + provider;
    const primaryMeta = JSON.stringify({ useForCloudChats: true, keyVersion: "primary" });
    const values = new Map([
      [provider, "personal-fixture"],
      [description, primaryMeta],
      [dedicated, "cloud-fixture"],
      [description + "#ade-cloud", JSON.stringify({ keyVersion: "cloud" })],
    ]);
    let withheld = false;
    const vault = {
      ...createVaultMock("ready"),
      list: async () => ({ ok: true, value: [...values.keys()].map(key => ({
        scope: "all", kind: key.startsWith("native-key-summary-") ? "integration" : "provider_api_key", key,
        withheld: withheld && key === provider,
      })) }),
      get: vi.fn(async (_scope, _kind, key) => ({ ok: true, value: values.get(key) })),
      set: vi.fn(async (_scope, _kind, key, value) => {
        values.set(key, value);
        return { ok: true };
      }),
    };
    store.initApiKeyStore(tempRoot, accountStoreOptions(vault));
    await store.hydrateApiKeysFromVault();
    expect(store.getApiKey(provider)).toBe("cloud-fixture");
    expect(await keys.listAccountProviderApiKeys()).toMatchObject([{ provider, settingsIssue: "separate_cloud_key", keyVersion: "cloud", useForCloudChats: false }]);
    const reject = (expectedKeyVersion: string) => keys.markProviderApiKeyRejected({ provider, expectedKeyVersion, reason: "invalid_api_key" });
    expect(await reject("primary")).toBe(false);
    expect(await reject("cloud")).toBe(true);
    expect(JSON.parse(values.get(description + "#ade-cloud")!).rejectedAt).toBeTruthy();
    expect(values.get(description)).toBe(primaryMeta);
    withheld = true;
    await store.hydrateApiKeysFromVault();
    expect(store.getApiKey(provider)).toBeNull();
    expect(await keys.listAccountProviderApiKeys()).toMatchObject([{ availableHere: false, availableOnCloud: false }]);
    withheld = false;
    values.delete(dedicated);
    await store.hydrateApiKeysFromVault();
    expect(store.getApiKey(provider)).toBe("personal-fixture");
    expect(await reject("cloud")).toBe(false);
    expect(values.get(description)).toBe(primaryMeta);
  });

  it.each(["anthropic", "openai", "antigravity-gemini"])("removes a Cloud-only %s default without a local copy", async provider => {
    const store = await loadStoreModule();
    const keys = await import("./accountProviderKeys");
    const where = { mode: "only", machines: ["__ade_cloud__"] };
    const captureInternal = vi.fn();
    const legacy = provider + "#ade-cloud";
    const companion = "native-key-summary-" + legacy;
    const values = new Map<string, string>([[legacy, "old-cloud"], [companion, "{}"]]);
    const integration = provider === "openai" ? "cloud-key-codex" : provider === "antigravity-gemini" ? "cloud-key-antigravity" : null;
    if (integration) values.set(integration, "old-integration");
    const vault = {
      ...createVaultMock("ready"),
      list: async () => ({ ok: true, value: [...values.keys()].map(key => ({
        scope: "all", kind: key === provider || key === legacy ? "provider_api_key" : "integration", key,
        where, withheld: true,
      })) }),
      get: vi.fn(async (_scope, kind, key) => {
        if (kind === "provider_api_key") throw new Error("Excluded key");
        return { ok: true, value: values.get(key) };
      }),
      set: vi.fn(async (_scope, _kind, key, value) => {
        values.set(key, value);
        return { ok: true };
      }),
      remove: vi.fn(async (_scope, _kind, key, options) => {
        expect(options.expectedAccountUserId).toBe("owner");
        return { ok: values.delete(key) };
      }),
    };
    store.initApiKeyStore(tempRoot, {
      credentialStore: new MemoryCredentialStore(), getAccountVault: () => vault as never, getAccountUserId: () => "owner",
      analytics: { captureInternal },
    });
    await keys.saveAccountProviderApiKey({ provider, where, key: "cloud-only" });
    expect(values.has(legacy)).toBe(false);
    expect(values.has(companion)).toBe(false);
    if (integration) expect(values.has(integration)).toBe(false);
    expect(store.getApiKey(provider)).toBeNull();
    values.set(legacy, "legacy-again");
    vault.remove.mockResolvedValueOnce({ ok: false });
    await expect(keys.removeProviderApiKey(provider)).rejects.toMatchObject({ code: "account_change_failed" });
    expect(await keys.removeProviderApiKey(provider)).toEqual({ removed: true, credentialId: "default" });
    expect(values.size).toBe(0);
    expect(captureInternal).toHaveBeenCalledWith(expect.objectContaining({ properties: expect.objectContaining({ action: "credential_removed" }) }));
    expect(await keys.removeProviderApiKey(provider)).toEqual({ removed: false, credentialId: "default" });
    store.storeApiKey(provider, "separate-device", { deviceOnly: true });
    values.set(provider, "excluded-account");
    expect(await keys.removeProviderApiKey(provider, "default", true)).toEqual({ removed: true, credentialId: "default" });
    expect(store.getApiKey(provider)).toBe("separate-device");
  });

  it("reports a partial delete when the vault removal lands but the device key cannot be removed", async () => {
    const store = await loadStoreModule();
    const keys = await import("./accountProviderKeys");
    const credentialStore = new MemoryCredentialStore();
    const logger = { info: vi.fn(), warn: vi.fn() };
    let deleted = false;
    const vault = {
      ...createVaultMock("ready"),
      list: async () => ({ ok: true, value: deleted ? [] : [{ scope: "all", kind: "provider_api_key", key: "openai" }] }),
      remove: async () => { deleted = true; return { ok: true }; },
    };
    store.initApiKeyStore(tempRoot, { credentialStore, logger, getAccountVault: () => vault as never, getAccountUserId: () => "owner" });
    store.storeApiCredential({ provider: "openai", credentialId: "default", key: "test-local-key", label: "Local", deviceOnly: true });
    vi.spyOn(credentialStore, "deleteSync").mockImplementation(() => { throw new Error("test-local-key"); });
    await expect(keys.removeProviderApiKey("openai", "default", false)).rejects.toMatchObject({ code: "account_change_failed" });
    expect(deleted).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith("ai.provider_key_failure", { reason: "remove_failed", name: "Error" });
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain("test-local-key");
  });

  it("does not confirm a pending tombstone or delete a different owner's device key", async () => {
    const store = await loadStoreModule();
    const keys = await import("./accountProviderKeys");
    let owner = "original";
    let pending = false;
    const vault = {
      ...createVaultMock(),
      sync: vi.fn(async () => ({ ok: true, value: "ready" })),
      list: async () => ({ ok: true, value: [{
        scope: "all", kind: "provider_api_key", key: "openai", withheld: true,
        ...(pending ? { deleted: true, revision: "local:1" } : {}),
      }] }),
      remove: vi.fn(async () => {
        pending = true;
        return { ok: true };
      }),
    };
    store.initApiKeyStore(tempRoot, {
      credentialStore: new MemoryCredentialStore(), getAccountVault: () => vault as never, getAccountUserId: () => owner,
    });
    store.storeApiCredential({ provider: "openai", credentialId: "default", key: "device-only", label: "Local", deviceOnly: true });
    const failed = { code: "account_change_failed" };
    await expect(keys.removeProviderApiKey("openai")).rejects.toMatchObject(failed);
    expect(store.getApiKey("openai")).toBe("device-only");
    pending = false;
    vault.sync.mockImplementationOnce(async () => {
      owner = "different";
      return { ok: true, value: "ready" };
    });
    await expect(keys.removeProviderApiKey("openai")).rejects.toMatchObject(failed);
    expect(vault.remove).toHaveBeenCalledOnce();
    expect(store.getApiKey("openai")).toBe("device-only");
  });

  it("drops a key deleted on another machine, without asking the vault to forget it again", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const analytics = { captureInternal: (input: unknown) => { captured.push(input as Record<string, unknown>); } };
    const credentialStore = new MemoryCredentialStore();
    const vault = createVaultMock();
    const logger = { info: vi.fn(), warn: vi.fn() };
    const store = await loadStoreModule();
    store.initApiKeyStore(tempRoot, {
      credentialStore,
      getAccountVault: () => vault as never,
      getAccountUserId: () => "account-a",
      logger,
      analytics,
    });
    // The key arrives FROM the account first, which is what makes it the
    // account's to delete. A key stored here is this machine's own.
    vault.list.mockResolvedValue({
      ok: true,
      value: [
        { scope: "all", kind: "provider_api_key", key: "anthropic", value: "sk-from-account", updatedAt: "now" },
      ],
    } as never);
    await store.hydrateApiKeysFromVault();
    expect(store.getApiKey("anthropic")).toBe("sk-from-account");

    vault.list.mockResolvedValue({
      ok: true,
      value: [
        { scope: "all", kind: "provider_api_key", key: "anthropic", value: null, updatedAt: "later", deleted: true },
        { scope: "all", kind: "provider_api_key", key: "openai", value: null, updatedAt: "later", deleted: true },
      ],
    } as never);

    await store.hydrateApiKeysFromVault();

    // The account says the key is gone, so this machine stops using it.
    expect(store.getApiKey("anthropic")).toBeNull();
    // And it does NOT queue a delete for one it never held: that would re-stamp
    // the account's tombstone and out-date a key another machine re-adds.
    expect(vault.remove).not.toHaveBeenCalled();
    // A sync tick is not a person removing a credential, so it reports none.
    expect(logger.info).toHaveBeenCalledWith(
      "ai.api_key_removed_by_account",
      { provider: "anthropic" },
    );
    expect(captured).toEqual([]);
  });

  it("spares a device-only key that shares the name of one the account deleted", async () => {
    const credentialStore = new MemoryCredentialStore();
    const vault = createVaultMock();
    const store = await loadStoreModule();
    store.initApiKeyStore(tempRoot, {
      credentialStore,
      getAccountVault: () => vault as never,
      getAccountUserId: () => "account-a",
    });
    store.storeApiCredential({
      provider: "openai",
      credentialId: "Work",
      label: "Work",
      key: "sk-local-only",
      deviceOnly: true,
    });
    vault.list.mockResolvedValue({
      ok: true,
      value: [
        { scope: "all", kind: "provider_api_key", key: "openai#Work", value: null, updatedAt: "now", deleted: true },
      ],
    } as never);

    await store.hydrateApiKeysFromVault();

    expect(store.getApiCredentialKey("openai", "Work")).toBe("sk-local-only");
    expect(vault.remove).not.toHaveBeenCalled();
  });
});

describe("apiKeyStore credential launch homes", () => {
  let tempRoot: string;
  let keychain: Map<string, string>;

  beforeEach(() => {
    spawnSyncMock.mockReset();
    safeStorageState.available = false;
    safeStorageState.decrypted = "{}";
    safeStorageState.encrypted = Buffer.from("encrypted");
    keychain = new Map();
    installSecurityMock(keychain);
    process.env = { ...originalEnv, ADE_API_KEY_STORE_FORCE_KEYCHAIN: "1" };
    delete process.env.ADE_API_KEY_STORE_DISABLE_KEYCHAIN;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.CURSOR_API_KEY;
    setPlatform("darwin");
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-api-key-launch-homes-"));
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    process.env = { ...originalEnv };
    setPlatform(originalPlatform);
    vi.resetModules();
  });

  it("rejects traversal credential ids and removes their ADE launch home", async () => {
    const store = await loadStoreModule();
    store.initApiKeyStore(tempRoot, { credentialStore: new MemoryCredentialStore() });

    store.storeApiCredential({ provider: "acme", credentialId: "work", label: "Acme", key: "sk-acme" });
    expect(store.listApiCredentials("acme")).toEqual([
      expect.objectContaining({ provider: "acme", credentialId: "work" }),
    ]);
    expect(() => store.storeApiCredential({ provider: "openai", credentialId: "../outside", label: "Unsafe", key: "sk-unsafe" })).toThrow(/Credential ids may contain only/);
    expect(() => store.storeApiCredential({ provider: "openai", credentialId: "..\\outside", label: "Unsafe", key: "sk-unsafe" })).toThrow(/Credential ids may contain only/);

    const launchHome = path.join(tempRoot, "provider-homes", "preset", "credential-openai-secondary");
    fs.mkdirSync(launchHome, { recursive: true });
    fs.writeFileSync(path.join(launchHome, "secret.json"), "raw key");
    const { removeCredentialLaunchHome } = await import("../chat/harnessPresetConfigHomes");
    removeCredentialLaunchHome("openai", "secondary", tempRoot);
    expect(fs.existsSync(launchHome)).toBe(false);
  });

  it("binds hydrated API keys to their account and purges only account-origin values", async () => {
    const credentialStore = new MemoryCredentialStore();
    const store = await loadStoreModule();
    let accountUserId: string | null = "account-a";
    store.initApiKeyStore(tempRoot, {
      credentialStore,
      getAccountUserId: () => accountUserId,
      launchHomeAdeDir: tempRoot,
    });
    store.storeApiKey("cursor", "device-key", { deviceOnly: true });
    store.storeApiKey("openai", "hydrated-key", { deviceOnly: true, source: "account", accountUserId: "account-a" });
    expect(store.getApiKeyProvenance("cursor")).toEqual({ source: "device", accountUserId: null });
    expect(store.getApiKeyProvenance("openai")).toEqual({ source: "account", accountUserId: "account-a" });
    const purgedHome = path.join(tempRoot, "provider-homes", "credential", "openai-default");
    fs.mkdirSync(purgedHome, { recursive: true });
    fs.writeFileSync(path.join(purgedHome, "opencode.json"), "raw key");
    accountUserId = null;
    store.purgeAccountApiKeys();
    expect(store.getApiKey("cursor")).toBe("device-key");
    expect(store.getApiKey("openai")).toBeNull();
    expect(fs.existsSync(purgedHome)).toBe(false);
  });

  it("mirrors and purges credentials with composite vault keys", async () => {
    const credentialStore = new MemoryCredentialStore();
    const vault = createVaultMock();
    let accountUserId: string | null = "account-a";
    const store = await loadStoreModule();
    store.initApiKeyStore(tempRoot, { credentialStore, getAccountVault: () => vault as never, getAccountUserId: () => accountUserId, launchHomeAdeDir: tempRoot });
    store.storeApiKey("openai", "sk-default");
    store.storeApiCredential({ provider: "openai", credentialId: "secondary", label: "Secondary", key: "sk-secondary" });
    await vi.waitFor(() => expect(vault.set).toHaveBeenCalledWith("all", "provider_api_key", "openai", "sk-default", { expectedAccountUserId: accountUserId }));
    await vi.waitFor(() => expect(vault.set).toHaveBeenCalledWith("all", "provider_api_key", "openai#secondary", "sk-secondary"));

    vault.list.mockResolvedValue({ ok: true, value: [{ scope: "all", kind: "provider_api_key", key: "openai#hydrated", value: null, updatedAt: "now" }] } as never);
    vault.get.mockResolvedValueOnce({ ok: true, value: "sk-hydrated" } as never);
    await store.hydrateApiKeysFromVault();
    expect(vault.get).toHaveBeenCalledWith("all", "provider_api_key", "openai#hydrated");
    expect(store.getApiCredentialKey("openai", "hydrated")).toBe("sk-hydrated");
    expect(credentialStore.values.get("ai.api_key.provenance.v1")).toContain("openai#hydrated");
    const purgedHome = path.join(tempRoot, "provider-homes", "credential", "openai-hydrated");
    fs.mkdirSync(purgedHome, { recursive: true });
    fs.writeFileSync(path.join(purgedHome, "settings.json"), "raw key");
    accountUserId = null;
    store.purgeAccountApiKeys();
    expect(store.getApiCredentialKey("openai", "hydrated")).toBeNull();
    expect(credentialStore.values.has("ai.api_key.openai#hydrated.v1")).toBe(false);
    expect(fs.existsSync(purgedHome)).toBe(false);
    const removedHome = path.join(tempRoot, "provider-homes", "credential", "openai-secondary");
    fs.mkdirSync(removedHome, { recursive: true });
    fs.writeFileSync(path.join(removedHome, "settings.json"), "raw key");
    store.removeApiCredential("openai", "secondary");
    expect(fs.existsSync(removedHome)).toBe(false);
    await vi.waitFor(() => expect(vault.remove).toHaveBeenCalledWith("all", "provider_api_key", "openai#secondary"));
  });
});
