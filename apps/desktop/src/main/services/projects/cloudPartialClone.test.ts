import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  canSkipJsInstallForWarmSnapshot,
  cloneWorktreeNodeModulesFromSnapshot,
  computeRepoLockfileFingerprint,
  isPureJsInstallCommand,
  laneSetupPrimaryPaths,
  materializePrimaryPaths,
  revealLeanPrimaryWork,
  seedWorktreeNodeModulesFromSnapshot,
  type SnapshotDeltaSyncResult,
  wasWorktreeSeededFromSnapshot,
  worktreeNodeModulesPresent,
} from "./cloudPartialClone";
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

  it.each(["main", "trunk"])("syncs a lean monorepo snapshot to %s, seeds node_modules and preserves dirty checkouts", async (branch) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ade-snap-delta-")));
    roots.push(root);
    const src = path.join(root, "src");
    fs.mkdirSync(path.join(src, "src"), { recursive: true });
    git(src, "init", "-q", "-b", "main");
    git(src, "config", "user.email", "t@example.com");
    git(src, "config", "user.name", "T");
    git(src, "config", "commit.gpgsign", "false");
    fs.writeFileSync(path.join(src, "package.json"), '{"name":"demo","version":"1.0.0"}\n');
    fs.writeFileSync(path.join(src, "package-lock.json"), '{"lockfileVersion":3,"v":1}\n');
    fs.writeFileSync(path.join(src, "OBSOLETE.txt"), "will be deleted\n");
    fs.writeFileSync(path.join(src, "src/app.ts"), "export const v = 1;\n");
    git(src, "add", "-A");
    git(src, "commit", "-qm", "v1");
    git(src, "config", "uploadpack.allowFilter", "true");
    git(src, "config", "uploadpack.allowAnySHA1InWant", "true");

    Object.assign(process.env, {
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: `url.file://${src}.insteadOf`,
      GIT_CONFIG_VALUE_0: "https://github.com/o/demo.git",
      GIT_CONFIG_KEY_1: "protocol.file.allow",
      GIT_CONFIG_VALUE_1: "always",
      ADE_CLOUD_INSTANCE_ID: "snapinst01",
      ADE_HOME: path.join(root, "home/.ade"),
    });
    fs.mkdirSync(path.join(root, "home/.ade/bin"), { recursive: true });
    fs.writeFileSync(path.join(root, "home/.ade/bin/ade"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const service = createProjectScaffoldService({ logger, githubService: { getGitTransportTokenOrThrowAsync: async () => { throw new Error("none"); } } as never });
    const projectsDir = path.join(root, "Projects");
    const { rootPath } = await service.cloneRepository({ url: "https://github.com/o/demo.git", parentDir: projectsDir }, { partialClone: true });

    // Simulate the scrubbed snapshot without local runtime state or credentials.
    const bakedSha = git(rootPath, "rev-parse", "HEAD");
    const bakedLock = computeRepoLockfileFingerprint(rootPath);
    expect(bakedLock).toMatch(/^[0-9a-f]{64}$/);
    fs.rmSync(path.join(rootPath, ".ade"), { recursive: true, force: true });
    fs.rmSync(path.join(rootPath, ".daex"), { recursive: true, force: true });
    git(rootPath, "config", "--local", "--unset-all", "credential.https://github.com.helper");
    fs.mkdirSync(path.join(rootPath, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(rootPath, "node_modules", "pkg", "index.js"), "module.exports = 'warm';\n");

    fs.mkdirSync(path.join(rootPath, "apps/web/node_modules/pkg"), { recursive: true });
    fs.writeFileSync(path.join(rootPath, "apps/web/node_modules/pkg/index.js"), "cached");
    if (branch !== "main") git(src, "branch", "-m", "main", branch);

    // Advance upstream remote by 2 commits (including deleting OBSOLETE.txt and updating package-lock.json).
    fs.rmSync(path.join(src, "OBSOLETE.txt"));
    fs.writeFileSync(path.join(src, "src/app.ts"), "export const v = 2;\n");
    git(src, "add", "-A");
    git(src, "commit", "-qm", "v2");
    fs.writeFileSync(path.join(src, "package-lock.json"), '{"lockfileVersion":3,"v":2}\n');
    git(src, "add", "-A");
    git(src, "commit", "-qm", "v3");
    const latestSha = git(src, "rev-parse", "HEAD");

    const marker = path.join(rootPath, ".daex", "snapshot-provenance.json");
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, "{}");
    const syncedDeltas: SnapshotDeltaSyncResult[] = [];
    const reuse = () => service.cloneRepository({ url: "https://github.com/o/demo.git", parentDir: projectsDir }, {
      reuseExistingCheckout: true, partialClone: true, snapshotSync: { commitSha: bakedSha, lockfileFingerprint: bakedLock },
      onSnapshotSync: (delta) => { syncedDeltas.push(delta); },
    });
    // Somebody's change is never written over: the folder stays, and the answer says that it is old.
    const local = path.join(rootPath, "OBSOLETE.txt");
    fs.writeFileSync(local, "personal edit");
    await reuse();
    expect(syncedDeltas.pop()).toMatchObject({ ok: false, commitsBehind: 2 });
    expect(fs.readFileSync(local, "utf8")).toBe("personal edit");
    expect(git(rootPath, "rev-parse", "HEAD")).toBe(bakedSha);
    git(rootPath, "restore", "OBSOLETE.txt");
    if (branch !== "main") {
      // The computer stopped inside the last update: HEAD had moved, the new index wasn't in place yet.
      git(rootPath, "update-ref", "HEAD", latestSha);
      fs.writeFileSync(path.join(rootPath, ".git", "index.daex-lean"), "");
    }

    await reuse();
    const synced = syncedDeltas[0];

    expect(synced?.ok).toBe(true);
    expect(synced?.defaultBranch).toBe(branch);
    expect(git(rootPath, "branch", "--show-current")).toBe(branch);
    expect(git(rootPath, "rev-parse", "--abbrev-ref", "@{u}")).toBe("origin/" + branch);
    expect(synced?.commitSha).toBe(latestSha);
    expect(synced?.commitsBehind).toBe(2);
    expect(synced?.lockfileChanged).toBe(true);
    expect(synced?.leanPrimary).toBe(true);
    expect(fs.existsSync(path.join(rootPath, "OBSOLETE.txt"))).toBe(false);
    expect(fs.existsSync(path.join(rootPath, ".daex"))).toBe(true);
    expect(fs.existsSync(path.join(rootPath, "node_modules", "pkg", "index.js"))).toBe(true);
    expect(git(rootPath, "config", "--local", "--get-all", "credential.https://github.com.helper")).toContain("git credential");
    expect(git(rootPath, "status", "--porcelain", "--untracked-files=no")).toBe("");

    // Seeding node_modules into a lane worktree moves it in O(1) and marks worktree seeded.
    const worktree = path.join(root, "lane-wt");
    git(rootPath, "worktree", "add", "-q", "-b", "ade/snap-lane", worktree, "origin/" + branch);
    expect(seedWorktreeNodeModulesFromSnapshot(rootPath, worktree, logger)).toBe(true);
    expect(wasWorktreeSeededFromSnapshot(worktree)).toBe(true);
    expect(fs.readFileSync(path.join(worktree, "node_modules", "pkg", "index.js"), "utf8")).toBe("module.exports = 'warm';\n");
    expect(canSkipJsInstallForWarmSnapshot(worktree)).toBe(true);
    fs.writeFileSync(path.join(worktree, "package.json"), '{"name":"demo","scripts":{"preinstall":"node gen.js"}}\n');
    expect(canSkipJsInstallForWarmSnapshot(worktree)).toBe(false);
    fs.writeFileSync(path.join(worktree, "package.json"), '{"name":"mono","workspaces":["packages/*"]}\n');
    expect(canSkipJsInstallForWarmSnapshot(worktree)).toBe(false);

    // Pure JS install detector matches plain installs (including Windows .cmd) and rejects custom scripts/filters.
    expect(isPureJsInstallCommand(["npm", "ci"])).toBe(true);
    expect(isPureJsInstallCommand(["npm.cmd", "ci"])).toBe(true);
    expect(isPureJsInstallCommand(["pnpm", "install", "--frozen-lockfile"])).toBe(true);
    expect(isPureJsInstallCommand(["yarn"])).toBe(true);
    expect(isPureJsInstallCommand(["npm", "run", "build"])).toBe(false);
    expect(isPureJsInstallCommand(["pnpm", "--filter", "web", "install"])).toBe(false);

    expect(fs.existsSync(marker)).toBe(false);
    // A restart runs it again.
    await reuse();
    expect(syncedDeltas.pop()).toMatchObject({ ok: true, commitSha: latestSha });
    fs.rmSync(path.join(rootPath, ".git", "index"), { force: true });
    await expect(reuse()).rejects.toThrow(/preserved/);
    expect(git(rootPath, "rev-parse", "HEAD")).toBe(latestSha);
  }, 60_000);
});

describe("laneSetupPrimaryPaths", () => {
  it("scopes scriptPath and injectPrimaryPath to the current platform across flat commands and structured steps", () => {
    // Cross-platform template: macOS clones from $PRIMARY_WORKTREE_PATH or runs macosScriptPath, Linux runs npm ci.
    expect(laneSetupPrimaryPaths([{
      envFiles: [{ source: "apps/web/.env.example", dest: "apps/web/.env" }],
      setupScript: {
        injectPrimaryPath: true,
        macosScriptPath: "scripts/mac-setup.sh",
        windowsScriptPath: "scripts/win-setup.ps1",
        macosCommands: ["cp -cR \"$PRIMARY_WORKTREE_PATH/scripts/mac.sh\" ."],
        linuxCommands: ["npm ci"],
      },
    }], "linux")).toEqual(["apps/web/.env.example"]);

    // On macOS the same template resolves macosScriptPath -> full materialization.
    expect(laneSetupPrimaryPaths([{
      setupScript: {
        injectPrimaryPath: true,
        macosScriptPath: "scripts/mac-setup.sh",
        linuxCommands: ["npm ci"],
      },
    }], "darwin")).toEqual(["."]);

    // Structured steps (Lane 2): macOS step uses primary, Linux step runs npm ci -> no full checkout on Linux.
    expect(laneSetupPrimaryPaths([{
      setupScript: {
        injectPrimaryPath: true,
        steps: [
          {
            id: "deps",
            macosCommands: ["cp -cR \"$PRIMARY_WORKTREE_PATH/apps/desktop/node_modules\" apps/desktop/node_modules"],
            linuxCommands: ["npm --prefix apps/desktop ci"],
            phase: "background",
          },
        ],
      },
    }], "linux")).toEqual([]);

    // Active-platform scriptPath or docker.composePath still materializes the full primary repo.
    expect(laneSetupPrimaryPaths([{ setupScript: { linuxScriptPath: "scripts/linux.sh" } }], "linux")).toEqual(["."]);
    expect(laneSetupPrimaryPaths([{ docker: { composePath: "docker-compose.yml" } }], "linux")).toEqual(["."]);
  });

  it("skips full materialization for Darwin-only guards and ignored dep folders, but preserves real tracked primary reads", () => {
    // Darwin-only guard in unixCommands does not materialize on Linux, but does on macOS.
    const darwinGuarded = {
      setupScript: {
        injectPrimaryPath: true,
        unixCommands: ["if [ \"$(uname -s)\" = \"Darwin\" ]; then cp \"$PRIMARY_WORKTREE_PATH/scripts/mac.sh\" .; fi"],
      },
    };
    expect(laneSetupPrimaryPaths([darwinGuarded], "linux")).toEqual([]);
    expect(laneSetupPrimaryPaths([darwinGuarded], "darwin")).toEqual(["."]);

    // An else branch referencing tracked primary files MUST materialize on Linux.
    expect(laneSetupPrimaryPaths([{
      setupScript: {
        injectPrimaryPath: true,
        unixCommands: ["if [ \"$(uname -s)\" = \"Darwin\" ]; then cp -cR \"$PRIMARY_WORKTREE_PATH/node_modules\" .; else cp \"$PRIMARY_WORKTREE_PATH/config/linux.json\" .; fi"],
      },
    }], "linux")).toEqual(["."]);

    // Literal dep folder paths are returned directly (NOT ".") so materializePrimaryPaths checks the Git index:
    // untracked caches materialize 0 files while committed trees like Pods/ are still restored.
    expect(laneSetupPrimaryPaths([{
      setupScript: {
        injectPrimaryPath: true,
        linuxCommands: [
          "cp -a \"$PRIMARY_WORKTREE_PATH/node_modules\" node_modules",
          "cp -a \"$PRIMARY_WORKTREE_PATH\"/apps/desktop/node_modules apps/desktop/node_modules",
          "cp -a \"${PRIMARY_WORKTREE_PATH}/.venv\" .venv",
          "cp -R \"$PRIMARY_WORKTREE_PATH/Pods\" Pods",
        ],
      },
    }], "linux")).toEqual(["node_modules", "apps/desktop/node_modules", ".venv", "Pods"]);

    // Dynamic shell-variable dep paths for never-committed caches avoid full ".", while dynamic Pods fails closed.
    expect(laneSetupPrimaryPaths([{
      setupScript: {
        injectPrimaryPath: true,
        linuxCommands: ["for d in . apps/desktop; do cp -a \"$PRIMARY_WORKTREE_PATH/$d/node_modules\" \"$d/node_modules\"; done"],
      },
    }], "linux")).toEqual([]);
    expect(laneSetupPrimaryPaths([{
      setupScript: {
        injectPrimaryPath: true,
        linuxCommands: ["cp -R \"$PRIMARY_WORKTREE_PATH/$dir/Pods\" Pods"],
      },
    }], "linux")).toEqual(["."]);

    // Tracked path, bare $PRIMARY_WORKTREE_PATH, or parent traversal MUST materialize ".".
    expect(laneSetupPrimaryPaths([{
      setupScript: { injectPrimaryPath: true, linuxCommands: ["cp \"$PRIMARY_WORKTREE_PATH/scripts/helper.sh\" ."] },
    }], "linux")).toEqual(["."]);
    expect(laneSetupPrimaryPaths([{
      setupScript: { injectPrimaryPath: true, linuxCommands: ["SRC=\"$PRIMARY_WORKTREE_PATH\"; cp \"$SRC/a\" ."] },
    }], "linux")).toEqual(["."]);
    expect(laneSetupPrimaryPaths([{
      setupScript: { injectPrimaryPath: true, linuxCommands: ["cp \"$PRIMARY_WORKTREE_PATH/node_modules/../scripts/x.sh\" ."] },
    }], "linux")).toEqual(["."]);
  });
});


describe("warm dependency seeding for managed copies", () => {
  it("only clones matching lockfiles and never moves or shares the primary tree", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-warm-deps-"));
    roots.push(root);
    const primary = path.join(root, "primary");
    const other = path.join(root, "other");
    fs.mkdirSync(path.join(primary, "node_modules/pkg"), { recursive: true });
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(primary, "package-lock.json"), '{"lockfileVersion":3,"v":1}\n');
    fs.writeFileSync(path.join(primary, "package.json"), '{"name":"demo"}\n');
    fs.writeFileSync(path.join(primary, "node_modules/pkg/index.js"), "warm\n");
    fs.writeFileSync(path.join(other, "package-lock.json"), '{"lockfileVersion":3,"v":1}\n');
    const snapshotLock = computeRepoLockfileFingerprint(primary)!;
    expect(snapshotLock).toBeTruthy();

    // A changed lockfile input is never reused, and the primary tree stays in place.
    fs.writeFileSync(path.join(other, "package-lock.json"), '{"lockfileVersion":3,"v":2}\n');
    await expect(cloneWorktreeNodeModulesFromSnapshot(primary, other, {
      logger, snapshotLockfileFingerprint: snapshotLock, fingerprint: "fp-1",
    })).resolves.toBe("lockfile-mismatch");
    expect(fs.existsSync(path.join(other, "node_modules"))).toBe(false);
    expect(fs.existsSync(path.join(primary, "node_modules/pkg/index.js"))).toBe(true);

    // A changed primary lockfile (snapshot delta advanced) also refuses the stale tree.
    fs.writeFileSync(path.join(other, "package-lock.json"), '{"lockfileVersion":3,"v":1}\n');
    await expect(cloneWorktreeNodeModulesFromSnapshot(primary, other, {
      logger, snapshotLockfileFingerprint: "0".repeat(64), fingerprint: "fp-1",
    })).resolves.toBe("lockfile-mismatch");
    expect(fs.existsSync(path.join(other, "node_modules"))).toBe(false);

    // Matching lockfiles: clone on a CoW filesystem, otherwise leave it for a normal install.
    const result = await cloneWorktreeNodeModulesFromSnapshot(primary, other, {
      logger, snapshotLockfileFingerprint: snapshotLock, fingerprint: "fp-1",
    });
    expect(["seeded", "clone-unsupported"]).toContain(result);
    expect(fs.existsSync(path.join(primary, "node_modules/pkg/index.js"))).toBe(true);
    if (result === "seeded") {
      expect(wasWorktreeSeededFromSnapshot(other, "fp-1")).toBe(true);
      expect(wasWorktreeSeededFromSnapshot(other, "fp-2")).toBe(false);
      expect(fs.readFileSync(path.join(other, "node_modules/pkg/index.js"), "utf8")).toBe("warm\n");
      // Editing the copy stays isolated from the primary tree.
      fs.writeFileSync(path.join(other, "node_modules/pkg/index.js"), "edited\n");
      expect(fs.readFileSync(path.join(primary, "node_modules/pkg/index.js"), "utf8")).toBe("warm\n");
    } else {
      expect(fs.existsSync(path.join(other, "node_modules"))).toBe(false);
      expect(wasWorktreeSeededFromSnapshot(other, "fp-1")).toBe(false);
    }

    // An existing destination is never overwritten; a missing source is reported, not recreated.
    fs.mkdirSync(path.join(other, "blocked"), { recursive: true });
    fs.writeFileSync(path.join(other, "blocked/package-lock.json"), '{"lockfileVersion":3,"v":1}\n');
    fs.mkdirSync(path.join(other, "blocked/node_modules/mine"), { recursive: true });
    await expect(cloneWorktreeNodeModulesFromSnapshot(primary, path.join(other, "blocked"), {
      logger, snapshotLockfileFingerprint: snapshotLock, fingerprint: "fp-1",
    })).resolves.toBe("exists");
    expect(fs.existsSync(path.join(other, "blocked/node_modules/mine"))).toBe(true);
    const empty = path.join(root, "empty");
    fs.mkdirSync(empty);
    fs.writeFileSync(path.join(empty, "package-lock.json"), '{"lockfileVersion":3,"v":1}\n');
    await expect(cloneWorktreeNodeModulesFromSnapshot(path.join(root, "no-primary"), empty, {
      logger, snapshotLockfileFingerprint: snapshotLock, fingerprint: "fp-1",
    })).resolves.toBe("missing-source");
  });

  it("reports whether node_modules exists as a non-empty real directory", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-warm-present-"));
    roots.push(root);
    expect(worktreeNodeModulesPresent(root)).toBe(false);
    fs.mkdirSync(path.join(root, "node_modules"));
    expect(worktreeNodeModulesPresent(root)).toBe(false);
    fs.writeFileSync(path.join(root, "node_modules/index.js"), "x");
    expect(worktreeNodeModulesPresent(root)).toBe(true);
  });

  it("remembers the setup input fingerprint a seed was made for", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-warm-fp-"));
    roots.push(root);
    const primary = path.join(root, "primary");
    const lane = path.join(root, "lane");
    fs.mkdirSync(path.join(primary, "node_modules/pkg"), { recursive: true });
    fs.mkdirSync(lane, { recursive: true });
    fs.writeFileSync(path.join(primary, "node_modules/pkg/index.js"), "x");
    expect(seedWorktreeNodeModulesFromSnapshot(primary, lane, logger, { fingerprint: "fp-a" })).toBe(true);
    expect(wasWorktreeSeededFromSnapshot(lane)).toBe(true);
    expect(wasWorktreeSeededFromSnapshot(lane, "fp-a")).toBe(true);
    expect(wasWorktreeSeededFromSnapshot(lane, "fp-b")).toBe(false);
  });
});
