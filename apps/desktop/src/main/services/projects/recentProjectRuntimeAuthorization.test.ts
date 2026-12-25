import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

// `ssh -G` is the process boundary: on this machine `github.com-work` is GitHub.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawnSync: ((command: string, args: string[], options: Parameters<typeof actual.spawnSync>[2]) => {
      if (command === "git") return actual.spawnSync(command, args, options);
      const host = args[args.length - 1];
      return {
        status: 0,
        stdout: `hostname ${host === "github.com-work" ? "github.com" : host}\n`,
        stderr: "",
        signal: null,
        error: undefined,
      };
    }) as unknown as typeof actual.spawnSync,
  };
});

import { authorizeRecentProjectRuntimeRoot } from "./recentProjectRuntimeAuthorization";
import { readGitOriginUrlAsync, toShallowRecentProjectSummary } from "./recentProjectSummary";
import { findProjectCopyOnMachineForRepo, findRecentProjectForRepo, localRecentsThatAnswer, projectCopiesOnMachines } from "./repoProjectResolver";
import type { RecentProjectSummary, RemoteRuntimeConnectionStatus } from "../../../shared/types";

// Taken for a clone, the folder would be offered as a copy of the repository and get its work.
it.each<[string, (root: string) => string, string | null]>([
  ["its main checkout is on a drive that is not plugged in", (root) => path.join(root, "drive", "app"), "app"],
  ["what its pointer names is a file", (root) => { fs.writeFileSync(path.join(root, "app"), ""); return path.join(root, "app"); }, null],
])("lists a Git worktree when %s", (_label, mainOf, displayName) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ade-recent-worktree-")));
  try {
    const main = mainOf(root);
    const worktree = path.join(root, "feature");
    fs.mkdirSync(worktree);
    fs.writeFileSync(path.join(worktree, ".git"), `gitdir: ${path.join(main, ".git", "worktrees", "feature")}\n`);
    expect(toShallowRecentProjectSummary({ rootPath: worktree, displayName: "feature", lastOpenedAt: "" }).worktreeOf ?? null)
      .toEqual(displayName ? { rootPath: main, displayName, missing: true } : null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("the project a GitHub link opens", () => {
  const repo = { repoOwner: "example", repoName: "app" };
  const origin = "https://github.com/example/app.git";

  // Any blocking read of a dead mount holds Electron's main thread for good.
  it("never reads a folder here that the brain refused or that does not answer, and opens the clone", async () => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ade-link-project-")));
    const folder = (name: string) => {
      const rootPath = path.join(root, name);
      fs.mkdirSync(path.join(rootPath, ".git"), { recursive: true });
      fs.writeFileSync(path.join(rootPath, ".git", "config"), `[remote "origin"]\n\turl = ${origin}\n`);
      return { rootPath, displayName: name, lastOpenedAt: "" };
    };
    const [refused, hung, clone] = [folder("refused"), folder("hung"), folder("clone")];
    const worktree = folder("worktree");
    const marksOf = ({ rootPath }: { rootPath: string }) => {
      expect(rootPath).not.toBe(refused.rootPath);
      if (rootPath === hung.rootPath) return { exists: true, folderState: "unknown" as const };
      return { exists: true, worktreeOf: rootPath === worktree.rootPath ? { rootPath: clone.rootPath, displayName: "clone" } : null };
    };
    const dead = (target: unknown) => [refused, hung].some(({ rootPath }) => String(target).startsWith(rootPath));
    const reads = (["statSync", "existsSync", "readFileSync"] as const).map((name) => vi.spyOn(fs, name));
    try {
      const find = async (entries: Array<typeof clone>) =>
        await findRecentProjectForRepo(
          await localRecentsThatAnswer(entries, (rootPath) => rootPath === refused.rootPath, async (asked) => asked.map(marksOf)),
          repo,
        );
      expect(await find([refused, hung, worktree])).toBeNull();
      expect(await find([refused, hung, worktree, clone])).toEqual({ rootPath: clone.rootPath, displayName: "clone" });
      expect(reads.flatMap((read) => (read.mock.calls as unknown[][]).map(([target]) => target)).filter(dead)).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("takes a connected machine's word for which copies it still has", async () => {
    const removed: RecentProjectSummary = {
      rootPath: "/box/removed", displayName: "removed", lastOpenedAt: "", exists: true, kind: "remote",
      remote: { targetId: "box", projectId: "p-removed", runtimeName: "Box", gitOriginUrl: origin } as RecentProjectSummary["remote"],
    };
    const unplugged = { projectId: "p-unplugged", rootPath: "/box/unplugged", displayName: "unplugged", gitOriginUrl: origin, folderState: "driveMissing" };
    const open = async (state: string, projects: unknown[], projectsListed?: true) => {
      const box = { state, target: { id: "box", name: "Box" }, projects, projectsListed } as unknown as RemoteRuntimeConnectionStatus;
      return (await findProjectCopyOnMachineForRepo(projectCopiesOnMachines([box], [removed]), repo))?.remote?.projectId;
    };
    expect(await open("connected", [unplugged], true)).toBe("p-unplugged");
    expect(await open("connected", [], true)).toBeUndefined();
    // Its list has not arrived, or it is not connected: the recent is all this app knows.
    expect(await open("connected", [])).toBe("p-removed");
    expect(await open("error", [unplugged], true)).toBe("p-removed");
  });
});

describe("authorizeRecentProjectRuntimeRoot", () => {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ade-runtime-root-")));
  afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));
  const checkout = (name: string, originUrl: string): string => {
    const root = path.join(temp, name);
    fs.mkdirSync(path.join(root, ".git"), { recursive: true });
    fs.writeFileSync(path.join(root, ".git", "config"), `[remote "origin"]
	url = ${originUrl}
`);
    return root;
  };
  const ade = checkout("ade", "git@github.com:arul28/ADE.git");
  // Its record still says ADE; the origin on disk was changed since.
  const repointed = checkout("repointed", "git@github.com:arul28/Versic.git");

  it("authorizes an existing recent checkout of the active repository", () => {
    expect(authorizeRecentProjectRuntimeRoot({
      requestedRootPath: ade,
      activeGitOriginUrl: "git@github.com:arul28/ADE.git",
      localRecentProjects: [{
        rootPath: ade,
        displayName: "ADE",
        lastOpenedAt: "2026-07-28T00:00:00.000Z",
        exists: true,
        kind: "local",
        gitOriginUrl: "https://github.com/arul28/ade.git",
      }],
    })).toBe(ade);
  });

  it("rejects a recent checkout from a different repository", () => {
    expect(authorizeRecentProjectRuntimeRoot({
      requestedRootPath: repointed,
      activeGitOriginUrl: "git@github.com:arul28/ADE.git",
      localRecentProjects: [{
        rootPath: repointed,
        displayName: "Versic",
        lastOpenedAt: "2026-07-28T00:00:00.000Z",
        exists: true,
        kind: "local",
        gitOriginUrl: "git@github.com:arul28/Versic.git",
      }],
    })).toBeNull();
  });

  it("rejects missing, origin-less, and non-recent paths", () => {
    const localRecentProjects = [{
      rootPath: "/Users/admin/ADE",
      displayName: "ADE",
      lastOpenedAt: "2026-07-28T00:00:00.000Z",
      exists: false,
      kind: "local" as const,
      gitOriginUrl: "git@github.com:arul28/ADE.git",
    }];
    expect(authorizeRecentProjectRuntimeRoot({
      requestedRootPath: "/Users/admin/ADE",
      activeGitOriginUrl: "git@github.com:arul28/ADE.git",
      localRecentProjects,
    })).toBeNull();
    expect(authorizeRecentProjectRuntimeRoot({
      requestedRootPath: "/Users/admin/Other",
      activeGitOriginUrl: "git@github.com:arul28/ADE.git",
      localRecentProjects,
    })).toBeNull();
  });

  it("never resolves another machine's SSH alias against this machine's ssh config", () => {
    const localRecentProjects = [{
      rootPath: ade,
      displayName: "ADE",
      lastOpenedAt: "2026-07-28T00:00:00.000Z",
      exists: true,
      kind: "local" as const,
      gitOriginUrl: "git@github.com:arul28/ADE.git",
    }];
    const authorize = (activeGitOriginUrl: string, activeOriginIsPeer: boolean) =>
      authorizeRecentProjectRuntimeRoot({
        requestedRootPath: ade,
        activeGitOriginUrl,
        activeOriginIsPeer,
        localRecentProjects,
      });
    // The alias is this machine's own, so it resolves here.
    expect(authorize("git@github.com-work:arul28/ADE.git", false)).toBe(ade);
    // The same text from a peer names a host in the peer's ssh config.
    expect(authorize("git@github.com-work:arul28/ADE.git", true)).toBeNull();
    // A current peer sends the canonical form.
    expect(authorize("https://github.com/arul28/ade", true)).toBe(ade);
    expect(authorize("https://github.com/arul28/Versic", true)).toBeNull();
  });

  // A chat's work copy here, made for a chat on another machine, lives in a
  // project this machine's ADE registered and this window never opened. The
  // window reaches it only when it exists here, exactly at the requested
  // root, and its origin ON DISK is the window's repository.
  describe("a registered project this window never opened", () => {
    const missing = path.join(temp, "gone");
    const registered = (rootPath: string, gitOriginUrl = "git@github.com:arul28/ADE.git") => () => ({ rootPath, gitOriginUrl });

    it.each([
      ["the same repository, exactly at the root", ade, registered(ade), "git@github.com:arul28/ADE.git", false, ade],
      ["another repository on disk, whatever was recorded", repointed, registered(repointed), "git@github.com:arul28/ADE.git", false, null],
      ["a registered root whose folder is gone", missing, registered(missing), "git@github.com:arul28/ADE.git", false, null],
      ["a registry answer for another root than the one asked", path.join(ade, "sub"), registered(ade), "git@github.com:arul28/ADE.git", false, null],
      ["a registry that cannot be read", ade, () => { throw new Error("locked"); }, "git@github.com:arul28/ADE.git", false, null],
      // The peer rules themselves are the recent-project test's above.
      ["a peer's canonical origin of the same repository", ade, registered(ade), "https://github.com/arul28/ade", true, ade],
    ] as const)("%s", (_label, requestedRootPath, findRegisteredProject, activeGitOriginUrl, activeOriginIsPeer, expected) => {
      const answer = authorizeRecentProjectRuntimeRoot({
        requestedRootPath,
        activeGitOriginUrl,
        activeOriginIsPeer,
        localRecentProjects: [],
        findRegisteredProject,
        logger: { warn: () => {} },
      });
      expect(answer).toBe(expected);
      // Never more than the folder asked for, and only one this machine has.
      if (answer) {
        expect(answer).toBe(requestedRootPath);
        expect(fs.existsSync(answer)).toBe(true);
      }
    });

    it("knows the folder through a link to it, and answers with the registered root", () => {
      const link = path.join(temp, "link");
      fs.symlinkSync(ade, link, "junction");
      const authorize = (requestedRootPath: string, recentRoot: string | null) => authorizeRecentProjectRuntimeRoot({
        requestedRootPath,
        activeGitOriginUrl: "git@github.com:arul28/ADE.git",
        localRecentProjects: recentRoot
          ? [{ rootPath: recentRoot, displayName: "ADE", lastOpenedAt: "", exists: true, kind: "local", gitOriginUrl: null }]
          : [],
        findRegisteredProject: recentRoot ? undefined : registered(ade),
      });
      expect(authorize(link, null)).toBe(ade);
      expect(authorize(ade, link)).toBe(link);
      // A link to another repository is that repository.
      const elsewhere = path.join(temp, "elsewhere");
      fs.symlinkSync(repointed, elsewhere, "junction");
      expect(authorize(elsewhere, elsewhere)).toBeNull();
    });

    it("reads an origin that an included config file sets, over the one recorded", () => {
      const root = path.join(temp, "included");
      execFileSync("git", ["init", "-q", root]);
      fs.appendFileSync(path.join(root, ".git", "config"), "[include]\n\tpath = origin.inc\n");
      const setOrigin = (url: string) => fs.writeFileSync(path.join(root, ".git", "origin.inc"), `[remote "origin"]\n\turl = ${url}\n`);
      const authorize = () => authorizeRecentProjectRuntimeRoot({
        requestedRootPath: root,
        activeGitOriginUrl: "git@github.com:arul28/ADE.git",
        localRecentProjects: [],
        findRegisteredProject: () => ({ rootPath: root, gitOriginUrl: "git@github.com:arul28/ADE.git" }),
      });
      setOrigin("https://github.com/arul28/ade.git");
      expect(authorize()).toBe(root);
      setOrigin("https://github.com/arul28/another-repository.git");
      // Git is not asked again for every call: its answer stands a few seconds.
      expect(authorize()).toBe(root);
      const later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5_001);
      try {
        expect(authorize()).toBeNull();
        // Nor does a git that will not start leave the recorded origin to vouch
        // for the folder, on the first call or on those its failure stands for.
        later.mockReturnValue(Date.now() + 5_001);
        vi.stubEnv("PATH", temp);
        expect(authorize()).toBeNull();
        expect(authorize()).toBeNull();
      } finally {
        vi.unstubAllEnvs();
        later.mockRestore();
      }
    });

    // The record of the folder still says ADE each time: it never vouches.
    it.each<[string, (root: string) => void]>([
      ["includes a config file that git cannot parse", (root) => {
        fs.writeFileSync(path.join(root, ".git", "config"), "[include]\n\tpath = broken.inc\n");
        fs.writeFileSync(path.join(root, ".git", "broken.inc"), "[remote \"origin\"\n");
      }],
      ["lost its origin", (root) => { execFileSync("git", ["-C", root, "remote", "remove", "origin"]); }],
      ["is no longer a repository", (root) => { fs.rmSync(path.join(root, ".git"), { recursive: true }); }],
    ])("refuses a folder that %s", (label, change) => {
      const root = path.join(temp, label.replaceAll(" ", "-"));
      execFileSync("git", ["init", "-q", root]);
      execFileSync("git", ["-C", root, "remote", "add", "origin", "git@github.com:arul28/ADE.git"]);
      const authorize = (recent: boolean) => authorizeRecentProjectRuntimeRoot({
        requestedRootPath: root,
        activeGitOriginUrl: "git@github.com:arul28/ADE.git",
        localRecentProjects: recent
          ? [{ rootPath: root, displayName: "ADE", lastOpenedAt: "", exists: true, kind: "local", gitOriginUrl: "git@github.com:arul28/ADE.git" }]
          : [],
        findRegisteredProject: registered(root),
        logger: { warn: () => {} },
      });
      expect(authorize(true)).toBe(root);
      change(root);
      expect([authorize(true), authorize(false)]).toEqual([null, null]);
    });

    // "No origin" would let a caller clear the origin on the folder's record.
    it("tells a config git cannot parse from a repository with no origin, off the event loop too", async () => {
      const root = path.join(temp, "async-unparsable");
      execFileSync("git", ["init", "-q", root]);
      fs.appendFileSync(path.join(root, ".git", "config"), "[include]\n\tpath = extra.inc\n");
      const include = (text: string) => fs.writeFileSync(path.join(root, ".git", "extra.inc"), text);
      include("[core]\n\tpager = cat\n");
      await expect(readGitOriginUrlAsync(root, { throwOnTransient: true })).resolves.toBeNull();
      include("[remote \"origin\"\n");
      const later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5_001);
      try {
        await expect(readGitOriginUrlAsync(root, { throwOnTransient: true })).rejects.toThrow("git config gave no answer");
        await expect(readGitOriginUrlAsync(root)).resolves.toBeNull();
      } finally {
        later.mockRestore();
      }
    });

    // arul28/ADE became arul28/DAEX: this machine holds a checkout on each
    // origin. The registry's links (GitHub id, account project) join them,
    // but only while each folder still has the origin its link was recorded for.
    describe("a renamed repository's checkout on its other origin", () => {
      const renamed = checkout("renamed", "git@github.com:arul28/DAEX.git");
      // A folder with no git config to read: only its recorded origin names it.
      const unreadable = path.join(temp, "unreadable");
      fs.mkdirSync(unreadable, { recursive: true });
      const links = { githubRepoId: 7, accountProjectId: "ap_" + "a".repeat(32), accountProjectUserId: "user_1" };
      type Links = { githubRepoId?: number; accountProjectId?: string; accountProjectUserId?: string };
      const registry = (records: Record<string, { gitOriginUrl: string } & Links>) => (rootPath: string) =>
        records[rootPath] ? { rootPath, ...records[rootPath] } : null;
      const adeOrigin = "git@github.com:arul28/ADE.git";
      const daexOrigin = "git@github.com:arul28/DAEX.git";

      it.each([
        ["the same GitHub repository id", registry({ [renamed]: { gitOriginUrl: daexOrigin, githubRepoId: 7 }, [ade]: { gitOriginUrl: adeOrigin, githubRepoId: 7 } }), null, renamed],
        ["the same account project of the same account", registry({ [renamed]: { gitOriginUrl: daexOrigin, ...links, githubRepoId: undefined }, [ade]: { gitOriginUrl: adeOrigin, ...links, githubRepoId: undefined } }), null, renamed],
        ["the same account project of another account", registry({ [renamed]: { gitOriginUrl: daexOrigin, ...links, githubRepoId: undefined }, [ade]: { gitOriginUrl: adeOrigin, ...links, githubRepoId: undefined, accountProjectUserId: "user_2" } }), null, null],
        ["another GitHub repository id", registry({ [renamed]: { gitOriginUrl: daexOrigin, githubRepoId: 8 }, [ade]: { gitOriginUrl: adeOrigin, githubRepoId: 7 } }), null, null],
        ["a requested folder's link recorded for an origin it no longer has", registry({ [repointed]: { gitOriginUrl: adeOrigin, githubRepoId: 7 }, [ade]: { gitOriginUrl: adeOrigin, githubRepoId: 7 } }), null, null, repointed],
        ["the tab folder's link recorded for an origin it no longer has", registry({ [renamed]: { gitOriginUrl: daexOrigin, githubRepoId: 7 }, [ade]: { gitOriginUrl: "git@github.com:arul28/Versic.git", githubRepoId: 7 } }), null, null],
        ["a requested folder whose origin cannot be read, on its recorded origin's link", registry({ [unreadable]: { gitOriginUrl: daexOrigin, githubRepoId: 7 }, [ade]: { gitOriginUrl: adeOrigin, githubRepoId: 7 } }), null, null, unreadable],
        ["the tab folder not registered", registry({ [renamed]: { gitOriginUrl: daexOrigin, githubRepoId: 7 } }), null, null],
        ["a peer tab whose copy has the same GitHub id", registry({ [renamed]: { gitOriginUrl: daexOrigin, githubRepoId: 7 } }), { githubRepoId: 7 }, renamed],
        ["a peer tab whose copy has the same account project", registry({ [renamed]: { gitOriginUrl: daexOrigin, ...links } }), { accountProjectId: links.accountProjectId }, renamed],
        ["a peer tab whose copy names another repository", registry({ [renamed]: { gitOriginUrl: daexOrigin, ...links } }), { githubRepoId: 8, accountProjectId: "ap_" + "b".repeat(32) }, null],
      ] as const)("%s", (_label, findRegisteredProject, activePeerLinks, expected, requestedRootPath: string = renamed) => {
        expect(authorizeRecentProjectRuntimeRoot({
          requestedRootPath,
          activeGitOriginUrl: activePeerLinks ? "https://github.com/arul28/ade" : adeOrigin,
          activeOriginIsPeer: Boolean(activePeerLinks),
          activeRootPath: activePeerLinks ? null : ade,
          activePeerLinks,
          localRecentProjects: [],
          findRegisteredProject,
          logger: { warn: () => {} },
        })).toBe(expected);
      });
    });
  });
});