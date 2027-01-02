import { withBrainIssueRecorder } from "../../test/brainIssueRecorder";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createAccountVaultStore,
  type AccountVaultRelay,
} from "./accountVaultStore";
import { PushRelayUnreachableError, PushRelayRequestError, type AccountVaultItem } from "../push/pushRelayClient";
import * as machine from "../sync/syncCloudRelayStore";
import { recordAccountChangeMarks } from "./accountChangeMarks";
import { isAccountVaultItemUploaded } from "../../../../desktop/src/shared/types/accountVault";

/**
 * The vault cache is the settings cache with one extra duty: what it holds is a
 * credential. So beyond the offline behaviour, these pin the two properties a
 * secret store must have — it leaves the machine on sign-out, and it never lets
 * the server's "I cannot read this" overwrite a value that still works here.
 */

const USER = "user_ada";

function item(key: string, value: string | null, updatedAt: string): AccountVaultItem {
  return {
    scope: "all",
    kind: "provider_key",
    key,
    value,
    updatedAt,
    writerDeviceId: "other-machine",
    refreshOwner: null,
  };
}

describe("account vault store", () => {
  let adeDir: string;
  let accountUserId: string | null;
  let relay: {
    putAccountVault: ReturnType<typeof vi.fn>;
    getAccountVault: ReturnType<typeof vi.fn>;
    deleteAccountVaultItem: ReturnType<typeof vi.fn>;
    putAccountVaultWhere?: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    adeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-vault-"));
    accountUserId = USER;
    relay = {
      putAccountVault: vi.fn(async () => ({ updatedAt: "2026-09-16T00:00:00.000Z" })),
      getAccountVault: vi.fn(async () => ({ items: [], cursor: null, truncated: false })),
      deleteAccountVaultItem: vi.fn(async () => true),
    };
  });

  afterEach(() => {
    fs.rmSync(adeDir, { recursive: true, force: true });
  });

  const makeStore = (override?: Partial<Parameters<typeof createAccountVaultStore>[0]>) =>
    createAccountVaultStore({
      adeDir,
      relay: relay as unknown as AccountVaultRelay,
      getAccountUserId: () => accountUserId,
      getDeviceId: () => "this-machine",
      ...override,
    });

  it("keeps a pending vault write through malformed replies and reports only the sustained upload failure", async () => {
    vi.useFakeTimers();
    try {
      await withBrainIssueRecorder(async (issues) => {
        const store = makeStore();
        store.set("all", "provider_key", "anthropic", "private-fixture");
        for (let pass = 0; pass < 3; pass += 1) {
          vi.setSystemTime(Date.now() + 180_000);
          relay.putAccountVault.mockRejectedValueOnce(new PushRelayUnreachableError("invalid_response"));
          expect(await store.sync()).toBe("failed");
        }
        expect(issues).toEqual([["brain", "vault_sync", "upload_stalled_invalid_response"]]);
        expect(await store.sync()).toBe("ready");
        expect(relay.putAccountVault).toHaveBeenCalledTimes(4);
        expect(store.get("all", "provider_key", "anthropic")).toBe("private-fixture");
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("withholds legacy Copilot Cloud keys from a personal cache even on an unscoped pull", async () => {
    const store = makeStore();
    const at = "2026-09-16T00:00:00.000Z";
    relay.getAccountVault.mockResolvedValueOnce({
      items: [
        { ...item("cloud-key-copilot", "legacy", at), kind: "integration" },
        { ...item("copilot#ade-cloud", "cloud", at), kind: "provider_api_key" },
        { ...item("copilot", "shared", at), kind: "provider_api_key" },
      ], cursor: at, truncated: false,
    });
    expect(await store.sync()).toBe("ready");
    expect(store.get("all", "integration", "cloud-key-copilot")).toBeNull();
    expect(store.get("all", "provider_api_key", "copilot#ade-cloud")).toBeNull();
    expect(store.get("all", "provider_api_key", "copilot")).toBe("shared");
    expect(store.list("all").filter(row => row.withheld).map(row => row.key)).toEqual(["cloud-key-copilot", "copilot#ade-cloud"]);
  });

  it("answers a read from the cache without touching the network", () => {
    const store = makeStore();
    store.set("all", "provider_key", "anthropic", "sk-live-abc");

    expect(store.get("all", "provider_key", "anthropic")).toBe("sk-live-abc");
    expect(relay.getAccountVault).not.toHaveBeenCalled();
  });

  // The list surface never needs the credential itself, and one that returned
  // it would be a careless log line away from printing every key a user owns.
  it("lists items without their values", () => {
    const store = makeStore();
    store.set("all", "provider_key", "anthropic", "sk-live-abc");

    const listed = store.list();
    expect(listed).toMatchObject([{ key: "anthropic", readable: true }]);
    expect(JSON.stringify(listed)).not.toContain("sk-live-abc");
  });

  it("keeps the queue when the upload cannot happen", async () => {
    const store = makeStore();
    store.set("all", "provider_key", "anthropic", "sk-live-abc");
    relay.putAccountVault.mockResolvedValueOnce(null);

    await store.sync();
    expect(store.list().map(isAccountVaultItemUploaded)).toEqual([false]);

    relay.putAccountVault.mockClear();
    await store.sync();
    expect(relay.putAccountVault).toHaveBeenCalledTimes(1);
    expect(store.list().map(isAccountVaultItemUploaded)).toEqual([true]);
  });

  it("uploads before pulling so a local edit is never reverted", async () => {
    const store = makeStore();
    store.set("all", "provider_key", "anthropic", "new-key");
    relay.getAccountVault.mockResolvedValue({
      items: [item("anthropic", "old-key", "2026-09-15T00:00:00.000Z")],
      cursor: "2026-09-15T00:00:00.000Z",
      truncated: false,
    });

    await store.sync();

    expect(store.get("all", "provider_key", "anthropic")).toBe("new-key");
  });

  // A relay that cannot open its own stored bytes — a rotated key — must not be
  // allowed to erase a credential this machine still holds and can still use.
  it("never lets an unreadable server row overwrite a working local value", async () => {
    const store = makeStore();
    store.set("all", "provider_key", "anthropic", "still-works");
    await store.sync();

    relay.getAccountVault.mockResolvedValueOnce({
      items: [item("anthropic", null, "2099-01-01T00:00:00.000Z")],
      cursor: "2099-01-01T00:00:00.000Z",
      truncated: false,
    });
    await store.sync();

    expect(store.get("all", "provider_key", "anthropic")).toBe("still-works");
  });

  it("records an unreadable item this machine never held, so a surface can say so", async () => {
    const store = makeStore();
    relay.getAccountVault.mockResolvedValueOnce({
      items: [item("openai", null, "2026-09-16T00:00:00.000Z")],
      cursor: "2026-09-16T00:00:00.000Z",
      truncated: false,
    });

    await store.sync();

    expect(store.list()).toMatchObject([{ key: "openai", readable: false }]);
    expect(store.get("all", "provider_key", "openai")).toBeNull();
  });

  it("applies another machine's credential", async () => {
    const store = makeStore();
    relay.getAccountVault.mockResolvedValueOnce({
      items: [item("openai", "sk-from-elsewhere", "2026-09-16T00:00:00.000Z")],
      cursor: "2026-09-16T00:00:00.000Z",
      truncated: false,
    });

    await store.sync();

    expect(store.get("all", "provider_key", "openai")).toBe("sk-from-elsewhere");
  });

  it("stamps this machine as refreshOwner on a Linear refresh token", async () => {
    const store = makeStore();
    store.set("all", "linear_refresh_token", "default", "rt-linear");
    await store.sync();

    const sent = relay.putAccountVault.mock.calls[0]![0] as Array<{ kind: string; refreshOwner: string | null }>;
    expect(sent[0]).toMatchObject({ kind: "linear_refresh_token", refreshOwner: "this-machine" });
    expect(store.list()).toMatchObject([{ key: "default", refreshOwner: "this-machine" }]);
  });

  it("keeps pulling truncated vault pages until the relay says the view is complete", async () => {
    const store = makeStore();
    let pulls = 0;
    relay.getAccountVault.mockImplementation(async () => {
      pulls += 1;
      if (pulls === 1) {
        return {
          items: [item("anthropic", "sk-page-1", "2026-09-16T00:00:00.000Z")],
          cursor: "2026-09-16T00:00:00.000Z",
          truncated: true,
        };
      }
      return {
        items: [item("openai", "sk-page-2", "2026-09-16T00:01:00.000Z")],
        cursor: "2026-09-16T00:01:00.000Z",
        truncated: false,
      };
    });

    await expect(store.sync()).resolves.toBe("ready");
    expect(pulls).toBe(2);
    expect(store.get("all", "provider_key", "anthropic")).toBe("sk-page-1");
    expect(store.get("all", "provider_key", "openai")).toBe("sk-page-2");
  });

  it("drops uploaded vault writes even when a later delete cannot be sent", async () => {
    const store = makeStore();
    store.set("all", "provider_key", "anthropic", "sk-live-abc");
    store.remove("all", "provider_key", "openai");
    relay.deleteAccountVaultItem.mockResolvedValueOnce(null);

    await store.sync();

    relay.putAccountVault.mockClear();
    relay.deleteAccountVaultItem.mockResolvedValue(true);
    await store.sync();

    expect(relay.putAccountVault).not.toHaveBeenCalled();
    expect(relay.deleteAccountVaultItem).toHaveBeenCalledWith("all", "provider_key", "openai", { writtenAt: expect.any(String), deviceId: "this-machine" });
  });

  it("queues a revocation and clears it locally at once", async () => {
    const store = makeStore();
    store.set("all", "provider_key", "anthropic", "sk-live-abc");
    await store.sync();

    store.remove("all", "provider_key", "anthropic");
    expect(store.get("all", "provider_key", "anthropic")).toBeNull();

    await store.sync();
    expect(relay.deleteAccountVaultItem).toHaveBeenCalledWith("all", "provider_key", "anthropic", { writtenAt: expect.any(String), deviceId: "this-machine" });
  });

  // Settings survive a sign-out; the vault does not. Leaving synced keys
  // readable on a machine someone just signed out of is the wrong default for a
  // shared or handed-on laptop.
  it("removes the file entirely on purge", () => {
    const store = makeStore();
    store.set("all", "provider_key", "anthropic", "sk-live-abc");
    const cachePath = store.cachePathForTests();
    expect(fs.existsSync(cachePath)).toBe(true);

    store.purge();

    expect(fs.existsSync(cachePath)).toBe(false);
    expect(store.get("all", "provider_key", "anthropic")).toBeNull();
  });

  it("drops queued uploads on purge, because a signed-out machine owes the account nothing", async () => {
    const store = makeStore();
    store.set("all", "provider_key", "anthropic", "sk-live-abc");

    store.purge();
    await store.sync();

    expect(relay.putAccountVault).not.toHaveBeenCalled();
  });

  /**
   * The purge race. `sync()` checks the account only on entry, so a pull that
   * was already in flight used to resolve AFTER the sign-out purge and persist
   * the credentials straight back onto a machine the user had just signed out
   * of — the file recreated, `0600`, holding live keys.
   */
  it("does not re-create the cache when a pull resolves after purge", async () => {
    const store = makeStore();
    store.set("all", "provider_key", "anthropic", "sk-live-abc");
    const cachePath = store.cachePathForTests();

    let releasePull = (): void => {};
    const pullOpened = new Promise<void>((ready) => {
      relay.getAccountVault.mockImplementationOnce(async () => {
        const held = new Promise<void>((resolve) => {
          releasePull = resolve;
        });
        ready();
        await held;
        return {
          items: [item("anthropic", "sk-live-from-server", "2026-09-17T00:00:00.000Z")],
          cursor: "cursor-2",
          truncated: false,
        };
      });
    });

    const syncing = store.sync();
    await pullOpened;
    // The purge lands while the pull is still open, exactly as a sign-out does.
    store.purge();
    releasePull();
    await syncing;

    expect(fs.existsSync(cachePath)).toBe(false);
    expect(store.get("all", "provider_key", "anthropic")).toBeNull();
  });

  /**
   * The brain builds one vault per machine but starts the beat from every
   * project scope. Tearing one project down must not silence the timer for the
   * projects still running.
   */
  it("keeps the shared sync timer alive until the last holder releases it", () => {
    vi.useFakeTimers();
    try {
      const store = makeStore();
      const stopFirst = store.startPeriodicSync(1_000);
      const stopSecond = store.startPeriodicSync(1_000);

      stopFirst();
      vi.advanceTimersByTime(1_000);
      expect(relay.getAccountVault).toHaveBeenCalledTimes(1);

      stopSecond();
      vi.advanceTimersByTime(5_000);
      expect(relay.getAccountVault).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("discards the cache when the signed-in account changes", () => {
    makeStore().set("all", "provider_key", "anthropic", "sk-live-abc");

    accountUserId = "user_grace";
    expect(makeStore().get("all", "provider_key", "anthropic")).toBeNull();
  });

  // Windows has no POSIX mode bits: `stat.mode` always reads 0666 there.
  it.skipIf(process.platform === "win32")("writes the cache with owner-only permissions", () => {
    const store = makeStore();
    store.set("all", "provider_key", "anthropic", "sk-live-abc");

    expect(fs.statSync(store.cachePathForTests()).mode & 0o777).toBe(0o600);
  });

  it("discards offline and parked retired login uploads on restart but sends their deletes", async () => {
    const claudeKey = "claude-pass/0123456789ab";
    const codexKey = "codex/0123456789ab.base";
    const agyKey = "antigravity/0123456789ab.personal";
    const openCodeKey = "opencode/0123456789ab.base";
    const codexExtraKey = "codex/0123456789ab/x.work";
    const kind = "provider_login";
    const at = "2026-09-16T00:00:00.000Z";
    const row = { value: "retired", updatedAt: at, writerDeviceId: null, refreshOwner: null };
    fs.writeFileSync(path.join(adeDir, "account-vault.json"), JSON.stringify({
      version: 1, seqCounter: 6, accountUserId: USER, cursor: null,
      items: {
        ["all\u0000provider_login\u0000" + agyKey]: row,
        ["all\u0000provider_login\u0000" + openCodeKey]: { ...row, withheld: true },
        ["all\u0000provider_login\u0000" + claudeKey]: row,
        "all\u0000integration\u0000cloud-claude-token": row,
        ["all\u0000provider_login\u0000" + codexKey]: row,
        ["all\u0000provider_login\u0000" + codexExtraKey]: { ...row, withheld: true },
      },
      pending: [
        { scope: "all", kind, key: claudeKey, value: row.value, deleted: false, refreshOwner: null, seq: 1, parked: { reason: "refused", at } },
        { scope: "all", kind: "integration", key: "cloud-claude-token", value: row.value, deleted: false, refreshOwner: null, seq: 2 },
        { scope: "all", kind, key: codexKey, value: row.value, deleted: false, refreshOwner: null, seq: 3, parked: { reason: "refused", at } },
        { scope: "all", kind, key: codexExtraKey, value: row.value, deleted: false, refreshOwner: null, seq: 4 },
        { scope: "all", kind, key: agyKey, value: row.value, deleted: false, refreshOwner: null, seq: 5 },
        { scope: "all", kind, key: openCodeKey, value: row.value, deleted: false, refreshOwner: "this-machine", seq: 6, parked: { reason: "refused", at } },
      ],
    }));
    const store = makeStore();
    expect(store.get("all", kind, openCodeKey)).toBeNull();
    expect(store.list("all").some((item) => item.key === openCodeKey)).toBe(false);
    expect(store.set("all", kind, openCodeKey, "new")).toBe(false);
    relay.putAccountVaultWhere = vi.fn(async () => "ok");
    expect(await store.setWhere([{ scope: "all", kind, key: openCodeKey }], { machine: "laptop", on: true })).toBe("unsupported");
    expect(relay.putAccountVaultWhere).not.toHaveBeenCalled();
    expect(store.get("all", kind, agyKey)).toBeNull();
    expect(store.set("all", kind, agyKey, "new")).toBe(false);
    expect(store.remove("all", kind, agyKey)).toBe(true);
    expect(store.get("all", kind, claudeKey)).toBe(row.value);
    expect(store.get("all", kind, codexKey)).toBeNull();
    expect(store.get("all", kind, codexExtraKey)).toBeNull();
    expect(store.parkedKeys("all", kind)).toEqual([]);
    expect(store.pendingKeys("all", "integration")).toEqual([]);
    expect(store.set("all", kind, claudeKey, "new")).toBe(false);
    expect(store.set("all", kind, codexKey, "new")).toBe(false);
    expect(store.set("all", kind, codexExtraKey, "new")).toBe(false);
    expect(store.remove("all", kind, claudeKey)).toBe(true);
    expect(store.remove("all", kind, codexKey)).toBe(true);
    // Saved OpenAI API key for Codex still writes cleanly.
    expect(store.set("all", "integration", "cloud-key-codex", JSON.stringify({ v: 1, token: "sk-live-abc", savedAt: 1 }))).toBe(true);
    await store.sync();
    expect(relay.putAccountVault).toHaveBeenCalledTimes(1);
    expect(relay.putAccountVault).toHaveBeenCalledWith(
      [expect.objectContaining({ scope: "all", kind: "integration", key: "cloud-key-codex" })],
      expect.anything(),
    );
    expect(relay.deleteAccountVaultItem).toHaveBeenCalledTimes(3);
  });

  it("keeps redacted retired rows deletable without turning them off on this computer", async () => {
    const store = makeStore();
    const keys = ["antigravity/0123456789ab.personal", "codex/0123456789ab.base", "proxy/0123456789ab.base"];
    relay.getAccountVault.mockResolvedValueOnce({
      items: keys.map((key) => ({
        scope: "all", kind: "provider_login", key, value: null, updatedAt: "2026-09-18T00:00:00.000Z",
        writerDeviceId: null, refreshOwner: null,
      })),
      cursor: null, truncated: false,
    });
    expect(await store.sync()).toBe("ready");
    for (const key of keys) {
      const row = store.list("all").find((entry) => entry.key === key);
      expect(row).toMatchObject({ readable: false });
      expect(row).not.toHaveProperty("withheld");
      expect(store.get("all", "provider_login", key)).toBeNull();
      expect(store.remove("all", "provider_login", key)).toBe(true);
    }
    expect(await store.sync()).toBe("ready");
    expect(relay.deleteAccountVaultItem).toHaveBeenCalledTimes(keys.length);
  });

  it("ignores corrupt persisted rows and pending entries with one warning", () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    fs.writeFileSync(path.join(adeDir, "account-vault.json"), JSON.stringify({
      version: 1,
      seqCounter: 1,
      accountUserId: USER,
      cursor: null,
      items: {
        "all\u0000provider_key\u0000valid": {
          value: "sk-valid",
          updatedAt: "2026-09-16T00:00:00.000Z",
          writerDeviceId: null,
          refreshOwner: null,
        },
        "all\u0000unknown\u0000corrupt": {
          value: "sk-corrupt",
          updatedAt: "2026-09-16T00:00:00.000Z",
          writerDeviceId: null,
          refreshOwner: null,
        },
      },
      pending: [{ scope: "all", key: "missing-kind", deleted: false }],
    }));

    const store = makeStore({ logger });
    expect(store.get("all", "provider_key", "valid")).toBe("sk-valid");
    expect(store.get("all", "provider_key", "corrupt")).toBeNull();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      "account.vault_cache_entry_dropped",
      expect.objectContaining({ rowsField: "items" }),
    );
  });

  it("encrypts the vault cache at rest and migrates a legacy plaintext cache on write", () => {
    const legacyPath = path.join(adeDir, "account-vault.json");
    fs.writeFileSync(legacyPath, JSON.stringify({
      version: 1,
      seqCounter: 0,
      accountUserId: USER,
      cursor: null,
      items: {
        "all\u0000provider_key\u0000legacy": {
          value: "sk-legacy-secret",
          updatedAt: "2026-09-16T00:00:00.000Z",
          writerDeviceId: null,
          refreshOwner: null,
        },
      },
      pending: [],
    }), "utf8");

    const store = makeStore();
    expect(store.get("all", "provider_key", "legacy")).toBe("sk-legacy-secret");
    store.set("all", "provider_key", "new", "sk-new-secret");

    const encryptedPath = store.cachePathForTests();
    expect(encryptedPath.endsWith("account-vault.json.enc")).toBe(true);
    expect(fs.readFileSync(encryptedPath, "utf8")).not.toContain("sk-new-secret");
    expect(fs.existsSync(legacyPath)).toBe(false);
  });

  // A pull drops rows of a kind this ADE does not know and still moves its
  // cursor past them. A computer that pulled ADE MCP's key on an older ADE
  // never got it after updating, and stayed "Getting ready" for good.
  it("pulls from the start once when this ADE reads kinds the saved cursor was taken without", async () => {
    fs.writeFileSync(path.join(adeDir, "account-vault.json"), JSON.stringify({
      version: 1,
      seqCounter: 0,
      accountUserId: USER,
      cursor: "cursor-past-the-key",
      items: {},
      pending: [],
    }), "utf8");
    relay.getAccountVault.mockImplementation(async ({ since }: { since: string | null }) => (since === null
      ? { items: [{ ...item("account_secret", "mcp-secret", "2026-10-29T00:00:00.000Z"), scope: "ade_mcp", kind: "ade_mcp" }], cursor: "cursor-now", truncated: false }
      : { items: [], cursor: since, truncated: false }));

    const store = makeStore();
    await store.sync();
    expect(relay.getAccountVault).toHaveBeenLastCalledWith({ since: null });
    expect(store.get("ade_mcp", "ade_mcp", "account_secret")).toBe("mcp-secret");

    // Once caught up, the next computer start pulls from where it got to.
    await makeStore().sync({ maxAgeMs: 0 });
    expect(relay.getAccountVault).toHaveBeenLastCalledWith({ since: "cursor-now" });
  });

  it("drops signed-out mutations and logs each dropped operation once", () => {
    accountUserId = null;
    const logger = { info: vi.fn(), warn: vi.fn() };
    const store = createAccountVaultStore({
      adeDir,
      relay: relay as unknown as AccountVaultRelay,
      getAccountUserId: () => accountUserId,
      logger,
    });

    expect(store.set("all", "provider_key", "blocked", "must-not-persist")).toBe(false);
    expect(store.remove("all", "provider_key", "blocked")).toBe(false);

    expect(fs.existsSync(store.cachePathForTests())).toBe(false);
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenNthCalledWith(1, "account.vault_mutation_dropped", { reason: "signed_out" });
    expect(logger.warn).toHaveBeenNthCalledWith(2, "account.vault_mutation_dropped", { reason: "signed_out" });
  });

  it("A1: rejects set and remove when the expected owner differs", () => {
    const store = makeStore();

    expect(store.set("all", "provider_key", "blocked", "must-not-persist", {
      expectedAccountUserId: "user_grace",
    })).toBe(false);
    expect(store.remove("all", "provider_key", "blocked", {
      expectedAccountUserId: "user_grace",
    })).toBe(false);

    expect(store.get("all", "provider_key", "blocked")).toBeNull();
    expect(fs.existsSync(store.cachePathForTests())).toBe(false);
  });

  it("drops a mutation when the owner changes during its entry checks", () => {
    let reads = 0;
    const logger = { info: vi.fn(), warn: vi.fn() };
    const store = createAccountVaultStore({
      adeDir,
      relay: relay as unknown as AccountVaultRelay,
      getAccountUserId: () => {
        reads += 1;
        if (reads === 2) accountUserId = "user_grace";
        return accountUserId;
      },
      logger,
    });

    expect(store.set("all", "provider_key", "blocked", "must-not-persist")).toBe(false);

    expect(fs.existsSync(store.cachePathForTests())).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith("account.vault_mutation_dropped", { reason: "owner_changed" });
  });

  it("keeps the same key apart across kinds and scopes", () => {
    const store = makeStore();
    store.set("all", "provider_key", "linear", "a-key");
    store.set("all", "integration", "linear", "an-oauth-token");
    store.set("repo:github.com/arul28/ade", "integration", "linear", "a-repo-token");

    expect(store.get("all", "provider_key", "linear")).toBe("a-key");
    expect(store.get("all", "integration", "linear")).toBe("an-oauth-token");
    expect(store.get("repo:github.com/arul28/ade", "integration", "linear")).toBe("a-repo-token");
  });

  it("keeps the ready tick for local follow-up while the vault mark holds, without pulling", async () => {
    vi.useFakeTimers();
    try {
      const user = "user_vault_marks";
      accountUserId = user;
      const store = makeStore();
      const ticks: string[] = [];
      const stop = store.startPeriodicSync(30_000, (status) => ticks.push(status));
      recordAccountChangeMarks(user, { settings: null, vault: "2026-10-07T12:00:00.000Z" });
      await vi.advanceTimersByTimeAsync(0);
      expect(relay.getAccountVault).toHaveBeenCalledTimes(1);
      expect(ticks).toEqual(["ready"]);

      for (let beat = 0; beat < 3; beat += 1) {
        recordAccountChangeMarks(user, { settings: "s-moved", vault: "2026-10-07T12:00:00.000Z" });
        await vi.advanceTimersByTimeAsync(30_000);
      }
      // A settings change does not pull the vault, and every tick still says ready.
      expect(relay.getAccountVault).toHaveBeenCalledTimes(1);
      expect(ticks).toEqual(["ready", "ready", "ready", "ready"]);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  // A secret saved on one machine is wanted on the next one now: the write
  // must not sit in the queue until the 30-second tick.
  it("uploads a local write within a moment and reports it pending until it lands", async () => {
    vi.useFakeTimers();
    try {
      const store = makeStore();
      const stop = store.startPeriodicSync(30_000);
      store.set("repo:github.com/acme/app", "project_secret", "STRIPE_KEY", "sk-1");
      expect(store.pendingKeys("repo:github.com/acme/app", "project_secret")).toEqual(["STRIPE_KEY"]);
      expect(store.pendingKeys("repo:github.com/acme/other", "project_secret")).toEqual([]);

      await vi.advanceTimersByTimeAsync(1_000);

      expect(relay.putAccountVault).toHaveBeenCalledTimes(1);
      expect(relay.putAccountVault.mock.calls[0]?.[0]).toEqual([
        expect.objectContaining({ key: "STRIPE_KEY", value: "sk-1" }),
      ]);
      expect(store.pendingKeys("repo:github.com/acme/app", "project_secret")).toEqual([]);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers a read-path sync from the cache while it is fresh and asks the account once it is not", async () => {
    vi.useFakeTimers();
    try {
      const store = makeStore();
      await expect(store.sync()).resolves.toBe("ready");
      expect(relay.getAccountVault).toHaveBeenCalledTimes(1);

      await expect(store.sync({ maxAgeMs: 10_000 })).resolves.toBe("ready");
      expect(relay.getAccountVault).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(10_001);
      await expect(store.sync({ maxAgeMs: 10_000 })).resolves.toBe("ready");
      expect(relay.getAccountVault).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // A relay that refused (its daily budget, a rate limit) must not get the
  // same request again from every write and every agent read on every machine.
  it("holds writes and read-path syncs during a 429 backoff, but not an explicit sync or another account", async () => {
    vi.useFakeTimers();
    try {
      relay.putAccountVault.mockRejectedValue(
        new PushRelayRequestError("putAccountVault", 429, "relay daily budget reached"),
      );
      const store = makeStore();
      const stop = store.startPeriodicSync(30_000);
      store.set("all", "provider_key", "anthropic", "sk-1");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(relay.putAccountVault).toHaveBeenCalledTimes(1);

      store.set("all", "provider_key", "openai", "sk-2");
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(store.sync({ maxAgeMs: 0 })).resolves.toBe("failed");
      expect(relay.putAccountVault).toHaveBeenCalledTimes(1);

      // A person asking explicitly still gets an attempt.
      await expect(store.sync()).resolves.toBe("failed");
      expect(relay.putAccountVault).toHaveBeenCalledTimes(2);

      // The backoff belongs to the account that earned it.
      relay.putAccountVault.mockResolvedValue({ updatedAt: "2026-09-16T00:00:00.000Z" });
      accountUserId = "user_someone_else";
      await expect(store.sync({ maxAgeMs: 0 })).resolves.toBe("ready");
      expect(relay.getAccountVault).toHaveBeenCalled();
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("pulls on the next tick after a purge, instead of reporting the emptied vault ready", async () => {
    vi.useFakeTimers();
    try {
      const user = "user_vault_purge";
      accountUserId = user;
      const store = makeStore();
      // Each "ready" records how many pulls had happened when it was reported.
      const readyAfterPulls: number[] = [];
      const stop = store.startPeriodicSync(30_000, (status) => {
        if (status === "ready") readyAfterPulls.push(relay.getAccountVault.mock.calls.length);
      });
      const mark = { settings: null, vault: "2026-10-07T15:00:00.000Z" };
      recordAccountChangeMarks(user, mark);
      await vi.advanceTimersByTimeAsync(0);
      expect(relay.getAccountVault).toHaveBeenCalledTimes(1);

      store.purge();
      const readyBeforePurge = readyAfterPulls.length;
      recordAccountChangeMarks(user, mark);
      await vi.advanceTimersByTimeAsync(30_000);

      // The tick after a purge goes back to the relay from the beginning.
      expect(relay.getAccountVault).toHaveBeenCalledTimes(2);
      expect(relay.getAccountVault).toHaveBeenLastCalledWith({ since: null });
      // No "ready" after the purge is reported before the purged vault was pulled again.
      const readyAfterPurge = readyAfterPulls.slice(readyBeforePurge);
      expect(readyAfterPurge.length).toBeGreaterThan(0);
      expect(readyAfterPurge.every((pulls) => pulls >= 2)).toBe(true);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps ticking and notifying when a sync listener throws", async () => {
    vi.useFakeTimers();
    try {
      const user = "user_vault_throwing_listener";
      accountUserId = user;
      const store = makeStore();
      const heard: string[] = [];
      const stopThrowing = store.startPeriodicSync(30_000, () => {
        throw new Error("listener bug");
      });
      const stopListening = store.startPeriodicSync(30_000, (status) => heard.push(status));
      const mark = { settings: null, vault: "2026-10-07T16:00:00.000Z" };
      recordAccountChangeMarks(user, mark);
      await vi.advanceTimersByTimeAsync(0);
      for (let beat = 0; beat < 2; beat += 1) {
        recordAccountChangeMarks(user, mark);
        await vi.advanceTimersByTimeAsync(30_000);
      }
      // The pull and both skipped ticks still reached the healthy listener.
      expect(relay.getAccountVault).toHaveBeenCalledTimes(1);
      expect(heard).toEqual(["ready", "ready", "ready"]);
      stopThrowing();
      stopListening();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does nothing at all when signed out", async () => {
    accountUserId = null;
    await makeStore().sync();

    expect(relay.putAccountVault).not.toHaveBeenCalled();
    expect(relay.getAccountVault).not.toHaveBeenCalled();
  });
  it("keeps a delete the relay reports, and lets the key come back when it is written again", async () => {
    const store = makeStore();
    store.set("all", "provider_key", "anthropic", "sk-live-abc");
    relay.getAccountVault.mockResolvedValueOnce({
      items: [{ ...item("anthropic", null, "2026-09-17T00:00:00.000Z"), deleted: true, writerDeviceId: null }],
      cursor: null,
      truncated: false,
    });

    await store.sync();

    // The tombstone is the only evidence a delete happened, and a value row
    // cannot carry it: it has to survive the pull to reach the consumer.
    expect(store.get("all", "provider_key", "anthropic")).toBeNull();
    expect(store.list("all")).toEqual([
      expect.objectContaining({ key: "anthropic", deleted: true, readable: false }),
    ]);

    // Writing the key again is what un-deletes it.
    expect(store.set("all", "provider_key", "anthropic", "sk-live-xyz")).toBe(true);
    expect(store.get("all", "provider_key", "anthropic")).toBe("sk-live-xyz");
    expect(store.list("all")).toEqual([
      expect.objectContaining({ key: "anthropic", readable: true }),
    ]);
  });

  it("does not let a stale tombstone erase a value written after it", async () => {
    const store = makeStore();
    store.set("all", "provider_key", "anthropic", "sk-live-abc");
    relay.getAccountVault.mockResolvedValueOnce({
      items: [{ ...item("anthropic", null, "2020-01-01T00:00:00.000Z"), deleted: true, writerDeviceId: null }],
      cursor: null,
      truncated: false,
    });

    await store.sync();

    expect(store.get("all", "provider_key", "anthropic")).toBe("sk-live-abc");
    expect(store.list("all")).toEqual([
      expect.objectContaining({ key: "anthropic", readable: true }),
    ]);
  });

  // A machine once stopped syncing for eight days: one key the relay would
  // not store failed every batch, the queue never emptied, and because the
  // upload runs before the pull it never pulled again either.
  describe("when the relay refuses or supersedes a queued write", () => {
    const MCP_KEY = "mcp/openrouter/oauth/token";
    const LANDED = "2026-09-16T00:00:00.000Z";

    it("parks the one write an older relay refuses, sends the rest, keeps pulling, and says so", async () => {
      const store = makeStore();
      store.set("all", "secret", MCP_KEY, "oauth-json");
      store.set("all", "provider_key", "anthropic", "sk-live-abc");
      // An older relay: all or nothing, so a batch with the slash key fails whole.
      relay.putAccountVault.mockImplementation(async (items: Array<{ key: string }>) => {
        if (items.some((entry) => entry.key.includes("/"))) throw new PushRelayRequestError("putAccountVault", 400, "invalid item");
        return { updatedAt: LANDED };
      });
      relay.getAccountVault.mockResolvedValue({
        items: [item("openai", "from-another-machine", "2026-09-16T00:00:01.000Z")],
        cursor: null,
        truncated: false,
      });

      expect(await store.sync()).toBe("ready");

      const sent = relay.putAccountVault.mock.calls.flatMap(([items]) => (items as Array<{ key: string }>).map((entry) => entry.key));
      expect(sent).toContain("anthropic");
      expect(store.get("all", "provider_key", "openai")).toBe("from-another-machine");
      // Kept here, still owed to the account, and reported without its value.
      expect(store.get("all", "secret", MCP_KEY)).toBe("oauth-json");
      expect(store.pendingKeys("all", "secret")).toEqual([MCP_KEY]);
      const health = store.health();
      expect(health).toMatchObject({ state: "failing", parked: 1, pendingChanges: 0 });
      expect(health.lastError).toContain("invalid item");
      expect(health.lastError).not.toContain("oauth-json");

      // Parked: not resent on the next pass, but a new write of it goes at once.
      relay.putAccountVault.mockClear();
      await store.sync();
      expect(relay.putAccountVault).not.toHaveBeenCalled();
      relay.putAccountVault.mockResolvedValue({ updatedAt: LANDED });
      store.set("all", "secret", MCP_KEY, "oauth-json-2");
      await store.sync();
      expect(relay.putAccountVault).toHaveBeenCalledWith([expect.objectContaining({ key: MCP_KEY })], "this-machine");
      expect(store.health()).toMatchObject({ state: "ok", parked: 0, lastError: null });
    });

    it("keeps pulling when the account refuses writes as a whole (vault full)", async () => {
      const store = makeStore();
      store.set("all", "provider_key", "anthropic", "sk-live-abc");
      relay.putAccountVault.mockRejectedValue(new PushRelayRequestError("putAccountVault", 507, "account vault limit reached"));
      relay.getAccountVault.mockResolvedValue({
        items: [item("openai", "from-another-machine", "2026-09-16T00:00:01.000Z")],
        cursor: null,
        truncated: false,
      });

      expect(await store.sync()).toBe("failed");

      expect(store.get("all", "provider_key", "openai")).toBe("from-another-machine");
      expect(store.pendingKeys("all", "provider_key")).toEqual(["anthropic"]);
      expect(store.health()).toMatchObject({ state: "failing", pendingChanges: 1 });
      expect(store.health().lastError).toContain("507");
    });

    // A relay that checks: an eight-day-old rotating token must not replace
    // the one another machine rotated since, or every machine is signed out.
    it("drops a write the relay says a newer row replaced, and adopts that row", async () => {
      const store = makeStore();
      store.set("all", "linear_refresh_token", "default", "eight-days-old");
      relay.putAccountVault.mockResolvedValue({
        updatedAt: null,
        results: [{
          status: "stale",
          current: { ...item("default", "rotated", "2026-09-16T00:00:00.000Z"), kind: "linear_refresh_token", refreshOwner: "other-machine" },
        }],
      });

      await store.sync();

      expect(store.get("all", "linear_refresh_token", "default")).toBe("rotated");
      expect(store.list("all")).toEqual([expect.objectContaining({ key: "default", refreshOwner: "other-machine" })]);
      expect(store.pendingKeys("all", "linear_refresh_token")).toEqual([]);
      expect(relay.putAccountVault).toHaveBeenCalledWith(
        [expect.objectContaining({ key: "default", writtenAt: expect.any(String) })],
        "this-machine",
      );
    });

    // After a VAULT_ENCRYPTION_KEY rotation the account's row is unreadable,
    // the cache keeps its readable value and old revision, and a sync that
    // reads that revision again would resend the same refused write each tick.
    it("holds checked writes over a row the relay cannot open, for 1 minute and then 2, until a write lands", async () => {
      let clock = Date.parse("2026-09-16T00:00:00.000Z");
      const store = makeStore({ now: () => clock });
      store.set("all", "provider_key", "github", "readable-here");
      await store.sync();
      const unreadable = { ...item("github", null, "2026-09-16T00:00:05.000Z") };
      relay.putAccountVault.mockImplementation(async (items: unknown[]) => ({
        updatedAt: null,
        results: items.map(() => ({ status: "stale", current: unreadable })),
      }));
      const revision = () => store.list("all").find((row) => row.key === "github")!.revision;
      const checkedWrite = () => store.trySet("all", "provider_key", "github", "rotated-here", { expectedRevision: revision() });

      expect(checkedWrite()).toBe("queued");
      await store.sync();
      expect(relay.putAccountVault).toHaveBeenCalledTimes(2);

      clock += 59_000;
      expect(checkedWrite()).toBe("stale");
      clock += 2_000;
      expect(checkedWrite()).toBe("queued");
      await store.sync();
      clock += 119_000;
      expect(checkedWrite(), "the second refusal doubles the wait").toBe("stale");
      expect(relay.putAccountVault).toHaveBeenCalledTimes(3);

      // A write that reaches the account ends the hold.
      relay.putAccountVault.mockResolvedValue({ updatedAt: LANDED });
      store.set("all", "provider_key", "github", "fixed-elsewhere");
      await store.sync();
      expect(checkedWrite()).toBe("queued");
    });

    // An older relay cannot refuse it, so the store reads what changed since
    // the queued write first. A write newer than the account's row still goes.
    // A relay that refuses stale writes itself (learned before a restart) is
    // trusted with it: the local check judges by this machine's clock.
    it.each([
      { relayKind: "an older relay", perItem: false, sent: ["openai"], anthropic: "replaced-yesterday" },
      { relayKind: "a relay known to check it itself", perItem: true, sent: ["anthropic", "openai"], anthropic: "eight-days-old" },
    ])("checks an old queued write against the account before sending it to $relayKind", async ({ perItem, sent, anthropic }) => {
      const day = 24 * 60 * 60_000;
      let clock = Date.parse("2026-09-08T00:00:00.000Z");
      if (perItem) {
        relay.putAccountVault.mockImplementation(async (items: unknown[]) => ({
          updatedAt: LANDED,
          results: items.map(() => ({ status: "written" })),
        }));
      }
      const store = makeStore({ now: () => clock });
      store.set("all", "provider_key", "github", "synced-earlier");
      await store.sync();
      store.set("all", "provider_key", "anthropic", "eight-days-old");
      store.set("all", "provider_key", "openai", "still-newest");
      clock += 8 * day;
      relay.getAccountVault.mockImplementation(async (options?: { since?: string | null }) => ({
        items: options?.since === null
          ? []
          : [
            item("anthropic", "replaced-yesterday", new Date(clock - day).toISOString()),
            item("openai", "older-than-mine", new Date(clock - 9 * day).toISOString()),
          ],
        cursor: null,
        truncated: false,
      }));
      relay.putAccountVault.mockClear();
      const restarted = makeStore({ now: () => clock });
      await restarted.sync();

      const keys = relay.putAccountVault.mock.calls.flatMap(([items]) => (items as Array<{ key: string }>).map((entry) => entry.key));
      expect(keys).toEqual(sent);
      expect(restarted.get("all", "provider_key", "anthropic")).toBe(anthropic);
      expect(restarted.get("all", "provider_key", "openai")).toBe("still-newest");
    });

    it("withholds everywhere keys on a separate machine even on a pull from an older relay", async () => {
      const scope = vi.spyOn(machine, "readRelayMachineScope").mockReturnValue({ machineKey: "this-machine", keptSeparate: true });
      try {
        const store = makeStore();
        const where = { mode: "everywhere" as const, machines: [] };
        expect(store.set("all", "provider_api_key", "openai", "local-write", { where })).toBe(true);
        expect(store.get("all", "provider_api_key", "openai")).toBeNull();
        const stamp = "2026-09-18T00:00:00.000Z";
        relay.getAccountVault.mockResolvedValueOnce({
          items: [{ ...item("anthropic", "remote-key", stamp), kind: "provider_api_key", keyRevision: "first-key", where, whereAt: stamp }],
          cursor: null, truncated: false,
        });
        await store.sync();
        expect(store.get("all", "provider_api_key", "anthropic")).toBeNull();
        expect(store.list("all")).toContainEqual(expect.objectContaining({ key: "anthropic", readable: false, withheld: true, keyRevision: "first-key" }));
        const only = { mode: "only" as const, machines: ["this-machine"] };
        store.set("all", "provider_api_key", "openai", "explicit", { where: only });
        expect(store.get("all", "provider_api_key", "openai")).toBe("explicit");
      } finally {
        scope.mockRestore();
      }
    });

    it("keeps an excluded native key out of reads while its scoped upload is pending", async () => {
      const store = makeStore();
      const where = { mode: "only" as const, machines: [] };
      expect(store.set("all", "provider_api_key", "anthropic", "test-key", { where })).toBe(true);
      expect(store.get("all", "provider_api_key", "anthropic")).toBeNull();
      expect(store.list("all")).toMatchObject([{ readable: false, withheld: true, where }]);
      await store.sync();
      expect(relay.putAccountVault.mock.calls[0][0]).toMatchObject([{ key: "anthropic", value: "test-key", where }]);
    });

    it("immediately clears a locally cached MCP secret when the account marks it withheld for this machine", async () => {
      const store = makeStore();
      store.set("all", "secret", "mcp/HIGGSFIELD/oauth/token", "cached-token-value");
      await store.sync();
      expect(store.get("all", "secret", "mcp/HIGGSFIELD/oauth/token")).toBe("cached-token-value");

      relay.getAccountVault.mockResolvedValueOnce({
        items: [{
          scope: "all",
          kind: "secret",
          key: "mcp/HIGGSFIELD/oauth/token",
          value: null,
          withheld: true,
          where: { mode: "only", machines: ["other-machine"] },
          whereAt: "2026-09-18T00:00:00.000Z",
          updatedAt: "2026-09-18T00:00:00.000Z",
          writerDeviceId: null,
          refreshOwner: null,
        }],
        cursor: null,
        truncated: false,
      });
      await store.sync();
      expect(store.get("all", "secret", "mcp/HIGGSFIELD/oauth/token")).toBeNull();
      // H4: Checked writes AND checked deletes against a withheld row fail as stale.
      const withheldRev = store.list("all").find((row) => row.key === "mcp/HIGGSFIELD/oauth/token")?.revision;
      expect(store.set("all", "secret", "mcp/HIGGSFIELD/oauth/token", "overwrite", { expectedRevision: withheldRev })).toBe(false);
      expect(store.remove("all", "secret", "mcp/HIGGSFIELD/oauth/token", { expectedRevision: withheldRev })).toBe(false);

      // H7: Queuing a checked delete while our own first insert is in flight advances its base revision so it is not resurrected.
      let releasePut!: () => void;
      let remoteRow: { value: string; updatedAt: string } | null = null;
      relay.putAccountVault.mockImplementationOnce(async (items: Array<{ value: string }>) => {
        await new Promise<void>((resolve) => {
          releasePut = resolve;
        });
        remoteRow = { value: items[0]!.value, updatedAt: "2026-09-19T00:00:00.000Z" };
        return { updatedAt: remoteRow.updatedAt, results: [{ status: "written" }] };
      });
      relay.deleteAccountVaultItem.mockImplementationOnce(async (_s: string, _k: string, _key: string, opts?: { ifRevision?: string }) => {
        if (opts?.ifRevision === "absent" && remoteRow) {
          return {
            current: {
              scope: "all",
              kind: "integration",
              key: "appstore",
              value: remoteRow.value,
              updatedAt: remoteRow.updatedAt,
              writerDeviceId: "dev-1",
              refreshOwner: null,
            },
          };
        }
        remoteRow = null;
        return true;
      });
      relay.getAccountVault.mockResolvedValue({ items: [], cursor: null, truncated: false });
      expect(store.set("all", "integration", "appstore", "first-val", { expectedRevision: "absent" })).toBe(true);
      const firstSync = store.sync();
      await Promise.resolve();
      const pendingRev = store.list("all").find((row) => row.key === "appstore")?.revision;
      expect(store.remove("all", "integration", "appstore", { expectedRevision: pendingRev })).toBe(true);
      releasePut();
      await firstSync;
      await store.sync();
      expect(remoteRow).toBeNull();
      expect(store.get("all", "integration", "appstore")).toBeNull();

      // H7 (lost acknowledgment): Relay commits first insert, transport drops before client receives response,
      // and a checked delete was queued in flight; next sync recognizes our own committed row and deletes it cleanly.
      let releaseLostPut!: () => void;
      let lostRemoteRow: { value: string; updatedAt: string } | null = null;
      relay.putAccountVault.mockImplementationOnce(async (items: Array<{ value: string }>) => {
        lostRemoteRow = { value: items[0]!.value, updatedAt: "2026-09-19T00:01:00.000Z" };
        await new Promise<void>((resolve) => {
          releaseLostPut = resolve;
        });
        throw new Error("connection lost after server commit");
      });
      relay.deleteAccountVaultItem.mockImplementation(async (_s: string, _k: string, _key: string, opts?: { ifRevision?: string }) => {
        if (opts?.ifRevision !== lostRemoteRow?.updatedAt && lostRemoteRow) {
          return {
            current: {
              scope: "all",
              kind: "integration",
              key: "appstore",
              value: lostRemoteRow.value,
              updatedAt: lostRemoteRow.updatedAt,
              writerDeviceId: "this-machine",
              refreshOwner: null,
            },
          };
        }
        lostRemoteRow = null;
        return true;
      });
      expect(store.set("all", "integration", "appstore", "lost-ack-val", { expectedRevision: store.list("all").find((row) => row.key === "appstore")?.revision ?? "absent" })).toBe(true);
      const lostSync = store.sync();
      await Promise.resolve();
      const lostPendingRev = store.list("all").find((row) => row.key === "appstore")?.revision;
      expect(store.remove("all", "integration", "appstore", { expectedRevision: lostPendingRev })).toBe(true);
      releaseLostPut();
      expect(await lostSync).toBe("failed");
      expect(await store.sync()).toBe("ready");
      expect(lostRemoteRow).toBeNull();
      expect(store.get("all", "integration", "appstore")).toBeNull();

      // H9: A stale CAS conflict against an unreadable server row (`value: null`) must NOT leave
      // the rejected optimistic local write visible with a confirmed timestamp.
      relay.putAccountVault.mockResolvedValueOnce({
        updatedAt: "2026-09-19T00:02:00.000Z",
        results: [{
          status: "stale",
          current: {
            scope: "all",
            kind: "integration",
            key: "appstore",
            value: null,
            updatedAt: "2026-09-19T00:01:59.000Z",
            writerDeviceId: "other-machine",
            refreshOwner: null,
          },
        }],
      });
      expect(store.set("all", "integration", "appstore", "optimistic-key", { expectedRevision: store.list("all").find((row) => row.key === "appstore")?.revision ?? "absent" })).toBe(true);
      expect(await store.sync()).toBe("ready");
      expect(store.get("all", "integration", "appstore")).toBeNull();

      // setWhere refuses when pre-sync fails so a still-pending companion cannot upload unrestricted later.
      relay.putAccountVault.mockRejectedValueOnce(new Error("relay down"));
      relay.putAccountVaultWhere = vi.fn().mockResolvedValue("ok");
      expect(store.set("all", "integration", "appstore_teams", "pending-companion")).toBe(true);
      expect(await store.setWhere([
        { scope: "all", kind: "integration", key: "appstore" },
        { scope: "all", kind: "integration", key: "appstore_teams" },
      ], { where: { mode: "only", machines: ["m1"] } })).toBe("unavailable");
      expect(relay.putAccountVaultWhere).not.toHaveBeenCalled();

      // NEW-1: When `appstore` is queued before `appstore_teams` and `appstore` is rejected,
      // `appstore_teams` is also rejected in the same pass rather than running alone next sync.
      relay.putAccountVault.mockResolvedValueOnce({
        updatedAt: "2026-09-19T00:03:00.000Z",
        results: [{ status: "rejected", reason: "too_large" }],
      });
      const delSpy = vi.fn().mockResolvedValue(true);
      relay.deleteAccountVaultItem = delSpy;
      expect(store.set("all", "integration", "appstore", "new-primary")).toBe(true);
      expect(store.remove("all", "integration", "appstore_teams")).toBe(true);
      expect(await store.sync()).toBe("ready");
      expect(delSpy).not.toHaveBeenCalled();
      expect(store.parkedKeys("all", "integration")).toContain("appstore_teams");
      expect(await store.sync()).toBe("ready");
      expect(delSpy).not.toHaveBeenCalled();
    });
  });
});
