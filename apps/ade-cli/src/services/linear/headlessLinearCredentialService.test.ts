import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ACCOUNT_VAULT_NO_REVISION } from "../../../../desktop/src/shared/types/accountVault";
import { EncryptedFileCredentialStore } from "../credentials/credentialStore";
import { findProjectHome } from "../projects/projectHome";
import { openLocalProjectHome } from "../projects/projectRegistry";
import { createHeadlessLinearCredentialService } from "./headlessLinearCredentialService";

const OLD = "repo:github.com/acme/app";
const NEW = "repo:github.com/acme/renamed";
const FORK = "repo:github.com/someone/app";

/** DAEX's home on a computer that proved both addresses of a renamed repository. */
function homeOfRenamedRepository(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ade-headless-linear-home-"));
  const project = (id: string, repoId: number, repoKey: string, aliases: string[]) => ({
    id, host: "github.com", repoId, repoKey, owner: "x", name: "x", defaultBranch: null, addedAt: 0, removedAt: null, mergedInto: null, aliases, copies: [],
  });
  const found = (repoId: number) => ({ status: "found", repoId, checkedAt: Date.now() - 60_000, foundAt: Date.now() - 60_000, failures: 0, nextAt: Date.now() + 3_600_000 });
  fs.writeFileSync(path.join(home, "account-projects.json"), JSON.stringify({
    version: 1, userId: "user_ada", cursor: 4,
    projects: { ap_1: project("ap_1", 42, NEW, [OLD, NEW]), ap_2: project("ap_2", 99, FORK, [FORK]) },
    firstFill: null, fills: {}, published: null, publishFailures: null, mainCheckouts: [],
    repoLookups: { [OLD]: found(42), [NEW]: found(42), [FORK]: found(99) },
  }));
  return home;
}

describe("headless Linear credential service", () => {
  it("adopts the project's vault connection, so a second machine is connected without signing in", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-headless-linear-vault-"));
    const adeDir = path.join(projectRoot, ".ade");
    fs.mkdirSync(path.join(projectRoot, ".git"), { recursive: true });
    fs.writeFileSync(path.join(projectRoot, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/acme/app.git\n');
    const scope = "repo:github.com/acme/app";
    const vault = {
      list: vi.fn(async () => ({
        ok: true as const,
        value: [{ scope, kind: "integration", key: "linear", value: null, updatedAt: "2026-09-16T00:00:00.000Z", refreshOwner: "other-device" }],
      })),
      get: vi.fn(async () => ({
        ok: true as const,
        value: JSON.stringify({ v: 1, authMode: "oauth", token: "remote-access", refreshToken: "remote-refresh-token", expiresAt: "2026-12-01T00:00:00.000Z" }),
      })),
      set: vi.fn(async () => ({ ok: true as const, value: null })),
      remove: vi.fn(async () => ({ ok: true as const, value: null })),
      sync: vi.fn(async () => ({ ok: true as const, value: null })),
    };
    const service = createHeadlessLinearCredentialService({
      adeDir,
      getAccountVault: () => vault,
      getAccountUserId: () => "user_ada",
      getDeviceId: () => "this-device",
    });
    try {
      await service.hydrateFromVault();

      expect(vault.get).toHaveBeenCalledWith(scope, "integration", "linear");
      expect(service.getToken()).toBe("remote-access");
      expect(service.getRefreshToken()).toBe("remote-refresh-token");
      expect(service.getRefreshTokenProvenance()).toEqual({
        source: "account",
        accountUserId: "user_ada",
      });
      expect(service.getStatus().authMode).toBe("oauth");
      expect(new EncryptedFileCredentialStore({ secretsDir: path.join(adeDir, "secrets") })
        .getSync("linear.authMode.v1"))
        .toBe("oauth");
      expect(vault.set).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  // acme/app became acme/renamed after the connection was saved: the account's
  // list holds both addresses under one repository id, and this computer proved both.
  it.each([
    { label: "a checkout of the renamed repository adopts it", origin: "https://github.com/acme/renamed.git", adopts: true },
    { label: "a fork with the same name never does", origin: "https://github.com/someone/app.git", adopts: false },
  ])("a repository's Linear connection follows a rename: $label", async ({ origin, adopts }) => {
    const home = homeOfRenamedRepository();
    vi.stubEnv("ADE_HOME", home);
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-headless-linear-renamed-"));
    fs.mkdirSync(path.join(projectRoot, ".git"), { recursive: true });
    fs.writeFileSync(path.join(projectRoot, ".git", "config"), `[remote "origin"]
	url = ${origin}
`);
    const vault = {
      // The connection sits under the old address only.
      list: vi.fn(async (scope: string) => ({
        ok: true as const,
        value: scope === OLD ? [{ scope, kind: "integration", key: "linear", value: null, updatedAt: "2026-09-16T00:00:00.000Z", refreshOwner: "other-device" }] : [],
      })),
      get: vi.fn(async () => ({
        ok: true as const,
        value: JSON.stringify({ v: 1, authMode: "oauth", token: "remote-access", refreshToken: "remote-refresh-token", expiresAt: "2026-12-01T00:00:00.000Z" }),
      })),
      set: vi.fn(async () => ({ ok: true as const, value: null })),
      remove: vi.fn(async () => ({ ok: true as const, value: null })),
      sync: vi.fn(async () => ({ ok: true as const, value: null })),
    };
    const service = createHeadlessLinearCredentialService({
      adeDir: path.join(projectRoot, ".ade"),
      getAccountVault: () => vault,
      getAccountUserId: () => "user_ada",
      getDeviceId: () => "this-device",
    });
    try {
      await service.hydrateFromVault();
      expect(service.getStatus().authMode === "oauth" && service.getRefreshToken() === "remote-refresh-token").toBe(adopts);
      expect((vault.get.mock.calls as unknown as Array<[string]>).some(([scope]) => scope === OLD)).toBe(adopts);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("follows a renewal and a sign-out that another process makes", async () => {
    const adeDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ade-headless-linear-sibling-")), ".ade");
    const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
    const signedIn = createHeadlessLinearCredentialService({ adeDir });
    const sibling = createHeadlessLinearCredentialService({ adeDir });
    signedIn.setOAuthToken({ accessToken: "access-1", refreshToken: "refresh-1", expiresAt: at(1) });
    const reader = createHeadlessLinearCredentialService({ adeDir });
    // The sibling spends the refresh token first, so Linear refuses the reader's exchange.
    vi.stubGlobal("fetch", vi.fn(async () => {
      sibling.setOAuthToken({ accessToken: "access-2", refreshToken: "refresh-2", expiresAt: at(24 * 60) });
      return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
    }));
    try {
      await reader.ensureFreshToken();
      await signedIn.ensureFreshToken();
      expect([reader.getToken(), signedIn.getToken()]).toEqual(["access-2", "access-2"]);
      expect(reader.getRefreshToken()).toBe("refresh-2");

      sibling.clearToken();
      for (const other of [reader, signedIn]) {
        await other.ensureFreshToken();
        expect(other.getToken()).toBeNull();
        expect(other.getStatus()).toMatchObject({ tokenStored: false, authMode: null });
      }
    } finally {
      vi.unstubAllGlobals();
      fs.rmSync(path.dirname(adeDir), { recursive: true, force: true });
    }
  });

  describe("when the store refuses a change", () => {
    const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

    /** A repository, the account's vault that every service of it shares, and Linear, which spends a refresh token once. */
    const setUp = (account = true) => {
      const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-headless-linear-refused-"));
      fs.mkdirSync(path.join(projectRoot, ".git"), { recursive: true });
      fs.writeFileSync(path.join(projectRoot, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/acme/app.git\n');
      let saved: { value: string; refreshOwner: string | null } | null = null;
      const done = { ok: true as const, value: null };
      const vault = {
        list: vi.fn(async (scope: string) => ({
          ok: true as const,
          value: saved && scope !== "all"
            ? [{ scope, kind: "integration", key: "linear", value: null, updatedAt: at(-60), refreshOwner: saved.refreshOwner }]
            : [],
        })),
        get: vi.fn(async () => ({ ok: true as const, value: saved?.value ?? null })),
        set: vi.fn(async (_scope: string, _kind: string, _key: string, value: string, options?: { refreshOwner?: string | null }) => {
          saved = { value, refreshOwner: options?.refreshOwner ?? null };
          return done;
        }),
        remove: vi.fn(async () => {
          saved = null;
          return done;
        }),
        sync: vi.fn(async () => done),
      };
      const spent = new Set<string>();
      const linear = vi.fn(async (_url: string, init?: RequestInit) => {
        const sent = new URLSearchParams(String(init?.body)).get("refresh_token") ?? "";
        if (spent.has(sent)) return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
        spent.add(sent);
        const turn = spent.size + 1;
        return new Response(JSON.stringify({ access_token: `access-${turn}`, refresh_token: `refresh-${turn}`, expires_in: 86_399 }));
      });
      vi.stubGlobal("fetch", linear);
      return {
        root: projectRoot,
        vault,
        linear,
        start: () => createHeadlessLinearCredentialService({
          adeDir: path.join(projectRoot, ".ade"),
          getAccountVault: () => vault as never,
          getAccountUserId: () => (account ? "user_ada" : null),
          getDeviceId: () => "this-device",
        }),
        cleanUp: () => {
          vi.restoreAllMocks();
          vi.unstubAllGlobals();
          fs.rmSync(projectRoot, { recursive: true, force: true });
        },
      };
    };
    /** The disk is full after `room` more writes. */
    const fillDisk = (room: number) => {
      const store = EncryptedFileCredentialStore.prototype as unknown as { writeAll(values: Record<string, string>): void };
      const write = store.writeAll;
      return vi.spyOn(store, "writeAll").mockImplementation(function (this: typeof store, values) {
        if (room-- <= 0) throw new Error("ENOSPC: no space left on device");
        write.call(this, values);
      });
    };

    it.each([
      { next: "a new process starts", account: true },
      { next: "the account syncs", account: true },
      { next: "the store works again", account: false },
    ] as const)("keeps a renewed connection when $next (account: $account)", async ({ next, account }) => {
      const { vault, linear, start, cleanUp } = setUp(account);
      try {
        const service = start();
        service.setOAuthToken({ accessToken: "access-1", refreshToken: "refresh-1", expiresAt: at(1) });
        const fullDisk = fillDisk(0);
        await expect(service.ensureFreshToken()).rejects.toThrow("ENOSPC");
        await service.ensureFreshToken();
        await service.hydrateFromVault();
        expect([service.getToken(), service.getRefreshToken()]).toEqual(["access-2", "refresh-2"]);
        fullDisk.mockRestore();
        const restarted = start();
        if (next === "the store works again") await service.ensureFreshToken();
        if (next === "a new process starts") {
          // The disk still holds the spent token, and the new process sends it. That ends nothing in the account.
          await restarted.ensureFreshToken();
          expect(vault.remove).not.toHaveBeenCalled();
          linear.mockClear();
          await restarted.hydrateFromVault();
        } else {
          expect(linear).toHaveBeenCalledTimes(1);
          linear.mockClear();
        }
        if (next === "the account syncs") {
          // The account has no copy, so this one becomes it.
          await vault.remove();
          vault.remove.mockClear();
          await service.hydrateFromVault();
          expect((await vault.get()).value).toContain("refresh-2");
        }
        await restarted.ensureFreshToken();
        expect([restarted.getToken(), restarted.getRefreshToken()]).toEqual(["access-2", "refresh-2"]);
        expect(linear).not.toHaveBeenCalled();
        expect(vault.remove).not.toHaveBeenCalled();
      } finally {
        cleanUp();
      }
    });

    it.each([
      { signOut: "clearToken", room: 0, account: null },
      { signOut: "clearToken", room: 1, account: null },
      { signOut: "purgeAccountCredentials", room: 0, account: "access-1" },
      { signOut: "purgeAccountCredentials", room: 1, account: "access-1" },
    ] as const)("does not sign in again after $signOut with room for $room writes", async ({ signOut, room, account }) => {
      const { vault, linear, start, cleanUp } = setUp();
      try {
        await vault.set("", "", "", JSON.stringify({ v: 1, authMode: "oauth", token: "access-1", refreshToken: "refresh-1", expiresAt: at(-1) }), { refreshOwner: "this-device" });
        const service = start();
        await service.hydrateFromVault();
        expect(service.getToken()).toBe("access-1");
        const signedOut = async () => {
          await service.ensureFreshToken();
          expect([service.getToken(), service.getRefreshToken()]).toEqual([null, null]);
          expect(service.getStatus()).toMatchObject({ tokenStored: false, authMode: null, refreshTokenStored: false });
        };
        const fullDisk = fillDisk(room);
        expect(() => service[signOut]()).toThrow("ENOSPC");
        await signedOut();
        await service.hydrateFromVault();
        await signedOut();
        fullDisk.mockRestore();
        await signedOut();
        expect(start().getRefreshToken()).toBeNull();
        expect(linear).not.toHaveBeenCalled();
        // The account's own copy stays only when this computer left the account.
        await service.hydrateFromVault();
        expect([service.getToken(), start().getToken()]).toEqual([account, account]);
      } finally {
        cleanUp();
      }
    });

    it.each(["clearToken", "purgeAccountCredentials"] as const)("does not sign in again after %s while the drive is away", async (signOut) => {
      const { root, vault, linear, start, cleanUp } = setUp();
      try {
        await vault.set("", "", "", JSON.stringify({ v: 1, authMode: "oauth", token: "access-1", refreshToken: "refresh-1", expiresAt: at(-1) }), { refreshOwner: "this-device" });
        const service = start();
        await service.hydrateFromVault();
        fs.renameSync(root, `${root}-away`);
        if (signOut === "clearToken") expect(() => service.clearToken()).toThrow("isn't there");
        else service.purgeAccountCredentials();
        const away = [service.getToken(), service.getRefreshToken()];
        fs.renameSync(`${root}-away`, root);
        await service.ensureFreshToken();
        expect([away, [service.getToken(), start().getRefreshToken()]]).toEqual([[null, null], [null, null]]);
        expect(linear).not.toHaveBeenCalled();
      } finally {
        cleanUp();
      }
    });

    it.each(["clearToken", "purgeAccountCredentials"] as const)("a renewal does not undo %s during the exchange", async (signOut) => {
      const { vault, linear, start, cleanUp } = setUp();
      try {
        await vault.set("", "", "", JSON.stringify({ v: 1, authMode: "oauth", token: "access-1", refreshToken: "refresh-1", expiresAt: at(-1) }), { refreshOwner: "this-device" });
        const service = start();
        await service.hydrateFromVault();
        vault.set.mockClear();
        linear.mockImplementation(async () => {
          service[signOut]();
          return new Response(JSON.stringify({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 86_399 }));
        });
        await service.ensureFreshToken();
        expect(linear).toHaveBeenCalledTimes(1);
        expect([service.getToken(), start().getToken()]).toEqual([null, null]);
        expect(vault.set).not.toHaveBeenCalled();
      } finally {
        cleanUp();
      }
    });

    it.each([
      { from: "the account", token: null, refreshToken: null },
      { from: "this computer, with a refresh token of the account", token: "access-1", refreshToken: null },
      { from: "this computer", token: "access-2", refreshToken: "refresh-2" },
    ])("a DAEX sign-out during the exchange, with the drive away, ends only what came from the account: $from", async ({ from, token, refreshToken }) => {
      const { root, vault, linear, start, cleanUp } = setUp();
      try {
        const service = start();
        if (from === "this computer") service.setOAuthToken({ accessToken: "access-1", refreshToken: "refresh-1", expiresAt: at(-1) });
        else {
          await vault.set("", "", "", JSON.stringify({ v: 1, authMode: "oauth", token: "access-1", refreshToken: "refresh-1", expiresAt: at(-1) }), { refreshOwner: "this-device" });
          await service.hydrateFromVault();
        }
        if (from.includes("with a refresh token")) {
          new EncryptedFileCredentialStore({ secretsDir: path.join(root, ".ade", "secrets"), projectRoot: root })
            .setSync("linear.credentialProvenance.v1", JSON.stringify({ "linear.refreshToken.v1": { source: "account", accountUserId: "user_ada" } }));
        }
        vault.set.mockClear();
        linear.mockImplementation(async () => {
          fs.renameSync(root, `${root}-away`);
          service.purgeAccountCredentials();
          return new Response(JSON.stringify({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 86_399 }));
        });
        const renewal = service.ensureFreshToken();
        // Only a renewal that must be kept reports that the store did not take it.
        if (from === "this computer") await expect(renewal).rejects.toThrow("isn't there");
        else {
          await renewal;
          expect(vault.set).not.toHaveBeenCalled();
        }
        fs.renameSync(`${root}-away`, root);
        // The next request finishes the purge, or saves the renewal.
        await service.ensureFreshToken();
        expect(linear).toHaveBeenCalledTimes(1);
        expect([service.getToken(), service.getRefreshToken()]).toEqual([token, refreshToken]);
        expect([start().getToken(), start().getRefreshToken()]).toEqual([token, refreshToken]);
      } finally {
        cleanUp();
      }
    });

    it("does not put a refused sign-in over a newer one of the account", async () => {
      const { vault, start, cleanUp } = setUp();
      try {
        const service = start();
        const fullDisk = fillDisk(0);
        expect(() => service.setOAuthToken({ accessToken: "access-refused", refreshToken: "refresh-refused", expiresAt: at(600) })).toThrow("ENOSPC");
        await vault.set("", "", "", JSON.stringify({ v: 1, authMode: "oauth", token: "access-other", refreshToken: "refresh-other", expiresAt: at(600) }), { refreshOwner: "other-device" });
        fullDisk.mockRestore();
        await service.hydrateFromVault();
        await service.ensureFreshToken();
        expect((await vault.get()).value).toContain("access-other");
      } finally {
        cleanUp();
      }
    });

    it.each(["clearToken", "setToken"] as const)("does not undo another process's sign-in with an older refused %s", async (change) => {
      const { root, start, cleanUp } = setUp(false);
      try {
        const service = start();
        service.setToken("lin_first");
        fs.renameSync(root, `${root}-away`);
        expect(() => (change === "clearToken" ? service.clearToken() : service.setToken("lin_refused"))).toThrow("isn't there");
        fs.renameSync(`${root}-away`, root);
        start().setToken("lin_newer");
        await service.ensureFreshToken();
        expect([service.getToken(), start().getToken()]).toEqual(["lin_newer", "lin_newer"]);
      } finally {
        cleanUp();
      }
    });
  });

  describe("with an account that other computers use", () => {
    /** A renamed repository whose connection is in the account under both addresses. This computer has it from there. */
    const setUp = async (owner = "other-device") => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const home = homeOfRenamedRepository();
      vi.stubEnv("ADE_HOME", home);
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-headless-linear-owed-"));
      fs.mkdirSync(path.join(root, ".git"));
      fs.writeFileSync(path.join(root, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/acme/renamed.git\n');
      openLocalProjectHome(root, null);
      /** `absent`: what a computer knows while `userId` is null. `uploads`: false while the writes of this computer wait for their upload. `clockAhead`: how far this computer's clock is before the account's. */
      const account = { userId: "user_ada" as string | null, absent: undefined as string | null | undefined, takesRemovals: true, takesSignIns: true as boolean | string, uploads: true, clockAhead: 0, sync: (_options?: { maxAgeMs?: number }): "ready" | null => null };
      const items = new Map<string, { value: string | null; refreshOwner: string | null; updatedAt: string; revision: string }>();
      const save = (scope: string, value: string | null, refreshOwner: string | null = null, revision = `r${items.size}-${Date.now()}`) => {
        items.set(scope, { value, refreshOwner, updatedAt: new Date(Date.now() - account.clockAhead).toISOString(), revision });
        return { ok: true as const, value: null };
      };
      const connection = (turn: number) => JSON.stringify({ v: 1, authMode: "oauth", token: `access-${turn}`, refreshToken: `refresh-${turn}`, expiresAt: new Date(Date.now() - 60_000).toISOString() });
      const vault = {
        list: async (scope: string) => {
          const item = items.get(scope);
          return { ok: true as const, value: item ? [{ ...item, scope, kind: "integration", key: "linear", value: null, deleted: item.value === null }] : [] };
        },
        get: async (scope: string) => ({ ok: true as const, value: items.get(scope)?.value ?? null }),
        set: async (scope: string, _kind: string, _key: string, value: string, options?: { refreshOwner?: string | null; expectedRevision?: string }) => {
          if (account.takesSignIns !== true && account.takesSignIns !== scope) return { ok: false as const, message: "offline" };
          if (options?.expectedRevision && options.expectedRevision !== (items.get(scope)?.revision ?? ACCOUNT_VAULT_NO_REVISION)) return { ok: false as const, rejected: true, stale: true, message: "stale" };
          return account.uploads ? save(scope, value, options?.refreshOwner) : save(scope, value, options?.refreshOwner, `local:${items.size}`);
        },
        remove: async (scope: string, _kind: string, _key: string, options?: { expectedAccountUserId?: string; expectedRevision?: string }) => {
          if (!account.takesRemovals || options?.expectedAccountUserId !== account.userId) return { ok: false as const, message: "offline" };
          if (options?.expectedRevision && options.expectedRevision !== items.get(scope)?.revision) return { ok: false as const, rejected: true, stale: true, message: "stale" };
          return account.uploads ? save(scope, null) : save(scope, null, null, `local:${items.size}`);
        },
        sync: async (options?: { maxAgeMs?: number }) => ({ ok: true as const, value: account.sync(options) }),
      };
      const linear = vi.fn(async () => new Response(JSON.stringify({ access_token: "access-9", refresh_token: "refresh-9", expires_in: 86_399 })));
      vi.stubGlobal("fetch", linear);
      const start = () => createHeadlessLinearCredentialService({
        adeDir: path.join(root, ".ade"),
        getAccountVault: () => vault as never,
        getAccountUserId: () => account.userId,
        getAbsentAccountUserId: () => account.absent,
        getDeviceId: () => "this-device",
      });
      save(OLD, connection(1), owner);
      save(NEW, connection(1), owner);
      const service = start();
      await service.hydrateFromVault();
      expect(service.getToken()).toBe("access-1");
      vi.advanceTimersByTime(1_000);
      return {
        root, home, account, items, save, connection, linear, start, service,
        /** What each address of the account has. */
        saved: () => [OLD, NEW].map((scope) => items.get(scope)?.value ?? null),
        /** All tries of the writes that run now. */
        allTries: () => vi.advanceTimersByTimeAsync(20_000),
        cleanUp: () => {
          vi.useRealTimers();
          vi.unstubAllEnvs();
          vi.unstubAllGlobals();
          for (const dir of [root, home]) fs.rmSync(dir, { recursive: true, force: true });
        },
      };
    };

    it.each([
      { state: "the session expired", owner: "other-device" },
      { state: "the vault lost the item", owner: "other-device" },
      { state: "the session expired", owner: "this-device" },
    ])("does not spend the shared refresh token while $state (it came from $owner)", async ({ state, owner }) => {
      const { account, items, linear, service, allTries, cleanUp } = await setUp(owner);
      try {
        if (state === "the session expired") Object.assign(account, { userId: null, absent: "user_ada" });
        else items.clear();
        await service.ensureFreshToken({ force: true });
        expect(linear).not.toHaveBeenCalled();
        expect(service.getRefreshToken()).toBe("refresh-1");
        // The account also has a connection made here from its publish on, so that one waits too.
        const signIn = () => service.setOAuthToken({ accessToken: "access-own", refreshToken: "refresh-own", expiresAt: new Date(Date.now() - 1).toISOString() });
        account.userId = "user_ada";
        signIn();
        await allTries();
        Object.assign(account, { userId: null, absent: "user_ada" });
        await service.ensureFreshToken();
        expect(linear).not.toHaveBeenCalled();
        // One that no account got needs nobody's answer.
        signIn();
        await service.ensureFreshToken();
        expect([linear.mock.calls.length, service.getToken()]).toEqual([1, "access-9"]);
      } finally {
        cleanUp();
      }
    });

    it.each(["the account did not take it", "a sign-out came before the upload"])("a removal that is tried again reaches both addresses of a renamed repository: %s", async (fault) => {
      const { account, items, saved, service, allTries, cleanUp } = await setUp();
      try {
        const inAccount = new Map(items);
        if (fault.startsWith("a sign-out")) account.uploads = false;
        else account.takesRemovals = false;
        service.clearToken();
        await allTries();
        await service.hydrateFromVault();
        expect(service.getToken()).toBeNull();
        if (fault.startsWith("a sign-out")) {
          // It deletes what still waits for its upload.
          Object.assign(account, { userId: null, absent: null });
          service.purgeAccountCredentials();
          for (const [scope, item] of inAccount) items.set(scope, item);
        }
        Object.assign(account, { userId: "user_ada", takesRemovals: true, uploads: true });
        await service.hydrateFromVault();
        await allTries();
        expect([service.getToken(), saved()]).toEqual([null, [null, null]]);
      } finally {
        cleanUp();
      }
    });

    it.each([
      { then: "the same account is back", after: { userId: "user_ada" }, keeps: false },
      { then: "another computer signed in meanwhile", after: { userId: "user_ada" }, keeps: true },
      { then: "the person signs in to Linear again", after: { userId: "user_ada" }, keeps: true },
      { then: "another account signs in", after: { userId: "user_bo" }, keeps: true },
      { then: "it was a sign-out", after: { userId: "user_ada" }, keeps: true },
    ])("a disconnect while the account can't be read, and $then", async ({ then, after, keeps }) => {
      const { account, save, connection, saved, service, allTries, cleanUp } = await setUp();
      try {
        account.userId = null;
        if (then === "it was a sign-out") {
          account.absent = null;
          service.purgeAccountCredentials();
        }
        service.clearToken();
        await allTries();
        if (then === "another computer signed in meanwhile") save(NEW, connection(2), "other-device");
        if (then === "the person signs in to Linear again") service.setToken("access-2");
        Object.assign(account, after);
        for (let sync = 0; sync < 2; sync += 1) {
          await service.hydrateFromVault();
          await allTries();
        }
        const isNew = then === "another computer signed in meanwhile" || then === "the person signs in to Linear again";
        expect(service.getToken()).toBe(!keeps ? null : isNew ? "access-2" : "access-1");
        expect(saved()[1]?.includes(isNew ? "access-2" : "access-1") ?? false).toBe(keeps);
      } finally {
        cleanUp();
      }
    });

    it("a removal that is tried again leaves what is newer, or another repository's", async () => {
      const { root, account, items, save, connection, saved, service, allTries, cleanUp } = await setUp();
      const OTHER = "repo:github.com/acme/other";
      try {
        // Another computer signs in between two tries of one disconnect.
        account.takesRemovals = false;
        service.clearToken();
        vi.advanceTimersByTime(3_000);
        save(NEW, connection(2), "other-device");
        account.takesRemovals = true;
        await allTries();
        expect(saved()[1]).toContain("access-2");

        save(OTHER, connection(3), "other-device");
        vi.advanceTimersByTime(1_000);
        account.takesRemovals = false;
        service.clearToken();
        await allTries();
        fs.writeFileSync(path.join(root, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/acme/other.git\n');
        account.takesRemovals = true;
        await service.hydrateFromVault();
        await allTries();
        expect([saved(), items.get(OTHER)?.value]).toEqual([[null, null], expect.stringContaining("access-3")]);
      } finally {
        cleanUp();
      }
    });

    it("a refused copy goes from this computer only, and comes back with the owner's next turn", async () => {
      const { save, connection, saved, linear, service, cleanUp } = await setUp("this-device");
      try {
        vi.advanceTimersByTime(60_000);
        linear.mockImplementation(async () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }));
        await service.ensureFreshToken({ force: true });
        await service.hydrateFromVault();
        expect([linear.mock.calls.length, service.getToken()]).toEqual([1, null]);
        expect(saved().every((value) => value?.includes("access-1"))).toBe(true);
        // The other process of this computer had renewed it while the account could not be read.
        save(NEW, connection(2), "this-device");
        await service.hydrateFromVault();
        expect(service.getToken()).toBe("access-2");
      } finally {
        cleanUp();
      }
    });

    it.each([
      { during: "another computer signs in", madeHere: false, then: "access-2" },
      { during: "another computer signs in", madeHere: true, then: "access-2" },
      { during: "another computer disconnects", madeHere: false, then: null },
      { during: "another computer disconnects", madeHere: true, then: null },
      { during: "nothing happens", madeHere: false, then: "access-9" },
      { during: "nothing happens, and the account missed the turn before", madeHere: false, then: "access-9" },
    ])("a renewed turn replaces only the ones before it: $during (made here: $madeHere)", async ({ during, madeHere, then }) => {
      const { save, connection, saved, linear, service, allTries, cleanUp } = await setUp("this-device");
      try {
        if (madeHere) {
          service.setOAuthToken({ accessToken: "access-1", refreshToken: "refresh-1", expiresAt: new Date(Date.now() - 60_000).toISOString() });
          await allTries();
        }
        if (during.includes("missed")) {
          const older = JSON.stringify({ v: 1, authMode: "oauth", token: "access-0", refreshToken: "refresh-0", expiresAt: new Date(Date.now() - 86_400_000).toISOString() });
          for (const scope of [OLD, NEW]) save(scope, older, "this-device");
        }
        vi.advanceTimersByTime(60_000);
        linear.mockImplementation(async () => {
          if (during.startsWith("another")) for (const scope of [OLD, NEW]) save(scope, then && connection(2), "other-device");
          return new Response(JSON.stringify({ access_token: "access-9", refresh_token: "refresh-9", expires_in: 86_399 }));
        });
        await service.ensureFreshToken({ force: true });
        await service.hydrateFromVault();
        expect(linear).toHaveBeenCalledTimes(1);
        expect([service.getToken(), ...saved().map((value) => value && JSON.parse(value).token)]).toEqual([then, then, then]);
      } finally {
        cleanUp();
      }
    });

    it.each([
      "the brain finished the disconnect first",
      "the brain finished the disconnect first, and the relay gave it a later time",
      "the brain finished the disconnect first, the sign-in came then, and the relay gave the removal a later time",
      "the account did not take the sign-in at first",
      "the account did not take it, and another computer renewed the old one",
      "the process starts again before the account is back",
      "only one address of the repository took it at first",
    ])("shares a new sign-in after a disconnect when %s", async (order) => {
      const { root, account, save, connection, saved, service, start, allTries, cleanUp } = await setUp();
      try {
        const isBrainFirst = order.startsWith("the brain");
        const isAfterBrain = order.includes("came then");
        account.takesRemovals = false;
        if (isBrainFirst || order.startsWith("the process")) Object.assign(account, { userId: null, absent: "user_ada" });
        else account.takesSignIns = order.startsWith("only one") ? NEW : false;
        service.clearToken();
        vi.advanceTimersByTime(1_000);
        if (order.includes("renewed")) for (const scope of [OLD, NEW]) save(scope, connection(2), "other-device");
        vi.advanceTimersByTime(1_000);
        if (!isAfterBrain) service.setToken("lin_new");
        await allTries();
        Object.assign(account, { userId: "user_ada", takesRemovals: true, takesSignIns: true });
        if (isBrainFirst) {
          // The other process has its own store, and shares only DAEX's own folder with this one.
          const store = path.join(root, ".ade", "secrets");
          fs.renameSync(store, `${store}-desktop`);
          await start().hydrateFromVault();
          await allTries();
          expect(saved()).toEqual([null, null]);
          fs.rmSync(store, { recursive: true, force: true });
          fs.renameSync(`${store}-desktop`, store);
          if (isAfterBrain) {
            account.userId = null;
            service.setToken("lin_new");
            await allTries();
            account.userId = "user_ada";
          }
          vi.advanceTimersByTime(5_000);
          if (order.includes("relay")) for (const scope of [OLD, NEW]) save(scope, null);
        }
        const later = order.startsWith("the process") ? start() : service;
        await later.hydrateFromVault();
        await allTries();
        expect([later.getToken(), saved().every((value) => value?.includes("lin_new"))]).toEqual(["lin_new", true]);
      } finally {
        cleanUp();
      }
    });

    /** Sign-ins to Linear as the account keeps them, and as a person makes them here. */
    const apiKey = (token: string) => JSON.stringify({ v: 1, authMode: "manual", token, refreshToken: null, expiresAt: null });
    const oauth = (token: string, lasts = 86_400_000) => ({ accessToken: token, refreshToken: `${token}-refresh`, expiresAt: new Date(Date.now() + lasts).toISOString() });
    type Project = Awaited<ReturnType<typeof setUp>>;
    const signInHere = ({ service }: Project, how: string, token: string) => (how === "an API key" ? service.setToken(token) : service.setOAuthToken(oauth(token)));
    /** Another computer changes the connection. It proved both addresses. */
    const elsewhere = ({ save }: Project, value: string | null, scopes = [OLD, NEW]) => {
      vi.advanceTimersByTime(1_000);
      for (const scope of scopes) save(scope, value, value?.includes("oauth") ? "other-device" : null);
      vi.advanceTimersByTime(1_000);
    };
    const tokens = ({ saved }: Project) => saved().map((value) => value && JSON.parse(value).token);

    it.each([
      { here: "an API key", change: "signs in with an API key", synced: true },
      { here: "an API key", change: "signs in with an API key", synced: false },
      { here: "an API key", change: "signs in with OAuth", synced: true },
      { here: "an OAuth sign-in", change: "signs in with an API key", synced: true },
      { here: "an OAuth sign-in", change: "signs in with OAuth that never expires", synced: true },
      { here: "an API key", change: "disconnects", synced: true },
      { here: "an API key", change: "disconnects", synced: false },
      { here: "an OAuth sign-in", change: "disconnects", synced: true },
    ])("$here made here follows the account after the account took it: another computer $change (a sync saw it there first: $synced)", async ({ here, change, synced }) => {
      const project = await setUp();
      const { service, start, linear, allTries, cleanUp } = project;
      try {
        signInHere(project, here, "lin_here");
        await allTries();
        if (synced) await service.hydrateFromVault();
        const { accessToken, ...grant } = oauth("lin_there");
        elsewhere(project, change === "disconnects" ? null
          : change.endsWith("an API key") ? apiKey("lin_there")
            : JSON.stringify({ v: 1, authMode: "oauth", token: accessToken, ...grant, ...(change.endsWith("never expires") ? { refreshToken: null, expiresAt: null } : {}) }));
        const now = change === "disconnects" ? null : "lin_there";
        await service.hydrateFromVault();
        await allTries();
        const restarted = start();
        await restarted.hydrateFromVault();
        await allTries();
        expect([service.getToken(), restarted.getToken(), ...tokens(project)]).toEqual([now, now, now, now]);
        expect(linear).not.toHaveBeenCalled();
      } finally {
        cleanUp();
      }
    });

    it.each([
      { change: "a sign-in", later: null },
      { change: "a disconnect", later: "lin_there" },
    ])("$change on a computer whose clock is hours ahead does not undo a later change of another computer", async ({ change, later }) => {
      const project = await setUp();
      const { account, service, allTries, cleanUp } = project;
      try {
        Object.assign(account, { clockAhead: 3 * 3_600_000, sync: () => "ready" });
        if (change === "a disconnect") service.clearToken();
        else service.setToken("lin_new");
        await allTries();
        elsewhere(project, later && apiKey(later));
        for (let sync = 0; sync < 2; sync += 1) {
          await service.hydrateFromVault();
          await allTries();
        }
        expect([service.getToken(), ...tokens(project)]).toEqual([later, later, later]);
      } finally {
        cleanUp();
      }
    });

    it("work that still runs for a sign-in here does not undo the later one of another computer", async () => {
      const project = await setUp("this-device");
      const { account, linear, service, allTries, cleanUp } = project;
      try {
        // One address still tries the sign-in.
        account.takesSignIns = NEW;
        service.setOAuthToken(oauth("lin_here", 1_000));
        await vi.advanceTimersByTimeAsync(0);
        elsewhere(project, apiKey("lin_there"));
        await service.hydrateFromVault();
        account.takesSignIns = true;
        await allTries();
        expect([service.getToken(), ...tokens(project)]).toEqual(["lin_there", "lin_there", "lin_there"]);

        // A renewal waits for Linear.
        service.setOAuthToken(oauth("lin_here", 1_000));
        await allTries();
        elsewhere(project, apiKey("lin_later"));
        linear.mockImplementation(async () => {
          await service.hydrateFromVault();
          return new Response(JSON.stringify({ access_token: "access-9", refresh_token: "refresh-9", expires_in: 86_399 }));
        });
        await service.ensureFreshToken({ force: true });
        expect([linear.mock.calls.length, service.getToken(), ...tokens(project)]).toEqual([1, "lin_later", "lin_later", "lin_later"]);
      } finally {
        cleanUp();
      }
    });

    it("a turn of the grant that this computer spent does not replace the one here, also when another computer claims it", async () => {
      const project = await setUp("this-device");
      const { items, save, service, allTries, cleanUp } = project;
      try {
        service.setOAuthToken(oauth("lin_spent", 1_000));
        await allTries();
        await service.hydrateFromVault();
        const spent = items.get(NEW)!.value;
        vi.advanceTimersByTime(60_000);
        await service.ensureFreshToken({ force: true });
        expect(service.getToken()).toBe("access-9");
        for (const scope of [OLD, NEW]) save(scope, spent, "other-device");
        await service.hydrateFromVault();
        expect(service.getToken()).toBe("access-9");
      } finally {
        cleanUp();
      }
    });

    it.each([
      { fault: "a sign-out came before the upload", older: "lin_old" },
      { fault: "a sign-out came before the upload", older: null },
      { fault: "the DAEX session was expired", older: "lin_old" },
      { fault: "the DAEX session was expired", older: null },
    ])("an older item of the account never replaces a sign-in here, which reaches the account later: $fault (older: $older)", async ({ fault, older }) => {
      const project = await setUp();
      const { root, home, account, items, service, allTries, cleanUp } = project;
      try {
        elsewhere(project, older && apiKey(older));
        const inAccount = new Map(items);
        if (fault.startsWith("a sign-out")) account.uploads = false;
        else Object.assign(account, { userId: null, absent: "user_ada" });
        service.setToken("lin_new");
        await allTries();
        await service.hydrateFromVault();
        expect(fs.readFileSync(path.join(findProjectHome(root, home)!, "linear-sign-in.brain.json"), "utf8")).not.toContain("lin_");
        if (fault.startsWith("a sign-out")) {
          Object.assign(account, { userId: null, absent: null });
          service.purgeAccountCredentials();
          items.clear();
          for (const [scope, item] of inAccount) items.set(scope, item);
        }
        Object.assign(account, { userId: "user_ada", uploads: true });
        await service.hydrateFromVault();
        await allTries();
        expect([service.getToken(), ...tokens(project)]).toEqual(["lin_new", "lin_new", "lin_new"]);
      } finally {
        cleanUp();
      }
    });

    it.each(["lin_other", null])("a connection that this account never had stays on this computer (the account's item: %s)", async (token) => {
      const project = await setUp();
      const { root, account, items, service, allTries, cleanUp } = project;
      const value = token && apiKey(token);
      const OTHER = "repo:github.com/acme/other";
      const moveTo = (name: string) => fs.writeFileSync(path.join(root, ".git", "config"), `[remote "origin"]\n\turl = https://github.com/acme/${name}.git\n`);
      const stays = async (mine: string) => {
        const before = [...items].map(([scope, item]) => [scope, item.value]);
        await service.hydrateFromVault();
        await allTries();
        expect([service.getToken(), [...items].map(([scope, item]) => [scope, item.value])]).toEqual([mine, before]);
      };
      try {
        // Made while nobody was signed in, and the account's item is newer.
        Object.assign(account, { userId: null, absent: null });
        service.setToken("lin_signed_out");
        account.userId = "user_ada";
        elsewhere(project, value);
        await stays("lin_signed_out");

        // Made while the session was expired, so the account could not take it. Another computer changed the item later.
        Object.assign(account, { userId: null, absent: "user_ada" });
        service.setToken("lin_expired");
        await allTries();
        elsewhere(project, value);
        account.userId = "user_ada";
        await stays("lin_expired");

        // The first account took this one. Another account has its own.
        service.setToken("lin_ada");
        await allTries();
        await service.hydrateFromVault();
        elsewhere(project, value);
        account.userId = "user_bo";
        await stays("lin_ada");
        // Or it has none. The connection of the first account must not go there.
        const ofBo = new Map(items);
        items.clear();
        await stays("lin_ada");
        for (const [scope, item] of ofBo) items.set(scope, item);

        // The folder has another repository now, and that one has its own too.
        account.userId = "user_ada";
        moveTo("other");
        elsewhere(project, value, [OTHER]);
        await stays("lin_ada");

        // Back in the first repository and account, the newest change counts again.
        moveTo("renamed");
        await service.hydrateFromVault();
        expect(service.getToken()).toBe(token);
      } finally {
        cleanUp();
      }
    });

    /** A connection made on this computer that the account has too. */
    const madeHere = async () => {
      const project = await setUp("this-device");
      project.service.setOAuthToken({ accessToken: "access-own", refreshToken: "refresh-own", expiresAt: new Date(Date.now() - 1).toISOString() });
      await project.allTries();
      expect(project.saved().every((value) => value?.includes("access-own"))).toBe(true);
      vi.advanceTimersByTime(60_000);
      return {
        ...project,
        store: () => new EncryptedFileCredentialStore({ secretsDir: path.join(project.root, ".ade", "secrets"), projectRoot: project.root }),
        expire: () => Object.assign(project.account, { userId: null, absent: "user_ada" }),
      };
    };
    const PROVENANCE = "linear.credentialProvenance.v1";

    it.each([true, false])("a disconnect with the drive away also ends a connection made here, after a restart (the account took it: %s)", async (taken) => {
      const { root, account, saved, start, service, allTries, cleanUp } = await madeHere();
      try {
        account.takesRemovals = taken;
        fs.renameSync(root, `${root}-away`);
        expect(() => service.clearToken()).toThrow("isn't there");
        await allTries();
        const restarted = start();
        fs.renameSync(`${root}-away`, root);
        account.takesRemovals = true;
        expect(restarted.getToken()).toBeNull();
        for (let sync = 0; sync < 2; sync += 1) {
          await restarted.hydrateFromVault();
          await allTries();
        }
        expect([restarted.getToken(), start().getToken(), saved()]).toEqual([null, null, [null, null]]);
      } finally {
        cleanUp();
      }
    });

    it.each(["the list is not here yet", "the item can't be read", "it was shared before DAEX recorded that", "only its refresh token is from the account"])("a shared connection made here does not spend its token when %s", async (state) => {
      const { items, save, store, expire, linear, service, cleanUp } = await madeHere();
      try {
        if (state.startsWith("the list")) items.clear();
        if (state.startsWith("the item")) for (const scope of [OLD, NEW]) save(scope, "a newer format", "this-device");
        if (state.startsWith("it was")) {
          store().setSync(PROVENANCE, "{}");
          await service.ensureFreshToken({ force: true });
          expect(linear).toHaveBeenCalledTimes(1);
          linear.mockClear();
          expire();
        }
        if (state.startsWith("only")) {
          store().setSync(PROVENANCE, JSON.stringify({ "linear.refreshToken.v1": { source: "account", accountUserId: "user_ada" } }));
          expire();
        }
        await service.ensureFreshToken({ force: true });
        expect(linear).not.toHaveBeenCalled();
      } finally {
        cleanUp();
      }
    });

    it.each([true, false])("a sync decides about a connection made here that the account's list does not have (another computer's comes: %s)", async (comes) => {
      const { account, items, save, connection, saved, linear, service, cleanUp } = await madeHere();
      try {
        items.clear();
        account.sync = (options) => {
          // The list of a moment ago does not have it yet.
          if (comes && !options?.maxAgeMs) for (const scope of [OLD, NEW]) save(scope, connection(2), "other-device");
          return "ready";
        };
        await service.ensureFreshToken();
        const token = comes ? "access-2" : "access-9";
        expect([linear.mock.calls.length, service.getToken(), saved().every((value) => value?.includes(token))]).toEqual([comes ? 0 : 1, token, true]);
      } finally {
        cleanUp();
      }
    });

    it.each([true, false])("a disconnect that waited for the drive ends only when another process completed it (completed: %s)", async (completed) => {
      const { root, home, start, service, cleanUp } = await madeHere();
      try {
        fs.renameSync(root, `${root}-away`);
        expect(() => service.clearToken()).toThrow("isn't there");
        const sibling = start();
        fs.renameSync(`${root}-away`, root);
        if (completed) service.setToken("lin_new");
        else fs.writeFileSync(path.join(findProjectHome(root, home)!, "linear-disconnect.brain.json"), "{");
        const token = completed ? "lin_new" : null;
        expect(sibling.getToken()).toBe(token);
        await sibling.ensureFreshToken();
        expect([sibling.getToken(), start().getToken()]).toEqual([token, token]);
      } finally {
        cleanUp();
      }
    });

    it("another account does not stop a connection made here, and a finished disconnect forgets its account", async () => {
      const { root, home, account, store, linear, service, start, allTries, cleanUp } = await madeHere();
      try {
        Object.assign(account, { userId: null, absent: null });
        service.purgeAccountCredentials();
        Object.assign(account, { userId: null, absent: "user_bo" });
        await service.ensureFreshToken({ force: true });
        expect([linear.mock.calls.length, service.getToken()]).toEqual([1, "access-9"]);

        service.clearToken();
        await allTries();
        expect(store().getSync(PROVENANCE)).not.toContain("user_ada");
        const owed = () => fs.readdirSync(findProjectHome(root, home)!).filter((name) => name.startsWith("linear-owed"));
        const before = owed();
        Object.assign(account, { userId: null, absent: undefined });
        start().clearToken();
        expect(owed()).toEqual(before);
      } finally {
        cleanUp();
      }
    });

    it("keeps the owed removals of two accounts, and knows after a restart whose connection it was", async () => {
      const { account, saved, save, connection, start, service, allTries, cleanUp } = await setUp();
      try {
        service.setToken("lin_ada");
        await allTries();
        // Nobody can say whose session it is, in a process that saw no account yet.
        account.userId = null;
        start().clearToken();
        account.userId = "user_bo";
        account.takesRemovals = false;
        service.setToken("lin_bo");
        service.clearToken();
        await allTries();
        Object.assign(account, { userId: "user_ada", takesRemovals: true });
        const restarted = start();
        await restarted.hydrateFromVault();
        await allTries();
        expect([restarted.getToken(), saved()]).toEqual([null, [null, null]]);
        save(NEW, connection(2), "other-device");
        await restarted.hydrateFromVault();
        expect(restarted.getToken()).toBe("access-2");
      } finally {
        cleanUp();
      }
    });

    it("a restart does not undo a disconnect that the account and the drive did not take", async () => {
      const { root, home, account, linear, saved, start, service, allTries, cleanUp } = await setUp("this-device");
      try {
        fs.renameSync(root, `${root}-away`);
        account.takesRemovals = false;
        expect(() => service.clearToken()).toThrow("isn't there");
        await allTries();
        const restarted = start();
        await restarted.hydrateFromVault();
        // Only DAEX's own home changed, and it got no part of the connection.
        expect(fs.existsSync(root)).toBe(false);
        const kept = findProjectHome(root, home)!;
        const written = fs.readdirSync(kept, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
        expect(written.map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8")).join()).not.toMatch(/access-|refresh-/);

        fs.renameSync(`${root}-away`, root);
        account.takesRemovals = true;
        // A Linear request comes before the first sync. A renewal now would look like a new sign-in.
        await restarted.ensureFreshToken({ force: true });
        expect(linear).not.toHaveBeenCalled();
        await restarted.hydrateFromVault();
        await allTries();
        expect([restarted.getToken(), start().getToken(), saved()]).toEqual([null, null, [null, null]]);
        // It is done: a later sign-in stays.
        restarted.setToken("lin_new");
        await allTries();
        const again = start();
        await again.hydrateFromVault();
        expect([again.getToken(), saved().every((value) => value?.includes("lin_new"))]).toEqual(["lin_new", true]);
      } finally {
        cleanUp();
      }
    });
  });

  it("A1: does not hydrate or change an environment Linear token", async () => {
    const previous = {
      adeLinearApi: process.env.ADE_LINEAR_API,
      linearApiKey: process.env.LINEAR_API_KEY,
      adeLinearToken: process.env.ADE_LINEAR_TOKEN,
      linearToken: process.env.LINEAR_TOKEN,
    };
    process.env.ADE_LINEAR_API = "env-linear-token";
    delete process.env.LINEAR_API_KEY;
    delete process.env.ADE_LINEAR_TOKEN;
    delete process.env.LINEAR_TOKEN;
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-headless-linear-env-"));
    const vault = {
      list: vi.fn(async () => ({ ok: true as const, value: [] })),
      get: vi.fn(async () => ({ ok: true as const, value: "remote-refresh-token" })),
      set: vi.fn(async () => ({ ok: true as const, value: null })),
      remove: vi.fn(async () => ({ ok: true as const, value: null })),
      sync: vi.fn(async () => ({ ok: true as const, value: null })),
    };
    const service = createHeadlessLinearCredentialService({
      adeDir: path.join(projectRoot, ".ade"),
      getAccountVault: () => vault,
      getAccountUserId: () => "user_ada",
    });
    try {
      expect(service.getTokenOrThrow()).toBe("env-linear-token");
      expect(service.getStatus().authMode).toBe("manual");

      await service.hydrateFromVault();

      expect(vault.get).not.toHaveBeenCalled();
      expect(service.getTokenOrThrow()).toBe("env-linear-token");
      expect(service.getStatus().authMode).toBe("manual");
      expect(service.getRefreshToken()).toBeNull();
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
      if (previous.adeLinearApi == null) delete process.env.ADE_LINEAR_API;
      else process.env.ADE_LINEAR_API = previous.adeLinearApi;
      if (previous.linearApiKey == null) delete process.env.LINEAR_API_KEY;
      else process.env.LINEAR_API_KEY = previous.linearApiKey;
      if (previous.adeLinearToken == null) delete process.env.ADE_LINEAR_TOKEN;
      else process.env.ADE_LINEAR_TOKEN = previous.adeLinearToken;
      if (previous.linearToken == null) delete process.env.LINEAR_TOKEN;
      else process.env.LINEAR_TOKEN = previous.linearToken;
    }
  });
});
