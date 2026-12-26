import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SyncCredentialStore } from "../../../../../ade-cli/src/services/credentials/credentialStore";
import { findProjectHome, openLocalProjectHome } from "../projects/projectHome";
import { createJiraCredentialService } from "./jiraCredentialService";

const SLUG = "abcdefghijklmnopqrstuvwx";
const OLD = "repo:github.com/acme/app";
const NEW = "repo:github.com/acme/renamed";
const HOSTED = `repo:git.ade-app.dev/p/${SLUG}`;
/** The account lists it for the same repository, but this computer never proved it. */
const UNPROVED = "repo:github.com/acme/first-name";
const FORK = "repo:github.com/someone/app";

const jira = (turn: number) => ({ siteUrl: "https://acme.atlassian.net", email: "ada@example.test", apiToken: `secret-${turn}` });

function memoryStore(): SyncCredentialStore {
  let values: Record<string, string> = {};
  return {
    get: async (key) => values[key] ?? null,
    set: async (key, value) => { values[key] = value; },
    delete: async (key) => { delete values[key]; },
    getSync: (key) => values[key] ?? null,
    setSync: (key, value) => { values[key] = value; },
    deleteSync: (key) => { delete values[key]; },
    updateSync: (updater) => {
      const next = { ...values };
      if (updater(next) !== false) values = next;
    },
  };
}

describe("a Jira connection that follows the project", () => {
  const dirs: string[] = [];
  const tempDir = (name: string): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ade-jira-${name}-`));
    dirs.push(dir);
    return dir;
  };
  /**
   * `absent`: whose session it is while `userId` is null. `refuses`: the addresses whose writes the account does not take.
   * `uploads`: false while the writes of this computer wait for their upload. `clockAhead`: how far this computer's clock is before the account's.
   */
  const account = { userId: "user_ada" as string | null, absent: undefined as string | null | undefined, refuses: [] as string[], uploads: true, clockAhead: 0, sync: null as "ready" | null };
  /** Each account's items, by `<user> <address>`. A null value is a tombstone. */
  const items = new Map<string, { value: string | null; updatedAt: string; revision: string }>();
  /** Runs between a sync's read of the account and its answer. */
  let duringRead: (() => void) | null = null;

  const save = (scope: string, value: string | null, userId = account.userId, revision = `r${items.size}-${Date.now()}`) => {
    items.set(`${userId} ${scope}`, { value, updatedAt: new Date(Date.now() - account.clockAhead).toISOString(), revision });
    return { ok: true as const, value: null };
  };
  const write = (scope: string, value: string | null, options?: { expectedAccountUserId?: string; expectedRevision?: string }) => {
    if (account.refuses.includes(scope) || !account.userId || (options?.expectedAccountUserId ?? account.userId) !== account.userId) {
      return { ok: false as const, message: "refused" };
    }
    if (options?.expectedRevision && options.expectedRevision !== items.get(`${account.userId} ${scope}`)?.revision) {
      return { ok: false as const, rejected: true, stale: true, message: "stale" };
    }
    return account.uploads ? save(scope, value) : save(scope, value, account.userId, `local:${items.size}`);
  };
  /** Another computer connects, or disconnects (null), and proved every address. */
  const elsewhere = (turn: number | null, userId = account.userId, scopes = [OLD, NEW, HOSTED]) => {
    vi.advanceTimersByTime(1_000);
    for (const scope of scopes) save(scope, turn === null ? null : JSON.stringify({ v: 1, ...jira(turn) }), userId);
    vi.advanceTimersByTime(1_000);
  };
  const vault = {
    list: async (scope: string) => {
      const item = items.get(`${account.userId} ${scope}`);
      return { ok: true as const, value: item ? [{ ...item, scope, kind: "integration", key: "jira", value: null, deleted: item.value === null }] : [] };
    },
    get: async (scope: string) => {
      const value = items.get(`${account.userId} ${scope}`)?.value ?? null;
      duringRead?.();
      return { ok: true as const, value };
    },
    set: async (scope: string, _kind: string, _key: string, value: string, options?: object) => write(scope, value, options),
    remove: async (scope: string, _kind: string, _key: string, options?: object) => write(scope, null, options),
    sync: async () => ({ ok: true as const, value: account.sync }),
  };

  /** One checkout of the project on this computer. `start` again is a restart of the brain. */
  const checkout = (origin: string | null) => {
    const root = tempDir("project");
    fs.mkdirSync(path.join(root, ".git"));
    fs.writeFileSync(path.join(root, ".git", "config"), origin ? `[remote "origin"]\n\turl = ${origin}\n` : "");
    openLocalProjectHome(root, null);
    const credentialStore = memoryStore();
    const start = () => createJiraCredentialService({
      credentialStore,
      projectRoot: root,
      getAccountVault: () => vault as never,
      getAccountUserId: () => account.userId,
      getAbsentAccountUserId: () => account.absent,
    });
    const moveTo = (url: string) => fs.writeFileSync(path.join(root, ".git", "config"), `[remote "origin"]\n\turl = ${url}\n`);
    const sharedWith = () => credentialStore.getSync("jira.sharedWith.v1");
    const owedFiles = () => {
      const home = findProjectHome(root)!;
      return fs.readdirSync(home).filter((name) => name.startsWith("jira-owed-removal")).map((name) => fs.readFileSync(path.join(home, name), "utf8"));
    };
    return { start, owedFiles, moveTo, sharedWith };
  };
  /** The token at each address that has a connection. */
  const saved = (userId = "user_ada") => Object.fromEntries([...items]
    .filter(([key, item]) => key.startsWith(`${userId} `) && item.value !== null)
    .map(([key, item]) => [key.slice(userId.length + 1), (JSON.parse(item.value!) as { apiToken: string }).apiToken]));
  const allTries = () => vi.advanceTimersByTimeAsync(20_000);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    Object.assign(account, { userId: "user_ada", absent: undefined, refuses: [], uploads: true, clockAhead: 0, sync: null });
    items.clear();
    duringRead = null;
    const home = tempDir("home");
    vi.stubEnv("ADE_HOME", home);
    const project = (id: string, repoId: number, repoKey: string, aliases: string[]) => ({
      id, host: "github.com", repoId, repoKey, owner: "x", name: "x", defaultBranch: null, addedAt: 0, removedAt: null, mergedInto: null, aliases, copies: [],
    });
    const found = (repoId: number) => ({ status: "found", repoId, checkedAt: Date.now() - 60_000, foundAt: Date.now() - 60_000, failures: 0, nextAt: Date.now() + 3_600_000 });
    fs.writeFileSync(path.join(home, "account-projects.json"), JSON.stringify({
      version: 1, userId: "user_ada", cursor: 4,
      projects: { ap_1: project("ap_1", 42, NEW, [OLD, NEW, HOSTED, UNPROVED]), ap_2: project("ap_2", 99, FORK, [FORK]) },
      firstFill: null, fills: {}, published: null, publishFailures: null, mainCheckouts: [],
      repoLookups: { [OLD]: found(42), [NEW]: found(42), [FORK]: found(99) },
    }));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    { from: "the current GitHub address", origin: "https://github.com/acme/renamed.git" },
    { from: "the address before a rename", origin: "https://github.com/acme/app.git" },
    { from: "the DAEX-hosted address", origin: `https://git.ade-app.dev/p/${SLUG}.git` },
  ])("is saved, read and removed at every proved address, and only there: connected from $from", async ({ origin }) => {
    save(UNPROVED, JSON.stringify({ v: 1, ...jira(7) }));
    const here = checkout(origin).start();
    here.setCredentials(jira(1));
    await allTries();
    expect(saved()).toEqual({ [OLD]: "secret-1", [NEW]: "secret-1", [HOSTED]: "secret-1", [UNPROVED]: "secret-7" });

    const others = ["https://github.com/acme/renamed.git", "https://github.com/acme/app.git", `https://git.ade-app.dev/p/${SLUG}.git`].map((url) => checkout(url).start());
    const fork = checkout("https://github.com/someone/app.git").start();
    for (const other of [...others, fork]) await other.hydrateFromVault();
    expect(others.map((other) => other.getCredentials())).toEqual([jira(1), jira(1), jira(1)]);
    expect(fork.getCredentials()).toBeNull();

    here.clearCredentials();
    await allTries();
    for (const other of others) await other.hydrateFromVault();
    expect(others.map((other) => other.getCredentials())).toEqual([null, null, null]);
    expect(saved()).toEqual({ [UNPROVED]: "secret-7" });
  });

  it.each([
    { project: "a DAEX-hosted project that was never on GitHub", origin: "https://git.ade-app.dev/p/zyxwvutsrqponmlkjihgfedc.git", scope: "repo:git.ade-app.dev/p/zyxwvutsrqponmlkjihgfedc" },
    { project: "a project with no remote", origin: null, scope: null },
  ])("$project", async ({ origin, scope }) => {
    const here = checkout(origin).start();
    here.setCredentials(jira(1));
    await allTries();
    const there = checkout(origin).start();
    await there.hydrateFromVault();
    expect(saved()).toEqual(scope ? { [scope]: "secret-1" } : {});
    expect(there.getCredentials()).toEqual(scope ? jira(1) : null);
    expect(here.storage()).toMatchObject(scope ? { storage: "account" } : { storage: "device", reason: "no_remote" });
  });

  it.each([
    { fault: "the account takes no removal", state: { refuses: [OLD, NEW, HOSTED] } },
    { fault: "one address does not take it", state: { refuses: [OLD] } },
    { fault: "the DAEX session expired", state: { userId: null, absent: "user_ada" } },
    { fault: "a sign-out comes before the upload", state: { uploads: false } },
  ])("a disconnect stays done over a restart, and is tried again: $fault", async ({ state }) => {
    for (const scope of [OLD, NEW, HOSTED]) save(scope, JSON.stringify({ v: 1, ...jira(1) }));
    const { start, owedFiles } = checkout("https://github.com/acme/renamed.git");
    const before = start();
    await before.hydrateFromVault();
    expect(before.getCredentials()).toEqual(jira(1));
    vi.advanceTimersByTime(1_000);

    const inAccount = new Map(items);
    Object.assign(account, state);
    before.clearCredentials();
    await allTries();
    expect(owedFiles()).toHaveLength(1);
    expect(owedFiles()[0]).not.toMatch(/secret-|example\.test|atlassian/);

    const after = start();
    await after.hydrateFromVault();
    await allTries();
    expect(after.getCredentials()).toBeNull();

    if (!account.uploads) {
      // The sign-out deletes what still waits for its upload.
      Object.assign(account, { userId: null, absent: null });
      after.purgeAccountCredentials();
      for (const [key, item] of inAccount) items.set(key, item);
    }
    Object.assign(account, { userId: "user_ada", refuses: [], uploads: true });
    for (let sync = 0; sync < 2; sync += 1) {
      await after.hydrateFromVault();
      await allTries();
      expect(after.getCredentials()).toBeNull();
    }
    expect([saved(), owedFiles()]).toEqual([{}, []]);
  });

  it.each([
    { then: "another computer connected after it", ada: { [NEW]: "secret-2", [OLD]: "secret-1", [HOSTED]: "secret-1" }, bo: {} },
    { then: "the person connects here again", ada: { [NEW]: "secret-2", [OLD]: "secret-2", [HOSTED]: "secret-2" }, bo: {} },
    { then: "another account connects here", ada: {}, bo: { [NEW]: "secret-2" } },
  ])("a removal that is tried again leaves what is newer: $then", async ({ then, ada, bo }) => {
    for (const scope of [OLD, NEW, HOSTED]) save(scope, JSON.stringify({ v: 1, ...jira(1) }));
    const { start, owedFiles } = checkout("https://github.com/acme/renamed.git");
    const service = start();
    await service.hydrateFromVault();
    vi.advanceTimersByTime(1_000);
    account.refuses = [OLD, NEW, HOSTED];
    service.clearCredentials();
    await allTries();

    if (then === "another computer connected after it") save(NEW, JSON.stringify({ v: 1, ...jira(2) }));
    if (then === "the person connects here again") service.setCredentials(jira(2));
    if (then === "another account connects here") {
      Object.assign(account, { userId: "user_bo", refuses: [] });
      service.setCredentials(jira(2));
    }
    await allTries();
    Object.assign(account, { userId: "user_ada", refuses: [] });
    for (let sync = 0; sync < 3; sync += 1) {
      await service.hydrateFromVault();
      await allTries();
    }
    expect([service.getCredentials(), saved(), saved("user_bo"), owedFiles()]).toEqual([jira(2), ada, bo, []]);
  });

  it("a disconnect during a sync wins over what the sync read before it", async () => {
    save(NEW, JSON.stringify({ v: 1, ...jira(1) }));
    const service = checkout("https://github.com/acme/renamed.git").start();
    duringRead = () => {
      duringRead = null;
      service.clearCredentials();
    };
    await service.hydrateFromVault();
    await allTries();
    expect([service.getCredentials(), saved()]).toEqual([null, {}]);
  });

  it.each([
    { change: "connects", turn: 2, synced: true },
    { change: "connects", turn: 2, synced: false },
    { change: "disconnects", turn: null, synced: true },
    { change: "disconnects", turn: null, synced: false },
  ])("a connection made here follows the account after the account took it: another computer $change (a sync saw it there first: $synced)", async ({ turn, synced }) => {
    const { start, sharedWith } = checkout("https://github.com/acme/renamed.git");
    const service = start();
    service.setCredentials(jira(1));
    await allTries();
    if (synced) await service.hydrateFromVault();
    expect(sharedWith()).not.toMatch(/secret-|example\.test|atlassian/);

    elsewhere(turn);
    const after = [service, start()];
    for (const one of after) await one.hydrateFromVault();
    await allTries();
    const now = turn === null ? null : jira(turn);
    expect(after.map((one) => one.getCredentials())).toEqual([now, now]);
    expect(saved()).toEqual(turn === null ? {} : { [OLD]: "secret-2", [NEW]: "secret-2", [HOSTED]: "secret-2" });
  });

  it.each([
    { change: "a connect", later: null },
    { change: "a disconnect", later: 2 },
  ])("$change on a computer whose clock is hours ahead does not undo a later change of another computer", async ({ change, later }) => {
    Object.assign(account, { clockAhead: 3 * 3_600_000, sync: "ready" });
    if (change === "a disconnect") elsewhere(1);
    const service = checkout("https://github.com/acme/renamed.git").start();
    await service.hydrateFromVault();
    if (change === "a disconnect") service.clearCredentials();
    else service.setCredentials(jira(1));
    await allTries();

    elsewhere(later);
    for (let sync = 0; sync < 2; sync += 1) {
      await service.hydrateFromVault();
      await allTries();
    }
    expect([service.getCredentials(), saved()]).toEqual(later === null
      ? [null, {}]
      : [jira(2), { [OLD]: "secret-2", [NEW]: "secret-2", [HOSTED]: "secret-2" }]);
  });

  it("a connect that still tries one address does not undo the later one of another computer", async () => {
    const service = checkout("https://github.com/acme/renamed.git").start();
    account.refuses = [OLD];
    service.setCredentials(jira(1));
    await vi.advanceTimersByTimeAsync(0);
    elsewhere(2);
    await service.hydrateFromVault();
    account.refuses = [];
    await allTries();
    await service.hydrateFromVault();
    expect([service.getCredentials(), saved()]).toEqual([jira(2), { [OLD]: "secret-2", [NEW]: "secret-2", [HOSTED]: "secret-2" }]);
  });

  it.each([
    { fault: "a sign-out came before the upload", older: 1 },
    { fault: "a sign-out came before the upload", older: null },
    { fault: "the DAEX session was expired", older: 1 },
    { fault: "the DAEX session was expired", older: null },
  ])("an older item of the account never replaces a connect here, which reaches the account later: $fault (older: $older)", async ({ fault, older }) => {
    elsewhere(1);
    const service = checkout("https://github.com/acme/renamed.git").start();
    await service.hydrateFromVault();
    elsewhere(older);
    const inAccount = new Map(items);

    if (fault.startsWith("a sign-out")) account.uploads = false;
    else Object.assign(account, { userId: null, absent: "user_ada" });
    service.setCredentials(jira(2));
    await allTries();
    await service.hydrateFromVault();
    if (fault.startsWith("a sign-out")) {
      Object.assign(account, { userId: null, absent: null });
      service.purgeAccountCredentials();
      items.clear();
      for (const [key, item] of inAccount) items.set(key, item);
    }

    Object.assign(account, { userId: "user_ada", uploads: true });
    await service.hydrateFromVault();
    await allTries();
    expect([service.getCredentials(), saved()]).toEqual([jira(2), { [OLD]: "secret-2", [NEW]: "secret-2", [HOSTED]: "secret-2" }]);
  });

  it.each([1, null])("a connection that this account never had stays on this computer (the account's item: %s)", async (turn) => {
    const { start, moveTo } = checkout("https://github.com/acme/renamed.git");
    const service = start();
    const stays = async (credentials: ReturnType<typeof jira>, userId: string) => {
      const before = saved(userId);
      await service.hydrateFromVault();
      await allTries();
      expect([service.getCredentials(), saved(userId)]).toEqual([credentials, before]);
    };
    // Made while nobody was signed in. The account's item is older, then newer.
    elsewhere(turn, "user_ada");
    Object.assign(account, { userId: null, absent: null });
    service.setCredentials(jira(8));
    account.userId = "user_ada";
    await stays(jira(8), "user_ada");
    elsewhere(turn);
    await stays(jira(8), "user_ada");

    // Made while the session was expired, so the account could not take it. Another computer changed the account's item later.
    Object.assign(account, { userId: null, absent: "user_ada" });
    service.setCredentials(jira(7));
    await allTries();
    elsewhere(turn, "user_ada");
    account.userId = "user_ada";
    await stays(jira(7), "user_ada");

    // The first account took this one. Another account has its own.
    service.setCredentials(jira(9));
    await allTries();
    await service.hydrateFromVault();
    elsewhere(turn, "user_bo");
    account.userId = "user_bo";
    await stays(jira(9), "user_bo");

    // The folder has another repository now, and that one has its own too.
    account.userId = "user_ada";
    moveTo("https://github.com/someone/app.git");
    elsewhere(turn, "user_ada", [FORK]);
    await stays(jira(9), "user_ada");

    // Back in the first repository and account, the newest change counts again.
    moveTo("https://github.com/acme/renamed.git");
    elsewhere(3);
    await service.hydrateFromVault();
    expect(service.getCredentials()).toEqual(jira(3));
  });

  it("a connect for one account never reaches another account, by a new try or by a sync", async () => {
    const service = checkout("https://github.com/acme/renamed.git").start();
    account.refuses = [OLD, NEW, HOSTED];
    service.setCredentials(jira(1));
    Object.assign(account, { userId: "user_bo", refuses: [] });
    await allTries();
    await service.hydrateFromVault();
    await allTries();
    expect([service.getCredentials(), saved("user_bo")]).toEqual([jira(1), {}]);
    account.userId = "user_ada";
    await service.hydrateFromVault();
    await allTries();
    expect(saved()).toEqual({ [OLD]: "secret-1", [NEW]: "secret-1", [HOSTED]: "secret-1" });
  });
});
