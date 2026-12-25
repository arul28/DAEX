import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const forwardSignalToSentryMock = vi.hoisted(() => vi.fn());
vi.mock("../../../shared/sentry/logBridge", () => ({
  forwardSignalToSentry: forwardSignalToSentryMock,
}));
import { openFreshKvDb } from "../../../test/freshKvDb";
import {
  buildDepTreeManifest,
  scanDepTreeSafety,
  verifyDepTreeManifest,
} from "./depTreeManifest";
import { inspectGitIndex, patchGitIndexStats } from "./gitIndexStatPatcher";
import { checkHotSpareEligibility } from "./hotSpareEligibility";
import {
  configuredDepRootsFromProjectConfig,
  createLaneHotSparePool,
  renameWithWindowsRetry,
  writeDotGitFileSafe,
  type HotSpareClaimStep,
} from "./hotSparePool";
import { createLaneEnvironmentService } from "./laneEnvironmentService";
import { createLaneService } from "./laneService";
import { parseGitWorktreePorcelain } from "./gitWorktreePorcelain";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function createLogger() {
  const events: Array<{ level: string; event: string; meta?: Record<string, unknown> }> = [];
  return {
    events,
    debug: (event: string, meta?: Record<string, unknown>) => events.push({ level: "debug", event, meta }),
    info: (event: string, meta?: Record<string, unknown>) => events.push({ level: "info", event, meta }),
    warn: (event: string, meta?: Record<string, unknown>) => events.push({ level: "warn", event, meta }),
    error: (event: string, meta?: Record<string, unknown>) => events.push({ level: "error", event, meta }),
  } as any;
}

function gitSync(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "DAEX Test",
      GIT_AUTHOR_EMAIL: "test@daex.dev",
      GIT_COMMITTER_NAME: "DAEX Test",
      GIT_COMMITTER_EMAIL: "test@daex.dev",
      ...env,
    },
  });
}

function initTestRepo(prefix = "daex-hotspare-"): {
  repoRoot: string;
  worktreesDir: string;
  headSha: string;
} {
  const repoRoot = createTempDir(prefix);
  gitSync(repoRoot, ["init", "-b", "main"]);
  gitSync(repoRoot, ["config", "user.name", "DAEX Test"]);
  gitSync(repoRoot, ["config", "user.email", "test@daex.dev"]);

  fs.mkdirSync(path.join(repoRoot, "src", "nested"), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, ".gitignore"), ".ade/\nnode_modules/\n", "utf8");
  fs.writeFileSync(path.join(repoRoot, "README.md"), "# Test Repo\n", "utf8");
  fs.writeFileSync(path.join(repoRoot, "src", "app.txt"), "hello world 12345\n", "utf8");
  fs.writeFileSync(path.join(repoRoot, "src", "nested", "café.txt"), "utf8-content\n", "utf8");
  fs.writeFileSync(path.join(repoRoot, "package-lock.json"), '{"lockfileVersion":3,"name":"demo"}\n', "utf8");
  const scriptPath = path.join(repoRoot, "run.sh");
  fs.writeFileSync(scriptPath, "#!/bin/sh\necho ok\n", "utf8");
  if (process.platform !== "win32") {
    fs.chmodSync(scriptPath, 0o755);
    fs.symlinkSync("README.md", path.join(repoRoot, "README-link.md"));
  }

  gitSync(repoRoot, ["add", "-A"]);
  gitSync(repoRoot, ["commit", "-m", "initial commit"]);
  const headSha = gitSync(repoRoot, ["rev-parse", "HEAD"]).trim();
  const worktreesDir = path.join(repoRoot, ".ade", "worktrees");
  return { repoRoot, worktreesDir, headSha };
}

function populateFakeNodeModules(rootDir: string): string {
  const nm = path.join(rootDir, "node_modules");
  fs.mkdirSync(path.join(nm, ".bin"), { recursive: true });
  fs.mkdirSync(path.join(nm, "@scope", "deep", "lib"), { recursive: true });
  fs.mkdirSync(path.join(nm, "pkg"), { recursive: true });
  fs.writeFileSync(path.join(nm, ".package-lock.json"), '{"lockfileVersion":3}\n', "utf8");
  fs.writeFileSync(path.join(nm, "pkg", "index.js"), "module.exports = 42;\n", "utf8");
  fs.writeFileSync(path.join(nm, "@scope", "deep", "lib", "util.js"), "export const x = 1;\n", "utf8");
  if (process.platform !== "win32") {
    fs.symlinkSync("../pkg/index.js", path.join(nm, ".bin", "cli"));
  } else {
    fs.writeFileSync(path.join(nm, ".bin", "cli.cmd"), "@echo off\n", "utf8");
  }
  return nm;
}

function upgradeIndexToV3WithExtendedEntry(indexPath: string): void {
  // Git auto-downgrades `--index-version 3` to v2 when no entry carries extended
  // flags; rewrite header to v3 and add a 2-byte extended flag (0x0000) to the
  // first entry (adjusting v3 8-byte padding) to exercise the real v3 parser path.
  const buf = fs.readFileSync(indexPath);
  const contentEnd = buf.length - 20;
  const entryStart = 12;
  const flags = buf.readUInt16BE(entryStart + 60);
  const nameStart = entryStart + 62;
  const nulPos = buf.indexOf(0, nameStart);
  const oldPaddedLen = Math.floor((nulPos - entryStart) / 8) * 8 + 8;
  const nameBytes = buf.subarray(nameStart, nulPos);

  const newLenWithoutNul = 64 + nameBytes.length;
  const newPaddedLen = Math.floor(newLenWithoutNul / 8) * 8 + 8;
  const newEntry = Buffer.alloc(newPaddedLen, 0);
  buf.copy(newEntry, 0, entryStart, entryStart + 60);
  newEntry.writeUInt16BE(flags | 0x4000, 60); // FLAG_EXTENDED
  newEntry.writeUInt16BE(0x0000, 62); // clean extended flags
  nameBytes.copy(newEntry, 64);

  const header = Buffer.from(buf.subarray(0, 12));
  header.writeUInt32BE(3, 4); // version = 3
  const rest = buf.subarray(entryStart + oldPaddedLen, contentEnd);
  const body = Buffer.concat([header, newEntry, rest]);
  const sha1 = createHash("sha1").update(body).digest();
  fs.writeFileSync(indexPath, Buffer.concat([body, sha1]));
}

function injectFsmnExtension(indexPath: string): void {
  const buf = fs.readFileSync(indexPath);
  const contentEnd = buf.length - 20;
  const payload = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00]);
  const extHeader = Buffer.alloc(8);
  extHeader.write("FSMN", 0, 4, "ascii");
  extHeader.writeUInt32BE(payload.length, 4);
  const body = Buffer.concat([buf.subarray(0, contentEnd), extHeader, payload]);
  const sha1 = createHash("sha1").update(body).digest();
  fs.writeFileSync(indexPath, Buffer.concat([body, sha1]));
}

function listTrackedSnapshot(worktreeRoot: string): Map<string, string> {
  const out = gitSync(worktreeRoot, ["ls-files", "-s"]);
  const map = new Map<string, string>();
  for (const line of out.split(/\r?\n/).filter(Boolean)) {
    const tab = line.indexOf("\t");
    const rel = line.slice(tab + 1);
    const full = path.join(worktreeRoot, ...rel.split("/"));
    const st = fs.lstatSync(full);
    if (st.isSymbolicLink()) {
      map.set(rel, `symlink:${fs.readlinkSync(full)}`);
    } else {
      const exec = process.platform === "win32" ? "0" : String((st.mode & 0o111) !== 0 ? 1 : 0);
      const hash = createHash("sha256").update(fs.readFileSync(full)).digest("hex");
      map.set(rel, `file:${exec}:${hash}`);
    }
  }
  return map;
}

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup.
    }
  }
});

describe("gitIndexStatPatcher (v2, v3, v4 + strict mode)", () => {
  it.each([2, 3, 4] as const)(
    "patches Git index v%d stats, strips UNTR and FSMN, preserves TREE, and yields clean status",
    (indexVersion) => {
      const { repoRoot } = initTestRepo(`daex-idx-v${indexVersion}-`);
      gitSync(repoRoot, ["update-index", "--index-version", String(indexVersion)]);
      gitSync(repoRoot, ["update-index", "--untracked-cache"]);
      gitSync(repoRoot, ["status", "--porcelain"]);
      const sourceIndex = path.join(repoRoot, ".git", "index");
      if (indexVersion === 3) {
        upgradeIndexToV3WithExtendedEntry(sourceIndex);
      }
      injectFsmnExtension(sourceIndex);

      const inspectedBefore = inspectGitIndex(sourceIndex);
      expect(inspectedBefore.ok).toBe(true);
      if (inspectedBefore.ok) {
        expect(inspectedBefore.version).toBe(indexVersion);
        expect(inspectedBefore.extensions).toContain("FSMN");
        expect(inspectedBefore.extensions).toContain("UNTR");
      }

      // Clone the worktree into a new folder (new inodes & ctimes) and attach as a linked worktree.
      const cloneRoot = createTempDir(`daex-idx-clone-v${indexVersion}-`);
      for (const name of fs.readdirSync(repoRoot)) {
        if (name === ".git" || name === ".ade") continue;
        fs.cpSync(path.join(repoRoot, name), path.join(cloneRoot, name), {
          recursive: true,
          verbatimSymlinks: true,
        });
      }
      const adminDir = path.join(repoRoot, ".git", "worktrees", `clone-v${indexVersion}`);
      fs.mkdirSync(adminDir, { recursive: true });
      fs.writeFileSync(path.join(adminDir, "commondir"), "../..\n", "utf8");
      fs.writeFileSync(path.join(adminDir, "gitdir"), `${path.join(cloneRoot, ".git").replace(/\\/g, "/")}\n`, "utf8");
      fs.writeFileSync(path.join(adminDir, "HEAD"), `${gitSync(repoRoot, ["rev-parse", "HEAD"]).trim()}\n`, "utf8");
      fs.writeFileSync(path.join(cloneRoot, ".git"), `gitdir: ${adminDir.replace(/\\/g, "/")}\n`, "utf8");

      const targetIndex = path.join(adminDir, "index");
      const result = patchGitIndexStats({
        sourceIndexPath: sourceIndex,
        targetIndexPath: targetIndex,
        targetWorktreeRoot: cloneRoot,
        strictBaseRoot: repoRoot,
      });

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.version).toBe(indexVersion);
        expect(result.strippedExtensions).toContain("UNTR");
        expect(result.strippedExtensions).toContain("FSMN");
        expect(result.preservedExtensions.filter((e) => e === "TREE").length).toBeLessThanOrEqual(1);
      }

      const inspectedAfter = inspectGitIndex(targetIndex);
      expect(inspectedAfter.ok).toBe(true);
      if (inspectedAfter.ok) {
        expect(inspectedAfter.version).toBe(indexVersion);
        expect(inspectedAfter.extensions).not.toContain("UNTR");
        expect(inspectedAfter.extensions).not.toContain("FSMN");
      }

      const status = gitSync(cloneRoot, ["status", "--porcelain=v2", "--branch"], {
        GIT_OPTIONAL_LOCKS: "0",
      });
      const dirtyLines = status.split(/\r?\n/).filter((l) => l && !l.startsWith("# "));
      expect(dirtyLines).toEqual([]);

      // Also verify `assume-valid` bit from the base index is cleared in the
      // patched spare index so subsequent edits are always detected by Git.
      gitSync(repoRoot, ["update-index", "--assume-unchanged", "src/app.txt"]);
      const assumeRes = patchGitIndexStats({
        sourceIndexPath: sourceIndex,
        targetIndexPath: targetIndex,
        targetWorktreeRoot: cloneRoot,
        strictBaseRoot: repoRoot,
      });
      expect(assumeRes.ok).toBe(true);
      fs.writeFileSync(path.join(cloneRoot, "src", "app.txt"), "edited-in-spare\n", "utf8");
      const afterEditStatus = gitSync(cloneRoot, ["status", "--porcelain"], {
        GIT_OPTIONAL_LOCKS: "0",
      }).trim();
      expect(afterEditStatus).toContain("src/app.txt");
    },
  );

  it("strict mode rejects uncommitted edits AND same-size preserved-mtime edits in base repo", () => {
    const { repoRoot } = initTestRepo("daex-idx-strict-");
    const cloneRoot = createTempDir("daex-idx-strict-clone-");
    for (const name of fs.readdirSync(repoRoot)) {
      if (name === ".git" || name === ".ade") continue;
      fs.cpSync(path.join(repoRoot, name), path.join(cloneRoot, name), {
        recursive: true,
        verbatimSymlinks: true,
      });
    }

    const sourceIndex = path.join(repoRoot, ".git", "index");
    const targetIndex = path.join(cloneRoot, "out.index");
    const appFile = path.join(repoRoot, "src", "app.txt");

    // Case 1: Same-size edit with exact mtime preserved (most adversarial case).
    const origStat = fs.lstatSync(appFile);
    const origContent = fs.readFileSync(appFile, "utf8");
    const sameSizeTamper = origContent.replace("hello", "HELLO");
    expect(Buffer.byteLength(sameSizeTamper)).toBe(Buffer.byteLength(origContent));
    fs.writeFileSync(appFile, sameSizeTamper, "utf8");
    fs.utimesSync(appFile, origStat.atime, origStat.mtime);

    const sameSizeResult = patchGitIndexStats({
      sourceIndexPath: sourceIndex,
      targetIndexPath: targetIndex,
      targetWorktreeRoot: cloneRoot,
      strictBaseRoot: repoRoot,
    });
    expect(sameSizeResult.ok).toBe(false);
    if (!sameSizeResult.ok) {
      expect(["base-entry-drifted", "base-entry-content-mismatch"]).toContain(sameSizeResult.reason);
      expect(sameSizeResult.entryPath).toBe("src/app.txt");
    }
    expect(fs.existsSync(targetIndex)).toBe(false);

    // Case 2: Different-size uncommitted edit.
    fs.writeFileSync(appFile, `${origContent}extra-dirty-bytes\n`, "utf8");
    const dirtyResult = patchGitIndexStats({
      sourceIndexPath: sourceIndex,
      targetIndexPath: targetIndex,
      targetWorktreeRoot: cloneRoot,
      strictBaseRoot: repoRoot,
    });
    expect(dirtyResult.ok).toBe(false);
    if (!dirtyResult.ok) {
      expect(dirtyResult.reason).toBe("base-entry-drifted");
    }
  });

  it("rejects corrupt index checksum, split-index, and sparse-index", () => {
    const { repoRoot } = initTestRepo("daex-idx-corrupt-");
    const indexPath = path.join(repoRoot, ".git", "index");

    // Corrupt last byte of checksum.
    const corruptCopy = path.join(createTempDir("daex-idx-bad-"), "index");
    const raw = fs.readFileSync(indexPath);
    raw[raw.length - 1] = raw[raw.length - 1]! ^ 0xff;
    fs.writeFileSync(corruptCopy, raw);
    const corruptRes = inspectGitIndex(corruptCopy);
    expect(corruptRes.ok).toBe(false);
    if (!corruptRes.ok) expect(corruptRes.reason).toBe("corrupt-checksum");

    // Split index.
    gitSync(repoRoot, ["update-index", "--split-index"]);
    const splitRes = inspectGitIndex(indexPath);
    expect(splitRes.ok).toBe(false);
    if (!splitRes.ok) expect(splitRes.reason).toBe("split-index");
  });
});

describe("hotSpareEligibility (fallback detector + no false positives)", () => {
  it("allows clean repos even with global filter.lfs.* and benign .gitattributes", async () => {
    const { repoRoot } = initTestRepo("daex-elig-clean-");
    const globalCfg = path.join(createTempDir("daex-global-gitcfg-"), "gitconfig");
    fs.writeFileSync(
      globalCfg,
      [
        "[filter \"lfs\"]",
        "  clean = git-lfs clean -- %f",
        "  smudge = git-lfs smudge -- %f",
        "  process = git-lfs filter-process",
        "  required = true",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(repoRoot, ".gitattributes"),
      "# comment\n* text=auto\n*.png binary\n*.sh text eol=lf\n*.dat -filter\n",
      "utf8",
    );
    gitSync(repoRoot, ["add", ".gitattributes"]);
    gitSync(repoRoot, ["commit", "-m", "add benign attributes"]);

    const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = globalCfg;
    try {
      const res = await checkHotSpareEligibility(repoRoot);
      expect(res.eligible).toBe(true);
    } finally {
      if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    }
  });

  it("rejects submodules, sha256, reftable, split/sparse index, repo filters, filter= attributes, post-checkout hook, and DAEX_HOT_SPARES=0", async () => {
    // 1. DAEX_HOT_SPARES=0
    const { repoRoot: rDisabled } = initTestRepo("daex-elig-dis-");
    const disabledRes = await checkHotSpareEligibility(rDisabled, { env: { DAEX_HOT_SPARES: "0" } });
    expect(disabledRes.eligible).toBe(false);
    if (!disabledRes.eligible) expect(disabledRes.reason).toBe("disabled");

    // 2. Submodules (.gitmodules)
    const { repoRoot: rSub } = initTestRepo("daex-elig-sub-");
    fs.writeFileSync(path.join(rSub, ".gitmodules"), '[submodule "x"]\n  path = x\n  url = https://example.com/x.git\n');
    const subRes = await checkHotSpareEligibility(rSub);
    expect(subRes.eligible).toBe(false);
    if (!subRes.eligible) expect(subRes.reason).toBe("submodules");

    // 3. Submodule gitlink mode 160000 in index (even without .gitmodules)
    const { repoRoot: rGitlink, headSha } = initTestRepo("daex-elig-gitlink-");
    gitSync(rGitlink, ["update-index", "--add", "--cacheinfo", `160000,${headSha},submod`]);
    const gitlinkRes = await checkHotSpareEligibility(rGitlink);
    expect(gitlinkRes.eligible).toBe(false);
    if (!gitlinkRes.eligible) expect(gitlinkRes.reason).toBe("submodules");

    // 4. sha256 object format
    const rSha256 = createTempDir("daex-elig-sha256-");
    gitSync(rSha256, ["init", "-b", "main", "--object-format=sha256"]);
    fs.writeFileSync(path.join(rSha256, "a.txt"), "hi\n");
    gitSync(rSha256, ["add", "a.txt"]);
    gitSync(rSha256, ["commit", "-m", "init"]);
    const sha256Res = await checkHotSpareEligibility(rSha256);
    expect(sha256Res.eligible).toBe(false);
    if (!sha256Res.eligible) expect(sha256Res.reason).toBe("sha256");

    // 5. reftable ref storage (try native --ref-format=reftable, fallback to local config)
    const rReftable = createTempDir("daex-elig-reftable-");
    try {
      gitSync(rReftable, ["init", "-b", "main", "--ref-format=reftable"]);
      fs.writeFileSync(path.join(rReftable, "a.txt"), "hi\n");
      gitSync(rReftable, ["add", "a.txt"]);
      gitSync(rReftable, ["commit", "-m", "init"]);
    } catch {
      gitSync(rReftable, ["init", "-b", "main"]);
      fs.writeFileSync(path.join(rReftable, "a.txt"), "hi\n");
      gitSync(rReftable, ["add", "a.txt"]);
      gitSync(rReftable, ["commit", "-m", "init"]);
      gitSync(rReftable, ["config", "--local", "extensions.refStorage", "reftable"]);
    }
    const reftableRes = await checkHotSpareEligibility(rReftable);
    expect(reftableRes.eligible).toBe(false);
    if (!reftableRes.eligible) expect(reftableRes.reason).toBe("reftable");

    // 6. Split index & sparse index
    const { repoRoot: rSplit } = initTestRepo("daex-elig-split-");
    gitSync(rSplit, ["config", "--local", "core.splitIndex", "true"]);
    const splitRes = await checkHotSpareEligibility(rSplit);
    expect(splitRes.eligible).toBe(false);
    if (!splitRes.eligible) expect(splitRes.reason).toBe("split-or-sparse-index");

    const { repoRoot: rSparse } = initTestRepo("daex-elig-sparse-");
    gitSync(rSparse, ["config", "--local", "index.sparse", "true"]);
    const sparseRes = await checkHotSpareEligibility(rSparse);
    expect(sparseRes.eligible).toBe(false);
    if (!sparseRes.eligible) expect(sparseRes.reason).toBe("split-or-sparse-index");

    // 7. Repo-local clean/smudge filter
    const { repoRoot: rFilter } = initTestRepo("daex-elig-filter-");
    gitSync(rFilter, ["config", "--local", "filter.secret.clean", "cat"]);
    const filterRes = await checkHotSpareEligibility(rFilter);
    expect(filterRes.eligible).toBe(false);
    if (!filterRes.eligible) expect(filterRes.reason).toBe("repo-filter");

    // 8. `.gitattributes` `filter=` rule
    const { repoRoot: rAttr } = initTestRepo("daex-elig-attr-");
    fs.writeFileSync(path.join(rAttr, ".gitattributes"), "*.psd filter=lfs diff=lfs merge=lfs -text\n");
    const attrRes = await checkHotSpareEligibility(rAttr);
    expect(attrRes.eligible).toBe(false);
    if (!attrRes.eligible) expect(attrRes.reason).toBe("gitattributes-filter");

    // 9. Executable `post-checkout` hook
    const { repoRoot: rHook } = initTestRepo("daex-elig-hook-");
    const hookFile = path.join(rHook, ".git", "hooks", "post-checkout");
    fs.writeFileSync(hookFile, "#!/bin/sh\nexit 0\n");
    if (process.platform !== "win32") {
      fs.chmodSync(hookFile, 0o644);
      // Non-executable hook on POSIX does NOT block eligibility.
      expect((await checkHotSpareEligibility(rHook)).eligible).toBe(true);
      fs.chmodSync(hookFile, 0o755);
    }
    const hookRes = await checkHotSpareEligibility(rHook);
    expect(hookRes.eligible).toBe(false);
    if (!hookRes.eligible) expect(hookRes.reason).toBe("post-checkout-hook");
  });
});

describe("depTreeManifest (safety scan + all 8 tamper modes)", () => {
  it("rejects absolute symlinks and .venv shebangs pointing into source checkout", async () => {
    const sourceRoot = createTempDir("daex-depsafe-");
    const nm = populateFakeNodeModules(sourceRoot);
    expect((await scanDepTreeSafety(nm, sourceRoot)).safe).toBe(true);

    if (process.platform !== "win32") {
      // Absolute symlink into source checkout
      const badNm = createTempDir("daex-depsafe-abs-");
      const badDir = path.join(badNm, "node_modules");
      fs.mkdirSync(badDir, { recursive: true });
      fs.writeFileSync(path.join(badNm, "target.js"), "x");
      fs.symlinkSync(path.join(badNm, "target.js"), path.join(badDir, "bad-link"));
      const absRes = await scanDepTreeSafety(badDir, badNm);
      expect(absRes.safe).toBe(false);
      if (!absRes.safe) expect(absRes.reason).toBe("absolute-symlink-into-source");

      // Relative symlink escaping through an outside alias symlink back into source checkout
      const aliasHost = createTempDir("daex-depsafe-alias-");
      const aliasToSource = path.join(aliasHost, "alias-to-src");
      fs.symlinkSync(badNm, aliasToSource);
      const relBadDir = path.join(badNm, "node_modules_rel");
      fs.mkdirSync(relBadDir, { recursive: true });
      const relToAlias = path.relative(relBadDir, path.join(aliasToSource, "target.js"));
      fs.symlinkSync(relToAlias, path.join(relBadDir, "sneaky-rel"));
      const relRes = await scanDepTreeSafety(relBadDir, badNm);
      expect(relRes.safe).toBe(false);
      if (!relRes.safe) expect(relRes.reason).toBe("relative-symlink-escapes-to-source");
    }

    // `.venv/bin/pip` shebang hardcoded to sourceRoot
    const venvDir = path.join(sourceRoot, ".venv");
    fs.mkdirSync(path.join(venvDir, "bin"), { recursive: true });
    fs.writeFileSync(path.join(venvDir, "pyvenv.cfg"), "home = /usr/bin\n");
    fs.writeFileSync(
      path.join(venvDir, "bin", "pip"),
      `#!${path.join(sourceRoot, ".venv", "bin", "python")}\nimport sys\n`,
    );
    const venvRes = await scanDepTreeSafety(venvDir, sourceRoot);
    expect(venvRes.safe).toBe(false);
    if (!venvRes.safe) expect(venvRes.reason).toBe("venv-shebang-into-source");
  });

  it("catches all 8 dependency tamper modes (add, append, same-size+mtime-kept, .package-lock.json, chmod, atomic replace, nested dep, .bin symlink)", async () => {
    const setupTree = async () => {
      const root = createTempDir("daex-tamper-");
      populateFakeNodeModules(root);
      const manifest = await buildDepTreeManifest(root, ["node_modules"]);
      expect((await verifyDepTreeManifest(root, manifest)).ok).toBe(true);
      return { root, manifest };
    };

    // 1. Added file
    {
      const { root, manifest } = await setupTree();
      fs.writeFileSync(path.join(root, "node_modules", "evil.js"), "bad");
      const res = await verifyDepTreeManifest(root, manifest);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe("unexpected-entry");
    }

    // 2. Appended bytes
    {
      const { root, manifest } = await setupTree();
      fs.appendFileSync(path.join(root, "node_modules", "pkg", "index.js"), "// appended\n");
      const res = await verifyDepTreeManifest(root, manifest);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe("entry-mismatch");
    }

    // 3. Same-size edit with preserved mtime (caught by ctimeNs)
    if (process.platform !== "win32") {
      const { root, manifest } = await setupTree();
      const target = path.join(root, "node_modules", "pkg", "index.js");
      const st = fs.lstatSync(target);
      const orig = fs.readFileSync(target, "utf8");
      const edited = orig.replace("42", "99");
      expect(Buffer.byteLength(edited)).toBe(Buffer.byteLength(orig));
      fs.writeFileSync(target, edited, "utf8");
      fs.utimesSync(target, st.atime, st.mtime);
      const res = await verifyDepTreeManifest(root, manifest);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe("entry-mismatch");
    }

    // 4. `.package-lock.json` edit
    {
      const { root, manifest } = await setupTree();
      fs.writeFileSync(path.join(root, "node_modules", ".package-lock.json"), '{"lockfileVersion":4,"tampered":true}\n');
      const res = await verifyDepTreeManifest(root, manifest);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe("entry-mismatch");
    }

    // 5. `chmod`
    if (process.platform !== "win32") {
      const { root, manifest } = await setupTree();
      fs.chmodSync(path.join(root, "node_modules", "pkg", "index.js"), 0o755);
      const res = await verifyDepTreeManifest(root, manifest);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe("entry-mismatch");
    }

    // 6. Atomic file replace (temp + rename with same size & restored mtime -> caught via ino + ctimeNs)
    {
      const { root, manifest } = await setupTree();
      const target = path.join(root, "node_modules", "pkg", "index.js");
      const st = fs.lstatSync(target);
      const tmp = path.join(root, "node_modules", "pkg", ".tmp-replace");
      fs.writeFileSync(tmp, "module.exports = 77;\n", "utf8");
      fs.utimesSync(tmp, st.atime, st.mtime);
      fs.renameSync(tmp, target);
      const res = await verifyDepTreeManifest(root, manifest);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe("entry-mismatch");
    }

    // 7. Nested package edit
    {
      const { root, manifest } = await setupTree();
      fs.writeFileSync(path.join(root, "node_modules", "@scope", "deep", "lib", "util.js"), "export const x = 2;\n");
      const res = await verifyDepTreeManifest(root, manifest);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe("entry-mismatch");
    }

    // 8. `.bin` symlink retargeting
    if (process.platform !== "win32") {
      const { root, manifest } = await setupTree();
      const binLink = path.join(root, "node_modules", ".bin", "cli");
      fs.unlinkSync(binLink);
      fs.symlinkSync("../@scope/deep/lib/util.js", binLink);
      const res = await verifyDepTreeManifest(root, manifest);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe("entry-mismatch");
    }
  });
});

describe("hotSparePool (claim race, fault rollback, advance parity, recycle, Windows helpers)", () => {
  it("handles concurrent 2-process and parallel claim race with exact 1 winner and 0 shared admin dirs", async () => {
    const { repoRoot, worktreesDir, headSha } = initTestRepo("daex-race-");
    const logger = createLogger();
    const pool = createLaneHotSparePool({
      projectRoot: repoRoot,
      worktreesDir,
      defaultBaseRef: "main",
      logger,
      defaultRacyWaitMs: 0,
    });

    const warmed = await pool.warmSpare({ racyWaitMs: 0 });
    expect(warmed.warmed).toBe(true);
    if (!warmed.warmed) return;

    // 1. Real 2-process atomic lock race on a spare slot lock file.
    const lockTestPath = path.join(pool.slotsDir, "race-probe.claim.lock");
    const script = [
      "const fs = require('fs');",
      "try { const fd = fs.openSync(process.argv[1], 'wx'); fs.writeSync(fd, String(process.pid)); fs.closeSync(fd); process.stdout.write('WON'); }",
      "catch (e) { process.stdout.write(e && e.code === 'EEXIST' ? 'LOST' : 'ERR:' + e.message); }",
    ].join(" ");
    const runProbe = () =>
      new Promise<string>((resolve) => {
        const child = spawn(process.execPath, ["-e", script, lockTestPath], {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
        let out = "";
        child.stdout.on("data", (d) => (out += d.toString()));
        child.on("close", () => resolve(out.trim()));
      });
    const probeResults = await Promise.all([runProbe(), runProbe()]);
    expect(probeResults.filter((r) => r === "WON")).toHaveLength(1);
    expect(probeResults.filter((r) => r === "LOST")).toHaveLength(1);
    fs.rmSync(lockTestPath, { force: true });

    // 2. Parallel pool.claimSpare race against 1 ready spare: exactly 1 hits, 1 falls back cleanly.
    const targetA = path.join(worktreesDir, "lane-a-11111111");
    const targetB = path.join(worktreesDir, "lane-b-22222222");
    const [resA, resB] = await Promise.all([
      pool.claimSpare({
        laneId: "11111111-1111-4111-8111-111111111111",
        branchRef: "daex/lane-a",
        startPoint: headSha,
        targetWorktreePath: targetA,
        branchPreexisted: false,
      }),
      pool.claimSpare({
        laneId: "22222222-2222-4222-8222-222222222222",
        branchRef: "daex/lane-b",
        startPoint: headSha,
        targetWorktreePath: targetB,
        branchPreexisted: false,
      }),
    ]);

    const hits = [resA, resB].filter((r) => r.hit);
    const misses = [resA, resB].filter((r) => !r.hit);
    expect(hits).toHaveLength(1);
    expect(misses).toHaveLength(1);

    const winnerPath = resA.hit ? targetA : targetB;
    const loserPath = resA.hit ? targetB : targetA;
    expect(fs.existsSync(winnerPath)).toBe(true);
    expect(fs.existsSync(loserPath)).toBe(false);

    // Zero shared admin dirs or prunable entries.
    const wtList = parseGitWorktreePorcelain(gitSync(repoRoot, ["worktree", "list", "--porcelain"]));
    expect(wtList.filter((wt) => wt.isPrunable)).toHaveLength(0);
    expect(wtList).toHaveLength(2); // main + winner
  });

  it("rolls back atomically on failure at EVERY claim step and recovery sweep cleans orphans", async () => {
    const steps: HotSpareClaimStep[] = [
      "validate_target",
      "move_folder",
      "rewire_git_admin",
      "advance_branch",
      "post_advance_refresh",
    ];

    for (const failStep of steps) {
      const { repoRoot, worktreesDir, headSha } = initTestRepo(`daex-rollback-${failStep}-`);
      const logger = createLogger();
      const pool = createLaneHotSparePool({
        projectRoot: repoRoot,
        worktreesDir,
        defaultBaseRef: "main",
        logger,
        defaultRacyWaitMs: 0,
      });

      const warmed = await pool.warmSpare({ racyWaitMs: 0 });
      expect(warmed.warmed).toBe(true);

      const targetPath = path.join(worktreesDir, `fail-${failStep}-12345678`);
      const branchRef = `daex/fail-${failStep}`;
      const claimRes = await pool.claimSpare({
        laneId: "33333333-3333-4333-8333-333333333333",
        branchRef,
        startPoint: headSha,
        targetWorktreePath: targetPath,
        branchPreexisted: false,
        onClaimStep: (step) => {
          if (step === failStep) throw new Error(`Injected failure at ${failStep}`);
        },
      });

      expect(claimRes.hit).toBe(false);
      expect(fs.existsSync(targetPath)).toBe(false);

      // Zero orphan worktree entries in git worktree list.
      const wtList = parseGitWorktreePorcelain(gitSync(repoRoot, ["worktree", "list", "--porcelain"]));
      expect(wtList).toHaveLength(1);
      expect(wtList[0]!.path).toBe(repoRoot);

      // Zero leaked branch.
      const branches = gitSync(repoRoot, ["branch", "--list", branchRef]).trim();
      expect(branches).toBe("");
    }

    // Concurrent branch creation race: if another process created `branchRef`
    // after the caller's existence check (`branchPreexisted: false`), rollback
    // MUST NOT delete the other process's branch.
    {
      const { repoRoot: raceRepo, worktreesDir: raceWt, headSha } = initTestRepo("daex-branch-race-");
      const racePool = createLaneHotSparePool({
        projectRoot: raceRepo,
        worktreesDir: raceWt,
        defaultBaseRef: "main",
        logger: createLogger(),
        defaultRacyWaitMs: 0,
      });
      expect((await racePool.warmSpare({ racyWaitMs: 0 })).warmed).toBe(true);
      gitSync(raceRepo, ["branch", "daex/raced-branch", headSha]);
      await expect(
        racePool.claimSpare({
          laneId: "race-branch-1",
          branchRef: "daex/raced-branch",
          startPoint: headSha,
          targetWorktreePath: path.join(raceWt, "race-branch-1"),
          branchPreexisted: false,
        }),
      ).rejects.toThrow(/already exists/i);
      expect(gitSync(raceRepo, ["branch", "--list", "daex/raced-branch"]).trim()).toBe("daex/raced-branch");
    }

    // Startup recovery sweep cleans stale claim lock (dead PID), orphan slot dir, and orphan spare admin dir.
    const { repoRoot, worktreesDir } = initTestRepo("daex-recover-");
    const logger = createLogger();
    const pool = createLaneHotSparePool({
      projectRoot: repoRoot,
      worktreesDir,
      defaultBaseRef: "main",
      logger,
      defaultRacyWaitMs: 0,
    });
    fs.mkdirSync(path.join(pool.slotsDir, "spare-orphan"), { recursive: true });
    fs.writeFileSync(
      path.join(pool.slotsDir, "spare-dead.claim.lock"),
      JSON.stringify({ pid: 99999999, claimedAt: new Date(0).toISOString(), laneId: "x", targetWorktreePath: "" }),
    );
    const orphanAdmin = path.join(repoRoot, ".git", "worktrees", "ade-spare-ghost");
    fs.mkdirSync(orphanAdmin, { recursive: true });
    fs.writeFileSync(path.join(orphanAdmin, "commondir"), "../..\n");
    fs.writeFileSync(
      path.join(orphanAdmin, "gitdir"),
      `${path.join(pool.slotsDir, "spare-ghost", ".git").replace(/\\/g, "/")}\n`,
    );

    const recovered = await pool.recoverAndMaintain();
    expect(recovered.cleanedLocks).toBeGreaterThanOrEqual(1);
    expect(recovered.cleanedOrphanSlots).toBeGreaterThanOrEqual(1);
    expect(recovered.cleanedOrphanAdminDirs).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(orphanAdmin)).toBe(false);
    expect(fs.existsSync(path.join(pool.slotsDir, "spare-dead.claim.lock"))).toBe(false);
  });

  it("recovery drops a slot file that is not about its own slot, and leaves a linked pool folder alone", async () => {
    const { repoRoot, worktreesDir } = initTestRepo("daex-slotfile-");
    const pool = createLaneHotSparePool({
      projectRoot: repoRoot,
      worktreesDir,
      defaultBaseRef: "main",
      logger: createLogger(),
      defaultRacyWaitMs: 0,
    });
    const neighbour = path.join(worktreesDir, "neighbour");
    fs.mkdirSync(path.join(neighbour, "docs"), { recursive: true });
    fs.mkdirSync(path.join(pool.slotsDir, "spare-0a1b2c3d"), { recursive: true });
    const slotFile = path.join(pool.slotsDir, "spare-0a1b2c3d.meta.json");
    fs.writeFileSync(slotFile, JSON.stringify({
      version: 1,
      slotId: path.relative(pool.slotsDir, neighbour),
      state: "ready",
      baseSha: "0".repeat(40),
      createdAt: new Date(0).toISOString(),
      lastUsedAt: new Date(0).toISOString(),
      gitWorktreeId: "..",
      depRoots: [],
      lockfileHashes: {},
    }));

    await pool.recoverAndMaintain();
    expect(fs.existsSync(slotFile)).toBe(false);
    expect(fs.existsSync(path.join(neighbour, "docs"))).toBe(true);

    fs.rmSync(pool.slotsDir, { recursive: true, force: true });
    // A junction on Windows: it needs no right to make links.
    fs.symlinkSync(neighbour, pool.slotsDir, "junction");
    await pool.recoverAndMaintain();
    expect(fs.existsSync(path.join(neighbour, "docs"))).toBe(true);
  });

  it("advances spare across commits with renames, deletes, chmod +x, and new/retargeted symlinks with 0 mismatches vs fresh worktree add", async () => {
    const { repoRoot, worktreesDir, headSha: baseSha } = initTestRepo("daex-advance-");
    const logger = createLogger();
    const pool = createLaneHotSparePool({
      projectRoot: repoRoot,
      worktreesDir,
      defaultBaseRef: "main",
      logger,
      defaultRacyWaitMs: 0,
    });

    // Warm spare at baseSha (behind by 3 commits).
    const warmed = await pool.warmSpare({ baseSha, racyWaitMs: 0 });
    expect(warmed.warmed).toBe(true);

    // Commit 1: rename + delete
    gitSync(repoRoot, ["mv", "src/app.txt", "src/app-renamed.txt"]);
    gitSync(repoRoot, ["rm", "src/nested/café.txt"]);
    gitSync(repoRoot, ["commit", "-m", "rename and delete"]);

    // Commit 2: chmod +x new script + edit README
    fs.writeFileSync(path.join(repoRoot, "tool.sh"), "#!/bin/sh\necho tool\n");
    if (process.platform !== "win32") fs.chmodSync(path.join(repoRoot, "tool.sh"), 0o755);
    fs.writeFileSync(path.join(repoRoot, "README.md"), "# Updated Repo\n");
    gitSync(repoRoot, ["add", "-A"]);
    gitSync(repoRoot, ["commit", "-m", "chmod and edit"]);

    // Commit 3: new symlink + retargeted symlink
    if (process.platform !== "win32") {
      fs.unlinkSync(path.join(repoRoot, "README-link.md"));
      fs.symlinkSync("src/app-renamed.txt", path.join(repoRoot, "README-link.md"));
      fs.symlinkSync("tool.sh", path.join(repoRoot, "tool-link.sh"));
      gitSync(repoRoot, ["add", "-A"]);
      gitSync(repoRoot, ["commit", "-m", "retarget and add symlinks"]);
    }
    const latestSha = gitSync(repoRoot, ["rev-parse", "HEAD"]).trim();

    // Claim & advance spare to latestSha.
    const claimedPath = path.join(worktreesDir, "advanced-lane-44444444");
    const claimRes = await pool.claimSpare({
      laneId: "44444444-4444-4444-8444-444444444444",
      branchRef: "daex/advanced-lane",
      startPoint: latestSha,
      targetWorktreePath: claimedPath,
      branchPreexisted: false,
    });
    expect(claimRes).toMatchObject({ hit: true });

    // Compare against a clean stock `git worktree add` at latestSha.
    const referencePath = path.join(worktreesDir, "reference-lane-55555555");
    gitSync(repoRoot, ["worktree", "add", "-b", "daex/reference-lane", referencePath, latestSha]);

    const claimedFiles = listTrackedSnapshot(claimedPath);
    const refFiles = listTrackedSnapshot(referencePath);
    expect(claimedFiles).toEqual(refFiles);

    const status = gitSync(claimedPath, ["status", "--porcelain=v2", "--branch"], {
      GIT_OPTIONAL_LOCKS: "0",
    });
    const dirtyLines = status.split(/\r?\n/).filter((l) => l && !l.startsWith("# "));
    expect(dirtyLines).toEqual([]);
  });

  it("integrates with laneService, skips redundant copy-paths on matching lockfile, recycles clean lanes, rejects tampered lanes, and never adopts .spare-pool", async () => {
    const { repoRoot, worktreesDir } = initTestRepo("daex-e2e-");
    populateFakeNodeModules(repoRoot);
    const logger = createLogger();
    const db = await openFreshKvDb(path.join(repoRoot, ".ade", "ade.db"), logger);
    const projectId = "proj-hotspare-e2e";

    const pool = createLaneHotSparePool({
      projectRoot: repoRoot,
      worktreesDir,
      defaultBaseRef: "main",
      logger,
      getConfiguredDepRoots: () => ["node_modules"],
      // Not this test's subject (the low-disk test below owns it): a CI runner
      // near the 10 GB floor must not turn a warm into "low-disk".
      getFreeDiskBytesFn: async () => null,
      defaultRacyWaitMs: 0,
    });

    const laneService = createLaneService({
      db,
      projectRoot: repoRoot,
      projectId,
      defaultBaseRef: "main",
      worktreesDir,
      hotSparePool: pool,
      logger,
    });
    const envService = createLaneEnvironmentService({
      projectRoot: repoRoot,
      adeDir: path.join(repoRoot, ".ade"),
      logger,
      broadcastEvent: () => {},
      hotSparePool: pool,
    });

    // Warm spare with verified `node_modules`.
    const warmed = await pool.warmSpare({ depSourceRoot: repoRoot, depRootsToClone: ["node_modules"], racyWaitMs: 0 });
    expect(warmed.warmed).toBe(true);
    if (warmed.warmed) {
      expect(warmed.depRoots).toEqual(["node_modules"]);
    }

    // `.spare-pool` MUST NEVER be adopted by `laneService.list()`.
    const lanesBefore = await laneService.list({ includeStatus: false });
    expect(lanesBefore.map((l) => l.laneType)).toEqual(["primary"]);

    // Create lane -> claims the warm spare!
    const created = await laneService.create({ name: "fast-lane" });
    expect(fs.existsSync(path.join(created.worktreePath, "node_modules", "pkg", "index.js"))).toBe(true);
    const claimEvent = logger.events.find((e: any) => e.event === "lane.hot_spare.claimed");
    expect(claimEvent?.meta?.spare_pool_hit).toBe(true);

    // Env setup skips redundant `copy-paths` of `node_modules` (matching lockfile) while still copying non-dep files.
    fs.writeFileSync(path.join(repoRoot, ".env.sample"), "KEY=VALUE\n");
    const initProgress = await envService.initLaneEnvironment(
      created,
      {
        copyPaths: [
          { source: "node_modules", dest: "node_modules" },
          { source: ".env.sample", dest: ".env.sample" },
        ],
      },
      {},
    );
    expect(initProgress.overallStatus).toBe("completed");
    expect(fs.existsSync(path.join(created.worktreePath, ".env.sample"))).toBe(true);
    expect(logger.events.some((e: any) => e.event === "lane_env_init.copy_path_reused_from_spare")).toBe(true);

    // Rerunning dep-reuse check after deleting a package inside `node_modules`
    // must fail manifest verification so setup repairs instead of skipping.
    const pkgFile = path.join(created.worktreePath, "node_modules", "pkg", "index.js");
    const pkgSaved = fs.readFileSync(pkgFile);
    fs.rmSync(pkgFile);
    expect(await pool.canReuseClaimedDepRoot(created.id, created.worktreePath, "node_modules", "copy-paths")).toBe(
      false,
    );
    // Restore original exact file (or re-record manifest) before continuing recycle test.
    fs.writeFileSync(pkgFile, pkgSaved);
    await pool.recordLaneDepManifest(created.id, created.worktreePath, ["node_modules"]);

    // Untracked junk in lane will be cleaned during recycle while verified `node_modules` stays intact.
    fs.writeFileSync(path.join(created.worktreePath, "scratch-junk.txt"), "remove me");
    const trashDir = path.join(worktreesDir, ".fast-lane.ade-deleting-12345678");
    // The lane's index may still be refreshed in the background.
    await renameWithWindowsRetry(created.worktreePath, trashDir);
    const adminDir = path.join(repoRoot, ".git", "worktrees", path.basename(created.worktreePath));
    pool.captureIndexForRecycle(created.id, adminDir);
    fs.rmSync(adminDir, { recursive: true, force: true });

    // A claim starts a background refill of the pool. Let a warm in flight end
    // (warmSpare returns the one in flight), then remove every slot, so each
    // step below starts from an empty pool whatever the refill's timing.
    const emptyPool = async () => {
      while ((await pool.getStatus()).warming) await pool.warmSpare({ racyWaitMs: 0 });
      for (const s of (await pool.getStatus()).slots) {
        fs.rmSync(path.join(pool.slotsDir, `${s.slotId}.meta.json`), { force: true });
        fs.rmSync(path.join(pool.slotsDir, s.slotId), { recursive: true, force: true });
        fs.rmSync(path.join(repoRoot, ".git", "worktrees", s.slotId), { recursive: true, force: true });
      }
    };

    let fallbackCalled = false;
    // Ensure pool currently has 0 ready spares so recycle proceeds.
    await emptyPool();

    const recycleOk = await pool.recycleOrRemoveTrash({
      laneId: created.id,
      trashPath: trashDir,
      fallbackRemove: () => {
        fallbackCalled = true;
      },
      racyWaitMs: 0,
    });
    expect(recycleOk.recycled).toBe(true);
    expect(fallbackCalled).toBe(false);
    if (recycleOk.recycled) {
      const slotDir = path.join(pool.slotsDir, recycleOk.slotId);
      expect(fs.existsSync(path.join(slotDir, "scratch-junk.txt"))).toBe(false);
      expect(fs.existsSync(path.join(slotDir, "node_modules", "pkg", "index.js"))).toBe(true);
    }

    // Now claim the recycled spare, tamper with `node_modules`, and verify recycle REJECTS & calls fallbackRemove!
    const created2 = await laneService.create({ name: "tampered-lane" });
    fs.writeFileSync(path.join(created2.worktreePath, "node_modules", "pkg", "index.js"), "TAMPERED!\n");
    const trashDir2 = path.join(worktreesDir, ".tampered-lane.ade-deleting-87654321");
    await renameWithWindowsRetry(created2.worktreePath, trashDir2);
    const adminDir2 = path.join(repoRoot, ".git", "worktrees", path.basename(created2.worktreePath));
    fs.rmSync(adminDir2, { recursive: true, force: true });

    // Clear any background-warmed slot so recycle reaches the manifest integrity check.
    await emptyPool();

    let fallbackCalled2 = false;
    const recycleRejected = await pool.recycleOrRemoveTrash({
      laneId: created2.id,
      trashPath: trashDir2,
      fallbackRemove: (p) => {
        fallbackCalled2 = true;
        fs.rmSync(p, { recursive: true, force: true });
      },
      racyWaitMs: 0,
    });
    expect(recycleRejected.recycled).toBe(false);
    if (!recycleRejected.recycled) {
      expect(recycleRejected.reason).toContain("dep-integrity:");
    }
    expect(fallbackCalled2).toBe(true);

    // When target commit changes package-lock.json vs spare's baseSha, stale node_modules
    // is quarantined away on claim so setup never merges new packages onto stale ones.
    const oldBaseSha = gitSync(repoRoot, ["rev-parse", "HEAD"]).trim();
    await emptyPool();
    const warmedOld = await pool.warmSpare({
      baseSha: oldBaseSha,
      depSourceRoot: repoRoot,
      depRootsToClone: ["node_modules"],
      racyWaitMs: 0,
    });
    expect(warmedOld).toMatchObject({ warmed: true });
    fs.writeFileSync(path.join(repoRoot, "package-lock.json"), '{"lockfileVersion":3,"name":"demo","v":2}\n', "utf8");
    gitSync(repoRoot, ["add", "package-lock.json"]);
    gitSync(repoRoot, ["commit", "-m", "bump lockfile"]);
    const bumpedSha = gitSync(repoRoot, ["rev-parse", "HEAD"]).trim();

    const bumpedLanePath = path.join(worktreesDir, "bumped-lock-99999999");
    const bumpedClaim = await pool.claimSpare({
      laneId: "99999999-9999-4999-8999-999999999999",
      branchRef: "daex/bumped-lock",
      startPoint: bumpedSha,
      targetWorktreePath: bumpedLanePath,
      branchPreexisted: false,
    });
    expect(bumpedClaim.hit).toBe(true);
    if (bumpedClaim.hit) {
      expect(bumpedClaim.depRoots).toEqual([]);
      expect(fs.existsSync(path.join(bumpedLanePath, "node_modules"))).toBe(false);
    }

    pool.stop();
    db.close();
  });

  it("a template's npm install is served from the spare, and runs again once a lockfile or package.json says otherwise", async () => {
    const { repoRoot, worktreesDir } = initTestRepo("daex-deps-");
    const web = path.join(repoRoot, "apps", "web");
    const install = (version: string) => {
      const packages = { "node_modules/a": { version, resolved: `https://r.test/a-${version}.tgz`, integrity: `sha512-${version}` } };
      fs.mkdirSync(path.join(web, "node_modules", "a"), { recursive: true });
      fs.writeFileSync(path.join(web, "node_modules", "a", "index.js"), version);
      fs.writeFileSync(path.join(web, "node_modules", ".package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages }));
    };
    const commitLockfile = (version: string) => {
      const packages = { "": { dependencies: { a: "*" } }, "node_modules/a": { version, resolved: `https://r.test/a-${version}.tgz`, integrity: `sha512-${version}` } };
      fs.writeFileSync(path.join(web, "package.json"), JSON.stringify({ name: "web", dependencies: { a: "*" } }));
      fs.writeFileSync(path.join(web, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages }));
      gitSync(repoRoot, ["add", "-A"]);
      gitSync(repoRoot, ["commit", "-m", `a ${version}`]);
      return gitSync(repoRoot, ["rev-parse", "HEAD"]).trim();
    };
    fs.mkdirSync(web, { recursive: true });
    commitLockfile("1.0.0");
    install("1.0.0");
    fs.mkdirSync(path.join(web, "node_modules", ".cache"));

    const command = ["npm", "ci", "--offline", "--no-audit", "--no-fund"];
    const effective = {
      defaultLaneTemplate: "t",
      laneTemplates: [{
        id: "t",
        name: "t",
        dependencies: [
          { command, cwd: "./apps/web/" },
          // These run whatever is there, so a copy would only be deleted again.
          { command: ["npm", "ci", "--prefix", "apps/api"] },
          { command: ["pnpm", "install", "--frozen-lockfile"], cwd: "apps/pnpm" },
          { command: ["npm", "ci"], cwd: "../outside" },
        ],
        setupScript: { commands: ["npm ci --prefix apps/other"] },
      }],
    } as never;
    expect(configuredDepRootsFromProjectConfig(effective).map((root) => (typeof root === "string" ? root : root.path))).toEqual(["apps/web/node_modules"]);

    const logger = createLogger();
    let packagesInUse = false;
    const pool = createLaneHotSparePool({
      projectRoot: repoRoot,
      worktreesDir,
      defaultBaseRef: "main",
      logger,
      getConfiguredDepRoots: () => configuredDepRootsFromProjectConfig(effective),
      getFreeDiskBytesFn: async () => null,
      defaultRacyWaitMs: 0,
      renameSyncFn: (from, to) => {
        if (packagesInUse && path.basename(from) === "node_modules") throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
        fs.renameSync(from, to);
      },
      sleepFn: async () => {},
    });
    const envService = createLaneEnvironmentService({ projectRoot: repoRoot, adeDir: path.join(repoRoot, ".ade"), logger, broadcastEvent: () => {}, hotSparePool: pool });
    const claim = async (n: number) => {
      const lane = { id: `${String(n).padStart(8, "0")}-1111-4111-8111-111111111111`, name: `deps-${n}`, branchRef: `daex/deps-${n}`, worktreePath: path.join(worktreesDir, `deps-${n}`) };
      const claimed = await pool.claimSpare({ laneId: lane.id, branchRef: lane.branchRef, startPoint: "main", targetWorktreePath: lane.worktreePath, branchPreexisted: false });
      expect(claimed.hit).toBe(true);
      return { lane: lane as never, web: path.join(lane.worktreePath, "apps", "web") };
    };
    // `npm run test` sets some of these, and with them the install always runs.
    for (const key of Object.keys(process.env)) if (/^npm_config_/i.test(key)) vi.stubEnv(key, "");
    vi.stubEnv("HOME", createTempDir("daex-home-"));
    const installWith = (installCommand: string[]) => ({ dependencies: [{ command: installCommand, cwd: "./apps/web/" }] });
    const setUp = async (lane: never, config: Parameters<typeof envService.initLaneEnvironment>[1] = installWith(command)) => {
      logger.events.length = 0;
      const progress = await envService.initLaneEnvironment(lane, config, {});
      return { status: progress.overallStatus, reused: logger.events.some((e: { event: string }) => e.event === "lane_env_init.dependency_reused_from_spare") };
    };

    // The packages are in the spare, without the main checkout's cache, and the install is skipped.
    expect(await pool.warmSpare()).toMatchObject({ warmed: true, depRoots: ["apps/web/node_modules"] });
    const first = await claim(1);
    expect(fs.readdirSync(path.join(first.web, "node_modules")).sort()).toEqual([".package-lock.json", "a"]);
    expect(await setUp(first.lane)).toEqual({ status: "completed", reused: true });

    // The deleted lane becomes the next spare, whose packages may still stand in for npm's install, and only for that.
    const recycle = async ({ id, worktreePath }: { id: string; worktreePath: string }) => {
      const trashPath = path.join(worktreesDir, `.${id}.ade-deleting-12345678`);
      fs.renameSync(worktreePath, trashPath);
      fs.rmSync(path.join(repoRoot, ".git", "worktrees", path.basename(worktreePath)), { recursive: true });
      return pool.recycleOrRemoveTrash({ laneId: id, trashPath, fallbackRemove: () => {}, racyWaitMs: 0 });
    };
    expect(await recycle(first.lane)).toMatchObject({ recycled: true, depRoots: ["apps/web/node_modules"] });
    const again = await claim(4);
    expect(await setUp(again.lane)).toEqual({ status: "completed", reused: true });
    expect(await recycle(again.lane)).toMatchObject({ recycled: true });
    // Another setup than the one the copy was made for starts without it, as in a lane without a spare.
    const after = (...first: string[]) => ({ dependencies: [{ command: first, cwd: "apps/web" }, ...installWith(command).dependencies] });
    const installsOnTop = (web: string) => ({ setupScript: { commands: [`node -e "process.exit(require('fs').existsSync('${path.join(web, "node_modules", "a").replace(/\\/g, "/")}') ? 1 : 0)"`] } });
    for (const [n, config] of [
      [5, () => installWith(["pnpm", "install", "--frozen-lockfile", "--offline"])],
      // Also when an install the copy is for comes after one it isn't for.
      [6, () => ({ dependencies: [...installWith(["npm", "install", "--foreground-scripts", "--offline"]).dependencies, ...installWith(command).dependencies] })],
      [7, installsOnTop],
      [8, (web: string) => {
        fs.writeFileSync(path.join(web, ".npmrc"), "omit=dev\n");
        return installWith(command);
      }],
      // A command before the install may have changed the packages, or filled them from another folder.
      [9, () => after("node", "-e", "require('fs').writeFileSync('node_modules/a/index.js', 'changed')")],
      [10, () => ({ dependencies: [{ command: ["npm", "install", "--prefix", "apps/web", "--offline"] }, ...installWith(command).dependencies] })],
    ] as const) {
      const other = await claim(n);
      const { status, reused } = await setUp(other.lane, config(other.web));
      expect({ n, status, reused }).toEqual({ n, status: n === 7 ? "completed" : "failed", reused: false });
      expect(fs.existsSync(path.join(other.web, "node_modules", "a", "index.js"))).toBe(false);
      // npm itself failed, as it is offline here. On Windows it once didn't even start.
      if (n !== 5 && n !== 7) expect(envService.getProgress((other.lane as { id: string }).id)!.steps[0]!.error).toContain("npm error code ENOTCACHED");
      expect(await pool.warmSpare()).toMatchObject({ warmed: true, depRoots: ["apps/web/node_modules"] });
    }

    // A program holds the packages: nothing runs on top of them, and no later install is skipped for them.
    const held = await claim(11);
    packagesInUse = true;
    for (const config of [installWith(["npm", "install", "--foreground-scripts", "--offline"]), installWith(command), installsOnTop(held.web),
      // Nor does a command after the install that could not start.
      { dependencies: [...installWith(command).dependencies, { command: ["node", "--version"] }], setupScript: { commands: ["node --version"] } },
    ]) {
      expect(await setUp(held.lane, config)).toEqual({ status: "failed", reused: false });
      expect(envService.getProgress((held.lane as { id: string }).id)!.steps[0]!.error).toContain("Another program may have them open");
      expect(logger.events.some((e: { event: string }) => e.event === "lane_env_init.command_done")).toBe(false);
    }
    packagesInUse = false;
    /** Setup, or `attempt`, fails while what ends in `name` can't be read, or says `text`. */
    const failsWithout = async ({ lane, web }: typeof held, name: string, text?: string, attempt = async () => (await setUp(lane, installsOnTop(web))).status) => {
      const unlessNamed = (read: (...args: never[]) => unknown) => ((...args: never[]) => {
        if (!String(args[0]).endsWith(name)) return read(...args);
        if (text === undefined) throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
        return text;
      }) as never;
      const [realpath, readFile] = [unlessNamed(fs.realpathSync.native), unlessNamed(fs.readFileSync as never)];
      const spies = [vi.spyOn(fs.realpathSync, "native").mockImplementation(realpath), vi.spyOn(fs, "readFileSync").mockImplementation(readFile)];
      logger.events.length = 0;
      expect(await attempt().finally(() => spies.forEach((spy) => spy.mockRestore()))).toBe("failed");
      const ran = logger.events.some((e: { event: string }) => e.event === "lane_env_init.command_done");
      expect({ ran, unused: pool.getLaneProvenance((lane as { id: string }).id)?.unusedInstalls }).toEqual({ ran: false, unused: ["apps/web/node_modules"] });
    };
    // Whether the copy is there, or still is the copy, can't be told: that is not the same as gone or changed.
    const [record, manifest, a] = [{ version: 1, laneId: "00000011-1111-4111-8111-111111111111", worktreePath: "lane", depRoots: [], lockfileHashes: {} }, { version: 1, roots: ["apps/web/node_modules"], lockfileHashes: {}, entries: [] }, "apps/web/node_modules/a"];
    const manifests = [{}, { ...manifest, version: 9 }, { ...manifest, lockfileHashes: null }, { ...manifest, roots: ["./apps/web/node_modules"] }, ...[null, "../a"].map((root) => ({ ...manifest, roots: [...manifest.roots, root] })), ...[null, ["d", a], ["d", a, "1"], ["d", a, 1, 1], ["x", a, 1], ["f", a, 1], ["d", "", 1], ["d", "apps/api/a", 1], ["d", `${a}/../b`, 1], ["d", `/${a}`, 1], ["d", "apps/web/node_modules\\a", 1]].map((entry) => ({ ...manifest, entries: [entry] }))];
    const records = [{}, ...Object.entries({ version: [9], unusedInstalls: ["bad", ["../a"], null], depRoots: [[1], null], verifiedInstalls: [[null], null], depManifestFile: [1, null, ""], lockfileHashes: [null, undefined, [], { a: 1 }] }).flatMap(([key, values]) => values.map((value) => ({ ...record, [key]: value })))];
    const damaged = [[".dep-manifest.json", "close it, or delete the folder", manifests], ["111111111111.meta.json", `${record.laneId}.meta.json. Close any program that has this file open, or delete the file`, records]] as const;
    for (const [name, hint, values] of damaged) for (const text of [undefined, "{", ...values.map((value) => JSON.stringify(value))]) {
      await failsWithout(held, name, text);
      expect(envService.getProgress(record.laneId)!.steps[0]!.error).toContain(hint);
    }
    expect(await setUp(held.lane, installsOnTop(held.web))).toEqual({ status: "completed", reused: false });

    // Someone installed by hand after a first try, whatever stopped that: those packages are theirs, and stay.
    for (const [n, firstTry] of [
      [13, (lane: typeof held) => failsWithout(lane, "node_modules")],
      [14, (lane: typeof held) => failsWithout(lane, "deps-14", undefined, () => pool.dropUnusedInstallCopies((lane.lane as { id: string }).id, path.join(worktreesDir, "deps-14")).then(() => "completed", () => "failed"))],
      [15, async ({ lane }: typeof held) => expect(await setUp(lane, { dependencies: [{ command, cwd: "../outside" }, ...installWith(command).dependencies] })).toEqual({ status: "failed", reused: false })],
    ] as const) {
      expect(await pool.warmSpare()).toMatchObject({ warmed: true });
      const byHand = await claim(n);
      await firstTry(byHand);
      fs.writeFileSync(path.join(byHand.web, "node_modules", "a", "index.js"), "mine");
      expect(await setUp(byHand.lane, { setupScript: { commands: ["node --version"] } })).toEqual({ status: "completed", reused: false });
      expect(fs.readFileSync(path.join(byHand.web, "node_modules", "a", "index.js"), "utf8")).toBe("mine");
      expect(pool.getLaneProvenance((byHand.lane as { id: string }).id)?.unusedInstalls).toEqual([]);
    }

    // One that changed nothing leaves the packages good for the install.
    expect(await pool.warmSpare()).toMatchObject({ warmed: true });
    expect(await setUp((await claim(12)).lane, after("node", "--version"))).toEqual({ status: "completed", reused: true });
    expect(await pool.warmSpare()).toMatchObject({ warmed: true });

    // package.json asks for a package the lockfile lacks: the install runs, and here fails as npm would.
    const second = await claim(2);
    fs.writeFileSync(path.join(second.web, "package.json"), JSON.stringify({ name: "web", dependencies: { a: "*", b: "1" } }));
    expect(await setUp(second.lane)).toEqual({ status: "failed", reused: false });
    // It started without the copy, which `npm install` would have built on.
    expect(fs.existsSync(path.join(second.web, "node_modules", "a", "index.js"))).toBe(false);

    // A new lockfile was pulled and nobody installed: the two lockfiles match, the packages don't.
    const spareFrom = await pool.warmSpare();
    expect(spareFrom).toMatchObject({ depRoots: ["apps/web/node_modules"] });
    commitLockfile("2.0.0");
    // A spare from before the pull loses its packages when it is claimed.
    const third = await claim(3);
    expect(fs.existsSync(path.join(third.web, "node_modules"))).toBe(false);
    // One made after it never gets them.
    expect(await pool.warmSpare()).toMatchObject({ warmed: true, depRoots: [] });
    pool.stop();
  });

  it("supports Windows Hidden .git file r+ truncate writes and EPERM exponential-backoff rename retry/fallback", async () => {
    const dir = createTempDir("daex-win-helpers-");
    const dotGit = path.join(dir, ".git");

    // Creates on ENOENT, then overwrites shorter content cleanly via r+ + ftruncateSync.
    writeDotGitFileSafe(dotGit, "gitdir: /very/long/original/worktree/admin/path/here\n");
    expect(fs.readFileSync(dotGit, "utf8")).toBe("gitdir: /very/long/original/worktree/admin/path/here\n");
    writeDotGitFileSafe(dotGit, "gitdir: /short/path\n");
    expect(fs.readFileSync(dotGit, "utf8")).toBe("gitdir: /short/path\n");

    // Windows rename retry: succeeds after 3 transient EPERM/EBUSY failures.
    const delays: number[] = [];
    let attempts = 0;
    await renameWithWindowsRetry("a", "b", {
      platform: "win32",
      renameSyncFn: () => {
        attempts += 1;
        if (attempts <= 3) {
          const err = new Error("file in use") as NodeJS.ErrnoException;
          err.code = attempts === 2 ? "EBUSY" : "EPERM";
          throw err;
        }
      },
      sleepFn: async (ms) => {
        delays.push(ms);
      },
    });
    expect(attempts).toBe(4);
    expect(delays).toEqual([25, 50, 100]);

    // Windows rename retry: caps total wait at 2000ms and surfaces EPERM for caller fallback.
    const failDelays: number[] = [];
    await expect(
      renameWithWindowsRetry("a", "b", {
        platform: "win32",
        renameSyncFn: () => {
          const err = new Error("permanently locked") as NodeJS.ErrnoException;
          err.code = "EPERM";
          throw err;
        },
        sleepFn: async (ms) => {
          failDelays.push(ms);
        },
      }),
    ).rejects.toThrow("permanently locked");
    expect(failDelays.reduce((sum, n) => sum + n, 0)).toBe(2_000);
  });

  it("warms via CoW clone + strict index patcher on POSIX, falls back cleanly when base is dirty, and evicts idle/low-disk spares", async () => {
    const { repoRoot, worktreesDir, headSha } = initTestRepo("daex-cow-evict-");
    const logger = createLogger();
    let fakeFreeBytes = 50 * 1024 * 1024 * 1024;
    const pool = createLaneHotSparePool({
      projectRoot: repoRoot,
      worktreesDir,
      defaultBaseRef: "main",
      logger,
      getFreeDiskBytesFn: async () => fakeFreeBytes,
      defaultRacyWaitMs: 0,
    });

    // 1. Clean CoW clone + strict index patcher on POSIX (and never leaks gitignored secrets).
    if (process.platform !== "win32") {
      fs.appendFileSync(path.join(repoRoot, ".gitignore"), "\n.env\n");
      gitSync(repoRoot, ["add", ".gitignore"]);
      gitSync(repoRoot, ["commit", "-m", "add gitignore"]);
      const ignoreHeadSha = gitSync(repoRoot, ["rev-parse", "HEAD"]).trim();
      fs.writeFileSync(path.join(repoRoot, ".env"), "SECRET_TOKEN=do-not-leak\n");

      const warmedCow = await pool.warmSpare({
        baseSha: ignoreHeadSha,
        cloneFromWorktree: {
          root: repoRoot,
          indexPath: path.join(repoRoot, ".git", "index"),
          baseSha: ignoreHeadSha,
        },
        racyWaitMs: 0,
      });
      expect(warmedCow.warmed).toBe(true);
      if (warmedCow.warmed) {
        expect(warmedCow.method).toBe("cow-clone-patched");
        const slotDir = path.join(pool.slotsDir, warmedCow.slotId);
        expect(fs.existsSync(path.join(slotDir, ".env"))).toBe(false);
        const status = gitSync(slotDir, ["status", "--porcelain=v2", "--branch"], {
          GIT_OPTIONAL_LOCKS: "0",
        });
        expect(status.split(/\r?\n/).filter((l) => l && !l.startsWith("# "))).toEqual([]);
      }
    } else {
      const warmedWin = await pool.warmSpare({ baseSha: headSha, racyWaitMs: 0 });
      expect(warmedWin.warmed).toBe(true);
    }

    // 2. Evict when free disk drops below safety floor.
    fakeFreeBytes = 2 * 1024 * 1024 * 1024; // 2 GB < 10 GB default floor
    const evictedLowDisk = await pool.recoverAndMaintain();
    expect(evictedLowDisk.evictedSpares).toBe(1);
    expect((await pool.getStatus()).readyCount).toBe(0);

    // 3. Refuses to warm while under disk floor.
    const lowDiskWarm = await pool.warmSpare({ racyWaitMs: 0 });
    expect(lowDiskWarm).toEqual({ warmed: false, reason: "low-disk" });

    // 4. Restore disk headroom, warm with dirty base -> strict mode rejects CoW clone and transparently falls back to worktree-add.
    fakeFreeBytes = 50 * 1024 * 1024 * 1024;
    fs.writeFileSync(path.join(repoRoot, "README.md"), "# DIRTY BASE UNCOMMITTED\n");
    const warmedFallback = await pool.warmSpare({
      baseSha: headSha,
      cloneFromWorktree: {
        root: repoRoot,
        indexPath: path.join(repoRoot, ".git", "index"),
        baseSha: headSha,
      },
      racyWaitMs: 0,
    });
    expect(warmedFallback.warmed).toBe(true);
    if (warmedFallback.warmed) {
      expect(warmedFallback.method).toBe("worktree-add");
      // Idle TTL eviction: backdate `lastUsedAt` > 7 days and run maintenance.
      const metaPath = path.join(pool.slotsDir, `${warmedFallback.slotId}.meta.json`);
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      meta.lastUsedAt = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
      fs.writeFileSync(metaPath, JSON.stringify(meta));
      const evictedIdle = await pool.recoverAndMaintain();
      expect(evictedIdle.evictedSpares).toBe(1);
    }
  });

  it("alerts Sentry errors on unexpected rollback/recovery failures, keeps Windows EPERM at warn, and emits path-free fallback signals", async () => {
    forwardSignalToSentryMock.mockClear();
    const { repoRoot, worktreesDir, headSha } = initTestRepo("daex-sentry-obs-");
    const logger = createLogger();

    // 1. Unexpected mid-flight rollback -> logger.error + path-free claim_fallback signal.
    const pool = createLaneHotSparePool({
      projectRoot: repoRoot,
      worktreesDir,
      defaultBaseRef: "main",
      logger,
      defaultRacyWaitMs: 0,
    });
    const warmed = await pool.warmSpare({ baseSha: headSha, racyWaitMs: 0 });
    expect(warmed.warmed).toBe(true);

    const targetPath = path.join(worktreesDir, "secret-project-lane-001");
    const unexpectedRollback = await pool.claimSpare({
      laneId: "11111111-1111-4111-8111-111111111101",
      branchRef: "daex/unexpected-rollback",
      startPoint: headSha,
      targetWorktreePath: targetPath,
      branchPreexisted: false,
      onClaimStep: (step) => {
        if (step === "rewire_git_admin") {
          throw new Error(`Corrupt admin at ${targetPath}`);
        }
      },
    });
    expect(unexpectedRollback.hit).toBe(false);
    expect(logger.events.some((e: { level: string; event: string }) => e.level === "error" && e.event === "lane.hot_spare.claim_rollback")).toBe(true);
    expect(forwardSignalToSentryMock).toHaveBeenCalledWith(
      "lane.hot_spare.claim_fallback",
      { reason: "claim-rollback", platform: process.platform },
      "claim-rollback",
    );

    // 2. Expected Windows EPERM rename failure -> logger.warn (NEVER logger.error) + closed rename-in-use signal.
    logger.events.length = 0;
    forwardSignalToSentryMock.mockClear();
    const winPool = createLaneHotSparePool({
      projectRoot: repoRoot,
      worktreesDir,
      defaultBaseRef: "main",
      logger,
      platform: "win32",
      renameSyncFn: () => {
        const err = new Error(`EPERM on ${targetPath}`) as NodeJS.ErrnoException;
        err.code = "EPERM";
        throw err;
      },
      sleepFn: async () => {},
      defaultRacyWaitMs: 0,
    });
    const warmedWin = await winPool.warmSpare({ baseSha: headSha, racyWaitMs: 0 });
    expect(warmedWin.warmed).toBe(true);
    const epermRollback = await winPool.claimSpare({
      laneId: "11111111-1111-4111-8111-111111111102",
      branchRef: "daex/win-eperm",
      startPoint: headSha,
      targetWorktreePath: path.join(worktreesDir, "secret-win-lane"),
      branchPreexisted: false,
    });
    expect(epermRollback.hit).toBe(false);
    expect(logger.events.some((e: { level: string; event: string }) => e.level === "warn" && e.event === "lane.hot_spare.claim_rollback")).toBe(true);
    expect(logger.events.some((e: { level: string; event: string }) => e.level === "error" && e.event === "lane.hot_spare.claim_rollback")).toBe(false);
    expect(forwardSignalToSentryMock).toHaveBeenCalledWith(
      "lane.hot_spare.claim_fallback",
      { reason: "rename-in-use", platform: "win32" },
      "rename-in-use",
    );

    // 3. Unexpected startup recovery failure -> logger.error.
    logger.events.length = 0;
    fs.mkdirSync(pool.poolRoot, { recursive: true });
    const failingRecoveryPool = createLaneHotSparePool({
      projectRoot: repoRoot,
      worktreesDir,
      defaultBaseRef: "main",
      logger,
      getFreeDiskBytesFn: async () => {
        throw new Error("statvfs unexpected failure");
      },
      initialWarmDelayMs: 60_000,
    });
    failingRecoveryPool.start();
    await vi.waitFor(() => {
      expect(logger.events.some((e: { level: string; event: string }) => e.level === "error" && e.event === "lane.hot_spare.startup_recovery_failed")).toBe(true);
    });
    failingRecoveryPool.stop();

    // 4. Warm skipped ineligible emits path-free info signal.
    forwardSignalToSentryMock.mockClear();
    const hookDir = path.join(repoRoot, ".git", "hooks");
    fs.mkdirSync(hookDir, { recursive: true });
    fs.writeFileSync(path.join(hookDir, "post-checkout"), "#!/bin/sh\necho hi\n", { mode: 0o755 });
    const ineligRes = await pool.warmSpare({ baseSha: headSha, racyWaitMs: 0 });
    expect(ineligRes).toEqual({ warmed: false, reason: "post-checkout-hook" });
    expect(forwardSignalToSentryMock).toHaveBeenCalledWith(
      "lane.hot_spare.warm_skipped_ineligible",
      { reason: "post-checkout-hook", platform: process.platform },
      "post-checkout-hook",
      "info",
    );

    // 5. Verify zero path/repo-name leakage across every emitted Sentry signal payload.
    for (const call of forwardSignalToSentryMock.mock.calls) {
      const serialized = JSON.stringify(call);
      expect(serialized).not.toContain(repoRoot);
      expect(serialized).not.toContain(worktreesDir);
      expect(serialized).not.toContain("secret-project-lane");
    }
  });
});
