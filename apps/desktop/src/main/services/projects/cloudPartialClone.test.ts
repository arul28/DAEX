import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { materializePrimaryPaths, revealLeanPrimaryWork } from "./cloudPartialClone";
import { createProjectScaffoldService } from "./projectScaffoldService";

// A DAEX Cloud lane's clone checks files out once, in the lane's worktree.
// The main folder keeps a lean index: if it read as dirty, or if the lane's
// worktree came out partial, every cloud lane would break without an error.

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never;
const ENV_KEYS = ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GIT_CONFIG_KEY_1", "GIT_CONFIG_VALUE_1", "ADE_CLOUD_INSTANCE_ID", "ADE_HOME"] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const roots: string[] = [];

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

// DAEX Cloud computers run Linux or macOS; the exec bit and file:// paths below are POSIX.
describe.skipIf(process.platform === "win32")("a DAEX Cloud lane's clone", () => {
  it("leaves a clean lean main folder, a full lane worktree, and puts named setup files back", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ade-lean-clone-")));
    roots.push(root);
    const src = path.join(root, "src");
    fs.mkdirSync(path.join(src, "apps/web"), { recursive: true });
    fs.mkdirSync(path.join(src, "scripts"));
    fs.mkdirSync(path.join(src, ".daex"));
    git(src, "init", "-q", "-b", "main");
    git(src, "config", "user.email", "t@example.com");
    git(src, "config", "user.name", "T");
    git(src, "config", "commit.gpgsign", "false");
    fs.writeFileSync(path.join(src, "package.json"), "{}\n");
    fs.writeFileSync(path.join(src, ".daex/notes.md"), "notes\n");
    fs.writeFileSync(path.join(src, "apps/web/index.js"), "export {};\n");
    fs.writeFileSync(path.join(src, "apps/web/.env.example"), "PORT=1\n");
    fs.writeFileSync(path.join(src, "scripts/setup.sh"), "#!/bin/sh\n", { mode: 0o755 });
    git(src, "add", "-A");
    git(src, "commit", "-qm", "init");
    git(src, "config", "uploadpack.allowFilter", "true");
    git(src, "config", "uploadpack.allowAnySHA1InWant", "true");

    // The GitHub URL the clone service requires, served from the local repository.
    Object.assign(process.env, {
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: `url.file://${src}.insteadOf`,
      GIT_CONFIG_VALUE_0: "https://github.com/o/r.git",
      GIT_CONFIG_KEY_1: "protocol.file.allow",
      GIT_CONFIG_VALUE_1: "always",
      ADE_CLOUD_INSTANCE_ID: "abcdefghij",
      ADE_HOME: path.join(root, "home/.ade"),
    });
    // The `daex git credential` launcher a partial clone records.
    fs.mkdirSync(path.join(root, "home/.ade/bin"), { recursive: true });
    fs.writeFileSync(path.join(root, "home/.ade/bin/ade"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const service = createProjectScaffoldService({ logger, githubService: { getGitTransportTokenOrThrowAsync: async () => { throw new Error("none"); } } as never });
    const { rootPath } = await service.cloneRepository({ url: "https://github.com/o/r.git", parentDir: path.join(root, "Projects") }, { partialClone: true });

    expect(git(rootPath, "config", "--get", "remote.origin.partialclonefilter")).toBe("blob:none");
    expect(git(rootPath, "config", "--get-all", "remote.origin.fetch")).toBe("+refs/heads/*:refs/remotes/origin/*");
    expect(git(rootPath, "status", "--porcelain", "--untracked-files=no")).toBe("");
    expect(fs.existsSync(path.join(rootPath, "package.json"))).toBe(true);
    expect(fs.existsSync(path.join(rootPath, ".daex/notes.md"))).toBe(true);
    expect(fs.existsSync(path.join(rootPath, "apps"))).toBe(false);

    // The lane, as the lane service adds it: from the main folder, every file, no skip-worktree bits.
    const lane = path.join(root, "lane");
    git(rootPath, "worktree", "add", "-q", "-b", "ade/lane", lane, "origin/main");
    expect(fs.existsSync(path.join(lane, "apps/web/index.js"))).toBe(true);
    expect(git(lane, "status", "--porcelain")).toBe("");
    expect(git(lane, "ls-files", "-v").split("\n").every((line) => line.startsWith("H "))).toBe(true);

    // A template's tracked sources come back in the main folder; nothing outside the repository does.
    expect(await materializePrimaryPaths(rootPath, ["apps/web/.env.example", "scripts/setup.sh", "../outside"], logger)).toBe(2);
    expect(fs.existsSync(path.join(rootPath, "apps/web/.env.example"))).toBe(true);
    expect(fs.statSync(path.join(rootPath, "scripts/setup.sh")).mode & 0o111).not.toBe(0);
    expect(fs.existsSync(path.join(rootPath, "apps/web/index.js"))).toBe(false);
    expect(git(rootPath, "status", "--porcelain", "--untracked-files=no")).toBe("");

    // Work written by hand on a path the folder keeps off disk is hidden from git until DAEX reads unsaved work.
    fs.writeFileSync(path.join(rootPath, "apps/web/index.js"), "export const changed = 1;\n");
    expect(git(rootPath, "status", "--porcelain", "--untracked-files=no")).toBe("");
    expect(await revealLeanPrimaryWork(rootPath, logger)).toBe(1);
    expect(git(rootPath, "status", "--porcelain", "--untracked-files=no")).toBe("M apps/web/index.js");

    // Putting the whole repository back (a compose template) never overwrites a file someone wrote.
    git(rootPath, "update-index", "--skip-worktree", "apps/web/index.js");
    await materializePrimaryPaths(rootPath, ["."], logger);
    expect(fs.readFileSync(path.join(rootPath, "apps/web/index.js"), "utf8")).toBe("export const changed = 1;\n");
    expect(git(rootPath, "status", "--porcelain", "--untracked-files=no")).toBe("M apps/web/index.js");
  }, 60_000);
});
