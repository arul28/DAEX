import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { FIRST_COMMIT } from "../../../../../account-directory/src/artifacts/contract";
import { writeFirstCommit } from "../git/firstCommit";
import { runGitOrThrow } from "../git/git";
import { createProjectCopyService, type ReadAccountProjectsFn } from "./projectCopyService";

function copyFixture(url: string, locked = false, readAccountProjects?: ReadAccountProjectsFn) {
  const parentDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "copy-")));
  const add = vi.fn(() => ({ projectId: "project", displayName: "project" }));
  const registered: { rootPath: string; gitOriginUrl: string }[] = [];
  const service = createProjectCopyService({
    registry: { path: path.join(parentDir, "registry.json"), list: () => registered, add },
    user: () => null,
    readAccountProjects,
    clone: async (input) => {
      expect(input.url).toBe(url);
      const cwd = path.join(input.parentDir, "project");
      fs.mkdirSync(cwd);
      const git = (...command: string[]) => runGitOrThrow(command, { cwd, timeoutMs: 10_000 });
      await git("init", "-b", "main");
      await git("remote", "add", "origin", url);
      await git("-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "--no-gpg-sign", "--allow-empty", "-m", "start");
      if (locked) fs.writeFileSync(path.join(cwd, ".git", "index.lock"), "");
      return { rootPath: cwd };
    },
  });
  const target = path.join(parentDir, "project");
  const cleanup = () => fs.rmSync(parentDir, { recursive: true, force: true });
  return { service, add, registered, target, cleanup, input: { url, parentDir, name: "project" } };
}

it("refuses to register a staged checkout while its index is locked", async () => {
  const { service, input, add, target, cleanup } = copyFixture("git@github.com:example/project.git", true);
  try {
    await expect(service.legacy(input)).rejects.toThrow(/verify the copy/);
    expect(add).not.toHaveBeenCalled();
    expect(fs.existsSync(target)).toBe(false);
  } finally {
    cleanup();
  }
});

it("preserves SSH transport when installing a verified checkout", async () => {
  const { service, input, target, cleanup } = copyFixture("ssh://git@github.com/example/project.git");
  try {
    expect(await service.legacy(input)).toMatchObject({ rootPath: target });
    expect(fs.existsSync(path.join(target, ".git", "HEAD"))).toBe(true);
  } finally {
    cleanup();
  }
});

it("copies a repository when the account's project list comes in after the plan", async () => {
  // A new cloud computer reads that list while its launch clones.
  const row = { id: "account-project", name: "project", repoKey: "repo:github.com/example/project", aliases: [] } as unknown as ReturnType<ReadAccountProjectsFn>[number];
  const read = vi.fn<Parameters<ReadAccountProjectsFn>, ReturnType<ReadAccountProjectsFn>>(() => [row]).mockReturnValueOnce([]);
  const { service, input, target, cleanup } = copyFixture("https://github.com/example/project.git", false, read);
  try {
    expect(await service.legacy(input)).toMatchObject({ rootPath: target });
  } finally {
    cleanup();
  }
});

it("clones where the repository is only a registered Git worktree, and never uses the worktree", async () => {
  const { service, input, registered, target, cleanup } = copyFixture("https://github.com/example/project.git");
  try {
    const [elsewhere, projects] = ["elsewhere", "projects"].map((name) => path.join(input.parentDir, name));
    const main = path.join(elsewhere!, "main");
    for (const dir of [main, projects!]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(input.parentDir, "default-projects-folder.json"), JSON.stringify({ dir: projects }));
    for (const command of [
      ["init", "-b", "main"],
      ["remote", "add", "origin", input.url],
      ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "--no-gpg-sign", "--allow-empty", "-m", "start"],
      ["worktree", "add", "-b", "side", target],
    ]) await runGitOrThrow(command, { cwd: main, timeoutMs: 10_000 });
    registered.push({ rootPath: target, gitOriginUrl: input.url });
    const plan = () => service.command("projects.planCopy", { source: { explicitCloneUrl: input.url }, projectName: input.name });

    expect(await plan()).toMatchObject({ placement: "clone", displayPath: path.join(projects!, "project"), reason: null });
    // A folder that really is unavailable still stops a second copy.
    registered.push({ rootPath: path.join(input.parentDir, "unplugged"), gitOriginUrl: input.url });
    expect(await plan()).toMatchObject({ placement: "blocked", reason: expect.stringContaining("unavailable") });
  } finally {
    cleanup();
  }
});

it("blocks an incomplete registered checkout with a matching origin but no commit", async () => {
  const { service, input, registered, target, cleanup } = copyFixture("git@github.com:example/project.git");
  try {
    fs.mkdirSync(target);
    await runGitOrThrow(["init", "-b", "main"], { cwd: target, timeoutMs: 10_000 });
    await runGitOrThrow(["remote", "add", "origin", input.url], { cwd: target, timeoutMs: 10_000 });
    registered.push({ rootPath: target, gitOriginUrl: input.url });
    expect(await service.command("projects.planCopy", {
      source: { explicitCloneUrl: input.url }, projectName: input.name, parentOverride: input.parentDir,
    })).toMatchObject({ placement: "blocked" });
  } finally {
    cleanup();
  }
});

it("installs a copy of a project with no commit, and finds it again after a restart", async () => {
  const url = "https://github.com/example/project.git";
  const parentDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "copy-")));
  const registered: { rootPath: string; gitOriginUrl: string }[] = [];
  const clone = vi.fn(async (input: { parentDir: string }) => {
    const empty = path.join(input.parentDir, "empty.git");
    const rootPath = path.join(input.parentDir, "project");
    await runGitOrThrow(["init", "--bare", "-b", "main", empty], { cwd: input.parentDir, timeoutMs: 10_000 });
    await runGitOrThrow(["clone", empty, rootPath], { cwd: input.parentDir, timeoutMs: 10_000 });
    await runGitOrThrow(["remote", "set-url", "origin", url], { cwd: rootPath, timeoutMs: 10_000 });
    return { rootPath };
  });
  const start = () => createProjectCopyService({
    registry: {
      path: path.join(parentDir, "registry.json"),
      list: () => registered,
      add: (rootPath: string) => {
        registered.splice(0, 1, { rootPath, gitOriginUrl: url });
        return { projectId: "project", displayName: "project" };
      },
    },
    user: () => null,
    clone,
  }).legacy({ url, parentDir, name: "project" });
  try {
    const rootPath = path.join(parentDir, "project");
    expect(await start()).toMatchObject({ rootPath });
    expect(await start()).toMatchObject({ rootPath });
    // Another computer's work came in, and a lane here is on it. The main folder itself still has no commit.
    await writeFirstCommit(rootPath);
    for (const ref of ["refs/remotes/origin/main", "refs/heads/lane"]) await runGitOrThrow(["update-ref", ref, FIRST_COMMIT.oid], { cwd: rootPath, timeoutMs: 10_000 });
    expect(await start()).toMatchObject({ rootPath });
    expect(clone).toHaveBeenCalledTimes(1);
  } finally {
    fs.rmSync(parentDir, { recursive: true, force: true });
  }
});

it("finds a copy whose origin an included file names, and makes no second one when Git can't read it", async () => {
  const { service, input, target, cleanup } = copyFixture("https://github.com/example/project.git");
  try {
    const git = (...command: string[]) => runGitOrThrow(command, { cwd: target, timeoutMs: 10_000 });
    fs.mkdirSync(target);
    await git("init", "-b", "main");
    await git("-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "--no-gpg-sign", "--allow-empty", "-m", "start");
    await git("read-tree", "HEAD");
    const origin = path.join(target, ".git", "origin.config");
    fs.writeFileSync(origin, `[remote "origin"]\n\turl = ${input.url}\n`);
    await git("config", "include.path", "origin.config");
    await service.command("projects.setDefaultFolder", { dir: input.parentDir });
    const plan = () => service.command("projects.planCopy", { source: { explicitCloneUrl: input.url }, projectName: input.name });
    expect(await plan()).toMatchObject({ placement: "found", displayPath: target });
    fs.appendFileSync(origin, "[broken\n");
    expect(await plan()).toMatchObject({ placement: "blocked", displayPath: target });
  } finally {
    cleanup();
  }
});
