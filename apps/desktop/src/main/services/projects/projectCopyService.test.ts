import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { codedError, PROJECT_PRIVATE_FILES_CODE } from "../../../shared/codedError";
import { runGitOrThrow } from "../git/git";
import { createProjectCopyService, type ReadAccountProjectsFn } from "./projectCopyService";

function copyFixture(url: string, locked = false, readAccountProjects?: ReadAccountProjectsFn, refusal?: Error) {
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
      if (refusal) throw refusal;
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

it("keeps a clone that DAEX does not open, for the person to fix, and says why", async () => {
  const refusal = codedError("Its repository has private files. Do this in the project's folder.", PROJECT_PRIVATE_FILES_CODE);
  const { service, input, add, target, cleanup } = copyFixture("https://github.com/example/project.git", false, undefined, refusal);
  try {
    const plan = await service.command("projects.planCopy", {
      source: { explicitCloneUrl: input.url }, projectName: input.name, parentOverride: input.parentDir,
    }) as { planId: string };
    const { jobId } = await service.command("projects.ensureCopy", { planId: plan.planId }) as { jobId: string };
    await vi.waitFor(async () => {
      expect(await service.command("projects.copyStatus", { jobId })).toMatchObject({ stage: "failed", reason: refusal.message });
    });
    expect(add).not.toHaveBeenCalled();
    expect(fs.readdirSync(input.parentDir)).toEqual(["project"]);
    expect(fs.existsSync(path.join(target, ".git", "HEAD"))).toBe(true);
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
