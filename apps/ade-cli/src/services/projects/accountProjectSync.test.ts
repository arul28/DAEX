import * as folderPolicy from "../../../../desktop/src/main/services/shared/pathCompare";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAccountProjectSync, readAccountProjectState, type AccountProjectHeartbeat } from "./accountProjectSync";
import { readProjectFolderMarks } from "./projectFolderPresence";
import { ProjectRegistry, type ProjectRecord } from "./projectRegistry";
import { publicAccountProjectFields, publicProjectRecord } from "./publicProjectRecord";

/** A JWT whose payload names `sub`. The sync reads the subject without checking the signature. */
function tokenFor(sub: string): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none" })}.${encode({ sub })}.signature`;
}

/** A folder that is there and was read: a checkout of its own. */
const ownCheckout = { exists: true, worktreeOf: null };

let adeDir = "";

beforeEach(() => {
  adeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-account-sync-"));
});

afterEach(() => {
  fs.rmSync(adeDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("account project sync", () => {
  // Until GitHub's id for the new address is here, nothing the account keeps
  // under the DAEX address can be read. A private repository is not found
  // while a cloud computer still reads its GitHub sign-in, so that answer must
  // not wait a day.
  it.each([
    ["keeps GitHub's answer", true],
    ["asks GitHub again at the next heartbeat when it had no answer", false],
  ])("links a DAEX project, then moves only its published alias at the change signal, retains local branches, edits and a read-only backup, and %s", async (_label, answers) => {
    const rootPath = fs.mkdtempSync(path.join(adeDir, "copy-"));
    // The real registry excludes temp projects even when explicitly opened.
    vi.spyOn(folderPolicy, "isInsideTempFolder").mockReturnValue(false);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: rootPath, encoding: "utf8" }).trim();
    const old = "git-dev.ade-app.dev/p/abcdefghijklmnopqrstuvwx";
    const gitOriginUrl = "https://" + old + ".git";
    git("init", "-q", "-b", "main");
    git("-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "--no-gpg-sign", "--allow-empty", "-qm", "initial");
    git("branch", "topic");
    git("remote", "add", "origin", gitOriginUrl);
    const before = git("show-ref", "--heads");
    fs.writeFileSync(path.join(rootPath, "local"), "private");
    // The real registry, so its saved origin is the one a move must clear.
    const registry = new ProjectRegistry({ adeDir, projectsPath: path.join(adeDir, "projects.json") } as ConstructorParameters<typeof ProjectRegistry>[0]);
    const { projectId } = registry.add(rootPath, { catalogVisibility: "recent", registrationSource: "desktop" });
    const id = "ap_" + "a".repeat(32);
    const hosted = {
      id, host: "daex", repoId: null, repoKey: "repo:" + old, owner: "p", name: "app", storageKind: "daex",
      defaultBranch: "main", addedAt: 0, removedAt: null, mergedInto: null, aliases: [] as string[], copies: [],
    };
    const published = { ...hosted, host: "github.com", repoId: 42, repoKey: "repo:github.com/acme/app", owner: "acme", storageKind: "github", aliases: ["repo:" + old] };
    let project: object = hosted;
    let cursor = 1;
    let linked: ProjectRecord | undefined;
    const onOriginMigrated = vi.fn();
    const originWhenListChanged: Array<string | null | undefined> = [];
    const asked: string[] = [];
    const sync = createAccountProjectSync({
      adeDir, registry, onOriginMigrated,
      onListChanged: () => { if (cursor === 2) originWhenListChanged.push(registry.list()[0]?.gitOriginUrl); },
      getAccountUserId: () => "account-a", isDevTestMachine: () => false, watchChanges: true,
      lookupRepo: async ({ owner, name }) => {
        asked.push(`${owner}/${name}`);
        return answers ? { kind: "found", repoId: 42, owner, name, defaultBranch: "main" } : { kind: "not_found" };
      },
      readFolderMarks: async (list) => list.map(() => ownCheckout),
      fetchImpl: async (url, init) => {
        if (init?.method === "PUT") return Response.json({ cursor, copies: [{ checkoutId: projectId, status: "linked", projectId: id }] });
        if (String(url).includes("/changes")) {
          // Another computer publishes the project once this one has linked it.
          linked ??= registry.list().find((row) => row.accountProjectId);
          if (linked) { project = published; cursor = 2; }
          return Response.json({ cursor });
        }
        return Response.json({ projects: [project], cursor, reset: true, copies: [] });
      },
    });
    const heartbeat = { baseUrl: "https://directory.test", accessToken: tokenFor("account-a"), machineKey: "m", accountOwnerId: null };
    sync.afterHeartbeat({ ...heartbeat, accountProjectsCursor: 1 });
    // No second heartbeat: the change signal alone moves the origin.
    await vi.waitFor(() => expect(onOriginMigrated).toHaveBeenCalledOnce(), { timeout: 10_000 });
    await vi.waitFor(() => expect(originWhenListChanged).toContain("https://github.com/acme/app.git"));
    expect(linked).toMatchObject({ accountProjectId: id, gitOriginUrl });
    await vi.waitFor(() => expect(asked).toEqual(["acme/app"]));
    const lookup = () => readAccountProjectState(adeDir).repoLookups["repo:github.com/acme/app"];
    if (answers) await vi.waitFor(() => expect(lookup()).toMatchObject({ repoId: 42 }));
    else expect(lookup()).toBeUndefined();
    sync.afterHeartbeat({ ...heartbeat, accountProjectsCursor: 2 });
    await sync.idle();
    expect(asked).toHaveLength(answers ? 1 : 2);
    sync.stop();
    expect(git("remote", "get-url", "origin")).toBe("https://github.com/acme/app.git");
    expect(git("remote", "get-url", "daex-backup")).toBe(gitOriginUrl);
    expect(git("remote", "get-url", "--push", "daex-backup")).toBe("disabled://read-only");
    expect(git("show-ref", "--heads")).toBe(before);
    expect(fs.readFileSync(path.join(rootPath, "local"), "utf8")).toBe("private");
  });

  // The heartbeat can move the origin (or meet the new address) before this
  // computer can read the private repository. Until it has the id, the project
  // looks signed out of all that the account keeps under its other address.
  it.each([
    ["GitHub", "https://github.com/acme/app.git"],
    ["DAEX, because its origin could not be moved,", "https://git-dev.ade-app.dev/p/abcdefghijklmnopqrstuvwx.git"],
  ])("asks GitHub again in a minute, not a day, about an address the account lists (origin on %s)", async (_label, gitOriginUrl) => {
    const record = {
      projectId: "project-1", rootPath: path.join(adeDir, "no-such-checkout"), gitOriginUrl, displayName: "app",
      catalogVisibility: "recent", registrationSource: "desktop", lastOpenedAt: 1, githubRepoId: null,
    } as unknown as ProjectRecord;
    vi.spyOn(folderPolicy, "isInsideTempFolder").mockReturnValue(false);
    const registry = {
      path: path.join(adeDir, "projects.json"),
      list: () => [record],
      setAccountLinks: () => 0,
      resolveMovedProjectId: () => null,
    } as unknown as Pick<ProjectRegistry, "list" | "setAccountLinks" | "resolveMovedProjectId" | "path">;
    const project = {
      id: "ap_" + "a".repeat(32), host: "github.com", repoId: 42, repoKey: "repo:github.com/acme/app", owner: "acme", name: "app", storageKind: "github",
      defaultBranch: "main", addedAt: 0, removedAt: null, mergedInto: null,
      aliases: ["repo:git-dev.ade-app.dev/p/abcdefghijklmnopqrstuvwx", "repo:github.com/acme/app"], copies: [],
    };
    let now = 1_000_000;
    let readable = false;
    const lookupRepo = vi.fn(async () => readable
      ? { kind: "found" as const, repoId: 42, owner: "acme", name: "app", defaultBranch: "main" }
      : { kind: "not_found" as const });
    const sync = createAccountProjectSync({
      adeDir, registry, lookupRepo,
      getAccountUserId: () => "account-a", isDevTestMachine: () => false,
      readFolderMarks: async (list) => list.map(() => ownCheckout),
      fetchImpl: async () => Response.json({ projects: [project], cursor: 1, reset: true, copies: [] }),
      now: () => now,
    });
    const beat = async () => {
      sync.afterHeartbeat({ baseUrl: "https://directory.test", accessToken: tokenFor("account-a"), machineKey: "m", accountOwnerId: null, accountProjectsCursor: 1 });
      await sync.idle();
    };
    await beat();
    expect(lookupRepo).toHaveBeenCalledTimes(1);
    readable = true;
    now += 61_000;
    await beat();
    expect(readAccountProjectState(adeDir).repoLookups["repo:github.com/acme/app"]).toMatchObject({ repoId: 42 });
  });

  it("publishes nothing for an account that signed out or switched while the folder checks ran", async () => {
    let signedInAs: string | null = "account-a";
    const record = {
      projectId: "project-1",
      rootPath: "/home/dev/app",
      gitOriginUrl: "https://github.com/octo/app.git",
      catalogVisibility: "recent",
      registrationSource: "user",
      lastOpenedAt: 1,
      githubRepoId: null,
    } as unknown as ProjectRecord;
    const registry = {
      path: path.join(adeDir, "projects.json"),
      list: () => [record],
      setAccountLinks: () => 0,
      resolveMovedProjectId: () => null,
    } as unknown as Pick<ProjectRegistry, "list" | "setAccountLinks" | "resolveMovedProjectId" | "path">;
    const methods: string[] = [];
    const fetchImpl = vi.fn(async (_url: URL | string, init?: RequestInit) => {
      methods.push(init?.method ?? "GET");
      return new Response(JSON.stringify({ projects: [], cursor: 0, reset: true, copies: [] }), { status: 200 });
    });
    const sync = createAccountProjectSync({
      adeDir,
      registry,
      getAccountUserId: () => signedInAs,
      lookupRepo: vi.fn(async () => ({ kind: "not_found" as const })),
      // The person switches account while the folder check is in flight.
      readFolderMarks: vi.fn(async (records: readonly unknown[]) => {
        signedInAs = "account-b";
        return records.map(() => ownCheckout);
      }),
      isDevTestMachine: () => false,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => 1_000_000,
    });
    const heartbeat: AccountProjectHeartbeat = {
      baseUrl: "https://directory.test",
      accessToken: tokenFor("account-a"),
      machineKey: "machine-1",
      accountOwnerId: null,
      accountProjectsCursor: 0,
    };

    sync.afterHeartbeat(heartbeat);
    await sync.idle();

    expect(methods).not.toContain("PUT");
    expect(readAccountProjectState(adeDir).published).toBeNull();
  });

  it("links a copy to the account project only while its origin still names the address it was published for", async () => {
    const record = {
      projectId: "project-1",
      rootPath: "/home/dev/app",
      gitOriginUrl: "https://github.com/octo/app.git",
      catalogVisibility: "recent",
      registrationSource: "user",
      lastOpenedAt: 1,
      githubRepoId: null,
    } as unknown as ProjectRecord;
    const written: Array<Array<{ projectId: string; accountProjectId?: string | null; gitOriginUrl?: string | null }>> = [];
    const registry = {
      path: path.join(adeDir, "projects.json"),
      list: () => [record],
      setAccountLinks: (links: Array<{ projectId: string; accountProjectId?: string | null; gitOriginUrl?: string | null }>) => {
        written.push(links);
        return links.length;
      },
      resolveMovedProjectId: () => null,
    } as unknown as Pick<ProjectRegistry, "list" | "setAccountLinks" | "resolveMovedProjectId" | "path">;
    let moveDuringPublish = false;
    const fetchImpl = vi.fn(async (_url: URL | string, init?: RequestInit) => {
      if (init?.method === "PUT") {
        // The checkout's origin moves to another repository while the publish is in flight.
        if (moveDuringPublish) (record as { gitOriginUrl: string }).gitOriginUrl = "https://github.com/octo/other.git";
        return new Response(JSON.stringify({ cursor: 0, copies: [{ checkoutId: "project-1", status: "linked", projectId: `ap_${"c".repeat(32)}` }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ projects: [], cursor: 0, reset: true, copies: [] }), { status: 200 });
    });
    let now = 1_000_000;
    const sync = createAccountProjectSync({
      adeDir,
      registry,
      getAccountUserId: () => "account-a",
      lookupRepo: vi.fn(async () => ({ kind: "not_found" as const })),
      readFolderMarks: vi.fn(async (list: readonly unknown[]) => list.map(() => ownCheckout)),
      isDevTestMachine: () => false,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => now,
    });
    const heartbeat: AccountProjectHeartbeat = {
      baseUrl: "https://directory.test",
      accessToken: tokenFor("account-a"),
      machineKey: "machine-1",
      accountOwnerId: null,
      accountProjectsCursor: 0,
    };

    sync.afterHeartbeat(heartbeat);
    await sync.idle();
    expect(written.at(-1)?.[0]).toMatchObject({ accountProjectId: `ap_${"c".repeat(32)}`, gitOriginUrl: "https://github.com/octo/app.git" });

    // A new folder state forces a publish; the origin moves while it runs.
    moveDuringPublish = true;
    (record as { lastOpenedAt: number }).lastOpenedAt = 2;
    (record as { rootPath: string }).rootPath = "/home/dev/app-moved";
    now += 60 * 60_000;
    sync.afterHeartbeat(heartbeat);
    await sync.idle();
    expect(written.at(-1)?.[0]).toMatchObject({ accountProjectId: null, gitOriginUrl: "https://github.com/octo/other.git" });
  });

  it("counts a project opened on purpose as a copy in a hidden folder, but the first fill adds only real folders", async () => {
    const records = ([
      // [folder, source, name]
      // A newer hidden copy of `app`: the server adds a project only for an
      // `auto` copy and reads the copies in order, so this one goes after it.
      ["/home/dev/.config/app", "desktop", "app"],
      ["/home/dev/work/app", "desktop", "app"],
      ["/home/dev/.dotfiles", "desktop", "dotfiles"],
      ["C:\\Users\\dev\\.config\\nvim", "cli-explicit", "nvim"],
      ["/home/dev/scratch/tool", "mobile", "tool"],
      // Not copies: found and never opened, a tool's folder, the OS temp folder.
      ["/home/dev/.cache/found", "runtime-auto", "found"],
      ["/home/dev/work/app/node_modules/dep", "desktop", "dep"],
      ["C:\\Users\\dev\\src\\app\\.claude\\worktrees\\lane", "desktop", "lane"],
      ["/home/dev/work/app/.ade/worktrees/lane", "cli-explicit", "adelane"],
      [path.join(os.tmpdir(), "probe"), "desktop", "probe"],
    ] as const).map(([rootPath, registrationSource, name], index) => ({
      projectId: `project-${index}`,
      rootPath,
      gitOriginUrl: `https://github.com/octo/${name}.git`,
      catalogVisibility: "recent",
      registrationSource,
      lastOpenedAt: 1_000_000 - index,
    }) as unknown as ProjectRecord);
    const registry = {
      path: path.join(adeDir, "projects.json"),
      list: () => records,
      setAccountLinks: () => 0,
      resolveMovedProjectId: () => null,
    } as unknown as Pick<ProjectRegistry, "list" | "setAccountLinks" | "resolveMovedProjectId" | "path">;
    const published: Array<{ rootPath: string; add: string }> = [];
    const fetchImpl = vi.fn(async (_url: URL | string, init?: RequestInit) => {
      if (init?.method === "PUT") published.push(...JSON.parse(String(init.body)).copies);
      return new Response(JSON.stringify({ projects: [], cursor: 0, reset: true, copies: [] }), { status: 200 });
    });
    const sync = createAccountProjectSync({
      adeDir,
      registry,
      getAccountUserId: () => "account-a",
      lookupRepo: vi.fn(async () => ({ kind: "not_found" as const })),
      readFolderMarks: vi.fn(async (list: readonly unknown[]) => list.map(() => ownCheckout)),
      isDevTestMachine: () => false,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => 1_000_000,
    });

    sync.afterHeartbeat({ baseUrl: "https://directory.test", accessToken: tokenFor("account-a"), machineKey: "machine-1", accountOwnerId: null, accountProjectsCursor: 0 });
    await sync.idle();

    expect(published.map((copy) => [copy.rootPath, copy.add])).toEqual([
      ["/home/dev/work/app", "auto"],
      ["/home/dev/.config/app", "none"],
      ["/home/dev/.dotfiles", "none"],
      ["C:\\Users\\dev\\.config\\nvim", "none"],
      ["/home/dev/scratch/tool", "none"],
    ]);
  });

  // Published, it would be a copy other computers open and send new lanes to,
  // and main when it was opened last.
  it("never publishes a Git worktree of a repository as a copy, wherever its folder is", async () => {
    vi.spyOn(folderPolicy, "isInsideTempFolder").mockReturnValue(false);
    const clone = path.join(adeDir, "app");
    const worktree = path.join(adeDir, "app-wt");
    const git = (...args: string[]) => execFileSync("git", ["-C", clone, "-c", "user.email=test@example.com", "-c", "user.name=Test", ...args]);
    fs.mkdirSync(clone);
    git("init", "-q");
    git("commit", "--no-gpg-sign", "--allow-empty", "-qm", "initial");
    git("worktree", "add", "-q", worktree);
    // A bare repository has no main checkout, so its worktree is the person's copy.
    const bareWorktree = path.join(adeDir, "lib");
    execFileSync("git", ["clone", "-q", "--bare", clone, path.join(adeDir, "lib.git")]);
    execFileSync("git", ["-C", path.join(adeDir, "lib.git"), "worktree", "add", "-q", bareWorktree]);
    const record = (projectId: string, rootPath: string, lastOpenedAt: number, repo = "app") => ({
      projectId, rootPath, lastOpenedAt, gitOriginUrl: `https://github.com/octo/${repo}.git`, catalogVisibility: "recent", registrationSource: "desktop",
    }) as unknown as ProjectRecord;
    const published: Array<{ checkoutId: string; isMain: boolean }> = [];
    const sync = createAccountProjectSync({
      adeDir,
      registry: {
        path: path.join(adeDir, "projects.json"),
        list: () => [record("worktree", worktree, 2), record("clone", clone, 1), record("bare-worktree", bareWorktree, 0, "lib")],
        setAccountLinks: () => 0,
        resolveMovedProjectId: () => null,
      } as unknown as Pick<ProjectRegistry, "list" | "setAccountLinks" | "resolveMovedProjectId" | "path">,
      getAccountUserId: () => "account-a",
      lookupRepo: async () => ({ kind: "not_found" }),
      readFolderMarks: readProjectFolderMarks,
      isDevTestMachine: () => false,
      fetchImpl: async (_url, init) => {
        if (init?.method === "PUT") published.push(...JSON.parse(String(init.body)).copies);
        return Response.json({ projects: [], cursor: 0, reset: true, copies: [] });
      },
    });
    sync.afterHeartbeat({ baseUrl: "https://directory.test", accessToken: tokenFor("account-a"), machineKey: "machine-1", accountOwnerId: null, accountProjectsCursor: 0 });
    await sync.idle();

    expect(published.map((copy) => [copy.checkoutId, copy.isMain])).toEqual([["clone", true], ["bare-worktree", true]]);
    await expect(sync.setMainCheckout("worktree")).resolves.toMatchObject({ ok: false, code: "not_a_copy" });
  });

  // After a restart nothing is known of a folder on a drive that is not plugged
  // in, and it may be a worktree. A copy the account already has is the person's.
  it("publishes a folder it can't read only when this account already has it, and never picks a new one as main", async () => {
    const record = (projectId: string, repo: string, lastOpenedAt: number, extra: Partial<ProjectRecord> = {}) => ({
      projectId, rootPath: `/Volumes/ade-unplugged/${projectId}`, lastOpenedAt, gitOriginUrl: `https://github.com/octo/${repo}.git`,
      catalogVisibility: "recent", registrationSource: "desktop", ...extra,
    }) as unknown as ProjectRecord;
    const known = { accountProjectId: `ap_${"a".repeat(32)}`, accountProjectUserId: "account-a" };
    const published: Array<{ checkoutId: string; isMain: boolean }> = [];
    const sync = createAccountProjectSync({
      adeDir,
      registry: {
        path: path.join(adeDir, "projects.json"),
        list: () => [
          record("maybe-worktree", "app", 5), record("slow", "app", 4),
          record("another-account", "app", 3, { ...known, accountProjectUserId: "account-b" }),
          record("known", "app", 2, known), record("only", "tool", 1),
        ],
        setAccountLinks: () => 0,
        resolveMovedProjectId: () => null,
      } as unknown as Pick<ProjectRegistry, "list" | "setAccountLinks" | "resolveMovedProjectId" | "path">,
      getAccountUserId: () => "account-a",
      lookupRepo: async () => ({ kind: "not_found" }),
      // `slow` is there, and its Git files did not answer in time; the others are on a drive that is not.
      readFolderMarks: async (list) => list.map(({ rootPath }) => (rootPath.endsWith("slow") ? { exists: true } : {})),
      isDevTestMachine: () => false,
      fetchImpl: async (_url, init) => {
        if (init?.method === "PUT") published.push(...JSON.parse(String(init.body)).copies);
        return Response.json({ projects: [], cursor: 0, reset: true, copies: [] });
      },
    });
    sync.afterHeartbeat({ baseUrl: "https://directory.test", accessToken: tokenFor("account-a"), machineKey: "machine-1", accountOwnerId: null, accountProjectsCursor: 0 });
    await sync.idle();

    expect(published.map((copy) => [copy.checkoutId, copy.isMain])).toEqual([["known", true]]);
  });

  // What a phone or another computer receives for a linked folder: the link
  // only for the account it was made for, and never the account id.
  it.each<[string, string | null, boolean]>([
    ["the owner is signed in", "account-a", true],
    ["another account is signed in", "account-b", false],
    ["no account is signed in", null, false],
  ])("sends a folder's account project link only when %s", (_label, signedIn, sendsLink) => {
    const linkId = "ap_0123456789abcdef0123456789abcdef";
    const record = { projectId: "project-1", accountProjectId: linkId, accountProjectUserId: "account-a", githubRepoId: 42 };
    const answer = publicProjectRecord(record, () => signedIn);
    const fields = publicAccountProjectFields(record, signedIn);

    expect(answer.projectId).toBe("project-1");
    expect(answer.accountProjectId).toBe(sendsLink ? linkId : undefined);
    expect(fields).toEqual(sendsLink ? { accountProjectId: linkId, githubRepoId: 42 } : { githubRepoId: 42 });
    expect(JSON.stringify([answer, fields])).not.toContain("account-a");
  });

  // "Use for new lanes": the folder the person picks is the one the account
  // gets as main, on the next publish and the ones after it.
  it("publishes the folder picked for new lanes as the main copy and keeps it", async () => {
    const folder = (projectId: string, lastOpenedAt: number) => ({
      projectId,
      rootPath: `/home/dev/${projectId}`,
      gitOriginUrl: "https://github.com/octo/app.git",
      catalogVisibility: "recent",
      registrationSource: "user",
      lastOpenedAt,
      githubRepoId: null,
    }) as unknown as ProjectRecord;
    // project-1 was opened last, so it is the main copy until a pick.
    const records = [folder("project-1", 2), folder("project-2", 1)];
    const registry = {
      path: path.join(adeDir, "projects.json"),
      list: () => records,
      setAccountLinks: () => 0,
      resolveMovedProjectId: () => null,
    } as unknown as Pick<ProjectRegistry, "list" | "setAccountLinks" | "resolveMovedProjectId" | "path">;
    const published: Array<Record<string, boolean>> = [];
    let directoryDown = false;
    const fetchImpl = vi.fn(async (_url: URL | string, init?: RequestInit) => {
      if (directoryDown) return new Response("{}", { status: 503 });
      if (init?.method === "PUT") {
        const body = JSON.parse(String(init.body)) as { copies: Array<{ checkoutId: string; isMain: boolean }> };
        published.push(Object.fromEntries(body.copies.map((copy) => [copy.checkoutId, copy.isMain])));
      }
      return new Response(JSON.stringify({ projects: [], cursor: 0, reset: true, copies: [] }), { status: 200 });
    });
    let now = 1_000_000;
    const sync = createAccountProjectSync({
      adeDir,
      registry,
      getAccountUserId: () => "account-a",
      lookupRepo: vi.fn(async () => ({ kind: "not_found" as const })),
      readFolderMarks: vi.fn(async (list: readonly unknown[]) => list.map(() => ownCheckout)),
      isDevTestMachine: () => false,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => now,
    });
    const heartbeat: AccountProjectHeartbeat = {
      baseUrl: "https://directory.test",
      accessToken: tokenFor("account-a"),
      machineKey: "machine-1",
      accountOwnerId: null,
      accountProjectsCursor: 0,
    };
    const beat = async () => {
      now += 60 * 60_000;
      sync.afterHeartbeat(heartbeat);
      await sync.idle();
    };

    await beat();
    expect(published.at(-1)).toEqual({ "project-1": true, "project-2": false });
    expect(sync.publishPending()).toBe(false);

    await expect(sync.setMainCheckout("project-3")).resolves.toMatchObject({ ok: false, code: "not_a_copy" });
    await expect(sync.setMainCheckout("project-2")).resolves.toEqual({ ok: true, checkoutId: "project-2", changed: true });
    // The upload fails: the pick is saved here, and the phone is told the
    // account does not have it yet (`published: false`).
    directoryDown = true;
    await beat();
    expect(published.at(-1)).toEqual({ "project-1": true, "project-2": false });
    expect(sync.publishPending()).toBe(true);
    expect(readAccountProjectState(adeDir).mainCheckouts).toEqual(["project-2"]);
    directoryDown = false;
    await beat();
    expect(published.at(-1)).toEqual({ "project-1": false, "project-2": true });
    expect(sync.publishPending()).toBe(false);

    // Opening the other folder later does not take the pick back.
    records[0] = folder("project-1", 3);
    await beat();
    expect(published.at(-1) ?? {}).not.toMatchObject({ "project-1": true });
    expect(readAccountProjectState(adeDir).mainCheckouts).toEqual(["project-2"]);
  });

  // Project secrets join a renamed repository's old address only on a recent
  // found answer at it (`ACCOUNT_PROJECT_FRESH_PROOF_MS`): GitHub can give
  // that name to a new repository at any time.
  it("looks up the other addresses of a copy's project, and only a found answer counts as recent proof", async () => {
    const OLD = "repo:github.com/acme/project";
    const NEW = "repo:github.com/acme/renamed";
    const record = {
      projectId: "project-1",
      rootPath: "/home/dev/renamed",
      gitOriginUrl: "https://github.com/acme/renamed.git",
      catalogVisibility: "recent",
      registrationSource: "user",
      lastOpenedAt: 1,
      githubRepoId: null,
    } as unknown as ProjectRecord;
    const registry = {
      path: path.join(adeDir, "projects.json"),
      list: () => [record],
      setAccountLinks: () => 0,
      resolveMovedProjectId: () => null,
    } as unknown as Pick<ProjectRegistry, "list" | "setAccountLinks" | "resolveMovedProjectId" | "path">;
    const renamed = {
      id: "ap_00000000000000000000000000000001", host: "github.com", repoId: 42, repoKey: NEW, owner: "acme", name: "renamed",
      defaultBranch: "main", addedAt: 0, removedAt: null, mergedInto: null, aliases: [OLD, NEW], copies: [],
    };
    const fetchImpl = vi.fn(async (_url: URL | string, init?: RequestInit) => new Response(JSON.stringify(init?.method === "PUT"
      ? { copies: [], cursor: 1 }
      : { projects: [renamed], cursor: 1, reset: true }), { status: 200 }));
    let oldAddress: "found" | "unavailable" = "found";
    const asked: string[] = [];
    const lookupRepo = vi.fn(async (repo: { name: string }) => {
      asked.push(repo.name);
      if (repo.name === "project" && oldAddress === "unavailable") return { kind: "unavailable" as const, reason: "offline" };
      return { kind: "found" as const, repoId: 42, owner: "acme", name: "renamed", defaultBranch: "main" };
    });
    let now = 1_000_000;
    const sync = createAccountProjectSync({
      adeDir,
      registry,
      getAccountUserId: () => "account-a",
      lookupRepo,
      readFolderMarks: vi.fn(async (list: readonly unknown[]) => list.map(() => ownCheckout)),
      isDevTestMachine: () => false,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => now,
    });
    const heartbeat: AccountProjectHeartbeat = {
      baseUrl: "https://directory.test",
      accessToken: tokenFor("account-a"),
      machineKey: "machine-1",
      accountOwnerId: null,
      accountProjectsCursor: 1,
    };
    const beat = async (advanceMs: number) => {
      now += advanceMs;
      sync.afterHeartbeat(heartbeat);
      await sync.idle();
    };

    await beat(0);
    const proved = readAccountProjectState(adeDir).repoLookups[OLD];
    expect(asked.filter((name) => name === "project")).toHaveLength(1);
    expect(proved).toMatchObject({ repoId: 42, foundAt: now, checkedAt: now });

    // A day later GitHub can't answer: the old address is asked again, and the
    // failed answer does not count as a recent one.
    oldAddress = "unavailable";
    await beat(25 * 60 * 60_000);
    expect(asked.filter((name) => name === "project")).toHaveLength(2);
    expect(readAccountProjectState(adeDir).repoLookups[OLD]).toMatchObject({ repoId: 42, foundAt: proved!.foundAt, checkedAt: now });
  });
});
